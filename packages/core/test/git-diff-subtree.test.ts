/**
 * `gitDiffSubtree` — integration tests against a real `mkdtemp` git repo.
 *
 * The review feature anchors PR comments by `(line, side)`, and GitHub rejects
 * any line outside the hunks *it* computes. The in-process LCS `unifiedDiff`
 * occasionally picks a different (but valid) alignment than git, so the build
 * overlays real `git diff` output for the rendered `compact` diff. These tests
 * lock in that git's hunk geometry is what we surface — and that the
 * `diff --git`/index metadata and `\ No newline` markers are stripped so the
 * viewer's line counter stays in lockstep with the file's real line numbers.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitDiffSubtree } from "../src/git.js";

function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn("git", args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    proc.stdout.on("data", (b) => (stdout += b.toString("utf8")));
    proc.on("error", reject);
    proc.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`git ${args.join(" ")} exited ${code}`))));
  });
}

describe("gitDiffSubtree", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "orca-gitdiff-"));
    await runGit(dir, ["init", "-q"]);
    await runGit(dir, ["config", "user.email", "t@t.t"]);
    await runGit(dir, ["config", "user.name", "t"]);
    await runGit(dir, ["config", "commit.gpgsign", "false"]);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function commit(relPath: string, content: string, msg: string): Promise<string> {
    const abs = join(dir, relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
    await runGit(dir, ["add", "-A"]);
    await runGit(dir, ["commit", "-qm", msg]);
    return (await runGit(dir, ["rev-parse", "HEAD"])).trim();
  }

  it("returns git's hunk geometry, keyed by repo-relative path", async () => {
    // An insertion whose closing brace matches an existing one — the classic
    // case where an LCS diff can choose a different alignment than git.
    const base = ["fn a() {", "  one();", "}", "", "fn b() {", "  two();", "}", ""].join("\n");
    const head = ["fn a() {", "  one();", "}", "", "fn inserted() {", "  zero();", "}", "", "fn b() {", "  two();", "}", ""].join("\n");
    await commit("sub/code.txt", base, "base");
    const headSha = await commit("sub/code.txt", head, "head");
    const baseSha = (await runGit(dir, ["rev-parse", "HEAD~1"])).trim();

    const map = await gitDiffSubtree({ cwd: dir, base: baseSha, head: headSha, subpath: "sub" });

    const hunks = map.get("sub/code.txt");
    expect(hunks).toBeDefined();

    // Geometry matches plain `git diff` for the same refs, byte-for-byte after
    // the same metadata/backslash stripping the parser performs.
    const raw = await runGit(dir, ["diff", "--no-color", "-U3", baseSha, headSha, "--", "sub/code.txt"]);
    const expected = raw
      .split("\n")
      .filter((l) => l.startsWith("@@"))
      .join("\n");
    const actualHeaders = hunks!
      .split("\n")
      .filter((l) => l.startsWith("@@"))
      .join("\n");
    expect(actualHeaders).toBe(expected);
  });

  it("strips diff metadata and `\\ No newline` markers", async () => {
    // No trailing newline on either side → git emits a `\ No newline` marker.
    await commit("sub/f.txt", "alpha\nbeta", "base");
    const headSha = await commit("sub/f.txt", "alpha\nGAMMA", "head");
    const baseSha = (await runGit(dir, ["rev-parse", "HEAD~1"])).trim();

    const map = await gitDiffSubtree({ cwd: dir, base: baseSha, head: headSha, subpath: "sub" });
    const hunks = map.get("sub/f.txt")!;

    expect(hunks.startsWith("@@")).toBe(true); // no `diff --git`/`index`/`---`/`+++`
    expect(hunks.includes("\\ No newline")).toBe(false);
    expect(hunks.includes("diff --git")).toBe(false);
  });

  it("omits credential files from the diff (defense in depth)", async () => {
    await commit("sub/.env", "SECRET=old", "base");
    const headSha = await commit("sub/.env", "SECRET=new", "head");
    const baseSha = (await runGit(dir, ["rev-parse", "HEAD~1"])).trim();

    const map = await gitDiffSubtree({ cwd: dir, base: baseSha, head: headSha, subpath: "sub" });
    expect(map.has("sub/.env")).toBe(false);
  });
});
