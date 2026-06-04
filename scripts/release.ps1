# Release Orca: bump version, build, tag, push, create GitHub Release with .vsix.
#
# Usage (from repo root):
#   pnpm release                  # patch bump (0.1.0 -> 0.1.1)
#   pnpm release minor            # 0.1.0 -> 0.2.0
#   pnpm release major            # 0.1.0 -> 1.0.0
#   pnpm release 0.5.0            # explicit version
#
# Or directly:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release.ps1 [bump|version]
#
# Preconditions:
#   - On branch `main`, clean working tree
#   - gh CLI authed against the release repo (set $repo below)
#   - pnpm 9.12.3 available via npx

param([string]$BumpOrVersion = 'patch')
$ErrorActionPreference = 'Stop'

$repo = 'OWNER/REPO'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $repoRoot

# --- Preconditions ---------------------------------------------------------
$branch = "$(git rev-parse --abbrev-ref HEAD)".Trim()
if ($branch -ne 'main') { throw "Not on main (on '$branch'). Aborting." }
$dirty = "$(git status --porcelain)".Trim()
if ($dirty) { throw "Working tree dirty. Commit or stash first." }

git fetch origin --quiet
$local = "$(git rev-parse '@')".Trim()
$remote = "$(git rev-parse '@{u}')".Trim()
if ($local -ne $remote) { throw "Local main diverges from origin/main. Pull/push first." }

# --- Compute new version ---------------------------------------------------
$extPkg = Get-Content packages/extension/package.json -Raw | ConvertFrom-Json
$current = $extPkg.version

function Bump-Version([string]$v, [string]$how) {
  $p = $v.Split('.') | ForEach-Object { [int]$_ }
  switch ($how) {
    'patch' { $p[2]++ }
    'minor' { $p[1]++; $p[2] = 0 }
    'major' { $p[0]++; $p[1] = 0; $p[2] = 0 }
    default { throw "Unknown bump '$how' (expected patch | minor | major | x.y.z)" }
  }
  return ($p -join '.')
}

if ($BumpOrVersion -match '^\d+\.\d+\.\d+$') {
  $new = $BumpOrVersion
} else {
  $new = Bump-Version $current $BumpOrVersion
}

$tag = "v$new"
Write-Host "Bumping $current -> $new (tag $tag)"

# Refuse to overwrite existing tag
$existing = git tag --list $tag
if ($existing) { throw "Tag $tag already exists." }

# --- Bump versions in all three package.json files -------------------------
$files = @(
  'package.json',
  'packages/core/package.json',
  'packages/extension/package.json'
)
$re = [regex]'(?m)(^\s*"version"\s*:\s*")[^"]+(")'
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
foreach ($f in $files) {
  $abs = Join-Path $repoRoot $f
  $c = [System.IO.File]::ReadAllText($abs)
  $r = $re.Replace($c, ('${1}' + $new + '${2}'), 1)
  if ($r -eq $c) { throw "Failed to bump version in $f" }
  [System.IO.File]::WriteAllText($abs, $r, $utf8NoBom)
  Write-Host "  bumped $f"
}

# Keep lockfile consistent (workspace versions can drift the lockfile)
Write-Host "Refreshing pnpm lockfile..."
npx pnpm@9.12.3 install --lockfile-only --silent
if ($LASTEXITCODE -ne 0) { throw "pnpm install --lockfile-only failed" }

# --- Build + package -------------------------------------------------------
Write-Host "Building packages..."
npx pnpm@9.12.3 -r '--filter=!orca-monorepo' build
if ($LASTEXITCODE -ne 0) { throw "Build failed" }

Write-Host "Packaging .vsix..."
npx pnpm@9.12.3 package:vsix
if ($LASTEXITCODE -ne 0) { throw "package:vsix failed" }

$vsix = Join-Path $repoRoot "packages/extension/orca-vscode-$new.vsix"
if (-not (Test-Path $vsix)) { throw "Expected $vsix not found after package step." }

# --- Commit, tag, push -----------------------------------------------------
git add package.json packages/core/package.json packages/extension/package.json pnpm-lock.yaml
git commit -m "Release $tag"
if ($LASTEXITCODE -ne 0) { throw "git commit failed (pre-commit hook?)" }

git tag $tag
git push origin main
if ($LASTEXITCODE -ne 0) { throw "git push main failed" }
git push origin $tag
if ($LASTEXITCODE -ne 0) { throw "git push tag failed" }

# --- Create GitHub Release with .vsix attached -----------------------------
Write-Host "Creating GitHub Release $tag..."
gh release create $tag $vsix --repo $repo --title $tag --generate-notes
if ($LASTEXITCODE -ne 0) { throw "gh release create failed" }

Write-Host ""
Write-Host "Released $tag. Other machines will pick it up on next auto-update tick."
Write-Host "View: https://github.com/$repo/releases/tag/$tag"
