/**
 * FORGE ARENA — GARAGE Machine Editor, 3D Inspector & Legality Diagnostics View
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 3.2, 4, 5, 8.1, 11, and 12.
 *
 * Security & Accessibility Guarantees:
 * - Zero `innerHTML` usage: all untrusted strings (machine `name`, IDs, messages) use `textContent`.
 * - Zero hidden `<button>` elements with `display:none`: conditional UI mounts/unmounts cleanly.
 * - Export filename never uses machine `name`; always sanitized `machine-<hash8>.json`.
 * - Never silently mutates user JSON; diagnostics display recommended fix hints only.
 * - All interactive buttons and controls meet >= 44x44 CSS px touch target minimum.
 */

import {
  validateAndAssembleMachine,
  validateAndAssembleMachineV14,
  type MachineIR,
  type PartTransformIR,
  type RigidBodyIR,
} from '@forge-arena/assembly';
import {
  BATTERIES,
  MOTORS,
  computePartProperties,
  type CatalogPartInput,
  type PartPhysicalProperties,
} from '@forge-arena/catalog';
import {
  RULESET_OPEN_V1_LIMITS,
  parseBoundedJson,
  parseJsonPointer,
  type ActuatorInput,
  type JointInput,
  type MachineHashes,
  type NormalizedMachine,
  type PartInput,
  type SensorInput,
} from '@forge-arena/protocol';
import v14Reference from '../../../../fixtures/machines/reference-rover-v14.json';
import type {
  ValidationIrSummary,
  WorkerValidationDiagnostic,
} from '@forge-arena/web-worker';

import {
  ALL_SAMPLE_MACHINES,
  DEFAULT_SAMPLE_MACHINE,
  INVALID_SAMPLE_MACHINES,
  OFFICIAL_SAMPLE_MACHINES,
  getSampleMachineById,
} from '../data/sample-machines';

// ============================================================================
// Public Types (Wired by `apps/web/src/main.ts`)
// ============================================================================

export type GarageCameraMode = 'orbit' | 'iso' | 'front' | 'side' | 'top';
export type GarageQualityPreset = 'low' | 'standard' | 'high';

export interface GarageValidationResult {
  readonly v14MachineHash?: string;
  readonly status: 'OK' | 'INVALID_INPUT' | 'NUMERICAL_FAILURE' | 'HOST_ABORT';
  readonly valid: boolean;
  readonly catalogHash?: string;
  readonly hashes: MachineHashes | null;
  readonly summary: ValidationIrSummary | null;
  readonly diagnostics: readonly WorkerValidationDiagnostic[];
  readonly elapsedMs?: number;
}

export interface GarageViewportOptions {
  readonly initialQuality?: GarageQualityPreset;
  readonly initialCameraMode?: GarageCameraMode;
  readonly onPartSelect?: (partId: string | null) => void;
}

export interface GarageViewportHandle {
  setMachine(ir: MachineIR | null): void;
  setExplodedFactor(factor: number): void;
  setCollisionDebug(enabled: boolean): void;
  setComMarker(enabled: boolean): void;
  setAxesVisible(enabled: boolean): void;
  setSelectedPart(partId: string | null): void;
  resetCamera(): void;
  setCameraMode(mode: GarageCameraMode): void;
  setQualityPreset(preset: GarageQualityPreset): void;
  resize?(): void;
  dispose(): void;
}

export interface GarageViewContext {
  getCurrentMachineJson(): string;
  setCurrentMachineJson(rawJson: string): void;
  validateMachine(rawJson: string): Promise<GarageValidationResult>;
  onStartArenaRun(): void;
  onAnnounce(text: string, priority?: 'polite' | 'assertive'): void;
  mountViewport(
    hostEl: HTMLElement,
    options: GarageViewportOptions,
  ): Promise<GarageViewportHandle>;
}

// ============================================================================
// Scoped View Styles (Idempotent, Static CSS Only)
// ============================================================================

const GARAGE_STYLE_ID = 'forge-garage-view-styles';

const GARAGE_CSS = `
.garage-root {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: 100%;
  min-width: 0;
}

.garage-toolbar-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.garage-select,
.garage-input-control {
  min-height: 44px;
  max-width: 100%;
  min-width: 0;
  padding: 8px 12px;
  border-radius: 5px;
  border: 1px solid var(--border-strong, #394454);
  background: var(--bg-surface-alt, #1b2028);
  color: var(--text-primary, #eef1f6);
  font-family: var(--font-sans, sans-serif);
  font-size: 14px;
}

.garage-select:focus-visible,
.garage-textarea:focus-visible,
.garage-slider:focus-visible {
  outline: 2px solid var(--accent, #d9a036);
  outline-offset: 2px;
}

.garage-file-label {
  position: relative;
  overflow: hidden;
}

.garage-file-input-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.garage-quick-samples {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.garage-layout {
  display: grid;
  grid-template-columns: 1fr;
  gap: 14px;
  align-items: start;
}

@media (min-width: 1040px) {
  .garage-layout {
    grid-template-columns: minmax(0, 1.25fr) minmax(320px, 0.95fr);
    gap: 16px;
  }
}

.garage-column {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.garage-viewport-frame {
  position: relative;
  width: 100%;
  height: clamp(280px, 44vh, 460px);
  border-radius: 5px;
  border: 1px solid var(--border-subtle, #28303b);
  background: radial-gradient(circle at 50% 35%, #1a202a 0%, #0d1015 100%);
  overflow: hidden;
  touch-action: none;
}

.garage-viewport-host {
  width: 100%;
  height: 100%;
  touch-action: none;
}

.garage-viewport-status {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  text-align: center;
  color: var(--text-secondary, #a2adbc);
  font-size: 13px;
  pointer-events: none;
}

.garage-3d-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.garage-toggle-btn {
  min-height: 44px;
  min-width: 44px;
}

.garage-toggle-btn[aria-pressed="true"] {
  background: var(--run-bg, #292214);
  border-color: var(--accent, #d9a036);
  color: var(--run-text, #f3cd7a);
}

.garage-slider-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  padding: 6px 12px;
  border-radius: 5px;
  border: 1px solid var(--border-subtle, #28303b);
  background: var(--bg-surface-alt, #1b2028);
  flex: 1 1 220px;
}

.garage-slider {
  flex: 1 1 110px;
  min-height: 32px;
  accent-color: var(--accent, #d9a036);
}

.garage-notice {
  padding: 8px 12px;
  border-radius: 5px;
  border: 1px solid var(--run-border, #84662a);
  background: var(--run-bg, #292214);
  color: var(--run-text, #f3cd7a);
  font-size: 12px;
  line-height: 1.45;
}

.garage-dropzone {
  border: 1px dashed var(--border-strong, #394454);
  border-radius: 5px;
  padding: 10px 12px;
  background: var(--bg-canvas, #0d0f12);
  color: var(--text-secondary, #a2adbc);
  font-size: 12px;
  transition: border-color 120ms ease, background-color 120ms ease;
}

.garage-dropzone-active {
  border-color: var(--accent, #d9a036);
  background: var(--run-bg, #292214);
  color: var(--text-primary, #eef1f6);
}

.garage-textarea {
  width: 100%;
  min-height: 280px;
  max-height: 520px;
  resize: vertical;
  padding: 12px;
  border-radius: 5px;
  border: 1px solid var(--border-subtle, #28303b);
  background: var(--bg-canvas, #0d0f12);
  color: var(--text-primary, #eef1f6);
  font-family: var(--font-mono, monospace);
  font-size: 12.5px;
  line-height: 1.45;
  tab-size: 2;
}

.garage-editor-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.garage-diag-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 360px;
  overflow-y: auto;
}

.garage-diag-card {
  width: 100%;
  text-align: left;
  padding: 10px 12px;
  min-height: 44px;
  border-radius: 5px;
  border: 1px solid var(--fail-border, #8a323e);
  background: var(--fail-bg, #2f1519);
  color: var(--text-primary, #eef1f6);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-family: var(--font-sans, sans-serif);
}

.garage-diag-card:hover {
  border-color: var(--accent, #d9a036);
}

.garage-diag-card:focus-visible {
  outline: 2px solid var(--accent, #d9a036);
  outline-offset: 2px;
}

.garage-diag-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.garage-diag-code {
  font-family: var(--font-mono, monospace);
  font-size: 12px;
  font-weight: 700;
  color: var(--fail-text, #ff99a4);
}

.garage-diag-path {
  font-family: var(--font-mono, monospace);
  font-size: 12px;
  color: var(--text-secondary, #a2adbc);
  word-break: break-all;
}

.garage-diag-msg {
  font-size: 13px;
  color: var(--text-primary, #eef1f6);
  word-break: break-word;
}

.garage-diag-details {
  font-family: var(--font-mono, monospace);
  font-size: 11.5px;
  color: var(--text-secondary, #a2adbc);
  word-break: break-word;
}

.garage-diag-hint {
  font-size: 12px;
  color: var(--run-text, #f3cd7a);
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  padding-top: 4px;
}

.garage-meter-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px;
}

.garage-meter {
  background: var(--bg-surface-alt, #1b2028);
  border: 1px solid var(--border-subtle, #28303b);
  border-radius: 5px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.garage-meter-over {
  border-color: var(--fail-border, #8a323e);
  background: var(--fail-bg, #2f1519);
}

.garage-meter-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 6px;
  font-size: 12px;
}

.garage-meter-bar {
  width: 100%;
  height: 6px;
  border-radius: 3px;
  background: var(--bg-canvas, #0d0f12);
  overflow: hidden;
}

.garage-meter-fill {
  height: 100%;
  background: var(--accent, #d9a036);
}

.garage-meter-over .garage-meter-fill {
  background: var(--fail-text, #ff99a4);
}

.garage-tab-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.garage-tab-btn {
  min-height: 44px;
  min-width: 44px;
  padding: 8px 12px;
  border-radius: 5px;
  border: 1px solid var(--border-subtle, #28303b);
  background: var(--bg-surface-alt, #1b2028);
  color: var(--text-secondary, #a2adbc);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.garage-tab-btn[aria-selected="true"] {
  border-color: var(--accent, #d9a036);
  background: var(--run-bg, #292214);
  color: var(--run-text, #f3cd7a);
}

.garage-tree-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 240px;
  overflow-y: auto;
}

.garage-tree-item {
  width: 100%;
  min-height: 44px;
  padding: 8px 10px;
  border-radius: 5px;
  border: 1px solid var(--border-subtle, #28303b);
  background: var(--bg-surface-alt, #1b2028);
  color: var(--text-primary, #eef1f6);
  text-align: left;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
}

.garage-tree-item:hover {
  border-color: var(--border-strong, #394454);
}

.garage-tree-item-selected {
  border-color: var(--accent, #d9a036);
  background: var(--run-bg, #292214);
}

.garage-inspector-box {
  padding: 12px;
  border-radius: 5px;
  border: 1px solid var(--border-subtle, #28303b);
  background: var(--bg-surface-alt, #1b2028);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.garage-hash-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
}

.garage-hash-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.garage-hash-row dt {
  font-size: 11px;
  color: var(--text-muted, #788496);
}

.garage-hash-row dd {
  margin: 0;
  font-family: var(--font-mono, monospace);
  font-size: 11.5px;
  color: var(--text-secondary, #a2adbc);
  word-break: break-all;
}
`;

function ensureGarageStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(GARAGE_STYLE_ID)) return;
  const styleEl = document.createElement('style');
  styleEl.id = GARAGE_STYLE_ID;
  styleEl.textContent = GARAGE_CSS;
  document.head.appendChild(styleEl);
}

// ============================================================================
// Pure Helpers: Export Filename, Fix Hints, Formatting, Composite Inertia
// ============================================================================

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Generates a safe export filename `machine-<hash8>.json` (Spec Section 12:
 * never use untrusted machine `name` as a file path).
 */
export function sanitizeExportFilename(
  hashes: MachineHashes | null,
  rawJson: string,
): string {
  const candidate = hashes?.machineHash ?? hashes?.rawMachineHash ?? '';
  const match = candidate.toLowerCase().match(/^[0-9a-f]{8}/);
  const hash8 = match ? match[0] : fnv1a32Hex(rawJson);
  return `machine-${hash8}.json`;
}

/**
 * Maps validation error codes to actionable fix hints (never mutates user input).
 */
export function getDiagnosticFixHint(
  diag: Pick<WorkerValidationDiagnostic, 'code' | 'path' | 'details'>,
): string {
  switch (diag.code) {
    case 'JSON_DUPLICATE_KEY':
      return '推奨修正: 同一オブジェクト内の重複キーを削除し、1つのキーに統合してください（自動修正は行いません）。';
    case 'JSON_SIZE_LIMIT':
      return '推奨修正: ファイルサイズを 512 KiB 以下に削減してください（不要な空白や部品・VM命令の削減）。';
    case 'JSON_UTF8_INVALID':
    case 'JSON_BOM_FORBIDDEN':
    case 'JSON_SURROGATE_INVALID':
      return '推奨修正: BOMなしUTF-8で保存し、孤立サロゲートや不正バイト列を除去してください。';
    case 'JSON_DEPTH_LIMIT':
    case 'JSON_NODE_LIMIT':
      return '推奨修正: JSONの入れ子深さを32以下、総ノード数を20,000以下に収めてください。';
    case 'JSON_NUMBER_LENGTH_LIMIT':
    case 'JSON_NUMBER_EXPONENT_LIMIT':
    case 'JSON_NUMBER_TOKEN_LIMIT':
      return '推奨修正: 数値リテラルの桁数・指数範囲を仕様（長さ64文字以内・指数±100以内）に収めてください。';
    case 'JSON_PARSE_ERROR':
      return '推奨修正: JSON構文エラー（カンマ、括弧、引用符の対応）を修正してください。';
    case 'SCHEMA_INVALID':
    case 'UNKNOWN_KEY':
      return '推奨修正: 必須キーの型・範囲を確認し、V1仕様に存在しない未知キーを削除してください。';
    case 'ID_INVALID':
      return '推奨修正: IDは [A-Za-z][A-Za-z0-9_-]{0,31} の形式（先頭英字・32文字以内）にしてください。';
    case 'DUPLICATE_ID':
    case 'ID_DUPLICATE':
      return '推奨修正: 同じ配列内で重複しているIDを一意な名前に変更してください。';
    case 'REF_NOT_FOUND':
    case 'REF_UNKNOWN':
      return '推奨修正: 参照先の部品・関節・駆動ユニット・電池IDが存在することを確認してください。';
    case 'REF_KIND_MISMATCH':
      return '推奨修正: センサーや駆動ユニットの参照先が要求された種別（例: motor / hinge / battery）と一致するように修正してください。';
    case 'NAME_INVALID':
      return '推奨修正: name は NFC正規化後 1〜80文字・320 bytes以下、制御文字なしで指定してください。';
    case 'QUAT_INVALID':
      return '推奨修正: 四元数 q=[x,y,z,w] は有限値かつ単位長（誤差 1e-5 以内）に正規化してください。';
    case 'NON_FINITE_NUMBER':
      return '推奨修正: NaN や Infinity を有限の数値に置き換えてください。';
    case 'DIMENSION_RANGE':
      return '推奨修正: box各辺(0.015〜1.5m)・tube寸法(長さ0.03〜1.5m, 外半径0.01〜0.12m, 肉厚≥0.003m)・pose(±2m)を範囲内に調整してください。';
    case 'BATTERY_REQUIRED':
      return '推奨修正: 駆動ユニットを使用する場合は battery 部品を1個追加してください。';
    case 'BATTERY_LIMIT':
      return '推奨修正: battery 部品は1台につき最大1個までです。';
    case 'COMPUTER_REQUIRED':
    case 'COMPUTER_LIMIT':
      return '推奨修正: computer (C1) 部品は1台につきちょうど1個必須です。';
    case 'MOTOR_UNATTACHED':
      return '推奨修正: motor 部品は固定関節で他部品へ接続し、対応する actuator を1つ割り当ててください。';
    case 'PART_LIMIT':
      return '推奨修正: 部品数を上限 128 個以下に削減してください。';
    case 'BODY_LIMIT':
      return '推奨修正: 固定関節で部品を統合し、動的剛体数を上限 48 以下に削減してください。';
    case 'COLLIDER_LIMIT':
      return '推奨修正: S1ユニットを含む総 collider 数を上限 160 以下に削減してください。';
    case 'JOINT_LIMIT':
      return '推奨修正: 可動関節数を上限 47 以下に削減してください。';
    case 'ACTUATOR_DUPLICATE':
    case 'ACTUATOR_INVALID':
    case 'ACTUATOR_LIMIT':
      return '推奨修正: 1つの hinge と motor につき1 actuator のみ割当て、総数を 16 以下にしてください。';
    case 'SENSOR_INVALID':
    case 'SENSOR_LIMIT':
      return '推奨修正: センサー種別と対象IDを確認し、総数を 32 以下にしてください。';
    case 'CONTROLLER_INVALID':
    case 'VM_ERROR':
      return '推奨修正: controller の registers(1〜128)・program(1〜1024命令)・命令オペランドをV1仕様に合わせてください。';
    case 'MASS_LIMIT':
      return '推奨修正: 付属品を含む総質量を 50 kg 以下に軽量化してください。';
    case 'MIN_BODY_MASS':
      return '推奨修正: 統合後の各動的剛体の質量が 0.05 kg 以上になるよう部品寸法や材質を見直してください。';
    case 'MASS_RATIO_LIMIT':
      return '推奨修正: 可動関節で接続された2剛体間の質量比を 100:1 以下に調整してください。';
    case 'COST_LIMIT':
      return '推奨修正: 部品・関節・センサーの合計コストを上限 1000 cr 以下に抑えてください。';
    case 'POWER_LIMIT':
      return '推奨修正: 全モーターの定格出力合計を上限 2000 W 以下に収めてください。';
    case 'ENVELOPE_LIMIT':
      return '推奨修正: 初期姿勢の外接寸法を 1.5m(幅) × 1.2m(高さ) × 1.8m(長さ) 以内に収めてください。';
    case 'DYNAMIC_RADIUS_LIMIT':
      return '推奨修正: 全体重心Cから全collider頂点までの距離を半径 1.75 m 以内に収めてください。';
    case 'DISCONNECTED':
      return '推奨修正: すべての部品が関節を介して root 部品と連結するように接続を追加してください。';
    case 'JOINT_CYCLE':
      return '推奨修正: 固定統合後の可動関節グラフに閉ループや平行エッジがあります。木構造になるよう関節を整理してください。';
    case 'ANCHOR_MISMATCH':
      return '推奨修正: 関節の anchorA と anchorB の初期世界座標差を 1 mm (0.001 m) 以内に一致させてください。';
    case 'SURFACE_GAP':
      return '推奨修正: 接続する2部品の実形状表面の隙間を 0.5 mm 以内に密着させてください。';
    case 'AXIS_MISMATCH':
      return '推奨修正: axisA と axisB を単位ベクトルで同方向に揃え、先端の傾きずれを 0.5 mm 以内にしてください。';
    case 'OVERLAP':
      return '推奨修正: 部品同士の初期体積重複（許容侵入 0.5 mm かつ体積比 0.1% 以内）を解消してください。';
    case 'S1_GEOMETRY_INVALID':
    case 'S1_SWEEP_OVERLAP':
      return '推奨修正: S1直動ユニットの初期アンカー間隔 0.30m (誤差1mm以内)・ストローク ±0.06m・掃引干渉を確認してください。';
    case 'SPRING_UNSTABLE':
      return '推奨修正: slider の spring.k (0〜5000 N/m)・c (0〜300 N·s/m) が接続剛体質量に対して安定条件を満たすよう調整してください。';
    case 'CATALOG_HASH_MISMATCH':
    case 'RULESET_UNSUPPORTED':
    case 'PROTOCOL_VERSION_MISMATCH':
      return '推奨修正: catalogVersion ("ground-1.1") および ruleset ("terrain-open-1") が現行仕様と一致しているか確認してください。';
    case 'INVALID_DESIGN':
    case 'NUMERICAL_FAILURE':
      return '推奨修正: 慣性テンソル・質量特性や数値条件に異常がないか部品寸法と姿勢を確認してください。';
    default:
      return '推奨修正: エラー箇所のJSON契約（Section 3.2 / 5 / 8.1）を確認してください。';
  }
}

