import {validateAndAssembleMachineV14,type MachineIR} from '@forge-arena/assembly';
import {rankTournamentEntries,type EvaluatedRankedEntry} from '@forge-arena/web-worker/open';
import type {V14ReplayRecord} from '@forge-arena/web-worker/open';
import {mountArenaViewport,getViewportLeakStats,type ArenaViewportController} from './viewport-loader';
import type {ArenaCameraMode,ArenaBodyPose} from './views/arena-view';
import {design,type Frame} from './open-design';
import {GridSession,gridOrder} from './grid-session';
import {setupGrid,type Entrant} from './grid-entry';
import {OpenSession,courses,type Finish,type Update} from './open-session';

const el=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
const btn=(id:string)=>el<HTMLButtonElement>(id);
const input=(id:string)=>el<HTMLInputElement>(id);
const select=(id:string)=>el<HTMLSelectElement>(id);
const course=select('course'),feedback=el('feedback'),source=el<HTMLTextAreaElement>('source');
const editor=el<HTMLDialogElement>('editor'),progress=el<HTMLProgressElement>('progress');
const drawer=el<HTMLDialogElement>('drawer');
function panel(id:string){
  for(const name of ['garage','records','analysis','grid'])el(name).hidden=id!==name;
  el('panelName').textContent=id==='grid'?'GRID RACE':id==='garage'?'GARAGE':id==='records'?'RANKING':'RACE LOG';
  if(id==='grid')grid.open();
  if(!drawer.open)drawer.showModal();
  drawer.scrollTop=0;
}
document.querySelectorAll<HTMLButtonElement>('[data-panel]').forEach(b=>b.onclick=()=>panel(b.dataset.panel!));
btn('back').onclick=()=>drawer.close();
drawer.onclick=e=>{
  const r=drawer.getBoundingClientRect();
  if(e.target===drawer&&(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom))drawer.close();
};
let wantsPaint=true;
input('skin').onchange=()=>{wantsPaint=input('skin').checked;view?.setLivery?.(wantsPaint&&!!tuning);};
const names:Record<string,string>={'practice-01':'練習区間',hill:'急坂',grip:'低摩擦',step:'段差',offset:'千鳥岩',mixed:'複合',
  'lab-flat':'平地','lab-hill':'坂道','lab-contact-step':'段差接触','lab-endurance':'600 秒耐久'};
