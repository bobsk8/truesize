import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import { attributeLines, decodeLines, flattenSections, UNMAPPED, type MapSection, type SegmentLines } from './sourcemap';
import { isInside, isPackageName, readInside, realInside, stripQuery } from './paths';
import { moduleKey, packageFromPath } from './specifier';
import { Limiter } from './limiter';

const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);

export const APP = '(your code)';
export const UNKNOWN = '(unmapped)';

/** Files bigger than this are skipped with a warning: a hostile or broken build must not exhaust memory. */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
/** No bundler writes a source path this long; a longer one is counted but not named. */
const MAX_SOURCE_CHARS = 4096;
/** One queue for every project: a workspace with many builds does not multiply the load. */
const QUEUE = new Limiter(4);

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
  /** The project the build belongs to: paths in the report are relative to it. */
  root: string;
  /** The trusted folder (workspace folder). Nothing outside it is ever read, whatever a source map says. */
  boundary: string;
  /** `boundary` with links resolved, when that is another path: bundlers write the real one into source maps. */
  realBoundary?: string;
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
  sections?: MapSection[];
}

export interface AnalyzeOptions {
  /** Folder that bounds every read. Defaults to `root`. In a monorepo it is the workspace folder, so hoisted node_modules are reachable. */
  boundary?: string;
}

/**
 * Builds a per-package report from emitted JS files and their `.map` files.
 * `mapFiles` are absolute paths to `*.js.map` files.
 */
export async function analyzeBuild(root: string, mapFiles: string[], opts: AnalyzeOptions = {}): Promise<BuildReport> {
  root = path.resolve(root);
  const boundary = opts.boundary && isInside(opts.boundary, root) ? path.resolve(opts.boundary) : root;
  const report: BuildReport = {
    root, boundary, builtAt: 0, files: 0, total: { minified: 0, gzip: 0, brotli: 0 }, packages: new Map(), modules: new Map(), chunks: [], copies: new Map(), dependents: new Map(), warnings: [],
  };
  const real = await fs.realpath(boundary).catch(() => boundary);
  if (path.relative(boundary, real) !== '') report.realBoundary = real;
  await Promise.all(mapFiles.map((mapFile) => QUEUE.run(async () => {
    if (!(await realInside(boundary, mapFile))) return; // never follow a path, or a link, out of the workspace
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
    for (let i = 0; i < 3 && isInside(report.root, d) && d !== report.root; i++) { dirs.add(d); d = path.dirname(d); }
  }
  const referenced = new Set<string>();
  let pages = 0;
  for (const dir of dirs) {
    let names: string[];
    try { names = await fs.readdir(dir); } catch { continue; }
    for (const name of names.filter((n) => n.endsWith('.html'))) {
      const htmlText = await readInside(report.boundary, path.join(dir, name), MAX_HTML_BYTES);
      if (htmlText === undefined) continue;
      pages++;
      for (const m of htmlText.matchAll(/(?:src|href)\s*=\s*["']([^"']+\.[cm]?js)(?:[?#][^"']*)?["']/g)) referenced.add(path.basename(m[1]));
    }
  }
  if (!pages) return;
  for (const c of report.chunks) c.loading = referenced.has(path.basename(c.file)) ? 'initial' : 'lazy';
}

/** The manifest of an installed copy, read only when it lies inside the trusted boundary. */
async function readManifest(report: BuildReport, copy: string): Promise<Record<string, any> | undefined> {
  const file = path.resolve(report.root, copy, 'package.json');
  const text = await readInside(report.boundary, file, MAX_MANIFEST_BYTES);
  if (text === undefined) return undefined;
  try {
    const json = JSON.parse(text);
    return json && typeof json === 'object' ? json : undefined;
  } catch {
    return undefined; // not on disk any more
  }
}

/** What the page downloads before it can run: the chunks an HTML file loads. Undefined when the build has no HTML. */
export function firstLoadOf(report: BuildReport): { minified: number; gzip: number; brotli: number } | undefined {
  if (!report.chunks.some((c) => c.loading)) return undefined;
  const out = { minified: 0, gzip: 0, brotli: 0 };
  for (const c of report.chunks) {
    if (c.loading !== 'initial') continue;
    out.minified += c.minified; out.gzip += c.gzip; out.brotli += c.brotli;
  }
  return out;
}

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
      const manifest = await readManifest(report, dir);
      if (!manifest) continue;
      const deps = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
      for (const dep of Object.keys(deps)) {
        if (dep === pkg || !dirs.has(dep)) continue; // only what actually ships
        (dependents.get(dep) ?? dependents.set(dep, new Set()).get(dep)!).add(pkg);
      }
    }
  }));
  for (const [dep, set] of dependents) report.dependents.set(dep, [...set].sort());
}

