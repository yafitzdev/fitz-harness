$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path

try {
  $node = (Get-Command node.exe -ErrorAction Stop).Source
  Set-Location -LiteralPath $repoRoot
  & $node (Join-Path $repoRoot 'scripts\dev.mjs') --desktop
  if ($LASTEXITCODE -ne 0) { throw "Fitz Desktop stopped with exit code $LASTEXITCODE." }
} catch {
  Write-Host ''
  Write-Host "Fitz Desktop could not start: $_" -ForegroundColor Red
  Read-Host 'Press Enter to close this window'
  exit 1
}
