import * as vscode from 'vscode';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { APP, UNKNOWN, type BuildReport } from './core/buildReport';
import { buildExplorer } from './core/explorer';
import type { PackageResolver } from './core/resolve';
import { scanImports } from './core/scanImports';
import { parseBareSpecifier } from './core/specifier';
import type { BuildWatcher } from './buildWatcher';

const SOURCE_GLOB = '**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts,vue,svelte,astro}';
const SOURCE_EXCLUDE = '{**/node_modules/**,**/dist/**,**/build/**,**/out/**,**/.next/**,**/.output/**,**/.svelte-kit/**,**/coverage/**}';

interface Importer { rel: string; file: string; line: number }

/**
 * The Build Explorer: a webview with a zoomable treemap of the real build.
 * One panel at a time; it follows rebuilds live.
 */
export class ExplorerPanel implements vscode.Disposable {
  private static current: ExplorerPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private report: BuildReport | undefined;
  /** Who imports which package, per workspace root. Rebuilt lazily after edits. */
  private importIndex: Promise<Map<string, Importer[]>> | undefined;

  static show(extensionUri: vscode.Uri, build: BuildWatcher, resolver: PackageResolver): void {
    if (ExplorerPanel.current) {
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
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    private readonly build: BuildWatcher,
    private readonly resolver: PackageResolver,
  ) {
    panel.webview.html = html(panel.webview, extensionUri);
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage((m) => void this.onMessage(m)),
      build.onDidChange(() => void this.update()),
      vscode.workspace.onDidSaveTextDocument(() => { this.importIndex = undefined; }),
      vscode.workspace.onDidCreateFiles(() => { this.importIndex = undefined; }),
      vscode.workspace.onDidDeleteFiles(() => { this.importIndex = undefined; }),
    );
  }

  /** The report for the active editor's folder, else the first one. */
  private pickReport(): BuildReport | undefined {
    const active = vscode.window.activeTextEditor?.document.uri;
    return (active?.scheme === 'file' ? this.build.reportFor(active.fsPath) : undefined) ?? this.report ?? this.build.allReports()[0];
  }

  private async update(): Promise<void> {
    const prev = this.report;
    this.report = this.pickReport();
    if (prev && this.report && prev.root !== this.report.root) this.importIndex = undefined;
    const report = this.report;
    if (!report || !report.files) { void this.panel.webview.postMessage({ type: 'empty' }); return; }
    // Versions of the main installed copy of every package, resolved from the project root.
    const versions = new Map<string, string>();
    await Promise.all([...report.packages.keys()].filter((p) => p !== APP && p !== UNKNOWN).map(async (p) => {
      const info = await this.resolver.resolve(report.root, p);
      if (info) versions.set(p, info.version);
    }));
    const data = buildExplorer(report, (p) => versions.get(p));
    void this.panel.webview.postMessage({ type: 'data', data });
  }

  private async onMessage(m: any): Promise<void> {
    switch (m?.type) {
      case 'ready': await this.update(); break;
      case 'rescan': await this.build.rescanAll(); await this.update(); break;
      case 'open': {
        if (typeof m.file !== 'string') return;
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(m.file));
        const line = typeof m.line === 'number' ? m.line : 0;
        const pos = new vscode.Position(line, 0);
        await vscode.window.showTextDocument(doc, {
          viewColumn: vscode.ViewColumn.Beside,
          preview: true,
          selection: new vscode.Range(pos, pos),
        });
        break;
      }
      case 'importers': {
        if (typeof m.pkg !== 'string') return;
        const index = await this.importers();
        void this.panel.webview.postMessage({ type: 'importers', pkg: m.pkg, list: index.get(m.pkg) ?? [] });
        break;
      }
    }
  }

  /** Index of every bare import in the project's source, by package. */
  private importers(): Promise<Map<string, Importer[]>> {
    if (this.importIndex) return this.importIndex;
    const root = this.report?.root;
    this.importIndex = (async () => {
      const index = new Map<string, Importer[]>();
      if (!root) return index;
      const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, SOURCE_GLOB), SOURCE_EXCLUDE, 4000);
      await Promise.all(uris.map(async (uri) => {
        let text: string;
        try { text = await fs.readFile(uri.fsPath, 'utf8'); } catch { return; }
        if (text.length > 2_000_000) return;
        const lineStarts = [0];
        for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
        const lineOf = (offset: number) => {
          let lo = 0;
          let hi = lineStarts.length - 1;
          while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1; }
          return lo;
        };
        const seen = new Set<string>();
        for (const ref of scanImports(text)) {
          if (ref.typeOnly) continue;
          const bare = parseBareSpecifier(ref.specifier);
          if (!bare || seen.has(bare.pkg)) continue;
          seen.add(bare.pkg); // one entry per file is enough to find it
          const list = index.get(bare.pkg) ?? index.set(bare.pkg, []).get(bare.pkg)!;
          list.push({ rel: path.relative(root, uri.fsPath).replace(/\\/g, '/'), file: uri.fsPath, line: lineOf(ref.start) });
        }
      }));
      for (const list of index.values()) list.sort((a, b) => a.rel.localeCompare(b.rel));
      return index;
    })();
    return this.importIndex;
  }

  dispose(): void {
    ExplorerPanel.current = undefined;
    this.disposables.forEach((d) => d.dispose());
    this.panel.dispose();
  }
}

function html(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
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
