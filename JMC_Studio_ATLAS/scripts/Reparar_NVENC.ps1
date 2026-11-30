$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas'
$target=Join-Path $base 'tools\nvenc-compat-8.0.1'
$config=Join-Path $base 'nvenc-compat.json'
$url='https://github.com/GyanD/codexffmpeg/releases/download/8.0.1/ffmpeg-8.0.1-full_build.zip'
$sha='467CDE100A47ED4B03A897988AEB4A296890C1E2B2D2864204657D002BC5FB90'
$temp=Join-Path ([IO.Path]::GetTempPath()) ('JMC-NVENC-'+[guid]::NewGuid().ToString('N'))
function Test-Nvenc([string]$exe){
 if(!(Test-Path -LiteralPath $exe -PathType Leaf)){return $false}
 $errFile=Join-Path $temp 'nvenc-test.log'
 $argsList=@('-hide_banner','-nostdin','-loglevel','error','-f','lavfi','-i','color=c=black:s=320x240:r=30,format=rgba','-filter_threads','2','-frames:v','3','-an','-c:v','h264_nvenc','-preset','p4','-rc','vbr','-b:v','1500000','-maxrate','3000000','-bufsize','3000000','-g','60','-pix_fmt','yuv420p','-f','null','-')
 $proc=Start-Process -FilePath $exe -ArgumentList $argsList -NoNewWindow -PassThru -RedirectStandardError $errFile
 if(!$proc.WaitForExit(20000)){$proc.Kill();Write-Warning 'Prueba NVENC agoto el tiempo.';return $false}
 $proc.WaitForExit();if($proc.ExitCode -ne 0){if(Test-Path $errFile){Get-Content -LiteralPath $errFile|Write-Host};return $false};return $true
}
try{
 New-Item -ItemType Directory -Path $temp -Force|Out-Null
 New-Item -ItemType Directory -Path $base -Force|Out-Null
 $exe=Join-Path $target 'ffmpeg.exe'
 if(!(Test-Nvenc $exe)){
  $answer=[System.Windows.Forms.MessageBox]::Show('Descargar FFmpeg 8.0.1 de Gyan (224 MB), comprobar SHA-256 y probar NVENC? Se conservara FFmpeg principal y no se modificaran controladores.','JMC Studio - Compatibilidad NVENC','YesNo','Question')
  if($answer -ne [System.Windows.Forms.DialogResult]::Yes){Write-Host 'Cancelado. QSV y CPU permanecen disponibles.';exit 0}
  [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
  $archive=Join-Path $temp 'ffmpeg.zip';Write-Host 'Descargando paquete de compatibilidad...'
  Invoke-WebRequest -Uri $url -OutFile $archive -UseBasicParsing
  if((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $sha){throw 'SHA-256 no coincide. Paquete rechazado.'}
  Expand-Archive -LiteralPath $archive -DestinationPath (Join-Path $temp 'unpacked')
  $candidate=@(Get-ChildItem -LiteralPath (Join-Path $temp 'unpacked') -Recurse -File -Filter ffmpeg.exe)
  if($candidate.Count -ne 1){throw 'No se encontro un ejecutable unico.'}
  if(!(Test-Nvenc $candidate[0].FullName)){throw 'NVENC sigue sin funcionar con esta compilacion. No se modifico la configuracion.'}
  New-Item -ItemType Directory -Path $target -Force|Out-Null
  Copy-Item -LiteralPath $candidate[0].FullName -Destination $exe -Force
  # Preserve distribution notices and licenses from the verified archive.
  Get-ChildItem -LiteralPath (Join-Path $temp 'unpacked') -Recurse -File | Where-Object {$_.Name -match '^(LICENSE|COPYING|README)'} | ForEach-Object {Copy-Item -LiteralPath $_.FullName -Destination $target -Force}
  if(!(Test-Nvenc $exe)){throw 'El ejecutable instalado no paso la prueba.'}
 }
 $pending=Join-Path $base ('nvenc-compat-'+[guid]::NewGuid().ToString('N')+'.json')
 @{ffmpeg=$exe;release='Gyan 8.0.1';sha256Archive=$sha;verifiedAt=(Get-Date -Format o)}|ConvertTo-Json|Set-Content -LiteralPath $pending -Encoding UTF8
 Move-Item -LiteralPath $pending -Destination $config -Force
 Write-Host 'NVENC probado correctamente. Reinicia JMC Studio y prueba Auto o NVIDIA NVENC.' -ForegroundColor Green
 exit 0
}catch{Write-Warning $_.Exception.Message;Write-Host 'QSV y CPU se conservan; no se ha cambiado FFmpeg principal.';exit 1}
finally{if(Test-Path -LiteralPath $temp){Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue}}
