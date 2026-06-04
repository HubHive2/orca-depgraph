# Per-machine auto-updater for the Orca VS Code extension.
# Reads the latest GitHub Release on the release repo (set $Repo below) and
# installs the .vsix if it's newer than what's installed.
#
# Run manually:
#   powershell -NoProfile -ExecutionPolicy Bypass -File update-orca.ps1
#
# Designed to be invoked by a Scheduled Task (see install-autoupdater.ps1).
# Exits 0 on success or "nothing to do" — exits 1 only on actionable failure.

$ErrorActionPreference = 'Stop'

$ExtensionId = 'placeholder.orca-vscode'
$Repo = 'OWNER/REPO'
$LogPath = Join-Path $env:LOCALAPPDATA 'Orca\update.log'

function Write-Log([string]$msg) {
  $line = "$(Get-Date -Format o)  $msg"
  $dir = Split-Path $LogPath -Parent
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  Add-Content -Path $LogPath -Value $line
  Write-Host $line
}

try {
  $code = (Get-Command code -ErrorAction SilentlyContinue).Source
  if (-not $code) { Write-Log "code CLI not on PATH; nothing to update."; exit 0 }
  $gh = (Get-Command gh -ErrorAction SilentlyContinue).Source
  if (-not $gh) { Write-Log "gh CLI not on PATH; cannot check for updates."; exit 0 }

  # Confirm gh is authed (silent check — exit 0 if not, so we don't spam Task Scheduler with failures).
  & gh auth status 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Log "gh not authenticated; run 'gh auth login' on this machine."
    exit 0
  }

  $line = & code --list-extensions --show-versions | Where-Object { $_ -like "$ExtensionId@*" } | Select-Object -First 1
  $installed = if ($line) { ($line -split '@')[1] } else { '<none>' }

  $relJson = & gh release view --repo $Repo --json tagName,assets 2>&1
  if ($LASTEXITCODE -ne 0) {
    Write-Log "gh release view failed: $relJson"
    exit 0
  }
  $rel = $relJson | ConvertFrom-Json
  $latestTag = $rel.tagName
  $latestVersion = $latestTag -replace '^v', ''

  if ($installed -eq $latestVersion) {
    Write-Log "Up to date ($installed)."
    exit 0
  }

  Write-Log "Update available: $installed -> $latestVersion. Downloading..."

  $tmpDir = Join-Path $env:TEMP "orca-update-$latestVersion"
  if (Test-Path $tmpDir) { Remove-Item -Recurse -Force $tmpDir }
  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null

  & gh release download $latestTag --repo $Repo --pattern '*.vsix' --dir $tmpDir
  if ($LASTEXITCODE -ne 0) {
    Write-Log "gh release download failed."
    exit 1
  }

  $vsix = Get-ChildItem -Path $tmpDir -Filter '*.vsix' | Select-Object -First 1
  if (-not $vsix) {
    Write-Log "No .vsix asset found in release $latestTag."
    exit 1
  }

  & code --install-extension $vsix.FullName --force
  if ($LASTEXITCODE -ne 0) {
    Write-Log "code --install-extension failed."
    exit 1
  }

  Write-Log "Installed $($vsix.Name). Reload VS Code window to activate."
  exit 0
}
catch {
  Write-Log "ERROR: $_"
  exit 1
}
