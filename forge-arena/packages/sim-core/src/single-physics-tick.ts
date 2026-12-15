/**
 * v1.4 physics-adapter bridge: exactly one 120Hz integration call, no restore.
 * Official use requires calibrated limits and a fixed predictor, never per-device
 * tuning. An invalid outcome is terminal; the caller must not resume that world.
 */
import { quatRotateVec3, quatConjugate, quatMultiply } from '@forge-arena/math';
import type { ActiveContactInfo, BodyState, PhysicsAdapter, TorquePairRequest } from '@forge-arena/physics-rapier';
import { buildMotorElectricalParams } from './motor-gear';
import {
  applyPassiveBrakesAndBearingResistance, applySliderSpringDamperForces,
  computeMechanicalAndSpringEnergy,
  type PassiveBrakeCacheEntry, type PassiveBrakeCommandLike,
} from './passive-elements';
import {
  DRIVE_TICK_DT, planSingleDriveTick, settleSingleDriveTick,
  type DriveAudit, type DriveAuditLimits, type DriveRequest, type DriveSettlement,
} from './single-drive-tick';
import type { BatteryLedgerState, MappedMachine, MotorElectricalParams } from './types';
import { TickReadback, readBody, readJoint, type PhysicsStateReader } from './tick-readback';
import { computeEnergyBatch } from './energy-batch';

export type V14AccelerationMode = 'reference' | 'numeric' | 'wasm' | 'auto' | 'auto-batched';

function computeEnergy(reader:PhysicsStateReader,mapped:MappedMachine,mode:V14AccelerationMode) {
  const calculate=()=>(mode==='reference'||mode==='numeric'?computeMechanicalAndSpringEnergy(reader,mapped):computeEnergyBatch(reader,mapped,undefined,mode==='wasm')).totalMechanicalEnergyJ;
  return reader instanceof TickReadback?reader.totalMechanicalEnergy(mapped,mode,calculate):calculate();
}

export interface WorldWorkAudit {
  readonly initialMechanicalJ: number;
  readonly cumulativeOutputWorkJ: number;
  readonly maxPositiveTickResidualJ: number;
}
export interface SinglePhysicsLimits {
  readonly electrical: DriveAuditLimits;
  readonly maxPositiveTickResidualJ: number;
  readonly maxPositiveRunResidualJ: number;
  /** Calibrated near-clamp threshold; does not prove that no internal clamp occurred. */
  readonly maxBodyAngularSpeedRadS: number;
  readonly maxAnchorErrorM: number;
}
export interface LocalPrediction {
  readonly motorSpeedRadS: number;
  readonly uncertainWorkSign: boolean;
  readonly maxCurrentA?: number;
}
export interface SinglePhysicsTickParams {
  readonly adapter: PhysicsAdapter;
  readonly dt?:number;
  /** Internal retry path never publishes contacts from rejected attempts. */
  readonly deferRejectedContacts?:boolean;
  readonly futureComputerReserveJ?:number;
  readonly mapped: MappedMachine;
  readonly commands: ReadonlyMap<string, PassiveBrakeCommandLike>;
  readonly battery: BatteryLedgerState;
  readonly electricalAudit: DriveAudit;
  readonly worldAudit: WorldWorkAudit;
  readonly limits: SinglePhysicsLimits;
  readonly bearingResistanceNm: number;
  readonly passiveBrakeCache?: Map<string, PassiveBrakeCacheEntry>;
  /** Shared ruleset predictor. Default: local free-inertia prediction with preallocation headroom; not a contact bound. */
  readonly predict?: (motorRatio: number, jointSpeedRadS: number, drive: number) => LocalPrediction;
  readonly contactSpeedUncertaintyRadS?: number;
  /** Optional shared tick-local reader; reset immediately before integration. */
  readonly readback?: TickReadback;
  readonly acceleration?: V14AccelerationMode;
  readonly externalContactsOnly?: boolean;
}
export interface SinglePhysicsTickResult {
  readonly reason: 'OK' | 'SIM_ENERGY_ANOMALY' | 'SIM_NUMERICAL_FAILURE';
  readonly steps: 0 | 1;
  readonly settlement: DriveSettlement | null;
  readonly worldAudit: WorldWorkAudit;
  readonly positiveTickResidualJ: number;
  readonly positiveRunResidualJ: number;
  readonly maxBodyAngularSpeedRadS: number;
  readonly contacts: readonly ActiveContactInfo[];
}

export function initialWorldWorkAudit(adapter: PhysicsStateReader, mapped: MappedMachine, acceleration: V14AccelerationMode = 'auto'): WorldWorkAudit {
  return {
    initialMechanicalJ: computeEnergy(adapter,mapped,acceleration),
    cumulativeOutputWorkJ: 0,
    maxPositiveTickResidualJ: 0,
  };
}

