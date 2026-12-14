# v1.4 deterministic SIMD candidate

The v1.3 engine, lockfile and engine hash remain exactly as published. The v1.4
browser chooses a dedicated worker only when the verified generated engine is
present in a production build and standard WebAssembly SIMD is supported.
Otherwise it uses the existing scalar worker. Each result records its actual
engine variant and WASM SHA-256. No automatic downgrade after a partial run is
permitted.

The pinned source is dimforge/rapier commit b716d375efc0201003f0cd9ef7168eee0b62c177,
Rust engine 0.36.0 / JS 0.21.0, built with enhanced-determinism and +simd128,
Rust 1.100.1 and the dependency lock retained from run 49236664223.
The accepted candidate WASM SHA-256 is b547d15ce13c5ee027557361f2850b58027d127075e86ae6643f3949b970eb94.
The build script independently audits standard vs relaxed SIMD and refuses
an unrecognized binary. Generated code is covered by its package manifest.

The scalar/SIMD comparison requires real C WASM sidecars, full tick state hash
parity on three fixtures, and actual dedicated worker parity and fallback in
Chromium, Firefox, and WebKit. This is not a certification of all machines or
physical accuracy. The known reference-course energy anomaly must not be
hidden by the engine optimization. v1.4 remains a local calibration candidate.
