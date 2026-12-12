'use strict';
// scripts/build_linux.cjs — Linux 便携包（linux-x64）构建。
//
// 为什么是"便携目录 + tar.gz"而不是 AppImage / deb：
//   electron-builder 的 AppImage / deb target 会在构建时从 GitHub 下载
//   appimage-builder / fpm / lintian 等二进制（国内网络下经常卡在 0%），
//   而且那些 target 的产物布局我们没法在 macOS 上跑一遍验证。
//   Electron 官方的 Linux 分发形态本来就是"解包即用"的目录（zip/tar.gz），
//   VS Code / Postman 等都同时提供这种形态。先给可运行、可校验的那一种。
//
// 与 build_win.cjs 同构：复用 build_dmg.cjs 的打包语义（name / IGNORE 黑名单 /
// prune / asar），只换平台。产出：
//   dist/AI Browser-linux-x64/           可执行目录
//   dist/AI-Browser-<version>-linux-x64.tar.gz
//
// ⚠️ 本机是 macOS，只能**交叉打包**，无法运行验证。所以这里额外做两件
//    "能在 macOS 上判定"的事：可执行位必须真的置上、asan 内依赖入口必须齐全。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');

const APP_NAME = 'AI Browser';
const OUT_DIR = path.join(root, 'dist');

// 与 build_dmg.cjs / build_win.cjs 完全一致的黑名单（见那两处的长注释：
// 顶层名单必须 `^` 锚死，`dist` 若任意层级匹配会把依赖自己的 dist/ 删光）。
const IGNORE = new RegExp(
  '^\\/?(?:\\.git|outputs|docs|e2e|tests|dist|build|tools|\\.github|\\.trae|\\.trae-html-share-packages|\\.exec-trail|\\.workbuddy)(\\/|$)'
  + '|(^|\\/)node_modules\\/(electron|\\.cache|\\.bin|@vitest|@esbuild|@types|@electron|jsdom|vitest)(\\/|$)'
);

// 本地缓存优先（packager 见到 electronZipDir 就不再联网）。
// macOS 机器上缓存目录是 ~/Library/Caches/electron，Linux 是 ~/.cache/electron，
// 两处都探一遍 —— 这个脚本可能在任一端被跑。
function findElectronZipDir(version, platform, arch) {
  const zipName = `electron-v${version}-${platform}-${arch}.zip`;
  const roots = [
    path.join(os.homedir(), '.cache', 'electron'),
    path.join(os.homedir(), 'Library', 'Caches', 'electron'),
  ];
  for (const cacheRoot of roots) {
    let entries = [];
    try { entries = fs.readdirSync(cacheRoot, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = path.join(cacheRoot, e.name);
      if (fs.existsSync(path.join(dir, zipName))) return dir;
    }
  }
  return null;
}

function main() {
  if (require('./lib/no_shim.cjs')('build:linux')) return;
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    console.error('[build:linux] 只支持在 macOS / Linux 上构建 linux 产物');
    process.exit(1);
  }
  import('@electron/packager')
    .then((mod) => build(mod.packager))
    .catch((e) => { console.error('[build:linux] 失败：', (e && e.stack) || e); process.exit(1); });
}

