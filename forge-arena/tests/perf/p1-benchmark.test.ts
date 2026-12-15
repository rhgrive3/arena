import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CATALOG_HASH,
  DEFAULT_RULESET_ID,
  MAX_DIAGNOSTICS,
  MAX_MACHINE_JSON_BYTES,
  P1EpochRunGuard,
  PROTOCOL_VERSION,
  evaluateEpochRunGuard,
  handleValidateRequest,
  validateAndProbeVm,
  type PercentileStats,
  type ValidateMessage,
} from '@forge-arena/web-worker';

interface NodeOsLike {
  cpus(): { model: string }[];
}

interface NodeProcessLike {
  version: string;
  platform: string;
  arch: string;
  env?: Record<string, string | undefined>;
  memoryUsage(): { heapUsed: number; rss: number };
}

const UTF8_ENCODER = new TextEncoder();
function utf8ByteLength(s: string): number {
  return UTF8_ENCODER.encode(s).byteLength;
}

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const REF_ROVER_PATH = path.join(REPO_ROOT, 'fixtures/machines/reference-rover.json');
const MAX_SCALE_FIXTURE_PATH = path.join(REPO_ROOT, 'fixtures/machines/max-scale-128.json');

function computeStats(samples: readonly number[]): PercentileStats {
  if (samples.length === 0) {
    return { samples: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return Math.round(sorted[idx]! * 1e6) / 1e6;
  };
  let sum = 0;
  for (const v of sorted) sum += v;
  return {
    samples: sorted.length,
    minMs: Math.round(sorted[0]! * 1e6) / 1e6,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    p99Ms: pick(0.99),
    maxMs: Math.round(sorted[sorted.length - 1]! * 1e6) / 1e6,
    meanMs: Math.round((sum / sorted.length) * 1e6) / 1e6,
  };
}

/**
 * Generates a valid 1024-instruction Spec 7 controller program exercising
 * const, sensor, time, copy, add, sub, mul, div, min, max, lt, gt, abs, neg,
 * sin, cos, sqrt, mod, select, and output.
 */
function build1024InstructionProgram(actuatorIds: readonly string[], sensorId: string): {
  registers: number;
  program: Array<Record<string, unknown>>;
} {
  const program: Array<Record<string, unknown>> = [];
  program.push({ op: 'time', d: 0 });
  program.push({ op: 'sensor', d: 1, id: sensorId });
  program.push({ op: 'const', d: 2, value: 0.05 });
  program.push({ op: 'const', d: 3, value: 3.141593 });
  program.push({ op: 'const', d: 4, value: 1.5 });
  program.push({ op: 'const', d: 5, value: 0.25 });
  program.push({ op: 'const', d: 6, value: 0.75 });
  program.push({ op: 'mul', d: 7, a: 0, b: 2 });

  const ops = [
    (i: number) => ({ op: 'sin', d: 8 + (i % 48), a: 7 }),
    (i: number) => ({ op: 'cos', d: 8 + (i % 48), a: 7 }),
    (i: number) => ({ op: 'add', d: 8 + (i % 48), a: 8 + ((i + 1) % 48), b: 5 }),
    (i: number) => ({ op: 'sub', d: 8 + (i % 48), a: 8 + ((i + 2) % 48), b: 2 }),
    (i: number) => ({ op: 'mul', d: 8 + (i % 48), a: 8 + ((i + 3) % 48), b: 6 }),
    (i: number) => ({ op: 'div', d: 8 + (i % 48), a: 8 + ((i + 4) % 48), b: 4 }),
    (i: number) => ({ op: 'abs', d: 8 + (i % 48), a: 8 + ((i + 5) % 48) }),
    (i: number) => ({ op: 'sqrt', d: 8 + (i % 48), a: 8 + ((i + 5) % 48) }),
    (i: number) => ({ op: 'mod', d: 8 + (i % 48), a: 7, b: 3 }),
    (i: number) => ({ op: 'min', d: 8 + (i % 48), a: 8 + ((i + 6) % 48), b: 6 }),
    (i: number) => ({ op: 'max', d: 8 + (i % 48), a: 8 + ((i + 7) % 48), b: 5 }),
    (i: number) => ({ op: 'lt', d: 56, a: 8 + (i % 48), b: 6 }),
    (i: number) => ({ op: 'select', d: 8 + (i % 48), c: 56, a: 6, b: 5 }),
    (i: number) => ({ op: 'neg', d: 57, a: 8 + (i % 48) }),
    (i: number) => ({ op: 'copy', d: 58, a: 57 }),
    (i: number) => ({ op: 'gt', d: 59, a: 58, b: 1 }),
  ];

  const targetBeforeOutputs = 1024 - actuatorIds.length;
  let step = 0;
  while (program.length < targetBeforeOutputs) {
    program.push(ops[step % ops.length]!(step));
    step += 1;
  }

  for (const actId of actuatorIds) {
    program.push({ op: 'output', id: actId, a: 6 });
  }

  return { registers: 64, program };
}

/**
 * Generates a collision-free valid max-scale machine at exact Spec 8.1 upper bounds:
 * - 128 parts (1 chassis + 1 computer + 1 battery + 78 fused AL6061 boxes + 31 hinged STEEL boxes + 16 slider-mounted STEEL boxes)
 * - 48 rigid bodies (1 fused chassis body + 31 hinged bodies + 16 slider bodies)
 * - 160 colliders (128 part colliders + 16 * 2 S1 slider colliders)
 * - 47 movable joints (31 hinges + 16 S1 sliders), 80 fixed joints
 * - Satisfies mass <= 50kg, mass ratio <= 100:1, and total cost <= 1000 cr under real @forge-arena/assembly.
 */
function buildMaxScale160ColliderJson(): string {
  const parts: Array<Record<string, unknown>> = [];
  const joints: Array<Record<string, unknown>> = [];

  parts.push({
    id: 'chassis',
    kind: 'box',
    pose: { p: [0, 0, 0], q: [0, 0, 0, 1] },
    material: 'AL6061',
    size: [0.64, 0.015, 0.64],
  });

  parts.push({
    id: 'battery',
    kind: 'battery',
    pose: { p: [0, 0.0375, 0], q: [0, 0, 0, 1] },
    sku: 'B30',
  });
  joints.push({
    id: 'j_bat',
    kind: 'fixed',
    a: 'chassis',
    b: 'battery',
    anchorA: [0, 0.0075, 0],
    anchorB: [0, -0.03, 0],
  });

  parts.push({
    id: 'computer',
    kind: 'computer',
    pose: { p: [0, 0.0825, 0], q: [0, 0, 0, 1] },
    sku: 'C1',
  });
  joints.push({
    id: 'j_cpu',
    kind: 'fixed',
    a: 'battery',
    b: 'computer',
    anchorA: [0, 0.03, 0],
    anchorB: [0, -0.015, 0],
  });

  for (let i = 0; i < 78; i += 1) {
    const col = i % 10;
    const row = Math.floor(i / 10);
    const x = -0.225 + col * 0.05;
    const z = -0.175 + row * 0.05;
    const id = `fused_${i}`;
    parts.push({
      id,
      kind: 'box',
      pose: { p: [x, -0.015, z], q: [0, 0, 0, 1] },
      material: 'AL6061',
      size: [0.015, 0.015, 0.015],
    });
    joints.push({
      id: `j_fix_${i}`,
      kind: 'fixed',
      a: 'chassis',
      b: id,
      anchorA: [x, -0.0075, z],
      anchorB: [0, 0.0075, 0],
    });
  }

  for (let i = 0; i < 31; i += 1) {
    const side = i % 2 === 0 ? 1 : -1;
    const idx = Math.floor(i / 2);
    const x = side * 0.335;
    const z = -0.3 + idx * 0.04;
    const id = `hinge_part_${i}`;
    parts.push({
      id,
      kind: 'box',
      pose: { p: [x, 0, z], q: [0, 0, 0, 1] },
      material: 'STEEL',
      size: [0.03, 0.04, 0.025],
    });
    joints.push({
      id: `j_hinge_${i}`,
      kind: 'hinge',
      a: 'chassis',
      b: id,
      anchorA: [side * 0.32, 0, z],
      anchorB: [-side * 0.015, 0, 0],
      axisA: [1, 0, 0],
      axisB: [1, 0, 0],
      limit: [-0.5, 0.5],
    });
  }

  for (let i = 0; i < 16; i += 1) {
    const row = i < 8 ? -1 : 1;
    const col = i % 8;
    const x = -0.28 + col * 0.08;
    const z = row * 0.25;
    const anchorAY = 0.0075;
    const podCenterY = anchorAY + 0.3 + 0.015;
    const id = `slider_part_${i}`;
    parts.push({
      id,
      kind: 'box',
      pose: { p: [x, podCenterY, z], q: [0, 0, 0, 1] },
      material: 'STEEL',
      size: [0.03, 0.03, 0.03],
    });
    joints.push({
      id: `j_slider_${i}`,
      kind: 'slider',
      a: 'chassis',
      b: id,
      anchorA: [x, anchorAY, z],
      anchorB: [0, -0.015, 0],
      axisA: [0, 1, 0],
      axisB: [0, 1, 0],
      limit: [-0.05, 0.05],
      spring: null,
    });
  }

  return JSON.stringify({
    schemaVersion: '1.0',
    catalogVersion: 'ground-1.1',
    name: 'Max Scale 128p 48b 160c Benchmark',
    root: 'chassis',
    parts,
    joints,
    actuators: [],
    sensors: [{ id: 'up', kind: 'bodyUpDot', target: 'chassis' }],
    controller: {
      registers: 4,
      program: [
        { op: 'sensor', d: 0, id: 'up' },
        { op: 'const', d: 1, value: 0 },
        { op: 'add', d: 2, a: 0, b: 1 },
      ],
    },
  });
}

/**
 * Builds a valid machine JSON padded near the 512 KiB limit (~500 KiB) using
 * RFC 8259 whitespace so the bounded parser must scan ~500 KiB of UTF-8 bytes.
 */
function buildNear512KiBValidJson(baseMachineJson: string, targetBytes = 500 * 1024): string {
  const obj = JSON.parse(baseMachineJson) as Record<string, unknown>;
  obj.controller = build1024InstructionProgram(
    ['driveR', 'driveRearR', 'driveL', 'driveRearL'],
    'heading',
  );
  const compact = JSON.stringify(obj, null, 2);
  const currentBytes = utf8ByteLength(compact);
  if (currentBytes >= targetBytes) {
    return compact;
  }
  const padNeeded = Math.min(MAX_MACHINE_JSON_BYTES - 1024, targetBytes) - currentBytes;
  const lastBrace = compact.lastIndexOf('}');
  return `${compact.slice(0, lastBrace)}${' '.repeat(padNeeded)}\n}`;
}

describe('P1 Performance Benchmark & Spec 10.3 Budget Verification', () => {
  it('measures Reference Rover, max-scale-128 fixture, 128p/48b/160c, near-512KiB JSON, and 1024-instruction VM (1000 ticks)', async () => {
    const osSpec = 'node:os';
    const os = (await import(/* @vite-ignore */ osSpec)) as NodeOsLike;
    const proc = (globalThis as unknown as { process: NodeProcessLike }).process;

    const refRoverJson = fs.readFileSync(REF_ROVER_PATH, 'utf8');
    const maxScaleFixtureJson = fs.readFileSync(MAX_SCALE_FIXTURE_PATH, 'utf8');
    const maxScale160Json = buildMaxScale160ColliderJson();
    const near512KiBJson = buildNear512KiBValidJson(refRoverJson, 500 * 1024);
    const near512KiBBytes = utf8ByteLength(near512KiBJson);

    expect(near512KiBBytes).toBeGreaterThan(480 * 1024);
    expect(near512KiBBytes).toBeLessThanOrEqual(MAX_MACHINE_JSON_BYTES);

    // 1. Verify protocol guards: catalog hash mismatch, unsupported rulesets, JSON_PARSE_ERROR, epoch/runId guard & stats
    const badCatalog = handleValidateRequest({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'p1-bench-cat-mismatch',
      type: 'validate',
      machineJson: refRoverJson,
      rulesetId: DEFAULT_RULESET_ID,
      expectedCatalogHash: '0'.repeat(64),
    });
    expect(badCatalog.status).toBe('INVALID_INPUT');
    expect(badCatalog.valid).toBe(false);
    expect(badCatalog.catalogHash).toBe(DEFAULT_CATALOG_HASH);
    expect(badCatalog.diagnostics.some((d) => d.code === 'CATALOG_HASH_MISMATCH')).toBe(true);

    for (const unsupportedRuleset of ['terrain-design-1', 'terrain-control-1', 'unknown-ruleset-99']) {
      const badRuleset = handleValidateRequest({
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: 1,
        runId: `p1-bench-ruleset-${unsupportedRuleset}`,
        type: 'validate',
        machineJson: refRoverJson,
        rulesetId: unsupportedRuleset,
      });
      expect(badRuleset.status).toBe('INVALID_INPUT');
      expect(badRuleset.diagnostics.some((d) => d.code === 'RULESET_UNSUPPORTED')).toBe(true);
    }

    const badSyntax = handleValidateRequest({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'p1-bench-bad-syntax',
      type: 'validate',
      machineJson: '{"schemaVersion":"1.0", broken}',
    });
    expect(badSyntax.status).toBe('INVALID_INPUT');
    expect(badSyntax.diagnostics[0]?.code).toBe('JSON_PARSE_ERROR');

    // H-05: expectedRunId === null must reject non-null msg.runId with reason 'no_active_run'
    expect(
      evaluateEpochRunGuard(
        { protocolVersion: PROTOCOL_VERSION, workerEpoch: 1, runId: 'late-run' },
        1,
        null,
      ),
    ).toEqual({ accept: false, reason: 'no_active_run' });
    expect(
      evaluateEpochRunGuard(
        { protocolVersion: PROTOCOL_VERSION, workerEpoch: 1, runId: null },
        1,
        null,
      ),
    ).toEqual({ accept: true });

    const guard = new P1EpochRunGuard(1);
    expect(guard.getStats()).toEqual({ discardedStaleEpochCount: 0, discardedStaleRunCount: 0 });
    expect(guard.shouldAcceptResponse({ protocolVersion: PROTOCOL_VERSION, workerEpoch: 1, runId: 'orphan-run' })).toBe(false);
    expect(guard.getStats().discardedStaleRunCount).toBe(1);
    expect(guard.beginRun('run-1', 1)).toEqual({ accept: true });
    expect(guard.beginRun('run-2', 1)).toEqual({ accept: false, reason: 'RUN_CONFLICT' });
    expect(guard.shouldAcceptResponse({ protocolVersion: PROTOCOL_VERSION, workerEpoch: 1, runId: 'run-1' })).toBe(true);
    expect(guard.shouldAcceptResponse({ protocolVersion: PROTOCOL_VERSION, workerEpoch: 1, runId: 'run-old' })).toBe(false);
    expect(guard.getStats().discardedStaleRunCount).toBe(2);
    expect(guard.advanceEpoch()).toBe(2);
    expect(guard.shouldAcceptResponse({ protocolVersion: PROTOCOL_VERSION, workerEpoch: 1, runId: 'run-1' })).toBe(false);
    expect(guard.getStats().discardedStaleEpochCount).toBe(1);

    // R1-02: Verify exact decimal constRawTokens preservation (0.1450005 rounds to 0.145001 in exact decimal vs 0.145000 in float64)
    const preciseObj = JSON.parse(refRoverJson) as Record<string, unknown>;
    preciseObj.controller = {
      registers: 2,
      program: [
        { op: 'const', d: 0, value: 0 },
        { op: 'output', id: 'driveL', a: 0 },
      ],
    };
    const preciseJson = JSON.stringify(preciseObj).replace(
      '{"op":"const","d":0,"value":0}',
      '{"op":"const","d":0,"value":0.1450005}',
    );
    const preciseProbe = validateAndProbeVm(
      {
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: 1,
        runId: 'p1-bench-const-raw-token',
        type: 'validate',
        machineJson: preciseJson,
        rulesetId: DEFAULT_RULESET_ID,
        expectedCatalogHash: DEFAULT_CATALOG_HASH,
      },
      { ticks: 1 },
    );
    expect(preciseProbe.validation.valid).toBe(true);
    expect(preciseProbe.vmProbe?.finalDrives.driveL).toBe(0.145001);

    // 2. Reference Rover fixture benchmark (30 runs)
    const refSamples: number[] = [];
    const memBeforeRef = proc.memoryUsage().heapUsed;
    let refResult = handleValidateRequest({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'p1-bench-ref-warmup',
      type: 'validate',
      machineJson: refRoverJson,
      rulesetId: DEFAULT_RULESET_ID,
      expectedCatalogHash: DEFAULT_CATALOG_HASH,
    });
    for (let i = 0; i < 30; i += 1) {
      const t0 = performance.now();
      refResult = handleValidateRequest({
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: 1,
        runId: `p1-bench-ref-${i}`,
        type: 'validate',
        machineJson: refRoverJson,
        rulesetId: DEFAULT_RULESET_ID,
        expectedCatalogHash: DEFAULT_CATALOG_HASH,
      });
      refSamples.push(performance.now() - t0);
    }
    const memDeltaRefBytes = proc.memoryUsage().heapUsed - memBeforeRef;
    const refStats = computeStats(refSamples);

    expect(refResult.status).toBe('OK');
    expect(refResult.valid).toBe(true);
    expect(refResult.catalogHash).toBe(DEFAULT_CATALOG_HASH);
    expect(refResult.summary?.totalMassKg).toBe(19.226);
    expect(refResult.summary?.totalCostCr).toBe(800);
    expect(refResult.summary?.rigidBodyCount).toBe(5);
    expect(refResult.summary?.colliderCount).toBe(11);
    expect(refResult.summary?.continuousJointCount).toBe(4);
    expect(refResult.summary?.initialCenterOfMassM).toHaveLength(3);
    expect(refResult.summary?.maxDynamicRadiusM).toBeGreaterThan(0);

    // 3. Official max-scale-128.json fixture benchmark (20 runs)
    const maxFixtureSamples: number[] = [];
    const memBeforeMaxFixture = proc.memoryUsage().heapUsed;
    let maxFixtureRes = handleValidateRequest({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'p1-bench-maxfix-warmup',
      type: 'validate',
      machineJson: maxScaleFixtureJson,
      rulesetId: DEFAULT_RULESET_ID,
      expectedCatalogHash: DEFAULT_CATALOG_HASH,
    });
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      maxFixtureRes = handleValidateRequest({
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: 1,
        runId: `p1-bench-maxfix-${i}`,
        type: 'validate',
        machineJson: maxScaleFixtureJson,
        rulesetId: DEFAULT_RULESET_ID,
        expectedCatalogHash: DEFAULT_CATALOG_HASH,
      });
      maxFixtureSamples.push(performance.now() - t0);
    }
    const memDeltaMaxFixtureBytes = proc.memoryUsage().heapUsed - memBeforeMaxFixture;
    const maxFixtureStats = computeStats(maxFixtureSamples);

    expect(maxFixtureRes.status).toBe('OK');
    expect(maxFixtureRes.valid).toBe(true);
    expect(maxFixtureRes.summary?.partCount).toBe(128);
    expect(maxFixtureRes.summary?.rigidBodyCount).toBe(48);
    expect(maxFixtureRes.summary?.movableJointCount).toBe(47);
    expect(maxFixtureRes.summary?.controllerInstructions).toBe(1024);

    // 4. Near-512KiB valid JSON benchmark (15 runs)
    const largeJsonSamples: number[] = [];
    const memBeforeLarge = proc.memoryUsage().heapUsed;
    let largeRes = handleValidateRequest({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'p1-bench-512k-warmup',
      type: 'validate',
      machineJson: near512KiBJson,
      rulesetId: DEFAULT_RULESET_ID,
      expectedCatalogHash: DEFAULT_CATALOG_HASH,
    });
    for (let i = 0; i < 15; i += 1) {
      const t0 = performance.now();
      largeRes = handleValidateRequest({
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: 1,
        runId: `p1-bench-512k-${i}`,
        type: 'validate',
        machineJson: near512KiBJson,
        rulesetId: DEFAULT_RULESET_ID,
        expectedCatalogHash: DEFAULT_CATALOG_HASH,
      });
      largeJsonSamples.push(performance.now() - t0);
    }
    const memDeltaLargeBytes = proc.memoryUsage().heapUsed - memBeforeLarge;
    const largeJsonStats = computeStats(largeJsonSamples);

    expect(largeRes.status).toBe('OK');
    expect(largeRes.valid).toBe(true);
    expect(largeRes.summary?.controllerInstructions).toBe(1024);

    // 5. Max-scale 128 parts / 48 rigid bodies / 160 colliders benchmark (20 runs)
    const maxScaleSamples: number[] = [];
    const memBeforeMax = proc.memoryUsage().heapUsed;
    let maxRes = handleValidateRequest({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'p1-bench-max160-warmup',
      type: 'validate',
      machineJson: maxScale160Json,
      rulesetId: DEFAULT_RULESET_ID,
      expectedCatalogHash: DEFAULT_CATALOG_HASH,
    });
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      maxRes = handleValidateRequest({
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: 1,
        runId: `p1-bench-max160-${i}`,
        type: 'validate',
        machineJson: maxScale160Json,
        rulesetId: DEFAULT_RULESET_ID,
        expectedCatalogHash: DEFAULT_CATALOG_HASH,
      });
      maxScaleSamples.push(performance.now() - t0);
    }
    const memDeltaMaxBytes = proc.memoryUsage().heapUsed - memBeforeMax;
    const maxScaleStats = computeStats(maxScaleSamples);

    expect(maxRes.diagnostics).toEqual([]);
    expect(maxRes.status).toBe('OK');
    expect(maxRes.valid).toBe(true);
    expect(maxRes.summary?.partCount).toBe(128);
    expect(maxRes.summary?.rigidBodyCount).toBe(48);
    expect(maxRes.summary?.colliderCount).toBe(160);
    expect(maxRes.summary?.movableJointCount).toBe(47);

    // 6. 1024-instruction VM benchmark (1000 control ticks) via real @forge-arena/controller-vm
    const vmMsg: ValidateMessage = {
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'p1-bench-vm-1024',
      type: 'validate',
      machineJson: near512KiBJson,
      rulesetId: DEFAULT_RULESET_ID,
      expectedCatalogHash: DEFAULT_CATALOG_HASH,
    };
    const memBeforeVm = proc.memoryUsage().heapUsed;
    const vmProbe1 = validateAndProbeVm(vmMsg, {
      ticks: 1000,
      sensorFeed: (t) => ({ heading: (t % 20) * 0.01 - 0.1, lat: 0.05, valid: 1 }),
    });
    const memDeltaVmBytes = proc.memoryUsage().heapUsed - memBeforeVm;
    const vmProbe2 = validateAndProbeVm(vmMsg, {
      ticks: 1000,
      sensorFeed: (t) => ({ heading: (t % 20) * 0.01 - 0.1, lat: 0.05, valid: 1 }),
    });

    expect(vmProbe1.validation.valid).toBe(true);
    expect(vmProbe1.vmProbe).not.toBeNull();
    expect(vmProbe1.vmProbe?.executedTicks).toBe(1000);
    expect(vmProbe1.vmProbe?.instructionCount).toBe(1024);
    expect(vmProbe1.vmProbe?.stateDigestHex).toBe(vmProbe2.vmProbe?.stateDigestHex);

    // Also probe official max-scale-128.json (1024-instruction VM, 1000 ticks)
    const maxFixtureVmProbe = validateAndProbeVm(
      {
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: 1,
        runId: 'p1-bench-maxfix-vm',
        type: 'validate',
        machineJson: maxScaleFixtureJson,
        rulesetId: DEFAULT_RULESET_ID,
        expectedCatalogHash: DEFAULT_CATALOG_HASH,
      },
      { ticks: 1000 },
    );
    expect(maxFixtureVmProbe.validation.valid).toBe(true);
    expect(maxFixtureVmProbe.vmProbe?.executedTicks).toBe(1000);
    expect(maxFixtureVmProbe.vmProbe?.instructionCount).toBe(1024);

    // 7. Verify max-100 diagnostics cap with >100 intentional errors
    const manyErrorsMachine = {
      schemaVersion: '1.0',
      catalogVersion: 'ground-1.1',
      name: 'Many Errors',
      root: 'missing_root',
      parts: Array.from({ length: 120 }, (_, i) => ({
        id: `p_${i}`,
        kind: 'box',
        pose: { p: [0, 0, 0], q: [0, 0, 0, 1] },
        material: 'UNKNOWN_MAT',
        size: [0.001, 0.001, 0.001],
      })),
      joints: [],
      actuators: [],
      sensors: [],
      controller: { registers: 1, program: [{ op: 'const', d: 0, value: 0 }] },
    };
    const manyErrRes = handleValidateRequest({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'p1-bench-100-cap',
      type: 'validate',
      machineJson: JSON.stringify(manyErrorsMachine),
    });
    expect(manyErrRes.status).toBe('INVALID_INPUT');
    expect(manyErrRes.diagnostics.length).toBeLessThanOrEqual(MAX_DIAGNOSTICS);
    expect(manyErrRes.diagnostics.length).toBe(MAX_DIAGNOSTICS);

    // 8. Build structured benchmark report & assert Spec 10.3 budgets
    const BUDGET_IMPORT_READY_MS = 1000;
    const BUDGET_VM_TICK_P95_MS = 1.0;

    const vmTickStats = vmProbe1.vmProbe!.tickTimingMs;
    const maxFixtureVmStats = maxFixtureVmProbe.vmProbe!.tickTimingMs;
    const report = {
      schemaVersion: 'p1-perf-baseline-1.0',
      generatedAt: new Date().toISOString(),
      environment: {
        runtime: `node ${proc.version}`,
        platform: proc.platform,
        arch: proc.arch,
        cpuModel: os.cpus()[0]?.model ?? 'unknown',
        cpuCores: os.cpus().length,
      },
      budgetsSection10_3: {
        importToReadyBudgetMs: BUDGET_IMPORT_READY_MS,
        vm1024TickP95BudgetMs: BUDGET_VM_TICK_P95_MS,
        referenceRoverP95Ms: refStats.p95Ms,
        referenceRoverWithinBudget: refStats.p95Ms < BUDGET_IMPORT_READY_MS,
        maxScaleFixtureP95Ms: maxFixtureStats.p95Ms,
        maxScaleFixtureWithinBudget: maxFixtureStats.p95Ms < BUDGET_IMPORT_READY_MS,
        near512KiBP95Ms: largeJsonStats.p95Ms,
        near512KiBWithinBudget: largeJsonStats.p95Ms < BUDGET_IMPORT_READY_MS,
        maxScale128p48b160cP95Ms: maxScaleStats.p95Ms,
        maxScaleWithinBudget: maxScaleStats.p95Ms < BUDGET_IMPORT_READY_MS,
        vm1024TickP95Ms: vmTickStats.p95Ms,
        vm1024WithinBudget: vmTickStats.p95Ms < BUDGET_VM_TICK_P95_MS,
        maxScaleFixtureVmTickP95Ms: maxFixtureVmStats.p95Ms,
        maxScaleFixtureVmWithinBudget: maxFixtureVmStats.p95Ms < BUDGET_VM_TICK_P95_MS,
      },
      benchmarks: {
        referenceRover: {
          byteLength: utf8ByteLength(refRoverJson),
          massKg: refResult.summary?.totalMassKg,
          costCr: refResult.summary?.totalCostCr,
          latencyMs: refStats,
          heapDeltaBytes: memDeltaRefBytes,
        },
        maxScale128Fixture: {
          byteLength: utf8ByteLength(maxScaleFixtureJson),
          summary: maxFixtureRes.summary,
          latencyMs: maxFixtureStats,
          heapDeltaBytes: memDeltaMaxFixtureBytes,
        },
        near512KiBJson: {
          byteLength: near512KiBBytes,
          latencyMs: largeJsonStats,
          heapDeltaBytes: memDeltaLargeBytes,
        },
        maxScale128p48b160c: {
          byteLength: utf8ByteLength(maxScale160Json),
          summary: maxRes.summary,
          latencyMs: maxScaleStats,
          heapDeltaBytes: memDeltaMaxBytes,
        },
        vm1024Instructions1000Ticks: {
          executedTicks: vmProbe1.vmProbe!.executedTicks,
          instructionCount: vmProbe1.vmProbe!.instructionCount,
          tickLatencyMs: vmTickStats,
          heapDeltaBytes: memDeltaVmBytes,
          deterministicDigestMatch:
            vmProbe1.vmProbe!.stateDigestHex === vmProbe2.vmProbe!.stateDigestHex,
        },
        maxScale128FixtureVm1000Ticks: {
          executedTicks: maxFixtureVmProbe.vmProbe!.executedTicks,
          instructionCount: maxFixtureVmProbe.vmProbe!.instructionCount,
          tickLatencyMs: maxFixtureVmStats,
        },
      },
    };

    if (proc.env?.WRITE_PERF_BASELINE === '1') {
      const outPath = path.join(REPO_ROOT, 'docs/p1/perf-p1-baseline.json');
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      expect(fs.existsSync(outPath)).toBe(true);
    }

    // Emit raw-sample percentile summaries even when the gate fails in CI.
    console.info('P1_BUDGET', JSON.stringify(report.budgetsSection10_3));

    // Spec 10.3 budget assertions
    expect(report.budgetsSection10_3.referenceRoverWithinBudget).toBe(true);
    expect(report.budgetsSection10_3.maxScaleFixtureWithinBudget).toBe(true);
    expect(report.budgetsSection10_3.near512KiBWithinBudget).toBe(true);
    expect(report.budgetsSection10_3.maxScaleWithinBudget).toBe(true);
    expect(report.budgetsSection10_3.vm1024WithinBudget).toBe(true);
    expect(report.budgetsSection10_3.maxScaleFixtureVmWithinBudget).toBe(true);
  }, 60000);
});
