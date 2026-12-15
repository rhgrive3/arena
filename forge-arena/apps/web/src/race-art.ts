import {MachineSceneView,sampleCourseTerrainHeight} from '@forge-arena/render';
import type {GridLane} from '@forge-arena/web-worker/open';
import type {GridCar} from './viewport-loader';
import * as T from 'three';
import type {MachineIR} from '@forge-arena/assembly';
import type {CourseData} from '@forge-arena/render/course-data';

// Static scenery. Bake a permanent skyline and a separate course-specific batch,
// independent of the colliders, sensor queries and the terrain height field.
const cube=new T.BoxGeometry(),plane=new T.PlaneGeometry(),
  shadow=new T.CircleGeometry(.5,8),stone=new T.IcosahedronGeometry(1),hub=new T.CylinderGeometry(1,1,1,20);
class Batch {
  private xyz:number[]=[];
  private colors:number[]=[];
  private p=new T.Vector3();
  private rgb=new T.Color();
  private e=new T.Euler();
  shape(g:T.BufferGeometry,color:number,x:number,y:number,z:number,w:number,h:number,d:number,rx=0,ry=0,rz=0){
    const v=g.getAttribute('position');
    this.rgb.set(color);
    this.e.set(rx,ry,rz);
    for(let i=0;i<(g.index?.count??v.count);i++){
      this.p.fromBufferAttribute(v,g.index?.getX(i)??i);
      this.p.set(this.p.x*w,this.p.y*h,this.p.z*d).applyEuler(this.e);
      this.xyz.push(this.p.x+x,this.p.y+y,this.p.z+z);
      this.colors.push(this.rgb.r,this.rgb.g,this.rgb.b);
    }
  }
  triangle(color:number,a:Point,b:Point,c:Point,shade=1){
    this.rgb.set(color).multiplyScalar(shade);
    this.xyz.push(...a,...b,...c);
    for(let i=0;i<3;i++)this.colors.push(this.rgb.r,this.rgb.g,this.rgb.b);
  }
  build(parent:T.Object3D,stationary=false,map?:T.Texture){
    const g=new T.BufferGeometry();
    g.setAttribute('position',new T.Float32BufferAttribute(this.xyz,3));
    g.setAttribute('color',new T.Float32BufferAttribute(this.colors,3));
    g.computeVertexNormals();
    // The sun does not move. Bake its diffuse contribution on the scenery,
    // keeping the moving machine lit dynamically and the track shadowed.
    if(stationary){
      const n=g.getAttribute('normal'),c=g.getAttribute('color');
      for(let i=0;i<n.count;i++){
        const diffuse=(map ? .39 : .59)+(map ? .99 : .6)*Math.max(0,n.getX(i)*.52+n.getY(i)*.77+n.getZ(i)*.37);
        c.setXYZ(i,c.getX(i)*diffuse,c.getY(i)*diffuse,c.getZ(i)*diffuse);
      }
      if(map){
        const uv:number[]=[],p=g.getAttribute('position');
        for(let i=0;i<n.count;i++){
          const xFacing=Math.abs(n.getX(i))>Math.abs(n.getZ(i));
          uv.push((xFacing?p.getZ(i):p.getX(i))*.19,p.getY(i)*.21);
        }
        g.setAttribute('uv',new T.Float32BufferAttribute(uv,2));
      }
      g.deleteAttribute('normal');
    }
    const mat=stationary?new T.MeshBasicMaterial({vertexColors:true,toneMapped:false,map:map??null})
      :new T.MeshLambertMaterial({vertexColors:true});
    const mesh=new T.Mesh(g,mat);
    parent.add(mesh);
    return ()=>{mesh.removeFromParent();g.dispose();mesh.material.dispose();map?.dispose();};
  }
}

function paintCanvas(width:number,height:number,draw:(g:CanvasRenderingContext2D)=>void){
  const canvas=document.createElement('canvas');
  canvas.width=width;canvas.height=height;
  draw(canvas.getContext('2d')!);
  return canvas;
}

