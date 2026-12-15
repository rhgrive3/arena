# ADR-0002: P0 Rapier Angular Velocity Clamp (`188.4956 rad/s`) & Non-Spec-Changing Resolution

- **Status:** Accepted (P2 Verification Complete; Solution A Verified, Solution B `NOT_RUN` due to P0 WASM lock & no Rust toolchain)
- **Date:** 2026-12-13
- **Spec References:** `FORGE_ARENA_design_v1.3.md` §2.1, §6.1, §6.2.1–6.2.4, §14.2 (`PH08`, `PH09`, `PH25`), §14.3 (`CF01`)
- **Handoff Reference:** `docs/p0/p1-p2-handoff.md` §3.2.1 (P0-H-01)
- **Pinned Engine & WASM:** `@dimforge/rapier3d-deterministic@0.21.0`, `rapier_wasm3d_bg.wasm` SHA-256 `4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551` (0 SIMD / 0 Relaxed SIMD / 0 Atomics)

---

## 1. Context & Root Cause

In `@dimforge/rapier3d-deterministic@0.21.0`, the internal rigid-body velocity integrator enforces a hard angular velocity clamp per step:

$$\omega_{\text{clamp}}(\delta) = \frac{\pi}{4\,\delta}$$

At the P0 baseline physics substep $\delta = 1/240\,\text{s}$, this yields:

$$\omega_{\text{clamp}}(1/240) = 60\pi \approx 188.495559\,\text{rad/s}$$

Under FORGE ARENA v1.3 §6.2.1 (`V_nom = 24 V`, `Ke = 0.0382 V·s/rad`), the motor shaft no-load speed is:

$$\omega_{m,\text{noload}} = \frac{24}{0.0382} \approx 628.272251\,\text{rad/s}$$

Consequently, two of the five legal gear ratios (`ratio ∈ {1, 3, 5, 10, 20}`) exceed the Rapier `1/240 s` clamp:

| Legal Gear Ratio | Gear Efficiency $\eta_g$ | Theoretical Joint No-Load $\omega_j$ (rad/s) | Exceeds $\omega_{\text{clamp}}(1/240) = 188.50$? |
|---:|---:|---:|:---:|
| **1** | 0.95 | **628.272251** | **YES (3.33× clamp)** |
| **3** | 0.92 | **209.424084** | **YES (1.11× clamp)** |
| 5 | 0.90 | 125.654450 | No |
| 10 | 0.87 | 62.827225 | No |
| 20 | 0.82 | 31.413613 | No |

When a `ratio = 1` or `ratio = 3` rotor hits `188.4956 rad/s` at `δ = 1/240 s`:
1. Rapier silently truncates the body's angular velocity back to `188.4956 rad/s` every substep without any physical drag or load.
2. Back-EMF stalls at `7.20 V` (`ratio = 1`) or `21.60 V` (`ratio = 3`), causing the electrical model to continue injecting positive current and mechanical power into an unphysical numerical **phantom energy sink** (`P_sink ≈ 143–287 W` for `ratio = 1`, `68–137 W` for `ratio = 3`), violating energy conservation (`PH25`) and distorting `ratio = 1, 3` machine performance.

---

## 2. Measured Evidence (`tests/p2/p2-angvel-clamp.test.ts` & `docs/p2/p2-perf-report.json`)

### 2.1 Unloaded 8-Case Matrix: P0 Baseline (`1 × 240 Hz`) vs. Solution A (`4 × 960 Hz`)

Measured on `M200` / `M400` × `ratio = 1, 3` × `W090` / `W140` (`tests/p2/p2-angvel-clamp.test.ts`, 3/3 PASS):

