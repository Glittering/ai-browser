// e2e/app_model_ws.cjs — 「实例关在闭包里」这条路，必须在真浏览器里成立一次
//
// 单测（tests/test_app_model.js）证明的是逻辑：库指纹怎么认、tee 怎么装、
// read 怎么归一。但它跑在 jsdom 上，而 jsdom 的 getBoundingClientRect 恒 0、
// 没有真实事件派发链路 —— 也就是说，"派发一条合成 mousemove 就能让页面
// 自己的代码走到 tee" 这个核心假设，在单测里是被 mock 兜住的。
//
// 这个套件把那层兜底拿掉：真 Electron、真 Chromium、真事件、真原型。
// 它要回答的问题只有一个 —— 在一个 window 上没有模型、实例只在闭包里的画布上，
// ui.capabilities{deep:true} 能不能把模型挖出来，并且把路线推荐改对。
//
// Run:  AI_BROWSER_PORT=9333 node e2e/app_model_ws.cjs

const { windowEnv } = require('./_window_mode.cjs');
const harness = require("./_harness.cjs");
const http = require("node:http");
const net = require("node:net");
const { spawn } = require("node:child_process");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const { Browser } = require(path.join(ROOT, "tools/browser.cjs"));
const WS_HOST = "127.0.0.1";
const WS_PORT = Number(process.env.AI_BROWSER_PORT) || 9223;
const GLOBAL_TIMEOUT_MS = Number(process.env.AI_BROWSER_E2E_TIMEOUT_MS) || 180000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- fixtures -------------------------------------------------------------
//
// 三个页面刻意做成同一个形状（库 → 原型方法 → DOM 事件 → 实例），差别只在
// 实例怎么藏：fabric 藏在闭包（唯一出路是 tee + 派发），Konva 自己在
// Konva.stages 里登记（不需要碰原型），plain 什么都没有（阴性对照）。

const FABRIC_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<title>AM-fabric</title>
<style>html,body{margin:0}canvas{width:600px;height:400px;display:block;position:absolute;left:0;top:0}</style>
</head><body>
<div class="canvas-container"><canvas class="lower-canvas" width="600" height="400"></canvas><canvas class="upper-canvas" width="600" height="400"></canvas></div>
<script>
  // 只保留探针真正用到的表面：能认出库、能读到对象、能算 supports。
  // 不是完整 fabric —— 这个 fixture 要测的是探针，不是 fabric 本身。
  window.fabric = { version: 'fixture-1' };
  window.fabric.Canvas = function () {};
  fabric.Canvas.prototype.__onMouseMove = function () { return 'moved'; };
  fabric.Canvas.prototype.renderAll = function () { this.n = (this.n || 0) + 1; return 'rendered'; };
  fabric.Canvas.prototype.getObjects = function () { return this._objs || []; };
  fabric.Canvas.prototype.toJSON = function () { return { objects: this._objs || [] }; };
  fabric.Canvas.prototype.toSVG = function () { return '<svg/>'; };
  fabric.Canvas.prototype.loadFromJSON = function () {};
  fabric.Canvas.prototype.add = function (o) { (this._objs = this._objs || []).push(o); };
  fabric.Canvas.prototype.remove = function () {};

  var inst = new fabric.Canvas();
  inst.upperCanvasEl = document.querySelector('canvas.upper-canvas');
  inst.lowerCanvasEl = document.querySelector('canvas.lower-canvas');
  inst.getWidth = function () { return 600; };
  inst.getHeight = function () { return 400; };
  inst.viewportTransform = [1.5, 0, 0, 1.5, 5, 10];
  inst._objs = [
    { type: 'rect', id: 'rect-1', left: 10, top: 20, width: 100, height: 50, scaleX: 2, fill: '#3b82f6',
      getCoords: function () {
        var x=Number(this.left)||0, y=Number(this.top)||0;
        var w=(Number(this.width)||0)*(Number(this.scaleX)||1);
        var h=(Number(this.height)||0)*(Number(this.scaleY)||1);
        return [{x,y},{x:x+w,y},{x:x+w,y:y+h},{x,y:y+h}];
      } },
    { type: 'textbox', id: 'text-1', left: 5, top: 90, width: 80, height: 24, text: 'fixture-hello',
      getCoords: function () { return [{x:5,y:90},{x:85,y:90},{x:85,y:114},{x:5,y:114}]; } }
  ];
  // 关键：实例**不挂 window**，只在闭包里 —— 与 suxieban 的真实形态一致。
  window.__amSeen = 0;
  window.__canvasClick = null;
  document.querySelector('canvas.upper-canvas').addEventListener('mousemove', function () {
    window.__amSeen++;
    inst.__onMouseMove();
  });
  document.querySelector('canvas.upper-canvas').addEventListener('click', function (e) {
    window.__canvasClick = { x: e.clientX, y: e.clientY, isTrusted: e.isTrusted };
  });
  var dragState = null;
  document.querySelector('canvas.upper-canvas').addEventListener('mousedown', function (e) {
    var o=inst._objs[0], sx=(e.clientX-5)/1.5, sy=(e.clientY-10)/1.5;
    var w=o.width*o.scaleX, h=o.height*(o.scaleY||1);
    if (sx>=o.left&&sx<=o.left+w&&sy>=o.top&&sy<=o.top+h) {
      dragState={x:e.clientX,y:e.clientY,left:o.left,top:o.top,object:o};
    }
  });
  document.querySelector('canvas.upper-canvas').addEventListener('mousemove', function (e) {
    if (!dragState) return;
    dragState.object.left=dragState.left+(e.clientX-dragState.x)/1.5;
    dragState.object.top=dragState.top+(e.clientY-dragState.y)/1.5;
  });
  document.querySelector('canvas.upper-canvas').addEventListener('mouseup', function (e) {
    if (!dragState) return;
    window.__canvasDrag={isTrusted:e.isTrusted,left:dragState.object.left,top:dragState.object.top};
    dragState=null;
  });
