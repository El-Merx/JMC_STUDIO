# CI-only real interactive GUI test for JMC_Studio_ATLAS_3.5.4.1_Setup.exe (NO --silent).
$ErrorActionPreference='Stop'
if($env:GITHUB_ACTIONS -ne 'true'){throw 'CI disposable runner only'}

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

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
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    public class WinInfo {
        public IntPtr Handle;
        public uint Pid;
        public string Title;
        public string ClassName;
        public int Width;
        public int Height;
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
                    Height = h
                });
            }
            return true;
        }, IntPtr.Zero);
        return list;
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
$setup=Join-Path $root '.ci-output\JMC_Studio_ATLAS_3.5.4.1_Setup.exe'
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

function Find-AutoElement([IntPtr]$hwnd,[string]$automationId) {
 try {
  $rootEl=[System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  if($null -eq $rootEl){return $null}
  $cond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty,$automationId)
  return $rootEl.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$cond)
 } catch {
  return $null
 }
}

function Invoke-UiButton([System.Windows.Automation.AutomationElement]$el) {
 $pat=$el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
 $pat.Invoke()
}

function Set-UiCheckboxOff([System.Windows.Automation.AutomationElement]$el) {
 $pat=$el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
 if($pat.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On){
  $pat.Toggle()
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
  $wizWin=Find-WindowByTitle 'Instalador 3.5.4.1'
  if($null -ne $wizWin){break}
  Start-Sleep -Milliseconds 100
 }
 if($null -eq $wizWin){throw 'WinForms wizard window did not appear'}
 Start-Sleep -Milliseconds 400
 Write-Host ("Wizard window visible: '$($wizWin.Title)' ($($wizWin.Width)x$($wizWin.Height))")
 Assert-NoVisibleConsoleForSetup $proc.Id
 $bootStillOpen=Find-WindowByTitle 'Preparando instalacion'
 if($null -ne $bootStillOpen){Write-Host 'Note: bootstrap window closing asynchronously...'}
 [void][AtlasGuiProbe]::CaptureWindowPng($wizWin.Handle,(Join-Path $evidenceDir 'setup-02-wizard.png'))

 # 3. Click Instalar via UI Automation
 $btnInstall=$null
 for($i=0;$i -lt 50;$i++){
  $btnInstall=Find-AutoElement $wizWin.Handle 'btnInstall'
  if($null -ne $btnInstall -and $btnInstall.Current.IsEnabled){break}
  Start-Sleep -Milliseconds 100
 }
 if($null -eq $btnInstall){throw 'Could not locate btnInstall in wizard UI'}
 Write-Host ("Invoking wizard button: '$($btnInstall.Current.Name)'")
 Invoke-UiButton $btnInstall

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
  $cand=Find-AutoElement $wizWin.Handle 'btnFinish'
  if($null -ne $cand -and $cand.Current.IsEnabled -and !$cand.Current.IsOffscreen){
   $btnFinish=$cand
   break
  }
  Start-Sleep -Milliseconds 150
 }
 if($null -eq $btnFinish){throw 'Explicit completion screen (btnFinish) did not appear'}
 Start-Sleep -Milliseconds 300
 [void][AtlasGuiProbe]::CaptureWindowPng($wizWin.Handle,(Join-Path $evidenceDir 'setup-04-finish.png'))
 Write-Host ("Completion screen visible; finish button text='$($btnFinish.Current.Name)'")
 if($btnFinish.Current.Name -ne 'Finalizar'){throw "Installation finished in error state (button='$($btnFinish.Current.Name)')"}

 # Uncheck auto-launch and click Finalizar
 $chkLaunch=Find-AutoElement $wizWin.Handle 'chkLaunch'
 if($null -ne $chkLaunch){Set-UiCheckboxOff $chkLaunch}
 Invoke-UiButton $btnFinish

 if(!$proc.WaitForExit(30000)){throw 'Setup.exe did not exit cleanly after clicking Finalizar'}
 if($proc.ExitCode -ne 0){throw "Interactive clean install exited with $($proc.ExitCode)"}
} finally {
 if(!$proc.HasExited){Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue}
}

# Verify clean interactive install output
$marker=Get-Content -LiteralPath (Join-Path $interactiveTarget '.atlas-installed.json') -Raw | ConvertFrom-Json
if($marker.version -ne '3.5.4' -or $marker.installerVersion -ne '3.5.4.1'){throw "Unexpected marker after interactive install: $($marker|ConvertTo-Json -Compress)"}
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
  $wizWin2=Find-WindowByTitle 'Instalador 3.5.4.1'
  if($null -ne $wizWin2){break}
  Start-Sleep -Milliseconds 100
 }
 if($null -eq $wizWin2){throw 'Upgrade wizard window did not appear'}
 Start-Sleep -Milliseconds 400
 Assert-NoVisibleConsoleForSetup $proc2.Id
 [void][AtlasGuiProbe]::CaptureWindowPng($wizWin2.Handle,(Join-Path $evidenceDir 'setup-05-upgrade-wizard.png'))

 $btnUpd=Find-AutoElement $wizWin2.Handle 'btnInstall'
 if($null -eq $btnUpd){throw 'Could not locate btnInstall on upgrade wizard'}
 Write-Host ("Upgrade wizard button text: '$($btnUpd.Current.Name)'")
 if($btnUpd.Current.Name -ne 'Actualizar'){throw "Expected upgrade button 'Actualizar', got '$($btnUpd.Current.Name)'"}
 Invoke-UiButton $btnUpd

 $btnFin2=$null
 for($i=0;$i -lt 1800;$i++){
  if($proc2.HasExited){throw "Upgrade Setup exited prematurely before finish: exit $($proc2.ExitCode)"}
  $cand=Find-AutoElement $wizWin2.Handle 'btnFinish'
  if($null -ne $cand -and $cand.Current.IsEnabled -and !$cand.Current.IsOffscreen){
   $btnFin2=$cand
   break
  }
  Start-Sleep -Milliseconds 150
 }
 if($null -eq $btnFin2){throw 'Upgrade completion screen did not appear'}
 if($btnFin2.Current.Name -ne 'Finalizar'){throw "Upgrade finished in error state (button='$($btnFin2.Current.Name)')"}
 $chkLaunch2=Find-AutoElement $wizWin2.Handle 'chkLaunch'
 if($null -ne $chkLaunch2){Set-UiCheckboxOff $chkLaunch2}
 Invoke-UiButton $btnFin2

 if(!$proc2.WaitForExit(30000)){throw 'Upgrade Setup.exe did not exit cleanly'}
 if($proc2.ExitCode -ne 0){throw "Interactive upgrade exited with $($proc2.ExitCode)"}
} finally {
 if(!$proc2.HasExited){Stop-Process -Id $proc2.Id -Force -ErrorAction SilentlyContinue}
}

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
