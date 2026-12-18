<#
.SYNOPSIS
  Restart the DeepSeek Harness desktop application.
.DESCRIPTION
  Reloads the composed profile from disk. Use this after changing a plugin
  bundle patch, plugin code or profile configuration. Unlike
  apply-desktop-update.ps1 this does not replace the native addon, so it is safe
  when only TypeScript or configuration changed.
.PARAMETER WaitSeconds
  Delay before the restart, so an in-flight agent turn can finish writing.
#>
[CmdletBinding()]
param([int]$WaitSeconds = 0)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $repoRoot "test-output"
$log = Join-Path $logDir "desktop-restart.log"
$exe = Join-Path -Path $env:USERPROFILE -ChildPath 'Softwares\DeepSeek-Harness\DeepSeek Harness.exe'
$processName = "DeepSeek Harness"

New-Item -ItemType Directory -Force -Path $logDir | Out-Null
function Write-Log([string]$Message) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Add-Content -LiteralPath $log -Value $line -Encoding utf8
  Write-Host $line
}

Write-Log "restart-desktop: start (wait=${WaitSeconds}s)"
if ($WaitSeconds -gt 0) { Start-Sleep -Seconds $WaitSeconds }

$running = @(Get-Process -Name $processName -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
  Write-Log ("stopping {0} process(es)" -f $running.Count)
  $running | Stop-Process -Force -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    if (@(Get-Process -Name $processName -ErrorAction SilentlyContinue).Count -eq 0) { break }
  }
}

if (-not (Test-Path -LiteralPath $exe)) {
  Write-Log "FAILED: executable not found at $exe"
  exit 1
}
Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) | Out-Null
Write-Log "relaunched"

Start-Sleep -Seconds 20
$after = @(Get-Process -Name $processName -ErrorAction SilentlyContinue)
if ($after.Count -eq 0) { Write-Log "FAILED: did not stay running"; exit 1 }
Write-Log ("OK: running again ({0} process(es))" -f $after.Count)