</script>
</body></html>`;

const KONVA_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<title>AM-konva</title><style>html,body{margin:0}#stage{width:600px;height:400px;position:absolute;left:0;top:0}canvas{width:600px;height:400px;display:block}</style></head><body>
<div id="stage"><canvas></canvas></div>
<script>
  var stage = {
    container: function () { return document.getElementById('stage'); },
    width: function () { return 600; },
    height: function () { return 400; },
    getAbsoluteTransform: function () { return { getMatrix: function () { return [2,0,0,2,10,20]; } }; },
    getLayers: function () {
      return [{ getChildren: function () {
        var group = {
          getClassName: function () { return 'Group'; },
          id: function () { return 'konva-group'; },
          getClientRect: function () { return { x: 5, y: 10, width: 200, height: 100 }; },
          getChildren: function () {
            return [{
              getClassName: function () { return 'Rect'; },
              id: function () { return 'konva-rect'; },
              x: function () { return 5; }, y: function () { return 6; },
              getClientRect: function (opts) {
                return opts && opts.relativeTo === stage
                  ? { x: 10, y: 20, width: 100, height: 50 }
                  : { x: 0, y: 0, width: 0, height: 0 };
              }
            }];
          }
        };
        return [
          group,
          { getClassName: function () { return 'Text'; }, x: function () { return 7; }, y: function () { return 8; }, text: function () { return 'konva-hi'; } }
        ];
      } }];
    }
  };
  window.Konva = { version: 'fixture-9', stages: [stage] };
</script>
</body></html>`;

const PLAIN_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<title>AM-plain</title></head><body><h1>nothing here</h1><canvas></canvas></body></html>`;


const PAPER_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<title>AM-paper</title>
<style>html,body{margin:0}canvas{width:300px;height:200px;display:block}</style></head><body>
<canvas width="600" height="400"></canvas>
<script>
  var view = {
    element: document.querySelector('canvas'),
    viewSize: { width: 600, height: 400 },
    pixelRatio: 2,
    projectToView: function (p) { return { x: p.x * 2 + 10, y: p.y * 2 + 5 }; }
  };
  window.paper = {
    version: 'fixture-paper',
    projects: [{
      view: view,
      activeLayer: { children: [{
        className: 'Path', id: 'paper-1',
        position: { x: 25, y: 40 },
        bounds: { x: 10, y: 20, width: 30, height: 40 },
        visible: true, locked: false, selected: false, children: []
      }] }
    }]
  };
  var paperItem = window.paper.projects[0].activeLayer.children[0];
  window.__paperClick = null; window.__paperDrag = null;
  function paperScreenBounds() {
    var r=view.element.getBoundingClientRect(), b=paperItem.bounds;
    var p=view.projectToView({x:b.x,y:b.y}), q=view.projectToView({x:b.x+b.width,y:b.y+b.height});
    return {x:r.x+p.x*r.width/view.viewSize.width,y:r.y+p.y*r.height/view.viewSize.height,
      w:(q.x-p.x)*r.width/view.viewSize.width,h:(q.y-p.y)*r.height/view.viewSize.height};
  }
  var paperDrag = null;
  view.element.addEventListener('click',function(e){window.__paperClick={x:e.clientX,y:e.clientY,isTrusted:e.isTrusted};});
  view.element.addEventListener('mousedown',function(e){
    var b=paperScreenBounds();
    if(e.clientX>=b.x&&e.clientX<=b.x+b.w&&e.clientY>=b.y&&e.clientY<=b.y+b.h)
      paperDrag={x:e.clientX,y:e.clientY,bx:paperItem.bounds.x,by:paperItem.bounds.y,px:paperItem.position.x,py:paperItem.position.y};
  });
  view.element.addEventListener('mousemove',function(e){
    if(!paperDrag)return;
    paperItem.bounds.x=paperDrag.bx+(e.clientX-paperDrag.x);
    paperItem.bounds.y=paperDrag.by+(e.clientY-paperDrag.y);
    paperItem.position.x=paperDrag.px+(e.clientX-paperDrag.x);
    paperItem.position.y=paperDrag.py+(e.clientY-paperDrag.y);
  });
  view.element.addEventListener('mouseup',function(e){
    if(!paperDrag)return;
    window.__paperDrag={isTrusted:e.isTrusted,x:paperItem.bounds.x,y:paperItem.bounds.y};
    paperDrag=null;
  });
</script>
</body></html>`;

