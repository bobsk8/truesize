// Bundles the extension host into out/extension.js and the Build Explorer
// webview into out/webview/main.{js,css}.
// esbuild itself stays external: it is a runtime dependency with a native binary.
import * as esbuild from 'esbuild';
import { readFileSync } from 'node:fs';

const version = JSON.parse(readFileSync('package.json', 'utf8')).version;

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions[]} */
const builds = [
  {
    entryPoints: ['src/extension.ts'],
    bundle: true,
    outfile: 'out/extension.js',
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    external: ['vscode', 'esbuild'],
    sourcemap: !production,
    minify: production,
    logLevel: 'info',
  },
  {
    // The MCP server for AI agents: plain Node, no VS Code API.
    entryPoints: ['src/mcp/main.ts'],
    bundle: true,
    outfile: 'out/mcp.js',
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    external: ['esbuild'],
    define: { __TRUESIZE_VERSION__: JSON.stringify(version) },
    sourcemap: !production,
    minify: production,
    logLevel: 'info',
  },
  {
    entryPoints: ['src/webview/main.ts'],
    bundle: true,
    outdir: 'out/webview',
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    sourcemap: !production,
    minify: production,
    logLevel: 'info',
  },
];

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
