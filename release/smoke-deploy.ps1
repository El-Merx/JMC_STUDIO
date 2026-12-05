# Executes only on disposable Windows runner; never on the user's machine.
$ErrorActionPreference='Stop';if($env:GITHUB_ACTIONS -ne 'true'){throw 'CI disposable runner only'}
$root=Split-Path -Parent $PSScriptRoot
$setup=Join-Path $root '.ci-output\JMC_Studio_ATLAS_4.1.3_Setup.exe'
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas'
$reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas'
$defaultTarget=Join-Path $env:LOCALAPPDATA 'Programs\JMC Studio ATLAS'
if(Test-Path $reg){throw 'Runner must start with no registered ATLAS installation'}
. (Join-Path $root 'Snapshot.ps1')
$oldPath=$env:Path
$ps=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
# Remove CI Node/npm/Go/Python from PATH before invoking the deployer. No network steps exist in it.
$env:Path="$env:WINDIR\System32;$env:WINDIR;$env:WINDIR\System32\WindowsPowerShell\v1.0"

function InstallSmoke([string]$mode='complete',[string]$customTarget='',[string]$customStaging=''){
 $argList=@('--silent',"--mode=$mode")
 if($customTarget){$argList+=('"--target='+$customTarget+'"')}
 if($customStaging){$argList+=('"--staging='+$customStaging+'"')}
 $p=Start-Process -FilePath $setup -ArgumentList $argList -PassThru -Wait -NoNewWindow
 if($p.ExitCode -ne 0){throw "Setup ($mode target=$customTarget) exit $($p.ExitCode)"}
}
function StartSmoke([string]$target){

 foreach($native in Get-ChildItem -LiteralPath (Join-Path $root 'JMC_Studio_ATLAS\native\bin') -Filter '*.exe' -File){
  $installed=Join-Path $target ('native\bin\'+$native.Name)
  if((Get-FileHash -LiteralPath $installed).Hash -ne (Get-FileHash -LiteralPath $native.FullName).Hash){throw ('Installed binary differs from CI build: '+$native.Name)}
  Write-Host ('Installed SHA256 '+$native.Name+' '+(Get-FileHash -LiteralPath $installed).Hash)
 }
 if(!(Test-Path (Join-Path $target 'native\bin\jmc-audio-engine.exe'))){throw 'jmc-audio-engine.exe missing in installed target'}
 if(!(Test-Path (Join-Path $target 'Diagnostico_ATLAS.cmd'))){throw 'Diagnostico_ATLAS.cmd missing in installed target'}
 $exe=Join-Path $target 'runtime\electron\electron.exe';$desktop=Join-Path $target 'desktop';$proc=Start-Process -FilePath $exe -ArgumentList @('--disable-gpu',('"'+$desktop+'"')) -WorkingDirectory $target -PassThru
 $startupFailure=$null
 try{
  $ok=$false;for($i=0;$i -lt 120;$i++){Start-Sleep -Milliseconds 500;$proc.Refresh();if($proc.HasExited){throw "Electron exited $($proc.ExitCode)"};try{$s=Invoke-RestMethod -Uri 'http://127.0.0.1:3011/api/desktop/status' -TimeoutSec 2;if($s.version -eq '4.1.3' -and $s.commit -eq $env:GITHUB_SHA){$ok=$true;break}}catch{}}
  if(!$ok){throw 'Bundled server did not start with 4.1.3'}
  $page=Invoke-WebRequest -Uri 'http://127.0.0.1:3011/' -UseBasicParsing -TimeoutSec 10
  if($page.StatusCode -ne 200 -or $page.Content -notmatch '4\.1\.3'){throw 'Unexpected dist html: expected ATLAS 4.1.3'}
  Start-Sleep -Seconds 18;$proc.Refresh();if($proc.HasExited -or !$proc.MainWindowHandle){throw 'Window not opened'}
  Write-Host "Electron startup / server status OK; version $($s.version) commit $($s.commit) from $target"
 }catch{
  $startupFailure=$_
  Write-Host ("Startup validation failed: "+$_.Exception.Message)
  throw
 }finally{
  try{
   $proc.Refresh()
   if(!$proc.HasExited){
    # MainWindowHandle can be zero while the splash is being replaced.
    $deadline=[DateTime]::UtcNow.AddSeconds(15)
    while(!$proc.HasExited -and !$proc.MainWindowHandle -and [DateTime]::UtcNow -lt $deadline){
     Start-Sleep -Milliseconds 250
     $proc.Refresh()
    }
    if(!$proc.HasExited){
     if(!$proc.CloseMainWindow()){throw 'Electron window did not accept close request'}
     if(!$proc.WaitForExit(20000)){throw 'Electron did not close gracefully'}
    }
   }
  }catch{
   if($startupFailure){Write-Warning ("Additional shutdown error: "+$_.Exception.Message)}
   else{throw}
  }
 }
}
try{
 # PHASE A: Seed realistic Beta 3.0.1 layout + user profile, test 3.0.1 -> 4.1.3 upgrade & rollback to 3.0.1
 Write-Host '=== SMOKE PHASE A: Beta 3.0.1 -> 4.1.3 Migration & Rollback ==='
 New-Item -ItemType Directory -Force -Path (Join-Path $defaultTarget 'node_modules\vite'),(Join-Path $defaultTarget 'desktop'),(Join-Path $base 'Profile\IndexedDB')|Out-Null
 Set-Content -LiteralPath (Join-Path $defaultTarget 'node_modules\vite\package.json') -Value '{"name":"vite","version":"8.3.8"}' -Encoding UTF8
 @{app='JMCStudioAtlas';version='3.0.1';path=$defaultTarget;installedAt='2026-11-01T00:00:00Z'}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $defaultTarget '.atlas-installed.json') -Encoding UTF8
 New-Item -Path $reg -Force|Out-Null
 New-ItemProperty $reg -Name 'DisplayName' -Value 'JMC Studio ATLAS Beta 3.0.1' -PropertyType String -Force|Out-Null
 New-ItemProperty $reg -Name 'DisplayVersion' -Value '3.0.1' -PropertyType String -Force|Out-Null
 New-ItemProperty $reg -Name 'InstallLocation' -Value $defaultTarget -PropertyType String -Force|Out-Null
 $v301Project=Join-Path $base 'Profile\IndexedDB\project-v301.bin';Set-Content -LiteralPath $v301Project -Value 'user-project-3.0.1-intact' -Encoding UTF8
 $v301Hash=Get-AtlasSha256 $v301Project
 $nvencCfg=Join-Path $base 'nvenc-compat.json';Set-Content -LiteralPath $nvencCfg -Value '{"release":"Gyan 8.0.1"}' -Encoding UTF8
 $nvencHash=Get-AtlasSha256 $nvencCfg

 # Verify Respaldar_Proyectos_ATLAS.ps1 standalone pre-upgrade backup tool
 $extBackup=Join-Path $env:RUNNER_TEMP 'owner-preupgrade-backup'
 $bkpProc=Start-Process $ps -ArgumentList @('-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',('"'+ (Join-Path $root 'Respaldar_Proyectos_ATLAS.ps1') +'"'),'-Destination',('"'+$extBackup+'"'),'-Silent') -Wait -PassThru -NoNewWindow
 if($bkpProc.ExitCode -ne 0){throw 'Standalone pre-upgrade backup tool failed'}
 Assert-AtlasSnapshot (Join-Path $extBackup 'JMCStudioAtlas') (Join-Path $extBackup 'JMCStudioAtlas.sha256')

 # Upgrade 3.0.1 -> 4.1.3 Complete
 InstallSmoke 'complete'
 $target=(Get-ItemProperty -LiteralPath $reg).InstallLocation
 if(Test-Path (Join-Path $target 'node_modules')){throw 'Legacy 3.0.1 node_modules remained in 4.1.3 target'}
 if((Get-AtlasSha256 $v301Project) -ne $v301Hash -or (Get-AtlasSha256 $nvencCfg) -ne $nvencHash){throw '3.0.1 user profile or nvenc-compat altered during upgrade'}
 StartSmoke $target

 # Create new project in 4.1.3 and roll back to 3.0.1 preserving new project
 $new320Project=Join-Path $base 'Profile\IndexedDB\project-v320-new.bin'
 Set-Content -LiteralPath $new320Project -Value 'created-in-4.1.3' -Encoding UTF8
 $backup301=(Get-Content -LiteralPath (Join-Path $base 'ultimo-respaldo.txt') -Raw).Trim()
 $restore301=Join-Path $backup301 'Restaurar_Beta_Anterior.ps1'
 $r301=Start-Process $ps -ArgumentList @('-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',('"'+$restore301+'"'),'-Silent','-RestoreProfile') -Wait -PassThru -NoNewWindow
 if($r301.ExitCode -ne 0){throw 'Rollback to 3.0.1 failed'}
 $restoredMarker=Get-Content -LiteralPath (Join-Path $target '.atlas-installed.json') -Raw|ConvertFrom-Json
 if($restoredMarker.version -ne '3.0.1' -or !(Test-Path (Join-Path $target 'node_modules\vite\package.json'))){throw 'Rollback did not restore Beta 3.0.1 binaries'}
 if((Get-AtlasSha256 $v301Project) -ne $v301Hash){throw 'Rollback did not restore 3.0.1 profile'}
 if(!(@(Get-ChildItem $env:LOCALAPPDATA -Directory -Filter 'JMCStudioAtlas-post-rollback-*'|Where-Object { Test-Path (Join-Path $_.FullName 'Profile\IndexedDB\project-v320-new.bin') }).Count)){throw 'Post-upgrade 4.1.3 project was not preserved during rollback'}

 # Remove simulated 3.0.1 to test clean Essential install -> Complete update -> Uninstall
 Remove-Item -LiteralPath $target -Recurse -Force
 Remove-Item -LiteralPath $reg -Force

 # PHASE B: Clean Essential Install -> Complete Update -> Uninstall preserving data
 Write-Host '=== SMOKE PHASE B: Clean Essential Install -> Complete Update -> Uninstall ==='
 InstallSmoke 'essential'
 $target=(Get-ItemProperty -LiteralPath $reg).InstallLocation
 if(Test-Path (Join-Path $target 'runtime\ffmpeg-8.0.1')){throw 'Essential mode unexpectedly installed optional CompatNVENC'}
 if(!(Test-Path (Join-Path $target 'runtime\ffmpeg-8.1.2\bin\ffmpeg.exe'))){throw 'Essential mode missing primary FFmpeg'}

 InstallSmoke 'complete'
 if(!(Test-Path (Join-Path $target 'runtime\ffmpeg-8.0.1\bin\ffmpeg.exe'))){throw 'Complete update did not install CompatNVENC'}
 StartSmoke $target

 # Test Uninstall.ps1 -Silent preserves user data in %LOCALAPPDATA%\JMCStudioAtlas
 $uninst=Join-Path $target 'scripts\Uninstall.ps1'
 $uProc=Start-Process $ps -ArgumentList @('-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',('"'+$uninst+'"'),'-Silent') -Wait -PassThru -NoNewWindow
 if($uProc.ExitCode -ne 0){throw "Uninstall exit $($uProc.ExitCode)"}
 if((Test-Path -LiteralPath $target) -or (Test-Path -LiteralPath $reg)){throw 'Uninstall left program folder or registry entry'}
 if((Get-AtlasSha256 $v301Project) -ne $v301Hash){throw 'Uninstall deleted or altered user projects in AppData'}

 # PHASE C (FIX-10): Verify Resolve-AtlasTargetPath (D:\, D:, quoted, UNC/relative rejection) & real second-drive D:\ installation
 Write-Host '=== SMOKE PHASE C (FIX-10): Multi-Drive & Drive-Root Target Validation ==='
 $hasD=Test-Path -LiteralPath 'D:\'
 $testDrive=if($hasD){'D'}else{'C'}
 $r1=Resolve-AtlasTargetPath ($testDrive+':\')
 if($r1.Target -ne ($testDrive+':\JMC Studio ATLAS') -or $r1.Parent -ne ($testDrive+':\')){throw "Root resolution failed: $($r1.Target) / $($r1.Parent)"}
 $r2=Resolve-AtlasTargetPath ($testDrive+':')
 if($r2.Target -ne ($testDrive+':\JMC Studio ATLAS') -or $r2.Parent -ne ($testDrive+':\')){throw "Bare drive resolution failed: $($r2.Target)"}
 $r3=Resolve-AtlasTargetPath ('"'+$testDrive+':\JMC Studio ATLAS"')
 if($r3.Target -ne ($testDrive+':\JMC Studio ATLAS')){throw "Quoted path resolution failed: $($r3.Target)"}
 $rejectedUnc=$false;try{[void](Resolve-AtlasTargetPath '\\server\share\JMC')}catch{$rejectedUnc=$true}
 if(!$rejectedUnc){throw 'UNC path was not rejected'}
 $rejectedRel=$false;try{[void](Resolve-AtlasTargetPath ($testDrive+':RelativePath'))}catch{$rejectedRel=$true}
 if(!$rejectedRel){throw 'Drive-relative path was not rejected'}

 $altTarget=$testDrive+':\JMC Studio ATLAS'
 $altStaging=$testDrive+':\JMC-Staging-CI'
 Write-Host "Testing real Setup installation directly under drive root: $altTarget (secondDriveD=$hasD, staging=$altStaging)"
 InstallSmoke 'essential' $altTarget $altStaging
 $regTarget=(Get-ItemProperty -LiteralPath $reg).InstallLocation
 if($regTarget -ine $altTarget){throw "Unexpected registered target: $regTarget"}
 StartSmoke $altTarget
 if((Get-AtlasSha256 $v301Project) -ne $v301Hash){throw 'D:\ install altered user projects in AppData'}
 $uAlt=Start-Process $ps -ArgumentList @('-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',('"'+(Join-Path $altTarget 'scripts\Uninstall.ps1')+'"'),'-Silent') -Wait -PassThru -NoNewWindow
 if($uAlt.ExitCode -ne 0){throw "Uninstall from $altTarget exit $($uAlt.ExitCode)"}
 if(Test-Path -LiteralPath $altStaging){Remove-Item -LiteralPath $altStaging -Recurse -Force -ErrorAction SilentlyContinue}

 # Re-install clean Complete to default target so runner ends with verified working deployment for Electron E2E
 InstallSmoke 'complete'
 StartSmoke $defaultTarget
 Write-Host "CI smoke PASS: 3.0.1->4.1.3 migration, rollback, Essential->Complete, Uninstall, and FIX-10 drive-root install ($altTarget, secondDriveD=$hasD) verified."
}finally{$env:Path=$oldPath}
