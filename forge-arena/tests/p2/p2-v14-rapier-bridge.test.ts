import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateAndAssembleMachine } from '@forge-arena/assembly';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';
import { deterministicAtan2 } from '@forge-arena/math';
import {
  createFlatAsphaltEnvironment, loadEnvironmentIntoAdapter, mapMachineIrToAdapter,
  createInitialBatteryLedger,
} from '@forge-arena/sim-core';
import {
  initialWorldWorkAudit, stepV14PhysicsTick, type SinglePhysicsLimits,
} from '../../packages/sim-core/src/single-physics-tick';

const root=path.resolve(path.dirname(new URL(import.meta.url).pathname),'../..');
// These are smoke-test limits, not a calibrated competition ruleset.
const limits: SinglePhysicsLimits={
  electrical:{perTickJ:0.001,cumulativeJ:0.01,voltageV:0.1,shaftPowerW:1},
  maxPositiveTickResidualJ:1,maxPositiveRunResidualJ:1,maxBodyAngularSpeedRadS:90,maxAnchorErrorM:0.05,
};

describe('v1.4 single-step Rapier bridge',()=>{
  for(const hz of [120,240]){
    it('does not mislabel the physics step at '+hz+' Hz',()=>{
      const raw=fs.readFileSync(path.join(root,'fixtures/machines/reference-rover.json'),'utf8');
      const assembly=validateAndAssembleMachine(raw);
      if(!assembly.ok)throw new Error('Reference rover must assemble');
      const env=createFlatAsphaltEnvironment();
      const adapter=new RapierPhysicsAdapter({substepDt:1/hz,internalSubsteps:hz===120?1:2});
      try{
        const envColliderIds=loadEnvironmentIntoAdapter(adapter,env);
        const mapped=mapMachineIrToAdapter(adapter,assembly.ir,env,{envColliderIds});
        const battery=createInitialBatteryLedger(mapped.hasBattery,mapped.batteryCapacityJ,mapped.batteryMaxDischargeW);
        const before=adapter.getEngineMetadata().substepCount;
        const out=stepV14PhysicsTick({
          adapter,mapped,battery,commands:new Map(),electricalAudit:{batteryExcessJ:0,gearExcessJ:0},
          worldAudit:initialWorldWorkAudit(adapter,mapped),limits,bearingResistanceNm:0,
        });
        if(hz===120){
          expect(out.steps).toBe(1);
          expect(out.reason).toBe('OK');
          expect(adapter.getEngineMetadata().substepCount).toBe(before+1);
          expect(out.settlement!.ledger!.cumulativeEnergyJ).toBeCloseTo(2/120,12);
        }else{
          expect(out.reason).toBe('SIM_NUMERICAL_FAILURE');
          expect(out.steps).toBe(0);
          expect(adapter.getEngineMetadata().substepCount).toBe(before);
        }
      }finally{adapter.dispose();}
    });
  }
});

// Test all IEEE special cases and a deterministic wide-range sample. Do not
// round the simulation results: the angle itself uses the portable algorithm.
describe('portable v1.4 angle arithmetic',()=>{
  it('preserves atan2 quadrants, signed zeros and infinities',()=>{
    const values=[-Infinity,-1,-Number.MIN_VALUE,-0,0,Number.MIN_VALUE,1,Infinity];
    for(const y of values)for(const x of values){
      const expected=Math.atan2(y,x),actual=deterministicAtan2(y,x);
      if(expected===0)expect(Object.is(actual,expected)).toBe(true);
      else expect(Math.abs(actual-expected)).toBeLessThanOrEqual(1e-15);
    }
    expect(deterministicAtan2(NaN,1)).toBeNaN();
    expect(deterministicAtan2(1,NaN)).toBeNaN();
  });
  it('matches native atan2 within 1e-15 rad over a wide finite range',()=>{
    let seed=0x12345678;
    const next=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/0x100000000;};
    for(let i=0;i<20000;i++){
      const y=(2*next()-1)*2**Math.floor(2000*next()-1000);
      const x=(2*next()-1)*2**Math.floor(2000*next()-1000);
      expect(Math.abs(deterministicAtan2(y,x)-Math.atan2(y,x))).toBeLessThanOrEqual(1e-15);
    }
  });
});
