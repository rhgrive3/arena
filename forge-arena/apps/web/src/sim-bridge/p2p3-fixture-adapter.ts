/**
 * FORGE ARENA — Isolated Typed P2/P3 Fixture Adapter (P4/P5 Development & Verification)
 *
 * Implements `SimRuntimePort` using strictly isolated, deterministic kinematic fixtures:
 * - `runtimeMode = 'TYPED_FIXTURE_ISOLATED'`
 * - `p2p3IntegrationGate = 'NOT_RUN'`
 * - Every result is tagged with `verified: false`, `runtimeMode: 'TYPED_FIXTURE_ISOLATED'`,
 *   and `p2p3IntegrationGate: 'NOT_RUN'`. Never claims live P2/P3 Rapier physics execution.
 * - Consumes the normative Section 8.2 `CourseData` generators from `@forge-arena/render/course-data`
 *   (`practice-01`, `lab-flat`, `lab-hill`, `lab-contact-step`, `lab-endurance`, and competition
 *   courses `hill`/`step`/`grip`/`offset`/`mixed`) so the 3D `CourseSceneView` matches the
 *   machine trajectory exactly (spawn at `s = 2m`, `Z = -2.0m`, terrain height via
 *   `sampleCourseTerrainHeight`).
 * - Exercises the exact Section 10.4 `TransferableBufferPool` 4-buffer lifecycle
 *   (`FREE -> WORKER_FILL -> MAIN_OWNED -> FREE`, `align8(bodyCount * 28) + continuousJointCount * 8`,
 *   skipping snapshot emission on pool exhaustion, safe detached-buffer guard on recycle, and
 *   clean pool disposal on completion).
 * - Emits `score: null` for all LAB modes and abnormal stop reasons, caps unfinished progress
 *   strictly at `1 - 1e-9`, and uses Section 4's `C1 = 2 W` computer power draw.
 */

import type { MachineIR } from '@forge-arena/assembly';
import { CATALOG_HASH, TERRAIN_OPEN_1_RULESET_HASH } from '@forge-arena/catalog';
import { sha256Hex, type Quat, type ReadonlyVec3, type Vec3 } from '@forge-arena/math';
import {
  TransferableBufferPool,
  createSnapshotViews,
  type BufferPoolStats,
} from '@forge-arena/web-worker';
import {
  computeCourseHash,
  generateCompetitionCourse,
  generateLabCourse,
  generatePracticeCourse,
  sampleCourseTerrainHeight,
  type CompetitionCourseKind,
  type CourseData,
  type LabCourseId,
} from '@forge-arena/render/course-data';
import {
  POSE_FLOATS_PER_BODY,
  buildContinuousHingeTree,
  decodeReplayV2,
  encodeReplayV2,
  invTransform,
  mulTransform,
  rotXTransform,
  type ContinuousHingeTreeNode,
  type DecodedReplayV2,
  type ReplayV2BodyMapEntry,
  type ReplayV2Event,
  type ReplayV2JointMapEntry,
  type ReplayV2SnapshotInput,
  type RigidTransform,
  type SnapshotBufferRef,
} from '@forge-arena/render/interpolation';
import {
  computeSection83Score,
  type ManualActuatorChannelCommand,
  type ManualActuatorInput,
  type P2P3IntegrationGate,
  type SimCourseId,
  type SimRunCallbacks,
  type SimRunCompletion,
  type SimRunEvent,
  type SimRunHandle,
  type SimRunMode,
  type SimRunRequest,
  type SimRunResult,
  type SimRuntimeMode,
  type SimRuntimePort,
  type SimStopReason,
  type TelemetrySample,
} from './sim-runtime-port';

const SIM_DT_NUMERATOR = 1 as const;
const SIM_DT_DENOMINATOR = 120 as const;
const SNAPSHOT_STRIDE_TICKS = 4 as const; // 30 Hz snapshots from 120 Hz ticks
const SNAPSHOT_HZ = 30 as const;
const REALTIME_PACE_HZ = 10 as const;
const UNFINISHED_PROGRESS_CAP = 1 - 1e-9;
/** Section 4 normative computer (C1) power draw in Watts. */
const COMPUTER_C1_POWER_W = 2 as const;

const FIXTURE_SIM_CORE_HASH = sha256Hex('FORGE-ARENA:TYPED_FIXTURE_ISOLATED:SIM_CORE:v1.3');
const FIXTURE_ENGINE_HASH = sha256Hex('FORGE-ARENA:TYPED_FIXTURE_ISOLATED:ENGINE:NOT_LIVE_P2P3');

const COMPETITION_KINDS: readonly CompetitionCourseKind[] = [
  'hill',
  'step',
  'grip',
  'offset',
  'mixed',
];

const LAB_COURSE_IDS: readonly LabCourseId[] = [
  'lab-flat',
  'lab-hill',
  'lab-contact-step',
  'lab-endurance',
];

