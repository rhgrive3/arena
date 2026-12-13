# FORGE ARENA — P1 統合設計・API 契約仕様書

**フェーズ:** P1（`protocol` / `catalog` / `assembly` / `controller-vm` / `web-worker` 検証拡張）  
**準拠仕様:** `FORGE_ARENA_design_v1.3.md`（1.1, 3.1, 3.2, 4, 5, 6.3, 7, 8.1, 9, 9.1, 10.4, 12, 13, 14.1–14.6）  
**P0 ベースライン:** `docs/p0/p1-p2-handoff.md`, `rulesets/p0-physics-config.json`（`docs/p0/state-layout-p0.json` の Tag 4 暫定定義は P1 で `docs/p1/state-layout-p1.json` へ正式改訂）  
**P1 正式状態レイアウト:** `docs/p1/state-layout-p1.json`（Tag 4 `controller_vm` 規範契約）

---

## 1. パッケージ依存 DAG と P0 接続層の分離設計

### 1.1 P1 ワークスペース依存 DAG（循環参照禁止・仕様 1.1 節）

```text
@forge-arena/math (P0 確定 + P1 純粋算術追加)
        │
        ▼
@forge-arena/protocol (types / Bounded JSON / Schema / JCS / Hashes)
        │
        ├──────────────────────────┐
        ▼                          ▼
@forge-arena/catalog        @forge-arena/controller-vm
(ground-1.1 固定カタログ)    (BigInt 固定小数点 VM + Tag 4 符号化)
        │                          │
        ▼                          │
@forge-arena/assembly              │
(幾何・接続・統合慣性・予算・IR)     │
        │                          │
        └──────────┬───────────────┘
                   ▼
        @forge-arena/web-worker
        (P0 bench/pool 維持 + P1 validate/validation 拡張)
```

- **許容依存マップ（`tests/unit/architecture-deps.test.ts` で強制）:**
  - `@forge-arena/math`: `[]`
  - `@forge-arena/protocol`: `['@forge-arena/math']`
  - `@forge-arena/catalog`: `['@forge-arena/math', '@forge-arena/protocol']`
  - `@forge-arena/assembly`: `['@forge-arena/math', '@forge-arena/protocol', '@forge-arena/catalog']`
  - `@forge-arena/controller-vm`: `['@forge-arena/math', '@forge-arena/protocol']`
  - `@forge-arena/physics-rapier`: `['@forge-arena/math']`（P0 不変）
  - `@forge-arena/physics-probes`: `['@forge-arena/math', '@forge-arena/physics-rapier']`（P0 不変・本番バンドル分離）
  - `@forge-arena/web-worker`: `['@forge-arena/math', '@forge-arena/protocol', '@forge-arena/catalog', '@forge-arena/assembly', '@forge-arena/controller-vm', '@forge-arena/physics-rapier', '@forge-arena/physics-probes']`
  - `@forge-arena/web`: `['@forge-arena/web-worker']`

- **静的禁止 API（コアパッケージ全面禁止）:**
  - 対象: `packages/{math,protocol,catalog,assembly,controller-vm,physics-rapier}/src`
  - 禁止シンボル: `window`, `document`, `three`, `node:*`, `Date.now`, `performance.now`, `Math.random`
  - 決定性コアでの超越関数禁止（R1-04）: `packages/assembly/src` および `packages/controller-vm/src` ではブラウザ・エンジン依存の `Math.sin` / `Math.cos` / `Math.acos` / `Math.asin` を使用しない（代数式・内積・外積・固定小数点テーブルのみ使用）。
  - ワークスペース越境相対 import 禁止: パッケージ間参照は必ず `@forge-arena/*` 公開エントリ経由とする。
  - バージョン制約: 全 `package.json` で完全一致 semver のみ許可（`^`/`~`/`workspace:*` 禁止）。

### 1.2 P0 接続層の分離設計（不変契約の維持）

P0 既存資産（`packages/math/src/{quaternion,inertia,sha256}.ts`, `packages/physics-rapier`, `packages/physics-probes`, `rulesets/p0-physics-config.json`, `docs/p0/state-layout-p0.json`）は **変更禁止** とし、P1 は以下の明確な境界で接続する。

