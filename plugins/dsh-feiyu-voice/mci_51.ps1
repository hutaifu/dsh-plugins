$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MciTest {
  [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
  public static extern int mciSendString(string command, System.Text.StringBuilder ret, int retLen, IntPtr hwnd);
  public static int Send(string command) { return mciSendString(command, null, 0, IntPtr.Zero); }
}
'@
$f = $args[0]
Write-Output ("running in: " + $PSVersionTable.PSVersion + " / " + [System.Threading.Thread]::CurrentThread.ApartmentState)
$sw = [Diagnostics.Stopwatch]::StartNew()
Write-Output ("open -> " + [MciTest]::Send('open "' + $f + '" type mpegvideo alias t') + " (" + $sw.ElapsedMilliseconds + "ms)")
Write-Output ("play -> " + [MciTest]::Send('play t wait') + " (" + $sw.ElapsedMilliseconds + "ms)")
[MciTest]::Send('close t') | Out-Null
Write-Output 'ok'
