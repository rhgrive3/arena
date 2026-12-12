import {
  DEFAULT_P0_WORLD_CONFIG,
  RapierPhysicsAdapter,
  type GateOutcome,
  type PercentileStatsMs,
  type PhysicsAdapter,
  type PhysicsWorldConfig,
  type Quat,
  type Vec3,
} from '@forge-arena/physics-rapier';

const OUTER_TICK_HZ = 120;
const SUBSTEPS_PER_TICK = 2;
const SUBSTEP_DT = 1 / (OUTER_TICK_HZ * SUBSTEPS_PER_TICK);
const QUAT_IDENTITY = [0, 0, 0, 1] as const;

export interface Ph14PerfOptions {
  /** Number of outer ticks (120Hz) for PH14 max-scale benchmark. Default: 600 (5s); long-duration: 14400 (120s). */
  readonly longDurationTicks?: number;
  /** Number of A/B pairs (even, minimum 4; executed in alternating ABBAABBA order to cancel linear drift). Default: 4. */
  readonly abRounds?: number;
}

export interface BuiltRoverFixture {
  readonly adapter: RapierPhysicsAdapter;
  readonly dynamicBodyIds: readonly string[];
  readonly drivenJoints: ReadonlyArray<{
    readonly jointId: string;
    readonly bodyA: string;
    readonly bodyB: string;
    readonly side: 1 | -1;
    readonly torqueSign: number;
  }>;
  readonly sliderJoints: ReadonlyArray<{
    readonly jointId: string;
    readonly bodyA: string;
    readonly bodyB: string;
    readonly stiffness: number;
    readonly damping: number;
  }>;
  readonly dampedHingeJoints: ReadonlyArray<{
    readonly jointId: string;
    readonly bodyA: string;
    readonly bodyB: string;
    readonly stiffness: number;
    readonly damping: number;
    readonly maxTorqueNm: number;
  }>;
  readonly allJointIds: readonly string[];
  readonly machineColliderCount: number;
  readonly totalColliderCount: number;
  /** Deterministic shuttle direction (+1 toward +s/-Z, -1 toward -s/+Z) */
  shuttleDir: 1 | -1;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function boxPrincipalInertia(massKg: number, sx: number, sy: number, sz: number): Vec3 {
  return [
    (massKg / 12) * (sy * sy + sz * sz),
    (massKg / 12) * (sx * sx + sz * sz),
    (massKg / 12) * (sx * sx + sy * sy),
  ];
}

function cylinderXPrincipalInertia(massKg: number, radius: number, length: number): Vec3 {
  const ix = 0.5 * massKg * radius * radius;
  const iyz = (massKg / 12) * (3 * radius * radius + length * length);
  return [ix, iyz, iyz];
}

/** Rotates local forward vector (0, 0, -1) by unit quaternion q = [x, y, z, w]. */
function forwardWorldFromQuat(q: Quat): Vec3 {
  const [qx, qy, qz, qw] = q;
  // R * (0, 0, -1) = -col2(R)
  const fx = -(2 * (qx * qz + qw * qy));
  const fy = -(2 * (qy * qz - qw * qx));
  const fz = -(1 - 2 * (qx * qx + qy * qy));
  return [fx, fy, fz];
}

function percentileSorted(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0] ?? 0;
  const idx = p * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.min(n - 1, Math.ceil(idx));
  const frac = idx - lo;
  const vLo = sorted[lo] ?? 0;
  const vHi = sorted[hi] ?? vLo;
  return vLo + frac * (vHi - vLo);
}

/**
 * Computes min / p50 / p95 / p99 / max / mean statistics from millisecond timing samples.
 */
export function computePercentiles(samples: number[]): PercentileStatsMs {
  const n = samples.length;
  if (n === 0) {
    return {
      sampleCount: 0,
      minMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      meanMs: 0,
    };
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    sum += sorted[i] ?? 0;
  }
  return {
    sampleCount: n,
    minMs: sorted[0] ?? 0,
    p50Ms: percentileSorted(sorted, 0.5),
    p95Ms: percentileSorted(sorted, 0.95),
    p99Ms: percentileSorted(sorted, 0.99),
    maxMs: sorted[n - 1] ?? 0,
    meanMs: sum / n,
  };
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return percentileSorted(sorted, 0.5);
}

function iqrOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return percentileSorted(sorted, 0.75) - percentileSorted(sorted, 0.25);
}

/**
 * Builds a shared-vertex TriMesh terrain with 50mm s-sampling (Spec 8.2),
 * upward-facing (+Y) winding, flat spawn zone s in [-10, 4], gentle undulation on [4, 10],
 * and runout to s = 18. Shuttle feedback keeps machines strictly within s in [-4, 10].
 */
function buildTerrainMeshData(): { vertices: Float32Array; indices: Uint32Array } {
  const sMin = -10.0;
  const sMax = 18.0;
  const stepM = 0.05;
  const numRows = Math.round((sMax - sMin) / stepM) + 1; // 561 rows -> 1120 triangles
  const halfWidth = 4.0;

  const vertices = new Float32Array(numRows * 2 * 3);
  for (let i = 0; i < numRows; i += 1) {
    const s = sMin + i * stepM;
    const z = -s;
    let y = 0;
    if (s > 4.0 && s < 10.0) {
      // Smooth 0.12m undulation hump so suspension & climbing are continuously exercised
      const u = (s - 4.0) / 6.0;
      y = 0.06 * (1 - Math.cos(2 * Math.PI * u));
    }
    const base = i * 6;
    // Left vertex (-halfWidth)
    vertices[base] = -halfWidth;
    vertices[base + 1] = y;
    vertices[base + 2] = z;
    // Right vertex (+halfWidth)
    vertices[base + 3] = halfWidth;
    vertices[base + 4] = y;
    vertices[base + 5] = z;
  }

  const numStrips = numRows - 1;
  const indices = new Uint32Array(numStrips * 2 * 3);
  for (let i = 0; i < numStrips; i += 1) {
    const l0 = i * 2;
    const r0 = l0 + 1;
    const l1 = l0 + 2;
    const r1 = l0 + 3;
    const base = i * 6;
    // Upward (+Y) winding for z = -s (dz < 0): (l0, r0, r1) and (l0, r1, l1)
    indices[base] = l0;
    indices[base + 1] = r0;
    indices[base + 2] = r1;
    indices[base + 3] = l0;
    indices[base + 4] = r1;
    indices[base + 5] = l1;
  }

  return { vertices, indices };
}

const CACHED_TERRAIN_MESH = buildTerrainMeshData();

function addTerrainToAdapter(adapter: PhysicsAdapter): void {
  adapter.createBody({
    id: 'terrain',
    kind: 'fixed',
    pose: { p: [0, 0, 0], q: QUAT_IDENTITY },
  });
  adapter.createCollider({
    id: 'terrain_mesh',
    bodyId: 'terrain',
    shape: {
      kind: 'trimesh',
      vertices: CACHED_TERRAIN_MESH.vertices,
      indices: CACHED_TERRAIN_MESH.indices,
      flags: 'fixInternalEdges',
    },
    materialFrictionMu: 0.85, // asphalt
    restitution: 0.05,
  });
}

/**
 * Small representative rover fixture (Spec 13 Reference Rover equivalent):
 * 5 dynamic bodies (chassis + 4 wheels), 11 machine colliders (+1 terrain), 4 continuous hinges, 4 drives.
 */
