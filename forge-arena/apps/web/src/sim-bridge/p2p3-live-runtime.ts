/** Real P2/P3 Worker transport. No scripted motion or synthetic physical telemetry. */
import {
  PROTOCOL_VERSION, resolveCourseForRun, parseAndVerifyReplay, decodeReplayChunk,
  interpolateSnapshots, type ReplayJointMapEntry, type MainToWorkerMessage, type WorkerToMainMessage,
  type P3ControlMessage, type P3RunMessage,
} from '@forge-arena/web-worker';
import { quatNormalize, type ReadonlyVec3, type ReadonlyQuat } from '@forge-arena/math';
import { decodeReplayV2, type DecodedReplayV2 } from '@forge-arena/render/interpolation';
import {
  type SimRuntimePort, type SimRunRequest, type SimRunCallbacks, type SimRunHandle,
  type SimRunCompletion, type SimRunResult, type ManualActuatorChannelCommand, type ManualActuatorInput,
} from './sim-runtime-port';

type BodyPose = { readonly position: ReadonlyVec3; readonly quaternion: ReadonlyQuat };

function axisFrame(axis: ReadonlyVec3): ReadonlyQuat {
  return axis[0] <= -1 + 1e-12 ? [0,1,0,0] : quatNormalize([0,-axis[2],axis[1],1+axis[0]]);
}

/** Decode canonical P3 bytes without changing their hash, retaining all actual snapshot poses. */
export function decodePhysicalReplay(bytes: Uint8Array): DecodedReplayV2 {
  const parsed = parseAndVerifyReplay(bytes);
  if (!parsed.ok) throw new Error(parsed.error.code + ': ' + parsed.error.message);
  const index = parsed.index, h = index.header;
  if (!h.rawMachineHash || !h.machineHash || !h.runId || h.bodyMap.some(b => !b.bodyId || typeof b.isRoot !== 'boolean')) {
    throw new Error('Canonical replay lacks real machine identity metadata');
  }
  if (h.bodyMap.length !== h.bodyCount || new Set(h.bodyMap.map(b=>b.bodyIndex)).size !== h.bodyCount || h.bodyMap.filter(b=>b.isRoot).length !== 1) throw new Error('Invalid physical replay body map');
  if (index.seekTable.reduce((n,s)=>n+s.rawLength,0) > 64*1024*1024) throw new Error('Replay decoded size exceeds 64 MiB');
  const snapshots = index.seekTable.flatMap((_,chunk) => decodeReplayChunk(bytes,index,chunk).map((s,i)=>({
    tick:s.tick, isKeyframe:i===0, poses:s.posesF32, continuousJointAngles:s.continuousAnglesF64,
  })));
  return {
    metadata: {
      formatVersion:2,runId:h.runId, rawMachineHash:h.rawMachineHash,machineHash:h.machineHash,
      physicsHash:h.physicsHash,simCoreHash:h.simCoreHash,rulesetHash:h.rulesetHash,catalogHash:h.catalogHash,
      engineHash:h.engineHash,courseHash:h.courseHash,dtNumerator:1,dtDenominator:h.simTickRateHz??120,
      snapshotHz:h.snapshotRateHz??30,bodyCount:h.bodyCount,continuousJointCount:h.continuousJointCount,
      bodyMap:h.bodyMap.map(b=>({bodyIndex:b.bodyIndex,bodyId:b.bodyId!,isRoot:b.isRoot!,partIds:b.parts.map(p=>p.partId),
        parts:b.parts.map(p=>({partId:p.partId,localPosition:p.localPos,localRotation:p.localQuat,isS1Attachment:p.auxiliaryShape}))})),
      jointMap:h.jointMap.map(j=>({jointId:j.jointId,kind:j.jointKind==='slider'?'slider':j.jointKind==='limitedHinge'?'limited_hinge':'continuous_hinge',
        parentBodyIndex:j.parentBodyIndex,childBodyIndex:j.childBodyIndex,continuousJointIndex:j.jointIndex,directionSign:j.angleSign??1,
        anchorParent:j.anchorA,axisParent:j.axisA,anchorChild:j.anchorB,axisChild:j.axisB})),
      truncated:h.truncated,lastTick:h.lastRecordedTick??0,totalSnapshots:snapshots.length,
    },
    seekTable:index.seekTable.map(s=>({...s,compressionId:s.codecId})),snapshots,replayHash:index.replayHash,
    byteLength:bytes.byteLength,truncated:h.truncated,lastTick:h.lastRecordedTick??0,
  };
}

