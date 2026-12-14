import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { scanImports } from './scanImports';
import { parseBareSpecifier } from './specifier';

/**
 * Editor-free project helpers: find build source maps and index who imports
 * what. Used by the MCP server, which runs outside VS Code.
 */

export const DEFAULT_MAP_GLOBS = [
  'dist/**/*.js.map',
  'build/**/*.js.map',
  'out/**/*.js.map',
  '.next/static/**/*.js.map',
  '.output/public/**/*.js.map',
  '.svelte-kit/output/client/**/*.js.map',
];

export const SOURCE_EXTENSIONS = /\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts|vue|svelte|astro)$/;
/** Folders that never hold your own source. */
export const NOT_SOURCE = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.output', '.svelte-kit', 'coverage', '.turbo', '.cache']);

/** Glob to RegExp, for the subset used in settings: `**`, `*`, `?`, `{a,b}`. Paths use forward slashes. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') re += '(?:';
    else if (c === '}') re += ')';
    else if (c === ',') re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Files under `dir` (relative paths, forward slashes), skipping folders `skip` rejects. */
export async function walk(dir: string, accept: (rel: string) => boolean, skip: (name: string) => boolean, limit = 20000): Promise<string[]> {
  const out: string[] = [];
  let seen = 0;
  const visit = async (rel: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (++seen > limit) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!skip(e.name)) await visit(r); }
      else if (e.isFile() && accept(r)) out.push(r);
    }
  };
  await visit('');
  return out.sort();
}

/** Absolute paths of the build's source maps under `root`. */
export async function findSourceMaps(root: string, globs = DEFAULT_MAP_GLOBS): Promise<string[]> {
  const found = new Set<string>();
  await Promise.all(globs.map(async (glob) => {
    // Only walk the fixed part of the pattern (`dist/` for `dist/**/*.js.map`).
    const parts = glob.split('/');
    const fixed: string[] = [];
    for (const p of parts) { if (/[*?{]/.test(p)) break; fixed.push(p); }
    const base = fixed.join('/');
    const re = globToRegExp(glob);
    const files = await walk(path.join(root, base), (rel) => re.test(base ? `${base}/${rel}` : rel), (name) => name === 'node_modules');
    for (const f of files) found.add(path.join(root, base, f));
  }));
  return [...found].sort();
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
    try { text = await fs.readFile(file, 'utf8'); } catch { return; }
    if (text.length > 2_000_000) return;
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
      seen.add(bare.pkg);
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
