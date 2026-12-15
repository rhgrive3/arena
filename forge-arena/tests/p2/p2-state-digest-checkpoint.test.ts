import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { validateAndAssembleMachine, type MachineIR } from '@forge-arena/assembly';
import type { VmSnapshot } from '@forge-arena/controller-vm';
import { hexToBytes } from '@forge-arena/math';
import {
  createEmptyBodyState,
  createEmptyJointState,
  type BodyState,
  type JointState,
  type PhysicsAdapter,
} from '@forge-arena/physics-rapier';
import {
  HeadlessSimulation,
  SNAPSHOT_ANGLE_BYTES_PER_JOINT,
  SNAPSHOT_POSE_BYTES_PER_BODY,
  align8,
  computeForgeStateDigest,
  createFlatAsphaltEnvironment,
  encodeForgeStateV1,
  writeSnapshotToBuffer,
  type MappedMachine,
} from '@forge-arena/sim-core';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const ROVER_JSON_PATH = path.join(REPO_ROOT, 'fixtures/machines/reference-rover.json');
const ORACLE_JSON_PATH = path.join(REPO_ROOT, 'docs/p2/python-p2-reference.json');

interface Section7Oracle {
  readonly sec9_1_forge_state_v1: {
    readonly canonical_synthetic_state: {
      readonly hashes: {
        readonly physicsHash: string;
        readonly rulesetHash: string;
        readonly catalogHash: string;
        readonly engineHash: string;
        readonly courseHash: string;
        readonly simCoreHash: string;
      };
      readonly phase: number;
      readonly tick: number;
      readonly bodies: readonly {
        readonly position: readonly [number, number, number];
        readonly rotation: readonly [number, number, number, number];
        readonly linvel: readonly [number, number, number];
        readonly angvel: readonly [number, number, number];
        readonly isSleeping: boolean;
      }[];
      readonly joints: readonly {
        readonly positionOrAngle: number;
        readonly velocity: number;
        readonly unwrappedAngle: number;
      }[];
      readonly powerAndActuators: {
        readonly batteryRemainingJ: number;
        readonly cumulativeEnergyJ: number;
        readonly actuators: readonly {
          readonly command: number;
          readonly actualCurrentA: number;
          readonly passiveBrake: number;
        }[];
      };
      readonly controllerVm: {
        readonly registers: readonly number[];
        readonly actuatorOutputs: readonly { readonly drive: number; readonly brake: number }[];
        readonly lastTickDiagFlags: number;
        readonly cumulativeDiagCounts: {
          readonly divZero: number;
          readonly modDomain: number;
          readonly sqrtDomain: number;
          readonly saturated: number;
        };
      };
      readonly contacts: readonly {
        readonly latchedContact: boolean;
        readonly contactNow: boolean;
      }[];
      readonly courseProgressAndRules: {
        readonly progressDistanceM: number;
        readonly originM: number;
        readonly maxProjectionM: number;
        readonly confirmedGateIndex: number;
        readonly pendingGate: boolean;
        readonly outOfBoundsTicks: number;
        readonly envelopeViolated: boolean;
        readonly terminationReason: string;
      };
      readonly extensionStateHex: string;
    };
    readonly packed: {
      readonly header_bytes: number;
      readonly total_byte_length: number;
      readonly sha256_hex: string;
    };
  };
}

const ORACLE = JSON.parse(fs.readFileSync(ORACLE_JSON_PATH, 'utf8')) as Section7Oracle;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function loadReferenceRoverRaw(): any {
  return JSON.parse(fs.readFileSync(ROVER_JSON_PATH, 'utf8'));
}

function assembleFromJson(raw: unknown): MachineIR {
  const res = validateAndAssembleMachine(JSON.stringify(raw));
  if (!res.ok) {
    throw new Error(
      `Assembly failed: ${res.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ')}`,
    );
  }
  return res.ir;
}

