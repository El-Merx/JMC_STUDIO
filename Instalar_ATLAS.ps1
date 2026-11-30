# Windows PowerShell 5.1, per-user installation. No global policy changes.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$version='3.0.1'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$source=Join-Path $PSScriptRoot 'JMC_Studio_ATLAS'
$reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas'
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas'
$stage=$null; $installed=$false; $upgrade=$false; $oldMoved=$false; $backup=$null; $oldReg=$null; $oldFF=$null; $oldPointer=$null; $pointerChanged=$false; $committed=$false; $registered=$false; $links=@(); $linkBackup=@{}; $lock=$null; $locked=$false; $transcript=$false; $detailLog=$null
function Notify([string]$message,[string]$title='JMC Studio ATLAS') { [void][System.Windows.Forms.MessageBox]::Show($message,$title) }
function Run-Logged([string]$exe,[string[]]$arguments) {
 $label=$exe+' '+($arguments -join ' '); Write-Host $label
 if($detailLog){Add-Content -LiteralPath $detailLog -Value $label -Encoding UTF8}
 $previousPreference=$ErrorActionPreference
 try{$ErrorActionPreference='Continue'; & $exe @arguments 2>&1 | ForEach-Object { $line=$_.ToString(); Write-Host $line; if($detailLog){Add-Content -LiteralPath $detailLog -Value $line -Encoding UTF8} }; $code=$LASTEXITCODE}finally{$ErrorActionPreference=$previousPreference}
 if($code -ne 0){throw ('Comando fallo con codigo '+$code+': '+$label)}
}
function Run-Npm([string[]]$arguments){Run-Logged $script:npm $arguments}
function Verify-Source {
 $inventory=Join-Path $PSScriptRoot 'SHA256_FUENTE.txt'
 if(!(Test-Path -LiteralPath $inventory)){throw 'Falta el manifiesto de integridad.'}
 $seen=@{}
 foreach($line in Get-Content -LiteralPath $inventory){
  if($line -notmatch '^([a-fA-F0-9]{64})  (.+)$'){throw 'Manifiesto invalido.'}
  $expected=$Matches[1];$rel=$Matches[2];if($rel -match '(^|/)[.][.]?(/|$)' -or $rel -match '[:\\]' -or $rel.StartsWith('/')){throw 'Ruta invalida en manifiesto.'}
  $file=Join-Path $source ($rel.Replace('/','\'))
  if($seen.ContainsKey($rel) -or !(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ine $expected){throw ('Archivo ausente o alterado: '+$rel)}
  $seen[$rel]=$true
 }
 $actual=@(Get-ChildItem -LiteralPath $source -Recurse -File -Force)
 foreach($file in $actual){$rel=$file.FullName.Substring($source.TrimEnd('\').Length+1).Replace('\','/');if(!$seen.ContainsKey($rel)){throw ('Archivo no incluido: '+$rel)}}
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
function Ensure-Node {
 $cmd=Get-Command node.exe -ErrorAction SilentlyContinue
 if($cmd -and (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $cmd.Source) 'npm.cmd'))){
  & $cmd.Source -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(process.platform==='win32'&&process.arch==='x64'&&((a===20&&b>=19)||(a===22&&b>=12)||a>22)?0:1)"
  if($LASTEXITCODE -eq 0){$env:Path=(Split-Path -Parent $cmd.Source)+';'+$env:Path;return $cmd.Source}
 }
 if(!( [Environment]::Is64BitOperatingSystem )){throw 'Se requiere Windows x64.'}
 $nv='22.16.0';$name="node-v$nv-win-x64";$dest=Join-Path $base "build-runtime\$name";$exe=Join-Path $dest 'node.exe'
 if(!(Test-Path -LiteralPath $exe) -or !(Test-Path -LiteralPath (Join-Path $dest 'npm.cmd'))){
  $tmp=Join-Path $env:TEMP ('jmc-node-'+[guid]::NewGuid().ToString('N'));New-Item -ItemType Directory -Path $tmp|Out-Null
  try{
   $url="https://nodejs.org/dist/v$nv";$asset="$name.zip";$sum=Join-Path $tmp 'SHASUMS256.txt';$zip=Join-Path $tmp $asset
   Invoke-WebRequest -UseBasicParsing -Uri "$url/SHASUMS256.txt" -OutFile $sum
   $line=@(Get-Content -LiteralPath $sum|Where-Object {$_ -match ('^[a-fA-F0-9]{64}\s+\*?'+[regex]::Escape($asset)+'$')})
   if($line.Count -ne 1){throw 'No se encontro hash oficial de Node.'}
   Invoke-WebRequest -UseBasicParsing -Uri "$url/$asset" -OutFile $zip
   if((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ine ($line[0] -split '\s+')[0]){throw 'Hash de Node incorrecto.'}
   Expand-Archive -LiteralPath $zip -DestinationPath $tmp
   New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest)|Out-Null
   if(Test-Path -LiteralPath $dest){throw 'Runtime de compilacion incompleto. No se sobrescribio.'}
   Move-Item -LiteralPath (Join-Path $tmp $name) -Destination $dest
  }finally{Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue}
 }
 $env:Path=$dest+';'+$env:Path
 return $exe
}
function Check-Build {
 Run-Npm @('run','test');Run-Npm @('run','lint');Run-Npm @('run','verify:build')
}

function New-AtlasLink([string]$folder) {
 $file=Join-Path $folder 'JMC Studio ATLAS.lnk'
 $shell=New-Object -ComObject WScript.Shell
 if(Test-Path -LiteralPath $file){$old=$shell.CreateShortcut($file);if($old.Description -notlike 'JMC Studio ATLAS*'){throw ('Existe un acceso directo ajeno: '+$file)};$script:linkBackup[$file]=[IO.File]::ReadAllBytes($file)}
 $link=$shell.CreateShortcut($file);$link.TargetPath=$script:electron;$link.Arguments='"'+(Join-Path $script:target 'desktop')+'"';$link.WorkingDirectory=$script:target;$link.IconLocation=(Join-Path $script:target 'desktop\JMC-ATLAS-Beta-2.0.ico')+',0';$link.Description='JMC Studio ATLAS Beta 3.0.1 - Estudio audiovisual multipista';$link.WindowStyle=1;$link.Save();$script:links+=@($file)
 $check=$shell.CreateShortcut($file);if($check.TargetPath -ne $script:electron -or $check.Arguments -ne $link.Arguments -or $check.IconLocation -ne $link.IconLocation){throw ('No se pudo verificar '+$file)}
}
try {
 $lock=New-Object System.Threading.Mutex($false,'Local\JMCStudioAtlasSetup');try{$locked=$lock.WaitOne(0)}catch [System.Threading.AbandonedMutexException]{$locked=$true};if(!$locked){throw 'Ya hay otra instalacion/desinstalacion de ATLAS en curso.'}
 New-Item -ItemType Directory -Force -Path (Join-Path $base 'logs')|Out-Null
 $log=Join-Path $base 'logs\setup-atlas.log';Start-Transcript -Path $log -Force|Out-Null;$transcript=$true
 $detailLog=Join-Path $base 'logs\setup-atlas-detail.log';Set-Content -LiteralPath $detailLog -Value ('ATLAS '+$version+' '+(Get-Date -Format o)) -Encoding UTF8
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
 $form=New-Object System.Windows.Forms.Form;$form.Text='Instalar JMC Studio ATLAS Beta 3.0.1';$form.Icon=[System.Drawing.Icon]::new((Join-Path $source 'desktop\JMC-ATLAS-Beta-2.0.ico')); $form.Size=New-Object System.Drawing.Size(660,326);$form.StartPosition='CenterScreen';$form.FormBorderStyle='FixedDialog';$form.MaximizeBox=$false;$form.MinimizeBox=$false
 $form.Font=New-Object System.Drawing.Font('Segoe UI',10)
 $title=New-Object System.Windows.Forms.Label;$title.Text='JMC STUDIO / ATLAS BETA 3.0.1';$title.Font=New-Object System.Drawing.Font('Segoe UI',18,[System.Drawing.FontStyle]::Bold);$title.SetBounds(18,14,600,38);$form.Controls.Add($title)
 $label=New-Object System.Windows.Forms.Label;$label.Text=$(if($upgrade){'Actualizar instalacion existente (se conservara un respaldo):'}else{'Carpeta de instalacion nueva y vacia:'});$label.SetBounds(20,62,610,25);$form.Controls.Add($label)
 $pathBox=New-Object System.Windows.Forms.TextBox;$pathBox.Text=Join-Path $env:LOCALAPPDATA 'Programs\JMC Studio ATLAS';$pathBox.SetBounds(20,91,475,28);$form.Controls.Add($pathBox)
 $browse=New-Object System.Windows.Forms.Button;$browse.Text='Examinar...';$browse.SetBounds(505,89,118,30);$browse.Add_Click({$dialog=New-Object System.Windows.Forms.FolderBrowserDialog;$dialog.Description='Selecciona la carpeta PADRE. Se creara JMC Studio ATLAS dentro.';$dialog.ShowNewFolderButton=$true;if($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){if((Split-Path -Leaf $dialog.SelectedPath) -eq 'JMC Studio ATLAS'){$pathBox.Text=$dialog.SelectedPath}else{$pathBox.Text=Join-Path $dialog.SelectedPath 'JMC Studio ATLAS'}};$dialog.Dispose()});$form.Controls.Add($browse)
 if($upgrade){$pathBox.Text=$existing;$pathBox.ReadOnly=$true;$browse.Enabled=$false}
 $desk=New-Object System.Windows.Forms.CheckBox;$desk.Text='Crear acceso directo en el escritorio';$desk.Checked=$true;$desk.SetBounds(20,132,590,28);$form.Controls.Add($desk)
 $menu=New-Object System.Windows.Forms.CheckBox;$menu.Text='Crear acceso directo en el menu Inicio';$menu.Checked=$true;$menu.SetBounds(20,162,590,28);$form.Controls.Add($menu)
 $note=New-Object System.Windows.Forms.Label;$note.Text='Instala dependencias automaticamente si faltan. Requiere Internet cuando no hay runtime/cache. Conserva perfil y proyectos. Beta de validacion.';$note.SetBounds(20,198,600,43);$form.Controls.Add($note)
 $ok=New-Object System.Windows.Forms.Button;$ok.Text=$(if($upgrade){'Actualizar'}else{'Instalar'});$ok.DialogResult=[System.Windows.Forms.DialogResult]::OK;$ok.SetBounds(415,247,100,32);$form.Controls.Add($ok);$form.AcceptButton=$ok
 $cancel=New-Object System.Windows.Forms.Button;$cancel.Text='Cancelar';$cancel.DialogResult=[System.Windows.Forms.DialogResult]::Cancel;$cancel.SetBounds(525,247,100,32);$form.Controls.Add($cancel);$form.CancelButton=$cancel
 if($form.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK){Write-Host "Instalacion cancelada por el usuario. No se instalo ATLAS.";exit 0}
 $target=[IO.Path]::GetFullPath($pathBox.Text.Trim()).TrimEnd('\');$makeDesk=$desk.Checked;$makeMenu=$menu.Checked;$form.Dispose()
 if($target -notmatch '^[A-Za-z]:\\.+' -or $target -match '[%&!^|<>"\r\n]'){throw 'Usa una ruta local valida en una unidad de Windows. No uses caracteres especiales de CMD.'}
 $sourceFull=[IO.Path]::GetFullPath($source).TrimEnd('\');$baseFull=[IO.Path]::GetFullPath($base).TrimEnd('\')
 foreach($protected in @($sourceFull,$baseFull,[IO.Path]::GetFullPath($env:windir).TrimEnd('\'),[IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\'))){if($target -ieq $protected -or $target.StartsWith($protected+'\',[StringComparison]::OrdinalIgnoreCase) -or $protected.StartsWith($target+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Elige una carpeta exclusiva del programa, fuera de los archivos descargados, Windows y los datos de usuario.'}}
 if($upgrade -and $target -ine $existing){throw 'La ruta registrada cambio.'}
 if(!$upgrade -and (Test-Path -LiteralPath $target)){$item=Get-Item -LiteralPath $target -Force;if(!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or @(Get-ChildItem -LiteralPath $target -Force).Count -gt 0){throw 'La carpeta elegida debe estar vacia y no ser un enlace.'}}
 $parent=Split-Path -Parent $target;New-Item -ItemType Directory -Force -Path $parent|Out-Null
 if($upgrade -and (Test-Path -LiteralPath (Join-Path $base 'ffmpeg-config.json'))){$oldFF=[IO.File]::ReadAllBytes((Join-Path $base 'ffmpeg-config.json'))}else{$oldFF=$null}
 $env:NODE_ENV='development';$env:npm_config_offline='false';$node=Ensure-Node;$script:npm=Join-Path (Split-Path -Parent $node) 'npm.cmd'
 if(!(Test-Path -LiteralPath $script:npm)){throw 'npm no disponible en runtime de compilacion.'}
 # Node y arquitectura ya comprobados antes de iniciar el asistente.
 $stage=Join-Path $parent ('.atlas-install-'+[guid]::NewGuid().ToString('N'));New-Item -ItemType Directory -Path $stage|Out-Null
 Write-Host '[1/5] Copiando la fuente limpia...' -ForegroundColor Cyan
 Get-ChildItem -LiteralPath $source -Force | Where-Object {$_.Name -notin @('node_modules','dist','.git','.atlas-installed.json')} | ForEach-Object {Copy-Item -LiteralPath $_.FullName -Destination $stage -Recurse -Force}
 Push-Location $stage
 try {
  Write-Host '[2/5] Preparando FFmpeg y dependencias...' -ForegroundColor Cyan
  $psExe=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  Run-Logged $psExe @('-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',(Join-Path $stage 'scripts\Preparar_FFmpeg.ps1'))
  $reused=$false
  if($upgrade -and (Test-Path -LiteralPath (Join-Path $target 'node_modules')) -and (Test-Path -LiteralPath (Join-Path $target 'package-lock.json')) -and (Get-FileHash -LiteralPath (Join-Path $target 'package-lock.json')).Hash -eq (Get-FileHash -LiteralPath (Join-Path $stage 'package-lock.json')).Hash){
   try {Write-Host 'Reutilizando dependencias de Beta 2.0 (lockfile identico).';Copy-Tree (Join-Path $target 'node_modules') (Join-Path $stage 'node_modules');Check-Build;$reused=$true} catch {Write-Warning ('Dependencias reutilizadas no superaron validacion: '+$_.Exception.Message)}
  }
  if(!$reused){
   if(Test-Path -LiteralPath (Join-Path $stage 'node_modules')){Remove-Item -LiteralPath (Join-Path $stage 'node_modules') -Recurse -Force}
   try{Run-Npm @('ci','--no-audit','--no-fund','--prefer-offline','--offline=false','--registry=https://registry.npmjs.org/','--fetch-retries=2','--fetch-timeout=60000','--include=dev')}catch{
    Write-Warning 'Primer intento fallo. Reintentando con cache nueva y registro oficial.'
    $freshCache=Join-Path $base ('npm-cache-'+[guid]::NewGuid().ToString('N'))
    Run-Npm @('ci','--no-audit','--no-fund','--prefer-online','--offline=false','--registry=https://registry.npmjs.org/','--cache',$freshCache,'--fetch-retries=2','--fetch-timeout=60000','--include=dev')
   }
   Check-Build
  }
  Write-Host '[3/5] Pruebas, TypeScript y dos compilaciones reproducibles...' -ForegroundColor Cyan
  Run-Logged $node @('scripts/verify-audio-assets.mjs')
  if(!(Test-Path -LiteralPath (Join-Path $stage 'dist\index.html'))){throw 'La compilacion no produjo dist/index.html.'}
  Write-Host '[4/5] Preparando Electron...' -ForegroundColor Cyan
  $script:electron=& (Join-Path $stage 'scripts\EnsureElectron.ps1')
  if(!(Test-Path -LiteralPath $script:electron -PathType Leaf)){throw 'Electron no esta disponible.'}
  Run-Logged (Join-Path $stage 'native\bin\jmc-native-core.exe') @('diagnose')
 } finally {Pop-Location}
 # Marker controls uninstall. Do not remove any other folder.
 @{app='JMCStudioAtlas';version=$version;release='Beta 3.0.1 Native Engine';path=$target;installedAt=(Get-Date -Format o);desktop=$makeDesk;startMenu=$makeMenu}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $stage '.atlas-installed.json') -Encoding UTF8
 if($upgrade){
  Assert-Closed $target
  $backup=Join-Path $parent ('.atlas-backup-'+(Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8))
  New-Item -ItemType Directory -Path $backup|Out-Null
  $snapshot=Join-Path $backup 'data-snapshot';New-Item -ItemType Directory -Path $snapshot|Out-Null
  if(Test-Path -LiteralPath (Join-Path $base 'Profile')){Copy-Tree (Join-Path $base 'Profile') (Join-Path $snapshot 'Profile')}
  Get-ChildItem -LiteralPath $base -File -Filter '*.json' | ForEach-Object {Copy-Item -LiteralPath $_.FullName -Destination $snapshot}
  if($null -ne $oldFF){[IO.File]::WriteAllBytes((Join-Path $snapshot 'ffmpeg-config.json'),$oldFF)}
  $savedReg=@{};foreach($key in @('DisplayName','DisplayVersion','Publisher','InstallLocation','DisplayIcon','UninstallString','NoModify','NoRepair')){if($null -ne $oldReg.$key){$savedReg[$key]=$oldReg.$key}}
  @{target=$target;previous=(Join-Path $backup 'program');registry=$savedReg;backup=$backup}|ConvertTo-Json -Depth 5|Set-Content -LiteralPath (Join-Path $backup 'restore.json') -Encoding UTF8
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Restaurar_Beta_Anterior.ps1') -Destination (Join-Path $backup 'Restaurar_Beta_Anterior.ps1')
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Restaurar_Beta_Anterior.cmd') -Destination (Join-Path $backup 'Restaurar_Beta_Anterior.cmd')
  $pointer=Join-Path $base 'ultimo-respaldo.txt'
  if(Test-Path -LiteralPath $pointer){$oldPointer=[IO.File]::ReadAllBytes($pointer)}
  Set-Content -LiteralPath $pointer -Value $backup -Encoding UTF8;$pointerChanged=$true
  Assert-Closed $target
  Move-Item -LiteralPath $target -Destination (Join-Path $backup 'program');$oldMoved=$true
 }elseif(Test-Path -LiteralPath $target){if(@(Get-ChildItem -LiteralPath $target -Force).Count -ne 0){throw 'La carpeta destino cambio durante la instalacion.'};Remove-Item -LiteralPath $target}
 Move-Item -LiteralPath $stage -Destination $target;$stage=$null;$installed=$true
 Write-Host '[5/5] Registrando instalacion y accesos directos...' -ForegroundColor Cyan
 New-Item -Path $reg -Force|Out-Null;$registered=$true
 $ps=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe';$uninstall=Join-Path $target 'scripts\Uninstall.ps1'
 $uninstallCommand='"'+$ps+'" -NoProfile -ExecutionPolicy Bypass -File "'+$uninstall+'"'
 $values=@{DisplayName='JMC Studio ATLAS Beta 3.0.1';DisplayVersion='Beta 3.0.1';Publisher='JMC Studio';InstallLocation=$target;DisplayIcon=(Join-Path $target 'desktop\JMC-ATLAS-Beta-2.0.ico');UninstallString=$uninstallCommand;NoModify=1;NoRepair=1}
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
 Write-Host 'Compilacion y validacion del instalador completadas.'
 Write-Host ('ATLAS instalado en '+$target) -ForegroundColor Green
 $repair=[System.Windows.Forms.MessageBox]::Show('Preparar compatibilidad NVIDIA NVENC ahora? La descarga opcional se verificara y no cambiara FFmpeg principal ni los controladores.','JMC Studio - NVENC','YesNo','Question')
 if($repair -eq [System.Windows.Forms.DialogResult]::Yes){try{& $ps -NoProfile -STA -ExecutionPolicy Bypass -File (Join-Path $target 'scripts\Reparar_NVENC.ps1');if($LASTEXITCODE -ne 0){Write-Warning 'NVENC de compatibilidad no disponible. QSV y CPU permanecen operativos.'}}catch{Write-Warning $_.Exception.Message}}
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
 Notify ("No se completo la instalacion.`n$msg`n`nRegistro: $base\logs\setup-atlas-detail.log")
 exit 1
} finally {
 if($stage -and (Test-Path -LiteralPath $stage)){Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue}
 if($transcript){Stop-Transcript|Out-Null};if($locked){$lock.ReleaseMutex()};if($lock){$lock.Dispose()}
}
