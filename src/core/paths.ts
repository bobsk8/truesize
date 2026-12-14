import { promises as fs } from 'node:fs';
import * as path from 'node:path';

/**
 * Path checks for values that come from untrusted places: source maps, webview
 * messages, MCP arguments, workspace settings.
 */

/** True when `file` is `root` itself or lives under it. Purely lexical: `..` is resolved, links are not followed. */
export function isInside(root: string, file: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Like isInside, but for what is really on disk: links (symlinks, junctions) are
 * resolved on both sides, so a link inside the folder that points out of it does
 * not count as inside. False for anything that does not exist.
 */
export async function realInside(boundary: string, file: string): Promise<boolean> {
  if (!isInside(boundary, file)) return false;
  try {
    const [b, f] = await Promise.all([fs.realpath(boundary), fs.realpath(file)]);
    return isInside(b, f);
  } catch {
    return false;
  }
}

/** Reads a text file that really lies inside `boundary` and is at most `maxBytes` long; undefined otherwise. */
export async function readInside(boundary: string, file: string, maxBytes: number): Promise<string | undefined> {
  try {
    if (!(await realInside(boundary, file))) return undefined;
    if ((await fs.stat(file)).size > maxBytes) return undefined;
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** Cuts a `?query` or `#hash` off a path. Linear on any input (a regex with `.*$` is not, on text with line breaks). */
export function stripQuery(p: string): string {
  const at = p.search(/[?#]/);
  return at < 0 ? p : p.slice(0, at);
}

/** A glob from settings is safe when it stays inside the folder it is relative to. */
export function isSafeGlob(glob: string): boolean {
  if (typeof glob !== 'string' || !glob.trim() || glob.length > 300) return false;
  const g = glob.replace(/\\/g, '/');
  if (g.startsWith('/') || /^[a-zA-Z]:/.test(g) || g.startsWith('~')) return false;
  return !g.split('/').includes('..');
}

/**
 * Everything a reader cannot see. The whole Unicode "Other" category: control
 * characters, format characters (zero-width, bidirectional, the invisible "tag"
 * block used to smuggle text past a human), private use, unassigned, lone
 * surrogates. Plus the characters outside it that render as nothing: variation
 * selectors and blank "filler" letters. Built from code points so this file
 * holds none of them.
 */
const BLANK = [[0x34f, 0x34f], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x3164, 0x3164], [0xffa0, 0xffa0], [0xfe00, 0xfe0f], [0xe0100, 0xe01ef]];
const INVISIBLE = new RegExp(`[\\p{C}${BLANK.map(([from, to]) => `\\u{${from.toString(16)}}-\\u{${to.toString(16)}}`).join('')}]`, 'gu');

/**
 * Text read from the project (package names, versions, file paths) made safe to
 * show to a person or hand to an AI agent: one line, nothing invisible, bounded
 * length. It limits what a hostile name can do (no second line, no hidden
 * text); it cannot make the visible words of a name harmless.
 */
export function clean(text: unknown, max = 200): string {
  const s = String(text ?? '')
    .replace(INVISIBLE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  // Never end on half of a surrogate pair.
  return `${(cut.charCodeAt(cut.length - 1) & 0xfc00) === 0xd800 ? cut.slice(0, -1) : cut}…`;
}

/** npm package name, as the registry allows it. */
export function isPackageName(name: string): boolean {
  return typeof name === 'string' && name.length <= 214 && /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(name);
}

/**
 * One argument for a command line the user will paste into a terminal. POSIX
 * shells: single quotes, where nothing is expanded. Windows: double quotes,
 * the only form both cmd and PowerShell accept; a path with a character those
 * shells would expand is refused (undefined) rather than quoted wrongly.
 */
export function shellArg(text: string, windows: boolean): string | undefined {
  if (/[\u0000-\u001f]/.test(text)) return undefined;
  if (!windows) return `'${text.replace(/'/g, `'\\''`)}'`;
  return /["%$`^&|<>!]/.test(text) ? undefined : `"${text}"`;
}

/** Escapes text for VS Code Markdown (hover, tooltips), so names and error messages render literally. */
export function mdEscape(text: string): string {
  return clean(text, 400)
    .replace(/[\\`*_{}[\]()#+\-!|<>&$~@]/g, '\\$&')
    // Bare URLs and www. names would be turned into links by the renderer.
    .replace(/:\/\//g, ':\\/\\/')
    .replace(/\bwww\./gi, 'www\\.');
}
