import {forgeEngineWasmSha256} from '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js';
/** Real v1.4 local candidate run. No v1.3 state digest, replay codec, or commit manifest. */
import {validateAndAssembleMachineV14} from '@forge-arena/assembly';
import {V14PhysicsSimulation,type V14AccelerationMode} from '@forge-arena/sim-core';
import {CourseRulesEvaluator,computeCompetitionScore,PROVISIONAL_SCORING_CONFIG_V1,
  type EvaluatorColliderSpec,type SubstepOutcome} from '@forge-arena/telemetry';
import {createP2CourseEnvironment,resolveCourseForRun} from './p2p3-course-environment';
import {V14_SCALAR_ENGINE,V14_SIMD_ENGINE,V14_LEGACY_SCALAR_ENGINE,type V14EngineIdentity,type V14Result,type V14ResultReason,type V14Telemetry} from './v14-contract';

function loadedEngineIdentity():V14EngineIdentity {
  const engine=[V14_LEGACY_SCALAR_ENGINE,V14_SCALAR_ENGINE,V14_SIMD_ENGINE].find(e=>e.engineWasmSha256===forgeEngineWasmSha256);
  if(!engine)throw Error('Unverified v1.4 engine');
  return engine;
}

export class V14CourseRun {
  private readonly sim:V14PhysicsSimulation;
  private readonly evaluator:CourseRulesEvaluator;
  private readonly envIds:ReadonlySet<string>;
  private readonly machineIds:ReadonlySet<string>;
  private readonly machineColliderIds:readonly string[];
  private readonly obstacleIds:ReadonlySet<string>;
  private readonly courseId:string;
  private readonly courseHash:string;
  private readonly lab:boolean;
  private reason:V14ResultReason|null=null;
  private detail:string|null=null;
  private tick=0;
  private readonly rootIndex:number;

