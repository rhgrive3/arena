/**
 * FORGE ARENA — Typed P2 Physics Contract & Decoupled P3 Fixture Adapter
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 6.1, 8.2, 9.1, CF11.
 *
 * Pure deterministic implementation: zero DOM, Three.js, Node builtins,
 * wall-clock time, PRNG, or JS transcendentals.
 */

import { QUAT_IDENTITY, sha256Hex, type ReadonlyVec3 } from '@forge-arena/math';
import { createEmptyVmTag4Payload } from './state-digest';
import type {
  BodyKinematicState,
  ContactLatchState,
  EvaluatorColliderSpec,
  JointKinematicState,
  P2PhysicsStepAdapter,
  PowerStateSnapshot,
  SimulationPhase,
  SubstepOutcome,
} from './types';

/**
 * Explicit integration status marker so callers can never mistake decoupled
 * P3 fixture runs for official real-physics (P2 Rapier) certification.
 */
export const P3_PHYSICS_INTEGRATION_STATUS = {
  p2Connected: false,
  mode: 'TYPED_FIXTURE_DECOUPLED',
} as const;

export const FIXTURE_ENGINE_HASH_HEX = sha256Hex('FORGE-ARENA-P3-TYPED-FIXTURE-ENGINE-V1');
export const FIXTURE_SIM_CORE_HASH_HEX = sha256Hex('FORGE-ARENA-P3-TYPED-FIXTURE-SIM-CORE-V1');

export type FixtureScenario =
  | 'clean-finish'
  | 'slow-finish'
  | 'high-energy-finish'
  | 'oob-lateral-intermittent'
  | 'oob-lateral-intermittent-safe'
  | 'oob-lateral-cumulative'
  | 'fall-below-y'
  | 'envelope-violation'
  | 'reverse-gate-crossing'
  | 'multi-gate-single-tick'
  | 'jump-flyover-open'
  | 'jump-flyover-contact-step'
  | 'contact-step-touch'
  | 'numerical-failure'
  | 'vm-error'
  | 'settling-drift-failure'
  | 'lab-endurance-shuttle'
  | 'max-scale-48-160-47';

export interface TypedFixturePhysicsOptions {
  readonly scenario: FixtureScenario;
  /** Spawn longitudinal position s = -Z in meters (default 2.0). */
  readonly spawnSM?: number;
  /** Spawn ground Y in meters (default 0.0). */
  readonly spawnGroundYM?: number;
  /** Goal longitudinal position s = -Z in meters (default 42.0). */
  readonly goalSM?: number;
  /** Optional deterministic ground height query y(s) in meters. */
  readonly groundHeightAtS?: (sM: number) => number;
  /** Nominal forward speed override in m/s. */
  readonly speedMps?: number;
  /** Nominal electrical power draw override in W. */
  readonly powerW?: number;
  /** Initial battery capacity in J (default 144000 = 40Wh). */
  readonly batteryCapacityJ?: number;
  /** Machine total mass in kg (default 18.2). */
  readonly massKg?: number;
  /** Machine total cost in credits (default 430). */
  readonly costCr?: number;
  /** Competition tick at which scripted fault/event triggers. */
  readonly triggerTick?: number;
  /** Optional custom engineHashHex override. */
  readonly engineHashHex?: string;
  /** Optional custom simCoreHashHex override. */
  readonly simCoreHashHex?: string;
  /** Optional custom longitudinal shuttle bounds [minS, maxS] for endurance. */
  readonly shuttleBoundsSM?: readonly [number, number];
}

const OUTER_DT = 1 / 120;
const SUBSTEP_DT = 1 / 240;

function defaultSpeedForScenario(scenario: FixtureScenario): number {
  switch (scenario) {
    case 'clean-finish':
      return 8.0; // 40m in 5s = 600 ticks
    case 'slow-finish':
      return 0.8; // 40m in 50s = 6000 ticks
    case 'high-energy-finish':
      return 8.0;
    case 'multi-gate-single-tick':
      return 1200.0; // 5m per substep -> crosses multiple 5m/10m gates in 1 tick
    case 'lab-endurance-shuttle':
      return 4.0;
    case 'max-scale-48-160-47':
      return 8.0;
    default:
      return 6.0;
  }
}

