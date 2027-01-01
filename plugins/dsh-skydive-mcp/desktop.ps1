param([string]$Action,[string]$ArgsJson)
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$argsObj = if ($ArgsJson) { $ArgsJson | ConvertFrom-Json } else { [pscustomobject]@{} }
function Out($o) { $o | ConvertTo-Json -Compress -Depth 8 }
if ($Action -eq 'screenshot') {
  $screens = [System.Windows.Forms.Screen]::AllScreens
  $left = ($screens | ForEach-Object {$_.Bounds.Left} | Measure-Object -Minimum).Minimum
  $top = ($screens | ForEach-Object {$_.Bounds.Top} | Measure-Object -Minimum).Minimum
  $right = ($screens | ForEach-Object {$_.Bounds.Right} | Measure-Object -Maximum).Maximum
  $bottom = ($screens | ForEach-Object {$_.Bounds.Bottom} | Measure-Object -Maximum).Maximum
  $bmp = New-Object System.Drawing.Bitmap ($right-$left),($bottom-$top)
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($left,$top,0,0,$bmp.Size); $g.Dispose()
  $ms = New-Object System.IO.MemoryStream; $bmp.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
  Out ([pscustomobject]@{image=[Convert]::ToBase64String($ms.ToArray()); text="Desktop $($right-$left)x$($bottom-$top) captured"}); exit
}
if ($Action -eq 'windows') {
  $src=@'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class WinList { [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h,StringBuilder s,int n); [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out RECT r); public delegate bool EnumProc(IntPtr h,IntPtr l); public struct RECT{public int Left,Top,Right,Bottom;} }
'@
  Add-Type $src -ErrorAction SilentlyContinue
  $list = [System.Collections.Generic.List[object]]::new()
  [WinList]::EnumWindows({ param($h,$l); if([WinList]::IsWindowVisible($h)){ $sb=New-Object Text.StringBuilder 512; [WinList]::GetWindowText($h,$sb,512)|Out-Null; if($sb.Length){$r=New-Object WinList+RECT; [WinList]::GetWindowRect($h,[ref]$r)|Out-Null; $list.Add([pscustomobject]@{title=$sb.ToString();x=$r.Left;y=$r.Top;width=$r.Right-$r.Left;height=$r.Bottom-$r.Top})}}; return $true },[IntPtr]::Zero)|Out-Null
  Out $list; exit
}
$mouseSrc='[DllImport("user32.dll")] public static extern void mouse_event(uint f,uint dx,uint dy,uint d,uint e); [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y); [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern void keybd_event(byte k,byte s,uint f,uint e);'
if ($Action -eq 'click') { Add-Type -MemberDefinition $mouseSrc -Name NativeInput -Namespace SkyDive -ErrorAction SilentlyContinue; [SkyDive.NativeInput]::SetCursorPos([int]$argsObj.x,[int]$argsObj.y)|Out-Null; $down=@{left=0x2;right=0x8;middle=0x20}[$argsObj.button]; $up=$down*2; $n=if($argsObj.clicks){[int]$argsObj.clicks}else{1}; 1..$n|%{[SkyDive.NativeInput]::mouse_event($down,0,0,0,0);[SkyDive.NativeInput]::mouse_event($up,0,0,0,0)}; Out @{ok=$true;x=$argsObj.x;y=$argsObj.y}; exit }
if ($Action -eq 'type') { [System.Windows.Forms.SendKeys]::SendWait($argsObj.text); Out @{ok=$true}; exit }
if ($Action -eq 'key') { [System.Windows.Forms.SendKeys]::SendWait($argsObj.key); Out @{ok=$true;key=$argsObj.key}; exit }
if ($Action -eq 'focus') { $shell=New-Object -ComObject WScript.Shell; $ok=$shell.AppActivate($argsObj.title); Out @{ok=$ok;title=$argsObj.title}; exit }
Out @{error="unknown action"}; exit 1
