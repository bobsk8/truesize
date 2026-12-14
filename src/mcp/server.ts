import { promises as fs, statSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { analyzeBuild, APP, UNKNOWN, type BuildReport } from '../core/buildReport';
import { checkBudget, readBudget } from '../core/budget';
import { diffBuilds, summarize, type BuildSummary } from '../core/diff';
import { SizeCache } from '../core/cache';
import { Engine, type EngineSettings, type Item } from '../core/engine';
import { buildExplorer, type ExplorerData, type Sizes3 } from '../core/explorer';
import { formatAge, formatBytes } from '../core/format';
import { clean, isInside, isPackageName, isSafeGlob } from '../core/paths';
import { DEFAULT_MAP_GLOBS, findSourceFiles, findSourceMaps, groupByProject, indexImporters, innermostRoot, projectName, type Importer } from '../core/project';
import { budgetLines, diffLines, percent, reportMarkdown } from '../core/reportText';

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
- In a monorepo, pass "project" (a folder such as "apps/web") to pick which build to look at.
- A size budget set in package.json ("truesize": { "budget": ... }) is reported by build_report and size_diff.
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
        project: { type: 'string', description: 'Monorepo only: which project to look at, as a folder relative to the root (e.g. "apps/web"). Not needed when there is one build.' },
      },
      required: ['code'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'build_report',
    title: 'Build report',
    description: "What the app's real build is made of, read from its source maps: total, first load (what the page downloads before it runs), your code vs dependencies, the heaviest packages, packages shipped more than once, and the size budget when one is set. Build the app with source maps first.",
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'How many packages to list (default 15, at most 100).' }, project: { type: 'string', description: 'Monorepo only: which project to look at, as a folder relative to the root (e.g. "apps/web"). Not needed when there is one build.' } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'why_package',
    title: 'Why is this package here',
    description: 'Why a package is in the build: the files of the project that import it (file:line), the packages in the build that depend on it, what it brings in, which build files carry it and how much it weighs.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Package name, e.g. "lodash" or "@scope/pkg".' }, project: { type: 'string', description: 'Monorepo only: which project to look at, as a folder relative to the root (e.g. "apps/web"). Not needed when there is one build.' } },
      required: ['name'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'size_snapshot',
    title: 'Snapshot build size',
    description: 'Record the current build size, to compare against after a change with size_diff. Call it before editing.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Monorepo only: which project to look at, as a folder relative to the root (e.g. "apps/web"). Not needed when there is one build.' } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'size_diff',
    title: 'Diff build size',
    description: 'Compare the current build with the last size_snapshot: change in total and first-load size, and the packages that were added, removed, grew or shrank. Rebuild the app before calling it.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Monorepo only: which project to look at, as a folder relative to the root (e.g. "apps/web"). Not needed when there is one build.' } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

interface Snapshot extends BuildSummary {
  root: string;
  takenAt: number;
}

type Json = Record<string, any>;

export interface ServerOptions {
  /** The folder the agent works in. Nothing outside it is read. */
  root: string;
  /** Where measurements are cached between runs; null keeps them in memory. */
  cacheFile?: string | null;
  /** Where snapshots are kept, so they survive a restart of the server. */
  stateDir?: string;
  mapGlobs?: string[];
}

/** One project with a build: the whole folder, or one package of a monorepo. */
interface Project {
  root: string;
  /** Path relative to the server root, forward slashes; '.' for the root itself. */
  rel: string;
  maps: string[];
}

/** Inputs an agent may send are bounded: the server never does unbounded work on request. */
/** Source maps read per workspace, like the extension. */
const MAX_MAPS = 5000;
const MAX_CODE = 200_000;
const MAX_LINE = 4 * 1024 * 1024;

export class TrueSizeServer {
  private readonly root: string;
  private readonly engine: Engine;
  private readonly cache: SizeCache;
  private readonly ready: Promise<void>;
  private readonly globs: string[];
  /** Build reports by project root, re-read only when a source map changes. */
  private readonly reports = new Map<string, { sig: string; report: BuildReport }>();
  /** Importer index by project root, rebuilt only when a source file changes. */
  private readonly importers = new Map<string, { sig: string; index: Map<string, Importer[]> }>();
  private readonly settings: EngineSettings = { metric: 'gzip', platform: 'auto', showTypeOnly: false, exclude: [] };

