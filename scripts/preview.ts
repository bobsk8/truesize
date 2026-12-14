// Dev only: renders the Build Explorer outside VS Code, for quick visual checks.
//   npm run build && npx esbuild scripts/preview.ts --bundle --platform=node --external:esbuild --outfile=out/preview/gen.cjs && node out/preview/gen.cjs <project>
import * as path from 'node:path';
import { readdirSync, writeFileSync, statSync } from 'node:fs';
import { analyzeBuild } from '../src/core/buildReport';
import { buildExplorer } from '../src/core/explorer';

const project = path.resolve(process.argv[2] ?? 'sandbox/demo');
const maps: string[] = [];
const walk = (d: string) => {
  for (const f of readdirSync(d)) {
    const p = path.join(d, f);
    if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.js.map')) maps.push(p);
  }
};
walk(path.join(project, 'dist'));
(async () => {
  const data = buildExplorer(await analyzeBuild(project, maps), (p) => ({ lodash: '4.17.21', dayjs: '1.11.13' } as Record<string, string>)[p]);
  const out = path.resolve('out/preview');
  writeFileSync(path.join(out, 'index.html'), `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
html{--vscode-font-family:-apple-system,"Segoe UI",sans-serif;--vscode-editor-font-family:Consolas,monospace;--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;
--vscode-editor-background:#1f1f1f;--vscode-widget-border:#313131;--vscode-editorWidget-background:#202020;--vscode-focusBorder:#0078d4;--vscode-editorWarning-foreground:#cca700;
--vscode-testing-iconPassed:#73c991;--vscode-input-background:#313131;--vscode-input-foreground:#cccccc;--vscode-button-background:#0078d4;--vscode-button-foreground:#fff;
--vscode-button-secondaryBackground:#313131;--vscode-list-hoverBackground:#2a2d2e;--vscode-editorHoverWidget-background:#202020;--vscode-editorHoverWidget-border:#454545}
</style>
<link rel="stylesheet" href="../webview/main.css"></head><body class="vscode-dark">
<script>
const DATA = ${JSON.stringify(data)};
window.acquireVsCodeApi = () => ({
  postMessage(m) {
    console.log('[to extension]', JSON.stringify(m));
    if (m.type === 'ready') setTimeout(() => window.postMessage({ type: 'data', data: DATA }, '*'));
    if (m.type === 'importers') setTimeout(() => window.postMessage({ type: 'importers', pkg: m.pkg, list: [{ rel: 'src/main.js', file: '/x/src/main.js', line: 1 }] }, '*'), 300);
  },
  getState() { return undefined; }, setState() {},
});
</script>
<script src="../webview/main.js"></script></body></html>`);
  console.log('wrote', path.join(out, 'index.html'));
})();
