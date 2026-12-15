/**
 * FORGE ARENA — P3 Web Worker Headless Run, Course Generation & Replay Verification Handler
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 9.1, 9.2, 10.4, 12, CF03, CF10, CF11, CF12.
 *
 * Pure handler functions following Section 10.4 MessageEnvelope (`protocolVersion`,
 * `workerEpoch`, `runId`, `requestId`), ready to be wired into `apps/web-worker/src/worker.ts`.
 */

import { CATALOG_HASH, TERRAIN_OPEN_1_RULESET_HASH } from '@forge-arena/catalog';
import { sha256Hex } from '@forge-arena/math';
import {
  parseAndVerifyReplay,
  type ParsedReplayIndex,
  type ReplayValidationError,
  type ReplayBodyMapEntry,
  type ReplayJointMapEntry,
} from '@forge-arena/replay';
import {
  createTypedFixturePhysicsAdapter,
  P3_PHYSICS_INTEGRATION_STATUS,
  runHeadlessSimulationSteps,
  type CheckpointDigestEntry,
  type FixtureScenario,
  type HeadlessRenderSnapshot,
  type HeadlessRunHashes,
  type P2PhysicsStepAdapter,
  type RunResult,
  type ScoringConfig,
  type SimulationPhase,
  type TelemetrySample,
  type TerminationReason,
  type TypedFixturePhysicsOptions,
} from '@forge-arena/telemetry';
import {
  assertFixedCourseHasNoSeed,
  buildCompetitionCourseFromParams,
  bundleCourse,
  createLabCourse,
  createPractice01Course,
  generateCompetitionCourseSet,
  getTerrainGroundHeightM,
  LAB_COURSE_IDS,
  type CourseBundle,
  type CourseJson,
  type LabCourseId,
} from '@forge-arena/tracks';
import {
  isValidProtocolVersion,
  PROTOCOL_VERSION,
  type MessageEnvelope,
  type WebApiStatus,
} from './protocol';

// ============================================================================
// P3 Web Worker Request / Response Message Types (Section 10.4 MessageEnvelope)
// ============================================================================

export type P3CourseGenerationMode = 'competition-set' | 'practice' | 'lab';

export interface P3GenerateCourseMessage extends MessageEnvelope {
  type: 'p3_generate_course';
  mode: P3CourseGenerationMode;
  /** Required non-zero u32 seed for 'competition-set'; forbidden for 'practice' and 'lab' (CF12). */
  seed?: number;
  /** Required when mode === 'lab'. */
  labCourseId?: LabCourseId;
}

export interface P3CourseGeneratedMessage extends MessageEnvelope {
  type: 'p3_course_generated';
  status: WebApiStatus;
  mode: P3CourseGenerationMode;
  seed: number | null;
  setHash: string | null;
  courses: readonly CourseBundle[];
  error: string | null;
}

export interface P3RunMessage extends MessageEnvelope {
  type: 'p3_run';
  runId: string;
  course: CourseJson;
  courseHash: string;
  /** When present, execute the submitted machine in real P2 Rapier, never a fixture. */
  machineJsonBytes?: Uint8Array | string;
  /** Fixed-course execution MUST NOT pass seed (CF12); rejected if present. */
  seed?: unknown;
  hashes?: Partial<HeadlessRunHashes>;
  fixtureScenario?: FixtureScenario;
  fixtureOptions?: Omit<TypedFixturePhysicsOptions, 'scenario'>;
  scoringConfig?: ScoringConfig;
  digestEveryTick?: boolean;
  digestIntervalTicks?: number;
  recordReplay?: boolean;
  replayMaxBytes?: number;
  recordTelemetry?: boolean;
  telemetryIntervalTicks?: number;
  /** Stream snapshots and telemetry from the actual worker, optionally paced for LAB. */
  stream?: boolean;
  realtimePace?: boolean;
  playbackSpeed?: number;
  maxCompetitionTicks?: number;
  manualControls?: Readonly<Record<string, { readonly command: number; readonly brake: boolean }>>;
}

