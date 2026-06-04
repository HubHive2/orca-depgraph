/**
 * Git plumbing for the Orca builder.
 *
 * Reads file contents directly from refs (or the working tree) without ever
 * touching the checkout, so it is safe to run on a dirty branch. The WORKDIR
 * sentinel walks the filesystem and computes git-format SHA1s so unchanged
 * files collide with their committed blob (status=unchanged).
 */

import { spawn, execFile } from "node:child_process";
// Re-export to make implicit use in runGitCollect explicit to TS.
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Buffer } from "node:buffer";
import { promisify } from "node:util";

import { WORKDIR_REF, type GitRef } from "./types.js";

const execFileAsync = promisify(execFile);

/** One entry returned by listFiles. */
export interface GitEntry {
  /** Repo-relative path. */
  path: string;
  /** Git blob SHA (40 hex chars). */
  blobSha: string;
}

/** Directories always skipped when walking the working tree. */
const DEFAULT_EXCLUDE_DIRS: readonly string[] = [
  "node_modules",
  ".git",
  ".next",
  "build",
  "dist",
  ".dart_tool",
  "ios",
  "android",
  ".turbo",
  ".cache",
  "out",
  "coverage",
  ".vscode",
  ".idea",
  "vendor",
  // Credential-bearing directories. Always skipped regardless of config —
  // these never contain source code worth indexing, only secrets.
  ".aws",
  ".gcloud",
  ".azure",
  ".ssh",
  ".gnupg",
  ".kube",
];

/**
 * Basename patterns that must NEVER be read by the tool, even if they
 * somehow pass the language adapter's extension filter. Defense in depth
 * for credentials: the WORKDIR walker filters these out before asking
 * git to hash them, so their content never touches the build pipeline.
 *
 * Edit with care — adding overly-broad patterns will silently drop
 * legitimate source files.
 */
const CREDENTIAL_FILE_PATTERNS: readonly RegExp[] = [
  // Environment files (allow .env.example/.sample/.template as docs).
  /^\.env(\.|$)(?!example$|sample$|template$)/i,
  // Private keys & certs.
  /\.(pem|key|p12|pfx|asc|pgp|gpg)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  // Common secret-bearing config files.
  /^credentials($|\.)/i,
  /^secrets($|\.)/i,
  /^service-account.*\.json$/i,
  /^\.?(npmrc|yarnrc|pypirc|netrc|pgpass)$/i,
  /^kubeconfig$|\.kubeconfig$/i,
  /^\.?htpasswd$/i,
];

/** True if a path's basename matches any known credential pattern. */
export function isCredentialPath(filePath: string): boolean {
  const slash = filePath.lastIndexOf("/");
  const base = slash < 0 ? filePath : filePath.slice(slash + 1);
  return CREDENTIAL_FILE_PATTERNS.some((re) => re.test(base));
}

/**
 * Runner shape used by `getGitConfigEmailWithRunner`. Tests inject a fake
 * to avoid actually spawning git; the production helper uses a real
 * subprocess runner that shells out via `child_process.spawn`.
 */
export type GitConfigRunner = (
  args: string[],
  cwd: string,
) => Promise<{ stdout: string; exitCode: number }>;

/**
 * Read `git config user.email` from the given working directory and
 * return it if it looks like an email, otherwise `null`. Never throws —
 * any spawn failure, non-zero exit, empty stdout, or non-email-shaped
 * output collapses to `null` so callers can use this as a soft fallback.
 */
export async function getGitConfigEmail(
  cwd?: string,
): Promise<string | null> {
  return getGitConfigEmailWithRunner(spawnGitConfigRunner, cwd ?? process.cwd());
}

/**
 * Test seam for `getGitConfigEmail`. Same semantics as the public helper
 * but accepts an injected runner so tests don't have to shell out.
 */
