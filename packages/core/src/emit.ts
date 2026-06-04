/**
 * Output (emit) layer for orca-core.
 *
 * Renders an {@link OrcaBundle} into a self-contained HTML viewer and
 * (optionally) a sidecar `data.json`. The HTML template lives at
 * `src/viewer/viewer.html` in source and is copied to `dist/viewer.html` by
 * the build (see tsup.config.ts).
 */

import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { OrcaBundle, WriteOptions } from "./types.js";

const DATA_PLACEHOLDER = "__ORCA_DATA__";
const STAMP_PLACEHOLDER = "__BUILD_STAMP__";

/**
 * Resolve the bundled viewer.html path next to this module. Works in both
 * ESM and CJS builds:
 *  - ESM: `import.meta.url` resolves to the .js file in dist/; viewer.html
 *    sits beside it.
 *  - CJS: tsup ships a `shims` polyfill that defines `import.meta.url` in
 *    terms of `__filename`, so the same expression works after bundling.
 *
 * Returns null if no candidate exists (caller throws with context).
 */
function resolveViewerPath(): string | null {
  const candidates: string[] = [];

  try {
    candidates.push(fileURLToPath(new URL("./viewer.html", import.meta.url)));
  } catch {
    // import.meta.url not available in some environments — fall through.
  }

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/**
 * Serialize a bundle as a JS-safe JSON literal. JSON is a syntactic subset
 * of JS object literals, so `JSON.stringify` output is valid inside a
 * `<script>` tag — except for the substring `</`, which would let a literal
 * `</script>` inside any source field close the wrapping tag prematurely.
 * Escape every `</` to `<\/` (still valid JSON / JS, browsers ignore the
 * backslash in strings).
 */
function serializeBundle(bundle: OrcaBundle): string {
  return JSON.stringify(bundle).replace(/<\//g, "<\\/");
}

/**
 * Substitute a literal placeholder for a literal replacement everywhere it
 * appears. `String.prototype.replaceAll(string, string)` is the modern
 * primitive; this wrapper centralizes the call for readability and keeps
 * `$`/`$1` style backrefs inert (JSON payloads frequently contain `$`).
 */
function replaceAllLiteral(input: string, find: string, replacement: string): string {
  return input.split(find).join(replacement);
}

/**
 * Render an HTML page by injecting the bundle JSON into the viewer template.
 * Replaces __ORCA_DATA__ and __BUILD_STAMP__ placeholders.
 *
 * Escapes "</" sequences inside the JSON to prevent </script> injection.
 *
 * @param bundle  the bundle produced by `buildBundle`.
 * @param opts.viewerHtml  optional template string; bypasses on-disk lookup.
 *                         Useful for tests or programmatic callers that
 *                         ship the template themselves.
 */
export function renderHtml(
  bundle: OrcaBundle,
  opts?: { viewerHtml?: string },
): string {
  let template: string;
  const explicit = opts?.viewerHtml;
  if (explicit !== undefined) {
    template = explicit;
  } else {
    const viewerPath = resolveViewerPath();
    if (viewerPath === null) {
      throw new Error(
        "Could not locate viewer.html template next to the emit module. " +
          "Install orca-core (which ships viewer.html in dist/) or " +
          "pass the template explicitly via `renderHtml(bundle, { viewerHtml })`.",
      );
    }
    template = readFileSync(viewerPath, "utf8");
  }

  const payload = serializeBundle(bundle);
  const stamp = new Date().toISOString();

  return replaceAllLiteral(
    replaceAllLiteral(template, DATA_PLACEHOLDER, payload),
    STAMP_PLACEHOLDER,
    stamp,
  );
}

/**
 * Write a bundle to disk. Produces:
 *  - <outDir>/index.html  (self-contained, viewer + embedded data)
 *  - <outDir>/data.json   (raw bundle, for downstream tools; opt-out via emitJson:false)
 *
 * Creates outDir recursively if missing.
 */
export async function writeBundle(
  bundle: OrcaBundle,
  options: WriteOptions,
): Promise<{ htmlPath: string; jsonPath?: string }> {
  const { outDir, emitJson, viewerPath } = options;

  await mkdir(outDir, { recursive: true });

  const renderOpts: { viewerHtml?: string } = {};
  if (viewerPath !== undefined) {
    renderOpts.viewerHtml = await readFile(viewerPath, "utf8");
  }

  const html = renderHtml(bundle, renderOpts);

  const htmlPath = path.join(outDir, "index.html");
  await writeFile(htmlPath, html, "utf8");

  const result: { htmlPath: string; jsonPath?: string } = { htmlPath };

  if (emitJson !== false) {
    const jsonPath = path.join(outDir, "data.json");
    // Compact JSON matches the Python reference build (`separators=(",", ":")`).
    await writeFile(jsonPath, JSON.stringify(bundle), "utf8");
    result.jsonPath = jsonPath;
  }

  return result;
}
