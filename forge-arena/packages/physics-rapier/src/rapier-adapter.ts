import RAPIER from '@dimforge/rapier3d-deterministic';
import {
  BinaryWriter,
  assertFinite,
  canonicalizeQuatSignOnly,
  normalizeZero,
  quatConj,
  quatIdentity,
  quatMul,
  quatNormalize,
  quatRotateVec3,
  sha256Hex,
  vec3Cross,
  vec3Dot,
  vec3Norm,
  vec3Normalize,
  vec3Sub,
} from '@forge-arena/math';
import { getEngineMetadata, readWasmLinearMemoryBytes } from './metadata.js';
import {
  DEFAULT_P0_WORLD_CONFIG,
  type ActiveContactSummary,
  type BodyId,
  type ColliderDesc,
  type ColliderId,
  type CombineRule,
  type ContactEvent,
  type ContactForceEvent,
  type EngineHandle,
  type EngineMetadata,
  type HandleMappingSnapshot,
  type JointCheckpointState,
  type JointDesc,
  type JointId,
  type JointState,
  type PassiveBrakeCommand,
  type PhysicsAdapter,
  type PhysicsCheckpoint,
  type PhysicsWorldConfig,
  type Quat,
  type RawJointMotorCommand,
  type RigidBodyDesc,
  type RigidBodyState,
  type SymMat3,
  type Transform,
  type TriMeshFlagMode,
  type Vec3,
  type WasmMemoryMetrics,
} from './types.js';

/**
 * Rotation mapping Rapier's native cylinder local +Y axis onto FORGE ARENA's unified +X axis:
 * Rotation of -90 deg around +Z: (0, 1, 0) -> (1, 0, 0).
 */
const Q_Y_TO_X: Quat = [0, 0, -Math.SQRT1_2, Math.SQRT1_2];

const TEXT_ENCODER = new TextEncoder();
const ZERO_HASH_32 = new Uint8Array(32);

