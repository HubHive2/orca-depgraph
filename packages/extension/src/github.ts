/**
 * GitHub API client + auth for Orca's PR review feature.
 *
 * Auth uses VS Code's built-in GitHub session (`vscode.authentication.getSession`).
 * Zero setup for users already signed into GitHub in VS Code.
 *
 * Comment transport (see docs/adr/0001-pr-comment-transport.md):
 *   - Line comments      → PR review comments anchored to path+line+sha
 *   - File-node comments → PR review comments with subject_type:"file" + marker
 *   - Package/group      → PR issue comments with an HTML-comment marker
 *
 * Line comments don't need a marker (anchor is in the API metadata). All
 * other Orca comments embed `<!-- orca:{json} -->` so they round-trip.
 */

import * as vscode from "vscode";
import type { OrcaAnchor, OrcaComment, RepoInfo as RepoRef } from "orca-core";

export type { OrcaAnchor, OrcaComment, RepoInfo as RepoRef } from "orca-core";

const GH_API = "https://api.github.com";
const ORCA_MARKER_RE = /<!--\s*orca:(\{[^]*?\})\s*-->/;

export interface OpenPr {
  number: number;
  title: string;
  state: "open" | "closed";
  draft: boolean;
  baseRef: string;
  baseSha: string;
  headRef: string;
  headSha: string;
  headRepoFullName: string | null;
  author: string;
  url: string;
  updatedAt: string;
}

export interface BranchRef {
  name: string;
  isRemote: boolean;
  sha: string;
}

interface GitHubReviewComment {
  id: number;
  node_id: string;
  body: string;
  path: string;
  line: number | null;
  original_line: number | null;
  side: "RIGHT" | "LEFT" | null;
  commit_id: string;
  original_commit_id: string;
  in_reply_to_id?: number;
  user: { login: string; avatar_url: string };
  created_at: string;
  updated_at: string;
  position: number | null;
}

interface GitHubIssueComment {
  id: number;
  node_id: string;
  body: string;
  user: { login: string; avatar_url: string };
  created_at: string;
  updated_at: string;
}

interface GitHubPr {
  number: number;
  title: string;
  state: "open" | "closed";
  draft: boolean;
  base: { ref: string; sha: string };
  head: {
    ref: string;
    sha: string;
    repo: { full_name: string } | null;
  };
  user: { login: string; avatar_url: string };
  html_url: string;
  created_at: string;
  updated_at: string;
  // Present on the single-PR endpoint; absent on the list endpoint.
  additions?: number;
  deletions?: number;
  changed_files?: number;
  requested_reviewers?: Array<{ login: string; avatar_url: string }>;
}

interface GitHubReview {
  user: { login: string; avatar_url: string } | null;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
  submitted_at: string | null;
}

export type ReviewerStatus =
  | "approved"
  | "changes_requested"
  | "commented"
  | "dismissed"
  | "pending";

export interface PrReviewer {
  login: string;
  avatarUrl: string;
  status: ReviewerStatus;
  submittedAt: string | null;
}

export interface PrDetail {
  number: number;
  authorLogin: string;
  authorAvatarUrl: string;
  createdAt: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  reviewers: PrReviewer[];
}

export class GitHubClient {
  private session: vscode.AuthenticationSession | null = null;

  /**
   * Get or refresh a VS Code GitHub session. Throws if the user cancels the
   * sign-in prompt. Cached for the lifetime of the client.
   */
  private async getSession(): Promise<vscode.AuthenticationSession> {
    if (this.session) return this.session;
    const session = await vscode.authentication.getSession(
      "github",
      ["repo", "read:org"],
      { createIfNone: true },
    );
    this.session = session;
    return session;
  }

  /**
   * Clear the cached session — call when an API request 401s so the next
   * call forces a fresh sign-in.
   */
  resetSession(): void {
    this.session = null;
  }

