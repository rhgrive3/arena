#!/usr/bin/env bash
# Cloudflare Workers Builds entry point (Build command).
# Usage: bash deploy/build-game-zip.sh <folder> <worker-name>
# Takes the newest ZIP in <folder>, unzips it, runs npm ci and npm run build
# (single-file Vite build), and writes the Worker files to .build/<worker-name>/.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
folder=${1:?folder required}
name=${2:?worker name required}

zip=$(ls "$root/$folder"/*.zip | tail -n1)
echo "Using $zip"
out="$root/.build/$name"
rm -rf "$out" && mkdir -p "$out/src"
# Python handles LZMA-compressed ZIPs that the unzip command cannot read.
python3 -I -c "import zipfile, sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$zip" "$out/src"

pkg=$(find "$out/src" -maxdepth 3 -name package.json -not -path '*/node_modules/*' | head -n1)
proj=$(dirname "$pkg")
cd "$proj"
npm ci --no-audit --no-fund
npm run build
test -f dist/index.html || { echo "dist/index.html not found" >&2; exit 1; }
bash "$root/deploy/make-worker.sh" "$name"
echo "$proj/wrangler.jsonc" > "$out/config-path"
echo "Build ready: $proj"
