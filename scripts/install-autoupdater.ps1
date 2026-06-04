# One-time per-machine bootstrap for Orca auto-updates.
# Copies update-orca.ps1 to %LOCALAPPDATA%\Orca\ and registers a Scheduled
# Task that runs it at logon + once daily.
#
# Run on each computer (PowerShell, no elevation needed for current-user task):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-autoupdater.ps1
#
# Prerequisites on each machine:
#   - VS Code with `code` on PATH
#   - GitHub CLI (`gh`) installed and authed: `gh auth login`
#
# To remove the task later:
#   Unregister-ScheduledTask -TaskName OrcaAutoUpdate -Confirm:$false
#
# Logs: %LOCALAPPDATA%\Orca\update.log

$ErrorActionPreference = 'Stop'

$installDir = Join-Path $env:LOCALAPPDATA 'Orca'
if (-not (Test-Path $installDir)) {
  New-Item -ItemType Directory -Force -Path $installDir | Out-Null
}

$src = Join-Path $PSScriptRoot 'update-orca.ps1'
if (-not (Test-Path $src)) { throw "update-orca.ps1 not found next to this script: $src" }

$dst = Join-Path $installDir 'update-orca.ps1'
Copy-Item $src $dst -Force
Write-Host "Installed updater script: $dst"

# --- Sanity checks ---------------------------------------------------------
if (-not (Get-Command code -ErrorAction SilentlyContinue)) {
  Write-Warning "VS Code 'code' CLI is not on PATH. The updater will no-op until you fix this."
}
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
  Write-Warning "GitHub CLI 'gh' is not installed. Install from https://cli.github.com and run 'gh auth login'."
} else {
  & gh auth status 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Warning "gh is installed but not authenticated. Run: gh auth login"
  }
}

# --- Register Scheduled Task ----------------------------------------------
$taskName = 'OrcaAutoUpdate'
$argString = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$dst`""
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argString
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$dailyTrigger = New-ScheduledTaskTrigger -Daily -At 9am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($logonTrigger, $dailyTrigger) -Settings $settings -Principal $principal -Force | Out-Null

Write-Host ""
Write-Host "Scheduled task '$taskName' registered. Triggers: at logon + daily 9:00 AM."
Write-Host "Run now:        schtasks /run /tn $taskName"
Write-Host "View log:       Get-Content '$installDir\update.log' -Tail 20"
Write-Host "Run ad-hoc:     powershell -NoProfile -ExecutionPolicy Bypass -File '$dst'"
Write-Host "Uninstall:      Unregister-ScheduledTask -TaskName $taskName -Confirm:`$false"