  private async request<T>(
    method: string,
    pathOrUrl: string,
    body?: unknown,
  ): Promise<T> {
    const session = await this.getSession();
    const url = pathOrUrl.startsWith("http")
      ? pathOrUrl
      : `${GH_API}${pathOrUrl}`;
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "orca-vscode",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    };
    const res = await doFetch(url, init, `${method} ${pathOrUrl}`);
    if (res.status === 401) {
      this.resetSession();
      throw new Error(
        "GitHub auth failed — please reauthorize via the VS Code GitHub account.",
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`GitHub ${method} ${pathOrUrl}: ${res.status} ${text}`);
    }
    if (res.status === 204) return undefined as unknown as T;
    return (await res.json()) as T;
  }

  async listOpenPrs(repo: RepoRef): Promise<OpenPr[]> {
    const data = await this.request<GitHubPr[]>(
      "GET",
      `/repos/${repo.owner}/${repo.repo}/pulls?state=open&per_page=100&sort=updated&direction=desc`,
    );
    return data.map((p) => ({
      number: p.number,
      title: p.title,
      state: p.state,
      draft: p.draft,
      baseRef: p.base.ref,
      baseSha: p.base.sha,
      headRef: p.head.ref,
      headSha: p.head.sha,
      headRepoFullName: p.head.repo?.full_name ?? null,
      author: p.user.login,
      url: p.html_url,
      updatedAt: p.updated_at,
    }));
  }

  async getPr(repo: RepoRef, number: number): Promise<OpenPr> {
    const p = await this.request<GitHubPr>(
      "GET",
      `/repos/${repo.owner}/${repo.repo}/pulls/${number}`,
    );
    return {
      number: p.number,
      title: p.title,
      state: p.state,
      draft: p.draft,
      baseRef: p.base.ref,
      baseSha: p.base.sha,
      headRef: p.head.ref,
      headSha: p.head.sha,
      headRepoFullName: p.head.repo?.full_name ?? null,
      author: p.user.login,
      url: p.html_url,
      updatedAt: p.updated_at,
    };
  }

  /**
   * Fetch the rich PR detail used by the launcher info card: diff stats,
   * created-at, and a collated reviewer list (pending-requested reviewers
   * overlay any prior submitted reviews from the same user).
   */
  async fetchPrDetail(repo: RepoRef, number: number): Promise<PrDetail> {
    const [pr, reviews] = await Promise.all([
      this.request<GitHubPr>(
        "GET",
        `/repos/${repo.owner}/${repo.repo}/pulls/${number}`,
      ),
      this.request<GitHubReview[]>(
        "GET",
        `/repos/${repo.owner}/${repo.repo}/pulls/${number}/reviews?per_page=100`,
      ),
    ]);

    const byLogin = new Map<string, PrReviewer>();
    for (const r of reviews) {
      if (!r.user) continue;
      const status = reviewStateToStatus(r.state);
      // Skip PENDING reviews (draft, not visible to others) — they belong
      // to the viewer and aren't useful in the reviewer list.
      if (r.state === "PENDING") continue;
      const submittedAt = r.submitted_at;
      const existing = byLogin.get(r.user.login);
      if (
        !existing ||
        (submittedAt &&
          (!existing.submittedAt || submittedAt > existing.submittedAt))
      ) {
        byLogin.set(r.user.login, {
          login: r.user.login,
          avatarUrl: r.user.avatar_url,
          status,
          submittedAt,
        });
      }
    }
    // Currently-requested reviewers override prior states — GitHub
    // re-requests a review after force-pushes, etc.
    for (const rr of pr.requested_reviewers ?? []) {
      byLogin.set(rr.login, {
        login: rr.login,
        avatarUrl: rr.avatar_url,
        status: "pending",
        submittedAt: null,
      });
    }

    return {
      number: pr.number,
      authorLogin: pr.user.login,
      authorAvatarUrl: pr.user.avatar_url,
      createdAt: pr.created_at,
      updatedAt: pr.updated_at,
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      changedFiles: pr.changed_files ?? 0,
      reviewers: Array.from(byLogin.values()),
    };
  }

  /**
   * Submit an APPROVE review on the PR. An optional `body` becomes the
   * approval comment. GitHub rejects self-approval (422) — that error
   * surfaces to the caller unchanged.
   */
  async approvePr(opts: {
    repo: RepoRef;
    prNumber: number;
    body?: string;
  }): Promise<void> {
    const payload: Record<string, unknown> = { event: "APPROVE" };
    const body = opts.body?.trim();
    if (body) payload.body = body;
    await this.request(
      "POST",
      `/repos/${opts.repo.owner}/${opts.repo.repo}/pulls/${opts.prNumber}/reviews`,
      payload,
    );
  }

  /**
   * Fetch all comments on the PR + classify them. We paginate both the
   * pulls/comments endpoint (path+line review comments) and issues/comments
   * (PR-level conversation). Threads are reconstructed from `in_reply_to_id`.
   */
  async fetchComments(
    repo: RepoRef,
    pr: OpenPr,
  ): Promise<OrcaComment[]> {
    const [reviewRaw, issueRaw, resolvedNodeIds] = await Promise.all([
      this.paginate<GitHubReviewComment>(
        `/repos/${repo.owner}/${repo.repo}/pulls/${pr.number}/comments?per_page=100`,
      ),
      this.paginate<GitHubIssueComment>(
        `/repos/${repo.owner}/${repo.repo}/issues/${pr.number}/comments?per_page=100`,
      ),
      this.fetchResolvedThreadRoots(repo, pr.number).catch(() => new Set<number>()),
    ]);

    const out: OrcaComment[] = [];
    const byId = new Map<number, OrcaComment>();
    const headSha = pr.headSha;

    for (const r of reviewRaw) {
      const marker = parseMarker(r.body);
      const isFileNodeMarker =
        marker && (marker.kind === "node-file" || marker.kind === "node");
      const anchor: OrcaAnchor =
        isFileNodeMarker
          ? { kind: "node-file", path: r.path }
          : {
              kind: "line",
              path: r.path,
              line: r.line ?? r.original_line ?? 1,
              side: r.side ?? "RIGHT",
            };
      const outdated =
        anchor.kind === "line" &&
        r.commit_id !== headSha &&
        r.line === null;
      const c: OrcaComment = {
        id: r.id,
        nodeId: r.node_id,
        author: r.user.login,
        avatarUrl: r.user.avatar_url,
        body: stripMarker(r.body),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        anchor,
        outdated,
        resolved: false,
        replyIds: [],
        inReplyTo: r.in_reply_to_id ?? null,
        transport: "review",
      };
      out.push(c);
      byId.set(r.id, c);
    }
    // Walk replies, link to root.
    for (const c of out) {
      if (c.inReplyTo !== null) {
        const root = byId.get(c.inReplyTo);
        if (root) {
          root.replyIds.push(c.id);
          c.anchor = root.anchor;
        }
      }
    }
    // Mark resolved on thread roots.
    for (const c of out) {
      if (c.inReplyTo === null && resolvedNodeIds.has(c.id)) {
        c.resolved = true;
      }
    }

    for (const r of issueRaw) {
      const marker = parseMarker(r.body);
      if (!marker) continue; // non-Orca PR discussion — skip
      const anchor = anchorFromMarker(marker);
      if (!anchor) continue;
      out.push({
        id: r.id,
        nodeId: r.node_id,
        author: r.user.login,
        avatarUrl: r.user.avatar_url,
        body: stripMarker(r.body),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        anchor,
        outdated: false,
        resolved: false,
        replyIds: [],
        inReplyTo: null,
        transport: "issue",
      });
    }

    return out;
  }

  /**
   * GraphQL fetch of resolved thread roots. Returns the set of root comment
   * ids (REST `databaseId`) whose thread is marked resolved on GitHub. Used
   * to flag root comments in the REST payload as resolved.
   */
  private async fetchResolvedThreadRoots(
    repo: RepoRef,
    number: number,
  ): Promise<Set<number>> {
    const session = await this.getSession();
    const query = `
      query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            reviewThreads(first: 100) {
              nodes {
                isResolved
                comments(first: 1) { nodes { databaseId } }
              }
            }
          }
        }
      }`;
    const res = await doFetch(`${GH_API}/graphql`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "orca-vscode",
      },
      body: JSON.stringify({
        query,
        variables: { owner: repo.owner, name: repo.repo, number },
      }),
    }, "POST /graphql (review threads)");
    if (!res.ok) return new Set();
    const json = (await res.json()) as {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              nodes?: Array<{
                isResolved: boolean;
                comments?: { nodes?: Array<{ databaseId: number }> };
              }>;
            };
          };
        };
      };
    };
    const out = new Set<number>();
    const nodes = json.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
    for (const t of nodes) {
      if (!t.isResolved) continue;
      const root = t.comments?.nodes?.[0]?.databaseId;
      if (typeof root === "number") out.add(root);
    }
    return out;
  }

  /**
   * Post a top-level line or file-node comment. Returns the new comment.
   *
   * File-level comments (subjectType "file") use GitHub's `subject_type: "file"`
   * parameter — required because `line` only works when it's inside a diff hunk
   * for the file, which is not guaranteed for line 1.
   */
  async postReviewComment(opts: {
    repo: RepoRef;
    prNumber: number;
    commitId: string;
    path: string;
    body: string;
    subjectType?: "line" | "file";
    line?: number;
    side?: "RIGHT" | "LEFT";
    marker?: OrcaAnchor;
  }): Promise<OrcaComment> {
    const body =
      opts.marker !== undefined ? embedMarker(opts.body, opts.marker) : opts.body;
    const subjectType = opts.subjectType ?? "line";
    const payload: Record<string, unknown> = {
      body,
      commit_id: opts.commitId,
      path: opts.path,
    };
    if (subjectType === "file") {
      payload.subject_type = "file";
    } else {
      if (opts.line === undefined || opts.side === undefined) {
        throw new Error("line and side are required for line-level review comments");
      }
      payload.line = opts.line;
      payload.side = opts.side;
    }
    const r = await this.request<GitHubReviewComment>(
      "POST",
      `/repos/${opts.repo.owner}/${opts.repo.repo}/pulls/${opts.prNumber}/comments`,
      payload,
    );
    return {
      id: r.id,
      nodeId: r.node_id,
      author: r.user.login,
      avatarUrl: r.user.avatar_url,
      body: stripMarker(r.body),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      anchor:
        opts.marker ??
        (subjectType === "file"
          ? { kind: "node-file", path: opts.path }
          : {
              kind: "line",
              path: opts.path,
              line: opts.line!,
              side: opts.side!,
            }),
      outdated: false,
      resolved: false,
      replyIds: [],
      inReplyTo: null,
      transport: "review",
    };
  }

  async postReply(opts: {
    repo: RepoRef;
    prNumber: number;
    inReplyToId: number;
    body: string;
  }): Promise<OrcaComment> {
    const r = await this.request<GitHubReviewComment>(
      "POST",
      `/repos/${opts.repo.owner}/${opts.repo.repo}/pulls/${opts.prNumber}/comments/${opts.inReplyToId}/replies`,
      { body: opts.body },
    );
    return {
      id: r.id,
      nodeId: r.node_id,
      author: r.user.login,
      avatarUrl: r.user.avatar_url,
      body: stripMarker(r.body),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      anchor: {
        kind: "line",
        path: r.path,
        line: r.line ?? 1,
        side: r.side ?? "RIGHT",
      },
      outdated: false,
      resolved: false,
      replyIds: [],
      inReplyTo: opts.inReplyToId,
      transport: "review",
    };
  }

  async postIssueComment(opts: {
    repo: RepoRef;
    prNumber: number;
    body: string;
    marker: OrcaAnchor;
  }): Promise<OrcaComment> {
    const body = embedMarker(opts.body, opts.marker);
    const r = await this.request<GitHubIssueComment>(
      "POST",
      `/repos/${opts.repo.owner}/${opts.repo.repo}/issues/${opts.prNumber}/comments`,
      { body },
    );
    return {
      id: r.id,
      nodeId: r.node_id,
      author: r.user.login,
      avatarUrl: r.user.avatar_url,
      body: stripMarker(r.body),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      anchor: opts.marker,
      outdated: false,
      resolved: false,
      replyIds: [],
      inReplyTo: null,
      transport: "issue",
    };
  }

  async editComment(opts: {
    repo: RepoRef;
    commentId: number;
    transport: "review" | "issue";
    body: string;
    marker?: OrcaAnchor;
  }): Promise<{ body: string; updatedAt: string }> {
    const body =
      opts.marker !== undefined ? embedMarker(opts.body, opts.marker) : opts.body;
    const route =
      opts.transport === "review"
        ? `/repos/${opts.repo.owner}/${opts.repo.repo}/pulls/comments/${opts.commentId}`
        : `/repos/${opts.repo.owner}/${opts.repo.repo}/issues/comments/${opts.commentId}`;
    const r = await this.request<{ body: string; updated_at: string }>(
      "PATCH",
      route,
      { body },
    );
    return { body: stripMarker(r.body), updatedAt: r.updated_at };
  }

  async deleteComment(opts: {
    repo: RepoRef;
    commentId: number;
    transport: "review" | "issue";
  }): Promise<void> {
    const route =
      opts.transport === "review"
        ? `/repos/${opts.repo.owner}/${opts.repo.repo}/pulls/comments/${opts.commentId}`
        : `/repos/${opts.repo.owner}/${opts.repo.repo}/issues/comments/${opts.commentId}`;
    await this.request("DELETE", route);
  }

  /**
   * Resolve or unresolve a review thread via GraphQL. `rootCommentNodeId` is
   * the GraphQL node id of the thread's root comment (we look it up through
   * a small query because REST doesn't expose thread ids directly).
   */
  async setThreadResolved(opts: {
    repo: RepoRef;
    prNumber: number;
    rootCommentId: number;
    resolved: boolean;
  }): Promise<void> {
    const session = await this.getSession();
    const threadId = await this.findThreadIdForRootComment(
      opts.repo,
      opts.prNumber,
      opts.rootCommentId,
    );
    if (!threadId) return;
    const mutation = opts.resolved
      ? `mutation($id: ID!) { resolveReviewThread(input:{threadId:$id}) { thread { id } } }`
      : `mutation($id: ID!) { unresolveReviewThread(input:{threadId:$id}) { thread { id } } }`;
    const res = await doFetch(`${GH_API}/graphql`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "orca-vscode",
      },
      body: JSON.stringify({ query: mutation, variables: { id: threadId } }),
    }, "POST /graphql (resolve/unresolve)");
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`GitHub resolve mutation failed: ${res.status} ${text}`);
    }
  }

  private async findThreadIdForRootComment(
    repo: RepoRef,
    number: number,
    rootCommentDatabaseId: number,
  ): Promise<string | null> {
    const map = await this.fetchReviewThreadIds(repo, number);
    return map.get(rootCommentDatabaseId) ?? null;
  }

  /**
   * Pull every review thread on a PR and return a rootCommentDatabaseId →
   * GraphQL threadId map. Used when we need many thread ids at once (e.g.
   * pre-baking gh-cli resolve commands into a Claude prompt) so we make one
   * round-trip instead of N.
   */
  async fetchReviewThreadIds(
    repo: RepoRef,
    number: number,
  ): Promise<Map<number, string>> {
    const session = await this.getSession();
    const query = `
      query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            reviewThreads(first: 100) {
              nodes {
                id
                comments(first: 1) { nodes { databaseId } }
              }
            }
          }
        }
      }`;
    const res = await doFetch(`${GH_API}/graphql`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "orca-vscode",
      },
      body: JSON.stringify({
        query,
        variables: { owner: repo.owner, name: repo.repo, number },
      }),
    }, "POST /graphql (thread lookup)");
    const out = new Map<number, string>();
    if (!res.ok) return out;
    const json = (await res.json()) as {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              nodes?: Array<{
                id: string;
                comments?: { nodes?: Array<{ databaseId: number }> };
              }>;
            };
          };
        };
      };
    };
    for (const t of json.data?.repository?.pullRequest?.reviewThreads?.nodes ??
      []) {
      const databaseId = t.comments?.nodes?.[0]?.databaseId;
      if (databaseId !== undefined) out.set(databaseId, t.id);
    }
    return out;
  }

  private async paginate<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    let url: string | null = path;
    while (url) {
      const session = await this.getSession();
      const full: string = url.startsWith("http") ? url : `${GH_API}${url}`;
      const res = await doFetch(
        full,
        {
          headers: {
            Authorization: `Bearer ${session.accessToken}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "orca-vscode",
          },
        },
        `GET ${path}`,
      );
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`GitHub paginate ${path}: ${res.status} ${text}`);
      }
      const page = (await res.json()) as T[];
      out.push(...page);
      const link: string | null = res.headers.get("link");
      url = parseNextLink(link);
    }
    return out;
  }
}

/**
 * Wrap fetch so transport-level failures (DNS, TLS, ECONNRESET, aborts)
 * carry the request label and the underlying cause instead of bubbling up
 * as the bare, useless "fetch failed" TypeError that undici emits.
 */
async function doFetch(
  url: string,
  init: RequestInit,
  label: string,
): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const cause =
      err instanceof Error && err.cause
        ? err.cause instanceof Error
          ? err.cause.message
          : String(err.cause)
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(`GitHub ${label} — network error: ${cause}`);
  }
}

function reviewStateToStatus(state: GitHubReview["state"]): ReviewerStatus {
  switch (state) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes_requested";
    case "COMMENTED":
      return "commented";
    case "DISMISSED":
      return "dismissed";
    case "PENDING":
      return "pending";
  }
}

function parseNextLink(link: string | null): string | null {
  if (!link) return null;
  const parts = link.split(",");
  for (const p of parts) {
    const m = /<([^>]+)>;\s*rel="next"/.exec(p.trim());
    if (m && m[1]) return m[1];
  }
  return null;
}

interface MarkerPayload {
  v?: number;
  kind: "node" | "node-file" | "node-package" | "node-group";
  nodeKind?: "file" | "package" | "group";
  subtree?: string;
  id?: string;
  path?: string;
}

function parseMarker(body: string): MarkerPayload | null {
  if (!body) return null;
  const m = ORCA_MARKER_RE.exec(body);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]!) as MarkerPayload;
    return parsed;
  } catch {
    return null;
  }
}

function stripMarker(body: string): string {
  if (!body) return body;
  return body.replace(ORCA_MARKER_RE, "").trim();
}

function embedMarker(body: string, anchor: OrcaAnchor): string {
  const payload: MarkerPayload = anchorToMarker(anchor);
  const marker = `<!-- orca:${JSON.stringify(payload)} -->`;
  return `${body.trim()}\n\n${marker}`;
}

function anchorToMarker(anchor: OrcaAnchor): MarkerPayload {
  switch (anchor.kind) {
    case "line":
      return { v: 1, kind: "node", path: anchor.path };
    case "node-file":
      return { v: 1, kind: "node-file", path: anchor.path };
    case "node-package":
      return { v: 1, kind: "node-package", subtree: anchor.subtree, id: anchor.id };
    case "node-group":
      return { v: 1, kind: "node-group", subtree: anchor.subtree, id: anchor.id };
  }
}

function anchorFromMarker(marker: MarkerPayload): OrcaAnchor | null {
  switch (marker.kind) {
    case "node-file":
      return marker.path ? { kind: "node-file", path: marker.path } : null;
    case "node-package":
      return marker.subtree && marker.id
        ? { kind: "node-package", subtree: marker.subtree, id: marker.id }
        : null;
    case "node-group":
      return marker.subtree && marker.id
        ? { kind: "node-group", subtree: marker.subtree, id: marker.id }
        : null;
    case "node":
      return marker.path ? { kind: "node-file", path: marker.path } : null;
  }
}
