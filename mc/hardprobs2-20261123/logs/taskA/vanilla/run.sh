#!/bin/bash
# vanilla regenerations: 4 seeds x 5 runs, 2 servers at a time (distinct ports)
export SERVER_JAR=/tmp/claude-0/-home-user-arena/65f5fc00-5c42-5d36-9bbe-2179b9535022/scratchpad/w/../mc/server-1.21.1.jar
G=/tmp/claude-0/-home-user-arena/65f5fc00-5c42-5d36-9bbe-2179b9535022/scratchpad/w/tA/scripts/parity/residual/genworld.sh
job() { s=$1; r=$2; port=$3; t0=$(date +%s); bash $G /tmp/claude-0/-home-user-arena/65f5fc00-5c42-5d36-9bbe-2179b9535022/scratchpad/runA/van/w-$s-r$r $s $port - -8,7,-8,7 > /tmp/claude-0/-home-user-arena/65f5fc00-5c42-5d36-9bbe-2179b9535022/scratchpad/runA/van/log-$s-r$r.txt 2>&1; echo "$s r$r $(($(date +%s)-t0))s exit=$?" >> /tmp/claude-0/-home-user-arena/65f5fc00-5c42-5d36-9bbe-2179b9535022/scratchpad/runA/van/done.txt; }
for r in 1 2 3 4 5; do
  job 20261207 $r 25611 & job 20261205 $r 25612 & wait
  job 20261203 $r 25613 & job 42 $r 25614 & wait
done
echo ALLDONE >> /tmp/claude-0/-home-user-arena/65f5fc00-5c42-5d36-9bbe-2179b9535022/scratchpad/runA/van/done.txt
