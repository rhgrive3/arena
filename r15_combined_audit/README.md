# R15 combined audit R12 — exact incremental patch archive

This is an archival candidate, not a production merge and not a complete Java parity claim.

Required external base: minecraft-r15-audit-combined-r3-source.zip
SHA256: d15da1f1cd2b289ae572ae3d0f23eabf2d66d682610627f58d158fede85ab711
The base ZIP is not included in this commit. Do not apply to the older R4 audit branch directly.

Extract the exact base, enter source/, then apply patches in the order listed in assemble.sh.
The R6 patch alone requires -p2; all others require -p1.
Locally the resulting 2015 files were compared byte for byte against the R12 source ZIP, with zero mismatches.
R12 source ZIP SHA256: 68f13e3bc8ab9c0fb22c322eefa0ee9745769ad39f357a15be84b28bbc3e170b

Prior R12 verification: 29 regression suites, 8 new checks, 150-cycle recovery, type check and build passed. Full Java compatibility and physical-device rendering/FPS remain unverified.
