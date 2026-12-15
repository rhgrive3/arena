import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { validateAndAssembleMachine, type MachineIR } from '@forge-arena/assembly';
import { GEAR_UNITS, MOTORS } from '@forge-arena/catalog';
import {
  mat3FrobeniusDiff,
  mat3FrobeniusNorm,
  quatMultiply,
  quatRotateVec3,
  reconstructInertiaTensor,
  vec3Add,
  vec3Norm,
  vec3Sub,
  type Quat,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';
import { RapierPhysicsAdapter, type ActiveContactInfo, type BodyState, type JointState, type PhysicsAdapter } from '@forge-arena/physics-rapier';
import type { SensorKind } from '@forge-arena/protocol';
import {
  BEARING_RESISTANCE_MAX_NM,
  ContactAndAirtimeTracker,
  SIM_SUBSTEP_DT,
  SPAWN_GROUND_CLEARANCE_M,
  applyPassiveBrakesAndBearingResistance,
  applySliderSpringDamperForces,
  computeMechanicalAndSpringEnergy,
  computePassiveBrakeMaxTorqueNm,
  createFlatAsphaltEnvironment,
  loadEnvironmentIntoAdapter,
  mapMachineIrToAdapter,
  sampleSensorsToFixedPoint,
  type MappedActuatorInfo,
  type MappedBodyInfo,
  type MappedColliderInfo,
  type MappedJointInfo,
  type MappedMachine,
  type MappedPartInfo,
  type MappedSensorInfo,
  type PassiveBrakeCommandLike,
} from '@forge-arena/sim-core';

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../..',
);
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures/machines');
const ORACLE_PATH = path.join(REPO_ROOT, 'docs/p2/python-p2-reference.json');

const VALID_P1_FIXTURES = [
  'reference-rover.json',
  'walker-4leg.json',
  'transformer-s1.json',
  'gait-12joint-vm.json',
  'boundary-valid.json',
  'max-scale-128.json',
] as const;

interface SensorKinematicsOutput {
  p_world: [number, number, number];
  bodyLinearVelocity_raw: [number, number, number];
  bodyLinearVelocity_vm: [number, number, number];
  bodyAngularVelocity_raw: [number, number, number];
  bodyAngularVelocity_vm: [number, number, number];
  bodyUpXYZ_raw: [number, number, number];
  bodyUpXYZ_vm: [number, number, number];
  bodyUpDot_raw: number;
  bodyUpDot_vm: number;
  bodyForwardXYZ_raw: [number, number, number];
  bodyForwardXYZ_vm: [number, number, number];
  horizNorm: number;
  headingValid: number;
  headingError_raw: number;
  headingError_quantized: {
    wrapped_rad: number;
    mrad: number;
    quantized_rad: number;
    vm_fixed: number;
  };
  lateralError_raw: number;
  lateralError_vm: number;
}

interface OracleP2Subset {
  sec6_2_5_and_6_3_brake_spring: {
    passive_brake: {
      sku: 'M400';
      ratio: 10;
      eta: number;
      brake_cmd: number;
      tau_brake_max_Nm: number;
      I_rotor_kgm2: number;
      hill_hold_test: { tau_ext_Nm: number; holds: boolean; alpha_rad_s2: number };
      slip_test: { tau_ext_Nm: number; slips: boolean; net_torque_Nm: number; alpha_rad_s2: number };
      zero_crossing_non_reversal: {
        w0_rad_s: number;
        t_stop_analytic_s: number;
        stop_substep_240Hz: number;
        min_w_rad_s: number;
        final_w_rad_s: number;
        ke_initial_J: number;
        dissipated_J: number;
      };
    };
    spring_damper: {
      k_N_per_m: number;
      c_Ns_per_m: number;
      m_kg: number;
      x0_m: number;
      v0_mps: number;
      E_mech_0_J: number;
      E_mech_end_euler240_J: number;
      x_end_euler240_m: number;
      v_end_euler240_mps: number;
    };
  };
  sec3_2_sensor_kinematics: {
    general_3d_pose: {
      inputs: {
        c: [number, number, number];
        q_body: [number, number, number, number];
        v_c: [number, number, number];
        omega: [number, number, number];
        p_local: [number, number, number];
        q_local: [number, number, number, number];
        centerline_x: number;
      };
      outputs: SensorKinematicsOutput;
    };
    heading_pi_clamp: {
      pose_180deg_Y: SensorKinematicsOutput;
    };
    heading_singularity: {
      exact_pitch_90deg: SensorKinematicsOutput;
      horizNorm_5e5_invalid: SensorKinematicsOutput;
      horizNorm_2e4_valid: SensorKinematicsOutput;
    };
  };
}

const oracle: OracleP2Subset = JSON.parse(
  fs.readFileSync(ORACLE_PATH, 'utf8'),
) as OracleP2Subset;

function assembleFixture(filename: string): MachineIR {
  const raw = fs.readFileSync(path.join(FIXTURES_DIR, filename), 'utf8');
  const res = validateAndAssembleMachine(raw);
  if (!res.ok) {
    throw new Error(
      `Fixture ${filename} failed assembly: ${JSON.stringify(res.errors.slice(0, 3))}`,
    );
  }
  return res.ir;
}

function computeLiveLowestColliderY(adapter: PhysicsAdapter, ir: MachineIR): number {
  let lowestY = Number.POSITIVE_INFINITY;
  for (const body of ir.bodies) {
    const state = adapter.getBodyState(body.bodyId);
    for (const col of body.colliders) {
      const worldCenter = vec3Add(
        state.translation,
        quatRotateVec3(state.rotation, col.localPosition),
      );
      const worldRot = quatMultiply(state.rotation, col.localRotation);
      let colMinY: number;
      if (col.shape.kind === 'box') {
        const hx = col.shape.size[0] / 2;
        const hy = col.shape.size[1] / 2;
        const hz = col.shape.size[2] / 2;
        colMinY = Number.POSITIVE_INFINITY;
        for (let sx = -1; sx <= 1; sx += 2) {
          for (let sy = -1; sy <= 1; sy += 2) {
            for (let sz = -1; sz <= 1; sz += 2) {
              const corner = quatRotateVec3(worldRot, [sx * hx, sy * hy, sz * hz]);
              const y = worldCenter[1] + corner[1];
              if (y < colMinY) colMinY = y;
            }
          }
        }
      } else {
        const axis = quatRotateVec3(worldRot, [1, 0, 0]);
        const halfLen = col.shape.length / 2;
        const axisY = axis[1];
        const radialY = col.shape.radius * Math.sqrt(Math.max(0, 1 - axisY * axisY));
        colMinY = worldCenter[1] - (Math.abs(axisY) * halfLen + radialY);
      }
      if (colMinY < lowestY) {
        lowestY = colMinY;
      }
    }
  }
  return lowestY;
}

