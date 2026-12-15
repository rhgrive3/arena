# FORGE ARENA — P0 システムアーキテクチャ仕様

**対象フェーズ:** P0（物理エンジン評価・基盤確定）  
**準拠仕様:** `FORGE_ARENA_design_v1.3.md`（1節・1.1節・2.1節・5節・6節・9節・10節・14節）  
**固定物理エンジン候補:** `@dimforge/rapier3d-deterministic@0.21.0` (Apache-2.0)

---

## 1. 基本原則

1. **単一権威シミュレーション (Single Authoritative Simulation):** ブラウザ内の単一の固定 `sim-core`・WASM・規則ファイル（`rulesets/`）を、観戦・描画なし実験（Web Worker）・主催者再計算で共有する。Node.js は開発用ビルドおよび自動テストにのみ使用し、競技実行・採点・提出の前提にしない。
2. **描画と物理の完全分離:** 描画解像度、画面サイズ、端末性能、観戦カメラ、描画の有無がシミュレーションおよび採点に影響してはならない。レンダラ（`apps/web` / 将来の `packages/render`）は状態スナップショットの読み取り専用とし、カメラ操作やUI状態が物理側へ逆流する経路を作らない。
3. **決定論と再現性:** 物理 tick は整数カウント（120Hz 外部 tick / 240Hz 内部 substep）で進行する。壁時計（`Date.now`, `performance.now`）は観戦ペーシングと性能計測に限定し、物理演算・採点・制御 VM の入力に一切使用しない。実走中に乱数（`Math.random` を含む）を使用しない。
4. **循環参照禁止と厳格な依存方向:** 単一モノレポ（npm workspaces + `package-lock.json`）で管理し、依存方向を常に下流一方向（DAG）に固定する。

---

## 2. ディレクトリ構成（1.1節準拠）

### 2.1 P0 時点のアクティブ構成

```text
forge-arena/
  apps/
    web/                    # Vite + TypeScript UI / P0 ブラウザ評価ハーネス（描画・操作・結果JSON export）
    web-worker/             # ブラウザ内 Web Worker（物理ステップ・P0 15ゲート実行・P0BrowserBenchReport JSON出力・PROBE_WORKER_POOL による TransferableBufferPool 実転送検証）
  packages/
    math/                   # 単位・姿勢・四元数正準化・決定論的算術・慣性合成/分解
    physics-rapier/         # PhysicsAdapter 契約および Rapier 0.21.0 決定論実装
    physics-probes/         # P0 独立物理ゲート / API probe / 必要時のみ比較用 MuJoCo・Jolt（P1+ 本番競技 bundle 除外）
  rulesets/
    p0-physics-config.json  # P0 固定物理エンジン設定・WASM SHA-256・材質摩擦表（実行時デフォルト・rulesetHash 単一真実源）
  scripts/
    audit-wasm-determinism.py  # WASM 全関数 LEB128 命令デコード監査（SIMD/Relaxed SIMD/Atomics/許可外インポート検査）
  tests/
    unit/                   # 単体テスト・アーキテクチャ DAG/依存/semver 検査・config 同期検証
    physics/                # PH01/02/04/05/06/14 物理適合テスト・API probe・tests/physics/oracle/verify_p0_oracle.py
    python/                 # verify_p0_physics.py（Python/NumPy 独立参照値生成・クロス検証）
    conformance/            # CF01 決定性・checkpoint・stateDigest 整合テスト
    property/               # プロパティテスト・Python 参照値クロスチェック
    e2e/                    # Playwright 実ブラウザ（Chromium）P0 15ゲート評価実行
    perf/                   # 10.3 性能予算・14,400 tick 長時間安定性・snapshot/restore レイテンシ計測
  docs/
    p0/
      architecture.md       # 本書
      deps.lock.json        # 実測依存関係ロック・WASM SHA-256・SIMD 検査結果
      sbom.json             # CycloneDX 1.5 SBOM
      browser-p0-report.json # Chromium 156 Web Worker 15/15 ゲート実測レポート
      perf-baseline.json    # Node x64 性能・長時間安定性・A/B 実測ベースライン
      state-layout-p0.json  # P0 状態ダイジェストバイナリレイアウト仕様
    adr/
      0001-physics-engine-p0.md  # 物理エンジン選定 ADR
```

