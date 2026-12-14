import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'text'],
      // Editor-free logic. The VS Code wiring is covered by `npm run e2e`.
      include: ['src/core/**', 'src/mcp/server.ts', 'src/webview/model.ts', 'src/webview/treemap.ts', 'src/webview/sunburst.ts'],
      thresholds: { lines: 85, statements: 85, functions: 85, branches: 75 },
    },
  },
});
