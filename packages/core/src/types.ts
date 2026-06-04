/**
 * Shared types for orca-core.
 *
 * Everything in this file is the public contract: the CLI, the VS Code
 * extension, and user-written language adapters all depend on these shapes.
 */

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export type BuiltinLanguage = "go" | "typescript" | "dart" | "python";

export interface PathAlias {
  /** Alias prefix, e.g. "@/" or "@/core/". Trailing slash matters. */
  prefix: string;
  /** Resolved prefix relative to the subtree subpath (not the repo root). */
  target: string;
}

export interface SubtreeConfig {
  /** Display name used as the subtree key in the output bundle. */
  name: string;

  /** Language adapter to use. Built-in or the name of a registered adapter. */
  language: BuiltinLanguage | string;

  /** Path under the repo root that this subtree covers, e.g. "server" or "mobile/lib". */
  subpath: string;

  /** Extensions to include. Defaults provided per-language. */
  extensions?: string[];

  /** Directory names to skip everywhere. Merged with per-language defaults. */
  excludeDirs?: string[];

  /** File-name patterns to skip (glob-ish, evaluated per-adapter). */
  excludePatterns?: string[];

  /** Generated-file patterns to skip (e.g. "*.g.dart", "*.pb.go"). */
  generatedPatterns?: string[];

  /** Path aliases for import resolution. */
  pathAliases?: PathAlias[];

  /** Module identifier (e.g. Go module path, Dart package name, Python package). */
  moduleId?: string;

  /** Include test files in the graph (still tagged via `is_test`). */
  includeTests?: boolean;

  /**
   * Additional repo-relative directories that contain test files which live
   * outside `subpath`. Files found here are listed, parsed, and force-tagged
   * `isTest: true`. Their fileIds are computed relative to the test path's
   * parent directory, so e.g. with `subpath: "mobile/lib"` and
   * `testPaths: ["mobile/test"]`, a file at `mobile/test/foo_test.dart` gets
   * fileId `test/foo_test.dart` — distinct from lib fileIds like `foo.dart`.
   *
   * Designed for Flutter/Dart (`lib/` + sibling `test/`) and Python
   * (`src/` + sibling `tests/`). For colocated tests (Go `_test.go`,
   * TS `.test.ts` next to source), leave this empty — the existing path
   * heuristic catches them.
   */
  testPaths?: string[];

  /**
   * Structural groups for this subtree (e.g. app, shared, services, cmd).
   * Echoed verbatim into the bundle so the viewer can colour, label, and
   * collapse them. Distinct from `features` — features are vertical slices
   * captured by regex; groups are named, ordered horizontal layers.
   */
  groups?: GroupConfig[];

  /**
   * Where features live in this subtree. Each root declares a path and a
   * style ("feature-first" or "elemental"). When set, the viewer prefers
   * featureRoots over the legacy `features.pattern` regex for nodes inside
   * a root — and uses the root's `layer` for the node's border colour.
   *
   * Files outside any root fall back to the legacy `features.pattern` (if
   * configured) or to no feature (white border).
   */
  featureRoots?: FeatureRoot[];

  /** Adapter-specific options, opaque to the core. */
  options?: Record<string, unknown>;
}

export interface FlowLayerConfig {
  /** Display name for the layer column. */
  name: string;
  /** Regex matched against fileId to assign files to this layer. */
  match: string;
}

export interface FlowConfig {
  /** Subtree name that contains route definitions (server-side). */
  serverSubtree: string;
  /** Subtree name that contains API clients (client-side). */
  clientSubtree?: string;
  /** Layer ordering, server-to-client. */
  layers: FlowLayerConfig[];
  /** Regex with one capture group extracting a feature key from fileId. */
  featurePattern?: string;
}

