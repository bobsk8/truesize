import type { BuildDiff } from '../core/diff';
import type { ExplorerData, Insight, PackageSummary, Sizes3, XNode } from '../core/explorer';
import { formatAge, formatBytes, percent, signed } from '../core/format';

/**
 * Everything the Build Explorer shows, as pure functions: names, colors, rows
 * and HTML. No DOM access here, so it is unit tested.
 *
 * HTML rules (the webview's CSP blocks inline code and inline styles):
 * - every dynamic string goes through `esc`;
 * - no `style=` and no `on*=`: sizes and colors travel as `data-w` / `data-c`
 *   and are applied through the DOM by `main.ts`.
 */

export type Metric = keyof Sizes3;
export type Grouping = 'byPackage' | 'byChunk';
export type Chart = 'map' | 'rings' | 'list';
export interface Importer { rel: string; file: string; line: number }
export interface Sort { key: 'size' | 'name' | 'change'; desc: boolean }

/** Same values as `APP` and `UNKNOWN` in core/buildReport (which needs Node, so it cannot be imported here). */
export const APP = '(your code)';
export const UNKNOWN = '(unmapped)';
export const METRICS: Metric[] = ['gzip', 'brotli', 'minified'];
export const METRIC_LABEL: Record<Metric, string> = { minified: 'min', gzip: 'gzip', brotli: 'brotli' };
export const CHARTS: Chart[] = ['map', 'rings', 'list'];
const CHART_LABEL: Record<Chart, [string, string]> = {
  map: ['Map', 'Boxes sized by weight'],
  rings: ['Rings', 'Follow the hierarchy outwards'],
  list: ['List', 'A sortable table'],
};
const CHART_ICON: Record<Chart, string> = {
  map: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="1.5" width="7" height="13" rx="1.5"/><rect x="10" y="1.5" width="4.5" height="6" rx="1.2"/><rect x="10" y="9" width="4.5" height="5.5" rx="1.2"/></svg>',
  rings: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.3"/><circle cx="8" cy="8" r="5.6" fill="none" stroke-width="2" stroke-dasharray="9 2.2"/></svg>',
  list: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="2.4" rx="1.2"/><rect x="1.5" y="6.8" width="9.5" height="2.4" rx="1.2"/><rect x="1.5" y="11.1" width="6" height="2.4" rx="1.2"/></svg>',
};

export const fmt = formatBytes;
export const pct = percent;
export const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);

// ---------- names ----------

/** The name a node shows: plain words for your code and bundler output, file name plus timing for chunks. */
export function nameOf(n: XNode): string {
  if (n.kind === 'app') return 'Your code';
  if (n.kind === 'other') return 'Bundler glue';
  if (n.kind !== 'chunk') return n.name;
  const base = n.name.split('/').pop()!;
  return n.loading === 'initial' ? `${base} · first load` : n.loading === 'lazy' ? `${base} · on demand` : base;
}

export function rootName(grouping: Grouping): string {
  return grouping === 'byChunk' ? 'Emitted files' : 'Whole build';
}

export function kindLabel(n: XNode, grouping: Grouping): string {
  switch (n.kind) {
    case 'root': return grouping === 'byChunk' ? 'Every emitted file' : 'Everything you ship';
    case 'app': return 'Written by you';
    case 'package': return 'Package';
    case 'copy': return 'Installed copy';
    case 'chunk': return 'Emitted file';
    case 'dir': return 'Folder';
    case 'module': return n.pkg === APP ? 'Source file' : 'Module';
    default: return 'Added by the bundler';
  }
}

/** Heading of the side panel for a node. */
export function titleOf(n: XNode, grouping: Grouping): string {
  if (n.kind === 'root') return rootName(grouping);
  if (n.kind === 'package') return n.pkg ?? n.name;
  return nameOf(n);
}

export function matches(n: XNode, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return n.name.toLowerCase().includes(q) || (n.pkg ?? '').toLowerCase().includes(q) || (n.file ?? '').toLowerCase().includes(q);
}
export function subtreeMatches(n: XNode, query: string): boolean {
  return matches(n, query) || (n.children ?? []).some((c) => subtreeMatches(c, query));
}

// ---------- colors ----------

/**
 * Categorical palette, validated for color-vision deficiencies in this order
 * (adjacent pairs) on dark and light surfaces. Slot 0 is always your code; the
 * six biggest packages take the others; every other package is neutral. Names
 * are always written on or next to the color, and the List view is the table
 * alternative, so color never carries identity alone.
 */
