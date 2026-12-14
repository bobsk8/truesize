import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { isInside, isSafeGlob, readInside } from './paths';
import { scanImports } from './scanImports';
import { parseBareSpecifier } from './specifier';

/**
 * Editor-free project helpers: find build source maps, split a workspace into
 * projects (monorepo), and index who imports what.
 */

/** Folders bundlers write client builds to. Matched at any depth, so builds inside a monorepo are found. */
export const DEFAULT_MAP_GLOBS = [
  '**/dist/**/*.js.map',
  '**/build/**/*.js.map',
  '**/out/**/*.js.map',
  '**/.next/static/**/*.js.map',
  '**/.output/public/**/*.js.map',
  '**/.svelte-kit/output/client/**/*.js.map',
];

/** Names of build output folders: a package.json inside one (Next.js writes `.next/package.json`) is not a project. */
const OUTPUT_DIRS = new Set(['dist', 'build', 'out', '.next', '.output', '.svelte-kit']);

export const SOURCE_EXTENSIONS = /\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts|vue|svelte|astro)$/;
/** Folders that never hold your own source. */
export const NOT_SOURCE = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.output', '.svelte-kit', 'coverage', '.turbo', '.cache']);

/** Glob to RegExp, for the subset used in settings: `**`, `*`, `?`, `{a,b}`. Paths use forward slashes. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') { re += '(?:'; depth++; }
    else if (c === '}' && depth > 0) { re += ')'; depth--; }
    else if (c === ',' && depth > 0) re += '|';
    else re += c.replace(/[.+^$()|[\]\\{},]/g, '\\$&');
  }
  re += ')'.repeat(depth); // an unclosed `{` must not produce an invalid pattern
  return new RegExp(`^${re}$`);
}

/** Files under `dir` (relative paths, forward slashes), skipping folders `skip` rejects. Stops after `limit` entries. */
export async function walk(dir: string, accept: (rel: string) => boolean, skip: (name: string) => boolean, limit = 20000): Promise<string[]> {
  const out: string[] = [];
  let seen = 0;
  const visit = async (rel: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (++seen > limit) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      // Symbolic links are not followed: a link must not lead the walk out of the project.
      if (e.isDirectory()) { if (!skip(e.name)) await visit(r); }
      else if (e.isFile() && accept(r)) out.push(r);
    }
  };
  await visit('');
  return out.sort();
}

