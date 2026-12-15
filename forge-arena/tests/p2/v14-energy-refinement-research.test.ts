import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {beforeAll,describe,expect,it,vi} from 'vitest';
import {validateAndAssembleMachineV14} from '@forge-arena/assembly';
import {RapierPhysicsAdapter} from '@forge-arena/physics-rapier';
import {V14PhysicsSimulation,createFlatAsphaltEnvironment,predictWithLocalInertia} from '@forge-arena/sim-core';
import {V14CourseRun} from '../../apps/web-worker/src/v14-course-runner';
import {CourseRulesEvaluator} from '@forge-arena/telemetry';
import {createP2CourseEnvironment,resolveCourseForRun} from '../../apps/web-worker/src/p2p3-course-environment';
import {COMPETITION_COURSE_IDS,LAB_COURSE_IDS} from '@forge-arena/tracks';
import {V14_DEFAULT_PHYSICS_PROFILE,V14_PHYSICS_REFINED} from '../../apps/web-worker/src/v14-physics-profile';

const raw=fs.readFileSync('fixtures/machines/reference-rover-v14.json','utf8');
// Activated default physics (docs/v14-physics-activation.md). The 33 complete course cases below
// construct V14CourseRun without a physics argument, i.e. exactly the production default path.
const profile=V14_PHYSICS_REFINED.calibration!;
const rows:unknown[]=[];
const timings:{label:string;course:string;seed?:number;samplesMs:number[]}[]=[];
const cases:{course:string;seed?:number;raw:string;label:string}[]=[];
for(const course of ['practice-01',...COMPETITION_COURSE_IDS,...LAB_COURSE_IDS])cases.push({course,raw,label:'reference'});
for(const seed of [1,20261214,4294967295])for(const course of COMPETITION_COURSE_IDS)cases.push({course,seed,raw,label:'rover'});
for(const factor of [.5,1]){
  const m=JSON.parse(raw);
  m.controller={version:'expr-1.0',state:{},statements:[],outputs:Object.fromEntries(m.actuators.map((a:{id:string})=>[a.id,{mode:'drive',expr:String(a.id.endsWith('R')?-factor:factor)}]))};
  for(const course of ['practice-01','lab-flat','step','mixed'])cases.push({course,raw:JSON.stringify(m),label:'constant-'+factor});
}
describe.skipIf(process.env.FORGE_ENERGY_REFINEMENT_RESEARCH!=='1')('v1.4 default physics energy audit (33 complete cases, not official calibration)',()=>{
  beforeAll(()=>{
    // Warm up one-time V8 JS/WASM compilation (including refinement restore path) before timing all 33 complete runs.
    const w=new V14CourseRun(raw,'practice-01');
    try{for(let i=0;i<14760&&!w.done;i++)w.step();}finally{w.dispose();}
  },60000);
  it.each(cases)('$label $course $seed',c=>{
    const r=new V14CourseRun(c.raw,c.course,c.seed);
    try{
      const trace=createHash('sha256');
      const poses=new ArrayBuffer(r.bodyCount*28);
      const times:number[]=[],settlingTimes:number[]=[];
      for(let i=0;i<14760&&!r.done;i++){
        const competing=r.phase==='COMPETITION',start=performance.now();
        r.step();(competing?times:settlingTimes).push(performance.now()-start);
        r.writePoses(poses);
        trace.update(new Uint8Array(poses));
        trace.update(JSON.stringify(r.telemetry()));
      }
      if(!r.done)r.abort();
      const x=r.result(),a=x.energyAudit;
      // The audited path must be the default and must be the refined physics.
      expect(V14_DEFAULT_PHYSICS_PROFILE).toBe(V14_PHYSICS_REFINED);
      expect([x.physicsProfile,x.physicsVersion]).toEqual([V14_PHYSICS_REFINED.id,V14_PHYSICS_REFINED.physicsVersion]);
      expect(['SIM_ENERGY_ANOMALY','SIM_NUMERICAL_FAILURE','INVALID_DESIGN','HOST_ABORT']).not.toContain(x.reason);
      expect(a.maxPositiveTickResidualJ).toBeLessThanOrEqual(.25);
      expect(a.maxPositiveRunResidualJ).toBeLessThanOrEqual(1);
      expect(a.maxBatteryExcessJ).toBeLessThanOrEqual(.001);
      expect(a.maxGearExcessJ).toBeLessThanOrEqual(.001);
      expect(a.cumulativeBatteryExcessJ).toBeLessThanOrEqual(.01);
      expect(a.cumulativeGearExcessJ).toBeLessThanOrEqual(.01);
      const {engineVariant,engineWasmSha256,...result}=x;
      const row={label:c.label,course:c.course,seed:c.seed,result,refinement:r.refinementStats(),trace:trace.digest('hex')};
      // Include every competition sample (first tick and retries included).
      expect(times.length).toBe(x.ticks);
      expect(times.length).toBeGreaterThan(0);
      rows.push(row);
      timings.push({label:c.label,course:c.course,seed:c.seed,samplesMs:times});
      const output=process.env.FORGE_ENERGY_REFINEMENT_OUTPUT;
      if(output)fs.writeFileSync(output,JSON.stringify({engineVariant,engineWasmSha256,rows,timings},null,2));
      console.log('ENERGY_REFINEMENT',JSON.stringify(row));
      const sorted=times.slice().sort((a,b)=>a-b);
      console.log('ENERGY_TIMING',JSON.stringify({label:c.label,course:c.course,seed:c.seed,samples:times.length,
        meanMs:times.reduce((a,b)=>a+b,0)/times.length,p95Ms:sorted[Math.ceil(sorted.length*.95)-1],p99Ms:sorted[Math.ceil(sorted.length*.99)-1],settlingMeanMs:settlingTimes.reduce((a,b)=>a+b,0)/settlingTimes.length}));
    }finally{r.dispose();}
  },180000);
});

