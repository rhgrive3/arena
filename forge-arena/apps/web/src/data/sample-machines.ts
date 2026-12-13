/**
 * FORGE ARENA — Offline Sample Machine Library (P1 Official Fixtures + Curated Invalid Examples)
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 3.2, 8.1, 11, and 12.
 *
 * Uses static `.json` imports (allowed by `architecture-deps.test.ts`) so GARAGE,
 * ARENA, LAB, and SPEC work completely offline with zero network dependency.
 */

import type { MachineJson } from '@forge-arena/protocol';

import boundaryValidFixture from '../../../../fixtures/machines/boundary-valid.json';
import gait12JointVmFixture from '../../../../fixtures/machines/gait-12joint-vm.json';
import maxScale128Fixture from '../../../../fixtures/machines/max-scale-128.json';
import referenceRoverFixture from '../../../../fixtures/machines/reference-rover.json';
import transformerS1Fixture from '../../../../fixtures/machines/transformer-s1.json';
import walker4LegFixture from '../../../../fixtures/machines/walker-4leg.json';

export type SampleMachineCategory = 'official' | 'invalid';

export interface SampleMachineEntry {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly category: SampleMachineCategory;
  readonly expectedValid: boolean;
  readonly expectedErrorCode?: string;
  readonly filename: string;
  readonly json: string;
  readonly parsed: MachineJson | null;
}

function serializeFixture(fixture: unknown): string {
  return JSON.stringify(fixture, null, 2);
}

function cloneMachine(fixture: unknown): MachineJson {
  return JSON.parse(JSON.stringify(fixture)) as MachineJson;
}

/**
 * Curated Invalid Example 1: Duplicate JSON key (`JSON_DUPLICATE_KEY`).
 * Constructed as raw JSON text because standard JS objects cannot hold duplicate keys.
 */
function buildDuplicateKeyJson(): string {
  const base = serializeFixture(referenceRoverFixture);
  const target = '"name": "Reference Rover",';
  const replacement =
    '"name": "Invalid Example: Duplicate Key",\n  "name": "Duplicate Key Override",';
  if (base.includes(target)) {
    return base.replace(target, replacement);
  }
  return `{\n  "schemaVersion": "1.0",\n  "schemaVersion": "1.0",\n  "catalogVersion": "ground-1.1"\n}`;
}

/**
 * Curated Invalid Example 2: Over budget (`COST_LIMIT`, > 1000 cr).
 * Attaches an expensive HDPE block cleanly under the chassis so total cost exceeds 1000 cr
 * while remaining geometrically connected and under the 50 kg mass limit.
 */
function buildOverBudgetMachine(): MachineJson {
  const machine = cloneMachine(referenceRoverFixture);
  machine.name = 'Invalid Example: Over Budget (>1000 cr)';
  machine.parts.push({
    id: 'hdpeCostBlock',
    kind: 'box',
    pose: {
      p: [0, -0.0825, 0],
      q: [0, 0, 0, 1],
    },
    material: 'HDPE',
    size: [0.28, 0.15, 0.6],
  });
  machine.joints.push({
    id: 'jCostBlock',
    kind: 'fixed',
    a: 'chassis',
    b: 'hdpeCostBlock',
    anchorA: [0, -0.0075, 0],
    anchorB: [0, 0.075, 0],
  });
  return machine;
}

/**
 * Curated Invalid Example 3: Joint anchor mismatch (`ANCHOR_MISMATCH`, > 1 mm).
 * Shifts the first joint's `anchorA` by 25 mm along +Y so world anchors separate beyond 1 mm.
 */
function buildAnchorMismatchMachine(): MachineJson {
  const machine = cloneMachine(referenceRoverFixture);
  machine.name = 'Invalid Example: Anchor Mismatch (>1 mm)';
  const firstJoint = machine.joints[0];
  if (firstJoint) {
    firstJoint.anchorA = [
      firstJoint.anchorA[0],
      firstJoint.anchorA[1] + 0.025,
      firstJoint.anchorA[2],
    ];
  }
  return machine;
}

const referenceRover = referenceRoverFixture as unknown as MachineJson;
const walker4Leg = walker4LegFixture as unknown as MachineJson;
const transformerS1 = transformerS1Fixture as unknown as MachineJson;
const gait12JointVm = gait12JointVmFixture as unknown as MachineJson;
const maxScale128 = maxScale128Fixture as unknown as MachineJson;
const boundaryValid = boundaryValidFixture as unknown as MachineJson;

const overBudgetMachine = buildOverBudgetMachine();
const anchorMismatchMachine = buildAnchorMismatchMachine();

