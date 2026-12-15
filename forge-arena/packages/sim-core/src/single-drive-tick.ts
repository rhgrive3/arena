/**
 * v1.4 §§6.2.1–6.2.3: single-step drive planning and actual-work settlement.
 * This is a migration building block; the v1.3 live runner is unchanged until
 * the one-step physics/rules/worker integration passes its acceptance tests.
 */
import { allocateBatteryBudget, computeSubstepPowerCap, reserveComputerEnergyForOuterTick } from './battery-budget';
import { computeFeasibleCurrentInterval, computeGearEfficiencyFactor } from './motor-gear';
import type { BatteryLedgerState, MotorElectricalParams } from './types';

export const DRIVE_TICK_DT = 1 / 120;

export interface DriveRequest {
  readonly motor: MotorElectricalParams;
  readonly command: number;
  /** Predicted mean motor-shaft speed, not the joint speed. */
  readonly predictedMotorSpeedRadS: number;
  readonly startMotorSpeedRadS?: number;
  readonly speedUncertaintyRadS?: number;
  readonly maxCurrentA?: number;
  /** True if a sign reversal during this tick cannot be excluded. */
  readonly uncertainWorkSign: boolean;
}

export interface PlannedDrive {
  readonly motor: MotorElectricalParams;
  readonly command: number;
  readonly predictedMotorSpeedRadS: number;
  readonly currentA: number;
  readonly outputTorqueNm: number;
}

export interface DriveTickPlan {
  readonly dt: number;
  readonly initialLedger: BatteryLedgerState;
  readonly computerEnergyJ: number;
  readonly controlPowered: boolean;
  readonly motorCapJ: number;
  readonly lambda: number;
  readonly drives: readonly PlannedDrive[];
}

export interface DriveAudit {
  readonly batteryExcessJ: number;
  readonly gearExcessJ: number;
}

export interface DriveAuditLimits {
  readonly perTickJ: number;
  readonly cumulativeJ: number;
  readonly voltageV: number;
  readonly shaftPowerW: number;
}

export interface DriveActualWork {
  readonly actuatorId: string;
  readonly command: number;
  readonly currentA: number;
  readonly outputTorqueNm: number;
  readonly deltaThetaRad: number;
  readonly motorWorkJ: number;
  readonly outputWorkJ: number;
  readonly gearLossJ: number;
  readonly copperLossJ: number;
  readonly busEnergyJ: number;
  readonly dumpEnergyJ: number;
  readonly terminalVoltageV: number;
  readonly shaftPowerW: number;
}

export interface DriveSettlement {
  readonly reason: 'OK' | 'SIM_ENERGY_ANOMALY' | 'SIM_NUMERICAL_FAILURE';
  /** Null for an invalid result. Never publish an accepted score in this case. */
  readonly ledger: BatteryLedgerState | null;
  readonly audit: DriveAudit;
  readonly tickBatteryExcessJ: number;
  readonly tickGearExcessJ: number;
  readonly actual: readonly DriveActualWork[];
  readonly violations?: readonly string[];
}

function finite(value: number, label: string): number {
  if (!Number.isFinite(value)) throw new RangeError(label + ' must be finite');
  return value === 0 ? 0 : value;
}

function nonnegative(value: number, label: string): number {
  if (finite(value, label) < 0) throw new RangeError(label + ' must be nonnegative');
  return value;
}

