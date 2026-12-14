import './style.css';
import { squarify, type Rect } from './treemap';
import { geometry, partition, polar, project, type Arc, type View as RingView } from './sunburst';
import type { ExplorerData, Insight, PackageSummary, Sizes3, XNode } from '../core/explorer';

/* Build Explorer webview: a zoomable treemap of the real build, with details and insights. */

type Metric = keyof Sizes3;
type View = 'byPackage' | 'byChunk';
interface Importer { rel: string; file: string; line: number }
interface Drawn { node: XNode; rect: Rect; depth: number; group: boolean; hue: number; center?: boolean }
type Chart = 'map' | 'rings';
const CHART_ICON: Record<Chart, string> = {
  map: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="1.5" width="7" height="13" rx="1.5"/><rect x="10" y="1.5" width="4.5" height="6" rx="1.2"/><rect x="10" y="9" width="4.5" height="5.5" rx="1.2"/></svg>',
  rings: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.3"/><circle cx="8" cy="8" r="5.6" fill="none" stroke-width="2" stroke-dasharray="9 2.2"/></svg>',
};

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): any; setState(s: unknown): void };
const vscode = acquireVsCodeApi();

const APP = '(your code)';
const HEADER = 20;
const MAX_DEPTH = 3;
const METRICS: Metric[] = ['gzip', 'brotli', 'minified'];
const METRIC_LABEL: Record<Metric, string> = { minified: 'min', gzip: 'gzip', brotli: 'brotli' };

const saved = vscode.getState() ?? {};
let data: ExplorerData | undefined;
let metric: Metric = saved.metric ?? 'gzip';
let view: View = saved.view ?? 'byPackage';
let chart: Chart = saved.chart ?? 'map';
let focus: XNode | undefined;
let selected: XNode | undefined;
let hovered: XNode | undefined;
let query = '';
let drawn: Drawn[] = [];
const parents = new Map<XNode, XNode>();
const byId = new Map<string, XNode>();
const importers = new Map<string, Importer[] | 'loading'>();

// ---------- DOM ----------

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
document.body.innerHTML = `
  <header class="top">
    <div class="brand">
      <svg viewBox="0 0 24 24" class="logo" aria-hidden="true"><rect x="3" y="6" width="9" height="3" rx="1.5"/><rect x="3" y="11" width="13" height="3" rx="1.5"/><rect x="3" y="16" width="18" height="3" rx="1.5"/></svg>
      <div>
        <div class="title">Build Explorer</div>
        <div class="sub" id="sub"></div>
      </div>
    </div>
    <div class="total"><span id="total">–</span><span class="unit" id="unit"></span></div>
    <div class="controls">
      <div class="seg chart-switch" id="chart" role="tablist" aria-label="Chart"></div>
      <div class="seg" id="metric"></div>
      <div class="seg" id="view"></div>
      <label class="search"><svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/></svg><input id="q" placeholder="Find a package or file" spellcheck="false"/></label>
      <button class="icon" id="rescan" title="Rescan build output"><svg viewBox="0 0 16 16"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3"/></svg></button>
    </div>
  </header>
  <section class="insights" id="insights"></section>
  <nav class="crumbs" id="crumbs"></nav>
  <main>
    <div class="map" id="map"><canvas id="canvas"></canvas><div class="tip" id="tip"></div></div>
    <aside class="side" id="side"></aside>
  </main>
  <div class="empty" id="empty" hidden></div>`;

const canvas = $<HTMLCanvasElement>('#canvas');
const ctx = canvas.getContext('2d')!;
const mapEl = $<HTMLDivElement>('#map');
const tip = $<HTMLDivElement>('#tip');

// ---------- formatting ----------

