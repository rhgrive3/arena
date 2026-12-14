# Rigid-only stepping and rejected-step oracle (2026-12-14)

- Baseline: previous local v1.4 course-optimized source. Rapier 0.21.0 remains pinned. No solver or audit thresholds changed.
- Rigid-only opt-in bypasses the post-step soft-body wrapper sync identified in upstream https://github.com/dimforge/rapier/issues/1039. It invokes exactly the same public physics pipeline, queue and hooks. Raw soft-body count is checked each step; exposing the world permanently revokes this opt-in. Reference acceleration keeps original path.
- Four alternating timing runs per mode; median of mean competition tick durations (ms): passive 0.327452 -> 0.304457; powered 3.129431 -> 3.025776; rover 0.566254 -> 0.522386. Same 600-tick full-state hashes in differential tests; byte-equal checkpoints at sampled ticks. These timings are local, not mobile certification.
- 3 new targeted tests + 45 existing v1.4 tests pass; typecheck and web build pass. Full suite not rerun here.
- Rejected tick 132: original 120 Hz residual +0.48002660493787364 J, reproduced exactly from checkpoint. Offline fixed-force replay over the same 1/120 s at 240/480/960/1920 Hz yields -0.34695618495091196/-0.3105847057147777/-1.5992888024131258/-1.7287354284249048 J respectively. This implicates the coarse step/contact dynamics; it does not identify a unique solver bug or certify the high-resolution model. No offline replay is used in live physics.
- 48 new parameter profiles: 44 energy anomalies, 4 numerical failures, no finish. No candidate adopted. The full course remains uncalibrated and the dynamic maximum-scale performance target remains unmet.
- Separate GitHub Actions compiler-pass research: https://github.com/rhgrive3/arena/actions/runs/49202200002 (not a production engine replacement).
