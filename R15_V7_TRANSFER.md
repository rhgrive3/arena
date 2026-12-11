# R15 v7 source handoff

**Status: ZIP pending upload. This manifest alone is not the source.**

Expected root file: `minecraft-web-r15-reviewed-v7-verified-source.zip` (10,135,874 bytes).

SHA-256:
```
f935cc463cb9c3fdd859ae81b71f0c6d0d16293dcaa1d908e65e67705a74e78a  minecraft-web-r15-reviewed-v7-verified-source.zip
```
Git blob SHA-1: `bff0c789f0c57b1b928d8757fb599446c300a25c`.

After `sha256sum -c` verification and extraction, check:
```
6bb5dc06010a2bc035e8e2cb435d41d076c557e4eeaf884ea6e3956e0dee7d55  source/src/game/engine.ts
29ca708a7c623c0b69dd2c795dab6db0546403381caedd0476f7353ea6ce16d8  source/src/world/mesher.ts
9a431f2192481d419608aefd7a9a77e7eda1b9c620d45941c686cf76a58f9704  source/src/world/meshPack.ts
```
Do not use old ZIPs or main as substitutes. GPU and CPU teams must work independently from identical verified source. No main merge or deployment.
