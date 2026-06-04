/**
 * Diff engine: turns base + head SubtreeGraphs into a SubtreeBundle.
 *
 * Mirrors the diff/aggregation pass in the original Python reference build
 * (the `build_dataset` function). See that file for the design rationale.
 */

import type {
  BundleEdge,
  BundleNode,
  EdgeStatus,
  FileDiff,
  FileGraph,
  GranularityDataset,
  NodeStatus,
  StatusCounts,
  SubtreeBundle,
  SubtreeGraph,
} from "./types.js";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Diff two subtree graphs (same subtree, base vs head) into a SubtreeBundle. */
export function diffSubtree(opts: {
  baseGraph: SubtreeGraph;
  headGraph: SubtreeGraph;
  dirtyFileIds?: Set<string>;
}): SubtreeBundle {
  const { baseGraph, headGraph } = opts;
  const dirty = opts.dirtyFileIds ?? new Set<string>();

  const fileIds = new Set<string>();
  for (const fid of baseGraph.keys()) fileIds.add(fid);
  for (const fid of headGraph.keys()) fileIds.add(fid);

  // ---- File-level nodes -------------------------------------------------
  type FileMeta = {
    status: NodeStatus;
    size: number;
    changeLines: number;
    packageId: string;
    isTest: boolean;
  };
  const fileMeta = new Map<string, FileMeta>();

  for (const fid of fileIds) {
    const b = baseGraph.get(fid);
    const h = headGraph.get(fid);
    let status: NodeStatus;
    let size: number;
    let changeLines: number;
    if (b && h) {
      if (b.blobSha !== h.blobSha) {
        status = "modified";
        changeLines = countDiffLines(unifiedDiff(b.source, h.source, { context: 0 }));
      } else {
        status = "unchanged";
        changeLines = 0;
      }
      size = h.edges.size;
    } else if (h) {
      status = "added";
      size = h.edges.size;
      changeLines = splitLines(h.source).length;
    } else if (b) {
      status = "removed";
      size = b.edges.size;
      changeLines = splitLines(b.source).length;
    } else {
      continue;
    }
    const pkgId = (h ?? b)?.packageId ?? "";
    const isTest = (h ?? b)?.isTest ?? false;
    fileMeta.set(fid, {
      status,
      size: Math.max(1, size),
      changeLines,
      packageId: pkgId,
      isTest,
    });
  }

  const fileNodes: BundleNode[] = [];
  for (const [fid, m] of fileMeta) {
    fileNodes.push({
      id: fid,
      label: basename(fid),
      title: fid,
      status: m.status,
      size: m.size,
      change_lines: m.changeLines,
      package: m.packageId,
      is_test: m.isTest,
      is_dirty: dirty.has(fid),
    });
  }

  // ---- File-level edges -------------------------------------------------
  const baseFileEdges = new Set<string>();
  const headFileEdges = new Set<string>();
  for (const [fid, g] of baseGraph) {
    for (const t of g.edges) baseFileEdges.add(edgeKey(fid, t));
  }
  for (const [fid, g] of headGraph) {
    for (const t of g.edges) headFileEdges.add(edgeKey(fid, t));
  }

  const fileEdges: BundleEdge[] = [];
  const unionEdges = new Set<string>();
  for (const e of baseFileEdges) unionEdges.add(e);
  for (const e of headFileEdges) unionEdges.add(e);
  for (const key of unionEdges) {
    const inBase = baseFileEdges.has(key);
    const inHead = headFileEdges.has(key);
    const [from, to] = splitEdgeKey(key);
    const status: EdgeStatus = inBase && inHead ? "unchanged" : inHead ? "added" : "removed";
    fileEdges.push({ from, to, status });
  }

  // Ensure "pkg:" virtual nodes appear in the file node list (Go adapter).
  const fileNodeIds = new Set(fileNodes.map((n) => n.id));
  for (const e of fileEdges) {
    if (e.to.startsWith("pkg:") && !fileNodeIds.has(e.to)) {
      fileNodes.push({
        id: e.to,
        label: packageLabel(e.to.slice(4)),
        title: e.to,
        status: "unchanged",
        size: 1,
        change_lines: 0,
      });
      fileNodeIds.add(e.to);
    }
  }

  // ---- Diffs ------------------------------------------------------------
  // Two flavours per file: a 3-line-context "compact" diff and a whole-file
  // "full" diff (huge context → a single hunk spanning the entire file).
  // buildHunks clamps the context window to the op list, so a very large
  // context value safely yields full-file output.
  const diffs: Record<string, FileDiff> = {};
  for (const fid of fileIds) {
    const meta = fileMeta.get(fid);
    if (!meta) continue;
    if (meta.status === "unchanged") continue;
    const b = baseGraph.get(fid);
    const h = headGraph.get(fid);
    const base = b?.source ?? "";
    const head = h?.source ?? "";
    const files = {
      fromFile: b ? `a/${fid}` : "/dev/null",
      toFile: h ? `b/${fid}` : "/dev/null",
    };
    const compact = unifiedDiff(base, head, { ...files, context: 3, maxBytes: 200_000 });
    if (!compact) continue;
    const full = unifiedDiff(base, head, {
      ...files,
      context: Number.MAX_SAFE_INTEGER,
      maxBytes: 200_000,
    });
    diffs[fid] = { compact, full: full || compact };
  }

  // ---- Package-level nodes ---------------------------------------------
  const basePkgFiles = new Map<string, Set<string>>();
  const headPkgFiles = new Map<string, Set<string>>();
  for (const [fid, g] of baseGraph) addToBucket(basePkgFiles, g.packageId, fid);
  for (const [fid, g] of headGraph) addToBucket(headPkgFiles, g.packageId, fid);

  const pkgIds = new Set<string>();
  for (const p of basePkgFiles.keys()) pkgIds.add(p);
  for (const p of headPkgFiles.keys()) pkgIds.add(p);

  const pkgChanged = new Map<string, Array<{ id: string; status: NodeStatus }>>();
  const sortedDiffFids = Object.keys(diffs).sort();
  for (const fid of sortedDiffFids) {
    const meta = fileMeta.get(fid);
    if (!meta) continue;
    const list = pkgChanged.get(meta.packageId) ?? [];
    list.push({ id: fid, status: meta.status });
    pkgChanged.set(meta.packageId, list);
  }

  const pkgNodes: BundleNode[] = [];
  for (const pid of pkgIds) {
    const bFiles = basePkgFiles.get(pid) ?? new Set<string>();
    const hFiles = headPkgFiles.get(pid) ?? new Set<string>();
    let status: NodeStatus;
    if (bFiles.size === 0) {
      status = "added";
    } else if (hFiles.size === 0) {
      status = "removed";
    } else {
      const xor = symmetricDifference(bFiles, hFiles);
      const shared = intersection(bFiles, hFiles);
      let sharedChanged = false;
      for (const fid of shared) {
        const b = baseGraph.get(fid);
        const h = headGraph.get(fid);
        if (b && h && b.blobSha !== h.blobSha) {
          sharedChanged = true;
          break;
        }
      }
      status = xor.size > 0 || sharedChanged ? "modified" : "unchanged";
    }
    const fileCount = hFiles.size > 0 ? hFiles.size : bFiles.size;
    const size = Math.max(1, fileCount);

    const members = new Set<string>();
    for (const f of bFiles) members.add(f);
    for (const f of hFiles) members.add(f);
    let changeLines = 0;
    let isTestOnly = members.size > 0;
    let hasDirty = false;
    for (const fid of members) {
      const m = fileMeta.get(fid);
      if (m) {
        changeLines += m.changeLines;
        if (!m.isTest) isTestOnly = false;
      } else {
        isTestOnly = false;
      }
      if (dirty.has(fid)) hasDirty = true;
    }

    const changedFiles = (pkgChanged.get(pid) ?? [])
      .slice()
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    pkgNodes.push({
      id: pid,
      label: packageLabel(pid),
      title: `${pid} (${size} files)`,
      status,
      size,
      change_lines: changeLines,
      is_test_only: isTestOnly,
      has_dirty: hasDirty,
      changed_files: changedFiles,
    });
  }

  // ---- Package-level edges ---------------------------------------------
  const basePkgEdges = new Set<string>();
  const headPkgEdges = new Set<string>();
  for (const [, g] of baseGraph) {
    for (const t of g.pkgEdges) {
      if (t !== g.packageId) basePkgEdges.add(edgeKey(g.packageId, t));
    }
  }
  for (const [, g] of headGraph) {
    for (const t of g.pkgEdges) {
      if (t !== g.packageId) headPkgEdges.add(edgeKey(g.packageId, t));
    }
  }

  const pkgEdges: BundleEdge[] = [];
  const unionPkgEdges = new Set<string>();
  for (const e of basePkgEdges) unionPkgEdges.add(e);
  for (const e of headPkgEdges) unionPkgEdges.add(e);
  for (const key of unionPkgEdges) {
    const inBase = basePkgEdges.has(key);
    const inHead = headPkgEdges.has(key);
    const [from, to] = splitEdgeKey(key);
    const status: EdgeStatus = inBase && inHead ? "unchanged" : inHead ? "added" : "removed";
    pkgEdges.push({ from, to, status });
  }

  // ---- Sort + counts ----------------------------------------------------
  fileNodes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  fileEdges.sort(compareEdges);
  pkgNodes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  pkgEdges.sort(compareEdges);

  const file: GranularityDataset = { nodes: fileNodes, edges: fileEdges };
  const pkg: GranularityDataset = { nodes: pkgNodes, edges: pkgEdges };

  return {
    file,
    package: pkg,
    counts: { file: countStatuses(file), package: countStatuses(pkg) },
    diffs,
  };
}