export interface P3RunResultMessage extends MessageEnvelope {
  type: 'p3_run_result';
  runId: string;
  status: WebApiStatus;
  result: RunResult | null;
  replayBytes: Uint8Array | null;
  replayHash: string | null;
  checkpointDigests: readonly CheckpointDigestEntry[];
  telemetry: readonly TelemetrySample[];
  physicsIntegrationStatus: typeof P3_PHYSICS_INTEGRATION_STATUS | { readonly p2Connected: true; readonly mode: 'LIVE_P2_RAPIER' };
  error: string | null;
}

export interface P3ControlMessage extends MessageEnvelope {
  type: 'p3_control';
  runId: string;
  action: 'pause' | 'resume' | 'step' | 'manual';
  ticks?: number;
  controls?: Readonly<Record<string, { readonly command: number; readonly brake: boolean }>>;
}
export interface P3TelemetryMessage extends MessageEnvelope {
  type: 'p3_telemetry';
  runId: string;
  telemetry: TelemetrySample;
}

export interface P3VerifyReplayMessage extends MessageEnvelope {
  type: 'p3_verify_replay';
  replayBytes: Uint8Array;
  expectedReplayHash?: string;
  maxRawChunkBytes?: number;
}

export interface P3ReplayVerifiedMessage extends MessageEnvelope {
  type: 'p3_replay_verified';
  status: WebApiStatus;
  valid: boolean;
  replayHash: string | null;
  hashMatches: boolean | null;
  index: ParsedReplayIndex | null;
  warnings: readonly string[];
  error: ReplayValidationError | { readonly code: string; readonly message: string } | null;
}

export type P3WorkerRequestMessage =
  | P3GenerateCourseMessage
  | P3RunMessage
  | P3ControlMessage
  | P3VerifyReplayMessage;

export type P3WorkerResponseMessage =
  | P3CourseGeneratedMessage
  | P3RunResultMessage
  | P3TelemetryMessage
  | P3ReplayVerifiedMessage;

export interface HandleP3RunOptions {
  /** Optional injected P2PhysicsStepAdapter (e.g. real P2 Rapier adapter or custom test adapter). */
  readonly adapterOverride?: P2PhysicsStepAdapter;
  readonly createLiveContext?: (msg: P3RunMessage) => LiveP3Context;
  /** Optional observer callback for CF03 render-rate invariance tests. */
  readonly onSnapshot?: (snapshot: HeadlessRenderSnapshot) => void;
  readonly snapshotEveryNTicks?: number;
  readonly onTelemetry?: (sample: TelemetrySample) => void;
  /** Optional deterministic abort predicate for HOST_ABORT testing. */
  readonly shouldAbort?: (phase: SimulationPhase, tick: number) => boolean;
}

export interface LiveP3Context {
  readonly adapter: P2PhysicsStepAdapter;
  readonly hashes: HeadlessRunHashes;
  readonly replayBodyMap: readonly ReplayBodyMapEntry[];
  readonly replayJointMap: readonly ReplayJointMapEntry[];
}

const DEFAULT_FIXTURE_RAW_MACHINE_HASH = sha256Hex('FORGE-ARENA-P3-FIXTURE-RAW-MACHINE-V1');
const DEFAULT_FIXTURE_MACHINE_HASH = sha256Hex('FORGE-ARENA-P3-FIXTURE-MACHINE-V1');
const DEFAULT_FIXTURE_PHYSICS_HASH = sha256Hex('FORGE-ARENA-P3-FIXTURE-PHYSICS-V1');

const LAB_COURSE_ID_SET: ReadonlySet<string> = new Set(LAB_COURSE_IDS);

function mapTerminationReasonToWebApiStatus(reason: TerminationReason): WebApiStatus {
  switch (reason) {
    case 'FINISHED':
    case 'TIME_LIMIT':
    case 'OUT_OF_BOUNDS':
    case 'ENVELOPE_LIMIT':
      return 'OK';
    case 'INVALID_DESIGN':
      return 'INVALID_INPUT';
    case 'SIM_NUMERICAL_FAILURE':
    case 'VM_ERROR':
      return 'NUMERICAL_FAILURE';
    case 'HOST_ABORT':
      return 'HOST_ABORT';
    default:
      return 'NUMERICAL_FAILURE';
  }
}

