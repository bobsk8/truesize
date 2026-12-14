/**
 * Zoomable sunburst: the focused node is the center, each ring one level
 * deeper. Layout is computed once for the whole tree (angles as 0..1 shares);
 * zooming only changes the view window, so transitions are a smooth tween.
 */

export interface Arc<T> {
  node: T;
  /** Share of the full circle at the root, 0..1. */
  x0: number;
  x1: number;
  depth: number;
}

export interface View {
  /** Angular window shown as the full circle. */
  x0: number;
  x1: number;
  /** Depth shown at the center. */
  depth: number;
}

/** Partition layout: children split their parent's angle by weight, in order. */
export function partition<T>(root: T, children: (n: T) => T[] | undefined, weight: (n: T) => number): Map<T, Arc<T>> {
  const out = new Map<T, Arc<T>>();
  const walk = (node: T, x0: number, x1: number, depth: number) => {
    out.set(node, { node, x0, x1, depth });
    const kids = (children(node) ?? []).filter((k) => weight(k) > 0);
    const total = kids.reduce((a, k) => a + weight(k), 0);
    if (!total) return;
    let x = x0;
    for (const k of kids) {
      const w = ((x1 - x0) * weight(k)) / total;
      walk(k, x, x + w, depth + 1);
      x += w;
    }
  };
  walk(root, 0, 1, 0);
  return out;
}

export interface Geometry {
  cx: number;
  cy: number;
  /** Radius of the center disc. */
  r0: number;
  /** Thickness of each ring. */
  ring: number;
  rings: number;
}

export function geometry(w: number, h: number, rings: number): Geometry {
  const radius = Math.max(40, Math.min(w, h) / 2 - 8);
  const r0 = radius * 0.24;
  return { cx: w / 2, cy: h / 2, r0, ring: (radius - r0) / rings, rings };
}

/** Screen angles (radians, from 12 o'clock) and radii of an arc in a view, or undefined if not visible. */
export function project<T>(a: Arc<T>, v: View, g: Geometry): { a0: number; a1: number; r0: number; r1: number } | undefined {
  // `v.depth` is fractional while zooming, so rings slide in and out smoothly.
  const level = a.depth - v.depth;
  if (level <= 0 || level > g.rings + 1) return undefined;
  const span = v.x1 - v.x0 || 1;
  const t0 = Math.max(0, Math.min(1, (a.x0 - v.x0) / span));
  const t1 = Math.max(0, Math.min(1, (a.x1 - v.x0) / span));
  if (t1 - t0 <= 0) return undefined;
  const outer = g.r0 + g.rings * g.ring;
  const r0 = Math.max(g.r0, g.r0 + (level - 1) * g.ring);
  const r1 = Math.min(outer, g.r0 + level * g.ring);
  if (r1 <= r0) return undefined;
  return { a0: t0 * Math.PI * 2, a1: t1 * Math.PI * 2, r0, r1 };
}

/** Polar coordinates of a point, angle measured clockwise from 12 o'clock in [0, 2π). */
export function polar(x: number, y: number, g: Geometry): { angle: number; r: number } {
  const dx = x - g.cx;
  const dy = y - g.cy;
  let angle = Math.atan2(dx, -dy);
  if (angle < 0) angle += Math.PI * 2;
  return { angle, r: Math.hypot(dx, dy) };
}
