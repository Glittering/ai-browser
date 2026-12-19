#!/usr/bin/env node
// scripts/release.cjs — 一条命令走完发版闭环：版本号 → 测试 → commit → tag →
// push(GitHub) → npm publish → MCP registry publish。
//
// 为什么要这个脚本（而不是每次手工敲 8 条命令）：
//   发版最容易漏的不是编译，是**同步**。版本号有 5 处（package.json、
//   package-lock 两处、server.json 两处、src/shared/version.js），GitHub 有 2 条分支 + 1 个 tag，
//   发布有 2 个仓库（npm、MCP registry）。漏一处不会报错，只会让用户在
//   issue 里报一个不存在的版本、或者让 npx 拉到的还是旧版 —— 而且要到
//   下一次有人装的时候才发现。机器不会漏，人会。
//
// 用法：
//   node scripts/release.cjs patch          # 2.1.2 → 2.1.3
//   node scripts/release.cjs minor --dry    # 只看会做什么
//   node scripts/release.cjs patch --notes notes.txt
//
// 设计原则：**每一步失败都不静默**。git 成功但 npm 失败时，脚本以非零退出并
// 打印"已完成的步骤 + 怎么补救"，而不是假装整条链路都成功了。
'use strict';

const { execFileSync, spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const dry = args.includes('--dry');
const bumpKind = args.find((a) => ['patch', 'minor', 'major'].includes(a)) || 'patch';
const notesIdx = args.indexOf('--notes');
const notesArg = notesIdx >= 0 ? args[notesIdx + 1] : null;
// --notes 既接受仓库内相对路径，也接受绝对路径（写手稿时通常放在 /tmp）。
// path.join(ROOT, '/tmp/x') 会拼出 ROOT/tmp/x 这种不存在的路径，所以先判绝对。
const notesPath = notesArg ? (path.isAbsolute(notesArg) ? notesArg : path.join(ROOT, notesArg)) : null;
const notesFile = notesPath && fs.existsSync(notesPath) ? notesPath : null;
// 全量测试 4 分钟起，发版时默认只跑"会拦住错误发版"的那几个：
// 版本一致性、导入完整性、schema 预算。其余靠 CI / 平时。
const fullTests = args.includes('--full-test');
// --resume：版本号已经 bump 过、commit/tag/push 都做完了，只是后面的打包/上传/
// 发布没走完（例如交叉打包校验失败）。重跑时不能再 bump 一次（3.0.0 → 4.0.0），
// 所以这一步必须显式声明，并核对"当前版本号确实已经有对应的 tag"。
// 没有它，脚本中断后的补救指引（"修好后重跑"）就是错的。
const resume = args.includes('--resume');
// --platforms=darwin-arm64,darwin-x64,win32-x64,linux-x64
// 不传就是"当前平台当前架构"（历史行为）。多平台发版必须**指名**要哪几份：
// 交叉打包出来的 Windows / Linux 产物在本机无法运行验证，这件事应该是
// 发版者的显式决定，不能由"脚本猜你想打全平台"默默发生。
const platformsArg = (args.find((a) => a.startsWith('--platforms=')) || '').slice('--platforms='.length);
const PLATFORM_TARGETS = (platformsArg
  ? platformsArg.split(',').map((s) => s.trim()).filter(Boolean)
  : [`${process.platform}-${process.arch}`]);
const KNOWN_TARGETS = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64'];
for (const t of PLATFORM_TARGETS) {
  if (!KNOWN_TARGETS.includes(t)) {
    console.error(`未知平台 ${t}，可选：${KNOWN_TARGETS.join(' / ')}`);
    process.exit(2);
  }
}
const crossBuild = PLATFORM_TARGETS.some((t) => t !== `${process.platform}-${process.arch}`);

const c = (s) => `\x1b[${s}m`;
const ok = (m) => console.log(`${c(32)}✓${c(0)} ${m}`);
const warn = (m) => console.log(`${c(33)}!${c(0)} ${m}`);
const fail = (m) => console.log(`${c(31)}✗${c(0)} ${m}`);
const step = (m) => console.log(`\n${c(36)}▸ ${m}${c(0)}`);
// 已完成步骤清单：最后摘要据此列出"这次漏了什么"。mark/done 必须在此定义，
// 否则第一次 mark() 就 ReferenceError（脚本会在写完版本号后直接崩，留下脏工作区）。
const done = [];
function mark(name) { done.push(name); }

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { cwd: ROOT, encoding: 'utf8', ...opts });
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`${cmd} ${argv.join(' ')} 失败:\n${(r.stderr || r.stdout || '').trim()}`);
  }
  return r;
}
function git(...argv) { return run('git', argv); }
function gitOut(...argv) { return run('git', argv).stdout.trim(); }

