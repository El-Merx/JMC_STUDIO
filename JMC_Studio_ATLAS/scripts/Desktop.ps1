$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$exe=& (Join-Path $PSScriptRoot 'EnsureElectron.ps1')
& $exe (Join-Path $root 'desktop')
exit $LASTEXITCODE
