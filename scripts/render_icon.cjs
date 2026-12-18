#!/usr/bin/env node
// scripts/render_icon.cjs — 从 build/icon.svg 一键重建整条图标链：
//   SVG → 满出血 1024 PNG（icon@2x.png / icon.png，Windows·Linux 窗口图标）
//       → macOS 网格画布（1024 画布内 824×824 主体、四边留 100px）
//           → icon-dock.png（源码启动 app.dock.setIcon）
//           → icon.iconset/（10 个尺寸）→ icon.icns（packager 的输入）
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

// ==== macOS 图标网格与 Dock 预补偿（2026-12-19 Dock 实测）====================
//
// 1) bundle（icon.icns）：Apple HIG 1024 画布 / 824×824 主体居中（80.47%）。
//    系统会按自己的 26+ 图标形状重绘 bundle 图标（Dock 实测 WorkBuddy/WeChat/盾牌：
//    主体宽 90.36px、圆角 R=23.5px ≈ 26% 主体宽 ≈ 25% 半径 + 0.6 平滑的 squircle）。
// 2) 源码版（app.dock.setIcon）：拿到的是裸 NSImage，系统**不套**这层形状，
//    画布还会比 bundle 小 0.7%（实测同 80.47% 内容只渲染出 89.67px 宽）。
//    所以 icon-dock.png 要预先按系统的可见轮廓归一化：
//      内容占 DOCK_CONTENT = 0.814（渲染后 0.814×111.1 ≈ 90.4px，与 bundle 齐平）
//      + 主体本身就是 25.2% 半径/0.6 平滑 squircle（icon.svg），圆角 R≈23.5px。
//    只改内容占比不换形状（22.37% 圆弧）时，Dock 里实测 R 只有 21.3px、W 89.7px，
//    并排/拖拽对比 WorkBuddy 明显小一号、角也更钝 —— 别只盯 icns 源图的 22.37%。
// 3) 满出血 icon.png / icon@2x.png 仍留给 Windows/Linux 窗口图标与 icon.ico。
const GRID_CONTENT = 824 / 1024;
const DOCK_CONTENT = 0.814;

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

    // 2) 统一的无头渲染：1024 透明画布里居中放 ratio×1024 的 icon.svg。
    const renderCanvas = async (ratio, tag) => {
      const stage = path.join(ROOT, 'build', `.${tag}_stage.html`);
      fs.writeFileSync(stage, [
        '<!doctype html><meta charset="utf-8">',
        '<style>html,body{margin:0;background:transparent;overflow:hidden}',
        `#c{width:${SIZE}px;height:${SIZE}px;display:flex;align-items:center;justify-content:center}`,
        `#c img{width:${(SIZE * ratio).toFixed(2)}px;height:${(SIZE * ratio).toFixed(2)}px;display:block}</style>`,
        `<div id="c"><img src="icon.svg" alt=""></div>`,
      ].join('\n'));
      try {
        const win = new BrowserWindow({
          width: SIZE, height: SIZE, show: false, transparent: true,
          backgroundColor: '#00000000', useContentSize: true,
          webPreferences: { offscreen: true },
        });
        await win.loadFile(stage);
        await new Promise((r) => setTimeout(r, 300));
        const shot = await win.webContents.capturePage();
        if (shot.isEmpty()) throw new Error(`${tag} capture returned an empty image`);
        const gw = shot.getSize().width;
        const gh = shot.getSize().height;
        if (gw !== gh) throw new Error(`${tag} capture 返回 ${gw}x${gh}，不是正方形`);
        const out = resizedPng(nativeImage.createFromBuffer(shot.toPNG()), SIZE);
        win.destroy();
        return out;
      } finally {
        fs.rmSync(stage, { force: true });
      }
    };

    // icns 用 Apple 网格画布；dock 用预补偿画布（同形状、略大 0.7%）。
    const gridPng = await renderCanvas(GRID_CONTENT, 'grid');
    const dockPng = await renderCanvas(DOCK_CONTENT, 'dock');
    const grid = nativeImage.createFromBuffer(gridPng);
    fs.writeFileSync(DOCK_PNG, dockPng);
    console.log(`[icon] dock 图: ${path.relative(ROOT, DOCK_PNG)}（内容占 ${(DOCK_CONTENT * 100).toFixed(1)}%，预补偿裸图在 Dock 少渲染的 0.7%）`);

    // 3) icns 只有 macOS 打包读；Windows 读 build/icon.ico，Linux 直接读 png。
    if (process.platform === 'darwin') {
      fs.rmSync(ICONSET, { recursive: true, force: true });
      fs.mkdirSync(ICONSET, { recursive: true });
      for (const [size, name] of SIZES) {
        fs.writeFileSync(path.join(ICONSET, name), resizedPng(grid, size));
      }
      fs.rmSync(ICNS, { force: true });
      run('iconutil', ['-c', 'icns', ICONSET, '-o', ICNS]);
      const icnsSize = fs.statSync(ICNS).size;
      console.log(`[icon] iconset: ${SIZES.length} sizes -> ${path.relative(ROOT, ICNS)} (${icnsSize} bytes)`);
    } else {
      console.log(`[icon] 跳过 icns（${process.platform} 打包不读它；Windows 用 build/icon.ico）`);
    }

    console.log('[icon] done.');
    app.exit(0);
  } catch (e) {
    console.error(`[icon] FAILED: ${e.message}`);
    app.exit(1);
  }
});
