/** Real Rapier adapter for P3 rules. Fixture and physical results remain distinct. */
import { validateAndAssembleMachine, type MachineIR } from '@forge-arena/assembly';
import { CATALOG_HASH } from '@forge-arena/catalog';
import { quatNormalize, type ReadonlyQuat, type ReadonlyVec3 } from '@forge-arena/math';
import { P0_WASM_SHA256 } from '@forge-arena/physics-rapier';
import { HeadlessSimulation, getSimCoreHash, type P2RuleCommittedState, type P2RuleSubstepReadback, type StateDigestHashes } from '@forge-arena/sim-core';
import type { ReplayBodyMapEntry, ReplayJointMapEntry } from '@forge-arena/replay';
import type { EvaluatorColliderSpec, P2PhysicsStepAdapter, SimulationPhase, SubstepOutcome } from '@forge-arena/telemetry';
import { bundleCourse, type CourseBundle } from '@forge-arena/tracks';
import { createP2CourseEnvironment, resolveCourseRulesetHash } from './p2p3-course-environment';
import type { LiveP3Context, P3RunMessage } from './p3-headless-handler';

function axisFrame(axis: ReadonlyVec3): ReadonlyQuat {
  return axis[0] <= -1 + 1e-12 ? [0, 1, 0, 0] : quatNormalize([0, -axis[2], axis[1], 1 + axis[0]]);
}

export class LiveP2PhysicsAdapter implements P2PhysicsStepAdapter {
  readonly backendId = 'P2_RAPIER_REAL' as const;
  readonly isRealPhysics = true;
  readonly engineHashHex = P0_WASM_SHA256;
  readonly simCoreHashHex = getSimCoreHash();
  readonly colliders: readonly EvaluatorColliderSpec[];
  readonly continuousJointIndices: readonly number[];
  readonly massKg: number;
  readonly costCr: number;
  readonly rootBodyIndex: number;
  readonly replayBodyMap: readonly ReplayBodyMapEntry[];
  readonly replayJointMap: readonly ReplayJointMapEntry[];
  private readonly sim: HeadlessSimulation;
  private readonly machineIds: ReadonlySet<string>;
  private readonly envIds: ReadonlySet<string>;
  private readonly stepIds: ReadonlySet<string>;
  private readonly colliderIds: readonly string[];

