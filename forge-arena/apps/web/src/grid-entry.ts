import {validateAndAssembleMachineV14} from '@forge-arena/assembly';
import type {GridCar} from './viewport-loader';
import {design} from './open-design';
import {cupCourses} from './open-session';
import type {GridRecord} from '@forge-arena/web-worker/open';
import {gridOrder} from './grid-session';

export type Entrant=GridCar & {name:string;raw:string};
type Choice={raw:string;painted:boolean};
const colors=['#ff842b','#19e6cf','#ff4777','#bba0ff'];
const el=(id:string)=>document.getElementById(id)!;
const button=(label:string,click:()=>void)=>{
  const b=document.createElement('button');b.textContent=label;b.onclick=click;return b;
};
function parse(raw:string){
  const result=validateAndAssembleMachineV14(raw);
  if(!result.ok)throw Error(result.errors.slice(0,2).map(e=>e.path+' '+e.message).join(' / '));
  return result.ir;
}
function machineName(c:Choice){return JSON.parse(c.raw).name as string;}

export function setupGrid(names:Record<string,string>,garage:()=>Choice,save:(s:string,n:string)=>void,
  start:(cars:Entrant[],course:string)=>void){
  const course=el('gridCourse') as HTMLSelectElement;
  const files=el('gridFiles') as HTMLInputElement;
  const launch=el('startGrid') as HTMLButtonElement;
  const add=el('addLane') as HTMLButtonElement;
  const error=el('gridError');
  const presets=[design('Atlas',3.2),design('Kestrel',2.8),design('Swift',3.4)].map(raw=>({raw,painted:true}));
  const slots=[0,2,3].map(index=>({index,alias:'',file:undefined as Choice|undefined}));
  let loading=false;
  for(const id of ['practice-01',...cupCourses,'lab-flat'])course.add(new Option(names[id],id));
  const render=()=>{
    el('slots').replaceChildren();
    add.disabled=slots.length>=4||loading;
    launch.disabled=loading;
    slots.forEach((slot,i)=>{
      const row=document.createElement('div');row.className='slot';
      row.style.setProperty('--team',colors[i]!);
      const num=document.createElement('b');num.textContent='0'+(i+1);
      const label=document.createElement('input');label.placeholder='AI名（任意）';label.maxLength=24;
      label.value=slot.alias;label.setAttribute('aria-label','レーン '+(i+1)+' のAI名');
      label.oninput=()=>slot.alias=label.value;
      const select=document.createElement('select');
      select.setAttribute('aria-label','レーン '+(i+1)+' の機体');
      const choices=[garage(),...presets,...(slot.file?[slot.file]:[])];
      choices.forEach((c,j)=>select.add(new Option((j===0?'ガレージ · ':j===4?'JSON · ':'')+machineName(c))));
      select.selectedIndex=slot.index;
      select.onchange=()=>{slot.index=select.selectedIndex;error.textContent='';};
      const file=document.createElement('input');file.type='file';file.hidden=true;file.accept='.json';
      file.onchange=()=>void read(file,i);
      const open=button('JSON',()=>file.click());open.setAttribute('aria-label','レーン '+(i+1)+' のJSONを開く');
      const remove=button('×',()=>{slots.splice(i,1);render();});
      remove.disabled=slots.length<=2||loading;remove.setAttribute('aria-label','レーン '+(i+1)+' を外す');
      row.append(num,select,label,open,remove,file);el('slots').append(row);
    });
  };
  async function read(input:HTMLInputElement,lane?:number){
    const list=Array.from(input.files??[]);input.value='';
    if(!list.length||loading)return;
    loading=true;error.textContent='';render();
    try{
      if(lane===undefined&&(list.length<2||list.length>4))throw Error('2〜4ファイルを選択してください');
      const loaded=await Promise.all(list.map(async f=>{
        if(f.size>524288)throw Error(f.name+' が512 KiBを超えています');
        const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await f.arrayBuffer());
        try{parse(raw);}catch(e){throw Error(f.name+' · '+String(e));}
        return {raw,painted:false};
      }));
      if(lane===undefined)slots.splice(0,slots.length,...loaded.map(file=>({index:4,alias:'',file})));
      else {slots[lane]!.index=4;slots[lane]!.file=loaded[0];}
    }catch(e){error.textContent=String(e);}
    finally{loading=false;render();}
  }
  add.onclick=()=>{slots.push({index:1,alias:'',file:undefined});render();};
  el('importGrid').onclick=()=>files.click();
  files.onchange=()=>void read(files);
  el('brief').onclick=()=>save([
    'FORGE ARENA OPEN 1.4.1 の機体設計対決。次の有効な機体JSONを基に、独自の機体と制御式を作成してください。',
    '競技は '+names[course.value]+'。同じ地形の独立レーンで先に完走すると勝ち。時間切れや転落に注意。',
    '設計書 https://github.com/rhgrive3/arena/blob/main/FORGE_ARENA_design_v1.4.md',
    '設計予算は1000 cr。制御は30 Hz。既存の部品ID、取付点の整合、モーターの左右の符号、センサー定義に注意。独自の機体名を付けてください。',
    '返答は機体1台分の有効なJSONのみ。Markdownや説明、結果ファイルは不要。',garage().raw
  ].join('\n'),'forge-ai-brief.txt');
  launch.onclick=()=>{
    try{
      error.textContent='';
      const cars=slots.map((slot,i)=>{
        const c=[garage(),...presets,slot.file][slot.index]!;
        return {...c,ir:parse(c.raw),color:colors[i]!,name:slot.alias.trim()||machineName(c)};
      });
      start(cars,course.value);
    }catch(e){error.textContent=String(e);}
  };
  return {
    open(){
      const id=(el('course') as HTMLSelectElement).value;
      course.value=Array.from(course.options).some(o=>o.value===id)?id:'practice-01';
      render();
    },
    finish(cars:Entrant[],records:GridRecord[]){
      const ranked=gridOrder(records.map(r=>({...r.result,tick:r.result.ticks})));
      const top=ranked.filter(({lane,rank})=>rank===1&&records[lane]!.result.reason==='FINISHED');
      el('winner').textContent=names[records[0]!.result.courseId]+' · '+(top.length===0?'全車未完走':top.length>1?'同着優勝！':'優勝 · '+cars[top[0]!.lane]!.name);
      const list=el('classification');list.replaceChildren();
      for(const {lane,rank} of ranked){
        const car=cars[lane]!,{result:r,replay}=records[lane]!;
        const row=document.createElement('div');row.className='row';
        const title=document.createElement('b');title.style.color=car.color;
        title.textContent=(r.reason==='FINISHED'?rank+'位':'DNF')+' · '+car.name;
        const info=document.createElement('small');
        const cause=({OUT_OF_BOUNDS:'コースアウト',TIME_LIMIT:'時間切れ',ENVELOPE_LIMIT:'外形制限'} as Record<string,string>)[r.reason]??r.reason;
        const status=r.reason==='FINISHED'?r.timeS.toFixed(3)+' s':cause+' '+(100*r.progress).toFixed(1)+'%';
        info.textContent='L'+(lane+1)+' · '+status+' · '+Math.round(r.energyJ)+' J'+(r.score===null?'':' · '+r.score.toFixed(3)+' pt');
        const download=button('記録',()=>save(JSON.stringify({format:'forge-open-1',runs:[replay],results:[r]}),'lane-'+(lane+1)+'.json'));
        row.append(title,info,download);list.append(row);
      }
      el('gridResults').hidden=false;launch.textContent='もう一度スタート';
    },
  };
}
