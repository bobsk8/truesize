import * as path from 'node:path';
import { APP, firstLoadOf, UNKNOWN, type BuildReport, type ChunkReport } from './buildReport';
import { checkBudget, type Budget, type BudgetCheck } from './budget';
import { changeLabel, diffBuilds, isEmptyDiff, summarize, type BuildDiff, type BuildSummary } from './diff';
import { formatBytes, signed } from './format';

/**
 * Turns a build report into the trees and insights the Build Explorer draws.
 * Pure and serialisable: the result is posted to the webview as is.
 */

export interface Sizes3 {
  minified: number;
  gzip: number;
  brotli: number;
}

export type NodeKind = 'root' | 'app' | 'package' | 'copy' | 'dir' | 'module' | 'chunk' | 'other';

export interface XNode {
  /** Unique within its tree. */
  id: string;
  name: string;
  kind: NodeKind;
  size: Sizes3;
  children?: XNode[];
  /** Package that owns this node (APP for your code). */
  pkg?: string;
  /** Absolute path to open in the editor. */
  file?: string;
  /** Shipped more than once: in several chunks, or as several installed copies. */
  dup?: boolean;
  /** For chunks: loaded with the page, or on demand. */
  loading?: 'initial' | 'lazy';
}

export interface Insight {
  id: 'firstLoad' | 'deps' | 'dup' | 'diff' | 'budget';
  tone: 'good' | 'warn' | 'info';
  title: string;
  value: string;
  detail: string;
  /** Node to select when the insight is clicked (in the package tree). */
  target?: string;
}

export interface PackageSummary {
  name: string;
  size: Sizes3;
  chunks: string[];
  version?: string;
  /** Installed copies when the package ships more than once. */
  copies?: Array<{ dir: string; version?: string; size: Sizes3 }>;
  /** Packages in the build that depend on this one: why it is here, besides your own imports. */
  requiredBy: string[];
}

export interface ExplorerOptions {
  /** Installed version of a package, for display. */
  versionOf?: (pkg: string) => string | undefined;
  /** Project name shown in the header; defaults to the folder name. */
  name?: string;
  /** The build before this one, to show what changed. */
  previous?: BuildSummary;
  budget?: Budget;
}

export interface ExplorerData {
  /** Project name, for the header and the report. */
  name: string;
  /** What changed since the previous build; absent on the first build seen. */
  diff?: BuildDiff;
  /** Size budget from package.json, checked against this build; absent when none is set. */
  budget?: { metric: Budget['metric']; checks: BudgetCheck[] };
  root: string;
  builtAt: number;
  files: number;
  total: Sizes3;
  /** What the page downloads before it can run, when the build's HTML tells us. */
  firstLoad?: Sizes3;
  byPackage: XNode;
  byChunk: XNode;
  packages: PackageSummary[];
  /** The cards above the chart, for each size measure. */
  insights: Record<keyof Sizes3, Insight[]>;
}

const MAX_DEPTH = 32;
const zero = (): Sizes3 => ({ minified: 0, gzip: 0, brotli: 0 });
const add = (a: Sizes3, b: Sizes3) => { a.minified += b.minified; a.gzip += b.gzip; a.brotli += b.brotli; };

/** A module's bytes in all three metrics: compression is per chunk, so gzip/brotli are its share of the chunk's. */
function sizesIn(chunk: ChunkReport, bytes: number): Sizes3 {
  const r = chunk.minified ? bytes / chunk.minified : 0;
  return { minified: bytes, gzip: chunk.gzip * r, brotli: chunk.brotli * r };
}

/** Folder tree builder: inserts paths, then sums and compacts single-child folders. */
class Tree {
  readonly node: XNode;
  private kids = new Map<string, Tree>();
  constructor(id: string, name: string, kind: NodeKind, extra: Partial<XNode> = {}) {
    this.node = { id, name, kind, size: zero(), ...extra };
  }
  child(name: string, kind: NodeKind, extra: Partial<XNode> = {}): Tree {
    let t = this.kids.get(name);
    if (!t) { t = new Tree(`${this.node.id}/${name}`, name, kind, { pkg: this.node.pkg, ...extra }); this.kids.set(name, t); }
    return t;
  }
  /** Adds bytes to this node itself (a node with no parts). */
  grow(size: Sizes3): void { add(this.node.size, size); }
  /** Adds a module at a slash-separated path under this node. */
  insert(relPath: string, size: Sizes3, extra: Partial<XNode>): void {
    let parts = relPath.split('/').filter(Boolean);
    // Deeper than any real project: the tail stays one name, so the tree (and every walk over it) stays shallow.
    if (parts.length > MAX_DEPTH) parts = [...parts.slice(0, MAX_DEPTH - 1), parts.slice(MAX_DEPTH - 1).join('/')];
    let t: Tree = this;
    parts.forEach((part, i) => { t = t.child(part, i === parts.length - 1 ? 'module' : 'dir'); });
    if (t.node.kind === 'module' && t.node.size.minified > 0) t.node.dup = true; // same module in another chunk
    add(t.node.size, size);
    Object.assign(t.node, extra);
  }
  /** Finalises the subtree: sums sizes, sorts by size, merges `a/` + `b/` chains into `a/b/`. */
  build(): XNode {
    const kids = [...this.kids.values()].map((k) => k.build());
    if (!kids.length) return this.node;
    const size = zero();
    kids.forEach((k) => add(size, k.size));
    if (this.node.kind !== 'module') this.node.size = size;
    kids.sort((a, b) => b.size.minified - a.size.minified);
    this.node.children = kids.map((k) => (k.kind === 'dir' && k.children?.length === 1 && k.children[0].kind === 'dir'
      ? { ...k.children[0], name: `${k.name}/${k.children[0].name}` }
      : k));
    return this.node;
  }
}