const ABNORMAL_STOP_REASONS: ReadonlySet<SimStopReason> = new Set<SimStopReason>([
  'SIM_NUMERICAL_FAILURE',
  'VM_ERROR',
  'HOST_ABORT',
  'INVALID_DESIGN',
]);

function normalizeLegacyCourseId(raw: string): string {
  return raw === 'lab-slope' ? 'lab-hill' : raw;
}

function isLabRun(mode: SimRunMode, courseId: string): boolean {
  const norm = normalizeLegacyCourseId(courseId);
  return (
    mode === 'lab-flat' ||
    mode === 'lab-hill' ||
    mode === 'lab-contact-step' ||
    mode === 'lab-endurance' ||
    mode === 'lab-manual' ||
    (mode as string) === 'lab-slope' ||
    norm.startsWith('lab-')
  );
}

function resolveNormativeCourse(
  courseId: SimCourseId,
  mode: SimRunMode,
  courseSeed?: number,
): {
  readonly course: CourseData;
  readonly courseHash: string;
  readonly baseSpeedMps: number;
  readonly defaultDurationS: number;
} {
  const normalizedId = normalizeLegacyCourseId(courseId || (mode === 'practice' ? 'practice-01' : mode));

  // 1. LAB courses (Section 8.2 normative 40m courses)
  if (LAB_COURSE_IDS.includes(normalizedId as LabCourseId)) {
    const labId = normalizedId as LabCourseId;
    const course = generateLabCourse(labId);
    const baseSpeedMps =
      labId === 'lab-flat'
        ? 3.6
        : labId === 'lab-hill'
          ? 2.8
          : labId === 'lab-contact-step'
            ? 2.6
            : 3.2;
    const defaultDurationS = labId === 'lab-endurance' ? 24 : 20;
    return {
      course,
      courseHash: computeCourseHash(course),
      baseSpeedMps,
      defaultDurationS,
    };
  }

  // Also map lab-manual mode with non-lab courseId to lab-flat unless practice-01 explicitly chosen
  if (mode === 'lab-manual' && normalizedId !== 'practice-01') {
    const course = generateLabCourse('lab-flat');
    return {
      course,
      courseHash: computeCourseHash(course),
      baseSpeedMps: 3.4,
      defaultDurationS: 20,
    };
  }

  // 2. Competition courses: exact kind (`hill`|`step`|`grip`|`offset`|`mixed`) or `<kind>-<seed>`
  for (const kind of COMPETITION_KINDS) {
    if (normalizedId === kind || normalizedId.startsWith(`${kind}-`)) {
      let seed = courseSeed ?? 1;
      if (courseSeed === undefined && normalizedId.startsWith(`${kind}-`)) {
        const parsed = Number.parseInt(normalizedId.slice(kind.length + 1), 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          seed = parsed;
        }
      }
      const safeSeed = Number.isInteger(seed) && seed !== 0 ? seed >>> 0 : 1;
      const course = generateCompetitionCourse(kind, safeSeed);
      const baseSpeedMps = kind === 'hill' || kind === 'step' ? 2.9 : 3.2;
      return {
        course,
        courseHash: computeCourseHash(course),
        baseSpeedMps,
        defaultDurationS: 22,
      };
    }
  }

  // 3. Default normative `practice-01` (40m + 4m runout, spawn at s=2m, gates [4,10,14,20,28,36,40])
  const course = generatePracticeCourse();
  return {
    course,
    courseHash: computeCourseHash(course),
    baseSpeedMps: 3.3,
    defaultDurationS: 20,
  };
}

function sampleCourseSlope(course: CourseData, sM: number): number {
  const eps = 0.05;
  const h0 = sampleCourseTerrainHeight(course, Math.max(0, sM - eps));
  const h1 = sampleCourseTerrainHeight(course, Math.min(course.runoutM, sM + eps));
  return (h1 - h0) / (2 * eps);
}

function isCourseCrestAirborne(course: CourseData, sM: number): boolean {
  // Brief ballistic hop just past the 14m plateau crest on sloped/practice courses
  if (course.id === 'lab-flat') return false;
  const hCrest = sampleCourseTerrainHeight(course, 12);
  return hCrest > 0.5 && sM >= 14.3 && sM <= 15.1;
}

function pitchQuatX(pitchRad: number): Quat {
  const half = pitchRad * 0.5;
  return [Math.sin(half), 0, 0, Math.cos(half)];
}

