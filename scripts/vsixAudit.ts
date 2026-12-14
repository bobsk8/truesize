import { inflateRawSync } from 'node:zlib';

/**
 * Checks what a packaged extension (.vsix, a zip) really contains: only the
 * files on the allowlist, the right esbuild binary for its platform, nothing
 * that looks like source, tests, secrets or source maps.
 */

export interface ZipEntry { name: string; size: number; data: () => Buffer }

/** Lists a zip from its central directory. No dependency, no extraction to disk. */
export function readZip(buf: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a zip file: end of central directory not found.');
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw new Error('Corrupt zip: bad central directory entry.');
    const method = buf.readUInt16LE(at + 10);
    const compressed = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    entries.push({
      name,
      size,
      data: () => {
        const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const raw = buf.subarray(start, start + compressed);
        if (method === 0) return Buffer.from(raw);
        if (method === 8) return inflateRawSync(raw);
        throw new Error(`Unsupported zip compression method ${method} for ${name}.`);
      },
    });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** VS Code target platform -> the esbuild binary package it needs. */
export const ESBUILD_FOR_TARGET: Record<string, string> = {
  'win32-x64': 'win32-x64',
  'win32-arm64': 'win32-arm64',
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64',
  'linux-armhf': 'linux-arm',
  'alpine-x64': 'linux-x64', // esbuild's Linux binaries are static: they run on musl too
  'alpine-arm64': 'linux-arm64',
  'darwin-x64': 'darwin-x64',
  'darwin-arm64': 'darwin-arm64',
};

const ALLOWED: RegExp[] = [
  /^\[Content_Types\]\.xml$/,
  /^extension\.vsixmanifest$/,
  /^extension\/package\.json$/,
  /^extension\/(readme|changelog)\.md$/i,
  /^extension\/LICENSE(\.txt|\.md)?$/i,
  /^extension\/out\/(extension|mcp)\.js$/,
  /^extension\/out\/webview\/main\.(js|css)$/,
  /^extension\/resources\/(icon\.png|activity\.svg)$/,
  /^extension\/resources\/walkthrough\/[a-z-]+\.md$/,
  /^extension\/node_modules\/esbuild\/(package\.json|README\.md|LICENSE\.md|install\.js|bin\/esbuild|lib\/main\.(js|d\.ts))$/,
  /^extension\/node_modules\/@esbuild\/[a-z0-9-]+\/(package\.json|README\.md|esbuild\.exe|bin\/esbuild)$/,
];

const NEVER = /(^|\/)(\.env[^/]*|\.npmrc|\.git|\.claude|src|test|sandbox|scripts|\.vscode-test)(\/|$)|\.(map|ts|tsx|pem|key|vsix)$/i;
const MAX_BYTES = 30 * 1024 * 1024;

export interface Audit { ok: boolean; target?: string; files: number; bytes: number; problems: string[] }

export function auditVsix(entries: ZipEntry[]): Audit {
  const problems: string[] = [];
  const names = entries.map((e) => e.name.replace(/\\/g, '/'));
  const bytes = entries.reduce((a, e) => a + e.size, 0);

  for (const name of names) {
    if (name.endsWith('/')) continue; // directory entry
    const typings = /^extension\/node_modules\/esbuild\/lib\/main\.d\.ts$/.test(name);
    if (!typings && NEVER.test(name)) problems.push(`must never ship: ${name}`);
    else if (!ALLOWED.some((re) => re.test(name))) problems.push(`not on the allowlist: ${name}`);
  }
  for (const need of ['extension/package.json', 'extension/out/extension.js', 'extension/out/mcp.js', 'extension/out/webview/main.js', 'extension/out/webview/main.css', 'extension/node_modules/esbuild/lib/main.js']) {
    if (!names.includes(need)) problems.push(`missing: ${need}`);
  }

  // One esbuild binary, and the one this platform runs.
  const binaries = [...new Set(names.map((n) => /^extension\/node_modules\/@esbuild\/([^/]+)\//.exec(n)?.[1]).filter((x): x is string => !!x))];
  const manifest = entries.find((e) => e.name === 'extension.vsixmanifest');
  const target = manifest ? /TargetPlatform="([^"]+)"/.exec(manifest.data().toString('utf8'))?.[1] : undefined;
  if (!manifest) problems.push('missing: extension.vsixmanifest');
  if (binaries.length !== 1) problems.push(`expected exactly one esbuild binary, found ${binaries.length ? binaries.join(', ') : 'none'}`);
  if (!target) problems.push('no TargetPlatform: this package would install on every platform with one platform\'s binary');
  else if (!ESBUILD_FOR_TARGET[target]) problems.push(`unknown target platform: ${target}`);
  else if (binaries.length === 1 && binaries[0] !== ESBUILD_FOR_TARGET[target]) problems.push(`target ${target} needs @esbuild/${ESBUILD_FOR_TARGET[target]}, found @esbuild/${binaries[0]}`);

  // A production build: minified, no source map reference, no dev-only code.
  for (const file of ['extension/out/extension.js', 'extension/out/mcp.js', 'extension/out/webview/main.js']) {
    const e = entries.find((x) => x.name === file);
    if (e && /\/\/# sourceMappingURL=/.test(e.data().toString('utf8'))) problems.push(`${file} references a source map: package with a production build`);
  }
  const pkg = entries.find((e) => e.name === 'extension/package.json');
  if (pkg) {
    try {
      const json = JSON.parse(pkg.data().toString('utf8'));
      const deps = Object.keys(json.dependencies ?? {});
      if (deps.join() !== 'esbuild') problems.push(`runtime dependencies must be exactly esbuild, found: ${deps.join(', ') || 'none'}`);
    } catch {
      problems.push('extension/package.json is not valid JSON');
    }
  }
  if (bytes > MAX_BYTES) problems.push(`too big: ${(bytes / 1024 / 1024).toFixed(1)} MB unpacked (limit ${MAX_BYTES / 1024 / 1024} MB)`);

  return { ok: problems.length === 0, target, files: names.filter((n) => !n.endsWith('/')).length, bytes, problems };
}
