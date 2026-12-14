import { describe, expect, it } from 'vitest';
import type { Item, ItemState } from '../src/core/engine';
import type { Measurement } from '../src/core/estimator';
import { budgetLine, hoverMarkdown, inlineLabel, levelFor, shownNumber, statusText, statusTooltip, summarizeFile, weightOf } from '../src/core/labels';

const ref = { specifier: 'x', kind: 'static' as const, names: [], usesDefault: true, usesAll: false, typeOnly: false, start: 0, end: 10 };
const est = (gzip: number): Measurement => ({ minified: gzip * 3, gzip, brotli: gzip * 0.9, platform: 'browser', composition: [], modules: {} });
const fact = (gzip: number) => ({ minified: gzip * 3, gzip, brotli: gzip * 0.9, chunks: ['dist/a.js'], builtAt: 1000 });
const item = (state: ItemState, pkg = 'x'): Item => ({ ref, pkg, info: { name: pkg, version: '1.0.0', dir: '/x', peers: [], installedAt: 0 }, state });
const added = (gzip: number, approx = false) => ({ minified: gzip * 3, gzip, brotli: gzip * 0.9, approx });
const t = { warnBytes: 25_000, errorBytes: 75_000 };

describe('levelFor', () => {
  it('fades tiny imports and flags heavy ones', () => {
    expect(levelFor(100, t)).toBe('light');
    expect(levelFor(2_500, t)).toBe('normal');
    expect(levelFor(25_000, t)).toBe('warn');
    expect(levelFor(75_000, t)).toBe('error');
  });
  it('treats a threshold of 0 as off', () => {
    expect(levelFor(1e9, { warnBytes: 0, errorBytes: 0 })).toBe('normal');
    expect(levelFor(1e9, { warnBytes: 25_000, errorBytes: 0 })).toBe('warn');
  });
});

describe('inline label: one number per import', () => {
  it('shows the build size when the import adds nothing', () => {
    const it1 = item({ kind: 'sized', estimate: est(5000), build: fact(23_000), added: added(0) });
    expect(inlineLabel(it1, 'gzip')).toBe('✓ 23 kB');
    expect(shownNumber(it1, 'gzip')).toEqual({ bytes: 23_000, kind: 'exact' });
  });
  it('shows what the import adds when it brings new code', () => {
    expect(inlineLabel(item({ kind: 'sized', estimate: est(66_000), added: added(66_000) }), 'gzip')).toBe('\u00a0+66 kB');
    expect(inlineLabel(item({ kind: 'sized', estimate: est(5000), build: fact(23_000), added: added(3000, true) }), 'gzip')).toBe('~+3.0 kB');
  });
  it('shows a plain estimate without a build', () => {
    expect(inlineLabel(item({ kind: 'sized', estimate: est(66_000) }), 'gzip')).toBe('\u00a0\u00a066 kB');
  });
  it('never shows two numbers', () => {
    const states: ItemState[] = [
      { kind: 'sized', estimate: est(5000), build: fact(23_000), added: added(0) },
      { kind: 'sized', estimate: est(5000), build: fact(23_000), added: added(900) },
      { kind: 'sized', estimate: est(5000), added: added(0) },
      { kind: 'sized', build: fact(100) },
    ];
    for (const s of states) expect(inlineLabel(item(s), 'gzip')!.match(/\d+(\.\d+)? (B|kB|MB)/g)).toHaveLength(1);
  });
  it('covers the other states', () => {
    expect(inlineLabel(item({ kind: 'type-only' }), 'gzip')).toContain('0 B · type');
    expect(inlineLabel(item({ kind: 'missing' }), 'gzip')).toContain('not installed');
    expect(inlineLabel(item({ kind: 'pending' }), 'gzip')).toContain('…');
    expect(inlineLabel(item({ kind: 'failed', message: 'x' }), 'gzip')).toBeUndefined();
    expect(inlineLabel(item({ kind: 'sized' }), 'gzip')).toBeUndefined();
  });
  it('colors by the number on screen', () => {
    expect(weightOf(item({ kind: 'sized', estimate: est(5000), build: fact(80_000), added: added(0) }), 'gzip')).toBe(80_000);
    expect(weightOf(item({ kind: 'sized', estimate: est(5000), build: fact(80_000), added: added(200) }), 'gzip')).toBe(200);
    expect(weightOf(item({ kind: 'pending' }), 'gzip')).toBe(0);
  });
  it('follows the chosen metric', () => {
    expect(inlineLabel(item({ kind: 'sized', estimate: est(1000) }), 'minified')).toContain('3.0 kB');
  });
});

