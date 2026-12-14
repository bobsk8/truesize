/**
 * End-to-end test: builds a fixture app with source maps, talks to the built
 * MCP server over stdio like an agent would, then opens the app in a real
 * VS Code with the extension loaded and checks hovers, commands and the report.
 *
 *   npm run e2e
 */
import { runTests } from '@vscode/test-electron';
import * as esbuild from 'esbuild';
import * as path from 'node:path';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { CJS_PKG, ESM_PKG, makeProject } from '../test/helpers';

/** Starts `node out/mcp.js` and exchanges JSON-RPC lines with it, exactly as an MCP client does. */
async function mcpProbe(server: string, workspace: string): Promise<void> {
  const child = spawn(process.execPath, [server, '--root', workspace], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, TRUESIZE_STATE: mkdtempSync(path.join(tmpdir(), 'truesize-e2e-state-')), TRUESIZE_CACHE: path.join(mkdtempSync(path.join(tmpdir(), 'truesize-e2e-cache-')), 'sizes.json') },
  });
  const waiting = new Map<number, (v: any) => void>();
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  });
  let next = 1;
  const request = (method: string, params?: unknown) => new Promise<any>((resolve, reject) => {
    const id = next++;
    const timer = setTimeout(() => reject(new Error(`MCP server did not answer ${method} in 30 s`)), 30_000);
    waiting.set(id, (v) => { clearTimeout(timer); resolve(v); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const tool = async (name: string, args: Record<string, unknown> = {}) => (await request('tools/call', { name, arguments: args })).result.content[0].text as string;
  try {
    const init = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'truesize');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const tools = (await request('tools/list')).result.tools.map((t: any) => t.name);
    assert.deepEqual(tools, ['check_imports', 'build_report', 'why_package', 'size_snapshot', 'size_diff']);
    const check = await tool('check_imports', { code: `import { big } from 'shaky';\nimport { b } from 'blob';`, file: 'src/app.ts' });
    assert.match(check, /shaky@1\.2\.3 \(big\)/);
    assert.match(check, /blob@/);
    const report = await tool('build_report');
    assert.match(report, /^## Build size: /);
    assert.match(report, /\| shaky@1\.2\.3 \| /);
    assert.match(await tool('why_package', { name: 'shaky' }), /src\/built\.ts:1/);
    assert.match(await tool('size_snapshot'), /Snapshot taken/);
    assert.match(await tool('size_diff'), /has not changed since the snapshot/);
    const outside = await request('tools/call', { name: 'check_imports', arguments: { code: `import 'shaky';`, file: '../../outside.ts' } });
    assert.equal(outside.result.isError, true);
    console.log('[e2e] MCP server over stdio: all checks passed');
  } finally {
    child.stdin.end();
    child.kill();
  }
}

async function main() {
  const workspace = makeProject({
    ...ESM_PKG,
    ...CJS_PKG,
    'node_modules/typed/package.json': JSON.stringify({ name: 'typed', version: '1.0.0', types: 'index.d.ts' }),
    'node_modules/typed/index.d.ts': 'export interface T { a: number }',
    'src/app.ts': [
      `import { big } from 'shaky';`,
      `import { b } from 'blob';`,
      `import type { T } from 'typed';`,
      `import gone from 'not-there';`,
      `export const out: [unknown, unknown, T?] = [big(), b];`,
      `void gone;`,
    ].join('\n'),
    // Only shaky is in this "previous build"; blob was added afterwards.
    'src/built.ts': `import { big } from 'shaky'; console.log(big());`,
  });
  await esbuild.build({
    entryPoints: [path.join(workspace, 'src/built.ts')], bundle: true, minify: true, sourcemap: true,
    outdir: path.join(workspace, 'dist'), logLevel: 'silent',
  });

  const root = path.resolve(__dirname, '../..'); // out/e2e -> project root
  await mcpProbe(path.join(root, 'out/mcp.js'), workspace);
  await runTests({
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(root, 'out/e2e/suite.cjs'),
    launchArgs: [workspace, '--disable-extensions', '--skip-welcome', '--skip-release-notes'],
  });
}

main().catch((err) => { console.error(err); process.exit(1); });