const EXCALIDRAW_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<title>AM-excalidraw</title></head><body>
<div id="excalidraw" style="position:absolute;left:100px;top:50px;width:800px;height:600px">
  <canvas width="800" height="600" style="width:800px;height:600px"></canvas>
</div>
<script>
  var exElement = { id:'ex-1', type:'rectangle', x:20, y:30, width:40, height:20, angle:0, text:'ex-shape', isDeleted:false, locked:false };
  var exState = { zoom:{value:2}, scrollX:-10, scrollY:5, offsetLeft:100, offsetTop:50, width:800, height:600 };
  window.excalidraw = { $excalidraw: {
    getSceneElements: function () { return [exElement]; },
    getAppState: function () { return exState; },
    updateScene: function () {}
  } };
  var exCanvas = document.querySelector('canvas');
  window.__exClick = null; window.__exDrag = null;
  exCanvas.addEventListener('click',function(e){window.__exClick={x:e.clientX,y:e.clientY,isTrusted:e.isTrusted};});
  var exDrag = null;
  exCanvas.addEventListener('mousedown',function(e){
    var l=(exElement.x+exState.scrollX)*exState.zoom.value+exState.offsetLeft;
    var t=(exElement.y+exState.scrollY)*exState.zoom.value+exState.offsetTop;
    var w=exElement.width*exState.zoom.value,h=exElement.height*exState.zoom.value;
    if(e.clientX>=l&&e.clientX<=l+w&&e.clientY>=t&&e.clientY<=t+h)
      exDrag={x:e.clientX,y:e.clientY,sx:exElement.x,sy:exElement.y};
  });
  exCanvas.addEventListener('mousemove',function(e){
    if(!exDrag)return;
    exElement.x=exDrag.sx+(e.clientX-exDrag.x)/exState.zoom.value;
    exElement.y=exDrag.sy+(e.clientY-exDrag.y)/exState.zoom.value;
  });
  exCanvas.addEventListener('mouseup',function(e){
    if(!exDrag)return;
    window.__exDrag={isTrusted:e.isTrusted,x:exElement.x,y:exElement.y};
    exDrag=null;
  });
