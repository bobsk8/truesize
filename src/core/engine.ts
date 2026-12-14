import * as path from 'node:path';
import { SizeCache } from './cache';
import { Estimator, cacheKey, type Measurement, type Platform, type Sizes } from './estimator';
import { PackageResolver, type PackageInfo } from './resolve';
import { scanImports, type ImportRef } from './scanImports';
import { parseBareSpecifier } from './specifier';
import type { BuildReport, PackageInBuild } from './buildReport';
import { swapFor } from './swaps';

export type Metric = keyof Sizes;

export interface EngineSettings {
  metric: Metric;
  platform: Platform | 'auto';
  showTypeOnly: boolean;
  exclude: string[];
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
  | { kind: 'sized'; estimate?: Measurement; build?: BuildFact; added?: Added };

export interface BuildFact extends PackageInBuild {
  builtAt: number;
}

/** A measured, mechanical replacement for an import. */
export interface SwapOffer {
  to: string;
  /** Offsets of the text to replace, and its replacement. */
  start: number;
  end: number;
  statement: string;
  before: Measurement;
  after: Measurement;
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
    items.sort((a, b) => a.ref.start - b.ref.start);
    // Measure lighter replacements in the background, so hovers and quick fixes are instant.
    for (const it of items) void this.swap(file, text, it, s, false);
    return items;
  }

  /**
   * The measured lighter replacement for an import, if there is one and it is
   * really lighter. With wait=false it only answers from cache (and starts the
   * measurement), so it is safe to call while rendering.
   */
  async swap(file: string, text: string, item: Item, s: EngineSettings, wait = true): Promise<SwapOffer | undefined> {
    if (item.state.kind !== 'sized' || !item.state.estimate) return undefined;
    const before = item.state.estimate;
    const statement = text.slice(item.ref.start, item.ref.end);
    const found = swapFor(item.ref, statement);
    if (!found) return undefined;
    const dir = path.dirname(file);
    const info = await this.resolver.resolve(dir, found.swap.to);
    if (!info) return undefined; // only offer what is installed, so the saving is measured, not guessed
    const req = { ref: found.ref, pkg: info.name, version: info.version, resolveDir: dir, externals: info.peers, platform: s.platform };
    const key = cacheKey(req);
    let after = this.cache.get(key);
    if (!after && !this.failures.has(key)) {
      const pending = this.estimator.estimate(req, key).then((r) => {
        if (r.ok) { this.cache.set(key, r.m); this.onMeasured(); return r.m; }
        this.failures.set(key, r.message);
        return undefined;
      });
      if (wait) after = await pending;
    }
    if (!after) return undefined;
    const saved = before[s.metric] - after[s.metric];
    if (saved < 200 || saved < before[s.metric] * 0.1) return undefined;
    return { to: info.name, start: item.ref.start, end: item.ref.end, statement: found.statement, before, after };
  }

  private stateFor(ref: ImportRef, info: PackageInfo, dir: string, report: BuildReport | undefined, s: EngineSettings): ItemState {
    const req = { ref, pkg: info.name, version: info.version, resolveDir: dir, externals: info.peers, platform: s.platform };
    const key = cacheKey(req);
    const estimate = this.cache.get(key);

    let build: BuildFact | undefined;
    const fact = report?.packages.get(info.name);
    // A build older than the installed package describes a different version: don't trust it.
    if (fact && report && report.builtAt >= info.installedAt) build = { ...fact, builtAt: report.builtAt };

    const trusted = report && report.builtAt >= info.installedAt ? report : undefined;
    if (estimate) return { kind: 'sized', estimate, build, added: trusted ? addedTo(trusted, estimate) : undefined };
    const failed = this.failures.get(key);
    if (failed === undefined) {
      void this.estimator.estimate(req, key).then((r) => {
        if (r.ok) this.cache.set(key, r.m);
        else this.failures.set(key, r.message);
        this.onMeasured();
      });
    }
    if (build) return { kind: 'sized', build };
    return failed === undefined ? { kind: 'pending' } : { kind: 'failed', message: failed };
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
