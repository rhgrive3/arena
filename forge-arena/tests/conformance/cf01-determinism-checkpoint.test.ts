import nodeCrypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';
import p0PhysicsConfig from '../../rulesets/p0-physics-config.json';
import p0StateLayout from '../../docs/p0/state-layout-p0.json';
import {
  SHA256_TEST_VECTORS,
  bytesToHex,
  sha256Bytes,
  sha256Hex,
  sha256HexAsync,
  verifySha256SelfTest,
  verifySha256WebCryptoParity,
} from '../../packages/physics-probes/src/sha256.js';
import {
  BINARY_STATE_WRITER_MAX_CAPACITY,
  BinaryStateWriter,
  P0_ENGINE_WASM_HASH_HEX,
  P0_RULESET_HASH_HEX,
  STATE_DIGEST_MAGIC_BYTES,
  UNWRAP_ALIAS_THRESHOLD_RAD,
  UnwrappedAngleTracker,
  STATE_PHASE_COMPETITION,
  applyIntegrationParameters,
  canonicalizeQuaternionSign,
  captureCheckpoint,
  computeP0RulesetHashBytes,
  computeStateDigestV1,
  createP0FixtureIdentityHashes,
  drainEventQueueCanonical,
  encodeStateV1,
  extractRapierBodiesState,
  extractRapierJointsState,
  findFirstByteDiff,
  normalizeFiniteF64,
  restoreCheckpoint,
  type BodyDigestRecord,
  type HandleRegistry,
  type ApplyIntegrationParametersInput,
  type PartContactDigestRecord,
  type TrackedEntityHandle,
  type TrackedJointHandle,
} from '../../packages/physics-probes/src/determinism-harness.js';

const GRAVITY = { x: 0.0, y: -9.80665, z: 0.0 };

const P0_INTEGRATION_PARAMS: ApplyIntegrationParametersInput = {
  dt: 1 / 240,
  numSolverIterations: 8,
  numInternalPgsIterations: 1,
  maxCcdSubsteps: 2,
  lengthUnit: 1.0,
  normalizedAllowedLinearError: 0.001,
  normalizedPredictionDistance: 0.02,
  contactNaturalFrequency: 30,
};

interface ComplexFixtureContext {
  world: RAPIER.World;
  eventQueue: RAPIER.EventQueue;
  registry: HandleRegistry;
  colliderHandleToId: Map<number, string>;
  bodiesById: Map<string, RAPIER.RigidBody>;
  jointsById: Map<string, RAPIER.ImpulseJoint>;
  activeContactPairs: Set<string>;
  unwrappedTracker: UnwrappedAngleTracker;
}

/**
 * Builds an independent P0 complex fixture with:
 * - Static ground, ramp, and step obstacle
 * - Articulated 4-wheel chassis (4 revolute joints) + 1 prismatic suspension + 1 revolute arm
 * - 3-box vertical stack (persistent multi-contact warm-start test)
 * - 2 high-speed CCD projectiles
 * - Collision & contact-force active events enabled
 */
function buildComplexFixture(): ComplexFixtureContext {
  const world = new RAPIER.World(GRAVITY);
  applyIntegrationParameters(world, P0_INTEGRATION_PARAMS);

  const eventQueue = new RAPIER.EventQueue(true);
  const bodies: TrackedEntityHandle[] = [];
  const colliders: TrackedEntityHandle[] = [];
  const joints: TrackedJointHandle[] = [];
  const colliderHandleToId = new Map<number, string>();
  const bodiesById = new Map<string, RAPIER.RigidBody>();
  const jointsById = new Map<string, RAPIER.ImpulseJoint>();

  const registerBody = (id: string, desc: RAPIER.RigidBodyDesc): RAPIER.RigidBody => {
    const body = world.createRigidBody(desc);
    bodies.push({ id, handle: body.handle });
    bodiesById.set(id, body);
    return body;
  };

  const registerCollider = (
    id: string,
    desc: RAPIER.ColliderDesc,
    parent?: RAPIER.RigidBody,
  ): RAPIER.Collider => {
    desc.setActiveEvents(
      RAPIER.ActiveEvents.COLLISION_EVENTS | RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS,
    );
    desc.setContactForceEventThreshold(0.0);
    desc.setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply);
    desc.setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average);
    const col = parent ? world.createCollider(desc, parent) : world.createCollider(desc);
    colliders.push({ id, handle: col.handle });
    colliderHandleToId.set(col.handle, id);
    return col;
  };

  // Static terrain: flat floor + ramp + step
  const groundBody = registerBody('env_ground', RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.5, 0));
  registerCollider(
    'env_ground_col',
    RAPIER.ColliderDesc.cuboid(25.0, 0.5, 25.0).setFriction(Math.sqrt(0.85)).setRestitution(0.05),
    groundBody,
  );

  const stepBody = registerBody('env_step', RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0.04, -2.5));
  registerCollider(
    'env_step_col',
    RAPIER.ColliderDesc.cuboid(2.0, 0.04, 0.3).setFriction(Math.sqrt(0.75)).setRestitution(0.05),
    stepBody,
  );

  // Articulated rover-like chassis + 4 wheels + prismatic suspension weight + revolute arm
  const chassis = registerBody(
    'rover_chassis',
    RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0.35, 0).setCanSleep(false),
  );
  registerCollider(
    'rover_chassis_col',
    RAPIER.ColliderDesc.cuboid(0.25, 0.08, 0.45)
      .setDensity(150.0)
      .setFriction(Math.sqrt(0.35))
      .setRestitution(0.05),
    chassis,
  );

  const wheelOffsets: Array<{ id: string; x: number; z: number }> = [
    { id: 'wheel_fl', x: -0.34, z: -0.32 },
    { id: 'wheel_fr', x: 0.34, z: -0.32 },
    { id: 'wheel_rl', x: -0.34, z: 0.32 },
    { id: 'wheel_rr', x: 0.34, z: 0.32 },
  ];

  for (const w of wheelOffsets) {
    const wb = registerBody(
      w.id,
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(w.x, 0.25, w.z)
        .setRotation({ x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 })
        .setCanSleep(false),
    );
    registerCollider(
      `${w.id}_col`,
      RAPIER.ColliderDesc.cylinder(0.04, 0.14)
        .setDensity(600.0)
        .setFriction(Math.sqrt(0.95))
        .setRestitution(0.05),
      wb,
    );
    const jd = RAPIER.JointData.revolute(
      { x: w.x, y: -0.1, z: w.z },
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
    );
    const j = world.createImpulseJoint(jd, chassis, wb, true);
    const jId = `joint_${w.id}`;
    joints.push({
      id: jId,
      handle: j.handle,
      kind: 'revolute',
      bodyAId: 'rover_chassis',
      bodyBId: w.id,
      axisLocalA: [1, 0, 0],
      anchorLocalA: [w.x, -0.1, w.z],
      anchorLocalB: [0, 0, 0],
    });
    jointsById.set(jId, j);
  }

  // Prismatic suspension payload on top of chassis
  const sliderBody = registerBody(
    'rover_slider',
    RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0.55, 0).setCanSleep(false),
  );
  registerCollider(
    'rover_slider_col',
    RAPIER.ColliderDesc.cuboid(0.1, 0.06, 0.1)
      .setDensity(200.0)
      .setFriction(Math.sqrt(0.35))
      .setRestitution(0.05),
    sliderBody,
  );
  const sliderJd = RAPIER.JointData.prismatic(
    { x: 0, y: 0.2, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 1, z: 0 },
  );
  sliderJd.limitsEnabled = true;
  sliderJd.limits = [-0.06, 0.06];
  const sliderJoint = world.createImpulseJoint(sliderJd, chassis, sliderBody, true);
  joints.push({
    id: 'joint_slider',
    handle: sliderJoint.handle,
    kind: 'prismatic',
    bodyAId: 'rover_chassis',
    bodyBId: 'rover_slider',
    axisLocalA: [0, 1, 0],
    anchorLocalA: [0, 0.2, 0],
    anchorLocalB: [0, 0, 0],
  });
  jointsById.set('joint_slider', sliderJoint);

  // Articulated swinging arm
  const armBody = registerBody(
    'rover_arm',
    RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0.45, -0.58).setCanSleep(false),
  );
  registerCollider(
    'rover_arm_col',
    RAPIER.ColliderDesc.cuboid(0.04, 0.04, 0.14)
      .setDensity(300.0)
      .setFriction(Math.sqrt(0.35))
      .setRestitution(0.05),
    armBody,
  );
  const armJd = RAPIER.JointData.revolute(
    { x: 0, y: 0.1, z: -0.45 },
    { x: 0, y: 0, z: 0.13 },
    { x: 1, y: 0, z: 0 },
  );
  armJd.limitsEnabled = true;
  armJd.limits = [-0.6, 0.6];
  const armJoint = world.createImpulseJoint(armJd, chassis, armBody, true);
  joints.push({
    id: 'joint_arm',
    handle: armJoint.handle,
    kind: 'revolute',
    bodyAId: 'rover_chassis',
    bodyBId: 'rover_arm',
    axisLocalA: [1, 0, 0],
    anchorLocalA: [0, 0.1, -0.45],
    anchorLocalB: [0, 0, 0.13],
  });
  jointsById.set('joint_arm', armJoint);

  // 3-box persistent contact stack (strong warm-start sensitivity)
  for (let i = 0; i < 3; i++) {
    const id = `stack_box_${i}`;
    const b = registerBody(
      id,
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(0.02 * (i % 2), 0.15 + i * 0.305, -1.6)
        .setCanSleep(false),
    );
    registerCollider(
      `${id}_col`,
      RAPIER.ColliderDesc.cuboid(0.15, 0.15, 0.15)
        .setDensity(500.0)
        .setFriction(Math.sqrt(0.55))
        .setRestitution(0.05),
      b,
    );
  }

  // CCD fast projectile 1 (will be launched across tick 300 checkpoint boundary)
  const ccd1 = registerBody(
    'ccd_proj_1',
    RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(-4.0, 0.45, -1.6)
      .setCcdEnabled(true)
      .setCanSleep(false),
  );
  registerCollider(
    'ccd_proj_1_col',
    RAPIER.ColliderDesc.ball(0.08)
      .setDensity(1500.0)
      .setFriction(Math.sqrt(0.35))
      .setRestitution(0.05),
    ccd1,
  );

  // CCD fast projectile 2 (launched at tick 380)
  const ccd2 = registerBody(
    'ccd_proj_2',
    RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(4.0, 0.4, -1.55)
      .setCcdEnabled(true)
      .setCanSleep(false),
  );
  registerCollider(
    'ccd_proj_2_col',
    RAPIER.ColliderDesc.ball(0.07)
      .setDensity(1500.0)
      .setFriction(Math.sqrt(0.35))
      .setRestitution(0.05),
    ccd2,
  );

  const registry: HandleRegistry = { bodies, colliders, joints };
  return {
    world,
    eventQueue,
    registry,
    colliderHandleToId,
    bodiesById,
    jointsById,
    activeContactPairs: new Set<string>(),
    unwrappedTracker: UnwrappedAngleTracker.fromWorld(world, registry),
  };
}

