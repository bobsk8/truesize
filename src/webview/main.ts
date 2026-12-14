import './style.css';
import { squarify, type Rect } from './treemap';
import { geometry, partition, polar, project, type Arc, type View as RingView } from './sunburst';
import type { ExplorerData, XNode } from '../core/explorer';
import {
  assignSlots, chartSummary, chartSwitchHtml, CHARTS, colorOf, crumbsHtml, emptyHtml, fmt, groupFill, inkFor, insightsHtml, leafFill,
  listHtml, listRows, matches, menuHtml, METRIC_LABEL, METRICS, nameOf, parseColor, pct, rootName, shellHtml, sideHtml, subText,
  subtreeMatches, tipHtml, titleHtml, type Chart, type Grouping, type Importer, type Metric, type ProjectRef, type Sort, type ViewContext,
} from './model';

/* Build Explorer webview: the real build as a map, rings or a list. Wiring only: what is shown comes from model.ts. */

interface Drawn { node: XNode; rect: Rect; depth: number; group: boolean; center?: boolean }

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): any; setState(s: unknown): void };
const vscode = acquireVsCodeApi();

const HEADER = 20;
const MAX_DEPTH = 3;

const saved = vscode.getState() ?? {};
let data: ExplorerData | undefined;
let projects: ProjectRef[] | undefined;
let metric: Metric = METRICS.includes(saved.metric) ? saved.metric : 'gzip';
let grouping: Grouping = saved.view === 'byChunk' ? 'byChunk' : 'byPackage';
let chart: Chart = CHARTS.includes(saved.chart) ? saved.chart : 'map';
let sort: Sort = saved.sort?.key ? { key: saved.sort.key, desc: !!saved.sort.desc } : { key: 'size', desc: true };
/** Palette slot of each package, per project: a color stays with its package across rebuilds. */
const slotsByRoot: Record<string, Record<string, number>> = saved.slots && typeof saved.slots === 'object' ? saved.slots : {};
let slots: Record<string, number> = {};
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
document.body.innerHTML = shellHtml();

const canvas = $<HTMLCanvasElement>('#canvas');
const ctx = canvas.getContext('2d')!;
const mapEl = $<HTMLDivElement>('#map');
const listEl = $<HTMLDivElement>('#list');
const tip = $<HTMLDivElement>('#tip');
const menu = $<HTMLDivElement>('#menu');
const more = $<HTMLButtonElement>('#more');

/** The CSP forbids inline styles in markup: sizes and colors arrive as data attributes and are set here. */
function applyStyles(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('[data-w]').forEach((el) => { el.style.width = `${Math.max(0, Math.min(100, Number(el.dataset.w) || 0))}%`; });
  root.querySelectorAll<HTMLElement>('[data-c]').forEach((el) => { if (parseColor(el.dataset.c ?? '')) el.style.background = el.dataset.c!; });
}
function setHtml(el: HTMLElement, html: string): void {
  el.innerHTML = html;
  applyStyles(el);
}

// ---------- theme ----------

interface Theme { dark: boolean; surface: string; fg: string; focus: string; font: string; border: string }
function readTheme(): Theme {
  const css = getComputedStyle(document.body);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  const dark = !document.body.classList.contains('vscode-light') && !document.body.classList.contains('vscode-high-contrast-light');
  const surface = v('--vscode-editor-background', dark ? '#1f1f1f' : '#ffffff');
  return {
    dark,
    surface: parseColor(surface) ? surface : dark ? '#1f1f1f' : '#ffffff',
    fg: v('--vscode-foreground', dark ? '#cccccc' : '#333333'),
    focus: v('--vscode-focusBorder', '#007fd4'),
    font: css.fontFamily || 'sans-serif',
    // Only high-contrast themes define it: every shape then gets an outline.
    border: v('--vscode-contrastBorder', ''),
  };
}
let theme = readTheme();

const weight = (n: XNode) => n.size[metric];
const baseColor = (n: XNode) => colorOf(n, slots, theme.dark);
/** The color a node has in swatches: the same fill the charts use. */
const swatch = (n: XNode) => leafFill(baseColor(n), theme.surface, theme.dark, 1, 0);
const view = (): ViewContext => ({ data: data!, metric, grouping, color: swatch });