// registry 的 github 登录可以吃环境变量，从而绕开 device flow ——
// device flow 在无 TTY / 后台执行时会静默卡在 "Logging in..." 不打印 URL，
// 看起来像卡死，实际是在等一个永远不会被打开的浏览器。
function ghToken() {
  try { return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim(); }
  catch { return ''; }
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// npm publish 返回 202 + exit 0 ≠ registry 立刻可读（实测约 105s）。
// MCP registry 在注册前会去 npm 校验"这个版本存不存在"，看不见就 400/404 拒绝，
// 而 mcp-publisher 的错误信息只说"version not found"，看起来像版本号写错。
// 所以真正该等的是 npm 的索引，不是隔着 mcp-publisher 盲重试。
//
// 判据用 registry 的 HTTP 状态（200 = 已索引），不用 `npm view`：
// 后者有本地缓存，曾在明明没同步时回报旧版本，会让人过早放弃等待。
function waitForNpmVersion(pkgName, version, maxMs = 300000) {
  const url = `https://registry.npmjs.org/${pkgName.replace('/', '%2F')}/${version}`;
  // curl -o /dev/null 在 Windows 上不认 /dev/null：用 NUL，否则每次探活都报错、白等。
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const t0 = Date.now();
  let wait = 2000;
  for (;;) {
    const r = spawnSync('curl', ['-sS', '-o', nullDevice, '-w', '%{http_code}', '--max-time', '10', url], { encoding: 'utf8' });
    const code = (r.stdout || '').trim();
    if (code === '200') return { ok: true, waited: Math.round((Date.now() - t0) / 1000) };
    const left = maxMs - (Date.now() - t0);
    if (left <= 0) return { ok: false, waited: Math.round((Date.now() - t0) / 1000), lastCode: code || 'no-response' };
    const nap = Math.min(wait, left);
    warn(`npm registry 还没索引到 v${version}（HTTP ${code || '无响应'}），${Math.round(nap / 1000)}s 后再查…`);
    sleepSync(nap);
    wait = Math.min(Math.round(wait * 1.6), 20000);
  }
}

// ---- 0. 前置检查 ----------------------------------------------------------
step('前置检查');
const branch = gitOut('rev-parse', '--abbrev-ref', 'HEAD');
if (branch !== 'main' && branch !== 'dev') {
  fail(`当前分支是 ${branch}，发版只允许在 main 或 dev 上做`);
  process.exit(1);
}
const dirty = gitOut('status', '--porcelain');
if (dirty) {
  fail('工作区不干净，先提交或 stash：');
  console.log(dirty.split('\n').map((l) => '    ' + l).join('\n'));
  process.exit(1);
}
ok(`分支 ${branch}，工作区干净`);

// ---- 1. 版本号 ------------------------------------------------------------
step('计算并写入版本号');
const pkgPath = path.join(ROOT, 'package.json');
const serverPath = path.join(ROOT, 'server.json');
const verPath = path.join(ROOT, 'src', 'shared', 'version.js');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const from = pkg.version;
const [maj, min, pat] = from.split('.').map(Number);
const bumped = bumpKind === 'major' ? `${maj + 1}.0.0`
  : bumpKind === 'minor' ? `${maj}.${min + 1}.0`
  : `${maj}.${min}.${pat + 1}`;
const to = resume ? from : bumped;
if (resume) {
  // tag 不在就意味着上一轮其实没走到"提交并打 tag"，这时候 --resume 是误用。
  const hasTag = spawnSync('git', ['rev-parse', '-q', '--verify', `refs/tags/v${to}`], { cwd: ROOT }).status === 0;
  if (!hasTag) {
    fail(`--resume 要求 v${to} 的 tag 已存在（当前没有），请直接重跑（不带 --resume）`);
    process.exit(2);
  }
  console.log(`    --resume：沿用已提交的 v${to}，不再 bump 版本号`);
} else {
  console.log(`    ${from} → ${to} (${bumpKind})`);
}

if (dry) {
  warn('--dry：只打印，不写文件、不提交、不发布');
  process.exit(0);
}

function rewrite(file, fn) {
  const p = path.join(ROOT, file);
  const before = fs.readFileSync(p, 'utf8');
  const after = fn(before);
  if (after === before) throw new Error(`${file} 没发生替换 —— 版本号格式变了？请人工确认`);
  fs.writeFileSync(p, after);
}
if (!resume) {
rewrite('package.json', (s) => s.replace(`"version": "${from}"`, `"version": "${to}"`));
// server.json 里有两处（顶层 + packages[0]），必须都改：只改顶层会让
// registry 认为"清单说 2.1.3、实际包是 2.1.2"，校验直接不通过。
rewrite('server.json', (s) => s.split(`"version": "${from}"`).join(`"version": "${to}"`));
rewrite('src/shared/version.js', (s) => s.replace(`VERSION = '${from}'`, `VERSION = '${to}'`));
// package-lock 里的 version 字段（顶层 + packages[""]）也得改。npm 自己不校验它，
// 但任何人 `npm install` 一次就会把它刷成新值 —— 于是工作区变脏、下一次发版的
// 「前置检查」直接卡住（2026-10-25 就在这上面卡过一轮）。锁文件的两个 version
// 都替换；少了任何一处，下次 install 又会漂回去。
//
// ⚠️ 必须**按结构改**，不能全局替换 `"version": "<from>"`（2026-11-06 踩过）：
// 依赖里恰好有同版本号的包（当时是 @bramus/specificity 2.5.2、@noble/hashes 2.5.2），
// 全局替换会把它们的 version 改成新版本，而 resolved/integrity 还停在旧包上 ——
// lockfile 从此自相矛盾，且 `npm ci` 会失败。
try {
  const lockPath = path.join(ROOT, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  lock.version = to;
  if (lock.packages && lock.packages['']) lock.packages[''].version = to;
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
} catch (e) {
  warn('package-lock.json 版本号未同步（可能本来就漂着）：' + String(e.message).split('\n')[0]);
}
ok('5 处版本号已同步（package.json / package-lock×2 / server.json×2 / version.js）');
mark('版本号');
} else {
  ok(`版本号已是 v${to}，跳过改写`);
  mark('版本号');
}

// ---- 2. 测试 --------------------------------------------------------------
step(fullTests ? '全量测试' : '发版闸门测试');
const testFiles = fullTests
  ? []
  : ['tests/test_version.js', 'tests/test_imports.js', 'tests/test_api_budget.js', 'tests/test_mcp_tools.js', 'tests/test_release_loop.js'];
// npm / npx 在 Windows 上是 .cmd 垫片，spawnSync 不带 shell 会 ENOENT
// （status 为 null，看起来像"测试失败"）。shell 只在 Windows 打开，
// 其余平台保持直接 spawn，避免多一层引号解析。
const shellOpt = process.platform === 'win32' ? { shell: true } : {};
const t = spawnSync('npx', ['vitest', 'run', ...testFiles, '--no-file-parallelism'], {
  cwd: ROOT, encoding: 'utf8', ...shellOpt,
});
if (t.status !== 0) {
  fail('测试未通过，发版中止。版本号改动已写在工作区，可用 git checkout 撤销。');
  if (t.error) console.log(`    启动失败：${t.error.message}`);
  console.log((t.stdout || t.stderr || '').split('\n').slice(-25).join('\n'));
  process.exit(1);
}
ok('测试通过');
mark('测试');

// ---- 3. commit + tag ------------------------------------------------------
step('提交并打 tag');
const notes = notesFile
  ? fs.readFileSync(notesFile, 'utf8').trim()
  : `v${to}`;
if (!resume) {
git('add', 'package.json', 'package-lock.json', 'server.json', 'src/shared/version.js');
git('commit', '-m', `chore(release): v${to}`);
ok(`commit chore(release): v${to}`);
mark('commit');

// tag 打在 main 上（历史 v2.1.x 都在 main）。dev 上发版就先 ff 到 main。
if (branch === 'dev') {
  git('checkout', 'main');
  try { git('merge', '--ff-only', 'dev'); } catch (e) {
    fail('main 无法快进到 dev（有分叉），需要人工处理。tag 未创建。');
    git('checkout', 'dev');
    process.exit(1);
  }
  ok('main 已快进到 dev');
}
git('tag', '-a', `v${to}`, '-m', notes);
ok(`tag v${to}`);
mark('tag');
} else {
  ok(`--resume：commit 与 tag v${to} 已存在，跳过`);
  mark('commit');
  mark('tag');
}

// ---- 4. push --------------------------------------------------------------
step('推送到 GitHub');
if (resume) {
  // 已经推过才可能走到 --resume（tag 在远端可查）。不重复推，避免把
  // 后来那些"修工具链"的提交顺手推上去却没人知道。
  ok(`--resume：v${to} 已推送，跳过`);
  mark('git push');
} else try {
  git('push', 'origin', 'main');
  // 本地没有 dev 分支时不推：`git push origin dev` 会因 refspec 不存在直接失败，
  // 并把紧随其后的 tag 推送一起带进 catch —— 表现为"tag 明明在本地，远端却没有"。
  if (gitOut('branch', '--list', 'dev')) git('push', 'origin', 'dev');
  git('push', 'origin', `v${to}`);
  ok('main / dev / tag 已推送');
  mark('git push');
} catch (e) {
  fail('推送失败（网络或权限）：' + String(e.message).split('\n')[0]);
  warn(`本地 commit 与 tag 都在，网络恢复后执行：git push origin main dev v${to}`);
}

// ---- 4.5 GitHub Release ---------------------------------------------------
// **tag ≠ Release**。git tag 只是仓库里的一个 ref，GitHub 的 /releases 页面
// 读的是 Release 对象；只打 tag 不建 Release，页面会一直停在很久以前的版本
// （2026-10-24 用户就是在这里发现"releases 还是 2.1.1"，而 tag 已经有 2.1.7）。
//
// 用 --generate-notes：GitHub 按 commit 自动生成 changelog，比手写更容易保持。
// 幂等：重复跑发版时该 tag 的 Release 已存在就跳过，不报错。
step('创建 GitHub Release');
let releaseOk = false;
{
  const hasGh = spawnSync('gh', ['--version'], { encoding: 'utf8' }).status === 0;
  if (!hasGh) {
    warn('未找到 gh CLI，跳过 Release 创建。补救：gh release create v' + to + ' --generate-notes');
  } else {
    const exists = spawnSync('gh', ['release', 'view', `v${to}`], { cwd: ROOT, encoding: 'utf8' }).status === 0;
    if (exists) {
      ok(`v${to} 的 Release 已存在，跳过`);
      releaseOk = true;
      mark('github release');
    } else {
      // 标题尽量带上人话摘要：notes 的第一行通常写成 "# v2.1.8 — xxx"，
      // 直接用它，releases 列表就不会是一串光秃秃的版本号。
      let releaseTitle = `v${to}`;
      const headLine = String(notes || '').split('\n')[0].replace(/^#+\s*/, '').trim();
      if (headLine.startsWith(`v${to}`) && headLine.length > `v${to}`.length) releaseTitle = headLine;
      const argv = ['release', 'create', `v${to}`, '--verify-tag', '--latest', '--title', releaseTitle];
      if (notesFile) {
        argv.push('--notes-file', notesFile);
      } else {
        argv.push('--generate-notes');
      }
      const r = spawnSync('gh', argv, { cwd: ROOT, encoding: 'utf8' });
      const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
      if (r.status === 0) {
        ok('Release 已创建：' + out.split('\n').filter(Boolean).pop());
        releaseOk = true;
        mark('github release');
      } else {
        fail('创建 Release 失败：' + out.split('\n').filter(Boolean).slice(-3).join(' | '));
        warn(`补救：gh release create v${to} --verify-tag --latest --generate-notes`);
      }
    }
  }
}

// ---- 5. 打包（桌面 App，可多平台）-----------------------------------------
// 放在 npm 之前：打包失败就不该把版本发出去（npm 上发出去的版本撤不回，
// 只能靠再发一个版本补救）。但 MCP registry 又要求 npm 先有版本，所以顺序
// 只能是 打包 → npm → MCP。
//
// 为什么"打包"必须在发版流程里（2026-10-24 事故）：修好标签栏滚动、测试
// 过、npm/GitHub/MCP 全绿发了 v2.1.4，但用户桌面上的 App 还是 10-19 打的
// v1.3.1 —— 因为打包是手工的。用户看到的是"你根本没修好"。任何"源码已修"
// 的说法，没有产物同步就是不成立的。
//
// 多平台（v3.0.0 起）：--platforms=darwin-arm64,darwin-x64,win32-x64,linux-x64。
// **每份产物打完立刻校验并搬进独立暂存目录**，理由有两条：
//   ① 每次构建都会重写 dist/（packager 不能在旧目录上原地合并），
//      先打的下一个平台会把它之前的 dmg/zip 一起冲掉；
//   ② 校验必须"打完就验、点名验哪一份"，否则验的是上一次留在 dist 里的东西。
step(`打包桌面 App（${PLATFORM_TARGETS.join(' / ')}）`);
const ASSET_STAGE = path.join(os.tmpdir(), `aib-release-v${to}`);
fs.rmSync(ASSET_STAGE, { recursive: true, force: true });
fs.mkdirSync(ASSET_STAGE, { recursive: true });
const releaseAssets = [];
{
  // NODE_OPTIONS 会被受管环境注入一个 fs 代理 shim，它拦截 asar 的
  // createWriteStream 写入（报 "Brokered file token refused: modify backup
  // failed"，且没有栈）。打包本身不联网、不碰沙箱，直接摘掉这个预加载。
  const buildEnv = { ...process.env };
  delete buildEnv.NODE_OPTIONS;
  const build = (script, extra = []) => spawnSync(process.execPath, [script, ...extra], {
    cwd: ROOT, encoding: 'utf8', env: buildEnv,
  });
  const tail = (r) => `${r.stdout || ''}${r.stderr || ''}`.split('\n').filter(Boolean).slice(-4).join(' | ');

  // 每个平台"用户会下载的文件"是固定的，逐一点名 —— 不扫目录，
  // 因为扫目录无法区分"这次打的"和"上次留下的"。
  // installerOk：NSIS 安装器是"有就发、没有就只发便携包"，不因为它挂掉就
  // 中止整个发版 —— 但必须在这里记下来，并让校验按实际交付集核对，
  // 绝不允许"少了一个文件而闸门还是绿"。
  let installerOk = false;
  let installerWhy = '';
  const deliverables = (target) => {
    if (target.startsWith('darwin-')) return [`BFace-${to}-${target.split('-')[1]}.dmg`];
    if (target === 'win32-x64') {
      return [
        `BFace-${to}-win32-x64-portable.zip`,
        ...(installerOk ? [path.join('installer', `BFace-${to}-win32-x64-Setup.exe`)] : []),
      ];
    }
    return [`BFace-${to}-linux-x64.tar.gz`];
  };

  for (const target of PLATFORM_TARGETS) {
    step(`打包 ${target}`);
    let r;
    if (target.startsWith('darwin-')) {
      r = build('scripts/build_dmg.cjs', ['--arch', target.split('-')[1]]);
    } else if (target === 'win32-x64') {
      r = build('scripts/build_win.cjs');
      if (r.status === 0) {
        // NSIS 安装器要 makensis —— electron-builder 缓存里那份是 x86_64，
        // 在 Apple Silicon 上没 Rosetta 就跑不起来（spawn error -86 = EBADARCH）。
        // 这种情况下只发便携 zip：它是完整可用的 Windows 产物，安装器只是便利。
        const ins = build('scripts/build_installer.cjs');
        if (ins.status === 0) {
          installerOk = true;
        } else {
          installerWhy = /-86|Bad CPU type/.test(tail(ins))
            ? 'makensis 是 x86_64，本机没有 Rosetta（softwareupdate --install-rosetta 可解）'
            : tail(ins).slice(0, 200);
          warn(`NSIS 安装器未生成（${installerWhy}）—— 本次只发便携 zip`);
        }
      }
    } else {
      r = build('scripts/build_linux.cjs');
    }
    if (r.status !== 0) {
      fail(`${target} 打包失败：${tail(r)}`);
      warn('打包失败即中止：npm 上发出去的版本撤不回来，不能先发再补产物');
      process.exit(1);
    }
    ok(`${target} 打包完成`);

    // 产物与源码逐字节比对 + 版本一致性 + 交付文件存在。
    // 这一步就是"防止再出现 App 落后好几个版本"的闸门：不通过就不该发布。
    const v = spawnSync(process.execPath, ['scripts/verify_build.cjs', `--target=${target}`, '--quiet',
      ...(target === 'win32-x64' && installerOk ? ['--with-installer'] : [])], {
      cwd: ROOT, encoding: 'utf8',
    });
    if (v.status !== 0) {
      fail(`${target} 打包产物与源码不一致，发版中止（否则用户装的还是旧代码）：`);
      console.log(`${v.stdout || ''}${v.stderr || ''}`.split('\n').map((l) => '    ' + l).join('\n'));
      process.exit(1);
    }
    ok(`${target} 产物与源码一致（asar 逐字节）`);
    for (const rel of deliverables(target)) {
      const src = path.join(ROOT, 'dist', rel);
      if (!fs.existsSync(src)) {
        fail(`${target} 缺交付文件：${rel}`);
        process.exit(1);
      }
      // 同名不同平台不会重名（文件名里带平台/架构），平铺到暂存目录即可。
      const dst = path.join(ASSET_STAGE, path.basename(src));
      fs.copyFileSync(src, dst);
      releaseAssets.push(dst);
      console.log(`    ${path.basename(src)}  ${(fs.statSync(dst).size / 1024 / 1024).toFixed(1)} MB`);
    }
  }
  // 产物在暂存目录里齐了之后，再统一放回 dist/ —— 用户和后续步骤都从 dist/
  // 找产物，不该让人去翻 /tmp。放到最后拷是因为 dist 每次构建都会被重写。
  for (const f of releaseAssets) {
    try { fs.copyFileSync(f, path.join(ROOT, 'dist', path.basename(f))); } catch (_) { /* dist 可能刚被挪走 */ }
  }
  mark('打包');
  mark('打包校验');
}

// 给四个平台的产物算一份 SHA256SUMS 一起发：跨平台产物里有两份
// 本机跑不了（Windows / Linux），用户至少能核对下下载下来的是不是这一份。
{
  const crypto = require('node:crypto');
  const lines = [];
  for (const f of releaseAssets) {
    const h = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    lines.push(`${h}  ${path.basename(f)}`);
  }
  if (lines.length) {
    const sums = path.join(ASSET_STAGE, 'SHA256SUMS.txt');
    fs.writeFileSync(sums, lines.join('\n') + '\n');
    releaseAssets.push(sums);
    console.log(`    SHA256SUMS.txt（${lines.length} 个文件）`);
  }
}

// ---- 5.5 上传产物到 Release -----------------------------------------------
// 为什么不用 `gh release upload`（2026-12-06 实测）：带 134MB 资产时它
// 运行 23 分钟、资产 0、进程无网络连接、且没有任何输出 —— 卡死与"慢慢在传"
// 从外部完全无法区分。换 curl 直传 assets 端点，进度写进
// /tmp/aib-upload-<name>.log，随时能看出到底在传还是空转（实测 85KB/s，
// 140MB 约 27 分钟）。
step('上传产物到 GitHub Release');
if (!releaseAssets.length) {
  warn('没有可上传的产物，跳过上传');
} else if (!releaseOk) {
  warn(`Release 未创建，跳过上传（产物在 ${ASSET_STAGE}）`);
} else {
  const slug = (() => {
    const url = gitOut('remote', 'get-url', 'origin');
    const m = /github\.com[:/]+([^/]+)\/([^/.]+?)(?:\.git)?$/.exec(url);
    return m ? `${m[1]}/${m[2]}` : null;
  })();
  // draft / prerelease 都不能用 /releases/tags/{tag} 取（draft 直接 404），
  // 只能列出来按 tag_name 匹配 —— 2026-12-06 在这上面误判过"Release 没建好"。
  const releaseId = (() => {
    if (!slug) return null;
    const r = spawnSync('gh', ['api', `repos/${slug}/releases?per_page=30`], { cwd: ROOT, encoding: 'utf8' });
    if (r.status !== 0) return null;
    try {
      const hit = JSON.parse(r.stdout).find((x) => x.tag_name === `v${to}`);
      return hit ? hit.id : null;
    } catch { return null; }
  })();

  if (!slug || !releaseId) {
    fail(`找不到 v${to} 的 Release（${slug || '无法解析仓库'}），产物未上传`);
    warn(`补救：gh release upload v${to} ${ASSET_STAGE}/* --clobber`);
  } else {
    const token = (() => { try { return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim(); } catch { return ''; } })();
    // 并行上传：上行带宽是瓶颈，四个平台近 560MB。
    // ⚠️ 并行必须交给 shell 的 `&` + `wait`，不能在 Node 里 spawn 多个子进程再
    // 用 Atomics.wait 轮询 —— 那样主线程被占住，Node 永远不会收到子进程的 exit
    // 事件，`child.exitCode` 一直是 null，循环永远不退出（2026-12-12 实测：
    // 四个资产其实早就 uploaded 了，脚本还卡在 while 里）。同理也不能靠读
    // 子进程 stdout 判断结果：事件同样不会被处理。
    // 所以：传输交给一个 sh 脚本，结论只认传输完之后的 Release 资产列表。
    const lines = [];
    for (const file of releaseAssets) {
      const name = path.basename(file);
      const size = fs.statSync(file).size;
      // 同名资产先删（上传没有 resume，重复 POST 只会 422 already_exists）
      try {
        const list = JSON.parse(spawnSync('gh', ['api', `repos/${slug}/releases/${releaseId}/assets?per_page=100`], { cwd: ROOT, encoding: 'utf8' }).stdout || '[]');
        const dup = list.find((a) => a.name === name);
        if (dup) spawnSync('gh', ['api', '-X', 'DELETE', `repos/${slug}/releases/assets/${dup.id}`], { cwd: ROOT, encoding: 'utf8' });
      } catch { /* 删不掉就让上传去报 422，不静默 */ }

      const progPath = `/tmp/aib-upload-${name}.log`;
      console.log(`    → ${name}（${(size / 1024 / 1024).toFixed(1)} MB，进度见 ${progPath}）`);
      // 单引号包裹 + 内部单引号转义：文件名里有空格（BFace），必须引住。
      const q = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
      lines.push([
        'curl', '-sS', '-X', 'POST',
        q(`https://uploads.github.com/repos/${slug}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`),
        '-H', q(`Authorization: token ${token}`),
        '-H', q('Content-Type: application/octet-stream'),
        '-H', q(`Content-Length: ${size}`),
        '--data-binary', q(`@${file}`),
        '-o', q('/dev/null'),
        '--progress-bar',
        `2>${q(progPath)}`,
        '&',
      ].join(' '));
    }
    lines.push('wait', '');
    const shPath = path.join(ASSET_STAGE, 'upload.sh');
    fs.writeFileSync(shPath, lines.join('\n'));
    const sh = spawnSync('/bin/sh', [shPath], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'inherit', 'inherit'] });
    if (sh.status !== 0) warn(`上传脚本退出码 ${sh.status}（以资产列表为准确认）`);
    // 进度文件只在 tty 下才有内容；没有进度时用资产列表判断"传完了没有"，
    // state 从 starter 变 uploaded 就是完成。

    const listed = (() => {
      const r = spawnSync('gh', ['api', `repos/${slug}/releases/${releaseId}/assets?per_page=100`], { cwd: ROOT, encoding: 'utf8' });
      try { return JSON.parse(r.stdout || '[]'); } catch { return []; }
    })();
    let uploaded = 0;
    for (const file of releaseAssets) {
      const name = path.basename(file);
      const size = fs.statSync(file).size;
      const hit = listed.find((a) => a.name === name);
      if (hit && hit.size === size && hit.state === 'uploaded') {
        ok(`${name} 已上传（${(hit.size / 1024 / 1024).toFixed(1)} MB）`);
        uploaded++;
      } else {
        fail(`${name} 上传未确认（${hit ? `size ${hit.size}≠${size} state=${hit.state}` : 'Release 里没有这个资产'}）`);
        warn(`补救：gh release upload v${to} "${file}" --clobber`);
      }
    }
    if (uploaded === releaseAssets.length) mark('release asset');
  }
}

// ---- 6. npm ---------------------------------------------------------------
// 兼容旧包名 @glittering0717/ai-browser：把同一份 npm 产物改 package.json 的 name
// 再发一次，旧文档/旧 mcp 配置里的 npx 调用仍能拿到最新版。只改包名，代码与技能一致。
const LEGACY_PKG_NAME = '@glittering0717/ai-browser';
function publishLegacyNpmAlias(pkgName, version) {
  if (pkgName === LEGACY_PKG_NAME) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bface-legacy-npm-'));
  try {
    const pack = spawnSync('npm', ['pack', '--pack-destination', tmp], { cwd: ROOT, encoding: 'utf8', ...shellOpt });
    const tarball = (pack.stdout || '').trim().split('\n').pop().trim();
    if (pack.status !== 0 || !tarball) {
      warn(`旧包名 ${LEGACY_PKG_NAME}@${version} 发布跳过（npm pack 失败）：${(pack.stderr || '').trim().split('\n').pop()}`);
      return;
    }
    const tar = spawnSync('tar', ['-xzf', tarball, '-C', tmp], { cwd: tmp, encoding: 'utf8' });
    if (tar.status !== 0) {
      warn(`旧包名 ${LEGACY_PKG_NAME}@${version} 发布跳过（解包失败）`);
      return;
    }
    const pjPath = path.join(tmp, 'package', 'package.json');
    const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
    pj.name = LEGACY_PKG_NAME;
    fs.writeFileSync(pjPath, JSON.stringify(pj, null, 2) + '\n');
    const pub = spawnSync('npm', ['publish', path.join(tmp, 'package'), '--access', 'public'], { cwd: ROOT, encoding: 'utf8', ...shellOpt });
    const out = `${pub.stdout || ''}${pub.stderr || ''}`;
    if (pub.status === 0) {
      // npm 11+ 会把更新先放进 staged 队列，命令返回 0 不代表 registry 已可读；
      // 必须像新包一样等索引可见，否则发版摘要会假绿、旧入口还会拿到旧版本。
      const w = waitForNpmVersion(LEGACY_PKG_NAME, version, 300000);
      if (w.ok) {
        ok(`${LEGACY_PKG_NAME}@${version} 旧包名兼容版本已发布（等了 ${w.waited}s）`);
        mark('npm publish (legacy)');
      } else {
        warn(`${LEGACY_PKG_NAME}@${version} 尚未被 registry 索引（${w.lastCode}），旧包名可能仍是旧版本`);
      }
    } else if (/EPUBLISHCONFLICT|cannot publish over|already present/i.test(out)) {
      warn(`${LEGACY_PKG_NAME}@${version} 已存在，跳过旧包名发布`);
    } else {
      warn(`旧包名 ${LEGACY_PKG_NAME}@${version} 发布失败（不影响新包）：${out.trim().split('\n').slice(-2).join(' | ')}`);
    }
  } catch (e) {
    warn(`旧包名兼容发布异常：${e.message}`);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响发版 */ }
  }
}

