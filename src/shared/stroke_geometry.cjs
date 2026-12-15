// shared/stroke_geometry.cjs — pure geometry for trusted Canvas stroke input.
'use strict';

const MAX_INPUT_POINTS = 2048;
const MAX_OUTPUT_POINTS = 4096;
const DEFAULT_MAX_STEP = 2;
const DEFAULT_FLATNESS = 0.35;

function finitePoint(p) {
  return Array.isArray(p) && p.length === 2
    && typeof p[0] === 'number' && Number.isFinite(p[0])
    && typeof p[1] === 'number' && Number.isFinite(p[1]);
}

function normalizeStrokePoints(input) {
  if (!Array.isArray(input) || input.length < 2 || input.length > MAX_INPUT_POINTS) {
    return { ok: false, error: `stroke points must contain 2..${MAX_INPUT_POINTS} points` };
  }
  const points = [];
  for (let i = 0; i < input.length; i++) {
    const p = input[i];
    if (!finitePoint(p) || Math.abs(p[0]) > 100000 || Math.abs(p[1]) > 100000) {
      return { ok: false, error: `stroke point ${i} must be a finite [x,y] pair within coordinate limits` };
    }
    points.push([p[0], p[1]]);
  }
  return { ok: true, points };
}

function distance(a, b) {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

function polylineLength(points) {
  let length = 0;
  for (let i = 1; i < points.length; i++) length += distance(points[i - 1], points[i]);
  return length;
}

// Add samples on long straight segments only. Existing corners and supplied curve
// samples are preserved; this never smooths or changes the requested geometry.
function densifyPolyline(input, maxStep = DEFAULT_MAX_STEP, maxPoints = MAX_OUTPUT_POINTS) {
  if (!Array.isArray(input) || input.length < 2) return { ok: false, error: 'polyline requires at least two points' };
  if (!(typeof maxStep === 'number' && Number.isFinite(maxStep) && maxStep > 0)) {
    return { ok: false, error: 'maxStep must be a positive finite number' };
  }
  const out = [[input[0][0], input[0][1]]];
  let length = 0;
  for (let i = 1; i < input.length; i++) {
    const a = input[i - 1];
    const b = input[i];
    const segmentLength = distance(a, b);
    const steps = Math.max(1, Math.ceil(segmentLength / maxStep));
    if (out.length + steps > maxPoints) {
      return { ok: false, error: `stroke exceeds ${maxPoints} dispatched points` };
    }
    for (let j = 1; j <= steps; j++) {
      const t = j / steps;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
    length += segmentLength;
  }
  return { ok: true, points: out, length };
}

function pointSegmentDistance(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return distance(p, a);
  const projection = Math.max(0, Math.min(1,
    ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSq
  ));
  const nearest = [a[0] + projection * dx, a[1] + projection * dy];
  return distance(p, nearest);
}

function splitCubic(p0, p1, p2, p3) {
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const p01 = mid(p0, p1);
  const p12 = mid(p1, p2);
  const p23 = mid(p2, p3);
  const p012 = mid(p01, p12);
  const p123 = mid(p12, p23);
  const p0123 = mid(p012, p123);
  return [
    [p0, p01, p012, p0123],
    [p0123, p123, p23, p3],
  ];
}

// Adaptive De Casteljau flattening. The tolerance is a geometric error bound,
// independent of dispatch timing and event density.
function flattenCubicBezier(p0, p1, p2, p3, tolerance = DEFAULT_FLATNESS, maxDepth = 12) {
  const controls = [p0, p1, p2, p3];
  if (!controls.every(finitePoint) || !(Number.isFinite(tolerance) && tolerance > 0)
      || !Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 20) {
    return { ok: false, error: 'invalid cubic Bezier controls or flattening options' };
  }
  const out = [[p0[0], p0[1]]];
  let failure = null;
  const visit = (curve, depth) => {
    if (out.length >= MAX_OUTPUT_POINTS) {
      failure = `flattened curve exceeds ${MAX_OUTPUT_POINTS} points`;
      return false;
    }
    const flatness = Math.max(
      pointSegmentDistance(curve[1], curve[0], curve[3]),
      pointSegmentDistance(curve[2], curve[0], curve[3])
    );
    if (flatness <= tolerance) {
      out.push([curve[3][0], curve[3][1]]);
      return true;
    }
    if (depth >= maxDepth) {
      failure = `curve cannot meet ${tolerance}px flatness within depth ${maxDepth}`;
      return false;
    }
    const [left, right] = splitCubic(...curve);
    if (!visit(left, depth + 1)) return false;
    return visit(right, depth + 1);
  };
  if (!visit(controls, 0)) return { ok: false, error: failure || 'curve flattening failed' };
  return { ok: true, points: out, length: polylineLength(out) };
}

function pointInQuad(point, quad, epsilon = 1e-7) {
  if (!finitePoint(point) || !Array.isArray(quad) || quad.length !== 4 || !quad.every(finitePoint)) return false;
  let twiceArea = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    twiceArea += a[0] * b[1] - b[0] * a[1];
  }
  if (Math.abs(twiceArea) <= epsilon) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const cross = (b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0]);
    if (Math.abs(cross) <= epsilon) continue;
    const current = Math.sign(cross);
    if (sign && current !== sign) return false;
    sign = current;
  }
  return true;
}

function isAxisAligned2DTransform(value) {
  const transform = String(value || 'none').trim();
  if (transform === 'none') return true;
  const match = transform.match(/^matrix\(([^)]+)\)$/);
  if (!match) return false;
  const m = match[1].split(',').map(Number);
  return m.length === 6 && m.every(Number.isFinite)
    && Math.abs(m[1]) < 1e-9 && Math.abs(m[2]) < 1e-9
    && m[0] > 0 && m[3] > 0;
}

function hasIndividualTransform(style) {
  return ['translate', 'rotate', 'scale', 'perspective', 'offsetPath']
    .some((key) => style[key] !== undefined && style[key] !== null
      && style[key] !== '' && style[key] !== 'none');
}

function isDefaultZoom(value) {
  return value === undefined || value === null || value === ''
    || value === '1' || value === 'normal';
}

function hasBoxInsets(style) {
  return [
    'borderLeftWidth', 'borderRightWidth', 'borderTopWidth', 'borderBottomWidth',
    'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom',
  ].some((key) => Number.parseFloat(style[key]) > 0);
}

// getBoundingClientRect() is a safe content quad only if no ancestor changes
// the coordinate basis, and the canvas itself has at most a positive axis-aligned
// 2D transform. This matters in Chromium builds without Element.getBoxQuads().
function canUseRectFallback(fallbackStyles) {
  if (!fallbackStyles || !fallbackStyles.target || !Array.isArray(fallbackStyles.ancestors)
    || fallbackStyles.ancestors.length > 128) return false;
  const target = fallbackStyles.target;
  if (!isAxisAligned2DTransform(target.transform) || hasIndividualTransform(target)
    || !isDefaultZoom(target.zoom) || hasBoxInsets(target)) return false;
  for (const ancestor of fallbackStyles.ancestors) {
    if (!ancestor || String(ancestor.transform || 'none') !== 'none'
      || hasIndividualTransform(ancestor) || !isDefaultZoom(ancestor.zoom)) return false;
  }
  return true;
}

module.exports = {
  MAX_INPUT_POINTS,
  MAX_OUTPUT_POINTS,
  DEFAULT_MAX_STEP,
  DEFAULT_FLATNESS,
  normalizeStrokePoints,
  densifyPolyline,
  flattenCubicBezier,
  polylineLength,
  pointInQuad,
  isAxisAligned2DTransform,
  canUseRectFallback,
};
