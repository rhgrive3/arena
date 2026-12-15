import fs from 'node:fs';
import path from 'node:path';
import {describe,it,expect} from 'vitest';
import {V14CourseRun} from '../../apps/web-worker/src/v14-course-runner';
import {V14_PHYSICS_REFINED,V14_PHYSICS_SINGLE_STEP} from '../../apps/web-worker/src/v14-physics-profile';
// Both the default (refined) and the rollback (single-step) path must keep these properties.
const PHYSICS=[V14_PHYSICS_REFINED,V14_PHYSICS_SINGLE_STEP];
import {validateAndAssembleMachineV14} from '@forge-arena/assembly';
import {RapierPhysicsAdapter} from '@forge-arena/physics-rapier';
import {computeMechanicalAndSpringEnergy,loadEnvironmentIntoAdapter,mapMachineIrToAdapter} from '@forge-arena/sim-core';
import {compactCoplanarTerrainStrip,createP2CourseEnvironment,resolveCourseForRun} from '../../apps/web-worker/src/p2p3-course-environment';
const raw=fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname),'../../fixtures/machines/reference-rover-v14.json'),'utf8');
describe('v1.4 candidate course runner',()=>{
  it.each(PHYSICS)('uses real $id poses and returns a simple non-official abort result',physics=>{
    const run=new V14CourseRun(raw,'practice-01',undefined,physics);
    try{
      const buffer=new ArrayBuffer(run.bodyCount*28);
      run.writePoses(buffer);
      expect(new Float32Array(buffer).every(Number.isFinite)).toBe(true);
      run.step();
      expect(run.done).toBe(false);
      run.abort();
      const result=run.result();
      expect(result.reason).toBe('HOST_ABORT');
      expect(result.score).toBeNull();
      expect(result.calibrated).toBe(false);
      expect(result.provenance).toBe('local');
      expect(result.energyJ).toBe(0);
      expect(result.machineHash).toMatch(/^[0-9a-f]{64}$/);
      expect(result.courseHash).toMatch(/^[0-9a-f]{64}$/);
      expect(result).not.toHaveProperty('stateDigest');
      expect(result).not.toHaveProperty('replayHash');
      expect([result.physicsProfile,result.physicsVersion]).toEqual([physics.id,physics.physicsVersion]);
    }finally{run.dispose();}
  });
  it.each(PHYSICS)('runs the actual practice course through settling and 120 powered ticks ($id)',physics=>{
    const run=new V14CourseRun(raw,'practice-01',undefined,physics);
    try{
      for(let i=0;i<480;i++){
        run.step();
        if(run.done)throw new Error('Unexpected termination: '+JSON.stringify(run.result()));
      }
      expect(run.competitionTick).toBe(120);
      expect(run.telemetry().energyJ).toBeGreaterThan(1);
      run.abort();
      expect(run.result().reason).toBe('HOST_ABORT');
    }finally{run.dispose();}
  });
  it('measures fixed solver iteration candidates on the actual practice course without relaxing energy limits',()=>{
    const report=[];
    for(const solverIterations of [8,12,16,24]){
      const run=new V14CourseRun(raw,'practice-01',undefined,{solverIterations,contactSpeedUncertaintyRadS:0});
      const start=performance.now();
      try{
        for(let i=0;i<480&&!run.done;i++)run.step();
        const elapsedMs=performance.now()-start;
        const acceptedTicks=run.competitionTick;
        if(!run.done)run.abort();
        const result=run.result();
        report.push({solverIterations,acceptedTicks,elapsedMs,reason:result.reason,audit:result.energyAudit});
      }finally{run.dispose();}
    }
    console.info('V14_FIXED_SOLVER_CALIBRATION '+JSON.stringify(report));
    expect(report.some(x=>x.acceptedTicks>=120&&x.reason==='HOST_ABORT')).toBe(true);
  });
  it.each(PHYSICS)('keeps the unpowered practice rover energy audit valid after settling ($id)',physics=>{
    const neutral=JSON.parse(raw);
    neutral.controller={version:'expr-1.0',state:{},statements:[],outputs:{}};
    const run=new V14CourseRun(JSON.stringify(neutral),'practice-01',undefined,physics);
    try{
      for(let i=0;i<480;i++){
        run.step();
        if(run.done)throw new Error('Unpowered reference termination: '+JSON.stringify(run.result()));
      }
      run.abort();
      const result=run.result();
      expect(result.ticks).toBe(120);
      expect(result.energyJ).toBeCloseTo(2,8);
      expect(result.energyAudit.maxPositiveTickResidualJ).toBeLessThanOrEqual(0.25);
      expect(result.energyAudit.maxPositiveRunResidualJ).toBeLessThanOrEqual(1);
    }finally{run.dispose();}
  });
  it.each(PHYSICS)('repeats the same powered candidate state and score accounting ten times in one environment ($id)',physics=>{
    let reference:string|undefined;
    for(let n=0;n<10;n++){
      const run=new V14CourseRun(raw,'practice-01',undefined,physics);
      try{
        for(let i=0;i<480;i++){run.step();if(run.done)throw new Error(JSON.stringify(run.result()));}
        const buffer=new ArrayBuffer(run.bodyCount*28);run.writePoses(buffer);
        run.abort();
        const actual=JSON.stringify({poses:Array.from(new Float32Array(buffer)),result:run.result()});
        if(reference===undefined)reference=actual;else expect(actual).toBe(reference);
      }finally{run.dispose();}
    }
  });
  it.each(PHYSICS)('records the candidate reference rover full-course outcome for calibration, never certifies it ($id)',physics=>{
    const run=new V14CourseRun(raw,'practice-01',undefined,physics);
    try{
      const start=performance.now();
      for(let i=0;i<14760&&!run.done;i++)run.step();
      if(!run.done)throw new Error('Course did not terminate at its fixed tick limit');
      const result=run.result();
      console.info('V14_REFERENCE_FULL_COURSE '+JSON.stringify({result,elapsedMs:performance.now()-start}));
      expect(result.calibrated).toBe(false);
      if(result.reason==='SIM_ENERGY_ANOMALY'||result.reason==='SIM_NUMERICAL_FAILURE'||result.reason==='INVALID_DESIGN')expect(result.score).toBeNull();
      expect(result.ticks).toBeGreaterThanOrEqual(120);
    }finally{run.dispose();}
  },30000);
  it('compares fixed contact solver profiles over entire powered runs, never accepting an energy anomaly',()=>{
    const profiles=[
      {solverIterations:24,internalPgsIterations:1,contactNaturalFrequency:30},
      {solverIterations:24,internalPgsIterations:1,contactNaturalFrequency:15},
      {solverIterations:24,internalPgsIterations:2,contactNaturalFrequency:15},
      {solverIterations:16,internalPgsIterations:2,contactNaturalFrequency:20},
      {solverIterations:32,internalPgsIterations:1,contactNaturalFrequency:20},
      {solverIterations:32,internalPgsIterations:2,contactNaturalFrequency:30},
      {solverIterations:24,internalPgsIterations:2,contactNaturalFrequency:30},
      {solverIterations:16,internalPgsIterations:4,contactNaturalFrequency:30}
    ];
    for(const profile of profiles){
      const run=new V14CourseRun(raw,'practice-01',undefined,{...profile,contactSpeedUncertaintyRadS:0});
      const start=performance.now();
      try{
        for(let i=0;i<14760&&!run.done;i++)run.step();
        expect(run.done).toBe(true);
        const result=run.result();
        console.info('V14_FULL_SOLVER_PROFILE '+JSON.stringify({profile,result,elapsedMs:performance.now()-start}));
        if(result.reason==='SIM_ENERGY_ANOMALY'||result.reason==='SIM_NUMERICAL_FAILURE'||result.reason==='INVALID_DESIGN')expect(result.score).toBeNull();
        expect(result.calibrated).toBe(false);
      }finally{run.dispose();}
    }
  },120000);
  it('measures independent unpowered impacts at 120/240/480Hz with no torque and no scoring',()=>{
    const assembly=validateAndAssembleMachineV14(raw);
    if(!assembly.ok)throw Error(JSON.stringify(assembly.errors));
    const env=createP2CourseEnvironment(resolveCourseForRun('practice-01'));
    for(const hz of [120,240,480]){
      const adapter=new RapierPhysicsAdapter({substepDt:1/hz,internalSubsteps:1,numSolverIterations:24,contactNaturalFrequency:30});
      try{
        const envColliderIds=loadEnvironmentIntoAdapter(adapter,env);
        const mapped=mapMachineIrToAdapter(adapter,assembly.ir,env,{envColliderIds});
        // Apply consistent initial translation and velocity to every body: no drive, no battery and no artificial impulses thereafter.
        for(const b of mapped.bodies){
          const state=adapter.getBodyState(b.bodyId);
          adapter.setBodyPose(b.bodyId,[state.translation[0],state.translation[1]+0.25,state.translation[2]],state.rotation);
          adapter.setBodyVelocity(b.bodyId,[0,0,-4],[0,0,0]);
        }
        let prev=computeMechanicalAndSpringEnergy(adapter,mapped).totalMechanicalEnergyJ;
        const initial=prev;
        let maxTick=0,maxRun=0;
        for(let tick=0;tick<hz*2;tick++){
          adapter.stepSubstep();
          const energy=computeMechanicalAndSpringEnergy(adapter,mapped).totalMechanicalEnergyJ;
          expect(Number.isFinite(energy)).toBe(true);
          maxTick=Math.max(maxTick,energy-prev);
          maxRun=Math.max(maxRun,energy-initial);
          prev=energy;
        }
        console.info('V14_PASSIVE_RESOLUTION '+JSON.stringify({hz,maxTick,maxRun,initial,final:prev}));
      }finally{adapter.dispose();}
    }
  },30000);

  it('compares fixed speed uncertainty margins without changing any actual-work acceptance tolerance',()=>{
    for(const solverIterations of [16,24]){
      for(const contactSpeedUncertaintyRadS of [20,40,60,100,160]){
        const run=new V14CourseRun(raw,'practice-01',undefined,{solverIterations,internalPgsIterations:2,contactSpeedUncertaintyRadS});
        const start=performance.now();
        try{
          for(let i=0;i<14760&&!run.done;i++)run.step();
          expect(run.done).toBe(true);
          const result=run.result();
          console.info('V14_SPEED_MARGIN '+JSON.stringify({solverIterations,contactSpeedUncertaintyRadS,result,elapsedMs:performance.now()-start}));
          if(result.reason==='SIM_ENERGY_ANOMALY'||result.reason==='SIM_NUMERICAL_FAILURE'||result.reason==='INVALID_DESIGN')expect(result.score).toBeNull();
        }finally{run.dispose();}
      }
    }
  },120000);

  it('coalesces only exactly coplanar terrain while retaining every material seam and sampled height',()=>{
    const bundle=resolveCourseForRun('practice-01');
    let before=0,after=0;
    for(const seg of bundle.course.terrain.segments){
      const compact=compactCoplanarTerrainStrip(seg.vertices,seg.indices);
      before+=seg.indices.length/3;after+=compact.indices.length/3;
      expect(compact.vertices[2]).toBe(Math.fround(seg.vertices[2]!));
      expect(compact.vertices[compact.vertices.length-1]).toBe(Math.fround(seg.vertices[seg.vertices.length-1]!));
      let j=0;
      for(let i=0;i<seg.vertices.length;i+=6){
        const z=Math.fround(seg.vertices[i+2]!),y=Math.fround(seg.vertices[i+1]!);
        while(j+6<compact.vertices.length-6&&z<compact.vertices[j+8]!)j+=6;
        const z0=compact.vertices[j+2]!,z1=compact.vertices[j+8]!;
        const y0=compact.vertices[j+1]!,y1=compact.vertices[j+7]!;
        expect(Math.abs(y-(y0+(y1-y0)*(z-z0)/(z1-z0)))).toBeLessThan(0.00001);
      }
    }
    console.info('V14_TERRAIN_COMPACTION '+JSON.stringify({before,after}));
    expect(after).toBeLessThan(before);
  });
  it('compares exact-surface compact terrain and CCD budgets without relaxing the audit',()=>{
    for(const profile of [
      {solverIterations:24,internalPgsIterations:1,contactSpeedUncertaintyRadS:0,compactTerrain:true,maxCcdSubsteps:2},
      {solverIterations:24,internalPgsIterations:1,contactSpeedUncertaintyRadS:40,compactTerrain:true,maxCcdSubsteps:2},
      {solverIterations:16,internalPgsIterations:2,contactSpeedUncertaintyRadS:100,compactTerrain:true,maxCcdSubsteps:2},
      {solverIterations:24,internalPgsIterations:1,contactSpeedUncertaintyRadS:0,compactTerrain:true,maxCcdSubsteps:4},
      {solverIterations:16,internalPgsIterations:2,contactSpeedUncertaintyRadS:100,compactTerrain:true,maxCcdSubsteps:4},
      {solverIterations:24,internalPgsIterations:1,contactSpeedUncertaintyRadS:0,compactTerrain:false,maxCcdSubsteps:4}
    ]){
      const run=new V14CourseRun(raw,'practice-01',undefined,profile);
      const start=performance.now();
      try{
        for(let i=0;i<14760&&!run.done;i++)run.step();
        expect(run.done).toBe(true);
        const result=run.result();
        console.info('V14_COMPACT_COURSE '+JSON.stringify({profile,ticks:result.ticks,reason:result.reason,progress:result.progress,audit:result.energyAudit,detail:result.detail,elapsedMs:performance.now()-start}));
        if(result.reason==='SIM_ENERGY_ANOMALY'||result.reason==='SIM_NUMERICAL_FAILURE'||result.reason==='INVALID_DESIGN')expect(result.score).toBeNull();
      }finally{run.dispose();}
    }
  },120000);
});