/**
 * Deterministic per-tick forcing (equal & opposite wheel torques, suspension spring,
 * and scheduled CCD projectile launches).
 */
function applyDeterministicTickControls(ctx: ComplexFixtureContext, tick: number): void {
  const chassis = ctx.bodiesById.get('rover_chassis')!;
  const wheelIds = ['wheel_fl', 'wheel_fr', 'wheel_rl', 'wheel_rr'];

  // Reset forces/torques cleanly each tick (per Section 6.2.4: never accumulate across trials)
  for (const b of ctx.bodiesById.values()) {
    if (b.isDynamic()) {
      b.resetForces(true);
      b.resetTorques(true);
    }
  }

  // Deterministic wheel drive torque (starts at tick 20)
  if (tick >= 20) {
    const torqueMag = tick < 400 ? -4.5 : -2.5;
    for (const wid of wheelIds) {
      const wb = ctx.bodiesById.get(wid)!;
      wb.addTorque({ x: torqueMag, y: 0, z: 0 }, true);
      chassis.addTorque({ x: -torqueMag, y: 0, z: 0 }, true);
    }
  }

  // Deterministic linear spring-damper force on slider
  const slider = ctx.bodiesById.get('rover_slider')!;
  const dispY = slider.translation().y - (chassis.translation().y + 0.2);
  const velY = slider.linvel().y - chassis.linvel().y;
  const springFy = -800.0 * dispY - 25.0 * velY;
  slider.addForce({ x: 0, y: springFy, z: 0 }, true);
  chassis.addForce({ x: 0, y: -springFy, z: 0 }, true);

  // Launch CCD projectile 1 at tick 290 so it is actively flying across tick=300 checkpoint!
  if (tick === 290) {
    const p1 = ctx.bodiesById.get('ccd_proj_1')!;
    p1.setLinvel({ x: 32.0, y: 2.0, z: 0.0 }, true);
  }
  // Launch CCD projectile 2 at tick 380
  if (tick === 380) {
    const p2 = ctx.bodiesById.get('ccd_proj_2')!;
    p2.setLinvel({ x: -35.0, y: 1.5, z: 0.0 }, true);
  }
}

interface TickObservation {
  readonly tick: number;
  readonly stateDigest: string;
  readonly eventDigest: string;
  readonly collisionEventCount: number;
  readonly contactForceEventCount: number;
  readonly bodies: readonly BodyDigestRecord[];
  readonly contacts: readonly PartContactDigestRecord[];
}

function stepAndObserve(
  ctx: ComplexFixtureContext,
  tick: number,
  identity: ReturnType<typeof createP0FixtureIdentityHashes>,
): TickObservation {
  applyDeterministicTickControls(ctx, tick);
  ctx.world.step(ctx.eventQueue);

  const drained = drainEventQueueCanonical(ctx.eventQueue, ctx.colliderHandleToId);
  const startedThisTick = new Set<string>();
  for (const e of drained.collisionEvents) {
    const pairKey = `${e.colliderA}|${e.colliderB}`;
    if (e.started) {
      ctx.activeContactPairs.add(pairKey);
      startedThisTick.add(e.colliderA);
      startedThisTick.add(e.colliderB);
    } else {
      ctx.activeContactPairs.delete(pairKey);
    }
  }

  const activeColliders = new Set<string>();
  for (const pairKey of ctx.activeContactPairs) {
    const sep = pairKey.indexOf('|');
    activeColliders.add(pairKey.slice(0, sep));
    activeColliders.add(pairKey.slice(sep + 1));
  }

  const bodies = extractRapierBodiesState(ctx.world, ctx.registry);
  ctx.unwrappedTracker.updateFromWorld(ctx.world, ctx.registry, P0_INTEGRATION_PARAMS.dt);
  const joints = extractRapierJointsState(ctx.world, ctx.registry, ctx.unwrappedTracker);

  const contacts: PartContactDigestRecord[] = ctx.registry.colliders.map((c) => {
    const contactNow = activeColliders.has(c.id);
    const latchedContact = contactNow || startedThisTick.has(c.id);
    return { latchedContact, contactNow };
  });

  const digest = computeStateDigestV1({
    identity,
    phase: STATE_PHASE_COMPETITION,
    tick: tick + 1,
    bodies,
    joints,
    contacts,
  });

  return {
    tick: tick + 1,
    stateDigest: digest.digestHex,
    eventDigest: drained.digestHex,
    collisionEventCount: drained.collisionEvents.length,
    contactForceEventCount: drained.contactForceEvents.length,
    bodies,
    contacts,
  };
}

