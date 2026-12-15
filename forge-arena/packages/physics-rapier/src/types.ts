/**
 * Engine-agnostic physics adapter contract and type definitions for FORGE ARENA.
 *
 * Coordinate convention (Design Spec 3.1):
 * - Right-handed SI system: +X = right, +Y = up, -Z = forward.
 * - Gravity default: [0, -9.80665, 0] m/s^2.
 * - Quaternions are ordered [x, y, z, w].
 * - Cylinder/wheel/tube logical local axis is unified to +X (`cylinderX`).
 *
 * This module has zero dependencies on DOM, Three.js, wall clock, or network.
 */

export type Vec3 = readonly [number, number, number];
export type MutableVec3 = [number, number, number];

/** Unit quaternion in [x, y, z, w] order. */
export type Quat = readonly [number, number, number, number];
export type MutableQuat = [number, number, number, number];

export type RigidBodyKind = 'dynamic' | 'fixed' | 'kinematic';

export type ContactReadbackMode = 'reference' | 'numeric' | 'wasm' | 'auto' | 'auto-batched';
/** Optional readback projection only; does not alter collision or solver eligibility. */
export interface ExternalContactSelection {
  readonly machine: ReadonlySet<string>;
  readonly environment: ReadonlySet<string>;
}

export type ActiveEventsMode = 'none' | 'collision' | 'contactForce' | 'all';

export interface EngineConfig {
  /** World gravitational acceleration in m/s^2. Default: [0, -9.80665, 0]. */
  readonly gravity: Vec3;
  /** Fixed internal substep duration in seconds. Default: 1 / 240. */
  readonly substepDt: number;
  /** Number of internal substeps per outer tick. Default: 2 (outer dt = 1 / 120). */
  readonly internalSubsteps: number;
  /** Constraint solver iterations per substep. Default: 8. */
  readonly numSolverIterations: number;
  /** Internal PGS iterations per solver iteration. Default: 1. */
  readonly numInternalPgsIterations: number;
  /** Maximum CCD substeps for CCD-enabled bodies. Default: 2. */
  readonly maxCcdSubsteps: number;
  /** Default restitution coefficient for colliders when omitted. Default: 0.05. */
  readonly defaultRestitution: number;
  /** Whether tri-mesh colliders enable FIX_INTERNAL_EDGES by default. Default: true. */
  readonly enableFixInternalEdges: boolean;
  /** Length unit scale (units per meter). Default: 1.0. */
  readonly lengthUnit?: number;
  /** Normalized allowed penetration error (multiplied by lengthUnit). Default: 0.001. */
  readonly normalizedAllowedLinearError?: number;
  /** Normalized predictive contact distance (multiplied by lengthUnit). Default: 0.02. */
  readonly normalizedPredictionDistance?: number;
  /** Contact stiffness frequency, fixed by the ruleset; legacy default 30Hz. */
  readonly contactNaturalFrequency?: number;
}

export interface ExplicitMassProperties {
  /** Total rigid-body mass in kg (> 0). */
  readonly mass: number;
  /** Center of mass in the body's local frame (m). */
  readonly centerOfMass: Vec3;
  /** Principal angular inertia eigenvalues [Ix, Iy, Iz] in kg*m^2 (> 0). */
  readonly principalAngularInertia: Vec3;
  /** Orientation of the principal inertia axes in the body's local frame [x, y, z, w]. */
  readonly angularInertiaLocalFrame: Quat;
}

export interface RigidBodySpec {
  readonly id: string;
  readonly type: RigidBodyKind;
  readonly translation?: Vec3;
  readonly rotation?: Quat;
  readonly linvel?: Vec3;
  readonly angvel?: Vec3;
  readonly ccdEnabled?: boolean;
  readonly canSleep?: boolean;
  readonly linearDamping?: number;
  readonly angularDamping?: number;
  readonly gravityScale?: number;
  /**
   * When provided, all colliders attached to this body are forced to density = 0
   * to prevent mass/inertia double counting (Design Spec 5 #6).
   */
  readonly explicitMassProperties?: ExplicitMassProperties;
}

export interface BodyPoseSpec {
  readonly translation?: Vec3;
  readonly rotation?: Quat;
  /** Whether to wake up dynamic bodies after pose update. Default: true. */
  readonly wakeUp?: boolean;
}