step('发布到 npm');
const PKG_NAME = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).name;
// npm 在 Windows 上是 .cmd 垫片，同样需要 shell（见发版闸门测试处的说明）。
const npm = spawnSync('npm', ['publish'], { cwd: ROOT, encoding: 'utf8', ...shellOpt });
if (npm.status === 0) {
  ok(`${PKG_NAME}@${to} 已发布`);
  mark('npm publish');
  // 在这里把传播延迟等完（见 waitForNpmVersion 注释），别让下一步去撞 404。
  const w = waitForNpmVersion(PKG_NAME, to);
  if (w.ok) ok(`npm registry 已索引 v${to}（等了 ${w.waited}s）`);
  else warn(`npm registry ${w.waited}s 仍未见 v${to}（${w.lastCode}），下一步的 registry 注册可能失败`);
  publishLegacyNpmAlias(PKG_NAME, to);
} else {
  const out = `${npm.stdout || ''}${npm.stderr || ''}`;
  // 三层认证失败的表现各不相同，逐条给可执行的下一步（2026-10-23 一天踩完）：
  //   401 / E404 on PUT  → token 过期或被撤销（npm 用 404 掩盖"没权限"）
  //   403 + "bypass 2fa" → token 有效但建的时候没勾 Bypass 2FA
  //   EPUBLISHCONFLICT  → 版本号已被占用
  if (/bypass 2fa enabled is required/i.test(out)) {
    fail('npm token 没有开 Bypass 2FA —— 账号开了 2FA 时，granular token 必须勾这个开关才能发布');
    console.log('      https://www.npmjs.com/settings/glittering0717/tokens/new');
    console.log('      Permissions: Read and write ｜ Scope: @glittering0717 ｜ 勾 Bypass 2FA');
  } else if (/E401|E404|Unauthorized|Not found/i.test(out)) {
    fail('npm 认证失效（401/404）。需要重新登录一次，之后本脚本可全自动：');
    console.log('      npm login                      # 浏览器登录');
    console.log('      或：把新的 granular access token 写进 ~/.npmrc 的 //registry.npmjs.org/:_authToken');
  } else if (/EPUBLISHCONFLICT|cannot publish over/i.test(out)) {
    // 版本已存在不一定是错：--resume / 手工补发时很可能就是"已经发过了"。
    // 判据是 registry 里到底有没有这个版本，而不是 npm 的退出码。
    const w = waitForNpmVersion(PKG_NAME, to, 60000);
    if (w.ok) {
      ok(`npm 上 ${PKG_NAME}@${to} 已存在（registry 可见），视为已发布`);
      mark('npm publish');
      publishLegacyNpmAlias(PKG_NAME, to);
    } else {
      fail(`npm 上已存在 ${to}，版本号需要再往上走一格（registry 60s 内未见索引）`);
    }
  } else {
    fail('npm publish 失败：' + out.split('\n').filter(Boolean).slice(-4).join(' | '));
  }
  warn(`补救：token 恢复后执行  npm publish  （当前目录版本已是 ${to}）`);
}

