# Orca — context glossary

The shared language used across Orca's code, configs, and design discussions.
Implementation details belong in code or ADRs, not here.

## Graph model

- **Node** — a vertex in the dependency graph. Two kinds: a **file node** (one
  per source file) or a **package node** (one per directory).
- **Group** — a configured structural grouping inside one subtree (e.g.
  `shared/`, `services/`, `app/`). When collapsed, the whole group renders as
  a single **group mega-node**.
- **Subtree** — a top-level slice of the repo with its own language adapter
  (e.g. `server`, `mobile`, `website`).

## Review (this feature)

- **PR mode** — the Orca panel state where a GitHub pull request is selected.
  Commenting is enabled. The PR's base/head refs drive the graph diff.
- **Branch mode** — the Orca panel state where the user picks a source and a
  diff branch directly, no PR. View-only; commenting is disabled.
- **Reviewer** — the user opening Orca on a PR they're reviewing. The
  *writer* of comments.
- **Author** — the user whose PR is open. The *reader* of comments.
- **Comment** — a piece of review feedback attached to one of:
  - a **line** of the diff (must be a line that appears in a diff hunk),
  - a **file node**,
  - a **package node**, or
  - a **group node**.
- **Line comment** — a comment whose target is a line in the diff. Anchored
  via `path + line + commit-sha`. Transported as a native GitHub PR review
  comment.
- **Node-level comment** — a comment whose target is a whole node, not a
  line. Transported per node kind; identified by a marker.
- **Anchor** — the round-trip identifier that lets a comment re-attach to its
  target when the panel reloads. For line comments: `path + line + commit-sha`
  (GitHub-native). For node-level comments: a structured payload in the
  comment body.
- **Marker** — the invisible structured payload Orca embeds in a comment
  body to declare "this is Orca-originated" and carry the anchor for
  node-level comments. Line comments don't need a marker — their anchor lives
  in GitHub's comment metadata.
- **Outdated comment** — a line comment whose anchor commit has been
  superseded (typically by a force-push). The line position no longer exists
  in the current head. Still rendered, flagged stale.
- **Sticky-note bubble** — the floating, tethered visual representation of
  a node's comments on the graph itself (not the side panel).
- **Thread** — the chain of replies under a single top-level line comment.
  Threads can be resolved or unresolved (GitHub-native concept).
