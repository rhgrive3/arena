/** Deterministic conservative v1.4 CCD candidate policy, subject to PH28 calibration. */
import type {MachineIR} from '@forge-arena/assembly';
import type {BodyState} from '@forge-arena/physics-rapier';
export interface CcdRiskProfile {
  readonly bodyId:string;
  readonly minThicknessM:number;
  readonly radiusM:number;
  readonly alwaysOn:boolean;
}
export function buildCcdRiskProfiles(ir:MachineIR):readonly CcdRiskProfile[] {
  const articulated=new Set<string>();
  // Actuated/spring-driven bodies can accelerate during the step even from rest.
  // Keep all movable-joint participants enabled conservatively until independent
  // contact probes justify a more aggressive policy.
  for(const joint of ir.movableJoints){articulated.add(joint.bodyA);articulated.add(joint.bodyB);}
  return ir.bodies.map(body=>{
    let minThicknessM=Infinity,radiusM=0;
    for(const c of body.colliders){
      const dimensions=c.shape.kind==='box'?c.shape.size:[c.shape.length,2*c.shape.radius,2*c.shape.radius];
      const radius=c.shape.kind==='box'?Math.hypot(...c.shape.size)/2:Math.hypot(c.shape.length/2,c.shape.radius);
      minThicknessM=Math.min(minThicknessM,...dimensions);
      radiusM=Math.max(radiusM,Math.hypot(...c.localPosition)+radius);
    }
    const unknown=!Number.isFinite(minThicknessM)||minThicknessM<=0||!Number.isFinite(radiusM);
    return {bodyId:body.bodyId,minThicknessM,radiusM,
      alwaysOn:unknown||articulated.has(body.bodyId)||minThicknessM<=0.08||radiusM>2*minThicknessM};
  });
}
export function needsCcd(p:CcdRiskProfile,state:Pick<BodyState,'linvel'|'angvel'>,dt:number):boolean {
  if(p.alwaysOn)return true;
  const travel=(Math.hypot(...state.linvel)+Math.hypot(...state.angvel)*p.radiusM)*dt+9.80665*dt*dt;
  return !Number.isFinite(travel)||!Number.isFinite(p.minThicknessM)||dt<=0||p.minThicknessM<=0||travel>=0.25*p.minThicknessM;
}