let hatch: CanvasPattern | null = null;
/** Diagonal texture for code that ships more than once: a texture, not a hue, so it reads on any color. */
function hatchPattern(): CanvasPattern | null {
  if (hatch) return hatch;
  const p = document.createElement('canvas');
  p.width = p.height = 8;
  const c = p.getContext('2d');
  if (!c) return null;
  c.strokeStyle = theme.surface;
  c.globalAlpha = 0.5;
  c.lineWidth = 1.6;
  c.beginPath(); c.moveTo(-2, 10); c.lineTo(10, -2); c.moveTo(-2, 2); c.lineTo(2, -2); c.moveTo(6, 10); c.lineTo(10, 6); c.stroke();
  hatch = ctx.createPattern(p, 'repeat');
  return hatch;
}

// ---------- map (treemap) ----------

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

function layout(root: XNode): Drawn[] {
  const out: Drawn[] = [];
  const walk = (node: XNode, rect: Rect, depth: number) => {
    const kids = (node.children ?? []).filter((c) => weight(c) > 0);
    const rects = squarify(kids.map(weight), rect);
    kids.forEach((child, i) => {
      const r = rects[i];
      if (r.w < 2 || r.h < 2) return;
      const canNest = child.children?.length && depth < MAX_DEPTH && r.w > 64 && r.h > HEADER + 24;
      out.push({ node: child, rect: r, depth, group: !!canNest });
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

/** `text` cut with an ellipsis to fit `max` pixels in the current font; '' when nothing fits. */
function fit(c: CanvasRenderingContext2D, text: string, max: number): string {
  if (max < 12) return '';
  if (c.measureText(text).width <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (c.measureText(`${text.slice(0, mid)}…`).width <= max) lo = mid; else hi = mid - 1;
  }
  return lo > 0 ? `${text.slice(0, lo)}…` : '';
}
function label(c: CanvasRenderingContext2D, text: string, x: number, y: number, max: number): void {
  const t = fit(c, text, max);
  if (t) c.fillText(t, x, y);
}

function repaint(): void {
  if (chart === 'rings') paintRings(); else if (chart === 'map') paint(ctx, drawn);
}

function paint(c: CanvasRenderingContext2D, items: Drawn[]): void {
  c.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
  c.clearRect(0, 0, size.w, size.h);
  const total = data ? data.total[metric] : 0;
  items.forEach((d, i) => {
    // One pixel in on every side: a two-pixel gap of surface between neighbours.
    const r = { x: d.rect.x + 1, y: d.rect.y + 1, w: d.rect.w - 2, h: d.rect.h - 2 };
    if (r.w <= 0 || r.h <= 0) return;
    const dim = query && !(d.group ? subtreeMatches(d.node, query) : matches(d.node, query));
    const base = baseColor(d.node);
    const fill = d.group ? groupFill(base, theme.surface, theme.dark, d.depth) : leafFill(base, theme.surface, theme.dark, i, d.depth);
    c.globalAlpha = dim ? 0.18 : 1;
    roundRect(c, r, d.group ? 6 : 4);
    c.fillStyle = fill;
    c.fill();
    if (d.node.dup && !d.group) { c.fillStyle = hatchPattern() ?? 'transparent'; c.fill(); }
    if (d.node === hovered) { c.fillStyle = theme.dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)'; c.fill(); }
    if (theme.border) { c.lineWidth = 1; c.strokeStyle = theme.border; c.stroke(); }

    // Labels: group headers, and leaves big enough to read. Text wears a text ink, never the series color.
    c.fillStyle = d.group ? theme.fg : inkFor(base, theme.surface, theme.dark);
    c.textBaseline = 'middle';
    if (d.group) {
      c.font = `600 11.5px ${theme.font}`;
      const sz = fmt(weight(d.node));
      c.font = `11px ${theme.font}`;
      const szW = c.measureText(sz).width;
      // The size goes in the header when there is room for it next to a readable name,
      // and when the one box inside would not just say the same number again.
      const parts = (d.node.children ?? []).filter((k) => weight(k) > 0).length;
      const withSize = parts > 1 && r.w > szW + 90;
      if (withSize) c.fillText(sz, r.x + r.w - szW - 8, r.y + HEADER / 2);
      c.font = `600 11.5px ${theme.font}`;
      label(c, nameOf(d.node), r.x + 8, r.y + HEADER / 2, withSize ? r.w - 24 - szW : r.w - 16);
    } else if (r.w > 44 && r.h > 18) {
      c.font = `${r.h > 34 && r.w > 70 ? '600 ' : ''}11px ${theme.font}`;
      label(c, nameOf(d.node), r.x + 6, r.y + (r.h > 34 ? 13 : r.h / 2), r.w - 12);
      if (r.w > 150 && r.h > 90) {
        // Big boxes get a big number: the eye finds the heavy hitters first.
        const big = Math.min(28, Math.max(16, r.h / 7));
        c.font = `600 ${big}px ${theme.font}`;
        label(c, fmt(weight(d.node)), r.x + 6, r.y + 28 + big / 2, r.w - 12);
        c.font = `11px ${theme.font}`;
        label(c, `${pct(weight(d.node), total)} of the build`, r.x + 6, r.y + 38 + big, r.w - 12);
      } else if (r.h > 34) {
        c.font = `11px ${theme.font}`;
        label(c, fmt(weight(d.node)), r.x + 6, r.y + 28, r.w - 12);
      }
    }
    c.globalAlpha = 1;
    if (d.node === selected || (query && !d.group && matches(d.node, query))) {
      roundRect(c, { x: r.x + 0.5, y: r.y + 0.5, w: r.w - 1, h: r.h - 1 }, d.group ? 6 : 4);
      c.lineWidth = d.node === selected ? 2 : 1;
      c.strokeStyle = theme.focus;
      c.stroke();
    }
  });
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
  arcs = partition(data[grouping], (n) => n.children, weight);
  const a = focus && arcs.get(focus);
  if (a) ringView = { x0: a.x0, x1: a.x1, depth: a.depth };
}

/** Ancestors of the hovered node light up, so you can read the path at a glance. */
function onHoverPath(n: XNode): boolean {
  if (!hovered) return true;
  return n === hovered || isAncestor(n, hovered) || isAncestor(hovered, n);
}

/** Text that follows a ring. Angles are clockwise from 12 o'clock; on the lower half it runs the other way, so it never reads upside down. */
function arcText(c: CanvasRenderingContext2D, text: string, cx: number, cy: number, r: number, a0: number, a1: number): void {
  const t = fit(c, text, (a1 - a0) * r - 12);
  if (!t) return;
  const mid = (a0 + a1) / 2;
  const flip = mid > Math.PI / 2 && mid < Math.PI * 1.5;
  const dir = flip ? -1 : 1;
  let at = mid - (dir * c.measureText(t).width) / 2 / r;
  c.textAlign = 'center';
  for (const ch of t) {
    const w = c.measureText(ch).width;
    const a = at + (dir * w) / 2 / r;
    c.save();
    c.translate(cx + Math.sin(a) * r, cy - Math.cos(a) * r);
    c.rotate(flip ? a + Math.PI : a);
    c.fillText(ch, 0, 0);
    c.restore();
    at += (dir * w) / r;
  }
}

function paintRings(): void {
  if (!focus || !data) return;
  const c = ctx;
  c.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
  c.clearRect(0, 0, size.w, size.h);
  const g = geometry(size.w, size.h, RINGS);
  let i = 0;
  for (const a of arcs.values()) {
    const p = project(a, ringView, g);
    if (!p || p.a1 - p.a0 < MIN_SLICE) continue;
    const n = a.node;
    const level = a.depth - ringView.depth;
    const base = baseColor(n);
    const fill = leafFill(base, theme.surface, theme.dark, i++, Math.max(0, level - 1));
    const dim = (query && !subtreeMatches(n, query)) || !onHoverPath(n);
    c.globalAlpha = dim ? 0.22 : 1;
    c.beginPath();
    c.arc(g.cx, g.cy, p.r1, p.a0 - Math.PI / 2, p.a1 - Math.PI / 2);
    c.arc(g.cx, g.cy, p.r0, p.a1 - Math.PI / 2, p.a0 - Math.PI / 2, true);
    c.closePath();
    c.fillStyle = fill;
    c.fill();
    if (n.dup) { c.fillStyle = hatchPattern() ?? 'transparent'; c.fill(); }
    if (n === hovered) { c.fillStyle = theme.dark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.08)'; c.fill(); }
    // A ring of surface separates neighbouring slices.
    c.lineWidth = 2;
    c.strokeStyle = theme.border || theme.surface;
    c.stroke();
    if (n === selected) { c.lineWidth = 2; c.strokeStyle = theme.focus; c.stroke(); }

    // Wide slices carry their name along the ring; narrow deep ones along the radius.
    const mid = (p.a0 + p.a1) / 2;
    const rMid = (p.r0 + p.r1) / 2;
    const arcLen = (p.a1 - p.a0) * rMid;
    const thick = p.r1 - p.r0;
    c.fillStyle = inkFor(base, theme.surface, theme.dark);
    c.textBaseline = 'middle';
    c.font = `${level <= 1.5 ? '600 ' : ''}11px ${theme.font}`;
    if (arcLen > 46 && thick > 15 && arcLen >= thick) {
      arcText(c, nameOf(n), g.cx, g.cy, rMid, p.a0, p.a1);
    } else if (arcLen > 13 && thick > 34) {
      c.save();
      c.translate(g.cx, g.cy);
      const left = mid > Math.PI;
      c.rotate(mid - Math.PI / 2 + (left ? Math.PI : 0));
      c.textAlign = left ? 'right' : 'left';
      label(c, nameOf(n), left ? -(p.r0 + 5) : p.r0 + 5, 0, thick - 10);
      c.restore();
    }
  }
  c.globalAlpha = 1;

  // Center: where you are, or what the pointer is on, and how big it is.
  c.beginPath();
  c.arc(g.cx, g.cy, g.r0 - 3, 0, Math.PI * 2);
  c.fillStyle = theme.dark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)';
  c.fill();
  if (hovered === focus) { c.lineWidth = 1.5; c.strokeStyle = theme.focus; c.stroke(); }
  const shown = hovered && hovered !== focus ? hovered : focus;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillStyle = theme.fg;
  const big = Math.max(14, Math.min(26, g.r0 / 3.2));
  c.font = `600 ${big}px ${theme.font}`;
  c.fillText(fmt(weight(shown)), g.cx, g.cy);
  c.font = `11px ${theme.font}`;
  const title = fit(c, shown.kind === 'root' ? rootName(grouping) : nameOf(shown), g.r0 * 1.7);
  if (title) c.fillText(title, g.cx, g.cy - big * 0.95);
  // The whole build is 100% of the build: say the share only for a part of it.
  if (shown.kind !== 'root') c.fillText(`${pct(weight(shown), data.total[metric])} of the build`, g.cx, g.cy + big * 0.95);
  if (parents.get(focus) && shown === focus) c.fillText('click to go up', g.cx, g.cy + big * 0.95 + 15);
  c.textAlign = 'left';
}

/** Slices thinner than this (about one degree) are slivers nobody can read or hit: the List view has them. */
const MIN_SLICE = 0.02;

function hitRings(x: number, y: number): Drawn | undefined {
  if (!focus) return undefined;
  const g = geometry(size.w, size.h, RINGS);
  const { angle, r } = polar(x, y, g);
  const blank = { x: 0, y: 0, w: 0, h: 0 };
  if (r < g.r0) return { node: focus, rect: blank, depth: 0, group: true, center: true };
  for (const a of arcs.values()) {
    const p = project(a, ringView, g);
    if (p && p.a1 - p.a0 >= MIN_SLICE && r >= p.r0 && r < p.r1 && angle >= p.a0 && angle < p.a1) {
      return { node: a.node, rect: blank, depth: a.depth, group: !!a.node.children?.length };
    }
  }
  return undefined;
}

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Tween the view window to a node: its slice opens up into the full circle (or closes back). */
function zoomRings(node: XNode): void {
  const target = arcs.get(node);
  focus = node;
  afterFocus(false);
  if (!target) { repaint(); return; }
  const from = { ...ringView };
  const to: RingView = { x0: target.x0, x1: target.x1, depth: target.depth };
  if (reducedMotion()) { ringView = to; repaint(); return; }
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

// ---------- zoom ----------

let animating = false;
function snapshot(): HTMLCanvasElement {
  const s = document.createElement('canvas');
  s.width = canvas.width;
  s.height = canvas.height;
  s.getContext('2d')?.drawImage(canvas, 0, 0);
  return s;
}

/** Look inside a node (or back out): in the map, the old view grows from / shrinks into the node's box. */
function zoomTo(node: XNode): void {
  if (chart === 'rings') { zoomRings(node); return; }
  if (chart === 'list' || !focus || node === focus || animating) { focus = node; afterFocus(); return; }
  const goingIn = isAncestor(focus, node);
  const before = snapshot();
  const fromBox = goingIn ? drawn.find((d) => d.node === node)?.rect : undefined;
  const prevFocus = focus;
  focus = node;
  afterFocus(false);
  const toBox = goingIn ? undefined : drawn.find((d) => d.node === prevFocus || isAncestor(d.node, prevFocus))?.rect;
  const after = snapshot();
  const box = fromBox ?? toBox;
  if (!box || reducedMotion()) { repaint(); return; }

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
  if (chart === 'list') renderList();
  renderCrumbs();
  renderSide();
  if (data && focus) canvas.setAttribute('aria-label', chartSummary(focus, view()));
  persist();
}

// ---------- list, side panel, header ----------

function renderList(): void {
  if (!data || !focus) return;
  const rows = listRows(focus, { metric, sort, query, diff: data.diff, grouping });
  setHtml(listEl, listHtml(rows, sort, selected, view()));
}

function renderSide(): void {
  const side = $<HTMLElement>('#side');
  const n = selected ?? focus;
  if (!n || !data) { side.innerHTML = ''; return; }
  const { html, ask } = sideHtml(n, { ...view(), importers, legend: chart !== 'list' });
  setHtml(side, html);
  if (ask) { importers.set(ask, 'loading'); vscode.postMessage({ type: 'importers', pkg: ask }); }
}

function renderHeader(): void {
  if (!data) return;
  $('#total').textContent = fmt(data.total[metric]);
  $('#unit').textContent = METRIC_LABEL[metric];
  $('#title').innerHTML = titleHtml(data, projects);
  $('#sub').textContent = subText(data, Date.now());
  $('#chart').innerHTML = chartSwitchHtml(chart);
  menu.innerHTML = menuHtml(metric, grouping);
  canvas.hidden = chart === 'list';
  listEl.hidden = chart !== 'list';
  if (chart === 'list') tip.classList.remove('show');
}

function renderCrumbs(): void {
  const path: XNode[] = [];
  for (let n: XNode | undefined = focus; n; n = parents.get(n)) path.unshift(n);
  $('#crumbs').innerHTML = crumbsHtml(path, grouping, chart);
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

function renderInsights(): void {
  if (data) $('#insights').innerHTML = insightsHtml(data.insights[metric]);
}

function load(): void {
  if (!data) return;
  const root = data[grouping];
  index(root);
  slots = slotsByRoot[data.root] = assignSlots(data.packages.map((p) => p.name), slotsByRoot[data.root]);
  focus = (saved.focus && byId.get(saved.focus)) || (focus && byId.get(focus.id)) || root;
  selected = (selected && byId.get(selected.id)) || focus;
  saved.focus = undefined;
  relayoutRings();
  renderHeader();
  renderInsights();
  afterFocus();
}

function persist(): void {
  vscode.setState({ metric, view: grouping, chart, sort, slots: slotsByRoot, focus: focus?.id });
}

// ---------- pointer ----------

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
  const action = d.center ? (parents.get(n) ? 'Click to go up' : '') : d.group || n.children?.length ? 'Click to look inside' : n.file ? 'Double-click to open' : '';
  tip.innerHTML = tipHtml(n, parents.get(n), view(), action);
  tip.classList.add('show');
  const pad = 14;
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  tip.style.left = `${Math.max(4, Math.min(e.offsetX + pad, size.w - tw - 4))}px`;
  tip.style.top = `${e.offsetY + pad + th > size.h ? Math.max(4, e.offsetY - th - pad) : e.offsetY + pad}px`;
});
canvas.addEventListener('mouseleave', () => { hovered = undefined; tip.classList.remove('show'); repaint(); });
canvas.addEventListener('click', (e) => {
  const d = hit(e.offsetX, e.offsetY);
  if (!d) return;
  if (chart === 'rings') {
    // Center goes up; any slice with something inside becomes the new center.
    if (d.center) zoomOut(); else pick(d.node);
    return;
  }
  // Look inside the top-level box under the cursor, one level at a time.
  let target: XNode = d.node;
  while (parents.get(target) && parents.get(target) !== focus) target = parents.get(target)!;
  pick(target.children?.length ? target : d.node);
});
canvas.addEventListener('dblclick', (e) => {
  const d = hit(e.offsetX, e.offsetY);
  if (d?.node.file) vscode.postMessage({ type: 'open', file: d.node.file });
});
canvas.addEventListener('contextmenu', (e) => { e.preventDefault(); zoomOut(); });

/** Choose a node: go inside it when it has parts, otherwise just show its details. */
function pick(n: XNode): void {
  selected = n;
  if (n.children?.length) zoomTo(n);
  else { renderSide(); if (chart === 'list') renderList(); else repaint(); }
}

function zoomOut(): void {
  const p = focus && parents.get(focus);
  if (p) { selected = focus; zoomTo(p); }
}

// ---------- keyboard ----------

/** Arrow keys walk the parts of what is on screen; Enter looks inside (or opens a file). */
canvas.addEventListener('keydown', (e) => {
  if (!focus) return;
  const kids = (focus.children ?? []).filter((c) => weight(c) > 0);
  const at = selected ? kids.indexOf(selected) : -1;
  const move = (i: number) => { if (kids.length) { selected = kids[Math.max(0, Math.min(kids.length - 1, i))]; renderSide(); repaint(); } };
  switch (e.key) {
    case 'ArrowRight': case 'ArrowDown': move(at + 1); break;
    case 'ArrowLeft': case 'ArrowUp': move(at < 0 ? 0 : at - 1); break;
    case 'Home': move(0); break;
    case 'End': move(kids.length - 1); break;
    case 'Enter': case ' ':
      if (selected && selected !== focus) {
        if (selected.children?.length) zoomTo(selected);
        else if (selected.file) vscode.postMessage({ type: 'open', file: selected.file });
      }
      break;
    default: return;
  }
  e.preventDefault();
});

listEl.addEventListener('keydown', (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>('tr[data-select]');
  if (!row) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); focusRow(0); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    ((e.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling) as HTMLElement | null)?.focus();
  }
});
listEl.addEventListener('dblclick', (e) => {
  const n = byId.get((e.target as HTMLElement).closest<HTMLElement>('tr[data-select]')?.dataset.select ?? '');
  if (n?.file) vscode.postMessage({ type: 'open', file: n.file });
});
function focusRow(i: number): void {
  listEl.querySelectorAll<HTMLElement>('tr[data-select]')[i]?.focus();
}

function openMenu(open: boolean): void {
  menu.hidden = !open;
  more.setAttribute('aria-expanded', String(open));
  if (open) menu.querySelector<HTMLElement>('[aria-checked="true"], button')?.focus();
}
menu.addEventListener('keydown', (e) => {
  const items = [...menu.querySelectorAll<HTMLElement>('button')];
  const at = items.indexOf(document.activeElement as HTMLElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); items[(at + 1) % items.length]?.focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); items[(at - 1 + items.length) % items.length]?.focus(); }
  else if (e.key === 'Tab') openMenu(false);
});

