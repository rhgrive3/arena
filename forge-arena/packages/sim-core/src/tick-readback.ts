import type {BodyState,JointState,PhysicsAdapter} from '@forge-arena/physics-rapier';

/** Read-only view for internal consumers that do not change the physics world. */
export type PhysicsStateReader=Pick<PhysicsAdapter,'getBodyState'|'getJointState'>;
export interface TickReadbackStats {
  readonly bodyReads:number;
  readonly jointReads:number;
  readonly bodyHits:number;
  readonly jointHits:number;
}

/**
 * One immutable-in-practice readback epoch. Internal users must not mutate the
 * returned records or retain them as writable state. Invalidate before every
 * integration or pose/velocity mutation. A disabled instance is the exact
 * uncached reference path used by differential tests.
 *
 * Reduces existing Rapier JS/WASM getter traffic, without replacing the solver,
 * quantizing state, or altering arithmetic order in energy accounting.
 */
export class TickReadback implements PhysicsStateReader {
  private readonly bodies=new Map<string,BodyState>();
  private readonly joints=new Map<string,JointState>();
  private bodyReads=0;
  private jointReads=0;
  private bodyHits=0;
  private jointHits=0;
  constructor(private readonly source:PhysicsStateReader,private readonly enabled=true){}
  invalidate():void{this.bodies.clear();this.joints.clear();}
  getBodyState(id:string,out?:BodyState):BodyState{
    // Honor the existing mutable-out contract without sharing a cached record.
    if(out){this.bodyReads++;return this.source.getBodyState(id,out);}
    if(this.enabled){
      const found=this.bodies.get(id);
      if(found){this.bodyHits++;return found;}
    }
    this.bodyReads++;
    const state=this.source.getBodyState(id);
    if(this.enabled)this.bodies.set(id,state);
    return state;
  }
  getJointState(id:string,out?:JointState):JointState{
    if(out){this.jointReads++;return this.source.getJointState(id,out);}
    if(this.enabled){
      const found=this.joints.get(id);
      if(found){this.jointHits++;return found;}
    }
    this.jointReads++;
    const state=this.source.getJointState(id);
    if(this.enabled)this.joints.set(id,state);
    return state;
  }
  stats():TickReadbackStats{return {bodyReads:this.bodyReads,jointReads:this.jointReads,bodyHits:this.bodyHits,jointHits:this.jointHits};}
}
