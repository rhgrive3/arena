import * as RAPIER from '@dimforge/rapier3d-deterministic';

// ============================================================================
// Design v1.3 Physics Constants (Sections 3.1, 6.1, 6.3, 8.1, 8.2)
// Pure TypeScript: zero DOM/Node-only imports (safe in browser Web Workers).
// ============================================================================

export const GRAVITY_Y = -9.80665;
export const OUTER_TICK_HZ = 120;
export const OUTER_DT = 1 / OUTER_TICK_HZ;
export const INTERNAL_SUBSTEPS = 2;
export const INTERNAL_DELTA = OUTER_DT / INTERNAL_SUBSTEPS; // 1/240 s
export const SOLVER_ITERATIONS = 8;
export const MAX_CCD_SUBSTEPS = 2;
export const RESTITUTION_COMPETITION = 0.05;

/** Section 6.3 friction coefficients (stored as sqrt(mu) with Multiply combine rule). */
export const MATERIAL_MU = {
  rubber: 0.95,
  metal: 0.35,
  polymer: 0.30,
  asphalt: 0.85,
  gravel: 0.55,
  wet: 0.35,
  rock: 0.75,
} as const;

export type MaterialKind = keyof typeof MATERIAL_MU;

export function frictionFactor(material: MaterialKind): number {
  return Math.sqrt(MATERIAL_MU[material]);
}

// ============================================================================
// Fixture Metadata & Handles
// ============================================================================

export interface JointMeta {
  readonly id: string;
  readonly kind: 'revolute' | 'prismatic';
  readonly handle: number;
  readonly parentBodyIndex: number;
  readonly childBodyIndex: number;
  readonly anchorParent: readonly [number, number, number];
  readonly anchorChild: readonly [number, number, number];
  readonly axis: readonly [number, number, number];
  readonly limitMin: number | null;
  readonly limitMax: number | null;
  readonly springK: number;
  readonly springC: number;
}

export interface FixtureCounts {
  readonly dynamicBodies: number;
  readonly dynamicColliders: number;
  readonly staticBodies: number;
  readonly staticColliders: number;
  readonly movableJoints: number;
  readonly revoluteJoints: number;
  readonly prismaticJoints: number;
  readonly totalMassKg: number;
  readonly minBodyMassKg: number;
  readonly maxJointMassRatio: number;
  readonly terrainTriangles: number;
}

export interface PhysicsFixture {
  readonly name: string;
  readonly world: RAPIER.World;
  readonly dynamicBodyHandles: readonly number[];
  readonly dynamicColliderHandles: readonly number[];
  readonly terrainColliderHandle: number;
  readonly joints: readonly JointMeta[];
  readonly driveWheelIndices: readonly number[];
  readonly defaultEnableDrive: boolean;
  readonly counts: FixtureCounts;
  free(): void;
}

export interface FixtureBuildOptions {
  /** Enable gentle forward drive torque on wheels during simulation. Default: true. */
  readonly enableDrive?: boolean;
  /** Longitudinal terrain sample spacing in meters (Section 8.2: 0.05 m). Default: 0.05. */
  readonly terrainStepM?: number;
  /** Total terrain length in meters (Section 8.2: 44 m). Default: 44. */
  readonly terrainLengthM?: number;
  /** Terrain width in meters (Section 8.2: 4 m). Default: 4. */
  readonly terrainWidthM?: number;
}

// ============================================================================
// Static Tri-Mesh Terrain Builder (Section 8.2 practice-01 profile)
// ============================================================================

/**
 * Evaluates Section 8.2 practice-01 centerline elevation h(s) in meters with
 * C1 quadratic transitions (±0.50m) at s = 4, 10, 14, 20 m, rounded to 1 mm.
 */
export function evaluatePracticeTerrainHeight(s: number): number {
  const slopeUp = 2.0 / 6.0; // 0 -> 2m over [4, 10]
  const slopeDown = -2.0 / 6.0; // 2 -> 0m over [14, 20]

  let h: number;
  if (s <= 3.5) {
    h = 0;
  } else if (s < 4.5) {
    const u = s - 3.5;
    h = (slopeUp * u * u) / 2.0;
  } else if (s <= 9.5) {
    h = slopeUp * (s - 4.0);
  } else if (s < 10.5) {
    const u = s - 9.5;
    const hL = slopeUp * 5.5;
    h = hL + slopeUp * u + (-slopeUp * u * u) / 2.0;
  } else if (s <= 13.5) {
    h = 2.0;
  } else if (s < 14.5) {
    const u = s - 13.5;
    h = 2.0 + (slopeDown * u * u) / 2.0;
  } else if (s <= 19.5) {
    h = 2.0 + slopeDown * (s - 14.0);
  } else if (s < 20.5) {
    const u = s - 19.5;
    const hL = 2.0 + slopeDown * 5.5;
    h = hL + slopeDown * u + (-slopeDown * u * u) / 2.0;
  } else {
    h = 0;
  }

  // Half-away-from-zero rounding to integer mm (Section 8.2)
  const mm = h >= 0 ? Math.floor(h * 1000 + 0.5) : -Math.floor(-h * 1000 + 0.5);
  return mm / 1000;
}

export function buildStaticTerrainTriMesh(
  world: RAPIER.World,
  lengthM = 44,
  widthM = 4,
  stepM = 0.05,
): { colliderHandle: number; triangleCount: number } {
  const numStrips = Math.round(lengthM / stepM);
  const numRows = numStrips + 1;
  const halfW = widthM * 0.5;

  const vertices = new Float32Array(numRows * 2 * 3);
  for (let i = 0; i < numRows; i++) {
    const s = i * stepM;
    const y = evaluatePracticeTerrainHeight(s);
    const z = -s;
    const base = i * 6;
    // Left vertex (-halfW)
    vertices[base] = -halfW;
    vertices[base + 1] = y;
    vertices[base + 2] = z;
    // Right vertex (+halfW)
    vertices[base + 3] = halfW;
    vertices[base + 4] = y;
    vertices[base + 5] = z;
  }

  const indices = new Uint32Array(numStrips * 2 * 3);
  for (let i = 0; i < numStrips; i++) {
    const l0 = i * 2;
    const r0 = i * 2 + 1;
    const l1 = (i + 1) * 2;
    const r1 = (i + 1) * 2 + 1;
    const base = i * 6;
    // Upward (+Y) winding: cross(r0 - l0, r1 - l0) -> +Y, diagonal l0 -> r1
    indices[base] = l0;
    indices[base + 1] = r0;
    indices[base + 2] = r1;
    indices[base + 3] = l0;
    indices[base + 4] = r1;
    indices[base + 5] = l1;
  }

  const groundBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const desc = RAPIER.ColliderDesc.trimesh(
    vertices,
    indices,
    RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES,
  )
    .setFriction(frictionFactor('asphalt'))
    .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
    .setRestitution(RESTITUTION_COMPETITION)
    .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average);

  const collider = world.createCollider(desc, groundBody);
  return {
    colliderHandle: collider.handle,
    triangleCount: numStrips * 2,
  };
}

// ============================================================================
// Mass / Inertia Helpers (Section 5 #5 & #6)
// ============================================================================

function boxInertia(mass: number, sx: number, sy: number, sz: number): [number, number, number] {
  const k = mass / 12;
  return [k * (sy * sy + sz * sz), k * (sx * sx + sz * sz), k * (sx * sx + sy * sy)];
}

/** Cylinder aligned with local +X axis (Section 3.1 & 5 #5). */
function cylinderXInertia(mass: number, radius: number, length: number): [number, number, number] {
  const ix = 0.5 * mass * radius * radius;
  const iyz = (mass / 12) * (3 * radius * radius + length * length);
  return [ix, iyz, iyz];
}

/** Quaternion rotating Rapier's default Y-axis cylinder to local +X axis (90 deg around Z). */
const QUAT_Y_TO_X: RAPIER.Rotation = {
  x: 0,
  y: 0,
  z: -Math.SQRT1_2,
  w: Math.SQRT1_2,
};

function configureWorld(world: RAPIER.World): void {
  world.timestep = INTERNAL_DELTA;
  world.numSolverIterations = SOLVER_ITERATIONS;
  world.maxCcdSubsteps = MAX_CCD_SUBSTEPS;
  world.integrationParameters.numInternalPgsIterations = 1;
  world.integrationParameters.lengthUnit = 1.0;
  world.integrationParameters.contact_natural_frequency = 30;
  world.integrationParameters.normalizedAllowedLinearError = 0.001;
  world.integrationParameters.normalizedPredictionDistance = 0.02;
}

function makeCuboidCollider(
  hx: number,
  hy: number,
  hz: number,
  material: MaterialKind,
  tx = 0,
  ty = 0,
  tz = 0,
): RAPIER.ColliderDesc {
  return RAPIER.ColliderDesc.cuboid(hx, hy, hz)
    .setTranslation(tx, ty, tz)
    .setDensity(0)
    .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS)
    .setFriction(frictionFactor(material))
    .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
    .setRestitution(RESTITUTION_COMPETITION)
    .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average);
}

function makeWheelCylinderCollider(
  radius: number,
  width: number,
  material: MaterialKind,
  tx = 0,
  ty = 0,
  tz = 0,
): RAPIER.ColliderDesc {
  return RAPIER.ColliderDesc.cylinder(width * 0.5, radius)
    .setTranslation(tx, ty, tz)
    .setRotation(QUAT_Y_TO_X)
    .setDensity(0)
    .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS)
    .setFriction(frictionFactor(material))
    .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
    .setRestitution(RESTITUTION_COMPETITION)
    .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average);
}

// ============================================================================
// Fixture 1: Representative Scale Fixture (Reference Rover Equivalent)
// 5 dynamic bodies, 11 dynamic colliders, 4 revolute joints + static tri-mesh
// ============================================================================