window.addEventListener('keydown', (e) => {
  const el = e.target as HTMLElement;
  if (e.key === 'Escape' && !menu.hidden) { openMenu(false); more.focus(); return; }
  if (el.tagName === 'INPUT') {
    if (e.key === 'Escape' && (el as HTMLInputElement).value) { (el as HTMLInputElement).value = ''; search(''); }
    return;
  }
  if (el.tagName === 'SELECT') return;
  if (e.key === 'Escape' || e.key === 'Backspace') zoomOut();
  else if (e.key === '/' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); $<HTMLInputElement>('#q').focus(); }
});

// ---------- controls ----------

function setGrouping(next: Grouping): void {
  if (next === grouping) return;
  grouping = next;
  focus = undefined;
  selected = undefined;
  load();
}

document.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (!menu.hidden && !target.closest('.menu-wrap')) openMenu(false);
  const el = target.closest<HTMLElement>('[data-metric],[data-chart],[data-view],[data-act],[data-crumb],[data-insight],[data-open],[data-select],[data-sort],#more');
  if (!el) return;
  const d = el.dataset;
  if (el.id === 'more') { openMenu(menu.hidden); return; }
  if (d.metric && METRICS.includes(d.metric as Metric)) { metric = d.metric as Metric; relayoutRings(); renderHeader(); renderInsights(); afterFocus(); openMenu(false); }
  else if (d.chart && CHARTS.includes(d.chart as Chart)) {
    chart = d.chart as Chart;
    relayoutRings();
    renderHeader();
    afterFocus();
    document.querySelector<HTMLElement>(`[data-chart="${chart}"]`)?.focus();
  } else if (d.view) { setGrouping(d.view === 'byChunk' ? 'byChunk' : 'byPackage'); renderHeader(); openMenu(false); }
  else if (d.act) { vscode.postMessage({ type: d.act }); openMenu(false); }
  else if (d.sort) {
    const key = d.sort as Sort['key'];
    sort = { key, desc: sort.key === key ? !sort.desc : key !== 'name' };
    renderList();
    persist();
    listEl.querySelector<HTMLElement>(`[data-sort="${key}"]`)?.focus();
  } else if (d.crumb) { const n = byId.get(d.crumb); if (n) { selected = n; zoomTo(n); } }
  else if (d.insight && data) {
    const insight = data.insights[metric][Number(d.insight)];
    if (!insight) return;
    setGrouping('byPackage');
    if (insight.id === 'diff') {
      // What changed reads best as a table, biggest change first.
      chart = 'list';
      sort = { key: 'change', desc: true };
      focus = data.byPackage;
      selected = focus;
      renderHeader();
      afterFocus();
      return;
    }
    const n = insight.target ? byId.get(insight.target) : undefined;
    if (n) { selected = n; zoomTo(n.children?.length ? n : parents.get(n) ?? n); }
  } else if (d.open) vscode.postMessage({ type: 'open', file: d.open, line: d.line ? Number(d.line) : undefined });
  else if (d.select) {
    if (!byId.has(d.select) && d.select.startsWith('p/')) setGrouping('byPackage');
    const n = byId.get(d.select);
    if (n) pick(n);
  }
});