function texture(canvas:HTMLCanvasElement){
  const map=new T.CanvasTexture(canvas);
  map.colorSpace=T.SRGBColorSpace;
  return map;
}

/** A four-metre tile on the existing terrain UVs. Wear marks are paint only. */
export function createAsphaltPainter(){
  const tile=paintCanvas(512,512,g=>{
    const pixels=g.createImageData(512,512);
    let state=337;
    for(let x=0;x<512;x++){
      const lateral=Math.abs(x-255.5);
      const track=Math.max(0,1-Math.abs(lateral-47)/18);
      const value=58-11*track-9*Math.pow(lateral/256,6);
      for(let y=0;y<512;y++){
        state=(Math.imul(state,1664525)+1013904223)>>>0;
        const i=4*(y*512+x),v=value+(state>>>28)-8;
        pixels.data[i]=v;pixels.data[i+1]=v+6;pixels.data[i+2]=v+16;pixels.data[i+3]=255;
      }
    }
    g.putImageData(pixels,0,0);
    for(const side of [-1,1]){
      g.save();
      if(side===1){g.translate(512,0);g.scale(-1,1);}
      g.fillStyle='#161f31';g.fillRect(0,0,19,512);
      g.fillStyle='#fff6d6';g.fillRect(4,0,6,512);
      g.fillStyle='#ffa328';g.fillRect(12,0,3,512);
      for(let i=0;i<4;i++){
        g.fillStyle=i===0?'#fff7e2':'#c0d2e393';
        g.fillRect(22,i*128,4,45);
      }
      g.fillStyle='#9fb3d344';
      for(const x of [173,183,209,224])g.fillRect(x,0,1,512);
      g.restore();
    }
    // Staggered launch boxes leave the driving line unobstructed.
    g.strokeStyle='#f2f1da94';g.lineWidth=4;
    for(const [x,y] of [[72,100],[365,356]] as const){
      g.beginPath();g.moveTo(x,y+29);g.lineTo(x,y);g.lineTo(x+75,y);g.lineTo(x+75,y+29);g.stroke();
    }
  });
  // The viewport retains the pixels. Each course owns its GPU resource.
  return ()=>{
    const map=texture(tile);
    map.wrapS=map.wrapT=T.RepeatWrapping;
    map.repeat.set(.5,.5);
    map.anisotropy=4;
    return map;
  };
}

export function paintGate(gate:CourseData['gates'][number]){
  return texture(paintCanvas(768,128,g=>{
    g.fillStyle='#0c1837';g.fillRect(0,0,768,128);
    g.fillStyle=gate.isGoal?'#ffb80d':'#28dcff';
    g.fillRect(0,0,768,7);g.fillRect(0,121,768,7);
    g.fillStyle='#fff';
    for(let i=0;i<5;i++)for(let j=0;j<4;j++)if((i+j)%2===0){
      g.fillRect(i*28,8+j*28,28,28);g.fillRect(740-i*28,8+j*28,28,28);
    }
    g.textAlign='center';
    g.transform(1,0,-.18,1,12,0);
    g.font='88px "Arena Timing",sans-serif';
    const number=String(gate.index+1).padStart(2,'0');
    if(gate.isGoal){
      g.fillText('FINISH',384,96,266);
      g.fillStyle='#ffdb18';g.font='48px "Arena Timing",sans-serif';
      g.fillText(number,194,82,74);g.fillText(gate.sM+' M',563,82,94);
    }else{
      g.fillStyle='#ffdb18';g.fillText(number,260,96);
      g.font='66px "Arena Timing",sans-serif';
      g.fillStyle='white';g.fillText(gate.sM+' M',485,88);
    }
  }));
}

