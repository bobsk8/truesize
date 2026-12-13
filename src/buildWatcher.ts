import * as vscode from 'vscode';
import { analyzeBuild, type BuildReport } from './core/buildReport';

/**
 * Keeps one build report per workspace folder, re-analysing (debounced) when
 * source maps in the build output change.
 */
export class BuildWatcher implements vscode.Disposable {
  private reports = new Map<string, BuildReport>();
  private watchers: vscode.Disposable[] = [];
  private timers = new Map<string, NodeJS.Timeout>();
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  constructor(private readonly log: vscode.OutputChannel) {}

  get enabled(): boolean {
    return vscode.workspace.getConfiguration('truesize').get('build.enabled', true);
  }

  private get globs(): string[] {
    return vscode.workspace.getConfiguration('truesize').get<string[]>('build.sourceMapGlobs', []);
  }

  start(): void {
    this.disposeWatchers();
    if (!this.enabled) { this.reports.clear(); this.emitter.fire(); return; }
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      for (const glob of this.globs) {
        const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, glob));
        const kick = () => this.schedule(folder);
        w.onDidChange(kick); w.onDidCreate(kick); w.onDidDelete(kick);
        this.watchers.push(w);
      }
      void this.scan(folder);
    }
  }

  async rescanAll(): Promise<void> {
    await Promise.all((vscode.workspace.workspaceFolders ?? []).map((f) => this.scan(f)));
  }

  /** The report covering `file`, from the innermost workspace folder. */
  reportFor(file: string): BuildReport | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
    return folder ? this.reports.get(folder.uri.toString()) : undefined;
  }

  allReports(): BuildReport[] {
    return [...this.reports.values()];
  }

  private schedule(folder: vscode.WorkspaceFolder): void {
    const key = folder.uri.toString();
    clearTimeout(this.timers.get(key));
    // Bundlers write many files in a burst; wait for the build to settle.
    this.timers.set(key, setTimeout(() => void this.scan(folder), 1500));
  }

  private async scan(folder: vscode.WorkspaceFolder): Promise<void> {
    const key = folder.uri.toString();
    const uris = (await Promise.all(this.globs.map((g) =>
      vscode.workspace.findFiles(new vscode.RelativePattern(folder, g), '**/node_modules/**', 5000),
    ))).flat();
    if (!uris.length) {
      if (this.reports.delete(key)) this.emitter.fire();
      return;
    }
    const t0 = Date.now();
    const files = [...new Set(uris.map((u) => u.fsPath))];
    const report = await analyzeBuild(folder.uri.fsPath, files);
    this.reports.set(key, report);
    this.log.appendLine(`[build] ${folder.name}: ${report.files} file(s), ${report.packages.size} package(s) in ${Date.now() - t0} ms`);
    for (const w of report.warnings) this.log.appendLine(`[build] warning: ${w}`);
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