  constructor(ir: MachineIR, bundle: CourseBundle, hashes: Partial<StateDigestHashes>, manualControlMode = false) {
    const env = createP2CourseEnvironment(bundle);
    const colliders: EvaluatorColliderSpec[] = [];
    const colliderIds: string[] = [];
    for (let bodyIndex = 0; bodyIndex < ir.bodies.length; bodyIndex++) {
      const body = ir.bodies[bodyIndex]!;
      for (const c of body.colliders) {
        const shape: EvaluatorColliderSpec['shape'] = c.shape.kind === 'box'
          ? { kind: 'box', halfExtents: [c.shape.size[0] / 2, c.shape.size[1] / 2, c.shape.size[2] / 2] }
          : { kind: 'cylinderX', halfLength: c.shape.length / 2, radius: c.shape.radius };
        colliders.push({ colliderIndex: colliders.length, bodyIndex, localPosition: c.localPosition, localRotation: c.localRotation, shape });
        colliderIds.push(c.colliderId);
      }
    }
    this.colliders = colliders;
    this.colliderIds = colliderIds;
    this.machineIds = new Set(colliderIds);
    this.envIds = new Set(env.colliders.map((c) => c.id));
    this.stepIds = new Set(bundle.course.labMode === 'contact-step' ? bundle.course.obstacles.map((o) => o.id) : []);
    this.massKg = ir.metrics.totalMassKg;
    this.costCr = ir.metrics.totalCostCr;
    this.rootBodyIndex = ir.bodies.findIndex((b) => b.bodyId === ir.rootBodyId);
    if (this.rootBodyIndex < 0) throw new Error('Missing root body');
    this.continuousJointIndices = ir.movableJoints.flatMap((j, i) => j.kind === 'hinge' && j.limit === null ? [i] : []);
    this.replayBodyMap = ir.bodies.map((b, bodyIndex) => ({
      bodyIndex, rootPartId: b.isRoot ? ir.rootPartId : b.canonicalKey, bodyId: b.bodyId, isRoot: b.isRoot,
      parts: [
        ...b.parts.map((p) => ({ partId: p.partId, localPos: p.localPosition, localQuat: p.localRotation })),
        ...b.colliders.filter((c) => c.ownerKind !== 'part').map((c) => ({ partId: c.colliderId, localPos: c.localPosition, localQuat: c.localRotation, auxiliaryShape: true })),
      ],
    }));
    const bodyIndices = new Map(ir.bodies.map((b, i) => [b.bodyId, i]));
    const seen = new Set([this.rootBodyIndex]);
    const queue = [this.rootBodyIndex];
    const jointMap: ReplayJointMapEntry[] = [];
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const parent = queue[cursor]!;
      for (let i = 0; i < ir.movableJoints.length; i++) {
        const j = ir.movableJoints[i]!;
        const a = bodyIndices.get(j.bodyA)!;
        const b = bodyIndices.get(j.bodyB)!;
        if (a !== parent && b !== parent) continue;
        const forward = a === parent;
        const child = forward ? b : a;
        if (seen.has(child)) continue;
        seen.add(child);
        queue.push(child);
        const axisA = forward ? j.axisA : j.axisB;
        const axisB = forward ? j.axisB : j.axisA;
        const continuous = this.continuousJointIndices.indexOf(i);
        jointMap.push({
          jointIndex: continuous,
          jointId: j.jointId, parentBodyIndex: parent, childBodyIndex: child,
          anchorA: forward ? j.anchorA : j.anchorB, anchorB: forward ? j.anchorB : j.anchorA,
          axisA, axisB, bindFrameA: axisFrame(axisA), bindFrameB: axisFrame(axisB),
          treeOrder: jointMap.length, angleSign: forward ? 1 : -1,
          jointKind: continuous >= 0 ? 'continuous' : j.kind === 'slider' ? 'slider' : 'limitedHinge',
        });
      }
    }
    if (seen.size !== ir.bodies.length || jointMap.length !== ir.movableJoints.length) throw new Error('Invalid replay kinematic tree');
    this.replayJointMap = jointMap;
    this.sim = new HeadlessSimulation(ir, env, {
      settlingTicks: bundle.course.limits.settlingTicks,
      maxCompetitionTicks: bundle.course.limits.maxRunTicks,
      hashes: { ...hashes, engineHash: this.engineHashHex, simCoreHash: this.simCoreHashHex, courseHash: bundle.courseHash },
      captureRuleSubsteps: true,
      manualControlMode,
    });
  }

  setManualCommands(commands: Readonly<Record<string, { readonly command: number; readonly brake: boolean }>>) { this.sim.setManualCommands(commands); }
  getInitialBodies() { return this.sim.readRuleBodies(); }
  getInitialState() { return this.sim.readRuleCommittedState(); }
  getPhysicalTelemetry() {
    const t = this.sim.getTelemetry();
    return {
      batterySoc: t.batterySoc, batteryPowerW: t.totalBusPowerW,
      motorCurrentA: t.actuators.reduce((sum, v) => sum + Math.abs(v.actualCurrentA), 0),
      motorTorqueNm: t.actuators.reduce((sum, v) => sum + Math.abs(v.jointTorqueNm), 0),
      contactCount: t.activeExternalContactCount, sensorValues: this.sim.readRuleSensors(),
    };
  }
  private mapSubstep(readback: P2RuleSubstepReadback, committed: P2RuleCommittedState, final: boolean): SubstepOutcome {
    const external = readback.activeContacts.filter((c) => c.solverContactCount > 0 &&
      ((this.machineIds.has(c.colliderA) && this.envIds.has(c.colliderB)) || (this.machineIds.has(c.colliderB) && this.envIds.has(c.colliderA))));
    const now = new Set(external.flatMap((c) => [c.colliderA, c.colliderB]));
    return {
      bodiesStart: readback.bodiesStart, bodiesEnd: readback.bodiesEnd,
      jointsEnd: final ? committed.jointsEnd : readback.jointsEnd,
      powerEnd: final ? committed.powerEnd : readback.powerEnd,
      vmTag4Payload: committed.vmTag4Payload,
      contactsEnd: final ? committed.contactsEnd : committed.contactsEnd.map((c, i) => ({ latchedContact: c.latchedContact, contactNow: now.has(this.colliderIds[i]!) })),
      solverTrialCount: readback.solverTrialCount,
      contactAnomalies: external.filter((c) => !Number.isFinite(c.totalNormalImpulse) || !Number.isFinite(c.maxPenetrationM)).length,
      constraintAnomalies: 0,
      hasExternalContact: external.length > 0,
      touchedStepCollider: external.some((c) => this.stepIds.has(c.colliderA) || this.stepIds.has(c.colliderB)),
      landingPreRelSpeedMps: readback.landingPreRelSpeedMps, landingImpulseNs: readback.landingImpulseNs,
      numericalFailureReason: null, vmErrorReason: null,
    };
  }

  stepOuterTick(phase: SimulationPhase, tick: number): readonly [SubstepOutcome, SubstepOutcome] {
    if (this.sim.isTerminated() || this.sim.getPhase() !== (phase === 0 ? 'SETTLING' : 'COMPETITION') || this.sim.getTick() + 1 !== tick) {
      throw new Error('P2/P3 phase or tick mismatch');
    }
    const outcome = this.sim.stepOuterTick();
    const committed = this.sim.readRuleCommittedState();
    if (!outcome.committed || !outcome.substeps) {
      if (!outcome.terminated) throw new Error('Missing accepted P2 readback');
      const failed: SubstepOutcome = {
        bodiesStart: committed.bodies, bodiesEnd: committed.bodies, jointsEnd: committed.jointsEnd,
        powerEnd: committed.powerEnd, vmTag4Payload: committed.vmTag4Payload, contactsEnd: committed.contactsEnd,
        solverTrialCount: outcome.solverEvalCount, contactAnomalies: 0, constraintAnomalies: 0,
        hasExternalContact: committed.contactsEnd.some((c) => c.contactNow), touchedStepCollider: false,
        landingPreRelSpeedMps: null, landingImpulseNs: null,
        numericalFailureReason: outcome.reason === 'VM_ERROR' || outcome.reason === 'INVALID_DESIGN' ? null : 'P2 rejected outer tick: ' + outcome.reason,
        vmErrorReason: outcome.reason === 'VM_ERROR' ? 'P2 controller error' : null,
        invalidDesignReason: outcome.reason === 'INVALID_DESIGN' ? 'P2 settling rejected design' : null,
      };
      return [failed, { ...failed, solverTrialCount: 0 }];
    }
    const first = this.mapSubstep(outcome.substeps[0], committed, false);
    const second = this.mapSubstep(outcome.substeps[1], committed, true);
    return [first, outcome.reason === 'INVALID_DESIGN' ? { ...second, invalidDesignReason: 'P2 settling rejected design' } : second];
  }

  dispose(): void { this.sim.dispose(); }
}

