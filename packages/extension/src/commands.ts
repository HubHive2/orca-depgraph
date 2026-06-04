/**
 * Command handlers for the four extension commands.
 *
 * Each handler is wrapped at the top level in a try/catch that surfaces errors
 * via `showErrorMessage`. Long-running work (build) is reported through a
 * cancellable notification-style progress UI; cancellation is plumbed into the
 * core via an `AbortSignal`.
 */

import * as vscode from "vscode";
import { resolve as resolvePath } from "node:path";
import { writeFile, access } from "node:fs/promises";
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
  ProgressEvent,
} from "orca-core";
import {
  getLastBundle,
  setLastBundle,
  takeBuildAbort,
  clearBuildAbort,
} from "./state";
import { openOrRevealPanel } from "./webview";
import { toggleLiveMode } from "./watcher";
import { ensureConfig, refreshAndLaunchRefiner } from "./init";
import { getReviewController } from "./review";
import type { OpenPr, RepoRef } from "./github";
import { fetchPrRefs, hasRef, mergeBase } from "./gitHelpers";
import { log, showLog } from "./log";

const STARTER_CONFIG = `{
  "subtrees": []
}
`;

/**
 * Resolve the active workspace folder, or throw if there is none. The
 * extension only operates against the first workspace folder; multi-root
 * workspaces fall outside the current scope.
 */
function requireWorkspaceFolder(): vscode.WorkspaceFolder {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    throw new Error("no workspace folder open");
  }
  // Non-null assertion is safe because we just checked length.
  const first = folders[0];
  if (!first) throw new Error("no workspace folder open");
  return first;
}

interface ResolvedSettings {
  configAbsPath: string;
  base: GitRef;
  head: GitRef;
  debounceMs: number;
}

function readSettings(workspaceRoot: string): ResolvedSettings {
  const cfg = vscode.workspace.getConfiguration("orca");
  const configPath = cfg.get<string>("configPath", ".orca/depgraph/config.json");
  const baseRef = cfg.get<string>("baseRef", "main");
  const headRef = cfg.get<string>("headRef", "WORKDIR");
  const debounceMs = cfg.get<number>("live.debounceMs", 500);
  return {
    configAbsPath: resolvePath(workspaceRoot, configPath),
    base: baseRef,
    head: headRef === WORKDIR_REF ? WORKDIR_REF : headRef,
    debounceMs,
  };
}

/**
 * Try to load the config. On failure, prompt the user with a button to open
 * or create a starter config file. Returns null if the user dismisses or the
 * config remains unavailable.
 */
async function loadConfigWithRecovery(
  configAbsPath: string,
): Promise<OrcaConfig | null> {
  try {
    return await loadConfig(configAbsPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const choice = await vscode.window.showErrorMessage(
      `Orca: ${message}`,
      "Open config",
    );
    if (choice === "Open config") {
      await openOrCreateConfig(configAbsPath);
    }
    return null;
  }
}

async function openOrCreateConfig(configAbsPath: string): Promise<void> {
  const uri = vscode.Uri.file(configAbsPath);
  let exists = true;
  try {
    await access(configAbsPath);
  } catch {
    exists = false;
  }
  if (!exists) {
    await writeFile(configAbsPath, STARTER_CONFIG, "utf8");
  }
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
}

/**
 * Build the bundle with a cancellable progress notification. Stores the
 * result in module state and returns it.
 */
async function runBuild(): Promise<OrcaBundle | null> {
  const folder = requireWorkspaceFolder();
  const workspaceRoot = folder.uri.fsPath;
  const settings = readSettings(workspaceRoot);

  const outcome = await ensureConfig({
    workspaceRoot,
    configAbsPath: settings.configAbsPath,
  });
  if (outcome === "cancelled") return null;
  if (outcome === "generated") {
    // Config was just freshly written; the user is likely still refining it
    // (whether in Claude or by hand). Don't auto-build over the top of that.
    return null;
  }

  const config = await loadConfigWithRecovery(settings.configAbsPath);
  if (!config) return null;

  return await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Building Orca graph...",
      cancellable: true,
    },
    async (progress, token) => {
      const controller = takeBuildAbort();
      const cancelSub = token.onCancellationRequested(() => {
        controller.abort();
      });

      let lastFraction = 0;
      const onProgress = (event: ProgressEvent): void => {
        const phase = event.subtree
          ? `${event.phase} · ${event.subtree}`
          : event.phase;
        const message = `${phase}: ${event.message}`;
        log(message);
        if (typeof event.progress === "number") {
          const fraction = Math.max(0, Math.min(1, event.progress));
          const increment = Math.max(0, (fraction - lastFraction) * 100);
          lastFraction = fraction;
          progress.report({ message, increment });
        } else {
          progress.report({ message });
        }
      };

      const options: BuildOptions = {
        config,
        cwd: workspaceRoot,
        base: settings.base,
        head: settings.head,
        onProgress,
        signal: controller.signal,
      };

      try {
        const bundle = await buildBundle(options);
        setLastBundle(bundle);
        const fileCount = countFiles(bundle);
        vscode.window.showInformationMessage(
          `Orca: built ${fileCount} file${fileCount === 1 ? "" : "s"}.`,
        );
        return bundle;
      } finally {
        cancelSub.dispose();
        clearBuildAbort(controller);
      }
    },
  );
}

