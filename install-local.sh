#!/bin/sh
# The Paseo daemon cannot read ~/Desktop (macOS privacy protection), so mirror the repo to ~/paseo-poolbar
# and install/reload the plugin from there. Edit in this repo, then run this script.
set -e
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/paseo-poolbar"
PASEO="${PASEO_BIN:-/Applications/Paseo.app/Contents/Resources/bin/paseo}"
mkdir -p "$DEST"
rsync -a --delete --exclude .git --exclude node_modules --exclude coverage "$SRC/" "$DEST/"
if "$PASEO" plugin ls poolbar >/dev/null 2>&1; then "$PASEO" plugin reload poolbar; else "$PASEO" plugin install "$DEST"; fi
"$PASEO" plugin ls poolbar
