import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

/** Creates a throwaway project on disk from a `{ relativePath: content }` map. */
export function makeProject(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'truesize-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

/** A tree-shakable ESM package with three exports of known, very different sizes. */
export const ESM_PKG = {
  'node_modules/shaky/package.json': JSON.stringify({ name: 'shaky', version: '1.2.3', type: 'module', main: 'index.js', sideEffects: false }),
  'node_modules/shaky/index.js': `
    export function small(a) { return a + 1; }
    export function big() { return ${JSON.stringify('x'.repeat(5000))}; }
    export function huge() { return ${JSON.stringify(Array.from({ length: 4000 }, (_, i) => `w${i}`).join(' '))}; }
    export default function def() { return 'default'; }
  `,
};

/** A CommonJS package: no tree-shaking, everything is included. */
export const CJS_PKG = {
  'node_modules/blob/package.json': JSON.stringify({ name: 'blob', version: '2.0.0', main: 'index.js' }),
  'node_modules/blob/index.js': `exports.a = function(){ return ${JSON.stringify('y'.repeat(3000))}; }; exports.b = function(){ return 2; };`,
};

/** A package with a peer dependency that must not be charged to it. */
export const PEER_PKGS = {
  'node_modules/host/package.json': JSON.stringify({ name: 'host', version: '9.0.0', main: 'index.js' }),
  'node_modules/host/index.js': `module.exports = { render(){ return ${JSON.stringify('h'.repeat(4000))}; } };`,
  'node_modules/plugin/package.json': JSON.stringify({ name: 'plugin', version: '0.1.0', main: 'index.js', peerDependencies: { host: '*' } }),
  'node_modules/plugin/index.js': `const host = require('host'); module.exports = function plugin(){ return host.render() + 'p'; };`,
};

export const NODE_ONLY_PKG = {
  'node_modules/fsy/package.json': JSON.stringify({ name: 'fsy', version: '1.0.0', main: 'index.js' }),
  'node_modules/fsy/index.js': `const fs = require('fs'); module.exports = () => fs.readFileSync('x');`,
};
