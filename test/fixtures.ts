import * as esbuild from 'esbuild';
import * as path from 'node:path';
import { writeFileSync } from 'node:fs';
import { analyzeBuild, type BuildReport } from '../src/core/buildReport';
import { CJS_PKG, ESM_PKG, makeProject } from './helpers';

export const esbuildApp = (root: string, entries: string[], outdir = 'dist') => esbuild.build({
  entryPoints: entries.map((e) => path.join(root, e)), bundle: true, minify: true, sourcemap: true, format: 'esm',
  outdir: path.join(root, outdir), logLevel: 'silent',
});

/** A small real app: two packages, an entry loaded by the page and one loaded on demand. */
export async function demoBuild(extra: Record<string, string> = {}): Promise<{ root: string; report: BuildReport }> {
  const root = makeProject({
    ...ESM_PKG, ...CJS_PKG,
    'package.json': JSON.stringify({ name: 'demo-app', version: '1.0.0' }, null, 2),
    'src/main.js': `import { big } from 'shaky'; console.log(big(), ${JSON.stringify('m'.repeat(300))});`,
    'src/lazy.js': `import blob from 'blob'; console.log(blob.a());`,
    ...extra,
  });
  await esbuildApp(root, ['src/main.js', 'src/lazy.js']);
  writeFileSync(path.join(root, 'dist/index.html'), '<script type="module" src="/main.js"></script>');
  const report = await analyzeBuild(root, [path.join(root, 'dist/main.js.map'), path.join(root, 'dist/lazy.js.map')]);
  return { root, report };
}

/** Deterministic pseudo-random numbers in [0, 1): fuzz tests must fail the same way every run. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
