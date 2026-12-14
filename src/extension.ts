import * as vscode from 'vscode';
import { SizeCache } from './core/cache';
import { checkBudget, parseSize, sizeText, writeBudget } from './core/budget';
import { firstLoadOf } from './core/buildReport';
import { Engine, shownSize, type EngineSettings, type Item, type Metric } from './core/engine';
import { formatBytes } from './core/format';
import { hoverMarkdown, inlineLabel, levelFor as levelOf, METRIC_LABEL, statusText, statusTooltip, summarizeFile, weightOf, type Level } from './core/labels';
import { alignColumns, visualWidth } from './core/layout';
import { BuildWatcher } from './buildWatcher';
import { registerMcp } from './mcpSetup';
import { ExplorerPanel } from './explorerPanel';
import { SidebarView } from './sidebarView';

const LANGUAGES = ['javascript', 'javascriptreact', 'typescript', 'typescriptreact', 'vue', 'svelte', 'astro'];

interface Settings extends EngineSettings {
  enabled: boolean;
  warnBytes: number;
  errorBytes: number;
  problems: boolean;
}

function readSettings(): Settings {
  const c = vscode.workspace.getConfiguration('truesize');
  return {
    enabled: c.get('enabled', true),
    metric: c.get<Metric>('metric', 'gzip'),
    platform: c.get('platform', 'auto'),
    showTypeOnly: c.get('showTypeOnly', true),
    exclude: c.get<string[]>('exclude', []),
    warnBytes: c.get('warnKB', 25) * 1000,
    errorBytes: c.get('errorKB', 75) * 1000,
    problems: c.get('problems', false),
  };
}

/** Flushes pending cache writes when the extension stops. */
let shutdown: (() => Promise<void>) | undefined;

