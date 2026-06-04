/**
 * GitHub CLI (`gh`) install probe + install UX.
 *
 * Several Orca flows shell out to `gh` either directly (issue tracking,
 * PR creation in the Agent feature) or indirectly via the Claude refiner
 * terminal, where Claude reaches for `gh` to read the repo's PR/issue
 * state. When the CLI is missing the user sees "command not found: gh"
 * deep inside an opaque flow with no actionable surface.
 *
 * This module mirrors the `claude` CLI pattern in `claudeLauncher.ts`:
 * probe `gh --version`, and if it fails offer to install via the
 * platform's package manager.
 */

import * as vscode from "vscode";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const GH_DOCS_URL = "https://cli.github.com/";

/**
 * Probe whether `gh` resolves on PATH. `shell: true` is required so that
 * Windows resolves `.cmd`/`.bat` shims (npm/winget shims are typically
 * `gh.cmd`). 5s timeout protects against a corrupt shim opening an
 * interactive prompt.
 */
export async function isGhInstalled(): Promise<boolean> {
  try {
    await execFileAsync("gh", ["--version"], {
      timeout: 5000,
      shell: true,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe `gh` on activation and, if missing, offer to install. Fire-and-
 * forget — never blocks activation, never throws into the caller. The
 * prompt is non-modal: the user can keep working with Orca without `gh`,
 * but flows that depend on it (Agent PR creation, Claude refiner reading
 * issues) will fail until it's installed.
 *
 * Re-runs on every activation: if `gh` is still missing after a reload,
 * the user gets the prompt again — same behaviour as the `claude` CLI
 * check. There's intentionally no "don't ask again" persistence: the
 * cost of one info message at startup is low, and a stale dismissal
 * leaves the user without a path back to the installer if they change
 * their mind.
 */
export function checkGhOnStartup(workspaceRoot: string | null): void {
  void (async () => {
    if (await isGhInstalled()) return;
    await promptInstallGh(workspaceRoot);
  })();
}

async function promptInstallGh(workspaceRoot: string | null): Promise<void> {
  const install = installLabelForPlatform();
  const openDocs = "Open install docs";

  const choice = await vscode.window.showInformationMessage(
    "Orca: the `gh` GitHub CLI isn't on your PATH.",
    {
      detail:
        "Some Orca flows (Agent PR creation, the Claude config refiner reading repo state) shell out to `gh`. Install it now to avoid `command not found: gh` later.",
    },
    install,
    openDocs,
  );

  if (choice === install) {
    runInstaller(workspaceRoot);
    return;
  }
  if (choice === openDocs) {
    await vscode.env.openExternal(vscode.Uri.parse(GH_DOCS_URL));
    return;
  }
}

function installLabelForPlatform(): string {
  switch (process.platform) {
    case "win32":
      return "Install via winget";
    case "darwin":
      return "Install via Homebrew";
    default:
      return "Open install docs";
  }
}

function runInstaller(workspaceRoot: string | null): void {
  const cmd = installerCommandForPlatform();
  if (cmd === null) {
    // No reliable single-line installer for this platform — fall back
    // to the docs page.
    void vscode.env.openExternal(vscode.Uri.parse(GH_DOCS_URL));
    return;
  }
  const terminal = vscode.window.createTerminal({
    name: "Orca: Install GitHub CLI",
    ...(workspaceRoot ? { cwd: workspaceRoot } : {}),
  });
  terminal.show(false);
  terminal.sendText(cmd, true);
  vscode.window.showInformationMessage(
    "Orca: installing the `gh` CLI. After the install finishes, reload the VS Code window so `gh` is picked up on PATH.",
  );
}

function installerCommandForPlatform(): string | null {
  switch (process.platform) {
    case "win32":
      // `winget` ships with Windows 11 and recent Windows 10 builds.
      // `--accept-source-agreements --accept-package-agreements` skips
      // the interactive license prompts that would otherwise hang the
      // unattended terminal.
      return "winget install --id GitHub.cli --accept-source-agreements --accept-package-agreements";
    case "darwin":
      return "brew install gh";
    default:
      return null;
  }
}
