@echo off
rem ASCII-only wrapper; DSH cookie 431 one-shot patch executor
set LOGF=D:\dsh-workspace\dsh-cookie-fix\executor.log
echo [boot] %date% %time% >> "%LOGF%" 2>&1
"C:\Users\NINGMEI\.dsh\bili-duty\python\python.exe" "D:\dsh-workspace\dsh-cookie-fix\executor.py" >> "%LOGF%" 2>&1
echo [boot] exit=%ERRORLEVEL% >> "%LOGF%" 2>&1
