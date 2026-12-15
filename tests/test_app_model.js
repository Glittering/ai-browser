// tests/test_app_model.js — 「实例关在闭包里」这条路的判据
//
// 这些用例存在，是因为**同一个错判发生了两次**：suxieban 与 yunser 都被
// 判成「纯 canvas、没有应用模型」，而它们分别是 fabric 5.2.1 和
// window.DrawBoard，读写能力完整。capability_probe 扫 window 扫不到实例，
// 于是把一个 A 档站点降级成「只能帧指纹」。
//
// 这里不测「函数被调用过」，而是**执行真的页面脚本**（buildAppModelSource
// 产出的那一份），用 jsdom 造出和真实站点同构的最小页面：库 → 原型方法 →
// DOM 事件监听 → 实例。探针必须在这上面真的抓到 this，单测才算过。
//
// 另一半是安全性：tee 不能改变页面行为、必须可原样卸载、expr 类不许碰原型。
// 这三条任何一条破了，都是「我的观测改了被观测对象」。
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  ADAPTERS,
  GENERIC_HINT,
  buildAppModelSource,
  summarize,
  readFabric,
  readKonva,
  readPaper,
  readCodeMirror,
  readMonaco,
  readExcalidraw,
  readLiteGraph,
} from '../src/main/app_model_source.js';

// jsdom 的 getBoundingClientRect 恒返回 0，探针要求 >4 才派发合成鼠标。
// 补一个固定尺寸（这是 jsdom 的限制，不是产品逻辑要放宽的判据）。
function makeDom(html, setup) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.HTMLElement.prototype.getBoundingClientRect = function () {
    return { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0 };
  };
  if (setup) setup(w);
  return dom;
}

function probe(dom, opts) {
  return dom.window.eval(buildAppModelSource(opts));
}

// 造一个和真实 fabric 站点同构的最小页面：
//   window.fabric → Canvas 构造器 → 原型方法 → upper-canvas 上绑 mousemove →
//   页面自己的回调调用 inst.__onMouseMove()（这正是 fabric 的绑法）
const FABRIC_PAGE = `
  window.fabric = { version: '5.2.1' };
  window.fabric.Canvas = function () {};
  fabric.Canvas.prototype.__onMouseMove = function () { return 'moved'; };
  fabric.Canvas.prototype._onMouseMove = function () { return 'inner'; };
  fabric.Canvas.prototype.renderAll = function () { this.r = (this.r || 0) + 1; return 'rendered'; };
  fabric.Canvas.prototype.getObjects = function () { return this._objs || []; };
  fabric.Canvas.prototype.add = function (o) { (this._objs = this._objs || []).push(o); return this; };
  document.body.insertAdjacentHTML('beforeend',
    '<div class="canvas-container"><canvas class="lower-canvas"></canvas><canvas class="upper-canvas"></canvas></div>');
  var inst = new fabric.Canvas();
  window.__inst = inst;
  inst._objs = [{ type: 'rect', left: 10, top: 20, width: 100, height: 50, scaleX: 2 }];
  window.__origOnMove = fabric.Canvas.prototype.__onMouseMove;
  window.__origRender = fabric.Canvas.prototype.renderAll;
  // fabric 的真实绑法：把原型事件方法绑在 upper-canvas 上。合成事件到达这里时
  // 再动态查找 inst.__onMouseMove —— 于是会不会走到 tee，取决于探针有没有先装好。
  document.querySelector('canvas.upper-canvas').addEventListener('mousemove', function () {
    inst.__onMouseMove();
  });
`;