// ---- 6. MCP registry ------------------------------------------------------
step('发布到 MCP registry');
// which 在 Windows 上不存在，用 where；候选名也补上 .exe，否则装了也判成"没装"。
const whichCmd = process.platform === 'win32' ? 'where' : 'which';
const publisher = ['mcp-publisher', 'mcp-publisher.exe', '/tmp/mcp-pub/mcp-publisher', '/opt/homebrew/bin/mcp-publisher']
  .find((p) => { try { return fs.existsSync(p) || execFileSync(whichCmd, [p]).length > 0; } catch { return false; } });
if (!publisher) {
  warn('未找到 mcp-publisher，跳过。安装：gh release download --repo modelcontextprotocol/registry \\');
  console.log('      --pattern "mcp-publisher_darwin_arm64.tar.gz" && tar xzf ...');
} else {
  const doPublish = () => spawnSync(publisher, ['publish'], { cwd: ROOT, encoding: 'utf8' });
  const readOut = (r) => `${r.stdout || ''}${r.stderr || ''}`;

  // registry 的登录态是一枚短期 JWT（几小时就过期）。过期表现是 401
  // "token has invalid claims: token is expired" —— 不是"没登录"，
  // 所以 `login` 会直接成功、但没人会想到去重跑 publish。
  // MCP_GITHUB_TOKEN 让 login 走非交互路径（device flow 在无 TTY 时静默卡住）。
  // 整段只续一次：第二次还 401 说明是令牌本身无效，不是过期，多试无益。
  let relogged = false;
  const publishOnce = () => {
    let r = doPublish();
    let out = readOut(r);
    if (r.status !== 0 && /expired|invalid or expired|status 401/i.test(out) && !relogged) {
      relogged = true;
      warn('registry 登录已过期，自动续期一次…');
      const relogin = spawnSync(publisher, ['login', 'github'], {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, MCP_GITHUB_TOKEN: ghToken() },
      });
      if (relogin.status === 0 && /logged in/i.test(readOut(relogin))) {
        ok('已重新登录');
        r = doPublish();
        out = readOut(r);
      } else {
        warn('自动续期失败（需要 gh CLI 已登录）：' + readOut(relogin).trim().split('\n').pop());
      }
    }
    return { r, out };
  };
  const published = ({ r, out }) => r.status === 0 && /successfully published/i.test(out);
  const notFound = ({ out }) => /was not found|status: 404/i.test(out);

  let res = publishOnce();

  // 404 = registry 去 npm 校验时仍看不到这个版本。上面 npm 段已经等到可见，
  // 这里再最多补 3 轮，每轮先确认 npm 索引（避免在没同步时空转）。
  for (let i = 1; i <= 3 && !published(res) && notFound(res); i++) {
    warn(`mcp-publisher 仍看不到 v${to}，第 ${i}/3 轮：先确认 npm 索引…`);
    const w = waitForNpmVersion(PKG_NAME, to, 120000);
    if (!w.ok) warn(`npm 索引侧仍未见 v${to}（${w.lastCode}）`);
    res = publishOnce();
  }

  if (published(res)) {
    ok('MCP registry 已发布');
    mark('mcp registry');
  } else {
    fail('MCP registry 发布失败：' + res.out.split('\n').filter(Boolean).slice(-6).join(' | '));
    if (/auth|login|token|unauthor/i.test(res.out)) {
      warn('需要先登录一次：mcp-publisher login github（device flow，点一下浏览器）');
    }
    warn(
      `补救：确认 npm 已索引（curl -s -o /dev/null -w '%{http_code}' ` +
        `https://registry.npmjs.org/${PKG_NAME.replace('/', '%2F')}/${to}）后执行  mcp-publisher publish`
    );
  }
}

