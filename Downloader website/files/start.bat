@echo off
setlocal
title Download It
cd /d "%~dp0"
if exist "%LOCALAPPDATA%\Download It\bin\ffmpeg.exe" set "PATH=%LOCALAPPDATA%\Download It\bin;%PATH%"
if exist "%~dp0.venv\Scripts\yt-dlp.exe" set "PATH=%~dp0.venv\Scripts;%PATH%"
if not defined PORT set "PORT=3000"
start "" http://127.0.0.1:%PORT%/
node server.js
pause
