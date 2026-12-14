import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateAndAssembleMachine, validateAndAssembleMachineV14 } from '@forge-arena/assembly';
import { RapierPhysicsAdapter, isContactBatchAvailable, type BodyState, type JointState } from '@forge-arena/physics-rapier';
import { V14PhysicsSimulation, createFlatAsphaltEnvironment, computeMechanicalAndSpringEnergy, loadEnvironmentIntoAdapter, mapMachineIrToAdapter } from '@forge-arena/sim-core';
import { computeEnergyBatch, isEnergyBatchAvailable } from '../../packages/sim-core/src/energy-batch';
import type { MappedMachine } from '../../packages/sim-core/src/types';
import type { PhysicsStateReader } from '../../packages/sim-core/src/tick-readback';

const load = (name:string) => fs.readFileSync(`fixtures/machines/${name}.json`,'utf8');

describe('v1.4 WASM acceleration without changing physical semantics',()=>{
  it('instantiates both compiled kernels, not a silent fallback',()=>{
    expect(isContactBatchAvailable()).toBe(true);
    expect(isEnergyBatchAvailable()).toBe(true);
  });
  for(const fixture of ['reference-rover-v14','max-scale-128-v14']){
    it(`matches every tick, contact, sensor and energy value for ${fixture}`,()=>{
      const assembled=validateAndAssembleMachineV14(load(fixture));
      if(!assembled.ok)throw Error(JSON.stringify(assembled.errors));
      const a=new V14PhysicsSimulation(assembled,createFlatAsphaltEnvironment(),{maxCompetitionTicks:120,acceleration:'reference'});
      const b=new V14PhysicsSimulation(assembled,createFlatAsphaltEnvironment(),{maxCompetitionTicks:120,acceleration:'wasm'});
      let contactCount=0;
      try{
        for(let i=0;i<480;i++){
          const ref=a.stepOuterTick(),fast=b.stepOuterTick();
          expect(ref.committed,JSON.stringify({i,ref})).toBe(true);
          expect(fast).toEqual(ref);
          contactCount+=ref.readback!.activeContacts.length;
          expect(b.getEnergyAudit()).toEqual(a.getEnergyAudit());
          expect(b.getBattery()).toEqual(a.getBattery());
          expect(b.getPhysicalTelemetry()).toEqual(a.getPhysicalTelemetry());
        }
        expect(contactCount).toBeGreaterThan(0);
        expect(b.getPhysicsStepCount()).toBe(480);
      }finally{a.dispose();b.dispose();}
    },30000);
  }
  it('preserves contact normals, friction, penetration and impulse across mesh, sensor, exclusion and restored-world cases',()=>{
    const a=new RapierPhysicsAdapter({substepDt:1/120,internalSubsteps:1});
    try{
      a.createBody({id:'ground',type:'fixed'});
      a.createCollider({id:'z-ground',bodyId:'ground',shape:{kind:'trimesh',vertices:new Float32Array([-3,0,-3,-3,0,3,3,0,3,3,0,-3]),indices:new Uint32Array([0,1,2,0,2,3])},frictionMu:.81});
      a.createBody({id:'box',type:'dynamic',translation:[0,.25,0],linvel:[.4,0,0],angvel:[0,.2,0]});
      a.createCollider({id:'a-box',bodyId:'box',shape:{kind:'box',halfExtents:[.3,.25,.3]},frictionMu:.49,density:10});
      a.createBody({id:'ball',type:'dynamic',translation:[0,.8,0]});
      a.createCollider({id:'m-ball',bodyId:'ball',shape:{kind:'sphere',radius:.3},frictionMu:.36,density:10});
      a.createCollider({id:'sensor',bodyId:'ground',shape:{kind:'box',halfExtents:[2,2,2]},isSensor:true,frictionMu:0});
      const check=()=>{
        const ref=a.getActiveContacts('reference');
        expect(a.getActiveContacts('numeric')).toEqual(ref);
        expect(a.getActiveContacts('wasm')).toEqual(ref);
        expect(a.getActiveContacts('auto')).toEqual(ref);
        expect(ref.some(c=>c.colliderA==='sensor'||c.colliderB==='sensor')).toBe(false);
        return ref;
      };
      let count=0;
      for(let i=0;i<90;i++){a.stepSubstep();count+=check().length;}
      expect(count).toBeGreaterThan(0);
      a.setExcludedColliderPair('a-box','m-ball',true);
      a.stepSubstep();check();
      a.setExcludedColliderPair('a-box','m-ball',false);
      a.stepSubstep();check();
      const checkpoint=a.takeCheckpoint();
      const before=check();
      a.removeCollider('m-ball');
      for(let i=0;i<4;i++){a.stepSubstep();check();}
      a.restoreCheckpoint(checkpoint);
      expect(check()).toEqual(before);
      // Change handle generation (remove/reinsert) and verify the numeric handle path.
      a.removeCollider('m-ball');
      a.createCollider({id:'m-ball-new',bodyId:'ball',shape:{kind:'sphere',radius:.3},frictionMu:.36,density:10});
      for(let i=0;i<20;i++){a.stepSubstep();check();}
    }finally{a.dispose();}
  });
  it('preserves a real slider-spring energy ledger',()=>{
    const assembled=validateAndAssembleMachine(load('transformer-s1'));
    if(!assembled.ok)throw Error(JSON.stringify(assembled.errors));
    const env=createFlatAsphaltEnvironment();
    const adapter=new RapierPhysicsAdapter({substepDt:1/120,internalSubsteps:1});
    try{
      const mapped=mapMachineIrToAdapter(adapter,assembled.ir,env,{envColliderIds:loadEnvironmentIntoAdapter(adapter,env)});
      expect(mapped.joints.some(j=>j.kind==='slider'&&j.spring!==null)).toBe(true);
      for(let i=0;i<30;i++){
        expect(computeEnergyBatch(adapter,mapped,9.80665,true)).toEqual(computeMechanicalAndSpringEnergy(adapter,mapped));
        adapter.stepSubstep();
      }
    }finally{adapter.dispose();}
  });
  it('uses the existing validation semantics for invalid energy input',()=>{
    const assembled=validateAndAssembleMachineV14(load('reference-rover-v14'));
    if(!assembled.ok)throw Error(JSON.stringify(assembled.errors));
    const env=createFlatAsphaltEnvironment();const a=new RapierPhysicsAdapter();
    try{
      const mapped=mapMachineIrToAdapter(a,assembled.ir,env,{envColliderIds:loadEnvironmentIntoAdapter(a,env)});
      for(const bad of [-1,Infinity,NaN]){
        const reader:PhysicsStateReader={getBodyState:(id:string,out?:BodyState)=>({...a.getBodyState(id,out),mass:bad}),getJointState:(id:string,out?:JointState)=>a.getJointState(id,out)};
        expect(()=>computeMechanicalAndSpringEnergy(reader,mapped)).toThrow();
        expect(()=>computeEnergyBatch(reader,mapped,9.80665,true)).toThrow();
      }
    }finally{a.dispose();}
  });
  it('measures alternating reference and WASM runs with unchanged final state',()=>{
    for(const name of ['max-scale-128-v14','reference-rover-v14']){
      const assembled=validateAndAssembleMachineV14(load(name));
      if(!assembled.ok)throw Error(JSON.stringify(assembled.errors));
      const report=[];let reference:string|undefined;
      for(const acceleration of ['reference','auto','auto','reference','reference','auto'] as const){
        const sim=new V14PhysicsSimulation(assembled,createFlatAsphaltEnvironment(),{maxCompetitionTicks:120,acceleration});
        const times:number[]=[];
        try{
          for(let i=0;i<480;i++){
            const start=performance.now();const tick=sim.stepOuterTick();const dt=performance.now()-start;
            if(!tick.committed)throw Error(JSON.stringify({i,tick}));
            if(tick.phase==='COMPETITION')times.push(dt);
          }
          const state=JSON.stringify({bodies:sim.readRuleBodies(),battery:sim.getBattery(),audit:sim.getEnergyAudit(),sensors:sim.readRuleSensors()});
          if(reference===undefined)reference=state;else expect(state).toBe(reference);
          const sorted=[...times].sort((a,b)=>a-b);
          report.push({acceleration,meanMs:times.reduce((a,b)=>a+b,0)/times.length,p95Ms:sorted[Math.ceil(sorted.length*.95)-1]});
        }finally{sim.dispose();}
      }
      // Timing is reported, not a flaky wall-clock pass/fail gate.
      console.info('V14_WASM_KERNEL_BENCH '+JSON.stringify({name,report}));
    }
  },30000);
});