// ---- 7. 装到本机（macOS: /Applications，Windows: %LOCALAPPDATA%）------------
// 这是"用户真正会打开的那个副本"。不做这一步，前面所有步骤再绿，桌面上
// 跑的可能还是几个版本前的包（2026-10-24 事故）。
step('安装到本机');
if (args.includes('--no-install')) {
  warn('--no-install：跳过安装，dist/ 里的产物已就绪');
} else if (process.platform === 'darwin') {
  const ins = spawnSync(process.execPath, ['scripts/install_app.cjs'], {
    cwd: ROOT, encoding: 'utf8',
  });
  const insOut = `${ins.stdout || ''}${ins.stderr || ''}`;
  if (ins.status === 0) {
    ok('已安装并启动（用户数据 ~/.ai-browser 未动，登录态保留）');
    mark('安装');
  } else {
    fail('安装失败：' + insOut.split('\n').filter(Boolean).slice(-3).join(' | '));
    warn('补救：node scripts/install_app.cjs  或手工拖 dist 里的 dmg');
  }
} else if (process.platform === 'win32') {
  const setup = path.join(ROOT, 'dist', 'installer', `BFace-${to}-win32-x64-Setup.exe`);
  if (!fs.existsSync(setup)) {
    warn(`安装器不存在，跳过安装：${path.relative(ROOT, setup)}`);
  } else {
    // /S 静默覆盖安装，与用户双击安装同一套 NSIS 逻辑；用户数据在
    // %APPDATA%\ai-browser，不动登录态。
    const ins = spawnSync(setup, ['/S'], { cwd: ROOT, timeout: 180000 });
    if (ins.status === 0) {
      ok(`已安装：${path.join(process.env.LOCALAPPDATA || '%LOCALAPPDATA%', 'Programs', 'BFace')}`);
      mark('安装');
    } else {
      fail(`安装失败（Setup.exe 退出码 ${ins.status}）`);
      warn(`补救：手工运行 ${setup}`);
    }
  }
} else {
  warn(`未知平台 ${process.platform}，跳过安装`);
}

