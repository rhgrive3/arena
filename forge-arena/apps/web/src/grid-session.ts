import type {GridRequest,GridLane,GridRecord,GridResponse} from '@forge-arena/web-worker/open';
import {createV14RunWorker} from './views/v14-worker-factory';

export type Standing=Pick<GridLane,'tick'|'progress'|'reason'>;
export function gridOrder(lanes:Standing[]){
  function compare(a:Standing,b:Standing){
    if(a.reason==='FINISHED')return b.reason==='FINISHED'?a.tick-b.tick:-1;
    if(b.reason==='FINISHED')return 1;
    return b.progress-a.progress;
  }
  const order=lanes.map((_,i)=>i).sort((a,b)=>compare(lanes[a]!,lanes[b]!));
  let rank=1;
  return order.map((lane,i)=>{
    if(i&&compare(lanes[lane]!,lanes[order[i-1]!]!))rank=i+1;
    return {lane,rank};
  });
}

export class GridSession {
  private stop?:()=>void;
  private worker?:Worker;
  private held?:()=>void;
  private paused=false;
  control(action:'pause'|'resume'|'abort'){
    if(action==='abort'){this.stop?.();return;}
    this.paused=action==='pause';
    this.worker?.postMessage({type:'gridPause',paused:this.paused} satisfies GridRequest);
    if(!this.paused){this.held?.();this.held=undefined;}
  }
  async race(machines:string[],course:string,fast:boolean,frame:(lanes:GridLane[],elapsed:number)=>void){
    const worker=this.worker=createV14RunWorker();
    try{
      return await new Promise<GridRecord[]>((resolve,reject)=>{
        this.stop=()=>reject(Error('対戦を中断しました'));
        worker.onerror=e=>reject(Error(e.message||'物理 Worker を起動できません'));
        worker.onmessageerror=()=>reject(Error('受信エラー'));
        worker.onmessage=(e:MessageEvent<GridResponse>)=>{
          if(e.data.type==='gridError'){reject(Error(e.data.message));return;}
          const {lanes,elapsed,records}=e.data;
          const display=()=>{
            try{
              frame(lanes,elapsed);
              if(records){resolve(records);return;}
              const buffers=lanes.map(l=>l.poses);
              worker.postMessage({type:'gridRecycle',buffers} satisfies GridRequest,buffers);
            }catch(error){reject(error);}
          };
          // The only additional message allowed while a pose is held is the terminal frame.
          if(this.paused)this.held=display;
          else display();
        };
        worker.postMessage({type:'grid',course,machines,fast} satisfies GridRequest);
      });
    }finally{
      worker.terminate();this.worker=this.held=this.stop=undefined;
    }
  }
}
