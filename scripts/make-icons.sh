#!/usr/bin/env bash
# Regenerates every app icon and the browser favicon from app/src-tauri/icons/source/icon.svg.
#
# Chrome renders the SVG (ImageMagick's own SVG renderer drops the blur), and Tauri's CLI cuts
# the platform sizes.
# Needs: pnpm deps installed in app/, a Chrome or Chromium binary, ImageMagick (`magick`).
# Usage: scripts/make-icons.sh
set -euo pipefail

cd "$(dirname "$0")/.."
ICONS=app/src-tauri/icons
CHROME=$(command -v chromium || command -v chromium-browser || command -v google-chrome || true)
[[ -n $CHROME ]] || { echo "error: no chromium or google-chrome on PATH" >&2; exit 1; }
command -v magick >/dev/null || { echo "error: ImageMagick (magick) not on PATH" >&2; exit 1; }

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

{ echo '<body style="margin:0">'; cat "$ICONS/source/icon.svg"; } >"$TMP/icon.html"
"$CHROME" --headless=new --disable-gpu --hide-scrollbars --user-data-dir="$TMP/profile" \
  --default-background-color=00000000 --window-size=1024,1024 --screenshot="$TMP/icon.png" \
  "file://$TMP/icon.html" >/dev/null 2>&1

(cd app && pnpm exec tauri icon "$TMP/icon.png" -o "$TMP/out") >/dev/null
# only the sizes the app ships: the CLI also writes iOS and Android sets
for f in "$ICONS"/*.png "$ICONS"/icon.ico "$ICONS"/icon.icns; do cp "$TMP/out/$(basename "$f")" "$f"; done
cp "$ICONS/32x32.png" app/static/favicon.png

echo "wrote $ICONS and app/static/favicon.png"