</script>
</body></html>`;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      const u = String(req.url || "");
      if (u.startsWith("/fabric")) res.end(FABRIC_PAGE);
      else if (u.startsWith("/konva")) res.end(KONVA_PAGE);
      else if (u.startsWith("/paper")) res.end(PAPER_PAGE);
      else if (u.startsWith("/excalidraw")) res.end(EXCALIDRAW_PAGE);
      else res.end(PLAIN_PAGE);
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function checkPort(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    let done = false;
    const fin = (ok) => { if (!done) { done = true; s.destroy(); resolve(ok); } };
    s.once("connect", () => fin(true));
    s.once("error", () => fin(false));
    setTimeout(() => fin(false), 500);
  });
}

function waitForPort(port, timeoutMs) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const once = async () => {
      if (await checkPort(port)) return resolve(true);
      if (Date.now() - t0 > timeoutMs) return reject(new Error("timeout waiting port " + port));
      setTimeout(once, 250);
    };
    once();
  });
}

const guard = require("./_spawn_guard.cjs");

let PASS = 0, FAIL = 0;
const check = (name, cond, detail) => {
  cond ? PASS++ : FAIL++;
  console.log(`  ${cond ? "PASS" : "FAIL"} | ${name}${detail !== undefined ? " — " + detail : ""}`);
};
const note = (text) => console.log(`  NOTE | ${text}`);

async function spawnElectron(port) {
  const electronPath = require("electron");
  const childEnv = { ...process.env, ...windowEnv('appmodel'), AI_BROWSER_PORT: String(port) };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  if (!childEnv.AI_BROWSER_USER_DATA) {
    childEnv.AI_BROWSER_USER_DATA = require('node:path').join(require('node:os').tmpdir(), `ai-browser-e2e-${port}`);
  }
  const child = spawn(electronPath, ["."], {
    cwd: ROOT, stdio: "ignore", detached: true, env: childEnv,
  });
  guard.track(child);
  await waitForPort(port, 30000);
  return child;
}

const un = (r) => (r && r.result) || r;
const cap = (b, tab, params) => b.call("ui.capabilities", Object.assign({ tab }, params || {})).then(un);

async function main() {
  const server = await startServer();
  const HOST = `http://127.0.0.1:${server.address().port}`;

  if (!(await harness.waitPortFree(WS_PORT, 15000))) {
    console.error("!! port " + WS_PORT + " 一直被占用 —— 换一个 AI_BROWSER_PORT，或先杀掉占用它的进程");
    process.exit(3);
  }

  console.log("spawn electron port", WS_PORT);
  const child = await spawnElectron(WS_PORT);
  const b = new Browser(WS_PORT);
  await b.ready();
  await harness.assertIdentity(b, child, "app-model");

  // ---- 1. 阴性对照：普通页面 ----
  //
  // 这条不是走过场：没有它，下面每一条 PASS 也可能是「探针永远报有模型」。
  console.log("\n[AM 1] 普通页面 —— deep 不许报出假库");
  const t1 = un(await b.call("ui.new_tab", { url: HOST + "/plain" }));
  await sleep(1200);
  const plainDeep = await cap(b, t1.tab, { deep: true, include_network: false });
  check("AM-E1 deep 在无库页面上不报假命中",
    plainDeep && plainDeep.app_model && plainDeep.app_model.ok === true &&
    (plainDeep.app_model.libs || []).length === 0,
    "libs=" + JSON.stringify((plainDeep.app_model && plainDeep.app_model.libs || []).map(x => x.lib)));
  check("AM-E2 无命中时路线里没有 L1_app_object_model",
    !(plainDeep.route.recommended || []).includes('L1_app_object_model'),
    "recommended=" + JSON.stringify(plainDeep.route.recommended));
  check("AM-E3 无命中时给出可执行的兜底，而不是空白",
    (plainDeep.app_model.notes || []).some((n) => /prototype/.test(n)),
    JSON.stringify(plainDeep.app_model.notes).slice(0, 120));

  // ---- 2. 开关本身：不传 deep 就不挖 ----
  console.log("\n[AM 2] fabric 页面 —— 不传 deep 时不该白跑一趟");
  const t2 = un(await b.call("ui.new_tab", { url: HOST + "/fabric" }));
  await sleep(1500);
  const noDeep = await cap(b, t2.tab, { include_network: false });
  check("AM-E4 默认 app_model=null（deep 是显式开关）", noDeep.app_model === null,
    "app_model=" + JSON.stringify(noDeep.app_model));
  check("AM-E5 默认路线里没有 L1_app_object_model",
    !(noDeep.route.recommended || []).includes('L1_app_object_model'),
    "recommended=" + JSON.stringify(noDeep.route.recommended));

  // ---- 3. 核心：deep 把闭包里的实例挖出来 ----
  console.log("\n[AM 3] fabric 页面 —— deep 挖出闭包实例并改正路线");
  const deep1 = await cap(b, t2.tab, { deep: true, include_network: false });
  const am = deep1.app_model || {};
  const fab = (am.libs || []).find((l) => l.lib === 'fabric');
  check("AM-E6 认出 fabric 并标出版本", !!fab && fab.version === 'fixture-1',
    JSON.stringify(fab && { lib: fab.lib, version: fab.version }));
  check("AM-E7 抓到闭包实例（window 上没有）", !!fab && fab.acquired === true,
    JSON.stringify(fab && { acquired: fab.acquired, note: fab.note }));
  check("AM-E8 读出对象数与几何（scale 已算进宽度）",
    !!fab && fab.count === 2 && fab.items[0].w === 200,
    JSON.stringify(fab && { count: fab.count, w0: fab.items[0] && fab.items[0].w }));
  check("AM-E9 文本对象能读回内容",
    !!fab && fab.items.some((it) => it.text === 'fixture-hello'),
    JSON.stringify(fab && fab.items.map(i => i.text).filter(Boolean)));
  check("AM-E9a Canvas viewportTransform 与 DOM rect 已读到",
    !!fab && fab.viewports && fab.viewports[0] &&
      fab.viewports[0].ready === true &&
      JSON.stringify(fab.viewports[0].viewport_transform) === JSON.stringify([1.5, 0, 0, 1.5, 5, 10]),
    JSON.stringify(fab && fab.viewports && fab.viewports[0]));
  const rectItem = fab && fab.items.find((it) => it.id === 'rect-1');
  check("AM-E9b 图元角点映射为 viewport CSS 命中框和中心",
    !!rectItem &&
      rectItem.bounds_scene &&
      rectItem.bounds_viewport_css &&
      rectItem.center_viewport_css &&
      rectItem.viewport_mapping === 'exact_from_getCoords_and_viewportTransform' &&
      Math.abs(rectItem.bounds_viewport_css.x - 20) < 0.1 &&
      Math.abs(rectItem.bounds_viewport_css.y - 40) < 0.1 &&
      Math.abs(rectItem.bounds_viewport_css.width - 300) < 0.1 &&
      Math.abs(rectItem.bounds_viewport_css.height - 75) < 0.1 &&
      Math.abs(rectItem.center_viewport_css.x - 170) < 0.1 &&
      Math.abs(rectItem.center_viewport_css.y - 77.5) < 0.1,
    JSON.stringify(rectItem && {
      scene: rectItem.bounds_scene,
      viewport: rectItem.bounds_viewport_css,
      center: rectItem.center_viewport_css,
      mapping: rectItem.viewport_mapping,
    }));
  // 以模型给出的中心点发一次真实受信 click。目标 ref 仍是 upper-canvas，
  // click.at 负责精确落点；点击后由页面自己的 click listener 回读 isTrusted。
  const upperCanvasRef = un(await b.call("ui.evaluate", {
    tab: t2.tab,
    js: "document.querySelector('canvas.upper-canvas')?.getAttribute('data-ai-id') || null"
  }));
  const canvasRef = upperCanvasRef && upperCanvasRef.value;
  const clickAt = rectItem && rectItem.center_viewport_css;
  let pointClick = null;
  if (canvasRef && clickAt) {
    try {
      pointClick = un(await b.call("ui.act", {
        tab: t2.tab, action: "click", target: canvasRef, params: { at: clickAt }
      }));
    } catch (e) { pointClick = { error: e.message }; }
  }
  const clickRead = un(await b.call("ui.evaluate", {
    tab: t2.tab, js: "window.__canvasClick"
  }));
  check("AM-E9c 使用模型中心点执行可信 Canvas 坐标点击",
    !!(canvasRef && pointClick && pointClick.success === true &&
      pointClick.click_outcome === 'dispatched' &&
      clickRead && clickRead.value && clickRead.value.isTrusted === true &&
      Math.abs(clickRead.value.x - clickAt.x) < 1.1 &&
      Math.abs(clickRead.value.y - clickAt.y) < 1.1),
    JSON.stringify({ canvasRef, pointClick, clickRead: clickRead && clickRead.value, clickAt }));
  const outsideClick = canvasRef ? un(await b.call("ui.act", {
    tab: t2.tab, action: "click", target: canvasRef, params: { at: { x: 620, y: 420 } }
  })) : null;
  const afterOutsideClick = un(await b.call("ui.evaluate", {
    tab: t2.tab, js: "window.__canvasClick"
  }));
  check("AM-E9d 画布外坐标被 hit-test 拒绝且没有第二次输入",
    !!(outsideClick && outsideClick.success === false &&
      outsideClick.click_outcome === 'blocked' &&
      afterOutsideClick && afterOutsideClick.value &&
      afterOutsideClick.value.x === clickRead.value.x &&
      afterOutsideClick.value.y === clickRead.value.y),
    JSON.stringify({ outsideClick, afterOutsideClick: afterOutsideClick && afterOutsideClick.value }));

  await b.call("ui.evaluate", { tab: t2.tab, js: "window.__canvasDrag=null" });
  let dragReceipt = null;
  try {
    dragReceipt = un(await b.call("ui.act", {
      tab: t2.tab, action: "drag", target: canvasRef,
      params: { from: clickAt, to: { x: 200, y: 97.5 }, settle_moves: 0 }
    }));
  } catch (e) { dragReceipt = { error: e.message }; }
  const dragEvidence = un(await b.call("ui.evaluate", { tab: t2.tab, js: "window.__canvasDrag" }));
  const deepAfterDrag = await cap(b, t2.tab, { deep: true, include_network: false });
  const fabAfterDrag = (deepAfterDrag.app_model && deepAfterDrag.app_model.libs || []).find((l) => l.lib === 'fabric');
  const rectAfterDrag = fabAfterDrag && fabAfterDrag.items.find((it) => it.id === 'rect-1');
  check("AM-E9e 从图元模型中心拖动时，Canvas 收到真实 mouseup",
    !!(dragReceipt && dragReceipt.success === true &&
      dragEvidence && dragEvidence.value && dragEvidence.value.isTrusted === true),
    JSON.stringify({ dragReceipt, dragEvidence: dragEvidence && dragEvidence.value }));
  check("AM-E9f 拖动后回读模型确认对象坐标真的变化",
    !!(rectAfterDrag && rectAfterDrag.bounds_scene &&
      Math.abs(rectAfterDrag.bounds_scene.x - 30) < 0.5 &&
      Math.abs(rectAfterDrag.bounds_scene.y - 33.333) < 0.5 &&
      rectAfterDrag.bounds_viewport_css &&
      Math.abs(rectAfterDrag.bounds_viewport_css.x - 50) < 0.5 &&
      Math.abs(rectAfterDrag.center_viewport_css.x - 200) < 0.5 &&
      Math.abs(rectAfterDrag.center_viewport_css.y - 97.5) < 0.5),
    JSON.stringify(rectAfterDrag && {
      scene: rectAfterDrag.bounds_scene,
      viewport: rectAfterDrag.bounds_viewport_css,
      center: rectAfterDrag.center_viewport_css,
    }));
  check("AM-E10 supports 是实测的（含 toJSON/toSVG/loadFromJSON）",
    !!fab && ['getObjects', 'toJSON', 'toSVG', 'loadFromJSON'].every((m) => (fab.supports || []).includes(m)),
    JSON.stringify(fab && fab.supports));
  check("AM-E10a App Model 明确区分读取与未验证写入",
    !!fab && fab.write_state === 'unverified' && fab.write_verified === false &&
      typeof fab.write_candidate_hint === 'string' &&
      /UNVERIFIED candidate only/.test(fab.write_hint || ''),
    JSON.stringify(fab && {
      write_state: fab.write_state,
      write_verified: fab.write_verified,
      write_candidate_hint: fab.write_candidate_hint,
      write_hint: fab.write_hint,
    }));
  check("AM-E11 路线首选被改成 L1_app_object_model",
    (deep1.route.recommended || [])[0] === 'L1_app_object_model' &&
    (deep1.route.routes || [])[0].route === 'L1_app_object_model',
    "recommended=" + JSON.stringify(deep1.route.recommended));
  check("AM-E12 探针如实报告自己派发过合成鼠标",
    typeof am.side_effect === 'string' && /synthetic mousemove/.test(am.side_effect),
    String(am.side_effect));

  // ---- 4. read_expr 必须真的可执行 ----
  //
  // 这是最容易变成装饰的一个字段：给了表达式、agent 照着跑，拿到 null 或抛错，
  // 而我们还一路 PASS。所以这里真的把它喂给 ui.evaluate。
  console.log("\n[AM 4] read_expr 直接可执行");
  const expr = fab && fab.read_expr;
  let readBack = null;
  try {
    const r = un(await b.call("ui.evaluate", { tab: t2.tab, js: 'JSON.stringify(' + expr + '.map(function(o){return o.type}))' }));
    readBack = r && r.value;
  } catch (e) { readBack = 'ERR ' + e.message; }
  check("AM-E13 read_expr 喂给 ui.evaluate 能读到同一批对象",
    typeof readBack === 'string' && readBack.includes('rect') && readBack.includes('textbox'),
    String(readBack).slice(0, 120));

  // ---- 5. 幂等：第二次调用不能因为「装过」就空 ----
  console.log("\n[AM 5] 连调两次");
  const deep2 = await cap(b, t2.tab, { deep: true, include_network: false });
  const fab2 = (deep2.app_model && deep2.app_model.libs || []).find((l) => l.lib === 'fabric');
  check("AM-E14 第二次仍拿到实例（幂等，不靠缓存）", !!fab2 && fab2.acquired === true && fab2.count === 2,
    JSON.stringify(fab2 && { acquired: fab2.acquired, count: fab2.count }));

  // ---- 6. expr 类：不碰原型、不派发鼠标 ----
  console.log("\n[AM 6] Konva 注册表 —— 纯 expr 路径");
  const t3 = un(await b.call("ui.new_tab", { url: HOST + "/konva" }));
  await sleep(1200);
  const kv = await cap(b, t3.tab, { deep: true, include_network: false });
  const konva = (kv.app_model && kv.app_model.libs || []).find((l) => l.lib === 'konva');
  check("AM-E15 Konva 走注册表拿到嵌套实例", !!konva && konva.acquired === true && konva.count === 3,
    JSON.stringify(konva && { acquired: konva.acquired, count: konva.count }));
  check("AM-E15a Konva Stage rect/尺寸/绝对变换均已采集",
    !!konva && konva.viewports && konva.viewports[0] &&
      konva.viewports[0].ready === true &&
      JSON.stringify(konva.viewports[0].stage_absolute_transform) === JSON.stringify([2,0,0,2,10,20]),
    JSON.stringify(konva && konva.viewports && konva.viewports[0]));
  const konvaRect = konva && konva.items.find((it) => it.id === 'konva-rect');
  check("AM-E15b Konva Group 子图元映射为 viewport CSS 坐标",
    !!konvaRect && konvaRect.parent_ref === 'konva-group' &&
      konvaRect.viewport_mapping === 'exact_from_getClientRect_relativeTo_stage_and_stage_transform' &&
      konvaRect.bounds_viewport_css &&
      Math.abs(konvaRect.bounds_viewport_css.x - 30) < 0.1 &&
      Math.abs(konvaRect.bounds_viewport_css.y - 60) < 0.1 &&
      Math.abs(konvaRect.center_viewport_css.x - 130) < 0.1 &&
      Math.abs(konvaRect.center_viewport_css.y - 110) < 0.1,
    JSON.stringify(konvaRect && {
      parent: konvaRect.parent_ref,
      stage: konvaRect.bounds_stage,
      viewport: konvaRect.bounds_viewport_css,
      center: konvaRect.center_viewport_css,
    }));
  check("AM-E16 expr 路径不派发合成鼠标（poked=0）",
    kv.app_model && kv.app_model.poked === 0,
    "poked=" + (kv.app_model && kv.app_model.poked));

  // ---- 7. Paper.js：使用官方 View.projectToView 变换 ----
  console.log("\\n[AM 7] Paper.js 原生 View 坐标映射");
  const t4 = un(await b.call("ui.new_tab", { url: HOST + "/paper" }));
  await sleep(1000);
  const pv = await cap(b, t4.tab, { deep: true, include_network: false });
  const paper = (pv.app_model && pv.app_model.libs || []).find((l) => l.lib === 'paper');
  const paperItem = paper && paper.items.find((it) => it.id === 'paper-1');
  check("AM-E17 Paper.js 视口和 HiDPI 元数据可读",
    !!paper && paper.acquired === true && paper.viewports && paper.viewports[0] &&
      paper.viewports[0].ready === true && paper.viewports[0].pixel_ratio === 2,
    JSON.stringify(paper && paper.viewports && paper.viewports[0]));
  check("AM-E18 Paper.js projectToView 输出映射为 viewport CSS",
    !!paperItem && paperItem.viewport_mapping === 'exact_from_paper_view_projectToView' &&
      Math.abs(paperItem.bounds_viewport_css.x - 15) < 0.1 &&
      Math.abs(paperItem.bounds_viewport_css.y - 22.5) < 0.1 &&
      Math.abs(paperItem.center_viewport_css.x - 30) < 0.1 &&
      Math.abs(paperItem.center_viewport_css.y - 42.5) < 0.1,
    JSON.stringify(paperItem && {
      project: paperItem.bounds_project,
      viewport: paperItem.bounds_viewport_css,
      center: paperItem.center_viewport_css,
    }));
  const paperCanvasRef = (un(await b.call("ui.evaluate", {tab:t4.tab,js:"document.querySelector('canvas')?.getAttribute('data-ai-id')"}))||{}).value;
  let paperClick = null;
  try {
    paperClick = un(await b.call("ui.act", {
      tab:t4.tab, action:"click", target:paperCanvasRef,
      params:{at:paperItem.center_viewport_css}
    }));
  } catch(e) { paperClick={error:e.message}; }
  const paperClickRead = un(await b.call("ui.evaluate", {tab:t4.tab,js:"window.__paperClick"}));
  check("AM-E18a Paper.js 图元中心可真实可信点击",
    !!(paperClick && paperClick.success && paperClick.click_outcome==='dispatched' &&
      paperClickRead && paperClickRead.value && paperClickRead.value.isTrusted===true &&
      Math.abs(paperClickRead.value.x-30)<1 && Math.abs(paperClickRead.value.y-42.5)<1),
    JSON.stringify({paperClick,paperClickRead:paperClickRead&&paperClickRead.value}));
  let paperDrag = null;
  try {
    paperDrag = un(await b.call("ui.act", {
      tab:t4.tab, action:"drag", target:paperCanvasRef,
      params:{from:paperItem.center_viewport_css,to:{x:50,y:57.5},settle_moves:0}
    }));
  } catch(e) { paperDrag={error:e.message}; }
  const paperDragRead = un(await b.call("ui.evaluate", {tab:t4.tab,js:"window.__paperDrag"}));
  const paperAfter = await cap(b,t4.tab,{deep:true,include_network:false});
  const paperAfterItem = ((paperAfter.app_model&&paperAfter.app_model.libs)||[]).find(l=>l.lib==='paper')?.items.find(i=>i.id==='paper-1');
  check("AM-E18b Paper.js 可信拖动后项目模型回读位置变化",
    !!(paperDrag&&paperDrag.success&&paperDragRead&&paperDragRead.value&&paperDragRead.value.isTrusted===true&&
      paperAfterItem&&paperAfterItem.bounds_project&&
      Math.abs(paperAfterItem.bounds_project.x-30)<0.5&&
      Math.abs(paperAfterItem.bounds_project.y-35)<0.5&&
      Math.abs(paperAfterItem.center_viewport_css.x-50)<0.5&&
      Math.abs(paperAfterItem.center_viewport_css.y-57.5)<0.5),
    JSON.stringify({paperDrag,paperDragRead:paperDragRead&&paperDragRead.value,after:paperAfterItem&&{
      bounds:paperAfterItem.bounds_project,center:paperAfterItem.center_viewport_css
    }}));

  // ---- 8. Excalidraw：scene → viewport uses current AppState ----
  console.log("\\n[AM 8] Excalidraw scene/viewport 状态映射");
  const t5 = un(await b.call("ui.new_tab", { url: HOST + "/excalidraw" }));
  await sleep(1000);
  const ev = await cap(b, t5.tab, { deep: true, include_network: false });
  const exc = (ev.app_model && ev.app_model.libs || []).find((l) => l.lib === 'excalidraw');
  const excItem = exc && exc.items.find((it) => it.id === 'ex-1');
  check("AM-E19 Excalidraw 当前 zoom/scroll/offset 已读到",
    !!exc && exc.acquired === true && exc.viewports && exc.viewports[0] &&
      exc.viewports[0].ready === true && exc.viewports[0].zoom === 2,
    JSON.stringify(exc && exc.viewports && exc.viewports[0]));
  check("AM-E20 Excalidraw scene 图元映射为 viewport CSS",
    !!excItem && excItem.viewport_mapping === 'exact_from_excalidraw_appState_scene_to_viewport' &&
      Math.abs(excItem.bounds_viewport_css.x - 120) < 0.1 &&
      Math.abs(excItem.bounds_viewport_css.y - 120) < 0.1 &&
      Math.abs(excItem.center_viewport_css.x - 160) < 0.1 &&
      Math.abs(excItem.center_viewport_css.y - 140) < 0.1,
    JSON.stringify(excItem && {
      scene: excItem.bounds_scene,
      viewport: excItem.bounds_viewport_css,
      center: excItem.center_viewport_css,
    }));
  const excCanvasRef = (un(await b.call("ui.evaluate", {tab:t5.tab,js:"document.querySelector('canvas')?.getAttribute('data-ai-id')"}))||{}).value;
  let excClick = null;
  try {
    excClick = un(await b.call("ui.act", {
      tab:t5.tab, action:"click", target:excCanvasRef,
      params:{at:excItem.center_viewport_css}
    }));
  } catch(e) { excClick={error:e.message}; }
  const excClickRead = un(await b.call("ui.evaluate", {tab:t5.tab,js:"window.__exClick"}));
  check("AM-E20a Excalidraw 场景中心可真实可信点击",
    !!(excClick&&excClick.success&&excClick.click_outcome==='dispatched'&&
      excClickRead&&excClickRead.value&&excClickRead.value.isTrusted===true&&
      Math.abs(excClickRead.value.x-160)<1&&Math.abs(excClickRead.value.y-140)<1),
    JSON.stringify({excClick,excClickRead:excClickRead&&excClickRead.value}));
  let excDrag = null;
  try {
    excDrag = un(await b.call("ui.act", {
      tab:t5.tab, action:"drag", target:excCanvasRef,
      params:{from:excItem.center_viewport_css,to:{x:200,y:170},settle_moves:0}
    }));
  } catch(e) { excDrag={error:e.message}; }
  const excDragRead = un(await b.call("ui.evaluate", {tab:t5.tab,js:"window.__exDrag"}));
  const excAfter = await cap(b,t5.tab,{deep:true,include_network:false});
  const excAfterItem = ((excAfter.app_model&&excAfter.app_model.libs)||[]).find(l=>l.lib==='excalidraw')?.items.find(i=>i.id==='ex-1');
  check("AM-E20b Excalidraw 可信拖动后 AppState 映射回读新位置",
    !!(excDrag&&excDrag.success&&excDragRead&&excDragRead.value&&excDragRead.value.isTrusted===true&&
      excAfterItem&&excAfterItem.bounds_scene&&
      Math.abs(excAfterItem.bounds_scene.x-40)<0.5&&
      Math.abs(excAfterItem.bounds_scene.y-45)<0.5&&
      excAfterItem.bounds_viewport_css&&
      Math.abs(excAfterItem.center_viewport_css.x-200)<0.5&&
      Math.abs(excAfterItem.center_viewport_css.y-170)<0.5),
    JSON.stringify({excDrag,excDragRead:excDragRead&&excDragRead.value,after:excAfterItem&&{
      scene:excAfterItem.bounds_scene,viewport:excAfterItem.bounds_viewport_css,
      center:excAfterItem.center_viewport_css
    }}));

  for (const t of [t1.tab, t2.tab, t3.tab, t4.tab, t5.tab]) {
    try { await b.call("ui.close_tab", { tab: t }); } catch (e) {}
  }

  console.log(`\nPASS=${PASS} FAIL=${FAIL}`);
  server.close();
  try { process.kill(-child.pid, "SIGTERM"); } catch (e) {}
  process.exit(FAIL ? 1 : 0);
}

const timer = setTimeout(() => {
  console.error("!! 全局超时 —— 观测窗要比被测行为长一个量级，这一次仍然不够");
  process.exit(2);
}, GLOBAL_TIMEOUT_MS);
timer.unref && timer.unref();

main().catch((e) => {
  console.error("!! " + (e && e.stack || e));
  process.exit(1);
});
