import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import { attributeBytes, UNMAPPED } from './sourcemap';
import { moduleKey, packageFromPath } from './specifier';
import { Limiter } from './limiter';

const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);

export const APP = '(your code)';
export const UNKNOWN = '(unmapped)';

export interface PackageInBuild {
  /** Exact bytes this package occupies in the emitted JavaScript. */
  minified: number;
  /** Its share of each chunk's real gzip/brotli size (compression is per file, so this is a share, not a separate measurement). */
  gzip: number;
  brotli: number;
  /** Emitted files it appears in. More than one may mean duplication across chunks. */
  chunks: string[];
}

/** One source file's share of one emitted chunk. */
export interface ModuleInChunk {
  /** Path relative to the workspace root (`src/main.ts`, `node_modules/lodash/lodash.js`), or the raw name of a virtual module. */
  id: string;
  /** Absolute path on disk, when the source is a real file. */
  file?: string;
  /** Package name, or APP / UNKNOWN. */
  pkg: string;
  /** Install directory of this copy of the package, relative to the root. Two copies = duplicated package. */
  copy?: string;
  bytes: number;
}

export interface ChunkReport {
  /** Emitted file, relative to the root. */
  file: string;
  minified: number;
  gzip: number;
  brotli: number;
  modules: ModuleInChunk[];
  /** 'initial' when an HTML page of the build loads it, 'lazy' when pages exist but none loads it. */
  loading?: 'initial' | 'lazy';
}

export interface BuildReport {
  root: string;
  /** Newest modification time among the analysed files. */
  builtAt: number;
  files: number;
  total: { minified: number; gzip: number; brotli: number };
  packages: Map<string, PackageInBuild>;
  /** Bytes of each package module the build already ships (see `moduleKey`). */
  modules: Map<string, number>;
  /** Every emitted chunk with what it is made of, sorted by file. */
  chunks: ChunkReport[];
  /** Installed copies of each package that ships more than once: copy dir → version. */
  copies: Map<string, Map<string, string | undefined>>;
  /** For each package in the build, the other packages in the build that depend on it (from their package.json). */
  dependents: Map<string, string[]>;
  warnings: string[];
}

interface RawMap {
  version?: number;
  sources?: string[];
  sourceRoot?: string;
  mappings?: string;
  file?: string;
  sections?: unknown[];
}

/**
 * Builds a per-package report from emitted JS files and their `.map` files.
 * `mapFiles` are absolute paths to `*.js.map` files.
 */
export async function analyzeBuild(root: string, mapFiles: string[]): Promise<BuildReport> {
  const report: BuildReport = {
    root, builtAt: 0, files: 0, total: { minified: 0, gzip: 0, brotli: 0 }, packages: new Map(), modules: new Map(), chunks: [], copies: new Map(), dependents: new Map(), warnings: [],
  };
  const limiter = new Limiter(4);
  await Promise.all(mapFiles.map((mapFile) => limiter.run(async () => {
    try {
      await analyzeOne(mapFile, report);
    } catch (err: any) {
      report.warnings.push(`${path.relative(root, mapFile)}: ${err?.message ?? err}`);
    }
  })));
  report.chunks.sort((a, b) => a.file.localeCompare(b.file));
  await findCopies(report);
  await findDependents(report);
  await findLoading(report);
  return report;
}

/**
 * Which chunks load with the page: those an HTML file of the build references
 * (`<script src>`, `<link rel=modulepreload>`). Looks next to the chunks and up
 * to the build root; without any HTML the question stays open.
 */
