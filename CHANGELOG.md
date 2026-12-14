# Changelog

## 0.3.0 - 2026-12-14

### Added
- **Side bar**: a TrueSize icon in the activity bar. It shows the build total, first load, the change since the last build, any budget exceeded and the biggest packages, and opens the Build Explorer in one click. Without a build, it says how to make one.

### Fixed
- A workspace opened through a link (a symlinked folder, or `/tmp` on macOS) lost the paths of your own files in the Build Explorer: they showed with their full real path and could not be opened.

## 0.2.0 - 2026-12-14

### Added
- **List view** in the Build Explorer: a sortable table next to Map and Rings.
- **Since last build**: what grew, shrank, arrived or left after each rebuild (Explorer card, List column, MCP `build_report`).
- **Size budget**: `"truesize": { "budget": { "firstLoad": "150 kB", "total": "500 kB" } }` in `package.json`, set with **TrueSize: Set size budget**. You are told only when a build goes over it.
- **Copy build report as Markdown** (command and Explorer menu): the same report agents get from the MCP server.
- **Monorepos**: builds are found at any depth and matched to the nearest `package.json`; project picker in the Explorer, optional `project` argument in every MCP tool.
- Indexed source maps (`sections`) are read.
- Get-started walkthrough.
- Restricted Mode support, [SECURITY.md](SECURITY.md), a security test suite, seeded fuzz tests and CI on Windows, Linux and macOS.

### Changed
- **One number per import**: `✓ 23 kB` when it is in your build, `+66 kB` for what it adds. The `· +0 B` suffix is gone.
- Build Explorer header fits one line: Map / Rings / List, search, and a `⋯` menu for the size shown, grouping and actions. Cards appear only when they have something to say.
- Colors: a fixed, color-blind-checked palette; a package keeps its color in every view and across rebuilds; label text always reaches 4.5:1 contrast.
- Everything works from the keyboard, with a visible focus; high-contrast themes are supported.
- MCP `build_report` is a Markdown table; `size_diff` shows before and after and checks the budget.
- The cards follow the size you chose (gzip, brotli or minified) and say less: `+43 kB on demand`, `87 kB from 5 packages`. The budget card appears only when the build is over it.
- One wording everywhere: "emitted file", "first load", "shipped more than once".
- The whole-build screen no longer repeats the total in the side panel; list bars show the share of the build.
- The hover no longer links to npm: nothing in it leaves your machine.
- **TrueSize: Rescan build output** is now **TrueSize: Read the build again**.
- New icon.

### Fixed
- Size bars in the Explorer side panel were invisible inside VS Code (the Content Security Policy blocked inline styles).
- A measurement that timed out was not recognised as a timeout in the packaged extension.
- Barrel detection depended on the process working directory.
- A build older than an installed package silently fell back to an estimate: the hover now says to rebuild.
- The size cache was not saved when VS Code closed; per-document timers leaked.
- A hostile source map could make bytes count twice, or split a character in two.
- A budget such as `0.2 B` was read as zero.
- A package with more than one entry file (such as `moment`) was measured through another file than the one your build ships, so an import you already had showed as new.

### Security
- Paths from source maps, the webview and MCP arguments never lead to a read outside the workspace folder; source maps and HTML files have size limits.
- Webview nonce from a cryptographic source; every webview message is validated.
- Text from the project is cleaned (control, invisible and bidirectional characters, line breaks, length) before it reaches an AI agent; hover text is escaped.
- MCP snapshots moved from the shared temp folder to the user's own folders and are validated when read.
- One package per platform, each audited against an allowlist before release; esbuild binaries fetched for other platforms must match the lockfile's hash.
- Links (symlinks, junctions) that point out of the workspace are not followed for reads, and **Set size budget** refuses a `package.json` that is a link. The file is replaced in one step.
- Limits on source map size, path depth and scanning time: a file built to exhaust memory or stall the editor is skipped.
- Only valid npm package names are reported as packages, and names are never used as path segments otherwise.
- Measuring ignores the workspace's `tsconfig.json`, discards a bundle that pulls in a file from outside the workspace and `node_modules`, and never shares a cached size between two installed copies.
- The command copied by **Use from AI agents** is quoted for the shell it is pasted into.

### Earlier in this release

- MCP server for AI agents: `check_imports`, `build_report`, `why_package`, `size_snapshot` and `size_diff`. Registered for Copilot in VS Code; one command copies the setup for Claude Code, Codex and Cursor.
- Build Explorer: zoomable treemap of the real build with first-load size, duplicates (installed copies and repeated modules) and who imports each package.
- Rings view (zoomable sunburst) and the "Pulled in by" / "Brings in" chain for each package.
- Show what each import adds to your build (`+X`), compared module by module with what the build already ships.
- Aligned size column, colors by weight, hover table, richer status bar, icon.

## 0.1.0

- First version: inline import sizes from your real build (source maps) and local esbuild estimates.
