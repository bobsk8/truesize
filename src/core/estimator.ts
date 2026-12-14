import * as esbuild from 'esbuild';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { builtinModules } from 'node:module';
import { readFileSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import type { ImportRef } from './scanImports';
import { Limiter, TimeoutError, withTimeout } from './limiter';
import { moduleKey, packageFromPath } from './specifier';
import { isInside } from './paths';

const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);
const BUILTINS = new Set(builtinModules);
/** esbuild reports metafile paths relative to its working directory: pin it, so they can always be resolved back. */
const WORKDIR = process.cwd();

/** Bump when the measuring method changes, so cached numbers are recomputed. */
export const ENGINE_VERSION = 5;

export type Platform = 'browser' | 'node';

export interface Sizes {
  minified: number;
  gzip: number;
  brotli: number;
}

export interface Measurement extends Sizes {
  platform: Platform;
  /** Biggest contributors to the output, by package (the measured package included). */
  composition: Array<{ pkg: string; bytes: number }>;
  /** Bytes per package module (see `moduleKey`), to compare against what a build already ships. */
  modules: Record<string, number>;
}

export type EstimateResult =
  | { ok: true; m: Measurement }
  | { ok: false; reason: 'unresolved' | 'error' | 'timeout'; message: string };

export interface EstimateRequest {
  ref: ImportRef;
  pkg: string;
  version: string;
  /** Directory of the importing file: resolution starts here, like your bundler's. */
  resolveDir: string;
  /** Packages treated as shared with the app and left out of the cost. */
  externals: string[];
  platform: Platform | 'auto';
  /** The package.json entry field the project's bundler uses for this package, when it is not esbuild's own choice. */
  entryField?: 'module' | 'jsnext:main' | 'main';
  /** Which installed copy this is (folder + install time): the same name and version elsewhere is measured on its own. */
  identity?: string;
  /** Workspace folder. With it, a bundle that pulls in a file from outside it (and outside any node_modules) is not reported. */
  boundary?: string;
}

/**
 * The virtual entry module whose bundle size equals the cost of the import.
 * Names are re-exported (not just imported) so tree-shaking keeps exactly what
 * the import statement uses, nothing more and nothing less.
 */
export function entryFor(ref: ImportRef): string {
  const spec = JSON.stringify(ref.specifier);
  if (ref.kind === 'side-effect') return `import ${spec};`;
  if (ref.usesAll) return `import * as __m from ${spec};\nexport { __m };`;
  const parts: string[] = [];
  if (ref.usesDefault) parts.push('default as __d');
  ref.names.forEach((name, i) => {
    const exported = /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
    parts.push(`${exported} as __n${i}`);
  });
  if (!parts.length) return `import ${spec};`;
  return `export { ${parts.join(', ')} } from ${spec};`;
}

/** Stable cache key: same package version + same usage = same size. */
export function cacheKey(req: EstimateRequest): string {
  return [
    ENGINE_VERSION, esbuild.version, req.pkg, req.version, req.platform,
    [...req.externals].sort().join(','), entryFor(req.ref), req.identity ?? '', req.entryField ?? '',
  ].join('|');
}

const ENTRY = '<truesize-entry>.js';

/**
 * The bundle without its trailing `export{…}`, which only exists to keep the
 * used bindings alive. Looks at the last few `export` keywords only, so its
 * cost does not depend on what a package puts in its strings.
 */
export function withoutTrailingExport(js: string): string {
  let at = js.length;
  for (let tries = 0; tries < 8; tries++) {
    at = js.lastIndexOf('export', at - 1);
    if (at < 0) break;
    if (/^export\s*\{[^}]*\};?\s*$/.test(js.slice(at))) return js.slice(0, at);
    if (at === 0) break;
  }
  return js;
}

/** Inputs of a bundle that are neither in a node_modules folder nor inside the workspace. */
export function outsideInputs(metafile: esbuild.Metafile, boundary: string): string[] {
  return Object.keys(metafile.inputs)
    .filter((key) => key !== ENTRY && !key.startsWith('<'))
    .map((key) => nodePath.resolve(WORKDIR, key.replace(/^\(disabled\):/, '')))
    .filter((file) => !/[\\/]node_modules[\\/]/.test(file) && !isInside(boundary, file));
}

export interface EstimatorOptions {
  concurrency?: number;
  timeoutMs?: number;
}

export class Estimator {
  private limiter: Limiter;
  private timeoutMs: number;
  private inFlight = new Map<string, Promise<EstimateResult>>();

  constructor(opts: EstimatorOptions = {}) {
    this.limiter = new Limiter(opts.concurrency ?? 2);
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  /** De-duplicates identical concurrent requests. */
  estimate(req: EstimateRequest, key = cacheKey(req)): Promise<EstimateResult> {
    let p = this.inFlight.get(key);
    if (!p) {
      p = this.limiter.run(() => this.measureWithFallback(req)).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, p);
    }
    return p;
  }

  private async measureWithFallback(req: EstimateRequest): Promise<EstimateResult> {
    const first: Platform = req.platform === 'node' ? 'node' : 'browser';
    const r = await this.measure(req, first);
    if (!r.ok && req.platform === 'auto' && first === 'browser' && r.needsNode) {
      return this.measure(req, 'node');
    }
    return r;
  }

