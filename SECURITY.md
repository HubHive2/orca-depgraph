# Security model

Orca reads source files from a repository to build dependency graphs.
This document describes what the tool reads, what it emits, and how to keep
credentials out of both.

## What gets read

| Mode               | Source                                | How                                |
| ------------------ | ------------------------------------- | ---------------------------------- |
| `--base <ref>`     | Git tree at that commit               | `git ls-tree -r` + `git cat-file --batch` |
| `--head <ref>`     | Git tree at that commit               | Same as above                       |
| `--head WORKDIR`   | Working tree on disk                  | Filesystem walk + `git hash-object --stdin-paths` for SHAs |

Only files matching a configured subtree's `subpath` are visited. Within a
subtree, only files whose extension matches the adapter (e.g. `.go`, `.ts`,
`.dart`, `.py`) are *parsed*. Other files (including binaries) are listed
to compute SHAs for diff detection, then dropped.

## What gets emitted

The output bundle (`data.json`, embedded in `index.html`) contains:

- **Metadata**: base/head ref names, commit SHAs, generation timestamp.
- **Per-node**: file path, status (added/removed/modified/unchanged), change line count.
- **Per-edge**: from-path, to-path, status.
- **Per modified file**: a full unified diff of the source change, capped at
  200 KB per file. **The diff text includes the actual added and removed
  source lines.**

> ⚠️ **Treat `index.html` and `data.json` as source-equivalent**. They contain
> verbatim excerpts of every modified file. Do not paste them into public
> issues, share them with people who lack source access, or commit them.

## Credential protections (defense in depth)

Even though the adapter extension filter excludes most credential files, the
tool applies an explicit deny-list **before** any file's bytes are read:

### Directories never entered

`.aws`, `.gcloud`, `.azure`, `.ssh`, `.gnupg`, `.kube` — plus the usual
exclusions: `node_modules`, `.git`, `.next`, `build`, `dist`, `vendor`, etc.

### Files never read

By basename, case-insensitive:

- `.env`, `.env.*` — allows `.env.example`, `.env.sample`, `.env.template`
- `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.asc`, `*.pgp`, `*.gpg`
- `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`
- `credentials`, `credentials.*` (e.g. `credentials.json`)
- `secrets`, `secrets.*`
- `service-account*.json`
- `.npmrc`, `.yarnrc`, `.pypirc`, `.netrc`, `.pgpass`
- `kubeconfig`, `*.kubeconfig`
- `.htpasswd`, `htpasswd`

The deny-list is enforced in [packages/core/src/git.ts](packages/core/src/git.ts)
via `isCredentialPath`. It applies to **both** the WORKDIR walker and the
git-tree reader — committed-by-mistake credentials are also filtered.

If you need to extend the deny-list for your repo, fork the file or open an
issue. Patterns are intentionally hard-coded (not config) so user error in
the config can't *weaken* defaults.

## Output directory hygiene

The default `--out` value is `./orca-out`. The bundled `.gitignore`
excludes:

- `orca-out/`, `test-out/`, `*-out/`
- `*.vsix`
- `node_modules/`, `dist/`
- All credential patterns from the deny-list (in case any are produced)

When dropping this tool into a new repo, copy these ignore rules to that
repo's `.gitignore` (or run `--out` outside the working tree).

## What this tool does NOT do

- It does **not** send any data over the network. All processing is local.
- It does **not** execute the code it analyzes. Imports are extracted with
  regex; no source is `require`d, imported, or run.
- It does **not** modify the working tree or git state. `git ls-tree`,
  `git cat-file`, and `git hash-object` are read-only.
- The VS Code extension's webview has `enableScripts: true` but does not
  load remote resources. The bundled viewer (vis-network + the analysis
  page) is fully self-contained.

## User obligations

1. **Review the deny-list** when adopting this tool. Patterns are broad but
   not exhaustive — if your repo has unconventionally-named secret files,
   add them as `excludePatterns` or `excludeDirs` in `orca.config.json`.
2. **Never commit `orca-out/`** or any other output directory.
3. **Treat `.vsix` builds as opaque artifacts**; only the extension's
   bundled code and viewer template ship in them — no analysis output.
4. **Review `data.json` before sharing** if you're publishing a graph as a
   PR artifact. The diff text it contains is your source code.

## Reporting issues

If you find a path through which credentials could leak from an Orca
output, report it privately rather than opening a public issue.
