#!/usr/bin/env node
// scripts/render_icon.cjs — 从 build/icon.svg 一键重建整条图标链：
//   SVG → 2048×2048 PNG（icon@2x.png）→ 1024 PNG（icon.png）
//       → icon.iconset/（10 个尺寸）→ icon.icns（packager 的输入）
//       → icon-dock.png（源码启动时 app.dock.setIcon 用，见下面 DOCK_CONTENT）
//
// # 为什么不用 qlmanage / rsvg-convert / ImageMagick
//   qlmanage 在受限沙箱里直接 "sandbox initialization failed: Operation not permitted"；
//   rsvg-convert / convert / inkscape 本机都没装。为一个图标引入一串系统依赖不划算。
//   而本项目**本来就自带一个完整的 Chromium**（electron 依赖），拿它渲染 SVG 是天经地义的事，
//   零新增依赖，且渲染结果和图标最终运行的引擎完全一致。
//
// # 为什么 icns 要提交、中间 png 不提交
//   build_dmg.cjs 的 icon 选项只读 build/icon.icns；icon.svg 是母版；
//   其余 png/iconset 都是本脚本的再生产物，改了 SVG 重跑本脚本即可。
//
// # 用法（必须在 Electron 下运行，不是 node）
//   npm run icons
//   等价于 node scripts/render_icon.cjs —— 脚本检测到自己在普通 node 下，
//   会用 require('electron') 返回的二进制路径把**自己**重新拉进 Electron 跑，
//   所以 macOS / Windows / Linux 同一条命令，不写死 *.app 路径。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SVG = path.join(ROOT, 'build', 'icon.svg');
const PNG_2X = path.join(ROOT, 'build', 'icon@2x.png'); // 2048×2048，母版位图
const PNG = path.join(ROOT, 'build', 'icon.png'); //    1024×1024，预览用
const ICONSET = path.join(ROOT, 'build', 'icon.iconset');
const ICNS = path.join(ROOT, 'build', 'icon.icns');
const DOCK_PNG = path.join(ROOT, 'build', 'icon-dock.png'); // 1024×1024，Dock 专用

// --png-only：只产出测试需要的两张 PNG，不重建 iconset / icns / dock 图。
const PNG_ONLY = process.argv.includes('--png-only');

// ==== Dock 专用图的缩放比（2026-10-29 实测，别随手改）=======================
//
// macOS 26/27 会给 bundle 里的 icns 套一层统一图标网格：内容先缩到约 86.7%、
// 再套 squircle。而 `app.dock.setIcon()` 拿到的是裸 NSImage，系统**不**套这层
// 网格 —— 图铺满整格。于是同一个图形出现了两个尺寸：
//
//   打包版（Info.plist 的 icns）  内容占 86.7%
//   源码启动（dock.setIcon 裸图）  内容占 100.0%
//
// 用户看到的就是"图标一会大一会小"（从 /Applications 启动 vs npm start）。
// 86.7% 不是猜的：Safari、Finder 以及我们自己的 bundle 图标，按同一口径量出来
// 都是 86~87%（scripts/check_icon.cjs 量、tests/test_icon_geometry.js 钉住）。
//
// 所以 Dock 用的这张图**预先**按 86.7% 缩好，让两条路径落到同一个尺寸。
// 满出血的 icon.png 仍然是窗口图标（Windows/Linux）与 icns 的源 —— 那里不该缩。
const DOCK_CONTENT = 0.867;

// icns 要求的全部尺寸（源图是 2048²，一律从它缩）
const SIZES = [
  [16, 'icon_16x16.png'],
  [32, 'icon_16x16@2x.png'],
  [32, 'icon_32x32.png'],
  [64, 'icon_32x32@2x.png'],
  [128, 'icon_128x128.png'],
  [256, 'icon_128x128@2x.png'],
  [256, 'icon_256x256.png'],
  [512, 'icon_256x256@2x.png'],
  [512, 'icon_512x512.png'],
  [1024, 'icon_512x512@2x.png'],
];

// 普通 node 下 require('electron') 拿到的是**二进制路径字符串**（三平台一致）。
// 用它把本脚本重新拉进 Electron：这样入口不再依赖 macOS 的 Electron.app 结构。
let electron;
try {
  electron = require('electron');
} catch (_) {
  electron = null;
}
if (typeof electron === 'string') {
  const env = { ...process.env };
  // 只要这个变量存在（哪怕空串），Electron 都会按 node 模式启动，必须删掉。
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(electron, ['--no-sandbox', '--disable-gpu', __filename, ...(PNG_ONLY ? ['--png-only'] : [])], {
    stdio: 'inherit',
    env,
  });
  process.exit(r.status ?? 1);
}
if (!electron || typeof electron.app === 'undefined') {
  console.error('[icon] 找不到 Electron 运行时（node_modules/electron 没装好？）。');
  process.exit(2);
}

const { app, BrowserWindow, nativeImage } = electron;