| 接続領域 | 提供元 | P1 利用先 | 契約・不変条件 |
|---|---|---|---|
| 基本型 | `@forge-arena/math` (`Vec3`, `ReadonlyVec3`, `Quat`, `ReadonlyQuat`, `Mat3`, `ReadonlyMat3`) | 全 P1 パッケージ（`protocol/src/types.ts` から再エクスポート） | 重複定義禁止。四元数は `[x, y, z, w]`、右手系 `+X右/+Y上/-Z前` |
| 四元数検証・正準化 | `validateQuatInput`, `canonicalizeQuat`, `normalizeZero` | `@forge-arena/protocol`, `@forge-arena/assembly` | 入力ノルム誤差 `≤ 1e-5`、`1e-12` 格子量子化 + `(w,x,y,z)` 符号正準化 + `-0 → +0` |
| 慣性計算・統合 | `boxInertia`, `cylinderXInertia`, `sphereInertia`, `composeCompositeMassProperties`, `decomposeInertiaTensor` | `@forge-arena/catalog`, `@forge-arena/assembly` | 円柱・車輪・S1 は `+X` 軸統一。`f64` 相対 Frobenius 誤差 `≤ 1e-10`、正定値・直交性・`det=+1`・三角不等式検証 |
| ばね安定 6-DOF 評価 | `invertMat3`, `quatToMat3`, `vec3Cross`, `vec3Dot` | `@forge-arena/assembly`（6.3 節検査） | `δt = 1/240 s` 固定で `δt * sqrt(k / m_eff) ≤ 0.25` および `c * δt / m_eff ≤ 0.5` を全合法域の保守下界 `m_eff` で検査 |
| SHA-256 | `sha256Hex`, `sha256Bytes` (`packages/math/src/sha256.ts`) | `@forge-arena/protocol`, `@forge-arena/catalog`, `@forge-arena/controller-vm` | 純粋 JS 実装を共有し `node:crypto` に依存しない（ブラウザ Web Worker 完結） |
| 接触除外ペア（G-06） | `PhysicsAdapter.setExcludedColliderPair()` (`packages/physics-rapier`) | `@forge-arena/assembly` が `MachineIR.excludedColliderPairs` を出力（P2 `sim-core` が登録） | P1 は `physics-rapier` を直接 import せず純粋データ（collider index ペア）として出力し層分離を維持 |
| `FORGE-STATE-1` Tag 4 | **`docs/p1/state-layout-p1.json`**（P1 正式契約。P0 不変ファイル `docs/p0/state-layout-p0.json` の暫定プレースホルダを正式改訂） | `@forge-arena/controller-vm`（`encodeVmStateSection` / `decodeVmStateSection`） | Little-endian、`[u16 tag=4][u32 payloadByteLength]` + `registers: u32 + i64[]` + `actuatorOutputs: u32 + (i64 drive, i64 brake)[]` + `lastTickDiagFlags: u32` + 4 種 `cumulativeDiagCounts` (`divZero`, `modDomain`, `sqrtDomain`, `saturated`: 各 `u32`)。デコード時は配列確保前の厳密境界チェック必須 |
| Web Worker 基盤 | `apps/web-worker/src/protocol.ts` (`MessageEnvelope`, `TransferableBufferPool`) | `apps/web-worker` P1 拡張（`p1-validate-handler.ts`） | 既存の `init`/`bench`/`abort`/`dispose`/`recycleBuffer` と 4-buffer プールを破壊せず `validate`/`validation` を追加 |

---

## 2. `@forge-arena/protocol` パッケージ契約

**責務:** Bounded UTF-8 JSON パース、Draft 2020-12 JSON Schema 検証、ドメイン正規化、RFC 8785 JCS シリアライズ、3 種 SHA-256 ハッシュ算出、安定エラーコード・型定義の単一真実源。

### 2.1 主要ファイル・エクスポート

- `packages/protocol/src/types.ts`: 全共有型・定数（`ValidationErrorCode`, `ValidationDiagnostic`, `MAX_DIAGNOSTICS`, `BoundedJsonNode`, `MachineJson`, `NormalizedMachine`, `PhysicsMachine`, `MachineHashes`, `NormalizedMachineBundle`, `PartInput`, `JointInput`, `ActuatorInput`, `SensorInput`, `ControllerInput`, `MachineRulesetLimits`, `MachineValidationSummary`）
- `packages/protocol/machine.schema.json`: Draft 2020-12 JSON Schema（仕様 3.2 節・7 節準拠、全オブジェクト `additionalProperties: false`）
- `packages/protocol/src/bounded-json.ts`: 独自トークナイザ／パーサー（バイト上限エラーコードは **`JSON_SIZE_LIMIT`** に統一）
- `packages/protocol/src/schema-validator.ts`: スキーマ・スカラー・`BATTERY_REQUIRED`・`constRawTokens` 抽出検証
- `packages/protocol/src/normalize.ts`: ドメイン正規化・JCS・3 種ハッシュ算出
- `packages/protocol/src/index.ts`: バレルエクスポート

### 2.2 関数シグネチャ契約