  constructor(machineJson:string,courseId:string,seed?:number,calibration?:{readonly solverIterations:number;readonly physicsStepsPerTick?:1|2|4|8|16;readonly adaptiveRefine?:boolean;readonly acceleration?:V14AccelerationMode;readonly internalPgsIterations?:number;readonly contactNaturalFrequency?:number;readonly contactSpeedUncertaintyRadS?:number;readonly compactTerrain?:boolean;readonly maxCcdSubsteps?:number;readonly externalContactsOnly?:boolean},private readonly engine:V14EngineIdentity=loadedEngineIdentity()){
    if(engine.engineWasmSha256!==forgeEngineWasmSha256||engine.engineVariant!==loadedEngineIdentity().engineVariant)throw Error('v1.4 engine identity mismatch');
    const assembled=validateAndAssembleMachineV14(machineJson);
    if(!assembled.ok)throw new Error(assembled.errors.map(e=>e.code+' '+e.path+': '+e.message).join('\n'));
    const bundle=resolveCourseForRun(courseId,seed);
    const course=bundle.course;
    this.courseId=course.id;
    // Fixed UTF-8 course JSON identity, not the legacy normalized-equivalence hash.
    this.courseHash=bundle.courseHash;
    this.lab=course.kind==='lab';
    const env=createP2CourseEnvironment(bundle,calibration?.compactTerrain??false);
    const colliders:EvaluatorColliderSpec[]=[];
    const ids:string[]=[];
    for(let bodyIndex=0;bodyIndex<assembled.ir.bodies.length;bodyIndex++){
      for(const c of assembled.ir.bodies[bodyIndex]!.colliders){
        colliders.push({colliderIndex:colliders.length,bodyIndex,localPosition:c.localPosition,localRotation:c.localRotation,
          shape:c.shape.kind==='box'?{kind:'box',halfExtents:[c.shape.size[0]/2,c.shape.size[1]/2,c.shape.size[2]/2]}:
            {kind:'cylinderX',halfLength:c.shape.length/2,radius:c.shape.radius}});
        ids.push(c.colliderId);
      }
    }
    this.envIds=new Set(env.colliders.map(c=>c.id));
    this.machineIds=new Set(ids);
    this.machineColliderIds=ids;
    this.obstacleIds=new Set(course.labMode==='contact-step'?course.obstacles.map(o=>o.id):[]);
    this.rootIndex=assembled.ir.bodies.findIndex(b=>b.bodyId===assembled.ir.rootBodyId);
    if(this.rootIndex<0)throw new Error('Missing root body');
    this.evaluator=new CourseRulesEvaluator(course,colliders);
    this.sim=new V14PhysicsSimulation(assembled,env,{settlingTicks:course.limits.settlingTicks,maxCompetitionTicks:course.limits.maxRunTicks,solverIterations:calibration?.solverIterations,physicsStepsPerTick:calibration?.physicsStepsPerTick,adaptiveRefine:calibration?.adaptiveRefine,acceleration:calibration?.acceleration,internalPgsIterations:calibration?.internalPgsIterations,contactNaturalFrequency:calibration?.contactNaturalFrequency,contactSpeedUncertaintyRadS:calibration?.contactSpeedUncertaintyRadS,maxCcdSubsteps:calibration?.maxCcdSubsteps,externalContactsOnly:calibration?.externalContactsOnly??(assembled.ir.metrics.colliderCount>=32)});
  }
  refinementStats(){return this.sim.refinementStats();}
  get done():boolean{return this.reason!==null;}
  get bodyCount():number{return this.sim.machine.ir.bodies.length;}
  get progress():number{return this.evaluator.progress;}
  get competitionTick():number{return this.tick;}
  get phase(){return this.sim.getPhase();}
  step():void{
    if(this.done)throw new Error('Run already ended');
    const out=this.sim.stepOuterTick();
    if(!out.committed||!out.readback){
      this.reason=out.reason??'SIM_NUMERICAL_FAILURE';
      this.detail='Physics rejected '+out.phase+' tick '+out.tick+'; audit='+JSON.stringify(this.sim.getEnergyAudit())+(out.detail?' '+out.detail:'');
      return;
    }
    if(out.phase==='COMPETITION')this.tick=out.tick;
    const contact=this.sim.getContactState();
    const sample=(read:typeof out.readback):SubstepOutcome=>{
      if(!read)throw Error('Missing readback');
      const external=read.activeContacts.filter(c=>c.solverContactCount>0&&
        ((this.machineIds.has(c.colliderA)&&this.envIds.has(c.colliderB))||
         (this.machineIds.has(c.colliderB)&&this.envIds.has(c.colliderA))));
      const activeNow=external.length>0?new Set<string>():null;
      if(activeNow){
        for(let i=0;i<external.length;i++){
          const c=external[i]!;
          activeNow.add(this.machineIds.has(c.colliderA)?c.colliderA:c.colliderB);
        }
      }
      return {...read,vmTag4Payload:new Uint8Array(0),
        contactsEnd:this.machineColliderIds.map((id,i)=>({latchedContact:contact.latchedContact[i]??false,contactNow:activeNow!==null&&activeNow.has(id)})),
        contactAnomalies:external.filter(c=>!Number.isFinite(c.totalNormalImpulse)||!Number.isFinite(c.maxPenetrationM)).length,
        constraintAnomalies:0,hasExternalContact:external.length>0,
        touchedStepCollider:external.some(c=>this.obstacleIds.has(c.colliderA)||this.obstacleIds.has(c.colliderB)),
        numericalFailureReason:null,vmErrorReason:null};
    };
    const samples=(out.substepReadbacks??[out.readback]).map(sample) as [SubstepOutcome,...SubstepOutcome[]];
    const result=this.evaluator.evaluateOuterTick(out.phase==='SETTLING'?0:1,samples,'v14-candidate');
    if(result.terminationReason!==null){
      this.reason=result.terminationReason==='VM_ERROR'?'SIM_NUMERICAL_FAILURE':result.terminationReason;
      this.detail=result.terminationDetail;
    }else if(out.reason!==null)this.reason=out.reason;
  }
  abort():void{if(!this.done)this.reason='HOST_ABORT';}
  telemetry():V14Telemetry{
    const root=this.sim.readRuleBodies()[this.rootIndex];
    const battery=this.sim.getBattery(),physical=this.sim.getPhysicalTelemetry();
    return {phase:this.phase,tick:this.phase==='SETTLING'?this.sim.getTick():this.tick,progress:this.progress,speedMps:root?Math.hypot(...root.linvel):0,
      batterySoc:physical.batterySoc,batteryPowerW:physical.batteryPowerW,energyJ:battery.cumulativeEnergyJ,controllerDiagnostics:this.sim.getControllerDiagnostics()};
  }
  writePoses(buffer:ArrayBuffer):void{
    if(buffer.byteLength!==this.bodyCount*28)throw new RangeError('Invalid pose buffer length');
    const view=new Float32Array(buffer);
    for(const b of this.sim.readRuleBodies()){
      view.set(b.position,b.bodyIndex*7);
      view.set(b.rotation,b.bodyIndex*7+3);
    }
  }
  result():V14Result{
    if(this.reason===null)throw new Error('Run is not complete');
    const battery=this.sim.getBattery(),metrics=this.sim.machine.ir.metrics;
    const score=this.reason==='SIM_ENERGY_ANOMALY'?null:
      computeCompetitionScore({reason:this.reason,progress:this.progress,ticks:this.tick,
        energyJ:battery.cumulativeEnergyJ,costCr:metrics.totalCostCr,isLab:this.lab},PROVISIONAL_SCORING_CONFIG_V1)?.score??null;
    return {resultVersion:'1.4-candidate',provenance:'local',calibrated:false,
      rulesetVersion:'terrain-open-1-v14-candidate',catalogVersion:'ground-1.2',engineVersion:'0.21.0',...this.engine,
      courseId:this.courseId,machineHash:this.sim.machine.machineHash,courseHash:this.courseHash,
      ticks:this.tick,timeS:this.tick/120,progress:this.progress,energyJ:battery.cumulativeEnergyJ,
      energyAudit:this.sim.getEnergyAudit(),controllerDiagnostics:this.sim.getControllerDiagnostics(),massKg:metrics.totalMassKg,costCr:metrics.totalCostCr,
      score,reason:this.reason,detail:this.detail,labMetrics:this.evaluator.getLabMetrics()};
  }
  dispose():void{this.sim.dispose();}
}