export interface FeaturePatternConfig {
  /**
   * Regex (or array of regexes) with one capture group extracting a feature
   * key from a fileId. When an array is given, the rules are evaluated in
   * order and the first match wins — useful when a repo has both
   * feature-organized and layer-organized code (e.g. `features/<x>/...`
   * AND `services/<x>.service.go`).
   */
  pattern?: string | string[];
  /** Path prefixes to strip before testing the pattern (e.g. ["server/", "src/"]). */
  stripPrefixes?: string[];
  /**
   * Explicit, hand-curated feature list for repos whose features are
   * scattered across folders with no naming convention (so neither
   * `featureRoots` nor `pattern` can recover the feature key). Each entry
   * names a feature and lists one or more regex patterns; a node belongs to
   * the feature if any of its patterns matches.
   *
   * Patterns are tested against the same path `pattern` sees (post-
   * stripPrefixes, subtree-relative). Evaluated in order — first feature
   * with a matching pattern wins. Runs *after* `featureRoots` but *before*
   * the legacy `pattern`, so explicit declarations override the regex
   * fallback for the same node.
   */
  explicit?: ExplicitFeature[];
}

/**
 * A hand-declared feature. Use when the codebase has a clear feature concept
 * but the files implementing each feature are scattered across folders and
 * don't share a filename token — i.e. neither a `featureRoot` nor a single
 * capturing regex can recover the feature name.
 *
 * Example: an `auth` feature whose files live in `lib/usecases/login.dart`,
 * `lib/usecases/logout.dart`, `lib/repositories/session_repo.dart`,
 * `lib/widgets/login_form.dart`. Declare:
 *   { name: "auth", patterns: [
 *       "^lib/usecases/(?:login|logout)\\.dart$",
 *       "^lib/repositories/session_repo\\.dart$",
 *       "^lib/widgets/login_form\\.dart$"
 *   ]}
 */
export interface ExplicitFeature {
  /** Feature name. Becomes the cluster key in the viewer. */
  name: string;
  /**
   * Regex patterns. A node belongs to this feature if any pattern matches.
   * Tested against the same path `FeaturePatternConfig.pattern` sees.
   */
  patterns: string[];
}

/**
 * Where features live in a subtree, and how the feature key is recovered
 * from a file path. A subtree can declare multiple roots — useful when the
 * same codebase mixes architectures (e.g. a server with feature-first
 * `domain/<feature>/...` AND elemental `services/<feature>.service.go`,
 * `api/routes/<feature>_routes.go`).
 *
 * Per-root style controls the recovery:
 *  - `feature-first`: the feature key is the first path segment under
 *    `path`. E.g. with `path: "domain"`, the file `domain/business/post.go`
 *    has feature `business`.
 *  - `elemental`: files under `path` sit flat; the feature key is captured
 *    from the filename by `filenamePattern`. E.g. with
 *    `path: "services"` and `filenamePattern: "([a-z_]+)\\.service\\.go$"`,
 *    `services/business.service.go` has feature `business`.
 *
 * Order matters: roots are tested in array order and the first one that
 * matches a fileId wins. List narrower paths (`api/routes`) before broader
 * ones (`api`).
 */
export type FeatureRootStyle = "feature-first" | "elemental";

export interface FeatureRoot {
  /** Path prefix under the subtree's `subpath` (no trailing slash). */
  path: string;
  /** How feature keys are extracted from files matching `path`. */
  style: FeatureRootStyle;
  /**
   * Regex (with one capture group) applied to the fileId-relative-to-`path`
   * when `style: "elemental"`. Capture group 1 is the feature name.
   * Required when style is "elemental"; ignored otherwise.
   */
  filenamePattern?: string;
  /**
   * Display name for the layer this root represents (e.g. "domain",
   * "services", "routes"). Drives node border colour in the viewer so
   * users can see *which layer* a file in a given feature cluster came
   * from. Defaults to the basename of `path`.
   */
  layer?: string;
}

/**
 * A named structural grouping inside one subtree. Groups are broader than
 * features: they capture the "non-feature" parts of a codebase that still
 * deserve their own visual boundary (e.g. `app/`, `shared/`, `services/`,
 * `cmd/`). The viewer can collapse a whole group into one mega-node.
 *
 * Order matters: the first group whose match expression hits a fileId wins.
 */