/** Striations, fractures and granular noise share one tiling map. No per-frame noise shader. */
function sandstone(){
  const map=texture(paintCanvas(256,256,g=>{
    const image=g.createImageData(256,256);
    let seed=55;
    const rand=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
    const layers=Array.from({length:256},()=>rand()**4*55);
    for(let x=0;x<256;x++){
      const warp=3*Math.sin(x*Math.PI/128)+Math.cos(x*Math.PI/32)+.43*Math.sin(x*Math.PI/8);
      for(let y=0;y<256;y++){
        const i=4*(256*y+x),s=(y+warp+rand()*.9+256)%256;
        const value=213+rand()*40-layers[Math.floor(s)]!-10*Math.sin(s*Math.PI/16);
        image.data[i]=value+5;image.data[i+1]=value+2;image.data[i+2]=value;image.data[i+3]=255;
      }
    }
    g.putImageData(image,0,0);
    g.strokeStyle='#3a241f44';
    for(let i=0;i<28;i++){
      let x=rand()*256,y=rand()*256;
      g.beginPath();g.moveTo(x,y);
      for(let k=0;k<5;k++)g.lineTo(x+=rand()*6-3,y+=rand()*10);
      g.stroke();
    }
  }));
  map.wrapS=map.wrapT=T.RepeatWrapping;
  return map;
}

type Point=[number,number,number];
function cliffs(scene:T.Scene,rand:()=>number){
  const b=new Batch();
  // Reuse the same fault lines across strata. The changing radii form steep
  // walls above the scree, eroded shelves and a narrow weathered cap.
  function outcrop(x:number,z:number,r:number,h:number){
    const profile=[[0,1.45,0xae8366],[.31,1,0xb16944],[.37,.95,0xe29965],
      [.39,.87,0x99583a],[.72,.77,0xcb8051],[.75,.81,0x8b4634],
      [.81,.8,0xe8a678],[.97,.73,0xa25539],[1,.62,0xf1b580]] as const;
    const taper=rand()*.38,tilt=rand()*.19-.095;
    const segments=Math.abs(x)>22||z< -59 ? 8 : 13;
    const faults=Array.from({length:segments},(_,i)=>{
      const a=(i+rand()*.38)*Math.PI*2/segments,d=.64+rand()*.48;
      return [Math.sin(a)*d,Math.cos(a)*d,rand()*.07,rand()*.52+.5] as const;
    });
    let last:Point[]=[];
    for(const [level,radius,tint] of profile){
      const scale=r*(radius-level*taper);
      const ring=faults.map(([dx,dz,rise]):Point=>[
        x+dx*scale,(level+rise+tilt*dz*level)*h-3,z+dz*scale*1.26]);
      for(let i=0;i<ring.length;i++){
        const next=(i+1)%ring.length;
        if(last.length){
          const s=faults[i]![3];
          b.triangle(tint,last[i]!,last[next]!,ring[next]!,s);
          b.triangle(tint,ring[next]!,ring[i]!,last[i]!,s);
        }
        if(level===1)b.triangle(0xeab17e,[x,h-3,z],ring[i]!,ring[next]!);
      }
      last=ring;
    }
  }
  for(const side of [-1,1]){
    for(let i=0;i<10;i++){
      const r=3+rand()*4;
      outcrop(side*(6+1.6*r+rand()*5),12-i*8,r,6+rand()*13);
    }
    for(let i=0;i<7;i++)outcrop(side*(22+rand()*9),9-i*12,7,12+rand()*19);
  }
  // Stagger the far walls so the runout opens onto a valley.
  for(const side of [-1,1]){
    for(let i=0;i<3;i++)outcrop(side*(13+i*7),-68+rand()*12,4+rand()*3,11+rand()*13);
  }
  for(let i=-2;i<=2;i++)outcrop(i*12,-93+rand()*8,8,i===-1?22:9+rand()*5);
  return b.build(scene,true,sandstone());
}

