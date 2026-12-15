/**
 * FORGE ARENA — Stateful Deterministic Course Rules, Gate, Progress & DQ Evaluator
 * (Design Spec v1.3 Sections 8.1, 8.2, 9, 9.1, PH23, state-layout-p1.json Tag 6)
 *
 * Strictly deterministic:
 * - ZERO DOM, Three.js, Node builtins, wall-clock time, Math.random, or JS transcendentals.
 */

import { normalizeZero, type ReadonlyVec3 } from '@forge-arena/math';
import type { CourseJson, CourseLimits, GateSpec } from '@forge-arena/tracks';
import {
  computeMachineWorldSupport,
  evaluateSweptInterval,
  tryComputeMachineCom,
  type SweptEndpointCache,
  type SweptIntervalEvaluation,
} from './envelope-sweep';
import type {
  CourseProgressState,
  EvaluatorColliderSpec,
  LabRunMetrics,
  SimulationPhase,
  RuleSubstep,
  TerminationReason,
} from './types';

/** Spec Section 9 same-tick termination priority (lower rank = higher priority). */
export const TERMINATION_PRIORITY_ORDER: readonly TerminationReason[] = [
  'SIM_NUMERICAL_FAILURE',
  'VM_ERROR',
  'HOST_ABORT',
  'INVALID_DESIGN',
  'ENVELOPE_LIMIT',
  'OUT_OF_BOUNDS',
  'FINISHED',
  'TIME_LIMIT',
] as const;

const TERMINATION_PRIORITY_RANK: Readonly<Record<TerminationReason, number>> = {
  SIM_NUMERICAL_FAILURE: 0,
  VM_ERROR: 1,
  HOST_ABORT: 2,
  INVALID_DESIGN: 3,
  ENVELOPE_LIMIT: 4,
  OUT_OF_BOUNDS: 5,
  FINISHED: 6,
  TIME_LIMIT: 7,
};

export const FORGE_STATE_TAG_COURSE_PROGRESS = 6;
const ENDURANCE_FORWARD_TARGET_S_M = 36;
const ENDURANCE_REVERSE_TARGET_S_M = 4;
const DEFAULT_CONTACT_STEP_END_S_M = 12.8;
const GATE_PROGRESS_EPSILON_M = 1e-6;
const UNFINISHED_PROGRESS_CAP = 1 - 1e-9;
export const DEFAULT_MAX_SETTLING_LIN_VEL_MS = 0.05;
export const DEFAULT_MAX_SETTLING_ANG_VEL_RAD_S = 0.1;

export interface CourseEvaluationLimits extends CourseLimits {
  readonly maxSettlingLinVelMS?: number;
  readonly maxSettlingAngVelRadS?: number;
}

export interface OuterTickEvaluationResult {
  readonly phase: SimulationPhase;
  readonly tickInPhase: number;
  readonly tickIsLegal: boolean;
  readonly progress: number;
  readonly progressDistanceM: number;
  readonly confirmedGateIndex: number;
  readonly pendingGate: boolean;
  readonly outOfBoundsTicks: number;
  readonly envelopeViolated: boolean;
  readonly airborneSubsteps: number;
  readonly maxDynamicRadiusM: number;
  readonly terminationReason: TerminationReason | null;
  readonly terminationDetail: string | null;
  readonly newlyConfirmedGateIndices: readonly number[];
  /** First/last 2-slot projection for legacy compatibility; inspect `allSweeps` for every physical substep. */
  readonly sweeps: readonly [SweptIntervalEvaluation | null, SweptIntervalEvaluation | null];
  /** Complete list of swept-interval evaluations across every physical substep in this outer tick. */
  readonly allSweeps: readonly SweptIntervalEvaluation[];
}

interface EvaluatorInternalState {
  phase: SimulationPhase;
  settlingTicksCompleted: number;
  competitionTicksCompleted: number;
  originM: number;
  maxProjectionM: number;
  progressDistanceM: number;
  progress: number;
  confirmedGateIndex: number;
  nextGateCursor: number;
  pendingGate: boolean;
  outOfBoundsTicks: number;
  envelopeViolated: boolean;
  terminationReason: TerminationReason | null;
  terminationDetail: string | null;
  maxDynamicRadiusObservedM: number;
  airborneSubsteps: number;
  contactStepTouched: boolean;
  contactStepCleared: boolean;
  enduranceNextTarget: 'forward36' | 'reverse4';
  enduranceShuttleCount: number;
  enduranceDistanceM: number;
  enduranceDepletionTick: number | null;
  enduranceLastBatteryRemainingJ: number;
  enduranceCumulativeEnergyJ: number;
}

/**
 * Pick the highest-priority termination reason per Spec Section 9.
 */
