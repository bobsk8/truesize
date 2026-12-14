import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { APP } from '../src/core/buildReport';
import { budgetFrom, checkBudget, parseSize, readBudget, sizeText, writeBudget } from '../src/core/budget';
import { changeLabel, diffBuilds, isEmptyDiff, pushSummary, summarize, type BuildSummary } from '../src/core/diff';
import { buildExplorer } from '../src/core/explorer';
import { budgetLines, diffLines, reportMarkdown } from '../src/core/reportText';
import { makeProject } from './helpers';
import { demoBuild } from './fixtures';

const s = (n: number) => ({ minified: n * 3, gzip: n, brotli: n });
const summary = (builtAt: number, packages: Record<string, number>, firstLoad?: number): BuildSummary => ({
  builtAt, files: 1, total: s(Object.values(packages).reduce((a, b) => a + b, 0)), ...(firstLoad ? { firstLoad: s(firstLoad) } : {}),
  packages: Object.fromEntries(Object.entries(packages).map(([k, v]) => [k, s(v)])),
});

describe('build diff', () => {
  const before = summary(1, { a: 1000, b: 500, gone: 300, [APP]: 100 }, 900);
  const after = summary(2, { a: 1400, b: 505, fresh: 800, [APP]: 100 }, 1500);
  const d = diffBuilds(before, after);

  it('finds what was added, removed and resized, biggest first', () => {
    expect(d.added.map((c) => c.name)).toEqual(['fresh']);
    expect(d.removed.map((c) => c.name)).toEqual(['gone']);
    expect(d.changed.map((c) => c.name)).toEqual(['a']); // b moved 5 B: noise
    expect(d.total.gzip).toBe(905);
    expect(d.firstLoad!.gzip).toBe(600);
    expect(isEmptyDiff(d)).toBe(false);
  });
  it('is empty for the same build', () => {
    expect(isEmptyDiff(diffBuilds(before, before))).toBe(true);
    expect(diffBuilds(before, summary(3, { a: 1 })).firstLoad).toBeUndefined();
  });
  it('reads as text, with plain names for the pseudo-packages', () => {
    const lines = diffLines(d, 'gzip', 15, { before, after }).join('\n');
    expect(lines).toMatch(/^Total: 1\.9 kB -> 2\.8 kB gzip \(\+905 B\); min \+2\.7 kB\./);
    expect(lines).toContain('First load: 900 B -> 1.5 kB gzip (+600 B).');
    expect(lines).toContain('Added to the build:\n- fresh: +800 B gzip');
    expect(lines).toContain('Removed from the build:\n- gone: -300 B gzip');
    expect(lines).toContain('- a: 1.0 kB -> 1.4 kB gzip (+400 B)');
    expect(diffLines(d)[0]).toBe('Total: +905 B gzip; min +2.7 kB.');
    expect(diffLines(diffBuilds(before, before)).join('\n')).toContain('No package changed');
    expect(changeLabel(APP)).toBe('your code');
    expect(changeLabel('(unmapped)')).toBe('bundler glue');
  });
  it('keeps a short history, newest last, ignoring rescans of the same build', () => {
    let h: BuildSummary[] = [];
    for (let i = 1; i <= 12; i++) h = pushSummary(h, summary(i, { a: i }));
    expect(h).toHaveLength(10);
    expect(h[h.length - 1].builtAt).toBe(12);
    expect(pushSummary(h, summary(12, { a: 99 }))).toBe(h);
    expect(pushSummary(h, summary(5, { a: 99 }))).toBe(h);
  });
  it('summarizes a real report', async () => {
    const { report } = await demoBuild();
    const sum = summarize(report);
    expect(sum.total.minified).toBe(report.total.minified);
    expect(Object.keys(sum.packages)).toEqual(expect.arrayContaining(['shaky', 'blob', APP]));
    expect(sum.firstLoad!.minified).toBeLessThan(sum.total.minified);
    expect(JSON.parse(JSON.stringify(sum))).toEqual(sum);
  });
});

