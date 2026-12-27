# 启动本地 IndexTTS2 服务（dsh-feiyu-voice 的宁姚/爱弥斯/月婵音色靠它）。
#
# 为什么用 PowerShell 而不用 cmd 的 start：
#   cmd 的 `start "title" /min prog args >> log 2>> log` 在本机会把子进程一起带走 ——
#   实测 2026-11-20 07:54：脚本报 "[tts] launched"，但 10 秒后进程数为 0。
#   Start-Process 才是稳的（插件里的 ensureLocal 也是用它，实测能自动拉起来）。
#
# 幂等：已经在线就什么都不做（模型占显存，重复起会 OOM）。

$ErrorActionPreference = 'Continue'

$py    = 'D:\ComfyUI\venv\Scripts\python.exe'
$srv   = 'D:\dsh-workspace\dsh-feiyu-voice\tts_server.py'
$log   = 'D:\dsh-workspace\dsh-feiyu-voice\tts_server.log'
$env:PYTHONPATH = 'D:\dsh-workspace\_voice\tts-env;D:\dsh-workspace\_voice\indextts-src\index-tts-main'

# 已经在线？
$online = $false
try {
  $null = Invoke-WebRequest -Uri 'http://127.0.0.1:8766/health' -TimeoutSec 2 -UseBasicParsing
  $online = $true
} catch {
  $online = $false
}
if ($online) {
  Write-Output '[tts] already online'
  exit 0
}

# 端口还没监听，但进程可能已经在加载模型（要 20-40 秒）。
# 只看端口会漏掉这个窗口 —— 两个启动器挤在一起会起两份，显存直接 OOM。
# 所以这里再查一次「有没有已经在跑的 tts_server.py 进程」。
$running = Get-CimInstance Win32_Process -Filter "Name like 'python%'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like '*tts_server.py*' }
if ($running) {
  Write-Output "[tts] already starting (pid=$($running.ProcessId -join ','))"
  exit 0
}

if (-not (Test-Path $py)) {
  Write-Output "[tts] python not found: $py"
  exit 1
}

try {
  $p = Start-Process -FilePath $py `
    -ArgumentList $srv `
    -WorkingDirectory 'D:\dsh-workspace\dsh-feiyu-voice' `
    -RedirectStandardError $log `
    -RedirectStandardOutput "$log.out" `
    -WindowStyle Hidden `
    -PassThru
  Write-Output "[tts] launched pid=$($p.Id)"
} catch {
  Write-Output "[tts] launch failed: $($_.Exception.Message)"
  exit 1
}
exit 0