function fmtNum(n: number, digits = 3): string {
  if (!Number.isFinite(n)) return 'NaN';
  return n.toFixed(digits);
}

function fmtVec3(v: readonly [number, number, number], digits = 3): string {
  return `[${fmtNum(v[0], digits)}, ${fmtNum(v[1], digits)}, ${fmtNum(v[2], digits)}]`;
}

function fmtQuat(q: readonly [number, number, number, number], digits = 4): string {
  return `[${fmtNum(q[0], digits)}, ${fmtNum(q[1], digits)}, ${fmtNum(q[2], digits)}, ${fmtNum(q[3], digits)}]`;
}

interface CompositeInertiaSummary {
  readonly diagonal: readonly [number, number, number];
  readonly offDiagonal: readonly [number, number, number];
  readonly rootPrincipal: readonly [number, number, number] | null;
}

function computeCompositeInertiaSummary(ir: MachineIR): CompositeInertiaSummary {
  const [cx, cy, cz] = ir.metrics.centerOfMass;
  let ixx = 0;
  let iyy = 0;
  let izz = 0;
  let ixy = 0;
  let ixz = 0;
  let iyz = 0;
  let rootPrincipal: readonly [number, number, number] | null = null;

  for (const body of ir.bodies) {
    if (body.isRoot) {
      rootPrincipal = [
        body.principalInertia[0],
        body.principalInertia[1],
        body.principalInertia[2],
      ];
    }
    const m = body.massKg;
    const dx = body.centerOfMass[0] - cx;
    const dy = body.centerOfMass[1] - cy;
    const dz = body.centerOfMass[2] - cz;
    const d2 = dx * dx + dy * dy + dz * dz;
    const I = body.inertiaTensor;
    ixx += I[0] + m * (d2 - dx * dx);
    iyy += I[4] + m * (d2 - dy * dy);
    izz += I[8] + m * (d2 - dz * dz);
    ixy += I[1] - m * dx * dy;
    ixz += I[2] - m * dx * dz;
    iyz += I[5] - m * dy * dz;
  }

  return {
    diagonal: [ixx, iyy, izz],
    offDiagonal: [ixy, ixz, iyz],
    rootPrincipal,
  };
}

function safeComputePartProps(part: PartInput): PartPhysicalProperties | null {
  try {
    return computePartProperties(part as unknown as CatalogPartInput);
  } catch {
    return null;
  }
}

function describePartMaterialOrSku(part: PartInput): string {
  switch (part.kind) {
    case 'box':
    case 'tube':
      return part.material;
    case 'ballast':
      return 'STEEL (ballast)';
    case 'wheel':
    case 'battery':
    case 'computer':
      return part.sku;
    case 'motor':
      return `${part.sku} (ratio ${part.ratio}:1)`;
  }
}

function describePartDimensions(part: PartInput, props: PartPhysicalProperties | null): string {
  switch (part.kind) {
    case 'box':
    case 'ballast':
      return `${fmtNum(part.size[0], 3)} × ${fmtNum(part.size[1], 3)} × ${fmtNum(part.size[2], 3)} m (${Math.round(part.size[0] * 1000)} × ${Math.round(part.size[1] * 1000)} × ${Math.round(part.size[2] * 1000)} mm)`;
    case 'tube':
      return `L=${fmtNum(part.length, 3)} m, R_out=${fmtNum(part.outerRadius, 3)} m, wall=${fmtNum(part.wall, 3)} m (+X軸・外径円柱近似)`;
    case 'wheel':
      if (props && props.collider.kind === 'cylinderX') {
        return `R=${fmtNum(props.collider.radius, 3)} m, 幅=${fmtNum(props.collider.length, 3)} m (+X軸)`;
      }
      return part.sku;
    case 'motor':
    case 'battery':
    case 'computer':
      if (props) {
        const [sx, sy, sz] = props.sizeM;
        return `${fmtNum(sx, 3)} × ${fmtNum(sy, 3)} × ${fmtNum(sz, 3)} m (${Math.round(sx * 1000)} × ${Math.round(sy * 1000)} × ${Math.round(sz * 1000)} mm)`;
      }
      return part.sku;
  }
}

interface ParsedFallbackEntities {
  readonly name: string | null;
  readonly parts: readonly PartInput[];
  readonly joints: readonly JointInput[];
  readonly actuators: readonly ActuatorInput[];
  readonly sensors: readonly SensorInput[];
}

function extractFallbackEntities(rawJson: string): ParsedFallbackEntities | null {
  const parsed = parseBoundedJson(rawJson);
  if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null || Array.isArray(parsed.value)) {
    return null;
  }
  const obj = parsed.value as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name : null;
  const parts = Array.isArray(obj.parts)
    ? (obj.parts.filter((p) => typeof p === 'object' && p !== null && typeof (p as { id?: unknown }).id === 'string') as PartInput[])
    : [];
  const joints = Array.isArray(obj.joints)
    ? (obj.joints.filter((j) => typeof j === 'object' && j !== null && typeof (j as { id?: unknown }).id === 'string') as JointInput[])
    : [];
  const actuators = Array.isArray(obj.actuators)
    ? (obj.actuators.filter((a) => typeof a === 'object' && a !== null && typeof (a as { id?: unknown }).id === 'string') as ActuatorInput[])
    : [];
  const sensors = Array.isArray(obj.sensors)
    ? (obj.sensors.filter((s) => typeof s === 'object' && s !== null && typeof (s as { id?: unknown }).id === 'string') as SensorInput[])
    : [];
  return { name, parts, joints, actuators, sensors };
}

function highlightJsonSection(
  textarea: HTMLTextAreaElement,
  pointerPath: string,
  entityId: string | null,
): void {
  const text = textarea.value;
  if (text.length === 0) return;

  let start = -1;
  let end = -1;

  if (entityId) {
    const idNeedle = `"id": "${entityId}"`;
    const compactNeedle = `"id":"${entityId}"`;
    const idx = text.indexOf(idNeedle);
    if (idx >= 0) {
      start = idx;
      end = idx + idNeedle.length;
    } else {
      const compactIdx = text.indexOf(compactNeedle);
      if (compactIdx >= 0) {
        start = compactIdx;
        end = compactIdx + compactNeedle.length;
      }
    }
  }

  if (start < 0 && pointerPath.startsWith('/')) {
    const tokens = parseJsonPointer(pointerPath);
    const first = tokens?.[0];
    if (first) {
      const keyNeedle = `"${first}"`;
      const idx = text.indexOf(keyNeedle);
      if (idx >= 0) {
        start = idx;
        end = idx + keyNeedle.length;
      }
    }
  }

  if (start < 0) {
    start = 0;
    end = Math.min(text.length, 40);
  }

  textarea.focus();
  textarea.setSelectionRange(start, end);

  const linesBefore = text.slice(0, start).split('\n').length - 1;
  const approxLineHeight = 18;
  textarea.scrollTop = Math.max(0, linesBefore * approxLineHeight - 60);
}

// ============================================================================
// Main View Renderer
// ============================================================================

type TreeTab = 'parts' | 'joints' | 'actuators' | 'sensors';

