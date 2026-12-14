#!/usr/bin/env bash
# Reproduce both independently pinned v1.4 engines; v1.3 remains unchanged.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
LOCK=$(realpath "${1:-$ROOT/vendor/rapier-v14-pid-simd/Cargo.lock}")
UPSTREAM=b716d375efc0201003f0cd9ef7168eee0b62c177
MODE="${2:?scalar or simd required}"
case "$MODE" in scalar|simd) ;; *) exit 2;; esac
test -f "$LOCK"
# The pinned WASM contains absolute source paths; changing them or passing
# remap flags changes its bytes. Atomically claim the exact build directory
# instead of testing then creating it. A concurrent build or existing symlink
# fails closed before any checkout or cleanup. The private directory is owned
# exclusively by this invocation; /tmp's sticky bit prevents other users
# replacing it.
WORK=/tmp/rapier-src
if ! mkdir -m 700 -- "$WORK"; then
  echo "Cannot exclusively claim $WORK; use a clean runner" >&2
  exit 1
fi
LOCKCOPY=""
trap 'rm -rf -- "$WORK"; if [[ -n "$LOCKCOPY" ]]; then rm -f -- "$LOCKCOPY"; fi' EXIT
LOCKCOPY=$(mktemp)
cp "$LOCK" "$LOCKCOPY"
git init "$WORK"
git -C "$WORK" remote add origin https://github.com/dimforge/rapier.git
git -C "$WORK" fetch --depth=1 origin "$UPSTREAM"
git -C "$WORK" checkout --detach FETCH_HEAD
test "$(git -C "$WORK" rev-parse HEAD)" = "$UPSTREAM"
test "$(npm view @dimforge/rapier3d-deterministic@0.21.0 gitHead)" = "$UPSTREAM"
rustup toolchain install 1.100.1 --profile minimal --target wasm32-unknown-unknown
export RUSTUP_TOOLCHAIN=1.100.1
unset RUSTFLAGS
cd "$WORK/bindings/typescript"
python3 - <<'PY'
from pathlib import Path
p=Path('src/control/pid_controller.rs')
s=p.read_text()
for axis in ('y','z'):
    old=f'if axes.contains(AxesMask::LIN_{axis.upper()}) {{\n            self.controller.pd.lin_kd.x = kd;'
    new=old.replace('lin_kd.x',f'lin_kd.{axis}')
    assert s.count(old)==1,old
    s=s.replace(old,new)
p.write_text(s)
PY
cargo run -p prepare_builds -- -d dim3 -f deterministic
cp "$LOCKCOPY" Cargo.lock
cargo metadata --locked --format-version 1 > /dev/null
cd builds/rapier3d-deterministic
npm install --no-audit --no-fund
test "$(node -p "require('wasm-pack/package.json').version")" = '0.12.1'
if [[ "$MODE" == simd ]]; then
python3 - <<'PY'
from pathlib import Path
p=Path('Cargo.toml')
s=p.read_text()
a="'--enable-bulk-memory',"
assert s.count(a)==1
p.write_text(s.replace(a,a+"\n    '--enable-simd',"))
PY
fi
if [[ "$MODE" == simd ]]; then export RUSTFLAGS='-C target-feature=+simd128'; else unset RUSTFLAGS; fi
npx --no-install wasm-pack build --release
cmp ../../Cargo.lock "$LOCKCOPY"
sed -i 's#dimforge_rapier#@dimforge/rapier#g;s/"rapier_wasm3d_bg.wasm"/"*"/g' pkg/package.json
(cd pkg && npm pkg delete sideEffects && npm pkg set 'sideEffects[0]'="./*.js")
rm -f pkg/.gitignore
# Patch the pinned upstream TypeScript wrapper before compiling it. Both
# the corrected Rust binary and the generated JavaScript receive new digests.
python3 - <<'PY'
from pathlib import Path
p=Path('../../src.ts/control/pid_controller.ts')
s=p.read_text()
for gain in ('ki','kd'):
    old=f'this.raw.set_kp({gain}, axes);'
    assert s.count(old)==1,old
    s=s.replace(old,f'this.raw.set_{gain}({gain}, axes);')
p.write_text(s)
PY
npm run build:ts
test -f pkg/rapier.js
test -f pkg/rapier_wasm3d_bg.js
case "$MODE" in
  scalar) EXPECTED=7d1fcf99fc8d3196b8009382c7129357b14b371e8e9528e8c8cf933c87622b59 ;;
  simd) EXPECTED=b6d421ecddb31ab002d3295208a3133037e195e2db0a10a8b5f2245d9ca5ed66 ;;
esac
echo "$EXPECTED  pkg/rapier_wasm3d_bg.wasm" | sha256sum --check
echo "RESEARCH_WASM_SHA256=$EXPECTED"
# Only the candidate's immutable generated package is replaced; no npm
# installation and no existing v1.3 runtime is mutated by this script.
DEST="$ROOT/vendor/rapier-v14-pid-$MODE"
STAGE=$(mktemp -d "$ROOT/vendor-rapier-v14-simd.XXXXXX")
mkdir -p "$STAGE/pkg"
cp -a pkg/. "$STAGE/pkg/"
cp "$LOCKCOPY" "$STAGE/Cargo.lock"
cp "$WORK/LICENSE" "$STAGE/LICENSE" 2>/dev/null || cp "$WORK/LICENSE.txt" "$STAGE/LICENSE" 2>/dev/null || cp "$STAGE/pkg/LICENSE" "$STAGE/LICENSE"
python3 - "$ROOT" "$STAGE" "$UPSTREAM" "$EXPECTED" "$MODE" <<'PY'
import hashlib,json,pathlib,sys
root,stage,source,expected,mode=map(str,sys.argv[1:])
p=pathlib.Path(stage)
import importlib.util
spec=importlib.util.spec_from_file_location('audit_wasm_determinism',pathlib.Path(root)/'scripts/audit-wasm-determinism.py')
assert spec and spec.loader
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
audit_wasm=module.audit_wasm
report=audit_wasm(p/'pkg/rapier_wasm3d_bg.wasm')
assert not report['decodeErrors'],report['decodeErrors']
assert (report['standardSimdOpcodes']>0)==(mode=='simd'),report
assert report['relaxedSimdOpcodes']==0 and report['atomicOpcodes']==0 and report['sharedMemoryCount']==0 and not report['disallowedImports'],report
print(json.dumps(report,indent=2))
files={f.relative_to(p).as_posix():hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted(p.rglob('*')) if f.is_file()}
assert files['pkg/rapier_wasm3d_bg.wasm']==expected
(p/'manifest.json').write_text(json.dumps({'sourceCommit':source,'rustVersion':'1.100.1','wasmSha256':expected,'mode':mode,'nativePidAxisFix':True,'files':files},indent=2)+'\n')
PY
mkdir -p "$(dirname "$DEST")"
if [[ -e "$DEST" ]]; then
  diff -qr "$DEST" "$STAGE" || { echo 'Rebuilt package differs from committed package'; rm -rf "$STAGE"; exit 1; }
  rm -rf "$STAGE"
else
  mv "$STAGE" "$DEST"
fi
