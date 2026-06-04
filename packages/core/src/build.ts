import { getAdapter } from "./adapters/index.js";
import { diffSubtree } from "./diff.js";
import {
  gitBlobSha,
  gitDiffSubtree,
  listFiles,
  normalizeRef,
  readBlobs,
  resolveCommitSha,
  type GitEntry,
} from "./git.js";
import { extractRouteEdges } from "./routes.js";
import type {
  BuildOptions,
  FeatureRoot,
  GroupConfig,
  OrcaBundle,
  OrcaConfig,
  FileGraph,
  GitRef,
  LanguageAdapter,
  ParsedFile,
  ProgressEvent,
  ResolvedImport,
  SubtreeBundle,
  SubtreeConfig,
  SubtreeGraph,
} from "./types.js";
import { WORKDIR_REF } from "./types.js";

const DEFAULT_GLOBAL_EXCLUDES = [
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
];

/**
 * Build the full dependency-graph bundle for all configured subtrees,
 * diffing base vs head and producing the JSON the viewer consumes.
 */
export async function buildBundle(opts: BuildOptions): Promise<OrcaBundle> {
  const config = opts.config;
  const cwd = opts.cwd;
  const base: GitRef = opts.base ?? "main";
  const head: GitRef = opts.head ?? "HEAD";
  const dirtyBase: GitRef =
    opts.dirtyBase ?? (head === WORKDIR_REF ? "HEAD" : head);
  const only = opts.only && opts.only.length > 0 ? new Set(opts.only) : null;

  const subtreesToBuild = config.subtrees.filter(
    (s) => only === null || only.has(s.name),
  );

  const subtrees: Record<string, SubtreeBundle> = {};

  for (const sub of subtreesToBuild) {
    opts.signal?.throwIfAborted();
    report(opts.onProgress, {
      phase: "git",
      subtree: sub.name,
      message: `Listing files for ${sub.name}…`,
    });

    const adapter = getAdapter(sub.language);
    const excludeDirs = mergeExcludes(adapter, sub, config);

    const baseGraph = await buildSubtreeGraph({
      adapter,
      sub,
      ref: base,
      cwd,
      excludeDirs,
      onProgress: opts.onProgress,
      signal: opts.signal,
    });

    opts.signal?.throwIfAborted();

    const headGraph = await buildSubtreeGraph({
      adapter,
      sub,
      ref: head,
      cwd,
      excludeDirs,
      onProgress: opts.onProgress,
      signal: opts.signal,
    });

    const dirtyFileIds =
      head === WORKDIR_REF
        ? await computeDirtyFiles({
            cwd,
            dirtyBase,
            sub,
            adapter,
            excludeDirs,
            headGraph,
          })
        : new Set<string>();

    report(opts.onProgress, {
      phase: "diff",
      subtree: sub.name,
      message: `Diffing ${sub.name}…`,
    });

    const bundle = diffSubtree({
      baseGraph,
      headGraph,
      dirtyFileIds,
    });
    bundle.subpath = sub.subpath;

    // Replace the in-process diff text with real `git diff` output so hunk
    // line numbers match GitHub exactly — the review feature anchors PR
    // comments by line, and our LCS diff occasionally picks a different (but
    // equally valid) alignment than git, leaving clickable lines outside
    // GitHub's hunks. WORKDIR has no commit to diff, so it keeps the
    // in-process diff (and isn't a PR-commenting target anyway).
    if (head !== WORKDIR_REF) {
      await overlayGitDiffs({
        bundle,
        cwd,
        base,
        head,
        subpath: sub.subpath,
        signal: opts.signal,
      });
    }

    subtrees[sub.name] = bundle;
  }

  const baseSha = await resolveCommitSha(cwd, base, opts.signal);
  const headSha =
    head === WORKDIR_REF ? null : await resolveCommitSha(cwd, head, opts.signal);

  // Config-driven cross-subtree route edges. Absent `routes` config => no
  // edges (and no `flow`/`route_edges` in the bundle).
  const routeEdges = config.routes
    ? await extractRouteEdges({
        cwd,
        baseRef: base,
        headRef: head,
        routes: config.routes,
        subtrees: config.subtrees,
        signal: opts.signal,
      })
    : [];

  report(opts.onProgress, { phase: "emit", message: "Bundle complete" });

  const subtreeGroups: Record<string, GroupConfig[]> = {};
  const subtreeFeatureRoots: Record<string, FeatureRoot[]> = {};
  for (const sub of config.subtrees) {
    if (sub.groups && sub.groups.length > 0) {
      subtreeGroups[sub.name] = sub.groups;
    }
    if (sub.featureRoots && sub.featureRoots.length > 0) {
      subtreeFeatureRoots[sub.name] = sub.featureRoots;
    }
  }

  return {
    meta: {
      base: await normalizeRef(cwd, base),
      base_sha: baseSha,
      head: await normalizeRef(cwd, head),
      head_sha: headSha,
      generated_at: new Date().toISOString(),
    },
    subtrees,
    route_edges: routeEdges.length > 0 ? routeEdges : undefined,
    features: config.features,
    subtreeGroups:
      Object.keys(subtreeGroups).length > 0 ? subtreeGroups : undefined,
    subtreeFeatureRoots:
      Object.keys(subtreeFeatureRoots).length > 0 ? subtreeFeatureRoots : undefined,
  };
}