export interface GroupConfig {
  /** Display name. Also the stable id used for collapse state. */
  name: string;
  /**
   * Match by literal path prefix (cheap, common case). Compared against the
   * fileId AFTER any subtree `::` prefix and `features.stripPrefixes` are
   * removed — i.e. the same path featureOf() sees.
   */
  prefix?: string;
  /** Match by regex. Either `prefix` or `pattern` must be set (not both). */
  pattern?: string;
  /** Optional colour override (CSS colour). Falls back to palette. */
  color?: string;
}

/**
 * Config for the cross-subtree HTTP route extractor. Drives detection of
 * server-side route declarations and client-side route consumers entirely
 * from user-supplied regex patterns — the core ships no hardcoded framework
 * conventions. Absent => no `route_edges`/`flow` data in the bundle.
 *
 * Matched routes become `RouteEdge`s: dashed cross-subtree arcs in the
 * merged viewer. Server routes with no matching client become orphan edges.
 */
export interface RoutesConfig {
  /** How to discover route declarations on the server side. */
  server: ServerRouteConfig;
  /** How to discover route consumers (HTTP clients). One per client subtree. */
  clients: ClientRouteConfig[];
}

/**
 * Server-side route discovery. Routes are declared across one or more files
 * under a subtree; the extractor runs an optional multi-stage resolution
 * pipeline (used when the URL prefix and the route's sub-path live in
 * different files) before reading the concrete HTTP method + path from the
 * route files.
 */
export interface ServerRouteConfig {
  /** Subtree name whose files declare routes. */
  subtree: string;

  /**
   * Glob-free path prefix under the subtree's `subpath` to scan, e.g.
   * "api". Empty/omitted scans the whole subtree. Cheap directory filter
   * before the per-stage `filePattern`s apply.
   */
  scanPrefix?: string;

  /**
   * Files (matched against the repo-relative path) that contain the actual
   * `router.<method>("<path>")` style declarations. Required.
   */
  routeFilePattern: string;

  /**
   * Regex matched against each route file's text. Capture group `method`
   * (or group 1) is the HTTP method; group `path` (or group 2) is the URL
   * sub-path. Use named groups `(?<method>...)` / `(?<path>...)` or rely on
   * positional groups 1 and 2.
   */
  routePattern: string;

  /**
   * Optional resolution pipeline for repos where the URL *prefix* for a set
   * of routes is mounted in a separate file from the routes themselves
   * (e.g. a central router that mounts sub-routers under a prefix). When
   * omitted, the route's path is used verbatim as the full path.
   *
   * Each route file is keyed by a token captured from its own text
   * (`routeKeyPattern`); a mount file maps prefixes to those keys, possibly
   * via an intermediate dispatch stage.
   */
  mounts?: ServerMountConfig;
}

/**
 * Multi-stage prefix resolution. Models the common pattern where a top-level
 * file mounts named sub-routers under URL prefixes, and the named routers
 * live in their own files. Each stage is a regex over file text; the chain
 * links a mount prefix to a concrete route file's key.
 */
export interface ServerMountConfig {
  /**
   * File (repo-relative path) declaring `mount(prefix, handlerRef)`. Group
   * `prefix`/1 is the URL prefix; group `ref`/2 is a reference resolved by
   * the next stage (or, if `dispatch` is omitted, matched directly against
   * `routeKeyPattern`).
   */
  mountFilePattern: string;
  /** Regex over the mount file's text. Groups: `prefix`/1, `ref`/2. */
  mountPattern: string;

  /**
   * Optional middle stage: files mapping a mount `ref` to a route-file key.
   * Used by codebases with an indirection layer between the mount table and
   * the route definitions.
   */
  dispatch?: {
    /** File (repo-relative path) holding the dispatch declarations. */
    filePattern: string;
    /**
     * Regex over the dispatch file's text. Groups: `ref`/1 (matches the
     * mount's `ref`), `key`/2 (matches `routeKeyPattern`'s capture).
     */
    pattern: string;
  };

  /**
   * Regex over each route file's text yielding the key that the mount (or
   * dispatch) `ref`/`key` resolves to. Group `key`/1 is the key. Routes in a
   * file are prefixed by whichever mount resolves to that file's key.
   */
  routeKeyPattern: string;
}

