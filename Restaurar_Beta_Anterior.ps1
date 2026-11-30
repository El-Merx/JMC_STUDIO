param([switch]$Silent,[switch]$RestoreProfile)
$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Windows.Forms
. (Join-Path $PSScriptRoot 'Snapshot.ps1')
Initialize-AtlasDeploymentShell
$reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas'
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas';$setupLogs=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas-SetupLogs';New-Item -ItemType Directory -Force $setupLogs|Out-Null
$log=Join-Path $setupLogs ('rollback-'+[guid]::NewGuid().ToString('N')+'.log');Start-Transcript -Path $log|Out-Null
$lock=New-Object System.Threading.Mutex($false,'Local\JMCStudioAtlasSetup');$locked=$false;$moved=$false;$restored=$false;$dataMoved=$false;$dataRestored=$false;$oldCurrent=$null;$retired=$null;$retiredData=$null;$stageData=$null;$linkState=@{}
function AssertClosed([string]$target){
 $names=@('electron.exe','node.exe','jmc-native-core.exe','jmc-signal-engine.exe','jmc-vst3-host.exe','ffmpeg.exe','ffprobe.exe','python.exe','fluidsynth.exe')
 $running=@(Get-CimInstance Win32_Process -ErrorAction Stop|Where-Object {
  $_.ProcessId -ne $PID -and $_.Name -in $names -and (
   ($_.ExecutablePath -and ($_.ExecutablePath.StartsWith($target+'\',[StringComparison]::OrdinalIgnoreCase) -or $_.ExecutablePath.StartsWith($base+'\',[StringComparison]::OrdinalIgnoreCase))) -or
   ($_.CommandLine -and ($_.CommandLine.IndexOf($target,[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf($base,[StringComparison]::OrdinalIgnoreCase) -ge 0))
  )
 })
 if($running.Count){throw 'Cierra JMC Studio y sus procesos antes de restaurar.'}
}
function SetRegistry($obj){New-Item -Path $reg -Force|Out-Null;foreach($k in @('DisplayName','DisplayVersion','Publisher','InstallLocation','DisplayIcon','UninstallString','NoModify','NoRepair')){if($null -ne $obj.$k){$kind=if($k -in @('NoModify','NoRepair')){'DWord'}else{'String'};New-ItemProperty -LiteralPath $reg -Name $k -Value $obj.$k -PropertyType $kind -Force|Out-Null}else{Remove-ItemProperty -LiteralPath $reg -Name $k -ErrorAction SilentlyContinue}}}
try{
 try{$locked=$lock.WaitOne(0)}catch [System.Threading.AbandonedMutexException]{$locked=$true};if(!$locked){throw 'Hay otra operacion ATLAS.'}
 $info=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'restore.json') -Raw|ConvertFrom-Json
 $target=[IO.Path]::GetFullPath([string]$info.target).TrimEnd('\');$previous=Join-Path $PSScriptRoot 'program';$snapshot=Join-Path $PSScriptRoot 'data-snapshot'
 $oldCurrent=Get-ItemProperty -LiteralPath $reg
 foreach($folder in @($target,$previous,$base,$snapshot)){if(!(Test-Path -LiteralPath $folder -PathType Container) -or ((Get-Item -LiteralPath $folder).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Ruta de restauracion invalida.'}}
 $prior=Get-Content -LiteralPath (Join-Path $previous '.atlas-installed.json') -Raw|ConvertFrom-Json;$current=Get-Content -LiteralPath (Join-Path $target '.atlas-installed.json') -Raw|ConvertFrom-Json
 if($prior.app -ne 'JMCStudioAtlas' -or $current.app -ne 'JMCStudioAtlas' -or $prior.path -ine $target -or $current.path -ine $target -or $oldCurrent.InstallLocation -ine $target -or $info.previous -ine $previous){throw 'Registro de restauracion inconsistente.'}
 AssertClosed $target;Assert-AtlasSnapshot $previous (Join-Path $PSScriptRoot 'program.sha256');Assert-AtlasSnapshot $snapshot (Join-Path $PSScriptRoot 'data-snapshot.sha256')
 if($RestoreProfile){
  $snapBytes=(Get-AtlasFolderSize $snapshot)+(64MB)
  Assert-AtlasFreeDiskSpace $env:LOCALAPPDATA $snapBytes 'Restauracion de perfil'
 }
 if(!$Silent){
  if([System.Windows.Forms.MessageBox]::Show('Restaurar programa anterior? Se conserva el programa actual por separado.','JMC Studio - rollback','YesNo','Question') -ne 'Yes'){exit 0}
  if(!$RestoreProfile){$RestoreProfile=[System.Windows.Forms.MessageBox]::Show('Restaurar tambien el perfil completo anterior? SI: se apartara el perfil actual (incluidos proyectos recientes) sin borrarlo. NO: se conserva el perfil actual.','Restauracion de datos','YesNo','Warning') -eq 'Yes'}
 }
 $suffix=[guid]::NewGuid().ToString('N');$retired=Join-Path $PSScriptRoot ('programa-posterior-'+$suffix)
 $ws=New-Object -ComObject WScript.Shell;foreach($where in @('Desktop','Programs')){$f=Join-Path ($ws.SpecialFolders.Item($where)) 'JMC Studio ATLAS.lnk';if(Test-Path -LiteralPath $f){$lnk=$ws.CreateShortcut($f);if($lnk.Description -notlike 'JMC Studio ATLAS*'){throw 'Acceso directo ajeno.'};$linkState[$f]=[IO.File]::ReadAllBytes($f)}else{$linkState[$f]=$null}}
 if($RestoreProfile){$stageData=Join-Path $env:LOCALAPPDATA ('.atlas-restore-data-'+$suffix);New-Item -ItemType Directory $stageData|Out-Null;Copy-AtlasSnapshot $snapshot $stageData (Join-Path $PSScriptRoot ('restored-data-'+$suffix+'.sha256'));$retiredData=Join-Path $env:LOCALAPPDATA ('JMCStudioAtlas-post-rollback-'+$suffix)}
 AssertClosed $target
 Move-Item -LiteralPath $target -Destination $retired;$moved=$true
 Move-Item -LiteralPath $previous -Destination $target;$restored=$true
 if($RestoreProfile){Move-Item -LiteralPath $base -Destination $retiredData;$dataMoved=$true;Move-Item -LiteralPath $stageData -Destination $base;$dataRestored=$true}
 SetRegistry $info.registry
 foreach($where in @('Desktop','Programs')){$f=Join-Path ($ws.SpecialFolders.Item($where)) 'JMC Studio ATLAS.lnk';$saved=Join-Path (Join-Path $PSScriptRoot 'shortcuts') ($where+'.lnk');if(Test-Path -LiteralPath $saved){Copy-Item -LiteralPath $saved -Destination $f -Force}elseif(Test-Path -LiteralPath $f){Remove-Item -LiteralPath $f -Force}}
 Write-Host "Rollback programa OK: $target. Posterior: $retired. Datos posteriores: $retiredData"
 if(!$Silent){[void][System.Windows.Forms.MessageBox]::Show("Programa anterior restaurado. Datos posteriores conservados en: $retiredData`nLog: $log",'ATLAS')};exit 0
}catch{
 Write-Host ($_|Out-String)
 # Reverse incomplete operation; retain all copies, never delete either profile.
 if($dataRestored -and (Test-Path $base)){Move-Item -LiteralPath $base -Destination ($stageData+'-failed') -ErrorAction Continue};if($dataMoved -and !(Test-Path $base)){Move-Item -LiteralPath $retiredData -Destination $base -ErrorAction Continue}
 if($restored -and (Test-Path $target) -and !(Test-Path $previous)){Move-Item -LiteralPath $target -Destination $previous -ErrorAction Continue};if($moved -and !(Test-Path $target)){Move-Item -LiteralPath $retired -Destination $target -ErrorAction Continue}
 if($oldCurrent){try{SetRegistry $oldCurrent}catch{Write-Host ($_|Out-String)}}
 foreach($f in $linkState.Keys){try{if($null -eq $linkState[$f]){if(Test-Path $f){Remove-Item -LiteralPath $f -Force}}else{[IO.File]::WriteAllBytes($f,$linkState[$f])}}catch{Write-Host ($_|Out-String)}}
 if(!$Silent){[void][System.Windows.Forms.MessageBox]::Show("Restauracion fallida. Revisa $log",'ATLAS')};exit 1
}finally{if($locked){$lock.ReleaseMutex()};$lock.Dispose();Stop-Transcript|Out-Null}
