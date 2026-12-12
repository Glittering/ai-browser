#!/usr/bin/env node
// scripts/verify_build.cjs — 校验"打包产物"和"源码"是同一份东西。
//
// # 为什么需要这个
//
// 2026-10-24 的事故：标签栏滚动 bug 修好了、测试过了、npm/GitHub/MCP 全发了
// v2.1.4，但用户桌面上的 App 还是 10-19 打的 v1.3.1 —— 因为**打包不在发版
// 流程里**。用户看到的现象是"你根本没修好"，而所有自动化渠道都是绿的。
//
// 这类漂移（source ≠ package）是所有桌面分发共同的问题，靠"记得重新打包"
// 解决不了，必须能机器判定。这里做三件事：
//   1. 版本一致：产物里声明的版本 == package.json 版本
//      （macOS 看 Info.plist，Windows/Linux 看 asar 内的 package.json）
//   2. 内容一致：asar 里的 src/** 与磁盘上的 src/** 逐字节相同（少一个文件、
//      多一个文件、内容有 diff 都算失败）
//   3. 产物存在：当前平台的安装产物在 dist/
//      （macOS: *.dmg，Windows: dist/installer/*-Setup.exe）
//
// # 用法
//   node scripts/verify_build.cjs                     # 校验当前平台的产物（单平台发版）
//   node scripts/verify_build.cjs --target=darwin-x64 # 校验指定平台-架构的产物
//   node scripts/verify_build.cjs --quiet             # 只输出结论
//
// 为什么要 --target：发版要在 macOS 上一次打出 darwin-arm64 / darwin-x64 /
// win32-x64 / linux-x64 四份产物，而每份构建都会重写 dist/。判据不能靠
// "scan dist 找第一个目录"，必须由发版流程**指名**这次校验的是哪一份 ——
// 否则校验的是上一次构建留下的东西，闸门等于没有。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const quiet = process.argv.includes('--quiet');
const targetArg = (process.argv.find((a) => a.startsWith('--target=')) || '').slice('--target='.length);
const pkg = require(path.join(ROOT, 'package.json'));

const c = (s) => `\x1b[${s}m`;
const ok = (m) => console.log(`${c(32)}✓${c(0)} ${m}`);
const fail = (m) => console.log(`${c(31)}✗${c(0)} ${m}`);
const problems = [];

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

// ---- 1. 找到打包后的 asar（macOS: *.app，Windows/Linux: 便携目录）----------
const distDir = path.join(ROOT, 'dist');
if (!fs.existsSync(distDir)) {
  fail('dist/ 不存在 —— 还没打过包');
  process.exit(1);
}
const asar = require('@electron/asar');
// 目标平台：默认当前平台+架构，允许 --target=<platform>-<arch> 指名。
// 平台名沿用 packager 的目录命名（darwin / win32 / linux）。
const TARGET = targetArg || `${process.platform}-${process.arch}`;
const parsed = /^(darwin|win32|linux)-(arm64|x64|ia32|armv7l)$/.exec(TARGET);
if (!parsed) {
  fail(`--target 无法解析：${TARGET}（形如 darwin-arm64 / win32-x64 / linux-x64）`);
  process.exit(1);
}
const [, platform, arch] = parsed;
let appPath = null;
let asarPath = null;
{
  const appDirName = fs.readdirSync(distDir).find((n) => n.endsWith(`-${platform}-${arch}`));
  if (!appDirName) {
    fail(`dist/ 里没有 *-${platform}-${arch} 目录`);
    process.exit(1);
  }
  if (platform === 'darwin') {
    appPath = path.join(distDir, appDirName, 'AI Browser.app');
    asarPath = path.join(appPath, 'Contents', 'Resources', 'app.asar');
  } else {
    asarPath = path.join(distDir, appDirName, 'resources', 'app.asar');
  }
}
if (!fs.existsSync(asarPath)) {
  fail(`asar 不存在：${asarPath}`);
  process.exit(1);
}

// ---- 1.5 产物架构 -----------------------------------------------------------
// "打出来了、版本也对"不代表"打的是这个架构"。x64 的 Electron zip 装进
// arm64 目录，asar 校验照样全绿 —— 只有用户装上才发现跑不动（本机无 Rosetta，
// 连自己试都试不出来）。所以直接问二进制本身。
{
  const label = platform === 'darwin' ? '主可执行文件' : '可执行文件';
  const bin = platform === 'darwin'
    ? path.join(appPath, 'Contents', 'MacOS', 'AI Browser')
    : path.join(
      distDir,
      fs.readdirSync(distDir).find((n) => n.endsWith(`-${platform}-${arch}`)),
      platform === 'win32' ? 'AI Browser.exe' : 'AI Browser',
    );
  if (!fs.existsSync(bin)) {
    problems.push(`${label}不存在：${path.relative(ROOT, bin)}`);
    fail(`找不到${label}`);
  } else {
    let got = '';
    if (platform === 'darwin') {
      const r = require('node:child_process').spawnSync('lipo', ['-archs', bin], { encoding: 'utf8' });
      got = (r.stdout || '').trim();
    } else {
      const r = require('node:child_process').spawnSync('file', ['-b', bin], { encoding: 'utf8' });
      const out = r.stdout || '';
      got = /x86-64/.test(out) ? 'x86_64' : /aarch64|arm64/.test(out) ? 'arm64' : out.trim().slice(0, 40);
    }
    const want = arch === 'x64' ? 'x86_64' : arch;
    if (got.split(/\s+/).includes(want)) ok(`产物架构 ${got}（期望 ${want}）`);
    else {
      problems.push(`产物架构 ${got || '?'} ≠ 期望 ${want}`);
      fail(`产物架构 ${got || '?'} ≠ 期望 ${want} —— 装错了 Electron 运行时`);
    }
  }
}

