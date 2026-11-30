$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas';$logs=Join-Path $base 'logs';New-Item -ItemType Directory -Force -Path $logs|Out-Null
$dest=Join-Path $logs ('diagnostico-native-'+(Get-Date -Format 'yyyyMMdd-HHmmss')+'.json')
$exe=Join-Path $root 'native\bin\jmc-native-core.exe'
try{$raw=& $exe diagnose;if($LASTEXITCODE -ne 0){throw 'El nucleo nativo no respondio.'};$native=($raw -join "`n")|ConvertFrom-Json}catch{$native=@{error=$_.Exception.Message}}
$ff=$null;try{$cfg=Get-Content -LiteralPath (Join-Path $base 'ffmpeg-config.json') -Raw|ConvertFrom-Json;$ver=& $cfg.ffmpeg -version 2>$null;if($LASTEXITCODE -eq 0){$ff=@{version=$ver[0]}}}catch{}
$os=Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
@{release='Beta 3.0 Native Engine';time=(Get-Date -Format o);windows=@{caption=$os.Caption;version=$os.Version;architecture=$os.OSArchitecture};native=$native;ffmpeg=$ff;note='Inventario; no valida streaming, latencia ni aceleracion. Ejecuta System Center para pruebas de codificacion.'}|ConvertTo-Json -Depth 8|Set-Content -LiteralPath $dest -Encoding UTF8
Write-Host ('Informe: '+$dest);Start-Process notepad.exe -ArgumentList ('"'+$dest+'"')
