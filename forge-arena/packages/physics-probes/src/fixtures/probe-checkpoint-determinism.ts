import {
  DEFAULT_P0_WORLD_CONFIG,
  RapierPhysicsAdapter,
  type GateOutcome,
  type PhysicsWorldConfig,
} from '@forge-arena/physics-rapier';
import { boxInertia, cylinderXInertia, quatIdentity } from '@forge-arena/math';

const SUBSTEP_DT = 1 / 240;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function buildDeterminismWorld(config?: Partial<PhysicsWorldConfig>): RapierPhysicsAdapter {
  const adapter = new RapierPhysicsAdapter({
    ...DEFAULT_P0_WORLD_CONFIG,
    ...config,
  });

  // Static ground + thin wall for contact & CCD
  adapter.createBody({
    id: 'ground',
    kind: 'fixed',
    pose: { p: [0, -0.1, 0], q: quatIdentity() },
  });
  adapter.createCollider({
    id: 'ground_col',
    bodyId: 'ground',
    shape: { kind: 'box', halfExtents: [5, 0.1, 5] },
    materialFrictionMu: 0.85,
    enableCollisionEvents: true,
    enableContactForceEvents: true,
    contactForceEventThreshold: 0,
  });

  adapter.createBody({
    id: 'wall',
    kind: 'fixed',
    pose: { p: [0, 0.5, -1.2], q: quatIdentity() },
  });
  adapter.createCollider({
    id: 'wall_col',
    bodyId: 'wall',
    shape: { kind: 'box', halfExtents: [2.0, 0.5, 0.01] },
    materialFrictionMu: 0.55,
    enableCollisionEvents: true,
    enableContactForceEvents: true,
    contactForceEventThreshold: 0,
  });

  // Chassis + 2 driven wheels (hinge joints)
  const chassisMass = 6.0;
  const chassisSize: readonly [number, number, number] = [0.3, 0.08, 0.5];
  const chassisI = boxInertia(chassisMass, chassisSize);
  adapter.createBody({
    id: 'chassis',
    kind: 'dynamic',
    pose: { p: [0, 0.25, 0], q: quatIdentity() },
    massProperties: {
      massKg: chassisMass,
      localCom: [0, 0, 0],
      principalInertia: [chassisI[0], chassisI[1], chassisI[2]],
      principalFrame: quatIdentity(),
    },
    canSleep: false,
  });
  adapter.createCollider({
    id: 'chassis_col',
    bodyId: 'chassis',
    shape: { kind: 'box', halfExtents: [0.15, 0.04, 0.25] },
    materialFrictionMu: 0.35,
    density: 0,
    enableCollisionEvents: true,
    enableContactForceEvents: true,
    contactForceEventThreshold: 0,
  });

  const wheelMass = 1.2;
  const wheelR = 0.14;
  const wheelW = 0.08;
  const wheelI = cylinderXInertia(wheelMass, wheelW, wheelR, 0);

  for (const side of ['L', 'R'] as const) {
    const xSign = side === 'R' ? 1 : -1;
    const bodyId = `wheel_${side}`;
    adapter.createBody({
      id: bodyId,
      kind: 'dynamic',
      pose: { p: [xSign * 0.22, 0.25, 0], q: quatIdentity() },
      massProperties: {
        massKg: wheelMass,
        localCom: [0, 0, 0],
        principalInertia: [wheelI[0], wheelI[1], wheelI[2]],
        principalFrame: quatIdentity(),
      },
      canSleep: false,
    });
    adapter.createCollider({
      id: `wheel_${side}_col`,
      bodyId,
      shape: { kind: 'cylinderX', halfLength: wheelW / 2, radius: wheelR },
      materialFrictionMu: 0.95,
      density: 0,
      enableCollisionEvents: true,
      enableContactForceEvents: true,
      contactForceEventThreshold: 0,
    });
    adapter.createJoint({
      id: `axle_${side}`,
      kind: 'hinge',
      bodyA: 'chassis',
      bodyB: bodyId,
      anchorA: [xSign * 0.18, 0, 0],
      anchorB: [-xSign * 0.04, 0, 0],
      axisA: [1, 0, 0],
      axisB: [1, 0, 0],
      limits: null,
      contactsEnabled: false,
    });
  }

  // High-speed CCD projectile heading toward thin wall at z = -1.2 (impact around tick 8)
  const ballMass = 0.2;
  const ballR = 0.03;
  const ballI = (2 / 5) * ballMass * ballR * ballR;
  adapter.createBody({
    id: 'ccd_ball',
    kind: 'dynamic',
    pose: { p: [0.6, 0.45, 0], q: quatIdentity() },
    linvel: [0, 0, -18.0],
    massProperties: {
      massKg: ballMass,
      localCom: [0, 0, 0],
      principalInertia: [ballI, ballI, ballI],
      principalFrame: quatIdentity(),
    },
    ccdEnabled: true,
    canSleep: false,
  });
  adapter.createCollider({
    id: 'ccd_ball_col',
    bodyId: 'ccd_ball',
    shape: { kind: 'sphere', radius: ballR },
    materialFrictionMu: 0.35,
    density: 0,
    enableCollisionEvents: true,
    enableContactForceEvents: true,
    contactForceEventThreshold: 0,
  });

  return adapter;
}

