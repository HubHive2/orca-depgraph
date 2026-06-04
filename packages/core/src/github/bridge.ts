/**
 * `GitHubBridge` — deep module wrapping the `gh` CLI for the viewer's
 * PR-review overlay: opening/updating PRs and reading + replying to
 * review comments.
 *
 * **Why the `gh` CLI** (and not the GitHub REST/GraphQL API directly):
 *   - The user is already authenticated via `gh auth login`. Reusing that
 *     auth means no new credentials surface area.
 *   - Reading review comments — `gh pr view --json` is the simplest path
 *     that matches the auth model.
 *   - The extension's `github.ts` uses the VS Code GitHub session, which is
 *     the right choice for the interactive review panel; this bridge is the
 *     headless path used by the CLI and the overlay's batch operations.
 *
 * Verbs:
 *   - `openDraftPR({ branch, title, body, proof }) → { prNumber, url }`
 *   - `updatePR({ prNumber, body? })`
 *   - `readReviewComments(prNumber) → ReviewComment[]`
 *   - `pushReply(prNumber, commentId, body) → void`
 *   - `addLabel(prNumber, label) → void`
 *
 * All verbs hide the `gh` CLI shape. Callers pass typed args, get typed
 * results. A `ProcessRunner` is injected so the tests can mock the CLI
 * surface without invoking a real subprocess.
 *
 * Errors (typed):
 *   - `GitHubBridgeError` — generic. Carries the `gh` command + exit code +
 *     stderr so callers can surface useful messages.
 *   - `GitHubCliMissingError` — `gh` not on PATH (subprocess spawn fails
 *     with ENOENT). Distinguished because the UI message is different.
 *   - `GitHubAuthError` — `gh` ran but reported an auth failure
 *     (`gh auth status` exit code != 0, or `not logged in` in stderr).
 *   - `GitHubRepoNotFoundError` — `gh` reported the target repo doesn't
 *     exist or the user lacks access (`could not resolve to a Repository`).
 *   - `GitHubNetworkError` — transient network failure (HTTP 5xx, "could
 *     not connect to api.github.com", DNS failure, etc.).
 *
 * The module is intentionally pure of `node:child_process` — the runner is
 * the only side-effect surface. The extension layer provides a real runner;
 * tests provide a fake.
 */

/** A single `gh` invocation: command, args, optional stdin. */
export interface GhInvocation {
  args: ReadonlyArray<string>;
  stdin?: string;
  /** Caller-supplied working directory; `undefined` means inherit. */
  cwd?: string;
}

/** The outcome of a `gh` invocation. Exit code, stdout, stderr. */
export interface GhResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Inject point for the `gh` CLI. The default runner (in the extension) is
 * a `node:child_process.spawn` wrapper; tests pass a fixture-driven
 * function.
 *
 * Implementations MUST resolve (not reject) on non-zero exit — the bridge
 * inspects `code` + `stderr` to choose the right typed error. Implementations
 * MUST reject when the binary itself can't be invoked (ENOENT) — the bridge
 * catches and re-throws as `GitHubCliMissingError`.
 */
export type ProcessRunner = (invocation: GhInvocation) => Promise<GhResult>;

export class GitHubBridgeError extends Error {
  constructor(
    message: string,
    public readonly args: ReadonlyArray<string>,
    public readonly result: GhResult | null,
  ) {
    super(message);
    this.name = "GitHubBridgeError";
  }
}

export class GitHubCliMissingError extends GitHubBridgeError {
  constructor(cause: string) {
    super(
      `gh CLI is not installed or not on PATH (${cause}). Install it from https://cli.github.com/ and run \`gh auth login\`.`,
      [],
      null,
    );
    this.name = "GitHubCliMissingError";
  }
}

export class GitHubAuthError extends GitHubBridgeError {
  constructor(args: ReadonlyArray<string>, result: GhResult) {
    super(
      `gh CLI is not authenticated. Run \`gh auth login\` first.`,
      args,
      result,
    );
    this.name = "GitHubAuthError";
  }
}

export class GitHubRepoNotFoundError extends GitHubBridgeError {
  constructor(args: ReadonlyArray<string>, result: GhResult) {
    super(
      `gh CLI could not find the target repository or you lack access to it.`,
      args,
      result,
    );
    this.name = "GitHubRepoNotFoundError";
  }
}

export class GitHubNetworkError extends GitHubBridgeError {
  constructor(args: ReadonlyArray<string>, result: GhResult) {
    super(`gh CLI failed with a transient network error.`, args, result);
    this.name = "GitHubNetworkError";
  }
}

