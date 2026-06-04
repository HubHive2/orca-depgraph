import { defineConfig } from "tsup";
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli.ts",
    "adapters/index": "src/adapters/index.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
  target: "node18",
  platform: "node",
  shims: true,
  banner: ({ format }) => {
    if (format === "cjs") {
      return { js: "#!/usr/bin/env node" };
    }
    return {};
  },
  onSuccess: async () => {
    mkdirSync(resolve("dist"), { recursive: true });
    copyFileSync(
      resolve("src/viewer/viewer.html"),
      resolve("dist/viewer.html"),
    );
  },
});
