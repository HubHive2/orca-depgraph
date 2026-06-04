/**
 * Build the Orca VS Code extension .vsix.
 *
 * The Claude Agent SDK is NOT bundled into the .vsix. It's proprietary
 * and must not be redistributed. Instead it's obtained on the user's
 * machine at runtime: installed on demand into the extension's global
 * storage and loaded via an absolute-path dynamic import (see
 * sdkLoader.ts). So there is no dep-graph walk and no
 * `dist/node_modules/` copy here anymore.
 *
 * Pipeline:
 *   1. `pnpm -r build` already produced `dist/extension.cjs` via esbuild
 *      (`vscode` external; SDK loaded dynamically at runtime).
 *   2. `vsce package --no-dependencies` runs from `packages/extension/`
 *      and produces the .vsix.
 */

import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const EXT_DIR = dirname(fileURLToPath(import.meta.url));

function run(cmd, args, opts = {}) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: "inherit", shell: true, ...opts });
    p.on("error", rej);
    p.on("exit", (code) =>
      code === 0 ? res() : rej(new Error(`${cmd} ${args.join(" ")} exit ${code}`)),
    );
  });
}

// `.vscodeignore` re-includes `dist/**`, so any stale `dist/node_modules/`
// left by an older build (back when the SDK was bundled) would be packaged.
// Remove it up front — nothing under dist/node_modules should ship anymore.
console.log("[build-vsix] removing any stale dist/node_modules");
await rm(resolve(EXT_DIR, "dist", "node_modules"), {
  recursive: true,
  force: true,
});

console.log("[build-vsix] running vsce package");
await run("npx", ["@vscode/vsce", "package", "--no-dependencies"], {
  cwd: EXT_DIR,
});

console.log("[build-vsix] done");