export interface OpenDraftPrArgs {
  /** Branch to open the PR from. e.g. `feature/example`. */
  branch: string;
  /** PR title (one line). */
  title: string;
  /** PR body (Markdown). The PR-level marker is the caller's responsibility. */
  body: string;
  /** Optional repository directory the `gh` invocation runs in. */
  cwd?: string;
  /** Optional target base branch override (defaults to `gh`'s default). */
  base?: string;
}

export interface OpenDraftPrResult {
  prNumber: number;
  url: string;
}

export interface UpdatePrArgs {
  prNumber: number;
  body?: string;
  title?: string;
  cwd?: string;
}

export interface UpdatePrResult {
  prNumber: number;
}

/**
 * A single review comment surfaced by `readReviewComments`. Mapped from
 * the union of `gh pr view --json reviews,comments` payloads — both
 * shapes are normalised into one consumer-facing structure so the
 * "new since last push" filter works on a single field set.
 *
 * Fields:
 *   - `id` — GitHub's per-comment node id, used as the reply target.
 *     For REST-shape review comments this is the numeric `id`; for
 *     GraphQL the node id is a string. We always store as `string`.
 *   - `threadId` — the top-level review comment id this comment belongs
 *     to. For the root of a thread `threadId === id`. Replies target the
 *     thread, not the leaf.
 *   - `author` — GitHub login of the commenter (Orca skips its own
 *     comments to avoid replying to itself).
 *   - `body` — the prose surfaced in the review overlay.
 *   - `path` / `line` — optional anchor for line-comments. Absent for
 *     PR-level review summaries.
 *   - `createdAt` — ISO-8601 timestamp. The "newer than last push"
 *     filter compares this against the most recent commit time.
 *   - `commitId` — the commit SHA the comment was anchored to (line
 *     comments only). Used downstream to detect outdated comments.
 *   - `resolved` — whether the comment's containing review thread is
 *     resolved. The overlay NEVER resolves; this is read-only and lets
 *     the filter skip already-resolved threads.
 */
export interface ReviewComment {
  id: string;
  threadId: string;
  author: string;
  body: string;
  path: string | null;
  line: number | null;
  createdAt: string;
  commitId: string | null;
  resolved: boolean;
}

export interface ReadReviewCommentsArgs {
  prNumber: number;
  cwd?: string;
}

export interface PushReplyArgs {
  prNumber: number;
  /**
   * The id of the review-comment thread to reply on. The bridge posts a
   * reply by hitting GitHub's REST endpoint
   * `POST /repos/{owner}/{repo}/pulls/{n}/comments/{commentId}/replies`,
   * which threads the reply under the root automatically — this is
   * stable across `gh` versions because it goes through `gh api` (the
   * raw REST passthrough) rather than `gh pr review` (which only
   * submits new top-level reviews).
   */
  threadId: string;
  body: string;
  cwd?: string;
}

export interface AddLabelArgs {
  prNumber: number;
  label: string;
  cwd?: string;
}

/**
 * Filter `comments` to the subset created strictly after `since`. The
 * "new since last push" gate uses this — the caller fetches the most
 * recent commit timestamp from the PR's commit history and feeds it in
 * here.
 *
 * Resolved threads and Orca's own comments are also dropped (we never
 * reply to ourselves, and never re-open a thread the human has
 * resolved). Exported so callers can compose the filter directly when
 * the bridge has already returned the full thread.
 *
 * Pure / no I/O.
 */
export function filterNewSince(
  comments: ReadonlyArray<ReviewComment>,
  args: {
    since: Date | null;
    /** The login used to identify Orca's own review comments, so they
     * are skipped (we never reply to ourselves). */
    agentLogin?: string | null;
  },
): ReviewComment[] {
  const sinceMs = args.since === null ? Number.NEGATIVE_INFINITY : args.since.getTime();
  const agentLogin = args.agentLogin ?? null;
  const fresh: ReviewComment[] = [];
  for (const c of comments) {
    if (c.resolved) continue;
    if (agentLogin !== null && c.author === agentLogin) continue;
    const ms = Date.parse(c.createdAt);
    if (!Number.isFinite(ms)) continue;
    if (ms <= sinceMs) continue;
    fresh.push(c);
  }
  return fresh;
}

export interface GitHubBridgeOptions {
  runner: ProcessRunner;
}