function countFiles(bundle: OrcaBundle): number {
  let total = 0;
  for (const subtree of Object.values(bundle.subtrees)) {
    total += subtree.file.nodes.length;
  }
  return total;
}

/**
 * `orca.build` — build the bundle, store it, surface a notification.
 */
export async function buildCommand(): Promise<void> {
  try {
    await runBuild();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Orca: ${message}`);
  }
}

/**
 * `orca.show` — reveal the viewer with the most recent bundle, building
 * one first if none exists in state.
 */
export async function showCommand(
  context: vscode.ExtensionContext,
): Promise<void> {
  try {
    let bundle = getLastBundle();
    if (!bundle) {
      const built = await runBuild();
      if (!built) return;
      bundle = built;
    }
    await openOrRevealPanel(context, bundle);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Orca: ${message}`);
  }
}

/**
 * `orca.buildAndShow` — build then immediately reveal the viewer.
 */
export async function buildAndShowCommand(
  context: vscode.ExtensionContext,
): Promise<void> {
  try {
    const bundle = await runBuild();
    if (!bundle) return;
    await openOrRevealPanel(context, bundle);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Orca: ${message}`);
  }
}

/**
 * `orca.toggleLive` — flip live mode on/off. Live mode itself lives in
 * watcher.ts; this handler is just the entry point.
 */
export async function toggleLiveCommand(
  context: vscode.ExtensionContext,
): Promise<void> {
  try {
    await toggleLiveMode(context);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Orca: ${message}`);
  }
}

/**
 * `orca.init` — explicitly run the config bootstrap prompt. Always refreshes
 * the agent instructions file and launches Claude, whether or not a config
 * already exists; unlike the auto-flow in `ensureConfig` this does not
 * short-circuit on an existing config.
 */
