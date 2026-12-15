import * as rapierExports from '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm';
import * as rapierGlue from '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js';
const forgeWithScratch=rapierGlue.forgeWithScratch;
import RAPIER, { type RigidBodySet } from '@dimforge/rapier3d-deterministic';
import type {BodyState} from './types';
import {BODY_BATCH_BASE64} from './body-batch-bytes';
import {BODY_EXTERNREF_BATCH_BASE64} from './body-batch-externref-bytes';
interface Kernel extends WebAssembly.Exports {memory:WebAssembly.Memory;input_ptr():number;output_ptr():number;scratch_ptr():number;capacity():number;read_bodies(set:number,count:number,slot:number|Float32Array,readStatic:number):number;}
let instance:Kernel|null|undefined;
function kernel():Kernel|null{
 if(instance!==undefined)return instance;
 try{
   if(RAPIER.version()!=='0.21.0'||typeof forgeWithScratch!=='function')return instance=null;
   instance=new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(atob(rapierGlue.forgeScratchAbi==='externref'?BODY_EXTERNREF_BATCH_BASE64:BODY_BATCH_BASE64),c=>c.charCodeAt(0))),{rapier:rapierExports}).exports as Kernel;
 }catch{instance=null;}return instance;
}
export function isBodyBatchAvailable():boolean{return kernel()!==null;}
export interface StaticBodyFields {localCom:BodyState['localCom'];mass:number;principalInertia:BodyState['principalInertia'];inertiaFrame:BodyState['inertiaFrame'];}
export interface BodyBatchRead {raw:BodyState[];normalized:BodyState[];staticFields:StaticBodyFields[];}
/** No returned record aliases the WASM scratch buffer. Static arrays are shared
 * only within the internal immutable-topology readback, never via public getBodyState. */
export function batchBodyStates(set:RigidBodySet,handles:readonly number[],cachedStatic?:readonly StaticBodyFields[]):BodyBatchRead|null{
 const k=kernel(),ptr=(set.raw as unknown as {__wbg_ptr?:number}).__wbg_ptr;
 if(!k||!Number.isSafeInteger(ptr)||ptr!<=0||handles.length>k.capacity()||cachedStatic&&cachedStatic.length!==handles.length)return null;
 const input=new Float64Array(k.memory.buffer,k.input_ptr(),k.capacity());input.set(handles);
 const scratch=new Float32Array(k.memory.buffer,k.scratch_ptr(),16);
 if(forgeWithScratch(scratch,slot=>k.read_bodies(ptr!,handles.length,slot,cachedStatic?0:1))!==1)throw Error('Invalid body batch');
 const out=new Float64Array(k.memory.buffer,k.output_ptr(),handles.length*28);
 const raw:BodyState[]=[],normalized:BodyState[]=[],staticFields:StaticBodyFields[]=[];
 const nz=(x:number)=>x===0?0:x;
 // For raw joint math preserve the sign of zero. Most arrays require no copy.
 const clean3=(a:BodyState['translation']):BodyState['translation']=>a.some(v=>Object.is(v,-0))?[nz(a[0]),nz(a[1]),nz(a[2])]:a;
 const clean4=(a:BodyState['rotation']):BodyState['rotation']=>a.some(v=>Object.is(v,-0))?[nz(a[0]),nz(a[1]),nz(a[2]),nz(a[3])]:a;
 for(let i=0;i<handles.length;i++){
   const at=i*28;
   const v=(j:number):BodyState['translation']=>[out[at+j]!,out[at+j+1]!,out[at+j+2]!];
   const q=(j:number):BodyState['rotation']=>[out[at+j]!,out[at+j+1]!,out[at+j+2]!,out[at+j+3]!];
   const f=cachedStatic?.[i]??{localCom:clean3(v(17)),mass:nz(out[at+20]!),principalInertia:clean3(v(21)),inertiaFrame:clean4(q(24))};
   staticFields.push(f);
   const a:BodyState={translation:v(0),rotation:q(3),linvel:v(7),angvel:v(10),worldCom:v(13),isSleeping:out[at+16]!==0,...f};
   raw.push(a);normalized.push({...a,translation:clean3(a.translation),rotation:clean4(a.rotation),linvel:clean3(a.linvel),angvel:clean3(a.angvel),worldCom:clean3(a.worldCom)});
 }
 return {raw,normalized,staticFields};
}
