/**
 * FORGE ARENA — Pure Deterministic Headless Simulation Runner
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 8.1-8.4, 9.1, 9.2, CF03, CF07, CF11.
 *
 * Pure deterministic loop:
 * - ZERO DOM, ZERO Three.js, ZERO Node builtins, ZERO wall-clock time,
 *   ZERO non-deterministic PRNG, ZERO JS trig transcendentals.
 */

import {
  canonicalizeQuatSignOnly,
  normalizeZero,
  QUAT_IDENTITY,
} from '@forge-arena/math';
import {
  ReplayRecorder,
  type ReplayBodyMapEntry,
  type ReplayEncodeResult,
  type ReplayJointMapEntry,
  type ReplaySnapshotFrame,
} from '@forge-arena/replay';
import type { CourseJson } from '@forge-arena/tracks';
import { CourseRulesEvaluator } from './rules-evaluator';
import { computeCompetitionScore, PROVISIONAL_SCORING_CONFIG_V1 } from './scoring';
import { computeForgeStateDigest, createEmptyVmTag4Payload } from './state-digest';
import type {
  BodyKinematicState,
  ContactLatchState,
  ForgeStateSnapshot,
  JointKinematicState,
  P2PhysicsStepAdapter,
  PowerStateSnapshot,
  RunResult,
  ScoringConfig,
  SimulationPhase,
  TelemetrySample,
  TerminationReason,
} from './types';

export const DEFAULT_DIGEST_INTERVAL_TICKS = 120 as const;
export const DEFAULT_REPLAY_INTERVAL_TICKS = 4 as const; // 120Hz / 4 = 30Hz
export const DEFAULT_TELEMETRY_INTERVAL_TICKS = 12 as const; // 120Hz / 12 = 10Hz

export interface HeadlessRunHashes {
  readonly rawMachineHash: string;
  readonly machineHash: string;
  readonly physicsHash: string;
  readonly rulesetHash: string;
  readonly catalogHash: string;
}

export interface CheckpointDigestEntry {
  readonly phase: SimulationPhase;
  readonly tick: number;
  readonly stateDigest: string;
}

/**
 * Isolated observer snapshot passed to `onSnapshot` for 30/60/120FPS / pause / resume
 * invariance testing (CF03). Always freshly allocated so observer mutation cannot affect
 * simulation state, stateDigest, or score.
 */
export interface HeadlessRenderSnapshot {
  readonly phase: SimulationPhase;
  readonly tick: number;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly posesF32: Float32Array;
  readonly continuousAnglesF64: Float64Array;
}

export interface HeadlessSimulationParams {
  readonly runId: string;
  readonly course: CourseJson;
  readonly courseHash: string;
  readonly adapter: P2PhysicsStepAdapter;
  readonly hashes: HeadlessRunHashes;
  readonly scoringConfig?: ScoringConfig;
  /** When true, compute stateDigest on every committed tick (CF01/CF02). Default false (every 120 ticks + final). */
  readonly digestEveryTick?: boolean;
  /** Interval for periodic stateDigest checkpoints when digestEveryTick is false (default 120). */
  readonly digestIntervalTicks?: number;
  /** When true, record 30Hz Replay v2 snapshots (tick 0 + every 4 outer ticks + final tick). */
  readonly recordReplay?: boolean;
  /** Optional body map metadata for Replay v2 header. */
  readonly replayBodyMap?: readonly ReplayBodyMapEntry[];
  /** Optional continuous joint map metadata for Replay v2 header. */
  readonly replayJointMap?: readonly ReplayJointMapEntry[];
  /** Optional Replay v2 byte cap override (default 32 MiB inside ReplayRecorder). */
  readonly replayMaxBytes?: number;
  /** When true, emit TelemetrySample every telemetryIntervalTicks (default 12 = 10Hz) + final tick. */
  readonly recordTelemetry?: boolean;
  readonly onTelemetry?: (sample: TelemetrySample) => void;
  readonly maxCompetitionTicks?: number;
  /** Telemetry emission cadence in outer ticks (default 12 = 10Hz). */
  readonly telemetryIntervalTicks?: number;
  /** Optional observer callback for CF03 render-rate / pause / resume invariance tests. */
  readonly onSnapshot?: (snapshot: HeadlessRenderSnapshot) => void;
  /** Cadence in outer ticks for invoking `onSnapshot` (e.g. 4=30FPS, 2=60FPS, 1=120FPS). Default 1. */
  readonly snapshotEveryNTicks?: number;
  /** Optional deterministic host-abort predicate for CF11 testing. */
  readonly shouldAbort?: (phase: SimulationPhase, tick: number) => boolean;
  /** Optional Tag 7 extension state bytes (default empty). */
  readonly extensionBytes?: Uint8Array;
}

