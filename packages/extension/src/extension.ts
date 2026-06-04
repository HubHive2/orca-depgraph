/**
 * VS Code extension entry point.
 *
 * Responsible for wiring up command registrations and ensuring everything we
 * allocate is registered as a `Disposable` against `context.subscriptions` so
 * the host can tear us down cleanly.
 *
 * All non-trivial behaviour lives in the sibling modules:
 *   - `commands.ts` — the dep-graph commands.
 *   - `webview.ts`  — viewer panel singleton + HTML rendering.
 *   - `watcher.ts`  — live-mode file watcher and debounced rebuild.
 *   - `state.ts`    — small amount of mutable module-level state.
 */

import * as vscode from "vscode";
import {
  buildCommand,
  buildAndShowCommand,
  showCommand,
  toggleLiveCommand,
  initCommand,
  rebuildCommand,
} from "./commands";
import { resetState } from "./state";
import { LAUNCHER_VIEW_ID, LauncherViewProvider } from "./launcher";
import { checkGhOnStartup } from "./githubCli";

export function activate(context: vscode.ExtensionContext): void {
  const launcher = new LauncherViewProvider(context);

  // Fire-and-forget: prompt the user to install the GitHub CLI if it
  // isn't on PATH. Several Orca flows shell out to `gh`, and a missing
  // CLI otherwise surfaces as an opaque "command not found" deep inside
  // a Claude refiner terminal.
  const workspaceRoot =
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  checkGhOnStartup(workspaceRoot);

  context.subscriptions.push(
    vscode.commands.registerCommand("orca.build", () => buildCommand()),
    vscode.commands.registerCommand("orca.show", () =>
      showCommand(context),
    ),
    vscode.commands.registerCommand("orca.buildAndShow", () =>
      buildAndShowCommand(context),
    ),
    vscode.commands.registerCommand("orca.toggleLive", () =>
      toggleLiveCommand(context),
    ),
    vscode.commands.registerCommand("orca.init", () => initCommand()),
    vscode.commands.registerCommand("orca.rebuild", () =>
      rebuildCommand(context),
    ),
    vscode.window.registerWebviewViewProvider(LAUNCHER_VIEW_ID, launcher, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );
}

export function deactivate(): void {
  resetState();
}
