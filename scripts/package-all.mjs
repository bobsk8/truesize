// Packages one .vsix per platform, each with the esbuild binary that platform runs.
//
//   npm run package:all                      every platform
//   npm run package:all -- --target linux-x64 [--target ...]
//   npm run package:all -- --host            only the platform of this machine (no download)
//
// esbuild ships a native binary per platform as an optional dependency, and npm
// installs only the one for the machine it runs on. A single .vsix built here
// would therefore break everywhere else. Each package is assembled in a staging
// folder: the built files, esbuild's JS, and the one binary package for the
// target (the local copy when it is the host's, otherwise `npm pack` from the
// registry, checked against the installed esbuild version).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const TARGETS = {
  'win32-x64': 'win32-x64',
  'win32-arm64': 'win32-arm64',
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64',
  'linux-armhf': 'linux-arm',
  'alpine-x64': 'linux-x64',
  'alpine-arm64': 'linux-arm64',
  'darwin-x64': 'darwin-x64',
  'darwin-arm64': 'darwin-arm64',
};

const root = process.cwd();
const args = process.argv.slice(2);
const hostTarget = `${process.platform}-${process.arch === 'arm' ? 'armhf' : process.arch}`;
const wanted = args.includes('--host') ? [hostTarget] : args.flatMap((a, i) => (a === '--target' ? [args[i + 1]] : []));
const targets = wanted.length ? wanted : Object.keys(TARGETS);
for (const t of targets) if (!TARGETS[t]) { console.error(`Unknown target "${t}". Known: ${Object.keys(TARGETS).join(', ')}`); process.exit(1); }

// No shell anywhere: arguments are passed as an array, never concatenated into a command line.
const node = (argv, cwd = root) => execFileSync(process.execPath, argv, { cwd, stdio: 'inherit' });
const npmCli = process.env.npm_execpath;
if (!npmCli) { console.error('Run this through npm: npm run package:all'); process.exit(1); }
const npm = (argv, cwd = root) => node([npmCli, ...argv], cwd);
const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const vsce = path.join(root, 'node_modules/@vscode/vsce/vsce');
const esbuildVersion = JSON.parse(readFileSync(path.join(root, 'node_modules/esbuild/package.json'), 'utf8')).version;

npm(['run', 'typecheck']);
node(['esbuild.mjs', '--production']);

const dist = path.join(root, 'dist');
mkdirSync(dist, { recursive: true });
const work = mkdtempSync(path.join(tmpdir(), 'truesize-package-'));

/** The folder of @esbuild/<name> at the installed esbuild version: local when present, else fetched. */
function binaryPackage(name) {
  const local = path.join(root, 'node_modules/@esbuild', name);
  if (existsSync(local) && JSON.parse(readFileSync(path.join(local, 'package.json'), 'utf8')).version === esbuildVersion) return local;
  const dir = path.join(work, 'bin', name);
  if (existsSync(dir)) return path.join(dir, 'package');
  mkdirSync(dir, { recursive: true });
  npm(['pack', `@esbuild/${name}@${esbuildVersion}`, '--pack-destination', dir, '--silent']);
  const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz'));
  if (!tarball) throw new Error(`npm pack produced no tarball for @esbuild/${name}`);
  // The binary must be the very file the lockfile pins, wherever npm fetched it from.
  const pinned = lock.packages?.[`node_modules/@esbuild/${name}`]?.integrity;
  const actual = `sha512-${createHash('sha512').update(readFileSync(path.join(dir, tarball))).digest('base64')}`;
  if (!pinned) throw new Error(`package-lock.json has no integrity for @esbuild/${name}`);
  if (pinned !== actual) throw new Error(`@esbuild/${name}: the downloaded tarball does not match package-lock.json (${actual} != ${pinned})`);
  execFileSync('tar', ['-xzf', tarball], { cwd: dir, stdio: 'inherit' });
  const got = JSON.parse(readFileSync(path.join(dir, 'package/package.json'), 'utf8'));
  if (got.name !== `@esbuild/${name}` || got.version !== esbuildVersion) throw new Error(`Unexpected package in tarball: ${got.name}@${got.version}`);
  return path.join(dir, 'package');
}

try {
  for (const target of targets) {
    const stage = path.join(work, 'stage', target);
    mkdirSync(stage, { recursive: true });
    for (const f of ['out/extension.js', 'out/mcp.js', 'out/webview/main.js', 'out/webview/main.css', 'README.md', 'CHANGELOG.md', 'LICENSE', 'resources/icon.png', 'resources/activity.svg', 'resources/walkthrough', '.vscodeignore', 'node_modules/esbuild']) {
      cpSync(path.join(root, f), path.join(stage, f), { recursive: true });
    }
    cpSync(binaryPackage(TARGETS[target]), path.join(stage, 'node_modules/@esbuild', TARGETS[target]), { recursive: true });
    // The staged manifest carries no build scripts: everything is already built.
    const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    delete manifest.scripts;
    delete manifest.devDependencies;
    writeFileSync(path.join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    const out = path.join(dist, `${manifest.name}-${target}-${manifest.version}.vsix`);
    node([vsce, 'package', '--target', target, '--out', out], stage);
    console.log(`packaged ${path.relative(root, out)}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log('\nNext: npm run audit:vsix');
