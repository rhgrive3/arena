/**
 * Explicit v1.4 candidate physics runner. No legacy VM, state digest or implicit
 * drive solve is used. Experimental refinement is opt-in and uses checkpoints. Limits are calibration candidates,
 * not certified competition tolerances.
 */
import type { V14AssemblyResult } from '@forge-arena/assembly';
import { Float64Controller } from '@forge-arena/controller-vm';
import { quatRotateVec3, quatMultiply } from '@forge-arena/math';
import {
  RapierPhysicsAdapter, DEFAULT_P0_ENGINE_CONFIG,
  type ActiveContactInfo, type PhysicsAdapter,
} from '@forge-arena/physics-rapier';
import { computeBatterySoc, createInitialBatteryLedger, reserveComputerEnergyForOuterTick } from './battery-budget';
import { loadEnvironmentIntoAdapter } from './environments';
import { mapMachineIrToAdapter } from './ir-mapper';
import { buildCcdRiskProfiles, needsCcd, type CcdRiskProfile } from './selective-ccd';
import {
  applyPassiveBrakesAndBearingResistance, applySliderSpringDamperForces,
  type PassiveBrakeCacheEntry, type PassiveBrakeCommandLike,
} from './passive-elements';
import { ContactAndAirtimeTracker, sampleSensorsFloat64 } from './sensors-contacts';
import { TickReadback, readBody, readJoint, type TickReadbackStats } from './tick-readback';
import { DRIVE_TICK_DT, type DriveAudit, type DriveActualWork } from './single-drive-tick';
import {
  initialWorldWorkAudit, stepV14PhysicsTick, type SinglePhysicsLimits, type WorldWorkAudit, type V14AccelerationMode,
} from './single-physics-tick';
import {
  COMPUTER_POWER_W, BEARING_RESISTANCE_MAX_NM, SIM_SETTLING_TICKS, SIM_SETTLING_WINDOW_TICKS,
  SETTLING_MAX_COM_XZ_DRIFT_M, SETTLING_MAX_LINVEL_MPS, SETTLING_MAX_ANGVEL_RAD_S,
  SETTLING_MAX_COM_Y_RANGE_M, SIM_DEFAULT_MAX_TICKS, SIM_CONTROL_EVERY_TICKS,
  type MappedMachine, type EnvironmentSpec, type P2RuleBodyState,
  type P2RuleSubstepReadback, type BatteryLedgerState, type SimulationPhase,
} from './types';

// 24 was the only tested fixed iteration count that passed 120 powered practice ticks
// at the unchanged candidate world-energy limits. See docs/v14-candidate-calibration.md.
export const V14_CANDIDATE_SOLVER_ITERATIONS = 24;

export const V14_CANDIDATE_LIMITS: SinglePhysicsLimits = Object.freeze({
  electrical: Object.freeze({ perTickJ: 0.001, cumulativeJ: 0.01, voltageV: 0.002, shaftPowerW: 0.02 }),
  // Uncalibrated initial candidates: never label runs as official.
  maxPositiveTickResidualJ: 0.25, maxPositiveRunResidualJ: 1,
  maxBodyAngularSpeedRadS: 90, maxAnchorErrorM: 0.05,
});

