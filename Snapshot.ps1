# Shared snapshot functions, PowerShell 5.1. Call only while ATLAS is closed.
# Windows PowerShell 5.1 launched from PowerShell 7 may inherit incompatible module paths.
# Use inbox Windows modules explicitly; do not depend on the caller's module configuration.
function Initialize-AtlasDeploymentShell {
 if($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion -lt [version]'5.1'){throw 'Deployment requires Windows PowerShell 5.1.'}
 $env:PSModulePath=Join-Path $PSHOME 'Modules'
 foreach($name in @('Microsoft.PowerShell.Management','Microsoft.PowerShell.Utility','CimCmdlets')){
  if(!(Get-Module -Name $name)){Import-Module -Name $name -ErrorAction Stop}
 }
 foreach($name in @('Get-CimInstance','Start-Transcript','Get-ChildItem','New-ItemProperty','Set-ItemProperty')){
  if(!(Get-Command $name -ErrorAction SilentlyContinue)){throw "Missing inbox command: $name"}
 }
}
# Stream file bytes directly through the .NET SHA-256 implementation.
function Get-AtlasSha256([string]$file){
 $stream=[IO.File]::OpenRead($file)
 try {
  $sha=[System.Security.Cryptography.SHA256]::Create()
  try {return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','').ToLowerInvariant()}
  finally {$sha.Dispose()}
 } finally {$stream.Dispose()}
}
function Get-AtlasFolderSize([string]$root){
 if(!(Test-Path -LiteralPath $root -PathType Container)){return [int64]0}
 $sum=[int64]0
 foreach($entry in @(Get-ChildItem -LiteralPath $root -Recurse -File -Force -ErrorAction SilentlyContinue)){
  if(!($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)){$sum+=[int64]$entry.Length}
 }
 return $sum
}
function Resolve-AtlasTargetPath([string]$rawInput,[string]$defaultFolderName='JMC Studio ATLAS'){
 if([string]::IsNullOrWhiteSpace($rawInput)){throw 'La ruta de instalacion no puede estar vacia.'}
 $clean=$rawInput.Trim().Trim('"').Trim("'").Trim()
 if($clean -match '^\\\\'){throw 'No se permiten rutas de red UNC. Elige una unidad local (ej. D:\JMC Studio ATLAS).'}
 if($clean -match '^[A-Za-z]:\\?$'){
  $driveLetter=$clean.Substring(0,1).ToUpperInvariant()
  $clean=$driveLetter+':\'+$defaultFolderName
 }
 if($clean -notmatch '^[A-Za-z]:\\.+'){
  throw ('La ruta debe ser absoluta en una unidad local de Windows (ej. D:\JMC Studio ATLAS). Valor recibido: '+$clean)
 }
 if($clean -match '[%&!^|<>"*?;\r\n]'){
  throw 'La ruta contiene caracteres no permitidos (% & ! ^ | < > " * ? ;). Usa una ruta local limpia.'
 }
 $full=[IO.Path]::GetFullPath($clean)
 $driveRoot=[IO.Path]::GetPathRoot($full)
 if([string]::IsNullOrWhiteSpace($driveRoot) -or $driveRoot -notmatch '^[A-Za-z]:\\$'){
  throw ('No se pudo determinar la unidad local para: '+$clean)
 }
 $target=$full.TrimEnd('\')
 if($target -match '^[A-Za-z]:$'){
  $target=$driveRoot+$defaultFolderName
 }
 $parent=[IO.Path]::GetDirectoryName($target)
 if([string]::IsNullOrWhiteSpace($parent)){$parent=$driveRoot}
 elseif($parent -match '^[A-Za-z]:$'){$parent=$parent+'\'}
 $drive=New-Object System.IO.DriveInfo($driveRoot)
 if(!$drive.IsReady){throw ('La unidad '+$driveRoot+' no esta disponible o lista para escritura.')}
 return @{Target=$target;Parent=$parent;DriveRoot=$driveRoot}
}
function Get-AtlasFreeDiskBytes([string]$anyPath){
 if([string]::IsNullOrWhiteSpace($anyPath)){throw 'Ruta vacia al consultar espacio libre.'}
 $clean=$anyPath.Trim().Trim('"')
 if($clean -match '^[A-Za-z]:$'){$clean=$clean+'\'}
 $full=[IO.Path]::GetFullPath($clean)
 $driveRoot=[IO.Path]::GetPathRoot($full)
 if(!$driveRoot){throw "No se pudo determinar la unidad para: $anyPath"}
 $drive=New-Object System.IO.DriveInfo($driveRoot)
 if(!$drive.IsReady){throw "La unidad $driveRoot no esta lista."}
 return [int64]$drive.AvailableFreeSpace
}
function Assert-AtlasFreeDiskSpace([string]$anyPath,[int64]$requiredBytes,[string]$label='Instalacion'){
 $avail=Get-AtlasFreeDiskBytes $anyPath
 if($avail -lt $requiredBytes){
  $reqMb=[Math]::Ceiling($requiredBytes / 1MB)
  $availMb=[Math]::Floor($avail / 1MB)
  $clean=$anyPath.Trim().Trim('"');if($clean -match '^[A-Za-z]:$'){$clean=$clean+'\'}
  throw ("Espacio en disco insuficiente para "+$label+" en "+([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($clean)))+": requerido "+$reqMb+" MiB, disponible "+$availMb+" MiB.")
 }
}
function Get-AtlasTreeManifest([string]$root){
 if(!(Test-Path -LiteralPath $root -PathType Container)){throw "Carpeta ausente: $root"}
 $root=[IO.Path]::GetFullPath($root).TrimEnd('\')
 $rows=New-Object System.Collections.Generic.List[string]
 foreach($entry in @(Get-ChildItem -LiteralPath $root -Recurse -Force|Sort-Object FullName)){
  if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint){throw ('Enlace no respaldado: '+$entry.FullName)}
  if(!$entry.PSIsContainer){$rel=$entry.FullName.Substring($root.Length+1).Replace('\','/');$rows.Add(((Get-AtlasSha256 $entry.FullName)+'  '+$rel))}
 }
 return $rows.ToArray()
}
function Assert-AtlasSnapshot([string]$root,[string]$manifest){
 $expected=@(Get-Content -LiteralPath $manifest -Encoding UTF8);$actual=@(Get-AtlasTreeManifest $root)
 if(($expected -join "`n") -cne ($actual -join "`n")){throw "Snapshot alterado o incompleto: $root"}
}
function Copy-AtlasSnapshot([string]$from,[string]$to,[string]$manifest){
 $before=@(Get-AtlasTreeManifest $from)
 & robocopy.exe $from $to /E /XJ /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Host
 $code=$LASTEXITCODE;if($code -ge 8){throw "Robocopy fallo ($code)"}
 $after=@(Get-AtlasTreeManifest $from);$copy=@(Get-AtlasTreeManifest $to)
 if(($before -join "`n") -cne ($after -join "`n") -or ($after -join "`n") -cne ($copy -join "`n")){throw 'Datos cambiaron durante respaldo o copia incompleta.'}
 [IO.File]::WriteAllLines($manifest,[string[]]$copy,[Text.UTF8Encoding]::new($false))
}
