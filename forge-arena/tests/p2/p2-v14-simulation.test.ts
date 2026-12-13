import fs from 'node:fs';
import path from 'node:path';
import {describe,it,expect} from 'vitest';
import {validateAndAssembleMachine,validateAndAssembleMachineV14} from '@forge-arena/assembly';
import {V14PhysicsSimulation,createFlatAsphaltEnvironment,predictWithLocalInertia} from '@forge-arena/sim-core';
import {GEAR_UNITS} from '@forge-arena/catalog';
const raw=fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname),'../../fixtures/machines/reference-rover-v14.json'),'utf8');
describe('v1.4 versioned assembly and single-step runtime',()=>{
  it('assembles the exact specification rover and rejects it in the legacy pipeline',()=>{
    expect(validateAndAssembleMachine(raw).ok).toBe(false);
    const result=validateAndAssembleMachineV14(raw);
    if(!result.ok)throw new Error(JSON.stringify(result.errors));
    expect(result.ir.schemaVersion).toBe('1.1');
    expect(result.ir.catalogVersion).toBe('ground-1.2');
    expect(result.ir.controller).toBeUndefined();
    expect(result.ir.metrics.totalMassKg).toBeLessThan(50);
    expect(result.ir.metrics.totalCostCr).toBeLessThanOrEqual(1000);
    expect(GEAR_UNITS[15]).toEqual({ratio:15,extraMassKg:0.24,extraCostCr:24,efficiency:0.85,extraLengthXM:0.035});
  });
  it('rejects unsafe legacy ratios and undeclared controller symbols',()=>{
    const x=JSON.parse(raw);
    x.parts.find((p:{kind:string})=>p.kind==='motor').ratio=5;
    expect(validateAndAssembleMachineV14(JSON.stringify(x)).ok).toBe(false);
    const y=JSON.parse(raw);y.controller.statements=['x = undeclared'];
    expect(validateAndAssembleMachineV14(JSON.stringify(y)).ok).toBe(false);
  });
  it('executes one actual 120Hz Rapier step, without VM or rollback, for a neutral tick',()=>{
    const x=JSON.parse(raw);x.controller={version:'expr-1.0',state:{},statements:[],outputs:{}};
    const result=validateAndAssembleMachineV14(JSON.stringify(x));
    if(!result.ok)throw new Error(JSON.stringify(result.errors));
    const sim=new V14PhysicsSimulation(result,createFlatAsphaltEnvironment(),{settlingTicks:0,maxCompetitionTicks:1});
    try{
      const count=sim.getPhysicsStepCount();
      const tick=sim.stepOuterTick();
      expect(tick.steps).toBe(1);
      expect(tick.committed).toBe(true);
      expect(tick.reason).toBe('TIME_LIMIT');
      expect(sim.getPhysicsStepCount()).toBe(count+1);
      expect(sim.getBattery().cumulativeEnergyJ).toBeCloseTo(2/120,12);
      expect(sim.getEnergyAudit().settlementCount).toBe(1);
    }finally{sim.dispose();}
  });
  it('bounds local free acceleration and never predicts from stall speed alone',()=>{
    const m={actuatorId:'motor',sku:'M400' as const,ratio:10 as const,efficiency:0.87,pRatedW:400,vNominalV:24,tauMaxNm:1.6,resistanceOhm:0.35,ktNmPerA:0.0382,keVsPerRad:0.0382};
    // High inverse inertia makes electrical limiting active before the torque limit.
    const p=predictWithLocalInertia(m,0,1,500);
    expect(p.motorSpeedRadS).toBeGreaterThan(0);
    expect(p.maxCurrentA!).toBeGreaterThan(0);
    expect(p.maxCurrentA!).toBeLessThan(m.tauMaxNm/m.ktNmPerA);
    expect(m.resistanceOhm*p.maxCurrentA!+m.keVsPerRad*p.motorSpeedRadS).toBeLessThanOrEqual(23.75+1e-9);
    expect(m.ktNmPerA*p.maxCurrentA!*p.motorSpeedRadS).toBeLessThanOrEqual(395+1e-9);
  });
  it('drives the reference rover after settling without rollback or invalid energy',()=>{
    const result=validateAndAssembleMachineV14(raw);
    if(!result.ok)throw new Error(JSON.stringify(result.errors));
    const sim=new V14PhysicsSimulation(result,createFlatAsphaltEnvironment(),{maxCompetitionTicks:60});
    try{
      for(let i=0;i<420;i++){
        const before=sim.getPhysicsStepCount();
        const tick=sim.stepOuterTick();
        expect(tick.committed,JSON.stringify({i,tick,audit:sim.getEnergyAudit()})).toBe(true);
        expect(sim.getPhysicsStepCount()).toBe(before+1);
      }
      expect(sim.getTick()).toBe(60);
      expect(sim.getBattery().cumulativeEnergyJ).toBeGreaterThan(1);
      expect(sim.getEnergyAudit().settlementCount).toBe(60);
      expect(sim.readRuleBodies().some(b=>Math.hypot(...b.linvel)>0.01)).toBe(true);
    }finally{sim.dispose();}
  });

  it('assembles a versioned 128-part stress fixture and measures actual single-step cost',()=>{
    const raw=fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname),'../../fixtures/machines/max-scale-128-v14.json'),'utf8');
    const result=validateAndAssembleMachineV14(raw);
    if(!result.ok)throw Error(JSON.stringify(result.errors));
    expect(result.ir.metrics.partCount).toBe(128);
    expect(result.ir.metrics.bodyCount).toBe(48);
    const sim=new V14PhysicsSimulation(result,createFlatAsphaltEnvironment(),{maxCompetitionTicks:120});
    const times:number[]=[];
    try{
      for(let i=0;i<480&&!sim.isTerminated();i++){
        const start=performance.now(),tick=sim.stepOuterTick();
        if(tick.phase==='COMPETITION')times.push(performance.now()-start);
        if(!tick.committed){console.info('V14_MAX_SCALE_REJECTED '+JSON.stringify({i,tick,audit:sim.getEnergyAudit()}));break;}
      }
      const sorted=[...times].sort((a,b)=>a-b);
      console.info('V14_MAX_SCALE '+JSON.stringify({parts:128,bodies:48,competitionTicks:sim.getTick(),samples:times.length,meanMs:times.length?times.reduce((a,b)=>a+b,0)/times.length:null,p95Ms:sorted[Math.ceil(sorted.length*.95)-1]??null,audit:sim.getEnergyAudit()}));
    }finally{sim.dispose();}
  },30000);
});
