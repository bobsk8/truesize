# TrueSize — Import Cost from your real build

See what every import **adds to your app**, right next to it. TrueSize reads your real build, so it knows what you already ship: importing a package your app already bundles costs nothing, and it says so.

```js
import { debounce } from 'lodash';              ✓ 23 kB     // in your build: its real size there
import { createRoot } from 'react-dom/client';    +66 kB     // new: what it adds
import type { User } from './types';              0 B · type
```

One number per import. Everything is measured on your machine: no network, no telemetry.

![Inline sizes and the hover table](resources/hover.jpg)

## Quick start

1. **Open a JavaScript or TypeScript file.** Sizes show up next to its imports.
2. **Build your app with source maps** (Vite: `build: { sourcemap: true }`). TrueSize finds the build by itself and the numbers become exact: `✓`.
3. **Click the TrueSize icon** in the activity bar, on the left. It shows your whole build, and opens the Build Explorer.

## Side bar

The TrueSize icon on the left shows what your build ships, without opening a file:

![TrueSize side bar](resources/sidebar.jpg)

- **Open Build Explorer** at the top, and in the view's title bar. Any row opens it too.
- **Total** and **First load** (what the page downloads before it runs).
- **Since last build** and **over budget** appear only when there is something to say.
- **Biggest packages** first. Hover one for its share of the build.

No build yet? The side bar says how to make one.

## Build Explorer

Click the TrueSize icon on the left, or the size in the status bar (or run **TrueSize: Open Build Explorer**), to see your real build, byte for byte from its source maps.

![Build Explorer](resources/explorer.png)

- **Three ways to look**: **Map** (boxes, to compare sizes), **Rings** (to follow the hierarchy) and **List** (a table you can sort). A package keeps its color in all three, and from one build to the next.
- **Look inside** anything with a click; Esc goes back. Search with `/`.
- **Only what matters on top**: first load (what the page downloads before it runs) and the share of dependencies. More cards show up only when there is something to say: code shipped more than once, what changed since the last build, a budget.
- **Since last build**: after each rebuild, what grew, shrank, arrived or left.
- **Why is it here?** Each package shows the files of yours that import it (one click opens the line), the packages that pull it in, and what it brings in.
- **Copy report as Markdown** (in the `⋯` menu) for a pull request or an issue.
- **Monorepos**: every app with a build is found on its own; a picker appears when there is more than one.
- **Keyboard and themes**: arrows, Enter and Esc work everywhere; light, dark and high-contrast themes are supported.

| Rings | List |
|---|---|
| ![Rings](resources/explorer-rings.png) | ![List](resources/explorer-list.png) |

![Package details](resources/explorer-package.png)

## Size budget

Run **TrueSize: Set size budget** to keep a limit next to your code, in `package.json`:

```json
"truesize": { "budget": { "firstLoad": "150 kB", "total": "500 kB" } }
```

Nothing changes on screen while you are within it. When a build goes over, the status bar and the Build Explorer say by how much. AI agents see the same budget through the MCP server.

## For AI agents (MCP)

Coding agents add imports without knowing their weight. TrueSize gives them the same numbers you see, through a local MCP server (stdio, no network):

| Tool | What the agent learns |
|---|---|
| `check_imports` | What these import lines would **add** to the real build, before writing them |
| `build_report` | Total, first load, budget, the packages by size, code shipped more than once, what changed since the last build |
| `why_package` | Who imports a package (file:line), which packages pull it in, which build files carry it |
| `size_snapshot` / `size_diff` | Snapshot before a change, rebuild, then see exactly what grew or shrank, and whether the budget still holds |

In a monorepo every tool takes an optional `project`; with a `file`, the right project is picked on its own.

- **Copilot in VS Code**: nothing to set up, TrueSize shows up in the agent's tools.
- **Claude Code, Codex, Cursor and others**: run **TrueSize: Use from AI agents (MCP)**; it copies the command or JSON for your agent. Needs Node.js.

Like the rest of TrueSize, the server reports measurements only: it never suggests packages. Names read from your project reach the agent as one line each, with invisible characters removed and a length limit.

## Status bar

Total for the open file, the heaviest imports and your whole build at a glance. It turns yellow when the build goes over your size budget.

![Status bar tooltip](resources/statusbar.jpg)

## Why TrueSize