export type V14StopReason = 'TIME_LIMIT' | 'INVALID_DESIGN' | 'SIM_NUMERICAL_FAILURE' | 'SIM_ENERGY_ANOMALY';
export interface V14SimulationOptions {
  readonly settlingTicks?: number;
  /** Experimental calibration only, not the live default. */
  readonly physicsStepsPerTick?:1|2|4|8|16;
  readonly adaptiveRefine?:boolean;
  readonly extendedRefine?:boolean;
  readonly maxCompetitionTicks?: number;
  readonly limits?: SinglePhysicsLimits;
  readonly manualControlMode?: boolean;
  /** Offline calibration only: the live worker uses a single fixed default. */
  readonly solverIterations?: number;
  readonly internalPgsIterations?: number;
  readonly contactNaturalFrequency?: number;
  readonly contactSpeedUncertaintyRadS?: number;
  readonly maxCcdSubsteps?: number;
  /** Differential performance verification only; production defaults to cached. */
  readonly cacheReadback?: boolean;
  /** Offline equivalence/benchmark control. Live defaults to WASM with a reference-compatible fallback. */
  readonly acceleration?: V14AccelerationMode;
  /** Internal course path only. Full diagnostics remain the default. */
  readonly externalContactsOnly?: boolean;
  /** Differential control for the pinned rigid-only Rapier step path. */
  readonly rigidOnlyStep?: boolean;
}
export interface V14SimulationTick {
  readonly phase: SimulationPhase;
  readonly tick: number;
  readonly committed: boolean;
  readonly reason: V14StopReason | null;
  readonly steps: number;
  readonly substepReadbacks?: readonly [P2RuleSubstepReadback,...P2RuleSubstepReadback[]];
  readonly readback?: P2RuleSubstepReadback;
  readonly detail?:string;
}
export type V14ControllerDiagnosticFlag='MATH_DOMAIN'|'NON_FINITE';
export interface V14ControllerDiagnostics {
  /** Physics tick at the last executed control evaluation; null before first evaluation. */
  readonly lastEvaluationTick: number|null;
  readonly lastFlags: readonly V14ControllerDiagnosticFlag[];
  /** Number of control evaluations reporting each flag, at most once per tick. */
  readonly counts: Readonly<Record<V14ControllerDiagnosticFlag,number>>;
}
export interface V14EnergyAudit {
  readonly maxBatteryExcessJ: number;
  readonly maxGearExcessJ: number;
  readonly cumulativeBatteryExcessJ: number;
  readonly cumulativeGearExcessJ: number;
  readonly maxPositiveTickResidualJ: number;
  readonly maxPositiveRunResidualJ: number;
  readonly maxBodyAngularSpeedRadS: number;
  readonly settlementCount: number;
}

type ValidMachine = Extract<V14AssemblyResult, {ok:true}>;

export class V14PhysicsSimulation {
  readonly machine: ValidMachine;
  private readonly adapter: RapierPhysicsAdapter;
  private readonly reader: TickReadback;
  private readonly acceleration: V14AccelerationMode;
  private readonly externalContactsOnly:boolean;
  private readonly mapped: MappedMachine;
  private readonly ccdProfiles: readonly CcdRiskProfile[];
  private readonly ccdEnabled = new Map<string, boolean>();
  private readonly controller: Float64Controller;
  private lastEvaluationTick:number|null=null;
  private lastFlags:V14ControllerDiagnosticFlag[]=[];
  private readonly diagnosticCounts:Record<V14ControllerDiagnosticFlag,number>={MATH_DOMAIN:0,NON_FINITE:0};
  private readonly tracker: ContactAndAirtimeTracker;
  private readonly env: EnvironmentSpec;
  private readonly limits: SinglePhysicsLimits;
  private readonly settlingTicks: number;
  private readonly physicsStepsPerTick:1|2|4|8|16;
  private dt:number;
  private readonly adaptiveRefine:boolean;
  private readonly extendedRefine:boolean;
  private refinementAttempts=0;
  private refinementAccepted=0;
  private preferredSteps:2|4|8=2;
  private readonly maxTicks: number;
  private readonly manual: boolean;
  private readonly contactSpeedUncertaintyRadS:number;
  private readonly brakeCache = new Map<string, PassiveBrakeCacheEntry>();
  private readonly yMin: number[];
  private readonly yMax: number[];
  private readonly initialEnergy: number;
  private phase: SimulationPhase;
  private tick = 0;
  private stopped: V14StopReason | null = null;
  private disposed = false;
  private battery: BatteryLedgerState;
  private commands = new Map<string, PassiveBrakeCommandLike>();
  private manualCommands = new Map<string, PassiveBrakeCommandLike>();
  private currents = new Map<string, number>();
  private actual: readonly DriveActualWork[] = [];
  private worldAudit: WorldWorkAudit | null = null;
  private electricalAudit: DriveAudit = {batteryExcessJ:0,gearExcessJ:0};
  private maxBatteryExcess = 0;
  private maxGearExcess = 0;
  private maxRunResidual = 0;
  private maxAngularSpeed = 0;
  private settlements = 0;
  private busPower = 0;
  private activeExternalContactCount = 0;

