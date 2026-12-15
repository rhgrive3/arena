import {gridHandler,type GridRequest} from './grid';
/** Dedicated candidate worker: wall-clock pacing and transferable poses only; physics dt is immutable. */
import type {V14WorkerRequest,V14WorkerResponse,V14Timing,V14EngineIdentity} from './v14-contract';
import type {V14CourseRun} from './v14-course-runner';
import {resolveV14PhysicsProfile,type V14PhysicsProfile} from './v14-physics-profile';
/** Build-wide default from FORGE_V14_PHYSICS_PROFILE (vite define); absent → registry default. */
declare const __FORGE_V14_PHYSICS_DEFAULT__:string|undefined;
export function buildDefaultV14PhysicsProfile():V14PhysicsProfile {
  return resolveV14PhysicsProfile(typeof __FORGE_V14_PHYSICS_DEFAULT__==='string'?__FORGE_V14_PHYSICS_DEFAULT__:undefined);
}
/** Profile for a worker start request: undefined or null (absent) → build default; anything else must be registered. */
export function selectWorkerV14PhysicsProfile(requested:unknown):V14PhysicsProfile {
  if(requested===undefined||requested===null)return buildDefaultV14PhysicsProfile();
  if(typeof requested!=='string')throw new RangeError('Invalid v1.4 physics profile in start request');
  return resolveV14PhysicsProfile(requested);
}
export function startV14Worker(engine:V14EngineIdentity):void {
const ctx=self as unknown as DedicatedWorkerGlobalScope;
type Active={id:string;paused:boolean;aborted:boolean;buffer:ArrayBuffer|null;inFlight:boolean;bodyCount:number};
let active:Active|null=null;
const send=(msg:V14WorkerResponse,transfer:Transferable[]=[])=>ctx.postMessage(msg,transfer);
const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
async function run(msg:Extract<V14WorkerRequest,{type:'start'}>):Promise<void>{
  if(active){send({type:'error',runId:msg.runId,message:'Run already active'});return;}
  const a:Active={id:msg.runId,paused:false,aborted:false,buffer:null,inFlight:false,bodyCount:0};
  active=a;
  let runner:V14CourseRun|null=null;
  const times:number[]=[];
  let activeWallMs=0,competitionSteps=0,totalSteps=0;
  try{
    // Register message listeners before asynchronous WASM/module evaluation.
    const {V14CourseRun}=await import('./v14-course-runner');
    // Explicit per-run selection (rollback flag) wins; unknown ids are rejected, never defaulted.
    // undefined or null (absent) → build default, so a malformed null can never bypass a build-wide rollback.
    const physics=selectWorkerV14PhysicsProfile(msg.physicsProfile);
    runner=new V14CourseRun(msg.machineJson,msg.courseId,msg.seed,physics,engine);
    a.bodyCount=runner.bodyCount;a.buffer=new ArrayBuffer(a.bodyCount*28);
    let deadline=performance.now();
    const snapshot=()=>{
      if(!runner)return;
      // Intermediate frames may be dropped. The terminal pose must precede result
      // even if the main thread is still holding the previous transfer.
      if(a.inFlight||a.buffer===null){
        if(!runner.done)return;
        a.buffer=new ArrayBuffer(a.bodyCount*28);
      }
      runner.writePoses(a.buffer);
      if (!new Float32Array(a.buffer).every(Number.isFinite)) return;
      const buffer=a.buffer;a.buffer=null;a.inFlight=true;
      send({type:'snapshot',runId:a.id,tick:runner.competitionTick,progress:runner.progress,bodyCount:a.bodyCount,buffer},[buffer]);
    };
    snapshot();
    while(!runner.done){
      if(a.aborted){runner.abort();snapshot();break;}
      if(a.paused){await sleep(16);deadline=performance.now();continue;}
      const chunk=msg.realtime?2:16;
      const start=performance.now();
      let executed=0;
      for(let i=0;i<chunk&&!runner.done;i++){
        const competing=runner.phase==='COMPETITION';
        const t=performance.now();
        runner.step();executed++;totalSteps++;
        if(competing){
          competitionSteps++;
          if(competitionSteps%12===0&&!runner.done)send({type:'telemetry',runId:a.id,telemetry:runner.telemetry()});
          times.push(performance.now()-t);
        }else if(totalSteps%12===0&&!runner.done){
          send({type:'telemetry',runId:a.id,telemetry:runner.telemetry()});
        }
      }
      if(msg.realtime||runner.done||physics.id==='v14-open')snapshot();
      const now=performance.now();
      let delay=0;
      if(msg.realtime){
        deadline+=executed*1000/120;
        if(now-deadline>250)deadline=now; // Discard only wall-clock backlog, never physics ticks.
        delay=Math.max(0,deadline-now);
      }
      await sleep(delay);
      activeWallMs+=performance.now()-start;
    }
    const result=runner.result();
    const ordered=[...times].sort((x,y)=>x-y);
    const timing:V14Timing={ticksMeasured:times.length,
      meanTickMs:times.length?times.reduce((sum,x)=>sum+x,0)/times.length:null,
      p95TickMs:times.length?ordered[Math.max(0,Math.ceil(0.95*times.length)-1)]!:null,
      // Wall time includes the fixed settling period; compare against all executed phase ticks.
      realTimeFactor:activeWallMs>0?totalSteps*1000/120/activeWallMs:null};
    send({type:'result',runId:a.id,result,timing,replay:runner.replayRecord()});
  }catch(err){send({type:'error',runId:a.id,message:err instanceof Error?err.message:String(err)});}
  finally{runner?.dispose();if(active===a)active=null;}
}
const grid=gridHandler(ctx,engine);
ctx.addEventListener('message',(event:MessageEvent<V14WorkerRequest|GridRequest>)=>{
  const msg=event.data;
  if(msg?.type==='grid'||msg?.type==='gridRecycle'||msg?.type==='gridPause'){void grid(msg);return;}
  if(!msg||typeof msg.runId!=='string')return;
  if(msg.type==='start'){void run(msg);return;}
  const a=active;
  if(!a||a.id!==msg.runId)return;
  if(msg.type==='pause')a.paused=true;
  else if(msg.type==='resume')a.paused=false;
  else if(msg.type==='abort')a.aborted=true;
  else if(msg.type==='recycle'&&a.inFlight&&msg.buffer instanceof ArrayBuffer&&msg.buffer.byteLength===a.bodyCount*28){
    a.buffer=msg.buffer;a.inFlight=false;
  }
});
}
