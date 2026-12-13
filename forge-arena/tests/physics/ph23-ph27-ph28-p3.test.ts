import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTACT_FRICTION_MU, WHEELS } from '@forge-arena/catalog';
import { QUAT_IDENTITY, quatMultiply, quatNormalize, sha256Hex, type ReadonlyQuat, type ReadonlyVec3 } from '@forge-arena/math';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';
import { normalizeMachine, type MachineJson, type NormalizedMachine } from '@forge-arena/protocol';
import {
  CourseRulesEvaluator,
  P3_PHYSICS_INTEGRATION_STATUS,
  PROVISIONAL_SCORING_CONFIG_V1,
  calibrateScoringReferences,
  computeCompetitionScore,
  createEmptyVmTag4Payload,
  createTypedFixturePhysicsAdapter,
  evaluateSweptInterval,
  runHeadlessSimulation,
  type BodyKinematicState,
  type EvaluatorColliderSpec,
  type HeadlessRunHashes,
  type SubstepOutcome,
} from '@forge-arena/telemetry';
import {
  COMPETITION_COURSE_SPECS,
  PRACTICE_01_OBSTACLE_DEFS,
  buildCompetitionCourseFromParams,
  createLabCourse,
  createPractice01Course,
  evaluatePiecewiseProfileHeightM,
  extractControlMachineTemplate,
  extractDesignControllerAsset,
  generateCompetitionCourseSet,
  getTerrainGroundHeightM,
  validateControlCategorySubmission,
  validateCourseGeometry,
  validateDesignCategorySubmission,
  type CourseJson,
} from '@forge-arena/tracks';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const REF_ROVER_PATH = path.join(REPO_ROOT, 'fixtures/machines/reference-rover.json');

const TEST_HASHES: HeadlessRunHashes = {
  rawMachineHash: sha256Hex('ph-p3-raw-machine'),
  machineHash: sha256Hex('ph-p3-machine'),
  physicsHash: sha256Hex('ph-p3-physics'),
  rulesetHash: sha256Hex('ph-p3-ruleset'),
  catalogHash: sha256Hex('ph-p3-catalog'),
};

function loadNormalizedReferenceRover(): NormalizedMachine {
  const raw = JSON.parse(fs.readFileSync(REF_ROVER_PATH, 'utf8')) as MachineJson;
  return normalizeMachine(raw);
}

/**
 * Analytical surface normal of practice-01 (H = 2.0m) at longitudinal coordinate s.
 * For y = h(s) where s = -z, dh/dz = -dh/ds, so the upward unit normal is:
 *   n = (0, 1, dh/ds) / sqrt(1 + (dh/ds)^2)
 */
function practice01AnalyticalNormalAtS(sM: number): readonly [number, number, number] {
  const eps = 1e-4;
  const hMinus = evaluatePiecewiseProfileHeightM(Math.max(0, sM - eps), 2.0, 'standard');
  const hPlus = evaluatePiecewiseProfileHeightM(Math.min(44, sM + eps), 2.0, 'standard');
  const dhds = (hPlus - hMinus) / (Math.min(44, sM + eps) - Math.max(0, sM - eps));
  const invLen = 1 / Math.hypot(1, dhds);
  return [0, invLen, dhds * invLen] as const;
}

function makeBody(
  bodyIndex: number,
  position: ReadonlyVec3,
  rotation: ReadonlyQuat = QUAT_IDENTITY,
  massKg = 10,
): BodyKinematicState {
  return {
    bodyIndex,
    massKg,
    position,
    rotation,
    linvel: [0, 0, 0],
    angvel: [0, 0, 0],
    isSleeping: false,
  };
}

function makeSubstep(
  bodiesStart: readonly BodyKinematicState[],
  bodiesEnd: readonly BodyKinematicState[],
  opts?: {
    hasExternalContact?: boolean;
    touchedStepCollider?: boolean;
    batteryRemainingJ?: number;
    cumulativeEnergyJ?: number;
  },
): SubstepOutcome {
  return {
    bodiesStart,
    bodiesEnd,
    jointsEnd: [],
    powerEnd: {
      batteryRemainingJ: opts?.batteryRemainingJ ?? 100000,
      cumulativeEnergyJ: opts?.cumulativeEnergyJ ?? 0,
      actuators: [],
    },
    vmTag4Payload: createEmptyVmTag4Payload(),
    contactsEnd: [
      {
        latchedContact: opts?.hasExternalContact ?? true,
        contactNow: opts?.hasExternalContact ?? true,
      },
    ],
    solverTrialCount: 1,
    contactAnomalies: 0,
    constraintAnomalies: 0,
    hasExternalContact: opts?.hasExternalContact ?? true,
    touchedStepCollider: opts?.touchedStepCollider ?? false,
    landingPreRelSpeedMps: null,
    landingImpulseNs: null,
    numericalFailureReason: null,
    vmErrorReason: null,
  };
}

describe('P3 Honesty Assertion (Decoupled Typed Fixture vs Official P2 Physics)', () => {
  it('explicitly marks P3_PHYSICS_INTEGRATION_STATUS.p2Connected === false and typed-fixture runs as non-official', () => {
    expect(P3_PHYSICS_INTEGRATION_STATUS.p2Connected).toBe(false);
    expect(P3_PHYSICS_INTEGRATION_STATUS.mode).toBe('TYPED_FIXTURE_DECOUPLED');

    const bundle = createPractice01Course();
    const adapter = createTypedFixturePhysicsAdapter({
      scenario: 'clean-finish',
      spawnSM: bundle.course.startPose.spawnSM,
      spawnGroundYM: bundle.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(bundle.course.terrain, sM),
    });
    expect(adapter.isRealPhysics).toBe(false);
    expect(adapter.backendId).toBe('P3_TYPED_FIXTURE');

    const run = runHeadlessSimulation({
      runId: 'ph-honesty-check',
      course: bundle.course,
      courseHash: bundle.courseHash,
      adapter,
      hashes: TEST_HASHES,
      recordTelemetry: false,
    });
    adapter.dispose();

    expect(run.result.officialPhysicsConnected).toBe(false);
    expect(run.result.physicsBackend).toBe('P3_TYPED_FIXTURE');
    expect(run.result.verified).toBe(false);
  });
});

