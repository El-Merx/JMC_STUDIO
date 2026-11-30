# Executes only on disposable Windows runner; never on the user's machine.
$ErrorActionPreference='Stop';if($env:GITHUB_ACTIONS -ne 'true'){throw 'CI disposable runner only'}
$root=Split-Path -Parent $PSScriptRoot;$setup=Join-Path $root '.ci-output\JMC_Studio_ATLAS_3.1.0_Setup.exe';$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas';$reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas'
if(Test-Path $reg){throw 'Runner must start with no registered ATLAS installation'}
. (Join-Path $root 'Snapshot.ps1')
$oldPath=$env:Path
# Remove CI Node/npm/Go/Python from PATH before invoking the deployer. No network steps exist in it.
$env:Path="$env:WINDIR\System32;$env:WINDIR;$env:WINDIR\System32\WindowsPowerShell\v1.0"
function InstallSmoke(){ $p=Start-Process -FilePath $setup -ArgumentList '--silent' -PassThru -Wait -NoNewWindow;if($p.ExitCode -ne 0){throw "Setup exit $($p.ExitCode)"}}
function StartSmoke([string]$target){
 $exe=Join-Path $target 'runtime\electron\electron.exe';$desktop=Join-Path $target 'desktop';$proc=Start-Process -FilePath $exe -ArgumentList @('--disable-gpu',('"'+$desktop+'"')) -WorkingDirectory $target -PassThru
 try{
  $ok=$false;for($i=0;$i -lt 120;$i++){Start-Sleep -Milliseconds 500;$proc.Refresh();if($proc.HasExited){throw "Electron exited $($proc.ExitCode)"};try{$s=Invoke-RestMethod -Uri 'http://localhost:3011/api/desktop/status' -TimeoutSec 2;if($s.version -eq '3.1.0' -and $s.commit -eq $env:GITHUB_SHA){$ok=$true;break}}catch{}}
  if(!$ok){throw 'Bundled server did not start'}
  $page=Invoke-WebRequest -Uri 'http://localhost:3011/' -UseBasicParsing;if($page.StatusCode -ne 200 -or $page.Content -notmatch '3\.1\.0'){throw 'Unexpected dist'}
  Start-Sleep -Seconds 18;$proc.Refresh();if($proc.HasExited -or !$proc.MainWindowHandle){throw 'Window not opened'}
  Write-Host "Electron startup / server status OK; version $($s.version) commit $($s.commit)"
 }finally{
  $proc.Refresh();if(!$proc.HasExited){[void]$proc.CloseMainWindow();if(!$proc.WaitForExit(20000)){throw 'Electron did not close gracefully'}}
 }
}
try{
 InstallSmoke;$target=(Get-ItemProperty $reg).InstallLocation
 if(Test-Path (Join-Path $target 'node_modules')){throw 'Development dependencies shipped'}
 StartSmoke $target
 $fixture=Join-Path $base 'profile-fixture.txt';Set-Content -LiteralPath $fixture -Value 'before update';$h=(Get-AtlasSha256 $fixture)
 InstallSmoke;if((Get-AtlasSha256 $fixture) -ne $h){throw 'Update changed fixture'}
 $backup=(Get-Content -LiteralPath (Join-Path $base 'ultimo-respaldo.txt') -Raw).Trim();$snapshot=Join-Path $backup 'data-snapshot\profile-fixture.txt';if((Get-AtlasSha256 $snapshot) -ne $h){throw 'Missing backup fixture'}
 Set-Content -LiteralPath $fixture -Value 'after update'
 $restore=Join-Path $backup 'Restaurar_Beta_Anterior.ps1'
 $ps=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe';$r=Start-Process $ps -ArgumentList @('-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',('"'+$restore+'"'),'-Silent','-RestoreProfile') -Wait -PassThru -NoNewWindow;if($r.ExitCode -ne 0){throw 'Rollback failed'}
 if((Get-AtlasSha256 $fixture) -ne $h){throw 'Profile rollback did not restore fixture'}
 if(!(@(Get-ChildItem $env:LOCALAPPDATA -Directory -Filter 'JMCStudioAtlas-post-rollback-*'|Where-Object { (Get-Content -Raw (Join-Path $_.FullName 'profile-fixture.txt')).Trim() -eq 'after update'}).Count)){throw 'New profile not preserved'}
 StartSmoke $target
 Write-Host 'CI smoke: same-version clean deployment/update/rollback fixture passed. Not real project or GPU validation.'
}finally{$env:Path=$oldPath}
