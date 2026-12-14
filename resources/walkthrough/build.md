# Exact numbers come from source maps

Turn source maps on in your bundler, then build as usual:

| Bundler | Setting |
|:--|:--|
| Vite | `build: { sourcemap: true }` |
| webpack | `devtool: 'source-map'` |
| Next.js | `productionBrowserSourceMaps: true` |
| esbuild, Rollup | `sourcemap: true` |

TrueSize finds `dist`, `build`, `out` and `.next` on its own, also inside a monorepo, and follows every rebuild.
