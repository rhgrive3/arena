#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="${1:?Usage: assemble.sh EMPTY_OUTPUT_DIRECTORY}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
test -z "$(ls -A "$out")"
base="$(mktemp)"
trap 'rm -f "$base"' EXIT
for i in {00..19}; do cat "$here/base/r3.part-$i" >> "$base"; done
echo "d15da1f1cd2b289ae572ae3d0f23eabf2d66d682610627f58d158fede85ab711  $base" | sha256sum -c -
unzip -q "$base" -d "$out"
cd "$out/source"
for spec in 1:r4-from-r3 1:r5-final-from-r4 2:r6-from-r5 1:r7-from-r6 1:r8-final-from-r7 1:r9-final-from-r8 1:r10-from-r9 1:r11-from-r10 1:r12-from-r11 1:r13-from-r12; do
  git apply -p"${spec%%:*}" --check "$here/${spec#*:}.patch"
  git apply -p"${spec%%:*}" "$here/${spec#*:}.patch"
done
cd "$out"
echo "6bd0cb1a0248a3d744272081be5845d4e405f82d85d625ee79258d547ff2ebad  $here/r13-manifest.sha256" | sha256sum -c -
sha256sum -c "$here/r13-manifest.sha256" --quiet
test "$(find source -type f | wc -l)" -eq 2016
echo "R13: all 2016 source files verified"
