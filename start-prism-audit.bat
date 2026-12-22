@echo off
chcp 65001 >nul
title PrismAudit
if exist "%~dp0dist\PrismAudit-win-x64.exe" (
  start "" "%~dp0dist\PrismAudit-win-x64.exe"
) else (
  cd /d "%~dp0"
  node build\prism-audit.cjs
)