```ts
/**
 * 仕様 3.2 / 7 節準拠 Bounded JSON パーサー。
 * UTF-8 fatal decode、BOM 拒否（JSON_BOM_FORBIDDEN）、
 * 512 KiB 上限（JSON_SIZE_LIMIT に統一）、深さ 32（JSON_DEPTH_LIMIT）、
 * 20,000 ノード（JSON_NODE_LIMIT）、エスケープ復号後重複キー（JSON_DUPLICATE_KEY）、
 * 孤立 surrogate（JSON_SURROGATE_INVALID）、数値トークン <=64文字・|指数|<=100（JSON_NUMBER_TOKEN_LIMIT）を検査。
 * 全数値ノードに `raw: string` と `value: number` を保持する。
 */
export function parseBoundedJson(
  input: Uint8Array | string,
  options?: BoundedJsonParseOptions,
): BoundedJsonParseResult;

/**
 * BoundedJsonNode から MachineJson への厳密検証（Draft 2020-12 相当 + 未知キー・非有限数・
 * 四元数ノルム・name NFC/Bidi/C0-C1/320B・ID 正規表現・動力使用時 BATTERY_REQUIRED 検査）。
 * controller.program の `const` 命令は元十進トークンを `constRawTokens` に抽出する。
 * 診断は決定的ソートの上、最大 MAX_DIAGNOSTICS (100) 件で打ち切る。
 */
export function validateMachineStructure(
  root: BoundedJsonNode,
):
  | { readonly ok: true; readonly machine: MachineJson; readonly constRawTokens: ReadonlyMap<number, string> }
  | { readonly ok: false; readonly diagnostics: readonly ValidationDiagnostic[] };

/**
 * ドメイン正規化（仕様 3.1 / 9 節）:
 * - name を NFC 正規化
 * - parts / joints / actuators / sensors を ASCII id 昇順ソート
 * - controller.program は命令順を保持
 * - 全四元数を canonicalizeQuat（1e-12 格子 + 符号正準化）
 * - 全数値の -0 を +0 へ正規化
 */
export function normalizeMachine(machine: MachineJson, constRawTokens?: ReadonlyMap<number, string>): NormalizedMachine;

/** RFC 8785 互換 JSON Canonicalization Scheme シリアライザ（仕様 9 節）。 */
export function canonicalizeJcs(value: unknown): string;

/**
 * 3 種ハッシュ算出（仕様 9 節）:
 * - rawMachineHash: 元 UTF-8 bytes の SHA-256
 * - machineHash: JCS(normalized) の SHA-256
 * - physicsHash: JCS(omit(normalized, 'name')) の SHA-256
 */
export function computeMachineHashes(
  rawUtf8Bytes: Uint8Array,
  normalized: NormalizedMachine,
): MachineHashes;
```

---

## 3. `@forge-arena/catalog` パッケージ契約

**責務:** 仕様 4 節 `ground-1.1` カタログ（材料 3 種・車輪 3 種・電池 4 種・計算機 1 種・モーター 2 種・ギア 5 種・S1 直動ユニット・取付具/ばね/センサー費用・接触材質摩擦表）のハッシュ固定データと純粋計算関数。

### 3.1 型・定数契約

```ts
export interface MaterialCatalogEntry {
  readonly id: MaterialId;
  readonly densityKgPerM3: number;       // AL6061: 2700, STEEL: 7850, HDPE: 950
  readonly pricePerKgCr: number;         // AL6061: 8, STEEL: 2, HDPE: 30
  readonly referenceStrengthMpa: number; // 参考値のみ（V1 物理・得点非反映）
  readonly contactClass: PartContactClass;
}

export interface WheelCatalogEntry {
  readonly sku: WheelSku;
  readonly radiusM: number;              // W090: 0.09, W140: 0.14, W210: 0.21
  readonly widthM: number;               // W090: 0.055, W140: 0.08, W210: 0.11
  readonly massKg: number;               // W090: 0.40, W140: 0.85, W210: 1.80
  readonly costCr: number;               // W090: 19, W140: 32, W210: 60
  readonly contactClass: 'rubber';
}

export interface BatteryCatalogEntry {
  readonly sku: BatterySku;
  readonly sizeM: ReadonlyVec3;
  readonly massKg: number;
  readonly costCr: number;
  readonly capacityWh: number;
  readonly capacityJ: number;
  readonly nominalVoltageV: 24;
  readonly maxDischargeW: number;        // B30/B100: 1000, B50/B200: 2000
  readonly contactClass: 'polymer';
}

export interface ComputerCatalogEntry {
  readonly sku: ComputerSku;
  readonly sizeM: ReadonlyVec3;          // [0.08, 0.03, 0.06]
  readonly massKg: 0.12;
  readonly costCr: 15;
  readonly idlePowerW: 2;
  readonly contactClass: 'polymer';
}

export interface MotorCatalogEntry {
  readonly sku: MotorSku;
  readonly baseSizeM: ReadonlyVec3;      // M200: [0.05,0.05,0.06], M400: [0.07,0.06,0.08]
  readonly baseMassKg: number;           // M200: 0.30, M400: 0.55
  readonly baseCostCr: number;           // M200: 40, M400: 75
  readonly ratedPowerW: number;          // M200: 200, M400: 400
  readonly nominalVoltageV: 24;
  readonly maxTorqueNm: number;          // M200: 0.8, M400: 1.6
  readonly resistanceOhm: number;        // M200: 0.7, M400: 0.35
  readonly ktNmPerA: 0.0382;
  readonly keVsPerRad: 0.0382;
  readonly contactClass: 'metal';
}

export interface GearUnitCatalogEntry {
  readonly ratio: GearRatio;
  readonly extraMassKg: number;          // 0.05 / 0.08 / 0.12 / 0.18 / 0.30
  readonly extraCostCr: number;          // 5 / 8 / 12 / 18 / 30
  readonly efficiency: number;           // 0.95 / 0.92 / 0.90 / 0.87 / 0.82
  readonly extraLengthXM: number;        // 0.02 + 0.001 * ratio
}

export interface S1UnitCatalogSpec {
  readonly initialAnchorDistanceM: 0.30;
  readonly strokeLimitAbsM: 0.06;
  readonly costCr: 20;
  readonly cylinder: {
    readonly lengthM: 0.20;
    readonly outerRadiusM: 0.025;
    readonly innerRadiusM: 0.014;
    readonly massKg: 0.24;
    readonly contactClass: 'metal';
  };
  readonly rod: {
    readonly lengthM: 0.19;
    readonly radiusM: 0.012;
    readonly massKg: 0.24;
    readonly contactClass: 'metal';
  };
}
```

