# CI-only preflight: same Windows PowerShell engine and restricted PATH as Setup.exe.
$ErrorActionPreference='Stop'
if($env:GITHUB_ACTIONS -ne 'true'){throw 'CI disposable runner only'}
$root=Split-Path -Parent $PSScriptRoot
foreach($relative in @(
 'Snapshot.ps1',
 'Instalar_ATLAS.ps1',
 'Restaurar_Beta_Anterior.ps1',
 'Respaldar_Proyectos_ATLAS.ps1',
 'JMC_Studio_ATLAS\scripts\Uninstall.ps1',
 'release\smoke-deploy.ps1',
 'release\test-interactive-setup.ps1',
 'release\prepare-runtime.ps1'
)){
 $tokens=$null;$errors=$null
 [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root $relative),[ref]$tokens,[ref]$errors)
 if(@($errors).Count -gt 0){throw "$relative parser errors: $($errors -join '; ')"}
}
Write-Host "PowerShell edition $($PSVersionTable.PSEdition) version $($PSVersionTable.PSVersion)"
Write-Host "Inherited PSModulePath: $env:PSModulePath"
. (Join-Path $root 'Snapshot.ps1')
Initialize-AtlasDeploymentShell
Write-Host "Effective PSModulePath: $env:PSModulePath"
if(!(Get-CimInstance Win32_Process -Filter "ProcessId=$PID")){throw 'CIM process lookup failed'}
if((Get-AtlasFreeDiskBytes $env:RUNNER_TEMP) -le 0){throw 'Disk free space query failed'}
$tmp=Join-Path $env:RUNNER_TEMP ('atlas-preflight-'+[guid]::NewGuid().ToString('N'))
$from=Join-Path $tmp 'source';$to=Join-Path $tmp 'copy';$manifest=Join-Path $tmp 'manifest.sha256'
New-Item -ItemType Directory -Path $from,$to -Force|Out-Null
$fixture=Join-Path $from 'file with spaces.txt'
[IO.File]::WriteAllBytes($fixture,[byte[]](97,98,99))
if((Get-AtlasSha256 $fixture) -cne 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'){throw 'SHA256 abc vector mismatch'}
$empty=Join-Path $from 'empty.bin';[IO.File]::WriteAllBytes($empty,[byte[]]@())
if((Get-AtlasSha256 $empty) -cne 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'){throw 'SHA256 empty vector mismatch'}
Assert-AtlasFreeDiskSpace $tmp 1048576 'Preflight'
$diskRejected=$false
try{Assert-AtlasFreeDiskSpace $tmp ([int64]::MaxValue) 'DiskFullTest'}catch{$diskRejected=$true}
if(!$diskRejected){throw 'Insufficient disk space check did not reject impossible size'}
Copy-AtlasSnapshot $from $to $manifest
Assert-AtlasSnapshot $to $manifest
[IO.File]::AppendAllText((Join-Path $to 'file with spaces.txt'),'tampered')
$rejected=$false
try{Assert-AtlasSnapshot $to $manifest}catch{$rejected=$true;Write-Host "Tampering correctly rejected: $($_.Exception.Message)"}
if(!$rejected){throw 'Altered snapshot was accepted'}
[IO.File]::WriteAllBytes((Join-Path $to 'file with spaces.txt'),[byte[]](97,98,99))
Assert-AtlasSnapshot $to $manifest
Write-Host 'PASS: PowerShell parser, modules, CIM, disk-space preflight, SHA256 vectors, copy, tamper detection and snapshot verification.'
