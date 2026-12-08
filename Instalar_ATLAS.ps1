# Windows PowerShell 5.1, deployment only. Pure 7-bit ASCII for PS 5.1 encoding safety.
param(
 [switch]$Silent,
 [ValidateSet('Essential','Complete','Custom')][string]$Mode='Complete',
 [string]$Components='CompatNVENC,ReferenceVST3,SmartTools',
 [string]$TargetDir='',
 [switch]$PreVerified,
 [string]$ReadyFile=''
)
. (Join-Path $PSScriptRoot 'Snapshot.ps1')
$ErrorActionPreference='Stop'
Initialize-AtlasDeploymentShell
$ProgressPreference='SilentlyContinue'
try { [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false) } catch {}
$version='4.1.7'
$installerVersion='4.1.7'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$source=Join-Path $PSScriptRoot 'JMC_Studio_ATLAS'
$reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas'
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas'
$setupLogs=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas-SetupLogs'
$phase='init'; $stage=$null; $installed=$false; $upgrade=$false; $oldMoved=$false; $backup=$null; $oldReg=$null; $oldFF=$null; $oldPointer=$null; $pointerChanged=$false; $committed=$false; $registered=$false; $links=@(); $linkBackup=@{}; $lock=$null; $locked=$false; $transcript=$false; $detailLog=$null
$script:uiForm=$null; $script:lblOp=$null; $script:lblPct=$null; $script:pbProgress=$null; $script:txtLog=$null; $script:isInstalling=$false; $script:installSucceeded=$false; $script:lastErrorMsg=''

