/**
 * Live mode: file watcher + trailing-edge debounce + silent rebuild.
 *
 * When live mode is on we watch every file matching the union of configured
 * subtree extensions and, on a configurable debounce, silently rebuild the
 * bundle. If the viewer panel is open we push the new bundle to it via
 * postMessage; otherwise we keep the result in state so a subsequent `show`
 * picks it up.
 *
 * Toggling live mode is idempotent: a second call tears the watcher down.
 */

import * as vscode from "vscode";
import { resolve as resolvePath } from "node:path";
import {
  buildBundle,
  loadConfig,
  WORKDIR_REF,
} from "orca-core";
import type {
  BuildOptions,
  OrcaBundle,
  OrcaConfig,
  GitRef,
} from "orca-core";
import {
  getLiveDisposables,
  getStatusBarItem,
  isLiveOn,
  setLastBundle,
  setLiveDisposables,
  setLiveOn,
  setStatusBarItem,
} from "./state";
import { postBundleUpdate } from "./webview";

/** Default extension list when a subtree omits `extensions`. */
const DEFAULT_EXTENSIONS = ["ts", "tsx", "js", "jsx", "go", "dart", "py"];

interface LiveSettings {
  workspaceRoot: string;
  configAbsPath: string;
  base: GitRef;
  head: GitRef;
  debounceMs: number;
}

function readLiveSettings(): LiveSettings {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    throw new Error("no workspace folder open");
  }
  const first = folders[0];
  if (!first) throw new Error("no workspace folder open");
  const workspaceRoot = first.uri.fsPath;

  const cfg = vscode.workspace.getConfiguration("orca");
  const configPath = cfg.get<string>("configPath", ".orca/depgraph/config.json");
  const baseRef = cfg.get<string>("baseRef", "main");
  const headRef = cfg.get<string>("headRef", "WORKDIR");
  const debounceMs = cfg.get<number>("live.debounceMs", 500);

  return {
    workspaceRoot,
    configAbsPath: resolvePath(workspaceRoot, configPath),
    base: baseRef,
    head: headRef === WORKDIR_REF ? WORKDIR_REF : headRef,
    debounceMs,
  };
}

/**
 * Build a glob pattern matching every extension referenced by any subtree.
 * Falls back to a sensible default if the config supplies no extensions
 * explicitly.
 */
function buildExtensionGlob(config: OrcaConfig): string {
  const exts = new Set<string>();
  for (const subtree of config.subtrees) {
    if (subtree.extensions && subtree.extensions.length > 0) {
      for (const e of subtree.extensions) {
        exts.add(normaliseExt(e));
      }
    }
  }
  if (exts.size === 0) {
    for (const e of DEFAULT_EXTENSIONS) exts.add(e);
  }
  const list = [...exts].join(",");
  return `**/*.{${list}}`;
}

function normaliseExt(ext: string): string {
  return ext.replace(/^\./, "");
}

/**
 * Toggle live mode. Idempotent. When transitioning to "on" we install a
 * file-system watcher; when transitioning to "off" we dispose everything we
 * installed for live mode.
 */
export async function toggleLiveMode(
  context: vscode.ExtensionContext,
): Promise<void> {
  if (isLiveOn()) {
    teardownLive();
    vscode.window.showInformationMessage("Orca: live mode off.");
    return;
  }
  await startLive(context);
}

async function startLive(context: vscode.ExtensionContext): Promise<void> {
  const settings = readLiveSettings();

  let config: OrcaConfig;
  try {
    config = await loadConfig(settings.configAbsPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`live mode requires a valid config (${message})`);
  }

  const glob = buildExtensionGlob(config);
  const watcher = vscode.workspace.createFileSystemWatcher(glob);

  let pending: ReturnType<typeof setTimeout> | null = null;

  const scheduleRebuild = (): void => {
    // Trailing-edge debounce: cancel any pending rebuild and queue a fresh
    // one. The last event in a burst wins.
    if (pending) clearTimeout(pending);
    pending = setTimeout(() => {
      pending = null;
      void rebuildSilently(settings, config).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Orca (live): ${message}`);
      });
    }, settings.debounceMs);
  };

  const onAnyChange = (): void => {
    scheduleRebuild();
  };

  const subs: vscode.Disposable[] = [
    watcher,
    watcher.onDidCreate(onAnyChange),
    watcher.onDidChange(onAnyChange),
    watcher.onDidDelete(onAnyChange),
    {
      dispose: () => {
        if (pending) {
          clearTimeout(pending);
          pending = null;
        }
      },
    },
  ];

  for (const s of subs) context.subscriptions.push(s);
  setLiveDisposables(subs);
  setLiveOn(true);
  ensureStatusBar().show();
  vscode.window.showInformationMessage("Orca: live mode on.");
}

function teardownLive(): void {
  for (const d of getLiveDisposables()) {
    try {
      d.dispose();
    } catch {
      // Swallow — we're tearing down.
    }
  }
  setLiveDisposables([]);
  setLiveOn(false);
  const bar = getStatusBarItem();
  if (bar) bar.hide();
}

function ensureStatusBar(): vscode.StatusBarItem {
  const existing = getStatusBarItem();
  if (existing) return existing;
  const item = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  item.text = "$(pulse) Orca: Live";
  item.tooltip = "Orca live mode is on — click to toggle off.";
  item.command = "orca.toggleLive";
  setStatusBarItem(item);
  return item;
}

/**
 * Rebuild the bundle without showing progress UI. Failures bubble out to the
 * caller so they can show a single error toast rather than per-phase chatter.
 */
async function rebuildSilently(
  settings: LiveSettings,
  config: OrcaConfig,
): Promise<void> {
  const options: BuildOptions = {
    config,
    cwd: settings.workspaceRoot,
    base: settings.base,
    head: settings.head,
  };
  const bundle: OrcaBundle = await buildBundle(options);
  setLastBundle(bundle);
  postBundleUpdate(bundle);
}
