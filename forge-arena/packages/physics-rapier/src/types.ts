/**
 * FORGE ARENA P0-P2 Reusable PhysicsAdapter Contract
 * Coordinate system (Spec 3.1): Right-handed +X right, +Y up, -Z forward.
 * Units: SI (m, kg, s, rad, N, N·m, J, W, A, V).
 */

export type Vec3 = readonly [x: number, y: number, z: number];
export type Quat = readonly [x: number, y: number, z: number, w: number];

export interface Transform {
  readonly p: Vec3;
  readonly q: Quat;
}

/** Symmetric 3x3 inertia tensor [Ixx, Iyy, Izz, Ixy, Ixz, Iyz] (kg·m²) */
export type SymMat3 = readonly [
  ixx: number,
  iyy: number,
  izz: number,
  ixy: number,
  ixz: number,
  iyz: number,
];

export type BodyId = string;
export type ColliderId = string;
export type JointId = string;
export type EngineHandle = number;

export interface HandleMappingSnapshot {
  readonly bodies: ReadonlyArray<readonly [BodyId, EngineHandle]>;
  readonly colliders: ReadonlyArray<readonly [ColliderId, EngineHandle]>;
  readonly joints: ReadonlyArray<readonly [JointId, EngineHandle]>;
}

export type CombineRule = 'average' | 'min' | 'multiply' | 'max';

export interface PhysicsWorldConfig {
  readonly gravity: Vec3;
  readonly substepDt: number;
  readonly solverIterations: number;
  readonly internalPgsIterations: number;
  readonly maxCcdSubsteps: number;
  readonly lengthUnit: number;
  readonly normalizedAllowedLinearError: number;
  readonly normalizedPredictionDistance: number;
  readonly contactNaturalFrequency?: number;
  readonly canSleepDefault: boolean;
  readonly restitutionDefault: number;
  readonly frictionCombineRule: CombineRule;
  readonly restitutionCombineRule: CombineRule;
  /**
   * Pure performance optimization flag (Spec 10.1):
   * When true, bypasses Rapier's per-step soft-body remapping overhead (mapNewSoftBodies)
   * while invoking the exact same Rust RawPhysicsPipeline::step with identical arguments.
   */
  readonly useFastRawStep?: boolean;
}

export const DEFAULT_P0_WORLD_CONFIG: PhysicsWorldConfig = {
  gravity: [0, -9.80665, 0],
  substepDt: 1 / 240,
  solverIterations: 8,
  internalPgsIterations: 1,
  maxCcdSubsteps: 2,
  lengthUnit: 1.0,
  normalizedAllowedLinearError: 0.001,
  normalizedPredictionDistance: 0.02,
  canSleepDefault: false,
  restitutionDefault: 0.05,
  frictionCombineRule: 'multiply',
  restitutionCombineRule: 'average',
  useFastRawStep: true,
};

export interface EngineMetadata {
  readonly engineName: 'rapier3d-deterministic';
  readonly packageVersion: string;
  readonly rapierNativeVersion: string;
  readonly wasmSha256: string;
  readonly wasmByteLength: number;
  readonly deterministicBuild: boolean;
  readonly relaxedSimdPresent: boolean;
  readonly activeConfig: PhysicsWorldConfig;
}

export interface WasmMemoryMetrics {
  readonly wasmLinearMemoryBytes: number | null;
  readonly jsHeapUsedBytes: number | null;
  readonly activeBodies: number;
  readonly activeColliders: number;
  readonly activeJoints: number;
  readonly liveCheckpoints: number;
}

export type RigidBodyKind = 'dynamic' | 'fixed' | 'kinematicPosition' | 'kinematicVelocity';

export interface ExplicitMassProperties {
  readonly massKg: number;
  readonly localCom: Vec3;
  readonly principalInertia: Vec3;
  readonly principalFrame: Quat;
}

export interface RigidBodyDesc {
  readonly id: BodyId;
  readonly kind: RigidBodyKind;
  readonly pose: Transform;
  readonly linvel?: Vec3;
  readonly angvel?: Vec3;
  readonly massProperties?: ExplicitMassProperties;
  readonly ccdEnabled?: boolean;
  readonly canSleep?: boolean;
  readonly linearDamping?: number;
  readonly angularDamping?: number;
  readonly enabledTranslations?: readonly [x: boolean, y: boolean, z: boolean];
  readonly enabledRotations?: readonly [x: boolean, y: boolean, z: boolean];
}