export function buildSmallRoverWorld(configOverrides?: Partial<PhysicsWorldConfig>): BuiltRoverFixture {
  const adapter = new RapierPhysicsAdapter({
    ...DEFAULT_P0_WORLD_CONFIG,
    ...configOverrides,
  });
  addTerrainToAdapter(adapter);

  const spawnY = 0.215; // wheel radius 0.21m -> 5mm above y=0 (Spec 5 #8)
  const dynamicBodyIds: string[] = [];
  const allJointIds: string[] = [];
  const drivenJoints: Array<{
    jointId: string;
    bodyA: string;
    bodyB: string;
    side: 1 | -1;
    torqueSign: number;
  }> = [];

  // Body 0: Composite chassis (7 colliders: deck + battery + computer + 4 motors)
  adapter.createBody({
    id: 'chassis',
    kind: 'dynamic',
    pose: { p: [0, spawnY, 0], q: QUAT_IDENTITY },
    massProperties: {
      massKg: 12.026,
      localCom: [0, 0.015, 0],
      principalInertia: boxPrincipalInertia(12.026, 0.44, 0.14, 0.64),
      principalFrame: QUAT_IDENTITY,
    },
    canSleep: false,
  });
  dynamicBodyIds.push('chassis');

  const chassisColliders: ReadonlyArray<{
    id: string;
    p: Vec3;
    halfExtents: Vec3;
    mu: number;
  }> = [
    { id: 'c_deck', p: [0, 0, 0], halfExtents: [0.15, 0.0075, 0.32], mu: 0.35 },
    { id: 'c_battery', p: [0, 0.0475, 0], halfExtents: [0.06, 0.04, 0.08], mu: 0.35 },
    { id: 'c_computer', p: [0, 0.1025, 0], halfExtents: [0.04, 0.015, 0.03], mu: 0.3 },
    { id: 'c_motor_fr', p: [0.2, 0, -0.22], halfExtents: [0.05, 0.03, 0.04], mu: 0.35 },
    { id: 'c_motor_rr', p: [0.2, 0, 0.22], halfExtents: [0.05, 0.03, 0.04], mu: 0.35 },
    { id: 'c_motor_fl', p: [-0.2, 0, -0.22], halfExtents: [0.05, 0.03, 0.04], mu: 0.35 },
    { id: 'c_motor_rl', p: [-0.2, 0, 0.22], halfExtents: [0.05, 0.03, 0.04], mu: 0.35 },
  ];
  for (const col of chassisColliders) {
    adapter.createCollider({
      id: col.id,
      bodyId: 'chassis',
      localPose: { p: col.p, q: QUAT_IDENTITY },
      shape: { kind: 'box', halfExtents: col.halfExtents },
      materialFrictionMu: col.mu,
      restitution: 0.05,
      density: 0,
    });
  }

  // Bodies 1..4: 4 W210 wheels (radius 0.21m, width 0.11m, mass 1.80kg)
  const wheelSpecs: ReadonlyArray<{
    id: string;
    jointId: string;
    side: 1 | -1;
    z: number;
  }> = [
    { id: 'wheel_fr', jointId: 'hinge_fr', side: 1, z: -0.22 },
    { id: 'wheel_rr', jointId: 'hinge_rr', side: 1, z: 0.22 },
    { id: 'wheel_fl', jointId: 'hinge_fl', side: -1, z: -0.22 },
    { id: 'wheel_rl', jointId: 'hinge_rl', side: -1, z: 0.22 },
  ];

  const wheelRadius = 0.21;
  const wheelHalfLen = 0.055;
  const wheelMass = 1.8;
  const wheelInertia = cylinderXPrincipalInertia(wheelMass, wheelRadius, wheelHalfLen * 2);

  for (const w of wheelSpecs) {
    const wx = w.side * 0.305;
    adapter.createBody({
      id: w.id,
      kind: 'dynamic',
      pose: { p: [wx, spawnY, w.z], q: QUAT_IDENTITY },
      massProperties: {
        massKg: wheelMass,
        localCom: [0, 0, 0],
        principalInertia: wheelInertia,
        principalFrame: QUAT_IDENTITY,
      },
      canSleep: false,
    });
    dynamicBodyIds.push(w.id);

    adapter.createCollider({
      id: `col_${w.id}`,
      bodyId: w.id,
      shape: { kind: 'cylinderX', halfLength: wheelHalfLen, radius: wheelRadius },
      materialFrictionMu: 0.95, // rubber
      restitution: 0.05,
      density: 0,
    });

    adapter.createJoint({
      id: w.jointId,
      kind: 'hinge',
      bodyA: 'chassis',
      bodyB: w.id,
      anchorA: [w.side * 0.25, 0, w.z],
      anchorB: [-w.side * wheelHalfLen, 0, 0],
      axisA: [1, 0, 0],
      axisB: [1, 0, 0],
      limits: null,
      contactsEnabled: false,
    });
    allJointIds.push(w.jointId);
    drivenJoints.push({
      jointId: w.jointId,
      bodyA: 'chassis',
      bodyB: w.id,
      side: w.side,
      torqueSign: -1, // negative +X rotation rolls forward toward -Z
    });
  }

  return {
    adapter,
    dynamicBodyIds,
    drivenJoints,
    sliderJoints: [],
    dampedHingeJoints: [],
    allJointIds,
    machineColliderCount: 11,
    totalColliderCount: 12,
    shuttleDir: 1,
  };
}

/**
 * Maximum-scale synthetic fixture (Spec 8.1 & PH14):
 * - Strictly 48 dynamic rigid bodies (1 chassis + 8 bogies * 5 links + 7 dorsal mast links)
 * - Strictly 160 machine colliders (19 on chassis + 8 * 15 on bogies + 7 * 3 on mast) + 1 static TriMesh terrain
 * - Strictly 47 movable joints (spanning tree, 0 closed loops: 8 hip limited hinges, 8 sliders, 8 arm limited hinges, 16 driven continuous wheel hinges, 7 mast limited hinges)
 * - Strictly 16 active drives with terrain rolling contact
 * - Total mass 30.1 kg (<= 50 kg), min body mass 0.30 kg (>= 0.05 kg), max ratio 26.7:1 (<= 100:1)
 * - Bounding box ~1.20m W x 0.95m H x 1.68m L (within 1.5 x 1.2 x 1.8m)
 */