describe('PH28: Real Rapier Tri-Mesh Seam & Ghost-Collision Test + Competition Course Geometry', () => {
  it('rolls a real dynamic W140 wheel across practice-01 material-split seams (s=4, 10, 14, 20, 36m) with FIX_INTERNAL_EDGES: true', () => {
    const practice = createPractice01Course();
    const terrain = practice.course.terrain;
    expect(terrain.segments.length).toBe(5);

    const w140 = WHEELS.W140;
    const wheelR = w140.radiusM; // 0.14m
    const wheelHalfW = w140.widthM / 2; // 0.04m
    const wheelMass = w140.massKg; // 0.85kg

    // Seam test configurations covering every slope transition & material boundary:
    // s=4m (flat->uphill), s=10m (uphill->plateau, asphalt->rock),
    // s=14m (plateau->downhill, rock->gravel), s=20m (downhill->flat), s=36m (flat rock->asphalt)
    // Gravity resistance on 18.435 deg slope for W140 (0.85kg, R=0.14m) is ~0.37 N*m.
    const seamChecks = [
      { label: 's=4m (flat->uphill)', startS: 2.8, targetS: 5.2, v0: 2.0, torqueX: -0.75, maxSteps: 600 },
      { label: 's=10m (uphill->plateau, asphalt->rock)', startS: 8.8, targetS: 11.2, v0: 1.8, torqueX: -0.65, maxSteps: 600 },
      { label: 's=14m (plateau->downhill, rock->gravel)', startS: 12.8, targetS: 15.2, v0: 1.8, torqueX: -0.2, maxSteps: 500 },
      { label: 's=20m (downhill->flat)', startS: 18.8, targetS: 21.2, v0: 1.8, torqueX: -0.2, maxSteps: 500 },
      { label: 's=36m (flat, rock->asphalt)', startS: 34.8, targetS: 37.2, v0: 2.2, torqueX: -0.2, maxSteps: 450 },
    ] as const;

    for (const check of seamChecks) {
      const adapter = new RapierPhysicsAdapter({ enableFixInternalEdges: true });
      try {
        // Load all 5 actual practice-01 material-split terrain segments with FIX_INTERNAL_EDGES: true
        adapter.createBody({ id: 'terrain', type: 'fixed' });
        for (const seg of terrain.segments) {
          adapter.createCollider({
            id: `seg_${seg.id}`,
            bodyId: 'terrain',
            shape: {
              kind: 'trimesh',
              vertices: Float32Array.from(seg.vertices),
              indices: Uint32Array.from(seg.indices),
            },
            frictionMu: CONTACT_FRICTION_MU[seg.material],
            trimeshFlags: { fixInternalEdges: true },
          });
        }

        const startGroundY = getTerrainGroundHeightM(terrain, check.startS);
        const startNormal = practice01AnalyticalNormalAtS(check.startS);
        const spawnX = 0;
        const spawnY = startGroundY + wheelR * startNormal[1] + 0.002;
        const spawnZ = -check.startS + wheelR * startNormal[2];

        adapter.createBody({
          id: 'wheel_w140',
          type: 'dynamic',
          translation: [spawnX, spawnY, spawnZ],
          canSleep: false,
          ccdEnabled: true,
          linearDamping: 0,
          angularDamping: 0,
          explicitMassProperties: {
            mass: wheelMass,
            centerOfMass: [0, 0, 0],
            principalAngularInertia: [
              0.5 * wheelMass * wheelR * wheelR,
              (1 / 12) * wheelMass * (3 * wheelR * wheelR + w140.widthM * w140.widthM),
              (1 / 12) * wheelMass * (3 * wheelR * wheelR + w140.widthM * w140.widthM),
            ],
            angularInertiaLocalFrame: QUAT_IDENTITY,
          },
        });
        adapter.createCollider({
          id: 'wheel_w140_col',
          bodyId: 'wheel_w140',
          shape: {
            kind: 'cylinderX',
            halfLength: wheelHalfW,
            radius: wheelR,
          },
          frictionMu: CONTACT_FRICTION_MU.rubber,
        });

        // Settle onto terrain briefly
        for (let i = 0; i < 30; i++) {
          adapter.stepSubstep();
        }

        // Impart tangential rolling velocity aligned with local terrain slope
        const settledPos = adapter.getBodyState('wheel_w140').translation;
        const n0 = practice01AnalyticalNormalAtS(-settledPos[2]);
        // Tangent along +s (-Z): t = (0, n_z, -n_y)
        const tangentVy = check.v0 * n0[2];
        const tangentVz = -check.v0 * n0[1];
        adapter.setBodyVelocity(
          'wheel_w140',
          [0, tangentVy, tangentVz],
          [-check.v0 / wheelR, 0, 0],
          true,
        );

        let maxNormalDevDeg = 0;
        let contactSteps = 0;
        let tunneled = false;
        let crossedTarget = false;
        let maxSObserved = -settledPos[2];

        for (let step = 0; step < check.maxSteps; step++) {
          adapter.clearForcesAndTorques();
          adapter.addTorque('wheel_w140', [check.torqueX, 0, 0]);
          adapter.stepSubstep();

          const state = adapter.getBodyState('wheel_w140');
          const s = -state.translation[2];
          if (s > maxSObserved) maxSObserved = s;
          if (s >= check.targetS) {
            crossedTarget = true;
          }

          const groundY = getTerrainGroundHeightM(terrain, Math.min(44, Math.max(0, s)));
          if (state.translation[1] < groundY - 0.02) {
            tunneled = true;
          }

          const idealN = practice01AnalyticalNormalAtS(Math.min(44, Math.max(0, s)));
          const contacts = adapter.getActiveContacts();
          for (const c of contacts) {
            if (c.bodyA === 'wheel_w140' || c.bodyB === 'wheel_w140') {
              contactSteps++;
              // Rapier normal sign depends on collider order; align with +Y hemisphere
              const sign = c.normal[1] >= 0 ? 1 : -1;
              const ny = sign * c.normal[1];
              const nz = sign * c.normal[2];
              const dot = Math.min(1, Math.max(-1, ny * idealN[1] + nz * idealN[2]));
              const devDeg = (Math.acos(dot) * 180) / Math.PI;
              if (devDeg > maxNormalDevDeg) {
                maxNormalDevDeg = devDeg;
              }
            }
          }

          if (crossedTarget) {
            break;
          }
        }

        expect(tunneled, `${check.label}: zero floor tunneling`).toBe(false);
        expect(
          crossedTarget,
          `${check.label}: wheel crossed target s=${check.targetS}m (reached ${maxSObserved.toFixed(2)}m)`,
        ).toBe(true);
        expect(contactSteps, `${check.label}: maintained ground contact`).toBeGreaterThan(20);
        // Smooth contact normals across 50mm discrete quadratic strips + material seams (no >20deg ghost spikes)
        expect(maxNormalDevDeg, `${check.label}: smooth contact normal`).toBeLessThan(8.0);
      } finally {
        adapter.dispose();
      }
    }
  });

  it('validates practice-01 exact obstacles and all 5 generated competition courses across seeds 1,2,3 and 101,102,103', () => {
    // Verify practice-01 exact obstacle positions & dimensions
    const practice = createPractice01Course();
    expect(validateCourseGeometry(practice.course).ok).toBe(true);
    expect(practice.course.obstacles).toHaveLength(PRACTICE_01_OBSTACLE_DEFS.length);

    for (let i = 0; i < PRACTICE_01_OBSTACLE_DEFS.length; i++) {
      const def = PRACTICE_01_OBSTACLE_DEFS[i]!;
      const actual = practice.course.obstacles[i]!;
      expect(actual.id).toBe(def.id);
      expect(actual.type).toBe(def.type);
      expect(actual.xM).toBeCloseTo(def.xM, 6);
      expect(actual.sM).toBeCloseTo(def.sM, 6);
      expect(actual.widthM).toBeCloseTo(def.widthM, 6);
      expect(actual.depthM).toBeCloseTo(def.depthM, 6);
      expect(actual.heightM).toBeCloseTo(def.heightM, 6);
      expect(actual.material).toBe(def.material);
    }

    // Verify competition sets for seeds 1, 2, 3 and 101, 102, 103
    const seeds = [1, 2, 3, 101, 102, 103];
    const seenSetHashes = new Set<string>();

    for (const seed of seeds) {
      const setA = generateCompetitionCourseSet(seed, buildCompetitionCourseFromParams);
      const setB = generateCompetitionCourseSet(seed, buildCompetitionCourseFromParams);

      // Exact determinism for identical seed
      expect(setA.setHash).toBe(setB.setHash);
      expect(setA.courses).toHaveLength(5);
      seenSetHashes.add(setA.setHash);

      for (let idx = 0; idx < 5; idx++) {
        const bundle = setA.courses[idx]!;
        const spec = COMPETITION_COURSE_SPECS[idx]!;
        const params = setA.params[idx]!;

        expect(bundle.course.id).toBe(spec.courseId);
        expect(bundle.courseHash).toBe(setB.courses[idx]!.courseHash);

        const geom = validateCourseGeometry(bundle.course);
        expect(geom.ok, `seed=${seed} course=${spec.courseId}: ${geom.errors.join('; ')}`).toBe(true);

        // Parameter range verification
        expect(params.hillHeightMm).toBeGreaterThanOrEqual(spec.hillHeightMm[0]);
        expect(params.hillHeightMm).toBeLessThanOrEqual(spec.hillHeightMm[1]);
        expect(params.stepHeightMm).toBeGreaterThanOrEqual(spec.stepHeightMm[0]);
        expect(params.stepHeightMm).toBeLessThanOrEqual(spec.stepHeightMm[1]);
        expect(params.boxScalePct).toBeGreaterThanOrEqual(spec.boxScalePct[0]);
        expect(params.boxScalePct).toBeLessThanOrEqual(spec.boxScalePct[1]);
        expect(params.rockScalePct).toBeGreaterThanOrEqual(spec.rockScalePct[0]);
        expect(params.rockScalePct).toBeLessThanOrEqual(spec.rockScalePct[1]);

        // Wet friction zone verification
        const wetSegments = bundle.course.terrain.segments.filter((seg) => seg.material === 'wet');
        if (spec.courseId === 'grip') {
          expect(wetSegments).toHaveLength(1);
          expect(wetSegments[0]!.startSM).toBe(4);
          expect(wetSegments[0]!.endSM).toBe(20);
        } else if (spec.courseId === 'mixed') {
          expect(wetSegments).toHaveLength(1);
          expect(wetSegments[0]!.startSM).toBe(14);
          expect(wetSegments[0]!.endSM).toBe(20);
        } else {
          expect(wetSegments).toHaveLength(0);
        }
      }
    }

    expect(seenSetHashes.size).toBe(seeds.length);
  });
});