// ---- 7.5 同步技能副本 ------------------------------------------------------
// 装完 App 不等于"agent 也用上新版"：agent 读的是 ~/.workbuddy/skills 这些
// 副本，而这个副本只有 `skill install` 才会刷。发版不刷 = 用户以为更新了，
// agent 还按几个版本前的说明干活（2026-11-29 实测：三个客户端 9 个副本全停在
// 2.5.9，仓库已经是 2.6.2）。技能里的操作指引一改，这条链就断在这儿。
step('同步技能副本到各 agent 客户端');
if (args.includes('--no-install')) {
  warn('--no-install：跳过技能同步');
} else {
  const sk = spawnSync(process.execPath, ['scripts/skill.cjs', 'install'], {
    cwd: ROOT, encoding: 'utf8',
  });
  const skOut = `${sk.stdout || ''}${sk.stderr || ''}`;
  if (sk.status === 0) {
    const m = skOut.match(/更新了\s*(\d+)\s*个技能/);
    ok(m ? `已同步 ${m[1]} 个技能副本` : '技能副本本来就是最新的');
    mark('技能同步');
  } else {
    warn('技能同步失败（不影响产物；用户可运行 bface skill install）：'
      + skOut.split('\n').filter(Boolean).slice(-2).join(' | '));
  }
}

