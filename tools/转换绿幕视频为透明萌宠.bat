@echo off
setlocal
if "%~1"=="" goto :usage
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0greenscreen_to_webm.ps1" -InputPath "%~1"
echo.
pause
exit /b %errorlevel%

:usage
echo ============================================================
echo  Pet Gatekeeper 绿幕猫狗视频一键转透明工具
echo  用法：把绿幕猫狗视频 mp4 / mov / webm 直接拖到本图标上即可！
echo ============================================================
pause
exit /b 1
