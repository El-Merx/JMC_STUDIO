param([switch]$Silent)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
$root=[IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)).TrimEnd('\')
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas'
$reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas'
$lock=New-Object System.Threading.Mutex($false,'Local\JMCStudioAtlasSetup');$locked=$false
try {
 try{$locked=$lock.WaitOne(0)}catch [System.Threading.AbandonedMutexException]{$locked=$true};if(!$locked){throw 'Hay otra instalacion o desinstalacion en curso.'}
 $marker=Get-Content -LiteralPath (Join-Path $root '.atlas-installed.json') -Raw|ConvertFrom-Json
 $entry=Get-ItemProperty -LiteralPath $reg
 if($marker.app -ne 'JMCStudioAtlas' -or $marker.path -ine $root -or $entry.InstallLocation -ine $root -or ((Get-Item -LiteralPath $root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'La ruta no coincide con una instalacion ATLAS registrada. No se borro nada.'}
 $names=@('electron.exe','node.exe','jmc-native-core.exe','jmc-signal-engine.exe','jmc-vst3-host.exe','ffmpeg.exe','ffprobe.exe','python.exe','fluidsynth.exe')
 $running=@(Get-CimInstance Win32_Process -ErrorAction Stop|Where-Object {
  $_.ProcessId -ne $PID -and $_.Name -in $names -and (
   ($_.ExecutablePath -and ($_.ExecutablePath.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase) -or $_.ExecutablePath.StartsWith($base+'\',[StringComparison]::OrdinalIgnoreCase))) -or
   ($_.CommandLine -and ($_.CommandLine.IndexOf($root,[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf($base,[StringComparison]::OrdinalIgnoreCase) -ge 0))
  )
 })
 if($running.Count -gt 0){throw 'Cierra ATLAS y espera a que terminen los procesos musicales. No se ha detenido ningun programa ajeno.'}
 if(!$Silent){
  if([System.Windows.Forms.MessageBox]::Show("Eliminar el programa instalado en:`n$root`n`nSe conservan los proyectos, preferencias, bibliotecas y modelos en AppData. No guardes archivos personales dentro de la carpeta del programa.",'Desinstalar JMC Studio ATLAS',[System.Windows.Forms.MessageBoxButtons]::YesNo,[System.Windows.Forms.MessageBoxIcon]::Question) -ne [System.Windows.Forms.DialogResult]::Yes){exit 0}
 }
 $shell=New-Object -ComObject WScript.Shell
 foreach($folder in @($shell.SpecialFolders.Item('Desktop'),$shell.SpecialFolders.Item('Programs'))){$file=Join-Path $folder 'JMC Studio ATLAS.lnk';if(Test-Path -LiteralPath $file){$link=$shell.CreateShortcut($file);if($link.Arguments.Trim('"') -ieq (Join-Path $root 'desktop')){Remove-Item -LiteralPath $file -Force}}}
 Set-Location -LiteralPath $env:TEMP
 Remove-Item -LiteralPath $root -Recurse -Force
 Remove-Item -LiteralPath $reg -Force
 Write-Host ('ATLAS desinstalado de '+$root+'. Datos conservados en '+$base)
 if(!$Silent){[void][System.Windows.Forms.MessageBox]::Show('ATLAS desinstalado. Los datos, proyectos y modelos musicales se conservaron.','JMC Studio ATLAS')}
 exit 0
}catch{
 Write-Host ('ERROR desinstalando: '+$_.Exception.Message)
 if(!$Silent){[void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message,'No se pudo desinstalar ATLAS')}
 exit 1
}finally{if($locked){$lock.ReleaseMutex()};$lock.Dispose()}
