# Orca

Drop-in dependency-graph diff viewer for any repository. Builds a commit-level
import graph for one or more language subtrees at two git refs and diffs them,
producing an interactive HTML visualization. Point it at a GitHub pull request
and you can attach review comments directly to the graph.

Ships as:

- **`orca-core`** — npm package (library + CLI)
- **`orca-vscode`** — VS Code extension

## Languages supported

- Go (`*.go` + `go.mod`)
- TypeScript / JavaScript (`*.{ts,tsx,js,jsx}` + `tsconfig.json` path aliases)
- Dart / Flutter (`*.dart` + `pubspec.yaml`)
- Python (`*.py` + `pyproject.toml`)

New languages are added by implementing the `LanguageAdapter` interface.

## Quick start (CLI)

```bash
# Install
npm i -D orca-core

# Create a config at repo root
cat > orca.config.json <<EOF
{
  "subtrees": [
    { "name": "src", "language": "typescript", "subpath": "src" }
  ]
}
EOF

# Build the graph (diff current branch vs main)
npx orca --base main --head HEAD --out ./orca-out
open ./orca-out/index.html
```

For the VS Code extension, install **Orca** from the Marketplace and run
**Orca: Generate Config…** followed by **Orca: Build & Show**. See
[packages/extension/README.md](packages/extension/README.md).

## Repo layout

```
.
├── packages/
│   ├── core/          # orca-core — lib + CLI
│   └── extension/     # orca-vscode — VS Code extension
├── pnpm-workspace.yaml
├── tsconfig.base.json
└── package.json
```

## Development

```bash
pnpm install
pnpm -r build
pnpm -r test
```

To launch the extension in a dev VS Code window: open this repo in VS Code and
press F5.

## License

See [LICENSE](LICENSE).
