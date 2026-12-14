import { describe, expect, it } from 'vitest';
import { Window } from 'happy-dom';
import { APP as CORE_APP, UNKNOWN as CORE_UNKNOWN } from '../src/core/buildReport';
import { summarize } from '../src/core/diff';
import { buildExplorer, type ExplorerData, type XNode } from '../src/core/explorer';
import {
  APP, UNKNOWN, PALETTE, NEUTRAL, GLUE, assignSlots, changeOf, chartSummary, chartSwitchHtml, colorOf, crumbsHtml, diffName, emptyHtml, esc, groupFill, inkOn,
  inkFor, insightsHtml, kindLabel, leafFill, listHtml, listRows, luminance, matches, menuHtml, mix, nameOf, packageOf, parseColor, rootName, shellHtml, sideHtml,
  subText, subtreeMatches, tipHtml, titleHtml, titleOf, type SideContext,
} from '../src/webview/model';
import { demoBuild } from './fixtures';

const HOSTILE = `"><img src=x onerror=alert(1)>'\`<script>`;
const size = (n: number) => ({ minified: n * 3, gzip: n, brotli: n });
const node = (over: Partial<XNode>): XNode => ({ id: 'x', name: 'x', kind: 'module', size: size(100), ...over });

const ALLOWED_TAGS = new Set(['div', 'span', 'button', 'i', 'em', 'b', 'p', 'h1', 'h2', 'h3', 'ul', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'select', 'option', 'input', 'canvas', 'header', 'main', 'aside', 'section', 'nav', 'code', 'svg', 'path', 'circle', 'rect', 'label']);

/**
 * Parses the markup like a browser and checks what came out: only the tags we
 * write, no inline style or handler (the CSP would block them), no URL-bearing
 * attribute. A name from disk can only ever be text or an attribute value.
 */
function expectSafe(html: string): void {
  const doc = new Window().document;
  doc.body.innerHTML = html;
  for (const el of Array.from(doc.body.querySelectorAll('*'))) {
    expect(ALLOWED_TAGS.has(el.tagName.toLowerCase()), `unexpected <${el.tagName.toLowerCase()}>`).toBe(true);
    for (const attr of Array.from(el.attributes)) {
      expect(/^(on|style$|href$|src$|srcdoc$|action$|formaction$)/i.test(attr.name), `<${el.tagName.toLowerCase()} ${attr.name}>`).toBe(false);
    }
  }
}

async function demo(): Promise<{ data: ExplorerData; ctx: SideContext }> {
  const { report } = await demoBuild();
  const previous = summarize(report);
  delete previous.packages.blob;
  previous.builtAt = report.builtAt - 1000;
  const data = buildExplorer(report, { name: 'demo-app', previous, budget: { total: 100, metric: 'gzip' }, versionOf: () => '1.2.3' });
  const ctx: SideContext = { data, metric: 'gzip', grouping: 'byPackage', color: () => '#338ced', importers: new Map() };
  return { data, ctx };
}

