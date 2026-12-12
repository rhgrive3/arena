# R15 v7 integration decisions

Pinned baseline: f78d2706fa0f301b87a09d354c661141b54f5bb6
CPU: 983da0aa689c15bf56aaff31b2781f28ebbd6941 (R4, source 51015f8)
GPU: 627fb2e34fe3c3fc403c47ac4df50d91cc6bb37e (source 3cfecf1)
Prior integration: 9d6b3539cc15ea20166f880606d489f81e896e03

The old integration is upgraded by an exact three-way merge of CPU R3->R4,
retaining GPU-specific files and earlier engine lifecycle fixes. The audit overlay
is applied as a separate baseline-derived merge, not as 118 raw patches.

## 21-item candidate
A005 A017 A018 A022 A046 A068 A079 A109 A111 A119 A120 A241 A245 A260 A276 A280 A311 A338 A369 A371 A372

A109 intentionally changes only the movement-speed table; no blanket airborne speed change.
A369/A371 retain the legacy husbandry/brush_armadillo alias for existing Web data.
A311 preserves the existing default path and changes the multiplier lookup, not gameplay tick rate.

## Deferred five out of 26 originally classified as correct candidates
- A064: verify actual 3D material/texture palette and cache separation before adoption.
- A070: verify flipped rig transforms, scale, animation and rename restoration; potential double offsets.
- A195: changes outpost placement; existing world-generation/seed compatibility must be preserved.
- A197: existing snow alias resolves to the correct internal block. Canonical-ID serialization alone is not sufficient reason to change existing save schema.
- A388: existing mobile HUD design intentionally displays hunger and mount HP; UX decision and mounted-state visual test required.

Other 92 patches remain rejected or held under the independent audit: 33 incorrect,
8 inconsistent with project intent, 35 uncertain, 16 design decisions. No silent adoption.
No change to main, default quality, render/simulation distance, worker count, MSAA4x,
fancy leaves, mob count, TPS, existing worldgen or save schema.

## Verification status
Run 49004324852 assembled all three pinned inputs and uploaded candidate ZIP,
binary patch and 24 evidence files (artifact 16629213140). 16 of 17 check commands
passed, including tsc, audit, v7, redstone, mob, arena, section tests and build.
Combat test stopped at module import because tsx lacks Vite's browser Worker
adapter; subsequent run adds a fail-closed adapter and baseline combat comparison.
No actual-device frame-time or complete independent performance parity has yet been proven.
