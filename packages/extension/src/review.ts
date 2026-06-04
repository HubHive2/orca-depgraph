/**
 * Review controller — owns PR-mode state for the extension.
 *
 * Responsibilities:
 *   - track which PR (if any) the user is reviewing
 *   - fetch and cache the comment list
 *   - poll every 60s while the viewer panel is focused (per ADR-0001)
 *   - mediate write operations (post/edit/delete/reply/resolve) and rebroadcast
 *     fresh state to the webview after each one.
 *
 * The bundle itself is owned by `state.ts`; the controller mutates the
 * bundle's `review` field in place when sending updates to the webview.
 */

import * as vscode from "vscode";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OrcaAnchor, OrcaComment, ReviewState } from "orca-core";
import { GitHubClient } from "./github";
import type { OpenPr, RepoRef } from "./github";
import { getLastBundle, getPanel } from "./state";
import { postBundleUpdate } from "./webview";
import { launchClaudeWithPromptFile } from "./claudeLauncher";

const POLL_INTERVAL_MS = 60_000;

interface ReviewSession {
  repo: RepoRef;
  pr: OpenPr;
  viewerLogin: string | null;
}

class ReviewController {
  private client = new GitHubClient();
  private session: ReviewSession | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private viewerLoginCache: string | null = null;

  client_(): GitHubClient {
    return this.client;
  }

  isActive(): boolean {
    return this.session !== null;
  }

  currentSession(): ReviewSession | null {
    return this.session;
  }

  /**
   * Start a review session for a PR. Fetches comments and pushes a fresh
   * bundle update to the webview. Subsequent calls replace the prior session.
   */
  async start(repo: RepoRef, pr: OpenPr): Promise<void> {
    const viewerLogin = await this.fetchViewerLogin();
    this.session = { repo, pr, viewerLogin };
    await this.refresh();
    this.startPolling();
  }

  async stop(): Promise<void> {
    this.session = null;
    this.stopPolling();
    const bundle = getLastBundle();
    if (bundle) {
      bundle.review = undefined;
      postBundleUpdate(bundle);
    }
  }

  /**
   * Re-fetch comments and broadcast a fresh review state to the webview.
   */
  async refresh(): Promise<void> {
    if (!this.session) return;
    const { repo, pr, viewerLogin } = this.session;
    let latestPr: OpenPr = pr;
    try {
      latestPr = await this.client.getPr(repo, pr.number);
      this.session = { repo, pr: latestPr, viewerLogin };
    } catch {
      // ignore — keep the cached PR.
    }
    const comments = await this.client.fetchComments(repo, latestPr);
    const state: ReviewState = {
      repo,
      pr: openPrToInfo(latestPr),
      viewer: viewerLogin ? { login: viewerLogin } : null,
      comments,
      fetchedAt: new Date().toISOString(),
    };
    const bundle = getLastBundle();
    if (!bundle) return;
    bundle.review = state;
    postBundleUpdate(bundle);
  }

  /**
   * Patch only the comments slot of the current review state (used by write
   * operations that get back the new/updated comment without needing a full
   * refresh round-trip).
   */
  private rewriteComments(
    mutator: (existing: ReviewState) => ReviewState,
  ): void {
    const bundle = getLastBundle();
    if (!bundle?.review) return;
    bundle.review = mutator(bundle.review);
    postBundleUpdate(bundle);
  }

  async postComment(opts: {
    anchor: OrcaAnchor;
    body: string;
  }): Promise<void> {
    if (!this.session) throw new Error("no active review session");
    const { repo, pr } = this.session;
    let newComment;
    if (opts.anchor.kind === "line") {
      newComment = await this.client.postReviewComment({
        repo,
        prNumber: pr.number,
        commitId: pr.headSha,
        path: opts.anchor.path,
        line: opts.anchor.line,
        side: opts.anchor.side,
        body: opts.body,
      });
    } else if (opts.anchor.kind === "node-file") {
      newComment = await this.client.postReviewComment({
        repo,
        prNumber: pr.number,
        commitId: pr.headSha,
        path: opts.anchor.path,
        subjectType: "file",
        body: opts.body,
        marker: opts.anchor,
      });
    } else {
      newComment = await this.client.postIssueComment({
        repo,
        prNumber: pr.number,
        body: opts.body,
        marker: opts.anchor,
      });
    }
    this.rewriteComments((state) => ({
      ...state,
      comments: [...state.comments, newComment],
      fetchedAt: new Date().toISOString(),
    }));
  }

