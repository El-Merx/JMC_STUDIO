# CI-only real interactive GUI test for JMC_Studio_ATLAS_3.5.4.2_Setup.exe (NO --silent).
$ErrorActionPreference='Stop'
if($env:GITHUB_ACTIONS -ne 'true'){throw 'CI disposable runner only'}

Add-Type -AssemblyName System.Drawing

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

public static class AtlasGuiProbe {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    public const uint BM_GETCHECK = 0x00F0;
    public const uint BM_CLICK = 0x00F5;

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    public class WinInfo {
        public IntPtr Handle;
        public uint Pid;
        public string Title;
        public string ClassName;
        public int Width;
        public int Height;
        public bool Enabled;
    }

    public static List<WinInfo> ListVisibleWindows() {
        var list = new List<WinInfo>();
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            var sbTitle = new StringBuilder(512);
            GetWindowText(hWnd, sbTitle, sbTitle.Capacity);
            var sbClass = new StringBuilder(256);
            GetClassName(hWnd, sbClass, sbClass.Capacity);
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            RECT r;
            GetWindowRect(hWnd, out r);
            int w = r.Right - r.Left;
            int h = r.Bottom - r.Top;
            if (w > 0 && h > 0) {
                list.Add(new WinInfo {
                    Handle = hWnd,
                    Pid = pid,
                    Title = sbTitle.ToString(),
                    ClassName = sbClass.ToString(),
                    Width = w,
                    Height = h,
                    Enabled = IsWindowEnabled(hWnd)
                });
            }
            return true;
        }, IntPtr.Zero);
        return list;
    }

    public static List<WinInfo> ListVisibleChildren(IntPtr parent) {
        var list = new List<WinInfo>();
        EnumChildWindows(parent, (hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            var sbTitle = new StringBuilder(512);
            GetWindowText(hWnd, sbTitle, sbTitle.Capacity);
            var sbClass = new StringBuilder(256);
            GetClassName(hWnd, sbClass, sbClass.Capacity);
            RECT r;
            GetWindowRect(hWnd, out r);
            list.Add(new WinInfo {
                Handle = hWnd,
                Title = sbTitle.ToString(),
                ClassName = sbClass.ToString(),
                Width = r.Right - r.Left,
                Height = r.Bottom - r.Top,
                Enabled = IsWindowEnabled(hWnd)
            });
            return true;
        }, IntPtr.Zero);
        return list;
    }

    public static bool ClickButtonAsync(IntPtr hWnd) {
        return PostMessage(hWnd, BM_CLICK, IntPtr.Zero, IntPtr.Zero);
    }

    public static void UncheckIfChecked(IntPtr hWnd) {
        IntPtr state = SendMessage(hWnd, BM_GETCHECK, IntPtr.Zero, IntPtr.Zero);
        if (state.ToInt32() == 1) {
            SendMessage(hWnd, BM_CLICK, IntPtr.Zero, IntPtr.Zero);
        }
    }

    public static bool CaptureWindowPng(IntPtr hWnd, string path) {
        RECT r;
        if (!GetWindowRect(hWnd, out r)) return false;
        int w = r.Right - r.Left;
        int h = r.Bottom - r.Top;
        if (w <= 0 || h <= 0) return false;
        using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(bmp)) {
                IntPtr hdc = g.GetHdc();
                bool ok = PrintWindow(hWnd, hdc, 2); // PW_RENDERFULLCONTENT
                if (!ok) ok = PrintWindow(hWnd, hdc, 0);
                g.ReleaseHdc(hdc);
            }
            bmp.Save(path, ImageFormat.Png);
            return true;
        }
    }
}
"@ -ReferencedAssemblies @('System.Drawing.dll')

$root=Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'Snapshot.ps1')
$setup=Join-Path $root '.ci-output\JMC_Studio_ATLAS_3.5.4.2_Setup.exe'
$evidenceDir=Join-Path $root 'ci-evidence'
New-Item -ItemType Directory -Force -Path $evidenceDir | Out-Null
$reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas'
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas'
$ps=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'

if(!(Test-Path -LiteralPath $setup)){throw "Missing Setup executable: $setup"}

function Find-WindowByTitle([string]$needle) {
 foreach($w in [AtlasGuiProbe]::ListVisibleWindows()){
  if($w.Title -and $w.Title.IndexOf($needle,[StringComparison]::OrdinalIgnoreCase) -ge 0){
   return $w
  }
 }
 return $null
}