export type TriMeshFlagMode = 'none' | 'fixInternalEdges' | 'fixInternalEdgesTwoSided';

export type ColliderShapeDesc =
  | { readonly kind: 'box'; readonly halfExtents: Vec3 }
  | { readonly kind: 'cylinderX'; readonly halfLength: number; readonly radius: number }
  | { readonly kind: 'sphere'; readonly radius: number }
  | { readonly kind: 'convexHull'; readonly points: Float32Array }
  | {
      readonly kind: 'trimesh';
      readonly vertices: Float32Array;
      readonly indices: Uint32Array;
      readonly flags: TriMeshFlagMode;
    };

export interface ColliderDesc {
  readonly id: ColliderId;
  readonly bodyId: BodyId;
  readonly localPose?: Transform;
  readonly shape: ColliderShapeDesc;
  /** Material friction coefficient mu (adapter applies sqrt(mu) when frictionCombineRule === 'multiply') */
  readonly materialFrictionMu: number;
  /** Override raw friction directly (ONLY for negative tests; normal code must omit) */
  readonly rawFrictionOverride?: number;
  readonly frictionCombineRuleOverride?: CombineRule;
  readonly restitution?: number;
  readonly restitutionCombineRuleOverride?: CombineRule;
  readonly density?: number;
  readonly isSensor?: boolean;
  readonly enableCollisionEvents?: boolean;
  readonly enableContactForceEvents?: boolean;
  readonly contactForceEventThreshold?: number;
  readonly collisionGroupMask?: number;
}

export type JointDesc =
  | {
      readonly id: JointId;
      readonly kind: 'fixed';
      readonly bodyA: BodyId;
      readonly bodyB: BodyId;
      readonly anchorA: Vec3;
      readonly frameA: Quat;
      readonly anchorB: Vec3;
      readonly frameB: Quat;
      readonly contactsEnabled?: boolean;
    }
  | {
      readonly id: JointId;
      readonly kind: 'hinge';
      readonly bodyA: BodyId;
      readonly bodyB: BodyId;
      readonly anchorA: Vec3;
      readonly anchorB: Vec3;
      readonly axisA: Vec3;
      readonly axisB: Vec3;
      readonly limits?: readonly [minRad: number, maxRad: number] | null;
      readonly contactsEnabled: boolean;
    }
  | {
      readonly id: JointId;
      readonly kind: 'slider';
      readonly bodyA: BodyId;
      readonly bodyB: BodyId;
      readonly anchorA: Vec3;
      readonly anchorB: Vec3;
      readonly axisA: Vec3;
      readonly axisB: Vec3;
      readonly zeroOffsetM?: number;
      readonly limits: readonly [minM: number, maxM: number];
      readonly contactsEnabled: boolean;
    };

export interface RigidBodyState {
  readonly id: BodyId;
  readonly pose: Transform;
  readonly linvel: Vec3;
  readonly angvel: Vec3;
  readonly worldCom: Vec3;
  readonly localCom: Vec3;
  readonly massKg: number;
  readonly invMass: number;
  readonly principalInertia: Vec3;
  readonly principalInertiaLocalFrame: Quat;
  readonly worldInertia: SymMat3;
  readonly worldInvInertia: SymMat3;
  readonly isSleeping: boolean;
}

export interface JointState {
  readonly id: JointId;
  readonly kind: 'fixed' | 'hinge' | 'slider';
  readonly position: number;
  readonly velocity: number;
  readonly anchorErrorM: number;
  readonly axisErrorRad: number;
  readonly limitViolation: number;
  readonly worldAxisA: Vec3;
}

export interface PassiveBrakeCommand {
  readonly jointId: JointId;
  readonly maxForceOrTorque: number;
  readonly dampingFactor: number;
}

export type MotorModelKind = 'forceBased' | 'accelerationBased';

export interface RawJointMotorCommand {
  readonly jointId: JointId;
  readonly model: MotorModelKind;
  readonly targetVelocity: number;
  readonly dampingFactor: number;
  readonly maxForce: number;
}

export interface ContactEvent {
  readonly colliderA: ColliderId;
  readonly colliderB: ColliderId;
  readonly bodyA: BodyId;
  readonly bodyB: BodyId;
  readonly started: boolean;
}

export interface ContactForceEvent {
  readonly colliderA: ColliderId;
  readonly colliderB: ColliderId;
  readonly totalForce: Vec3;
  readonly totalForceMagnitude: number;
  readonly maxForceDirection: Vec3;
  readonly maxForceMagnitude: number;
}

