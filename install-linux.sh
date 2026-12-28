#!/usr/bin/env bash
# Build Music Room and install it, in one step (Ubuntu, Debian and relatives).
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

command -v npm >/dev/null || { echo "Node.js 22 or newer is needed: https://nodejs.org"; exit 1; }
command -v apt-get >/dev/null || { echo "This script needs apt (Ubuntu or Debian). Use 'npm run dist' instead."; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' \
  || { echo "Node.js 22 or newer is needed. You have $(node -v)."; exit 1; }

SUDO=""
[ "$(id -u)" -eq 0 ] || SUDO="sudo"

echo "1/3 Downloading dependencies"
npm install
echo "2/3 Building the app"
rm -f dist/*.deb
npx electron-builder --linux deb --publish never
echo "3/3 Installing"
# pulseaudio-utils provides the recorder used for sharing PC sound
$SUDO apt-get install -y --reinstall ./dist/*.deb
$SUDO apt-get install -y pulseaudio-utils

echo "Done. Open Music Room from your app menu, or run: music-room"