export function renderGarageView(
  container: HTMLElement,
  ctx: GarageViewContext,
): () => void {
  ensureGarageStyles();
  container.replaceChildren();

  let disposed = false;
  let validationSeq = 0;
  let lastValidation: GarageValidationResult | null = null;
  let currentIr: MachineIR | null = null;
  let currentNormalized: NormalizedMachine | null = null;
  let currentFallback: ParsedFallbackEntities | null = null;
  let selectedPartId: string | null = null;
  let activeTreeTab: TreeTab = 'parts';
  let viewportHandle: GarageViewportHandle | null = null;

  // 3D inspection state (observation-only)
  let explodedFactor = 0;
  let collisionDebugEnabled = false;
  let comMarkerEnabled = true;
  let axesVisibleEnabled = true;
  let cameraMode: GarageCameraMode = 'orbit';
  let qualityPreset: GarageQualityPreset = 'standard';

  const initialJson = ctx.getCurrentMachineJson().trim().length > 0
    ? ctx.getCurrentMachineJson()
    : DEFAULT_SAMPLE_MACHINE.json;

  // ---- Root ----
  const root = document.createElement('div');
  root.className = 'garage-root';
  root.setAttribute('data-view', 'garage');
  container.appendChild(root);

  // ==========================================================================
  // Section 1: Sample Selector, Import / Export & Actions Bar
  // ==========================================================================
  const importPanel = document.createElement('section');
  importPanel.className = 'panel';
  root.appendChild(importPanel);

  const importHeader = document.createElement('div');
  importHeader.className = 'panel-header';
  const importTitle = document.createElement('h2');
  importTitle.className = 'panel-title';
  importTitle.textContent = 'GARAGE — 機体エディタ・合法性診断';
  const statusBadge = document.createElement('span');
  statusBadge.className = 'badge badge-neutral';
  statusBadge.setAttribute('data-testid', 'garage-validation-badge');
  statusBadge.textContent = '未検証';
  importHeader.append(importTitle, statusBadge);
  importPanel.appendChild(importHeader);

  const toolbarBar = document.createElement('div');
  toolbarBar.className = 'garage-toolbar-bar';
  importPanel.appendChild(toolbarBar);

  // Sample selector <select>
  const sampleLabel = document.createElement('label');
  sampleLabel.className = 'mono-muted';
  sampleLabel.textContent = 'サンプル機体:';
  sampleLabel.htmlFor = 'garage-sample-select';

  const sampleSelect = document.createElement('select');
  sampleSelect.id = 'garage-sample-select';
  sampleSelect.className = 'garage-select';
  sampleSelect.setAttribute('aria-label', 'サンプル機体を選択');

  const placeholderOpt = document.createElement('option');
  placeholderOpt.value = '';
  placeholderOpt.textContent = '— サンプルを選択 —';
  sampleSelect.appendChild(placeholderOpt);

  const officialGroup = document.createElement('optgroup');
  officialGroup.label = '公式サンプル (Valid)';
  for (const sample of OFFICIAL_SAMPLE_MACHINES) {
    const opt = document.createElement('option');
    opt.value = sample.id;
    opt.textContent = sample.label;
    officialGroup.appendChild(opt);
  }
  sampleSelect.appendChild(officialGroup);

  const invalidGroup = document.createElement('optgroup');
  invalidGroup.label = '診断テスト用無効例 (Invalid)';
  for (const sample of INVALID_SAMPLE_MACHINES) {
    const opt = document.createElement('option');
    opt.value = sample.id;
    opt.textContent = sample.label;
    invalidGroup.appendChild(opt);
  }
  sampleSelect.appendChild(invalidGroup);

  // Accessible File Input wrapped in styled <label> (zero hidden <button> with display:none)
  const fileLabel = document.createElement('label');
  fileLabel.className = 'btn btn-secondary garage-file-label';
  fileLabel.textContent = 'JSONファイル読込';
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.json,application/json';
  fileInput.className = 'garage-file-input-sr';
  fileInput.setAttribute('aria-label', 'machine.json ファイルを読み込む');
  fileLabel.appendChild(fileInput);

  // Export button
  const exportBtn = document.createElement('button');
  exportBtn.type = 'button';
  exportBtn.className = 'btn btn-secondary';
  exportBtn.textContent = 'JSON書出 (安全ファイル名)';

  // Start Arena Run button
  const startArenaBtn = document.createElement('button');
  startArenaBtn.type = 'button';
  startArenaBtn.className = 'btn btn-primary';
  startArenaBtn.textContent = 'ARENAで走行';
  startArenaBtn.disabled = true;

  toolbarBar.append(sampleLabel, sampleSelect, fileLabel, exportBtn, startArenaBtn);

  // Quick-load buttons for key samples
  const quickSamplesRow = document.createElement('div');
  quickSamplesRow.className = 'garage-quick-samples';
  const quickIds = ['reference-rover', 'walker-4leg', 'transformer-s1', 'gait-12joint-vm', 'invalid-anchor-mismatch'];
  for (const qid of quickIds) {
    const entry = getSampleMachineById(qid);
    if (!entry) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = entry.expectedValid ? 'btn btn-ghost' : 'btn btn-ghost';
    btn.textContent = entry.id;
    btn.title = entry.description;
    btn.addEventListener('click', () => {
      sampleSelect.value = entry.id;
      loadJsonAndValidate(entry.json, `サンプル「${entry.label}」を読み込みました。`);
    });
    quickSamplesRow.appendChild(btn);
  }
  const v14Sample = document.createElement('button');
  v14Sample.type = 'button'; v14Sample.className = 'btn btn-ghost';
  v14Sample.textContent = 'reference-rover-v14';
  v14Sample.addEventListener('click', () => loadJsonAndValidate(JSON.stringify(v14Reference,null,2), 'v1.4校正候補を読み込みました。'));
  quickSamplesRow.appendChild(v14Sample);
  importPanel.appendChild(quickSamplesRow);

  // ==========================================================================
  // Main 2-Column Responsive Layout
  // ==========================================================================
  const layout = document.createElement('div');
  layout.className = 'garage-layout';
  root.appendChild(layout);

  const leftCol = document.createElement('div');
  leftCol.className = 'garage-column';
  const rightCol = document.createElement('div');
  rightCol.className = 'garage-column';
  layout.append(leftCol, rightCol);

  // ==========================================================================
  // Left Column Panel A: 3D Inspection Viewport & Toolbar
  // ==========================================================================
  const viewportPanel = document.createElement('section');
  viewportPanel.className = 'panel';
  leftCol.appendChild(viewportPanel);

  const viewportHeader = document.createElement('div');
  viewportHeader.className = 'panel-header';
  const viewportTitle = document.createElement('h3');
  viewportTitle.className = 'panel-title';
  viewportTitle.textContent = '3D 機体インスペクタ';
  const machineNameLabel = document.createElement('span');
  machineNameLabel.className = 'mono-muted';
  machineNameLabel.setAttribute('data-testid', 'garage-machine-name');
  machineNameLabel.textContent = '—';
  viewportHeader.append(viewportTitle, machineNameLabel);
  viewportPanel.appendChild(viewportHeader);

  const viewportFrame = document.createElement('div');
  viewportFrame.className = 'garage-viewport-frame';
  const viewportHost = document.createElement('div');
  viewportHost.className = 'garage-viewport-host';
  viewportHost.setAttribute('role', 'region');
  viewportHost.setAttribute('aria-label', '3D機体プレビュー');
  const viewportStatusOverlay = document.createElement('div');
  viewportStatusOverlay.className = 'garage-viewport-status';
  viewportStatusOverlay.textContent = '3Dビューポートを初期化中...';
  viewportFrame.append(viewportHost, viewportStatusOverlay);
  viewportPanel.appendChild(viewportFrame);

  // 3D Inspection Toolbar (all buttons >= 44x44 CSS px)
  const controlsBar = document.createElement('div');
  controlsBar.className = 'garage-3d-controls';
  viewportPanel.appendChild(controlsBar);

  // Exploded View Slider (0%..100%, observation-only)
  const explodedWrap = document.createElement('label');
  explodedWrap.className = 'garage-slider-wrap';
  const explodedLabel = document.createElement('span');
  explodedLabel.textContent = '分解表示 (観察専用)';
  const explodedSlider = document.createElement('input');
  explodedSlider.type = 'range';
  explodedSlider.className = 'garage-slider';
  explodedSlider.min = '0';
  explodedSlider.max = '100';
  explodedSlider.step = '1';
  explodedSlider.value = '0';
  explodedSlider.setAttribute('aria-label', '分解表示スライダー (0%から100%、観察専用)');
  const explodedValue = document.createElement('span');
  explodedValue.className = 'mono-num';
  explodedValue.textContent = '0%';
  explodedWrap.append(explodedLabel, explodedSlider, explodedValue);

  // Collision Debug toggle
  const collisionBtn = document.createElement('button');
  collisionBtn.type = 'button';
  collisionBtn.className = 'btn btn-secondary garage-toggle-btn';
  collisionBtn.setAttribute('aria-pressed', 'false');
  collisionBtn.textContent = '衝突形状デバッグ';

  // COM Marker toggle
  const comBtn = document.createElement('button');
  comBtn.type = 'button';
  comBtn.className = 'btn btn-secondary garage-toggle-btn';
  comBtn.setAttribute('aria-pressed', 'true');
  comBtn.textContent = '重心 (COM)';

  // Axes X/Y/Z toggle
  const axesBtn = document.createElement('button');
  axesBtn.type = 'button';
  axesBtn.className = 'btn btn-secondary garage-toggle-btn';
  axesBtn.setAttribute('aria-pressed', 'true');
  axesBtn.textContent = '座標軸 X/Y/Z';

  // Reset View button
  const resetViewBtn = document.createElement('button');
  resetViewBtn.type = 'button';
  resetViewBtn.className = 'btn btn-secondary garage-toggle-btn';
  resetViewBtn.textContent = '視点リセット';

  // Camera Mode selector
  const cameraSelect = document.createElement('select');
  cameraSelect.className = 'garage-select';
  cameraSelect.setAttribute('aria-label', 'カメラモード');
  const cameraModes: ReadonlyArray<{ value: GarageCameraMode; label: string }> = [
    { value: 'orbit', label: 'カメラ: Orbit (自由)' },
    { value: 'iso', label: 'カメラ: 等角 (Iso)' },
    { value: 'front', label: 'カメラ: 正面 (-Z)' },
    { value: 'side', label: 'カメラ: 側面 (+X)' },
    { value: 'top', label: 'カメラ: 上面 (+Y)' },
  ];
  for (const cm of cameraModes) {
    const opt = document.createElement('option');
    opt.value = cm.value;
    opt.textContent = cm.label;
    cameraSelect.appendChild(opt);
  }

  // Quality Preset selector
  const qualitySelect = document.createElement('select');
  qualitySelect.className = 'garage-select';
  qualitySelect.setAttribute('aria-label', '描画品質プリセット');
  const qualityPresets: ReadonlyArray<{ value: GarageQualityPreset; label: string }> = [
    { value: 'low', label: '品質: Low' },
    { value: 'standard', label: '品質: Standard' },
    { value: 'high', label: '品質: High' },
  ];
  for (const qp of qualityPresets) {
    const opt = document.createElement('option');
    opt.value = qp.value;
    opt.textContent = qp.label;
    if (qp.value === qualityPreset) opt.selected = true;
    qualitySelect.appendChild(opt);
  }

  controlsBar.append(
    explodedWrap,
    collisionBtn,
    comBtn,
    axesBtn,
    resetViewBtn,
    cameraSelect,
    qualitySelect,
  );

  // Conditional notice slot (mounts/unmounts cleanly — zero display:none)
  const viewportNoticeSlot = document.createElement('div');
  viewportPanel.appendChild(viewportNoticeSlot);

  function renderViewportNotices(): void {
    viewportNoticeSlot.replaceChildren();
    if (collisionDebugEnabled) {
      const note = document.createElement('div');
      note.className = 'garage-notice';
      note.textContent =
        '衝突デバッグ表示中: tube 部品の衝突形状はV1仕様(3.2節)に基づき外径円柱として近似されます（内孔への貫通配置は不可）。分解表示は観察専用であり競技物理には影響しません。';
      viewportNoticeSlot.appendChild(note);
    } else if (explodedFactor > 0) {
      const note = document.createElement('div');
      note.className = 'garage-notice';
      note.textContent =
        `分解表示 (${Math.round(explodedFactor * 100)}%) は観察専用です。物理演算・衝突判定・スコアには一切影響しません。`;
      viewportNoticeSlot.appendChild(note);
    }
  }

  // ==========================================================================
  // Left Column Panel B: Editable JSON & Drag-and-Drop Import
  // ==========================================================================
  const editorPanel = document.createElement('section');
  editorPanel.className = 'panel';
  leftCol.appendChild(editorPanel);

  const editorHeader = document.createElement('div');
  editorHeader.className = 'panel-header';
  const editorTitle = document.createElement('h3');
  editorTitle.className = 'panel-title';
  editorTitle.textContent = 'machine.json エディタ (手動編集は暗黙変更されません)';
  const byteCounter = document.createElement('span');
  byteCounter.className = 'mono-muted';
  editorHeader.append(editorTitle, byteCounter);
  editorPanel.appendChild(editorHeader);

  const dropzone = document.createElement('div');
  dropzone.className = 'garage-dropzone';
  dropzone.textContent =
    'ここに machine.json をドラッグ＆ドロップして読み込み（単一UTF-8 JSON、最大 512 KiB）';
  editorPanel.appendChild(dropzone);

  const jsonTextarea = document.createElement('textarea');
  jsonTextarea.className = 'garage-textarea';
  jsonTextarea.spellcheck = false;
  jsonTextarea.setAttribute('aria-label', 'machine.json ソースエディタ');
  jsonTextarea.value = initialJson;
  editorPanel.appendChild(jsonTextarea);

  const editorActions = document.createElement('div');
  editorActions.className = 'garage-editor-actions';
  const validateBtn = document.createElement('button');
  validateBtn.type = 'button';
  validateBtn.className = 'btn btn-primary';
  validateBtn.textContent = '検証 (Validate)';
  const editorHint = document.createElement('span');
  editorHint.className = 'mono-muted';
  editorHint.textContent = '編集後は「検証 (Validate)」でWeb Workerの公式検証を実行します。';
  editorActions.append(validateBtn, editorHint);
  editorPanel.appendChild(editorActions);

  // ==========================================================================
  // Right Column Panel C: Structured Validation Diagnostics
  // ==========================================================================
  const diagPanel = document.createElement('section');
  diagPanel.className = 'panel';
  rightCol.appendChild(diagPanel);

  const diagHeader = document.createElement('div');
  diagHeader.className = 'panel-header';
  const diagTitle = document.createElement('h3');
  diagTitle.className = 'panel-title';
  diagTitle.textContent = '検証診断 (Legality Diagnostics)';
  const diagCountLabel = document.createElement('span');
  diagCountLabel.className = 'mono-muted';
  diagCountLabel.textContent = '0 件';
  diagHeader.append(diagTitle, diagCountLabel);
  diagPanel.appendChild(diagHeader);

  const diagBody = document.createElement('div');
  diagBody.className = 'garage-diag-list';
  diagPanel.appendChild(diagBody);

  // ==========================================================================
  // Right Column Panel D: Machine-Level Summary & Hashes
  // ==========================================================================
  const summaryPanel = document.createElement('section');
  summaryPanel.className = 'panel';
  rightCol.appendChild(summaryPanel);

  const summaryHeader = document.createElement('div');
  summaryHeader.className = 'panel-header';
  const summaryTitle = document.createElement('h3');
  summaryTitle.className = 'panel-title';
  summaryTitle.textContent = '機体サマリー・8.1節制限・ハッシュ';
  summaryHeader.appendChild(summaryTitle);
  summaryPanel.appendChild(summaryHeader);

  const summaryBody = document.createElement('div');
  summaryBody.className = 'garage-column';
  summaryPanel.appendChild(summaryBody);

  // ==========================================================================
  // Right Column Panel E: Part Tree & Inspector
  // ==========================================================================
  const treePanel = document.createElement('section');
  treePanel.className = 'panel';
  rightCol.appendChild(treePanel);

  const treeHeader = document.createElement('div');
  treeHeader.className = 'panel-header';
  const treeTitle = document.createElement('h3');
  treeTitle.className = 'panel-title';
  treeTitle.textContent = '構成ツリー・部品インスペクタ';
  treeHeader.appendChild(treeTitle);
  treePanel.appendChild(treeHeader);

  const tabRow = document.createElement('div');
  tabRow.className = 'garage-tab-row';
  tabRow.setAttribute('role', 'tablist');
  treePanel.appendChild(tabRow);

  const treeList = document.createElement('div');
  treeList.className = 'garage-tree-list';
  treePanel.appendChild(treeList);

  const inspectorBox = document.createElement('div');
  inspectorBox.className = 'garage-inspector-box';
  treePanel.appendChild(inspectorBox);

  // ==========================================================================
  // Rendering Sub-functions
  // ==========================================================================

  const utf8Encoder = new TextEncoder();

  function updateByteCounter(): void {
    const bytes = utf8Encoder.encode(jsonTextarea.value).byteLength;
    const kib = (bytes / 1024).toFixed(1);
    byteCounter.textContent = `${bytes.toLocaleString()} B (${kib} / 512.0 KiB)`;
  }

  function resolveDiagnosticTargetPart(diag: WorkerValidationDiagnostic): {
    partId: string | null;
    entityId: string | null;
  } {
    const parts = currentNormalized?.parts ?? currentFallback?.parts ?? [];
    const joints = currentNormalized?.joints ?? currentFallback?.joints ?? [];
    const actuators = currentNormalized?.actuators ?? currentFallback?.actuators ?? [];
    const sensors = currentNormalized?.sensors ?? currentFallback?.sensors ?? [];

    const tokens = parseJsonPointer(diag.path);
    if (!tokens || tokens.length < 2) {
      return { partId: null, entityId: null };
    }
    const section = tokens[0];
    const indexStr = tokens[1] ?? '';
    const idx = /^\d+$/.test(indexStr) ? Number(indexStr) : -1;
    if (idx < 0) return { partId: null, entityId: null };

    if (section === 'parts') {
      const part = parts[idx];
      return part ? { partId: part.id, entityId: part.id } : { partId: null, entityId: null };
    }
    if (section === 'joints') {
      const joint = joints[idx];
      return joint ? { partId: joint.a, entityId: joint.id } : { partId: null, entityId: null };
    }
    if (section === 'actuators') {
      const act = actuators[idx];
      return act ? { partId: act.motor, entityId: act.id } : { partId: null, entityId: null };
    }
    if (section === 'sensors') {
      const sen = sensors[idx];
      if (!sen) return { partId: null, entityId: null };
      const partMatch = parts.find((p) => p.id === sen.target);
      return { partId: partMatch ? partMatch.id : null, entityId: sen.id };
    }
    return { partId: null, entityId: null };
  }

  function renderDiagnostics(result: GarageValidationResult): void {
    diagBody.replaceChildren();

    if (result.valid && result.diagnostics.length === 0) {
      diagCountLabel.textContent = '0 件 (合格)';
      const okBox = document.createElement('div');
      okBox.className = 'badge badge-pass';
      okBox.textContent = `VALID — すべてのV1合法性検査を通過しました (${fmtNum(result.elapsedMs ?? 0, 1)} ms)`;
      diagBody.appendChild(okBox);
      return;
    }

    diagCountLabel.textContent = `${result.diagnostics.length} 件`;

    if (result.diagnostics.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'mono-muted';
      empty.textContent = `検証ステータス: ${result.status}`;
      diagBody.appendChild(empty);
      return;
    }

    for (const diag of result.diagnostics) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'garage-diag-card';

      const head = document.createElement('div');
      head.className = 'garage-diag-head';
      const codeEl = document.createElement('span');
      codeEl.className = 'garage-diag-code';
      codeEl.textContent = diag.code;
      const pathEl = document.createElement('span');
      pathEl.className = 'garage-diag-path';
      pathEl.textContent = diag.path || '/';
      head.append(codeEl, pathEl);

      const msgEl = document.createElement('div');
      msgEl.className = 'garage-diag-msg';
      msgEl.textContent = diag.message;

      card.append(head, msgEl);

      if (diag.details && Object.keys(diag.details).length > 0) {
        const detailsEl = document.createElement('div');
        detailsEl.className = 'garage-diag-details';
        detailsEl.textContent = `詳細: ${JSON.stringify(diag.details)}`;
        card.appendChild(detailsEl);
      }

      const hintEl = document.createElement('div');
      hintEl.className = 'garage-diag-hint';
      hintEl.textContent = getDiagnosticFixHint(diag);
      card.appendChild(hintEl);

      card.addEventListener('click', () => {
        const target = resolveDiagnosticTargetPart(diag);
        if (target.partId) {
          selectPart(target.partId, true);
        }
        highlightJsonSection(jsonTextarea, diag.path, target.entityId);
      });

      diagBody.appendChild(card);
    }
  }

  function createMeter(label: string, value: number, limit: number, unit: string, digits = 2): HTMLElement {
    const over = value > limit;
    const pct = limit > 0 ? Math.min(100, Math.max(0, (value / limit) * 100)) : 0;

    const wrap = document.createElement('div');
    wrap.className = over ? 'garage-meter garage-meter-over' : 'garage-meter';

    const head = document.createElement('div');
    head.className = 'garage-meter-head';
    const labelEl = document.createElement('span');
    labelEl.textContent = label;
    const valEl = document.createElement('span');
    valEl.className = 'mono-num';
    valEl.textContent = `${digits === 0 ? Math.round(value) : fmtNum(value, digits)} / ${digits === 0 ? Math.round(limit) : fmtNum(limit, digits)} ${unit}`;
    head.append(labelEl, valEl);

    const bar = document.createElement('div');
    bar.className = 'garage-meter-bar';
    const fill = document.createElement('div');
    fill.className = 'garage-meter-fill';
    fill.style.width = `${pct.toFixed(1)}%`;
    bar.appendChild(fill);

    wrap.append(head, bar);
    return wrap;
  }

  function createKvItem(label: string, value: string, mono = true): HTMLElement {
    const item = document.createElement('div');
    item.className = 'kv-item';
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    if (mono) dd.className = 'mono-num';
    dd.textContent = value;
    item.append(dt, dd);
    return item;
  }

  function renderSummary(result: GarageValidationResult, ir: MachineIR | null): void {
    summaryBody.replaceChildren();
    const s = result.summary;
    const lim = RULESET_OPEN_V1_LIMITS;

    if (!s) {
      const msg = document.createElement('div');
      msg.className = 'mono-muted';
      msg.textContent = '検証に合格すると、質量・予算・出力・外接寸法・重心・慣性テンソル・3種ハッシュが表示されます。';
      summaryBody.appendChild(msg);
      return;
    }

    const meters = document.createElement('div');
    meters.className = 'garage-meter-grid';
    meters.append(
      createMeter('総質量', s.totalMassKg, lim.maxTotalMassKg, 'kg', 3),
      createMeter('合計コスト', s.totalCostCr, lim.maxCostCr, 'cr', 0),
      createMeter('モーター定格合計', s.totalMotorRatedPowerW, lim.maxMotorRatedPowerSumW, 'W', 0),
      createMeter('部品数', s.partCount, lim.maxParts, '', 0),
      createMeter('動的剛体数', s.rigidBodyCount, lim.maxDynamicBodies, '', 0),
      createMeter('Collider数', s.colliderCount, lim.maxColliders, '', 0),
      createMeter('可動関節数', s.movableJointCount, lim.maxMovableJoints, '', 0),
      createMeter('Actuator数', s.actuatorCount, lim.maxActuators, '', 0),
      createMeter('Sensor数', s.sensorCount, lim.maxSensors, '', 0),
    );
    summaryBody.appendChild(meters);

    const kv = document.createElement('dl');
    kv.className = 'kv-grid';
    const [bw, bh, bl] = s.boundingBoxM;
    const [lw, lh, ll] = lim.maxInitialEnvelopeM;
    kv.append(
      createKvItem(
        '初期外接寸法 (W×H×L vs 上限)',
        `${fmtNum(bw, 3)}×${fmtNum(bh, 3)}×${fmtNum(bl, 3)} m (上限 ${lw}×${lh}×${ll} m)`,
      ),
      createKvItem(
        '動的半径 (vs 1.75 m)',
        `${fmtNum(s.maxDynamicRadiusM, 3)} / ${lim.maxDynamicEnvelopeRadiusM} m`,
      ),
      createKvItem('全体重心 COM [x, y, z]', `${fmtVec3(s.initialCenterOfMassM, 4)} m`),
      createKvItem(
        s.schemaVersion === '1.1' ? '電池 / Float64制御（校正候補）' : '電池 / 制御VM',
        `${fmtNum(s.batteryCapacityWh, 1)} Wh (${s.batteryMaxDischargeW} W) / ${s.schemaVersion === '1.1' ? 'expr-1.0' : `${s.controllerRegisters} reg, ${s.controllerInstructions} ops`}`,
      ),
    );

    if (ir) {
      const inertia = computeCompositeInertiaSummary(ir);
      kv.append(
        createKvItem(
          '全体慣性テンソル対角 [Ixx, Iyy, Izz]',
          `${fmtVec3(inertia.diagonal, 4)} kg·m²`,
        ),
        createKvItem(
          '非対角 [Ixy, Ixz, Iyz] / Root主慣性',
          `${fmtVec3(inertia.offDiagonal, 4)} / ${inertia.rootPrincipal ? fmtVec3(inertia.rootPrincipal, 4) : '—'} kg·m²`,
        ),
      );
    }
    summaryBody.appendChild(kv);

    if (result.v14MachineHash) {
      const identity = document.createElement('dl');
      identity.className = 'garage-hash-list';
      identity.appendChild(createKvItem('v1.4 raw SHA-256（校正候補）', result.v14MachineHash));
      summaryBody.appendChild(identity);
    }
    if (result.hashes) {
      const hashList = document.createElement('dl');
      hashList.className = 'garage-hash-list';
      const rows: ReadonlyArray<[string, string]> = [
        ['rawMachineHash (SHA-256)', result.hashes.rawMachineHash],
        ['machineHash (JCS SHA-256)', result.hashes.machineHash],
        ['physicsHash (name除外 SHA-256)', result.hashes.physicsHash],
      ];
      for (const [k, v] of rows) {
        const row = document.createElement('div');
        row.className = 'garage-hash-row';
        const dt = document.createElement('dt');
        dt.textContent = k;
        const dd = document.createElement('dd');
        dd.textContent = v;
        row.append(dt, dd);
        hashList.appendChild(row);
      }
      summaryBody.appendChild(hashList);
    }
  }

  function findPartTransformAndBody(partId: string): {
    transform: PartTransformIR;
    body: RigidBodyIR;
  } | null {
    if (!currentIr) return null;
    for (const body of currentIr.bodies) {
      for (const p of body.parts) {
        if (p.partId === partId) {
          return { transform: p, body };
        }
      }
    }
    return null;
  }

  function renderPartInspector(): void {
    inspectorBox.replaceChildren();
    const parts = currentNormalized?.parts ?? currentFallback?.parts ?? [];
    const part = selectedPartId ? parts.find((p) => p.id === selectedPartId) : undefined;

    if (!part) {
      const empty = document.createElement('div');
      empty.className = 'mono-muted';
      empty.textContent = 'ツリーまたは3Dビューで部品を選択すると、寸法・質量・姿勢・ギア比・剛体情報を表示します。';
      inspectorBox.appendChild(empty);
      return;
    }

    const head = document.createElement('div');
    head.className = 'panel-header';
    const title = document.createElement('strong');
    title.className = 'mono-num';
    title.textContent = `${part.id} (${part.kind})`;
    const badge = document.createElement('span');
    badge.className = 'badge badge-neutral';
    badge.textContent = describePartMaterialOrSku(part);
    head.append(title, badge);
    inspectorBox.appendChild(head);

    const props = safeComputePartProps(part);
    const irMatch = findPartTransformAndBody(part.id);

    const kv = document.createElement('dl');
    kv.className = 'kv-grid';
    kv.append(
      createKvItem('部品ID', part.id),
      createKvItem('種別 / 材質・SKU', `${part.kind} / ${describePartMaterialOrSku(part)}`),
      createKvItem('寸法', describePartDimensions(part, props)),
      createKvItem(
        '質量 / コスト',
        props ? `${fmtNum(props.massKg, 4)} kg / ${props.costCr} cr` : '—',
      ),
      createKvItem(
        '世界姿勢 (Machine Frame)',
        `p=${fmtVec3(part.pose.p, 4)} m, q=${fmtQuat(part.pose.q, 4)}`,
      ),
      createKvItem(
        'ローカル姿勢 (Body COM基準)',
        irMatch
          ? `p=${fmtVec3(irMatch.transform.localPosition, 4)} m, q=${fmtQuat(irMatch.transform.localRotation, 4)}`
          : '— (検証合格後に算出)',
      ),
    );

    if (part.kind === 'motor') {
      const motorSpec = MOTORS[part.sku];
      kv.append(
        createKvItem('ギア比', `${part.ratio}:1`),
        createKvItem(
          'モーター定格',
          motorSpec ? `${motorSpec.ratedPowerW} W / max ${motorSpec.maxTorqueNm} N·m` : part.sku,
        ),
      );
    }

    if (part.kind === 'battery') {
      const batSpec = BATTERIES[part.sku];
      kv.append(
        createKvItem(
          '電池仕様',
          batSpec
            ? `${batSpec.energyWh} Wh (${batSpec.energyJ} J) / 最大放電 ${batSpec.maxPowerW} W`
            : part.sku,
        ),
      );
    }

    if (irMatch) {
      kv.append(
        createKvItem(
          '所属統合剛体',
          `${irMatch.body.bodyId}${irMatch.body.isRoot ? ' (ROOT)' : ''} — ${fmtNum(irMatch.body.massKg, 3)} kg`,
        ),
        createKvItem(
          '剛体主慣性 [I0, I1, I2]',
          `${fmtVec3(irMatch.body.principalInertia, 5)} kg·m²`,
        ),
      );
    }

    inspectorBox.appendChild(kv);

    if (part.kind === 'tube') {
      const tubeNote = document.createElement('div');
      tubeNote.className = 'garage-notice';
      tubeNote.textContent =
        '※ tube 部品の質量は円環実体積で計算されますが、V1物理衝突形状は外径円柱で近似されます（3.2節）。';
      inspectorBox.appendChild(tubeNote);
    }
  }

  function renderTreeTabsAndList(): void {
    const parts = currentNormalized?.parts ?? currentFallback?.parts ?? [];
    const joints = currentNormalized?.joints ?? currentFallback?.joints ?? [];
    const actuators = currentNormalized?.actuators ?? currentFallback?.actuators ?? [];
    const sensors = currentNormalized?.sensors ?? currentFallback?.sensors ?? [];

    tabRow.replaceChildren();
    const tabs: ReadonlyArray<{ id: TreeTab; label: string }> = [
      { id: 'parts', label: `部品 (${parts.length})` },
      { id: 'joints', label: `関節 (${joints.length})` },
      { id: 'actuators', label: `駆動 (${actuators.length})` },
      { id: 'sensors', label: `センサー (${sensors.length})` },
    ];
    for (const tab of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      btn.className = 'garage-tab-btn';
      btn.setAttribute('aria-selected', String(activeTreeTab === tab.id));
      btn.textContent = tab.label;
      btn.addEventListener('click', () => {
        activeTreeTab = tab.id;
        renderTreeTabsAndList();
      });
      tabRow.appendChild(btn);
    }

    treeList.replaceChildren();

    if (activeTreeTab === 'parts') {
      if (parts.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'mono-muted';
        empty.textContent = '部品データがありません。';
        treeList.appendChild(empty);
      } else {
        for (const part of parts) {
          const props = safeComputePartProps(part);
          const item = document.createElement('button');
          item.type = 'button';
          item.className =
            selectedPartId === part.id
              ? 'garage-tree-item garage-tree-item-selected'
              : 'garage-tree-item';

          const left = document.createElement('span');
          left.className = 'mono-num';
          left.textContent = `${part.id} [${part.kind}]`;

          const right = document.createElement('span');
          right.className = 'mono-muted';
          right.textContent = props
            ? `${describePartMaterialOrSku(part)} · ${fmtNum(props.massKg, 2)} kg`
            : describePartMaterialOrSku(part);

          item.append(left, right);
          item.addEventListener('click', () => {
            selectPart(part.id, true);
          });
          treeList.appendChild(item);
        }
      }
    } else if (activeTreeTab === 'joints') {
      if (joints.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'mono-muted';
        empty.textContent = '関節データがありません。';
        treeList.appendChild(empty);
      } else {
        for (const joint of joints) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'garage-tree-item';
          const left = document.createElement('span');
          left.className = 'mono-num';
          left.textContent = `${joint.id} [${joint.kind}]`;
          const right = document.createElement('span');
          right.className = 'mono-muted';
          right.textContent = `${joint.a} ↔ ${joint.b}`;
          item.append(left, right);
          item.addEventListener('click', () => {
            selectPart(joint.a, true);
            highlightJsonSection(jsonTextarea, '/joints', joint.id);
          });
          treeList.appendChild(item);
        }
      }
    } else if (activeTreeTab === 'actuators') {
      if (actuators.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'mono-muted';
        empty.textContent = '駆動ユニットがありません。';
        treeList.appendChild(empty);
      } else {
        for (const act of actuators) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'garage-tree-item';
          const left = document.createElement('span');
          left.className = 'mono-num';
          left.textContent = act.id;
          const right = document.createElement('span');
          right.className = 'mono-muted';
          right.textContent = `motor:${act.motor} → joint:${act.joint}`;
          item.append(left, right);
          item.addEventListener('click', () => {
            selectPart(act.motor, true);
            highlightJsonSection(jsonTextarea, '/actuators', act.id);
          });
          treeList.appendChild(item);
        }
      }
    } else {
      if (sensors.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'mono-muted';
        empty.textContent = 'センサーがありません。';
        treeList.appendChild(empty);
      } else {
        for (const sen of sensors) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'garage-tree-item';
          const left = document.createElement('span');
          left.className = 'mono-num';
          left.textContent = `${sen.id} (${sen.kind})`;
          const right = document.createElement('span');
          right.className = 'mono-muted';
          right.textContent = `target: ${sen.target}`;
          item.append(left, right);
          item.addEventListener('click', () => {
            const targetPart = parts.find((p) => p.id === sen.target);
            if (targetPart) {
              selectPart(targetPart.id, true);
            }
            highlightJsonSection(jsonTextarea, '/sensors', sen.id);
          });
          treeList.appendChild(item);
        }
      }
    }
  }

  function selectPart(partId: string | null, syncViewport: boolean): void {
    selectedPartId = partId;
    if (partId !== null && activeTreeTab !== 'parts') {
      activeTreeTab = 'parts';
    }
    renderTreeTabsAndList();
    renderPartInspector();
    if (syncViewport && viewportHandle) {
      viewportHandle.setSelectedPart(partId);
    }
  }

  // ==========================================================================
  // Validation Orchestration (Web Worker Authoritative + Stale Guard)
  // ==========================================================================

  async function runValidation(rawJson: string, announcePrefix?: string): Promise<void> {
    const seq = ++validationSeq;
    ctx.setCurrentMachineJson(rawJson);
    updateByteCounter();

    statusBadge.className = 'badge badge-running';
    statusBadge.textContent = '検証中...';
    startArenaBtn.disabled = true;

    try {
      const result = await ctx.validateMachine(rawJson);
      if (disposed || seq !== validationSeq) return;

      lastValidation = result;

      if (result.valid) {
        statusBadge.className = 'badge badge-pass';
        statusBadge.textContent = 'VALID';
        startArenaBtn.disabled = false;

        // Build full MachineIR locally via deterministic @forge-arena/assembly for 3D & part inspection
        if (result.summary?.schemaVersion === '1.1') {
          const candidate = validateAndAssembleMachineV14(rawJson);
          currentIr = candidate.ok ? candidate.ir : null;
          currentNormalized = null;
          currentFallback = extractFallbackEntities(rawJson);
        } else {
        const assembled = validateAndAssembleMachine(rawJson);
        if (assembled.ok) {
          currentIr = assembled.ir;
          currentNormalized = assembled.normalizedMachine;
          currentFallback = null;
        } else {
          currentIr = null;
          currentNormalized = null;
          currentFallback = extractFallbackEntities(rawJson);
        }

        }
        // C-12: Prune selectedPartId against the new machine's parts BEFORE updating viewport selection
        const nextValidParts = currentNormalized?.parts ?? currentFallback?.parts ?? [];
        if (selectedPartId && !nextValidParts.some((p) => p.id === selectedPartId)) {
          selectedPartId = null;
        }

        const displayName = result.summary?.name ?? currentIr?.name ?? '無題の機体';
        machineNameLabel.textContent = displayName;
        if (viewportHandle) {
          viewportHandle.setMachine(currentIr);
          viewportHandle.setSelectedPart(selectedPartId);
        }

        const announceText = announcePrefix
          ? `${announcePrefix} 検証合格 (VALID)。総質量 ${fmtNum(result.summary?.totalMassKg ?? 0, 2)} kg、コスト ${result.summary?.totalCostCr ?? 0} cr。`
          : `検証合格 (VALID)。総質量 ${fmtNum(result.summary?.totalMassKg ?? 0, 2)} kg、コスト ${result.summary?.totalCostCr ?? 0} cr。`;
        ctx.onAnnounce(announceText, 'polite');
      } else {
        statusBadge.className = 'badge badge-fail';
        statusBadge.textContent = result.status === 'NUMERICAL_FAILURE' ? 'NUMERICAL_FAILURE' : 'INVALID_INPUT';
        startArenaBtn.disabled = true;

        currentIr = null;
        currentNormalized = null;
        currentFallback = extractFallbackEntities(rawJson);

        machineNameLabel.textContent = currentFallback?.name ?? '検証不合格の機体';
        if (viewportHandle) {
          viewportHandle.setMachine(null);
        }

        const firstCode = result.diagnostics[0]?.code ?? result.status;
        const announceText = announcePrefix
          ? `${announcePrefix} 検証不合格 (${result.diagnostics.length}件のエラー、先頭: ${firstCode})。`
          : `検証不合格 (${result.diagnostics.length}件のエラー、先頭: ${firstCode})。`;
        ctx.onAnnounce(announceText, 'assertive');
      }

      // Ensure selectedPartId still exists in current machine
      const currentParts = currentNormalized?.parts ?? currentFallback?.parts ?? [];
      if (selectedPartId && !currentParts.some((p) => p.id === selectedPartId)) {
        selectedPartId = null;
      }

      renderDiagnostics(result);
      renderSummary(result, currentIr);
      renderTreeTabsAndList();
      renderPartInspector();
    } catch (err) {
      if (disposed || seq !== validationSeq) return;
      const msg = err instanceof Error ? err.message : String(err);
      statusBadge.className = 'badge badge-fail';
      statusBadge.textContent = 'ERROR';
      startArenaBtn.disabled = true;
      diagBody.replaceChildren();
      const errBanner = document.createElement('div');
      errBanner.className = 'error-banner';
      errBanner.textContent = `検証通信エラー: ${msg}`;
      diagBody.appendChild(errBanner);
      ctx.onAnnounce(`検証エラー: ${msg}`, 'assertive');
    }
  }

  function loadJsonAndValidate(rawJson: string, announcePrefix: string): void {
    jsonTextarea.value = rawJson;
    selectedPartId = null;
    void runValidation(rawJson, announcePrefix);
  }

  async function importJsonFile(file: File): Promise<void> {
    try {
      const text = await file.text();
      if (disposed) return;
      sampleSelect.value = '';
      loadJsonAndValidate(text, `ファイル (${file.size.toLocaleString()} bytes) を読み込みました。`);
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      ctx.onAnnounce(`ファイル読み込みエラー: ${msg}`, 'assertive');
    }
  }

  // ==========================================================================
  // Event Bindings
  // ==========================================================================

  sampleSelect.addEventListener('change', () => {
    const entry = getSampleMachineById(sampleSelect.value);
    if (!entry) return;
    loadJsonAndValidate(entry.json, `サンプル「${entry.label}」を読み込みました。`);
  });

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) {
      void importJsonFile(file);
    }
    fileInput.value = '';
  });

  const handleDragOver = (ev: DragEvent): void => {
    ev.preventDefault();
    dropzone.classList.add('garage-dropzone-active');
  };
  const handleDragLeave = (): void => {
    dropzone.classList.remove('garage-dropzone-active');
  };
  const handleDrop = (ev: DragEvent): void => {
    ev.preventDefault();
    dropzone.classList.remove('garage-dropzone-active');
    const file = ev.dataTransfer?.files?.[0];
    if (file) {
      void importJsonFile(file);
    }
  };
  dropzone.addEventListener('dragover', handleDragOver);
  dropzone.addEventListener('dragleave', handleDragLeave);
  dropzone.addEventListener('drop', handleDrop);

  exportBtn.addEventListener('click', () => {
    const raw = jsonTextarea.value;
    const filename = sanitizeExportFilename(lastValidation?.hashes ?? null, raw);
    const blob = new Blob([raw], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    ctx.onAnnounce(`${filename} をエクスポートしました。`, 'polite');
  });

  startArenaBtn.addEventListener('click', () => {
    if (lastValidation?.valid) {
      ctx.onStartArenaRun();
    }
  });

  jsonTextarea.addEventListener('input', () => {
    ctx.setCurrentMachineJson(jsonTextarea.value);
    updateByteCounter();
  });

  validateBtn.addEventListener('click', () => {
    void runValidation(jsonTextarea.value);
  });

  // 3D Inspection Controls
  explodedSlider.addEventListener('input', () => {
    const pct = Number(explodedSlider.value);
    explodedFactor = Math.min(1, Math.max(0, pct / 100));
    explodedValue.textContent = `${Math.round(explodedFactor * 100)}%`;
    viewportHandle?.setExplodedFactor(explodedFactor);
    renderViewportNotices();
  });

  collisionBtn.addEventListener('click', () => {
    collisionDebugEnabled = !collisionDebugEnabled;
    collisionBtn.setAttribute('aria-pressed', String(collisionDebugEnabled));
    viewportHandle?.setCollisionDebug(collisionDebugEnabled);
    renderViewportNotices();
  });

  comBtn.addEventListener('click', () => {
    comMarkerEnabled = !comMarkerEnabled;
    comBtn.setAttribute('aria-pressed', String(comMarkerEnabled));
    viewportHandle?.setComMarker(comMarkerEnabled);
  });

  axesBtn.addEventListener('click', () => {
    axesVisibleEnabled = !axesVisibleEnabled;
    axesBtn.setAttribute('aria-pressed', String(axesVisibleEnabled));
    viewportHandle?.setAxesVisible(axesVisibleEnabled);
  });

  resetViewBtn.addEventListener('click', () => {
    viewportHandle?.resetCamera();
  });

  cameraSelect.addEventListener('change', () => {
    cameraMode = cameraSelect.value as GarageCameraMode;
    viewportHandle?.setCameraMode(cameraMode);
  });

  qualitySelect.addEventListener('change', () => {
    qualityPreset = qualitySelect.value as GarageQualityPreset;
    viewportHandle?.setQualityPreset(qualityPreset);
  });

  // ==========================================================================
  // Mount Lazy 3D Viewport & Trigger Initial Validation
  // ==========================================================================

  void ctx
    .mountViewport(viewportHost, {
      initialQuality: qualityPreset,
      initialCameraMode: cameraMode,
      onPartSelect: (partId) => {
        if (disposed) return;
        selectPart(partId, false);
      },
    })
    .then((handle) => {
      if (disposed) {
        handle.dispose();
        return;
      }
      viewportHandle = handle;
      viewportStatusOverlay.remove();
      handle.setExplodedFactor(explodedFactor);
      handle.setCollisionDebug(collisionDebugEnabled);
      handle.setComMarker(comMarkerEnabled);
      handle.setAxesVisible(axesVisibleEnabled);
      handle.setCameraMode(cameraMode);
      handle.setQualityPreset(qualityPreset);
      if (currentIr) {
        handle.setMachine(currentIr);
        if (selectedPartId) {
          handle.setSelectedPart(selectedPartId);
        }
      }
    })
    .catch((err) => {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      viewportStatusOverlay.textContent = `3Dビューポートを利用できません (物理検証は継続可能): ${msg}`;
    });

  // Match initial sample dropdown if current JSON matches one of the bundled samples
  const matchedSample = ALL_SAMPLE_MACHINES.find((s) => s.json === initialJson);
  if (matchedSample) {
    sampleSelect.value = matchedSample.id;
  }

  updateByteCounter();
  renderViewportNotices();
  void runValidation(initialJson);

  // ==========================================================================
  // Cleanup / Dispose
  // ==========================================================================
  return () => {
    disposed = true;
    validationSeq += 1;
    dropzone.removeEventListener('dragover', handleDragOver);
    dropzone.removeEventListener('dragleave', handleDragLeave);
    dropzone.removeEventListener('drop', handleDrop);
    if (viewportHandle) {
      viewportHandle.dispose();
      viewportHandle = null;
    }
    container.replaceChildren();
  };
}
