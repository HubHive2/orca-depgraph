/**
 * Config-driven cross-subtree HTTP route extractor.
 *
 * Detects route declarations on the server side and route consumers (HTTP
 * clients) on the client side, matching them by HTTP method + normalised
 * URL path to produce `RouteEdge`s that the merged-subtree viewer draws as
 * dashed arcs between cross-subtree files.
 *
 * Everything is driven by `RoutesConfig` from orca.config.json — no
 * framework conventions are hardcoded. The server side optionally runs a
 * multi-stage prefix-resolution pipeline (mount -> dispatch -> route file)
 * for codebases that mount sub-routers under a URL prefix declared in a
 * separate file.
 *
 * Designed to fail soft: if config patterns match nothing, the extractor
 * returns []. No exceptions escape into the build.
 */

import { listFiles, readBlobs, type GitEntry } from "./git.js";
import type {
  ClientRouteConfig,
  EdgeStatus,
  GitRef,
  RouteEdge,
  RoutesConfig,
  ServerRouteConfig,
  SubtreeConfig,
} from "./types.js";

interface ServerRoute {
  method: string;
  fullPath: string;
  normalised: string;
  serverFile: string;
}

interface ClientCall {
  method: string;
  rawPath: string;
  normalised: string;
  clientFile: string;
  clientSubtree: string;
}

export async function extractRouteEdges(opts: {
  cwd: string;
  baseRef: GitRef;
  headRef: GitRef;
  routes: RoutesConfig;
  subtrees: SubtreeConfig[];
  signal?: AbortSignal;
}): Promise<RouteEdge[]> {
  const { cwd, baseRef, headRef, routes, subtrees, signal } = opts;

  const [baseEdges, headEdges] = await Promise.all([
    safeExtractAtRef(cwd, baseRef, routes, subtrees, signal),
    safeExtractAtRef(cwd, headRef, routes, subtrees, signal),
  ]);

  return diffEdgeSets(baseEdges, headEdges);
}

async function safeExtractAtRef(
  cwd: string,
  ref: GitRef,
  routes: RoutesConfig,
  subtrees: SubtreeConfig[],
  signal?: AbortSignal,
): Promise<Map<string, Omit<RouteEdge, "status">>> {
  try {
    return await extractAtRef(cwd, ref, routes, subtrees, signal);
  } catch {
    return new Map();
  }
}

