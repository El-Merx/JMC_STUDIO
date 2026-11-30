param([string]$Destination='',[switch]$Silent)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Snapshot.ps1')
Initialize-AtlasDeploymentShell
Add-Type -AssemblyName System.Windows.Forms
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas'
if(!(Test-Path -LiteralPath $base -PathType Container)){throw "No existe el perfil de usuario en: $base"}
$names=@('electron.exe','node.exe','jmc-native-core.exe','jmc-signal-engine.exe','jmc-vst3-host.exe','ffmpeg.exe','ffprobe.exe','python.exe','fluidsynth.exe')
$running=@(Get-CimInstance Win32_Process -ErrorAction Stop|Where-Object {
 $_.ProcessId -ne $PID -and $_.Name -in $names -and (
  ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($base+'\',[StringComparison]::OrdinalIgnoreCase)) -or
  ($_.CommandLine -and ($_.CommandLine.IndexOf('JMCStudioAtlas',[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf('JMC Studio ATLAS',[StringComparison]::OrdinalIgnoreCase) -ge 0))
 )
})
if($running.Count -gt 0){throw 'Cierra JMC Studio ATLAS antes de generar el respaldo verificable.'}
if(!$Destination){
 if($Silent){
  $Destination=Join-Path $env:USERPROFILE ('Documents\JMC-ATLAS-Backup-'+(Get-Date -Format 'yyyyMMdd-HHmmss'))
 }else{
  $dlg=New-Object System.Windows.Forms.FolderBrowserDialog
  $dlg.Description='Selecciona la carpeta donde se guardara el respaldo verificable SHA-256 de tus proyectos y perfil ATLAS'
  $dlg.ShowNewFolderButton=$true
  if($dlg.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK){exit 0}
  $Destination=Join-Path $dlg.SelectedPath ('JMC-ATLAS-Backup-'+(Get-Date -Format 'yyyyMMdd-HHmmss'))
  $dlg.Dispose()
 }
}
$destFull=[IO.Path]::GetFullPath($Destination).TrimEnd('\')
$baseFull=[IO.Path]::GetFullPath($base).TrimEnd('\')
if($destFull -ieq $baseFull -or $destFull.StartsWith($baseFull+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Elige una carpeta de respaldo fuera de %LOCALAPPDATA%\JMCStudioAtlas.'}
$required=(Get-AtlasFolderSize $base)+(64MB)
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destFull)|Out-Null
Assert-AtlasFreeDiskSpace (Split-Path -Parent $destFull) $required 'Respaldo verificable de proyectos'
New-Item -ItemType Directory -Force -Path $destFull|Out-Null
$dataOut=Join-Path $destFull 'JMCStudioAtlas'
$manifestOut=Join-Path $destFull 'JMCStudioAtlas.sha256'
Copy-AtlasSnapshot $baseFull $dataOut $manifestOut
Assert-AtlasSnapshot $dataOut $manifestOut
@{createdAt=(Get-Date -Format o);source=$baseFull;destination=$dataOut;manifest=$manifestOut;fileCount=@(Get-Content -LiteralPath $manifestOut).Count}|ConvertTo-Json -Depth 4|Set-Content -LiteralPath (Join-Path $destFull 'backup-info.json') -Encoding UTF8
Write-Host "Respaldo verificable completado en: $destFull"
if(!$Silent){[void][System.Windows.Forms.MessageBox]::Show("Respaldo verificable SHA-256 completado:`n$destFull",'JMC Studio ATLAS')}