| | Import Cost (classic) | TrueSize |
|---|---|---|
| Where the number comes from | a separate webpack run per import | **your real build** (✓), or a fast esbuild estimate |
| Accuracy vs. a real Vite build | not published | **1.8 % mean error** on 10 popular packages ([benchmark](#accuracy)) |
| CPU | known to pin the CPU | measured in the background, at most 2 at a time, with timeouts and a persistent cache |
| Network | none | none: nothing leaves your machine, so private packages work too |
| What a new import really costs | the package's full size, every time | **what it adds to your build**: +0 B when you already ship it |
| Type-only imports | measured as if they were code | shown as **0 B** |

## Facts, not advice

TrueSize measures; it never recommends packages. Which dependency to use is your call: a lighter package is only better if it is also correct, maintained and safe for your app, and only you can judge that.

## How it works

**1. Exact, from your build (✓).** When your build writes source maps, TrueSize reads them and charges every emitted byte to the package that produced it. That works with any bundler (Vite, webpack, Next.js, esbuild, Rollup, Parcel) because they all write standard source maps. A ✓ number is what really ships, tree-shaking and all.

Turn source maps on once:

- Vite: `build: { sourcemap: true }` (or `'hidden'`)
- webpack: `devtool: 'source-map'`
- Next.js: `productionBrowserSourceMaps: true`

TrueSize watches the output folders and updates as soon as a build finishes. When a build is older than the package you installed, it shows an estimate and says so until you rebuild.

**2. Estimated, before you build.** For anything not in a build yet, TrueSize bundles just what the import statement uses with esbuild (minified, tree-shaken, production mode). It uses the version installed in your `node_modules` and leaves out peer dependencies such as `react` for `react-dom`, because your app already pays for those once.

## What you get

- **Inline size** for every import, `require` and dynamic `import()`: `✓` with the exact figure when it is in your build, `+X` for what the import adds to it. One number per line; its color follows that number.
- **Hover** with the exact build figure, this import's own cost (min / gzip / brotli), and what the package is made of.
- **Side bar** with your build at a glance and one click to the Build Explorer.
- **Status bar** with the total for the current file. Click it for the heaviest packages in your build.
- **Problems panel** (optional) for imports over budget.

## Settings

| Setting | Default | |
|---|---|---|
| `truesize.metric` | `gzip` | `gzip`, `brotli` or `minified` |
| `truesize.warnKB` / `truesize.errorKB` | `25` / `75` | Highlight thresholds |
| `truesize.problems` | `false` | Report imports over the thresholds as problems |
| `truesize.build.sourceMapGlobs` | `**/dist/`, `**/build/`, `**/out/`, `**/.next/static/`… | Where to look for client source maps (any depth, never in `node_modules`) |
| `truesize.platform` | `auto` | Browser first, Node when a package needs Node built-ins |
| `truesize.exclude` | `[]` | Packages never to measure |

## Security and privacy

- **Local only**: no network access at runtime, no telemetry. Package names never leave your machine.
- **Never runs your project's code**: it reads files and bundles with esbuild, without plugins.
- **Reads stay inside the workspace folder; writes go to TrueSize's own folders.** The one file of yours it edits is `package.json`, when you run **Set size budget**.
- **Restricted Mode** is supported: an untrusted workspace cannot change which files are read.

Details and how to report a problem: [SECURITY.md](SECURITY.md).

## Accuracy

`npm run bench` installs popular packages, builds a one-import app for each with Vite 6, and compares the estimate with what the build actually shipped:

| Import | Estimate (min) | Real Vite build (min) | Error |
|---|---|---|---|
| `{ debounce }` from lodash | 72,769 | 71,833 | 1.3 % |
| `{ debounce }` from lodash-es | 2,370 | 2,229 | 6.3 % |
| dayjs | 7,148 | 7,021 | 1.8 % |
| `{ format }` from date-fns | 19,842 | 20,734 | −4.3 % |
| react | 7,887 | 7,894 | −0.1 % |
| `{ createRoot }` from react-dom/client | 213,017 | 213,128 | −0.1 % |
| axios | 59,438 | 60,063 | −1.0 % |
| `{ z }` from zod | 59,426 | 59,772 | −0.6 % |
| `{ nanoid }` from nanoid | 177 | 173 | 2.3 % |
| `{ h, render }` from preact | 10,850 | 10,789 | 0.6 % |

The ✓ build numbers need no benchmark: they *are* the build. The test suite checks the source-map attribution against esbuild's own per-module byte counts.

## Development

```sh
npm install
npm test             # unit, security and fuzz tests with coverage (vitest)
npm run e2e          # a real VS Code, and the built MCP server over stdio
npm run bench        # accuracy vs. real Vite builds
npm run preview      # the Build Explorer in a browser, from sandbox/demo
npm run package:all  # one .vsix per platform, in dist/
npm run audit:vsix   # checks what each .vsix contains
```

esbuild ships a native binary per platform, so there is one package per platform, each with the matching `@esbuild/*` binary. `package:all` builds them and `audit:vsix` fails if a package carries the wrong binary or any file that is not on its allowlist.

## License

MIT
