#!/usr/bin/env bash
# vibescroll one-shot setup for macOS — double-click me (runs in Terminal).
cd "$(dirname "$0")" || exit 1
if ! command -v node > /dev/null 2>&1; then
  echo "Node.js is required but was not found on your PATH."
  echo "Install it from https://nodejs.org/ then run this again."
  read -r -p "Press Enter to close..."
  exit 1
fi
node setup.js
read -r -p "Press Enter to close..."