describe('P2 State Digest, Determinism, Checkpoint & Snapshot Buffer', () => {
  it('Section 7 golden vector: encodeForgeStateV1 / computeForgeStateDigest matches Python oracle (665 bytes, exact SHA-256) and -0 / quat sign invariance', () => {
    const syn = ORACLE.sec9_1_forge_state_v1.canonical_synthetic_state;
    const expectedLen = ORACLE.sec9_1_forge_state_v1.packed.total_byte_length;
    const expectedHash = ORACLE.sec9_1_forge_state_v1.packed.sha256_hex;

    expect(expectedLen).toBe(665);
    expect(expectedHash).toBe('d6d297491dce06ca9a3e9cb9e94b7423268f2085af4fb13828a156aaafce516b');

    const buildSyntheticParams = (negateQuatsAndNegZero: boolean) => {
      const bodyStates = new Map<string, BodyState>();
      syn.bodies.forEach((b, idx) => {
        const s = createEmptyBodyState();
        s.translation = [b.position[0], b.position[1], b.position[2]];
        s.rotation = negateQuatsAndNegZero
          ? [-b.rotation[0], -b.rotation[1], -b.rotation[2], -b.rotation[3]]
          : [b.rotation[0], b.rotation[1], b.rotation[2], b.rotation[3]];
        s.linvel = negateQuatsAndNegZero
          ? [b.linvel[0] === 0 ? -0 : b.linvel[0], -0, b.linvel[2]]
          : [b.linvel[0], b.linvel[1], b.linvel[2]];
        s.angvel = [b.angvel[0], b.angvel[1], b.angvel[2]];
        s.isSleeping = b.isSleeping;
        bodyStates.set(`body_${idx}`, s);
      });

      const jointStates = new Map<string, JointState>();
      syn.joints.forEach((j, idx) => {
        const s = createEmptyJointState();
        s.position = j.positionOrAngle;
        s.velocity = j.velocity;
        s.unwrapAngleRad = j.unwrappedAngle;
        jointStates.set(`joint_${idx}`, s);
      });

      const mockAdapter = {
        getBodyState(id: string, out?: BodyState): BodyState {
          const src = bodyStates.get(id)!;
          const dst = out ?? createEmptyBodyState();
          dst.translation = [...src.translation];
          dst.rotation = [...src.rotation];
          dst.linvel = [...src.linvel];
          dst.angvel = [...src.angvel];
          dst.worldCom = [...src.translation];
          dst.isSleeping = src.isSleeping;
          return dst;
        },
        getJointState(id: string, out?: JointState): JointState {
          const src = jointStates.get(id)!;
          const dst = out ?? createEmptyJointState();
          dst.position = src.position;
          dst.velocity = src.velocity;
          dst.unwrapAngleRad = src.unwrapAngleRad;
          return dst;
        },
      } as unknown as PhysicsAdapter;

      const mapped = {
        bodies: syn.bodies.map((_, idx) => ({ bodyIndex: idx, bodyId: `body_${idx}` })),
        joints: syn.joints.map((_, idx) => ({ jointIndex: idx, jointId: `joint_${idx}` })),
        actuators: syn.powerAndActuators.actuators.map((_, idx) => ({
          actuatorIndex: idx,
          actuatorId: `act_${idx}`,
        })),
        colliders: syn.contacts.map((_, idx) => ({ colliderIndex: idx, colliderId: `col_${idx}` })),
      } as unknown as MappedMachine;

      const actuatorOrder = syn.controllerVm.actuatorOutputs.map((_, idx) => `act_${idx}`);
      const vmSnap: VmSnapshot = {
        registers: new BigInt64Array(syn.controllerVm.registers.map((r) => BigInt(r))),
        driveOutputs: syn.controllerVm.actuatorOutputs.map(
          (a, idx) => [actuatorOrder[idx]!, BigInt(a.drive)] as const,
        ),
        brakeOutputs: syn.controllerVm.actuatorOutputs.map(
          (a, idx) => [actuatorOrder[idx]!, BigInt(a.brake)] as const,
        ),
        lastTickDiagFlags: syn.controllerVm.lastTickDiagFlags,
        cumulativeDiagCounts: { ...syn.controllerVm.cumulativeDiagCounts },
      };

      return {
        hashes: syn.hashes,
        phase: syn.phase === 1 ? ('COMPETITION' as const) : ('SETTLING' as const),
        tick: syn.tick,
        adapter: mockAdapter,
        mapped,
        battery: {
          remainingJ: syn.powerAndActuators.batteryRemainingJ,
          cumulativeEnergyJ: syn.powerAndActuators.cumulativeEnergyJ,
        },
        actuators: syn.powerAndActuators.actuators,
        vm: vmSnap,
        actuatorOrder,
        contacts: {
          latchedContact: syn.contacts.map((c) => c.latchedContact),
          contactNow: syn.contacts.map((c) => c.contactNow),
        },
        ruleState: syn.courseProgressAndRules,
        extensionStateBytes: hexToBytes(syn.extensionStateHex),
      };
    };

    const encoded = encodeForgeStateV1(buildSyntheticParams(false));
    const digest = computeForgeStateDigest(buildSyntheticParams(false));

    expect(encoded.byteLength).toBe(665);
    expect(digest).toBe('d6d297491dce06ca9a3e9cb9e94b7423268f2085af4fb13828a156aaafce516b');

    // Verify -0 and quaternion sign-flip (-q) produce bit-identical bytes & digest
    const encodedFlipped = encodeForgeStateV1(buildSyntheticParams(true));
    const digestFlipped = computeForgeStateDigest(buildSyntheticParams(true));
    expect(encodedFlipped).toEqual(encoded);
    expect(digestFlipped).toBe(digest);
  });

  it('CF01: 10 consecutive runs of Reference Rover for 120 ticks produce 10/10 bit-identical stateDigests on every tick and final summary', () => {
    const ir = assembleFromJson(loadReferenceRoverRaw());
    const env = createFlatAsphaltEnvironment();

    let baselineDigests: string[] | null = null;
    let baselineSummary: ReturnType<HeadlessSimulation['buildSummaryResult']> | null = null;

    for (let run = 0; run < 10; run++) {
      const sim = new HeadlessSimulation(ir, env, {
        skipSettling: true,
        computeDigestEveryTick: true,
        maxCompetitionTicks: 120,
      });
      try {
        const tickDigests: string[] = [];
        for (let t = 0; t < 120; t++) {
          const out = sim.stepOuterTick();
          expect(out.committed).toBe(true);
          expect(out.stateDigest).toBeDefined();
          tickDigests.push(out.stateDigest!);
        }
        const summary = sim.buildSummaryResult('cf01-run');

        if (baselineDigests === null) {
          baselineDigests = tickDigests;
          baselineSummary = summary;
        } else {
          expect(tickDigests).toEqual(baselineDigests);
          expect(summary.stateDigest).toBe(baselineSummary!.stateDigest);
          expect(summary.energyJ).toBe(baselineSummary!.energyJ);
          expect(summary.totalSolverEvals).toBe(baselineSummary!.totalSolverEvals);
          expect(summary.maxSolverResidualRadS).toBe(baselineSummary!.maxSolverResidualRadS);
        }
      } finally {
        sim.dispose();
      }
    }

    expect(baselineDigests).not.toBeNull();
    expect(baselineDigests!.length).toBe(120);
  });

  it('CF03: checkpoint save at tick 60 -> pollute extra ticks -> restoreCheckpoint -> ticks 60..120 match continuous 0..120 bit-for-bit', () => {
    const ir = assembleFromJson(loadReferenceRoverRaw());
    const env = createFlatAsphaltEnvironment();

    // Continuous reference run: 0..120
    const contSim = new HeadlessSimulation(ir, env, {
      skipSettling: true,
      computeDigestEveryTick: true,
      maxCompetitionTicks: 200,
    });
    const contDigests: string[] = [];
    let contSummary: ReturnType<HeadlessSimulation['buildSummaryResult']>;
    let contTelemetryAt60: ReturnType<HeadlessSimulation['getTelemetry']>;
    let contTelemetryAt120: ReturnType<HeadlessSimulation['getTelemetry']>;

    try {
      for (let t = 0; t < 120; t++) {
        const out = contSim.stepOuterTick();
        expect(out.committed).toBe(true);
        contDigests.push(out.stateDigest!);
        if (t === 59) {
          contTelemetryAt60 = contSim.getTelemetry();
        }
      }
      contTelemetryAt120 = contSim.getTelemetry();
      contSummary = contSim.buildSummaryResult('cf03-cont');
    } finally {
      contSim.dispose();
    }

    // Checkpointed run: 0..60 -> takeCheckpoint -> pollute 40 ticks -> restoreCheckpoint -> 60..120
    const cpSim = new HeadlessSimulation(ir, env, {
      skipSettling: true,
      computeDigestEveryTick: true,
      maxCompetitionTicks: 200,
    });

    try {
      for (let t = 0; t < 60; t++) {
        const out = cpSim.stepOuterTick();
        expect(out.committed).toBe(true);
        expect(out.stateDigest).toBe(contDigests[t]);
      }

      const cp60 = cpSim.takeCheckpoint();
      const digestAt60 = cpSim.getStateDigest();

      // Pollute state by running 40 extra ticks (ticks 60..100)
      for (let t = 0; t < 40; t++) {
        cpSim.stepOuterTick();
      }
      expect(cpSim.getTick()).toBe(100);
      expect(cpSim.getStateDigest()).not.toBe(digestAt60);

      // Restore checkpoint at tick 60 and verify immediate telemetry & digest parity (R1-04)
      cpSim.restoreCheckpoint(cp60);
      expect(cpSim.getTick()).toBe(60);
      expect(cpSim.getStateDigest()).toBe(digestAt60);
      const restoredTelemetryAt60 = cpSim.getTelemetry();
      expect(restoredTelemetryAt60).toEqual(contTelemetryAt60!);
      expect(restoredTelemetryAt60.totalBusPowerW).toBe(contTelemetryAt60!.totalBusPowerW);
      expect(restoredTelemetryAt60.actuators).toEqual(contTelemetryAt60!.actuators);

      for (let t = 60; t < 120; t++) {
        const out = cpSim.stepOuterTick();
        expect(out.committed).toBe(true);
        expect(out.stateDigest).toBe(contDigests[t]);
      }

      const resumedSummary = cpSim.buildSummaryResult('cf03-cont');
      const resumedTelemetryAt120 = cpSim.getTelemetry();
      expect(resumedSummary.stateDigest).toBe(contSummary.stateDigest);
      expect(resumedSummary.energyJ).toBe(contSummary.energyJ);
      expect(resumedSummary.totalSolverEvals).toBe(contSummary.totalSolverEvals);
      expect(resumedSummary.maxSolverResidualRadS).toBe(contSummary.maxSolverResidualRadS);
      expect(resumedTelemetryAt120).toEqual(contTelemetryAt120!);
      expect(resumedTelemetryAt120.totalBusPowerW).toBe(contTelemetryAt120!.totalBusPowerW);
      expect(resumedTelemetryAt120.actuators).toEqual(contTelemetryAt120!.actuators);
      for (let i = 0; i < contTelemetryAt120!.actuators.length; i++) {
        expect(resumedTelemetryAt120.actuators[i]!.jointTorqueNm).toBe(
          contTelemetryAt120!.actuators[i]!.jointTorqueNm,
        );
        expect(resumedTelemetryAt120.actuators[i]!.avgTerminalVoltageV).toBe(
          contTelemetryAt120!.actuators[i]!.avgTerminalVoltageV,
        );
      }
    } finally {
      cpSim.dispose();
    }
  });

  it('CF08: shuffling parts/joints/actuators/sensors array order and changing name in Reference Rover JSON produces bit-identical stateDigest after 60 ticks', () => {
    const baseRaw = loadReferenceRoverRaw();
    const shuffledRaw = loadReferenceRoverRaw();

    shuffledRaw.name = 'Permuted Reference Rover Variant (CF08)';
    shuffledRaw.parts = [...shuffledRaw.parts].reverse();
    shuffledRaw.joints = [
      ...shuffledRaw.joints.slice(5),
      ...shuffledRaw.joints.slice(0, 5).reverse(),
    ];
    shuffledRaw.actuators = [
      shuffledRaw.actuators[2],
      shuffledRaw.actuators[0],
      shuffledRaw.actuators[3],
      shuffledRaw.actuators[1],
    ];
    shuffledRaw.sensors = [
      shuffledRaw.sensors[2],
      shuffledRaw.sensors[0],
      shuffledRaw.sensors[1],
    ];

    const baseIr = assembleFromJson(baseRaw);
    const shuffledIr = assembleFromJson(shuffledRaw);
    const env = createFlatAsphaltEnvironment();

    const baseSim = new HeadlessSimulation(baseIr, env, {
      skipSettling: true,
      computeDigestEveryTick: true,
      maxCompetitionTicks: 120,
    });
    const shuffledSim = new HeadlessSimulation(shuffledIr, env, {
      skipSettling: true,
      computeDigestEveryTick: true,
      maxCompetitionTicks: 120,
    });

    try {
      for (let t = 0; t < 60; t++) {
        const o1 = baseSim.stepOuterTick();
        const o2 = shuffledSim.stepOuterTick();
        expect(o1.committed).toBe(true);
        expect(o2.committed).toBe(true);
        expect(o2.stateDigest).toBe(o1.stateDigest);
      }

      expect(shuffledSim.getStateDigest()).toBe(baseSim.getStateDigest());
    } finally {
      baseSim.dispose();
      shuffledSim.dispose();
    }
  });

  it('P4/P5 SnapshotLayoutMetadata & writeSnapshotToBuffer: align8(bodyCount*28), zeroed alignment padding bytes 140..143, float32 poses, and float64 unwrapped angles > ±π', () => {
    const ir = assembleFromJson(loadReferenceRoverRaw());
    const env = createFlatAsphaltEnvironment();
    const sim = new HeadlessSimulation(ir, env, {
      skipSettling: true,
      maxCompetitionTicks: 240,
    });

    try {
      const layout = sim.getSnapshotLayout();
      // Reference Rover has 5 rigid bodies (odd!) and 4 continuous wheel hinges
      expect(layout.bodyCount).toBe(5);
      expect(layout.continuousJointCount).toBe(4);
      expect(layout.poseByteLength).toBe(5 * SNAPSHOT_POSE_BYTES_PER_BODY);
      expect(layout.poseByteLength).toBe(140);
      expect(layout.jointAnglesByteOffset).toBe(align8(140));
      expect(layout.jointAnglesByteOffset).toBe(144);
      expect(layout.totalByteLength).toBe(144 + 4 * SNAPSHOT_ANGLE_BYTES_PER_JOINT);
      expect(layout.totalByteLength).toBe(176);

      // Run 120 ticks (1.0 s) so all 4 wheels rotate well past ±π
      for (let t = 0; t < 120; t++) {
        const out = sim.stepOuterTick();
        expect(out.committed).toBe(true);
      }

      // Pre-fill buffer with non-zero sentinel 0xAA to prove padding bytes 140..143 are explicitly zeroed
      const buffer = new ArrayBuffer(layout.totalByteLength);
      const u8 = new Uint8Array(buffer);
      u8.fill(0xaa);

      writeSnapshotToBuffer(sim.getAdapter(), sim.getMappedMachine(), buffer);

      // Padding bytes 140..143 MUST be strictly 0
      for (let off = layout.poseByteLength; off < layout.jointAnglesByteOffset; off++) {
        expect(u8[off]).toBe(0);
      }

      const view = new DataView(buffer);
      const adapter = sim.getAdapter();
      const mapped = sim.getMappedMachine();

      // Verify float32 body poses match adapter body states
      for (let i = 0; i < layout.bodyCount; i++) {
        const body = mapped.bodies[i]!;
        const bs = adapter.getBodyState(body.bodyId);
        const base = i * SNAPSHOT_POSE_BYTES_PER_BODY;

        expect(view.getFloat32(base + 0, true)).toBe(Math.fround(bs.translation[0]));
        expect(view.getFloat32(base + 4, true)).toBe(Math.fround(bs.translation[1]));
        expect(view.getFloat32(base + 8, true)).toBe(Math.fround(bs.translation[2]));
        expect(view.getFloat32(base + 12, true)).toBe(Math.fround(bs.rotation[0]));
        expect(view.getFloat32(base + 16, true)).toBe(Math.fround(bs.rotation[1]));
        expect(view.getFloat32(base + 20, true)).toBe(Math.fround(bs.rotation[2]));
        expect(view.getFloat32(base + 24, true)).toBe(Math.fround(bs.rotation[3]));
      }

      // Verify float64 continuous hinge cumulative angles accumulate beyond ±π without wrapping
      let maxAbsAngleRad = 0;
      for (let c = 0; c < layout.continuousJointCount; c++) {
        const jointEntry = layout.continuousJointMap[c]!;
        const js = adapter.getJointState(jointEntry.jointId);
        const expectedAngle = js.unwrapAngleRad ?? js.position;
        const writtenAngle = view.getFloat64(
          layout.jointAnglesByteOffset + c * SNAPSHOT_ANGLE_BYTES_PER_JOINT,
          true,
        );
        expect(writtenAngle).toBe(expectedAngle);
        expect(Math.abs(writtenAngle)).toBeGreaterThan(Math.PI);
        maxAbsAngleRad = Math.max(maxAbsAngleRad, Math.abs(writtenAngle));
      }
      expect(maxAbsAngleRad).toBeGreaterThan(Math.PI * 2);
    } finally {
      sim.dispose();
    }
  });

  it('R1-06: standalone P2 getStateDigest() encodes terminationReason in Tag 6 and changes digest upon termination', () => {
    const ir = assembleFromJson(loadReferenceRoverRaw());
    const env = createFlatAsphaltEnvironment();

    // Run 1: maxCompetitionTicks = 10 -> terminates at tick 10 with TIME_LIMIT
    const termSim = new HeadlessSimulation(ir, env, {
      skipSettling: true,
      maxCompetitionTicks: 10,
    });
    // Run 2: maxCompetitionTicks = 20 -> same physics at tick 10, NOT terminated (terminationReason = '')
    const runningSim = new HeadlessSimulation(ir, env, {
      skipSettling: true,
      maxCompetitionTicks: 20,
    });

    try {
      for (let t = 0; t < 10; t++) {
        const oTerm = termSim.stepOuterTick();
        const oRun = runningSim.stepOuterTick();
        expect(oTerm.committed).toBe(true);
        expect(oRun.committed).toBe(true);
      }

      expect(termSim.isTerminated()).toBe(true);
      expect(termSim.getReason()).toBe('TIME_LIMIT');
      expect(runningSim.isTerminated()).toBe(false);
      expect(runningSim.getReason()).toBeNull();

      // Both simulations have identical physics/VM/battery/contact state at tick 10,
      // but Tag 6 terminationReason ('TIME_LIMIT' vs '') MUST produce different digests.
      expect(termSim.getStateDigest()).not.toBe(runningSim.getStateDigest());

      // Verify exact Tag 6 UTF-8 encoding of 'TIME_LIMIT' via encodeForgeStateV1
      const emptyDigestBytes = encodeForgeStateV1({
        hashes: {
          physicsHash: '0'.repeat(64),
          rulesetHash: '0'.repeat(64),
          catalogHash: '0'.repeat(64),
          engineHash: '0'.repeat(64),
          courseHash: '0'.repeat(64),
          simCoreHash: '0'.repeat(64),
        },
        phase: 'COMPETITION',
        tick: 10,
        adapter: termSim.getAdapter(),
        mapped: termSim.getMappedMachine(),
        battery: termSim.getBatteryLedger(),
        actuators: termSim.getTelemetry().actuators.map((a) => ({
          command: a.commandDrive,
          actualCurrentA: a.actualCurrentA,
          passiveBrake: a.commandBrake,
        })),
        contacts: {
          latchedContact: new Array(termSim.getMappedMachine().colliders.length).fill(false),
          contactNow: new Array(termSim.getMappedMachine().colliders.length).fill(false),
        },
        ruleState: {
          progressDistanceM: 0,
          originM: 0,
          maxProjectionM: 0,
          confirmedGateIndex: -1,
          pendingGate: false,
          outOfBoundsTicks: 0,
          envelopeViolated: false,
          terminationReason: 'TIME_LIMIT',
        },
      });
      const decodedText = new TextDecoder().decode(emptyDigestBytes);
      expect(decodedText).toContain('TIME_LIMIT');
    } finally {
      termSim.dispose();
      runningSim.dispose();
    }
  });

  it('R1-08: settling completion tick (tick = 360) emits final SETTLING stateDigest and telemetry before transitioning to COMPETITION', () => {
    const ir = assembleFromJson(loadReferenceRoverRaw());
    const env = createFlatAsphaltEnvironment();
    const sim = new HeadlessSimulation(ir, env, {
      skipSettling: false,
      settlingTicks: 360,
      digestEveryTicks: 120,
      maxCompetitionTicks: 120,
    });

    try {
      let outcome360: ReturnType<HeadlessSimulation['stepOuterTick']> | null = null;
      for (let t = 1; t <= 360; t++) {
        const out = sim.stepOuterTick();
        expect(out.committed).toBe(true);
        expect(out.terminated).toBe(false);
        if (t === 360) {
          outcome360 = out;
        }
      }

      expect(outcome360).not.toBeNull();
      expect(outcome360!.stateDigest).toBeDefined();
      expect(outcome360!.stateDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(outcome360!.telemetry).toBeDefined();
      expect(outcome360!.telemetry!.phase).toBe('SETTLING');
      expect(outcome360!.telemetry!.tick).toBe(360);
      expect(outcome360!.telemetry!.simTimeS).toBeCloseTo(3.0, 9);

      // Simulation has transitioned cleanly to COMPETITION tick 0
      expect(sim.getPhase()).toBe('COMPETITION');
      expect(sim.getTick()).toBe(0);
    } finally {
      sim.dispose();
    }
  });
});
