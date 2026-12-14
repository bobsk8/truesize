import { ALTERNATIVES } from './alternatives';
import { APP, UNKNOWN, type BuildReport, type ChunkReport } from './buildReport';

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
  alternative?: string;
}

export interface ExplorerData {
  root: string;
  builtAt: number;
  files: number;
  total: Sizes3;
  /** What the page downloads before it can run, when the build's HTML tells us. */
  firstLoad?: Sizes3;
  byPackage: XNode;
  byChunk: XNode;
  packages: PackageSummary[];
  insights: Insight[];
}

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
  /** Adds a module at a slash-separated path under this node. */
  insert(relPath: string, size: Sizes3, extra: Partial<XNode>): void {
    const parts = relPath.split('/').filter(Boolean);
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

export function buildExplorer(report: BuildReport, versionOf: (pkg: string) => string | undefined = () => undefined): ExplorerData {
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
        byPkgRoot.child(UNKNOWN, 'other').insert('bundler glue', size, {});
        c.child(UNKNOWN, 'other').insert('bundler glue', size, {});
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
      alternative: ALTERNATIVES[name],
    };
  }).sort((a, b) => b.size.minified - a.size.minified);

  const initial = report.chunks.filter((c) => c.loading === 'initial');
  const firstLoad = report.chunks.some((c) => c.loading) ? initial.reduce((a, c) => { add(a, c); return a; }, zero()) : undefined;
  return {
    firstLoad,
    root: report.root,
    builtAt: report.builtAt,
    files: report.files,
    total: { ...report.total },
    byPackage,
    byChunk,
    packages,
    insights: insightsFor(report, byPackage, packages),
  };
}

function pct(part: number, whole: number): string {
  if (!whole) return '0%';
  const p = (part / whole) * 100;
  return p < 1 && p > 0 ? '<1%' : `${Math.round(p)}%`;
}

function kb(bytes: number): string {
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  const k = bytes / 1000;
  return `${k < 10 ? k.toFixed(1) : Math.round(k)} kB`;
}

function insightsFor(report: BuildReport, tree: XNode, packages: PackageSummary[]): Insight[] {
  const total = report.total.gzip;
  const out: Insight[] = [];
  const initial = report.chunks.filter((c) => c.loading === 'initial');
  if (initial.length) {
    const first = initial.reduce((a, c) => a + c.gzip, 0);
    const lazy = report.chunks.filter((c) => c.loading === 'lazy');
    out.push({
      tone: first > 200_000 ? 'warn' : 'good',
      title: 'First load',
      value: kb(first),
      detail: `${initial.length} file${initial.length > 1 ? 's' : ''} with the page${lazy.length ? ` · ${lazy.length} on demand (${kb(lazy.reduce((a, c) => a + c.gzip, 0))})` : ''}`,
    });
  }
  const app = tree.children?.find((c) => c.kind === 'app');
  const deps = packages.reduce((a, p) => a + p.size.gzip, 0);
  out.push({
    tone: 'info',
    title: 'Dependencies',
    value: pct(deps, total),
    detail: `${kb(deps)} gzip from ${packages.length} package${packages.length === 1 ? '' : 's'} · your code ${kb(app?.size.gzip ?? 0)}`,
    target: packages[0] ? `p/${packages[0].name}` : undefined,
  });

  const top = packages[0];
  if (top) {
    out.push({
      tone: top.size.gzip / total > 0.3 ? 'warn' : 'info',
      title: 'Heaviest package',
      value: top.name,
      detail: `${kb(top.size.gzip)} gzip · ${pct(top.size.gzip, total)} of the build`,
      target: `p/${top.name}`,
    });
  }

  // Duplicates: extra installed copies, and code repeated across chunks.
  const copies = packages.filter((p) => p.copies && p.copies.length > 1);
  const wastedCopies = copies.reduce((a, p) => {
    const sizes = p.copies!.map((c) => c.size.gzip).sort((x, y) => y - x);
    return a + sizes.slice(1).reduce((s, x) => s + x, 0);
  }, 0);
  const repeated = new Map<string, { bytes: number; n: number; pkg: string }>();
  for (const chunk of report.chunks) {
    for (const m of chunk.modules) {
      if (m.pkg === UNKNOWN) continue;
      const r = repeated.get(m.id) ?? { bytes: 0, n: 0, pkg: m.pkg };
      r.bytes = Math.max(r.bytes, sizesIn(chunk, m.bytes).gzip);
      r.n++;
      repeated.set(m.id, r);
    }
  }
  const wastedChunks = [...repeated.values()].filter((r) => r.n > 1).reduce((a, r) => a + r.bytes * (r.n - 1), 0);
  if (copies.length || wastedChunks > 0) {
    const names = copies.map((p) => `${p.name} ×${p.copies!.length}`);
    out.push({
      tone: 'warn',
      title: 'Duplicated code',
      value: kb(wastedCopies + wastedChunks),
      detail: names.length ? `${names.slice(0, 2).join(', ')}${names.length > 2 ? '…' : ''} installed more than once` : 'same modules shipped in several chunks',
      target: copies[0] ? `p/${copies[0].name}` : undefined,
    });
  } else {
    out.push({ tone: 'good', title: 'Duplicated code', value: 'None', detail: 'every package ships once' });
  }

  const swappable = packages.filter((p) => p.alternative && p.size.gzip > 1000);
  if (swappable.length) {
    const s = swappable[0];
    out.push({
      tone: 'warn',
      title: 'Lighter options',
      value: `${swappable.length}`,
      detail: `${s.name} (${kb(s.size.gzip)}): ${s.alternative!.replace(/`/g, '')}`,
      target: `p/${s.name}`,
    });
  } else {
    out.push({ tone: 'good', title: 'Lighter options', value: 'None', detail: 'no known heavy package with a lighter drop-in' });
  }
  return out;
}