/** Client-side route consumer discovery for one subtree. */
export interface ClientRouteConfig {
  /** Subtree name whose files call routes. */
  subtree: string;
  /** Repo-relative path prefix to scan. Defaults to the subtree's subpath. */
  scanPrefix?: string;
  /** Regex matched against the repo-relative path selecting client files. */
  filePattern: string;
  /**
   * Regex over client file text. Capture group `method`/1 is the HTTP
   * method; group `path`/2 (the last group when positional) is the called
   * URL. Use named groups to disambiguate when intermediate groups exist.
   */
  callPattern: string;
}

export interface OrcaConfig {
  /** Schema version for forward compatibility. */
  version?: 1;

  /** One entry per language subtree. */
  subtrees: SubtreeConfig[];

  /** Optional cross-subtree HTTP flow view. */
  flow?: FlowConfig;

  /**
   * Optional config-driven cross-subtree HTTP route extractor. Absent =>
   * the bundle carries no `route_edges` and the viewer omits flow arcs.
   */
  routes?: RoutesConfig;

  /** Optional feature-clustering rule used by the viewer. */
  features?: FeaturePatternConfig;

  /** Repository-wide directory excludes (in addition to per-subtree). */
  globalExcludeDirs?: string[];
}

// ---------------------------------------------------------------------------
// Adapter interface
// ---------------------------------------------------------------------------

/**
 * Output of an adapter's `parseFile` call: the import strings it found.
 * Resolution to actual fileIds happens later in `resolveImports`.
 */
export interface ParsedFile {
  /** Repo-relative file path (e.g. "server/domain/post/post.go"). */
  path: string;
  /** Subtree-relative fileId used as the node id (e.g. "domain/post/post.go"). */
  fileId: string;
  /** Package/directory id used for aggregation (e.g. "domain/post"). */
  packageId: string;
  /** Git blob SHA (40 hex chars). */
  blobSha: string;
  /** Raw source text (may be empty for binary files). */
  source: string;
  /** Import strings as they appear in source — NOT yet resolved to fileIds. */
  imports: string[];
  /** True if heuristics flag this as a test file. */
  isTest: boolean;
}

/**
 * Resolution of one import string against the corpus of all known fileIds.
 * Returned by `resolveImports`. A given import may resolve to a file, a
 * package (cross-package edge only), or nothing (external dep — drop).
 */
export interface ResolvedImport {
  /** The original import string. */
  raw: string;
  /** Resolved fileId target (subtree-relative) or null if package-only / external. */
  targetFileId: string | null;
  /** Resolved packageId target (subtree-relative) or null. */
  targetPackageId: string | null;
}

/**
 * A language adapter. Stateless except for cached resolutions during one
 * graph build. Implementors should subclass `LanguageAdapter` (in
 * ./adapter.ts) which provides default helpers.
 */
export interface LanguageAdapter {
  /** Unique language id, matches `SubtreeConfig.language`. */
  readonly id: string;

  /** Default file extensions to scan if config doesn't override. */
  defaultExtensions(): string[];

  /** Default directory excludes for this language. */
  defaultExcludeDirs(): string[];

  /**
   * Filter applied to repo-relative paths. Return true to include.
   * Receives the *fully resolved* config (defaults merged in).
   */
  pathFilter(path: string, config: SubtreeConfig): boolean;

  /**
   * Parse a single file. The adapter knows how to extract imports — it does
   * NOT yet resolve them to fileIds (that's `resolveImports`, which has
   * access to the full corpus and can do extension/index probing).
   */
  parseFile(
    path: string,
    source: string,
    blobSha: string,
    config: SubtreeConfig,
  ): ParsedFile;

  /**
   * Given all parsed files in the subtree, resolve every import string to
   * either a fileId, a packageId, or nothing. The adapter has full access
   * to the corpus to do extension probing, index resolution, etc.
   *
   * Returns a Map keyed by fileId → array of resolutions (one per import).
   */
  resolveImports(
    files: ParsedFile[],
    config: SubtreeConfig,
  ): Map<string, ResolvedImport[]>;
}

