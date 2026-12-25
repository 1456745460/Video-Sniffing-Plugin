@echo off
setlocal DisableDelayedExpansion
"%~dp0..\.venv\Scripts\python.exe" -I "%~dp0host.py"
