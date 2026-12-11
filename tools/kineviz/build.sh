#!/bin/sh
# Regenerates web/vendor/kineviz-gl.umd.js, kineviz-gl.css and the role icon font.
# The star map uses the official browser build of @kineviz/gl from npm (dist/kineviz-gl.umd.js: global KinevizGL,
# React and three included, every export of the package plus mount). It is copied as is, with its license files.
# Role icons come from Tabler Icons (MIT); icons.py subsets the ones we use and needs python3 with fonttools.
# Role 3D models: Quaternius' RobotExpressive and Robot Enemy Flying (both CC0), recoloured per role with a baked pose;
# the results live in web/vendor/models/. The scripts to redo them are in robots/ (setA.mjs holds each role's colour, pose and expression);
# they need the original models downloaded first and are not run by this script.
# To upgrade @kineviz/gl: bump the version in package.json, then run this script.
set -eu
cd "$(dirname "$0")"
npm install --no-audit --no-fund --silent
VENDOR=../../web/vendor
GL=node_modules/@kineviz/gl
cp "$GL/dist/kineviz-gl.umd.js" "$VENDOR/kineviz-gl.umd.js"
cp "$GL/dist/kineviz-gl.css" "$VENDOR/kineviz-gl.css"
cp "$GL/LICENSE" "$VENDOR/kineviz-gl.LICENSE"
cp "$GL/THIRD_PARTY_LICENSES" "$VENDOR/kineviz-gl.THIRD_PARTY_LICENSES"
rm -f "$VENDOR/kineviz-gl.NOTICE"   # shipped by @kineviz/gl up to 0.11; its list now opens THIRD_PARTY_LICENSES
python3 icons.py "$VENDOR"
shasum -a 256 "$VENDOR/kineviz-gl.umd.js" "$VENDOR/kineviz-gl.css" "$VENDOR/role-icons.woff" | sed "s#$VENDOR/##" > "$VENDOR/kineviz-gl.sha256"
echo "Done: @kineviz/gl $(node -p "require('./$GL/package.json').version"), $(du -h "$VENDOR/kineviz-gl.umd.js" | cut -f1)"