export function skyline(scene:T.Scene){
  scene.fog=new T.FogExp2(0xe7c9ac,.018);
  const g=new T.SphereGeometry(360,24,24);
  const p=g.getAttribute('position'),colors=[];
  const horizon=new T.Color(0xffdbac),middle=new T.Color(0x93c3d5),blue=new T.Color(0x286397);
  for(let i=0;i<p.count;i++){
    const t=Math.max(0,p.getY(i)/360);
    const c=horizon.clone().lerp(middle,Math.min(t*4,1)).lerp(blue,Math.min(t*1.55,1));
    colors.push(c.r,c.g,c.b);
  }
  g.setAttribute('color',new T.Float32BufferAttribute(colors,3));
  const m=new T.MeshBasicMaterial({side:T.BackSide,fog:false,vertexColors:true,toneMapped:false});
  const sky=new T.Mesh(g,m);
  sky.position.z=-20;sky.renderOrder=99;
  scene.add(sky);
  let seed=892;
  const removeCliffs=cliffs(scene,()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296));
  return ()=>{removeCliffs();sky.removeFromParent();g.dispose();m.dispose();};
}

export function canyon(scene:T.Scene,c:CourseData,height:(c:CourseData,s:number)=>number,laneWidth=c.widthM){
  const b=new Batch(),edge=c.widthM/2,length=c.runoutM;
  let state=817;
  const rand=()=>((state=Math.imul(state,1664525)+1013904223>>>0)/4294967296);
  const sand=0xcba47d,red=0xa8382b,white=0xe7e3d7,black=0x1d2832,orange=0xff8629;
  b.shape(cube,sand,0,-3,-20,180,3,180);
  b.shape(cube,0x394056,0,height(c,0)-.111,2,c.widthM,.22,4);
  for(const side of [-1,1]){
    for(let i=0;i<length*2;i++){
      const s=i*.5,y=height(c,s),dy=height(c,s+.5)-y,a=Math.atan2(dy,.5);
      const span=Math.hypot(.5,dy),x=side*(edge+.84);
      // Sloping shoulder with a dark drainage strip and reflector posts.
      b.shape(plane,sand,side*(edge+6.22),y-.35+dy/2,-s-.25,12,span+.02,1,a-Math.PI/2);
      const lip=side*(edge+.22);
      const near:Point=[lip,y-.005,-s],far:Point=[lip,y+dy-.005,-s-.5];
      const foot:Point=[lip,y-.36,-s],end:Point=[lip,y+dy-.36,-s-.5];
      // Only this thin riser needs both windings. Chase and orbit can see
      // opposite sides, while the rest of the opaque batch stays FrontSide.
      b.triangle(0x5e5047,near,foot,far);
      b.triangle(0x5e5047,near,far,foot);
      b.triangle(0x5e5047,far,foot,end);
      b.triangle(0x5e5047,far,end,foot);
      b.shape(plane,i%4<2?white:red,side*(edge+.11),y-.005+dy/2,-s-.25,.22,span+.003,1,a-Math.PI/2);
      if(i%2===0){
        const offset=edge+1.4+rand()*5,r=.18+rand()*.8;
        b.shape(shadow,0xa17b59,side*offset-.09,y-.342,-s,r*1.78,r*1.55,1,a-Math.PI/2);
        b.shape(stone,i%3?0x966047:0xa77c56,side*offset,y-.39,-s,r,r*.68,r*.83,0,i);
        for(let k=0;k<2;k++){
          const size=.08+rand()*.23;
          const near=Math.max(0,s-rand());
          b.shape(stone,k===0?0x7d7847:0x947559,side*(offset-.56+rand()),height(c,near)-.34,-near,size,size*.7,size,0,i);
        }
        if(i%4===0){
          b.shape(cube,black,x,y-.02,-s,.07,.81,.09);
          b.shape(cube,orange,x,y+.326,-s,.08,.06,.105);
        }
        const d=height(c,s+1)-y,rail=Math.hypot(1,d)+.018;
        b.shape(cube,0x555f69,x,y+.12+d/2,-s-.5,.052,.18,rail,Math.atan(d));
        for(const lift of [.08,.2]){
          b.shape(plane,0xadb4ba,x-side*.026,y+lift+d/2,-s-.5,.08,rail,1,Math.atan(d)-Math.PI/2);
        }
      }
    }
  }
  // Outline the actual obstacle footprints. Paint follows the face and never
  // extends the collider or suggests a gap through a full-width step.
  for(const o of c.obstacles){
    const y=o.groundYM+o.heightM+.001;
    const flat=o.type==='box' ? 1 : .5;
    const width=o.widthM*flat,depth=o.depthM*flat;
    for(const side of [-1,1]){
      b.shape(plane,0xfeb531,o.xM,y,-o.sM+side*(depth/2-.018),width,.036,1,-Math.PI/2);
      b.shape(plane,0xffcd36,o.xM+side*(width/2-.016),y,-o.sM,.032,depth,1,-Math.PI/2);
    }
    if(o.type==='box'&&o.widthM>=laneWidth){
      const count=Math.ceil(width/.17),dx=width/count;
      for(let i=0;i<count;i++){
        b.shape(plane,i%2?black:0xffc018,o.xM-width/2+(i+.5)*dx,y-o.heightM/2,-o.sM+depth/2+.001,dx,o.heightM*.82,.002);
      }
    }
  }
  // Side buttresses, joint caps and direction marks share the static scenery batch.
  for(const gate of c.gates){
    const y=gate.center[1],z=gate.center[2],h=gate.isGoal?3.28:2.64;
    for(const side of [-1,1]){
      const x=side*(edge+(gate.isGoal ? .2 : .15)),tint=gate.isGoal?orange:0x147c99;
      b.shape(cube,black,x,y+.32,z,.28,.65,.36);
      b.shape(cube,tint,x,y+.57,z,.29,.1,.37);
      b.shape(cube,white,x,y+.15,z,.29,.075,.37);
      b.shape(cube,tint,x,y+h-.3,z,.19,.64,.21);
      b.shape(cube,black,x-side*.27,y+h-.22,z,.14,.82,.16,0,0,side*.84);
      for(let j=0;j<3;j++){
        const pos=side*(1.16+.22*j);
        b.shape(cube,gate.isGoal?orange:0x1d2832,pos,y+h,z,.24,.28,.19);
        if(!gate.isGoal)for(const k of [-1,1]){
          b.shape(plane,j===0?white:tint,pos,y+h+k*.048,z+.102,.047,.16,.012,0,0,-side*k*.77);
        }
      }
    }
  }
  return b.build(scene,true);
}

