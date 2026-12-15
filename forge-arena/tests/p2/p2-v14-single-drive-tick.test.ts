import { describe, expect, it } from 'vitest';
import {
  DRIVE_TICK_DT, executeSingleDriveTick, planSingleDriveTick, settleSingleDriveTick,
  type DriveRequest, type DriveAuditLimits,
} from '../../packages/sim-core/src/single-drive-tick';
import { createInitialBatteryLedger } from '@forge-arena/sim-core';
import type { MotorElectricalParams } from '@forge-arena/sim-core';

const motor: MotorElectricalParams = {
  actuatorId: 'driveA', sku: 'M400', ratio: 10, efficiency: 0.87,
  pRatedW: 400, vNominalV: 24, tauMaxNm: 1.6, resistanceOhm: 0.35,
  ktNmPerA: 0.0382, keVsPerRad: 0.0382,
};
const limits: DriveAuditLimits = { perTickJ: 0.001, cumulativeJ: 0.01, voltageV: 0.002, shaftPowerW: 0.02 };
const audit = { batteryExcessJ: 0, gearExcessJ: 0 };
const request = (changes: Partial<DriveRequest> = {}): DriveRequest => ({
  motor, command: 0.25, predictedMotorSpeedRadS: 100, uncertainWorkSign: false, ...changes,
});
const displacement = (theta: number) => new Map([['driveA', theta]]);
const ledger = () => createInitialBatteryLedger(true, 108000, 1000);
const predictedTheta = 100 / motor.ratio * DRIVE_TICK_DT;