function Find-VisibleChildByCaption([IntPtr]$parent,[string]$exactText) {
 foreach($c in [AtlasGuiProbe]::ListVisibleChildren($parent)){
  if($c.Title -ceq $exactText -and $c.Enabled){
   return $c
  }
 }
 return $null
}

function Find-VisibleChildContains([IntPtr]$parent,[string]$needle) {
 foreach($c in [AtlasGuiProbe]::ListVisibleChildren($parent)){
  if($c.Title -and $c.Title.IndexOf($needle,[StringComparison]::OrdinalIgnoreCase) -ge 0){
   return $c
  }
 }
 return $null
}

function Assert-NoVisibleConsoleForSetup([int]$setupPid) {
 $treePids=@($setupPid)
 try {
  $children=Get-CimInstance Win32_Process -Filter "ParentProcessId=$setupPid" -ErrorAction SilentlyContinue
  foreach($c in $children){$treePids+=@([int]$c.ProcessId)}
 } catch {}
 foreach($w in [AtlasGuiProbe]::ListVisibleWindows()){
  if($w.ClassName -eq 'ConsoleWindowClass' -and ($treePids -contains [int]$w.Pid)){
   throw "Visible console window detected for Setup process tree: PID=$($w.Pid) Title='$($w.Title)'"
  }
 }
}

# Clean any prior registered installation so we start from a real clean state
if(Test-Path $reg){
 $prevLoc=(Get-ItemProperty -LiteralPath $reg).InstallLocation
 $uninst=Join-Path $prevLoc 'scripts\Uninstall.ps1'
 if(Test-Path -LiteralPath $uninst){
  $u=Start-Process -FilePath $ps -ArgumentList @('-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',('"'+$uninst+'"'),'-Silent') -Wait -PassThru -NoNewWindow
  if($u.ExitCode -ne 0){throw "Pre-test uninstall failed with $($u.ExitCode)"}
 } else {
  Remove-Item -LiteralPath $reg -Force -ErrorAction SilentlyContinue
 }
}

$interactiveTarget=Join-Path $env:LOCALAPPDATA 'Programs\JMC Studio ATLAS Interactive'
if(Test-Path -LiteralPath $interactiveTarget){Remove-Item -LiteralPath $interactiveTarget -Recurse -Force}