export function buildRepresentativeRoverFixture(options: FixtureBuildOptions = {}): PhysicsFixture {
  const world = new RAPIER.World({ x: 0, y: GRAVITY_Y, z: 0 });
  configureWorld(world);

  const terrain = buildStaticTerrainTriMesh(
    world,
    options.terrainLengthM ?? 44,
    options.terrainWidthM ?? 4,
    options.terrainStepM ?? 0.05,
  );

  const spawnZ = -2.0;
  // W210 wheel radius = 0.21m; spawn lowest point 5mm above y=0 => wheel center y = 0.215m
  const spawnY = 0.215;

  const dynamicBodyHandles: number[] = [];
  const dynamicColliderHandles: number[] = [];
  const joints: JointMeta[] = [];
  const bodyMasses: number[] = [];

  // Body 0: Composite chassis (chassis + battery + computer + 4 motor housings = 7 colliders)
  const chassisMass = 12.026;
  const [cix, ciy, ciz] = boxInertia(chassisMass, 0.46, 0.14, 0.64);
  const chassisBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(0, spawnY, spawnZ)
      .setAdditionalMassProperties(
        chassisMass,
        { x: 0, y: 0.015, z: 0 },
        { x: cix, y: ciy, z: ciz },
        { x: 0, y: 0, z: 0, w: 1 },
      ),
  );
  dynamicBodyHandles.push(chassisBody.handle);
  bodyMasses.push(chassisMass);

  const chassisColliders: RAPIER.ColliderDesc[] = [
    // Main chassis plate (AL6061, 0.30 x 0.015 x 0.64)
    makeCuboidCollider(0.15, 0.0075, 0.32, 'metal', 0, 0, 0),
    // B50 battery (0.12 x 0.08 x 0.16)
    makeCuboidCollider(0.06, 0.04, 0.08, 'polymer', 0, 0.0475, 0),
    // C1 computer (0.08 x 0.03 x 0.06)
    makeCuboidCollider(0.04, 0.015, 0.03, 'polymer', 0, 0.1025, 0),
    // 4x M400+ratio10 motor housings (0.10 x 0.06 x 0.08)
    makeCuboidCollider(0.05, 0.03, 0.04, 'metal', 0.2, 0, -0.22),
    makeCuboidCollider(0.05, 0.03, 0.04, 'metal', 0.2, 0, 0.22),
    makeCuboidCollider(0.05, 0.03, 0.04, 'metal', -0.2, 0, -0.22),
    makeCuboidCollider(0.05, 0.03, 0.04, 'metal', -0.2, 0, 0.22),
  ];
  for (const desc of chassisColliders) {
    dynamicColliderHandles.push(world.createCollider(desc, chassisBody).handle);
  }

  // Bodies 1..4: 4x W210 wheels (r=0.21m, w=0.11m, m=1.80kg)
  const wheelMass = 1.80;
  const wheelRadius = 0.21;
  const wheelWidth = 0.11;
  const [wix, wiy, wiz] = cylinderXInertia(wheelMass, wheelRadius, wheelWidth);
  const wheelSpecs: readonly { id: string; x: number; z: number; sign: number }[] = [
    { id: 'frontAxleR', x: 0.305, z: -0.22, sign: 1 },
    { id: 'rearAxleR', x: 0.305, z: 0.22, sign: 1 },
    { id: 'frontAxleL', x: -0.305, z: -0.22, sign: -1 },
    { id: 'rearAxleL', x: -0.305, z: 0.22, sign: -1 },
  ];

  const driveWheelIndices: number[] = [];
  for (const spec of wheelSpecs) {
    const wheelBody = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(spec.x, spawnY, spawnZ + spec.z)
        .setAdditionalMassProperties(
          wheelMass,
          { x: 0, y: 0, z: 0 },
          { x: wix, y: wiy, z: wiz },
          { x: 0, y: 0, z: 0, w: 1 },
        ),
    );
    const bodyIdx = dynamicBodyHandles.length;
    dynamicBodyHandles.push(wheelBody.handle);
    bodyMasses.push(wheelMass);
    driveWheelIndices.push(bodyIdx);

    const wCol = world.createCollider(
      makeWheelCylinderCollider(wheelRadius, wheelWidth, 'rubber'),
      wheelBody,
    );
    dynamicColliderHandles.push(wCol.handle);

    const anchorParent: [number, number, number] = [spec.sign * 0.25, 0, spec.z];
    const anchorChild: [number, number, number] = [-spec.sign * 0.055, 0, 0];
    const jData = RAPIER.JointData.revolute(
      { x: anchorParent[0], y: anchorParent[1], z: anchorParent[2] },
      { x: anchorChild[0], y: anchorChild[1], z: anchorChild[2] },
      { x: 1, y: 0, z: 0 },
    );
    const joint = world.createImpulseJoint(jData, chassisBody, wheelBody, true);
    joint.setContactsEnabled(false);

    joints.push({
      id: spec.id,
      kind: 'revolute',
      handle: joint.handle,
      parentBodyIndex: 0,
      childBodyIndex: bodyIdx,
      anchorParent,
      anchorChild,
      axis: [1, 0, 0],
      limitMin: null,
      limitMax: null,
      springK: 0,
      springC: 0,
    });
  }

  let totalMassKg = 0;
  let minBodyMassKg = Infinity;
  for (const m of bodyMasses) {
    totalMassKg += m;
    if (m < minBodyMassKg) minBodyMassKg = m;
  }
  let maxJointMassRatio = 1;
  for (const j of joints) {
    const ma = bodyMasses[j.parentBodyIndex]!;
    const mb = bodyMasses[j.childBodyIndex]!;
    const ratio = Math.max(ma / mb, mb / ma);
    if (ratio > maxJointMassRatio) maxJointMassRatio = ratio;
  }

  return {
    name: 'representative-rover',
    world,
    dynamicBodyHandles,
    dynamicColliderHandles,
    terrainColliderHandle: terrain.colliderHandle,
    joints,
    driveWheelIndices,
    defaultEnableDrive: options.enableDrive ?? true,
    counts: {
      dynamicBodies: dynamicBodyHandles.length,
      dynamicColliders: dynamicColliderHandles.length,
      staticBodies: 1,
      staticColliders: 1,
      movableJoints: joints.length,
      revoluteJoints: joints.length,
      prismaticJoints: 0,
      totalMassKg,
      minBodyMassKg,
      maxJointMassRatio,
      terrainTriangles: terrain.triangleCount,
    },
    free() {
      world.free();
    },
  };
}

// ============================================================================
// Fixture 2: Max-Scale Synthetic Fixture (Section 8.1 & PH14)
// Exact boundary: 48 dynamic bodies, 160 dynamic colliders, 47 movable joints
// (8 prismatic suspension sliders + 8 revolute wheels + 31 revolute arm links)
// + static tri-mesh terrain (FIX_INTERNAL_EDGES)
// ============================================================================

