# Windows PowerShell 5.1, deployment only.
param([switch]$Silent)
. (Join-Path $PSScriptRoot 'Snapshot.ps1')
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$version='3.1.0'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$source=Join-Path $PSScriptRoot 'JMC_Studio_ATLAS'
$reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas'
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas'
$stage=$null; $installed=$false; $upgrade=$false; $oldMoved=$false; $backup=$null; $oldReg=$null; $oldFF=$null; $oldPointer=$null; $pointerChanged=$false; $committed=$false; $registered=$false; $links=@(); $linkBackup=@{}; $lock=$null; $locked=$false; $transcript=$false; $detailLog=$null
function Notify([string]$message,[string]$title='JMC Studio ATLAS') { if($Silent){Write-Host $message}else{[void][System.Windows.Forms.MessageBox]::Show($message,$title)} }
function Run-Logged([string]$exe,[string[]]$arguments) {
 $label=$exe+' '+($arguments -join ' ');Write-Host $label;Add-Content -LiteralPath $detailLog -Value $label -Encoding UTF8
 $id=[guid]::NewGuid().ToString('N');$stdout=$detailLog+'.'+$id+'.stdout';$stderr=$detailLog+'.'+$id+'.stderr'
 $proc=Start-Process -FilePath $exe -ArgumentList $arguments -NoNewWindow -PassThru -Wait -RedirectStandardOutput $stdout -RedirectStandardError $stderr
 $code=$proc.ExitCode;Add-Content -LiteralPath $detailLog -Value "EXIT: $code; stdout=$stdout; stderr=$stderr"
 Get-Content -LiteralPath $stdout|Out-Host;Get-Content -LiteralPath $stderr|Out-Host
 if($code -ne 0){throw ('Comando fallo con codigo '+$code+': '+$label)}
}
function Verify-Source([string]$folder=$source) {
 $inventory=Join-Path $PSScriptRoot 'SHA256_FUENTE.txt'
 if(!(Test-Path -LiteralPath $inventory)){throw 'Falta el manifiesto de integridad.'}
 $seen=@{}
 foreach($line in Get-Content -LiteralPath $inventory){
  if($line -notmatch '^([a-fA-F0-9]{64})  (.+)$'){throw 'Manifiesto invalido.'}
  $expected=$Matches[1];$rel=$Matches[2];if($rel -match '(^|/)[.][.]?(/|$)' -or $rel -match '[:\\]' -or $rel.StartsWith('/')){throw 'Ruta invalida en manifiesto.'}
   $file=Join-Path $folder ($rel.Replace('/','\'))
  if($seen.ContainsKey($rel) -or !(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ine $expected){throw ('Archivo ausente o alterado: '+$rel)}
  $seen[$rel]=$true
 }
 $actual=@(Get-ChildItem -LiteralPath $folder -Recurse -File -Force)
 foreach($file in $actual){$rel=$file.FullName.Substring($folder.TrimEnd('\').Length+1).Replace('\','/');if(!$seen.ContainsKey($rel)){throw ('Archivo no incluido: '+$rel)}}
 Write-Host ('Integridad fuente OK: '+$seen.Count+' archivos')
}
function Assert-Closed([string]$folder){
 $running=@(Get-CimInstance Win32_Process -ErrorAction Stop|Where-Object { $_.ProcessId -ne $PID -and $_.Name -in @('electron.exe','node.exe','jmc-native-core.exe') -and $_.CommandLine -and ($_.CommandLine.IndexOf((Join-Path $folder 'desktop'),[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf((Join-Path $folder 'server\studio.mjs'),[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf((Join-Path $folder 'native\bin'),[StringComparison]::OrdinalIgnoreCase) -ge 0) })
 if($running.Count){throw 'Cierra JMC Studio y termina las tareas musicales antes de actualizar.'}
}
function Copy-Tree([string]$from,[string]$to){
 & robocopy.exe $from $to /E /XJ /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Host
 if($LASTEXITCODE -ge 8){throw ('No se pudo copiar '+$from+' (robocopy '+$LASTEXITCODE+')')}
}
function New-AtlasLink([string]$folder) {
 $file=Join-Path $folder 'JMC Studio ATLAS.lnk'
 $shell=New-Object -ComObject WScript.Shell
 if(Test-Path -LiteralPath $file){$old=$shell.CreateShortcut($file);if($old.Description -notlike 'JMC Studio ATLAS*'){throw ('Existe un acceso directo ajeno: '+$file)};$script:linkBackup[$file]=[IO.File]::ReadAllBytes($file)}
 $link=$shell.CreateShortcut($file);$link.TargetPath=$script:electron;$link.Arguments='"'+(Join-Path $script:target 'desktop')+'"';$link.WorkingDirectory=$script:target;$link.IconLocation=(Join-Path $script:target 'desktop\JMC-ATLAS-Beta-2.0.ico')+',0';$link.Description='JMC Studio ATLAS 3.1.0 - Estudio audiovisual multipista';$link.WindowStyle=1;$link.Save();$script:links+=@($file)
 $check=$shell.CreateShortcut($file);if($check.TargetPath -ne $script:electron -or $check.Arguments -ne $link.Arguments -or $check.IconLocation -ne $link.IconLocation){throw ('No se pudo verificar '+$file)}
}
try {
 $lock=New-Object System.Threading.Mutex($false,'Local\JMCStudioAtlasSetup');try{$locked=$lock.WaitOne(0)}catch [System.Threading.AbandonedMutexException]{$locked=$true};if(!$locked){throw 'Ya hay otra instalacion/desinstalacion de ATLAS en curso.'}
 New-Item -ItemType Directory -Force -Path (Join-Path $base 'logs')|Out-Null
 # Setup logs live outside the mutable profile to allow hashing while the snapshot is taken.
 $setupLogs=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas-SetupLogs';New-Item -ItemType Directory -Force $setupLogs|Out-Null
 $runId=(Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N');$log=Join-Path $setupLogs ($runId+'-setup.log');Start-Transcript -Path $log|Out-Null;$transcript=$true
 $detailLog=Join-Path $setupLogs ($runId+'-detail.log');Set-Content -LiteralPath $detailLog -Value ('ATLAS '+$version+' '+(Get-Date -Format o)) -Encoding UTF8
 if(!(Test-Path -LiteralPath (Join-Path $source 'package.json'))){throw 'Extrae todos los archivos del ZIP antes de instalar.'}
 if(Test-Path $reg){
  $upgrade=$true;$oldReg=Get-ItemProperty -LiteralPath $reg
  $existing=[IO.Path]::GetFullPath([string]$oldReg.InstallLocation).TrimEnd('\')
  $oldMarker=Get-Content -LiteralPath (Join-Path $existing '.atlas-installed.json') -Raw|ConvertFrom-Json
  if($oldMarker.app -ne 'JMCStudioAtlas' -or $oldMarker.path -ine $existing -or ((Get-Item -LiteralPath $existing).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Instalacion anterior no reconocida. No se modifico nada.'}
  Assert-Closed $existing
 }

 if(![Environment]::Is64BitOperatingSystem){throw 'Se requiere Windows x64.'}
 Verify-Source
 if((Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw|ConvertFrom-Json).version -ne $version){throw 'Version de fuente inesperada.'}
 $form=New-Object System.Windows.Forms.Form;$form.Text='Instalar JMC Studio ATLAS 3.1.0';$form.Icon=[System.Drawing.Icon]::new((Join-Path $source 'desktop\JMC-ATLAS-Beta-2.0.ico')); $form.Size=New-Object System.Drawing.Size(660,326);$form.StartPosition='CenterScreen';$form.FormBorderStyle='FixedDialog';$form.MaximizeBox=$false;$form.MinimizeBox=$false
 $form.Font=New-Object System.Drawing.Font('Segoe UI',10)
 $title=New-Object System.Windows.Forms.Label;$title.Text='JMC STUDIO / ATLAS 3.1.0';$title.Font=New-Object System.Drawing.Font('Segoe UI',18,[System.Drawing.FontStyle]::Bold);$title.SetBounds(18,14,600,38);$form.Controls.Add($title)
 $label=New-Object System.Windows.Forms.Label;$label.Text=$(if($upgrade){'Actualizar instalacion existente (se conservara un respaldo):'}else{'Carpeta de instalacion nueva y vacia:'});$label.SetBounds(20,62,610,25);$form.Controls.Add($label)
 $pathBox=New-Object System.Windows.Forms.TextBox;$pathBox.Text=Join-Path $env:LOCALAPPDATA 'Programs\JMC Studio ATLAS';$pathBox.SetBounds(20,91,475,28);$form.Controls.Add($pathBox)
 $browse=New-Object System.Windows.Forms.Button;$browse.Text='Examinar...';$browse.SetBounds(505,89,118,30);$browse.Add_Click({$dialog=New-Object System.Windows.Forms.FolderBrowserDialog;$dialog.Description='Selecciona la carpeta PADRE. Se creara JMC Studio ATLAS dentro.';$dialog.ShowNewFolderButton=$true;if($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){if((Split-Path -Leaf $dialog.SelectedPath) -eq 'JMC Studio ATLAS'){$pathBox.Text=$dialog.SelectedPath}else{$pathBox.Text=Join-Path $dialog.SelectedPath 'JMC Studio ATLAS'}};$dialog.Dispose()});$form.Controls.Add($browse)
 if($upgrade){$pathBox.Text=$existing;$pathBox.ReadOnly=$true;$browse.Enabled=$false}
 $desk=New-Object System.Windows.Forms.CheckBox;$desk.Text='Crear acceso directo en el escritorio';$desk.Checked=$true;$desk.SetBounds(20,132,590,28);$form.Controls.Add($desk)
 $menu=New-Object System.Windows.Forms.CheckBox;$menu.Text='Crear acceso directo en el menu Inicio';$menu.Checked=$true;$menu.SetBounds(20,162,590,28);$form.Controls.Add($menu)
 $note=New-Object System.Windows.Forms.Label;$note.Text='Distribucion precompilada. No descarga ni compila. Respalda el perfil y conserva los proyectos.';$note.SetBounds(20,198,600,43);$form.Controls.Add($note)
 $ok=New-Object System.Windows.Forms.Button;$ok.Text=$(if($upgrade){'Actualizar'}else{'Instalar'});$ok.DialogResult=[System.Windows.Forms.DialogResult]::OK;$ok.SetBounds(415,247,100,32);$form.Controls.Add($ok);$form.AcceptButton=$ok
 $cancel=New-Object System.Windows.Forms.Button;$cancel.Text='Cancelar';$cancel.DialogResult=[System.Windows.Forms.DialogResult]::Cancel;$cancel.SetBounds(525,247,100,32);$form.Controls.Add($cancel);$form.CancelButton=$cancel
 if(!$Silent -and $form.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK){Write-Host "Instalacion cancelada por el usuario. No se instalo ATLAS.";exit 0}
 $target=[IO.Path]::GetFullPath($pathBox.Text.Trim()).TrimEnd('\');$makeDesk=$desk.Checked;$makeMenu=$menu.Checked;$form.Dispose()
 if($target -notmatch '^[A-Za-z]:\\.+' -or $target -match '[%&!^|<>"\r\n]'){throw 'Usa una ruta local valida en una unidad de Windows. No uses caracteres especiales de CMD.'}
 $sourceFull=[IO.Path]::GetFullPath($source).TrimEnd('\');$baseFull=[IO.Path]::GetFullPath($base).TrimEnd('\')
 foreach($protected in @($sourceFull,$baseFull,[IO.Path]::GetFullPath($env:windir).TrimEnd('\'),[IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\'))){if($target -ieq $protected -or $target.StartsWith($protected+'\',[StringComparison]::OrdinalIgnoreCase) -or $protected.StartsWith($target+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Elige una carpeta exclusiva del programa, fuera de los archivos descargados, Windows y los datos de usuario.'}}
 if($upgrade -and $target -ine $existing){throw 'La ruta registrada cambio.'}
 if(!$upgrade -and (Test-Path -LiteralPath $target)){$item=Get-Item -LiteralPath $target -Force;if(!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or @(Get-ChildItem -LiteralPath $target -Force).Count -gt 0){throw 'La carpeta elegida debe estar vacia y no ser un enlace.'}}
 $parent=Split-Path -Parent $target;New-Item -ItemType Directory -Force -Path $parent|Out-Null
 if($upgrade -and (Test-Path -LiteralPath (Join-Path $base 'ffmpeg-config.json'))){$oldFF=[IO.File]::ReadAllBytes((Join-Path $base 'ffmpeg-config.json'))}else{$oldFF=$null}
 $build=Get-Content -LiteralPath (Join-Path $source 'build-info.json') -Raw|ConvertFrom-Json
 if($build.version -ne $version -or !$build.precompiled -or $build.platform -ne 'windows-x64' -or $build.commit -notmatch '^[a-f0-9]{40}$'){throw 'Payload precompilado o commit invalido.'}
 Write-Host ('Commit: '+$build.commit);Add-Content -LiteralPath $detailLog -Value ('Commit: '+$build.commit)
 $stage=Join-Path $parent ('.atlas-install-'+[guid]::NewGuid().ToString('N'));New-Item -ItemType Directory -Path $stage|Out-Null
 Write-Host 'Copiando distribucion precompilada...'
 Copy-Tree $source $stage
 Verify-Source $stage
 foreach($rel in @('dist\index.html','runtime\electron\electron.exe','runtime\ffmpeg-8.1.2\bin\ffmpeg.exe','runtime\ffmpeg-8.1.2\bin\ffprobe.exe','runtime\ffmpeg-8.0.1\bin\ffmpeg.exe','native\bin\jmc-native-core.exe')){if(!(Test-Path -LiteralPath (Join-Path $stage $rel) -PathType Leaf)){throw ('Falta '+$rel)}}
 Run-Logged (Join-Path $stage 'native\bin\jmc-native-core.exe') @('diagnose')
 Run-Logged (Join-Path $stage 'runtime\ffmpeg-8.1.2\bin\ffmpeg.exe') @('-version')
 Run-Logged (Join-Path $stage 'runtime\ffmpeg-8.0.1\bin\ffmpeg.exe') @('-version')
 $script:electron=Join-Path $target 'runtime\electron\electron.exe'
 # Marker controls uninstall. Do not remove any other folder.
 @{app='JMCStudioAtlas';version=$version;commit=$build.commit;release='3.1.0';path=$target;installedAt=(Get-Date -Format o);desktop=$makeDesk;startMenu=$makeMenu}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $stage '.atlas-installed.json') -Encoding UTF8
 if($upgrade){
  Assert-Closed $target
  $backup=Join-Path $parent ('.atlas-backup-'+(Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8))
  New-Item -ItemType Directory -Path $backup|Out-Null
  $snapshot=Join-Path $backup 'data-snapshot';New-Item -ItemType Directory -Path $snapshot|Out-Null
  Assert-Closed $target
  Copy-AtlasSnapshot $base $snapshot (Join-Path $backup 'data-snapshot.sha256')
  [IO.File]::WriteAllLines((Join-Path $backup 'program.sha256'),[string[]]@(Get-AtlasTreeManifest $target),[Text.UTF8Encoding]::new($false))
  $oldLinks=Join-Path $backup 'shortcuts';New-Item -ItemType Directory $oldLinks|Out-Null
  $ws=New-Object -ComObject WScript.Shell;foreach($where in @('Desktop','Programs')){$f=Join-Path ($ws.SpecialFolders.Item($where)) 'JMC Studio ATLAS.lnk';if(Test-Path -LiteralPath $f){$link=$ws.CreateShortcut($f);if($link.Description -notlike 'JMC Studio ATLAS*'){throw ('Acceso directo ajeno: '+$f)};Copy-Item -LiteralPath $f -Destination (Join-Path $oldLinks ($where+'.lnk'))}}
  $savedReg=@{};foreach($key in @('DisplayName','DisplayVersion','Publisher','InstallLocation','DisplayIcon','UninstallString','NoModify','NoRepair')){if($null -ne $oldReg.$key){$savedReg[$key]=$oldReg.$key}}
  @{target=$target;previous=(Join-Path $backup 'program');registry=$savedReg;backup=$backup}|ConvertTo-Json -Depth 5|Set-Content -LiteralPath (Join-Path $backup 'restore.json') -Encoding UTF8
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Restaurar_Beta_Anterior.ps1') -Destination (Join-Path $backup 'Restaurar_Beta_Anterior.ps1')
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Restaurar_Beta_Anterior.cmd') -Destination (Join-Path $backup 'Restaurar_Beta_Anterior.cmd')
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Snapshot.ps1') -Destination (Join-Path $backup 'Snapshot.ps1')
  $pointer=Join-Path $base 'ultimo-respaldo.txt'
  if(Test-Path -LiteralPath $pointer){$oldPointer=[IO.File]::ReadAllBytes($pointer)}
  Set-Content -LiteralPath $pointer -Value $backup -Encoding UTF8;$pointerChanged=$true
  Assert-Closed $target
  Move-Item -LiteralPath $target -Destination (Join-Path $backup 'program');$oldMoved=$true
  Assert-AtlasSnapshot (Join-Path $backup 'program') (Join-Path $backup 'program.sha256')
 }elseif(Test-Path -LiteralPath $target){if(@(Get-ChildItem -LiteralPath $target -Force).Count -ne 0){throw 'La carpeta destino cambio durante la instalacion.'};Remove-Item -LiteralPath $target}
 Move-Item -LiteralPath $stage -Destination $target;$stage=$null;$installed=$true
 Write-Host '[5/5] Registrando instalacion y accesos directos...' -ForegroundColor Cyan
 New-Item -Path $reg -Force|Out-Null;$registered=$true
 $ps=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe';$uninstall=Join-Path $target 'scripts\Uninstall.ps1'
 $uninstallCommand='"'+$ps+'" -NoProfile -ExecutionPolicy Bypass -File "'+$uninstall+'"'
 $values=@{DisplayName='JMC Studio ATLAS 3.1.0';DisplayVersion='3.1.0';Publisher='JMC Studio';InstallLocation=$target;DisplayIcon=(Join-Path $target 'desktop\JMC-ATLAS-Beta-2.0.ico');UninstallString=$uninstallCommand;NoModify=1;NoRepair=1}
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
 } catch { Write-Warning 'No se pudo notificar a Explorer; el nuevo acceso directo esta creado.' }
 if($upgrade){Write-Host ('Respaldo recuperable: '+$backup)}
 $committed=$true
 Write-Host 'Despliegue precompilado completado.'
 Write-Host ('ATLAS instalado en '+$target) -ForegroundColor Green
 if($Silent){exit 0}
 $open=[System.Windows.Forms.MessageBox]::Show("Instalacion completada.`n`n$target`n`nAbrir JMC Studio ATLAS ahora?",'JMC Studio ATLAS',[System.Windows.Forms.MessageBoxButtons]::YesNo,[System.Windows.Forms.MessageBoxIcon]::Information)
 if($open -eq [System.Windows.Forms.DialogResult]::Yes){try{Start-Process -FilePath $script:electron -ArgumentList ('"'+(Join-Path $target 'desktop')+'"') -WorkingDirectory $target}catch{Notify ('Instalado, pero no se pudo abrir: '+$_.Exception.Message)}}
 exit 0
} catch {
 $msg=$_.Exception.Message;Write-Host ('ERROR: '+$msg) -ForegroundColor Red
 if($detailLog){Add-Content -LiteralPath $detailLog -Value ('ERROR: '+($_|Out-String)) -Encoding UTF8 -ErrorAction SilentlyContinue}
 if(!$committed -and $registered -and !$upgrade){Remove-Item $reg -Force -ErrorAction SilentlyContinue}
 if(!$committed -and $registered -and $upgrade){foreach($key in @('DisplayName','DisplayVersion','Publisher','InstallLocation','DisplayIcon','UninstallString','NoModify','NoRepair')){if($null -ne $oldReg.$key){Set-ItemProperty -LiteralPath $reg -Name $key -Value $oldReg.$key -ErrorAction SilentlyContinue}else{Remove-ItemProperty -LiteralPath $reg -Name $key -ErrorAction SilentlyContinue}}}
 if(!$committed){foreach($link in $links){if($linkBackup.ContainsKey($link)){[IO.File]::WriteAllBytes($link,$linkBackup[$link])}else{Remove-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue}}}
 if(!$committed){
  if($null -ne $oldFF){[IO.File]::WriteAllBytes((Join-Path $base 'ffmpeg-config.json'),$oldFF)}
  if($installed -and (Test-Path -LiteralPath (Join-Path $target '.atlas-installed.json'))){
   if($oldMoved){Move-Item -LiteralPath $target -Destination (Join-Path $backup 'failed-new') -ErrorAction SilentlyContinue}else{Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue}
  }
  if($oldMoved -and !(Test-Path -LiteralPath $target)){Move-Item -LiteralPath (Join-Path $backup 'program') -Destination $target -ErrorAction SilentlyContinue}
  if($pointerChanged -and (!$oldMoved -or (Test-Path -LiteralPath $target)) -and !(Test-Path -LiteralPath (Join-Path $backup 'program'))){if($null -ne $oldPointer){[IO.File]::WriteAllBytes($pointer,$oldPointer)}else{Remove-Item -LiteralPath $pointer -Force -ErrorAction SilentlyContinue}}
 }
 Notify ("No se completo la instalacion.`n$msg`n`nRegistro: $detailLog")
 exit 1
} finally {
 if($stage -and (Test-Path -LiteralPath $stage)){Write-Host ('Staging preservado para diagnostico: '+$stage)}
 if($transcript){Stop-Transcript|Out-Null};if($locked){$lock.ReleaseMutex()};if($lock){$lock.Dispose()}
}