export function predictFromStartSpeed(ratio: number, speed: number, drive: number): LocalPrediction {
  const motorSpeedRadS = ratio * speed;
  return {
    motorSpeedRadS,
    // No sign guarantee for a reversal command or a nearly stationary joint.
    uncertainWorkSign: drive * motorSpeedRadS <= 0 || Math.abs(speed) < 0.1,
  };
}

/**
 * Conservative *local free-motion* forecast, not a guarantee under contacts or
 * simultaneous constraints. Use the full semi-implicit tick for the velocity
 * change; actual displacement and power remain independently audited.
 */
export function predictWithLocalInertia(motor: MotorElectricalParams, jointSpeed: number,
  command: number, inverseEffectiveInertia: number, dt=DRIVE_TICK_DT): LocalPrediction {
  if (!Number.isFinite(inverseEffectiveInertia) || inverseEffectiveInertia < 0)
    throw new RangeError('Invalid local inverse inertia');
  if (!Number.isFinite(dt) || dt <= 0)
    throw new RangeError('Invalid prediction dt');
  const base = predictFromStartSpeed(motor.ratio, jointSpeed, command);
  if (command === 0) return {...base,maxCurrentA:0};
  const s = Math.sign(command), w = base.motorSpeedRadS;
  const b = motor.ratio ** 2 * motor.ktNmPerA * dt * inverseEffectiveInertia / motor.efficiency;
  // Candidate headroom, fixed across machines; final values require calibration.
  const v = Math.max(0,motor.vNominalV-0.25), p = Math.max(0,motor.pRatedW-5);
  const upperV = (v - s*motor.keVsPerRad*w)/(motor.resistanceOhm+motor.keVsPerRad*b);
  const den = Math.abs(w)+Math.sqrt(w*w+4*b*p/motor.ktNmPerA);
  const upperP = den>0 ? 2*p/(motor.ktNmPerA*den) : Infinity;
  const maxCurrentA = Math.max(0,Math.min(Math.abs(command)*motor.tauMaxNm/motor.ktNmPerA,upperV,upperP));
  return {motorSpeedRadS:w+s*b*maxCurrentA,maxCurrentA,
    uncertainWorkSign:base.uncertainWorkSign || Math.abs(w)<=b*maxCurrentA};
}
function inverseInertiaAlongAxis(body:BodyState, axis:readonly [number,number,number]):number {
  const a = quatRotateVec3(quatConjugate(quatMultiply(body.rotation,body.inertiaFrame)),axis);
  const i = body.principalInertia;
  if (!Number.isFinite(i[0])||i[0]<=0||!Number.isFinite(i[1])||i[1]<=0||!Number.isFinite(i[2])||i[2]<=0) throw new RangeError('Invalid principal inertia');
  return a[0]*a[0]/i[0]+a[1]*a[1]/i[1]+a[2]*a[2]/i[2];
}

const MOTOR_PARAMS_CACHE = new WeakMap<object, MotorElectricalParams>();
function getCachedMotorElectricalParams(actuator: MappedMachine['actuators'][number]): MotorElectricalParams {
  let cached = MOTOR_PARAMS_CACHE.get(actuator);
  if (!cached) { cached = buildMotorElectricalParams(actuator); MOTOR_PARAMS_CACHE.set(actuator, cached); }
  return cached;
}