// ---------------------------------------------------------------------------
// Graph data model (internal, pre-diff)
// ---------------------------------------------------------------------------

/**
 * Internal representation of one file in one git ref. Two of these (base +
 * head) are diffed to produce the output bundle.
 */
export interface FileGraph {
  fileId: string;
  packageId: string;
  blobSha: string;
  source: string;
  isTest: boolean;
  /** Resolved file-level out-edges (target fileIds, may include "pkg:" virtual nodes). */
  edges: Set<string>;
  /** Resolved package-level out-edges (target packageIds). */
  pkgEdges: Set<string>;
}

/** All files of one subtree at one ref. */
export type SubtreeGraph = Map<string, FileGraph>;

// ---------------------------------------------------------------------------
// Output bundle (the JSON the viewer consumes)
// ---------------------------------------------------------------------------

export type NodeStatus = "added" | "removed" | "modified" | "unchanged";
export type EdgeStatus = "added" | "removed" | "unchanged";

export interface BundleNode {
  id: string;
  label: string;
  title?: string;
  status: NodeStatus;
  /** Visual weight: edge count for files, file count for packages. */
  size: number;
  /** Total +/- lines if status is modified/added/removed. */
  change_lines?: number;
  package?: string;
  is_test?: boolean;
  is_test_only?: boolean;
  is_dirty?: boolean;
  has_dirty?: boolean;
  /** Package-only: list of changed files for the side panel drill-in. */
  changed_files?: Array<{ id: string; status: NodeStatus }>;
}

export interface BundleEdge {
  from: string;
  to: string;
  status: EdgeStatus;
}

/**
 * Cross-subtree HTTP route edge. Emitted by the route extractor and read by
 * the viewer's `mergedSubtreeDataset()`, which resolves `server_file` /
 * `client_file` to node ids (file-level) or package ids (package-level).
 *
 * When `client_file` / `client_subtree` are null the server route has no
 * matching client caller — the viewer renders an edge to a faded
 * "unmatched route" placeholder node so orphan endpoints stay visible.
 */
export interface RouteEdge {
  /** Uppercase HTTP method: GET / POST / PATCH / PUT / DELETE. */
  method: string;
  /** Full URL pattern as a human-readable label, e.g. "/widget/:id/user". */
  path_display: string;
  /** Repo-relative path to the server-side route definition file. */
  server_file: string;
  /** Repo-relative path to the client caller, or null when unmatched. */
  client_file: string | null;
  /** Subtree name of the client file, or null when unmatched. */
  client_subtree: string | null;
  status: EdgeStatus;
}

export interface GranularityDataset {
  nodes: BundleNode[];
  edges: BundleEdge[];
}

export interface StatusCounts {
  nodes: Record<NodeStatus, number>;
  edges: Record<EdgeStatus, number>;
}

/** Two renderings of one file's diff: hunks-only and whole-file. */
export interface FileDiff {
  compact: string;
  full: string;
}

export interface SubtreeBundle {
  file: GranularityDataset;
  package: GranularityDataset;
  counts: { file: StatusCounts; package: StatusCounts };
  /** fileId → diff text in two flavours (each capped at 200 KB).
   *  `compact` is a 3-line-context unified diff; `full` is a whole-file
   *  unified diff (every line shown, changes highlighted). The viewer's
   *  "diff only" / "whole file" toggle switches between them. */
  diffs: Record<string, FileDiff>;
  /** Repo-relative root of this subtree (echoed from config). The viewer
   *  joins this with a fileId to recover a repo-relative path for
   *  unchanged-file source lookups. */
  subpath?: string;
}

export interface BundleMeta {
  base: string;
  base_sha: string | null;
  head: string;
  head_sha: string | null;
  generated_at: string;
}

