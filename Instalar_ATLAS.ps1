# Windows PowerShell 5.1, deployment only. Pure 7-bit ASCII for PS 5.1 encoding safety.
param(
 [switch]$Silent,
 [ValidateSet('Essential','Complete','Custom')][string]$Mode='Complete',
 [string]$Components='CompatNVENC,ReferenceVST3,SmartTools',
 [string]$TargetDir=''
)
. (Join-Path $PSScriptRoot 'Snapshot.ps1')
$ErrorActionPreference='Stop'
Initialize-AtlasDeploymentShell
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$version='3.5.4'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$source=Join-Path $PSScriptRoot 'JMC_Studio_ATLAS'
$reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas'
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas'
$phase='init'; $stage=$null; $installed=$false; $upgrade=$false; $oldMoved=$false; $backup=$null; $oldReg=$null; $oldFF=$null; $oldPointer=$null; $pointerChanged=$false; $committed=$false; $registered=$false; $links=@(); $linkBackup=@{}; $lock=$null; $locked=$false; $transcript=$false; $detailLog=$null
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
 if(!(Test-Path -LiteralPath $inventory)){throw 'Falta el manifiesto de integridad SHA256_FUENTE.txt.'}
 $seen=@{}
 foreach($line in Get-Content -LiteralPath $inventory){
  if($line -notmatch '^([a-fA-F0-9]{64})  (.+)$'){throw 'Manifiesto invalido.'}
  $expected=$Matches[1];$rel=$Matches[2];if($rel -match '(^|/)[.][.]?(/|$)' -or $rel -match '[:\\]' -or $rel.StartsWith('/')){throw 'Ruta invalida en manifiesto.'}
  $file=Join-Path $folder ($rel.Replace('/','\'))
  if($seen.ContainsKey($rel) -or !(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-AtlasSha256 $file) -ine $expected){throw ('Archivo ausente o alterado: '+$rel)}
  $seen[$rel]=$true
 }
 $actual=@(Get-ChildItem -LiteralPath $folder -Recurse -File -Force)
 foreach($file in $actual){$rel=$file.FullName.Substring($folder.TrimEnd('\').Length+1).Replace('\','/');if(!$seen.ContainsKey($rel)){throw ('Archivo no incluido: '+$rel)}}
 Write-Host ('Integridad fuente OK: '+$seen.Count+' archivos')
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
 Write-Host 'Integridad scripts raiz OK.'
}
function Assert-Closed([string]$folder){
 $names=@('electron.exe','node.exe','jmc-native-core.exe','jmc-signal-engine.exe','jmc-vst3-host.exe','ffmpeg.exe','ffprobe.exe','python.exe','fluidsynth.exe')
 $running=@(Get-CimInstance Win32_Process -ErrorAction Stop|Where-Object {
  $_.ProcessId -ne $PID -and $_.Name -in $names -and (
   ($_.ExecutablePath -and ($_.ExecutablePath.StartsWith($folder+'\',[StringComparison]::OrdinalIgnoreCase) -or $_.ExecutablePath.StartsWith($base+'\',[StringComparison]::OrdinalIgnoreCase))) -or
   ($_.CommandLine -and ($_.CommandLine.IndexOf($folder+'\',[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf($base+'\',[StringComparison]::OrdinalIgnoreCase) -ge 0))
  )
 })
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
 $link=$shell.CreateShortcut($file);$link.TargetPath=$script:electron;$link.Arguments='"'+(Join-Path $script:target 'desktop')+'"';$link.WorkingDirectory=$script:target;$link.IconLocation=(Join-Path $script:target 'desktop\JMC-ATLAS-Beta-2.0.ico')+',0';$link.Description='JMC Studio ATLAS 3.5.4 - Estacion audiovisual profesional';$link.WindowStyle=1;$link.Save();$script:links+=@($file)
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
try {
 $lock=New-Object System.Threading.Mutex($false,'Local\JMCStudioAtlasSetup');try{$locked=$lock.WaitOne(0)}catch [System.Threading.AbandonedMutexException]{$locked=$true};if(!$locked){throw 'Ya hay otra instalacion/desinstalacion de ATLAS en curso.'}
 New-Item -ItemType Directory -Force -Path (Join-Path $base 'logs')|Out-Null
 # Setup logs live outside the mutable profile to allow hashing while the snapshot is taken.
 $setupLogs=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas-SetupLogs';New-Item -ItemType Directory -Force $setupLogs|Out-Null
 $runId=(Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N');$log=Join-Path $setupLogs ($runId+'-setup.log');Start-Transcript -Path $log|Out-Null;$transcript=$true
 $detailLog=Join-Path $setupLogs ($runId+'-detail.log');Set-Content -LiteralPath $detailLog -Value ('ATLAS '+$version+' '+(Get-Date -Format o)) -Encoding UTF8
 if(!(Test-Path -LiteralPath (Join-Path $source 'package.json'))){throw 'Extrae todos los archivos del ZIP antes de instalar.'}
 if(![Environment]::Is64BitOperatingSystem){throw 'Se requiere Windows x64 de 64 bits.'}
 if([Environment]::OSVersion.Version.Major -lt 10){throw 'Se requiere Windows 10 o Windows 11 x64.'}
 $envSummary=Get-EnvironmentSummary
 Write-Host ('Entorno Windows '+$envSummary.windowsVersion+' | ASIO='+$envSummary.asioDrivers+' | VC++x64='+$envSummary.vcRedistX64+' | Python='+$envSummary.pythonLauncherOr311)
 if(Test-Path $reg){
  $upgrade=$true;$oldReg=Get-ItemProperty -LiteralPath $reg
  $existing=[IO.Path]::GetFullPath([string]$oldReg.InstallLocation).TrimEnd('\')
  $oldMarker=Get-Content -LiteralPath (Join-Path $existing '.atlas-installed.json') -Raw|ConvertFrom-Json
  if($oldMarker.app -ne 'JMCStudioAtlas' -or $oldMarker.path -ine $existing -or ((Get-Item -LiteralPath $existing).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Instalacion anterior no reconocida. No se modifico nada.'}
  Assert-Closed $existing
 }

 Verify-Scripts
 Verify-Source
 if((Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw|ConvertFrom-Json).version -ne $version){throw 'Version de fuente inesperada.'}

 # Measure component sizes from precompiled payload for honest UI & disk check.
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

 $bgDark=[System.Drawing.Color]::FromArgb(14,18,24)
 $bgPanel=[System.Drawing.Color]::FromArgb(22,28,38)
 $fgMain=[System.Drawing.Color]::FromArgb(237,241,247)
 $fgMuted=[System.Drawing.Color]::FromArgb(158,172,189)
 $fgMint=[System.Drawing.Color]::FromArgb(82,217,199)
 $form=New-Object System.Windows.Forms.Form;$form.Text='Instalar JMC Studio ATLAS 3.5.4';$form.Icon=[System.Drawing.Icon]::new((Join-Path $source 'desktop\JMC-ATLAS-Beta-2.0.ico')); $form.Size=New-Object System.Drawing.Size(690,475);$form.StartPosition='CenterScreen';$form.FormBorderStyle='FixedDialog';$form.MaximizeBox=$false;$form.MinimizeBox=$false;$form.BackColor=$bgDark;$form.ForeColor=$fgMain
 $form.Font=New-Object System.Drawing.Font('Segoe UI',9.5)
 $title=New-Object System.Windows.Forms.Label;$title.Text='JMC STUDIO / ATLAS 3.5.4';$title.ForeColor=$fgMint;$title.Font=New-Object System.Drawing.Font('Segoe UI',17,[System.Drawing.FontStyle]::Bold);$title.SetBounds(20,12,630,34);$form.Controls.Add($title)
 $label=New-Object System.Windows.Forms.Label;$label.Text=$(if($upgrade){'Actualizar instalacion existente ('+[string]$oldMarker.version+' -> 3.5.4, se conservara respaldo SHA-256):'}else{'Carpeta de instalacion nueva y vacia:'});$label.ForeColor=$fgMain;$label.SetBounds(20,52,630,22);$form.Controls.Add($label)
 $defaultTarget=if(![string]::IsNullOrWhiteSpace($TargetDir)){$TargetDir}else{Join-Path $env:LOCALAPPDATA 'Programs\JMC Studio ATLAS'}
 $pathBox=New-Object System.Windows.Forms.TextBox;$pathBox.Text=$defaultTarget;$pathBox.BackColor=$bgPanel;$pathBox.ForeColor=$fgMain;$pathBox.BorderStyle='FixedSingle';$pathBox.SetBounds(20,76,505,28);$form.Controls.Add($pathBox)
 $browse=New-Object System.Windows.Forms.Button;$browse.Text='Examinar...';$browse.FlatStyle='Flat';$browse.BackColor=$bgPanel;$browse.ForeColor=$fgMain;$browse.SetBounds(535,74,118,30);$browse.Add_Click({$dialog=New-Object System.Windows.Forms.FolderBrowserDialog;$dialog.Description='Selecciona la carpeta o unidad (ej. D:\). Se creara JMC Studio ATLAS dentro.';$dialog.ShowNewFolderButton=$true;if($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){$sel=$dialog.SelectedPath;if($sel -match '^[A-Za-z]:\\?$'){$pathBox.Text=($sel.Substring(0,1).ToUpperInvariant()+':\JMC Studio ATLAS')}elseif((Split-Path -Leaf $sel) -ieq 'JMC Studio ATLAS'){$pathBox.Text=$sel}else{$pathBox.Text=Join-Path $sel 'JMC Studio ATLAS'}};$dialog.Dispose()});$form.Controls.Add($browse)
 if($upgrade){$pathBox.Text=$existing;$pathBox.ReadOnly=$true;$browse.Enabled=$false}

 $modeLabel=New-Object System.Windows.Forms.Label;$modeLabel.Text='Modalidad de instalacion:';$modeLabel.ForeColor=$fgMain;$modeLabel.SetBounds(20,114,220,22);$form.Controls.Add($modeLabel)
 $modeCombo=New-Object System.Windows.Forms.ComboBox;$modeCombo.DropDownStyle=[System.Windows.Forms.ComboBoxStyle]::DropDownList;$modeCombo.BackColor=$bgPanel;$modeCombo.ForeColor=$fgMain;$modeCombo.SetBounds(245,111,408,28)
 [void]$modeCombo.Items.Add("Completa (~$completeMb MiB) - Todos los motores nativos, VST3 y compatibilidad NVENC")
 [void]$modeCombo.Items.Add("Esencial (~$essentialMb MiB) - Nucleo indispensable offline sin extras opcionales")
 [void]$modeCombo.Items.Add("Personalizada - Seleccionar modulos opcionales")
 $modeCombo.SelectedIndex=$(if($Mode -eq 'Essential'){1}elseif($Mode -eq 'Custom'){2}else{0})
 $form.Controls.Add($modeCombo)

 $chkCompat=New-Object System.Windows.Forms.CheckBox;$chkCompat.Text="Motor alternativo FFmpeg 8.0.1 para NVIDIA GTX Pascal NVENC API 13.0 (~$compatMb MiB)";$chkCompat.ForeColor=$fgMain;$chkCompat.Checked=[bool]$selectedSet['CompatNVENC'];$chkCompat.SetBounds(32,148,620,24);$form.Controls.Add($chkCompat)
 $chkVst=New-Object System.Windows.Forms.CheckBox;$chkVst.Text="Plugins VST3/VSTi de referencia JMC MIT (ChannelFX + PolySynth) (~$refVstMb MiB)";$chkVst.ForeColor=$fgMain;$chkVst.Checked=[bool]$selectedSet['ReferenceVST3'];$chkVst.SetBounds(32,174,620,24);$form.Controls.Add($chkVst)
 $chkSmart=New-Object System.Windows.Forms.CheckBox;$chkSmart.Text='Herramientas locales Smart Engine / Configuracion IA y Diagnostico';$chkSmart.ForeColor=$fgMain;$chkSmart.Checked=[bool]$selectedSet['SmartTools'];$chkSmart.SetBounds(32,200,620,24);$form.Controls.Add($chkSmart)

 $syncModeUi={
  if($modeCombo.SelectedIndex -eq 0){$chkCompat.Checked=$true;$chkVst.Checked=$true;$chkSmart.Checked=$true;$chkCompat.Enabled=$false;$chkVst.Enabled=$false;$chkSmart.Enabled=$false}
  elseif($modeCombo.SelectedIndex -eq 1){$chkCompat.Checked=$false;$chkVst.Checked=$false;$chkSmart.Checked=$false;$chkCompat.Enabled=$false;$chkVst.Enabled=$false;$chkSmart.Enabled=$false}
  else{$chkCompat.Enabled=$true;$chkVst.Enabled=$true;$chkSmart.Enabled=$true}
 }
 &$syncModeUi
 $modeCombo.Add_SelectedIndexChanged($syncModeUi)

 $desk=New-Object System.Windows.Forms.CheckBox;$desk.Text='Crear acceso directo en el escritorio';$desk.ForeColor=$fgMain;$desk.Checked=$true;$desk.SetBounds(20,236,620,24);$form.Controls.Add($desk)
 $menu=New-Object System.Windows.Forms.CheckBox;$menu.Text='Crear acceso directo en el menu Inicio';$menu.ForeColor=$fgMain;$menu.Checked=$true;$menu.SetBounds(20,262,620,24);$form.Controls.Add($menu)
 $sysInfo=New-Object System.Windows.Forms.Label;$sysInfo.Text=('Sistema detectado: Windows '+$envSummary.windowsVersion+' x64 | Libre unidad local: '+[Math]::Floor((Get-AtlasFreeDiskBytes $env:LOCALAPPDATA)/1MB)+' MiB | ASIO registrados: '+$envSummary.asioDrivers);$sysInfo.ForeColor=$fgMint;$sysInfo.SetBounds(20,294,635,22);$form.Controls.Add($sysInfo)
 $note=New-Object System.Windows.Forms.Label;$note.Text='Distribucion 100% precompilada y autonoma. No requiere compiladores, Node, Go ni internet. Respalda el perfil y conserva todos tus proyectos.';$note.ForeColor=$fgMuted;$note.SetBounds(20,320,635,40);$form.Controls.Add($note)
 $ok=New-Object System.Windows.Forms.Button;$ok.Text=$(if($upgrade){'Actualizar'}else{'Instalar'});$ok.FlatStyle='Flat';$ok.BackColor=$fgMint;$ok.ForeColor=$bgDark;$ok.Font=New-Object System.Drawing.Font('Segoe UI',9.5,[System.Drawing.FontStyle]::Bold);$ok.DialogResult=[System.Windows.Forms.DialogResult]::OK;$ok.SetBounds(435,380,105,34);$form.Controls.Add($ok);$form.AcceptButton=$ok
 $cancel=New-Object System.Windows.Forms.Button;$cancel.Text='Cancelar';$cancel.FlatStyle='Flat';$cancel.BackColor=$bgPanel;$cancel.ForeColor=$fgMain;$cancel.DialogResult=[System.Windows.Forms.DialogResult]::Cancel;$cancel.SetBounds(550,380,105,34);$form.Controls.Add($cancel);$form.CancelButton=$cancel

 if(!$Silent){
  if($form.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK){Write-Host 'Instalacion cancelada por el usuario. No se instalo ATLAS.';exit 0}
  $Mode=$(if($modeCombo.SelectedIndex -eq 1){'Essential'}elseif($modeCombo.SelectedIndex -eq 2){'Custom'}else{'Complete'})
  $selectedSet=@{}
  if($chkCompat.Checked){$selectedSet['CompatNVENC']=$true}
  if($chkVst.Checked){$selectedSet['ReferenceVST3']=$true}
  if($chkSmart.Checked){$selectedSet['SmartTools']=$true}
 }
 $rawPath=$pathBox.Text;$makeDesk=$desk.Checked;$makeMenu=$menu.Checked;$form.Dispose()
 $phase='resolve_target'
 $resolved=Resolve-AtlasTargetPath $rawPath
 $target=$resolved.Target
 $parent=$resolved.Parent
 $activeComponents=@($selectedSet.Keys|Sort-Object)
 Write-Host ('Modalidad: '+$Mode+' | Componentes opcionales: '+$(if($activeComponents.Count){$activeComponents -join ','}else{'ninguno'}))
 Write-Host ('Destino normalizado: '+$target+' (padre: '+$parent+')')
 Add-Content -LiteralPath $detailLog -Value ('Target='+$target+' Parent='+$parent+' Drive='+$resolved.DriveRoot) -Encoding UTF8

 $phase='validate_target'
 $sourceFull=[IO.Path]::GetFullPath($source).TrimEnd('\');$baseFull=[IO.Path]::GetFullPath($base).TrimEnd('\')
 foreach($protected in @($sourceFull,$baseFull,[IO.Path]::GetFullPath($env:windir).TrimEnd('\'),[IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\'))){if($target -ieq $protected -or $target.StartsWith($protected+'\',[StringComparison]::OrdinalIgnoreCase) -or $protected.StartsWith($target+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Elige una carpeta exclusiva del programa, fuera de los archivos descargados, Windows y los datos de usuario.'}}
 if($upgrade -and $target -ine $existing){throw 'La ruta registrada cambio.'}
 if(!$upgrade -and (Test-Path -LiteralPath $target)){$item=Get-Item -LiteralPath $target -Force;if(!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or @(Get-ChildItem -LiteralPath $target -Force).Count -gt 0){throw 'La carpeta elegida debe estar vacia y no ser un enlace.'}}
 $phase='ensure_parent'
 if(!(Test-Path -LiteralPath $parent -PathType Container)){New-Item -ItemType Directory -Force -Path $parent|Out-Null}

 $phase='disk_preflight'
 # Disk space preflight before staging or mutating existing installation.
 $profileBackupBytes=if($upgrade){(Get-AtlasFolderSize $base)+(Get-AtlasFolderSize $target)}else{[int64]0}
 $requiredTargetBytes=$totalPayloadBytes + $profileBackupBytes + (128MB)
 Assert-AtlasFreeDiskSpace $parent $requiredTargetBytes 'Instalacion y respaldo de ATLAS'
 if($upgrade -and ([IO.Path]::GetPathRoot($parent) -ine [IO.Path]::GetPathRoot($baseFull))){
  Assert-AtlasFreeDiskSpace $baseFull ((Get-AtlasFolderSize $base)+(64MB)) 'Datos de usuario ATLAS'
 }

 $phase='stage_copy'
 if($upgrade -and (Test-Path -LiteralPath (Join-Path $base 'ffmpeg-config.json'))){$oldFF=[IO.File]::ReadAllBytes((Join-Path $base 'ffmpeg-config.json'))}else{$oldFF=$null}
 $build=Get-Content -LiteralPath (Join-Path $source 'build-info.json') -Raw|ConvertFrom-Json
 if($build.version -ne $version -or !$build.precompiled -or $build.platform -ne 'windows-x64' -or $build.commit -notmatch '^[a-f0-9]{40}$'){throw 'Payload precompilado o commit invalido.'}
 Write-Host ('Commit: '+$build.commit);Add-Content -LiteralPath $detailLog -Value ('Commit: '+$build.commit)
 $stage=Join-Path $parent ('.atlas-install-'+[guid]::NewGuid().ToString('N'));New-Item -ItemType Directory -Path $stage|Out-Null
 Write-Host 'Copiando distribucion precompilada...'
 Copy-Tree $source $stage
 Verify-Source $stage

 # Prune unselected optional modules AFTER full SHA-256 staging verification.
 if(!$selectedSet['CompatNVENC']){
  $compatDir=Join-Path $stage 'runtime\ffmpeg-8.0.1'
  if(Test-Path -LiteralPath $compatDir){Remove-Item -LiteralPath $compatDir -Recurse -Force}
 }
 if(!$selectedSet['ReferenceVST3']){
  $vstBundleDir=Join-Path $stage 'native\vst3\bundles'
  if(Test-Path -LiteralPath $vstBundleDir){Remove-Item -LiteralPath $vstBundleDir -Recurse -Force}
 }
 if(!$selectedSet['SmartTools']){
  foreach($relTool in @('Configurar_Musica_ATLAS.cmd','scripts\MusicConfig.ps1')){
   $pTool=Join-Path $stage $relTool
   if(Test-Path -LiteralPath $pTool){Remove-Item -LiteralPath $pTool -Force}
  }
 }
 if(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'Restaurar_Beta_Anterior.cmd')){
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Restaurar_Beta_Anterior.cmd') -Destination (Join-Path $stage 'Restaurar_Beta_Anterior.cmd') -Force
 }

 $requiredCore=@('dist\index.html','runtime\electron\electron.exe','runtime\ffmpeg-8.1.2\bin\ffmpeg.exe','runtime\ffmpeg-8.1.2\bin\ffprobe.exe','native\bin\jmc-native-core.exe')
 foreach($rel in $requiredCore){if(!(Test-Path -LiteralPath (Join-Path $stage $rel) -PathType Leaf)){throw ('Falta componente esencial: '+$rel)}}
 Run-Logged (Join-Path $stage 'native\bin\jmc-native-core.exe') @('diagnose')
 if(Test-Path -LiteralPath (Join-Path $stage 'native\bin\jmc-signal-engine.exe')){
  Run-Logged (Join-Path $stage 'native\bin\jmc-signal-engine.exe') @('enumerate')
 }
 if(Test-Path -LiteralPath (Join-Path $stage 'native\bin\jmc-vst3-host.exe')){
  Run-Logged (Join-Path $stage 'native\bin\jmc-vst3-host.exe') @('--version')
 }
 Run-Logged (Join-Path $stage 'runtime\ffmpeg-8.1.2\bin\ffmpeg.exe') @('-version')
 if($selectedSet['CompatNVENC']){
  if(!(Test-Path -LiteralPath (Join-Path $stage 'runtime\ffmpeg-8.0.1\bin\ffmpeg.exe') -PathType Leaf)){throw 'Falta runtime\ffmpeg-8.0.1\bin\ffmpeg.exe'}
  Run-Logged (Join-Path $stage 'runtime\ffmpeg-8.0.1\bin\ffmpeg.exe') @('-version')
 }
 $script:electron=Join-Path $target 'runtime\electron\electron.exe'
 # Marker controls uninstall and records installed modality & components.
 @{app='JMCStudioAtlas';version=$version;commit=$build.commit;release=$version;mode=$Mode;components=$activeComponents;path=$target;installedAt=(Get-Date -Format o);desktop=$makeDesk;startMenu=$makeMenu}|ConvertTo-Json -Depth 4|Set-Content -LiteralPath (Join-Path $stage '.atlas-installed.json') -Encoding UTF8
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
  @{target=$target;previous=(Join-Path $backup 'program');previousVersion=[string]$oldMarker.version;registry=$savedReg;backup=$backup}|ConvertTo-Json -Depth 5|Set-Content -LiteralPath (Join-Path $backup 'restore.json') -Encoding UTF8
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
 $values=@{DisplayName='JMC Studio ATLAS 3.5.4';DisplayVersion='3.5.4';Publisher='JMC Studio';InstallLocation=$target;DisplayIcon=(Join-Path $target 'desktop\JMC-ATLAS-Beta-2.0.ico');UninstallString=$uninstallCommand;NoModify=1;NoRepair=1}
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
 $open=[System.Windows.Forms.MessageBox]::Show("Instalacion completada ($Mode).`n`n$target`n`nAbrir JMC Studio ATLAS ahora?",'JMC Studio ATLAS',[System.Windows.Forms.MessageBoxButtons]::YesNo,[System.Windows.Forms.MessageBoxIcon]::Information)
 if($open -eq [System.Windows.Forms.DialogResult]::Yes){try{Start-Process -FilePath $script:electron -ArgumentList ('"'+(Join-Path $target 'desktop')+'"') -WorkingDirectory $target}catch{Notify ('Instalado, pero no se pudo abrir: '+$_.Exception.Message)}}
 exit 0
} catch {
 $msg=$_.Exception.Message
 $lineNo=$_.InvocationInfo.ScriptLineNumber
 $stack=$_.ScriptStackTrace
 Write-Host ('ERROR ['+$phase+' L'+$lineNo+']: '+$msg) -ForegroundColor Red
 if($detailLog){Add-Content -LiteralPath $detailLog -Value ("ERROR phase=$phase line=$lineNo target=$target`n"+($_|Out-String)+"`nSTACK:`n"+$stack) -Encoding UTF8 -ErrorAction SilentlyContinue}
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