// ---- 2. 版本一致 -----------------------------------------------------------
// macOS 读 bundle 的 Info.plist（用户在"关于"里看到的就是它）；Windows/Linux
// 没有 plist，读 asar 里 package.json 的 version —— 都是"产物自己声明的版本"。
let appVer = null;
if (platform === 'darwin') {
  try {
    appVer = require('node:child_process').execFileSync(
      '/usr/libexec/PlistBuddy',
      ['-c', 'Print :CFBundleShortVersionString', path.join(appPath, 'Contents', 'Info.plist')],
      { encoding: 'utf8' }
    ).trim();
  } catch { appVer = null; }
} else {
  try {
    appVer = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8')).version;
  } catch { appVer = null; }
}

if (appVer === pkg.version) {
  ok(`打包产物版本 ${appVer} 与 package.json 一致`);
} else {
  problems.push(`打包产物版本 ${appVer || '?'} ≠ package.json ${pkg.version} —— 产物是旧版，需要重新打包`);
  fail(`打包产物版本 ${appVer || '?'} ≠ package.json ${pkg.version}`);
}

// ---- 3. 内容一致：asar 里的 src/** vs 磁盘 src/** --------------------------
// @electron/asar 的 extractFile 只接受 asar 内的相对路径，且对不存在的路径抛错；
// 用它既能比对内容，也能发现"asar 里少了某个新文件"。
// 路径用 path.join 拼（Windows 需要 `\`，POSIX 需要 `/`），两边都对。

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    // node_modules 在 asar 里被 prune 过，且体量大，不参与比对
    if (e.name === 'node_modules' || e.name === '.DS_Store') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else out.push(path.relative(base, full));
  }
  return out;
}

const srcFiles = walk(path.join(ROOT, 'src'));
let same = 0;
const drifted = [];
const missing = [];
for (const rel of srcFiles) {
  const diskBuf = fs.readFileSync(path.join(ROOT, 'src', rel));
  const relInAsar = path.join('src', rel);
  let packed = null;
  try { packed = asar.extractFile(asarPath, relInAsar); } catch { /* 不存在 */ }
  if (!packed) { missing.push(rel); continue; }
  if (Buffer.compare(diskBuf, packed) === 0) same++;
  else drifted.push(`${rel}  (disk ${sha(diskBuf)} / packed ${sha(packed)})`);
}

if (missing.length) {
  problems.push(`asar 缺 ${missing.length} 个源文件（产物比源码旧）：${missing.slice(0, 5).join(', ')}`);
  fail(`asar 缺 ${missing.length} 个源文件，例：${missing.slice(0, 3).join(', ')}`);
}
if (drifted.length) {
  problems.push(`asar 有 ${drifted.length} 个文件与源码内容不同：${drifted.slice(0, 5).join(' | ')}`);
  fail(`asar 内容与源码不同（${drifted.length} 个）：`);
  for (const d of drifted.slice(0, 8)) console.log(`    ${d}`);
}
if (!missing.length && !drifted.length) {
  ok(`asar 内 src/** 与源码逐字节一致（${same} 个文件）`);
}

// ---- 4. 安装产物存在且版本正确 ---------------------------------------------
// 每个平台"用户真正会下载的那个文件"不同，逐个核对。名字里带版本号，
// 所以"存在"本身就证明了版本正确（旧版文件名不会叫新版本号）。
const artifacts = platform === 'darwin'
  ? [{ label: 'dmg', rel: `AI-Browser-${pkg.version}-${arch}.dmg` }]
  : platform === 'win32'
    ? [
      { label: '便携 zip', rel: `AI-Browser-${pkg.version}-win32-x64-portable.zip` },
      // NSIS 安装器要 makensis；本机那份是 x86_64，无 Rosetta 时跑不起来。
      // 发版流程只在真的产出了安装器时才要求它 —— 用 --with-installer 明说，
      // 而不是靠"文件在就查、不在就跳过"（那种闸门在缺文件时永远绿）。
      ...(process.argv.includes('--with-installer')
        ? [{ label: '安装器', rel: path.join('installer', `AI-Browser-${pkg.version}-win32-x64-Setup.exe`) }]
        : []),
    ]
    : [{ label: 'tar.gz', rel: `AI-Browser-${pkg.version}-linux-x64.tar.gz` }];

for (const a of artifacts) {
  const full = path.join(distDir, a.rel);
  if (fs.existsSync(full)) {
    const mb = (fs.statSync(full).size / 1024 / 1024).toFixed(1);
    ok(`${a.label}就绪：${path.basename(a.rel)}（${mb} MB）`);
  } else {
    problems.push(`${path.relative(ROOT, full)} 不存在`);
    fail(`缺 ${a.label}：${a.rel}`);
  }
}

// ---- 结论 -----------------------------------------------------------------
if (problems.length) {
  console.log('');
  fail(`打包产物与源码不同步（${problems.length} 项）`);
  if (!quiet) {
    console.log('  用户装上的是旧代码，任何"已修复"的说法都不成立。');
    console.log('  修复：node scripts/build_win.cjs && node scripts/build_installer.cjs（Windows）');
    console.log('        node scripts/build_dmg.cjs（macOS）');
  }
  process.exit(1);
}
console.log('');
ok(`打包产物与源码完全同步（v${pkg.version}）`);