export function sampleReplayBodyPoses(replay: DecodedReplayV2, tick: number): readonly BodyPose[] | null {
  const frames = replay.snapshots;
  if (!frames.length || tick > replay.lastTick) return null;
  let lo=0,hi=frames.length-1;
  while(lo<hi){const m=Math.floor((lo+hi+1)/2);if(frames[m]!.tick<=tick)lo=m;else hi=m-1;}
  const a=frames[lo]!,b=frames[Math.min(lo+1,frames.length-1)]!;
  const jointMap: ReplayJointMapEntry[] = replay.metadata.jointMap.map((j,i)=>({
    jointId:j.jointId,jointIndex:j.continuousJointIndex,parentBodyIndex:j.parentBodyIndex,childBodyIndex:j.childBodyIndex,
    anchorA:j.anchorParent,anchorB:j.anchorChild,axisA:j.axisParent,axisB:j.axisChild,
    bindFrameA:axisFrame(j.axisParent),bindFrameB:axisFrame(j.axisChild),treeOrder:i,angleSign:j.directionSign,
    jointKind:j.kind==='slider'?'slider':j.kind==='limited_hinge'?'limitedHinge':'continuous',
  }));
  const span=b.tick-a.tick;
  const alpha=span>0&&span<=12?Math.max(0,Math.min(1,(tick-a.tick)/span)):0;
  const poses=interpolateSnapshots({tick:a.tick,posesF32:a.poses,continuousAnglesF64:a.continuousJointAngles},
    {tick:b.tick,posesF32:b.poses,continuousAnglesF64:b.continuousJointAngles},alpha,jointMap).posesF32;
  return Array.from({length:replay.metadata.bodyCount},(_,i)=>({
    position:[poses[i*7]!,poses[i*7+1]!,poses[i*7+2]!] as const,
    quaternion:[poses[i*7+3]!,poses[i*7+4]!,poses[i*7+5]!,poses[i*7+6]!] as const,
  }));
}

