$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
$reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas'
$lock=New-Object System.Threading.Mutex($false,'Local\JMCStudioAtlasSetup');$locked=$false;$moved=$false;$restored=$false;$oldCurrent=$null;$retired=$null
try {
 try{$locked=$lock.WaitOne(0)}catch [System.Threading.AbandonedMutexException]{$locked=$true};if(!$locked){throw 'Hay otra operacion de ATLAS en curso.'}
 $info=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'restore.json') -Raw|ConvertFrom-Json
 $target=[IO.Path]::GetFullPath([string]$info.target).TrimEnd('\');$previous=Join-Path $PSScriptRoot 'program'
 $marker=Get-Content -LiteralPath (Join-Path $previous '.atlas-installed.json') -Raw|ConvertFrom-Json
 if($marker.app -ne 'JMCStudioAtlas' -or $marker.path -ine $target -or $info.previous -ine $previous -or ((Get-Item -LiteralPath $previous).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Respaldo invalido; no se modifico nada.'}
 if(Test-Path -LiteralPath $target){
  $current=Get-Content -LiteralPath (Join-Path $target '.atlas-installed.json') -Raw|ConvertFrom-Json
  if($current.app -ne 'JMCStudioAtlas' -or $current.path -ine $target -or ((Get-Item -LiteralPath $target).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Destino no reconocido. No se modifico nada.'}
 }
 if(Test-Path $reg){$oldCurrent=Get-ItemProperty -LiteralPath $reg;if($oldCurrent.InstallLocation -ine $target){throw 'La instalacion registrada corresponde a otra ruta.'}}
 $running=@(Get-CimInstance Win32_Process -ErrorAction Stop|Where-Object {$_.Name -in @('electron.exe','node.exe','jmc-native-core.exe') -and $_.CommandLine -and ($_.CommandLine.IndexOf((Join-Path $target 'desktop'),[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf((Join-Path $target 'server\studio.mjs'),[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf((Join-Path $target 'native\bin'),[StringComparison]::OrdinalIgnoreCase) -ge 0)})
 if($running.Count){throw 'Cierra JMC Studio antes de restaurar.'}
 if([System.Windows.Forms.MessageBox]::Show("Restaurar programa anterior en:`n$target`n`nEl perfil actual y los proyectos NO se sobrescriben. Se conserva tambien la copia de la version nueva.",'JMC Studio - Restauracion',[System.Windows.Forms.MessageBoxButtons]::YesNo) -ne [System.Windows.Forms.DialogResult]::Yes){exit 0}
 $retired=Join-Path $PSScriptRoot ('programa-posterior-'+[guid]::NewGuid().ToString('N'))
 if(Test-Path -LiteralPath $target){Move-Item -LiteralPath $target -Destination $retired;$moved=$true}
 Move-Item -LiteralPath $previous -Destination $target;$restored=$true
 New-Item -Path $reg -Force|Out-Null
 foreach($p in $info.registry.PSObject.Properties){$kind=if($p.Name -in @('NoModify','NoRepair')){'DWord'}else{'String'};New-ItemProperty -LiteralPath $reg -Name $p.Name -Value $p.Value -PropertyType $kind -Force|Out-Null}
 $shell=New-Object -ComObject WScript.Shell
 foreach($folder in @($shell.SpecialFolders.Item('Desktop'),$shell.SpecialFolders.Item('Programs'))){$file=Join-Path $folder 'JMC Studio ATLAS.lnk';if(Test-Path -LiteralPath $file){$lnk=$shell.CreateShortcut($file);if($lnk.Arguments.Trim('"') -ieq (Join-Path $target 'desktop')){$lnk.Description=[string]$info.registry.DisplayName;$lnk.IconLocation=[string]$info.registry.DisplayIcon+',0';$lnk.Save()}}}
 [void][System.Windows.Forms.MessageBox]::Show('Programa anterior restaurado. Los datos actuales no se sobrescribieron. La instantanea anterior sigue en data-snapshot.','JMC Studio')
 exit 0
}catch{
 if($restored -and (Test-Path -LiteralPath $target) -and !(Test-Path -LiteralPath $previous)){Move-Item -LiteralPath $target -Destination $previous -ErrorAction SilentlyContinue}
 if($moved -and !(Test-Path -LiteralPath $target)){Move-Item -LiteralPath $retired -Destination $target -ErrorAction SilentlyContinue}
 if($oldCurrent){foreach($k in @('DisplayName','DisplayVersion','Publisher','InstallLocation','DisplayIcon','UninstallString','NoModify','NoRepair')){if($null -ne $oldCurrent.$k){Set-ItemProperty -LiteralPath $reg -Name $k -Value $oldCurrent.$k -ErrorAction SilentlyContinue}}}
 [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message,'Restauracion no completada');exit 1
}finally{if($locked){$lock.ReleaseMutex()};$lock.Dispose()}