function Signal-Ready {
 if(![string]::IsNullOrWhiteSpace($ReadyFile)){
  try { [IO.File]::WriteAllText($ReadyFile,'ready',[System.Text.Encoding]::ASCII) } catch {}
 }
}
function Pump-Ui {
 if($null -ne $script:uiForm -and !$script:uiForm.IsDisposed){
  try { [System.Windows.Forms.Application]::DoEvents() } catch {}
 }
}
function Write-SetupLog([string]$text) {
 if([string]::IsNullOrEmpty($text)){return}
 if($detailLog){try{Add-Content -LiteralPath $detailLog -Value $text -Encoding UTF8}catch{}}
 if($Silent){try{Write-Host $text}catch{}}
 if($null -ne $script:txtLog -and !$script:txtLog.IsDisposed){
  try {
   $script:txtLog.AppendText($text + [Environment]::NewLine)
   $script:txtLog.SelectionStart=$script:txtLog.TextLength
   $script:txtLog.ScrollToCaret()
  } catch {}
 }
 Pump-Ui
}
function Set-ProgressState([string]$opText,[int]$pct=-1) {
 if($null -ne $script:lblOp -and !$script:lblOp.IsDisposed){
  try { $script:lblOp.Text=$opText } catch {}
 }
 if($null -ne $script:pbProgress -and !$script:pbProgress.IsDisposed){
  try {
   if($pct -lt 0){
    if($script:pbProgress.Style -ne [System.Windows.Forms.ProgressBarStyle]::Marquee){
     $script:pbProgress.Style=[System.Windows.Forms.ProgressBarStyle]::Marquee
     $script:pbProgress.MarqueeAnimationSpeed=30
    }
    if($null -ne $script:lblPct -and !$script:lblPct.IsDisposed){$script:lblPct.Text='En curso...'}
   } else {
    $clamped=[Math]::Max(0,[Math]::Min(100,$pct))
    if($script:pbProgress.Style -ne [System.Windows.Forms.ProgressBarStyle]::Continuous){
     $script:pbProgress.Style=[System.Windows.Forms.ProgressBarStyle]::Continuous
    }
    $script:pbProgress.Value=$clamped
    if($null -ne $script:lblPct -and !$script:lblPct.IsDisposed){$script:lblPct.Text=("$clamped%")}
   }
  } catch {}
 }
 Pump-Ui
}
function Notify([string]$message,[string]$title='JMC Studio ATLAS') {
 if($Silent){try{Write-Host $message}catch{}}else{[void][System.Windows.Forms.MessageBox]::Show($message,$title)}
}
function Run-Logged([string]$exe,[string[]]$arguments,[string]$opLabel='') {
 if($opLabel){Set-ProgressState $opLabel -1}
 $label=$exe+' '+($arguments -join ' ')
 Write-SetupLog ('Ejecutando: '+[IO.Path]::GetFileName($exe)+' '+($arguments -join ' '))
 $id=[guid]::NewGuid().ToString('N');$stdout=$detailLog+'.'+$id+'.stdout';$stderr=$detailLog+'.'+$id+'.stderr'
 $psi=New-Object System.Diagnostics.ProcessStartInfo
 $psi.FileName=$exe
 $psi.Arguments=(($arguments | ForEach-Object { if($_ -match '\s|"'){ '"'+($_ -replace '"','\"')+'"' } else { $_ } }) -join ' ')
 $psi.UseShellExecute=$false
 $psi.CreateNoWindow=$true
 $psi.RedirectStandardOutput=$true
 $psi.RedirectStandardError=$true
 $proc=New-Object System.Diagnostics.Process
 $proc.StartInfo=$psi
 [void]$proc.Start()
 $outTask=$proc.StandardOutput.ReadToEndAsync()
 $errTask=$proc.StandardError.ReadToEndAsync()
 while(!$proc.WaitForExit(40)){
  Pump-Ui
 }
 $proc.WaitForExit()
 $code=$proc.ExitCode
 $outText='';$errText=''
 try { $outText=$outTask.GetAwaiter().GetResult() } catch {}
 try { $errText=$errTask.GetAwaiter().GetResult() } catch {}
 try { [IO.File]::WriteAllText($stdout,$outText,[Text.UTF8Encoding]::new($false)) } catch {}
 try { [IO.File]::WriteAllText($stderr,$errText,[Text.UTF8Encoding]::new($false)) } catch {}
 try { $proc.Dispose() } catch {}
 try { Add-Content -LiteralPath $detailLog -Value "EXIT: $code; stdout=$stdout; stderr=$stderr" -Encoding UTF8 } catch {}
 if($Silent){
  if($outText){ try { $outText.TrimEnd() | Out-Host } catch {} }
  if($errText){ try { $errText.TrimEnd() | Out-Host } catch {} }
 }
 if($code -ne 0){throw ('Comando fallo con codigo '+$code+': '+$label)}
}
function Verify-Source([string]$folder=$source,[int]$pctStart=-1,[int]$pctEnd=-1) {
 $inventory=Join-Path $PSScriptRoot 'SHA256_FUENTE.txt'
 if(!(Test-Path -LiteralPath $inventory)){throw 'Falta el manifiesto de integridad SHA256_FUENTE.txt.'}
 $lines=@(Get-Content -LiteralPath $inventory)
 $total=[Math]::Max(1,$lines.Count)
 $seen=@{}
 $idx=0
 $lastTick=[Environment]::TickCount
 foreach($line in $lines){
  if($line -notmatch '^([a-fA-F0-9]{64})  (.+)$'){throw 'Manifiesto invalido.'}
  $expected=$Matches[1];$rel=$Matches[2];if($rel -match '(^|/)[.][.]?(/|$)' -or $rel -match '[:\\]' -or $rel.StartsWith('/')){throw 'Ruta invalida en manifiesto.'}
  $file=Join-Path $folder ($rel.Replace('/','\'))
  if($seen.ContainsKey($rel) -or !(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-AtlasSha256 $file) -ine $expected){throw ('Archivo ausente o alterado: '+$rel)}
  $seen[$rel]=$true
  $idx++
  if($pctStart -ge 0 -and $pctEnd -ge $pctStart){
   $now=[Environment]::TickCount
   if(($now - $lastTick) -ge 80 -or $idx -eq $total){
    $pct=$pctStart + [int][Math]::Floor((($pctEnd - $pctStart) * $idx) / $total)
    Set-ProgressState ("Verificando integridad SHA-256 ($idx / $total archivos)...") $pct
    $lastTick=$now
   }
  }
 }
 $actual=@(Get-ChildItem -LiteralPath $folder -Recurse -File -Force)
 foreach($file in $actual){$rel=$file.FullName.Substring($folder.TrimEnd('\').Length+1).Replace('\','/');if(!$seen.ContainsKey($rel)){throw ('Archivo no incluido: '+$rel)}}
 Write-SetupLog ('Integridad fuente OK: '+$seen.Count+' archivos verificados.')
}
function Verify-Scripts {
 $scriptsInv=Join-Path $PSScriptRoot 'SHA256_SCRIPTS.txt'
 if(!(Test-Path -LiteralPath $scriptsInv)){return}
 foreach($line in Get-Content -LiteralPath $scriptsInv){
  if($line -notmatch '^([a-fA-F0-9]{64})  (.+)$'){throw 'Manifiesto de scripts invalido.'}
  $expected=$Matches[1];$rel=$Matches[2]
  if($rel -match '(^|/)[.][.]?(/|$)' -or $rel -match '[:\\]' -or $rel.StartsWith('/')){throw 'Ruta de script invalida.'}
  $file=Join-Path $PSScriptRoot ($rel.Replace('/','\'))
  if(!(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-AtlasSha256 $file) -ine $expected){throw ('Script alterado: '+$rel)}
 }
 Write-SetupLog 'Integridad scripts raiz OK.'
}
function Assert-Closed([string]$folder){
 $names=@('electron.exe','node.exe','jmc-native-core.exe','jmc-signal-engine.exe','jmc-audio-engine.exe','jmc-vst3-host.exe','ffmpeg.exe','ffprobe.exe','python.exe','fluidsynth.exe')
 $running=@(Get-CimInstance Win32_Process -ErrorAction Stop|Where-Object {
  $_.ProcessId -ne $PID -and $_.Name -in $names -and (
   ($_.ExecutablePath -and ($_.ExecutablePath.StartsWith($folder+'\',[StringComparison]::OrdinalIgnoreCase) -or $_.ExecutablePath.StartsWith($base+'\',[StringComparison]::OrdinalIgnoreCase))) -or
   ($_.CommandLine -and ($_.CommandLine.IndexOf($folder+'\',[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf($base+'\',[StringComparison]::OrdinalIgnoreCase) -ge 0))
  )
 })
 if($running.Count){throw 'Cierra JMC Studio y termina las tareas musicales antes de actualizar.'}
}
function Copy-TreeWithProgress([string]$from,[string]$to,[int]$pctStart=5,[int]$pctEnd=55){
 $fromFull=[IO.Path]::GetFullPath($from).TrimEnd('\')
 $files=@(Get-ChildItem -LiteralPath $fromFull -Recurse -File -Force)
 $total=[Math]::Max(1,$files.Count)
 $done=0
 $lastTick=[Environment]::TickCount
 Set-ProgressState ("Copiando archivos (0 / $total)...") $pctStart
 foreach($f in $files){
  if($f.Attributes -band [IO.FileAttributes]::ReparsePoint){continue}
  $rel=$f.FullName.Substring($fromFull.Length+1)
  $dst=Join-Path $to $rel
  $dstDir=[IO.Path]::GetDirectoryName($dst)
  if(![IO.Directory]::Exists($dstDir)){[void][IO.Directory]::CreateDirectory($dstDir)}
  [IO.File]::Copy($f.FullName,$dst,$true)
  $done++
  $now=[Environment]::TickCount
  if(($now - $lastTick) -ge 80 -or $done -eq $total){
   $pct=$pctStart + [int][Math]::Floor((($pctEnd - $pctStart) * $done) / $total)
   Set-ProgressState ("Copiando archivos ($done / $total)...") $pct
   $lastTick=$now
  }
 }
 Write-SetupLog ("Copia completada: $done archivos copiados a staging.")
}
function New-AtlasLink([string]$folder) {
 $file=Join-Path $folder 'JMC Studio ATLAS.lnk'
 $shell=New-Object -ComObject WScript.Shell
 if(Test-Path -LiteralPath $file){$old=$shell.CreateShortcut($file);if($old.Description -notlike 'JMC Studio ATLAS*'){throw ('Existe un acceso directo ajeno: '+$file)};$script:linkBackup[$file]=[IO.File]::ReadAllBytes($file)}
 $link=$shell.CreateShortcut($file);$link.TargetPath=$script:electron;$link.Arguments='"'+(Join-Path $script:target 'desktop')+'"';$link.WorkingDirectory=$script:target;$link.IconLocation=(Join-Path $script:target 'desktop\JMC-ATLAS-Beta-2.0.ico')+',0';$link.Description='JMC Studio ATLAS 4.1.7 - Estacion audiovisual profesional';$link.WindowStyle=1;$link.Save();$script:links+=@($file)
 $check=$shell.CreateShortcut($file);if($check.TargetPath -ne $script:electron -or $check.Arguments -ne $link.Arguments -or $check.IconLocation -ne $link.IconLocation){throw ('No se pudo verificar '+$file)}
}
function Get-EnvironmentSummary {
 $osVer=[Environment]::OSVersion.Version
 $vcInstalled=Test-Path 'HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64'
 $asioCount=0;if(Test-Path 'HKLM:\SOFTWARE\ASIO'){$asioCount=@(Get-ChildItem 'HKLM:\SOFTWARE\ASIO' -ErrorAction SilentlyContinue).Count}
 $pyFound=$false;foreach($cand in @((Join-Path $env:LOCALAPPDATA 'Programs\Python\Python311\python.exe'),(Join-Path $env:WINDIR 'py.exe'))){if(Test-Path -LiteralPath $cand){$pyFound=$true;break}}
 return @{
  windowsVersion=$osVer.ToString()
  windowsBuild=$osVer.Build
  vcRedistX64=$vcInstalled
  asioDrivers=$asioCount
  pythonLauncherOr311=$pyFound
 }
}
function Invoke-Rollback {
 if(!$committed -and $registered -and !$upgrade){Remove-Item $reg -Force -ErrorAction SilentlyContinue}
 if(!$committed -and $registered -and $upgrade){foreach($key in @('DisplayName','DisplayVersion','Publisher','InstallLocation','DisplayIcon','UninstallString','NoModify','NoRepair')){if($null -ne $oldReg.$key){Set-ItemProperty -LiteralPath $reg -Name $key -Value $oldReg.$key -ErrorAction SilentlyContinue}else{Remove-ItemProperty -LiteralPath $reg -Name $key -ErrorAction SilentlyContinue}}}
 if(!$committed){foreach($link in $links){if($linkBackup.ContainsKey($link)){[IO.File]::WriteAllBytes($link,$linkBackup[$link])}else{Remove-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue}}}
 if(!$committed){
  if($null -ne $oldFF){[IO.File]::WriteAllBytes((Join-Path $base 'ffmpeg-config.json'),$oldFF)}
  if($installed -and (Test-Path -LiteralPath (Join-Path $script:target '.atlas-installed.json'))){
   if($oldMoved){Move-Item -LiteralPath $script:target -Destination (Join-Path $backup 'failed-new') -ErrorAction SilentlyContinue}else{Remove-Item -LiteralPath $script:target -Recurse -Force -ErrorAction SilentlyContinue}
  }
  if($oldMoved -and !(Test-Path -LiteralPath $script:target)){Move-Item -LiteralPath (Join-Path $backup 'program') -Destination $script:target -ErrorAction SilentlyContinue}
  if($pointerChanged -and (!$oldMoved -or (Test-Path -LiteralPath $script:target)) -and !(Test-Path -LiteralPath (Join-Path $backup 'program'))){if($null -ne $oldPointer){[IO.File]::WriteAllBytes($script:pointer,$oldPointer)}else{Remove-Item -LiteralPath $script:pointer -Force -ErrorAction SilentlyContinue}}
 }
}

function Execute-InstallPipeline([string]$rawPath,[bool]$makeDesk,[bool]$makeMenu,[string]$selectedMode,[hashtable]$selectedModules) {
 $script:isInstalling=$true
 try {
  $script:phase='resolve_target'
  Set-ProgressState 'Validando ubicacion y espacio en disco...' 2
  $resolved=Resolve-AtlasTargetPath $rawPath
  $script:target=$resolved.Target
  $parent=$resolved.Parent
  $activeComponents=@($selectedModules.Keys|Sort-Object)
  Write-SetupLog ('Modalidad: '+$selectedMode+' | Componentes opcionales: '+$(if($activeComponents.Count){$activeComponents -join ','}else{'ninguno'}))
  Write-SetupLog ('Destino normalizado: '+$script:target+' (padre: '+$parent+')')
  Add-Content -LiteralPath $detailLog -Value ('Target='+$script:target+' Parent='+$parent+' Drive='+$resolved.DriveRoot) -Encoding UTF8

  $script:phase='validate_target'
  $sourceFull=[IO.Path]::GetFullPath($source).TrimEnd('\');$baseFull=[IO.Path]::GetFullPath($base).TrimEnd('\')
  foreach($protected in @($sourceFull,$baseFull,[IO.Path]::GetFullPath($env:windir).TrimEnd('\'),[IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\'))){if($script:target -ieq $protected -or $script:target.StartsWith($protected+'\',[StringComparison]::OrdinalIgnoreCase) -or $protected.StartsWith($script:target+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Elige una carpeta exclusiva del programa, fuera de los archivos descargados, Windows y los datos de usuario.'}}
  if($upgrade -and $script:target -ine $existing){throw 'La ruta registrada cambio.'}
  if(!$upgrade -and (Test-Path -LiteralPath $script:target)){$item=Get-Item -LiteralPath $script:target -Force;if(!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or @(Get-ChildItem -LiteralPath $script:target -Force).Count -gt 0){throw 'La carpeta elegida debe estar vacia y no ser un enlace.'}}
  $script:phase='ensure_parent'
  if(!(Test-Path -LiteralPath $parent -PathType Container)){New-Item -ItemType Directory -Force -Path $parent|Out-Null}

  $script:phase='disk_preflight'
  $profileBackupBytes=if($upgrade){(Get-AtlasFolderSize $base)+(Get-AtlasFolderSize $script:target)}else{[int64]0}
  $requiredTargetBytes=$totalPayloadBytes + $profileBackupBytes + (128MB)
  Assert-AtlasFreeDiskSpace $parent $requiredTargetBytes 'Instalacion y respaldo de ATLAS'
  if($upgrade -and ([IO.Path]::GetPathRoot($parent) -ine [IO.Path]::GetPathRoot($baseFull))){
   Assert-AtlasFreeDiskSpace $baseFull ((Get-AtlasFolderSize $base)+(64MB)) 'Datos de usuario ATLAS'
  }

  $script:phase='stage_copy'
  if($upgrade -and (Test-Path -LiteralPath (Join-Path $base 'ffmpeg-config.json'))){$script:oldFF=[IO.File]::ReadAllBytes((Join-Path $base 'ffmpeg-config.json'))}else{$script:oldFF=$null}
  $build=Get-Content -LiteralPath (Join-Path $source 'build-info.json') -Raw|ConvertFrom-Json
  if($build.version -ne $version -or !$build.precompiled -or $build.platform -ne 'windows-x64' -or $build.commit -notmatch '^[a-f0-9]{40}$'){throw 'Payload precompilado o commit invalido.'}
  Write-SetupLog ('Commit verificado: '+$build.commit)
  $script:stage=Join-Path $parent ('.atlas-install-'+[guid]::NewGuid().ToString('N'));New-Item -ItemType Directory -Path $script:stage|Out-Null
  Write-SetupLog 'Copiando distribucion precompilada...'
  Copy-TreeWithProgress $source $script:stage 5 55
  Verify-Source $script:stage 55 82

  $script:phase='prune_modules'
  Set-ProgressState 'Configurando modulos seleccionados...' 84
  if(!$selectedModules['CompatNVENC']){
   $compatDir=Join-Path $script:stage 'runtime\ffmpeg-8.0.1'
   if(Test-Path -LiteralPath $compatDir){Remove-Item -LiteralPath $compatDir -Recurse -Force}
  }
  if(!$selectedModules['ReferenceVST3']){
   $vstBundleDir=Join-Path $script:stage 'native\vst3\bundles'
   if(Test-Path -LiteralPath $vstBundleDir){Remove-Item -LiteralPath $vstBundleDir -Recurse -Force}
  }
  if(!$selectedModules['SmartTools']){
   foreach($relTool in @('Configurar_Musica_ATLAS.cmd','scripts\MusicConfig.ps1')){
    $pTool=Join-Path $script:stage $relTool
    if(Test-Path -LiteralPath $pTool){Remove-Item -LiteralPath $pTool -Force}
   }
  }
  if(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'Restaurar_Beta_Anterior.cmd')){
   Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Restaurar_Beta_Anterior.cmd') -Destination (Join-Path $script:stage 'Restaurar_Beta_Anterior.cmd') -Force
  }

  $script:phase='validate_engines'
  $requiredCore=@('dist\index.html','runtime\electron\electron.exe','runtime\ffmpeg-8.1.2\bin\ffmpeg.exe','runtime\ffmpeg-8.1.2\bin\ffprobe.exe','native\bin\jmc-native-core.exe','native\bin\jmc-audio-engine.exe')
  foreach($rel in $requiredCore){if(!(Test-Path -LiteralPath (Join-Path $script:stage $rel) -PathType Leaf)){throw ('Falta componente esencial: '+$rel)}}
  Run-Logged (Join-Path $script:stage 'native\bin\jmc-native-core.exe') @('diagnose') 'Validando motor nativo Go (jmc-native-core)...'
  Run-Logged (Join-Path $script:stage 'native\bin\jmc-audio-engine.exe') @('--version') 'Validando motor unificado de audio (jmc-audio-engine)...'
  if(Test-Path -LiteralPath (Join-Path $script:stage 'native\bin\jmc-signal-engine.exe')){
   Run-Logged (Join-Path $script:stage 'native\bin\jmc-signal-engine.exe') @('enumerate') 'Validando motor de audio SIGNAL Core...'
  }
  if(Test-Path -LiteralPath (Join-Path $script:stage 'native\bin\jmc-vst3-host.exe')){
   Run-Logged (Join-Path $script:stage 'native\bin\jmc-vst3-host.exe') @('--version') 'Validando host VST3/VSTi nativo...'
  }
  Run-Logged (Join-Path $script:stage 'runtime\ffmpeg-8.1.2\bin\ffmpeg.exe') @('-version') 'Validando FFmpeg 8.1.2...'
  if($selectedModules['CompatNVENC']){
   if(!(Test-Path -LiteralPath (Join-Path $script:stage 'runtime\ffmpeg-8.0.1\bin\ffmpeg.exe') -PathType Leaf)){throw 'Falta runtime\ffmpeg-8.0.1\bin\ffmpeg.exe'}
   Run-Logged (Join-Path $script:stage 'runtime\ffmpeg-8.0.1\bin\ffmpeg.exe') @('-version') 'Validando FFmpeg 8.0.1 (compatibilidad NVENC)...'
  }
  $script:electron=Join-Path $script:target 'runtime\electron\electron.exe'
  @{app='JMCStudioAtlas';version=$version;installerVersion=$installerVersion;commit=$build.commit;release=$version;mode=$selectedMode;components=$activeComponents;path=$script:target;installedAt=(Get-Date -Format o);desktop=$makeDesk;startMenu=$makeMenu}|ConvertTo-Json -Depth 4|Set-Content -LiteralPath (Join-Path $script:stage '.atlas-installed.json') -Encoding UTF8

  $script:phase='backup_and_swap'
  if($upgrade){
   Set-ProgressState 'Creando respaldo SHA-256 de la instalacion anterior y perfil...' -1
   Write-SetupLog 'Creando respaldo recuperable SHA-256...'
   Assert-Closed $script:target
   $script:backup=Join-Path $parent ('.atlas-backup-'+(Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8))
   New-Item -ItemType Directory -Path $script:backup|Out-Null
   $snapshot=Join-Path $script:backup 'data-snapshot';New-Item -ItemType Directory -Path $snapshot|Out-Null
   Assert-Closed $script:target
   Copy-AtlasSnapshot $base $snapshot (Join-Path $script:backup 'data-snapshot.sha256')
   [IO.File]::WriteAllLines((Join-Path $script:backup 'program.sha256'),[string[]]@(Get-AtlasTreeManifest $script:target),[Text.UTF8Encoding]::new($false))
   $oldLinks=Join-Path $script:backup 'shortcuts';New-Item -ItemType Directory $oldLinks|Out-Null
   $ws=New-Object -ComObject WScript.Shell;foreach($where in @('Desktop','Programs')){$f=Join-Path ($ws.SpecialFolders.Item($where)) 'JMC Studio ATLAS.lnk';if(Test-Path -LiteralPath $f){$link=$ws.CreateShortcut($f);if($link.Description -notlike 'JMC Studio ATLAS*'){throw ('Acceso directo ajeno: '+$f)};Copy-Item -LiteralPath $f -Destination (Join-Path $oldLinks ($where+'.lnk'))}}
   $savedReg=@{};foreach($key in @('DisplayName','DisplayVersion','Publisher','InstallLocation','DisplayIcon','UninstallString','NoModify','NoRepair')){if($null -ne $oldReg.$key){$savedReg[$key]=$oldReg.$key}}
   @{target=$script:target;previous=(Join-Path $script:backup 'program');previousVersion=[string]$oldMarker.version;registry=$savedReg;backup=$script:backup}|ConvertTo-Json -Depth 5|Set-Content -LiteralPath (Join-Path $script:backup 'restore.json') -Encoding UTF8
   Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Restaurar_Beta_Anterior.ps1') -Destination (Join-Path $script:backup 'Restaurar_Beta_Anterior.ps1')
   Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Restaurar_Beta_Anterior.cmd') -Destination (Join-Path $script:backup 'Restaurar_Beta_Anterior.cmd')
   Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Snapshot.ps1') -Destination (Join-Path $script:backup 'Snapshot.ps1')
   $script:pointer=Join-Path $base 'ultimo-respaldo.txt'
   if(Test-Path -LiteralPath $script:pointer){$script:oldPointer=[IO.File]::ReadAllBytes($script:pointer)}
   Set-Content -LiteralPath $script:pointer -Value $script:backup -Encoding UTF8;$script:pointerChanged=$true
   Assert-Closed $script:target
   Move-Item -LiteralPath $script:target -Destination (Join-Path $script:backup 'program');$script:oldMoved=$true
   Assert-AtlasSnapshot (Join-Path $script:backup 'program') (Join-Path $script:backup 'program.sha256')
  }elseif(Test-Path -LiteralPath $script:target){if(@(Get-ChildItem -LiteralPath $script:target -Force).Count -ne 0){throw 'La carpeta destino cambio durante la instalacion.'};Remove-Item -LiteralPath $script:target}

  Set-ProgressState 'Activando nueva instalacion...' 92
  Move-Item -LiteralPath $script:stage -Destination $script:target;$script:stage=$null;$script:installed=$true

  $script:phase='register'
  Set-ProgressState 'Registrando instalacion y accesos directos...' 96
  Write-SetupLog 'Registrando aplicacion en Windows y creando accesos directos...'
  New-Item -Path $reg -Force|Out-Null;$script:registered=$true
  $ps=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe';$uninstall=Join-Path $script:target 'scripts\Uninstall.ps1'
  $uninstallCommand='"'+$ps+'" -NoProfile -ExecutionPolicy Bypass -File "'+$uninstall+'"'
  $values=@{DisplayName='JMC Studio ATLAS 4.1.7';DisplayVersion=$installerVersion;Publisher='JMC Studio';InstallLocation=$script:target;DisplayIcon=(Join-Path $script:target 'desktop\JMC-ATLAS-Beta-2.0.ico');UninstallString=$uninstallCommand;NoModify=1;NoRepair=1}
  foreach($key in $values.Keys){if($values[$key] -is [int]){New-ItemProperty $reg -Name $key -Value $values[$key] -PropertyType DWord -Force|Out-Null}else{New-ItemProperty $reg -Name $key -Value $values[$key] -PropertyType String -Force|Out-Null}}
  $shell=New-Object -ComObject WScript.Shell
  if($makeDesk){New-AtlasLink ($shell.SpecialFolders.Item('Desktop'))}
  if($makeMenu){New-AtlasLink ($shell.SpecialFolders.Item('Programs'))}
  try {
   Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class JmcShellRefresh {
 [DllImport("shell32.dll")] public static extern void SHChangeNotify(int eventId, uint flags, IntPtr item1, IntPtr item2);
}
"@
   [JmcShellRefresh]::SHChangeNotify(0x08000000,0,[IntPtr]::Zero,[IntPtr]::Zero)
  } catch { Write-SetupLog 'Aviso: no se pudo notificar a Explorer; el acceso directo esta creado.' }
  if($upgrade){Write-SetupLog ('Respaldo recuperable: '+$script:backup)}
  $script:committed=$true
  Set-ProgressState 'Instalacion completada.' 100
  Write-SetupLog ('Despliegue precompilado completado. ATLAS instalado en '+$script:target)
  $script:installSucceeded=$true
 } catch {
  $msg=$_.Exception.Message
  $lineNo=$_.InvocationInfo.ScriptLineNumber
  $stack=$_.ScriptStackTrace
  $script:lastErrorMsg=$msg
  Write-SetupLog ('ERROR ['+$script:phase+' L'+$lineNo+']: '+$msg)
  if($detailLog){try{Add-Content -LiteralPath $detailLog -Value ("ERROR phase=$($script:phase) line=$lineNo target=$($script:target)`n"+($_|Out-String)+"`nSTACK:`n"+$stack) -Encoding UTF8}catch{}}
  Invoke-Rollback
  $script:installSucceeded=$false
  if($Silent){throw}
 } finally {
  $script:isInstalling=$false
 }
}

try {
 $lock=New-Object System.Threading.Mutex($false,'Local\JMCStudioAtlasSetup');try{$locked=$lock.WaitOne(0)}catch [System.Threading.AbandonedMutexException]{$locked=$true};if(!$locked){throw 'Ya hay otra instalacion/desinstalacion de ATLAS en curso.'}
 New-Item -ItemType Directory -Force -Path (Join-Path $base 'logs')|Out-Null
 New-Item -ItemType Directory -Force $setupLogs|Out-Null
 $runId=(Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N')
 $log=Join-Path $setupLogs ($runId+'-setup.log')
 try { Start-Transcript -Path $log | Out-Null; $transcript=$true } catch { $transcript=$false }
 $detailLog=Join-Path $setupLogs ($runId+'-detail.log')
 Set-Content -LiteralPath $detailLog -Value ('ATLAS '+$version+' (Installer '+$installerVersion+') '+(Get-Date -Format o)) -Encoding UTF8
 if(!(Test-Path -LiteralPath (Join-Path $source 'package.json'))){throw 'Extrae todos los archivos del ZIP antes de instalar.'}
 if(![Environment]::Is64BitOperatingSystem){throw 'Se requiere Windows x64 de 64 bits.'}
 if([Environment]::OSVersion.Version.Major -lt 10){throw 'Se requiere Windows 10 o Windows 11 x64.'}
 $envSummary=Get-EnvironmentSummary
 Write-SetupLog ('Entorno Windows '+$envSummary.windowsVersion+' | ASIO='+$envSummary.asioDrivers+' | VC++x64='+$envSummary.vcRedistX64+' | Python='+$envSummary.pythonLauncherOr311)
 if(Test-Path $reg){
  $upgrade=$true;$oldReg=Get-ItemProperty -LiteralPath $reg
  $existing=[IO.Path]::GetFullPath([string]$oldReg.InstallLocation).TrimEnd('\')
  $oldMarker=Get-Content -LiteralPath (Join-Path $existing '.atlas-installed.json') -Raw|ConvertFrom-Json
  if($oldMarker.app -ne 'JMCStudioAtlas' -or $oldMarker.path -ine $existing -or ((Get-Item -LiteralPath $existing).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Instalacion anterior no reconocida. No se modifico nada.'}
  Assert-Closed $existing
 }

 Verify-Scripts
 if(!$PreVerified){
  Verify-Source
 }
 if((Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw|ConvertFrom-Json).version -ne $version){throw 'Version de fuente inesperada.'}

 $totalPayloadBytes=Get-AtlasFolderSize $source
 $compatBytes=Get-AtlasFolderSize (Join-Path $source 'runtime\ffmpeg-8.0.1')
 $refVstBytes=Get-AtlasFolderSize (Join-Path $source 'native\vst3\bundles')
 $essentialBytes=[Math]::Max([int64]1, $totalPayloadBytes - $compatBytes - $refVstBytes)
 $essentialMb=[Math]::Ceiling($essentialBytes / 1MB)
 $completeMb=[Math]::Ceiling($totalPayloadBytes / 1MB)
 $compatMb=[Math]::Max(1,[Math]::Ceiling($compatBytes / 1MB))
 $refVstMb=[Math]::Max(1,[Math]::Ceiling($refVstBytes / 1MB))

 $selectedSet=@{}
 foreach($c in ($Components -split ',')){$t=$c.Trim();if($t -and $t -ne 'None'){$selectedSet[$t]=$true}}
 if($Mode -eq 'Essential'){$selectedSet=@{}}
 elseif($Mode -eq 'Complete'){$selectedSet=@{CompatNVENC=$true;ReferenceVST3=$true;SmartTools=$true}}

 $defaultTarget=if($upgrade){$existing}elseif(![string]::IsNullOrWhiteSpace($TargetDir)){$TargetDir}else{Join-Path $env:LOCALAPPDATA 'Programs\JMC Studio ATLAS'}

 if($Silent){
  Signal-Ready
  Execute-InstallPipeline $defaultTarget $true $true $Mode $selectedSet
  exit 0
 }

 # Interactive Flagship Glass WinForms Multi-Stage Wizard
 $bgDark=[System.Drawing.Color]::FromArgb(14,18,24)
 $bgHeader=[System.Drawing.Color]::FromArgb(17,24,34)
 $bgPanel=[System.Drawing.Color]::FromArgb(22,28,38)
 $bgLog=[System.Drawing.Color]::FromArgb(11,15,21)
 $fgMain=[System.Drawing.Color]::FromArgb(237,241,247)
 $fgMuted=[System.Drawing.Color]::FromArgb(158,172,189)
 $fgMint=[System.Drawing.Color]::FromArgb(82,217,199)
 $fgError=[System.Drawing.Color]::FromArgb(240,100,100)

 $form=New-Object System.Windows.Forms.Form
 $script:uiForm=$form
 $form.Text="JMC Studio ATLAS $version - Instalador $installerVersion"
 $icoPath=Join-Path $source 'desktop\JMC-ATLAS-Beta-2.0.ico'
 if(Test-Path -LiteralPath $icoPath){try{$form.Icon=[System.Drawing.Icon]::new($icoPath)}catch{}}
 $form.ClientSize=New-Object System.Drawing.Size(710,520)
 $form.StartPosition='CenterScreen'
 $form.FormBorderStyle='FixedDialog'
 $form.MaximizeBox=$false
 $form.MinimizeBox=$true
 $form.BackColor=$bgDark
 $form.ForeColor=$fgMain
 $form.Font=New-Object System.Drawing.Font('Segoe UI',9.5)

 # Header Banner with real JMC Logo
 $header=New-Object System.Windows.Forms.Panel
 $header.BackColor=$bgHeader
 $header.SetBounds(0,0,710,74)
 $form.Controls.Add($header)

 $logoBox=New-Object System.Windows.Forms.PictureBox
 $logoBox.SetBounds(20,13,48,48)
 $logoBox.SizeMode=[System.Windows.Forms.PictureBoxSizeMode]::Zoom
 $logoBox.BackColor=[System.Drawing.Color]::Transparent
 $logoPath=Join-Path $source 'public\jmc-icon.png'
 if(Test-Path -LiteralPath $logoPath){
  try {
   $ms=New-Object System.IO.MemoryStream(,[IO.File]::ReadAllBytes($logoPath))
   $logoBox.Image=[System.Drawing.Image]::FromStream($ms)
  } catch {}
 }
 $header.Controls.Add($logoBox)

 $hdrTitle=New-Object System.Windows.Forms.Label
 $hdrTitle.Text="JMC STUDIO / ATLAS $version"
 $hdrTitle.ForeColor=$fgMint
 $hdrTitle.Font=New-Object System.Drawing.Font('Segoe UI',15.5,[System.Drawing.FontStyle]::Bold)
 $hdrTitle.SetBounds(78,12,610,30)
 $header.Controls.Add($hdrTitle)

 $hdrSub=New-Object System.Windows.Forms.Label
 $hdrSub.Text="Instalador Windows x64 v$installerVersion - Flagship Glass - Distribucion precompilada autonoma"
 $hdrSub.ForeColor=$fgMuted
 $hdrSub.Font=New-Object System.Drawing.Font('Segoe UI',8.75)
 $hdrSub.SetBounds(80,44,610,20)
 $header.Controls.Add($hdrSub)

 $accentLine=New-Object System.Windows.Forms.Panel
 $accentLine.BackColor=$fgMint
 $accentLine.SetBounds(0,72,710,2)
 $header.Controls.Add($accentLine)

 # --- STAGE 1: CONFIGURATION PANEL ---
 $pnlConfig=New-Object System.Windows.Forms.Panel
 $pnlConfig.BackColor=$bgDark
 $pnlConfig.SetBounds(0,74,710,446)
 $form.Controls.Add($pnlConfig)

 $lblDest=New-Object System.Windows.Forms.Label
 $lblDest.Text=$(if($upgrade){'Actualizar instalacion existente ('+[string]$oldMarker.version+' -> '+$version+', respaldo SHA-256 automatico):'}else{'Carpeta de instalacion nueva y vacia:'})
 $lblDest.ForeColor=$fgMain
 $lblDest.SetBounds(24,18,660,22)
 $pnlConfig.Controls.Add($lblDest)

 $pathBox=New-Object System.Windows.Forms.TextBox
 $pathBox.Text=$defaultTarget
 $pathBox.BackColor=$bgPanel
 $pathBox.ForeColor=$fgMain
 $pathBox.BorderStyle='FixedSingle'
 $pathBox.SetBounds(24,44,536,28)
 $pnlConfig.Controls.Add($pathBox)

 $browse=New-Object System.Windows.Forms.Button
 $browse.Text='Examinar...'
 $browse.FlatStyle='Flat'
 $browse.BackColor=$bgPanel
 $browse.ForeColor=$fgMain
 $browse.SetBounds(570,42,116,30)
 $browse.Add_Click({
  $dialog=New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description='Selecciona la carpeta o unidad (ej. D:\). Se creara JMC Studio ATLAS dentro.'
  $dialog.ShowNewFolderButton=$true
  if($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){
   $sel=$dialog.SelectedPath
   if($sel -match '^[A-Za-z]:\\?$'){$pathBox.Text=($sel.Substring(0,1).ToUpperInvariant()+':\JMC Studio ATLAS')}
   elseif((Split-Path -Leaf $sel) -ieq 'JMC Studio ATLAS'){$pathBox.Text=$sel}
   else{$pathBox.Text=Join-Path $sel 'JMC Studio ATLAS'}
  }
  $dialog.Dispose()
 })
 $pnlConfig.Controls.Add($browse)
 if($upgrade){$pathBox.Text=$existing;$pathBox.ReadOnly=$true;$browse.Enabled=$false}

 $modeLabel=New-Object System.Windows.Forms.Label
 $modeLabel.Text='Modalidad de instalacion:'
 $modeLabel.ForeColor=$fgMain
 $modeLabel.SetBounds(24,86,210,22)
 $pnlConfig.Controls.Add($modeLabel)

 $modeCombo=New-Object System.Windows.Forms.ComboBox
 $modeCombo.DropDownStyle=[System.Windows.Forms.ComboBoxStyle]::DropDownList
 $modeCombo.BackColor=$bgPanel
 $modeCombo.ForeColor=$fgMain
 $modeCombo.SetBounds(240,83,446,28)
 [void]$modeCombo.Items.Add("Completa (~$completeMb MiB) - Todos los motores nativos, VST3 y compatibilidad NVENC")
 [void]$modeCombo.Items.Add("Esencial (~$essentialMb MiB) - Nucleo indispensable offline sin extras opcionales")
 [void]$modeCombo.Items.Add("Personalizada - Seleccionar modulos opcionales")
 $modeCombo.SelectedIndex=$(if($Mode -eq 'Essential'){1}elseif($Mode -eq 'Custom'){2}else{0})
 $pnlConfig.Controls.Add($modeCombo)

 $chkCompat=New-Object System.Windows.Forms.CheckBox
 $chkCompat.Text="Motor alternativo FFmpeg 8.0.1 para NVIDIA GTX Pascal NVENC API 13.0 (~$compatMb MiB)"
 $chkCompat.ForeColor=$fgMain;$chkCompat.Checked=[bool]$selectedSet['CompatNVENC'];$chkCompat.SetBounds(36,122,650,24)
 $pnlConfig.Controls.Add($chkCompat)

 $chkVst=New-Object System.Windows.Forms.CheckBox
 $chkVst.Text="Plugins VST3/VSTi de referencia JMC MIT (ChannelFX + PolySynth) (~$refVstMb MiB)"
 $chkVst.ForeColor=$fgMain;$chkVst.Checked=[bool]$selectedSet['ReferenceVST3'];$chkVst.SetBounds(36,150,650,24)
 $pnlConfig.Controls.Add($chkVst)

 $chkSmart=New-Object System.Windows.Forms.CheckBox
 $chkSmart.Text='Herramientas locales Smart Engine / Configuracion IA y Diagnostico'
 $chkSmart.ForeColor=$fgMain;$chkSmart.Checked=[bool]$selectedSet['SmartTools'];$chkSmart.SetBounds(36,178,650,24)
 $pnlConfig.Controls.Add($chkSmart)

 $syncModeUi={
  if($modeCombo.SelectedIndex -eq 0){$chkCompat.Checked=$true;$chkVst.Checked=$true;$chkSmart.Checked=$true;$chkCompat.Enabled=$false;$chkVst.Enabled=$false;$chkSmart.Enabled=$false}
  elseif($modeCombo.SelectedIndex -eq 1){$chkCompat.Checked=$false;$chkVst.Checked=$false;$chkSmart.Checked=$false;$chkCompat.Enabled=$false;$chkVst.Enabled=$false;$chkSmart.Enabled=$false}
  else{$chkCompat.Enabled=$true;$chkVst.Enabled=$true;$chkSmart.Enabled=$true}
 }
 &$syncModeUi
 $modeCombo.Add_SelectedIndexChanged($syncModeUi)

 $desk=New-Object System.Windows.Forms.CheckBox
 $desk.Text='Crear acceso directo en el escritorio';$desk.ForeColor=$fgMain;$desk.Checked=$true;$desk.SetBounds(24,218,650,24)
 $pnlConfig.Controls.Add($desk)

 $menu=New-Object System.Windows.Forms.CheckBox
 $menu.Text='Crear acceso directo en el menu Inicio';$menu.ForeColor=$fgMain;$menu.Checked=$true;$menu.SetBounds(24,246,650,24)
 $pnlConfig.Controls.Add($menu)

 $sysInfo=New-Object System.Windows.Forms.Label
 $sysInfo.Text=('Sistema detectado: Windows '+$envSummary.windowsVersion+' x64 | Libre local: '+[Math]::Floor((Get-AtlasFreeDiskBytes $env:LOCALAPPDATA)/1MB)+' MiB | ASIO: '+$envSummary.asioDrivers)
 $sysInfo.ForeColor=$fgMint
 $sysInfo.SetBounds(24,288,662,22)
 $pnlConfig.Controls.Add($sysInfo)

 $note=New-Object System.Windows.Forms.Label
 $note.Text='Distribucion 100% precompilada y autonoma. No requiere compiladores, Node, Go ni internet. Respalda el perfil y conserva todos tus proyectos existentes.'
 $note.ForeColor=$fgMuted
 $note.SetBounds(24,316,662,42)
 $pnlConfig.Controls.Add($note)

 $btnInstall=New-Object System.Windows.Forms.Button
 $btnInstall.Name='btnInstall'
 $btnInstall.Text=$(if($upgrade){'Actualizar'}else{'Instalar'})
 $btnInstall.FlatStyle='Flat'
 $btnInstall.BackColor=$fgMint
 $btnInstall.ForeColor=$bgDark
 $btnInstall.Font=New-Object System.Drawing.Font('Segoe UI',9.5,[System.Drawing.FontStyle]::Bold)
 $btnInstall.SetBounds(446,386,115,36)
 $pnlConfig.Controls.Add($btnInstall)

 $btnCancel=New-Object System.Windows.Forms.Button
 $btnCancel.Name='btnCancel'
 $btnCancel.Text='Cancelar'
 $btnCancel.FlatStyle='Flat'
 $btnCancel.BackColor=$bgPanel
 $btnCancel.ForeColor=$fgMain
 $btnCancel.SetBounds(571,386,115,36)
 $btnCancel.Add_Click({$form.Close()})
 $pnlConfig.Controls.Add($btnCancel)

 $form.AcceptButton=$btnInstall
 $form.CancelButton=$btnCancel

 # --- STAGE 2: LIVE PROGRESS PANEL ---
 $pnlProgress=New-Object System.Windows.Forms.Panel
 $pnlProgress.BackColor=$bgDark
 $pnlProgress.SetBounds(0,74,710,446)
 $pnlProgress.Visible=$false
 $form.Controls.Add($pnlProgress)

 $lblProgHead=New-Object System.Windows.Forms.Label
 $lblProgHead.Text=$(if($upgrade){"Actualizando a JMC Studio ATLAS $version..."}else{"Instalando JMC Studio ATLAS $version..."})
 $lblProgHead.ForeColor=$fgMain
 $lblProgHead.Font=New-Object System.Drawing.Font('Segoe UI',12,[System.Drawing.FontStyle]::Bold)
 $lblProgHead.SetBounds(24,18,660,28)
 $pnlProgress.Controls.Add($lblProgHead)

 $lblOp=New-Object System.Windows.Forms.Label
 $script:lblOp=$lblOp
 $lblOp.Text='Preparando instalacion...'
 $lblOp.ForeColor=$fgMint
 $lblOp.SetBounds(24,54,540,22)
 $pnlProgress.Controls.Add($lblOp)

 $lblPct=New-Object System.Windows.Forms.Label
 $script:lblPct=$lblPct
 $lblPct.Text='0%'
 $lblPct.TextAlign=[System.Drawing.ContentAlignment]::MiddleRight
 $lblPct.ForeColor=$fgMain
 $lblPct.Font=New-Object System.Drawing.Font('Segoe UI',9.5,[System.Drawing.FontStyle]::Bold)
 $lblPct.SetBounds(570,54,116,22)
 $pnlProgress.Controls.Add($lblPct)

 $pb=New-Object System.Windows.Forms.ProgressBar
 $script:pbProgress=$pb
 $pb.Minimum=0;$pb.Maximum=100;$pb.Value=0
 $pb.Style=[System.Windows.Forms.ProgressBarStyle]::Continuous
 $pb.SetBounds(24,84,662,24)
 $pnlProgress.Controls.Add($pb)

 $lblLogTitle=New-Object System.Windows.Forms.Label
 $lblLogTitle.Text='Registro de operaciones en tiempo real:'
 $lblLogTitle.ForeColor=$fgMuted
 $lblLogTitle.SetBounds(24,122,660,20)
 $pnlProgress.Controls.Add($lblLogTitle)

 $txtLog=New-Object System.Windows.Forms.TextBox
 $script:txtLog=$txtLog
 $txtLog.Multiline=$true
 $txtLog.ReadOnly=$true
 $txtLog.ScrollBars='Vertical'
 $txtLog.BackColor=$bgLog
 $txtLog.ForeColor=[System.Drawing.Color]::FromArgb(199,210,224)
 $txtLog.Font=New-Object System.Drawing.Font('Consolas',8.5)
 $txtLog.BorderStyle='FixedSingle'
 $txtLog.SetBounds(24,146,662,268)
 $pnlProgress.Controls.Add($txtLog)

 # --- STAGE 3: EXPLICIT COMPLETION / ERROR PANEL ---
 $pnlFinish=New-Object System.Windows.Forms.Panel
 $pnlFinish.BackColor=$bgDark
 $pnlFinish.SetBounds(0,74,710,446)
 $pnlFinish.Visible=$false
 $form.Controls.Add($pnlFinish)

 $lblFinTitle=New-Object System.Windows.Forms.Label
 $lblFinTitle.Font=New-Object System.Drawing.Font('Segoe UI',14,[System.Drawing.FontStyle]::Bold)
 $lblFinTitle.SetBounds(24,24,662,32)
 $pnlFinish.Controls.Add($lblFinTitle)

 $lblFinBody=New-Object System.Windows.Forms.Label
 $lblFinBody.ForeColor=$fgMain
 $lblFinBody.SetBounds(24,70,662,190)
 $pnlFinish.Controls.Add($lblFinBody)

 $chkLaunch=New-Object System.Windows.Forms.CheckBox
 $chkLaunch.Name='chkLaunch'
 $chkLaunch.Text='Abrir JMC Studio ATLAS ahora al finalizar'
 $chkLaunch.ForeColor=$fgMint
 $chkLaunch.Checked=$true
 $chkLaunch.SetBounds(24,280,662,26)
 $pnlFinish.Controls.Add($chkLaunch)

 $btnLogs=New-Object System.Windows.Forms.Button
 $btnLogs.Name='btnLogs'
 $btnLogs.Text='Ver registros'
 $btnLogs.FlatStyle='Flat'
 $btnLogs.BackColor=$bgPanel
 $btnLogs.ForeColor=$fgMain
 $btnLogs.SetBounds(24,386,130,36)
 $btnLogs.Add_Click({try{Start-Process -FilePath 'explorer.exe' -ArgumentList $setupLogs}catch{}})
 $pnlFinish.Controls.Add($btnLogs)

 $btnFinish=New-Object System.Windows.Forms.Button
 $btnFinish.Name='btnFinish'
 $btnFinish.Text='Finalizar'
 $btnFinish.FlatStyle='Flat'
 $btnFinish.BackColor=$fgMint
 $btnFinish.ForeColor=$bgDark
 $btnFinish.Font=New-Object System.Drawing.Font('Segoe UI',9.5,[System.Drawing.FontStyle]::Bold)
 $btnFinish.SetBounds(566,386,120,36)
 $btnFinish.Add_Click({
  if($script:installSucceeded -and $chkLaunch.Visible -and $chkLaunch.Checked){
   try { Start-Process -FilePath $script:electron -ArgumentList ('"'+(Join-Path $script:target 'desktop')+'"') -WorkingDirectory $script:target } catch { Notify ('Instalado, pero no se pudo abrir: '+$_.Exception.Message) }
  }
  $form.Close()
 })
 $pnlFinish.Controls.Add($btnFinish)

 $btnInstall.Add_Click({
  $chosenMode=$(if($modeCombo.SelectedIndex -eq 1){'Essential'}elseif($modeCombo.SelectedIndex -eq 2){'Custom'}else{'Complete'})
  $chosenMods=@{}
  if($chkCompat.Checked){$chosenMods['CompatNVENC']=$true}
  if($chkVst.Checked){$chosenMods['ReferenceVST3']=$true}
  if($chkSmart.Checked){$chosenMods['SmartTools']=$true}
  $pnlConfig.Visible=$false
  $pnlProgress.Visible=$true
  $form.AcceptButton=$null
  $form.CancelButton=$null
  Pump-Ui

  Execute-InstallPipeline $pathBox.Text $desk.Checked $menu.Checked $chosenMode $chosenMods

  $pnlProgress.Visible=$false
  $pnlFinish.Visible=$true
  if($script:installSucceeded){
   $lblFinTitle.Text='Instalacion completada correctamente'
   $lblFinTitle.ForeColor=$fgMint
   $extra=if($upgrade){"`n`nRespaldo recuperable SHA-256:`n$($script:backup)"}else{''}
   $lblFinBody.Text="JMC Studio ATLAS $version se instalo y verifico correctamente.`n`nUbicacion:`n$($script:target)`n`nModalidad: $chosenMode$extra`n`nRegistros tecnicos:`n$detailLog"
   $chkLaunch.Visible=$true
   $btnFinish.Text='Finalizar'
  } else {
   $lblFinTitle.Text='No se pudo completar la instalacion'
   $lblFinTitle.ForeColor=$fgError
   $lblFinBody.Text="Detalle del error:`n$($script:lastErrorMsg)`n`nSe revirtieron los cambios automaticamente para proteger tu equipo.`n`nRegistro diagnostico:`n$detailLog"
   $chkLaunch.Visible=$false
   $chkLaunch.Checked=$false
   $btnFinish.Text='Cerrar'
  }
  $form.AcceptButton=$btnFinish
  $btnFinish.Focus()
  Pump-Ui
 })

 $form.Add_Shown({
  Signal-Ready
  try {
   $form.TopMost=$true
   $form.Activate()
   $form.BringToFront()
   $form.TopMost=$false
  } catch {}
 })

 $form.Add_FormClosing({
  param($sender,$e)
  if($script:isInstalling){
   $e.Cancel=$true
  }
 })

 [void]$form.ShowDialog()
 $form.Dispose()
 if($script:installSucceeded){exit 0}
 if(![string]::IsNullOrEmpty($script:lastErrorMsg)){exit 1}
 Write-SetupLog 'Instalacion cancelada por el usuario. No se instalo ATLAS.'
 exit 0
} catch {
 Signal-Ready
 $msg=$_.Exception.Message
 $lineNo=$_.InvocationInfo.ScriptLineNumber
 $stack=$_.ScriptStackTrace
 Write-SetupLog ('ERROR ['+$phase+' L'+$lineNo+']: '+$msg)
 if($detailLog){try{Add-Content -LiteralPath $detailLog -Value ("ERROR phase=$phase line=$lineNo target=$($script:target)`n"+($_|Out-String)+"`nSTACK:`n"+$stack) -Encoding UTF8}catch{}}
 Invoke-Rollback
 Notify ("No se completo la instalacion.`n$msg`n`nRegistro: $detailLog")
 exit 1
} finally {
 if($stage -and (Test-Path -LiteralPath $stage)){Write-SetupLog ('Staging preservado para diagnostico: '+$stage)}
 if($transcript){try{Stop-Transcript|Out-Null}catch{}}
 if($locked){try{$lock.ReleaseMutex()}catch{}}
 if($lock){try{$lock.Dispose()}catch{}}
}