> **P0 Worker 出力範囲の明示（RL-006）:** P0 時点の `apps/web-worker` は、15 件の P0 必須ゲートを実行して構造化レポート `P0BrowserBenchReport` JSON（`apps/web-worker/src/protocol.ts`）を返却し、`PROBE_WORKER_POOL` ゲートにて 4 バッファ `TransferableBufferPool` の実転送・デタッチ・回収プロトコルを検証する。30Hz の毎フレーム可視化スナップショット連続ストリーム（観戦レンダリング用）は **P1/P2〜P4 以降のスコープ**であり、P0 では未実装として分離している。

### 2.2 V1 全体構成（P1–P5 で順次追加されるパッケージ）

設計仕様 1.1 節に基づき、P1 以降は以下のパッケージを追加する（P0 時点では未実装の機能を実装済みと見せない）。

- **P1:** `packages/protocol`（JSON Schema, TS 型, 正規化, error codes）, `packages/catalog`（固定部品・材質・価格・校正根拠）, `packages/assembly`（構造検証, 固定接続の剛体統合, `MachineIR`）, `packages/controller-vm`（有界データ駆動固定小数点 VM）
- **P2:** `packages/sim-core`（固定 tick, 6.2 節モーター・電力・陰的駆動結合, センサー, 状態管理）
- **P3:** `packages/tracks`（地形・チェックポイント・コース生成器）, `packages/replay`（v2 バイナリフォーマット・CRC32/SHA-256・seek 索引）, `packages/telemetry`（メトリクス・ログ・採点結果）
- **P4–P5:** `packages/render`（Three.js PBR, InstancedMesh, 連続 hinge 補間, リソース dispose）

---

## 3. 依存方向と禁止依存ルール

### 3.1 許可される依存方向（DAG・循環参照禁止）

**P0 レイヤー依存方向（RL-007 — `tests/unit/architecture-deps.test.ts` 実 import 方向準拠、矢印 `A ──▶ B` は「A が B に依存 / import する」方向）:**

```text
apps/web
  └──▶ apps/web-worker                    (Worker メッセージ経由のみ。物理ワールド・Rapier へ直接アクセスしない)
         ├──▶ packages/physics-probes     (P0 ブラウザ検証ハーネスのみ; P1+ 本番競技バンドルからは分離・除外)
         │      ├──▶ packages/physics-rapier
         │      │      └──▶ packages/math
         │      └──▶ packages/math
         ├──▶ packages/physics-rapier
         └──▶ packages/math
```

- **P1+ 本番バンドル分離ルール（1.1節）:** P0 では `apps/web` / `apps/web-worker` が P0 ブラウザ検証ハーネスとして機能するため `apps/web-worker -> packages/physics-probes` の依存を持つ。P1 以降で本番競技アプリを導入する際は、P0 検証ワーカーと本番シミュレーションワーカーのエントリポイントを分離し、`packages/physics-probes` が本番 Web バンドルへ混入しないこと（および比較エンジン MuJoCo/Jolt を Rapier と同時ロードしないこと）をビルド・CI で強制する。

**V1 全体レイヤー依存方向（1.1節、矢印 `A ──▶ B` は import 方向）:**

```text
apps/web (+ packages/render)
  └──▶ apps/web-worker
         ├──▶ packages/controller-vm, packages/tracks, packages/replay, packages/telemetry
         └──▶ packages/sim-core, packages/physics-rapier (PhysicsAdapter)
                └──▶ packages/assembly
                       └──▶ packages/protocol, packages/math, packages/catalog
```

- 上流パッケージから下流パッケージへの import は禁止（例: `packages/math` が `packages/physics-rapier` や `apps/web` を参照してはならない）。
- `apps/web` および `packages/math` は `@dimforge/rapier3d-deterministic` を直接 import してはならない。

### 3.2 コアモジュールにおける禁止依存

以下のモジュールは **純粋計算・決定論的物理ドメイン** であり、実行環境に依存する API を一切参照してはならない。

- **対象:** `packages/math`, `packages/physics-rapier`（および P1 以降の `protocol`, `catalog`, `assembly`, `controller-vm`, `sim-core`）
- **禁止対象:**
  1. **DOM / ブラウザ UI グローバル:** `window`, `document`, `HTMLElement`, `CanvasRenderingContext2D`, `WebGLRenderingContext`
  2. **3D 描画ライブラリ:** `three` および `three/*`
  3. **Node.js 組み込みモジュール:** `node:*`（ブラウザ Web Worker 実行互換性維持のため）
  4. **壁時計:** `Date.now`, `performance.now`
  5. **非決定的乱数:** `Math.random`（コース生成用 PRNG は 9 節の 32-bit xorshift32 を `packages/math` に実装し、物理実走では使用しない）
  6. **ネットワーク I/O:** `fetch`, `XMLHttpRequest`, `WebSocket`（WASM 初期化バイナリ受渡しは Worker / ホスト層の責務とし、物理ステップ中にネットワーク参照しない）
