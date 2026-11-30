$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas';$config=Join-Path $base 'ffmpeg-config.json'
function Pair([string]$exe){if(!$exe -or !(Test-Path -LiteralPath $exe -PathType Leaf)){return $null};$probe=Join-Path (Split-Path -Parent $exe) 'ffprobe.exe';if(!(Test-Path -LiteralPath $probe -PathType Leaf)){return $null};try{$ffv=& $exe -version 2>$null;if($LASTEXITCODE -ne 0){return $null};$fpv=& $probe -version 2>$null;if($LASTEXITCODE -ne 0){return $null};return @{ffmpeg=$exe;ffprobe=$probe;version=($ffv|Select-Object -First 1)}}catch{return $null}}
function FindPair {
 if(Test-Path -LiteralPath $config){try{$saved=Get-Content -LiteralPath $config -Raw|ConvertFrom-Json;$p=Pair $saved.ffmpeg;if($p){return $p}}catch{}}
 $cmd=Get-Command ffmpeg.exe -ErrorAction SilentlyContinue;if($cmd){$p=Pair $cmd.Source;if($p){return $p}}
 $links=Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\ffmpeg.exe';$p=Pair $links;if($p){return $p}
 foreach($dir in @((Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'),(Join-Path $env:ProgramFiles 'WinGet\Packages'))){if(Test-Path -LiteralPath $dir){foreach($folder in @(Get-ChildItem -LiteralPath $dir -Directory -Filter 'Gyan.FFmpeg*' -ErrorAction SilentlyContinue)){foreach($file in @(Get-ChildItem -LiteralPath $folder.FullName -Recurse -File -Filter ffmpeg.exe -ErrorAction SilentlyContinue)){$p=Pair $file.FullName;if($p){return $p}}}}}
 return $null
}
try{
 $p=FindPair
 if(!$p){$winget=Get-Command winget.exe -ErrorAction SilentlyContinue
  if($winget -and [System.Windows.Forms.MessageBox]::Show('FFmpeg y FFprobe no estan disponibles. Instalar FFmpeg 8.1.2 de Gyan mediante WinGet? Es una descarga externa y el gestor valida el paquete.','ATLAS Native Render',[System.Windows.Forms.MessageBoxButtons]::YesNo) -eq [System.Windows.Forms.DialogResult]::Yes){
   & $winget.Source install --id Gyan.FFmpeg --exact --source winget --version 8.1.2 --accept-package-agreements --accept-source-agreements --disable-interactivity
   if($LASTEXITCODE -ne 0){Write-Warning ('WinGet termino con codigo '+$LASTEXITCODE)}
   $p=FindPair
  }
  if(!$p){$dialog=New-Object System.Windows.Forms.OpenFileDialog;$dialog.Filter='FFmpeg (ffmpeg.exe)|ffmpeg.exe';$dialog.Title='Selecciona ffmpeg.exe (ffprobe.exe debe estar en la misma carpeta)';if($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){$p=Pair $dialog.FileName}}
 }
 if(!$p){throw 'FFmpeg/FFprobe no preparados. No se aplicara la actualizacion. Puedes ejecutar este asistente otra vez.'}
 New-Item -ItemType Directory -Path $base -Force|Out-Null;$temp=Join-Path $base ('ffmpeg-config-'+[guid]::NewGuid().ToString('N')+'.json');$p|ConvertTo-Json|Set-Content -LiteralPath $temp -Encoding UTF8;Move-Item -LiteralPath $temp -Destination $config -Force
 Write-Host ('FFmpeg listo: '+$p.version);Write-Host ('Configuracion: '+$config);exit 0
}catch{Write-Host ('ERROR: '+$_.Exception.Message) -ForegroundColor Red;exit 1}
