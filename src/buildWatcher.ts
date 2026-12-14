import * as vscode from 'vscode';
import { analyzeBuild, type BuildReport } from './core/buildReport';
import { readBudget, type Budget } from './core/budget';
import { pushSummary, summarize, type BuildSummary } from './core/diff';
import { isSafeGlob, realInside } from './core/paths';
import { DEFAULT_MAP_GLOBS, groupByProject, innermostRoot, projectName } from './core/project';

/** One project with a build: a plain app, or one package of a monorepo. */
export interface ProjectBuild {
  root: string;
  name: string;
  report: BuildReport;
  /** The build before this one, when one was seen. */
  previous?: BuildSummary;
  budget?: Budget;
}

const HISTORY_KEY = 'truesize.buildHistory';
const MAX_MAPS = 5000;

/**
 * Keeps one build report per project, re-analysing (debounced) when source maps
 * in a build output change. A workspace folder can hold several projects
 * (monorepo): each source map belongs to the nearest package.json above it.
 */
export class BuildWatcher implements vscode.Disposable {
  private projects = new Map<string, ProjectBuild>();
  /** Project roots found in each workspace folder, to drop the ones that disappear. */
  private byFolder = new Map<string, string[]>();
  private watchers: vscode.Disposable[] = [];
  private timers = new Map<string, NodeJS.Timeout>();
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  constructor(private readonly log: vscode.OutputChannel, private readonly state: vscode.Memento) {}

  get enabled(): boolean {
    return vscode.workspace.getConfiguration('truesize').get('build.enabled', true);
  }

  /** Globs from settings, minus any that could reach outside the folder. In Restricted Mode VS Code ignores the workspace's own value. */
  private get globs(): string[] {
    const set = vscode.workspace.getConfiguration('truesize').get<string[]>('build.sourceMapGlobs', DEFAULT_MAP_GLOBS);
    const safe = (Array.isArray(set) ? set : []).filter(isSafeGlob);
    return safe.length ? safe : DEFAULT_MAP_GLOBS;
  }

  start(): void {
    this.disposeWatchers();
    if (!this.enabled) { this.projects.clear(); this.byFolder.clear(); this.emitter.fire(); return; }
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      for (const glob of this.globs) {
        const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, glob));
        const kick = () => this.schedule(folder);
        w.onDidChange(kick); w.onDidCreate(kick); w.onDidDelete(kick);
        this.watchers.push(w);
      }
      // The budget lives in package.json: pick up edits without a rebuild.
      const manifests = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/package.json'));
      const refresh = (uri: vscode.Uri) => { if (!uri.path.includes('/node_modules/')) void this.refreshBudgets(); };
      manifests.onDidChange(refresh); manifests.onDidCreate(refresh);
      this.watchers.push(manifests);
      void this.scan(folder);
    }
  }

  async rescanAll(): Promise<void> {
    await Promise.all((vscode.workspace.workspaceFolders ?? []).map((f) => this.scan(f)));
  }

  /** The project a file belongs to: the innermost one that contains it. */
  projectFor(file: string): ProjectBuild | undefined {
    const root = innermostRoot(this.projects.keys(), file);
    return root ? this.projects.get(root) : undefined;
  }

  reportFor(file: string): BuildReport | undefined {
    return this.projectFor(file)?.report;
  }

  project(root: string): ProjectBuild | undefined {
    return this.projects.get(root);
  }

  allProjects(): ProjectBuild[] {
    return [...this.projects.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async refreshBudgets(): Promise<void> {
    let changed = false;
    await Promise.all([...this.projects.values()].map(async (p) => {
      const budget = await readBudget(p.root, p.report.boundary);
      if (JSON.stringify(budget) !== JSON.stringify(p.budget)) { p.budget = budget; changed = true; }
    }));
    if (changed) this.emitter.fire();
  }

  private schedule(folder: vscode.WorkspaceFolder): void {
    const key = folder.uri.toString();
    clearTimeout(this.timers.get(key));
    // Bundlers write many files in a burst; wait for the build to settle.
    this.timers.set(key, setTimeout(() => void this.scan(folder), 1500));
  }

  private history(): Record<string, BuildSummary[]> {
    return this.state.get<Record<string, BuildSummary[]>>(HISTORY_KEY, {});
  }

  private async scan(folder: vscode.WorkspaceFolder): Promise<void> {
    const key = folder.uri.toString();
    const boundary = folder.uri.fsPath;
    const uris = (await Promise.all(this.globs.map((g) =>
      vscode.workspace.findFiles(new vscode.RelativePattern(folder, g), '**/node_modules/**', MAX_MAPS),
    ))).flat();
    // The search may follow links: keep only what really lies inside the folder.
    const listed = [...new Set(uris.map((u) => u.fsPath))].slice(0, MAX_MAPS);
    const files = (await Promise.all(listed.map(async (f) => ((await realInside(boundary, f)) ? f : undefined)))).filter((f): f is string => !!f);
    const groups = await groupByProject(boundary, files);

    const history = { ...this.history() };
    let historyChanged = false;
    const found: string[] = [];
    await Promise.all([...groups].map(async ([root, maps]) => {
      const t0 = Date.now();
      const [report, name, budget] = await Promise.all([analyzeBuild(root, maps, { boundary }), projectName(root), readBudget(root, boundary)]);
      if (!report.files) return;
      const before = history[root] ?? [];
      const after = pushSummary(before, summarize(report));
      if (after !== before) { history[root] = after; historyChanged = true; }
      // "Previous" is the newest build that is older than this one.
      const previous = [...after].reverse().find((s) => s.builtAt < report.builtAt);
      this.projects.set(root, { root, name, report, previous, budget });
      found.push(root);
      this.log.appendLine(`[build] ${name}: ${report.files} file(s), ${report.packages.size} package(s) in ${Date.now() - t0} ms`);
      for (const w of report.warnings) this.log.appendLine(`[build] warning: ${w}`);
    }));
    for (const gone of (this.byFolder.get(key) ?? []).filter((r) => !found.includes(r))) this.projects.delete(gone);
    this.byFolder.set(key, found);
    if (historyChanged) void this.state.update(HISTORY_KEY, history);
    this.emitter.fire();
  }

  private disposeWatchers(): void {
    this.watchers.forEach((w) => w.dispose());
    this.watchers = [];
  }

  dispose(): void {
    this.disposeWatchers();
    this.timers.forEach((t) => clearTimeout(t));
    this.emitter.dispose();
  }
}