export const OFFICIAL_SAMPLE_MACHINES: readonly SampleMachineEntry[] = Object.freeze([
  {
    id: 'reference-rover',
    label: 'Reference Rover (4WD 基準機体)',
    description: '薄板シャシー + 4輪独立駆動 (M400×4, W210×4, B50, C1)。競技基準となる参照機体。',
    category: 'official',
    expectedValid: true,
    filename: 'reference-rover.json',
    json: serializeFixture(referenceRover),
    parsed: referenceRover,
  },
  {
    id: 'walker-4leg',
    label: 'Quadruped Walker 4-Leg (4脚歩行)',
    description: '4脚ヒンジ駆動 + 接地センサー構成の歩行型サンプル。',
    category: 'official',
    expectedValid: true,
    filename: 'walker-4leg.json',
    json: serializeFixture(walker4Leg),
    parsed: walker4Leg,
  },
  {
    id: 'transformer-s1',
    label: 'Transformer S1 Suspension (直動サスペンション)',
    description: '標準S1直動ユニット (slider + spring/damper) を搭載した可変機構サンプル。',
    category: 'official',
    expectedValid: true,
    filename: 'transformer-s1.json',
    json: serializeFixture(transformerS1),
    parsed: transformerS1,
  },
  {
    id: 'gait-12joint-vm',
    label: 'Gait 12-Joint Full-Opcode VM (12関節・全命令VM)',
    description: '多関節歩行と全21種のController VM命令を網羅する高機能サンプル。',
    category: 'official',
    expectedValid: true,
    filename: 'gait-12joint-vm.json',
    json: serializeFixture(gait12JointVm),
    parsed: gait12JointVm,
  },
  {
    id: 'max-scale-128',
    label: 'Max Scale 128-Part (上限規模ベンチマーク)',
    description: '128部品・48剛体・1024命令VMのV1上限スケール検証機体。',
    category: 'official',
    expectedValid: true,
    filename: 'max-scale-128.json',
    json: serializeFixture(maxScale128),
    parsed: maxScale128,
  },
  {
    id: 'boundary-valid',
    label: 'Boundary Valid Reference (境界条件テスト)',
    description: '最小寸法・接触境界・無動力構成の合法性境界リファレンス。',
    category: 'official',
    expectedValid: true,
    filename: 'boundary-valid.json',
    json: serializeFixture(boundaryValid),
    parsed: boundaryValid,
  },
]);

export const INVALID_SAMPLE_MACHINES: readonly SampleMachineEntry[] = Object.freeze([
  {
    id: 'invalid-duplicate-key',
    label: '無効例: 重複キー (JSON_DUPLICATE_KEY)',
    description: 'トップレベルに重複する "name" キーを含む不正JSON。構文段階で拒否される。',
    category: 'invalid',
    expectedValid: false,
    expectedErrorCode: 'JSON_DUPLICATE_KEY',
    filename: 'invalid-duplicate-key.json',
    json: buildDuplicateKeyJson(),
    parsed: null,
  },
  {
    id: 'invalid-over-budget',
    label: '無効例: 予算超過 (COST_LIMIT)',
    description: '高価なHDPEブロックを追加し、V1コスト上限 1000 cr を超過する例。',
    category: 'invalid',
    expectedValid: false,
    expectedErrorCode: 'COST_LIMIT',
    filename: 'invalid-over-budget.json',
    json: serializeFixture(overBudgetMachine),
    parsed: overBudgetMachine,
  },
  {
    id: 'invalid-anchor-mismatch',
    label: '無効例: アンカー不一致 (ANCHOR_MISMATCH)',
    description: 'joints[0].anchorA を 25 mm ずらし、初期アンカー許容差 1 mm を超える例。',
    category: 'invalid',
    expectedValid: false,
    expectedErrorCode: 'ANCHOR_MISMATCH',
    filename: 'invalid-anchor-mismatch.json',
    json: serializeFixture(anchorMismatchMachine),
    parsed: anchorMismatchMachine,
  },
]);

export const ALL_SAMPLE_MACHINES: readonly SampleMachineEntry[] = Object.freeze([
  ...OFFICIAL_SAMPLE_MACHINES,
  ...INVALID_SAMPLE_MACHINES,
]);

export const DEFAULT_SAMPLE_MACHINE: SampleMachineEntry = OFFICIAL_SAMPLE_MACHINES[0]!;

export function getSampleMachineById(id: string): SampleMachineEntry | undefined {
  return ALL_SAMPLE_MACHINES.find((entry) => entry.id === id);
}
