---
name: verify
description: Run the full TrueSize verification pipeline (typecheck, unit tests with coverage, end-to-end in real VS Code, MCP stdio smoke, accuracy bench). Use before saying any change is done, and before every commit or release.
---

# Verify TrueSize

Run in this order and stop at the first failure. Report each step as pass/fail with the real output; never report a step you did not run.

1. `npm run typecheck` — must print nothing.
2. `npm test` — all tests pass and coverage thresholds hold (85% lines on `src/core` and `src/mcp`).
3. `npm run e2e` — must print `[e2e] all checks passed`. Lines about "MCP servers" or "GitHub account" in the log are VS Code's own noise.
4. Only when `src/core/estimator.ts`, `engine.ts` or `sourcemap.ts` changed: `npm run bench` — mean error must stay near 2% (it was 1.8%). It installs real packages into a temp folder, so it needs the network; ask the maintainer first.
5. Only when `package.json`, `.vscodeignore` or `esbuild.mjs` changed: `npm run audit:vsix`.

If the change touches the Build Explorer UI, also run the `visual-check` skill.
If it touches message handling, file paths, the MCP server or the webview HTML, also run the `security-reviewer` agent.

Finish with one line per step. If something was skipped, say which and why.