/** Path of a module inside its package copy: `node_modules/x/lib/a.js` → `lib/a.js`. */
function insidePackage(id: string, copy: string | undefined): string {
  return copy && id.startsWith(copy) ? id.slice(copy.length + 1) : id;
}

export function buildExplorer(report: BuildReport, options: ExplorerOptions | ExplorerOptions['versionOf'] = {}): ExplorerData {
  const opts: ExplorerOptions = typeof options === 'function' ? { versionOf: options } : options ?? {};
  const versionOf = opts.versionOf ?? (() => undefined);
  const byPkgRoot = new Tree('p', 'Build', 'root');
  const byChunkRoot = new Tree('c', 'Build', 'root');
  const app = byPkgRoot.child(APP, 'app', { pkg: APP });
  const pkgSize = new Map<string, Sizes3>();
  const pkgChunks = new Map<string, Set<string>>();
  const copySize = new Map<string, Sizes3>();

  for (const chunk of report.chunks) {
    const c = byChunkRoot.child(chunk.file, 'chunk', { loading: chunk.loading });
    for (const m of chunk.modules) {
      const size = sizesIn(chunk, m.bytes);
      if (m.pkg === APP) {
        app.insert(m.id, size, { file: m.file, pkg: APP });
        c.child(APP, 'app', { pkg: APP }).insert(m.id, size, { file: m.file, pkg: APP });
      } else if (m.pkg === UNKNOWN) {
        byPkgRoot.child(UNKNOWN, 'other').grow(size);
        c.child(UNKNOWN, 'other').grow(size);
      } else {
        const copies = report.copies.get(m.pkg);
        let p = byPkgRoot.child(m.pkg, 'package', { pkg: m.pkg });
        if (copies && m.copy) {
          const v = copies.get(m.copy);
          p = p.child(`${v ? `v${v}` : 'copy'} · ${m.copy}`, 'copy', { pkg: m.pkg, dup: true });
        }
        const rel = insidePackage(m.id, m.copy);
        p.insert(rel, size, { file: m.file, pkg: m.pkg });
        c.child(m.pkg, 'package', { pkg: m.pkg }).insert(rel, size, { file: m.file, pkg: m.pkg });
        add(pkgSize.get(m.pkg) ?? pkgSize.set(m.pkg, zero()).get(m.pkg)!, size);
        (pkgChunks.get(m.pkg) ?? pkgChunks.set(m.pkg, new Set()).get(m.pkg)!).add(chunk.file);
        if (m.copy) add(copySize.get(m.copy) ?? copySize.set(m.copy, zero()).get(m.copy)!, size);
      }
    }
  }

  const byPackage = byPkgRoot.build();
  const byChunk = byChunkRoot.build();
  byPackage.size = { ...report.total };
  byChunk.size = { ...report.total };
  // A module that landed in the same tree node twice came from two chunks: duplicated code.
  // Mark the folders and packages above it, so duplicates are visible from the top.
  const markDup = (n: XNode): boolean => {
    if (n.kind === 'other') {
      // Bundler glue exists once per chunk by nature: that is not duplicated code.
      const clear = (x: XNode) => { x.dup = false; x.children?.forEach(clear); };
      clear(n);
      return false;
    }
    const below = (n.children ?? []).map(markDup).some(Boolean);
    if (below && n.kind !== 'root') n.dup = true;
    return !!n.dup;
  };
  markDup(byPackage);

  const packages: PackageSummary[] = [...pkgSize].map(([name, size]) => {
    const copies = report.copies.get(name);
    return {
      name,
      size,
      chunks: [...(pkgChunks.get(name) ?? [])].sort(),
      version: versionOf(name),
      copies: copies && [...copies].map(([dir, version]) => ({ dir, version, size: copySize.get(dir) ?? zero() })),
      requiredBy: report.dependents.get(name) ?? [],
    };
  }).sort((a, b) => b.size.minified - a.size.minified);

  const firstLoad = firstLoadOf(report);
  const previous = opts.previous && opts.previous.builtAt < report.builtAt ? opts.previous : undefined;
  const diff = previous ? diffBuilds(previous, summarize(report)) : undefined;
  const checks = checkBudget(opts.budget, report.total, firstLoad);
  const budget = opts.budget && checks.length ? { metric: opts.budget.metric, checks } : undefined;
  return {
    name: opts.name ?? path.basename(report.root),
    ...(diff && !isEmptyDiff(diff) ? { diff } : {}),
    ...(budget ? { budget } : {}),
    firstLoad,
    root: report.root,
    builtAt: report.builtAt,
    files: report.files,
    total: { ...report.total },
    byPackage,
    byChunk,
    packages,
    insights: {
      minified: insightsFor(report, packages, diff, budget, 'minified'),
      gzip: insightsFor(report, packages, diff, budget, 'gzip'),
      brotli: insightsFor(report, packages, diff, budget, 'brotli'),
    },
  };
}