### 3.2 関数シグネチャ契約

```ts
export const GROUND_CATALOG_V1_1: GroundCatalog;
export function getCatalogHash(): string; // JCS(GROUND_CATALOG_V1_1) の SHA-256
export function getMaterialSpec(id: MaterialId): MaterialCatalogEntry;
export function getWheelSpec(sku: WheelSku): WheelCatalogEntry;
export function getBatterySpec(sku: BatterySku): BatteryCatalogEntry;
export function getComputerSpec(sku: ComputerSku): ComputerCatalogEntry;
export function getMotorSpec(sku: MotorSku): MotorCatalogEntry;
export function getGearUnitSpec(ratio: GearRatio): GearUnitCatalogEntry;
export function getMotorHousingSizeM(sku: MotorSku, ratio: GearRatio): Vec3;
export function getMotorOutputAnchorLocalM(sku: MotorSku, ratio: GearRatio): Vec3; // [lengthX / 2, 0, 0]
export function computeSpringMassKg(k: number, c: number): number; // 0.05 + 0.00002*k + 0.0001*c
export function computeSpringCostCr(k: number, c: number): number; // 5 + 厳密十進/整数境界 ceil(0.002*k + 0.02*c)（R1-05）
export function computeMaterialPartCostCr(massKg: number, pricePerKgCr: number): number; // 厳密境界 ceil(massKg * pricePerKgCr)（R1-05）
export function computePartGeometryAndMass(part: PartInput): ResolvedPartPhysicalSpec;
```

---

## 4. `@forge-arena/assembly` パッケージ契約

**責務:** 仕様 3.2, 4, 5, 6.3, 8.1 節の意味・幾何・組立・予算・ばね安定検証、固定接続 union-find による複合剛体統合（`@forge-arena/math` の `composeCompositeMassProperties` 再利用）、S1 実体生成、全可動域非干渉証明済み hinge ペア抽出、および正規化 `MachineIR` 生成。

### 4.1 `MachineIR` 型契約

