import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';

const G = 9.80665;
const DT = 1 / 240;
const SOLVER_ITERATIONS = 8;
const RESTITUTION = 0.05;

const MU_RUBBER = 0.95;
const MU_ASPHALT = 0.85;
const MU_ROCK = 0.75;

function halfAwayFromZeroMm(meters: number): number {
  const mm = meters * 1000;
  const rounded = mm >= 0 ? Math.floor(mm + 0.5) : -Math.floor(-mm + 0.5);
  return rounded / 1000;
}

/**
 * Builds a flat tri-mesh matching FORGE ARENA Section 8.2:
 * - 50mm (0.05m) strips along s = -z
 * - width 4m (x = -2, +2), shared vertices between strips
 * - upward (+Y) winding by default, or inverted (-Y) when invertWinding=true
 */
function buildSection82FlatTriMesh(
  sStart: number,
  sEnd: number,
  stepM = 0.05,
  halfWidth = 2.0,
  invertWinding = false,
) {
  const numStrips = Math.round((sEnd - sStart) / stepM);
  const vertices = new Float32Array((numStrips + 1) * 2 * 3);
  const indices = new Uint32Array(numStrips * 2 * 3);

  for (let i = 0; i <= numStrips; i++) {
    const s = sStart + i * stepM;
    const z = -s;
    const base = i * 6;
    vertices[base + 0] = -halfWidth;
    vertices[base + 1] = 0;
    vertices[base + 2] = z;
    vertices[base + 3] = halfWidth;
    vertices[base + 4] = 0;
    vertices[base + 5] = z;
  }

  for (let i = 0; i < numStrips; i++) {
    const l0 = 2 * i;
    const r0 = 2 * i + 1;
    const l1 = 2 * (i + 1);
    const r1 = 2 * (i + 1) + 1;
    const idx = i * 6;
    if (!invertWinding) {
      indices[idx + 0] = l0;
      indices[idx + 1] = r0;
      indices[idx + 2] = r1;
      indices[idx + 3] = l0;
      indices[idx + 4] = r1;
      indices[idx + 5] = l1;
    } else {
      indices[idx + 0] = l0;
      indices[idx + 1] = r1;
      indices[idx + 2] = r0;
      indices[idx + 3] = l0;
      indices[idx + 4] = l1;
      indices[idx + 5] = r1;
    }
  }

  return { vertices, indices, numStrips };
}

/**
 * Section 8.2 practice-01 profile around s = 4.0m:
 * - s <= 3.5m: flat h = 0, slope mL = 0
 * - 3.5m <= s <= 4.5m: quadratic transition h(s) = mR * (s - 3.5)^2 / 2
 * - s >= 4.5m: linear ramp mR = 1/3 (~18.435 deg), h(s) = (1/3) * (s - 4.0)
 * Heights are sampled at 50mm intervals and rounded to integer mm (half-away-from-zero).
 */
function rampHeightAndSlope(s: number): { h: number; slope: number } {
  const mR = 1 / 3;
  if (s <= 3.5) {
    return { h: 0, slope: 0 };
  }
  if (s < 4.5) {
    const u = s - 3.5;
    return { h: (mR * u * u) / 2, slope: mR * u };
  }
  return { h: mR * (s - 4.0), slope: mR };
}

function buildSection82RampTriMesh(sStart: number, sEnd: number, stepM = 0.05, halfWidth = 2.0) {
  const numStrips = Math.round((sEnd - sStart) / stepM);
  const vertices = new Float32Array((numStrips + 1) * 2 * 3);
  const indices = new Uint32Array(numStrips * 2 * 3);

  for (let i = 0; i <= numStrips; i++) {
    const s = sStart + i * stepM;
    const z = -s;
    const y = halfAwayFromZeroMm(rampHeightAndSlope(s).h);
    const base = i * 6;
    vertices[base + 0] = -halfWidth;
    vertices[base + 1] = y;
    vertices[base + 2] = z;
    vertices[base + 3] = halfWidth;
    vertices[base + 4] = y;
    vertices[base + 5] = z;
  }

  for (let i = 0; i < numStrips; i++) {
    const l0 = 2 * i;
    const r0 = 2 * i + 1;
    const l1 = 2 * (i + 1);
    const r1 = 2 * (i + 1) + 1;
    const idx = i * 6;
    indices[idx + 0] = l0;
    indices[idx + 1] = r0;
    indices[idx + 2] = r1;
    indices[idx + 3] = l0;
    indices[idx + 4] = r1;
    indices[idx + 5] = l1;
  }

  return { vertices, indices, numStrips };
}

