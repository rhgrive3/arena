/**
 * FORGE ARENA — Fixed 120Hz/240Hz Headless Simulation Loop & P3/P4/P5 API (Role 7)
 * Compliant with Design Spec v1.3 Sections 5 (#8), 6.1–6.3, 7, 9.1, 9.2, 10.4.
 *
 * Pure deterministic module: zero DOM, Three.js, Node built-ins, wall clock,
 * Math.random, or direct @dimforge/rapier3d-deterministic imports.
 */

import type { MachineIR } from '@forge-arena/assembly';
import {
  ControllerVm,
  VM_SCALE,
  VmError,
  compileController,
  encodeVmStateSection,
  STATE_TAG4_BASE_PAYLOAD_BYTES,
  type ControllerProgram,
  type VmDiagCounts,
  type VmSnapshot,
} from '@forge-arena/controller-vm';
import {
  quatRotateVec3,
  sha256Hex,
  vec3Norm,
  type ReadonlyVec3,
} from '@forge-arena/math';
import {
  DEFAULT_P0_ENGINE_CONFIG,
  P0_PHYSICS_CONFIG,
  P0_WASM_SHA256,
  RapierPhysicsAdapter,
  createEmptyBodyState,
  createEmptyJointState,
  type ActiveContactInfo,
  type BodyState,
  type EngineConfig,
  type JointState,
  type PhysicsAdapter,
} from '@forge-arena/physics-rapier';
import {
  commitOuterTickBatteryLedger,
  computeBatterySoc,
  createInitialBatteryLedger,
  reserveComputerEnergyForOuterTick,
} from './battery-budget';
import { loadEnvironmentIntoAdapter } from './environments';
import {
  DEFAULT_IMPLICIT_SOLVER_CONFIG,
  finalizeMergedContacts,
  mergeMicrostepContacts,
  solveImplicitDriveSubstep,
  type ImplicitDriveCommandLike,
} from './implicit-solver';
import { mapMachineIrToAdapter } from './ir-mapper';
import {
  applyPassiveBrakesAndBearingResistance,
  applySliderSpringDamperForces,
  computeMechanicalAndSpringEnergy,
  type PassiveBrakeCacheEntry,
} from './passive-elements';
import {
  ContactAndAirtimeTracker,
  sampleSensorsToFixedPoint,
  type ContactAndAirtimeCheckpoint,
} from './sensors-contacts';
import { buildSnapshotLayoutMetadata, writeSnapshotToBuffer } from './snapshot';
import {
  computeForgeStateDigest,
  getSimCoreHash,
  type ActuatorStateDigestInput,
} from './state-digest';
import {
  BEARING_RESISTANCE_MAX_NM,
  DEFAULT_CONSTRAINT_ANCHOR_FAIL_M,
  SETTLING_MAX_ANGVEL_RAD_S,
  SETTLING_MAX_COM_XZ_DRIFT_M,
  SETTLING_MAX_COM_Y_RANGE_M,
  SETTLING_MAX_LINVEL_MPS,
  SIM_CONTROL_EVERY_TICKS,
  SIM_DEFAULT_MAX_TICKS,
  SIM_OUTER_DT,
  SIM_SETTLING_TICKS,
  SIM_SETTLING_WINDOW_TICKS,
  SIM_SUBSTEP_DT,
  SIM_TELEMETRY_EVERY_TICKS,
  type ActuatorTelemetry,
  type BatteryLedgerState,
  type EnergyBalanceAudit,
  type EnvironmentSpec,
  type ImplicitSubstepFailureDiagnostic,
  type MappedMachine,
  type P2RuleBodyState,
  type P2RuleCommittedState,
  type P2RuleSubstepReadback,
  type RuleStateSnapshot,
  type RunSummaryResult,
  type SimulationCheckpoint,
  type SimulationConfig,
  type SimulationPhase,
  type SnapshotLayoutMetadata,
  type StateDigestHashes,
  type TelemetryFrame,
  type TerminationReason,
  type TickStepOutcome,
} from './types';

interface LatchedActuatorOutput {
  readonly actuatorId: string;
  readonly mode: 'neutral' | 'drive' | 'brake';
  readonly drive: number;
  readonly brake: number;
}

const WORLD_UP: ReadonlyVec3 = [0, 1, 0];
const EMPTY_COMMAND_MAP: ReadonlyMap<string, ImplicitDriveCommandLike> = new Map();
const EMPTY_SENSOR_MAP: ReadonlyMap<string, bigint> = new Map();
const ZERO_VM_DIAG_COUNTS: Readonly<VmDiagCounts> = Object.freeze({
  divZero: 0,
  modDomain: 0,
  sqrtDomain: 0,
  saturated: 0,
});
const DEFAULT_DIGEST_EVERY_TICKS = 120;
const VM_SCALE_NUM = Number(VM_SCALE);

function normalizeZero(v: number): number {
  return Object.is(v, -0) ? 0 : v;
}

function isFiniteTuple(tuple: readonly number[]): boolean {
  for (let i = 0; i < tuple.length; i++) {
    if (!Number.isFinite(tuple[i])) {
      return false;
    }
  }
  return true;
}

function isBodyStateFinite(state: BodyState): boolean {
  return (
    isFiniteTuple(state.translation) &&
    isFiniteTuple(state.rotation) &&
    isFiniteTuple(state.linvel) &&
    isFiniteTuple(state.angvel) &&
    isFiniteTuple(state.worldCom)
  );
}

function isJointStateFinite(state: JointState): boolean {
  return (
    Number.isFinite(state.position) &&
    Number.isFinite(state.velocity) &&
    Number.isFinite(state.anchorError) &&
    (state.unwrapAngleRad === undefined || Number.isFinite(state.unwrapAngleRad))
  );
}

function createNeutralOutputs(mapped: MappedMachine): LatchedActuatorOutput[] {
  return mapped.actuators.map((a) => ({
    actuatorId: a.actuatorId,
    mode: 'neutral' as const,
    drive: 0,
    brake: 0,
  }));
}

export class HeadlessSimulation {
  private readonly ir: MachineIR;
  private readonly env: EnvironmentSpec;
  private readonly config: SimulationConfig;
  private readonly engineConfig: EngineConfig;
  private readonly adapter: PhysicsAdapter;
  private readonly ownsAdapter: boolean;
  private readonly mapped: MappedMachine;
  private readonly vm: ControllerVm | null;
  private readonly contactTracker: ContactAndAirtimeTracker;
  private readonly snapshotLayout: SnapshotLayoutMetadata;
  private readonly hashes: StateDigestHashes;
  private readonly bearingResistanceNm: number;
  private readonly physicsMicroSubsteps: number;
  private readonly settlingTicks: number;
  private readonly maxCompetitionTicks: number;
  private readonly digestEveryTicks: number;

  private phase: SimulationPhase;
  private tick = 0;
  private settled: boolean;
  private terminated = false;
  private reason: TerminationReason | null = null;
  private disposed = false;

  private battery: BatteryLedgerState;
  private latchedOutputs: LatchedActuatorOutput[];
  private lastActuatorCurrentsA: number[];
  private lastActuatorDrive: number[];
  private lastActuatorBrake: number[];
  private lastActuatorTorqueNm: number[];
  private lastActuatorAvgVoltageV: number[];
  private lastSubstepZ: number[];
  private manualCommands: Readonly<Record<string, { readonly command: number; readonly brake: boolean }>> = {};
  private lastSubstepDriveMode: ('neutral' | 'drive' | 'brake')[];

  private settlingComYMin: number[];
  private settlingComYMax: number[];
  private settlingFailedReason: string | null = null;

