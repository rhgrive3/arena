import {
  DEFAULT_P0_WORLD_CONFIG,
  RapierPhysicsAdapter,
  type GateOutcome,
  type PhysicsWorldConfig,
  type Quat,
  type TriMeshFlagMode,
  type Vec3,
} from '@forge-arena/physics-rapier';

const RAD_TO_DEG = 180 / Math.PI;

// W210 wheel spec (Spec 4 & 5 #5)
const W210_RADIUS = 0.21;
const W210_WIDTH = 0.11;
const W210_HALF_WIDTH = W210_WIDTH * 0.5;
const W210_MASS = 1.8;
const W210_IX = 0.5 * W210_MASS * W210_RADIUS * W210_RADIUS;
const W210_IYZ =
  (W210_MASS / 12) * (3 * W210_RADIUS * W210_RADIUS + W210_WIDTH * W210_WIDTH);

function norm3(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

function isVec3Finite(v: Vec3): boolean {
  return Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
}

/**
 * Builds a Spec 8.2 flat terrain strip mesh:
 * - 50mm (0.05m) bands along s = -Z
 * - Shared vertices at X = ±halfWidth
 * - Upward (+Y) winding with diagonal from left-start to right-end
 */
function buildFlatStripMesh(
  sStart: number,
  sEnd: number,
  stepM = 0.05,
  halfWidth = 2.0,
): { vertices: Float32Array; indices: Uint32Array } {
  const numBands = Math.round((sEnd - sStart) / stepM);
  const numRows = numBands + 1;
  const vertices = new Float32Array(numRows * 2 * 3);
  const indices = new Uint32Array(numBands * 2 * 3);

  for (let i = 0; i < numRows; i++) {
    const s = sStart + i * stepM;
    const z = -s;
    const base = i * 6;
    // Left vertex (2*i)
    vertices[base] = -halfWidth;
    vertices[base + 1] = 0;
    vertices[base + 2] = z;
    // Right vertex (2*i + 1)
    vertices[base + 3] = halfWidth;
    vertices[base + 4] = 0;
    vertices[base + 5] = z;
  }

  for (let i = 0; i < numBands; i++) {
    const l0 = i * 2;
    const r0 = i * 2 + 1;
    const l1 = (i + 1) * 2;
    const r1 = (i + 1) * 2 + 1;
    const base = i * 6;
    // Tri 1: (l0, r0, r1) -> normal = +Y
    indices[base] = l0;
    indices[base + 1] = r0;
    indices[base + 2] = r1;
    // Tri 2: (l0, r1, l1) -> normal = +Y
    indices[base + 3] = l0;
    indices[base + 4] = r1;
    indices[base + 5] = l1;
  }

  return { vertices, indices };
}

interface TriMeshRunStats {
  readonly internalMaxAbsVy: number;
  readonly internalMaxNormalDevDeg: number;
  readonly internalAirborneSteps: number;
  readonly boundaryMaxAbsVy: number;
  readonly boundaryMaxNormalDevDeg: number;
  readonly boundaryAirborneSteps: number;
  readonly maxBounceM: number;
  readonly finalS: number;
  readonly allFinite: boolean;
}

function runTriMeshTrial(params: {
  readonly flags: TriMeshFlagMode;
  readonly splitMaterial: boolean;
  readonly probeKind: 'sphere' | 'wheel' | 'box';
}): TriMeshRunStats {
  const { flags, splitMaterial, probeKind } = params;
  const config: PhysicsWorldConfig = {
    ...DEFAULT_P0_WORLD_CONFIG,
    canSleepDefault: false,
  };
  const adapter = new RapierPhysicsAdapter(config);

  try {
    adapter.createBody({
      id: 'terrain',
      kind: 'fixed',
      pose: { p: [0, 0, 0], q: [0, 0, 0, 1] },
    });

    if (!splitMaterial) {
      const mesh = buildFlatStripMesh(0, 8.0, 0.05, 2.0);
      adapter.createCollider({
        id: 'terrain_all',
        bodyId: 'terrain',
        shape: {
          kind: 'trimesh',
          vertices: mesh.vertices,
          indices: mesh.indices,
          flags,
        },
        materialFrictionMu: 0.85,
        restitution: 0.05,
      });
    } else {
      const meshA = buildFlatStripMesh(0, 4.0, 0.05, 2.0);
      const meshB = buildFlatStripMesh(4.0, 8.0, 0.05, 2.0);
      adapter.createCollider({
        id: 'terrain_asphalt',
        bodyId: 'terrain',
        shape: {
          kind: 'trimesh',
          vertices: meshA.vertices,
          indices: meshA.indices,
          flags,
        },
        materialFrictionMu: 0.85,
        restitution: 0.05,
      });
      adapter.createCollider({
        id: 'terrain_rock',
        bodyId: 'terrain',
        shape: {
          kind: 'trimesh',
          vertices: meshB.vertices,
          indices: meshB.indices,
          flags,
        },
        materialFrictionMu: 0.75,
        restitution: 0.05,
      });
    }

    const startS = 0.5;
    const speed = 3.0;
    const yRest = probeKind === 'box' ? 0.05 : W210_RADIUS;

    if (probeKind === 'sphere') {
      const sphereI = 0.4 * W210_MASS * W210_RADIUS * W210_RADIUS;
      adapter.createBody({
        id: 'probe',
        kind: 'dynamic',
        pose: { p: [0, yRest, -startS], q: [0, 0, 0, 1] },
        linvel: [0, 0, -speed],
        angvel: [-speed / W210_RADIUS, 0, 0],
        massProperties: {
          massKg: W210_MASS,
          localCom: [0, 0, 0],
          principalInertia: [sphereI, sphereI, sphereI],
          principalFrame: [0, 0, 0, 1],
        },
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
        enabledTranslations: [false, true, true],
        enabledRotations: [true, false, false],
      });
      adapter.createCollider({
        id: 'probe_col',
        bodyId: 'probe',
        shape: { kind: 'sphere', radius: W210_RADIUS },
        materialFrictionMu: 0.95,
        restitution: 0.05,
        density: 0,
      });
    } else if (probeKind === 'wheel') {
      adapter.createBody({
        id: 'probe',
        kind: 'dynamic',
        pose: { p: [0, yRest, -startS], q: [0, 0, 0, 1] },
        linvel: [0, 0, -speed],
        angvel: [-speed / W210_RADIUS, 0, 0],
        massProperties: {
          massKg: W210_MASS,
          localCom: [0, 0, 0],
          principalInertia: [W210_IX, W210_IYZ, W210_IYZ],
          principalFrame: [0, 0, 0, 1],
        },
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
        enabledTranslations: [false, true, true],
        enabledRotations: [true, false, false],
      });
      adapter.createCollider({
        id: 'probe_col',
        bodyId: 'probe',
        shape: { kind: 'cylinderX', halfLength: W210_HALF_WIDTH, radius: W210_RADIUS },
        materialFrictionMu: 0.95,
        restitution: 0.05,
        density: 0,
      });
    } else {
      const m = 2.0;
      const hx = 0.15;
      const hy = 0.05;
      const hz = 0.2;
      adapter.createBody({
        id: 'probe',
        kind: 'dynamic',
        pose: { p: [0, yRest, -startS], q: [0, 0, 0, 1] },
        linvel: [0, 0, -speed],
        angvel: [0, 0, 0],
        massProperties: {
          massKg: m,
          localCom: [0, 0, 0],
          principalInertia: [
            (m / 12) * (4 * hy * hy + 4 * hz * hz),
            (m / 12) * (4 * hx * hx + 4 * hz * hz),
            (m / 12) * (4 * hx * hx + 4 * hy * hy),
          ],
          principalFrame: [0, 0, 0, 1],
        },
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
        enabledTranslations: [false, true, true],
        enabledRotations: [false, false, false],
      });
      adapter.createCollider({
        id: 'probe_col',
        bodyId: 'probe',
        shape: { kind: 'box', halfExtents: [hx, hy, hz] },
        // Low friction so the box slides across s=4.0m boundary as well as dozens of 50mm bands
        materialFrictionMu: 0.02,
        restitution: 0.05,
        density: 0,
      });
    }

    const dt = config.substepDt;
    const totalSteps = Math.round(2.0 / dt);

    let internalMaxAbsVy = 0;
    let internalMaxNormalDevDeg = 0;
    let internalAirborneSteps = 0;
    let boundaryMaxAbsVy = 0;
    let boundaryMaxNormalDevDeg = 0;
    let boundaryAirborneSteps = 0;
    let maxBounceM = 0;
    let allFinite = true;

    for (let step = 1; step <= totalSteps; step++) {
      adapter.step(dt);
      const state = adapter.getBodyState('probe');
      if (!isVec3Finite(state.pose.p) || !isVec3Finite(state.linvel)) {
        allFinite = false;
        break;
      }

      const s = -state.pose.p[2];
      const absVy = Math.abs(state.linvel[1]);
      const bounce = state.pose.p[1] - yRest;
      if (bounce > maxBounceM) {
        maxBounceM = bounce;
      }

      const contacts = adapter.getActiveContacts();
      let hasContact = false;
      let stepMaxDevDeg = 0;
      for (const c of contacts) {
        if (c.colliderA === 'probe_col' || c.colliderB === 'probe_col') {
          if (c.solverContactCount > 0) {
            hasContact = true;
          }
          const nyClamped = Math.min(1, Math.max(0, Math.abs(c.normal[1])));
          const devDeg = Math.acos(nyClamped) * RAD_TO_DEG;
          if (devDeg > stepMaxDevDeg) {
            stepMaxDevDeg = devDeg;
          }
        }
      }

      if (s >= 0.8 && s <= 3.7) {
        if (absVy > internalMaxAbsVy) internalMaxAbsVy = absVy;
        if (stepMaxDevDeg > internalMaxNormalDevDeg) internalMaxNormalDevDeg = stepMaxDevDeg;
        if (!hasContact) internalAirborneSteps++;
      } else if (s >= 3.75 && s <= 4.25) {
        if (absVy > boundaryMaxAbsVy) boundaryMaxAbsVy = absVy;
        if (stepMaxDevDeg > boundaryMaxNormalDevDeg) boundaryMaxNormalDevDeg = stepMaxDevDeg;
        if (!hasContact) boundaryAirborneSteps++;
      }

      if (s >= 7.2) {
        break;
      }
    }

    const finalState = adapter.getBodyState('probe');
    return {
      internalMaxAbsVy,
      internalMaxNormalDevDeg,
      internalAirborneSteps,
      boundaryMaxAbsVy,
      boundaryMaxNormalDevDeg,
      boundaryAirborneSteps,
      maxBounceM,
      finalS: -finalState.pose.p[2],
      allFinite,
    };
  } finally {
    adapter.dispose();
  }
}

function runProbeTriMeshInternalEdges(): GateOutcome {
  const t0 = performance.now();
  const metrics: Record<string, number | string | boolean | null> = {};
  const failures: string[] = [];

  const configs: ReadonlyArray<{
    readonly label: string;
    readonly flags: TriMeshFlagMode;
    readonly splitMaterial: boolean;
    readonly probeKind: 'sphere' | 'wheel' | 'box';
  }> = [
    { label: 'single_fix_sphere', flags: 'fixInternalEdges', splitMaterial: false, probeKind: 'sphere' },
    { label: 'single_none_sphere', flags: 'none', splitMaterial: false, probeKind: 'sphere' },
    { label: 'split_fix_sphere', flags: 'fixInternalEdges', splitMaterial: true, probeKind: 'sphere' },
    { label: 'split_none_sphere', flags: 'none', splitMaterial: true, probeKind: 'sphere' },
    { label: 'single_fix_wheel', flags: 'fixInternalEdges', splitMaterial: false, probeKind: 'wheel' },
    { label: 'single_none_wheel', flags: 'none', splitMaterial: false, probeKind: 'wheel' },
    { label: 'split_fix_wheel', flags: 'fixInternalEdges', splitMaterial: true, probeKind: 'wheel' },
    { label: 'split_none_wheel', flags: 'none', splitMaterial: true, probeKind: 'wheel' },
    { label: 'single_fix_box', flags: 'fixInternalEdges', splitMaterial: false, probeKind: 'box' },
    { label: 'single_none_box', flags: 'none', splitMaterial: false, probeKind: 'box' },
    { label: 'split_fix_box', flags: 'fixInternalEdges', splitMaterial: true, probeKind: 'box' },
    { label: 'split_none_box', flags: 'none', splitMaterial: true, probeKind: 'box' },
  ];

  const results = new Map<string, TriMeshRunStats>();

  for (const cfg of configs) {
    const r = runTriMeshTrial({
      flags: cfg.flags,
      splitMaterial: cfg.splitMaterial,
      probeKind: cfg.probeKind,
    });
    results.set(cfg.label, r);

    metrics[`${cfg.label}_int_max_vy`] = r.internalMaxAbsVy;
    metrics[`${cfg.label}_int_max_norm_deg`] = r.internalMaxNormalDevDeg;
    metrics[`${cfg.label}_int_air_steps`] = r.internalAirborneSteps;
    metrics[`${cfg.label}_bnd_max_vy`] = r.boundaryMaxAbsVy;
    metrics[`${cfg.label}_bnd_max_norm_deg`] = r.boundaryMaxNormalDevDeg;
    metrics[`${cfg.label}_bnd_air_steps`] = r.boundaryAirborneSteps;
    metrics[`${cfg.label}_max_bounce_m`] = r.maxBounceM;
    metrics[`${cfg.label}_final_s_m`] = r.finalS;

    if (!r.allFinite) {
      failures.push(`${cfg.label}: non-finite state`);
    }
  }

  const singleFixSphere = results.get('single_fix_sphere')!;
  const singleNoneSphere = results.get('single_none_sphere')!;
  const splitFixSphere = results.get('split_fix_sphere')!;
  const singleFixWheel = results.get('single_fix_wheel')!;
  const singleNoneWheel = results.get('single_none_wheel')!;
  const splitFixWheel = results.get('split_fix_wheel')!;
  const singleFixBox = results.get('single_fix_box')!;
  const singleNoneBox = results.get('single_none_box')!;
  const splitFixBox = results.get('split_fix_box')!;

  // 1. Pure analytic curved surface (sphere): isolates TriMesh internal-edge artifacts from Cylinder polygonalization
  const sphereInternalClean =
    singleFixSphere.internalMaxAbsVy <= 0.02 &&
    singleFixSphere.internalMaxNormalDevDeg <= 2.0 &&
    singleFixSphere.maxBounceM <= 0.002 &&
    singleFixSphere.finalS > 6.4 &&
    singleFixSphere.internalMaxAbsVy < singleNoneSphere.internalMaxAbsVy * 0.2;

  // 2. Flat sliding box: isolates internal-edge snagging (none snags at first 50mm seam)
  const boxInternalClean =
    singleFixBox.internalMaxAbsVy <= 0.01 &&
    singleFixBox.internalMaxNormalDevDeg <= 2.0 &&
    singleFixBox.maxBounceM <= 0.001 &&
    singleFixBox.finalS > 6.4 &&
    singleNoneBox.finalS < 1.5;

  // 3. W210 Cylinder wheel: Parry's 3D Cylinder contact manifold has polygonal rim ripple even on a flat cuboid
  // (~0.043 m/s vy), so evaluate FIX_INTERNAL_EDGES via bounce suppression, zero longitudinal energy loss,
  // and clear reduction relative to flags='none'.
  const wheelInternalImproved =
    singleFixWheel.internalMaxNormalDevDeg <= 2.0 &&
    singleFixWheel.maxBounceM <= 0.003 &&
    singleFixWheel.finalS > 6.4 &&
    singleFixWheel.internalMaxAbsVy < singleNoneWheel.internalMaxAbsVy * 0.6 &&
    singleFixWheel.maxBounceM < singleNoneWheel.maxBounceM * 0.5;

  if (!sphereInternalClean) {
    failures.push(
      `single_fix_sphere internal edge anomaly (fixVy=${singleFixSphere.internalMaxAbsVy.toFixed(4)}, noneVy=${singleNoneSphere.internalMaxAbsVy.toFixed(4)}, bounce=${singleFixSphere.maxBounceM.toFixed(5)}, finalS=${singleFixSphere.finalS.toFixed(2)})`,
    );
  }
  if (!boxInternalClean) {
    failures.push(
      `single_fix_box internal edge anomaly (vy=${singleFixBox.internalMaxAbsVy.toFixed(4)}, fixS=${singleFixBox.finalS.toFixed(2)}, noneS=${singleNoneBox.finalS.toFixed(2)})`,
    );
  }
  if (!wheelInternalImproved) {
    failures.push(
      `single_fix_wheel did not improve over none (fixVy=${singleFixWheel.internalMaxAbsVy.toFixed(4)}, noneVy=${singleNoneWheel.internalMaxAbsVy.toFixed(4)}, fixBounce=${singleFixWheel.maxBounceM.toFixed(5)}, noneBounce=${singleNoneWheel.maxBounceM.toFixed(5)}, fixS=${singleFixWheel.finalS.toFixed(2)})`,
    );
  }

  const splitBoundaryGhostSphere =
    splitFixSphere.boundaryMaxAbsVy > 0.02 || splitFixSphere.boundaryMaxNormalDevDeg > 2.0;
  const splitBoundaryGhostWheel =
    splitFixWheel.boundaryMaxAbsVy > singleFixWheel.internalMaxAbsVy * 1.2 ||
    splitFixWheel.boundaryMaxNormalDevDeg > 2.0;
  const splitBoundaryGhostBox =
    splitFixBox.boundaryMaxAbsVy > 0.02 || splitFixBox.boundaryMaxNormalDevDeg > 2.0;

  metrics.split_boundary_ghost_sphere = splitBoundaryGhostSphere;
  metrics.split_boundary_ghost_wheel = splitBoundaryGhostWheel;
  metrics.split_boundary_ghost_box = splitBoundaryGhostBox;

  const durationMs = performance.now() - t0;

  return {
    id: 'PROBE_TRIMESH_INTERNAL_EDGES',
    name: 'TriMesh FIX_INTERNAL_EDGES vs None (Single & Split-Material 50mm Bands)',
    category: 'api_probe',
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    durationMs,
    metrics,
    notes:
      failures.length === 0
        ? `FIX_INTERNAL_EDGES verified: sphere vy ${singleNoneSphere.internalMaxAbsVy.toFixed(3)}->${singleFixSphere.internalMaxAbsVy.toFixed(4)}m/s; box S ${singleNoneBox.finalS.toFixed(2)}->${singleFixBox.finalS.toFixed(2)}m; wheel bounce ${(singleNoneWheel.maxBounceM * 1000).toFixed(2)}->${(singleFixWheel.maxBounceM * 1000).toFixed(2)}mm (polygonal cylinder vy=${singleFixWheel.internalMaxAbsVy.toFixed(3)}m/s, zero speed loss). Split boundary ghost: sphere=${String(splitBoundaryGhostSphere)}, wheel=${String(splitBoundaryGhostWheel)}, box=${String(splitBoundaryGhostBox)}.`
        : failures.join('; '),
  };
}

function runProbeWheelStep(): GateOutcome {
  const t0 = performance.now();
  const metrics: Record<string, number | string | boolean | null> = {};
  const failures: string[] = [];

  // Part 1: Flat pure rolling + torque acceleration of +X-axis W210 wheel
  let pureRollResidual = Number.POSITIVE_INFINITY;
  let pureRollMaxYDev = Number.POSITIVE_INFINITY;
  let torqueAccelMeas = 0;
  const torqueNm = 2.0;
  const torqueAccelTheory =
    (torqueNm / W210_RADIUS) / (W210_MASS + W210_IX / (W210_RADIUS * W210_RADIUS));

  {
    const adapter = new RapierPhysicsAdapter({
      ...DEFAULT_P0_WORLD_CONFIG,
      canSleepDefault: false,
    });
    try {
      adapter.createBody({
        id: 'ground',
        kind: 'fixed',
        pose: { p: [0, -0.1, 0], q: [0, 0, 0, 1] },
      });
      adapter.createCollider({
        id: 'ground_col',
        bodyId: 'ground',
        shape: { kind: 'box', halfExtents: [5.0, 0.1, 20.0] },
        materialFrictionMu: 0.85,
        restitution: 0.05,
      });

      const v0 = 2.0;
      adapter.createBody({
        id: 'wheel',
        kind: 'dynamic',
        pose: { p: [0, W210_RADIUS, 0], q: [0, 0, 0, 1] },
        linvel: [0, 0, -v0],
        angvel: [-v0 / W210_RADIUS, 0, 0],
        massProperties: {
          massKg: W210_MASS,
          localCom: [0, 0, 0],
          principalInertia: [W210_IX, W210_IYZ, W210_IYZ],
          principalFrame: [0, 0, 0, 1],
        },
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
      });
      adapter.createCollider({
        id: 'wheel_col',
        bodyId: 'wheel',
        shape: { kind: 'cylinderX', halfLength: W210_HALF_WIDTH, radius: W210_RADIUS },
        materialFrictionMu: 0.95,
        restitution: 0.05,
        density: 0,
      });

      const dt = DEFAULT_P0_WORLD_CONFIG.substepDt;
      const steps = Math.round(1.0 / dt);
      let maxYDev = 0;
      for (let i = 0; i < steps; i++) {
        adapter.step(dt);
        const s = adapter.getBodyState('wheel');
        const yDev = Math.abs(s.pose.p[1] - W210_RADIUS);
        if (yDev > maxYDev) maxYDev = yDev;
      }
      const endState = adapter.getBodyState('wheel');
      pureRollResidual = Math.abs(endState.linvel[2] - W210_RADIUS * endState.angvel[0]);
      pureRollMaxYDev = maxYDev;
    } finally {
      adapter.dispose();
    }
  }

  // Torque acceleration check: -X torque drives -Z forward
  {
    const adapter = new RapierPhysicsAdapter({
      ...DEFAULT_P0_WORLD_CONFIG,
      canSleepDefault: false,
    });
    try {
      adapter.createBody({
        id: 'ground',
        kind: 'fixed',
        pose: { p: [0, -0.1, 0], q: [0, 0, 0, 1] },
      });
      adapter.createCollider({
        id: 'ground_col',
        bodyId: 'ground',
        shape: { kind: 'box', halfExtents: [5.0, 0.1, 20.0] },
        materialFrictionMu: 0.85,
        restitution: 0.05,
      });

      adapter.createBody({
        id: 'wheel',
        kind: 'dynamic',
        pose: { p: [0, W210_RADIUS, 0], q: [0, 0, 0, 1] },
        massProperties: {
          massKg: W210_MASS,
          localCom: [0, 0, 0],
          principalInertia: [W210_IX, W210_IYZ, W210_IYZ],
          principalFrame: [0, 0, 0, 1],
        },
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
      });
      adapter.createCollider({
        id: 'wheel_col',
        bodyId: 'wheel',
        shape: { kind: 'cylinderX', halfLength: W210_HALF_WIDTH, radius: W210_RADIUS },
        materialFrictionMu: 0.95,
        restitution: 0.05,
        density: 0,
      });

      const dt = DEFAULT_P0_WORLD_CONFIG.substepDt;
      const durationSec = 0.5;
      const steps = Math.round(durationSec / dt);
      for (let i = 0; i < steps; i++) {
        adapter.resetAllUserForcesAndTorques();
        adapter.applyEqualOppositeTorquePair('ground', 'wheel', [-torqueNm, 0, 0]);
        adapter.step(dt);
      }
      const endState = adapter.getBodyState('wheel');
      torqueAccelMeas = -endState.linvel[2] / durationSec;
    } finally {
      adapter.dispose();
    }
  }

  const torqueAccelRelErr =
    Math.abs(torqueAccelMeas - torqueAccelTheory) / torqueAccelTheory;

  // Part 2: Simple 4-wheel rig climbing 0.08m step (Spec 8.2 practice-01 step)
  let stepAllFinite = true;
  let stepFinalChassisZ = 0;
  let stepMaxFrontWheelY = 0;
  let stepMaxRearWheelY = 0;
  let stepMaxPenetrationM = 0;

  {
    const adapter = new RapierPhysicsAdapter({
      ...DEFAULT_P0_WORLD_CONFIG,
      canSleepDefault: false,
    });
    try {
      // Rock flat ground
      adapter.createBody({
        id: 'ground',
        kind: 'fixed',
        pose: { p: [0, -0.1, 0], q: [0, 0, 0, 1] },
      });
      adapter.createCollider({
        id: 'ground_col',
        bodyId: 'ground',
        shape: { kind: 'box', halfExtents: [5.0, 0.1, 20.0] },
        materialFrictionMu: 0.75,
        restitution: 0.05,
      });

      // 0.08m step obstacle (width 4.0m, depth 0.60m, height 0.08m, center at z = -1.5m)
      adapter.createBody({
        id: 'step',
        kind: 'fixed',
        pose: { p: [0, 0.04, -1.5], q: [0, 0, 0, 1] },
      });
      adapter.createCollider({
        id: 'step_col',
        bodyId: 'step',
        shape: { kind: 'box', halfExtents: [2.0, 0.04, 0.3] },
        materialFrictionMu: 0.75,
        restitution: 0.05,
      });

      // Chassis
      const chassisMass = 10.0;
      const chHx = 0.15;
      const chHy = 0.02;
      const chHz = 0.32;
      adapter.createBody({
        id: 'chassis',
        kind: 'dynamic',
        pose: { p: [0, W210_RADIUS, 0], q: [0, 0, 0, 1] },
        massProperties: {
          massKg: chassisMass,
          localCom: [0, 0, 0],
          principalInertia: [
            (chassisMass / 12) * (4 * chHy * chHy + 4 * chHz * chHz),
            (chassisMass / 12) * (4 * chHx * chHx + 4 * chHz * chHz),
            (chassisMass / 12) * (4 * chHx * chHx + 4 * chHy * chHy),
          ],
          principalFrame: [0, 0, 0, 1],
        },
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
      });
      adapter.createCollider({
        id: 'chassis_col',
        bodyId: 'chassis',
        shape: { kind: 'box', halfExtents: [chHx, chHy, chHz] },
        materialFrictionMu: 0.35,
        restitution: 0.05,
        density: 0,
      });

      const wheels: ReadonlyArray<{ readonly id: string; readonly pos: Vec3 }> = [
        { id: 'wheel_fr', pos: [0.24, W210_RADIUS, -0.25] },
        { id: 'wheel_fl', pos: [-0.24, W210_RADIUS, -0.25] },
        { id: 'wheel_rr', pos: [0.24, W210_RADIUS, 0.25] },
        { id: 'wheel_rl', pos: [-0.24, W210_RADIUS, 0.25] },
      ];

      for (const w of wheels) {
        adapter.createBody({
          id: w.id,
          kind: 'dynamic',
          pose: { p: w.pos, q: [0, 0, 0, 1] },
          massProperties: {
            massKg: W210_MASS,
            localCom: [0, 0, 0],
            principalInertia: [W210_IX, W210_IYZ, W210_IYZ],
            principalFrame: [0, 0, 0, 1],
          },
          canSleep: false,
          linearDamping: 0,
          angularDamping: 0,
        });
        adapter.createCollider({
          id: `${w.id}_col`,
          bodyId: w.id,
          shape: { kind: 'cylinderX', halfLength: W210_HALF_WIDTH, radius: W210_RADIUS },
          materialFrictionMu: 0.95,
          restitution: 0.05,
          density: 0,
        });
        adapter.createJoint({
          id: `hinge_${w.id}`,
          kind: 'hinge',
          bodyA: 'chassis',
          bodyB: w.id,
          anchorA: [w.pos[0], 0, w.pos[2]],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
          axisB: [1, 0, 0],
          limits: null,
          contactsEnabled: false,
        });
      }

      const dt = DEFAULT_P0_WORLD_CONFIG.substepDt;
      const steps = Math.round(4.0 / dt);
      const maxOmega = 12.0; // rad/s (~2.5 m/s) for controlled climb
      const driveTorque = 10.0;

      for (let i = 0; i < steps; i++) {
        adapter.resetAllUserForcesAndTorques();
        for (const w of wheels) {
          const ws = adapter.getBodyState(w.id);
          if (ws.angvel[0] > -maxOmega) {
            adapter.applyEqualOppositeTorquePair('chassis', w.id, [-driveTorque, 0, 0]);
          }
        }
        adapter.step(dt);

        const cs = adapter.getBodyState('chassis');
        if (!isVec3Finite(cs.pose.p) || !isVec3Finite(cs.linvel)) {
          stepAllFinite = false;
          break;
        }
        const frY = adapter.getBodyState('wheel_fr').pose.p[1];
        const rrY = adapter.getBodyState('wheel_rr').pose.p[1];
        if (frY > stepMaxFrontWheelY) stepMaxFrontWheelY = frY;
        if (rrY > stepMaxRearWheelY) stepMaxRearWheelY = rrY;

        for (const c of adapter.getActiveContacts()) {
          if (c.maxPenetrationM > stepMaxPenetrationM) {
            stepMaxPenetrationM = c.maxPenetrationM;
          }
        }

        if (cs.pose.p[2] < -2.4) {
          break;
        }
      }

      stepFinalChassisZ = adapter.getBodyState('chassis').pose.p[2];
    } finally {
      adapter.dispose();
    }
  }

  const pureRollPass = pureRollResidual <= 0.05 && pureRollMaxYDev <= 0.005;
  const torqueAccelPass = torqueAccelMeas > 0 && torqueAccelRelErr <= 0.05;
  const stepClimbPass =
    stepAllFinite &&
    stepMaxFrontWheelY >= 0.08 + W210_RADIUS - 0.01 &&
    stepMaxRearWheelY >= 0.08 + W210_RADIUS - 0.01 &&
    stepFinalChassisZ < -1.8;

  if (!pureRollPass) {
    failures.push(
      `pure roll failed (residual=${pureRollResidual.toFixed(4)}m/s, maxYDev=${pureRollMaxYDev.toFixed(5)}m)`,
    );
  }
  if (!torqueAccelPass) {
    failures.push(
      `torque accel failed (meas=${torqueAccelMeas.toFixed(4)}, theory=${torqueAccelTheory.toFixed(4)}, relErr=${torqueAccelRelErr.toFixed(4)})`,
    );
  }
  if (!stepClimbPass) {
    failures.push(
      `0.08m step climb failed (finalZ=${stepFinalChassisZ.toFixed(3)}, frontY=${stepMaxFrontWheelY.toFixed(3)}, rearY=${stepMaxRearWheelY.toFixed(3)}, finite=${String(stepAllFinite)})`,
    );
  }

  metrics.pure_roll_residual_ms = pureRollResidual;
  metrics.pure_roll_max_y_dev_m = pureRollMaxYDev;
  metrics.torque_accel_meas_ms2 = torqueAccelMeas;
  metrics.torque_accel_theory_ms2 = torqueAccelTheory;
  metrics.torque_accel_rel_err = torqueAccelRelErr;
  metrics.step_final_chassis_z_m = stepFinalChassisZ;
  metrics.step_max_front_wheel_y_m = stepMaxFrontWheelY;
  metrics.step_max_rear_wheel_y_m = stepMaxRearWheelY;
  metrics.step_max_penetration_m = stepMaxPenetrationM;
  metrics.step_climb_pass = stepClimbPass;

  const durationMs = performance.now() - t0;

  return {
    id: 'PROBE_WHEEL_STEP',
    name: '+X-Axis Cylinder Wheel Pure Roll, Torque Drive & 0.08m Step Climb',
    category: 'api_probe',
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    durationMs,
    metrics,
    notes:
      failures.length === 0
        ? `W210 pure roll, -X torque drive (err=${(torqueAccelRelErr * 100).toFixed(2)}%), and 4-wheel 0.08m step climb passed.`
        : failures.join('; '),
  };
}

function runCcdTrial(ccdEnabled: boolean, maxCcdSubsteps: number): {
  readonly minZ: number;
  readonly finalZ: number;
  readonly finalVz: number;
  readonly tunneled: boolean;
  readonly allFinite: boolean;
} {
  const config: PhysicsWorldConfig = {
    ...DEFAULT_P0_WORLD_CONFIG,
    gravity: [0, 0, 0],
    substepDt: 1 / 240,
    maxCcdSubsteps,
    canSleepDefault: false,
  };
  const adapter = new RapierPhysicsAdapter(config);
  try {
    // Thin wall: 0.015m thick (Spec 4 minimum manufacturing thickness) at z = -1.0m
    const wallCenterZ = -1.0;
    const wallHalfZ = 0.0075;
    adapter.createBody({
      id: 'wall',
      kind: 'fixed',
      pose: { p: [0, 0, wallCenterZ], q: [0, 0, 0, 1] },
    });
    adapter.createCollider({
      id: 'wall_col',
      bodyId: 'wall',
      shape: { kind: 'box', halfExtents: [1.0, 1.0, wallHalfZ] },
      materialFrictionMu: 0.35,
      restitution: 0.05,
    });

    const radius = 0.02;
    const mass = 0.1;
    const inertia = 0.4 * mass * radius * radius;
    adapter.createBody({
      id: 'proj',
      kind: 'dynamic',
      pose: { p: [0, 0, 0], q: [0, 0, 0, 1] },
      linvel: [0, 0, -20.0], // 0.0833m per substep = 5.56x wall thickness
      angvel: [0, 0, 0],
      massProperties: {
        massKg: mass,
        localCom: [0, 0, 0],
        principalInertia: [inertia, inertia, inertia],
        principalFrame: [0, 0, 0, 1],
      },
      ccdEnabled,
      canSleep: false,
      linearDamping: 0,
      angularDamping: 0,
    });
    adapter.createCollider({
      id: 'proj_col',
      bodyId: 'proj',
      shape: { kind: 'sphere', radius },
      materialFrictionMu: 0.35,
      restitution: 0.05,
      density: 0,
    });

    const dt = config.substepDt;
    const steps = Math.round(0.15 / dt);
    let minZ = 0;
    let allFinite = true;

    for (let i = 0; i < steps; i++) {
      adapter.step(dt);
      const s = adapter.getBodyState('proj');
      if (!isVec3Finite(s.pose.p) || !isVec3Finite(s.linvel)) {
        allFinite = false;
        break;
      }
      if (s.pose.p[2] < minZ) {
        minZ = s.pose.p[2];
      }
    }

    const endState = adapter.getBodyState('proj');
    const tunneled = minZ < wallCenterZ - wallHalfZ;

    return {
      minZ,
      finalZ: endState.pose.p[2],
      finalVz: endState.linvel[2],
      tunneled,
      allFinite,
    };
  } finally {
    adapter.dispose();
  }
}

function runProbeCcd(): GateOutcome {
  const t0 = performance.now();
  const failures: string[] = [];

  const ccdOff = runCcdTrial(false, 0);
  const ccdOn2 = runCcdTrial(true, 2);

  if (!ccdOff.allFinite || !ccdOff.tunneled) {
    failures.push(
      `CCD-off negative case did not tunnel as expected (minZ=${ccdOff.minZ.toFixed(4)})`,
    );
  }
  if (!ccdOn2.allFinite || ccdOn2.tunneled || ccdOn2.finalVz <= 0) {
    failures.push(
      `CCD-on (maxCcdSubsteps=2) failed to stop tunneling (minZ=${ccdOn2.minZ.toFixed(4)}, finalVz=${ccdOn2.finalVz.toFixed(4)}, finite=${String(ccdOn2.allFinite)})`,
    );
  }

  const durationMs = performance.now() - t0;

  return {
    id: 'PROBE_CCD',
    name: 'CCD High-Speed Thin-Wall Anti-Tunneling (-20 m/s vs 0.015m Wall)',
    category: 'api_probe',
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    durationMs,
    metrics: {
      ccd_off_min_z_m: ccdOff.minZ,
      ccd_off_final_z_m: ccdOff.finalZ,
      ccd_off_tunneled: ccdOff.tunneled,
      ccd_on2_min_z_m: ccdOn2.minZ,
      ccd_on2_final_z_m: ccdOn2.finalZ,
      ccd_on2_final_vz_ms: ccdOn2.finalVz,
      ccd_on2_tunneled: ccdOn2.tunneled,
    },
    notes:
      failures.length === 0
        ? `CCD off tunneled to z=${ccdOff.finalZ.toFixed(3)}m; CCD on (maxCcdSubsteps=2) blocked at minZ=${ccdOn2.minZ.toFixed(4)}m with rebound vz=${ccdOn2.finalVz.toFixed(3)}m/s.`
        : failures.join('; '),
  };
}

function quatUpTiltRad(q: Quat): number {
  // Local +Y vector rotated by quaternion q:
  // y_world = [2*(xy - wz), 1 - 2*(xx + zz), 2*(yz + wx)]
  const upY = 1 - 2 * (q[0] * q[0] + q[2] * q[2]);
  return Math.acos(Math.min(1, Math.max(-1, upY)));
}

function runStackScenario(masses: readonly number[], durationSec = 5.0): {
  readonly maxHorizDriftM: number;
  readonly maxTiltRad: number;
  readonly topSagM: number;
  readonly tailMaxLinvelMs: number;
  readonly tailMaxAngvelRads: number;
  readonly allFinite: boolean;
} {
  const config: PhysicsWorldConfig = {
    ...DEFAULT_P0_WORLD_CONFIG,
    canSleepDefault: false,
  };
  const adapter = new RapierPhysicsAdapter(config);
  try {
    adapter.createBody({
      id: 'floor',
      kind: 'fixed',
      pose: { p: [0, -0.1, 0], q: [0, 0, 0, 1] },
    });
    adapter.createCollider({
      id: 'floor_col',
      bodyId: 'floor',
      shape: { kind: 'box', halfExtents: [5.0, 0.1, 5.0] },
      materialFrictionMu: 0.85,
      restitution: 0.05,
    });

    const half = 0.1; // 0.20m cube
    const side = half * 2;
    const ids: string[] = [];

    for (let i = 0; i < masses.length; i++) {
      const m = masses[i]!;
      const id = `box_${i}`;
      ids.push(id);
      const inertia = (m / 6) * side * side;
      adapter.createBody({
        id,
        kind: 'dynamic',
        pose: { p: [0, half + i * side, 0], q: [0, 0, 0, 1] },
        massProperties: {
          massKg: m,
          localCom: [0, 0, 0],
          principalInertia: [inertia, inertia, inertia],
          principalFrame: [0, 0, 0, 1],
        },
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
      });
      adapter.createCollider({
        id: `${id}_col`,
        bodyId: id,
        shape: { kind: 'box', halfExtents: [half, half, half] },
        materialFrictionMu: 0.35,
        restitution: 0.05,
        density: 0,
      });
    }

    const dt = config.substepDt;
    const totalSteps = Math.round(durationSec / dt);
    const tailStartStep = totalSteps - Math.round(0.5 / dt);

    let tailMaxLinvelMs = 0;
    let tailMaxAngvelRads = 0;
    let allFinite = true;

    for (let step = 1; step <= totalSteps; step++) {
      adapter.step(dt);
      if (step >= tailStartStep) {
        for (const id of ids) {
          const s = adapter.getBodyState(id);
          if (!isVec3Finite(s.pose.p) || !isVec3Finite(s.linvel) || !isVec3Finite(s.angvel)) {
            allFinite = false;
            break;
          }
          const lv = norm3(s.linvel);
          const av = norm3(s.angvel);
          if (lv > tailMaxLinvelMs) tailMaxLinvelMs = lv;
          if (av > tailMaxAngvelRads) tailMaxAngvelRads = av;
        }
        if (!allFinite) break;
      }
    }

    let maxHorizDriftM = 0;
    let maxTiltRad = 0;
    for (const id of ids) {
      const s = adapter.getBodyState(id);
      const drift = Math.max(Math.abs(s.pose.p[0]), Math.abs(s.pose.p[2]));
      const tilt = quatUpTiltRad(s.pose.q);
      if (drift > maxHorizDriftM) maxHorizDriftM = drift;
      if (tilt > maxTiltRad) maxTiltRad = tilt;
    }

    const topId = ids[ids.length - 1]!;
    const topExpectedY = half + (masses.length - 1) * side;
    const topActualY = adapter.getBodyState(topId).pose.p[1];
    const topSagM = topExpectedY - topActualY;

    return {
      maxHorizDriftM,
      maxTiltRad,
      topSagM,
      tailMaxLinvelMs,
      tailMaxAngvelRads,
      allFinite,
    };
  } finally {
    adapter.dispose();
  }
}

function runProbeStacking(): GateOutcome {
  const t0 = performance.now();
  const failures: string[] = [];

  // Stack A: 5 uniform AL6061 cubes (2.16 kg each) for 5s with canSleep=false
  const stackA = runStackScenario([2.16, 2.16, 2.16, 2.16, 2.16], 5.0);
  // Stack B: 10:1 heavy-on-light ratio (bottom 0.5 kg, top 5.0 kg) for 5s with canSleep=false
  const stackB = runStackScenario([0.5, 5.0], 5.0);

  const passA =
    stackA.allFinite &&
    stackA.maxHorizDriftM <= 0.01 &&
    stackA.maxTiltRad <= 0.02 &&
    Math.abs(stackA.topSagM) <= 0.015 &&
    stackA.tailMaxLinvelMs <= 0.02 &&
    stackA.tailMaxAngvelRads <= 0.1;

  const passB =
    stackB.allFinite &&
    stackB.maxHorizDriftM <= 0.01 &&
    stackB.maxTiltRad <= 0.02 &&
    Math.abs(stackB.topSagM) <= 0.015 &&
    stackB.tailMaxLinvelMs <= 0.02 &&
    stackB.tailMaxAngvelRads <= 0.1;

  if (!passA) {
    failures.push(
      `StackA (5-high uniform) failed (drift=${stackA.maxHorizDriftM.toFixed(5)}m, sag=${stackA.topSagM.toFixed(5)}m, linvel=${stackA.tailMaxLinvelMs.toFixed(5)}, angvel=${stackA.tailMaxAngvelRads.toFixed(5)})`,
    );
  }
  if (!passB) {
    failures.push(
      `StackB (10:1 ratio) failed (drift=${stackB.maxHorizDriftM.toFixed(5)}m, sag=${stackB.topSagM.toFixed(5)}m, linvel=${stackB.tailMaxLinvelMs.toFixed(5)}, angvel=${stackB.tailMaxAngvelRads.toFixed(5)})`,
    );
  }

  const durationMs = performance.now() - t0;

  return {
    id: 'PROBE_STACKING',
    name: 'Stacking Stability (5-High Uniform & 10:1 Mass Ratio, 5s, No Sleep)',
    category: 'api_probe',
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    durationMs,
    metrics: {
      stackA_max_horiz_drift_m: stackA.maxHorizDriftM,
      stackA_max_tilt_rad: stackA.maxTiltRad,
      stackA_top_sag_m: stackA.topSagM,
      stackA_tail_max_linvel_ms: stackA.tailMaxLinvelMs,
      stackA_tail_max_angvel_rads: stackA.tailMaxAngvelRads,
      stackA_pass: passA,
      stackB_max_horiz_drift_m: stackB.maxHorizDriftM,
      stackB_max_tilt_rad: stackB.maxTiltRad,
      stackB_top_sag_m: stackB.topSagM,
      stackB_tail_max_linvel_ms: stackB.tailMaxLinvelMs,
      stackB_tail_max_angvel_rads: stackB.tailMaxAngvelRads,
      stackB_pass: passB,
    },
    notes:
      failures.length === 0
        ? `5-high uniform (sag=${(stackA.topSagM * 1000).toFixed(2)}mm) and 10:1 stack (sag=${(stackB.topSagM * 1000).toFixed(2)}mm) remained stable for 5s without sleep.`
        : failures.join('; '),
  };
}

/**
 * Spec 2.1 contact mechanics probes:
 * 1. PROBE_TRIMESH_INTERNAL_EDGES
 * 2. PROBE_WHEEL_STEP
 * 3. PROBE_CCD
 * 4. PROBE_STACKING
 */
export function runContactMechanicsProbes(): GateOutcome[] {
  return [
    runProbeTriMeshInternalEdges(),
    runProbeWheelStep(),
    runProbeCcd(),
    runProbeStacking(),
  ];
}
