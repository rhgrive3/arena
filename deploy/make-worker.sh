#!/usr/bin/env bash
# Usage: make-worker.sh <worker-name>
# Run in a project root after `npm run build` has produced dist/index.html.
# Writes worker.js (serves dist/index.html and every other file under dist/)
# and wrangler.jsonc. Works for single-file builds and split builds whose dist/
# carries extra assets (e.g. game-data/*.js chunks, served as text/javascript).
# Optional server API: if the project has worker/api.ts, it must export handleApi(request, env, ctx);
# requests under /api/ go to it, its other exports (e.g. Durable Object classes) are re-exported,
# and worker/wrangler.json (bindings, migrations) is merged into wrangler.jsonc.
set -euo pipefail
name=${1:?worker name required}
test -f dist/index.html || { echo "::error::dist/index.html not found" >&2; exit 1; }

imports=$(mktemp)
entries=$(mktemp)
text_exts=$(mktemp)
data_exts=$(mktemp)
i=0
while IFS= read -r f; do
  rel=${f#dist/}
  ext=$(printf '%s' "${rel##*.}" | tr '[:upper:]' '[:lower:]')
  # JS/CSS/text assets (e.g. split game-data chunks) import as Text;
  # binary assets import as Data (ArrayBuffer).
  case "$ext" in
    js|mjs|css|txt|json|svg) echo "$ext" >> "$text_exts" ;;
    *) echo "$ext" >> "$data_exts" ;;
  esac
  case "$ext" in
    jpg|jpeg) ct=image/jpeg ;;
    png) ct=image/png ;;
    webp) ct=image/webp ;;
    gif) ct=image/gif ;;
    svg) ct=image/svg+xml ;;
    ico) ct=image/x-icon ;;
    mp3) ct=audio/mpeg ;;
    ogg) ct=audio/ogg ;;
    wav) ct=audio/wav ;;
    woff2) ct=font/woff2 ;;
    woff) ct=font/woff ;;
    ttf) ct=font/ttf ;;
    otf) ct=font/otf ;;
    json) ct=application/json ;;
    css) ct=text/css ;;
    js|mjs) ct=text/javascript ;;
    txt) ct=text/plain ;;
    wasm) ct=application/wasm ;;
    *) ct=application/octet-stream ;;
  esac
  path=$(python3 -c 'import sys, urllib.parse; print(urllib.parse.quote("/" + sys.argv[1]))' "$rel")
  echo "import f$i from \"./dist/$rel\";" >> "$imports"
  echo "  \"$path\": [f$i, \"$ct\"]," >> "$entries"
  i=$((i + 1))
done < <(find dist -type f ! -name index.html | sort)

api=""
if [ -f worker/api.ts ]; then api=1; fi

{
  echo 'import html from "./dist/index.html";'
  if [ -n "$api" ]; then
    echo 'import { handleApi } from "./worker/api.ts";'
    echo 'export * from "./worker/api.ts";'
  fi
  cat "$imports"
  echo 'const files = {'
  cat "$entries"
  echo '};'
  cat <<'JS'
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    // typeof is safe even when no API module declared handleApi.
    if (typeof handleApi === "function" && pathname.startsWith("/api/")) return handleApi(request, env, ctx);
    const file = files[pathname];
    if (file) {
      return new Response(file[0], {
        headers: { "content-type": file[1], "cache-control": "public, max-age=86400" },
      });
    }
    return new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
    });
  },
};
JS
} > worker.js
rm -f "$imports" "$entries"

# Scope asset globs to dist/ so "**/*.js" never matches worker.js itself.
# Both dist/*.ext and dist/**/*.ext: "**" alone does not match direct children.
text_globs=$(sort -u "$text_exts" | awk 'NF{printf ", \"**/dist/*.%s\", \"**/dist/**/*.%s\"", $0, $0}')
data_globs=$(sort -u "$data_exts" | awk 'NF{printf "%s\"**/dist/*.%s\", \"**/dist/**/*.%s\"", (n++ ? ", " : ""), $0, $0}')
rm -f "$text_exts" "$data_exts"
data_rule=""
if [ -n "$data_globs" ]; then
  data_rule=",
    { \"type\": \"Data\", \"globs\": [$data_globs], \"fallthrough\": false }"
fi
cat > wrangler.jsonc <<JSON
{
  "name": "$name",
  "main": "worker.js",
  "compatibility_date": "2026-11-01",
  "rules": [
    { "type": "Text", "globs": ["**/*.html"$text_globs], "fallthrough": false }$data_rule
  ]
}
JSON
if [ -n "$api" ] && [ -f worker/wrangler.json ]; then
  python3 -I - wrangler.jsonc worker/wrangler.json <<'PY'
import json, sys
config_path, extra_path = sys.argv[1], sys.argv[2]
config = json.load(open(config_path))
extra = json.load(open(extra_path))
for key in ("name", "main", "rules"):
    extra.pop(key, None)
config.update(extra)
json.dump(config, open(config_path, "w"), indent=2)
PY
  echo "Merged worker/wrangler.json into wrangler.jsonc"
fi
echo "Generated worker.js with $i asset(s) and wrangler.jsonc (name: $name)"