/** Plans the electrical and torque commands without touching the physics world. */
export function planSingleDriveTick(
  ledger: BatteryLedgerState,
  requests: readonly DriveRequest[],
  headroomFraction = 0,
  dt = DRIVE_TICK_DT,
  futureComputerReserveJ = 0,
): DriveTickPlan {
  nonnegative(futureComputerReserveJ, 'future computer reserve');
  if(![1,2,4,8,16,32,64].some(n=>dt===DRIVE_TICK_DT/n)) throw new RangeError('Unsupported drive dt');
  if (!Number.isFinite(headroomFraction)||headroomFraction<0||headroomFraction>=1) throw new RangeError('Invalid allocation headroom');
  nonnegative(ledger.remainingJ, 'remainingJ');
  nonnegative(ledger.maxDischargeW, 'maxDischargeW');
  // Sort a copy to ensure stable floating-point accumulation, never mutate input.
  const ordered = [...requests].sort((a, b) =>
    a.motor.actuatorId < b.motor.actuatorId ? -1 : a.motor.actuatorId > b.motor.actuatorId ? 1 : 0);
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i]!.motor.actuatorId === ordered[i - 1]!.motor.actuatorId) {
      throw new RangeError('Duplicate drive actuator');
    }
  }
  const reserve = reserveComputerEnergyForOuterTick(ledger, dt);
  const motors = ordered.map(r => r.motor);
  const commands = ordered.map(r => {
    const u = finite(r.command, 'command');
    if (Math.abs(u) > 1) throw new RangeError('Command outside [-1,1]');
    return reserve.powerAvailable ? u : 0;
  });
  const speeds = ordered.map(r => finite(r.predictedMotorSpeedRadS, 'predicted motor speed'));
  const bounds=ordered.map((r,i)=>{
    const start=finite(r.startMotorSpeedRadS??speeds[i]!,'start motor speed');
    const uncertainty=nonnegative(r.speedUncertaintyRadS??0,'speed uncertainty');
    return [Math.min(start,speeds[i]!)-uncertainty,Math.max(start,speeds[i]!)+uncertainty] as const;
  });
  const intervals = motors.map((m,i)=>{
    const r=ordered[i]!, iv=computeFeasibleCurrentInterval(m,commands[i]!,speeds[i]!);
    const [lower,upper]=bounds[i]!;
    const a=computeFeasibleCurrentInterval(m,commands[i]!,lower);
    const b=computeFeasibleCurrentInterval(m,commands[i]!,upper);
    // Voltage is affine in speed; absolute shaft power is bounded at the endpoints.
    const lo=Math.max(iv.lo,a.lo,b.lo),hi=Math.min(iv.hi,a.hi,b.hi,r.maxCurrentA===undefined?Infinity:nonnegative(r.maxCurrentA,'current limit'));
    return {...iv,lo,hi,feasible:iv.feasible&&a.feasible&&b.feasible&&hi>=lo&&hi>0};
  });
  const budgetSpeeds=ordered.map((r,i)=>{
    if((r.speedUncertaintyRadS??0)===0)return speeds[i]!;
    return commands[i]!>=0?bounds[i]![1]:bounds[i]![0];
  });
  // Never allocate the computer's energy for the remaining microsteps
  // of the already-reserved 120Hz outer tick to the motors.
  const motorRemainingJ=Math.max(0,reserve.motorEnergyRemainingJ-futureComputerReserveJ);
  const trueCap=computeSubstepPowerCap(ledger.maxDischargeW,motorRemainingJ,dt,ledger.hasBattery&&reserve.powerAvailable).pCapW;
  const allocation = allocateBatteryBudget(
    motors, commands, budgetSpeeds, intervals, ledger.maxDischargeW,
    Math.min(motorRemainingJ,trueCap*dt*(1-headroomFraction)), dt, ledger.hasBattery && reserve.powerAvailable,
  );
  const drives = ordered.map((r, i): PlannedDrive => {
    const currentA = allocation.currentsA[i]!;
    const tauMotor = r.motor.ktNmPerA * currentA;
    const [lower,upper]=bounds[i]!;
    const uncertain=r.uncertainWorkSign||((r.speedUncertaintyRadS??0)>0&&lower<=0&&upper>=0);
    const f = uncertain ? 1
      : computeGearEfficiencyFactor(tauMotor * speeds[i]!, r.motor.efficiency);
    return Object.freeze({
      motor: Object.freeze({ ...r.motor }), command: commands[i]!,
      predictedMotorSpeedRadS: speeds[i]!, currentA,
      outputTorqueNm: finite(r.motor.ratio * tauMotor * f, 'output torque'),
    });
  });
  return Object.freeze({
    dt,
    initialLedger: Object.freeze({ ...ledger }),
    computerEnergyJ: reserve.computerEnergyReservedJ,
    controlPowered: reserve.powerAvailable,
    motorCapJ: trueCap * dt,
    lambda: allocation.lambda,
    drives: Object.freeze(drives),
  });
}

/**
 * Settle against actual continuous joint displacement, NOT a wrapped sensor
 * angle. In particular, do not recompute the applied gear factor using the
 * measured speed: doing that would conceal work created by a sign reversal.
 */
