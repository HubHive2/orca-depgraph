# PR comment transport uses three GitHub primitives, not one

Orca's review feature lets users comment on **line**, **file-node**,
**package-node**, and **group-node** targets. GitHub only natively anchors
comments to `path + line + commit-sha` (PR review comments) — it has no
concept of a package or a group. We chose to use three different GitHub
primitives instead of forcing all comments through one:

- **Line comments** → PR review comments, anchored to `path + line + commit-sha`.
  No marker in the body.
- **File-node comments** → PR review comments using GitHub's `subject_type:
  "file"` (file-level review comments — no line required), with an invisible
  `<!-- orca:{json} -->` marker in the body declaring `kind: "node-file"`.
  We can't anchor file-node comments to line 1, because GitHub rejects review
  comments whose `line` isn't inside an actual diff hunk for that file.
- **Package- and group-node comments** → PR issue comments with the same
  marker style, carrying `kind: "node-package" | "node-group"` plus the
  subtree + id.

## Why not uniform issue comments for everything?

The cleanest implementation would post *every* node-level and line comment as
a PR issue comment with a marker. One transport, one parser. We rejected
this because:

- Line comments would lose GitHub-native rendering in the "Files changed"
  tab, where most reviewers actually read code.
- File-node comments would no longer appear next to the file on github.com,
  breaking parity for any review done outside Orca (PR notifications, mobile,
  etc.).
- GitHub's own "outdated" semantics for force-pushed lines would be lost —
  we'd have to reimplement them.

## Why this is hard to reverse

Once comments exist on real PRs in this format, changing the encoding
orphans history. A migration would have to walk every existing PR comment,
re-parse the marker, repost in the new shape, and reconcile threads. Easier
to get it right now.

## Marker format

`<!-- orca:{"v":1, ...} -->` HTML comment in the body. Invisible in GitHub's
rendered Markdown. The `v:1` field reserves space for future schema changes
without ambiguity.
