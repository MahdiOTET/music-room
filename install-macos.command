#!/usr/bin/env bash
# Build Music Room for this Mac and copy it to Applications, in one step.
set -euo pipefail
cd "$(dirname "$0")"

command -v npm >/dev/null || { echo "Node.js 22 or newer is needed: https://nodejs.org"; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' \
  || { echo "Node.js 22 or newer is needed. You have $(node -v)."; exit 1; }

echo "1/3 Downloading dependencies"
npm install
echo "2/3 Building the app"
rm -rf dist
npx electron-builder --mac dir --publish never
echo "3/3 Copying to Applications"
app="$(find dist -maxdepth 2 -name 'Music Room.app' -print -quit)"
[ -n "$app" ] || { echo "The built app was not found in dist."; exit 1; }
target="/Applications/Music Room.app"
[ -w /Applications ] || { mkdir -p "$HOME/Applications"; target="$HOME/Applications/Music Room.app"; }
rm -rf "$target"
ditto "$app" "$target"

echo "Done. Music Room is at: $target"