describe('readXxx — 每个库的读取器（喂假实例，不碰页面）', () => {
  it('AM-01: fabric 读几何时把 scale 算进尺寸', () => {
    const inst = {
      getObjects: () => [
        { type: 'rect', left: 10, top: 20, width: 100, height: 50, scaleX: 2, scaleY: 1, fill: '#3b82f6' },
        { type: 'textbox', left: 5, top: 60, width: 80, height: 24, text: 'hello' },
      ],
    };
    const r = readFabric([inst]);
    expect(r.kind).toBe('objects');
    expect(r.count).toBe(2);
    expect(r.items[0].w).toBe(200);
    expect(r.items[0].h).toBe(50);
    expect(r.items[1].text).toBe('hello');
  });

  it('AM-02: supports 必须是实测 typeof，不许把清单硬编码上去', () => {
    // 只有 getObjects 的实例 → supports 里绝不能出现 toJSON/toSVG。
    const r = readFabric([{ getObjects: () => [] }]);
    expect(r.supports).toEqual(['getObjects']);
    expect(r.supports).not.toContain('toJSON');
  });

  it('AM-03: Konva 走 stage → layer → children 三层', () => {
    const stage = {
      getLayers: () => [
        {
          getChildren: () => [
            { getClassName: () => 'Rect', x: () => 5, y: () => 6 },
            { getClassName: () => 'Text', x: () => 7, y: () => 8, text: () => 'hi' },
          ],
        },
      ],
    };
    const r = readKonva([stage]);
    expect(r.count).toBe(2);
    expect(r.items[1]).toMatchObject({ type: 'Text', x: 7, y: 8, text: 'hi' });
  });

  it('AM-30: LiteGraph 读取节点、槽、连接和图空间视口，不猜页面点击坐标', () => {
    const graph = {
      _id: 'graph-1',
      version: 0.4,
      _nodes: [{
        id: 'node-a',
        type: 'video/generate',
        title: 'Video node',
        pos: [10, 20],
        size: [300, 240],
        inputs: [{ name: 'prompt', type: 'STRING', link: null }],
        outputs: [{ name: 'video', type: 'VIDEO', links: [7] }],
        widgets: [
          { name: 'prompt', type: 'customtext', value: 'A short scene' },
          { name: 'api_key', type: 'text', value: 'do-not-leak' },
        ],
      }, {
        id: 'node-b',
        type: 'video/save',
        title: 'Save video',
        pos: [420, 20],
        size: [220, 120],
        inputs: [{ name: 'video', type: 'VIDEO', link: 7 }],
        outputs: [],
        widgets: [],
      }],
      links: {
        7: { id: 7, origin_id: 'node-a', origin_slot: 0, target_id: 'node-b', target_slot: 0, type: 'VIDEO' },
      },
      _groups: [],
      list_of_graphcanvas: [{
        canvas: {
          id: 'graph-canvas',
          width: 800,
          height: 400,
          getBoundingClientRect: () => ({ x: 0, y: 12, width: 400, height: 200 }),
        },
        ds: { scale: 0.5, offset: [20, 30] },
      }],
      serialize: () => ({}),
      getNodeById: () => null,
    };
    const r = readLiteGraph([graph]);
    expect(r).toMatchObject({ kind: 'graph', count: 2, link_count: 1 });
    expect(r.graphs).toMatchObject([{ id: 'graph-1', version: 0.4, node_count: 2, link_count: 1, group_count: 0 }]);
    expect(r.supports).toEqual(['_nodes', 'links', 'serialize', 'getNodeById']);
    graph._id = { value: 'not-a-plain-id' };
    expect(readLiteGraph([graph]).graphs[0].id).toBeNull();
    expect(r.items[0]).toMatchObject({
      id: 'node-a',
      type: 'video/generate',
      pos_graph: { x: 10, y: 20 },
      size_graph: { width: 300, height: 240 },
      inputs: [{ name: 'prompt', type: 'STRING', link: null }],
      outputs: [{ name: 'video', type: 'VIDEO', links: [7] }],
      widgets: [
        { name: 'prompt', type: 'customtext', value: 'A short scene', redacted: false },
        { name: 'api_key', type: 'text', value: '[redacted]', redacted: true },
      ],
    });
    expect(r.links[0]).toMatchObject({
      id: '7', origin_id: 'node-a', origin_slot: 0,
      target_id: 'node-b', target_slot: 0, type: 'VIDEO',
    });
    expect(r.viewports[0]).toMatchObject({
      ready: true,
      canvas_id: 'graph-canvas',
      rect_frame_css: { x: 0, y: 12, width: 400, height: 200 },
      backing_store_px: { width: 800, height: 400 },
      device_pixel_ratio: 2,
      graph_to_canvas: { scale: 0.5, offset: { x: 20, y: 30 } },
      coordinate_space: 'graph_world',
      viewport_mapping: 'frame-relative only; no top-level CSS mapping inferred',
    });
  });

  it('AM-31: LiteGraph 在子窗口可见对象链中无副作用发现，不派发鼠标事件', () => {
    const graph = {
      _nodes: [{ id: 'n1', type: 'node', pos: [1, 2], size: [3, 4], inputs: [], outputs: [], widgets: [] }],
      links: {},
      serialize: () => ({}),
      getNodeById: () => null,
      list_of_graphcanvas: [],
    };
    const dom = makeDom('');
    const w = dom.window;
    w.LiteGraph = { VERSION: '0.4' };
    w.LGraph = function LGraph() {};
    w.LGraphCanvas = function LGraphCanvas() {};
    w.app = { canvasInternal: { graph } };
    const out = probe(dom, { maxItems: 50 });
    const model = out.libs.find((item) => item.lib === 'litegraph');
    expect(out.poked).toBe(0);
    expect(model).toMatchObject({ acquired: true, count: 1, kind: 'graph', instance_count: 1 });
    expect(model.items[0]).toMatchObject({ id: 'n1', pos_graph: { x: 1, y: 2 } });
    expect(model.graphs[0].node_count).toBe(1);
    expect(model.links).toEqual([]);
    dom.window.close();
  });

  it('AM-26: Konva 嵌套节点映射 Stage 变换到 viewport CSS', () => {
    const rectNode = {
      getClassName: () => 'Rect',
      id: () => 'konva-rect-1',
      x: () => 10, y: () => 20,
      getClientRect: ({ relativeTo }) => relativeTo === stage
        ? { x: 10, y: 20, width: 100, height: 50 }
        : { x: 0, y: 0, width: 0, height: 0 },
    };
    const group = {
      getClassName: () => 'Group',
      id: () => 'group-1',
      getClientRect: () => ({ x: 5, y: 10, width: 200, height: 100 }),
      getChildren: () => [rectNode],
    };
    const layer = { getChildren: () => [group] };
    const stage = {
      getLayers: () => [layer],
      width: () => 600,
      height: () => 400,
      container: () => ({ getBoundingClientRect: () => ({ x: 100, y: 50, width: 300, height: 200 }) }),
      getAbsoluteTransform: () => ({ getMatrix: () => [2, 0, 0, 2, 10, 20] }),
    };
    const r = readKonva([stage]);
    expect(r.count).toBe(2);
    expect(r.viewports[0]).toMatchObject({
      ready: true,
      stage_rect_css: { x: 100, y: 50, width: 300, height: 200 },
      stage_logical_size: { width: 600, height: 400 },
      stage_absolute_transform: [2, 0, 0, 2, 10, 20],
    });
    const leaf = r.items.find((item) => item.id === 'konva-rect-1');
    expect(leaf).toMatchObject({
      parent_ref: 'group-1',
      bounds_stage: { x: 10, y: 20, width: 100, height: 50 },
      bounds_viewport_css: { x: 115, y: 80, width: 100, height: 50 },
      center_viewport_css: { x: 165, y: 105 },
      viewport_mapping: 'exact_from_getClientRect_relativeTo_stage_and_stage_transform',
      hit_region: 'not_proven_by_scene_bounds',
    });
  });

  it('AM-24: Fabric 对象四角经 viewportTransform 映射为 viewport CSS hit bounds', () => {
    const rect = (x, y, w, h) => [
      { x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h },
    ];
    const child = {
      type: 'rect', id: 'child-1', left: 10, top: 20, width: 100, height: 50,
      getCoords: () => rect(10, 20, 100, 50),
    };
    const group = {
      type: 'group', id: 'group-1', left: 0, top: 0, width: 300, height: 200,
      getCoords: () => rect(0, 0, 300, 200),
      getObjects: () => [child],
    };
    const inst = {
      getObjects: () => [group],
      getWidth: () => 600,
      getHeight: () => 400,
      viewportTransform: [2, 0, 0, 2, 10, 20],
      upperCanvasEl: { getBoundingClientRect: () => ({ x: 100, y: 50, width: 300, height: 200 }) },
    };
    const r = readFabric([inst]);
    expect(r.count).toBe(2);
    expect(r.viewports[0]).toMatchObject({
      ready: true,
      canvas_rect_css: { x: 100, y: 50, width: 300, height: 200 },
      css_scale: { x: 0.5, y: 0.5 },
      viewport_transform: [2, 0, 0, 2, 10, 20],
    });
    const leaf = r.items.find((item) => item.id === 'child-1');
    expect(leaf).toMatchObject({
      id_stable: true,
      parent_ref: 'group-1',
      bounds_scene: { x: 10, y: 20, width: 100, height: 50 },
      bounds_viewport_css: { x: 115, y: 80, width: 100, height: 50 },
      center_viewport_css: { x: 165, y: 105 },
      viewport_mapping: 'exact_from_getCoords_and_viewportTransform',
    });
  });

  it('AM-04: paper 用 position 定坐标、bounds 只补尺寸（bounds 含描边，会偏半个线宽）', () => {
    const proj = {
      activeLayer: {
        children: [
          { className: 'Path', position: { x: 10, y: 20 }, bounds: { x: 9.5, y: 19.5, width: 30, height: 40 } },
        ],
      },
    };
    const r = readPaper([proj]);
    expect(r.items[0]).toMatchObject({ x: 10, y: 20, w: 30, h: 40 });
  });

  it('AM-05: CodeMirror / Monaco 都归一到 text', () => {
    const cm = readCodeMirror([{ getValue: () => '# t\n\n- a' }]);
    expect(cm.kind).toBe('text');
    expect(cm.items[0].text).toContain('- a');
    const mc = readMonaco([{ getValue: () => 'x=1', uri: { toString: () => 'inmemory://m1' } }]);
    expect(mc.items[0].uri).toBe('inmemory://m1');
  });

  it('AM-27: Paper 项目 bounds 经原生 projectToView 与 canvas rect 映射', () => {
    const view = {
      element: { getBoundingClientRect: () => ({ x: 100, y: 50, width: 300, height: 200 }) },
      viewSize: { width: 600, height: 400 },
      pixelRatio: 2,
      projectToView: (p) => ({ x: p.x * 2 + 10, y: p.y * 2 + 5 }),
    };
    const proj = {
      view,
      activeLayer: {
        children: [{
          className: 'Path',
          id: 'paper-1',
          position: { x: 25, y: 40 },
          bounds: { x: 10, y: 20, width: 30, height: 40 },
          children: [],
        }],
      },
    };
    const r = readPaper([proj]);
    expect(r.viewports[0]).toMatchObject({
      ready: true,
      canvas_rect_css: { x: 100, y: 50, width: 300, height: 200 },
      view_size: { width: 600, height: 400 },
      pixel_ratio: 2,
    });
    expect(r.items[0]).toMatchObject({
      id: 'paper-1',
      bounds_project: { x: 10, y: 20, width: 30, height: 40 },
      bounds_viewport_css: { x: 115, y: 72.5, width: 30, height: 40 },
      center_viewport_css: { x: 130, y: 92.5 },
      viewport_mapping: 'exact_from_paper_view_projectToView',
    });
  });

  it('AM-06: Excalidraw 走 getSceneElements', () => {
    const r = readExcalidraw([
      { getSceneElements: () => [{ type: 'rectangle', x: 1, y: 2, width: 30, height: 40 }], updateScene: () => {} },
    ]);
    expect(r.count).toBe(1);
    expect(r.items[0]).toMatchObject({ type: 'rectangle', x: 1, y: 2, w: 30, h: 40 });
    expect(r.supports).toContain('updateScene');
  });

  it('AM-28: Excalidraw zoom/scroll/offset 映射 scene bounds 到 viewport CSS', () => {
    const r = readExcalidraw([{
      getSceneElements: () => [{
        id: 'ex-1', type: 'rectangle',
        x: 20, y: 30, width: 40, height: 20, angle: 0,
        text: 'shape',
      }],
      getAppState: () => ({
        zoom: { value: 2 },
        scrollX: -10, scrollY: 5,
        offsetLeft: 100, offsetTop: 50,
        width: 800, height: 600,
      }),
      updateScene: () => {},
    }]);
    expect(r.viewports[0]).toMatchObject({
      ready: true,
      zoom: 2,
      scroll: { x: -10, y: 5 },
      offset: { x: 100, y: 50 },
      viewport_size: { width: 800, height: 600 },
    });
    expect(r.items[0]).toMatchObject({
      id: 'ex-1',
      bounds_scene: { x: 20, y: 30, width: 40, height: 20 },
      bounds_viewport_css: { x: 120, y: 120, width: 80, height: 40 },
      center_viewport_css: { x: 160, y: 140 },
      viewport_mapping: 'exact_from_excalidraw_appState_scene_to_viewport',
    });
  });

  it('AM-29: Excalidraw 旋转元素按四角映射，中心点保持不变', () => {
    const r = readExcalidraw([{
      getSceneElements: () => [{ id: 'rot', type: 'rectangle', x: 0, y: 0, width: 20, height: 10, angle: Math.PI/2 }],
      getAppState: () => ({
        zoom: { value: 1 }, scrollX: 0, scrollY: 0,
        offsetLeft: 0, offsetTop: 0, width: 300, height: 200,
      }),
    }]);
    expect(r.items[0].center_viewport_css.x).toBeCloseTo(10, 5);
    expect(r.items[0].center_viewport_css.y).toBeCloseTo(5, 5);
    expect(r.items[0].bounds_viewport_css.width).toBeCloseTo(10, 5);
    expect(r.items[0].bounds_viewport_css.height).toBeCloseTo(20, 5);
  });
});