  constructor(private readonly opts: ServerOptions) {
    this.root = path.resolve(opts.root);
    const globs = (opts.mapGlobs ?? DEFAULT_MAP_GLOBS).filter(isSafeGlob);
    this.globs = globs.length ? globs : DEFAULT_MAP_GLOBS;
    this.cache = new SizeCache(opts.cacheFile === undefined ? path.join(userDir(), 'sizes.json') : opts.cacheFile);
    this.ready = this.cache.load();
    this.engine = new Engine(this.cache, (file) => {
      const root = innermostRoot(this.reports.keys(), file);
      return root ? this.reports.get(root)!.report : undefined;
    }, () => {});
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
      return { jsonrpc: '2.0', id, error: { code, message: clean(e instanceof Error ? e.message : String(e), 300) } };
    }
  }

  private async dispatch(method: string, params: Json): Promise<Json> {
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        return {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'truesize', title: 'TrueSize', version: VERSION },
          instructions: INSTRUCTIONS,
        };
      }
      case 'ping': return {};
      case 'tools/list': return { tools: TOOLS };
      case 'tools/call': return this.call(params?.name, params?.arguments ?? {});
      default:
        if (typeof method === 'string' && method.startsWith('notifications/')) return {};
        throw new RpcError(-32601, `Method not found: ${clean(method, 80)}`);
    }
  }

  async call(name: string, args: Json): Promise<Json> {
    await this.ready;
    try {
      const text = await this.run(name, args && typeof args === 'object' ? args : {});
      return { content: [{ type: 'text', text }] };
    } catch (e) {
      if (e instanceof RpcError) throw e;
      return { content: [{ type: 'text', text: `TrueSize: ${clean(e instanceof Error ? e.message : String(e), 500)}` }], isError: true };
    }
  }

  private run(name: string, args: Json): Promise<string> {
    const project = optionalText(args.project, 'project', 1024);
    switch (name) {
      case 'check_imports': return this.checkImports(args.code, optionalText(args.file, 'file', 1024), project);
      case 'build_report': return this.buildReport(Number(args.limit) > 0 ? Math.min(100, Math.floor(Number(args.limit))) : 15, project);
      case 'why_package': return this.whyPackage(args.name, project);
      case 'size_snapshot': return this.snapshot(project);
      case 'size_diff': return this.diff(project);
      default: throw new RpcError(-32602, `Unknown tool: ${clean(name, 80)}`);
    }
  }

  // ---------- projects and builds ----------

  /** A path an agent passed, resolved inside the root; anything that leaves it is refused. */
  private inside(p: string, what: string): string {
    const abs = path.resolve(this.root, p);
    if (!isInside(this.root, abs)) throw new Error(`\`${what}\` must be inside the project (${this.root}).`);
    return abs;
  }

  private async projects(): Promise<Project[]> {
    const groups = await groupByProject(this.root, (await findSourceMaps(this.root, this.globs)).slice(0, MAX_MAPS));
    for (const known of this.reports.keys()) if (!groups.has(known)) this.reports.delete(known);
    return [...groups].map(([root, maps]) => ({ root, maps, rel: path.relative(this.root, root).replace(/\\/g, '/') || '.' }));
  }

  /**
   * The project a call is about: the one named, else the one that contains
   * `file`, else the only one. Returns the list when it cannot tell.
   */
  private async select(project: string | undefined, file?: string): Promise<{ one?: Project; all: Project[] }> {
    const all = await this.projects();
    if (project) {
      const abs = this.inside(project, 'project');
      let one = all.find((p) => p.root === abs);
      if (!one) {
        const names = await Promise.all(all.map((p) => projectName(p.root)));
        one = all.find((_, i) => names[i] === project);
      }
      if (!one) throw new Error(all.length ? `No build found for project "${clean(project, 100)}". Projects with a build: ${all.map((p) => clean(p.rel)).join(', ')}.` : this.noBuild());
      return { one, all };
    }
    if (file) {
      const root = innermostRoot(all.map((p) => p.root), file);
      if (root) return { one: all.find((p) => p.root === root), all };
    }
    return { one: all.length === 1 ? all[0] : undefined, all };
  }

  private async reportOf(p: Project): Promise<BuildReport> {
    const sig = p.maps.map((m) => { try { return `${m}:${statSync(m).mtimeMs}`; } catch { return m; } }).join('|');
    const hit = this.reports.get(p.root);
    if (hit?.sig === sig) return hit.report;
    const report = await analyzeBuild(p.root, p.maps, { boundary: this.root });
    this.reports.set(p.root, { sig, report });
    return report;
  }

  private async explorer(p: Project, report: BuildReport): Promise<ExplorerData> {
    const versions = new Map<string, string>();
    await Promise.all([...report.packages.keys()].filter((n) => n !== APP && n !== UNKNOWN).map(async (n) => {
      const info = await this.engine.resolver.resolve(p.root, n);
      if (info) versions.set(n, info.version);
    }));
    return buildExplorer(report, { versionOf: (n) => versions.get(n), name: await projectName(p.root), budget: await readBudget(p.root, this.root) });
  }

  private noBuild(): string {
    const where = [...new Set(this.globs.map((g) => {
      const parts = g.replace(/^(\*\*\/)+/, '').split('/');
      const end = parts.findIndex((x) => /[*?{]/.test(x));
      return `${parts.slice(0, end < 0 ? parts.length : end).join('/')}/`;
    }))].join(', ');
    return `No build with source maps found in ${this.root} (looked for ${where} at any depth).
Build the app with source maps, then call again:
- Vite: build: { sourcemap: true }
- webpack: devtool: 'source-map'
- Next.js: productionBrowserSourceMaps: true
- esbuild / Rollup: sourcemap: true`;
  }

  private which(all: Project[]): string {
    return `This folder has ${all.length} builds. Pass \`project\` to pick one: ${all.map((p) => clean(p.rel)).join(', ')}.`;
  }

  /** The project and its report, or the text that tells the agent what is missing. */
  private async need(project: string | undefined): Promise<{ p: Project; report: BuildReport } | string> {
    const { one, all } = await this.select(project);
    if (!one) return all.length ? this.which(all) : this.noBuild();
    const report = await this.reportOf(one);
    return report.files ? { p: one, report } : this.noBuild();
  }

  // ---------- tools ----------

  private async checkImports(code: unknown, file: string | undefined, project: string | undefined): Promise<string> {
    if (typeof code !== 'string' || !code.trim()) throw new Error('`code` is empty: pass the import statements to measure.');
    if (code.length > MAX_CODE) throw new Error(`\`code\` is too long (${code.length} characters, limit ${MAX_CODE}): pass only the import statements.`);
    const where = file ? this.inside(file, 'file') : undefined;
    const { one, all } = await this.select(project, where);
    const report = one ? await this.reportOf(one) : undefined;
    const target = where ?? path.join(one?.root ?? this.root, '__truesize_check__.ts');
    const items = await this.engine.settle(target, code, { ...this.settings, boundary: this.root });
    if (!items.length) return 'No package imports found in `code` (relative imports and type-only imports cost nothing to check here).';

    const trusted = !!report?.files;
    const lines = items.map((it) => this.describe(it, trusted ? report : undefined));
    let added = 0;
    let addedKnown = true;
    for (const it of items) {
      if (it.state.kind === 'sized' && it.state.added) added += it.state.added.gzip;
      else addedKnown = false;
    }
    const head = items.length > 1 && trusted && addedKnown ? `Together these imports add about +${formatBytes(added)} gzip to the build (modules shared between them may be counted twice).\n\n` : '';
    const foot = trusted
      ? `\n\nBuild${all.length > 1 ? ` (${clean(one!.rel)})` : ''}: ${formatBytes(report!.total.gzip)} gzip, built ${formatAge(Date.now() - report!.builtAt)}.`
      : all.length > 1
        ? `\n\nThe sizes above are each import on its own. ${this.which(all)} Or pass \`file\` so the right build is used.`
        : '\n\nNo build with source maps was found, so "adds to the build" is unknown: the sizes above are each import on its own. Build with source maps for exact numbers.';
    return head + lines.join('\n') + foot;
  }

  private describe(it: Item, report?: BuildReport): string {
    const what = it.ref.usesAll ? '* (whole module)' : [it.ref.usesDefault ? 'default' : '', ...it.ref.names].filter(Boolean).join(', ') || 'side effects only';
    const name = clean(`${it.pkg}${it.info ? `@${it.info.version}` : ''}`, 120);
    const st = it.state;
    if (st.kind === 'missing') return `- ${clean(it.ref.specifier, 120)}: not installed in this project. TrueSize only measures installed packages (nothing is downloaded).`;
    if (st.kind === 'failed') return `- ${name} (${clean(what)}): could not be measured: ${clean(st.message, 300)}`;
    if (st.kind !== 'sized') return `- ${name} (${clean(what)}): still measuring, call again in a moment.`;
    const parts = [`- ${name} (${clean(what)})`];
    if (st.estimate) parts.push(`on its own ${sizes(st.estimate)}`);
    if (st.build) parts.push(`already in the build: ${formatBytes(st.build.gzip)} gzip shipped`);
    else if (report) parts.push(st.stale ? 'in the build, but the build is older than the installed version: rebuild for exact numbers' : 'not in the build yet');
    if (st.added) parts.push(`ADDS ${st.added.approx ? '~' : ''}+${formatBytes(st.added.gzip)} gzip (+${formatBytes(st.added.minified)} min)${st.added.gzip === 0 ? ': everything it needs already ships' : ''}`);
    return parts.join('; ');
  }

  private async buildReport(limit: number, project: string | undefined): Promise<string> {
    const got = await this.need(project);
    if (typeof got === 'string') return got;
    const out = [reportMarkdown(await this.explorer(got.p, got.report), { limit })];
    if (got.report.warnings.length) out.push('', `Warnings: ${got.report.warnings.slice(0, 5).map((w) => clean(w)).join('; ')}`);
    return out.join('\n');
  }

  private async importersOf(root: string): Promise<Map<string, Importer[]>> {
    const files = await findSourceFiles(root);
    const sig = files.map((f) => { try { return `${f}:${statSync(f).mtimeMs}`; } catch { return f; } }).join('|');
    const hit = this.importers.get(root);
    if (hit?.sig === sig) return hit.index;
    const index = await indexImporters(root, files);
    this.importers.set(root, { sig, index });
    return index;
  }

  private async whyPackage(name: unknown, project: string | undefined): Promise<string> {
    if (typeof name !== 'string' || !name.trim()) throw new Error('`name` is empty: pass a package name.');
    name = name.trim();
    if (!isPackageName(name as string)) throw new Error('`name` is not a package name. Examples: "lodash", "@scope/pkg".');
    const pkg = name as string;
    const { one, all } = await this.select(project);
    if (!one && all.length > 1) return this.which(all);
    const base = one?.root ?? this.root;
    const report = one ? await this.reportOf(one) : undefined;
    const out: string[] = [];
    const info = await this.engine.resolver.resolve(base, pkg);
    out.push(`${pkg}${info ? `@${clean(info.version, 40)}` : ' (not installed at the project root)'}`);

    if (one && report?.files) {
      const data = await this.explorer(one, report);
      const p = data.packages.find((x) => x.name === pkg);
      if (p) {
        out.push(`In the build: ${sizes(p.size)}, ${percent(p.size.gzip, report.total.gzip)} of the build.`);
        const chunks = report.chunks.filter((c) => c.modules.some((m) => m.pkg === pkg));
        out.push(`Emitted files: ${chunks.map((c) => `${clean(c.file)}${c.loading ? ` (${c.loading === 'initial' ? 'first load' : 'on demand'})` : ''}`).join(', ')}`);
        if (p.copies) out.push(`Installed ${p.copies.length} times: ${p.copies.map((c) => `${clean(c.version ?? '?', 40)} at ${clean(c.dir)} (${formatBytes(c.size.gzip)} gzip)`).join('; ')}`);
        out.push(p.requiredBy.length ? `Pulled in by (packages in the build that depend on it): ${p.requiredBy.map((r) => clean(r)).join(', ')}` : 'No other package in the build depends on it.');
        const brings = data.packages.filter((x) => x.requiredBy.includes(pkg));
        if (brings.length) out.push(`Brings in: ${brings.map((x) => `${clean(x.name)} (${formatBytes(x.size.gzip)} gzip)`).join(', ')}`);
      } else {
        out.push('Not in the build: nothing of it ships (unused, type-only, tree-shaken away, or the build is out of date).');
      }
    } else {
      out.push('No build with source maps found, so only imports are listed.');
    }
    const imp = (await this.importersOf(base)).get(pkg) ?? [];
    if (imp.length) {
      out.push(`Imported by ${imp.length} file(s) of yours:`);
      for (const i of imp.slice(0, 50)) out.push(`- ${clean(i.rel)}:${i.line + 1}`);
      if (imp.length > 50) out.push(`- and ${imp.length - 50} more`);
    } else {
      out.push('No file of yours imports it directly.');
    }
    return out.join('\n');
  }

  // ---------- snapshot / diff ----------

  private snapshotFile(projectRoot: string): string {
    // In the user's own folder, not the shared temp dir: another account on the machine cannot plant a snapshot.
    const dir = this.opts.stateDir ?? path.join(userDir(), 'snapshots');
    return path.join(dir, `${createHash('sha256').update(projectRoot.toLowerCase()).digest('hex').slice(0, 24)}.json`);
  }

  private async snapshot(project: string | undefined): Promise<string> {
    const got = await this.need(project);
    if (typeof got === 'string') return got;
    const summary = summarize(got.report);
    const snap: Snapshot = { ...summary, root: got.p.root, takenAt: Date.now() };
    const file = this.snapshotFile(got.p.root);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(snap));
    return `Snapshot taken: ${sizes(summary.total)}${summary.firstLoad ? `, first load ${formatBytes(summary.firstLoad.gzip)} gzip` : ''}, ${got.report.packages.size} package(s).
After your change, rebuild the app and call size_diff.`;
  }

  private async diff(project: string | undefined): Promise<string> {
    const got = await this.need(project);
    if (typeof got === 'string') return got;
    const snap = await readSnapshot(this.snapshotFile(got.p.root));
    if (!snap) return 'No snapshot yet: call size_snapshot before the change, then rebuild and call size_diff.';
    const { report } = got;
    if (report.builtAt <= snap.builtAt) {
      return `The build has not changed since the snapshot (built ${formatAge(Date.now() - report.builtAt)}). Rebuild the app, then call size_diff again.`;
    }
    const now = summarize(report);
    const out = diffLines(diffBuilds(snap, now), 'gzip', 15, { before: snap, after: now });
    const budget = await readBudget(got.p.root, this.root);
    const checks = checkBudget(budget, report.total, now.firstLoad);
    if (budget && checks.length) out.push('', ...budgetLines(checks, budget.metric));
    return out.join('\n');
  }
}