function buildBodyMap(ir: MachineIR): ReplayV2BodyMapEntry[] {
  return ir.bodies.map((body, bodyIndex) => ({
    bodyIndex,
    bodyId: body.bodyId,
    isRoot: body.isRoot,
    partIds: [...body.partIds],
    parts: [
      ...body.parts.map((p) => ({
        partId: p.partId,
        localPosition: [p.localPosition[0], p.localPosition[1], p.localPosition[2]] as ReadonlyVec3,
        localRotation: [
          p.localRotation[0],
          p.localRotation[1],
          p.localRotation[2],
          p.localRotation[3],
        ] as readonly [number, number, number, number],
      })),
      ...body.colliders
        .filter((c) => c.ownerKind === 's1_barrel' || c.ownerKind === 's1_rod')
        .map((c) => ({
          partId: c.colliderId,
          localPosition: [c.localPosition[0], c.localPosition[1], c.localPosition[2]] as ReadonlyVec3,
          localRotation: [
            c.localRotation[0],
            c.localRotation[1],
            c.localRotation[2],
            c.localRotation[3],
          ] as readonly [number, number, number, number],
          isS1Attachment: true,
        })),
    ],
  }));
}

function buildJointMap(
  ir: MachineIR,
  tree: readonly ContinuousHingeTreeNode[],
): ReplayV2JointMapEntry[] {
  const jointById = new Map(ir.movableJoints.map((j) => [j.jointId, j]));
  const result: ReplayV2JointMapEntry[] = [];
  for (const node of tree) {
    if (node.jointKind === 'root' || node.jointId === null) continue;
    const joint = jointById.get(node.jointId);
    if (!joint) continue;
    const isForward = node.directionSign === 1;
    result.push({
      jointId: node.jointId,
      kind: node.jointKind,
      parentBodyIndex: node.parentBodyIndex,
      childBodyIndex: node.bodyIndex,
      continuousJointIndex: node.continuousJointIndex,
      directionSign: node.directionSign,
      anchorParent: isForward ? joint.anchorA : joint.anchorB,
      axisParent: isForward ? joint.axisA : joint.axisB,
      anchorChild: isForward ? joint.anchorB : joint.anchorA,
      axisChild: isForward ? joint.axisB : joint.axisA,
    });
  }
  return result;
}

function transferArrayBuffer(buffer: ArrayBuffer): ArrayBuffer {
  return structuredClone(buffer, { transfer: [buffer] });
}

function applyManualInputToMap(
  target: Map<string, ManualActuatorChannelCommand>,
  input: ManualActuatorInput,
): void {
  if (input.channels) {
    for (const [id, ch] of Object.entries(input.channels)) {
      const brake = Boolean(ch.brake);
      const command = brake
        ? 0
        : Math.max(-1, Math.min(1, Number.isFinite(ch.command) ? ch.command : 0));
      target.set(id, { command, brake });
    }
  }
  if (input.drives || input.brakes) {
    const ids = new Set<string>([
      ...Object.keys(input.drives ?? {}),
      ...Object.keys(input.brakes ?? {}),
    ]);
    for (const id of ids) {
      const rawBrake = input.brakes?.[id];
      const brake = typeof rawBrake === 'number' ? rawBrake > 0 : Boolean(rawBrake);
      const rawDrive = input.drives?.[id] ?? 0;
      const command = brake
        ? 0
        : Math.max(-1, Math.min(1, Number.isFinite(rawDrive) ? rawDrive : 0));
      target.set(id, { command, brake });
    }
  }
}

/**
 * Isolated deterministic typed fixture adapter implementing `SimRuntimePort`.
 * Uses normative Section 8.2 `CourseData`, `TransferableBufferPool` (4-buffer lifecycle),
 * and Replay v2 encoding while explicitly marking every output as
 * `TYPED_FIXTURE_ISOLATED` / `NOT_RUN` / `verified: false`.
 */
export class TypedP2P3FixtureAdapter implements SimRuntimePort {
  public readonly runtimeMode: SimRuntimeMode = 'TYPED_FIXTURE_ISOLATED';
  public readonly p2p3IntegrationGate: P2P3IntegrationGate = 'NOT_RUN';

  private workerEpochCounter = 0;

  public parseReplay(bytes: Uint8Array): DecodedReplayV2 {
    return decodeReplayV2(bytes);
  }