  async postReply(opts: {
    inReplyToId: number;
    body: string;
  }): Promise<void> {
    if (!this.session) throw new Error("no active review session");
    const { repo, pr } = this.session;
    const newReply = await this.client.postReply({
      repo,
      prNumber: pr.number,
      inReplyToId: opts.inReplyToId,
      body: opts.body,
    });
    this.rewriteComments((state) => {
      const comments = state.comments.map((c) =>
        c.id === opts.inReplyToId
          ? { ...c, replyIds: [...c.replyIds, newReply.id] }
          : c,
      );
      const root = state.comments.find((c) => c.id === opts.inReplyToId);
      if (root) {
        newReply.anchor = root.anchor;
      }
      return {
        ...state,
        comments: [...comments, newReply],
        fetchedAt: new Date().toISOString(),
      };
    });
  }

  async editComment(opts: { commentId: number; body: string }): Promise<void> {
    if (!this.session) throw new Error("no active review session");
    const { repo } = this.session;
    const bundle = getLastBundle();
    const existing = bundle?.review?.comments.find((c) => c.id === opts.commentId);
    if (!existing) throw new Error("comment not found");
    // Preserve marker on node-level comments by re-embedding.
    const marker =
      existing.anchor.kind === "line" ? undefined : existing.anchor;
    const result = await this.client.editComment({
      repo,
      commentId: opts.commentId,
      transport: existing.transport,
      body: opts.body,
      marker,
    });
    this.rewriteComments((state) => ({
      ...state,
      comments: state.comments.map((c) =>
        c.id === opts.commentId
          ? { ...c, body: result.body, updatedAt: result.updatedAt }
          : c,
      ),
    }));
  }

  async deleteComment(commentId: number): Promise<void> {
    if (!this.session) throw new Error("no active review session");
    const { repo } = this.session;
    const bundle = getLastBundle();
    const existing = bundle?.review?.comments.find((c) => c.id === commentId);
    if (!existing) return;
    await this.client.deleteComment({
      repo,
      commentId,
      transport: existing.transport,
    });
    this.rewriteComments((state) => ({
      ...state,
      comments: state.comments
        .filter((c) => c.id !== commentId)
        .map((c) =>
          c.replyIds.includes(commentId)
            ? { ...c, replyIds: c.replyIds.filter((i) => i !== commentId) }
            : c,
        ),
    }));
  }

  async setResolved(opts: {
    rootCommentId: number;
    resolved: boolean;
  }): Promise<void> {
    if (!this.session) throw new Error("no active review session");
    const { repo, pr } = this.session;
    await this.client.setThreadResolved({
      repo,
      prNumber: pr.number,
      rootCommentId: opts.rootCommentId,
      resolved: opts.resolved,
    });
    this.rewriteComments((state) => ({
      ...state,
      comments: state.comments.map((c) =>
        c.id === opts.rootCommentId ? { ...c, resolved: opts.resolved } : c,
      ),
    }));
  }