describe('P0 SHA-256 & Section 9.1 stateDigest v1 contract', () => {
  it('passes all FIPS 180-4 SHA-256 test vectors and matches Web Crypto bit-for-bit', async () => {
    const selfTest = verifySha256SelfTest(true);
    expect(selfTest.ok).toBe(true);
    expect(selfTest.checked).toBe(SHA256_TEST_VECTORS.length + 1);
    expect(selfTest.failures).toEqual([]);

    for (const vec of SHA256_TEST_VECTORS) {
      expect(sha256Hex(vec.input)).toBe(vec.expectedHex);
      expect(await sha256HexAsync(vec.input)).toBe(vec.expectedHex);
    }

    const parity = await verifySha256WebCryptoParity();
    if (parity.available) {
      expect(parity.matches).toBe(true);
    } else {
      // Node 18 worker_threads may omit globalThis.crypto; verify no false-positive and check node:crypto SHA-256 directly
      expect(parity.matches).toBe(false);
      const sample = new TextEncoder().encode('FORGE-ARENA-P0-DETERMINISM-CHECK');
      const nodeDigestHex = nodeCrypto.createHash('sha256').update(sample).digest('hex');
      expect(nodeDigestHex).toBe(parity.pureTsHex);
    }
  });

  it('enforces FORGE-STATE-1\\0 header, -0 -> +0 normalization, quaternion sign canonicalization, and non-finite rejection', () => {
    const identity = createP0FixtureIdentityHashes('unit-contract-check');

    // -0 -> +0 normalization
    expect(Object.is(normalizeFiniteF64(-0), 0)).toBe(true);
    expect(() => normalizeFiniteF64(Number.NaN)).toThrow(RangeError);
    expect(() => normalizeFiniteF64(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => normalizeFiniteF64(Number.NEGATIVE_INFINITY)).toThrow(RangeError);

    // Quaternion sign canonicalization: q and -q produce identical tuples & stateDigest
    expect(canonicalizeQuaternionSign([0.1, -0.2, 0.3, -0.9])).toEqual([-0.1, 0.2, -0.3, 0.9]);
    // w === 0 boundary: inspects x, then y, then z
    expect(canonicalizeQuaternionSign([-0.5, 0.5, -0.7, -0])).toEqual([0.5, -0.5, 0.7, 0]);
    expect(canonicalizeQuaternionSign([-0, -0.6, 0.8, 0])).toEqual([0, 0.6, -0.8, 0]);

    const bodyPos: BodyDigestRecord = {
      position: [0, -0, 1.25],
      rotation: [0.1, -0.2, 0.3, 0.9273618495495703],
      linvel: [-0, 0, -0],
      angvel: [0.5, -0.25, 0],
      isSleeping: false,
    };
    const bodyNegQuat: BodyDigestRecord = {
      position: [-0, 0, 1.25],
      rotation: [-0.1, 0.2, -0.3, -0.9273618495495703],
      linvel: [0, -0, 0],
      angvel: [0.5, -0.25, -0],
      isSleeping: false,
    };

    const bytesA = encodeStateV1({ identity, phase: STATE_PHASE_COMPETITION, tick: 42, bodies: [bodyPos] });
    const bytesB = encodeStateV1({ identity, phase: STATE_PHASE_COMPETITION, tick: 42, bodies: [bodyNegQuat] });

    // Verify magic header "FORGE-STATE-1\0"
    expect(bytesA.subarray(0, STATE_DIGEST_MAGIC_BYTES.length)).toEqual(STATE_DIGEST_MAGIC_BYTES);
    // Exact byte-for-byte identity between -0/+0 and q/-q
    expect(findFirstByteDiff(bytesA, bytesB)).toBe(-1);
    expect(
      computeStateDigestV1({ identity, phase: STATE_PHASE_COMPETITION, tick: 42, bodies: [bodyPos] }).digestHex,
    ).toBe(
      computeStateDigestV1({ identity, phase: STATE_PHASE_COMPETITION, tick: 42, bodies: [bodyNegQuat] }).digestHex,
    );
  });
});

describe('CF01: Determinism & Checkpoint Reproducibility Suite', () => {
  it('CF01(a): 10 consecutive runs produce bit-identical stateDigest on every tick and final checkpointDigest', () => {
    const RUNS = 10;
    const TICKS = 240;
    const identity = createP0FixtureIdentityHashes('cf01a-complex-fixture');

    let baselineDigests: string[] | null = null;
    let baselineCheckpointDigest: string | null = null;
    let baselineCheckpointBytes: Uint8Array | null = null;

    for (let run = 0; run < RUNS; run++) {
      const ctx = buildComplexFixture();
      const tickDigests: string[] = [];

      for (let t = 0; t < TICKS; t++) {
        const obs = stepAndObserve(ctx, t, identity);
        tickDigests.push(obs.stateDigest);
      }

      const finalCheckpoint = captureCheckpoint(ctx.world, ctx.registry);
      ctx.eventQueue.free();
      ctx.world.free();

      if (baselineDigests === null) {
        baselineDigests = tickDigests;
        baselineCheckpointDigest = finalCheckpoint.digestHex;
        baselineCheckpointBytes = finalCheckpoint.bytes;
      } else {
        for (let t = 0; t < TICKS; t++) {
          expect(tickDigests[t], `run ${run} diverged at tick ${t + 1}`).toBe(baselineDigests[t]);
        }
        expect(finalCheckpoint.digestHex, `run ${run} final checkpointDigest mismatch`).toBe(
          baselineCheckpointDigest,
        );
        expect(findFirstByteDiff(finalCheckpoint.bytes, baselineCheckpointBytes!)).toBe(-1);
      }
    }

    console.info(
      `[CF01(a)] 10/10 runs bit-identical across ${TICKS} ticks | final stateDigest=${baselineDigests![TICKS - 1]} | checkpointDigest=${baselineCheckpointDigest} (${baselineCheckpointBytes!.byteLength} bytes)`,
    );
  });

  it('CF01(b): Checkpoint save at tick=300 -> pollute -> restore -> tick=300..600 matches continuous 0..600 bit-for-bit', () => {
    const TOTAL_TICKS = 600;
    const CHECKPOINT_TICK = 300;
    const identity = createP0FixtureIdentityHashes('cf01b-checkpoint-roundtrip');

    // --- Run A: Continuous 0..600 ---
    const ctxA = buildComplexFixture();
    const obsA: TickObservation[] = [];
    for (let t = 0; t < TOTAL_TICKS; t++) {
      obsA.push(stepAndObserve(ctxA, t, identity));
    }
    const finalCheckpointA = captureCheckpoint(ctxA.world, ctxA.registry);
    ctxA.eventQueue.free();
    ctxA.world.free();

    // --- Run B: 0..300 -> capture -> pollute -> restore -> 300..600 ---
    const ctxB = buildComplexFixture();
    const obsB: TickObservation[] = [];
    for (let t = 0; t < CHECKPOINT_TICK; t++) {
      obsB.push(stepAndObserve(ctxB, t, identity));
    }

    const savedCheckpoint = captureCheckpoint(ctxB.world, ctxB.registry);
    const savedActiveContactPairs = new Set(ctxB.activeContactPairs);
    const savedUnwrappedSnapshot = ctxB.unwrappedTracker.snapshot();

    // Pollute the live world heavily (impulses, teleports, extra steps, bogus events)
    for (const [id, body] of ctxB.bodiesById.entries()) {
      if (body.isDynamic()) {
        body.applyImpulse({ x: 123.4, y: 56.7, z: -89.1 }, true);
        body.applyTorqueImpulse({ x: -15.2, y: 27.8, z: 9.3 }, true);
        if (id === 'stack_box_0') {
          body.setTranslation({ x: 5.0, y: 3.0, z: 5.0 }, true);
        }
      }
    }
    for (let extra = 0; extra < 60; extra++) {
      ctxB.world.step(ctxB.eventQueue);
    }

    // Free polluted world and EventQueue before restoring
    ctxB.eventQueue.free();
    ctxB.world.free();

    // Restore from checkpoint and empirically verify handles & IntegrationParameters
    const restored = restoreCheckpoint(RAPIER, savedCheckpoint, {
      reapplyIntegrationParamsIfNeeded: true,
    });

    // Verify all handles were preserved
    expect(restored.handles.bodiesPreserved).toBe(true);
    expect(restored.handles.collidersPreserved).toBe(true);
    expect(restored.handles.jointsPreserved).toBe(true);
    expect(restored.handles.allWorldHandlesExactMatch).toBe(true);

    // Verify P0 IntegrationParameters (including normalizedAllowedLinearError=0.001) were applied and preserved
    expect(savedCheckpoint.integrationParams.normalizedAllowedLinearError).toBeCloseTo(0.001, 6);
    expect(restored.world.integrationParameters.normalizedAllowedLinearError).toBeCloseTo(0.001, 6);
    expect(restored.world.integrationParameters.normalizedPredictionDistance).toBeCloseTo(0.02, 6);
    expect(restored.world.integrationParameters.lengthUnit).toBe(1.0);
    expect(restored.integrationParams.allPreserved).toBe(true);

    // Continue Run B from tick 300..600 with a fresh EventQueue
    const freshEventQueue = new RAPIER.EventQueue(true);
    const ctxBRestored: ComplexFixtureContext = {
      world: restored.world,
      eventQueue: freshEventQueue,
      registry: restored.reboundRegistry,
      colliderHandleToId: new Map(restored.colliderHandleToId),
      bodiesById: new Map(restored.bodiesById),
      jointsById: new Map(restored.jointsById),
      activeContactPairs: new Set(savedActiveContactPairs),
      unwrappedTracker: UnwrappedAngleTracker.fromSnapshot(savedUnwrappedSnapshot),
    };

    for (let t = CHECKPOINT_TICK; t < TOTAL_TICKS; t++) {
      obsB.push(stepAndObserve(ctxBRestored, t, identity));
    }
    const finalCheckpointB = captureCheckpoint(ctxBRestored.world, ctxBRestored.registry);
    ctxBRestored.eventQueue.free();
    ctxBRestored.world.free();

    // Compare every single tick 300..600 bit-for-bit
    let totalCollisionEventsPostRestore = 0;
    let totalContactForceEventsPostRestore = 0;

    for (let t = CHECKPOINT_TICK; t < TOTAL_TICKS; t++) {
      const a = obsA[t]!;
      const b = obsB[t]!;
      totalCollisionEventsPostRestore += a.collisionEventCount;
      totalContactForceEventsPostRestore += a.contactForceEventCount;

      expect(b.stateDigest, `stateDigest mismatch at tick ${t + 1}`).toBe(a.stateDigest);
      expect(b.eventDigest, `EventQueue digest mismatch at tick ${t + 1}`).toBe(a.eventDigest);
      expect(b.collisionEventCount, `collisionEventCount mismatch at tick ${t + 1}`).toBe(
        a.collisionEventCount,
      );
      expect(b.contactForceEventCount, `contactForceEventCount mismatch at tick ${t + 1}`).toBe(
        a.contactForceEventCount,
      );
      expect(b.bodies, `body poses/velocities mismatch at tick ${t + 1}`).toEqual(a.bodies);
    }

    // Sanity check: make sure events & CCD actually happened during ticks 300..600
    expect(totalCollisionEventsPostRestore).toBeGreaterThan(0);
    expect(totalContactForceEventsPostRestore).toBeGreaterThan(0);
    // RL-025: verify persistent resting contacts remain true on ticks with zero new collision events
    const quietRestingTicks = obsA
      .slice(CHECKPOINT_TICK)
      .filter(
        (o) =>
          o.collisionEventCount === 0 &&
          o.contacts.some((c) => c.contactNow && c.latchedContact),
      );
    expect(quietRestingTicks.length).toBeGreaterThan(0);

    // Verify final tick=600 checkpointDigest and raw bytes match bit-for-bit
    expect(finalCheckpointB.digestHex).toBe(finalCheckpointA.digestHex);
    expect(findFirstByteDiff(finalCheckpointA.bytes, finalCheckpointB.bytes)).toBe(-1);

    console.info(
      `[CF01(b)] Checkpoint 0..300..600 bit-identical | snapshot=${savedCheckpoint.byteLength}B (capture=${savedCheckpoint.captureMs.toFixed(3)}ms, restore=${restored.restoreMs.toFixed(3)}ms) | handlesPreserved={bodies:${restored.handles.bodiesPreserved},colliders:${restored.handles.collidersPreserved},joints:${restored.handles.jointsPreserved},exactAll:${restored.handles.allWorldHandlesExactMatch}} | integrationParamsAllPreserved=${restored.integrationParams.allPreserved} | reapplied=[${restored.integrationParams.reappliedFields.join(',')}] | postRestoreEvents={collision:${totalCollisionEventsPostRestore},contactForce:${totalContactForceEventsPostRestore}} | finalCheckpointDigest=${finalCheckpointA.digestHex}`,
    );
    console.info('[CF01(b)] IntegrationParameters detail:', JSON.stringify(restored.integrationParams.fields));
  });

  it('CF01(c): Insertion order sensitivity vs stable-ID sorted insertion consistency', () => {
    const TICKS = 240;
    const identity = createP0FixtureIdentityHashes('cf01c-insertion-order');

    interface BoxSpec {
      readonly id: string;
      readonly pos: readonly [number, number, number];
      readonly size: readonly [number, number, number];
    }

    const specs: BoxSpec[] = [
      { id: 'box_01', pos: [-0.25, 0.2, 0.0], size: [0.15, 0.15, 0.15] },
      { id: 'box_02', pos: [0.05, 0.22, 0.02], size: [0.15, 0.15, 0.15] },
      { id: 'box_03', pos: [0.35, 0.2, -0.02], size: [0.15, 0.15, 0.15] },
      { id: 'box_04', pos: [-0.1, 0.55, 0.01], size: [0.15, 0.15, 0.15] },
      { id: 'box_05', pos: [0.2, 0.56, -0.01], size: [0.15, 0.15, 0.15] },
      { id: 'box_06', pos: [0.05, 0.9, 0.0], size: [0.15, 0.15, 0.15] },
      { id: 'box_07', pos: [-0.22, 0.92, 0.03], size: [0.15, 0.15, 0.15] },
      { id: 'box_08', pos: [0.32, 0.91, -0.03], size: [0.15, 0.15, 0.15] },
    ];

    const runOrderFixture = (insertSpecs: readonly BoxSpec[], canonicalOrderIds: readonly string[]) => {
      const world = new RAPIER.World(GRAVITY);
      applyIntegrationParameters(world, P0_INTEGRATION_PARAMS);

      // Sloped floor so all boxes slide and collide heavily
      const floor = world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed()
          .setTranslation(0, -0.5, 0)
          .setRotation({ x: 0, y: 0, z: Math.sin(0.1), w: Math.cos(0.1) }),
      );
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(10, 0.5, 10)
          .setFriction(Math.sqrt(0.55))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05),
        floor,
      );

      const handleById = new Map<string, number>();
      const colliderEntries: TrackedEntityHandle[] = [];

      for (const s of insertSpecs) {
        const b = world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic()
            .setTranslation(s.pos[0], s.pos[1], s.pos[2])
            .setCanSleep(false),
        );
        const c = world.createCollider(
          RAPIER.ColliderDesc.cuboid(s.size[0], s.size[1], s.size[2])
            .setDensity(500)
            .setFriction(Math.sqrt(0.55))
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(0.05),
          b,
        );
        handleById.set(s.id, b.handle);
        colliderEntries.push({ id: `${s.id}_col`, handle: c.handle });
      }

      // Always extract stateDigest in canonical stable-ID order
      const canonicalBodies: TrackedEntityHandle[] = canonicalOrderIds.map((id) => ({
        id,
        handle: handleById.get(id)!,
      }));
      const registry: HandleRegistry = {
        bodies: canonicalBodies,
        colliders: colliderEntries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        joints: [],
      };

      const digests: string[] = [];
      const finalBodies: BodyDigestRecord[] = [];
      for (let t = 0; t < TICKS; t++) {
        world.step();
        const bodies = extractRapierBodiesState(world, registry);
        const d = computeStateDigestV1({
          identity,
          phase: STATE_PHASE_COMPETITION,
          tick: t + 1,
          bodies,
        });
        digests.push(d.digestHex);
        if (t === TICKS - 1) {
          finalBodies.push(...bodies);
        }
      }

      const cp = captureCheckpoint(world, registry);
      world.free();
      return { digests, finalBodies, checkpointDigest: cp.digestHex };
    };

    const canonicalIds = specs.map((s) => s.id).sort();

    // S1: already in canonical stable-ID order
    const runS1 = runOrderFixture(specs, canonicalIds);

    // S2: permuted input, then sorted by stable ID before insertion
    const permutedInput = [specs[5]!, specs[2]!, specs[7]!, specs[0]!, specs[4]!, specs[1]!, specs[6]!, specs[3]!];
    const sortedPermuted = [...permutedInput].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const runS2 = runOrderFixture(sortedPermuted, canonicalIds);

    // U: inserted in reversed/permuted raw order WITHOUT sorting
    const runU = runOrderFixture(permutedInput, canonicalIds);

    // S1 vs S2 MUST be 100% bit-identical
    for (let t = 0; t < TICKS; t++) {
      expect(runS2.digests[t], `sorted insertion diverged at tick ${t + 1}`).toBe(runS1.digests[t]);
    }
    expect(runS2.checkpointDigest).toBe(runS1.checkpointDigest);

    // Measure exact divergence between S1 (canonical) and U (unsorted)
    let firstDivergeTick = -1;
    for (let t = 0; t < TICKS; t++) {
      if (runS1.digests[t] !== runU.digests[t]) {
        firstDivergeTick = t + 1;
        break;
      }
    }
    let maxPosDelta = 0;
    for (let i = 0; i < runS1.finalBodies.length; i++) {
      const a = runS1.finalBodies[i]!.position;
      const b = runU.finalBodies[i]!.position;
      const dist = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      if (dist > maxPosDelta) maxPosDelta = dist;
    }

    console.info(
      `[CF01(c)] Stable-ID sorted S1==S2 bit-identical (${TICKS} ticks) | Unsorted raw insertion vs S1: firstDivergeTick=${firstDivergeTick}, maxFinalPosDelta=${maxPosDelta.toExponential(4)}m, checkpointDigestEqual=${runS1.checkpointDigest === runU.checkpointDigest}`,
    );
  });

  it('CF01(d): 20-joint articulated chain + contacts + CCD stress determinism & checkpoint restore', () => {
    const LINK_COUNT = 21; // 21 bodies -> 20 revolute joints
    const TOTAL_TICKS = 360;
    const CHECKPOINT_TICK = 180;
    const identity = createP0FixtureIdentityHashes('cf01d-20joint-chain-ccd');

    const buildChainWorld = () => {
      const world = new RAPIER.World(GRAVITY);
      applyIntegrationParameters(world, P0_INTEGRATION_PARAMS);

      const bodies: TrackedEntityHandle[] = [];
      const colliders: TrackedEntityHandle[] = [];
      const joints: TrackedJointHandle[] = [];
      const bodiesById = new Map<string, RAPIER.RigidBody>();

      // Stepped floor
      const floor = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.5, 0));
      const floorCol = world.createCollider(
        RAPIER.ColliderDesc.cuboid(20, 0.5, 20)
          .setFriction(Math.sqrt(0.75))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05),
        floor,
      );
      bodies.push({ id: 'floor', handle: floor.handle });
      colliders.push({ id: 'floor_col', handle: floorCol.handle });
      bodiesById.set('floor', floor);

      const bump = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(1.2, 0.06, 0));
      const bumpCol = world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.3, 0.06, 2.0)
          .setFriction(Math.sqrt(0.75))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05),
        bump,
      );
      bodies.push({ id: 'bump', handle: bump.handle });
      colliders.push({ id: 'bump_col', handle: bumpCol.handle });
      bodiesById.set('bump', bump);

      // 21-link chain connected by 20 revolute joints
      const linkHalfLen = 0.09;
      const spacing = 0.2;
      let prevBody: RAPIER.RigidBody | null = null;
      let prevId = '';

      for (let i = 0; i < LINK_COUNT; i++) {
        const id = `link_${String(i).padStart(2, '0')}`;
        const x = i * spacing;
        const y = 1.2;
        const b = world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, 0).setCanSleep(false),
        );
        const c = world.createCollider(
          RAPIER.ColliderDesc.cuboid(linkHalfLen, 0.03, 0.04)
            .setDensity(1000)
            .setFriction(Math.sqrt(0.55))
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(0.05),
          b,
        );
        bodies.push({ id, handle: b.handle });
        colliders.push({ id: `${id}_col`, handle: c.handle });
        bodiesById.set(id, b);

        if (prevBody !== null) {
          const jd = RAPIER.JointData.revolute(
            { x: spacing / 2, y: 0, z: 0 },
            { x: -spacing / 2, y: 0, z: 0 },
            { x: 0, y: 0, z: 1 },
          );
          jd.limitsEnabled = true;
          jd.limits = [-0.85, 0.85];
          const j = world.createImpulseJoint(jd, prevBody, b, true);
          joints.push({
            id: `j_${String(i - 1).padStart(2, '0')}`,
            handle: j.handle,
            kind: 'revolute',
            bodyAId: prevId,
            bodyBId: id,
            axisLocalA: [0, 0, 1],
            anchorLocalA: [spacing / 2, 0, 0],
            anchorLocalB: [-spacing / 2, 0, 0],
          });
        }
        prevBody = b;
        prevId = id;
      }

      // 2 CCD projectiles aimed at the falling chain
      for (let p = 0; p < 2; p++) {
        const id = `ccd_ball_${p}`;
        const b = world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic()
            .setTranslation(1.0 + p * 1.4, 0.45, -3.5)
            .setCcdEnabled(true)
            .setCanSleep(false),
        );
        const c = world.createCollider(
          RAPIER.ColliderDesc.ball(0.08)
            .setDensity(2000)
            .setFriction(Math.sqrt(0.35))
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(0.05),
          b,
        );
        bodies.push({ id, handle: b.handle });
        colliders.push({ id: `${id}_col`, handle: c.handle });
        bodiesById.set(id, b);
      }

      const registry: HandleRegistry = { bodies, colliders, joints };
      const unwrappedTracker = UnwrappedAngleTracker.fromWorld(world, registry);
      return { world, registry, bodiesById, unwrappedTracker };
    };

    const stepChain = (
      world: RAPIER.World,
      registry: HandleRegistry,
      bodiesById: ReadonlyMap<string, RAPIER.RigidBody>,
      unwrappedTracker: UnwrappedAngleTracker,
      tick: number,
    ): string => {
      for (const b of bodiesById.values()) {
        if (b.isDynamic()) {
          b.resetForces(true);
          b.resetTorques(true);
        }
      }
      // Deterministic alternating joint torques (no Math.sin to stay 100% platform-independent)
      const sign = Math.floor(tick / 30) % 2 === 0 ? 1 : -1;
      for (let i = 0; i < LINK_COUNT - 1; i += 4) {
        const bA = bodiesById.get(`link_${String(i).padStart(2, '0')}`)!;
        const bB = bodiesById.get(`link_${String(i + 1).padStart(2, '0')}`)!;
        const tau = sign * 0.35;
        bB.addTorque({ x: 0, y: 0, z: tau }, true);
        bA.addTorque({ x: 0, y: 0, z: -tau }, true);
      }

      if (tick === 100) {
        bodiesById.get('ccd_ball_0')!.setLinvel({ x: 0, y: 2.0, z: 28.0 }, true);
      }
      if (tick === 175) {
        // Launched 5 ticks before checkpoint so CCD is in-flight across checkpoint boundary
        bodiesById.get('ccd_ball_1')!.setLinvel({ x: 0, y: 1.8, z: 30.0 }, true);
      }

      world.step();
      const bodies = extractRapierBodiesState(world, registry);
      unwrappedTracker.updateFromWorld(world, registry, P0_INTEGRATION_PARAMS.dt);
      const joints = extractRapierJointsState(world, registry, unwrappedTracker);
      return computeStateDigestV1({
        identity,
        phase: STATE_PHASE_COMPETITION,
        tick: tick + 1,
        bodies,
        joints,
      }).digestHex;
    };

    // Run 1: Continuous
    const r1 = buildChainWorld();
    const digests1: string[] = [];
    for (let t = 0; t < TOTAL_TICKS; t++) {
      digests1.push(stepChain(r1.world, r1.registry, r1.bodiesById, r1.unwrappedTracker, t));
    }
    const cp1 = captureCheckpoint(r1.world, r1.registry);
    r1.world.free();

    // Run 2: Continuous independent repeat
    const r2 = buildChainWorld();
    const digests2: string[] = [];
    for (let t = 0; t < TOTAL_TICKS; t++) {
      digests2.push(stepChain(r2.world, r2.registry, r2.bodiesById, r2.unwrappedTracker, t));
    }
    const cp2 = captureCheckpoint(r2.world, r2.registry);
    r2.world.free();

    // Run 3: Checkpoint at tick=180 -> pollute -> restore -> continue to 360
    const r3 = buildChainWorld();
    const digests3: string[] = [];
    for (let t = 0; t < CHECKPOINT_TICK; t++) {
      digests3.push(stepChain(r3.world, r3.registry, r3.bodiesById, r3.unwrappedTracker, t));
    }
    const midCp = captureCheckpoint(r3.world, r3.registry);
    const midUnwrappedSnapshot = r3.unwrappedTracker.snapshot();

    // Pollute chain heavily
    for (const b of r3.bodiesById.values()) {
      if (b.isDynamic()) b.applyImpulse({ x: 25, y: 40, z: -15 }, true);
    }
    for (let extra = 0; extra < 40; extra++) r3.world.step();
    r3.world.free();

    const restored = restoreCheckpoint(RAPIER, midCp, { reapplyIntegrationParamsIfNeeded: true });
    expect(restored.handles.bodiesPreserved).toBe(true);
    expect(restored.handles.collidersPreserved).toBe(true);
    expect(restored.handles.jointsPreserved).toBe(true);

    const restoredTracker = UnwrappedAngleTracker.fromSnapshot(midUnwrappedSnapshot);
    for (let t = CHECKPOINT_TICK; t < TOTAL_TICKS; t++) {
      digests3.push(
        stepChain(restored.world, restored.reboundRegistry, restored.bodiesById, restoredTracker, t),
      );
    }
    const cp3 = captureCheckpoint(restored.world, restored.reboundRegistry);
    restored.world.free();

    expect(r1.registry.joints.length).toBe(20);
    for (let t = 0; t < TOTAL_TICKS; t++) {
      expect(digests2[t], `20-joint Run 2 diverged at tick ${t + 1}`).toBe(digests1[t]);
      expect(digests3[t], `20-joint Run 3 (checkpoint) diverged at tick ${t + 1}`).toBe(digests1[t]);
    }
    expect(cp2.digestHex).toBe(cp1.digestHex);
    expect(cp3.digestHex).toBe(cp1.digestHex);
    expect(findFirstByteDiff(cp1.bytes, cp3.bytes)).toBe(-1);

    console.info(
      `[CF01(d)] 20-joint chain + contacts + CCD (${TOTAL_TICKS} ticks): Run1==Run2==CheckpointRun3 bit-identical | midSnapshot=${midCp.byteLength}B (capture=${midCp.captureMs.toFixed(3)}ms, restore=${restored.restoreMs.toFixed(3)}ms) | finalCheckpointDigest=${cp1.digestHex}`,
    );
  });
});

