# Changelog

## Unreleased

- Build Explorer: zoomable treemap of the real build with first-load size, duplicates (installed copies and repeated modules) and who imports each package.
- Rings view (zoomable sunburst) and the "Pulled in by" / "Brings in" chain for each package.
- Show what each import adds to your build (`+X`), compared module by module with what the build already ships.
- Aligned size column, colors by weight, hover table, richer status bar, icon.

## 0.1.0

- First version: inline import sizes from your real build (source maps) and local esbuild estimates.