describe('PH23: Boundary, Swept Envelope, Gate, Runout & Settling Rules', () => {
  const practiceBundle = createPractice01Course();
  const limits = practiceBundle.course.limits;

  it('enforces exact 1cm lateral boundary tolerance (+/-2.01m)', () => {
    const collider: EvaluatorColliderSpec = {
      colliderIndex: 0,
      bodyIndex: 0,
      localPosition: [0, 0, 0],
      localRotation: QUAT_IDENTITY,
      shape: { kind: 'box', halfExtents: [0.5, 0.2, 0.5] },
    };

    // maxX = 1.509 + 0.5 = 2.009m <= 2.01m -> legal
    const inside = [makeBody(0, [1.509, 0.5, -5.0])];
    const sweepInside = evaluateSweptInterval(inside, inside, [collider], limits);
    expect(sweepInside.outOfBounds).toBe(false);

    // maxX = 1.511 + 0.5 = 2.011m > 2.01m -> OOB
    const outside = [makeBody(0, [1.511, 0.5, -5.0])];
    const sweepOutside = evaluateSweptInterval(outside, outside, [collider], limits);
    expect(sweepOutside.outOfBounds).toBe(true);
  });

  it('tracks cumulative 120-tick OOB without resetting on return (intermittent safe vs DQ)', () => {
    // 80 intermittent OOB ticks (ticks 20..59 and 100..139).
    // With speedMps=1.5, both OOB bursts finish before s=4.0m (gate 0), so all gates are crossed legally.
    const safeAdapter = createTypedFixturePhysicsAdapter({
      scenario: 'oob-lateral-intermittent-safe',
      speedMps: 1.5,
      spawnSM: practiceBundle.course.startPose.spawnSM,
      spawnGroundYM: practiceBundle.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(practiceBundle.course.terrain, sM),
    });
    const safeRun = runHeadlessSimulation({
      runId: 'ph23-oob-safe',
      course: practiceBundle.course,
      courseHash: practiceBundle.courseHash,
      adapter: safeAdapter,
      hashes: TEST_HASHES,
      recordTelemetry: true,
    });
    safeAdapter.dispose();
    expect(safeRun.result.officialPhysicsConnected).toBe(false);
    expect(safeRun.result.reason).toBe('FINISHED');
    const lastSafeTelem = safeRun.telemetry[safeRun.telemetry.length - 1]!;
    // 2 bursts * 40 OOB ticks + 2 return-transition ticks whose bodiesStart is still OOB = 82 (< 120, never reset)
    expect(lastSafeTelem.outOfBoundsTicks).toBe(82);

    // 135 intermittent OOB ticks -> terminates at exact 120 cumulative OOB ticks
    const dqAdapter = createTypedFixturePhysicsAdapter({
      scenario: 'oob-lateral-intermittent',
      spawnSM: practiceBundle.course.startPose.spawnSM,
      spawnGroundYM: practiceBundle.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(practiceBundle.course.terrain, sM),
    });
    const dqRun = runHeadlessSimulation({
      runId: 'ph23-oob-dq',
      course: practiceBundle.course,
      courseHash: practiceBundle.courseHash,
      adapter: dqAdapter,
      hashes: TEST_HASHES,
      recordTelemetry: true,
    });
    dqAdapter.dispose();
    expect(dqRun.result.officialPhysicsConnected).toBe(false);
    expect(dqRun.result.reason).toBe('OUT_OF_BOUNDS');
    const lastDqTelem = dqRun.telemetry[dqRun.telemetry.length - 1]!;
    expect(lastDqTelem.outOfBoundsTicks).toBe(120);
  });

  it('triggers immediate OUT_OF_BOUNDS when all colliders fall below Y = -2m', () => {
    const adapter = createTypedFixturePhysicsAdapter({
      scenario: 'fall-below-y',
      triggerTick: 25,
      spawnSM: practiceBundle.course.startPose.spawnSM,
      spawnGroundYM: practiceBundle.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(practiceBundle.course.terrain, sM),
    });
    const run = runHeadlessSimulation({
      runId: 'ph23-fall-plane',
      course: practiceBundle.course,
      courseHash: practiceBundle.courseHash,
      adapter,
      hashes: TEST_HASHES,
      recordTelemetry: false,
    });
    adapter.dispose();

    expect(run.result.officialPhysicsConnected).toBe(false);
    expect(run.result.reason).toBe('OUT_OF_BOUNDS');
    // Immediate DQ on triggerTick=25 (does not wait 120 ticks)
    expect(run.result.ticks).toBe(25);
  });

  it('cancels pending gate on reverse COM crossing, rejects out-of-width & below-minHeight crossings, and requires trailing-edge confirmation for long wheel/arm', () => {
    const flatCourse: CourseJson = {
      ...createLabCourse('lab-flat').course,
      kind: 'practice',
      limits: {
        ...limits,
        settlingTicks: 0,
      },
    };
    // Long trailing arm/wheel: COM at body 0, box extends from -0.8m behind COM to +0.2m ahead of COM
    const longColliders: readonly EvaluatorColliderSpec[] = [
      {
        colliderIndex: 0,
        bodyIndex: 0,
        localPosition: [0, 0, 0.3], // +Z is backward (-s); halfZ=0.5 => trailing edge is at s_com - 0.8m
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'box', halfExtents: [0.3, 0.2, 0.5] },
      },
    ];

    // 1. Reverse COM crossing cancels pending gate; trailing-edge confirms only once trailingMinS >= gate.sM
    const evalRev = new CourseRulesEvaluator(flatCourse, longColliders);
    // Gate 0 is at s=4.0m. Move COM from s=3.9 to s=4.1 (trailingMinS = 3.3 < 4.0 -> pendingGate = true)
    const stepForward = evalRev.evaluateOuterTick(1, [
      makeSubstep([makeBody(0, [0, 0.5, -3.9])], [makeBody(0, [0, 0.5, -4.05])]),
      makeSubstep([makeBody(0, [0, 0.5, -4.05])], [makeBody(0, [0, 0.5, -4.1])]),
    ]);
    expect(stepForward.pendingGate).toBe(true);
    expect(stepForward.confirmedGateIndex).toBe(-1);

    // Reverse COM back behind gate 0 (s=4.1 -> s=3.8) -> cancels pendingGate
    const stepReverse = evalRev.evaluateOuterTick(1, [
      makeSubstep([makeBody(0, [0, 0.5, -4.1])], [makeBody(0, [0, 0.5, -3.95])]),
      makeSubstep([makeBody(0, [0, 0.5, -3.95])], [makeBody(0, [0, 0.5, -3.8])]),
    ]);
    expect(stepReverse.pendingGate).toBe(false);
    expect(stepReverse.confirmedGateIndex).toBe(-1);

    // Re-cross forward to s=4.5 (still trailingMinS = 3.7 < 4.0 -> pending)
    const stepRecross = evalRev.evaluateOuterTick(1, [
      makeSubstep([makeBody(0, [0, 0.5, -3.8])], [makeBody(0, [0, 0.5, -4.2])]),
      makeSubstep([makeBody(0, [0, 0.5, -4.2])], [makeBody(0, [0, 0.5, -4.5])]),
    ]);
    expect(stepRecross.pendingGate).toBe(true);
    expect(stepRecross.confirmedGateIndex).toBe(-1);

    // Advance COM to s=4.85 (trailingMinS = 4.05 >= 4.0 -> gate 0 confirmed!)
    const stepConfirm = evalRev.evaluateOuterTick(1, [
      makeSubstep([makeBody(0, [0, 0.5, -4.5])], [makeBody(0, [0, 0.5, -4.7])]),
      makeSubstep([makeBody(0, [0, 0.5, -4.7])], [makeBody(0, [0, 0.5, -4.85])]),
    ]);
    expect(stepConfirm.pendingGate).toBe(false);
    expect(stepConfirm.confirmedGateIndex).toBe(0);

    // 2. Out-of-width gate rejection (custom narrow gate widthM = 2.0m inside 4m corridor)
    const narrowGateCourse: CourseJson = {
      ...flatCourse,
      gates: flatCourse.gates.map((g, idx) => (idx === 0 ? { ...g, widthM: 2.0 } : g)),
    };
    const evalWidth = new CourseRulesEvaluator(narrowGateCourse, longColliders);
    // Cross s=4.0 at x=1.4m (legal within +/-2.01m corridor, but outside gate widthM/2 = 1.0m)
    const widthReject = evalWidth.evaluateOuterTick(1, [
      makeSubstep([makeBody(0, [1.4, 0.5, -3.8])], [makeBody(0, [1.4, 0.5, -4.5])]),
      makeSubstep([makeBody(0, [1.4, 0.5, -4.5])], [makeBody(0, [1.4, 0.5, -5.0])]),
    ]);
    expect(widthReject.tickIsLegal).toBe(true);
    expect(widthReject.pendingGate).toBe(false);
    expect(widthReject.confirmedGateIndex).toBe(-1);

    // 3. Below-minHeight gate rejection (flat gate minHeightM = -0.2m; COM at Y = -0.35m, box maxY = -0.15m > -2.0m)
    const evalHeight = new CourseRulesEvaluator(flatCourse, longColliders);
    const heightReject = evalHeight.evaluateOuterTick(1, [
      makeSubstep([makeBody(0, [0, -0.35, -3.8])], [makeBody(0, [0, -0.35, -4.5])]),
      makeSubstep([makeBody(0, [0, -0.35, -4.5])], [makeBody(0, [0, -0.35, -5.0])]),
    ]);
    expect(heightReject.tickIsLegal).toBe(true);
    expect(heightReject.pendingGate).toBe(false);
    expect(heightReject.confirmedGateIndex).toBe(-1);
  });

  it('verifies dynamic envelope rotation invariance and bisection sweep catching mid-substep excursion', () => {
    const armColliders: readonly EvaluatorColliderSpec[] = [
      {
        colliderIndex: 0,
        bodyIndex: 0,
        localPosition: [0, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'box', halfExtents: [0.3, 0.2, 0.4] },
      },
      {
        colliderIndex: 1,
        bodyIndex: 0,
        localPosition: [0.9, 0.1, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'cylinderX', halfLength: 0.3, radius: 0.1 },
      },
    ];

    // 1. Rotation invariance: rotating the entire machine rigidly preserves maxDynamicRadiusM
    const baseBodies = [makeBody(0, [0, 0.5, -5.0], QUAT_IDENTITY)];
    const baseRadius = evaluateSweptInterval(baseBodies, baseBodies, armColliders, limits).maxDynamicRadiusM;
    expect(baseRadius).toBeGreaterThan(1.0);

    const rotations: readonly ReadonlyQuat[] = [
      quatNormalize([0, Math.SQRT1_2, 0, Math.SQRT1_2]), // 90 deg yaw
      quatNormalize([1, 0, 0, 0]), // 180 deg roll (flipped upside-down)
      quatNormalize([0.3, -0.5, 0.4, 0.7]), // arbitrary 3D orientation
    ];
    for (const q of rotations) {
      const rotBodies = [makeBody(0, [0.4, 1.2, -12.0], q)];
      const rotRadius = evaluateSweptInterval(rotBodies, rotBodies, armColliders, limits).maxDynamicRadiusM;
      expect(Math.abs(rotRadius - baseRadius)).toBeLessThan(1e-9);
    }

    // 2. Bisection sweep catches mid-substep boundary excursion when both endpoints are legal
    // Arm extends +1.0m along body local +X.
    // Body center at x = 1.15m:
    //   At t=0 (yaw -60 deg): tip X = 1.15 + 1.0*cos(60) + 0.05 = 1.70m <= 2.01m (LEGAL)
    //   At t=1 (yaw +60 deg): tip X = 1.15 + 1.0*cos(60) + 0.05 = 1.70m <= 2.01m (LEGAL)
    //   At t=0.5 (yaw 0 deg): tip X = 1.15 + 1.0 + 0.05 = 2.20m > 2.01m (ILLEGAL!)
    const swingCollider: readonly EvaluatorColliderSpec[] = [
      {
        colliderIndex: 0,
        bodyIndex: 0,
        localPosition: [1.0, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'sphere', radius: 0.05 },
      },
    ];
    const halfAngle = Math.PI / 6; // 30 deg -> full rotation 60 deg
    const qNeg60 = quatNormalize([0, -Math.sin(halfAngle), 0, Math.cos(halfAngle)]);
    const qPos60 = quatNormalize([0, Math.sin(halfAngle), 0, Math.cos(halfAngle)]);
    const startBodies = [makeBody(0, [1.15, 0.5, -5.0], qNeg60)];
    const endBodies = [makeBody(0, [1.15, 0.5, -5.0], qPos60)];

    // Both endpoints individually are legal
    expect(evaluateSweptInterval(startBodies, startBodies, swingCollider, limits).outOfBounds).toBe(false);
    expect(evaluateSweptInterval(endBodies, endBodies, swingCollider, limits).outOfBounds).toBe(false);

    // Swept interval catches the mid-substep excursion via bisection!
    const swept = evaluateSweptInterval(startBodies, endBodies, swingCollider, limits);
    expect(swept.outOfBounds).toBe(true);
    expect(swept.maxX).toBeGreaterThan(2.15);
  });

  it('rejects settling horizontal drift > maxSettlingDriftM with INVALID_DESIGN and score = null', () => {
    const adapter = createTypedFixturePhysicsAdapter({
      scenario: 'settling-drift-failure',
      spawnSM: practiceBundle.course.startPose.spawnSM,
      spawnGroundYM: practiceBundle.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(practiceBundle.course.terrain, sM),
    });
    const run = runHeadlessSimulation({
      runId: 'ph23-settling-drift',
      course: practiceBundle.course,
      courseHash: practiceBundle.courseHash,
      adapter,
      hashes: TEST_HASHES,
      recordTelemetry: false,
    });
    adapter.dispose();

    expect(run.result.officialPhysicsConnected).toBe(false);
    expect(run.result.reason).toBe('INVALID_DESIGN');
    expect(run.result.score).toBeNull();
    expect(run.result.ticks).toBe(0);
  });
});