export function buildMaxScaleFixture(options: FixtureBuildOptions = {}): PhysicsFixture {
  const world = new RAPIER.World({ x: 0, y: GRAVITY_Y, z: 0 });
  configureWorld(world);

  const terrain = buildStaticTerrainTriMesh(
    world,
    options.terrainLengthM ?? 44,
    options.terrainWidthM ?? 4,
    options.terrainStepM ?? 0.05,
  );

  const spawnZ = -2.0;
  // Wheel radius = 0.14m (W140), wheel center y = 0.145m => lowest point 5mm above y=0
  const wheelRadius = 0.14;
  const wheelWidth = 0.08;
  const wheelY = wheelRadius + 0.005; // 0.145m
  const chassisY = 0.34;

  const dynamicBodyHandles: number[] = [];
  const dynamicBodies: RAPIER.RigidBody[] = [];
  const dynamicColliderHandles: number[] = [];
  const joints: JointMeta[] = [];
  const bodyMasses: number[] = [];
  const driveWheelIndices: number[] = [];

  // --------------------------------------------------------------------------
  // Body 0: Root Chassis (mass 8.0 kg, 19 non-overlapping colliders)
  // --------------------------------------------------------------------------
  const rootMass = 8.0;
  const [rix, riy, riz] = boxInertia(rootMass, 0.72, 0.12, 1.12);
  const rootBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(0, chassisY, spawnZ)
      .setAdditionalMassProperties(
        rootMass,
        { x: 0, y: 0, z: 0 },
        { x: rix, y: riy, z: riz },
        { x: 0, y: 0, z: 0, w: 1 },
      ),
  );
  dynamicBodies.push(rootBody);
  dynamicBodyHandles.push(rootBody.handle);
  bodyMasses.push(rootMass);

  // 19 colliders on root chassis (all non-overlapping, within 0.72 x 0.16 x 1.12 m)
  const rootColliders: RAPIER.ColliderDesc[] = [
    // 1. Main deck plate
    makeCuboidCollider(0.28, 0.015, 0.54, 'metal', 0, 0, 0),
    // 2-3. Left/Right longitudinal frame rails
    makeCuboidCollider(0.025, 0.025, 0.54, 'metal', 0.305, 0, 0),
    makeCuboidCollider(0.025, 0.025, 0.54, 'metal', -0.305, 0, 0),
    // 4-5. Front/Rear bumpers
    makeCuboidCollider(0.28, 0.025, 0.02, 'polymer', 0, 0, -0.56),
    makeCuboidCollider(0.28, 0.025, 0.02, 'polymer', 0, 0, 0.56),
    // 6. Battery pack B200
    makeCuboidCollider(0.08, 0.05, 0.10, 'polymer', 0, 0.065, 0),
    // 7. Computer C1
    makeCuboidCollider(0.04, 0.015, 0.03, 'polymer', 0, 0.13, 0),
    // 8-15. 8x upper S1 outer-barrel suspension mounts (4 right, 4 left)
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', 0.365, -0.02, -0.42),
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', 0.365, -0.02, -0.14),
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', 0.365, -0.02, 0.14),
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', 0.365, -0.02, 0.42),
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', -0.365, -0.02, -0.42),
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', -0.365, -0.02, -0.14),
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', -0.365, -0.02, 0.14),
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', -0.365, -0.02, 0.42),
    // 16-19. 4x upper arm turret pedestals
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', 0.18, 0.035, -0.34),
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', -0.18, 0.035, -0.34),
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', 0.18, 0.035, 0.34),
    makeCuboidCollider(0.035, 0.02, 0.035, 'metal', -0.18, 0.035, 0.34),
  ];
  for (const desc of rootColliders) {
    dynamicColliderHandles.push(world.createCollider(desc, rootBody).handle);
  }

  // --------------------------------------------------------------------------
  // Bodies 1..8: 8x Prismatic Suspension Carriers (mass 0.60 kg, 3 colliders each = 24)
  // Connected to Root Chassis via 8 prismatic joints (Y axis, limit [-0.05, +0.05] m)
  // --------------------------------------------------------------------------
  const sliderZOffsets = [-0.42, -0.14, 0.14, 0.42];
  const sliderMass = 0.60;
  const [six, siy, siz] = boxInertia(sliderMass, 0.08, 0.12, 0.08);
  const sliderBodyIndices: number[] = [];

  // Spring stability check (Section 6.3):
  // m_eff ~ 0.60 kg, k = 300 N/m => delta*sqrt(k/m_eff) = (1/240)*sqrt(500) = 0.093 <= 0.25
  // c = 24 N*s/m => c*delta/m_eff = 24/(240*0.60) = 0.167 <= 0.50
  const suspensionK = 300;
  const suspensionC = 24;

  for (let side = 0; side < 2; side++) {
    const sign = side === 0 ? 1 : -1;
    const xPos = sign * 0.42;
    for (let k = 0; k < 4; k++) {
      const zLocal = sliderZOffsets[k]!;
      const carrier = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(xPos, wheelY, spawnZ + zLocal)
          .setAdditionalMassProperties(
            sliderMass,
            { x: 0, y: 0, z: 0 },
            { x: six, y: siy, z: siz },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );
      const bodyIdx = dynamicBodies.length;
      dynamicBodies.push(carrier);
      dynamicBodyHandles.push(carrier.handle);
      bodyMasses.push(sliderMass);
      sliderBodyIndices.push(bodyIdx);

      // 3 colliders per carrier: hub block + upper strut rod + motor housing
      dynamicColliderHandles.push(
        world.createCollider(makeCuboidCollider(0.03, 0.03, 0.03, 'metal', 0, 0, 0), carrier).handle,
        world.createCollider(
          RAPIER.ColliderDesc.cylinder(0.045, 0.012)
            .setTranslation(0, 0.075, 0)
            .setDensity(0)
            .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS)
            .setFriction(frictionFactor('metal'))
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(RESTITUTION_COMPETITION)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
          carrier,
        ).handle,
        world.createCollider(makeCuboidCollider(0.025, 0.02, 0.025, 'polymer', sign * 0.03, 0.04, 0), carrier).handle,
      );

      const anchorParent: [number, number, number] = [xPos, wheelY - chassisY, zLocal];
      const anchorChild: [number, number, number] = [0, 0, 0];
      const jData = RAPIER.JointData.prismatic(
        { x: anchorParent[0], y: anchorParent[1], z: anchorParent[2] },
        { x: anchorChild[0], y: anchorChild[1], z: anchorChild[2] },
        { x: 0, y: 1, z: 0 },
      );
      jData.limitsEnabled = true;
      jData.limits = [-0.05, 0.05];
      const joint = world.createImpulseJoint(jData, rootBody, carrier, true);
      // U05: Rapier 0.21 ignores jointData.limits on prismatic joints; enforce via setLimits()
      const prismJoint = joint as RAPIER.PrismaticImpulseJoint;
      prismJoint.setLimits(-0.05, 0.05);
      joint.setContactsEnabled(false);

      joints.push({
        id: `susp_${sign > 0 ? 'R' : 'L'}${k}`,
        kind: 'prismatic',
        handle: joint.handle,
        parentBodyIndex: 0,
        childBodyIndex: bodyIdx,
        anchorParent,
        anchorChild,
        axis: [0, 1, 0],
        limitMin: -0.05,
        limitMax: 0.05,
        springK: suspensionK,
        springC: suspensionC,
      });
    }
  }

  // --------------------------------------------------------------------------
  // Bodies 9..16: 8x W140 Wheels (mass 0.85 kg, 3 colliders each = 24)
  // Connected to Suspension Carriers via 8 continuous revolute joints
  // --------------------------------------------------------------------------
  const wheelMass = 0.85;
  const [wix, wiy, wiz] = cylinderXInertia(wheelMass, wheelRadius, wheelWidth);

  for (let i = 0; i < 8; i++) {
    const side = i < 4 ? 0 : 1;
    const sign = side === 0 ? 1 : -1;
    const k = i % 4;
    const zLocal = sliderZOffsets[k]!;
    const parentIdx = sliderBodyIndices[i]!;
    const parentBody = dynamicBodies[parentIdx]!;
    const wheelX = sign * 0.51;

    const wheelBody = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(wheelX, wheelY, spawnZ + zLocal)
        .setAdditionalMassProperties(
          wheelMass,
          { x: 0, y: 0, z: 0 },
          { x: wix, y: wiy, z: wiz },
          { x: 0, y: 0, z: 0, w: 1 },
        ),
    );
    const bodyIdx = dynamicBodies.length;
    dynamicBodies.push(wheelBody);
    dynamicBodyHandles.push(wheelBody.handle);
    bodyMasses.push(wheelMass);
    driveWheelIndices.push(bodyIdx);

    // 3 colliders per wheel: main rubber tire + inner hub disc + outer rim cap
    dynamicColliderHandles.push(
      world.createCollider(makeWheelCylinderCollider(wheelRadius, wheelWidth, 'rubber'), wheelBody).handle,
      world.createCollider(makeWheelCylinderCollider(0.06, 0.015, 'metal', -sign * 0.048, 0, 0), wheelBody).handle,
      world.createCollider(makeWheelCylinderCollider(0.05, 0.012, 'polymer', sign * 0.046, 0, 0), wheelBody).handle,
    );

    const anchorParent: [number, number, number] = [sign * 0.04, 0, 0];
    const anchorChild: [number, number, number] = [-sign * 0.05, 0, 0];
    const jData = RAPIER.JointData.revolute(
      { x: anchorParent[0], y: anchorParent[1], z: anchorParent[2] },
      { x: anchorChild[0], y: anchorChild[1], z: anchorChild[2] },
      { x: 1, y: 0, z: 0 },
    );
    const joint = world.createImpulseJoint(jData, parentBody, wheelBody, true);
    joint.setContactsEnabled(false);

    joints.push({
      id: `axle_${sign > 0 ? 'R' : 'L'}${k}`,
      kind: 'revolute',
      handle: joint.handle,
      parentBodyIndex: parentIdx,
      childBodyIndex: bodyIdx,
      anchorParent,
      anchorChild,
      axis: [1, 0, 0],
      limitMin: null,
      limitMax: null,
      springK: 0,
      springC: 0,
    });
  }

  // --------------------------------------------------------------------------
  // Bodies 17..47: 31 Articulated Arm Links in 4 chains (8+8+8+7 = 31 bodies,
  // 3 colliders each = 93 colliders, 31 limited revolute joints)
  // --------------------------------------------------------------------------
  const armMass = 0.30;
  const linkH = 0.062;
  const [aix, aiy, aiz] = boxInertia(armMass, 0.044, linkH, 0.044);

  const armChains: readonly { id: string; x: number; zLocal: number; links: number }[] = [
    { id: 'armFR', x: 0.18, zLocal: -0.34, links: 8 },
    { id: 'armFL', x: -0.18, zLocal: -0.34, links: 8 },
    { id: 'armRR', x: 0.18, zLocal: 0.34, links: 8 },
    { id: 'armRL', x: -0.18, zLocal: 0.34, links: 7 },
  ];

  for (const chain of armChains) {
    let parentIdx = 0;
    let parentBody = rootBody;

    for (let li = 0; li < chain.links; li++) {
      const centerY = chassisY + 0.055 + linkH * 0.5 + li * (linkH + 0.004);
      const linkBody = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(chain.x, centerY, spawnZ + chain.zLocal)
          .setLinearDamping(0.2)
          .setAngularDamping(0.5)
          .setAdditionalMassProperties(
            armMass,
            { x: 0, y: 0, z: 0 },
            { x: aix, y: aiy, z: aiz },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );
      const bodyIdx = dynamicBodies.length;
      dynamicBodies.push(linkBody);
      dynamicBodyHandles.push(linkBody.handle);
      bodyMasses.push(armMass);

      // 3 colliders per arm link: core shaft + lower clevis + upper clevis
      dynamicColliderHandles.push(
        world.createCollider(makeCuboidCollider(0.018, 0.018, 0.018, 'metal', 0, 0, 0), linkBody).handle,
        world.createCollider(makeCuboidCollider(0.014, 0.006, 0.014, 'polymer', 0, -0.024, 0), linkBody).handle,
        world.createCollider(makeCuboidCollider(0.014, 0.006, 0.014, 'polymer', 0, 0.024, 0), linkBody).handle,
      );

      const anchorParent: [number, number, number] =
        li === 0
          ? [chain.x, 0.055, chain.zLocal]
          : [0, linkH * 0.5 + 0.002, 0];
      const anchorChild: [number, number, number] = [0, -(linkH * 0.5 + 0.002), 0];
      const axis: [number, number, number] = li % 2 === 0 ? [1, 0, 0] : [0, 0, 1];

      const jData = RAPIER.JointData.revolute(
        { x: anchorParent[0], y: anchorParent[1], z: anchorParent[2] },
        { x: anchorChild[0], y: anchorChild[1], z: anchorChild[2] },
        { x: axis[0], y: axis[1], z: axis[2] },
      );
      jData.limitsEnabled = true;
      jData.limits = [-0.3, 0.3];

      const joint = world.createImpulseJoint(jData, parentBody, linkBody, true);
      joint.setContactsEnabled(false);

      // RL-005: Rapier 0.21 ignores jointData.limits on revolute joints; enforce via setLimits()
      const revJoint = joint as RAPIER.RevoluteImpulseJoint;
      revJoint.setLimits(-0.3, 0.3);
      // Mild passive joint damping via ForceBased motor toward 0 velocity
      revJoint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      revJoint.configureMotorVelocity(0, 1.5);
      revJoint.setMotorMaxForce(2.0);

      joints.push({
        id: `${chain.id}_${li}`,
        kind: 'revolute',
        handle: joint.handle,
        parentBodyIndex: parentIdx,
        childBodyIndex: bodyIdx,
        anchorParent,
        anchorChild,
        axis,
        limitMin: -0.3,
        limitMax: 0.3,
        springK: 0,
        springC: 0,
      });

      parentIdx = bodyIdx;
      parentBody = linkBody;
    }
  }

  let totalMassKg = 0;
  let minBodyMassKg = Infinity;
  for (const m of bodyMasses) {
    totalMassKg += m;
    if (m < minBodyMassKg) minBodyMassKg = m;
  }
  let maxJointMassRatio = 1;
  let revoluteCount = 0;
  let prismaticCount = 0;
  for (const j of joints) {
    if (j.kind === 'revolute') revoluteCount++;
    else prismaticCount++;
    const ma = bodyMasses[j.parentBodyIndex]!;
    const mb = bodyMasses[j.childBodyIndex]!;
    const ratio = Math.max(ma / mb, mb / ma);
    if (ratio > maxJointMassRatio) maxJointMassRatio = ratio;
  }

  return {
    name: 'max-scale-48b-160c-47j',
    world,
    dynamicBodyHandles,
    dynamicColliderHandles,
    terrainColliderHandle: terrain.colliderHandle,
    joints,
    driveWheelIndices,
    defaultEnableDrive: options.enableDrive ?? true,
    counts: {
      dynamicBodies: dynamicBodyHandles.length,
      dynamicColliders: dynamicColliderHandles.length,
      staticBodies: 1,
      staticColliders: 1,
      movableJoints: joints.length,
      revoluteJoints: revoluteCount,
      prismaticJoints: prismaticCount,
      totalMassKg,
      minBodyMassKg,
      maxJointMassRatio,
      terrainTriangles: terrain.triangleCount,
    },
    free() {
      world.free();
    },
  };
}

// ============================================================================
// Pure-TS Statistics & Memory Telemetry Helpers
// ============================================================================

export interface LatencyStats {
  readonly count: number;
  readonly minMs: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly totalMs: number;
}

