@echo off
rem Install what Music Room needs, start the server and open it in the browser.
setlocal
cd /d "%~dp0"

where node >nul 2>nul || (echo Node.js 22 or newer is needed: https://nodejs.org & pause & exit /b 1)
node -e "process.exit(Number(process.versions.node.split('.')[0])>=22?0:1)" || (echo Node.js 22 or newer is needed. You have: & node -v & pause & exit /b 1)

echo Downloading dependencies...
call npm install || (echo Could not download dependencies. See the messages above. & pause & exit /b 1)

set MUSIC_ROOM_OPEN=1
echo.
echo Starting Music Room. Keep this window open while people are using the room.
echo Press Ctrl+C to stop the server.
echo.
node server\index.js
pause
