import { shellArg } from './core/paths';
import * as vscode from 'vscode';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';

/**
 * Makes the TrueSize MCP server available to AI agents:
 * - VS Code's own agents (Copilot) get it automatically, one server per workspace folder.
 * - Other agents (Claude Code, Codex, Cursor) run a small launcher kept at a
 *   stable path, so their config survives extension updates.
 */
export function registerMcp(context: vscode.ExtensionContext, log: vscode.OutputChannel): vscode.Disposable[] {
  const server = vscode.Uri.joinPath(context.extensionUri, 'out', 'mcp.js').fsPath;
  const launcher = vscode.Uri.joinPath(context.globalStorageUri, 'mcp.cjs').fsPath;
  const version = String(context.extension.packageJSON.version ?? '');
  const out: vscode.Disposable[] = [];

  // The launcher points at the installed version; rewritten on every start.
  void (async () => {
    try {
      await fs.mkdir(path.dirname(launcher), { recursive: true });
      await fs.writeFile(launcher, `// TrueSize MCP server launcher (rewritten by the extension on start).\nrequire(${JSON.stringify(server)});\n`);
    } catch (e) {
      log.appendLine(`[mcp] could not write the launcher: ${e instanceof Error ? e.message : e}`);
    }
  })();

  const lm = (vscode as any).lm;
  if (typeof lm?.registerMcpServerDefinitionProvider === 'function' && typeof (vscode as any).McpStdioServerDefinition === 'function') {
    const changed = new vscode.EventEmitter<void>();
    out.push(changed, vscode.workspace.onDidChangeWorkspaceFolders(() => changed.fire()));
    out.push(lm.registerMcpServerDefinitionProvider('truesize', {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions: () => (vscode.workspace.workspaceFolders ?? []).map((folder) => {
        const def = new (vscode as any).McpStdioServerDefinition(
          (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ? `TrueSize (${folder.name})` : 'TrueSize',
          process.execPath,
          [server, '--root', folder.uri.fsPath],
          // The editor's own runtime runs the server as plain Node: no separate Node install needed.
          {
            ELECTRON_RUN_AS_NODE: '1',
            TRUESIZE_CACHE: vscode.Uri.joinPath(context.globalStorageUri, 'mcp-sizes.json').fsPath,
            TRUESIZE_STATE: vscode.Uri.joinPath(context.globalStorageUri, 'mcp-snapshots').fsPath,
          },
          version,
        );
        def.cwd = folder.uri;
        return def;
      }),
    }));
  }

  out.push(vscode.commands.registerCommand('truesize.setupAgents', async () => {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    // Quoted for the shell it will be pasted into; a path no quoting makes safe gets the JSON form only.
    const quoted = shellArg(launcher, process.platform === 'win32');
    const node = quoted ? `node ${quoted}` : undefined;
    const json = JSON.stringify({ mcpServers: { truesize: { command: 'node', args: root ? [launcher, '--root', root] : [launcher] } } }, null, 2);
    const picks: Array<vscode.QuickPickItem & { text: string; how: string }> = [
      ...(node ? [
        { label: 'Claude Code', description: 'command to run in the project folder', text: `claude mcp add truesize -- ${node}`, how: 'Run it in a terminal, in your project folder.' },
        { label: 'Codex CLI', description: 'command to run once', text: `codex mcp add truesize -- ${node}`, how: 'Run it in a terminal. Codex starts the server in the folder you open.' },
      ] : []),
      { label: 'Cursor, Windsurf and others', description: 'mcpServers JSON for this project', text: json, how: 'Paste it into the agent\'s MCP config (Cursor: .cursor/mcp.json).' },
    ];
    const pick = await vscode.window.showQuickPick(picks, {
      title: 'Use TrueSize from an AI agent',
      placeHolder: (vscode as any).lm?.registerMcpServerDefinitionProvider ? 'Copilot in VS Code already has it. Pick another agent:' : 'Pick your agent',
    });
    if (!pick) return;
    await vscode.env.clipboard.writeText(pick.text);
    void vscode.window.showInformationMessage(`Copied the ${pick.label} setup. ${pick.how} Needs Node.js.`);
  }));

  return out;
}