function pct(part: number, whole: number): string {
  if (!whole) return '0%';
  const p = (part / whole) * 100;
  return p < 1 && p > 0 ? '<1%' : `${Math.round(p)}%`;
}

/**
 * The cards above the chart, in one size measure. Two are always there (first
 * load when the build has HTML, and the share of dependencies); the others
 * appear only when they have something to say.
 */
function insightsFor(report: BuildReport, packages: PackageSummary[], diff: BuildDiff | undefined, budget: ExplorerData['budget'], metric: keyof Sizes3): Insight[] {
  const total = report.total[metric];
  const out: Insight[] = [];
  const sum = (chunks: ChunkReport[]) => chunks.reduce((a, c) => a + c[metric], 0);
  const initial = report.chunks.filter((c) => c.loading === 'initial');
  if (initial.length) {
    const lazy = report.chunks.filter((c) => c.loading === 'lazy');
    out.push({
      id: 'firstLoad',
      tone: 'info',
      title: 'First load',
      value: formatBytes(sum(initial)),
      detail: lazy.length ? `+${formatBytes(sum(lazy))} on demand` : 'nothing loads on demand',
    });
  }
  const deps = packages.reduce((a, p) => a + p.size[metric], 0);
  out.push({
    id: 'deps',
    tone: 'info',
    title: 'Dependencies',
    value: pct(deps, total),
    detail: `${formatBytes(deps)} from ${packages.length} package${packages.length === 1 ? '' : 's'}`,
  });

  // Shipped more than once: extra installed copies, and code repeated across emitted files.
  const copies = packages.filter((p) => p.copies && p.copies.length > 1);
  const extraCopies = copies.reduce((a, p) => {
    const sizes = p.copies!.map((c) => c.size[metric]).sort((x, y) => y - x);
    return a + sizes.slice(1).reduce((s, x) => s + x, 0);
  }, 0);
  const repeated = new Map<string, { bytes: number; n: number }>();
  for (const chunk of report.chunks) {
    for (const m of chunk.modules) {
      if (m.pkg === UNKNOWN) continue;
      const r = repeated.get(m.id) ?? { bytes: 0, n: 0 };
      r.bytes = Math.max(r.bytes, sizesIn(chunk, m.bytes)[metric]);
      r.n++;
      repeated.set(m.id, r);
    }
  }
  const extraChunks = [...repeated.values()].filter((r) => r.n > 1).reduce((a, r) => a + r.bytes * (r.n - 1), 0);
  if (copies.length || extraChunks > 0) {
    const names = copies.map((p) => `${p.name} ×${p.copies!.length}`);
    out.push({
      id: 'dup',
      tone: 'warn',
      title: 'Shipped more than once',
      value: `${formatBytes(extraCopies + extraChunks)} extra`,
      detail: names.length ? `${names.slice(0, 2).join(', ')}${names.length > 2 ? '…' : ''}` : 'same modules in several emitted files',
      target: copies[0] ? `p/${copies[0].name}` : undefined,
    });
  }

  if (diff && !isEmptyDiff(diff)) {
    const moved = [...diff.added, ...diff.removed, ...diff.changed]
      .sort((a, b) => Math.abs(b.after[metric] - b.before[metric]) - Math.abs(a.after[metric] - a.before[metric]));
    const top = moved[0];
    out.push({
      id: 'diff',
      tone: diff.total[metric] > 0 ? 'warn' : 'good',
      title: 'Since last build',
      value: signed(diff.total[metric]),
      detail: top ? `${changeLabel(top.name)} ${signed(top.after[metric] - top.before[metric])}${moved.length > 1 ? ` · ${moved.length - 1} more` : ''}` : 'same packages, different size',
      target: top && top.after.minified > 0 && top.name !== APP && top.name !== UNKNOWN ? `p/${top.name}` : undefined,
    });
  }

  // Within budget there is nothing to say. Over it: by how much, in the budget's own measure.
  const worst = [...(budget?.checks ?? [])].sort((a, b) => b.over - a.over)[0];
  if (budget && worst && worst.over > 0) {
    const what = worst.what === 'firstLoad' ? 'first load' : 'total';
    out.push({
      id: 'budget',
      tone: 'warn',
      title: 'Over budget',
      value: `+${formatBytes(worst.over)}`,
      detail: `${what} ${formatBytes(worst.actual)} of ${formatBytes(worst.limit)}${budget.metric === metric ? '' : ` ${budget.metric}`}`,
    });
  }

  return out;
}