Write-Host '=== INTERACTIVE GUI TEST 1: Clean Install (NO --silent) ==='
$proc=Start-Process -FilePath $setup -ArgumentList @('"--target='+$interactiveTarget+'"') -PassThru
$null=$proc.Handle
try {
 # 1. Wait for immediate Go Win32 bootstrap window
 $bootWin=$null
 for($i=0;$i -lt 200;$i++){
  if($proc.HasExited){throw "Setup exited prematurely before bootstrap window: exit $($proc.ExitCode)"}
  $bootWin=Find-WindowByTitle 'Preparando instalacion'
  if($null -ne $bootWin){break}
  Start-Sleep -Milliseconds 100
 }
 if($null -eq $bootWin){throw 'Bootstrap progress window did not appear'}
 Write-Host ("Bootstrap window visible: '$($bootWin.Title)' ($($bootWin.Width)x$($bootWin.Height))")
 [void][AtlasGuiProbe]::CaptureWindowPng($bootWin.Handle,(Join-Path $evidenceDir 'setup-01-bootstrap.png'))
 Assert-NoVisibleConsoleForSetup $proc.Id

 # 2. Wait for WinForms Flagship Glass wizard window
 $wizWin=$null
 for($i=0;$i -lt 1200;$i++){
  if($proc.HasExited){throw "Setup exited prematurely before WinForms wizard: exit $($proc.ExitCode)"}
  $wizWin=Find-WindowByTitle 'Instalador 3.5.4.2'
  if($null -ne $wizWin){break}
  Start-Sleep -Milliseconds 100
 }
 if($null -eq $wizWin){throw 'WinForms wizard window did not appear'}
 Start-Sleep -Milliseconds 400
 Write-Host ("Wizard window visible: '$($wizWin.Title)' ($($wizWin.Width)x$($wizWin.Height))")
 Assert-NoVisibleConsoleForSetup $proc.Id
 [void][AtlasGuiProbe]::CaptureWindowPng($wizWin.Handle,(Join-Path $evidenceDir 'setup-02-wizard.png'))

 # 3. Click Instalar via native Win32 BM_CLICK
 $btnInstall=$null
 for($i=0;$i -lt 50;$i++){
  $btnInstall=Find-VisibleChildByCaption $wizWin.Handle 'Instalar'
  if($null -ne $btnInstall){break}
  Start-Sleep -Milliseconds 100
 }
 if($null -eq $btnInstall){throw 'Could not locate Instalar button in wizard UI'}
 Write-Host ("Clicking wizard button: '$($btnInstall.Title)'")
 [void][AtlasGuiProbe]::ClickButtonAsync($btnInstall.Handle)

 # 4. Capture live progress panel and wait for explicit completion panel
 $capturedProgress=$false
 $btnFinish=$null
 for($i=0;$i -lt 1800;$i++){
  if($proc.HasExited){throw "Setup exited prematurely before finish screen: exit $($proc.ExitCode)"}
  if(!$capturedProgress -and $i -ge 8){
   [void][AtlasGuiProbe]::CaptureWindowPng($wizWin.Handle,(Join-Path $evidenceDir 'setup-03-progress.png'))
   $capturedProgress=$true
   Write-Host 'Captured live progress screenshot (setup-03-progress.png)'
  }
  $cand=Find-VisibleChildByCaption $wizWin.Handle 'Finalizar'
  if($null -eq $cand){$cand=Find-VisibleChildByCaption $wizWin.Handle 'Cerrar'}
  if($null -ne $cand){
   $btnFinish=$cand
   break
  }
  Start-Sleep -Milliseconds 150
 }
 if($null -eq $btnFinish){throw 'Explicit completion screen (Finalizar/Cerrar) did not appear'}
 Start-Sleep -Milliseconds 300
 [void][AtlasGuiProbe]::CaptureWindowPng($wizWin.Handle,(Join-Path $evidenceDir 'setup-04-finish.png'))
 Write-Host ("Completion screen visible; button='$($btnFinish.Title)'")
 if($btnFinish.Title -ne 'Finalizar'){throw "Installation finished in error state (button='$($btnFinish.Title)')"}

 # Uncheck auto-launch (checked by default) and click Finalizar
 $chkLaunch=Find-VisibleChildContains $wizWin.Handle 'Abrir JMC Studio ATLAS'
 if($null -ne $chkLaunch){[void][AtlasGuiProbe]::SendMessage($chkLaunch.Handle,[AtlasGuiProbe]::BM_CLICK,[IntPtr]::Zero,[IntPtr]::Zero);Start-Sleep -Milliseconds 150}
 [void][AtlasGuiProbe]::ClickButtonAsync($btnFinish.Handle)

 if(!$proc.WaitForExit(30000)){throw 'Setup.exe did not exit cleanly after clicking Finalizar'}
 if($proc.ExitCode -ne 0){throw "Interactive clean install exited with $($proc.ExitCode)"}
} finally {
 if(!$proc.HasExited){Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue}
}

