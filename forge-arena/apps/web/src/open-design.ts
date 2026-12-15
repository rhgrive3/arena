import reference from '../../../fixtures/machines/reference-rover-v14.json';

export const frames = {
  Atlas: {width:0.30, axle:0.22, material:'AL6061', wheel:'W210', motor:'M400'},
  Kestrel: {width:0.44, axle:0.25, material:'HDPE', wheel:'W210', motor:'M400'},
  Swift: {width:0.34, axle:0.18, material:'HDPE', wheel:'W140', motor:'M200'},
} as const;
export type Frame = keyof typeof frames;

/** Each template produces an ordinary, fully editable submission. Joint anchors
 * use motor-local +X on both sides (left side is rotated 180 degrees). */
export function design(frame:Frame,speed:number,ratio=10,steering=2):string {
  const f=frames[frame], m=structuredClone(reference);
  m.name=frame+' '+speed;
  const halfMotor=((f.motor==='M400'?70:50)+20+ratio)/2000;
  const halfWheel=f.wheel==='W210'?0.055:0.04;
  const radius=f.wheel==='W210'?0.21:0.14;
  for(const part of m.parts){
    const p=part.pose.p;
    if(part.kind==='box'){
      part.material=f.material;
      part.size=[f.width,0.015,2*f.axle+0.2];
    }
    if(part.kind==='motor'||part.kind==='wheel'){
      p[2]=Math.sign(p[2]!)*f.axle;
      p[0]=Math.sign(p[0]!)*(f.width/2+halfMotor+(part.kind==='wheel'?halfMotor+halfWheel:0));
      part.sku=part.kind==='motor'?f.motor:f.wheel;
      if(part.kind==='motor')part.ratio=ratio;
    }
  }
  for(const joint of m.joints){
    if(joint.kind==='hinge'){
      joint.anchorB[0]=-halfWheel;
      joint.anchorA[0]=halfMotor;
    }else if(joint.anchorA[2]){
      joint.anchorA[0]=Math.sign(joint.anchorA[0]!)*f.width/2;
      joint.anchorA[2]=Math.sign(joint.anchorA[2])*f.axle;
      joint.anchorB[0]=-halfMotor;
    }
  }
  m.sensors.push({id:'yaw',kind:'bodyAngularVelocityY',target:'chassis'});
  m.controller.statements=[
    `targetSpeed = ${speed}`,
    `turn = valid != 0 ? clamp(heading * ${steering} + lat * 0.9 - yaw * 0.25, -1.5, 1.5) : 0`,
  ];
  for(const a of m.actuators){
    const right=a.id.endsWith('R');
    const target=right?'-(targetSpeed + turn)':'(targetSpeed - turn)';
    m.sensors.push({id:'omega'+a.id,kind:'jointVelocity',target:a.joint});
    m.controller.outputs[a.id as keyof typeof m.controller.outputs].expr=
      `clamp((${target} - omega${a.id} * ${radius}) * 0.22, -0.75, 0.75)`;
  }
  return JSON.stringify(m,null,2);
}
