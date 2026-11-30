# CI only. Verify archives every time, including cache hits. No network on target.
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$root=Split-Path -Parent $PSScriptRoot;$lock=Get-Content -Raw (Join-Path $PSScriptRoot 'runtime-lock.json')|ConvertFrom-Json
$cache=Join-Path $root '.ci-cache';$runtime=Join-Path $root '.ci-output\runtime';New-Item -ItemType Directory -Force $cache,$runtime|Out-Null
function Fetch([string]$url,[string]$name,[string]$hash){
 $p=Join-Path $cache $name
 if(!(Test-Path $p) -or (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash -ine $hash){
  $tmp=$p+'.download-'+[guid]::NewGuid().ToString('N');Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing
  if((Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash -ine $hash){throw "Hash incorrecto: $tmp"}
  Move-Item -LiteralPath $tmp -Destination $p -Force
 }
 Write-Host "SHA256 comprobado: $name $hash";return $p
}
$ev=$lock.electron;$ename="electron-v$ev-win32-x64.zip";$eu="https://github.com/electron/electron/releases/download/v$ev"
# The GitHub release checksum asset may be served as application/octet-stream.
# Download to disk and decode explicitly rather than splitting a possible byte array.
$evidence=Join-Path $root 'ci-evidence';New-Item -ItemType Directory -Force $evidence|Out-Null
$sumPath=Join-Path $evidence "electron-v$ev-SHASUMS256.txt"
Write-Host "Downloading official Electron checksum manifest: $eu/SHASUMS256.txt"
Invoke-WebRequest -Uri "$eu/SHASUMS256.txt" -OutFile $sumPath -UseBasicParsing
$pattern='^([a-fA-F0-9]{64})\s+\*?'+[regex]::Escape($ename)+'
$e=Fetch "$eu/$ename" $ename $eh;Expand-Archive -LiteralPath $e -DestinationPath (Join-Path $runtime 'electron') -Force
foreach($item in $lock.ffmpeg){$v=$item.version;$name="ffmpeg-$v-full_build.zip";$url="https://github.com/GyanD/codexffmpeg/releases/download/$v/$name";$p=Fetch $url $name $item.sha256;$tmp=Join-Path $root ".ci-output\extract-$v";Expand-Archive -LiteralPath $p -DestinationPath $tmp -Force;$folder=Join-Path $tmp "ffmpeg-$v-full_build";if(!(Test-Path (Join-Path $folder 'bin\ffmpeg.exe')) -or !(Test-Path (Join-Path $folder 'bin\ffprobe.exe'))){throw 'Distribucion multimedia incompleta.'};Move-Item -LiteralPath $folder -Destination (Join-Path $runtime "ffmpeg-$v")}
$lock|Add-Member -NotePropertyName electronArchiveSha256 -NotePropertyValue $eh
$lock|ConvertTo-Json -Depth 6|Set-Content -Encoding utf8 (Join-Path $root '.ci-output\runtime-verified.json')

$hashes=@(Get-Content -LiteralPath $sumPath -Encoding UTF8 | ForEach-Object { $m=[regex]::Match($_.Trim(),$pattern);if($m.Success){$m.Groups[1].Value} })
if($hashes.Count -ne 1){throw "Expected one official checksum for $ename; found $($hashes.Count). Manifest preserved at $sumPath"}
$eh=$hashes[0];Write-Host "Official Electron SHA256 for $ename : $eh"
$e=Fetch "$eu/$ename" $ename $eh;Expand-Archive -LiteralPath $e -DestinationPath (Join-Path $runtime 'electron') -Force
foreach($item in $lock.ffmpeg){$v=$item.version;$name="ffmpeg-$v-full_build.zip";$url="https://github.com/GyanD/codexffmpeg/releases/download/$v/$name";$p=Fetch $url $name $item.sha256;$tmp=Join-Path $root ".ci-output\extract-$v";Expand-Archive -LiteralPath $p -DestinationPath $tmp -Force;$folder=Join-Path $tmp "ffmpeg-$v-full_build";if(!(Test-Path (Join-Path $folder 'bin\ffmpeg.exe')) -or !(Test-Path (Join-Path $folder 'bin\ffprobe.exe'))){throw 'Distribucion multimedia incompleta.'};Move-Item -LiteralPath $folder -Destination (Join-Path $runtime "ffmpeg-$v")}
$lock|Add-Member -NotePropertyName electronArchiveSha256 -NotePropertyValue $eh
$lock|ConvertTo-Json -Depth 6|Set-Content -Encoding utf8 (Join-Path $root '.ci-output\runtime-verified.json')