describe('探针在真实同构页面上抓实例（执行 buildAppModelSource 的产出）', () => {
  it('AM-07: 普通页面（无库）不报假库，并给可执行的兜底', () => {
    const dom = makeDom('<canvas class="plain"></canvas>');
    const raw = probe(dom);
    expect(raw.ok).toBe(true);
    expect(raw.libs.length).toBe(0);
    const s = summarize(raw);
    expect(s.ok).toBe(true);
    expect(s.notes[0]).toBe(GENERIC_HINT);
  });

  it('AM-08: fabric 页面 —— 靠一条合成 mousemove 抓到闭包实例并读出几何', () => {
    const dom = makeDom('', (w) => w.eval(FABRIC_PAGE));
    const raw = probe(dom);
    const f = raw.libs.find((l) => l.lib === 'fabric');
    expect(f, 'fabric 应被 detect 命中').toBeTruthy();
    expect(f.acquired).toBe(true);
    expect(f.version).toBe('5.2.1');
    expect(f.count).toBe(1);
    expect(f.items[0].w).toBe(200);
    // 探针自己要说清做了什么：合成鼠标算「打扰页面」，不能假装没发生。
    expect(raw.poked).toBeGreaterThan(0);
    const s = summarize(raw);
    expect(s.side_effect).toContain('synthetic mousemove');
  });

  it('AM-09: 幂等 —— 连跑两次只包一层 tee，卸载后原型回到原始函数', () => {
    const dom = makeDom('', (w) => w.eval(FABRIC_PAGE));
    probe(dom);
    const inst = dom.window.__inst;
    probe(dom);
    // tee 不改行为：计数照常 +1，返回值原样透传。
    const before = inst.r || 0;
    expect(inst.renderAll()).toBe('rendered');
    expect(inst.r).toBe(before + 1);

    const orig = dom.window.__origRender;
    expect(dom.window.fabric.Canvas.prototype.renderAll.__aiAmTeed).toBe(true);
    dom.window.eval('window.__aiAppModel.restore()');
    expect(dom.window.fabric.Canvas.prototype.renderAll).toBe(orig);
    expect(dom.window.fabric.Canvas.prototype.renderAll.__aiAmTeed).toBeUndefined();
  });

  it('AM-10: 自愈 —— 页面自己重定义原型方法后，下一次调用要重新包上', () => {
    const dom = makeDom('', (w) => w.eval(FABRIC_PAGE));
    expect(probe(dom).libs[0].acquired).toBe(true);

    // 页面热更新把原型方法整个换掉（tee 被覆盖，标记也一起没了）
    dom.window.eval('fabric.Canvas.prototype.__onMouseMove = function(){ return "replaced"; };');
    // 清掉上次抓到的实例，否则「已有实例」会掩盖「这次没抓到」
    dom.window.eval('window.__aiAppModel.hits = {};');

    const raw2 = probe(dom);
    expect(raw2.libs[0].acquired, '重定义后必须重新包，否则第二次永远是空').toBe(true);
  });

  it('AM-11: 装了 hook 但页面从不调用 → 如实报未获取，不伪造 read_expr', () => {
    const dom = makeDom('', (w) => {
      w.eval(`
        window.fabric = { version: '5.2.1' };
        window.fabric.Canvas = function () {};
        fabric.Canvas.prototype.__onMouseMove = function () {};
        fabric.Canvas.prototype.renderAll = function () {};
        fabric.Canvas.prototype.getObjects = function () { return []; };
        document.body.insertAdjacentHTML('beforeend',
          '<div class="canvas-container"><canvas class="lower-canvas"></canvas><canvas class="upper-canvas"></canvas></div>');
      `); // 故意不 new、不绑事件
    });
    const raw = probe(dom);
    const f = raw.libs.find((l) => l.lib === 'fabric');
    expect(f.acquired).toBe(false);
    expect(f.read_expr).toBeNull();
    expect(String(f.note)).toContain('did not call it');
    const s = summarize(raw);
    expect(s.notes.join(' ')).toContain('detected but not acquired');
  });

  it('AM-12: expr 类（Konva 注册表）不得碰任何原型，也不该派发合成鼠标', () => {
    const dom = makeDom('', (w) => {
      w.eval(`
        window.Konva = { version: '9.3.0', stages: [{
          getLayers: function(){ return [{ getChildren: function(){
            return [{ getClassName: function(){return 'Rect';}, x: function(){return 5;}, y: function(){return 6;} }];
          } }]; }
        }] };
      `);
    });
    const raw = probe(dom);
    const k = raw.libs.find((l) => l.lib === 'konva');
    expect(k.acquired).toBe(true);
    expect(k.count).toBe(1);
    expect(raw.poked).toBe(0);
    expect(dom.window.__aiAppModel.hits).toEqual({});
  });

  it('AM-13: maxItems 生效且明确标出 truncated', () => {    const dom = makeDom('', (w) => {
      w.eval(FABRIC_PAGE);
      w.__inst._objs = [
        { type: 'rect', left: 1, top: 1, width: 1, height: 1 },
        { type: 'rect', left: 2, top: 2, width: 2, height: 2 },
        { type: 'rect', left: 3, top: 3, width: 3, height: 3 },
      ];
    });
    const raw = probe(dom, { maxItems: 1 });
    const f = raw.libs.find((l) => l.lib === 'fabric');
    expect(f.count).toBe(3);
    expect(f.items.length).toBe(1);
    expect(f.truncated).toBe(true);
  });
});