  private async measure(req: EstimateRequest, platform: Platform): Promise<EstimateResult & { needsNode?: boolean }> {
    const external = req.externals.flatMap((p) => [p, `${p}/*`]);
    try {
      // A context, not a one-off build: a measurement that times out is cancelled instead of left running.
      const ctx = await esbuild.context({
          stdin: { contents: entryFor(req.ref), resolveDir: req.resolveDir, sourcefile: ENTRY, loader: 'js' },
          // Packages are measured as published. The workspace's tsconfig.json (its `paths` could
          // point an import at any file on disk) is not consulted.
          tsconfigRaw: '{}',
          // Measure the same entry file the project's own build ships.
          ...(req.entryField ? { mainFields: [req.entryField, ...(platform === 'node' ? ['main', 'module'] : ['browser', 'module', 'main'])] } : {}),
          absWorkingDir: WORKDIR,
          bundle: true,
          write: false,
          outdir: 'out',
          format: 'esm',
          platform,
          target: 'es2020',
          minify: true,
          treeShaking: true,
          metafile: true,
          legalComments: 'none',
          logLevel: 'silent',
          external,
          define: { 'process.env.NODE_ENV': '"production"' },
          conditions: ['production'],
          // Assets do not count towards JavaScript cost; keep them from failing the build.
          loader: {
            '.css': 'empty', '.scss': 'empty', '.sass': 'empty', '.less': 'empty',
            '.png': 'empty', '.jpg': 'empty', '.jpeg': 'empty', '.gif': 'empty', '.webp': 'empty', '.avif': 'empty',
            '.svg': 'empty', '.ico': 'empty', '.woff': 'empty', '.woff2': 'empty', '.ttf': 'empty', '.eot': 'empty',
            '.node': 'empty', '.wasm': 'empty',
          },
      });
      let result: Awaited<ReturnType<typeof ctx.rebuild>>;
      try {
        result = await withTimeout(ctx.rebuild(), this.timeoutMs);
      } catch (err) {
        if (err instanceof TimeoutError) void ctx.cancel().catch(() => undefined);
        throw err;
      } finally {
        void ctx.dispose().catch(() => undefined);
      }
      if (req.boundary && outsideInputs(result.metafile!, req.boundary).length) {
        return { ok: false, reason: 'error', message: 'It imports a file outside the workspace and node_modules; TrueSize does not measure those.' };
      }
      const js = result.outputFiles!.filter((f) => f.path.endsWith('.js')).map((f) => f.text).join('');
      const buf = Buffer.from(withoutTrailingExport(js).trimEnd(), 'utf8');
      const [gz, br] = await Promise.all([
        gzip(buf, { level: 9 }),
        brotli(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }),
      ]);
      // Count only bytes that come from package modules. Bundler glue (CommonJS
      // wrappers, interop helpers) differs per bundler and is paid once per app,
      // so the build-side numbers exclude it too: both sides then agree.
      const parts = composition(result.metafile!, req.pkg);
      const moduleBytes = Math.min(buf.length, parts.reduce((a, c) => a + c.bytes, 0));
      const share = buf.length ? moduleBytes / buf.length : 0;
      return {
        ok: true,
        m: {
          minified: moduleBytes,
          gzip: Math.round(gz.length * share),
          brotli: Math.round(br.length * share),
          platform,
          composition: parts,
          modules: modulesOf(result.metafile!),
        },
      };
    } catch (err: any) {
      const message: string = err?.errors?.[0]?.text ?? err?.message ?? String(err);
      if (err instanceof TimeoutError) return { ok: false, reason: 'timeout', message };
      const missing = /Could not resolve "([^"]+)"/.exec(message)?.[1];
      if (missing && BUILTINS.has(missing.replace(/^node:/, ''))) {
        return { ok: false, reason: 'error', message, needsNode: true };
      }
      return { ok: false, reason: missing === req.ref.specifier ? 'unresolved' : 'error', message };
    }
  }
}

function composition(meta: esbuild.Metafile, self: string): Array<{ pkg: string; bytes: number }> {
  const byPkg = new Map<string, number>();
  for (const out of Object.values(meta.outputs)) {
    for (const [file, info] of Object.entries(out.inputs)) {
      if (file.includes('<truesize-entry>')) continue;
      const pkg = packageFromPath(file) ?? self;
      byPkg.set(pkg, (byPkg.get(pkg) ?? 0) + info.bytesInOutput);
    }
  }
  return [...byPkg].map(([pkg, bytes]) => ({ pkg, bytes })).sort((a, b) => b.bytes - a.bytes);
}

function modulesOf(meta: esbuild.Metafile): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of Object.values(meta.outputs)) {
    for (const [file, info] of Object.entries(o.inputs)) {
      const key = moduleKey(file);
      // A barrel file has no code of its own: what esbuild charges to it is the
      // namespace object it generates, which other bundlers emit unmapped. Leave
      // it out so module-by-module comparison with a real build stays fair.
      if (key && info.bytesInOutput > 0 && !isBarrel(file)) out[key] = (out[key] ?? 0) + info.bytesInOutput;
    }
  }
  return out;
}

const REEXPORT = /\b(?:import|export)\b[^;'"]*?\bfrom\s*(['"])[^'"]*\1\s*;?|\bexport\s*\{[^}]*\}\s*;?|\bimport\s*(['"])[^'"]*\2\s*;?/g;

/** True for a module made only of imports and re-exports (`export * from './x.js'`). */
export function isBarrelSource(code: string): boolean {
  const rest = code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').replace(REEXPORT, '');
  return /^[\s;]*$/.test(rest) && code.trim().length > 0;
}

function isBarrel(file: string): boolean {
  try {
    const full = nodePath.resolve(WORKDIR, file);
    return statSync(full).size < 20_000 && isBarrelSource(readFileSync(full, 'utf8'));
  } catch {
    return false;
  }
}
