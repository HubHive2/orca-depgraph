# Orca — agent setup instructions

You are helping the user configure **Orca**, a multi-language dependency-graph
tool that runs in this repository. A starter `orca.config.json` has been
written in the repo root by `orca init`. Your job is to **review and refine
it** so the resulting graph clusters the codebase by **feature**, not by
folder structure.

The auto-detector is intentionally generous about top-level dirs (it dumps
them all into `groups`). It cannot guess what the actual features of the
product are — only you, reading the code, can do that. The work below is
mandatory; **do not skip directly to editing the JSON.**

## What was auto-detected

- **core** (`typescript`) at `packages/core/src`
- **extension** (`typescript`) at `packages/extension/src`

## What still needs your attention

_None._

## STEP 0 — Feature enumeration (MANDATORY, do this FIRST)

Before you touch `featureRoots`, `features.pattern`, or anything else
in the config, you must complete the following enumeration. Write the
result out (in your chat / scratch space — it does not need to be saved
to a file). Only after this enumeration is complete may you edit the
JSON.

### 0.1 — Identify every feature

For each subtree, **list every feature in the codebase by name**. A
feature is a vertical slice of business functionality — `billing`,
`auth`, `checkout`, `onboarding`, etc. Not technical layers (those
are *groups*, see step 1).

Read the code to figure out the feature list. Useful starting points:
- README / docs / package manifest descriptions
- A `features/`, `domain/`, `modules/`, or `usecases/` directory
- HTTP route names, top-level CLI subcommands, navigation items
- File-name prefixes that recur across multiple layers
  (`billing_*`, `*_billing.*`, `user_*`, etc.)

Aim for a list of 5–30 features per subtree. If you can only find one
or two, you have not looked hard enough — keep reading. If you have
50+, you are probably listing files, not features; coarsen.

### 0.2 — Locate each feature's code

For **every** feature in your list, find where its files live. Use `ls`,
`grep`, or `find` aggressively. Classify each feature into exactly one
of these three shapes:

| Shape | What it looks like | How you'll declare it |
|---|---|---|
| **A. Single folder** | All of `billing`'s code is under `domain/billing/` (or `features/billing/`, etc.) | A `featureRoots` entry, `style: "feature-first"` |
| **B. Named convention across folders** | Files are scattered but share a token: `services/billing.service.go`, `api/routes/billing_routes.go`, `storage/billing_repo.go` — all contain `billing` in the filename | One or more `featureRoots` entries, `style: "elemental"`, with a `filenamePattern` whose **capture group 1** is the feature name |
| **C. Scattered with no convention** | Files live in unrelated folders and the feature name is **not** in the path or filename: `usecases/place_order.dart`, `repositories/order_repo.dart`, `widgets/cart_screen.dart` all belong to the `checkout` feature | A `features.explicit` entry with one or more regex patterns |

Write down, for each feature, **which shape it has and the path/pattern
that proves it.** Example scratch output:

```
billing      → A — domain/billing/
auth         → B — services/auth.service.go, api/routes/auth_routes.go
checkout     → C — lib/usecases/place_order.dart,
                   lib/usecases/cart_*.dart,
                   lib/repositories/order_repo.dart,
                   lib/widgets/cart_screen.dart
```

### 0.3 — Decide each feature's declaration

Translate the table above into Orca config entries:

- **Shape A → `featureRoots` (feature-first).** Each top-level folder
  that contains one subdir per feature becomes one root. Multiple
  features that share the same parent (e.g. all of `domain/*`) need
  **one** root entry, not one per feature.
- **Shape B → `featureRoots` (elemental).** One root per layer
  directory (`services/`, `api/routes/`, …) with a `filenamePattern`
  whose capture group 1 yields the feature name. **Verify by tracing
  three real filenames** through your regex before adding it.
- **Shape C → `features.explicit`.** One entry per feature, named
  after the feature, with a `patterns` array of one or more regex
  strings. Patterns are tested against the subtree-relative path
  *after* `features.stripPrefixes` is applied.

For features with mixed shapes (e.g. `billing` has a `domain/billing/`
folder AND a `services/billing.service.go` file), declare all the
contributing `featureRoots` so the viewer pulls them into one cluster.
Use the **same name spelling/casing** across all of them — `billing`
in one root and `billings` in another produces two clusters.

### 0.4 — Coverage check

After declaring everything, **every file you care about must map to a
feature.** Walk back through your list and confirm:

- No feature was forgotten.
- No declaration matches the *wrong* files (especially elemental
  filenamePattern regexes — easy to over-match).
- Files that aren't features (e.g. `config/`, `utilities/`, `shared/`)
  are routed to `groups` (next section), not `featureRoots`.

Only now may you edit `orca.config.json`.

## Structural groups (per-subtree, for non-feature code)

Once features are declared, look at what's left — the code that has no
feature semantics. This is the layer/infra code: `cmd/`, `config/`,
`utilities/`, `shared/`, `internal/`, etc. These belong in the subtree's
`groups` array so users can collapse them in the viewer.

