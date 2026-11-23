#!/bin/bash
# alternating base / fix / dripstone-level-3 experiment, 4 seeds x 2 rounds, 256 chunks each
OUT=/home/user/out/taskA/speed.tsv
printf 'seed\tround\ttree\tms\trawSha\n' > $OUT
for seed in 20261207 20261205 20261203 42; do for round in 1 2; do for tree in wAbase wA wAx3; do
  j=$(SRC_ROOT=/home/user/$tree/src npx tsx scripts/parity/residual/gen.mts $seed -8 7 -8 7 /tmp/speed.bin)
  ms=$(echo "$j" | sed -n 's/.*"ms":\([0-9]*\).*/\1/p'); sha=$(echo "$j" | sed -n 's/.*"rawSha":"\([0-9a-f]*\)".*/\1/p')
  printf '%s\t%s\t%s\t%s\t%s\n' $seed $round $tree $ms $sha >> $OUT
done; done; done
rm -f /tmp/speed.bin /tmp/speed.bin.json; echo SPEED-DONE >> $OUT.done
