#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PluginSrc = Join-Path $RepoDir "plugin"
$PluginsDir = Join-Path $HOME ".gemini\config\plugins"
$TargetLink = Join-Path $PluginsDir "agy-codemode"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "Node.js (>=22.0.0) is required."
  exit 1
}

$NodeMajor = [int](node -p "process.versions.node.split('.')[0]")
if ($NodeMajor -lt 22) {
  $NodeVer = (node -v)
  Write-Error "Node.js >= 22.0.0 is required (found $NodeVer)."
  exit 1
}

New-Item -ItemType Directory -Force -Path $PluginsDir | Out-Null
if (Test-Path $TargetLink) {
  $item = Get-Item $TargetLink -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    $item.Delete()
  } else {
    Remove-Item -Recurse -Force $TargetLink
  }
}

# Directory junction works without Admin or Developer Mode on Windows
New-Item -ItemType Junction -Path $TargetLink -Target $PluginSrc | Out-Null
Write-Host "Linked $TargetLink -> $PluginSrc"

Write-Host ""
node (Join-Path $PluginSrc "bin\agy-codemode.mjs") doctor

Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Run: node `"$PluginSrc\bin\agy-codemode.mjs`" discover"
Write-Host "  2. Run: node `"$PluginSrc\bin\agy-codemode.mjs`" sync"
Write-Host "  3. Reload Antigravity (or start a new conversation) to activate agy-codemode."