  /**
   * Hand off one or more PR comments to a fresh `claude` session.
   *
   * We write a self-contained prompt to `.orca/claude-comments-<ts>.md` and
   * open a terminal that pipes it into the `claude` CLI. The prompt:
   *   - lists each comment with anchor + body + author + ids
   *   - asks Claude to fix the code, then run pre-baked `gh api` commands to
   *     post a reply and resolve the thread (for review-thread comments)
   *
   * Thread ids are looked up server-side (one GraphQL round trip) so the
   * prompt is fully self-contained — Claude doesn't need to introspect
   * GitHub itself. If `commentIds` is empty, we fall back to every unresolved
   * root comment.
   */
  async askClaude(opts: {
    workspaceRoot: string;
    commentIds: number[];
    instructions?: string;
  }): Promise<void> {
    if (!this.session) throw new Error("no active review session");
    const { repo, pr } = this.session;
    const bundle = getLastBundle();
    if (!bundle?.review) throw new Error("no review state");

    const allComments = bundle.review.comments;
    const byId = new Map<number, OrcaComment>();
    for (const c of allComments) byId.set(c.id, c);

    const targets = opts.commentIds.length > 0
      ? opts.commentIds
          .map((id) => byId.get(id))
          .filter((c): c is OrcaComment => !!c && c.inReplyTo === null)
      : allComments.filter((c) => c.inReplyTo === null && !c.resolved);

    if (targets.length === 0) {
      throw new Error("no comments selected");
    }

    const threadIds = await this.client.fetchReviewThreadIds(repo, pr.number);
    const replyChainByRoot = new Map<number, OrcaComment[]>();
    for (const root of targets) {
      const replies = root.replyIds
        .map((id) => byId.get(id))
        .filter((c): c is OrcaComment => !!c);
      replyChainByRoot.set(root.id, replies);
    }

    const promptBody = buildAskClaudePrompt({
      repo,
      pr,
      targets,
      replyChainByRoot,
      threadIds,
      instructions: (opts.instructions ?? "").trim(),
    });
    const promptPath = await writePromptFile(opts.workspaceRoot, promptBody);

    await launchClaudeWithPromptFile({
      workspaceRoot: opts.workspaceRoot,
      promptPath,
      terminalName:
        targets.length === 1
          ? `Orca: Claude handles comment #${targets[0]!.id}`
          : `Orca: Claude handles ${targets.length} comments`,
      missingCliFollowUp:
        `Once you're signed in, click "Ask Claude" again to seed the prompt.`,
      pasteHint:
        "paste the contents of the open prompt into the Claude terminal. (Your shell isn't recognised, so the prompt couldn't be seeded automatically.) Prompt path:",
      // `launchClaudeWithPromptFile` now always sends
      // `--dangerously-skip-permissions` — no per-call opt-in needed.
    });
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      const panel = getPanel();
      if (!panel || !panel.active) return; // poll only when focused
      void this.refresh().catch(() => {
        // swallow — next tick retries
      });
    }, POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async fetchViewerLogin(): Promise<string | null> {
    if (this.viewerLoginCache) return this.viewerLoginCache;
    try {
      const session = await vscode.authentication.getSession(
        "github",
        ["repo"],
        { createIfNone: true },
      );
      this.viewerLoginCache = session.account.label;
      return this.viewerLoginCache;
    } catch {
      return null;
    }
  }
}

function openPrToInfo(pr: OpenPr) {
  return {
    number: pr.number,
    title: pr.title,
    state: pr.state,
    draft: pr.draft,
    baseRef: pr.baseRef,
    baseSha: pr.baseSha,
    headRef: pr.headRef,
    headSha: pr.headSha,
    author: pr.author,
    url: pr.url,
    updatedAt: pr.updatedAt,
  };
}

/** Module-level singleton, mirroring the rest of the extension. */
let controller: ReviewController | null = null;

export function getReviewController(): ReviewController {
  if (!controller) controller = new ReviewController();
  return controller;
}

/** Dispose hook called from state.resetState(). */
export function disposeReviewController(): void {
  if (controller) {
    void controller.stop();
    controller = null;
  }
}

/**
 * Convenience accessor — does NOT instantiate the controller. Used by code
 * paths that only care whether a review session is currently active.
 */
export function reviewController(): ReviewController | null {
  return controller;
}

export type { ReviewController };

// ---------------------------------------------------------------------------
// askClaude helpers — kept module-private; only ReviewController reaches them.
// ---------------------------------------------------------------------------

async function writePromptFile(
  workspaceRoot: string,
  body: string,
): Promise<string> {
  const dir = join(workspaceRoot, ".orca");
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(dir, `claude-comments-${stamp}.md`);
  await writeFile(path, body, "utf8");
  return path;
}

interface PromptArgs {
  repo: RepoRef;
  pr: OpenPr;
  targets: OrcaComment[];
  replyChainByRoot: Map<number, OrcaComment[]>;
  threadIds: Map<number, string>;
  instructions: string;
}