export interface OrcaBundle {
  meta: BundleMeta;
  subtrees: Record<string, SubtreeBundle>;
  flow?: GranularityDataset;
  route_edges?: RouteEdge[];
  /** Echoed back so the viewer can drive feature clustering off config. */
  features?: FeaturePatternConfig;
  /** Per-subtree structural groups, keyed by subtree name. */
  subtreeGroups?: Record<string, GroupConfig[]>;
  /** Per-subtree feature roots, keyed by subtree name. */
  subtreeFeatureRoots?: Record<string, FeatureRoot[]>;
  /**
   * Review state (PR mode only). Layered on by the extension before sending
   * the bundle to the webview; the core itself never populates this.
   * Absent in CLI / standalone HTML output.
   */
  review?: ReviewState;
}

// ---------------------------------------------------------------------------
// Review state (PR mode) — populated by the VS Code extension.
// ---------------------------------------------------------------------------

/**
 * Round-trip identifier for a comment. Line comments derive theirs from
 * GitHub's API metadata; node-level comments embed a marker in the body.
 */
export type OrcaAnchor =
  | { kind: "line"; path: string; line: number; side: "RIGHT" | "LEFT" }
  | { kind: "node-file"; path: string }
  | { kind: "node-package"; subtree: string; id: string }
  | { kind: "node-group"; subtree: string; id: string };

/**
 * A hydrated comment as the viewer renders it. Replies share their parent's
 * anchor and carry `inReplyTo` set to the root comment's id.
 */
export interface OrcaComment {
  id: number;
  /** GitHub node id, used for thread-resolution mutations. */
  nodeId: string | null;
  author: string;
  avatarUrl: string;
  /** Marker stripped. */
  body: string;
  createdAt: string;
  updatedAt: string;
  anchor: OrcaAnchor;
  /** Line comment whose commit_id ≠ current head_sha. */
  outdated: boolean;
  /** Thread root marked resolved on GitHub. Always false on replies / issue. */
  resolved: boolean;
  /** Comment ids of replies, in order. Root comments only. */
  replyIds: number[];
  /** Parent comment id if this is a reply. */
  inReplyTo: number | null;
  /** "review" = path+line API; "issue" = PR-level API. */
  transport: "review" | "issue";
}

export interface PrInfo {
  number: number;
  title: string;
  state: "open" | "closed";
  draft: boolean;
  baseRef: string;
  baseSha: string;
  headRef: string;
  headSha: string;
  author: string;
  url: string;
  updatedAt: string;
}

export interface RepoInfo {
  owner: string;
  repo: string;
}

export interface ReviewState {
  repo: RepoInfo;
  pr: PrInfo;
  /** The signed-in GitHub user (so the viewer can decide what the user owns). */
  viewer: { login: string } | null;
  comments: OrcaComment[];
  /** ISO timestamp when comments were last fetched. */
  fetchedAt: string;
}

// ---------------------------------------------------------------------------
// Build options (CLI + programmatic API)
// ---------------------------------------------------------------------------

/** Sentinel for "the working tree, not a git ref". */
export const WORKDIR_REF = "WORKDIR" as const;
export type GitRef = string | typeof WORKDIR_REF;

export interface BuildOptions {
  config: OrcaConfig;
  /** Repository root (the cwd for git invocations). */
  cwd: string;
  /** Base git ref. Defaults to "main". */
  base?: GitRef;
  /** Head git ref or WORKDIR. Defaults to current branch. */
  head?: GitRef;
  /** When head=WORKDIR, mark files dirty vs this ref. Defaults to HEAD. */
  dirtyBase?: GitRef;
  /** Restrict to a subset of subtree names. Empty/undefined = all. */
  only?: string[];
  /** Optional progress callback for long-running builds. */
  onProgress?: (event: ProgressEvent) => void;
  /** Cancellation signal. */
  signal?: AbortSignal;
}

export interface ProgressEvent {
  phase: "git" | "parse" | "resolve" | "diff" | "emit";
  subtree?: string;
  message: string;
  /** 0..1 if known, undefined for indeterminate. */
  progress?: number;
}

export interface WriteOptions {
  /** Output directory. */
  outDir: string;
  /** Also write data.json alongside index.html. Defaults to true. */
  emitJson?: boolean;
  /** Path to the viewer.html template. Defaults to bundled copy. */
  viewerPath?: string;
}