describe.skipIf(process.env.FORGE_ENERGY_REFINEMENT_RESEARCH!=='1')('refinement transactional and worst-scale checks',()=>{
  it('rolls back a real second-substep engine failure without leaking state, energy, or control evaluation',()=>{
    const machine=JSON.parse(raw);
    machine.controller={version:'expr-1.0',state:{count:0},statements:['count = count+1','flag = 1/0'],outputs:{}};
    const m=validateAndAssembleMachineV14(JSON.stringify(machine));if(!m.ok)throw Error(JSON.stringify(m.errors));
    const sim=new V14PhysicsSimulation(m,createFlatAsphaltEnvironment(),{...profile,acceleration:'wasm',maxCompetitionTicks:4});
    try{
      for(let i=0;i<360;i++)expect(sim.stepOuterTick().committed).toBe(true);
      const state=()=>({bodies:sim.readRuleBodies(),battery:sim.getBattery(),audit:sim.getEnergyAudit(),telemetry:sim.getPhysicalTelemetry(),contacts:sim.getContactState(),control:sim.getControllerDiagnostics(),tick:sim.getTick(),steps:sim.getPhysicsStepCount()});
      const before=state(),step=RapierPhysicsAdapter.prototype.stepSubstep;
      let calls=0;
      const spy=vi.spyOn(RapierPhysicsAdapter.prototype,'stepSubstep').mockImplementation(function(this:RapierPhysicsAdapter){
        step.call(this);
        if(++calls===2)throw Error('injected post-integration failure');
      });
      try{
        const out=sim.stepOuterTick();
        expect(out.committed).toBe(false);expect(out.reason).toBe('SIM_NUMERICAL_FAILURE');
        expect(calls).toBe(2);expect(out.steps).toBe(0);
        expect(state()).toEqual(before);
      }finally{spy.mockRestore();}
    }finally{sim.dispose();}
  });
  it('reuses physical epochs without changing any tick state across real accepted retries',()=>{
    const m=validateAndAssembleMachineV14(raw);if(!m.ok)throw Error(JSON.stringify(m.errors));
    const env=createP2CourseEnvironment(resolveCourseForRun('practice-01'));
    const a=new V14PhysicsSimulation(m,env,{...profile,maxCompetitionTicks:626,cacheReadback:false});
    const b=new V14PhysicsSimulation(m,env,{...profile,maxCompetitionTicks:626,cacheReadback:true});
    const state=(sim:V14PhysicsSimulation)=>({battery:sim.getBattery(),audit:sim.getEnergyAudit(),telemetry:sim.getPhysicalTelemetry(),
      contacts:sim.getContactState(),bodies:sim.readRuleBodies(),controller:sim.getControllerDiagnostics()});
    try{
      for(let i=0;i<986;i++){
        const x=a.stepOuterTick(),y=b.stepOuterTick();
        expect(y).toEqual(x);expect(y.committed).toBe(true);expect(state(b)).toEqual(state(a));
      }
      expect(b.refinementStats().accepted).toBeGreaterThan(0);
      expect(b.getReadbackStats().bodyReads).toBeLessThan(a.getReadbackStats().bodyReads);
    }finally{a.dispose();b.dispose();}
  },180000);
  it('matches the public defensive-copy checkpoint through the entire real practice run',()=>{
    const make=()=>new V14CourseRun(raw,'practice-01',undefined,V14_PHYSICS_REFINED);
    const trace=(r:V14CourseRun)=>{
      const h=createHash('sha256'),poses=new ArrayBuffer(r.bodyCount*28);
      try{
        for(let i=0;i<14760&&!r.done;i++){
          r.step();r.writePoses(poses);h.update(new Uint8Array(poses));h.update(JSON.stringify(r.telemetry()));
        }
        expect(r.done).toBe(true);
        return {hash:h.digest('hex'),result:r.result(),refinement:r.refinementStats()};
      }finally{r.dispose();}
    };
    const actual=trace(make());
    const spy=vi.spyOn(RapierPhysicsAdapter.prototype,'captureV14Refinement').mockImplementation(function(this:RapierPhysicsAdapter){
      const cp=this.takeCheckpoint();return ()=>this.restoreCheckpoint(cp);
    });
    try{expect(trace(make())).toEqual(actual);expect(actual.refinement.accepted).toBeGreaterThan(0);}
    finally{spy.mockRestore();}
  },180000);
  it('measures fixed vs adaptive outer tick cost on the legal 128-part fixture',()=>{
    const raw=fs.readFileSync('fixtures/machines/max-scale-128-v14.json','utf8');
    for(const mode of ['fixed','adaptive'] as const){
      const m=validateAndAssembleMachineV14(raw);if(!m.ok)throw Error(JSON.stringify(m.errors));
      const sim=new V14PhysicsSimulation(m,createFlatAsphaltEnvironment(),{...(mode==='adaptive'?profile:{}),maxCompetitionTicks:240,acceleration:'wasm',externalContactsOnly:true});
      try{
        const times:number[]=[];
        for(let i=0;i<600;i++){
          const t=performance.now(),out=sim.stepOuterTick(),ms=performance.now()-t;
          expect(out.committed,JSON.stringify({i,out})).toBe(true);
          if(out.phase==='COMPETITION')times.push(ms);
        }
        const a=times.slice().sort((x,y)=>x-y);
        expect(times.length).toBe(240);
        console.log('ENERGY_STRESS_TIMING',JSON.stringify({mode,meanMs:times.reduce((x,y)=>x+y,0)/times.length,p95Ms:a[Math.ceil(a.length*.95)-1],p99Ms:a[Math.ceil(a.length*.99)-1],refinement:sim.refinementStats()}));
      }finally{sim.dispose();}
    }
  },180000);
});

