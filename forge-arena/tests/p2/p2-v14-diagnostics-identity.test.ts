import fs from 'node:fs';
import {it,expect} from 'vitest';
import {sha256Hex} from '@forge-arena/math';
import {validateAndAssembleMachineV14} from '@forge-arena/assembly';
import {V14PhysicsSimulation,createFlatAsphaltEnvironment} from '@forge-arena/sim-core';
import {V14CourseRun} from '../../apps/web-worker/src/v14-course-runner';
import {REFERENCE_ROVER_V14_UTF8,PRACTICE_01_UTF8} from '../../apps/web/src/views/reference-assets.generated';
const raw=fs.readFileSync('fixtures/machines/reference-rover-v14.json','utf8');
it('uses the original fixed practice and submitted machine UTF-8 identities',()=>{
 expect(REFERENCE_ROVER_V14_UTF8).toBe(raw);expect(PRACTICE_01_UTF8).toBe(fs.readFileSync('fixtures/tracks/practice-01.json','utf8'));
 const r=new V14CourseRun(raw,'practice-01');try{r.abort();const result=r.result();expect(result.machineHash).toBe(sha256Hex(raw));expect(result.courseHash).toBe(sha256Hex(fs.readFileSync('fixtures/tracks/practice-01.json')));}finally{r.dispose();}
});
it('reports both per-evaluation flags, resets flags and retains counts',()=>{
 const obj=JSON.parse(raw);const id=obj.actuators[0].id;
 obj.controller={version:'expr-1.0',state:{},statements:['a = time == 0 ? 1/0 : 0','b = time == 0 ? 1e308*1e308 : 0'],outputs:{[id]:{mode:'drive',expr:'a+b'}}};
 const json=JSON.stringify(obj),m=validateAndAssembleMachineV14(json);if(!m.ok)throw Error(JSON.stringify(m.errors));
 const sim=new V14PhysicsSimulation(m,createFlatAsphaltEnvironment(),{maxCompetitionTicks:12});
 try{for(let i=0;i<360;i++)expect(sim.stepOuterTick().committed).toBe(true);expect(sim.getControllerDiagnostics().lastEvaluationTick).toBeNull();expect(sim.stepOuterTick().committed).toBe(true);
 expect(sim.getControllerDiagnostics()).toEqual({lastEvaluationTick:0,lastFlags:['MATH_DOMAIN','NON_FINITE'],counts:{MATH_DOMAIN:1,NON_FINITE:1}});
 for(let i=1;i<=4;i++)expect(sim.stepOuterTick().committed).toBe(true);
 expect(sim.getControllerDiagnostics()).toEqual({lastEvaluationTick:4,lastFlags:[],counts:{MATH_DOMAIN:1,NON_FINITE:1}});
 }finally{sim.dispose();}
 const r=new V14CourseRun(json,'practice-01');try{for(let i=0;i<365;i++)r.step();expect(r.telemetry().controllerDiagnostics.counts).toEqual({MATH_DOMAIN:1,NON_FINITE:1});r.abort();expect(r.result().controllerDiagnostics).toEqual(r.telemetry().controllerDiagnostics);}finally{r.dispose();}
});