describe('Spec 9.1 state-layout-p0.json 1:1 schema parity, real ruleset/engine hashes, RL-028 & RL-035', () => {
  it('verifies state-layout-p0.json matches encodeStateV1 byte-for-byte across Header and Tags 1..7 (RL-002, RL-013, RL-031)', () => {
    const utf8 = new TextEncoder();

    // RL-013: magic must be NUL-terminated 14 bytes exact
    const magicField = p0StateLayout.header[0]!;
    expect(magicField.name).toBe('magic');
    expect(magicField.value).toBe('FORGE-STATE-1\u0000');
    const magicBytes = utf8.encode(magicField.value);
    expect(magicBytes.byteLength).toBe(14);
    expect(findFirstByteDiff(magicBytes, STATE_DIGEST_MAGIC_BYTES)).toBe(-1);

    // Header byte length must be 211 exact
    const headerSum = p0StateLayout.header.reduce((acc, f) => acc + f.bytes, 0);
    expect(p0StateLayout.headerByteLength).toBe(211);
    expect(headerSum).toBe(211);

    // RL-031: rulesetHash must be computed from p0-physics-config.json + state-layout-p0.json (never hardcoded literal)
    const identity = createP0FixtureIdentityHashes('schema-parity-check');
    expect(bytesToHex(identity.rulesetHash)).toBe(P0_RULESET_HASH_HEX);
    expect(bytesToHex(identity.rulesetHash)).not.toBe(
      bytesToHex(sha256Bytes('forge-arena:p0:ruleset:p0-probe-v1')),
    );

    // Mutating either rulesets/p0-physics-config.json or docs/p0/state-layout-p0.json MUST change rulesetHash
    const mutatedConfigHash = computeP0RulesetHashBytes(
      { ...p0PhysicsConfig, solver: { ...p0PhysicsConfig.solver, numSolverIterations: 12 } },
      p0StateLayout,
    );
    expect(bytesToHex(mutatedConfigHash)).not.toBe(P0_RULESET_HASH_HEX);

    const mutatedLayoutHash = computeP0RulesetHashBytes(p0PhysicsConfig, {
      ...p0StateLayout,
      layoutId: 'mutated-layout',
    });
    expect(bytesToHex(mutatedLayoutHash)).not.toBe(P0_RULESET_HASH_HEX);

    // RL-031: engineHash must be bound to the real rapier_wasm3d_bg.wasm 32-byte SHA-256
    const expectedWasmSha256 = '4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551';
    expect(P0_ENGINE_WASM_HASH_HEX).toBe(expectedWasmSha256);
    expect(bytesToHex(identity.engineHash)).toBe(expectedWasmSha256);

    // Encode a populated state covering all 7 tags and parse binary envelope against state-layout-p0.json
    const bodies: BodyDigestRecord[] = [
      {
        position: [1, 2, 3],
        rotation: [0, 0, 0, 1],
        linvel: [0.1, 0.2, 0.3],
        angvel: [0, 0, 0],
        isSleeping: false,
      },
      {
        position: [-1, 0.5, 0],
        rotation: [0, 0, 1, 0],
        linvel: [0, 0, 0],
        angvel: [0.5, -0.5, 0],
        isSleeping: true,
      },
    ];
    const joints = [
      { positionOrAngle: 0.5, velocity: 1.2, unwrappedAngle: 6.783185307179586 },
    ];
    const power = {
      batteryRemainingJ: 12000,
      cumulativeEnergyJ: 450.5,
      actuators: [{ command: 0.75, actualCurrentA: 4.2, passiveBrake: 0 }],
    };
    const vm = {
      registers: [0n, 1000000n, -500000n],
      outputLatches: [0.5, -0.25],
      diagFlags: 3,
      cumulativeDiagCount: 7,
    };
    const contacts: PartContactDigestRecord[] = [
      { latchedContact: true, contactNow: true },
      { latchedContact: true, contactNow: false },
      { latchedContact: false, contactNow: false },
    ];
    const progress = {
      progressDistanceM: 12.5,
      originM: 0,
      maxProjectionM: 12.5,
      confirmedGateIndex: 2,
      pendingGate: true,
      outOfBoundsTicks: 0,
      envelopeViolated: false,
      terminationReason: 'FINISHED',
    };
    const extra = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

    const encoded = encodeStateV1({
      identity,
      phase: STATE_PHASE_COMPETITION,
      tick: 1234,
      bodies,
      joints,
      power,
      vm,
      contacts,
      progress,
      extra,
    });
    const dv = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);

    // Verify 211-byte header layout
    expect(findFirstByteDiff(encoded.subarray(0, 14), STATE_DIGEST_MAGIC_BYTES)).toBe(-1);
    expect(findFirstByteDiff(encoded.subarray(14, 46), identity.physicsHash)).toBe(-1);
    expect(findFirstByteDiff(encoded.subarray(46, 78), identity.rulesetHash)).toBe(-1);
    expect(findFirstByteDiff(encoded.subarray(78, 110), identity.catalogHash)).toBe(-1);
    expect(findFirstByteDiff(encoded.subarray(110, 142), identity.engineHash)).toBe(-1);
    expect(findFirstByteDiff(encoded.subarray(142, 174), identity.courseHash)).toBe(-1);
    expect(findFirstByteDiff(encoded.subarray(174, 206), identity.simCoreHash)).toBe(-1);
    expect(dv.getUint8(206)).toBe(STATE_PHASE_COMPETITION);
    expect(dv.getUint32(207, true)).toBe(1234);

    // Parse sections 1..7 and verify exact byteLength parity with state-layout-p0.json
    const sectionByTag = new Map(p0StateLayout.sections.map((s) => [s.tag, s]));
    const expectedSectionLengths = new Map<number, number>([
      [1, 4 + bodies.length * (sectionByTag.get(1)!.elementByteLength as number)],
      [2, 4 + joints.length * (sectionByTag.get(2)!.elementByteLength as number)],
      [3, (sectionByTag.get(3)!.basePayloadByteLength as number) + power.actuators.length * 24],
      [
        4,
        (sectionByTag.get(4)!.basePayloadByteLength as number) +
          vm.registers.length * 8 +
          vm.outputLatches.length * 8,
      ],
      [5, 4 + contacts.length * (sectionByTag.get(5)!.elementByteLength as number)],
      [
        6,
        (sectionByTag.get(6)!.basePayloadByteLength as number) +
          utf8.encode(progress.terminationReason).byteLength,
      ],
      [7, (sectionByTag.get(7)!.basePayloadByteLength as number) + extra.byteLength],
    ]);

    let offset = p0StateLayout.headerByteLength;
    const seenTags: number[] = [];
    while (offset < encoded.byteLength) {
      const tag = dv.getUint16(offset, true);
      const byteLength = dv.getUint32(offset + 2, true);
      offset += 6;
      seenTags.push(tag);
      expect(byteLength, `Tag ${tag} byteLength mismatch vs state-layout-p0.json`).toBe(
        expectedSectionLengths.get(tag),
      );
      offset += byteLength;
    }
    expect(seenTags).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(offset).toBe(encoded.byteLength);

    // Also verify default P0 empty-section lengths match basePayloadByteLength in state-layout-p0.json
    const minimal = encodeStateV1({
      identity,
      phase: STATE_PHASE_COMPETITION,
      tick: 0,
      bodies: [],
    });
    const minDv = new DataView(minimal.buffer, minimal.byteOffset, minimal.byteLength);
    let minOffset = 211;
    const minLengths = new Map<number, number>();
    while (minOffset < minimal.byteLength) {
      const tag = minDv.getUint16(minOffset, true);
      const len = minDv.getUint32(minOffset + 2, true);
      minLengths.set(tag, len);
      minOffset += 6 + len;
    }
    expect(minLengths.get(1)).toBe(4);
    expect(minLengths.get(2)).toBe(4);
    expect(minLengths.get(3)).toBe(sectionByTag.get(3)!.basePayloadByteLength);
    expect(minLengths.get(4)).toBe(sectionByTag.get(4)!.basePayloadByteLength);
    expect(minLengths.get(5)).toBe(4);
    expect(minLengths.get(6)).toBe(sectionByTag.get(6)!.basePayloadByteLength);
    expect(minLengths.get(7)).toBe(sectionByTag.get(7)!.basePayloadByteLength);
    expect(minOffset).toBe(minimal.byteLength);
  });

  it('RL-028: extractRapierJointsState maps exact 180-degree hinge q and -q (w === 0) to identical angles', () => {
    const measureAtQuat = (qB: { x: number; y: number; z: number; w: number }): number => {
      const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
      try {
        const bA = world.createRigidBody(
          RAPIER.RigidBodyDesc.fixed().setRotation({ x: 0, y: 0, z: 0, w: 1 }),
        );
        const bB = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setRotation(qB));
        const jd = RAPIER.JointData.revolute(
          { x: 0, y: 0, z: 0 },
          { x: 0, y: 0, z: 0 },
          { x: 1, y: 0, z: 0 },
        );
        const j = world.createImpulseJoint(jd, bA, bB, true);
        const registry: HandleRegistry = {
          bodies: [
            { id: 'a', handle: bA.handle },
            { id: 'b', handle: bB.handle },
          ],
          colliders: [],
          joints: [
            {
              id: 'hinge',
              handle: j.handle,
              kind: 'revolute',
              bodyAId: 'a',
              bodyBId: 'b',
              axisLocalA: [1, 0, 0],
            },
          ],
        };
        const tracker = UnwrappedAngleTracker.fromWorld(world, registry);
        const [jointState] = extractRapierJointsState(world, registry, tracker);
        return jointState!.positionOrAngle;
      } finally {
        world.free();
      }
    };

    const measureAdapterAtQuat = (qB: readonly [number, number, number, number]): number => {
      const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
      try {
        adapter.createBody({ id: 'a', type: 'fixed', translation: [0, 0, 0], rotation: [0, 0, 0, 1] });
        adapter.createBody({ id: 'b', type: 'dynamic', translation: [0, 0, 0], rotation: [0, 0, 0, 1] });
        adapter.createJoint({
          id: 'hinge',
          kind: 'revolute',
          bodyA: 'a',
          bodyB: 'b',
          anchorA: [0, 0, 0],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
        });
        adapter.setBodyPose('b', [0, 0, 0], qB);
        return adapter.getJointState('hinge').position;
      } finally {
        adapter.dispose();
      }
    };

    const anglePos = measureAtQuat({ x: 1, y: 0, z: 0, w: 0 });
    const angleNeg = measureAtQuat({ x: -1, y: 0, z: 0, w: 0 });
    const adapterAnglePos = measureAdapterAtQuat([1, 0, 0, 0]);
    const adapterAngleNeg = measureAdapterAtQuat([-1, 0, 0, 0]);

    // R1-05: half-open [-pi, pi) normalization maps exact 180-deg (+pi) to -Math.PI identically
    // across both extractRapierJointsState and RapierPhysicsAdapter.getJointState
    expect(anglePos).toBe(-Math.PI);
    expect(angleNeg).toBe(-Math.PI);
    expect(adapterAnglePos).toBe(-Math.PI);
    expect(adapterAngleNeg).toBe(-Math.PI);
    expect(anglePos).toBe(adapterAnglePos);
    expect(angleNeg).toBe(adapterAngleNeg);
  });

  it('RL-035: restoreCheckpoint cleans up restored WASM world when rebinding throws', () => {
    const world = new RAPIER.World(GRAVITY);
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic());
    const cp = captureCheckpoint(world, {
      bodies: [{ id: 'b0', handle: body.handle }],
      colliders: [],
      joints: [],
    });
    world.free();

    // Inject an extra bogus body entry so fallback rebind throws after deserializing restored world
    const badCp = {
      ...cp,
      registry: {
        ...cp.registry,
        bodies: [
          ...cp.registry.bodies,
          { id: 'missing_body', handle: 999999 },
        ],
      },
    };
    expect(() => restoreCheckpoint(RAPIER, badCp)).toThrow(/Failed to rebind rigid body/);
  });

  it('PR #8 #5: extractRapierJointsState prismatic velocity uses worldCom lever arm matching RapierPhysicsAdapter', () => {
    // Off-center COM body rotating about Z with prismatic joint along X:
    // Body A is fixed at origin; Body B has origin at [0,0,0] but an offset collider at local [0, 1.5, 0],
    // so worldCom is [0, 1.5, 0] while anchorB is at local [0, 0, 0] -> lever = [0, -1.5, 0].
    // With angvel = [0, 0, 4] rad/s and linvel = [0, 0, 0], v_anchorB = angvel x lever = [6, 0, 0].
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
    try {
      // Adapter setup
      adapter.createBody({ id: 'base', type: 'fixed', translation: [0, 0, 0] });
      adapter.createBody({ id: 'slider', type: 'dynamic', translation: [0, 0, 0], canSleep: false });
      adapter.createCollider({
        id: 'slider_col',
        bodyId: 'slider',
        shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
        localTranslation: [0, 1.5, 0],
        density: 1000,
        frictionMu: 0.5,
      });
      adapter.createJoint({
        id: 'pris',
        kind: 'prismatic',
        bodyA: 'base',
        bodyB: 'slider',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axis: [1, 0, 0],
      });
      adapter.setBodyVelocity('slider', [0, 0, 0], [0, 0, 4]);
      const adapterJoint = adapter.getJointState('pris');

      // Raw Rapier + determinism-harness setup (identical geometry & velocities)
      const bA = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, 0));
      const bB = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0, 0).setCanSleep(false),
      );
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.1, 0.1, 0.1).setTranslation(0, 1.5, 0).setDensity(1000),
        bB,
      );
      const jd = RAPIER.JointData.prismatic(
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
      );
      const j = world.createImpulseJoint(jd, bA, bB, true);
      bB.setLinvel({ x: 0, y: 0, z: 0 }, true);
      bB.setAngvel({ x: 0, y: 0, z: 4 }, true);

      const registry: HandleRegistry = {
        bodies: [
          { id: 'base', handle: bA.handle },
          { id: 'slider', handle: bB.handle },
        ],
        colliders: [],
        joints: [
          {
            id: 'pris',
            handle: j.handle,
            kind: 'prismatic',
            bodyAId: 'base',
            bodyBId: 'slider',
            axisLocalA: [1, 0, 0],
            anchorLocalA: [0, 0, 0],
            anchorLocalB: [0, 0, 0],
          },
        ],
      };
      const [harnessJoint] = extractRapierJointsState(world, registry);

      // With worldCom at y=1.5 and anchor at y=0, lever = (0, -1.5, 0) -> (0,0,4) x (0,-1.5,0) = (+6, 0, 0)
      expect(adapterJoint.velocity).toBeCloseTo(6.0, 5);
      expect(harnessJoint!.velocity).toBeCloseTo(6.0, 5);
      expect(harnessJoint!.velocity).toBeCloseTo(adapterJoint.velocity, 12);
    } finally {
      adapter.dispose();
      world.free();
    }
  });

  it('PR #8 #4: cumulative unwrapped revolute angle across ±pi (> Math.PI) is preserved in stateDigest', () => {
    const identity = createP0FixtureIdentityHashes('unwrapped-angle-cross-pi');
    const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
    try {
      const bA = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      const bB = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic());
      const jd = RAPIER.JointData.revolute(
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
      );
      const j = world.createImpulseJoint(jd, bA, bB, true);
      const registry: HandleRegistry = {
        bodies: [
          { id: 'a', handle: bA.handle },
          { id: 'b', handle: bB.handle },
        ],
        colliders: [],
        joints: [
          {
            id: 'hinge',
            handle: j.handle,
            kind: 'revolute',
            bodyAId: 'a',
            bodyBId: 'b',
            axisLocalA: [1, 0, 0],
          },
        ],
      };

      // Rotate in +90 deg steps from 0 -> pi/2 -> pi -> 3*pi/2 (crosses +pi boundary)
      const stepAngles = [Math.PI / 2, Math.PI, (3 * Math.PI) / 2];
      const tracker = UnwrappedAngleTracker.fromWorld(world, registry);
      let finalJointState: { positionOrAngle: number; velocity: number; unwrappedAngle: number } | undefined;

      for (const theta of stepAngles) {
        const half = theta / 2;
        bB.setRotation({ x: Math.sin(half), y: 0, z: 0, w: Math.cos(half) }, true);
        tracker.updateFromWorld(world, registry, 1 / 240);
        finalJointState = extractRapierJointsState(world, registry, tracker)[0]!;
      }

      // Wrapped angle is -pi/2, while cumulative unwrapped angle is +3*pi/2 (> Math.PI)
      expect(finalJointState!.positionOrAngle).toBeCloseTo(-Math.PI / 2, 6);
      expect(finalJointState!.unwrappedAngle).toBeGreaterThan(Math.PI);
      expect(finalJointState!.unwrappedAngle).toBeCloseTo((3 * Math.PI) / 2, 6);

      // Verify stateDigest distinguishes +3*pi/2 from -pi/2 at the exact same wrapped pose
      const bodies = extractRapierBodiesState(world, registry);
      const withUnwrapped = computeStateDigestV1({
        identity,
        phase: STATE_PHASE_COMPETITION,
        tick: 10,
        bodies,
        joints: [finalJointState!],
      });
      const atNegHalfPi = computeStateDigestV1({
        identity,
        phase: STATE_PHASE_COMPETITION,
        tick: 10,
        bodies,
        joints: extractRapierJointsState(world, registry, new Map([['hinge', -Math.PI / 2]])),
      });
      expect(withUnwrapped.digestHex).not.toBe(atNegHalfPi.digestHex);

      // Parse Tag 2 payload directly from encoded bytes and confirm unwrappedAngle === +3*pi/2
      const dv = new DataView(
        withUnwrapped.bytes.buffer,
        withUnwrapped.bytes.byteOffset,
        withUnwrapped.bytes.byteLength,
      );
      let cursor = 211;
      // Skip Tag 1
      expect(dv.getUint16(cursor, true)).toBe(1);
      const tag1Len = dv.getUint32(cursor + 2, true);
      cursor += 6 + tag1Len;
      // Inspect Tag 2
      expect(dv.getUint16(cursor, true)).toBe(2);
      expect(dv.getUint32(cursor + 6, true)).toBe(1); // 1 joint
      const encodedWrapped = dv.getFloat64(cursor + 10, true);
      const encodedUnwrapped = dv.getFloat64(cursor + 26, true);
      expect(encodedWrapped).toBeCloseTo(-Math.PI / 2, 6);
      expect(encodedUnwrapped).toBeCloseTo((3 * Math.PI) / 2, 6);
    } finally {
      world.free();
    }
  });
});

