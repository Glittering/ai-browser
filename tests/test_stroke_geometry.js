import { describe, it, expect } from 'vitest';
import strokeGeometry from '../src/shared/stroke_geometry.cjs';

const { normalizeStrokePoints, densifyPolyline, flattenCubicBezier, pointInQuad, canUseRectFallback } = strokeGeometry;

describe('stroke_geometry — preserve path geometry while preparing trusted input', () => {
  it('rejects malformed, non-finite and oversized input before browser dispatch', () => {
    expect(normalizeStrokePoints([[1, 2]])).toMatchObject({ ok: false });
    expect(normalizeStrokePoints([[1, 2], [NaN, 3]])).toMatchObject({ ok: false });
    expect(normalizeStrokePoints([[1, 2], [3, Infinity]])).toMatchObject({ ok: false });
    expect(normalizeStrokePoints(Array.from({ length: 2049 }, (_, i) => [i, i])))
      .toMatchObject({ ok: false });
  });

  it('keeps supplied subpixel coordinates unchanged', () => {
    const source = [[10.125, 20.75], [10.5, 21.125]];
    expect(normalizeStrokePoints(source)).toEqual({ ok: true, points: source });
  });

  it('densifies long segments without rounding or changing endpoints', () => {
    const result = densifyPolyline([[0.25, 0.5], [10.25, 0.5]], 2);
    expect(result.ok).toBe(true);
    expect(result.points).toHaveLength(6);
    expect(result.points[0]).toEqual([0.25, 0.5]);
    expect(result.points.at(-1)).toEqual([10.25, 0.5]);
    expect(Math.max(...result.points.slice(1).map((p, i) => Math.hypot(p[0] - result.points[i][0], p[1] - result.points[i][1]))))
      .toBeLessThanOrEqual(2);
  });

  it('rejects a densified path that would exceed the event cap instead of silently coarsening it', () => {
    expect(densifyPolyline([[0, 0], [10000, 0]], 1, 100)).toMatchObject({ ok: false });
  });

  it('adaptively flattens a cubic curve and preserves exact endpoints', () => {
    const result = flattenCubicBezier([0, 0], [0, 100], [100, 100], [100, 0], 0.35);
    expect(result.ok).toBe(true);
    expect(result.points.length).toBeGreaterThan(10);
    expect(result.points[0]).toEqual([0, 0]);
    expect(result.points.at(-1)).toEqual([100, 0]);
    expect(result.length).toBeGreaterThan(100);
  });

  it('measures control points against the finite chord segment, not its infinite extension', () => {
    const result = flattenCubicBezier([0, 0], [200, 0], [200, 0], [10, 0], 0.35);
    expect(result.ok).toBe(true);
    expect(result.points.length).toBeGreaterThan(2);
  });

  it('fails closed when the recursion limit cannot meet the requested tolerance', () => {
    expect(flattenCubicBezier([0, 0], [0, 100], [100, 100], [100, 0], 1e-9, 1))
      .toMatchObject({ ok: false });
  });

  it('tests points against transformed convex canvas quads, not only their bounding boxes', () => {
    const quad = [[100, 50], [200, 100], [150, 200], [50, 150]];
    expect(pointInQuad([125, 125], quad)).toBe(true);
    expect(pointInQuad([195, 55], quad)).toBe(false);
    expect(pointInQuad([100, 50], quad)).toBe(true);
    expect(pointInQuad([5, 5], [[0, 0], [1, 1], [2, 2], [3, 3]])).toBe(false);
  });

  const plainStyle = () => ({
    transform: 'none', translate: 'none', rotate: 'none', scale: 'none',
    perspective: 'none', offsetPath: 'none', zoom: '1',
    borderLeftWidth: '0px', borderRightWidth: '0px',
    borderTopWidth: '0px', borderBottomWidth: '0px',
    paddingLeft: '0px', paddingRight: '0px', paddingTop: '0px', paddingBottom: '0px',
  });
  const fallbackStyles = (target = plainStyle(), ancestors = [plainStyle()]) => ({ target, ancestors });

  it('allows a plain rectangle and positive axis-aligned 2D scale in the fallback', () => {
    expect(canUseRectFallback(fallbackStyles())).toBe(true);
    expect(canUseRectFallback(fallbackStyles({ ...plainStyle(), transform: 'matrix(2, 0, 0, 1.5, 12, 8)' }))).toBe(true);
  });

  it('rejects rotated, skewed, mirrored and 3D canvas transforms', () => {
    for (const transform of [
      'matrix(0, 1, -1, 0, 0, 0)',
      'matrix(1, 0.2, 0, 1, 0, 0)',
      'matrix(-1, 0, 0, 1, 0, 0)',
      'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)',
    ]) {
      expect(canUseRectFallback(fallbackStyles({ ...plainStyle(), transform } ) )).toBe(false);
    }
  });

  it('rejects individual translate, rotate, scale, perspective and motion-path transforms', () => {
    for (const key of ['translate', 'rotate', 'scale', 'perspective', 'offsetPath']) {
      expect(canUseRectFallback(fallbackStyles({ ...plainStyle(), [key]: key === 'offsetPath' ? 'path("M0 0L10 10")' : '2px' }))).toBe(false);
    }
  });

  it('rejects target zoom, ancestor transforms and zoom on the root ancestor', () => {
    expect(canUseRectFallback(fallbackStyles({ ...plainStyle(), zoom: '2' }))).toBe(false);
    expect(canUseRectFallback(fallbackStyles(plainStyle(), [{ ...plainStyle(), translate: '10px' }]))).toBe(false);
    expect(canUseRectFallback(fallbackStyles(plainStyle(), [plainStyle(), { ...plainStyle(), zoom: '1.25' }]))).toBe(false);
    expect(canUseRectFallback(fallbackStyles(plainStyle(), [{ ...plainStyle(), transform: 'matrix(1, 0, 0, 1, 0, 0)' }]))).toBe(false);
  });

  it('rejects border or padding because the bounding rect is not the canvas content box', () => {
    expect(canUseRectFallback(fallbackStyles({ ...plainStyle(), borderLeftWidth: '1px' }))).toBe(false);
    expect(canUseRectFallback(fallbackStyles({ ...plainStyle(), paddingTop: '2px' }))).toBe(false);
  });

  it('fails closed for malformed or excessively deep ancestor data', () => {
    expect(canUseRectFallback(null)).toBe(false);
    expect(canUseRectFallback({ target: plainStyle(), ancestors: null })).toBe(false);
    expect(canUseRectFallback(fallbackStyles(plainStyle(), Array.from({ length: 129 }, plainStyle)))).toBe(false);
  });
});