/** Count +/- lines in a unified diff string, excluding header/hunk lines. */
export function countDiffLines(unifiedDiffText: string): number {
  if (!unifiedDiffText) return 0;
  let n = 0;
  for (const line of unifiedDiffText.split("\n")) {
    if (!line) continue;
    if (
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("@@") ||
      line.startsWith("diff ")
    ) {
      continue;
    }
    if (line[0] === "+" || line[0] === "-") n += 1;
  }
  return n;
}

/** Build a unified-diff text mimicking Python's difflib.unified_diff. */
export function unifiedDiff(
  a: string,
  b: string,
  opts: { fromFile?: string; toFile?: string; context?: number; maxBytes?: number } = {},
): string {
  const fromFile = opts.fromFile ?? "";
  const toFile = opts.toFile ?? "";
  const context = opts.context ?? 3;
  const maxBytes = opts.maxBytes ?? 200_000;

  const aLines = splitLines(a);
  const bLines = splitLines(b);

  const ops = diffOps(aLines, bLines);
  const hunks = buildHunks(ops, aLines, bLines, context);
  if (hunks.length === 0) return "";

  const out: string[] = [];
  if (fromFile || toFile) {
    out.push(`--- ${fromFile}`);
    out.push(`+++ ${toFile}`);
  }
  for (const h of hunks) {
    out.push(formatHunkHeader(h));
    for (const line of h.lines) out.push(line);
  }
  let text = out.join("\n");
  if (text.length > maxBytes) {
    text = text.slice(0, maxBytes) + `\n... [truncated at ${maxBytes} bytes] ...\n`;
  }
  return text;
}