export function computeLatencyStats(samples: Float64Array | readonly number[]): LatencyStats {
  const n = samples.length;
  if (n === 0) {
    return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, totalMs: 0 };
  }
  const sorted = Float64Array.from(samples);
  sorted.sort();
  let total = 0;
  for (let i = 0; i < n; i++) total += sorted[i]!;

  const percentile = (p: number): number => {
    const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
    return sorted[idx]!;
  };

  return {
    count: n,
    minMs: sorted[0]!,
    meanMs: total / n,
    p50Ms: percentile(50),
    p95Ms: percentile(95),
    p99Ms: percentile(99),
    maxMs: sorted[n - 1]!,
    totalMs: total,
  };
}

export interface MemorySnapshot {
  readonly wasmMemoryBytes: number | null;
  readonly jsHeapUsedBytes: number | null;
  readonly jsHeapTotalBytes: number | null;
}

interface MaybeNodeProcess {
  memoryUsage?: () => { heapUsed: number; heapTotal: number };
}

interface MaybeChromePerformance {
  memory?: { usedJSHeapSize: number; totalJSHeapSize: number };
}

export function readMemorySnapshot(wasmMemory?: WebAssembly.Memory | null): MemorySnapshot {
  const wasmMemoryBytes = wasmMemory ? wasmMemory.buffer.byteLength : null;

  const g = globalThis as unknown as {
    process?: MaybeNodeProcess;
    performance?: MaybeChromePerformance;
  };
  if (g.process && typeof g.process.memoryUsage === 'function') {
    const usage = g.process.memoryUsage();
    return {
      wasmMemoryBytes,
      jsHeapUsedBytes: usage.heapUsed,
      jsHeapTotalBytes: usage.heapTotal,
    };
  }
  if (g.performance?.memory) {
    return {
      wasmMemoryBytes,
      jsHeapUsedBytes: g.performance.memory.usedJSHeapSize,
      jsHeapTotalBytes: g.performance.memory.totalJSHeapSize,
    };
  }
  return {
    wasmMemoryBytes,
    jsHeapUsedBytes: null,
    jsHeapTotalBytes: null,
  };
}

// ============================================================================
// Joint & Stability Verification Helpers (PH14)
// ============================================================================

export interface StabilityReport {
  readonly ticksExecuted: number;
  readonly simulatedSeconds: number;
  readonly allFinite: boolean;
  readonly maxJointAnchorErrorM: number;
  readonly maxLinearSpeedMps: number;
  readonly maxAngularSpeedRadps: number;
  readonly minBodyYM: number;
  readonly minColliderLowestYM: number;
  readonly terrainPenetrationDetected: boolean;
  readonly earlyP95Ms: number;
  readonly lateP95Ms: number;
  readonly stepTimeRatioLateOverEarly: number;
  readonly memoryStart: MemorySnapshot;
  readonly memoryMid: MemorySnapshot;
  readonly memoryEnd: MemorySnapshot;
}

function rotateVecByQuat(
  vx: number,
  vy: number,
  vz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  out: Float64Array,
  offset: number,
): void {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[offset] = vx + qw * tx + (qy * tz - qz * ty);
  out[offset + 1] = vy + qw * ty + (qz * tx - qx * tz);
  out[offset + 2] = vz + qw * tz + (qx * ty - qy * tx);
}

// ============================================================================
// Baseline (Naive) vs Optimized Step Runners
// Both execute the exact same physics operations in identical order to prove
// bit-exact zero-regression while measuring JS/WASM boundary & allocation gains.
// ============================================================================

export interface StepRunner {
  readonly mode: 'baseline' | 'optimized';
  /** Execute 1 outer 120Hz tick (2 internal 240Hz substeps + state readback + spring forces + 30Hz snapshot pack). */
  stepOuterTick(tickIndex: number, enableDrive?: boolean): void;
  /** Copy current body state into a fresh Float64Array (13 floats/body: pos3, rot4, linvel3, angvel3). */
  captureStateVector(): Float64Array;
  /** Number of collision events drained so far. */
  readonly totalCollisionEvents: number;
  free(): void;
}

/**
 * Naive/Baseline runner:
 * - Allocates a new EventQueue per substep
 * - Looks up RigidBody via world.getRigidBody(handle) every tick/substep
 * - Calls resetForces/resetTorques on all bodies every substep
 * - Calls translation()/rotation()/linvel()/angvel() without out-target (allocates 4 objects/body/tick)
 * - Allocates fresh force/torque objects and fresh snapshot Float32Array on 30Hz ticks
 */
export function createBaselineRunner(fixture: PhysicsFixture): StepRunner {
  const { world, dynamicBodyHandles, joints, driveWheelIndices } = fixture;
  const bodyCount = dynamicBodyHandles.length;
  const prismaticJoints = joints.filter((j) => j.kind === 'prismatic' && (j.springK > 0 || j.springC > 0));
  let totalCollisionEvents = 0;

  return {
    mode: 'baseline',
    get totalCollisionEvents() {
      return totalCollisionEvents;
    },
    stepOuterTick(tickIndex: number, enableDrive: boolean = fixture.defaultEnableDrive): void {
      // 1. Read previous physical state (naive: fresh objects + per-tick handle lookup)
      const stateList: { p: number[]; q: number[]; v: number[]; w: number[] }[] = [];
      for (let i = 0; i < bodyCount; i++) {
        const body = world.getRigidBody(dynamicBodyHandles[i]!)!;
        const p = body.translation();
        const q = body.rotation();
        const v = body.linvel();
        const w = body.angvel();
        stateList.push({
          p: [p.x, p.y, p.z],
          q: [q.x, q.y, q.z, q.w],
          v: [v.x, v.y, v.z],
          w: [w.x, w.y, w.z],
        });
      }

      // 2. Two internal substeps (delta = 1/240 s)
      for (let sub = 0; sub < INTERNAL_SUBSTEPS; sub++) {
        // Clear & apply spring-damper forces on prismatic joints
        for (let i = 0; i < bodyCount; i++) {
          const body = world.getRigidBody(dynamicBodyHandles[i]!)!;
          body.resetForces(false);
          body.resetTorques(false);
        }

        for (let ji = 0; ji < prismaticJoints.length; ji++) {
          const j = prismaticJoints[ji]!;
          const parent = world.getRigidBody(dynamicBodyHandles[j.parentBodyIndex]!)!;
          const child = world.getRigidBody(dynamicBodyHandles[j.childBodyIndex]!)!;
          const pp = parent.translation();
          const pq = parent.rotation();
          const pv = parent.linvel();
          const pw = parent.angvel();
          const cp = child.translation();
          const cq = child.rotation();
          const cv = child.linvel();
          const cw = child.angvel();

          // Rotate parent anchor, child anchor, and joint axis into world frame
          const ap0 = j.anchorParent[0];
          const ap1 = j.anchorParent[1];
          const ap2 = j.anchorParent[2];
          const ptx = 2 * (pq.y * ap2 - pq.z * ap1);
          const pty = 2 * (pq.z * ap0 - pq.x * ap2);
          const ptz = 2 * (pq.x * ap1 - pq.y * ap0);
          const rpx = ap0 + pq.w * ptx + (pq.y * ptz - pq.z * pty);
          const rpy = ap1 + pq.w * pty + (pq.z * ptx - pq.x * ptz);
          const rpz = ap2 + pq.w * ptz + (pq.x * pty - pq.y * ptx);

          const ac0 = j.anchorChild[0];
          const ac1 = j.anchorChild[1];
          const ac2 = j.anchorChild[2];
          const ctx = 2 * (cq.y * ac2 - cq.z * ac1);
          const cty = 2 * (cq.z * ac0 - cq.x * ac2);
          const ctz = 2 * (cq.x * ac1 - cq.y * ac0);
          const rcx = ac0 + cq.w * ctx + (cq.y * ctz - cq.z * cty);
          const rcy = ac1 + cq.w * cty + (cq.z * ctx - cq.x * ctz);
          const rcz = ac2 + cq.w * ctz + (cq.x * cty - cq.y * ctx);

          const ax0 = j.axis[0];
          const ax1 = j.axis[1];
          const ax2 = j.axis[2];
          const atx = 2 * (pq.y * ax2 - pq.z * ax1);
          const aty = 2 * (pq.z * ax0 - pq.x * ax2);
          const atz = 2 * (pq.x * ax1 - pq.y * ax0);
          const nx = ax0 + pq.w * atx + (pq.y * atz - pq.z * aty);
          const ny = ax1 + pq.w * aty + (pq.z * atx - pq.x * atz);
          const nz = ax2 + pq.w * atz + (pq.x * aty - pq.y * atx);

          const apx = pp.x + rpx;
          const apy = pp.y + rpy;
          const apz = pp.z + rpz;
          const acx = cp.x + rcx;
          const acy = cp.y + rcy;
          const acz = cp.z + rcz;

          const x = (acx - apx) * nx + (acy - apy) * ny + (acz - apz) * nz;
          const vpx = pv.x + (pw.y * rpz - pw.z * rpy);
          const vpy = pv.y + (pw.z * rpx - pw.x * rpz);
          const vpz = pv.z + (pw.x * rpy - pw.y * rpx);
          const vcx = cv.x + (cw.y * rcz - cw.z * rcy);
          const vcy = cv.y + (cw.z * rcx - cw.x * rcz);
          const vcz = cv.z + (cw.x * rcy - cw.y * rcx);
          const v = (vcx - vpx) * nx + (vcy - vpy) * ny + (vcz - vpz) * nz;

          const fScalar = -j.springK * x - j.springC * v;
          const fx = fScalar * nx;
          const fy = fScalar * ny;
          const fz = fScalar * nz;
          child.addForceAtPoint({ x: fx, y: fy, z: fz }, { x: acx, y: acy, z: acz }, true);
          parent.addForceAtPoint({ x: -fx, y: -fy, z: -fz }, { x: apx, y: apy, z: apz }, true);
        }

        if (enableDrive) {
          const root = world.getRigidBody(dynamicBodyHandles[0]!)!;
          const driveTorque = -1.2; // -X rotation drives forward toward -Z
          for (let wi = 0; wi < driveWheelIndices.length; wi++) {
            const wBody = world.getRigidBody(dynamicBodyHandles[driveWheelIndices[wi]!]!)!;
            wBody.addTorque({ x: driveTorque, y: 0, z: 0 }, true);
            root.addTorque({ x: -driveTorque, y: 0, z: 0 }, true);
          }
        }

        // Naive: allocate new EventQueue per substep
        const eq = new RAPIER.EventQueue(true);
        world.step(eq);
        eq.drainCollisionEvents(() => {
          totalCollisionEvents++;
        });
        eq.free();
      }

      // 3. 30Hz snapshot buffer packing (every 4th outer tick)
      if ((tickIndex & 3) === 0) {
        const snap = new Float32Array(bodyCount * 7);
        for (let i = 0; i < bodyCount; i++) {
          const s = stateList[i]!;
          const base = i * 7;
          snap[base] = s.p[0]!;
          snap[base + 1] = s.p[1]!;
          snap[base + 2] = s.p[2]!;
          snap[base + 3] = s.q[0]!;
          snap[base + 4] = s.q[1]!;
          snap[base + 5] = s.q[2]!;
          snap[base + 6] = s.q[3]!;
        }
      }
    },
    captureStateVector(): Float64Array {
      const out = new Float64Array(bodyCount * 13);
      for (let i = 0; i < bodyCount; i++) {
        const body = world.getRigidBody(dynamicBodyHandles[i]!)!;
        const p = body.translation();
        const q = body.rotation();
        const v = body.linvel();
        const w = body.angvel();
        const base = i * 13;
        out[base] = p.x;
        out[base + 1] = p.y;
        out[base + 2] = p.z;
        out[base + 3] = q.x;
        out[base + 4] = q.y;
        out[base + 5] = q.z;
        out[base + 6] = q.w;
        out[base + 7] = v.x;
        out[base + 8] = v.y;
        out[base + 9] = v.z;
        out[base + 10] = w.x;
        out[base + 11] = w.y;
        out[base + 12] = w.z;
      }
      return out;
    },
    free(): void {
      // No persistent allocations to free
    },
  };
}

