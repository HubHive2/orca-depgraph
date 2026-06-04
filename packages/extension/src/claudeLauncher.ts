/**
 * Shared helpers for running Claude in a VS Code integrated terminal.
 *
 * Two callers today:
 *   - `init.ts`         — seeds the config-refiner prompt
 *   - `review.ts`       — seeds a prompt that asks Claude to address PR comments
 *
 * Each picks its own prompt file path + terminal name; this module owns the
 * `claude` install probe, the missing-CLI fallback UX, and the shell-aware
 * one-liner that pipes the prompt file into the `claude` CLI.
 */

import * as vscode from "vscode";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CLAUDE_DOCS_URL = "https://docs.claude.com/en/docs/claude-code/setup";
const CLAUDE_NPM_PACKAGE = "@anthropic-ai/claude-code";

type ShellKind = "powershell" | "posix" | "unknown";

/**
 * Wrap an arbitrary string as a POSIX single-quoted literal that is safe to
 * embed in a shell command. The only character with meaning inside `'...'` is
 * `'` itself, so we close the quote, emit an escaped quote, and reopen:
 * `'\''`. Everything else (including `$`, backticks, spaces) is inert.
 */
export function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Wrap an arbitrary string as a PowerShell single-quoted literal. Inside
 * `'...'` PowerShell treats everything literally except a `'`, which is
 * escaped by doubling it (`''`).
 */
export function powershellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Inspect the user's default integrated shell (which is what
 * `createTerminal` spawns when we don't override). Only commit to a
 * one-liner if we recognise the shell family — everything else (cmd.exe,
 * fish, nushell, empty/headless) takes the safe fallback path.
 */
function detectShellKind(): ShellKind {
  const shell = vscode.env.shell ?? "";
  const basename = shell.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (/^(pwsh|powershell)(\.exe)?$/.test(basename)) return "powershell";
  if (/^(bash|zsh|sh)(\.exe)?$/.test(basename)) return "posix";
  return "unknown";
}

/**
 * Probe whether `claude` resolves on PATH. `shell: true` is required so that
 * Windows resolves `.cmd`/`.bat` shims (npm-installed global binaries are
 * typically `claude.cmd`). A 5s timeout protects against hangs if a corrupt
 * shim opens an interactive prompt.
 */
export async function isClaudeInstalled(): Promise<boolean> {
  try {
    await execFileAsync("claude", ["--version"], {
      timeout: 5000,
      shell: true,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

let cachedClaudePath: string | null | undefined;

/**
 * Resolve the absolute path to the user's `claude` executable via
 * `where` / `which`. Returns `null` if `claude` isn't on PATH. The
 * result is cached for the lifetime of the extension host — a user
 * who installs Claude mid-session needs to reload the window.
 */
export async function resolveClaudePath(): Promise<string | null> {
  if (cachedClaudePath !== undefined) return cachedClaudePath;
  const cmd = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFileAsync(cmd, ["claude"], {
      timeout: 5000,
      windowsHide: true,
    });
    const firstLine = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s.length > 0);
    cachedClaudePath = firstLine && firstLine.length > 0 ? firstLine : null;
  } catch {
    cachedClaudePath = null;
  }
  return cachedClaudePath;
}

/**
 * Show an install prompt, then either spawn an install terminal (which runs
 * `claude` afterward to trigger the OAuth flow) or open the install docs.
 *
 * `followUpHint` is the next-step message we show after the install terminal
 * starts — different callers want different copy ("click Generate config",
 * "click Ask Claude again", etc.).
 */
export async function handleMissingClaude(
  workspaceRoot: string,
  followUpHint: string,
): Promise<void> {
  const installViaNpm = "Install via npm";
  const openDocs = "Open install docs";

  const choice = await vscode.window.showInformationMessage(
    "Orca: the `claude` CLI isn't on your PATH.",
    {
      modal: true,
      detail: `Install the CLI globally via npm. The install terminal will start \`claude\` afterward so you can complete sign-in. ${followUpHint}`,
    },
    installViaNpm,
    openDocs,
  );

  if (choice === installViaNpm) {
    runClaudeInstaller(workspaceRoot, followUpHint);
    return;
  }
  if (choice === openDocs) {
    await vscode.env.openExternal(vscode.Uri.parse(CLAUDE_DOCS_URL));
    return;
  }
}

function runClaudeInstaller(workspaceRoot: string, followUpHint: string): void {
  const shellKind = detectShellKind();
  const terminal = vscode.window.createTerminal({
    name: "Orca: Install Claude CLI",
    cwd: workspaceRoot,
  });
  terminal.show(false);

  const install = `npm install -g ${CLAUDE_NPM_PACKAGE}`;
  let cmd: string;
  switch (shellKind) {
    case "powershell":
      // `if ($?)` runs `claude` only if the install command succeeded.
      cmd = `${install}; if ($?) { claude }`;
      break;
    case "posix":
      cmd = `${install} && claude`;
      break;
    default:
      cmd = install;
      break;
  }

  terminal.sendText(cmd, true);
  vscode.window.showInformationMessage(
    `Orca: installing Claude CLI. ${followUpHint}`,
  );
}

/**
 * Open a new terminal at `workspaceRoot` and start `claude` with the file at
 * `promptPath` as the initial user message.
 *
 * For known shells we inline the prompt via command substitution so the user
 * lands directly in a Claude session that's already read the instructions.
 * For unknown shells we open the prompt file in an editor tab and start a
 * bare `claude` REPL — the user pastes the prompt themselves.
 *
 * `claude < file` isn't an option: claude expects a TTY on stdin for
 * interactive mode.
 *
 * Returns `false` if the `claude` CLI is missing (the caller has already been
 * given the install UX) — the terminal is not opened in that case.
 */
export async function launchClaudeWithPromptFile(opts: {
  workspaceRoot: string;
  promptPath: string;
  terminalName: string;
  missingCliFollowUp: string;
  pasteHint: string;
}): Promise<boolean> {
  if (!(await isClaudeInstalled())) {
    await handleMissingClaude(opts.workspaceRoot, opts.missingCliFollowUp);
    return false;
  }

  const relPrompt = vscode.workspace
    .asRelativePath(opts.promptPath)
    .replace(/\\/g, "/");

  const shellKind = detectShellKind();
  // Every terminal-launched Claude session bypasses permissions by
  // default — these are user-initiated, hands-off flows (config
  // refiner, PR review response) where mid-stream "are you sure?"
  // prompts defeat the point.
  const flags = "--dangerously-skip-permissions ";

  const terminal = vscode.window.createTerminal({
    name: opts.terminalName,
    cwd: opts.workspaceRoot,
  });
  terminal.show(false);

  if (shellKind === "unknown") {
    const doc = await vscode.workspace.openTextDocument(
      vscode.Uri.file(opts.promptPath),
    );
    await vscode.window.showTextDocument(doc, { preview: false });
    vscode.window.showInformationMessage(
      `Orca: ${opts.pasteHint} ${relPrompt}`,
    );
    terminal.sendText(`claude ${flags}`.trimEnd(), true);
    return true;
  }

  const cmd =
    shellKind === "powershell"
      ? `claude ${flags}"$(Get-Content ${powershellSingleQuote(relPrompt)} -Raw)"`
      : `claude ${flags}"$(cat ${posixSingleQuote(relPrompt)})"`;
  terminal.sendText(cmd, true);
  return true;
}