// ============================================================================
// Pure P3 Handler Functions
// ============================================================================

/**
 * Pure handler for `p3_generate_course`:
 * - `mode: 'competition-set'`: generates the canonical 5-course set from a non-zero u32 seed.
 * - `mode: 'practice'`: returns fixed `practice-01` (rejecting any `seed` per CF12).
 * - `mode: 'lab'`: returns fixed LAB course by `labCourseId` (rejecting any `seed` per CF12).
 */
export function handleP3GenerateCourse(msg: P3GenerateCourseMessage): P3CourseGeneratedMessage {
  const mode: P3CourseGenerationMode = msg?.mode ?? 'practice';
  const base = {
    protocolVersion: PROTOCOL_VERSION,
    workerEpoch: msg?.workerEpoch ?? 0,
    runId: msg?.runId ?? null,
    requestId: msg?.requestId,
    type: 'p3_course_generated' as const,
    mode,
  };

  if (!msg || !isValidProtocolVersion(msg.protocolVersion)) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      seed: null,
      setHash: null,
      courses: [],
      error: `Unsupported protocolVersion: ${String((msg as { protocolVersion?: unknown })?.protocolVersion)}`,
    };
  }

  try {
    if (mode === 'practice') {
      assertFixedCourseHasNoSeed({ courseId: 'practice-01', seed: msg.seed });
      const bundle = createPractice01Course();
      return {
        ...base,
        status: 'OK',
        seed: null,
        setHash: null,
        courses: [bundle],
        error: null,
      };
    }

    if (mode === 'lab') {
      if (typeof msg.labCourseId !== 'string' || !LAB_COURSE_ID_SET.has(msg.labCourseId)) {
        return {
          ...base,
          status: 'INVALID_INPUT',
          seed: null,
          setHash: null,
          courses: [],
          error: `Unsupported labCourseId: ${String(msg.labCourseId)}`,
        };
      }
      assertFixedCourseHasNoSeed({ courseId: msg.labCourseId, seed: msg.seed });
      const bundle = createLabCourse(msg.labCourseId);
      return {
        ...base,
        status: 'OK',
        seed: null,
        setHash: null,
        courses: [bundle],
        error: null,
      };
    }

    if (mode === 'competition-set') {
      if (
        typeof msg.seed !== 'number' ||
        !Number.isInteger(msg.seed) ||
        msg.seed <= 0 ||
        msg.seed > 0xffffffff
      ) {
        return {
          ...base,
          status: 'INVALID_INPUT',
          seed: null,
          setHash: null,
          courses: [],
          error: `competition-set requires a non-zero u32 integer seed, got ${String(msg.seed)}`,
        };
      }
      const generated = generateCompetitionCourseSet(msg.seed, buildCompetitionCourseFromParams);
      return {
        ...base,
        status: 'OK',
        seed: generated.seed,
        setHash: generated.setHash,
        courses: generated.courses,
        error: null,
      };
    }

    return {
      ...base,
      status: 'INVALID_INPUT',
      seed: null,
      setHash: null,
      courses: [],
      error: `Unsupported course generation mode: ${String(mode)}`,
    };
  } catch (err) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      seed: null,
      setHash: null,
      courses: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Pure handler for `p3_run`:
 * Executes a deterministic headless simulation on a fixed course (rejecting any `seed` per CF12),
 * returning `RunResult`, optional Replay v2 bytes/hash, checkpoint digests, and telemetry.
 */
