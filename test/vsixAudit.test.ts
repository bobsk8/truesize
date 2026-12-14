import { describe, expect, it } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { auditVsix, ESBUILD_FOR_TARGET, readZip } from '../scripts/vsixAudit';

/** A minimal zip writer, so the reader is tested against real archives. */
function zip(files: Record<string, string>, compress = true): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text);
    const data = compress ? deflateRawSync(raw) : raw;
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(compress ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(n.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(compress ? 8 : 0, 10);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(raw.length, 24);
    head.writeUInt16LE(n.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    central.push(head, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const manifest = (target?: string) => `<PackageManifest><Metadata><Identity Id="truesize" Version="0.1.0"${target ? ` TargetPlatform="${target}"` : ''} /></Metadata></PackageManifest>`;
const good = (target = 'linux-x64', binary = 'linux-x64'): Record<string, string> => ({
  '[Content_Types].xml': '<Types/>',
  'extension.vsixmanifest': manifest(target),
  'extension/package.json': JSON.stringify({ name: 'truesize', dependencies: { esbuild: '^0.25.0' } }),
  'extension/readme.md': '# TrueSize',
  'extension/changelog.md': '# Changelog',
  'extension/LICENSE.txt': 'MIT',
  'extension/out/extension.js': 'module.exports={}',
  'extension/out/mcp.js': 'process.stdin',
  'extension/out/webview/main.js': '(()=>{})()',
  'extension/out/webview/main.css': 'body{}',
  'extension/resources/icon.png': 'png',
  'extension/resources/activity.svg': '<svg/>',
  'extension/resources/walkthrough/inline.md': '# One number',
  'extension/node_modules/esbuild/package.json': '{}',
  'extension/node_modules/esbuild/lib/main.js': 'x',
  'extension/node_modules/esbuild/lib/main.d.ts': 'x',
  'extension/node_modules/esbuild/install.js': 'x',
  'extension/node_modules/esbuild/bin/esbuild': 'x',
  [`extension/node_modules/@esbuild/${binary}/package.json`]: '{}',
  [`extension/node_modules/@esbuild/${binary}/${binary.startsWith('win32') ? 'esbuild.exe' : 'bin/esbuild'}`]: 'binary',
});
const audit = (files: Record<string, string>) => auditVsix(readZip(zip(files)));

describe('zip reader', () => {
  it('lists and reads stored and deflated entries', () => {
    for (const compress of [true, false]) {
      const entries = readZip(zip({ 'a.txt': 'hello', 'dir/b.txt': 'x'.repeat(5000) }, compress));
      expect(entries.map((e) => [e.name, e.size])).toEqual([['a.txt', 5], ['dir/b.txt', 5000]]);
      expect(entries[0].data().toString()).toBe('hello');
      expect(entries[1].data().length).toBe(5000);
    }
  });
  it('rejects what is not a zip', () => {
    expect(() => readZip(Buffer.from('not a zip at all, just some text'))).toThrow(/Not a zip/);
    expect(() => readZip(Buffer.alloc(0))).toThrow(/Not a zip/);
    const broken = zip({ 'a.txt': 'hello' });
    broken.writeUInt32LE(0, broken.length - 22 - 46 - 5); // central directory signature
    expect(() => readZip(broken)).toThrow(/Corrupt zip/);
  });
});

describe('VSIX audit', () => {
  it('passes a clean package for every platform', () => {
    for (const [target, binary] of Object.entries(ESBUILD_FOR_TARGET)) {
      const a = audit(good(target, binary));
      expect(a.problems, target).toEqual([]);
      expect(a).toMatchObject({ ok: true, target });
    }
  });
  it('flags files that must never ship', () => {
    for (const extra of ['extension/src/extension.ts', 'extension/out/extension.js.map', 'extension/.env', 'extension/test/a.test.ts', 'extension/.claude/settings.json',
      'extension/sandbox/demo/x.js', 'extension/scripts/e2e.ts', 'extension/secret.pem', 'extension/node_modules/@esbuild/linux-x64/.npmrc']) {
      const a = audit({ ...good(), [extra]: 'x' });
      expect(a.ok, extra).toBe(false);
      expect(a.problems.join('\n'), extra).toContain(`must never ship: ${extra}`);
    }
  });
  it('flags anything that is not on the allowlist', () => {
    const a = audit({ ...good(), 'extension/out/extra.js': 'x', 'extension/node_modules/left-pad/index.js': 'x' });
    expect(a.problems).toEqual(['not on the allowlist: extension/out/extra.js', 'not on the allowlist: extension/node_modules/left-pad/index.js']);
  });
  it('requires the built files', () => {
    const files = good();
    delete files['extension/out/mcp.js'];
    delete files['extension/node_modules/esbuild/lib/main.js'];
    expect(audit(files).problems).toEqual(['missing: extension/out/mcp.js', 'missing: extension/node_modules/esbuild/lib/main.js']);
  });
  it('requires exactly the esbuild binary of the target platform', () => {
    expect(audit(good('darwin-arm64', 'win32-x64')).problems).toEqual(['target darwin-arm64 needs @esbuild/darwin-arm64, found @esbuild/win32-x64']);
    const two = { ...good(), 'extension/node_modules/@esbuild/darwin-x64/bin/esbuild': 'x' };
    expect(audit(two).problems.join()).toContain('expected exactly one esbuild binary, found linux-x64, darwin-x64');
    const none = good();
    for (const k of Object.keys(none)) if (k.includes('@esbuild/')) delete none[k];
    expect(audit(none).problems.join()).toContain('found none');
    const universal = { ...good(), 'extension.vsixmanifest': manifest() };
    expect(audit(universal).problems.join()).toContain('no TargetPlatform');
    expect(audit({ ...good(), 'extension.vsixmanifest': manifest('solaris-x64') }).problems).toEqual(['unknown target platform: solaris-x64']);
    const noManifest = good();
    delete noManifest['extension.vsixmanifest'];
    expect(audit(noManifest).problems.join()).toContain('missing: extension.vsixmanifest');
  });
  it('requires a production build with esbuild as the only runtime dependency', () => {
    expect(audit({ ...good(), 'extension/out/extension.js': 'x\n//# sourceMappingURL=extension.js.map' }).problems.join()).toContain('references a source map');
    expect(audit({ ...good(), 'extension/package.json': JSON.stringify({ dependencies: { esbuild: '1', lodash: '4' } }) }).problems.join()).toContain('runtime dependencies must be exactly esbuild');
    expect(audit({ ...good(), 'extension/package.json': '{' }).problems.join()).toContain('not valid JSON');
  });
  it('flags a package that grew out of proportion', () => {
    const entries = readZip(zip(good()));
    entries[0].size = 40 * 1024 * 1024;
    expect(auditVsix(entries).problems.join()).toMatch(/too big: 40\.\d MB/);
  });
  it('agrees with the packaging script about platforms, and with .vscodeignore about files', () => {
    const script = readFileSync('scripts/package-all.mjs', 'utf8');
    for (const [target, binary] of Object.entries(ESBUILD_FOR_TARGET)) expect(script).toContain(`'${target}': '${binary}'`);
    const shipped = readFileSync('.vscodeignore', 'utf8').split(/\r?\n/).filter((l) => l.startsWith('!')).map((l) => l.slice(1));
    expect(shipped.sort()).toEqual(['CHANGELOG.md', 'LICENSE', 'README.md', 'node_modules/@esbuild/**', 'node_modules/esbuild/**', 'out/extension.js', 'out/mcp.js',
      'out/webview/main.css', 'out/webview/main.js', 'package.json', 'resources/activity.svg', 'resources/icon.png', 'resources/walkthrough/*.md'].sort());
  });
});