```ts
export type ColliderShapeIR =
  | { readonly kind: 'box'; readonly halfExtents: ReadonlyVec3 }
  | { readonly kind: 'cylinderX'; readonly halfLength: number; readonly radius: number };

export interface ColliderIR {
  readonly colliderIndex: number;
  readonly sourcePartId: string;
  readonly role: 'part' | 's1_cylinder' | 's1_rod';
  readonly bodyIndex: number;
  readonly localPose: CanonicalPose; // 統合剛体 COM 基準ローカル姿勢
  readonly shape: ColliderShapeIR;
  readonly contactClass: PartContactClass;
  readonly volumeM3: number;
}

export interface CompositeBodyIR {
  readonly bodyIndex: number;
  readonly bodyId: string;           // 構成部品の最小 ASCII id（決定論的命名）
  readonly memberPartIds: readonly string[]; // ASCII 昇順
  readonly isRootBody: boolean;
  readonly massKg: number;
  readonly worldComM: ReadonlyVec3;
  readonly inertiaTensorWorld: ReadonlyMat3;
  readonly principalInertia: ReadonlyVec3;
  readonly principalAxesQuat: ReadonlyQuat;
  readonly frobeniusRelError: number;
  readonly colliderIndices: readonly number[];
}

export interface MovableJointIR {
  readonly jointIndex: number;
  readonly id: string;
  readonly kind: 'hinge' | 'slider';
  readonly bodyIndexA: number;
  readonly bodyIndexB: number;
  readonly partIdA: string;
  readonly partIdB: string;
  readonly anchorInBodyA: ReadonlyVec3; // Body A COM 基準
  readonly anchorInBodyB: ReadonlyVec3; // Body B COM 基準
  readonly axisInBodyA: ReadonlyVec3;
  readonly axisInBodyB: ReadonlyVec3;
  readonly limit: readonly [number, number] | null;
  readonly isContinuousHinge: boolean;
  readonly spring: SpringSpec | null;
}

export interface ExcludedColliderPairIR {
  readonly colliderIndexA: number;
  readonly colliderIndexB: number;
  readonly reason: 's1_nested_pair' | 'hinge_proven_non_intersecting';
  readonly jointId: string;
}

export interface ControllerIR {
  readonly registers: number;
  readonly program: NormalizedMachine['controller']['program'];
  /**
   * 仕様 7 節（R1-02）: Bounded JSON パーサーが抽出した `const` 命令の元十進トークン列
   * （キー: program インデックス、値: 生十進文字列）。
   * IEEE-754 float64 経由による精度劣化を防ぎ、ControllerVm へ無損失伝搬する。
   */
  readonly constRawTokens: ReadonlyMap<number, string>;
}

export interface MachineIR {
  readonly irVersion: '1.0';
  readonly catalogVersion: CatalogVersion;
  readonly catalogHash: string;
  readonly hashes: MachineHashes;
  readonly machine: NormalizedMachine;
  readonly controller: ControllerIR; // MachineIR.controller.constRawTokens を保持
  readonly rootBodyIndex: number;
  readonly bodies: readonly CompositeBodyIR[];
  readonly colliders: readonly ColliderIR[];
  readonly movableJoints: readonly MovableJointIR[];
  readonly actuators: readonly ActuatorIR[];
  readonly sensors: readonly SensorIR[];
  readonly excludedColliderPairs: readonly ExcludedColliderPairIR[];
  readonly summary: MachineValidationSummary;
}
```

### 4.2 関数シグネチャ契約

```ts
export interface AssembleOptions {
  readonly limits?: MachineRulesetLimits;   // 既定: terrain-open-1 上限
  readonly substepDt?: number;              // 既定: 1 / 240 (p0-physics-config.json 同期)
}

export type ValidateAndAssembleResult =
  | {
      readonly ok: true;
      readonly ir: MachineIR;
      /**
       * 仕様 7 節（R1-02）: `validateMachineSchema` から抽出された `const` 命令の厳密十進トークン。
       * `ir.controller.constRawTokens` と同一参照を保持し、web-worker / controller-vm へ無損失伝搬する。
       */
      readonly constRawTokens: ReadonlyMap<number, string>;
    }
  | {
      readonly ok: false;
      readonly diagnostics: readonly ValidationDiagnostic[];
    };

/**
 * 仕様 5 節・6.3 節・8.1 節の完全パイプライン:
 * 1. ID 一意・参照・kind 一致・battery/computer/motor/actuator/sensor 制約検査（BATTERY_REQUIRED 含む）
 * 2. 部品形状・質量・慣性・価格（厳密 ceil 境界）・外接寸法算出（S1 実体・取付具・ばね付加質量込み）
 * 3. 初期体積交差検査（許容侵入 <= 0.5 mm かつ体積比 <= 0.1%、S1 入れ子ペアのみ例外、motor 例外なし）
 * 4. 関節アンカー・表面距離（<= 0.5 mm）・軸一致（dot >= 0.99999 かつ代数変位 <= 0.5 mm）・S1 幾何検査
 * 5. 固定接続 union-find 統合 + 可動グラフ連結木検証（サイクル・非連結・平行可動エッジ拒否）
 * 6. 複合剛体質量・COM・Jacobi 慣性分解（@forge-arena/math 再利用）・最小剛体質量・質量比 <= 100:1 検査
 * 7. ばね 6-DOF 安定条件（δt*sqrt(k/m_eff) <= 0.25 かつ c*δt/m_eff <= 0.5）検査
 * 8. ルールセット予算（質量・価格・定格合計・部品/剛体/collider/関節/actuator/sensor/外接寸法・動的外形）検査
 * 9. 全可動域非干渉証明済み hinge ペア（軸方向厳密分離 axialGap >= -1e-12 または安全マージン付き全可動域検証：R1-03）と S1 入れ子ペアの除外リスト構築
 */
export function assembleMachine(
  bundle: NormalizedMachineBundle,
  options?: AssembleOptions,
): ValidateAndAssembleResult;

/** 生 UTF-8 バイト列（または文字列）から一括で parse -> schema -> normalize -> assemble を実行し、constRawTokens を無損失伝搬。 */
export function validateAndAssembleMachine(
  input: Uint8Array | string,
  options?: AssembleOptions,
): ValidateAndAssembleResult;
```

