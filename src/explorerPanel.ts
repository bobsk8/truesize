import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { APP, UNKNOWN } from './core/buildReport';
import { buildExplorer, type ExplorerData } from './core/explorer';
import { parseMessage } from './core/messages';
import * as path from 'node:path';
import { realInside } from './core/paths';
import type { PackageResolver } from './core/resolve';
import { findSourceFiles, indexImporters, type Importer } from './core/project';
import { reportMarkdown } from './core/reportText';
import type { BuildWatcher, ProjectBuild } from './buildWatcher';

/**
 * The Build Explorer: a webview with the real build as a map, rings or a list.
 * One panel at a time; it follows rebuilds live.
 */
export class ExplorerPanel implements vscode.Disposable {
  private static current: ExplorerPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  /** Root of the project on screen. */
  private root: string | undefined;
  /** Who imports which package in the project on screen. Rebuilt lazily after edits. */
  private importIndex: Promise<Map<string, Importer[]>> | undefined;

  /** Opens the explorer, or brings it forward. `root` picks the project, when it is one we know. */
  static show(extensionUri: vscode.Uri, build: BuildWatcher, resolver: PackageResolver, root?: unknown): void {
    const known = typeof root === 'string' && build.project(root) ? root : undefined;
    if (ExplorerPanel.current) {
      if (known) ExplorerPanel.current.choose(known);
      ExplorerPanel.current.panel.reveal();
      void ExplorerPanel.current.update();
      return;
    }
    const panel = vscode.window.createWebviewPanel('truesize.explorer', 'Build Explorer', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'out', 'webview')],
    });
    panel.iconPath = vscode.Uri.joinPath(extensionUri, 'resources', 'icon.png');
    ExplorerPanel.current = new ExplorerPanel(panel, extensionUri, build, resolver);
    if (known) ExplorerPanel.current.choose(known);
  }

  private choose(root: string): void {
    if (root !== this.root) { this.root = root; this.importIndex = undefined; }
  }

  /** Markdown report of the project on screen, else of the active editor's project. */
  static async report(build: BuildWatcher, resolver: PackageResolver): Promise<string | undefined> {
    const active = vscode.window.activeTextEditor?.document.uri;
    const project = (ExplorerPanel.current?.root ? build.project(ExplorerPanel.current.root) : undefined)
      ?? (active?.scheme === 'file' ? build.projectFor(active.fsPath) : undefined)
      ?? build.allProjects()[0];
    return project ? reportMarkdown(await explorerData(project, resolver)) : undefined;
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    private readonly build: BuildWatcher,
    private readonly resolver: PackageResolver,
  ) {
    panel.webview.html = html(panel.webview, extensionUri);
    const stale = () => { this.importIndex = undefined; };
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage((m) => void this.onMessage(m)),
      build.onDidChange(() => void this.update()),
      vscode.workspace.onDidSaveTextDocument(stale),
      vscode.workspace.onDidCreateFiles(stale),
      vscode.workspace.onDidDeleteFiles(stale),
    );
  }

  /** The project to show: the one picked, else the active editor's, else the first. */
  private pick(): ProjectBuild | undefined {
    const kept = this.root ? this.build.project(this.root) : undefined;
    if (kept) return kept;
    const active = vscode.window.activeTextEditor?.document.uri;
    return (active?.scheme === 'file' ? this.build.projectFor(active.fsPath) : undefined) ?? this.build.allProjects()[0];
  }

  private async update(): Promise<void> {
    const project = this.pick();
    if (project?.root !== this.root) this.importIndex = undefined;
    this.root = project?.root;
    if (!project) { void this.panel.webview.postMessage({ type: 'empty' }); return; }
    const data = await explorerData(project, this.resolver);
    const all = this.build.allProjects();
    // The project picker only exists when there is something to pick.
    const projects = all.length > 1 ? all.map((p) => ({ root: p.root, name: p.name })) : undefined;
    void this.panel.webview.postMessage({ type: 'data', data, projects });
  }

  private async onMessage(raw: unknown): Promise<void> {
    const m = parseMessage(raw);
    if (!m) return;
    switch (m.type) {
      case 'ready': await this.update(); break;
      case 'rescan': await this.build.rescanAll(); await this.update(); break;
      case 'copy': await vscode.commands.executeCommand('truesize.copyReport'); break;
      case 'budget': await vscode.commands.executeCommand('truesize.setBudget'); break;
      case 'project':
        // Only a project we know about can be picked.
        if (this.build.project(m.root)) { this.root = m.root; this.importIndex = undefined; await this.update(); }
        break;
      case 'open': {
        const project = this.root ? this.build.project(this.root) : undefined;
        // Paths shown in the explorer come from source maps: open only what lies inside the workspace folder.
        if (!project || !path.isAbsolute(m.file) || !(await realInside(project.report.boundary, m.file))) return;
        try {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(m.file));
          const pos = new vscode.Position(Math.min(m.line, Math.max(0, doc.lineCount - 1)), 0);
          await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true, selection: new vscode.Range(pos, pos) });
        } catch {
          vscode.window.setStatusBarMessage('TrueSize: that file is no longer on disk', 4000);
        }
        break;
      }
      case 'importers': {
        const index = await this.importers();
        void this.panel.webview.postMessage({ type: 'importers', pkg: m.pkg, list: index.get(m.pkg) ?? [] });
        break;
      }
    }
  }

  /** Index of every bare import in the project's source, by package. */
  private importers(): Promise<Map<string, Importer[]>> {
    if (this.importIndex) return this.importIndex;
    const root = this.root;
    this.importIndex = (async () => (root ? indexImporters(root, await findSourceFiles(root)) : new Map<string, Importer[]>()))();
    return this.importIndex;
  }

  dispose(): void {
    ExplorerPanel.current = undefined;
    this.disposables.forEach((d) => d.dispose());
    this.panel.dispose();
  }
}

/** Explorer data for a project, with the installed version of every package. */
export async function explorerData(project: ProjectBuild, resolver: PackageResolver): Promise<ExplorerData> {
  const { report } = project;
  const versions = new Map<string, string>();
  await Promise.all([...report.packages.keys()].filter((p) => p !== APP && p !== UNKNOWN).map(async (p) => {
    const info = await resolver.resolve(report.root, p);
    if (info) versions.set(p, info.version);
  }));
  return buildExplorer(report, { versionOf: (p) => versions.get(p), name: project.name, previous: project.previous, budget: project.budget });
}

/** The webview page: no inline code or styles, scripts only with this page's nonce. */
export function html(webview: Pick<vscode.Webview, 'cspSource' | 'asWebviewUri'>, extensionUri: vscode.Uri): string {
  const nonce = randomBytes(18).toString('base64');
  const asset = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'out', 'webview', f));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${asset('main.css')}">
<title>Build Explorer</title>
</head>
<body>
<script nonce="${nonce}" src="${asset('main.js')}"></script>
</body>
</html>`;
}
