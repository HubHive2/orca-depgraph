/**
 * Minimal `vscode` API stand-in for unit-testing extension modules that only
 * touch `workspaceState` and `window.showWarningMessage`. Aliased in
 * `vitest.config.ts` so `import * as vscode from "vscode"` resolves here.
 *
 * `window.showWarningMessage` is a vi.fn the tests program per-case; by
 * default it resolves `undefined` (modal dismissed).
 */
import { vi } from "vitest";

export const window = {
  showWarningMessage: vi.fn(async () => undefined as unknown),
  showInformationMessage: vi.fn(async () => undefined as unknown),
  showInputBox: vi.fn(async () => undefined as unknown),
};

/** Build a fresh in-memory `ExtensionContext` with a working `workspaceState`. */
export function makeContext(): {
  workspaceState: {
    get: (key: string) => unknown;
    update: (key: string, value: unknown) => Promise<void>;
  };
} {
  const store = new Map<string, unknown>();
  return {
    workspaceState: {
      get: (key: string) => store.get(key),
      update: async (key: string, value: unknown) => {
        if (value === undefined) store.delete(key);
        else store.set(key, value);
      },
    },
  };
}