The init step seeded `groups` with every top-level directory it found.
**Prune** that list:

- Drop any group whose directory you've already claimed via a
  `featureRoot` (don't double-list `domain/` if it's a feature-first
  root).
- Drop any group that ends up with a count of 0 once you run `orca`.
- Keep the order tight: `groups` are matched **first-match-wins**, so
  list more specific prefixes before broader ones.

## What each dir is (cheat sheet)

| If the dir... | Use... |
|---|---|
| Is an independent project (own go.mod/tsconfig/pubspec) | A new **subtree** |
| Holds **feature subdirectories** (one dir per feature) | A `featureRoots` entry with `style: "feature-first"` |
| Holds **flat files named `<feature>.<role>.<ext>`** | A `featureRoots` entry with `style: "elemental"` + `filenamePattern` |
| Holds **scattered files** for a feature with no naming token | A `features.explicit` entry per affected feature |
| Is structural infra with no feature semantics (`cmd/`, `shared/`, `config/`, `utilities/`) | A `groups` entry (collapsible in the viewer) |
| Is tests-only (`test/`, `__tests__/`, `*.test`) | An entry in `excludeDirs` |
| Is build output (`dist/`, `build/`, `.next/`) | Already in defaults; don't list |

## Field reference

For each subtree, verify and improve:

1. **`subpath`** — the directory under the repo root that contains source
   for that language. Should be the smallest path that contains all the
   files you want graphed.

2. **`moduleId`** — the module/package name used in import statements:
   - **Go**: the `module` declaration in `go.mod` (e.g. `github.com/foo/bar`).
   - **Dart**: the `name:` in `pubspec.yaml` (e.g. `mobile`).
   - **Python**: the package name in `pyproject.toml` `[project]` or the
     top-level package directory.
   - **TypeScript**: not used (resolution is fully path-based).

3. **`pathAliases`** (TypeScript only) — array of `{prefix, target}`
   objects matching the project's `tsconfig.json` `paths`. Aliases are
   **subtree-relative** (target paths are relative to `subpath`, not the
   repo root). Example:
   ```json
   "pathAliases": [
     { "prefix": "@/core/", "target": "src/app/core/" },
     { "prefix": "@/", "target": "src/" }
   ]
   ```
   Sort longest-prefix-first.

4. **`excludeDirs`** — directory basenames to skip during the walk.
   Defaults are sensible (`node_modules`, `.next`, etc.) — only add if the
   repo has generated/vendored code in non-standard places.

5. **`excludePatterns`** — glob patterns (`*.foo`, `**/bar/*`) for files
   to skip. Useful for generated files Orca shouldn't index.

6. **`generatedPatterns`** — same as `excludePatterns` but semantically
   for generated code (so it shows up in the right log message).

7. **`includeTests`** — `true` by default. Set to `false` if test files
   should not appear as nodes in the graph.

8. **`testPaths`** — extra repo-relative directories that hold tests
   living *outside* `subpath`. Used when tests aren't colocated with
   source. Files found here are listed, parsed, and force-tagged
   `is_test: true`, so the viewer's testing-heatmap counts them.
   ```json
   "subpath": "mobile/lib",
   "testPaths": ["mobile/test"]
   ```
   Common cases:
   - **Flutter/Dart** — source in `lib/`, tests in sibling `test/`.
   - **Python (src layout)** — source in `src/`, tests in sibling `tests/`.
   When tests are colocated with source (Go `_test.go`, TS `.test.ts`),
   leave this empty — the path-suffix heuristic already catches them.

9. **`groups`** — array of named structural groups. Each group has
   `name` plus exactly one of `prefix` (literal path prefix) or
   `pattern` (regex). Order matters — first match wins. Example:
   ```json
   "groups": [
     { "name": "routing", "prefix": "src/app/" },
     { "name": "shared", "prefix": "src/shared/" },
     { "name": "lib",    "prefix": "src/lib/" }
   ]
   ```
   These are shown as collapsible mega-nodes in the viewer. Collapsing
   replaces every member node with one node, and aggregates incoming /
   outgoing edges. Useful for hiding noise (the "routing" or "shared"
   layer often dominates the graph).

   **Pattern vs. prefix:** prefer `prefix` for cheap exact matches
   (`"app/"`). Use `pattern` (regex) when you need a more flexible
   match, e.g. `"^services\\/[^/]+\\.service\\.go$"` for flat service files.

