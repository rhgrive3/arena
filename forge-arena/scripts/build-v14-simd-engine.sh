#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
exec bash "$ROOT/scripts/build-v14-pid-engine.sh" "${1:-$ROOT/vendor/rapier-v14-pid-simd/Cargo.lock}" simd
