$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot 'FitzHarnessLauncher.cs'
$output = Join-Path $PSScriptRoot 'FitzHarnessLauncher.exe'
Add-Type -Path $source -OutputAssembly $output -OutputType WindowsApplication -ErrorAction Stop
Write-Output $output
