$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas'
$version='45.5.0'
$dest=Join-Path $base "electron-$version"
$exe=Join-Path $dest 'electron.exe'
if (!(Test-Path -LiteralPath $exe)) {
 if($env:PROCESSOR_ARCHITECTURE -ne 'AMD64'){throw 'Se requiere Windows x64 para este lanzador.'}
 New-Item -ItemType Directory -Force -Path $base | Out-Null
 $stage=Join-Path $base ('runtime-stage-'+[guid]::NewGuid().ToString('N'))
 New-Item -ItemType Directory -Path $stage | Out-Null
 try {
  $asset="electron-v$version-win32-x64.zip"; $url="https://github.com/electron/electron/releases/download/v$version"
  $sum=Join-Path $stage 'SHASUMS256.txt';$zip=Join-Path $stage $asset
  Invoke-WebRequest -UseBasicParsing -Uri "$url/SHASUMS256.txt" -OutFile $sum
  $line=@(Get-Content -LiteralPath $sum | Where-Object {$_ -match ('^[a-fA-F0-9]{64}\s+\*?'+[regex]::Escape($asset)+'$')})
  if($line.Count -ne 1){throw 'No se encontro el hash oficial de Electron.'}
  Invoke-WebRequest -UseBasicParsing -Uri "$url/$asset" -OutFile $zip
  if((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne ($line[0] -split '\s+')[0]){throw 'SHA256 incorrecto.'}
  $unpack=Join-Path $stage 'unpack';Expand-Archive -LiteralPath $zip -DestinationPath $unpack
  if(!(Test-Path (Join-Path $unpack 'electron.exe'))){throw 'Runtime incompleto.'}
  if(Test-Path $dest){throw 'Runtime incompleto existente. Renombralo antes de reintentar.'}
  Move-Item -LiteralPath $unpack -Destination $dest
 } finally {Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue}
}
Write-Output $exe