export const PALETTE = {
  dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef'],
  light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2'],
};
export const NEUTRAL = { dark: '#6b7280', light: '#aab1bd' };
export const GLUE = { dark: '#3d4148', light: '#d5d9df' };
const PACKAGE_SLOTS = PALETTE.dark.length - 1;

/**
 * Gives each package a palette slot (1..6) and keeps it: a color follows the
 * package, not its rank, so a rebuild that reorders sizes repaints nothing.
 * `packages` is ordered biggest first; free slots go to the biggest packages
 * that have none. Packages without a slot are drawn neutral.
 */
export function assignSlots(packages: string[], saved: Record<string, number> = {}): Record<string, number> {
  const out: Record<string, number> = {};
  const taken = new Set<number>();
  for (const name of packages) {
    const s = saved[name];
    if (Number.isInteger(s) && s >= 1 && s <= PACKAGE_SLOTS && !taken.has(s)) { out[name] = s; taken.add(s); }
  }
  for (const name of packages) {
    if (out[name] || taken.size >= PACKAGE_SLOTS) continue;
    let s = 1;
    while (taken.has(s)) s++;
    out[name] = s;
    taken.add(s);
  }
  return out;
}

/** Base color of whatever a node belongs to. */
export function colorOf(n: Pick<XNode, 'kind' | 'pkg'>, slots: Record<string, number>, dark: boolean): string {
  const mode = dark ? 'dark' : 'light';
  if (n.kind === 'other') return GLUE[mode];
  if (n.pkg === APP) return PALETTE[mode][0];
  const slot = n.pkg ? slots[n.pkg] : undefined;
  return slot ? PALETTE[mode][slot] : NEUTRAL[mode];
}

export type RGB = [number, number, number];

/** Parses `#rgb`, `#rrggbb(aa)` and `rgb(a)(…)`; undefined for anything else. */
export function parseColor(text: string): RGB | undefined {
  const s = text.trim();
  let m = /^#([0-9a-f]{3,8})$/i.exec(s);
  if (m) {
    const h = m[1];
    if (h.length === 3 || h.length === 4) return [0, 1, 2].map((i) => parseInt(h[i] + h[i], 16)) as RGB;
    if (h.length === 6 || h.length === 8) return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
    return undefined;
  }
  m = /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)(?:[\s,/]+\d*\.?\d+%?)?\s*\)$/i.exec(s);
  return m ? ([m[1], m[2], m[3]].map((v) => Math.max(0, Math.min(255, Math.round(Number(v))))) as RGB) : undefined;
}

