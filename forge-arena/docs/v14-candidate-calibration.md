# v1.4 candidate calibration (not official)

CI P1 run 49111325480 (commit f5f9cca) measured the same reference rover and practice-01 at fixed 120 Hz, with identical electrical and world-energy limits (0.25 J per tick, 1 J run residual). Each case was run for 360 settling ticks and up to 120 powered ticks, with no physics rollback.

| Solver iterations | Accepted powered ticks | Max positive tick residual (J) | Run residual (J) | Outcome | Wall time incl. settling (ms) |
|---:|---:|---:|---:|---|---:|
| 8 | 53 | 0.3883164 | 0 | SIM_ENERGY_ANOMALY | 342.40 |
| 12 | 42 | 0.2846685 | 0 | SIM_ENERGY_ANOMALY | 203.49 |
| 16 | 90 | 9.5292119 | 0 | SIM_ENERGY_ANOMALY | 350.90 |
| 24 | 120 | 0.1806703 | 0 | explicit test abort after 120 ticks | 438.28 |

All four had zero recorded battery and gear excess. 24 iterations is the only tested candidate that completed the calibration interval. Therefore the common candidate uses 24 iterations, without increasing error limits or changing the fixed timestep. Wall timings above are CI observations, not mobile performance certification; the 24-iteration case averaged about 0.91 ms per tick including settling and scoring. Different early termination makes the raw elapsed times not directly comparable.

The CCD policy retains articulated/thin/elongated bodies conservatively and checks projected travel for other bodies. It still needs independent PH28 impact and high-resolution calibration. Results are local candidates and cannot be submitted as official scores. Required remaining work includes longer run coverage, worst-scale legal machine performance, mobile hardware validation, browser differences and formal ruleset calibration.
