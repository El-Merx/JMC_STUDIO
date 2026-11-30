# Shared snapshot functions, PowerShell 5.1. Call only while ATLAS is closed.
function Get-AtlasTreeManifest([string]$root){
 if(!(Test-Path -LiteralPath $root -PathType Container)){throw "Carpeta ausente: $root"}
 $root=[IO.Path]::GetFullPath($root).TrimEnd('\')
 $rows=New-Object System.Collections.Generic.List[string]
 foreach($entry in @(Get-ChildItem -LiteralPath $root -Recurse -Force|Sort-Object FullName)){
  if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint){throw ('Enlace no respaldado: '+$entry.FullName)}
  if(!$entry.PSIsContainer){$rel=$entry.FullName.Substring($root.Length+1).Replace('\','/');$rows.Add(((Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash.ToLowerInvariant()+'  '+$rel))}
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