/**
 * Optimized runner (Section 10.1):
 * - Reuses a single EventQueue across all substeps
 * - Caches fixed-index RigidBody[] references (eliminates per-tick handle map lookups)
 * - Resets forces/torques via resetForces(false)/resetTorques(false) on all cached dynamic bodies to preserve bit-exact Rapier snapshot state
 * - Uses Rapier out-parameter scratch objects + pre-allocated Float64Array state buffer
 * - Reuses pre-allocated Float32Array snapshot buffer and scratch force/torque vectors
 * - Preserves 100% identical physics call order and floating-point arithmetic (bit-exact)
 */
export function createOptimizedRunner(fixture: PhysicsFixture): StepRunner {
  const { world, dynamicBodyHandles, joints, driveWheelIndices } = fixture;
  const bodyCount = dynamicBodyHandles.length;

  // Cached fixed-index RigidBody references
  const bodies: RAPIER.RigidBody[] = new Array(bodyCount);
  for (let i = 0; i < bodyCount; i++) {
    bodies[i] = world.getRigidBody(dynamicBodyHandles[i]!)!;
  }

  // Pre-resolved prismatic spring joint cache (parallel typed/object arrays)
  const springJoints = joints.filter((j) => j.kind === 'prismatic' && (j.springK > 0 || j.springC > 0));
  const springCount = springJoints.length;
  const springParents: RAPIER.RigidBody[] = new Array(springCount);
  const springChildren: RAPIER.RigidBody[] = new Array(springCount);
  const springAnchorParent = new Float64Array(springCount * 3);
  const springAnchorChild = new Float64Array(springCount * 3);
  const springAxis = new Float64Array(springCount * 3);
  const springK = new Float64Array(springCount);
  const springC = new Float64Array(springCount);
  for (let i = 0; i < springCount; i++) {
    const j = springJoints[i]!;
    springParents[i] = bodies[j.parentBodyIndex]!;
    springChildren[i] = bodies[j.childBodyIndex]!;
    const i3 = i * 3;
    springAnchorParent[i3] = j.anchorParent[0];
    springAnchorParent[i3 + 1] = j.anchorParent[1];
    springAnchorParent[i3 + 2] = j.anchorParent[2];
    springAnchorChild[i3] = j.anchorChild[0];
    springAnchorChild[i3 + 1] = j.anchorChild[1];
    springAnchorChild[i3 + 2] = j.anchorChild[2];
    springAxis[i3] = j.axis[0];
    springAxis[i3 + 1] = j.axis[1];
    springAxis[i3 + 2] = j.axis[2];
    springK[i] = j.springK;
    springC[i] = j.springC;
  }

  // Pre-resolved wheel bodies
  const wheelCount = driveWheelIndices.length;
  const wheelBodies: RAPIER.RigidBody[] = new Array(wheelCount);
  const rootBody = bodies[0]!;
  for (let i = 0; i < wheelCount; i++) {
    wheelBodies[i] = bodies[driveWheelIndices[i]!]!;
  }

  // Pre-allocated state & snapshot TypedArrays (zero per-tick allocation)
  const stateBuffer = new Float64Array(bodyCount * 13);
  const alignedPoseBytes = Math.ceil((bodyCount * 28) / 8) * 8;
  const snapshotBuffer = new Float32Array(alignedPoseBytes / 4);

  // Reusable scratch objects for Rapier out-parameters and force/torque inputs
  const scratchP = { x: 0, y: 0, z: 0 };
  const scratchQ = { x: 0, y: 0, z: 0, w: 1 };
  const scratchV = { x: 0, y: 0, z: 0 };
  const scratchW = { x: 0, y: 0, z: 0 };
  const scratchP2 = { x: 0, y: 0, z: 0 };
  const scratchQ2 = { x: 0, y: 0, z: 0, w: 1 };
  const scratchV2 = { x: 0, y: 0, z: 0 };
  const scratchW2 = { x: 0, y: 0, z: 0 };
  const scratchForce = { x: 0, y: 0, z: 0 };
  const scratchPoint = { x: 0, y: 0, z: 0 };
  const scratchTorque = { x: 0, y: 0, z: 0 };

  // Single reusable EventQueue
  const eventQueue = new RAPIER.EventQueue(true);
  let totalCollisionEvents = 0;
  const onCollision = (): void => {
    totalCollisionEvents++;
  };

  return {
    mode: 'optimized',
    get totalCollisionEvents() {
      return totalCollisionEvents;
    },
    stepOuterTick(tickIndex: number, enableDrive: boolean = fixture.defaultEnableDrive): void {
      // 1. Read previous physical state into pre-allocated Float64Array (zero alloc)
      for (let i = 0; i < bodyCount; i++) {
        const body = bodies[i]!;
        body.translation(scratchP);
        body.rotation(scratchQ);
        body.linvel(scratchV);
        body.angvel(scratchW);
        const base = i * 13;
        stateBuffer[base] = scratchP.x;
        stateBuffer[base + 1] = scratchP.y;
        stateBuffer[base + 2] = scratchP.z;
        stateBuffer[base + 3] = scratchQ.x;
        stateBuffer[base + 4] = scratchQ.y;
        stateBuffer[base + 5] = scratchQ.z;
        stateBuffer[base + 6] = scratchQ.w;
        stateBuffer[base + 7] = scratchV.x;
        stateBuffer[base + 8] = scratchV.y;
        stateBuffer[base + 9] = scratchV.z;
        stateBuffer[base + 10] = scratchW.x;
        stateBuffer[base + 11] = scratchW.y;
        stateBuffer[base + 12] = scratchW.z;
      }

      // 2. Two internal substeps (delta = 1/240 s)
      for (let sub = 0; sub < INTERNAL_SUBSTEPS; sub++) {
        // Reset forces/torques on all cached bodies to preserve bit-exact Rapier snapshot state
        for (let i = 0; i < bodyCount; i++) {
          const body = bodies[i]!;
          body.resetForces(false);
          body.resetTorques(false);
        }

        for (let ji = 0; ji < springCount; ji++) {
          const parent = springParents[ji]!;
          const child = springChildren[ji]!;
          parent.translation(scratchP);
          parent.rotation(scratchQ);
          parent.linvel(scratchV);
          parent.angvel(scratchW);
          child.translation(scratchP2);
          child.rotation(scratchQ2);
          child.linvel(scratchV2);
          child.angvel(scratchW2);

          const i3 = ji * 3;
          const ap0 = springAnchorParent[i3]!;
          const ap1 = springAnchorParent[i3 + 1]!;
          const ap2 = springAnchorParent[i3 + 2]!;
          const ptx = 2 * (scratchQ.y * ap2 - scratchQ.z * ap1);
          const pty = 2 * (scratchQ.z * ap0 - scratchQ.x * ap2);
          const ptz = 2 * (scratchQ.x * ap1 - scratchQ.y * ap0);
          const rpx = ap0 + scratchQ.w * ptx + (scratchQ.y * ptz - scratchQ.z * pty);
          const rpy = ap1 + scratchQ.w * pty + (scratchQ.z * ptx - scratchQ.x * ptz);
          const rpz = ap2 + scratchQ.w * ptz + (scratchQ.x * pty - scratchQ.y * ptx);

          const ac0 = springAnchorChild[i3]!;
          const ac1 = springAnchorChild[i3 + 1]!;
          const ac2 = springAnchorChild[i3 + 2]!;
          const ctx = 2 * (scratchQ2.y * ac2 - scratchQ2.z * ac1);
          const cty = 2 * (scratchQ2.z * ac0 - scratchQ2.x * ac2);
          const ctz = 2 * (scratchQ2.x * ac1 - scratchQ2.y * ac0);
          const rcx = ac0 + scratchQ2.w * ctx + (scratchQ2.y * ctz - scratchQ2.z * cty);
          const rcy = ac1 + scratchQ2.w * cty + (scratchQ2.z * ctx - scratchQ2.x * ctz);
          const rcz = ac2 + scratchQ2.w * ctz + (scratchQ2.x * cty - scratchQ2.y * ctx);

          const ax0 = springAxis[i3]!;
          const ax1 = springAxis[i3 + 1]!;
          const ax2 = springAxis[i3 + 2]!;
          const atx = 2 * (scratchQ.y * ax2 - scratchQ.z * ax1);
          const aty = 2 * (scratchQ.z * ax0 - scratchQ.x * ax2);
          const atz = 2 * (scratchQ.x * ax1 - scratchQ.y * ax0);
          const nx = ax0 + scratchQ.w * atx + (scratchQ.y * atz - scratchQ.z * aty);
          const ny = ax1 + scratchQ.w * aty + (scratchQ.z * atx - scratchQ.x * atz);
          const nz = ax2 + scratchQ.w * atz + (scratchQ.x * aty - scratchQ.y * atx);

          const apx = scratchP.x + rpx;
          const apy = scratchP.y + rpy;
          const apz = scratchP.z + rpz;
          const acx = scratchP2.x + rcx;
          const acy = scratchP2.y + rcy;
          const acz = scratchP2.z + rcz;

          const x = (acx - apx) * nx + (acy - apy) * ny + (acz - apz) * nz;
          const vpx = scratchV.x + (scratchW.y * rpz - scratchW.z * rpy);
          const vpy = scratchV.y + (scratchW.z * rpx - scratchW.x * rpz);
          const vpz = scratchV.z + (scratchW.x * rpy - scratchW.y * rpx);
          const vcx = scratchV2.x + (scratchW2.y * rcz - scratchW2.z * rcy);
          const vcy = scratchV2.y + (scratchW2.z * rcx - scratchW2.x * rcz);
          const vcz = scratchV2.z + (scratchW2.x * rcy - scratchW2.y * rcx);
          const v = (vcx - vpx) * nx + (vcy - vpy) * ny + (vcz - vpz) * nz;

          const fScalar = -springK[ji]! * x - springC[ji]! * v;
          const fx = fScalar * nx;
          const fy = fScalar * ny;
          const fz = fScalar * nz;

          scratchForce.x = fx;
          scratchForce.y = fy;
          scratchForce.z = fz;
          scratchPoint.x = acx;
          scratchPoint.y = acy;
          scratchPoint.z = acz;
          child.addForceAtPoint(scratchForce, scratchPoint, true);

          scratchForce.x = -fx;
          scratchForce.y = -fy;
          scratchForce.z = -fz;
          scratchPoint.x = apx;
          scratchPoint.y = apy;
          scratchPoint.z = apz;
          parent.addForceAtPoint(scratchForce, scratchPoint, true);
        }

        if (enableDrive) {
          const driveTorque = -1.2;
          for (let wi = 0; wi < wheelCount; wi++) {
            scratchTorque.x = driveTorque;
            scratchTorque.y = 0;
            scratchTorque.z = 0;
            wheelBodies[wi]!.addTorque(scratchTorque, true);
            scratchTorque.x = -driveTorque;
            rootBody.addTorque(scratchTorque, true);
          }
        }

        world.step(eventQueue);
        eventQueue.drainCollisionEvents(onCollision);
      }

      // 3. 30Hz snapshot buffer packing into pre-allocated Float32Array
      if ((tickIndex & 3) === 0) {
        for (let i = 0; i < bodyCount; i++) {
          const src = i * 13;
          const dst = i * 7;
          snapshotBuffer[dst] = stateBuffer[src]!;
          snapshotBuffer[dst + 1] = stateBuffer[src + 1]!;
          snapshotBuffer[dst + 2] = stateBuffer[src + 2]!;
          snapshotBuffer[dst + 3] = stateBuffer[src + 3]!;
          snapshotBuffer[dst + 4] = stateBuffer[src + 4]!;
          snapshotBuffer[dst + 5] = stateBuffer[src + 5]!;
          snapshotBuffer[dst + 6] = stateBuffer[src + 6]!;
        }
      }
    },
    captureStateVector(): Float64Array {
      const out = new Float64Array(bodyCount * 13);
      for (let i = 0; i < bodyCount; i++) {
        const body = bodies[i]!;
        body.translation(scratchP);
        body.rotation(scratchQ);
        body.linvel(scratchV);
        body.angvel(scratchW);
        const base = i * 13;
        out[base] = scratchP.x;
        out[base + 1] = scratchP.y;
        out[base + 2] = scratchP.z;
        out[base + 3] = scratchQ.x;
        out[base + 4] = scratchQ.y;
        out[base + 5] = scratchQ.z;
        out[base + 6] = scratchQ.w;
        out[base + 7] = scratchV.x;
        out[base + 8] = scratchV.y;
        out[base + 9] = scratchV.z;
        out[base + 10] = scratchW.x;
        out[base + 11] = scratchW.y;
        out[base + 12] = scratchW.z;
      }
      return out;
    },
    free(): void {
      eventQueue.free();
    },
  };
}

