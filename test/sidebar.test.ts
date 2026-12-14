import { describe, expect, it } from 'vitest';
import { APP, UNKNOWN } from '../src/core/buildReport';
import type { BuildSummary } from '../src/core/diff';
import { projectRows, sidebarTree, TOP_PACKAGES, type SidebarProject } from '../src/core/sidebar';

const s = (n: number) => ({ minified: n * 3, gzip: n, brotli: n });
const summary = (builtAt: number, packages: Record<string, number>, firstLoad?: number): BuildSummary => ({
  builtAt, files: 2, total: s(Object.values(packages).reduce((a, b) => a + b, 0)), ...(firstLoad ? { firstLoad: s(firstLoad) } : {}),
  packages: Object.fromEntries(Object.entries(packages).map(([k, v]) => [k, s(v)])),
});
const NOW = 10 * 60_000;
const project = (over: Partial<SidebarProject> = {}): SidebarProject => ({
  root: '/app', name: 'app', summary: summary(NOW - 120_000, { react: 40_000, [APP]: 10_000, [UNKNOWN]: 200 }), budget: [], ...over,
});

describe('side bar', () => {
  it('starts with the way into the Build Explorer, then the total', () => {
    const rows = projectRows(project(), 'gzip', NOW);
    expect(rows.map((r) => r.kind)).toEqual(['open', 'total', 'package', 'package', 'package']);
    expect(rows[0].label).toBe('Open Build Explorer');
    expect(rows[1].description).toBe('50 kB gzip');
    expect(rows[1].tooltip).toBe('2 file(s), built 2 min ago');
  });

  it('lists packages biggest first, with plain words for your code and bundler glue', () => {
    const rows = projectRows(project(), 'gzip', NOW).filter((r) => r.kind === 'package');
    expect(rows.map((r) => r.label)).toEqual(['react', 'your code', 'bundler glue']);
    expect(rows[0].description).toBe('40 kB');
    expect(rows[0].tooltip).toBe('80% of the build');
  });

  it('follows the metric that is shown', () => {
    const rows = projectRows(project(), 'minified', NOW);
    expect(rows[1].description).toBe('151 kB min');
  });

  it('shows first load only when the build has pages', () => {
    expect(projectRows(project(), 'gzip', NOW).some((r) => r.kind === 'firstLoad')).toBe(false);
    const rows = projectRows(project({ summary: summary(NOW, { react: 40_000 }, 30_000) }), 'gzip', NOW);
    expect(rows.find((r) => r.kind === 'firstLoad')!.description).toBe('30 kB gzip');
  });

  it('shows the change since the last build, but not minifier noise', () => {
    const before = summary(0, { react: 38_000, [APP]: 10_000, [UNKNOWN]: 200 });
    const change = projectRows(project({ previous: before }), 'gzip', NOW).find((r) => r.kind === 'change')!;
    expect(change.description).toBe('+2.0 kB gzip');
    expect(change.tooltip).toBe('Compared with the build from 10 min ago');
    const same = summary(0, { react: 40_010, [APP]: 10_000, [UNKNOWN]: 200 });
    expect(projectRows(project({ previous: same }), 'gzip', NOW).some((r) => r.kind === 'change')).toBe(false);
    const smaller = summary(0, { react: 45_000, [APP]: 10_000, [UNKNOWN]: 200 });
    expect(projectRows(project({ previous: smaller }), 'gzip', NOW).find((r) => r.kind === 'change')!.description).toBe('-5.0 kB gzip');
  });

  it('shows a budget only when it is exceeded', () => {
    const within = projectRows(project({ budget: [{ what: 'total', limit: 60_000, actual: 50_000, over: -10_000 }] }), 'gzip', NOW);
    expect(within.some((r) => r.kind === 'budget')).toBe(false);
    const over = projectRows(project({ budget: [{ what: 'firstLoad', limit: 30_000, actual: 34_000, over: 4000 }], budgetMetric: 'brotli' }), 'gzip', NOW)
      .find((r) => r.kind === 'budget')!;
    expect(over.label).toBe('First load over budget');
    expect(over.description).toBe('+4.0 kB brotli');
    expect(over.tooltip).toBe('34 kB of a 30 kB brotli budget');
  });

  it('keeps the list short and says how many more there are', () => {
    const many = Object.fromEntries(Array.from({ length: TOP_PACKAGES + 3 }, (_, i) => [`p${i}`, 1000 + i]));
    const rows = projectRows(project({ summary: summary(NOW, { ...many, empty: 0 }) }), 'gzip', NOW);
    expect(rows.filter((r) => r.kind === 'package')).toHaveLength(TOP_PACKAGES);
    expect(rows[rows.length - 1]).toMatchObject({ kind: 'more', label: '3 more' });
  });

  it('gives every row a unique, stable id and its project', () => {
    const rows = projectRows(project({ previous: summary(0, {}), budget: [{ what: 'total', limit: 1, actual: 2, over: 1 }] }), 'gzip', NOW);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(rows.every((r) => r.root === '/app')).toBe(true);
    expect(projectRows(project(), 'gzip', NOW + 1).map((r) => r.id)).toEqual(projectRows(project(), 'gzip', NOW).map((r) => r.id));
  });

  it('puts a single project at the top level and several under their names', () => {
    expect(sidebarTree([project()], 'gzip', NOW)[0].kind).toBe('open');
    const tree = sidebarTree([project(), project({ root: '/web', name: 'web' })], 'gzip', NOW);
    expect(tree.map((r) => [r.kind, r.label, r.description])).toEqual([['project', 'app', '50 kB gzip'], ['project', 'web', '50 kB gzip']]);
    expect(tree[1].children![0]).toMatchObject({ kind: 'open', root: '/web' });
    expect(new Set([...tree, ...tree.flatMap((r) => r.children!)].map((r) => r.id)).size).toBe(2 + tree[0].children!.length * 2);
  });

  it('cuts names no package could have', () => {
    const long = 'x'.repeat(500);
    const rows = projectRows(project({ summary: summary(NOW, { [long]: 1000 }) }), 'gzip', NOW);
    expect(rows.find((r) => r.kind === 'package')!.label).toHaveLength(80);
    expect(sidebarTree([project({ name: long }), project({ root: '/b' })], 'gzip', NOW)[0].label).toMatch(/^x{79}…$/);
  });

  it('is empty without a build, so the view shows its getting-started text', () => {
    expect(sidebarTree([], 'gzip', NOW)).toEqual([]);
  });
});
