/**
 * FORGE ARENA — P3 Conformance Suite: CF03, CF04, CF07, CF09, CF10, CF11, CF12, CF13 (Agent 9)
 *
 * Compliant with FORGE_ARENA_design_v1.3.md Sections 8, 9, 10.4, 14.3.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CATALOG_HASH, TERRAIN_OPEN_1_RULESET_HASH } from '@forge-arena/catalog';
import {
  quatMultiply,
  quatNormalize,
  quatRotateVec3,
  QUAT_IDENTITY,
  type Quat, type ReadonlyQuat, type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';
import {
  align8,
  computeSnapshotByteLength,
  crc32,
  decodeReplayChunk,
  interpolateSnapshots,
  parseAndVerifyReplay,
  ReplayRecorder,
  compressRle,
  REPLAY_CODEC_RLE,
  REPLAY_MAX_RAW_CHUNK_BYTES,
  REPLAY_V2_CHUNK_RAW_HEADER_BYTES,
  REPLAY_V2_FOOTER_BYTES,
  REPLAY_V2_HEADER_PREFIX_BYTES,
  REPLAY_V2_SEEK_ENTRY_BYTES,
  ReplayChunkDecodeError,
  slerpShortestQuat,
  SnapshotInterpolator,
  type ReplayJointMapEntry,
  type ReplaySnapshotFrame,
} from '@forge-arena/replay';
import {
  calibrateScoringReferences,
  compareTournamentEntries,
  computeCompetitionScore,
  computeForgeStateDigest,
  CourseRulesEvaluator,
  computeScoringConfigHash,
  createEmptyVmTag4Payload,
  createTypedFixturePhysicsAdapter,
  evaluateTournamentEntry,
  FIXTURE_ENGINE_HASH_HEX,
  FIXTURE_SIM_CORE_HASH_HEX,
  PROVISIONAL_SCORING_CONFIG_V1,
  rankTournamentEntries,
  runHeadlessSimulation,
  selectHighestPriorityTerminationReason,
  TERMINATION_PRIORITY_ORDER,
  type BodyKinematicState,
  type ComparableTournamentMetrics,
  type HeadlessRunHashes,
  type P2PhysicsStepAdapter,
  type RunResult,
  type SimulationPhase,
  type SubstepOutcome,
  type TerminationReason,
} from '@forge-arena/telemetry';
import {
  assertFixedCourseHasNoSeed,
  buildCompetitionCourseFromParams,
  createLabCourse,
  createPractice01Course,
  FixedCourseSeedError,
  generateCompetitionCourseSet,
  getTerrainGroundHeightM,
} from '@forge-arena/tracks';
import {
  handleP3GenerateCourse,
  handleP3Run,
  PROTOCOL_VERSION,
} from '@forge-arena/web-worker';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function makeHex(byteHex: string): string {
  return byteHex.repeat(32);
}

const DEFAULT_HASHES: HeadlessRunHashes = {
  rawMachineHash: makeHex('11'),
  machineHash: makeHex('22'),
  physicsHash: makeHex('33'),
  rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
  catalogHash: CATALOG_HASH,
};

function rotAxisAngle(axis: Vec3, rad: number): Quat {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  const s = Math.sin(rad / 2) / len;
  return quatNormalize([axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(rad / 2)]);
}

function quatAngularDistanceRad(a: ReadonlyQuat, b: ReadonlyQuat): number {
  const qa = quatNormalize(a);
  const qb = quatNormalize(b);
  const dot = Math.min(
    1,
    Math.abs(qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3]),
  );
  return 2 * Math.acos(dot);
}

function composeTransform(aPos: ReadonlyVec3, aRot: ReadonlyQuat, bPos: ReadonlyVec3, bRot: ReadonlyQuat): { pos: Vec3; rot: Quat } {
  const r = quatRotateVec3(aRot, bPos);
  return {
    pos: [aPos[0] + r[0], aPos[1] + r[1], aPos[2] + r[2]],
    rot: quatNormalize(quatMultiply(aRot, bRot)),
  };
}

function makeRunResult(overrides: Partial<RunResult>): RunResult {
  return {
    resultVersion: '1.2',
    runId: 'cf-run',
    rawMachineHash: makeHex('01'),
    machineHash: makeHex('02'),
    physicsHash: makeHex('03'),
    simCoreHash: makeHex('04'),
    replayHash: null,
    rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
    catalogHash: CATALOG_HASH,
    engineHash: makeHex('05'),
    courseHash: makeHex('aa'),
    dtNumerator: 1,
    dtDenominator: 120,
    ticks: 1200,
    reason: 'FINISHED',
    progress: 1,
    energyJ: 3500,
    massKg: 18,
    costCr: 430,
    score: 70,
    stateDigest: makeHex('06'),
    verified: false,
    physicsBackend: 'P3_TYPED_FIXTURE',
    officialPhysicsConnected: false,
    ...overrides,
  };
}

/**
 * Custom deterministic P2PhysicsStepAdapter that settles cleanly at COM=(0, 0.35, -2.0)
 * and then expands symmetrically on competition tick `expandTick` to trigger ENVELOPE_LIMIT.
 */
function createSymmetricEnvelopeViolationAdapter(expandTick = 10): P2PhysicsStepAdapter {
  const emptyVm = createEmptyVmTag4Payload();
  let halfSpreadX = 0.2;
  let s = 2.0;

  const makeBodies = (spread: number, sPos: number): readonly BodyKinematicState[] => [
    {
      bodyIndex: 0,
      massKg: 9,
      position: [-spread, 0.35, -sPos],
      rotation: QUAT_IDENTITY,
      linvel: [0, 0, 0],
      angvel: [0, 0, 0],
      isSleeping: false,
    },
    {
      bodyIndex: 1,
      massKg: 9,
      position: [spread, 0.35, -sPos],
      rotation: QUAT_IDENTITY,
      linvel: [0, 0, 0],
      angvel: [0, 0, 0],
      isSleeping: false,
    },
  ];

  const makeSubstep = (phase: SimulationPhase, tick: number): SubstepOutcome => {
    const start = makeBodies(halfSpreadX, s);
    if (phase === 1) {
      s += 0.02;
      if (tick >= expandTick) {
        halfSpreadX = 1.9; // radius from COM > 1.751m -> ENVELOPE_LIMIT
      }
    }
    const end = makeBodies(halfSpreadX, s);
    return {
      bodiesStart: start,
      bodiesEnd: end,
      jointsEnd: [],
      powerEnd: { batteryRemainingJ: 144000, cumulativeEnergyJ: 10, actuators: [] },
      vmTag4Payload: emptyVm,
      contactsEnd: [{ latchedContact: true, contactNow: true }],
      solverTrialCount: 1,
      contactAnomalies: 0,
      constraintAnomalies: 0,
      hasExternalContact: true,
      touchedStepCollider: false,
      landingPreRelSpeedMps: null,
      landingImpulseNs: null,
      numericalFailureReason: null,
      vmErrorReason: null,
    };
  };

  return {
    backendId: 'P3_TYPED_FIXTURE',
    isRealPhysics: false,
    engineHashHex: FIXTURE_ENGINE_HASH_HEX,
    simCoreHashHex: FIXTURE_SIM_CORE_HASH_HEX,
    colliders: [
      {
        colliderIndex: 0,
        bodyIndex: 0,
        localPosition: [0, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'box', halfExtents: [0.15, 0.15, 0.2] },
      },
      {
        colliderIndex: 1,
        bodyIndex: 1,
        localPosition: [0, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'box', halfExtents: [0.15, 0.15, 0.2] },
      },
    ],
    continuousJointIndices: [],
    massKg: 18,
    costCr: 400,
    getInitialBodies: () => makeBodies(0.2, 2.0),
    stepOuterTick: (phase, tick) => [makeSubstep(phase, tick), makeSubstep(phase, tick)],
    dispose: () => {},
  };
}

/**
 * Custom deterministic adapter that violates gate order by crossing gate 0 outside lateral width
 * (invalid gate passage) and then advancing past s=40m without legally confirming gate 0.
 */
function createGateOrderViolationAdapter(): P2PhysicsStepAdapter {
  const emptyVm = createEmptyVmTag4Payload();
  let s = 2.0;
  let x = 0.0;

  const makeBody = (
    xPos: number,
    sPos: number,
    phase: SimulationPhase,
  ): readonly BodyKinematicState[] => [
    {
      bodyIndex: 0,
      massKg: 18,
      position: [xPos, 0.35, -sPos],
      rotation: QUAT_IDENTITY,
      linvel: phase === 0 ? [0, 0, 0] : [0, 0, -4],
      angvel: [0, 0, 0],
      isSleeping: false,
    },
  ];

  const makeSubstep = (phase: SimulationPhase): SubstepOutcome => {
    const start = makeBody(x, s, phase);
    if (phase === 1) {
      s += 0.05;
      // Step outside width only while crossing gate 0 at s=4.0m (briefly < 120 ticks so no OOB DQ)
      // then return inside width and proceed to s=42m — gate 0 is never confirmed!
      x = s >= 3.4 && s <= 4.8 ? 2.4 : 0.0;
    }
    const end = makeBody(x, s, phase);
    return {
      bodiesStart: start,
      bodiesEnd: end,
      jointsEnd: [],
      powerEnd: { batteryRemainingJ: 144000, cumulativeEnergyJ: 50, actuators: [] },
      vmTag4Payload: emptyVm,
      contactsEnd: [{ latchedContact: true, contactNow: true }],
      solverTrialCount: 1,
      contactAnomalies: 0,
      constraintAnomalies: 0,
      hasExternalContact: true,
      touchedStepCollider: false,
      landingPreRelSpeedMps: null,
      landingImpulseNs: null,
      numericalFailureReason: null,
      vmErrorReason: null,
    };
  };

  return {
    backendId: 'P3_TYPED_FIXTURE',
    isRealPhysics: false,
    engineHashHex: FIXTURE_ENGINE_HASH_HEX,
    simCoreHashHex: FIXTURE_SIM_CORE_HASH_HEX,
    colliders: [
      {
        colliderIndex: 0,
        bodyIndex: 0,
        localPosition: [0, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'box', halfExtents: [0.25, 0.2, 0.3] },
      },
    ],
    continuousJointIndices: [],
    massKg: 18,
    costCr: 400,
    getInitialBodies: () => makeBody(0, 2.0, 0),
    stepOuterTick: (phase) => [makeSubstep(phase), makeSubstep(phase)],
    dispose: () => {},
  };
}

// ============================================================================
// CF03 — Headless / 30 / 60 / 120FPS / Pause-Resume / Replay ON-OFF Invariance
// ============================================================================
describe('CF03 — Render-rate, headless, pause/resume, and replay ON/OFF invariance', () => {
  it('produces bit-identical stateDigest, score, ticks, and reason across all observation modes', () => {
    const practice = createPractice01Course();
    const runWithConfig = (opts: {
      recordReplay: boolean;
      recordTelemetry: boolean;
      snapshotEveryNTicks?: number;
      mutateSnapshot?: boolean;
      simulatePause?: boolean;
    }) => {
      const adapter = createTypedFixturePhysicsAdapter({
        scenario: 'clean-finish',
        spawnSM: practice.course.startPose.spawnSM,
        spawnGroundYM: practice.course.startPose.groundYM,
        goalSM: 40,
        groundHeightAtS: (sM) => getTerrainGroundHeightM(practice.course.terrain, sM),
      });
      let snapshotCount = 0;
      try {
        const out = runHeadlessSimulation({
          runId: 'cf03-invariance',
          course: practice.course,
          courseHash: practice.courseHash,
          adapter,
          hashes: DEFAULT_HASHES,
          recordReplay: opts.recordReplay,
          recordTelemetry: opts.recordTelemetry,
          snapshotEveryNTicks: opts.snapshotEveryNTicks,
          onSnapshot:
            opts.snapshotEveryNTicks !== undefined
              ? (snap) => {
                  snapshotCount++;
                  if (opts.simulatePause && snapshotCount % 5 === 0) {
                    const start = performance.now();
                    while (performance.now() - start < 1) {
                      // simulate observer pause/resume delay
                    }
                  }
                  if (opts.mutateSnapshot) {
                    snap.posesF32.fill(999999);
                    snap.continuousAnglesF64.fill(-123456);
                  }
                }
              : undefined,
        });
        return { out, snapshotCount };
      } finally {
        adapter.dispose();
      }
    };

    const headlessNoReplay = runWithConfig({ recordReplay: false, recordTelemetry: false });
    const headlessWithReplay = runWithConfig({ recordReplay: true, recordTelemetry: true });
    const fps30 = runWithConfig({ recordReplay: true, recordTelemetry: false, snapshotEveryNTicks: 4 });
    const fps60 = runWithConfig({ recordReplay: false, recordTelemetry: true, snapshotEveryNTicks: 2 });
    const fps120MutatePause = runWithConfig({
      recordReplay: true,
      recordTelemetry: true,
      snapshotEveryNTicks: 1,
      mutateSnapshot: true,
      simulatePause: true,
    });

    expect(fps30.snapshotCount).toBeGreaterThan(0);
    expect(fps60.snapshotCount).toBeGreaterThan(fps30.snapshotCount);
    expect(fps120MutatePause.snapshotCount).toBeGreaterThan(fps60.snapshotCount);

    const baseline = headlessNoReplay.out.result;
    expect(baseline.replayHash).toBeNull();
    expect(headlessWithReplay.out.result.replayHash).toMatch(/^[0-9a-f]{64}$/);

    for (const candidate of [
      headlessWithReplay.out.result,
      fps30.out.result,
      fps60.out.result,
      fps120MutatePause.out.result,
    ]) {
      expect(candidate.stateDigest).toBe(baseline.stateDigest);
      expect(candidate.score).toBe(baseline.score);
      expect(candidate.ticks).toBe(baseline.ticks);
      expect(candidate.reason).toBe(baseline.reason);
      expect(candidate.progress).toBe(baseline.progress);
      expect(candidate.energyJ).toBe(baseline.energyJ);
    }
  });
});