export async function getGitConfigEmailWithRunner(
  runner: GitConfigRunner,
  cwd?: string,
): Promise<string | null> {
  const effectiveCwd = cwd ?? process.cwd();
  try {
    const { stdout, exitCode } = await runner(
      ["config", "user.email"],
      effectiveCwd,
    );
    if (exitCode !== 0) return null;
    const trimmed = stdout.trim();
    if (trimmed.length === 0) return null;
    if (!trimmed.includes("@")) return null;
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Default runner for `getGitConfigEmail`. Uses `spawn` so we can capture
 * both exit code and stdout without relying on execFile's reject-on-nonzero
 * behaviour — we want a clean numeric exit code to feed the runner contract.
 */
const spawnGitConfigRunner: GitConfigRunner = (args, cwd) =>
  new Promise((resolve) => {
    let settled = false;
    const settle = (
      value: { stdout: string; exitCode: number },
    ): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const child = spawn("git", args, {
        cwd,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: orcaGitEnv(),
      });
      const stdoutChunks: Buffer[] = [];
      child.stdout?.on("data", (c: Buffer) => stdoutChunks.push(c));
      child.on("error", () => settle({ stdout: "", exitCode: 1 }));
      child.on("close", (code) => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        settle({ stdout, exitCode: code ?? 1 });
      });
    } catch {
      settle({ stdout: "", exitCode: 1 });
    }
  });