describe('Wave 1: UnwrappedAngleTracker (U02/U04/U09) & BinaryStateWriter Bounds (U08)', () => {
  const buildSingleRevoluteWorld = () => {
    const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
    const bA = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const bB = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setCanSleep(false));
    const jd = RAPIER.JointData.revolute(
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
    );
    const j = world.createImpulseJoint(jd, bA, bB, true);
    const registry: HandleRegistry = {
      bodies: [
        { id: 'a', handle: bA.handle },
        { id: 'b', handle: bB.handle },
      ],
      colliders: [],
      joints: [
        {
          id: 'hinge',
          handle: j.handle,
          kind: 'revolute',
          bodyAId: 'a',
          bodyBId: 'b',
          axisLocalA: [1, 0, 0],
        },
      ],
    };
    const setAngle = (theta: number) => {
      const half = theta / 2;
      bB.setRotation({ x: Math.sin(half), y: 0, z: 0, w: Math.cos(half) }, true);
    };
    return { world, bA, bB, registry, setAngle };
  };

  it('U02/U04/U09: throws explicit Error when revolute unwrapped angle is omitted or missing', () => {
    const { world, registry } = buildSingleRevoluteWorld();
    try {
      // Omitting unwrappedAngles altogether must throw instead of fabricating wrapped angle
      expect(() => extractRapierJointsState(world, registry)).toThrow(
        /Missing cumulative unwrapped angle for revolute joint 'hinge'/,
      );
      // Empty Map must throw
      expect(() => extractRapierJointsState(world, registry, new Map())).toThrow(
        /Missing cumulative unwrapped angle for revolute joint 'hinge'/,
      );
      // Uninitialized tracker must throw
      expect(() => extractRapierJointsState(world, registry, new UnwrappedAngleTracker())).toThrow(
        /Missing cumulative unwrapped angle for revolute joint 'hinge'/,
      );
    } finally {
      world.free();
    }
  });

  it('U02/U04/U09: multi-revolution (3pi/2 vs -pi/2) produces distinct stateDigest and reversal across ±pi is exact', () => {
    const identity = createP0FixtureIdentityHashes('wave1-multi-rev-reversal');
    const { world, registry, setAngle } = buildSingleRevoluteWorld();
    try {
      const tracker = UnwrappedAngleTracker.fromWorld(world, registry);

      // Forward across +pi to +3pi/2 (and further to +5pi/2)
      for (const theta of [Math.PI / 2, Math.PI, (3 * Math.PI) / 2]) {
        setAngle(theta);
        tracker.updateFromWorld(world, registry, 1 / 240);
      }
      expect(tracker.get('hinge')).toBeCloseTo((3 * Math.PI) / 2, 6);
      const bodies = extractRapierBodiesState(world, registry);
      const digest3PiOver2 = computeStateDigestV1({
        identity,
        phase: STATE_PHASE_COMPETITION,
        tick: 3,
        bodies,
        joints: extractRapierJointsState(world, registry, tracker),
      });

      // Compare against fresh tracker initialized at -pi/2 (identical wrapped pose, 1 revolution behind)
      const trackerNegHalfPi = new UnwrappedAngleTracker().initJoint('hinge', -Math.PI / 2);
      const digestNegPiOver2 = computeStateDigestV1({
        identity,
        phase: STATE_PHASE_COMPETITION,
        tick: 3,
        bodies,
        joints: extractRapierJointsState(world, registry, trackerNegHalfPi),
      });
      expect(digest3PiOver2.digestHex).not.toBe(digestNegPiOver2.digestHex);

      // Reversal back across ±pi: 3pi/2 -> pi -> pi/2 -> 0 -> -pi/2 -> -pi -> -3pi/2
      for (const theta of [Math.PI, Math.PI / 2, 0, -Math.PI / 2, -Math.PI, (-3 * Math.PI) / 2]) {
        setAngle(theta);
        tracker.updateFromWorld(world, registry, 1 / 240);
      }
      expect(tracker.get('hinge')).toBeCloseTo((-3 * Math.PI) / 2, 6);
      expect(tracker.hasAliasRisk('hinge')).toBe(false);
    } finally {
      world.free();
    }
  });

  it('U02/U04/U09: detects unwrap alias risk at the 0.9*pi boundary (angle delta and omega*dt)', () => {
    const tracker = new UnwrappedAngleTracker().initJoint('hinge', 0);

    // Below boundary: 0.89 * pi -> no alias risk
    tracker.update(new Map([['hinge', 0.89 * Math.PI]]));
    expect(tracker.hasAliasRisk('hinge')).toBe(false);
    expect(tracker.getEntry('hinge')!.maxObservedAbsDelta).toBeCloseTo(0.89 * Math.PI, 12);

    // At/above boundary: delta = 0.90 * pi -> alias risk flagged
    tracker.initJoint('hinge', 0);
    tracker.update(new Map([['hinge', UNWRAP_ALIAS_THRESHOLD_RAD]]));
    expect(tracker.hasAliasRisk('hinge')).toBe(true);

    // Velocity-based alias risk: small angle step but |omega_rel| * dt >= 0.9 * pi
    tracker.initJoint('hinge', 0);
    const dt = 1 / 240;
    const highOmega = (UNWRAP_ALIAS_THRESHOLD_RAD / dt) * 1.01;
    tracker.update(new Map([['hinge', 0.05]]), new Map([['hinge', highOmega]]), dt);
    expect(tracker.hasAliasRisk('hinge')).toBe(true);
  });

  it('U02/U04/U09: checkpoint save -> pollute -> restore and rejected trial rollback preserve cumulative revolutions', () => {
    const identity = createP0FixtureIdentityHashes('wave1-checkpoint-rollback-rev');
    const { world, registry, setAngle } = buildSingleRevoluteWorld();
    try {
      const tracker = UnwrappedAngleTracker.fromWorld(world, registry);

      // Spin 1.5 full revolutions (+3pi)
      for (let k = 1; k <= 6; k++) {
        setAngle((k * Math.PI) / 2);
        tracker.updateFromWorld(world, registry, 1 / 240);
      }
      expect(tracker.get('hinge')).toBeCloseTo(3 * Math.PI, 6);

      // 1. Rejected trial rollback via clone()
      const speculative = tracker.clone();
      for (let k = 7; k <= 10; k++) {
        setAngle((k * Math.PI) / 2);
        speculative.updateFromWorld(world, registry, 1 / 240);
      }
      expect(speculative.get('hinge')).toBeCloseTo(5 * Math.PI, 6);
      // Roll back by discarding speculative clone -> original tracker untouched at 3*pi
      expect(tracker.get('hinge')).toBeCloseTo(3 * Math.PI, 6);

      // Restore body pose back to 3*pi before taking checkpoint
      setAngle(3 * Math.PI);
      const savedWorldCp = captureCheckpoint(world, registry);
      const savedTrackerSnap = tracker.snapshot();
      const digestAtSave = computeStateDigestV1({
        identity,
        phase: STATE_PHASE_COMPETITION,
        tick: 6,
        bodies: extractRapierBodiesState(world, registry),
        joints: extractRapierJointsState(world, registry, tracker),
      }).digestHex;

      // 2. Pollute both world and tracker by spinning 2 extra revolutions (+7pi)
      for (let k = 7; k <= 14; k++) {
        setAngle((k * Math.PI) / 2);
        tracker.updateFromWorld(world, registry, 1 / 240);
      }
      expect(tracker.get('hinge')).toBeCloseTo(7 * Math.PI, 6);

      // Restore world checkpoint + tracker snapshot
      const restored = restoreCheckpoint(RAPIER, savedWorldCp);
      try {
        tracker.restore(savedTrackerSnap);
        expect(tracker.get('hinge')).toBeCloseTo(3 * Math.PI, 6);
        const digestAfterRestore = computeStateDigestV1({
          identity,
          phase: STATE_PHASE_COMPETITION,
          tick: 6,
          bodies: extractRapierBodiesState(restored.world, restored.reboundRegistry),
          joints: extractRapierJointsState(restored.world, restored.reboundRegistry, tracker),
        }).digestHex;
        expect(digestAfterRestore).toBe(digestAtSave);
      } finally {
        restored.world.free();
      }
    } finally {
      world.free();
    }
  });

  it('U08: BinaryStateWriter handles initialCapacity=0 and 1 without infinite loop, rejects invalid capacities, and enforces overflow guard', () => {
    // initialCapacity=0 must grow cleanly instead of looping infinitely on 0 * 2
    const w0 = new BinaryStateWriter(0);
    w0.writeU8(0xab);
    w0.writeU32LE(0x12345678);
    w0.writeF64LE(3.5);
    const out0 = w0.toUint8Array();
    expect(out0.byteLength).toBe(1 + 4 + 8);
    expect(out0[0]).toBe(0xab);
    const dv0 = new DataView(out0.buffer, out0.byteOffset, out0.byteLength);
    expect(dv0.getUint32(1, true)).toBe(0x12345678);
    expect(dv0.getFloat64(5, true)).toBe(3.5);

    // initialCapacity=1 grows across multi-byte writes
    const w1 = new BinaryStateWriter(1);
    w1.writeBytes(new Uint8Array(200).fill(0x5a));
    expect(w1.toUint8Array().byteLength).toBe(200);
    expect(w1.toUint8Array()[199]).toBe(0x5a);

    // Invalid initialCapacity values rejected
    expect(() => new BinaryStateWriter(-1)).toThrow(RangeError);
    expect(() => new BinaryStateWriter(Number.NaN)).toThrow(RangeError);
    expect(() => new BinaryStateWriter(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => new BinaryStateWriter(1.5)).toThrow(RangeError);
    expect(() => new BinaryStateWriter(BINARY_STATE_WRITER_MAX_CAPACITY + 1)).toThrow(RangeError);

    // Overflow guard with bounded maxCapacity
    const bounded = new BinaryStateWriter(0, 16);
    bounded.writeBytes(new Uint8Array(16).fill(0x11));
    expect(bounded.toUint8Array().byteLength).toBe(16);
    expect(() => bounded.writeU8(0x22)).toThrow(/capacity overflow/i);
  });
});