  constructor(machine: ValidMachine, env: EnvironmentSpec, options: V14SimulationOptions = {}) {
    if (machine.ir.schemaVersion !== '1.1' || machine.ir.catalogVersion !== 'ground-1.2' || machine.ir.controller !== undefined) {
      throw new Error('Expected validated v1.4 machine');
    }
    this.machine=machine;
    this.env=env;
    this.limits=options.limits ?? V14_CANDIDATE_LIMITS;
    this.physicsStepsPerTick=options.physicsStepsPerTick??1;
    if(![1,2,4,8,16].includes(this.physicsStepsPerTick))throw new RangeError('Invalid physics steps');
    this.dt=DRIVE_TICK_DT/this.physicsStepsPerTick;
    this.adaptiveRefine=options.adaptiveRefine===true;
    this.extendedRefine=this.adaptiveRefine && options.extendedRefine===true;
    if(this.adaptiveRefine&&this.physicsStepsPerTick!==2)throw Error('Refinement starts at 240Hz');
    this.settlingTicks=options.settlingTicks ?? SIM_SETTLING_TICKS;
    this.maxTicks=options.maxCompetitionTicks ?? SIM_DEFAULT_MAX_TICKS;
    this.manual=options.manualControlMode ?? false;
    // The retry profile benefits from batching even the smallest body graphs.
    // Unlike forced WASM, auto-batched retains the capacity/ABI fallback.
    this.acceleration=options.acceleration??(this.adaptiveRefine?'auto-batched':'auto');
    this.externalContactsOnly=options.externalContactsOnly===true;
    // Keep the previously validated default until full-course calibration selects a better profile.
    this.contactSpeedUncertaintyRadS=options.contactSpeedUncertaintyRadS??0;
    if(!Number.isFinite(this.contactSpeedUncertaintyRadS)||this.contactSpeedUncertaintyRadS<0||this.contactSpeedUncertaintyRadS>200)throw new RangeError('Invalid speed uncertainty');
    if (!Number.isSafeInteger(this.settlingTicks) || this.settlingTicks < 0 ||
        !Number.isSafeInteger(this.maxTicks) || this.maxTicks <= 0) throw new RangeError('Invalid run duration');
    this.phase=this.settlingTicks===0?'COMPETITION':'SETTLING';
    this.controller=new Float64Controller(machine.controllerDefinition,machine.ir.sensors.map(s=>s.sensorId),machine.ir.actuators.map(a=>a.actuatorId));
    const solverIterations=options.solverIterations??V14_CANDIDATE_SOLVER_ITERATIONS;
    if(!Number.isSafeInteger(solverIterations)||solverIterations<1||solverIterations>32)throw new RangeError('Invalid solver iterations');
    const internalPgsIterations=options.internalPgsIterations??1;
    const contactNaturalFrequency=options.contactNaturalFrequency??30;
    if(!Number.isSafeInteger(internalPgsIterations)||internalPgsIterations<1||internalPgsIterations>4||!Number.isFinite(contactNaturalFrequency)||contactNaturalFrequency<10||contactNaturalFrequency>60)throw new RangeError('Invalid calibration configuration');
    this.adapter=new RapierPhysicsAdapter({...DEFAULT_P0_ENGINE_CONFIG, substepDt:this.dt,internalSubsteps:1,numSolverIterations:solverIterations,numInternalPgsIterations:internalPgsIterations,contactNaturalFrequency,maxCcdSubsteps:options.maxCcdSubsteps??DEFAULT_P0_ENGINE_CONFIG.maxCcdSubsteps},true);
    this.reader=new TickReadback(this.adapter,options.cacheReadback!==false);
    try {
      // Contact manifold queries do not require event delivery.
      const envColliderIds=loadEnvironmentIntoAdapter(this.adapter,env,undefined,'none');
      this.mapped=mapMachineIrToAdapter(this.adapter,machine.ir,env,{envColliderIds,activeEvents:'none'});
      if(options.rigidOnlyStep!==false&&this.acceleration!=='reference')this.adapter.configureRigidOnlyStep();
      // Body batching pays off for larger machine graphs. The small reference
      // path is retained, and disabling the readback cache disables this too.
      const ids=this.mapped.bodies.map(b=>b.bodyId);
      if(options.cacheReadback!==false&&this.acceleration!=='reference'&&
        (this.acceleration==='wasm'||this.acceleration==='auto-batched'||(this.acceleration==='auto'&&ids.length>=16))&&this.adapter.configureV14Readback(ids,this.mapped.joints.map(j=>j.jointId))){
        this.reader.configure(this.adapter,ids,this.mapped.joints.map(j=>j.jointId));
      }

      this.ccdProfiles=buildCcdRiskProfiles(machine.ir);
      this.tracker=new ContactAndAirtimeTracker(this.mapped,this.adaptiveRefine);
      this.battery=createInitialBatteryLedger(this.mapped.hasBattery,this.mapped.batteryCapacityJ,this.mapped.batteryMaxDischargeW);
      this.initialEnergy=this.battery.remainingJ;
      this.yMin=this.mapped.bodies.map(()=>Infinity);
      this.yMax=this.mapped.bodies.map(()=>-Infinity);
      if(this.phase==='COMPETITION')this.worldAudit=initialWorldWorkAudit(this.reader,this.mapped,this.acceleration);
    }catch(err){this.adapter.dispose();throw err;}
  }

