import path from "node:path";
import { BaseAdapter } from "../adapter.js";
import type { ParsedFile, ResolvedImport, SubtreeConfig } from "../types.js";

// `import`, `export`, and `part` all reference other files in Dart.
const DART_IMPORT_RE = /(?:import|export|part)\s+['"]([^'"]+)['"]/g;

const DART_GENERATED_DEFAULTS = ["*.g.dart", "*.freezed.dart"];

/** Dart / Flutter language adapter. */
export class DartAdapter extends BaseAdapter {
  readonly id = "dart";

  override defaultExtensions(): string[] {
    return [".dart"];
  }

  override pathFilter(p: string, config: SubtreeConfig): boolean {
    // Merge generated-file defaults with any user-supplied patterns before
    // delegating to the base filter.
    const merged: SubtreeConfig = {
      ...config,
      generatedPatterns: [
        ...DART_GENERATED_DEFAULTS,
        ...(config.generatedPatterns ?? []),
      ],
    };
    return super.pathFilter(p, merged);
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
      imports: parseDartImports(source),
      isTest: this.isTestFile(p),
    };
  }

  resolveImports(
    files: ParsedFile[],
    config: SubtreeConfig,
  ): Map<string, ResolvedImport[]> {
    const moduleId = config.moduleId;
    const allFiles = new Set<string>();
    for (const f of files) allFiles.add(f.fileId);

    const out = new Map<string, ResolvedImport[]>();
    for (const f of files) {
      const importerDir = this.toPackageId(f.fileId);
      const resolved: ResolvedImport[] = [];
      for (const raw of f.imports) {
        resolved.push(resolveOne(raw, importerDir, moduleId, allFiles));
      }
      out.set(f.fileId, resolved);
    }
    return out;
  }
}

function parseDartImports(source: string): string[] {
  const imports: string[] = [];
  for (const m of source.matchAll(DART_IMPORT_RE)) {
    const spec = m[1];
    if (spec) imports.push(spec);
  }
  return imports;
}

function resolveOne(
  raw: string,
  importerDir: string,
  moduleId: string | undefined,
  allFiles: Set<string>,
): ResolvedImport {
  if (raw.startsWith("dart:")) {
    return { raw, targetFileId: null, targetPackageId: null };
  }

  let candidate: string | null = null;

  if (raw.startsWith("package:")) {
    if (!moduleId) {
      return { raw, targetFileId: null, targetPackageId: null };
    }
    const ownPrefix = `package:${moduleId}/`;
    if (raw.startsWith(ownPrefix)) {
      // `package:<self>/foo/bar.dart` → subtree-relative `foo/bar.dart`.
      candidate = raw.slice(ownPrefix.length);
    } else {
      return { raw, targetFileId: null, targetPackageId: null };
    }
  } else if (raw.startsWith("./") || raw.startsWith("../") || !raw.includes(":")) {
    // Treat anything without a URI scheme as a relative path.
    const base = importerDir === "." ? "" : importerDir;
    candidate = path.posix.normalize(path.posix.join(base, raw));
  } else {
    return { raw, targetFileId: null, targetPackageId: null };
  }

  if (!candidate.endsWith(".dart")) candidate = `${candidate}.dart`;
  if (!allFiles.has(candidate)) {
    return { raw, targetFileId: null, targetPackageId: null };
  }

  const idx = candidate.lastIndexOf("/");
  const pkg = idx < 0 ? "." : candidate.slice(0, idx);
  return { raw, targetFileId: candidate, targetPackageId: pkg };
}
