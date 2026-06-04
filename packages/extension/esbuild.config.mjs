import { build, context } from "esbuild";
import { cp, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");

const config = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.cjs",
  // `vscode` is provided by the host and must be left for it to resolve.
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: !production,
  minify: production,
  logLevel: "info",
};

async function copyViewer() {
  await mkdir(resolve("dist/media"), { recursive: true });
  try {
    await cp(
      resolve("../core/dist/viewer.html"),
      resolve("dist/media/viewer.html"),
    );
  } catch (err) {
    console.warn(
      "[esbuild] viewer.html not yet built in core; run `pnpm -r build` first.",
    );
  }
  // Vendored vis-network — webview CSP blocks the unpkg.com CDN, so we ship
  // it locally and rewrite the script src at render time.
  try {
    await cp(
      resolve("media/vis-network.min.js"),
      resolve("dist/media/vis-network.min.js"),
    );
  } catch (err) {
    console.warn(
      "[esbuild] media/vis-network.min.js missing; viewer will fail to load in webview.",
    );
  }
}

if (watch) {
  const ctx = await context(config);
  await ctx.watch();
  await copyViewer();
  console.log("[esbuild] watching for changes...");
} else {
  await build(config);
  await copyViewer();
}
