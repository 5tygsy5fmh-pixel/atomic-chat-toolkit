@echo off
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js не найден. Установите его с https://nodejs.org и откройте это окно заново.
  pause
  exit /b 1
)
node "%~dp0bin\atct.mjs" %*
