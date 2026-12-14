import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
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

export interface BuildReport {
  root: string;
  /** Newest modification time among the analysed files. */
  builtAt: number;
  files: number;
  total: { minified: number; gzip: number; brotli: number };
  packages: Map<string, PackageInBuild>;
  /** Bytes of each package module the build already ships (see `moduleKey`). */
  modules: Map<string, number>;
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
    root, builtAt: 0, files: 0, total: { minified: 0, gzip: 0, brotli: 0 }, packages: new Map(), modules: new Map(), warnings: [],
  };
  const limiter = new Limiter(4);
  await Promise.all(mapFiles.map((mapFile) => limiter.run(async () => {
    try {
      await analyzeOne(mapFile, report);
    } catch (err: any) {
      report.warnings.push(`${path.relative(root, mapFile)}: ${err?.message ?? err}`);
    }
  })));
  return report;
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
  for (const [src, bytes] of bySource) {
    const source = src === UNMAPPED ? '' : withRoot(map, map.sources[src] ?? '');
    const pkg = src === UNMAPPED ? UNKNOWN : packageFromPath(source) ?? APP;
    const key = moduleKey(source);
    if (key && bytes > 0) report.modules.set(key, (report.modules.get(key) ?? 0) + bytes);
    perPkg.set(pkg, (perPkg.get(pkg) ?? 0) + bytes);
  }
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
