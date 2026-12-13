import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { Estimator, entryFor, cacheKey, type EstimateRequest } from '../src/core/estimator';
import { PackageResolver } from '../src/core/resolve';
import { scanImports } from '../src/core/scanImports';
import { CJS_PKG, ESM_PKG, NODE_ONLY_PKG, PEER_PKGS, makeProject } from './helpers';

const root = makeProject({ ...ESM_PKG, ...CJS_PKG, ...PEER_PKGS, ...NODE_ONLY_PKG, 'src/app.ts': '' });
const resolver = new PackageResolver();
const estimator = new Estimator();

async function measure(statement: string, platform: EstimateRequest['platform'] = 'auto') {
  const [ref] = scanImports(statement);
  const pkg = ref.specifier.split('/')[0];
  const info = await resolver.resolve(path.join(root, 'src'), pkg);
  expect(info, `resolve ${pkg}`).not.toBeNull();
  const req: EstimateRequest = { ref, pkg, version: info!.version, resolveDir: path.join(root, 'src'), externals: info!.peers, platform };
  return estimator.estimate(req);
}

describe('entryFor', () => {
  it('re-exports exactly what the statement uses', () => {
    const [named, all, side, dflt] = scanImports(`import d, { a, "b-c" as e } from 'x'; import * as n from 'y'; import 'z'; import q from 'w';`);
    expect(entryFor(named)).toBe(`export { default as __d, a as __n0, "b-c" as __n1 } from "x";`);
    expect(entryFor(all)).toContain('import * as __m from "y"');
    expect(entryFor(side)).toBe(`import "z";`);
    expect(entryFor(dflt)).toBe(`export { default as __d } from "w";`);
  });
});

describe('Estimator', () => {
  it('resolves the installed version', async () => {
    expect((await resolver.resolve(root, 'shaky'))?.version).toBe('1.2.3');
    expect(await resolver.resolve(root, 'missing-pkg')).toBeNull();
  });

  it('charges only what is used from a tree-shakable package', async () => {
    const small = await measure(`import { small } from 'shaky'`);
    const big = await measure(`import { big } from 'shaky'`);
    const all = await measure(`import * as s from 'shaky'`);
    if (!small.ok || !big.ok || !all.ok) throw new Error('measure failed');
    expect(small.m.minified).toBeLessThan(100);
    expect(big.m.minified).toBeGreaterThan(5000);
    expect(all.m.minified).toBeGreaterThan(big.m.minified + 20000);
    expect(small.m.gzip).toBeGreaterThan(0);
    expect(big.m.gzip).toBeLessThan(big.m.minified); // repetitive string compresses well
  });

  it('charges the whole CommonJS module even for one named import', async () => {
    const r = await measure(`import { b } from 'blob'`);
    if (!r.ok) throw new Error(r.message);
    expect(r.m.minified).toBeGreaterThan(3000);
  });

  it('does not charge peer dependencies to the importing package', async () => {
    const r = await measure(`import plugin from 'plugin'`);
    if (!r.ok) throw new Error(r.message);
    // host's 4 kB body must not be included; only plugin + module glue remain
    expect(r.m.minified).toBeLessThan(1500);
    expect(r.m.composition.map((c) => c.pkg)).toEqual(['plugin']);
  });

  it('falls back to node for packages that need Node built-ins', async () => {
    const r = await measure(`import f from 'fsy'`);
    if (!r.ok) throw new Error(r.message);
    expect(r.m.platform).toBe('node');
  });

  it('reports unresolvable imports instead of throwing', async () => {
    const [ref] = scanImports(`import x from 'ghost'`);
    const r = await estimator.estimate({ ref, pkg: 'ghost', version: '0', resolveDir: root, externals: [], platform: 'browser' });
    expect(r).toMatchObject({ ok: false, reason: 'unresolved' });
  });

  it('builds cache keys that change with version and usage', () => {
    const [a] = scanImports(`import { small } from 'shaky'`);
    const [b] = scanImports(`import { big } from 'shaky'`);
    const base = { pkg: 'shaky', resolveDir: root, externals: [], platform: 'auto' as const };
    expect(cacheKey({ ...base, ref: a, version: '1' })).not.toBe(cacheKey({ ...base, ref: b, version: '1' }));
    expect(cacheKey({ ...base, ref: a, version: '1' })).not.toBe(cacheKey({ ...base, ref: a, version: '2' }));
    expect(cacheKey({ ...base, ref: a, version: '1' })).toBe(cacheKey({ ...base, ref: a, version: '1', resolveDir: '/elsewhere' }));
  });
});
