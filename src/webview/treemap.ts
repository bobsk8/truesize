/**
 * Squarified treemap layout (Bruls, Huizing, van Wijk 2000): fills a rectangle
 * with boxes whose areas match the weights, keeping them as square as possible
 * so small items stay readable.
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Lays out `weights` (any order) inside `rect`. Returns one rect per weight, same order. */
export function squarify(weights: number[], rect: Rect): Rect[] {
  const out: Rect[] = new Array(weights.length);
  const total = weights.reduce((a, w) => a + Math.max(0, w), 0);
  if (!weights.length || total <= 0 || rect.w <= 0 || rect.h <= 0) {
    for (let i = 0; i < weights.length; i++) out[i] = { x: rect.x, y: rect.y, w: 0, h: 0 };
    return out;
  }
  // Work on indices sorted by weight (largest first), scaled to areas.
  const scale = (rect.w * rect.h) / total;
  const order = weights.map((_, i) => i).sort((a, b) => weights[b] - weights[a]);
  const area = (i: number) => Math.max(0, weights[i]) * scale;

  let { x, y, w, h } = rect;
  let row: number[] = [];
  let rowArea = 0;

  /** Worst aspect ratio of a row laid along a side of length `side`. */
  const worst = (sum: number, max: number, min: number, side: number) => {
    const s2 = side * side;
    const sum2 = sum * sum;
    return Math.max((s2 * max) / sum2, sum2 / (s2 * min));
  };

  const flush = () => {
    if (!row.length) return;
    const horizontal = w >= h; // lay the row along the shorter side
    const side = horizontal ? h : w;
    const thickness = side ? rowArea / side : 0;
    let offset = 0;
    for (const i of row) {
      const len = thickness ? area(i) / thickness : 0;
      out[i] = horizontal
        ? { x, y: y + offset, w: thickness, h: len }
        : { x: x + offset, y, w: len, h: thickness };
      offset += len;
    }
    if (horizontal) { x += thickness; w -= thickness; } else { y += thickness; h -= thickness; }
    row = [];
    rowArea = 0;
  };

  for (const i of order) {
    const a = area(i);
    if (a <= 0) { out[i] = { x, y, w: 0, h: 0 }; continue; }
    if (!row.length) { row.push(i); rowArea = a; continue; }
    const side = Math.min(w, h);
    const max = Math.max(area(row[0]), a);
    const min = Math.min(area(row[row.length - 1]), a);
    if (worst(rowArea + a, max, min, side) <= worst(rowArea, area(row[0]), area(row[row.length - 1]), side)) {
      row.push(i);
      rowArea += a;
    } else {
      flush();
      row.push(i);
      rowArea = a;
    }
  }
  flush();
  return out;
}
