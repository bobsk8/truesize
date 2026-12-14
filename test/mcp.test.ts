import { describe, expect, it } from 'vitest';
import * as esbuild from 'esbuild';
import * as path from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { TrueSizeServer } from '../src/mcp/server';
import { findSourceMaps, globToRegExp } from '../src/core/project';
import { CJS_PKG, ESM_PKG, makeProject } from './helpers';

const build = (root: string, entry: string) => esbuild.build({
  entryPoints: [path.join(root, entry)], bundle: true, minify: true, sourcemap: true, format: 'esm',
  outdir: path.join(root, 'dist'), logLevel: 'silent',
});

function project() {
  const root = makeProject({
    ...ESM_PKG, ...CJS_PKG,
    'src/main.js': `import { small } from 'shaky';\nconsole.log(small(1));`,
    'src/extra.js': `import blob from 'blob';\nconsole.log(blob.a());`,
  });
  const server = new TrueSizeServer({ root, cacheFile: null, stateDir: mkdtempSync(path.join(tmpdir(), 'truesize-state-')) });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return res!.result.content[0].text as string;
  };
  return { root, server, call };
}

describe('MCP protocol', () => {
  it('initializes, lists tools and rejects unknown methods', async () => {
    const { server } = project();
    const init = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    expect(init!.result.protocolVersion).toBe('2025-03-26');
    expect(init!.result.capabilities.tools).toBeDefined();
    expect(init!.result.instructions).toMatch(/does not recommend packages/);
    expect(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    const list = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list!.result.tools.map((t: any) => t.name)).toEqual(['check_imports', 'build_report', 'why_package', 'size_snapshot', 'size_diff']);
    const bad = await server.handle({ jsonrpc: '2.0', id: 3, method: 'nope' });
    expect(bad!.error.code).toBe(-32601);
  });
});

describe('MCP tools', () => {
  it('explains how to get a build when there is none', async () => {
    const { call } = project();
    expect(await call('build_report')).toMatch(/No build with source maps/);
  });

  it('measures imports against the real build', async () => {
    const { root, call } = project();
    await build(root, 'src/main.js');
    const text = await call('check_imports', { code: `import { small } from 'shaky';\nimport { big } from 'shaky';\nimport x from 'not-installed';` });
    const [small, big, missing] = text.split('\n');
    expect(small).toMatch(/^- shaky@1\.2\.3 \(small\).*already in the build.*ADDS \+0 B gzip/);
    expect(big).toMatch(/^- shaky@1\.2\.3 \(big\).*ADDS ~?\+\d/);
    expect(big).not.toMatch(/ADDS \+0 B/);
    expect(missing).toMatch(/not-installed: not installed/);
    expect(text).not.toMatch(/instead|lighter|recommend/i);
  });

  it('reports the build and why a package ships', async () => {
    const { root, call } = project();
    await build(root, 'src/main.js');
    const report = await call('build_report');
    expect(report).toMatch(/Total: .* gzip/);
    expect(report).toMatch(/\| shaky@1\.2\.3 \| /);
    const why = await call('why_package', { name: 'shaky' });
    expect(why).toMatch(/In the build: /);
    expect(why).toMatch(/- src\/main\.js:1/);
    const notBuilt = await call('why_package', { name: 'blob' });
    expect(notBuilt).toMatch(/Not in the build/);
    expect(notBuilt).toMatch(/- src\/extra\.js:1/);
  });

  it('diffs the build against a snapshot', async () => {
    const { root, call } = project();
    await build(root, 'src/main.js');
    expect(await call('size_diff')).toMatch(/No snapshot yet/);
    expect(await call('size_snapshot')).toMatch(/Snapshot taken/);
    expect(await call('size_diff')).toMatch(/has not changed/);
    // The change: main now also imports blob.
    writeFileSync(path.join(root, 'src/main.js'), `import { small } from 'shaky';\nimport blob from 'blob';\nconsole.log(small(1), blob.a());`);
    await new Promise((r) => setTimeout(r, 20));
    await build(root, 'src/main.js');
    const diff = await call('size_diff');
    expect(diff).toMatch(/Total: .* -> .* gzip \(\+/);
    expect(diff).toMatch(/Added to the build:\n- blob: \+/);
  });
});

describe('project helpers', () => {
  it('matches globs and finds source maps outside node_modules', async () => {
    expect(globToRegExp('dist/**/*.js.map').test('dist/a.js.map')).toBe(true);
    expect(globToRegExp('dist/**/*.js.map').test('dist/x/y/a.js.map')).toBe(true);
    expect(globToRegExp('dist/**/*.js.map').test('dist/a.css.map')).toBe(false);
    expect(globToRegExp('**/*.{ts,js}').test('src/a.ts')).toBe(true);
    const root = makeProject({ 'dist/a.js.map': '{}', 'dist/sub/b.js.map': '{}', 'dist/node_modules/c.js.map': '{}', 'src/d.js.map': '{}' });
    const maps = (await findSourceMaps(root)).map((m) => path.relative(root, m).replace(/\\/g, '/'));
    expect(maps).toEqual(['dist/a.js.map', 'dist/sub/b.js.map']);
  });
});
