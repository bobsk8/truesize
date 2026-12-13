/**
 * End-to-end test in a real VS Code: builds a fixture app with source maps,
 * opens it with the extension loaded, and checks the hovers.
 *
 *   npm run e2e
 */
import { runTests } from '@vscode/test-electron';
import * as esbuild from 'esbuild';
import * as path from 'node:path';
import { CJS_PKG, ESM_PKG, makeProject } from '../test/helpers';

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
  await runTests({
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(root, 'out/e2e/suite.cjs'),
    launchArgs: [workspace, '--disable-extensions', '--skip-welcome', '--skip-release-notes'],
  });
}

main().catch((err) => { console.error(err); process.exit(1); });