---

## 5. `@forge-arena/controller-vm` パッケージ契約

**責務:** 仕様 7 節の有界データ駆動制御 VM（`S = 1,000,000` の `BigInt` 固定小数点、1–128 レジスタ、1–1024 命令、全 21 命令、4096 点固定 sin/cos テーブル、診断フラグ、9.1 節 Tag 4 バイナリ符号化）。

### 5.1 定数・型契約

```ts
export const VM_SCALE = 1_000_000n;
export const VM_MIN_FIXED = -1_000_000_000_000n; // -10^12 (-10^6 実数)
export const VM_MAX_FIXED = 1_000_000_000_000n;  // +10^12 (+10^6 実数)
export const VM_TRIG_PERIOD_FIXED = 6_283_185n;  // 2*pi 近似
export const VM_PI_FIXED = 3_141_593n;           // pi 近似
export const VM_TRIG_TABLE_SIZE = 4096 as const;

export const VM_DIAG_BITS = Object.freeze({
  DIV_ZERO: 1 << 0,
  MOD_DOMAIN: 1 << 1,
  SQRT_DOMAIN: 1 << 2,
  SATURATED: 1 << 3,
} as const);

export interface VmDiagCounts {
  readonly divZero: number;
  readonly modDomain: number;
  readonly sqrtDomain: number;
  readonly saturated: number;
}

export interface VmOutputCommand {
  readonly actuatorId: string;
  readonly mode: 'neutral' | 'drive' | 'brake';
  /** Signed drive in [-1, 1] (mode === 'drive' のみ非ゼロ可) */
  readonly drive: number;
  /** Passive brake in [0, 1] (mode === 'brake' のみ非ゼロ可) */
  readonly brake: number;
}

export interface VmStepResult {
  readonly outputs: readonly VmOutputCommand[]; // ASCII actuatorId 昇順
  readonly lastTickDiagFlags: number;           // 当該制御 tick のビット OR (u32)
  readonly cumulativeDiagCounts: Readonly<VmDiagCounts>; // 4 種累計診断件数 (各 u32)
}

export interface VmSnapshot {
  readonly registers: readonly bigint[];        // 長さ = controller.registers (i64 範囲内)
  readonly driveOutputs: ReadonlyArray<readonly [string, bigint]>; // 正規化 actuator 順 (i64)
  readonly brakeOutputs: ReadonlyArray<readonly [string, bigint]>; // 正規化 actuator 順 (i64)
  readonly lastTickDiagFlags: number;           // u32
  readonly cumulativeDiagCounts: Readonly<VmDiagCounts>; // 4 種各 u32
}

export interface DecodedVmState {
  readonly tag: number;                         // 4 (STATE_TAG_CONTROLLER_VM)
  readonly registers: BigInt64Array;
  readonly actuatorOutputs: ReadonlyArray<{
    readonly drive: bigint;
    readonly brake: bigint;
  }>;
  readonly lastTickDiagFlags: number;
  readonly cumulativeDiagCounts: Readonly<VmDiagCounts>;
}
```

### 5.2 Tag 4 (`controller_vm`) 正式契約（`docs/p1/state-layout-p1.json`）

`docs/p0/state-layout-p0.json` は P0 時点の暫定プレースホルダであり、P1 で **`docs/p1/state-layout-p1.json`** を Tag 4 の正式規範契約として改訂した。改訂理由とレイアウト仕様は以下の通り：

1. **`drive` / `brake` 分離（固定小数点 `i64` ペア化）:** P0 暫定案の `outputLatches: u32 + f64[]` を廃止し、正規化 actuator 順の `actuatorOutputs: u32 + (i64 driveOutput, i64 brakeOutput)[actuatorCount]` とした。これにより VM 内部の固定小数点 `BigInt` 状態とビット単位で一致し、浮動小数点変換や `-0` 曖昧性を排除する。
2. **4 種 `cumulativeDiagCounts` の個別記録:** P0 暫定案の単一 `u32 cumulativeDiagCount` を、`divZero` / `modDomain` / `sqrtDomain` / `saturated` の 4 種 `u32` カウンタへ拡張し、チェックポイント復元と診断内訳の決定論的検証を両立する。
3. **確保前境界チェック（OOM 防止・CV-04）:** `decodeVmStateSection` は `BigInt64Array` や `actuatorOutputs` 配列を確保する**前**に、ヘッダの `payloadByteLength`・`registerCount`（`≤ 128`）・`actuatorCount`（`≤ 32`）および厳密ペイロード長 `4 + registerCount * 8 + 4 + actuatorCount * 16 + 20 === payloadByteLength` を検証し、不正ヘッダによる過大メモリ確保（OOM）を防止する。

