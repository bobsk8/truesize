import { describe, expect, it } from 'vitest';
import { squarify, type Rect } from '../src/webview/treemap';

const area = (r: Rect) => r.w * r.h;
const inside = (r: Rect, b: Rect) => r.x >= b.x - 1e-6 && r.y >= b.y - 1e-6 && r.x + r.w <= b.x + b.w + 1e-6 && r.y + r.h <= b.y + b.h + 1e-6;
const overlap = (a: Rect, b: Rect) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

describe('squarify', () => {
  const box = { x: 10, y: 20, w: 600, h: 400 };
  const weights = [6, 6, 4, 3, 2, 2, 1, 0.5, 13, 0];
  const rects = squarify(weights, box);

  it('gives every item an area proportional to its weight', () => {
    const total = weights.reduce((a, b) => a + b, 0);
    rects.forEach((r, i) => expect(area(r)).toBeCloseTo((weights[i] / total) * area(box), 6));
  });
  it('tiles the box without overlaps', () => {
    rects.forEach((r) => expect(inside(r, box)).toBe(true));
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) expect(overlap(rects[i], rects[j])).toBeLessThan(1e-6);
  });
  it('keeps boxes reasonably square', () => {
    const ratios = rects.filter((r) => area(r) > 0).map((r) => Math.max(r.w / r.h, r.h / r.w));
    expect(Math.max(...ratios)).toBeLessThan(4);
  });
  it('handles empty input', () => {
    expect(squarify([], box)).toEqual([]);
    expect(squarify([0, 0], box).every((r) => area(r) === 0)).toBe(true);
  });
});