export interface HeadlessSimulationOutput {
  readonly result: RunResult;
  readonly replay: ReplayEncodeResult | null;
  readonly checkpointDigests: readonly CheckpointDigestEntry[];
  readonly telemetry: readonly TelemetrySample[];
}

function buildDefaultBodyMap(bodies: readonly BodyKinematicState[]): readonly ReplayBodyMapEntry[] {
  return bodies.map((b) => ({
    bodyIndex: b.bodyIndex,
    rootPartId: `body_${b.bodyIndex}`,
    parts: [
      {
        partId: `body_${b.bodyIndex}`,
        localPos: [0, 0, 0],
        localQuat: QUAT_IDENTITY,
      },
    ],
  }));
}

function isAbnormalTermination(reason: TerminationReason | null): boolean {
  return (
    reason === 'SIM_NUMERICAL_FAILURE' ||
    reason === 'VM_ERROR' ||
    reason === 'HOST_ABORT'
  );
}

function isFiniteBody(body: BodyKinematicState): boolean {
  return (
    Number.isFinite(body.massKg) &&
    Number.isFinite(body.position[0]) &&
    Number.isFinite(body.position[1]) &&
    Number.isFinite(body.position[2]) &&
    Number.isFinite(body.rotation[0]) &&
    Number.isFinite(body.rotation[1]) &&
    Number.isFinite(body.rotation[2]) &&
    Number.isFinite(body.rotation[3]) &&
    Number.isFinite(body.linvel[0]) &&
    Number.isFinite(body.linvel[1]) &&
    Number.isFinite(body.linvel[2]) &&
    Number.isFinite(body.angvel[0]) &&
    Number.isFinite(body.angvel[1]) &&
    Number.isFinite(body.angvel[2])
  );
}

function areBodiesFinite(bodies: readonly BodyKinematicState[]): boolean {
  for (let i = 0; i < bodies.length; i++) {
    if (!isFiniteBody(bodies[i]!)) {
      return false;
    }
  }
  return true;
}

function buildDefaultJointMap(
  continuousJointIndices: readonly number[],
  bodyCount: number,
): readonly ReplayJointMapEntry[] {
  if (continuousJointIndices.length === 0) {
    return [];
  }
  if (!Number.isInteger(bodyCount) || bodyCount < 2 || continuousJointIndices.length >= bodyCount) {
    throw new RangeError(
      `Cannot build default Replay v2 jointMap for ${continuousJointIndices.length} continuous joints with bodyCount=${bodyCount}: requires bodyCount > continuousJointIndices.length`,
    );
  }
  return continuousJointIndices.map((jointIndex, idx) => {
    const parentBodyIndex = 0;
    const childBodyIndex = idx + 1;
    if (
      parentBodyIndex >= bodyCount ||
      childBodyIndex >= bodyCount ||
      parentBodyIndex === childBodyIndex
    ) {
      throw new RangeError(
        `Invalid default jointMap body indices (parent=${parentBodyIndex}, child=${childBodyIndex}) for bodyCount=${bodyCount}`,
      );
    }
    return {
      jointIndex,
      jointId: `joint_${jointIndex}`,
      parentBodyIndex,
      childBodyIndex,
      anchorA: [0, 0, 0],
      anchorB: [0, 0, 0],
      axisA: [1, 0, 0],
      axisB: [1, 0, 0],
      bindFrameA: QUAT_IDENTITY,
      bindFrameB: QUAT_IDENTITY,
      treeOrder: idx,
      angleSign: 1,
    };
  });
}