const hex = (c: RGB) => `#${c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;

/** `a` moved towards `b` by `t` (0..1). */
export function mix(a: string, b: string, t: number): string {
  const x = parseColor(a) ?? [128, 128, 128];
  const y = parseColor(b) ?? [128, 128, 128];
  return hex([0, 1, 2].map((i) => x[i] + (y[i] - x[i]) * t) as RGB);
}

/** Relative luminance (WCAG). */
export function luminance(color: string): number {
  const [r, g, b] = (parseColor(color) ?? [128, 128, 128]).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Text color that reads on a fill: text wears a text ink, never the series
 * color. Black or white, whichever contrasts more: that pair is the only one
 * that reaches 4.5:1 on every possible fill.
 */
export function inkOn(fill: string): string {
  const l = luminance(fill) + 0.05;
  return l / 0.05 >= 1.05 / l ? '#000000' : '#ffffff';
}

/**
 * Fill of a leaf box or ring slice. Big areas of a pure series color are loud,
 * so it is settled into the surface a little; siblings alternate slightly so
 * neighbours of one package stay distinguishable.
 */
export function leafFill(base: string, surface: string, dark: boolean, variant: number, depth: number): string {
  const step = ((variant % 4) - 1.5) * 0.045 - depth * 0.03;
  let fill = mix(settle(base, surface, dark), step > 0 ? '#ffffff' : '#000000', Math.min(0.3, Math.abs(step)) * (dark ? 1 : 0.8));
  // Every shade of one color carries the same ink: a shade that would not read is moved away from it.
  const ink = inkFor(base, surface, dark);
  for (let i = 0; i < 40 && contrast(fill, ink) < 4.5; i++) fill = mix(fill, ink === '#ffffff' ? '#000000' : '#ffffff', 0.06);
  return fill;
}

const settle = (base: string, surface: string, dark: boolean): string => mix(base, surface, dark ? 0.26 : 0.18);

/** WCAG contrast ratio between two colors. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The one ink for everything painted in a base color. Labels of one package
 * are all black or all white: they never flip from box to box.
 */
export const inkFor = (base: string, surface: string, dark: boolean): string => inkOn(settle(base, surface, dark));

/** Fill of a box that contains other boxes: the surface, tinted with the owner's color. */
export const groupFill = (base: string, surface: string, dark: boolean, depth: number): string =>
  mix(surface, base, (dark ? 0.2 : 0.14) + depth * 0.05);

// ---------- what changed ----------

/** Change of a package since the previous build in `metric`, or undefined when it did not move. */
export function changeOf(diff: BuildDiff | undefined, name: string | undefined, metric: Metric): number | undefined {
  if (!diff || !name) return undefined;
  for (const c of [...diff.added, ...diff.removed, ...diff.changed]) {
    if (c.name === name) return c.after[metric] - c.before[metric];
  }
  return undefined;
}

/** The name a node has in a build diff: packages, your code and bundler glue are compared; folders and files are not. */
export function diffName(n: XNode): string | undefined {
  if (n.kind === 'package') return n.pkg;
  if (n.kind === 'app') return APP;
  if (n.kind === 'other' && n.name === UNKNOWN) return UNKNOWN;
  return undefined;
}

// ---------- list view ----------

export interface Row { node: XNode; size: number; change?: number }
export const MAX_ROWS = 400;

export function listRows(focus: XNode, o: { metric: Metric; sort: Sort; query: string; diff?: BuildDiff; grouping: Grouping }): Row[] {
  const rows: Row[] = (focus.children ?? [])
    .filter((c) => c.size[o.metric] > 0 && subtreeMatches(c, o.query))
    .map((node) => ({
      node,
      size: node.size[o.metric],
      change: o.grouping === 'byPackage' && focus.kind === 'root' ? changeOf(o.diff, diffName(node), o.metric) : undefined,
    }));
  const dir = o.sort.desc ? -1 : 1;
  rows.sort((a, b) => {
    const d = o.sort.key === 'name' ? nameOf(a.node).localeCompare(nameOf(b.node))
      : o.sort.key === 'change' ? Math.abs(a.change ?? 0) - Math.abs(b.change ?? 0)
        : a.size - b.size;
    return d * dir || b.size - a.size;
  });
  return rows;
}

export interface ViewContext {
  data: ExplorerData;
  metric: Metric;
  grouping: Grouping;
  /** Fill color of a node, as drawn in the charts. */
  color: (n: XNode) => string;
}

/** The one mark for code shipped more than once: same words in the table, the panel and the legend. */
export const dupBadge = (n: XNode): string => (n.dup ? ' <span class="badge warn" title="Shipped more than once">more than once</span>' : '');

export function listHtml(rows: Row[], sort: Sort, selected: XNode | undefined, ctx: ViewContext): string {
  if (!rows.length) return '<p class="hint pad">Nothing here matches.</p>';
  const total = ctx.data.total[ctx.metric];
  const withChange = rows.some((r) => r.change !== undefined);
  const th = (key: Sort['key'], label: string, cls = '') =>
    `<th scope="col" class="${cls}" aria-sort="${sort.key === key ? (sort.desc ? 'descending' : 'ascending') : 'none'}"><button data-sort="${key}">${label}${sort.key === key ? `<span class="arrow" aria-hidden="true">${sort.desc ? '↓' : '↑'}</span>` : ''}</button></th>`;
  const shown = rows.slice(0, MAX_ROWS);
  const body = shown.map((r) => {
    const n = r.node;
    const delta = r.change === undefined ? '' : `<span class="delta ${r.change > 0 ? 'up' : 'down'}">${signed(r.change)}</span>`;
    return `<tr tabindex="0" data-select="${esc(n.id)}" class="${n === selected ? 'sel' : ''}${n.children?.length ? ' into' : ''}">
      <td class="name" title="${esc(n.file ?? n.name)}"><i class="sw" data-c="${esc(ctx.color(n))}"></i><span>${esc(nameOf(n))}</span>${dupBadge(n)}</td>
      <td class="num">${fmt(r.size)}</td>
      <td class="part"><div><span class="bar"><i data-w="${(total ? Math.min(100, (r.size / total) * 100) : 0).toFixed(1)}"></i></span><span class="num">${pct(r.size, total)}</span></div></td>
      ${withChange ? `<td class="num">${delta}</td>` : ''}</tr>`;
  }).join('');
  return `<table class="rows">
    <thead><tr>${th('name', 'Name')}${th('size', METRIC_LABEL[ctx.metric], 'num')}<th scope="col">Share of build</th>${withChange ? th('change', 'Since last build', 'num') : ''}</tr></thead>
    <tbody>${body}</tbody></table>${rows.length > shown.length ? `<p class="hint pad">and ${rows.length - shown.length} smaller ones: search to find them</p>` : ''}`;
}

// ---------- page ----------

/** The static frame. Dynamic parts are filled by the functions below. */
export function shellHtml(): string {
  return `
  <header class="top">
    <div class="brand">
      <svg viewBox="0 0 24 24" class="logo" aria-hidden="true"><rect x="3" y="6" width="9" height="3" rx="1.5"/><rect x="3" y="11" width="13" height="3" rx="1.5"/><rect x="3" y="16" width="18" height="3" rx="1.5"/></svg>
      <div>
        <div class="title" id="title">Build Explorer</div>
        <div class="sub" id="sub"></div>
      </div>
    </div>
    <div class="total"><span id="total">–</span><span class="unit" id="unit"></span></div>
    <div class="controls">
      <div class="seg chart-switch" id="chart" role="tablist" aria-label="View"></div>
      <label class="search"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/></svg><input id="q" type="search" placeholder="Find a package or file" aria-label="Find a package or file" spellcheck="false"/></label>
      <div class="menu-wrap">
        <button class="icon" id="more" aria-haspopup="menu" aria-expanded="false" aria-controls="menu" title="More options"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.1"/><circle cx="8" cy="8" r="1.1"/><circle cx="12.5" cy="8" r="1.1"/></svg></button>
        <div class="menu" id="menu" role="menu" hidden></div>
      </div>
    </div>
  </header>
  <section class="insights" id="insights" aria-label="Summary"></section>
  <nav class="crumbs" id="crumbs" aria-label="Where you are"></nav>
  <main>
    <div class="map" id="map">
      <canvas id="canvas" tabindex="0" role="img"></canvas>
      <div class="listview" id="list" hidden></div>
      <div class="tip" id="tip" role="tooltip"></div>
    </div>
    <aside class="side" id="side" aria-live="polite"></aside>
  </main>
  <div class="empty" id="empty" hidden></div>`;
}

export function chartSwitchHtml(chart: Chart): string {
  return CHARTS.map((k) =>
    `<button data-chart="${k}" role="tab" aria-selected="${k === chart}" class="${k === chart ? 'on' : ''}" title="${CHART_LABEL[k][1]}">${CHART_ICON[k]}<span>${CHART_LABEL[k][0]}</span></button>`).join('');
}

/** The overflow menu: settings you change once, and actions you need now and then. */
export function menuHtml(metric: Metric, grouping: Grouping): string {
  const radio = (attr: string, value: string, label: string, on: boolean) =>
    `<button role="menuitemradio" aria-checked="${on}" data-${attr}="${value}"><span class="check" aria-hidden="true">${on ? '✓' : ''}</span>${label}</button>`;
  const item = (act: string, label: string) => `<button role="menuitem" data-act="${act}"><span class="check" aria-hidden="true"></span>${label}</button>`;
  return `<div class="group" role="group" aria-label="Size shown"><div class="head">Size shown</div>
      ${radio('metric', 'gzip', 'gzip', metric === 'gzip')}${radio('metric', 'brotli', 'brotli', metric === 'brotli')}${radio('metric', 'minified', 'minified, not compressed', metric === 'minified')}</div>
    <div class="group" role="group" aria-label="Group by"><div class="head">Group by</div>
      ${radio('view', 'byPackage', 'Packages', grouping === 'byPackage')}${radio('view', 'byChunk', 'Emitted files', grouping === 'byChunk')}</div>
    <div class="group">${item('copy', 'Copy report as Markdown')}${item('budget', 'Set size budget…')}${item('rescan', 'Read the build again')}</div>`;
}

export interface ProjectRef { root: string; name: string }

/** Title: a project picker when the workspace has several builds, plain text otherwise. */
export function titleHtml(data: ExplorerData, projects: ProjectRef[] | undefined): string {
  if (!projects || projects.length < 2) return 'Build Explorer';
  return `<select id="project" aria-label="Project">${projects.map((p) =>
    `<option value="${esc(p.root)}"${p.root === data.root ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>`;
}

export function subText(data: ExplorerData, now: number): string {
  return `${data.files} emitted file${data.files === 1 ? '' : 's'} · built ${formatAge(now - data.builtAt)}`;
}

export function insightsHtml(insights: Insight[]): string {
  // A card that leads somewhere is a button; one that only states a number is not.
  return insights.map((i, k) => {
    const tag = i.target ? 'button' : 'div';
    return `
    <${tag} class="card ${i.tone}"${i.target ? ` data-insight="${k}"` : ''}>
      <span class="label">${esc(i.title)}</span>
      <span class="value">${esc(i.value)}</span>
      <span class="detail">${esc(i.detail)}</span>
    </${tag}>`;
  }).join('');
}

export function crumbsHtml(path: XNode[], grouping: Grouping, chart: Chart): string {
  const hint = path.length > 1 ? 'Esc goes up' : chart === 'list' ? 'Pick a row to look inside' : chart === 'rings' ? 'Click a slice to look inside' : 'Click a box to look inside';
  return path.map((n, i) =>
    `${i ? '<span class="sep" aria-hidden="true">›</span>' : ''}<button data-crumb="${esc(n.id)}"${i === path.length - 1 ? ' class="on" aria-current="location"' : ''}>${esc(n.kind === 'root' ? rootName(grouping) : nameOf(n))}</button>`).join('')
    + `<span class="hint">${hint}</span>`;
}

export function tipHtml(n: XNode, parent: XNode | undefined, ctx: ViewContext, action: string): string {
  const w = n.size[ctx.metric];
  return `
    <div class="t-name">${esc(nameOf(n))}</div>
    <div class="t-size"><b>${fmt(w)}</b> ${METRIC_LABEL[ctx.metric]} · ${pct(w, ctx.data.total[ctx.metric])} of the build${parent && parent.kind !== 'root' ? ` · ${pct(w, parent.size[ctx.metric])} of ${esc(nameOf(parent))}` : ''}</div>
    ${n.pkg && n.pkg !== APP && n.kind !== 'package' ? `<div class="t-sub">${esc(n.pkg)}</div>` : ''}
    ${n.dup ? '<div class="t-warn">Shipped more than once</div>' : ''}
    ${action ? `<div class="t-sub">${esc(action)}</div>` : ''}`;
}

export function packageOf(data: ExplorerData, n: XNode): PackageSummary | undefined {
  if (!n.pkg || n.pkg === APP) return undefined;
  return data.packages.find((p) => p.name === n.pkg);
}

export interface SideContext extends ViewContext {
  importers: Map<string, Importer[] | 'loading'>;
  /** False in the List view: the table already shows the parts, so the panel does not repeat them. */
  legend?: boolean;
}

/** Side panel for a node. `ask` names the package whose importers still have to be requested. */
export function sideHtml(n: XNode, ctx: SideContext): { html: string; ask?: string } {
  const { data, metric } = ctx;
  const total = data.total[metric];
  const pkg = n.kind === 'package' || n.kind === 'copy' ? packageOf(data, n) : undefined;
  const others = METRICS.filter((m) => m !== metric).map((m) => `<span class="chip">${fmt(n.size[m])} <em>${METRIC_LABEL[m]}</em></span>`).join('');
  const share = total ? Math.min(100, (n.size[metric] / total) * 100) : 0;
  const change = changeOf(data.diff, diffName(n), metric);
  let ask: string | undefined;

  // At the top the header already says what this is and how big: the panel only adds the other measures.
  const top = n.kind === 'root';
  let html = `${top ? '' : `
    <div class="kind">${esc(kindLabel(n, ctx.grouping))}${dupBadge(n)}</div>`}
    <h2 title="${esc(n.name)}">${top ? '' : `<i class="sw" data-c="${esc(ctx.color(n))}"></i>`}${esc(titleOf(n, ctx.grouping))}${pkg?.version ? ` <span class="ver">${esc(pkg.version)}</span>` : ''}</h2>
    ${top ? '' : `<div class="big">${fmt(n.size[metric])}<span>${METRIC_LABEL[metric]}</span></div>`}
    <div class="chips">${others}${change === undefined ? '' : `<span class="chip delta ${change > 0 ? 'up' : 'down'}">${signed(change)} <em>since last build</em></span>`}</div>
    ${n.kind === 'root' ? '' : `<div class="share"><div class="bar"><i data-w="${share.toFixed(1)}"></i></div><span>${pct(n.size[metric], total)} of the build</span></div>`}`;

  if (n.file) html += `<button class="primary" data-open="${esc(n.file)}">Open file</button>`;

  if (pkg) {
    if (pkg.copies && pkg.copies.length > 1) {
      html += `<h3>Installed ${pkg.copies.length} times</h3><ul class="list">${pkg.copies.map((c) =>
        `<li><span class="name" title="${esc(c.dir)}">${c.version ? `v${esc(c.version)}` : 'unknown version'} <em>${esc(c.dir)}</em></span><span class="num">${fmt(c.size[metric])}</span></li>`).join('')}</ul>`;
    }
    if (pkg.chunks.length) {
      html += `<h3>In ${pkg.chunks.length} emitted file${pkg.chunks.length > 1 ? 's' : ''}</h3><ul class="list">${pkg.chunks.map((c) => {
        const chunk = data.byChunk.children?.find((k) => k.name === c);
        return `<li title="${esc(c)}"><span class="name">${esc(chunk ? nameOf(chunk) : c)}</span></li>`;
      }).join('')}</ul>`;
    }
    const imp = ctx.importers.get(pkg.name);
    html += '<h3>Imported by</h3>';
    if (imp === undefined || imp === 'loading') {
      html += '<p class="hint">Looking through your source…</p>';
      if (imp === undefined) ask = pkg.name;
    } else if (!imp.length) {
      html += `<p class="hint">No direct import in your source${pkg.requiredBy.length ? '' : ': it comes in through another package'}.</p>`;
    } else {
      html += `<ul class="list links">${imp.slice(0, 30).map((i) =>
        `<li><button data-open="${esc(i.file)}" data-line="${Number(i.line) || 0}"><span class="name">${esc(i.rel)}:${(Number(i.line) || 0) + 1}</span></button></li>`).join('')}</ul>`;
      if (imp.length > 30) html += `<p class="hint">and ${imp.length - 30} more</p>`;
    }
    // Why it is here, beyond your own imports: the packages in the build that pull it in. Click to follow the chain.
    const link = (name: string, size?: Sizes3) =>
      `<li><button data-select="p/${esc(name)}"><span class="name">${esc(name)}</span><span class="num">${size ? fmt(size[metric]) : ''}</span></button></li>`;
    if (pkg.requiredBy.length) {
      html += `<h3>Pulled in by</h3><ul class="list links">${pkg.requiredBy.map((r) => link(r, data.packages.find((x) => x.name === r)?.size)).join('')}</ul>`;
    }
    const pulls = data.packages.filter((p) => p.requiredBy.includes(pkg.name));
    if (pulls.length) html += `<h3>Brings in</h3><ul class="list links">${pulls.map((p) => link(p.name, p.size)).join('')}</ul>`;
  }

  const kids = ctx.legend === false ? [] : (n.children ?? []).filter((c) => c.size[metric] > 0).slice(0, 10);
  if (kids.length) {
    // The swatches make this list the legend of the chart.
    html += `<h3>${n.kind === 'root' ? 'Biggest' : 'Made of'}</h3><ul class="list bars">${kids.map((c) =>
      `<li><button data-select="${esc(c.id)}"><span class="name"><i class="sw" data-c="${esc(ctx.color(c))}"></i>${esc(nameOf(c))}${dupBadge(c)}</span><span class="num">${fmt(c.size[metric])}</span></button></li>`).join('')}</ul>`;
  }
  return { html, ask };
}

export function emptyHtml(): string {
  return `<div><h2>No build to explore yet</h2>
    <p>Build your app with source maps and every byte of it shows up here.</p>
    <ul class="how">
      <li>Vite <code>build: { sourcemap: true }</code></li>
      <li>webpack <code>devtool: 'source-map'</code></li>
      <li>Next.js <code>productionBrowserSourceMaps: true</code></li>
      <li>esbuild, Rollup <code>sourcemap: true</code></li>
    </ul>
    <button class="primary" data-act="rescan">Read the build again</button></div>`;
}

/** One line for assistive technology describing what the chart shows. */
export function chartSummary(focus: XNode, ctx: ViewContext): string {
  const kids = (focus.children ?? []).filter((c) => c.size[ctx.metric] > 0);
  const top = kids.slice(0, 3).map((c) => `${nameOf(c)} ${fmt(c.size[ctx.metric])}`).join(', ');
  return `${focus.kind === 'root' ? rootName(ctx.grouping) : nameOf(focus)}: ${fmt(focus.size[ctx.metric])} ${METRIC_LABEL[ctx.metric]} in ${kids.length} part${kids.length === 1 ? '' : 's'}${top ? `. Biggest: ${top}` : ''}. Arrow keys move, Enter looks inside, Escape goes up. The List view shows the same as a table.`;
}