  public runMachine(req: SimRunRequest, callbacks: SimRunCallbacks): SimRunHandle {
    const workerEpoch = ++this.workerEpochCounter;
    const ir = req.machineIr;
    const resolved = resolveNormativeCourse(req.courseId, req.mode, req.courseSeed);
    const { course } = resolved;
    const tree = buildContinuousHingeTree(ir);

    const bodyCount = ir.bodies.length;
    const continuousJoints = ir.movableJoints.filter(
      (j) => j.kind === 'hinge' && j.limit === null,
    );
    const continuousJointCount = continuousJoints.length;

    // Configure exact Section 10.4 4-buffer TransferableBufferPool.
    const pool = new TransferableBufferPool(workerEpoch);
    pool.configure(bodyCount, continuousJointCount, req.runId);

    // Precompute initial relative transforms for kinematic tree evaluation.
    const initialBodyTransforms: RigidTransform[] = ir.bodies.map((b) => ({
      p: [b.centerOfMass[0], b.centerOfMass[1], b.centerOfMass[2]],
      q: [0, 0, 0, 1],
    }));
    const jointById = new Map(ir.movableJoints.map((j) => [j.jointId, j]));
    const rootIndex = tree[0]?.bodyIndex ?? 0;
    const rootInitialPos = initialBodyTransforms[rootIndex]?.p ?? ([0, 0.35, 0] as const);

    // Determine characteristic wheel radius for physically plausible angular velocity (> 360 deg).
    let avgWheelRadiusM = 0.14;
    let wheelRadiusSum = 0;
    let wheelCount = 0;
    for (const body of ir.bodies) {
      for (const col of body.colliders) {
        if (col.shape.kind === 'cylinderX' && col.contactMaterial === 'rubber') {
          wheelRadiusSum += col.shape.radius;
          wheelCount += 1;
        }
      }
    }
    if (wheelCount > 0) {
      avgWheelRadiusM = Math.max(0.05, wheelRadiusSum / wheelCount);
    }

    // Power-to-mass scaling so heavier/underpowered machines move slower deterministically.
    const totalMassKg = Math.max(0.5, ir.metrics.totalMassKg);
    const ratedPowerW = Math.max(100, ir.metrics.totalMotorRatedPowerW || 400);
    const hasBattery = ir.metrics.batteryEnergyJ > 0;
    const batteryCapacityJ = hasBattery ? ir.metrics.batteryEnergyJ : 0;
    const powerToMass = ratedPowerW / totalMassKg;
    const speedFactor = Math.min(1.45, Math.max(0.65, 0.75 + powerToMass * 0.015));

    const maxDurationS = req.durationS ?? resolved.defaultDurationS;
    const maxTicks = Math.max(SNAPSHOT_STRIDE_TICKS, Math.round(maxDurationS * SIM_DT_DENOMINATOR));
    const recordReplay = req.recordReplay !== false;
    const isManual = req.mode === 'lab-manual';
    const isLab = isLabRun(req.mode, req.courseId);
    const useRealtimePace =
      req.headless === true || req.playbackSpeed === 0
        ? false
        : req.realtimePace === true;
    const playbackSpeed = req.playbackSpeed && req.playbackSpeed > 0 ? req.playbackSpeed : 1;

    // Mutable run state — spawn at normative course.startPose.sM (2.0m -> Z = -2.0m)
    const manualControls = new Map<string, ManualActuatorChannelCommand>();
    if (req.manualControls) {
      for (const [id, ctrl] of Object.entries(req.manualControls)) {
        manualControls.set(id, { command: ctrl.command, brake: ctrl.brake });
      }
    }

    let currentTick = 0;
    let sM = course.startPose.sM;
    let energyUsedJ = 0;
    let airborneTicks = 0;
    let wasAirborne = false;
    let nextGateIndex = 0;
    // Skip any gate located at or behind startPose.sM
    while (
      nextGateIndex < course.gates.length &&
      course.gates[nextGateIndex]!.sM < sM
    ) {
      nextGateIndex += 1;
    }

    let paused = false;
    let aborted = false;
    let completed = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const cumulativeAngles = new Float64Array(continuousJointCount);
    const replaySnapshots: ReplayV2SnapshotInput[] = [];
    const replayEvents: ReplayV2Event[] = [];

    let resolveFinished!: (completion: SimRunCompletion) => void;
    const finished = new Promise<SimRunCompletion>((resolve) => {
      resolveFinished = resolve;
    });

    const startOriginM = course.startPose.sM;
    const normSpanM = Math.max(1e-6, course.lengthM - startOriginM);
    const computeCappedProgress = (stationM: number, finishedRun: boolean): number => {
      if (finishedRun) return 1;
      return Math.max(
        0,
        Math.min(UNFINISHED_PROGRESS_CAP, (stationM - startOriginM) / normSpanM),
      );
    };

    const emitEvent = (event: SimRunEvent): void => {
      replayEvents.push({
        tick: event.tick,
        kind: event.kind,
        message: event.message,
        progress: event.progress,
      });
      callbacks.onEvent?.(event);
    };

    const computeManualDriveScalar = (): number => {
      if (!isManual) return 1;
      if (req.manualInputProvider) {
        applyManualInputToMap(manualControls, req.manualInputProvider());
      }
      if (manualControls.size === 0) return 0;
      let sum = 0;
      let count = 0;
      for (const ctrl of manualControls.values()) {
        sum += ctrl.brake ? 0 : Math.max(-1, Math.min(1, ctrl.command));
        count += 1;
      }
      return count > 0 ? sum / count : 0;
    };

    const evaluateKinematicsAtTick = (
      tick: number,
      outPoses: Float32Array,
      outAngles: Float64Array,
    ): {
      speedMps: number;
      bodyUpDot: number;
      airborneNow: boolean;
      landingRelVelMps: number | null;
      landingImpulseNs: number | null;
      batteryPowerW: number;
      motorCurrentA: number;
      motorTorqueNm: number;
      contactCount: number;
    } => {
      const timeS = tick / SIM_DT_DENOMINATOR;
      const dtStep = SNAPSHOT_STRIDE_TICKS / SIM_DT_DENOMINATOR;
      const driveScalar = computeManualDriveScalar();

      const ramp = Math.min(1, timeS / 0.8);
      const slope = sampleCourseSlope(course, sM);
      const slopePenalty = Math.max(0.5, 1 - Math.max(0, slope) * 1.1);
      const batterySocNow =
        hasBattery && batteryCapacityJ > 0 ? Math.max(0, 1 - energyUsedJ / batteryCapacityJ) : 0;
      const powerFactor = batterySocNow > 0 ? 1 : 0;

      const targetSpeed =
        resolved.baseSpeedMps * speedFactor * slopePenalty * ramp * powerFactor * driveScalar;
      const speedMps = tick === 0 ? 0 : targetSpeed;

      if (tick > 0) {
        sM = Math.max(0, Math.min(course.runoutM, sM + speedMps * dtStep));
      }

      const groundY = sampleCourseTerrainHeight(course, sM);
      const airborneNow = isCourseCrestAirborne(course, sM) && Math.abs(speedMps) > 1.2;
      let landingRelVelMps: number | null = null;
      let landingImpulseNs: number | null = null;

      if (airborneNow) {
        if (!wasAirborne) {
          emitEvent({
            tick,
            timeS,
            kind: 'airborne',
            message: 'Machine became airborne over crest',
            progress: computeCappedProgress(sM, false),
          });
        }
        airborneTicks += SNAPSHOT_STRIDE_TICKS;
      } else if (wasAirborne) {
        const airborneDurationS = airborneTicks / SIM_DT_DENOMINATOR;
        landingRelVelMps = Number((9.80665 * airborneDurationS * 0.5).toFixed(3));
        landingImpulseNs = Number((totalMassKg * landingRelVelMps).toFixed(2));
        emitEvent({
          tick,
          timeS,
          kind: 'landing',
          message: `Landed after ${airborneDurationS.toFixed(2)}s airborne`,
          progress: computeCappedProgress(sM, false),
          details: { landingRelVelMps, landingImpulseNs },
        });
        airborneTicks = 0;
      }
      wasAirborne = airborneNow;

      // Check normative Section 8.2 course gates
      while (
        nextGateIndex < course.gates.length &&
        sM >= course.gates[nextGateIndex]!.sM
      ) {
        const gate = course.gates[nextGateIndex]!;
        emitEvent({
          tick,
          timeS,
          kind: 'gate',
          message: `Passed gate ${gate.index + 1} (${gate.sM}m)`,
          progress: computeCappedProgress(sM, gate.isGoal && !isManual),
          details: { gateIndex: gate.index + 1, gateId: gate.id, sM: gate.sM },
        });
        nextGateIndex += 1;
      }

      // Section 4 normative computer power (C1 = 2W when battery present, 0W without battery)
      const baseComputerW = hasBattery && batterySocNow > 0 ? COMPUTER_C1_POWER_W : 0;
      const mechanicalW =
        Math.abs(speedMps) * totalMassKg * (1.8 + Math.max(0, slope) * 9.80665);
      const batteryPowerW =
        batterySocNow > 0
          ? Math.min(ir.metrics.batteryPowerW || 2000, baseComputerW + mechanicalW)
          : 0;
      if (tick > 0 && hasBattery) {
        energyUsedJ = Math.min(batteryCapacityJ, energyUsedJ + batteryPowerW * dtStep);
      }

      const nominalVoltage = 24;
      const motorCurrentA = batteryPowerW / nominalVoltage;
      const angularVelRadS = speedMps / avgWheelRadiusM;
      const motorTorqueNm =
        Math.abs(angularVelRadS) > 0.1 ? mechanicalW / Math.abs(angularVelRadS) : 0;

      // Update continuous hinge cumulative angles (Float64; exceeds 360 deg cleanly over run).
      if (tick > 0) {
        for (let j = 0; j < continuousJointCount; j += 1) {
          const joint = continuousJoints[j]!;
          // Forward motion is -Z; right-facing +X wheel rotates negatively, left-facing -X positively.
          const axisSign = joint.worldAxis[0] >= 0 ? -1 : 1;
          cumulativeAngles[j] = cumulativeAngles[j]! + axisSign * angularVelRadS * dtStep;
        }
      }
      outAngles.set(cumulativeAngles);

      // Compute root transform along normative course (-Z forward, +Y up, spawn at Z = -startPose.sM)
      const pitchRad = Math.atan(slope);
      const hopOffsetY = airborneNow
        ? 0.12 * Math.sin(((sM - 14.3) / 0.8) * Math.PI)
        : 0;
      const suspensionBounce = airborneNow ? hopOffsetY : 0.01 * Math.sin(sM * 2.5);
      const rootTransform: RigidTransform = {
        p: [
          rootInitialPos[0],
          rootInitialPos[1] + groundY + suspensionBounce,
          rootInitialPos[2] - sM,
        ],
        q: pitchQuatX(pitchRad),
      };

      const worldTransforms = new Array<RigidTransform>(bodyCount);
      for (let b = 0; b < bodyCount; b += 1) {
        worldTransforms[b] = initialBodyTransforms[b]!;
      }
      if (bodyCount > 0) {
        worldTransforms[rootIndex] = rootTransform;
      }

      // Propagate transforms through kinematic tree (continuous hinges, limited hinges, S1 sliders)
      for (let i = 1; i < tree.length; i += 1) {
        const node = tree[i]!;
        const parentWorld = worldTransforms[node.parentBodyIndex]!;
        const initParent = initialBodyTransforms[node.parentBodyIndex]!;
        const initChild = initialBodyTransforms[node.bodyIndex]!;
        const initRel = mulTransform(invTransform(initParent), initChild);

        if (node.jointKind === 'continuous_hinge' && node.continuousJointIndex >= 0) {
          const theta = node.directionSign * cumulativeAngles[node.continuousJointIndex]!;
          const A = node.frameParent;
          const B = node.frameChild;
          const d0 = mulTransform(invTransform(A), mulTransform(initRel, B));
          worldTransforms[node.bodyIndex] = mulTransform(
            mulTransform(mulTransform(parentWorld, A), rotXTransform(theta)),
            mulTransform(d0, invTransform(B)),
          );
        } else if (node.jointKind === 'slider' && node.jointId !== null) {
          const joint = jointById.get(node.jointId);
          const minLim = joint?.limit ? joint.limit[0] : -0.06;
          const maxLim = joint?.limit ? joint.limit[1] : 0.06;
          const mid = (minLim + maxLim) * 0.5;
          const amp = (maxLim - minLim) * 0.35;
          const stroke = mid + amp * Math.sin(timeS * 4.5 + i);
          const axis: Vec3 =
            node.directionSign === 1
              ? [joint?.axisA[0] ?? 0, joint?.axisA[1] ?? 1, joint?.axisA[2] ?? 0]
              : [joint?.axisB[0] ?? 0, joint?.axisB[1] ?? 1, joint?.axisB[2] ?? 0];
          const shiftedRel: RigidTransform = {
            p: [
              initRel.p[0] + axis[0] * stroke,
              initRel.p[1] + axis[1] * stroke,
              initRel.p[2] + axis[2] * stroke,
            ],
            q: initRel.q,
          };
          worldTransforms[node.bodyIndex] = mulTransform(parentWorld, shiftedRel);
        } else if (node.jointKind === 'limited_hinge' && node.jointId !== null) {
          const joint = jointById.get(node.jointId);
          const minLim = joint?.limit ? joint.limit[0] : -0.3;
          const maxLim = joint?.limit ? joint.limit[1] : 0.3;
          const mid = (minLim + maxLim) * 0.5;
          const amp = (maxLim - minLim) * 0.25;
          const angle = mid + amp * Math.sin(timeS * 2.2 + i);
          const A = node.frameParent;
          const B = node.frameChild;
          const d0 = mulTransform(invTransform(A), mulTransform(initRel, B));
          worldTransforms[node.bodyIndex] = mulTransform(
            mulTransform(mulTransform(parentWorld, A), rotXTransform(angle)),
            mulTransform(d0, invTransform(B)),
          );
        } else {
          worldTransforms[node.bodyIndex] = mulTransform(parentWorld, initRel);
        }
      }

      for (let b = 0; b < bodyCount; b += 1) {
        const t = worldTransforms[b]!;
        const base = b * POSE_FLOATS_PER_BODY;
        outPoses[base] = t.p[0];
        outPoses[base + 1] = t.p[1];
        outPoses[base + 2] = t.p[2];
        outPoses[base + 3] = t.q[0];
        outPoses[base + 4] = t.q[1];
        outPoses[base + 5] = t.q[2];
        outPoses[base + 6] = t.q[3];
      }

      const bodyUpDot = Math.cos(pitchRad);
      const contactCount = airborneNow ? 0 : Math.max(1, wheelCount || 2);

      return {
        speedMps,
        bodyUpDot,
        airborneNow,
        landingRelVelMps,
        landingImpulseNs,
        batteryPowerW,
        motorCurrentA,
        motorTorqueNm,
        contactCount,
      };
    };

    const finalizeRun = (reason: SimStopReason): void => {
      if (completed) return;
      completed = true;
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }

      const isFinished = reason === 'FINISHED';
      const progress = computeCappedProgress(sM, isFinished);
      const finishTimeS = currentTick / SIM_DT_DENOMINATOR;

      if (isFinished) {
        emitEvent({
          tick: currentTick,
          timeS: finishTimeS,
          kind: 'finish',
          message: `Finished ${course.id} in ${finishTimeS.toFixed(2)}s`,
          progress: 1,
        });
      }

      // Emit score = null for all LAB modes and for abnormal stop reasons (Section 8.3 & 9).
      const scoreEligible = !isLab && !ABNORMAL_STOP_REASONS.has(reason);
      const scoreBreakdown = scoreEligible
        ? computeSection83Score({
            progress,
            finished: isFinished,
            finishTimeS,
            energyJ: energyUsedJ,
            costCr: ir.metrics.totalCostCr,
          })
        : undefined;
      const score: number | null = scoreBreakdown ? scoreBreakdown.score : null;

      const rulesetHash = req.rulesetHash ?? TERRAIN_OPEN_1_RULESET_HASH;
      const catalogHash = req.catalogHash ?? CATALOG_HASH;
      const courseHash = req.courseHash ?? resolved.courseHash;

      let replayBytes: Uint8Array | null = null;
      let replayHash: string | null = null;
      let replayTruncated = false;

      if (recordReplay) {
        const encoded = encodeReplayV2({
          metadata: {
            runId: req.runId,
            rawMachineHash: req.hashes.rawMachineHash,
            machineHash: req.hashes.machineHash,
            physicsHash: req.hashes.physicsHash,
            simCoreHash: FIXTURE_SIM_CORE_HASH,
            rulesetHash,
            catalogHash,
            engineHash: FIXTURE_ENGINE_HASH,
            courseHash,
            dtNumerator: SIM_DT_NUMERATOR,
            dtDenominator: SIM_DT_DENOMINATOR,
            snapshotHz: SNAPSHOT_HZ,
            bodyCount,
            continuousJointCount,
            bodyMap: buildBodyMap(ir),
            jointMap: buildJointMap(ir, tree),
            events: replayEvents,
          },
          snapshots: replaySnapshots,
        });
        replayBytes = encoded.bytes;
        replayHash = encoded.replayHash;
        replayTruncated = encoded.truncated;
      }

      const stateDigest = sha256Hex(
        [
          'FORGE-FIXTURE-STATE-1',
          req.hashes.physicsHash,
          rulesetHash,
          catalogHash,
          FIXTURE_ENGINE_HASH,
          courseHash,
          FIXTURE_SIM_CORE_HASH,
          String(currentTick),
          reason,
          progress.toFixed(6),
          energyUsedJ.toFixed(4),
          score === null ? 'null' : score.toFixed(9),
        ].join('|'),
      );

      const result: SimRunResult = {
        resultVersion: '1.2',
        runId: req.runId,
        rawMachineHash: req.hashes.rawMachineHash,
        machineHash: req.hashes.machineHash,
        physicsHash: req.hashes.physicsHash,
        simCoreHash: FIXTURE_SIM_CORE_HASH,
        replayHash,
        rulesetHash,
        catalogHash,
        engineHash: FIXTURE_ENGINE_HASH,
        courseHash,
        dtNumerator: SIM_DT_NUMERATOR,
        dtDenominator: SIM_DT_DENOMINATOR,
        ticks: currentTick,
        reason,
        progress,
        energyJ: Number(energyUsedJ.toFixed(3)),
        massKg: ir.metrics.totalMassKg,
        costCr: ir.metrics.totalCostCr,
        score,
        stateDigest,
        verified: false,
        runtimeMode: 'TYPED_FIXTURE_ISOLATED',
        p2p3IntegrationGate: 'NOT_RUN',
        scoreBreakdown,
        replayTruncated,
      };

      // Dispose TransferableBufferPool cleanly so no buffer slots remain retained after completion.
      pool.dispose();

      callbacks.onComplete?.(result, replayBytes);
      resolveFinished({ result, replayBytes });
    };

