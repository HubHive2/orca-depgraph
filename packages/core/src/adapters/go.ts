import { BaseAdapter } from "../adapter.js";
import type { ParsedFile, ResolvedImport, SubtreeConfig } from "../types.js";

// Block form: `import ( ... )` with one quoted path per line.
const GO_IMPORT_BLOCK_RE = /import\s*\(([^)]*)\)/gs;
// One quoted path inside a block, optional alias prefix.
const GO_IMPORT_BLOCK_LINE_RE = /(?:[a-zA-Z_]\w*\s+)?"([^"]+)"/g;
// Single-line: `import "path"` or `import alias "path"`.
const GO_IMPORT_SINGLE_RE = /^\s*import\s+(?:[a-zA-Z_]\w*\s+)?"([^"]+)"/gm;

/** Go language adapter. */
export class GoAdapter extends BaseAdapter {
  readonly id = "go";

  override defaultExtensions(): string[] {
    return [".go"];
  }

  override defaultExcludeDirs(): string[] {
    return [...super.defaultExcludeDirs(), "vendor"];
  }

  parseFile(
    path: string,
    source: string,
    blobSha: string,
    config: SubtreeConfig,
  ): ParsedFile {
    const fileId = this.toFileId(path, config.subpath);
    const packageId = this.toPackageId(fileId);
    return {
      path,
      fileId,
      packageId,
      blobSha,
      source,
      imports: parseGoImports(source),
      isTest: this.isTestFile(path),
    };
  }

  resolveImports(
    files: ParsedFile[],
    config: SubtreeConfig,
  ): Map<string, ResolvedImport[]> {
    const moduleId = config.moduleId;
    if (!moduleId) {
      throw new Error(
        `GoAdapter requires \`moduleId\` (the Go module path from go.mod) in subtree "${config.name}".`,
      );
    }

    // In Go, all files in one directory form one package; build that lookup first.
    const dirToPkg = new Map<string, string>();
    for (const f of files) {
      dirToPkg.set(f.packageId, f.packageId);
    }

    const out = new Map<string, ResolvedImport[]>();
    for (const f of files) {
      const resolved: ResolvedImport[] = [];
      for (const raw of f.imports) {
        resolved.push(resolveOne(raw, moduleId, dirToPkg));
      }
      out.set(f.fileId, resolved);
    }
    return out;
  }
}

function parseGoImports(source: string): string[] {
  const imports: string[] = [];
  for (const block of source.matchAll(GO_IMPORT_BLOCK_RE)) {
    const inner = block[1] ?? "";
    for (const line of inner.matchAll(GO_IMPORT_BLOCK_LINE_RE)) {
      const spec = line[1];
      if (spec) imports.push(spec);
    }
  }
  for (const m of source.matchAll(GO_IMPORT_SINGLE_RE)) {
    const spec = m[1];
    if (spec) imports.push(spec);
  }
  return imports;
}

function resolveOne(
  raw: string,
  moduleId: string,
  dirToPkg: Map<string, string>,
): ResolvedImport {
  if (raw !== moduleId && !raw.startsWith(`${moduleId}/`)) {
    return { raw, targetFileId: null, targetPackageId: null };
  }
  const sub = raw === moduleId ? "." : raw.slice(moduleId.length + 1);
  const targetDir = sub || ".";
  const pkg = dirToPkg.get(targetDir);
  if (!pkg) return { raw, targetFileId: null, targetPackageId: null };
  // Virtual `pkg:` node lets the viewer keep file-level edges aggregated.
  return { raw, targetFileId: `pkg:${pkg}`, targetPackageId: pkg };
}