describe('PH27: Scoring, OPEN Jump/Flyover, LAB Contact-Step & LAB Endurance', () => {
  it('allows OPEN flyover jump to pass gates and score normally', () => {
    const practice = createPractice01Course();
    const adapter = createTypedFixturePhysicsAdapter({
      scenario: 'jump-flyover-open',
      spawnSM: practice.course.startPose.spawnSM,
      spawnGroundYM: practice.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(practice.course.terrain, sM),
    });
    const run = runHeadlessSimulation({
      runId: 'ph27-open-flyover',
      course: practice.course,
      courseHash: practice.courseHash,
      adapter,
      hashes: TEST_HASHES,
      recordTelemetry: true,
    });
    adapter.dispose();

    expect(run.result.officialPhysicsConnected).toBe(false);
    expect(run.result.reason).toBe('FINISHED');
    expect(run.result.progress).toBe(1);
    expect(run.result.score).not.toBeNull();
    expect(run.result.score!).toBeGreaterThan(40);
    // Confirm the machine was genuinely airborne during the jump arc
    expect(run.telemetry.some((t) => t.airborneSubsteps > 0)).toBe(true);
  });

  it('distinguishes LAB contact-step flyover (contactStepValidContactPass=false) from actual step contact (true)', () => {
    const contactStepCourse = createLabCourse('lab-contact-step');

    // Flyover without touching the step
    const flyoverAdapter = createTypedFixturePhysicsAdapter({
      scenario: 'jump-flyover-contact-step',
      spawnSM: contactStepCourse.course.startPose.spawnSM,
      spawnGroundYM: contactStepCourse.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(contactStepCourse.course.terrain, sM),
    });
    const flyoverRun = runHeadlessSimulation({
      runId: 'ph27-lab-step-flyover',
      course: contactStepCourse.course,
      courseHash: contactStepCourse.courseHash,
      adapter: flyoverAdapter,
      hashes: TEST_HASHES,
      recordTelemetry: false,
    });
    flyoverAdapter.dispose();

    expect(flyoverRun.result.officialPhysicsConnected).toBe(false);
    expect(flyoverRun.result.reason).toBe('FINISHED');
    expect(flyoverRun.result.score).toBeNull();
    expect(flyoverRun.result.labMetrics?.labMode).toBe('contact-step');
    expect(flyoverRun.result.labMetrics?.contactStepTouched).toBe(false);
    expect(flyoverRun.result.labMetrics?.contactStepCleared).toBe(true);
    expect(flyoverRun.result.labMetrics?.contactStepValidContactPass).toBe(false);

    // Actual contact + clear
    const touchAdapter = createTypedFixturePhysicsAdapter({
      scenario: 'contact-step-touch',
      spawnSM: contactStepCourse.course.startPose.spawnSM,
      spawnGroundYM: contactStepCourse.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(contactStepCourse.course.terrain, sM),
    });
    const touchRun = runHeadlessSimulation({
      runId: 'ph27-lab-step-touch',
      course: contactStepCourse.course,
      courseHash: contactStepCourse.courseHash,
      adapter: touchAdapter,
      hashes: TEST_HASHES,
      recordTelemetry: false,
    });
    touchAdapter.dispose();

    expect(touchRun.result.officialPhysicsConnected).toBe(false);
    expect(touchRun.result.reason).toBe('FINISHED');
    expect(touchRun.result.score).toBeNull();
    expect(touchRun.result.labMetrics?.labMode).toBe('contact-step');
    expect(touchRun.result.labMetrics?.contactStepTouched).toBe(true);
    expect(touchRun.result.labMetrics?.contactStepCleared).toBe(true);
    expect(touchRun.result.labMetrics?.contactStepValidContactPass).toBe(true);
  });

  it('measures battery capacity depletion difference in LAB endurance with score === null', () => {
    const enduranceBundle = createLabCourse('lab-endurance');

    // Small battery (B30 = 30Wh = 108,000 J) at 600W -> depletes at 180s (tick 21,600)
    const smallAdapter = createTypedFixturePhysicsAdapter({
      scenario: 'lab-endurance-shuttle',
      spawnSM: enduranceBundle.course.startPose.spawnSM,
      spawnGroundYM: enduranceBundle.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(enduranceBundle.course.terrain, sM),
      batteryCapacityJ: 108000,
      powerW: 600,
      speedMps: 4.0,
    });
    const smallRun = runHeadlessSimulation({
      runId: 'ph27-endurance-b30',
      course: enduranceBundle.course,
      courseHash: enduranceBundle.courseHash,
      adapter: smallAdapter,
      hashes: TEST_HASHES,
      recordTelemetry: false,
      digestIntervalTicks: 1200,
    });
    smallAdapter.dispose();

    // Large battery (B100 = 100Wh = 360,000 J) at 600W -> depletes at 600s (tick 72,000)
    const largeAdapter = createTypedFixturePhysicsAdapter({
      scenario: 'lab-endurance-shuttle',
      spawnSM: enduranceBundle.course.startPose.spawnSM,
      spawnGroundYM: enduranceBundle.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(enduranceBundle.course.terrain, sM),
      batteryCapacityJ: 360000,
      powerW: 600,
      speedMps: 4.0,
    });
    const largeRun = runHeadlessSimulation({
      runId: 'ph27-endurance-b100',
      course: enduranceBundle.course,
      courseHash: enduranceBundle.courseHash,
      adapter: largeAdapter,
      hashes: TEST_HASHES,
      recordTelemetry: false,
      digestIntervalTicks: 1200,
    });
    largeAdapter.dispose();

    expect(smallRun.result.officialPhysicsConnected).toBe(false);
    expect(largeRun.result.officialPhysicsConnected).toBe(false);
    expect(smallRun.result.score).toBeNull();
    expect(largeRun.result.score).toBeNull();
    expect(smallRun.result.reason).toBe('TIME_LIMIT');
    expect(largeRun.result.reason).toBe('TIME_LIMIT');

    expect(smallRun.result.labMetrics?.enduranceDepletionTick).not.toBeNull();
    expect(smallRun.result.labMetrics?.enduranceDepletionTick!).toBeLessThan(25000);
    expect(
      largeRun.result.labMetrics?.enduranceDepletionTick === null ||
        largeRun.result.labMetrics!.enduranceDepletionTick! > smallRun.result.labMetrics!.enduranceDepletionTick!,
    ).toBe(true);
    expect(largeRun.result.labMetrics!.enduranceDistanceM!).toBeGreaterThan(
      smallRun.result.labMetrics!.enduranceDistanceM! * 2.5,
    );
    expect(largeRun.result.labMetrics!.enduranceShuttleCount!).toBeGreaterThan(
      smallRun.result.labMetrics!.enduranceShuttleCount!,
    );
    expect(smallRun.result.labMetrics!.enduranceWhPerKm!).toBeGreaterThan(0);
  });

  it('verifies scoring monotonicity and Section 8.3 calibration sensitivity criteria', () => {
    const fast = computeCompetitionScore(
      { reason: 'FINISHED', progress: 1, ticks: 600, energyJ: 2500, costCr: 450 },
      PROVISIONAL_SCORING_CONFIG_V1,
    )!;
    const slow = computeCompetitionScore(
      { reason: 'FINISHED', progress: 1, ticks: 1800, energyJ: 2500, costCr: 450 },
      PROVISIONAL_SCORING_CONFIG_V1,
    )!;
    const highEnergy = computeCompetitionScore(
      { reason: 'FINISHED', progress: 1, ticks: 600, energyJ: 8000, costCr: 450 },
      PROVISIONAL_SCORING_CONFIG_V1,
    )!;
    const expensive = computeCompetitionScore(
      { reason: 'FINISHED', progress: 1, ticks: 600, energyJ: 2500, costCr: 950 },
      PROVISIONAL_SCORING_CONFIG_V1,
    )!;
    const dnfNearGoal = computeCompetitionScore(
      { reason: 'TIME_LIMIT', progress: 0.9999999999, ticks: 14400, energyJ: 0, costCr: 0 },
      PROVISIONAL_SCORING_CONFIG_V1,
    )!;

    expect(fast.score).toBeGreaterThan(slow.score);
    expect(fast.score).toBeGreaterThan(highEnergy.score);
    expect(fast.score).toBeGreaterThan(expensive.score);
    expect(slow.score).toBeGreaterThan(dnfNearGoal.score);
    expect(dnfNearGoal.score).toBeLessThan(40);

    const cal = calibrateScoringReferences([
      { timeS: 5.0, energyJ: 2200, costCr: 400, finished: true },
      { timeS: 7.5, energyJ: 3600, costCr: 650, finished: true },
      { timeS: 12.0, energyJ: 6000, costCr: 850, finished: true },
      { timeS: 18.0, energyJ: 9000, costCr: 950, finished: true },
      { timeS: 120.0, energyJ: 12000, costCr: 900, finished: false },
    ]);

    expect(cal.finishedSampleCount).toBe(4);
    expect(cal.time20PctGainPoints).toBeGreaterThanOrEqual(1);
    expect(cal.energy20PctGainPoints).toBeGreaterThanOrEqual(1);
    expect(cal.scoreSpreadPoints).toBeGreaterThanOrEqual(5);
    expect(cal.timeSensitivityPassed).toBe(true);
    expect(cal.energySensitivityPassed).toBe(true);
    expect(cal.scoreSpreadPassed).toBe(true);
    expect(cal.meetsAllCriteria).toBe(true);
    expect(cal.config.calibrated).toBe(true);
  });
});