// The painted shell is a removable visual for the three standard chassis.
// Wheel accents inherit each actual wheel's pose, including individual slip.
export function livery(root:T.Group,ir:MachineIR,team?:number){
  const remove:(()=>void)[]=[];
  const body=ir.bodies.find(b=>b.isRoot);
  const chassis=body?.colliders.find(v=>v.partId==='chassis');
  if(!body||chassis?.shape.kind!=='box'||ir.bodies.length!==5)return ()=>{};
  const [w,,d]=chassis.shape.size;
  const paint=team??(w===.44?0x00d4cc:w===.34?0xff345f:0xff6800);
  const black=0x142133,cream=0xfff4db;
  for(const part of ir.bodies){
    const parent=root.getObjectByName('body_'+part.bodyId);
    if(!parent)continue;
    const b=new Batch();
    if(part===body){
      const [x,y,z]=chassis.localPosition;
      b.shape(cube,paint,x,y+.072,z,w+.01,.14,d);
      b.shape(cube,black,x,y+.153,z,w*.83,.098,d*.5);
      b.shape(cube,0x1f4c6a,x,y+.204,z-.014,w*.78,.105,d*.36);
      b.shape(cube,paint,x,y+.263,z-.014,w*.87,.025,d*.37);
      b.shape(cube,cream,x,y+.277,z-.014,.044,.004,d*.37);
      b.shape(cube,black,x,y+.044,z+d*.51,w+.032,.052,.04);
      for(const side of [-1,1]){
        b.shape(cube,paint,x+side*w*.405,y+.195,z+.083,.024,.175,.022,-.32);
        b.shape(cube,0xff1434,x+side*w*.322,y+.096,z+d*.505,w*.27,.043,.019);
        b.shape(cube,black,x+side*w*.36,y+.175,z+d*.455,.02,.118,.02);
        b.shape(cube,cream,x+side*w*.36,y+.145,z,w*.17,.009,d);
      }
      b.shape(cube,black,x,y+.237,z+d*.455,w*1.36,.025,.086,-.1);
      b.shape(cube,paint,x,y+.252,z+d*.455,w*1.36,.007,.086,-.1);
      for(let k=0;k<3;k++)b.shape(cube,0x263549,x,y+.15,z+.17+.032*k,w*.48,.015,.018);
    }else{
      const wheel=part.colliders.find(v=>v.shape.kind==='cylinderX');
      if(wheel?.shape.kind!=='cylinderX')continue;
      const {radius:r,length:l}=wheel.shape;
      const [x,y,z]=wheel.localPosition;
      for(const k of [-1,1]){
        b.shape(hub,paint,x+k*l*.51,y,z,r*.61,.006,r*.61,0,0,Math.PI/2);
        b.shape(hub,black,x+k*(l*.51+.004),y,z,r*.48,.006,r*.48,0,0,Math.PI/2);
        for(let j=0;j<3;j++)b.shape(cube,0xb1bdcf,x+k*(l*.51+.009),y,z,.006,r*.95,r*.094,j*Math.PI/3);
        b.shape(hub,paint,x+k*(l*.51+.015),y,z,r*.2,.012,r*.2,0,0,Math.PI/2);
      }
    }
    remove.push(b.build(parent));
  }
  return ()=>remove.forEach(fn=>fn());
}