### 5.3 関数シグネチャ契約

```ts
/** 仕様 7 節: 厳密十進トークン -> 固定小数点 BigInt（half-away-from-zero、範囲外飽和）。 */
export function parseDecimalTokenToFixed(rawToken: string): { value: bigint; saturated: boolean };

/** 仕様 7 節: d > 0 正規化 + sign(n) * floor((2*|n| + d) / (2*d))。 */
export function roundDiv(numerator: bigint, denominator: bigint): bigint;

/**
 * 静的検証（レジスタ範囲・sensor/actuator 参照・1 actuator 複数 output/brake 拒否）＋コンパイル。
 * `const` 命令は必ず `constRawTokens`（MachineIR.controller.constRawTokens / ValidateAndAssembleResult.constRawTokens）
 * を経由して厳密十進パースする。
 */
export function compileController(
  controller: NormalizedMachine['controller'],
  constRawTokens: ReadonlyMap<number, string>,
  validSensorIds: ReadonlySet<string>,
  validActuatorIds: readonly string[], // ASCII 昇順
):
  | { readonly ok: true; readonly program: CompiledControllerProgram }
  | { readonly ok: false; readonly diagnostics: readonly ValidationDiagnostic[] };

/** 決定論的 VM インスタンス（snapshot / restore により 6.2.4 節 rollback に完全対応）。 */
export interface ControllerVm {
  step(tick: number, sensorFixedValues: ReadonlyMap<string, bigint>): VmStepResult;
  reset(): void;
  getStateSnapshot(): VmSnapshot;
  restoreStateSnapshot(snapshot: VmSnapshot): void;
}

export function createControllerVm(program: CompiledControllerProgram): ControllerVm;

/** 仕様 9.1 節・docs/p1/state-layout-p1.json Tag 4 (`controller_vm`) バイナリエンコーダ／デコーダ。 */
export function encodeVmStatePayload(source: ControllerVm | VmSnapshot, actuatorOrder?: readonly string[]): Uint8Array;
export function encodeVmStateSection(source: ControllerVm | VmSnapshot, actuatorOrder?: readonly string[]): Uint8Array;
export function decodeVmStateSection(bytes: Uint8Array): DecodedVmState;
export function computeVmStateDigest(source: ControllerVm | VmSnapshot, actuatorOrder?: readonly string[]): string;

/** 4096 点固定周期 sin テーブルの SHA-256 ハッシュを返す。 */
export function getTrigTableHash(): string;
```

---

## 6. `@forge-arena/web-worker` P1 拡張契約（仕様 10.4 節・12 節）

P0 の `apps/web-worker/src/protocol.ts` が定義する `MessageEnvelope`（`protocolVersion`, `workerEpoch`, `runId`, `requestId?`）および `TransferableBufferPool`（4-buffer `FREE → WORKER_FILL → MAIN_OWNED → FREE`）をそのまま維持し、P1 で以下を追加する。`apps/web-worker/src/p1-validate-handler.ts` は重複ロジックを持たず、4 パッケージ（`@forge-arena/protocol`, `@forge-arena/catalog`, `@forge-arena/assembly`, `@forge-arena/controller-vm`）の公開エントリのみを呼び出す薄い接続層とする。

### 6.1 追加メッセージ型・サマリ・ガード契約

```ts
// Main -> Worker 追加
export interface ValidateMessage extends MessageEnvelope {
  type: 'validate';
  runId: string | null;
  /** 単一 UTF-8 JSON バイト列（Uint8Array）または文字列。 */
  machineJsonBytes: Uint8Array | string;
  /** P1 正式サポートは 'terrain-open-1' のみ（省略時は 'terrain-open-1'）。 */
  rulesetId?: string;
  expectedCatalogHash?: string;
}

export interface ValidationIrSummary {
  readonly partCount: number;
  readonly bodyCount: number;
  readonly colliderCount: number;
  readonly movableJointCount: number;
  readonly actuatorCount: number;
  readonly sensorCount: number;
  readonly totalMassKg: number;
  readonly totalCostCr: number;
  readonly totalRatedPowerW: number;
  readonly initialCenterOfMassM: ReadonlyVec3;
  readonly envelopeM: ReadonlyVec3;
  readonly maxDynamicRadiusM: number;
}

// Worker -> Main 追加
export interface ValidationMessage extends MessageEnvelope {
  type: 'validation';
  runId: string | null;
  status: 'OK' | 'INVALID_INPUT' | 'NUMERICAL_FAILURE';
  valid: boolean;
  hashes?: MachineHashes;
  /** 常時返却（エラー時も現行 ground-1.1 カタログハッシュを明示）。 */
  catalogHash: string;
  summary?: ValidationIrSummary;
  /** 決定的ソート済み・最大 MAX_DIAGNOSTICS (100) 件。 */
  diagnostics: readonly ValidationDiagnostic[];
}

export interface EpochRunGuardStats {
  readonly accepted: number;
  readonly rejectedEpochMismatch: number;
  readonly rejectedRunIdMismatch: number;
  readonly rejectedNoActiveRun: number;
}

/**
 * 仕様 10.4 節: workerEpoch / runId による遅延・旧ラン応答破棄ガード。
 * expectedRunId === null（アクティブラン不在時）に非 null の runId を持つ応答は
 * 厳格に拒否（rejectedNoActiveRun）する。
 */
export interface P1EpochRunGuard {
  registerRun(workerEpoch: number, runId: string): void;
  endRun(runId: string): void;
  shouldAcceptResponse(msg: Pick<MessageEnvelope, 'workerEpoch' | 'runId'>): boolean;
  getStats(): EpochRunGuardStats;
}
```

