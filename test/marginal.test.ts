import { describe, expect, it } from 'vitest';
import * as esbuild from 'esbuild';
import * as path from 'node:path';
import { analyzeBuild } from '../src/core/buildReport';
import { SizeCache } from '../src/core/cache';
import { Engine, addedTo, type EngineSettings } from '../src/core/engine';
import { isBarrelSource, type Measurement } from '../src/core/estimator';
import { moduleKey } from '../src/core/specifier';
import { makeProject } from './helpers';

/** An ES-module package split into one file per function, like lodash-es. */
const PARTS_PKG = {
  'node_modules/parts/package.json': JSON.stringify({ name: 'parts', version: '1.0.0', type: 'module', main: 'index.js', sideEffects: false }),
  'node_modules/parts/index.js': `export { alpha } from './alpha.js'; export { beta } from './beta.js';`,
  'node_modules/parts/alpha.js': `export function alpha() { return ${JSON.stringify('a'.repeat(3000))}; }`,
  'node_modules/parts/beta.js': `export function beta() { return ${JSON.stringify('b'.repeat(4000))}; }`,
};

const settings: EngineSettings = { metric: 'minified', platform: 'auto', showTypeOnly: true, exclude: [] };

function measured(modules: Record<string, number>): Measurement {
  const minified = Object.values(modules).reduce((a, b) => a + b, 0);
  return { minified, gzip: minified / 2, brotli: minified / 3, platform: 'browser', composition: [], modules };
}

describe('moduleKey', () => {
  it('names a module the same way whatever the install layout or bundler', () => {
    expect(moduleKey('C:\\app\\node_modules\\lodash\\debounce.js')).toBe('lodash/debounce.js');
    expect(moduleKey('../../node_modules/.pnpm/x@1.0.0/node_modules/x/y.js')).toBe('x/y.js');
    expect(moduleKey('\0/app/node_modules/x/y.js?commonjs-module')).toBe('x/y.js');
    expect(moduleKey('src/main.ts')).toBeNull();
  });
});

describe('addedTo', () => {
  const report = { modules: new Map([['p/a.js', 100], ['p/b.js', 50]]) };
  it('costs nothing when every module is already shipped', () => {
    expect(addedTo(report, measured({ 'p/a.js': 100 }))).toMatchObject({ minified: 0, approx: false });
  });
  it('costs everything that is not shipped yet', () => {
    expect(addedTo(report, measured({ 'p/a.js': 100, 'p/c.js': 300 }))).toMatchObject({ minified: 300, approx: false });
  });
  it('flags a lower bound when a module is only partly shipped', () => {
    expect(addedTo(report, measured({ 'p/b.js': 80 }))).toMatchObject({ minified: 30, approx: true });
  });
  it('ignores minifier noise on a module that is already shipped', () => {
    expect(addedTo(report, measured({ 'p/a.js': 104 }))).toMatchObject({ minified: 0, approx: false });
  });
});

describe('cost added to a real build', () => {
  it('is 0 for what the build ships and the full size for what it does not', async () => {
    const root = makeProject({ ...PARTS_PKG, 'src/main.js': `import { alpha } from 'parts'; console.log(alpha());`, 'src/new.js': '' });
    await esbuild.build({
      entryPoints: [path.join(root, 'src/main.js')], bundle: true, minify: true, sourcemap: true, format: 'esm',
      outdir: path.join(root, 'dist'), logLevel: 'silent',
    });
    const report = await analyzeBuild(root, [path.join(root, 'dist/main.js.map')]);
    const engine = new Engine(new SizeCache(null), () => report, () => {});
    const file = path.join(root, 'src/new.js');
    const text = `import { alpha } from 'parts';\nimport { beta } from 'parts';\n`;

    let items = await engine.analyze(file, text, settings);
    for (let i = 0; i < 50 && items.some((it) => it.state.kind !== 'sized' || !it.state.estimate); i++) {
      await new Promise((r) => setTimeout(r, 50));
      items = await engine.analyze(file, text, settings);
    }
    const [alpha, beta] = items.map((it) => (it.state.kind === 'sized' ? it.state : undefined));
    expect(alpha?.added).toMatchObject({ minified: 0, approx: false });
    expect(beta?.added?.minified).toBe(beta?.estimate?.minified);
    expect(beta?.added?.minified).toBeGreaterThan(4000);
  });
});

describe('a package with more than one entry file', () => {
  // moment is the well-known case: "main" is a UMD file, "jsnext:main" an ES module. Vite picks the
  // second, webpack the first. The import adds nothing to a build that already ships either one.
  const LEGACY = {
    'node_modules/legacy/package.json': JSON.stringify({ name: 'legacy', version: '1.0.0', main: './umd.js', 'jsnext:main': './dist/esm.js' }),
    'node_modules/legacy/umd.js': `module.exports = function legacy() { return ${JSON.stringify('u'.repeat(4000))}; };`,
    'node_modules/legacy/dist/esm.js': `export default function legacy() { return ${JSON.stringify('e'.repeat(4000))}; }`,
  };
  const addedBy = async (mainFields: string[]) => {
    const root = makeProject({ ...LEGACY, 'src/main.js': `import legacy from 'legacy'; console.log(legacy());`, 'src/new.js': '' });
    await esbuild.build({
      entryPoints: [path.join(root, 'src/main.js')], bundle: true, minify: true, sourcemap: true, format: 'esm', mainFields,
      outdir: path.join(root, 'dist'), logLevel: 'silent',
    });
    const report = await analyzeBuild(root, [path.join(root, 'dist/main.js.map')]);
    const engine = new Engine(new SizeCache(null), () => report, () => {});
    const [item] = await engine.settle(path.join(root, 'src/new.js'), `import legacy from 'legacy';\n`, settings);
    return { report, state: item.state.kind === 'sized' ? item.state : undefined };
  };

  it('is measured through the entry the build used: the ES module one', async () => {
    const { report, state } = await addedBy(['jsnext:main', 'main']);
    expect([...report.modules.keys()]).toContain('legacy/dist/esm.js');
    expect(state?.added).toMatchObject({ minified: 0, approx: false });
  });
  it('is measured through the entry the build used: the main one', async () => {
    const { report, state } = await addedBy(['main']);
    expect([...report.modules.keys()]).toContain('legacy/umd.js');
    expect(state?.added).toMatchObject({ minified: 0, approx: false });
  });
});

describe('isBarrelSource', () => {
  it('recognises files that only re-export', () => {
    expect(isBarrelSource(`// re-exports\nexport * from "./a.js";\nexport * as b from './b.js';\nexport { c, d as e } from './c.js';\nimport x from './x.js';\nexport { x };`)).toBe(true);
  });
  it('rejects files with code of their own', () => {
    expect(isBarrelSource(`export * from './a.js';\nexport const z = 1;`)).toBe(false);
    expect(isBarrelSource(`export default function f() {}`)).toBe(false);
    expect(isBarrelSource(``)).toBe(false);
  });
});