describe('read_expr 的可执行性', () => {
  // e2e 的 AM-E13 在单测里的对应物。最初 hook 类适配器只给了后缀
  // (`.getObjects()`)，read_expr 交出去就是这 14 个字符 —— agent 喂给
  // ui.evaluate 时 this 是 undefined，当场 TypeError，而所有其它断言照样 PASS。
  // 「字段叫 read_expr」就必须真能读。
  it('AM-21: hook 类的 read_expr 必须是能在页面顶层求值的完整表达式', () => {
    const dom = makeDom('', (w) => w.eval(FABRIC_PAGE));
    const f = probe(dom).libs.find((l) => l.lib === 'fabric');
    expect(f.acquired).toBe(true);
    expect(f.read_expr).toContain('__aiAppModel.hits.fabric[0]');
    const v = dom.window.eval(f.read_expr); // 真的求值，不是看字符串像不像
    expect(Array.isArray(v)).toBe(true);
    expect(v.length).toBe(1);
    expect(v[0].type).toBe('rect');
  });

  it('AM-22: restore 之后 read_expr 返回 null，而不是抛错', () => {
    const dom = makeDom('', (w) => w.eval(FABRIC_PAGE));
    const expr = probe(dom).libs.find((l) => l.lib === 'fabric').read_expr;
    dom.window.eval('window.__aiAppModel.restore()');
    // 失效要可判断（null），不能变成异常 —— 否则 agent 拿到的是一句
    // "TypeError: cannot read property '0' of undefined"，无从区分是页面变了
    // 还是我们拼错了。
    expect(() => dom.window.eval(expr)).not.toThrow();
    expect(dom.window.eval(expr)).toBeNull();
  });

  it('AM-23: expr 类的 read_expr 原样交给调用方（它本来就是完整表达式）', () => {
    const dom = makeDom('', (w) => {
      w.eval('window.Konva = { version: "9", stages: [{ getLayers: function(){ return []; } }] };');
    });
    const k = probe(dom).libs.find((l) => l.lib === 'konva');
    expect(k.read_expr).toBe('window.Konva.stages');
    expect(dom.window.eval(k.read_expr).length).toBe(1);
  });
});

