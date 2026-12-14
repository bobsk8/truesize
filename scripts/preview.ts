// Dev only: renders the Build Explorer outside VS Code, for quick visual checks.
//   npm run preview [-- <project>] [-- --light] [-- --plain]
//   then open out/preview/index.html through scripts/serve-preview.mjs; add ?chart=map|rings|list&focus=<node id> to start on a view
// By default it also shows the optional parts (what changed, budget, project
// picker) with made-up history, so every element can be looked at. `--plain`
// shows the first-run view of the same build instead.
import * as path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { analyzeBuild } from '../src/core/buildReport';
import { summarize } from '../src/core/diff';
import { buildExplorer } from '../src/core/explorer';
import { findSourceMaps, projectName } from '../src/core/project';

const args = process.argv.slice(2);
const light = args.includes('--light');
const plain = args.includes('--plain');
const project = path.resolve(args.find((a) => !a.startsWith('--')) ?? 'sandbox/demo');

const DARK = `--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-editor-background:#1f1f1f;--vscode-widget-border:#313131;
--vscode-editorWidget-background:#202020;--vscode-focusBorder:#0078d4;--vscode-editorWarning-foreground:#cca700;--vscode-testing-iconPassed:#73c991;
--vscode-input-background:#313131;--vscode-input-foreground:#cccccc;--vscode-button-background:#0078d4;--vscode-button-foreground:#fff;
--vscode-button-secondaryBackground:#313131;--vscode-list-hoverBackground:#2a2d2e;--vscode-editorHoverWidget-background:#202020;--vscode-editorHoverWidget-border:#454545;
--vscode-menu-background:#252526;--vscode-menu-border:#454545;--vscode-list-inactiveSelectionBackground:#37373d`;
const LIGHT = `--vscode-foreground:#3b3b3b;--vscode-descriptionForeground:#6b6b6b;--vscode-editor-background:#ffffff;--vscode-widget-border:#e5e5e5;
--vscode-editorWidget-background:#f8f8f8;--vscode-focusBorder:#005fb8;--vscode-editorWarning-foreground:#8a6a00;--vscode-testing-iconPassed:#2e7d32;
--vscode-input-background:#ffffff;--vscode-input-border:#cecece;--vscode-input-foreground:#3b3b3b;--vscode-button-background:#005fb8;--vscode-button-foreground:#fff;
--vscode-button-secondaryBackground:#e5e5e5;--vscode-list-hoverBackground:#f2f2f2;--vscode-editorHoverWidget-background:#f8f8f8;--vscode-editorHoverWidget-border:#c8c8c8;
--vscode-menu-background:#ffffff;--vscode-menu-border:#cecece;--vscode-list-inactiveSelectionBackground:#e4e6f1`;

(async () => {
  const report = await analyzeBuild(project, await findSourceMaps(project));
  if (!report.files) throw new Error(`no build with source maps in ${project}`);
  const name = await projectName(project);
  // Made-up previous build: the biggest package was a quarter smaller, the smallest one was not there.
  const previous = summarize(report);
  const names = Object.keys(previous.packages).filter((n) => !n.startsWith('(')).sort((a, b) => previous.packages[b].minified - previous.packages[a].minified);
  const scale = (n: string, k: number) => { const p = previous.packages[n]; previous.packages[n] = { minified: p.minified * k, gzip: p.gzip * k, brotli: p.brotli * k }; };
  if (names[0]) scale(names[0], 0.75);
  if (names.length > 2) delete previous.packages[names[names.length - 1]];
  previous.total = { minified: report.total.minified * 0.9, gzip: report.total.gzip * 0.9, brotli: report.total.brotli * 0.9 };
  previous.builtAt = report.builtAt - 3_600_000;
  const data = buildExplorer(report, plain ? { name } : { name, previous, budget: { metric: 'gzip', total: Math.round(report.total.gzip * 0.95 / 1000) * 1000 } });
  const projects = plain ? undefined : [{ root: data.root, name }, { root: `${data.root}-admin`, name: 'admin' }];

  const out = path.resolve('out/preview');
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'index.html'), `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Build Explorer preview</title>
<style>
html{--vscode-font-family:-apple-system,"Segoe UI",sans-serif;--vscode-editor-font-family:Consolas,monospace;${light ? LIGHT : DARK}}
</style>
<link rel="stylesheet" href="../webview/main.css"></head><body class="${light ? 'vscode-light' : 'vscode-dark'}">
<script>
const DATA = ${JSON.stringify(data).replace(/</g, '\\u003c')};
const PROJECTS = ${JSON.stringify(projects ?? null).replace(/</g, '\\u003c')};
// ?chart=rings&focus=p/axios opens the preview on a given view (used for the README screenshots).
const q = new URLSearchParams(location.search);
let state = q.size ? { chart: q.get('chart') || undefined, focus: q.get('focus') || undefined } : undefined;
window.acquireVsCodeApi = () => ({
  postMessage(m) {
    console.log('[to extension]', JSON.stringify(m));
    if (m.type === 'ready' || m.type === 'project' || m.type === 'rescan') setTimeout(() => window.postMessage({ type: 'data', data: DATA, projects: PROJECTS || undefined }, '*'));
    if (m.type === 'importers') setTimeout(() => window.postMessage({ type: 'importers', pkg: m.pkg, list: [{ rel: 'src/main.js', file: '/x/src/main.js', line: 1 }] }, '*'), 300);
  },
  getState() { return state; }, setState(s) { state = s; },
});
</script>
<script src="../webview/main.js"></script></body></html>`);
  console.log('wrote', path.join(out, 'index.html'), light ? '(light)' : '(dark)');
})().catch((e) => { console.error(e.message); process.exit(1); });