10. **`featureRoots`** — declares **where features live** in this
    subtree and **how** the feature key is extracted. The viewer reads
    this to (a) cluster files of the same feature together and (b) colour
    each node's border by which layer it came from. Each root has:
    - `path` — subtree-relative directory holding the layer.
    - `style` — `"feature-first"` or `"elemental"`.
    - `filenamePattern` — *required for elemental*, optional otherwise.
      A regex with one capture group; capture #1 is the feature name.
      Tested against the filename relative to `path`.
    - `layer` — display name (drives border colour). Defaults to the
      basename of `path`.

    **Feature-first example** (HubHive server domain):
    ```json
    { "path": "domain", "style": "feature-first", "layer": "domain" }
    ```
    Files like `domain/business/post.go`, `domain/business/storage.go`
    all map to feature `business`, layer `domain`.

    **Elemental example** (HubHive server services):
    ```json
    {
      "path": "services",
      "style": "elemental",
      "filenamePattern": "^([a-z][a-z0-9_]*)\\.service\\.go$",
      "layer": "services"
    }
    ```
    `services/business.service.go` → feature `business`, layer
    `services`. Combined with the domain root above, `business` becomes
    one cluster pulling files from both layers.

    **Combined example** — a mixed-architecture Go server:
    ```json
    "featureRoots": [
      { "path": "domain", "style": "feature-first" },
      { "path": "services", "style": "elemental",
        "filenamePattern": "^([a-z_]+)\\.service\\.go$" },
      { "path": "api/routes", "style": "elemental",
        "filenamePattern": "^([a-z_]+)_routes\\.go$" }
    ]
    ```
    Order matters: list narrower paths (`api/routes`) before broader
    ones (`api`). First match wins.

    **Common feature-key gotchas**:
    - Make sure all roots use the **same casing/spelling** for feature
      names. If `domain/business/` uses singular and
      `services/businesses.service.go` uses plural, they'll be two
      clusters. Normalise at the source if you can.
    - Anchor regexes with `^` and `$` so partial matches don't trip
      the heuristic.

## Feature clustering (`features` block)

The `features` block drives the viewer's coloured-border clusters and
the ring layout. It's separate from groups: features are vertical slices
(business domains), groups are horizontal layers (structural).

```json
"features": {
  "explicit": [
    {
      "name": "checkout",
      "patterns": [
        "^lib/usecases/(?:place_order|cart_\\w+)\\.dart$",
        "^lib/repositories/order_repo\\.dart$",
        "^lib/widgets/cart_screen\\.dart$"
      ]
    }
  ],
  "pattern": [
    "^(?:features|domain)\\/([^/]+)\\/",
    "^([^/]+)\\/"
  ],
  "stripPrefixes": ["server/", "src/"]
}
```

Three matchers, evaluated in order; first hit wins:

1. **`featureRoots`** (per-subtree, set on each `SubtreeConfig`) —
   highest priority. Path-based; carries a layer for border colour.
2. **`features.explicit`** — hand-curated list for **Shape C**
   features (scattered, no naming convention). Each entry has a
   `name` and a `patterns` array of regex strings. A node belongs to
   the feature if **any** pattern matches.
3. **`features.pattern`** — fallback regex(es). Each must have
   exactly one capture group — the feature name.

`stripPrefixes` are removed from each fileId before testing the regex
matchers, so the regexes can be written against subtree-relative paths.

Use `explicit` only when you've confirmed that neither feature-first
nor elemental featureRoots can express the feature — i.e. the files
share neither a parent folder nor a filename token. Patterns in
`explicit` do **not** capture a group; the feature name comes from the
`name` field. Anchor patterns with `^` and `$` where possible to
avoid over-matching.

## Config schema (TypeScript)

```ts
interface OrcaConfig {
  version?: 1;
  subtrees: SubtreeConfig[];
  features?: {
    pattern?: string | string[];
    stripPrefixes?: string[];
    explicit?: Array<{ name: string; patterns: string[] }>;
  };
  globalExcludeDirs?: string[];
}

interface SubtreeConfig {
  name: string;
  language: "go" | "typescript" | "dart" | "python";
  subpath: string;
  extensions?: string[];
  excludeDirs?: string[];
  excludePatterns?: string[];
  generatedPatterns?: string[];
  pathAliases?: Array<{ prefix: string; target: string }>;
  moduleId?: string;
  includeTests?: boolean;
  testPaths?: string[];
  groups?: Array<{ name: string; prefix?: string; pattern?: string; color?: string }>;
  featureRoots?: Array<{
    path: string;
    style: "feature-first" | "elemental";
    filenamePattern?: string;   // required when style === "elemental"
    layer?: string;             // display name; defaults to basename(path)
  }>;
}
```

## When you're done

1. Save the refined `orca.config.json`.
2. Tell the user to run: `orca --base main --head WORKDIR`
3. The user should open `./orca-out/index.html` in a browser and confirm
   that nodes/edges look right. If anything is off (missing files,
   external deps appearing as internal nodes), iterate on the config.
4. In the viewer, click the **🧱 groups** chip in the header to see what
   you carved out. Each group can be collapsed/expanded individually.
   If a group has count 0, remove it from the config.

## Files in this directory

- `orca.config.json` — the live config Orca reads.
- `.orca/agent-instructions.md` — this file. Safe to delete after setup.
