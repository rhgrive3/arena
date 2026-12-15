import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {it,expect,vi} from 'vitest';
import {RapierPhysicsAdapter} from '@forge-arena/physics-rapier';
import {validateAndAssembleMachineV14} from '@forge-arena/assembly';
import {V14PhysicsSimulation,createFlatAsphaltEnvironment} from '@forge-arena/sim-core';
import RAPIER from '@dimforge/rapier3d-deterministic';
const sha=(x:Uint8Array)=>createHash('sha256').update(x).digest('hex');
const internal=(a:RapierPhysicsAdapter)=>(a as unknown as {world:RAPIER.World}).world;
it('skips wrapper synchronization only for owned rigid-only worlds, preserving checkpoint bytes and events',()=>{
  const a=new RapierPhysicsAdapter({substepDt:1/120,internalSubsteps:1}),b=new RapierPhysicsAdapter({substepDt:1/120,internalSubsteps:1});
  try{
    for(const x of [a,b]){
      x.createBody({id:'floor',type:'fixed'});x.createCollider({id:'floor-c',bodyId:'floor',shape:{kind:'box',halfExtents:[5,.1,5]},localTranslation:[0,-.1,0],frictionMu:.6});
      x.createBody({id:'ball',type:'dynamic',translation:[0,.6,0],linvel:[.5,0,0]});x.createCollider({id:'ball-c',bodyId:'ball',shape:{kind:'sphere',radius:.2},frictionMu:.5,density:10});
    }
    const oldSync=vi.spyOn(internal(a),'mapNewSoftBodies'),newSync=vi.spyOn(internal(b),'mapNewSoftBodies');
    expect(b.configureRigidOnlyStep()).toBe(true);
    for(let i=0;i<120;i++){
      a.stepSubstep();b.stepSubstep();expect(b.getBodyState('ball')).toEqual(a.getBodyState('ball'));expect(b.drainContactEvents()).toEqual(a.drainContactEvents());expect(b.getActiveContacts()).toEqual(a.getActiveContacts());
      if(i%30===0)expect(sha(internal(a).takeSnapshot())).toBe(sha(internal(b).takeSnapshot()));
    }
    expect(oldSync).toHaveBeenCalledTimes(120);expect(newSync).not.toHaveBeenCalled();
    const ca=a.takeCheckpoint(),cb=b.takeCheckpoint();a.stepSubstep();b.stepSubstep();a.restoreCheckpoint(ca);b.restoreCheckpoint(cb);
    for(let i=0;i<30;i++){a.stepSubstep();b.stepSubstep();expect(b.getBodyState('ball')).toEqual(a.getBodyState('ball'));}
    // Exposure revokes optimization for the lifetime of the adapter, even if a
    // caller subsequently invokes the configuration method.
    const escaped=b.getRapierWorld(),spy=vi.spyOn(escaped,'mapNewSoftBodies');expect(b.configureRigidOnlyStep()).toBe(false);b.stepSubstep();expect(spy).toHaveBeenCalledTimes(1);
  }finally{a.dispose();b.dispose();}
});
it('retains upstream wrapper synchronization when a soft body exists',()=>{
  const a=new RapierPhysicsAdapter({substepDt:1/120,internalSubsteps:1});
  try{expect(a.configureRigidOnlyStep()).toBe(true);const w=internal(a);w.createSoftBody(RAPIER.SoftBodyDesc.rope({x:0,y:2,z:0},{x:1,y:2,z:0},4));expect(w.softBodies.raw.len()).toBe(1);const spy=vi.spyOn(w,'mapNewSoftBodies');a.stepSubstep();expect(spy).toHaveBeenCalledTimes(1);expect(a.configureRigidOnlyStep()).toBe(false);}
  finally{a.dispose();}
});
it('measures identical v1.4 physics outputs, with the same WASM kernels in both modes',()=>{
  for(const fixture of ['passive','powered','rover']){
    const raw=JSON.parse(fs.readFileSync(`fixtures/machines/${fixture==='rover'?'reference-rover-v14':'max-scale-128-v14'}.json`,'utf8'));
    if(fixture==='powered')raw.controller={version:'expr-1.0',state:{},statements:[],outputs:{[raw.actuators[0].id]:{mode:'drive',expr:'0.15'}}};
    const m=validateAndAssembleMachineV14(JSON.stringify(raw));if(!m.ok)throw Error(JSON.stringify(m.errors));
    const run=(rigidOnlyStep:boolean,hash:boolean)=>{
      const s=new V14PhysicsSimulation(m,createFlatAsphaltEnvironment(),{maxCompetitionTicks:240,externalContactsOnly:true,rigidOnlyStep});const h=createHash('sha256'),times:number[]=[];
      try{for(let i=0;i<600;i++){const t=performance.now(),x=s.stepOuterTick(),ms=performance.now()-t;if(!x.committed)throw Error(JSON.stringify({i,x}));if(x.phase==='COMPETITION')times.push(ms);if(hash)h.update(JSON.stringify({x,battery:s.getBattery(),audit:s.getEnergyAudit(),telemetry:s.getPhysicalTelemetry(),contact:s.getContactState()}));}expect(times.length).toBe(240);return {rigidOnlyStep,hash:h.digest('hex'),mean:times.reduce((a,b)=>a+b,0)/times.length,p95:[...times].sort((a,b)=>a-b)[Math.ceil(times.length*.95)-1]};}finally{s.dispose();}
    };
    const old=run(false,true),fast=run(true,true);expect(fast.hash).toBe(old.hash);
    const report=[false,true,true,false,false,true,true,false].map(x=>run(x,false));console.log('RIGID_ONLY_BENCH '+JSON.stringify({fixture,old,fast,report}));
  }
},90000);
it('drains events enabled after a probe obtains a live collider',()=>{
  const a=new RapierPhysicsAdapter({substepDt:1/120,internalSubsteps:1});
  try{
    a.createBody({id:'floor',type:'fixed'});
    a.createCollider({id:'base',bodyId:'floor',shape:{kind:'box',halfExtents:[1,.1,1]},frictionMu:.5});
    a.createBody({id:'ball',type:'dynamic',translation:[0,.29,0]});
    a.createCollider({id:'wheel',bodyId:'ball',shape:{kind:'sphere',radius:.2},frictionMu:.5,density:10});
    a.getRapierCollider('wheel').setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
    a.stepSubstep();
    expect(a.drainContactEvents().length).toBeGreaterThan(0);
    expect(a.drainContactEvents()).toEqual([]);
  }finally{a.dispose();}
});
