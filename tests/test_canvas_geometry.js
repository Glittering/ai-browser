import { describe, it, expect } from 'vitest';
import canvasGeometry from '../src/shared/canvas_geometry.cjs';

const { buildCanvasGeometry, readPngDimensions } = canvasGeometry;

describe('canvas_geometry — separate pixels from viewport CSS', () => {
  it('CG-01 maps backing-store and captured image pixels at DPR 2', () => {
    const g = buildCanvasGeometry({
      rect_css: { x: 100, y: 50, width: 200, height: 100 },
      backing_store: { width: 400, height: 200 },
      image_pixels: { width: 400, height: 200 },
      device_pixel_ratio: 2,
      css_transform: 'none',
    });
    expect(g.ok).toBe(true);
    expect(g.canvas_backing_to_viewport_css.matrix).toEqual([0.5, 0, 0, 0.5, 100, 50]);
    expect(g.screenshot_image_to_viewport_css.matrix).toEqual([0.5, 0, 0, 0.5, 100, 50]);
    expect(g.device_pixel_ratio).toBe(2);
    expect(g.canvas_backing_to_viewport_css.exact).toBe(true);
  });

  it('CG-02 maps a rotated canvas with its content quad', () => {
    const g = buildCanvasGeometry({
      rect_css: { x: 200, y: 100, width: 100, height: 200 },
      backing_store: { width: 400, height: 200 },
      image_pixels: { width: 200, height: 400 },
      device_pixel_ratio: 2,
      content_quad: {
        p1: { x: 300, y: 100 },
        p2: { x: 300, y: 300 },
        p3: { x: 200, y: 300 },
        p4: { x: 200, y: 100 },
      },
    });
    expect(g.canvas_backing_to_viewport_css.matrix).toEqual([0, 0.5, -0.5, 0, 300, 100]);
    expect(g.canvas_backing_to_viewport_css.exact).toBe(true);
  });

  it('CG-03 does not pretend a perspective quad is affine', () => {
    const g = buildCanvasGeometry({
      rect_css: { x: 0, y: 0, width: 100, height: 100 },
      backing_store: { width: 100, height: 100 },
      content_quad: {
        p1: { x: 0, y: 0 }, p2: { x: 100, y: 0 },
        p3: { x: 90, y: 100 }, p4: { x: 0, y: 100 },
      },
    });
    expect(g.canvas_backing_to_viewport_css.exact).toBe(false);
    expect(g.canvas_backing_to_viewport_css.reason).toMatch(/perspective/);
  });

  it('CG-04 marks rotated/skewed fallback geometry as approximate', () => {
    const g = buildCanvasGeometry({
      rect_css: { x: 0, y: 0, width: 100, height: 100 },
      backing_store: { width: 100, height: 100 },
      css_transform: 'matrix(0, 1, -1, 0, 0, 0)',
    });
    expect(g.canvas_backing_to_viewport_css.exact).toBe(false);
  });

  it('CG-05 rejects invalid element geometry instead of emitting guessed coordinates', () => {
    expect(buildCanvasGeometry({ rect_css: { x: 0, y: 0, width: 0, height: 10 } })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/rect_css/),
    });
    expect(buildCanvasGeometry({
      rect_css: { x: 0, y: 0, width: 10, height: 10 },
      backing_store: { width: 0, height: 10 },
    })).toMatchObject({ ok: false, error: expect.stringMatching(/backing_store/) });
  });

  it('CG-06 reads actual PNG pixel dimensions from the PNG header', () => {
    // 1x1 PNG; only the header is needed to determine dimensions.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/Fv8AAAAASUVORK5CYII=', 'base64').toString('base64');
    expect(readPngDimensions(png)).toEqual({ width: 1, height: 1 });
    expect(readPngDimensions('not-png')).toBeNull();
  });
});
