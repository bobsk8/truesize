import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { SizeCache } from '../src/core/cache';
import type { Measurement } from '../src/core/estimator';
import { serveStdio, TrueSizeServer } from '../src/mcp/server';
import { CJS_PKG, ESM_PKG, makeProject } from './helpers';
import { esbuildApp } from './fixtures';

const under = (dir: string, files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([k, v]) => [`${dir}/${k}`, v]));

async function monorepo() {
  const root = makeProject({
    'package.json': JSON.stringify({ name: 'mono', private: true }),
    ...under('apps/web', {
      ...ESM_PKG,
      'package.json': JSON.stringify({ name: '@mono/web', truesize: { budget: { total: '10 B' } } }),
      'src/main.js': `import { big } from 'shaky';\nconsole.log(big());`,
    }),
    ...under('apps/admin', {
      ...CJS_PKG,
      'package.json': JSON.stringify({ name: '@mono/admin' }),
      'src/main.js': `import blob from 'blob';\nconsole.log(blob.a());`,
    }),
  });
  await esbuildApp(root, ['apps/web/src/main.js'], 'apps/web/dist');
  await esbuildApp(root, ['apps/admin/src/main.js'], 'apps/admin/dist');
  const stateDir = mkdtempSync(path.join(tmpdir(), 'truesize-state-'));
  const server = new TrueSizeServer({ root, cacheFile: null, stateDir });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return res!.result.content[0].text as string;
  };
  return { root, server, call, stateDir };
}

describe('MCP in a monorepo', () => {
  it('asks which project when there are several, and lists them', async () => {
    const { call } = await monorepo();
    const text = await call('build_report');
    expect(text).toContain('This folder has 2 builds');
    expect(text).toContain('apps/admin');
    expect(text).toContain('apps/web');
    expect(text).toContain('Pass `project` to pick one: apps/admin, apps/web.');
  });
  it('reports the project asked for, by path', async () => {
    const { call, root } = await monorepo();
    const web = await call('build_report', { project: 'apps/web' });
    expect(web).toContain('## Build size: @mono/web');
    expect(web).toMatch(/\| shaky@1\.2\.3 \|/);
    expect(web).not.toContain('blob');
    expect(web).toMatch(/Budget: total is .* over its 10 B budget/);
    const admin = await call('build_report', { project: path.join(root, 'apps', 'admin') });
    expect(admin).toContain('## Build size: @mono/admin');
    expect(admin).toMatch(/\| blob@/);
    expect(admin).not.toContain('Budget');
    expect(await call('build_report', { project: 'apps/nope' })).toMatch(/No build found for project "apps\/nope"\. Projects with a build: apps\/admin, apps\/web\./);
  });
  it('picks the project from the file being edited', async () => {
    const { call } = await monorepo();
    const inWeb = await call('check_imports', { code: `import { big } from 'shaky';`, file: 'apps/web/src/main.js' });
    expect(inWeb).toMatch(/shaky@1\.2\.3 \(big\)/);
    expect(inWeb).toMatch(/already in the build|adds 0 B/i);
    const inAdmin = await call('check_imports', { code: `import blob from 'blob';`, file: 'apps/admin/src/other.js' });
    expect(inAdmin).toMatch(/blob@\d/);
    // Without a file or a project there is no build to compare with: estimates only, and it says so.
    const nowhere = await call('check_imports', { code: `import blob from 'blob';` });
    expect(nowhere).toMatch(/project/i);
  });
  it('explains a package inside one project and keeps snapshots apart', async () => {
    const { call, stateDir } = await monorepo();
    const why = await call('why_package', { name: 'shaky', project: 'apps/web' });
    expect(why).toMatch(/shaky@1\.2\.3/);
    expect(why).toContain('- src/main.js:1');
    expect(await call('why_package', { name: 'shaky', project: 'apps/admin' })).toMatch(/not in the build/i);
    expect(await call('size_diff', { project: 'apps/web' })).toContain('No snapshot yet');
    expect(await call('size_snapshot', { project: 'apps/web' })).toContain('Snapshot taken');
    expect(await call('size_snapshot', { project: 'apps/admin' })).toContain('Snapshot taken');
    expect(readdirSync(stateDir)).toHaveLength(2);
    for (const f of readdirSync(stateDir)) expect(f).toMatch(/^[0-9a-f]{16,64}\.json$/); // no project path in file names
    expect(await call('size_diff', { project: 'apps/web' })).toContain('The build has not changed since the snapshot');
  });
  it('reads a rebuilt project again and reuses the report otherwise', async () => {
    const { call, root } = await monorepo();
    const first = await call('build_report', { project: 'apps/web' });
    expect(await call('build_report', { project: 'apps/web' })).toBe(first);
    writeFileSync(path.join(root, 'apps/web/src/main.js'), `import { big, small } from 'shaky';\nconsole.log(big(), small(2), ${JSON.stringify('x'.repeat(4000))});`);
    await new Promise((r) => setTimeout(r, 20));
    await esbuildApp(root, ['apps/web/src/main.js'], 'apps/web/dist');
    expect(await call('build_report', { project: 'apps/web' })).not.toBe(first);
  });
});