/** Read a single ref's HEAD commit SHA (or null if WORKDIR or unresolvable). */
export async function resolveCommitSha(
  cwd: string,
  ref: GitRef,
  signal?: AbortSignal,
): Promise<string | null> {
  if (ref === WORKDIR_REF) return null;
  try {
    const stdout = await runGitCollect("git", ["rev-parse", ref], {
      cwd,
      signal,
      stdinClosed: true,
      timeoutMs: 15_000,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/** Resolve a symbolic ref (e.g. "main", "HEAD") to itself or pass WORKDIR through. */
export async function normalizeRef(_cwd: string, ref: GitRef): Promise<string> {
  return ref === WORKDIR_REF ? WORKDIR_REF : ref;
}

/**
 * List all files in a given ref under an optional subpath. For WORKDIR,
 * walks the filesystem and computes blob SHAs on the fly. Honors a
 * deny-list of directory names to skip. Plumbs the optional AbortSignal
 * down to child processes so a Cancel from the UI actually kills git.
 */
export async function listFiles(opts: {
  cwd: string;
  ref: GitRef;
  subpath?: string;
  excludeDirs?: string[];
  signal?: AbortSignal;
}): Promise<GitEntry[]> {
  const subpath = opts.subpath ?? "";
  if (opts.ref === WORKDIR_REF) {
    const excludes = new Set<string>([
      ...DEFAULT_EXCLUDE_DIRS,
      ...(opts.excludeDirs ?? []),
    ]);
    return walkWorkdir(opts.cwd, subpath, excludes, opts.signal);
  }
  return lsTree(opts.cwd, opts.ref, subpath, opts.signal);
}

/**
 * Read multiple blob contents by SHA in a single git cat-file --batch
 * subprocess. For WORKDIR entries (when blobSha was computed from disk),
 * read the file from disk instead. Returns a Map keyed by blobSha → utf8 text.
 * Binary files get an empty string (replace mode, never throw).
 */
export async function readBlobs(opts: {
  cwd: string;
  ref: GitRef;
  entries: GitEntry[];
  signal?: AbortSignal;
}): Promise<Map<string, string>> {
  if (opts.ref === WORKDIR_REF) {
    return readWorkdirBlobs(opts.cwd, opts.entries);
  }
  const shas = dedupe(opts.entries.map((e) => e.blobSha));
  if (shas.length === 0) return new Map();
  return catFileBatch(opts.cwd, shas, opts.signal);
}

/**
 * Compute the git-format SHA1 of a buffer: sha1("blob <size>\0" + bytes).
 * Used by the WORKDIR walker to match git's SHA scheme so unchanged files
 * collide with their committed blob and show status=unchanged.
 */
export function gitBlobSha(content: Buffer | string): string {
  const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const hash = createHash("sha1");
  hash.update(`blob ${data.length}\0`);
  hash.update(data);
  return hash.digest("hex");
}

/**
 * Per-file unified-diff text produced by real `git diff base head`, keyed by
 * repo-relative (forward-slash) path. We use git's own diff rather than the
 * in-process {@link unifiedDiff} so hunk line numbers match exactly what
 * GitHub computes for the same two refs — the review feature anchors PR
 * comments by `(line, side)`, and GitHub rejects any line that falls outside
 * its hunks (`pull_request_review_thread.line could not be resolved`).
 *
 * Each value is the hunk stream only (`@@` headers + body lines). The
 * `diff --git`/`index`/mode/rename metadata and the `\ No newline at end of
 * file` markers are stripped so the viewer's line counter stays in lockstep
 * with the file's real line numbers. Credential paths are dropped.
 */
export async function gitDiffSubtree(opts: {
  cwd: string;
  base: string;
  head: string;
  subpath?: string;
  context?: number;
  signal?: AbortSignal;
}): Promise<Map<string, string>> {
  const context = opts.context ?? 3;
  const args = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "-M",
    `-U${context}`,
    opts.base,
    opts.head,
  ];
  if (opts.subpath && opts.subpath.length > 0) args.push("--", opts.subpath);
  const stdout = await runGitCollect("git", args, {
    cwd: opts.cwd,
    signal: opts.signal,
    stdinClosed: true,
    timeoutMs: 60_000,
  });
  return parseDiffByFile(stdout);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * Run a git subprocess collecting its stdout. Closes stdin (so commands
 * that erroneously block on it can't hang), enforces a hard timeout, and
 * surfaces a useful error on non-zero exit or signal abort.
 *
 * Hangs in execFileAsync were the proximate cause of "Listing files in X"
 * sticking forever on Windows — some git/MSYS combinations seem to keep
 * stdin open expectantly.
 */
/**
 * Environment for all git subprocesses Orca spawns. Disables interactive
 * prompts and credential helpers — those are the most common cause of a
 * git child quietly stalling in the VS Code extension host.
 */
function orcaGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
  };
}

async function runGitCollect(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    signal?: AbortSignal;
    stdinClosed?: boolean;
    timeoutMs?: number;
  },
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    // Use execFile for read-only git commands. We had been hand-rolling
    // spawn() with stdin manipulation; that turned out to wedge the
    // extension-host event loop on Windows for unclear reasons (no error,
    // no timeout fire). execFile delegates the pipe choreography to Node
    // itself, which is the proven path.
    const startedAt = Date.now();
    let done = false;
    const finish = (result: string | Error): void => {
      if (done) return;
      done = true;
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const child = execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        windowsHide: true,
        signal: opts.signal,
        env: orcaGitEnv(),
        maxBuffer: 1024 * 1024 * 256,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      },
      (err, stdout, stderr) => {
        if (err) {
          const elapsed = Date.now() - startedAt;
          // execFile sets err.killed=true when the timeout fires; mark it
          // so callers can distinguish "took too long" from "exited nonzero".
          finish(
            new Error(
              `git ${args[0]} ${err.message.includes("killed") || (err as NodeJS.ErrnoException).code === "ETIMEDOUT" ? `timed out after ${elapsed}ms` : `failed: ${stderr.toString().trim() || err.message}`}`,
            ),
          );
          return;
        }
        finish(stdout.toString());
      },
    );
    if (opts.stdinClosed && child.stdin) {
      // execFile attaches its own listeners; ending stdin asynchronously
      // (after the next tick) avoids racing them.
      setImmediate(() => {
        try { child.stdin?.end(); } catch { /* ignore */ }
      });
    }
  });
}