  private totalSolverEvals = 0;
  private maxSolverResidualRadS = 0;
  private lastTickSolverEvals = 0;
  private lastTickMaxResidualRadS = 0;
  private lastTickBusPowerW = 0;
  private lastFailureDiagnostic: ImplicitSubstepFailureDiagnostic | undefined = undefined;
  private lastRuleState: RuleStateSnapshot | null = null;
  private extensionStateBytes: Uint8Array = new Uint8Array(0);

  private readonly passiveBrakeCache = new Map<string, PassiveBrakeCacheEntry>();

  private readonly contactCheckpoints = new WeakMap<
    SimulationCheckpoint,
    ContactAndAirtimeCheckpoint
  >();

  private readonly tmpBodyState: BodyState = createEmptyBodyState();
  private readonly tmpJointState: JointState = createEmptyJointState();

  constructor(
    ir: MachineIR,
    env: EnvironmentSpec,
    config: SimulationConfig = {},
    customAdapter?: PhysicsAdapter,
  ) {
    if (ir.schemaVersion === '1.1' || ir.catalogVersion === 'ground-1.2') {
      throw new Error('v1.4 machines require V14PhysicsSimulation');
    }
    this.ir = ir;
    this.env = env;
    this.config = config;

    const requestedMicroSubsteps =
      config.solverConfig?.physicsMicroSubsteps ??
      DEFAULT_IMPLICIT_SOLVER_CONFIG.physicsMicroSubsteps;
    if (!Number.isInteger(requestedMicroSubsteps) || requestedMicroSubsteps < 1) {
      throw new RangeError(
        `physicsMicroSubsteps must be a positive integer, got ${String(requestedMicroSubsteps)}`,
      );
    }
    this.physicsMicroSubsteps = requestedMicroSubsteps;

    const mergedEngineConfig: EngineConfig = {
      ...DEFAULT_P0_ENGINE_CONFIG,
      ...(config.engineConfig ?? {}),
      ...(this.physicsMicroSubsteps > 1
        ? { substepDt: SIM_SUBSTEP_DT / this.physicsMicroSubsteps }
        : {}),
    };
    this.engineConfig = mergedEngineConfig;

    this.ownsAdapter = customAdapter === undefined;
    this.adapter = customAdapter ?? new RapierPhysicsAdapter(this.engineConfig);

    try {
      const envColliderIds = loadEnvironmentIntoAdapter(
        this.adapter,
        env,
        this.engineConfig.defaultRestitution,
      );

      this.mapped = mapMachineIrToAdapter(this.adapter, ir, env, {
        ccdEnabled: config.ccdEnabled ?? true,
        defaultRestitution: this.engineConfig.defaultRestitution,
        envColliderIds,
      });

      if (ir.controller) {
        const actuatorIds = this.mapped.actuators.map((a) => a.actuatorId);
        const sensorIds = this.mapped.sensors.map((s) => s.sensorId);
        const controllerProgram: ControllerProgram = {
          registers: ir.controller.registers,
          program: ir.controller.program as ControllerProgram['program'],
        };
        const vmOptions = {
          actuatorIds,
          sensorIds,
          constRawTokens: ir.controller.constRawTokens,
        };
        compileController(controllerProgram, vmOptions);
        this.vm = new ControllerVm(controllerProgram, vmOptions);
      } else {
        this.vm = null;
      }
    } catch (err) {
      if (this.ownsAdapter) {
        this.adapter.dispose();
      }
      throw err;
    }

    this.contactTracker = new ContactAndAirtimeTracker(this.mapped);
    this.snapshotLayout = buildSnapshotLayoutMetadata(this.mapped);

    this.hashes = {
      physicsHash: config.hashes?.physicsHash ?? sha256Hex(JSON.stringify(P0_PHYSICS_CONFIG)),
      rulesetHash: config.hashes?.rulesetHash ?? sha256Hex('forge-arena:p2:ruleset:default'),
      catalogHash: config.hashes?.catalogHash ?? sha256Hex(ir.catalogVersion),
      engineHash: config.hashes?.engineHash ?? P0_WASM_SHA256,
      courseHash: config.hashes?.courseHash ?? env.courseHash,
      simCoreHash: config.hashes?.simCoreHash ?? getSimCoreHash(),
    };

    this.bearingResistanceNm = config.bearingResistanceNm ?? BEARING_RESISTANCE_MAX_NM;
    this.settlingTicks = config.skipSettling ? 0 : (config.settlingTicks ?? SIM_SETTLING_TICKS);
    this.maxCompetitionTicks = config.maxCompetitionTicks ?? SIM_DEFAULT_MAX_TICKS;
    this.digestEveryTicks = config.digestEveryTicks ?? DEFAULT_DIGEST_EVERY_TICKS;

    if (this.settlingTicks <= 0) {
      this.phase = 'COMPETITION';
      this.settled = true;
    } else {
      this.phase = 'SETTLING';
      this.settled = false;
    }

    this.battery = createInitialBatteryLedger(
      this.mapped.hasBattery,
      this.mapped.batteryCapacityJ,
      this.mapped.batteryMaxDischargeW,
    );

    const actCount = this.mapped.actuators.length;
    this.latchedOutputs = createNeutralOutputs(this.mapped);
    this.lastActuatorCurrentsA = new Array<number>(actCount).fill(0);
    this.lastActuatorDrive = new Array<number>(actCount).fill(0);
    this.lastActuatorBrake = new Array<number>(actCount).fill(0);
    this.lastActuatorTorqueNm = new Array<number>(actCount).fill(0);
    this.lastActuatorAvgVoltageV = new Array<number>(actCount).fill(0);
    this.lastSubstepZ = new Array<number>(actCount).fill(0);
    this.lastSubstepDriveMode = new Array<'neutral' | 'drive' | 'brake'>(actCount).fill('neutral');

    const bodyCount = this.mapped.bodies.length;
    this.settlingComYMin = new Array<number>(bodyCount).fill(Number.POSITIVE_INFINITY);
    this.settlingComYMax = new Array<number>(bodyCount).fill(Number.NEGATIVE_INFINITY);
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('HeadlessSimulation has been disposed');
    }
  }

  private shouldComputeDigest(): boolean {
    if (this.terminated) return true;
    if (this.config.computeDigestEveryTick) return true;
    return this.digestEveryTicks > 0 && this.tick > 0 && this.tick % this.digestEveryTicks === 0;
  }

  private shouldEmitTelemetry(): boolean {
    return this.terminated || (this.tick > 0 && this.tick % SIM_TELEMETRY_EVERY_TICKS === 0);
  }

  private buildCommandsMap(): Map<string, ImplicitDriveCommandLike> {
    const map = new Map<string, ImplicitDriveCommandLike>();
    for (let i = 0; i < this.latchedOutputs.length; i++) {
      const out = this.latchedOutputs[i]!;
      map.set(out.actuatorId, out);
    }
    return map;
  }

  private clearLatchedOutputs(): void {
    this.latchedOutputs = createNeutralOutputs(this.mapped);
  }

  private stepPassiveSubstep(
    commandsByActuatorId: ReadonlyMap<string, ImplicitDriveCommandLike>,
    powerAvailable: boolean,
  ): ActiveContactInfo[] {
    if (this.physicsMicroSubsteps === 1) {
      this.adapter.clearForcesAndTorques();
      applyPassiveBrakesAndBearingResistance(
        this.adapter,
        this.mapped,
        commandsByActuatorId,
        powerAvailable,
        this.bearingResistanceNm,
        this.passiveBrakeCache,
      );
      applySliderSpringDamperForces(this.adapter, this.mapped);
      this.adapter.stepSubstep();
      return this.adapter.getActiveContacts();
    }

    const contactUnion = new Map<string, ActiveContactInfo>();
    for (let m = 0; m < this.physicsMicroSubsteps; m++) {
      this.adapter.clearForcesAndTorques();
      applyPassiveBrakesAndBearingResistance(
        this.adapter,
        this.mapped,
        commandsByActuatorId,
        powerAvailable,
        this.bearingResistanceNm,
        this.passiveBrakeCache,
      );
      applySliderSpringDamperForces(this.adapter, this.mapped);
      this.adapter.stepSubstep();
      mergeMicrostepContacts(contactUnion, this.adapter.getActiveContacts());
    }
    return finalizeMergedContacts(contactUnion);
  }

  /** Canonical body ordering shared with assembly, snapshots, and state digest. */
  readRuleBodies(): readonly P2RuleBodyState[] {
    return this.mapped.bodies.map<P2RuleBodyState>((body) => {
      const st = this.adapter.getBodyState(body.bodyId);
      return {
        bodyIndex: body.bodyIndex,
        massKg: body.massKg,
        position: [st.translation[0], st.translation[1], st.translation[2]],
        rotation: [st.rotation[0], st.rotation[1], st.rotation[2], st.rotation[3]],
        linvel: [st.linvel[0], st.linvel[1], st.linvel[2]],
        angvel: [st.angvel[0], st.angvel[1], st.angvel[2]],
        isSleeping: st.isSleeping,
      };
    });
  }

  setManualCommands(commands: Readonly<Record<string, { readonly command: number; readonly brake: boolean }>>): void {
    if (!this.config.manualControlMode) throw new Error('Manual commands are restricted to LAB manual runs');
    const validated: Record<string, { command: number; brake: boolean }> = Object.create(null);
    for (const [id, value] of Object.entries(commands)) {
      if (!this.mapped.actuatorById.has(id) || !value || !Number.isFinite(value.command) || Math.abs(value.command) > 1 || typeof value.brake !== 'boolean') {
        throw new Error('Invalid manual actuator command: ' + id);
      }
      validated[id] = { command: value.brake ? 0 : value.command, brake: value.brake };
    }
    this.manualCommands = validated;
  }

  readRuleSensors(): Readonly<Record<string, number>> {
    const current = new Map(this.mapped.actuators.map((a, i) => [a.actuatorId, this.lastActuatorCurrentsA[i] ?? 0]));
    const sampled = sampleSensorsToFixedPoint({
      adapter: this.adapter, mapped: this.mapped, contactSnapshot: this.contactTracker.getSnapshot(),
      batterySoc: computeBatterySoc(this.battery), actuatorCurrentsA: current, centerlineX: this.env.centerlineX,
    });
    return Object.fromEntries(sampled.rawValues);
  }

  readRuleCommittedState(): P2RuleCommittedState {
    const contacts = this.contactTracker.getSnapshot();
    return {
      bodies: this.readRuleBodies(),
      jointsEnd: this.mapped.joints.map((joint) => {
        const st = this.adapter.getJointState(joint.jointId);
        return { jointIndex: joint.jointIndex, positionOrAngle: st.position, velocity: st.velocity, unwrappedAngle: st.unwrapAngleRad ?? st.position };
      }),
      powerEnd: {
        batteryRemainingJ: this.battery.remainingJ,
        cumulativeEnergyJ: this.battery.cumulativeEnergyJ,
        actuators: this.mapped.actuators.map((_, i) => ({ command: this.lastActuatorDrive[i] ?? 0, actualCurrentA: this.lastActuatorCurrentsA[i] ?? 0, passiveBrake: this.lastActuatorBrake[i] ?? 0 })),
      },
      vmTag4Payload: this.vm ? encodeVmStateSection(this.vm, this.vm.actuatorOrder) : new Uint8Array(STATE_TAG4_BASE_PAYLOAD_BYTES),
      contactsEnd: contacts.latchedContact.map((latchedContact, i) => ({ latchedContact, contactNow: contacts.contactNow[i] ?? false })),
    };
  }

  private readRuleSubstep(
    bodiesStart: readonly P2RuleBodyState[],
    contacts: readonly ActiveContactInfo[],
    landingCountBefore: number,
    solverTrialCount: number,
    energySpentJ: number,
    commandsPowered: boolean,
    accounting: readonly import('./types').MotorStepAccounting[] = [],
  ): P2RuleSubstepReadback {
    const landing = this.contactTracker.getAirtimeDiagnostics();
    const didLand = landing.landingCount > landingCountBefore;
    return {
      bodiesStart,
      bodiesEnd: this.readRuleBodies(),
      jointsEnd: this.mapped.joints.map((joint) => {
        const st = this.adapter.getJointState(joint.jointId);
        return { jointIndex: joint.jointIndex, positionOrAngle: st.position, velocity: st.velocity, unwrappedAngle: st.unwrapAngleRad ?? st.position };
      }),
      activeContacts: contacts.map((c) => ({ ...c, normal: [c.normal[0], c.normal[1], c.normal[2]] })),
      landingPreRelSpeedMps: didLand ? landing.lastLandingNormalRelVelMps : null,
      landingImpulseNs: didLand ? landing.lastLandingNormalImpulseNs : null,
      solverTrialCount,
      powerEnd: {
        batteryRemainingJ: Math.max(0, this.battery.remainingJ - energySpentJ),
        cumulativeEnergyJ: this.battery.cumulativeEnergyJ + energySpentJ,
        actuators: this.latchedOutputs.map((cmd, i) => ({
          command: commandsPowered ? cmd.drive : 0,
          actualCurrentA: commandsPowered ? (accounting[i]?.currentA ?? 0) : 0,
          passiveBrake: commandsPowered ? cmd.brake : 0,
        })),
      },
    };
  }

  private stepSettlingTick(): TickStepOutcome {
    this.contactTracker.beginOuterTick();

    const ruleSubsteps: P2RuleSubstepReadback[] = [];
    for (let sub = 0; sub < 2; sub++) {
      const before = this.config.captureRuleSubsteps ? this.readRuleBodies() : null;
      const landingCount = before ? this.contactTracker.getAirtimeDiagnostics().landingCount : 0;
      const substepContacts = this.stepPassiveSubstep(EMPTY_COMMAND_MAP, false);
      this.contactTracker.recordSubstepContacts(
        substepContacts,
        this.adapter,
        SIM_SUBSTEP_DT,
      );
      if (before) ruleSubsteps.push(this.readRuleSubstep(before, substepContacts, landingCount, 0, 0, false));
    }

    this.contactTracker.commitOuterTickContacts();
    this.tick += 1;

    // At tick settlingTicks - 4, reset contact latches so competition tick 0 observes
    // the last 4 settling ticks (Spec 3.2).
    if (this.tick === this.settlingTicks - SIM_CONTROL_EVERY_TICKS) {
      this.contactTracker.resetForSettlingWindow();
    }

    // Validate settling invariants (Spec 5 #8)
    let totalMass = 0;
    let comX = 0;
    let comZ = 0;
    const inFinalWindow = this.tick >= this.settlingTicks - SIM_SETTLING_WINDOW_TICKS;
    let failureReason: string | null = null;

    for (let i = 0; i < this.mapped.bodies.length; i++) {
      const bodyInfo = this.mapped.bodies[i]!;
      const irBody = this.ir.bodies[i]!;
      this.adapter.getBodyState(bodyInfo.bodyId, this.tmpBodyState);

      if (!isBodyStateFinite(this.tmpBodyState)) {
        failureReason = `Non-finite body state during settling on body "${bodyInfo.bodyId}"`;
        break;
      }

      const m = bodyInfo.massKg;
      totalMass += m;
      comX += m * this.tmpBodyState.worldCom[0];
      comZ += m * this.tmpBodyState.worldCom[2];

      // All collider world positions must stay within env.startArea
      for (let c = 0; c < irBody.colliders.length; c++) {
        const col = irBody.colliders[c]!;
        const rWorld = quatRotateVec3(this.tmpBodyState.rotation, col.localPosition);
        const wx = this.tmpBodyState.worldCom[0] + rWorld[0];
        const wz = this.tmpBodyState.worldCom[2] + rWorld[2];
        if (
          wx < this.env.startArea.minX ||
          wx > this.env.startArea.maxX ||
          wz < this.env.startArea.minZ ||
          wz > this.env.startArea.maxZ
        ) {
          failureReason = `Collider "${col.colliderId}" left startArea during settling at (${wx.toFixed(4)}, ${wz.toFixed(4)})`;
          break;
        }
      }
      if (failureReason !== null) break;

      if (inFinalWindow) {
        const linSpeed = vec3Norm(this.tmpBodyState.linvel);
        const angSpeed = vec3Norm(this.tmpBodyState.angvel);
        if (linSpeed > SETTLING_MAX_LINVEL_MPS) {
          failureReason = `Body "${bodyInfo.bodyId}" linear speed ${linSpeed.toFixed(4)} m/s exceeds ${SETTLING_MAX_LINVEL_MPS} m/s in settling period`;
          break;
        }
        if (angSpeed > SETTLING_MAX_ANGVEL_RAD_S) {
          failureReason = `Body "${bodyInfo.bodyId}" angular speed ${angSpeed.toFixed(4)} rad/s exceeds ${SETTLING_MAX_ANGVEL_RAD_S} rad/s in settling period`;
          break;
        }
        const cy = this.tmpBodyState.worldCom[1];
        if (cy < this.settlingComYMin[i]!) this.settlingComYMin[i] = cy;
        if (cy > this.settlingComYMax[i]!) this.settlingComYMax[i] = cy;
        const yRange = this.settlingComYMax[i]! - this.settlingComYMin[i]!;
        if (yRange > SETTLING_MAX_COM_Y_RANGE_M) {
          failureReason = `Body "${bodyInfo.bodyId}" COM Y range ${yRange.toFixed(5)} m exceeds ${SETTLING_MAX_COM_Y_RANGE_M} m in settling period`;
          break;
        }
      }
    }

    if (failureReason === null && totalMass > 0) {
      comX /= totalMass;
      comZ /= totalMass;
      const xzDrift = Math.hypot(
        comX - this.mapped.initialCom[0],
        comZ - this.mapped.initialCom[2],
      );
      if (xzDrift > SETTLING_MAX_COM_XZ_DRIFT_M) {
        failureReason = `Overall COM XZ drift ${xzDrift.toFixed(5)} m exceeds ${SETTLING_MAX_COM_XZ_DRIFT_M} m during settling`;
      }
    }

    this.lastTickSolverEvals = 0;
    this.lastTickMaxResidualRadS = 0;
    this.lastTickBusPowerW = 0;

    let stateDigest: string | undefined;
    let telemetry: TelemetryFrame | undefined;

    if (failureReason !== null) {
      this.settlingFailedReason = failureReason;
      this.terminated = true;
      this.reason = 'INVALID_DESIGN';
      stateDigest = this.shouldComputeDigest() ? this.getStateDigest() : undefined;
      telemetry = this.shouldEmitTelemetry() ? this.getTelemetry() : undefined;
    } else if (this.tick >= this.settlingTicks) {
      // Evaluate final settling tick (e.g. tick 360) digest & telemetry BEFORE phase transition (R1-08).
      stateDigest = this.shouldComputeDigest() ? this.getStateDigest() : undefined;
      telemetry = this.shouldEmitTelemetry() ? this.getTelemetry() : undefined;
      // Transition cleanly to COMPETITION without rewriting positions or velocities (Spec 5 #8).
      this.phase = 'COMPETITION';
      this.tick = 0;
      this.settled = true;
    } else {
      stateDigest = this.shouldComputeDigest() ? this.getStateDigest() : undefined;
      telemetry = this.shouldEmitTelemetry() ? this.getTelemetry() : undefined;
    }

    return {
      phase: this.phase,
      tick: this.tick,
      committed: true,
      terminated: this.terminated,
      reason: this.reason,
      solverEvalCount: 0,
      maxResidualRadS: 0,
      ...(stateDigest !== undefined ? { stateDigest } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
      ...(ruleSubsteps.length === 2 ? { substeps: [ruleSubsteps[0]!, ruleSubsteps[1]!] as const } : {}),
    };
  }

  private stepCompetitionTick(): TickStepOutcome {
    // Take full outer-tick checkpoint BEFORE mutating any state (Spec 6.1)
    const outerCheckpoint = this.takeCheckpoint();

    // Reserve computer energy (2 W * dt) at start of outer tick
    const reservation = reserveComputerEnergyForOuterTick(this.battery, SIM_OUTER_DT);
    const powerAvailable = reservation.powerAvailable;

    if (!powerAvailable) {
      this.clearLatchedOutputs();
      if (this.vm && !this.config.manualControlMode) {
        this.vm.step({
          tick: this.tick,
          powered: false,
          sensors: EMPTY_SENSOR_MAP,
        });
      }
    } else if (this.tick % SIM_CONTROL_EVERY_TICKS === 0) {
      // Sample sensors to fixed-point and step ControllerVm
      const actuatorCurrentsMap = new Map<string, number>();
      for (let i = 0; i < this.mapped.actuators.length; i++) {
        actuatorCurrentsMap.set(
          this.mapped.actuators[i]!.actuatorId,
          this.lastActuatorCurrentsA[i] ?? 0,
        );
      }

      let sampledFixed: ReadonlyMap<string, bigint>;
      try {
        const sampled = sampleSensorsToFixedPoint({
          adapter: this.adapter,
          mapped: this.mapped,
          contactSnapshot: this.contactTracker.getSnapshot(),
          batterySoc: computeBatterySoc(this.battery),
          actuatorCurrentsA: actuatorCurrentsMap,
          centerlineX: this.env.centerlineX,
        });
        sampledFixed = sampled.fixedValues;
      } catch {
        this.restoreCheckpoint(outerCheckpoint);
        this.terminated = true;
        this.reason = 'SIM_NUMERICAL_FAILURE';
        return {
          phase: this.phase,
          tick: this.tick,
          committed: false,
          terminated: true,
          reason: 'SIM_NUMERICAL_FAILURE',
          solverEvalCount: 0,
          maxResidualRadS: 0,
          stateDigest: this.getStateDigest(),
          telemetry: this.getTelemetry(),
        };
      }

      if (this.config.manualControlMode) {
        this.latchedOutputs = this.mapped.actuators.map((a) => {
          const cmd = this.manualCommands[a.actuatorId];
          const drive = cmd?.brake ? 0 : (cmd?.command ?? 0);
          const brake = cmd?.brake ? 1 : 0;
          return { actuatorId: a.actuatorId, mode: brake ? 'brake' : drive ? 'drive' : 'neutral', drive, brake };
        });
      } else if (this.vm) {
        try {
          const vmOut = this.vm.step({
            tick: this.tick,
            powered: true,
            sensors: sampledFixed,
          });

          const nextLatched: LatchedActuatorOutput[] = [];
          for (let i = 0; i < this.mapped.actuators.length; i++) {
            const act = this.mapped.actuators[i]!;
            const driveFixed = vmOut.driveOutputs.get(act.actuatorId) ?? 0n;
            const brakeFixed = vmOut.brakeOutputs.get(act.actuatorId) ?? 0n;
            const drive = normalizeZero(Number(driveFixed) / VM_SCALE_NUM);
            const brake = normalizeZero(Number(brakeFixed) / VM_SCALE_NUM);

            let mode: 'neutral' | 'drive' | 'brake';
            if (brake > 0) {
              mode = 'brake';
            } else if (drive !== 0) {
              mode = 'drive';
            } else {
              mode = 'neutral';
            }

            nextLatched.push({
              actuatorId: act.actuatorId,
              mode,
              drive: mode === 'drive' ? drive : 0,
              brake: mode === 'brake' ? brake : 0,
            });
          }
          this.latchedOutputs = nextLatched;
        } catch (err) {
          this.restoreCheckpoint(outerCheckpoint);
          this.terminated = true;
          const isNumeric = err instanceof VmError && err.code === 'SIM_NUMERICAL_FAILURE';
          this.reason = isNumeric ? 'SIM_NUMERICAL_FAILURE' : 'VM_ERROR';
          return {
            phase: this.phase,
            tick: this.tick,
            committed: false,
            terminated: true,
            reason: this.reason,
            solverEvalCount: 0,
            maxResidualRadS: 0,
            stateDigest: this.getStateDigest(),
            telemetry: this.getTelemetry(),
          };
        }
      }

      this.contactTracker.clearControlLatches();
    }

    const commandsByActuatorId = this.buildCommandsMap();
    const currentModes: ('neutral' | 'drive' | 'brake')[] = this.latchedOutputs.map((o) =>
      powerAvailable ? o.mode : 'neutral',
    );

    this.contactTracker.beginOuterTick();

    const hasActiveDrive =
      powerAvailable && currentModes.some((mode) => mode === 'drive');

    let sub0BusEnergyJ = 0;
    let sub1BusEnergyJ = 0;
    let sub0CopperLossJ = 0;
    let sub1CopperLossJ = 0;
    let sub0GearLossJ = 0;
    let sub1GearLossJ = 0;
    let sub0DumpEnergyJ = 0;
    let sub1DumpEnergyJ = 0;
    let sub0BusPowerW = 0;
    let sub1BusPowerW = 0;
    let tickEvalCount = 0;
    let tickMaxResidual = 0;
    let sub0Accounting: readonly import('./types').MotorStepAccounting[] = [];
    let sub1Accounting: readonly import('./types').MotorStepAccounting[] = [];
    let sub1AcceptedZ: readonly number[] = new Array<number>(this.mapped.actuators.length).fill(0);
    let sub1ActiveContacts: readonly ActiveContactInfo[] = [];
    const ruleSubsteps: P2RuleSubstepReadback[] = [];
    const captureBefore = () => this.config.captureRuleSubsteps ? this.readRuleBodies() : null;
    const captureLandingCount = () => this.config.captureRuleSubsteps ? this.contactTracker.getAirtimeDiagnostics().landingCount : 0;
    const readback = (before: readonly P2RuleBodyState[] | null, contacts: readonly ActiveContactInfo[], landing: number, trials: number, motorEnergyJ: number, accounting: readonly import('./types').MotorStepAccounting[] = []) => {
      if (before) ruleSubsteps.push(this.readRuleSubstep(before, contacts, landing, trials, reservation.computerEnergyReservedJ + motorEnergyJ, powerAvailable, accounting));
    };

    if (!hasActiveDrive) {
      // Zero-drive passive fast-path: uses idempotent passiveBrakeCache so sleeping bodies
      // are never spuriously woken on repeated identical bearing/brake settings (R1-03 / PH15).
      const before0 = captureBefore();
      const landing0 = captureLandingCount();
      const contacts0 = this.stepPassiveSubstep(commandsByActuatorId, powerAvailable);
      this.contactTracker.recordSubstepContacts(contacts0, this.adapter, SIM_SUBSTEP_DT);
      readback(before0, contacts0, landing0, 1, 0);
      const before1 = captureBefore();
      const landing1 = captureLandingCount();
      const contacts1 = this.stepPassiveSubstep(commandsByActuatorId, powerAvailable);
      this.contactTracker.recordSubstepContacts(contacts1, this.adapter, SIM_SUBSTEP_DT);
      readback(before1, contacts1, landing1, 1, 0);
      sub1ActiveContacts = contacts1;
      tickEvalCount = 2;
      tickMaxResidual = 0;
    } else {
      // implicit-solver.ts calls adapter.setPassiveBrake/clearPassiveBrake directly without the cache.
      this.passiveBrakeCache.clear();

      // Substep 0
      const before0 = captureBefore();
      const landing0 = captureLandingCount();
      const sub0 = solveImplicitDriveSubstep({
        adapter: this.adapter,
        mapped: this.mapped,
        commandsByActuatorId,
        powerAvailable,
        motorEnergyRemainingJ: reservation.motorEnergyRemainingJ,
        substepDt: SIM_SUBSTEP_DT,
        prevAcceptedZ: this.lastSubstepZ,
        prevDriveMode: this.lastSubstepDriveMode,
        bearingResistanceNm: this.bearingResistanceNm,
        config: this.config.solverConfig,
      });

      if (!sub0.accepted) {
        this.restoreCheckpoint(outerCheckpoint);
        this.terminated = true;
        this.reason = 'SIM_NUMERICAL_FAILURE';
        this.lastFailureDiagnostic = sub0.failureDiagnostic;
        return {
          phase: this.phase,
          tick: this.tick,
          committed: false,
          terminated: true,
          reason: 'SIM_NUMERICAL_FAILURE',
          solverEvalCount: sub0.evalCount,
          maxResidualRadS: sub0.maxResidualRadS,
          stateDigest: this.getStateDigest(),
          telemetry: this.getTelemetry(),
          ...(sub0.failureDiagnostic ? { failureDiagnostic: sub0.failureDiagnostic } : {}),
        };
      }

      this.contactTracker.recordSubstepContacts(sub0.activeContacts, this.adapter, SIM_SUBSTEP_DT);
      readback(before0, sub0.activeContacts, landing0, sub0.evalCount, sub0.totalBusEnergyJ, sub0.actuatorAccounting);

      // Substep 1
      const before1 = captureBefore();
      const landing1 = captureLandingCount();
      const remainingAfterSub0 = Math.max(
        0,
        reservation.motorEnergyRemainingJ - sub0.totalBusEnergyJ,
      );
      const sub1 = solveImplicitDriveSubstep({
        adapter: this.adapter,
        mapped: this.mapped,
        commandsByActuatorId,
        powerAvailable,
        motorEnergyRemainingJ: remainingAfterSub0,
        substepDt: SIM_SUBSTEP_DT,
        prevAcceptedZ: sub0.acceptedZ,
        prevDriveMode: currentModes,
        bearingResistanceNm: this.bearingResistanceNm,
        config: this.config.solverConfig,
      });

      tickEvalCount = sub0.evalCount + sub1.evalCount;
      tickMaxResidual = Math.max(sub0.maxResidualRadS, sub1.maxResidualRadS);

      if (!sub1.accepted) {
        this.restoreCheckpoint(outerCheckpoint);
        this.terminated = true;
        this.reason = 'SIM_NUMERICAL_FAILURE';
        this.lastFailureDiagnostic = sub1.failureDiagnostic;
        return {
          phase: this.phase,
          tick: this.tick,
          committed: false,
          terminated: true,
          reason: 'SIM_NUMERICAL_FAILURE',
          solverEvalCount: tickEvalCount,
          maxResidualRadS: tickMaxResidual,
          stateDigest: this.getStateDigest(),
          telemetry: this.getTelemetry(),
          ...(sub1.failureDiagnostic ? { failureDiagnostic: sub1.failureDiagnostic } : {}),
        };
      }

      this.contactTracker.recordSubstepContacts(sub1.activeContacts, this.adapter, SIM_SUBSTEP_DT);
      readback(before1, sub1.activeContacts, landing1, sub1.evalCount, sub0.totalBusEnergyJ + sub1.totalBusEnergyJ, sub1.actuatorAccounting);

      sub0BusEnergyJ = sub0.totalBusEnergyJ;
      sub1BusEnergyJ = sub1.totalBusEnergyJ;
      sub0CopperLossJ = sub0.totalCopperLossJ;
      sub1CopperLossJ = sub1.totalCopperLossJ;
      sub0GearLossJ = sub0.totalGearLossJ;
      sub1GearLossJ = sub1.totalGearLossJ;
      sub0DumpEnergyJ = sub0.totalDumpEnergyJ;
      sub1DumpEnergyJ = sub1.totalDumpEnergyJ;
      sub0BusPowerW = sub0.totalBusPowerW;
      sub1BusPowerW = sub1.totalBusPowerW;
      sub0Accounting = sub0.actuatorAccounting;
      sub1Accounting = sub1.actuatorAccounting;
      sub1AcceptedZ = sub1.acceptedZ;
      sub1ActiveContacts = sub1.activeContacts;
    }

    // Post-substep validation: all bodies/joints finite & constraint anchor error <= 50 mm
    let postValid = true;
    for (let i = 0; i < this.mapped.bodies.length; i++) {
      this.adapter.getBodyState(this.mapped.bodies[i]!.bodyId, this.tmpBodyState);
      if (!isBodyStateFinite(this.tmpBodyState)) {
        postValid = false;
        break;
      }
    }
    if (postValid) {
      for (let i = 0; i < this.mapped.joints.length; i++) {
        this.adapter.getJointState(this.mapped.joints[i]!.jointId, this.tmpJointState);
        if (
          !isJointStateFinite(this.tmpJointState) ||
          this.tmpJointState.anchorError > DEFAULT_CONSTRAINT_ANCHOR_FAIL_M
        ) {
          postValid = false;
          break;
        }
      }
    }

    if (!postValid) {
      this.restoreCheckpoint(outerCheckpoint);
      this.terminated = true;
      this.reason = 'SIM_NUMERICAL_FAILURE';
      return {
        phase: this.phase,
        tick: this.tick,
        committed: false,
        terminated: true,
        reason: 'SIM_NUMERICAL_FAILURE',
        solverEvalCount: tickEvalCount,
        maxResidualRadS: tickMaxResidual,
        stateDigest: this.getStateDigest(),
        telemetry: this.getTelemetry(),
      };
    }

    // Commit outer tick ONCE: battery ledger, contacts, actuator averages, rule hook
    let nextBattery: BatteryLedgerState;
    try {
      nextBattery = commitOuterTickBatteryLedger(this.battery, {
        computerEnergyJ: reservation.computerEnergyReservedJ,
        motorBusEnergyJ: sub0BusEnergyJ + sub1BusEnergyJ,
        copperLossJ: sub0CopperLossJ + sub1CopperLossJ,
        gearLossJ: sub0GearLossJ + sub1GearLossJ,
        dumpEnergyJ: sub0DumpEnergyJ + sub1DumpEnergyJ,
        powerAvailableAfterReserve: powerAvailable,
      });
    } catch {
      this.restoreCheckpoint(outerCheckpoint);
      this.terminated = true;
      this.reason = 'SIM_NUMERICAL_FAILURE';
      return {
        phase: this.phase,
        tick: this.tick,
        committed: false,
        terminated: true,
        reason: 'SIM_NUMERICAL_FAILURE',
        solverEvalCount: tickEvalCount,
        maxResidualRadS: tickMaxResidual,
        stateDigest: this.getStateDigest(),
        telemetry: this.getTelemetry(),
      };
    }

    this.battery = nextBattery;
    this.contactTracker.commitOuterTickContacts();

    // Update per-actuator time-averaged current, torque, voltage, and warm-start z
    for (let i = 0; i < this.mapped.actuators.length; i++) {
      const cmd = this.latchedOutputs[i]!;
      const acc0 = sub0Accounting[i];
      const acc1 = sub1Accounting[i];
      const isDrive = powerAvailable && cmd.mode === 'drive';

      this.lastActuatorDrive[i] = powerAvailable ? cmd.drive : 0;
      this.lastActuatorBrake[i] = powerAvailable ? cmd.brake : 0;
      this.lastActuatorCurrentsA[i] =
        isDrive && acc0 && acc1 ? normalizeZero(0.5 * (acc0.currentA + acc1.currentA)) : 0;
      this.lastActuatorTorqueNm[i] =
        isDrive && acc0 && acc1
          ? normalizeZero(0.5 * (acc0.jointTorqueNm + acc1.jointTorqueNm))
          : 0;
      this.lastActuatorAvgVoltageV[i] =
        isDrive && acc0 && acc1
          ? normalizeZero(0.5 * (acc0.terminalVoltageV + acc1.terminalVoltageV))
          : 0;
      this.lastSubstepZ[i] = sub1AcceptedZ[i] ?? 0;
      this.lastSubstepDriveMode[i] = currentModes[i] ?? 'neutral';
    }

    this.totalSolverEvals += tickEvalCount;
    if (tickMaxResidual > this.maxSolverResidualRadS) {
      this.maxSolverResidualRadS = tickMaxResidual;
    }
    this.lastTickSolverEvals = tickEvalCount;
    this.lastTickMaxResidualRadS = tickMaxResidual;
    this.lastTickBusPowerW = normalizeZero(0.5 * (sub0BusPowerW + sub1BusPowerW));

    // Increment committed tick count
    this.tick += 1;

    // Invoke optional P3 rule evaluator hook
    if (this.config.ruleHook) {
      const hookOut = this.config.ruleHook.onCommittedCompetitionTick({
        tick: this.tick,
        adapter: this.adapter,
        mapped: this.mapped,
        activeContacts: sub1ActiveContacts,
      });
      this.lastRuleState = hookOut.ruleState;
      if (hookOut.terminateReason) {
        this.terminated = true;
        this.reason = hookOut.terminateReason;
      }
    }

    if (!this.terminated && this.tick >= this.maxCompetitionTicks) {
      this.terminated = true;
      this.reason = 'TIME_LIMIT';
    }

    const stateDigest = this.shouldComputeDigest() ? this.getStateDigest() : undefined;
    const telemetry = this.shouldEmitTelemetry() ? this.getTelemetry() : undefined;

    return {
      phase: this.phase,
      tick: this.tick,
      committed: true,
      terminated: this.terminated,
      reason: this.reason,
      solverEvalCount: tickEvalCount,
      maxResidualRadS: tickMaxResidual,
      ...(stateDigest !== undefined ? { stateDigest } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
      ...(ruleSubsteps.length === 2 ? { substeps: [ruleSubsteps[0]!, ruleSubsteps[1]!] as const } : {}),
    };
  }

  /**
   * Executes one outer 120 Hz tick (either SETTLING or COMPETITION phase).
   */
  stepOuterTick(): TickStepOutcome {
    this.assertNotDisposed();
    if (this.terminated) {
      return {
        phase: this.phase,
        tick: this.tick,
        committed: false,
        terminated: true,
        reason: this.reason,
        solverEvalCount: 0,
        maxResidualRadS: 0,
      };
    }

    if (this.phase === 'SETTLING') {
      return this.stepSettlingTick();
    }
    return this.stepCompetitionTick();
  }

  /**
   * Runs the entire settling phase until transition to COMPETITION or termination.
   */
  runSettling(): TickStepOutcome {
    this.assertNotDisposed();
    let last: TickStepOutcome = {
      phase: this.phase,
      tick: this.tick,
      committed: true,
      terminated: this.terminated,
      reason: this.reason,
      solverEvalCount: 0,
      maxResidualRadS: 0,
    };
    while (this.phase === 'SETTLING' && !this.terminated) {
      last = this.stepOuterTick();
    }
    return last;
  }

  /**
   * Runs up to `n` outer ticks, stopping early if the simulation terminates.
   */
  runTicks(n: number): TickStepOutcome[] {
    this.assertNotDisposed();
    if (!Number.isInteger(n) || n < 0) {
      throw new RangeError(`runTicks(n) expects a non-negative integer, got ${String(n)}`);
    }
    const outcomes: TickStepOutcome[] = [];
    for (let i = 0; i < n && !this.terminated; i++) {
      outcomes.push(this.stepOuterTick());
    }
    return outcomes;
  }

  /**
   * Builds a RunSummaryResult from the current simulation state (optionally overriding the termination reason).
   */
  buildSummaryResult(runId = 'headless-run', overrideReason?: TerminationReason): RunSummaryResult {
    this.assertNotDisposed();
    return {
      resultVersion: '1.2',
      runId,
      phase: this.phase,
      ticks: this.tick,
      dtNumerator: 1,
      dtDenominator: 120,
      reason: overrideReason ?? this.reason ?? 'TIME_LIMIT',
      energyJ: this.battery.cumulativeEnergyJ,
      massKg: this.ir.metrics.totalMassKg,
      costCr: this.ir.metrics.totalCostCr,
      stateDigest: this.getStateDigest(),
      totalSolverEvals: this.totalSolverEvals,
      maxSolverResidualRadS: this.maxSolverResidualRadS,
      ...(this.lastFailureDiagnostic ? { failureDiagnostic: this.lastFailureDiagnostic } : {}),
      verified: false,
    };
  }

  /**
   * Runs settling (if active) and competition ticks until termination, returning the RunSummaryResult.
   */
  runToCompletion(runId = 'headless-run'): RunSummaryResult {
    this.assertNotDisposed();
    while (!this.terminated) {
      this.stepOuterTick();
    }
    return this.buildSummaryResult(runId);
  }

  /**
   * Computes the current FORGE-STATE-1 SHA-256 hex digest.
   */
  getStateDigest(): string {
    this.assertNotDisposed();
    const actuators: ActuatorStateDigestInput[] = [];
    for (let i = 0; i < this.mapped.actuators.length; i++) {
      actuators.push({
        command: this.lastActuatorDrive[i] ?? 0,
        actualCurrentA: this.lastActuatorCurrentsA[i] ?? 0,
        passiveBrake: this.lastActuatorBrake[i] ?? 0,
      });
    }

    const baseRuleState = this.config.ruleHook
      ? this.config.ruleHook.getRuleState()
      : this.lastRuleState;

    const terminationReason =
      this.terminated && this.reason !== null
        ? baseRuleState !== null && baseRuleState.terminationReason.length > 0
          ? baseRuleState.terminationReason
          : this.reason
        : (baseRuleState?.terminationReason ?? '');

    const ruleState: RuleStateSnapshot =
      baseRuleState !== null
        ? { ...baseRuleState, terminationReason }
        : {
            progressDistanceM: 0,
            originM: 0,
            maxProjectionM: 0,
            confirmedGateIndex: -1,
            pendingGate: false,
            outOfBoundsTicks: 0,
            envelopeViolated: false,
            terminationReason,
          };

    return computeForgeStateDigest({
      hashes: this.hashes,
      phase: this.phase,
      tick: this.tick,
      adapter: this.adapter,
      mapped: this.mapped,
      battery: this.battery,
      actuators,
      vm: this.vm,
      actuatorOrder: this.vm?.actuatorOrder,
      contacts: this.contactTracker.getSnapshot(),
      ruleState,
      extensionStateBytes: this.extensionStateBytes,
    });
  }

  /**
   * Builds a read-only TelemetryFrame from the current committed state.
   */
  getTelemetry(): TelemetryFrame {
    this.assertNotDisposed();

    const rootBodyId = this.ir.rootBodyId;
    this.adapter.getBodyState(rootBodyId, this.tmpBodyState);
    const speedMps = normalizeZero(vec3Norm(this.tmpBodyState.linvel));
    const rootUpWorld = quatRotateVec3(this.tmpBodyState.rotation, WORLD_UP);
    const bodyUpDot = normalizeZero(rootUpWorld[1]);

    let maxConstraintAnchorErrorM = 0;
    for (let i = 0; i < this.mapped.joints.length; i++) {
      this.adapter.getJointState(this.mapped.joints[i]!.jointId, this.tmpJointState);
      if (this.tmpJointState.anchorError > maxConstraintAnchorErrorM) {
        maxConstraintAnchorErrorM = this.tmpJointState.anchorError;
      }
    }

    const actuators: ActuatorTelemetry[] = [];
    for (let i = 0; i < this.mapped.actuators.length; i++) {
      const act = this.mapped.actuators[i]!;
      const cmd = this.latchedOutputs[i]!;
      this.adapter.getJointState(act.jointId, this.tmpJointState);
      actuators.push({
        actuatorId: act.actuatorId,
        mode: this.battery.powerAvailable ? cmd.mode : 'neutral',
        commandDrive: this.lastActuatorDrive[i] ?? 0,
        commandBrake: this.lastActuatorBrake[i] ?? 0,
        actualCurrentA: this.lastActuatorCurrentsA[i] ?? 0,
        jointTorqueNm: this.lastActuatorTorqueNm[i] ?? 0,
        avgTerminalVoltageV: this.lastActuatorAvgVoltageV[i] ?? 0,
        jointSpeedRadS: normalizeZero(this.tmpJointState.velocity),
      });
    }

    const contactSnap = this.contactTracker.getSnapshot();
    let activeExternalContactCount = 0;
    for (let i = 0; i < contactSnap.contactNow.length; i++) {
      if (contactSnap.contactNow[i]) {
        activeExternalContactCount += 1;
      }
    }

    const mechEnergy = computeMechanicalAndSpringEnergy(
      this.adapter,
      this.mapped,
      Math.abs(this.engineConfig.gravity[1]),
    );
    const energyAudit: EnergyBalanceAudit = {
      kineticEnergyJ: mechEnergy.kineticEnergyJ,
      potentialEnergyJ: mechEnergy.potentialEnergyJ,
      springEnergyJ: mechEnergy.springEnergyJ,
      totalMechanicalEnergyJ: mechEnergy.totalMechanicalEnergyJ,
      cumulativeElectricalInputJ: this.battery.cumulativeMotorBusEnergyJ,
      cumulativeCopperLossJ: this.battery.cumulativeCopperLossJ,
      cumulativeGearLossJ: this.battery.cumulativeGearLossJ,
      cumulativeDumpEnergyJ: this.battery.cumulativeDumpEnergyJ,
      cumulativeComputerEnergyJ: this.battery.cumulativeComputerEnergyJ,
    };

    const ruleState = this.config.ruleHook
      ? this.config.ruleHook.getRuleState()
      : this.lastRuleState;

    return {
      phase: this.phase,
      tick: this.tick,
      simTimeS: normalizeZero(this.tick * SIM_OUTER_DT),
      progress: ruleState ? ruleState.progressDistanceM : 0,
      speedMps,
      bodyUpDot,
      batteryRemainingJ: this.battery.remainingJ,
      batterySoc: computeBatterySoc(this.battery),
      totalBusPowerW: this.lastTickBusPowerW,
      cumulativeEnergyJ: this.battery.cumulativeEnergyJ,
      actuators,
      maxConstraintAnchorErrorM: normalizeZero(maxConstraintAnchorErrorM),
      activeExternalContactCount,
      solverTrialCount: this.lastTickSolverEvals,
      maxSolverResidualRadS: this.lastTickMaxResidualRadS,
      airtime: this.contactTracker.getAirtimeDiagnostics(),
      vmLastTickDiagFlags: this.vm ? this.vm.lastTickDiagFlags : 0,
      vmCumulativeDiagCounts: this.vm ? this.vm.cumulativeDiagCounts : ZERO_VM_DIAG_COUNTS,
      energyAudit,
    };
  }

  /**
   * Returns the static P4/P5 snapshot layout metadata.
   */
  getSnapshotLayout(): SnapshotLayoutMetadata {
    return this.snapshotLayout;
  }

  /**
   * Writes the current pose & continuous hinge angle snapshot into `buffer`.
   */
  writeSnapshot(buffer: ArrayBuffer): void {
    this.assertNotDisposed();
    writeSnapshotToBuffer(this.adapter, this.mapped, buffer);
  }

  /**
   * Captures a complete, deterministic checkpoint of the simulation state.
   */
  takeCheckpoint(): SimulationCheckpoint {
    this.assertNotDisposed();
    const contactCp = this.contactTracker.takeCheckpoint();
    const vmSnap: VmSnapshot | null = this.vm ? this.vm.snapshot() : null;

    const passiveBrakeCacheEntries: Array<readonly [string, number, number]> = [];
    for (let i = 0; i < this.mapped.joints.length; i++) {
      const jId = this.mapped.joints[i]!.jointId;
      const entry = this.passiveBrakeCache.get(jId);
      if (entry !== undefined) {
        passiveBrakeCacheEntries.push([jId, entry.maxTorque, entry.damping]);
      }
    }

    const clonedFailureDiag: ImplicitSubstepFailureDiagnostic | null =
      this.lastFailureDiagnostic !== undefined
        ? {
            ...this.lastFailureDiagnostic,
            residualsRadS: this.lastFailureDiagnostic.residualsRadS.slice(),
            currentsA: this.lastFailureDiagnostic.currentsA.slice(),
          }
        : null;

    const cp: SimulationCheckpoint = {
      phase: this.phase,
      tick: this.tick,
      settled: this.settled,
      terminated: this.terminated,
      reason: this.reason,
      physicsCheckpoint: this.adapter.takeCheckpoint(),
      vmSnapshot: vmSnap,
      battery: { ...this.battery },
      latchedOutputs: this.latchedOutputs.map((o) => ({ ...o })) as SimulationCheckpoint['latchedOutputs'],
      lastActuatorCurrentsA: this.lastActuatorCurrentsA.slice(),
      lastActuatorDrive: this.lastActuatorDrive.slice(),
      lastActuatorBrake: this.lastActuatorBrake.slice(),
      lastActuatorTorqueNm: this.lastActuatorTorqueNm.slice(),
      lastActuatorAvgVoltageV: this.lastActuatorAvgVoltageV.slice(),
      lastSubstepZ: this.lastSubstepZ.slice(),
      lastSubstepDriveMode: this.lastSubstepDriveMode.slice(),
      totalSolverEvals: this.totalSolverEvals,
      maxSolverResidualRadS: this.maxSolverResidualRadS,
      lastTickSolverEvals: this.lastTickSolverEvals,
      lastTickMaxResidualRadS: this.lastTickMaxResidualRadS,
      lastTickBusPowerW: this.lastTickBusPowerW,
      lastFailureDiagnostic: clonedFailureDiag,
      lastRuleState: this.lastRuleState !== null ? { ...this.lastRuleState } : null,
      passiveBrakeCacheEntries,
      contactLatched: contactCp.latched.slice(),
      contactNow: contactCp.now.slice(),
      airtime: { ...contactCp.airtime },
      settlingComYMin: this.settlingComYMin.slice(),
      settlingComYMax: this.settlingComYMax.slice(),
      settlingFailedReason: this.settlingFailedReason,
      ruleHookCheckpoint: this.config.ruleHook ? this.config.ruleHook.takeCheckpoint() : null,
      extensionStateBytes: this.extensionStateBytes.slice(),
    };

    this.contactCheckpoints.set(cp, contactCp);
    return cp;
  }

  /**
   * Restores the simulation state atomically from a previously captured checkpoint.
   */
  restoreCheckpoint(cp: SimulationCheckpoint): void {
    this.assertNotDisposed();
    this.adapter.restoreCheckpoint(cp.physicsCheckpoint);

    if (this.vm && cp.vmSnapshot) {
      this.vm.restore(cp.vmSnapshot);
    }

    const fullContactCp = this.contactCheckpoints.get(cp);
    if (fullContactCp) {
      this.contactTracker.restoreCheckpoint(fullContactCp);
    } else {
      this.contactTracker.restoreCheckpoint({
        latched: cp.contactLatched.slice(),
        now: cp.contactNow.slice(),
        airtime: { ...cp.airtime },
        wasAirborne: cp.airtime.currentAirtimeSubsteps > 0,
        prevBodyLinvels: [],
      });
    }

    if (this.config.ruleHook && cp.ruleHookCheckpoint !== null) {
      this.config.ruleHook.restoreCheckpoint(cp.ruleHookCheckpoint);
      this.lastRuleState = this.config.ruleHook.getRuleState();
    } else {
      this.lastRuleState = cp.lastRuleState !== null ? { ...cp.lastRuleState } : null;
    }

    this.phase = cp.phase;
    this.tick = cp.tick;
    this.settled = cp.settled;
    this.terminated = cp.terminated;
    this.reason = cp.reason;
    this.battery = { ...cp.battery };
    this.latchedOutputs = (cp.latchedOutputs as readonly LatchedActuatorOutput[]).map((o) => ({
      actuatorId: o.actuatorId,
      mode: o.mode,
      drive: o.drive,
      brake: o.brake,
    }));
    this.lastActuatorCurrentsA = cp.lastActuatorCurrentsA.slice();
    this.lastActuatorDrive = cp.lastActuatorDrive.slice();
    this.lastActuatorBrake = cp.lastActuatorBrake.slice();
    this.lastActuatorTorqueNm = cp.lastActuatorTorqueNm.slice();
    this.lastActuatorAvgVoltageV = cp.lastActuatorAvgVoltageV.slice();
    this.lastSubstepZ = cp.lastSubstepZ.slice();
    this.lastSubstepDriveMode = cp.lastSubstepDriveMode.slice();
    this.totalSolverEvals = cp.totalSolverEvals;
    this.maxSolverResidualRadS = cp.maxSolverResidualRadS;
    this.lastTickSolverEvals = cp.lastTickSolverEvals;
    this.lastTickMaxResidualRadS = cp.lastTickMaxResidualRadS;
    this.lastTickBusPowerW = cp.lastTickBusPowerW;
    this.lastFailureDiagnostic =
      cp.lastFailureDiagnostic !== null
        ? {
            ...cp.lastFailureDiagnostic,
            residualsRadS: cp.lastFailureDiagnostic.residualsRadS.slice(),
            currentsA: cp.lastFailureDiagnostic.currentsA.slice(),
          }
        : undefined;

    this.passiveBrakeCache.clear();
    for (let i = 0; i < cp.passiveBrakeCacheEntries.length; i++) {
      const [jId, maxTorque, damping] = cp.passiveBrakeCacheEntries[i]!;
      this.passiveBrakeCache.set(jId, { maxTorque, damping });
    }

    this.settlingComYMin = cp.settlingComYMin.slice();
    this.settlingComYMax = cp.settlingComYMax.slice();
    this.settlingFailedReason = cp.settlingFailedReason;
    this.extensionStateBytes = cp.extensionStateBytes.slice();
  }

  getAdapter(): PhysicsAdapter {
    return this.adapter;
  }

  getMappedMachine(): MappedMachine {
    return this.mapped;
  }

  getBatteryLedger(): BatteryLedgerState {
    return { ...this.battery };
  }

  getPhase(): SimulationPhase {
    return this.phase;
  }

  getTick(): number {
    return this.tick;
  }

  isTerminated(): boolean {
    return this.terminated;
  }

  getReason(): TerminationReason | null {
    return this.reason;
  }

  /**
   * Releases owned physics resources. Idempotent.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.ownsAdapter) {
      this.adapter.dispose();
    }
  }
}