    const runSingleSnapshotTick = (): boolean => {
      if (completed || aborted) return false;

      const posesCopy = new Float32Array(bodyCount * POSE_FLOATS_PER_BODY);
      const anglesCopy = new Float64Array(continuousJointCount);
      const stepMetrics = evaluateKinematicsAtTick(currentTick, posesCopy, anglesCopy);

      if (recordReplay) {
        replaySnapshots.push({
          tick: currentTick,
          poses: posesCopy,
          continuousJointAngles: anglesCopy,
        });
      }

      // Emit snapshot through TransferableBufferPool (skip on pool exhaustion per Section 10.4).
      if (callbacks.onSnapshot) {
        const acquired = pool.acquireForFill();
        if (acquired !== null) {
          const views = createSnapshotViews(
            acquired.buffer,
            acquired.bodyCount,
            acquired.continuousJointCount,
          );
          views.poses.set(posesCopy);
          views.continuousJointAngles.set(anglesCopy);

          let transferredBuffer: ArrayBuffer | null = null;
          pool.commitTransfer(acquired.bufferId, (buf) => {
            transferredBuffer = transferArrayBuffer(buf);
          });

          if (transferredBuffer !== null) {
            callbacks.onSnapshot({
              workerEpoch: acquired.workerEpoch,
              runId: req.runId,
              poolGeneration: acquired.poolGeneration,
              bufferId: acquired.bufferId,
              tick: currentTick,
              bodyCount: acquired.bodyCount,
              continuousJointCount: acquired.continuousJointCount,
              buffer: transferredBuffer,
            });
          }
        }
      }

      const reachedGoal = !isManual && sM >= course.lengthM;
      const progress = computeCappedProgress(sM, reachedGoal);
      const batterySoc =
        hasBattery && batteryCapacityJ > 0 ? Math.max(0, 1 - energyUsedJ / batteryCapacityJ) : 0;
      const telemetry: TelemetrySample = {
        tick: currentTick,
        progress,
        speedMps: stepMetrics.speedMps,
        bodyUpDot: stepMetrics.bodyUpDot,
        batterySoc,
        batteryPowerW: stepMetrics.batteryPowerW,
        motorCurrentA: stepMetrics.motorCurrentA,
        motorTorqueNm: stepMetrics.motorTorqueNm,
        airborneS: airborneTicks / SIM_DT_DENOMINATOR,
        landingRelVelMps: stepMetrics.landingRelVelMps,
        landingImpulseNs: stepMetrics.landingImpulseNs,
        solverTrials: 1,
        contactCount: stepMetrics.contactCount,
      };
      callbacks.onTelemetry?.(telemetry);

      if (reachedGoal) {
        finalizeRun('FINISHED');
        return false;
      }
      if (currentTick >= maxTicks) {
        finalizeRun('TIME_LIMIT');
        return false;
      }

      currentTick += SNAPSHOT_STRIDE_TICKS;
      return true;
    };