describe('MCP over stdio', () => {
  const start = () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: any[] = [];
    let buf = '';
    output.on('data', (c) => {
      buf += c;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, nl))); buf = buf.slice(nl + 1); }
    });
    let ended = false;
    serveStdio(new TrueSizeServer({ root: makeProject({ 'src/a.js': '' }), cacheFile: null }), input, output, () => { ended = true; });
    const wait = async (n: number) => { for (let i = 0; i < 200 && lines.length < n; i++) await new Promise((r) => setTimeout(r, 5)); };
    return { input, lines, wait, ended: () => ended };
  };

  it('answers one JSON-RPC message per line, even when split across chunks', async () => {
    const { input, lines, wait } = start();
    const msg = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
    input.write(msg.slice(0, 10));
    input.write(`${msg.slice(10)}\n\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping' })}\n`);
    await wait(2);
    expect(lines.map((l) => l.id).sort()).toEqual([7, 8]);
    expect(lines.find((l) => l.id === 7).result.tools).toHaveLength(5);
  });
  it('reports bad JSON and keeps going', async () => {
    const { input, lines, wait } = start();
    input.write('{nope\n');
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
    await wait(2);
    expect(lines[0].error).toEqual({ code: -32700, message: 'Parse error' });
    expect(lines[1].id).toBe(1);
  });
  it('drops a line that never ends instead of growing without bound', async () => {
    const { input, lines, wait, ended } = start();
    const chunk = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 5; i++) input.write(chunk);
    await wait(1);
    expect(lines[0].error.message).toBe('Message too long');
    input.write(`\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
    await wait(2);
    expect(lines[lines.length - 1].id).toBe(2);
    input.end();
    await new Promise((r) => setTimeout(r, 20));
    expect(ended()).toBe(true);
  });
});

describe('size cache', () => {
  const m = (n: number): Measurement => ({ minified: n, gzip: n, brotli: n, platform: 'browser', composition: [], modules: {} });

  it('keeps the most recently used entries', () => {
    const cache = new SizeCache(null, 3);
    for (const k of ['a', 'b', 'c']) cache.set(k, m(1));
    expect(cache.get('a')!.gzip).toBe(1); // touch `a`
    cache.set('d', m(4));
    expect(cache.size).toBe(3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBeDefined();
    cache.set('a', m(9));
    expect(cache.get('a')!.gzip).toBe(9);
    cache.clear();
    expect(cache.size).toBe(0);
  });
  it('survives a restart, and never leaves a half-written file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'truesize-cache-'));
    const file = path.join(dir, 'deep', 'sizes.json');
    const cache = new SizeCache(file);
    await cache.load(); // no file yet
    cache.set('k', m(42));
    await cache.flush();
    expect(existsSync(file)).toBe(true);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    const again = new SizeCache(file);
    await again.load();
    expect(again.get('k')!.gzip).toBe(42);
    const small = new SizeCache(file, 0);
    await small.load();
    expect(small.size).toBeLessThanOrEqual(1);
  });
  it('starts empty from a broken or foreign file, and ignores a folder it cannot write to', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'truesize-cache-'));
    for (const text of ['{broken', '{"v":2,"entries":[["k",{}]]}', '{"v":1,"entries":"x"}', 'null']) {
      const file = path.join(dir, 'c.json');
      writeFileSync(file, text);
      const cache = new SizeCache(file);
      await cache.load();
      expect(cache.size, text).toBe(0);
    }
    const blocked = new SizeCache(path.join(dir, 'c.json', 'under-a-file', 'x.json'));
    blocked.set('k', m(1));
    await expect(blocked.flush()).resolves.toBeUndefined();
    const memoryOnly = new SizeCache(null);
    await memoryOnly.load();
    memoryOnly.set('k', m(1));
    await memoryOnly.flush();
    expect(memoryOnly.size).toBe(1);
  });
});
