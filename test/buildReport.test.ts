import { describe, expect, it } from 'vitest';
import * as esbuild from 'esbuild';
import * as path from 'node:path';
import { mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { analyzeBuild, APP, resolveSource, UNKNOWN } from '../src/core/buildReport';
import { isInside, realInside } from '../src/core/paths';
import { attributeBytes, forEachSegment, UNMAPPED } from '../src/core/sourcemap';
import { packageFromPath } from '../src/core/specifier';
import { CJS_PKG, ESM_PKG, makeProject } from './helpers';

describe('forEachSegment', () => {
  it('decodes VLQ segments with running offsets', () => {
    const segs: Array<[number, number, number]> = [];
    // line 0: col 0 src 0, col 9 src 0 ; line 1: col 0 src 1, col 4 (1-field segment)
    forEachSegment('AAAA,SAAS;ACAA,I', (l, c, s) => segs.push([l, c, s]));
    expect(segs).toEqual([[0, 0, 0], [0, 9, 0], [1, 0, 1], [1, 4, UNMAPPED]]);
  });
  it('rejects garbage', () => {
    expect(() => forEachSegment('A!A', () => {})).toThrow();
  });
});

describe('attributeBytes', () => {
  it('charges every byte exactly once, including multi-byte characters', () => {
    const code = 'abc€def\nxyz';
    // line 0: [0..3) src0, [3..) src1 ; line 1: [0..) src0
    const bytes = attributeBytes(code, 'AAAA,GCAA;ADAA');
    const total = [...bytes.values()].reduce((a, b) => a + b, 0);
    expect(total).toBe(Buffer.byteLength(code));
    expect(bytes.get(0)).toBe(3 + 3); // "abc" + "xyz"
    expect(bytes.get(1)).toBe(Buffer.byteLength('€def') + 1); // plus the newline
  });
});

describe('analyzeBuild vs. ground truth', () => {
  it('matches esbuild\'s own per-package byte counts', async () => {
    const root = makeProject({
      ...ESM_PKG, ...CJS_PKG,
      'src/main.js': `import { big, small } from 'shaky'; import blob from 'blob'; console.log(big(), small(1), blob.a()); export const own = () => ${JSON.stringify('o'.repeat(700))};`,
    });
    const result = await esbuild.build({
      entryPoints: [path.join(root, 'src/main.js')],
      bundle: true, minify: true, sourcemap: true, metafile: true, format: 'esm',
      outdir: path.join(root, 'dist'), logLevel: 'silent',
    });

    const truth = new Map<string, number>();
    for (const out of Object.values(result.metafile.outputs)) {
      for (const [file, info] of Object.entries(out.inputs)) {
        const pkg = packageFromPath(file) ?? APP;
        truth.set(pkg, (truth.get(pkg) ?? 0) + info.bytesInOutput);
      }
    }

    const report = await analyzeBuild(root, [path.join(root, 'dist/main.js.map')]);
    expect(report.warnings).toEqual([]);
    expect(report.files).toBe(1);

    const emitted = readFileSync(path.join(root, 'dist/main.js'));
    const attributed = [...report.packages.values()].reduce((a, p) => a + p.minified, 0);
    expect(attributed).toBe(emitted.length); // every byte accounted for
    expect(report.total.minified).toBe(emitted.length);

    for (const pkg of ['shaky', 'blob', APP]) {
      const ours = report.packages.get(pkg)!.minified;
      const theirs = truth.get(pkg)!;
      // Source maps also charge separators/newlines between modules; allow a tiny margin.
      expect(Math.abs(ours - theirs) / theirs, `${pkg}: ours ${ours} vs esbuild ${theirs}`).toBeLessThan(0.03);
    }
    expect(report.packages.get('shaky')!.gzip).toBeGreaterThan(0);
    expect(report.packages.get('shaky')!.gzip).toBeLessThan(report.packages.get('shaky')!.minified);
    // Unmapped = bundler runtime helpers + the sourceMappingURL comment.
    expect(report.packages.get(UNKNOWN)?.minified ?? 0).toBeLessThan(1000);
  });
});

describe('a workspace opened through a link', () => {
  it('keeps your files under the folder you opened, so they can still be opened', async () => {
    // Bundlers resolve links, so the map names the real folder (macOS: /var is a link to /private/var).
    const real = realpathSync.native(makeProject({ 'src/a.js': `console.log(${JSON.stringify('a'.repeat(300))});` }));
    const link = path.join(mkdtempSync(path.join(tmpdir(), 'truesize-link-')), 'ws');
    symlinkSync(real, link, 'junction');
    await esbuild.build({ entryPoints: [path.join(real, 'src/a.js')], bundle: true, minify: true, sourcemap: true, format: 'esm', outdir: path.join(real, 'dist'), logLevel: 'silent' });
    const mapFile = path.join(real, 'dist/a.js.map');
    const map = JSON.parse(readFileSync(mapFile, 'utf8'));
    map.sources = map.sources.map((s: string) => path.resolve(path.dirname(mapFile), s));
    writeFileSync(mapFile, JSON.stringify(map));

    const report = await analyzeBuild(link, [path.join(link, 'dist/a.js.map')]);
    const mine = report.chunks[0].modules.find((m) => m.pkg === APP)!;
    expect(mine.id).toBe('src/a.js');
    expect(mine.file).toBe(path.join(link, 'src', 'a.js'));
  });

  it('never names a file outside the folder that was opened', async () => {
    const real = realpathSync.native(makeProject({ 'src/a.js': 'x' }));
    const outside = realpathSync.native(makeProject({ 'secret.js': 'x' }));
    const link = path.join(mkdtempSync(path.join(tmpdir(), 'truesize-link-')), 'ws');
    symlinkSync(real, link, 'junction');
    const names = { real, opened: link };
    const map = path.join(link, 'dist/a.js.map');

    // Inside the real folder: named under the folder that was opened.
    expect(resolveSource(link, map, path.join(real, 'src/a.js'), names).file).toBe(path.join(link, 'src', 'a.js'));
    // A sibling with the same prefix, a way up and out, another folder: left as they are, outside.
    for (const src of [`${real}-evil/x.js`, `${real}/../x.js`, path.join(outside, 'secret.js')]) {
      const { file } = resolveSource(link, map, src, names);
      expect(file).toBe(path.resolve(src));
      expect(isInside(link, file!)).toBe(false);
    }
    // A link inside the workspace that points out of it: named, but never really inside.
    symlinkSync(outside, path.join(real, 'out'), 'junction');
    const { file } = resolveSource(link, map, path.join(real, 'out/secret.js'), names);
    expect(file).toBe(path.join(link, 'out', 'secret.js'));
    expect(await realInside(link, file!)).toBe(false);
  });
});
