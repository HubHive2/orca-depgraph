/**
 * `GitHubBridge` — verb tests against a fixture `gh` runner.
 *
 * Slice 7 acceptance criterion (issue #8):
 *   - `GitHubBridge` is a deep module with verbs `openDraftPR`, `updatePR`,
 *     and supporting unit tests against fixture `gh` responses.
 *
 * The runner is injected — these tests never spawn a real subprocess. Each
 * test seeds a deterministic fixture (stdout/stderr/code) and asserts on
 * the typed verb return + error classification.
 */

import { describe, expect, it, vi } from "vitest";
import {
  GitHubBridge,
  GitHubAuthError,
  GitHubBridgeError,
  GitHubCliMissingError,
  GitHubNetworkError,
  GitHubRepoNotFoundError,
  classifyGhError,
  extractPrNumberFromUrl,
  extractPrUrl,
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

const SUCCESSFUL_CREATE_STDOUT =
  "Creating draft pull request for feature/example into main in owner/repo\n\nhttps://github.com/owner/repo/pull/42\n";

describe("GitHubBridge.openDraftPR — happy path", () => {
  it("invokes `gh pr create --draft` with the supplied branch + body via stdin", async () => {
    const { runner, calls } = fixture(ok(SUCCESSFUL_CREATE_STDOUT));
    const bridge = new GitHubBridge({ runner });
    const result = await bridge.openDraftPR({
      branch: "feature/example",
      title: "Slice 7: thing",
      body: "## Summary\nIt does the thing.",
    });
    expect(result).toEqual({
      prNumber: 42,
      url: "https://github.com/owner/repo/pull/42",
    });
    expect(calls).toHaveLength(1);
    const args = calls[0]!.args;
    expect(args).toContain("--draft");
    expect(args).toContain("--title");
    expect(args).toContain("Slice 7: thing");
    expect(args).toContain("--head");
    expect(args).toContain("feature/example");
    expect(args).toContain("--body-file");
    expect(args).toContain("-");
    expect(calls[0]!.stdin).toBe("## Summary\nIt does the thing.");
  });

  it("threads the optional `cwd` and `base` overrides through to the runner", async () => {
    const { runner, calls } = fixture(ok(SUCCESSFUL_CREATE_STDOUT));
    const bridge = new GitHubBridge({ runner });
    await bridge.openDraftPR({
      branch: "feature/example",
      title: "t",
      body: "b",
      cwd: "/repo",
      base: "develop",
    });
    expect(calls[0]!.cwd).toBe("/repo");
    expect(calls[0]!.args).toContain("--base");
    expect(calls[0]!.args).toContain("develop");
  });
});

describe("GitHubBridge.openDraftPR — failure surface", () => {
  it("throws `GitHubCliMissingError` when the runner reports ENOENT", async () => {
    const runner: ProcessRunner = async () => {
      throw new Error("spawn gh ENOENT");
    };
    const bridge = new GitHubBridge({ runner });
    await expect(
      bridge.openDraftPR({ branch: "b", title: "t", body: "b" }),
    ).rejects.toBeInstanceOf(GitHubCliMissingError);
  });

  it("throws `GitHubAuthError` when stderr says the user isn't logged in", async () => {
    const { runner } = fixture(
      fail(
        1,
        "",
        "You are not logged in to any GitHub hosts. Run `gh auth login` to authenticate.",
      ),
    );
    const bridge = new GitHubBridge({ runner });
    await expect(
      bridge.openDraftPR({ branch: "b", title: "t", body: "b" }),
    ).rejects.toBeInstanceOf(GitHubAuthError);
  });

  it("throws `GitHubRepoNotFoundError` when gh reports the repo is missing", async () => {
    const { runner } = fixture(
      fail(
        1,
        "",
        "GraphQL: Could not resolve to a Repository with the name 'foo/bar'.",
      ),
    );
    const bridge = new GitHubBridge({ runner });
    await expect(
      bridge.openDraftPR({ branch: "b", title: "t", body: "b" }),
    ).rejects.toBeInstanceOf(GitHubRepoNotFoundError);
  });

  it("throws `GitHubNetworkError` on a transient connection failure", async () => {
    const { runner } = fixture(
      fail(
        1,
        "",
        "could not connect to api.github.com: dial tcp: i/o timeout",
      ),
    );
    const bridge = new GitHubBridge({ runner });
    await expect(
      bridge.openDraftPR({ branch: "b", title: "t", body: "b" }),
    ).rejects.toBeInstanceOf(GitHubNetworkError);
  });

  it("falls back to the generic `GitHubBridgeError` for unclassified failures", async () => {
    const { runner } = fixture(
      fail(2, "", "validation failed: missing required field 'title'"),
    );
    const bridge = new GitHubBridge({ runner });
    const err = await bridge
      .openDraftPR({ branch: "b", title: "t", body: "b" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(GitHubBridgeError);
    expect(err).not.toBeInstanceOf(GitHubAuthError);
    expect(err).not.toBeInstanceOf(GitHubRepoNotFoundError);
    expect(err).not.toBeInstanceOf(GitHubNetworkError);
  });

  it("throws when gh succeeds but emits no PR URL on stdout", async () => {
    const { runner } = fixture(ok("Some prose, but no URL.\n"));
    const bridge = new GitHubBridge({ runner });
    await expect(
      bridge.openDraftPR({ branch: "b", title: "t", body: "b" }),
    ).rejects.toThrow(/did not print a PR URL/iu);
  });
});

describe("GitHubBridge.updatePR", () => {
  it("invokes `gh pr edit <n>` with the body piped via stdin when only body is supplied", async () => {
    const { runner, calls } = fixture(ok(""));
    const bridge = new GitHubBridge({ runner });
    const result = await bridge.updatePR({ prNumber: 42, body: "updated" });
    expect(result.prNumber).toBe(42);
    expect(calls[0]!.args).toEqual([
      "pr",
      "edit",
      "42",
      "--body-file",
      "-",
    ]);
    expect(calls[0]!.stdin).toBe("updated");
  });

  it("passes `--title` when supplied", async () => {
    const { runner, calls } = fixture(ok(""));
    const bridge = new GitHubBridge({ runner });
    await bridge.updatePR({ prNumber: 42, title: "new title" });
    expect(calls[0]!.args).toContain("--title");
    expect(calls[0]!.args).toContain("new title");
  });

  it("is a no-op when neither body nor title is supplied", async () => {
    const { runner, calls } = fixture(ok(""));
    const bridge = new GitHubBridge({ runner });
    await bridge.updatePR({ prNumber: 42 });
    expect(calls).toHaveLength(0);
  });

  it("surfaces typed errors via the same classifier as openDraftPR", async () => {
    const { runner } = fixture(fail(1, "", "Bad credentials"));
    const bridge = new GitHubBridge({ runner });
    await expect(
      bridge.updatePR({ prNumber: 42, body: "x" }),
    ).rejects.toBeInstanceOf(GitHubAuthError);
  });
});

describe("classifyGhError — string table", () => {
  it("maps gh-cli auth phrases to GitHubAuthError", () => {
    const e1 = classifyGhError(
      ["pr", "create"],
      fail(1, "", "authentication required"),
    );
    expect(e1).toBeInstanceOf(GitHubAuthError);
  });

  it("maps gh-cli network phrases to GitHubNetworkError", () => {
    const e = classifyGhError(
      ["pr", "edit"],
      fail(1, "", "connection refused"),
    );
    expect(e).toBeInstanceOf(GitHubNetworkError);
  });

  it("maps repo-not-found phrases to GitHubRepoNotFoundError", () => {
    const e = classifyGhError(
      ["pr", "create"],
      fail(1, "", "repository not found"),
    );
    expect(e).toBeInstanceOf(GitHubRepoNotFoundError);
  });
});

describe("URL parsers", () => {
  it("extracts a PR URL from gh stdout with surrounding prose", () => {
    expect(
      extractPrUrl(
        "Creating draft pull request\nhttps://github.com/o/r/pull/9\n",
      ),
    ).toBe("https://github.com/o/r/pull/9");
  });

  it("returns null when no URL is present", () => {
    expect(extractPrUrl("nothing here")).toBeNull();
  });

  it("extracts the PR number from a well-formed URL", () => {
    expect(
      extractPrNumberFromUrl("https://github.com/o/r/pull/123"),
    ).toBe(123);
  });

  it("returns null for a malformed URL", () => {
    expect(extractPrNumberFromUrl("https://github.com/o/r/issues/1")).toBeNull();
  });
});

describe("Runner contract", () => {
  it("non-zero exit must NOT reject — the runner resolves and the bridge classifies", async () => {
    // Sanity check: the type signature of ProcessRunner is documented as
    // "resolve on non-zero, reject only when binary can't run." The
    // earlier test cases rely on this — this test makes the contract
    // visible in the test suite so a future refactor doesn't silently
    // break it.
    const runner = vi.fn<(invocation: GhInvocation) => Promise<GhResult>>(
      async () => fail(1, "", "Bad credentials"),
    );
    const bridge = new GitHubBridge({ runner });
    await expect(
      bridge.openDraftPR({ branch: "b", title: "t", body: "b" }),
    ).rejects.toBeInstanceOf(GitHubAuthError);
    expect(runner).toHaveBeenCalledTimes(1);
  });
});
