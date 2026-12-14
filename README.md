# TrueSize — Import Cost from your real build

See what every import **adds to your app**, right next to it. TrueSize reads your real build, so it knows what you already ship: importing a package your app already bundles costs nothing, and it says so.

```js
import { debounce } from 'lodash';              ✓ 23 kB · +0 B   // already in your build
import { createRoot } from 'react-dom/client';    +66 kB          // new: what it adds
import type { User } from './types';              0 B · type
```

![Inline sizes and the hover table](resources/hover.jpg)

## Build Explorer

Click the size in the status bar (or run **TrueSize: Open Build Explorer**) for a zoomable map of your real build, byte for byte from its source maps.

![Build Explorer](resources/explorer.jpg)

- **Insights at a glance**: first-load size (what the page downloads before it runs), share of dependencies, heaviest package, duplicated code.
- **Zoom** into any package or folder; switch between **Packages** and emitted **Files** (`loads first` / `on demand`); gzip, brotli or minified.
- **Duplicates**: packages installed more than once (with their versions) and modules repeated across chunks are hatched.
- **Two ways to look**: **Map** (boxes, to compare sizes) or **Rings** (a zoomable sunburst, to follow the hierarchy). Hover a slice to light up its path; click to make it the center; click the center to go up.
- **Why is it here?** Each package shows the files of yours that import it, the packages in the build that pull it in, and what it brings in. Click to follow the chain.
- **Click a package** for its version, the files it ships in, and **which of your files import it**: one click opens the line.

![Package details](resources/explorer-package.jpg)

## For AI agents (MCP)

Coding agents add imports without knowing their weight. TrueSize gives them the same numbers you see, through a local MCP server (stdio, no network):

| Tool | What the agent learns |
|---|---|
| `check_imports` | What these import lines would **add** to the real build, before writing them |
| `build_report` | Total, first load, your code vs dependencies, heaviest packages, duplicates |
| `why_package` | Who imports a package (file:line), which packages pull it in, which build files carry it |
| `size_snapshot` / `size_diff` | Snapshot before a change, rebuild, then see exactly what grew or shrank |

- **Copilot in VS Code**: nothing to set up, TrueSize shows up in the agent's tools.
- **Claude Code, Codex, Cursor and others**: run **TrueSize: Use from AI agents (MCP)**; it copies the command or JSON for your agent. Needs Node.js.

Like the rest of TrueSize, the server reports measurements only: it never suggests packages.

## Status bar

Total for the open file, the heaviest imports and your whole build at a glance. It turns yellow when the file goes over your budget.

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

TrueSize watches the output folders and updates as soon as a build finishes. It ignores a build that is older than the package you installed.

**2. Estimated, before you build.** For anything not in a build yet, TrueSize bundles just what the import statement uses with esbuild (minified, tree-shaken, production mode). It uses the version installed in your `node_modules` and leaves out peer dependencies such as `react` for `react-dom`, because your app already pays for those once.

## What you get

- **Inline size** for every import, `require` and dynamic `import()`: `✓` with the exact figure when it is in your build, and `+X` for what the import adds to it. Colors follow what it adds: already-shipped imports stay quiet, new heavy ones turn yellow or red.
- **Hover** with the exact build figure, this import's own cost (min / gzip / brotli), and what the package is made of.
- **Status bar** with the total for the current file. Click it for the heaviest packages in your build.
- **Problems panel** (optional) for imports over budget.

## Settings

| Setting | Default | |
|---|---|---|
| `truesize.metric` | `gzip` | `gzip`, `brotli` or `minified` |
| `truesize.warnKB` / `truesize.errorKB` | `25` / `75` | Highlight thresholds |
| `truesize.problems` | `false` | Report imports over the thresholds as problems |
| `truesize.build.sourceMapGlobs` | `dist/`, `build/`, `out/`, `.next/static/`… | Where to look for client source maps |
| `truesize.platform` | `auto` | Browser first, Node when a package needs Node built-ins |
| `truesize.exclude` | `[]` | Packages never to measure |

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
npm test          # unit tests (vitest)
npm run e2e       # end-to-end in a real VS Code
npm run bench     # accuracy vs. real Vite builds
npm run build     # bundle to out/extension.js
```

esbuild ships a native binary per platform, so release builds use platform-specific packages (`vsce package --target win32-x64`, `linux-x64`, `darwin-arm64`…), each with the matching `@esbuild/*` binary installed.

## License

MIT