describe('status bar', () => {
  const items = [
    item({ kind: 'sized', estimate: est(4000), build: fact(20_000), added: added(0) }, 'a'),
    item({ kind: 'sized', estimate: est(2000), build: fact(20_000), added: added(500) }, 'a'),
    item({ kind: 'sized', estimate: est(9000), added: added(9000) }, 'b'),
    item({ kind: 'type-only' }, 'types'),
    item({ kind: 'pending' }, 'c'),
  ];
  it('counts each package once and sums what the file adds', () => {
    const s = summarizeFile(items, 'gzip', true)!;
    expect(s.rows.map((r) => r.pkg)).toEqual(['a', 'b']);
    expect(s.total).toBe(29_000);
    expect(s.added).toBe(9500);
    expect(s.allExact).toBe(false);
    expect(statusText(s)).toBe('$(package) 29 kB');
  });
  it('has no "adds" without a build, and nothing to show for an empty file', () => {
    expect(summarizeFile(items, 'gzip', false)!.added).toBeUndefined();
    expect(summarizeFile([item({ kind: 'type-only' })], 'gzip', true)).toBeUndefined();
  });
  it('marks a fully exact file', () => {
    expect(statusText(summarizeFile([items[0]], 'gzip', true)!)).toBe('$(package) ✓ 20 kB');
  });
  it('builds a tooltip that escapes package names and mentions an exceeded budget only', () => {
    const s = summarizeFile([item({ kind: 'sized', estimate: est(1000) }, 'evil|pkg](x)')], 'gzip', true)!;
    const over = { what: 'total' as const, limit: 1000, actual: 1500, over: 500 };
    const within = { what: 'firstLoad' as const, limit: 9000, actual: 1500, over: -7500 };
    const tip = statusTooltip(s, 'gzip', { total: est(1500), files: 2, builtAt: 0 }, 60_000, [over, within]);
    expect(tip).toContain('evil\\|pkg\\]\\(x\\)');
    expect(tip).toContain('Total is 500 B over its 1.0 kB budget');
    expect(tip).not.toContain('First load 1.5 kB of');
    expect(statusTooltip(s, 'gzip', undefined, 0)).toContain('No build with source maps yet');
    expect(budgetLine(within)).toBe('First load 1.5 kB of 9.0 kB');
  });
});

describe('hover', () => {
  it('tells where each number comes from', () => {
    const md = hoverMarkdown(item({ kind: 'sized', estimate: est(5000), build: fact(23_000), added: added(0) }, 'lodash'), 'gzip', 61_000);
    expect(md).toContain('In your build');
    expect(md).toContain('Estimate, this import alone');
    expect(md).toContain('Adds to your build');
    expect(md).toContain('everything it needs is already in your build');
    expect(md).not.toMatch(/https?:/); // nothing in the hover leaves the machine, not even on a click
  });
  it('says so when the build is older than the installed package', () => {
    const md = hoverMarkdown(item({ kind: 'sized', estimate: est(5000), stale: true }), 'gzip', 0);
    expect(md).toContain('rebuild for exact numbers');
  });
  it('escapes error messages and odd package names, and links nowhere', () => {
    const failed = hoverMarkdown(item({ kind: 'failed', message: 'Could not resolve "[x](command:workbench.action.quit)"\n<script>' }), 'gzip', 0);
    expect(failed).not.toContain('[x](command:');
    expect(failed).not.toContain('<script>');
    const odd = hoverMarkdown(item({ kind: 'missing' }, 'bad name](http://evil)'), 'gzip', 0);
    expect(odd).not.toContain('npmjs.com');
    expect(odd).not.toContain('](http://evil)');
  });
  it('covers type-only and pending', () => {
    expect(hoverMarkdown(item({ kind: 'type-only' }), 'gzip', 0)).toContain('0 B');
    expect(hoverMarkdown(item({ kind: 'pending' }), 'gzip', 0)).toContain('Measuring');
  });
});
