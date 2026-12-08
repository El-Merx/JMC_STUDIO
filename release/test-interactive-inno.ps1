# CI-only real interactive Inno GUI test (no silent mode).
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
$setup=Join-Path $root '.ci-output\JMC_Studio_ATLAS_4.1.7_Setup.exe'
$evidence=Join-Path $root 'ci-evidence'
$reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas'
$base=Join-Path $env:LOCALAPPDATA 'JMCStudioAtlas'
$target=Join-Path $env:LOCALAPPDATA 'Programs\JMC Studio ATLAS Inno Interactive'
$ps=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
if(!(Test-Path -LiteralPath $setup)){throw 'Real Inno Setup missing'}
function Remove-AtlasInstall{
 if(!(Test-Path $reg)){return}
 $loc=(Get-ItemProperty -LiteralPath $reg).InstallLocation
 $uninst=Join-Path $loc 'scripts\Uninstall.ps1'
 if(!(Test-Path -LiteralPath $uninst)){throw 'Missing real uninstaller'}
 $p=Start-Process $ps -ArgumentList @('-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',('"'+$uninst+'"'),'-Silent') -Wait -PassThru
 if($p.ExitCode -ne 0 -or (Test-Path $reg)){throw 'Uninstall failed'}
}
function Find-InnoWizard{
 return [AtlasGuiProbe]::ListVisibleWindows()|Where-Object {$_.ClassName -eq 'TWizardForm' -and $_.Title -match 'JMC Studio ATLAS'}|Select-Object -First 1
}
function Find-InnoButton([IntPtr]$parent,[string]$pattern){
 return [AtlasGuiProbe]::ListVisibleChildren($parent)|Where-Object {$_.Enabled -and $_.ClassName -match 'Button$' -and ($_.Title.Replace('&','').Trim() -match $pattern)}|Select-Object -First 1
}
function Assert-NoConsole($proc,$wiz){
 $pids=@([int]$proc.Id,[int]$wiz.Pid)
 for($depth=0;$depth -lt 4;$depth++){
  $next=@(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue|Where-Object {$pids -contains [int]$_.ParentProcessId}|ForEach-Object {[int]$_.ProcessId})
  $pids=@($pids+$next|Select-Object -Unique)
 }
 if([AtlasGuiProbe]::ListVisibleWindows()|Where-Object {$_.ClassName -eq 'ConsoleWindowClass' -and $pids -contains [int]$_.Pid}){throw 'Visible console in Inno setup tree'}
}
function Run-InnoInteractive([string]$prefix,[string]$customDir=''){
 $args=@('/NORESTART')
 if($customDir){$args+=('/DIR="'+$customDir+'"')}
 $proc=Start-Process -FilePath $setup -ArgumentList $args -PassThru
 $null=$proc.Handle
 try{
  $wiz=$null
  for($i=0;$i -lt 300;$i++){
   if($proc.HasExited){throw "Setup exited before wizard: $($proc.ExitCode)"}
   $wiz=Find-InnoWizard;if($wiz){break};Start-Sleep -Milliseconds 100
  }
  if(!$wiz){throw 'Inno wizard missing'}
  Assert-NoConsole $proc $wiz
  if(![AtlasGuiProbe]::CaptureWindowPng($wiz.Handle,(Join-Path $evidence "$prefix-01-welcome.png"))){throw 'Unable to capture wizard'}
  $installClicked=$false
  $seenPages=0
  for($i=0;$i -lt 100;$i++){
   if($proc.HasExited){throw 'Inno exited before install click'}
   $install=Find-InnoButton $wiz.Handle '^Instalar$'
   if($install){
    if(![AtlasGuiProbe]::CaptureWindowPng($wiz.Handle,(Join-Path $evidence "$prefix-02-ready.png"))){throw 'Ready screen capture failed'}
    [void][AtlasGuiProbe]::ClickButtonAsync($install.Handle);$installClicked=$true;break
   }
   $next=Find-InnoButton $wiz.Handle '^Siguiente\s*>?$'
   if($next){
    $seenPages++
    [void][AtlasGuiProbe]::CaptureWindowPng($wiz.Handle,(Join-Path $evidence ("$prefix-page-"+$seenPages+'.png')))
    [void][AtlasGuiProbe]::ClickButtonAsync($next.Handle)
    Start-Sleep -Milliseconds 500
   }else{Start-Sleep -Milliseconds 150}
  }
  if(!$installClicked -or $seenPages -lt 2){throw 'Inno did not expose expected interactive wizard pages'}
  $finish=$null
  for($i=0;$i -lt 3600;$i++){
   if($proc.HasExited){throw "Setup exited before finish page: $($proc.ExitCode)"}
   if($i -eq 15){[void][AtlasGuiProbe]::CaptureWindowPng($wiz.Handle,(Join-Path $evidence "$prefix-03-installing.png"));Assert-NoConsole $proc $wiz}
   $finish=Find-InnoButton $wiz.Handle '^Finalizar$'
   if($finish){break}
   Start-Sleep -Milliseconds 150
  }
  if(!$finish){throw 'Successful Inno finish page missing'}
  if(![AtlasGuiProbe]::CaptureWindowPng($wiz.Handle,(Join-Path $evidence "$prefix-04-finish.png"))){throw 'Finish capture failed'}
  [void][AtlasGuiProbe]::ClickButtonAsync($finish.Handle)
  if(!$proc.WaitForExit(30000) -or $proc.ExitCode -ne 0){throw 'Interactive Inno setup did not complete successfully'}
 }finally{
  if(!$proc.HasExited){Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue}
 }
}
Remove-AtlasInstall
if(Test-Path -LiteralPath $target){throw 'Interactive target unexpectedly exists'}
Run-InnoInteractive 'inno-clean' $target
$marker=Get-Content -LiteralPath (Join-Path $target '.atlas-installed.json') -Raw|ConvertFrom-Json
if($marker.version -ne '4.1.7' -or $marker.installerVersion -ne '4.1.7'){throw 'Wrong interactive version'}
if((Get-ItemProperty -LiteralPath $reg).InstallLocation -ine $target){throw 'Inno custom path not preserved'}
if(!(Test-Path (Join-Path $target 'runtime\electron\electron.exe'))){throw 'Installed Electron missing'}
New-Item -ItemType Directory -Force -Path (Join-Path $base 'Profile')|Out-Null
$userFile=Join-Path $base 'Profile\inno-interactive-upgrade.txt'
Set-Content -LiteralPath $userFile -Value 'atlas-416-interactive-user-data' -Encoding UTF8
$userHash=Get-AtlasSha256 $userFile
Run-InnoInteractive 'inno-upgrade'
if((Get-AtlasSha256 $userFile) -ne $userHash){throw 'Interactive upgrade altered user profile'}
$lastBackup=(Get-Content -LiteralPath (Join-Path $base 'ultimo-respaldo.txt') -Raw).Trim()
if(!(Test-Path -LiteralPath (Join-Path $lastBackup 'restore.json'))){throw 'Inno upgrade missing rollback backup'}
Remove-AtlasInstall
if((Get-AtlasSha256 $userFile) -ne $userHash){throw 'Uninstall altered user profile'}
Remove-Item -LiteralPath $userFile -Force
Write-Host 'PASS: real Inno interactive clean install, wizard screens, upgrade, backup, and preserved profile.'
