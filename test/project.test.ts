import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { mkdirSync, symlinkSync } from 'node:fs';
import {
  DEFAULT_MAP_GLOBS, findSourceFiles, findSourceMaps, globToRegExp, groupByProject, indexImporters, innermostRoot, projectName, projectRootFor, walk,
} from '../src/core/project';
import { makeProject } from './helpers';

const rel = (root: string, files: string[]) => files.map((f) => path.relative(root, f).replace(/\\/g, '/'));

describe('monorepo', () => {
  const tree = {
    'package.json': '{"name":"mono","private":true}',
    'apps/web/package.json': '{"name":"@mono/web"}',
    'apps/web/dist/assets/index.js.map': '{}',
    'apps/web/dist/assets/lazy.js.map': '{}',
    'apps/admin/package.json': '{"name":"   "}',
    'apps/admin/build/main.js.map': '{}',
    'apps/next/package.json': '{"name":"next-app"}',
    'apps/next/.next/package.json': '{"type":"commonjs"}',
    'apps/next/.next/static/chunks/a.js.map': '{}',
    'packages/ui/dist/ui.js.map': '{}', // no package.json of its own
    'apps/web/node_modules/dep/dist/dep.js.map': '{}',
  };
  it('finds builds at any depth, never inside node_modules', async () => {
    const root = makeProject(tree);
    expect(rel(root, await findSourceMaps(root))).toEqual([
      'apps/admin/build/main.js.map', 'apps/next/.next/static/chunks/a.js.map', 'apps/web/dist/assets/index.js.map',
      'apps/web/dist/assets/lazy.js.map', 'packages/ui/dist/ui.js.map',
    ]);
  });
  it('gives each source map to the nearest package.json above its build folder', async () => {
    const root = makeProject(tree);
    const groups = await groupByProject(root, await findSourceMaps(root));
    expect(Object.fromEntries([...groups].map(([r, maps]) => [path.relative(root, r).replace(/\\/g, '/') || '.', maps.length]))).toEqual({
      '.': 1, // packages/ui has no manifest: it belongs to the workspace root
      'apps/admin': 1,
      'apps/next': 1, // not apps/next/.next, which is build output
      'apps/web': 2,
    });
  });
  it('never looks above the boundary', async () => {
    const root = makeProject(tree);
    const boundary = path.join(root, 'apps', 'web', 'dist');
    expect(await projectRootFor(boundary, path.join(boundary, 'assets/index.js.map'))).toBe(boundary);
    expect(await projectRootFor(boundary, path.join(root, 'elsewhere/x.js.map'))).toBe(boundary);
  });
  it('picks the innermost project for a file', () => {
    const roots = [path.resolve('/m'), path.resolve('/m/apps/web'), path.resolve('/m/apps/web-admin')];
    expect(innermostRoot(roots, path.resolve('/m/apps/web/src/a.ts'))).toBe(roots[1]);
    expect(innermostRoot(roots, path.resolve('/m/apps/web-admin/src/a.ts'))).toBe(roots[2]);
    expect(innermostRoot(roots, path.resolve('/m/tools/x.ts'))).toBe(roots[0]);
    expect(innermostRoot(roots, path.resolve('/other/x.ts'))).toBeUndefined();
  });
  it('names a project from its manifest, else its folder', async () => {
    const root = makeProject(tree);
    expect(await projectName(path.join(root, 'apps/web'))).toBe('@mono/web');
    expect(await projectName(path.join(root, 'apps/admin'))).toBe('admin');
    expect(await projectName(path.join(root, 'packages/ui'))).toBe('ui');
  });
});