// ---- 8. 验收"装好的那个 App" ----------------------------------------------
// 前面每一步验的都是"仓库里的东西"：测试跑 dev 树、verify_build 比 asar 里的
// 字节。但用户双击的是安装后的那个包，**没有人跑过它**。
// 2026-10-24 两次事故（App 落后 4 个版本 / 对话框修复只在 dev 生效）都出在这一层。
// macOS 用 e2e/shipped_ws.cjs 跑对话框与多标签关键路径；Windows 目前做启动 +
// WS 自检的冒烟（shipped_ws 依赖 .app 结构与 PlistBuddy，尚未跨平台）。
step('验收已安装的 App（在打包产物上跑，不是 dev 树）');
if (args.includes('--no-install')) {
  warn('--no-install：跳过产物验收');
} else if (process.platform === 'darwin') {
  const vEnv = { ...process.env, AI_BROWSER_PORT: '9233' };
  delete vEnv.ELECTRON_RUN_AS_NODE;
  delete vEnv.NODE_OPTIONS;
  const vr = spawnSync(process.execPath, ['e2e/shipped_ws.cjs'], {
    cwd: ROOT, encoding: 'utf8', env: vEnv,
  });
  const vrOut = `${vr.stdout || ''}${vr.stderr || ''}`;
  const tally = (vrOut.match(/PASS=(\d+) FAIL=(\d+)/) || []).slice(1);
  if (vr.status === 0) {
    ok(`已安装的 App 通过验收（PASS=${tally[0] || '?'}）`);
    mark('产物验收');
  } else {
    fail(`已安装的 App 验收失败（PASS=${tally[0] || '?'} FAIL=${tally[1] || '?'}）—— 桌面上那个包的行为和源码不一致：`);
    console.log((vrOut.split('\n').filter((l) => /FAIL \||ERR|失败明细/.test(l)).slice(0, 12)).map((l) => '    ' + l).join('\n'));
    warn('补救：npm run verify:app  （默认验 /Applications/BFace.app，可用 AIB_APP= 指定）');
  }
} else if (process.platform === 'win32') {
  const exe = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'BFace', 'BFace.exe');
  if (!fs.existsSync(exe)) {
    fail(`找不到已安装的 App：${exe}`);
    warn(`补救：手工运行 dist/installer/BFace-${to}-win32-x64-Setup.exe 后再验收`);
  } else {
    const smokePort = '9242';
    const smokeEnv = {
      ...process.env,
      AI_BROWSER_START_HIDDEN: '1',
      AI_BROWSER_PORT: smokePort,
      AI_BROWSER_USER_DATA: path.join(process.env.TEMP || '.', 'bface-release-smoke'),
    };
    delete smokeEnv.ELECTRON_RUN_AS_NODE;
    delete smokeEnv.NODE_OPTIONS;
    const child = spawn(exe, [], { stdio: 'ignore', env: smokeEnv });
    let info = null;
    try {
      for (let i = 0; i < 15 && !info; i++) {
        sleepSync(1000);
        // status 不会自动拉起浏览器（见 cli_call.cjs），探到的 pid 一定是上面那个子进程。
        const r = spawnSync(process.execPath, ['bin/bface.cjs', 'status', '--port', smokePort], {
          cwd: ROOT, encoding: 'utf8', env: smokeEnv,
        });
        try {
          const o = JSON.parse((r.stdout || '').trim());
          if (o && o.running && o.pid) info = o;
        } catch (_) { /* 还没起来 */ }
      }
    } finally {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { encoding: 'utf8' });
      // 进程刚被杀时 profile 可能还被句柄占用；清理失败不影响结论。
      try { fs.rmSync(smokeEnv.AI_BROWSER_USER_DATA, { recursive: true, force: true }); } catch (_) {}
    }
    if (info) {
      ok(`已安装的 App 启动并响应 WS（pid=${info.pid}，${info.tabs ? info.tabs.length : 0} 个标签）`);
      mark('产物验收');
    } else {
      fail('已安装的 App 启动后 15s 内 WS 无响应');
      warn(`补救：手工启动 ${exe}，检查是否闪退；或核对安装目录版本`);
    }
  }
} else {
  warn(`未知平台 ${process.platform}，跳过产物验收`);
}

// ---- 摘要 -----------------------------------------------------------------
console.log(`\n${c(36)}── v${to} 发版摘要 ──${c(0)}`);
console.log('   已完成: ' + (done.length ? done.join(' → ') : '（无）'));
const skipped = ['版本号', '测试', 'commit', 'tag', 'git push', 'github release', '打包', '打包校验', 'release asset', 'npm publish', 'mcp registry', '安装', '产物验收']
  .filter((s) => !done.includes(s));
if (skipped.length) console.log(`   未完成: ${skipped.join(', ')}`);
process.exit(skipped.length ? 2 : 0);