| Case | Target $\omega_j$ (rad/s) | Baseline $\omega$ (240 Hz) | Baseline $P_{\text{sink}}$ (W) | Solution A $\omega$ (960 Hz) | Solution A Rel Err (%) | Solution A Steady $P_{\text{sink}}$ (W) | Max $\|\Delta\theta_{\text{micro}}\|$ (rad) | Max Residual (rad/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `M200_r1_W090` | 628.272 | 188.4956 | 143.26 | 627.527 | 0.1185% | 0.05079 | 0.6533 | `9.99e-4` |
| `M200_r1_W140` | 628.272 | 188.4956 | 143.26 | 627.044 | 0.1955% | 0.00000 | 0.6528 | `1.00e-3` |
| `M200_r3_W090` | 209.424 | 188.4956 | 68.53 | 209.421 | 0.0017% | 0.00000 | 0.2181 | `9.95e-4` |
| `M200_r3_W140` | 209.424 | 188.4956 | 68.53 | 209.270 | 0.0734% | 0.00000 | 0.2180 | `1.00e-3` |
| `M400_r1_W090` | 628.272 | 188.4956 | 286.51 | 627.986 | 0.0456% | 0.09589 | 0.6538 | `9.97e-4` |
| `M400_r1_W140` | 628.272 | 188.4956 | 286.51 | 627.196 | 0.1713% | 0.00000 | 0.6530 | `9.99e-4` |
| `M400_r3_W090` | 209.424 | 188.4956 | 137.05 | 209.437 | 0.0063% | 0.00000 | 0.2182 | `9.94e-4` |
| `M400_r3_W140` | 209.424 | 188.4956 | 137.05 | 209.380 | 0.0213% | 0.00000 | 0.2181 | `9.91e-4` |

### 2.2 Loaded Spin-Up & Determinism under Solution A (`physicsMicroSubsteps = 4`)

- **Loaded Spin-Up (all 8 cases):** Converges cleanly with `maxResidual <= 0.001 rad/s` (measured `6.92e-4` to `1.00e-3 rad/s`).
- **Continuous Unwrap Aliasing (`Spec 6.2.4`):** Maximum per-microstep angle increment is `0.6538 rad << π` (`unwrapAliasRisk === false` on every substep).
- **CF01 10/10 Bit-Identical Determinism:** `M400_r1_W090` over 600 substeps produced `1/10` unique trace SHA-256 (`69731f81a008f59dbed89045ff5f1e0a8b54bbed97814c9559290fdb06a7e3de`) with unchanged pinned WASM SHA-256 (`4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551`).

### 2.3 Performance & Multi-Contact Trade-Off (`docs/p2/p2-perf-report.json`)

- On `reference-rover.json` (4 grounded wheels, 4×`M400` `ratio = 10`, full 240/240 measured ticks with 0 convergence failures):
  - `physicsMicroSubsteps = 1` (`1/240 s`): 240/240 ticks completed (`terminated: false`), outer 120 Hz tick `mean = 4.847 ms`, `p50 = 3.893 ms`, `p95 = 9.959 ms`, `maxSolverResidualRadS = 9.87e-4 rad/s`.
  - `physicsMicroSubsteps = 4` (`1/960 s`): 240/240 ticks completed (`terminated: false`, 0 failures), outer 120 Hz tick `mean = 11.160 ms`, `p50 = 9.946 ms`, `p95 = 15.740 ms`, `maxSolverResidualRadS = 9.96e-4 rad/s` (`meanRatio = 2.303×`, `p50Ratio = 2.555×`, `p95Ratio = 1.580×`).

---

## 3. Options Evaluated

### Option A: Global Ruleset-Level Physics Micro-Substepping (`physicsMicroSubsteps = 4`, $\delta_{\text{micro}} = 1/960\,\text{s}$) — **VERIFIED IN P2**
- **Mechanism:** Within each fixed `1/240 s` electrical substep (`dt = 1/120 s` outer tick, `2` electrical substeps), execute `physicsMicroSubsteps = 4` Rapier micro-steps of `δ_micro = 1/960 s` using the same global ruleset parameter for **all** bodies and machines.
- **Effect on Clamp:** $\omega_{\text{clamp}}(1/960) = 240\pi \approx 753.982237\,\text{rad/s} > 628.272251\,\text{rad/s}$.
- **Spec Compliance:** Zero changes to `FORGE_ARENA_design_v1.3.md` (catalog ratios `1, 3, 5, 10, 20`, outer `120 Hz` tick, electrical `240 Hz` substep, and pinned Rapier WASM binary remain 100% unchanged).
- **§3.2.1 Exit Criteria:**
  1. `ratio = 3` reaches `209.424 rad/s` (`<= 0.0734%` error, threshold `<= 0.5%`) — **PASS**
  2. `ratio = 1` reaches `628.272 rad/s` (`<= 0.1955%` error, threshold `<= 0.5%`) — **PASS**
  3. Phantom sink power `P_sink <= 0.09589 W` (`<= 0.1 W` threshold) — **PASS**
  4. Unwrap aliasing free (`max |Δθ_micro| = 0.6538 rad << π`) & 10/10 `CF01` determinism with locked WASM — **PASS**
- **Trade-off:** ~1.58×–2.56× CPU cost per outer tick (`meanRatio = 2.303×`, `p50Ratio = 2.555×`, `p95Ratio = 1.580×`) on grounded multi-wheel machines compared to `physicsMicroSubsteps = 1`.

### Option B: Custom Deterministic Rapier WASM Build (Removing/Raising Clamp at `1/240 s`) — **`NOT_RUN`**
- **Mechanism:** Patch `rapier3d` velocity clamping in Rust and rebuild `rapier_wasm3d_bg.wasm` with identical deterministic flags (`0 SIMD / 0 Relaxed SIMD / 0 Atomics`).
- **Status:** **`NOT_RUN`** in P2 because: (1) no Rust/Cargo/wasm-pack toolchain is installed in this sandbox environment, and (2) P0 locks `rapier_wasm3d_bg.wasm` SHA-256 in `tests/unit/architecture-deps.test.ts` and `scripts/audit-wasm-determinism.py`.
- **Caveat even if built later:** At `δ = 1/240 s` and `ω = 628.27 rad/s`, `|Δθ| = 2.618 rad` (`83.3%` of `π`), very close to the continuous angle unwrap aliasing limit (`0.9π = 2.827 rad`), whereas Option A keeps `|Δθ_micro| = 0.654 rad` (`20.8%` of `π`).

### Option C: Per-Machine Dynamic `dt` Switching — **REJECTED**
- Switching `physicsMicroSubsteps` based on whether a machine uses `ratio = 1` or `ratio = 3` violates competitive fairness (different machines on the same course would experience different contact/TGS integration accuracy) and is explicitly prohibited by §3.2.1.

---

## 4. Decision & P3 Ruleset Guidance

1. `@forge-arena/sim-core` defaults `physicsMicroSubsteps = 1` (`1/240 s`) to preserve 100% P0 baseline compatibility and performance on existing probes/benchmarks, while exposing `solverConfig.physicsMicroSubsteps` as a **global ruleset-level configuration** (verified at `1` and `4`).
2. **Never switch `physicsMicroSubsteps` per machine.** Any competition ruleset that requires clamp-free `ratio = 1` and `ratio = 3` physics without rebuilding Rapier WASM MUST set `physicsMicroSubsteps = 4` globally for all entrants in that ruleset and record it in the ruleset hash / `FORGE-STATE-1` ruleset header.
3. If a future P3/release phase introduces a custom Rust-built Rapier WASM (Option B), it must re-run `audit-wasm-determinism.py`, `PH01–PH28`, `CF01–CF14`, and verify continuous angle unwrap margin at `ratio = 1`.
