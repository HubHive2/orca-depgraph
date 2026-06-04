import { resolve } from "node:path";

/**
 * Standalone config for the extension's unit tests. The extension package has
 * no `test` script of its own (yet — see the follow-up note in the security
 * PR), so these run via the workspace-root vitest binary:
 *
 *   npx vitest run --config packages/extension/test/vitest.config.ts
 *
 * `vscode` is aliased to an in-memory mock so the modules under test (which
 * only touch `workspaceState` + `window.showWarningMessage`) load outside a
 * real VS Code host.
 *
 * Exported as a plain object rather than via `defineConfig` so the file does
 * not need to resolve `vitest/config` from the extension package (vitest is
 * only a devDependency of `packages/core`).
 */
export default {
  resolve: {
    alias: {
      vscode: resolve(__dirname, "./vscode-mock.ts"),
    },
  },
  test: {
    root: resolve(__dirname, ".."),
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
};
