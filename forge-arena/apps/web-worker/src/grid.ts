import type {V14CourseRun} from './v14-course-runner';
import type {V14EngineIdentity,V14Result,V14ReplayRecord} from './v14-contract';
import {resolveV14PhysicsProfile} from './v14-physics-profile';

export type GridRequest =
  | {type:'grid';machines:string[];course:string;fast:boolean}
  | {type:'gridPause';paused:boolean}
  | {type:'gridRecycle';buffers:ArrayBuffer[]};
export type GridLane={
  poses:ArrayBuffer;tick:number;progress:number;reason:V14Result['reason']|null;
};
export type GridRecord={result:V14Result;replay:V14ReplayRecord};
export type GridResponse=
  | {type:'field';elapsed:number;lanes:GridLane[];records?:GridRecord[]}
  | {type:'gridError';message:string};

/** A single WASM instance, separate worlds. Each frame covers the whole
 * field. A busy renderer may miss a frame but never a physics tick. */
export function gridHandler(ctx:DedicatedWorkerGlobalScope,engine:V14EngineIdentity){
  const runs:V14CourseRun[]=[];
  let started=false,paused=false;
  let buffers:ArrayBuffer[]|null=null;
  const allocate=()=>runs.map(r=>new ArrayBuffer(r.bodyCount*28));
  const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
  const records:GridRecord[]=[];
  function snapshot(elapsed:number,done:boolean){
    if(!buffers&&!done)return;
    const transfer=buffers??allocate();
    buffers=null;
    const lanes=runs.map((r,i)=>{
      const poses=transfer[i]!;
      r.writePoses(poses);
      if(!new Float32Array(poses).every(Number.isFinite))throw Error('機体姿勢が不正です');
      return {poses,tick:r.competitionTick,progress:r.progress,reason:records[i]?.result.reason??null};
    });
    ctx.postMessage({type:'field',elapsed,lanes,records:done?records:undefined} satisfies GridResponse,transfer);
  }
  return async(msg:GridRequest)=>{
    if(msg.type==='gridPause'){paused=msg.paused;return;}
    if(msg.type==='gridRecycle'){buffers=msg.buffers;return;}
    if(started)return;
    started=true;
    try{
      if(msg.machines.length<2||msg.machines.length>4)throw Error('2〜4 台を選択してください');
      // Import the cup data only with the lazy runner. Static imports here
      // can make the runner import the Worker entry and register twice on WebKit.
      const {V14CourseRun,OPEN_COURSES,OPEN_SEED}=await import('./v14-course-runner');
      const official=OPEN_COURSES.some(c=>c.id===msg.course);
      if(!official&&msg.course!=='practice-01'&&msg.course!=='lab-flat')throw Error('対象外のコース');
      const profile=resolveV14PhysicsProfile('v14-open');
      for(const machine of msg.machines){
        runs.push(new V14CourseRun(machine,msg.course,official?OPEN_SEED:undefined,profile,engine));
      }
      buffers=allocate();snapshot(0,false);
      let deadline=performance.now(),elapsed=0,remaining=runs.length;
      const chunk=msg.fast?16:2;
      while(remaining){
        if(paused){await sleep(16);deadline=performance.now();continue;}
        for(let i=0;i<chunk&&remaining;i++){
          for(const [j,run] of runs.entries()){
            if(run.done)continue;
            run.step();
            if(!run.done)continue;
            const result=run.result(),replay=run.replayRecord();
            if(!replay||!['FINISHED','TIME_LIMIT','OUT_OF_BOUNDS','ENVELOPE_LIMIT'].includes(result.reason)){
              throw Error('レーン '+(j+1)+' で判定保留 · '+result.reason);
            }
            records[j]={result,replay};remaining--;
          }
          elapsed++;
        }
        snapshot(elapsed,!remaining);
        if(!remaining)break;
        deadline+=chunk*1000/120;
        const now=performance.now();
        if(now-deadline>250)deadline=now;
        await sleep(msg.fast?0:Math.max(0,deadline-now));
      }
    }catch(e){
      ctx.postMessage({type:'gridError',message:e instanceof Error?e.message:String(e)} satisfies GridResponse);
    }finally{for(const run of runs)run.dispose();}
  };
}