async function findLoading(report: BuildReport): Promise<void> {
  const dirs = new Set<string>();
  for (const c of report.chunks) {
    let d = path.dirname(path.resolve(report.root, c.file));
    for (let i = 0; i < 3 && d.startsWith(report.root) && d !== report.root; i++) { dirs.add(d); d = path.dirname(d); }
  }
  const referenced = new Set<string>();
  let pages = 0;
  for (const dir of dirs) {
    let names: string[];
    try { names = await fs.readdir(dir); } catch { continue; }
    for (const name of names.filter((n) => n.endsWith('.html'))) {
      let htmlText: string;
      try { htmlText = await fs.readFile(path.join(dir, name), 'utf8'); } catch { continue; }
      pages++;
      for (const m of htmlText.matchAll(/(?:src|href)\s*=\s*["']([^"']+\.[cm]?js)(?:[?#][^"']*)?["']/g)) referenced.add(path.basename(m[1]));
    }
  }
  if (!pages) return;
  for (const c of report.chunks) c.loading = referenced.has(path.basename(c.file)) ? 'initial' : 'lazy';
}

/** Packages bundled from more than one install directory (two versions, or the same one twice). */
/**
 * Why a package is in the build: which bundled packages declare it as a
 * dependency. Read from the package.json of every installed copy that ships.
 */
async function findDependents(report: BuildReport): Promise<void> {
  const dirs = new Map<string, Set<string>>();
  for (const c of report.chunks) {
    for (const m of c.modules) {
      if (m.copy) (dirs.get(m.pkg) ?? dirs.set(m.pkg, new Set()).get(m.pkg)!).add(m.copy);
    }
  }
  const dependents = new Map<string, Set<string>>();
  await Promise.all([...dirs].map(async ([pkg, set]) => {
    for (const dir of set) {
      let manifest: Record<string, any>;
      try { manifest = JSON.parse(await fs.readFile(path.resolve(report.root, dir, 'package.json'), 'utf8')); } catch { continue; }
      const deps = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
      for (const dep of Object.keys(deps)) {
        if (dep === pkg || !dirs.has(dep)) continue; // only what actually ships
        (dependents.get(dep) ?? dependents.set(dep, new Set()).get(dep)!).add(pkg);
      }
    }
  }));
  for (const [dep, set] of dependents) report.dependents.set(dep, [...set].sort());
}

async function findCopies(report: BuildReport): Promise<void> {
  const dirs = new Map<string, Set<string>>();
  for (const c of report.chunks) {
    for (const m of c.modules) {
      if (!m.copy) continue;
      (dirs.get(m.pkg) ?? dirs.set(m.pkg, new Set()).get(m.pkg)!).add(m.copy);
    }
  }
  for (const [pkg, set] of dirs) {
    if (set.size < 2) continue;
    const versions = new Map<string, string | undefined>();
    for (const dir of [...set].sort()) {
      let version: string | undefined;
      try {
        version = JSON.parse(await fs.readFile(path.resolve(report.root, dir, 'package.json'), 'utf8')).version;
      } catch { /* not on disk any more */ }
      versions.set(dir, version);
    }
    report.copies.set(pkg, versions);
  }
}

/** Where a source map's source lives: an absolute file, or a virtual module. */
export function resolveSource(root: string, mapFile: string, source: string): { id: string; file?: string } {
  if (!source) return { id: '' };
  let file: string | undefined;
  if (source.includes('\0')) return { id: source.replace(/\0/g, '') };
  if (/^[a-zA-Z]:[\\/]/.test(source) || source.startsWith('/')) file = path.resolve(source);
  else if (/^webpack:\/\/[^/]*\//.test(source)) file = path.resolve(root, source.replace(/^webpack:\/\/[^/]*\//, '').replace(/[?#].*$/, ''));
  else if (source.startsWith('file://')) file = fileURLToPath(source);
  else if (/^[a-zA-Z][\w+.-]*:/.test(source)) return { id: source };
  else file = path.resolve(path.dirname(mapFile), source.replace(/[?#].*$/, ''));
  const rel = path.relative(root, file);
  const id = (rel.startsWith('..') || path.isAbsolute(rel) ? file : rel).replace(/\\/g, '/');
  return { id, file };
}

/** Install directory of the package that owns `id` (relative path), e.g. `node_modules/a/node_modules/lodash`. */
function copyDir(id: string, pkg: string): string | undefined {
  const idx = id.lastIndexOf('node_modules/');
  return idx < 0 ? undefined : id.slice(0, idx + 'node_modules/'.length + pkg.length);
}

async function analyzeOne(mapFile: string, report: BuildReport): Promise<void> {
  const map = JSON.parse(await fs.readFile(mapFile, 'utf8')) as RawMap;
  if (map.sections) { report.warnings.push(`${path.basename(mapFile)}: indexed source maps are not supported yet`); return; }
  if (typeof map.mappings !== 'string' || !Array.isArray(map.sources)) return;

  const jsFile = mapFile.endsWith('.map') ? mapFile.slice(0, -4) : path.resolve(path.dirname(mapFile), map.file ?? '');
  if (!/\.[cm]?js$/.test(jsFile)) return; // CSS maps etc.
  let code: string;
  let mtime: number;
  try {
    [code, mtime] = await Promise.all([fs.readFile(jsFile, 'utf8'), fs.stat(jsFile).then((s) => s.mtimeMs)]);
  } catch {
    return; // stale map without its file
  }

  const buf = Buffer.from(code, 'utf8');
  const [gz, br] = await Promise.all([
    gzip(buf, { level: 9 }),
    brotli(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }),
  ]);
  const gzRatio = buf.length ? gz.length / buf.length : 0;
  const brRatio = buf.length ? br.length / buf.length : 0;

  const bySource = attributeBytes(code, map.mappings);
  const chunk = path.relative(report.root, jsFile).replace(/\\/g, '/');
  const perPkg = new Map<string, number>();
  const modules: ModuleInChunk[] = [];
  for (const [src, bytes] of bySource) {
    const source = src === UNMAPPED ? '' : withRoot(map, map.sources[src] ?? '');
    const pkg = src === UNMAPPED ? UNKNOWN : packageFromPath(source) ?? APP;
    const key = moduleKey(source);
    if (key && bytes > 0) report.modules.set(key, (report.modules.get(key) ?? 0) + bytes);
    perPkg.set(pkg, (perPkg.get(pkg) ?? 0) + bytes);
    if (bytes <= 0) continue;
    if (src === UNMAPPED) { modules.push({ id: UNKNOWN, pkg, bytes }); continue; }
    const { id, file } = resolveSource(report.root, mapFile, source);
    modules.push({ id, file, pkg, bytes, copy: pkg === APP ? undefined : copyDir(id, pkg) });
  }
  modules.sort((a, b) => b.bytes - a.bytes);
  report.chunks.push({ file: chunk, minified: buf.length, gzip: gz.length, brotli: br.length, modules });
  for (const [pkg, bytes] of perPkg) {
    let entry = report.packages.get(pkg);
    if (!entry) { entry = { minified: 0, gzip: 0, brotli: 0, chunks: [] }; report.packages.set(pkg, entry); }
    entry.minified += bytes;
    entry.gzip += bytes * gzRatio;
    entry.brotli += bytes * brRatio;
    entry.chunks.push(chunk);
  }
  report.files++;
  report.builtAt = Math.max(report.builtAt, mtime);
  report.total.minified += buf.length;
  report.total.gzip += gz.length;
  report.total.brotli += br.length;
}

function withRoot(map: RawMap, source: string): string {
  return map.sourceRoot ? `${map.sourceRoot.replace(/\/?$/, '/')}${source}` : source;
}