// ============================================================================
// CF04 — Scoring Rules, Monotonicity, Lexicographic Tie-Break & Calibration
// ============================================================================
describe('CF04 — Scoring cases, monotonicity, tie-break transitivity, HELD exclusion & calibration', () => {
  it('scores unfinished, OOB, gate-order violation, low-speed, and zero-energy runs per Spec 8.3', () => {
    const practice = createPractice01Course();
    const runScenario = (
      scenario: Parameters<typeof createTypedFixturePhysicsAdapter>[0]['scenario'],
      extra?: Partial<Parameters<typeof createTypedFixturePhysicsAdapter>[0]>,
    ) => {
      const adapter = createTypedFixturePhysicsAdapter({
        scenario,
        spawnSM: practice.course.startPose.spawnSM,
        spawnGroundYM: practice.course.startPose.groundYM,
        goalSM: 40,
        groundHeightAtS: (sM) => getTerrainGroundHeightM(practice.course.terrain, sM),
        ...extra,
      });
      try {
        return runHeadlessSimulation({
          runId: `cf04-${scenario}`,
          course: practice.course,
          courseHash: practice.courseHash,
          adapter,
          hashes: DEFAULT_HASHES,
        }).result;
      } finally {
        adapter.dispose();
      }
    };

    // Unfinished (TIME_LIMIT): score < 40, zero speed/energy/cost bonus
    const dnf = runScenario('slow-finish', { speedMps: 0.1 });
    expect(dnf.reason).toBe('TIME_LIMIT');
    expect(dnf.score).not.toBeNull();
    expect(dnf.score!).toBeLessThan(40);
    expect(dnf.progress).toBeLessThan(1);

    // OOB: score < 40
    const oob = runScenario('oob-lateral-cumulative');
    expect(oob.reason).toBe('OUT_OF_BOUNDS');
    expect(oob.score).not.toBeNull();
    expect(oob.score!).toBeLessThan(40);

    // Gate-order violation: bypassing gate 0 outside width prevents confirming gate 0 or finishing
    const gateViolationAdapter = createGateOrderViolationAdapter();
    const gateViolation = runHeadlessSimulation({
      runId: 'cf04-gate-order-violation',
      course: practice.course,
      courseHash: practice.courseHash,
      adapter: gateViolationAdapter,
      hashes: DEFAULT_HASHES,
    }).result;
    gateViolationAdapter.dispose();
    expect(gateViolation.reason).toBe('TIME_LIMIT');
    expect(gateViolation.score).not.toBeNull();
    expect(gateViolation.score!).toBeLessThan(40);
    // Progress must stay capped at (gate0.sM - origin) / (40 - origin) ~= 2 / 38 ~= 0.0526
    expect(gateViolation.progress).toBeLessThan(0.1);

    // Low speed finish: still > 40 and strictly lower than fast finish
    const fast = runScenario('clean-finish', { speedMps: 8.0, powerW: 300 });
    const slow = runScenario('slow-finish', { speedMps: 0.8, powerW: 300 });
    expect(fast.reason).toBe('FINISHED');
    expect(slow.reason).toBe('FINISHED');
    expect(slow.score!).toBeGreaterThan(40);
    expect(fast.score!).toBeGreaterThan(slow.score!);

    // Zero energy finish: well-defined finite score (no div-by-zero), full 20 energy points
    const zeroE = computeCompetitionScore({
      reason: 'FINISHED',
      progress: 1,
      ticks: 720,
      energyJ: 0,
      costCr: 500,
    })!;
    expect(zeroE.energyPoints).toBe(20);
    expect(Number.isFinite(zeroE.score)).toBe(true);

    // Unfinished with zero energy still gets 0 energy bonus (prevents DNF energy-saving exploit)
    const dnfZeroE = computeCompetitionScore({
      reason: 'TIME_LIMIT',
      progress: 0.9999999999,
      ticks: 14400,
      energyJ: 0,
      costCr: 0,
    })!;
    expect(dnfZeroE.speedPoints).toBe(0);
    expect(dnfZeroE.energyPoints).toBe(0);
    expect(dnfZeroE.costPoints).toBe(0);
    expect(dnfZeroE.score).toBeLessThan(40);
  });

  it('enforces strict monotonicity in T, E, C and finished-count priority', () => {
    const tValues = [120, 360, 720, 1440, 3600, 7200, 14400];
    for (let i = 1; i < tValues.length; i++) {
      const sFast = computeCompetitionScore({
        reason: 'FINISHED',
        progress: 1,
        ticks: tValues[i - 1]!,
        energyJ: 3500,
        costCr: 500,
      })!.score;
      const sSlow = computeCompetitionScore({
        reason: 'FINISHED',
        progress: 1,
        ticks: tValues[i]!,
        energyJ: 3500,
        costCr: 500,
      })!.score;
      expect(sFast).toBeGreaterThan(sSlow);
    }

    const eValues = [0, 500, 1500, 3500, 7000, 20000, 100000];
    for (let i = 1; i < eValues.length; i++) {
      const sLowE = computeCompetitionScore({
        reason: 'FINISHED',
        progress: 1,
        ticks: 720,
        energyJ: eValues[i - 1]!,
        costCr: 500,
      })!.score;
      const sHighE = computeCompetitionScore({
        reason: 'FINISHED',
        progress: 1,
        ticks: 720,
        energyJ: eValues[i]!,
        costCr: 500,
      })!.score;
      expect(sLowE).toBeGreaterThan(sHighE);
    }

    const cValues = [0, 100, 250, 500, 750, 999, 1000];
    for (let i = 1; i < cValues.length; i++) {
      const sCheap = computeCompetitionScore({
        reason: 'FINISHED',
        progress: 1,
        ticks: 720,
        energyJ: 3500,
        costCr: cValues[i - 1]!,
      })!.score;
      const sExp = computeCompetitionScore({
        reason: 'FINISHED',
        progress: 1,
        ticks: 720,
        energyJ: 3500,
        costCr: cValues[i]!,
      })!.score;
      expect(sCheap).toBeGreaterThan(sExp);
    }
  });

  it('satisfies lexicographic tie-break transitivity, unrounded f64 comparison, HELD exclusion, and calibration hash stability', () => {
    const pool: ComparableTournamentMetrics[] = [
      { finishedCount: 5, allFinished: true, meanScore: 80.0000002, meanProgress: 1, totalTimeS: 40, totalEnergyJ: 12000 },
      { finishedCount: 5, allFinished: true, meanScore: 80.0000001, meanProgress: 1, totalTimeS: 30, totalEnergyJ: 9000 },
      { finishedCount: 5, allFinished: true, meanScore: 80.0000001, meanProgress: 1, totalTimeS: 30, totalEnergyJ: 9500 },
      { finishedCount: 5, allFinished: true, meanScore: 70, meanProgress: 1, totalTimeS: 20, totalEnergyJ: 5000 },
      { finishedCount: 4, allFinished: false, meanScore: 85, meanProgress: 0.99, totalTimeS: 0, totalEnergyJ: 0 },
      { finishedCount: 4, allFinished: false, meanScore: 85, meanProgress: 0.95, totalTimeS: 0, totalEnergyJ: 0 },
    ];

    expect(compareTournamentEntries(pool[0]!, pool[1]!)).toBe(-1);
    expect(compareTournamentEntries(pool[3]!, pool[4]!)).toBe(-1);

    for (let i = 0; i < pool.length; i++) {
      expect(compareTournamentEntries(pool[i]!, pool[i]!)).toBe(0);
      for (let j = 0; j < pool.length; j++) {
        const cij = compareTournamentEntries(pool[i]!, pool[j]!);
        const cji = compareTournamentEntries(pool[j]!, pool[i]!);
        expect(cij).toBe(-cji === 0 ? 0 : -cji);
        for (let k = 0; k < pool.length; k++) {
          const cjk = compareTournamentEntries(pool[j]!, pool[k]!);
          const cik = compareTournamentEntries(pool[i]!, pool[k]!);
          if (cij <= 0 && cjk <= 0) {
            expect(cik).toBeLessThanOrEqual(0);
          }
        }
      }
    }

    const courseHashes = ['1', '2', '3', '4', '5'].map((c) => c.repeat(64));
    const missingCourse = evaluateTournamentEntry(
      'missing',
      courseHashes,
      TERRAIN_OPEN_1_RULESET_HASH,
      courseHashes.slice(0, 4).map((h) => makeRunResult({ courseHash: h })),
    );
    expect(missingCourse.status).toBe('HELD');
    if (missingCourse.status === 'HELD') {
      expect(missingCourse.holdReasons).toContain('MISSING_COURSE');
    }

    const anomalousCourse = evaluateTournamentEntry(
      'anomalous',
      courseHashes,
      TERRAIN_OPEN_1_RULESET_HASH,
      courseHashes.map((h, i) =>
        i === 2
          ? makeRunResult({ courseHash: h, reason: 'SIM_NUMERICAL_FAILURE', score: null })
          : makeRunResult({ courseHash: h }),
      ),
    );
    expect(anomalousCourse.status).toBe('HELD');
    if (anomalousCourse.status === 'HELD') {
      expect(anomalousCourse.holdReasons).toContain('ANOMALOUS_RESULT');
    }

    const validEntry = evaluateTournamentEntry(
      'valid',
      courseHashes,
      TERRAIN_OPEN_1_RULESET_HASH,
      courseHashes.map((h) => makeRunResult({ courseHash: h })),
    );
    const ranked = rankTournamentEntries([missingCourse, anomalousCourse, validEntry]);
    expect(ranked.ranked.map((r) => r.entryId)).toEqual(['valid']);
    expect(ranked.held.map((h) => h.entryId).sort()).toEqual(['anomalous', 'missing']);

    const h1 = computeScoringConfigHash(PROVISIONAL_SCORING_CONFIG_V1);
    const h2 = computeScoringConfigHash({ ...PROVISIONAL_SCORING_CONFIG_V1 });
    const hChanged = computeScoringConfigHash({ ...PROVISIONAL_SCORING_CONFIG_V1, tRefS: 7 });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hChanged);

    const calA = calibrateScoringReferences([
      { timeS: 10, energyJ: 2500, costCr: 300, finished: true },
      { timeS: 20, energyJ: 4500, costCr: 600, finished: true },
      { timeS: 45, energyJ: 9000, costCr: 900, finished: true },
    ]);
    const calB = calibrateScoringReferences([
      { timeS: 45, energyJ: 9000, costCr: 900, finished: true },
      { timeS: 10, energyJ: 2500, costCr: 300, finished: true },
      { timeS: 20, energyJ: 4500, costCr: 600, finished: true },
    ]);
    expect(calA.configHash).toBe(calB.configHash);
  });

  it('rejects post-OOB LAB endurance shuttle credit and awards legal crossings only (MAJOR-5)', () => {
    const endurance = createLabCourse('lab-endurance').course;
    const emptyVm = createEmptyVmTag4Payload();
    const colliders = [
      {
        colliderIndex: 0,
        bodyIndex: 0,
        localPosition: [0, 0, 0] as const,
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'box' as const, halfExtents: [0.2, 0.2, 0.2] as const },
      },
    ];
    const evaluator = new CourseRulesEvaluator(endurance, colliders);

    const mkSub = (x0: number, s0: number, x1: number, s1: number): SubstepOutcome => ({
      bodiesStart: [
        {
          bodyIndex: 0,
          massKg: 10,
          position: [x0, 0.3, -s0],
          rotation: QUAT_IDENTITY,
          linvel: [0, 0, 0],
          angvel: [0, 0, 0],
          isSleeping: false,
        },
      ],
      bodiesEnd: [
        {
          bodyIndex: 0,
          massKg: 10,
          position: [x1, 0.3, -s1],
          rotation: QUAT_IDENTITY,
          linvel: [0, 0, 0],
          angvel: [0, 0, 0],
          isSleeping: false,
        },
      ],
      jointsEnd: [],
      powerEnd: { batteryRemainingJ: 144000, cumulativeEnergyJ: 10, actuators: [] },
      vmTag4Payload: emptyVm,
      contactsEnd: [{ latchedContact: true, contactNow: true }],
      solverTrialCount: 1,
      contactAnomalies: 0,
      constraintAnomalies: 0,
      hasExternalContact: true,
      touchedStepCollider: false,
      landingPreRelSpeedMps: null,
      landingImpulseNs: null,
      numericalFailureReason: null,
      vmErrorReason: null,
    });

    // Complete settling cleanly at spawn (s=2.0, x=0)
    for (let t = 1; t <= endurance.limits.settlingTicks; t++) {
      evaluator.evaluateOuterTick(0, [mkSub(0, 2.0, 0, 2.0), mkSub(0, 2.0, 0, 2.0)]);
    }
    expect(evaluator.phase).toBe(1);

    // Move legally to s=35.5
    evaluator.evaluateOuterTick(1, [mkSub(0, 2.0, 0, 20.0), mkSub(0, 20.0, 0, 35.5)]);
    expect(evaluator.getLabMetrics()?.enduranceShuttleCount).toBe(0);

    // Cross s=36 while OOB (x = 3.0 > 2.0) -> tick is illegal, must NOT count
    evaluator.evaluateOuterTick(1, [mkSub(3.0, 35.5, 3.0, 36.5), mkSub(3.0, 36.5, 3.0, 37.0)]);
    expect(evaluator.getLabMetrics()?.enduranceShuttleCount).toBe(0);

    // Re-enter in-bounds at s=37.0 and move forward to s=37.5 -> NOT a crossing of s=36, must NOT count!
    evaluator.evaluateOuterTick(1, [mkSub(0, 37.0, 0, 37.2), mkSub(0, 37.2, 0, 37.5)]);
    expect(evaluator.getLabMetrics()?.enduranceShuttleCount).toBe(0);

    // Return legally behind s=36, then perform a legal forward crossing (sStart < 36 && sEnd >= 36) -> counts!
    evaluator.evaluateOuterTick(1, [mkSub(0, 37.5, 0, 35.0), mkSub(0, 35.0, 0, 36.2)]);
    expect(evaluator.getLabMetrics()?.enduranceShuttleCount).toBe(1);

    // Legal reverse crossing (sStart > 4 && sEnd <= 4) -> counts second shuttle!
    evaluator.evaluateOuterTick(1, [mkSub(0, 36.2, 0, 5.0), mkSub(0, 5.0, 0, 3.8)]);
    expect(evaluator.getLabMetrics()?.enduranceShuttleCount).toBe(2);
  });

  it('does not trigger pendingGate on stationary sStart === gate.sM && sEnd === gate.sM (MINOR-7)', () => {
    const practice = createPractice01Course().course;
    const emptyVm = createEmptyVmTag4Payload();
    const colliders = [
      {
        colliderIndex: 0,
        bodyIndex: 0,
        localPosition: [0, 0, 0] as const,
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'box' as const, halfExtents: [0.2, 0.2, 0.2] as const },
      },
    ];
    const evaluator = new CourseRulesEvaluator(practice, colliders);
    const gate0S = practice.gates[0]!.sM; // 4.0m

    const mkSub = (s0: number, s1: number): SubstepOutcome => ({
      bodiesStart: [
        {
          bodyIndex: 0,
          massKg: 10,
          position: [0, 0.3, -s0],
          rotation: QUAT_IDENTITY,
          linvel: [0, 0, 0],
          angvel: [0, 0, 0],
          isSleeping: false,
        },
      ],
      bodiesEnd: [
        {
          bodyIndex: 0,
          massKg: 10,
          position: [0, 0.3, -s1],
          rotation: QUAT_IDENTITY,
          linvel: [0, 0, 0],
          angvel: [0, 0, 0],
          isSleeping: false,
        },
      ],
      jointsEnd: [],
      powerEnd: { batteryRemainingJ: 144000, cumulativeEnergyJ: 10, actuators: [] },
      vmTag4Payload: emptyVm,
      contactsEnd: [{ latchedContact: true, contactNow: true }],
      solverTrialCount: 1,
      contactAnomalies: 0,
      constraintAnomalies: 0,
      hasExternalContact: true,
      touchedStepCollider: false,
      landingPreRelSpeedMps: null,
      landingImpulseNs: null,
      numericalFailureReason: null,
      vmErrorReason: null,
    });

    for (let t = 1; t <= practice.limits.settlingTicks; t++) {
      evaluator.evaluateOuterTick(0, [mkSub(2.0, 2.0), mkSub(2.0, 2.0)]);
    }

    // Approach gate0S while OOB (illegal tick), then sit stationary right at s=gate0S in-bounds
    const oobSub = (s0: number, s1: number): SubstepOutcome => ({
      ...mkSub(s0, s1),
      bodiesStart: [{ ...mkSub(s0, s1).bodiesStart[0]!, position: [3.0, 0.3, -s0] }],
      bodiesEnd: [{ ...mkSub(s0, s1).bodiesEnd[0]!, position: [3.0, 0.3, -s1] }],
    });
    evaluator.evaluateOuterTick(1, [oobSub(2.0, gate0S), oobSub(gate0S, gate0S)]);
    expect(evaluator.getCourseProgressState().pendingGate).toBe(false);

    // Stationary at sStart === gate.sM && sEnd === gate.sM -> must NOT trigger pendingGate
    evaluator.evaluateOuterTick(1, [mkSub(gate0S, gate0S), mkSub(gate0S, gate0S)]);
    expect(evaluator.getCourseProgressState().pendingGate).toBe(false);

    // Strictly forward from gate.sM (sStart === gate.sM && sEnd > gate.sM) -> DOES trigger pendingGate
    evaluator.evaluateOuterTick(1, [mkSub(gate0S, gate0S + 0.05), mkSub(gate0S + 0.05, gate0S + 0.1)]);
    expect(evaluator.getCourseProgressState().pendingGate).toBe(true);
  });

  it('marks out-of-bounds score, progress, energyJ, and reason/score mismatches as HELD (INVALID_METRICS) (Round 4 F-03)', () => {
    const courseHash = 'a'.repeat(64);
    const cases: readonly { label: string; overrides: Partial<RunResult> }[] = [
      { label: 'score > 100', overrides: { score: 999 } },
      { label: 'score < 0', overrides: { score: -1 } },
      { label: 'progress < 0', overrides: { progress: -0.5 } },
      { label: 'progress > 1', overrides: { progress: 1.5 } },
      { label: 'energyJ < 0', overrides: { energyJ: -1 } },
      { label: 'FINISHED with score < 40', overrides: { reason: 'FINISHED', progress: 1, score: 39.9 } },
      { label: 'FINISHED with progress !== 1', overrides: { reason: 'FINISHED', progress: 0.9, score: 60 } },
      { label: 'DNF with score >= 40', overrides: { reason: 'TIME_LIMIT', progress: 0.99, score: 40 } },
    ];

    for (const tc of cases) {
      const evaluated = evaluateTournamentEntry(
        `bot-${tc.label}`,
        [courseHash],
        TERRAIN_OPEN_1_RULESET_HASH,
        [makeRunResult({ courseHash, ...tc.overrides })],
      );
      expect(evaluated.status, `case=${tc.label}`).toBe('HELD');
      if (evaluated.status === 'HELD') {
        expect(evaluated.holdReasons, `case=${tc.label}`).toContain('INVALID_METRICS');
      }
    }

    // Valid FINISHED (score === 40, progress === 1, energyJ === 0) and valid DNF (score < 40) remain RANKED
    const validFinish = evaluateTournamentEntry(
      'bot-valid-finish',
      [courseHash],
      TERRAIN_OPEN_1_RULESET_HASH,
      [makeRunResult({ courseHash, reason: 'FINISHED', progress: 1, score: 40, energyJ: 0 })],
    );
    expect(validFinish.status).toBe('RANKED');

    const validDnf = evaluateTournamentEntry(
      'bot-valid-dnf',
      [courseHash],
      TERRAIN_OPEN_1_RULESET_HASH,
      [makeRunResult({ courseHash, reason: 'TIME_LIMIT', progress: 0.5, score: 20, energyJ: 100 })],
    );
    expect(validDnf.status).toBe('RANKED');
  });
});