describe.skipIf(process.env.FORGE_ENERGY_REFINEMENT_RESEARCH!=='1')('deferred gate support',()=>{
  it.each(['practice-01','mixed','lab-contact-step','lab-flat','lab-endurance'])('preserves full trajectory and scoring on %s',course=>{
    const run=(defer:boolean)=>{
      const evaluate=CourseRulesEvaluator.prototype.evaluateOuterTick;
      const spy=vi.spyOn(CourseRulesEvaluator.prototype,'evaluateOuterTick').mockImplementation(function(this:CourseRulesEvaluator,phase,steps,mode){
        return evaluate.call(this,phase,steps,mode,defer);
      });
      const r=new V14CourseRun(raw,course,undefined,V14_PHYSICS_REFINED);
      const h=createHash('sha256'),poses=new ArrayBuffer(r.bodyCount*28);
      try{
        for(let i=0;i<14760&&!r.done;i++){
          r.step();r.writePoses(poses);h.update(new Uint8Array(poses));h.update(JSON.stringify(r.telemetry()));
        }
        expect(r.done).toBe(true);
        return {hash:h.digest('hex'),result:r.result(),refinement:r.refinementStats()};
      }finally{r.dispose();spy.mockRestore();}
    };
    expect(run(true)).toEqual(run(false));
  },180000);
});

describe.skipIf(process.env.FORGE_ENERGY_REFINEMENT_RESEARCH!=='1')('small-machine batch acceleration',()=>{
  it.each([{course:'practice-01'},{course:'mixed'},{course:'offset',seed:4294967295},{course:'lab-flat'}])('preserves full trajectory through $course',({course,seed})=>{
    const run=(acceleration:'auto'|'auto-batched')=>{
      const r=new V14CourseRun(raw,course,seed,{...profile,acceleration});
      const h=createHash('sha256'),poses=new ArrayBuffer(r.bodyCount*28);
      const times:number[]=[];
      try{
        for(let i=0;i<14760&&!r.done;i++){
          const competing=r.phase==='COMPETITION',start=performance.now();
          r.step();if(competing)times.push(performance.now()-start);
          r.writePoses(poses);h.update(new Uint8Array(poses));h.update(JSON.stringify(r.telemetry()));
        }
        expect(r.done).toBe(true);
        const sorted=times.slice().sort((a,b)=>a-b);
        console.log('ENERGY_BATCH_AB',JSON.stringify({course,seed,acceleration,meanMs:times.reduce((a,b)=>a+b,0)/times.length,p95Ms:sorted[Math.ceil(sorted.length*.95)-1]}));
        // physicsCalibration records the (intentionally different) acceleration input; all physics must match exactly.
        const {physicsCalibration,...result}=r.result();
        expect(physicsCalibration).toEqual({...profile,acceleration});
        return {hash:h.digest('hex'),result,refinement:r.refinementStats()};
      }finally{r.dispose();}
    };
    expect(run('auto-batched')).toEqual(run('auto'));
  },180000);
});

