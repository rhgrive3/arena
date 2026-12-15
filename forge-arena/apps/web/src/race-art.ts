import * as T from 'three';
import type {MachineIR} from '@forge-arena/assembly';
import type {CourseData} from '@forge-arena/render/course-data';

// Static, vertex-coloured trackside scenery. Bake once into one opaque draw,
// independent of the colliders, sensor queries and the terrain height field.
const cube=new T.BoxGeometry(),rock=new T.CylinderGeometry(.69,1,1,8),
  shrub=new T.IcosahedronGeometry(1),hub=new T.CylinderGeometry(1,1,1,20);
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
  build(parent:T.Object3D,stationary=false){
    const g=new T.BufferGeometry();
    g.setAttribute('position',new T.Float32BufferAttribute(this.xyz,3));
    g.setAttribute('color',new T.Float32BufferAttribute(this.colors,3));
    g.computeVertexNormals();
    // The sun does not move. Bake its diffuse contribution on the scenery,
    // keeping the moving machine lit dynamically and the track shadowed.
    if(stationary){
      const n=g.getAttribute('normal'),c=g.getAttribute('color');
      for(let i=0;i<n.count;i++){
        const diffuse=.59+.6*Math.max(0,n.getX(i)*.52+n.getY(i)*.77+n.getZ(i)*.37);
        c.setXYZ(i,c.getX(i)*diffuse,c.getY(i)*diffuse,c.getZ(i)*diffuse);
      }
      g.deleteAttribute('normal');
    }
    const mat=stationary?new T.MeshBasicMaterial({vertexColors:true,toneMapped:false})
      :new T.MeshLambertMaterial({vertexColors:true});
    const mesh=new T.Mesh(g,mat);
    parent.add(mesh);
    return ()=>{mesh.removeFromParent();g.dispose();mesh.material.dispose();};
  }
}

export function skyline(scene:T.Scene){
  scene.fog=new T.FogExp2(0xffe8c8,.024);
  const g=new T.SphereGeometry(360,40,40);
  const p=g.getAttribute('position'),colors=[];
  for(let i=0;i<p.count;i++){
    const t=Math.max(0,p.getY(i)/360);
    const c=new T.Color(0xffedc7).lerp(new T.Color(0x66d6ff),Math.min(t*8,1))
      .lerp(new T.Color(0x1673e7),Math.min(t*1.85,1));
    colors.push(c.r,c.g,c.b);
  }
  g.setAttribute('color',new T.Float32BufferAttribute(colors,3));
  const m=new T.MeshBasicMaterial({side:T.BackSide,fog:false,vertexColors:true,toneMapped:false});
  const sky=new T.Mesh(g,m);
  sky.position.z=-20;sky.renderOrder=99;
  scene.add(sky);
  return ()=>{sky.removeFromParent();g.dispose();m.dispose();};
}

