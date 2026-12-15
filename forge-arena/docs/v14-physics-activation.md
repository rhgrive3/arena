# v1.4 physics activation: refined physics is the default (2026-12-15)

The v1.4 energy-conserving substep refinement verified in PR #14 (merge `9dfe54b9`)
is now the default physics of every v1.4 run (the dedicated v1.4 worker, the
ARENA v1.4 panel and the engine probe). The previous path remains selectable
for immediate rollback. No tolerance was relaxed.

## Profiles

Defined only in `apps/web-worker/src/v14-physics-profile.ts`.

| id | physicsVersion | physics |
|---|---|---|
| `v14-refined` (**default**) | `1.4.0-refine.1` | 240 Hz base, adaptive retries at 480/960/1920 Hz from the same checkpoint, 16 solver / 4 internal PGS iterations, CCD substeps 2, contact speed uncertainty 120 rad/s, auto-batched readback |
| `v14-single-step` (rollback) | `1.4.0-single.1` | previous default: 120 Hz single step with the simulation's built-in defaults (no calibration object) |

A `physicsVersion` string is immutable: any change to what a profile simulates
requires a new version string (and new goldens).

## Rollback flag

| scope | how | effect |
|---|---|---|
| whole build / deployment | `FORGE_V14_PHYSICS_PROFILE=v14-single-step npm run build`, then redeploy | the worker default becomes `v14-single-step` |
| one page load, no rebuild | append `?forgeV14Physics=v14-single-step` to the app URL | the ARENA v1.4 panel sends `physicsProfile` in the worker `start` request |
| programmatic | `V14WorkerRequest.start.physicsProfile` / `new V14CourseRun(machine, course, seed, V14_PHYSICS_SINGLE_STEP)` | per run |

Unset means `v14-refined`. An empty query value (`?forgeV14Physics=`) counts as unset, so it can
never override a build-wide rollback. Unknown values fail the build (`Unknown FORGE_V14_PHYSICS_PROFILE`)
or the run (`Unknown v1.4 physics profile`); they never silently fall back to another profile.
The active profile is shown in the panel (`#forge-v14-physics`).

## Identity in results and replays

- `V14Result` carries `physicsProfile`, `physicsVersion` and `physicsCalibration`
  next to `engineVariant` and `engineWasmSha256`. Ad-hoc calibrations used by research
  tests are recorded as `custom` / `1.4.0-custom` and are never official.
- v1.4 previously had no replay. A deterministic input replay (`V14ReplayRecord`,
  format `forge-v14-replay-1`) is now returned with every worker result and saved in the
  panel's result JSON. It contains the machine JSON, course, seed, the physics and engine
  identity, the executed outer tick count and the expected outcome.
- `verifyV14Replay(record)` re-simulates under the **recorded** profile (never the
  current default) and refuses a record whose physics version or calibration is not
  available in the running build (a missing or empty profile id is rejected, calibrations are
  compared key-order-independently), checks the ruleset/catalog/engine versions and that the
  recorded engine variant/hash pair is known, and requires a naturally terminated run to end at
  exactly the recorded outer tick count. A rollback therefore cannot silently re-score older
  replays under different physics.
- `resultVersion`, `rulesetVersion` (`terrain-open-1-v14-candidate`) and `calibrated:false`
  are unchanged: official scoring still requires a separate contract decision.

## Verification gates

- `tests/p2/p2-v14-physics-profile.test.ts` (regression id V14-PHYSICS-ACTIVATION-1):
  rollback equals the previous default and the default equals the PR #14 research profile,
  against the `9dfe54b9` trace and result goldens. OPEN corrects the diagnostic time on rejected steps. The regression asserts that time separately and verifies every other field against the original hashes.
  registry, flag selection and replay enforcement. Runs on legacy, scalar and SIMD engines.
- `FORGE ARENA v1.4 default physics energy matrix` (`forge-arena-v14-energy-research.yml`):
  the 33 complete energy-audit cases now construct `V14CourseRun` without a physics argument
  (the default path) on x64/ARM64 × scalar/SIMD, require exact cross-engine and
  cross-architecture parity and the untrimmed SIMD competition-tick gate
  (mean ≤ 1.50 ms, P95 ≤ 3.00 ms). It runs on every forge-arena pull request.
- `FORGE ARENA v1.4 SIMD integration gate`: native PID on real WASM (both engines), the
  course runner on both profiles, the architecture parity of the default course run, the
  real dedicated workers in Chromium/Firefox/WebKit (default = refined, explicit rollback,
  scalar/SIMD parity) and the build-wide rollback flag in a real worker.