// ============================================================================
// High-Precision Benchmark Suites
// ============================================================================

export interface TickBenchmarkResult {
  readonly fixtureName: string;
  readonly mode: 'baseline' | 'optimized';
  readonly counts: FixtureCounts;
  readonly warmupTicks: number;
  readonly measuredTicks: number;
  readonly tickStats: LatencyStats;
  readonly realtimeFactor: number;
  readonly memoryBefore: MemorySnapshot;
  readonly memoryAfter: MemorySnapshot;
  readonly jsHeapDeltaBytes: number | null;
  readonly wasmMemoryDeltaBytes: number | null;
  readonly totalCollisionEvents: number;
  readonly stability: StabilityReport;
}

export interface SnapshotBenchmarkResult {
  readonly fixtureName: string;
  readonly iterations: number;
  readonly snapshotBytes: number;
  readonly takeSnapshotStats: LatencyStats;
  readonly restoreSnapshotStats: LatencyStats;
  readonly legacyRestoreSnapshotStats: LatencyStats;
  readonly restoreComparison: {
    readonly p50ImprovementPct: number;
    readonly p95ImprovementPct: number;
    readonly p99ImprovementPct: number;
    readonly meanImprovementPct: number;
    readonly reusedWasmMemoryDeltaBytes: number | null;
    readonly legacyWasmMemoryDeltaBytes: number | null;
    readonly reusedJsHeapDeltaBytes: number | null;
    readonly legacyJsHeapDeltaBytes: number | null;
    readonly restoredStateBitExact: boolean;
  };
  readonly handleReacquisitionVerified: boolean;
  readonly continuationBitExact: boolean;
  readonly memoryBefore: MemorySnapshot;
  readonly memoryAfter: MemorySnapshot;
  readonly legacyMemoryBefore: MemorySnapshot;
  readonly legacyMemoryAfter: MemorySnapshot;
}

export interface ABComparisonResult {
  readonly fixtureName: string;
  readonly rounds: number;
  readonly ticksPerRound: number;
  readonly warmupTicks: number;
  readonly baselineMedianP50Ms: number;
  readonly baselineMedianP95Ms: number;
  readonly baselineMedianP99Ms: number;
  readonly baselineMedianMeanMs: number;
  readonly optimizedMedianP50Ms: number;
  readonly optimizedMedianP95Ms: number;
  readonly optimizedMedianP99Ms: number;
  readonly optimizedMedianMeanMs: number;
  readonly p50ImprovementPct: number;
  readonly p95ImprovementPct: number;
  readonly p99ImprovementPct: number;
  readonly meanImprovementPct: number;
  readonly bitExactStateMatch: boolean;
  readonly maxStateAbsDiff: number;
  readonly snapshotBytesIdentical: boolean;
  readonly roundDetails: readonly {
    readonly round: number;
    readonly order: 'AB' | 'BA';
    readonly baseline: LatencyStats;
    readonly optimized: LatencyStats;
    readonly bitExact: boolean;
  }[];
}

export interface BenchmarkRunOptions {
  readonly warmupTicks?: number;
  readonly measuredTicks?: number;
  readonly enableDrive?: boolean;
  readonly wasmMemory?: WebAssembly.Memory | null;
  /** Interval (in ticks) to audit joint anchor separation & terrain penetration. Default: 60. */
  readonly auditIntervalTicks?: number;
}

