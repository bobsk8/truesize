import * as path from 'node:path';
import { SizeCache } from './cache';
import { Estimator, cacheKey, type Measurement, type Platform, type Sizes } from './estimator';
import { ENTRY_FIELDS, type EntryField, PackageResolver, type PackageInfo } from './resolve';
import { scanImports, type ImportRef } from './scanImports';
import { parseBareSpecifier } from './specifier';
import type { BuildReport, PackageInBuild } from './buildReport';

export type Metric = keyof Sizes;

export interface EngineSettings {
  metric: Metric;
  platform: Platform | 'auto';
  showTypeOnly: boolean;
  exclude: string[];
  /** Workspace folder of the file being analysed, when it has one. */
  boundary?: string;
}

/** What an import adds to the build on top of what it already ships. */
export interface Added extends Sizes {
  /**
   * True when a module is partly in the build: the build uses other exports of
   * the same file, so we can't know exactly which bytes overlap. The number is
   * then a lower bound.
   */
  approx: boolean;
}

export type ItemState =
  | { kind: 'type-only' }
  | { kind: 'missing' }                         // package not installed
  | { kind: 'pending' }                         // measuring
  | { kind: 'failed'; message: string }
  | {
    kind: 'sized';
    estimate?: Measurement;
    build?: BuildFact;
    added?: Added;
    /** The build ships this package, but was made before the installed version: its numbers are not trusted. */
    stale?: boolean;
  };

export interface BuildFact extends PackageInBuild {
  builtAt: number;
}

export interface Item {
  ref: ImportRef;
  pkg: string;
  info?: PackageInfo;
  state: ItemState;
}

/**
 * Pure, editor-agnostic core: turns a file's text into sized imports.
 * The VS Code layer only renders what this returns.
 */
export class Engine {
  readonly resolver = new PackageResolver();
  private readonly estimator = new Estimator();
  /** Measurement failures by cache key, kept for the session so we never retry in a loop. */
  private readonly failures = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(
    readonly cache: SizeCache,
    private readonly buildFor: (file: string) => BuildReport | undefined,
    private readonly onMeasured: () => void,
  ) {}

  async analyze(file: string, text: string, s: EngineSettings): Promise<Item[]> {
    const dir = path.dirname(file);
    const report = this.buildFor(file);
    const refs = scanImports(text);
    const items: Item[] = [];
    await Promise.all(refs.map(async (ref) => {
      const bare = parseBareSpecifier(ref.specifier);
      if (!bare || s.exclude.includes(bare.pkg)) return;
      if (ref.typeOnly) {
        if (s.showTypeOnly) items.push({ ref, pkg: bare.pkg, state: { kind: 'type-only' } });
        return;
      }
      const info = await this.resolver.resolve(dir, bare.pkg);
      if (!info) { items.push({ ref, pkg: bare.pkg, state: { kind: 'missing' } }); return; }
      items.push({ ref, pkg: bare.pkg, info, state: this.stateFor(ref, info, dir, report, s) });
    }));
    return items.sort((a, b) => a.ref.start - b.ref.start);
  }

  private stateFor(ref: ImportRef, info: PackageInfo, dir: string, report: BuildReport | undefined, s: EngineSettings): ItemState {
    const trustedBuild = report && report.builtAt >= info.installedAt ? report : undefined;
    const req = { ref, pkg: info.name, version: info.version, resolveDir: dir, externals: info.peers, platform: s.platform, identity: `${info.dir}@${info.installedAt}`, boundary: s.boundary, entryField: trustedBuild && entryFieldOf(info, trustedBuild) };
    const key = cacheKey(req);
    const estimate = this.cache.get(key);

    let build: BuildFact | undefined;
    const fact = report?.packages.get(info.name);
    // A build older than the installed package describes a different version: don't trust it.
    if (fact && report && report.builtAt >= info.installedAt) build = { ...fact, builtAt: report.builtAt };

    const trusted = report && report.builtAt >= info.installedAt ? report : undefined;
    const stale = !!fact && !build;
    if (estimate) return { kind: 'sized', estimate, build, added: trusted ? addedTo(trusted, estimate) : undefined, ...(stale ? { stale } : {}) };
    const failed = this.failures.get(key);
    if (failed === undefined && !this.inflight.has(key)) {
      const p = this.estimator.estimate(req, key).then((r) => {
        if (r.ok) this.cache.set(key, r.m);
        else this.failures.set(key, r.message);
        this.inflight.delete(key);
        this.onMeasured();
      });
      this.inflight.set(key, p);
    }
    if (build) return { kind: 'sized', build };
    return failed === undefined ? { kind: 'pending' } : { kind: 'failed', message: failed };
  }

  /** Like analyze, but waits until every import is measured (or failed). For callers without live updates. */
  async settle(file: string, text: string, s: EngineSettings): Promise<Item[]> {
    let items = await this.analyze(file, text, s);
    // A package already in the build shows as sized before its own estimate lands: wait for that too.
    for (let round = 0; round < 3 && this.inflight.size; round++) {
      await Promise.all(this.inflight.values());
      items = await this.analyze(file, text, s);
    }
    return items;
  }

  clearCaches(): void {
    this.cache.clear();
    this.failures.clear();
    this.resolver.clear();
  }
}

/** The number to show for an item: the real build figure when we have it. */
export function shownSize(state: ItemState, metric: Metric): { bytes: number; exact: boolean } | undefined {
  if (state.kind === 'type-only') return { bytes: 0, exact: true };
  if (state.kind !== 'sized') return undefined;
  if (state.build) return { bytes: Math.round(state.build[metric]), exact: true };
  if (state.estimate) return { bytes: state.estimate[metric], exact: false };
  return undefined;
}

/**
 * What an import would add to the build, module by module: modules the build
 * does not ship count in full, modules it ships count only for the bytes beyond
 * what is already there. A package the app already bundles costs ~0 again.
 */
/**
 * The package.json field the build's bundler used as this package's entry, when
 * it differs from the one esbuild picks ("module", then "main"). Vite also reads
 * "jsnext:main"; webpack does not. Measuring through another entry file than the
 * build ships would count the whole package as new.
 */
export function entryFieldOf(info: Pick<PackageInfo, 'name' | 'entries'>, report: Pick<BuildReport, 'modules'>): EntryField | undefined {
  const entries = info.entries;
  if (!entries) return undefined;
  const shipped = (rel: string) => [rel, `${rel}.js`, `${rel}/index.js`].some((f) => report.modules.has(`${info.name}/${f}`));
  const own = entries.module ?? entries.main;
  if (own && shipped(own)) return undefined;
  return ENTRY_FIELDS.find((f) => entries[f] !== undefined && entries[f] !== own && shipped(entries[f]!));
}

/** A shipped module at least this share of the estimated size counts as fully shipped. */
const SAME_MODULE = 0.9;

export function addedTo(report: Pick<BuildReport, 'modules'>, m: Measurement): Added {
  let total = 0;
  let missing = 0;
  let approx = false;
  for (const [key, bytes] of Object.entries(m.modules ?? {})) {
    total += bytes;
    const shipped = report.modules.get(key) ?? 0;
    // Bundlers minify the same module a few percent differently: that is noise, not new code.
    if (shipped >= bytes * SAME_MODULE) continue;
    if (shipped > 0) approx = true;
    missing += bytes - shipped;
  }
  const share = total ? missing / total : 0;
  return {
    minified: Math.round(m.minified * share),
    gzip: Math.round(m.gzip * share),
    brotli: Math.round(m.brotli * share),
    approx: approx && missing > 0,
  };
}
