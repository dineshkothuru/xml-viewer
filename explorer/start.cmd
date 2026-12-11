@echo off
rem Starts XML Explorer on this computer only and opens it in your browser.
rem Needs Node.js 22.13 or newer (it has SQLite built in). Close this window to stop.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org and run this again. & pause & exit /b 1)
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:3044"
node --disable-warning=ExperimentalWarning server.mjs
pause