export function runTickAndStabilityBenchmark(
  buildFixture: () => PhysicsFixture,
  mode: 'baseline' | 'optimized',
  options: BenchmarkRunOptions = {},
): TickBenchmarkResult {
  const warmupTicks = options.warmupTicks ?? 120;
  const measuredTicks = options.measuredTicks ?? 2400;
  const wasmMemory = options.wasmMemory ?? null;
  const auditInterval = options.auditIntervalTicks ?? 60;

  const fixture = buildFixture();
  const enableDrive = options.enableDrive ?? fixture.defaultEnableDrive;
  const runner = mode === 'optimized' ? createOptimizedRunner(fixture) : createBaselineRunner(fixture);

  // Cache handles for stability audit
  const bodyCount = fixture.dynamicBodyHandles.length;
  const bodies: RAPIER.RigidBody[] = new Array(bodyCount);
  for (let i = 0; i < bodyCount; i++) {
    bodies[i] = fixture.world.getRigidBody(fixture.dynamicBodyHandles[i]!)!;
  }
  const colliderCount = fixture.dynamicColliderHandles.length;
  const dynamicColliders: RAPIER.Collider[] = new Array(colliderCount);
  for (let i = 0; i < colliderCount; i++) {
    dynamicColliders[i] = fixture.world.getCollider(fixture.dynamicColliderHandles[i]!)!;
  }
  const scratchP1 = { x: 0, y: 0, z: 0 };
  const scratchQ1 = { x: 0, y: 0, z: 0, w: 1 };
  const scratchP2 = { x: 0, y: 0, z: 0 };
  const scratchQ2 = { x: 0, y: 0, z: 0, w: 1 };
  const scratchV = { x: 0, y: 0, z: 0 };
  const scratchW = { x: 0, y: 0, z: 0 };
  const scratchRot = new Float64Array(6);

  try {
    // Warmup
    for (let t = 0; t < warmupTicks; t++) {
      runner.stepOuterTick(t, enableDrive);
    }

    const memoryBefore = readMemorySnapshot(wasmMemory);
    let memoryMid = memoryBefore;
    const midTick = Math.floor(measuredTicks / 2);

    const samples = new Float64Array(measuredTicks);
    let allFinite = true;
    let maxJointAnchorErrorM = 0;
    let maxLinearSpeedMps = 0;
    let maxAngularSpeedRadps = 0;
    let minBodyYM = Infinity;
    let minColliderLowestYM = Infinity;
    let terrainPenetrationDetected = false;

    for (let t = 0; t < measuredTicks; t++) {
      const t0 = performance.now();
      runner.stepOuterTick(warmupTicks + t, enableDrive);
      const t1 = performance.now();
      samples[t] = t1 - t0;

      if (t === midTick) {
        memoryMid = readMemorySnapshot(wasmMemory);
      }

      if (t % auditInterval === 0 || t === measuredTicks - 1) {
        for (let i = 0; i < bodyCount; i++) {
          const b = bodies[i]!;
          b.translation(scratchP1);
          b.rotation(scratchQ1);
          b.linvel(scratchV);
          b.angvel(scratchW);

          if (
            !Number.isFinite(scratchP1.x) ||
            !Number.isFinite(scratchP1.y) ||
            !Number.isFinite(scratchP1.z) ||
            !Number.isFinite(scratchQ1.x) ||
            !Number.isFinite(scratchQ1.y) ||
            !Number.isFinite(scratchQ1.z) ||
            !Number.isFinite(scratchQ1.w) ||
            !Number.isFinite(scratchV.x) ||
            !Number.isFinite(scratchV.y) ||
            !Number.isFinite(scratchV.z) ||
            !Number.isFinite(scratchW.x) ||
            !Number.isFinite(scratchW.y) ||
            !Number.isFinite(scratchW.z)
          ) {
            allFinite = false;
          }

          if (scratchP1.y < minBodyYM) minBodyYM = scratchP1.y;

          const linSpeed = Math.hypot(scratchV.x, scratchV.y, scratchV.z);
          if (linSpeed > maxLinearSpeedMps) maxLinearSpeedMps = linSpeed;
          const angSpeed = Math.hypot(scratchW.x, scratchW.y, scratchW.z);
          if (angSpeed > maxAngularSpeedRadps) maxAngularSpeedRadps = angSpeed;
        }

        // RL-009: Check each dynamic body's collider lowest point (using half-extents/radius) against groundY - 0.15 m
        for (let ci = 0; ci < colliderCount; ci++) {
          const col = dynamicColliders[ci]!;
          const cp = col.translation();
          const cq = col.rotation();
          const r10 = 2 * (cq.x * cq.y + cq.w * cq.z);
          const r11 = 1 - 2 * (cq.x * cq.x + cq.z * cq.z);
          const r12 = 2 * (cq.y * cq.z - cq.w * cq.x);
          const shapeType = col.shapeType();
          let halfExtentY = 0;
          if (shapeType === RAPIER.ShapeType.Cuboid) {
            const he = col.halfExtents();
            if (he) {
              halfExtentY = Math.abs(r10) * he.x + Math.abs(r11) * he.y + Math.abs(r12) * he.z;
            }
          } else if (shapeType === RAPIER.ShapeType.Cylinder) {
            const hh = col.halfHeight();
            const r = col.radius();
            const sinTheta = Math.sqrt(Math.max(0, 1 - r11 * r11));
            halfExtentY = Math.abs(r11) * hh + sinTheta * r;
          } else if (shapeType === RAPIER.ShapeType.Capsule) {
            halfExtentY = Math.abs(r11) * col.halfHeight() + col.radius();
          } else if (shapeType === RAPIER.ShapeType.Ball) {
            halfExtentY = col.radius();
          }
          const lowestY = cp.y - halfExtentY;
          if (lowestY < minColliderLowestYM) minColliderLowestYM = lowestY;
          const groundY = evaluatePracticeTerrainHeight(-cp.z);
          if (lowestY < groundY - 0.15) {
            terrainPenetrationDetected = true;
          }
        }

        // Check joint anchor separation (perpendicular to slider axis for prismatic, full 3D for revolute)
        for (let ji = 0; ji < fixture.joints.length; ji++) {
          const j = fixture.joints[ji]!;
          const bp = bodies[j.parentBodyIndex]!;
          const bc = bodies[j.childBodyIndex]!;
          bp.translation(scratchP1);
          bp.rotation(scratchQ1);
          bc.translation(scratchP2);
          bc.rotation(scratchQ2);

          rotateVecByQuat(
            j.anchorParent[0],
            j.anchorParent[1],
            j.anchorParent[2],
            scratchQ1.x,
            scratchQ1.y,
            scratchQ1.z,
            scratchQ1.w,
            scratchRot,
            0,
          );
          rotateVecByQuat(
            j.anchorChild[0],
            j.anchorChild[1],
            j.anchorChild[2],
            scratchQ2.x,
            scratchQ2.y,
            scratchQ2.z,
            scratchQ2.w,
            scratchRot,
            3,
          );

          const dx = scratchP2.x + scratchRot[3]! - (scratchP1.x + scratchRot[0]!);
          const dy = scratchP2.y + scratchRot[4]! - (scratchP1.y + scratchRot[1]!);
          const dz = scratchP2.z + scratchRot[5]! - (scratchP1.z + scratchRot[2]!);

          let err: number;
          if (j.kind === 'prismatic') {
            // Rotate axis into parent world frame to measure lateral error + limit overshoot
            rotateVecByQuat(
              j.axis[0],
              j.axis[1],
              j.axis[2],
              scratchQ1.x,
              scratchQ1.y,
              scratchQ1.z,
              scratchQ1.w,
              scratchRot,
              0,
            );
            const ax = scratchRot[0]!;
            const ay = scratchRot[1]!;
            const az = scratchRot[2]!;
            const along = dx * ax + dy * ay + dz * az;
            const px = dx - along * ax;
            const py = dy - along * ay;
            const pz = dz - along * az;
            const lateralErr = Math.hypot(px, py, pz);
            let limitOvershoot = 0;
            if (j.limitMin !== null && along < j.limitMin) limitOvershoot = j.limitMin - along;
            if (j.limitMax !== null && along > j.limitMax) limitOvershoot = along - j.limitMax;
            err = Math.max(lateralErr, limitOvershoot);
          } else {
            err = Math.hypot(dx, dy, dz);
          }
          if (err > maxJointAnchorErrorM) maxJointAnchorErrorM = err;
        }
      }
    }

    const memoryAfter = readMemorySnapshot(wasmMemory);
    const tickStats = computeLatencyStats(samples);
    const simulatedSeconds = measuredTicks * OUTER_DT;
    const realtimeFactor = tickStats.totalMs > 0 ? simulatedSeconds / (tickStats.totalMs / 1000) : 0;

    // Early vs Late window (first 20% vs last 20%) for degradation check
    const windowSize = Math.max(1, Math.floor(measuredTicks * 0.2));
    const earlyStats = computeLatencyStats(samples.subarray(0, windowSize));
    const lateStats = computeLatencyStats(samples.subarray(measuredTicks - windowSize));

    const jsHeapDeltaBytes =
      memoryBefore.jsHeapUsedBytes !== null && memoryAfter.jsHeapUsedBytes !== null
        ? memoryAfter.jsHeapUsedBytes - memoryBefore.jsHeapUsedBytes
        : null;
    const wasmMemoryDeltaBytes =
      memoryBefore.wasmMemoryBytes !== null && memoryAfter.wasmMemoryBytes !== null
        ? memoryAfter.wasmMemoryBytes - memoryBefore.wasmMemoryBytes
        : null;

    return {
      fixtureName: fixture.name,
      mode,
      counts: fixture.counts,
      warmupTicks,
      measuredTicks,
      tickStats,
      realtimeFactor,
      memoryBefore,
      memoryAfter,
      jsHeapDeltaBytes,
      wasmMemoryDeltaBytes,
      totalCollisionEvents: runner.totalCollisionEvents,
      stability: {
        ticksExecuted: measuredTicks,
        simulatedSeconds,
        allFinite,
        maxJointAnchorErrorM,
        maxLinearSpeedMps,
        maxAngularSpeedRadps,
        minBodyYM,
        minColliderLowestYM,
        terrainPenetrationDetected,
        earlyP95Ms: earlyStats.p95Ms,
        lateP95Ms: lateStats.p95Ms,
        stepTimeRatioLateOverEarly: earlyStats.p95Ms > 0 ? lateStats.p95Ms / earlyStats.p95Ms : 1,
        memoryStart: memoryBefore,
        memoryMid,
        memoryEnd: memoryAfter,
      },
    };
  } finally {
    runner.free();
    fixture.free();
  }
}

/**
 * Restores a Rapier World using a single reusable SerializationPipeline and
 * explicitly frees RawDeserializedWorld to prevent WASM heap leaks present in
 * RAPIER.World.restoreSnapshot() / World.fromRaw().
 */
export function restoreWorldWithPipeline(
  pipeline: RAPIER.SerializationPipeline,
  data: Uint8Array,
): RAPIER.World {
  const raw = pipeline.raw.deserializeAll(data);
  if (!raw) {
    throw new Error('SerializationPipeline.raw.deserializeAll returned null/undefined');
  }
  try {
    const world = RAPIER.World.fromRaw(raw);
    if (!world) {
      throw new Error('World.fromRaw returned null');
    }
    return world;
  } finally {
    raw.free();
  }
}

export function runSnapshotRestoreBenchmark(
  buildFixture: () => PhysicsFixture,
  iterations = 100,
  settleTicks = 60,
  wasmMemory: WebAssembly.Memory | null = null,
): SnapshotBenchmarkResult {
  const fixture = buildFixture();
  const runner = createOptimizedRunner(fixture);
  const pipeline = new RAPIER.SerializationPipeline();
  try {
    // Advance slightly so contacts and solver warm-start caches are populated
    for (let t = 0; t < settleTicks; t++) {
      runner.stepOuterTick(t, false);
    }

    // 1. Measure takeSnapshot() independently
    const takeSamples = new Float64Array(iterations);
    let snapshotBytes = 0;
    let lastSnapshot: Uint8Array | null = null;
    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      const snap = fixture.world.takeSnapshot();
      const t1 = performance.now();
      takeSamples[i] = t1 - t0;
      snapshotBytes = snap.byteLength;
      lastSnapshot = snap;
    }

    const snapForRestore = lastSnapshot ?? fixture.world.takeSnapshot();
    let handleReacquisitionVerified = true;

    // Warmup both restore paths (5 iterations) before timing
    for (let w = 0; w < 5; w++) {
      const rw = restoreWorldWithPipeline(pipeline, snapForRestore);
      if (w === 0) {
        for (let b = 0; b < fixture.dynamicBodyHandles.length; b++) {
          if (!rw.getRigidBody(fixture.dynamicBodyHandles[b]!)) {
            handleReacquisitionVerified = false;
          }
        }
      }
      rw.free();
    }

    // 2. Reused SerializationPipeline + explicit RawDeserializedWorld.free()
    const memoryBefore = readMemorySnapshot(wasmMemory);
    const restoreSamples = new Float64Array(iterations);
    for (let i = 0; i < iterations; i++) {
      const r0 = performance.now();
      const restored = restoreWorldWithPipeline(pipeline, snapForRestore);
      const r1 = performance.now();
      restoreSamples[i] = r1 - r0;
      restored.free();
    }
    const memoryAfter = readMemorySnapshot(wasmMemory);

    // 3. Legacy RAPIER.World.restoreSnapshot() comparison (leaks pipeline + RawDeserializedWorld)
    const legacyMemoryBefore = readMemorySnapshot(wasmMemory);
    const legacyRestoreSamples = new Float64Array(iterations);
    for (let i = 0; i < iterations; i++) {
      const r0 = performance.now();
      const restored = RAPIER.World.restoreSnapshot(snapForRestore);
      const r1 = performance.now();
      legacyRestoreSamples[i] = r1 - r0;
      restored.free();
    }
    const legacyMemoryAfter = readMemorySnapshot(wasmMemory);

    // Verify bit-exact equivalence between reused-pipeline restore and legacy restore,
    // plus 10-substep continuation equivalence vs original world
    let restoredStateBitExact = false;
    let continuationBitExact = false;
    if (lastSnapshot) {
      const restoredReused = restoreWorldWithPipeline(pipeline, lastSnapshot);
      const restoredLegacy = RAPIER.World.restoreSnapshot(lastSnapshot);
      const eqOrig = new RAPIER.EventQueue(true);
      const eqRest = new RAPIER.EventQueue(true);
      try {
        const snapReused = restoredReused.takeSnapshot();
        const snapLegacy = restoredLegacy.takeSnapshot();
        restoredStateBitExact = uint8ArraysEqual(snapReused, snapLegacy);

        for (let s = 0; s < 10; s++) {
          fixture.world.step(eqOrig);
          restoredReused.step(eqRest);
        }
        const snapOrigAfter = fixture.world.takeSnapshot();
        const snapRestAfter = restoredReused.takeSnapshot();
        continuationBitExact = uint8ArraysEqual(snapOrigAfter, snapRestAfter);
      } finally {
        eqOrig.free();
        eqRest.free();
        restoredReused.free();
        restoredLegacy.free();
      }
    }

    const restoreSnapshotStats = computeLatencyStats(restoreSamples);
    const legacyRestoreSnapshotStats = computeLatencyStats(legacyRestoreSamples);
    const pct = (base: number, opt: number): number => (base > 0 ? ((base - opt) / base) * 100 : 0);

    return {
      fixtureName: fixture.name,
      iterations,
      snapshotBytes,
      takeSnapshotStats: computeLatencyStats(takeSamples),
      restoreSnapshotStats,
      legacyRestoreSnapshotStats,
      restoreComparison: {
        p50ImprovementPct: pct(legacyRestoreSnapshotStats.p50Ms, restoreSnapshotStats.p50Ms),
        p95ImprovementPct: pct(legacyRestoreSnapshotStats.p95Ms, restoreSnapshotStats.p95Ms),
        p99ImprovementPct: pct(legacyRestoreSnapshotStats.p99Ms, restoreSnapshotStats.p99Ms),
        meanImprovementPct: pct(legacyRestoreSnapshotStats.meanMs, restoreSnapshotStats.meanMs),
        reusedWasmMemoryDeltaBytes:
          memoryBefore.wasmMemoryBytes !== null && memoryAfter.wasmMemoryBytes !== null
            ? memoryAfter.wasmMemoryBytes - memoryBefore.wasmMemoryBytes
            : null,
        legacyWasmMemoryDeltaBytes:
          legacyMemoryBefore.wasmMemoryBytes !== null && legacyMemoryAfter.wasmMemoryBytes !== null
            ? legacyMemoryAfter.wasmMemoryBytes - legacyMemoryBefore.wasmMemoryBytes
            : null,
        reusedJsHeapDeltaBytes:
          memoryBefore.jsHeapUsedBytes !== null && memoryAfter.jsHeapUsedBytes !== null
            ? memoryAfter.jsHeapUsedBytes - memoryBefore.jsHeapUsedBytes
            : null,
        legacyJsHeapDeltaBytes:
          legacyMemoryBefore.jsHeapUsedBytes !== null && legacyMemoryAfter.jsHeapUsedBytes !== null
            ? legacyMemoryAfter.jsHeapUsedBytes - legacyMemoryBefore.jsHeapUsedBytes
            : null,
        restoredStateBitExact,
      },
      handleReacquisitionVerified,
      continuationBitExact,
      memoryBefore,
      memoryAfter,
      legacyMemoryBefore,
      legacyMemoryAfter,
    };
  } finally {
    pipeline.free();
    runner.free();
    fixture.free();
  }
}