export interface ActiveContactSummary {
  readonly colliderA: ColliderId;
  readonly colliderB: ColliderId;
  readonly bodyA: BodyId;
  readonly bodyB: BodyId;
  readonly solverContactCount: number;
  readonly friction: number;
  readonly restitution: number;
  readonly normal: Vec3;
  readonly maxPenetrationM: number;
  readonly totalNormalImpulse: number | null;
}

export interface JointCheckpointState {
  readonly id: JointId;
  readonly unwrapAngleRad: number;
  readonly prevRelQuat: Quat;
  readonly limits: readonly [min: number, max: number] | null;
}

export interface PhysicsCheckpoint {
  readonly id: number;
  readonly byteLength: number;
  readonly sha256Hex: string;
  readonly rawBytes: Uint8Array;
  readonly handleMap: HandleMappingSnapshot;
  readonly jointUnwrapAngles: ReadonlyArray<readonly [JointId, number]>;
  readonly jointStates: ReadonlyArray<JointCheckpointState>;
  readonly excludedColliderPairs: ReadonlyArray<readonly [ColliderId, ColliderId]>;
}

export interface PhysicsAdapter {
  getMetadata(): EngineMetadata;
  getMemoryMetrics(): WasmMemoryMetrics;
  dispose(): void;

  createBody(desc: RigidBodyDesc): BodyId;
  removeBody(id: BodyId): void;
  createCollider(desc: ColliderDesc): ColliderId;
  removeCollider(id: ColliderId, wakeUp?: boolean): void;
  createJoint(desc: JointDesc): JointId;
  removeJoint(id: JointId, wakeUp?: boolean): void;

  setExcludedColliderPair(colliderA: ColliderId, colliderB: ColliderId, excluded: boolean): void;

  getBodyState(id: BodyId): RigidBodyState;
  getAllBodyStatesInCanonicalOrder(): RigidBodyState[];
  /** Zero-allocation fast write into caller's Float32Array (7 floats/body: px,py,pz,qx,qy,qz,qw) */
  writeBodyPosesToBuffer(outPoses: Float32Array): number;
  getJointState(id: JointId): JointState;
  getHandleMapping(): HandleMappingSnapshot;

  setBodyPose(id: BodyId, pose: Transform, wakeUp?: boolean): void;
  setBodyVelocity(id: BodyId, linvel: Vec3, angvel: Vec3, wakeUp?: boolean): void;
  setJointLimits(id: JointId, limits: readonly [min: number, max: number] | null): void;

  resetAllUserForcesAndTorques(): void;
  applyEqualOppositeTorquePair(bodyA: BodyId, bodyB: BodyId, worldTorqueOnB: Vec3): void;
  applyEqualOppositeForceAtPoints(
    bodyA: BodyId,
    worldPointA: Vec3,
    bodyB: BodyId,
    worldPointB: Vec3,
    worldForceOnB: Vec3,
  ): void;
  applyTorqueImpulse(bodyId: BodyId, worldTorqueImpulse: Vec3): void;
  setJointPassiveBrake(cmd: PassiveBrakeCommand): void;
  clearJointMotor(jointId: JointId): void;
  setJointMotorRaw(cmd: RawJointMotorCommand): void;

  step(dt: number): void;

  drainContactEvents(): ContactEvent[];
  drainContactForceEvents(): ContactForceEvent[];
  getActiveContacts(): ActiveContactSummary[];

  createCheckpoint(): PhysicsCheckpoint;
  restoreCheckpoint(checkpoint: PhysicsCheckpoint): void;
  disposeCheckpoint(checkpoint: PhysicsCheckpoint): void;

  computeStateDigestHex(phase: number, tick: number): string;
}

export type GateStatus = 'PASS' | 'FAIL' | 'NOT_RUN';
export type WebApiStatus = 'OK' | 'INVALID_INPUT' | 'NUMERICAL_FAILURE' | 'HOST_ABORT' | 'BENCH_FAILED';

export interface PercentileStatsMs {
  readonly sampleCount: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
}

export interface GateOutcome {
  readonly id: string;
  readonly name: string;
  readonly category: 'physics_gate' | 'api_probe' | 'worker_protocol' | 'determinism' | 'performance';
  readonly status: GateStatus;
  readonly durationMs: number;
  readonly timings?: PercentileStatsMs;
  readonly metrics: Record<string, number | string | boolean | null>;
  readonly notes?: string;
}
