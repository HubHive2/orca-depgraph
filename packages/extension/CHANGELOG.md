# Changelog

All notable changes to the Orca VS Code extension are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0]

Initial public release.

### Added

- **Dependency-graph diff viewer.** Builds your repository's import graph at two
  git refs and diffs them, rendering an interactive graph inside VS Code.
  Supports Go, TypeScript / JavaScript, Dart / Flutter, and Python. Includes
  config auto-detection, build/show commands, and a live mode that rebuilds on
  save.
- **Pull-request review overlay.** Point Orca at a GitHub pull request to
  overlay the graph diff on the PR's base/head refs and attach review comments
  to lines, files, packages, and groups directly from the graph. A branch-pair
  mode provides the same diff view in read-only form.