- **`packages/physics-probes` の扱い:** ブラウザ Web Worker と共有される評価・ベンチマーク用パッケージであるため、DOM（`window`, `document`）・Three.js（`three`）・`node:*`・`Date.now`・`Math.random` を禁止する。ただし 6.1 節「壁時計は観戦のペーシングと性能測定だけに使用」に基づき、ステップ時間や snapshot/restore レイテンシ計測用途に限り `performance.now` の使用を許可する（物理状態・決定性ハッシュへの入力は禁止）。

これらの禁止ルール、全ワークスペース間の非巡回 DAG 検証、および厳格な完全一致 semver ピン留め検査は `tests/unit/architecture-deps.test.ts` により CI / ローカルテストで自動検証される。

---

## 4. `PhysicsAdapter` 契約（2.1節・6.1節・RL-012 実装同期済み）

各物理エンジン候補の内部物理モデルは完全に同一ではないため、`PhysicsAdapter`（`packages/physics-rapier/src/types.ts`）は API 名の差異だけを無理に隠蔽するのではなく、**意味の共通部分のみ**を厳密に契約する。`RapierPhysicsAdapter` はコンストラクタで同期的にワールドを初期化する（`init()` や `createWorld()` メソッドは存在しない）。

### 4.1 実装済み `PhysicsAdapter` / `RapierPhysicsAdapter` API 面

| 責務領域 | 実装済みメソッド | 備考・不変条件 |
|---|---|---|
| ライフサイクル・メタデータ | `new RapierPhysicsAdapter(config?)`, `getEngineMetadata()`, `dispose()` | 既定設定 `DEFAULT_P0_ENGINE_CONFIG` は `rulesets/p0-physics-config.json` から同期生成。`dispose()` は冪等で WASM リソースを完全解放する |
| 剛体管理 | `createBody(spec)`, `removeBody(bodyId)`, `setBodyPose(...)`, `setBodyVelocity(...)`, `getBodyState(bodyId, out?)`, `getBodyIds()` | 右手座標 (+X右, +Y上, -Z前)、四元数 `[x,y,z,w]`。`explicitMassProperties` 指定時は全 collider の密度を `0` に強制し `recomputeMassPropertiesFromColliders()` を即時実行。二重縮退慣性での Rapier 90° 軸入れ替えバグを回避。`out?` によりゼロアロケーション読出し対応 |
| Collider 管理 | `createCollider(spec)`, `removeCollider(colliderId, wakeUp?)`, `setExcludedColliderPair(colliderIdA, colliderIdB, excluded?)`, `getColliderIds()` | `cylinderX`（+X軸統一）を内部 `+Y` 軸へ一箇所変換。摩擦は `sqrt(μ)` + `Multiply`、反発は `0.05` + `Average`、tri-mesh は `FIX_INTERNAL_EDGES`（144）。ペア単位の接触除外は `PhysicsHooks` 経由で制御 |
| 関節管理 | `createJoint(spec)`, `removeJoint(jointId, wakeUp?)`, `getJointState(jointId, out?)`, `getJointIds()` | `revolute` / `prismatic` / `fixed` を提供。`revolute` 制限は生成後に `joint.setLimits(min, max)` を明示適用（Rapier 0.21 対策）。連続角度アンラップとエイリアシング警告（`unwrapAliasRisk`）を保持 |
| 駆動・外力・受動制動 | `applyEqualOppositeTorquePair(req)`, `applyEqualOppositeTorquePairs(reqs)`, `addForceAtPoint(...)`, `addForce(...)`, `addTorque(...)`, `setPassiveBrake(jointId, maxTorque, dampingFactor)`, `clearPassiveBrake(jointId)`, `clearForcesAndTorques()` | 能動駆動は等大反対トルクを正準ボディ ID 順で集計・一括適用（標準 PD 能動 motor を重ねない）。受動ブレーキは `ForceBased` ゼロ目標速度拘束で散逸性を維持。毎試行前に `clearForcesAndTorques()` で累積力/トルクを消去 |
| 接触イベント・診断 | `drainContactEvents()`, `getActiveContacts()` | `drainContactEvents()` は `'collision' | 'contactForce'` の判別共用体配列を返却。`getActiveContacts()` は正準順のアクティブ非センサー接触診断（TriMesh フォールバック付き）を提供 |
| ステップ進行 | `stepSubstep()`, `stepOuterTick()` | 外部 1 tick = 内部 2 substep（`δ = 1/240 s`）。`stepSubstep()` ごとに `world.step()` を 1 回のみ実行し、事前 `NaN`/`Infinity` ガードを適用 |
| チェックポイント | `takeCheckpoint()`, `restoreCheckpoint(checkpoint)` | 単一 `SerializationPipeline` 再利用 + `World.fromRaw(raw)` + `raw.free()` + `oldWorld.free()` により WASM リーク `0 B`。復元前に `IntegrationParameters`・`gravity`・カウント・ハンドルを原子的に事前検証し、接触イベント・warm-start・CCD・アンラップ状態・除外ペアを完全復元 |