// ============================================================================
// CF07 — Zero Wall-Clock / Render / Non-Deterministic Inputs in Core Packages
// ============================================================================
describe('CF07 — Zero wall-clock or render inputs in scoring, stateDigest, and core packages', () => {
  it('contains zero forbidden wall-clock, random, DOM, or Three.js references in packages/{tracks,telemetry,replay}/src', () => {
    const dirs = [
      path.join(REPO_ROOT, 'packages/tracks/src'),
      path.join(REPO_ROOT, 'packages/telemetry/src'),
      path.join(REPO_ROOT, 'packages/replay/src'),
    ];
    const forbiddenPatterns: Array<{ name: string; re: RegExp }> = [
      { name: 'Date.now', re: /\bDate\.now\s*\(/ },
      { name: 'new Date', re: /\bnew\s+Date\s*\(/ },
      { name: 'performance.now', re: /\bperformance\.now\s*\(/ },
      { name: 'Math.random', re: /\bMath\.random\s*\(/ },
      { name: 'requestAnimationFrame', re: /\brequestAnimationFrame\b/ },
      { name: 'window.', re: /\bwindow\./ },
      { name: 'document.', re: /\bdocument\./ },
      { name: 'three import', re: /from\s+['"]three['"]/ },
    ];

    const violations: string[] = [];
    for (const dir of dirs) {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'));
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const fullPath = path.join(dir, file);
        const content = fs.readFileSync(fullPath, 'utf8');
        const codeOnly = content
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/.*$/gm, '');
        for (const pat of forbiddenPatterns) {
          if (pat.re.test(codeOnly)) {
            violations.push(`${path.relative(REPO_ROOT, fullPath)} matches ${pat.name}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('produces identical score and stateDigest regardless of wall-clock Date.now', () => {
    const practice = createPractice01Course();
    const runOnce = () => {
      const adapter = createTypedFixturePhysicsAdapter({
        scenario: 'clean-finish',
        spawnSM: practice.course.startPose.spawnSM,
        spawnGroundYM: practice.course.startPose.groundYM,
        goalSM: 40,
        groundHeightAtS: (sM) => getTerrainGroundHeightM(practice.course.terrain, sM),
      });
      try {
        return runHeadlessSimulation({
          runId: 'cf07-clock-test',
          course: practice.course,
          courseHash: practice.courseHash,
          adapter,
          hashes: DEFAULT_HASHES,
        }).result;
      } finally {
        adapter.dispose();
      }
    };

    const origDateNow = Date.now;
    try {
      Date.now = () => 1_700_000_000_000;
      const r1 = runOnce();
      Date.now = () => 1_900_000_000_000;
      const r2 = runOnce();
      expect(r1.score).toBe(r2.score);
      expect(r1.stateDigest).toBe(r2.stateDigest);
      expect(r1.ticks).toBe(r2.ticks);
    } finally {
      Date.now = origDateNow;
    }
  });
});

// ============================================================================
// CF09 — Hash Sensitivity (Course, Catalog, Ruleset, Engine) & Cross-Ruleset Isolation
// ============================================================================
describe('CF09 — Hash sensitivity and cross-ruleset ranking isolation', () => {
  it('changes stateDigest whenever course, catalog, ruleset, or engine hash changes', () => {
    const practice = createPractice01Course();
    const altCourse = generateCompetitionCourseSet(1, buildCompetitionCourseFromParams).courses[0]!;

    const runWith = (
      courseBundle: { course: typeof practice.course; courseHash: string },
      hashes: HeadlessRunHashes,
      engineHashHex?: string,
    ) => {
      const adapter = createTypedFixturePhysicsAdapter({
        scenario: 'clean-finish',
        spawnSM: courseBundle.course.startPose.spawnSM,
        spawnGroundYM: courseBundle.course.startPose.groundYM,
        goalSM: 40,
        groundHeightAtS: (sM) => getTerrainGroundHeightM(courseBundle.course.terrain, sM),
        engineHashHex,
      });
      try {
        return runHeadlessSimulation({
          runId: 'cf09-hash-check',
          course: courseBundle.course,
          courseHash: courseBundle.courseHash,
          adapter,
          hashes,
        }).result;
      } finally {
        adapter.dispose();
      }
    };

    const base = runWith(practice, DEFAULT_HASHES);
    const diffCourse = runWith(altCourse, DEFAULT_HASHES);
    const diffCatalog = runWith(practice, { ...DEFAULT_HASHES, catalogHash: makeHex('cc') });
    const diffRuleset = runWith(practice, { ...DEFAULT_HASHES, rulesetHash: makeHex('dd') });
    const diffEngine = runWith(practice, DEFAULT_HASHES, makeHex('ee'));

    expect(diffCourse.courseHash).not.toBe(base.courseHash);
    expect(diffCourse.stateDigest).not.toBe(base.stateDigest);
    expect(diffCatalog.stateDigest).not.toBe(base.stateDigest);
    expect(diffRuleset.stateDigest).not.toBe(base.stateDigest);
    expect(diffEngine.stateDigest).not.toBe(base.stateDigest);
  });

  it('forbids mixing results from different rulesetHashes in evaluateTournamentEntry and rankTournamentEntries', () => {
    const courses = ['a', 'b', 'c', 'd', 'e'].map((c) => c.repeat(64));
    const rulesetA = TERRAIN_OPEN_1_RULESET_HASH;
    const rulesetB = makeHex('fe');

    const mixedEntry = evaluateTournamentEntry(
      'mixed-entry',
      courses,
      rulesetA,
      courses.map((h, i) =>
        makeRunResult({ courseHash: h, rulesetHash: i === 0 ? rulesetB : rulesetA }),
      ),
    );
    expect(mixedEntry.status).toBe('HELD');
    if (mixedEntry.status === 'HELD') {
      expect(mixedEntry.holdReasons).toContain('RULESET_MISMATCH');
      expect(mixedEntry.mismatchedRulesetCourseHashes).toEqual([courses[0]]);
    }

    const entryA = evaluateTournamentEntry(
      'entry-a',
      courses,
      rulesetA,
      courses.map((h) => makeRunResult({ courseHash: h, rulesetHash: rulesetA })),
    );
    const entryB = evaluateTournamentEntry(
      'entry-b',
      courses,
      rulesetB,
      courses.map((h) => makeRunResult({ courseHash: h, rulesetHash: rulesetB })),
    );
    expect(entryA.status).toBe('RANKED');
    expect(entryB.status).toBe('RANKED');
    expect(() => rankTournamentEntries([entryA, entryB])).toThrow(/CF09/);
  });
});

// ============================================================================
// CF10 — Replay Corruption, Overlap, Out-of-Range, Size Bomb & Score Independence
// ============================================================================
describe('CF10 — Replay integrity verification and official score independence', () => {
  function buildTwoChunkReplay(): Uint8Array {
    const recorder = new ReplayRecorder({
      physicsHash: makeHex('01'),
      rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
      catalogHash: CATALOG_HASH,
      engineHash: makeHex('02'),
      courseHash: makeHex('03'),
      simCoreHash: makeHex('04'),
      bodyCount: 1,
      continuousJointCount: 1,
      bodyMap: [{ bodyIndex: 0, rootPartId: 'chassis', parts: [] }],
      jointMap: [],
    });
    for (let i = 0; i < 70; i++) {
      recorder.recordSnapshot({
        tick: i * 4,
        posesF32: new Float32Array([0, 0.5, -i * 0.1, 0, 0, 0, 1]),
        continuousAnglesF64: new Float64Array([i * 0.25]),
      });
    }
    return recorder.finalize().bytes;
  }

  function recomputeFooterCrc(buf: Uint8Array, seekTableOffset: number, seekTableByteLength: number): void {
    const footerOffset = buf.length - REPLAY_V2_FOOTER_BYTES;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const crcInput = new Uint8Array(seekTableByteLength + 8);
    crcInput.set(buf.subarray(seekTableOffset, seekTableOffset + seekTableByteLength), 0);
    crcInput.set(buf.subarray(footerOffset, footerOffset + 8), seekTableByteLength);
    view.setUint32(footerOffset + 8, crc32(crcInput), true);
  }

  it('detects flipped bytes in header, chunk payload, seek table, footer, truncation, overlap, OOB offset, and size bomb', () => {
    const validBytes = buildTwoChunkReplay();
    const parsed = parseAndVerifyReplay(validBytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const idx = parsed.index;
    expect(idx.seekTable).toHaveLength(2);

    // 1. Flipped byte in header JSON
    const badHeader = new Uint8Array(validBytes);
    badHeader[idx.headerByteOffset + 5] = (badHeader[idx.headerByteOffset + 5] ?? 0) ^ 0xff;
    expect(parseAndVerifyReplay(badHeader).ok).toBe(false);

    // 2. Flipped byte in chunk 0 payload -> CHUNK_CRC_MISMATCH
    const badChunk = new Uint8Array(validBytes);
    badChunk[idx.seekTable[0]!.byteOffset + 2] = (badChunk[idx.seekTable[0]!.byteOffset + 2] ?? 0) ^ 0x55;
    const badChunkRes = parseAndVerifyReplay(badChunk);
    expect(badChunkRes.ok).toBe(false);
    if (!badChunkRes.ok) {
      expect(badChunkRes.error.code).toBe('CHUNK_CRC_MISMATCH');
    }

    // 3. Flipped byte in seek table -> FOOTER_CRC_MISMATCH
    const badSeek = new Uint8Array(validBytes);
    badSeek[idx.seekTableOffset + 8] = (badSeek[idx.seekTableOffset + 8] ?? 0) ^ 0x01;
    const badSeekRes = parseAndVerifyReplay(badSeek);
    expect(badSeekRes.ok).toBe(false);
    if (!badSeekRes.ok) {
      expect(badSeekRes.error.code).toBe('FOOTER_CRC_MISMATCH');
    }

    // 4. Flipped byte in footer magic -> INVALID_FOOTER_MAGIC
    const badFooter = new Uint8Array(validBytes);
    badFooter[badFooter.length - 1] = (badFooter[badFooter.length - 1] ?? 0) ^ 0x01;
    const badFooterRes = parseAndVerifyReplay(badFooter);
    expect(badFooterRes.ok).toBe(false);
    if (!badFooterRes.ok) {
      expect(badFooterRes.error.code).toBe('INVALID_FOOTER_MAGIC');
    }

    // 5. Truncated file
    const truncated = validBytes.subarray(0, validBytes.length - 10);
    expect(parseAndVerifyReplay(truncated).ok).toBe(false);
    expect(parseAndVerifyReplay(new Uint8Array(4)).ok).toBe(false);

    // 6. Overlapping chunk offsets (with valid recomputed footer CRC & chunk CRC) -> CHUNK_OVERLAP
    const overlapBuf = new Uint8Array(validBytes);
    const overlapView = new DataView(overlapBuf.buffer, overlapBuf.byteOffset, overlapBuf.byteLength);
    const entry1Off = idx.seekTableOffset + 4 + REPLAY_V2_SEEK_ENTRY_BYTES;
    const chunk0 = idx.seekTable[0]!;
    overlapView.setUint32(entry1Off + 8, chunk0.byteOffset, true);
    overlapView.setUint32(entry1Off + 12, chunk0.storedLength, true);
    overlapView.setUint32(entry1Off + 16, chunk0.rawLength, true);
    overlapView.setUint32(entry1Off + 20, chunk0.crc32, true);
    overlapView.setUint32(entry1Off + 24, chunk0.codecId, true);
    recomputeFooterCrc(overlapBuf, idx.seekTableOffset, idx.seekTableByteLength);
    const overlapRes = parseAndVerifyReplay(overlapBuf);
    expect(overlapRes.ok).toBe(false);
    if (!overlapRes.ok) {
      expect(overlapRes.error.code).toBe('CHUNK_OVERLAP');
    }

    // 7. Out-of-range chunk offset (with valid recomputed footer CRC) -> CHUNK_OUT_OF_BOUNDS
    const oobBuf = new Uint8Array(validBytes);
    const oobView = new DataView(oobBuf.buffer, oobBuf.byteOffset, oobBuf.byteLength);
    oobView.setUint32(entry1Off + 8, oobBuf.length + 1024, true);
    recomputeFooterCrc(oobBuf, idx.seekTableOffset, idx.seekTableByteLength);
    const oobRes = parseAndVerifyReplay(oobBuf);
    expect(oobRes.ok).toBe(false);
    if (!oobRes.ok) {
      expect(oobRes.error.code).toBe('CHUNK_OUT_OF_BOUNDS');
    }

    // 8. Decompressed size bomb (rawLength exceeds maxRawChunkBytes) -> CHUNK_RAW_SIZE_EXCEEDS_LIMIT
    const bombRes = parseAndVerifyReplay(validBytes, { maxRawChunkBytes: 64 });
    expect(bombRes.ok).toBe(false);
    if (!bombRes.ok) {
      expect(bombRes.error.code).toBe('CHUNK_RAW_SIZE_EXCEEDS_LIMIT');
    }
    expect(() => decodeReplayChunk(validBytes, idx, 0, { maxRawChunkBytes: 64 })).toThrow();
  });

  it('keeps official RunResult.score completely independent of missing or recorded replay', () => {
    const practice = createPractice01Course();
    const runReplayFlag = (recordReplay: boolean) => {
      const adapter = createTypedFixturePhysicsAdapter({
        scenario: 'clean-finish',
        spawnSM: practice.course.startPose.spawnSM,
        spawnGroundYM: practice.course.startPose.groundYM,
        goalSM: 40,
        groundHeightAtS: (sM) => getTerrainGroundHeightM(practice.course.terrain, sM),
      });
      try {
        return runHeadlessSimulation({
          runId: `cf10-replay-${String(recordReplay)}`,
          course: practice.course,
          courseHash: practice.courseHash,
          adapter,
          hashes: DEFAULT_HASHES,
          recordReplay,
        }).result;
      } finally {
        adapter.dispose();
      }
    };

    const withReplay = runReplayFlag(true);
    const withoutReplay = runReplayFlag(false);
    expect(withReplay.replayHash).toMatch(/^[0-9a-f]{64}$/);
    expect(withoutReplay.replayHash).toBeNull();
    expect(withReplay.score).toBe(withoutReplay.score);
    expect(withReplay.stateDigest).toBe(withoutReplay.stateDigest);
  });

  it('enforces 8-byte float64 alignment on both even and odd snapshots and rejects non-zero reservedZero/padding (MAJOR-2)', () => {
    for (const bodyCount of [1, 2, 3]) {
      const jointCount = 2;
      const bodyMap = Array.from({ length: bodyCount }, (_, b) => ({
        bodyIndex: b,
        rootPartId: `b${b}`,
        parts: [],
      }));
      const recorder = new ReplayRecorder(
        {
          physicsHash: makeHex('01'),
          rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
          catalogHash: CATALOG_HASH,
          engineHash: makeHex('02'),
          courseHash: makeHex('03'),
          simCoreHash: makeHex('04'),
          bodyCount,
          continuousJointCount: jointCount,
          bodyMap,
          jointMap: [],
        },
        { enableCompression: false },
      );

      for (let s = 0; s < 4; s++) {
        const poses = new Float32Array(bodyCount * 7);
        for (let b = 0; b < bodyCount; b++) {
          poses[b * 7 + 6] = 1;
        }
        recorder.recordSnapshot({
          tick: s * 4,
          posesF32: poses,
          continuousAnglesF64: new Float64Array([10.5 + s, -20.25 - s]),
        });
      }

      const encoded = recorder.finalize().bytes;
      const parsed = parseAndVerifyReplay(encoded);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      const entry = parsed.index.seekTable[0]!;
      const rawChunk = encoded.slice(entry.byteOffset, entry.byteOffset + entry.storedLength);
      const stride = computeSnapshotByteLength(bodyCount, jointCount);
      const poseBlockBytes = align8(4 + bodyCount * 28);
      expect(stride % 8).toBe(0);

      // Verify exact 8-byte alignment & zero-copy Float64Array read for BOTH even (0, 2) and odd (1, 3) snapshots
      for (let s = 0; s < 4; s++) {
        const angleOffset = REPLAY_V2_CHUNK_RAW_HEADER_BYTES + s * stride + poseBlockBytes;
        expect(angleOffset % 8).toBe(0);
        const f64View = new Float64Array(rawChunk.buffer, rawChunk.byteOffset + angleOffset, jointCount);
        expect(f64View[0]).toBe(10.5 + s);
        expect(f64View[1]).toBe(-20.25 - s);
      }

      // Helper to mutate a byte inside raw chunk 0, recompute chunk CRC & footer CRC, and assert CHUNK_PADDING_NON_ZERO
      const expectPaddingReject = (relOffset: number) => {
        const mutated = new Uint8Array(encoded);
        mutated[entry.byteOffset + relOffset] = 0x7f;
        const newCrc = crc32(mutated, entry.byteOffset, entry.storedLength);
        const view = new DataView(mutated.buffer, mutated.byteOffset, mutated.byteLength);
        const entryOff = parsed.index.seekTableOffset + 4;
        view.setUint32(entryOff + 20, newCrc, true);
        recomputeFooterCrc(mutated, parsed.index.seekTableOffset, parsed.index.seekTableByteLength);

        const reParsed = parseAndVerifyReplay(mutated);
        expect(reParsed.ok).toBe(true);
        if (!reParsed.ok) return;
        let caught: unknown = null;
        try {
          decodeReplayChunk(mutated, reParsed.index, 0);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ReplayChunkDecodeError);
        expect((caught as ReplayChunkDecodeError).code).toBe('CHUNK_PADDING_NON_ZERO');
      };

      // Non-zero reservedZero in chunk header (offset 4..7)
      expectPaddingReject(4);

      // Non-zero inter-snapshot padding (exists when 4 + bodyCount*28 is not a multiple of 8, e.g. bodyCount=2)
      const padBytes = poseBlockBytes - (4 + bodyCount * 28);
      if (padBytes > 0) {
        expectPaddingReject(REPLAY_V2_CHUNK_RAW_HEADER_BYTES + 4 + bodyCount * 28);
      }
    }
  });

  it('rejects bodyCount > 48, continuousJointCount > 47, >1 MiB RLE bomb, and forged lastRecordedTick (MAJOR-6)', () => {
    const validBytes = buildTwoChunkReplay();
    const parsed = parseAndVerifyReplay(validBytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const idx = parsed.index;

    const rebuildWithMutatedHeader = (mutate: (hdr: Record<string, unknown>) => void): Uint8Array => {
      const hdrObj = JSON.parse(
        new TextDecoder().decode(
          validBytes.subarray(idx.headerByteOffset, idx.headerByteOffset + idx.headerByteLength),
        ),
      ) as Record<string, unknown>;
      mutate(hdrObj);
      const newHdrBytes = new TextEncoder().encode(JSON.stringify(hdrObj));
      const delta = newHdrBytes.length - idx.headerByteLength;
      const chunkBytes = validBytes.subarray(
        idx.headerByteOffset + idx.headerByteLength,
        idx.seekTableOffset,
      );
      const newSeekTableOffset = REPLAY_V2_HEADER_PREFIX_BYTES + newHdrBytes.length + chunkBytes.length;
      const out = new Uint8Array(
        newSeekTableOffset + idx.seekTableByteLength + REPLAY_V2_FOOTER_BYTES,
      );
      out.set(validBytes.subarray(0, REPLAY_V2_HEADER_PREFIX_BYTES), 0);
      const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
      outView.setUint32(16, newHdrBytes.length, true);
      out.set(newHdrBytes, REPLAY_V2_HEADER_PREFIX_BYTES);
      out.set(chunkBytes, REPLAY_V2_HEADER_PREFIX_BYTES + newHdrBytes.length);

      // Copy seek table & adjust chunk offsets by delta
      out.set(
        validBytes.subarray(idx.seekTableOffset, idx.seekTableOffset + idx.seekTableByteLength),
        newSeekTableOffset,
      );
      for (let i = 0; i < idx.seekTable.length; i++) {
        const entryOff = newSeekTableOffset + 4 + i * REPLAY_V2_SEEK_ENTRY_BYTES;
        outView.setUint32(entryOff + 8, idx.seekTable[i]!.byteOffset + delta, true);
      }

      // Copy footer, update seekTableOffset, and recompute footer CRC32
      const footerOff = newSeekTableOffset + idx.seekTableByteLength;
      out.set(validBytes.subarray(validBytes.length - REPLAY_V2_FOOTER_BYTES), footerOff);
      outView.setUint32(footerOff, newSeekTableOffset, true);
      recomputeFooterCrc(out, newSeekTableOffset, idx.seekTableByteLength);
      return out;
    };

    // 1. bodyCount > 48 rejected
    const tooManyBodies = rebuildWithMutatedHeader((h) => {
      h.bodyCount = 49;
    });
    const resBodies = parseAndVerifyReplay(tooManyBodies);
    expect(resBodies.ok).toBe(false);
    if (!resBodies.ok) {
      expect(resBodies.error.code).toBe('HEADER_SCHEMA_INVALID');
    }

    // 2. continuousJointCount > 47 rejected
    const tooManyJoints = rebuildWithMutatedHeader((h) => {
      h.continuousJointCount = 48;
    });
    const resJoints = parseAndVerifyReplay(tooManyJoints);
    expect(resJoints.ok).toBe(false);
    if (!resJoints.ok) {
      expect(resJoints.error.code).toBe('HEADER_SCHEMA_INVALID');
    }

    // 3. Forged header.lastRecordedTick !== seekTable[last].endTick rejected
    const forgedTick = rebuildWithMutatedHeader((h) => {
      h.lastRecordedTick = idx.seekTable[idx.seekTable.length - 1]!.endTick + 4;
    });
    const resForgedTick = parseAndVerifyReplay(forgedTick);
    expect(resForgedTick.ok).toBe(false);
    if (!resForgedTick.ok) {
      expect(resForgedTick.error.code).toBe('HEADER_SCHEMA_INVALID');
    }

    // 4. Raw chunk > 1 MiB RLE decompression bomb rejected (even if tiny compressed payload)
    const bombRawLen = REPLAY_MAX_RAW_CHUNK_BYTES + 1024;
    const tinyRleBomb = compressRle(new Uint8Array(64));
    const hdrBytes = validBytes.subarray(idx.headerByteOffset, idx.headerByteOffset + idx.headerByteLength);
    const bombChunkOffset = REPLAY_V2_HEADER_PREFIX_BYTES + hdrBytes.length;
    const bombSeekOffset = bombChunkOffset + tinyRleBomb.length;
    const bombSeekLen = 4 + REPLAY_V2_SEEK_ENTRY_BYTES;
    const bombBuf = new Uint8Array(bombSeekOffset + bombSeekLen + REPLAY_V2_FOOTER_BYTES);
    const bombView = new DataView(bombBuf.buffer, bombBuf.byteOffset, bombBuf.byteLength);
    bombBuf.set(validBytes.subarray(0, REPLAY_V2_HEADER_PREFIX_BYTES), 0);
    bombView.setUint32(16, hdrBytes.length, true);
    bombBuf.set(hdrBytes, REPLAY_V2_HEADER_PREFIX_BYTES);
    bombBuf.set(tinyRleBomb, bombChunkOffset);
    bombView.setUint32(bombSeekOffset, 1, true);
    const e0 = bombSeekOffset + 4;
    bombView.setUint32(e0, 0, true); // startTick
    bombView.setUint32(e0 + 4, idx.header.lastRecordedTick ?? 0, true); // endTick
    bombView.setUint32(e0 + 8, bombChunkOffset, true);
    bombView.setUint32(e0 + 12, tinyRleBomb.length, true);
    bombView.setUint32(e0 + 16, bombRawLen, true); // > 1 MiB
    bombView.setUint32(e0 + 20, crc32(tinyRleBomb), true);
    bombView.setUint32(e0 + 24, REPLAY_CODEC_RLE, true);
    const bombFooterOff = bombSeekOffset + bombSeekLen;
    bombBuf.set(validBytes.subarray(validBytes.length - REPLAY_V2_FOOTER_BYTES), bombFooterOff);
    bombView.setUint32(bombFooterOff, bombSeekOffset, true);
    bombView.setUint32(bombFooterOff + 4, bombSeekLen, true);
    recomputeFooterCrc(bombBuf, bombSeekOffset, bombSeekLen);

    const resBomb = parseAndVerifyReplay(bombBuf);
    expect(resBomb.ok).toBe(false);
    if (!resBomb.ok) {
      expect(resBomb.error.code).toBe('CHUNK_RAW_SIZE_EXCEEDS_LIMIT');
    }
  });
});

// ============================================================================
// CF11 — Termination Reason Separation, Same-Tick Priority & Zero Fabricated Scores
// ============================================================================
describe('CF11 — Clean separation of all 8 termination reasons, priority order & null anomalous scores', () => {
  it('enforces exact Spec Section 9 same-tick priority order across all 8 reasons', () => {
    expect(TERMINATION_PRIORITY_ORDER).toEqual([
      'SIM_NUMERICAL_FAILURE',
      'VM_ERROR',
      'HOST_ABORT',
      'INVALID_DESIGN',
      'ENVELOPE_LIMIT',
      'OUT_OF_BOUNDS',
      'FINISHED',
      'TIME_LIMIT',
    ]);

    for (let i = 0; i < TERMINATION_PRIORITY_ORDER.length; i++) {
      for (let j = i + 1; j < TERMINATION_PRIORITY_ORDER.length; j++) {
        const hi = TERMINATION_PRIORITY_ORDER[i]!;
        const lo = TERMINATION_PRIORITY_ORDER[j]!;
        expect(selectHighestPriorityTerminationReason([lo, hi])).toBe(hi);
        expect(selectHighestPriorityTerminationReason([hi, lo])).toBe(hi);
      }
    }
  });

  it('produces exact termination reasons and strictly null scores for all anomalous runs', () => {
    const practice = createPractice01Course();
    const runScenario = (
      scenario: Parameters<typeof createTypedFixturePhysicsAdapter>[0]['scenario'],
      extra?: Partial<Parameters<typeof createTypedFixturePhysicsAdapter>[0]>,
      shouldAbort?: (phase: 0 | 1, tick: number) => boolean,
    ) => {
      const adapter = createTypedFixturePhysicsAdapter({
        scenario,
        spawnSM: practice.course.startPose.spawnSM,
        spawnGroundYM: practice.course.startPose.groundYM,
        goalSM: 40,
        groundHeightAtS: (sM) => getTerrainGroundHeightM(practice.course.terrain, sM),
        ...extra,
      });
      try {
        return runHeadlessSimulation({
          runId: `cf11-${scenario}`,
          course: practice.course,
          courseHash: practice.courseHash,
          adapter,
          hashes: DEFAULT_HASHES,
          shouldAbort,
        }).result;
      } finally {
        adapter.dispose();
      }
    };

    // 4 Normal competition reasons -> numeric score
    const finished = runScenario('clean-finish');
    expect(finished.reason).toBe('FINISHED');
    expect(typeof finished.score).toBe('number');
    expect(finished.score!).toBeGreaterThan(40);

    const timeLimit = runScenario('slow-finish', { speedMps: 0.05 });
    expect(timeLimit.reason).toBe('TIME_LIMIT');
    expect(typeof timeLimit.score).toBe('number');
    expect(timeLimit.score!).toBeLessThan(40);

    const oob = runScenario('fall-below-y');
    expect(oob.reason).toBe('OUT_OF_BOUNDS');
    expect(typeof oob.score).toBe('number');
    expect(oob.score!).toBeLessThan(40);

    const envAdapter = createSymmetricEnvelopeViolationAdapter(10);
    const envelope = runHeadlessSimulation({
      runId: 'cf11-envelope-limit',
      course: practice.course,
      courseHash: practice.courseHash,
      adapter: envAdapter,
      hashes: DEFAULT_HASHES,
    }).result;
    envAdapter.dispose();
    expect(envelope.reason).toBe('ENVELOPE_LIMIT');
    expect(typeof envelope.score).toBe('number');
    expect(envelope.score!).toBeLessThan(40);

    // 4 Anomalous reasons -> score MUST be strictly null (no silent or fabricated scores)
    const invalidDesign = runScenario('settling-drift-failure');
    expect(invalidDesign.reason).toBe('INVALID_DESIGN');
    expect(invalidDesign.score).toBeNull();

    const numFail = runScenario('numerical-failure');
    expect(numFail.reason).toBe('SIM_NUMERICAL_FAILURE');
    expect(numFail.score).toBeNull();

    const vmErr = runScenario('vm-error');
    expect(vmErr.reason).toBe('VM_ERROR');
    expect(vmErr.score).toBeNull();

    const hostAbort = runScenario('clean-finish', undefined, (phase, tick) => phase === 1 && tick === 10);
    expect(hostAbort.reason).toBe('HOST_ABORT');
    expect(hostAbort.score).toBeNull();

    // Direct scoring guard check for all anomalous reasons
    const anomalousReasons: TerminationReason[] = [
      'INVALID_DESIGN',
      'SIM_NUMERICAL_FAILURE',
      'VM_ERROR',
      'HOST_ABORT',
    ];
    for (const reason of anomalousReasons) {
      expect(
        computeCompetitionScore({ reason, progress: 1, ticks: 100, energyJ: 0, costCr: 0 }),
      ).toBeNull();
    }
  });

  it('handles actual NaN and Infinity body coordinates cleanly without crashing or leaking uncommitted ticks (BLOCKER-1)', () => {
    const practice = createPractice01Course();
    const emptyVm = createEmptyVmTag4Payload();

    const makeNanAdapter = (
      faultPhase: SimulationPhase,
      faultTick: number,
      badValue: number,
    ): P2PhysicsStepAdapter => {
      let s = 2.0;
      const mkBody = (sPos: number, xPos = 0): readonly BodyKinematicState[] => [
        {
          bodyIndex: 0,
          massKg: 18,
          position: [xPos, 0.35, -sPos],
          rotation: QUAT_IDENTITY,
          linvel: [0, 0, 0],
          angvel: [0, 0, 0],
          isSleeping: false,
        },
      ];
      const mkSub = (phase: SimulationPhase, tick: number, isSecondSubstep: boolean): SubstepOutcome => {
        const start = mkBody(s);
        const injectFault = phase === faultPhase && tick === faultTick && isSecondSubstep;
        if (phase === 1 && !injectFault) {
          s += 0.02;
        }
        const end = mkBody(s, injectFault ? badValue : 0);
        return {
          bodiesStart: start,
          bodiesEnd: end,
          jointsEnd: [],
          powerEnd: { batteryRemainingJ: 144000, cumulativeEnergyJ: 10, actuators: [] },
          vmTag4Payload: emptyVm,
          contactsEnd: [{ latchedContact: true, contactNow: true }],
          solverTrialCount: 1,
          contactAnomalies: 0,
          constraintAnomalies: 0,
          hasExternalContact: true,
          touchedStepCollider: false,
          landingPreRelSpeedMps: null,
          landingImpulseNs: null,
          numericalFailureReason: null,
          vmErrorReason: null,
        };
      };
      return {
        backendId: 'P3_TYPED_FIXTURE',
        isRealPhysics: false,
        engineHashHex: FIXTURE_ENGINE_HASH_HEX,
        simCoreHashHex: FIXTURE_SIM_CORE_HASH_HEX,
        colliders: [
          {
            colliderIndex: 0,
            bodyIndex: 0,
            localPosition: [0, 0, 0],
            localRotation: QUAT_IDENTITY,
            shape: { kind: 'box', halfExtents: [0.25, 0.2, 0.3] },
          },
        ],
        continuousJointIndices: [],
        massKg: 18,
        costCr: 400,
        getInitialBodies: () => mkBody(2.0),
        stepOuterTick: (phase, tick) => [mkSub(phase, tick, false), mkSub(phase, tick, true)],
        dispose: () => {},
      };
    };

    // Competition tick 5 produces NaN -> clean RunResult, committed ticks === 4, valid 64-hex stateDigest
    const compNanAdapter = makeNanAdapter(1, 5, Number.NaN);
    const compNanOut = runHeadlessSimulation({
      runId: 'blocker1-comp-nan',
      course: practice.course,
      courseHash: practice.courseHash,
      adapter: compNanAdapter,
      hashes: DEFAULT_HASHES,
    });
    compNanAdapter.dispose();
    expect(compNanOut.result.reason).toBe('SIM_NUMERICAL_FAILURE');
    expect(compNanOut.result.score).toBeNull();
    expect(compNanOut.result.ticks).toBe(4);
    expect(compNanOut.result.stateDigest).toMatch(/^[0-9a-f]{64}$/);

    // Competition tick 3 produces Infinity -> clean RunResult, committed ticks === 2, valid 64-hex stateDigest
    const compInfAdapter = makeNanAdapter(1, 3, Number.POSITIVE_INFINITY);
    const compInfOut = runHeadlessSimulation({
      runId: 'blocker1-comp-inf',
      course: practice.course,
      courseHash: practice.courseHash,
      adapter: compInfAdapter,
      hashes: DEFAULT_HASHES,
    });
    compInfAdapter.dispose();
    expect(compInfOut.result.reason).toBe('SIM_NUMERICAL_FAILURE');
    expect(compInfOut.result.score).toBeNull();
    expect(compInfOut.result.ticks).toBe(2);
    expect(compInfOut.result.stateDigest).toMatch(/^[0-9a-f]{64}$/);

    // Settling tick 1 produces NaN -> clean RunResult, committed ticks === 0, valid 64-hex stateDigest
    const settleNanAdapter = makeNanAdapter(0, 1, Number.NaN);
    const settleNanOut = runHeadlessSimulation({
      runId: 'blocker1-settle-nan',
      course: practice.course,
      courseHash: practice.courseHash,
      adapter: settleNanAdapter,
      hashes: DEFAULT_HASHES,
    });
    settleNanAdapter.dispose();
    expect(settleNanOut.result.reason).toBe('SIM_NUMERICAL_FAILURE');
    expect(settleNanOut.result.score).toBeNull();
    expect(settleNanOut.result.ticks).toBe(0);
    expect(settleNanOut.result.stateDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('matches terminationDetail to highest-priority winner and enforces settling residual velocity limits (MAJOR-7)', () => {
    const practice = createPractice01Course().course;
    const emptyVm = createEmptyVmTag4Payload();
    const colliders = [
      {
        colliderIndex: 0,
        bodyIndex: 0,
        localPosition: [0, 0, 0] as const,
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'box' as const, halfExtents: [0.2, 0.2, 0.2] as const },
      },
    ];

    // 1. Settling residual linear velocity > 0.05 m/s triggers INVALID_DESIGN
    const evalLin = new CourseRulesEvaluator(practice, colliders);
    const mkSettleSub = (linvel: Vec3, angvel: Vec3, extra?: Partial<SubstepOutcome>): SubstepOutcome => ({
      bodiesStart: [
        {
          bodyIndex: 0,
          massKg: 10,
          position: [0, 0.3, -2.0],
          rotation: QUAT_IDENTITY,
          linvel,
          angvel,
          isSleeping: false,
        },
      ],
      bodiesEnd: [
        {
          bodyIndex: 0,
          massKg: 10,
          position: [0, 0.3, -2.0],
          rotation: QUAT_IDENTITY,
          linvel,
          angvel,
          isSleeping: false,
        },
      ],
      jointsEnd: [],
      powerEnd: { batteryRemainingJ: 144000, cumulativeEnergyJ: 0, actuators: [] },
      vmTag4Payload: emptyVm,
      contactsEnd: [{ latchedContact: true, contactNow: true }],
      solverTrialCount: 1,
      contactAnomalies: 0,
      constraintAnomalies: 0,
      hasExternalContact: true,
      touchedStepCollider: false,
      landingPreRelSpeedMps: null,
      landingImpulseNs: null,
      numericalFailureReason: null,
      vmErrorReason: null,
      ...extra,
    });

    let lastLinRes = null;
    for (let t = 1; t <= practice.limits.settlingTicks; t++) {
      const v: Vec3 = t === practice.limits.settlingTicks ? [0, 0, -0.08] : [0, 0, 0];
      lastLinRes = evalLin.evaluateOuterTick(0, [mkSettleSub([0, 0, 0], [0, 0, 0]), mkSettleSub(v, [0, 0, 0])]);
    }
    expect(lastLinRes!.terminationReason).toBe('INVALID_DESIGN');
    expect(lastLinRes!.terminationDetail).toContain('residual linear velocity');

    // 2. Settling residual angular velocity > 0.1 rad/s triggers INVALID_DESIGN
    const evalAng = new CourseRulesEvaluator(practice, colliders);
    let lastAngRes = null;
    for (let t = 1; t <= practice.limits.settlingTicks; t++) {
      const w: Vec3 = t === practice.limits.settlingTicks ? [0, 0.25, 0] : [0, 0, 0];
      lastAngRes = evalAng.evaluateOuterTick(0, [mkSettleSub([0, 0, 0], [0, 0, 0]), mkSettleSub([0, 0, 0], w)]);
    }
    expect(lastAngRes!.terminationReason).toBe('INVALID_DESIGN');
    expect(lastAngRes!.terminationDetail).toContain('residual angular velocity');

    // 3. Same-tick priority: lower-priority INVALID_DESIGN (residual velocity) + higher-priority SIM_NUMERICAL_FAILURE
    //    or lower-priority OUT_OF_BOUNDS + higher-priority ENVELOPE_LIMIT -> terminationDetail matches winner!
    const evalPriority = new CourseRulesEvaluator(practice, colliders);
    let prioRes = null;
    for (let t = 1; t <= practice.limits.settlingTicks; t++) {
      const isLast = t === practice.limits.settlingTicks;
      // Trigger settling drift (INVALID_DESIGN, evaluated earlier) AND non-finite residual velocity (SIM_NUMERICAL_FAILURE)
      const baseSubEnd = mkSettleSub(
        isLast ? [Number.NaN, 0, 0] : [0, 0, 0],
        [0, 0, 0],
      );
      const subEnd: SubstepOutcome = isLast
        ? {
            ...baseSubEnd,
            bodiesEnd: [
              {
                ...baseSubEnd.bodiesEnd[0]!,
                position: [0.5, 0.3, -2.04], // drift > 0.05m -> INVALID_DESIGN; s=2.04 != spawnSM=2.0
              },
            ],
          }
        : baseSubEnd;
      prioRes = evalPriority.evaluateOuterTick(0, [mkSettleSub([0, 0, 0], [0, 0, 0]), subEnd]);
    }
    expect(prioRes!.terminationReason).toBe('SIM_NUMERICAL_FAILURE');
    expect(prioRes!.terminationDetail).toContain('Non-finite linear velocity');
    // MINOR-1: settling-end SIM_NUMERICAL_FAILURE must NOT mutate originM or maxProjectionM from spawnSM (2.0) to 2.04
    expect(evalPriority.getCourseProgressState().originM).toBe(practice.startPose.spawnSM);
    expect(evalPriority.getCourseProgressState().maxProjectionM).toBe(practice.startPose.spawnSM);
  });

  it('catches non-finite linvel, angvel, joint, and actuator fields cleanly without RangeError crash or Tag 6 mutation (Round 2 MAJOR-1 & MINOR-1)', () => {
    const practice = createPractice01Course();
    const emptyVm = createEmptyVmTag4Payload();
    const settlingTicks = practice.course.limits.settlingTicks;

    type FaultField = 'linvel' | 'angvel' | 'jointUnwrappedAngle' | 'actuatorActualCurrentA';

    const makeFieldFaultAdapter = (
      faultPhase: SimulationPhase,
      faultTick: number,
      field: FaultField,
      badValue: number,
    ): P2PhysicsStepAdapter => {
      let s = 2.0;
      let angle = 0;

      const mkBodies = (
        sPos: number,
        linvel: Vec3 = [0, 0, 0],
        angvel: Vec3 = [0, 0, 0],
      ): readonly BodyKinematicState[] => [
        {
          bodyIndex: 0,
          massKg: 18,
          position: [0, 0.35, -sPos],
          rotation: QUAT_IDENTITY,
          linvel,
          angvel,
          isSleeping: false,
        },
      ];

      const mkSub = (phase: SimulationPhase, tick: number, isSecondSubstep: boolean): SubstepOutcome => {
        const start = mkBodies(s);
        const inject = phase === faultPhase && tick === faultTick && isSecondSubstep;
        if (phase === 1 && !inject) {
          s += 0.02;
          angle += 0.1;
        }
        const linvel: Vec3 = inject && field === 'linvel' ? [0, badValue, 0] : [0, 0, 0];
        const angvel: Vec3 = inject && field === 'angvel' ? [0, 0, badValue] : [0, 0, 0];
        const unwrappedAngle = inject && field === 'jointUnwrappedAngle' ? badValue : angle;
        const actualCurrentA = inject && field === 'actuatorActualCurrentA' ? badValue : 1.5;

        return {
          bodiesStart: start,
          bodiesEnd: mkBodies(
            inject && phase === 0 && tick === settlingTicks ? s + 0.04 : s,
            linvel,
            angvel,
          ),
          jointsEnd: [
            {
              jointIndex: 0,
              positionOrAngle: 0.25,
              velocity: 0.5,
              unwrappedAngle,
            },
          ],
          powerEnd: {
            batteryRemainingJ: 144000,
            cumulativeEnergyJ: 10,
            actuators: [
              {
                command: 0.5,
                actualCurrentA,
                passiveBrake: 0,
              },
            ],
          },
          vmTag4Payload: emptyVm,
          contactsEnd: [{ latchedContact: true, contactNow: true }],
          solverTrialCount: 1,
          contactAnomalies: 0,
          constraintAnomalies: 0,
          hasExternalContact: true,
          touchedStepCollider: false,
          landingPreRelSpeedMps: null,
          landingImpulseNs: null,
          numericalFailureReason: null,
          vmErrorReason: null,
        };
      };

      return {
        backendId: 'P3_TYPED_FIXTURE',
        isRealPhysics: false,
        engineHashHex: FIXTURE_ENGINE_HASH_HEX,
        simCoreHashHex: FIXTURE_SIM_CORE_HASH_HEX,
        colliders: [
          {
            colliderIndex: 0,
            bodyIndex: 0,
            localPosition: [0, 0, 0],
            localRotation: QUAT_IDENTITY,
            shape: { kind: 'box', halfExtents: [0.25, 0.2, 0.3] },
          },
        ],
        continuousJointIndices: [0],
        massKg: 18,
        costCr: 400,
        getInitialBodies: () => mkBodies(2.0),
        stepOuterTick: (phase, tick) => [mkSub(phase, tick, false), mkSub(phase, tick, true)],
        dispose: () => {},
      };
    };

    const runCase = (
      runId: string,
      faultPhase: SimulationPhase,
      faultTick: number,
      field: FaultField,
      badValue: number,
    ) => {
      const adapter = makeFieldFaultAdapter(faultPhase, faultTick, field, badValue);
      try {
        return runHeadlessSimulation({
          runId,
          course: practice.course,
          courseHash: practice.courseHash,
          adapter,
          hashes: DEFAULT_HASHES,
          digestEveryTick: true,
        });
      } finally {
        adapter.dispose();
      }
    };

    // 1. linvel NaN during competition (tick 6 -> committed ticks === 5)
    const linComp = runCase('r2-linvel-comp-nan', 1, 6, 'linvel', Number.NaN);
    expect(linComp.result.reason).toBe('SIM_NUMERICAL_FAILURE');
    expect(linComp.result.score).toBeNull();
    expect(linComp.result.ticks).toBe(5);
    expect(linComp.result.stateDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(linComp.checkpointDigests.at(-1)).toEqual({
      phase: 1,
      tick: 5,
      stateDigest: linComp.result.stateDigest,
    });

    // 2. linvel Infinity mid-settling (tick 10 -> committed settling tick 9, competition ticks === 0)
    const linSettle = runCase('r2-linvel-settle-inf', 0, 10, 'linvel', Number.POSITIVE_INFINITY);
    expect(linSettle.result.reason).toBe('SIM_NUMERICAL_FAILURE');
    expect(linSettle.result.score).toBeNull();
    expect(linSettle.result.ticks).toBe(0);
    expect(linSettle.result.stateDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(linSettle.checkpointDigests.at(-1)).toEqual({
      phase: 0,
      tick: 9,
      stateDigest: linSettle.result.stateDigest,
    });

    // 3. angvel NaN during competition (tick 4 -> committed ticks === 3)
    const angComp = runCase('r2-angvel-comp-nan', 1, 4, 'angvel', Number.NaN);
    expect(angComp.result.reason).toBe('SIM_NUMERICAL_FAILURE');
    expect(angComp.result.score).toBeNull();
    expect(angComp.result.ticks).toBe(3);
    expect(angComp.result.stateDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(angComp.checkpointDigests.at(-1)).toEqual({
      phase: 1,
      tick: 3,
      stateDigest: angComp.result.stateDigest,
    });

    // 4. angvel Infinity on FINAL settling tick -> Tag 6 originM/maxProjectionM must remain 0
    //    (NOT mutated to comS = 2.0) and stateDigest must match prior committed settling tick exactly!
    const angFinalSettle = runCase(
      'r2-angvel-final-settle-inf',
      0,
      settlingTicks,
      'angvel',
      Number.NEGATIVE_INFINITY,
    );
    expect(angFinalSettle.result.reason).toBe('SIM_NUMERICAL_FAILURE');
    expect(angFinalSettle.result.score).toBeNull();
    expect(angFinalSettle.result.ticks).toBe(0);
    expect(angFinalSettle.result.stateDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(angFinalSettle.checkpointDigests.at(-1)).toEqual({
      phase: 0,
      tick: settlingTicks - 1,
      stateDigest: angFinalSettle.result.stateDigest,
    });

    const expectedPriorSettlingDigest = computeForgeStateDigest({
      physicsHashHex: DEFAULT_HASHES.physicsHash,
      rulesetHashHex: DEFAULT_HASHES.rulesetHash,
      catalogHashHex: DEFAULT_HASHES.catalogHash,
      engineHashHex: FIXTURE_ENGINE_HASH_HEX,
      courseHashHex: practice.courseHash,
      simCoreHashHex: FIXTURE_SIM_CORE_HASH_HEX,
      phase: 0,
      tick: settlingTicks - 1,
      bodies: [
        {
          bodyIndex: 0,
          massKg: 18,
          position: [0, 0.35, -2.0],
          rotation: QUAT_IDENTITY,
          linvel: [0, 0, 0],
          angvel: [0, 0, 0],
          isSleeping: false,
        },
      ],
      joints: [
        {
          jointIndex: 0,
          positionOrAngle: 0.25,
          velocity: 0.5,
          unwrappedAngle: 0,
        },
      ],
      power: {
        batteryRemainingJ: 144000,
        cumulativeEnergyJ: 10,
        actuators: [{ command: 0.5, actualCurrentA: 1.5, passiveBrake: 0 }],
      },
      vmTag4Payload: emptyVm,
      contacts: [{ latchedContact: true, contactNow: true }],
      courseProgress: {
        progressDistanceM: 0,
        originM: practice.course.startPose.spawnSM,
        maxProjectionM: practice.course.startPose.spawnSM,
        confirmedGateIndex: -1,
        pendingGate: false,
        outOfBoundsTicks: 0,
        envelopeViolated: false,
        terminationReason: 'SIM_NUMERICAL_FAILURE',
      },
      extensionBytes: new Uint8Array(0),
    });
    expect(angFinalSettle.result.stateDigest).toBe(expectedPriorSettlingDigest);

    // 5. jointsEnd[0].unwrappedAngle NaN during competition (tick 7 -> committed ticks === 6)
    const jointComp = runCase('r2-joint-comp-nan', 1, 7, 'jointUnwrappedAngle', Number.NaN);
    expect(jointComp.result.reason).toBe('SIM_NUMERICAL_FAILURE');
    expect(jointComp.result.score).toBeNull();
    expect(jointComp.result.ticks).toBe(6);
    expect(jointComp.result.stateDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(jointComp.checkpointDigests.at(-1)).toEqual({
      phase: 1,
      tick: 6,
      stateDigest: jointComp.result.stateDigest,
    });

    // 6. powerEnd.actuators[0].actualCurrentA Infinity during competition (tick 8 -> committed ticks === 7)
    const actuatorComp = runCase(
      'r2-actuator-comp-inf',
      1,
      8,
      'actuatorActualCurrentA',
      Number.POSITIVE_INFINITY,
    );
    expect(actuatorComp.result.reason).toBe('SIM_NUMERICAL_FAILURE');
    expect(actuatorComp.result.score).toBeNull();
    expect(actuatorComp.result.ticks).toBe(7);
    expect(actuatorComp.result.stateDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(actuatorComp.checkpointDigests.at(-1)).toEqual({
      phase: 1,
      tick: 7,
      stateDigest: actuatorComp.result.stateDigest,
    });
  });

  it('catches non-finite and zero-norm body.rotation on collider-less bodies as clean SIM_NUMERICAL_FAILURE (Round 4 F-01)', () => {
    const practice = createPractice01Course();
    const emptyVm = createEmptyVmTag4Payload();

    const makeTwoBodyColliderlessFaultAdapter = (
      badRotation: ReadonlyQuat,
      faultTick = 4,
    ): P2PhysicsStepAdapter => {
      let s = 2.0;
      const mkBodies = (sPos: number, body1Rot: ReadonlyQuat): readonly BodyKinematicState[] => [
        {
          bodyIndex: 0,
          massKg: 10,
          position: [0, 0.35, -sPos],
          rotation: QUAT_IDENTITY,
          linvel: [0, 0, 0],
          angvel: [0, 0, 0],
          isSleeping: false,
        },
        {
          bodyIndex: 1,
          massKg: 5,
          position: [0, 0.55, -sPos],
          rotation: body1Rot,
          linvel: [0, 0, 0],
          angvel: [0, 0, 0],
          isSleeping: false,
        },
      ];

      const mkSub = (phase: SimulationPhase, tick: number, isSecond: boolean): SubstepOutcome => {
        const start = mkBodies(s, QUAT_IDENTITY);
        const inject = phase === 1 && tick === faultTick && isSecond;
        if (phase === 1 && !inject) {
          s += 0.02;
        }
        const end = mkBodies(s, inject ? badRotation : QUAT_IDENTITY);
        return {
          bodiesStart: start,
          bodiesEnd: end,
          jointsEnd: [],
          powerEnd: { batteryRemainingJ: 144000, cumulativeEnergyJ: 10, actuators: [] },
          vmTag4Payload: emptyVm,
          contactsEnd: [{ latchedContact: true, contactNow: true }],
          solverTrialCount: 1,
          contactAnomalies: 0,
          constraintAnomalies: 0,
          hasExternalContact: true,
          touchedStepCollider: false,
          landingPreRelSpeedMps: null,
          landingImpulseNs: null,
          numericalFailureReason: null,
          vmErrorReason: null,
        };
      };

      return {
        backendId: 'P3_TYPED_FIXTURE',
        isRealPhysics: false,
        engineHashHex: FIXTURE_ENGINE_HASH_HEX,
        simCoreHashHex: FIXTURE_SIM_CORE_HASH_HEX,
        // Only body 0 has a collider; body 1 is collider-less.
        colliders: [
          {
            colliderIndex: 0,
            bodyIndex: 0,
            localPosition: [0, 0, 0],
            localRotation: QUAT_IDENTITY,
            shape: { kind: 'box', halfExtents: [0.25, 0.2, 0.3] },
          },
        ],
        continuousJointIndices: [],
        massKg: 15,
        costCr: 400,
        getInitialBodies: () => mkBodies(2.0, QUAT_IDENTITY),
        stepOuterTick: (phase, tick) => [mkSub(phase, tick, false), mkSub(phase, tick, true)],
        dispose: () => {},
      };
    };

    for (const [label, badRot] of [
      ['nan-quat', [Number.NaN, 0, 0, 1] as const],
      ['zero-norm-quat', [0, 0, 0, 0] as const],
    ] as const) {
      const adapter = makeTwoBodyColliderlessFaultAdapter(badRot, 4);
      try {
        const out = runHeadlessSimulation({
          runId: `r4-f01-${label}`,
          course: practice.course,
          courseHash: practice.courseHash,
          adapter,
          hashes: DEFAULT_HASHES,
          digestEveryTick: true,
        });
        expect(out.result.reason, label).toBe('SIM_NUMERICAL_FAILURE');
        expect(out.result.score, label).toBeNull();
        expect(out.result.ticks, label).toBe(3);
        expect(out.result.stateDigest, label).toMatch(/^[0-9a-f]{64}$/);
      } finally {
        adapter.dispose();
      }
    }
  });
});

// ============================================================================
// CF12 — Fixed Course Seed Rejection
// ============================================================================
describe('CF12 — Fixed course execution strictly rejects seed arguments', () => {
  it('throws FixedCourseSeedError and rejects seed on fixed practice and LAB runs', () => {
    expect(() => assertFixedCourseHasNoSeed({ courseId: 'practice-01', seed: 1 })).toThrow(
      FixedCourseSeedError,
    );
    expect(() => assertFixedCourseHasNoSeed({ courseId: 'lab-flat', seed: 0 })).toThrow(
      FixedCourseSeedError,
    );
    expect(() => assertFixedCourseHasNoSeed({ courseId: 'practice-01' })).not.toThrow();
    expect(() => assertFixedCourseHasNoSeed({ courseId: 'practice-01', seed: undefined })).not.toThrow();

    const practice = createPractice01Course();
    const labFlat = createLabCourse('lab-flat');

    const runPracticeWithSeed = handleP3Run({
      type: 'p3_run',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'cf12-practice',
      course: practice.course,
      courseHash: practice.courseHash,
      seed: 123,
    });
    expect(runPracticeWithSeed.status).toBe('INVALID_INPUT');
    expect(runPracticeWithSeed.result).toBeNull();
    expect(runPracticeWithSeed.error).toContain('must not receive a seed');

    const genLabWithSeed = handleP3GenerateCourse({
      type: 'p3_generate_course',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: null,
      mode: 'lab',
      labCourseId: labFlat.course.id as 'lab-flat',
      seed: 99,
    });
    expect(genLabWithSeed.status).toBe('INVALID_INPUT');
    expect(genLabWithSeed.error).toContain('must not receive a seed');
  });
});

// ============================================================================
// CF13 — SnapshotInterpolator (30Hz -> 60/120FPS, Continuous Hinges, Seek/Gap, Float64 Alignment)
// ============================================================================
describe('CF13 — SnapshotInterpolator 30Hz->60/120FPS, continuous hinge twist, seek/gap & alignment', () => {
  it('performs shortest-path slerp (dot < 0 sign flip and dot > 0.9995 nlerp) and exact alpha=0/1 endpoints', () => {
    const qa: Quat = [0, 0, 0, 1];
    const qbAntipodal: Quat = [0, -Math.sin(0.1), 0, -Math.cos(0.1)];
    const mid = slerpShortestQuat(qa, qbAntipodal, 0.5);
    const expectedMid = rotAxisAngle([0, 1, 0], 0.1);
    expect(quatAngularDistanceRad(mid, expectedMid)).toBeLessThan(1e-7);

    // Very close quaternions (dot > 0.9995 -> nlerp path)
    const qbClose = rotAxisAngle([0, 1, 0], 0.01);
    const midClose = slerpShortestQuat(qa, qbClose, 0.5);
    expect(quatAngularDistanceRad(midClose, rotAxisAngle([0, 1, 0], 0.005))).toBeLessThan(1e-6);

    // Exact endpoints (acos near 1 has sqrt(eps) ~ 3e-8 floor; check componentwise + angular)
    const end0 = slerpShortestQuat(qa, qbAntipodal, 0);
    const end1 = slerpShortestQuat(qa, qbAntipodal, 1);
    expect(quatAngularDistanceRad(end0, qa)).toBeLessThan(1e-7);
    expect(quatAngularDistanceRad(end1, qbAntipodal)).toBeLessThan(1e-7);
    for (let k = 0; k < 4; k++) {
      expect(end0[k]).toBeCloseTo(qa[k]!, 12);
      expect(end1[k]).toBeCloseTo(qbAntipodal[k]!, 12);
    }
  });

  it('reconstructs continuous hinge twist across ±240°, ±400°, ±1200°, direction reversal, and parent high-speed rotation', () => {
    const jointMap: ReplayJointMapEntry[] = [
      {
        jointIndex: 0,
        jointId: 'wheel0',
        parentBodyIndex: 0,
        childBodyIndex: 1,
        anchorA: [0.35, -0.1, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        bindFrameA: QUAT_IDENTITY,
        bindFrameB: QUAT_IDENTITY,
        treeOrder: 0,
      },
    ];

    const buildPair = (
      parentRotA: ReadonlyQuat,
      parentRotB: ReadonlyQuat,
      thetaA: number,
      thetaB: number,
    ): [ReplaySnapshotFrame, ReplaySnapshotFrame] => {
      const pPosA: Vec3 = [0, 0.5, -1.0];
      const pPosB: Vec3 = [0.4, 0.5, -1.8];
      const ja = composeTransform(pPosA, parentRotA, [0.35, -0.1, 0], QUAT_IDENTITY);
      const cA = composeTransform(ja.pos, ja.rot, [0, 0, 0], rotAxisAngle([1, 0, 0], thetaA));
      const jb = composeTransform(pPosB, parentRotB, [0.35, -0.1, 0], QUAT_IDENTITY);
      const cB = composeTransform(jb.pos, jb.rot, [0, 0, 0], rotAxisAngle([1, 0, 0], thetaB));
      return [
        {
          tick: 100,
          posesF32: new Float32Array([...pPosA, ...parentRotA, ...cA.pos, ...cA.rot]),
          continuousAnglesF64: new Float64Array([thetaA]),
        },
        {
          tick: 104,
          posesF32: new Float32Array([...pPosB, ...parentRotB, ...cB.pos, ...cB.rot]),
          continuousAnglesF64: new Float64Array([thetaB]),
        },
      ];
    };

    for (const deg of [240, -240, 400, -400, 1200, -1200]) {
      const thetaA = 0;
      const thetaB = (deg * Math.PI) / 180;
      const parentRotA = rotAxisAngle([0, 1, 0], 0.1);
      const parentRotB = rotAxisAngle([0, 1, 0], 0.9);
      const [snapA, snapB] = buildPair(parentRotA, parentRotB, thetaA, thetaB);

      const res0 = interpolateSnapshots(snapA, snapB, 0, jointMap);
      const res1 = interpolateSnapshots(snapA, snapB, 1, jointMap);
      for (let k = 0; k < 3; k++) {
        expect(Math.abs(res0.posesF32[7 + k]! - snapA.posesF32[7 + k]!)).toBeLessThan(1e-5);
        expect(Math.abs(res1.posesF32[7 + k]! - snapB.posesF32[7 + k]!)).toBeLessThan(1e-5);
      }
      expect(
        quatAngularDistanceRad(
          [res0.posesF32[10]!, res0.posesF32[11]!, res0.posesF32[12]!, res0.posesF32[13]!],
          [snapA.posesF32[10]!, snapA.posesF32[11]!, snapA.posesF32[12]!, snapA.posesF32[13]!],
        ),
      ).toBeLessThan(1e-5);
      expect(
        quatAngularDistanceRad(
          [res1.posesF32[10]!, res1.posesF32[11]!, res1.posesF32[12]!, res1.posesF32[13]!],
          [snapB.posesF32[10]!, snapB.posesF32[11]!, snapB.posesF32[12]!, snapB.posesF32[13]!],
        ),
      ).toBeLessThan(1e-5);

      const steps = 48;
      let prevQ: Quat = [res0.posesF32[10]!, res0.posesF32[11]!, res0.posesF32[12]!, res0.posesF32[13]!];
      let accumRad = 0;
      for (let s = 1; s <= steps; s++) {
        const res = interpolateSnapshots(snapA, snapB, s / steps, jointMap);
        const curQ: Quat = [res.posesF32[10]!, res.posesF32[11]!, res.posesF32[12]!, res.posesF32[13]!];
        const stepAng = quatAngularDistanceRad(prevQ, curQ);
        expect(stepAng).toBeLessThan(Math.PI / 2);
        accumRad += stepAng;
        prevQ = curQ;
      }
      expect(accumRad).toBeGreaterThan(Math.abs(thetaB - thetaA) * 0.85);
    }

    // Direction reversal across 3 consecutive snapshots: +300° then -250°
    const interp = new SnapshotInterpolator(jointMap);
    const [s0, s1] = buildPair(QUAT_IDENTITY, QUAT_IDENTITY, 0, (300 * Math.PI) / 180);
    const [, s2] = buildPair(QUAT_IDENTITY, QUAT_IDENTITY, (300 * Math.PI) / 180, (50 * Math.PI) / 180);
    const s2Ticked: ReplaySnapshotFrame = { ...s2, tick: 108 };
    interp.pushSnapshot(s0);
    interp.pushSnapshot(s1);
    const fwdMid = interp.interpolate(102)!;
    expect(fwdMid.continuousAnglesF64[0]).toBeCloseTo((150 * Math.PI) / 180, 10);
    interp.pushSnapshot(s2Ticked);
    const revMid = interp.interpolate(106)!;
    expect(revMid.continuousAnglesF64[0]).toBeCloseTo((175 * Math.PI) / 180, 10);
  });

  it('handles seek reset, >12-tick gap reset, no extrapolation beyond latest tick, and float64 alignment', () => {
    const interp = new SnapshotInterpolator();
    const mkFrame = (tick: number, z: number, ang: number): ReplaySnapshotFrame => ({
      tick,
      posesF32: new Float32Array([0, 0.5, z, 0, 0, 0, 1]),
      continuousAnglesF64: new Float64Array([ang]),
    });

    expect(interp.pushSnapshot(mkFrame(0, -1, 0), { runId: 'run-a' }).resetOccurred).toBe(true);
    expect(interp.pushSnapshot(mkFrame(4, -2, 1), { runId: 'run-a' }).resetOccurred).toBe(false);

    // No extrapolation beyond snapB.tick (tick 4)
    const clampedFuture = interp.interpolate(20)!;
    expect(clampedFuture.alpha).toBe(1);
    expect(clampedFuture.renderTick).toBe(4);
    expect(clampedFuture.posesF32[2]).toBeCloseTo(-2, 6);

    // >12-tick gap resets history (tick 4 -> tick 20, gap=16 > 12)
    const gapOutcome = interp.pushSnapshot(mkFrame(20, -10, 5), { runId: 'run-a' });
    expect(gapOutcome.resetOccurred).toBe(true);
    expect(interp.getWindow().snapA).toBeNull();
    expect(interp.interpolate(18)!.posesF32[2]).toBeCloseTo(-10, 6);

    // Explicit seek resets history
    interp.pushSnapshot(mkFrame(24, -12, 6), { runId: 'run-a' });
    expect(interp.getWindow().snapA).not.toBeNull();
    const seekOutcome = interp.pushSnapshot(mkFrame(28, -14, 7), { runId: 'run-a', seek: true });
    expect(seekOutcome.resetOccurred).toBe(true);
    expect(interp.getWindow().snapA).toBeNull();

    // Backward seek without flag resets history
    interp.pushSnapshot(mkFrame(32, -16, 8), { runId: 'run-a' });
    const backSeek = interp.pushSnapshot(mkFrame(8, -4, 2), { runId: 'run-a' });
    expect(backSeek.resetOccurred).toBe(true);

    // Float64 alignment verification for odd and even bodyCounts (0..48)
    // Snapshot layout: align8(4B tick + bodyCount * 28B poses) + continuousJointCount * 8B
    for (let bodyCount = 0; bodyCount <= 48; bodyCount++) {
      const f64Offset = align8(4 + bodyCount * 28);
      expect(f64Offset % 8).toBe(0);
      expect(f64Offset).toBeGreaterThanOrEqual(4 + bodyCount * 28);
      expect(computeSnapshotByteLength(bodyCount, 3)).toBe(f64Offset + 24);
      const ab = new ArrayBuffer(computeSnapshotByteLength(bodyCount, 3));
      const f64View = new Float64Array(ab, f64Offset, 3);
      f64View[0] = 123.456;
      expect(f64View[0]).toBe(123.456);
    }
  });

  it('interpolates limitedHinge and slider joints in parent-relative space under fast parent rotation (MINOR-2)', () => {
    const parentPosA: Vec3 = [0, 0.5, 0];
    const parentPosB: Vec3 = [0, 0.5, 0];
    const parentRotA = QUAT_IDENTITY;
    const parentRotB = rotAxisAngle([0, 1, 0], (120 * Math.PI) / 180); // 120 deg fast parent yaw

    // Child 1 (limitedHinge): fixed local offset [1, 0, 0], local hinge rotates +30 deg around Z
    const localHingePos: Vec3 = [1.0, 0, 0];
    const localHingeRotA = QUAT_IDENTITY;
    const localHingeRotB = rotAxisAngle([0, 0, 1], (30 * Math.PI) / 180);
    const child1A = composeTransform(parentPosA, parentRotA, localHingePos, localHingeRotA);
    const child1B = composeTransform(parentPosB, parentRotB, localHingePos, localHingeRotB);

    // Child 2 (slider): slides along parent local +X from [0.5, 0, 0] to [1.5, 0, 0]
    const child2A = composeTransform(parentPosA, parentRotA, [0.5, 0, 0], QUAT_IDENTITY);
    const child2B = composeTransform(parentPosB, parentRotB, [1.5, 0, 0], QUAT_IDENTITY);

    const snapA: ReplaySnapshotFrame = {
      tick: 0,
      posesF32: new Float32Array([
        ...parentPosA, ...parentRotA,
        ...child1A.pos, ...child1A.rot,
        ...child2A.pos, ...child2A.rot,
      ]),
      continuousAnglesF64: new Float64Array(0),
    };
    const snapB: ReplaySnapshotFrame = {
      tick: 4,
      posesF32: new Float32Array([
        ...parentPosB, ...parentRotB,
        ...child1B.pos, ...child1B.rot,
        ...child2B.pos, ...child2B.rot,
      ]),
      continuousAnglesF64: new Float64Array(0),
    };

    const jointMap: ReplayJointMapEntry[] = [
      {
        jointIndex: 0,
        jointId: 'arm-hinge',
        jointKind: 'limitedHinge',
        parentBodyIndex: 0,
        childBodyIndex: 1,
        anchorA: [1.0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [0, 0, 1],
        axisB: [0, 0, 1],
        bindFrameA: QUAT_IDENTITY,
        bindFrameB: QUAT_IDENTITY,
        treeOrder: 0,
      },
      {
        jointIndex: 1,
        jointId: 'boom-slider',
        jointKind: 'slider',
        parentBodyIndex: 0,
        childBodyIndex: 2,
        anchorA: [0.5, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        bindFrameA: QUAT_IDENTITY,
        bindFrameB: QUAT_IDENTITY,
        treeOrder: 1,
      },
    ];

    const mid = interpolateSnapshots(snapA, snapB, 0.5, jointMap);
    const expectedParentMidRot = rotAxisAngle([0, 1, 0], (60 * Math.PI) / 180);

    // Child 1 (limitedHinge): must stay at radius 1.0 along parent's 60-deg rotated +X axis (world lerp would shrink to 0.5!)
    const expectedChild1 = composeTransform(
      parentPosA,
      expectedParentMidRot,
      [1.0, 0, 0],
      rotAxisAngle([0, 0, 1], (15 * Math.PI) / 180),
    );
    const c1Pos: Vec3 = [mid.posesF32[7]!, mid.posesF32[8]!, mid.posesF32[9]!];
    const c1Radius = Math.hypot(c1Pos[0] - parentPosA[0], c1Pos[2] - parentPosA[2]);
    expect(c1Radius).toBeCloseTo(1.0, 5);
    expect(c1Pos[0]).toBeCloseTo(expectedChild1.pos[0], 5);
    expect(c1Pos[2]).toBeCloseTo(expectedChild1.pos[2], 5);
    expect(
      quatAngularDistanceRad(
        [mid.posesF32[10]!, mid.posesF32[11]!, mid.posesF32[12]!, mid.posesF32[13]!],
        expectedChild1.rot,
      ),
    ).toBeLessThan(1e-5);

    // Child 2 (slider): must be at radius 1.0 (midpoint of 0.5..1.5) along parent's 60-deg rotated +X axis
    const expectedChild2 = composeTransform(
      parentPosA,
      expectedParentMidRot,
      [1.0, 0, 0],
      QUAT_IDENTITY,
    );
    const c2Pos: Vec3 = [mid.posesF32[14]!, mid.posesF32[15]!, mid.posesF32[16]!];
    const c2Radius = Math.hypot(c2Pos[0] - parentPosA[0], c2Pos[2] - parentPosA[2]);
    expect(c2Radius).toBeCloseTo(1.0, 5);
    expect(c2Pos[0]).toBeCloseTo(expectedChild2.pos[0], 5);
    expect(c2Pos[2]).toBeCloseTo(expectedChild2.pos[2], 5);
    expect(
      quatAngularDistanceRad(
        [mid.posesF32[17]!, mid.posesF32[18]!, mid.posesF32[19]!, mid.posesF32[20]!],
        expectedChild2.rot,
      ),
    ).toBeLessThan(1e-5);
  });

  it('guards NaN alpha in interpolateSnapshots and slerpShortestQuat without throwing (Round 4 F-05)', () => {
    const snapA: ReplaySnapshotFrame = {
      tick: 10,
      posesF32: new Float32Array([0, 0.5, -1.0, 0, 0, 0, 1]),
      continuousAnglesF64: new Float64Array([0.5]),
    };
    const snapB: ReplaySnapshotFrame = {
      tick: 14,
      posesF32: new Float32Array([2, 0.5, -3.0, 0, Math.sin(0.3), 0, Math.cos(0.3)]),
      continuousAnglesF64: new Float64Array([1.5]),
    };
    const res = interpolateSnapshots(snapA, snapB, Number.NaN, []);
    expect(res.alpha).toBe(0);
    for (let i = 0; i < res.posesF32.length; i++) {
      expect(Number.isFinite(res.posesF32[i]!)).toBe(true);
    }
    expect(Number.isFinite(res.continuousAnglesF64[0]!)).toBe(true);

    const qRes = slerpShortestQuat(QUAT_IDENTITY, rotAxisAngle([0, 1, 0], 0.5), Number.NaN);
    expect(qRes.every((c) => Number.isFinite(c))).toBe(true);
    expect(quatAngularDistanceRad(qRes, QUAT_IDENTITY)).toBeLessThan(1e-7);
  });
});