for(const id of courses)course.add(new Option((id.startsWith('lab-')?'LAB · ':'')+names[id],id));
const hints={Atlas:'大径タイヤとアルミの車体。まずは直進性を確かめよう。',Kestrel:'幅広の軽い樹脂製シャシー。岩場の通り方が鍵。',Swift:'小径タイヤと小型モーター。失速しない速度を探そう。'};
let view:ArenaViewportController|undefined,session:OpenSession|GridSession|null=null,paused=false;
type Tuning={model:Frame;speed:string;gear:string;steer:string};
let tuning:Tuning|undefined;
let model:Frame='Atlas',machine='',ir:MachineIR,root=0;
const finishes:Finish[]=[];
const board=new Map<string,{entry:EvaluatedRankedEntry;name:string;machine:string;tuning:Tuning|undefined}>();
let history: number[]=[],frames=0,bytes=0;
const showError=(e:unknown)=>feedback.textContent=e instanceof Error?e.message:String(e);
function save(data:string,name:string){
  const a=document.createElement('a'),url=URL.createObjectURL(new Blob([data],{type:name.endsWith('.txt')?'text/plain':'application/json'}));
  a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function preview(){
  view?.updatePlaybackFrame(0,0,[],{machineIr:ir,courseId:course.value,progress:0});
}
function reset(){
  document.body.classList.remove('finished','victory');
  delete document.body.dataset.lamps;
  el('countdown').textContent='';
  finishes.length=0;
  btn('download').disabled=true;
  el('splits').textContent='走行後に速度・進捗・消費を表示します。';
  el('stats').textContent='走行待機中';
  el('phase').textContent='READY';
  el('time').textContent=el('velocity').textContent='0.00';
  el('energy').textContent='0';el('points').textContent='—';progress.value=0;
}
function apply(raw:string,custom=true){
  const result=validateAndAssembleMachineV14(raw);
  if(!result.ok)throw Error(result.errors.slice(0,4).map(e=>e.path+' '+e.message).join(' / '));
  tuning=custom?undefined:{model,speed:input('speed').value,steer:input('steer').value,gear:select('gear').value};
  input('skin').disabled=custom;
  view?.setLivery?.(!custom&&wantsPaint);
  machine=raw;ir=result.ir;root=ir.bodies.findIndex(b=>b.isRoot);
  const m=JSON.parse(raw);
  el('machineName').textContent=custom?m.name:model.toUpperCase();
  el('number').textContent=custom?'✦':({Atlas:'01',Kestrel:'02',Swift:'03'})[model];
  el('tuningInfo').textContent=custom?'CUSTOM':input('speed').value+' m/s　·　'+select('gear').value+' : 1';
  el('specs').textContent=ir.metrics.totalMassKg.toFixed(2)+' kg · '+ir.metrics.totalCostCr+' / 1000 cr · '+m.parts.length+' パーツ';
  input('skin').checked=!custom&&wantsPaint;
  el('hint').textContent=custom?'カスタム機体。ベース機体を選ぶと設定が置き換わります。':hints[model];
  for(const b of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-model]')))b.setAttribute('aria-pressed',String(!custom&&b.dataset.model===model));
  input('speed').disabled=input('steer').disabled=select('gear').disabled=custom;
  for(const key of ['speed','steer']){
    const slider=input(key),min=Number(slider.min),max=Number(slider.max);
    slider.style.setProperty('--fill',100*(slider.valueAsNumber-min)/(max-min)+'%');
    document.querySelector<HTMLButtonElement>('[data-minus='+key+']')!.disabled=custom||slider.valueAsNumber<=min;
    document.querySelector<HTMLButtonElement>('[data-plus='+key+']')!.disabled=custom||slider.valueAsNumber>=max;
  }
  reset();preview();
  feedback.textContent=custom?'カスタム機体 · 検証済み':'';
}
function tune(){
  el('speedValue').textContent=input('speed').value+' m/s';
  el('steerValue').textContent=input('steer').value;
  try{apply(design(model,Number(input('speed').value),Number(select('gear').value),Number(input('steer').value)),false);}
  catch(e){showError(e);}
}
document.querySelectorAll<HTMLButtonElement>('[data-model]').forEach(b=>b.onclick=()=>{model=b.dataset.model as Frame;tune();});
for(const id of ['speed','steer','gear'])el(id).oninput=tune;
document.querySelectorAll<HTMLButtonElement>('.adjust button').forEach(b=>{
  b.onclick=()=>{
    if(b.dataset.plus)input(b.dataset.plus).stepUp();
    else input(b.dataset.minus!).stepDown();
    tune();
  };
});
course.onchange=()=>{reset();preview();feedback.textContent='試走 · '+names[course.value];};
select('camera').onchange=()=>view?.setCameraMode(select('camera').value as ArenaCameraMode);
btn('help').onclick=()=>el<HTMLDialogElement>('guide').showModal();
btn('edit').onclick=()=>{source.value=machine;el('errors').textContent='';editor.showModal();};
btn('jump').onclick=()=>{const i=source.value.lastIndexOf('"controller"');source.focus();source.setSelectionRange(Math.max(i,0),Math.max(i,0));source.scrollTop=source.scrollHeight;};
btn('cancel').onclick=()=>editor.close();
btn('apply').onclick=()=>{try{apply(source.value);editor.close();}catch(e){el('errors').textContent=String(e);}};
btn('save').onclick=()=>save(machine,'forge-machine.json');
btn('download').onclick=()=>{
  // Interrupted events can still be inspected as individual course replays.
  const runs=finishes.length===5?finishes:finishes.slice(-1);
  save(JSON.stringify({format:'forge-open-1',runs:runs.map(f=>f.replay),
    results:runs.map(f=>f.result)},null,2),'forge-open.json');
};

let stageName='',phaseLabel='',sessionIsCup=false,failed=false;
function busy(active:boolean,parallel=false){
  view?.setMoving?.(active);
  if(active)drawer.close();
  document.body.classList.toggle('racing',active);
  document.body.classList.toggle('finished',!active&&!parallel&&finishes.length>0);
  if(!active){
    delete document.body.dataset.lamps;
    if(!parallel&&finishes.length>0&&finishes.every(f=>f.result.reason==='FINISHED')&&
      (finishes.length===5||!sessionIsCup)&&!failed){
      el('finishRibbon').textContent=finishes.length===5?'CUP CLEAR!':'FINISH!';
      document.body.classList.add('victory');
    }
    el('countdown').textContent='';
    if(!parallel&&finishes.length===5)el('phase').textContent='CUP  ·  '+finishes.filter(f=>f.result.reason==='FINISHED').length+' / 5 完走';
  }
  for(const b of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-panel],#help')))b.disabled=active;

  for(const id of ['practice','cup'])btn(id).hidden=active;
  for(const id of ['abort','pause'])btn(id).hidden=!active;
  for(const id of ['edit','load','verify','download'])btn(id).disabled=active||(id==='download'&&!finishes.length);
  course.disabled=el<HTMLFieldSetElement>('tuning').disabled=input('fast').disabled=active;
  document.body.classList.remove('paused');
  paused=false;btn('pause').textContent='一時停止';
}
function control(){
  if(!session)return;
  const stop=paused||document.hidden;
  view?.setMoving?.(!stop);
  if(session instanceof OpenSession)el('phase').textContent=stop?'PAUSED':phaseLabel;
  document.body.classList.toggle('paused',stop);
  session.control(stop?'pause':'resume');
}
document.addEventListener('visibilitychange',control);
btn('pause').onclick=()=>{paused=!paused;btn('pause').textContent=paused?'再開':'一時停止';control();};
btn('abort').onclick=()=>session?.control('abort');

function update(m:Update){
  if(m.type==='snapshot'){
    frames++;bytes+=m.buffer.byteLength;
    if(!view)return;
    const v=new Float32Array(m.buffer),poses:ArenaBodyPose[]=[];
    for(let i=0;i<v.length;i+=7)poses.push({position:[v[i]!,v[i+1]!,v[i+2]!],quaternion:[v[i+3]!,v[i+4]!,v[i+5]!,v[i+6]!]});
    view.updatePlaybackFrame(m.tick,m.tick/120,[],{physicalPlayback:true,bodyPoses:poses,bodyPos:poses[root]!.position,machineIr:ir,progress:m.progress});
  }else{
    const t=m.telemetry;
    document.body.dataset.lamps=t.phase==='SETTLING'?String(Math.min(3,1+Math.floor(t.tick/120))):t.tick<70?'go':'';
    el('countdown').textContent=t.phase==='SETTLING'?String(Math.max(1,Math.ceil(3-t.tick/120))):t.tick<70?'GO!':'';
    phaseLabel=t.phase==='SETTLING'?'整定中 '+(3-t.tick/120).toFixed(1)+' s':'RUNNING';
    if(!paused)el('phase').textContent=phaseLabel;
    if(t.phase==='COMPETITION'){
      if(feedback.textContent!==stageName)feedback.textContent=stageName;
      el('time').textContent=(t.tick/120).toFixed(2);
      el('velocity').textContent=t.speedMps.toFixed(2);
      el('dial').style.setProperty('--speed',Math.min(270,t.speedMps*32)+'deg');
      el('energy').textContent=t.energyJ.toFixed(0);
      progress.value=t.progress;history.push(t.speedMps);
    }
  }
}
function row(parent:HTMLElement,title:string,summary:string){
  const div=document.createElement('div'),b=document.createElement('b');
  div.className='row';b.textContent=title;div.append(b,summary);parent.append(div);return div;
}
function finish(f:Finish){
  const r=f.result;
  finishes.push(f);
  el('phase').textContent=({FINISHED:'FINISH!',OUT_OF_BOUNDS:'コースアウト',TIME_LIMIT:'タイムアップ'} as Record<string,string>)[r.reason]??r.reason;
  el('points').textContent=r.score?.toFixed(2)??'—';
  el('time').textContent=r.timeS.toFixed(2);
  el('energy').textContent=r.energyJ.toFixed(0);progress.value=r.progress;
  const div=row(el('splits'),names[r.courseId]!,r.reason+' · '+(100*r.progress).toFixed(1)+'% · '+r.timeS.toFixed(2)+' s · '+r.energyJ.toFixed(0)+' J · '+(r.score?.toFixed(2)??'—')+' pt');
  const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),line=document.createElementNS(ns,'polyline');
  svg.setAttribute('viewBox','0 0 132 42');svg.setAttribute('aria-label','速度履歴 m/s');svg.setAttribute('role','img');
  const max=Math.max(1,...history);
  line.setAttribute('points',history.map((s,i)=>[i*132/Math.max(1,history.length-1),40-s*38/max].join(',')).join(' '));
  line.setAttribute('fill','none');line.setAttribute('stroke','#67e2c2');svg.append(line);div.append(svg);
  el('stats').textContent=JSON.stringify({worker:f.timing,frames,poseBytes:bytes,render:getViewportLeakStats().lastPerfSnapshot,result:r},null,2);
}
function renderBoard(){
  const list=el('board');list.replaceChildren();
  for(const r of rankTournamentEntries([...board.values()].map(b=>b.entry)).ranked){
    const item=board.get(r.entryId)!;
    const line=row(list,'#'+r.rank+' · '+item.name,r.finishedCount+'/5 完走 · '+r.meanScore.toFixed(3)+' pt · '+(r.meanProgress*100).toFixed(2)+'%');
    const b=document.createElement('button');b.textContent='再調整';
    b.onclick=()=>{
      if(session)return;
      if(item.tuning){
        model=item.tuning.model;
        input('speed').value=item.tuning.speed;
        input('steer').value=item.tuning.steer;
        select('gear').value=item.tuning.gear;
        tune();
      }else apply(item.machine);
      panel('garage');
    };
    line.append(b);
  }
}
async function race(id:string,replay?:V14ReplayRecord[],results?:unknown[]){
  if(session)return;
  const current=session=new OpenSession();
  sessionIsCup=id==='cup';failed=false;
  reset();busy(true);el('splits').replaceChildren();
  try{
    const {entry}=await current.race({machine,course:id,realtime:!input('fast').checked,replay,results,
      onStart:(name,i)=>{
        history=[];frames=bytes=0;course.value=name;preview();
        el('countdown').textContent='';
        el('dial').style.setProperty('--speed','0deg');
        el('time').textContent=el('velocity').textContent='0.00';
        el('energy').textContent='0';
        progress.value=0;el('phase').textContent='準備中';el('points').textContent='—';
        phaseLabel='準備中';
        stageName=(replay?'照合中 · ':'')+(id==='cup'?(i+1)+' / 5 · ':'')+names[name];
        feedback.textContent=stageName+' · 3 秒間の整定後にスタート';
      },onUpdate:update,onFinish:finish});
    if(entry?.status==='RANKED'){
      board.set(entry.entryId,{entry,name:JSON.parse(machine).name,machine,
        tuning:tuning??board.get(entry.entryId)?.tuning});
      renderBoard();
      el('points').textContent=entry.meanScore.toFixed(2);
      el('time').textContent=entry.allFinished?entry.totalTimeS.toFixed(2):'—';
      el('energy').textContent=entry.allFinished?entry.totalEnergyJ.toFixed(0):'—';
      progress.value=entry.meanProgress;
      feedback.textContent=entry.finishedCount+'/5 完走 · 平均 '+entry.meanScore.toFixed(3)+' pt · 端末順位表に登録しました。';
    }else if(entry)feedback.textContent='順位保留 · '+entry.holdReasons.join(', ');
    else{
      const r=finishes[0]!.result;
      feedback.textContent=r.reason==='FINISHED'?'完走！ 速度と消費を見比べ、別の設定も試そう。':
        r.reason==='OUT_OF_BOUNDS'?'コースアウト · 目標速度を下げるか、旋回の強さを調整しよう。':
        r.reason==='TIME_LIMIT'?'制限時間に到達しました。':r.reason+' · 計測データで原因を確認してください。';
    }
    if(replay)feedback.textContent='リプレイ一致 · '+feedback.textContent;
  }catch(e){failed=true;showError(e);}
  finally{session=null;busy(false);}
}
btn('practice').onclick=()=>void race(course.value);
btn('cup').onclick=()=>void race('cup');
function load(button:string,field:string,limit:number,read:(s:string)=>void){
  const file=input(field);
  btn(button).onclick=()=>file.click();
  file.onchange=async()=>{
    const f=file.files?.[0];file.value='';if(!f)return;
    try{
      if(f.size>limit)throw Error('ファイルが大きすぎます');
      const s=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await f.arrayBuffer());
      if(!session)read(s);
    }catch(e){showError(e);}
  };
}
load('load','machineFile',524288,apply);
load('verify','replayFile',17*1024*1024,s=>{
  const file=JSON.parse(s),runs=file.runs;
  if(file.format!=='forge-open-1'||!Array.isArray(runs)||![1,5].includes(runs.length))throw Error('OPEN の結果 JSON を指定してください');
  apply(runs[0].machineJson);
  void race(runs.length===5?'cup':runs[0].courseId,runs,file.results);
});
tune();
void mountArenaViewport(el('viewport'),'standard',ir!,undefined,true).then(v=>{view=v;view.setLivery?.(input('skin').checked&&!!tuning);preview();}).catch(showError);