### 6.2 ステータス対応規則およびサポートルールセット（仕様 7.1 節・12 節）

| 検証結果 | `ValidationMessage.status` | `valid` | 備考 |
|---|---|---|---|
| 全検証通過（Parse / Schema / Assembly / VM 静的検証） | `'OK'` | `true` | `hashes`, `catalogHash`, `summary` を返却、`diagnostics: []` |
| 入力・構文・スキーマ・組立・予算・VM 静的違反・未対応ルールセット | `'INVALID_INPUT'` | `false` | 安定 `ValidationErrorCode` 配列（最大 100 件）を返却、暗黙修正禁止 |
| 慣性分解などの内部数値異常 | `'NUMERICAL_FAILURE'` | `false` | `code: 'NUMERICAL_FAILURE'` を含める |

- **P1 正式サポートルールセット:** `terrain-open-1` のみを正式サポートする。
- **`terrain-design-1` / `terrain-control-1` の扱い:** 仕様 7.1 節の固定コントローラ／固定機体ハッシュ検証が P2/P3 で実装されるまで、暫定クローンによる無検証受理を行わず **`RULESET_UNSUPPORTED`**（`status: 'INVALID_INPUT'`）を返却する。
- `validate` 実行はブラウザ Web Worker 完結であり、WASM 物理ワールドを初期化せずに実行可能とする。
- `validate` パイプラインは `validateAndAssembleMachine` が返却する `constRawTokens`（`ValidateAndAssembleResult.constRawTokens` / `MachineIR.controller.constRawTokens`）をそのまま `ControllerVm` 静的検証・プローブへ伝搬し、float64 経由の劣化を禁止する。

### 独立レビュー追補（定数の意味論と同一性）

- `normalizeMachine(machine, constRawTokens)` は、提出JSON由来の呼び出しで schema validator の完全な定数トークンマップを受け取る。`normalizeMachine(machine)` は既に正準化されたIRまたはプログラム生成済みのJS数値に限る。定数は共通 `parseDecimalToFixed` で厳密に丸め、整数値と飽和診断を保存する数値代表値を使用する。非飽和は `fixedInteger / 1_000_000`、飽和は符号別 `±1000001`。この代表値の再コンパイルは元トークンと同じ整数値・SATURATEDフラグを生む。原トークンは引き続き `constRawTokens` に保存する。JCSの仕様自体は変更しない。丸め前の実数が異なっても、同じVM意味論なら同じ正準値となる。これは仕様7/9節の整合化案であり、正式な規則固定時に承認・バージョン化し、旧ハッシュの互換性を仮定しない。
- VMの診断カウンターはTag 4と同じu32範囲、フラグは0..15。エンコードと復元は不正値を切り詰めない。actuator順はASCII ID昇順。上限近傍で次tickの最大命令数分の余裕がなければ、実行前にVM_ERRORとして拒否する（競技最大72000tick×1024命令では到達しない）。P0空Tag 4表現は変更しない。
- 診断用 `probeVmTicks` は1..1024の整数（省略時は従来どおり通常validate）。直接probeヘルパーは省略時10。異常値は組立やVM実行前にINVALID_INPUT。競技本体のtick上限を変更しない。
- Firefox/Safari/ARM64の合法性・hash一致は未確認。境界形状のクロスブラウザ実測を統合後に行う。未検証を合格扱いしない。

- P1入力軸・干渉・アンカー・外接半径の直接 `Math.hypot` 呼び出しを共通 `deterministicHypot` に置き換え、演算順序を明示した。極端な有限値でも二乗前にスケールする。実機Safari/Firefoxを含む同一判定の証明は別途CF02試験を必要とする。
