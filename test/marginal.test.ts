import { describe, expect, it } from 'vitest';
import * as esbuild from 'esbuild';
import * as path from 'node:path';
import { analyzeBuild } from '../src/core/buildReport';
import { SizeCache } from '../src/core/cache';
import { Engine, addedTo, type EngineSettings } from '../src/core/engine';
import { isBarrelSource, type Measurement } from '../src/core/estimator';
import { scanImports } from '../src/core/scanImports';
import { moduleKey } from '../src/core/specifier';
import { swapFor } from '../src/core/swaps';
import { makeProject } from './helpers';

/** An ES-module package split into one file per function, like lodash-es. */
const PARTS_PKG = {
  'node_modules/parts/package.json': JSON.stringify({ name: 'parts', version: '1.0.0', type: 'module', main: 'index.js', sideEffects: false }),
  'node_modules/parts/index.js': `export { alpha } from './alpha.js'; export { beta } from './beta.js';`,
  'node_modules/parts/alpha.js': `export function alpha() { return ${JSON.stringify('a'.repeat(3000))}; }`,
  'node_modules/parts/beta.js': `export function beta() { return ${JSON.stringify('b'.repeat(4000))}; }`,
};

/** A fake heavy CommonJS "lodash" and a split ESM "lodash-es" with the same function. */
const LODASH_PAIR = {
  'node_modules/lodash/package.json': JSON.stringify({ name: 'lodash', version: '4.0.0', main: 'lodash.js' }),
  'node_modules/lodash/lodash.js': `exports.debounce = function(){ return 1; }; exports.rest = function(){ return ${JSON.stringify('l'.repeat(20000))}; };`,
  'node_modules/lodash-es/package.json': JSON.stringify({ name: 'lodash-es', version: '4.0.0', type: 'module', main: 'lodash.js', sideEffects: false }),
  'node_modules/lodash-es/lodash.js': `export { default as debounce } from './debounce.js'; export { default as rest } from './rest.js';`,
  'node_modules/lodash-es/debounce.js': `export default function debounce(){ return 1; }`,
  'node_modules/lodash-es/rest.js': `export default function rest(){ return ${JSON.stringify('l'.repeat(20000))}; }`,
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

describe('swaps', () => {
  const swap = (statement: string) => swapFor(scanImports(statement)[0], statement.replace(/;$/, ''));
  it('moves named lodash imports to lodash-es', () => {
    expect(swap(`import { debounce, throttle as t } from 'lodash';`)?.statement).toBe(`import { debounce, throttle as t } from 'lodash-es'`);
  });
  it('leaves usages that would change meaning alone', () => {
    expect(swap(`import _ from 'lodash';`)).toBeUndefined();
    expect(swap(`import * as _ from 'lodash';`)).toBeUndefined();
    expect(swap(`import { x } from 'lodash/fp';`)).toBeUndefined();
  });
  it('swaps drop-in default exports', () => {
    expect(swap(`import cn from "classnames";`)?.statement).toBe(`import cn from "clsx"`);
    expect(swap(`import equal from 'deep-equal';`)?.statement).toBe(`import { dequal as equal } from 'dequal'`);
  });

  it('offers the swap only with a measured saving', async () => {
    const root = makeProject({ ...LODASH_PAIR, 'src/a.js': '' });
    const engine = new Engine(new SizeCache(null), () => undefined, () => {});
    const file = path.join(root, 'src/a.js');
    const text = `import { debounce } from 'lodash';\n`;
    let items = await engine.analyze(file, text, settings);
    for (let i = 0; i < 50 && (items[0].state.kind !== 'sized'); i++) {
      await new Promise((r) => setTimeout(r, 50));
      items = await engine.analyze(file, text, settings);
    }
    const offer = await engine.swap(file, text, items[0], settings);
    expect(offer?.to).toBe('lodash-es');
    expect(offer?.statement).toBe(`import { debounce } from 'lodash-es'`);
    expect(offer!.before.minified - offer!.after.minified).toBeGreaterThan(19000);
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
