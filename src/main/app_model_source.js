// main/app_model_source.js — 「页面把模型关在闭包里」的通用解法
//
// 背景（2026-10-30 两轮实测，第二轮推翻了第一轮）：draw.yunser.com 与
// suxieban.com 先后被判成「纯 canvas、没有应用模型」。复测证明这个判断是**错的**：
// suxieban 是 fabric 5.2.1（`getObjects` / `toJSON` / `toSVG` / `loadFromJSON` 全在），
// yunser 有 `window.DrawBoard` 构造器（`getState` / `loadState` / `save` 全在）。
// 判错的不是站点，是找法：capability_probe 扫的是 **window 上的对象**，
// 而这两个站把实例关在闭包里，window 上只留了库本身（`window.fabric`）或构造器。
//
// 所以这里做三件事，缺一不可：
//   1. 按「库指纹」认库（DOM class / 全局构造器 / 版本号），不靠猜 window 上的名字
//   2. 在库的原型上挂一个**只记 this** 的 tee，再派发一条合成 mousemove，让页面
//      自己的代码走一趟 —— 实例就落到手里。不接管行为：Reflect.apply 原样执行
//   3. 每个库一个 read(list)，只调 getter，返回同一形状的 items
//
// 为什么不能只 hook 不认库：hook 抓到的 `this` 在压缩产物里是 `zz` / `t` 这种
// 构造器，不认识它就是一堆魔法字段。认库才知道「去哪读」。
//
// 这个模块只产字符串 + 纯函数，不依赖 Electron，可在纯 Node / jsdom 下单测。

// ---------------------------------------------------------------------------
// 每库一个读取器。签名统一为 read(list) —— list 永远是「实例数组」，
// 单个实例的库就是长度 1。统一成数组是为了 Konva.stages / paper.projects
// 这类本身就是注册表的库不必特殊处理。
//
// ⚠️ 这些函数会被 String() 内联进页面执行，**不能引用本文件作用域里的任何变量**。
// 这也是测试能直接拿同一个函数喂假对象的原因：实现与判据共用一份代码。
// ---------------------------------------------------------------------------

export function readFabric(list) {
  var items = [];
  var total = 0;
  var supports = [];
  var viewports = [];
  var errored = null;

  function boundsOf(points) {
    if (!points || !points.length) return null;
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      if (!p || !isFinite(Number(p.x)) || !isFinite(Number(p.y))) return null;
      x0 = Math.min(x0, Number(p.x)); y0 = Math.min(y0, Number(p.y));
      x1 = Math.max(x1, Number(p.x)); y1 = Math.max(y1, Number(p.y));
    }
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }

  function viewportFor(inst, canvasIndex) {
    var el = inst && (inst.upperCanvasEl || inst.lowerCanvasEl);
    var rect = null;
    try { if (el && typeof el.getBoundingClientRect === 'function') rect = el.getBoundingClientRect(); } catch (e) {}
    var width = 0, height = 0;
    try { width = Number(typeof inst.getWidth === 'function' ? inst.getWidth() : inst.width) || 0; } catch (e) {}
    try { height = Number(typeof inst.getHeight === 'function' ? inst.getHeight() : inst.height) || 0; } catch (e) {}
    var vpt = inst && Array.isArray(inst.viewportTransform) ? inst.viewportTransform.slice(0, 6).map(Number) : null;
    var validMatrix = !!(vpt && vpt.length === 6 && vpt.every(function (n) { return isFinite(n); }));
    var validRect = !!(rect && Number(rect.width) > 0 && Number(rect.height) > 0);
    var validSize = width > 0 && height > 0;
    var ready = validMatrix && validRect && validSize;
    return {
      canvas_index: canvasIndex,
      ready: ready,
      canvas_rect_css: validRect ? {
        x: Number(rect.x), y: Number(rect.y),
        width: Number(rect.width), height: Number(rect.height)
      } : null,
      canvas_logical_size: validSize ? { width: width, height: height } : null,
      viewport_transform: validMatrix ? vpt : null,
      css_scale: ready ? { x: Number(rect.width) / width, y: Number(rect.height) / height } : null,
      coordinate_space: ready ? 'viewport_css_px' : null,
      reason: ready ? null : 'requires upper/lower canvas rect, getWidth/getHeight, and six-value viewportTransform'
    };
  }

  function mapScenePoint(point, viewport) {
    var m = viewport && viewport.viewport_transform;
    var r = viewport && viewport.canvas_rect_css;
    var size = viewport && viewport.canvas_logical_size;
    if (!viewport || !viewport.ready || !point || !isFinite(Number(point.x)) || !isFinite(Number(point.y))) return null;
    var x = m[0] * Number(point.x) + m[2] * Number(point.y) + m[4];
    var y = m[1] * Number(point.x) + m[3] * Number(point.y) + m[5];
    return {
      x: r.x + x * (r.width / size.width),
      y: r.y + y * (r.height / size.height)
    };
  }

  for (var i = 0; i < list.length; i++) {
    var inst = list[i];
    var objs;
    try { objs = inst.getObjects() || []; } catch (e) { errored = String(e && e.message || e); continue; }
    var viewport = viewportFor(inst, i);
    viewports.push(viewport);
    var seen = [];
    function visit(o, path, parentRef, depth) {
      if (!o || depth > 16 || seen.indexOf(o) >= 0) return;
      seen.push(o);
      total++;
      var it = { type: String(o.type || '?'), path: path };
      var stableId = null;
      try {
        if (o.id !== undefined && o.id !== null && String(o.id)) stableId = String(o.id);
        else if (o.name !== undefined && o.name !== null && String(o.name)) stableId = String(o.name);
      } catch (e) {}
      if (stableId) { it.id = stableId; it.id_stable = true; }
      else { it.id_stable = false; }
      if (parentRef) it.parent_ref = parentRef;
      it.visible = o.visible !== false;
      // Object bounds identify a candidate point, not the library's real hit region.
      // The normal browser hit-test below only proves the canvas surface is reached.
      it.hit_region = 'not_proven_by_object_bounds';
      if (typeof o.selectable === 'boolean') it.selectable = o.selectable;
      if (typeof o.evented === 'boolean') it.evented = o.evented;

      // Keep scene geometry separate from viewport geometry. Fabric getCoords()
      // includes object/group transforms but not the canvas viewportTransform.
      var scenePoints = null;
      try {
        if (typeof o.getCoords === 'function') {
          var pts = o.getCoords();
          if (Array.isArray(pts) && pts.length >= 4) scenePoints = pts.slice(0, 4);
        }
      } catch (e) {}
      var sceneBounds = boundsOf(scenePoints);
      if (sceneBounds) {
        it.bounds_scene = {
          x: Math.round(sceneBounds.x * 100) / 100,
          y: Math.round(sceneBounds.y * 100) / 100,
          width: Math.round(sceneBounds.width * 100) / 100,
          height: Math.round(sceneBounds.height * 100) / 100
        };
        var viewportPoints = scenePoints.map(function (p) { return mapScenePoint(p, viewport); });
        var viewportBounds = viewportPoints.every(Boolean) ? boundsOf(viewportPoints) : null;
        if (viewportBounds) {
          it.bounds_viewport_css = {
            x: Math.round(viewportBounds.x * 100) / 100,
            y: Math.round(viewportBounds.y * 100) / 100,
            width: Math.round(viewportBounds.width * 100) / 100,
            height: Math.round(viewportBounds.height * 100) / 100
          };
          it.center_viewport_css = {
            x: Math.round((viewportBounds.x + viewportBounds.width / 2) * 100) / 100,
            y: Math.round((viewportBounds.y + viewportBounds.height / 2) * 100) / 100
          };
          it.viewport_mapping = 'exact_from_getCoords_and_viewportTransform';
        }
      } else {
        // Keep legacy fields, but never advertise these as an exact hit target:
        // originX/Y and rotation can move this rectangle substantially.
        it.viewport_mapping = 'unavailable_or_approximate';
      }

      it.x = Math.round(Number(o.left) || 0);
      it.y = Math.round(Number(o.top) || 0);
      it.w = Math.round((Number(o.width) || 0) * (Number(o.scaleX) || 1));
      it.h = Math.round((Number(o.height) || 0) * (Number(o.scaleY) || 1));
      if (o.text !== undefined && o.text !== null) it.text = String(o.text).slice(0, 120);
      if (typeof o.fill === 'string') it.fill = o.fill;
      if (typeof o.stroke === 'string') it.stroke = o.stroke;
      if (o.angle) it.angle = Math.round(o.angle);
      items.push(it);

      var children = null;
      try {
        if ((String(o.type || '').toLowerCase() === 'group' || Array.isArray(o._objects)) &&
            typeof o.getObjects === 'function') children = o.getObjects() || [];
      } catch (e) {}
      if (Array.isArray(children)) {
        for (var ci = 0; ci < children.length; ci++) {
          visit(children[ci], path + '/' + ci, stableId || path, depth + 1);
        }
      }
    }

    for (var j = 0; j < objs.length; j++) visit(objs[j], String(j), null, 0);

    if (!supports.length) {
      var probe = ['getObjects', 'toJSON', 'toSVG', 'loadFromJSON', 'add', 'remove', 'getActiveObject', 'setActiveObject'];
      for (var k = 0; k < probe.length; k++) {
        if (typeof inst[probe[k]] === 'function') supports.push(probe[k]);
      }
    }
  }
  return {
    kind: 'objects', count: total, items: items, supports: supports,
    viewports: viewports, error: errored,
  };
}