export interface BoxShapeSpec {
  readonly kind: 'box';
  /** Half-extents [hx, hy, hz] along local X, Y, Z in meters (all > 0). */
  readonly halfExtents: Vec3;
}

export interface CylinderXShapeSpec {
  readonly kind: 'cylinderX';
  /** Half-length along the unified +X axis in meters (> 0). */
  readonly halfLength: number;
  /** Circular cross-section radius in the YZ plane in meters (> 0). */
  readonly radius: number;
}

export interface SphereShapeSpec {
  readonly kind: 'sphere';
  /** Sphere radius in meters (> 0). */
  readonly radius: number;
}

export interface TriMeshShapeSpec {
  readonly kind: 'trimesh';
  /** Flat xyz vertex buffer (length must be a positive multiple of 3). */
  readonly vertices: Float32Array;
  /** Flat triangle index buffer (length must be a positive multiple of 3). */
  readonly indices: Uint32Array;
}

export interface ConvexHullShapeSpec {
  readonly kind: 'convexHull';
  /** Flat xyz point cloud (length must be a positive multiple of 3, at least 4 points). */
  readonly points: Float32Array;
}

export type ColliderShapeSpec =
  | BoxShapeSpec
  | CylinderXShapeSpec
  | SphereShapeSpec
  | TriMeshShapeSpec
  | ConvexHullShapeSpec;

export interface TriMeshFlagsSpec {
  readonly fixInternalEdges?: boolean;
  readonly fixInternalEdgesTwoSided?: boolean;
  readonly oriented?: boolean;
  readonly mergeDuplicateVertices?: boolean;
  readonly deleteDegenerateTriangles?: boolean;
  readonly deleteDuplicateTriangles?: boolean;
  readonly deleteBadTopologyTriangles?: boolean;
}

export interface ColliderSpec {
  readonly id: string;
  readonly bodyId: string;
  readonly shape: ColliderShapeSpec;
  readonly localTranslation?: Vec3;
  readonly localRotation?: Quat;
  /**
   * Material friction coefficient mu (>= 0).
   * Adapter stores sqrt(mu) with Multiply combine rule so pair friction is sqrt(muA * muB) (Design Spec 6.3).
   */
  readonly frictionMu: number;
  /** Restitution coefficient in [0, 1]. Defaults to EngineConfig.defaultRestitution. */
  readonly restitution?: number;
  /**
   * Uniform density in kg/m^3 (>= 0).
   * Ignored and forced to 0 when the parent body specifies `explicitMassProperties`.
   */
  readonly density?: number;
  readonly isSensor?: boolean;
  readonly activeEvents?: ActiveEventsMode;
  readonly contactForceEventThreshold?: number;
  /** Optional 32-bit Rapier interaction groups bitmask (upper 16 = membership, lower 16 = filter). */
  readonly collisionGroups?: number;
  /** Optional 32-bit solver groups bitmask. */
  readonly solverGroups?: number;
  readonly trimeshFlags?: TriMeshFlagsSpec;
}

export interface RevoluteJointSpec {
  readonly id: string;
  readonly kind: 'revolute';
  readonly bodyA: string;
  readonly bodyB: string;
  readonly anchorA: Vec3;
  readonly anchorB: Vec3;
  /** Revolute axis in bodyA's local frame (non-zero; normalized by adapter). */
  readonly axisA: Vec3;
  /** Optional revolute axis in bodyB's local frame. Defaults to axisA if omitted. */
  readonly axisB?: Vec3;
  /** Optional angular limits [minRad, maxRad]. Null/undefined means continuous rotation. */
  readonly limits?: readonly [number, number] | null;
  /** Whether contacts between bodyA and bodyB remain enabled. Default: true (Design Spec 5 #7). */
  readonly contactsEnabled?: boolean;
}

export interface PrismaticJointSpec {
  readonly id: string;
  readonly kind: 'prismatic';
  readonly bodyA: string;
  readonly bodyB: string;
  readonly anchorA: Vec3;
  readonly anchorB: Vec3;
  /** Prismatic translation axis in local frame (non-zero; normalized by adapter). */
  readonly axis: Vec3;
  /** Optional zero-position offset along `axis` in bodyA local frame in meters (Spec 3.2 S1 slider). Default: 0. */
  readonly zeroOffsetM?: number;
  /** Optional linear limits [minMeters, maxMeters]. */
  readonly limits?: readonly [number, number] | null;
  /** Whether contacts between bodyA and bodyB remain enabled. Default: true. */
  readonly contactsEnabled?: boolean;
}