export function stepV14PhysicsTick(p: SinglePhysicsTickParams): SinglePhysicsTickResult {
  let steps: 0 | 1 = 0;
  let settlement: DriveSettlement | null = null;
  let worldAudit = p.worldAudit;
  let positiveTickResidualJ = 0, positiveRunResidualJ = 0, maxBodyAngularSpeedRadS = 0;
  let contacts: readonly ActiveContactInfo[] = [];
  const result = (reason: SinglePhysicsTickResult['reason']): SinglePhysicsTickResult => ({
    reason, steps, settlement, worldAudit, positiveTickResidualJ, positiveRunResidualJ,
    maxBodyAngularSpeedRadS, contacts,
  });
  const reader=p.readback??new TickReadback(p.adapter);
  const acceleration=p.acceleration??'auto';
  const dt=p.dt??DRIVE_TICK_DT;
  if(dt!==DRIVE_TICK_DT&&dt!==DRIVE_TICK_DT/2&&dt!==DRIVE_TICK_DT/4&&dt!==DRIVE_TICK_DT/8&&dt!==DRIVE_TICK_DT/16&&dt!==DRIVE_TICK_DT/32&&dt!==DRIVE_TICK_DT/64)return result('SIM_NUMERICAL_FAILURE');
  try {
    const clock=()=>{
      if(p.adapter.getV14StepClock)return p.adapter.getV14StepClock();
      const m=p.adapter.getEngineMetadata();
      return {configuredDt:m.config.substepDt,actualDt:m.integrationParameters.dt,internalSubsteps:m.config.internalSubsteps,substepCount:m.substepCount};
    };
    const meta = clock();
    // Never simulate one 1/240s step and label it as one 1/120s tick.
    if (meta.internalSubsteps !== 1 || Math.abs(meta.configuredDt - dt) > 1e-12 ||
        Math.abs(meta.actualDt - dt) > 1e-9) return result('SIM_NUMERICAL_FAILURE');
    if (!Number.isFinite(p.worldAudit.initialMechanicalJ) || !Number.isFinite(p.worldAudit.cumulativeOutputWorkJ) ||
      !Number.isFinite(p.worldAudit.maxPositiveTickResidualJ) || !Number.isFinite(p.limits.maxPositiveTickResidualJ) ||
      !Number.isFinite(p.limits.maxPositiveRunResidualJ) || !Number.isFinite(p.limits.maxBodyAngularSpeedRadS) ||
      !Number.isFinite(p.limits.maxAnchorErrorM) ||
      p.worldAudit.maxPositiveTickResidualJ < 0 || p.limits.maxPositiveTickResidualJ < 0 ||
      p.limits.maxPositiveRunResidualJ < 0 || p.limits.maxBodyAngularSpeedRadS <= 0 ||
      p.limits.maxAnchorErrorM < 0) return result('SIM_NUMERICAL_FAILURE');
    const validateWorld = (): boolean => {
      const v=reader.worldValidation(p.mapped,p.limits.maxBodyAngularSpeedRadS,p.limits.maxAnchorErrorM,()=>{
        let maxAngular=0;
        for (let bi = 0; bi < p.mapped.bodies.length; bi++) {
          const s = readBody(reader, p.mapped.bodies[bi]!);
          const tr = s.translation, rt = s.rotation, lv = s.linvel, av = s.angvel, wc = s.worldCom;
          if (!Number.isFinite(tr[0])||!Number.isFinite(tr[1])||!Number.isFinite(tr[2])||
              !Number.isFinite(rt[0])||!Number.isFinite(rt[1])||!Number.isFinite(rt[2])||!Number.isFinite(rt[3])||
              !Number.isFinite(lv[0])||!Number.isFinite(lv[1])||!Number.isFinite(lv[2])||
              !Number.isFinite(av[0])||!Number.isFinite(av[1])||!Number.isFinite(av[2])||
              !Number.isFinite(wc[0])||!Number.isFinite(wc[1])||!Number.isFinite(wc[2])) return {valid:false,maxAngular};
          const w = Math.hypot(av[0], av[1], av[2]);
          if (w > maxAngular) maxAngular = w;
          if (w >= p.limits.maxBodyAngularSpeedRadS) return {valid:false,maxAngular};
        }
        for (let ji = 0; ji < p.mapped.joints.length; ji++) {
          const s = readJoint(reader, p.mapped.joints[ji]!);
          if (!Number.isFinite(s.position)||!Number.isFinite(s.velocity)||!Number.isFinite(s.anchorError)||
              !Number.isFinite(s.unwrapAngleRad ?? s.position) ||
              s.unwrapAliasRisk || s.anchorError > p.limits.maxAnchorErrorM) return {valid:false,maxAngular};
        }
        return {valid:true,maxAngular};
      });
      maxBodyAngularSpeedRadS=Math.max(maxBodyAngularSpeedRadS,v.maxAngular);
      return v.valid;
    };
    if (!validateWorld()) return result('SIM_NUMERICAL_FAILURE');
    const energyBefore = computeEnergy(reader,p.mapped,acceleration);
    const before = new Map<string, number>();
    const requests: DriveRequest[] = [];
    const bodyState=(id:string):BodyState=>reader.getBodyState(id);
    for (const actuator of p.mapped.actuators) {
      const joint = readJoint(reader,actuator);
      // Continuous hinge accounting must never substitute a wrapped angle.
      if (joint.kind !== 'revolute' || joint.unwrapAngleRad === undefined) return result('SIM_NUMERICAL_FAILURE');
      before.set(actuator.actuatorId, joint.unwrapAngleRad);
      const command = p.commands.get(actuator.actuatorId);
      const drive = command?.mode === 'drive' ? command.drive ?? 0 : 0;
      const motor = getCachedMotorElectricalParams(actuator);
      const prediction = p.predict ? p.predict(actuator.ratio,joint.velocity,drive) : predictWithLocalInertia(motor,joint.velocity,drive,
        inverseInertiaAlongAxis(bodyState(actuator.bodyA),joint.worldAxis)+inverseInertiaAlongAxis(bodyState(actuator.bodyB),joint.worldAxis),dt);
      requests.push({
        motor, command: drive,
        startMotorSpeedRadS: actuator.ratio*joint.velocity,
        maxCurrentA:prediction.maxCurrentA,
        speedUncertaintyRadS:p.predict?0:p.contactSpeedUncertaintyRadS??0,
        predictedMotorSpeedRadS: prediction.motorSpeedRadS,
        uncertainWorkSign: prediction.uncertainWorkSign,
      });
    }
    const plan = planSingleDriveTick(p.battery, requests, p.predict ? 0 : 0.05,dt,p.futureComputerReserveJ);
    p.adapter.clearForcesAndTorques();
    applyPassiveBrakesAndBearingResistance(p.adapter, p.mapped, p.commands,
      plan.controlPowered, p.bearingResistanceNm, p.passiveBrakeCache);
    applySliderSpringDamperForces(p.adapter, p.mapped,reader);
    const pairs: TorquePairRequest[] = [];
    for (const drive of plan.drives) {
      const a = p.mapped.actuatorById.get(drive.motor.actuatorId);
      if (!a) return result('SIM_NUMERICAL_FAILURE');
      if (drive.outputTorqueNm !== 0) pairs.push({ jointId: a.jointId, torque: drive.outputTorqueNm });
    }
    p.adapter.applyEqualOppositeTorquePairs(pairs);
    // Forces may wake bodies; no cached pre-step state may survive integration.
    reader.invalidate();
    steps = 1;
    p.adapter.stepSubstep();
    const afterMeta = clock();
    if (afterMeta.substepCount !== meta.substepCount + 1) return result('SIM_NUMERICAL_FAILURE');
    if (!validateWorld()) return result('SIM_NUMERICAL_FAILURE');
    if(!p.deferRejectedContacts)contacts = p.adapter.getActiveContacts(acceleration,p.externalContactsOnly?{machine:p.mapped.machineColliderIdSet,environment:p.mapped.environmentColliderIdSet}:undefined);
    const delta = new Map<string, number>();
    for (const a of p.mapped.actuators) {
      const joint = readJoint(reader,a);
      if (joint.unwrapAngleRad === undefined) return result('SIM_NUMERICAL_FAILURE');
      delta.set(a.actuatorId, joint.unwrapAngleRad - before.get(a.actuatorId)!);
    }
    settlement = settleSingleDriveTick(plan, delta, p.electricalAudit, p.limits.electrical);
    if (settlement.reason !== 'OK') return result(settlement.reason);
    const energyAfter = computeEnergy(reader,p.mapped,acceleration);
    let outputWork = 0;
    for (const a of settlement.actual) outputWork += a.outputWorkJ;
    const cumulativeOutputWorkJ = p.worldAudit.cumulativeOutputWorkJ + outputWork;
    positiveTickResidualJ = Math.max(0, energyAfter - energyBefore - outputWork);
    positiveRunResidualJ = Math.max(0, energyAfter - p.worldAudit.initialMechanicalJ - cumulativeOutputWorkJ);
    if (!Number.isFinite(energyAfter)||!Number.isFinite(outputWork)||!Number.isFinite(cumulativeOutputWorkJ)||!Number.isFinite(positiveTickResidualJ)||!Number.isFinite(positiveRunResidualJ)) {
      return result('SIM_NUMERICAL_FAILURE');
    }
    worldAudit = {
      initialMechanicalJ: p.worldAudit.initialMechanicalJ, cumulativeOutputWorkJ,
      maxPositiveTickResidualJ: Math.max(p.worldAudit.maxPositiveTickResidualJ, positiveTickResidualJ),
    };
    if (positiveTickResidualJ > p.limits.maxPositiveTickResidualJ ||
        positiveRunResidualJ > p.limits.maxPositiveRunResidualJ) {
      // Prevent the electrical ledger from being used as an accepted result.
      settlement = { ...settlement, reason: 'SIM_ENERGY_ANOMALY', ledger: null };
      return result('SIM_ENERGY_ANOMALY');
    }
    if(p.deferRejectedContacts)contacts = p.adapter.getActiveContacts(acceleration,p.externalContactsOnly?{machine:p.mapped.machineColliderIdSet,environment:p.mapped.environmentColliderIdSet}:undefined);
    return result('OK');
  } catch {
    if (settlement?.ledger) settlement = { ...settlement, reason: 'SIM_NUMERICAL_FAILURE', ledger: null };
    return result('SIM_NUMERICAL_FAILURE');
  }
}
