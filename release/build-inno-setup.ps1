# Windows x64 release builder. The core must be the already verified transaction
# executable; do not ship the inner EXE as a second downloadable installer.
param(
 [Parameter(Mandatory=$true)][string]$Core,
 [Parameter(Mandatory=$true)][string]$OutputDir,
 [Parameter(Mandatory=$true)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
 [string]$Name=''
)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$compiler=Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'
if(!(Test-Path -LiteralPath $compiler -PathType Leaf)){throw 'Inno Setup 6 is required'}
$corePath=(Resolve-Path -LiteralPath $Core).Path
if(!(Test-Path -LiteralPath $corePath -PathType Leaf)){throw 'Transaction core not found'}
if(!$Name){$Name="JMC_Studio_ATLAS_${Version}_Setup"}
if($Name -notmatch '^[A-Za-z0-9._-]+$'){throw 'Invalid setup filename'}
New-Item -ItemType Directory -Force -Path $OutputDir|Out-Null
$out=(Resolve-Path -LiteralPath $OutputDir).Path
$setup=Join-Path $out ($Name+'.exe')
if($setup -ieq $corePath){throw 'Output must not overwrite the verified transaction core'}
if(Test-Path -LiteralPath $setup){Remove-Item -LiteralPath $setup -Force}
$coreHash=(Get-FileHash -LiteralPath $corePath -Algorithm SHA256).Hash
& $compiler "/DAtlasCore=$corePath" "/DAtlasOutput=$out" "/DAtlasVersion=$Version" "/DAtlasName=$Name" (Join-Path $root 'release\inno\Atlas.iss')
if($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $setup -PathType Leaf)){throw 'Inno Setup compilation failed'}
if((Get-FileHash -LiteralPath $corePath -Algorithm SHA256).Hash -ne $coreHash){throw 'Transaction core changed during packaging'}
Write-Host "Inner deployment SHA256=$coreHash"
Write-Host "Final Inno SHA256=$((Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash)"
