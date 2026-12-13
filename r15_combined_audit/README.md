# R15 combined audit R13 (self-contained reconstruction candidate)

Run `bash r15_combined_audit/assemble.sh /tmp/r15-r13` from the repository. No external ZIP is needed. Requirements: Bash, Git, unzip, GNU sha256sum.

The 20 binary base pieces reconstruct the exact original R3 ZIP (SHA256 d15da1f1cd2b289ae572ae3d0f23eabf2d66d682610627f58d158fede85ab711). Each piece and all ten patches were checked against local Git blob hashes. The assembly verifies all 2016 resulting files using a pinned SHA256 manifest.

R13 changes: preserve unknown typed level.dat NBT during supported edits; preserve entity identity for shoulder parrots and project local shoulder parrots into runtime state. New tests: 4/4; previous regression suites: 29/29; R12: 8/8; TypeScript and production Vite build passed locally.

This is a dedicated candidate branch, not a merge to main or the production branch. Full entity and item runtime parity, missing original terrain data and real Java/browser/iPad performance parity remain unproven. Raw unsupported NBT retention does not imply runtime implementation.
