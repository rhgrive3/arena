import {readBody,readJoint,type PhysicsStateReader} from './tick-readback';
import type {MappedMachine} from './types';
import {computeMechanicalAndSpringEnergy,type MechanicalAndSpringEnergy} from './passive-elements';
import {ENERGY_BATCH_BASE64} from './energy-batch-bytes';
interface Kernel extends WebAssembly.Exports {
 memory:WebAssembly.Memory;body_ptr():number;spring_ptr():number;out_ptr():number;energy(nb:number,ns:number,g:number):number;
}
let k:Kernel|null|undefined;
function kernel():Kernel|null{
 if(k!==undefined)return k;
 try{k=new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(atob(ENERGY_BATCH_BASE64),c=>c.charCodeAt(0))),{math:{hypot4:Math.hypot}}).exports as Kernel;}catch{k=null;}return k;
}
export function isEnergyBatchAvailable():boolean{return kernel()!==null;}
export function computeEnergyBatch(reader:PhysicsStateReader,mapped:MappedMachine,gravityY=9.80665,required=false):MechanicalAndSpringEnergy{
 const w=kernel();
 if(!w||mapped.bodies.length>128||mapped.joints.length>128){
  if(required)throw new Error('Energy WASM batch unavailable or capacity exceeded');
  return computeMechanicalAndSpringEnergy(reader,mapped,gravityY);
 }
 const b=new Float64Array(w.memory.buffer,w.body_ptr(),128*21);
 const s=new Float64Array(w.memory.buffer,w.spring_ptr(),128*3);
 let i=0,ns=0;
 for(const item of mapped.bodies){
  const x=readBody(reader,item);
  b[i]=x.mass;b.set(x.linvel,i+1);b.set(x.angvel,i+4);b.set(x.worldCom,i+7);b.set(x.rotation,i+10);b.set(x.inertiaFrame,i+14);b.set(x.principalInertia,i+18);i+=21;
 }
 for(const j of mapped.joints){if(j.kind!=='slider'||j.spring===null)continue;s[ns*3]=j.spring.k;s[ns*3+1]=j.spring.rest;s[ns*3+2]=readJoint(reader,j).position;ns++;}
 if(w.energy(mapped.bodies.length,ns,gravityY)!==1)return computeMechanicalAndSpringEnergy(reader,mapped,gravityY);
 const out=new Float64Array(w.memory.buffer,w.out_ptr(),4);
 return {kineticEnergyJ:out[0]!,potentialEnergyJ:out[1]!,springEnergyJ:out[2]!,totalMechanicalEnergyJ:out[3]!};
}
