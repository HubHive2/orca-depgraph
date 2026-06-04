/**
 * `orca init` — repo bootstrap.
 *
 * Walks the current directory looking for language signals (go.mod,
 * tsconfig.json, pubspec.yaml, pyproject.toml), writes a starter
 * orca.config.json with whatever it could detect, and emits an
 * agent-prompt file describing how a coding agent should refine
 * the config from there.
 *
 * The auto-detector is intentionally conservative — it only fills in
 * fields it can read with high confidence. Path aliases, exclude
 * patterns, and edge cases are left for the agent (or the user) to
 * tighten up.
 */

import { readFile, writeFile, mkdir, stat, readdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { loadConfig } from "./config.js";
import type {
  BuiltinLanguage,
  FeaturePatternConfig,
  FeatureRoot,
  GroupConfig,
  OrcaConfig,
  SubtreeConfig,
} from "./types.js";

export interface InitOptions {
  /** Directory to scan and write into. Defaults to process.cwd(). */
  cwd: string;
  /** Overwrite an existing orca.config.json. Defaults to false. */
  force?: boolean;
}

export interface InitResult {
  configPath: string;
  agentPromptPath: string;
  /** Subtrees used to render the agent prompt (auto-detected or loaded
   *  from the existing config). */
  detected: SubtreeConfig[];
  warnings: string[];
  /** True if `orca.config.json` was written this run. False means an
   *  existing config was preserved and only the prompt was refreshed. */
  configWritten: boolean;
}

const SCAN_MAX_DEPTH = 3;
const SCAN_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "build",
  "dist",
  "out",
  ".dart_tool",
  "ios",
  "android",
  ".turbo",
  ".cache",
  "coverage",
  ".vscode",
  ".idea",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
]);

export async function orcaInit(opts: InitOptions): Promise<InitResult> {
  const cwd = resolve(opts.cwd);
  // The dep-graph tool's artifacts live under `.orca/depgraph/` so the
  // top-level `.orca/` namespace stays free for other per-workspace tooling.
  const depgraphDir = join(cwd, ".orca", "depgraph");
  const configPath = join(depgraphDir, "config.json");
  const agentDir = depgraphDir;
  const agentPromptPath = join(agentDir, "agent-instructions.md");

  const configExists = await exists(configPath);
  const warnings: string[] = [];

  // The prompt is always refreshed so it tracks the latest template. The
  // config is only written when (a) it doesn't exist yet, or (b) the caller
  // explicitly asked to overwrite via `force`. This makes the command safe
  // to re-run for prompt updates after the user has hand-tuned their config.
  let subtrees: SubtreeConfig[];
  let configWritten = false;

  // The parent dir must exist before either the config or the prompt
  // is written — on a fresh workspace, `.orca/depgraph/` doesn't exist
  // yet, and `writeFile` would otherwise fail with ENOENT.
  await mkdir(depgraphDir, { recursive: true });

  if (configExists && !opts.force) {
    try {
      const existing = await loadConfig(configPath);
      subtrees = existing.subtrees;
    } catch (err) {
      warnings.push(
        `Existing ${configPath} couldn't be parsed (${err instanceof Error ? err.message : String(err)}); falling back to auto-detect for the prompt.`,
      );
      subtrees = await detectSubtrees(cwd, warnings);
    }
  } else {
    subtrees = await detectSubtrees(cwd, warnings);
    const config: OrcaConfig = {
      version: 1,
      subtrees,
      features: buildFeaturesConfig(subtrees),
    };
    await writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
    configWritten = true;
  }

  await writeFile(agentPromptPath, agentInstructions(subtrees, warnings), "utf8");

  return {
    configPath,
    agentPromptPath,
    detected: subtrees,
    warnings,
    configWritten,
  };
}