describe('P2 IR Mapping, Passive Elements & All 22 Sensors', () => {
  describe('IR Mapping on all 6 valid P1 fixtures', () => {
    for (const fixtureFile of VALID_P1_FIXTURES) {
      it(`maps ${fixtureFile} with exact 5 mm spawn clearance, COM XZ, and PH02/PH03 mass/inertia readback`, () => {
        const ir = assembleFixture(fixtureFile);
        const env = createFlatAsphaltEnvironment({
          groundY: 0.25,
          spawnComXZ: [0.35, -1.75],
        });
        const adapter = new RapierPhysicsAdapter({
          gravity: [0, -9.80665, 0],
          substepDt: SIM_SUBSTEP_DT,
        });

        try {
          const envColliderIds = loadEnvironmentIntoAdapter(adapter, env);
          const mapped = mapMachineIrToAdapter(adapter, ir, env, { envColliderIds });

          // 1. Spawn clearance: 5 mm ± 1e-4 m above groundY
          const liveLowestY = computeLiveLowestColliderY(adapter, ir);
          const clearanceM = liveLowestY - env.groundY;
          expect(Math.abs(clearanceM - SPAWN_GROUND_CLEARANCE_M)).toBeLessThanOrEqual(1e-4);

          // 2. Machine total COM XZ matches env.spawnComXZ
          let totalMass = 0;
          let comX = 0;
          let comZ = 0;

          // 3. PH02/PH03 mass, COM, and inertia tensor readback from Rapier
          for (const irBody of ir.bodies) {
            const rb = adapter.getBodyState(irBody.bodyId);

            // Mass relative error <= 1e-5
            const massRelErr = Math.abs(rb.mass - irBody.massKg) / irBody.massKg;
            expect(massRelErr, `${fixtureFile}:${irBody.bodyId} massRelErr`).toBeLessThanOrEqual(
              1e-5,
            );

            // Local COM must be [0, 0, 0] (body origin == COM)
            const localComErr = vec3Norm(rb.localCom);
            expect(localComErr, `${fixtureFile}:${irBody.bodyId} localComErr`).toBeLessThanOrEqual(
              1e-5,
            );

            // World COM must match irBody.centerOfMass + spawnOffset
            const expectedWorldCom: Vec3 = [
              irBody.centerOfMass[0] + mapped.spawnOffset[0],
              irBody.centerOfMass[1] + mapped.spawnOffset[1],
              irBody.centerOfMass[2] + mapped.spawnOffset[2],
            ];
            expect(vec3Norm(vec3Sub(rb.worldCom, expectedWorldCom))).toBeLessThanOrEqual(1e-5);

            // Reconstructed inertia tensor Frobenius relative error <= 1e-5
            const expectedTensor = reconstructInertiaTensor(
              irBody.principalInertia,
              irBody.principalAxesQuat,
            );
            const actualTensor = reconstructInertiaTensor(rb.principalInertia, rb.inertiaFrame);
            const frobRelErr =
              mat3FrobeniusDiff(actualTensor, expectedTensor) / mat3FrobeniusNorm(expectedTensor);
            expect(
              frobRelErr,
              `${fixtureFile}:${irBody.bodyId} readbackFrobRelErr`,
            ).toBeLessThanOrEqual(1e-5);

            totalMass += rb.mass;
            comX += rb.mass * rb.worldCom[0];
            comZ += rb.mass * rb.worldCom[2];
          }

          comX /= totalMass;
          comZ /= totalMass;
          expect(Math.abs(comX - env.spawnComXZ[0])).toBeLessThanOrEqual(1e-5);
          expect(Math.abs(comZ - env.spawnComXZ[1])).toBeLessThanOrEqual(1e-5);

          // Mapped counts match IR
          expect(mapped.bodies.length).toBe(ir.bodies.length);
          expect(mapped.joints.length).toBe(ir.movableJoints.length);
          expect(mapped.actuators.length).toBe(ir.actuators.length);
          expect(mapped.sensors.length).toBe(ir.sensors.length);
        } finally {
          adapter.dispose();
        }
      });
    }

    it('registers S1 slider zeroOffsetM and all excluded collider pairs on transformer-s1.json', () => {
      const ir = assembleFixture('transformer-s1.json');
      const env = createFlatAsphaltEnvironment();
      const realAdapter = new RapierPhysicsAdapter({
        gravity: [0, -9.80665, 0],
        substepDt: SIM_SUBSTEP_DT,
      });

      const recordedExcludedPairs: Array<[string, string, boolean]> = [];
      const proxyAdapter: PhysicsAdapter = new Proxy(realAdapter, {
        get(target, prop, receiver) {
          if (prop === 'setExcludedColliderPair') {
            return (a: string, b: string, excluded = true) => {
              recordedExcludedPairs.push([a, b, excluded]);
              return target.setExcludedColliderPair(a, b, excluded);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      try {
        const envColliderIds = loadEnvironmentIntoAdapter(proxyAdapter, env);
        const mapped = mapMachineIrToAdapter(proxyAdapter, ir, env, { envColliderIds });

        const sliderJoints = mapped.joints.filter((j) => j.kind === 'slider');
        expect(sliderJoints.length).toBeGreaterThan(0);

        for (const sj of sliderJoints) {
          const irJoint = ir.movableJoints.find((j) => j.jointId === sj.jointId)!;
          const expectedZeroOffset = irJoint.s1?.initialSeparationM ?? 0.3;
          expect(sj.zeroOffsetM).toBeCloseTo(expectedZeroOffset, 9);
          expect(sj.zeroOffsetM).toBeGreaterThan(0);

          // At initial spawn pose, slider joint displacement around zeroOffsetM is ~0
          const js = realAdapter.getJointState(sj.jointId);
          expect(Math.abs(js.position)).toBeLessThanOrEqual(1e-4);
        }

        // Every explicit excludedColliderPair in MachineIR must be registered via PhysicsHooks
        expect(ir.excludedColliderPairs.length).toBeGreaterThan(0);
        expect(recordedExcludedPairs.length).toBe(ir.excludedColliderPairs.length);
        for (let i = 0; i < ir.excludedColliderPairs.length; i++) {
          const irPair = ir.excludedColliderPairs[i]!;
          const rec = recordedExcludedPairs[i]!;
          expect(rec[0]).toBe(irPair.colliderA);
          expect(rec[1]).toBe(irPair.colliderB);
          expect(rec[2]).toBe(true);
        }
      } finally {
        realAdapter.dispose();
      }
    });
  });

  describe('PH11: Passive brake (hill-hold, slip, zero-crossing non-reversal, bearing coexistence)', () => {
    function buildSingleRotorHarness(I_rotor: number, initialAngVelX = 0) {
      const adapter = new RapierPhysicsAdapter({
        gravity: [0, 0, 0],
        substepDt: SIM_SUBSTEP_DT,
      });

      adapter.createBody({
        id: 'stator',
        type: 'fixed',
        translation: [0, 0, 0],
        rotation: [0, 0, 0, 1],
      });
      adapter.createBody({
        id: 'rotor',
        type: 'dynamic',
        translation: [0, 0, 0],
        rotation: [0, 0, 0, 1],
        linvel: [0, 0, 0],
        angvel: [initialAngVelX, 0, 0],
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
        explicitMassProperties: {
          mass: 1.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [I_rotor, I_rotor, I_rotor],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createJoint({
        id: 'jRotor',
        kind: 'revolute',
        bodyA: 'stator',
        bodyB: 'rotor',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limits: null,
        contactsEnabled: false,
      });

      const motorSpec = MOTORS.M400;
      const gearSpec = GEAR_UNITS[10];
      const actuator: MappedActuatorInfo = {
        actuatorIndex: 0,
        actuatorId: 'act0',
        jointIndex: 0,
        jointId: 'jRotor',
        motorPartId: 'mot0',
        bodyA: 'stator',
        bodyB: 'rotor',
        sku: 'M400',
        ratio: 10,
        ratedPowerW: motorSpec.ratedPowerW,
        maxTorqueNm: motorSpec.maxTorqueNm,
        resistanceOhm: motorSpec.resistanceOhm,
        ktNmPerA: motorSpec.kt,
        keVsPerRad: motorSpec.ke,
        gearEfficiency: gearSpec.efficiency,
      };

      const jointInfo: MappedJointInfo = {
        jointIndex: 0,
        jointId: 'jRotor',
        kind: 'hinge',
        bodyIndexA: 0,
        bodyIndexB: 1,
        bodyA: 'stator',
        bodyB: 'rotor',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
        isContinuousHinge: true,
        spring: null,
        zeroOffsetM: 0,
      };

      const bodyRotor: MappedBodyInfo = {
        bodyIndex: 0,
        bodyId: 'rotor',
        isRoot: true,
        massKg: 1.0,
        partIds: ['rotorPart'],
      };

      const mapped = {
        ir: {} as MachineIR,
        spawnOffset: [0, 0, 0] as ReadonlyVec3,
        initialCom: [0, 0, 0] as ReadonlyVec3,
        bodies: [bodyRotor],
        bodyById: new Map([[bodyRotor.bodyId, bodyRotor]]),
        parts: [],
        partById: new Map(),
        colliders: [],
        colliderById: new Map(),
        machineColliderIdSet: new Set<string>(),
        environmentColliderIdSet: new Set<string>(),
        joints: [jointInfo],
        jointById: new Map([[jointInfo.jointId, jointInfo]]),
        continuousHingeJointIndices: [0],
        actuators: [actuator],
        actuatorById: new Map([[actuator.actuatorId, actuator]]),
        actuatorByJointId: new Map([[actuator.jointId, actuator]]),
        sensors: [],
        hasBattery: true,
        batteryCapacityJ: 108_000,
        batteryMaxDischargeW: 1000,
        hasComputer: true,
      } satisfies MappedMachine;

      return { adapter, mapped, actuator };
    }

    it('holds below b*g*tauMax*eta, slips above cap, and prevents zero-crossing reversal with non-increasing KE', () => {
      const pbOracle = oracle.sec6_2_5_and_6_3_brake_spring.passive_brake;

      // 1. Hill-hold below cap: tau_ext = 5.0 < 6.96 N·m
      {
        const { adapter, mapped, actuator } = buildSingleRotorHarness(pbOracle.I_rotor_kgm2, 0);
        try {
          const tauBrakeMax = computePassiveBrakeMaxTorqueNm(actuator, pbOracle.brake_cmd);
          expect(Math.abs(tauBrakeMax - pbOracle.tau_brake_max_Nm)).toBeLessThan(1e-12);

          const cmds = new Map<string, PassiveBrakeCommandLike>([
            ['act0', { mode: 'brake', brake: pbOracle.brake_cmd }],
          ]);
          applyPassiveBrakesAndBearingResistance(adapter, mapped, cmds, true, 0);

          for (let s = 0; s < 48; s++) {
            adapter.clearForcesAndTorques();
            adapter.addTorque('rotor', [pbOracle.hill_hold_test.tau_ext_Nm, 0, 0]);
            adapter.stepSubstep();
          }

          const js = adapter.getJointState('jRotor');
          expect(Math.abs(js.velocity)).toBeLessThan(1e-3);
          expect(Math.abs(js.position)).toBeLessThan(1e-3);
        } finally {
          adapter.dispose();
        }
      }

      // 2. Slip above cap: tau_ext = 10.0 > 6.96 N·m
      {
        const { adapter, mapped } = buildSingleRotorHarness(pbOracle.I_rotor_kgm2, 0);
        try {
          const cmds = new Map<string, PassiveBrakeCommandLike>([
            ['act0', { mode: 'brake', brake: pbOracle.brake_cmd }],
          ]);
          applyPassiveBrakesAndBearingResistance(adapter, mapped, cmds, true, 0);

          const steps = 24;
          for (let s = 0; s < steps; s++) {
            adapter.clearForcesAndTorques();
            adapter.addTorque('rotor', [pbOracle.slip_test.tau_ext_Nm, 0, 0]);
            adapter.stepSubstep();
          }

          const js = adapter.getJointState('jRotor');
          const expectedOmega = pbOracle.slip_test.alpha_rad_s2 * (steps * SIM_SUBSTEP_DT);
          expect(js.velocity).toBeGreaterThan(0);
          expect(Math.abs(js.velocity - expectedOmega) / expectedOmega).toBeLessThan(0.05);
        } finally {
          adapter.dispose();
        }
      }

      // 3. Zero-crossing non-reversal: w0 = 10 rad/s, KE strictly non-increasing, no reverse acceleration
      {
        const zc = pbOracle.zero_crossing_non_reversal;
        const { adapter, mapped } = buildSingleRotorHarness(pbOracle.I_rotor_kgm2, zc.w0_rad_s);
        try {
          const cmds = new Map<string, PassiveBrakeCommandLike>([
            ['act0', { mode: 'brake', brake: pbOracle.brake_cmd }],
          ]);
          applyPassiveBrakesAndBearingResistance(adapter, mapped, cmds, true, 0);

          let prevKe = computeMechanicalAndSpringEnergy(adapter, mapped, 0).kineticEnergyJ;
          expect(Math.abs(prevKe - zc.ke_initial_J)).toBeLessThan(1e-6);

          let minW = Number.POSITIVE_INFINITY;
          for (let s = 1; s <= 60; s++) {
            adapter.clearForcesAndTorques();
            adapter.stepSubstep();
            const js = adapter.getJointState('jRotor');
            const ke = computeMechanicalAndSpringEnergy(adapter, mapped, 0).kineticEnergyJ;

            if (js.velocity < minW) minW = js.velocity;
            expect(js.velocity).toBeGreaterThanOrEqual(-1e-4);
            expect(ke).toBeLessThanOrEqual(prevKe + 1e-8);
            prevKe = ke;
          }

          const finalJs = adapter.getJointState('jRotor');
          expect(minW).toBeGreaterThanOrEqual(-1e-4);
          expect(Math.abs(finalJs.velocity)).toBeLessThan(1e-4);
          expect(prevKe).toBeLessThan(1e-6);
        } finally {
          adapter.dispose();
        }
      }
    });

    it('coexists with 0.01 N·m bearing resistance in neutral/power-off modes and rejects > 0.01 N·m', () => {
      const { adapter, mapped } = buildSingleRotorHarness(0.05, 1.0);
      try {
        const neutralCmds = new Map<string, PassiveBrakeCommandLike>([
          ['act0', { mode: 'neutral', brake: 0 }],
        ]);

        // Rejects bearing > 0.01 N·m
        expect(() =>
          applyPassiveBrakesAndBearingResistance(
            adapter,
            mapped,
            neutralCmds,
            true,
            BEARING_RESISTANCE_MAX_NM + 0.001,
          ),
        ).toThrow(RangeError);

        // Apply default 0.01 N·m bearing resistance in neutral mode
        applyPassiveBrakesAndBearingResistance(
          adapter,
          mapped,
          neutralCmds,
          true,
          BEARING_RESISTANCE_MAX_NM,
        );

        let prevKe = computeMechanicalAndSpringEnergy(adapter, mapped, 0).kineticEnergyJ;
        const wStart = adapter.getJointState('jRotor').velocity;
        for (let s = 0; s < 120; s++) {
          adapter.clearForcesAndTorques();
          adapter.stepSubstep();
          const ke = computeMechanicalAndSpringEnergy(adapter, mapped, 0).kineticEnergyJ;
          expect(ke).toBeLessThanOrEqual(prevKe + 1e-8);
          prevKe = ke;
        }
        const wAfter = adapter.getJointState('jRotor').velocity;
        // Deceleration = 0.01 / 0.05 = 0.2 rad/s^2 over 0.5 s => deltaW ≈ -0.1 rad/s
        expect(wAfter).toBeLessThan(wStart - 0.05);
        expect(wAfter).toBeGreaterThan(0);

        // Power-off with active brake command must fall back to bearing resistance (not full 6.96 N·m brake)
        const brakeCmds = new Map<string, PassiveBrakeCommandLike>([
          ['act0', { mode: 'brake', brake: 1.0 }],
        ]);
        applyPassiveBrakesAndBearingResistance(
          adapter,
          mapped,
          brakeCmds,
          false,
          BEARING_RESISTANCE_MAX_NM,
        );
        const wBeforePowerOff = adapter.getJointState('jRotor').velocity;
        for (let s = 0; s < 12; s++) {
          adapter.clearForcesAndTorques();
          adapter.stepSubstep();
        }
        const wAfterPowerOff = adapter.getJointState('jRotor').velocity;
        // Should only drop by ~0.01 rad/s (bearing), NOT stop immediately as full 13.92 N·m brake would
        expect(wAfterPowerOff).toBeGreaterThan(wBeforePowerOff - 0.05);
        expect(wAfterPowerOff).toBeLessThan(wBeforePowerOff);
      } finally {
        adapter.dispose();
      }
    });
  });

  describe('PH11/PH21: Slider spring-damper damped oscillation & energy decay', () => {
    it('damps standalone k=1200, c=30 slider spring with strictly non-increasing mechanical+spring energy', () => {
      const sd = oracle.sec6_2_5_and_6_3_brake_spring.spring_damper;
      const adapter = new RapierPhysicsAdapter({
        gravity: [0, 0, 0],
        substepDt: SIM_SUBSTEP_DT,
      });

      try {
        adapter.createBody({
          id: 'base',
          type: 'fixed',
          translation: [0, 0, 0],
          rotation: [0, 0, 0, 1],
        });
        adapter.createBody({
          id: 'sliderMass',
          type: 'dynamic',
          translation: [sd.x0_m, 0, 0],
          rotation: [0, 0, 0, 1],
          linvel: [sd.v0_mps, 0, 0],
          angvel: [0, 0, 0],
          canSleep: false,
          linearDamping: 0,
          angularDamping: 0,
          explicitMassProperties: {
            mass: sd.m_kg,
            centerOfMass: [0, 0, 0],
            principalAngularInertia: [0.01, 0.01, 0.01],
            angularInertiaLocalFrame: [0, 0, 0, 1],
          },
        });
        adapter.createJoint({
          id: 'jSlider',
          kind: 'prismatic',
          bodyA: 'base',
          bodyB: 'sliderMass',
          anchorA: [0, 0, 0],
          anchorB: [0, 0, 0],
          axis: [1, 0, 0],
          zeroOffsetM: 0,
          limits: [-0.2, 0.2],
          contactsEnabled: false,
        });

        const bodyInfo: MappedBodyInfo = {
          bodyIndex: 0,
          bodyId: 'sliderMass',
          isRoot: true,
          massKg: sd.m_kg,
          partIds: ['p0'],
        };
        const jointInfo: MappedJointInfo = {
          jointIndex: 0,
          jointId: 'jSlider',
          kind: 'slider',
          bodyIndexA: 0,
          bodyIndexB: 0,
          bodyA: 'base',
          bodyB: 'sliderMass',
          anchorA: [0, 0, 0],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
          axisB: [1, 0, 0],
          limit: [-0.2, 0.2],
          isContinuousHinge: false,
          spring: { k: sd.k_N_per_m, c: sd.c_Ns_per_m, rest: 0 },
          zeroOffsetM: 0,
        };
        const mapped = {
          ir: {} as MachineIR,
          spawnOffset: [0, 0, 0] as ReadonlyVec3,
          initialCom: [0, 0, 0] as ReadonlyVec3,
          bodies: [bodyInfo],
          bodyById: new Map([[bodyInfo.bodyId, bodyInfo]]),
          parts: [],
          partById: new Map(),
          colliders: [],
          colliderById: new Map(),
          machineColliderIdSet: new Set<string>(),
          environmentColliderIdSet: new Set<string>(),
          joints: [jointInfo],
          jointById: new Map([[jointInfo.jointId, jointInfo]]),
          continuousHingeJointIndices: [],
          actuators: [],
          actuatorById: new Map(),
          actuatorByJointId: new Map(),
          sensors: [],
          hasBattery: false,
          batteryCapacityJ: 0,
          batteryMaxDischargeW: 0,
          hasComputer: false,
        } satisfies MappedMachine;

        const e0 = computeMechanicalAndSpringEnergy(adapter, mapped, 0).totalMechanicalEnergyJ;
        expect(Math.abs(e0 - sd.E_mech_0_J)).toBeLessThan(1e-6);

        let prevE = e0;
        let sawNegativePosition = false;
        const totalSubsteps = 120; // 0.5 s at 240 Hz

        for (let s = 1; s <= totalSubsteps; s++) {
          adapter.clearForcesAndTorques();
          applySliderSpringDamperForces(adapter, mapped);
          adapter.stepSubstep();

          const js = adapter.getJointState('jSlider');
          if (js.position < -0.005) {
            sawNegativePosition = true;
          }
          const e = computeMechanicalAndSpringEnergy(adapter, mapped, 0).totalMechanicalEnergyJ;
          expect(e).toBeLessThanOrEqual(e0 + 1e-4);
          expect(e).toBeLessThanOrEqual(prevE + 1e-4);
          prevE = e;
        }

        // Underdamped oscillation crossed equilibrium and decayed close to rest
        expect(sawNegativePosition).toBe(true);
        expect(prevE).toBeLessThan(0.01);
      } finally {
        adapter.dispose();
      }
    });
  });

  describe('PH22: All 22 sensor kinds, kinematics oracle, 4-tick contact latch & non-finite guard', () => {
    const ALL_22_SENSOR_KINDS: readonly SensorKind[] = [
      'jointPosition',
      'jointVelocity',
      'bodyLinearVelocityX',
      'bodyLinearVelocityY',
      'bodyLinearVelocityZ',
      'bodyAngularVelocityX',
      'bodyAngularVelocityY',
      'bodyAngularVelocityZ',
      'bodyUpDot',
      'bodyUpX',
      'bodyUpY',
      'bodyUpZ',
      'bodyForwardX',
      'bodyForwardY',
      'bodyForwardZ',
      'headingError',
      'headingValid',
      'lateralError',
      'batterySoc',
      'contact',
      'contactNow',
      'motorCurrent',
    ];

    function createSyntheticSensorFixture(opts: {
      bodyState: BodyState;
      jointState: JointState;
      partLocalPosition: ReadonlyVec3;
      partLocalRotation: Quat;
      isContinuousJoint?: boolean;
    }): { adapter: PhysicsAdapter; mapped: MappedMachine } {
      const partA: MappedPartInfo = {
        partId: 'partA',
        partKind: 'box',
        bodyIndex: 0,
        bodyId: 'body0',
        localPosition: opts.partLocalPosition,
        localRotation: opts.partLocalRotation,
        colliderIds: ['colA'],
      };
      const partB: MappedPartInfo = {
        partId: 'partB',
        partKind: 'box',
        bodyIndex: 0,
        bodyId: 'body0',
        localPosition: [0, 0.2, 0],
        localRotation: [0, 0, 0, 1],
        colliderIds: ['colB'],
      };
      const colA: MappedColliderInfo = {
        colliderIndex: 0,
        colliderId: 'colA',
        bodyIndex: 0,
        bodyId: 'body0',
        partId: 'partA',
        ownerKind: 'part',
        contactMaterial: 'rubber',
      };
      const colB: MappedColliderInfo = {
        colliderIndex: 1,
        colliderId: 'colB',
        bodyIndex: 0,
        bodyId: 'body0',
        partId: 'partB',
        ownerKind: 'part',
        contactMaterial: 'metal',
      };
      const body0: MappedBodyInfo = {
        bodyIndex: 0,
        bodyId: 'body0',
        isRoot: true,
        massKg: 2.0,
        partIds: ['partA', 'partB'],
      };
      const sensors: MappedSensorInfo[] = ALL_22_SENSOR_KINDS.map((kind, idx) => ({
        sensorIndex: idx,
        sensorId: `s_${kind}`,
        kind,
        targetId:
          kind === 'jointPosition' || kind === 'jointVelocity'
            ? 'j0'
            : kind === 'motorCurrent'
              ? 'act0'
              : kind === 'batterySoc'
                ? 'batt0'
                : 'partA',
        partId:
          kind === 'jointPosition' ||
          kind === 'jointVelocity' ||
          kind === 'motorCurrent' ||
          kind === 'batterySoc'
            ? undefined
            : 'partA',
        jointId: kind === 'jointPosition' || kind === 'jointVelocity' ? 'j0' : undefined,
        actuatorId: kind === 'motorCurrent' ? 'act0' : undefined,
        isContinuousJoint:
          (kind === 'jointPosition' || kind === 'jointVelocity') &&
          Boolean(opts.isContinuousJoint),
      }));
      // Add contact & contactNow sensors on merged sibling partB to verify non-propagation
      sensors.push(
        {
          sensorIndex: sensors.length,
          sensorId: 's_partB_contact',
          kind: 'contact',
          targetId: 'partB',
          partId: 'partB',
          isContinuousJoint: false,
        },
        {
          sensorIndex: sensors.length + 1,
          sensorId: 's_partB_contactNow',
          kind: 'contactNow',
          targetId: 'partB',
          partId: 'partB',
          isContinuousJoint: false,
        },
      );

      const mapped: MappedMachine = {
        ir: {} as MachineIR,
        spawnOffset: [0, 0, 0],
        initialCom: [0, 0, 0],
        bodies: [body0],
        bodyById: new Map([[body0.bodyId, body0]]),
        parts: [partA, partB],
        partById: new Map([
          [partA.partId, partA],
          [partB.partId, partB],
        ]),
        colliders: [colA, colB],
        colliderById: new Map([
          [colA.colliderId, colA],
          [colB.colliderId, colB],
        ]),
        machineColliderIdSet: new Set(['colA', 'colB']),
        environmentColliderIdSet: new Set(['env_ground']),
        joints: [],
        jointById: new Map(),
        continuousHingeJointIndices: [],
        actuators: [],
        actuatorById: new Map(),
        actuatorByJointId: new Map(),
        sensors,
        hasBattery: true,
        batteryCapacityJ: 108_000,
        batteryMaxDischargeW: 1000,
        hasComputer: true,
      };

      const adapter = {
        getBodyState: () => opts.bodyState,
        getJointState: () => opts.jointState,
      } as unknown as PhysicsAdapter;

      return { adapter, mapped };
    }

    function makeBodyState(
      worldCom: [number, number, number],
      rotation: [number, number, number, number],
      linvel: [number, number, number] = [0, 0, 0],
      angvel: [number, number, number] = [0, 0, 0],
    ): BodyState {
      return {
        translation: [...worldCom],
        rotation: [...rotation],
        linvel: [...linvel],
        angvel: [...angvel],
        worldCom: [...worldCom],
        localCom: [0, 0, 0],
        mass: 2.0,
        principalInertia: [0.1, 0.1, 0.1],
        inertiaFrame: [0, 0, 0, 1],
        isSleeping: false,
      };
    }

    const defaultJointState: JointState = {
      id: 'j0',
      kind: 'revolute',
      position: 1.23456,
      velocity: -4.56789,
      worldAnchorA: [0, 0, 0],
      worldAnchorB: [0, 0, 0],
      worldAxis: [1, 0, 0],
      anchorError: 0,
    };

    it('matches Python oracle for general 3D pose across all 22 sensor kinds (raw <= 1e-12, quantized <= 1e-4)', () => {
      const gp = oracle.sec3_2_sensor_kinematics.general_3d_pose;
      const { adapter, mapped } = createSyntheticSensorFixture({
        bodyState: makeBodyState(gp.inputs.c, gp.inputs.q_body, gp.inputs.v_c, gp.inputs.omega),
        jointState: defaultJointState,
        partLocalPosition: gp.inputs.p_local,
        partLocalRotation: gp.inputs.q_local,
        isContinuousJoint: false,
      });

      const tracker = new ContactAndAirtimeTracker(mapped);
      const sampled = sampleSensorsToFixedPoint({
        adapter,
        mapped,
        contactSnapshot: tracker.getSnapshot(),
        batterySoc: 0.7654,
        actuatorCurrentsA: new Map([['act0', 12.345]]),
        centerlineX: gp.inputs.centerline_x,
      });

      // Verify all 22 sensor kinds were produced
      for (const kind of ALL_22_SENSOR_KINDS) {
        expect(sampled.rawValues.has(`s_${kind}`)).toBe(true);
        expect(sampled.fixedValues.has(`s_${kind}`)).toBe(true);
      }

      const out = gp.outputs;
      // Linear velocity
      expect(
        Math.abs(sampled.rawValues.get('s_bodyLinearVelocityX')! - out.bodyLinearVelocity_raw[0]),
      ).toBeLessThan(1e-12);
      expect(
        Math.abs(sampled.rawValues.get('s_bodyLinearVelocityY')! - out.bodyLinearVelocity_raw[1]),
      ).toBeLessThan(1e-12);
      expect(
        Math.abs(sampled.rawValues.get('s_bodyLinearVelocityZ')! - out.bodyLinearVelocity_raw[2]),
      ).toBeLessThan(1e-12);
      expect(sampled.fixedValues.get('s_bodyLinearVelocityX')).toBe(
        BigInt(out.bodyLinearVelocity_vm[0]),
      );
      expect(sampled.fixedValues.get('s_bodyLinearVelocityY')).toBe(
        BigInt(out.bodyLinearVelocity_vm[1]),
      );
      expect(sampled.fixedValues.get('s_bodyLinearVelocityZ')).toBe(
        BigInt(out.bodyLinearVelocity_vm[2]),
      );

      // Angular velocity
      expect(
        Math.abs(sampled.rawValues.get('s_bodyAngularVelocityX')! - out.bodyAngularVelocity_raw[0]),
      ).toBeLessThan(1e-12);
      expect(
        Math.abs(sampled.rawValues.get('s_bodyAngularVelocityY')! - out.bodyAngularVelocity_raw[1]),
      ).toBeLessThan(1e-12);
      expect(
        Math.abs(sampled.rawValues.get('s_bodyAngularVelocityZ')! - out.bodyAngularVelocity_raw[2]),
      ).toBeLessThan(1e-12);
      expect(sampled.fixedValues.get('s_bodyAngularVelocityX')).toBe(
        BigInt(out.bodyAngularVelocity_vm[0]),
      );
      expect(sampled.fixedValues.get('s_bodyAngularVelocityY')).toBe(
        BigInt(out.bodyAngularVelocity_vm[1]),
      );
      expect(sampled.fixedValues.get('s_bodyAngularVelocityZ')).toBe(
        BigInt(out.bodyAngularVelocity_vm[2]),
      );

      // bodyUpDot & bodyUpX/Y/Z
      expect(Math.abs(sampled.rawValues.get('s_bodyUpDot')! - out.bodyUpDot_raw)).toBeLessThan(
        1e-12,
      );
      expect(sampled.fixedValues.get('s_bodyUpDot')).toBe(BigInt(out.bodyUpDot_vm));
      expect(Math.abs(sampled.rawValues.get('s_bodyUpX')! - out.bodyUpXYZ_raw[0])).toBeLessThan(
        1e-12,
      );
      expect(Math.abs(sampled.rawValues.get('s_bodyUpY')! - out.bodyUpXYZ_raw[1])).toBeLessThan(
        1e-12,
      );
      expect(Math.abs(sampled.rawValues.get('s_bodyUpZ')! - out.bodyUpXYZ_raw[2])).toBeLessThan(
        1e-12,
      );
      expect(sampled.fixedValues.get('s_bodyUpX')).toBe(BigInt(out.bodyUpXYZ_vm[0]));
      expect(sampled.fixedValues.get('s_bodyUpY')).toBe(BigInt(out.bodyUpXYZ_vm[1]));
      expect(sampled.fixedValues.get('s_bodyUpZ')).toBe(BigInt(out.bodyUpXYZ_vm[2]));

      // bodyForwardX/Y/Z
      expect(
        Math.abs(sampled.rawValues.get('s_bodyForwardX')! - out.bodyForwardXYZ_raw[0]),
      ).toBeLessThan(1e-12);
      expect(
        Math.abs(sampled.rawValues.get('s_bodyForwardY')! - out.bodyForwardXYZ_raw[1]),
      ).toBeLessThan(1e-12);
      expect(
        Math.abs(sampled.rawValues.get('s_bodyForwardZ')! - out.bodyForwardXYZ_raw[2]),
      ).toBeLessThan(1e-12);
      expect(sampled.fixedValues.get('s_bodyForwardX')).toBe(BigInt(out.bodyForwardXYZ_vm[0]));
      expect(sampled.fixedValues.get('s_bodyForwardY')).toBe(BigInt(out.bodyForwardXYZ_vm[1]));
      expect(sampled.fixedValues.get('s_bodyForwardZ')).toBe(BigInt(out.bodyForwardXYZ_vm[2]));

      // headingValid, headingError, lateralError
      expect(sampled.rawValues.get('s_headingValid')).toBe(out.headingValid);
      expect(sampled.fixedValues.get('s_headingValid')).toBe(BigInt(out.headingValid) * 1_000_000n);
      expect(
        Math.abs(sampled.rawValues.get('s_headingError')! - out.headingError_raw),
      ).toBeLessThan(1e-12);
      expect(sampled.fixedValues.get('s_headingError')).toBe(
        BigInt(out.headingError_quantized.vm_fixed),
      );
      expect(
        Math.abs(sampled.rawValues.get('s_lateralError')! - out.lateralError_raw),
      ).toBeLessThan(1e-12);
      expect(sampled.fixedValues.get('s_lateralError')).toBe(BigInt(out.lateralError_vm));

      // jointPosition, jointVelocity, batterySoc, motorCurrent
      expect(sampled.rawValues.get('s_jointPosition')).toBe(defaultJointState.position);
      expect(sampled.rawValues.get('s_jointVelocity')).toBe(defaultJointState.velocity);
      expect(sampled.rawValues.get('s_batterySoc')).toBe(0.7654);
      expect(sampled.fixedValues.get('s_batterySoc')).toBe(765_000n);
      expect(sampled.rawValues.get('s_motorCurrent')).toBe(12.345);
      expect(sampled.fixedValues.get('s_motorCurrent')).toBe(12_350_000n);
    });

    it('clamps ±π headingError to -3.141 (-3141000) and handles vertical heading singularity (horizNorm < 1e-4)', () => {
      // 1. 180 deg Y rotation => fwdWorld = [0, 0, 1], atan2(0, -1) = +pi => quantized -3.141
      {
        const { adapter, mapped } = createSyntheticSensorFixture({
          bodyState: makeBodyState([0, 0, 0], [0, 1, 0, 0]),
          jointState: defaultJointState,
          partLocalPosition: [0, 0, 0],
          partLocalRotation: [0, 0, 0, 1],
        });
        const sampled = sampleSensorsToFixedPoint({
          adapter,
          mapped,
          contactSnapshot: new ContactAndAirtimeTracker(mapped).getSnapshot(),
          batterySoc: 1,
          actuatorCurrentsA: new Map(),
          centerlineX: 0,
        });
        expect(sampled.rawValues.get('s_headingValid')).toBe(1);
        expect(sampled.fixedValues.get('s_headingError')).toBe(
          BigInt(oracle.sec3_2_sensor_kinematics.heading_pi_clamp.pose_180deg_Y.headingError_quantized.vm_fixed),
        );
        expect(sampled.fixedValues.get('s_headingError')).toBe(-3_141_000n);
      }

      // 2. Exact pitch +90 deg about +X => fwdWorld = [0, 1, 0], horizNorm < 1e-4 => headingValid = 0, headingError = 0
      {
        const s = Math.SQRT1_2;
        const { adapter, mapped } = createSyntheticSensorFixture({
          bodyState: makeBodyState([0, 0, 0], [s, 0, 0, s]),
          jointState: defaultJointState,
          partLocalPosition: [0, 0, 0],
          partLocalRotation: [0, 0, 0, 1],
        });
        const sampled = sampleSensorsToFixedPoint({
          adapter,
          mapped,
          contactSnapshot: new ContactAndAirtimeTracker(mapped).getSnapshot(),
          batterySoc: 1,
          actuatorCurrentsA: new Map(),
          centerlineX: 0,
        });
        expect(sampled.rawValues.get('s_headingValid')).toBe(0);
        expect(sampled.fixedValues.get('s_headingValid')).toBe(0n);
        expect(sampled.rawValues.get('s_headingError')).toBe(0);
        expect(sampled.fixedValues.get('s_headingError')).toBe(0n);
      }

      // 3. Near-singularity horizNorm = 5e-5 (< 1e-4) => invalid; horizNorm = 2e-4 (>= 1e-4) => valid
      for (const [deltaRad, expectedValid] of [
        [5e-5, 0],
        [2e-4, 1],
      ] as const) {
        const pitch = Math.PI / 2 - deltaRad;
        const half = pitch / 2;
        const { adapter, mapped } = createSyntheticSensorFixture({
          bodyState: makeBodyState([0, 0, 0], [Math.sin(half), 0, 0, Math.cos(half)]),
          jointState: defaultJointState,
          partLocalPosition: [0, 0, 0],
          partLocalRotation: [0, 0, 0, 1],
        });
        const sampled = sampleSensorsToFixedPoint({
          adapter,
          mapped,
          contactSnapshot: new ContactAndAirtimeTracker(mapped).getSnapshot(),
          batterySoc: 1,
          actuatorCurrentsA: new Map(),
          centerlineX: 0,
        });
        expect(sampled.rawValues.get('s_headingValid')).toBe(expectedValid);
        expect(sampled.fixedValues.get('s_headingError')).toBe(0n);
      }
    });

    it('latches 1-substep contact on tick 1 through tick 4 while contactNow=0, clears on sample, and never propagates to merged sibling part', () => {
      const { adapter, mapped } = createSyntheticSensorFixture({
        bodyState: makeBodyState([0, 0.5, 0], [0, 0, 0, 1]),
        jointState: defaultJointState,
        partLocalPosition: [0, 0, 0],
        partLocalRotation: [0, 0, 0, 1],
      });

      const tracker = new ContactAndAirtimeTracker(mapped);
      const briefContact: ActiveContactInfo = {
        colliderA: 'colA',
        colliderB: 'env_ground',
        bodyA: 'body0',
        bodyB: 'env_body:env_ground',
        solverContactCount: 1,
        friction: 0.9,
        restitution: 0.05,
        normal: [0, -1, 0],
        maxPenetrationM: 0.001,
        totalNormalImpulse: 0.25,
      };

      // Tick 1: substep 1 has external contact on colA (partA); substep 2 has none
      tracker.beginOuterTick();
      tracker.recordSubstepContacts([briefContact], adapter, SIM_SUBSTEP_DT);
      tracker.recordSubstepContacts([], adapter, SIM_SUBSTEP_DT);
      tracker.commitOuterTickContacts();

      // Ticks 2, 3, 4: zero contacts on all substeps
      for (let tick = 2; tick <= 4; tick++) {
        tracker.beginOuterTick();
        tracker.recordSubstepContacts([], adapter, SIM_SUBSTEP_DT);
        tracker.recordSubstepContacts([], adapter, SIM_SUBSTEP_DT);
        tracker.commitOuterTickContacts();
      }

      // At tick 4 control sampling: partA sees contact=1 (latched), contactNow=0!
      // Sibling partB (merged into the SAME rigid body0!) sees contact=0 and contactNow=0!
      const snapAtTick4 = tracker.getSnapshot();
      const sampledAtTick4 = sampleSensorsToFixedPoint({
        adapter,
        mapped,
        contactSnapshot: snapAtTick4,
        batterySoc: 1,
        actuatorCurrentsA: new Map(),
        centerlineX: 0,
      });

      expect(sampledAtTick4.rawValues.get('s_contact')).toBe(1);
      expect(sampledAtTick4.fixedValues.get('s_contact')).toBe(1_000_000n);
      expect(sampledAtTick4.rawValues.get('s_contactNow')).toBe(0);
      expect(sampledAtTick4.fixedValues.get('s_contactNow')).toBe(0n);
      expect(sampledAtTick4.rawValues.get('s_partB_contact')).toBe(0);
      expect(sampledAtTick4.rawValues.get('s_partB_contactNow')).toBe(0);

      // Clear control latches right after tick 4 sampling
      tracker.clearControlLatches();
      const sampledAfterClear = sampleSensorsToFixedPoint({
        adapter,
        mapped,
        contactSnapshot: tracker.getSnapshot(),
        batterySoc: 1,
        actuatorCurrentsA: new Map(),
        centerlineX: 0,
      });
      expect(sampledAfterClear.rawValues.get('s_contact')).toBe(0);
      expect(sampledAfterClear.fixedValues.get('s_contact')).toBe(0n);
    });

    it('throws RangeError before quantization on any non-finite raw sensor value', () => {
      // 1. Non-finite batterySoc
      {
        const { adapter, mapped } = createSyntheticSensorFixture({
          bodyState: makeBodyState([0, 0, 0], [0, 0, 0, 1]),
          jointState: defaultJointState,
          partLocalPosition: [0, 0, 0],
          partLocalRotation: [0, 0, 0, 1],
        });
        expect(() =>
          sampleSensorsToFixedPoint({
            adapter,
            mapped,
            contactSnapshot: new ContactAndAirtimeTracker(mapped).getSnapshot(),
            batterySoc: Number.NaN,
            actuatorCurrentsA: new Map(),
            centerlineX: 0,
          }),
        ).toThrow(RangeError);
      }

      // 2. Non-finite body linvel
      {
        const { adapter, mapped } = createSyntheticSensorFixture({
          bodyState: makeBodyState([0, 0, 0], [0, 0, 0, 1], [Number.POSITIVE_INFINITY, 0, 0]),
          jointState: defaultJointState,
          partLocalPosition: [0, 0, 0],
          partLocalRotation: [0, 0, 0, 1],
        });
        expect(() =>
          sampleSensorsToFixedPoint({
            adapter,
            mapped,
            contactSnapshot: new ContactAndAirtimeTracker(mapped).getSnapshot(),
            batterySoc: 1,
            actuatorCurrentsA: new Map(),
            centerlineX: 0,
          }),
        ).toThrow(RangeError);
      }

      // 3. Non-finite motorCurrent
      {
        const { adapter, mapped } = createSyntheticSensorFixture({
          bodyState: makeBodyState([0, 0, 0], [0, 0, 0, 1]),
          jointState: defaultJointState,
          partLocalPosition: [0, 0, 0],
          partLocalRotation: [0, 0, 0, 1],
        });
        expect(() =>
          sampleSensorsToFixedPoint({
            adapter,
            mapped,
            contactSnapshot: new ContactAndAirtimeTracker(mapped).getSnapshot(),
            batterySoc: 1,
            actuatorCurrentsA: new Map([['act0', Number.NEGATIVE_INFINITY]]),
            centerlineX: 0,
          }),
        ).toThrow(RangeError);
      }
    });
  });
});