/** Parallel copies share the exact course buffers. Lane offsets live on the
 * parent groups only, never in the controller, solver or scoring inputs. */
export function parallelTrack(scene:T.Scene,course:T.Group,data:CourseData,cars:GridCar[],host:HTMLElement){
  const width=data.widthM;
  const offsets=cars.map((_,i)=>(i-(cars.length-1)/2)*width);
  const outer={...data,widthM:width*cars.length,gates:[],
    obstacles:offsets.flatMap(x=>data.obstacles.map(o=>({...o,xM:o.xM+x})))};
  const removeScenery=canyon(scene,outer,sampleCourseTerrainHeight,width);
  const paint=new Batch();
  const lanes=cars.map(({ir,color,painted},i)=>{
    const road=course.clone(),x=offsets[i]!;
    road.position.x=x;
    // Avoid crossbars occluding the chase pack. Keep the timing lines.
    for(const gate of road.getObjectByName('course-gates')?.children??[]){
      for(const part of gate.children)part.visible=part.name==='gate-threshold';
    }
    const start=road.getObjectByName('course-start-line');
    if(start)for(const part of start.children)part.visible=part.name==='start-line-strip';
    const car=new MachineSceneView(ir);
    car.setShowCom(false);car.setShowAxes(false);
    const group=car.getGroup();
    group.visible=false;group.position.x=x;
    const team=new T.Color(color).getHex();
    const unpaint=painted?livery(group,ir,team):undefined;
    scene.add(group,road);
    // Extend the starting apron behind the physical start to fill portrait framing.
    const apron=sampleCourseTerrainHeight(data,0);
    paint.shape(plane,0x343a46,x,apron,9,width,18,1,-Math.PI/2);
    for(let j=0;j<12;j++){
      for(const sign of [-1,1]){
        paint.shape(plane,0x9499a2,x+sign*(width/2-.15),apron+.003,.75+1.5*j,.06,.8,1,-Math.PI/2);
        paint.shape(plane,0x818591,x+sign*.53,apron+.003,.75+1.5*j,.04,.4,1,-Math.PI/2);
        paint.shape(plane,0x818591,x+sign*.39,apron+.003,.55+1.5*j,.31,.04,1,-Math.PI/2);
      }
    }
    for(let s=0;s<data.runoutM;s+=.5){
      const y=sampleCourseTerrainHeight(data,s),dy=sampleCourseTerrainHeight(data,s+.5)-y;
      for(const sign of [-1,1]){
        paint.shape(plane,team,x+sign*(width/2-.108),y+.006+dy/2,-s-.25,.072,Math.hypot(.5,dy),1,Math.atan2(dy,.5)-Math.PI/2);
      }
    }
    const tag=document.createElement('span');
    tag.className='lane-tag';tag.style.setProperty('--team',color);tag.textContent=String(i+1);
    host.append(tag);
    const root=ir.bodies.findIndex(b=>b.isRoot);
    const pos=new T.Vector3(x,.2,-2);
    const poses=ir.bodies.map(()=>({position:[0,0,0] as [number,number,number],quaternion:[0,0,0,1] as [number,number,number,number]}));
    return {pos,tag,retired:false,update(l:GridLane){
      this.retired=!!l.reason&&l.reason!=='FINISHED';
      const v=new Float32Array(l.poses);
      for(let j=0;j<poses.length;j++){
        const p=poses[j]!;
        for(let k=0;k<3;k++)p.position[k]=v[j*7+k]!;
        for(let k=0;k<4;k++)p.quaternion[k]=v[j*7+3+k]!;
      }
      car.applyBodyPoses(poses);
      pos.fromArray(poses[root]!.position);pos.x+=x;
      group.visible=pos.y> -1.5;
    },dispose(){tag.remove();group.removeFromParent();road.removeFromParent();unpaint?.();car.dispose();}};
  });
  const erase=paint.build(scene,true);
  const scratch=new T.Vector3(),target=new T.Vector3();
  let focus=-1;
  return {
    update(field:GridLane[]){lanes.forEach((lane,i)=>lane.update(field[i]!));},
    focus(i:number){focus=i;},
    camera(cam:T.PerspectiveCamera){
      const selected=lanes[focus];
      const active=lanes.filter(l=>!l.retired&&l.pos.y> -1.5);
      const field=active.length?active:lanes;
      const front=Math.min(...field.map(l=>l.pos.z)),rear=Math.max(...field.map(l=>l.pos.z));
      if(selected&&selected.pos.y> -1.5){
        target.copy(selected.pos);target.y+=.18;target.z-=.45;
        cam.position.copy(target).add(scratch.set(.14,1.12,cam.aspect<.6?3.35:2.6));
      }else{
        const z=(front+rear)/2;
        const spread=(rear-front)/2;
        const half=Math.max(...field.map(l=>Math.abs(l.pos.x)))+1;
        const d=Math.max(3.6,half*2.25/cam.aspect+spread*.85,spread*2.65+2.8);
        target.set(0,sampleCourseTerrainHeight(data,-z)+.3,z-d*.08);
        cam.position.copy(target).add(scratch.set(0,d*.56,d*.83));
      }
      cam.lookAt(target);cam.updateMatrixWorld();
      for(const lane of lanes){
        const p=scratch.copy(lane.pos);p.y+=.5;p.project(cam);
        lane.tag.hidden=lane.pos.y<=-1.5||Math.abs(p.x)>.95||Math.abs(p.y)>.92||Math.abs(p.z)>1;
        lane.tag.style.left=(50+50*p.x)+'%';lane.tag.style.top=(50-50*p.y)+'%';
      }
      return target;
    },
    dispose(){erase();removeScenery();for(const l of lanes)l.dispose();},
  };
}