async function detectSubtrees(
  cwd: string,
  warnings: string[],
): Promise<SubtreeConfig[]> {
  const signals = await scan(cwd);
  const detected: SubtreeConfig[] = [];
  for (const sig of signals) {
    try {
      const subtree = await buildSubtreeFromSignal(cwd, sig);
      if (subtree !== null) {
        subtree.groups = await detectGroupsForSubtree(cwd, subtree);
        subtree.featureRoots = await detectFeatureRootsForSubtree(cwd, subtree);
        detected.push(subtree);
      }
    } catch (err) {
      warnings.push(
        `Skipping ${sig.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return detected;
}

// ---------------------------------------------------------------------------
// Repo scan
// ---------------------------------------------------------------------------

interface Signal {
  language: BuiltinLanguage;
  /** Repo-relative directory that holds the language marker file. */
  path: string;
  /** The marker filename (e.g. "go.mod"). */
  marker: string;
}

async function scan(root: string): Promise<Signal[]> {
  const out: Signal[] = [];
  await walk(root, root, 0, out);
  return out;
}

async function walk(
  root: string,
  dir: string,
  depth: number,
  out: Signal[],
): Promise<void> {
  if (depth > SCAN_MAX_DEPTH) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const e of entries) {
    if (e.isFile()) {
      const sig = detectSignal(e.name);
      if (sig !== null) {
        out.push({
          language: sig,
          path: toForwardSlash(relative(root, dir)) || ".",
          marker: e.name,
        });
      }
    }
  }

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (SCAN_SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
    await walk(root, join(dir, e.name), depth + 1, out);
  }
}

function detectSignal(filename: string): BuiltinLanguage | null {
  switch (filename) {
    case "go.mod":
      return "go";
    case "tsconfig.json":
    case "jsconfig.json":
      return "typescript";
    case "pubspec.yaml":
      return "dart";
    case "pyproject.toml":
    case "setup.py":
      return "python";
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Subtree builders (per language)
// ---------------------------------------------------------------------------

async function buildSubtreeFromSignal(
  cwd: string,
  sig: Signal,
): Promise<SubtreeConfig | null> {
  switch (sig.language) {
    case "go":
      return buildGoSubtree(cwd, sig);
    case "typescript":
      return buildTypeScriptSubtree(cwd, sig);
    case "dart":
      return buildDartSubtree(cwd, sig);
    case "python":
      return buildPythonSubtree(cwd, sig);
  }
}

async function buildGoSubtree(cwd: string, sig: Signal): Promise<SubtreeConfig | null> {
  const goMod = await readFile(join(cwd, sig.path, sig.marker), "utf8");
  const moduleMatch = goMod.match(/^module\s+(\S+)\s*$/m);
  const moduleId = moduleMatch ? moduleMatch[1] : undefined;
  return {
    name: defaultName(sig.path, "go"),
    language: "go",
    subpath: sig.path,
    moduleId,
    includeTests: true,
    excludeDirs: ["vendor"],
  };
}

async function buildTypeScriptSubtree(
  cwd: string,
  sig: Signal,
): Promise<SubtreeConfig | null> {
  const raw = await readFile(join(cwd, sig.path, sig.marker), "utf8");
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(stripJsonComments(raw)) as Record<string, unknown>;
  } catch {
    // tsconfig may include trailing commas / comments we don't handle.
  }
  const compilerOptions = (parsed["compilerOptions"] ?? {}) as Record<string, unknown>;
  const baseUrl = typeof compilerOptions["baseUrl"] === "string"
    ? (compilerOptions["baseUrl"] as string)
    : ".";
  const paths = (compilerOptions["paths"] ?? {}) as Record<string, string[]>;
  const aliases = Object.entries(paths).flatMap(([prefix, targets]) => {
    const target = Array.isArray(targets) && typeof targets[0] === "string"
      ? targets[0]
      : null;
    if (target === null) return [];
    return [{ prefix: prefix.replace(/\*$/, ""), target: target.replace(/\*$/, "") }];
  });

  // baseUrl is relative to the tsconfig file; subpath is the directory the
  // source actually lives in. If baseUrl is "src" we should set subpath to
  // join(sig.path, "src").
  const subpath = sig.path === "." ? baseUrl.replace(/^\.\//, "") : sig.path;

  return {
    name: defaultName(subpath, "website"),
    language: "typescript",
    subpath,
    includeTests: true,
    excludeDirs: [".next", "node_modules"],
    excludePatterns: ["*.d.ts"],
    pathAliases: aliases.length > 0 ? aliases : undefined,
  };
}

async function buildDartSubtree(cwd: string, sig: Signal): Promise<SubtreeConfig | null> {
  const pubspec = await readFile(join(cwd, sig.path, sig.marker), "utf8");
  const nameMatch = pubspec.match(/^name:\s*([A-Za-z0-9_]+)/m);
  const moduleId = nameMatch ? nameMatch[1] : undefined;
  // Flutter convention: `test/` is a sibling of `lib/`. If it exists, list it
  // as a testPath so test files become nodes and the testing heatmap lights up.
  const testRel = sig.path === "." ? "test" : `${sig.path}/test`;
  const testPaths: string[] = (await exists(join(cwd, testRel))) ? [testRel] : [];
  return {
    name: defaultName(sig.path, "mobile"),
    language: "dart",
    // Dart source lives under `lib/` by convention.
    subpath: sig.path === "." ? "lib" : `${sig.path}/lib`,
    moduleId,
    includeTests: true,
    generatedPatterns: ["*.g.dart", "*.freezed.dart"],
    ...(testPaths.length > 0 ? { testPaths } : {}),
  };
}

async function buildPythonSubtree(
  cwd: string,
  sig: Signal,
): Promise<SubtreeConfig | null> {
  let moduleId: string | undefined;
  if (sig.marker === "pyproject.toml") {
    const toml = await readFile(join(cwd, sig.path, sig.marker), "utf8");
    const nameMatch = toml.match(/^name\s*=\s*["']([^"']+)["']/m);
    moduleId = nameMatch ? nameMatch[1] : undefined;
  }
  // Python convention: tests sometimes live in a sibling `tests/` directory.
  // Probe both names and add whatever exists; if tests are colocated, the
  // path heuristic catches them via `_test.py` / `/tests/` substrings.
  const testPaths: string[] = [];
  for (const candidate of ["tests", "test"]) {
    const rel = sig.path === "." ? candidate : `${sig.path}/${candidate}`;
    if (await exists(join(cwd, rel))) testPaths.push(rel);
  }
  return {
    name: defaultName(sig.path, "python"),
    language: "python",
    subpath: sig.path,
    moduleId,
    includeTests: true,
    excludeDirs: ["__pycache__", ".venv", "venv", ".tox"],
    ...(testPaths.length > 0 ? { testPaths } : {}),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultName(subpath: string, fallback: string): string {
  if (subpath === "." || subpath === "") return fallback;
  const segs = subpath.split("/");
  return segs[segs.length - 1] || fallback;
}

function toForwardSlash(p: string): string {
  return p.replace(/\\/g, "/");
}

function stripJsonComments(text: string): string {
  // Naive: drops // and /* */ comments. Good enough for tsconfig.json.
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,\s*([}\]])/g, "$1");
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Group seeding + features synthesis
// ---------------------------------------------------------------------------

/**
 * Common top-level dir names that suggest a meaningful structural group.
 * Per-language because conventions differ — Go's `cmd/pkg/api` is unlike
 * a Next.js app's `app/features/shared`.
 *
 * We only emit a group entry when the directory actually exists AND contains
 * source files, so we don't pollute the config with no-ops.
 */
const GROUP_CANDIDATES: Record<BuiltinLanguage, string[]> = {
  go: [
    "cmd", "pkg", "api", "services", "service", "app", "domain", "ports",
    "storage", "internal", "handlers", "controllers", "router", "routes",
    "config", "common", "utilities", "utils",
  ],
  typescript: [
    "app", "src", "features", "shared", "lib", "components", "hooks",
    "pages", "routes", "server", "api", "modules", "core", "utils",
    "store", "context", "providers",
  ],
  dart: [
    "features", "presentation", "domain", "data", "core", "shared",
    "common", "ui", "screens", "widgets", "services",
  ],
  python: [
    "api", "core", "services", "models", "handlers", "tasks", "workers",
    "utils", "common", "domain", "infra", "infrastructure",
  ],
};

/**
 * Walk one level inside the subtree's source root and emit a group for each
 * top-level directory that matches a known structural candidate AND looks
 * like it actually holds source (i.e. isn't empty / isn't a build artifact).
 *
 * Group `prefix` is set relative to the same path-space `featureOf` /
 * `groupForId` see in the viewer: AFTER `stripPrefixes` is applied. We make
 * that work by making `prefix` start with the dir name directly — and we
 * configure `features.stripPrefixes` to remove the common parent (e.g.
 * `website/src/`) so both worlds agree.
 */
async function detectGroupsForSubtree(
  cwd: string,
  sub: SubtreeConfig,
): Promise<GroupConfig[] | undefined> {
  const lang = sub.language as BuiltinLanguage;
  const candidates = GROUP_CANDIDATES[lang];
  if (!candidates) return undefined;

  // Two-level walk: most repos have meaningful structure either at
  // `subpath/*` (Go, Dart's lib/) or at `subpath/src/*` (Next.js / Vite TS).
  // Walk the first level and, if a `src` (or sometimes `lib`) shim exists,
  // pivot the group root one level deeper. The viewer strips the same
  // shim via `features.stripPrefixes`, so the recorded prefixes match what
  // fileIds look like at runtime.
  const SHIM_DIRS = sub.language === "typescript" ? ["src"] : [];

  let rootAbs = join(cwd, sub.subpath);
  let entries;
  try {
    entries = await readdir(rootAbs, { withFileTypes: true });
  } catch {
    return undefined;
  }
  let dirs = entries.filter((e) => e.isDirectory());

  // If a `src/`-style shim exists, descend into it — the meaningful
  // structural split lives one level deeper. (TS Next.js / Vite apps
  // typically have `src/app`, `src/features`, `src/shared`; treating
  // `src` itself as a single group would collapse the whole subtree.)
  const shim = SHIM_DIRS.find((d) => dirs.some((e) => e.name === d));
  if (shim) {
    rootAbs = join(rootAbs, shim);
    try {
      entries = await readdir(rootAbs, { withFileTypes: true });
      dirs = entries.filter((e) => e.isDirectory());
    } catch {
      return undefined;
    }
  }

  const present = new Set<string>();
  for (const e of dirs) {
    if (SCAN_SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
    // Skip dirs that are almost certainly tests/build artifacts/static
    // assets — they make noisy groups with count 0.
    if (/^(public|assets|static|docs|test|tests|__tests__|coverage|build|dist)$/.test(e.name)) continue;
    if (/\.test$/.test(e.name)) continue; // e.g. a stray `foo.test` directory
    present.add(e.name);
  }
  if (present.size < 2) return undefined; // a single dir isn't worth grouping.

  const ordered = candidates.filter((d) => present.has(d));
  // Also pick up any unexpected top-level dirs the user has — they probably
  // want them grouped too. Append after the canonical ones, alphabetical.
  const extras = [...present].filter((d) => !candidates.includes(d)).sort();
  const all = [...ordered, ...extras];
  if (all.length === 0) return undefined;

  return all.map<GroupConfig>((dir) => ({ name: dir, prefix: `${dir}/` }));
}

/**
 * Build a `FeaturePatternConfig` that captures feature directories AND the
 * structural groups we just detected, so the viewer's feature ring doesn't
 * lump everything outside `features/`/`domain/` into one `__shared__` blob.
 *
 * Two flavours, picked by whether the auto-detector found any feature
 * folders (`features/`, `domain/`, etc.) in any subtree:
 *
 *  - **With feature folders present**: features are declared per-subtree
 *    via `featureRoots`. Emit no `pattern` here — a top-level-dir
 *    catch-all would mislabel everything outside the feature folder
 *    (e.g. `core/`, `cmd/`, `config/`) as a feature, which is wrong.
 *    Code that doesn't live under a feature folder is non-feature
 *    structural code and belongs in `groups`, not in the feature ring.
 *
 *  - **Without feature folders**: we have no signal at all about where
 *    features live, so the generous catch-all `^([^/]+)/` is the best
 *    starting point — every node gets *some* feature label and the
 *    user/agent refines from there.
 */
function buildFeaturesConfig(
  subtrees: SubtreeConfig[],
): FeaturePatternConfig | undefined {
  if (subtrees.length === 0) return undefined;

  // stripPrefixes maps a fileId back to "subtree-relative-but-stripped" form
  // so the regex patterns see e.g. `features/foo/...` instead of
  // `website/src/features/foo/...`. We add one strip per TypeScript-like
  // subtree whose code lives under `src/`, plus each subtree's own subpath
  // base name (so the `src/` strip works regardless of how the user named
  // the top-level subtree dir).
  const strips = new Set<string>();
  for (const sub of subtrees) {
    // The viewer already trims the `<subtree>::` prefix that merged-view ids
    // carry, so we only need to strip the *intra-subtree* parents.
    if (sub.language === "typescript") {
      strips.add("src/");
    }
  }

  const hasFeatureFolders = subtrees.some(
    (s) => Array.isArray(s.featureRoots) && s.featureRoots.length > 0,
  );

  if (hasFeatureFolders) {
    return strips.size > 0 ? { stripPrefixes: [...strips] } : undefined;
  }

  return {
    pattern: [
      "^(?:features|domain)\\/([^/]+)\\/",
      "^([^/]+)\\/", // catch-all: bucket by top-level dir
    ],
    stripPrefixes: [...strips],
  };
}

// ---------------------------------------------------------------------------
// FeatureRoot seeding
// ---------------------------------------------------------------------------

/**
 * Directory names that conventionally hold feature-first code (one subdir
 * per vertical slice). Per-language because conventions differ.
 */
const FEATURE_FIRST_DIRS: Record<BuiltinLanguage, string[]> = {
  go: ["domain", "features", "modules"],
  typescript: ["features", "modules", "domains", "pages"],
  dart: ["features", "modules", "presentation"],
  python: ["features", "domains", "modules"],
};

/**
 * Elemental layer detection: a directory whose files match one of these
 * filename patterns is treated as a flat "elemental" layer — feature key
 * captured from the filename. The patterns share capture-group-1 conventions
 * so we can swap them in directly as a featureRoot's filenamePattern.
 */
const ELEMENTAL_FILENAME_PATTERNS: Record<BuiltinLanguage, string[]> = {
  go: [
    "^([a-z][a-z0-9_]*)_routes\\.go$",
    "^([a-z][a-z0-9_]*)\\.routes\\.go$",
    "^([a-z][a-z0-9_]*)\\.service\\.go$",
    "^([a-z][a-z0-9_]*)_service\\.go$",
    "^([a-z][a-z0-9_]*)_handler\\.go$",
    "^([a-z][a-z0-9_]*)_handlers\\.go$",
    "^([a-z][a-z0-9_]*)_controller\\.go$",
    "^([a-z][a-z0-9_]*)_repository\\.go$",
    "^([a-z][a-z0-9_]*)_repo\\.go$",
  ],
  typescript: [
    "^([a-z][a-z0-9-]*)\\.api\\.tsx?$",
    "^([a-z][a-z0-9-]*)\\.service\\.tsx?$",
    "^([a-z][a-z0-9-]*)\\.controller\\.tsx?$",
    "^([a-z][a-z0-9-]*)\\.actions\\.tsx?$",
    "^([a-z][a-z0-9-]*)\\.routes?\\.tsx?$",
  ],
  dart: [
    "^([a-z][a-z0-9_]*)_api\\.service\\.dart$",
    "^([a-z][a-z0-9_]*)_service\\.dart$",
    "^([a-z][a-z0-9_]*)_repository\\.dart$",
    "^([a-z][a-z0-9_]*)_repo\\.dart$",
  ],
  python: [
    "^([a-z][a-z0-9_]*)_service\\.py$",
    "^([a-z][a-z0-9_]*)_handler\\.py$",
    "^([a-z][a-z0-9_]*)_repository\\.py$",
    "^([a-z][a-z0-9_]*)_routes\\.py$",
  ],
};

/**
 * Walk a subtree to discover feature roots — places where features live.
 * Detects two complementary shapes:
 *
 *  - **feature-first** (`domain/<feature>/...`): a known top-level dir
 *    whose children are mostly subdirectories. The feature key is the
 *    subdir name.
 *
 *  - **elemental** (`services/<feature>.service.go`): a directory whose
 *    immediate files follow a `<feature><suffix>` naming pattern. The
 *    feature key is captured from the filename.
 *
 * Elemental detection scans both top-level dirs and one level deeper, so
 * conventions like `api/routes/<feature>_routes.go` are picked up.
 *
 * Output ordering: feature-first roots first, then elemental roots — the
 * viewer matches in order, and we want canonical "domain" detection to win
 * over coincidental filename matches when paths happen to overlap.
 */
async function detectFeatureRootsForSubtree(
  cwd: string,
  sub: SubtreeConfig,
): Promise<FeatureRoot[] | undefined> {
  const lang = sub.language as BuiltinLanguage;
  if (!FEATURE_FIRST_DIRS[lang]) return undefined;

  // Walk root: same shim logic as detectGroupsForSubtree so TS Next.js
  // apps are scanned at `src/` rather than the package root.
  const SHIM_DIRS = lang === "typescript" ? ["src"] : [];
  let scanRootAbs = join(cwd, sub.subpath);
  let scanRootRel = ""; // subtree-relative path of the scan root
  let topEntries: import("node:fs").Dirent[];
  try {
    topEntries = await readdir(scanRootAbs, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const shim = SHIM_DIRS.find((d) => topEntries.some((e) => e.isDirectory() && e.name === d));
  if (shim) {
    scanRootAbs = join(scanRootAbs, shim);
    scanRootRel = `${shim}/`;
    try {
      topEntries = await readdir(scanRootAbs, { withFileTypes: true });
    } catch {
      return undefined;
    }
  }

  const roots: FeatureRoot[] = [];
  const seenPaths = new Set<string>();

  // 1. Feature-first: known dirs with >=2 subdirectories.
  for (const candidate of FEATURE_FIRST_DIRS[lang]) {
    const hit = topEntries.find((e) => e.isDirectory() && e.name === candidate);
    if (!hit) continue;
    const childAbs = join(scanRootAbs, candidate);
    const subdirs = await countSubdirs(childAbs);
    if (subdirs < 2) continue;
    const path = `${scanRootRel}${candidate}`;
    seenPaths.add(path);
    roots.push({ path, style: "feature-first", layer: candidate });
  }

  // 2. Elemental: scan top-level dirs (depth 1) and one nested level
  //    (depth 2) for filename-pattern matches.
  const patterns = ELEMENTAL_FILENAME_PATTERNS[lang] || [];
  if (patterns.length === 0) return roots.length ? roots : undefined;

  const candidates: Array<{ abs: string; relativeToSubpath: string }> = [];
  for (const e of topEntries) {
    if (!e.isDirectory()) continue;
    if (SCAN_SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
    const abs = join(scanRootAbs, e.name);
    candidates.push({ abs, relativeToSubpath: `${scanRootRel}${e.name}` });
    let inner: import("node:fs").Dirent[];
    try { inner = await readdir(abs, { withFileTypes: true }); }
    catch { inner = []; }
    for (const ie of inner) {
      if (!ie.isDirectory()) continue;
      if (SCAN_SKIP_DIRS.has(ie.name) || ie.name.startsWith(".")) continue;
      candidates.push({
        abs: join(abs, ie.name),
        relativeToSubpath: `${scanRootRel}${e.name}/${ie.name}`,
      });
    }
  }

  for (const c of candidates) {
    if (seenPaths.has(c.relativeToSubpath)) continue;
    // Don't shadow a feature-first root: if this candidate sits *inside*
    // an already-claimed feature-first dir, skip it.
    let shadowed = false;
    for (const claimed of seenPaths) {
      if (c.relativeToSubpath.startsWith(`${claimed}/`)) { shadowed = true; break; }
    }
    if (shadowed) continue;
    const best = await findBestElementalPattern(c.abs, patterns);
    if (!best) continue;
    seenPaths.add(c.relativeToSubpath);
    roots.push({
      path: c.relativeToSubpath,
      style: "elemental",
      filenamePattern: best.pattern,
      layer: c.relativeToSubpath.split("/").pop() || c.relativeToSubpath,
    });
  }

  return roots.length ? roots : undefined;
}

async function countSubdirs(dirAbs: string): Promise<number> {
  let entries;
  try { entries = await readdir(dirAbs, { withFileTypes: true }); }
  catch { return 0; }
  let count = 0;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (SCAN_SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
    count++;
  }
  return count;
}

/**
 * Pick the filename pattern that captures the most distinct features in a
 * directory. We require ≥2 distinct features AND ≥40% of the directory's
 * files to match, so a single oddly-named file doesn't trip the heuristic.
 */
async function findBestElementalPattern(
  dirAbs: string,
  patterns: string[],
): Promise<{ pattern: string; coverage: number; distinct: number } | null> {
  let entries;
  try { entries = await readdir(dirAbs, { withFileTypes: true }); }
  catch { return null; }
  const files = entries
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .map((e) => e.name);
  if (files.length < 2) return null;

  let best: { pattern: string; coverage: number; distinct: number } | null = null;
  for (const pat of patterns) {
    let re: RegExp;
    try { re = new RegExp(pat); } catch { continue; }
    const distinct = new Set<string>();
    let hits = 0;
    for (const f of files) {
      const m = f.match(re);
      if (m && m[1]) {
        hits++;
        distinct.add(m[1]);
      }
    }
    if (distinct.size < 2) continue;
    const coverage = hits / files.length;
    if (coverage < 0.4) continue;
    if (!best || distinct.size > best.distinct || (distinct.size === best.distinct && coverage > best.coverage)) {
      best = { pattern: pat, coverage, distinct: distinct.size };
    }
  }
  return best;
}

function agentInstructions(
  detected: SubtreeConfig[],
  warnings: string[],
): string {
  const detectedList = detected.length === 0
    ? "_No subtrees were auto-detected. You need to fill them in from scratch._"
    : detected.map((s) => `- **${s.name}** (\`${s.language}\`) at \`${s.subpath}\``).join("\n");

  const warningsBlock = warnings.length === 0
    ? "_None._"
    : warnings.map((w) => `- ${w}`).join("\n");

  return `# Orca — agent setup instructions

You are helping the user configure **Orca**, a multi-language dependency-graph
tool that runs in this repository. A starter \`orca.config.json\` has been
written in the repo root by \`orca init\`. Your job is to **review and refine
it** so the resulting graph clusters the codebase by **feature**, not by
folder structure.

The auto-detector is intentionally generous about top-level dirs (it dumps
them all into \`groups\`). It cannot guess what the actual features of the
product are — only you, reading the code, can do that. The work below is
mandatory; **do not skip directly to editing the JSON.**

## What was auto-detected

${detectedList}

## What still needs your attention

${warningsBlock}

## STEP 0 — Feature enumeration (MANDATORY, do this FIRST)

Before you touch \`featureRoots\`, \`features.pattern\`, or anything else
in the config, you must complete the following enumeration. Write the
result out (in your chat / scratch space — it does not need to be saved
to a file). Only after this enumeration is complete may you edit the
JSON.

### 0.1 — Identify every feature

For each subtree, **list every feature in the codebase by name**. A
feature is a vertical slice of business functionality — \`billing\`,
\`auth\`, \`checkout\`, \`onboarding\`, etc. Not technical layers (those
are *groups*, see step 1).

Read the code to figure out the feature list. Useful starting points:
- README / docs / package manifest descriptions
- A \`features/\`, \`domain/\`, \`modules/\`, or \`usecases/\` directory
- HTTP route names, top-level CLI subcommands, navigation items
- File-name prefixes that recur across multiple layers
  (\`billing_*\`, \`*_billing.*\`, \`user_*\`, etc.)

Aim for a list of 5–30 features per subtree. If you can only find one
or two, you have not looked hard enough — keep reading. If you have
50+, you are probably listing files, not features; coarsen.

### 0.2 — Locate each feature's code

For **every** feature in your list, find where its files live. Use \`ls\`,
\`grep\`, or \`find\` aggressively. Classify each feature into exactly one
of these three shapes:

| Shape | What it looks like | How you'll declare it |
|---|---|---|
| **A. Single folder** | All of \`billing\`'s code is under \`domain/billing/\` (or \`features/billing/\`, etc.) | A \`featureRoots\` entry, \`style: "feature-first"\` |
| **B. Named convention across folders** | Files are scattered but share a token: \`services/billing.service.go\`, \`api/routes/billing_routes.go\`, \`storage/billing_repo.go\` — all contain \`billing\` in the filename | One or more \`featureRoots\` entries, \`style: "elemental"\`, with a \`filenamePattern\` whose **capture group 1** is the feature name |
| **C. Scattered with no convention** | Files live in unrelated folders and the feature name is **not** in the path or filename: \`usecases/place_order.dart\`, \`repositories/order_repo.dart\`, \`widgets/cart_screen.dart\` all belong to the \`checkout\` feature | A \`features.explicit\` entry with one or more regex patterns |

Write down, for each feature, **which shape it has and the path/pattern
that proves it.** Example scratch output:

\`\`\`
billing      → A — domain/billing/
auth         → B — services/auth.service.go, api/routes/auth_routes.go
checkout     → C — lib/usecases/place_order.dart,
                   lib/usecases/cart_*.dart,
                   lib/repositories/order_repo.dart,
                   lib/widgets/cart_screen.dart
\`\`\`

### 0.3 — Decide each feature's declaration

Translate the table above into Orca config entries:

- **Shape A → \`featureRoots\` (feature-first).** Each top-level folder
  that contains one subdir per feature becomes one root. Multiple
  features that share the same parent (e.g. all of \`domain/*\`) need
  **one** root entry, not one per feature.
- **Shape B → \`featureRoots\` (elemental).** One root per layer
  directory (\`services/\`, \`api/routes/\`, …) with a \`filenamePattern\`
  whose capture group 1 yields the feature name. **Verify by tracing
  three real filenames** through your regex before adding it.
- **Shape C → \`features.explicit\`.** One entry per feature, named
  after the feature, with a \`patterns\` array of one or more regex
  strings. Patterns are tested against the subtree-relative path
  *after* \`features.stripPrefixes\` is applied.

For features with mixed shapes (e.g. \`billing\` has a \`domain/billing/\`
folder AND a \`services/billing.service.go\` file), declare all the
contributing \`featureRoots\` so the viewer pulls them into one cluster.
Use the **same name spelling/casing** across all of them — \`billing\`
in one root and \`billings\` in another produces two clusters.

### 0.4 — Coverage check

After declaring everything, **every file you care about must map to a
feature.** Walk back through your list and confirm:

- No feature was forgotten.
- No declaration matches the *wrong* files (especially elemental
  filenamePattern regexes — easy to over-match).
- Files that aren't features (e.g. \`config/\`, \`utilities/\`, \`shared/\`)
  are routed to \`groups\` (next section), not \`featureRoots\`.

Only now may you edit \`orca.config.json\`.

## Structural groups (per-subtree, for non-feature code)

Once features are declared, look at what's left — the code that has no
feature semantics. This is the layer/infra code: \`cmd/\`, \`config/\`,
\`utilities/\`, \`shared/\`, \`internal/\`, etc. These belong in the subtree's
\`groups\` array so users can collapse them in the viewer.

The init step seeded \`groups\` with every top-level directory it found.
**Prune** that list:

- Drop any group whose directory you've already claimed via a
  \`featureRoot\` (don't double-list \`domain/\` if it's a feature-first
  root).
- Drop any group that ends up with a count of 0 once you run \`orca\`.
- Keep the order tight: \`groups\` are matched **first-match-wins**, so
  list more specific prefixes before broader ones.

## What each dir is (cheat sheet)

| If the dir... | Use... |
|---|---|
| Is an independent project (own go.mod/tsconfig/pubspec) | A new **subtree** |
| Holds **feature subdirectories** (one dir per feature) | A \`featureRoots\` entry with \`style: "feature-first"\` |
| Holds **flat files named \`<feature>.<role>.<ext>\`** | A \`featureRoots\` entry with \`style: "elemental"\` + \`filenamePattern\` |
| Holds **scattered files** for a feature with no naming token | A \`features.explicit\` entry per affected feature |
| Is structural infra with no feature semantics (\`cmd/\`, \`shared/\`, \`config/\`, \`utilities/\`) | A \`groups\` entry (collapsible in the viewer) |
| Is tests-only (\`test/\`, \`__tests__/\`, \`*.test\`) | An entry in \`excludeDirs\` |
| Is build output (\`dist/\`, \`build/\`, \`.next/\`) | Already in defaults; don't list |

## Field reference

For each subtree, verify and improve:

1. **\`subpath\`** — the directory under the repo root that contains source
   for that language. Should be the smallest path that contains all the
   files you want graphed.

2. **\`moduleId\`** — the module/package name used in import statements:
   - **Go**: the \`module\` declaration in \`go.mod\` (e.g. \`github.com/foo/bar\`).
   - **Dart**: the \`name:\` in \`pubspec.yaml\` (e.g. \`mobile\`).
   - **Python**: the package name in \`pyproject.toml\` \`[project]\` or the
     top-level package directory.
   - **TypeScript**: not used (resolution is fully path-based).

3. **\`pathAliases\`** (TypeScript only) — array of \`{prefix, target}\`
   objects matching the project's \`tsconfig.json\` \`paths\`. Aliases are
   **subtree-relative** (target paths are relative to \`subpath\`, not the
   repo root). Example:
   \`\`\`json
   "pathAliases": [
     { "prefix": "@/core/", "target": "src/app/core/" },
     { "prefix": "@/", "target": "src/" }
   ]
   \`\`\`
   Sort longest-prefix-first.

4. **\`excludeDirs\`** — directory basenames to skip during the walk.
   Defaults are sensible (\`node_modules\`, \`.next\`, etc.) — only add if the
   repo has generated/vendored code in non-standard places.

5. **\`excludePatterns\`** — glob patterns (\`*.foo\`, \`**/bar/*\`) for files
   to skip. Useful for generated files Orca shouldn't index.

6. **\`generatedPatterns\`** — same as \`excludePatterns\` but semantically
   for generated code (so it shows up in the right log message).

7. **\`includeTests\`** — \`true\` by default. Set to \`false\` if test files
   should not appear as nodes in the graph.

8. **\`testPaths\`** — extra repo-relative directories that hold tests
   living *outside* \`subpath\`. Used when tests aren't colocated with
   source. Files found here are listed, parsed, and force-tagged
   \`is_test: true\`, so the viewer's testing-heatmap counts them.
   \`\`\`json
   "subpath": "mobile/lib",
   "testPaths": ["mobile/test"]
   \`\`\`
   Common cases:
   - **Flutter/Dart** — source in \`lib/\`, tests in sibling \`test/\`.
   - **Python (src layout)** — source in \`src/\`, tests in sibling \`tests/\`.
   When tests are colocated with source (Go \`_test.go\`, TS \`.test.ts\`),
   leave this empty — the path-suffix heuristic already catches them.

9. **\`groups\`** — array of named structural groups. Each group has
   \`name\` plus exactly one of \`prefix\` (literal path prefix) or
   \`pattern\` (regex). Order matters — first match wins. Example:
   \`\`\`json
   "groups": [
     { "name": "routing", "prefix": "src/app/" },
     { "name": "shared", "prefix": "src/shared/" },
     { "name": "lib",    "prefix": "src/lib/" }
   ]
   \`\`\`
   These are shown as collapsible mega-nodes in the viewer. Collapsing
   replaces every member node with one node, and aggregates incoming /
   outgoing edges. Useful for hiding noise (the "routing" or "shared"
   layer often dominates the graph).

   **Pattern vs. prefix:** prefer \`prefix\` for cheap exact matches
   (\`"app/"\`). Use \`pattern\` (regex) when you need a more flexible
   match, e.g. \`"^services\\\\/[^/]+\\\\.service\\\\.go$"\` for flat service files.

10. **\`featureRoots\`** — declares **where features live** in this
    subtree and **how** the feature key is extracted. The viewer reads
    this to (a) cluster files of the same feature together and (b) colour
    each node's border by which layer it came from. Each root has:
    - \`path\` — subtree-relative directory holding the layer.
    - \`style\` — \`"feature-first"\` or \`"elemental"\`.
    - \`filenamePattern\` — *required for elemental*, optional otherwise.
      A regex with one capture group; capture #1 is the feature name.
      Tested against the filename relative to \`path\`.
    - \`layer\` — display name (drives border colour). Defaults to the
      basename of \`path\`.

    **Feature-first example** (a Go server's domain layer):
    \`\`\`json
    { "path": "domain", "style": "feature-first", "layer": "domain" }
    \`\`\`
    Files like \`domain/business/post.go\`, \`domain/business/storage.go\`
    all map to feature \`business\`, layer \`domain\`.

    **Elemental example** (a Go server's services layer):
    \`\`\`json
    {
      "path": "services",
      "style": "elemental",
      "filenamePattern": "^([a-z][a-z0-9_]*)\\\\.service\\\\.go$",
      "layer": "services"
    }
    \`\`\`
    \`services/business.service.go\` → feature \`business\`, layer
    \`services\`. Combined with the domain root above, \`business\` becomes
    one cluster pulling files from both layers.

    **Combined example** — a mixed-architecture Go server:
    \`\`\`json
    "featureRoots": [
      { "path": "domain", "style": "feature-first" },
      { "path": "services", "style": "elemental",
        "filenamePattern": "^([a-z_]+)\\\\.service\\\\.go$" },
      { "path": "api/routes", "style": "elemental",
        "filenamePattern": "^([a-z_]+)_routes\\\\.go$" }
    ]
    \`\`\`
    Order matters: list narrower paths (\`api/routes\`) before broader
    ones (\`api\`). First match wins.

    **Common feature-key gotchas**:
    - Make sure all roots use the **same casing/spelling** for feature
      names. If \`domain/business/\` uses singular and
      \`services/businesses.service.go\` uses plural, they'll be two
      clusters. Normalise at the source if you can.
    - Anchor regexes with \`^\` and \`$\` so partial matches don't trip
      the heuristic.

## Feature clustering (\`features\` block)

The \`features\` block drives the viewer's coloured-border clusters and
the ring layout. It's separate from groups: features are vertical slices
(business domains), groups are horizontal layers (structural).

\`\`\`json
"features": {
  "explicit": [
    {
      "name": "checkout",
      "patterns": [
        "^lib/usecases/(?:place_order|cart_\\\\w+)\\\\.dart$",
        "^lib/repositories/order_repo\\\\.dart$",
        "^lib/widgets/cart_screen\\\\.dart$"
      ]
    }
  ],
  "pattern": [
    "^(?:features|domain)\\\\/([^/]+)\\\\/",
    "^([^/]+)\\\\/"
  ],
  "stripPrefixes": ["server/", "src/"]
}
\`\`\`

Three matchers, evaluated in order; first hit wins:

1. **\`featureRoots\`** (per-subtree, set on each \`SubtreeConfig\`) —
   highest priority. Path-based; carries a layer for border colour.
2. **\`features.explicit\`** — hand-curated list for **Shape C**
   features (scattered, no naming convention). Each entry has a
   \`name\` and a \`patterns\` array of regex strings. A node belongs to
   the feature if **any** pattern matches.
3. **\`features.pattern\`** — fallback regex(es). Each must have
   exactly one capture group — the feature name.

\`stripPrefixes\` are removed from each fileId before testing the regex
matchers, so the regexes can be written against subtree-relative paths.

Use \`explicit\` only when you've confirmed that neither feature-first
nor elemental featureRoots can express the feature — i.e. the files
share neither a parent folder nor a filename token. Patterns in
\`explicit\` do **not** capture a group; the feature name comes from the
\`name\` field. Anchor patterns with \`^\` and \`$\` where possible to
avoid over-matching.

### When NOT to use \`features.pattern\`

**If a feature folder exists** (\`features/\`, \`domain/\`, \`modules/\`,
\`pages/\`, etc.) **and contains the repo's features**, do NOT add a
catch-all regex like \`^([^/]+)/\` that buckets every top-level
directory into a feature. That mislabels infra directories
(\`core/\`, \`cmd/\`, \`config/\`, \`shared/\`, etc.) as features. Features
are vertical slices; only files that live under a feature folder
belong in the feature ring. Everything else is structural code and
goes in \`groups\` instead.

The auto-generator follows this rule: it omits the catch-all when it
detected feature folders. Preserve that omission when you refine the
config — adding a catch-all back in is almost always wrong.

A top-level-dir catch-all is only appropriate when **no feature folder
exists** in the repo and you want every directory to show up as a
distinct cluster as a starting point.

## Config schema (TypeScript)

\`\`\`ts
interface OrcaConfig {
  version?: 1;
  subtrees: SubtreeConfig[];
  features?: {
    pattern?: string | string[];
    stripPrefixes?: string[];
    explicit?: Array<{ name: string; patterns: string[] }>;
  };
  globalExcludeDirs?: string[];
}

interface SubtreeConfig {
  name: string;
  language: "go" | "typescript" | "dart" | "python";
  subpath: string;
  extensions?: string[];
  excludeDirs?: string[];
  excludePatterns?: string[];
  generatedPatterns?: string[];
  pathAliases?: Array<{ prefix: string; target: string }>;
  moduleId?: string;
  includeTests?: boolean;
  testPaths?: string[];
  groups?: Array<{ name: string; prefix?: string; pattern?: string; color?: string }>;
  featureRoots?: Array<{
    path: string;
    style: "feature-first" | "elemental";
    filenamePattern?: string;   // required when style === "elemental"
    layer?: string;             // display name; defaults to basename(path)
  }>;
}
\`\`\`

## When you're done

1. Save the refined \`orca.config.json\`.
2. Tell the user to run: \`orca --base main --head WORKDIR\`
3. The user should open \`./orca-out/index.html\` in a browser and confirm
   that nodes/edges look right. If anything is off (missing files,
   external deps appearing as internal nodes), iterate on the config.
4. In the viewer, click the **🧱 groups** chip in the header to see what
   you carved out. Each group can be collapsed/expanded individually.
   If a group has count 0, remove it from the config.

## Files in this directory

- \`orca.config.json\` — the live config Orca reads.
- \`.orca/agent-instructions.md\` — this file. Safe to delete after setup.
`;
}
