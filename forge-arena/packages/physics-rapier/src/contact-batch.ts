import * as rapierExports from '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm';
import * as rapierGlue from '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js';
const forgeWithScratch=rapierGlue.forgeWithScratch;
import RAPIER, { type NarrowPhase } from '@dimforge/rapier3d-deterministic';
import { CONTACT_BATCH_BASE64 } from './contact-batch-bytes';
import { CONTACT_EXTERNREF_BATCH_BASE64 } from './contact-batch-externref-bytes';
interface Kernel extends WebAssembly.Exports {
  memory:WebAssembly.Memory;input_ptr():number;output_ptr():number;scratch_ptr():number;capacity():number;
  prepare(n:number,external:number):number;begin(i:number):void;collect(handle:number):void;candidate_count():number;
  summarize(narrow:number,offset:number,count:number,scratch:number|Float32Array,tolerance:number):number;
}
export interface ContactBatchCollider {readonly handle:number;readonly isTriMesh:boolean;}
export interface ContactBatchResult {readonly a:number;readonly b:number;readonly count:number;readonly friction:number;readonly restitution:number;readonly penetration:number;readonly impulse:number;readonly normal:readonly [number,number,number];}
let instance:Kernel|null|undefined;
function kernel():Kernel|null {
  if(instance!==undefined)return instance;
  try{
    if(RAPIER.version()!=='0.21.0'||typeof forgeWithScratch!=='function')return instance=null;
    instance=new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(atob(rapierGlue.forgeScratchAbi==='externref'?CONTACT_EXTERNREF_BATCH_BASE64:CONTACT_BATCH_BASE64),c=>c.charCodeAt(0))),{rapier:rapierExports}).exports as Kernel;
  }catch{instance=null;}return instance;
}
export function isContactBatchAvailable():boolean{return kernel()!==null;}
/** WASM performs candidate dedup and manifold readback, including the normal.
 * The existing wasm-bindgen callback and typed-array copy imports still bridge
 * through JS. No new Rapier ownership or memory layout assumptions are made. */
export function batchContacts(phase:NarrowPhase,colliders:readonly ContactBatchCollider[],tolerance:number,roles?:readonly number[],environmentFirst=false):ContactBatchResult[]|null {
  const k=kernel(),ptr=(phase.raw as unknown as {__wbg_ptr?:number}).__wbg_ptr;
  if(!k||!Number.isSafeInteger(ptr)||ptr!<=0||colliders.length>k.capacity())return null;
  const input=new Float64Array(k.memory.buffer,k.input_ptr(),k.capacity()*2);
  const out=new Float64Array(k.memory.buffer,k.output_ptr(),512*10);
  const scratch=new Float32Array(k.memory.buffer,k.scratch_ptr(),16);
  for(let i=0;i<colliders.length;i++){const c=colliders[i]!;input[i*2]=c.handle;input[i*2+1]=(c.isTriMesh?1:0)|(roles?.[i]??0);}
  if(k.prepare(colliders.length,roles?1:0)!==1)return null;
  for(let i=0;i<colliders.length;i++){
    const c=colliders[i]!;
    if(roles&&(environmentFirst?roles[i]!==4:!roles[i]))continue;
    k.begin(i);phase.raw.contact_pairs_with(c.handle,k.collect);
  }
  const results:ContactBatchResult[]=[];
  const count=k.candidate_count();
  forgeWithScratch(scratch,index=>{
    for(let off=0;off<count;off+=512){
      const n=k.summarize(ptr!,off,Math.min(512,count-off),index,tolerance);
      if(n<0||n>512)throw new Error('Invalid contact batch');
      for(let i=0;i<n;i++){const at=i*10;results.push({a:out[at]!,b:out[at+1]!,count:out[at+2]!,friction:out[at+3]!,restitution:out[at+4]!,penetration:out[at+5]!,impulse:out[at+6]!,normal:[out[at+7]!,out[at+8]!,out[at+9]!]});}
    }
  });return results;
}