app.commandLine.appendSwitch('disable-gpu'); // 无头环境没有 GL，别让 GPU 进程拖后腿

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited with code ${r.status}`);
  }
}

// 用 Electron 自带的 nativeImage 缩放，替代 macOS 专属的 sips —— 三平台同一套。
function resizedPng(img, size) {
  return img.resize({ width: size, height: size, quality: 'best' }).toPNG();
}

app.whenReady().then(async () => {
  // 窗口 1024，capturePage 在 Retina 下返回 2x（2048×2048）——这就是母版位图。
  // offscreen: 离屏渲染不受"窗口不能大于屏幕可用高度"的限制；否则在 1080p
  // 笔记本上 1024×1024 会被裁成 1024×1001，图被纵向拉伸（实测）。
  const SIZE = 1024;
  const win = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    show: false,
    transparent: true,
    backgroundColor: '#00000000',
    useContentSize: true,
    webPreferences: { offscreen: true },
  });

  try {
    await win.loadFile(SVG);
    // 等一帧，确保 SVG 已经完成布局与绘制（loadFile 只保证 DOM ready）
    await new Promise((r) => setTimeout(r, 300));

    const img = await win.webContents.capturePage();
    if (img.isEmpty()) throw new Error('capturePage returned an empty image');

    const png = img.toPNG();
    const w = img.getSize().width;
    const h = img.getSize().height;
    // 非正方形说明截取被窗口约束裁过，再缩放会把图形拉变形 —— 宁可失败。
    if (w !== h) throw new Error(`capturePage 返回 ${w}x${h}，不是正方形（窗口被屏幕尺寸限制？）`);
    fs.writeFileSync(PNG_2X, png);
    const master = nativeImage.createFromBuffer(png);
    console.log(`[icon] ${path.relative(ROOT, SVG)} -> ${path.relative(ROOT, PNG_2X)} (${w}x${h}, ${png.length} bytes)`);

    // 1) 1024 预览图 / Windows·Linux 窗口图标源（三平台都要）
    fs.writeFileSync(PNG, resizedPng(master, 1024));

    if (PNG_ONLY) {
      console.log('[icon] PNG-only 模式：已生成 build/icon@2x.png 与 build/icon.png，跳过 iconset / icns / dock。');
      app.exit(0);
      return;
    }

    // 2) icns 只有 macOS 打包读；Windows 读 build/icon.ico，Linux 直接读 png。
    if (process.platform === 'darwin') {
      fs.rmSync(ICONSET, { recursive: true, force: true });
      fs.mkdirSync(ICONSET, { recursive: true });
      for (const [size, name] of SIZES) {
        fs.writeFileSync(path.join(ICONSET, name), resizedPng(master, size));
      }
      fs.rmSync(ICNS, { force: true });
      run('iconutil', ['-c', 'icns', ICONSET, '-o', ICNS]);
      const icnsSize = fs.statSync(ICNS).size;
      console.log(`[icon] iconset: ${SIZES.length} sizes -> ${path.relative(ROOT, ICNS)} (${icnsSize} bytes)`);
    } else {
      console.log(`[icon] 跳过 icns（${process.platform} 打包不读它；Windows 用 build/icon.ico）`);
    }

    // 4) Dock 专用图：同一个图形按系统图标网格缩到 DOCK_CONTENT，透明居中
    const stage = path.join(ROOT, 'build', '.dock_stage.html');
    fs.writeFileSync(stage, [
      '<!doctype html><meta charset="utf-8">',
      '<style>html,body{margin:0;background:transparent;overflow:hidden}',
      `#c{width:${SIZE}px;height:${SIZE}px;display:flex;align-items:center;justify-content:center}`,
      `#c img{width:${(SIZE * DOCK_CONTENT).toFixed(2)}px;height:${(SIZE * DOCK_CONTENT).toFixed(2)}px;display:block}</style>`,
      `<div id="c"><img src="icon.svg" alt=""></div>`,
    ].join('\n'));
    let dockPng = null;
    try {
      const dockWin = new BrowserWindow({
        width: SIZE, height: SIZE, show: false, transparent: true,
        backgroundColor: '#00000000', useContentSize: true,
        webPreferences: { offscreen: true },
      });
      await dockWin.loadFile(stage);
      await new Promise((r) => setTimeout(r, 300));
      const shot = await dockWin.webContents.capturePage();
      if (shot.isEmpty()) throw new Error('dock capture returned an empty image');
      dockPng = shot.toPNG();
      dockWin.destroy();
    } finally {
      fs.rmSync(stage, { force: true });
    }
    fs.writeFileSync(DOCK_PNG, resizedPng(nativeImage.createFromBuffer(dockPng), SIZE));
    console.log(`[icon] dock 图: ${path.relative(ROOT, DOCK_PNG)}（内容占 ${(DOCK_CONTENT * 100).toFixed(1)}%，与系统图标同尺寸）`);

    console.log('[icon] done.');
    app.exit(0);
  } catch (e) {
    console.error(`[icon] FAILED: ${e.message}`);
    app.exit(1);
  }
});