export class LiveP2P3Runtime implements SimRuntimePort {
  readonly runtimeMode = 'LIVE_P2P3_WORKER' as const;
  // Connection is implemented; independent all-phase acceptance remains a separate gate.
  readonly p2p3IntegrationGate = 'NOT_RUN' as const;
  private epoch=0;
  parseReplay(bytes: Uint8Array): DecodedReplayV2 {
    const magic = new TextDecoder().decode(bytes.subarray(0,8));
    return magic === 'FRGRPL2\0' ? decodeReplayV2(bytes) : decodePhysicalReplay(bytes);
  }
  runMachine(req: SimRunRequest, callbacks: SimRunCallbacks): SimRunHandle {
    const epoch=++this.epoch;
    const worker = new Worker(new URL('../../../web-worker/src/worker.ts',import.meta.url),{type:'module'});
    let resolve!: (value:SimRunCompletion)=>void, reject!: (error:Error)=>void;
    const finished=new Promise<SimRunCompletion>((res,rej)=>{resolve=res;reject=rej;});
    let settled=false, started=false, paused=false, pendingSteps=0;
    let commands:Record<string,ManualActuatorChannelCommand>={...(req.manualControls??{})};
    const envelope={protocolVersion:PROTOCOL_VERSION,workerEpoch:epoch,runId:req.runId};
    const send=(msg:MainToWorkerMessage,transfer:Transferable[]=[])=>{if(!settled)worker.postMessage(msg,transfer);};
    const control=(action:P3ControlMessage['action'],extra:Partial<P3ControlMessage>={})=>send({...envelope,type:'p3_control',action,...extra});
    const fail=(code:string,message:string)=>{
      if(settled)return;settled=true;worker.terminate();reject(new Error(message));callbacks.onError?.({code,message});
    };
    const syncManual=()=>{if(started&&req.mode==='lab-manual')control('manual',{controls:commands});};
    const handle:SimRunHandle={
      runId:req.runId,runtimeMode:this.runtimeMode,p2p3IntegrationGate:this.p2p3IntegrationGate,finished,
      pause:()=>{paused=true;pendingSteps=0;if(started)control('pause');},
      resume:()=>{paused=false;pendingSteps=0;if(started)control('resume');},
      step:(ticks=1)=>{if(!Number.isInteger(ticks)||ticks<1)return;paused=true;if(started)control('step',{ticks});else pendingSteps+=ticks;},
      abort:(reason='HOST_ABORT')=>{if(!started)fail('HOST_ABORT',reason);else send({...envelope,type:'abort'});},
      recycleBuffer:(ref)=>send({...envelope,type:'recycleBuffer',poolGeneration:ref.poolGeneration,bufferId:ref.bufferId,byteLength:ref.byteLength,buffer:ref.buffer},[ref.buffer]),
      setManualControl:(id,command,brake)=>{commands={...commands,[id]:{command:brake?0:Math.max(-1,Math.min(1,command)),brake}};syncManual();},
      setManualInput:(input:ManualActuatorInput)=>{
        if(input.channels)commands={...commands,...input.channels};
        for(const id of new Set([...Object.keys(input.drives??{}),...Object.keys(input.brakes??{})])){
          const brake=Boolean(input.brakes?.[id]);commands[id]={command:brake?0:Math.max(-1,Math.min(1,input.drives?.[id]??0)),brake};
        }
        syncManual();
      },
    };
    worker.addEventListener('error',e=>fail('WORKER_ERROR',e.message));
    worker.addEventListener('messageerror',()=>fail('WORKER_MESSAGE_ERROR','Could not decode worker message'));
    worker.addEventListener('message',(ev:MessageEvent<WorkerToMainMessage>)=>{
      if(settled||ev.data.workerEpoch!==epoch)return;
      const msg=ev.data;
      if(msg.type==='ready'){
        try{
          if(!req.machineJson)throw new Error('Real run requires original validated machine JSON');
          const course=resolveCourseForRun(req.courseId,req.courseSeed);
          const request:P3RunMessage={...envelope,type:'p3_run',course:course.course,courseHash:course.courseHash,
            machineJsonBytes:req.machineJson,hashes:{...req.hashes},stream:true,realtimePace:req.realtimePace,
            playbackSpeed:req.playbackSpeed,recordReplay:req.recordReplay!==false,recordTelemetry:false,
            ...(course.course.kind==='lab'&&req.durationS!==undefined?{maxCompetitionTicks:Math.min(course.course.limits.maxRunTicks,Math.round(req.durationS*120))}:{}),
            ...(req.mode==='lab-manual'?{manualControls:commands}:{}),
          };
          started=true;send(request);
          if(paused){control('pause');if(pendingSteps>0)control('step',{ticks:pendingSteps});}
        }catch(err){fail('INVALID_INPUT',err instanceof Error?err.message:String(err));}
        return;
      }
      if(msg.type==='error'&&(msg.runId===req.runId||msg.runId===null&&!started)){fail(msg.code,msg.message);return;}
      if(msg.runId!==req.runId)return;
      if(msg.type==='snapshot'){
        if(callbacks.onSnapshot)callbacks.onSnapshot(msg);
        else handle.recycleBuffer({...msg,byteLength:msg.buffer.byteLength});
        return;
      }
      if(msg.type==='p3_telemetry'){
        const t=msg.telemetry,p=t.physicalTelemetry;
        if(!p){fail('MISSING_PHYSICS_TELEMETRY','Real worker returned no physical telemetry');return;}
        callbacks.onTelemetry?.({
          tick:t.tick,progress:t.progress,speedMps:t.speedMps,bodyUpDot:t.bodyUpDot,
          batterySoc:p.batterySoc,batteryPowerW:p.batteryPowerW,motorCurrentA:p.motorCurrentA,motorTorqueNm:p.motorTorqueNm,
          airborneS:t.airborneSubsteps/240,landingRelVelMps:t.landingPreRelSpeedMps,landingImpulseNs:t.landingImpulseNs,
          solverTrials:t.solverTrialCount,contactCount:p.contactCount,batteryRemainingJ:t.batteryRemainingJ,
          contactAnomalies:t.contactAnomalies,constraintAnomalies:t.constraintAnomalies,confirmedGateIndex:t.confirmedGateIndex,
          sensorValues:p.sensorValues,labMetrics:t.labMetrics,
        });
        return;
      }
      if(msg.type==='p3_run_result'){
        if(!msg.result||!msg.physicsIntegrationStatus.p2Connected||!msg.result.officialPhysicsConnected){fail('REAL_RUN_FAILED',msg.error??'Worker did not execute real physics');return;}
        const result:SimRunResult={...msg.result,runtimeMode:this.runtimeMode,p2p3IntegrationGate:this.p2p3IntegrationGate,replayTruncated:msg.result.replayStatus?.truncated};
        settled=true;worker.terminate();const completion={result,replayBytes:msg.replayBytes};resolve(completion);callbacks.onComplete?.(result,msg.replayBytes);
      }
    });
    send({type:'init',protocolVersion:PROTOCOL_VERSION,workerEpoch:epoch,runId:null});
    return handle;
  }
}