class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

/** TrueSize's own folder in the user's home: cache and snapshots. */
const userDir = () => path.join(os.homedir(), '.cache', 'truesize');
const sizes = (s: Sizes3) => `${formatBytes(s.gzip)} gzip / ${formatBytes(s.brotli)} brotli / ${formatBytes(s.minified)} min`;

function optionalText(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw new Error(`\`${name}\` must be a short text.`);
  return value;
}

/** A snapshot from disk, accepted only when it has the shape we wrote. */
async function readSnapshot(file: string): Promise<Snapshot | undefined> {
  try {
    const s = JSON.parse(await fs.readFile(file, 'utf8'));
    const ok = (x: any) => x && typeof x === 'object' && ['minified', 'gzip', 'brotli'].every((k) => typeof x[k] === 'number' && Number.isFinite(x[k]));
    if (!s || typeof s.builtAt !== 'number' || !ok(s.total) || !s.packages || typeof s.packages !== 'object') return undefined;
    if (s.firstLoad !== undefined && !ok(s.firstLoad)) return undefined;
    if (!Object.values(s.packages).every(ok)) return undefined;
    return s as Snapshot;
  } catch {
    return undefined;
  }
}

/** Serve over stdio: one JSON-RPC message per line in and out. Logs go to stderr. */
export function serveStdio(
  server: TrueSizeServer,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  onEnd: () => void = () => process.exit(0),
): void {
  let buf = '';
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    buf += chunk;
    // A line that never ends must not grow without bound.
    if (buf.length > MAX_LINE && !buf.includes('\n')) {
      buf = '';
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Message too long' } })}\n`);
      return;
    }
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: Json;
      try { msg = JSON.parse(line); } catch {
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
        continue;
      }
      void server.handle(msg).then((res) => { if (res) output.write(`${JSON.stringify(res)}\n`); });
    }
  });
  input.on('end', onEnd);
}