describe('names', () => {
  it('uses the same pseudo-package names as the core', () => {
    expect(APP).toBe(CORE_APP);
    expect(UNKNOWN).toBe(CORE_UNKNOWN);
  });
  it('gives every node a plain name', () => {
    expect(nameOf(node({ name: APP, kind: 'app' }))).toBe('Your code');
    expect(nameOf(node({ name: UNKNOWN, kind: 'other' }))).toBe('Bundler glue');
    expect(nameOf(node({ name: 'dist/assets/index-abc.js', kind: 'chunk' }))).toBe('index-abc.js');
    expect(nameOf(node({ name: 'dist/a.js', kind: 'chunk', loading: 'initial' }))).toBe('a.js · first load');
    expect(nameOf(node({ name: 'dist/a.js', kind: 'chunk', loading: 'lazy' }))).toBe('a.js · on demand');
    expect(nameOf(node({ name: 'lodash', kind: 'package' }))).toBe('lodash');
    expect(rootName('byPackage')).not.toBe(rootName('byChunk'));
    for (const kind of ['root', 'app', 'package', 'copy', 'chunk', 'dir', 'module', 'other'] as const) {
      expect(kindLabel(node({ kind, pkg: 'p' }), 'byPackage')).toBeTruthy();
      expect(titleOf(node({ kind, name: 'n' }), 'byChunk')).toBeTruthy();
    }
    // How a file loads is said once, in its name.
    expect(kindLabel(node({ kind: 'chunk', loading: 'lazy' }), 'byChunk')).toBe('Emitted file');
    expect(nameOf(node({ name: 'dist/a.js', kind: 'chunk', loading: 'lazy' }))).toBe('a.js · on demand');
  });
  it('searches names, packages and whole subtrees', () => {
    const tree = node({ name: 'lib', kind: 'dir', children: [node({ name: 'Deep.js', pkg: 'axios' })] });
    expect(matches(tree, '')).toBe(true);
    expect(matches(tree, 'LIB')).toBe(true);
    expect(matches(tree, 'deep')).toBe(false);
    expect(subtreeMatches(tree, 'deep')).toBe(true);
    expect(subtreeMatches(tree, 'AXIOS')).toBe(true);
    expect(subtreeMatches(tree, 'nope')).toBe(false);
  });
});