// ---------------------------------------------------------------------------
// Diff algorithm (Myers LCS via dynamic programming)
// ---------------------------------------------------------------------------

type OpTag = "equal" | "insert" | "delete";
interface Op {
  tag: OpTag;
  aIdx: number; // index in aLines (for equal/delete)
  bIdx: number; // index in bLines (for equal/insert)
}

/** Compute a list of edit ops via LCS. O(n*m) memory; fine for source files. */
function diffOps(a: readonly string[], b: readonly string[]): Op[] {
  const n = a.length;
  const m = b.length;

  // Trim common prefix/suffix to reduce DP size for typical edits.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    a[n - 1 - suffix] === b[m - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: Op[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ tag: "equal", aIdx: i, bIdx: i });
  }

  const aMid = a.slice(prefix, n - suffix);
  const bMid = b.slice(prefix, m - suffix);
  const nm = aMid.length;
  const mm = bMid.length;

  if (nm === 0 && mm === 0) {
    // nothing in the middle
  } else if (nm === 0) {
    for (let j = 0; j < mm; j++) {
      ops.push({ tag: "insert", aIdx: prefix, bIdx: prefix + j });
    }
  } else if (mm === 0) {
    for (let i = 0; i < nm; i++) {
      ops.push({ tag: "delete", aIdx: prefix + i, bIdx: prefix });
    }
  } else {
    // LCS table (rows = nm+1, cols = mm+1). Use a flat Int32Array.
    const cols = mm + 1;
    const dp = new Int32Array((nm + 1) * cols);
    for (let i = 1; i <= nm; i++) {
      const aLine = aMid[i - 1];
      for (let j = 1; j <= mm; j++) {
        if (aLine === bMid[j - 1]) {
          dp[i * cols + j] = (dp[(i - 1) * cols + (j - 1)] ?? 0) + 1;
        } else {
          const up = dp[(i - 1) * cols + j] ?? 0;
          const left = dp[i * cols + (j - 1)] ?? 0;
          dp[i * cols + j] = up >= left ? up : left;
        }
      }
    }
    // Backtrack into a temporary array, then reverse.
    const mid: Op[] = [];
    let i = nm;
    let j = mm;
    while (i > 0 && j > 0) {
      if (aMid[i - 1] === bMid[j - 1]) {
        mid.push({ tag: "equal", aIdx: prefix + i - 1, bIdx: prefix + j - 1 });
        i--;
        j--;
      } else {
        const up = dp[(i - 1) * cols + j] ?? 0;
        const left = dp[i * cols + (j - 1)] ?? 0;
        if (up >= left) {
          mid.push({ tag: "delete", aIdx: prefix + i - 1, bIdx: prefix + j });
          i--;
        } else {
          mid.push({ tag: "insert", aIdx: prefix + i, bIdx: prefix + j - 1 });
          j--;
        }
      }
    }
    while (i > 0) {
      mid.push({ tag: "delete", aIdx: prefix + i - 1, bIdx: prefix });
      i--;
    }
    while (j > 0) {
      mid.push({ tag: "insert", aIdx: prefix + i, bIdx: prefix + j - 1 });
      j--;
    }
    mid.reverse();
    for (const op of mid) ops.push(op);
  }

  for (let k = 0; k < suffix; k++) {
    ops.push({ tag: "equal", aIdx: n - suffix + k, bIdx: m - suffix + k });
  }
  return ops;
}

