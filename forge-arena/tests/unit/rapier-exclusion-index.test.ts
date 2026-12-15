import {it,expect} from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import {RapierPhysicsAdapter} from '@forge-arena/physics-rapier';

it('preserves exclusion flags, duplicate updates, checkpoint restores, and reused collider generations',()=>{
 const a=new RapierPhysicsAdapter({gravity:[0,0,0]});
 const add=(id:string)=>a.createCollider({id,bodyId:id[0]!,shape:{kind:'sphere',radius:.1},density:1,frictionMu:.5});
 try{
  for(const id of ['a','b','c','d']){a.createBody({id,type:'dynamic'});add(id+'1');}
  const hook=(a as unknown as {physicsHooks:RAPIER.PhysicsHooks}).physicsHooks;
  const flags=(x:string,y:string)=>hook.filterContactPair(a.getRapierCollider(x).handle,a.getRapierCollider(y).handle,0,0);
  const enabled=(x:string)=>Boolean(a.getRapierCollider(x).activeHooks()&RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
  a.setExcludedColliderPair('a1','b1');a.setExcludedColliderPair('b1','a1');a.setExcludedColliderPair('a1','c1');
  expect(flags('a1','b1')).toBe(RAPIER.SolverFlags.EMPTY);expect(flags('b1','a1')).toBe(RAPIER.SolverFlags.EMPTY);expect(flags('b1','c1')).toBe(RAPIER.SolverFlags.COMPUTE_IMPULSE);
  expect(['a1','b1','c1','d1'].map(enabled)).toEqual([true,true,true,false]);
  const checkpoint=a.takeCheckpoint();
  a.setExcludedColliderPair('b1','a1',false);a.setExcludedColliderPair('a1','b1',false);
  expect(flags('a1','b1')).toBe(RAPIER.SolverFlags.COMPUTE_IMPULSE);expect(enabled('a1')).toBe(true);expect(enabled('b1')).toBe(false);
  a.removeCollider('c1');expect(enabled('a1')).toBe(false);add('c2');expect(flags('a1','c2')).toBe(RAPIER.SolverFlags.COMPUTE_IMPULSE);
  a.restoreCheckpoint(checkpoint);
  expect(flags('a1','b1')).toBe(RAPIER.SolverFlags.EMPTY);expect(flags('a1','c1')).toBe(RAPIER.SolverFlags.EMPTY);
  expect(['a1','b1','c1','d1'].map(enabled)).toEqual([true,true,true,false]);
  a.removeBody('a');expect(enabled('b1')).toBe(false);expect(enabled('c1')).toBe(false);
  a.createBody({id:'a',type:'dynamic'});add('a2');expect(flags('a2','b1')).toBe(RAPIER.SolverFlags.COMPUTE_IMPULSE);
  a.setExcludedColliderPair('a2','b1');expect(flags('b1','a2')).toBe(RAPIER.SolverFlags.EMPTY);
  a.stepSubstep();
 }finally{a.dispose();}
});
