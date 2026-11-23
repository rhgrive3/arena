#!/bin/bash
# 4 seeds x 6 plain regenerations + the feature-isolated run for seed 42, all with the official 1.21.1 server.jar.
set -u
cd /home/user/wA
export SERVER_JAR=/home/user/vanilla/server-1.21.1.jar
TSV=/home/user/out/taskA/regenerations.tsv
: > $TSV
printf 'dir\tseed\tfeatures\trange\tstatus\tseconds\n' >> $TSV
port=25600
run() { d=$1; seed=$2; feats=$3; rng=$4
  port=$((port+1))
  t0=$(date +%s)
  bash scripts/parity/residual/genworld.sh /home/user/van/$d $seed $port "$feats" $rng > /home/user/out/taskA/van-$d.log 2>&1
  rc=$?
  t1=$(date +%s)
  st=$(cat /home/user/van/$d/status.out 2>/dev/null | tr '\n' ' ')
  printf '%s\t%s\t%s\t%s\t%s\t%d\n' "$d" "$seed" "$feats" "$rng" "rc=$rc $st" "$((t1-t0))" >> $TSV
  echo "$d $seed rc=$rc $st $((t1-t0))s"
  # keep only the region files we need
  rm -rf /home/user/van/$d/libraries /home/user/van/$d/versions /home/user/van/$d/logs
}
for seed in 42 20261203 20261205 20261207; do
  for r in 1 2 3 4 5 6; do
    [ "$seed" = "42" ] && [ "$r" = "1" ] && continue   # already generated as t42r1
    run "t${seed}r${r}" $seed - -8,7,-8,7
  done
done
run "s42ceil" 42 lush_caves_ceiling_vegetation -8,7,-8,7
echo BATCH-DONE
