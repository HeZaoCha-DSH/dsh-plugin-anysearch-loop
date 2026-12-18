<#
.SYNOPSIS
  Apply the staged native addon to the installed DeepSeek Harness desktop plugin.

.DESCRIPTION
  The desktop application loads native/win32-x64/anysearch_core.node and Windows
  keeps the DLL locked until the process exits, so the addon cannot be replaced
  while Harness is running. This script closes Harness, swaps the staged binary
  (anysearch_core.node.pending -> anysearch_core.node), verifies the result and
  relaunches the application.

.PARAMETER WaitSeconds
  Delay before the first action, so an in-flight agent turn can finish writing.

.PARAMETER NoRestart
  Swap the binary but do not relaunch Harness.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/apply-desktop-update.ps1
#>
[CmdletBinding()]
param(
  [int]$WaitSeconds = 0,
  [switch]$NoRestart
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$nativeDir = Join-Path $repoRoot "native\win32-x64"
$pending = Join-Path $nativeDir "anysearch_core.node.pending"
$target = Join-Path $nativeDir "anysearch_core.node"
$logDir = Join-Path $repoRoot "test-output"
$log = Join-Path $logDir "desktop-update.log"
$exe = Join-Path -Path $env:USERPROFILE -ChildPath 'Softwares\DeepSeek-Harness\DeepSeek Harness.exe'
$processName = "DeepSeek Harness"

New-Item -ItemType Directory -Force -Path $logDir | Out-Null
function Write-Log([string]$Message) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Add-Content -LiteralPath $log -Value $line -Encoding utf8
  Write-Host $line
}

Write-Log "apply-desktop-update: start (wait=${WaitSeconds}s, noRestart=$($NoRestart.IsPresent))"
if ($WaitSeconds -gt 0) { Start-Sleep -Seconds $WaitSeconds }

if (-not (Test-Path -LiteralPath $pending)) {
  Write-Log "no staged addon at $pending; nothing to do"
  exit 0
}

$pendingSize = (Get-Item -LiteralPath $pending).Length
Write-Log "staged addon: $pendingSize bytes"

# 1. Stop the desktop application (main process and children).
$running = @(Get-Process -Name $processName -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
  Write-Log ("stopping {0} Harness process(es): {1}" -f $running.Count, (($running | ForEach-Object { $_.Id }) -join ", "))
  $running | Stop-Process -Force -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    if (@(Get-Process -Name $processName -ErrorAction SilentlyContinue).Count -eq 0) { break }
  }
  $left = @(Get-Process -Name $processName -ErrorAction SilentlyContinue)
  if ($left.Count -gt 0) {
    Write-Log ("WARNING: {0} process(es) still running; retrying copy anyway" -f $left.Count)
  } else {
    Write-Log "application stopped"
  }
} else {
  Write-Log "application was not running"
}

# 2. Swap the addon, retrying while Windows releases the DLL mapping.
$copied = $false
for ($attempt = 1; $attempt -le 30; $attempt++) {
  try {
    Copy-Item -LiteralPath $pending -Destination $target -Force -ErrorAction Stop
    $copied = $true
    break
  } catch {
    Write-Log ("copy attempt {0} failed: {1}" -f $attempt, $_.Exception.Message)
    Start-Sleep -Milliseconds 500
  }
}
if (-not $copied) {
  Write-Log "FAILED: could not replace $target; staged file kept for a manual retry"
  exit 1
}

$targetSize = (Get-Item -LiteralPath $target).Length
if ($targetSize -ne $pendingSize) {
  Write-Log "FAILED: size mismatch after copy ($targetSize vs $pendingSize)"
  exit 1
}
Remove-Item -LiteralPath $pending -Force -ErrorAction SilentlyContinue
Write-Log "addon replaced: $target ($targetSize bytes)"

if ($NoRestart) {
  Write-Log "noRestart set; leaving Harness stopped"
  exit 0
}

# 3. Relaunch the desktop application.
if (-not (Test-Path -LiteralPath $exe)) {
  Write-Log "FAILED: executable not found at $exe"
  exit 1
}
Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) | Out-Null
Write-Log "relaunched $exe"

# 4. Confirm the process stays up.
Start-Sleep -Seconds 20
$after = @(Get-Process -Name $processName -ErrorAction SilentlyContinue)
if ($after.Count -eq 0) {
  Write-Log "FAILED: Harness did not stay running after relaunch"
  exit 1
}
Write-Log ("OK: Harness running again ({0} process(es))" -f $after.Count)
Write-Log "apply-desktop-update: done"
