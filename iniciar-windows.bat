@echo off
title PanelMC
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Falta Node.js. Instalalo desde https://nodejs.org ^(version LTS^) y vuelve a abrir este archivo.
  start https://nodejs.org
  pause
  exit /b
)
node server.js
pause
