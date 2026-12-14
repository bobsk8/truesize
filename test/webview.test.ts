// @vitest-environment happy-dom
import { beforeAll, describe, expect, it } from 'vitest';
import type { ExplorerData, XNode } from '../src/core/explorer';

/**
 * The Build Explorer page, driven like a user would: messages in, clicks and
 * keys, messages out. The canvas is a recording stub; pixels are checked by the
 * visual-check skill, behaviour is checked here.
 */

const HOSTILE = '"><img src=x onerror=alert(1)>';
const s = (n: number) => ({ minified: n * 3, gzip: n, brotli: Math.round(n * 0.9) });
const mod = (pkg: string, name: string, n: number): XNode => ({ id: `p/${pkg}/${name}`, name, kind: 'module', size: s(n), pkg, file: `/proj/node_modules/${pkg}/${name}` });
const pkg = (name: string, files: Array<[string, number]>): XNode => ({
  id: `p/${name}`, name, kind: 'package', pkg: name, size: s(files.reduce((a, f) => a + f[1], 0)), children: files.map(([f, n]) => mod(name, f, n)),
});

function sample(root = '/proj'): ExplorerData {
  const packages = [pkg('lodash', [['lodash.js', 20_000], ['fp.js', 3000]]), pkg('axios', [['index.js', 9000]]), pkg(HOSTILE, [['x.js', 500]])];
  const app: XNode = { id: 'p/(your code)', name: '(your code)', kind: 'app', pkg: '(your code)', size: s(1500), children: [{ id: 'a/main.ts', name: 'main.ts', kind: 'module', pkg: '(your code)', size: s(1500), file: '/proj/src/main.ts' }] };
  const total = s(34_000);
  const chunk: XNode = { id: 'c/dist/index.js', name: 'dist/index.js', kind: 'chunk', loading: 'initial', size: total, children: packages.map((p) => ({ ...p, id: `c/${p.id}`, children: undefined })) };
  const before = { minified: 0, gzip: 0, brotli: 0 };
  return {
    name: 'demo', root, builtAt: Date.now() - 60_000, files: 1, total, firstLoad: total,
    byPackage: { id: 'root', name: 'root', kind: 'root', size: total, children: [...packages, app] },
    byChunk: { id: 'root', name: 'root', kind: 'root', size: total, children: [chunk] },
    packages: packages.map((p) => ({ name: p.name, size: p.size, chunks: ['dist/index.js'], requiredBy: [] })),
    diff: { from: Date.now() - 120_000, to: Date.now() - 60_000, total: s(9000), added: [{ name: 'axios', before, after: s(9000) }], removed: [], changed: [] },
    insights: Object.fromEntries((['minified', 'gzip', 'brotli'] as const).map((m) => [m, [
      { id: 'firstLoad', tone: 'info', title: 'First load', value: `34 kB ${m}`, detail: '1 file', target: 'p/lodash' },
      { id: 'deps', tone: 'info', title: 'Dependencies', value: '96%', detail: '', target: 'p/axios' },
      { id: 'diff', tone: 'warn', title: 'Since last build', value: '+9.0 kB', detail: 'axios', target: 'p/axios' },
    ]])) as unknown as ExplorerData['insights'],
  };
}

const posted: any[] = [];
let state: any;
const calls: string[] = [];
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const $$ = (sel: string) => Array.from(document.querySelectorAll<HTMLElement>(sel));
const send = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data }));
const click = (el: Element | null) => { expect(el, 'element to click').toBeTruthy(); el!.dispatchEvent(new MouseEvent('click', { bubbles: true })); };
const key = (el: Element | Window, k: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const last = (type: string) => [...posted].reverse().find((m) => m.type === type);

beforeAll(async () => {
  const g = globalThis as any;
  g.acquireVsCodeApi = () => ({ postMessage: (m: unknown) => posted.push(m), getState: () => state, setState: (v: unknown) => { state = v; } });
  g.ResizeObserver = class { constructor(private cb: () => void) {} observe() { this.cb(); } disconnect() {} };
  g.matchMedia = () => ({ matches: true }); // reduced motion: no animation frames to wait for
  window.matchMedia = g.matchMedia;
  HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 900, bottom: 560, width: 900, height: 560, toJSON() {} }) as DOMRect;
  const ctx2d: any = new Proxy({}, {
    get: (t: any, p: string) => {
      if (p in t) return t[p];
      return (...args: any[]) => {
        calls.push(p);
        if (p === 'measureText') return { width: String(args[0]).length * 6 };
        if (p === 'createPattern') return {};
        if (p === 'createLinearGradient' || p === 'createRadialGradient') return { addColorStop() {} };
        return undefined;
      };
    },
    set: (t: any, p: string, v) => { t[p] = v; return true; },
  });
  (HTMLCanvasElement.prototype as any).getContext = () => ctx2d;
  await import('../src/webview/main');
});

