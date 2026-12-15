# FORGE ARENA — P2 統合設計・API 契約仕様書

**フェーズ:** P2（`@forge-arena/sim-core` 電気機械結合シミュレーションコア・`web-worker` P2 シミュレーション制御拡張）  
**準拠仕様:** `FORGE_ARENA_design_v1.3.md`（1.1, 3.1, 3.2, 5(#8), 6.1, 6.2.1–6.2.5, 6.3, 7, 8.1/8.2(P2 範囲), 9.1, 9.2, 10.3, 10.4, 14.1–14.3）  
**P0/P1 凍結ベースライン:** `docs/p0/p1-p2-handoff.md`, `rulesets/p0-physics-config.json`, `docs/p0/state-layout-p0.json`, `docs/p1/api-contract.md`, `docs/p1/state-layout-p1.json`（いずれも無変更維持）  
**P2 正式状態レイアウト:** `docs/p2/state-layout-p2.json`（Tag 3 `power_and_actuators` 規範契約凍結、`ADR-P2-STATE-TAG3`）

---

## 1. パッケージ依存 DAG と禁止 API 境界

### 1.1 P2 ワークスペース依存 DAG（循環参照禁止・仕様 1.1 節）

```text
@forge-arena/math (P0/P1 確定)
        │
        ├──────────────────────────────┐
        ▼                              ▼
@forge-arena/protocol          @forge-arena/physics-rapier
        │                      (唯一の Rapier WASM 境界)
        ├──────────────────┐           │
        ▼                  ▼           │
@forge-arena/catalog  @forge-arena/controller-vm
        │                  │           │
        ▼                  │           │
@forge-arena/assembly      │           │
        │                  │           │
        └────────┬─────────┴───────────┘
                 ▼
       @forge-arena/sim-core  (P2 新設・直接 Rapier import ゼロ)
                 │
                 ▼
       @forge-arena/web-worker (P0/P1 維持 + P2 load/start/pause/resume/step 拡張)
                 │
                 ▼
       @forge-arena/web
```

- **許容依存マップ（`tests/unit/architecture-deps.test.ts` で強制）:**
  - `@forge-arena/sim-core`:
    - `@forge-arena/math`
    - `@forge-arena/protocol`
    - `@forge-arena/catalog`
    - `@forge-arena/assembly`
    - `@forge-arena/controller-vm`
    - `@forge-arena/physics-rapier`
  - `@forge-arena/web-worker`: P1 の全依存 + `@forge-arena/sim-core`
  - `@forge-arena/web`: `['@forge-arena/web-worker']`（直接 `sim-core` / Rapier 参照禁止）

### 1.2 `@forge-arena/sim-core` の静的禁止 API 境界

- **直接 Rapier import ゼロ:** `packages/sim-core/src` は `@dimforge/rapier3d-deterministic`（および一切の `@dimforge/rapier*`）を直接 import しない。物理エンジン操作はすべて `@forge-arena/physics-rapier` の `PhysicsAdapter` 契約および `RapierPhysicsAdapter` 経由に限定する。
- **コア禁止シンボル全面禁止（`tests/unit/architecture-deps.test.ts` 監視対象）:**
  - `window`, `document`, `three`, `node:*`（`node:crypto` を含む。SHA-256 は `@forge-arena/math` の純粋 JS 実装 `sha256Hex`/`sha256Bytes` を使用）, `Date.now`, `performance.now`, `Math.random`
  - ワークスペース越境相対 import（`../../...`）禁止。
  - `package.json` の全バージョン指定は完全一致 semver のみ許可（`^`/`~`/`workspace:*` 禁止）。
- **超越関数ポリシー:** P1 決定性コア（`protocol`/`catalog`/`assembly`/`controller-vm`）の超越関数ゼロ規則（`P1_TRANSCENDENTAL_PATTERNS`）は不変維持する。`packages/sim-core/src/sensors-contacts.ts` のみ仕様 3.2 節が規範指定する `headingError = Math.atan2(forwardWorld.x, -forwardWorld.z)` を使用し、量子化前に必ず `Number.isFinite` 検査を行う。

### 1.3 `@forge-arena/sim-core` モジュール構成

| ファイル | 責務 |
|---|---|
| `packages/sim-core/src/types.ts` | P2 全共有型・規範定数・P3/P4/P5 契約インターフェース |
| `packages/sim-core/src/environments.ts` | `EnvironmentSpec` 決定論的フィクスチャ生成（平地・斜面・壁・TriMesh）および `loadEnvironmentIntoAdapter` |
| `packages/sim-core/src/ir-mapper.ts` | `MachineIR` → `PhysicsAdapter` 剛体・collider・関節・接触除外ペア・スポーン 5 mm クリアランス配置 |
| `packages/sim-core/src/motor-gear.ts` | 仕様 6.2.1–6.2.2 純粋モーター・ギア電気機械モデル・実行可能電流区間・損失会計 |
| `packages/sim-core/src/battery-budget.ts` | 仕様 6.2.3 共有バス電力配分（`P_guard`, 24 回二分探索, `λ`）・電池台帳予約/コミット |
| `packages/sim-core/src/passive-elements.ts` | 仕様 6.2.5 受動ブレーキ・軸受抵抗・S1 スライダーばね/ダンパ・機械/弾性エネルギー算出 |
| `packages/sim-core/src/sensors-contacts.ts` | 仕様 3.2/9.1 外部環境接触トラッカー（部品単位独立）・滞空/着地診断・全 22 種センサー固定小数点サンプラー |
| `packages/sim-core/src/implicit-solver.ts` | 仕様 6.2.4 陰的結合駆動ソルバー（高速パス・不動点・Broyden/Newton・緩和・rollback・アンラップエイリアス監視） |
| `packages/sim-core/src/state-digest.ts` | 仕様 9.1 `FORGE-STATE-1` バイナリエンコーダ（Tag 1–7, `docs/p2/state-layout-p2.json` 準拠）・`getSimCoreHash()` |
| `packages/sim-core/src/snapshot.ts` | 仕様 9.2/10.4 `SnapshotLayoutMetadata` 構築およびバイナリスナップショット書込み |
| `packages/sim-core/src/simulation.ts` | `HeadlessSimulation` 120 Hz / 240 Hz 固定ループ・整定・制御結合・チェックポイント/復元・テレメトリ |
| `packages/sim-core/src/index.ts` | パッケージ公開バレルエクスポート |

---

## 2. P3 ヘッドレス実行 API 契約

P3（コース・採点・リプレイ・描画なし Web Worker 実行）は `@forge-arena/sim-core` の公開 API を通じてヘッドレス実行を行う。P2 側はコース形状・ゲート進捗・採点規則を `EnvironmentSpec` と `P3RuleEvaluatorHook` に分離しており、P3 は `sim-core` 内部を改変せずにコースと採点ロジックを注入できる。

### 2.1 `EnvironmentSpec`・`P3RuleEvaluatorHook`・設定型

```ts
export type TerrainMaterial =
  | 'asphalt' | 'gravel' | 'wet' | 'rock' | 'rubber' | 'metal' | 'polymer';

export interface StartAreaBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export type EnvironmentColliderSpec =
  | {
      readonly id: string;
      readonly kind: 'box';
      readonly translation: ReadonlyVec3;
      readonly rotation?: ReadonlyQuat;
      readonly halfExtents: ReadonlyVec3;
      readonly material: TerrainMaterial;
      readonly frictionMu?: number;
      readonly restitution?: number;
    }
  | {
      readonly id: string;
      readonly kind: 'trimesh';
      readonly translation?: ReadonlyVec3;
      readonly rotation?: ReadonlyQuat;
      readonly vertices: Float32Array;
      readonly indices: Uint32Array;
      readonly material: TerrainMaterial;
      readonly frictionMu?: number;
      readonly restitution?: number;
      readonly fixInternalEdges?: boolean;
    }
  | {
      readonly id: string;
      readonly kind: 'convexHull';
      readonly translation?: ReadonlyVec3;
      readonly rotation?: ReadonlyQuat;
      readonly points: Float32Array;
      readonly material: TerrainMaterial;
      readonly frictionMu?: number;
      readonly restitution?: number;
    };

export interface EnvironmentSpec {
  readonly id: string;
  readonly courseHash: string;
  readonly groundY: number;
  readonly spawnComXZ: readonly [number, number];
  readonly centerlineX: number;
  readonly startArea: StartAreaBounds;
  readonly colliders: readonly EnvironmentColliderSpec[];
}

export interface RuleStateSnapshot {
  readonly progressDistanceM: number;
  readonly originM: number;
  readonly maxProjectionM: number;
  readonly confirmedGateIndex: number;
  readonly pendingGate: boolean;
  readonly outOfBoundsTicks: number;
  readonly envelopeViolated: boolean;
  readonly terminationReason: string;
}

export interface P3RuleEvaluatorHook {
  /** 各競技外部 tick のコミット直後に 1 回呼ばれる。終了理由を返すと当該 tick で競技終了する。 */
  onCommittedCompetitionTick(context: {
    readonly tick: number;
    readonly adapter: PhysicsAdapter;
    readonly mapped: MappedMachine;
    readonly activeContacts: readonly ActiveContactInfo[];
  }): {
    readonly ruleState: RuleStateSnapshot;
    readonly terminateReason?: TerminationReason;
  };
  getRuleState(): RuleStateSnapshot;
  takeCheckpoint(): unknown;
  restoreCheckpoint(checkpoint: unknown): void;
}
```

### 2.2 `SimulationConfig`・実行結果・チェックポイント型

```ts
export type SimulationPhase = 'SETTLING' | 'COMPETITION';

export type TerminationReason =
  | 'FINISHED'
  | 'TIME_LIMIT'
  | 'OUT_OF_BOUNDS'
  | 'ENVELOPE_LIMIT'
  | 'INVALID_DESIGN'
  | 'SIM_NUMERICAL_FAILURE'
  | 'VM_ERROR'
  | 'HOST_ABORT';

export interface SimulationConfig {
  readonly engineConfig?: Partial<EngineConfig>;
  readonly solverConfig?: Partial<ImplicitSolverConfig>;
  readonly maxCompetitionTicks?: number;     // 既定: 14_400 (120 s)
  readonly settlingTicks?: number;           // 既定: 360 (3.0 s)
  readonly skipSettling?: boolean;           // 既定: false
  readonly bearingResistanceNm?: number;     // 既定: 0.01 N*m
  readonly ccdEnabled?: boolean;             // 既定: true
  readonly computeDigestEveryTick?: boolean; // 既定: false
  readonly digestEveryTicks?: number;        // 既定: 120 (1.0 s)
  readonly hashes?: Partial<StateDigestHashes>;
  readonly ruleHook?: P3RuleEvaluatorHook;
}

export interface TickStepOutcome {
  readonly phase: SimulationPhase;
  readonly tick: number;
  readonly committed: boolean;
  readonly terminated: boolean;
  readonly reason: TerminationReason | null;
  readonly solverEvalCount: number;
  readonly maxResidualRadS: number;
  readonly stateDigest?: string;
  readonly telemetry?: TelemetryFrame;
  readonly failureDiagnostic?: ImplicitSubstepFailureDiagnostic;
}

export interface RunSummaryResult {
  readonly resultVersion: '1.2';
  readonly runId: string;
  readonly phase: SimulationPhase;
  readonly ticks: number;
  readonly dtNumerator: 1;
  readonly dtDenominator: 120;
  readonly reason: TerminationReason;
  readonly energyJ: number;
  readonly massKg: number;
  readonly costCr: number;
  readonly stateDigest: string;
  readonly totalSolverEvals: number;
  readonly maxSolverResidualRadS: number;
  readonly failureDiagnostic?: ImplicitSubstepFailureDiagnostic;
  readonly verified: false;
}

export interface SimulationCheckpoint {
  readonly phase: SimulationPhase;
  readonly tick: number;
  readonly settled: boolean;
  readonly terminated: boolean;
  readonly reason: TerminationReason | null;
  readonly physicsCheckpoint: PhysicsCheckpoint;
  readonly vmSnapshot: VmSnapshot | null;
  readonly battery: BatteryLedgerState;
  readonly latchedOutputs: readonly VmOutputCommand[];
  readonly lastActuatorCurrentsA: readonly number[];
  readonly lastActuatorDrive: readonly number[];
  readonly lastActuatorBrake: readonly number[];
  readonly lastActuatorTorqueNm: readonly number[];
  readonly lastActuatorAvgVoltageV: readonly number[];
  readonly lastSubstepZ: readonly number[];
  readonly lastSubstepDriveMode: readonly ('neutral' | 'drive' | 'brake')[];
  readonly totalSolverEvals: number;
  readonly maxSolverResidualRadS: number;
  readonly lastTickSolverEvals: number;
  readonly lastTickMaxResidualRadS: number;
  readonly lastTickBusPowerW: number;
  readonly lastFailureDiagnostic: ImplicitSubstepFailureDiagnostic | null;
  readonly lastRuleState: RuleStateSnapshot | null;
  readonly passiveBrakeCacheEntries: ReadonlyArray<readonly [string, number, number]>;
  readonly contactLatched: readonly boolean[];
  readonly contactNow: readonly boolean[];
  readonly airtime: AirtimeDiagnostics;
  readonly settlingComYMin: readonly number[];
  readonly settlingComYMax: readonly number[];
  readonly settlingFailedReason: string | null;
  readonly ruleHookCheckpoint: unknown;
  readonly extensionStateBytes: Uint8Array;
}
```

### 2.3 `HeadlessSimulation` クラスシグネチャとライフサイクル

```ts
export class HeadlessSimulation {
  constructor(
    ir: MachineIR,
    env: EnvironmentSpec,
    config?: SimulationConfig,
    customAdapter?: PhysicsAdapter,
  );

  stepOuterTick(): TickStepOutcome;
  runSettling(): TickStepOutcome;
  runTicks(n: number): TickStepOutcome[];
  runToCompletion(runId?: string): RunSummaryResult;
  buildSummaryResult(runId?: string, overrideReason?: TerminationReason): RunSummaryResult;

  getStateDigest(): string;
  getTelemetry(): TelemetryFrame;
  getSnapshotLayout(): SnapshotLayoutMetadata;
  writeSnapshot(buffer: ArrayBuffer): void;

  takeCheckpoint(): SimulationCheckpoint;
  restoreCheckpoint(cp: SimulationCheckpoint): void;

  getAdapter(): PhysicsAdapter;
  getMappedMachine(): MappedMachine;
  getBatteryLedger(): BatteryLedgerState;
  getPhase(): SimulationPhase;
  getTick(): number;
  isTerminated(): boolean;
  getReason(): TerminationReason | null;
  dispose(): void;
}
```

**規範ライフサイクル（仕様 5 #8, 6.1, 6.2.4, 7 節）:**

1. **初期化（`new HeadlessSimulation`）:** `loadEnvironmentIntoAdapter` → `mapMachineIrToAdapter`（スポーン地面クリアランス `5 mm`、摩擦 `sqrt(mu)` + `Multiply`、`excludedColliderPairs` 適用）→ `compileController` + `new ControllerVm` → `ContactAndAirtimeTracker` / `SnapshotLayoutMetadata` / `BatteryLedgerState` 構築。`settlingTicks > 0` なら `phase = 'SETTLING'`、0 なら `phase = 'COMPETITION'`。
2. **整定フェーズ（`SETTLING`, 既定 360 ticks = 3.0 s）:**
   - モーター無通電・電池消費なし。各外部 tick で 2 内部 substep（`1/240 s`）を受動軸受抵抗 + S1 ばね/ダンパのみで前進（`physicsMicroSubsteps > 1` 時は各 microstep ごとに力・ばね力を再計算し、全 microstep の有効接触を集約）。
   - `tick === settlingTicks - 4` で `contactTracker.resetForSettlingWindow()` を呼び、競技 tick 0 が整定の最終 4 tick の接触ラッチを参照できるようにする（仕様 3.2 節）。
   - 全 tick で全 collider の `env.startArea` 内維持・全体 COM XZ 移動 `≤ 0.05 m` を検査。最終 60 tick（0.5 s）では全剛体線速度 `≤ 0.02 m/s`・角速度 `≤ 0.1 rad/s`・各剛体 COM Y 振幅 `≤ 0.005 m` を検査。違反時は即座に `terminated = true, reason = 'INVALID_DESIGN'`。
   - 正常完了時は整定完了 tick（`tick = 360`）のダイジェスト・テレメトリを正しく評価・出力した上で、位置・速度を一切書き換えずに `phase = 'COMPETITION', tick = 0, settled = true` へ遷移（仕様 5 #8）。
3. **競技フェーズ（`COMPETITION`, 120 Hz 外部 tick）:**
   - 外部 tick 先頭で `outerCheckpoint = takeCheckpoint()` を取得（ロールバック原点。テレメトリ・ソルバー診断カウンタ・受動ブレーキキャッシュを含む完全状態）。
   - 計算機電力（`2 W * (1/120 s)`）を予約。電力不足時は `latchedOutputs` を `neutral` 化し、VM へ `powered: false` を通知。
   - `tick % 4 === 0`（30 Hz）かつ `powerAvailable` のとき、`sampleSensorsToFixedPoint` で全 22 種センサーを有限値検査・量子化し `vm.step()` を実行後、`contactTracker.clearControlLatches()` を呼ぶ。非有限値や VM 異常時は `outerCheckpoint` へロールバックし `SIM_NUMERICAL_FAILURE` / `VM_ERROR` で終了（`committed: false`）。
   - 2 回の内部 substep（`sub0`, `sub1`）で `solveImplicitDriveSubstep` を実行。どちらかが不収束/予算超過/アンラップエイリアス/非有限になった場合は即座に `outerCheckpoint` へロールバックし `SIM_NUMERICAL_FAILURE`（`committed: false`）。
   - 両 substep 成功後、全剛体・全関節の有限値とアンカー誤差 `≤ 0.05 m` を検証。失敗時はロールバック。
   - 検証通過後に電池台帳・`contactNow`・アクチュエータ時間平均電流/トルク/端子電圧・`tick += 1`・`ruleHook.onCommittedCompetitionTick()` を **1 回だけ原子コミット**する。

### 2.4 P2 独立フィクスチャと統合後必須ゲート（P2 では `NOT_RUN`）

- **P2 付属の独立環境フィクスチャ（`packages/sim-core/src/environments.ts`）:**
  - `createFlatAsphaltEnvironment`（平地アスファルト・既定 `centerlineX = 0`）
  - `createSlopeEnvironment`（傾斜路・`PH04`/`PH11`/`PH19` 検証用）
  - `createWallStallEnvironment`（壁押し失速・`PH07`/`PH19` 検証用）
  - `createFlatTriMeshEnvironment`（TriMesh 継ぎ目検証・`FIX_INTERNAL_EDGES`）
- **P2 スコープ外のため `NOT_RUN` として明示し、統合後に必須実行するゲート:**
  - **P3（コース・採点・リプレイ）:** `practice-01` / `qual-01` / `main-01` / `lab-endurance` 実コース形状、ゲート進捗・境界外 120 tick 累積・動的外形検査、採点式校正、`DESIGN` 固定 VM / `CONTROL` 固定機体資産、Replay v2 圧縮・CRC32・seek table・32 MiB 打切り（`PH12`/`PH13`/`PH15`(コース実走側)/`PH17`/`PH18`(公式コース側)/`PH23`/`PH24`(実走側)/`PH27`/`PH28`、`CF04`, `CF10`, `CF14`）。
  - **P4/P5（3D 描画・UI・実機性能）:** Three.js レンダラーによる 30 Hz → 60/120 FPS 補間・連続ヒンジ累積角再構成描画（`CF03` の描画比較側、`CF13` のレンダラー側）、Playwright 複数ビューポート・実機 iOS/Android 60 秒試走・10 分耐久（14.4 節）。
  - **クロスブラウザ/クロスアーキテクチャ再現性（`CF02`）:** Chrome / Firefox / WebKit × x86_64 / ARM64 実機での状態ダイジェスト・スコア・チェックポイント列のビット一致検証。

---

## 3. P4/P5 スナップショット・テレメトリ・Web Worker 契約

### 3.1 スナップショットバイナリレイアウト（仕様 9.2 / 10.4 節）

`packages/sim-core/src/snapshot.ts` と `apps/web-worker/src/protocol.ts` が共有する厳密なリトルエンディアン配置：

```text
totalByteLength = align8(bodyCount * 28) + continuousJointCount * 8
```

| バイト範囲 | 型 | エンディアン | 内容 |
|---|---|---|---|
| `[0, bodyCount * 28)` | `Float32Array`（7 要素/剛体） | LE | `mapped.bodies` 順の `[x, y, z, qx, qy, qz, qw]`（28 B/剛体） |
| `[bodyCount * 28, align8(bodyCount * 28))` | `Uint8Array`（0 または 4 B） | — | 8 バイト境界パディング（必ず `0x00` ゼロ埋め） |
| `[align8(bodyCount * 28), totalByteLength)` | `Float64Array`（1 要素/関節） | LE | `mapped.continuousHingeJointIndices` 順の連続ヒンジ累積アンラップ角（rad, `-0 → +0` 正規化, 8 B/関節） |

### 3.2 `SnapshotLayoutMetadata`（ロード時静的マップ・仕様 10.4 節）

レンダラー（P4/P5）は `loaded` メッセージで受け取る `SnapshotLayoutMetadata` を使い、30 Hz スナップショットを 60/120 FPS へ補間する。連続回転車輪などでは `continuousJointMap` の親子関係・軸・アンカー情報と `Float64Array` 累積角の線形補間を用いて、高回転時の SLERP 逆転・エイリアシングを回避して子剛体姿勢を再構成する。

```ts
export interface SnapshotBodyMapEntry {
  readonly bodyIndex: number;
  readonly bodyId: string;
  readonly isRoot: boolean;
  readonly parts: readonly {
    readonly partId: string;
    readonly partKind: string;
    readonly localPosition: ReadonlyVec3;
    readonly localRotation: ReadonlyQuat;
  }[];
  readonly colliders: readonly {
    readonly colliderId: string;
    readonly partId: string;
    readonly ownerKind: 'part' | 's1_barrel' | 's1_rod';
    readonly localPosition: ReadonlyVec3;
    readonly localRotation: ReadonlyQuat;
  }[];
}

export interface SnapshotContinuousJointMapEntry {
  readonly continuousJointIndex: number;
  readonly jointIndex: number;
  readonly jointId: string;
  readonly parentBodyIndex: number;
  readonly childBodyIndex: number;
  readonly anchorA: ReadonlyVec3;
  readonly anchorB: ReadonlyVec3;
  readonly axisA: ReadonlyVec3;
  readonly axisB: ReadonlyVec3;
}

export interface SnapshotLayoutMetadata {
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly poseByteLength: number;
  readonly jointAnglesByteOffset: number; // align8(poseByteLength)
  readonly totalByteLength: number;
  readonly bodyMap: readonly SnapshotBodyMapEntry[];
  readonly continuousJointMap: readonly SnapshotContinuousJointMapEntry[];
}
```

### 3.3 `TransferableBufferPool` ラウンドロビン 4-Buffer 所有権ライフサイクル（仕様 10.4 節）

`apps/web-worker/src/protocol.ts` の `TransferableBufferPool`（`POOL_BUFFER_COUNT = 4`）は、ラウンドロビン取得インデックス（`nextAcquireIndex`）で全 4 枚のバッファを均等循環しながら所有権を管理する：

```text
FREE  ──acquireForFill() [round-robin]──▶  WORKER_FILL  ──commitTransfer(postMessage([buf]))──▶  MAIN_OWNED
  ▲                                              │                                                     │
  │                                   releaseUnstartedFill()                                    recycleBuffer
  └──────────────────────────────────────────────┴─────────────────────────────────────────────────────┘
```

- **`configure(bodyCount, continuousJointCount, runId)`:** `load` ごとに `poolGeneration` をインクリメントし、`nextAcquireIndex = 0` にリセットした上で、正確な `totalByteLength` の 4 枚の `ArrayBuffer` を `FREE` で新規確保する。
- **ラウンドロビン循環と実測検証:** `acquireForFill()` は `nextAcquireIndex` から巡回探索して次の `FREE` スロットを取得し、`nextAcquireIndex = (idx + 1) % slotCount` を進める。実ブラウザ E2E（`docs/p2/browser-p2-report.json`）では 120 tick 走行中に `30/30` スナップショット全件を 4 枚均等（`bufferIdCounts: [8, 8, 7, 7]`）にライブ循環・返却できることを確認済み。
- **4 枚枯渇時の挙動（仕様 10.4 / CF13）:** `acquireForFill()` が `null` を返した場合、スナップショット送信のみをスキップし、物理ステップ・採点・`stateDigest` には一切影響させない。
- **返却検証（`recycleBuffer`）:** `workerEpoch`・`runId`・`poolGeneration`・`bufferId`・`state === 'MAIN_OWNED'`・`byteLength` の 6 条件を検証し、不一致（旧 run / 旧 generation の遅延返却等）は安全に破棄してエラー理由（`EPOCH_MISMATCH` 等）を返す。

### 3.4 `TelemetryFrame` 契約（仕様 9.1 節・10 Hz）

```ts
export interface AirtimeDiagnostics {
  readonly currentAirtimeSubsteps: number;
  readonly currentAirtimeS: number;
  readonly maxAirtimeS: number;
  readonly lastLandingNormalRelVelMps: number | null;
  readonly lastLandingNormalImpulseNs: number | null;
  readonly landingCount: number;
}

export interface ActuatorTelemetry {
  readonly actuatorId: string;
  readonly mode: 'neutral' | 'drive' | 'brake';
  readonly commandDrive: number;
  readonly commandBrake: number;
  readonly actualCurrentA: number;
  readonly jointTorqueNm: number;
  readonly avgTerminalVoltageV: number;
  readonly jointSpeedRadS: number;
}

export interface EnergyBalanceAudit {
  readonly kineticEnergyJ: number;
  readonly potentialEnergyJ: number;
  readonly springEnergyJ: number;
  readonly totalMechanicalEnergyJ: number;
  readonly cumulativeElectricalInputJ: number;
  readonly cumulativeCopperLossJ: number;
  readonly cumulativeGearLossJ: number;
  readonly cumulativeDumpEnergyJ: number;
  readonly cumulativeComputerEnergyJ: number;
}

export interface TelemetryFrame {
  readonly phase: SimulationPhase;
  readonly tick: number;
  readonly simTimeS: number;
  readonly progress: number;
  readonly speedMps: number;
  readonly bodyUpDot: number;
  readonly batteryRemainingJ: number;
  readonly batterySoc: number;
  readonly totalBusPowerW: number;
  readonly cumulativeEnergyJ: number;
  readonly actuators: readonly ActuatorTelemetry[];
  readonly maxConstraintAnchorErrorM: number;
  readonly activeExternalContactCount: number;
  readonly solverTrialCount: number;
  readonly maxSolverResidualRadS: number;
  readonly airtime: AirtimeDiagnostics;
  readonly vmLastTickDiagFlags: number;
  readonly vmCumulativeDiagCounts: Readonly<VmDiagCounts>;
  readonly energyAudit: EnergyBalanceAudit;
}
```

### 3.5 Web Worker P2 メッセージスキーマ・協調的非同期スケジューラ・厳格ガード（`apps/web-worker/src/{p2-sim-handler,worker}.ts`）

すべてのメッセージは P0 共通 `MessageEnvelope`（`protocolVersion: '1.0'`, `workerEpoch`, `runId`, `requestId?`）を継承する。

```ts
// Main -> Worker (P2 追加)
export interface LoadSimMessage extends MessageEnvelope {
  type: 'load';
  runId: string;
  machineJsonBytes: Uint8Array | string;
  environment?: EnvironmentSpec; // 省略時: createFlatAsphaltEnvironment()
  config?: SimulationConfig;
}
export interface StartSimMessage extends MessageEnvelope {
  type: 'start';
  runId: string;
  maxTicks?: number;
}
export interface PauseSimMessage extends MessageEnvelope {
  type: 'pause';
  runId: string;
}
export interface ResumeSimMessage extends MessageEnvelope {
  type: 'resume';
  runId: string;
}
export interface StepSimMessage extends MessageEnvelope {
  type: 'step';
  runId: string;
  ticks?: number; // 既定: 1
}

// Worker -> Main (P2 追加 + 既存 SnapshotMessage 接続)
export interface LoadedSimMessage extends MessageEnvelope {
  type: 'loaded';
  runId: string;
  poolGeneration: number;
  snapshotLayout: SnapshotLayoutMetadata;
  stateDigest: string;
}
export interface TelemetryMessage extends MessageEnvelope {
  type: 'telemetry';
  runId: string;
  telemetry: TelemetryFrame;
}
export interface ResultMessage extends MessageEnvelope {
  type: 'result';
  runId: string;
  result: RunSummaryResult;
}
// 既存 SnapshotMessage (30 Hz / tick % 4 === 0, ArrayBuffer Transferable)
export interface SnapshotMessage extends MessageEnvelope {
  type: 'snapshot';
  runId: string;
  poolGeneration: number;
  bufferId: number;
  tick: number;
  bodyCount: number;
  continuousJointCount: number;
  buffer: ArrayBuffer;
}
```

- **協調的チャンク非同期スケジューラ（`P2WorkerSimSession`）:**
  - `start`（`runToCompletion`）は最大 `COOPERATIVE_CHUNK_TICKS = 2` tick ごと、および `snapshot` 転送直後に `setTimeout(..., 0)` でワーカーイベントループへ制御を返す。これにより `recycleBuffer`・`pause`・`resume`・`abort`・`dispose` が走行中もリアルタイムに処理される。
  - `pause` は実行タイマーを停止して待機状態へ移行し、`resume` は中断中の `activeRun` のチャンクループを再スケジュールする（`docs/p2/browser-p2-report.json` で途中停止・再開後の `stateDigest` が非中断走行とビット完全一致することを確認済み）。
  - `abort` は走行中の `activeRun` を即座に停止し、`reason: 'HOST_ABORT'` の `result` を 1 回のみ返却して後続スナップショットを一切出さない。
- **厳格 `runId` / `activeRunId` ガード（`apps/web-worker/src/worker.ts`）:**
  - `load`: `activeRunId !== null || p2SimSession?.hasActiveRun()` の場合は `INVALID_INPUT` / `RUN_ALREADY_ACTIVE` を返却し、走行中セッションの上書きを禁止する。
  - `start` / `pause` / `resume` / `step`: ロード済みセッション不在時は `NO_ACTIVE_SIMULATION`、`msg.runId !== p2SimSession.getActiveRunId()` 時は `RUN_ID_MISMATCH`、他ラン（`bench` や実行中 `start`）との衝突時は `RUN_ALREADY_ACTIVE` を返却して拒否する。
- **送信頻度:** `snapshot` はコミット済み `tick % 4 === 0`（30 Hz）、`telemetry` は `tick % 12 === 0`（10 Hz）および終了時、`result` は終了・`abort`（`HOST_ABORT`）・`start` の `maxTicks` 到達時に送信する。

---

## 4. `FORGE-STATE-1` Tag 3 正式契約（`docs/p2/state-layout-p2.json`）

P2 では `ADR-P2-STATE-TAG3` として **`docs/p2/state-layout-p2.json`**（`layoutId: "forge-state-layout-p2"`, `schemaVersion: "1.2"`）を凍結した。P0 の凍結セクション（Tag 1/2/5）および P1 の凍結セクション（Tag 4）はバイト単位で無変更維持する。

### 4.1 ヘッダ（211 bytes, LE）

| 順序 | フィールド | 型 | バイト数 | 備考 |
|---|---|---|---|---|
| 1 | `magic` | `ascii_z` | 14 | `"FORGE-STATE-1\0"` |
| 2–7 | `physicsHash`, `rulesetHash`, `catalogHash`, `engineHash`, `courseHash`, `simCoreHash` | `bytes32` × 6 | 192 | 64 桁 hex は生 32 B に変換。`simCoreHash` は `getSimCoreHash()` |
| 8 | `phase` | `u8` | 1 | `0 = SETTLING`, `1 = COMPETITION` |
| 9 | `tick` | `u32` | 4 | 現フェーズ内のコミット済み外部 tick 数 |

### 4.2 全 7 セクション概要（昇順 Tag 1..7、各 `[u16 tag][u32 byteLength][payload]`）

| Tag | 名称 | ステータス | ペイロード仕様 |
|---|---|---|---|
| 1 | `bodies` | `FROZEN_P0` | `u32 count` + `105 B/body`（`pos3`, 符号正準化のみ `quat4`, `linvel3`, `angvel3` 各 `f64`, `isSleeping u8`） |
| 2 | `joints` | `FROZEN_P0` | `u32 count` + `24 B/joint`（`position`, `velocity`, `unwrappedAngle` 各 `f64`） |
| **3** | **`power_and_actuators`** | **`FROZEN_P2`** | **基本 20 B（`batteryRemainingJ: f64`, `cumulativeEnergyJ: f64`, `actuatorCount: u32`）+ `24 B/actuator`（`mapped.actuators` 順: `command: f64`, `actualCurrentA: f64`, `passiveBrake: f64`）。式: `16 + 4 + actuatorCount * 24`** |
| 4 | `controller_vm` | `FROZEN_P1` | P1 `encodeVmStateSection(vm, actuatorOrder)`（VM なし時は 6 B ヘッダ + 28 B ゼロペイロード） |
| 5 | `contacts` | `FROZEN_P0` | `u32 count` + `2 B/collider`（`mapped.colliders` 順: `latchedContact u8`, `contactNow u8`） |
| 6 | `course_progress_and_rules` | `FROZEN_P0_SCHEMA` | 38 B 固定部 + `utf8_string terminationReason`（P2 単独モードでも終了時は `this.reason` を `terminationReason` に格納、P3 `ruleHook` 指定時はフック状態に `this.reason` を同期） |
| 7 | `extension_state` | `FROZEN_P0_SCHEMA` | 生バイト列（既定 0 B） |

- すべての `f64` は有限値必須かつ `-0.0 → +0.0` 正規化。四元数は符号正準化のみ（格子量子化なし）とし、微小ドリフトを隠蔽しない。

---

## 5. ブリッジパッチ分離（P2 独立ファイル vs 共有ブリッジファイル）

並列ワークツリー開発と最小差分レビューを両立するため、P2 変更は以下の通り厳格に分離されている。

### 5.1 P2 独立新規ファイル（P0/P1 既存ファイルと衝突なし）

- **コアパッケージ (`packages/sim-core/`):**
  - `packages/sim-core/package.json`
  - `packages/sim-core/tsconfig.json`
  - `packages/sim-core/src/{index,types,environments,ir-mapper,motor-gear,battery-budget,passive-elements,sensors-contacts,implicit-solver,state-digest,snapshot,simulation}.ts`
- **Web Worker P2 ハンドラ:**
  - `apps/web-worker/src/p2-sim-handler.ts`
- **P2 テスト・E2E・独立 Python オラクル:**
  - `tests/p2/p2-electrical-battery.test.ts`
  - `tests/p2/p2-ir-mapping-passive-sensors.test.ts`
  - `tests/p2/p2-implicit-solver-rollback.test.ts`
  - `tests/p2/p2-state-digest-checkpoint.test.ts`
  - `tests/p2/p2-angvel-clamp.test.ts`
  - `tests/p2/p2-perf-stability.test.ts`
  - `tests/e2e/run-browser-p2.mjs`
  - `tests/python/verify_p2_oracle.py`
- **P2 ドキュメント・契約・実測レポート (`docs/p2/`):**
  - `docs/p2/state-layout-p2.json`
  - `docs/p2/python-p2-reference.json`
  - `docs/p2/api-contract.md`
  - `docs/p2/spec-traceability-matrix.md`
  - `docs/p2/adr-0002-angvel-clamp.md`
  - `docs/p2/p2-perf-report.json`
  - `docs/p2/browser-p2-report.json`
  - `docs/p2/review-round-1.md`

### 5.2 共有ブリッジファイル（`git status --short` と 1 対 1 一致する全 9 ファイル）

| ファイル | 変更内容 |
|---|---|
| `package.json` | ワークスペース/スクリプトへの `@forge-arena/sim-core` 登録 |
| `tsconfig.json` | `packages/sim-core` パス・参照の追加 |
| `vitest.config.ts` | `@forge-arena/sim-core` エイリアス追加 |
| `apps/web/vite.config.ts` | `@forge-arena/sim-core` バンドル解決エイリアス追加 |
| `tests/unit/architecture-deps.test.ts` | `packages/sim-core` の DAG 許可依存・禁止 API・直接 Rapier 禁止ルール追加 |
| `apps/web-worker/package.json` | `@forge-arena/sim-core` 依存追加（完全一致 semver） |
| `apps/web-worker/src/index.ts` | `p2-sim-handler.ts` の公開再エクスポート追加 |
| `apps/web-worker/src/protocol.ts` | P2 メッセージ型（`LoadSimMessage` 等）の discriminated union 追加および `TransferableBufferPool` ラウンドロビン取得（`nextAcquireIndex`） |
| `apps/web-worker/src/worker.ts` | `P2WorkerSimSession` への `load`/`start`/`pause`/`resume`/`step` ディスパッチ結線および厳格 `runId`/`activeRunId` ガード |

- **凍結維持確認:** `packages/math`, `packages/protocol`, `packages/catalog`, `packages/assembly`, `packages/controller-vm`, `packages/physics-rapier`, `packages/physics-probes`, `docs/p0/*`, `docs/p1/*` は 100% 無変更（`git status --short` にて確認済み）。
