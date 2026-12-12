#!/usr/bin/env bash
set -euo pipefail
repo=$(git rev-parse --show-toplevel)
work="${RUNNER_TEMP:-/tmp}/r15-assembly"
out="$repo/r15-output"
mkdir -p "$work" "$out"
exec > >(tee "$out/assembly.log") 2>&1
base=f78d2706fa0f301b87a09d354c661141b54f5bb6
r3=1849c6105896793c73c05c2f540997c5578d9aee
r4=983da0aa689c15bf56aaff31b2781f28ebbd6941
gpu=627fb2e34fe3c3fc403c47ac4df50d91cc6bb37e
old=9d6b3539cc15ea20166f880606d489f81e896e03
for ref in "$base" "$r3" "$r4" "$gpu" "$old"; do
  git cat-file -e "$ref^{commit}" || git fetch --no-tags origin "$ref"
done
git show "$base:minecraft-web-r15-reviewed-v7-verified-source.zip" > "$work/base.zip"
echo "f935cc463cb9c3fdd859ae81b71f0c6d0d16293dcaa1d908e65e67705a74e78a  $work/base.zip" | sha256sum -c -
git show "$r3:patches/integrated-r15-v7-cpu-world-mem.patch" > "$work/r3.patch"
git show "$r4:patches/integrated-r15-v7-cpu-world-mem.patch" > "$work/r4.patch"
echo "89a52c8748330cc03134c4651d1a5057117afb3fe0d60e32efbf43b4f5de5630  $work/r4.patch" | sha256sum -c -
git show "$gpu:gpu_final_20261212/r15-v7-gpu-opt-20261212.patch" > "$work/gpu.patch"
git show "$old:integrated_final_20261212/r15-v7-integrated-cpu-gpu-20261212.patch" > "$work/old.patch"
# R3 was exported without binary data. Restore only the identical WASM blob
# from the fully indexed R4 patch, checking both abbreviated and full hashes.
python3 - "$work/r3.patch" "$work/r4.patch" "$work/old.patch" <<'PY'
import sys, re, pathlib
p3,p4,po=map(pathlib.Path,sys.argv[1:])
def sections(p):
    return re.split(r'(?=^diff --git )',p.read_text(),flags=re.M)
def wasm(p):
    return next(s for s in sections(p) if s.startswith('diff --git a/src/world/wasm/rtree.wasm b/'))
a,b,c=map(wasm,(p3,p4,po))
idx=lambda s: re.search(r'^index ([0-9a-f]+)\.\.([0-9a-f]+)',s,re.M).groups()
assert all(y.startswith(x) for x,y in zip(idx(a),idx(b)))
assert idx(b)==idx(c) and b.split('GIT binary patch',1)[1]==c.split('GIT binary patch',1)[1]
assert 'Binary files ' in a
p3.write_text(p3.read_text().replace(a,b,1))
print('R3 WASM binary patch reconstructed from identical R4 and integrated blob')
PY
base64 -d "$repo/r15_r4_audit/audit.patch.gz.b64" | gzip -dc > "$work/audit.patch"
echo "5f97013dabc3bf969c4fed480055a1835af0bf54a20547828671077ab6f19317  $work/audit.patch" | sha256sum -c -
unzip -q "$work/base.zip" -d "$work"
cd "$work/source"
git init -q
git config user.name 'R15 Integration'
git config user.email 'r15-integration@example.invalid'
git add -f .
git commit -qm 'Exact v7 baseline'
git tag baseline-v7
git branch audit-baseline
git branch gpu-only
git branch cpu-r4
git apply --check "$work/r3.patch"
git apply "$work/r3.patch"
git add -A
git commit -qm 'CPU R3'
git tag cpu-r3
git apply -R --check "$work/r3.patch"
git apply -R "$work/r3.patch"
git apply --check "$work/old.patch"
git apply "$work/old.patch"
git add -A
git commit -qm 'Previously integrated R3 + final GPU, including integration fixes'
git tag old-integrated
git branch integrated
git switch cpu-r4
git apply --check "$work/r4.patch"
git apply "$work/r4.patch"
git add -A
git commit -qm 'CPU R4 exact patch'
git tag cpu-r4-source
# Reparent exact R4 content on R3 for a semantic three-way merge, preserving R4 reversions.
r4tree=$(git rev-parse 'cpu-r4-source^{tree}')
r4child=$(printf 'CPU R4 content based on R3\n' | git commit-tree "$r4tree" -p cpu-r3)
git branch cpu-r4-on-r3 "$r4child"
git switch gpu-only
git apply --check "$work/gpu.patch"
git apply "$work/gpu.patch"
git add -A
git commit -qm 'GPU final exact patch'
git tag gpu-final-source
git switch integrated
# GPU-specific paths must match published GPU patch; exclude .gitignore and engine integration.
while IFS= read -r p; do
  case "$p" in .gitignore|src/game/engine.ts) continue;; esac
  git diff --exit-code gpu-final-source old-integrated -- "$p"
done < <(git diff --name-only baseline-v7 gpu-final-source)
git merge --no-ff --no-edit cpu-r4-on-r3
git tag integrated-r4
# Exact CPU R4 paths, including reverted files from R3, excluding the shared engine.
while IFS= read -r p; do
  case "$p" in src/game/engine.ts) continue;; esac
  git diff --exit-code cpu-r4-source integrated-r4 -- "$p"
done < <( { git diff --name-only baseline-v7 cpu-r4-source; git diff --name-only baseline-v7 cpu-r3; } | sort -u )
while IFS= read -r p; do
  case "$p" in .gitignore|src/game/engine.ts) continue;; esac
  git diff --exit-code gpu-final-source integrated-r4 -- "$p"