function build(packager) {
  const electronVersion = require('electron/package.json').version;
  const zipDir = findElectronZipDir(electronVersion, 'linux', 'x64');

  console.log(`[build:linux] ${APP_NAME} ${pkg.version} — linux/x64`);
  console.log(`[build:linux] electron zip: ${zipDir ? '本地缓存 ' + zipDir : '本地无缓存，将从 GitHub 下载 v' + electronVersion}`);

  // packager 会原地合并已有目录，旧产物的文件会残留（旧 asar / 旧资源）。
  // 与 build_dmg 一致：挪走而不是递归删（批量删除容易撞沙箱保护）。
  if (fs.existsSync(OUT_DIR)) {
    const trash = path.join(os.tmpdir(), `ai-browser-dist-${Date.now()}`);
    try {
      fs.renameSync(OUT_DIR, trash);
      console.log(`[build:linux] 旧产物已挪到 ${trash}`);
    } catch (e) {
      throw new Error(`无法移动旧 dist（${e.message}）——请手工删除后再构建`);
    }
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });

  return packager({
    dir: root,
    name: APP_NAME,
    platform: 'linux',
    arch: 'x64',
    out: OUT_DIR,
    overwrite: true,
    ignore: IGNORE,
    electronZipDir: zipDir || undefined,
    prune: true,
    asar: true,
  }).then((paths) => {
    const out = paths[0];
    const bin = path.join(out, APP_NAME);
    if (!fs.existsSync(bin)) {
      console.error(`[build:linux] 找不到可执行文件：${bin}`);
      process.exit(1);
    }
    // extract-zip 在 POSIX 上会还原 zip 里的权限位，但**不要假设**：
    // 没有可执行位的 tar.gz 到了用户机器上就是 "Permission denied"，
    // 而在 macOS 上 ls 看不出来。这里显式置上，并在下面校验。
    fs.chmodSync(bin, 0o755);
    for (const helper of ['chrome-sandbox', 'chrome_crashpad_handler']) {
      const p = path.join(out, helper);
      if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
    }
    const mode = (fs.statSync(bin).mode & 0o777).toString(8);
    if (mode !== '755') {
      console.error(`[build:linux] 可执行位没置上（${mode}）`);
      process.exit(1);
    }

    // 与另两个平台同一条闸门：asar 里每个依赖声明的入口必须真的在包里。
    require('./verify_asar.cjs').assertAsarDeps(out);

    // 解包后怎么跑，写在包里 —— 这个产物没有安装器，用户需要知道两句：
    // ① 直接跑 ./AI Browser；② chrome-sandbox 没有 setuid root 时要加 --no-sandbox。
    fs.writeFileSync(path.join(out, 'README-linux.txt'), [
      `${APP_NAME} ${pkg.version} (linux-x64)`,
      '',
      '解包后直接运行：',
      `  ./${APP_NAME}`,
      '',
      '如果提示 "The SUID sandbox helper binary was found, but is not configured correctly"：',
      '  这是 Electron 在 Linux 上的 setuid 沙箱要求，两种办法任选其一：',
      '  1) 交给系统修权限（需要 root）：',
      `     sudo chown root:root "${APP_NAME}"-linux-x64/chrome-sandbox && sudo chmod 4755 "${APP_NAME}"-linux-x64/chrome-sandbox`,
      '  2) 不启用沙箱（个人机器可用）：',
      `     ./${APP_NAME} --no-sandbox`,
      '',
      '用户数据目录：~/.ai-browser（与 macOS / Windows 版同一个路径约定）。',
      '',
    ].join('\n'));

    const tarName = `AI-Browser-${pkg.version}-linux-x64.tar.gz`;
    const tarPath = path.join(OUT_DIR, tarName);
    // 用系统 tar（不是 Node 里的打包库）：保留权限位与符号链接正是 tar 的本职，
    // --owner/--group 归零避免把本机 uid 带给用户。
    const t = spawnSync('tar', [
      '-czf', tarPath,
      '--owner=0', '--group=0',
      '-C', OUT_DIR, path.basename(out),
    ], { stdio: 'inherit' });
    if (t.status !== 0) {
      console.error('[build:linux] tar 打包失败');
      process.exit(1);
    }
    const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB';
    console.log('');
    console.log('[build:linux] ===== 结果 =====');
    console.log(`[build:linux] dir: ${out}`);
    console.log(`[build:linux] tar: ${tarPath}`);
    console.log(`[build:linux] size: ${mb(fs.statSync(tarPath).size)}`);
    console.log('[build:linux] 注意：交叉打包，未在本机运行验证');
    return paths;
  });
}

if (require.main === module) main();