function hexToBytes32(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(`Expected 64-char hex SHA-256 string, got: ${hex}`);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

interface InternalJointMeta {
  readonly id: JointId;
  readonly kind: 'fixed' | 'hinge' | 'slider';
  readonly bodyA: BodyId;
  readonly bodyB: BodyId;
  readonly anchorA: Vec3;
  readonly anchorB: Vec3;
  readonly axisA: Vec3;
  readonly axisB: Vec3;
  readonly frameA: Quat;
  readonly frameB: Quat;
  readonly zeroOffsetM: number;
  limits: readonly [number, number] | null;
  unwrapAngleRad: number;
  prevRelQuat: Quat;
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function toRapierCombineRule(rule: CombineRule): RAPIER.CoefficientCombineRule {
  switch (rule) {
    case 'average':
      return RAPIER.CoefficientCombineRule.Average;
    case 'min':
      return RAPIER.CoefficientCombineRule.Min;
    case 'multiply':
      return RAPIER.CoefficientCombineRule.Multiply;
    case 'max':
      return RAPIER.CoefficientCombineRule.Max;
  }
}

function toRapierTriMeshFlags(mode: TriMeshFlagMode): RAPIER.TriMeshFlags | undefined {
  switch (mode) {
    case 'none':
      return undefined;
    case 'fixInternalEdges':
      return RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES;
    case 'fixInternalEdgesTwoSided':
      return RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES_TWO_SIDED;
  }
}

function separateDegenerateComponent(
  a: number,
  b: number,
  c: number,
  tol: number,
  eps: number,
): number {
  const dir = b >= a ? 1 : -1;
  const primary = b + dir * eps;
  if (primary > 0 && Math.abs(primary - c) >= tol) {
    return primary;
  }
  const opposite = b - dir * eps;
  if (opposite > 0 && Math.abs(opposite - c) >= tol && Math.abs(opposite - a) >= tol) {
    return opposite;
  }
  return b + 2 * eps;
}

/**
 * Workaround for an upstream Rapier 0.21.0 (`nalgebra::SymmetricEigen`) bug:
 * when a body has a double-degenerate principal inertia tensor (exactly 2 of 3
 * components equal within tol, e.g., an axisymmetric wheel) and a rotated collider
 * (such as `cylinderX` with `Q_Y_TO_X`, even at `density = 0`) is attached,
 * `recomputeMassPropertiesFromColliders()` can corrupt the inertia axes (swapping
 * I_x and I_y by 90 deg). Triple-degenerate (spherical) and already-distinct tensors
 * are left untouched. For a non-triple double-degenerate pair (|a - b| < 1e-6 * maxComp),
 * the higher-index component is nudged away from its partner by 2e-6 * maxComp while
 * preserving positivity and separation from the third component.
 */
function breakDoubleDegenerateInertia(inertia: Vec3): Vec3 {
  const ix = assertFinite(inertia[0], 'principalInertia.x');
  const iy = assertFinite(inertia[1], 'principalInertia.y');
  const iz = assertFinite(inertia[2], 'principalInertia.z');
  const maxComp = Math.max(Math.abs(ix), Math.abs(iy), Math.abs(iz));
  if (maxComp === 0) {
    return [ix, iy, iz];
  }
  const tol = 1e-6 * maxComp;
  const eq01 = Math.abs(ix - iy) < tol;
  const eq02 = Math.abs(ix - iz) < tol;
  const eq12 = Math.abs(iy - iz) < tol;
  // Triple-degenerate (spherical) is rotation-invariant and unaffected.
  if (eq01 && eq02 && eq12) {
    return [ix, iy, iz];
  }
  const eps = 2e-6 * maxComp;
  if (eq01 && !eq02 && !eq12) {
    return [ix, separateDegenerateComponent(ix, iy, iz, tol, eps), iz];
  }
  if (eq02 && !eq01 && !eq12) {
    return [ix, iy, separateDegenerateComponent(ix, iz, iy, tol, eps)];
  }
  if (eq12 && !eq01 && !eq02) {
    return [ix, iy, separateDegenerateComponent(iy, iz, ix, tol, eps)];
  }
  return [ix, iy, iz];
}

function toRapierVec(v: Vec3): RAPIER.Vector {
  assertFinite(v[0], 'vec.x');
  assertFinite(v[1], 'vec.y');
  assertFinite(v[2], 'vec.z');
  return { x: normalizeZero(v[0]), y: normalizeZero(v[1]), z: normalizeZero(v[2]) };
}

function toRapierQuat(q: Quat): RAPIER.Rotation {
  assertFinite(q[0], 'quat.x');
  assertFinite(q[1], 'quat.y');
  assertFinite(q[2], 'quat.z');
  assertFinite(q[3], 'quat.w');
  return {
    x: normalizeZero(q[0]),
    y: normalizeZero(q[1]),
    z: normalizeZero(q[2]),
    w: normalizeZero(q[3]),
  };
}

function pairKey(h1: EngineHandle, h2: EngineHandle): string {
  return h1 <= h2 ? `${h1}:${h2}` : `${h2}:${h1}`;
}

/**
 * Builds a right-handed unit quaternion whose local +X axis maps to `unitX`.
 */
function quatAlignXToAxis(unitX: Vec3): Quat {
  const x = vec3Normalize(unitX);
  const ref: Vec3 = Math.abs(x[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const z = vec3Normalize(vec3Cross(x, ref));
  const y = vec3Cross(z, x);
  return quatFromBasis(x, y, z);
}

/**
 * Converts a right-handed orthonormal basis (columns x, y, z) to a unit quaternion [x, y, z, w].
 */
function quatFromBasis(x: Vec3, y: Vec3, z: Vec3): Quat {
  const m00 = x[0];
  const m01 = y[0];
  const m02 = z[0];
  const m10 = x[1];
  const m11 = y[1];
  const m12 = z[1];
  const m20 = x[2];
  const m21 = y[2];
  const m22 = z[2];
  const trace = m00 + m11 + m22;
  let qx: number;
  let qy: number;
  let qz: number;
  let qw: number;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2.0;
    qw = 0.25 * s;
    qx = (m21 - m12) / s;
    qy = (m02 - m20) / s;
    qz = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2.0;
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2.0;
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2.0;
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }
  return quatNormalize([qx, qy, qz, qw]);
}

/**
 * Builds local frame on body B whose +X axis is `unitAxisB` and whose Y/Z axes match
 * body A's joint frame in the initial world configuration (preventing twist preload).
 */
function alignFrameBToInitialWorld(
  qA: Quat,
  frameA: Quat,
  qB: Quat,
  unitAxisB: Vec3,
): Quat {
  const xB = vec3Normalize(unitAxisB);
  const worldFrameA = quatMul(qA, frameA);
  const worldY = quatRotateVec3(worldFrameA, [0, 1, 0]);
  const qBInv = quatConj(qB);
  const desiredYB = quatRotateVec3(qBInv, worldY);
  const proj = vec3Dot(desiredYB, xB);
  const orthoY: Vec3 = [
    desiredYB[0] - proj * xB[0],
    desiredYB[1] - proj * xB[1],
    desiredYB[2] - proj * xB[2],
  ];
  const orthoNorm = vec3Norm(orthoY);
  if (orthoNorm < 1e-6) {
    return quatAlignXToAxis(xB);
  }
  const yB: Vec3 = [orthoY[0] / orthoNorm, orthoY[1] / orthoNorm, orthoY[2] / orthoNorm];
  const zB = vec3Normalize(vec3Cross(xB, yB));
  const yBExact = vec3Cross(zB, xB);
  return quatFromBasis(xB, yBExact, zB);
}

function writeUtf8(writer: BinaryWriter, text: string): void {
  const bytes = TEXT_ENCODER.encode(text);
  writer.writeU32(bytes.byteLength);
  writer.writeBytes(bytes);
}

function writeSection(outer: BinaryWriter, tag: number, payload: Uint8Array): void {
  outer.writeU16(tag);
  outer.writeU32(payload.byteLength);
  outer.writeBytes(payload);
}

function readJsHeapUsedBytes(): number | null {
  const perf = globalThis.performance as unknown as {
    memory?: { usedJSHeapSize?: number };
  };
  const used = perf?.memory?.usedJSHeapSize;
  return typeof used === 'number' && Number.isFinite(used) ? used : null;
}

export class RapierPhysicsAdapter implements PhysicsAdapter {
  private readonly config: PhysicsWorldConfig;
  private world: RAPIER.World;
  private readonly eventQueue: RAPIER.EventQueue;
  private readonly serializationPipeline: RAPIER.SerializationPipeline;
  private readonly rawGravity: ReturnType<typeof RAPIER.VectorOps.intoRaw>;
  private disposed = false;

  private readonly bodyIdToHandle = new Map<BodyId, EngineHandle>();
  private readonly handleToBodyId = new Map<EngineHandle, BodyId>();
  private readonly bodyHasExplicitMass = new Map<BodyId, boolean>();
  private bodyCanonicalOrder: BodyId[] = [];

  private readonly colliderIdToHandle = new Map<ColliderId, EngineHandle>();
  private readonly handleToColliderId = new Map<EngineHandle, ColliderId>();
  private readonly colliderToBodyId = new Map<ColliderId, BodyId>();
  private readonly colliderIsSensor = new Map<ColliderId, boolean>();
  private readonly colliderIsTriMesh = new Map<ColliderId, boolean>();
  private readonly engineWasmHash32: Uint8Array;

  private readonly jointIdToHandle = new Map<JointId, EngineHandle>();
  private readonly handleToJointId = new Map<EngineHandle, JointId>();
  private readonly jointMeta = new Map<JointId, InternalJointMeta>();

  private readonly excludedColliderPairs = new Set<string>();
  private readonly colliderExclusionCounts = new Map<EngineHandle, number>();

  private nextCheckpointId = 1;
  private readonly liveCheckpointIds = new Set<number>();

  // Reusable scratch targets for zero-allocation Rapier getters (non-SdpMatrix3)
  private readonly tmpPos: RAPIER.Vector = { x: 0, y: 0, z: 0 };
  private readonly tmpRot: RAPIER.Rotation = { x: 0, y: 0, z: 0, w: 1 };
  private readonly tmpLinvel: RAPIER.Vector = { x: 0, y: 0, z: 0 };
  private readonly tmpAngvel: RAPIER.Vector = { x: 0, y: 0, z: 0 };
  private readonly tmpWorldCom: RAPIER.Vector = { x: 0, y: 0, z: 0 };
  private readonly tmpLocalCom: RAPIER.Vector = { x: 0, y: 0, z: 0 };
  private readonly tmpPrincipalInertia: RAPIER.Vector = { x: 0, y: 0, z: 0 };
  private readonly tmpPrincipalFrame: RAPIER.Rotation = { x: 0, y: 0, z: 0, w: 1 };
  private readonly tmpNormal: RAPIER.Vector = { x: 0, y: 0, z: 0 };
  private readonly tmpForce: RAPIER.Vector = { x: 0, y: 0, z: 0 };
  private readonly tmpForceDir: RAPIER.Vector = { x: 0, y: 0, z: 0 };

  private readonly physicsHooks: RAPIER.PhysicsHooks;

  constructor(config?: Partial<PhysicsWorldConfig>) {
    const merged: PhysicsWorldConfig = {
      ...DEFAULT_P0_WORLD_CONFIG,
      ...config,
      gravity: config?.gravity
        ? [config.gravity[0], config.gravity[1], config.gravity[2]]
        : [
            DEFAULT_P0_WORLD_CONFIG.gravity[0],
            DEFAULT_P0_WORLD_CONFIG.gravity[1],
            DEFAULT_P0_WORLD_CONFIG.gravity[2],
          ],
    };

    assertFinite(merged.gravity[0], 'gravity.x');
    assertFinite(merged.gravity[1], 'gravity.y');
    assertFinite(merged.gravity[2], 'gravity.z');
    assertFinite(merged.substepDt, 'substepDt');
    if (merged.substepDt <= 0) {
      throw new Error(`substepDt must be > 0, got ${merged.substepDt}`);
    }

    this.config = merged;
    this.engineWasmHash32 = hexToBytes32(getEngineMetadata(merged).wasmSha256);
    this.world = new RAPIER.World({
      x: merged.gravity[0],
      y: merged.gravity[1],
      z: merged.gravity[2],
    });
    this.applyWorldConfig(this.world);

    this.eventQueue = new RAPIER.EventQueue(true);
    this.serializationPipeline = new RAPIER.SerializationPipeline();
    this.rawGravity = RAPIER.VectorOps.intoRaw({
      x: merged.gravity[0],
      y: merged.gravity[1],
      z: merged.gravity[2],
    });

    const excludedSet = this.excludedColliderPairs;
    this.physicsHooks = {
      filterContactPair(
        collider1: RAPIER.ColliderHandle,
        collider2: RAPIER.ColliderHandle,
      ): RAPIER.SolverFlags | null {
        if (excludedSet.has(pairKey(collider1, collider2))) {
          return RAPIER.SolverFlags.EMPTY;
        }
        return RAPIER.SolverFlags.COMPUTE_IMPULSE;
      },
      filterIntersectionPair(): boolean {
        return true;
      },
    };
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('RapierPhysicsAdapter has been disposed');
    }
  }

  private applyWorldConfig(world: RAPIER.World): void {
    world.timestep = this.config.substepDt;
    world.numSolverIterations = this.config.solverIterations;
    world.numInternalPgsIterations = this.config.internalPgsIterations;
    world.maxCcdSubsteps = this.config.maxCcdSubsteps;
    world.lengthUnit = this.config.lengthUnit;
    world.integrationParameters.normalizedAllowedLinearError =
      this.config.normalizedAllowedLinearError;
    world.integrationParameters.normalizedPredictionDistance =
      this.config.normalizedPredictionDistance;
    if (this.config.contactNaturalFrequency !== undefined) {
      world.integrationParameters.contact_natural_frequency =
        this.config.contactNaturalFrequency;
    }
    world.profilerEnabled = false;
  }

  private requireBody(id: BodyId): RAPIER.RigidBody {
    const handle = this.bodyIdToHandle.get(id);
    if (handle === undefined) {
      throw new Error(`Unknown body id: ${id}`);
    }
    const body = this.world.getRigidBody(handle);
    if (!body || !body.isValid()) {
      throw new Error(`Invalid Rapier RigidBody handle ${handle} for id: ${id}`);
    }
    return body;
  }

  private requireCollider(id: ColliderId): RAPIER.Collider {
    const handle = this.colliderIdToHandle.get(id);
    if (handle === undefined) {
      throw new Error(`Unknown collider id: ${id}`);
    }
    const collider = this.world.getCollider(handle);
    if (!collider || !collider.isValid()) {
      throw new Error(`Invalid Rapier Collider handle ${handle} for id: ${id}`);
    }
    return collider;
  }

  private requireJoint(id: JointId): { joint: RAPIER.ImpulseJoint; meta: InternalJointMeta } {
    const handle = this.jointIdToHandle.get(id);
    const meta = this.jointMeta.get(id);
    if (handle === undefined || !meta) {
      throw new Error(`Unknown joint id: ${id}`);
    }
    const joint = this.world.getImpulseJoint(handle);
    if (!joint || !joint.isValid()) {
      throw new Error(`Invalid Rapier ImpulseJoint handle ${handle} for id: ${id}`);
    }
    return { joint, meta };
  }

  private readBodyQuat(body: RAPIER.RigidBody): Quat {
    const r = body.rotation(this.tmpRot);
    return quatNormalize([r.x, r.y, r.z, r.w]);
  }

  private computeRelativeJointQuat(meta: InternalJointMeta): Quat {
    const bodyA = this.requireBody(meta.bodyA);
    const bodyB = this.requireBody(meta.bodyB);
    const qA = this.readBodyQuat(bodyA);
    const qB = this.readBodyQuat(bodyB);
    const worldFrameA = quatMul(qA, meta.frameA);
    const worldFrameB = quatMul(qB, meta.frameB);
    return quatNormalize(quatMul(quatConj(worldFrameA), worldFrameB));
  }

  private updateHingeUnwrapAngles(): void {
    for (const meta of this.jointMeta.values()) {
      if (meta.kind !== 'hinge') continue;
      const currRel = this.computeRelativeJointQuat(meta);
      const delta = quatMul(quatConj(meta.prevRelQuat), currRel);
      const sign = delta[3] < 0 ? -1 : 1;
      const dx = delta[0] * sign;
      const dw = delta[3] * sign;
      const deltaTheta = 2.0 * Math.atan2(dx, dw);
      meta.unwrapAngleRad = normalizeZero(meta.unwrapAngleRad + deltaTheta);
      meta.prevRelQuat = currRel;
    }
  }

  private syncAllJointPrevRelQuats(): void {
    for (const meta of this.jointMeta.values()) {
      if (meta.kind !== 'hinge') continue;
      meta.prevRelQuat = this.computeRelativeJointQuat(meta);
    }
  }

  getMetadata(): EngineMetadata {
    this.assertNotDisposed();
    return getEngineMetadata(this.config);
  }

  getMemoryMetrics(): WasmMemoryMetrics {
    this.assertNotDisposed();
    return {
      wasmLinearMemoryBytes: readWasmLinearMemoryBytes(),
      jsHeapUsedBytes: readJsHeapUsedBytes(),
      activeBodies: this.bodyIdToHandle.size,
      activeColliders: this.colliderIdToHandle.size,
      activeJoints: this.jointIdToHandle.size,
      liveCheckpoints: this.liveCheckpointIds.size,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.bodyIdToHandle.clear();
    this.handleToBodyId.clear();
    this.bodyHasExplicitMass.clear();
    this.bodyCanonicalOrder = [];
    this.colliderIdToHandle.clear();
    this.handleToColliderId.clear();
    this.colliderToBodyId.clear();
    this.colliderIsSensor.clear();
    this.colliderIsTriMesh.clear();
    this.jointIdToHandle.clear();
    this.handleToJointId.clear();
    this.jointMeta.clear();
    this.excludedColliderPairs.clear();
    this.colliderExclusionCounts.clear();
    this.liveCheckpointIds.clear();

    this.eventQueue.free();
    this.serializationPipeline.free();
    this.rawGravity.free();
    this.world.free();
  }

  createBody(desc: RigidBodyDesc): BodyId {
    this.assertNotDisposed();
    if (this.bodyIdToHandle.has(desc.id)) {
      throw new Error(`Duplicate body id: ${desc.id}`);
    }

    let rbDesc: RAPIER.RigidBodyDesc;
    switch (desc.kind) {
      case 'dynamic':
        rbDesc = RAPIER.RigidBodyDesc.dynamic();
        break;
      case 'fixed':
        rbDesc = RAPIER.RigidBodyDesc.fixed();
        break;
      case 'kinematicPosition':
        rbDesc = RAPIER.RigidBodyDesc.kinematicPositionBased();
        break;
      case 'kinematicVelocity':
        rbDesc = RAPIER.RigidBodyDesc.kinematicVelocityBased();
        break;
    }

    const q = quatNormalize(desc.pose.q);
    rbDesc
      .setTranslation(
        assertFinite(desc.pose.p[0], 'pose.p.x'),
        assertFinite(desc.pose.p[1], 'pose.p.y'),
        assertFinite(desc.pose.p[2], 'pose.p.z'),
      )
      .setRotation(toRapierQuat(q))
      .setCanSleep(desc.canSleep ?? this.config.canSleepDefault)
      .setCcdEnabled(desc.ccdEnabled ?? false)
      .setLinearDamping(desc.linearDamping ?? 0.0)
      .setAngularDamping(desc.angularDamping ?? 0.0);

    if (desc.linvel) {
      rbDesc.setLinvel(
        assertFinite(desc.linvel[0], 'linvel.x'),
        assertFinite(desc.linvel[1], 'linvel.y'),
        assertFinite(desc.linvel[2], 'linvel.z'),
      );
    }
    if (desc.angvel) {
      rbDesc.setAngvel(toRapierVec(desc.angvel));
    }
    if (desc.enabledTranslations) {
      rbDesc.enabledTranslations(
        desc.enabledTranslations[0],
        desc.enabledTranslations[1],
        desc.enabledTranslations[2],
      );
    }
    if (desc.enabledRotations) {
      rbDesc.enabledRotations(
        desc.enabledRotations[0],
        desc.enabledRotations[1],
        desc.enabledRotations[2],
      );
    }

    if (desc.massProperties) {
      const mp = desc.massProperties;
      assertFinite(mp.massKg, 'massKg');
      if (mp.massKg <= 0) {
        throw new Error(`Explicit massKg must be > 0 for body ${desc.id}, got ${mp.massKg}`);
      }
      const principalInertia = breakDoubleDegenerateInertia(mp.principalInertia);
      rbDesc.setAdditionalMassProperties(
        mp.massKg,
        toRapierVec(mp.localCom),
        toRapierVec(principalInertia),
        toRapierQuat(quatNormalize(mp.principalFrame)),
      );
      this.bodyHasExplicitMass.set(desc.id, true);
    } else {
      this.bodyHasExplicitMass.set(desc.id, false);
    }

    const body = this.world.createRigidBody(rbDesc);
    if (desc.massProperties) {
      // Workaround for Rapier 0.21.0: setAdditionalMassProperties() is not materialized into
      // mass()/principalInertia()/effectiveAngularInertia() until recomputeMassPropertiesFromColliders()
      // runs, leaving collider-less bodies reporting 0 mass and inertia.
      body.recomputeMassPropertiesFromColliders();
    }
    this.bodyIdToHandle.set(desc.id, body.handle);
    this.handleToBodyId.set(body.handle, desc.id);
    this.bodyCanonicalOrder.push(desc.id);
    this.bodyCanonicalOrder.sort(compareCodePoint);
    return desc.id;
  }

  removeBody(id: BodyId): void {
    this.assertNotDisposed();
    const body = this.requireBody(id);
    const bodyHandle = body.handle;

    // Clean up attached colliders from JS maps
    for (const [colId, ownerBodyId] of Array.from(this.colliderToBodyId.entries())) {
      if (ownerBodyId === id) {
        const colHandle = this.colliderIdToHandle.get(colId);
        if (colHandle !== undefined) {
          this.removeExclusionEntriesForHandle(colHandle);
          this.handleToColliderId.delete(colHandle);
        }
        this.colliderIdToHandle.delete(colId);
        this.colliderToBodyId.delete(colId);
        this.colliderIsSensor.delete(colId);
        this.colliderIsTriMesh.delete(colId);
      }
    }

    // Clean up attached joints from JS maps
    for (const [jointId, meta] of Array.from(this.jointMeta.entries())) {
      if (meta.bodyA === id || meta.bodyB === id) {
        const jh = this.jointIdToHandle.get(jointId);
        if (jh !== undefined) {
          this.handleToJointId.delete(jh);
        }
        this.jointIdToHandle.delete(jointId);
        this.jointMeta.delete(jointId);
      }
    }

    this.world.removeRigidBody(body);
    this.bodyIdToHandle.delete(id);
    this.handleToBodyId.delete(bodyHandle);
    this.bodyHasExplicitMass.delete(id);
    this.bodyCanonicalOrder = this.bodyCanonicalOrder.filter((b) => b !== id);
  }

  createCollider(desc: ColliderDesc): ColliderId {
    this.assertNotDisposed();
    if (this.colliderIdToHandle.has(desc.id)) {
      throw new Error(`Duplicate collider id: ${desc.id}`);
    }
    const parentBody = this.requireBody(desc.bodyId);

    const localP: Vec3 = desc.localPose ? desc.localPose.p : [0, 0, 0];
    let localQ: Quat = desc.localPose ? quatNormalize(desc.localPose.q) : quatIdentity();

    let coDesc: RAPIER.ColliderDesc;
    switch (desc.shape.kind) {
      case 'box': {
        const [hx, hy, hz] = desc.shape.halfExtents;
        coDesc = RAPIER.ColliderDesc.cuboid(
          assertFinite(hx, 'box.hx'),
          assertFinite(hy, 'box.hy'),
          assertFinite(hz, 'box.hz'),
        );
        break;
      }
      case 'cylinderX': {
        coDesc = RAPIER.ColliderDesc.cylinder(
          assertFinite(desc.shape.halfLength, 'cylinderX.halfLength'),
          assertFinite(desc.shape.radius, 'cylinderX.radius'),
        );
        // Right-multiply Q_Y_TO_X onto collider local rotation only; never touch parent body or inertia frame.
        localQ = quatNormalize(quatMul(localQ, Q_Y_TO_X));
        break;
      }
      case 'sphere': {
        coDesc = RAPIER.ColliderDesc.ball(assertFinite(desc.shape.radius, 'sphere.radius'));
        break;
      }
      case 'convexHull': {
        const hull = RAPIER.ColliderDesc.convexHull(desc.shape.points);
        if (!hull) {
          throw new Error(`Failed to build convexHull collider for id: ${desc.id}`);
        }
        coDesc = hull;
        break;
      }
      case 'trimesh': {
        const flags = toRapierTriMeshFlags(desc.shape.flags);
        coDesc = RAPIER.ColliderDesc.trimesh(desc.shape.vertices, desc.shape.indices, flags);
        break;
      }
    }

    coDesc
      .setTranslation(
        assertFinite(localP[0], 'collider.localP.x'),
        assertFinite(localP[1], 'collider.localP.y'),
        assertFinite(localP[2], 'collider.localP.z'),
      )
      .setRotation(toRapierQuat(localQ));

    // Prevent mass double-counting when parent body has explicit massProperties
    const explicitMass = this.bodyHasExplicitMass.get(desc.bodyId) === true;
    if (explicitMass) {
      coDesc.setDensity(0);
    } else if (desc.density !== undefined) {
      coDesc.setDensity(assertFinite(desc.density, 'collider.density'));
    }

    // Friction and combine rule (Spec 6.3)
    const frictionRule = desc.frictionCombineRuleOverride ?? this.config.frictionCombineRule;
    let frictionValue: number;
    if (desc.rawFrictionOverride !== undefined) {
      frictionValue = assertFinite(desc.rawFrictionOverride, 'collider.rawFrictionOverride');
    } else {
      const mu = assertFinite(desc.materialFrictionMu, 'collider.materialFrictionMu');
      if (mu < 0) {
        throw new Error(`materialFrictionMu must be >= 0 for collider ${desc.id}, got ${mu}`);
      }
      frictionValue = frictionRule === 'multiply' ? Math.sqrt(mu) : mu;
    }
    coDesc.setFriction(frictionValue).setFrictionCombineRule(toRapierCombineRule(frictionRule));

    // Restitution and combine rule
    const restitutionRule =
      desc.restitutionCombineRuleOverride ?? this.config.restitutionCombineRule;
    const restitutionValue = assertFinite(
      desc.restitution ?? this.config.restitutionDefault,
      'collider.restitution',
    );
    coDesc
      .setRestitution(restitutionValue)
      .setRestitutionCombineRule(toRapierCombineRule(restitutionRule));

    if (desc.isSensor) {
      coDesc.setSensor(true);
    }

    let activeEvents = RAPIER.ActiveEvents.NONE;
    if (desc.enableCollisionEvents) {
      activeEvents |= RAPIER.ActiveEvents.COLLISION_EVENTS;
    }
    if (desc.enableContactForceEvents) {
      activeEvents |= RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS;
    }
    if (activeEvents !== RAPIER.ActiveEvents.NONE) {
      coDesc.setActiveEvents(activeEvents);
    }
    if (desc.contactForceEventThreshold !== undefined) {
      coDesc.setContactForceEventThreshold(
        assertFinite(desc.contactForceEventThreshold, 'collider.contactForceEventThreshold'),
      );
    }
    if (desc.collisionGroupMask !== undefined) {
      coDesc.setCollisionGroups(desc.collisionGroupMask >>> 0);
    }

    const collider = this.world.createCollider(coDesc, parentBody);
    if (explicitMass) {
      parentBody.recomputeMassPropertiesFromColliders();
    }

    this.colliderIdToHandle.set(desc.id, collider.handle);
    this.handleToColliderId.set(collider.handle, desc.id);
    this.colliderToBodyId.set(desc.id, desc.bodyId);
    this.colliderIsSensor.set(desc.id, desc.isSensor === true);
    this.colliderIsTriMesh.set(desc.id, desc.shape.kind === 'trimesh');
    return desc.id;
  }

  removeCollider(id: ColliderId, wakeUp = true): void {
    this.assertNotDisposed();
    const collider = this.requireCollider(id);
    const handle = collider.handle;
    const bodyId = this.colliderToBodyId.get(id);

    this.removeExclusionEntriesForHandle(handle);
    this.world.removeCollider(collider, wakeUp);
    this.colliderIdToHandle.delete(id);
    this.handleToColliderId.delete(handle);
    this.colliderToBodyId.delete(id);
    this.colliderIsSensor.delete(id);
    this.colliderIsTriMesh.delete(id);

    if (bodyId && this.bodyHasExplicitMass.get(bodyId)) {
      const parent = this.bodyIdToHandle.has(bodyId) ? this.requireBody(bodyId) : null;
      parent?.recomputeMassPropertiesFromColliders();
    }
  }

  createJoint(desc: JointDesc): JointId {
    this.assertNotDisposed();
    if (this.jointIdToHandle.has(desc.id)) {
      throw new Error(`Duplicate joint id: ${desc.id}`);
    }
    const bodyA = this.requireBody(desc.bodyA);
    const bodyB = this.requireBody(desc.bodyB);
    const qA = this.readBodyQuat(bodyA);
    const qB = this.readBodyQuat(bodyB);

    let joint: RAPIER.ImpulseJoint;
    let meta: InternalJointMeta;

    if (desc.kind === 'fixed') {
      const frameA = quatNormalize(desc.frameA);
      const frameB = quatNormalize(desc.frameB);
      const jd = RAPIER.JointData.fixed(
        toRapierVec(desc.anchorA),
        toRapierQuat(frameA),
        toRapierVec(desc.anchorB),
        toRapierQuat(frameB),
      );
      joint = this.world.createImpulseJoint(jd, bodyA, bodyB, true);
      joint.setContactsEnabled(desc.contactsEnabled ?? true);
      meta = {
        id: desc.id,
        kind: 'fixed',
        bodyA: desc.bodyA,
        bodyB: desc.bodyB,
        anchorA: [...desc.anchorA],
        anchorB: [...desc.anchorB],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        frameA,
        frameB,
        zeroOffsetM: 0,
        limits: null,
        unwrapAngleRad: 0,
        prevRelQuat: quatIdentity(),
      };
    } else if (desc.kind === 'hinge') {
      const axisA = vec3Normalize(desc.axisA);
      const axisB = vec3Normalize(desc.axisB);
      const jd = RAPIER.JointData.revoluteWithAxes(
        toRapierVec(desc.anchorA),
        toRapierVec(desc.anchorB),
        toRapierVec(axisA),
        toRapierVec(axisB),
      );
      const revJoint = this.world.createImpulseJoint(
        jd,
        bodyA,
        bodyB,
        true,
      ) as RAPIER.RevoluteImpulseJoint;
      revJoint.setContactsEnabled(desc.contactsEnabled);
      if (desc.limits !== undefined && desc.limits !== null) {
        revJoint.setLimits(
          assertFinite(desc.limits[0], 'hinge.limits.min'),
          assertFinite(desc.limits[1], 'hinge.limits.max'),
        );
      }
      const frameA = quatAlignXToAxis(axisA);
      const frameB = alignFrameBToInitialWorld(qA, frameA, qB, axisB);
      joint = revJoint;
      meta = {
        id: desc.id,
        kind: 'hinge',
        bodyA: desc.bodyA,
        bodyB: desc.bodyB,
        anchorA: [...desc.anchorA],
        anchorB: [...desc.anchorB],
        axisA,
        axisB,
        frameA,
        frameB,
        zeroOffsetM: 0,
        limits: desc.limits ? [desc.limits[0], desc.limits[1]] : null,
        unwrapAngleRad: 0,
        prevRelQuat: quatIdentity(),
      };
    } else {
      const axisA = vec3Normalize(desc.axisA);
      const axisB = vec3Normalize(desc.axisB);
      const zeroOffsetM = assertFinite(desc.zeroOffsetM ?? 0, 'slider.zeroOffsetM');
      const anchorAEffective: Vec3 = [
        desc.anchorA[0] + axisA[0] * zeroOffsetM,
        desc.anchorA[1] + axisA[1] * zeroOffsetM,
        desc.anchorA[2] + axisA[2] * zeroOffsetM,
      ];
      const frameA = quatAlignXToAxis(axisA);
      const frameB = alignFrameBToInitialWorld(qA, frameA, qB, axisB);

      const jd = RAPIER.JointData.prismatic(
        toRapierVec(anchorAEffective),
        toRapierVec(desc.anchorB),
        toRapierVec(axisA),
      );
      const prismJoint = this.world.createImpulseJoint(
        jd,
        bodyA,
        bodyB,
        true,
      ) as RAPIER.PrismaticImpulseJoint;
      prismJoint.setLocalFrame1(toRapierVec(anchorAEffective), toRapierQuat(frameA));
      prismJoint.setLocalFrame2(toRapierVec(desc.anchorB), toRapierQuat(frameB));
      prismJoint.setLimits(
        assertFinite(desc.limits[0], 'slider.limits.min'),
        assertFinite(desc.limits[1], 'slider.limits.max'),
      );
      prismJoint.setContactsEnabled(desc.contactsEnabled);

      joint = prismJoint;
      meta = {
        id: desc.id,
        kind: 'slider',
        bodyA: desc.bodyA,
        bodyB: desc.bodyB,
        anchorA: [...desc.anchorA],
        anchorB: [...desc.anchorB],
        axisA,
        axisB,
        frameA,
        frameB,
        zeroOffsetM,
        limits: [desc.limits[0], desc.limits[1]],
        unwrapAngleRad: 0,
        prevRelQuat: quatIdentity(),
      };
    }

    this.jointIdToHandle.set(desc.id, joint.handle);
    this.handleToJointId.set(joint.handle, desc.id);
    this.jointMeta.set(desc.id, meta);
    if (meta.kind === 'hinge') {
      meta.prevRelQuat = this.computeRelativeJointQuat(meta);
    }
    return desc.id;
  }

  removeJoint(id: JointId, wakeUp = true): void {
    this.assertNotDisposed();
    const { joint } = this.requireJoint(id);
    const handle = joint.handle;
    this.world.removeImpulseJoint(joint, wakeUp);
    this.jointIdToHandle.delete(id);
    this.handleToJointId.delete(handle);
    this.jointMeta.delete(id);
  }

  private removeExclusionEntriesForHandle(handle: EngineHandle): void {
    const prefix = `${handle}:`;
    const suffix = `:${handle}`;
    for (const key of Array.from(this.excludedColliderPairs)) {
      if (key.startsWith(prefix) || key.endsWith(suffix)) {
        const parts = key.split(':');
        const h1 = Number(parts[0]);
        const h2 = Number(parts[1]);
        this.excludedColliderPairs.delete(key);
        this.decrementExclusionCount(h1);
        this.decrementExclusionCount(h2);
      }
    }
    this.colliderExclusionCounts.delete(handle);
  }

  private incrementExclusionCount(handle: EngineHandle): void {
    const next = (this.colliderExclusionCounts.get(handle) ?? 0) + 1;
    this.colliderExclusionCounts.set(handle, next);
    if (next === 1) {
      const col = this.world.getCollider(handle);
      if (col && col.isValid()) {
        col.setActiveHooks(col.activeHooks() | RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
      }
    }
  }

  private decrementExclusionCount(handle: EngineHandle): void {
    const prev = this.colliderExclusionCounts.get(handle) ?? 0;
    if (prev <= 1) {
      this.colliderExclusionCounts.delete(handle);
      const col = this.world.getCollider(handle);
      if (col && col.isValid()) {
        col.setActiveHooks(col.activeHooks() & ~RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
      }
    } else {
      this.colliderExclusionCounts.set(handle, prev - 1);
    }
  }

  setExcludedColliderPair(colliderA: ColliderId, colliderB: ColliderId, excluded: boolean): void {
    this.assertNotDisposed();
    const cA = this.requireCollider(colliderA);
    const cB = this.requireCollider(colliderB);
    const key = pairKey(cA.handle, cB.handle);
    const alreadyExcluded = this.excludedColliderPairs.has(key);

    if (excluded && !alreadyExcluded) {
      this.excludedColliderPairs.add(key);
      this.incrementExclusionCount(cA.handle);
      this.incrementExclusionCount(cB.handle);
    } else if (!excluded && alreadyExcluded) {
      this.excludedColliderPairs.delete(key);
      this.decrementExclusionCount(cA.handle);
      this.decrementExclusionCount(cB.handle);
    }
  }

  getBodyState(id: BodyId): RigidBodyState {
    this.assertNotDisposed();
    const body = this.requireBody(id);
    const p = body.translation(this.tmpPos);
    const r = body.rotation(this.tmpRot);
    const lv = body.linvel(this.tmpLinvel);
    const av = body.angvel(this.tmpAngvel);
    const wCom = body.worldCom(this.tmpWorldCom);
    const lCom = body.localCom(this.tmpLocalCom);
    const pInert = body.principalInertia(this.tmpPrincipalInertia);
    const pFrame = body.principalInertiaLocalFrame(this.tmpPrincipalFrame);

    // Always pass fresh SdpMatrix3 targets to avoid Rapier scratchBuffer aliasing
    const effInertia = body.effectiveAngularInertia(new RAPIER.SdpMatrix3(new Float32Array(6)));
    const effWorldInvInertia = body.effectiveWorldInvInertia(
      new RAPIER.SdpMatrix3(new Float32Array(6)),
    );

    const worldInertia: SymMat3 = [
      normalizeZero(effInertia.m11),
      normalizeZero(effInertia.m22),
      normalizeZero(effInertia.m33),
      normalizeZero(effInertia.m12),
      normalizeZero(effInertia.m13),
      normalizeZero(effInertia.m23),
    ];
    const worldInvInertia: SymMat3 = [
      normalizeZero(effWorldInvInertia.m11),
      normalizeZero(effWorldInvInertia.m22),
      normalizeZero(effWorldInvInertia.m33),
      normalizeZero(effWorldInvInertia.m12),
      normalizeZero(effWorldInvInertia.m13),
      normalizeZero(effWorldInvInertia.m23),
    ];

    return {
      id,
      pose: {
        p: [normalizeZero(p.x), normalizeZero(p.y), normalizeZero(p.z)],
        q: canonicalizeQuatSignOnly([r.x, r.y, r.z, r.w]),
      },
      linvel: [normalizeZero(lv.x), normalizeZero(lv.y), normalizeZero(lv.z)],
      angvel: [normalizeZero(av.x), normalizeZero(av.y), normalizeZero(av.z)],
      worldCom: [normalizeZero(wCom.x), normalizeZero(wCom.y), normalizeZero(wCom.z)],
      localCom: [normalizeZero(lCom.x), normalizeZero(lCom.y), normalizeZero(lCom.z)],
      massKg: normalizeZero(body.mass()),
      invMass: normalizeZero(body.invMass()),
      principalInertia: [
        normalizeZero(pInert.x),
        normalizeZero(pInert.y),
        normalizeZero(pInert.z),
      ],
      principalInertiaLocalFrame: canonicalizeQuatSignOnly([pFrame.x, pFrame.y, pFrame.z, pFrame.w]),
      worldInertia,
      worldInvInertia,
      isSleeping: body.isSleeping(),
    };
  }

  getAllBodyStatesInCanonicalOrder(): RigidBodyState[] {
    this.assertNotDisposed();
    const out: RigidBodyState[] = new Array(this.bodyCanonicalOrder.length);
    for (let i = 0; i < this.bodyCanonicalOrder.length; i += 1) {
      const id = this.bodyCanonicalOrder[i]!;
      out[i] = this.getBodyState(id);
    }
    return out;
  }

  writeBodyPosesToBuffer(outPoses: Float32Array): number {
    this.assertNotDisposed();
    const count = this.bodyCanonicalOrder.length;
    if (outPoses.length < count * 7) {
      throw new Error(
        `outPoses Float32Array too small: need ${count * 7}, got ${outPoses.length}`,
      );
    }
    for (let i = 0; i < count; i += 1) {
      const id = this.bodyCanonicalOrder[i]!;
      const handle = this.bodyIdToHandle.get(id)!;
      const body = this.world.getRigidBody(handle);
      if (!body || !body.isValid()) {
        throw new Error(`Invalid body handle ${handle} for id: ${id}`);
      }
      const p = body.translation(this.tmpPos);
      const r = body.rotation(this.tmpRot);
      const base = i * 7;
      outPoses[base] = p.x;
      outPoses[base + 1] = p.y;
      outPoses[base + 2] = p.z;
      outPoses[base + 3] = r.x;
      outPoses[base + 4] = r.y;
      outPoses[base + 5] = r.z;
      outPoses[base + 6] = r.w;
    }
    return count;
  }

  getJointState(id: JointId): JointState {
    this.assertNotDisposed();
    const { meta } = this.requireJoint(id);
    const bodyA = this.requireBody(meta.bodyA);
    const bodyB = this.requireBody(meta.bodyB);

    const pARaw = bodyA.translation(this.tmpPos);
    const pA: Vec3 = [pARaw.x, pARaw.y, pARaw.z];
    const qA = this.readBodyQuat(bodyA);
    const lvARaw = bodyA.linvel(this.tmpLinvel);
    const lvA: Vec3 = [lvARaw.x, lvARaw.y, lvARaw.z];
    const avARaw = bodyA.angvel(this.tmpAngvel);
    const avA: Vec3 = [avARaw.x, avARaw.y, avARaw.z];
    const comARaw = bodyA.worldCom(this.tmpWorldCom);
    const comA: Vec3 = [comARaw.x, comARaw.y, comARaw.z];

    const pBRaw = bodyB.translation(this.tmpPos);
    const pB: Vec3 = [pBRaw.x, pBRaw.y, pBRaw.z];
    const qB = this.readBodyQuat(bodyB);
    const lvBRaw = bodyB.linvel(this.tmpLinvel);
    const lvB: Vec3 = [lvBRaw.x, lvBRaw.y, lvBRaw.z];
    const avBRaw = bodyB.angvel(this.tmpAngvel);
    const avB: Vec3 = [avBRaw.x, avBRaw.y, avBRaw.z];
    const comBRaw = bodyB.worldCom(this.tmpWorldCom);
    const comB: Vec3 = [comBRaw.x, comBRaw.y, comBRaw.z];

    const relA = quatRotateVec3(qA, meta.anchorA);
    const relB = quatRotateVec3(qB, meta.anchorB);
    const worldAnchorA: Vec3 = [pA[0] + relA[0], pA[1] + relA[1], pA[2] + relA[2]];
    const worldAnchorB: Vec3 = [pB[0] + relB[0], pB[1] + relB[1], pB[2] + relB[2]];

    if (meta.kind === 'fixed') {
      const diff = vec3Sub(worldAnchorB, worldAnchorA);
      const anchorErrorM = vec3Norm(diff);
      const qFrameA = quatMul(qA, meta.frameA);
      const qFrameB = quatMul(qB, meta.frameB);
      const qErr = quatMul(quatConj(qFrameA), qFrameB);
      const axisErrorRad = 2.0 * Math.acos(clamp(Math.abs(qErr[3]), 0, 1));
      const worldAxisA = vec3Normalize(quatRotateVec3(qFrameA, [1, 0, 0]));
      return {
        id,
        kind: 'fixed',
        position: 0,
        velocity: 0,
        anchorErrorM: normalizeZero(anchorErrorM),
        axisErrorRad: normalizeZero(axisErrorRad),
        limitViolation: 0,
        worldAxisA,
      };
    }

    const worldAxisA = vec3Normalize(quatRotateVec3(qA, meta.axisA));
    const worldAxisB = vec3Normalize(quatRotateVec3(qB, meta.axisB));
    const axisErrorRad = Math.acos(clamp(vec3Dot(worldAxisA, worldAxisB), -1, 1));

    if (meta.kind === 'hinge') {
      const diff = vec3Sub(worldAnchorB, worldAnchorA);
      const anchorErrorM = vec3Norm(diff);
      const position = meta.unwrapAngleRad;
      const velocity = vec3Dot(vec3Sub(avB, avA), worldAxisA);
      const limitViolation = meta.limits
        ? Math.max(0, meta.limits[0] - position, position - meta.limits[1])
        : 0;
      return {
        id,
        kind: 'hinge',
        position: normalizeZero(position),
        velocity: normalizeZero(velocity),
        anchorErrorM: normalizeZero(anchorErrorM),
        axisErrorRad: normalizeZero(axisErrorRad),
        limitViolation: normalizeZero(limitViolation),
        worldAxisA,
      };
    }

    // slider
    const diff = vec3Sub(worldAnchorB, worldAnchorA);
    const proj = vec3Dot(diff, worldAxisA);
    const position = proj - meta.zeroOffsetM;
    const lateral: Vec3 = [
      diff[0] - proj * worldAxisA[0],
      diff[1] - proj * worldAxisA[1],
      diff[2] - proj * worldAxisA[2],
    ];
    const anchorErrorM = vec3Norm(lateral);

    const rComToAnchorA = vec3Sub(worldAnchorA, comA);
    const rComToAnchorB = vec3Sub(worldAnchorB, comB);
    const rotVelA = vec3Cross(avA, rComToAnchorA);
    const rotVelB = vec3Cross(avB, rComToAnchorB);
    const vAnchorA: Vec3 = [lvA[0] + rotVelA[0], lvA[1] + rotVelA[1], lvA[2] + rotVelA[2]];
    const vAnchorB: Vec3 = [lvB[0] + rotVelB[0], lvB[1] + rotVelB[1], lvB[2] + rotVelB[2]];
    const velocity = vec3Dot(vec3Sub(vAnchorB, vAnchorA), worldAxisA);
    const limitViolation = meta.limits
      ? Math.max(0, meta.limits[0] - position, position - meta.limits[1])
      : 0;

    return {
      id,
      kind: 'slider',
      position: normalizeZero(position),
      velocity: normalizeZero(velocity),
      anchorErrorM: normalizeZero(anchorErrorM),
      axisErrorRad: normalizeZero(axisErrorRad),
      limitViolation: normalizeZero(limitViolation),
      worldAxisA,
    };
  }

  getHandleMapping(): HandleMappingSnapshot {
    this.assertNotDisposed();
    const bodies = Array.from(this.bodyIdToHandle.entries()).sort((a, b) =>
      compareCodePoint(a[0], b[0]),
    );
    const colliders = Array.from(this.colliderIdToHandle.entries()).sort((a, b) =>
      compareCodePoint(a[0], b[0]),
    );
    const joints = Array.from(this.jointIdToHandle.entries()).sort((a, b) =>
      compareCodePoint(a[0], b[0]),
    );
    return { bodies, colliders, joints };
  }

  setBodyPose(id: BodyId, pose: Transform, wakeUp = true): void {
    this.assertNotDisposed();
    const body = this.requireBody(id);
    body.setTranslation(toRapierVec(pose.p), wakeUp);
    body.setRotation(toRapierQuat(quatNormalize(pose.q)), wakeUp);
    this.world.propagateModifiedBodyPositionsToColliders();
    this.syncAllJointPrevRelQuats();
  }

  setBodyVelocity(id: BodyId, linvel: Vec3, angvel: Vec3, wakeUp = true): void {
    this.assertNotDisposed();
    const body = this.requireBody(id);
    body.setLinvel(toRapierVec(linvel), wakeUp);
    body.setAngvel(toRapierVec(angvel), wakeUp);
  }

  setJointLimits(id: JointId, limits: readonly [min: number, max: number] | null): void {
    this.assertNotDisposed();
    const { joint, meta } = this.requireJoint(id);
    if (meta.kind === 'fixed') {
      throw new Error(`Cannot set limits on fixed joint ${id}`);
    }
    const unitJoint = joint as RAPIER.UnitImpulseJoint;
    if (limits === null) {
      meta.limits = null;
      unitJoint.setLimits(-1e12, 1e12);
    } else {
      const min = assertFinite(limits[0], 'limits.min');
      const max = assertFinite(limits[1], 'limits.max');
      meta.limits = [min, max];
      unitJoint.setLimits(min, max);
    }
  }

  resetAllUserForcesAndTorques(): void {
    this.assertNotDisposed();
    for (const id of this.bodyCanonicalOrder) {
      const handle = this.bodyIdToHandle.get(id)!;
      const body = this.world.getRigidBody(handle);
      if (body && body.isValid() && body.isDynamic()) {
        body.resetForces(false);
        body.resetTorques(false);
      }
    }
  }

  applyEqualOppositeTorquePair(bodyA: BodyId, bodyB: BodyId, worldTorqueOnB: Vec3): void {
    this.assertNotDisposed();
    const rbA = this.requireBody(bodyA);
    const rbB = this.requireBody(bodyB);
    const tx = assertFinite(worldTorqueOnB[0], 'torque.x');
    const ty = assertFinite(worldTorqueOnB[1], 'torque.y');
    const tz = assertFinite(worldTorqueOnB[2], 'torque.z');

    if (rbA.isDynamic()) {
      rbA.addTorque({ x: -tx, y: -ty, z: -tz }, true);
    }
    if (rbB.isDynamic()) {
      rbB.addTorque({ x: tx, y: ty, z: tz }, true);
    }
  }

  applyEqualOppositeForceAtPoints(
    bodyA: BodyId,
    worldPointA: Vec3,
    bodyB: BodyId,
    worldPointB: Vec3,
    worldForceOnB: Vec3,
  ): void {
    this.assertNotDisposed();
    const rbA = this.requireBody(bodyA);
    const rbB = this.requireBody(bodyB);
    const fx = assertFinite(worldForceOnB[0], 'force.x');
    const fy = assertFinite(worldForceOnB[1], 'force.y');
    const fz = assertFinite(worldForceOnB[2], 'force.z');
    const pA = toRapierVec(worldPointA);
    const pB = toRapierVec(worldPointB);

    if (rbA.isDynamic()) {
      rbA.addForceAtPoint({ x: -fx, y: -fy, z: -fz }, pA, true);
    }
    if (rbB.isDynamic()) {
      rbB.addForceAtPoint({ x: fx, y: fy, z: fz }, pB, true);
    }
  }

  applyTorqueImpulse(bodyId: BodyId, worldTorqueImpulse: Vec3): void {
    this.assertNotDisposed();
    const rb = this.requireBody(bodyId);
    if (rb.isDynamic()) {
      rb.applyTorqueImpulse(toRapierVec(worldTorqueImpulse), true);
    }
  }

  setJointPassiveBrake(cmd: PassiveBrakeCommand): void {
    this.assertNotDisposed();
    const { joint, meta } = this.requireJoint(cmd.jointId);
    if (meta.kind === 'fixed') {
      throw new Error(`Cannot set passive brake on fixed joint ${cmd.jointId}`);
    }
    const maxForce = assertFinite(cmd.maxForceOrTorque, 'passiveBrake.maxForceOrTorque');
    const damping = assertFinite(cmd.dampingFactor, 'passiveBrake.dampingFactor');
    if (maxForce < 0 || damping < 0) {
      throw new Error(`Passive brake parameters must be >= 0 for joint ${cmd.jointId}`);
    }
    const unitJoint = joint as RAPIER.UnitImpulseJoint;
    unitJoint.configureMotorModel(RAPIER.MotorModel.ForceBased);
    unitJoint.configureMotorVelocity(0, damping);
    unitJoint.setMotorMaxForce(maxForce);
    this.requireBody(meta.bodyA).wakeUp();
    this.requireBody(meta.bodyB).wakeUp();
  }

  clearJointMotor(jointId: JointId): void {
    this.assertNotDisposed();
    const { joint, meta } = this.requireJoint(jointId);
    if (meta.kind === 'fixed') return;
    const unitJoint = joint as RAPIER.UnitImpulseJoint;
    unitJoint.configureMotorModel(RAPIER.MotorModel.ForceBased);
    unitJoint.configureMotor(0, 0, 0, 0);
    unitJoint.setMotorMaxForce(0);
  }

  setJointMotorRaw(cmd: RawJointMotorCommand): void {
    this.assertNotDisposed();
    const { joint, meta } = this.requireJoint(cmd.jointId);
    if (meta.kind === 'fixed') {
      throw new Error(`Cannot set raw motor on fixed joint ${cmd.jointId}`);
    }
    const unitJoint = joint as RAPIER.UnitImpulseJoint;
    unitJoint.configureMotorModel(
      cmd.model === 'forceBased'
        ? RAPIER.MotorModel.ForceBased
        : RAPIER.MotorModel.AccelerationBased,
    );
    unitJoint.configureMotorVelocity(
      assertFinite(cmd.targetVelocity, 'motor.targetVelocity'),
      assertFinite(cmd.dampingFactor, 'motor.dampingFactor'),
    );
    unitJoint.setMotorMaxForce(assertFinite(cmd.maxForce, 'motor.maxForce'));
    this.requireBody(meta.bodyA).wakeUp();
    this.requireBody(meta.bodyB).wakeUp();
  }

  step(dt: number): void {
    this.assertNotDisposed();
    assertFinite(dt, 'step.dt');
    if (Math.abs(dt - this.config.substepDt) > 1e-12) {
      throw new Error(
        `Fixed timestep violation: step(dt=${dt}) does not match configured substepDt=${this.config.substepDt}`,
      );
    }

    const useHooks = this.excludedColliderPairs.size > 0;
    const hooks = useHooks ? this.physicsHooks : undefined;

    if (this.config.useFastRawStep) {
      // Pure performance optimization: call RawPhysicsPipeline directly with reused RawVector
      // to skip per-step mapNewSoftBodies() overhead when no soft bodies exist.
      this.world.physicsPipeline.raw.stepWithEvents(
        this.rawGravity,
        this.world.integrationParameters.raw,
        this.world.islands.raw,
        this.world.broadPhase.raw,
        this.world.narrowPhase.raw,
        this.world.bodies.raw,
        this.world.colliders.raw,
        this.world.softBodies.raw,
        this.world.impulseJoints.raw,
        this.world.multibodyJoints.raw,
        this.world.ccdSolver.raw,
        this.eventQueue.raw,
        hooks as unknown as object,
        (hooks ? hooks.filterContactPair : null) as unknown as Function,
        (hooks ? hooks.filterIntersectionPair : null) as unknown as Function,
      );
    } else {
      this.world.step(this.eventQueue, hooks);
    }

    this.updateHingeUnwrapAngles();
  }

  drainContactEvents(): ContactEvent[] {
    this.assertNotDisposed();
    const events: ContactEvent[] = [];
    this.eventQueue.drainCollisionEvents((h1, h2, started) => {
      const c1 = this.handleToColliderId.get(h1);
      const c2 = this.handleToColliderId.get(h2);
      if (!c1 || !c2) return;
      const b1 = this.colliderToBodyId.get(c1);
      const b2 = this.colliderToBodyId.get(c2);
      if (!b1 || !b2) return;
      events.push({
        colliderA: c1,
        colliderB: c2,
        bodyA: b1,
        bodyB: b2,
        started,
      });
    });
    return events;
  }

  drainContactForceEvents(): ContactForceEvent[] {
    this.assertNotDisposed();
    const events: ContactForceEvent[] = [];
    this.eventQueue.drainContactForceEvents((ev) => {
      const c1 = this.handleToColliderId.get(ev.collider1());
      const c2 = this.handleToColliderId.get(ev.collider2());
      if (!c1 || !c2) return;
      const tf = ev.totalForce(this.tmpForce);
      const dir = ev.maxForceDirection(this.tmpForceDir);
      events.push({
        colliderA: c1,
        colliderB: c2,
        totalForce: [normalizeZero(tf.x), normalizeZero(tf.y), normalizeZero(tf.z)],
        totalForceMagnitude: normalizeZero(ev.totalForceMagnitude()),
        maxForceDirection: [normalizeZero(dir.x), normalizeZero(dir.y), normalizeZero(dir.z)],
        maxForceMagnitude: normalizeZero(ev.maxForceMagnitude()),
      });
    });
    return events;
  }

  getActiveContacts(): ActiveContactSummary[] {
    this.assertNotDisposed();
    const summaries: ActiveContactSummary[] = [];
    const seenPairs = new Set<string>();
    const colliderIds = Array.from(this.colliderIdToHandle.keys()).sort(compareCodePoint);

    for (const c1Id of colliderIds) {
      if (this.colliderIsSensor.get(c1Id)) continue;
      const h1 = this.colliderIdToHandle.get(c1Id)!;
      const c1 = this.world.getCollider(h1);
      if (!c1 || !c1.isValid()) continue;

      this.world.contactPairsWith(c1, (c2) => {
        const h2 = c2.handle;
        const pKey = pairKey(h1, h2);
        if (seenPairs.has(pKey)) return;
        seenPairs.add(pKey);

        const c2Id = this.handleToColliderId.get(h2);
        if (!c2Id || this.colliderIsSensor.get(c2Id)) return;
        const b1Id = this.colliderToBodyId.get(c1Id);
        const b2Id = this.colliderToBodyId.get(c2Id);
        if (!b1Id || !b2Id) return;

        let solverContactCount = 0;
        let friction = 0;
        let restitution = 0;
        let normalX = 0;
        let normalY = 0;
        let normalZ = 0;
        let hasNormal = false;
        let maxPenetrationM = 0;
        let totalImpulse = 0;

        const isTriMeshPair =
          this.colliderIsTriMesh.get(c1Id) === true ||
          this.colliderIsTriMesh.get(c2Id) === true;
        const triMeshContactDistTol =
          this.config.normalizedAllowedLinearError * this.config.lengthUnit;

        this.world.contactPair(c1, c2, (manifold, flipped) => {
          const nSolver = manifold.numSolverContacts();
          const nContacts = manifold.numContacts();

          if (nSolver > 0) {
            solverContactCount += nSolver;
            friction = manifold.friction();
            restitution = manifold.restitution();

            if (!hasNormal) {
              const n = manifold.normal(this.tmpNormal);
              const sign = flipped ? -1 : 1;
              normalX = n.x * sign;
              normalY = n.y * sign;
              normalZ = n.z * sign;
              hasNormal = true;
            }

            for (let i = 0; i < nSolver; i += 1) {
              const dist = manifold.solverContactDist(i);
              if (dist < 0 && -dist > maxPenetrationM) {
                maxPenetrationM = -dist;
              }
            }

            for (let i = 0; i < nContacts; i += 1) {
              totalImpulse += manifold.contactImpulse(i);
            }
          } else if (nContacts > 0 && isTriMeshPair) {
            // Workaround for Rapier 0.21.0: manifolds involving TriMesh colliders can report
            // numSolverContacts() === 0 even while contacts/penetrations and impulses are active.
            // Restricted strictly to TriMesh pairs with a tight linear-error contact distance threshold
            // (not prediction distance) so airborne bodies are never misclassified as grounded.
            let validCount = 0;
            let manifoldImpulse = 0;
            for (let i = 0; i < nContacts; i += 1) {
              const dist = manifold.contactDist(i);
              const imp = manifold.contactImpulse(i);
              if (dist <= triMeshContactDistTol || imp > 0) {
                validCount += 1;
                if (dist < 0 && -dist > maxPenetrationM) {
                  maxPenetrationM = -dist;
                }
              }
              manifoldImpulse += imp;
            }
            if (validCount <= 0) return;

            solverContactCount += validCount;
            totalImpulse += manifoldImpulse;
            friction = manifold.friction();
            restitution = manifold.restitution();

            if (!hasNormal) {
              const n = manifold.normal(this.tmpNormal);
              const sign = flipped ? -1 : 1;
              normalX = n.x * sign;
              normalY = n.y * sign;
              normalZ = n.z * sign;
              hasNormal = true;
            }
          }
        });

        if (solverContactCount <= 0) return;

        // Canonical ordering of colliderA <= colliderB
        if (compareCodePoint(c1Id, c2Id) <= 0) {
          summaries.push({
            colliderA: c1Id,
            colliderB: c2Id,
            bodyA: b1Id,
            bodyB: b2Id,
            solverContactCount,
            friction: normalizeZero(friction),
            restitution: normalizeZero(restitution),
            normal: [normalizeZero(normalX), normalizeZero(normalY), normalizeZero(normalZ)],
            maxPenetrationM: normalizeZero(maxPenetrationM),
            totalNormalImpulse: normalizeZero(totalImpulse),
          });
        } else {
          summaries.push({
            colliderA: c2Id,
            colliderB: c1Id,
            bodyA: b2Id,
            bodyB: b1Id,
            solverContactCount,
            friction: normalizeZero(friction),
            restitution: normalizeZero(restitution),
            normal: [normalizeZero(-normalX), normalizeZero(-normalY), normalizeZero(-normalZ)],
            maxPenetrationM: normalizeZero(maxPenetrationM),
            totalNormalImpulse: normalizeZero(totalImpulse),
          });
        }
      });
    }

    summaries.sort((a, b) => {
      const cmpA = compareCodePoint(a.colliderA, b.colliderA);
      return cmpA !== 0 ? cmpA : compareCodePoint(a.colliderB, b.colliderB);
    });
    return summaries;
  }

  private assertHandleMapMatches(
    kind: string,
    currentMap: ReadonlyMap<string, EngineHandle>,
    expectedEntries: ReadonlyArray<readonly [string, EngineHandle]>,
    checkpointId: number,
  ): void {
    if (currentMap.size !== expectedEntries.length) {
      throw new Error(
        `Cannot restore checkpoint ${checkpointId}: ${kind} topology mismatch (current=${currentMap.size}, checkpoint=${expectedEntries.length})`,
      );
    }
    for (const [id, expectedHandle] of expectedEntries) {
      const currentHandle = currentMap.get(id);
      if (currentHandle !== expectedHandle) {
        throw new Error(
          `Cannot restore checkpoint ${checkpointId}: ${kind} handle mismatch for '${id}' (current=${String(currentHandle)}, checkpoint=${expectedHandle})`,
        );
      }
    }
  }

  createCheckpoint(): PhysicsCheckpoint {
    this.assertNotDisposed();
    const rawBytes = this.serializationPipeline.serializeAll(
      this.world.gravity,
      this.world.integrationParameters,
      this.world.islands,
      this.world.broadPhase,
      this.world.narrowPhase,
      this.world.bodies,
      this.world.colliders,
      this.world.softBodies,
      this.world.impulseJoints,
      this.world.multibodyJoints,
    );
    const id = this.nextCheckpointId++;
    this.liveCheckpointIds.add(id);

    const sortedJointMetas = Array.from(this.jointMeta.values()).sort((a, b) =>
      compareCodePoint(a.id, b.id),
    );
    const jointUnwrapAngles: Array<readonly [JointId, number]> = sortedJointMetas.map(
      (m) => [m.id, m.unwrapAngleRad] as const,
    );
    const jointStates: JointCheckpointState[] = sortedJointMetas.map((m) => ({
      id: m.id,
      unwrapAngleRad: m.unwrapAngleRad,
      prevRelQuat: [m.prevRelQuat[0], m.prevRelQuat[1], m.prevRelQuat[2], m.prevRelQuat[3]] as const,
      limits: m.limits ? ([m.limits[0], m.limits[1]] as const) : null,
    }));

    const excludedColliderPairs: Array<readonly [ColliderId, ColliderId]> = [];
    for (const key of this.excludedColliderPairs) {
      const sep = key.indexOf(':');
      const h1 = Number(key.slice(0, sep));
      const h2 = Number(key.slice(sep + 1));
      const id1 = this.handleToColliderId.get(h1);
      const id2 = this.handleToColliderId.get(h2);
      if (id1 && id2) {
        excludedColliderPairs.push(
          compareCodePoint(id1, id2) <= 0 ? ([id1, id2] as const) : ([id2, id1] as const),
        );
      }
    }
    excludedColliderPairs.sort((a, b) => {
      const cmpA = compareCodePoint(a[0], b[0]);
      return cmpA !== 0 ? cmpA : compareCodePoint(a[1], b[1]);
    });

    return {
      id,
      byteLength: rawBytes.byteLength,
      sha256Hex: sha256Hex(rawBytes),
      rawBytes,
      handleMap: this.getHandleMapping(),
      jointUnwrapAngles,
      jointStates,
      excludedColliderPairs,
    };
  }

  restoreCheckpoint(checkpoint: PhysicsCheckpoint): void {
    this.assertNotDisposed();
    if (!this.liveCheckpointIds.has(checkpoint.id)) {
      throw new Error(`Cannot restore disposed or foreign checkpoint id: ${checkpoint.id}`);
    }

    // Strict topology verification before mutating live world state
    this.assertHandleMapMatches('body', this.bodyIdToHandle, checkpoint.handleMap.bodies, checkpoint.id);
    this.assertHandleMapMatches(
      'collider',
      this.colliderIdToHandle,
      checkpoint.handleMap.colliders,
      checkpoint.id,
    );
    this.assertHandleMapMatches(
      'joint',
      this.jointIdToHandle,
      checkpoint.handleMap.joints,
      checkpoint.id,
    );

    // Reuse persistent SerializationPipeline and explicitly free RawDeserializedWorld shell
    const rawDeser = this.serializationPipeline.raw.deserializeAll(checkpoint.rawBytes);
    if (!rawDeser) {
      throw new Error(`Failed to deserialize checkpoint id: ${checkpoint.id}`);
    }
    let restoredWorld: RAPIER.World | null = null;
    try {
      restoredWorld = RAPIER.World.fromRaw(rawDeser);
    } finally {
      rawDeser.free();
    }
    if (!restoredWorld) {
      throw new Error(`World.fromRaw returned null for checkpoint id: ${checkpoint.id}`);
    }

    const oldWorld = this.world;
    this.world = restoredWorld;
    oldWorld.free();

    this.world.profilerEnabled = false;
    this.eventQueue.clear();

    // Verify all handles from checkpoint mapping remain valid in restored world
    for (const [bodyId, handle] of checkpoint.handleMap.bodies) {
      const rb = this.world.getRigidBody(handle);
      if (!rb || !rb.isValid()) {
        throw new Error(`Restored world missing body handle ${handle} (${bodyId})`);
      }
    }
    for (const [colId, handle] of checkpoint.handleMap.colliders) {
      const col = this.world.getCollider(handle);
      if (!col || !col.isValid()) {
        throw new Error(`Restored world missing collider handle ${handle} (${colId})`);
      }
      // Clear any stale FILTER_CONTACT_PAIRS flag before re-applying saved exclusions
      col.setActiveHooks(col.activeHooks() & ~RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
    }
    for (const [jointId, handle] of checkpoint.handleMap.joints) {
      const j = this.world.getImpulseJoint(handle);
      if (!j || !j.isValid()) {
        throw new Error(`Restored world missing joint handle ${handle} (${jointId})`);
      }
    }

    // Fully restore excludedColliderPairs and colliderExclusionCounts from checkpoint
    this.excludedColliderPairs.clear();
    this.colliderExclusionCounts.clear();
    for (const [colA, colB] of checkpoint.excludedColliderPairs) {
      const hA = this.colliderIdToHandle.get(colA);
      const hB = this.colliderIdToHandle.get(colB);
      if (hA === undefined || hB === undefined) {
        throw new Error(
          `Restored checkpoint ${checkpoint.id} references unknown excluded pair (${colA}, ${colB})`,
        );
      }
      const key = pairKey(hA, hB);
      if (!this.excludedColliderPairs.has(key)) {
        this.excludedColliderPairs.add(key);
        this.incrementExclusionCount(hA);
        this.incrementExclusionCount(hB);
      }
    }

    // Fully restore joint states (unwrapAngleRad, prevRelQuat, limits)
    for (const js of checkpoint.jointStates) {
      const meta = this.jointMeta.get(js.id);
      if (meta) {
        meta.unwrapAngleRad = js.unwrapAngleRad;
        meta.prevRelQuat = [
          js.prevRelQuat[0],
          js.prevRelQuat[1],
          js.prevRelQuat[2],
          js.prevRelQuat[3],
        ];
        meta.limits = js.limits ? [js.limits[0], js.limits[1]] : null;
      }
    }
  }

  disposeCheckpoint(checkpoint: PhysicsCheckpoint): void {
    this.liveCheckpointIds.delete(checkpoint.id);
  }

  computeStateDigestHex(phase: number, tick: number): string {
    this.assertNotDisposed();
    if (phase !== 0 && phase !== 1) {
      throw new RangeError(`computeStateDigestHex: phase must be 0 or 1, got ${String(phase)}`);
    }
    if (!Number.isInteger(tick) || tick < 0 || tick > 0xffffffff) {
      throw new RangeError(
        `computeStateDigestHex: tick must be a non-negative uint32 integer, got ${String(tick)}`,
      );
    }

    const writer = new BinaryWriter();

    // Spec 9.1 header: ASCII "FORGE-STATE-1\0", phase u8, tick u32,
    // plus 6 x 32-byte SHA-256 slots: [physics, ruleset, catalog, engine, course, simCore]
    writer.writeBytes(TEXT_ENCODER.encode('FORGE-STATE-1'));
    writer.writeU8(0);
    writer.writeU8(phase);
    writer.writeU32(tick);
    writer.writeBytes(ZERO_HASH_32); // physics (P0 unassigned)
    writer.writeBytes(ZERO_HASH_32); // ruleset (P0 unassigned)
    writer.writeBytes(ZERO_HASH_32); // catalog (P0 unassigned)
    writer.writeBytes(this.engineWasmHash32); // engine (actual wasmSha256)
    writer.writeBytes(ZERO_HASH_32); // course (P0 unassigned)
    writer.writeBytes(ZERO_HASH_32); // simCore (P0 unassigned)

    // Tag 1: Bodies in canonical order (lightweight direct read without SdpMatrix3 allocation)
    const bodySec = new BinaryWriter();
    bodySec.writeU32(this.bodyCanonicalOrder.length);
    for (const bodyId of this.bodyCanonicalOrder) {
      const body = this.requireBody(bodyId);
      const p = body.translation(this.tmpPos);
      const r = body.rotation(this.tmpRot);
      const lv = body.linvel(this.tmpLinvel);
      const av = body.angvel(this.tmpAngvel);
      const q = canonicalizeQuatSignOnly([r.x, r.y, r.z, r.w]);

      writeUtf8(bodySec, bodyId);
      bodySec.writeF64(normalizeZero(assertFinite(p.x, 'digest.p.x')));
      bodySec.writeF64(normalizeZero(assertFinite(p.y, 'digest.p.y')));
      bodySec.writeF64(normalizeZero(assertFinite(p.z, 'digest.p.z')));
      bodySec.writeF64(q[0]);
      bodySec.writeF64(q[1]);
      bodySec.writeF64(q[2]);
      bodySec.writeF64(q[3]);
      bodySec.writeF64(normalizeZero(assertFinite(lv.x, 'digest.lv.x')));
      bodySec.writeF64(normalizeZero(assertFinite(lv.y, 'digest.lv.y')));
      bodySec.writeF64(normalizeZero(assertFinite(lv.z, 'digest.lv.z')));
      bodySec.writeF64(normalizeZero(assertFinite(av.x, 'digest.av.x')));
      bodySec.writeF64(normalizeZero(assertFinite(av.y, 'digest.av.y')));
      bodySec.writeF64(normalizeZero(assertFinite(av.z, 'digest.av.z')));
      bodySec.writeU8(body.isSleeping() ? 1 : 0);
    }
    writeSection(writer, 1, bodySec.toUint8Array());

    // Tag 2: Joints in canonical order (including prevRelQuat)
    const jointIds = Array.from(this.jointMeta.keys()).sort(compareCodePoint);
    const jointSec = new BinaryWriter();
    jointSec.writeU32(jointIds.length);
    for (const jointId of jointIds) {
      const js = this.getJointState(jointId);
      const meta = this.jointMeta.get(jointId)!;
      const prevQ = canonicalizeQuatSignOnly(meta.prevRelQuat);
      writeUtf8(jointSec, js.id);
      jointSec.writeF64(normalizeZero(js.position));
      jointSec.writeF64(normalizeZero(js.velocity));
      jointSec.writeF64(normalizeZero(meta.unwrapAngleRad));
      jointSec.writeF64(prevQ[0]);
      jointSec.writeF64(prevQ[1]);
      jointSec.writeF64(prevQ[2]);
      jointSec.writeF64(prevQ[3]);
    }
    writeSection(writer, 2, jointSec.toUint8Array());

    // Tag 5: Active contacts in canonical order
    const contacts = this.getActiveContacts();
    const contactSec = new BinaryWriter();
    contactSec.writeU32(contacts.length);
    for (const c of contacts) {
      writeUtf8(contactSec, c.colliderA);
      writeUtf8(contactSec, c.colliderB);
      contactSec.writeU32(c.solverContactCount >>> 0);
      contactSec.writeF64(normalizeZero(c.normal[0]));
      contactSec.writeF64(normalizeZero(c.normal[1]));
      contactSec.writeF64(normalizeZero(c.normal[2]));
      contactSec.writeF64(normalizeZero(c.maxPenetrationM));
    }
    writeSection(writer, 5, contactSec.toUint8Array());

    return sha256Hex(writer.toUint8Array());
  }
}
