import {validateAndAssembleMachineV14,type MachineIR} from '@forge-arena/assembly';
import {V14_PHYSICS_QUERY_FLAG,resolveV14PhysicsProfile,type V14PhysicsProfileId,
  type V14WorkerRequest,type V14WorkerResponse,type V14Result,type V14Timing,type V14ReplayRecord} from '@forge-arena/web-worker';
import { REFERENCE_ROVER_V14_UTF8 as reference } from './reference-assets.generated';
import type {ArenaBodyPose} from './arena-view';
import {createV14RunWorker} from './v14-worker-factory';

interface Context {
  readonly canStart:()=>boolean;
  readonly initialMachineJson?:string;
  readonly course:()=>{id:string;seed?:number};
  readonly onStart:(id:string,seed?:number)=>void;
  readonly onPose:(runId:string,tick:number,progress:number,poses:readonly ArenaBodyPose[],ir:MachineIR,courseId:string,seed?:number)=>void;
}
function node<K extends keyof HTMLElementTagNameMap>(tag:K,text?:string):HTMLElementTagNameMap[K]{
  const el=document.createElement(tag);if(text!==undefined)el.textContent=text;return el;
}
declare const __FORGE_V14_PHYSICS_DEFAULT__:string|undefined;
/**
 * Rollback flag: ?forgeV14Physics=v14-single-step selects the previous physics for this page
 * load; otherwise the build default (FORGE_V14_PHYSICS_PROFILE, else v14-refined).
 * Unknown values are rejected rather than silently using another profile.
 */