export interface FixedJointSpec {
  readonly id: string;
  readonly kind: 'fixed';
  readonly bodyA: string;
  readonly bodyB: string;
  readonly anchorA: Vec3;
  readonly anchorB: Vec3;
  readonly frameA?: Quat;
  readonly frameB?: Quat;
  /** Whether contacts between bodyA and bodyB remain enabled. Default: false. */
  readonly contactsEnabled?: boolean;
}

export type JointSpec = RevoluteJointSpec | PrismaticJointSpec | FixedJointSpec;

export interface BodyState {
  translation: MutableVec3;
  rotation: MutableQuat;
  linvel: MutableVec3;
  angvel: MutableVec3;
  worldCom: MutableVec3;
  localCom: MutableVec3;
  mass: number;
  principalInertia: MutableVec3;
  inertiaFrame: MutableQuat;
  isSleeping: boolean;
}

export interface JointState {
  id: string;
  kind: 'revolute' | 'prismatic' | 'fixed';
  /** Revolute: signed wrapped angle in half-open [-pi, pi) rad. Prismatic: signed displacement in m. Fixed: 0. */
  position: number;
  /** Revolute: relative angular velocity (rad/s) along worldAxis. Prismatic: relative linear velocity (m/s). Fixed: 0. */
  velocity: number;
  worldAnchorA: MutableVec3;
  worldAnchorB: MutableVec3;
  worldAxis: MutableVec3;
  /** Revolute/Fixed: Euclidean anchor separation (m). Prismatic: perpendicular lateral error (m). */
  anchorError: number;
  /** Revolute: continuous unwrapped angle in rad tracked across substeps. Prismatic: same as position. Fixed: 0. */
  unwrapAngleRad?: number;
  /** Revolute: true when |omega_rel| * substepDt >= 0.9 * pi (Spec 6.2.4 unwrap-aliasing guard). */
  unwrapAliasRisk?: boolean;
}

export type TorquePairRequest =
  | {
      readonly jointId: string;
      /** Signed torque in N*m applied as +torque on bodyB and -torque on bodyA along the joint's world axis. */
      readonly torque: number;
    }
  | {
      readonly bodyA: string;
      readonly bodyB: string;
      /** World-space torque axis (non-zero; normalized by adapter). */
      readonly worldAxis: Vec3;
      /** Signed torque in N*m applied as +torque on bodyB and -torque on bodyA. */
      readonly torque: number;
    };

export interface CollisionContactEvent {
  readonly kind: 'collision';
  readonly colliderA: string | null;
  readonly colliderB: string | null;
  readonly bodyA: string | null;
  readonly bodyB: string | null;
  readonly started: boolean;
}

export interface ContactForceEvent {
  readonly kind: 'contactForce';
  readonly colliderA: string | null;
  readonly colliderB: string | null;
  readonly bodyA: string | null;
  readonly bodyB: string | null;
  readonly totalForce: Vec3;
  readonly totalForceMagnitude: number;
  readonly maxForceDirection: Vec3;
  readonly maxForceMagnitude: number;
}

export type ContactEvent = CollisionContactEvent | ContactForceEvent;

export interface ActiveContactInfo {
  readonly colliderA: string;
  readonly colliderB: string;
  readonly bodyA: string;
  readonly bodyB: string;
  readonly solverContactCount: number;
  readonly friction: number;
  readonly restitution: number;
  readonly normal: Vec3;
  readonly maxPenetrationM: number;
  readonly totalNormalImpulse: number;
}

export interface PhysicsCheckpoint {
  readonly engineName: string;
  readonly worldBytes: Uint8Array;
  readonly substepCount: number;
  readonly metadata: unknown;
}

export interface EngineIntegrationSnapshot {
  readonly dt: number;
  readonly numSolverIterations: number;
  readonly numInternalPgsIterations: number;
  readonly maxCcdSubsteps: number;
  readonly lengthUnit: number;
  readonly contactErp: number;
  readonly normalizedAllowedLinearError: number;
  readonly normalizedPredictionDistance: number;
}

export interface EngineMetadata {
  readonly engineName: string;
  readonly engineVersion: string;
  readonly config: EngineConfig;
  readonly integrationParameters: EngineIntegrationSnapshot;
  readonly frictionCombineRule: 'Multiply';
  readonly restitutionCombineRule: 'Average';
  readonly bodyCount: number;
  readonly colliderCount: number;
  readonly jointCount: number;
  readonly substepCount: number;
}

