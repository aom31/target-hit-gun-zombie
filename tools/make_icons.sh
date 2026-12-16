#!/bin/sh
# Renders the home-screen icons from web/img/icon.svg (needs rsvg-convert: brew install librsvg).
# Run after changing the SVG, then commit the PNGs: make icons
set -e
cd "$(dirname "$0")/../web/img"
rsvg-convert -w 192 -h 192 icon.svg -o icon-192.png
rsvg-convert -w 512 -h 512 icon.svg -o icon-512.png
rsvg-convert -w 180 -h 180 icon.svg -o apple-touch-icon.png
# Android crops "maskable" icons to a circle/squircle: only the central 80% is safe,
# so the art is shrunk around the centre for that one.
tmp="$(mktemp -t icon-maskable).svg"
sed 's|<g id="art">|<g id="art" transform="translate(256 256) scale(.74) translate(-256 -256)">|' icon.svg > "$tmp"
rsvg-convert -w 512 -h 512 "$tmp" -o icon-maskable.png
rm -f "$tmp"
ls -l icon-192.png icon-512.png apple-touch-icon.png icon-maskable.png