function buildAskClaudePrompt(args: PromptArgs): string {
  const { repo, pr, targets, replyChainByRoot, threadIds, instructions } = args;
  const repoSlug = `${repo.owner}/${repo.repo}`;
  const lines: string[] = [];

  const n = targets.length;
  const noun = n === 1 ? "comment" : `${n} comments`;
  lines.push(
    `SCOPE: address the ${noun} listed below on ${repoSlug} #${pr.number} — "${pr.title}".`,
    `The ${noun} below ${n === 1 ? "is" : "are"} the entire scope. Do not look for others.`,
    `Branch: ${pr.headRef} (head SHA \`${pr.headSha}\`) — informational only.`,
    ``,
    `Begin immediately with step 1 of the first comment. Do not greet the user. Do not narrate.`,
    ``,
    `For each comment, do these steps in order, then move to the next comment:`,
    `  1. Read the file at the anchor path.`,
    `  2. Edit it to address the comment.`,
    `  3. Run the reply \`gh\` command shown, with <YOUR_SUMMARY> replaced by ONE plain sentence describing the change.`,
    `  4. Run the resolve \`gh\` command shown (skip if not given).`,
    ``,
    `Hard rules — violating any of these is failure:`,
    `- Do NOT ask the user anything. Do NOT call AskUserQuestion. Do NOT use plan mode, a scope picker, or a task-confirmation list.`,
    `- Do NOT run \`gh pr view\`, \`gh api … /comments\`, \`gh pr list\`, or any other GitHub query. The comment text below is the COMPLETE scope; you do not need more.`,
    `- Do NOT read other files in \`.orca/\`. Do NOT search the repo for related comments.`,
    `- Reply body: one sentence, no questions, no caveats, no apologies, no offers to do more work.`,
    `- Do NOT commit or push.`,
    `- After the final \`gh\` command of the final comment runs, stop. No summary, no recap, no closing remark.`,
    ``,
  );

  if (instructions) {
    lines.push(
      `USER INSTRUCTIONS — apply these to every comment below (they override implementation choices but NOT the hard rules above):`,
      ``,
      instructions,
      ``,
    );
  }

  lines.push(`---`, ``);

  targets.forEach((c, idx) => {
    lines.push(`## Comment ${idx + 1} of ${targets.length} — id ${c.id}`);
    lines.push(`Author: @${c.author}`);
    lines.push(`Anchor: ${describeAnchor(c.anchor)}`);
    lines.push(``);
    lines.push(`> ${c.body.split("\n").join("\n> ")}`);
    lines.push(``);

    const replies = replyChainByRoot.get(c.id) ?? [];
    if (replies.length > 0) {
      lines.push(`Existing replies on this thread:`);
      for (const r of replies) {
        lines.push(`- @${r.author}: ${r.body.replace(/\n+/g, " ")}`);
      }
      lines.push(``);
    }

    if (c.transport === "review") {
      lines.push(`Reply (substitute <YOUR_SUMMARY> with one sentence):`);
      lines.push("```bash");
      lines.push(
        `gh api -X POST repos/${repoSlug}/pulls/${pr.number}/comments/${c.id}/replies -f body='<YOUR_SUMMARY>'`,
      );
      lines.push("```");

      const tid = threadIds.get(c.id);
      if (tid) {
        lines.push(``);
        lines.push(`Resolve the thread once the reply is posted:`);
        lines.push("```bash");
        lines.push(
          `gh api graphql -f query='mutation { resolveReviewThread(input: { threadId: "${tid}" }) { thread { id } } }'`,
        );
        lines.push("```");
      } else {
        lines.push(
          `(Thread id couldn't be resolved server-side — skip the resolve step.)`,
        );
      }
    } else {
      lines.push(
        `Reply (issue-comment thread — there is no GitHub "resolve" action for this kind):`,
      );
      lines.push("```bash");
      lines.push(
        `gh api -X POST repos/${repoSlug}/issues/${pr.number}/comments -f body='Re: comment #${c.id} — <YOUR_SUMMARY>'`,
      );
      lines.push("```");
    }
    lines.push(``);
    lines.push(`---`);
    lines.push(``);
  });

  return lines.join("\n");
}

function describeAnchor(a: OrcaAnchor): string {
  switch (a.kind) {
    case "line":
      return `${a.path}:${a.line} (${a.side})`;
    case "node-file":
      return `${a.path} (whole file)`;
    case "node-package":
      return `package ${a.subtree}::${a.id}`;
    case "node-group":
      return `group ${a.subtree}::${a.id}`;
  }
}
