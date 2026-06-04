# Orca

Orca is a multi-language **dependency-graph diff viewer** for VS Code.

It builds your repository's import graph at two git refs and diffs them,
rendering the result as an interactive graph right inside the editor. Point it
at a GitHub pull request and you can attach review comments directly to lines,
files, packages, and groups in the graph.

Supported languages: **Go**, **TypeScript / JavaScript**, **Dart / Flutter**,
and **Python**.

## Install

Install **Orca** from the VS Code Marketplace:

- Open the Extensions view (`Ctrl+Shift+X` / `Cmd+Shift+X`), search for
  **Orca**, and click **Install**.
- Or open the Quick Open bar (`Ctrl+P` / `Cmd+P`) and run:

  ```
  ext install orca
  ```

## Quick start

1. Open the **Orca** view from the activity bar (the whale icon).
2. Run **Orca: Generate Config…** from the Command Palette
   (`Ctrl+Shift+P` / `Cmd+Shift+P`). This auto-detects the languages in your
   workspace and writes a starter config (default location:
   `.orca/depgraph/config.json`).
3. Run **Orca: Build & Show**. Orca diffs the import graph between your base
   ref (default `main`) and your working tree, then opens the interactive
   graph in an editor panel.

From there you can collapse and expand packages and groups, follow edges
between files, and see at a glance which dependencies were added, removed, or
changed relative to the base ref.

### Live mode

Run **Orca: Toggle Live Mode** to have Orca watch the workspace and rebuild the
graph automatically as you save files. The rebuild is debounced
(see `orca.live.debounceMs`).

### Reviewing a pull request

When you point Orca at a GitHub pull request, the graph diff is overlaid on the
PR's base/head refs and you can attach review comments directly to lines,
files, packages, and groups in the graph. Selecting a branch pair instead of a
PR gives you the same diff view in read-only mode.

## Commands

All commands are available from the Command Palette under the **Orca** category.

| Command | Description |
| --- | --- |
| **Orca: Build** | Build the dependency graph for the configured refs. |
| **Orca: Show Viewer** | Open the most recently built graph in an editor panel. |
| **Orca: Build & Show** | Build the graph and open the viewer in one step. |
| **Orca: Rebuild** | Rebuild the current graph (also on the view title bar). |
| **Orca: Toggle Live Mode** | Watch the workspace and rebuild on save. |
| **Orca: Generate Config…** | Auto-detect languages and scaffold a config file. |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `orca.configPath` | `.orca/depgraph/config.json` | Path to the dependency-graph config file, relative to the workspace root. |
| `orca.baseRef` | `main` | Git ref to diff against. |
| `orca.headRef` | `WORKDIR` | Head ref to diff, or `WORKDIR` for the current working tree. |
| `orca.live.debounceMs` | `500` | Debounce window (ms) for live-mode rebuilds. |

## License

See the bundled license file.
