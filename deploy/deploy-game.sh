#!/usr/bin/env bash
# Cloudflare Workers Builds deploy step (Deploy command).
# Usage: bash deploy/deploy-game.sh <worker-name>
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
name=${1:?worker name required}
cfg=$(cat "$root/.build/$name/config-path")
cd "$(dirname "$cfg")"
npx --yes wrangler@4.162.0 deploy