interface StepRunLog {
  readonly contactEventLog: string[];
  readonly contactForceEventLog: string[];
  readonly tickDigests: string[];
}

function stepScenarioTicks(
  adapter: RapierPhysicsAdapter,
  startTick: number,
  endTick: number,
  options?: {
    readonly driveTorqueX?: number;
    readonly recordTickDigests?: boolean;
  },
): StepRunLog {
  const driveTorqueX = options?.driveTorqueX ?? -2.5;
  const recordTickDigests = options?.recordTickDigests === true;
  const contactEventLog: string[] = [];
  const contactForceEventLog: string[] = [];
  const tickDigests: string[] = [];

  for (let tick = startTick; tick < endTick; tick++) {
    for (let sub = 0; sub < 2; sub++) {
      adapter.resetAllUserForcesAndTorques();
      adapter.applyEqualOppositeTorquePair('chassis', 'wheel_L', [driveTorqueX, 0, 0]);
      adapter.applyEqualOppositeTorquePair('chassis', 'wheel_R', [driveTorqueX, 0, 0]);
      adapter.step(SUBSTEP_DT);

      const events = adapter.drainContactEvents();
      for (const ev of events) {
        contactEventLog.push(`${tick}.${sub}:${ev.colliderA}:${ev.colliderB}:${ev.started ? 1 : 0}`);
      }

      const forceEvents = adapter.drainContactForceEvents();
      for (const fev of forceEvents) {
        contactForceEventLog.push(
          `${tick}.${sub}:${fev.colliderA}:${fev.colliderB}:${fev.totalForce[0]},${fev.totalForce[1]},${fev.totalForce[2]}:${fev.totalForceMagnitude}:${fev.maxForceMagnitude}`,
        );
      }
    }
    if (recordTickDigests) {
      tickDigests.push(adapter.computeStateDigestHex(1, tick + 1));
    }
  }
  return { contactEventLog, contactForceEventLog, tickDigests };
}

function logsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function runCheckpointDeterminismProbes(repeatCount = 10): GateOutcome[] {
  // --- 1. PROBE_CHECKPOINT_RESTORE ---
  const t0 = nowMs();
  const adapter = buildDeterminismWorld();
  let checkpointPass = false;
  let restoreIdentical = false;
  let ccdPreImpactIdentical = false;
  let contactEventsIdentical = false;
  let contactForceEventsIdentical = false;
  let rejectedTrialIsolated = false;
  let ccdIdentical = false;
  let handlesValid = false;
  let wasmDelta100RestoresBytes: number | null = null;
  let ckptByteLength = 0;
  let digestA = '';
  let digestB = '';
  let ckptDigestA = '';
  let ckptDigestB = '';
  let preImpactContactEventCount = 0;
  let steadyContactForceEventCount = 0;

  try {
    // === Point 1: Pre-CCD impact (tick 6; ccd_ball impacts wall around tick 8) ===
    stepScenarioTicks(adapter, 0, 6);
    const ckptPreCcd = adapter.createCheckpoint();

    // Run A across CCD impact (tick 6 -> 20) without restore
    const preRunA = stepScenarioTicks(adapter, 6, 20);
    const preDigestA = adapter.computeStateDigestHex(1, 20);
    const preEndCkptA = adapter.createCheckpoint();
    const preCkptDigestA = preEndCkptA.sha256Hex;
    const ccdPreStateA = adapter.getBodyState('ccd_ball');
    adapter.disposeCheckpoint(preEndCkptA);

    // Spec 6.2.4 contamination probe: 3 rejected trials with altered torques + contacts, then restore
    const rejectedTorques = [-8.0, 5.0, -12.0];
    let isolationOk = true;
    for (const badTorque of rejectedTorques) {
      adapter.restoreCheckpoint(ckptPreCcd);
      // Step 4 ticks (crosses CCD impact & generates contact events), intentionally NOT draining before restore
      for (let t = 6; t < 10; t++) {
        for (let sub = 0; sub < 2; sub++) {
          adapter.resetAllUserForcesAndTorques();
          adapter.applyEqualOppositeTorquePair('chassis', 'wheel_L', [badTorque, 0, 0]);
          adapter.applyEqualOppositeTorquePair('chassis', 'wheel_R', [badTorque, 0, 0]);
          adapter.step(SUBSTEP_DT);
        }
      }
      adapter.restoreCheckpoint(ckptPreCcd);
      // EventQueue must be completely cleared on restore (zero leaked events from rejected trial)
      const leakedCol = adapter.drainContactEvents();
      const leakedForce = adapter.drainContactForceEvents();
      if (leakedCol.length !== 0 || leakedForce.length !== 0) {
        isolationOk = false;
      }
    }
    rejectedTrialIsolated = isolationOk;

    // Run B across CCD impact (tick 6 -> 20) from restored pre-CCD checkpoint
    const preRunB = stepScenarioTicks(adapter, 6, 20);
    const preDigestB = adapter.computeStateDigestHex(1, 20);
    const preEndCkptB = adapter.createCheckpoint();
    const preCkptDigestB = preEndCkptB.sha256Hex;
    const ccdPreStateB = adapter.getBodyState('ccd_ball');
    adapter.disposeCheckpoint(preEndCkptB);
    adapter.disposeCheckpoint(ckptPreCcd);

    preImpactContactEventCount = preRunA.contactEventLog.length;
    const ccdNoTunnel = ccdPreStateA.pose.p[2] > -1.2 && ccdPreStateB.pose.p[2] > -1.2;
    ccdPreImpactIdentical =
      preDigestA === preDigestB &&
      preCkptDigestA === preCkptDigestB &&
      logsEqual(preRunA.contactEventLog, preRunB.contactEventLog) &&
      logsEqual(preRunA.contactForceEventLog, preRunB.contactForceEventLog) &&
      ccdNoTunnel;

    // === Point 2: Steady warm-start contact regime (tick 60 -> 120) ===
    stepScenarioTicks(adapter, 20, 60);
    const ckpt = adapter.createCheckpoint();
    ckptByteLength = ckpt.byteLength;

    // Run A: tick 60 -> 120 without restore
    const runA = stepScenarioTicks(adapter, 60, 120);
    digestA = adapter.computeStateDigestHex(1, 120);
    const endCkptA = adapter.createCheckpoint();
    ckptDigestA = endCkptA.sha256Hex;
    const ccdStateA = adapter.getBodyState('ccd_ball');
    adapter.disposeCheckpoint(endCkptA);

    // Restore back to tick 60, verify handles, re-run tick 60 -> 120 (Run B)
    adapter.restoreCheckpoint(ckpt);
    const mapAfterRestore = adapter.getHandleMapping();
    handlesValid =
      mapAfterRestore.bodies.length === 6 &&
      mapAfterRestore.colliders.length === 6 &&
      mapAfterRestore.joints.length === 2;

    const runB = stepScenarioTicks(adapter, 60, 120);
    digestB = adapter.computeStateDigestHex(1, 120);
    const endCkptB = adapter.createCheckpoint();
    ckptDigestB = endCkptB.sha256Hex;
    const ccdStateB = adapter.getBodyState('ccd_ball');
    adapter.disposeCheckpoint(endCkptB);

    steadyContactForceEventCount = runA.contactForceEventLog.length;
    restoreIdentical = digestA === digestB && ckptDigestA === ckptDigestB;
    contactEventsIdentical =
      logsEqual(preRunA.contactEventLog, preRunB.contactEventLog) &&
      logsEqual(runA.contactEventLog, runB.contactEventLog);
    contactForceEventsIdentical =
      logsEqual(preRunA.contactForceEventLog, preRunB.contactForceEventLog) &&
      logsEqual(runA.contactForceEventLog, runB.contactForceEventLog) &&
      steadyContactForceEventCount > 0;
    ccdIdentical =
      ccdPreImpactIdentical &&
      ccdStateA.pose.p[0] === ccdStateB.pose.p[0] &&
      ccdStateA.pose.p[1] === ccdStateB.pose.p[1] &&
      ccdStateA.pose.p[2] === ccdStateB.pose.p[2] &&
      ccdStateA.linvel[2] === ccdStateB.linvel[2];

    // 100 consecutive restores leak check
    const memBefore = adapter.getMemoryMetrics().wasmLinearMemoryBytes;
    for (let i = 0; i < 100; i++) {
      adapter.restoreCheckpoint(ckpt);
      adapter.step(SUBSTEP_DT);
    }
    const memAfter = adapter.getMemoryMetrics().wasmLinearMemoryBytes;
    if (memBefore !== null && memAfter !== null) {
      wasmDelta100RestoresBytes = memAfter - memBefore;
    }

    adapter.disposeCheckpoint(ckpt);
    const noExcessiveLeak =
      wasmDelta100RestoresBytes === null || wasmDelta100RestoresBytes <= 16 * 1024 * 1024;
    checkpointPass =
      handlesValid &&
      restoreIdentical &&
      ccdPreImpactIdentical &&
      rejectedTrialIsolated &&
      contactEventsIdentical &&
      contactForceEventsIdentical &&
      ccdIdentical &&
      noExcessiveLeak;
  } finally {
    adapter.dispose();
  }

  const probeCheckpoint: GateOutcome = {
    id: 'PROBE_CHECKPOINT_RESTORE',
    name: '2.1 Checkpoint/Restore Handle, Warm-Start, Contact/Force Events & CCD Bit-Exactness',
    category: 'determinism',
    status: checkpointPass ? 'PASS' : 'FAIL',
    durationMs: nowMs() - t0,
    metrics: {
      handlesValid,
      restoreStateDigestIdentical: digestA === digestB,
      restoreCheckpointDigestIdentical: ckptDigestA === ckptDigestB,
      ccdPreImpactIdentical,
      rejectedTrialIsolated,
      contactEventsIdentical,
      contactForceEventsIdentical,
      preImpactContactEventCount,
      steadyContactForceEventCount,
      ccdIdentical,
      checkpointByteLength: ckptByteLength,
      wasmDelta100RestoresBytes,
      stateDigestA: digestA,
      stateDigestB: digestB,
    },
    notes: checkpointPass
      ? `2-point restore (pre-CCD tick 6 + steady tick 60) bit-exact after 3 rejected trials; contact=${preImpactContactEventCount} pre-impact, forceEvents=${steadyContactForceEventCount} steady; 100x restore wasmDelta=${wasmDelta100RestoresBytes ?? 'n/a'}B.`
      : `Checkpoint/restore mismatch: handles=${handlesValid}, preCCD=${ccdPreImpactIdentical}, rejectedIsolated=${rejectedTrialIsolated}, steady=${restoreIdentical}, colEvents=${contactEventsIdentical}, forceEvents=${contactForceEventsIdentical}.`,
  };

  // --- 2. CF01_DETERMINISM_10X (all commit ticks 1..120 verified) ---
  const t1 = nowMs();
  const totalTicks = 120;
  let baselineTickDigests: string[] = [];
  let baselineFinalCkptDigest = '';
  let firstDivergenceRun: number | null = null;
  let firstDivergenceTick: number | null = null;
  let completedRuns = 0;

  for (let run = 0; run < repeatCount; run++) {
    const w = buildDeterminismWorld();
    try {
      const runLog = stepScenarioTicks(w, 0, totalTicks, { recordTickDigests: true });
      const ck = w.createCheckpoint();
      const cd = ck.sha256Hex;
      w.disposeCheckpoint(ck);
      completedRuns += 1;

      if (run === 0) {
        baselineTickDigests = runLog.tickDigests;
        baselineFinalCkptDigest = cd;
      } else if (firstDivergenceRun === null) {
        for (let t = 0; t < totalTicks; t++) {
          if (runLog.tickDigests[t] !== baselineTickDigests[t]) {
            firstDivergenceRun = run;
            firstDivergenceTick = t + 1;
            break;
          }
        }
        if (firstDivergenceRun === null && cd !== baselineFinalCkptDigest) {
          firstDivergenceRun = run;
          firstDivergenceTick = totalTicks;
        }
      }
    } finally {
      w.dispose();
    }
  }

  const finalStateDigest = baselineTickDigests[totalTicks - 1] ?? '';
  const allIdentical =
    firstDivergenceRun === null &&
    firstDivergenceTick === null &&
    completedRuns === repeatCount &&
    baselineTickDigests.length === totalTicks;

  const cf01: GateOutcome = {
    id: 'CF01_DETERMINISM_10X',
    name: `CF01 Same-Environment Determinism (${repeatCount}x Repeat, All ${totalTicks} Commit Ticks Bit-Exact)`,
    category: 'determinism',
    status: allIdentical ? 'PASS' : 'FAIL',
    durationMs: nowMs() - t1,
    metrics: {
      repeatCount,
      ticksVerified: totalTicks,
      allIdentical,
      firstDivergenceRun,
      firstDivergenceTick,
      stateDigest: finalStateDigest,
      checkpointDigest: baselineFinalCkptDigest,
    },
    notes: allIdentical
      ? `${repeatCount}x repeat bit-exact across all ${totalTicks} commit ticks (final stateDigest=${finalStateDigest.slice(0, 12)}..., ckpt=${baselineFinalCkptDigest.slice(0, 12)}...).`
      : `Divergence detected at run=${firstDivergenceRun}, tick=${firstDivergenceTick} of ${totalTicks}.`,
  };

  return [probeCheckpoint, cf01];
}
