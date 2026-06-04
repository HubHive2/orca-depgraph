# Orca — context for Claude

Orca is a drop-in **multi-language dependency-graph visualizer**. It diffs
the import graph of a repo between two git refs (or `WORKDIR`) and emits a
self-contained interactive HTML report. It ships as both an npm package
(`orca-core`) and a VS Code extension (`orca-vscode`).

This is a **pnpm workspace monorepo**. Built-in language adapters: Go,
TypeScript/JavaScript, Dart, Python.

## Where things live

```
packages/core/                  # the library + CLI
  src/types.ts                  # all public types — read this first
  src/adapter.ts                # BaseAdapter helper class
  src/adapters/{go,typescript,dart,python}.ts
  src/adapters/index.ts         # adapter registry
  src/config.ts                 # config loader + validator
  src/git.ts                    # git plumbing + credential deny-list
  src/build.ts                  # orchestrator (git + adapters + diff)
  src/diff.ts                   # graph diff + unified-diff
  src/emit.ts                   # HTML/JSON writer
  src/init.ts                   # `orca init` auto-detect + config scaffold
  src/cli.ts                    # CLI entry point (bin: orca)
  src/viewer/viewer.html        # the interactive viewer (vis-network)

packages/extension/             # VS Code extension
  src/extension.ts              # activate/deactivate, command + view registration
  src/commands.ts               # build / show / live / init / rebuild handlers
  src/webview.ts                # editor-pane viewer panel (CSP, base64 bundle)
  src/launcher.ts               # activity-bar sidebar WebviewViewProvider
  src/init.ts                   # config bootstrap
  src/watcher.ts                # live-mode file watcher
  src/state.ts                  # in-memory state
  media/orca.svg                # activity bar icon (currentColor SVG)
  media/vis-network.min.js      # vendored — webview CSP blocks the unpkg CDN

examples/                       # shareable example configs
SECURITY.md                     # security model — READ before touching git.ts
CONTEXT.md                      # context glossary (graph + review terms)
docs/adr/                       # architecture decision records
```

## Architecture in one paragraph

For each subtree in `orca.config.json`, the orchestrator (`build.ts`) calls
the matching language adapter to (1) list files at the base ref via
`git ls-tree`, (2) read their bytes via `git cat-file --batch`, (3) parse
imports with regex (no AST), (4) resolve imports to other files in the
subtree. It does the same at the head ref (or WORKDIR — filesystem walk +
`git hash-object --stdin-paths` for SHAs). It then diffs the two graphs
(`diff.ts`) and emits an `OrcaBundle` into `viewer.html` by replacing the
`__ORCA_DATA__` placeholder.

## Conventions

- **ESM source, dual ESM+CJS output**. Local imports use `.js` suffix.
- **No npm runtime deps** in core (only Node built-ins + git subprocess).
- **Strict TypeScript** with `noUncheckedIndexedAccess`. Guard array/Map
  access with `?? fallback` or explicit narrowing.
- **`import type`** for type-only imports.
- **Adapters extend `BaseAdapter`** — provides `pathFilter`, `isTestFile`,
  `toFileId`, `toPackageId` helpers.
- **No comments unless WHY isn't obvious**. Don't restate what code does.
- **Credential filtering is non-configurable** by design (`git.ts`
  `isCredentialPath` + `DEFAULT_EXCLUDE_DIRS`). User config can extend
  excludes but never weaken these.

## Build & verify

```bash
# Install (use npx pnpm if pnpm not global)
npx pnpm@9.12.3 install

# Typecheck + build both packages
npx pnpm@9.12.3 -r build

# Smoke test against any repo
node packages/core/dist/cli.cjs --config <path>/orca.config.json \
  --base main --head WORKDIR --out ./orca-out --quiet

# Build the VS Code extension .vsix
npx pnpm@9.12.3 package:vsix
```

## When changing things

- **Editing `git.ts`**: re-read SECURITY.md first. The credential
  deny-list and Windows CRLF handling (`git hash-object --stdin-paths`)
  are easy to regress.
- **Editing `viewer.html`**: the viewer is data-driven via
  `window.__BUNDLE__.features.{pattern,stripPrefixes}`. Don't hardcode
  repo-specific paths back in.
- **Adding a new language adapter**: subclass `BaseAdapter`, register in
  `src/adapters/index.ts`, add to the `BuiltinLanguage` union in
  `types.ts`, add detection to `init.ts`.
- **Adding a new bundle field**: update `OrcaBundle` in `types.ts`,
  update the viewer to read it (or ignore it gracefully — viewer should
  tolerate unknown fields).
- **Editing `webview.ts`**: the bundle is base64-encoded and decoded
  client-side via `TextDecoder` — do NOT switch back to inlining raw
  JSON. JSON-in-`<script>` has too many escape edge cases (`</script>`,
  U+2028/2029, surrogates). The CLI's `emit.ts` is allowed to inline
  raw JSON because `file://` browsers don't enforce the same rules.
- **Editing the launcher / activity-bar contribution**: don't add
  explicit `activationEvents` for commands or views — modern VS Code
  auto-generates them and warns on the duplicates. Only add explicit
  events for non-auto cases.

## Domain docs

The context glossary lives in [CONTEXT.md](CONTEXT.md); architecture
decisions live under [docs/adr/](docs/adr/).
