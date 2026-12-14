@echo off
REM LeadFlow launcher for Windows (Command Prompt / PowerShell): just double-click or run run.bat
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 22 or newer is required. Install the LTS from https://nodejs.org and reopen this window. & pause & exit /b 1)
node server\setup.js
if not exist node_modules call npm install --no-audit --no-fund
if /i "%1"=="test" (call npm test & goto :eof)
if /i "%1"=="reset" (del /q data\leadflow.db* 2>nul & echo Database reset. & goto :eof)
node --no-warnings server\seed.js
node --no-warnings server\index.js
pause