describe('summarize — 输出契约', () => {  it('AM-14: 没有派发就不许写 side_effect（自述字段不能恒真）', () => {
    const s = summarize({ ok: true, poked: 0, libs: [] });
    expect(s.side_effect).toBeNull();
  });

  it('AM-15: 导航后钩子失效必须标出来', () => {
    const s = summarize({ ok: true, poked: 0, libs: [] });
    expect(s.stale_after_navigation).toBe(true);
    expect(s.discipline).toContain('not evidence');
  });

  it('AM-16: include_items:false 仍给 count，别把摘要变成空对象', () => {
    const s = summarize({ ok: true, poked: 0, libs: [{ lib: 'fabric', acquired: true, count: 7, items: [1, 2] }] }, { include_items: false });
    expect(s.libs[0].count).toBe(7);
    expect(s.libs[0].items).toBeUndefined();
  });

  it('AM-25: include_items:false 仍透传 viewport 几何（坐标上下文不是图元列表）', () => {
    const viewports = [{
      ready: true,
      canvas_rect_css: { x: 10, y: 20, width: 300, height: 200 },
      canvas_logical_size: { width: 600, height: 400 },
      viewport_transform: [2, 0, 0, 2, 5, 10],
    }];
    const s = summarize({
      ok: true, poked: 0,
      libs: [{ lib: 'fabric', acquired: true, count: 7, items: [1, 2], viewports }],
    }, { include_items: false });
    expect(s.libs[0].items).toBeUndefined();
    expect(s.libs[0].viewports).toEqual(viewports);
  });

  it('AM-17: 探针自身报错时透传，不当成「没有模型」', () => {
    const s = summarize({ ok: false, error: 'boom' });
    expect(s.ok).toBe(false);
    expect(s.error).toBe('boom');
  });
});