function defaultPowerForScenario(scenario: FixtureScenario): number {
  switch (scenario) {
    case 'high-energy-finish':
      return 6000.0; // 30,000 J over 5s
    case 'slow-finish':
      return 80.0;
    case 'lab-endurance-shuttle':
      return 480.0; // Depletes 144,000 J at 300s (tick 36000)
    default:
      return 300.0;
  }
}

function buildMaxScaleSpecs(): {
  readonly bodyOffsets: readonly ReadonlyVec3[];
  readonly colliders: readonly EvaluatorColliderSpec[];
  readonly continuousJointIndices: readonly number[];
} {
  const bodyOffsets: ReadonlyVec3[] = [];
  for (let b = 0; b < 48; b++) {
    if (b === 0) {
      bodyOffsets.push([0, 0, 0]);
    } else {
      // Compact 3D grid within +/- 0.45m of body 0 so dynamic radius stays well inside 1.75m + 1mm
      const idx = b - 1;
      const gx = (idx % 4) - 1.5;
      const gy = (Math.floor(idx / 4) % 3) - 1;
      const gz = Math.floor(idx / 12) - 1.5;
      bodyOffsets.push([gx * 0.18, gy * 0.12, gz * 0.18]);
    }
  }

  // 16 bodies * 4 colliders (64) + 32 bodies * 3 colliders (96) = 160 colliders
  const colliders: EvaluatorColliderSpec[] = [];
  let colliderIndex = 0;
  for (let b = 0; b < 48; b++) {
    const countForBody = b < 16 ? 4 : 3;
    for (let c = 0; c < countForBody; c++) {
      colliders.push({
        colliderIndex,
        bodyIndex: b,
        localPosition: [(c - 1) * 0.04, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape:
          c === 0
            ? { kind: 'box', halfExtents: [0.06, 0.05, 0.06] }
            : c === 1
              ? { kind: 'sphere', radius: 0.05 }
              : { kind: 'cylinderX', halfLength: 0.04, radius: 0.05 },
      });
      colliderIndex++;
    }
  }

  const continuousJointIndices: number[] = [];
  for (let j = 0; j < 47; j++) {
    continuousJointIndices.push(j);
  }

  return { bodyOffsets, colliders, continuousJointIndices };
}

function buildStandardSpecs(twoBody: boolean): {
  readonly bodyOffsets: readonly ReadonlyVec3[];
  readonly colliders: readonly EvaluatorColliderSpec[];
  readonly continuousJointIndices: readonly number[];
} {
  if (twoBody) {
    return {
      bodyOffsets: [
        [0, 0, 0],
        [0.4, 0, 0],
      ],
      colliders: [
        {
          colliderIndex: 0,
          bodyIndex: 0,
          localPosition: [0, 0, 0],
          localRotation: QUAT_IDENTITY,
          shape: { kind: 'box', halfExtents: [0.35, 0.2, 0.45] },
        },
        {
          colliderIndex: 1,
          bodyIndex: 1,
          localPosition: [0, 0, 0],
          localRotation: QUAT_IDENTITY,
          shape: { kind: 'box', halfExtents: [0.2, 0.15, 0.2] },
        },
      ],
      continuousJointIndices: [0],
    };
  }
  // 3-body vehicle (chassis body 0 + 2 symmetric wheel bodies 1, 2) so
  // continuousJointIndices [0, 1] always map to valid childBodyIndex < bodyCount.
  return {
    bodyOffsets: [
      [0, 0, 0],
      [-0.35, 0, 0],
      [0.35, 0, 0],
    ],
    colliders: [
      {
        colliderIndex: 0,
        bodyIndex: 0,
        localPosition: [0, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'box', halfExtents: [0.35, 0.2, 0.45] },
      },
      {
        colliderIndex: 1,
        bodyIndex: 1,
        localPosition: [0, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'cylinderX', halfLength: 0.04, radius: 0.14 },
      },
      {
        colliderIndex: 2,
        bodyIndex: 2,
        localPosition: [0, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'cylinderX', halfLength: 0.04, radius: 0.14 },
      },
    ],
    continuousJointIndices: [0, 1],
  };
}

function isInIntermittentOob(tick: number, safeMode: boolean): boolean {
  if (safeMode) {
    // 2 excursions of 40 ticks each = 80 total (< 120)
    return (tick >= 20 && tick < 60) || (tick >= 100 && tick < 140);
  }
  // 3 excursions of 45 ticks each = 135 total (crosses 120 on tick 189)
  return (
    (tick >= 20 && tick < 65) ||
    (tick >= 90 && tick < 135) ||
    (tick >= 160 && tick < 205)
  );
}

/**
 * Creates a strictly deterministic kinematic `P2PhysicsStepAdapter` tagged as
 * `P3_TYPED_FIXTURE` (`isRealPhysics: false`) for decoupled P3 testing before
 * real P2 Rapier integration.
 */
export function createTypedFixturePhysicsAdapter(
  options: TypedFixturePhysicsOptions,
): P2PhysicsStepAdapter {
  const scenario = options.scenario;
  const spawnSM = options.spawnSM ?? 2.0;
  const spawnGroundYM = options.spawnGroundYM ?? 0.0;
  const goalSM = options.goalSM ?? 42.0;
  const groundHeightAtS = options.groundHeightAtS ?? (() => spawnGroundYM);
  const nominalSpeed = options.speedMps ?? defaultSpeedForScenario(scenario);
  const nominalPowerW = options.powerW ?? defaultPowerForScenario(scenario);
  const initialBatteryJ = options.batteryCapacityJ ?? 144000;
  const massKg = options.massKg ?? 18.2;
  const costCr = options.costCr ?? 430;
  const triggerTick = options.triggerTick ?? 30;
  const shuttleMinS = options.shuttleBoundsSM?.[0] ?? 3.0;
  const shuttleMaxS = options.shuttleBoundsSM?.[1] ?? 39.0;

  const isMaxScale = scenario === 'max-scale-48-160-47';
  const isTwoBody = scenario === 'envelope-violation';
  const specs = isMaxScale ? buildMaxScaleSpecs() : buildStandardSpecs(isTwoBody);
  const bodyCount = specs.bodyOffsets.length;
  const bodyMassKg = massKg / bodyCount;
  const jointCount = specs.continuousJointIndices.length;

  const engineHashHex = options.engineHashHex ?? FIXTURE_ENGINE_HASH_HEX;
  const simCoreHashHex = options.simCoreHashHex ?? FIXTURE_SIM_CORE_HASH_HEX;
  const emptyVmPayload = createEmptyVmTag4Payload();

  // Mutable simulation state (strictly deterministic, reset only by creating a new adapter)
  let currentS = spawnSM;
  let currentX = 0;
  let currentY = groundHeightAtS(spawnSM) + 0.35;
  let currentVelX = 0;
  let currentVelY = 0;
  let currentVelZ = 0;
  let shuttleDir = 1;
  let batteryRemainingJ = initialBatteryJ;
  let cumulativeEnergyJ = 0;
  let body1ExtraSpreadX = 0;
  const unwrappedAngles = new Float64Array(jointCount);
  let disposed = false;

  const makeBodies = (): readonly BodyKinematicState[] => {
    const out: BodyKinematicState[] = [];
    for (let b = 0; b < bodyCount; b++) {
      const off = specs.bodyOffsets[b]!;
      const extraX = b === 1 ? body1ExtraSpreadX : 0;
      out.push({
        bodyIndex: b,
        massKg: bodyMassKg,
        position: [currentX + off[0] + extraX, currentY + off[1], -currentS + off[2]],
        rotation: QUAT_IDENTITY,
        linvel: [currentVelX, currentVelY, currentVelZ],
        angvel: [0, 0, 0],
        isSleeping: false,
      });
    }
    return out;
  };

  const makeJoints = (angVel: number): readonly JointKinematicState[] => {
    const out: JointKinematicState[] = [];
    for (let j = 0; j < jointCount; j++) {
      const angle = unwrappedAngles[j] ?? 0;
      out.push({
        jointIndex: j,
        positionOrAngle: angle,
        velocity: angVel,
        unwrappedAngle: angle,
      });
    }
    return out;
  };

  const makePower = (command: number, currentA: number, brake: number): PowerStateSnapshot => ({
    batteryRemainingJ,
    cumulativeEnergyJ,
    actuators: [
      {
        command,
        actualCurrentA: currentA,
        passiveBrake: brake,
      },
    ],
  });

  const makeContacts = (contactNow: boolean, latched: boolean): readonly ContactLatchState[] => [
    {
      latchedContact: latched,
      contactNow,
    },
  ];

  const advanceSubstep = (
    phase: SimulationPhase,
    outerTickIndex: number,
    subIndex: 0 | 1,
  ): SubstepOutcome => {
    const bodiesStart = makeBodies();

    let hasExternalContact = true;
    let touchedStepCollider = false;
    let numericalFailureReason: string | null = null;
    let vmErrorReason: string | null = null;
    let landingPreRelSpeedMps: number | null = null;
    let landingImpulseNs: number | null = null;
    let activeCommand = 0;
    let activeCurrentA = 0;
    let activeBrake = 1;
    let jointAngVel = 0;

    if (phase === 0) {
      // Phase 0: SETTLING
      currentVelX = 0;
      currentVelY = 0;
      currentVelZ = 0;
      if (scenario === 'settling-drift-failure') {
        // Drift 0.01m per substep -> well beyond 0.25m drift limit during settling
        const driftSpeed = 2.4;
        currentS += driftSpeed * SUBSTEP_DT;
        currentVelZ = -driftSpeed;
      }
      currentY = groundHeightAtS(currentS) + 0.35;
    } else {
      // Phase 1: COMPETITION
      if (scenario === 'numerical-failure' && outerTickIndex >= triggerTick && subIndex === 0) {
        numericalFailureReason = 'FIXTURE_SCRIPTED_NON_FINITE_SOLVER_STATE';
      }
      if (scenario === 'vm-error' && outerTickIndex >= triggerTick && subIndex === 0) {
        vmErrorReason = 'FIXTURE_SCRIPTED_VM_FAULT';
      }

      let speedMps = nominalSpeed;
      let targetX = 0;
      let targetY = groundHeightAtS(currentS) + 0.35;
      body1ExtraSpreadX = 0;

      switch (scenario) {
        case 'clean-finish':
        case 'slow-finish':
        case 'high-energy-finish':
        case 'multi-gate-single-tick':
        case 'max-scale-48-160-47': {
          currentS += speedMps * SUBSTEP_DT;
          targetY = groundHeightAtS(currentS) + 0.35;
          break;
        }
        case 'oob-lateral-intermittent': {
          currentS += speedMps * SUBSTEP_DT;
          targetX = isInIntermittentOob(outerTickIndex, false) ? 2.45 : 0;
          targetY = groundHeightAtS(currentS) + 0.35;
          break;
        }
        case 'oob-lateral-intermittent-safe': {
          currentS += speedMps * SUBSTEP_DT;
          targetX = isInIntermittentOob(outerTickIndex, true) ? 2.45 : 0;
          targetY = groundHeightAtS(currentS) + 0.35;
          break;
        }
        case 'oob-lateral-cumulative': {
          currentS += speedMps * SUBSTEP_DT;
          targetX = outerTickIndex >= 10 ? 2.45 : 0;
          targetY = groundHeightAtS(currentS) + 0.35;
          break;
        }
        case 'fall-below-y': {
          currentS += speedMps * SUBSTEP_DT;
          if (outerTickIndex >= triggerTick) {
            targetY = -2.5;
            hasExternalContact = false;
          } else {
            targetY = groundHeightAtS(currentS) + 0.35;
          }
          break;
        }
        case 'envelope-violation': {
          currentS += speedMps * SUBSTEP_DT;
          if (outerTickIndex >= triggerTick) {
            // Moves body 1 to +3.2m from body 0 => COM radius > 1.52m
            body1ExtraSpreadX = 3.2;
          }
          targetY = groundHeightAtS(currentS) + 0.35;
          break;
        }
        case 'reverse-gate-crossing': {
          // Cross forward past gate 0 (s=10..12), then reverse back behind gate 0 (s=8), then forward to goal
          if (outerTickIndex < 220) {
            currentS += speedMps * SUBSTEP_DT;
          } else if (outerTickIndex < 360) {
            speedMps = -speedMps;
            currentS += speedMps * SUBSTEP_DT;
          } else {
            currentS += speedMps * SUBSTEP_DT;
          }
          targetY = groundHeightAtS(currentS) + 0.35;
          break;
        }
        case 'jump-flyover-open':
        case 'jump-flyover-contact-step': {
          currentS += speedMps * SUBSTEP_DT;
          // Airborne jump arc across s in [14, 26]
          if (currentS >= 14.0 && currentS <= 26.0) {
            const u = (currentS - 14.0) / 12.0; // [0, 1]
            const arc = 4.0 * u * (1.0 - u); // parabolic arc peak 1.0 at u=0.5
            targetY = groundHeightAtS(currentS) + 0.35 + arc * 3.5;
            hasExternalContact = false;
          } else {
            const wasAirborne = currentY > groundHeightAtS(currentS) + 0.5;
            targetY = groundHeightAtS(currentS) + 0.35;
            if (wasAirborne) {
              landingPreRelSpeedMps = 4.2;
              landingImpulseNs = 75.0;
            }
          }
          touchedStepCollider = false;
          break;
        }
        case 'contact-step-touch': {
          currentS += speedMps * SUBSTEP_DT;
          targetY = groundHeightAtS(currentS) + 0.35;
          if (currentS >= 17.5 && currentS <= 22.5) {
            touchedStepCollider = true;
          }
          break;
        }
        case 'lab-endurance-shuttle': {
          if (batteryRemainingJ <= 0) {
            speedMps = 0;
          } else {
            const nextS = currentS + shuttleDir * speedMps * SUBSTEP_DT;
            if (nextS >= shuttleMaxS) {
              currentS = shuttleMaxS;
              shuttleDir = -1;
            } else if (nextS <= shuttleMinS) {
              currentS = shuttleMinS;
              shuttleDir = 1;
            } else {
              currentS = nextS;
            }
            speedMps = shuttleDir * speedMps;
          }
          targetY = groundHeightAtS(currentS) + 0.35;
          break;
        }
        case 'numerical-failure':
        case 'vm-error':
        case 'settling-drift-failure': {
          currentS += speedMps * SUBSTEP_DT;
          targetY = groundHeightAtS(currentS) + 0.35;
          break;
        }
      }

      currentVelX = (targetX - currentX) / SUBSTEP_DT;
      currentVelY = (targetY - currentY) / SUBSTEP_DT;
      currentVelZ = -speedMps;
      currentX = targetX;
      currentY = targetY;

      // Power & energy accounting (only while moving / powered)
      if (batteryRemainingJ > 0 && speedMps !== 0) {
        const dE = nominalPowerW * SUBSTEP_DT;
        const consumed = dE > batteryRemainingJ ? batteryRemainingJ : dE;
        batteryRemainingJ -= consumed;
        cumulativeEnergyJ += consumed;
        activeCommand = speedMps >= 0 ? 1.0 : -1.0;
        activeCurrentA = nominalPowerW / 24.0;
        activeBrake = 0;
      } else {
        activeCommand = 0;
        activeCurrentA = 0;
        activeBrake = 1;
      }

      // Advance continuous hinge angles monotonically
      jointAngVel = speedMps / 0.25;
      for (let j = 0; j < jointCount; j++) {
        unwrappedAngles[j] = (unwrappedAngles[j] ?? 0) + jointAngVel * SUBSTEP_DT;
      }
    }

    // Prevent runaway beyond goal + runout unless endurance
    if (scenario !== 'lab-endurance-shuttle' && currentS > goalSM + 2.0) {
      currentS = goalSM + 2.0;
    }

    const bodiesEnd = makeBodies();

    return {
      bodiesStart,
      bodiesEnd,
      jointsEnd: makeJoints(jointAngVel),
      powerEnd: makePower(activeCommand, activeCurrentA, activeBrake),
      vmTag4Payload: emptyVmPayload,
      contactsEnd: makeContacts(hasExternalContact, hasExternalContact),
      solverTrialCount: 1,
      contactAnomalies: 0,
      constraintAnomalies: 0,
      hasExternalContact,
      touchedStepCollider,
      landingPreRelSpeedMps,
      landingImpulseNs,
      numericalFailureReason,
      vmErrorReason,
    };
  };

  return {
    backendId: 'P3_TYPED_FIXTURE',
    isRealPhysics: false,
    engineHashHex,
    simCoreHashHex,
    colliders: specs.colliders,
    continuousJointIndices: specs.continuousJointIndices,
    massKg,
    costCr,
    getInitialBodies(): readonly BodyKinematicState[] {
      return makeBodies();
    },
    stepOuterTick(
      phase: SimulationPhase,
      outerTickIndex: number,
    ): readonly [SubstepOutcome, SubstepOutcome] {
      if (disposed) {
        throw new Error('P3_TYPED_FIXTURE adapter has been disposed');
      }
      const s0 = advanceSubstep(phase, outerTickIndex, 0);
      const s1 = advanceSubstep(phase, outerTickIndex, 1);
      return [s0, s1] as const;
    },
    getCheckpointDigest(): string | null {
      return null;
    },
    dispose(): void {
      disposed = true;
    },
  };
}

export { OUTER_DT, SUBSTEP_DT };
