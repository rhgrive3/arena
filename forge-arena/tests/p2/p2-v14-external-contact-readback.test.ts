import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {it,expect} from 'vitest';
import {validateAndAssembleMachineV14} from '@forge-arena/assembly';
import {RapierPhysicsAdapter} from '@forge-arena/physics-rapier';
import {V14PhysicsSimulation,createFlatAsphaltEnvironment} from '@forge-arena/sim-core';
import {V14CourseRun} from '../../apps/web-worker/src/v14-course-runner';
const mean=(a:number[])=>a.reduce((x,y)=>x+y,0)/a.length;
const load=(mode:string)=>{const raw=JSON.parse(fs.readFileSync(`fixtures/machines/${mode==='rover'?'reference-rover-v14':'max-scale-128-v14'}.json`,'utf8'));
 if(mode==='powered')raw.controller={version:'expr-1.0',state:{},statements:[],outputs:{[raw.actuators[0].id]:{mode:'drive',expr:'0.15'}}};return JSON.stringify(raw);};
it('external readback is an exact projection of full contacts across fixed and mixed ordering',()=>{
 for(const environmentFirst of [true,false]){
 const a=new RapierPhysicsAdapter({substepDt:1/120,internalSubsteps:1});
 try{const ground=()=>{a.createBody({id:'ground',type:'fixed'});a.createCollider({id:'z-ground',bodyId:'ground',shape:{kind:'trimesh',vertices:new Float32Array([-3,0,-3,-3,0,3,3,0,3,3,0,-3]),indices:new Uint32Array([0,1,2,0,2,3])},frictionMu:.81});};
 if(environmentFirst)ground();
 a.createBody({id:'box',type:'dynamic',translation:[0,.25,0],linvel:[.4,0,0],angvel:[0,.2,0]});a.createCollider({id:'a-box',bodyId:'box',shape:{kind:'box',halfExtents:[.3,.25,.3]},frictionMu:.49,density:10});
 if(!environmentFirst)ground();
 a.createBody({id:'ball',type:'dynamic',translation:[0,.8,0]});a.createCollider({id:'m-ball',bodyId:'ball',shape:{kind:'sphere',radius:.3},frictionMu:.36,density:10});
 const selection={machine:new Set(['a-box','m-ball']),environment:new Set(['z-ground'])};
 let total=0,internal=0;
 const check=()=>{const all=a.getActiveContacts('reference');const selected=all.filter(c=>selection.environment.has(c.colliderA)||selection.environment.has(c.colliderB));total+=selected.length;internal+=all.length-selected.length;
 for(const mode of ['reference','numeric','wasm','auto'] as const)expect(a.getActiveContacts(mode,selection)).toEqual(selected);};
 for(let i=0;i<90;i++){a.stepSubstep();check();}
 expect(total).toBeGreaterThan(0);expect(internal).toBeGreaterThan(0);
 const cp=a.takeCheckpoint();a.stepSubstep();check();a.restoreCheckpoint(cp);check();
 }finally{a.dispose();}
 }
});
it('compares all physical outputs except the explicitly projected contact list',()=>{
 for(const mode of ['passive','powered','rover']){
 const m=validateAndAssembleMachineV14(load(mode));if(!m.ok)throw Error(JSON.stringify(m.errors));
 const run=(externalContactsOnly:boolean,check:boolean)=>{
 const sim=new V14PhysicsSimulation(m,createFlatAsphaltEnvironment(),{maxCompetitionTicks:240,externalContactsOnly});
 const times:number[]=[],h=createHash('sha256');let contacts=0;
 try{for(let i=0;i<600;i++){const t=performance.now(),x=sim.stepOuterTick(),ms=performance.now()-t;if(!x.committed||!x.readback)throw Error(JSON.stringify({i,x}));if(x.phase==='COMPETITION')times.push(ms);
 contacts+=x.readback.activeContacts.length;
 if(externalContactsOnly)expect(x.readback.activeContacts.every(c=>c.colliderA==='env_ground_asphalt'||c.colliderB==='env_ground_asphalt')).toBe(true);
 if(check){const filtered=x.readback.activeContacts.filter(c=>c.colliderA==='env_ground_asphalt'||c.colliderB==='env_ground_asphalt');h.update(JSON.stringify({tick:{...x,readback:{...x.readback,activeContacts:filtered}},battery:sim.getBattery(),audit:sim.getEnergyAudit(),telemetry:sim.getPhysicalTelemetry(),contact:sim.getContactState()}));}
 }expect(times.length).toBe(240);const sorted=[...times].sort((a,b)=>a-b);return {externalContactsOnly,mean:mean(times),p95:sorted[Math.ceil(.95*sorted.length)-1],contacts,hash:h.digest('hex')};}finally{sim.dispose();}
 };
 const old=run(false,true),fast=run(true,true);expect(fast.hash).toBe(old.hash);expect(fast.contacts).toBeGreaterThan(0);expect(fast.contacts).toBeLessThanOrEqual(old.contacts);
 const report=[];for(const variant of [false,true,true,false,false,true,true,false])report.push(run(variant,false));
 console.info('EXTERNAL_CONTACT_BENCH '+JSON.stringify({mode,old,fast,report}));
 }
},90000);
it('preserves all published course telemetry, pose and outcome including abnormal stops',()=>{
 for(const mode of ['rover','powered']){
 const raw=load(mode),a=new V14CourseRun(raw,'practice-01',undefined,{solverIterations:24,externalContactsOnly:false}),b=new V14CourseRun(raw,'practice-01',undefined,{solverIterations:24,externalContactsOnly:true});
 try{for(let i=0;i<700&&!a.done&&!b.done;i++){a.step();b.step();expect(a.done).toBe(b.done);expect(a.telemetry()).toEqual(b.telemetry());const x=new ArrayBuffer(a.bodyCount*28),y=new ArrayBuffer(b.bodyCount*28);a.writePoses(x);b.writePoses(y);expect(new Float32Array(x)).toEqual(new Float32Array(y));}if(!a.done)a.abort();if(!b.done)b.abort();
 // physicsCalibration records the (intentionally different) inputs; every physical/outcome field must match exactly.
 const {physicsCalibration:ca,...ra}=a.result(),{physicsCalibration:cb,...rb}=b.result();
 expect(ca).toEqual({solverIterations:24,externalContactsOnly:false});expect(cb).toEqual({solverIterations:24,externalContactsOnly:true});
 expect(ra).toEqual(rb);}finally{a.dispose();b.dispose();}
 }
},30000);