const grid=setupGrid(names,()=>({raw:machine,painted:!!tuning&&wantsPaint}),save,(cars,id)=>void raceGrid(cars,id));
async function raceGrid(cars:Entrant[],id:string){
  if(session||!view){el('gridError').textContent='コースを準備中です';return;}
  const current=session=new GridSession();
  const viewport=view;
  // Keep the last OPEN splits, telemetry and downloadable replay across a sprint.
  document.body.classList.remove('victory');
  busy(true,true);
  course.value=id;preview();
  document.body.classList.add('grid-racing');
  el('liveGrid').hidden=false;
  el('gridTime').textContent='GRID · 準備中';
  feedback.textContent=names[id]+' · 順位をタップして追走';
  const positions=el('positions');positions.replaceChildren();
  const focus=(lane:number)=>{
    viewport.focusGrid?.(lane);
    rows.forEach((b,i)=>b.setAttribute('aria-pressed',String(i===lane)));
  };
  const rows=cars.map((car,i)=>{
    const b=document.createElement('button');b.style.setProperty('--team',car.color);
    const n=document.createElement('strong'),label=document.createElement('span'),value=document.createElement('b');
    label.textContent=(i+1)+'  '+car.name;
    b.append(n,label,value);b.onclick=()=>focus(i);positions.append(b);return b;
  });
  btn('wide').onclick=()=>focus(-1);
  try{
    viewport.startGrid?.(cars);
    const records=await current.race(cars.map(c=>c.raw),id,input('fast').checked,(lanes,elapsed)=>{
      viewport.updateGrid?.(lanes);
      const tick=Math.max(...lanes.map(l=>l.tick));
      const count=Math.max(0,Math.ceil((360-elapsed)/120));
      document.body.dataset.lamps=count?String(4-count):tick<70?'go':'';
      el('countdown').textContent=count?String(count):tick<70?'GO!':'';
      el('gridTime').textContent='GRID  /  '+(tick/120).toFixed(2)+' s';
      for(const {lane,rank} of gridOrder(lanes)){
        const l=lanes[lane]!,b=rows[lane]!;
        b.style.order=String(rank);
        b.firstElementChild!.textContent=l.reason&&l.reason!=='FINISHED'?'–':String(rank);
        b.lastElementChild!.textContent=l.reason==='FINISHED'?(l.tick/120).toFixed(2)+'s':
          l.reason?'DNF':(100*l.progress).toFixed(1)+'%';
      }
    });
    grid.finish(cars,records);
    feedback.textContent=el('winner').textContent;
    panel('grid');
  }catch(e){showError(e);}
  finally{
    session=null;busy(false,true);document.body.classList.remove('grid-racing');
    el('liveGrid').hidden=true;positions.replaceChildren();btn('wide').onclick=null;
    viewport.stopGrid?.();preview();
  }
}
