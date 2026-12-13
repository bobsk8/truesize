import * as path from 'node:path';
import * as vscode from 'vscode';
import { ALTERNATIVES } from './core/alternatives';
import { APP, UNKNOWN } from './core/buildReport';
import { SizeCache } from './core/cache';
import { Engine, shownSize, type EngineSettings, type Item, type Metric } from './core/engine';
import { formatAge, formatBytes } from './core/format';
import { BuildWatcher } from './buildWatcher';

const LANGUAGES = ['javascript', 'javascriptreact', 'typescript', 'typescriptreact', 'vue', 'svelte', 'astro'];
const METRIC_LABEL: Record<Metric, string> = { gzip: 'gzip', brotli: 'brotli', minified: 'min' };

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

type Level = 'normal' | 'warn' | 'error';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('TrueSize');
  const cache = new SizeCache(vscode.Uri.joinPath(context.globalStorageUri, 'sizes.json').fsPath);
  await cache.load();

  const build = new BuildWatcher(log);
  let settings = readSettings();
  const itemsByDoc = new Map<string, Item[]>();

  const decoration = (color: string) => vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor(color), margin: '0 0 0 2ch' },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  const decorations: Record<Level, vscode.TextEditorDecorationType> = {
    normal: decoration('editorCodeLens.foreground'),
    warn: decoration('editorWarning.foreground'),
    error: decoration('editorError.foreground'),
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
    const items = settings.enabled ? await engine.analyze(doc.uri.fsPath, doc.getText(), settings) : [];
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

  const levelFor = (bytes: number): Level =>
    bytes >= settings.errorBytes && settings.errorBytes > 0 ? 'error'
      : bytes >= settings.warnBytes && settings.warnBytes > 0 ? 'warn' : 'normal';

  const label = (item: Item): string | undefined => {
    if (item.state.kind === 'type-only') return '0 B · type';
    if (item.state.kind === 'missing') return 'not installed';
    const size = shownSize(item.state, settings.metric);
    if (!size) return undefined;
    return `${size.exact ? '✓ ' : ''}${formatBytes(size.bytes)}`;
  };

  function render(doc: vscode.TextDocument): void {
    const items = itemsByDoc.get(doc.uri.toString()) ?? [];
    const byLine = new Map<number, Item[]>();
    for (const it of items) {
      const line = doc.positionAt(it.ref.end).line;
      (byLine.get(line) ?? byLine.set(line, []).get(line)!).push(it);
    }
    const ranges: Record<Level, vscode.DecorationOptions[]> = { normal: [], warn: [], error: [] };
    const problems: vscode.Diagnostic[] = [];
    for (const [line, lineItems] of byLine) {
      const texts = lineItems.map(label).filter(Boolean) as string[];
      if (!texts.length) continue;
      const worst = Math.max(...lineItems.map((i) => shownSize(i.state, settings.metric)?.bytes ?? 0));
      const level = levelFor(worst);
      const end = doc.lineAt(line).range.end;
      ranges[level].push({ range: new vscode.Range(end, end), renderOptions: { after: { contentText: texts.join('  ·  ') } } });

      if (settings.problems && level !== 'normal') {
        for (const it of lineItems) {
          const s = shownSize(it.state, settings.metric);
          if (!s || levelFor(s.bytes) === 'normal') continue;
          const range = new vscode.Range(doc.positionAt(it.ref.start), doc.positionAt(it.ref.end));
          const d = new vscode.Diagnostic(range,
            `${it.pkg} costs ${formatBytes(s.bytes)} ${METRIC_LABEL[settings.metric]}${s.exact ? ' in your build' : ' (estimate)'}`,
            levelFor(s.bytes) === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
          d.source = 'TrueSize';
          problems.push(d);
        }
      }
    }
    for (const editor of vscode.window.visibleTextEditors.filter((e) => e.document === doc)) {
      for (const level of Object.keys(ranges) as Level[]) editor.setDecorations(decorations[level], ranges[level]);
    }
    diagnostics.set(doc.uri, problems);
    if (vscode.window.activeTextEditor?.document === doc) renderStatus(doc, items);
  }

  function renderStatus(doc: vscode.TextDocument, items: Item[]): void {
    // Each package counted once, at its biggest usage in this file.
    const perPkg = new Map<string, { bytes: number; exact: boolean }>();
    for (const it of items) {
      const s = shownSize(it.state, settings.metric);
      if (!s || it.state.kind === 'type-only') continue;
      const prev = perPkg.get(it.pkg);
      if (!prev || s.bytes > prev.bytes) perPkg.set(it.pkg, s);
    }
    if (!settings.enabled || !perPkg.size) { status.hide(); return; }
    const total = [...perPkg.values()].reduce((a, s) => a + s.bytes, 0);
    const allExact = [...perPkg.values()].every((s) => s.exact);
    status.text = `$(package) ${allExact ? '✓ ' : ''}${formatBytes(total)}`;
    const report = build.reportFor(doc.uri.fsPath);
    status.tooltip = new vscode.MarkdownString(
      `**TrueSize** · imports in this file: **${formatBytes(total)}** ${METRIC_LABEL[settings.metric]} across ${perPkg.size} package(s)` +
      (report ? `\n\nWhole build: **${formatBytes(report.total[settings.metric])}** ${METRIC_LABEL[settings.metric]} · ${formatAge(Date.now() - report.builtAt)}` : '\n\nNo build found yet: numbers are local estimates.') +
      '\n\nClick to see the heaviest packages.',
    );
    status.show();
  }

  // ---------- hover ----------

  const hover = vscode.languages.registerHoverProvider(LANGUAGES.map((language) => ({ language, scheme: 'file' })), {
    provideHover(doc, pos) {
      const offset = doc.offsetAt(pos);
      const item = (itemsByDoc.get(doc.uri.toString()) ?? []).find((i) => offset >= i.ref.start && offset <= i.ref.end);
      if (!item) return undefined;
      return new vscode.Hover(hoverText(item), new vscode.Range(doc.positionAt(item.ref.start), doc.positionAt(item.ref.end)));
    },
  });

  function hoverText(item: Item): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true);
    const m = settings.metric;
    const unit = METRIC_LABEL[m];
    md.appendMarkdown(`**${item.pkg}**${item.info ? ` \`${item.info.version}\`` : ''}\n\n`);
    const st = item.state;
    if (st.kind === 'type-only') { md.appendMarkdown('Type-only import: erased at compile time, costs **0 B**.'); return md; }
    if (st.kind === 'missing') { md.appendMarkdown('Not installed in `node_modules`.'); return md; }
    if (st.kind === 'pending') { md.appendMarkdown('$(loading~spin) Measuring…'); return md; }
    if (st.kind === 'failed') { md.appendMarkdown(`Could not measure: ${st.message}`); return md; }
    if (st.build) {
      const b = st.build;
      md.appendMarkdown(`$(pass-filled) **${formatBytes(b[m])}** ${unit} in your build · ${formatBytes(b.minified)} min (exact)`);
      md.appendMarkdown(`\n\n<small>From source maps · ${b.chunks.length > 1 ? `split across ${b.chunks.length} files · ` : ''}built ${formatAge(Date.now() - b.builtAt)}</small>\n\n`);
    }
    if (st.estimate) {
      const e = st.estimate;
      const others = (['minified', 'gzip', 'brotli'] as Metric[]).filter((k) => k !== m).map((k) => `${formatBytes(e[k])} ${METRIC_LABEL[k]}`);
      md.appendMarkdown(`${st.build ? 'This import alone' : 'Estimated'}: **${formatBytes(e[m])}** ${unit} · ${others.join(' · ')}`);
      if (e.platform === 'node') md.appendMarkdown(' · measured for Node');
      const parts = e.composition.filter((c) => c.bytes > 0);
      const total = parts.reduce((a, c) => a + c.bytes, 0);
      if (parts.length > 1 && total > 0) {
        const top = parts.slice(0, 4).map((c) => `${c.pkg} ${Math.round((c.bytes / total) * 100)}%`).join(' · ');
        md.appendMarkdown(`\n\n<small>Made of: ${top}</small>`);
      }
      md.appendMarkdown('\n\n');
    }
    const alt = ALTERNATIVES[item.pkg];
    if (alt) md.appendMarkdown(`$(lightbulb) Lighter option: ${alt}`);
    md.supportHtml = true;
    return md;
  }

  // ---------- commands ----------

  const commands = [
    vscode.commands.registerCommand('truesize.toggle', async () => {
      const c = vscode.workspace.getConfiguration('truesize');
      await c.update('enabled', !c.get('enabled', true), vscode.ConfigurationTarget.Global);
    }),
    vscode.commands.registerCommand('truesize.rescanBuild', async () => {
      await build.rescanAll();
      const r = build.allReports();
      vscode.window.setStatusBarMessage(r.length ? `TrueSize: read ${r.reduce((a, x) => a + x.files, 0)} build file(s)` : 'TrueSize: no build output with source maps found', 4000);
    }),
    vscode.commands.registerCommand('truesize.clearCache', () => {
      engine.clearCaches();
      refreshVisible();
    }),
    vscode.commands.registerCommand('truesize.showBuild', async () => {
      const reports = build.allReports();
      if (!reports.length) {
        const pick = await vscode.window.showInformationMessage(
          'TrueSize shows exact sizes once your build has source maps (e.g. Vite `build.sourcemap: true`, webpack `devtool: "source-map"`). Until then, inline numbers are local estimates.',
          'Open settings');
        if (pick) void vscode.commands.executeCommand('workbench.action.openSettings', 'truesize.build');
        return;
      }
      const m = settings.metric;
      const rows = reports.flatMap((r) => [...r.packages].map(([pkg, p]) => ({ r, pkg, p })))
        .filter((x) => x.pkg !== UNKNOWN)
        .sort((a, b) => b.p[m] - a.p[m]);
      const total = reports.reduce((a, r) => a + r.total[m], 0);
      const pick = await vscode.window.showQuickPick(rows.map((x) => ({
        label: x.pkg === APP ? '$(code) your code' : `$(package) ${x.pkg}`,
        description: `${formatBytes(x.p[m])} ${METRIC_LABEL[m]} · ${Math.round((x.p[m] / total) * 100)}%`,
        detail: `${formatBytes(x.p.minified)} min${x.p.chunks.length > 1 ? ` · in ${x.p.chunks.length} files` : ''}${reports.length > 1 ? ` · ${path.basename(x.r.root)}` : ''}`,
        row: x,
      })), { title: `Build: ${formatBytes(total)} ${METRIC_LABEL[m]} · heaviest first`, matchOnDetail: true });
      if (pick && pick.row.pkg !== APP) {
        const uri = vscode.Uri.file(path.join(pick.row.r.root, 'node_modules', pick.row.pkg, 'package.json'));
        void vscode.window.showTextDocument(uri).then(undefined, () => undefined);
      }
    }),
  ];

  // ---------- events ----------

  const lockfiles = vscode.workspace.createFileSystemWatcher('**/{package-lock.json,yarn.lock,pnpm-lock.yaml,bun.lock,bun.lockb}');
  const onInstall = () => { engine.resolver.clear(); refreshVisible(); };
  lockfiles.onDidChange(onInstall); lockfiles.onDidCreate(onInstall);

  context.subscriptions.push(
    log, build, diagnostics, status, hover, lockfiles, ...commands, ...Object.values(decorations),
    build.onDidChange(refreshVisible),
    vscode.window.onDidChangeVisibleTextEditors(refreshVisible),
    vscode.window.onDidChangeActiveTextEditor((e) => { if (e) render(e.document); else status.hide(); }),
    vscode.workspace.onDidChangeTextDocument((e) => { if (e.contentChanges.length) scheduleRefresh(e.document, 400); }),
    vscode.workspace.onDidCloseTextDocument((d) => { itemsByDoc.delete(d.uri.toString()); diagnostics.delete(d.uri); }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('truesize')) return;
      settings = readSettings();
      if (e.affectsConfiguration('truesize.build')) build.start();
      refreshVisible();
    }),
    { dispose: () => { void cache.flush(); timers.forEach(clearTimeout); } },
  );

  build.start();
  refreshVisible();
}

export function deactivate(): void {}