export function buildMaxScalePh14World(configOverrides?: Partial<PhysicsWorldConfig>): BuiltRoverFixture {
  const adapter = new RapierPhysicsAdapter({
    ...DEFAULT_P0_WORLD_CONFIG,
    ...configOverrides,
  });
  addTerrainToAdapter(adapter);

  const dynamicBodyIds: string[] = [];
  const allJointIds: string[] = [];
  const drivenJoints: Array<{
    jointId: string;
    bodyA: string;
    bodyB: string;
    side: 1 | -1;
    torqueSign: number;
  }> = [];
  const sliderJoints: Array<{
    jointId: string;
    bodyA: string;
    bodyB: string;
    stiffness: number;
    damping: number;
  }> = [];
  const dampedHingeJoints: Array<{
    jointId: string;
    bodyA: string;
    bodyB: string;
    stiffness: number;
    damping: number;
    maxTorqueNm: number;
  }> = [];
  let machineColliderCount = 0;

  // Body 0: Central chassis spine (y = 0.36, 19 colliders, mass 8.0 kg)
  const chassisY = 0.36;
  adapter.createBody({
    id: 'chassis',
    kind: 'dynamic',
    pose: { p: [0, chassisY, 0], q: QUAT_IDENTITY },
    massProperties: {
      massKg: 8.0,
      localCom: [0, 0, 0],
      principalInertia: boxPrincipalInertia(8.0, 0.36, 0.12, 1.48),
      principalFrame: QUAT_IDENTITY,
    },
    canSleep: false,
  });
  dynamicBodyIds.push('chassis');

  // 1 main spine box + 18 non-overlapping sub-module boxes on top = 19 colliders
  adapter.createCollider({
    id: 'chassis_spine',
    bodyId: 'chassis',
    localPose: { p: [0, 0, 0], q: QUAT_IDENTITY },
    shape: { kind: 'box', halfExtents: [0.16, 0.02, 0.72] },
    materialFrictionMu: 0.35,
    restitution: 0.05,
    density: 0,
  });
  machineColliderCount += 1;

  for (let i = 0; i < 18; i += 1) {
    const row = Math.floor(i / 3); // 0..5 along Z
    const col = i % 3; // 0..2 along X
    const lx = (col - 1) * 0.095;
    const lz = -0.58 + row * 0.232;
    adapter.createCollider({
      id: `chassis_mod_${i}`,
      bodyId: 'chassis',
      localPose: { p: [lx, 0.045, lz], q: QUAT_IDENTITY },
      shape: { kind: 'box', halfExtents: [0.038, 0.02, 0.08] },
      materialFrictionMu: 0.35,
      restitution: 0.05,
      density: 0,
    });
    machineColliderCount += 1;
  }

  // 8 bogie branches: 2 sides (-1, +1) x 4 rows (z = -0.66, -0.22, +0.22, +0.66)
  // Each branch: hip (3 cols) -> slider (3 cols) -> arm (3 cols) -> wheelA (3 cols) + wheelB (3 cols)
  // = 5 bodies, 5 joints, 15 colliders per branch => 40 bodies, 40 joints, 120 colliders total
  const zRows = [-0.66, -0.22, 0.22, 0.66] as const;
  const wheelRadius = 0.08;
  const wheelHalfLen = 0.025;
  const wheelY = wheelRadius + 0.005; // 0.085m -> 5mm above y=0 terrain

  for (const side of [-1, 1] as const) {
    const sLabel = side < 0 ? 'L' : 'R';
    for (let r = 0; r < zRows.length; r += 1) {
      const zRow = zRows[r] ?? 0;
      const prefix = `b_${sLabel}${r}`;

      // 1) Hip link (limited hinge to chassis along Z axis)
      const hipId = `${prefix}_hip`;
      const hipX = side * 0.24;
      const hipY = chassisY;
      adapter.createBody({
        id: hipId,
        kind: 'dynamic',
        pose: { p: [hipX, hipY, zRow], q: QUAT_IDENTITY },
        massProperties: {
          massKg: 0.5,
          localCom: [0, 0, 0],
          principalInertia: boxPrincipalInertia(0.5, 0.14, 0.04, 0.06),
          principalFrame: QUAT_IDENTITY,
        },
        canSleep: false,
      });
      dynamicBodyIds.push(hipId);

      for (let c = 0; c < 3; c += 1) {
        adapter.createCollider({
          id: `${hipId}_c${c}`,
          bodyId: hipId,
          localPose: { p: [0, 0, (c - 1) * 0.022], q: QUAT_IDENTITY },
          shape: { kind: 'box', halfExtents: [0.06, 0.015, 0.009] },
          materialFrictionMu: 0.35,
          restitution: 0.05,
          density: 0,
        });
        machineColliderCount += 1;
      }

      const hipJointId = `${prefix}_j_hip`;
      adapter.createJoint({
        id: hipJointId,
        kind: 'hinge',
        bodyA: 'chassis',
        bodyB: hipId,
        anchorA: [side * 0.16, 0, zRow],
        anchorB: [-side * 0.08, 0, 0],
        axisA: [0, 0, 1],
        axisB: [0, 0, 1],
        limits: [-0.2, 0.2],
        contactsEnabled: false,
      });
      allJointIds.push(hipJointId);
      // Passive torsional spring-damper on hip roll hinge supporting ~4.5 N*m static bogie gravity torque
      // (static sag ~0.13 rad, well inside [-0.20, 0.20] limits). Since slider is prismatic along Y, the entire
      // bogie assembly (2.5 kg, I_eff_Z >= 0.065 kg*m^2) rotates with hip: dt*sqrt(k/I_eff) ~ 0.097 <= 0.25.
      dampedHingeJoints.push({
        jointId: hipJointId,
        bodyA: 'chassis',
        bodyB: hipId,
        stiffness: 35.0,
        damping: 0.6,
        maxTorqueNm: 10.0,
      });

      // 2) Vertical suspension slider (prismatic joint along +Y)
      const sliderId = `${prefix}_slider`;
      const sliderX = side * 0.34;
      const sliderY = 0.24;
      adapter.createBody({
        id: sliderId,
        kind: 'dynamic',
        pose: { p: [sliderX, sliderY, zRow], q: QUAT_IDENTITY },
        massProperties: {
          massKg: 0.4,
          localCom: [0, 0, 0],
          principalInertia: boxPrincipalInertia(0.4, 0.04, 0.12, 0.04),
          principalFrame: QUAT_IDENTITY,
        },
        canSleep: false,
      });
      dynamicBodyIds.push(sliderId);

      for (let c = 0; c < 3; c += 1) {
        adapter.createCollider({
          id: `${sliderId}_c${c}`,
          bodyId: sliderId,
          localPose: { p: [0, (c - 1) * 0.036, 0], q: QUAT_IDENTITY },
          shape: { kind: 'box', halfExtents: [0.016, 0.015, 0.016] },
          materialFrictionMu: 0.35,
          restitution: 0.05,
          density: 0,
        });
        machineColliderCount += 1;
      }

      const sliderJointId = `${prefix}_j_slider`;
      adapter.createJoint({
        id: sliderJointId,
        kind: 'slider',
        bodyA: hipId,
        bodyB: sliderId,
        anchorA: [side * 0.1, -0.06, 0],
        anchorB: [0, 0.06, 0],
        axisA: [0, 1, 0],
        axisB: [0, 1, 0],
        limits: [-0.05, 0.05],
        contactsEnabled: false,
      });
      allJointIds.push(sliderJointId);
      // Safe explicit spring-damper: dt=1/240, m_eff >= 0.35 => dt*sqrt(k/m) ~ 0.16 <= 0.25, c*dt/m ~ 0.24 <= 0.5
      sliderJoints.push({
        jointId: sliderJointId,
        bodyA: hipId,
        bodyB: sliderId,
        stiffness: 450,
        damping: 20,
      });

      // 3) Bogie rocker arm (limited hinge to slider along +X)
      const armId = `${prefix}_arm`;
      const armX = side * 0.43;
      const armY = wheelY + 0.04;
      adapter.createBody({
        id: armId,
        kind: 'dynamic',
        pose: { p: [armX, armY, zRow], q: QUAT_IDENTITY },
        massProperties: {
          massKg: 0.4,
          localCom: [0, 0, 0],
          principalInertia: boxPrincipalInertia(0.4, 0.04, 0.04, 0.22),
          principalFrame: QUAT_IDENTITY,
        },
        canSleep: false,
      });
      dynamicBodyIds.push(armId);

      for (let c = 0; c < 3; c += 1) {
        adapter.createCollider({
          id: `${armId}_c${c}`,
          bodyId: armId,
          localPose: { p: [0, 0, (c - 1) * 0.072], q: QUAT_IDENTITY },
          shape: { kind: 'box', halfExtents: [0.018, 0.015, 0.032] },
          materialFrictionMu: 0.35,
          restitution: 0.05,
          density: 0,
        });
        machineColliderCount += 1;
      }

      const armJointId = `${prefix}_j_arm`;
      adapter.createJoint({
        id: armJointId,
        kind: 'hinge',
        bodyA: sliderId,
        bodyB: armId,
        anchorA: [side * 0.045, -(sliderY - armY), 0],
        anchorB: [-side * 0.045, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limits: [-0.3, 0.3],
        contactsEnabled: false,
      });
      allJointIds.push(armJointId);

      // 4 & 5) Two driven wheels per bogie (wheelA at zRow - 0.10, wheelB at zRow + 0.10)
      const wheelOffsets = [
        { suffix: 'wA', dz: -0.1 },
        { suffix: 'wB', dz: 0.1 },
      ] as const;

      for (const wo of wheelOffsets) {
        const wheelId = `${prefix}_${wo.suffix}`;
        const wheelX = side * 0.52;
        adapter.createBody({
          id: wheelId,
          kind: 'dynamic',
          pose: { p: [wheelX, wheelY, zRow + wo.dz], q: QUAT_IDENTITY },
          massProperties: {
            massKg: 0.6,
            localCom: [0, 0, 0],
            principalInertia: cylinderXPrincipalInertia(0.6, wheelRadius, wheelHalfLen * 2),
            principalFrame: QUAT_IDENTITY,
          },
          canSleep: false,
        });
        dynamicBodyIds.push(wheelId);

        // 3 colliders per wheel: main tire cylinder + 2 coaxial inner/outer hub guards (non-protruding)
        adapter.createCollider({
          id: `${wheelId}_tire`,
          bodyId: wheelId,
          shape: { kind: 'cylinderX', halfLength: wheelHalfLen, radius: wheelRadius },
          materialFrictionMu: 0.95,
          restitution: 0.05,
          density: 0,
        });
        adapter.createCollider({
          id: `${wheelId}_hub_in`,
          bodyId: wheelId,
          localPose: { p: [-side * 0.015, 0, 0], q: QUAT_IDENTITY },
          shape: { kind: 'cylinderX', halfLength: 0.008, radius: 0.04 },
          materialFrictionMu: 0.35,
          restitution: 0.05,
          density: 0,
        });
        adapter.createCollider({
          id: `${wheelId}_hub_out`,
          bodyId: wheelId,
          localPose: { p: [side * 0.015, 0, 0], q: QUAT_IDENTITY },
          shape: { kind: 'cylinderX', halfLength: 0.008, radius: 0.04 },
          materialFrictionMu: 0.35,
          restitution: 0.05,
          density: 0,
        });
        machineColliderCount += 3;

        const wJointId = `${prefix}_j_${wo.suffix}`;
        adapter.createJoint({
          id: wJointId,
          kind: 'hinge',
          bodyA: armId,
          bodyB: wheelId,
          anchorA: [side * 0.065, -(armY - wheelY), wo.dz],
          anchorB: [-side * wheelHalfLen, 0, 0],
          axisA: [1, 0, 0],
          axisB: [1, 0, 0],
          limits: null,
          contactsEnabled: false,
        });
        allJointIds.push(wJointId);
        drivenJoints.push({
          jointId: wJointId,
          bodyA: armId,
          bodyB: wheelId,
          side,
          torqueSign: -1,
        });
      }
    }
  }

  // 7 dorsal articulated sensor pods mounted along the chassis spine (7 bodies, 7 limited hinges, 21 colliders)
  // Mounted directly on chassis (spanning tree, 0 closed loops) to avoid 7-deep serial inverted-pendulum
  // PGS ill-conditioning while preserving exact 48/160/47/16 counts and alternating X/Z limited hinge axes.
  // Total dynamic bodies: 1 + 40 + 7 = 48
  // Total movable joints: 40 + 7 = 47
  // Total machine colliders: 19 + 120 + 21 = 160
  const mastY = chassisY + 0.11; // anchorA=[0,0.08,zM] matches anchorB=[0,-0.03,0] with 0.000m initial error
  for (let m = 0; m < 7; m += 1) {
    const mastId = `mast_${m}`;
    const mastZ = -0.54 + m * 0.18;
    adapter.createBody({
      id: mastId,
      kind: 'dynamic',
      pose: { p: [0, mastY, mastZ], q: QUAT_IDENTITY },
      massProperties: {
        massKg: 0.3,
        localCom: [0, 0, 0],
        principalInertia: boxPrincipalInertia(0.3, 0.08, 0.05, 0.08),
        principalFrame: QUAT_IDENTITY,
      },
      canSleep: false,
    });
    dynamicBodyIds.push(mastId);

    for (let c = 0; c < 3; c += 1) {
      adapter.createCollider({
        id: `${mastId}_c${c}`,
        bodyId: mastId,
        localPose: { p: [(c - 1) * 0.02, 0, 0], q: QUAT_IDENTITY },
        shape: { kind: 'box', halfExtents: [0.008, 0.02, 0.018] },
        materialFrictionMu: 0.3,
        restitution: 0.05,
        density: 0,
      });
      machineColliderCount += 1;
    }

    const mastJointId = `j_mast_${m}`;
    adapter.createJoint({
      id: mastJointId,
      kind: 'hinge',
      bodyA: 'chassis',
      bodyB: mastId,
      anchorA: [0, 0.08, mastZ],
      anchorB: [0, -0.03, 0],
      axisA: m % 2 === 0 ? [1, 0, 0] : [0, 0, 1],
      axisB: m % 2 === 0 ? [1, 0, 0] : [0, 0, 1],
      limits: [-0.25, 0.25],
      contactsEnabled: false,
    });
    allJointIds.push(mastJointId);
    // Passive centering torsional spring-damper (safe explicit bounds for dt=1/240, I=2.225e-4 kg*m^2:
    // dt*sqrt(k/I) ~ 0.187 <= 0.25, c*dt/I ~ 0.225 <= 0.5)
    dampedHingeJoints.push({
      jointId: mastJointId,
      bodyA: 'chassis',
      bodyB: mastId,
      stiffness: 0.45,
      damping: 0.012,
      maxTorqueNm: 0.35,
    });
  }

  return {
    adapter,
    dynamicBodyIds,
    drivenJoints,
    sliderJoints,
    dampedHingeJoints,
    allJointIds,
    machineColliderCount,
    totalColliderCount: machineColliderCount + 1,
    shuttleDir: 1,
  };
}

/**
 * Deterministic closed-loop shuttle & lateral-centering controller that keeps the machine
 * strictly inside s in [-4, 10] (z in [-10, 4]) and |x| < 1.5m on the TriMesh for 120s+
 * while maintaining continuous rolling contact, hill climbing, and suspension motion.
 */
function applyFixtureForcesForTick(
  fixture: BuiltRoverFixture,
  tick: number,
  maxTorqueNm: number,
  targetSpeedMps: number,
): void {
  const { adapter, drivenJoints, sliderJoints, dampedHingeJoints } = fixture;
  adapter.resetAllUserForcesAndTorques();

  const chassis = adapter.getBodyState('chassis');
  const px = chassis.pose.p[0];
  const s = -chassis.pose.p[2]; // +s is forward (-Z)
  const vx = chassis.linvel[0];
  const vS = -chassis.linvel[2];

  // Deterministic hysteresis reversal strictly inside terrain bounds s in [-10, 18]
  if (s >= 8.0) {
    fixture.shuttleDir = -1;
  } else if (s <= -3.0) {
    fixture.shuttleDir = 1;
  }

  // Target speed with soft boundary braking / recovery
  let vTarget = fixture.shuttleDir * targetSpeedMps;
  if (s > 9.5) {
    vTarget = -targetSpeedMps;
  } else if (s < -4.5) {
    vTarget = targetSpeedMps;
  }

  // Smooth ramp after initial 5mm settling drop so unloaded wheels never overspin before touchdown
  const ramp = tick < 20 ? 0 : Math.min(1, (tick - 20) / 40);
  const baseDrive = clamp((vTarget - vS) * 0.75, -1.0, 1.0) * ramp;

  // Heading & lateral centering (keeps machine centered near x=0 on the 8m-wide TriMesh)
  const fwd = forwardWorldFromQuat(chassis.pose.q);
  const horizNorm = Math.hypot(fwd[0], fwd[2]);
  const headingErr = horizNorm > 1e-4 ? Math.atan2(fwd[0], -fwd[2]) : 0;
  // Positive headingErr (pointed right) or positive px (drifted right) -> turn left (CCW +Y)
  // Right wheels (+1) push more forward, left wheels (-1) push less forward
  const steerCmd = clamp(0.55 * headingErr + 0.35 * px + 0.15 * vx, -0.35, 0.35) * ramp;

  for (let i = 0; i < drivenJoints.length; i += 1) {
    const dj = drivenJoints[i];
    if (!dj) continue;
    const jState = adapter.getJointState(dj.jointId);
    const wheelDrive = clamp(baseDrive + dj.side * steerCmd, -1.0, 1.0);
    const t = wheelDrive * maxTorqueNm * dj.torqueSign;
    adapter.applyEqualOppositeTorquePair(dj.bodyA, dj.bodyB, [
      jState.worldAxisA[0] * t,
      jState.worldAxisA[1] * t,
      jState.worldAxisA[2] * t,
    ]);
  }

  // Explicit spring-damper forces on prismatic sliders
  for (let i = 0; i < sliderJoints.length; i += 1) {
    const sj = sliderJoints[i];
    if (!sj) continue;
    const jState = adapter.getJointState(sj.jointId);
    const bodyAState = adapter.getBodyState(sj.bodyA);
    const bodyBState = adapter.getBodyState(sj.bodyB);
    const forceScalar = -sj.stiffness * jState.position - sj.damping * jState.velocity;
    const clampedF = clamp(forceScalar, -250, 250);
    adapter.applyEqualOppositeForceAtPoints(
      sj.bodyA,
      bodyAState.worldCom,
      sj.bodyB,
      bodyBState.worldCom,
      [
        jState.worldAxisA[0] * clampedF,
        jState.worldAxisA[1] * clampedF,
        jState.worldAxisA[2] * clampedF,
      ],
    );
  }

  // Passive centering spring-damper torques on limited hip & dorsal mast hinges
  for (let i = 0; i < dampedHingeJoints.length; i += 1) {
    const hj = dampedHingeJoints[i];
    if (!hj) continue;
    const jState = adapter.getJointState(hj.jointId);
    const torqueScalar = -hj.stiffness * jState.position - hj.damping * jState.velocity;
    const clampedT = clamp(torqueScalar, -hj.maxTorqueNm, hj.maxTorqueNm);
    adapter.applyEqualOppositeTorquePair(hj.bodyA, hj.bodyB, [
      jState.worldAxisA[0] * clampedT,
      jState.worldAxisA[1] * clampedT,
      jState.worldAxisA[2] * clampedT,
    ]);
  }
}

function checkPosesFiniteAndBounded(poseBuf: Float32Array, count: number): { allFinite: boolean; diverged: boolean } {
  const totalFloats = count * 7;
  for (let i = 0; i < totalFloats; i += 1) {
    const v = poseBuf[i] ?? Number.NaN;
    if (!Number.isFinite(v)) {
      return { allFinite: false, diverged: true };
    }
  }
  for (let b = 0; b < count; b += 1) {
    const base = b * 7;
    const px = poseBuf[base] ?? 0;
    const py = poseBuf[base + 1] ?? 0;
    const pz = poseBuf[base + 2] ?? 0;
    if (Math.abs(px) > 50 || py < -5 || py > 50 || Math.abs(pz) > 50) {
      return { allFinite: true, diverged: true };
    }
  }
  return { allFinite: true, diverged: false };
}

function runSmallRoverPerfGate(): GateOutcome {
  const gateStart = nowMs();
  const fixture = buildSmallRoverWorld({ useFastRawStep: true });
  const warmupTicks = 120;
  const measureTicks = 600;
  const totalTicks = warmupTicks + measureTicks;

  const outerSamples: number[] = [];
  const substepSamples: number[] = [];
  const poseBuf = new Float32Array((fixture.dynamicBodyIds.length + 1) * 7);

  let allFinite = true;
  let diverged = false;
  let contactObserved = false;

  try {
    const memInitial = fixture.adapter.getMemoryMetrics();
    let memPostWarmupBytes = memInitial.wasmLinearMemoryBytes;
    let measureWallStart = 0;

    for (let tick = 0; tick < totalTicks; tick += 1) {
      if (tick === warmupTicks) {
        memPostWarmupBytes = fixture.adapter.getMemoryMetrics().wasmLinearMemoryBytes;
        measureWallStart = nowMs();
      }
      const tOuter0 = nowMs();
      applyFixtureForcesForTick(fixture, tick, 2.5, 2.0);

      for (let s = 0; s < SUBSTEPS_PER_TICK; s += 1) {
        const tSub0 = nowMs();
        fixture.adapter.step(SUBSTEP_DT);
        const tSub1 = nowMs();
        if (tick >= warmupTicks) {
          substepSamples.push(tSub1 - tSub0);
        }
      }

      const written = fixture.adapter.writeBodyPosesToBuffer(poseBuf);
      const health = checkPosesFiniteAndBounded(poseBuf, written);
      if (!health.allFinite) allFinite = false;
      if (health.diverged) diverged = true;

      const tOuter1 = nowMs();
      if (tick >= warmupTicks) {
        outerSamples.push(tOuter1 - tOuter0);
      }

      if (!contactObserved && tick % 30 === 0) {
        const active = fixture.adapter.getActiveContacts();
        if (active.length > 0) contactObserved = true;
      }
    }

    const measureWallMs = Math.max(0.001, nowMs() - measureWallStart);
    const outerStats = computePercentiles(outerSamples);
    const substepStats = computePercentiles(substepSamples);
    const rtf = (measureTicks / OUTER_TICK_HZ) / (measureWallMs / 1000);
    const memFinal = fixture.adapter.getMemoryMetrics();
    const finalDigest = fixture.adapter.computeStateDigestHex(1, totalTicks);

    const withinTarget4Ms = outerStats.p95Ms <= 4.0;
    const withinBudget120Hz = outerStats.p95Ms <= 1000 / OUTER_TICK_HZ;
    const passed = allFinite && !diverged && contactObserved && withinTarget4Ms;

    return {
      id: 'PERF_SMALL_ROVER',
      name: 'Small Representative Rover Performance (5 bodies, 11 colliders, 4 hinges)',
      category: 'performance',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: nowMs() - gateStart,
      timings: outerStats,
      metrics: {
        dynamicBodyCount: fixture.dynamicBodyIds.length,
        machineColliderCount: fixture.machineColliderCount,
        movableJointCount: fixture.allJointIds.length,
        activeDriveCount: fixture.drivenJoints.length,
        warmupTicks,
        measuredTicks: measureTicks,
        outerTickP50Ms: outerStats.p50Ms,
        outerTickP95Ms: outerStats.p95Ms,
        outerTickP99Ms: outerStats.p99Ms,
        substepP50Ms: substepStats.p50Ms,
        substepP95Ms: substepStats.p95Ms,
        substepP99Ms: substepStats.p99Ms,
        realTimeFactor: rtf,
        targetP95Ms: 4.0,
        withinTarget4Ms,
        withinBudget120Hz,
        wasmInitialBytes: memInitial.wasmLinearMemoryBytes,
        wasmPostWarmupBytes: memPostWarmupBytes,
        wasmFinalBytes: memFinal.wasmLinearMemoryBytes,
        jsHeapFinalBytes: memFinal.jsHeapUsedBytes,
        allFinite,
        diverged,
        contactObserved,
        finalStateDigest: finalDigest,
      },
      notes: passed
        ? `p95=${outerStats.p95Ms.toFixed(3)}ms <= 4.0ms target (RTF=${rtf.toFixed(2)}x)`
        : `Failed criteria: finite=${allFinite}, diverged=${diverged}, contact=${contactObserved}, p95=${outerStats.p95Ms.toFixed(3)}ms`,
    };
  } finally {
    fixture.adapter.dispose();
  }
}

function runPh14MaxScaleGate(longDurationTicks: number): GateOutcome {
  const gateStart = nowMs();
  const fixture = buildMaxScalePh14World({ useFastRawStep: true });
  const warmupTicks = longDurationTicks >= 1200 ? 360 : Math.min(120, Math.floor(longDurationTicks / 4));
  const measureTicks = Math.max(1, longDurationTicks - warmupTicks);

  const outerSamples: number[] = [];
  const substepSamples: number[] = [];
  const poseBuf = new Float32Array((fixture.dynamicBodyIds.length + 1) * 7);

  let allFinite = true;
  let diverged = false;
  let contactObserved = false;
  let maxJointAnchorErrorM = 0;
  let maxLimitViolation = 0;

  try {
    const memInitial = fixture.adapter.getMemoryMetrics();
    let wasmPostWarmupBytes: number | null = memInitial.wasmLinearMemoryBytes;
    let wasmPeakBytes: number | null = memInitial.wasmLinearMemoryBytes;
    const jsHeapInitialBytes = memInitial.jsHeapUsedBytes;
    let jsHeapPeakBytes = jsHeapInitialBytes;
    let measureWallStart = nowMs();

    for (let tick = 0; tick < longDurationTicks; tick += 1) {
      if (tick === warmupTicks) {
        const m = fixture.adapter.getMemoryMetrics();
        wasmPostWarmupBytes = m.wasmLinearMemoryBytes;
        measureWallStart = nowMs();
      }

      const tOuter0 = nowMs();
      applyFixtureForcesForTick(fixture, tick, 0.25, 1.2);

      for (let s = 0; s < SUBSTEPS_PER_TICK; s += 1) {
        const tSub0 = nowMs();
        fixture.adapter.step(SUBSTEP_DT);
        const tSub1 = nowMs();
        if (tick >= warmupTicks) {
          substepSamples.push(tSub1 - tSub0);
        }
      }

      const written = fixture.adapter.writeBodyPosesToBuffer(poseBuf);
      const health = checkPosesFiniteAndBounded(poseBuf, written);
      if (!health.allFinite) allFinite = false;
      if (health.diverged) diverged = true;

      const tOuter1 = nowMs();
      if (tick >= warmupTicks) {
        outerSamples.push(tOuter1 - tOuter0);
      }

      // Periodic joint drift, contact, and memory audit outside outerTick timing window
      if (tick % 120 === 0 || tick === longDurationTicks - 1) {
        const m = fixture.adapter.getMemoryMetrics();
        if (m.wasmLinearMemoryBytes !== null) {
          wasmPeakBytes =
            wasmPeakBytes === null
              ? m.wasmLinearMemoryBytes
              : Math.max(wasmPeakBytes, m.wasmLinearMemoryBytes);
        }
        if (m.jsHeapUsedBytes !== null) {
          jsHeapPeakBytes =
            jsHeapPeakBytes === null
              ? m.jsHeapUsedBytes
              : Math.max(jsHeapPeakBytes, m.jsHeapUsedBytes);
        }

        if (!contactObserved) {
          if (fixture.adapter.getActiveContacts().length > 0) {
            contactObserved = true;
          }
        }

        for (let j = 0; j < fixture.allJointIds.length; j += 1) {
          const jId = fixture.allJointIds[j];
          if (!jId) continue;
          const js = fixture.adapter.getJointState(jId);
          if (!Number.isFinite(js.anchorErrorM) || !Number.isFinite(js.position) || !Number.isFinite(js.velocity)) {
            allFinite = false;
          } else {
            if (js.anchorErrorM > maxJointAnchorErrorM) maxJointAnchorErrorM = js.anchorErrorM;
            if (js.limitViolation > maxLimitViolation) maxLimitViolation = js.limitViolation;
          }
        }
      }
    }

    const measureWallMs = Math.max(0.001, nowMs() - measureWallStart);
    const outerStats = computePercentiles(outerSamples);
    const substepStats = computePercentiles(substepSamples);
    const rtf = (measureTicks / OUTER_TICK_HZ) / (measureWallMs / 1000);
    const memFinal = fixture.adapter.getMemoryMetrics();
    const wasmDeltaAfterWarmup =
      memFinal.wasmLinearMemoryBytes !== null && wasmPostWarmupBytes !== null
        ? memFinal.wasmLinearMemoryBytes - wasmPostWarmupBytes
        : null;
    const finalDigest = fixture.adapter.computeStateDigestHex(1, longDurationTicks);

    const exactCounts =
      fixture.dynamicBodyIds.length === 48 &&
      fixture.machineColliderCount === 160 &&
      fixture.allJointIds.length === 47 &&
      fixture.drivenJoints.length === 16;

    const noWasmLeak = wasmDeltaAfterWarmup === null || wasmDeltaAfterWarmup <= 4 * 1024 * 1024;
    const jointsStable = maxJointAnchorErrorM <= 0.05;
    const limitsStable = maxLimitViolation <= 0.05;
    const passed =
      exactCounts && allFinite && !diverged && contactObserved && jointsStable && limitsStable && noWasmLeak;

    return {
      id: 'PH14_MAX_SCALE_48_160',
      name: `PH14 Max-Scale Boundary (48 bodies, 160 colliders, 47 joints, ${longDurationTicks} ticks)`,
      category: 'performance',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: nowMs() - gateStart,
      timings: outerStats,
      metrics: {
        dynamicBodyCount: fixture.dynamicBodyIds.length,
        machineColliderCount: fixture.machineColliderCount,
        totalColliderCount: fixture.totalColliderCount,
        movableJointCount: fixture.allJointIds.length,
        activeDriveCount: fixture.drivenJoints.length,
        ticksExecuted: longDurationTicks,
        warmupTicks,
        measuredTicks: measureTicks,
        outerTickP50Ms: outerStats.p50Ms,
        outerTickP95Ms: outerStats.p95Ms,
        outerTickP99Ms: outerStats.p99Ms,
        substepP50Ms: substepStats.p50Ms,
        substepP95Ms: substepStats.p95Ms,
        substepP99Ms: substepStats.p99Ms,
        realTimeFactor: rtf,
        maxJointAnchorErrorM,
        maxLimitViolation,
        wasmInitialBytes: memInitial.wasmLinearMemoryBytes,
        wasmPostWarmupBytes,
        wasmPeakBytes,
        wasmFinalBytes: memFinal.wasmLinearMemoryBytes,
        wasmDeltaAfterWarmup,
        jsHeapInitialBytes,
        jsHeapPeakBytes,
        jsHeapFinalBytes: memFinal.jsHeapUsedBytes,
        allFinite,
        diverged,
        contactObserved,
        finalStateDigest: finalDigest,
      },
      notes: passed
        ? `48/160/47 stable over ${longDurationTicks} ticks; p95=${outerStats.p95Ms.toFixed(3)}ms, maxAnchorErr=${(maxJointAnchorErrorM * 1000).toFixed(2)}mm, maxLimitViol=${maxLimitViolation.toFixed(4)}, wasmDelta=${wasmDeltaAfterWarmup ?? 'n/a'}B`
        : `Failed PH14: counts=${exactCounts}, finite=${allFinite}, diverged=${diverged}, contact=${contactObserved}, anchorErr=${maxJointAnchorErrorM.toFixed(4)}m, limitViol=${maxLimitViolation.toFixed(4)}, wasmDelta=${wasmDeltaAfterWarmup}`,
    };
  } finally {
    fixture.adapter.dispose();
  }
}

function measureCheckpointLoop(fixture: BuiltRoverFixture, torqueNm: number, targetSpeedMps: number): {
  takeStats: PercentileStatsMs;
  restoreStats: PercentileStatsMs;
  substepStats: PercentileStatsMs;
  byteLength: number;
  wasmDeltaBytes: number | null;
  bitExactAfterRestore: boolean;
} {
  // Settle into active terrain contact first
  for (let t = 0; t < 120; t += 1) {
    applyFixtureForcesForTick(fixture, t, torqueNm, targetSpeedMps);
    fixture.adapter.step(SUBSTEP_DT);
    fixture.adapter.step(SUBSTEP_DT);
  }

  const warmupCycles = 5;
  const measureCycles = 30;
  const takeSamples: number[] = [];
  const restoreSamples: number[] = [];
  const substepSamples: number[] = [];
  let byteLength = 0;

  // Verify bit-exactness of checkpoint -> step -> restore -> step
  const refCp = fixture.adapter.createCheckpoint();
  byteLength = refCp.byteLength;
  fixture.adapter.step(SUBSTEP_DT);
  const digest1 = fixture.adapter.computeStateDigestHex(1, 121);
  fixture.adapter.restoreCheckpoint(refCp);
  fixture.adapter.step(SUBSTEP_DT);
  const digest2 = fixture.adapter.computeStateDigestHex(1, 121);
  const bitExactAfterRestore = digest1 === digest2;
  fixture.adapter.restoreCheckpoint(refCp);
  fixture.adapter.disposeCheckpoint(refCp);

  let wasmBefore: number | null = null;
  for (let i = 0; i < warmupCycles + measureCycles; i += 1) {
    if (i === warmupCycles) {
      wasmBefore = fixture.adapter.getMemoryMetrics().wasmLinearMemoryBytes;
    }
    const t0 = nowMs();
    const cp = fixture.adapter.createCheckpoint();
    const t1 = nowMs();
    fixture.adapter.step(SUBSTEP_DT);
    const t2 = nowMs();
    fixture.adapter.restoreCheckpoint(cp);
    const t3 = nowMs();
    byteLength = cp.byteLength;
    fixture.adapter.disposeCheckpoint(cp);

    if (i >= warmupCycles) {
      takeSamples.push(t1 - t0);
      substepSamples.push(t2 - t1);
      restoreSamples.push(t3 - t2);
    }
  }

  const wasmAfter = fixture.adapter.getMemoryMetrics().wasmLinearMemoryBytes;
  const wasmDeltaBytes =
    wasmBefore !== null && wasmAfter !== null ? wasmAfter - wasmBefore : null;

  return {
    takeStats: computePercentiles(takeSamples),
    restoreStats: computePercentiles(restoreSamples),
    substepStats: computePercentiles(substepSamples),
    byteLength,
    wasmDeltaBytes,
    bitExactAfterRestore,
  };
}

function runCheckpointCostGate(): GateOutcome {
  const gateStart = nowMs();
  const smallFixture = buildSmallRoverWorld({ useFastRawStep: true });
  const maxFixture = buildMaxScalePh14World({ useFastRawStep: true });

  try {
    const small = measureCheckpointLoop(smallFixture, 2.5, 2.0);
    const max = measureCheckpointLoop(maxFixture, 0.25, 1.2);

    // Spec 6.2.4 extrapolated outer-tick cost (2 substeps/tick):
    // 2 * (takeP95 + k * (restoreP95 + substepP95))
    const extrap = (takeP95: number, restoreP95: number, subP95: number, k: number): number =>
      2 * (takeP95 + k * (restoreP95 + subP95));

    const smallExtrapK1Ms = extrap(small.takeStats.p95Ms, small.restoreStats.p95Ms, small.substepStats.p95Ms, 1);
    const smallExtrapK3Ms = extrap(small.takeStats.p95Ms, small.restoreStats.p95Ms, small.substepStats.p95Ms, 3);
    const smallExtrapK10Ms = extrap(small.takeStats.p95Ms, small.restoreStats.p95Ms, small.substepStats.p95Ms, 10);

    const maxExtrapK1Ms = extrap(max.takeStats.p95Ms, max.restoreStats.p95Ms, max.substepStats.p95Ms, 1);
    const maxExtrapK3Ms = extrap(max.takeStats.p95Ms, max.restoreStats.p95Ms, max.substepStats.p95Ms, 3);
    const maxExtrapK10Ms = extrap(max.takeStats.p95Ms, max.restoreStats.p95Ms, max.substepStats.p95Ms, 10);

    const passed =
      small.bitExactAfterRestore &&
      max.bitExactAfterRestore &&
      small.byteLength > 0 &&
      max.byteLength > small.byteLength;

    return {
      id: 'PERF_CHECKPOINT_COST',
      name: 'Checkpoint Take/Restore Latency & Spec 6.2.4 Extrapolation (Small & Max Scale)',
      category: 'performance',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: nowMs() - gateStart,
      timings: max.restoreStats,
      metrics: {
        smallTakeP50Ms: small.takeStats.p50Ms,
        smallTakeP95Ms: small.takeStats.p95Ms,
        smallTakeP99Ms: small.takeStats.p99Ms,
        smallRestoreP50Ms: small.restoreStats.p50Ms,
        smallRestoreP95Ms: small.restoreStats.p95Ms,
        smallRestoreP99Ms: small.restoreStats.p99Ms,
        smallByteLength: small.byteLength,
        smallWasmDeltaBytes: small.wasmDeltaBytes,
        smallBitExactAfterRestore: small.bitExactAfterRestore,
        smallExtrapK1Ms,
        smallExtrapK3Ms,
        smallExtrapK10Ms,
        maxTakeP50Ms: max.takeStats.p50Ms,
        maxTakeP95Ms: max.takeStats.p95Ms,
        maxTakeP99Ms: max.takeStats.p99Ms,
        maxRestoreP50Ms: max.restoreStats.p50Ms,
        maxRestoreP95Ms: max.restoreStats.p95Ms,
        maxRestoreP99Ms: max.restoreStats.p99Ms,
        maxByteLength: max.byteLength,
        maxWasmDeltaBytes: max.wasmDeltaBytes,
        maxBitExactAfterRestore: max.bitExactAfterRestore,
        maxExtrapK1Ms,
        maxExtrapK3Ms,
        maxExtrapK10Ms,
      },
      notes: `small=${small.byteLength}B (take p95=${small.takeStats.p95Ms.toFixed(3)}ms, restore p95=${small.restoreStats.p95Ms.toFixed(3)}ms), max=${max.byteLength}B (take p95=${max.takeStats.p95Ms.toFixed(3)}ms, restore p95=${max.restoreStats.p95Ms.toFixed(3)}ms); extrapolated Spec 6.2.4 k=1/3/10 costs are conservative independent p95 sum upper bounds`,
    };
  } finally {
    smallFixture.adapter.dispose();
    maxFixture.adapter.dispose();
  }
}

interface SingleAbRunResult {
  readonly variant: 'A' | 'B';
  readonly outerStats: PercentileStatsMs;
  readonly substepStats: PercentileStatsMs;
  readonly stateDigest: string;
  readonly checkpointSha256: string;
}

function executeSingleAbRun(variant: 'A' | 'B'): SingleAbRunResult {
  const useFastRawStep = variant === 'B';
  const fixture = buildMaxScalePh14World({ useFastRawStep });
  const warmupTicks = 60;
  const measureTicks = 240;
  const totalTicks = warmupTicks + measureTicks;
  const outerSamples: number[] = [];
  const substepSamples: number[] = [];
  const poseBuf = new Float32Array((fixture.dynamicBodyIds.length + 1) * 7);

  try {
    for (let tick = 0; tick < totalTicks; tick += 1) {
      const tOuter0 = nowMs();
      applyFixtureForcesForTick(fixture, tick, 0.25, 1.2);
      for (let s = 0; s < SUBSTEPS_PER_TICK; s += 1) {
        const tSub0 = nowMs();
        fixture.adapter.step(SUBSTEP_DT);
        const tSub1 = nowMs();
        if (tick >= warmupTicks) {
          substepSamples.push(tSub1 - tSub0);
        }
      }
      fixture.adapter.writeBodyPosesToBuffer(poseBuf);
      const tOuter1 = nowMs();
      if (tick >= warmupTicks) {
        outerSamples.push(tOuter1 - tOuter0);
      }
    }

    const stateDigest = fixture.adapter.computeStateDigestHex(1, totalTicks);
    const cp = fixture.adapter.createCheckpoint();
    const checkpointSha256 = cp.sha256Hex;
    fixture.adapter.disposeCheckpoint(cp);

    return {
      variant,
      outerStats: computePercentiles(outerSamples),
      substepStats: computePercentiles(substepSamples),
      stateDigest,
      checkpointSha256,
    };
  } finally {
    fixture.adapter.dispose();
  }
}

function runAbFastRawStepGate(requestedRounds: number): GateOutcome {
  const gateStart = nowMs();
  // Enforce even round count (min 4 -> ABBAABBA) so linear thermal/JIT drift cancels symmetrically
  const baseRounds = Math.max(4, requestedRounds);
  const rounds = baseRounds % 2 === 0 ? baseRounds : baseRounds + 1;

  // Alternating ABBAABBA... order (Spec 10.3) to cancel linear thermal/JIT drift
  const schedule: Array<'A' | 'B'> = [];
  for (let r = 0; r < rounds; r += 1) {
    if (r % 2 === 0) {
      schedule.push('A', 'B');
    } else {
      schedule.push('B', 'A');
    }
  }

  const resultsA: SingleAbRunResult[] = [];
  const resultsB: SingleAbRunResult[] = [];

  for (const variant of schedule) {
    const res = executeSingleAbRun(variant);
    if (variant === 'A') {
      resultsA.push(res);
    } else {
      resultsB.push(res);
    }
  }

  const refDigest = resultsA[0]?.stateDigest ?? '';
  const refCpHash = resultsA[0]?.checkpointSha256 ?? '';
  const allDigestsMatch =
    refDigest.length > 0 &&
    resultsA.every((r) => r.stateDigest === refDigest && r.checkpointSha256 === refCpHash) &&
    resultsB.every((r) => r.stateDigest === refDigest && r.checkpointSha256 === refCpHash);

  const aP50s = resultsA.map((r) => r.outerStats.p50Ms);
  const bP50s = resultsB.map((r) => r.outerStats.p50Ms);
  const aP95s = resultsA.map((r) => r.outerStats.p95Ms);
  const bP95s = resultsB.map((r) => r.outerStats.p95Ms);
  const aSubP50s = resultsA.map((r) => r.substepStats.p50Ms);
  const bSubP50s = resultsB.map((r) => r.substepStats.p50Ms);

  // Per-round paired differences d_r = A_r - B_r (positive means B is faster than A)
  const pairedDiffOuterP50s = resultsA.map((a, idx) => a.outerStats.p50Ms - (resultsB[idx]?.outerStats.p50Ms ?? 0));
  const pairedDiffOuterP95s = resultsA.map((a, idx) => a.outerStats.p95Ms - (resultsB[idx]?.outerStats.p95Ms ?? 0));
  const pairedDiffSubstepP50s = resultsA.map(
    (a, idx) => a.substepStats.p50Ms - (resultsB[idx]?.substepStats.p50Ms ?? 0),
  );

  const medianAP50 = medianOf(aP50s);
  const medianBP50 = medianOf(bP50s);
  const medianAP95 = medianOf(aP95s);
  const medianBP95 = medianOf(bP95s);
  const medianASubP50 = medianOf(aSubP50s);
  const medianBSubP50 = medianOf(bSubP50s);

  const pairedDiffMedianOuterP50Ms = medianOf(pairedDiffOuterP50s);
  const pairedDiffIqrOuterP50Ms = iqrOf(pairedDiffOuterP50s);
  const pairedDiffMedianOuterP95Ms = medianOf(pairedDiffOuterP95s);
  const pairedDiffIqrOuterP95Ms = iqrOf(pairedDiffOuterP95s);
  const pairedDiffMedianSubstepP50Ms = medianOf(pairedDiffSubstepP50s);
  const pairedDiffIqrSubstepP50Ms = iqrOf(pairedDiffSubstepP50s);

  const p50ImprovementPct = medianAP50 > 0 ? ((medianAP50 - medianBP50) / medianAP50) * 100 : 0;
  const p95ImprovementPct = medianAP95 > 0 ? ((medianAP95 - medianBP95) / medianAP95) * 100 : 0;
  const substepImprovementPct =
    medianASubP50 > 0 ? ((medianASubP50 - medianBSubP50) / medianASubP50) * 100 : 0;

  // Mandatory gate: bit-exact determinism between A (useFastRawStep=false) and B (useFastRawStep=true)
  const passed = allDigestsMatch;

  return {
    id: 'PERF_AB_FAST_RAW_STEP',
    name: `A/B Comparison: useFastRawStep=false vs true (${rounds} alternating rounds)`,
    category: 'performance',
    status: passed ? 'PASS' : 'FAIL',
    durationMs: nowMs() - gateStart,
    timings: resultsB[0]?.outerStats,
    metrics: {
      rounds,
      schedule: schedule.join(''),
      bitExactStateDigestMatch: allDigestsMatch,
      referenceStateDigest: refDigest,
      referenceCheckpointSha256: refCpHash,
      baselineAMedianOuterP50Ms: medianAP50,
      fastBMedianOuterP50Ms: medianBP50,
      baselineAIqrOuterP50Ms: iqrOf(aP50s),
      fastBIqrOuterP50Ms: iqrOf(bP50s),
      baselineAMedianOuterP95Ms: medianAP95,
      fastBMedianOuterP95Ms: medianBP95,
      baselineAIqrOuterP95Ms: iqrOf(aP95s),
      fastBIqrOuterP95Ms: iqrOf(bP95s),
      baselineAMedianSubstepP50Ms: medianASubP50,
      fastBMedianSubstepP50Ms: medianBSubP50,
      pairedDiffMedianOuterP50Ms,
      pairedDiffIqrOuterP50Ms,
      pairedDiffMedianOuterP95Ms,
      pairedDiffIqrOuterP95Ms,
      pairedDiffMedianSubstepP50Ms,
      pairedDiffIqrSubstepP50Ms,
      outerP50ImprovementPct: p50ImprovementPct,
      outerP95ImprovementPct: p95ImprovementPct,
      substepP50ImprovementPct: substepImprovementPct,
    },
    notes: passed
      ? `Bit-exact digest verified (${refDigest.slice(0, 12)}...); outer p50 ${medianAP50.toFixed(3)}ms -> ${medianBP50.toFixed(3)}ms (${p50ImprovementPct.toFixed(1)}%, paired d_r median=${pairedDiffMedianOuterP50Ms.toFixed(3)}ms, IQR=${pairedDiffIqrOuterP50Ms.toFixed(3)}ms), substep p50 ${medianASubP50.toFixed(3)}ms -> ${medianBSubP50.toFixed(3)}ms (${substepImprovementPct.toFixed(1)}%)`
      : 'CRITICAL: Bit-exact stateDigest/checkpoint mismatch between useFastRawStep=false and true!',
  };
}

/**
 * Runs 20 cycles of World create -> step -> checkpoint/restore -> dispose
 * to verify no WASM linear memory leak across reloads (Spec 10.3).
 */
export function runWorldLifecycleLeakProbe(cycles = 20): {
  cycles: number;
  wasmBytesByCycle: ReadonlyArray<number | null>;
  wasmDeltaAfterCycle5: number | null;
  noLeak: boolean;
} {
  const wasmBytesByCycle: Array<number | null> = [];
  for (let c = 0; c < cycles; c += 1) {
    const fixture = buildSmallRoverWorld({ useFastRawStep: true });
    try {
      for (let t = 0; t < 30; t += 1) {
        applyFixtureForcesForTick(fixture, t, 2.5, 2.0);
        fixture.adapter.step(SUBSTEP_DT);
        fixture.adapter.step(SUBSTEP_DT);
      }
      const cp = fixture.adapter.createCheckpoint();
      fixture.adapter.step(SUBSTEP_DT);
      fixture.adapter.restoreCheckpoint(cp);
      fixture.adapter.disposeCheckpoint(cp);
      wasmBytesByCycle.push(fixture.adapter.getMemoryMetrics().wasmLinearMemoryBytes);
    } finally {
      fixture.adapter.dispose();
    }
  }

  const refIdx = Math.min(4, Math.max(0, cycles - 1));
  const afterWarmup = wasmBytesByCycle[refIdx] ?? null;
  const finalBytes = wasmBytesByCycle[cycles - 1] ?? null;
  const wasmDeltaAfterCycle5 =
    afterWarmup !== null && finalBytes !== null ? finalBytes - afterWarmup : null;
  const noLeak = wasmDeltaAfterCycle5 === null || wasmDeltaAfterCycle5 === 0;

  return {
    cycles,
    wasmBytesByCycle,
    wasmDeltaAfterCycle5,
    noLeak,
  };
}

/**
 * Executes the full PH14 max-scale & performance benchmark suite.
 */
export function runPh14ScalePerf(options?: Ph14PerfOptions): GateOutcome[] {
  const longDurationTicks = options?.longDurationTicks ?? 600;
  const abRounds = options?.abRounds ?? 4;

  const ph14Gate = runPh14MaxScaleGate(longDurationTicks);
  const smallRoverGate = runSmallRoverPerfGate();
  const checkpointGate = runCheckpointCostGate();
  const abGate = runAbFastRawStepGate(abRounds);

  return [ph14Gate, smallRoverGate, checkpointGate, abGate];
}
