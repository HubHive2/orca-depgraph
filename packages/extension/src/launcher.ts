import * as vscode from "vscode";
import { getLastBundle, isLiveOn } from "./state";
import { resolveConfigPath } from "./init";
import { GitHubClient } from "./github";
import type { OpenPr, PrDetail, PrReviewer, RepoRef } from "./github";
import {
  currentBranch,
  detectGitHubRepo,
  listAllBranches,
} from "./gitHelpers";
import { buildAndShowForBranches, buildAndShowForPr } from "./commands";

export const LAUNCHER_VIEW_ID = "orca.launcher";

interface LauncherState {
  repo: RepoRef | null;
  branch: string | null;
  prs: OpenPr[];
  prsLoading: boolean;
  prsError: string | null;
  branches: Array<{ name: string; isRemote: boolean }>;
  mode: "pr" | "branches";
  selectedPrNumber: number | null;
  sourceBranch: string | null;
  diffBranch: string | null;
  prDetail: PrDetail | null;
  prDetailFor: number | null;
  prDetailLoading: boolean;
}

/**
 * Sidebar "launcher" view for Orca. Hosts the PR/Branch mode picker (top of
 * panel) plus the original status panel + action buttons.
 *
 * Mode flow:
 *   - On first reveal, detect the workspace's GitHub remote + current branch.
 *   - List open PRs (best-effort; failures collapse to "no PRs available").
 *   - Auto-select the PR whose head matches the current branch, if any.
 *   - User picks a PR (commenting enabled) or two branches (view-only) and
 *     clicks "Open viewer", which kicks off the appropriate build flow.
 */
