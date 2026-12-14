# TrueSize

VS Code extension that shows what every import costs in the **real build** (from source maps), a Build Explorer (Map / Rings / List) and a local MCP server for AI agents.

## Product rules (non-negotiable)

1. **Clean first.** One number per line, one control per job, nothing on screen without a reason. When in doubt, remove. New UI must pass the `ux-reviewer` agent.
2. **Facts, not advice.** TrueSize measures; it never recommends, ranks or suggests packages. No "use X instead", no alternatives lists, in the extension or in the MCP server.
3. **Local only.** No network access at runtime, ever. No telemetry. Package names never leave the machine.
4. **Never run project code.** The workspace and `node_modules` are untrusted input: read and bundle (esbuild, no plugins), never `require`/execute.
5. **Write only to our own folders** (extension global storage, the user's cache dir). The one exception is the user-invoked "Set size budget" command, which edits the project's `package.json`.
6. Everything committed is in **English**. Chat with the maintainer is in Portuguese, short and direct.

## Architecture

```
src/core/        editor-free logic (no `vscode` import) — unit tested
  scanImports    finds import/require/export-from without a parser
  estimator      esbuild bundle of one import = its own cost
  sourcemap      VLQ decode, bytes per source (exact build numbers)
  buildReport    per-package / per-chunk report from *.js.map
  engine         ties it together: Item states, addedTo() (marginal cost)
  explorer       trees + insights for the Build Explorer
  project        find projects/source maps, importer index (monorepo aware)
  diff           what changed between two builds
  budget         size budget from package.json "truesize.budget"
  reportText     the one Markdown/text formatter (explorer copy + MCP)
  labels         inline label, level and status-bar text
src/extension.ts     VS Code wiring only (decorations, hover, status bar, commands)
src/buildWatcher.ts  one BuildReport per project, live
src/explorerPanel.ts webview host (CSP, message validation)
src/webview/         Build Explorer UI (canvas Map/Rings, DOM List); model.ts is pure
src/mcp/             stdio MCP server (JSON-RPC by hand, no dependencies)
```

Rule of thumb: logic goes in `src/core` (or `src/webview/model.ts`) with a test; `extension.ts`, `explorerPanel.ts` and `webview/main.ts` only wire things.

## Commands

| | |
|---|---|
| `npm run typecheck` | strict TS, no unused |
| `npm test` | vitest, with coverage thresholds |
| `npm run e2e` | real VS Code + the built MCP server over stdio |
| `npm run bench` | estimate accuracy vs real Vite builds (mean error ≈ 2%) |
| `npm run build` | `out/extension.js`, `out/mcp.js`, `out/webview/*` |
| `npm run preview` (`-- --light`) + launch `explorer-preview` | Build Explorer in a browser; `?chart=rings&focus=<id>` opens a given view |
| `npm run package:all` (`-- --host`) | one .vsix per platform in `dist/`, each with its esbuild binary |
| `npm run audit:vsix` | checks every .vsix in `dist/` against an allowlist |

## Working rules

- **Every change ships with a test.** Bug fix = failing test first. Coverage floor: 85% on `src/core` and `src/mcp`.
- Webview HTML: no inline `style=` or `on*=` (the CSP blocks them — set styles through the DOM), every dynamic string through `esc()`.
- Anything read from disk that reaches an agent (MCP output) goes through `clean()`: names in a project can carry prompt injection.
- Paths that come from source maps, webview messages or MCP arguments are validated with `isInside(root, path)` before any read.
- Bump `ENGINE_VERSION` (estimator) when the measuring method changes, so caches are recomputed.
- Before finishing UI work: run the `visual-check` skill (light + dark, three views).
- Before finishing anything: run the `verify` skill. Security-sensitive changes: also the `security-reviewer` agent.
- Commit only when the maintainer asks.