interface BuildSubtreeOpts {
  adapter: LanguageAdapter;
  sub: SubtreeConfig;
  ref: GitRef;
  cwd: string;
  excludeDirs: string[];
  onProgress?: BuildOptions["onProgress"];
  signal?: AbortSignal;
}

async function buildSubtreeGraph(opts: BuildSubtreeOpts): Promise<SubtreeGraph> {
  const { adapter, sub, ref, cwd, excludeDirs } = opts;

  report(opts.onProgress, {
    phase: "git",
    subtree: sub.name,
    message: `Listing files in ${sub.name} @ ${refLabel(ref)}…`,
  });
  const allEntries = await listFiles({ cwd, ref, subpath: sub.subpath, excludeDirs, signal: opts.signal });
  const entries = allEntries.filter((e) => adapter.pathFilter(e.path, sub));

  const testPathEntries: Array<{ entry: GitEntry; effectiveSubpath: string }> = [];
  const seenPaths = new Set(entries.map((e) => e.path));
  for (const testPath of sub.testPaths ?? []) {
    const effectiveSubpath = parentDir(testPath);
    const testConfig: SubtreeConfig = { ...sub, subpath: effectiveSubpath };
    let tEntries: GitEntry[];
    try {
      tEntries = await listFiles({ cwd, ref, subpath: testPath, excludeDirs, signal: opts.signal });
    } catch {
      continue;
    }
    for (const e of tEntries) {
      if (seenPaths.has(e.path)) continue;
      if (!adapter.pathFilter(e.path, testConfig)) continue;
      seenPaths.add(e.path);
      testPathEntries.push({ entry: e, effectiveSubpath });
    }
  }

  if (entries.length === 0 && testPathEntries.length === 0) return new Map();

  opts.signal?.throwIfAborted();
  report(opts.onProgress, {
    phase: "git",
    subtree: sub.name,
    message: `Reading ${entries.length + testPathEntries.length} blobs in ${sub.name} @ ${refLabel(ref)}…`,
  });

  const mainBlobs = await readBlobs({ cwd, ref, entries, signal: opts.signal });
  report(opts.onProgress, {
    phase: "parse",
    subtree: sub.name,
    message: `Parsing ${entries.length + testPathEntries.length} files in ${sub.name} @ ${refLabel(ref)}…`,
  });
  const testBlobs =
    testPathEntries.length > 0
      ? await readBlobs({ cwd, ref, entries: testPathEntries.map((t) => t.entry), signal: opts.signal })
      : new Map<string, string>();

  const parsed: ParsedFile[] = [];
  for (const entry of entries) {
    const source = mainBlobs.get(entry.blobSha) ?? "";
    parsed.push(adapter.parseFile(entry.path, source, entry.blobSha, sub));
  }
  for (const { entry, effectiveSubpath } of testPathEntries) {
    const source = testBlobs.get(entry.blobSha) ?? "";
    const testConfig: SubtreeConfig = { ...sub, subpath: effectiveSubpath };
    const file = adapter.parseFile(entry.path, source, entry.blobSha, testConfig);
    file.isTest = true;
    parsed.push(file);
  }

  if (!sub.includeTests) {
    for (let i = parsed.length - 1; i >= 0; i--) {
      if (parsed[i]!.isTest) parsed.splice(i, 1);
    }
  }

  opts.signal?.throwIfAborted();
  report(opts.onProgress, {
    phase: "resolve",
    subtree: sub.name,
    message: `Resolving imports in ${sub.name} @ ${refLabel(ref)}…`,
  });

  const resolutions = adapter.resolveImports(parsed, sub);

  const graph: SubtreeGraph = new Map();
  for (const file of parsed) {
    const fg: FileGraph = {
      fileId: file.fileId,
      packageId: file.packageId,
      blobSha: file.blobSha,
      source: file.source,
      isTest: file.isTest,
      edges: new Set<string>(),
      pkgEdges: new Set<string>(),
    };
    const imports: ResolvedImport[] = resolutions.get(file.fileId) ?? [];
    for (const imp of imports) {
      if (imp.targetFileId) fg.edges.add(imp.targetFileId);
      if (imp.targetPackageId && imp.targetPackageId !== file.packageId) {
        fg.pkgEdges.add(imp.targetPackageId);
      }
    }
    graph.set(file.fileId, fg);
  }
  return graph;
}

