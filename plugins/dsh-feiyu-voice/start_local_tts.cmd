@echo off
REM 拉起本地 IndexTTS2（dsh-feiyu-voice 的宁姚/爱弥斯/月婵音色靠它）。
REM 幂等：已经在跑就什么都不做。
REM 为什么要有这个：「装在、会动、没人叫」—— 插件里的 ensureLocal 会在第一次说话时
REM 拉起服务，但要等 ~32 秒（加载模型）。开机就把它拉起来，第一句话就不用等。

setlocal
set PY=D:\ComfyUI\venv\Scripts\python.exe
set SRV=D:\dsh-workspace\dsh-feiyu-voice\tts_server.py
set LOG=D:\dsh-workspace\dsh-feiyu-voice\tts_server.log
set PYTHONPATH=D:\dsh-workspace\_voice\tts-env;D:\dsh-workspace\_voice\indextts-src\index-tts-main

REM 先探一下：已经在线就别重复起（模型占显存，重复起会 OOM）
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:8766/health' -TimeoutSec 2 -UseBasicParsing; exit 0 } catch { exit 1 }"
if %ERRORLEVEL%==0 (
  echo [tts] already online
  exit /b 0
)

if not exist "%PY%" (
  echo [tts] python not found: %PY%
  exit /b 1
)

start "feiyu-local-tts" /min "%PY%" "%SRV%" >> "%LOG%.autostart.out" 2>> "%LOG%.autostart.out"
echo [tts] launched
exit /b 0