describe('size budget', () => {
  it('parses sizes the way people write them', () => {
    expect(parseSize('150 kB')).toBe(150_000);
    expect(parseSize('150kb')).toBe(150_000);
    expect(parseSize('1.5 MB')).toBe(1_500_000);
    expect(parseSize('1,5 MB')).toBe(1_500_000);
    expect(parseSize('900')).toBe(900);
    expect(parseSize('900 B')).toBe(900);
    expect(parseSize(2048)).toBe(2048);
    for (const bad of ['', 'big', '-5 kB', '0', 0, -1, NaN, Infinity, null, undefined, {}, '5 GB', '1e3', '0.2', '0.0004 kB', 0.3, '9'.repeat(30)]) expect(parseSize(bad), String(bad)).toBeUndefined();
  });
  it('round-trips through its own text', () => {
    for (const n of [900, 1500, 150_000, 1_250_000]) expect(parseSize(sizeText(n))).toBe(n);
  });
  it('reads the budget from package.json', () => {
    expect(budgetFrom({ truesize: { budget: { firstLoad: '150 kB', total: '500 kB' } } })).toEqual({ firstLoad: 150_000, total: 500_000, metric: 'gzip' });
    expect(budgetFrom({ truesize: { budget: { total: '1 MB', metric: 'brotli' } } })).toEqual({ total: 1_000_000, metric: 'brotli' });
    expect(budgetFrom({ truesize: { budget: { total: '1 MB', metric: 'weird' } } })!.metric).toBe('gzip');
    for (const none of [{}, null, 'x', { truesize: 1 }, { truesize: { budget: 'x' } }, { truesize: { budget: { total: 'nope' } } }]) expect(budgetFrom(none)).toBeUndefined();
  });
  it('checks a build against it', () => {
    const b = { firstLoad: 1000, total: 5000, metric: 'gzip' as const };
    expect(checkBudget(b, s(6000), s(800))).toEqual([
      { what: 'firstLoad', limit: 1000, actual: 800, over: -200 },
      { what: 'total', limit: 5000, actual: 6000, over: 1000 },
    ]);
    expect(checkBudget(b, s(6000))).toHaveLength(1); // no HTML: first load unknown
    expect(checkBudget(undefined, s(1))).toEqual([]);
    expect(budgetLines(checkBudget(b, s(6000), s(800)))).toEqual([
      'Budget: first load 800 B of 1.0 kB gzip.',
      'Budget: total is 1.0 kB over its 5.0 kB budget (6.0 kB gzip).',
    ]);
  });
  it('writes into package.json keeping everything else, and removes itself cleanly', async () => {
    const original = '{\n    "name": "app",\n    "scripts": { "build": "vite build" },\n    "truesize": { "note": "keep" }\n}\n';
    const root = makeProject({ 'package.json': original });
    const file = path.join(root, 'package.json');
    await writeBudget(root, { firstLoad: 150_000 });
    const text = readFileSync(file, 'utf8');
    expect(text).toMatch(/^\{\n {4}"name"/); // indentation kept
    expect(text.endsWith('\n')).toBe(true);
    expect(JSON.parse(text)).toEqual({ name: 'app', scripts: { build: 'vite build' }, truesize: { note: 'keep', budget: { firstLoad: '150 kB' } } });
    expect(await readBudget(root)).toEqual({ firstLoad: 150_000, metric: 'gzip' });
    await writeBudget(root, {});
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ name: 'app', scripts: { build: 'vite build' }, truesize: { note: 'keep' } });
    writeFileSync(file, '{"name":"x","truesize":{"budget":{"total":"1 kB","metric":"brotli"}}}');
    await writeBudget(root, { total: 2000 });
    expect(JSON.parse(readFileSync(file, 'utf8')).truesize.budget).toEqual({ total: '2 kB', metric: 'brotli' });
    await writeBudget(root, {});
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ name: 'x' });
  });
  it('refuses a package.json that is not an object, and reads none as no budget', async () => {
    const root = makeProject({ 'package.json': '[1,2]' });
    await expect(writeBudget(root, { total: 1 })).rejects.toThrow();
    expect(await readBudget(makeProject({ 'x.txt': '' }))).toBeUndefined();
  });
});

describe('explorer cards and report', () => {
  it('shows only cards that have something to say', async () => {
    const { report } = await demoBuild();
    const plain = buildExplorer(report, { name: 'demo-app' });
    expect(plain.insights.gzip.map((i) => i.id)).toEqual(['firstLoad', 'deps']);
    expect(plain.diff).toBeUndefined();
    expect(plain.budget).toBeUndefined();
    expect(plain.insights.gzip.every((i) => !/none/i.test(i.value))).toBe(true);
  });
  it('adds what changed and the budget when they exist', async () => {
    const { report } = await demoBuild();
    const previous = summarize(report);
    delete previous.packages.blob;
    previous.total = s(previous.total.gzip - 400);
    previous.builtAt = report.builtAt - 5000;
    const data = buildExplorer(report, { name: 'demo-app', previous, budget: { total: 100, metric: 'gzip' } });
    expect(data.insights.gzip.map((i) => i.id)).toEqual(['firstLoad', 'deps', 'diff', 'budget']);
    expect(data.diff!.added.map((c) => c.name)).toEqual(['blob']);
    expect(data.insights.gzip.find((i) => i.id === 'diff')).toMatchObject({ tone: 'warn', target: 'p/blob' });
    expect(data.insights.gzip.find((i) => i.id === 'budget')).toMatchObject({ tone: 'warn', title: 'Over budget' });
    expect(data.insights.gzip.find((i) => i.id === 'budget')!.value).toMatch(/^\+/);
    // Every card follows the size measure on screen; the budget keeps its own and says which.
    expect(data.insights.brotli.find((i) => i.id === 'firstLoad')!.value).not.toBe(data.insights.minified.find((i) => i.id === 'firstLoad')!.value);
    expect(data.insights.gzip.find((i) => i.id === 'budget')!.detail).not.toContain('gzip');
    expect(data.insights.brotli.find((i) => i.id === 'budget')!.detail).toMatch(/ gzip$/);
    // A "previous" build that is not older is ignored.
    expect(buildExplorer(report, { previous: { ...previous, builtAt: report.builtAt } }).diff).toBeUndefined();
    const within = buildExplorer(report, { budget: { total: 10_000_000, metric: 'gzip' } });
    expect(within.insights.gzip.find((i) => i.id === 'budget')).toBeUndefined(); // within budget: nothing to say

    const md = reportMarkdown(data, { now: report.builtAt + 1000 });
    expect(md).toContain('## Build size: demo-app');
    expect(md).toMatch(/- Total: .* gzip \/ .* brotli \/ .* min/);
    expect(md).toMatch(/- First load: /);
    expect(md).toMatch(/\| shaky \| .* \| .*% \|  \|/);
    expect(md).toMatch(/\| blob \| .* \| on demand only \|/);
    expect(md).toContain('over its 100 B budget');
    expect(md).toContain('### Since the previous build');
    expect(md).toContain('- blob: +');
    expect(md).not.toMatch(/instead|lighter|recommend|consider|should/i);
  });
  it('lists only `limit` packages and says how many are left', async () => {
    const { report } = await demoBuild();
    const md = reportMarkdown(buildExplorer(report), { limit: 1 });
    expect(md.match(/^\| (shaky|blob) /gm)).toHaveLength(1);
    expect(md).toContain('1 more package not listed.');
  });
});