export function selectHighestPriorityTerminationReason(
  candidates: readonly TerminationReason[],
): TerminationReason | null {
  let winner: TerminationReason | null = null;
  let winnerRank = Number.POSITIVE_INFINITY;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const rank = TERMINATION_PRIORITY_RANK[candidate];
    if (rank < winnerRank) {
      winner = candidate;
      winnerRank = rank;
    }
  }
  return winner;
}

/**
 * Pure deterministic UTF-8 encoder (zero DOM TextEncoder dependency).
 */
function encodeUtf8Bytes(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let codePoint = input.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = ((codePoint - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

/**
 * Encode FORGE-STATE-1 Tag 6 payload bytes per `docs/p1/state-layout-p1.json`:
 *   f64 progressDistanceM (8)
 *   f64 originM (8)
 *   f64 maxProjectionM (8)
 *   i32 confirmedGateIndex (4)
 *   u8  pendingGate (1)
 *   u32 outOfBoundsTicks (4)
 *   u8  envelopeViolated (1)
 *   u32 terminationReasonByteLength (4) + utf8 bytes
 */
export function encodeTag6Payload(state: CourseProgressState): Uint8Array {
  if (
    !Number.isFinite(state.progressDistanceM) ||
    !Number.isFinite(state.originM) ||
    !Number.isFinite(state.maxProjectionM)
  ) {
    throw new RangeError('Tag 6 f64 fields must be finite');
  }

  const reasonBytes = encodeUtf8Bytes(state.terminationReason);
  const totalBytes = 38 + reasonBytes.length;
  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);
  const out = new Uint8Array(buffer);

  let offset = 0;
  view.setFloat64(offset, normalizeZero(state.progressDistanceM), true);
  offset += 8;
  view.setFloat64(offset, normalizeZero(state.originM), true);
  offset += 8;
  view.setFloat64(offset, normalizeZero(state.maxProjectionM), true);
  offset += 8;
  view.setInt32(offset, state.confirmedGateIndex | 0, true);
  offset += 4;
  view.setUint8(offset, state.pendingGate ? 1 : 0);
  offset += 1;
  view.setUint32(offset, state.outOfBoundsTicks >>> 0, true);
  offset += 4;
  view.setUint8(offset, state.envelopeViolated ? 1 : 0);
  offset += 1;
  view.setUint32(offset, reasonBytes.length >>> 0, true);
  offset += 4;
  out.set(reasonBytes, offset);

  return out;
}

/**
 * Encode full FORGE-STATE-1 Tag 6 section envelope:
 *   u16 tag (6) + u32 byteLength + payload
 */
export function encodeTag6Section(state: CourseProgressState): Uint8Array {
  const payload = encodeTag6Payload(state);
  const buffer = new ArrayBuffer(6 + payload.length);
  const view = new DataView(buffer);
  const out = new Uint8Array(buffer);
  view.setUint16(0, FORGE_STATE_TAG_COURSE_PROGRESS, true);
  view.setUint32(2, payload.length >>> 0, true);
  out.set(payload, 6);
  return out;
}

function resolveContactStepEndSM(course: CourseJson): number {
  for (let i = 0; i < course.obstacles.length; i++) {
    const obs = course.obstacles[i]!;
    if (obs.id === 'step') {
      return normalizeZero(obs.sM + obs.depthM / 2);
    }
  }
  return DEFAULT_CONTACT_STEP_END_S_M;
}

function isGateWindowValid(gate: GateSpec, xCross: number, yCross: number): boolean {
  if (Math.abs(xCross) > gate.widthM / 2) {
    return false;
  }
  if (yCross < gate.minHeightM) {
    return false;
  }
  if (gate.maxHeightM !== null && yCross > gate.maxHeightM) {
    return false;
  }
  return true;
}

/**
 * Stateful deterministic evaluator for settling, competition gates, progress,
 * swept envelope / bounds DQ, same-tick termination priority, LAB metrics,
 * and FORGE-STATE-1 Tag 6 serialization.
 */
export class CourseRulesEvaluator {
  readonly course: CourseJson;
  readonly colliders: readonly EvaluatorColliderSpec[];
  private readonly sortedGates: readonly GateSpec[];
  private readonly isEnduranceLab: boolean;
  private readonly isContactStepLab: boolean;
  private readonly contactStepEndSM: number;
  private state: EvaluatorInternalState;
  private lastEndpoint?: SweptEndpointCache;

  // Worker snapshots and collider definitions are immutable. Reuse geometry
  // only on an exact match, including after a restore. Velocities, contacts,
  // motion bounds and the COM are still checked for every physical sample.
  private matchingEndpoint(bodies: RuleSubstep['bodiesStart'], com: ReadonlyVec3): SweptEndpointCache | undefined {
    const last = this.lastEndpoint;
    if (!last || last.bodies.length !== bodies.length ||
        last.com[0] !== com[0] || last.com[1] !== com[1] || last.com[2] !== com[2]) return;
    for (let i = 0; i < bodies.length; i++) {
      const a = last.bodies[i]!, b = bodies[i]!;
      if (a.bodyIndex !== b.bodyIndex ||
          a.position[0] !== b.position[0] || a.position[1] !== b.position[1] || a.position[2] !== b.position[2] ||
          a.rotation[0] !== b.rotation[0] || a.rotation[1] !== b.rotation[1] ||
          a.rotation[2] !== b.rotation[2] || a.rotation[3] !== b.rotation[3]) return;
    }
    return { bodies, com, quats: last.quats, measured: last.measured };
  }

  constructor(
    course: CourseJson,
    colliders: readonly EvaluatorColliderSpec[],
    initialState?: EvaluatorInternalState,
    private readonly immutableSnapshots = false,
  ) {
    this.course = course;
    this.colliders = colliders;
    this.sortedGates = [...course.gates].sort((a, b) =>
      a.sM !== b.sM ? a.sM - b.sM : a.index - b.index,
    );
    this.isEnduranceLab = course.kind === 'lab' && course.labMode === 'endurance';
    this.isContactStepLab = course.kind === 'lab' && course.labMode === 'contact-step';
    this.contactStepEndSM = resolveContactStepEndSM(course);

    if (initialState !== undefined) {
      this.state = { ...initialState };
    } else {
      const spawnS = normalizeZero(course.startPose.spawnSM);
      this.state = {
        phase: course.limits.settlingTicks > 0 ? 0 : 1,
        settlingTicksCompleted: 0,
        competitionTicksCompleted: 0,
        originM: spawnS,
        maxProjectionM: spawnS,
        progressDistanceM: 0,
        progress: 0,
        confirmedGateIndex: -1,
        nextGateCursor: 0,
        pendingGate: false,
        outOfBoundsTicks: 0,
        envelopeViolated: false,
        terminationReason: null,
        terminationDetail: null,
        maxDynamicRadiusObservedM: 0,
        airborneSubsteps: 0,
        contactStepTouched: false,
        contactStepCleared: false,
        enduranceNextTarget: 'forward36',
        enduranceShuttleCount: 0,
        enduranceDistanceM: 0,
        enduranceDepletionTick: null,
        enduranceLastBatteryRemainingJ: 0,
        enduranceCumulativeEnergyJ: 0,
      };
    }
  }

  get phase(): SimulationPhase {
    return this.state.phase;
  }

  get settlingTicksCompleted(): number {
    return this.state.settlingTicksCompleted;
  }

  get competitionTicksCompleted(): number {
    return this.state.competitionTicksCompleted;
  }

  get progress(): number {
    return this.state.progress;
  }

  get terminationReason(): TerminationReason | null {
    return this.state.terminationReason;
  }

  get terminationDetail(): string | null {
    return this.state.terminationDetail;
  }

  get isTerminated(): boolean {
    return this.state.terminationReason !== null;
  }

  /**
   * Deep clone for deterministic checkpointing and rollback.
   */
  clone(): CourseRulesEvaluator {
    return new CourseRulesEvaluator(this.course, this.colliders, { ...this.state });
  }

  /**
   * Record an external HOST_ABORT respecting Spec 9 priority.
   */
  recordHostAbort(detail = 'Host aborted simulation'): void {
    const current = this.state.terminationReason;
    if (
      current === null ||
      TERMINATION_PRIORITY_RANK['HOST_ABORT'] < TERMINATION_PRIORITY_RANK[current]
    ) {
      this.state.terminationReason = 'HOST_ABORT';
      this.state.terminationDetail = detail;
    }
  }

  /**
   * Snapshot of FORGE-STATE-1 Tag 6 fields (`CourseProgressState`).
   */
  getCourseProgressState(): CourseProgressState {
    return {
      progressDistanceM: normalizeZero(this.state.progressDistanceM),
      originM: normalizeZero(this.state.originM),
      maxProjectionM: normalizeZero(this.state.maxProjectionM),
      confirmedGateIndex: this.state.confirmedGateIndex,
      pendingGate: this.state.pendingGate,
      outOfBoundsTicks: this.state.outOfBoundsTicks,
      envelopeViolated: this.state.envelopeViolated,
      terminationReason: this.state.terminationReason ?? '',
    };
  }

  /**
   * Serialize Tag 6 payload bytes matching `docs/p1/state-layout-p1.json`.
   */
  serializeTag6(): Uint8Array {
    return encodeTag6Payload(this.getCourseProgressState());
  }

  /**
   * Serialize full Tag 6 section envelope (u16 tag + u32 byteLength + payload).
   */
  serializeTag6Section(): Uint8Array {
    return encodeTag6Section(this.getCourseProgressState());
  }

  /**
   * Return LAB metrics for LAB courses, or undefined for practice/competition courses.
   */
  getLabMetrics(): LabRunMetrics | undefined {
    if (this.course.kind !== 'lab' || this.course.labMode === undefined) {
      return undefined;
    }
    const mode = this.course.labMode;
    if (mode === 'contact-step') {
      const touched = this.state.contactStepTouched;
      const cleared = this.state.contactStepCleared;
      return {
        labMode: 'contact-step',
        contactStepTouched: touched,
        contactStepCleared: cleared,
        contactStepValidContactPass: touched && cleared,
      };
    }
    if (mode === 'endurance') {
      const distM = normalizeZero(this.state.enduranceDistanceM);
      const whPerKm =
        distM > 0
          ? normalizeZero((this.state.enduranceCumulativeEnergyJ / 3600) / (distM / 1000))
          : null;
      return {
        labMode: 'endurance',
        enduranceDistanceM: distM,
        enduranceShuttleCount: this.state.enduranceShuttleCount,
        enduranceWhPerKm: whPerKm,
        enduranceBatteryRemainingJ: normalizeZero(this.state.enduranceLastBatteryRemainingJ),
        enduranceDepletionTick: this.state.enduranceDepletionTick,
      };
    }
    return { labMode: mode };
  }

  private static findNonFiniteSubstepDetail(sub: RuleSubstep, subLabel: string, skipStart = false): string | null {
    for (let pass = skipStart ? 1 : 0; pass < 2; pass++) {
      const bodiesLabel = pass === 0 ? 'bodiesStart' : 'bodiesEnd';
      const bodies = pass === 0 ? sub.bodiesStart : sub.bodiesEnd;
      for (let i = 0; i < bodies.length; i++) {
        const body = bodies[i]!;
        const [qx, qy, qz, qw] = body.rotation;
        if (
          !Number.isFinite(qx) ||
          !Number.isFinite(qy) ||
          !Number.isFinite(qz) ||
          !Number.isFinite(qw)
        ) {
          return `Non-finite rotation quaternion on body ${body.bodyIndex} (${subLabel}.${bodiesLabel})`;
        }
        const rotNormSq = qx * qx + qy * qy + qz * qz + qw * qw;
        if (!Number.isFinite(rotNormSq) || rotNormSq <= 0) {
          return `Zero-norm rotation quaternion on body ${body.bodyIndex} (${subLabel}.${bodiesLabel})`;
        }
        const [vx, vy, vz] = body.linvel;
        if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) {
          return `Non-finite linear velocity on body ${body.bodyIndex} (${subLabel}.${bodiesLabel})`;
        }
        const [wx, wy, wz] = body.angvel;
        if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) {
          return `Non-finite angular velocity on body ${body.bodyIndex} (${subLabel}.${bodiesLabel})`;
        }
      }
    }

    for (let i = 0; i < sub.jointsEnd.length; i++) {
      const joint = sub.jointsEnd[i]!;
      if (
        !Number.isFinite(joint.positionOrAngle) ||
        !Number.isFinite(joint.velocity) ||
        !Number.isFinite(joint.unwrappedAngle)
      ) {
        return `Non-finite joint state on joint ${joint.jointIndex} (${subLabel}.jointsEnd)`;
      }
    }

    for (let i = 0; i < sub.powerEnd.actuators.length; i++) {
      const actuator = sub.powerEnd.actuators[i]!;
      if (
        !Number.isFinite(actuator.command) ||
        !Number.isFinite(actuator.actualCurrentA) ||
        !Number.isFinite(actuator.passiveBrake)
      ) {
        return `Non-finite actuator power state at index ${i} (${subLabel}.powerEnd.actuators)`;
      }
    }

    return null;
  }

  /**
   * Evaluate an outer tick: one genuine 120Hz interval for v1.4, or the legacy pair of 240Hz intervals.
   */
  evaluateOuterTick<T extends RuleSubstep>(
    phase: SimulationPhase,
    substeps: readonly [T,...T[]],
    mode: 'legacy'|'v14-candidate' = substeps.length===1?'v14-candidate':'legacy',
    deferGateSupport = mode === 'v14-candidate',
  ): OuterTickEvaluationResult {
    if (this.state.terminationReason !== null) {
      return this.buildResult(phase, false, [], [null, null]);
    }

    const sub0 = substeps[0];
    const single = substeps.length === 1;
    const sub1 = substeps.at(-1)!;
    let candidateDetails = null as Map<TerminationReason, string | null> | null;
    const setCandidate = (reason: TerminationReason, msg: string | null): void => {
      if (candidateDetails === null) candidateDetails = new Map();
      if (!candidateDetails.has(reason)) {
        candidateDetails.set(reason, msg);
      } else if (candidateDetails.get(reason) === null && msg !== null) {
        candidateDetails.set(reason, msg);
      }
    };

    // Validate all physical samples, not just the endpoints.
    const comPairs = new Array<{sub: RuleSubstep; start: ReturnType<typeof tryComputeMachineCom>; end: ReturnType<typeof tryComputeMachineCom>}>(substeps.length);
    for (let i = 0; i < substeps.length; i++) {
      const sub = substeps[i]!;
      const sharedStart = i > 0 && sub.bodiesStart === substeps[i - 1]!.bodiesEnd;
      const start = sharedStart ? comPairs[i - 1]!.end : tryComputeMachineCom(sub.bodiesStart);
      const end = tryComputeMachineCom(sub.bodiesEnd);
      comPairs[i] = {sub, start, end};
      if(sub.numericalFailureReason!==null)setCandidate('SIM_NUMERICAL_FAILURE',sub.numericalFailureReason);
      if(sub.invalidDesignReason!=null)setCandidate('INVALID_DESIGN',sub.invalidDesignReason);
      if(sub.vmErrorReason!==null)setCandidate('VM_ERROR',sub.vmErrorReason);
      if(!start.ok)setCandidate('SIM_NUMERICAL_FAILURE',start.reason);
      if(!end.ok)setCandidate('SIM_NUMERICAL_FAILURE',end.reason);
      if(!Number.isFinite(sub.powerEnd.batteryRemainingJ)||!Number.isFinite(sub.powerEnd.cumulativeEnergyJ))setCandidate('SIM_NUMERICAL_FAILURE','Non-finite power/energy state');
      const detail=CourseRulesEvaluator.findNonFiniteSubstepDetail(sub,'sub'+i,sharedStart);
      if(detail!==null)setCandidate('SIM_NUMERICAL_FAILURE',detail);
    }
    const com1EndRes=comPairs.at(-1)!.end;

    // Short-circuit on anomalous numerical / VM failures before geometric sweep.
    if (candidateDetails !== null) {
      const earlyWinner = selectHighestPriorityTerminationReason(Array.from(candidateDetails.keys()));
      if (earlyWinner !== null) {
        this.state.terminationReason = earlyWinner;
        this.state.terminationDetail = candidateDetails.get(earlyWinner) ?? null;
        return this.buildResult(phase, false, [], [null, null]);
      }
    }

    let sweeps:SweptIntervalEvaluation[];
    try {
      const stepDt=mode==='legacy'?1/120:1/(120*substeps.length);
      const reuseGeom=mode==='v14-candidate';
      sweeps=new Array<SweptIntervalEvaluation>(substeps.length);
      let prevCache: SweptEndpointCache | undefined;
      for(let i=0;i<substeps.length;i++){
        const cp=comPairs[i]!;
        const cStart=(cp.start as {ok:true;com:ReadonlyVec3}).com;
        const cEnd=(cp.end as {ok:true;com:ReadonlyVec3}).com;
        if (i === 0 && reuseGeom && this.immutableSnapshots) {
          prevCache = this.matchingEndpoint(cp.sub.bodiesStart, cStart);
        }
        const nextCache: SweptEndpointCache | undefined = reuseGeom && (this.immutableSnapshots || i + 1 < substeps.length)
          ? { bodies: cp.sub.bodiesEnd, com: cEnd, quats: new Array(this.colliders.length), measured: new Array(this.colliders.length) }
          : undefined;
        sweeps[i]=evaluateSweptInterval(cp.sub.bodiesStart,cp.sub.bodiesEnd,this.colliders,this.course.limits,mode,stepDt,reuseGeom,cStart,cEnd,prevCache,nextCache);
        prevCache=nextCache;
      }
      this.lastEndpoint = prevCache;
    }catch(err){
      this.state.terminationReason='SIM_NUMERICAL_FAILURE';
      this.state.terminationDetail=err instanceof Error?err.message:String(err);
      return this.buildResult(phase,false,[],[null,null]);
    }
    const sweep0=sweeps[0]!,sweep1=sweeps[sweeps.length-1]!;
    let maxRad=0,tickEnvelopeViolated=false,tickOutOfBounds=false,tickFellBelowPlane=false;
    for(let i=0;i<sweeps.length;i++){
      const sw=sweeps[i]!;
      if(sw.maxDynamicRadiusM>maxRad)maxRad=sw.maxDynamicRadiusM;
      if(sw.envelopeViolated)tickEnvelopeViolated=true;
      if(sw.outOfBounds)tickOutOfBounds=true;
      if(sw.fellBelowPlane)tickFellBelowPlane=true;
    }
    if(maxRad>this.state.maxDynamicRadiusObservedM)this.state.maxDynamicRadiusObservedM=maxRad;
    for(const sub of substeps)this.state.airborneSubsteps=sub.hasExternalContact?0:this.state.airborneSubsteps+2/substeps.length;

    // 3. SETTLING PHASE (phase === 0)
    if (phase === 0) {
      if (tickEnvelopeViolated) {
        this.state.envelopeViolated = true;
        setCandidate('INVALID_DESIGN', 'Dynamic envelope exceeded during settling');
      }
      if (tickFellBelowPlane) {
        setCandidate('INVALID_DESIGN', 'Fell below fall plane during settling');
      }
      if (tickOutOfBounds) {
        setCandidate('INVALID_DESIGN', 'Out of bounds during settling');
      }

      const nextSettlingTicks = this.state.settlingTicksCompleted + 1;
      const comEnd = (com1EndRes as { readonly ok: true; readonly com: ReadonlyVec3 }).com;
      const comS = normalizeZero(-comEnd[2]);
      const comX = normalizeZero(comEnd[0]);

      if (nextSettlingTicks >= this.course.limits.settlingTicks) {
        const dx = comX - this.course.startPose.spawnXM;
        const ds = comS - this.course.startPose.spawnSM;
        const driftM = Math.sqrt(dx * dx + ds * ds);
        if (driftM > this.course.limits.maxSettlingDriftM) {
          setCandidate(
            'INVALID_DESIGN',
            `Settling horizontal drift ${driftM}m exceeds limit ${this.course.limits.maxSettlingDriftM}m`,
          );
        }

        const evalLimits = this.course.limits as CourseEvaluationLimits;
        const maxSettlingLinVelMS =
          evalLimits.maxSettlingLinVelMS ?? DEFAULT_MAX_SETTLING_LIN_VEL_MS;
        const maxSettlingAngVelRadS =
          evalLimits.maxSettlingAngVelRadS ?? DEFAULT_MAX_SETTLING_ANG_VEL_RAD_S;
        for (let bIdx = 0; bIdx < sub1.bodiesEnd.length; bIdx++) {
          const body = sub1.bodiesEnd[bIdx]!;
          const [vx, vy, vz] = body.linvel;
          const [wx, wy, wz] = body.angvel;
          if (
            !Number.isFinite(vx) ||
            !Number.isFinite(vy) ||
            !Number.isFinite(vz) ||
            !Number.isFinite(wx) ||
            !Number.isFinite(wy) ||
            !Number.isFinite(wz)
          ) {
            setCandidate(
              'SIM_NUMERICAL_FAILURE',
              `Non-finite residual velocity on body ${body.bodyIndex} at settling end`,
            );
            break;
          }
          const linSpeed = Math.hypot(vx, vy, vz);
          if (linSpeed > maxSettlingLinVelMS) {
            setCandidate(
              'INVALID_DESIGN',
              `Settling residual linear velocity ${linSpeed}m/s on body ${body.bodyIndex} exceeds limit ${maxSettlingLinVelMS}m/s`,
            );
          }
          const angSpeed = Math.hypot(wx, wy, wz);
          if (angSpeed > maxSettlingAngVelRadS) {
            setCandidate(
              'INVALID_DESIGN',
              `Settling residual angular velocity ${angSpeed}rad/s on body ${body.bodyIndex} exceeds limit ${maxSettlingAngVelRadS}rad/s`,
            );
          }
        }
      }

      const hasAbnormalFailure =
        candidateDetails !== null && (
          candidateDetails.has('SIM_NUMERICAL_FAILURE') ||
          candidateDetails.has('VM_ERROR') ||
          candidateDetails.has('HOST_ABORT')
        );

      if (!hasAbnormalFailure) {
        this.state.settlingTicksCompleted = nextSettlingTicks;
        if (this.state.settlingTicksCompleted >= this.course.limits.settlingTicks) {
          this.state.originM = comS;
          this.state.maxProjectionM = comS;
          this.state.progressDistanceM = 0;
          this.state.progress = 0;
          if (candidateDetails === null || candidateDetails.size === 0) {
            this.state.phase = 1;
          }
        }
      }

      if (candidateDetails !== null) {
        const winner = selectHighestPriorityTerminationReason(Array.from(candidateDetails.keys()));
        if (winner !== null) {
          this.state.terminationReason = winner;
          this.state.terminationDetail = candidateDetails.get(winner) ?? null;
        }
      }

      const tickIsLegal = !tickEnvelopeViolated && !tickOutOfBounds && !tickFellBelowPlane;
      return this.buildResult(0, tickIsLegal, [], [sweep0, single ? null : sweep1], sweeps);
    }

    // 4. COMPETITION PHASE (phase === 1)
    this.state.phase = 1;

    if (tickEnvelopeViolated) {
      this.state.envelopeViolated = true;
      setCandidate('ENVELOPE_LIMIT', 'Dynamic envelope limit exceeded');
    }

    if (tickOutOfBounds) {
      this.state.outOfBoundsTicks += 1;
      if (this.state.outOfBoundsTicks >= this.course.limits.maxOutOfBoundsTicks) {
        setCandidate(
          'OUT_OF_BOUNDS',
          `Cumulative out-of-bounds ticks reached ${this.state.outOfBoundsTicks}`,
        );
      }
    }

    if (tickFellBelowPlane) {
      setCandidate('OUT_OF_BOUNDS', 'All colliders fell below fall plane');
    }

    const tickIsLegal = !tickEnvelopeViolated && !tickOutOfBounds && !tickFellBelowPlane;
    const newlyConfirmedGateIndices: number[] = [];

    if (!tickIsLegal && this.state.pendingGate) {
      // Spec 8.2: OOB or envelope violation while pending resets pendingGate and requires re-crossing.
      this.state.pendingGate = false;
    }

    this.state.competitionTicksCompleted += 1;

    // Endurance battery/energy telemetry tracking.
    this.state.enduranceLastBatteryRemainingJ = normalizeZero(sub1.powerEnd.batteryRemainingJ);
    this.state.enduranceCumulativeEnergyJ = normalizeZero(sub1.powerEnd.cumulativeEnergyJ);
    if (
      this.isEnduranceLab &&
      this.state.enduranceDepletionTick === null &&
      sub1.powerEnd.batteryRemainingJ <= 0
    ) {
      this.state.enduranceDepletionTick = this.state.competitionTicksCompleted;
    }

    let finishedThisTick = false;

    if (tickIsLegal) {
      for (let sIdx = 0; sIdx < substeps.length; sIdx++) {
        const cp = comPairs[sIdx]!;
        const sub = cp.sub;
        const comStart = (cp.start as {ok:true;com:ReadonlyVec3}).com;
        const comEnd = (cp.end as {ok:true;com:ReadonlyVec3}).com;
        const sStart = normalizeZero(-comStart[2]);
        const sEnd = normalizeZero(-comEnd[2]);
        // Swept geometry has already validated every collider. The exact
        // trailing-edge calculation is needed only for gate confirmation or
        // contact-step clearance; retain eager behavior for legacy callers.
        let trailingMinS: number | undefined = deferGateSupport ? undefined : computeMachineWorldSupport(sub.bodiesEnd, this.colliders).minS;
        const getTrailingMinS = () => trailingMinS ??= computeMachineWorldSupport(sub.bodiesEnd, this.colliders).minS;

        if (this.isContactStepLab) {
          if (sub.touchedStepCollider) {
            this.state.contactStepTouched = true;
          }
          if (getTrailingMinS() >= this.contactStepEndSM) {
            this.state.contactStepCleared = true;
          }
        }

        if (this.isEnduranceLab) {
          // Legal XZ COM displacement accumulation.
          const dx = comEnd[0] - comStart[0];
          const dz = comEnd[2] - comStart[2];
          this.state.enduranceDistanceM = normalizeZero(
            this.state.enduranceDistanceM + Math.sqrt(dx * dx + dz * dz),
          );
          this.state.progressDistanceM = this.state.enduranceDistanceM;
          const maxSubS = Math.max(sStart, sEnd);
          if (maxSubS > this.state.maxProjectionM) {
            this.state.maxProjectionM = normalizeZero(maxSubS);
          }

          // Alternating forward (s < 36 -> s >= 36) then reverse (s > 4 -> s <= 4)
          // legal crossing transitions (re-entering in-bounds past the plane does not credit).
          if (this.state.enduranceNextTarget === 'forward36') {
            if (sStart < ENDURANCE_FORWARD_TARGET_S_M && sEnd >= ENDURANCE_FORWARD_TARGET_S_M) {
              this.state.enduranceShuttleCount += 1;
              this.state.enduranceNextTarget = 'reverse4';
            }
          } else {
            if (sStart > ENDURANCE_REVERSE_TARGET_S_M && sEnd <= ENDURANCE_REVERSE_TARGET_S_M) {
              this.state.enduranceShuttleCount += 1;
              this.state.enduranceNextTarget = 'forward36';
            }
          }
          continue;
        }

        // Standard / Practice / Non-Endurance LAB Gate State Machine (ascending sM order).
        while (this.state.nextGateCursor < this.sortedGates.length) {
          const gate = this.sortedGates[this.state.nextGateCursor]!;

          if (this.state.pendingGate) {
            if (sEnd < gate.sM) {
              // COM crossed backward behind gate plane -> cancel pending and require re-crossing.
              this.state.pendingGate = false;
              break;
            }
          } else {
            // Check forward COM crossing of gate plane s = gate.sM.
            if (sStart < gate.sM && sEnd >= gate.sM) {
              const ds = sEnd - sStart;
              const alpha = ds > 0 ? (gate.sM - sStart) / ds : 1;
              const xCross = comStart[0] + alpha * (comEnd[0] - comStart[0]);
              const yCross = comStart[1] + alpha * (comEnd[1] - comStart[1]);
              if (isGateWindowValid(gate, xCross, yCross)) {
                this.state.pendingGate = true;
              } else {
                break;
              }
            } else if (sStart === gate.sM && sEnd > gate.sM) {
              if (isGateWindowValid(gate, comStart[0], comStart[1])) {
                this.state.pendingGate = true;
              } else {
                break;
              }
            } else {
              break;
            }
          }

          // Trailing-edge confirmation (allowed on the same substep/tick as COM crossing).
          if (this.state.pendingGate) {
            if (getTrailingMinS() >= gate.sM) {
              this.state.confirmedGateIndex = gate.index;
              this.state.pendingGate = false;
              this.state.nextGateCursor += 1;
              newlyConfirmedGateIndices.push(gate.index);
              if (gate.isGoal) {
                finishedThisTick = true;
                setCandidate('FINISHED', null);
                break;
              }
            } else {
              break;
            }
          }
        }

        // Progress update on legal substep (clamped below next unconfirmed gate).
        const maxSubS = Math.max(sStart, sEnd);
        if (finishedThisTick) {
          const finishProj = Math.max(this.course.lengthM, maxSubS);
          if (finishProj > this.state.maxProjectionM) {
            this.state.maxProjectionM = normalizeZero(finishProj);
          }
          this.state.progressDistanceM = normalizeZero(
            Math.max(0, this.course.lengthM - this.state.originM),
          );
          this.state.progress = 1;
          break;
        } else {
          const nextGate = this.sortedGates[this.state.nextGateCursor];
          const clampedSubS =
            nextGate !== undefined
              ? Math.min(maxSubS, nextGate.sM - GATE_PROGRESS_EPSILON_M)
              : maxSubS;
          if (clampedSubS > this.state.maxProjectionM) {
            this.state.maxProjectionM = normalizeZero(clampedSubS);
          }
          const denom = this.course.lengthM - this.state.originM;
          const distM = Math.max(0, this.state.maxProjectionM - this.state.originM);
          this.state.progressDistanceM = normalizeZero(distM);
          const rawP = denom > 0 ? distM / denom : 0;
          this.state.progress = normalizeZero(
            Math.min(UNFINISHED_PROGRESS_CAP, Math.max(0, rawP)),
          );
        }
      }
    }

    if (this.state.competitionTicksCompleted >= this.course.limits.maxRunTicks) {
      setCandidate('TIME_LIMIT', 'Maximum run ticks reached');
    }

    if (candidateDetails !== null) {
      const winner = selectHighestPriorityTerminationReason(Array.from(candidateDetails.keys()));
      if (winner !== null) {
        this.state.terminationReason = winner;
        this.state.terminationDetail = candidateDetails.get(winner) ?? null;
      }
    }

    return this.buildResult(1, tickIsLegal, newlyConfirmedGateIndices, [sweep0, single ? null : sweep1], sweeps);
  }

  private buildResult(
    phase: SimulationPhase,
    tickIsLegal: boolean,
    newlyConfirmedGateIndices: readonly number[],
    sweeps: readonly [SweptIntervalEvaluation | null, SweptIntervalEvaluation | null],
    allSweeps: readonly SweptIntervalEvaluation[] = [],
  ): OuterTickEvaluationResult {
    return {
      phase,
      tickInPhase:
        phase === 0 ? this.state.settlingTicksCompleted : this.state.competitionTicksCompleted,
      tickIsLegal,
      progress: this.state.progress,
      progressDistanceM: this.state.progressDistanceM,
      confirmedGateIndex: this.state.confirmedGateIndex,
      pendingGate: this.state.pendingGate,
      outOfBoundsTicks: this.state.outOfBoundsTicks,
      envelopeViolated: this.state.envelopeViolated,
      airborneSubsteps: this.state.airborneSubsteps,
      maxDynamicRadiusM: this.state.maxDynamicRadiusObservedM,
      terminationReason: this.state.terminationReason,
      terminationDetail: this.state.terminationDetail,
      newlyConfirmedGateIndices,
      sweeps,
      allSweeps,
    };
  }
}
