import { isPackageName } from './paths';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

export interface PackageInfo {
  name: string;
  version: string;
  dir: string;
  /** peerDependencies: shared with the host app, so not charged to this import. */
  peers: string[];
  /** When this copy was installed (package.json mtime). Lets us spot a build older than the install. */
  installedAt: number;
  /**
   * Entry files by package.json field, relative to the package ("main", "module",
   * "jsnext:main"). Bundlers disagree on which one wins; absent when the package
   * has an "exports" map, which they all follow.
   */
  entries?: Partial<Record<EntryField, string>>;
}

export const ENTRY_FIELDS = ['module', 'jsnext:main', 'main'] as const;
export type EntryField = typeof ENTRY_FIELDS[number];

function entriesOf(json: Record<string, any>): PackageInfo['entries'] {
  if (json.exports !== undefined) return undefined;
  const out: NonNullable<PackageInfo['entries']> = {};
  for (const field of ENTRY_FIELDS) {
    const value = json[field];
    if (typeof value !== 'string' || value.length > 300) continue;
    const rel = path.posix.normalize(value.replace(/\\/g, '/')).replace(/^\.\//, '');
    if (rel && !rel.startsWith('..') && !rel.startsWith('/')) out[field] = rel;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Finds the installed copy of `pkg` that Node-style resolution would pick from
 * `fromDir` (walking up node_modules folders). Reads only package.json, so it
 * works even when the package's `exports` map hides package.json.
 */
export class PackageResolver {
  private cache = new Map<string, Promise<PackageInfo | null>>();

  resolve(fromDir: string, pkg: string): Promise<PackageInfo | null> {
    // A name becomes a path segment below: only real package names get that far.
    if (!isPackageName(pkg)) return Promise.resolve(null);
    const key = `${fromDir}\0${pkg}`;
    let hit = this.cache.get(key);
    if (!hit) {
      hit = this.lookup(fromDir, pkg);
      this.cache.set(key, hit);
    }
    return hit;
  }

  /** Call when installs may have changed (lockfile edits). */
  clear(): void {
    this.cache.clear();
  }

  private async lookup(fromDir: string, pkg: string): Promise<PackageInfo | null> {
    let dir = path.resolve(fromDir);
    for (;;) {
      const candidate = path.join(dir, 'node_modules', ...pkg.split('/'));
      const json = await readJson(path.join(candidate, 'package.json'));
      if (json && typeof json.version === 'string') {
        let realDir = candidate;
        try { realDir = await fs.realpath(candidate); } catch { /* keep symlink path */ }
        let installedAt = 0;
        try { installedAt = (await fs.stat(path.join(candidate, 'package.json'))).mtimeMs; } catch { /* unknown */ }
        return {
          name: pkg,
          version: json.version,
          dir: realDir,
          peers: Object.keys(json.peerDependencies ?? {}).filter((p) => p !== pkg),
          installedAt,
          entries: entriesOf(json),
        };
      }
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
}

async function readJson(file: string): Promise<Record<string, any> | null> {
  try {
    if ((await fs.stat(file)).size > 2 * 1024 * 1024) return null;
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}
