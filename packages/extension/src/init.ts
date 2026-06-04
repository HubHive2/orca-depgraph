import * as vscode from "vscode";
import { access } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { orcaInit } from "orca-core";
import { launchClaudeWithPromptFile } from "./claudeLauncher";

const REFINER_FOLLOWUP =
  `Once you're signed in, click "Generate config" again in the Orca sidebar to seed the prompt.`;

export type InitOutcome = "ready" | "generated" | "cancelled";

export interface InitContext {
  workspaceRoot: string;
  configAbsPath: string;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensure a config exists at `configAbsPath`. If it already does, return
 * "ready". Otherwise prompt the user, run the auto-detector, and (depending
 * on the choice) hand off to Claude in a fresh terminal.
 *
 * Returns "generated" if a config now exists, "cancelled" if the user backed
 * out — callers should short-circuit on cancellation.
 */
export async function ensureConfig(ctx: InitContext): Promise<InitOutcome> {
  if (await fileExists(ctx.configAbsPath)) return "ready";

  const generateWithClaude = "Generate with Claude (recommended)";
  const autodetectOnly = "Auto-detect only";

  const choice = await vscode.window.showInformationMessage(
    "Orca: no orca.config.json found in this workspace. Generate one?",
    { modal: true, detail: "Claude can refine the auto-detected config to match your repo's structure. Requires the `claude` CLI on your PATH." },
    generateWithClaude,
    autodetectOnly,
  );

  if (choice === undefined) return "cancelled";

  // orcaInit always writes <cwd>/.orca/depgraph/config.json, so pass the
  // workspace root — passing configAbsPath's dir doubled the segment.
  const result = await orcaInit({ cwd: ctx.workspaceRoot, force: false });

  vscode.window.showInformationMessage(
    `Orca: wrote ${vscode.workspace.asRelativePath(result.configPath)} (${result.detected.length} subtree${result.detected.length === 1 ? "" : "s"} detected).`,
  );

  if (choice === generateWithClaude) {
    await launchClaudeRefiner(ctx.workspaceRoot, result.agentPromptPath);
  } else {
    // Auto-detect only: open the agent instructions so the user can read
    // them and the config so they can refine by hand.
    const promptDoc = await vscode.workspace.openTextDocument(
      vscode.Uri.file(result.agentPromptPath),
    );
    await vscode.window.showTextDocument(promptDoc, { preview: false });
    const configDoc = await vscode.workspace.openTextDocument(
      vscode.Uri.file(result.configPath),
    );
    await vscode.window.showTextDocument(configDoc, {
      preview: false,
      viewColumn: vscode.ViewColumn.Beside,
    });
  }

  return "generated";
}

/**
 * Always-on variant invoked by the explicit `orca.init` command. Refreshes
 * `.orca/depgraph/agent-instructions.md` against the latest template, leaves an
 * existing `orca.config.json` untouched, and launches Claude with the fresh
 * prompt. Use this when the user wants to re-run the refinement flow on an
 * already-configured repo (e.g. after Orca's prompt template changes).
 */
export async function refreshAndLaunchRefiner(ctx: InitContext): Promise<void> {
  const result = await orcaInit({ cwd: ctx.workspaceRoot, force: false });

  const relConfig = vscode.workspace.asRelativePath(result.configPath);
  const relPrompt = vscode.workspace.asRelativePath(result.agentPromptPath);
  const msg = result.configWritten
    ? `Orca: wrote ${relConfig} and refreshed ${relPrompt}.`
    : `Orca: refreshed ${relPrompt} (existing ${relConfig} preserved).`;
  vscode.window.showInformationMessage(msg);

  await launchClaudeRefiner(ctx.workspaceRoot, result.agentPromptPath);
}

async function launchClaudeRefiner(
  workspaceRoot: string,
  agentPromptPath: string,
): Promise<void> {
  await launchClaudeWithPromptFile({
    workspaceRoot,
    promptPath: agentPromptPath,
    terminalName: "Orca: Claude config refiner",
    missingCliFollowUp: REFINER_FOLLOWUP,
    pasteHint:
      "paste the contents of the open prompt into the Claude terminal to refine your config. (Your shell isn't recognised, so the prompt couldn't be seeded automatically.) Prompt path:",
  });
}

export function resolveConfigPath(workspaceRoot: string): string {
  const cfg = vscode.workspace.getConfiguration("orca");
  const configPath = cfg.get<string>("configPath", ".orca/depgraph/config.json");
  return resolvePath(workspaceRoot, configPath);
}
