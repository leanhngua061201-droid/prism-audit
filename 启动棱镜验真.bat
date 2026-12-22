@echo off
chcp 65001 >nul
title 棱镜验真 · PrismAudit
if exist "%~dp0dist\棱镜验真.exe" (
  start "" "%~dp0dist\棱镜验真.exe"
) else (
  cd /d "%~dp0"
  node build\prism-audit.cjs
)