describe('v14 refinement review regression guards',()=>{
  it('rejects non-finite or non-positive dt in predictWithLocalInertia',()=>{
    const motor={actuatorId:'m0',sku:'M200' as const,ratio:10 as const,ktNmPerA:0.05,keVsPerRad:0.05,resistanceOhm:0.5,vNominalV:24,pRatedW:200,tauMaxNm:5,efficiency:0.9,iMaxA:100};
    for(const badDt of [0,-1/120,Number.NaN,Number.POSITIVE_INFINITY,Number.NEGATIVE_INFINITY]){
      expect(()=>predictWithLocalInertia(motor,1,0.5,1,badDt)).toThrow(RangeError);
    }
    expect(Number.isFinite(predictWithLocalInertia(motor,1,0.5,1,1/240).motorSpeedRadS)).toBe(true);
  });

  it('does not bump topologyVersion on failed create/remove and restores event-collider state on restoreCheckpoint',()=>{
    const adapter=new RapierPhysicsAdapter({substepDt:1/240,internalSubsteps:1},true);
    try{
      adapter.createBody({id:'b0',type:'dynamic'});
      adapter.createCollider({id:'c0',bodyId:'b0',shape:{kind:'box',halfExtents:[0.5,0.5,0.5]},frictionMu:0.5,activeEvents:'none'});
      const cp=adapter.takeCheckpoint();
      const restore=adapter.captureV14Refinement();
      expect(()=>adapter.createBody({id:'b0',type:'dynamic'})).toThrow();
      expect(()=>adapter.removeBody('missing')).toThrow();
      expect(()=>adapter.createCollider({id:'c0',bodyId:'b0',shape:{kind:'box',halfExtents:[0.5,0.5,0.5]},frictionMu:0.5})).toThrow();
      expect(()=>adapter.removeCollider('missing')).toThrow();
      expect(()=>adapter.removeJoint('missing')).toThrow();
      expect(()=>restore()).not.toThrow();

      // Add an active-event collider, then restore the no-event checkpoint and verify event-collider flag resets.
      adapter.createCollider({id:'c_ev',bodyId:'b0',shape:{kind:'box',halfExtents:[0.1,0.1,0.1]},frictionMu:0.5,activeEvents:'collision'});
      expect((adapter as unknown as {hasActiveEventColliders:boolean}).hasActiveEventColliders).toBe(true);
      adapter.restoreCheckpoint(cp);
      expect((adapter as unknown as {hasActiveEventColliders:boolean}).hasActiveEventColliders).toBe(false);
    }finally{adapter.dispose();}
  });

  it('exposes allSweeps across all physical substeps in CourseRulesEvaluator',()=>{
    const bundle=resolveCourseForRun('practice-01');
    const evaluator=new CourseRulesEvaluator(bundle.course,[{colliderIndex:0,bodyIndex:0,localPosition:[0,0,0],localRotation:[0,0,0,1],shape:{kind:'box',halfExtents:[0.2,0.2,0.2]}}]);
    const mkBody=(z:number)=>[{bodyIndex:0,massKg:1,position:[0,0.5,z] as const,rotation:[0,0,0,1] as const,linvel:[0,0,0] as const,angvel:[0,0,0] as const,isSleeping:false}];
    const mkSub=(z0:number,z1:number)=>({
      bodiesStart:mkBody(z0),bodiesEnd:mkBody(z1),jointsEnd:[],
      powerEnd:{batteryRemainingJ:100,cumulativeEnergyJ:0,actuators:[]},
      vmTag4Payload:new Uint8Array(0),contactsEnd:[{latchedContact:true,contactNow:true}],
      contactAnomalies:0,constraintAnomalies:0,hasExternalContact:true,touchedStepCollider:false,
      landingPreRelSpeedMps:null,landingImpulseNs:null,solverTrialCount:1,numericalFailureReason:null,vmErrorReason:null,
    });
    const res=evaluator.evaluateOuterTick(0,[mkSub(0,-0.01),mkSub(-0.01,-0.02),mkSub(-0.02,-0.03),mkSub(-0.03,-0.04)],'v14-candidate');
    expect(res.allSweeps.length).toBe(4);
    expect(res.sweeps[0]).toBe(res.allSweeps[0]);
    expect(res.sweeps[1]).toBe(res.allSweeps[3]);
  });
});
