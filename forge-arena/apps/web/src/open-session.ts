import type {V14WorkerRequest,V14WorkerResponse,V14ReplayRecord} from '@forge-arena/web-worker/open';
import {OPEN_COURSES,OPEN_SEED,evaluateOpenCup} from '@forge-arena/web-worker/open';
import {createV14RunWorker} from './views/v14-worker-factory';
import {LAB_COURSE_IDS} from '@forge-arena/web-worker/open';
import {serializeJcs} from '@forge-arena/protocol';

export type Finish=Extract<V14WorkerResponse,{type:'result'}>;
export type Update=Exclude<V14WorkerResponse,{type:'error'|'result'}>;
export const cupCourses=OPEN_COURSES.map(c=>c.id);
export const courses=['practice-01',...cupCourses,...LAB_COURSE_IDS];
export interface RaceOptions {
  readonly machine:string;
  readonly course:string;
  readonly realtime:boolean;
  readonly results?:readonly unknown[];
  readonly replay?:readonly V14ReplayRecord[];
  readonly onStart?:(id:string,index:number)=>void;
  readonly onUpdate?:(msg:Update)=>void;
  readonly onFinish?:(finish:Finish)=>void;
}

/** One worker per submission. The VM, physics world and audit restart for every course. */
export class OpenSession {
  private worker:Worker|null=null;
  private id='';
  private stopped=false;
  private paused=false;

  control(type:'pause'|'resume'|'abort'){
    if(type==='abort')this.stopped=true;
    this.paused=type==='pause';
    this.worker?.postMessage({type,runId:this.id} satisfies V14WorkerRequest);
  }

  async race(o:RaceOptions){
    const ids=o.course==='cup'?cupCourses:[o.course];
    if(!ids.every(id=>courses.includes(id)))throw Error('不明なコース');
    if(o.replay&&(o.replay.length!==ids.length||!Array.isArray(o.results)||o.results.length!==ids.length))throw Error('記録のコース数が一致しません');
    const worker=createV14RunWorker(o.replay?.[0]?.engineVariant==='scalar'?'scalar':'auto');
    this.worker=worker;
    const runs:Finish[]=[];
    try{
      for(const [i,id] of ids.entries()){
        const seed=cupCourses.some(c=>c===id)?OPEN_SEED:undefined;
        const runId=this.id='open-'+i;
        o.onStart?.(id,i);
        const finish=await new Promise<Finish>((resolve,reject)=>{
          worker.onerror=e=>reject(Error(e.message||'物理 Worker を起動できません'));
          worker.onmessageerror=()=>reject(Error('受信エラー'));
          worker.onmessage=(e:MessageEvent<V14WorkerResponse>)=>{
            const m=e.data;
            if(m.runId!==runId)return;
            try{
              if(m.type==='error')reject(Error(m.message));
              else if(m.type==='result')resolve(m);
              else o.onUpdate?.(m);
            }catch(error){reject(error);}
            finally{
              if(m.type==='snapshot')worker.postMessage({type:'recycle',runId,buffer:m.buffer} satisfies V14WorkerRequest,[m.buffer]);
            }
          };
          worker.postMessage({type:'start',runId,machineJson:o.machine,courseId:id,seed,
            physicsProfile:'v14-open',realtime:o.realtime} satisfies V14WorkerRequest);
          if(this.paused)this.control('pause');
        });
        if(this.stopped||finish.result.reason==='HOST_ABORT')throw Error('中断しました。順位には反映されません。');
        // Compare the complete recorded input and expected outcome, including
        // engine, physics, course hash and exact tick counts. Ignore object key order.
        if(!finish.replay||o.replay&&(serializeJcs(finish.replay)!==serializeJcs(o.replay[i])||
          serializeJcs(finish.result)!==serializeJcs(o.results![i])))
          throw Error(id+' の再走結果が一致しません。機体・物理・エンジン・得点を確認してください。');
        runs.push(finish);
        o.onFinish?.(finish);
        if(o.course==='cup'&&finish.result.score===null)throw Error('順位保留 · '+finish.result.reason);
      }
      const entry=o.course==='cup'?evaluateOpenCup(runs.map(f=>f.result)):null;
      return {runs,entry};
    }finally{
      worker.terminate();
      this.worker=null;
    }
  }
}
