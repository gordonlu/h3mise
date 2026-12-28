@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
pushd "%~dp0" || goto incomplete
if not exist "runtime\node.exe" goto incomplete
if not exist "runtime\ffmpeg.exe" goto incomplete
if not exist "runtime\ffprobe.exe" goto incomplete
if not exist "scripts\launch.mjs" goto incomplete
"runtime\node.exe" "scripts\launch.mjs" %*
set "status=%ERRORLEVEL%"
popd
if not "%status%"=="0" pause
exit /b %status%

:incomplete
echo 请完整解压 ZIP 后再双击 H3Mise.bat，勿单独移动启动文件。
echo Extract the entire ZIP before opening H3Mise.bat. Keep all files together.
echo ZIP をすべて展開してから H3Mise.bat を開いてください。
pause
exit /b 1