document.addEventListener('change', (e) => {
  const el = e.target as HTMLSelectElement;
  if (el.id !== 'project') return;
  focus = undefined;
  selected = undefined;
  vscode.postMessage({ type: 'project', root: el.value });
});

function search(text: string): void {
  query = text.trim();
  if (chart === 'list') renderList(); else repaint();
}
$<HTMLInputElement>('#q').addEventListener('input', (e) => search((e.target as HTMLInputElement).value));

window.addEventListener('message', (e) => {
  const m = e.data;
  if (!m || typeof m !== 'object') return;
  if (m.type === 'data' && m.data) {
    $('#empty').hidden = true;
    document.body.classList.remove('is-empty');
    if (data && data.root !== m.data.root) { focus = undefined; selected = undefined; }
    data = m.data as ExplorerData;
    projects = Array.isArray(m.projects) ? m.projects : undefined;
    importers.clear();
    load();
  } else if (m.type === 'importers' && typeof m.pkg === 'string' && Array.isArray(m.list)) {
    importers.set(m.pkg, m.list);
    renderSide();
  } else if (m.type === 'empty') {
    document.body.classList.add('is-empty');
    const empty = $('#empty');
    empty.hidden = false;
    empty.innerHTML = emptyHtml();
  }
});

new ResizeObserver(resize).observe(mapEl);
// Theme switched in VS Code: colors and textures are read again.
new MutationObserver(() => { theme = readTheme(); hatch = null; draw(); renderSide(); if (chart === 'list') renderList(); })
  .observe(document.body, { attributes: true, attributeFilter: ['class'] });
vscode.postMessage({ type: 'ready' });