export function readKonva(list) {
  var items = [];
  var total = 0;
  var viewports = [];

  function asArray(collection) {
    if (!collection) return [];
    if (Array.isArray(collection)) return collection;
    try { if (typeof collection.toArray === 'function') return collection.toArray(); } catch (e) {}
    var out = [];
    try {
      var n = Number(collection.length) || 0;
      for (var i = 0; i < n && i < 10000; i++) out.push(collection[i]);
    } catch (e) {}
    return out;
  }

  function matrixFor(stage) {
    try {
      var t = stage.getAbsoluteTransform();
      var m = t && typeof t.getMatrix === 'function' ? t.getMatrix() : null;
      if (Array.isArray(m) && m.length === 6 && m.every(function (v) { return isFinite(Number(v)); })) {
        return m.map(Number);
      }
    } catch (e) {}
    return null;
  }

  function stageViewport(stage, index) {
    var container = null, rect = null, width = 0, height = 0, matrix = matrixFor(stage);
    try { container = typeof stage.container === 'function' ? stage.container() : null; } catch (e) {}
    try { if (container && container.getBoundingClientRect) rect = container.getBoundingClientRect(); } catch (e) {}
    try { width = Number(stage.width()) || 0; } catch (e) {}
    try { height = Number(stage.height()) || 0; } catch (e) {}
    var valid = !!(rect && Number(rect.width) > 0 && Number(rect.height) > 0
      && width > 0 && height > 0 && matrix);
    return {
      stage_index: index,
      ready: valid,
      stage_rect_css: valid ? {
        x: Number(rect.x), y: Number(rect.y),
        width: Number(rect.width), height: Number(rect.height)
      } : null,
      stage_logical_size: valid ? { width: width, height: height } : null,
      stage_absolute_transform: matrix,
      css_scale: valid ? { x: Number(rect.width) / width, y: Number(rect.height) / height } : null,
      coordinate_space: valid ? 'viewport_css_px' : null,
      reason: valid ? null : 'requires stage container rect, stage width/height, and getAbsoluteTransform().getMatrix()'
    };
  }

  function mapRectToViewport(bounds, viewport) {
    if (!bounds || !viewport || !viewport.ready) return null;
    var x = Number(bounds.x), y = Number(bounds.y);
    var w = Number(bounds.width), h = Number(bounds.height);
    if (![x, y, w, h].every(isFinite)) return null;
    var m = viewport.stage_absolute_transform;
    var r = viewport.stage_rect_css;
    var s = viewport.css_scale;
    var pts = [
      [x, y], [x + w, y], [x + w, y + h], [x, y + h]
    ].map(function (p) {
      var sx = m[0] * p[0] + m[2] * p[1] + m[4];
      var sy = m[1] * p[0] + m[3] * p[1] + m[5];
      return { x: r.x + sx * s.x, y: r.y + sy * s.y };
    });
    var x0 = Math.min(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
    var y0 = Math.min(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
    var x1 = Math.max(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
    var y1 = Math.max(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
    return {
      x: Math.round(x0 * 100) / 100,
      y: Math.round(y0 * 100) / 100,
      width: Math.round((x1 - x0) * 100) / 100,
      height: Math.round((y1 - y0) * 100) / 100
    };
  }

  for (var i = 0; i < list.length; i++) {
    var st = list[i];
    var viewport = stageViewport(st, i);
    viewports.push(viewport);
    var layers = [];
    try { layers = asArray(st.getLayers()); } catch (e) { continue; }

    function visit(node, path, parentRef, depth) {
      if (!node || depth > 24) return;
      total++;
      var it = {
        type: String((node.getClassName && node.getClassName()) || node.className || '?'),
        path: path,
        hit_region: 'not_proven_by_scene_bounds'
      };
      var stableId = null;
      try {
        if (typeof node.id === 'function') stableId = String(node.id() || '');
        if (!stableId && typeof node.name === 'function') stableId = String(node.name() || '');
      } catch (e) {}
      if (stableId) { it.id = stableId; it.id_stable = true; }
      else it.id_stable = false;
      if (parentRef) it.parent_ref = parentRef;
      try { if (typeof node.visible === 'function') it.visible = node.visible() !== false; } catch (e) {}
      try { if (typeof node.listening === 'function') it.listening = node.listening() !== false; } catch (e) {}
      try { if (typeof node.draggable === 'function') it.draggable = node.draggable() === true; } catch (e) {}
      try { it.x = Math.round(Number(node.x()) || 0); it.y = Math.round(Number(node.y()) || 0); } catch (e) {}
      try { if (typeof node.text === 'function' && node.text()) it.text = String(node.text()).slice(0, 120); } catch (e) {}

      var bounds = null;
      try {
        if (typeof node.getClientRect === 'function') {
          bounds = node.getClientRect({ relativeTo: st, skipShadow: true });
        }
      } catch (e) {}
      if (bounds && [bounds.x, bounds.y, bounds.width, bounds.height].every(function (v) { return isFinite(Number(v)); })) {
        it.bounds_stage = {
          x: Number(bounds.x), y: Number(bounds.y),
          width: Number(bounds.width), height: Number(bounds.height)
        };
        var mapped = mapRectToViewport(it.bounds_stage, viewport);
        if (mapped) {
          it.bounds_viewport_css = mapped;
          it.center_viewport_css = {
            x: Math.round((mapped.x + mapped.width / 2) * 100) / 100,
            y: Math.round((mapped.y + mapped.height / 2) * 100) / 100
          };
          it.viewport_mapping = 'exact_from_getClientRect_relativeTo_stage_and_stage_transform';
        } else {
          it.viewport_mapping = 'unavailable';
        }
      } else {
        it.viewport_mapping = 'unavailable';
      }
      items.push(it);

      var children = [];
      try { children = typeof node.getChildren === 'function' ? asArray(node.getChildren()) : []; } catch (e) {}
      for (var ci = 0; ci < children.length; ci++) {
        visit(children[ci], path + '/' + ci, stableId || path, depth + 1);
      }
    }

    for (var a = 0; a < layers.length; a++) {
      var layerChildren = [];
      try {
        layerChildren = layers[a] && typeof layers[a].getChildren === 'function'
          ? asArray(layers[a].getChildren()) : [];
      } catch (e) {}
      for (var b = 0; b < layerChildren.length; b++) {
        visit(layerChildren[b], String(a) + '/' + b, null, 0);
      }
    }
  }
  return {
    kind: 'nodes', count: total, items: items, viewports: viewports,
    supports: ['getLayers', 'getChildren', 'find', 'toJSON']
  };
}

export function readPaper(list) {
  var items = [];
  var total = 0;
  var viewports = [];

  function asArray(value) {
    if (!value) return [];
    if (Array.isArray(value)) return value;
    try { if (typeof value.toArray === 'function') return value.toArray(); } catch (e) {}
    var out = [];
    try { for (var i = 0; i < value.length && i < 10000; i++) out.push(value[i]); } catch (e) {}
    return out;
  }

  function mapBounds(bounds, viewport, view) {
    if (!bounds || !viewport || !viewport.ready || !view || typeof view.projectToView !== 'function') return null;
    var x = Number(bounds.x), y = Number(bounds.y);
    var w = Number(bounds.width), h = Number(bounds.height);
    if (![x, y, w, h].every(isFinite)) return null;
    var pts = [[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
    var mapped = [];
    for (var i = 0; i < pts.length; i++) {
      try {
        var p = { x: pts[i][0], y: pts[i][1] };
        var scope = viewport.scope;
        var PointCtor = scope && scope.Point;
        if (typeof PointCtor === 'function') p = new PointCtor(p.x, p.y);
        var v = view.projectToView(p);
        if (!v || !isFinite(Number(v.x)) || !isFinite(Number(v.y))) return null;
        mapped.push({
          x: viewport.canvas_rect_css.x + Number(v.x) * viewport.css_scale.x,
          y: viewport.canvas_rect_css.y + Number(v.y) * viewport.css_scale.y,
        });
      } catch (e) { return null; }
    }
    var x0 = Math.min(mapped[0].x,mapped[1].x,mapped[2].x,mapped[3].x);
    var y0 = Math.min(mapped[0].y,mapped[1].y,mapped[2].y,mapped[3].y);
    var x1 = Math.max(mapped[0].x,mapped[1].x,mapped[2].x,mapped[3].x);
    var y1 = Math.max(mapped[0].y,mapped[1].y,mapped[2].y,mapped[3].y);
    return {
      x: Math.round(x0*100)/100, y: Math.round(y0*100)/100,
      width: Math.round((x1-x0)*100)/100, height: Math.round((y1-y0)*100)/100,
    };
  }

  for (var i = 0; i < list.length; i++) {
    var proj = list[i];
    var layer = proj && proj.activeLayer;
    var view = proj && proj.view;
    var el = null, rect = null, viewSize = null, scope = null;
    try { el = view && view.element; } catch (e) {}
    try { rect = el && el.getBoundingClientRect && el.getBoundingClientRect(); } catch (e) {}
    try { viewSize = view && view.viewSize; } catch (e) {}
    try { scope = proj && (proj._scope || proj.scope); } catch (e) {}
    var valid = !!(rect && Number(rect.width)>0 && Number(rect.height)>0 &&
      viewSize && Number(viewSize.width)>0 && Number(viewSize.height)>0 &&
      view && typeof view.projectToView === 'function');
    var viewport = {
      project_index: i,
      ready: valid,
      canvas_rect_css: valid ? {
        x:Number(rect.x), y:Number(rect.y), width:Number(rect.width), height:Number(rect.height)
      } : null,
      view_size: valid ? { width:Number(viewSize.width), height:Number(viewSize.height) } : null,
      pixel_ratio: view && isFinite(Number(view.pixelRatio)) ? Number(view.pixelRatio) : null,
      css_scale: valid ? {
        x:Number(rect.width)/Number(viewSize.width),
        y:Number(rect.height)/Number(viewSize.height)
      } : null,
      coordinate_space: valid ? 'viewport_css_px' : null,
      reason: valid ? null : 'requires view.element rect, view.viewSize, and view.projectToView()',
      scope: scope,
    };
    // Scope is only used while mapping; it is not emitted in the result.
    viewports.push(viewport);
    var seen = [];
    function visit(c, path, parentRef, depth) {
      if (!c || depth > 20 || seen.indexOf(c) >= 0) return;
      seen.push(c);
      total++;
      var it = { type: String((c.className || '?')).toLowerCase(), path: path,
        hit_region: 'not_proven_by_object_bounds' };
      var stableId = null;
      try {
        if (c.id !== undefined && c.id !== null && String(c.id)) stableId = String(c.id);
        else if (c.name !== undefined && c.name !== null && String(c.name)) stableId = String(c.name);
      } catch (e) {}
      if (stableId) { it.id = stableId; it.id_stable = true; } else it.id_stable = false;
      if (parentRef) it.parent_ref = parentRef;
      try { it.visible = c.visible !== false; it.locked = c.locked === true; it.selected = c.selected === true; } catch (e) {}
      try {
        if (c.position) { it.x = Math.round(Number(c.position.x)); it.y = Math.round(Number(c.position.y)); }
        if (c.bounds) {
          if (it.x === undefined) { it.x = Math.round(Number(c.bounds.x)); it.y = Math.round(Number(c.bounds.y)); }
          it.w = Math.round(Number(c.bounds.width)); it.h = Math.round(Number(c.bounds.height));
          it.bounds_project = {
            x:Number(c.bounds.x), y:Number(c.bounds.y),
            width:Number(c.bounds.width), height:Number(c.bounds.height)
          };
          var mapped = mapBounds(it.bounds_project, viewport, view);
          if (mapped) {
            it.bounds_viewport_css = mapped;
            it.center_viewport_css = {
              x:Math.round((mapped.x+mapped.width/2)*100)/100,
              y:Math.round((mapped.y+mapped.height/2)*100)/100,
            };
            it.viewport_mapping = 'exact_from_paper_view_projectToView';
          } else {
            it.viewport_mapping = 'unavailable';
          }
        } else {
          it.viewport_mapping = 'unavailable';
        }
      } catch (e) { it.viewport_mapping = 'unavailable'; }
      try { if (c.content) it.text = String(c.content).slice(0, 120); } catch (e) {}
      items.push(it);
      var children = [];
      try { children = asArray(c.children); } catch (e) {}
      for (var j=0;j<children.length;j++) visit(children[j], path+'/'+j, stableId||path, depth+1);
    }
    var roots = asArray(layer && layer.children);
    for (var j=0;j<roots.length;j++) visit(roots[j], String(j), null, 0);
    delete viewport.scope;
  }
  return { kind:'items', count:total, items:items, viewports:viewports,
    supports:['activeLayer','project.exportJSON','view.projectToView','view.viewSize'] };
}

export function readCodeMirror(list) {
  var items = [];
  for (var i = 0; i < list.length; i++) {
    var cm = list[i];
    var v = '';
    try { v = String(cm.getValue()); } catch (e) {}
    items.push({ type: 'text', chars: v.length, text: v.slice(0, 2000) });
  }
  return { kind: 'text', count: items.length, items: items, supports: ['getValue', 'setValue', 'getDoc', 'replaceRange'] };
}

export function readMonaco(list) {
  var items = [];
  for (var i = 0; i < list.length; i++) {
    var m = list[i];
    var v = '';
    try { v = String(m.getValue()); } catch (e) {}
    var uri = '';
    try { uri = String(m.uri && m.uri.toString ? m.uri.toString() : ''); } catch (e) {}
    items.push({ type: 'text', uri: uri, chars: v.length, text: v.slice(0, 2000) });
  }
  return { kind: 'text', count: items.length, items: items, supports: ['getValue', 'setValue', 'getModel', 'applyEdits'] };
}

export function readExcalidraw(list) {
  var items = [];
  var total = 0;
  var errors = null;
  var viewports = [];

  function mapPoint(x, y, state) {
    var zoom = Number(state.zoom && state.zoom.value);
    return {
      x: (Number(x) + Number(state.scrollX)) * zoom + Number(state.offsetLeft),
      y: (Number(y) + Number(state.scrollY)) * zoom + Number(state.offsetTop),
    };
  }

  for (var i = 0; i < list.length; i++) {
    var ex = list[i];
    var els = [], state = null;
    try { els = ex.getSceneElements() || []; } catch (e) { errors = String(e && e.message || e); continue; }
    try { state = typeof ex.getAppState === 'function' ? ex.getAppState() : null; } catch (e) {}
    var zoom = state && Number(state.zoom && state.zoom.value);
    var ready = !!(state && isFinite(zoom) && zoom > 0 &&
      isFinite(Number(state.scrollX)) && isFinite(Number(state.scrollY)) &&
      isFinite(Number(state.offsetLeft)) && isFinite(Number(state.offsetTop)) &&
      Number(state.width)>0 && Number(state.height)>0);
    viewports.push({
      editor_index:i,
      ready:ready,
      coordinate_space:ready?'viewport_css_px':null,
      zoom:ready?zoom:null,
      scroll:{x:ready?Number(state.scrollX):null,y:ready?Number(state.scrollY):null},
      offset:{x:ready?Number(state.offsetLeft):null,y:ready?Number(state.offsetTop):null},
      viewport_size:ready?{width:Number(state.width),height:Number(state.height)}:null,
      reason:ready?null:'requires getAppState zoom/scroll/offset/width/height',
    });
    total += els.length;
    for (var j = 0; j < els.length; j++) {
      var e2 = els[j];
      var it = { type: String(e2.type || '?'), hit_region:'not_proven_by_element_bounds' };
      var x=Number(e2.x), y=Number(e2.y), w=Number(e2.width), h=Number(e2.height);
      it.x = Math.round(x || 0);
      it.y = Math.round(y || 0);
      it.w = Math.round(w || 0);
      it.h = Math.round(h || 0);
      if (e2.id !== undefined && e2.id !== null) { it.id=String(e2.id); it.id_stable=true; }
      else it.id_stable=false;
      it.deleted = e2.isDeleted === true;
      it.locked = e2.locked === true;
      it.angle = Number(e2.angle) || 0;
      it.bounds_scene = isFinite(x)&&isFinite(y)&&isFinite(w)&&isFinite(h)
        ? {x:x,y:y,width:w,height:h} : null;
      if (ready && it.bounds_scene) {
        var cx=x+w/2, cy=y+h/2, a=it.angle, cos=Math.cos(a), sin=Math.sin(a);
        var corners=[[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
        var pts=[];
        for(var k=0;k<corners.length;k++) {
          var dx=corners[k][0]-cx, dy=corners[k][1]-cy;
          pts.push(mapPoint(cx+dx*cos-dy*sin,cy+dx*sin+dy*cos,state));
        }
        var x0=Math.min(pts[0].x,pts[1].x,pts[2].x,pts[3].x);
        var y0=Math.min(pts[0].y,pts[1].y,pts[2].y,pts[3].y);
        var x1=Math.max(pts[0].x,pts[1].x,pts[2].x,pts[3].x);
        var y1=Math.max(pts[0].y,pts[1].y,pts[2].y,pts[3].y);
        it.bounds_viewport_css={x:x0,y:y0,width:x1-x0,height:y1-y0};
        it.center_viewport_css={x:(x0+x1)/2,y:(y0+y1)/2};
        it.viewport_mapping='exact_from_excalidraw_appState_scene_to_viewport';
      } else {
        it.viewport_mapping='unavailable';
      }
      if (typeof e2.text === 'string' && e2.text) it.text = e2.text.slice(0, 120);
      items.push(it);
    }
  }
  var sup = [];
  var probe = ['getSceneElements', 'updateScene', 'getAppState', 'history', 'scrollToContent'];
  if (list[0]) {
    for (var p = 0; p < probe.length; p++) {
      if (typeof list[0][probe[p]] === 'function') sup.push(probe[p]);
    }
  }
  return { kind:'elements', count:total, items:items, viewports:viewports, supports:sup, error:errors };
}


export function readLiteGraph(list, opts = {}) {
  var items = [], links = [], graphs = [], viewports = [], groupItems = [];
  var sourceNodeCount = 0, sourceLinkCount = 0, sourceViewportCount = 0, sourceGroupCount = 0;
  var sourceNodeCountComplete = true, sourceLinkCountComplete = true;
  var sourceViewportCountComplete = true, sourceGroupCountComplete = true;
  var supports = [], apiMethodsPresent = [];
  var maxGroups = 256;
  var maxItems = Math.max(1, Math.min(500, Number(opts.maxItems) || 200));
  var maxLinks = Math.max(200, Math.min(4000, Number(opts.maxLinks) || maxItems * 8));
  var graphList = asArray(list) || [];
  var graphDiscoveryTruncated = data(list, 'truncated') === true;

  function data(object, key) {
    if (!object || (typeof object !== 'object' && typeof object !== 'function')) return undefined;
    var descriptor;
    try { descriptor = Object.getOwnPropertyDescriptor(object, key); } catch (e) { return undefined; }
    return descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value')
      ? descriptor.value : undefined;
  }
  function asArray(value) {
    try { return Array.isArray(value) ? value : null; } catch (e) { return null; }
  }
  function hasAccessor(object, key) {
    var current = object;
    for (var depth = 0; current && depth < 6; depth++) {
      var descriptor;
      try { descriptor = Object.getOwnPropertyDescriptor(current, key); } catch (e) { return true; }
      if (descriptor) return !Object.prototype.hasOwnProperty.call(descriptor, 'value');
      try { current = Object.getPrototypeOf(current); } catch (e) { return true; }
    }
    return false;
  }
  function method(object, name) {
    var current = object;
    for (var depth = 0; current && depth < 6; depth++) {
      var descriptor;
      try { descriptor = Object.getOwnPropertyDescriptor(current, name); } catch (e) { return null; }
      if (descriptor) {
        return Object.prototype.hasOwnProperty.call(descriptor, 'value') &&
          typeof descriptor.value === 'function' ? descriptor.value : null;
      }
      try { current = Object.getPrototypeOf(current); } catch (e) { return null; }
    }
    return null;
  }
  function support(name, available, isMethod) {
    if (!available) return;
    if (supports.indexOf(name) < 0) supports.push(name);
    if (isMethod && apiMethodsPresent.indexOf(name) < 0) apiMethodsPresent.push(name);
  }
  function text(value, limit) {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return null;
    var out = String(value);
    return out.length > limit ? out.slice(0, limit) : out;
  }
  function pair(value) {
    var source = asArray(value);
    if (!source || source.length < 2) return null;
    var x = Number(data(source, '0')), y = Number(data(source, '1'));
    return isFinite(x) && isFinite(y) ? { x: x, y: y } : null;
  }
  function scalar(value, limit) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return text(value, limit);
    if (typeof value === 'number') return isFinite(value) ? value : null;
    if (typeof value === 'boolean') return value;
    return null;
  }
  function slots(values, output) {
    var source = asArray(values);
    if (!source) return [];
    var result = [];
    for (var i = 0; i < source.length && i < 256; i++) {
      var slot = data(source, String(i));
      if (!slot || typeof slot !== 'object') continue;
      var row = {
        name: text(data(slot, 'name'), 120),
        type: text(data(slot, 'type'), 80),
      };
      if (output) {
        var slotLinks = asArray(data(slot, 'links')) || [];
        row.links_count = slotLinks.length;
        row.links_count_complete = !hasAccessor(slot, 'links');
        row.links = [];
        for (var li = 0; li < slotLinks.length && li < 256; li++) {
          row.links.push(scalar(data(slotLinks, String(li)), 80));
        }
        row.links_returned_count = row.links.length;
        row.links_truncated = !row.links_count_complete || row.links.length < slotLinks.length;
      } else {
        row.link = scalar(data(slot, 'link'), 80);
      }
      var widget = data(slot, 'widget');
      if (widget && typeof widget === 'object') row.widget = text(data(widget, 'name'), 120);
      result.push(row);
    }
    return result;
  }
  function readViewport(graph) {
    var source = asArray(data(graph, 'list_of_graphcanvas')) || [];
    var countComplete = !hasAccessor(graph, 'list_of_graphcanvas');
    var result = [];
    for (var i = 0; i < source.length && i < 16; i++) {
      var instance = data(source, String(i));
      var canvas = data(instance, 'canvas');
      var ds = data(instance, 'ds');
      var rect = null;
      var getRect = method(canvas, 'getBoundingClientRect');
      try {
        if (getRect) {
          var r = getRect.call(canvas);
          if (r && [r.x, r.y, r.width, r.height].every(function (v) { return isFinite(Number(v)); })) {
            rect = { x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height) };
          }
        }
      } catch (e) {}
      function canvasValue(name) {
        var own = data(canvas, name);
        if (own !== undefined) return own;
        // Native HTMLCanvasElement fields are browser-owned accessors, not app-model fields.
        try {
          if (typeof HTMLCanvasElement !== 'undefined' && canvas instanceof HTMLCanvasElement) return canvas[name];
        } catch (e) {}
        return undefined;
      }
      var offset = pair(data(ds, 'offset'));
      var scale = Number(data(ds, 'scale'));
      var width = Number(canvasValue('width'));
      var height = Number(canvasValue('height'));
      var ready = !!(rect && rect.width > 0 && rect.height > 0 &&
        width > 0 && height > 0 && isFinite(scale) && scale > 0 && offset);
      result.push({
        canvas_id: text(canvasValue('id'), 120),
        ready: ready,
        rect_frame_css: rect,
        backing_store_px: width > 0 && height > 0 ? { width: width, height: height } : null,
        device_pixel_ratio: ready ? width / rect.width : null,
        graph_to_canvas: ready ? { scale: scale, offset: offset, formula: 'canvas_px=(graph_xy+offset)*scale' } : null,
        coordinate_space: 'graph_world',
        viewport_mapping: 'frame-relative only; no top-level CSS mapping inferred',
      });
    }
    return {
      items: result, count: source.length, truncated: result.length < source.length,
      count_complete: countComplete,
    };
  }

  var graphLimit = Math.min(graphList.length, 16);
  for (var gi = 0; gi < graphLimit; gi++) {
    var graph = data(graphList, String(gi));
    if (!graph || typeof graph !== 'object') continue;

    var nodes = asArray(data(graph, '_nodes')) || [];
    var nodeCountComplete = !hasAccessor(graph, '_nodes');
    if (!nodeCountComplete) sourceNodeCountComplete = false;
    var table = data(graph, 'links');
    var linkArray = asArray(table);
    var linkKeys = [];
    var linkSourceCount = 0;
    var graphLinkCountComplete = !hasAccessor(graph, 'links');
    if (linkArray) {
      linkSourceCount = linkArray.length;
      for (var ai = 0; ai < linkArray.length && ai < 4000; ai++) linkKeys.push(String(ai));
    } else if (table && typeof table === 'object') {
      try {
        linkKeys = Object.keys(table);
        linkSourceCount = linkKeys.length;
        if (linkKeys.length > 4000) linkKeys = linkKeys.slice(0, 4000);
      } catch (e) {
        linkKeys = [];
        graphLinkCountComplete = false;
      }
    }
    if (!graphLinkCountComplete) sourceLinkCountComplete = false;

    var graphId = text(data(graph, '_id'), 160) || text(data(graph, 'id'), 160);
    var groupsSource = asArray(data(graph, '_groups')) || [];
    var graphGroupCountComplete = !hasAccessor(graph, '_groups');
    if (!graphGroupCountComplete) sourceGroupCountComplete = false;
    sourceNodeCount += nodes.length;
    sourceLinkCount += linkSourceCount;
    sourceGroupCount += groupsSource.length;
    support('_nodes', asArray(data(graph, '_nodes')) !== null);
    support('links', !!(table && typeof table === 'object'));
    ['serialize', 'getNodeById', 'add', 'remove', 'clear', 'connect', 'configure'].forEach(function (name) {
      support(name, !!method(graph, name), true);
    });

    var graphRow = {
      id: graphId,
      version: scalar(data(graph, 'version'), 80),
      node_count: nodes.length,
      nodes_returned_count: 0,
      nodes_truncated: nodes.length > 0,
      link_count: linkSourceCount,
      link_count_complete: graphLinkCountComplete,
      links_returned_count: 0,
      links_truncated: linkSourceCount > 0,
      group_count: groupsSource.length,
      group_count_complete: graphGroupCountComplete,
      groups_returned_count: 0,
      groups_truncated: groupsSource.length > 0,
    };
    graphs.push(graphRow);

    for (var gi2 = 0; gi2 < groupsSource.length && gi2 < 256 && groupItems.length < maxGroups; gi2++) {
      var group = data(groupsSource, String(gi2));
      if (!group || typeof group !== 'object') continue;
      var groupPos = pair(data(group, 'pos'));
      var groupSize = pair(data(group, 'size'));
      var groupRow = {
        id: text(data(group, 'id'), 160),
        title: text(data(group, 'title'), 240),
        graph_id: graphId,
        color: text(data(group, 'color'), 80),
      };
      if (groupPos) groupRow.pos_graph = groupPos;
      if (groupSize) groupRow.size_graph = { width: groupSize.x, height: groupSize.y };
      groupItems.push(groupRow);
      graphRow.groups_returned_count++;
    }
    graphRow.groups_truncated = graphRow.groups_returned_count < graphRow.group_count;

    for (var ni = 0; ni < nodes.length && ni < 2000 && items.length < maxItems; ni++) {
      var node = data(nodes, String(ni));
      if (!node || typeof node !== 'object') continue;

      var pos = pair(data(node, 'pos'));
      var size = pair(data(node, 'size'));
      var inputsSource = asArray(data(node, 'inputs')) || [];
      var outputsSource = asArray(data(node, 'outputs')) || [];
      var widgetsSource = asArray(data(node, 'widgets')) || [];
      var inputsComplete = !hasAccessor(node, 'inputs');
      var outputsComplete = !hasAccessor(node, 'outputs');
      var widgetsComplete = !hasAccessor(node, 'widgets');
      var inputRows = slots(inputsSource, false);
      var outputRows = slots(outputsSource, true);
      var row = {
        id: text(data(node, 'id'), 160),
        type: text(data(node, 'type'), 240),
        title: text(data(node, 'title'), 240),
        graph_id: graphId,
        inputs: inputRows,
        outputs: outputRows,
        input_count: inputsSource.length,
        input_count_complete: inputsComplete,
        inputs_returned_count: inputRows.length,
        inputs_truncated: !inputsComplete || inputRows.length < inputsSource.length,
        output_count: outputsSource.length,
        output_count_complete: outputsComplete,
        outputs_returned_count: outputRows.length,
        outputs_truncated: !outputsComplete || outputRows.length < outputsSource.length,
        widget_count: widgetsSource.length,
        widget_count_complete: widgetsComplete,
        widgets: [],
      };
      if (pos) row.pos_graph = pos;
      if (size) row.size_graph = { width: size.x, height: size.y };
      var mode = data(node, 'mode');
      if (typeof mode === 'number') row.mode = mode;
      var flags = data(node, 'flags');
      if (flags && typeof flags === 'object') {
        row.flags = {
          collapsed: data(flags, 'collapsed') === true,
          pinned: data(flags, 'pinned') === true,
        };
      }
      for (var wi = 0; wi < widgetsSource.length && wi < 128; wi++) {
        var widget = data(widgetsSource, String(wi));
        if (!widget || typeof widget !== 'object') continue;
        var name = text(data(widget, 'name'), 120);
        var sensitive = /token|secret|password|api.?key|authorization|cookie|credential/i.test(name || '');
        row.widgets.push({
          name: name,
          type: text(data(widget, 'type'), 80),
          value: sensitive ? '[redacted]' : scalar(data(widget, 'value'), 2000),
          redacted: sensitive,
        });
      }
      row.widgets_returned_count = row.widgets.length;
      row.widgets_truncated = !widgetsComplete || row.widgets.length < widgetsSource.length;
      items.push(row);
      graphRow.nodes_returned_count++;
    }
    graphRow.nodes_truncated = graphRow.nodes_returned_count < graphRow.node_count;

    for (var li = 0; li < linkKeys.length && li < 4000 && links.length < maxLinks; li++) {
      var key = linkKeys[li];
      var link = data(table, key);
      if (!link || typeof link !== 'object') continue;
      var nestedState = data(link, '_state');
      var state = nestedState && typeof nestedState === 'object' ? nestedState : link;
      var origin = data(state, 'origin_id');
      if (origin === undefined) origin = data(state, 'originNodeId');
      var target = data(state, 'target_id');
      if (target === undefined) target = data(state, 'targetNodeId');
      var originSlot = data(state, 'origin_slot');
      if (originSlot === undefined) originSlot = data(state, 'originSlot');
      var targetSlot = data(state, 'target_slot');
      if (targetSlot === undefined) targetSlot = data(state, 'targetSlot');
      var linkId = data(state, 'id');
      if (linkId === undefined) linkId = data(link, 'id');
      if (linkId === undefined) linkId = key;
      var linkType = data(state, 'type');
      if (linkType === undefined) linkType = data(link, 'type');
      links.push({
        id: text(linkId, 100),
        graph_id: graphId,
        origin_id: text(origin, 160),
        origin_slot: scalar(originSlot, 80),
        target_id: text(target, 160),
        target_slot: scalar(targetSlot, 80),
        type: text(linkType, 100),
      });
      graphRow.links_returned_count++;
    }
    graphRow.links_truncated = graphRow.links_returned_count < graphRow.link_count;

    var viewportRows = readViewport(graph);
    sourceViewportCount += viewportRows.count;
    if (!viewportRows.count_complete) sourceViewportCountComplete = false;
    for (var vi = 0; vi < viewportRows.items.length; vi++) {
      var viewport = viewportRows.items[vi];
      viewport.graph_id = graphId;
      viewports.push(viewport);
    }
    graphRow.viewport_count = viewportRows.count;
    graphRow.viewport_count_complete = viewportRows.count_complete;
    graphRow.viewports_returned_count = viewportRows.items.length;
    graphRow.viewports_truncated = viewportRows.truncated;
  }

  var graphsTruncated = graphDiscoveryTruncated || graphList.length > graphLimit;
  var nodesTruncated = sourceNodeCount > items.length;
  var linksTruncated = sourceLinkCount > links.length;
  var viewportsTruncated = sourceViewportCount > viewports.length;
  var groupsTruncated = sourceGroupCount > groupItems.length;
  return {
    kind: 'graph',
    count: sourceNodeCount,
    returned_count: items.length,
    truncated: nodesTruncated,
    count_complete: !graphsTruncated,
    link_count: sourceLinkCount,
    links_returned_count: links.length,
    links_truncated: linksTruncated,
    link_count_complete: sourceLinkCountComplete && !graphsTruncated,
    graph_count: graphList.length,
    graph_count_complete: !graphsTruncated,
    count_complete: sourceNodeCountComplete && !graphsTruncated,
    graphs_returned_count: graphs.length,
    graphs_truncated: graphsTruncated,
    group_count: sourceGroupCount,
    group_count_complete: sourceGroupCountComplete && !graphsTruncated,
    groups_returned_count: groupItems.length,
    groups_truncated: groupsTruncated,
    viewport_count: sourceViewportCount,
    viewport_count_complete: sourceViewportCountComplete && !graphsTruncated,
    viewports_returned_count: viewports.length,
    viewports_truncated: viewportsTruncated,
    items: items,
    links: links,
    graphs: graphs,
    groups: groupItems,
    viewports: viewports,
    supports: supports,
    api_methods_present: apiMethodsPresent,
    api_method_evidence: 'own_or_prototype_data_function_descriptor',
    write_state: 'unverified',
    write_verified: false,
    error: null,
  };
}
// ---------------------------------------------------------------------------
// 适配器表 —— 每条都写明「怎么认出来」「实例从哪来」「怎么读」。
//
// acquire 只有两种取值：
//   'hook'  → 原型 tee + 合成鼠标（实例在闭包里，只能等页面自己走一趟）
//   'expr'  → 页面里现成的注册表 / DOM 属性 / 全局 API（不需要碰任何原型）
//
// 能用 'expr' 的一律用 'expr'：不包装原型就没有副作用，也不需要卸载。
// ---------------------------------------------------------------------------
const LITEGRAPH_ACQUIRE_EXPR = "(function () {\n  var found = [], seen = [], visited = 0, truncated = false;\n  function ownData(v, k) {\n    if (!v || (typeof v !== 'object' && typeof v !== 'function')) return undefined;\n    var d = null;\n    try { d = Object.getOwnPropertyDescriptor(v, k); } catch (e) {}\n    return d && Object.prototype.hasOwnProperty.call(d, 'value') ? d.value : undefined;\n  }\n  function isGraph(v) {\n    try {\n      if (!v || typeof v !== 'object') return false;\n      var nodes = ownData(v, '_nodes');\n      var links = ownData(v, 'links');\n      return Array.isArray(nodes) && !!links && typeof links === 'object';\n    } catch (e) { return false; }\n  }\n  function walk(v, depth) {\n    if (!v || typeof v !== 'object' || seen.indexOf(v) >= 0) return;\n    if (depth > 4 || visited >= 800) {\n      truncated = true;\n      return;\n    }\n    visited++;\n    seen.push(v);\n    if (isGraph(v)) {\n      if (found.indexOf(v) < 0) {\n        if (found.length < 16) found.push(v);\n        else truncated = true;\n      }\n      return;\n    }\n    var keys = [];\n    try {\n      keys = Object.keys(v);\n      if (keys.length > 80) truncated = true;\n      keys = keys.slice(0, 80);\n    } catch (e) { return; }\n    for (var i = 0; i < keys.length; i++) {\n      var k = keys[i];\n      if (/token|secret|password|api.?key|authorization|cookie|credential/i.test(k)) continue;\n      var d = null;\n      try { d = Object.getOwnPropertyDescriptor(v, k); } catch (e) {}\n      if (!d || !Object.prototype.hasOwnProperty.call(d, 'value')) continue;\n      walk(d.value, depth + 1);\n    }\n  }\n  var roots = [];\n  try {\n    roots = Object.keys(window);\n    if (roots.length > 512) truncated = true;\n    roots = roots.slice(0, 512);\n  } catch (e) {}\n  var ignoredRoots = /^(window|self|globalThis|frames|parent|top|document|location|navigator|history|performance|crypto|screen|localStorage|sessionStorage|indexedDB|caches|customElements|console|process|module|exports)$/i;\n  var hint = /(app|editor|graph|store|canvas|workspace|comfy|litegraph|monaco|codemirror|diagram|flow|rh|state|editorState|doc|documentModel)/i;\n  for (var pass = 0; pass < 2 && visited < 800; pass++) {\n    for (var i = 0; i < roots.length && visited < 800; i++) {\n      var key = roots[i];\n      if (ignoredRoots.test(key) || hint.test(key) !== (pass === 0)) continue;\n      var d = null;\n      try { d = Object.getOwnPropertyDescriptor(window, key); } catch (e) {}\n      if (d && Object.prototype.hasOwnProperty.call(d, 'value') && d.value && typeof d.value === 'object') walk(d.value, 0);\n    }\n  }\n  found.truncated = truncated || visited >= 800;\n  return found;\n})()";

export const ADAPTERS = [
  {
    id: 'litegraph',
    detect: null,
    discoverByAcquire: true,
    version: null,
    acquire: 'expr',
    acquireExpr: LITEGRAPH_ACQUIRE_EXPR,
    read: readLiteGraph,
    readExpr: null,
    writeHint: 'Use graph APIs (add/remove/connect/configure), not direct _nodes or links mutation; re-read nodes and links after each change.',
  },

  {
    id: 'fabric',
    // 双重指纹：DOM class（lower-canvas / canvas-container）+ 全局库对象。
    // 只看 class 会误判那些用了 fabric 但删了 class 的站点；只看 window.fabric
    // 会误判引了库却没初始化的页面。
    detect: '!!(window.fabric && window.fabric.Canvas && window.fabric.Canvas.prototype && document.querySelector("canvas.lower-canvas"))',
    version: '(window.fabric && window.fabric.version) || null',
    acquire: 'hook',
    hookProto: 'window.fabric.Canvas.prototype',
    // ```__onMouseMove`` 是 fabric 5 的真正事件入口。只 hook `_onMouseMove`
    // 实测完全抓不到（那一个是内层实现，DOM 上绑的是双下划线那个）。
    hookMethods: ['__onMouseMove', '_onMouseMove', 'renderAll', 'requestRenderAll', 'renderTopLayer', 'add', 'remove', 'setActiveObject'],
    read: readFabric,
    readExpr: '.getObjects()',
    writeHint: 'add(new fabric.Rect({...})) / loadFromJSON(snapshot) / remove(obj) — then re-read getObjects()',
  },
  {
    id: 'konva',
    detect: '!!(window.Konva && window.Konva.stages && window.Konva.stages.length)',
    version: '(window.Konva && window.Konva.version) || null',
    acquire: 'expr',
    // Konva 自己维护了全局 stage 注册表，不必 hook。
    acquireExpr: 'window.Konva.stages',
    read: readKonva,
    readExpr: 'window.Konva.stages',
    writeHint: 'new Konva.Rect({...}).addTo(layer); layer.batchDraw()',
  },
  {
    id: 'paper',
    detect: '!!(window.paper && window.paper.projects && window.paper.projects.length)',
    version: '(window.paper && window.paper.version) || null',
    acquire: 'expr',
    acquireExpr: 'window.paper.projects',
    read: readPaper,
    readExpr: 'window.paper.projects',
    writeHint: 'new paper.Path.Rectangle({...}); paper.project.view.update()',
  },
  {
    id: 'excalidraw',
    detect: '!!(window.excalidraw && window.excalidraw.$excalidraw && typeof window.excalidraw.$excalidraw.getSceneElements === "function")',
    version: null,
    acquire: 'expr',
    acquireExpr: '[window.excalidraw.$excalidraw]',
    read: readExcalidraw,
    readExpr: 'window.excalidraw.$excalidraw.getSceneElements()',
    writeHint: 'updateScene({elements:[...]}) — 官方站 window 上没有模型，这条路只在「站点把它包出来」时成立',
  },
  {
    id: 'codemirror',
    detect: '!!document.querySelector(".CodeMirror")',
    version: null,
    acquire: 'expr',
    // CM5 把实例挂在宿主元素上（el.CodeMirror），这是官方约定，不必 hook。
    acquireExpr: '(function(){var n=document.querySelectorAll(".CodeMirror"),o=[];for(var i=0;i<n.length;i++){if(n[i].CodeMirror)o.push(n[i].CodeMirror)}return o})()',
    read: readCodeMirror,
    readExpr: 'document.querySelector(".CodeMirror").CodeMirror.getValue()',
    writeHint: 'setValue(text) — 写完回读 getValue()',
  },
  {
    id: 'monaco',
    detect: '!!(window.monaco && window.monaco.editor && typeof window.monaco.editor.getModels === "function")',
    version: null,
    acquire: 'expr',
    // 全局 API 直接给全部 model，是所有编辑器里最省事的一个。
    acquireExpr: 'window.monaco.editor.getModels()',
    read: readMonaco,
    readExpr: 'window.monaco.editor.getModels()',
    writeHint: 'model.setValue(text) / model.applyEdits([...])',
  },
];

// 未命中任何库时给的兜底指引。写进输出，而不是让 agent 自己发明。
// 页面里的总账本名。Node 侧拼 read_expr 时要用同一个字符串 ——
// 两处各写一份，改了一个漏另一个，read_expr 就会指向一个不存在的对象。
export const HUB_GLOBAL = '__aiAppModel';

export const GENERIC_HINT =
  'no known library matched. Two things to try before falling back to gestures: '
  + '(1) the site may still export structure — look for an export/save entry (JSON, SVG, or a PNG-per-layer '
  + 'snapshot like draw.yunser.com\'s getDataUrl) and read the file instead of the pixels; '
  + '(2) instances are often closed over — tee ONE prototype method the page calls on its own: '
  + 'const P=SomeLib.prototype; const o=P.someHotMethod; P.someHotMethod=function(){window.__x=this;return o.apply(this,arguments)}; '
  + 'then dispatch one synthetic mousemove/resize so the page calls it, and read window.__x. '
  + 'Never call an unknown method just to force it.';

/**
 * 页面内探针脚本。
 *
 * 两阶段是刻意的：先把所有 hook 装完，再**只派发一次**合成鼠标。
 * 逐适配器边装边触发会在同一画布上重复派发，页面会收到多次 hover。
 */
export function buildAppModelSource(opts = {}) {
  const maxItems = Math.max(1, Math.min(500, Number(opts.maxItems) || 200));

  const specs = ADAPTERS.map((a) => {
    // read_expr 必须是**能在页面顶层直接求值**的完整表达式。
    //
    // 这里踩过一次：`hook` 类的适配器只给了后缀（`.getObjects()`），于是
    // read_expr 交出去的值是 ".getObjects()" —— agent 照着喂 ui.evaluate，
    // `this` 是 undefined，当场 TypeError，而探针一路 PASS。e2e 的 AM-E13
    // 就是为这条存在的：它真的把 read_expr 喂给 ui.evaluate。
    //
    // 三元包一层是因为 hits 可能被 restore() 清空或页面导航后消失 ——
    // 那种情况下表达式要返回 null（可判断），而不是抛错。
    let readExpr = null;
    if (a.discoverByAcquire) {
      const hub = `window.${HUB_GLOBAL}`;
      const reader = `${hub}.readers.${a.id}`;
      readExpr = `(${hub} && ${hub}.readers && typeof ${reader} === "function" ? ${reader}() : null)`;
    } else if (a.readExpr) {
      if (a.acquire === 'hook') {
        const base = `window.${HUB_GLOBAL}.hits.${a.id}[0]`;
        readExpr = `(window.${HUB_GLOBAL} && window.${HUB_GLOBAL}.hits.${a.id} && ${base} ? ${base}${a.readExpr} : null)`;
      } else {
        readExpr = a.readExpr;
      }
    }
    return {
      id: a.id,
      detect: a.detect || null,
      discoverByAcquire: a.discoverByAcquire === true,
      version: a.version,
      acquire: a.acquire,
      acquireExpr: a.acquireExpr || null,
      hookProto: a.hookProto || null,
      hookMethods: a.hookMethods || [],
      readSrc: String(a.read),
      readExpr: readExpr,
      writeHint: a.writeHint || null,
    };
  });

  return `(function () {
  "use strict";
  var SPECS = ${JSON.stringify(specs)};
  var MAX_ITEMS = ${maxItems};
  var HUB_KEY = ${JSON.stringify(HUB_GLOBAL)};
  try {
    var G = window;
    var HUB = G[HUB_KEY];
    if (!HUB || HUB.v !== 1) {
      HUB = G[HUB_KEY] = {
        v: 1,
        hits: {},        // id -> [instances]
        orig: {},        // id -> { proto, methods: { name: fn } }，供 restore
        readers: {},
        pokes: 0
      };
    }
    HUB.readers = HUB.readers || {};

    // 真正把原型还回去。此前这里只写了 delete window.__aiAppModel，那只是
    // 丢掉账本、tee 仍挂在原型上 —— 自述的「可卸载」与执行器不一致，
    // 和语义树 advertise 假动作是同一类错误（宁可少说，也绝不撒谎）。
    HUB.restore = function () {
      var restored = 0;
      for (var id in HUB.orig) {
        var rec = HUB.orig[id];
        if (!rec || !rec.proto) continue;
        for (var m in rec.methods) {
          try { rec.proto[m] = rec.methods[m]; restored++; } catch (e) {}
        }
      }
      HUB.hits = {};
      HUB.orig = {};
      return restored;
    };

    function pushHit(id, inst) {
      if (!inst) return;
      var list = HUB.hits[id] || (HUB.hits[id] = []);
      for (var i = 0; i < list.length; i++) if (list[i] === inst) return;
      if (list.length < 8) list.push(inst);
    }

    // 只记 this，随后原样转发。参数、返回值、异常、this 一律不变 ——
    // 包装失败的代价必须小于「不包装」，所以任何一步出错都退回直接调用。
    function wrap(proto, name, id) {
      var orig = proto[name];
      if (typeof orig !== "function") return false;
      if (orig.__aiAmTeed) return true;
      var tee = function () {
        try { pushHit(id, this); } catch (e) {}
        return orig.apply(this, arguments);
      };
      tee.__aiAmTeed = true;
      try { proto[name] = tee; } catch (e) { return false; }
      var rec = HUB.orig[id] || (HUB.orig[id] = { proto: proto, methods: {} });
      if (!rec.methods[name]) rec.methods[name] = orig;
      return true;
    }

    // 幂等 + 自愈：页面自己重定义原型方法时，我们的 tee 会被覆盖。
    // 每次调用都检查一遍，缺了就补 —— 否则「装过一次」的标记会让后续调用永远抓不到。
    function ensureHooks(spec) {
      var proto = null;
      try { proto = eval(spec.hookProto); } catch (e) { return { ok: false, error: "hookProto threw: " + (e && e.message) }; }
      if (!proto) return { ok: false, error: "hookProto resolved to null" };
      var hit = [], miss = [];
      for (var i = 0; i < spec.hookMethods.length; i++) {
        var m = spec.hookMethods[i];
        if (typeof proto[m] !== "function") { miss.push(m); continue; }
        if (wrap(proto, m, spec.id)) hit.push(m);
      }
      return { ok: hit.length > 0, methods: hit, missing: miss };
    }

    // 一条合成 mousemove 足以让页面自己的代码走一趟原型（fabric 的方法没被
    // bind 成实例属性，所以合成事件也能到达 tee）。优先 upper-canvas：那是
    // fabric 的事件层，lower-canvas 只负责画。
    function poke(maxCanvas) {
      var order = [];
      var up = document.querySelectorAll("canvas.upper-canvas");
      for (var i = 0; i < up.length; i++) order.push(up[i]);
      var all = document.querySelectorAll("canvas");
      for (var j = 0; j < all.length && order.length < maxCanvas; j++) {
        if (order.indexOf(all[j]) < 0) order.push(all[j]);
      }
      var n = 0;
      for (var k = 0; k < order.length && n < maxCanvas; k++) {
        var r;
        try { r = order[k].getBoundingClientRect(); } catch (e) { continue; }
        if (!(r.width > 4 && r.height > 4)) continue;
        try {
          order[k].dispatchEvent(new MouseEvent("mousemove", {
            clientX: r.left + r.width / 2,
            clientY: r.top + r.height / 2,
            bubbles: true, cancelable: true, view: window
          }));
          n++;
        } catch (e) {}
      }
      HUB.pokes += n;
      return n;
    }

    // ---- 阶段一：检测 + 装 hook（不读任何状态） ----
    var found = [];
    for (var s = 0; s < SPECS.length; s++) {
      var spec = SPECS[s];
      var present = false;
      var candidateList = null;
      if (spec.discoverByAcquire) {
        try { candidateList = eval(spec.acquireExpr); } catch (e) {}
        present = Array.isArray(candidateList) && candidateList.length > 0;
        if (present) {
          HUB.readers[spec.id] = (function (readerSpec) {
            return function () {
              var currentList = null;
              try { currentList = eval(readerSpec.acquireExpr); } catch (e) { return null; }
              if (!Array.isArray(currentList) || !currentList.length) return null;
              try {
                var reader = eval("(" + readerSpec.readSrc + ")");
                return reader(currentList, { maxItems: MAX_ITEMS });
              } catch (e) { return null; }
            };
          })(spec);
        }
      } else {
        try { present = !!eval(spec.detect); } catch (e) { present = false; }
      }
      if (!present) continue;
      var ver = null;
      if (spec.version) { try { ver = eval(spec.version); } catch (e) {} }
      var hookInfo = null;
      if (spec.acquire === "hook") hookInfo = ensureHooks(spec);
      found.push({ spec: spec, version: ver, hookInfo: hookInfo, candidateList: candidateList, acquired: false });
    }

    // ---- 阶段二：只派发一次 ----
    var needPoke = false;
    for (var f2 = 0; f2 < found.length; f2++) {
      var h = found[f2].hookInfo;
      if (h && h.ok) { needPoke = true; break; }
    }
    var poked = needPoke ? poke(4) : 0;

    // ---- 阶段三：取实例 + 读 ----
    var out = { ok: true, libs: [], poked: poked, considered: SPECS.length };
    for (var g = 0; g < found.length; g++) {
      var rec = found[g];
      var sp = rec.spec;
      var list = null;
      var acquireNote = null;
      if (sp.discoverByAcquire) {
        list = rec.candidateList || [];
      } else if (sp.acquire === "expr") {
        try { list = eval(sp.acquireExpr); } catch (e) { acquireNote = "acquireExpr threw: " + (e && e.message); }
      } else {
        list = HUB.hits[sp.id] || null;
        if (!list || !list.length) {
          acquireNote = rec.hookInfo && !rec.hookInfo.ok
            ? "hook failed: " + (rec.hookInfo.error || ("no methods matched (" + (rec.hookInfo.missing || []).join(", ") + ")"))
            : "hook installed but the page did not call it after one synthetic mousemove";
        }
      }
      if (!list) list = [];
      if (!list.length) {
        out.libs.push({
          lib: sp.id, version: rec.version, acquired: false,
          hook: rec.hookInfo, note: acquireNote,
          api_methods_present: null, api_method_evidence: null,
          write_state: 'unverified', write_verified: false,
          write_candidate_hint: sp.writeHint,
          read_expr: null, write_hint: sp.writeHint
        });
        continue;
      }
      var raw = null;
      var readErr = null;
      try {
        var fn = eval("(" + sp.readSrc + ")");
        raw = fn(list, { maxItems: MAX_ITEMS });
      } catch (e) { readErr = String(e && e.message || e); }

      var items = (raw && Array.isArray(raw.items)) ? raw.items : [];
      var truncated = !!(raw && raw.truncated) || items.length > MAX_ITEMS;
      if (items.length > MAX_ITEMS) items = items.slice(0, MAX_ITEMS);

      out.libs.push({
        lib: sp.id,
        version: rec.version,
        acquired: true,
        instance_count: list.length,
        hook: rec.hookInfo,
        kind: (raw && raw.kind) || "unknown",
        count: (raw && raw.count) || 0,
        returned_count: Number(raw && raw.returned_count) || items.length,
        count_complete: raw && raw.count_complete !== undefined ? raw.count_complete === true : true,
        items: items,
        truncated: truncated,
        graph_count: Number(raw && raw.graph_count) || ((raw && raw.graphs) || []).length,
        graph_count_complete: raw && raw.graph_count_complete !== undefined ? raw.graph_count_complete === true : true,
        graphs_returned_count: Number(raw && raw.graphs_returned_count) || ((raw && raw.graphs) || []).length,
        graphs_truncated: !!(raw && raw.graphs_truncated),
        group_count: Number(raw && raw.group_count) || ((raw && raw.groups) || []).length,
        group_count_complete: raw && raw.group_count_complete !== undefined ? raw.group_count_complete === true : true,
        groups_returned_count: Number(raw && raw.groups_returned_count) || ((raw && raw.groups) || []).length,
        groups_truncated: !!(raw && raw.groups_truncated),
        groups: (raw && raw.groups) || [],
        // 画布视口元数据与对象分开返回：对象的 scene/world 坐标不能直接拿来 click。
        viewports: (raw && raw.viewports) || [],
        viewport_count: Number(raw && raw.viewport_count) || ((raw && raw.viewports) || []).length,
        viewport_count_complete: raw && raw.viewport_count_complete !== undefined ? raw.viewport_count_complete === true : true,
        viewports_returned_count: Number(raw && raw.viewports_returned_count) || ((raw && raw.viewports) || []).length,
        viewports_truncated: !!(raw && raw.viewports_truncated),
        links: (raw && raw.links) || [],
        link_count: Number(raw && raw.link_count) || 0,
        links_returned_count: Number(raw && raw.links_returned_count) || ((raw && raw.links) || []).length,
        links_truncated: !!(raw && raw.links_truncated),
        link_count_complete: raw && raw.link_count_complete !== undefined ? raw.link_count_complete === true : true,
        graphs: (raw && raw.graphs) || [],
        // supports 保留兼容语义；LiteGraph 的 api_methods_present 另用自有/原型数据描述符确认。
        // 不调用未知方法，也不把方法存在当成写入能力。
        supports: (raw && raw.supports) || [],
        api_methods_present: raw && Array.isArray(raw.api_methods_present) ? raw.api_methods_present : null,
        api_method_evidence: raw && raw.api_method_evidence || null,
        write_state: 'unverified',
        write_verified: false,
        write_candidate_hint: sp.writeHint,
        error: readErr || (raw && raw.error) || null,
        read_expr: sp.readExpr,
        write_hint: sp.writeHint
      });
    }

    out.installed = Object.keys(HUB.hits).filter(function (k) { return HUB.hits[k] && HUB.hits[k].length; });
    // 只对 hook 类适配器有意义（expr 类从不碰原型）。expr 类站点执行它是空操作。
    out.uninstall = "window." + HUB_KEY + ".restore()";
    return out;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
})()`;
}

/**
 * 归一化 + 给调用方的下一步。
 *
 * 这里做三件 Node 侧才有的事：把「读到了几个库」折成一句可判断的话、
 * 在**没命中任何库**时给出可执行的兜底、把 read_expr 的失效条件写清楚
 * （钩子活在当前文档里，导航即消失 —— 不标出来，agent 会在下一页照抄一个 null）。
 */
export function summarize(raw, opts = {}) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'probe returned no object' };
  if (raw.ok === false) return { ok: false, error: raw.error || 'probe failed' };

  const libs = Array.isArray(raw.libs) ? raw.libs : [];
  const acquired = libs.filter((l) => l && l.acquired);
  const notes = [];

  if (!libs.length) {
    notes.push(GENERIC_HINT);
  } else if (!acquired.length) {
    for (const l of libs) {
      notes.push(`${l.lib}: detected but not acquired — ${l.note || l.error || 'unknown reason'}`);
    }
    notes.push(
      'the library is present but its instance never surfaced. Next: ui.evaluate to tee ONE method '
      + 'the page calls on its own (e.g. a render/update/mousemove handler on the library prototype), '
      + 'then move the pointer over the canvas and read the captured `this`.'
    );
  }

  return {
    ok: true,
    poked: Number(raw.poked) || 0,
    // 诚实标注探针自身的副作用：合成 mousemove 会让页面跑一遍 hover 逻辑。
    // 「读取不得打扰页面」是目标而不是既成事实，做了什么要说出来。
    side_effect: raw.poked > 0
      ? `dispatched ${raw.poked} synthetic mousemove(s) to visible canvas(es) to surface closed-over instances`
      : null,
    libs: libs.map((l) => ({
      lib: l.lib,
      version: l.version || null,
      acquired: !!l.acquired,
      kind: l.kind || null,
      count: l.count || 0,
      returned_count: Number(l.returned_count) || (l.items || []).length,
      count_complete: l.count_complete !== false,
      instance_count: l.instance_count || 0,
      truncated: !!l.truncated,
      graph_count: Number(l.graph_count) || (l.graphs || []).length,
      graph_count_complete: l.graph_count_complete !== false,
      graphs_returned_count: Number(l.graphs_returned_count) || (l.graphs || []).length,
      graphs_truncated: !!l.graphs_truncated,
      group_count: Number(l.group_count) || (l.groups || []).length,
      group_count_complete: l.group_count_complete !== false,
      groups_returned_count: Number(l.groups_returned_count) || (l.groups || []).length,
      groups_truncated: !!l.groups_truncated,
      groups: l.groups || [],
      supports: l.supports || [],
      api_methods_present: Array.isArray(l.api_methods_present) ? l.api_methods_present : null,
      api_method_evidence: l.api_method_evidence || null,
      write_state: 'unverified',
      write_verified: false,
      write_candidate_hint: l.write_candidate_hint || l.write_hint || null,
      write_hint: l.write_hint
        ? 'UNVERIFIED candidate only; not a guaranteed operation: ' + l.write_hint
        : null,
      items: opts.include_items === false ? undefined : (l.items || []),
      viewports: l.viewports || [],
      viewport_count: Number(l.viewport_count) || (l.viewports || []).length,
      viewport_count_complete: l.viewport_count_complete !== false,
      viewports_returned_count: Number(l.viewports_returned_count) || (l.viewports || []).length,
      viewports_truncated: !!l.viewports_truncated,
      ...(Array.isArray(l.links) ? {
        links: l.links.slice(0, Math.max(200, (Number(opts.max_items) || 200) * 8)),
        links_returned_count: Math.min(l.links.length, Math.max(200, (Number(opts.max_items) || 200) * 8)),
        links_truncated: !!l.links_truncated || l.links.length > Math.max(200, (Number(opts.max_items) || 200) * 8),
        link_count: Number(l.link_count) || l.links.length,
        link_count_complete: l.link_count_complete !== false,
      } : {}),
      ...(Array.isArray(l.graphs) ? { graphs: l.graphs } : {}),
      read_expr: l.acquired ? l.read_expr : null,
      error: l.error || null,
      note: l.note || null,
      hook: l.hook || null,
    })),
    installed: Array.isArray(raw.installed) ? raw.installed : [],
    // 钩子与实例引用都活在**当前文档**里。
    stale_after_navigation: true,
    notes,
    discipline: 'read access is what the probe proves; write hints are unverified candidates, not '
      + 'guaranteed operations. No adapter write is verified. A library call returning without throwing '
      + 'is not evidence that the scene changed. Inspect method argument semantics and require an '
      + 'independent read-back (ui.app_model or ui.snapshot + ui.diff) before claiming a change',
  };
}

export default buildAppModelSource;