describe('Build Explorer page', () => {
  it('says it is ready and shows how to get a build when there is none', () => {
    expect(posted).toEqual([{ type: 'ready' }]);
    send({ type: 'empty' });
    expect($('#empty').hidden).toBe(false);
    expect(document.body.classList.contains('is-empty')).toBe(true);
    click($('#empty [data-act="rescan"]'));
    expect(last('rescan')).toEqual({ type: 'rescan' });
  });

  it('ignores messages it does not know', () => {
    for (const m of [null, 'x', 42, { type: 'data' }, { type: 'importers', pkg: 5 }, { type: 'nope' }]) expect(() => send(m)).not.toThrow();
    expect($('#total').textContent).toBe('–');
  });

  it('shows the build: one total, the cards, the map and its legend', () => {
    send({ type: 'data', data: sample() });
    expect($('#empty').hidden).toBe(true);
    expect($('#total').textContent).toBe('34 kB');
    expect($('#unit').textContent).toBe('gzip');
    expect($('#title').textContent).toBe('Build Explorer'); // one project: no picker
    expect($$('#insights .card')).toHaveLength(3);
    expect($$('#chart [data-chart]').map((b) => b.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect($('#canvas').hidden).toBe(false);
    expect($('#list').hidden).toBe(true);
    expect(calls).toEqual(expect.arrayContaining(['roundRect', 'fill', 'fillText']));
    expect($('#canvas').getAttribute('aria-label')).toMatch(/^Whole build: 34 kB gzip in 4 parts/);
  });

  it('draws the legend swatches without inline styles in the markup', () => {
    // The CSP blocks style="…" in HTML, so colors and widths are set through the DOM.
    expect($$('#side .list.bars li')).toHaveLength(4);
    expect($$('#side .fill')).toHaveLength(0);
    for (const sw of $$('#side .sw')) expect(sw.style.background).not.toBe('');
    expect($('#side').innerHTML).not.toMatch(/style\s*=\s*"[^"]*url|expression/i);
  });

  it('keeps a hostile package name as text', () => {
    expect(document.querySelector('img')).toBeNull();
    expect($('#side').textContent).toContain(HOSTILE);
  });

  it('switches to Rings and List, and remembers it', () => {
    click($('[data-chart="rings"]'));
    expect($('[data-chart="rings"]').getAttribute('aria-selected')).toBe('true');
    expect(calls).toContain('arc');
    expect(state.chart).toBe('rings');
    click($('[data-chart="list"]'));
    expect($('#canvas').hidden).toBe(true);
    expect($('#list').hidden).toBe(false);
    expect(state.chart).toBe('list');
    const rows = $$('#list tbody tr');
    expect(rows.map((r) => r.querySelector('.name span')!.textContent)).toEqual(['lodash', 'axios', 'Your code', HOSTILE]);
    // The bar is the share of the build, the same thing as the number next to it.
    const widths = rows.map((r) => parseFloat(r.querySelector<HTMLElement>('.bar i')!.style.width));
    expect(widths[0]).toBeGreaterThan(50);
    expect(widths[0]).toBeLessThan(100);
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 0);
    expect($('#list thead').textContent).toContain('Since last build');
    expect(rows[1].textContent).toContain('+9.0 kB');
    expect($('#side').textContent).not.toContain('Biggest'); // the table is the list: not shown twice
    click($('[data-chart="map"]'));
    expect($('#side').textContent).toContain('Biggest');
    click($('[data-chart="list"]'));
  });

  it('sorts the list from its headers', () => {
    click($('#list [data-sort="name"]'));
    const names = $$('#list tbody tr').map((r) => r.querySelector('.name span')!.textContent!);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect($('#list th[aria-sort="ascending"]')).toBeTruthy();
    click($('#list [data-sort="name"]'));
    expect($('#list th[aria-sort="descending"]')).toBeTruthy();
    click($('#list [data-sort="size"]'));
    expect($$('#list tbody tr')[0].textContent).toContain('lodash');
    expect(state.sort).toEqual({ key: 'size', desc: true });
  });

  it('filters with the search box, and Escape clears it', () => {
    const q = $<HTMLInputElement>('#q');
    q.value = 'axi';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    expect($$('#list tbody tr')).toHaveLength(1);
    q.value = 'zzz';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    expect($('#list').textContent).toContain('Nothing here matches');
    key(q, 'Escape');
    expect(q.value).toBe('');
    expect($$('#list tbody tr')).toHaveLength(4);
  });

  it('looks inside a package with Enter, asks who imports it, and goes back with Escape', () => {
    const row = $$('#list tbody tr')[0];
    key(row, 'Enter');
    expect($$('#crumbs [data-crumb]').map((b) => b.textContent)).toEqual(['Whole build', 'lodash']);
    expect($$('#list tbody tr').map((r) => r.querySelector('.name span')!.textContent)).toEqual(['lodash.js', 'fp.js']);
    expect(posted.filter((m) => m.type === 'importers')).toEqual([{ type: 'importers', pkg: 'lodash' }]);
    expect($('#side').textContent).toContain('Looking through your source');

    send({ type: 'importers', pkg: 'lodash', list: [{ rel: 'src/main.ts', file: '/proj/src/main.ts', line: 4 }] });
    const link = $('#side [data-open="/proj/src/main.ts"]');
    expect(link.textContent).toContain('src/main.ts');
    expect(link.textContent).toContain(':5');
    click(link);
    expect(last('open')).toEqual({ type: 'open', file: '/proj/src/main.ts', line: 4 });
    expect(posted.filter((m) => m.type === 'importers')).toHaveLength(1); // asked once

    key(window, 'Escape');
    expect($$('#crumbs [data-crumb]')).toHaveLength(1);
    expect(state.focus).toBe('root');
  });

  it('moves between rows with the arrow keys', () => {
    const rows = $$('#list tbody tr');
    rows[0].focus();
    key(rows[0], 'ArrowDown');
    expect(document.activeElement).toBe(rows[1]);
    key(rows[1], 'ArrowUp');
    expect(document.activeElement).toBe(rows[0]);
  });

  it('opens the menu, changes the size shown and sends the actions', () => {
    const more = $('#more');
    expect($('#menu').hidden).toBe(true);
    click(more);
    expect($('#menu').hidden).toBe(false);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    key($('#menu'), 'ArrowDown');
    key($('#menu'), 'ArrowUp');
    expect($('#insights .card .value').textContent).toBe('34 kB gzip');
    click($('#menu [data-metric="brotli"]'));
    expect($('#insights .card .value').textContent).toBe('34 kB brotli'); // the cards follow the size shown
    expect($('#menu').hidden).toBe(true);
    expect($('#unit').textContent).toBe('brotli');
    expect($('#total').textContent).toBe('31 kB');
    expect(state.metric).toBe('brotli');
    for (const act of ['copy', 'budget', 'rescan']) {
      click(more);
      click($(`#menu [data-act="${act}"]`));
      expect(last(act)).toEqual({ type: act });
      expect($('#menu').hidden).toBe(true);
    }
    click(more);
    key(window, 'Escape');
    expect($('#menu').hidden).toBe(true);
    click(more);
    click($('#crumbs'));
    expect($('#menu').hidden).toBe(true); // a click elsewhere closes it
    click(more);
    click($('#menu [data-metric="gzip"]'));
  });

  it('groups by emitted file and back', () => {
    click($('#more'));
    click($('#menu [data-view="byChunk"]'));
    expect($$('#list tbody tr')).toHaveLength(1);
    expect($('#list tbody tr').textContent).toContain('index.js · first load');
    expect($('#crumbs').textContent).toContain('Emitted files');
    expect($('#list thead').textContent).not.toContain('Since last build');
    click($('#more'));
    click($('#menu [data-view="byPackage"]'));
    expect($$('#list tbody tr')).toHaveLength(4);
  });

  it('follows a card: a package opens, "since last build" becomes a table sorted by change', () => {
    click($('[data-chart="map"]'));
    click($('#insights [data-insight="0"]'));
    expect($$('#crumbs [data-crumb]').map((b) => b.textContent)).toEqual(['Whole build', 'lodash']);
    click($('#crumbs [data-crumb="root"]'));
    click($('#insights [data-insight="2"]'));
    expect($('[data-chart="list"]').getAttribute('aria-selected')).toBe('true');
    expect($('#list th[aria-sort="descending"]').textContent).toContain('Since last build');
    expect($$('#list tbody tr')[0].textContent).toContain('axios');
  });

  it('works from the keyboard on the charts', () => {
    for (const chart of ['map', 'rings']) {
      click($(`[data-chart="${chart}"]`));
      const canvas = $('#canvas');
      canvas.focus();
      for (const k of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'End', 'Home']) expect(() => key(canvas, k)).not.toThrow();
      key(canvas, 'Enter');
      expect($$('#crumbs [data-crumb]').length, chart).toBe(2);
      expect($('#canvas').getAttribute('aria-label')).not.toMatch(/^Whole build/);
      key(window, 'Backspace');
      expect($$('#crumbs [data-crumb]').length, chart).toBe(1);
    }
    key(window, '/');
    expect(document.activeElement).toBe($('#q'));
  });

  it('answers the mouse on the chart', () => {
    click($('[data-chart="map"]'));
    const canvas = $('#canvas');
    const at = (type: string, x: number, y: number) => {
      const e = new MouseEvent(type, { bubbles: true, cancelable: true });
      Object.defineProperties(e, { offsetX: { value: x }, offsetY: { value: y }, clientX: { value: x }, clientY: { value: y } });
      canvas.dispatchEvent(e);
    };
    at('mousemove', 120, 200);
    expect($('#tip').classList.contains('show')).toBe(true);
    expect($('#tip').textContent).toMatch(/of the build/);
    at('mouseleave', 0, 0);
    expect($('#tip').classList.contains('show')).toBe(false);
    at('click', 120, 200);
    expect($$('#crumbs [data-crumb]').map((b) => b.textContent)).toEqual(['Whole build', 'lodash']);
    at('dblclick', 120, 200);
    expect(last('open').file).toContain('/node_modules/lodash/');
    at('contextmenu', 120, 200); // right click goes up
    expect($$('#crumbs [data-crumb]')).toHaveLength(1);
    click($('[data-chart="rings"]'));
    at('mousemove', 450, 280); // the center
    at('click', 550, 280); // the first ring: a package
    expect($$('#crumbs [data-crumb]').length).toBe(2);
    at('click', 450, 280); // the center goes up
    expect($$('#crumbs [data-crumb]')).toHaveLength(1);
  });

  it('shows a project picker only with several projects, and asks for the one picked', () => {
    send({ type: 'data', data: sample(), projects: [{ root: '/proj', name: 'web' }, { root: '/other', name: 'admin' }] });
    const picker = $<HTMLSelectElement>('#project');
    expect(Array.from(picker.options).map((o) => o.textContent)).toEqual(['web', 'admin']);
    picker.value = '/other';
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    expect(last('project')).toEqual({ type: 'project', root: '/other' });
    send({ type: 'data', data: sample('/other') });
    expect($('#project')).toBeNull();
    expect(Object.keys(state.slots).sort()).toEqual(['/other', '/proj']);
  });

  it('keeps each package its color when the build changes', () => {
    const before = { ...state.slots['/other'] };
    const next = sample('/other');
    next.packages.reverse();
    next.byPackage.children!.reverse();
    send({ type: 'data', data: next });
    expect(state.slots['/other']).toEqual(before);
  });

  it('repaints when the theme changes', async () => {
    const n = calls.length;
    document.body.classList.add('vscode-light');
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.length).toBeGreaterThan(n);
    document.body.classList.remove('vscode-light');
  });
});
