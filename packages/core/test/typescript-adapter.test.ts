import { describe, expect, it } from "vitest";
import { getAdapter } from "../src/adapters/index.js";
import type { ParsedFile, SubtreeConfig } from "../src/types.js";

const SUB: SubtreeConfig = {
  name: "x",
  language: "typescript",
  subpath: ".",
};

function file(fileId: string, imports: string[]): ParsedFile {
  return {
    path: fileId,
    fileId,
    packageId: fileId.includes("/") ? fileId.slice(0, fileId.lastIndexOf("/")) : ".",
    blobSha: "0".repeat(40),
    source: "",
    imports,
    isTest: false,
  };
}

describe("typescript adapter resolveImports", () => {
  const adapter = getAdapter("typescript");

  it("resolves NodeNext .js imports to .ts source", () => {
    const files = [
      file("a.ts", ["./b.js"]),
      file("b.ts", []),
    ];
    const out = adapter.resolveImports(files, SUB);
    expect(out.get("a.ts")?.[0]?.targetFileId).toBe("b.ts");
  });

  it("resolves NodeNext .jsx imports to .tsx", () => {
    const files = [file("a.tsx", ["./b.jsx"]), file("b.tsx", [])];
    const out = adapter.resolveImports(files, SUB);
    expect(out.get("a.tsx")?.[0]?.targetFileId).toBe("b.tsx");
  });

  it("resolves .mjs to .mts and .cjs to .cts", () => {
    const files = [
      file("a.mts", ["./b.mjs"]),
      file("b.mts", []),
      file("c.cts", ["./d.cjs"]),
      file("d.cts", []),
    ];
    const out = adapter.resolveImports(files, SUB);
    expect(out.get("a.mts")?.[0]?.targetFileId).toBe("b.mts");
    expect(out.get("c.cts")?.[0]?.targetFileId).toBe("d.cts");
  });

  it("prefers exact .js when only .js exists (no false TS swap)", () => {
    const files = [file("a.ts", ["./b.js"]), file("b.js", [])];
    const out = adapter.resolveImports(files, SUB);
    expect(out.get("a.ts")?.[0]?.targetFileId).toBe("b.js");
  });

  it("resolves index files in folders", () => {
    const files = [file("a.ts", ["./pkg"]), file("pkg/index.ts", [])];
    const out = adapter.resolveImports(files, SUB);
    expect(out.get("a.ts")?.[0]?.targetFileId).toBe("pkg/index.ts");
  });

  it("returns null target for bare specifiers (external packages)", () => {
    const files = [file("a.ts", ["react"])];
    const out = adapter.resolveImports(files, SUB);
    expect(out.get("a.ts")?.[0]?.targetFileId).toBeNull();
  });
});
