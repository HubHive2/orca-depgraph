import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { buildBundle } from "./build.js";
import { loadConfig } from "./config.js";
import { writeBundle } from "./emit.js";
import { builtinAdapters } from "./adapters/index.js";
import { orcaInit } from "./init.js";
import { WORKDIR_REF, type GitRef } from "./types.js";

const USAGE = `orca — multi-language dependency graph builder

Usage:
  orca init [--force]                Scaffold orca.config.json for this repo.
  orca [build] [options]             Build a dependency graph diff.

Build options:
  --config <path>        Path to orca.config.json (default: ./orca.config.json)
  --base <ref>           Base git ref to diff against (default: main)
  --head <ref|WORKDIR>   Head ref or WORKDIR for current tree (default: HEAD)
  --dirty-base <ref>     Mark dirty files relative to this ref when head=WORKDIR (default: HEAD)
  --out <dir>            Output directory (default: ./orca-out)
  --only <names>         Comma-separated subtree names to build (default: all)
  --no-json              Do not write data.json alongside index.html
  --quiet                Suppress progress output

Init options:
  --force                Overwrite an existing orca.config.json

Common:
  -h, --help             Show this help

Built-in adapters: ${builtinAdapters().join(", ")}
`;

interface CliArgs {
  config: string;
  base: string;
  head: GitRef;
  dirtyBase: GitRef;
  out: string;
  only: string[];
  emitJson: boolean;
  quiet: boolean;
}

function parse(): CliArgs {
  const { values } = parseArgs({
    options: {
      config: { type: "string", default: ".orca/depgraph/config.json" },
      base: { type: "string", default: "main" },
      head: { type: "string", default: "HEAD" },
      "dirty-base": { type: "string" },
      out: { type: "string", default: "orca-out" },
      only: { type: "string" },
      "no-json": { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  const headRaw = values.head as string;
  const head: GitRef = headRaw === "WORKDIR" ? WORKDIR_REF : headRaw;

  const dirtyBaseRaw = values["dirty-base"] as string | undefined;
  const dirtyBase: GitRef =
    dirtyBaseRaw === "WORKDIR"
      ? WORKDIR_REF
      : (dirtyBaseRaw ?? (head === WORKDIR_REF ? "HEAD" : headRaw));

  const onlyStr = values.only as string | undefined;
  const only = onlyStr ? onlyStr.split(",").map((s) => s.trim()) : [];

  return {
    config: values.config as string,
    base: values.base as string,
    head,
    dirtyBase,
    out: values.out as string,
    only,
    emitJson: !(values["no-json"] as boolean),
    quiet: values.quiet as boolean,
  };
}

async function runInit(): Promise<void> {
  const cwd = process.cwd();
  const force = process.argv.includes("--force");
  const result = await orcaInit({ cwd, force });
  process.stdout.write(
    result.configWritten
      ? `Wrote ${result.configPath}\n`
      : `Preserved existing ${result.configPath} (use --force to overwrite)\n`,
  );
  process.stdout.write(`Refreshed ${result.agentPromptPath}\n`);
  process.stdout.write(
    `${result.configWritten ? "Detected" : "Loaded"} ${result.detected.length} subtree(s): ${
      result.detected.map((s) => `${s.name} (${s.language})`).join(", ") ||
      "none — fill in by hand"
    }\n`,
  );
  if (result.warnings.length > 0) {
    process.stdout.write(`Warnings:\n`);
    for (const w of result.warnings) process.stdout.write(`  - ${w}\n`);
  }
  process.stdout.write(
    `\nNext: open ${result.agentPromptPath} and share it with your coding agent to refine the config.\n`,
  );
}

async function main(): Promise<void> {
  // Subcommand dispatch must happen BEFORE parseArgs (parseArgs has no
  // built-in subcommand support and treats unknown positionals as errors).
  const firstArg = process.argv[2];
  if (firstArg === "init") {
    await runInit();
    return;
  }
  // Allow `orca build` as an explicit alias of the default action.
  if (firstArg === "build") {
    process.argv.splice(2, 1);
  }

  const args = parse();
  const cwd = process.cwd();

  const config = await loadConfig(resolve(cwd, args.config));

  const bundle = await buildBundle({
    config,
    cwd,
    base: args.base,
    head: args.head,
    dirtyBase: args.dirtyBase,
    only: args.only,
    onProgress: args.quiet
      ? undefined
      : (e) => {
          const prefix = e.subtree ? `[${e.subtree}] ` : "";
          process.stderr.write(`${prefix}${e.message}\n`);
        },
  });

  const { htmlPath, jsonPath } = await writeBundle(bundle, {
    outDir: resolve(cwd, args.out),
    emitJson: args.emitJson,
  });

  if (!args.quiet) {
    const subtreeCount = Object.keys(bundle.subtrees).length;
    const fileCount = Object.values(bundle.subtrees).reduce(
      (sum, s) => sum + s.file.nodes.length,
      0,
    );
    process.stderr.write(
      `\nWrote ${subtreeCount} subtree(s), ${fileCount} file node(s).\n`,
    );
    process.stderr.write(`  HTML: ${htmlPath}\n`);
    if (jsonPath) process.stderr.write(`  JSON: ${jsonPath}\n`);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`orca: ${msg}\n`);
  process.exit(1);
});