export interface PhysicsAdapter {
  createBody(spec: RigidBodySpec): string;
  removeBody(bodyId: string): void;
  createCollider(spec: ColliderSpec): string;
  removeCollider(colliderId: string, wakeUp?: boolean): void;
  createJoint(spec: JointSpec): string;
  removeJoint(jointId: string, wakeUp?: boolean): void;

  /** Updates body pose (kinematic next pose or dynamic/fixed pose reset with revolute unwrap sync). */
  setBodyPose(bodyId: string, pose: BodyPoseSpec): void;
  setBodyPose(bodyId: string, translation: Vec3, rotation?: Quat, wakeUp?: boolean): void;
  /** Updates linear and/or angular velocity of a rigid body. */
  setBodyVelocity(bodyId: string, linvel?: Vec3, angvel?: Vec3, wakeUp?: boolean): void;
  /** Excludes or re-enables contact pairs between two specific colliders via PhysicsHooks. */
  setExcludedColliderPair(colliderIdA: string, colliderIdB: string, excluded?: boolean): void;

  /** Reads rigid-body state. Pass a pre-allocated `out` object for zero-allocation reads. */
  getBodyState(bodyId: string, out?: BodyState): BodyState;
  /** Reads joint state. Pass a pre-allocated `out` object for zero-allocation reads. */
  getJointState(jointId: string, out?: JointState): JointState;

  /** Returns logical body IDs in deterministic insertion order. */
  getBodyIds(): readonly string[];
  /** Returns logical collider IDs in deterministic insertion order. */
  getColliderIds(): readonly string[];
  /** Returns logical joint IDs in deterministic insertion order. */
  getJointIds(): readonly string[];

  /** Applies equal and opposite torques (+torque on bodyB, -torque on bodyA) along a world axis. */
  applyEqualOppositeTorquePair(request: TorquePairRequest): void;
  /** Evaluates, aggregates, and applies multiple equal/opposite torque pairs in deterministic body ID order (Spec 6.2.3). */
  applyEqualOppositeTorquePairs(requests: readonly TorquePairRequest[]): void;
  /** Adds a world-space force at a world-space point on a dynamic body (e.g. for springs). */
  addForceAtPoint(bodyId: string, force: Vec3, worldPoint: Vec3): void;
  /** Adds a world-space force at the center of mass of a dynamic body. */
  addForce(bodyId: string, force: Vec3): void;
  /** Adds a world-space torque at the center of mass of a dynamic body. */
  addTorque(bodyId: string, torque: Vec3): void;

  /** Configures a zero-target-velocity ForceBased passive brake constraint on a revolute or prismatic joint. */
  setPassiveBrake(jointId: string, maxTorque: number, dampingFactor: number): void;
  /** Disables the passive brake constraint on a revolute or prismatic joint. */
  clearPassiveBrake(jointId: string): void;

  /** Clears all user-applied forces and torques on all dynamic bodies. */
  clearForcesAndTorques(): void;

  /** Advances the world by one internal substep (substepDt). */
  stepSubstep(): void;
  /** Advances the world by one outer tick (`internalSubsteps` calls to `stepSubstep`). */
  stepOuterTick(): void;

  /** Drains and returns accumulated contact/collision events since the last drain or restore. */
  drainContactEvents(): ContactEvent[];
  /** Returns diagnostic summaries of currently active non-sensor contact pairs in canonical order. */
  getActiveContacts(mode?: ContactReadbackMode, selection?: ExternalContactSelection): ActiveContactInfo[];

  /** Captures a full deterministic checkpoint of the physics world and logical handle mappings. */
  takeCheckpoint(): PhysicsCheckpoint;
  /** Restores the physics world and re-acquires all live handles from a checkpoint. */
  restoreCheckpoint(checkpoint: PhysicsCheckpoint): void;

  /** Returns engine version, solver parameters, and world counters. */
  getEngineMetadata(): EngineMetadata;
  /** Optional minimal clock for audited v1.4 steps; reads actual native dt. */
  getV14StepClock?(): {readonly configuredDt:number;readonly actualDt:number;readonly internalSubsteps:number;readonly substepCount:number};

  /** Releases all WASM resources. Idempotent. */
  dispose(): void;
}