describe('colors', () => {
  it('has a full palette for each theme and keeps status colors out of it', () => {
    expect(PALETTE.dark).toHaveLength(7);
    expect(PALETTE.light).toHaveLength(7);
    for (const c of [...PALETTE.dark, ...PALETTE.light, NEUTRAL.dark, NEUTRAL.light, GLUE.dark, GLUE.light]) expect(parseColor(c), c).toBeDefined();
    expect(new Set(PALETTE.dark).size).toBe(7);
  });
  it('gives the biggest packages their own color and keeps it across builds', () => {
    const first = assignSlots(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    expect(first).toEqual({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 });
    // `c` grew past `a`: nobody is repainted.
    expect(assignSlots(['c', 'a', 'b', 'd', 'e', 'f'], first)).toEqual(first);
    // `a` left the build, `z` arrived: `z` takes the free slot, the others stay.
    expect(assignSlots(['b', 'c', 'd', 'e', 'f', 'z'], first)).toEqual({ b: 2, c: 3, d: 4, e: 5, f: 6, z: 1 });
    // A saved state is untrusted too: bad slots are dropped.
    expect(assignSlots(['a', 'b'], { a: 99, b: 1.5 })).toEqual({ a: 1, b: 2 });
    expect(assignSlots(['a', 'b'], { a: 3, b: 3 })).toEqual({ a: 3, b: 1 });
  });
  it('paints by entity: your code, glue, top packages, then neutral', () => {
    const slots = { lodash: 2 };
    expect(colorOf({ kind: 'module', pkg: APP }, slots, true)).toBe(PALETTE.dark[0]);
    expect(colorOf({ kind: 'module', pkg: APP }, slots, false)).toBe(PALETTE.light[0]);
    expect(colorOf({ kind: 'other', pkg: UNKNOWN }, slots, true)).toBe(GLUE.dark);
    expect(colorOf({ kind: 'dir', pkg: 'lodash' }, slots, true)).toBe(PALETTE.dark[2]);
    expect(colorOf({ kind: 'package', pkg: 'tiny' }, slots, false)).toBe(NEUTRAL.light);
    expect(colorOf({ kind: 'chunk' }, slots, true)).toBe(NEUTRAL.dark);
  });
  it('parses the colors VS Code hands out, and nothing else', () => {
    expect(parseColor('#fff')).toEqual([255, 255, 255]);
    expect(parseColor('#1e1e1e')).toEqual([30, 30, 30]);
    expect(parseColor('#1e1e1e80')).toEqual([30, 30, 30]);
    expect(parseColor('rgb(1, 2, 3)')).toEqual([1, 2, 3]);
    expect(parseColor('rgba(10,20,30,0.5)')).toEqual([10, 20, 30]);
    for (const bad of ['', 'red', '#12', '#gggggg', 'url(x)', 'rgb(1,2)', 'expression(alert(1))', '#fff; background: url(x)']) expect(parseColor(bad), bad).toBeUndefined();
  });
  it('mixes and picks a readable ink', () => {
    expect(mix('#000000', '#ffffff', 0)).toBe('#000000');
    expect(mix('#000000', '#ffffff', 1)).toBe('#ffffff');
    expect(mix('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mix('nope', '#ffffff', 0.5)).toBe('#c0c0c0'); // unknown colors fall back to gray
    expect(luminance('#ffffff')).toBeCloseTo(1, 5);
    expect(luminance('#000000')).toBe(0);
    expect(inkOn('#ffffff')).toBe('#000000');
    expect(inkOn('#101010')).toBe('#ffffff');
    // Every fill the charts can draw gets an ink with at least 4.5:1 contrast,
    // and all the shades of one color share that ink: labels never flip from box to box.
    const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    for (const dark of [true, false]) {
      const surface = dark ? '#1e1e1e' : '#ffffff';
      for (const base of [...(dark ? PALETTE.dark : PALETTE.light), dark ? NEUTRAL.dark : NEUTRAL.light, dark ? GLUE.dark : GLUE.light]) {
        for (let depth = 0; depth < 4; depth++) {
          for (let variant = 0; variant < 4; variant++) {
            const fill = leafFill(base, surface, dark, variant, depth);
            expect(contrast(fill, inkFor(base, surface, dark)), `${fill} on ${dark ? 'dark' : 'light'}`).toBeGreaterThanOrEqual(4.5);
          }
          const group = groupFill(base, surface, dark, depth); // group headers use the theme's own text color
          expect(contrast(group, dark ? '#cccccc' : '#333333'), group).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
    // ...and so does any other color a theme could produce.
    for (let v = 0; v < 256; v++) {
      const gray = `#${v.toString(16).padStart(2, '0').repeat(3)}`;
      expect(contrast(gray, inkOn(gray)), gray).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('list view', () => {
  it('sorts by size, name and change, and filters by search', async () => {
    const { data } = await demo();
    const opt = { metric: 'gzip' as const, query: '', diff: data.diff, grouping: 'byPackage' as const };
    const bySize = listRows(data.byPackage, { ...opt, sort: { key: 'size', desc: true } });
    expect(bySize.map((r) => r.size)).toEqual([...bySize.map((r) => r.size)].sort((a, b) => b - a));
    const byName = listRows(data.byPackage, { ...opt, sort: { key: 'name', desc: false } }).map((r) => nameOf(r.node));
    expect(byName).toEqual([...byName].sort((a, b) => a.localeCompare(b)));
    const byChange = listRows(data.byPackage, { ...opt, sort: { key: 'change', desc: true } });
    expect(byChange[0].node.name).toBe('blob');
    expect(byChange[0].change).toBeGreaterThan(0);
    expect(listRows(data.byPackage, { ...opt, sort: { key: 'size', desc: true }, query: 'shaky' }).map((r) => r.node.name)).toEqual(['shaky']);
    // Changes are known per package only.
    expect(listRows(data.byChunk, { ...opt, grouping: 'byChunk', sort: { key: 'size', desc: true } }).every((r) => r.change === undefined)).toBe(true);
    expect(changeOf(undefined, 'blob', 'gzip')).toBeUndefined();
    expect(changeOf(data.diff, undefined, 'gzip')).toBeUndefined();
    expect(diffName(node({ kind: 'module', pkg: 'blob' }))).toBeUndefined();
    expect(diffName(node({ kind: 'package', name: 'blob', pkg: 'blob' }))).toBe('blob');
  });
  it('renders a real table, with sort state, and no column for changes when there are none', async () => {
    const { data, ctx } = await demo();
    const sort = { key: 'size' as const, desc: true };
    const rows = listRows(data.byPackage, { metric: 'gzip', sort, query: '', diff: data.diff, grouping: 'byPackage' });
    const html = listHtml(rows, sort, rows[0].node, ctx);
    expect(html).toContain('<table class="rows">');
    expect(html).toMatch(/<th scope="col" class="num" aria-sort="descending"><button data-sort="size">/);
    expect(html).toContain('Since last build');
    expect(html).toContain('class="sel');
    expect(html.match(/<tr tabindex="0"/g)).toHaveLength(rows.length);
    expectSafe(html);
    const plain = listHtml(rows.map((r) => ({ ...r, change: undefined })), sort, undefined, ctx);
    expect(plain).not.toContain('Since last build');
    expect(listHtml([], sort, undefined, ctx)).toContain('Nothing here matches');
    const many = Array.from({ length: 450 }, (_, i) => ({ node: node({ id: `n${i}`, name: `n${i}` }), size: 1 }));
    expect(listHtml(many, sort, undefined, ctx)).toContain('and 50 smaller ones');
  });
});

describe('page markup', () => {
  it('never lets a name from disk become markup', async () => {
    const { data, ctx } = await demo();
    const evil = node({ id: HOSTILE, name: HOSTILE, kind: 'package', pkg: HOSTILE, file: HOSTILE, dup: true, children: [node({ id: HOSTILE + '2', name: HOSTILE, pkg: HOSTILE, dup: true })] });
    const evilData: ExplorerData = {
      ...data, name: HOSTILE, root: HOSTILE,
      packages: [{ name: HOSTILE, size: size(5), chunks: [HOSTILE], version: HOSTILE, requiredBy: [HOSTILE], copies: [{ dir: HOSTILE, version: HOSTILE, size: size(1) }, { dir: HOSTILE, size: size(1) }] }],
      insights: { ...data.insights, gzip: [{ id: 'dup', tone: 'warn', title: HOSTILE, value: HOSTILE, detail: HOSTILE, target: HOSTILE }] },
    };
    const evilCtx: SideContext = { ...ctx, data: evilData, color: () => HOSTILE, importers: new Map([[HOSTILE, [{ rel: HOSTILE, file: HOSTILE, line: 3 }]]]) };
    const all = [
      sideHtml(evil, evilCtx).html,
      listHtml([{ node: evil, size: 5, change: 2 }], { key: 'size', desc: true }, evil, evilCtx),
      tipHtml(evil.children![0], evil, evilCtx, HOSTILE),
      crumbsHtml([evilData.byPackage, evil], 'byPackage', 'map'),
      insightsHtml(evilData.insights.gzip),
      titleHtml(evilData, [{ root: HOSTILE, name: HOSTILE }, { root: 'b', name: 'b' }]),
      esc(chartSummary(evil, evilCtx)),
    ];
    for (const html of all) {
      expectSafe(html);
      expect(html).toContain(esc(HOSTILE));
      expect(html).not.toContain(HOSTILE);
    }
    // The check itself notices markup that got through.
    expect(() => expectSafe(`<p>${HOSTILE}</p>`)).toThrow();
    expect(() => expectSafe('<i style="color:red"></i>')).toThrow();
    expect(() => expectSafe('<button onclick="x()"></button>')).toThrow();
    expect(esc(undefined)).toBe('');
    expect(esc(`a&b<c>"d'e\`f`)).toBe('a&#38;b&#60;c&#62;&#34;d&#39;e&#96;f');
  });
  it('has no inline style or handler in any static piece', () => {
    for (const html of [shellHtml(), emptyHtml(), menuHtml('gzip', 'byPackage'), chartSwitchHtml('map')]) expectSafe(html);
  });
  it('builds the shell with one control per job, all labelled', () => {
    const html = shellHtml();
    for (const id of ['canvas', 'map', 'list', 'tip', 'menu', 'more', 'q', 'empty', 'side', 'crumbs', 'insights']) expect(html, id).toContain(`id="${id}"`);
    expect(html).toMatch(/<canvas[^>]*tabindex="0"/);
    expect(html).toMatch(/id="more"[^>]*aria-haspopup="menu"/);
    expect(html).toMatch(/id="q"[^>]*aria-label=/);
    const sw = chartSwitchHtml('rings');
    expect(sw.match(/data-chart="/g)).toHaveLength(3);
    expect(sw).toMatch(/data-chart="rings"[^>]*aria-selected="true"/);
    expect(sw.match(/aria-selected="true"/g)).toHaveLength(1);
    const menu = menuHtml('brotli', 'byChunk');
    expect(menu).toContain('aria-checked="true" data-metric="brotli"');
    expect(menu).toContain('aria-checked="true" data-view="byChunk"');
    expect(menu.match(/aria-checked="true"/g)).toHaveLength(2);
    for (const act of ['copy', 'budget', 'rescan']) expect(menu).toContain(`data-act="${act}"`);
    expect(menu).not.toMatch(/recommend|instead|lighter/i);
  });
  it('shows a project picker only when there is more than one project', async () => {
    const { data } = await demo();
    expect(titleHtml(data, undefined)).toBe('Build Explorer');
    expect(titleHtml(data, [{ root: data.root, name: 'only' }])).toBe('Build Explorer');
    const picker = titleHtml(data, [{ root: data.root, name: 'web' }, { root: '/other', name: 'admin' }]);
    expect(picker).toMatch(/<select id="project" aria-label="Project">/);
    expect(picker).toMatch(/<option value="[^"]*" selected>web<\/option>/);
    expect(picker.match(/ selected/g)).toHaveLength(1);
    expect(subText({ ...data, files: 1 }, data.builtAt + 5000)).toMatch(/^1 emitted file · built /);
    expect(subText({ ...data, files: 3 }, data.builtAt + 5000)).toMatch(/^3 emitted files · built /);
  });
  it('makes cards clickable only when they lead somewhere', async () => {
    const { data } = await demo();
    const html = insightsHtml(data.insights.gzip);
    expect(html.match(/class="card/g)).toHaveLength(data.insights.gzip.length);
    // A card that only states a number is not a control: no button, nothing to tab to.
    expect(html.match(/<button/g)?.length ?? 0).toBe(data.insights.gzip.filter((i) => i.target).length);
    expect(html.match(/<div class="card/g)?.length ?? 0).toBe(data.insights.gzip.filter((i) => !i.target).length);
    expect(html).not.toContain('disabled');
    expect(data.insights.gzip.find((i) => i.id === 'deps')!.target).toBeUndefined();
  });
  it('writes crumbs with the right hint for each chart', async () => {
    const { data } = await demo();
    const pkg = data.byPackage.children![0];
    expect(crumbsHtml([data.byPackage], 'byPackage', 'map')).toContain('Click a box');
    expect(crumbsHtml([data.byPackage], 'byPackage', 'rings')).toContain('Click a slice');
    expect(crumbsHtml([data.byPackage], 'byPackage', 'list')).toContain('Pick a row');
    const deep = crumbsHtml([data.byPackage, pkg], 'byPackage', 'map');
    expect(deep).toContain('Esc goes up');
    expect(deep.match(/aria-current="location"/g)).toHaveLength(1);
  });
});

describe('side panel', () => {
  it('describes the whole build with a legend of the biggest parts', async () => {
    const { data, ctx } = await demo();
    const { html, ask } = sideHtml(data.byPackage, ctx);
    expect(ask).toBeUndefined();
    expect(html).toContain('<h3>Biggest</h3>');
    // One number per row: no bar behind it repeating the size as a length.
    expect(html).not.toContain('class="fill"');
    // The header already names the build and its size: the panel does not say them again.
    expect(html).not.toContain('class="big"');
    expect(html).not.toContain('class="kind"');
    expect(html).toContain('data-c="#338ced"');
    expect(html).not.toContain('of the build</span>'); // the root is the build
    // The List view is already that list: the panel does not say it twice.
    expect(sideHtml(data.byPackage, { ...ctx, legend: false }).html).not.toContain('Biggest');
  });
  it('explains why a package is in the build, and asks for its importers once', async () => {
    const { data, ctx } = await demo();
    const blob = data.byPackage.children!.find((c) => c.name === 'blob')!;
    const first = sideHtml(blob, ctx);
    expect(first.ask).toBe('blob');
    expect(first.html).toContain('Looking through your source');
    expect(first.html).toContain('<span class="ver">1.2.3</span>');
    expect(first.html).toMatch(/In 1 emitted file</);
    expect(first.html).toContain('since last build');
    ctx.importers.set('blob', 'loading');
    expect(sideHtml(blob, ctx).ask).toBeUndefined();
    ctx.importers.set('blob', []);
    expect(sideHtml(blob, ctx).html).toContain('No direct import in your source: it comes in through another package.');
    ctx.importers.set('blob', Array.from({ length: 32 }, (_, i) => ({ rel: `src/f${i}.js`, file: `/p/src/f${i}.js`, line: i })));
    const listed = sideHtml(blob, ctx).html;
    expect(listed.match(/data-open=/g)).toHaveLength(30);
    expect(listed).toContain('and 2 more');
    expect(listed).toContain('data-line="4"');
    expect(listed).toContain(':5</span>');
    expect(packageOf(data, blob)!.name).toBe('blob');
    expect(packageOf(data, node({ pkg: APP }))).toBeUndefined();
    expect(packageOf(data, node({}))).toBeUndefined();
  });
  it('follows package chains both ways and lists installed copies', async () => {
    const { data, ctx } = await demo();
    const packages = [
      { name: 'a', size: size(10), chunks: ['dist/x.js', 'dist/y.js'], requiredBy: ['b'], copies: [{ dir: 'node_modules/a', version: '1.0.0', size: size(6) }, { dir: 'node_modules/b/node_modules/a', size: size(4) }] },
      { name: 'b', size: size(20), chunks: [], requiredBy: [] },
    ];
    const c2: SideContext = { ...ctx, data: { ...data, packages }, importers: new Map([['a', []], ['b', []]]) };
    const a = sideHtml(node({ id: 'p/a', name: 'a', kind: 'package', pkg: 'a', dup: true }), c2).html;
    expect(a).toContain('Installed 2 times');
    expect(a).toContain('unknown version');
    expect(a).toContain('In 2 emitted files');
    expect(a).toContain('<h3>Pulled in by</h3>');
    expect(a).toContain('data-select="p/b"');
    expect(a).toContain('No direct import in your source.');
    expect(a).toContain('>more than once</span>');
    expect(a).not.toContain('twice');
    const b = sideHtml(node({ id: 'p/b', name: 'b', kind: 'package', pkg: 'b' }), c2).html;
    expect(b).toContain('<h3>Brings in</h3>');
    expect(b).toContain('data-select="p/a"');
    expect(a + b).not.toMatch(/dedupe|align|instead|consider|should/i); // facts, not advice
  });
  it('offers to open a file, and describes a hovered box', async () => {
    const { data, ctx } = await demo();
    const pkg = data.byPackage.children!.find((c) => c.name === 'shaky')!;
    const mod = node({ id: 'm', name: 'index.js', kind: 'module', pkg: 'shaky', file: '/p/node_modules/shaky/index.js', dup: true });
    expect(sideHtml(mod, ctx).html).toContain('data-open="/p/node_modules/shaky/index.js"');
    const tip = tipHtml(mod, pkg, ctx, 'Click to open');
    expect(tip).toContain('of the build');
    expect(tip).toContain(' of shaky');
    expect(tip).toContain('Shipped more than once');
    expect(tip).toContain('Click to open');
    expect(tipHtml(pkg, data.byPackage, ctx, '')).not.toContain('t-sub');
    const summary = chartSummary(data.byPackage, ctx);
    expect(summary).toMatch(/gzip in \d+ parts?\. Biggest: /);
    expect(chartSummary(node({ name: 'leaf.js' }), ctx)).toContain('in 0 parts');
  });
  it('explains how to get a build when there is none', () => {
    const html = emptyHtml();
    for (const tool of ['Vite', 'webpack', 'Next.js', 'esbuild']) expect(html).toContain(tool);
    expect(html).toContain('data-act="rescan"');
  });
});
