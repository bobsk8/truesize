---
name: release
description: Prepare a TrueSize release — version bump, changelog, per-platform VSIX packages and the package audit. Never publishes; publishing is the maintainer's step.
---

# Release TrueSize

Only on the maintainer's explicit request. Never run `vsce publish` or push tags: stop at "packages ready".

1. Working tree clean and on `main`? If not, stop and say so.
2. Run the `verify` skill completely (including the bench). All green or stop.
3. Version: move `## Unreleased` in `CHANGELOG.md` under the new version (semver: features = minor, fixes = patch), and set the same version in `package.json`.
4. README check: every feature named in the changelog entry is described; no mention of removed features; screenshots match the current UI.
5. Package: `npm run package:all` — one VSIX per platform (the esbuild binary is platform-specific; a single universal VSIX would break on other OSes).
6. Audit: `npm run audit:vsix` — every file in each VSIX must be on the allowlist (no source maps, no tests, no `.claude`, no secrets).
7. Report: version, VSIX files with sizes, and the exact commands the maintainer runs to publish.