// ---------------------------------------------------------------------------
// Hunk builder (unified-diff format)
// ---------------------------------------------------------------------------

interface Hunk {
  aStart: number; // 1-based
  aCount: number;
  bStart: number; // 1-based
  bCount: number;
  lines: string[];
}

/** Group ops into hunks separated by >2*context unchanged lines. */
function buildHunks(
  ops: readonly Op[],
  aLines: readonly string[],
  bLines: readonly string[],
  context: number,
): Hunk[] {
  if (ops.length === 0) return [];

  // Find indices of change ops.
  const changeIdx: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op && op.tag !== "equal") changeIdx.push(i);
  }
  if (changeIdx.length === 0) return [];

  // Group change ops whose context windows overlap.
  type Group = { start: number; end: number }; // inclusive op indices
  const groups: Group[] = [];
  const firstIdx = changeIdx[0];
  if (firstIdx === undefined) return [];
  let curStart = Math.max(0, firstIdx - context);
  let curEnd = Math.min(ops.length - 1, firstIdx + context);
  for (let k = 1; k < changeIdx.length; k++) {
    const ci = changeIdx[k];
    if (ci === undefined) continue;
    const winStart = Math.max(0, ci - context);
    const winEnd = Math.min(ops.length - 1, ci + context);
    if (winStart <= curEnd + 1) {
      if (winEnd > curEnd) curEnd = winEnd;
    } else {
      groups.push({ start: curStart, end: curEnd });
      curStart = winStart;
      curEnd = winEnd;
    }
  }
  groups.push({ start: curStart, end: curEnd });

  const hunks: Hunk[] = [];
  for (const g of groups) {
    let aStart = -1;
    let bStart = -1;
    let aCount = 0;
    let bCount = 0;
    const lines: string[] = [];
    for (let i = g.start; i <= g.end; i++) {
      const op = ops[i];
      if (!op) continue;
      if (op.tag === "equal") {
        if (aStart < 0) {
          aStart = op.aIdx;
          bStart = op.bIdx;
        }
        const line = aLines[op.aIdx] ?? "";
        lines.push(` ${line}`);
        aCount++;
        bCount++;
      } else if (op.tag === "delete") {
        if (aStart < 0) {
          aStart = op.aIdx;
          bStart = op.bIdx;
        }
        const line = aLines[op.aIdx] ?? "";
        lines.push(`-${line}`);
        aCount++;
      } else {
        if (aStart < 0) {
          aStart = op.aIdx;
          bStart = op.bIdx;
        }
        const line = bLines[op.bIdx] ?? "";
        lines.push(`+${line}`);
        bCount++;
      }
    }
    if (aStart < 0) aStart = 0;
    if (bStart < 0) bStart = 0;
    hunks.push({
      aStart: aCount === 0 ? aStart : aStart + 1,
      aCount,
      bStart: bCount === 0 ? bStart : bStart + 1,
      bCount,
      lines,
    });
  }
  return hunks;
}