export class LauncherViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | null = null;
  private didAutoOpen = false;
  private github = new GitHubClient();
  private state: LauncherState = {
    repo: null,
    branch: null,
    prs: [],
    prsLoading: false,
    prsError: null,
    branches: [],
    mode: "pr",
    selectedPrNumber: null,
    sourceBranch: null,
    diffBranch: null,
    prDetail: null,
    prDetailFor: null,
    prDetailLoading: false,
  };

  constructor(private readonly context: vscode.ExtensionContext) {}

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _resolveContext: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      // This view loads no local resources (it never calls asWebviewUri); its
      // CSP only allows https:/data: images. Keep the resource roots empty so a
      // compromised webview can't read from the extension install dir.
      localResourceRoots: [],
    };

    webviewView.webview.html = this.renderHtml();

    webviewView.webview.onDidReceiveMessage(
      (msg: unknown) => {
        this.handleMessage(msg).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`Orca: ${message}`);
        });
      },
      undefined,
      this.context.subscriptions,
    );

    webviewView.onDidChangeVisibility(
      () => {
        if (webviewView.visible) {
          this.refresh();
          if (this.didAutoOpen) {
            // Subsequent reveals just re-show the viewer panel if it was closed.
            void vscode.commands.executeCommand("orca.show");
          }
        }
      },
      undefined,
      this.context.subscriptions,
    );

    // Discover PRs first, then decide auto-open mode. Without this, the
    // launcher kicks off a slow WORKDIR build (which on Windows + a large
    // Flutter subtree can take 20s+) before the user's PR selection has
    // even loaded — and a second build queues on top.
    void this.firstReveal();
  }

  /**
   * First-reveal flow: list PRs, then decide whether to auto-open into PR
   * mode (fast — ref to ref) or fall back to the legacy WORKDIR build.
   */
  private async firstReveal(): Promise<void> {
    if (this.didAutoOpen) return;
    this.didAutoOpen = true;
    await this.discoverRepoAndPrs();
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    const branch = this.state.branch;
    const matched = branch
      ? this.state.prs.find((p) => p.headRef === branch)
      : undefined;
    if (matched && this.state.repo) {
      await buildAndShowForPr(this.context, this.state.repo, matched);
      this.refresh();
      return;
    }
    if (this.state.prs.length > 0) {
      // Surface the picker but don't auto-build — the user will pick a PR.
      this.refresh();
      return;
    }
    // No PRs (or no GitHub remote): preserve the original behavior.
    void vscode.commands.executeCommand("orca.buildAndShow").then(
      () => this.refresh(),
      () => this.refresh(),
    );
  }

  refresh(): void {
    if (!this.view) return;
    this.view.webview.html = this.renderHtml();
  }

  /**
   * Best-effort discovery: read the git remote, the current branch, list
   * open PRs. Failures are non-fatal — the view falls back to the legacy
   * "no review state" rendering.
   */
  private async discoverRepoAndPrs(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    // Force a fresh detail fetch on the next ensurePrDetail() — the user
    // hits refresh expecting reviewer/diff-stat state to update too.
    this.state.prDetail = null;
    this.state.prDetailFor = null;
    const cwd = folder.uri.fsPath;
    const [repo, branch, branches] = await Promise.all([
      detectGitHubRepo(cwd),
      currentBranch(cwd),
      listAllBranches(cwd),
    ]);
    this.state.repo = repo;
    this.state.branch = branch;
    this.state.branches = branches.map((b) => ({
      name: b.name,
      isRemote: b.isRemote,
    }));
    this.state.sourceBranch = branch ?? branches[0]?.name ?? null;
    // Prefer a real default branch, but never fall back to a hardcoded "main"
    // that may not exist — that surfaces as an "unknown revision 'main'" git
    // error at build time. Pick any existing branch other than the source.
    const preferredBase =
      branches.find((b) => b.name === "main" || b.name === "origin/main") ??
      branches.find((b) => b.name === "master" || b.name === "origin/master") ??
      branches.find((b) => b.name !== this.state.sourceBranch) ??
      branches[0];
    this.state.diffBranch = preferredBase?.name ?? null;

    if (!repo) {
      this.state.prsError = "No GitHub remote — branch mode only.";
      this.refresh();
      return;
    }
    this.state.prsLoading = true;
    this.refresh();
    try {
      const prs = await this.github.listOpenPrs(repo);
      this.state.prs = prs;
      this.state.prsError = null;
      // Auto-select the PR matching the current branch.
      if (branch) {
        const match = prs.find((p) => p.headRef === branch);
        if (match) this.state.selectedPrNumber = match.number;
      }
      if (this.state.selectedPrNumber === null && prs.length > 0) {
        this.state.selectedPrNumber = prs[0]!.number;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.state.prsError = message;
    } finally {
      this.state.prsLoading = false;
      this.refresh();
      void this.ensurePrDetail();
    }
  }

  /**
   * Fetch the rich PR detail (diff stats + reviewers) for the currently
   * selected PR. Cached per-PR so switching back is instant. Safe to call
   * repeatedly; only the latest-selected number's result is applied.
   */
  private async ensurePrDetail(): Promise<void> {
    const { repo, selectedPrNumber } = this.state;
    if (!repo || selectedPrNumber === null) {
      this.state.prDetail = null;
      this.state.prDetailFor = null;
      this.state.prDetailLoading = false;
      return;
    }
    if (
      this.state.prDetailFor === selectedPrNumber &&
      this.state.prDetail
    ) {
      return; // cached
    }
    this.state.prDetail = null;
    this.state.prDetailFor = selectedPrNumber;
    this.state.prDetailLoading = true;
    this.refresh();
    try {
      const detail = await this.github.fetchPrDetail(repo, selectedPrNumber);
      // Race guard: discard if the user has switched PRs while we waited.
      if (this.state.selectedPrNumber !== selectedPrNumber) return;
      this.state.prDetail = detail;
    } catch {
      if (this.state.selectedPrNumber === selectedPrNumber) {
        this.state.prDetail = null;
      }
    } finally {
      if (this.state.selectedPrNumber === selectedPrNumber) {
        this.state.prDetailLoading = false;
      }
      this.refresh();
    }
  }

  private async handleMessage(msg: unknown): Promise<void> {
    if (typeof msg !== "object" || msg === null) return;
    const m = msg as Record<string, unknown>;
    switch (m["type"]) {
      case "rebuild":
        await vscode.commands.executeCommand("orca.buildAndShow");
        this.refresh();
        return;
      case "show":
        await vscode.commands.executeCommand("orca.show");
        return;
      case "toggleLive":
        await vscode.commands.executeCommand("orca.toggleLive");
        this.refresh();
        return;
      case "openConfig":
        await this.openConfig();
        return;
      case "init":
        await vscode.commands.executeCommand("orca.init");
        this.refresh();
        return;
      case "setMode":
        if (m["mode"] === "pr" || m["mode"] === "branches") {
          this.state.mode = m["mode"];
          this.refresh();
        }
        return;
      case "selectPr":
        if (typeof m["prNumber"] === "number") {
          this.state.selectedPrNumber = m["prNumber"];
          this.refresh();
          // Selecting a PR is the user signal "I want to review THIS" —
          // kick off the rebuild + comment fetch immediately rather than
          // forcing them to click a separate button. The detail fetch runs
          // in parallel so the info card populates while the build runs.
          void this.ensurePrDetail();
          await this.openSelected();
          this.refresh();
        }
        return;
      case "selectSourceBranch":
        if (typeof m["branch"] === "string") {
          this.state.sourceBranch = m["branch"];
          this.refresh();
        }
        return;
      case "selectDiffBranch":
        if (typeof m["branch"] === "string") {
          this.state.diffBranch = m["branch"];
          this.refresh();
        }
        return;
      case "refreshPrs":
        await this.discoverRepoAndPrs();
        return;
      case "openSelected":
        await this.openSelected();
        this.refresh();
        return;
      case "approvePr":
        await this.approveSelectedPr();
        return;
    }
  }

  /**
   * Submit an APPROVE review on the selected PR. Confirms via a modal first
   * (approving is an outward-facing action), optionally collects an approval
   * comment, then refreshes the reviewer state so the info card reflects it.
   */
  private async approveSelectedPr(): Promise<void> {
    const { repo, selectedPrNumber } = this.state;
    if (!repo || selectedPrNumber === null) {
      vscode.window.showWarningMessage("Orca: select a PR to approve.");
      return;
    }
    const pr = this.state.prs.find((p) => p.number === selectedPrNumber);
    const label = pr ? `#${pr.number} — ${pr.title}` : `#${selectedPrNumber}`;
    const WITH_COMMENT = "Approve with comment…";
    const choice = await vscode.window.showWarningMessage(
      `Approve PR ${label}?`,
      { modal: true },
      "Approve",
      WITH_COMMENT,
    );
    if (choice !== "Approve" && choice !== WITH_COMMENT) return;
    let body: string | undefined;
    if (choice === WITH_COMMENT) {
      body = await vscode.window.showInputBox({
        prompt: "Approval comment (optional)",
        placeHolder: "LGTM",
      });
      if (body === undefined) return; // cancelled the input box
    }
    try {
      await this.github.approvePr({ repo, prNumber: selectedPrNumber, body });
      vscode.window.showInformationMessage(`Orca: approved PR ${label}.`);
      // Force a fresh detail fetch so the reviewer chips show the approval.
      this.state.prDetail = null;
      this.state.prDetailFor = null;
      await this.ensurePrDetail();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Orca: ${message}`);
    }
  }

  private async openSelected(): Promise<void> {
    if (this.state.mode === "pr") {
      if (!this.state.repo || this.state.selectedPrNumber === null) {
        vscode.window.showWarningMessage(
          "Orca: select a PR before opening the viewer.",
        );
        return;
      }
      const pr = this.state.prs.find(
        (p) => p.number === this.state.selectedPrNumber,
      );
      if (!pr) return;
      await buildAndShowForPr(this.context, this.state.repo, pr);
      return;
    }
    if (!this.state.sourceBranch || !this.state.diffBranch) {
      vscode.window.showWarningMessage(
        "Orca: pick both a source and a diff branch.",
      );
      return;
    }
    await buildAndShowForBranches(
      this.context,
      this.state.diffBranch,
      this.state.sourceBranch,
    );
  }

  private async openConfig(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      vscode.window.showErrorMessage("Orca: no workspace folder open.");
      return;
    }
    const configAbsPath = resolveConfigPath(folder.uri.fsPath);
    const uri = vscode.Uri.file(configAbsPath);
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Orca: ${message}`);
    }
  }

  private renderPrInfoCard(pr: OpenPr): string {
    const detail =
      this.state.prDetailFor === pr.number ? this.state.prDetail : null;
    const loading =
      this.state.prDetailLoading && this.state.prDetailFor === pr.number;

    const author = detail?.authorLogin ?? pr.author;
    const avatarUrl = detail?.authorAvatarUrl ?? null;
    const createdAt = detail?.createdAt ?? null;
    const updatedAt = detail?.updatedAt ?? pr.updatedAt;

    const whoLine = `
      <div class="who">
        ${
          avatarUrl
            ? `<img class="avatar" src="${escapeHtml(avatarUrl)}" alt="" />`
            : ""
        }
        <span class="name">${escapeHtml(author)}</span>
        <span class="meta">
          ${createdAt ? `opened ${escapeHtml(humanAgo(createdAt))}` : ""}
          ${createdAt && updatedAt ? " · " : ""}
          ${updatedAt ? `updated ${escapeHtml(humanAgo(updatedAt))}` : ""}
        </span>
      </div>`;

    const stats = detail
      ? `<div class="stats">
          <span class="add">+${detail.additions}</span>
          <span class="del">−${detail.deletions}</span>
          <span class="sep">·</span>
          ${detail.changedFiles} file${detail.changedFiles === 1 ? "" : "s"}
        </div>`
      : loading
        ? `<div class="stats loading">loading diff stats…</div>`
        : "";

    const reviewers = detail
      ? detail.reviewers.length === 0
        ? `<div class="reviewers-empty">No reviewers yet</div>`
        : `<div class="reviewers">${detail.reviewers
            .map((r) => renderReviewerChip(r))
            .join("")}</div>`
      : loading
        ? `<div class="reviewers loading">loading reviewers…</div>`
        : "";

    return `<div class="pr-info">${whoLine}${stats}${reviewers}</div>`;
  }

  private renderHtml(): string {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const configRel = vscode.workspace.getConfiguration("orca").get<string>(
      "configPath",
      ".orca/depgraph/config.json",
    );

    const bundle = getLastBundle();
    const live = isLiveOn();
    const fileCount = bundle
      ? Object.values(bundle.subtrees).reduce(
          (sum, s) => sum + s.file.nodes.length,
          0,
        )
      : 0;
    const subtreeCount = bundle ? Object.keys(bundle.subtrees).length : 0;

    const status = folder
      ? bundle
        ? `<div class="ok">${subtreeCount} subtree${subtreeCount === 1 ? "" : "s"} · ${fileCount} file${fileCount === 1 ? "" : "s"}</div>`
        : `<div class="muted">No graph built yet.</div>`
      : `<div class="warn">No workspace folder open.</div>`;

    const modeTab = (key: "pr" | "branches", label: string) =>
      `<span class="tab ${this.state.mode === key ? "active" : ""}" data-mode="${key}">${label}</span>`;

    const prOptions = this.state.prs
      .map(
        (p) =>
          `<option value="${p.number}" ${
            p.number === this.state.selectedPrNumber ? "selected" : ""
          }>#${p.number} · ${escapeHtml(truncate(p.title, 56))}${p.draft ? " (draft)" : ""}</option>`,
      )
      .join("");

    const selectedPr = this.state.prs.find(
      (p) => p.number === this.state.selectedPrNumber,
    );
    const prInfoCard = selectedPr
      ? this.renderPrInfoCard(selectedPr)
      : "";

    const prPanel = `
      <div class="row">
        <h3>Pull request</h3>
        ${
          this.state.prsLoading
            ? `<div class="muted">Loading PRs…</div>`
            : this.state.prsError
              ? `<div class="warn">${escapeHtml(this.state.prsError)}</div>`
              : this.state.prs.length === 0
                ? `<div class="muted">No open PRs.</div>`
                : `<select id="pr-select" style="width:100%;">${prOptions}</select>
                   ${prInfoCard}
                   ${
                     this.state.branch
                       ? `<div class="muted" style="font-size:11px;margin-top:4px;">Current branch: <code>${escapeHtml(this.state.branch)}</code></div>`
                       : ""
                   }`
        }
        <div class="pr-actions">
          <button onclick="post('refreshPrs')" class="secondary icon" title="Reload PR list">↻</button>
          <button onclick="post('openSelected')" class="primary-action">Show PR diff &amp; comments</button>
        </div>
        ${
          selectedPr
            ? `<button onclick="post('approvePr')" class="approve" title="Submit an approving review on this PR">✓ Approve PR #${selectedPr.number}</button>`
            : ""
        }
      </div>`;

    const branchOptions = (selected: string | null) =>
      this.state.branches
        .map(
          (b) =>
            `<option value="${escapeHtml(b.name)}" ${b.name === selected ? "selected" : ""}>${b.isRemote ? "↗ " : ""}${escapeHtml(b.name)}</option>`,
        )
        .join("");

    const branchPanel = `
      <div class="row">
        <h3>Branches (view-only)</h3>
        <label style="display:block;font-size:11px;margin-bottom:2px;color:var(--vscode-descriptionForeground)">Source (head)</label>
        <select id="source-branch" style="width:100%;">${branchOptions(this.state.sourceBranch)}</select>
        <label style="display:block;font-size:11px;margin:6px 0 2px 0;color:var(--vscode-descriptionForeground)">Diff against (base)</label>
        <select id="diff-branch" style="width:100%;">${branchOptions(this.state.diffBranch)}</select>
        <button onclick="post('openSelected')" style="margin-top:6px;">Open viewer (view-only)</button>
      </div>`;

    return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https: data:;" />
  <style>
    body {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      padding: 12px;
      margin: 0;
    }
    h3 {
      margin: 0 0 4px;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--vscode-descriptionForeground);
    }
    .row { margin-bottom: 14px; }
    code {
      font-family: var(--vscode-editor-font-family);
      background: var(--vscode-textCodeBlock-background);
      padding: 1px 4px;
      border-radius: 3px;
    }
    .ok    { color: var(--vscode-charts-green); }
    .warn  { color: var(--vscode-editorWarning-foreground); }
    .muted { color: var(--vscode-descriptionForeground); font-size:12px; }
    select, button {
      padding: 6px 8px;
      border-radius: 2px;
      font: inherit;
    }
    select {
      background: var(--vscode-dropdown-background);
      color: var(--vscode-dropdown-foreground);
      border: 1px solid var(--vscode-dropdown-border);
    }
    button {
      display: block;
      width: 100%;
      margin: 4px 0;
      border: 1px solid var(--vscode-button-border, transparent);
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      text-align: left;
      cursor: pointer;
    }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .pill {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 8px;
      font-size: 10px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .pill.on { background: var(--vscode-charts-green); color: var(--vscode-editor-background); }
    .tabs { display:flex; gap:4px; margin-bottom:8px; }
    .tab {
      flex:1; padding:4px 8px; text-align:center; cursor:pointer;
      border:1px solid var(--vscode-dropdown-border);
      border-radius:3px;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      font-size:11px; font-weight:600;
    }
    .tab.active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    .pr-actions {
      margin-top: 6px;
      display: flex;
      gap: 6px;
      align-items: stretch;
    }
    .pr-actions button {
      margin: 0;
      width: auto;
      text-align: center;
    }
    .pr-actions button.icon {
      flex: 0 0 auto;
      width: 30px;
      padding: 4px 0;
    }
    .pr-actions button.primary-action {
      flex: 1 1 auto;
    }
    button.approve {
      margin-top: 6px;
      text-align: center;
      background: var(--vscode-charts-green);
      color: var(--vscode-editor-background);
      font-weight: 600;
      border-color: transparent;
    }
    button.approve:hover { background: var(--vscode-charts-green); opacity: 0.85; }
    .pr-info {
      margin-top: 8px;
      padding: 8px 9px;
      border: 1px solid var(--vscode-dropdown-border);
      border-radius: 3px;
      background: var(--vscode-editor-background);
      font-size: 11px;
      line-height: 1.45;
    }
    .pr-info .who {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 4px;
    }
    .pr-info .who img.avatar {
      width: 16px; height: 16px; border-radius: 50%;
      background: var(--vscode-dropdown-background);
    }
    .pr-info .who .name { font-weight: 600; }
    .pr-info .meta { color: var(--vscode-descriptionForeground); }
    .pr-info .stats {
      margin-top: 4px;
      font-family: ui-monospace, var(--vscode-editor-font-family), monospace;
    }
    .pr-info .stats .add { color: var(--vscode-charts-green); }
    .pr-info .stats .del { color: var(--vscode-charts-red); }
    .pr-info .stats .sep { color: var(--vscode-descriptionForeground); margin: 0 6px; }
    .pr-info .reviewers {
      margin-top: 6px;
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }
    .pr-info .reviewer {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 6px 1px 2px;
      border-radius: 9px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      font-size: 10px;
    }
    .pr-info .reviewer img.avatar {
      width: 14px; height: 14px; border-radius: 50%;
    }
    .pr-info .reviewer.approved { background: var(--vscode-charts-green); color: var(--vscode-editor-background); }
    .pr-info .reviewer.changes_requested { background: var(--vscode-charts-red); color: var(--vscode-editor-background); }
    .pr-info .reviewer.commented { background: var(--vscode-charts-blue); color: var(--vscode-editor-background); }
    .pr-info .reviewer.pending { opacity: 0.75; }
    .pr-info .reviewer.dismissed { opacity: 0.55; text-decoration: line-through; }
    .pr-info .reviewers-empty { color: var(--vscode-descriptionForeground); font-style: italic; }
    .pr-info .loading { color: var(--vscode-descriptionForeground); font-style: italic; }
  </style>
</head>
<body>
  <div class="row">
    <h3>Mode</h3>
    <div class="tabs">
      ${modeTab("pr", "PR")}
      ${modeTab("branches", "Branches")}
    </div>
    ${this.state.mode === "pr" ? prPanel : branchPanel}
  </div>

  <div class="row">
    <h3>Config</h3>
    <div><code>${escapeHtml(configRel ?? ".orca/depgraph/config.json")}</code></div>
  </div>

  <div class="row">
    <h3>Status</h3>
    ${status}
  </div>

  <div class="row">
    <h3>Live mode <span class="pill ${live ? "on" : ""}">${live ? "on" : "off"}</span></h3>
  </div>

  <button onclick="post('rebuild')">Rebuild &amp; show</button>
  <button class="secondary" onclick="post('show')">Show viewer</button>
  <button class="secondary" onclick="post('toggleLive')">${live ? "Turn live mode off" : "Turn live mode on"}</button>
  <button class="secondary" onclick="post('openConfig')">Edit config</button>
  <button class="secondary" onclick="post('init')">Generate config…</button>

  <script>
    const vscode = acquireVsCodeApi();
    function post(type, extra) { vscode.postMessage(Object.assign({ type }, extra || {})); }
    document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
      post('setMode', { mode: t.dataset.mode });
    }));
    const prSel = document.getElementById('pr-select');
    if (prSel) prSel.addEventListener('change', () => post('selectPr', { prNumber: Number(prSel.value) }));
    const srcSel = document.getElementById('source-branch');
    if (srcSel) srcSel.addEventListener('change', () => post('selectSourceBranch', { branch: srcSel.value }));
    const diffSel = document.getElementById('diff-branch');
    if (diffSel) diffSel.addEventListener('change', () => post('selectDiffBranch', { branch: diffSel.value }));
  </script>
</body>
</html>`;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function humanAgo(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "—";
  const s = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 14) return `${d}d ago`;
  const w = Math.floor(d / 7);
  if (w < 8) return `${w}w ago`;
  const mo = Math.floor(d / 30);
  if (mo < 12) return `${mo}mo ago`;
  return `${Math.floor(d / 365)}y ago`;
}

const REVIEWER_LABEL: Record<PrReviewer["status"], string> = {
  approved: "approved",
  changes_requested: "changes",
  commented: "commented",
  dismissed: "dismissed",
  pending: "pending",
};

function renderReviewerChip(r: PrReviewer): string {
  const submitted = r.submittedAt ? ` · ${humanAgo(r.submittedAt)}` : "";
  const title = `${r.login} — ${REVIEWER_LABEL[r.status]}${submitted}`;
  return `<span class="reviewer ${r.status}" title="${escapeHtml(title)}">
    <img class="avatar" src="${escapeHtml(r.avatarUrl)}" alt="" />
    <span>${escapeHtml(r.login)}</span>
  </span>`;
}