interface TriMeshProbeMetrics {
  label: string;
  maxAbsVy: number;
  rmsVy: number;
  seamMaxAbsVy: number;
  maxHeightDev: number;
  maxNormalDevDeg: number;
  seamMaxNormalDevDeg: number;
  maxDecelSpike: number;
  bounceSteps: number;
  normalAnomalySteps: number;
  finalS: number;
  finalVz: number;
  contactSteps: number;
}

type TerrainMode =
  | 'cuboid-baseline'
  | 'single-trimesh-no-fix'
  | 'single-trimesh-fix-edges'
  | 'split-material-no-fix'
  | 'split-material-fix-edges';

function runWheelRollProbe(mode: TerrainMode): TriMeshProbeMetrics {
  const world = new RAPIER.World({ x: 0, y: -G, z: 0 });
  world.timestep = DT;
  world.numSolverIterations = SOLVER_ITERATIONS;
  world.maxCcdSubsteps = 2;

  try {
    const terrainBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const terrainColliders: RAPIER.Collider[] = [];

    const makeTerrainCollider = (desc: RAPIER.ColliderDesc, mu: number) =>
      world.createCollider(
        desc
          .setFriction(Math.sqrt(mu))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(RESTITUTION)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        terrainBody,
      );

    if (mode === 'cuboid-baseline') {
      terrainColliders.push(
        makeTerrainCollider(
          RAPIER.ColliderDesc.cuboid(2.0, 0.25, 5.0).setTranslation(0, -0.25, -4.0),
          MU_ASPHALT,
        ),
      );
    } else if (mode === 'single-trimesh-no-fix' || mode === 'single-trimesh-fix-edges') {
      const { vertices, indices } = buildSection82FlatTriMesh(0.0, 8.0, 0.05, 2.0);
      const flags =
        mode === 'single-trimesh-fix-edges' ? RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES : undefined;
      terrainColliders.push(
        makeTerrainCollider(RAPIER.ColliderDesc.trimesh(vertices, indices, flags), MU_ASPHALT),
      );
    } else {
      const flags =
        mode === 'split-material-fix-edges' ? RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES : undefined;
      const segA = buildSection82FlatTriMesh(0.0, 4.0, 0.05, 2.0);
      const segB = buildSection82FlatTriMesh(4.0, 8.0, 0.05, 2.0);
      terrainColliders.push(
        makeTerrainCollider(RAPIER.ColliderDesc.trimesh(segA.vertices, segA.indices, flags), MU_ASPHALT),
      );
      terrainColliders.push(
        makeTerrainCollider(RAPIER.ColliderDesc.trimesh(segB.vertices, segB.indices, flags), MU_ROCK),
      );
    }

    const wheelR = 0.14;
    const wheelHalfW = 0.04;
    const wheelMass = 0.85;
    const cylToXAxis = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };

    const wheelBody = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(0, wheelR, -0.5)
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setCanSleep(false),
    );
    const wheelCollider = world.createCollider(
      RAPIER.ColliderDesc.cylinder(wheelHalfW, wheelR)
        .setRotation(cylToXAxis)
        .setMass(wheelMass)
        .setFriction(Math.sqrt(MU_RUBBER))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(RESTITUTION)
        .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
      wheelBody,
    );

    for (let i = 0; i < 60; i++) {
      world.step();
    }

    const v0 = 3.0;
    wheelBody.setLinvel({ x: 0, y: 0, z: -v0 }, true);
    wheelBody.setAngvel({ x: -v0 / wheelR, y: 0, z: 0 }, true);

    const rollSteps = Math.round(2.0 / DT);
    let maxAbsVy = 0;
    let sumVySq = 0;
    let seamMaxAbsVy = 0;
    let maxHeightDev = 0;
    let maxNormalDevDeg = 0;
    let seamMaxNormalDevDeg = 0;
    let maxDecelSpike = 0;
    let bounceSteps = 0;
    let normalAnomalySteps = 0;
    let contactSteps = 0;
    let prevVz = -v0;

    for (let step = 0; step < rollSteps; step++) {
      world.step();
      const pos = wheelBody.translation();
      const vel = wheelBody.linvel();
      const s = -pos.z;
      const absVy = Math.abs(vel.y);
      const heightDev = Math.abs(pos.y - wheelR);
      const inSeamZone = s >= 3.85 && s <= 4.15;

      if (absVy > maxAbsVy) maxAbsVy = absVy;
      sumVySq += vel.y * vel.y;
      if (heightDev > maxHeightDev) maxHeightDev = heightDev;
      if (inSeamZone && absVy > seamMaxAbsVy) seamMaxAbsVy = absVy;
      if (absVy > 0.05) bounceSteps++;

      const deltaVz = vel.z - prevVz;
      if (deltaVz > maxDecelSpike) maxDecelSpike = deltaVz;
      prevVz = vel.z;

      let stepHadContact = false;
      let stepMaxDevDeg = 0;
      for (const tc of terrainColliders) {
        world.contactPair(wheelCollider, tc, (manifold) => {
          if (manifold.numContacts() > 0) {
            stepHadContact = true;
            const n = manifold.normal();
            const clampedAbsNy = Math.min(1, Math.max(0, Math.abs(n.y)));
            const devDeg = (Math.acos(clampedAbsNy) * 180) / Math.PI;
            if (devDeg > stepMaxDevDeg) stepMaxDevDeg = devDeg;
          }
        });
      }
      if (stepHadContact) contactSteps++;
      if (stepMaxDevDeg > maxNormalDevDeg) maxNormalDevDeg = stepMaxDevDeg;
      if (inSeamZone && stepMaxDevDeg > seamMaxNormalDevDeg) seamMaxNormalDevDeg = stepMaxDevDeg;
      if (stepMaxDevDeg > 1.0) normalAnomalySteps++;
    }

    const finalPos = wheelBody.translation();
    const finalVel = wheelBody.linvel();

    return {
      label: mode,
      maxAbsVy,
      rmsVy: Math.sqrt(sumVySq / rollSteps),
      seamMaxAbsVy,
      maxHeightDev,
      maxNormalDevDeg,
      seamMaxNormalDevDeg,
      maxDecelSpike,
      bounceSteps,
      normalAnomalySteps,
      finalS: -finalPos.z,
      finalVz: finalVel.z,
      contactSteps,
    };
  } finally {
    world.free();
  }
}