/** Packages bundled from more than one install directory (two versions, or the same one twice). */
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
      const version = (await readManifest(report, dir))?.version;
      versions.set(dir, typeof version === 'string' ? version : undefined);
    }
    report.copies.set(pkg, versions);
  }
}

/** Where a source map's source lives: an absolute file, or a virtual module. */
export function resolveSource(root: string, mapFile: string, source: string, link?: { real: string; opened: string }): { id: string; file?: string } {
  if (!source) return { id: '' };
  let file: string | undefined;
  if (source.includes('\0')) return { id: source.replace(/\0/g, '') };
  if (/^[a-zA-Z]:[\\/]/.test(source) || source.startsWith('/')) file = path.resolve(source);
  else if (/^webpack:\/\/[^/]*\//.test(source)) file = path.resolve(root, stripQuery(source.replace(/^webpack:\/\/[^/]*\//, '')));
  else if (source.startsWith('file://')) file = fileURLToPath(source);
  else if (/^[a-zA-Z][\w+.-]*:/.test(source)) return { id: source };
  else file = path.resolve(path.dirname(mapFile), stripQuery(source));
  // The workspace was opened through a link: name the file under the folder that was opened, not the real one.
  if (link && !isInside(link.opened, file) && isInside(link.real, file)) file = path.join(link.opened, path.relative(link.real, file));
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
  if ((await fs.stat(mapFile)).size > MAX_FILE_BYTES) {
    report.warnings.push(`${path.basename(mapFile)}: skipped, larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
    return;
  }
  const map = JSON.parse(await fs.readFile(mapFile, 'utf8')) as RawMap;
  if (!map || typeof map !== 'object') return;
  let sources: string[];
  let lines: SegmentLines;
  if (Array.isArray(map.sections)) {
    ({ sources, lines } = flattenSections(map.sections));
  } else if (typeof map.mappings === 'string' && Array.isArray(map.sources)) {
    sources = map.sources.map((s) => withRoot(map, String(s ?? '')));
    lines = decodeLines(map.mappings);
  } else {
    return;
  }

  const jsFile = mapFile.endsWith('.map') ? mapFile.slice(0, -4) : path.resolve(path.dirname(mapFile), map.file ?? '');
  if (!/\.[cm]?js$/.test(jsFile)) return; // CSS maps etc.
  let code: string;
  let mtime: number;
  try {
    if (!(await realInside(report.boundary, jsFile))) return;
    const stat = await fs.stat(jsFile);
    if (stat.size > MAX_FILE_BYTES) { report.warnings.push(`${path.basename(jsFile)}: skipped, larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`); return; }
    [code, mtime] = [await fs.readFile(jsFile, 'utf8'), stat.mtimeMs];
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

  const bySource = attributeLines(code, lines);
  const chunk = path.relative(report.root, jsFile).replace(/\\/g, '/');
  const perPkg = new Map<string, number>();
  const modules: ModuleInChunk[] = [];
  for (const [src, bytes] of bySource) {
    const raw = src === UNMAPPED ? '' : sources[src] ?? '';
    const named = packageFromPath(raw);
    // A source no bundler writes (absurdly long, or under a "package" whose name cannot be one) is
    // counted with the bundler's own output: its text is never shown, resolved or handed to an agent.
    const unmapped = src === UNMAPPED || raw.length > MAX_SOURCE_CHARS || (named !== null && !isPackageName(named));
    const source = unmapped ? '' : raw;
    const pkg = unmapped ? UNKNOWN : named ?? APP;
    const key = moduleKey(source);
    if (key && bytes > 0) report.modules.set(key, (report.modules.get(key) ?? 0) + bytes);
    perPkg.set(pkg, (perPkg.get(pkg) ?? 0) + bytes);
    if (bytes <= 0) continue;
    if (unmapped) { modules.push({ id: UNKNOWN, pkg, bytes }); continue; }
    const { id, file } = resolveSource(report.root, mapFile, source, report.realBoundary ? { real: report.realBoundary, opened: report.boundary } : undefined);
    // A source outside the workspace keeps its name for display, but is never opened or read.
    modules.push({ id, file: file && isInside(report.boundary, file) ? file : undefined, pkg, bytes, copy: pkg === APP ? undefined : copyDir(id, pkg) });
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
