# Security

## What TrueSize does and does not do

TrueSize treats the opened project — source files, `node_modules`, build output and source maps — as **untrusted input**.

- **No network.** The extension and its MCP server never open a connection. There is no telemetry. Package names never leave your machine.
- **Never runs project code.** Sizes come from reading files and from bundling with esbuild (no plugins). Nothing from the workspace is `require`d or executed.
- **Reads stay inside the workspace folder.** Paths found in source maps, sent by the webview or passed by an AI agent are checked before anything is read, and links (symlinks, junctions) that point out of the folder are not followed. One documented exception: to measure an import, esbuild resolves packages the way Node does, which can reach a `node_modules` folder above the workspace (a hoisted install) and follows package links (pnpm, `npm link`). Those files are only read and bundled, never run; a measurement that pulls in a file outside both the workspace and `node_modules` is discarded. The workspace's `tsconfig.json` is not used for measuring.
- **Bounded work.** Source maps, manifests and source files have size limits, so a file built to exhaust memory or time is skipped with a warning.
- **Writes only to its own folders**: VS Code's extension storage and your user cache directory (measurement cache, build history, MCP snapshots, the MCP launcher). The only file of yours it edits is the project's `package.json`, and only when you run **TrueSize: Set size budget**; a `package.json` that is a link, or that lies outside the workspace folder, is refused. **Use TrueSize from an AI agent** shows a command or a config snippet for you to paste; TrueSize does not edit agent config files itself.
- **Locked-down webview**: strict Content Security Policy, scripts by nonce, no inline code, all text escaped.
- **Restricted Mode**: in an untrusted workspace, workspace settings cannot widen which files are read.
- **AI agents**: text from the project that reaches an agent through the MCP server is reduced to one line, stripped of invisible characters and length-capped, and only valid npm package names are reported as packages. This limits what a hostile file or package name can say to an agent; it cannot make the visible words of a name harmless, so treat the output as data.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's **Report a vulnerability** on the repository (Security tab), with steps to reproduce.