function packSnapshotArrays(
  bodies: readonly BodyKinematicState[],
  joints: readonly JointKinematicState[],
  continuousJointIndices: readonly number[],
): { readonly posesF32: Float32Array; readonly continuousAnglesF64: Float64Array } {
  const posesF32 = new Float32Array(bodies.length * 7);
  for (let i = 0; i < bodies.length; i++) {
    const b = bodies[i]!;
    const q = canonicalizeQuatSignOnly(b.rotation);
    const base = i * 7;
    posesF32[base] = normalizeZero(b.position[0]);
    posesF32[base + 1] = normalizeZero(b.position[1]);
    posesF32[base + 2] = normalizeZero(b.position[2]);
    posesF32[base + 3] = q[0];
    posesF32[base + 4] = q[1];
    posesF32[base + 5] = q[2];
    posesF32[base + 6] = q[3];
  }

  const continuousAnglesF64 = new Float64Array(continuousJointIndices.length);
  for (let i = 0; i < continuousJointIndices.length; i++) {
    const jIdx = continuousJointIndices[i]!;
    const joint = joints[jIdx];
    continuousAnglesF64[i] = joint !== undefined ? normalizeZero(joint.unwrappedAngle) : 0;
  }

  return { posesF32, continuousAnglesF64 };
}

function computeComSpeedMps(bodies: readonly BodyKinematicState[]): number {
  let totalMass = 0;
  let px = 0;
  let py = 0;
  let pz = 0;
  for (let i = 0; i < bodies.length; i++) {
    const b = bodies[i]!;
    const m = b.massKg > 0 && Number.isFinite(b.massKg) ? b.massKg : 0;
    totalMass += m;
    px += b.linvel[0] * m;
    py += b.linvel[1] * m;
    pz += b.linvel[2] * m;
  }
  if (totalMass <= 0) {
    return 0;
  }
  const vx = px / totalMass;
  const vy = py / totalMass;
  const vz = pz / totalMass;
  const speed = Math.hypot(vx, vy, vz);
  return Number.isFinite(speed) ? normalizeZero(speed) : 0;
}

/**
 * Computes dot(R(q) * [0, 1, 0], [0, 1, 0]) = 1 - 2*(qx^2 + qz^2) without trig functions.
 */
function computeBodyUpDot(bodies: readonly BodyKinematicState[], rootBodyIndex = 0): number {
  const root = bodies[rootBodyIndex];
  if (root === undefined) {
    return 1;
  }
  const [qx, , qz] = root.rotation;
  const dot = 1 - 2 * (qx * qx + qz * qz);
  return Number.isFinite(dot) ? normalizeZero(dot) : 0;
}

/**
 * Executes a complete deterministic simulation (Phase 0 SETTLING -> Phase 1 COMPETITION)
 * with zero DOM, Three.js, wall-clock, or PRNG dependency.
 */
