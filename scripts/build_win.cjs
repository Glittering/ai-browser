'use strict';
// scripts/build_win.cjs — Windows 便携包（win32-x64）构建。
//
// 为什么单独一份而不是复用 build_dmg.cjs：后者整条链路都是 macOS 专属
// （ditto / sips / iconutil / PlistBuddy / *.app / *.dmg），在 Windows 上
// 没有可用的等价物。这里只复用它的**打包语义**（name / IGNORE 黑名单 /
// prune / asar），把平台换成 win32/x64，产物是带 AI Browser.exe 的便携目录。
//
// 产出：dist/AI Browser-win32-x64/AI Browser.exe
// 用法：node scripts/build_win.cjs
//
// 注意：Windows 版可执行文件的图标需要 .ico。build/icon.ico 由
// `node_modules/electron/dist/electron.exe scripts/make_win_icon.cjs` 从
// build/icon-dock.png 生成（七个尺寸，PNG 载荷）；缺它时会**静默**用 Electron
// 默认图标 —— 产物看起来像"没做完的 Electron 壳"，而构建日志一个字都不会提。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');

const APP_NAME = 'AI Browser';
const OUT_DIR = path.join(root, 'dist');

// 与 build_dmg.cjs 完全一致的黑名单：测试/文档/构建产物/Electron 发行版/图标母版
// 都不进安装包（src 里 from 'electron' 由 Electron 内置模块解析，不经 node_modules）。
// ⚠️ 顶层名单必须 `^` 锚死：`dist` 若按任意层级匹配，会把**依赖自己的 dist/**
// 一起删掉（实测 @modelcontextprotocol/sdk 缺 674/677、ajv 缺 337、hono 缺 559），
// 包内依赖树不自洽而构建照样"成功"。与 build_dmg.cjs 保持完全一致。
const IGNORE = new RegExp(
  // 前导 `\\/?` 不能省：packager 传进来的路径带前导分隔符（'/outputs/x.png'），
  // 只写 `^` 会让整条规则静默失效（实测体积 12.5MB → 89MB）。
  '^\\/?(?:\\.git|outputs|docs|e2e|tests|dist|build|tools|\\.github|\\.trae|\\.trae-html-share-packages|\\.exec-trail|\\.workbuddy)(\\/|$)'
  + '|(^|\\/)node_modules\\/(electron|\\.cache|\\.bin|@vitest|@esbuild|@types|@electron|jsdom|vitest)(\\/|$)'
);

// 复用本地已下载好的 electron-v<version>-win32-x64.zip，避免每次联网从 GitHub 拉
// （README 与 build_dmg 都提到这条：见到本地 zip 就 electronZipDir 指过去，完全不联网）。
function findElectronZipDir(version, platform, arch) {
  const zipName = `electron-v${version}-${platform}-${arch}.zip`;
  const roots = [];
  if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'electron', 'Cache'));
  roots.push(path.join(os.homedir(), 'AppData', 'Local', 'electron', 'Cache'));
  roots.push(path.join(os.homedir(), 'Library', 'Caches', 'electron'));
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
  if (require('./lib/no_shim.cjs')('build:win')) return;
  // @electron/packager v20 是纯 ESM，必须动态 import；导出是命名 `packager`。
  import('@electron/packager')
    .then((mod) => build(mod.packager))
    .catch((e) => { console.error('[build:win] 失败：', (e && e.stack) || e); process.exit(1); });
}

function build(packager) {
  const electronVersion = require('electron/package.json').version;
  const zipDir = findElectronZipDir(electronVersion, 'win32', 'x64');

  console.log(`[build:win] ${APP_NAME} ${pkg.version} — win32/x64`);
  console.log(`[build:win] ignore: ${IGNORE}`);
  console.log(`[build:win] electron zip: ${zipDir ? '本地缓存 ' + zipDir : '本地无缓存，将从 GitHub 下载 v' + electronVersion}`);

  const icoPath = path.join(root, 'build', 'icon.ico');

  return packager({
    dir: root,
    name: APP_NAME,
    platform: 'win32',
    arch: 'x64',
    out: OUT_DIR,
    overwrite: true,
    ignore: IGNORE,
    electronZipDir: zipDir || undefined,
    prune: true,
    asar: true,
    // 有 icon.ico 就用（会经 rcedit 写进 exe 资源）；没有则使用 Electron 默认图标。
    icon: fs.existsSync(icoPath) ? icoPath : undefined,
    win32metadata: {
      CompanyName: 'Glittering',
      FileDescription: APP_NAME,
      ProductName: APP_NAME,
    },
  }).then((paths) => {
    const out = paths[0];
    const exe = path.join(out, `${APP_NAME}.exe`);
    const ok = fs.existsSync(exe);
    console.log(`[build:win] 产物目录：${out}`);
    console.log(`[build:win] 可执行文件：${ok ? exe : '(未找到 ' + exe + ')'}`);
    if (!ok) process.exit(1);
    // 与 build_dmg 同一条闸门：asar 里每个依赖声明的入口必须真的在包里。
    // 打包"成功"不等于产物可用 —— 黑名单写宽会把依赖的 dist/ 删掉而构建照绿。
    require('./verify_asar.cjs').assertAsarDeps(out);

    // 除了 NSIS 安装器，再给一份**便携 zip**：
    //   - 有些用户没有安装权限 / 更喜欢解压即用；
    //   - 安装器要等 electron-builder 拉 NSIS 二进制，zip 不依赖它 ——
    //     万一那一步失败，至少还有一个能用的 Windows 产物。
    // 用 ditto 而不是 zip：ditto 是系统自带，且能显式关掉资源分支与扩展属性
    // （--norsrc/--noextattr），不会把 ._xxx / __MACOSX 带进 Windows 用户的包。
    const zipPath = path.join(OUT_DIR, `AI-Browser-${pkg.version}-win32-x64-portable.zip`);
    const d = require('node:child_process').spawnSync('ditto', [
      '-c', '-k', '--norsrc', '--noextattr', '--keepParent', out, zipPath,
    ], { stdio: 'inherit' });
    if (d.status !== 0) {
      console.error('[build:win] 便携 zip 打包失败（ditto）');
      process.exit(1);
    }
    console.log(`[build:win] 便携 zip：${zipPath}（${(fs.statSync(zipPath).size / 1024 / 1024).toFixed(1)} MB）`);
    return paths;
  });
}

main();