# Ensure no Electron/Node process from interactiveTarget is running before Upgrade test
Start-Sleep -Milliseconds 500
try {
 $lingering=Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($interactiveTarget+'\',[StringComparison]::OrdinalIgnoreCase) }
 foreach($lp in $lingering){Stop-Process -Id $lp.ProcessId -Force -ErrorAction SilentlyContinue}
} catch {}

# Verify clean interactive install output
$marker=Get-Content -LiteralPath (Join-Path $interactiveTarget '.atlas-installed.json') -Raw | ConvertFrom-Json
if($marker.version -ne '3.5.4' -or $marker.installerVersion -ne '3.5.4.2'){throw "Unexpected marker after interactive install: $($marker|ConvertTo-Json -Compress)"}
if(!(Test-Path -LiteralPath (Join-Path $interactiveTarget 'runtime\electron\electron.exe'))){throw 'Missing electron.exe after interactive install'}
Write-Host "Interactive clean install verified at $interactiveTarget (version=$($marker.version), installer=$($marker.installerVersion))"

Write-Host '=== INTERACTIVE GUI TEST 2: Interactive Upgrade + Data Preservation ==='
New-Item -ItemType Directory -Force -Path (Join-Path $base 'Profile') | Out-Null
$userFile=Join-Path $base 'Profile\interactive-upgrade-check.txt'
Set-Content -LiteralPath $userFile -Value 'atlas-3541-interactive-upgrade-preserve' -Encoding UTF8
$userHash=Get-AtlasSha256 $userFile

$proc2=Start-Process -FilePath $setup -PassThru
$null=$proc2.Handle
try {
 $wizWin2=$null
 for($i=0;$i -lt 1200;$i++){
  if($proc2.HasExited){throw "Upgrade Setup exited prematurely: exit $($proc2.ExitCode)"}
  $wizWin2=Find-WindowByTitle 'Instalador 3.5.4.2'
  if($null -ne $wizWin2){break}
  Start-Sleep -Milliseconds 100
 }
 if($null -eq $wizWin2){throw 'Upgrade wizard window did not appear'}
 Start-Sleep -Milliseconds 400
 Assert-NoVisibleConsoleForSetup $proc2.Id
 [void][AtlasGuiProbe]::CaptureWindowPng($wizWin2.Handle,(Join-Path $evidenceDir 'setup-05-upgrade-wizard.png'))

 $btnUpd=$null
 for($i=0;$i -lt 50;$i++){
  $btnUpd=Find-VisibleChildByCaption $wizWin2.Handle 'Actualizar'
  if($null -ne $btnUpd){break}
  Start-Sleep -Milliseconds 100
 }
 if($null -eq $btnUpd){throw 'Could not locate Actualizar button on upgrade wizard'}
 Write-Host ("Clicking upgrade wizard button: '$($btnUpd.Title)'")
 [void][AtlasGuiProbe]::ClickButtonAsync($btnUpd.Handle)

 $btnFin2=$null
 for($i=0;$i -lt 1800;$i++){
  if($proc2.HasExited){throw "Upgrade Setup exited prematurely before finish: exit $($proc2.ExitCode)"}
  $cand=Find-VisibleChildByCaption $wizWin2.Handle 'Finalizar'
  if($null -eq $cand){$cand=Find-VisibleChildByCaption $wizWin2.Handle 'Cerrar'}
  if($null -ne $cand){
   $btnFin2=$cand
   break
  }
  Start-Sleep -Milliseconds 150
 }
 if($null -eq $btnFin2){throw 'Upgrade completion screen did not appear'}
 if($btnFin2.Title -ne 'Finalizar'){throw "Upgrade finished in error state (button='$($btnFin2.Title)')"}
 $chkLaunch2=Find-VisibleChildContains $wizWin2.Handle 'Abrir JMC Studio ATLAS'
 if($null -ne $chkLaunch2){[void][AtlasGuiProbe]::SendMessage($chkLaunch2.Handle,[AtlasGuiProbe]::BM_CLICK,[IntPtr]::Zero,[IntPtr]::Zero);Start-Sleep -Milliseconds 150}
 [void][AtlasGuiProbe]::ClickButtonAsync($btnFin2.Handle)

 if(!$proc2.WaitForExit(30000)){throw 'Upgrade Setup.exe did not exit cleanly'}
 if($proc2.ExitCode -ne 0){throw "Interactive upgrade exited with $($proc2.ExitCode)"}
} finally {
 if(!$proc2.HasExited){Stop-Process -Id $proc2.Id -Force -ErrorAction SilentlyContinue}
}

Start-Sleep -Milliseconds 500
try {
 $lingering2=Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($interactiveTarget+'\',[StringComparison]::OrdinalIgnoreCase) }
 foreach($lp in $lingering2){Stop-Process -Id $lp.ProcessId -Force -ErrorAction SilentlyContinue}
} catch {}

if((Get-AtlasSha256 $userFile) -ne $userHash){throw 'Interactive upgrade altered user profile file'}
$lastBackup=(Get-Content -LiteralPath (Join-Path $base 'ultimo-respaldo.txt') -Raw).Trim()
if(!(Test-Path -LiteralPath (Join-Path $lastBackup 'restore.json'))){throw "Interactive upgrade did not create valid rollback backup: $lastBackup"}
Write-Host "Interactive upgrade verified: user data preserved and rollback backup created at $lastBackup"

# Clean up interactive test artifacts
Remove-Item -LiteralPath $userFile -Force -ErrorAction SilentlyContinue
$uninstFinal=Join-Path $interactiveTarget 'scripts\Uninstall.ps1'
if(Test-Path -LiteralPath $uninstFinal){
 $uf=Start-Process -FilePath $ps -ArgumentList @('-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',('"'+$uninstFinal+'"'),'-Silent') -Wait -PassThru -NoNewWindow
 if($uf.ExitCode -ne 0){throw "Post-interactive uninstall failed: $($uf.ExitCode)"}
}
Write-Host 'PASS: Real interactive GUI Setup (bootstrap, Flagship Glass wizard, live progress, explicit completion, upgrade, zero console windows) verified.'
