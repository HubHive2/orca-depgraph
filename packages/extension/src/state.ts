/**
 * Module-level extension state.
 *
 * Centralises the small amount of mutable state the extension carries between
 * command invocations: the most recently built bundle, the open webview panel
 * (if any), the live-mode disposables, and the status-bar item used to surface
 * live-mode status to the user.
 *
 * Keeping this in one module means commands and the watcher can coordinate
 * without dragging state through call chains or sprinkling globals around.
 */

import * as vscode from "vscode";
import type { OrcaBundle } from "orca-core";
import { disposeReviewController } from "./review";

interface ExtensionState {
  /** The most recent successfully built bundle, or null if none yet. */
  lastBundle: OrcaBundle | null;
  /** The currently open viewer panel, or null if none / disposed. */
  panel: vscode.WebviewPanel | null;
  /** Live-mode disposables (file watcher + handlers). Empty when live mode is off. */
  liveDisposables: vscode.Disposable[];
  /** Status-bar item indicating live-mode state. Created lazily on first toggle. */
  statusBarItem: vscode.StatusBarItem | null;
  /** True when live mode is currently active. */
  liveOn: boolean;
  /** AbortController for the in-flight build. Replaced on each new build. */
  buildAbort: AbortController | null;
}

const state: ExtensionState = {
  lastBundle: null,
  panel: null,
  liveDisposables: [],
  statusBarItem: null,
  liveOn: false,
  buildAbort: null,
};

/**
 * Abort any in-flight build and return a fresh AbortController for the new
 * one. Stale builds were the culprit for hangs after rapid PR-switching:
 * two buildBundle calls racing for the same git pack files.
 */
export function takeBuildAbort(): AbortController {
  if (state.buildAbort) {
    try {
      state.buildAbort.abort();
    } catch {
      // ignore
    }
  }
  const controller = new AbortController();
  state.buildAbort = controller;
  return controller;
}

export function clearBuildAbort(controller: AbortController): void {
  if (state.buildAbort === controller) state.buildAbort = null;
}

export function getLastBundle(): OrcaBundle | null {
  return state.lastBundle;
}

export function setLastBundle(bundle: OrcaBundle): void {
  state.lastBundle = bundle;
}

export function getPanel(): vscode.WebviewPanel | null {
  return state.panel;
}

export function setPanel(panel: vscode.WebviewPanel | null): void {
  state.panel = panel;
}

export function getLiveDisposables(): vscode.Disposable[] {
  return state.liveDisposables;
}

export function setLiveDisposables(disposables: vscode.Disposable[]): void {
  state.liveDisposables = disposables;
}

export function isLiveOn(): boolean {
  return state.liveOn;
}

export function setLiveOn(on: boolean): void {
  state.liveOn = on;
}

export function getStatusBarItem(): vscode.StatusBarItem | null {
  return state.statusBarItem;
}

export function setStatusBarItem(item: vscode.StatusBarItem | null): void {
  state.statusBarItem = item;
}

/**
 * Tear down everything held in module state. Called from `deactivate` so the
 * host can unload us cleanly.
 */
export function resetState(): void {
  for (const d of state.liveDisposables) {
    try {
      d.dispose();
    } catch {
      // Swallow — we're tearing down.
    }
  }
  state.liveDisposables = [];
  if (state.statusBarItem) {
    state.statusBarItem.dispose();
    state.statusBarItem = null;
  }
  if (state.panel) {
    state.panel.dispose();
    state.panel = null;
  }
  state.lastBundle = null;
  state.liveOn = false;
  if (state.buildAbort) {
    try { state.buildAbort.abort(); } catch { /* ignore */ }
    state.buildAbort = null;
  }
  disposeReviewController();
}