async function lsTree(
  cwd: string,
  ref: string,
  subpath: string,
  signal?: AbortSignal,
): Promise<GitEntry[]> {
  const args = ["ls-tree", "-r", ref];
  if (subpath.length > 0) args.push("--", subpath);
  // Use spawn directly with stdin closed. Some Windows git/MSYS combos have
  // been seen to wait on stdin even for commands that don't need it; closing
  // it up front eliminates that class of hang.
  const stdout = await runGitCollect("git", args, {
    cwd,
    signal,
    stdinClosed: true,
    timeoutMs: 15_000,
  });
  const out: GitEntry[] = [];
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    // Format: <mode> SP <type> SP <sha> TAB <path>
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const meta = line.slice(0, tab);
    const filePath = line.slice(tab + 1);
    const parts = meta.split(/\s+/);
    if (parts.length < 3) continue;
    const objType = parts[1];
    const sha = parts[2];
    if (objType !== "blob" || sha === undefined) continue;
    const normPath = toForwardSlash(filePath);
    // Defense in depth: never surface credential files even if they were
    // accidentally committed. Their content would otherwise end up in
    // the diff output bundle.
    if (isCredentialPath(normPath)) continue;
    out.push({ blobSha: sha, path: normPath });
  }
  return out;
}

/**
 * Parse the framed cat-file --batch output stream. Each blob arrives as
 * `<sha> <type> <size>\n<bytes>\n` and missing objects come back as
 * `<sha> missing\n`. We read sizes as byte counts, not lines.
 */
async function catFileBatch(
  cwd: string,
  shas: string[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], {
      cwd,
      windowsHide: true,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
      env: orcaGitEnv(),
    });

    const chunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutErr: Error | null = null;
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };

    child.stdout?.on("data", (c: Buffer) => chunks.push(c));
    child.stdout?.on("error", (e: Error) => { stdoutErr = e; });
    child.stderr?.on("data", (c: Buffer) => stderrChunks.push(c));
    child.stdin?.on("error", (e) => settle(() => reject(e)));

    child.on("error", (e) => settle(() => reject(e)));

    // Hard timeout so the build can't hang the extension host. 30s is the
    // outer bound: a healthy mobile-sized subtree's batch completes in <1s.
    // We also report elapsed time so we can tell if Node's timer is firing.
    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      const elapsed = Date.now() - startedAt;
      settle(() =>
        reject(
          new Error(
            `git cat-file --batch timed out after ${elapsed}ms (${shas.length} blobs)`,
          ),
        ),
      );
    }, 30_000);
    if (typeof timer.unref === "function") timer.unref();

    child.on("close", (code) => {
      clearTimeout(timer);
      if (stdoutErr) {
        settle(() => reject(stdoutErr!));
        return;
      }
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        settle(() => reject(new Error(`git cat-file --batch exited ${code}: ${stderr}`)));
        return;
      }
      try {
        const parsed = parseBatch(Buffer.concat(chunks), shas);
        settle(() => resolve(parsed));
      } catch (e) {
        settle(() => reject(e instanceof Error ? e : new Error(String(e))));
      }
    });

    // Write the SHA list in 8KB chunks with drain handling. A single big
    // `.end(input)` of ~33KB of SHAs hangs in the VS Code extension host on
    // Windows even though it works fine in standalone Node — backpressure
    // on the stdin pipe doesn't get resolved cleanly. Chunked writes with
    // explicit drain make every part of the handshake visible to Node's
    // stream machinery.
    const stdin = child.stdin;
    if (!stdin) {
      settle(() => reject(new Error("git cat-file --batch: stdin not available")));
      return;
    }
    const writeChunked = async (): Promise<void> => {
      const CHUNK = 4096;
      const tail = shas.join("\n") + "\n";
      for (let i = 0; i < tail.length; i += CHUNK) {
        if (settled) return;
        const slice = tail.slice(i, i + CHUNK);
        const ok = stdin.write(slice);
        if (!ok) {
          await new Promise<void>((res) => stdin.once("drain", res));
        }
      }
      stdin.end();
    };
    writeChunked().catch((e) => settle(() => reject(e)));
  });
}

