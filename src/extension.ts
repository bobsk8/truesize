import * as path from 'node:path';
import * as vscode from 'vscode';
import { ALTERNATIVES } from './core/alternatives';
import { APP, UNKNOWN } from './core/buildReport';
import { SizeCache } from './core/cache';
import { Engine, shownSize, type EngineSettings, type Item, type Metric, type SwapOffer } from './core/engine';
import { formatAge, formatBytes } from './core/format';
import { alignColumns, visualWidth } from './core/layout';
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

type Level = 'light' | 'normal' | 'warn' | 'error';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('TrueSize');
  const cache = new SizeCache(vscode.Uri.joinPath(context.globalStorageUri, 'sizes.json').fsPath);
  await cache.load();

  const build = new BuildWatcher(log);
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
      : bytes >= settings.warnBytes && settings.warnBytes > 0 ? 'warn'
        : bytes < settings.warnBytes / 10 ? 'light' : 'normal';
  const isOverBudget = (l: Level) => l === 'warn' || l === 'error';

  /** Bytes this import adds to the build, when there is a build to compare with. */
  const addedBytes = (item: Item): number | undefined =>
    item.state.kind === 'sized' && item.state.added ? item.state.added[settings.metric] : undefined;
  /** '+3 kB', or '~+3 kB' when the overlap with the build can only be bounded. */
  const plus = (item: Item, bytes: number) =>
    `${item.state.kind === 'sized' && item.state.added?.approx ? '~' : ''}+${formatBytes(bytes)}`;
  /** The number that decides the color: what the import adds if known, else what it weighs. */
  const weightOf = (item: Item): number => addedBytes(item) ?? shownSize(item.state, settings.metric)?.bytes ?? 0;

  const label = (item: Item): string | undefined => {
    if (item.state.kind === 'type-only') return '\u00a0\u00a00 B · type';
    if (item.state.kind === 'missing') return '\u00a0\u00a0not installed';
    if (item.state.kind === 'pending') return '\u00a0\u00a0…';
    const size = shownSize(item.state, settings.metric);
    if (!size) return undefined;
    const added = addedBytes(item);
    // In the build: what it weighs there, and what this import adds on top (usually nothing).
    if (size.exact) return `✓ ${formatBytes(size.bytes)}${added === undefined ? '' : ` · ${plus(item, added)}`}`;
    // Not in the build yet: what importing it would add.
    if (added !== undefined) return `\u00a0${plus(item, added)}`;
    // No build to compare with: a blank where the ✓ goes keeps the numbers in one column.
    return `\u00a0\u00a0${formatBytes(size.bytes)}`;
  };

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
      const texts = lineItems.map(label).filter(Boolean) as string[];
      if (!texts.length) continue;
      const worst = Math.max(...lineItems.map(weightOf));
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
    // Each package counted once, at its biggest usage in this file.
    const perPkg = new Map<string, { bytes: number; exact: boolean; added?: number }>();
    for (const it of items) {
      const s = shownSize(it.state, settings.metric);
      if (!s || it.state.kind === 'type-only') continue;
      const prev = perPkg.get(it.pkg);
      const added = addedBytes(it);
      if (!prev || s.bytes > prev.bytes) perPkg.set(it.pkg, { ...s, added: Math.max(added ?? 0, prev?.added ?? 0) });
      else if (added !== undefined) prev.added = Math.max(prev.added ?? 0, added);
    }
    if (!settings.enabled || !perPkg.size) { status.hide(); return; }
    const unit = METRIC_LABEL[settings.metric];
    const total = [...perPkg.values()].reduce((a, s) => a + s.bytes, 0);
    const allExact = [...perPkg.values()].every((s) => s.exact);
    const report = build.reportFor(doc.uri.fsPath);
    const addedTotal = report ? [...perPkg.values()].reduce((a, s) => a + (s.added ?? 0), 0) : undefined;
    const level = levelFor(addedTotal ?? total);
    status.text = `$(package) ${allExact ? '✓ ' : ''}${formatBytes(total)}${addedTotal === undefined ? '' : ` · +${formatBytes(addedTotal)}`}`;
    // Far over budget: the status bar item itself turns into a warning, so it is noticed without being noisy.
    status.backgroundColor = level === 'error' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;

    const rows = [...perPkg].sort((x, y) => y[1].bytes - x[1].bytes);
    const shown = rows.slice(0, 6);
    const pad = '&nbsp;&nbsp;&nbsp;';
    let md = `$(package) **Imports in this file**${pad}**${formatBytes(total)}** ${unit}`;
    if (addedTotal !== undefined) md += `${pad}adds **+${formatBytes(addedTotal)}** to your build`;
    md += addedTotal === undefined ? '\n\n| | weighs |\n|:--|--:|\n' : '\n\n| | weighs | adds |\n|:--|--:|--:|\n';
    for (const [pkg, s] of shown) {
      md += `| ${s.exact ? '$(pass-filled) ' : ''}${pkg}${pad} | ${pad}${formatBytes(s.bytes)} |`;
      md += addedTotal === undefined ? '\n' : ` ${pad}+${formatBytes(s.added ?? 0)} |\n`;
    }
    if (rows.length > shown.length) md += `| +${rows.length - shown.length} more | |${addedTotal === undefined ? '' : ' |'}\n`;
    md += report
      ? `\n$(pass-filled) Whole build: **${formatBytes(report.total[settings.metric])}** ${unit} · ${report.files} file(s) · built ${formatAge(Date.now() - report.builtAt)}`
      : '\nNo build with source maps yet: numbers are local estimates.';
    md += '\n\n<small>Click for the heaviest packages in your build</small>';
    const tip = new vscode.MarkdownString(md, true);
    tip.supportHtml = true;
    status.tooltip = tip;
    status.show();
  }

  // ---------- hover ----------

  const hover = vscode.languages.registerHoverProvider(LANGUAGES.map((language) => ({ language, scheme: 'file' })), {
    async provideHover(doc, pos) {
      const item = itemAt(doc, doc.offsetAt(pos));
      if (!item) return undefined;
      const offer = await engine.swap(doc.uri.fsPath, doc.getText(), item, settings, false);
      return new vscode.Hover(hoverText(item, offer), new vscode.Range(doc.positionAt(item.ref.start), doc.positionAt(item.ref.end)));
    },
  });

  function itemAt(doc: vscode.TextDocument, offset: number): Item | undefined {
    return (itemsByDoc.get(doc.uri.toString()) ?? []).find((i) => offset >= i.ref.start && offset <= i.ref.end);
  }

  function hoverText(item: Item, offer?: SwapOffer): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true);
    const m = settings.metric;
    md.appendMarkdown(`$(package) **${item.pkg}**${item.info ? `&nbsp;\`${item.info.version}\`` : ''}&nbsp;&nbsp;[npm](https://www.npmjs.com/package/${item.pkg})\n\n`);
    const st = item.state;
    if (st.kind === 'type-only') { md.appendMarkdown('Type-only import: erased at compile time, costs **0 B**.'); return md; }
    if (st.kind === 'missing') { md.appendMarkdown('Not installed in `node_modules`.'); return md; }
    if (st.kind === 'pending') { md.appendMarkdown('$(loading~spin) Measuring…'); return md; }
    if (st.kind === 'failed') { md.appendMarkdown(`Could not measure: ${st.message}`); return md; }
    // One compact table: rows = where the number comes from, columns = metric (chosen one in bold).
    const pad = '&nbsp;&nbsp;&nbsp;';
    const cols: Metric[] = ['minified', 'gzip', 'brotli'];
    const cell = (s: { minified: number; gzip: number; brotli: number }, k: Metric) =>
      pad + (k === m ? `**${formatBytes(s[k])}**` : formatBytes(s[k]));
    const head = cols.map((k) => pad + (k === m ? `**${METRIC_LABEL[k]}**` : METRIC_LABEL[k]));
    md.appendMarkdown(`| | ${head.join(' | ')} |\n|:--|--:|--:|--:|\n`);
    if (st.build) md.appendMarkdown(`| $(pass-filled) In your build${pad} | ${cols.map((k) => cell(st.build!, k)).join(' | ')} |\n`);
    if (st.estimate) md.appendMarkdown(`| ${st.build ? 'This import alone' : 'Estimate'}${pad} | ${cols.map((k) => cell(st.estimate!, k)).join(' | ')} |\n`);
    if (st.added) md.appendMarkdown(`| **Adds to your build**${pad} | ${cols.map((k) => `${pad}+${formatBytes(st.added![k])}`).join(' | ')} |\n`);

    const notes: string[] = [];
    if (st.build) {
      notes.push(`exact, from source maps, built ${formatAge(Date.now() - st.build.builtAt)}`);
      if (st.build.chunks.length > 1) notes.push(`split across ${st.build.chunks.length} files`);
    }
    if (st.added) {
      if (st.added.approx) notes.push('at least: your build uses other parts of the same files');
      notes.push(st.added[m] === 0 ? 'everything it needs is already in your build'
        : st.build ? 'part of it is new to your build' : 'not in your build yet');
    }
    if (st.estimate?.platform === 'node') notes.push('estimate measured for Node');
    const parts = st.estimate?.composition.filter((c) => c.bytes > 0) ?? [];
    const total = parts.reduce((a, c) => a + c.bytes, 0);
    if (parts.length > 1 && total > 0) {
      notes.push(`made of ${parts.slice(0, 3).map((c) => `${c.pkg} ${Math.round((c.bytes / total) * 100)}%`).join(', ')}`);
    }
    if (notes.length) md.appendMarkdown(`\n<small>${notes.join(' · ')}</small>\n\n`);
    if (offer) {
      const saved = offer.before[m] - offer.after[m];
      md.appendMarkdown(`\n$(lightbulb) Use **${offer.to}**: ${formatBytes(offer.after[m])} instead of ${formatBytes(offer.before[m])}, **−${formatBytes(saved)}** ${METRIC_LABEL[m]}. Quick Fix: \`Ctrl+.\``);
    } else {
      const alt = ALTERNATIVES[item.pkg];
      if (alt) md.appendMarkdown(`\n$(lightbulb) Lighter: ${alt}`);
    }
    md.supportHtml = true;
    return md;
  }

  // ---------- quick fix ----------

  const quickFix = vscode.languages.registerCodeActionsProvider(
    LANGUAGES.map((language) => ({ language, scheme: 'file' })),
    {
      async provideCodeActions(doc, range) {
        const item = itemAt(doc, doc.offsetAt(range.start)) ?? itemAt(doc, doc.offsetAt(range.end));
        if (!item) return [];
        const offer = await engine.swap(doc.uri.fsPath, doc.getText(), item, settings);
        if (!offer) return [];
        const m = settings.metric;
        const saved = offer.before[m] - offer.after[m];
        const action = new vscode.CodeAction(
          `Use ${offer.to} instead (−${formatBytes(saved)} ${METRIC_LABEL[m]}, measured)`,
          vscode.CodeActionKind.QuickFix,
        );
        action.isPreferred = true;
        action.edit = new vscode.WorkspaceEdit();
        action.edit.replace(doc.uri, new vscode.Range(doc.positionAt(offer.start), doc.positionAt(offer.end)), offer.statement);
        return [action];
      },
    },
    { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
  );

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
    log, build, diagnostics, status, hover, quickFix, lockfiles, ...commands, ...Object.values(decorations),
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