/** Mark WORKDIR files dirty if their blob differs from the dirtyBase ref. */
async function computeDirtyFiles(opts: {
  cwd: string;
  dirtyBase: GitRef;
  sub: SubtreeConfig;
  adapter: LanguageAdapter;
  excludeDirs: string[];
  headGraph: SubtreeGraph;
}): Promise<Set<string>> {
  if (opts.dirtyBase === WORKDIR_REF) return new Set();

  let dirtyBaseEntries: GitEntry[];
  try {
    dirtyBaseEntries = await listFiles({
      cwd: opts.cwd,
      ref: opts.dirtyBase,
      subpath: opts.sub.subpath,
      excludeDirs: opts.excludeDirs,
    });
  } catch {
    return new Set();
  }

  const baseShaByPath = new Map<string, string>();
  for (const e of dirtyBaseEntries) {
    if (opts.adapter.pathFilter(e.path, opts.sub)) {
      baseShaByPath.set(toFileId(e.path, opts.sub.subpath), e.blobSha);
    }
  }

  for (const testPath of opts.sub.testPaths ?? []) {
    const effectiveSubpath = parentDir(testPath);
    const testConfig: SubtreeConfig = { ...opts.sub, subpath: effectiveSubpath };
    let tEntries: GitEntry[];
    try {
      tEntries = await listFiles({
        cwd: opts.cwd,
        ref: opts.dirtyBase,
        subpath: testPath,
        excludeDirs: opts.excludeDirs,
      });
    } catch {
      continue;
    }
    for (const e of tEntries) {
      if (opts.adapter.pathFilter(e.path, testConfig)) {
        baseShaByPath.set(toFileId(e.path, effectiveSubpath), e.blobSha);
      }
    }
  }

  const dirty = new Set<string>();
  for (const [fileId, fg] of opts.headGraph) {
    const baseSha = baseShaByPath.get(fileId);
    if (baseSha === undefined || baseSha !== fg.blobSha) {
      dirty.add(fileId);
    }
  }
  return dirty;
}

function mergeExcludes(
  adapter: LanguageAdapter,
  sub: SubtreeConfig,
  config: OrcaConfig,
): string[] {
  const merged = new Set<string>([
    ...DEFAULT_GLOBAL_EXCLUDES,
    ...(config.globalExcludeDirs ?? []),
    ...adapter.defaultExcludeDirs(),
    ...(sub.excludeDirs ?? []),
  ]);
  return [...merged];
}

function toFileId(path: string, subpath: string): string {
  if (subpath === "" || subpath === ".") return path;
  const prefix = subpath.endsWith("/") ? subpath : `${subpath}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** Matches the cap {@link unifiedDiff} applies, so git-sourced diffs truncate alike. */
const DIFF_MAX_BYTES = 200_000;

/**
 * Replace the `compact` flavour of a subtree bundle's per-file diffs with real
 * `git diff` output (see {@link gitDiffSubtree}). Only `compact` needs it: our
 * LCS diff sometimes picks a different (valid) hunk alignment than git, leaving
 * clickable lines outside GitHub's hunks. The `full` (whole-file) flavour is
 * left untouched — a single whole-file hunk already numbers every line to its
 * real position, so it matches git regardless of +/- attribution.
 *
 * Keyed alignment: git diffs are keyed by repo-relative path; we map each back
 * to a subtree-relative fileId and only touch files the graph diff already
 * flagged as changed. Files git has no patch for (binary, filtered) keep their
 * in-process compact diff.
 */
async function overlayGitDiffs(opts: {
  bundle: SubtreeBundle;
  cwd: string;
  base: GitRef;
  head: GitRef;
  subpath: string;
  signal?: AbortSignal;
}): Promise<void> {
  const gitDiffs = await gitDiffSubtree({
    cwd: opts.cwd,
    base: opts.base,
    head: opts.head,
    subpath: opts.subpath,
    signal: opts.signal,
  });
  for (const [repoPath, hunks] of gitDiffs) {
    const fid = toFileId(repoPath, opts.subpath);
    const existing = opts.bundle.diffs[fid];
    if (!existing) continue;
    let compact = `--- a/${fid}\n+++ b/${fid}\n${hunks}`;
    if (compact.length > DIFF_MAX_BYTES) {
      compact = compact.slice(0, DIFF_MAX_BYTES) + `\n... [truncated at ${DIFF_MAX_BYTES} bytes] ...\n`;
    }
    opts.bundle.diffs[fid] = { compact, full: existing.full };
  }
}

/** Parent dir of a forward-slash path. Returns "." when there is no parent. */
function parentDir(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx < 0 ? "." : p.slice(0, idx);
}

function refLabel(ref: GitRef): string {
  return ref === WORKDIR_REF ? "WORKDIR" : ref;
}

function report(
  cb: BuildOptions["onProgress"],
  event: ProgressEvent,
): void {
  if (cb) cb(event);
}

/** Compute a git-format blob SHA for an in-memory buffer. Re-exported convenience. */
export { gitBlobSha };
