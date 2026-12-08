# CI only: compile the real Inno front-end and test it using an inert Go transaction fixture.
# The fixture never writes to the installed application or user projects.
param([string]$Evidence='ci-evidence')
$ErrorActionPreference='Stop'
if($env:GITHUB_ACTIONS -ne 'true'){throw 'Disposable CI only'}
$root=Split-Path -Parent $PSScriptRoot
$compiler=Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'
if(!(Test-Path -LiteralPath $compiler)){throw 'Inno Setup 6 compiler missing from Windows CI image'}
$dir=Join-Path $root '.ci-output\inno-contract'
New-Item -ItemType Directory -Force $dir,$Evidence|Out-Null
$src=Join-Path $dir 'fixture.go'
@'
package main
import("os";"path/filepath";"strings")
func main(){
 target:=""; mode:=""; silent:=false
 for _,a:=range os.Args[1:]{
  if strings.HasPrefix(a,"--target="){target=strings.TrimPrefix(a,"--target=")}
  if strings.HasPrefix(a,"--mode="){mode=strings.TrimPrefix(a,"--mode=")}
  if a=="--silent"{silent=true}
 }
 if !silent||target==""||(mode!="essential"&&mode!="complete"){os.Exit(11)}
 if strings.Contains(filepath.Base(target),"reject"){os.Exit(12)}
 if err:=os.WriteFile(filepath.Join(filepath.Dir(target),"atlas-inno-fixture.txt"),[]byte(target+"|"+mode),0600);err!=nil{os.Exit(13)}
}
'@ | Set-Content -Encoding utf8 $src
# PS7 writes UTF-8 without BOM.
$fixture=Join-Path $dir 'fixture.exe'
& go build -trimpath -o $fixture $src
if($LASTEXITCODE -ne 0){throw 'Inno fixture compile failed'}
$iss=Join-Path $root 'release\inno\Atlas.iss'
& $compiler "/DAtlasCore=$fixture" "/DAtlasOutput=$dir" '/DAtlasVersion=4.1.6' '/DAtlasName=atlas-inno-fixture' $iss
if($LASTEXITCODE -ne 0){throw 'Inno wizard compile failed'}
$setup=Join-Path $dir 'atlas-inno-fixture.exe'
$marker=Join-Path $dir 'atlas-inno-fixture.txt'
$target=Join-Path $dir 'ATLAS fixture path with spaces'
function Invoke-Fixture([string]$dest,[string]$mode,[string]$log){
 $args=@('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART',('/DIR="'+$dest+'"'),('/ATLASMODE='+$mode),('/LOG="'+$log+'"'))
 $p=Start-Process -FilePath $setup -ArgumentList $args -PassThru -Wait
 return $p.ExitCode
}
if((Invoke-Fixture $target 'essential' (Join-Path $root "$Evidence\inno-success.log")) -ne 0){throw 'Inno fixture did not finish'}
if((Get-Content -LiteralPath $marker -Raw) -ne "$target|essential"){throw 'Inno did not preserve custom path or selected mode'}
Remove-Item -LiteralPath $marker
if((Invoke-Fixture (Join-Path $dir 'reject') 'complete' (Join-Path $root "$Evidence\inno-failure.log")) -eq 0){throw 'Inno hid a failed deployment'}
if(Test-Path -LiteralPath $marker){throw 'Failed fixture unexpectedly deployed'}
Write-Host 'Inno contract PASS: real compiler, silent launch, path with spaces, selected mode and failure propagation.'
