// Run directly against the generated, real WASM package. Node needs the
// experimental wasm module loader and extensionless-import resolution supplied by Vite.
import { it, expect } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import {forgeEngineWasmSha256} from '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js';
import {V14_SCALAR_ENGINE,V14_SIMD_ENGINE} from '../../apps/web-worker/src/v14-contract';

// Signed zero on disabled axes has no physical meaning. Compare every finite
// component exactly, including the enabled axis, without numeric tolerance.
function components(v:{x:number;y:number;z:number}){
  const a=[v.x,v.y,v.z];
  expect(a.every(Number.isFinite)).toBe(true);
  return a.map(x=>x===0?0:x);
}
it.skipIf(process.env.FORGE_NATIVE_PID_TEST!=='1')('sets every PID gain independently on each native axis',()=>{
  expect(forgeEngineWasmSha256).toBe((process.env.FORGE_V14_ENGINE_TEST==='simd'?V14_SIMD_ENGINE:V14_SCALAR_ENGINE).engineWasmSha256);
  const world=new RAPIER.World({x:0,y:0,z:0});
  const body=world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setLinvel(1,2,3).setAngvel({x:1,y:2,z:3}));
  const masks=[RAPIER.PidAxesMask.LinX,RAPIER.PidAxesMask.LinY,RAPIER.PidAxesMask.LinZ,RAPIER.PidAxesMask.AngX,RAPIER.PidAxesMask.AngY,RAPIER.PidAxesMask.AngZ];
  const target={x:0.4,y:-0.7,z:1.2},vel={x:-2,y:4,z:-6};
  const q={x:0.1,y:0.2,z:0.3,w:Math.sqrt(0.86)};
  try{
    for(const mask of masks)for(const gain of ['Kp','Ki','Kd'] as const){
      const expected=[0.7,0.9,1.1],original=[...expected];
      const k=['Kp','Ki','Kd'].indexOf(gain);
      original[k]=0.2;
      const a=world.createPidController(...original as [number,number,number],mask);
      const b=world.createPidController(...expected as [number,number,number],mask);
      try{
        a[`set${gain}`](expected[k]!,mask);
        for(let i=0;i<3;i++){
          expect(components(a.linearCorrection(body,target,vel)),String(mask)+' '+gain+' linear').toEqual(components(b.linearCorrection(body,target,vel)));
          expect(components(a.angularCorrection(body,q,vel)),String(mask)+' '+gain+' angular').toEqual(components(b.angularCorrection(body,q,vel)));
        }
      }finally{world.removePidController(a);world.removePidController(b);}
    }
  }finally{world.free();}
});
