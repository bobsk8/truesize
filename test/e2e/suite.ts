// Runs inside a real VS Code instance (see scripts/e2e.ts).
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function hoverAt(doc: vscode.TextDocument, needle: string, until: (t: string) => boolean): Promise<string> {
  const pos = doc.positionAt(doc.getText().indexOf(needle) + 1);
  let text = '';
  for (let i = 0; i < 80; i++) {
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, pos);
    text = hovers.flatMap((h) => h.contents.map((c) => (typeof c === 'string' ? c : (c as vscode.MarkdownString).value))).join('\n');
    if (until(text)) return text;
    await sleep(250);
  }
  return text;
}

export async function run(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders![0].uri;
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder, 'src/app.ts'));
  await vscode.window.showTextDocument(doc);

  // In the build: exact number from source maps, plus the per-import estimate.
  const shaky = await hoverAt(doc, `'shaky'`, (t) => t.includes('In your build') && t.includes('Adds to your build'));
  assert.match(shaky, /\*\*shaky\*\*&nbsp;`1\.2\.3`/);
  assert.match(shaky.replace(/&nbsp;/g, ''), /\| \$\(pass-filled\) In your build \| [\d.]+ k?B \| \*\*[\d.]+ k?B\*\* \|/);
  assert.match(shaky, /Estimate, this import alone/);
  assert.match(shaky, /Adds to your build/);

  // Not in the build: falls back to the estimate.
  const blob = await hoverAt(doc, `'blob'`, (t) => t.includes('| Estimate'));
  assert.match(blob.replace(/&nbsp;/g, ''), /\| Estimate \| [\d.]+ k?B \| \*\*[\d.]+ k?B\*\* \| [\d.]+ k?B \|/);

  const types = await hoverAt(doc, `'typed'`, (t) => t.includes('Type-only'));
  assert.match(types, /costs \*\*0 B\*\*/);

  const missing = await hoverAt(doc, `'not-there'`, (t) => t.includes('Not installed'));
  assert.match(missing, /Not installed/);

  // Commands are registered.
  const all = await vscode.commands.getCommands(true);
  for (const c of ['truesize.toggle', 'truesize.rescanBuild', 'truesize.clearCache', 'truesize.showBuild', 'truesize.setupAgents', 'truesize.copyReport', 'truesize.setBudget']) {
    assert.ok(all.includes(c), `missing command ${c}`);
  }

  // The side bar view exists and opens.
  await vscode.commands.executeCommand('workbench.view.extension.truesize');
  await vscode.commands.executeCommand('truesize.build.focus');

  // The Build Explorer opens as a webview tab, even when asked for a project it does not know.
  await vscode.commands.executeCommand('truesize.showBuild', '/not/a/project');
  const open = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).some((t) => t.label === 'Build Explorer' && t.input instanceof vscode.TabInputWebview);
  for (let i = 0; i < 50 && !open(); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(open(), `Build Explorer tab not open: ${vscode.window.tabGroups.all.flatMap((g) => g.tabs).map((t) => t.label).join(', ')}`);

  // The report is copied as Markdown: the same text agents get from the MCP server.
  const clipboard = await vscode.env.clipboard.readText(); // put back afterwards: this may be a developer's machine
  try {
    await vscode.commands.executeCommand('truesize.copyReport');
    const report = await vscode.env.clipboard.readText();
    assert.match(report, /^## Build size: /);
    assert.match(report, /\| shaky@1\.2\.3 \| /);
    assert.doesNotMatch(report, /blob/); // not in the build
  } finally {
    await vscode.env.clipboard.writeText(clipboard);
  }
  console.log('[e2e] all checks passed');
}