/** Absolute paths of the build's source maps under `root`. Unsafe globs (absolute, or with `..`) are ignored. */
export async function findSourceMaps(root: string, globs = DEFAULT_MAP_GLOBS): Promise<string[]> {
  const found = new Set<string>();
  // Group patterns by the folder they start in, so each folder is walked once.
  const byBase = new Map<string, RegExp[]>();
  for (const glob of globs.filter(isSafeGlob)) {
    const fixed: string[] = [];
    for (const p of glob.replace(/\\/g, '/').split('/')) { if (/[*?{]/.test(p)) break; fixed.push(p); }
    const base = fixed.join('/');
    (byBase.get(base) ?? byBase.set(base, []).get(base)!).push(globToRegExp(glob.replace(/\\/g, '/')));
  }
  await Promise.all([...byBase].map(async ([base, patterns]) => {
    const files = await walk(
      path.join(root, base),
      (rel) => { const full = base ? `${base}/${rel}` : rel; return patterns.some((re) => re.test(full)); },
      (name) => name === 'node_modules' || name === '.git',
      200_000,
    );
    for (const f of files) found.add(path.join(root, base, f));
  }));
  return [...found].sort();
}

/**
 * The project a source map belongs to: the nearest folder with a package.json,
 * looking up from the build output folder and never above `boundary`.
 */
export async function projectRootFor(boundary: string, mapFile: string, hasManifest = manifestProbe()): Promise<string> {
  const top = path.resolve(boundary);
  if (!isInside(top, mapFile)) return top;
  const parts = path.relative(top, path.dirname(path.resolve(mapFile))).split(path.sep).filter(Boolean);
  // Start above the build output folder: what it contains is generated, not a project.
  const out = parts.findIndex((p) => OUTPUT_DIRS.has(p));
  let depth = out >= 0 ? out : parts.length;
  for (; depth > 0; depth--) {
    const dir = path.join(top, ...parts.slice(0, depth));
    if (await hasManifest(dir)) return dir;
  }
  return top;
}

/** Memoised "does this folder have a package.json". */
export function manifestProbe(): (dir: string) => Promise<boolean> {
  const cache = new Map<string, Promise<boolean>>();
  return (dir) => {
    let hit = cache.get(dir);
    if (!hit) {
      hit = fs.stat(path.join(dir, 'package.json')).then((s) => s.isFile(), () => false);
      cache.set(dir, hit);
    }
    return hit;
  };
}

/** Splits source maps by project: project root → its maps. One entry for a plain app, several in a monorepo. */
export async function groupByProject(boundary: string, mapFiles: string[]): Promise<Map<string, string[]>> {
  const probe = manifestProbe();
  const groups = new Map<string, string[]>();
  const roots = await Promise.all(mapFiles.map((f) => projectRootFor(boundary, f, probe)));
  mapFiles.forEach((f, i) => { (groups.get(roots[i]) ?? groups.set(roots[i], []).get(roots[i])!).push(f); });
  return new Map([...groups].sort(([a], [b]) => a.localeCompare(b)));
}

/** Among `roots`, the innermost one that contains `file`. */
export function innermostRoot(roots: Iterable<string>, file: string): string | undefined {
  let best: string | undefined;
  for (const r of roots) if (isInside(r, file) && (!best || r.length > best.length)) best = r;
  return best;
}

/** `name` from a project's package.json, else its folder name. */
export async function projectName(root: string): Promise<string> {
  try {
    const name = JSON.parse((await readInside(root, path.join(root, 'package.json'), 1024 * 1024)) ?? 'null')?.name;
    if (typeof name === 'string' && name.trim()) return name.trim();
  } catch { /* no manifest */ }
  return path.basename(root);
}

export interface Importer {
  /** Path relative to the project root, forward slashes. */
  rel: string;
  file: string;
  /** 0-based line. */
  line: number;
}

/** Every bare import in `files` (absolute paths), by package: one entry per file. */
export async function indexImporters(root: string, files: string[]): Promise<Map<string, Importer[]>> {
  const index = new Map<string, Importer[]>();
  await Promise.all(files.map(async (file) => {
    let text: string;
    try {
      if ((await fs.stat(file)).size > 2_000_000) return;
      text = await fs.readFile(file, 'utf8');
    } catch { return; }
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
    const lineOf = (offset: number) => {
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1; }
      return lo;
    };
    const seen = new Set<string>();
    for (const ref of scanImports(text)) {
      if (ref.typeOnly) continue;
      const bare = parseBareSpecifier(ref.specifier);
      if (!bare || seen.has(bare.pkg)) continue;
      seen.add(bare.pkg); // one entry per file is enough to find it
      const list = index.get(bare.pkg) ?? index.set(bare.pkg, []).get(bare.pkg)!;
      list.push({ rel: path.relative(root, file).replace(/\\/g, '/'), file, line: lineOf(ref.start) });
    }
  }));
  for (const list of index.values()) list.sort((a, b) => a.rel.localeCompare(b.rel));
  return index;
}

/** Your source files under `root` (absolute paths). */
export async function findSourceFiles(root: string, limit = 4000): Promise<string[]> {
  const files = await walk(root, (rel) => SOURCE_EXTENSIONS.test(rel) && !rel.endsWith('.d.ts'), (name) => NOT_SOURCE.has(name) || name.startsWith('.'));
  return files.slice(0, limit).map((f) => path.join(root, f));
}
