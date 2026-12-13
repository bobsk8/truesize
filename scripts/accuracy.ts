/**
 * Accuracy benchmark: TrueSize's instant estimate vs. what a real Vite
 * production build ships, for popular packages.
 *
 *   npm run bench
 *
 * For each case it builds a one-import app with Vite (Rollup + minify), reads
 * the exact bytes per package from the build's source maps, and compares them
 * with the estimate for the same import statement.
 */
import { execSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { analyzeBuild, APP, UNKNOWN } from '../src/core/buildReport';
import { Estimator } from '../src/core/estimator';
import { PackageResolver } from '../src/core/resolve';
import { scanImports } from '../src/core/scanImports';
import { parseBareSpecifier } from '../src/core/specifier';

const CASES: Array<[string, string]> = [
  ['lodash (CommonJS)', `import { debounce } from 'lodash'; window.x = debounce;`],
  ['lodash-es', `import { debounce } from 'lodash-es'; window.x = debounce;`],
  ['dayjs', `import dayjs from 'dayjs'; window.x = dayjs;`],
  ['date-fns', `import { format } from 'date-fns'; window.x = format;`],
  ['react', `import React from 'react'; window.x = React;`],
  ['react-dom/client', `import { createRoot } from 'react-dom/client'; window.x = createRoot;`],
  ['axios', `import axios from 'axios'; window.x = axios;`],
  ['zod', `import { z } from 'zod'; window.x = z;`],
  ['nanoid', `import { nanoid } from 'nanoid'; window.x = nanoid;`],
  ['preact', `import { h, render } from 'preact'; window.x = [h, render];`],
];
const DEPS = ['vite@6', 'lodash', 'lodash-es', 'dayjs', 'date-fns', 'react@19', 'react-dom@19', 'axios', 'zod@3', 'nanoid', 'preact'];

async function main() {
  const root = mkdtempSync(path.join(tmpdir(), 'truesize-bench-'));
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'bench', private: true, type: 'module' }));
  console.log(`Installing ${DEPS.length} packages in ${root} …`);
  execSync(`npm install --no-audit --no-fund --loglevel=error ${DEPS.join(' ')}`, { cwd: root, stdio: 'inherit' });

  const vite = createRequire(path.join(root, 'package.json'))('vite') as typeof import('vite');
  const resolver = new PackageResolver();
  const estimator = new Estimator({ concurrency: 4 });
  const rows: Array<{ name: string; est: number; real: number; estGz: number; realGz: number }> = [];

  for (const [i, [name, code]] of CASES.entries()) {
    const dir = path.join(root, `case${i}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'index.html'), '<script type="module" src="./main.js"></script>');
    writeFileSync(path.join(dir, 'main.js'), code);
    await vite.build({ root: dir, logLevel: 'silent', build: { sourcemap: true, outDir: 'dist', emptyOutDir: true, modulePreload: false } });

    const assets = path.join(dir, 'dist/assets');
    const maps = readdirSync(assets).filter((f) => f.endsWith('.js.map')).map((f) => path.join(assets, f));
    const report = await analyzeBuild(dir, maps);

    const [ref] = scanImports(code);
    const pkg = parseBareSpecifier(ref.specifier)!.pkg;
    const info = (await resolver.resolve(dir, pkg))!;
    const r = await estimator.estimate({ ref, pkg, version: info.version, resolveDir: dir, externals: info.peers, platform: 'browser' });
    if (!r.ok) { console.log(`${name}: estimate failed: ${r.message}`); continue; }

    // Real cost = everything the build shipped except your own code, bundler glue and the peers we exclude by design.
    let real = 0; let realGz = 0;
    for (const [p, v] of report.packages) {
      if (p === APP || p === UNKNOWN || info.peers.includes(p)) continue;
      real += v.minified; realGz += v.gzip;
    }
    rows.push({ name, est: r.m.minified, real, estGz: r.m.gzip, realGz });
  }

  const pct = (a: number, b: number) => (b ? ((a - b) / b) * 100 : 0);
  console.log('\n| Import | Estimate (min) | Real Vite build (min) | Error | Estimate (gzip) | Real (gzip share) |');
  console.log('|---|---|---|---|---|---|');
  for (const r of rows) {
    console.log(`| ${r.name} | ${r.est} | ${r.real} | ${pct(r.est, r.real).toFixed(1)}% | ${r.estGz} | ${Math.round(r.realGz)} |`);
  }
  const mean = rows.reduce((a, r) => a + Math.abs(pct(r.est, r.real)), 0) / rows.length;
  console.log(`\nMean absolute error (minified): ${mean.toFixed(1)}% over ${rows.length} imports`);
}

main().catch((e) => { console.error(e); process.exit(1); });
