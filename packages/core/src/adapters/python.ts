import { BaseAdapter } from "../adapter.js";
import type { ParsedFile, ResolvedImport, SubtreeConfig } from "../types.js";

// `import foo`, `import foo as bar`, `import foo, bar as baz`.
const PY_IMPORT_RE = /^\s*import\s+([\w.,\s]+?)(?:\s+as\s+\w+)?\s*$/gm;
// `from .pkg import x`, `from ..pkg.sub import x`, `from pkg import x`.
const PY_FROM_RE = /^\s*from\s+(\.+)?([\w.]*)\s+import\s+/gm;

/** Python language adapter. */
export class PythonAdapter extends BaseAdapter {
  readonly id = "python";

  override defaultExtensions(): string[] {
    return [".py"];
  }

  override defaultExcludeDirs(): string[] {
    return [
      ...super.defaultExcludeDirs(),
      "__pycache__",
      ".venv",
      "venv",
      ".tox",
    ];
  }

  // Python prefixes test files with `test_`, not just suffixes — base helper
  // covers `_test.py` and `/tests/` already, so just add the prefix case.
  protected override isTestFile(p: string): boolean {
    if (super.isTestFile(p)) return true;
    const last = p.lastIndexOf("/");
    const base = (last < 0 ? p : p.slice(last + 1)).toLowerCase();
    return base.startsWith("test_") && base.endsWith(".py");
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
      packageId: this.packageIdFor(fileId),
      blobSha,
      source,
      imports: parsePyImports(source),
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
      const importerDir = this.packageIdFor(f.fileId);
      const resolved: ResolvedImport[] = [];
      for (const raw of f.imports) {
        resolved.push(
          this.resolveOne(raw, f.fileId, importerDir, moduleId, allFiles),
        );
      }
      out.set(f.fileId, resolved);
    }
    return out;
  }

  /** For `__init__.py` the package id is its containing directory. */
  private packageIdFor(fileId: string): string {
    return this.toPackageId(fileId);
  }

  private resolveOne(
    raw: string,
    _importerFileId: string,
    importerDir: string,
    moduleId: string | undefined,
    allFiles: Set<string>,
  ): ResolvedImport {
    if (raw.startsWith(".")) {
      return resolveRelative(raw, importerDir, allFiles);
    }

    let modulePath = raw;
    if (moduleId && raw.startsWith(`${moduleId}.`)) {
      modulePath = raw.slice(moduleId.length + 1);
    } else if (moduleId && raw === moduleId) {
      modulePath = "";
    }

    return resolveAbsolute(raw, modulePath, allFiles);
  }
}

function parsePyImports(source: string): string[] {
  const imports: string[] = [];

  for (const m of source.matchAll(PY_IMPORT_RE)) {
    const list = m[1];
    if (!list) continue;
    for (const part of list.split(",")) {
      // Each comma-piece may itself have an `as` alias.
      const stripped = part.trim().split(/\s+as\s+/)[0] ?? "";
      if (stripped) imports.push(stripped);
    }
  }

  for (const m of source.matchAll(PY_FROM_RE)) {
    const dots = m[1] ?? "";
    const mod = m[2] ?? "";
    if (dots) imports.push(`${dots}${mod}`);
    else if (mod) imports.push(mod);
  }

  return imports;
}

function resolveRelative(
  raw: string,
  importerDir: string,
  allFiles: Set<string>,
): ResolvedImport {
  let n = 0;
  while (n < raw.length && raw[n] === ".") n++;

  // `from . import x` (1 dot) stays in importerDir; `from .. import x` goes up one, etc.
  const parts = importerDir === "." ? [] : importerDir.split("/");
  const upCount = n - 1;
  if (upCount > parts.length) {
    return { raw, targetFileId: null, targetPackageId: null };
  }
  const baseParts = upCount === 0 ? parts : parts.slice(0, parts.length - upCount);

  const tail = raw.slice(n).replace(/\./g, "/");
  const joined = [...baseParts, ...(tail ? [tail] : [])].join("/");
  return matchModule(raw, joined, allFiles);
}

function resolveAbsolute(
  raw: string,
  modulePath: string,
  allFiles: Set<string>,
): ResolvedImport {
  const joined = modulePath.replace(/\./g, "/");
  return matchModule(raw, joined, allFiles);
}

function matchModule(
  raw: string,
  joined: string,
  allFiles: Set<string>,
): ResolvedImport {
  if (!joined) return { raw, targetFileId: null, targetPackageId: null };
  const file = `${joined}.py`;
  if (allFiles.has(file)) {
    const idx = file.lastIndexOf("/");
    const pkg = idx < 0 ? "." : file.slice(0, idx);
    return { raw, targetFileId: file, targetPackageId: pkg };
  }
  const pkgInit = `${joined}/__init__.py`;
  if (allFiles.has(pkgInit)) {
    return { raw, targetFileId: pkgInit, targetPackageId: joined };
  }
  return { raw, targetFileId: null, targetPackageId: null };
}