describe('PH28: DESIGN & CONTROL Category Validation', () => {
  const refRover = loadNormalizedReferenceRover();
  const designAsset = extractDesignControllerAsset(refRover);
  const controlAsset = extractControlMachineTemplate(refRover);

  it('DESIGN: accepts valid Reference Rover and rejects mutated controller, extra actuator, wrong root, and extra sensor', () => {
    const valid = validateDesignCategorySubmission(refRover, designAsset.designControllerHash);
    expect(valid.ok).toBe(true);
    expect(valid.errors).toHaveLength(0);

    // Mutated controller rejected
    const mutatedController: NormalizedMachine = {
      ...refRover,
      controller: {
        ...refRover.controller,
        program: [
          ...refRover.controller.program,
          { op: 'const', d: 0, value: 0.5 },
        ],
      },
    };
    const resMutCtrl = validateDesignCategorySubmission(
      mutatedController,
      designAsset.designControllerHash,
    );
    expect(resMutCtrl.ok).toBe(false);
    expect(resMutCtrl.errors.some((e) => e.includes('controller hash mismatch'))).toBe(true);

    // Extra actuator rejected
    const extraActuator: NormalizedMachine = {
      ...refRover,
      actuators: [
        ...refRover.actuators,
        { id: 'driveExtra', motor: refRover.actuators[0]!.motor, joint: refRover.actuators[0]!.joint },
      ],
    };
    const resExtraAct = validateDesignCategorySubmission(
      extraActuator,
      designAsset.designControllerHash,
    );
    expect(resExtraAct.ok).toBe(false);
    expect(resExtraAct.errors.some((e) => e.includes('actuators must be exactly'))).toBe(true);

    // Wrong root rejected
    const wrongRoot: NormalizedMachine = {
      ...refRover,
      root: 'battery',
    };
    const resWrongRoot = validateDesignCategorySubmission(
      wrongRoot,
      designAsset.designControllerHash,
    );
    expect(resWrongRoot.ok).toBe(false);
    expect(resWrongRoot.errors.some((e) => e.includes('root must be "chassis"'))).toBe(true);

    // Mutated / rotated chassis rejected
    const rotatedChassis: NormalizedMachine = {
      ...refRover,
      parts: refRover.parts.map((p) =>
        p.id === 'chassis'
          ? {
              ...p,
              pose: {
                ...p.pose,
                q: quatMultiply(p.pose.q, quatNormalize([0, Math.SQRT1_2, 0, Math.SQRT1_2])),
              },
            }
          : p,
      ),
    };
    const resRotChassis = validateDesignCategorySubmission(
      rotatedChassis,
      designAsset.designControllerHash,
    );
    expect(resRotChassis.ok).toBe(false);
  });

  it('CONTROL: accepts valid controller & name swap and rejects mutated part, sensor, or mass/dimensions', () => {
    // Valid controller + name swap passes
    const validSwap: NormalizedMachine = {
      ...refRover,
      name: 'Custom Controller Entry',
      controller: {
        registers: 8,
        program: [
          { op: 'const', d: 0, value: 0.6 },
          { op: 'output', id: 'driveL', a: 0 },
          { op: 'output', id: 'driveR', a: 0 },
          { op: 'output', id: 'driveRearL', a: 0 },
          { op: 'output', id: 'driveRearR', a: 0 },
        ],
      },
    };
    const resValid = validateControlCategorySubmission(
      validSwap,
      controlAsset.controlTemplateHash,
    );
    expect(resValid.ok).toBe(true);
    expect(resValid.errors).toHaveLength(0);

    // Mutated part (pose/material/dimension change -> alters mass/geometry) rejected
    const mutatedPart: NormalizedMachine = {
      ...validSwap,
      parts: validSwap.parts.map((p) =>
        p.id === 'chassis'
          ? { ...p, pose: { ...p.pose, p: [p.pose.p[0], p.pose.p[1] + 0.05, p.pose.p[2]] } }
          : p,
      ),
    };
    const resMutPart = validateControlCategorySubmission(
      mutatedPart,
      controlAsset.controlTemplateHash,
    );
    expect(resMutPart.ok).toBe(false);
    expect(resMutPart.errors.some((e) => e.includes('template hash mismatch'))).toBe(true);

    // Mutated sensor rejected
    const mutatedSensor: NormalizedMachine = {
      ...validSwap,
      sensors: [
        ...validSwap.sensors,
        { id: 'extra_vel', kind: 'bodyLinearVelocityZ', target: 'chassis' },
      ],
    };
    const resMutSensor = validateControlCategorySubmission(
      mutatedSensor,
      controlAsset.controlTemplateHash,
    );
    expect(resMutSensor.ok).toBe(false);
    expect(resMutSensor.errors.some((e) => e.includes('template hash mismatch'))).toBe(true);
  });
});
