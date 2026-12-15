// shared/canvas_geometry.cjs — explicit coordinate contract for captured canvas surfaces.
//
// Matrices use the CSS/DOM affine convention:
//   x' = a*x + c*y + e
//   y' = b*x + d*y + f
//
// The three spaces are intentionally distinct:
//   - canvas_backing_px: HTMLCanvasElement.width/height coordinates
//   - capture_image_px: actual PNG pixels returned by Page.captureScreenshot
//   - viewport_css: coordinates accepted by ui.act click/drag
//
// This module maps pixels only. It does NOT infer application/world coordinates,
// object hit regions, or semantics from arbitrary drawing calls.
'use strict';

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function positive(value) {
  return finite(value) && value > 0;
}

function point(value) {
  return value && finite(value.x) && finite(value.y) ? { x: value.x, y: value.y } : null;
}

function readPngDimensions(base64) {
  if (typeof base64 !== 'string' || !base64) return null;
  try {
    const b = Buffer.from(base64, 'base64');
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    if (b.length < 24 || !b.subarray(0, 8).equals(signature)) return null;
    const width = b.readUInt32BE(16);
    const height = b.readUInt32BE(20);
    return positive(width) && positive(height) ? { width, height } : null;
  } catch {
    return null;
  }
}

function buildCanvasGeometry(input = {}) {
  const rect = input.rect_css;
  const backing = input.backing_store;
  const image = input.image_pixels;
  if (!rect || !finite(rect.x) || !finite(rect.y) || !positive(rect.width) || !positive(rect.height)) {
    return { ok: false, error: 'rect_css requires finite x/y and positive width/height' };
  }
  if (!backing || !positive(backing.width) || !positive(backing.height)) {
    return { ok: false, error: 'backing_store requires positive width/height' };
  }

  const dpr = positive(input.device_pixel_ratio) ? input.device_pixel_ratio : 1;
  const q = input.content_quad || null;
  const p1 = q && point(q.p1);
  const p2 = q && point(q.p2);
  const p3 = q && point(q.p3);
  const p4 = q && point(q.p4);
  let backingMatrix;
  let exact = false;
  let mappingReason = 'content quad unavailable; using axis-aligned bounding rectangle';

  if (p1 && p2 && p3 && p4) {
    const a = (p2.x - p1.x) / backing.width;
    const b = (p2.y - p1.y) / backing.width;
    const c = (p4.x - p1.x) / backing.height;
    const d = (p4.y - p1.y) / backing.height;
    const expectedP3 = { x: p2.x + p4.x - p1.x, y: p2.y + p4.y - p1.y };
    const affine = Math.abs(expectedP3.x - p3.x) < 0.75 && Math.abs(expectedP3.y - p3.y) < 0.75;
    backingMatrix = [a, b, c, d, p1.x, p1.y];
    exact = affine;
    mappingReason = affine
      ? 'content quad provides an affine canvas-backing-to-viewport mapping'
      : 'content quad is perspective-distorted; the affine mapping is approximate';
  } else {
    const transform = typeof input.css_transform === 'string' ? input.css_transform.trim() : 'none';
    let axisAlignedPositive = transform === 'none';
    if (!axisAlignedPositive && transform.startsWith('matrix(') && transform.endsWith(')')) {
      const values = transform.slice(7, -1).split(',').map((part) => Number(part.trim()));
      axisAlignedPositive = values.length === 6 && values.every(Number.isFinite)
        && Math.abs(values[1]) < 1e-9 && Math.abs(values[2]) < 1e-9
        && values[0] > 0 && values[3] > 0;
    }
    const hasUnsupportedTransform = !axisAlignedPositive;
    backingMatrix = [rect.width / backing.width, 0, 0, rect.height / backing.height, rect.x, rect.y];
    exact = !hasUnsupportedTransform;
    mappingReason = exact
      ? 'axis-aligned CSS rectangle maps backing pixels to viewport CSS'
      : 'CSS rotation/skew/perspective detected without a content quad; mapping is approximate';
  }

  const out = {
    ok: true,
    coordinate_spaces: {
      canvas_backing: 'canvas_backing_px',
      captured_image: 'capture_image_px',
      browser_actions: 'viewport_css_px',
    },
    rect_css: {
      x: rect.x, y: rect.y, width: rect.width, height: rect.height,
    },
    backing_store_px: {
      width: Math.round(backing.width), height: Math.round(backing.height),
    },
    device_pixel_ratio: dpr,
    canvas_backing_to_viewport_css: {
      matrix: backingMatrix,
      exact,
      reason: mappingReason,
    },
    screenshot_image_to_viewport_css: null,
  };

  if (image && positive(image.width) && positive(image.height)) {
    out.image_pixels = { width: Math.round(image.width), height: Math.round(image.height) };
    out.screenshot_image_to_viewport_css = {
      matrix: [rect.width / image.width, 0, 0, rect.height / image.height, rect.x, rect.y],
      exact: true,
      reason: 'actual PNG dimensions and capture clip define this mapping; do not assume image pixels equal CSS pixels',
    };
  } else {
    out.image_pixels = null;
    out.screenshot_image_to_viewport_css = {
      matrix: null,
      exact: false,
      reason: 'PNG dimensions unavailable; image-to-viewport conversion cannot be asserted',
    };
  }

  out.notes = [
    'ui.act click/drag coordinates are viewport CSS pixels, not canvas backing pixels or screenshot pixels.',
    'This maps the canvas element surface only; application zoom/pan/world transforms require a library-specific adapter.',
    ...(!exact ? [mappingReason] : []),
  ];
  return out;
}

module.exports = { buildCanvasGeometry, readPngDimensions };
