import fs from 'node:fs';
import {it,expect} from 'vitest';
import {sha256Hex} from '@forge-arena/math';
import {COMPETITION_COURSE_IDS} from '@forge-arena/tracks';
import {calibrateScoringReferences,computeCompetitionScore} from '@forge-arena/telemetry';
import {design,type Frame} from '../../apps/web/src/open-design';
import {V14CourseRun,verifyV14Replay} from '../../apps/web-worker/src/v14-course-runner';
import {resolveCourseForRun} from '../../apps/web-worker/src/p2p3-course-environment';
import {OPEN_PHYSICS,V14_PHYSICS_REFINED} from '../../apps/web-worker/src/v14-physics-profile';
import {OPEN_RULES,OPEN_SCORING,OPEN_COURSES,OPEN_SEED,evaluateOpenCup} from '../../apps/web-worker/src/open-cup';
import {V14_SCALAR_ENGINE,V14_SIMD_ENGINE} from '../../apps/web-worker/src/v14-contract';
import rows from '../../fixtures/open/calibration.json';

it('locks the training median and measures score spread independently',()=>{
  for(const c of OPEN_COURSES){
    expect(sha256Hex(fs.readFileSync('fixtures/open/'+c.id+'.json'))).toBe(c.hash);
    expect(resolveCourseForRun(c.id,OPEN_SEED).courseHash).toBe(c.hash);
  }
  for(const name of ['Atlas','Swift','Kestrel'] as const)
    expect(design(name,3)).toBe(fs.readFileSync('fixtures/open/'+name+'.json','utf8'));
  const samples=rows.filter(r=>r.seed===1).map(r=>({...r,timeS:r.ticks/120,finished:r.reason==='FINISHED'}));
  const fit=calibrateScoringReferences(samples,{version:OPEN_RULES});
  expect(fit.config).toEqual(OPEN_SCORING);
  expect(fit.meetsAllCriteria).toBe(true);
  expect(new Set(rows.map(r=>[r.seed,r.frame,r.speed,r.course].join('/'))).size).toBe(90);
  const scores=rows.filter(r=>r.seed===102&&r.reason==='FINISHED').map(r=>computeCompetitionScore({...r,reason:'FINISHED'},fit.config)!.score);
  expect(Math.max(...scores)-Math.min(...scores)).toBeGreaterThanOrEqual(5);
});

const frame=process.env.OPEN_FRAME as Frame;
it.skipIf(!frame)('reproduces OPEN calibration and holdout runs',()=>{
  for(const seed of [1,102])for(const speed of [3,3.5,4])for(const course of COMPETITION_COURSE_IDS){
    const run=new V14CourseRun(design(frame,speed),course,seed,OPEN_PHYSICS);
    try{
      while(!run.done)run.step();
      const {reason,progress,ticks,energyJ,costCr,courseHash,machineHash,energyAudit,detail}=run.result();
      expect({frame,speed,seed,course,reason,progress,ticks,energyJ,costCr,courseHash,machineHash,energyAudit,detail})
        .toEqual(rows.find(r=>r.frame===frame&&r.speed===speed&&r.seed===seed&&r.course===course));
      expect(energyAudit.maxPositiveTickResidualJ).toBeLessThanOrEqual(.25);
    }finally{run.dispose();}
  }
},1800000);

it('handles the sudden wheel reversal on grip without exceeding the gear budget',()=>{
  const m=JSON.parse(fs.readFileSync('fixtures/machines/reference-rover-v14.json','utf8'));
  m.sensors.push({id:'vz',kind:'bodyLinearVelocityZ',target:'chassis'},{id:'yaw',kind:'bodyAngularVelocityY',target:'chassis'});
  m.controller.statements=['power = clamp((3 + vz) * 0.2 + 3 * 0.08, 0, 0.8)','rawSteer = valid != 0 ? (heading * 0.5 + lat * 0.15 - yaw * 0.1) : 0','steer = clamp(rawSteer, -0.28, 0.28)','rightDrive = -(power + steer)','leftDrive = power - steer'];
  for(const profile of [V14_PHYSICS_REFINED,OPEN_PHYSICS]){
    const run=new V14CourseRun(JSON.stringify(m),'grip',101,profile);
    try{
      while(!run.done)run.step();
      const r=run.result();
      console.log(profile.id,r.reason,r.ticks,r.energyAudit,r.detail?.slice(0,500));
      if(profile===V14_PHYSICS_REFINED)expect(r.reason).toBe('SIM_ENERGY_ANOMALY');
      else{
        expect([r.ticks,r.reason]).toEqual([1117,'OUT_OF_BOUNDS']);
        expect(r.energyAudit.maxGearExcessJ).toBeLessThanOrEqual(.001);
        expect(r.energyAudit.cumulativeGearExcessJ).toBeLessThanOrEqual(.01);
      }
    }finally{run.dispose();}
  }
},90000);

it.skipIf(!process.env.FORGE_V14_ENGINE_TEST)('runs, ranks and verifies the frozen event',()=>{
  const results=OPEN_COURSES.map(({id},i)=>{
    const run=new V14CourseRun(design('Atlas',3),id,OPEN_SEED,OPEN_PHYSICS);
    try{
      while(!run.done)run.step();
      const result=run.result();
      if(i===0){
        const record=run.replayRecord()!;
        expect(verifyV14Replay(record).ok).toBe(true);
        expect(()=>verifyV14Replay({...record,...(record.engineVariant==='scalar'?V14_SIMD_ENGINE:V14_SCALAR_ENGINE)})).toThrow(/identity/);
      }
      return result;
    }finally{run.dispose();}
  });
  console.log(results.map(r=>[r.courseId,r.reason,r.ticks,r.score]));
  expect(evaluateOpenCup(results).status).toBe('RANKED');
  expect(()=>evaluateOpenCup(results.slice(1))).toThrow();
  for(const patch of [{machineHash:'x'},{score:100},{courseHash:'x'},{ticks:0},{score:null},{physicsVersion:'x'}])
    expect(()=>evaluateOpenCup([{...results[0]!,...patch},...results.slice(1)])).toThrow();
},240000);

it.skipIf(!process.env.OPEN_ENDURANCE)('completes 72,000 powered computer ticks at rest in LAB',()=>{
  const m=JSON.parse(design('Atlas',3));
  m.controller={version:'expr-1.0',state:{},statements:[],outputs:{}};
  const run=new V14CourseRun(JSON.stringify(m),'lab-endurance',undefined,OPEN_PHYSICS);
  try{
    while(!run.done)run.step();
    const r=run.result();
    console.log(r);
    expect([r.ticks,r.reason,r.score]).toEqual([72000,'TIME_LIMIT',null]);
    expect(r.energyJ).toBeCloseTo(1200,6);
  }finally{run.dispose();}
},900000);
