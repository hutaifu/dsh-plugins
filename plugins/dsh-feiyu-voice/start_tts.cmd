@echo off
rem dsh-feiyu-voice · 开机拉起本地 TTS 服务（爱弥斯音色）
rem 由计划任务 FeiyuVoiceTTS 在登录时调用；服务已在跑时什么也不做。

set PYTHONPATH=D:\dsh-workspace\_voice\tts-env;D:\dsh-workspace\_voice\indextts-src\index-tts-main
set PY=D:\ComfyUI\venv\Scripts\python.exe
set SRV=D:\dsh-workspace\dsh-feiyu-voice\tts_server.py
set LOG=D:\dsh-workspace\dsh-feiyu-voice\tts_server.log

rem 已经在监听 8766 就直接退出
powershell -NoProfile -Command "try { $r=Invoke-WebRequest -Uri 'http://127.0.0.1:8766/health' -TimeoutSec 3 -UseBasicParsing; if ($r.StatusCode -eq 200) { exit 0 } } catch {}; exit 1"
if %ERRORLEVEL%==0 exit /b 0

start "" /min "%PY%" "%SRV%" 1>>"%LOG%.out" 2>>"%LOG%"
exit /b 0
