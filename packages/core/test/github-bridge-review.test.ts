/**
 * Slice 8 — `GitHubBridge` verbs for the PR review-response loop.
 *
 * Covers (per issue #9):
 *   - `readReviewComments(prNumber)` — maps `gh pr view --json
 *     reviews,comments` JSON onto the typed `ReviewComment[]`.
 *   - `pushReply(prNumber, threadId, body)` — posts a reply via
 *     `gh api POST /repos/{owner}/{repo}/pulls/{n}/comments/{id}/replies`.
 *   - `addLabel(prNumber, label)` — `gh pr edit <n> --add-label "..."`
 *     so the test-failure-cap path can stamp "needs human help" on
 *     the draft PR.
 *
 * All fixtures run against the injected `ProcessRunner` — no real
 * `gh` subprocess.
 */

import { describe, expect, it } from "vitest";
import {
  GitHubBridge,
  GitHubAuthError,
  filterNewSince,
  parseReviewComments,
  type GhInvocation,
  type GhResult,
  type ProcessRunner,
} from "../src/github/bridge.js";

function ok(stdout: string, stderr = ""): GhResult {
  return { code: 0, stdout, stderr };
}

function fail(code: number, stdout: string, stderr: string): GhResult {
  return { code, stdout, stderr };
}

function fixture(result: GhResult): {
  runner: ProcessRunner;
  calls: GhInvocation[];
} {
  const calls: GhInvocation[] = [];
  const runner: ProcessRunner = async (invocation) => {
    calls.push(invocation);
    return result;
  };
  return { runner, calls };
}

// Sample `gh pr view --json reviews,comments` payload with one
// inline thread-root + one threaded reply + one top-level review.
const SAMPLE_PR_VIEW_JSON = JSON.stringify({
  comments: [
    {
      id: "1001",
      author: { login: "human-reviewer" },
      body: "Please rename `foo` to `bar` here.",
      path: "src/foo.ts",
      line: 12,
      createdAt: "2026-05-17T10:00:00Z",
      commit: { oid: "abc1234" },
    },
    {
      id: "1002",
      author: { login: "orca-review-bot" },
      body: "Replying to root.",
      path: "src/foo.ts",
      line: 12,
      createdAt: "2026-05-17T10:30:00Z",
      in_reply_to_id: "1001",
      commit: { oid: "abc1234" },
    },
  ],
  reviews: [
    {
      id: "REV-2001",
      author: { login: "human-reviewer" },
      body: "Looks good overall. Small nit inline.",
      submittedAt: "2026-05-17T10:01:00Z",
    },
    {
      // A review with empty body — typical "approved with no comment"
      // — we drop these since there's nothing to address.
      id: "REV-2002",
      author: { login: "another-reviewer" },
      body: "",
      submittedAt: "2026-05-17T10:02:00Z",
    },
  ],
});

describe("GitHubBridge.readReviewComments", () => {
  it("invokes `gh pr view <n> --json reviews,comments` and maps the JSON", async () => {
    const { runner, calls } = fixture(ok(SAMPLE_PR_VIEW_JSON));
    const bridge = new GitHubBridge({ runner });
    const result = await bridge.readReviewComments({ prNumber: 42 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      "pr",
      "view",
      "42",
      "--json",
      "reviews,comments",
    ]);
    // Two inline comments + one non-empty review summary = 3 entries.
    expect(result).toHaveLength(3);
    const root = result.find((r) => r.id === "1001")!;
    expect(root).toBeDefined();
    expect(root.threadId).toBe("1001"); // root → threadId === id
    expect(root.author).toBe("human-reviewer");
    expect(root.path).toBe("src/foo.ts");
    expect(root.line).toBe(12);
    expect(root.commitId).toBe("abc1234");
    const reply = result.find((r) => r.id === "1002")!;
    expect(reply.threadId).toBe("1001"); // reply → threadId === in_reply_to_id
    const review = result.find((r) => r.id === "REV-2001")!;
    expect(review.path).toBeNull();
    expect(review.line).toBeNull();
    expect(review.body).toMatch(/looks good/iu);
  });

  it("threads the optional cwd through to the runner", async () => {
    const { runner, calls } = fixture(ok(SAMPLE_PR_VIEW_JSON));
    const bridge = new GitHubBridge({ runner });
    await bridge.readReviewComments({ prNumber: 42, cwd: "/repo" });
    expect(calls[0]!.cwd).toBe("/repo");
  });

  it("throws GitHubBridgeError on invalid JSON", async () => {
    const { runner } = fixture(ok("not json at all"));
    const bridge = new GitHubBridge({ runner });
    await expect(
      bridge.readReviewComments({ prNumber: 42 }),
    ).rejects.toThrow(/invalid JSON/iu);
  });

  it("routes auth failures through the same classifier as openDraftPR", async () => {
    const { runner } = fixture(fail(1, "", "Bad credentials"));
    const bridge = new GitHubBridge({ runner });
    await expect(
      bridge.readReviewComments({ prNumber: 42 }),
    ).rejects.toBeInstanceOf(GitHubAuthError);
  });
});