describe('v1.4 single-step drive accounting', () => {
  it('calls the physics callback once and charges measured work once', () => {
    let calls = 0;
    const initial = ledger();
    const out = executeSingleDriveTick(initial, [request()], audit, limits, (plan, dt) => {
      calls++;
      expect(dt).toBe(1 / 120);
      expect(plan.drives[0]!.currentA).toBeGreaterThan(0);
      return displacement(predictedTheta);
    });
    expect(calls).toBe(1);
    expect(out.reason).toBe('OK');
    const work = out.actual[0]!;
    expect(work.motorWorkJ - work.outputWorkJ).toBeCloseTo(work.gearLossJ, 12);
    expect(work.gearLossJ).toBeGreaterThan(0);
    expect(initial.remainingJ - out.ledger!.remainingJ).toBeCloseTo(work.busEnergyJ + 2 * DRIVE_TICK_DT, 8);
    expect(initial.cumulativeEnergyJ).toBe(0);
  });

  it('detects negative gear dissipation when actual displacement reverses', () => {
    const plan = planSingleDriveTick(ledger(), [request()],);
    const out = settleSingleDriveTick(plan, displacement(-predictedTheta), audit, limits);
    expect(out.reason).toBe('SIM_ENERGY_ANOMALY');
    expect(out.ledger).toBeNull();
    expect(out.tickGearExcessJ).toBeGreaterThan(limits.perTickJ);
    expect(out.actual[0]!.outputWorkJ).toBeCloseTo(plan.drives[0]!.outputTorqueNm * -predictedTheta, 12);
  });

  it('uses the unity-efficiency approximation only for explicitly uncertain work sign', () => {
    const plan = planSingleDriveTick(ledger(), [request({ uncertainWorkSign: true })]);
    const out = settleSingleDriveTick(plan, displacement(-predictedTheta), audit, limits);
    expect(out.reason).toBe('OK');
    expect(out.tickGearExcessJ).toBeCloseTo(0, 12);
  });

  it('checks the actual electrical budget even if the prediction fit', () => {
    const initial = createInitialBatteryLedger(true, 1, 1000);
    const plan = planSingleDriveTick(initial, [request({ predictedMotorSpeedRadS: 0, command: 1 })]);
    const out = settleSingleDriveTick(plan, displacement(0.3), audit, limits);
    expect(out.reason).toBe('SIM_ENERGY_ANOMALY');
    expect(out.tickBatteryExcessJ).toBeGreaterThan(0.001);
    expect(out.ledger).toBeNull();
  });

  it('stops on cumulative excess even when the current tick has zero excess', () => {
    const plan = planSingleDriveTick(ledger(), [request({ command: 0 })]);
    const out = settleSingleDriveTick(plan, displacement(0), { batteryExcessJ: 0.011, gearExcessJ: 0 }, limits);
    expect(out.reason).toBe('SIM_ENERGY_ANOMALY');
    expect(out.ledger).toBeNull();
  });

  it('does not drive after computer power is unavailable', () => {
    const initial = createInitialBatteryLedger(true, 0.001, 1000);
    const plan = planSingleDriveTick(initial, [request()]);
    expect(plan.controlPowered).toBe(false);
    expect(plan.drives[0]!.currentA).toBe(0);
    const out = settleSingleDriveTick(plan, displacement(0.1), audit, limits);
    expect(out.reason).toBe('OK');
    expect(out.ledger!.remainingJ).toBe(0);
    expect(out.ledger!.cumulativeEnergyJ).toBeCloseTo(0.001, 12);
    expect(out.ledger!.powerAvailable).toBe(false);
  });

  it('rejects missing and nonfinite actual displacement', () => {
    const plan = planSingleDriveTick(ledger(), [request()]);
    expect(settleSingleDriveTick(plan, new Map(), audit, limits).reason).toBe('SIM_NUMERICAL_FAILURE');
    expect(settleSingleDriveTick(plan, displacement(NaN), audit, limits).reason).toBe('SIM_NUMERICAL_FAILURE');
  });

  it('uses the same common allocation under request permutation', () => {
    const r1 = request({ command: 1, predictedMotorSpeedRadS: 0 });
    const r2 = request({ motor: { ...motor, actuatorId: 'driveB' }, command: 1, predictedMotorSpeedRadS: 0 });
    const low = createInitialBatteryLedger(true, 1000, 500);
    const a = planSingleDriveTick(low, [r1, r2]);
    const b = planSingleDriveTick(low, [r2, r1]);
    expect(a.lambda).toBeLessThan(1);
    expect(a).toEqual(b);
    expect(() => planSingleDriveTick(low, [r1, r1])).toThrow(/Duplicate/);
  });

  it('budgets and limits current against the entire predicted speed interval',()=>{
    for(const sign of [-1,1]){
      const initial=createInitialBatteryLedger(true,1000,500);
      const req=request({command:sign,predictedMotorSpeedRadS:sign*300,startMotorSpeedRadS:sign*280,speedUncertaintyRadS:80});
      const plan=planSingleDriveTick(initial,[req],0.05);
      expect(Math.abs(plan.drives[0]!.currentA)).toBeGreaterThan(0);
      for(const speed of [200,280,300,380]){
        const out=settleSingleDriveTick(plan,displacement(sign*speed/motor.ratio*DRIVE_TICK_DT),audit,limits);
        expect(out.reason).toBe('OK');
        expect(out.actual[0]!.gearLossJ).toBeGreaterThanOrEqual(0);
      }
    }
  });
  it('uses unity when the predicted speed interval admits a reversal',()=>{
    const plan=planSingleDriveTick(ledger(),[request({predictedMotorSpeedRadS:10,startMotorSpeedRadS:5,speedUncertaintyRadS:20})]);
    const d=plan.drives[0]!;
    expect(d.outputTorqueNm).toBeCloseTo(motor.ratio*motor.ktNmPerA*d.currentA,10);
  });
});

it('reserves computer energy for every remaining microstep before allocating motor energy',()=>{
  for(const n of [2,4,8,16]){
    const dt=DRIVE_TICK_DT/n;
    let battery=createInitialBatteryLedger(true,2*DRIVE_TICK_DT,1000);
    let previous=audit;
    for(let i=0;i<n;i++){
      const plan=planSingleDriveTick(battery,[request({command:1})],0,dt,2*dt*(n-i-1));
      expect(plan.motorCapJ).toBeLessThanOrEqual(1e-15);
      expect(Math.abs(plan.drives[0]!.currentA)).toBeLessThanOrEqual(1e-12);
      const out=settleSingleDriveTick(plan,displacement(0),previous,limits);
      expect(out.reason).toBe('OK');
      battery=out.ledger!;previous=out.audit;
    }
    expect(battery.cumulativeComputerEnergyJ).toBeCloseTo(2*DRIVE_TICK_DT,14);
    expect(battery.cumulativeMotorBusEnergyJ).toBeLessThanOrEqual(1e-15);
    expect(battery.remainingJ).toBeLessThanOrEqual(1e-15);
  }
});