export function runHeadlessSimulation(params: HeadlessSimulationParams): HeadlessSimulationOutput {
  const steps = runHeadlessSimulationSteps(params);
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

/** Yield only between complete outer ticks; never during solver trials. */
export function* runHeadlessSimulationSteps(params: HeadlessSimulationParams): Generator<void, HeadlessSimulationOutput, void> {
  const {
    runId,
    course,
    courseHash,
    adapter,
    hashes,
    scoringConfig = PROVISIONAL_SCORING_CONFIG_V1,
    digestEveryTick = false,
    digestIntervalTicks = DEFAULT_DIGEST_INTERVAL_TICKS,
    recordReplay = false,
    recordTelemetry = true,
    onTelemetry,
    maxCompetitionTicks,
    telemetryIntervalTicks = DEFAULT_TELEMETRY_INTERVAL_TICKS,
    onSnapshot,
    snapshotEveryNTicks = 1,
    shouldAbort,
    extensionBytes = new Uint8Array(0),
  } = params;

  if (!Number.isInteger(digestIntervalTicks) || digestIntervalTicks < 1) {
    throw new RangeError(`digestIntervalTicks must be a positive integer, got ${String(digestIntervalTicks)}`);
  }
  if (!Number.isInteger(telemetryIntervalTicks) || telemetryIntervalTicks < 1) {
    throw new RangeError(`telemetryIntervalTicks must be a positive integer, got ${String(telemetryIntervalTicks)}`);
  }
  if (!Number.isInteger(snapshotEveryNTicks) || snapshotEveryNTicks < 1) {
    throw new RangeError(`snapshotEveryNTicks must be a positive integer, got ${String(snapshotEveryNTicks)}`);
  }

  if (maxCompetitionTicks !== undefined && (!Number.isInteger(maxCompetitionTicks) || maxCompetitionTicks < 1 || course.kind !== 'lab' || maxCompetitionTicks > course.limits.maxRunTicks)) {
    throw new RangeError('INVALID_INPUT: duration override is only valid within LAB limits');
  }
  const evaluator = new CourseRulesEvaluator(course, adapter.colliders);
  const checkpointDigests: CheckpointDigestEntry[] = [];
  const telemetry: TelemetrySample[] = [];

  const initialBodies = adapter.getInitialBodies();
  const initialBodiesFinite = areBodiesFinite(initialBodies);
  let lastBodies: readonly BodyKinematicState[] = initialBodiesFinite ? initialBodies : [];
  const initialState = adapter.getInitialState?.();
  let lastJoints: readonly JointKinematicState[] = initialState?.jointsEnd ?? adapter.continuousJointIndices.map((idx) => ({
    jointIndex: idx,
    positionOrAngle: 0,
    velocity: 0,
    unwrappedAngle: 0,
  }));
  let lastPower: PowerStateSnapshot = initialState?.powerEnd ?? {
    batteryRemainingJ: 0,
    cumulativeEnergyJ: 0,
    actuators: [],
  };
  let lastVmTag4Payload: Uint8Array = initialState?.vmTag4Payload ?? createEmptyVmTag4Payload();
  let lastContacts: readonly ContactLatchState[] = initialState?.contactsEnd ?? [];
  let lastPhase: SimulationPhase = course.limits.settlingTicks > 0 ? 0 : 1;
  let lastTickInPhase = 0;

  let lastComputedDigest: string | null = null;
  let lastComputedDigestPhase: SimulationPhase | null = null;
  let lastComputedDigestTick = -1;

  const computeCurrentDigest = (phase: SimulationPhase, tick: number): string => {
    const snapshot: ForgeStateSnapshot = {
      physicsHashHex: hashes.physicsHash,
      rulesetHashHex: hashes.rulesetHash,
      catalogHashHex: hashes.catalogHash,
      engineHashHex: adapter.engineHashHex,
      courseHashHex: courseHash,
      simCoreHashHex: adapter.simCoreHashHex,
      phase,
      tick,
      bodies: lastBodies,
      joints: lastJoints,
      power: lastPower,
      vmTag4Payload: lastVmTag4Payload,
      contacts: lastContacts,
      courseProgress: evaluator.getCourseProgressState(),
      extensionBytes,
    };
    const digest = computeForgeStateDigest(snapshot);
    lastComputedDigest = digest;
    lastComputedDigestPhase = phase;
    lastComputedDigestTick = tick;
    return digest;
  };

  const emitObserverSnapshot = (phase: SimulationPhase, tick: number): void => {
    if (onSnapshot === undefined) {
      return;
    }
    const { posesF32, continuousAnglesF64 } = packSnapshotArrays(
      lastBodies,
      lastJoints,
      adapter.continuousJointIndices,
    );
    onSnapshot({
      phase,
      tick,
      bodyCount: lastBodies.length,
      continuousJointCount: adapter.continuousJointIndices.length,
      posesF32,
      continuousAnglesF64,
    });
  };

  // ==========================================================================
  // Phase 0: SETTLING
  // ==========================================================================
  const settlingTicks = course.limits.settlingTicks;
  let settlingTicksCommitted = 0;
  for (let tick = 1; tick <= settlingTicks; tick++) {
    if (shouldAbort?.(0, tick) === true) {
      evaluator.recordHostAbort('Host aborted during settling phase');
      lastPhase = 0;
      lastTickInPhase = settlingTicksCommitted;
      const digest = computeCurrentDigest(0, settlingTicksCommitted);
      checkpointDigests.push({ phase: 0, tick: settlingTicksCommitted, stateDigest: digest });
      break;
    }

    const substeps = adapter.stepOuterTick(0, tick);
    const evalRes = evaluator.evaluateOuterTick(0, substeps);

    if (isAbnormalTermination(evalRes.terminationReason)) {
      // Spec 9.1: do not overwrite committed finite state, do not advance committed
      // tick counter, and do not record a snapshot for the failed tick.
      lastPhase = 0;
      lastTickInPhase = settlingTicksCommitted;
      const digest = computeCurrentDigest(0, settlingTicksCommitted);
      checkpointDigests.push({ phase: 0, tick: settlingTicksCommitted, stateDigest: digest });
      break;
    }

    settlingTicksCommitted = tick;
    lastPhase = 0;
    lastTickInPhase = tick;

    const sub1 = substeps[1];
    lastBodies = sub1.bodiesEnd;
    lastJoints = sub1.jointsEnd;
    lastPower = sub1.powerEnd;
    lastVmTag4Payload = sub1.vmTag4Payload;
    lastContacts = sub1.contactsEnd;

    const isLastSettling = evaluator.isTerminated || tick === settlingTicks;
    if (digestEveryTick || tick % digestIntervalTicks === 0 || isLastSettling) {
      const digest = computeCurrentDigest(0, tick);
      checkpointDigests.push({ phase: 0, tick, stateDigest: digest });
    }

    if (onSnapshot !== undefined && (tick % snapshotEveryNTicks === 0 || isLastSettling)) {
      emitObserverSnapshot(0, tick);
    }

    if (evalRes.terminationReason !== null) {
      break;
    }
    yield;
  }

  // ==========================================================================
  // Replay v2 Recorder Setup (30Hz competition snapshots: tick 0 + every 4 ticks + final)
  // ==========================================================================
  let recorder: ReplayRecorder | null = null;
  let lastRecordedReplayTick = -1;

  if (recordReplay && (initialBodiesFinite || lastBodies.length > 0)) {
    const bodyMap = params.replayBodyMap ?? buildDefaultBodyMap(lastBodies);
    const jointMap =
      params.replayJointMap ??
      buildDefaultJointMap(adapter.continuousJointIndices, lastBodies.length);
    recorder = new ReplayRecorder(
      {
        ...(adapter.isRealPhysics ? { rawMachineHash: hashes.rawMachineHash, machineHash: hashes.machineHash } : {}),
        physicsHash: hashes.physicsHash,
        rulesetHash: hashes.rulesetHash,
        catalogHash: hashes.catalogHash,
        engineHash: adapter.engineHashHex,
        courseHash,
        simCoreHash: adapter.simCoreHashHex,
        bodyCount: lastBodies.length,
        continuousJointCount: adapter.continuousJointIndices.length,
        bodyMap,
        jointMap,
        runId,
        snapshotRateHz: 30,
        simTickRateHz: 120,
      },
      params.replayMaxBytes !== undefined ? { maxBytes: params.replayMaxBytes } : undefined,
    );

    // Record tick 0 competition baseline snapshot before competition step 1
    const tick0Arrays = packSnapshotArrays(
      lastBodies,
      lastJoints,
      adapter.continuousJointIndices,
    );
    const frame0: ReplaySnapshotFrame = {
      tick: 0,
      posesF32: tick0Arrays.posesF32,
      continuousAnglesF64: tick0Arrays.continuousAnglesF64,
    };
    recorder.recordSnapshot(frame0);
    lastRecordedReplayTick = 0;
  }

  // ==========================================================================
  // Phase 1: COMPETITION
  // ==========================================================================
  let competitionTicks = 0;
  if (!evaluator.isTerminated) {
    const maxRunTicks = maxCompetitionTicks ?? course.limits.maxRunTicks;
    lastPhase = 1;
    lastTickInPhase = 0;

    for (let tick = 1; tick <= maxRunTicks; tick++) {
      if (shouldAbort?.(1, tick) === true) {
        evaluator.recordHostAbort('Host aborted during competition phase');
        lastPhase = 1;
        lastTickInPhase = competitionTicks;
        const digest = computeCurrentDigest(1, competitionTicks);
        checkpointDigests.push({ phase: 1, tick: competitionTicks, stateDigest: digest });
        break;
      }

      const substeps = adapter.stepOuterTick(1, tick);
      const evalRes = evaluator.evaluateOuterTick(1, substeps);

      if (isAbnormalTermination(evalRes.terminationReason)) {
        // Spec 9.1: do not overwrite committed finite state, do not advance
        // competitionTicks, and do not record replay/telemetry/observer snapshots.
        lastPhase = 1;
        lastTickInPhase = competitionTicks;
        const digest = computeCurrentDigest(1, competitionTicks);
        checkpointDigests.push({ phase: 1, tick: competitionTicks, stateDigest: digest });
        break;
      }

      competitionTicks = tick;
      lastPhase = 1;
      lastTickInPhase = tick;

      const [sub0, sub1] = substeps;
      lastBodies = sub1.bodiesEnd;
      lastJoints = sub1.jointsEnd;
      lastPower = sub1.powerEnd;
      lastVmTag4Payload = sub1.vmTag4Payload;
      lastContacts = sub1.contactsEnd;

      const isFinal = evaluator.isTerminated || tick === maxRunTicks;

      if (digestEveryTick || tick % digestIntervalTicks === 0 || isFinal) {
        const digest = computeCurrentDigest(1, tick);
        checkpointDigests.push({ phase: 1, tick, stateDigest: digest });
      }

      if (
        recorder !== null &&
        (tick % DEFAULT_REPLAY_INTERVAL_TICKS === 0 || isFinal) &&
        tick !== lastRecordedReplayTick
      ) {
        const arrays = packSnapshotArrays(
          lastBodies,
          lastJoints,
          adapter.continuousJointIndices,
        );
        recorder.recordSnapshot({
          tick,
          posesF32: arrays.posesF32,
          continuousAnglesF64: arrays.continuousAnglesF64,
        });
        lastRecordedReplayTick = tick;
      }

      if ((recordTelemetry || onTelemetry) && (tick % telemetryIntervalTicks === 0 || isFinal)) {
        const landingPreRelSpeedMps =
          sub1.landingPreRelSpeedMps ?? sub0.landingPreRelSpeedMps;
        const landingImpulseNs = sub1.landingImpulseNs ?? sub0.landingImpulseNs;
        const sample: TelemetrySample = {
          tick,
          phase: 1,
          progress: evalRes.progress,
          speedMps: computeComSpeedMps(lastBodies),
          bodyUpDot: computeBodyUpDot(lastBodies, adapter.rootBodyIndex),
          batteryRemainingJ: normalizeZero(lastPower.batteryRemainingJ),
          cumulativeEnergyJ: normalizeZero(lastPower.cumulativeEnergyJ),
          solverTrialCount: sub0.solverTrialCount + sub1.solverTrialCount,
          contactAnomalies: sub0.contactAnomalies + sub1.contactAnomalies,
          constraintAnomalies: sub0.constraintAnomalies + sub1.constraintAnomalies,
          airborneSubsteps: evalRes.airborneSubsteps,
          landingPreRelSpeedMps,
          landingImpulseNs,
          outOfBoundsTicks: evalRes.outOfBoundsTicks,
          confirmedGateIndex: evalRes.confirmedGateIndex,
          pendingGate: evalRes.pendingGate,
          ...(adapter.getPhysicalTelemetry ? { physicalTelemetry: adapter.getPhysicalTelemetry(), labMetrics: evaluator.getLabMetrics() } : {}),
        };
        if (recordTelemetry) telemetry.push(sample);
        onTelemetry?.(sample);
      }

      if (onSnapshot !== undefined && (tick % snapshotEveryNTicks === 0 || isFinal)) {
        emitObserverSnapshot(1, tick);
      }

      if (isFinal) {
        break;
      }
      yield;
    }
  }

  // Finalize stateDigest if not already computed on the exact final (phase, tick)
  const finalStateDigest =
    lastComputedDigest !== null &&
    lastComputedDigestPhase === lastPhase &&
    lastComputedDigestTick === lastTickInPhase
      ? lastComputedDigest
      : computeCurrentDigest(lastPhase, lastTickInPhase);

  const replay: ReplayEncodeResult | null = recorder !== null ? recorder.finalize() : null;

  const finalReason: TerminationReason = evaluator.terminationReason ?? 'TIME_LIMIT';
  const finalEnergyJ = Number.isFinite(lastPower.cumulativeEnergyJ) && lastPower.cumulativeEnergyJ >= 0
    ? normalizeZero(lastPower.cumulativeEnergyJ)
    : 0;
  const finalProgress = evaluator.progress;

  const scoreBreakdown = computeCompetitionScore(
    {
      reason: finalReason,
      progress: finalProgress,
      ticks: competitionTicks,
      dtNumerator: 1,
      dtDenominator: 120,
      energyJ: finalEnergyJ,
      costCr: adapter.costCr,
      isLab: course.kind === 'lab',
    },
    scoringConfig,
  );

  const labMetrics = evaluator.getLabMetrics();

  const result: RunResult = {
    resultVersion: '1.2',
    runId,
    rawMachineHash: hashes.rawMachineHash,
    machineHash: hashes.machineHash,
    physicsHash: hashes.physicsHash,
    simCoreHash: adapter.simCoreHashHex,
    replayHash: replay !== null ? replay.replayHash : null,
    rulesetHash: hashes.rulesetHash,
    catalogHash: hashes.catalogHash,
    engineHash: adapter.engineHashHex,
    courseHash,
    dtNumerator: 1,
    dtDenominator: 120,
    ticks: competitionTicks,
    reason: finalReason,
    progress: finalProgress,
    energyJ: finalEnergyJ,
    massKg: adapter.massKg,
    costCr: adapter.costCr,
    score: scoreBreakdown !== null ? scoreBreakdown.score : null,
    stateDigest: finalStateDigest,
    verified: false,
    physicsBackend: adapter.backendId,
    officialPhysicsConnected: adapter.isRealPhysics,
    ...(labMetrics !== undefined ? { labMetrics } : {}),
    ...(replay !== null
      ? {
          replayStatus: {
            saved: true,
            truncated: replay.truncated,
            lastRecordedTick: replay.lastRecordedTick,
            byteLength: replay.bytes.byteLength,
          },
        }
      : {}),
  };

  return {
    result,
    replay,
    checkpointDigests,
    telemetry,
  };
}
