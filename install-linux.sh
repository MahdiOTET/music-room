#!/usr/bin/env bash
# Install what Music Room needs, start the server and open it in the browser.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

command -v node >/dev/null || { echo "Node.js 22 or newer is needed: https://nodejs.org"; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' \
  || { echo "Node.js 22 or newer is needed. You have $(node -v)."; exit 1; }

echo "Downloading dependencies..."
npm install

echo
echo "Starting Music Room. Keep this window open while people are using the room."
echo "Press Ctrl+C to stop the server."
echo
export MUSIC_ROOM_OPEN=1
node server/index.js
