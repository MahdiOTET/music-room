@echo off
rem Build Music Room and run its installer, in one step.
setlocal
cd /d "%~dp0"

where node >nul 2>nul || (echo Node.js 22 or newer is needed: https://nodejs.org & goto :fail)
node -e "process.exit(Number(process.versions.node.split('.')[0])>=22?0:1)" || (echo Node.js 22 or newer is needed. & goto :fail)

echo 1/3 Downloading dependencies
call npm install || goto :fail
echo 2/3 Building the app
if exist dist rmdir /s /q dist
call npx electron-builder --win nsis --publish never || goto :fail
echo 3/3 Installing
for %%f in ("dist\*Setup*.exe") do (
  start /wait "" "%%f" || goto :fail
  echo Done. Open Music Room from the Start menu.
  pause
  exit /b 0
)
echo The installer was not found in the dist folder.
:fail
echo Installation did not finish. See the messages above.
pause
exit /b 1