export function canyon(scene:T.Scene,c:CourseData,height:(c:CourseData,s:number)=>number){
  const b=new Batch(),edge=c.widthM/2,length=c.runoutM;
  let state=817;
  const rand=()=>((state=Math.imul(state,1664525)+1013904223>>>0)/4294967296);
  const sand=0xf4ac62,red=0xe63923,white=0xfff8e5,black=0x182338,orange=0xff7a0b;
  b.shape(cube,sand,0,-3,-20,180,3,180);
  b.shape(cube,0x394056,0,height(c,0)-.111,2,c.widthM,.22,4);
  for(const side of [-1,1]){
    for(let j=0;j<21;j++){
      const z=15-j*4.3,x=side*(9+rand()*16),r=2+rand()*5,h=3+rand()*12;
      const tint=j%2?0xc95832:0xd46638;
      b.shape(rock,tint,x,h*.35-2,z,r,h,r*.84,0,j);
      b.shape(rock,0xf99855,x,h*.89-2,z,r*.73,h*.09,r*.62,0,j);
      b.shape(rock,0xca5335,x,h*.98-2,z,r*.69,h*.1,r*.59,0,j);
      b.shape(rock,0xffb466,x,h*1.055-2,z,r*.62,h*.05,r*.52,0,j);
      b.shape(shrub,white,x*2,9+rand()*6,z,7,1.2,3);
    }
    for(let i=0;i<length*2;i++){
      const s=i*.5,y=height(c,s),dy=height(c,s+.5)-y,a=Math.atan2(dy,.5);
      const span=Math.hypot(.5,dy);
      b.shape(cube,sand,side*(edge+6.25),y-1.54+dy/2,-s-.25,12,2,span+.03,a);
      b.shape(cube,i%2?white:red,side*(edge+.107),y-.062+dy/2,-s-.25,.21,.12,span+.003,a);
      if(i%2===0){
        const x=side*(edge+1+rand()*5),r=.22+rand()*.95;
        b.shape(shrub,i%4?0xd87540:0xef9453,x,y-.48,-s,r,r*.8,r,0,i);
        b.shape(shrub,0x77933c,x-side*.52,y-.31,-s-.42,.35,.36,.43);
      }
      if(i%9===0){
        const x=side*(edge+1.5+rand()*2.4),h=.6+rand()*2;
        b.shape(cube,0x348466,x,y-.45+h/2,-s,.23,h,.22);
        for(const k of [-1,1]){
          const level=y+h*(k===1?.2:.4);
          b.shape(cube,0x398961,x+.17*k,level,-s,.43,.16,.17);
          b.shape(cube,0x51a261,x+.33*k,level+.16,-s,.16,.48,.17);
        }
      }
      if(i%4===0){
        const x=side*(edge+.4);
        b.shape(cube,black,x,y-.19,-s,.12,1.2,.13);
        b.shape(cube,white,x,y+.37,-s,.135,.1,.14);
        b.shape(cube,orange,x,y+.22,-s,.137,.18,.14);
      }
      if(i%12===7){
        const x=side*(edge+.58);
        b.shape(cube,black,x,y+.93,-s,.052,3.3,.052);
        b.shape(cube,i%24===7?orange:0x05b4bd,x+side*.26,y+1.72,-s,.51,1.63,.04);
        for(let k=0;k<3;k++)b.shape(cube,white,x+side*.26,y+1.45+.19*k,-s+.03,.52,.11,.02,0,0,.44*side);
      }
    }
  }
  const removers=[b.build(scene,true)];
  // Track branding is attached to a non-colliding overhead gantry beyond spawn.
  for(const [s,label] of [[8,'FORGE  ARENA'],[c.lengthM,'FINISH']] as const){
    if(s>length)continue;
    const h=height(c,s)-(s===8 ? .42 : 0),a=new Batch();
    const w=edge*2+.92;
    for(const side of [-1,1]){
      const x=side*(edge+.35);
      a.shape(cube,black,x,h+.95,-s,.23,3.15,.29);
      a.shape(cube,orange,x,h+.86,-s,.25,1.13,.31);
      a.shape(cube,white,x,h+.37,-s,.26,.13,.32);
      a.shape(cube,black,x-side*.28,h+2,-s,.19,1.1,.2,0,0,side*.82);
    }
    a.shape(cube,black,0,h+2.5,-s,w,.65,.32);
    a.shape(cube,orange,0,h+2.16,-s,w,.06,.34);
    removers.push(a.build(scene,true));
    const canvas=document.createElement('canvas');canvas.width=1024;canvas.height=128;
    const ctx=canvas.getContext('2d')!;
    ctx.fillStyle='#101933';ctx.fillRect(0,0,1024,128);
    ctx.fillStyle='white';ctx.textAlign='center';ctx.font='italic 1000 86px sans-serif';
    ctx.fillText(label,512,95,694);
    for(let i=0;i<4;i++)for(let j=0;j<4;j++)if((i+j)%2===0){
      ctx.fillRect(32*i,j*32,32,32);ctx.fillRect(896+32*i,j*32,32,32);
    }
    const map=new T.CanvasTexture(canvas);map.colorSpace=T.SRGBColorSpace;
    const sign=new T.Mesh(new T.PlaneGeometry(w,.63),new T.MeshBasicMaterial({map,toneMapped:false}));
    sign.position.set(0,h+2.5,-s+.165);
    scene.add(sign);removers.push(()=>{sign.removeFromParent();sign.geometry.dispose();sign.material.dispose();map.dispose()});
  }
  return ()=>removers.forEach(fn=>fn());
}

// The painted shell is a removable visual for the three standard chassis.
// Wheel accents inherit each actual wheel's pose, including individual slip.
export function livery(root:T.Group,ir:MachineIR){
  const remove:(()=>void)[]=[];
  const body=ir.bodies.find(b=>b.isRoot);
  const chassis=body?.colliders.find(v=>v.partId==='chassis');
  if(!body||chassis?.shape.kind!=='box'||ir.bodies.length!==5)return ()=>{};
  const [w,,d]=chassis.shape.size;
  const paint=w===.44?0x00d4cc:w===.34?0xff345f:0xff6800;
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
