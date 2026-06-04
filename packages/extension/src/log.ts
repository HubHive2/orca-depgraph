/**
 * Single shared output channel for Orca diagnostics.
 *
 * The "PR mode build hangs" symptom we kept hitting was effectively a
 * black box: progress notifications stick on the last message, the
 * extension host is hard to attach to, and there's no signal about
 * whether a git child even returned. This channel exists so the build
 * pipeline can leave a breadcrumb at every git-spawn boundary; users
 * can `View → Output → Orca` to see exactly where things stuck.
 */

import * as vscode from "vscode";

let channel: vscode.OutputChannel | null = null;

export function log(message: string): void {
  if (!channel) channel = vscode.window.createOutputChannel("Orca");
  const ts = new Date().toISOString().slice(11, 23);
  channel.appendLine(`[${ts}] ${message}`);
}

export function showLog(): void {
  if (!channel) channel = vscode.window.createOutputChannel("Orca");
  channel.show(true);
}