function parseBatch(buf: Buffer, shas: string[]): Map<string, string> {
  const out = new Map<string, string>();
  let pos = 0;
  for (let i = 0; i < shas.length; i++) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const header = buf.slice(pos, nl).toString("utf8");
    pos = nl + 1;
    const parts = header.split(" ");
    if (parts.length >= 2 && parts[1] === "missing") continue;
    if (parts.length < 3) continue;
    const sha = parts[0];
    const sizeStr = parts[2];
    if (sha === undefined || sizeStr === undefined) continue;
    const size = Number.parseInt(sizeStr, 10);
    if (!Number.isFinite(size) || size < 0) continue;
    const data = buf.slice(pos, pos + size);
    pos += size + 1; // skip trailing LF
    out.set(sha, data.toString("utf8")); // utf8 decoder replaces invalid bytes
  }
  return out;
}

async function walkWorkdir(
  cwd: string,
  subpath: string,
  excludes: Set<string>,
  signal?: AbortSignal,
): Promise<GitEntry[]> {
  const root = subpath.length > 0 ? path.join(cwd, subpath) : cwd;
  if (!(await pathExists(root))) return [];

  const filePaths: string[] = [];
  await walk(root, filePaths, excludes);

  const relPaths = filePaths
    .map((full) => toForwardSlash(path.relative(cwd, full)))
    // Defense in depth: drop credential-bearing files before we even
    // ask git to read them. Adapter extension filters would catch most
    // of these later, but never reading the bytes is safer than
    // reading-then-filtering.
    .filter((rel) => !isCredentialPath(rel));

  // Use git hash-object --stdin-paths so SHAs apply git's text-normalization
  // filters (autocrlf, .gitattributes). Without this, a CRLF working-tree
  // file would hash differently than its LF-normalized tree blob and
  // appear permanently "modified" on Windows checkouts.
  const shaByPath = await gitHashObjectBatch(cwd, relPaths, signal);

  const entries: GitEntry[] = [];
  for (const rel of relPaths) {
    const sha = shaByPath.get(rel);
    if (sha !== undefined) entries.push({ path: rel, blobSha: sha });
  }
  return entries;
}

async function gitHashObjectBatch(
  cwd: string,
  paths: string[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  if (paths.length === 0) return new Map();
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["hash-object", "--stdin-paths"], {
      cwd,
      windowsHide: true,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
      env: orcaGitEnv(),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    child.stdout?.on("data", (c: Buffer) => stdoutChunks.push(c));
    child.stderr?.on("data", (c: Buffer) => stderrChunks.push(c));
    child.stdin?.on("error", (e) => settle(() => reject(e)));
    child.on("error", (e) => settle(() => reject(e)));

    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill(); } catch { /* ignore */ }
      settle(() => reject(new Error("git hash-object timed out after 120s")));
    }, 120_000);
    if (typeof timer.unref === "function") timer.unref();
    child.on("close", (code) => {
      clearTimeout(timer);
      const out = new Map<string, string>();
      const shaLines = Buffer.concat(stdoutChunks)
        .toString("utf8")
        .split("\n");
      for (let i = 0; i < paths.length; i++) {
        const sha = shaLines[i];
        const p = paths[i];
        if (sha !== undefined && sha.length === 40 && p !== undefined) {
          out.set(p, sha);
        }
      }
      // hash-object writes one error line per failing path to stderr but
      // still emits SHAs for the rest; only fail if we got nothing usable.
      if (out.size === 0 && code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        settle(() => reject(new Error(`git hash-object exited ${code}: ${stderr}`)));
        return;
      }
      settle(() => resolve(out));
    });

    const stdin = child.stdin;
    if (!stdin) {
      settle(() => reject(new Error("git hash-object: stdin not available")));
      return;
    }
    const writeChunked = async (): Promise<void> => {
      const CHUNK = 4096;
      const tail = paths.join("\n") + "\n";
      for (let i = 0; i < tail.length; i += CHUNK) {
        if (settled) return;
        const slice = tail.slice(i, i + CHUNK);
        const ok = stdin.write(slice);
        if (!ok) {
          await new Promise<void>((res) => stdin.once("drain", res));
        }
      }
      stdin.end();
    };
    writeChunked().catch((e) => settle(() => reject(e)));
  });
}

