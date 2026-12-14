import { stripQuery } from './paths';
import { builtinModules } from 'node:module';

const BUILTINS = new Set(builtinModules);

export interface BareSpecifier {
  /** npm package name, e.g. `lodash` or `@scope/pkg`. */
  pkg: string;
  /** Subpath after the package name, e.g. `/debounce` (empty for the root). */
  subpath: string;
}

/**
 * Splits a bare specifier into package + subpath. Returns null for anything that
 * is not an installable npm package: relative/absolute paths, URLs, Node
 * built-ins, `#imports`, and common path aliases such as `@/` or `~/`.
 */
export function parseBareSpecifier(spec: string): BareSpecifier | null {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#') || spec.startsWith('~')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec)) return null; // node:, http:, data:, virtual:, file:, C:\
  if (spec.length > 500 || spec.includes('\\')) return null;
  const parts = spec.split('/');
  let pkg: string;
  let rest: string[];
  if (spec.startsWith('@')) {
    if (parts.length < 2 || parts[0].length < 2 || !parts[1]) return null; // `@/x` alias, `@scope` alone
    pkg = `${parts[0]}/${parts[1]}`;
    rest = parts.slice(2);
  } else {
    pkg = parts[0];
    rest = parts.slice(1);
  }
  if (!/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(pkg)) return null;
  if (BUILTINS.has(pkg) || BUILTINS.has(spec)) return null;
  // `pkg/../../x` is a path out of the package, not a file of it: never resolved.
  if (rest.some((part) => part === '..' || part === '.')) return null;
  return { pkg, subpath: rest.length ? `/${rest.join('/')}` : '' };
}

/**
 * Package that owns a file, judged by the last `node_modules/` segment of its
 * path. Works for npm, yarn, pnpm (`.pnpm/x@1/node_modules/x`) and webpack-style
 * source paths (`webpack://app/./node_modules/x/y.js`). Returns null for
 * first-party code.
 */
export function packageFromPath(path: string): string | null {
  const p = path.replace(/\\/g, '/');
  const idx = p.lastIndexOf('node_modules/');
  if (idx < 0) return null;
  const rest = p.slice(idx + 'node_modules/'.length).split('/');
  if (!rest[0]) return null;
  if (rest[0].startsWith('@')) return rest[1] ? `${rest[0]}/${rest[1]}` : null;
  return rest[0];
}

/**
 * Install-independent identity of a package module: the path after the last
 * `node_modules/`, e.g. `lodash/debounce.js`. Lets an estimate and a real build
 * be compared module by module, whatever the package manager or bundler.
 * Returns null for first-party code.
 */
export function moduleKey(path: string): string | null {
  const p = stripQuery(path.replace(/\\/g, '/'));
  const idx = p.lastIndexOf('node_modules/');
  if (idx < 0) return null;
  const key = p.slice(idx + 'node_modules/'.length);
  return key && !key.startsWith('.') ? key : null;
}