describe('P0 Probe (Section 2.1): TriMesh FIX_INTERNAL_EDGES and material-boundary seam rolling', () => {
  it('1. compares flat 50mm-strip tri-mesh rolling with FIX_INTERNAL_EDGES ON vs OFF and split material boundary', () => {
    const modes: TerrainMode[] = [
      'cuboid-baseline',
      'single-trimesh-no-fix',
      'single-trimesh-fix-edges',
      'split-material-no-fix',
      'split-material-fix-edges',
    ];

    const results = new Map<TerrainMode, TriMeshProbeMetrics>();
    for (const mode of modes) {
      const m = runWheelRollProbe(mode);
      results.set(mode, m);
      console.log(
        `[TriMesh Probe] ${m.label}:\n` +
          `  max|vy|=${m.maxAbsVy.toExponential(3)} m/s, rmsVy=${m.rmsVy.toExponential(3)} m/s, seamMax|vy|=${m.seamMaxAbsVy.toExponential(3)} m/s, max|y-R|=${(m.maxHeightDev * 1000).toFixed(3)} mm\n` +
          `  maxNormalDev=${m.maxNormalDevDeg.toFixed(4)} deg, seamMaxNormalDev=${m.seamMaxNormalDevDeg.toFixed(4)} deg, ` +
          `maxDecelSpike=${m.maxDecelSpike.toExponential(3)} m/s\n` +
          `  bounceSteps(|vy|>0.05)=${m.bounceSteps}, normalAnomalySteps(>1deg)=${m.normalAnomalySteps}, ` +
          `finalS=${m.finalS.toFixed(3)}m, finalVz=${m.finalVz.toFixed(4)}m/s, contactSteps=${m.contactSteps}`,
      );
    }

    const baseline = results.get('cuboid-baseline')!;
    const singleNoFix = results.get('single-trimesh-no-fix')!;
    const singleFix = results.get('single-trimesh-fix-edges')!;
    const splitNoFix = results.get('split-material-no-fix')!;
    const splitFix = results.get('split-material-fix-edges')!;

    expect(baseline.finalS).toBeGreaterThan(6.4);
    expect(baseline.maxNormalDevDeg).toBeLessThan(1.0);

    expect(singleNoFix.maxNormalDevDeg).toBeGreaterThan(20.0);
    expect(splitNoFix.maxNormalDevDeg).toBeGreaterThan(20.0);
    expect(singleNoFix.normalAnomalySteps).toBeGreaterThan(400);

    expect(singleFix.maxNormalDevDeg).toBeLessThan(0.1);
    expect(singleFix.normalAnomalySteps).toBe(0);
    expect(singleFix.maxDecelSpike).toBeLessThan(singleNoFix.maxDecelSpike);
    expect(singleFix.finalS).toBeGreaterThan(singleNoFix.finalS);
    expect(Math.abs(singleFix.finalVz)).toBeGreaterThan(Math.abs(singleNoFix.finalVz));

    expect(splitFix.maxNormalDevDeg).toBeLessThan(0.1);
    expect(splitFix.seamMaxNormalDevDeg).toBeLessThan(0.1);
    expect(splitFix.normalAnomalySteps).toBe(0);
    expect(splitFix.finalS).toBeGreaterThan(splitNoFix.finalS);
    expect(Math.abs(splitFix.finalVz)).toBeGreaterThan(Math.abs(splitNoFix.finalVz));
  });

  it('2. negative test (H-07): inverted (-Y) winding with FIX_INTERNAL_EDGES causes floor tunneling', () => {
    function runWindingTrial(invertWinding: boolean, useFixInternalEdges: boolean) {
      const world = new RAPIER.World({ x: 0, y: -G, z: 0 });
      world.timestep = DT;
      world.numSolverIterations = SOLVER_ITERATIONS;
      world.maxCcdSubsteps = 2;

      try {
        const terrainBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
        const { vertices, indices } = buildSection82FlatTriMesh(0.0, 4.0, 0.05, 2.0, invertWinding);
        const flags = useFixInternalEdges ? RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES : undefined;
        world.createCollider(
          RAPIER.ColliderDesc.trimesh(vertices, indices, flags)
            .setFriction(Math.sqrt(MU_ASPHALT))
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(RESTITUTION)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
          terrainBody,
        );

        const wheelR = 0.14;
        const wheelHalfW = 0.04;
        const cylToXAxis = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };
        const wheelBody = world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic()
            .setTranslation(0, wheelR + 0.05, -2.0)
            .setLinearDamping(0)
            .setAngularDamping(0)
            .setCanSleep(false),
        );
        world.createCollider(
          RAPIER.ColliderDesc.cylinder(wheelHalfW, wheelR)
            .setRotation(cylToXAxis)
            .setMass(0.85)
            .setFriction(Math.sqrt(MU_RUBBER))
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(RESTITUTION)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
          wheelBody,
        );

        let minY = wheelBody.translation().y;
        for (let i = 0; i < 240; i++) {
          world.step();
          const y = wheelBody.translation().y;
          if (y < minY) minY = y;
        }

        return {
          finalY: wheelBody.translation().y,
          finalVy: wheelBody.linvel().y,
          minY,
          fellThrough: wheelBody.translation().y < -0.5,
        };
      } finally {
        world.free();
      }
    }

    const validUpwardFix = runWindingTrial(false, true);
    const invertedNoFix = runWindingTrial(true, false);
    const invertedFix = runWindingTrial(true, true);

    console.log(
      `[TriMesh H-07 Winding Negative Test (1.0s drop from y=0.19m)]\n` +
        `  +Y winding, FIX_INTERNAL_EDGES=ON : finalY=${validUpwardFix.finalY.toFixed(4)}m, finalVy=${validUpwardFix.finalVy.toFixed(4)}m/s, fellThrough=${validUpwardFix.fellThrough}\n` +
        `  -Y winding, FIX_INTERNAL_EDGES=OFF: finalY=${invertedNoFix.finalY.toFixed(4)}m, finalVy=${invertedNoFix.finalVy.toFixed(4)}m/s, fellThrough=${invertedNoFix.fellThrough}\n` +
        `  -Y winding, FIX_INTERNAL_EDGES=ON : finalY=${invertedFix.finalY.toFixed(4)}m, finalVy=${invertedFix.finalVy.toFixed(4)}m/s, fellThrough=${invertedFix.fellThrough}`,
    );

    // Valid +Y winding supports the wheel cleanly at y=R=0.14m
    expect(validUpwardFix.fellThrough).toBe(false);
    expect(Math.abs(validUpwardFix.finalY - 0.14)).toBeLessThan(0.01);
    expect(Math.abs(validUpwardFix.finalVy)).toBeLessThan(0.01);

    // Inverted -Y winding with FIX_INTERNAL_EDGES drops straight through at free-fall speed (-g*1.0s)
    expect(invertedFix.fellThrough).toBe(true);
    expect(invertedFix.finalY).toBeLessThan(-4.0);
    expect(Math.abs(invertedFix.finalVy - -G * 1.0)).toBeLessThan(0.05);
  });

  it('3. non-flat Section 8.2 s=4m quadratic transition + material boundary: single mesh vs split collider comparison', () => {
    type RampMode = 'single-ramp-fix-edges' | 'split-ramp-fix-edges' | 'split-ramp-no-fix';

    function runRampTransitionProbe(mode: RampMode) {
      const world = new RAPIER.World({ x: 0, y: -G, z: 0 });
      world.timestep = DT;
      world.numSolverIterations = SOLVER_ITERATIONS;
      world.maxCcdSubsteps = 2;

      try {
        const terrainBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
        const terrainColliders: RAPIER.Collider[] = [];

        const makeCollider = (desc: RAPIER.ColliderDesc, mu: number) =>
          world.createCollider(
            desc
              .setFriction(Math.sqrt(mu))
              .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
              .setRestitution(RESTITUTION)
              .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
            terrainBody,
          );

        const flags = mode === 'split-ramp-no-fix' ? undefined : RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES;
        if (mode === 'single-ramp-fix-edges') {
          const full = buildSection82RampTriMesh(0.0, 14.0, 0.05, 2.0);
          terrainColliders.push(makeCollider(RAPIER.ColliderDesc.trimesh(full.vertices, full.indices, flags), MU_ASPHALT));
        } else {
          // Split right inside the quadratic transition at s = 4.0m (h=0.042m, slope ~9.46 deg)
          const segA = buildSection82RampTriMesh(0.0, 4.0, 0.05, 2.0);
          const segB = buildSection82RampTriMesh(4.0, 14.0, 0.05, 2.0);
          terrainColliders.push(makeCollider(RAPIER.ColliderDesc.trimesh(segA.vertices, segA.indices, flags), MU_ASPHALT));
          terrainColliders.push(makeCollider(RAPIER.ColliderDesc.trimesh(segB.vertices, segB.indices, flags), MU_ROCK));
        }

        const wheelR = 0.21;
        const halfW = 0.055;
        const cylToXAxis = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };

        const wheelBody = world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic()
            .setTranslation(0, wheelR, -1.0)
            .setLinearDamping(0)
            .setAngularDamping(0)
            .setCanSleep(false),
        );
        const wheelCollider = world.createCollider(
          RAPIER.ColliderDesc.cylinder(halfW, wheelR)
            .setRotation(cylToXAxis)
            .setMass(1.8)
            .setFriction(Math.sqrt(MU_RUBBER))
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(RESTITUTION)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
          wheelBody,
        );

        for (let i = 0; i < 60; i++) world.step();

        // Impart initial rolling speed (2.5 m/s) + climbing torque (-3.0 N*m) for 1.8s (432 steps)
        // so the wheel stays continuously on the [1m..12m] ramp
        const v0 = 2.5;
        wheelBody.setLinvel({ x: 0, y: 0, z: -v0 }, true);
        wheelBody.setAngvel({ x: -v0 / wheelR, y: 0, z: 0 }, true);

        const steps = Math.round(1.8 / DT); // 432 steps
        let maxNormalDevDeg = 0;
        let seamMaxNormalDevDeg = 0;
        let maxPerpSpeed = 0;
        let seamMaxPerpSpeed = 0;
        let maxForwardDecelSpike = 0;
        let normalAnomalySteps = 0;
        let contactSteps = 0;
        let crossedSeam = false;
        let prevTangentSpeed = v0;

        for (let step = 0; step < steps; step++) {
          wheelBody.resetTorques(true);
          wheelBody.addTorque({ x: -3.0, y: 0, z: 0 }, true);
          world.step();

          const pos = wheelBody.translation();
          const vel = wheelBody.linvel();
          const s = -pos.z;
          if (s > 4.2) crossedSeam = true;

          const { slope } = rampHeightAndSlope(s);
          const normLen = Math.hypot(1, slope);
          const idealNy = 1 / normLen;
          const idealNz = slope / normLen;
          const perpSpeed = Math.abs(vel.y * idealNy + vel.z * idealNz);
          const tangentSpeed = (vel.y * slope - vel.z) / normLen;

          if (perpSpeed > maxPerpSpeed) maxPerpSpeed = perpSpeed;
          const inSeam = s >= 3.85 && s <= 4.15;
          if (inSeam && perpSpeed > seamMaxPerpSpeed) seamMaxPerpSpeed = perpSpeed;

          const decel = prevTangentSpeed - tangentSpeed;
          if (decel > maxForwardDecelSpike) maxForwardDecelSpike = decel;
          prevTangentSpeed = tangentSpeed;

          let stepHadContact = false;
          let stepMaxDevDeg = 0;
          for (const tc of terrainColliders) {
            world.contactPair(wheelCollider, tc, (manifold) => {
              if (manifold.numContacts() > 0) {
                stepHadContact = true;
                const n = manifold.normal();
                const sign = n.y >= 0 ? 1 : -1;
                const dot = Math.min(1, Math.max(-1, sign * (n.y * idealNy + n.z * idealNz)));
                const devDeg = (Math.acos(dot) * 180) / Math.PI;
                if (devDeg > stepMaxDevDeg) stepMaxDevDeg = devDeg;
              }
            });
          }
          if (stepHadContact) contactSteps++;
          if (stepMaxDevDeg > maxNormalDevDeg) maxNormalDevDeg = stepMaxDevDeg;
          if (inSeam && stepMaxDevDeg > seamMaxNormalDevDeg) seamMaxNormalDevDeg = stepMaxDevDeg;
          if (stepMaxDevDeg > 3.0) normalAnomalySteps++;
        }

        const finalPos = wheelBody.translation();
        const finalVel = wheelBody.linvel();
        return {
          mode,
          crossedSeam,
          finalS: -finalPos.z,
          finalY: finalPos.y,
          finalVz: finalVel.z,
          maxNormalDevDeg,
          seamMaxNormalDevDeg,
          maxPerpSpeed,
          seamMaxPerpSpeed,
          maxForwardDecelSpike,
          normalAnomalySteps,
          contactSteps,
        };
      } finally {
        world.free();
      }
    }

    const singleFix = runRampTransitionProbe('single-ramp-fix-edges');
    const splitFix = runRampTransitionProbe('split-ramp-fix-edges');
    const splitNoFix = runRampTransitionProbe('split-ramp-no-fix');

    for (const r of [singleFix, splitFix, splitNoFix]) {
      console.log(
        `[TriMesh H-07 Ramp Transition s=4.0m] ${r.mode}:\n` +
          `  crossedSeam=${r.crossedSeam}, finalS=${r.finalS.toFixed(3)}m, finalY=${r.finalY.toFixed(3)}m, finalVz=${r.finalVz.toFixed(3)}m/s\n` +
          `  maxNormalDev=${r.maxNormalDevDeg.toFixed(3)} deg, seamMaxNormalDev=${r.seamMaxNormalDevDeg.toFixed(3)} deg, normalAnomalySteps(>3deg)=${r.normalAnomalySteps}\n` +
          `  maxPerpSpeed=${r.maxPerpSpeed.toExponential(3)} m/s, seamMaxPerpSpeed=${r.seamMaxPerpSpeed.toExponential(3)} m/s, maxDecelSpike=${r.maxForwardDecelSpike.toExponential(3)} m/s, contacts=${r.contactSteps}`,
      );
    }

    expect(singleFix.crossedSeam).toBe(true);
    expect(splitFix.crossedSeam).toBe(true);
    expect(singleFix.finalS).toBeGreaterThan(6.0);
    expect(splitFix.finalS).toBeGreaterThan(6.0);
    expect(singleFix.finalY).toBeGreaterThan(0.8);
    expect(splitFix.finalY).toBeGreaterThan(0.8);

    // Without FIX_INTERNAL_EDGES on curved+sloped split mesh, ghost edge normals > 20 deg appear
    expect(splitNoFix.maxNormalDevDeg).toBeGreaterThan(20.0);
    expect(splitNoFix.normalAnomalySteps).toBeGreaterThan(250);

    // With FIX_INTERNAL_EDGES, both single and split meshes closely track the analytical normal
    // and split boundary at s=4.0m introduces no ghost collision compared to single mesh
    expect(singleFix.maxNormalDevDeg).toBeLessThan(3.0);
    expect(splitFix.maxNormalDevDeg).toBeLessThan(3.0);
    expect(splitFix.seamMaxNormalDevDeg).toBeLessThan(3.0);
    expect(splitFix.normalAnomalySteps).toBe(0);
    expect(Math.abs(splitFix.seamMaxNormalDevDeg - singleFix.seamMaxNormalDevDeg)).toBeLessThan(0.1);
    expect(Math.abs(splitFix.finalS - singleFix.finalS) / singleFix.finalS).toBeLessThan(0.05);
  });
});
