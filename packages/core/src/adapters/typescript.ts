import path from "node:path";
import { BaseAdapter } from "../adapter.js";
import type {
  ParsedFile,
  PathAlias,
  ResolvedImport,
  SubtreeConfig,
} from "../types.js";

// Matches: import/export from "x", import("x"), require("x"). One capture
// group per arm — only one will be non-empty per match.
const TS_IMPORT_RE =
  /(?:^|\s)(?:import|export)\s+(?:[\w*${}\s,]+\s+from\s+)?['"]([^'"]+)['"]|(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

const PROBE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

// NodeNext TS convention: source uses `.ts` but imports reference `.js`. When
// the candidate ends in a JS-family suffix and no exact match exists, try the
// TS-family equivalent before falling back to extension probing.
const JS_TO_TS_SWAP: ReadonlyArray<readonly [string, string]> = [
  [".js", ".ts"],
  [".jsx", ".tsx"],
  [".mjs", ".mts"],
  [".cjs", ".cts"],
];

/** TypeScript / JavaScript language adapter. */
export class TypeScriptAdapter extends BaseAdapter {
  readonly id = "typescript";

  override defaultExtensions(): string[] {
    return [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
  }

  override defaultExcludeDirs(): string[] {
    return [...super.defaultExcludeDirs(), ".next", "node_modules"];
  }

  override pathFilter(p: string, config: SubtreeConfig): boolean {
    // Type-declaration files have no runtime import semantics for our graph.
    if (p.endsWith(".d.ts")) return false;
    return super.pathFilter(p, config);
  }

  parseFile(
    p: string,
    source: string,
    blobSha: string,
    config: SubtreeConfig,
  ): ParsedFile {
    const fileId = this.toFileId(p, config.subpath);
    return {
      path: p,
      fileId,
      packageId: this.toPackageId(fileId),
      blobSha,
      source,
      imports: parseTsImports(source),
      isTest: this.isTestFile(p),
    };
  }

  resolveImports(
    files: ParsedFile[],
    config: SubtreeConfig,
  ): Map<string, ResolvedImport[]> {
    const allFiles = new Set<string>();
    for (const f of files) allFiles.add(f.fileId);

    // Longest-prefix-first so "@/core/" wins over "@/".
    const aliases: PathAlias[] = [...(config.pathAliases ?? [])].sort(
      (a, b) => b.prefix.length - a.prefix.length,
    );

    const out = new Map<string, ResolvedImport[]>();
    for (const f of files) {
      const importerDir = this.toPackageId(f.fileId);
      const resolved: ResolvedImport[] = [];
      for (const raw of f.imports) {
        resolved.push(resolveOne(raw, importerDir, aliases, allFiles));
      }
      out.set(f.fileId, resolved);
    }
    return out;
  }
}

function parseTsImports(source: string): string[] {
  const imports: string[] = [];
  for (const m of source.matchAll(TS_IMPORT_RE)) {
    const spec = m[1] ?? m[2];
    if (spec) imports.push(spec);
  }
  return imports;
}

function resolveOne(
  raw: string,
  importerDir: string,
  aliases: PathAlias[],
  allFiles: Set<string>,
): ResolvedImport {
  let candidate: string | null = null;

  for (const a of aliases) {
    if (raw.startsWith(a.prefix)) {
      candidate = path.posix.normalize(
        path.posix.join(a.target, raw.slice(a.prefix.length)),
      );
      break;
    }
  }

  if (candidate === null && (raw.startsWith("./") || raw.startsWith("../"))) {
    const base = importerDir === "." ? "" : importerDir;
    candidate = path.posix.normalize(path.posix.join(base, raw));
  }

  if (candidate === null) {
    // Bare specifier (external package) or unresolvable.
    return { raw, targetFileId: null, targetPackageId: null };
  }

  const hit = probe(candidate, allFiles);
  if (!hit) return { raw, targetFileId: null, targetPackageId: null };

  const idx = hit.lastIndexOf("/");
  const targetPkg = idx < 0 ? "." : hit.slice(0, idx);
  return { raw, targetFileId: hit, targetPackageId: targetPkg };
}

function probe(candidate: string, allFiles: Set<string>): string | null {
  if (allFiles.has(candidate)) return candidate;
  for (const [jsExt, tsExt] of JS_TO_TS_SWAP) {
    if (candidate.endsWith(jsExt)) {
      const swapped = `${candidate.slice(0, -jsExt.length)}${tsExt}`;
      if (allFiles.has(swapped)) return swapped;
    }
  }
  for (const ext of PROBE_EXTS) {
    const withExt = `${candidate}${ext}`;
    if (allFiles.has(withExt)) return withExt;
  }
  for (const ext of PROBE_EXTS) {
    const idx = `${candidate}/index${ext}`;
    if (allFiles.has(idx)) return idx;
  }
  return null;
}
