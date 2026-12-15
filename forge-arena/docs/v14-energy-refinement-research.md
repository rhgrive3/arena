# Experimental energy refinement (2026-12-14)

> **Status 2026-12-15:** activated as the default v1.4 physics (`v14-refined`,
> `1.4.0-refine.1`). See [v14-physics-activation.md](v14-physics-activation.md) for the
> rollback flag, result/replay identity and gates. The text below is the original
> research record and is kept unchanged.

This branch is research-only; the live default remains unchanged. No tolerance was relaxed.

A local prototype using the corrected scalar Rapier WASM, auto-batched readback path, 240 Hz base physics, 120 Hz outer ticks, 30 Hz control, 16 solver iterations, four internal PGS iterations, CCD substeps 2 and a fixed speed uncertainty of 120 rad/s passed the energy audit on all ten default courses and 23 additional seed/controller cases. Out-of-bounds terminations count only as a successful audit, not a completed race. With one internal PGS iteration, three cases still failed despite refinement to 1920 Hz: hill seed 20261214 at tick 274 (1.698797 J), step constant 0.5 at tick 680 (6.802649 J), step constant 1 at tick 248 (5.036727 J). With four PGS iterations these terminated out-of-bounds without anomalies. Fixed 240/480 Hz without refinement still failed held-out cases.

The experiment retries rejected outer ticks using 2/4/8/16 substeps from the same checkpoint. It sums positive residuals and per-tick electrical excess across accepted substeps. An invalid attempt does not count as an accepted tick. All accepted substep samples must reach the course evaluator.

This is not a release acceptance result: the previous v1.4 candidate contract explicitly excludes checkpoint retry and multi-step integration. Required before activation: contract decision, independent rollback atomicity validation (including exceptions, sensor state, checkpoints, warm starts, and optimized readback), legacy parity, full scalar/SIMD/architecture/browser parity, performance characterization, and additional independent fixtures. Do not publish official results or enable this profile by default.

Run the experimental test explicitly:
```
FORGE_ENERGY_REFINEMENT_RESEARCH=1 FORGE_V14_ENGINE_TEST=scalar npx vitest run tests/p2/v14-energy-refinement-research.test.ts --maxWorkers=1 --minWorkers=1
```
Repeat with simd. Existing production tests remain mandatory.