describe('Adapter-Backed CF01 & Checkpoint Security / Integrity (RapierPhysicsAdapter)', () => {
  const buildAdapterScenario = (gravity?: readonly [number, number, number]) => {
    const adapter = new RapierPhysicsAdapter(gravity ? { gravity } : undefined);
    adapter.createBody({ id: 'ground', type: 'fixed', translation: [0, -0.5, 0] });
    adapter.createCollider({
      id: 'ground_col',
      bodyId: 'ground',
      shape: { kind: 'box', halfExtents: [10, 0.5, 10] },
      frictionMu: 0.85,
      activeEvents: 'collision',
    });

    adapter.createBody({ id: 'chassis', type: 'dynamic', translation: [0, 0.35, 0], canSleep: false });
    adapter.createCollider({
      id: 'chassis_col',
      bodyId: 'chassis',
      shape: { kind: 'box', halfExtents: [0.2, 0.08, 0.3] },
      frictionMu: 0.35,
      density: 400,
      activeEvents: 'collision',
    });

    adapter.createBody({ id: 'wheel', type: 'dynamic', translation: [0.28, 0.25, 0], canSleep: false });
    adapter.createCollider({
      id: 'wheel_col',
      bodyId: 'wheel',
      shape: { kind: 'cylinderX', halfLength: 0.04, radius: 0.14 },
      frictionMu: 0.95,
      density: 600,
      activeEvents: 'collision',
    });

    adapter.createJoint({
      id: 'axle',
      kind: 'revolute',
      bodyA: 'chassis',
      bodyB: 'wheel',
      anchorA: [0.28, -0.1, 0],
      anchorB: [0, 0, 0],
      axisA: [1, 0, 0],
      contactsEnabled: false,
    });
    return adapter;
  };

  it('produces 10x bit-identical Spec 9.1 stateDigest on every tick via RapierPhysicsAdapter', () => {
    const RUNS = 10;
    const TICKS = 90;
    const identity = createP0FixtureIdentityHashes('adapter-cf01-10x');

    let baselineTickDigests: string[] | null = null;
    let baselineFinalCkptSha: string | null = null;

    for (let run = 0; run < RUNS; run++) {
      const adapter = buildAdapterScenario();
      try {
        const activePairs = new Set<string>();
        const tickDigests: string[] = [];

        for (let tick = 0; tick < TICKS; tick++) {
          adapter.clearForcesAndTorques();
          adapter.applyEqualOppositeTorquePair({ jointId: 'axle', torque: -2.0 });
          adapter.stepOuterTick();

          const events = adapter.drainContactEvents();
          const startedThisTick = new Set<string>();
          for (const ev of events) {
            if (ev.kind === 'collision' && ev.colliderA !== null && ev.colliderB !== null) {
              const pairKey = `${ev.colliderA}|${ev.colliderB}`;
              if (ev.started) {
                activePairs.add(pairKey);
                startedThisTick.add(ev.colliderA);
                startedThisTick.add(ev.colliderB);
              } else {
                activePairs.delete(pairKey);
              }
            }
          }

          const activeColliders = new Set<string>();
          for (const pairKey of activePairs) {
            const sep = pairKey.indexOf('|');
            activeColliders.add(pairKey.slice(0, sep));
            activeColliders.add(pairKey.slice(sep + 1));
          }

          const bodies: BodyDigestRecord[] = adapter.getBodyIds().map((id) => {
            const s = adapter.getBodyState(id);
            return {
              position: s.translation,
              rotation: s.rotation,
              linvel: s.linvel,
              angvel: s.angvel,
              isSleeping: s.isSleeping,
            };
          });
          const joints = adapter.getJointIds().map((id) => {
            const js = adapter.getJointState(id);
            return {
              positionOrAngle: js.position,
              velocity: js.velocity,
              unwrappedAngle: js.position,
            };
          });
          const contacts: PartContactDigestRecord[] = adapter.getColliderIds().map((id) => {
            const contactNow = activeColliders.has(id);
            return {
              latchedContact: contactNow || startedThisTick.has(id),
              contactNow,
            };
          });

          const digest = computeStateDigestV1({
            identity,
            phase: STATE_PHASE_COMPETITION,
            tick: tick + 1,
            bodies,
            joints,
            contacts,
          });
          tickDigests.push(digest.digestHex);
        }

        const cp = adapter.takeCheckpoint();
        const ckptSha = sha256Hex(cp.worldBytes);

        if (baselineTickDigests === null) {
          baselineTickDigests = tickDigests;
          baselineFinalCkptSha = ckptSha;
        } else {
          for (let t = 0; t < TICKS; t++) {
            expect(tickDigests[t], `adapter run ${run} diverged at tick ${t + 1}`).toBe(
              baselineTickDigests[t],
            );
          }
          expect(ckptSha, `adapter run ${run} checkpoint SHA mismatch`).toBe(baselineFinalCkptSha);
        }
      } finally {
        adapter.dispose();
      }
    }
  });

  it('rejects foreign checkpoints from another RapierPhysicsAdapter instance', () => {
    const adapterA = buildAdapterScenario();
    const adapterB = buildAdapterScenario();
    try {
      adapterA.stepOuterTick();
      const cpFromA = adapterA.takeCheckpoint();
      const chassisBefore = adapterB.getBodyState('chassis');

      expect(() => adapterB.restoreCheckpoint(cpFromA)).toThrow();
      // Live world on adapterB must remain intact
      expect(adapterB.getBodyState('chassis')).toEqual(chassisBefore);
    } finally {
      adapterA.dispose();
      adapterB.dispose();
    }
  });

  it('protects against caller mutation of checkpoint.worldBytes', () => {
    const adapter = buildAdapterScenario();
    try {
      adapter.stepOuterTick();
      const cp = adapter.takeCheckpoint();
      const refChassis = adapter.getBodyState('chassis');

      // Advance world, then corrupt exposed checkpoint.worldBytes in place
      for (let i = 0; i < 10; i++) adapter.stepOuterTick();
      const bytes = cp.worldBytes as Uint8Array;
      const mid = Math.floor(bytes.byteLength / 2);
      bytes[0] = (bytes[0]! ^ 0xff) & 0xff;
      bytes[mid] = (bytes[mid]! ^ 0xff) & 0xff;

      // Must either reject tampered bytes by throwing OR restore exact uncorrupted internal snapshot
      let threw = false;
      try {
        adapter.restoreCheckpoint(cp);
      } catch {
        threw = true;
      }
      if (!threw) {
        expect(adapter.getBodyState('chassis')).toEqual(refChassis);
      } else {
        // Live world must remain usable after failed restore
        expect(adapter.getRapierBody('chassis').isValid()).toBe(true);
      }
    } finally {
      adapter.dispose();
    }
  });

  it('rejects checkpoints with mismatched gravity', () => {
    const earthAdapter = buildAdapterScenario([0, -9.80665, 0]);
    const moonAdapter = buildAdapterScenario([0, -1.62, 0]);
    try {
      moonAdapter.stepOuterTick();
      const moonCp = moonAdapter.takeCheckpoint();
      const earthBefore = earthAdapter.getBodyState('chassis');

      expect(() => earthAdapter.restoreCheckpoint(moonCp)).toThrow();
      expect(earthAdapter.getBodyState('chassis')).toEqual(earthBefore);
    } finally {
      earthAdapter.dispose();
      moonAdapter.dispose();
    }
  });
});
