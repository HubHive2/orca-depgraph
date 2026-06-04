import type {
  LanguageAdapter,
  ParsedFile,
  ResolvedImport,
  SubtreeConfig,
} from "./types.js";

/**
 * Optional convenience base class for adapter authors. Provides:
 *  - default test-file heuristic
 *  - extension-based pathFilter
 *  - directory-prefix exclusion
 *
 * Subclasses MUST implement `parseFile` and `resolveImports`.
 */
export abstract class BaseAdapter implements LanguageAdapter {
  abstract readonly id: string;
  abstract defaultExtensions(): string[];

  defaultExcludeDirs(): string[] {
    return ["node_modules", ".git", ".cache", "dist", "build", "out"];
  }

  pathFilter(path: string, config: SubtreeConfig): boolean {
    const exts = config.extensions ?? this.defaultExtensions();
    if (!exts.some((ext) => path.endsWith(ext))) return false;

    const excludes = [
      ...this.defaultExcludeDirs(),
      ...(config.excludeDirs ?? []),
    ];
    for (const dir of excludes) {
      if (path.includes(`/${dir}/`) || path.startsWith(`${dir}/`)) return false;
    }

    for (const pat of config.generatedPatterns ?? []) {
      if (matchesGlob(path, pat)) return false;
    }
    for (const pat of config.excludePatterns ?? []) {
      if (matchesGlob(path, pat)) return false;
    }
    return true;
  }

  abstract parseFile(
    path: string,
    source: string,
    blobSha: string,
    config: SubtreeConfig,
  ): ParsedFile;

  abstract resolveImports(
    files: ParsedFile[],
    config: SubtreeConfig,
  ): Map<string, ResolvedImport[]>;

  /** Standard test-file heuristic shared across languages. */
  protected isTestFile(path: string): boolean {
    const base = path.toLowerCase();
    return (
      base.endsWith("_test.go") ||
      base.endsWith(".test.ts") ||
      base.endsWith(".test.tsx") ||
      base.endsWith(".test.js") ||
      base.endsWith(".test.jsx") ||
      base.endsWith(".spec.ts") ||
      base.endsWith(".spec.tsx") ||
      base.endsWith(".spec.js") ||
      base.endsWith("_test.dart") ||
      base.endsWith("_test.py") ||
      base.includes("/__tests__/") ||
      base.includes("/test/") ||
      base.includes("/tests/")
    );
  }

  /** Compute subtree-relative fileId from a repo-relative path. */
  protected toFileId(path: string, subpath: string): string {
    const prefix = subpath.endsWith("/") ? subpath : `${subpath}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : path;
  }

  /** Default packageId: the directory of the fileId, or "." for root files. */
  protected toPackageId(fileId: string): string {
    const idx = fileId.lastIndexOf("/");
    return idx < 0 ? "." : fileId.slice(0, idx);
  }
}

/** Tiny glob matcher: supports `*` (no slash) and `**`. */
function matchesGlob(path: string, pattern: string): boolean {
  const re = new RegExp(
    "^" +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, "::DOUBLE::")
        .replace(/\*/g, "[^/]*")
        .replace(/::DOUBLE::/g, ".*") +
      "$",
  );
  return re.test(path);
}