done < <(git diff --name-only baseline-v7 gpu-final-source)
git switch audit-baseline
git apply --unidiff-zero --check "$work/audit.patch"
git apply --unidiff-zero "$work/audit.patch"
git add -A
git commit -qm '21 conservative audited parity corrections; preserve legacy advancement alias'
git tag audit-source
git switch integrated
git merge --no-ff --no-edit audit-baseline
# A276 sets a new projectile damage source; the existing shield allowlist must
# recognize it, otherwise the parity patch silently bypasses raised shields.
python3 - <<'PY'
from pathlib import Path
p=Path('src/game/survival.ts')
s=p.read_text()
old="source === 'projectile' || source === 'wither_skull' || source === 'explosion' || source === 'bad_respawn_point'"
new="source === 'projectile' || source === 'wind_charge' || source === 'wither_skull' || source === 'explosion' || source === 'bad_respawn_point'"
assert s.count(old)==1
p.write_text(s.replace(old,new))
PY
git add src/game/survival.ts
git commit -qm 'Complete A276 wind charge shield classification'
# Update the exact outdated assertions, keeping full recipe and advancement
# regression coverage. 1.21.1-data: adventure/brush_armadillo.json, recipe/charcoal.json,
# tags/item/logs_that_burn.json. Assert individual newly supported recipes as well.
python3 - <<'PY'
from pathlib import Path
p=Path('scripts/test-advancements-audit.ts')
s=p.read_text()
for a,b in [('assert.equal(byTab.adventure, 43);','assert.equal(byTab.adventure, 44);'),('assert.equal(byTab.husbandry, 30);','assert.equal(byTab.husbandry, 29);')]:
    assert s.count(a)==1
    s=s.replace(a,b)
needle='assert.equal(ADVANCEMENT_BY_ID.mine, undefined);'
assert s.count(needle)==1
s=s.replace(needle,"assert.equal(ADVANCEMENT_BY_ID.brush_armadillo.tab, 'adventure');\n  assert.equal(ADVANCEMENT_BY_ID.brush_armadillo.parent, 'adventure_root');\n  "+needle)
p.write_text(s)
p=Path('scripts/test-recipe-audit.ts')
s=p.read_text()
needle='assert.equal(smeltKeys.length, 100);'
assert s.count(needle)==1
s=s.replace(needle,"""assert.equal(smeltKeys.length, 124);
  for (const w of ['oak','birch','spruce','jungle','acacia','dark_oak','cherry','mangrove']) {
    for (const id of [w+'_log',w+'_wood','stripped_'+w+'_log','stripped_'+w+'_wood']) {
      assert.equal(SMELTING[id]?.result,'charcoal', id);
      assert.equal(SMELTING[id]?.xp,0.15, id);
      assert.equal(canSmeltInStation(id,'blast_furnace'),false,id);
      assert.equal(canSmeltInStation(id,'smoker'),false,id);
    }
  }""")
p.write_text(s)
PY
# The RC-4 fixture creates Engine with Object.create, bypassing class field
# initialization. Instantiate the same real CPU R4 helpers as production.
python3 - <<'PY'
from pathlib import Path
p=Path('scripts/test-recipe-audit.ts')
s=p.read_text()
old="export { Engine } from './src/game/engine.ts';"
assert s.count(old)==1
s=s.replace(old,old+"\n      export { ActiveStationTracker, ContainerMetaTable } from './src/systems/deviceOptimizations.ts';")
old="const { resolve, ID, Engine, RECIPES,"
assert s.count(old)==1
s=s.replace(old,"const { resolve, ID, Engine, ActiveStationTracker, ContainerMetaTable, RECIPES,")
old="  e.stationCursor = 0;"
assert s.count(old)==1
s=s.replace(old,old+"\n  e._activeStations = new ActiveStationTracker();\n  e._containerMeta = new ContainerMetaTable();\n  e._stationDirty = true;")
p.write_text(s)
PY
git add scripts/test-advancements-audit.ts scripts/test-recipe-audit.ts
git commit -qm 'Align regression expectations with authoritative JE 1.21.1 data; retain individual charcoal checks'
git diff --check baseline-v7 HEAD
git diff --stat baseline-v7 HEAD
# Ensure GPU-owned production files remain unmodified by audit.
while IFS= read -r p; do
  case "$p" in .gitignore|src/game/engine.ts) continue;; esac
  git diff --exit-code gpu-final-source HEAD -- "$p"
done < <(git diff --name-only baseline-v7 gpu-final-source)
git tag before-safe-mesh
git worktree add --detach "$work/previous" before-safe-mesh
git worktree add --detach "$work/baseline" baseline-v7
python3 "$repo/r15_r4_audit/prepare-safe-mesh.py" "$work/baseline" "$work/source"
python3 "$repo/r15_r4_audit/prepare-arena-safety.py" "$work/source"
git add src/world/mesher.ts src/game/engine.ts src/render/regionArena.ts scripts/test-region-arena.ts
git commit -qm 'Restore scalar mask and quarantine unproven partial mount from default path'
git diff --check baseline-v7 HEAD
git diff --stat before-safe-mesh HEAD
git log -8 --oneline > "$out/source-history.txt"
git diff --binary baseline-v7 HEAD > "$out/integrated-r4-audit.patch"
git archive --format=zip --prefix=source/ -o "$out/minecraft-r15-r4-audit-candidate-source.zip" HEAD
(cd "$out"; sha256sum integrated-r4-audit.patch minecraft-r15-r4-audit-candidate-source.zip > SHA256SUMS.txt)
echo 'ASSEMBLY PASS; runtime/performance tests still required'
