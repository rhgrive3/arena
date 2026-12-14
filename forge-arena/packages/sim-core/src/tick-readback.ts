import type {BodyState,JointState,PhysicsAdapter} from '@forge-arena/physics-rapier';
export type PhysicsStateReader=Pick<PhysicsAdapter,'getBodyState'|'getJointState'>&{
  getBodyStateAt?(index:number,id:string):BodyState;
  getJointStateAt?(index:number,id:string):JointState;
};
export function readBody(reader:PhysicsStateReader,body:{readonly bodyIndex:number;readonly bodyId:string}):BodyState{
  return reader.getBodyStateAt?reader.getBodyStateAt(body.bodyIndex,body.bodyId):reader.getBodyState(body.bodyId);
}
export function readJoint(reader:PhysicsStateReader,joint:{readonly jointIndex:number;readonly jointId:string}):JointState{
  return reader.getJointStateAt?reader.getJointStateAt(joint.jointIndex,joint.jointId):reader.getJointState(joint.jointId);
}
export interface TickReadbackStats {readonly bodyReads:number;readonly jointReads:number;readonly bodyHits:number;readonly jointHits:number;}
type BatchReader=PhysicsStateReader&{getV14BodyState(id:string):BodyState;getV14JointState(id:string):JointState;getV14BodyStateAt(index:number,id:string):BodyState;getV14JointStateAt(index:number,id:string):JointState};
/** Stable topology uses dense slots, with one ID-to-index lookup at the API
 * boundary. Unknown IDs retain the generic path; no cached mutable out buffers. */
export class TickReadback implements PhysicsStateReader {
  private readonly bodies=new Map<string,BodyState>();
  private readonly joints=new Map<string,JointState>();
  private indexed?:{source:BatchReader;bodyIds:readonly string[];jointIds:readonly string[];bodyIndices:Map<string,number>;jointIndices:Map<string,number>;bodies:(BodyState|undefined)[];joints:(JointState|undefined)[]};
  private bodyReads=0;private jointReads=0;private bodyHits=0;private jointHits=0;
  constructor(private readonly source:PhysicsStateReader,private readonly enabled=true){}
  configure(source:BatchReader,bodyIds:readonly string[],jointIds:readonly string[]):void{
    if(!this.enabled)return;
    this.invalidate();
    this.indexed={source,bodyIds:[...bodyIds],jointIds:[...jointIds],bodyIndices:new Map(bodyIds.map((id,i)=>[id,i])),jointIndices:new Map(jointIds.map((id,i)=>[id,i])),bodies:new Array(bodyIds.length),joints:new Array(jointIds.length)};
  }
  getBodyStateAt(i:number,id:string):BodyState{
    const a=this.indexed;
    if(!a||a.bodyIds[i]!==id)return this.getBodyState(id);
    const hit=a.bodies[i];if(hit){this.bodyHits++;return hit;}
    this.bodyReads++;return a.bodies[i]=a.source.getV14BodyStateAt(i,id);
  }
  getJointStateAt(i:number,id:string):JointState{
    const a=this.indexed;
    if(!a||a.jointIds[i]!==id)return this.getJointState(id);
    const hit=a.joints[i];if(hit){this.jointHits++;return hit;}
    this.jointReads++;return a.joints[i]=a.source.getV14JointStateAt(i,id);
  }
  invalidate():void{this.bodies.clear();this.joints.clear();this.indexed?.bodies.fill(undefined);this.indexed?.joints.fill(undefined);}
  getBodyState(id:string,out?:BodyState):BodyState{
    if(out){this.bodyReads++;return this.source.getBodyState(id,out);}
    if(this.enabled){
      const a=this.indexed,i=a?.bodyIndices.get(id);
      if(a&&i!==undefined)return this.getBodyStateAt(i,id);
      const found=this.bodies.get(id);if(found){this.bodyHits++;return found;}
    }
    this.bodyReads++;const state=this.source.getBodyState(id);if(this.enabled)this.bodies.set(id,state);return state;
  }
  getJointState(id:string,out?:JointState):JointState{
    if(out){this.jointReads++;return this.source.getJointState(id,out);}
    if(this.enabled){
      const a=this.indexed,i=a?.jointIndices.get(id);
      if(a&&i!==undefined)return this.getJointStateAt(i,id);
      const found=this.joints.get(id);if(found){this.jointHits++;return found;}
    }
    this.jointReads++;const state=this.source.getJointState(id);if(this.enabled)this.joints.set(id,state);return state;
  }
  stats():TickReadbackStats{return {bodyReads:this.bodyReads,jointReads:this.jointReads,bodyHits:this.bodyHits,jointHits:this.jointHits};}
}