async function extractAtRef(
  cwd: string,
  ref: GitRef,
  routes: RoutesConfig,
  subtrees: SubtreeConfig[],
  signal?: AbortSignal,
): Promise<Map<string, Omit<RouteEdge, "status">>> {
  const serverRoutes = await extractServerRoutes(cwd, ref, routes.server, subtrees, signal);
  if (serverRoutes.length === 0) return new Map();

  const clientCalls = await extractClientCalls(cwd, ref, routes.clients, subtrees, signal);

  const matched = new Map<string, ClientCall>();
  for (const route of serverRoutes) {
    const key = `${route.serverFile}::${route.method} ${route.normalised}`;
    for (const call of clientCalls) {
      if (call.method !== route.method) continue;
      if (call.normalised !== route.normalised) continue;
      matched.set(key, call);
      break;
    }
  }

  const out = new Map<string, Omit<RouteEdge, "status">>();
  for (const route of serverRoutes) {
    const key = `${route.serverFile}::${route.method} ${route.normalised}`;
    const call = matched.get(key);
    const edgeKey = call
      ? `${route.serverFile}|${call.clientFile}|${route.method}|${route.fullPath}`
      : `${route.serverFile}|__orphan__|${route.method}|${route.fullPath}`;
    if (out.has(edgeKey)) continue;
    out.set(edgeKey, {
      method: route.method,
      path_display: route.fullPath,
      server_file: route.serverFile,
      client_file: call ? call.clientFile : null,
      client_subtree: call ? call.clientSubtree : null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Server side
// ---------------------------------------------------------------------------

async function extractServerRoutes(
  cwd: string,
  ref: GitRef,
  cfg: ServerRouteConfig,
  subtrees: SubtreeConfig[],
  signal?: AbortSignal,
): Promise<ServerRoute[]> {
  const subpath = subtrees.find((s) => s.name === cfg.subtree)?.subpath;
  if (subpath === undefined) return [];

  const scanDir = joinRepoPath(subpath, cfg.scanPrefix ?? "");
  const entries = await safeList(cwd, ref, scanDir, signal);
  if (entries.length === 0) return [];

  const routeFileRe = new RegExp(cfg.routeFilePattern);
  const routeEntries = entries.filter((e) => routeFileRe.test(e.path));
  if (routeEntries.length === 0) return [];

  // Collect every entry we may need to read in one batch.
  const mountRe = cfg.mounts ? new RegExp(cfg.mounts.mountFilePattern) : null;
  const dispatchRe = cfg.mounts?.dispatch
    ? new RegExp(cfg.mounts.dispatch.filePattern)
    : null;
  const mountEntries = mountRe ? entries.filter((e) => mountRe.test(e.path)) : [];
  const dispatchEntries = dispatchRe
    ? entries.filter((e) => dispatchRe.test(e.path))
    : [];

  const toRead = dedupeEntries([...routeEntries, ...mountEntries, ...dispatchEntries]);
  const blobs = await readBlobs({ cwd, ref, entries: toRead, signal });
  const text = (e: GitEntry): string => blobs.get(e.blobSha) ?? "";

  // routeFile -> { method, subPath }[]
  const routeDecls = new Map<
    string,
    Array<{ method: string; subPath: string }>
  >();
  for (const entry of routeEntries) {
    const decls = matchAll(cfg.routePattern, text(entry)).map((g) => ({
      method: (groupOf(g, "method", 1) ?? "").toUpperCase(),
      subPath: groupOf(g, "path", 2) ?? "",
    }));
    if (decls.length > 0) routeDecls.set(entry.path, decls);
  }
  if (routeDecls.size === 0) return [];

  // Resolve a URL prefix per route file (default "" => path used verbatim).
  const prefixByFile = cfg.mounts
    ? resolvePrefixes(cfg.mounts, routeEntries, mountEntries, dispatchEntries, text)
    : new Map<string, string[]>();

  const out: ServerRoute[] = [];
  for (const [file, decls] of routeDecls) {
    const prefixes = prefixByFile.get(file) ?? (cfg.mounts ? [] : [""]);
    for (const prefix of prefixes) {
      for (const d of decls) {
        if (!d.method || !d.subPath) continue;
        const fullPath = joinUrlPath(prefix, d.subPath);
        out.push({
          method: d.method,
          fullPath,
          normalised: normaliseServerPath(fullPath),
          serverFile: file,
        });
      }
    }
  }
  return out;
}

/**
 * Resolve, for each route file, the URL prefix(es) under which it is mounted.
 * Chain: mountPattern (prefix -> ref) [-> dispatchPattern (ref -> key)]
 * -> routeKeyPattern (file -> key). A route file may be mounted under
 * multiple prefixes.
 */
function resolvePrefixes(
  mounts: NonNullable<ServerRouteConfig["mounts"]>,
  routeEntries: GitEntry[],
  mountEntries: GitEntry[],
  dispatchEntries: GitEntry[],
  text: (e: GitEntry) => string,
): Map<string, string[]> {
  // file -> key
  const keyByFile = new Map<string, string>();
  for (const entry of routeEntries) {
    const m = matchAll(mounts.routeKeyPattern, text(entry))[0];
    const key = m ? groupOf(m, "key", 1) : undefined;
    if (key) keyByFile.set(entry.path, key);
  }

  // prefix -> ref
  const prefixToRef: Array<{ prefix: string; ref: string }> = [];
  for (const entry of mountEntries) {
    for (const g of matchAll(mounts.mountPattern, text(entry))) {
      const prefix = groupOf(g, "prefix", 1);
      const ref = groupOf(g, "ref", 2);
      if (prefix !== undefined && ref !== undefined) prefixToRef.push({ prefix, ref });
    }
  }

  // ref -> key (optional dispatch stage)
  let refToKey: Map<string, string> | null = null;
  if (mounts.dispatch) {
    refToKey = new Map();
    for (const entry of dispatchEntries) {
      for (const g of matchAll(mounts.dispatch.pattern, text(entry))) {
        const ref = groupOf(g, "ref", 1);
        const key = groupOf(g, "key", 2);
        if (ref !== undefined && key !== undefined && !refToKey.has(ref)) {
          refToKey.set(ref, key);
        }
      }
    }
  }

  const prefixesByKey = new Map<string, string[]>();
  for (const { prefix, ref } of prefixToRef) {
    const key = refToKey ? refToKey.get(ref) : ref;
    if (key === undefined) continue;
    const list = prefixesByKey.get(key) ?? [];
    list.push(prefix);
    prefixesByKey.set(key, list);
  }

  const out = new Map<string, string[]>();
  for (const [file, key] of keyByFile) {
    const prefixes = prefixesByKey.get(key);
    if (prefixes && prefixes.length > 0) out.set(file, prefixes);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Client side
// ---------------------------------------------------------------------------

async function extractClientCalls(
  cwd: string,
  ref: GitRef,
  clients: ClientRouteConfig[],
  subtrees: SubtreeConfig[],
  signal?: AbortSignal,
): Promise<ClientCall[]> {
  const out: ClientCall[] = [];
  for (const client of clients) {
    const subpath = subtrees.find((s) => s.name === client.subtree)?.subpath;
    if (subpath === undefined) continue;
    const scanDir = client.scanPrefix
      ? joinRepoPath(subpath, client.scanPrefix)
      : subpath;
    const entries = await safeList(cwd, ref, scanDir, signal);
    const fileRe = new RegExp(client.filePattern);
    const matching = entries.filter((e) => fileRe.test(e.path));
    if (matching.length === 0) continue;
    const blobs = await readBlobs({ cwd, ref, entries: matching, signal });
    for (const entry of matching) {
      const body = blobs.get(entry.blobSha) ?? "";
      for (const g of matchAll(client.callPattern, body)) {
        const method = (groupOf(g, "method", 1) ?? "").toUpperCase();
        const rawPath = groupOf(g, "path", lastGroupIndex(g)) ?? "";
        if (!method || !rawPath.startsWith("/")) continue;
        out.push({
          method,
          rawPath,
          normalised: normaliseClientPath(rawPath),
          clientFile: entry.path,
          clientSubtree: client.subtree,
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

function diffEdgeSets(
  base: Map<string, Omit<RouteEdge, "status">>,
  head: Map<string, Omit<RouteEdge, "status">>,
): RouteEdge[] {
  const out: RouteEdge[] = [];
  for (const [key, edge] of head) {
    const status: EdgeStatus = base.has(key) ? "unchanged" : "added";
    out.push({ ...edge, status });
  }
  for (const [key, edge] of base) {
    if (head.has(key)) continue;
    out.push({ ...edge, status: "removed" });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Regex helpers
// ---------------------------------------------------------------------------

/** Run a regex globally and return each match's full group set. */
function matchAll(pattern: string, text: string): RegExpExecArray[] {
  const re = new RegExp(pattern, "g");
  const out: RegExpExecArray[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push(m);
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return out;
}

/**
 * Read a capture group by name, falling back to a positional index. Named
 * groups win when present; otherwise the 1-based positional group is used.
 */
function groupOf(
  m: RegExpExecArray,
  name: string,
  index: number,
): string | undefined {
  const named = m.groups?.[name];
  if (named !== undefined) return named;
  return m[index];
}

/** Highest populated positional group index (1-based), or 1 if none. */
function lastGroupIndex(m: RegExpExecArray): number {
  for (let i = m.length - 1; i >= 1; i--) {
    if (m[i] !== undefined) return i;
  }
  return 1;
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function joinUrlPath(prefix: string, sub: string): string {
  const p = (prefix || "").replace(/\/+$/, "") || "/";
  const s = sub.startsWith("/") ? sub : `/${sub}`;
  const joined = (p === "/" ? "" : p) + s;
  const trimmed = joined.replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : "/";
}

/**
 * Replace path params (`:name`, `:name<constraint>`, and `{name}`) with `*`
 * so a server pattern matches a client URL with concrete values inlined.
 */
function normaliseServerPath(p: string): string {
  return p
    .replace(/:[A-Za-z_][\w]*(?:<[^>]*>)?/g, "*")
    .replace(/\{[^}]+\}/g, "*")
    .replace(/\/+$/, "");
}

/**
 * Replace client-side interpolations (`$id`, `${expr}`, `{expr}`) with `*`,
 * matching what `normaliseServerPath` produces for a param.
 */
function normaliseClientPath(p: string): string {
  return p
    .replace(/\$\{[^}]+\}/g, "*")
    .replace(/\$[A-Za-z_][\w]*/g, "*")
    .replace(/\{[^}]+\}/g, "*")
    .replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------
// Git path helpers
// ---------------------------------------------------------------------------

function joinRepoPath(...parts: string[]): string {
  return parts
    .filter((p) => p && p !== ".")
    .join("/")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
}

function dedupeEntries(entries: GitEntry[]): GitEntry[] {
  const seen = new Set<string>();
  const out: GitEntry[] = [];
  for (const e of entries) {
    if (seen.has(e.path)) continue;
    seen.add(e.path);
    out.push(e);
  }
  return out;
}

async function safeList(
  cwd: string,
  ref: GitRef,
  subpath: string,
  signal?: AbortSignal,
): Promise<GitEntry[]> {
  try {
    return await listFiles({ cwd, ref, subpath, signal });
  } catch {
    return [];
  }
}