function formatHunkHeader(h: Hunk): string {
  const aRange = h.aCount === 1 ? `${h.aStart}` : `${h.aStart},${h.aCount}`;
  const bRange = h.bCount === 1 ? `${h.bStart}` : `${h.bStart},${h.bCount}`;
  return `@@ -${aRange} +${bRange} @@`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Split a source string into lines, matching Python's `splitlines()` (drops trailing empty). */
function splitLines(s: string): string[] {
  if (s === "") return [];
  const parts = s.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function basename(fileId: string): string {
  const idx = fileId.lastIndexOf("/");
  if (idx < 0) return fileId;
  const tail = fileId.slice(idx + 1);
  return tail || fileId;
}

function packageLabel(pid: string): string {
  if (!pid) return "(root)";
  const parts = pid.split("/");
  if (parts.length >= 2) return parts.slice(-2).join("/");
  return pid;
}

function edgeKey(from: string, to: string): string {
  return `${from} ${to}`;
}

function splitEdgeKey(key: string): [string, string] {
  const idx = key.indexOf(" ");
  return [key.slice(0, idx), key.slice(idx + 1)];
}

function compareEdges(a: BundleEdge, b: BundleEdge): number {
  if (a.from !== b.from) return a.from < b.from ? -1 : 1;
  if (a.to !== b.to) return a.to < b.to ? -1 : 1;
  return 0;
}

function addToBucket(map: Map<string, Set<string>>, key: string, value: string): void {
  let s = map.get(key);
  if (!s) {
    s = new Set<string>();
    map.set(key, s);
  }
  s.add(value);
}

function intersection<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): Set<T> {
  const out = new Set<T>();
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) out.add(x);
  return out;
}

function symmetricDifference<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): Set<T> {
  const out = new Set<T>();
  for (const x of a) if (!b.has(x)) out.add(x);
  for (const x of b) if (!a.has(x)) out.add(x);
  return out;
}

function countStatuses(ds: GranularityDataset): StatusCounts {
  const nodes: Record<NodeStatus, number> = { added: 0, removed: 0, modified: 0, unchanged: 0 };
  const edges: Record<EdgeStatus, number> = { added: 0, removed: 0, unchanged: 0 };
  for (const n of ds.nodes) nodes[n.status] += 1;
  for (const e of ds.edges) edges[e.status] += 1;
  return { nodes, edges };
}

// Re-export FileGraph for the rare consumer that imports it transitively.
export type { FileGraph };