describe('适配器表自身的约束', () => {
  it('AM-18: 每条适配器都得有 id / detect / acquire / read', () => {
    for (const a of ADAPTERS) {
      expect(a.id, 'id 缺失').toBeTruthy();
      expect(a.discoverByAcquire === true || typeof a.detect === 'string', `${a.id} needs a detection contract`).toBe(true);
      expect(['hook', 'expr'], `${a.id}.acquire`).toContain(a.acquire);
      expect(typeof a.read, `${a.id}.read`).toBe('function');
      if (a.acquire === 'expr') expect(a.acquireExpr, `${a.id} 需要 acquireExpr`).toBeTruthy();
      if (a.acquire === 'hook') {
        expect(a.hookProto, `${a.id} 需要 hookProto`).toBeTruthy();
        // fabric 5 的事件入口是 __onMouseMove。只 hook 单下划线那个实测抓不到，
        // 这条断言就是那次踩坑的护栏。
        expect(a.hookMethods.length).toBeGreaterThan(0);
      }
    }
  });

  it('AM-19: fabric 的 hookMethods 必须包含双下划线的 __onMouseMove', () => {
    const f = ADAPTERS.find((a) => a.id === 'fabric');
    expect(f.hookMethods).toContain('__onMouseMove');
  });

  it('AM-20: 读取函数必须能被 String() 内联（不引用外部作用域）', () => {
    // 内联后函数体里若出现本模块的标识符，页面里执行必然 ReferenceError。
    // 用一条不含这些名字的字符串检查，成本低但抓得准。
    const forbidden = ['GENERIC_HINT', 'ADAPTERS', 'buildAppModelSource', 'summarize'];
    for (const a of ADAPTERS) {
      const src = String(a.read);
      for (const name of forbidden) {
        expect(src.includes(name), `${a.id}.read 引用了 ${name}`).toBe(false);
      }
    }
  });
});


describe('LiteGraph discovery：结构签名优先于根名称和全局构造器', () => {
  it('AM-32: 非标准 window 根名下的深层 graph 可被发现', () => {
    const dom = makeDom('', (w) => {
      const graph = {
        _nodes: [{ id: 'n1', type: 'node', pos: [1, 2], size: [3, 4], inputs: [], outputs: [], widgets: [] }],
        links: {},
        serialize: () => ({}),
        getNodeById: () => null,
      };
      w.LiteGraph = { VERSION: '0.4' };
      w.LGraph = function LGraph() {};
      w.LGraphCanvas = function LGraphCanvas() {};
      w.workflowStore = { internal: { boardState: { graph } } };
    });
    const raw = probe(dom, { maxItems: 50 });
    const model = raw.libs.find((item) => item.lib === 'litegraph');

    expect(model).toMatchObject({ acquired: true, kind: 'graph', count: 1, instance_count: 1 });
    expect(model.items[0]).toMatchObject({ id: 'n1', pos_graph: { x: 1, y: 2 } });
    dom.window.close();
  });

  it('AM-33: 没有 LiteGraph 全局构造器且没有可选方法时仍可读取结构化 graph', () => {
    const dom = makeDom('', (w) => {
      w.app = {
        canvasInternal: {
          graph: {
            _nodes: [{ id: 'n1', type: 'node', pos: [5, 6], size: [7, 8], inputs: [], outputs: [], widgets: [] }],
            links: {},
          },
        },
      };
    });
    const raw = probe(dom, { maxItems: 50 });
    const model = raw.libs.find((item) => item.lib === 'litegraph');

    expect(model).toMatchObject({ acquired: true, kind: 'graph', count: 1, instance_count: 1 });
    expect(model.items[0]).toMatchObject({ id: 'n1', pos_graph: { x: 5, y: 6 } });
    expect(model.supports).not.toContain('serialize');
    expect(model.supports).not.toContain('getNodeById');
    dom.window.close();
  });

  it('AM-34: 图模型候选发现不调用 getter，循环容器可安全终止', () => {
    const dom = makeDom('', (w) => {
      let getterCalls = 0;
      const graph = { links: {} };
      Object.defineProperty(graph, '_nodes', {
        enumerable: true,
        configurable: true,
        get() {
          getterCalls++;
          return [{ id: 'n1', type: 'node', pos: [0, 0], size: [1, 1], inputs: [], outputs: [], widgets: [] }];
        },
      });
      const state = {};
      state.self = state;
      state.graph = graph;
      w.app = { state };
      w.LiteGraph = { VERSION: '0.4' };
      w.LGraph = function LGraph() {};
      w.LGraphCanvas = function LGraphCanvas() {};
      w.__getterCalls = () => getterCalls;
    });
    const raw = probe(dom, { maxItems: 50 });
    const model = raw.libs.find((item) => item.lib === 'litegraph');

    expect(dom.window.__getterCalls()).toBe(0);
    expect(!model || !model.acquired).toBe(true);
    dom.window.close();
  });

  it('AM-35: 只有 _nodes、缺少 links 的普通对象不是 graph', () => {
    const dom = makeDom('', (w) => {
      w.LiteGraph = { VERSION: '0.4' };
      w.LGraph = function LGraph() {};
      w.LGraphCanvas = function LGraphCanvas() {};
      w.app = { state: { _nodes: [{ id: 'not-a-graph' }] } };
    });
    const raw = probe(dom, { maxItems: 50 });
    const model = raw.libs.find((item) => item.lib === 'litegraph');

    expect(!model || !model.acquired).toBe(true);
    dom.window.close();
  });
});


describe('LiteGraph discovery：坏候选不能中断整次扫描', () => {
  it('AM-36: revoked Proxy 候选被跳过，后续有效 graph 仍可读', () => {
    const dom = makeDom('', (w) => {
      const revocable = Proxy.revocable([], {});
      revocable.revoke();
      w.aBrokenCandidate = { graph: { _nodes: revocable.proxy, links: {} } };
      w.workflowStore = {
        graph: {
          _nodes: [{ id: 'valid-node', type: 'node', pos: [2, 3], size: [4, 5], inputs: [], outputs: [], widgets: [] }],
          links: {},
        },
      };
    });
    const raw = probe(dom, { maxItems: 50 });
    const model = raw.libs.find((item) => item.lib === 'litegraph');

    expect(model).toMatchObject({ acquired: true, count: 1 });
    expect(model.items[0]).toMatchObject({ id: 'valid-node' });
    dom.window.close();
  });
});