export function createLiveP3Context(msg: P3RunMessage): LiveP3Context {
  if (typeof msg.machineJsonBytes !== 'string' && !(msg.machineJsonBytes instanceof Uint8Array)) {
    throw new Error('INVALID_INPUT: expected submitted machine JSON bytes');
  }
  const assembled = validateAndAssembleMachine(msg.machineJsonBytes);
  if (!assembled.ok) throw new Error('INVALID_INPUT: ' + (assembled.errors[0]?.message ?? 'machine validation failed'));
  const bundle = bundleCourse(msg.course);
  if (bundle.courseHash !== msg.courseHash) throw new Error('INVALID_INPUT: courseHash mismatch');
  const hashes = { ...assembled.hashes, rulesetHash: resolveCourseRulesetHash(bundle), catalogHash: CATALOG_HASH };
  for (const key of Object.keys(hashes) as (keyof typeof hashes)[]) {
    if (msg.hashes?.[key] !== undefined && msg.hashes[key] !== hashes[key]) throw new Error('INVALID_INPUT: mismatched ' + key);
  }
  if (msg.manualControls !== undefined && bundle.course.kind !== 'lab') throw new Error('INVALID_INPUT: manual control is LAB-only');
  const adapter = new LiveP2PhysicsAdapter(assembled.ir, bundle, hashes, msg.manualControls !== undefined);
  try {
    if (msg.manualControls !== undefined) adapter.setManualCommands(msg.manualControls);
    return { adapter, hashes, replayBodyMap: adapter.replayBodyMap, replayJointMap: adapter.replayJointMap };
  } catch (err) { adapter.dispose(); throw err; }
}