describe('globs', () => {
  it('supports **, *, ? and {a,b}', () => {
    expect(globToRegExp('**/dist/**/*.js.map').test('dist/a.js.map')).toBe(true);
    expect(globToRegExp('**/dist/**/*.js.map').test('apps/web/dist/x/a.js.map')).toBe(true);
    expect(globToRegExp('**/dist/**/*.js.map').test('apps/web/distx/a.js.map')).toBe(false);
    expect(globToRegExp('a?.js').test('ab.js')).toBe(true);
    expect(globToRegExp('a?.js').test('a/.js')).toBe(false);
    expect(globToRegExp('*.{js,mjs}').test('a.mjs')).toBe(true);
    expect(globToRegExp('*.{js,mjs}').test('a.cjs')).toBe(false);
    expect(globToRegExp('a.b+c(d)').test('a.b+c(d)')).toBe(true);
    expect(globToRegExp('a.b').test('axb')).toBe(false);
  });
  it('survives unbalanced braces', () => {
    expect(() => globToRegExp('{a,b')).not.toThrow();
    expect(() => globToRegExp('a}b,c')).not.toThrow();
    expect(globToRegExp('a}b').test('a}b')).toBe(true);
  });
  it('ignores globs that leave the folder', async () => {
    const outer = makeProject({ 'secret/dist/s.js.map': '{}', 'proj/dist/a.js.map': '{}' });
    const root = path.join(outer, 'proj');
    expect(rel(root, await findSourceMaps(root, ['../secret/**/*.js.map', path.join(outer, 'secret/**/*.js.map'), 'dist/*.js.map']))).toEqual(['dist/a.js.map']);
    expect(await findSourceMaps(root, ['../**/*.js.map'])).toEqual([]);
    expect(DEFAULT_MAP_GLOBS.length).toBeGreaterThan(3);
  });
});

describe('walk', () => {
  it('stops at the limit and skips what it is told to', async () => {
    const root = makeProject(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`d${i % 3}/f${i}.txt`, ''])));
    expect((await walk(root, () => true, () => false)).length).toBe(30);
    expect((await walk(root, () => true, (n) => n === 'd0')).length).toBe(20);
    expect((await walk(root, () => true, () => false, 10)).length).toBeLessThanOrEqual(10);
    expect(await walk(path.join(root, 'missing'), () => true, () => false)).toEqual([]);
  });
  it('does not follow links out of the folder', async (ctx) => {
    const outer = makeProject({ 'outside/secret.js.map': '{}', 'proj/dist/a.js.map': '{}' });
    try {
      symlinkSync(path.join(outer, 'outside'), path.join(outer, 'proj', 'dist', 'link'), 'junction');
    } catch { ctx.skip(); return; }
    expect(rel(path.join(outer, 'proj'), await findSourceMaps(path.join(outer, 'proj')))).toEqual(['dist/a.js.map']);
  });
});

describe('importer index', () => {
  it('lists who imports a package, once per file, with the line', async () => {
    const root = makeProject({
      'src/a.ts': `// header\nimport x from 'pkg';\nimport { y } from 'pkg';\nimport type { T } from 'types-only';\nimport './local';\n`,
      'src/deep/b.tsx': `\n\n\nconst z = require('@scope/pkg/sub');\nimport('pkg');`,
      'src/c.d.ts': `import 'pkg';`,
      'node_modules/pkg/index.js': `import 'inner';`,
      'dist/out.js': `import 'pkg';`,
      '.hidden/x.js': `import 'pkg';`,
    });
    mkdirSync(path.join(root, 'empty'));
    const files = await findSourceFiles(root);
    expect(rel(root, files)).toEqual(['src/a.ts', 'src/deep/b.tsx']);
    const index = await indexImporters(root, [...files, path.join(root, 'gone.ts')]);
    expect(index.get('pkg')).toEqual([
      { rel: 'src/a.ts', file: path.join(root, 'src/a.ts'), line: 1 },
      { rel: 'src/deep/b.tsx', file: path.join(root, 'src/deep/b.tsx'), line: 4 },
    ]);
    expect(index.get('@scope/pkg')!.map((i) => i.line)).toEqual([3]);
    expect(index.has('types-only')).toBe(false);
    expect(index.has('./local')).toBe(false);
    expect((await findSourceFiles(root, 1)).length).toBe(1);
  });
});
