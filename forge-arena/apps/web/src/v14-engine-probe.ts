import type {V14WorkerRequest,V14WorkerResponse,V14PhysicsProfileId} from '@forge-arena/web-worker';
import {createV14RunWorker,supportsV14Simd} from './views/v14-worker-factory';
export interface ProbeResult{result:unknown;poseTick:number;poses:number[];telemetry:unknown[];timing:unknown;replay:unknown}
function run(preference:'auto'|'scalar',machineJson:string,physicsProfile?:V14PhysicsProfileId):Promise<ProbeResult>{
  return new Promise((resolve,reject)=>{
    const worker=createV14RunWorker(preference),runId='engine-probe',telemetry:unknown[]=[];
    let poses:number[]=[],poseTick=-1;
    const close=()=>{clearTimeout(timeout);worker.terminate();};
    const timeout=setTimeout(()=>{close();reject(Error('v1.4 worker probe timed out'));},120000);
    worker.addEventListener('error',e=>{close();reject(Error(e.message||'worker error'));});
    worker.addEventListener('messageerror',()=>{close();reject(Error('worker message decode error'));});
    worker.addEventListener('message',(e:MessageEvent<V14WorkerResponse>)=>{
      const m=e.data;if(m.runId!==runId)return;
      if(m.type==='snapshot'){poseTick=m.tick;poses=Array.from(new Float32Array(m.buffer));// Withhold the first transfer on SIMD to exercise the slow consumer path.
        if(preference==='scalar')worker.postMessage({type:'recycle',runId,buffer:m.buffer} satisfies V14WorkerRequest,[m.buffer]);}
      else if(m.type==='telemetry')telemetry.push(m.telemetry);
      else if(m.type==='error'){close();reject(Error(m.message));}
      else if(m.type==='result'){close();resolve({result:m.result,poseTick,poses,telemetry,timing:m.timing,replay:m.replay});}
    });
    // physicsProfile omitted → the worker's build default, i.e. the real default path.
    worker.postMessage({type:'start',runId,machineJson,courseId:'practice-01',realtime:false,...(physicsProfile?{physicsProfile}:{})} satisfies V14WorkerRequest);
  });
}
Object.assign(globalThis,{forgeV14EngineProbe:{run,supportsV14Simd}});
