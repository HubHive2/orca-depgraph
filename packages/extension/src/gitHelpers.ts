/**
 * Small git helpers for the review feature.
 *
 * Wraps `git` subprocesses for the operations Orca needs that the core's
 * git.ts doesn't already expose: parsing the origin remote URL, getting the
 * current branch, listing local branches, and fetching PR refs.
 */

import { spawn } from "node:child_process";
import type { RepoInfo as RepoRef } from "orca-core";

export type { RepoInfo as RepoRef } from "orca-core";

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runGit(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const proc = spawn("git", args, {
      cwd,
      windowsHide: true,
      // Close stdin immediately for commands that don't need it. Some git
      // versions on Windows have been seen to wait on stdin even when not
      // strictly required, leaving the child idle and the parent's await
      // pending forever. stdio: ['ignore', 'pipe', 'pipe'] avoids that.
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (r: RunResult): void => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    proc.stdout.on("data", (b) => (stdout += b.toString("utf8")));
    proc.stderr.on("data", (b) => (stderr += b.toString("utf8")));
    proc.on("error", (err) =>
      finish({ code: 1, stdout, stderr: stderr + String(err) }),
    );
    proc.on("close", (code) =>
      finish({ code: code ?? 1, stdout, stderr }),
    );
    const timeoutMs = options.timeoutMs ?? 30_000;
    setTimeout(() => {
      if (!settled) {
        try { proc.kill(); } catch { /* ignore */ }
        finish({
          code: 1,
          stdout,
          stderr: stderr + `\n[orca] git ${args[0]} timed out after ${timeoutMs}ms`,
        });
      }
    }, timeoutMs).unref();
  });
}

/**
 * Parse `origin` (or first available) remote URL and return owner/repo. Returns
 * null if the repo has no GitHub-shaped remote.
 */
export async function detectGitHubRepo(cwd: string): Promise<RepoRef | null> {
  const result = await runGit(cwd, ["remote", "-v"]);
  if (result.code !== 0) return null;
  const lines = result.stdout.split("\n");
  let originUrl: string | null = null;
  let anyUrl: string | null = null;
  for (const line of lines) {
    const m = /^(\S+)\s+(\S+)\s+\((?:fetch|push)\)/.exec(line);
    if (!m) continue;
    const name = m[1]!;
    const url = m[2]!;
    if (name === "origin" && !originUrl) originUrl = url;
    if (!anyUrl) anyUrl = url;
  }
  const url = originUrl ?? anyUrl;
  if (!url) return null;
  return parseGitHubUrl(url);
}

/**
 * Match `github.com`, `www.github.com`, and SSH config aliases like
 * `github.com-alias`. Captures owner + repo regardless of the leading
 * scheme (`git@`, `ssh://git@`, `https://`).
 */
export function parseGitHubUrl(url: string): RepoRef | null {
  const trimmed = url.trim();
  const m = /github\.com[^:/]*[:/]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(trimmed);
  if (!m) return null;
  return { owner: m[1]!, repo: m[2]! };
}

/**
 * Current branch name; null when in a detached HEAD state.
 */
export async function currentBranch(cwd: string): Promise<string | null> {
  const result = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (result.code !== 0) return null;
  const name = result.stdout.trim();
  if (!name || name === "HEAD") return null;
  return name;
}

/**
 * List local + remote-tracking branches as `<name>\t<sha>` lines. Returns
 * the parsed list — typed remotes prefixed by their origin name.
 */
export async function listAllBranches(cwd: string): Promise<
  Array<{ name: string; isRemote: boolean; sha: string }>
> {
  const result = await runGit(cwd, [
    "for-each-ref",
    "--format=%(refname:short)%09%(objectname)",
    "refs/heads",
    "refs/remotes",
  ]);
  if (result.code !== 0) return [];
  const out: Array<{ name: string; isRemote: boolean; sha: string }> = [];
  for (const line of result.stdout.split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 2) continue;
    const name = parts[0]!.trim();
    const sha = parts[1]!.trim();
    if (!name || name.endsWith("/HEAD")) continue;
    out.push({ name, isRemote: name.includes("/"), sha });
  }
  return out;
}

/**
 * Verify a ref exists locally (commit-ish). Used to decide whether we need
 * to fetch the PR head before building the graph.
 */
export async function hasRef(cwd: string, ref: string): Promise<boolean> {
  const result = await runGit(cwd, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${ref}^{commit}`,
  ]);
  return result.code === 0;
}

/**
 * Best common ancestor of two commit-ishes — the point where `head` diverged
 * from `base`. Returns null when there's no merge base (unrelated histories)
 * or either ref is missing locally. Used to diff a PR against where it
 * branched off its base branch rather than against the base branch's current
 * tip, which would fold unrelated downstream commits into the PR's graph.
 */
export async function mergeBase(
  cwd: string,
  base: string,
  head: string,
): Promise<string | null> {
  const result = await runGit(cwd, ["merge-base", base, head]);
  if (result.code !== 0) return null;
  const sha = result.stdout.trim();
  return sha.length > 0 ? sha : null;
}

/**
 * Fetch a PR's refs from `origin`. We use the special refs/pull/<n>/head ref
 * GitHub exposes so the PR works even for forks where the head branch isn't
 * in our remote's namespace.
 *
 * Returns a local ref name that resolves to the head commit (FETCH_HEAD-ish
 * but stored under refs/orca/pr/<n>/head so subsequent rebuilds can re-use
 * it without re-fetching).
 */
export async function fetchPrRefs(opts: {
  cwd: string;
  prNumber: number;
  baseRef: string;
  baseSha: string;
  headSha: string;
}): Promise<{ baseRef: string; headRef: string }> {
  const localHeadRef = `refs/orca/pr/${opts.prNumber}/head`;
  const localBaseRef = `refs/orca/pr/${opts.prNumber}/base`;
  // The head is mandatory — without it there's nothing to diff. GitHub's
  // refs/pull/<n>/head works even for forks, where the head branch isn't in
  // our remote's namespace. A silent failure here used to surface later as an
  // opaque "not a tree object" git error from the graph build.
  const head = await runGit(opts.cwd, [
    "fetch",
    "--no-tags",
    "origin",
    `+refs/pull/${opts.prNumber}/head:${localHeadRef}`,
  ]);
  if (head.code !== 0) {
    throw new Error(
      `Couldn't fetch PR #${opts.prNumber} head from origin: ${
        head.stderr.trim() || `git exited ${head.code}`
      }`,
    );
  }
  // Base is best-effort: it's only used to find the merge base, and the build
  // falls back to the API-reported base SHA if this ref is unavailable (e.g.
  // the base branch was deleted after merge).
  await runGit(opts.cwd, [
    "fetch",
    "--no-tags",
    "origin",
    `+refs/heads/${opts.baseRef}:${localBaseRef}`,
  ]);
  return { baseRef: localBaseRef, headRef: localHeadRef };
}