/**
 * Deep-module facade. Construct once with a runner; call verbs as needed.
 * Each verb performs exactly one `gh` invocation (plus a follow-up read
 * where the create call doesn't return JSON we can parse).
 */
export class GitHubBridge {
  private readonly runner: ProcessRunner;

  constructor(opts: GitHubBridgeOptions) {
    this.runner = opts.runner;
  }

  /**
   * Open a draft PR for `branch` with the supplied title + body. Returns
   * the new PR's number + URL.
   *
   * Implementation: `gh pr create --draft --title T --body-file -` (we
   * pipe body via stdin to avoid Windows command-line length limits +
   * argument-quoting hazards). The URL is captured from stdout — `gh`
   * prints `https://github.com/owner/repo/pull/123` on success.
   */
  async openDraftPR(args: OpenDraftPrArgs): Promise<OpenDraftPrResult> {
    const ghArgs = [
      "pr",
      "create",
      "--draft",
      "--title",
      args.title,
      "--body-file",
      "-",
      "--head",
      args.branch,
    ];
    if (args.base !== undefined && args.base !== "") {
      ghArgs.push("--base", args.base);
    }
    const result = await this.invoke({
      args: ghArgs,
      stdin: args.body,
      cwd: args.cwd,
    });
    if (result.code !== 0) {
      throw classifyGhError(ghArgs, result);
    }
    const url = extractPrUrl(result.stdout);
    if (url === null) {
      throw new GitHubBridgeError(
        `gh pr create succeeded but did not print a PR URL on stdout. Captured: ${truncate(result.stdout)}`,
        ghArgs,
        result,
      );
    }
    const prNumber = extractPrNumberFromUrl(url);
    if (prNumber === null) {
      throw new GitHubBridgeError(
        `gh pr create returned an unparseable PR URL: ${url}`,
        ghArgs,
        result,
      );
    }
    return { prNumber, url };
  }

  /**
   * Update an open PR's body / title. Only the supplied fields are
   * touched; omitted fields are left alone. No-op when nothing is
   * supplied.
   */
  async updatePR(args: UpdatePrArgs): Promise<UpdatePrResult> {
    if (args.body === undefined && args.title === undefined) {
      return { prNumber: args.prNumber };
    }
    const ghArgs = ["pr", "edit", String(args.prNumber)];
    if (args.title !== undefined) {
      ghArgs.push("--title", args.title);
    }
    if (args.body !== undefined) {
      ghArgs.push("--body-file", "-");
    }
    const result = await this.invoke({
      args: ghArgs,
      stdin: args.body,
      cwd: args.cwd,
    });
    if (result.code !== 0) {
      throw classifyGhError(ghArgs, result);
    }
    return { prNumber: args.prNumber };
  }