const MAX_DOC_CHARS = 2_000_000;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('TrueSize');
  const cache = new SizeCache(vscode.Uri.joinPath(context.globalStorageUri, 'sizes.json').fsPath);
  await cache.load();
  shutdown = () => cache.flush();

  const build = new BuildWatcher(log, context.workspaceState);
  let settings = readSettings();
  const itemsByDoc = new Map<string, Item[]>();

  const decoration = (color: string, extra: vscode.ThemableDecorationAttachmentRenderOptions = {}) =>
    vscode.window.createTextEditorDecorationType({
      after: { color: new vscode.ThemeColor(color), ...extra },
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
  // Weight scale: tiny imports fade into the background, heavy ones stand out.
  const decorations: Record<Level, vscode.TextEditorDecorationType> = {
    light: decoration('editorCodeLens.foreground', { textDecoration: 'none; opacity: 0.55' }),
    normal: decoration('editorCodeLens.foreground'),
    warn: decoration('editorWarning.foreground'),
    error: decoration('editorError.foreground', { fontWeight: '600' }),
  };
  const diagnostics = vscode.languages.createDiagnosticCollection('truesize');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  status.command = 'truesize.showBuild';

  // ---------- analysis scheduling ----------

  const timers = new Map<string, NodeJS.Timeout>();
  const generation = new Map<string, number>();

  const refresh = async (doc: vscode.TextDocument) => {
    if (!LANGUAGES.includes(doc.languageId) || doc.uri.scheme !== 'file') return;
    const key = doc.uri.toString();
    const gen = (generation.get(key) ?? 0) + 1;
    generation.set(key, gen);
    const text = doc.getText();
    const boundary = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
    // A file this long is generated output, not something a person reads imports in.
    const items = settings.enabled && text.length <= MAX_DOC_CHARS ? await engine.analyze(doc.uri.fsPath, text, { ...settings, boundary }) : [];
    if (generation.get(key) !== gen) return; // a newer edit superseded this run
    itemsByDoc.set(key, items);
    render(doc);
  };
  const scheduleRefresh = (doc: vscode.TextDocument, delay: number) => {
    const key = doc.uri.toString();
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => void refresh(doc), delay));
  };
  const refreshVisible = () => {
    for (const e of vscode.window.visibleTextEditors) scheduleRefresh(e.document, 0);
  };

  // Many measurements finish close together: coalesce the redraws.
  let measuredTimer: NodeJS.Timeout | undefined;
  const engine = new Engine(cache, (file) => build.reportFor(file), () => {
    clearTimeout(measuredTimer);
    measuredTimer = setTimeout(refreshVisible, 60);
  });

  // ---------- rendering ----------

  const levelFor = (bytes: number): Level => levelOf(bytes, settings);
  const isOverBudget = (l: Level) => l === 'warn' || l === 'error';

  function render(doc: vscode.TextDocument): void {
    const items = itemsByDoc.get(doc.uri.toString()) ?? [];
    const byLine = new Map<number, Item[]>();
    for (const it of items) {
      const line = doc.positionAt(it.ref.end).line;
      (byLine.get(line) ?? byLine.set(line, []).get(line)!).push(it);
    }
    const ranges: Record<Level, vscode.DecorationOptions[]> = { light: [], normal: [], warn: [], error: [] };
    const problems: vscode.Diagnostic[] = [];
    const editors = vscode.window.visibleTextEditors.filter((e) => e.document === doc);
    const tabSize = Number(editors[0]?.options.tabSize) || 4;
    const rows: Array<{ line: number; text: string; level: Level; width: number }> = [];
    for (const [line, lineItems] of byLine) {
      const texts = lineItems.map((it) => inlineLabel(it, settings.metric)).filter(Boolean) as string[];
      if (!texts.length) continue;
      const worst = Math.max(...lineItems.map((it) => weightOf(it, settings.metric)));
      rows.push({ line, text: texts.join('  ·  '), level: levelFor(worst), width: visualWidth(doc.lineAt(line).text, tabSize) });
    }
    // Line the labels up in a column, like a table: easier to scan and compare.
    const pads = alignColumns(rows);
    for (const { line, text, level } of rows) {
      const end = doc.lineAt(line).range.end;
      ranges[level].push({ range: new vscode.Range(end, end), renderOptions: { after: { contentText: '\u00a0'.repeat(pads.get(line) ?? 2) + text } } });
    }
    for (const [, lineItems] of byLine) {
      const level = levelFor(Math.max(...lineItems.map((i) => shownSize(i.state, settings.metric)?.bytes ?? 0)));

      if (settings.problems && isOverBudget(level)) {
        for (const it of lineItems) {
          const s = shownSize(it.state, settings.metric);
          if (!s || !isOverBudget(levelFor(s.bytes))) continue;
          const range = new vscode.Range(doc.positionAt(it.ref.start), doc.positionAt(it.ref.end));
          const d = new vscode.Diagnostic(range,
            `${it.pkg} costs ${formatBytes(s.bytes)} ${METRIC_LABEL[settings.metric]}${s.exact ? ' in your build' : ' (estimate)'}`,
            levelFor(s.bytes) === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
          d.source = 'TrueSize';
          problems.push(d);
        }
      }
    }
    for (const editor of editors) {
      for (const level of Object.keys(ranges) as Level[]) editor.setDecorations(decorations[level], ranges[level]);
    }
    diagnostics.set(doc.uri, problems);
    if (vscode.window.activeTextEditor?.document === doc) renderStatus(doc, items);
  }

  function renderStatus(doc: vscode.TextDocument, items: Item[]): void {
    const project = build.projectFor(doc.uri.fsPath);
    const summary = settings.enabled ? summarizeFile(items, settings.metric, !!project) : undefined;
    if (!summary) { status.hide(); return; }
    const report = project?.report;
    const budget = report ? checkBudget(project.budget, report.total, firstLoadOf(report)) : [];
    const over = budget.some((b) => b.over > 0);
    status.text = statusText(summary);
    // A heavy file or a build over its budget turns the item into a warning: noticed without being noisy.
    status.backgroundColor = over || levelFor(summary.added ?? summary.total) === 'error' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    const tip = new vscode.MarkdownString(statusTooltip(summary, settings.metric,
      report && { total: report.total, files: report.files, builtAt: report.builtAt, name: build.allProjects().length > 1 ? project.name : undefined },
      Date.now(), budget), true);
    tip.supportHtml = true;
    status.tooltip = tip;
    status.show();
  }

  // ---------- hover ----------

  const hover = vscode.languages.registerHoverProvider(LANGUAGES.map((language) => ({ language, scheme: 'file' })), {
    provideHover(doc, pos) {
      const item = itemAt(doc, doc.offsetAt(pos));
      if (!item) return undefined;
      return new vscode.Hover(hoverText(item), new vscode.Range(doc.positionAt(item.ref.start), doc.positionAt(item.ref.end)));
    },
  });

  function itemAt(doc: vscode.TextDocument, offset: number): Item | undefined {
    return (itemsByDoc.get(doc.uri.toString()) ?? []).find((i) => offset >= i.ref.start && offset <= i.ref.end);
  }

  function hoverText(item: Item): vscode.MarkdownString {
    const md = new vscode.MarkdownString(hoverMarkdown(item, settings.metric, Date.now()), true);
    md.supportHtml = true;
    return md;
  }

  /** The project a command acts on: the active editor's, else the only one, else ask. */
  async function pickProject(title: string) {
    const all = build.allProjects();
    const active = vscode.window.activeTextEditor?.document.uri;
    const current = active?.scheme === 'file' ? build.projectFor(active.fsPath) : undefined;
    if (current || all.length <= 1) return current ?? all[0];
    const pick = await vscode.window.showQuickPick(all.map((p) => ({ label: p.name, description: vscode.workspace.asRelativePath(p.root), project: p })), { title });
    return pick?.project;
  }

  // ---------- commands ----------

  const commands = [
    vscode.commands.registerCommand('truesize.toggle', async () => {
      const c = vscode.workspace.getConfiguration('truesize');
      await c.update('enabled', !c.get('enabled', true), vscode.ConfigurationTarget.Global);
    }),
    vscode.commands.registerCommand('truesize.rescanBuild', async () => {
      await build.rescanAll();
      const r = build.allProjects();
      vscode.window.setStatusBarMessage(r.length ? `TrueSize: read ${r.reduce((a, x) => a + x.report.files, 0)} build file(s)` : 'TrueSize: no build output with source maps found', 4000);
    }),
    vscode.commands.registerCommand('truesize.clearCache', () => {
      engine.clearCaches();
      refreshVisible();
    }),
    vscode.commands.registerCommand('truesize.showBuild', (root?: unknown) => ExplorerPanel.show(context.extensionUri, build, engine.resolver, root)),
    vscode.commands.registerCommand('truesize.copyReport', async () => {
      const text = await ExplorerPanel.report(build, engine.resolver);
      if (!text) { vscode.window.setStatusBarMessage('TrueSize: no build with source maps to report on', 4000); return; }
      await vscode.env.clipboard.writeText(text);
      vscode.window.setStatusBarMessage('TrueSize: build report copied as Markdown', 4000);
    }),
    vscode.commands.registerCommand('truesize.setBudget', async () => {
      const project = await pickProject('Set a size budget for');
      if (!project) { vscode.window.setStatusBarMessage('TrueSize: build the app with source maps first', 4000); return; }
      const first = firstLoadOf(project.report);
      const metric = project.budget?.metric ?? 'gzip';
      const what = first ? 'firstLoad' : 'total';
      const now = Math.round((first ?? project.report.total)[metric]);
      const current = project.budget?.[what];
      const input = await vscode.window.showInputBox({
        title: `${first ? 'First load' : 'Total'} budget for ${project.name} (${METRIC_LABEL[metric]})`,
        prompt: `Now: ${formatBytes(now)}. Saved in package.json under "truesize". Leave empty to remove the budget.`,
        value: current ? sizeText(current) : '',
        placeHolder: sizeText(Math.ceil((now * 1.1) / 1000) * 1000),
        validateInput: (v) => (!v.trim() || parseSize(v) ? undefined : 'Use a size like 150 kB or 1.2 MB'),
      });
      if (input === undefined) return;
      const manifest = vscode.Uri.joinPath(vscode.Uri.file(project.root), 'package.json').toString();
      if (vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.toString() === manifest)) {
        void vscode.window.showWarningMessage('TrueSize: package.json has unsaved changes. Save it, then set the budget again.');
        return;
      }
      try {
        // Keep the other limit if package.json has one; change only the one asked about.
        await writeBudget(project.root, { total: project.budget?.total, firstLoad: project.budget?.firstLoad, [what]: parseSize(input) }, project.report.boundary);
        await build.refreshBudgets();
      } catch (e) {
        void vscode.window.showErrorMessage(`TrueSize could not update package.json: ${e instanceof Error ? e.message : e}`);
      }
    }),
  ];

  // ---------- side bar ----------

  const sidebar = new SidebarView(build, () => settings.metric);
  const sidebarTree = vscode.window.createTreeView('truesize.build', { treeDataProvider: sidebar });

  // ---------- events ----------

  const lockfiles = vscode.workspace.createFileSystemWatcher('**/{package-lock.json,yarn.lock,pnpm-lock.yaml,bun.lock,bun.lockb}');
  const onInstall = () => { engine.resolver.clear(); refreshVisible(); };
  lockfiles.onDidChange(onInstall); lockfiles.onDidCreate(onInstall);

  context.subscriptions.push(
    log, build, diagnostics, status, hover, lockfiles, sidebar, sidebarTree, ...commands, ...Object.values(decorations), ...registerMcp(context, log),
    build.onDidChange(refreshVisible),
    vscode.window.onDidChangeVisibleTextEditors(refreshVisible),
    vscode.window.onDidChangeActiveTextEditor((e) => { if (e) render(e.document); else status.hide(); }),
    vscode.workspace.onDidChangeTextDocument((e) => { if (e.contentChanges.length) scheduleRefresh(e.document, 400); }),
    vscode.workspace.onDidCloseTextDocument((d) => {
      const key = d.uri.toString();
      clearTimeout(timers.get(key));
      timers.delete(key);
      generation.delete(key);
      itemsByDoc.delete(key);
      diagnostics.delete(d.uri);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('truesize')) return;
      settings = readSettings();
      if (e.affectsConfiguration('truesize.build')) build.start();
      sidebar.refresh();
      refreshVisible();
    }),
    { dispose: () => { clearTimeout(measuredTimer); timers.forEach(clearTimeout); timers.clear(); } },
  );

  build.start();
  refreshVisible();
}

/** VS Code waits for this promise, so the last measurements reach the disk. */
export function deactivate(): Promise<void> | undefined {
  return shutdown?.();
}
