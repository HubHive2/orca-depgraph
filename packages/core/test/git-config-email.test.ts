/**
 * Unit tests for `getGitConfigEmail` (issue #30).
 *
 * The helper shells out to `git config user.email` and returns the
 * trimmed email or `null` on any failure / non-email-shaped output.
 * Tests inject a fake runner via `getGitConfigEmailWithRunner` so no
 * subprocess is ever spawned.
 */

import { describe, expect, it } from "vitest";
import {
  getGitConfigEmailWithRunner,
  type GitConfigRunner,
} from "../src/git.js";

function staticRunner(result: {
  stdout: string;
  exitCode: number;
}): GitConfigRunner {
  return async () => result;
}

describe("getGitConfigEmail", () => {
  it("returns the trimmed email when git exits 0 with a well-formed address", async () => {
    const runner = staticRunner({
      stdout: "dev@example.com\n",
      exitCode: 0,
    });
    const result = await getGitConfigEmailWithRunner(runner, "/tmp");
    expect(result).toBe("dev@example.com");
  });

  it("trims surrounding whitespace from stdout", async () => {
    const runner = staticRunner({
      stdout: "  user@example.com  \n",
      exitCode: 0,
    });
    const result = await getGitConfigEmailWithRunner(runner, "/tmp");
    expect(result).toBe("user@example.com");
  });

  it("returns null when git exits non-zero (even with stdout)", async () => {
    const runner = staticRunner({
      stdout: "dev@example.com\n",
      exitCode: 1,
    });
    const result = await getGitConfigEmailWithRunner(runner, "/tmp");
    expect(result).toBeNull();
  });

  it("returns null when stdout is empty", async () => {
    const runner = staticRunner({ stdout: "", exitCode: 0 });
    const result = await getGitConfigEmailWithRunner(runner, "/tmp");
    expect(result).toBeNull();
  });

  it("returns null when stdout does not contain an @ sign", async () => {
    const runner = staticRunner({ stdout: "notanemail\n", exitCode: 0 });
    const result = await getGitConfigEmailWithRunner(runner, "/tmp");
    expect(result).toBeNull();
  });

  it("returns null (does not throw) when the runner rejects", async () => {
    const runner: GitConfigRunner = async () => {
      throw new Error("spawn ENOENT");
    };
    const result = await getGitConfigEmailWithRunner(runner, "/tmp");
    expect(result).toBeNull();
  });

  it("passes the supplied cwd through to the runner", async () => {
    let seenCwd: string | null = null;
    const runner: GitConfigRunner = async (_args, cwd) => {
      seenCwd = cwd;
      return { stdout: "x@y.z\n", exitCode: 0 };
    };
    await getGitConfigEmailWithRunner(runner, "/some/dir");
    expect(seenCwd).toBe("/some/dir");
  });

  it("invokes git with the expected args", async () => {
    let seenArgs: string[] = [];
    const runner: GitConfigRunner = async (args) => {
      seenArgs = args;
      return { stdout: "x@y.z\n", exitCode: 0 };
    };
    await getGitConfigEmailWithRunner(runner, "/tmp");
    expect(seenArgs).toEqual(["config", "user.email"]);
  });
});
