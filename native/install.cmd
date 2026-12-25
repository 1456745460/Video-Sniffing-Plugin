@echo off
setlocal DisableDelayedExpansion
where py.exe >nul 2>&1
if errorlevel 1 (
    python "%~dp0install.py" %*
) else (
    py -3 "%~dp0install.py" %*
)
set "result=%errorlevel%"
pause
exit /b %result%