export function selectV14PhysicsProfile(search:string):V14PhysicsProfileId {
  const requested=new URLSearchParams(search).get(V14_PHYSICS_QUERY_FLAG);
  // An empty value (?forgeV14Physics=) is treated as absent, so it can never override a build-wide rollback.
  if(requested!==null&&requested!=='')return resolveV14PhysicsProfile(requested).id;
  return resolveV14PhysicsProfile(typeof __FORGE_V14_PHYSICS_DEFAULT__==='string'?__FORGE_V14_PHYSICS_DEFAULT__:undefined).id;
}
function button(label:string):HTMLButtonElement{
  const el=node('button',label);el.type='button';el.className='btn btn-secondary';el.style.minHeight='44px';return el;
}
export function mountV14RunPanel(container:HTMLElement,ctx:Context){
  let worker:Worker|null=null,sequence=0,disposed=false,userPaused=false;
  let raw=ctx.initialMachineJson??reference,loadedName=ctx.initialMachineJson?'GARAGEのv1.4機体':'reference-rover-v14.json';
  let lastResult:{result:V14Result;timing:V14Timing;replay:V14ReplayRecord|null}|null=null;
  let physicsId:V14PhysicsProfileId|null=null,physicsError:string|null=null;
  try{physicsId=selectV14PhysicsProfile(globalThis.location?.search??'');}catch(err){physicsError=err instanceof Error?err.message:String(err);}
  let activeId='';
  const samples:number[]=[];
  const card=node('section');card.className='card';card.id='forge-v14-run-panel';
  const title=node('h2','v1.4 リアルタイム試走（校正候補）');title.className='section-title';
  const physics=physicsId?resolveV14PhysicsProfile(physicsId):null;
  const physicsText=physics===null?'物理プロファイル未確定（指定エラーのため走行不可）':
    physics.id==='v14-refined'?'v1.4 エネルギー保存サブステップ細分化（240Hz基準・最大1920Hz）':'120Hz単一ステップ（ロールバック経路）';
  const note=node('p',physicsText+'・Float64制御。正式ランキングには登録せず、実測による校正が終わるまで試走として扱います。');
  const physicsLabel=node('p',physics?'物理: '+physics.id+' / '+physics.physicsVersion:'物理プロファイル指定エラー: '+physicsError);
  physicsLabel.id='forge-v14-physics';
  const row=node('div');row.style.display='flex';row.style.gap='8px';row.style.flexWrap='wrap';
  const file=node('input');file.type='file';file.accept='.json,application/json';file.setAttribute('aria-label','v1.4 機体JSON');file.style.maxWidth='100%';
  const name=node('span',loadedName);
  const sample=button('v1.4 サンプルに戻す'),start=button('v1.4 リアルタイム走行'),pause=button('v1.4 一時停止'),abort=button('v1.4 走行中断'),download=button('v1.4 結果JSONを保存');
  start.className='btn btn-primary';pause.disabled=true;abort.disabled=true;download.disabled=true;
  const status=node('p','サンプル機体を読み込みました。');status.id='forge-v14-status';status.setAttribute('role','status');status.style.overflowWrap='anywhere';
  const progress=node('progress');progress.max=1;progress.value=0;progress.setAttribute('aria-label','v1.4 合法進捗');progress.style.width='100%';
  const graph=document.createElementNS('http://www.w3.org/2000/svg','svg');
  graph.setAttribute('viewBox','0 0 320 64');graph.setAttribute('role','img');graph.setAttribute('aria-label','v1.4 速度推移');graph.style.width='100%';graph.style.maxWidth='480px';
  const trace=document.createElementNS('http://www.w3.org/2000/svg','polyline');trace.setAttribute('fill','none');trace.setAttribute('stroke','#22c55e');trace.setAttribute('stroke-width','2');graph.appendChild(trace);
  row.append(file,sample,start,pause,abort,download);
  card.append(title,note,physicsLabel,name,row,status,progress,graph);container.appendChild(card);
  function resetGraph(){samples.length=0;trace.setAttribute('points','');progress.value=0;}
  function graphSample(speed:number){
    if(!Number.isFinite(speed))return;
    samples.push(speed);if(samples.length>600)samples.shift();
    const max=Math.max(1,...samples);
    trace.setAttribute('points',samples.map((v,i)=>String(i*320/Math.max(1,samples.length-1))+','+String(62-60*Math.max(0,v)/max)).join(' '));
  }
  function setBusy(busy:boolean){start.disabled=busy;file.disabled=busy;sample.disabled=busy;pause.disabled=!busy;abort.disabled=!busy;}
  function send(msg:V14WorkerRequest,transfer:Transferable[]=[]){worker?.postMessage(msg,transfer);}
  function finish(){
    worker?.terminate();worker=null;setBusy(false);userPaused=false;pause.textContent='v1.4 一時停止';
  }
  function fail(message:string){status.textContent='v1.4 エラー: '+message;finish();}
  file.addEventListener('change',async()=>{
    const selected=file.files?.[0];if(!selected||worker)return;
    if(selected.size>512*1024){status.textContent='v1.4 エラー: 512KiBを超えています。';return;}
    try{
      const content=new TextDecoder('utf-8',{fatal:true}).decode(await selected.arrayBuffer());
      if(disposed||worker)return;
      raw=content;loadedName=selected.name;name.textContent=loadedName;status.textContent='機体JSONを読み込みました。';
      lastResult=null;download.disabled=true;resetGraph();
    }catch{if(!disposed)status.textContent='v1.4 エラー: UTF-8のJSONを指定してください。';}
  });
  sample.addEventListener('click',()=>{
    raw=reference;loadedName='reference-rover-v14.json';name.textContent=loadedName;file.value='';
    lastResult=null;download.disabled=true;resetGraph();status.textContent='サンプル機体を読み込みました。';
  });
  start.addEventListener('click',()=>{
    if(worker||!ctx.canStart()||disposed){status.textContent='別の走行が実行中です。';return;}
    if(physicsId===null){status.textContent='v1.4 エラー: '+physicsError;return;}
    const validated=validateAndAssembleMachineV14(raw);
    if(!validated.ok){status.textContent='v1.4 検証エラー: '+validated.errors.slice(0,3).map(e=>e.code+' '+e.message).join(' / ');return;}
    const ir=validated.ir,root=ir.bodies.findIndex(b=>b.bodyId===ir.rootBodyId);
    if(root<0){status.textContent='v1.4 検証エラー: root不明';return;}
    const course=ctx.course();activeId='v14-'+(++sequence);
    lastResult=null;download.disabled=true;resetGraph();status.textContent='v1.4 整定中（3秒、電源OFF）';
    try{
      worker=createV14RunWorker();
      const current=worker,runId=activeId;
      setBusy(true);ctx.onStart(course.id,course.seed);
      current.addEventListener('error',e=>{if(worker===current)fail(e.message||'Worker error');});
      current.addEventListener('messageerror',()=>{if(worker===current)fail('Worker message decode error');});
      current.addEventListener('message',(ev:MessageEvent<V14WorkerResponse>)=>{
        const msg=ev.data;if(disposed||worker!==current||msg.runId!==runId)return;
        if(msg.type==='snapshot'){
          try{
            if(msg.bodyCount!==ir.bodies.length||msg.buffer.byteLength!==msg.bodyCount*28)return;
            const values=new Float32Array(msg.buffer),poses:ArenaBodyPose[]=[];
            for(let i=0;i<msg.bodyCount;i++){
              const at=i*7;
              const position=[values[at]!,values[at+1]!,values[at+2]!] as const;
              const quaternion=[values[at+3]!,values[at+4]!,values[at+5]!,values[at+6]!] as const;
              if(![...position,...quaternion].every(Number.isFinite))return;
              poses.push({position,quaternion});
            }
            ctx.onPose(runId,msg.tick,msg.progress,poses,ir,course.id,course.seed);
          }finally{current.postMessage({type:'recycle',runId,buffer:msg.buffer} satisfies V14WorkerRequest,[msg.buffer]);}
        }else if(msg.type==='telemetry'){
          const t=msg.telemetry;
          status.textContent=t.phase==='SETTLING'?'v1.4 整定中 '+(t.tick/120).toFixed(2)+' s':
            'v1.4 走行中 '+(t.tick/120).toFixed(2)+' s / '+(t.progress*100).toFixed(1)+'% / '+t.speedMps.toFixed(2)+' m/s / '+t.energyJ.toFixed(2)+' J';
          progress.value=t.progress;if(t.phase==='COMPETITION')graphSample(t.speedMps);
        }else if(msg.type==='result'){
          lastResult={result:msg.result,timing:msg.timing,replay:msg.replay};download.disabled=false;progress.value=msg.result.progress;
          status.textContent='v1.4 終了: '+msg.result.reason+' / score='+(msg.result.score?.toFixed(2)??'N/A')+
            ' / '+msg.result.ticks+' ticks / 平均 '+(msg.timing.meanTickMs?.toFixed(2)??'N/A')+' ms / P95 '+(msg.timing.p95TickMs?.toFixed(2)??'N/A')+
            ' ms / 物理 '+msg.result.physicsVersion+' / 実時間倍率 '+(msg.timing.realTimeFactor?.toFixed(2)??'N/A')+'x（暫定） / 制御診断 MATH_DOMAIN='+msg.result.controllerDiagnostics.counts.MATH_DOMAIN+' NON_FINITE='+msg.result.controllerDiagnostics.counts.NON_FINITE+(msg.result.detail?' / '+msg.result.detail:'');
          finish();
        }else if(msg.type==='error')fail(msg.message);
      });
      send({type:'start',runId,machineJson:raw,courseId:course.id,seed:course.seed,realtime:true,physicsProfile:physicsId});
      if(document.hidden)send({type:'pause',runId});
    }catch(err){fail(err instanceof Error?err.message:String(err));}
  });
  pause.addEventListener('click',()=>{
    if(!worker)return;
    userPaused=!userPaused;pause.textContent=userPaused?'v1.4 再開':'v1.4 一時停止';
    send({type:userPaused||document.hidden?'pause':'resume',runId:activeId});
  });
  abort.addEventListener('click',()=>{if(worker){send({type:'abort',runId:activeId});status.textContent='v1.4 中断処理中';}});
  download.addEventListener('click',()=>{
    if(!lastResult)return;
    const url=URL.createObjectURL(new Blob([JSON.stringify(lastResult,null,2)],{type:'application/json'}));
    const a=node('a');a.href=url;a.download='forge-arena-v14-result.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  });
  const visibility=()=>{if(worker)send({type:document.hidden||userPaused?'pause':'resume',runId:activeId});};
  document.addEventListener('visibilitychange',visibility);
  return {get busy(){return worker!==null;},dispose(){disposed=true;document.removeEventListener('visibilitychange',visibility);finish();card.remove();}};
}
