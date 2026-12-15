import {describe,expect,it} from 'vitest';
import {evaluateSweptInterval,type BodyKinematicState,type EvaluatorColliderSpec,type EvaluatorColliderShape} from '@forge-arena/telemetry';
import {createPractice01Course} from '@forge-arena/tracks';
import type {Quat,Vec3} from '@forge-arena/math';

describe('v1.4 combined support/radius geometry',()=>{
  it('matches the independent uncombined path exactly on 24576 deterministic swept intervals',()=>{
    let seed=0x5eedcafe;
    const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
    const signed=()=>rand()*2-1;
    const vec=(scale:number):Vec3=>[signed()*scale,signed()*scale,signed()*scale];
    const q=():Quat=>[signed(),signed(),signed(),signed()];
    const base=createPractice01Course().course.limits;
    for(let i=0;i<24576;i++){
      const dt=1/(120*2**(i%5));
      const bounds={...base,halfWidthM:rand()*4+.01,maxDynamicRadiusM:rand()*3+.01,
        longitudinalBoundsM:i%2?[-2,2] as const:null,fallPlaneYM:signed(),sweepBisectionDepth:i%5};
      const start:BodyKinematicState[]=[],end:BodyKinematicState[]=[],colliders:EvaluatorColliderSpec[]=[];
      for(let j=0;j<2;j++){
        const bodyIndex=i%2===0?j:j*2;
        const b:BodyKinematicState={bodyIndex,massKg:rand()*5+.05,position:vec(2),rotation:q(),linvel:vec(30),angvel:vec(90),isSleeping:false};
        const delta=vec(.2);
        start.push(b);end.push({...b,position:[b.position[0]+delta[0],b.position[1]+delta[1],b.position[2]+delta[2]],rotation:q(),linvel:vec(30),angvel:vec(90)});
        for(let k=0;k<2;k++){
          const shapes:EvaluatorColliderShape[]=[{kind:'box',halfExtents:[rand(),rand(),rand()]},{kind:'cylinderX',halfLength:rand(),radius:rand()},{kind:'sphere',radius:rand()},{kind:'convex',vertices:[vec(1),vec(1),vec(1),vec(1)]}];
          colliders.push({colliderIndex:j*2+k,bodyIndex,localPosition:vec(.5),localRotation:q(),shape:shapes[(i+j*2+k)%4]!});
        }
      }
      const ref=evaluateSweptInterval(start,end,colliders,bounds,'v14-candidate',dt,false);
      expect(evaluateSweptInterval(start,end,colliders,bounds,'v14-candidate',dt,true)).toEqual(ref);
    }
  });
});
