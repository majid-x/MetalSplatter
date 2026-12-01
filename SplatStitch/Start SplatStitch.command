#!/bin/bash
# Double-click to start SplatStitch on macOS.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v npm >/dev/null 2>&1; then
  osascript -e 'display alert "SplatStitch needs Node.js" message "Install it from nodejs.org, then double-click this again."'
  exit 1
fi
if [ ! -d node_modules/electron/dist ] || [ ! -d node_modules/@playcanvas/supersplat-viewer ]; then
  echo "First launch: installing (about a minute)…"
  npm install || { read -r -p "Install failed. Press Enter to close."; exit 1; }
fi
npm start >/dev/null 2>&1 &
disown
sleep 2
osascript -e 'tell application "Terminal" to close (every window whose name contains "Start SplatStitch")' >/dev/null 2>&1 &
exit 0
