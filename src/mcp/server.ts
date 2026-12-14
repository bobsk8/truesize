import { promises as fs, statSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { analyzeBuild, APP, UNKNOWN, type BuildReport } from '../core/buildReport';
import { SizeCache } from '../core/cache';
import { Engine, type EngineSettings, type Item } from '../core/engine';
import { buildExplorer, type ExplorerData, type Sizes3 } from '../core/explorer';
import { formatAge, formatBytes } from '../core/format';
import { DEFAULT_MAP_GLOBS, findSourceFiles, findSourceMaps, indexImporters } from '../core/project';

/**
 * TrueSize as an MCP server (stdio, JSON-RPC 2.0, no network): coding agents
 * ask what an import adds to the real build, how the build is made up, why a
 * package ships, and how a change moved the numbers. Facts only: it never
 * recommends packages.
 */

declare const __TRUESIZE_VERSION__: string;
export const VERSION = typeof __TRUESIZE_VERSION__ === 'string' ? __TRUESIZE_VERSION__ : '0.0.0-dev';
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS = `TrueSize measures JavaScript bundle size for the project at hand, locally (nothing leaves the machine).
- Before adding an import or a dependency, call check_imports with the import lines: it says what they would add to the real build.
- Before a change that may affect size: size_snapshot; after it, rebuild the app and call size_diff.
- build_report shows what the build is made of; why_package shows why a package ships (who imports it, which packages pull it in).
TrueSize reports measurements only. It does not recommend packages: choosing dependencies stays with the user.`;

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

const TOOLS: Tool[] = [
  {
    name: 'check_imports',
    title: 'Check imports',
    description: 'Measure import statements before (or after) writing them: the size of each import on its own, whether the package already ships in the build, and what it would ADD to the real build (only the code not already there). Pass the import lines, or a whole file. Works for installed packages only; nothing is downloaded.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: "Import statements or file contents, e.g. \"import { debounce } from 'lodash';\"" },
        file: { type: 'string', description: 'Where the code goes (path relative to the project), so packages resolve as they would there. Default: the project root.' },
      },
      required: ['code'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'build_report',
    title: 'Build report',
    description: "What the app's real build is made of, read from its source maps: total, first load (what the page downloads before it runs), your code vs dependencies, the heaviest packages, packages shipped more than once. Build the app with source maps first.",
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'How many packages to list (default 15).' } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'why_package',
    title: 'Why is this package here',
    description: 'Why a package is in the build: the files of the project that import it (file:line), the packages in the build that depend on it, what it brings in, which build files carry it and how much it weighs.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Package name, e.g. "lodash" or "@scope/pkg".' } },
      required: ['name'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'size_snapshot',
    title: 'Snapshot build size',
    description: 'Record the current build size, to compare against after a change with size_diff. Call it before editing.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'size_diff',
    title: 'Diff build size',
    description: 'Compare the current build with the last size_snapshot: change in total and first-load size, and the packages that were added, removed, grew or shrank. Rebuild the app before calling it.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

interface Snapshot {
  root: string;
  builtAt: number;
  takenAt: number;
  total: Sizes3;
  firstLoad?: Sizes3;
  packages: Record<string, Sizes3>;
}

type Json = Record<string, any>;

export interface ServerOptions {
  root: string;
  /** Where measurements are cached between runs; null keeps them in memory. */
  cacheFile?: string | null;
  /** Where snapshots are kept, so they survive a restart of the server. */
  stateDir?: string;
  mapGlobs?: string[];
}

export class TrueSizeServer {
  private readonly root: string;
  private readonly engine: Engine;
  private readonly cache: SizeCache;
  private readonly ready: Promise<void>;
  private report?: { sig: string; report: BuildReport };
  private readonly settings: EngineSettings = { metric: 'gzip', platform: 'auto', showTypeOnly: false, exclude: [] };

  constructor(private readonly opts: ServerOptions) {
    this.root = path.resolve(opts.root);
    this.cache = new SizeCache(opts.cacheFile === undefined ? path.join(os.homedir(), '.cache', 'truesize', 'sizes.json') : opts.cacheFile);
    this.ready = this.cache.load();
    this.engine = new Engine(this.cache, () => this.report?.report, () => {});
  }

  /** Handle one JSON-RPC message; returns the response, or undefined for notifications. */
  async handle(msg: Json): Promise<Json | undefined> {
    const id = msg?.id;
    const isRequest = id !== undefined && id !== null;
    try {
      const result = await this.dispatch(msg?.method, msg?.params ?? {});
      return isRequest ? { jsonrpc: '2.0', id, result } : undefined;
    } catch (e) {
      if (!isRequest) return undefined;
      const code = e instanceof RpcError ? e.code : -32603;
      return { jsonrpc: '2.0', id, error: { code, message: e instanceof Error ? e.message : String(e) } };
    }
  }

  private async dispatch(method: string, params: Json): Promise<Json> {
    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        return {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'truesize', title: 'TrueSize', version: VERSION },
          instructions: INSTRUCTIONS,
        };
      }
      case 'ping': return {};
      case 'tools/list': return { tools: TOOLS };
      case 'tools/call': return this.call(params.name, params.arguments ?? {});
      default:
        if (typeof method === 'string' && method.startsWith('notifications/')) return {};
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  async call(name: string, args: Json): Promise<Json> {
    await this.ready;
    try {
      const text = await this.run(name, args);
      return { content: [{ type: 'text', text }] };
    } catch (e) {
      if (e instanceof RpcError) throw e;
      return { content: [{ type: 'text', text: `TrueSize: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
    }
  }

  private run(name: string, args: Json): Promise<string> {
    switch (name) {
      case 'check_imports': return this.checkImports(String(args.code ?? ''), args.file ? String(args.file) : undefined);
      case 'build_report': return this.buildReport(Number(args.limit) > 0 ? Math.min(100, Number(args.limit)) : 15);
      case 'why_package': return this.whyPackage(String(args.name ?? '').trim());
      case 'size_snapshot': return this.snapshot();
      case 'size_diff': return this.diff();
      default: throw new RpcError(-32602, `Unknown tool: ${name}`);
    }
  }

  // ---------- build ----------

  /** The current build report, re-read only when a source map changed. */
  private async currentReport(): Promise<BuildReport | undefined> {
    const maps = await findSourceMaps(this.root, this.opts.mapGlobs ?? DEFAULT_MAP_GLOBS);
    if (!maps.length) { this.report = undefined; return undefined; }
    const sig = maps.map((m) => { try { return `${m}:${statSync(m).mtimeMs}`; } catch { return m; } }).join('|');
    if (this.report?.sig !== sig) this.report = { sig, report: await analyzeBuild(this.root, maps) };
    return this.report.report;
  }

  private async explorer(report: BuildReport): Promise<ExplorerData> {
    const versions = new Map<string, string>();
    await Promise.all([...report.packages.keys()].filter((p) => p !== APP && p !== UNKNOWN).map(async (p) => {
      const info = await this.engine.resolver.resolve(this.root, p);
      if (info) versions.set(p, info.version);
    }));
    return buildExplorer(report, (p) => versions.get(p));
  }

  private noBuild(): string {
    const where = [...new Set((this.opts.mapGlobs ?? DEFAULT_MAP_GLOBS).map((g) => g.split('/')[0] + '/'))].join(', ');
    return `No build with source maps found in ${this.root} (looked in ${where}).
Build the app with source maps, then call again:
- Vite: build: { sourcemap: true }
- webpack: devtool: 'source-map'
- Next.js: productionBrowserSourceMaps: true
- esbuild / Rollup: sourcemap: true`;
  }

  // ---------- tools ----------

  private async checkImports(code: string, file?: string): Promise<string> {
    if (!code.trim()) throw new Error('`code` is empty: pass the import statements to measure.');
    const report = await this.currentReport();
    const target = file ? path.resolve(this.root, file) : path.join(this.root, '__truesize_check__.ts');
    const items = await this.engine.settle(target, code, this.settings);
    if (!items.length) return 'No package imports found in `code` (relative imports and type-only imports cost nothing to check here).';

    const lines: string[] = [];
    const trusted = report && report.builtAt > 0;
    let added = 0;
    let addedKnown = true;
    for (const it of items) lines.push(this.describe(it, report));
    for (const it of items) {
      const st = it.state;
      if (st.kind === 'sized' && st.added) added += st.added.gzip;
      else addedKnown = false;
    }
    const head = items.length > 1 && trusted && addedKnown ? `Together these imports add about +${formatBytes(added)} gzip to the build (modules shared between them may be counted twice).\n\n` : '';
    const foot = trusted
      ? `\n\nBuild: ${formatBytes(report!.total.gzip)} gzip, built ${formatAge(Date.now() - report!.builtAt)}.`
      : '\n\nNo build with source maps was found, so "adds to the build" is unknown: the sizes above are each import on its own. Build with source maps for exact numbers.';
    return head + lines.join('\n') + foot;
  }

  private describe(it: Item, report?: BuildReport): string {
    const what = it.ref.usesAll ? '* (whole module)' : [it.ref.usesDefault ? 'default' : '', ...it.ref.names].filter(Boolean).join(', ') || 'side effects only';
    const name = `${it.pkg}${it.info ? `@${it.info.version}` : ''}`;
    const st = it.state;
    if (st.kind === 'missing') return `- ${it.ref.specifier}: not installed in this project. TrueSize only measures installed packages (nothing is downloaded).`;
    if (st.kind === 'failed') return `- ${name} (${what}): could not be measured: ${st.message}`;
    if (st.kind !== 'sized') return `- ${name} (${what}): still measuring, call again in a moment.`;
    const parts = [`- ${name} (${what})`];
    if (st.estimate) parts.push(`on its own ${sizes(st.estimate)}`);
    if (st.build) parts.push(`already in the build: ${formatBytes(st.build.gzip)} gzip shipped`);
    else if (report?.builtAt) parts.push(report.packages.has(it.pkg) ? 'in the build, but the build is older than the installed version' : 'not in the build yet');
    if (st.added) parts.push(`ADDS ${st.added.approx ? '~' : ''}+${formatBytes(st.added.gzip)} gzip (+${formatBytes(st.added.minified)} min)${st.added.gzip === 0 ? ': everything it needs already ships' : ''}`);
    return parts.join('; ');
  }

  private async buildReport(limit: number): Promise<string> {
    const report = await this.currentReport();
    if (!report || !report.files) return this.noBuild();
    const data = await this.explorer(report);
    const t = report.total;
    const app = report.packages.get(APP);
    const deps = data.packages.reduce((a, p) => a + p.size.gzip, 0);
    const out: string[] = [];
    out.push(`Build of ${this.root}: ${report.files} file(s), built ${formatAge(Date.now() - report.builtAt)}.`);
    out.push(`Total: ${sizes(t)}.`);
    if (data.firstLoad) out.push(`First load (files the HTML loads): ${formatBytes(data.firstLoad.gzip)} gzip. The rest loads on demand.`);
    out.push(`Your code: ${formatBytes(app?.gzip ?? 0)} gzip. Dependencies: ${formatBytes(deps)} gzip (${pct(deps, t.gzip)}).`);
    out.push('', `Packages by gzip size (top ${Math.min(limit, data.packages.length)} of ${data.packages.length}):`);
    for (const p of data.packages.slice(0, limit)) {
      const chunks = report.chunks.filter((c) => c.modules.some((m) => m.pkg === p.name));
      const lazy = chunks.length && chunks.every((c) => c.loading === 'lazy') ? ', on demand only' : '';
      const copies = p.copies ? `, installed ${p.copies.length}x (${p.copies.map((c) => c.version ?? '?').join(', ')})` : '';
      out.push(`- ${p.name}${p.version ? `@${p.version}` : ''}: ${formatBytes(p.size.gzip)} gzip, ${pct(p.size.gzip, t.gzip)}${lazy}${copies}`);
    }
    const dup = data.insights.find((i) => i.title === 'Duplicated code');
    if (dup && dup.tone !== 'good') out.push('', `Duplicated code: ${dup.value} (${dup.detail}).`);
    if (report.warnings.length) out.push('', `Warnings: ${report.warnings.slice(0, 5).join('; ')}`);
    return out.join('\n');
  }

  private async whyPackage(name: string): Promise<string> {
    if (!name) throw new Error('`name` is empty: pass a package name.');
    const report = await this.currentReport();
    const importers = await indexImporters(this.root, await findSourceFiles(this.root));
    const imp = importers.get(name) ?? [];
    const out: string[] = [];
    const info = await this.engine.resolver.resolve(this.root, name);
    out.push(`${name}${info ? `@${info.version}` : ' (not installed at the project root)'}`);

    if (report?.files) {
      const data = await this.explorer(report);
      const p = data.packages.find((x) => x.name === name);
      if (p) {
        out.push(`In the build: ${sizes(p.size)}, ${pct(p.size.gzip, report.total.gzip)} of the build.`);
        const chunks = report.chunks.filter((c) => c.modules.some((m) => m.pkg === name));
        out.push(`Build files: ${chunks.map((c) => `${c.file}${c.loading ? ` (${c.loading === 'initial' ? 'first load' : 'on demand'})` : ''}`).join(', ')}`);
        if (p.copies) out.push(`Installed ${p.copies.length} times: ${p.copies.map((c) => `${c.version ?? '?'} at ${c.dir} (${formatBytes(c.size.gzip)} gzip)`).join('; ')}`);
        out.push(p.requiredBy.length ? `Pulled in by (packages in the build that depend on it): ${p.requiredBy.join(', ')}` : 'No other package in the build depends on it.');
        const brings = data.packages.filter((x) => x.requiredBy.includes(name));
        if (brings.length) out.push(`Brings in: ${brings.map((x) => `${x.name} (${formatBytes(x.size.gzip)} gzip)`).join(', ')}`);
      } else {
        out.push('Not in the build: nothing of it ships (unused, type-only, tree-shaken away, or the build is out of date).');
      }
    } else {
      out.push('No build with source maps found, so only imports are listed.');
    }
    if (imp.length) {
      out.push(`Imported by ${imp.length} file(s) of yours:`);
      for (const i of imp.slice(0, 50)) out.push(`- ${i.rel}:${i.line + 1}`);
      if (imp.length > 50) out.push(`- and ${imp.length - 50} more`);
    } else {
      out.push('No file of yours imports it directly.');
    }
    return out.join('\n');
  }

  // ---------- snapshot / diff ----------

  private snapshotFile(): string {
    const dir = this.opts.stateDir ?? path.join(os.tmpdir(), 'truesize-mcp');
    return path.join(dir, `${createHash('sha1').update(this.root.toLowerCase()).digest('hex').slice(0, 16)}.json`);
  }

  private async snapshot(): Promise<string> {
    const report = await this.currentReport();
    if (!report || !report.files) return this.noBuild();
    const data = await this.explorer(report);
    const snap: Snapshot = {
      root: this.root, builtAt: report.builtAt, takenAt: Date.now(), total: report.total, firstLoad: data.firstLoad,
      packages: Object.fromEntries([...report.packages].map(([k, v]) => [k, { minified: v.minified, gzip: v.gzip, brotli: v.brotli }])),
    };
    const file = this.snapshotFile();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(snap));
    return `Snapshot taken: ${sizes(report.total)}${data.firstLoad ? `, first load ${formatBytes(data.firstLoad.gzip)} gzip` : ''}, ${report.packages.size} package(s).
After your change, rebuild the app and call size_diff.`;
  }

  private async diff(): Promise<string> {
    let snap: Snapshot;
    try { snap = JSON.parse(await fs.readFile(this.snapshotFile(), 'utf8')); } catch { return 'No snapshot yet: call size_snapshot before the change, then rebuild and call size_diff.'; }
    const report = await this.currentReport();
    if (!report || !report.files) return this.noBuild();
    if (report.builtAt <= snap.builtAt) {
      return `The build has not changed since the snapshot (built ${formatAge(Date.now() - report.builtAt)}). Rebuild the app, then call size_diff again.`;
    }
    const data = await this.explorer(report);
    const out: string[] = [];
    out.push(`Total: ${formatBytes(snap.total.gzip)} -> ${formatBytes(report.total.gzip)} gzip (${delta(report.total.gzip - snap.total.gzip)}); min ${delta(report.total.minified - snap.total.minified)}.`);
    if (snap.firstLoad && data.firstLoad) out.push(`First load: ${formatBytes(snap.firstLoad.gzip)} -> ${formatBytes(data.firstLoad.gzip)} gzip (${delta(data.firstLoad.gzip - snap.firstLoad.gzip)}).`);
    const names = new Set([...Object.keys(snap.packages), ...report.packages.keys()]);
    const changes: Array<{ name: string; before: number; after: number }> = [];
    for (const n of names) {
      const before = snap.packages[n]?.gzip ?? 0;
      const after = report.packages.get(n)?.gzip ?? 0;
      if (Math.abs(after - before) >= 50) changes.push({ name: n, before, after });
    }
    changes.sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before));
    const added = changes.filter((c) => !c.before);
    const removed = changes.filter((c) => !c.after);
    const moved = changes.filter((c) => c.before && c.after);
    if (added.length) out.push('', 'Added to the build:', ...added.map((c) => `- ${c.name}: +${formatBytes(c.after)} gzip`));
    if (removed.length) out.push('', 'Removed from the build:', ...removed.map((c) => `- ${c.name}: -${formatBytes(c.before)} gzip`));
    if (moved.length) out.push('', 'Changed:', ...moved.map((c) => `- ${c.name}: ${formatBytes(c.before)} -> ${formatBytes(c.after)} gzip (${delta(c.after - c.before)})`));
    if (!changes.length) out.push('No package changed by more than 50 B.');
    return out.join('\n');
  }
}

class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

const sizes = (s: Sizes3) => `${formatBytes(s.gzip)} gzip / ${formatBytes(s.brotli)} brotli / ${formatBytes(s.minified)} min`;
const pct = (part: number, whole: number) => `${whole ? ((part / whole) * 100).toFixed(part / whole < 0.1 ? 1 : 0) : 0}%`;
const delta = (d: number) => (d === 0 ? '±0 B' : `${d > 0 ? '+' : '-'}${formatBytes(Math.abs(d))}`);

/** Serve over stdio: one JSON-RPC message per line in and out. Logs go to stderr. */
export function serveStdio(server: TrueSizeServer): void {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: Json;
      try { msg = JSON.parse(line); } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
        continue;
      }
      void server.handle(msg).then((res) => { if (res) process.stdout.write(`${JSON.stringify(res)}\n`); });
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