export function handleP3Run(msg: P3RunMessage, options: HandleP3RunOptions = {}): P3RunResultMessage {
  const steps = handleP3RunSteps(msg, options);
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

export function* handleP3RunSteps(
  msg: P3RunMessage,
  options: HandleP3RunOptions = {},
): Generator<void, P3RunResultMessage, void> {
  const base = {
    protocolVersion: PROTOCOL_VERSION,
    workerEpoch: msg?.workerEpoch ?? 0,
    runId: typeof msg?.runId === 'string' ? msg.runId : '',
    requestId: msg?.requestId,
    type: 'p3_run_result' as const,
    physicsIntegrationStatus: P3_PHYSICS_INTEGRATION_STATUS as P3RunResultMessage['physicsIntegrationStatus'],
  };

  if (!msg || !isValidProtocolVersion(msg.protocolVersion)) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      result: null,
      replayBytes: null,
      replayHash: null,
      checkpointDigests: [],
      telemetry: [],
      error: `Unsupported protocolVersion: ${String((msg as { protocolVersion?: unknown })?.protocolVersion)}`,
    };
  }

  if (typeof msg.runId !== 'string' || msg.runId.length === 0) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      result: null,
      replayBytes: null,
      replayHash: null,
      checkpointDigests: [],
      telemetry: [],
      error: 'p3_run requires a non-empty string runId.',
    };
  }

  const sha256HexRe = /^[0-9a-f]{64}$/;
  if (!msg.course || typeof msg.courseHash !== 'string' || !sha256HexRe.test(msg.courseHash)) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      result: null,
      replayBytes: null,
      replayHash: null,
      checkpointDigests: [],
      telemetry: [],
      error: 'p3_run requires a valid course object and lowercase 64-hex SHA-256 courseHash.',
    };
  }

  let expectedCourseHash: string;
  try {
    expectedCourseHash = bundleCourse(msg.course).courseHash;
  } catch (err) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      result: null,
      replayBytes: null,
      replayHash: null,
      checkpointDigests: [],
      telemetry: [],
      error: `Failed to compute canonical courseHash: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (msg.courseHash !== expectedCourseHash) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      result: null,
      replayBytes: null,
      replayHash: null,
      checkpointDigests: [],
      telemetry: [],
      error: `courseHash mismatch: provided ${msg.courseHash}, expected ${expectedCourseHash}.`,
    };
  }

  // CF12 guard: fixed course execution must never accept a seed argument
  try {
    assertFixedCourseHasNoSeed({ courseId: msg.course.id, seed: msg.seed });
  } catch (err) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      result: null,
      replayBytes: null,
      replayHash: null,
      checkpointDigests: [],
      telemetry: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let ownedAdapter: P2PhysicsStepAdapter | null = null;
  try {
    let live: LiveP3Context | undefined;
    if (msg.machineJsonBytes !== undefined) {
      if (!options.createLiveContext || options.adapterOverride || msg.fixtureScenario !== undefined || msg.fixtureOptions !== undefined) {
        throw new Error('INVALID_INPUT: real machine runs require a live context and forbid fixture overrides');
      }
      live = options.createLiveContext(msg);
      ownedAdapter = live.adapter;
      if (!live.adapter.isRealPhysics) throw new Error('INVALID_INPUT: live context must use real P2 physics');
    }
    const adapter =
      live?.adapter ?? options.adapterOverride ??
      (() => {
        const scenario: FixtureScenario = msg.fixtureScenario ?? 'clean-finish';
        const goalGate = msg.course.gates.find((g) => g.isGoal);
        const goalSM = goalGate?.sM ?? msg.course.lengthM;
        const created = createTypedFixturePhysicsAdapter({
          spawnSM: msg.course.startPose.spawnSM,
          spawnGroundYM: msg.course.startPose.groundYM,
          goalSM,
          groundHeightAtS: (sM: number) => getTerrainGroundHeightM(msg.course.terrain, sM),
          ...msg.fixtureOptions,
          scenario,
        });
        ownedAdapter = created;
        return created;
      })();

    const hashes: HeadlessRunHashes = live?.hashes ?? {
      rawMachineHash: msg.hashes?.rawMachineHash ?? DEFAULT_FIXTURE_RAW_MACHINE_HASH,
      machineHash: msg.hashes?.machineHash ?? DEFAULT_FIXTURE_MACHINE_HASH,
      physicsHash: msg.hashes?.physicsHash ?? DEFAULT_FIXTURE_PHYSICS_HASH,
      rulesetHash: msg.hashes?.rulesetHash ?? TERRAIN_OPEN_1_RULESET_HASH,
      catalogHash: msg.hashes?.catalogHash ?? CATALOG_HASH,
    };

    const output = yield* runHeadlessSimulationSteps({
      runId: msg.runId,
      course: msg.course,
      courseHash: msg.courseHash,
      adapter,
      hashes,
      scoringConfig: msg.scoringConfig,
      digestEveryTick: msg.digestEveryTick,
      digestIntervalTicks: msg.digestIntervalTicks,
      recordReplay: msg.recordReplay,
      replayBodyMap: live?.replayBodyMap,
      replayJointMap: live?.replayJointMap,
      replayMaxBytes: msg.replayMaxBytes,
      recordTelemetry: msg.recordTelemetry,
      telemetryIntervalTicks: msg.telemetryIntervalTicks,
      onTelemetry: options.onTelemetry,
      maxCompetitionTicks: msg.maxCompetitionTicks,
      onSnapshot: options.onSnapshot,
      snapshotEveryNTicks: options.snapshotEveryNTicks,
      shouldAbort: options.shouldAbort,
    });

    return {
      ...base,
      physicsIntegrationStatus: adapter.isRealPhysics ? { p2Connected: true, mode: 'LIVE_P2_RAPIER' } : P3_PHYSICS_INTEGRATION_STATUS,
      status: mapTerminationReasonToWebApiStatus(output.result.reason),
      result: output.result,
      replayBytes: output.replay !== null ? output.replay.bytes : null,
      replayHash: output.replay !== null ? output.replay.replayHash : null,
      checkpointDigests: output.checkpointDigests,
      telemetry: output.telemetry,
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ...base,
      status: message.startsWith('INVALID_INPUT') ? 'INVALID_INPUT' : 'NUMERICAL_FAILURE',
      result: null,
      replayBytes: null,
      replayHash: null,
      checkpointDigests: [],
      telemetry: [],
      error: message,
    };
  } finally {
    if (ownedAdapter !== null) {
      ownedAdapter.dispose();
    }
  }
}

/**
 * Pure handler for `p3_verify_replay`:
 * Strictly verifies a Replay v2 binary buffer (CF10) and optionally checks `expectedReplayHash`.
 */
export function handleP3VerifyReplay(msg: P3VerifyReplayMessage): P3ReplayVerifiedMessage {
  const base = {
    protocolVersion: PROTOCOL_VERSION,
    workerEpoch: msg?.workerEpoch ?? 0,
    runId: msg?.runId ?? null,
    requestId: msg?.requestId,
    type: 'p3_replay_verified' as const,
  };

  if (!msg || !isValidProtocolVersion(msg.protocolVersion)) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      valid: false,
      replayHash: null,
      hashMatches: null,
      index: null,
      warnings: [],
      error: {
        code: 'PROTOCOL_VERSION_MISMATCH',
        message: `Unsupported protocolVersion: ${String((msg as { protocolVersion?: unknown })?.protocolVersion)}`,
      },
    };
  }

  if (!(msg.replayBytes instanceof Uint8Array)) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      valid: false,
      replayHash: null,
      hashMatches: null,
      index: null,
      warnings: [],
      error: {
        code: 'INVALID_REPLAY_BUFFER',
        message: 'p3_verify_replay requires replayBytes to be a Uint8Array.',
      },
    };
  }

  const parsed = parseAndVerifyReplay(
    msg.replayBytes,
    msg.maxRawChunkBytes !== undefined ? { maxRawChunkBytes: msg.maxRawChunkBytes } : undefined,
  );

  if (!parsed.ok) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      valid: false,
      replayHash: null,
      hashMatches: null,
      index: null,
      warnings: [],
      error: parsed.error,
    };
  }

  const replayHash = parsed.index.replayHash;
  const hashMatches =
    msg.expectedReplayHash !== undefined ? replayHash === msg.expectedReplayHash : null;

  if (hashMatches === false) {
    return {
      ...base,
      status: 'INVALID_INPUT',
      valid: false,
      replayHash,
      hashMatches: false,
      index: parsed.index,
      warnings: parsed.warnings,
      error: {
        code: 'REPLAY_HASH_MISMATCH',
        message: `Replay SHA-256 mismatch: expected ${msg.expectedReplayHash}, got ${replayHash}`,
      },
    };
  }

  return {
    ...base,
    status: 'OK',
    valid: true,
    replayHash,
    hashMatches,
    index: parsed.index,
    warnings: parsed.warnings,
    error: null,
  };
}