  /**
   * Slice 8 — list the review-comment thread on `prNumber`. Returns
   * the typed `ReviewComment[]` (oldest-first) regardless of which
   * shape `gh pr view --json` happens to return: GitHub's REST surface
   * for PR comments uses `comments`/`reviews` arrays whose elements
   * carry slightly different fields. The mapper handles both.
   *
   * Implementation: `gh pr view <n> --json reviews,comments`. We ask
   * for both top-level review summaries (which carry the "did the
   * reviewer approve/request changes" verdict, but no thread body to
   * reply to) and inline `comments` (which carry path/line anchors
   * and are the actual reply targets).
   *
   * The overlay NEVER resolves threads — this verb is read-only with
   * respect to GitHub state.
   */
  async readReviewComments(
    args: ReadReviewCommentsArgs,
  ): Promise<ReviewComment[]> {
    const ghArgs = [
      "pr",
      "view",
      String(args.prNumber),
      "--json",
      "reviews,comments",
    ];
    const result = await this.invoke({
      args: ghArgs,
      cwd: args.cwd,
    });
    if (result.code !== 0) {
      throw classifyGhError(ghArgs, result);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch (err) {
      throw new GitHubBridgeError(
        `gh pr view returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        ghArgs,
        result,
      );
    }
    return parseReviewComments(parsed);
  }

  /**
   * Slice 8 — post a reply on review thread `threadId` of PR
   * `prNumber`. Uses `gh api` to hit the REST endpoint
   * `POST /repos/{owner}/{repo}/pulls/{n}/comments/{commentId}/replies`
   * directly: `gh pr review` only submits new top-level reviews, and
   * `gh pr comment` posts a PR-level comment (the wrong target).
   *
   * The endpoint expects a JSON body `{ "body": "..." }`. We pipe the
   * body via stdin to avoid Windows command-line length limits and
   * argument-quoting hazards (mirrors `openDraftPR`'s `--body-file -`
   * pattern).
   *
   * The `{owner}/{repo}` is implicit from the working directory's
   * remote — `gh` infers it the same way `gh pr view` does. Tests
   * exercise this via fixture stdin so the owner/repo doesn't need
   * to be threaded through.
   */
  async pushReply(args: PushReplyArgs): Promise<void> {
    // `gh api` with `--method POST` + `--input -` reads a JSON body
    // from stdin. We synthesize the path with the PR + comment ids
    // baked in.
    const path = `/repos/{owner}/{repo}/pulls/${args.prNumber}/comments/${args.threadId}/replies`;
    const ghArgs = [
      "api",
      "--method",
      "POST",
      path,
      "--input",
      "-",
    ];
    const stdin = JSON.stringify({ body: args.body });
    const result = await this.invoke({
      args: ghArgs,
      stdin,
      cwd: args.cwd,
    });
    if (result.code !== 0) {
      throw classifyGhError(ghArgs, result);
    }
  }

  /**
   * Apply a label to PR `prNumber`. Used to stamp a label such as
   * `"needs human help"` on the PR. The PR stays draft; the label is
   * the human-visible signal that the review needs attention.
   *
   * Implementation: `gh pr edit <n> --add-label "<label>"`. The
   * verb is idempotent on the GitHub side — re-applying an
   * already-present label is a no-op.
   */
  async addLabel(args: AddLabelArgs): Promise<void> {
    const ghArgs = [
      "pr",
      "edit",
      String(args.prNumber),
      "--add-label",
      args.label,
    ];
    const result = await this.invoke({
      args: ghArgs,
      cwd: args.cwd,
    });
    if (result.code !== 0) {
      throw classifyGhError(ghArgs, result);
    }
  }

  /**
   * Invoke `gh` via the injected runner. Wraps ENOENT (binary missing)
   * as `GitHubCliMissingError` so callers don't need to do that
   * classification themselves.
   */
  private async invoke(invocation: GhInvocation): Promise<GhResult> {
    try {
      return await this.runner(invocation);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // ENOENT or similar: the binary itself isn't reachable.
      if (
        /\bENOENT\b/u.test(message) ||
        /command not found/iu.test(message) ||
        /is not recognized/iu.test(message)
      ) {
        throw new GitHubCliMissingError(message);
      }
      throw new GitHubBridgeError(
        `gh CLI invocation failed: ${message}`,
        invocation.args,
        null,
      );
    }
  }
}

/**
 * Classify a non-zero `gh` exit code into the most specific typed error
 * we can. We pattern-match `stderr` text because `gh` doesn't have a
 * stable error-code surface — but the strings here are stable across
 * recent versions and we'd rather give callers a better surface than
 * leak raw stderr.
 *
 * Exported for unit tests so we can verify the classification table
 * without a real `gh` install.
 */
export function classifyGhError(
  args: ReadonlyArray<string>,
  result: GhResult,
): GitHubBridgeError {
  const text = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (
    text.includes("authentication required") ||
    text.includes("not logged in") ||
    text.includes("gh auth login") ||
    text.includes("bad credentials")
  ) {
    return new GitHubAuthError(args, result);
  }
  if (
    text.includes("could not resolve to a repository") ||
    text.includes("no such repository") ||
    text.includes("repository not found") ||
    text.includes("not found")
  ) {
    return new GitHubRepoNotFoundError(args, result);
  }
  if (
    text.includes("could not connect") ||
    text.includes("network is unreachable") ||
    text.includes("dial tcp") ||
    text.includes("connection refused") ||
    text.includes("connection reset") ||
    text.includes("dns") ||
    text.includes("timeout")
  ) {
    return new GitHubNetworkError(args, result);
  }
  return new GitHubBridgeError(
    `gh ${args.join(" ")} failed (exit ${result.code}): ${truncate(result.stderr || result.stdout)}`,
    args,
    result,
  );
}

/**
 * Pull the `https://github.com/.../pull/N` URL out of `gh pr create`'s
 * stdout. `gh` prints the URL on its own line; we tolerate trailing
 * whitespace / surrounding prose.
 */
export function extractPrUrl(stdout: string): string | null {
  const match = /https:\/\/github\.com\/[^\s]+?\/pull\/\d+/iu.exec(stdout);
  return match ? match[0] : null;
}

/**
 * Pull the PR number off the end of a PR URL.
 */
export function extractPrNumberFromUrl(url: string): number | null {
  const match = /\/pull\/(\d+)(?:\b|$)/u.exec(url);
  if (!match || typeof match[1] !== "string") return null;
  const n = Number(match[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function truncate(s: string, max = 500): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

/**
 * Map the raw `gh pr view --json reviews,comments` payload into the
 * normalised `ReviewComment[]` consumers expect.
 *
 * Shape notes (locked by the fixture tests):
 *   - `comments[]` carries inline review comments. Each item has
 *     `id` / `body` / `author.login` / `createdAt`. The `path` /
 *     `line` / `commit.oid` fields are present on line comments and
 *     absent on PR-level summaries; the mapper treats their absence
 *     as `null`.
 *   - `reviews[]` carries review-level summaries. They never have an
 *     anchor (no `path`/`line`), but they DO carry the prose the
 *     reviewer typed alongside the verdict — we include them so the
 *     overlay doesn't ignore "looks good overall but please rename X".
 *   - For threading, GitHub's REST surface exposes
 *     `in_reply_to_id` on review comments — we map this to
 *     `threadId`. A comment whose `in_reply_to_id` is absent IS the
 *     thread root, so `threadId === id`.
 *
 * Unknown / malformed entries are skipped (defensive — the underlying
 * `gh` JSON could shift between versions and we'd rather drop a row
 * than crash the polling loop).
 *
 * Exported so the unit tests can exercise the mapper directly off a
 * fixture JSON without going through `gh`.
 */
export function parseReviewComments(raw: unknown): ReviewComment[] {
  if (typeof raw !== "object" || raw === null) return [];
  const obj = raw as Record<string, unknown>;
  const out: ReviewComment[] = [];

  const commentsArr = obj["comments"];
  if (Array.isArray(commentsArr)) {
    for (const item of commentsArr) {
      const mapped = mapInlineComment(item);
      if (mapped !== null) out.push(mapped);
    }
  }

  const reviewsArr = obj["reviews"];
  if (Array.isArray(reviewsArr)) {
    for (const item of reviewsArr) {
      const mapped = mapReviewSummary(item);
      if (mapped !== null) out.push(mapped);
    }
  }

  // Stable oldest-first ordering — `gh` already sorts both arrays this
  // way but we resort defensively in case the merge order is wrong.
  out.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return out;
}

function mapInlineComment(raw: unknown): ReviewComment | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const id = stringFrom(obj["id"]);
  if (id === null) return null;
  const body = stringFrom(obj["body"]) ?? "";
  const createdAt = stringFrom(obj["createdAt"]) ?? "";
  const author = readAuthorLogin(obj["author"]);
  const path = stringFrom(obj["path"]);
  const line = numberFrom(obj["line"]);
  const inReplyTo = stringFrom(obj["in_reply_to_id"]) ?? stringFrom(obj["inReplyToId"]);
  const commitId = stringFrom(obj["commitId"]) ?? readCommitOid(obj["commit"]);
  // `gh` doesn't expose the "resolved" flag on REST-shape comments by
  // default, but `--json` may include `isResolved` when threading info
  // is requested. Default to `false` for safety — we'd rather process
  // a comment we shouldn't have than skip one we should.
  const resolved =
    obj["isResolved"] === true ||
    obj["resolved"] === true ||
    obj["isOutdated"] === true;
  return {
    id,
    threadId: inReplyTo !== null ? inReplyTo : id,
    author,
    body,
    path,
    line,
    createdAt,
    commitId,
    resolved,
  };
}

function mapReviewSummary(raw: unknown): ReviewComment | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const id = stringFrom(obj["id"]);
  if (id === null) return null;
  const body = stringFrom(obj["body"]);
  if (body === null || body === "") return null;
  const createdAt =
    stringFrom(obj["submittedAt"]) ?? stringFrom(obj["createdAt"]) ?? "";
  const author = readAuthorLogin(obj["author"]);
  return {
    id,
    threadId: id,
    author,
    body,
    path: null,
    line: null,
    createdAt,
    commitId: stringFrom(obj["commitId"]),
    resolved: false,
  };
}

function readAuthorLogin(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (typeof raw !== "object" || raw === null) return "";
  const obj = raw as Record<string, unknown>;
  const login = stringFrom(obj["login"]);
  return login ?? "";
}

function readCommitOid(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  return stringFrom(obj["oid"]) ?? stringFrom(obj["id"]);
}

function stringFrom(raw: unknown): string | null {
  if (typeof raw === "string" && raw !== "") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return null;
}

function numberFrom(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return null;
}
