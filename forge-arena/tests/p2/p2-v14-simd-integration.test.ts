import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {it,expect} from 'vitest';
import {forgeScratchAbi,forgeEngineWasmSha256} from '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js';
import {validateAndAssembleMachineV14} from '@forge-arena/assembly';
import {isBodyBatchAvailable,isContactBatchAvailable} from '@forge-arena/physics-rapier';
import {V14PhysicsSimulation,createFlatAsphaltEnvironment} from '@forge-arena/sim-core';
import {V14CourseRun} from '../../apps/web-worker/src/v14-course-runner';
import {V14_SCALAR_ENGINE,V14_SIMD_ENGINE} from '../../apps/web-worker/src/v14-contract';

const output=process.env.FORGE_V14_BENCHMARK_OUTPUT;
it.skipIf(!output)('measures the fully integrated path and verifies real WASM kernels',()=>{
  expect(isBodyBatchAvailable()).toBe(true);expect(isContactBatchAvailable()).toBe(true);
  const simd=process.env.FORGE_V14_ENGINE_TEST==='simd';
  expect(forgeScratchAbi).toBe('externref');
  const binary='vendor/rapier-v14-pid-'+(simd?'simd':'scalar')+'/pkg/rapier_wasm3d_bg.wasm';
  expect(forgeEngineWasmSha256).toBe((simd?V14_SIMD_ENGINE:V14_SCALAR_ENGINE).engineWasmSha256);
  expect(createHash('sha256').update(fs.readFileSync(binary)).digest('hex')).toBe((simd?V14_SIMD_ENGINE:V14_SCALAR_ENGINE).engineWasmSha256);
  const results=[];
  const roverTrace:string[]=[];
  for(const fixture of ['passive','powered','rover']){
    const raw=JSON.parse(fs.readFileSync('fixtures/machines/'+(fixture==='rover'?'reference-rover-v14':'max-scale-128-v14')+'.json','utf8'));
    if(fixture==='powered')raw.controller={version:'expr-1.0',state:{},statements:[],outputs:{[raw.actuators[0].id]:{mode:'drive',expr:'0.15'}}};
    const m=validateAndAssembleMachineV14(JSON.stringify(raw));if(!m.ok)throw Error(JSON.stringify(m.errors));
    for(let rep=0;rep<4;rep++){
      const sim=new V14PhysicsSimulation(m,createFlatAsphaltEnvironment(),{maxCompetitionTicks:240,externalContactsOnly:m.ir.metrics.colliderCount>=32});
      const times:number[]=[],h=createHash('sha256');
      try{
        for(let i=0;i<600;i++){
          const t=performance.now(),x=sim.stepOuterTick(),ms=performance.now()-t;
          expect(x.committed,JSON.stringify({i,x})).toBe(true);
          if(x.phase==='COMPETITION')times.push(ms);
          const state={x,battery:sim.getBattery(),audit:sim.getEnergyAudit(),telemetry:sim.getPhysicalTelemetry(),contact:sim.getContactState()};
          const serialized=JSON.stringify(state);
          h.update(serialized);
          if(fixture==='rover'&&rep===0)roverTrace.push(serialized);
        }
        expect(times.length).toBe(240);
        const row={fixture,rep,ticks:times.length,mean:times.reduce((a,b)=>a+b,0)/times.length,p95:[...times].sort((a,b)=>a-b)[Math.ceil(times.length*.95)-1],hash:h.digest('hex')};
        console.log('V14_INTEGRATED '+JSON.stringify(row));results.push(row);
      }finally{sim.dispose();}
    }
  }
  const engine=process.env.FORGE_V14_ENGINE_TEST==='simd'?V14_SIMD_ENGINE:V14_SCALAR_ENGINE;
  const run=new V14CourseRun(fs.readFileSync('fixtures/machines/reference-rover-v14.json','utf8'),'practice-01',undefined,undefined,engine);
  let course;
  try{
    for(let i=0;i<14760&&!run.done;i++)run.step();
    if(!run.done)run.abort();
    course=run.result();
  }finally{run.dispose();}
  expect(course.engineWasmSha256).toBe(engine.engineWasmSha256);
  fs.writeFileSync(output!,JSON.stringify({engine,results,course,roverTrace},null,2));
},180000);
