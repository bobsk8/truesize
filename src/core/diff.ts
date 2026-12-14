import { APP, firstLoadOf, UNKNOWN, type BuildReport } from './buildReport';
import type { Sizes } from './estimator';

/**
 * What changed between two builds of the same project. Summaries are small and
 * serialisable, so the last few builds can be kept and compared later.
 */

export interface BuildSummary {
  builtAt: number;
  files: number;
  total: Sizes;
  /** What the page downloads before it can run, when the build has HTML. */
  firstLoad?: Sizes;
  /** Size of every package in the build (APP and UNKNOWN included). */
  packages: Record<string, Sizes>;
}

export interface Change {
  name: string;
  before: Sizes;
  after: Sizes;
}

export interface BuildDiff {
  /** Build times of the two builds compared. */
  from: number;
  to: number;
  /** Signed differences, after minus before. */
  total: Sizes;
  firstLoad?: Sizes;
  added: Change[];
  removed: Change[];
  changed: Change[];
}

const zero = (): Sizes => ({ minified: 0, gzip: 0, brotli: 0 });
const minus = (a: Sizes, b: Sizes): Sizes => ({ minified: a.minified - b.minified, gzip: a.gzip - b.gzip, brotli: a.brotli - b.brotli });
const round = (s: Sizes): Sizes => ({ minified: Math.round(s.minified), gzip: Math.round(s.gzip), brotli: Math.round(s.brotli) });

const MAX_PACKAGES = 5000;

export function summarize(report: BuildReport): BuildSummary {
  const first = firstLoadOf(report);
  return {
    builtAt: report.builtAt,
    files: report.files,
    total: round(report.total),
    ...(first ? { firstLoad: round(first) } : {}),
    // Biggest first, and bounded: this is kept in the workspace state for the last few builds.
    packages: Object.fromEntries([...report.packages].sort((a, b) => b[1].minified - a[1].minified).slice(0, MAX_PACKAGES).map(([name, p]) => [name, round(p)])),
  };
}

/**
 * Packages added, removed and resized between two builds, biggest change first.
 * Differences under `minBytes` (minified) are minifier noise and left out.
 */
export function diffBuilds(before: BuildSummary, after: BuildSummary, minBytes = 50): BuildDiff {
  const added: Change[] = [];
  const removed: Change[] = [];
  const changed: Change[] = [];
  for (const name of new Set([...Object.keys(before.packages), ...Object.keys(after.packages)])) {
    const b = before.packages[name];
    const a = after.packages[name];
    if (!b && a) { if (a.minified >= minBytes) added.push({ name, before: zero(), after: a }); }
    else if (b && !a) { if (b.minified >= minBytes) removed.push({ name, before: b, after: zero() }); }
    else if (a && b && Math.abs(a.minified - b.minified) >= minBytes) changed.push({ name, before: b, after: a });
  }
  const bySize = (x: Change, y: Change) => Math.abs(y.after.minified - y.before.minified) - Math.abs(x.after.minified - x.before.minified);
  return {
    from: before.builtAt,
    to: after.builtAt,
    total: minus(after.total, before.total),
    ...(before.firstLoad && after.firstLoad ? { firstLoad: minus(after.firstLoad, before.firstLoad) } : {}),
    added: added.sort(bySize),
    removed: removed.sort(bySize),
    changed: changed.sort(bySize),
  };
}

/** True when nothing worth telling changed. */
export function isEmptyDiff(d: BuildDiff): boolean {
  return !d.added.length && !d.removed.length && !d.changed.length && Math.abs(d.total.minified) < 50;
}

/** Keeps the newest `max` summaries, adding `next` when it is a newer build than the last one. Returns the same array when nothing changed. */
export function pushSummary(history: BuildSummary[], next: BuildSummary, max = 10): BuildSummary[] {
  const last = history[history.length - 1];
  if (last && next.builtAt <= last.builtAt) return history;
  return [...history, next].slice(-max);
}

/** Display name of a diff row: the two pseudo-packages get plain words. */
export const changeLabel = (name: string): string => (name === APP ? 'your code' : name === UNKNOWN ? 'bundler glue' : name);