    const scheduleNext = (): void => {
      if (completed || aborted || paused) return;
      // ~10 Hz realtime pacing for interactive LAB & Manual Practice sessions
      const delayMs = Math.max(16, Math.round((1000 / REALTIME_PACE_HZ) / playbackSpeed));
      timerId = setTimeout(() => {
        timerId = null;
        if (runSingleSnapshotTick()) {
          scheduleNext();
        }
      }, delayMs);
    };

    if (!useRealtimePace) {
      // Fast batch execution in microtask so callers can attach handlers to returned handle.
      queueMicrotask(() => {
        while (!completed && !aborted) {
          if (!runSingleSnapshotTick()) break;
        }
      });
    } else {
      scheduleNext();
    }

    return {
      runId: req.runId,
      runtimeMode: this.runtimeMode,
      p2p3IntegrationGate: this.p2p3IntegrationGate,
      finished,
      pause: () => {
        paused = true;
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
      },
      resume: () => {
        if (!paused || completed || aborted) return;
        paused = false;
        if (useRealtimePace) {
          scheduleNext();
        }
      },
      step: (ticks = SNAPSHOT_STRIDE_TICKS) => {
        if (completed || aborted) return;
        paused = true;
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        const steps = Math.max(1, Math.ceil(ticks / SNAPSHOT_STRIDE_TICKS));
        for (let i = 0; i < steps; i += 1) {
          if (!runSingleSnapshotTick()) break;
        }
      },
      abort: () => {
        if (completed || aborted) return;
        aborted = true;
        finalizeRun('HOST_ABORT');
      },
      recycleBuffer: (ref: SnapshotBufferRef) => {
        // Guard against already-detached or empty buffers (prevents DataCloneError).
        if (ref.buffer.byteLength === 0) return;
        let returnedBuffer: ArrayBuffer;
        try {
          returnedBuffer = transferArrayBuffer(ref.buffer);
        } catch {
          return;
        }
        pool.recycleFromMain({
          workerEpoch: ref.workerEpoch,
          runId: ref.runId,
          poolGeneration: ref.poolGeneration,
          bufferId: ref.bufferId,
          byteLength: ref.byteLength,
          buffer: returnedBuffer,
        });
      },
      setManualInput: (input: ManualActuatorInput) => {
        applyManualInputToMap(manualControls, input);
      },
      setManualControl: (actuatorId: string, command: number, brake: boolean) => {
        manualControls.set(actuatorId, {
          command: brake ? 0 : Math.max(-1, Math.min(1, Number.isFinite(command) ? command : 0)),
          brake: Boolean(brake),
        });
      },
      getBufferPoolStats: (): BufferPoolStats => pool.getStats(),
    };
  }
}

export function createTypedP2P3FixtureAdapter(): TypedP2P3FixtureAdapter {
  return new TypedP2P3FixtureAdapter();
}
