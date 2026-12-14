import { describe, expect, it } from 'vitest';
import * as esbuild from 'esbuild';
import * as path from 'node:path';
import { writeFileSync } from 'node:fs';
import { analyzeBuild, APP, resolveSource } from '../src/core/buildReport';
import { buildExplorer, type XNode } from '../src/core/explorer';
import { CJS_PKG, ESM_PKG, makeProject } from './helpers';

/** A second, older copy of `shaky`, installed under another package. */
const NESTED_COPY = {
  'node_modules/wrapper/package.json': JSON.stringify({ name: 'wrapper', version: '1.0.0', type: 'module', main: 'index.js', sideEffects: false, dependencies: { shaky: '^0.9.0', 'not-bundled': '1' } }),
  'node_modules/wrapper/index.js': `import { big } from 'shaky'; export const wrap = () => big();`,
  'node_modules/wrapper/node_modules/shaky/package.json': JSON.stringify({ name: 'shaky', version: '0.9.0', type: 'module', main: 'index.js', sideEffects: false }),
  'node_modules/wrapper/node_modules/shaky/index.js': `export function big() { return ${JSON.stringify('z'.repeat(2500))}; }`,
};

const find = (n: XNode, name: string): XNode | undefined => n.children?.find((c) => c.name === name);
const total = (n: XNode) => (n.children ?? []).reduce((a, c) => a + c.size.minified, 0);

describe('buildExplorer', () => {
  it('maps every byte of the build into package and chunk trees, and finds duplicates', async () => {
    const root = makeProject({
      ...ESM_PKG, ...CJS_PKG, ...NESTED_COPY,
      'src/a.js': `import { big } from 'shaky'; import blob from 'blob'; import { wrap } from 'wrapper'; console.log(big(), blob.a(), wrap());`,
      'src/b.js': `import { big } from 'shaky'; console.log(big(), ${JSON.stringify('b'.repeat(400))});`,
    });
    // Two entries without code splitting: shaky ends up in both chunks.
    await esbuild.build({
      entryPoints: [path.join(root, 'src/a.js'), path.join(root, 'src/b.js')],
      bundle: true, minify: true, sourcemap: true, format: 'esm', outdir: path.join(root, 'dist'), logLevel: 'silent',
    });
    // The page loads a.js; b.js is only fetched later.
    writeFileSync(path.join(root, 'dist/index.html'), '<script type="module" src="/a.js"></script>');
    const report = await analyzeBuild(root, [path.join(root, 'dist/a.js.map'), path.join(root, 'dist/b.js.map')]);
    const data = buildExplorer(report, (p) => (p === 'blob' ? '2.0.0' : undefined));

    // Trees add up to the real emitted bytes.
    expect(total(data.byPackage)).toBe(report.total.minified);
    expect(total(data.byChunk)).toBe(report.total.minified);
    expect(data.byChunk.children!.map((c) => [c.name, c.loading])).toEqual([['dist/a.js', 'initial'], ['dist/b.js', 'lazy']]);
    expect(data.firstLoad!.minified).toBe(report.chunks.find((c) => c.file === 'dist/a.js')!.minified);
    expect(data.insights.gzip[0]).toMatchObject({ title: 'First load' });
    // What the bundler adds is one thing, not a folder holding a file of the same name.
    const glue = [...data.byPackage.children!, ...data.byChunk.children!.flatMap((c) => c.children ?? [])].filter((n) => n.kind === 'other');
    for (const g of glue) expect(g.children).toBeUndefined();

    // Your code keeps real paths, so it can be opened.
    const app = find(data.byPackage, APP)!;
    const src = app.children!.find((c) => c.name.endsWith('src'))!;
    expect(src.children!.map((c) => c.name).sort()).toEqual(['a.js', 'b.js']);
    expect(src.children![0].file).toMatch(/[\\/]src[\\/][ab]\.js$/);

    // Two installed copies of shaky, with their versions, both marked as duplicates.
    const shaky = find(data.byPackage, 'shaky')!;
    expect(shaky.dup).toBe(true);
    expect(shaky.children!.map((c) => c.name).sort()).toEqual([
      'v0.9.0 · node_modules/wrapper/node_modules/shaky',
      'v1.2.3 · node_modules/shaky',
    ]);
    const summary = data.packages.find((p) => p.name === 'shaky')!;
    expect(summary.copies).toHaveLength(2);
    // Why it ships: wrapper declares it (only bundled packages count).
    expect(summary.requiredBy).toEqual(['wrapper']);
    expect(data.packages.find((p) => p.name === 'wrapper')!.requiredBy).toEqual([]);
    expect(summary.chunks).toEqual(['dist/a.js', 'dist/b.js']);
    expect(data.packages.find((p) => p.name === 'blob')!.version).toBe('2.0.0');

    const dup = data.insights.gzip.find((i) => i.id === 'dup')!;
    expect(dup.tone).toBe('warn');
    expect(dup.detail).toContain('shaky ×2');
  });
});

describe('resolveSource', () => {
  const root = path.resolve('/proj');
  const map = path.join(root, 'dist/assets/index.js.map');
  it('resolves relative, webpack and virtual sources', () => {
    expect(resolveSource(root, map, '../../src/main.ts').id).toBe('src/main.ts');
    expect(resolveSource(root, map, 'webpack://app/./src/x.js?abc').id).toBe('src/x.js');
    expect(resolveSource(root, map, '\0commonjsHelpers.js')).toEqual({ id: 'commonjsHelpers.js' });
    expect(resolveSource(root, map, 'vite/preload-helper').file).toBeDefined();
  });
});