describe('LiteGraph normalized read contract', () => {
  it('AM-37: read_expr returns a fresh JSON-safe normalized projection, not live graph objects', () => {
    const dom = makeDom('', (w) => {
      let serializeCalls = 0;
      let mutationCalls = 0;
      const graph = {
        _id: 'graph-normalized',
        _nodes: [{
          id: 'node-1', type: 'test/node', title: 'Before', pos: [1, 2], size: [3, 4],
          inputs: [], outputs: [], widgets: [],
        }],
        links: {},
        serialize() { serializeCalls++; throw new Error('serialize must not run'); },
        configure() { mutationCalls++; },
      };
      graph.self = graph;
      w.workflowStore = { graph };
      w.__graphRef = graph;
      w.__readCalls = () => ({ serializeCalls, mutationCalls });
    });
    const raw = probe(dom, { maxItems: 20 });
    const model = raw.libs.find((item) => item.lib === 'litegraph');
    const first = dom.window.eval(model.read_expr);

    expect(first).toMatchObject({
      kind: 'graph',
      count: 1,
      items: [{ id: 'node-1', title: 'Before' }],
    });
    expect(() => JSON.stringify(first)).not.toThrow();
    expect(first).not.toBe(dom.window.__graphRef);
    expect(dom.window.__readCalls()).toEqual({ serializeCalls: 0, mutationCalls: 0 });

    dom.window.__graphRef._nodes[0].title = 'After';
    const second = dom.window.eval(model.read_expr);
    expect(second.items[0].title).toBe('After');
    expect(dom.window.__readCalls()).toEqual({ serializeCalls: 0, mutationCalls: 0 });
    dom.window.close();
  });

  it('AM-38: graph / node / link / slot / widget bounds report source count, returned count and truncation', () => {
    const inputs = Array.from({ length: 257 }, (_, i) => ({ name: 'in-' + i, type: 'number', link: null }));
    const outputs = [{
      name: 'out', type: 'number', links: Array.from({ length: 257 }, (_, i) => i),
    }];
    const widgets = Array.from({ length: 129 }, (_, i) => ({ name: 'widget-' + i, type: 'text', value: i }));
    const nodes = Array.from({ length: 3 }, (_, i) => ({
      id: 'node-' + i, type: 'test/node', title: 'Node ' + i, pos: [i, i], size: [1, 1],
      inputs, outputs, widgets,
    }));
    const links = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [String(i), {
      id: i, origin_id: 'node-0', origin_slot: 0, target_id: 'node-1', target_slot: 0,
    }]));
    const dom = makeDom('', (w) => {
      w.workflowStore = { graph: { _nodes: nodes, links } };
    });
    const raw = probe(dom, { maxItems: 1 });
    const model = raw.libs.find((item) => item.lib === 'litegraph');

    expect(model).toMatchObject({
      count: 3,
      returned_count: 1,
      truncated: true,
      link_count: 5,
      links_returned_count: 5,
      links_truncated: false,
      link_count_complete: false,
      graph_count: 1,
      graphs_returned_count: 1,
      graphs_truncated: true,
      graph_count_complete: false,
    });
    expect(model.items).toHaveLength(1);
    expect(model.items[0]).toMatchObject({
      input_count: 257,
      inputs_returned_count: 256,
      inputs_truncated: true,
      output_count: 1,
      outputs_returned_count: 1,
      outputs_truncated: false,
      widget_count: 129,
      widgets_returned_count: 128,
      widgets_truncated: true,
    });
    expect(model.items[0].outputs[0]).toMatchObject({
      links_count: 257,
      links_returned_count: 256,
      links_truncated: true,
    });
    dom.window.close();
  });

  it('AM-39: normalized model reader never invokes data-field accessors', () => {
    const dom = makeDom('', (w) => {
      let getterCalls = 0;
      const node = { id: 'safe-node', type: 'test/node', pos: [1, 2], size: [3, 4], inputs: [], outputs: [], widgets: [] };
      Object.defineProperty(node, 'title', {
        enumerable: true,
        configurable: true,
        get() {
          getterCalls++;
          return 'must not be read';
        },
      });
      w.workflowStore = { graph: { _nodes: [node], links: {} } };
      w.__getterCalls = () => getterCalls;
    });
    const raw = probe(dom, { maxItems: 20 });
    const model = raw.libs.find((item) => item.lib === 'litegraph');

    expect(dom.window.__getterCalls()).toBe(0);
    expect(model.items[0].title).toBeNull();
    dom.window.close();
  });
});