async function walk(
  dir: string,
  out: string[],
  excludes: Set<string>,
): Promise<void> {
  let dirents: Dirent[];
  try {
    dirents = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const subdirs: string[] = [];
  for (const d of dirents) {
    if (d.isSymbolicLink()) continue;
    const name = d.name;
    if (d.isDirectory()) {
      // Skip excluded names and dotfiles, matching the Python walker.
      if (excludes.has(name) || name.startsWith(".")) continue;
      subdirs.push(path.join(dir, name));
    } else if (d.isFile()) {
      out.push(path.join(dir, name));
    }
  }
  await Promise.all(subdirs.map((sd) => walk(sd, out, excludes)));
}

async function readWorkdirBlobs(
  cwd: string,
  entries: GitEntry[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const chunkSize = 50;
  for (let i = 0; i < entries.length; i += chunkSize) {
    const slice = entries.slice(i, i + chunkSize);
    const results = await Promise.all(
      slice.map(async (e): Promise<[string, string] | null> => {
        if (out.has(e.blobSha)) return null;
        try {
          const buf = await fsp.readFile(path.join(cwd, e.path));
          return [e.blobSha, buf.toString("utf8")];
        } catch {
          return null;
        }
      }),
    );
    for (const r of results) {
      if (r !== null && !out.has(r[0])) out.set(r[0], r[1]);
    }
  }
  return out;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

function toForwardSlash(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Strip git's `a/`/`b/` diff prefix (and any surrounding quotes) from a path. */
function stripDiffPrefix(raw: string): string {
  let p = raw;
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  if (p.startsWith("a/") || p.startsWith("b/")) p = p.slice(2);
  return toForwardSlash(p);
}

/**
 * Split `git diff` output into per-file hunk streams keyed by repo-relative
 * path. Drops the inter-hunk metadata and `\ No newline at end of file`
 * markers (see {@link gitDiffSubtree}). The path is taken from the `+++ b/…`
 * line (or `--- a/…` for deletions), which is the side the viewer anchors on.
 */
function parseDiffByFile(stdout: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = stdout.split("\n");
  let i = 0;
  while (i < lines.length) {
    if (!lines[i]?.startsWith("diff --git ")) {
      i++;
      continue;
    }
    i++; // step past the `diff --git` header
    let path: string | null = null;
    let inHunks = false;
    const body: string[] = [];
    for (; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (line.startsWith("diff --git ")) break;
      if (line.startsWith("@@")) {
        inHunks = true;
        body.push(line);
        continue;
      }
      if (!inHunks) {
        if (line.startsWith("+++ ")) {
          const p = line.slice(4);
          if (p !== "/dev/null") path = stripDiffPrefix(p);
        } else if (line.startsWith("--- ") && path === null) {
          const p = line.slice(4);
          if (p !== "/dev/null") path = stripDiffPrefix(p);
        }
        continue; // skip index/mode/rename/binary metadata
      }
      if (line.startsWith("\\")) continue; // "\ No newline at end of file"
      body.push(line);
    }
    if (path !== null && body.length > 0 && !isCredentialPath(path)) {
      out.set(path, body.join("\n"));
    }
  }
  return out;
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}