export function settleSingleDriveTick(
  plan: DriveTickPlan,
  deltaByActuator: ReadonlyMap<string, number>,
  previous: DriveAudit,
  limits: DriveAuditLimits,
): DriveSettlement {
  nonnegative(previous.batteryExcessJ, 'previous battery excess');
  nonnegative(previous.gearExcessJ, 'previous gear excess');
  nonnegative(limits.perTickJ, 'per-tick tolerance');
  nonnegative(limits.cumulativeJ, 'cumulative tolerance');
  nonnegative(limits.voltageV, 'voltage tolerance');
  nonnegative(limits.shaftPowerW, 'shaft-power tolerance');
  const actual: DriveActualWork[] = [];
  const numericalFailure = (): DriveSettlement => ({
    reason: 'SIM_NUMERICAL_FAILURE', ledger: null, audit: previous,
    tickBatteryExcessJ: 0, tickGearExcessJ: 0, actual,
  });
  if (deltaByActuator.size !== plan.drives.length) return numericalFailure();

  let bus = 0, copper = 0, gear = 0, dump = 0, gearExcess = 0;
  const violations:string[]=[];
  let electricalViolation = false;
  for (const drive of plan.drives) {
    const m = drive.motor;
    const theta = deltaByActuator.get(m.actuatorId);
    if (theta === undefined || !Number.isFinite(theta)) return numericalFailure();
    const wMotor = m.ratio * theta / plan.dt;
    const motorWork = m.ktNmPerA * drive.currentA * m.ratio * theta;
    const outputWork = drive.outputTorqueNm * theta;
    const loss = motorWork - outputWork;
    const cu = m.resistanceOhm * drive.currentA ** 2 * plan.dt;
    const net = motorWork + cu;
    const voltage = drive.currentA === 0 ? 0 : m.resistanceOhm * drive.currentA + m.keVsPerRad * wMotor;
    const shaftPower = motorWork / plan.dt;
    if (![motorWork, outputWork, loss, cu, net, voltage, shaftPower].every(Number.isFinite)) {
      return numericalFailure();
    }
    if (Math.abs(voltage) > m.vNominalV + limits.voltageV){electricalViolation=true;violations.push(m.actuatorId+': voltage '+voltage+' V');}
    if (Math.abs(shaftPower) > m.pRatedW + limits.shaftPowerW){electricalViolation=true;violations.push(m.actuatorId+': shaft power '+shaftPower+' W');}
    const busEnergy = Math.max(0, net);
    const dumpEnergy = Math.max(0, -net);
    bus += busEnergy; copper += cu; gear += loss; dump += dumpEnergy;
    gearExcess += Math.max(0, -loss);
    actual.push({
      actuatorId: m.actuatorId, command: drive.command, currentA: drive.currentA,
      outputTorqueNm: drive.outputTorqueNm, deltaThetaRad: theta, motorWorkJ: motorWork,
      outputWorkJ: outputWork, gearLossJ: loss, copperLossJ: cu,
      busEnergyJ: busEnergy, dumpEnergyJ: dumpEnergy,
      terminalVoltageV: voltage, shaftPowerW: shaftPower,
    });
  }
  const initial = plan.initialLedger;
  const spent = plan.computerEnergyJ + bus;
  const tickBatteryExcessJ = Math.max(0, spent - initial.remainingJ, bus - plan.motorCapJ);
  const audit = {
    batteryExcessJ: previous.batteryExcessJ + tickBatteryExcessJ,
    gearExcessJ: previous.gearExcessJ + gearExcess,
  };
  const remainingJ = Math.max(0, initial.remainingJ - spent);
  const ledger: BatteryLedgerState = {
    ...initial, remainingJ,
    cumulativeEnergyJ: initial.cumulativeEnergyJ + spent,
    cumulativeComputerEnergyJ: initial.cumulativeComputerEnergyJ + plan.computerEnergyJ,
    cumulativeMotorBusEnergyJ: initial.cumulativeMotorBusEnergyJ + bus,
    cumulativeCopperLossJ: initial.cumulativeCopperLossJ + copper,
    cumulativeGearLossJ: initial.cumulativeGearLossJ + gear,
    cumulativeDumpEnergyJ: initial.cumulativeDumpEnergyJ + dump,
    powerAvailable: initial.hasBattery && plan.controlPowered && remainingJ > 0,
  };
  if (![bus, copper, gear, dump, spent, gearExcess, audit.batteryExcessJ,
        audit.gearExcessJ, ledger.cumulativeEnergyJ, ledger.cumulativeComputerEnergyJ,
        ledger.cumulativeMotorBusEnergyJ, ledger.cumulativeCopperLossJ,
        ledger.cumulativeGearLossJ, ledger.cumulativeDumpEnergyJ].every(Number.isFinite)) {
    return numericalFailure();
  }
  if(tickBatteryExcessJ>limits.perTickJ||audit.batteryExcessJ>limits.cumulativeJ)violations.push('battery excess');
  if(gearExcess>limits.perTickJ||audit.gearExcessJ>limits.cumulativeJ)violations.push('gear excess');
  const invalid = electricalViolation ||
    tickBatteryExcessJ > limits.perTickJ || gearExcess > limits.perTickJ ||
    audit.batteryExcessJ > limits.cumulativeJ || audit.gearExcessJ > limits.cumulativeJ;
  return {
    reason: invalid ? 'SIM_ENERGY_ANOMALY' : 'OK',
    ledger: invalid ? null : ledger, audit, tickBatteryExcessJ,
    tickGearExcessJ: gearExcess, actual, violations,
  };
}

/** The callback applies the prepared torques, steps exactly once, and reads actual displacement. */
export function executeSingleDriveTick(
  ledger: BatteryLedgerState,
  requests: readonly DriveRequest[],
  previous: DriveAudit,
  limits: DriveAuditLimits,
  stepOnce: (plan: DriveTickPlan, dt: number) => ReadonlyMap<string, number>,
): DriveSettlement {
  const plan = planSingleDriveTick(ledger, requests);
  const measured = stepOnce(plan, DRIVE_TICK_DT);
  return settleSingleDriveTick(plan, measured, previous, limits);
}