function fmt(bytes: number): string {
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  const kb = bytes / 1000;
  if (kb < 1000) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} kB`;
  const mb = kb / 1000;
  return `${mb < 10 ? mb.toFixed(2) : mb.toFixed(1)} MB`;
}
function pct(part: number, whole: number): string {
  if (!whole) return '0%';
  const p = (part / whole) * 100;
  return p > 0 && p < 0.1 ? '<0.1%' : `${p < 10 ? p.toFixed(1) : Math.round(p)}%`;
}
function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const weight = (n: XNode) => n.size[metric];
/** Chunks read better by file name plus when they load. */
function nameOf(n: XNode): string {
  if (n.kind !== 'chunk') return n.name;
  const base = n.name.split('/').pop()!;
  return n.loading === 'initial' ? `${base} · loads first` : n.loading === 'lazy' ? `${base} · on demand` : base;
}

// ---------- colors ----------

const dark = () => !document.body.classList.contains('vscode-light') && !document.body.classList.contains('vscode-high-contrast-light');
function hueOf(name: string): number {
  if (name === APP) return 212;
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619);
  // Spread hues but keep away from pure red, which reads as "error".
  return 20 + ((h >>> 0) % 300);
}
function fill(d: Drawn, i: number): string {
  if (d.node.kind === 'other') return dark() ? 'hsl(220 6% 28%)' : 'hsl(220 8% 80%)';
  if (d.group) return dark() ? `hsl(${d.hue} 22% ${11 + d.depth * 3}%)` : `hsl(${d.hue} 40% ${95 - d.depth * 3}%)`;
  const l = dark() ? 31 + (i % 4) * 2.5 - d.depth * 1.5 : 74 - (i % 4) * 2.5 + d.depth * 1.5;
  return `hsl(${d.hue} ${dark() ? 38 : 52}% ${l}%)`;
}
const ink = (d: Drawn) => (dark() ? `hsl(${d.hue} 70% ${d.group ? 82 : 94}%)` : `hsl(${d.hue} 60% ${d.group ? 28 : 16}%)`);

let hatch: CanvasPattern | null = null;
function hatchPattern(): CanvasPattern | null {
  if (hatch) return hatch;
  const p = document.createElement('canvas');
  p.width = p.height = 8;
  const c = p.getContext('2d')!;
  c.strokeStyle = getComputedStyle(document.body).getPropertyValue('--vscode-editorWarning-foreground') || '#cca700';
  c.globalAlpha = 0.55;
  c.lineWidth = 1.5;
  c.beginPath(); c.moveTo(-2, 10); c.lineTo(10, -2); c.moveTo(-2, 2); c.lineTo(2, -2); c.moveTo(6, 10); c.lineTo(10, 6); c.stroke();
  hatch = ctx.createPattern(p, 'repeat');
  return hatch;
}

// ---------- layout + drawing ----------

let size = { w: 0, h: 0, dpr: 1 };

function resize(): void {
  const r = mapEl.getBoundingClientRect();
  size = { w: Math.max(1, Math.floor(r.width)), h: Math.max(1, Math.floor(r.height)), dpr: window.devicePixelRatio || 1 };
  canvas.width = size.w * size.dpr;
  canvas.height = size.h * size.dpr;
  canvas.style.width = `${size.w}px`;
  canvas.style.height = `${size.h}px`;
  draw();
}

function topHue(n: XNode): number {
  // Color by package: the package's own name, wherever it sits in the tree.
  return hueOf(n.pkg ?? n.name);
}

function layout(root: XNode): Drawn[] {
  const out: Drawn[] = [];
  const walk = (node: XNode, rect: Rect, depth: number) => {
    const kids = (node.children ?? []).filter((c) => weight(c) > 0);
    const rects = squarify(kids.map(weight), rect);
    kids.forEach((child, i) => {
      const r = rects[i];
      if (r.w < 2 || r.h < 2) return;
      const hue = topHue(child);
      const canNest = child.children?.length && depth < MAX_DEPTH && r.w > 64 && r.h > HEADER + 24;
      out.push({ node: child, rect: r, depth, group: !!canNest, hue });
      if (canNest) walk(child, { x: r.x + 3, y: r.y + HEADER, w: r.w - 6, h: r.h - HEADER - 3 }, depth + 1);
    });
  };
  walk(root, { x: 0, y: 0, w: size.w, h: size.h }, 0);
  return out;
}

function roundRect(c: CanvasRenderingContext2D, r: Rect, radius: number): void {
  const rr = Math.min(radius, r.w / 2, r.h / 2);
  c.beginPath();
  c.roundRect(r.x, r.y, r.w, r.h, rr);
}

function matches(n: XNode): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return n.name.toLowerCase().includes(q) || (n.pkg ?? '').toLowerCase().includes(q) || (n.file ?? '').toLowerCase().includes(q);
}
function subtreeMatches(n: XNode): boolean {
  return matches(n) || (n.children ?? []).some(subtreeMatches);
}

function repaint(): void {
  if (chart === 'rings') paintRings(); else paint(ctx, drawn);
}

function paint(c: CanvasRenderingContext2D, items: Drawn[]): void {
  c.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
  c.clearRect(0, 0, size.w, size.h);
  const font = getComputedStyle(document.body).fontFamily;
  items.forEach((d, i) => {
    const r = { x: d.rect.x + 1, y: d.rect.y + 1, w: d.rect.w - 2, h: d.rect.h - 2 };
    if (r.w <= 0 || r.h <= 0) return;
    const dim = query && !(d.group ? subtreeMatches(d.node) : matches(d.node));
    c.globalAlpha = dim ? 0.18 : 1;
    roundRect(c, r, d.group ? 6 : 4);
    c.fillStyle = fill(d, i);
    c.fill();
    if (d.node.dup && !d.group) { c.fillStyle = hatchPattern() ?? 'transparent'; c.fill(); }
    if (d.node === hovered) { c.fillStyle = dark() ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.06)'; c.fill(); }

    // Labels: group headers, and leaves big enough to read.
    c.fillStyle = ink(d);
    c.textBaseline = 'middle';
    if (d.group) {
      c.font = `600 11.5px ${font}`;
      const sz = fmt(weight(d.node));
      const szW = c.measureText(sz).width;
      label(c, nameOf(d.node), r.x + 8, r.y + HEADER / 2, r.w - 24 - szW);
      c.globalAlpha *= 0.7;
      c.font = `11px ${font}`;
      if (r.w > szW + 60) c.fillText(sz, r.x + r.w - szW - 8, r.y + HEADER / 2);
    } else if (r.w > 44 && r.h > 18) {
      c.font = `${r.h > 34 && r.w > 70 ? '600 ' : ''}11px ${font}`;
      label(c, d.node.name, r.x + 6, r.y + (r.h > 34 ? 13 : r.h / 2), r.w - 12);
      if (r.w > 150 && r.h > 90) {
        // Big boxes get a big number: the eye finds the heavy hitters first.
        c.font = `600 ${Math.min(28, Math.max(16, r.h / 7))}px ${font}`;
        c.globalAlpha *= 0.9;
        label(c, fmt(weight(d.node)), r.x + 6, r.y + 22 + Math.min(28, Math.max(16, r.h / 7)) / 2 + 6, r.w - 12);
        c.font = `11px ${font}`;
        c.globalAlpha *= 0.7;
        label(c, pct(weight(d.node), data ? data.total[metric] : 0) + ' of build', r.x + 6, r.y + 22 + Math.min(28, Math.max(16, r.h / 7)) + 16, r.w - 12);
      } else if (r.h > 34) {
        c.globalAlpha *= 0.72;
        c.font = `11px ${font}`;
        label(c, fmt(weight(d.node)), r.x + 6, r.y + 28, r.w - 12);
      }
    }
    c.globalAlpha = 1;
    if (d.node === selected || (query && !d.group && matches(d.node))) {
      roundRect(c, { x: r.x + 0.5, y: r.y + 0.5, w: r.w - 1, h: r.h - 1 }, d.group ? 6 : 4);
      c.lineWidth = d.node === selected ? 2 : 1;
      c.strokeStyle = getComputedStyle(document.body).getPropertyValue('--vscode-focusBorder') || '#007fd4';
      c.stroke();
    }
  });
}

function label(c: CanvasRenderingContext2D, text: string, x: number, y: number, max: number): void {
  if (max < 12) return;
  if (c.measureText(text).width <= max) { c.fillText(text, x, y); return; }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (c.measureText(`${text.slice(0, mid)}…`).width <= max) lo = mid; else hi = mid - 1;
  }
  if (lo > 0) c.fillText(`${text.slice(0, lo)}…`, x, y);
}

function draw(): void {
  if (!focus) return;
  if (chart === 'map') drawn = layout(focus);
  repaint();
}

// ---------- rings (sunburst) ----------

const RINGS = 4;
let arcs = new Map<XNode, Arc<XNode>>();
let ringView: RingView = { x0: 0, x1: 1, depth: 0 };
let ringAnim = 0;

function relayoutRings(): void {
  if (!data) return;
  arcs = partition(data[view], (n) => n.children, weight);
  const a = focus && arcs.get(focus);
  if (a) ringView = { x0: a.x0, x1: a.x1, depth: a.depth };
}

/** Ancestors of the hovered node light up, so you can read the path at a glance. */
function onHoverPath(n: XNode): boolean {
  if (!hovered) return true;
  return n === hovered || isAncestor(n, hovered) || isAncestor(hovered, n);
}

function paintRings(): void {
  if (!focus || !data) return;
  const c = ctx;
  c.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
  c.clearRect(0, 0, size.w, size.h);
  const g = geometry(size.w, size.h, RINGS);
  const font = getComputedStyle(document.body).fontFamily;
  const bg = getComputedStyle(document.body).getPropertyValue('--vscode-editor-background') || '#1e1e1e';
  const focusBorder = getComputedStyle(document.body).getPropertyValue('--vscode-focusBorder') || '#007fd4';
  let i = 0;
  for (const a of arcs.values()) {
    const p = project(a, ringView, g);
    if (!p || p.a1 - p.a0 < 0.003) continue;
    const n = a.node;
    const level = a.depth - ringView.depth;
    const d: Drawn = { node: n, rect: { x: 0, y: 0, w: 0, h: 0 }, depth: Math.max(0, Math.round(level) - 1), group: false, hue: topHue(n) };
    const dim = (query && !subtreeMatches(n)) || !onHoverPath(n);
    c.globalAlpha = dim ? 0.22 : 1;
    c.beginPath();
    c.arc(g.cx, g.cy, p.r1, p.a0 - Math.PI / 2, p.a1 - Math.PI / 2);
    c.arc(g.cx, g.cy, p.r0, p.a1 - Math.PI / 2, p.a0 - Math.PI / 2, true);
    c.closePath();
    c.fillStyle = n.kind === 'other' ? (dark() ? 'hsl(220 6% 30%)' : 'hsl(220 8% 80%)')
      : dark() ? `hsl(${d.hue} 40% ${44 - level * 5 + (i++ % 3) * 2}%)` : `hsl(${d.hue} 55% ${58 + level * 6 - (i++ % 3) * 2}%)`;
    c.fill();
    if (n.dup) { c.fillStyle = hatchPattern() ?? 'transparent'; c.fill(); }
    if (n === hovered) { c.fillStyle = dark() ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.08)'; c.fill(); }
    c.lineWidth = 1.25;
    c.strokeStyle = bg;
    c.stroke();
    if (n === selected) { c.lineWidth = 2; c.strokeStyle = focusBorder; c.stroke(); }

    // Labels run along the radius; flipped on the left half so they never read upside down.
    const mid = (p.a0 + p.a1) / 2;
    const rMid = (p.r0 + p.r1) / 2;
    if ((p.a1 - p.a0) * rMid > 13 && p.r1 - p.r0 > 34) {
      c.save();
      c.translate(g.cx, g.cy);
      const left = mid > Math.PI;
      c.rotate(mid - Math.PI / 2 + (left ? Math.PI : 0));
      c.fillStyle = dark() ? `hsl(${d.hue} 60% 94%)` : `hsl(${d.hue} 60% 14%)`;
      c.font = `${level <= 1 ? '600 ' : ''}11px ${font}`;
      c.textBaseline = 'middle';
      c.textAlign = left ? 'right' : 'left';
      const max = p.r1 - p.r0 - 10;
      const x = left ? -(p.r0 + 5) : p.r0 + 5;
      label(c, nameOf(n), x, 0, max);
      c.restore();
    }
  }
  c.globalAlpha = 1;

  // Center: where you are, and how big it is.
  c.beginPath();
  c.arc(g.cx, g.cy, g.r0 - 3, 0, Math.PI * 2);
  c.fillStyle = dark() ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)';
  c.fill();
  if (hovered === focus) { c.lineWidth = 1.5; c.strokeStyle = focusBorder; c.stroke(); }
  const shown = hovered && hovered !== focus ? hovered : focus;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillStyle = getComputedStyle(document.body).getPropertyValue('--vscode-foreground') || '#ccc';
  const big = Math.max(14, Math.min(26, g.r0 / 3.2));
  c.font = `600 ${big}px ${font}`;
  c.fillText(fmt(weight(shown)), g.cx, g.cy);
  c.font = `11px ${font}`;
  c.globalAlpha = 0.75;
  const title = shown.kind === 'root' ? (view === 'byChunk' ? 'All files' : 'Whole build') : nameOf(shown);
  label2(c, title, g.cx, g.cy - big * 0.95, g.r0 * 1.7);
  c.fillText(`${pct(weight(shown), data.total[metric])} of build`, g.cx, g.cy + big * 0.95);
  if (parents.get(focus) && shown === focus) {
    c.globalAlpha = 0.5;
    c.fillText('click to go up', g.cx, g.cy + big * 0.95 + 15);
  }
  c.globalAlpha = 1;
  c.textAlign = 'left';
}

/** Centered label, truncated to fit. */
function label2(c: CanvasRenderingContext2D, text: string, cx: number, y: number, max: number): void {
  c.save();
  c.textAlign = 'left';
  const w = Math.min(max, c.measureText(text).width);
  label(c, text, cx - w / 2, y, max);
  c.restore();
}

function hitRings(x: number, y: number): Drawn | undefined {
  if (!focus) return undefined;
  const g = geometry(size.w, size.h, RINGS);
  const { angle, r } = polar(x, y, g);
  const blank = { x: 0, y: 0, w: 0, h: 0 };
  if (r < g.r0) return { node: focus, rect: blank, depth: 0, group: true, hue: 0, center: true };
  for (const a of arcs.values()) {
    const p = project(a, ringView, g);
    if (p && r >= p.r0 && r < p.r1 && angle >= p.a0 && angle < p.a1) {
      return { node: a.node, rect: blank, depth: a.depth, group: !!a.node.children?.length, hue: 0 };
    }
  }
  return undefined;
}

/** Tween the view window to a node: its slice opens up into the full circle (or closes back). */
function zoomRings(node: XNode): void {
  const target = arcs.get(node);
  focus = node;
  afterFocus(false);
  if (!target) { repaint(); return; }
  const from = { ...ringView };
  const to: RingView = { x0: target.x0, x1: target.x1, depth: target.depth };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { ringView = to; repaint(); return; }
  const id = ++ringAnim;
  const t0 = performance.now();
  const dur = 480;
  const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const frame = (now: number) => {
    if (id !== ringAnim) return;
    const t = ease(Math.min(1, (now - t0) / dur));
    ringView = { x0: from.x0 + (to.x0 - from.x0) * t, x1: from.x1 + (to.x1 - from.x1) * t, depth: from.depth + (to.depth - from.depth) * t };
    paintRings();
    if (t < 1) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

// ---------- zoom animation ----------

let animating = false;
function snapshot(): HTMLCanvasElement {
  const s = document.createElement('canvas');
  s.width = canvas.width;
  s.height = canvas.height;
  s.getContext('2d')!.drawImage(canvas, 0, 0);
  return s;
}

/** Dive into (or back out of) a node: the old view grows from / shrinks into the node's box. */
function zoomTo(node: XNode): void {
  if (chart === 'rings') { zoomRings(node); return; }
  if (!focus || node === focus || animating) { focus = node; afterFocus(); return; }
  const goingIn = isAncestor(focus, node);
  const before = snapshot();
  const fromBox = goingIn ? drawn.find((d) => d.node === node)?.rect : undefined;
  const prevFocus = focus;
  focus = node;
  afterFocus(false);
  const toBox = goingIn ? undefined : drawn.find((d) => d.node === prevFocus || isAncestor(d.node, prevFocus))?.rect;
  const after = snapshot();
  const box = fromBox ?? toBox;
  if (!box || matchMedia('(prefers-reduced-motion: reduce)').matches) { repaint(); return; }

  animating = true;
  const t0 = performance.now();
  const dur = 320;
  const ease = (t: number) => 1 - Math.pow(1 - t, 3);
  const full = { x: 0, y: 0, w: size.w, h: size.h };
  const lerp = (a: Rect, b: Rect, t: number): Rect => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, w: a.w + (b.w - a.w) * t, h: a.h + (b.h - a.h) * t });
  const frame = (now: number) => {
    const t = ease(Math.min(1, (now - t0) / dur));
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const put = (img: HTMLCanvasElement, src: Rect, dst: Rect, alpha: number) => {
      ctx.globalAlpha = alpha;
      const d = size.dpr;
      ctx.drawImage(img, src.x * d, src.y * d, src.w * d, src.h * d, dst.x * d, dst.y * d, dst.w * d, dst.h * d);
    };
    if (goingIn) {
      // Old view: the chosen box expands to fill the screen. New view fades in on top.
      const k = { w: size.w / box.w, h: size.h / box.h };
      const grown: Rect = { x: -box.x * k.w, y: -box.y * k.h, w: size.w * k.w, h: size.h * k.h };
      put(before, full, lerp(full, grown, t), 1 - t);
      put(after, full, lerp(box, full, t), t);
    } else {
      // Old view shrinks back into its box in the parent view, which fades in behind it.
      put(after, full, full, t);
      put(before, full, lerp(full, box, t), 1 - t);
    }
    ctx.globalAlpha = 1;
    if (t < 1) requestAnimationFrame(frame);
    else { animating = false; repaint(); }
  };
  requestAnimationFrame(frame);
}

function isAncestor(a: XNode, b: XNode): boolean {
  for (let p = parents.get(b); p; p = parents.get(p)) if (p === a) return true;
  return false;
}

function afterFocus(paintNow = true): void {
  if (!selected || !(selected === focus || isAncestor(focus!, selected))) selected = focus;
  if (chart === 'map') drawn = layout(focus!);
  if (paintNow) repaint();
  renderCrumbs();
  renderSide();
  persist();
}

// ---------- side panel ----------

function kindLabel(n: XNode): string {
  switch (n.kind) {
    case 'root': return view === 'byChunk' ? 'All chunks' : 'Whole build';
    case 'app': return 'Your code';
    case 'package': return 'Package';
    case 'copy': return 'Installed copy';
    case 'chunk': return n.loading === 'initial' ? 'Loads with the page' : n.loading === 'lazy' ? 'Loaded on demand' : 'Emitted file';
    case 'dir': return 'Folder';
    case 'module': return n.pkg === APP ? 'Source file' : 'Module';
    default: return 'Bundler output';
  }
}

function packageOf(n: XNode): PackageSummary | undefined {
  if (!data || !n.pkg || n.pkg === APP) return undefined;
  return data.packages.find((p) => p.name === n.pkg);
}

function renderSide(): void {
  const side = $<HTMLElement>('#side');
  const n = selected ?? focus;
  if (!n || !data) { side.innerHTML = ''; return; }
  const total = data.total[metric];
  const pkg = n.kind === 'package' || n.kind === 'copy' ? packageOf(n) : undefined;
  const others = METRICS.filter((m) => m !== metric).map((m) => `<span class="chip">${fmt(n.size[m])} <em>${METRIC_LABEL[m]}</em></span>`).join('');
  const share = total ? Math.min(100, (n.size[metric] / total) * 100) : 0;

  let html = `
    <div class="kind">${kindLabel(n)}${n.dup ? ' <span class="badge warn">shipped twice</span>' : ''}</div>
    <h2 title="${esc(n.name)}">${esc(n.kind === 'module' || n.kind === 'dir' ? n.name : n.pkg && n.kind !== 'chunk' && n.kind !== 'root' && n.kind !== 'copy' ? n.pkg : n.name)}${pkg?.version ? ` <span class="ver">${esc(pkg.version)}</span>` : ''}</h2>
    <div class="big">${fmt(n.size[metric])}<span>${METRIC_LABEL[metric]}</span></div>
    <div class="chips">${others}</div>
    <div class="share"><div class="bar"><i style="width:${share}%"></i></div><span>${pct(n.size[metric], total)} of the build</span></div>`;

  if (n.file) html += `<button class="primary" data-open="${esc(n.file)}">Open file</button>`;

  if (pkg) {
    if (pkg.copies && pkg.copies.length > 1) {
      html += `<h3>Installed ${pkg.copies.length} times</h3><ul class="list">${pkg.copies.map((c) =>
        `<li><span class="name" title="${esc(c.dir)}">${c.version ? `v${esc(c.version)}` : 'unknown version'} <em>${esc(c.dir)}</em></span><span class="num">${fmt(c.size[metric])}</span></li>`).join('')}</ul>
        <p class="hint">Align the versions (or dedupe your lockfile) to ship it once.</p>`;
    }
    if (pkg.chunks.length) {
      html += `<h3>In ${pkg.chunks.length} file${pkg.chunks.length > 1 ? 's' : ''}</h3><ul class="list">${pkg.chunks.map((c) => {
        const chunk = data!.byChunk.children?.find((k) => k.name === c);
        return `<li title="${esc(c)}"><span class="name">${esc(chunk ? nameOf(chunk) : c)}</span></li>`;
      }).join('')}</ul>`;
    }
    const imp = importers.get(pkg.name);
    html += `<h3>Imported by</h3>`;
    if (imp === undefined || imp === 'loading') {
      html += `<p class="hint">Looking through your source…</p>`;
      if (imp === undefined) { importers.set(pkg.name, 'loading'); vscode.postMessage({ type: 'importers', pkg: pkg.name }); }
    } else if (!imp.length) {
      html += `<p class="hint">No direct import in your source${pkg.requiredBy.length ? '' : ': it comes in through another package'}.</p>`;
    } else {
      html += `<ul class="list links">${imp.slice(0, 30).map((i) =>
        `<li data-open="${esc(i.file)}" data-line="${i.line}"><span class="name">${esc(i.rel)}</span><span class="num">:${i.line + 1}</span></li>`).join('')}</ul>`;
      if (imp.length > 30) html += `<p class="hint">and ${imp.length - 30} more</p>`;
    }
    // Why it is here, beyond your own imports: the packages in the build that pull it in. Click to follow the chain.
    if (pkg.requiredBy.length) {
      html += `<h3>Pulled in by</h3><ul class="list links">${pkg.requiredBy.map((r) => {
        const p = data?.packages.find((x) => x.name === r);
        return `<li data-select="p/${esc(r)}"><span class="name">${esc(r)}</span><span class="num">${p ? fmt(p.size[metric]) : ''}</span></li>`;
      }).join('')}</ul>`;
    }
    const pulls = (data?.packages ?? []).filter((p) => p.requiredBy.includes(pkg.name));
    if (pulls.length) {
      html += `<h3>Brings in</h3><ul class="list links">${pulls.map((p) =>
        `<li data-select="p/${esc(p.name)}"><span class="name">${esc(p.name)}</span><span class="num">${fmt(p.size[metric])}</span></li>`).join('')}</ul>`;
    }
  }

  const kids = (n.children ?? []).filter((c) => weight(c) > 0).slice(0, 10);
  if (kids.length) {
    const max = weight(kids[0]) || 1;
    html += `<h3>${n.kind === 'root' ? 'Biggest' : 'Made of'}</h3><ul class="list bars">${kids.map((c) =>
      `<li data-select="${esc(c.id)}"><span class="name">${esc(nameOf(c))}${c.dup ? ' <span class="dot warn"></span>' : ''}</span><span class="num">${fmt(weight(c))}</span><i style="width:${(weight(c) / max) * 100}%"></i></li>`).join('')}</ul>`;
  }
  side.innerHTML = html;
}

// ---------- header, insights, breadcrumbs ----------

function renderHeader(): void {
  if (!data) return;
  $('#total').textContent = fmt(data.total[metric]);
  $('#unit').textContent = METRIC_LABEL[metric];
  $('#sub').textContent = `${data.files} file${data.files === 1 ? '' : 's'} · built ${ago(Date.now() - data.builtAt)}${data.firstLoad ? ` · first load ${fmt(data.firstLoad[metric])}` : ''}`;
  $('#metric').innerHTML = METRICS.map((m) => `<button data-metric="${m}" class="${m === metric ? 'on' : ''}">${METRIC_LABEL[m]}</button>`).join('');
  $('#chart').innerHTML = (['map', 'rings'] as Chart[]).map((k) =>
    `<button data-chart="${k}" role="tab" aria-selected="${k === chart}" class="${k === chart ? 'on' : ''}" title="${k === 'map' ? 'Boxes: compare sizes' : 'Rings: follow the hierarchy'}">${CHART_ICON[k]}<span>${k === 'map' ? 'Map' : 'Rings'}</span></button>`).join('');
  $('#view').innerHTML = (['byPackage', 'byChunk'] as View[]).map((v) =>
    `<button data-view="${v}" class="${v === view ? 'on' : ''}">${v === 'byPackage' ? 'Packages' : 'Files'}</button>`).join('');
}

function renderInsights(): void {
  if (!data) return;
  $('#insights').innerHTML = data.insights.map((i: Insight, k) => `
    <button class="card ${i.tone}" data-insight="${k}" ${i.target ? '' : 'disabled'}>
      <span class="label">${esc(i.title)}</span>
      <span class="value">${esc(i.value)}</span>
      <span class="detail">${esc(i.detail)}</span>
    </button>`).join('');
}

function renderCrumbs(): void {
  const path: XNode[] = [];
  for (let n: XNode | undefined = focus; n; n = parents.get(n)) path.unshift(n);
  $('#crumbs').innerHTML = path.map((n, i) =>
    `${i ? '<span class="sep">›</span>' : ''}<button data-crumb="${esc(n.id)}" class="${n === focus ? 'on' : ''}">${esc(n.kind === 'root' ? (view === 'byChunk' ? 'All files' : 'Build') : nameOf(n))}</button>`).join('')
    + (path.length > 1 ? '<span class="hint">Esc to go up</span>' : '<span class="hint">Click a box to zoom in</span>');
}

// ---------- data ----------

function index(root: XNode): void {
  parents.clear();
  byId.clear();
  const walk = (n: XNode) => {
    byId.set(n.id, n);
    n.children?.forEach((c) => { parents.set(c, n); walk(c); });
  };
  walk(root);
}

function load(): void {
  if (!data) return;
  const root = data[view];
  index(root);
  focus = (saved.focus && byId.get(saved.focus)) || (focus && byId.get(focus.id)) || root;
  selected = (selected && byId.get(selected.id)) || focus;
  saved.focus = undefined;
  relayoutRings();
  renderHeader();
  renderInsights();
  afterFocus();
}

function persist(): void {
  vscode.setState({ metric, view, chart, focus: focus?.id });
}

// ---------- events ----------

function hit(x: number, y: number): Drawn | undefined {
  if (chart === 'rings') return hitRings(x, y);
  for (let i = drawn.length - 1; i >= 0; i--) {
    const r = drawn[i].rect;
    if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return drawn[i];
  }
  return undefined;
}

canvas.addEventListener('mousemove', (e) => {
  const d = hit(e.offsetX, e.offsetY);
  if (d?.node !== hovered) { hovered = d?.node; if (!animating) repaint(); }
  if (!d || !data) { tip.classList.remove('show'); return; }
  const n = d.node;
  const parent = parents.get(n);
  tip.innerHTML = `
    <div class="t-name">${esc(nameOf(n))}</div>
    <div class="t-size"><b>${fmt(weight(n))}</b> ${METRIC_LABEL[metric]} · ${pct(weight(n), data.total[metric])} of build${parent && parent.kind !== 'root' ? ` · ${pct(weight(n), weight(parent))} of ${esc(parent.name)}` : ''}</div>
    ${n.pkg && n.pkg !== APP && n.kind !== 'package' ? `<div class="t-sub">${esc(n.pkg)}</div>` : ''}
    ${n.dup ? '<div class="t-warn">Shipped more than once</div>' : ''}
    ${d.center ? (parents.get(n) ? '<div class="t-sub">Click to go up</div>' : '') : d.group || n.children?.length ? '<div class="t-sub">Click to zoom in</div>' : n.file ? '<div class="t-sub">Double-click to open</div>' : ''}`;
  tip.classList.add('show');
  const pad = 14;
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  tip.style.left = `${Math.min(e.offsetX + pad, size.w - tw - 4)}px`;
  tip.style.top = `${e.offsetY + pad + th > size.h ? e.offsetY - th - pad : e.offsetY + pad}px`;
});
canvas.addEventListener('mouseleave', () => { hovered = undefined; tip.classList.remove('show'); repaint(); });
canvas.addEventListener('click', (e) => {
  const d = hit(e.offsetX, e.offsetY);
  if (!d) return;
  if (chart === 'rings') {
    // Center goes up; any slice with something inside becomes the new center.
    if (d.center) zoomOut();
    else if (d.node.children?.length) { selected = d.node; zoomTo(d.node); }
    else { selected = d.node; renderSide(); repaint(); }
    return;
  }
  // Zoom into the top-level box under the cursor, one level at a time.
  let target: XNode = d.node;
  while (parents.get(target) && parents.get(target) !== focus) target = parents.get(target)!;
  if (target.children?.length) { selected = target; zoomTo(target); }
  else { selected = d.node; renderSide(); repaint(); }
});
canvas.addEventListener('dblclick', (e) => {
  const d = hit(e.offsetX, e.offsetY);
  if (d?.node.file) vscode.postMessage({ type: 'open', file: d.node.file });
});

function zoomOut(): void {
  const p = focus && parents.get(focus);
  if (p) { selected = focus; zoomTo(p); }
}
window.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).tagName === 'INPUT') {
    if (e.key === 'Escape') { (e.target as HTMLInputElement).value = ''; query = ''; draw(); }
    return;
  }
  if (e.key === 'Escape' || e.key === 'Backspace') zoomOut();
});
canvas.addEventListener('contextmenu', (e) => { e.preventDefault(); zoomOut(); });

document.addEventListener('click', (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-metric],[data-chart],[data-view],[data-crumb],[data-insight],[data-open],[data-select],#rescan');
  if (!el) return;
  if (el.dataset.metric) { metric = el.dataset.metric as Metric; relayoutRings(); renderHeader(); afterFocus(); }
  else if (el.dataset.chart) { chart = el.dataset.chart as Chart; relayoutRings(); renderHeader(); afterFocus(); }
  else if (el.dataset.view) { view = el.dataset.view as View; focus = undefined; selected = undefined; load(); }
  else if (el.dataset.crumb) { const n = byId.get(el.dataset.crumb); if (n) { selected = n; zoomTo(n); } }
  else if (el.dataset.insight && data) {
    const target = data.insights[Number(el.dataset.insight)]?.target;
    if (view !== 'byPackage') { view = 'byPackage'; focus = undefined; load(); }
    const n = target && byId.get(target);
    if (n) { selected = n; zoomTo(n.children?.length ? n : parents.get(n)!); }
  } else if (el.dataset.open) vscode.postMessage({ type: 'open', file: el.dataset.open, line: el.dataset.line ? Number(el.dataset.line) : undefined });
  else if (el.dataset.select) {
    if (!byId.has(el.dataset.select) && el.dataset.select.startsWith('p/') && view !== 'byPackage') { view = 'byPackage'; focus = undefined; load(); }
    const n = byId.get(el.dataset.select);
    if (n) { selected = n; if (n.children?.length) zoomTo(n); else { renderSide(); repaint(); } }
  } else if (el.id === 'rescan') vscode.postMessage({ type: 'rescan' });
});

$<HTMLInputElement>('#q').addEventListener('input', (e) => {
  query = (e.target as HTMLInputElement).value.trim();
  repaint();
});

window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'data') {
    $('#empty').hidden = true;
    document.body.classList.remove('is-empty');
    data = m.data as ExplorerData;
    importers.clear();
    load();
  } else if (m.type === 'importers') {
    importers.set(m.pkg, m.list);
    renderSide();
  } else if (m.type === 'empty') {
    document.body.classList.add('is-empty');
    const empty = $('#empty');
    empty.hidden = false;
    empty.innerHTML = `<div><h2>No build to explore yet</h2><p>Build your app with source maps and TrueSize will map every byte of it here.</p>
      <p class="hint">Vite: <code>build: { sourcemap: true }</code> · webpack: <code>devtool: 'source-map'</code></p>
      <button class="primary" id="rescan">Rescan build output</button></div>`;
  }
});

new ResizeObserver(resize).observe(mapEl);
new MutationObserver(() => { hatch = null; draw(); }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
vscode.postMessage({ type: 'ready' });