export const benchmarkCheckpoints = runSnapshotRestoreBenchmark;

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function float64BitEqual(a: Float64Array, b: Float64Array): { bitExact: boolean; maxAbsDiff: number } {
  if (a.length !== b.length) return { bitExact: false, maxAbsDiff: Infinity };
  const ba = new BigUint64Array(a.buffer, a.byteOffset, a.length);
  const bb = new BigUint64Array(b.buffer, b.byteOffset, b.length);
  let bitExact = true;
  let maxAbsDiff = 0;
  for (let i = 0; i < a.length; i++) {
    if (ba[i] !== bb[i]) bitExact = false;
    const diff = Math.abs(a[i]! - b[i]!);
    if (diff > maxAbsDiff) maxAbsDiff = diff;
  }
  return { bitExact, maxAbsDiff };
}

function medianOf(values: readonly number[]): number {
  const sorted = Float64Array.from(values);
  sorted.sort();
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) * 0.5;
}

/**
 * A/B optimization comparison following Section 10.3:
 * >= 3 rounds, alternating AB/BA order, median of rounds, and bit-exact state equivalence proof.
 */
export function runABOptimizationComparison(
  buildFixture: () => PhysicsFixture,
  options: {
    readonly rounds?: number;
    readonly warmupTicks?: number;
    readonly ticksPerRound?: number;
    readonly enableDrive?: boolean;
  } = {},
): ABComparisonResult {
  const rounds = Math.max(3, options.rounds ?? 3);
  const warmupTicks = options.warmupTicks ?? 60;
  const ticksPerRound = options.ticksPerRound ?? 600;

  let fixtureName = '';
  let allBitExact = true;
  let globalMaxDiff = 0;
  let allSnapshotsIdentical = true;

  const baseP50: number[] = [];
  const baseP95: number[] = [];
  const baseP99: number[] = [];
  const baseMean: number[] = [];
  const optP50: number[] = [];
  const optP95: number[] = [];
  const optP99: number[] = [];
  const optMean: number[] = [];

  const roundDetails: {
    readonly round: number;
    readonly order: 'AB' | 'BA';
    readonly baseline: LatencyStats;
    readonly optimized: LatencyStats;
    readonly bitExact: boolean;
  }[] = [];

  const runSingle = (mode: 'baseline' | 'optimized') => {
    const fixture = buildFixture();
    fixtureName = fixture.name;
    const enableDrive = options.enableDrive ?? fixture.defaultEnableDrive;
    const runner = mode === 'optimized' ? createOptimizedRunner(fixture) : createBaselineRunner(fixture);
    try {
      for (let t = 0; t < warmupTicks; t++) {
        runner.stepOuterTick(t, enableDrive);
      }
      const samples = new Float64Array(ticksPerRound);
      for (let t = 0; t < ticksPerRound; t++) {
        const t0 = performance.now();
        runner.stepOuterTick(warmupTicks + t, enableDrive);
        const t1 = performance.now();
        samples[t] = t1 - t0;
      }
      const state = runner.captureStateVector();
      const snapshot = fixture.world.takeSnapshot();
      return { stats: computeLatencyStats(samples), state, snapshot };
    } finally {
      runner.free();
      fixture.free();
    }
  };

  for (let r = 0; r < rounds; r++) {
    const order: 'AB' | 'BA' = r % 2 === 0 ? 'AB' : 'BA';
    const first = order === 'AB' ? runSingle('baseline') : runSingle('optimized');
    const second = order === 'AB' ? runSingle('optimized') : runSingle('baseline');

    const baseRes = order === 'AB' ? first : second;
    const optRes = order === 'AB' ? second : first;

    const eq = float64BitEqual(baseRes.state, optRes.state);
    const snapEq = uint8ArraysEqual(baseRes.snapshot, optRes.snapshot);
    if (!eq.bitExact) allBitExact = false;
    if (eq.maxAbsDiff > globalMaxDiff) globalMaxDiff = eq.maxAbsDiff;
    if (!snapEq) allSnapshotsIdentical = false;

    baseP50.push(baseRes.stats.p50Ms);
    baseP95.push(baseRes.stats.p95Ms);
    baseP99.push(baseRes.stats.p99Ms);
    baseMean.push(baseRes.stats.meanMs);
    optP50.push(optRes.stats.p50Ms);
    optP95.push(optRes.stats.p95Ms);
    optP99.push(optRes.stats.p99Ms);
    optMean.push(optRes.stats.meanMs);

    roundDetails.push({
      round: r + 1,
      order,
      baseline: baseRes.stats,
      optimized: optRes.stats,
      bitExact: eq.bitExact && snapEq,
    });
  }

  const b50 = medianOf(baseP50);
  const b95 = medianOf(baseP95);
  const b99 = medianOf(baseP99);
  const bMean = medianOf(baseMean);
  const o50 = medianOf(optP50);
  const o95 = medianOf(optP95);
  const o99 = medianOf(optP99);
  const oMean = medianOf(optMean);

  const pct = (base: number, opt: number): number => (base > 0 ? ((base - opt) / base) * 100 : 0);

  return {
    fixtureName,
    rounds,
    ticksPerRound,
    warmupTicks,
    baselineMedianP50Ms: b50,
    baselineMedianP95Ms: b95,
    baselineMedianP99Ms: b99,
    baselineMedianMeanMs: bMean,
    optimizedMedianP50Ms: o50,
    optimizedMedianP95Ms: o95,
    optimizedMedianP99Ms: o99,
    optimizedMedianMeanMs: oMean,
    p50ImprovementPct: pct(b50, o50),
    p95ImprovementPct: pct(b95, o95),
    p99ImprovementPct: pct(b99, o99),
    meanImprovementPct: pct(bMean, oMean),
    bitExactStateMatch: allBitExact,
    maxStateAbsDiff: globalMaxDiff,
    snapshotBytesIdentical: allSnapshotsIdentical,
    roundDetails,
  };
}

// ============================================================================
// World Lifecycle Create/Dispose Leak Check (PR6 Thread #34 safe refIdx)
// ============================================================================

export interface WorldLifecycleLeakResult {
  readonly fixtureName: string;
  readonly cycles: number;
  readonly ticksPerCycle: number;
  readonly referenceCycleIndex: number;
  readonly wasmMemoryBytesPerCycle: readonly (number | null)[];
  readonly steadyStateWasmDeltaBytes: number | null;
  readonly wasmMemoryAvailable: boolean;
}

export function runWorldLifecycleLeakCheck(
  buildFixture: () => PhysicsFixture,
  options: {
    readonly cycles?: number;
    readonly ticksPerCycle?: number;
    readonly enableDrive?: boolean;
    readonly wasmMemory?: WebAssembly.Memory | null;
  } = {},
): WorldLifecycleLeakResult {
  const cycles = Math.max(2, options.cycles ?? 20);
  const ticksPerCycle = options.ticksPerCycle ?? 10;
  const wasmMemory = options.wasmMemory ?? null;
  const referenceCycleIndex = Math.min(4, Math.max(0, cycles - 2));

  let fixtureName = '';
  const wasmMemoryBytesPerCycle: (number | null)[] = [];

  for (let c = 0; c < cycles; c++) {
    const fixture = buildFixture();
    fixtureName = fixture.name;
    const enableDrive = options.enableDrive ?? fixture.defaultEnableDrive;
    const runner = createOptimizedRunner(fixture);
    try {
      for (let t = 0; t < ticksPerCycle; t++) {
        runner.stepOuterTick(t, enableDrive);
      }
    } finally {
      runner.free();
      fixture.free();
    }
    wasmMemoryBytesPerCycle.push(wasmMemory ? wasmMemory.buffer.byteLength : null);
  }

  const refBytes = wasmMemoryBytesPerCycle[referenceCycleIndex] ?? null;
  const lastBytes = wasmMemoryBytesPerCycle[cycles - 1] ?? null;
  const steadyStateWasmDeltaBytes =
    refBytes !== null && lastBytes !== null ? lastBytes - refBytes : null;

  return {
    fixtureName,
    cycles,
    ticksPerCycle,
    referenceCycleIndex,
    wasmMemoryBytesPerCycle,
    steadyStateWasmDeltaBytes,
    wasmMemoryAvailable: wasmMemory !== null,
  };
}
