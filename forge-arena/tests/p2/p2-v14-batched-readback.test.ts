import fs from 'node:fs';
import {describe,it,expect} from 'vitest';
import {RapierPhysicsAdapter,isBodyBatchAvailable,isContactBatchAvailable} from '@forge-arena/physics-rapier';
import {validateAndAssembleMachineV14,validateAndAssembleMachine} from '@forge-arena/assembly';
import {V14PhysicsSimulation,createFlatAsphaltEnvironment,mapMachineIrToAdapter,loadEnvironmentIntoAdapter} from '@forge-arena/sim-core';

const load=(name:string)=>fs.readFileSync(`fixtures/machines/${name}.json`,'utf8');
describe('v1.4 dense native readback',()=>{
 it('loads the pinned native body and contact kernels',()=>{
   expect(isBodyBatchAvailable()).toBe(true);expect(isContactBatchAvailable()).toBe(true);
 });
 it('matches every raw body field and joint field across motion, slider, pose resets and topology changes',()=>{
   const result=validateAndAssembleMachine(load('transformer-s1'));
   if(!result.ok)throw Error(JSON.stringify(result.errors));
   const a=new RapierPhysicsAdapter({substepDt:1/120,internalSubsteps:1});
   const b=new RapierPhysicsAdapter({substepDt:1/120,internalSubsteps:1});
   try{
     const env=createFlatAsphaltEnvironment();
     const m=mapMachineIrToAdapter(a,result.ir,env,{envColliderIds:loadEnvironmentIntoAdapter(a,env)});
     mapMachineIrToAdapter(b,result.ir,env,{envColliderIds:loadEnvironmentIntoAdapter(b,env)});
     const ids=m.bodies.map(x=>x.bodyId),joints=m.joints.map(x=>x.jointId);
     expect(a.configureV14Readback(ids,joints)).toBe(true);
     const check=()=>{
       ids.forEach((id,i)=>{expect(a.getV14BodyStateAt(i,id)).toEqual(a.getBodyState(id));expect(a.getV14BodyStateAt(i,id)).toEqual(b.getBodyState(id));});
       joints.forEach((id,i)=>{expect(a.getV14JointStateAt(i,id)).toEqual(a.getJointState(id));expect(a.getV14JointStateAt(i,id)).toEqual(b.getJointState(id));});
       expect(a.getActiveContacts('wasm')).toEqual(b.getActiveContacts('reference'));
     };
     check();
     for(let t=0;t<90;t++){
       if(t===15){
         for(const id of ids){a.setBodyVelocity(id,[0.1,0,-0.2],[0,0.2,0]);b.setBodyVelocity(id,[0.1,0,-0.2],[0,0.2,0]);}
         check();
       }
       if(t===30){
         for(const id of ids){const x=a.getBodyState(id);const p=[x.translation[0],x.translation[1]+0.05,x.translation[2]] as const;a.setBodyPose(id,p,x.rotation);b.setBodyPose(id,p,x.rotation);}
         check();
       }
       a.stepSubstep();b.stepSubstep();check();
     }
     // The generic adapter can still mutate topology; opt-in static cache is
     // disabled rather than carrying old mass/handle data across a mutation.
     const id=ids[0]!;
     for(const x of [a,b])x.createCollider({id:'extra-test',bodyId:id,shape:{kind:'sphere',radius:0.05},localTranslation:[0,0.5,0],density:1,frictionMu:0.5});
     a.stepSubstep();b.stepSubstep();check();
     const cp=a.takeCheckpoint();a.restoreCheckpoint(cp);
     check();
   }finally{a.dispose();b.dispose();}
 },30000);
 it('compares an actuated large graph without ignoring rejected physical ticks',()=>{
   const machine=JSON.parse(load('max-scale-128-v14'));
   const actuator=machine.actuators[0]?.id;if(typeof actuator!=='string')throw Error('Missing actuator');
   machine.controller={version:'expr-1.0',state:{},statements:[],outputs:{[actuator]:{mode:'drive',expr:'0.15'}}};
   const result=validateAndAssembleMachineV14(JSON.stringify(machine));if(!result.ok)throw Error(JSON.stringify(result.errors));
   const a=new V14PhysicsSimulation(result,createFlatAsphaltEnvironment(),{maxCompetitionTicks:240,acceleration:'reference'});
   const b=new V14PhysicsSimulation(result,createFlatAsphaltEnvironment(),{maxCompetitionTicks:240,acceleration:'wasm'});
   let accepted=0;
   try{
     for(let i=0;i<600;i++){
       const x=a.stepOuterTick(),y=b.stepOuterTick();expect(y).toEqual(x);
       expect(b.getBattery()).toEqual(a.getBattery());expect(b.getEnergyAudit()).toEqual(a.getEnergyAudit());
       if(x.phase==='COMPETITION'&&x.committed)accepted++;
       if(a.isTerminated())break;
     }
     expect(accepted).toBeGreaterThan(0);
     expect(b.getBattery().cumulativeMotorBusEnergyJ).toBeGreaterThan(0);
     console.info('V14_POWERED_LARGE_EQUIVALENCE '+JSON.stringify({accepted,energyJ:b.getBattery().cumulativeEnergyJ,terminated:b.isTerminated()}));
   }finally{a.dispose();b.dispose();}
 },30000);
});
