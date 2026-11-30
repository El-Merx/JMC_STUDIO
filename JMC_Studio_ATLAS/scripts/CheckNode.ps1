$ErrorActionPreference='Stop'
if(-not [Environment]::Is64BitOperatingSystem){throw 'ATLAS requiere Windows x64.'}
$node=(Get-Command node.exe -ErrorAction Stop).Source
& $node -e "const [a,b]=process.versions.node.split('.').map(Number);if(process.platform!=='win32'||process.arch!=='x64'||!((a===20&&b>=19)||(a===22&&b>=12)||a>22)){console.error('ATLAS requiere Node.js x64 20.19+ (rama 20) o 22.12+');process.exit(1)}console.log('Node.js '+process.version+' '+process.arch)"
if($LASTEXITCODE -ne 0){throw 'Version o arquitectura de Node incompatible con Vite.'}
$null=Get-Command npm.cmd -ErrorAction Stop