describe("parseReviewComments — mapper edge cases", () => {
  it("returns [] for empty / null input", () => {
    expect(parseReviewComments(null)).toEqual([]);
    expect(parseReviewComments({})).toEqual([]);
    expect(parseReviewComments({ comments: [], reviews: [] })).toEqual([]);
  });

  it("treats a comment without in_reply_to_id as a thread root", () => {
    const result = parseReviewComments({
      comments: [
        {
          id: "root-1",
          author: { login: "h" },
          body: "x",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
    expect(result).toHaveLength(1);
    expect(result[0]!.threadId).toBe("root-1");
  });

  it("respects an isResolved flag on a comment", () => {
    const result = parseReviewComments({
      comments: [
        {
          id: "r1",
          author: { login: "h" },
          body: "x",
          createdAt: "2026-01-01T00:00:00Z",
          isResolved: true,
        },
      ],
    });
    expect(result[0]!.resolved).toBe(true);
  });

  it("skips review summaries with empty bodies", () => {
    const result = parseReviewComments({
      reviews: [
        {
          id: "REV-1",
          author: { login: "h" },
          body: "",
          submittedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
    expect(result).toEqual([]);
  });

  it("sorts the output oldest-first regardless of input order", () => {
    const result = parseReviewComments({
      comments: [
        {
          id: "newer",
          author: { login: "h" },
          body: "b",
          createdAt: "2026-05-02T00:00:00Z",
        },
        {
          id: "older",
          author: { login: "h" },
          body: "b",
          createdAt: "2026-05-01T00:00:00Z",
        },
      ],
    });
    expect(result.map((r) => r.id)).toEqual(["older", "newer"]);
  });
});

describe("filterNewSince — 'newer than last Agent push' filter", () => {
  const COMMENTS = [
    {
      id: "old",
      threadId: "old",
      author: "h",
      body: "before push",
      path: null,
      line: null,
      createdAt: "2026-05-17T09:00:00Z",
      commitId: null,
      resolved: false,
    },
    {
      id: "new",
      threadId: "new",
      author: "h",
      body: "after push",
      path: null,
      line: null,
      createdAt: "2026-05-17T11:00:00Z",
      commitId: null,
      resolved: false,
    },
    {
      id: "resolved",
      threadId: "resolved",
      author: "h",
      body: "after push but resolved",
      path: null,
      line: null,
      createdAt: "2026-05-17T11:30:00Z",
      commitId: null,
      resolved: true,
    },
  ];

  it("keeps only comments strictly newer than `since`", () => {
    const since = new Date("2026-05-17T10:00:00Z");
    const result = filterNewSince(COMMENTS, { since });
    expect(result.map((r) => r.id)).toEqual(["new"]);
  });

  it("drops resolved threads even when newer than `since`", () => {
    const since = new Date("2026-05-17T08:00:00Z");
    const result = filterNewSince(COMMENTS, { since });
    expect(result.map((r) => r.id)).toEqual(["old", "new"]);
  });

  it("drops comments authored by Orca itself when agentLogin is supplied", () => {
    const comments = [
      ...COMMENTS,
      {
        id: "agent-reply",
        threadId: "old",
        author: "orca-review-bot",
        body: "Addressed in abc.",
        path: null,
        line: null,
        createdAt: "2026-05-17T11:15:00Z",
        commitId: null,
        resolved: false,
      },
    ];
    const since = new Date("2026-05-17T10:00:00Z");
    const result = filterNewSince(comments, {
      since,
      agentLogin: "orca-review-bot",
    });
    expect(result.map((r) => r.id)).toEqual(["new"]);
  });

  it("treats a null `since` as the epoch (keeps everything not resolved)", () => {
    const result = filterNewSince(COMMENTS, { since: null });
    expect(result.map((r) => r.id)).toEqual(["old", "new"]);
  });
});

describe("GitHubBridge.pushReply", () => {
  it("posts a reply via `gh api POST .../comments/<id>/replies` with the body on stdin", async () => {
    const { runner, calls } = fixture(ok(""));
    const bridge = new GitHubBridge({ runner });
    await bridge.pushReply({
      prNumber: 42,
      threadId: "1001",
      body: "Addressed in `abc1234`.",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      "api",
      "--method",
      "POST",
      "/repos/{owner}/{repo}/pulls/42/comments/1001/replies",
      "--input",
      "-",
    ]);
    // Stdin must be valid JSON the API accepts.
    expect(calls[0]!.stdin).toBe(
      JSON.stringify({ body: "Addressed in `abc1234`." }),
    );
  });

  it("throws a classified error on auth failure", async () => {
    const { runner } = fixture(fail(1, "", "Bad credentials"));
    const bridge = new GitHubBridge({ runner });
    await expect(
      bridge.pushReply({ prNumber: 42, threadId: "1001", body: "x" }),
    ).rejects.toBeInstanceOf(GitHubAuthError);
  });
});

describe("GitHubBridge.addLabel", () => {
  it("invokes `gh pr edit <n> --add-label '...'`", async () => {
    const { runner, calls } = fixture(ok(""));
    const bridge = new GitHubBridge({ runner });
    await bridge.addLabel({ prNumber: 42, label: "needs human help" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      "pr",
      "edit",
      "42",
      "--add-label",
      "needs human help",
    ]);
  });

  it("classifies errors via the same surface", async () => {
    const { runner } = fixture(fail(1, "", "authentication required"));
    const bridge = new GitHubBridge({ runner });
    await expect(
      bridge.addLabel({ prNumber: 42, label: "x" }),
    ).rejects.toBeInstanceOf(GitHubAuthError);
  });
});