  refinementStats(){return {attempts:this.refinementAttempts,accepted:this.refinementAccepted};}
  getPhase():SimulationPhase{return this.phase;}
  getTick():number{return this.tick;}
  isTerminated():boolean{return this.stopped!==null;}
  getBattery():BatteryLedgerState{return {...this.battery};}
  getPhysicsStepCount():number{return this.adapter.getEngineMetadata().substepCount;}
  getReadbackStats():TickReadbackStats{return this.reader.stats();}
  getControllerDiagnostics():V14ControllerDiagnostics {
    return {lastEvaluationTick:this.lastEvaluationTick,lastFlags:[...this.lastFlags],counts:{...this.diagnosticCounts}};
  }
  getEnergyAudit():V14EnergyAudit {
    return {
      maxBatteryExcessJ:this.maxBatteryExcess,maxGearExcessJ:this.maxGearExcess,
      cumulativeBatteryExcessJ:this.electricalAudit.batteryExcessJ,cumulativeGearExcessJ:this.electricalAudit.gearExcessJ,
      maxPositiveTickResidualJ:this.worldAudit?.maxPositiveTickResidualJ??0,
      maxPositiveRunResidualJ:this.maxRunResidual,maxBodyAngularSpeedRadS:this.maxAngularSpeed,settlementCount:this.settlements,
    };
  }
  readRuleBodies():readonly P2RuleBodyState[]{
    const bodies=this.mapped.bodies,out=new Array<P2RuleBodyState>(bodies.length);
    for(let i=0;i<bodies.length;i++){
      const b=bodies[i]!,s=readBody(this.reader,b);
      out[i]={bodyIndex:b.bodyIndex,massKg:b.massKg,
        position:[s.translation[0],s.translation[1],s.translation[2]],
        rotation:[s.rotation[0],s.rotation[1],s.rotation[2],s.rotation[3]],
        linvel:[s.linvel[0],s.linvel[1],s.linvel[2]],
        angvel:[s.angvel[0],s.angvel[1],s.angvel[2]],
        isSleeping:s.isSleeping};
    }
    return out;
  }
  readRuleSensors():Readonly<Record<string,number>>{
    return Object.fromEntries(this.sampleSensors());
  }
  private sampleSensors():ReadonlyMap<string,number>{
    return sampleSensorsFloat64({adapter:this.reader,mapped:this.mapped,contactSnapshot:this.tracker.getSnapshot(),
      batterySoc:computeBatterySoc(this.battery),actuatorCurrentsA:this.currents,centerlineX:this.env.centerlineX});
  }
  getContactState(){return this.tracker.getSnapshot();}
  getPhysicalTelemetry(){
    return {
      batterySoc:this.initialEnergy>0?computeBatterySoc(this.battery):0,batteryPowerW:this.busPower,
      motorCurrentA:this.actual.reduce((sum,x)=>sum+Math.abs(x.currentA),0),
      motorTorqueNm:this.actual.reduce((sum,x)=>sum+Math.abs(x.outputTorqueNm),0),
      contactCount:this.activeExternalContactCount,sensorValues:this.readRuleSensors(),
    };
  }
  setManualCommands(commands:Readonly<Record<string,{readonly command:number;readonly brake:boolean}>>):void{
    if(!this.manual)throw new Error('Manual commands are LAB-only');
    const next=new Map<string,PassiveBrakeCommandLike>();
    for(const [id,x] of Object.entries(commands)){
      if(!this.mapped.actuatorById.has(id)||!x||!Number.isFinite(x.command)||Math.abs(x.command)>1||typeof x.brake!=='boolean')throw new RangeError('Invalid manual command');
      next.set(id,{mode:x.brake?'brake':x.command===0?'neutral':'drive',drive:x.brake?0:x.command,brake:x.brake?1:0});
    }
    this.manualCommands=next;
  }
  private readPower(){
    return {batteryRemainingJ:this.battery.remainingJ,cumulativeEnergyJ:this.battery.cumulativeEnergyJ,
      actuators:this.mapped.actuators.map(a=>({command:this.commands.get(a.actuatorId)?.drive??0,
        actualCurrentA:this.currents.get(a.actuatorId)??0,passiveBrake:this.commands.get(a.actuatorId)?.brake??0}))};
  }
  private readJoints(){
    return this.mapped.joints.map(j=>{const s=readJoint(this.reader,j);return {jointIndex:j.jointIndex,positionOrAngle:s.position,velocity:s.velocity,unwrappedAngle:s.unwrapAngleRad??s.position};});
  }
  private recordContacts(contacts:readonly ActiveContactInfo[], before:readonly P2RuleBodyState[]):P2RuleSubstepReadback{
    const oldLanding=this.tracker.getAirtimeDiagnostics().landingCount;
    this.tracker.recordSubstepContacts(contacts,this.reader,this.dt);
    this.tracker.commitOuterTickContacts();
    const landing=this.tracker.getAirtimeDiagnostics();
    let extCount=0;
    const mSet=this.mapped.machineColliderIdSet,eSet=this.mapped.environmentColliderIdSet;
    for(let i=0;i<contacts.length;i++){
      const c=contacts[i]!;
      if(c.solverContactCount>0&&((mSet.has(c.colliderA)&&eSet.has(c.colliderB))||(mSet.has(c.colliderB)&&eSet.has(c.colliderA))))extCount++;
    }
    this.activeExternalContactCount=extCount;
    return {bodiesStart:before,bodiesEnd:this.readRuleBodies(),jointsEnd:this.readJoints(),activeContacts:contacts,
      landingPreRelSpeedMps:landing.landingCount>oldLanding?landing.lastLandingNormalRelVelMps:null,
      landingImpulseNs:landing.landingCount>oldLanding?landing.lastLandingNormalImpulseNs:null,
      solverTrialCount:1,powerEnd:this.readPower()};
  }
  private validateSettling():V14StopReason|null{
    let mass=0,x=0,z=0;
    const finalWindow=this.tick>this.settlingTicks-SIM_SETTLING_WINDOW_TICKS;
    for(let i=0;i<this.mapped.bodies.length;i++){
      const b=this.mapped.bodies[i]!,s=readBody(this.reader,b);
      if(![...s.translation,...s.rotation,...s.linvel,...s.angvel,...s.worldCom].every(Number.isFinite))return 'SIM_NUMERICAL_FAILURE';
      const speed=Math.hypot(...s.angvel);
      this.maxAngularSpeed=Math.max(this.maxAngularSpeed,speed);
      if(speed>=this.limits.maxBodyAngularSpeedRadS)return 'SIM_NUMERICAL_FAILURE';
      mass+=b.massKg;x+=b.massKg*s.worldCom[0];z+=b.massKg*s.worldCom[2];
      for(const c of this.machine.ir.bodies[i]!.colliders){
        const p=quatRotateVec3(s.rotation,c.localPosition);
        const cx=s.translation[0]+p[0],cz=s.translation[2]+p[2];
        const q=quatMultiply(s.rotation,c.localRotation);
        const ax=quatRotateVec3(q,[1,0,0]);
        let extentX:number,extentZ:number;
        if(c.shape.kind==='box'){
          const ay=quatRotateVec3(q,[0,1,0]),az=quatRotateVec3(q,[0,0,1]);
          const [sx,sy,sz]=c.shape.size;
          extentX=(Math.abs(ax[0])*sx+Math.abs(ay[0])*sy+Math.abs(az[0])*sz)/2;
          extentZ=(Math.abs(ax[2])*sx+Math.abs(ay[2])*sy+Math.abs(az[2])*sz)/2;
        }else{
          const radius=c.shape.radius,halfLength=c.shape.length/2;
          extentX=Math.abs(ax[0])*halfLength+radius*Math.sqrt(Math.max(0,1-ax[0]*ax[0]));
          extentZ=Math.abs(ax[2])*halfLength+radius*Math.sqrt(Math.max(0,1-ax[2]*ax[2]));
        }
        if(cx-extentX<this.env.startArea.minX||cx+extentX>this.env.startArea.maxX||
           cz-extentZ<this.env.startArea.minZ||cz+extentZ>this.env.startArea.maxZ)return 'INVALID_DESIGN';
      }
      if(finalWindow){
        if(Math.hypot(...s.linvel)>SETTLING_MAX_LINVEL_MPS||speed>SETTLING_MAX_ANGVEL_RAD_S)return 'INVALID_DESIGN';
        this.yMin[i]=Math.min(this.yMin[i]!,s.worldCom[1]);this.yMax[i]=Math.max(this.yMax[i]!,s.worldCom[1]);
        if(this.yMax[i]!-this.yMin[i]!>SETTLING_MAX_COM_Y_RANGE_M)return 'INVALID_DESIGN';
      }
    }
    for(const j of this.mapped.joints){
      const s=readJoint(this.reader,j);
      if(![s.position,s.velocity,s.anchorError,s.unwrapAngleRad??s.position].every(Number.isFinite)||
        s.unwrapAliasRisk||s.anchorError>this.limits.maxAnchorErrorM)return 'SIM_NUMERICAL_FAILURE';
    }
    if(mass<=0||Math.hypot(x/mass-this.mapped.initialCom[0],z/mass-this.mapped.initialCom[2])>SETTLING_MAX_COM_XZ_DRIFT_M)return 'INVALID_DESIGN';
    return null;
  }
  private updateCcd():void {
    for (const profile of this.ccdProfiles) {
      const enabled=profile.alwaysOn||needsCcd(profile,this.reader.getBodyState(profile.bodyId),this.dt);
      if(this.ccdEnabled.get(profile.bodyId)!==enabled){
        this.adapter.setBodyCcdEnabled(profile.bodyId,enabled);
        this.ccdEnabled.set(profile.bodyId,enabled);
      }
    }
  }
  stepOuterTick():V14SimulationTick{
    if(this.disposed||this.stopped!==null)throw new Error('V1.4 run is not active');
    const phase=this.phase;
    let steps=0;
    let rollbackOnError:(()=>void)|undefined;
    const fail=(reason:V14StopReason,detail?:string):V14SimulationTick=>{
      this.stopped=reason;
      return {phase,tick:this.tick,committed:false,reason,steps,detail};
    };
    try{
      // Between accepted adaptive ticks only commands, contact latches and CCD
      // flags change. Every integration, restore and failure invalidates the epoch.
      if(!this.adaptiveRefine)this.reader.invalidate();
      let before=this.readRuleBodies();
      this.tracker.beginOuterTick();
      const reads:P2RuleSubstepReadback[]=[];
      const readbacks=()=>reads.length>1?{substepReadbacks:reads as [P2RuleSubstepReadback,...P2RuleSubstepReadback[]]}:{};
      if(phase==='SETTLING'){
        for(let sub=0;sub<this.physicsStepsPerTick;sub++){
          this.updateCcd();
          this.adapter.clearForcesAndTorques();
          applyPassiveBrakesAndBearingResistance(this.adapter,this.mapped,this.commands,false,BEARING_RESISTANCE_MAX_NM,this.brakeCache);
          applySliderSpringDamperForces(this.adapter,this.mapped,this.reader);
          this.reader.invalidate();
          this.adapter.stepSubstep();steps++;
          if(sub===this.physicsStepsPerTick-1)this.tick++;
          const reason=this.validateSettling();
          if(reason!==null)return fail(reason);
          const readback=this.recordContacts(this.adapter.getActiveContacts(this.acceleration,this.externalContactsOnly?{machine:this.mapped.machineColliderIdSet,environment:this.mapped.environmentColliderIdSet}:undefined),before);
          reads.push(readback);before=readback.bodiesEnd;
        }
        if(this.tick===this.settlingTicks-SIM_CONTROL_EVERY_TICKS)this.tracker.resetForSettlingWindow();
        const tick=this.tick;
        if(tick>=this.settlingTicks){
          this.phase='COMPETITION';this.tick=0;
          this.worldAudit=initialWorldWorkAudit(this.reader,this.mapped,this.acceleration);
        }
        return {phase,tick,committed:true,reason:null,steps,readback:reads.at(-1)!,...readbacks()};
      }
      // A rejected outer tick must not publish control state or contact latches
      // from an uncommitted control evaluation. Retries themselves reuse the
      // one already evaluated command set.
      const mayUpdateControl=this.tick%SIM_CONTROL_EVERY_TICKS===0||!this.battery.powerAvailable||this.battery.remainingJ<COMPUTER_POWER_W*DRIVE_TICK_DT;
      const preControl=mayUpdateControl?{state:this.controller.snapshot(),commands:new Map(this.commands),
        contacts:this.tracker.takeCheckpoint(),evaluation:this.lastEvaluationTick,flags:this.lastFlags,counts:{...this.diagnosticCounts}}:null;
      const restoreControl=()=>{
        if(!preControl)return;
        this.controller.restoreSnapshot(preControl.state);this.commands=preControl.commands;
        this.tracker.restoreCheckpoint(preControl.contacts);
        this.lastEvaluationTick=preControl.evaluation;this.lastFlags=preControl.flags;
        Object.assign(this.diagnosticCounts,preControl.counts);
      };
      if(preControl)rollbackOnError=restoreControl;
      const reservation=reserveComputerEnergyForOuterTick(this.battery,DRIVE_TICK_DT);
      if(!reservation.powerAvailable){this.commands.clear();this.tracker.clearControlLatches();}
      else if(this.tick%SIM_CONTROL_EVERY_TICKS===0){
        if(this.manual)this.commands=new Map(this.manualCommands);
        else{
          const out=this.controller.step(this.tick,true,this.sampleSensors());
          this.lastEvaluationTick=this.tick;
          this.lastFlags=([...out.diagnostics]).sort();
          for(const flag of this.lastFlags)this.diagnosticCounts[flag]++;
          this.commands=new Map(this.mapped.actuators.map(a=>{
            const brake=out.brakeOutputs.get(a.actuatorId)??0,drive=out.driveOutputs.get(a.actuatorId)??0;
            const command:PassiveBrakeCommandLike={mode:brake>0?'brake':drive!==0?'drive':'neutral',drive:brake>0?0:drive,brake};
            return [a.actuatorId,command];
          }));
        }
        this.tracker.clearControlLatches();
      }
      if(!this.worldAudit){restoreControl();return fail('SIM_NUMERICAL_FAILURE');}
      const oldEnergy=this.battery.cumulativeEnergyJ;
      const baseDt=this.dt;
      const cp=this.adaptiveRefine?this.adapter.captureV14Refinement():null;
      const saved=cp?{battery:this.battery,electrical:this.electricalAudit,world:this.worldAudit,maxBattery:this.maxBatteryExcess,maxGear:this.maxGearExcess,maxRun:this.maxRunResidual,maxAngular:this.maxAngularSpeed,actual:this.actual,currents:new Map(this.currents),contacts:this.tracker.takeCheckpoint(),ccd:[...this.ccdEnabled],brakes:[...this.brakeCache],external:this.activeExternalContactCount,prefSteps:this.preferredSteps}:null;
      const restore=()=>{
        if(!cp||!saved)throw Error('missing checkpoint');
        this.adapter.setV14RefinementDt(baseDt);this.dt=baseDt;
        cp();this.reader.invalidate();
        this.battery=saved.battery;this.electricalAudit=saved.electrical;this.worldAudit=saved.world;
        this.maxBatteryExcess=saved.maxBattery;this.maxGearExcess=saved.maxGear;this.maxRunResidual=saved.maxRun;this.maxAngularSpeed=saved.maxAngular;this.actual=saved.actual;this.currents=new Map(saved.currents);
        this.tracker.restoreCheckpoint(saved.contacts);this.tracker.beginOuterTick();
        this.ccdEnabled.clear();for(const [id,v] of saved.ccd)this.ccdEnabled.set(id,v);
        this.brakeCache.clear();for(const [id,v] of saved.brakes)this.brakeCache.set(id,v);
        this.activeExternalContactCount=saved.external;this.preferredSteps=saved.prefSteps;
        reads.length=0;before=this.readRuleBodies();steps=0;
      };
      if(cp)rollbackOnError=()=>{restore();restoreControl();};
      let lastFailure:{reason:V14StopReason;detail:string}|null=null;
      const counts=this.adaptiveRefine?(this.preferredSteps===8?[8,16]:this.preferredSteps===4?[4,8,16]:[2,4,8,16]):[this.physicsStepsPerTick];
      // OPEN permits two final halvings for impulsive contact or work reversal.
      // Identical checkpoint, commands, outer-tick sum and cumulative limits.
      if(this.extendedRefine)counts.push(32,64);
      let acceptedSteps:number=this.physicsStepsPerTick,acceptedResidual=0;
      for(let ci=0;ci<counts.length;ci++){
        const n=counts[ci]!;
        if(ci>0){restore();this.refinementAttempts++;}
        this.dt=DRIVE_TICK_DT/n;
        if(this.adaptiveRefine)this.adapter.setV14RefinementDt(this.dt);
        let tickResidual=0,tickBatteryExcess=0,tickGearExcess=0;
        lastFailure=null;
        for(let sub=0;sub<n;sub++){
          this.updateCcd();
          const out=stepV14PhysicsTick({adapter:this.adapter,deferRejectedContacts:this.adaptiveRefine,dt:this.dt,futureComputerReserveJ:reservation.powerAvailable?COMPUTER_POWER_W*this.dt*(n-sub-1):0,readback:this.reader,acceleration:this.acceleration,externalContactsOnly:this.externalContactsOnly,mapped:this.mapped,commands:this.commands,battery:this.battery,
            electricalAudit:this.electricalAudit,worldAudit:this.worldAudit!,limits:this.limits,
            bearingResistanceNm:BEARING_RESISTANCE_MAX_NM,passiveBrakeCache:this.brakeCache,contactSpeedUncertaintyRadS:this.contactSpeedUncertaintyRadS});
          steps+=out.steps;
          tickResidual+=out.positiveTickResidualJ;
          this.worldAudit={...out.worldAudit,maxPositiveTickResidualJ:Math.max(out.worldAudit.maxPositiveTickResidualJ,tickResidual)};
          this.maxRunResidual=Math.max(this.maxRunResidual,out.positiveRunResidualJ);
          this.maxAngularSpeed=Math.max(this.maxAngularSpeed,out.maxBodyAngularSpeedRadS);
          if(out.settlement){
            this.electricalAudit=out.settlement.audit;
            tickBatteryExcess+=out.settlement.tickBatteryExcessJ;tickGearExcess+=out.settlement.tickGearExcessJ;
            this.maxBatteryExcess=Math.max(this.maxBatteryExcess,tickBatteryExcess);this.maxGearExcess=Math.max(this.maxGearExcess,tickGearExcess);
          }
          if(out.reason!=='OK'||out.settlement?.ledger==null||tickResidual>this.limits.maxPositiveTickResidualJ||tickBatteryExcess>this.limits.electrical.perTickJ||tickGearExcess>this.limits.electrical.perTickJ){
            const reason=out.reason==='SIM_NUMERICAL_FAILURE'?'SIM_NUMERICAL_FAILURE':'SIM_ENERGY_ANOMALY';
            // Energy retries discard the prior attempt. Serialize only a terminal rejection.
            const terminal=reason==='SIM_NUMERICAL_FAILURE'||ci===counts.length-1;
            const detail=terminal?JSON.stringify({n,sub,violations:out.settlement?.violations,positiveTickResidualJ:tickResidual,
              positiveRunResidualJ:out.positiveRunResidualJ,maxBodyAngularSpeedRadS:out.maxBodyAngularSpeedRadS,actual:out.settlement?.actual}):'';
            lastFailure={reason,detail};
            break;
          }
          this.battery=out.settlement.ledger;this.actual=out.settlement.actual;
          if(this.currents.size!==this.actual.length)this.currents.clear();for(let ai=0;ai<this.actual.length;ai++){const a=this.actual[ai]!;this.currents.set(a.actuatorId,a.currentA);}
          const readback=this.recordContacts(out.contacts,before);reads.push(readback);before=readback.bodiesEnd;
        }
        if(!lastFailure){acceptedSteps=n;acceptedResidual=tickResidual;if(ci>0)this.refinementAccepted++;break;}
        // Non-finite state, thrown engine calls, and other numerical failures
        // are not evidence that a smaller dt is safe. Retry energy rejection only.
        if(lastFailure.reason==='SIM_NUMERICAL_FAILURE')break;
      }
      if(this.adaptiveRefine)this.adapter.setV14RefinementDt(baseDt);this.dt=baseDt;
      if(lastFailure){if(rollbackOnError){rollbackOnError();rollbackOnError=undefined;}return fail(lastFailure.reason,lastFailure.detail);}
      if(this.adaptiveRefine){if(acceptedSteps>=8)this.preferredSteps=acceptedResidual<=0.06?2:8;else if(acceptedSteps===4)this.preferredSteps=acceptedResidual<=0.06?2:4;else this.preferredSteps=2;}
      this.settlements++;
      this.busPower=(this.battery.cumulativeEnergyJ-oldEnergy)/DRIVE_TICK_DT;
      this.tick++;
      if(!this.battery.powerAvailable)this.tracker.clearControlLatches();
      if(this.tick>=this.maxTicks)this.stopped='TIME_LIMIT';
      rollbackOnError=undefined;
      return {phase,tick:this.tick,committed:true,reason:this.stopped,steps,readback:reads.at(-1)!,...readbacks()};
    }catch(err){
      let detail=err instanceof Error?err.message:String(err);
      if(rollbackOnError)try{rollbackOnError();}catch(restoreError){detail+='; rollback failed: '+String(restoreError);}
      this.reader.invalidate();return fail('SIM_NUMERICAL_FAILURE',detail);
    }
    finally{this.adapter.drainContactEvents();}
  }
  dispose():void{if(!this.disposed){this.disposed=true;this.reader.invalidate();this.adapter.dispose();}}
}
