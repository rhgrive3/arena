import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateAndAssembleMachine } from '@forge-arena/assembly';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';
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
