import { runPowerShell } from './lib/play.js'

console.log('1) minimal')
let r = await runPowerShell('Write-Output ok')
console.log('  ->', JSON.stringify(r))

console.log('2) add-type')
r = await runPowerShell(`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FeiyuMciT {
  [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
  public static extern int mciSendString(string command, System.Text.StringBuilder ret, int retLen, IntPtr hwnd);
  public static int Send(string command) { return mciSendString(command, null, 0, IntPtr.Zero); }
}
'@
$f = $args[0]
Write-Output ("open -> " + [FeiyuMciT]::Send('open "' + $f + '" type mpegvideo alias t'))
Write-Output ("play -> " + [FeiyuMciT]::Send('play t wait'))
[FeiyuMciT]::Send('close t') | Out-Null
Write-Output 'ok'
`, ['C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\feiyu-test-1793023267759.mp3'])
console.log('  ->', JSON.stringify(r))
process.exit(0)
