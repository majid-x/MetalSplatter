@echo off
rem Double-click to start SplatStitch on Windows.
cd /d "%~dp0"
where npm >nul 2>nul
if errorlevel 1 (
  echo SplatStitch needs Node.js - install it from https://nodejs.org and run this again.
  pause
  exit /b 1
)
if not exist "node_modules\electron\dist" (
  echo First launch: installing, about a minute...
  call npm install
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
start "" /b cmd /c "npm start"
exit /b 0