### 4.2 契約に含めないもの

- DOM 操作、Three.js オブジェクト、`requestAnimationFrame`、壁時計計測
- 競技ルール（進捗・ゲート・採点）、VM 実行、電池会計（これらは P2 以降の `sim-core` の責務）
- `DynamicRayCastVehicleController` 等の簡易車両モデル（V1 は実剛体接触モデルのみを公式採点に使用）

---

## 5. Worker プロトコルと転送境界（10.4節）

- 物理シミュレーションは単一の Web Worker（`apps/web-worker`）で実行し、UI スレッド（`apps/web`）と完全に分離する。
- `SharedArrayBuffer` は Cross-Origin Isolation が必要なため必須とせず、**transferable `ArrayBuffer` 4 バッファプール**（`TransferableBufferPool`: `FREE → WORKER_FILL → MAIN_OWNED → FREE`）を `apps/web-worker/src/protocol.ts` に実装し、P0 では `PROBE_WORKER_POOL` ゲートにて実デタッチ・返却・枯渇時スキップ・旧 epoch/runId/generation 拒否を検証済み。
- 全メッセージは `{ protocolVersion, workerEpoch, runId, requestId?, type, ... }` を保持し、古い `runId` / `workerEpoch` の応答は UI 側で破棄する。
- スナップショットバッファのバイトレイアウトは `align8(bodyCount * 28) + continuousJointCount * 8`（姿勢 `float32×7`、8 バイト境界ゼロパディング、連続 hinge 累積角 `float64×1`）に固定する。

---

## 6. フェーズ別モジュール境界（P0 / P1 / P2 / P3+）

| フェーズ | 主対象パッケージ | スコープと境界 | 次フェーズへの出口条件（14.1節） |
|---|---|---|---|
| **P0** | `math`, `physics-rapier`, `physics-probes`, `apps/web-worker`, `apps/web` (最小), `rulesets/p0-physics-config.json` | Rapier 0.21.0 固定候補と独立 adapter fixture のみ。機体 JSON・assembly・VM・コース・採点には依存しない | 2.1 節の独立物理ゲート（PH01/02/04/05/06/14）・tri-mesh/受動ブレーキ/checkpoint/角速度クランプ/Worker プール probe・性能計測・暫定選定 ADR・対象ブラウザ起動 |
| **P1** | `protocol`, `catalog`, `assembly`, `controller-vm` | 厳格パーサー（重複キー・深さ・ノード数制限）、カタログ固定、質量/慣性/侵入検査・固定統合、固定小数点整数 VM、本番 Worker と `physics-probes` のバンドル分離 | 正常・不正 fixture、質量・慣性、接続、予算、VM 単体テスト全通過 |
| **P2** | `sim-core`, `physics-rapier` 拡張 | 固定 tick ループ、6.2 節モーター・電池・陰的結合ソルバー、センサー量子化、rollback 会計、角速度クランプ `188.5 rad/s` 解消（カスタム決定論 WASM） | P2 範囲の解析解・エネルギー監査・収束・決定性ゲート全通過（PH07–11, PH19–22, PH25–26 含む） |
| **P3+** | `tracks`, `replay`, `telemetry`, `render`, `apps/web` (全画面) | 公開練習・本番コース生成、採点校正、v2 リプレイ、30Hz 可視化スナップショットストリーム、GARAGE/ARENA/SPEC/LAB/ANALYSIS/RANKING UI、実機性能試験 | Reference Rover 実走、採点・部門資産固定、PH01–28 & CF01–14 全通過、スマホ実機性能ゲート合格 |