export async function initCommand(): Promise<void> {
  try {
    const folder = requireWorkspaceFolder();
    const settings = readSettings(folder.uri.fsPath);
    await refreshAndLaunchRefiner({
      workspaceRoot: folder.uri.fsPath,
      configAbsPath: settings.configAbsPath,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Orca: ${message}`);
  }
}

/**
 * `orca.rebuild` — alias of `buildAndShow` used by the launcher view's title
 * bar refresh button.
 */
export async function rebuildCommand(
  context: vscode.ExtensionContext,
): Promise<void> {
  await buildAndShowCommand(context);
}

/**
 * Build the bundle against an explicit base + head (PR-mode or branch-mode).
 * Re-uses the same progress UI and config recovery as `runBuild`.
 */
async function runBuildForRefs(
  base: GitRef,
  head: GitRef,
): Promise<OrcaBundle | null> {
  const folder = requireWorkspaceFolder();
  const workspaceRoot = folder.uri.fsPath;
  const settings = readSettings(workspaceRoot);

  const outcome = await ensureConfig({
    workspaceRoot,
    configAbsPath: settings.configAbsPath,
  });
  if (outcome === "cancelled") return null;
  if (outcome === "generated") return null;

  const config = await loadConfigWithRecovery(settings.configAbsPath);
  if (!config) return null;

  return await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Building Orca graph...",
      cancellable: true,
    },
    async (progress, token) => {
      const controller = takeBuildAbort();
      const cancelSub = token.onCancellationRequested(() => controller.abort());
      let lastFraction = 0;
      const onProgress = (event: ProgressEvent): void => {
        const phase = event.subtree
          ? `${event.phase} · ${event.subtree}`
          : event.phase;
        const message = `${phase}: ${event.message}`;
        log(message);
        if (typeof event.progress === "number") {
          const fraction = Math.max(0, Math.min(1, event.progress));
          const increment = Math.max(0, (fraction - lastFraction) * 100);
          lastFraction = fraction;
          progress.report({ message, increment });
        } else {
          progress.report({ message });
        }
      };
      const options: BuildOptions = {
        config,
        cwd: workspaceRoot,
        base,
        head,
        onProgress,
        signal: controller.signal,
      };
      try {
        const bundle = await buildBundle(options);
        setLastBundle(bundle);
        return bundle;
      } finally {
        cancelSub.dispose();
        clearBuildAbort(controller);
      }
    },
  );
}

/**
 * Public entry point for the launcher's PR-mode flow. Auto-fetches the PR's
 * refs (so the graph works even when the head branch isn't checked out),
 * builds the graph, then starts the review controller which layers in
 * comments and starts polling.
 */
export async function buildAndShowForPr(
  _context: vscode.ExtensionContext,
  repo: RepoRef,
  pr: OpenPr,
): Promise<void> {
  showLog();
  log(
    `PR #${pr.number} "${pr.title}" — base=${pr.baseSha.slice(0, 8)} head=${pr.headSha.slice(0, 8)}`,
  );
  try {
    const folder = requireWorkspaceFolder();
    const cwd = folder.uri.fsPath;
    // Use SHAs as the build refs. Branch names from `pr.headRef` only exist
    // locally when the user has actually checked the branch out — fine for
    // their own PRs, fatal for everyone else's even when the commit objects
    // are already in the local store. SHAs always resolve when present.
    let baseRef: string = pr.baseSha;
    let headRef: string = pr.headSha;
    const headPresent = await hasRef(cwd, pr.headSha);
    const basePresent = await hasRef(cwd, pr.baseSha);
    if (!headPresent || !basePresent) {
      const fetched = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Orca: fetching PR #${pr.number}…`,
        },
        () =>
          fetchPrRefs({
            cwd,
            prNumber: pr.number,
            baseRef: pr.baseRef,
            baseSha: pr.baseSha,
            headSha: pr.headSha,
          }),
      );
      // The API-reported SHAs can lag the actual branch tips by a commit; fall
      // back to the just-fetched local refs whenever the exact SHA still isn't
      // present, so the build never runs against a missing object.
      if (!(await hasRef(cwd, headRef))) headRef = fetched.headRef;
      if (!(await hasRef(cwd, baseRef))) baseRef = fetched.baseRef;
    }
    // Diff the PR against where it branched off its base branch (the merge
    // base), not the base branch's current tip. Otherwise unrelated commits
    // that landed on the base after the PR diverged show up as part of the
    // PR's graph diff. Falls back to the base ref if there's no merge base.
    const base = (await mergeBase(cwd, baseRef, headRef)) ?? baseRef;
    const bundle = await runBuildForRefs(base, headRef);
    if (!bundle) {
      log(`PR #${pr.number}: build returned null (cancelled or config-bootstrap path)`);
      return;
    }
    log(`PR #${pr.number}: build complete, starting review controller`);
    await openOrRevealPanel(_context, bundle);
    await getReviewController().start(repo, pr);
    log(`PR #${pr.number}: review controller started`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`PR #${pr.number}: error — ${message}`);
    vscode.window.showErrorMessage(`Orca: ${message}`);
  }
}

/**
 * Public entry point for the launcher's Branch-mode flow. View-only; no
 * review controller is started.
 */
export async function buildAndShowForBranches(
  context: vscode.ExtensionContext,
  base: string,
  head: string,
): Promise<void> {
  try {
    await getReviewController().stop();
    const bundle = await runBuildForRefs(base, head);
    if (!bundle) return;
    await openOrRevealPanel(context, bundle);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Orca: ${message}`);
  }
}