describe('LiteGraph normalized read contract: expression lifetime and public summary', () => {
  it('AM-40: old read_expr in a new document without the reader hub returns null, not an exception', () => {
    const dom = makeDom('', (w) => {
      w.workflowStore = { graph: { _nodes: [{ id: 'n1', type: 'node', pos: [0, 0], size: [1, 1], inputs: [], outputs: [], widgets: [] }], links: {} } };
    });
    const raw = probe(dom, { maxItems: 20 });
    const expr = raw.libs.find((item) => item.lib === 'litegraph').read_expr;
    const nextDocument = makeDom('');

    expect(() => nextDocument.window.eval(expr)).not.toThrow();
    expect(nextDocument.window.eval(expr)).toBeNull();
    dom.window.close();
    nextDocument.window.close();
  });

  it('AM-41: summarize exposes read counts, truncation and source completeness to callers', () => {
    const dom = makeDom('', (w) => {
      const nodes = Array.from({ length: 3 }, (_, i) => ({
        id: 'node-' + i, type: 'node', pos: [i, i], size: [1, 1], inputs: [], outputs: [], widgets: [],
      }));
      w.workflowStore = { graph: { _nodes: nodes, links: {} } };
    });
    const raw = probe(dom, { maxItems: 1 });
    const summary = summarize(raw);
    const model = summary.libs.find((item) => item.lib === 'litegraph');

    expect(model).toMatchObject({
      count: 3,
      returned_count: 1,
      truncated: true,
      graph_count: 1,
      graphs_returned_count: 1,
      graph_count_complete: false,
      graphs_truncated: true,
      count_complete: false,
    });
    dom.window.close();
  });
});


describe('LiteGraph normalized read contract: graph groups', () => {
  it('AM-42: graph groups expose normalized fields and source/returned/truncated counts', () => {
    const groups = Array.from({ length: 257 }, (_, i) => ({
      id: i, title: 'Group ' + i, pos: [i, i + 1], size: [100, 80], color: '#abcdef',
    }));
    const result = readLiteGraph([{
      _id: 'group-graph', _nodes: [], links: {}, _groups: groups,
    }]);
    const graph = result.graphs[0];

    expect(result).toMatchObject({
      group_count: 257,
      groups_returned_count: 256,
      groups_truncated: true,
    });
    expect(graph).toMatchObject({
      group_count: 257,
      groups_returned_count: 256,
      groups_truncated: true,
    });
    expect(result.groups[0]).toMatchObject({
      id: '0',
      title: 'Group 0',
      graph_id: 'group-graph',
      pos_graph: { x: 0, y: 1 },
      size_graph: { width: 100, height: 80 },
      color: '#abcdef',
    });
  });
});


describe('LiteGraph normalized read contract: unknown totals stay explicitly unknown', () => {
  it('AM-43: link table enumeration failure does not report a complete zero total', () => {
    const links = new Proxy({}, {
      ownKeys() { throw new Error('links are not enumerable'); },
    });
    const result = readLiteGraph([{ _nodes: [], links }]);

    expect(result).toMatchObject({
      link_count: 0,
      links_returned_count: 0,
      links_truncated: false,
      link_count_complete: false,
    });
    expect(result.graphs[0].link_count_complete).toBe(false);
  });

  it('AM-44: an _groups accessor is skipped and group count completeness is false', () => {
    let getterCalls = 0;
    const graph = { _nodes: [], links: {} };
    Object.defineProperty(graph, '_groups', {
      enumerable: true,
      get() {
        getterCalls++;
        return [{ id: 'hidden-group' }];
      },
    });
    const result = readLiteGraph([graph]);

    expect(getterCalls).toBe(0);
    expect(result).toMatchObject({
      group_count: 0,
      groups_returned_count: 0,
      group_count_complete: false,
    });
    expect(result.graphs[0].group_count_complete).toBe(false);
  });

  it('AM-45: input collection accessors are skipped and their count is not claimed complete', () => {
    let getterCalls = 0;
    const node = { id: 'node-1', type: 'node', pos: [0, 0], size: [1, 1], outputs: [], widgets: [] };
    Object.defineProperty(node, 'inputs', {
      enumerable: true,
      get() {
        getterCalls++;
        return [{ name: 'hidden-input', type: 'string', link: null }];
      },
    });
    const result = readLiteGraph([{ _nodes: [node], links: {} }]);

    expect(getterCalls).toBe(0);
    expect(result.items[0]).toMatchObject({
      input_count: 0,
      inputs_returned_count: 0,
      inputs_truncated: true,
      input_count_complete: false,
    });
  });
});


describe('App Model write capability is unverified until independently tested', () => {
  it('AM-46: LiteGraph reports observed API methods separately from structural support fields', () => {
    const proto = {
      add() {},
      remove() {},
      clear() {},
      connect() {},
      configure() {},
    };
    const graph = Object.assign(Object.create(proto), {
      _nodes: [],
      links: {},
    });
    const result = readLiteGraph([graph]);

    expect(result.api_methods_present).toEqual(['add', 'remove', 'clear', 'connect', 'configure']);
    expect(result.api_method_evidence).toBe('own_or_prototype_data_function_descriptor');
    expect(result.supports).toContain('_nodes');
    expect(result.supports).toContain('links');
    expect(result.write_state).toBe('unverified');
    expect(result.write_verified).toBe(false);
  });

  it('AM-47: summarize preserves legacy supports but marks every write hint as an unverified candidate', () => {
    const summary = summarize({
      ok: true,
      libs: [{
        lib: 'fabric',
        acquired: true,
        kind: 'objects',
        count: 1,
        items: [{ id: 'obj-1' }],
        supports: ['getObjects'],
        write_hint: 'add(new fabric.Rect(...))',
      }],
    });
    const model = summary.libs[0];

    expect(model.supports).toEqual(['getObjects']);
    expect(model.api_methods_present).toBeNull();
    expect(model.write_state).toBe('unverified');
    expect(model.write_verified).toBe(false);
    expect(model.write_candidate_hint).toBe('add(new fabric.Rect(...))');
    expect(model.write_hint).toMatch(/UNVERIFIED candidate only/i);
    expect(model.write_hint).toContain('add(new fabric.Rect(...))');
    expect(summary.discipline).toMatch(/independent read-back/i);
  });
});
