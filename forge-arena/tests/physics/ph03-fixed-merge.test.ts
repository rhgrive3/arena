import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';
import {
  mat3FrobeniusDiff,
  mat3FrobeniusNorm,
  reconstructInertiaTensor,
  vec3Norm,
  vec3Sub,
  type Mat3,
  type Vec3,
} from '@forge-arena/math';
import {
  validateAndAssembleMachine,
  type MachineIR,
  type RigidBodyIR,
} from '@forge-arena/assembly';

const REPO_ROOT = process.cwd();

function readFixtureText(name: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, 'fixtures/machines', name), 'utf-8');
}

function loadPythonOracle(): {
  referenceRover: {
    totalMassKg: number;
    totalCostCr: number;
    bodyCount: number;
    boundingBox: { size: [number, number, number] };
    bodies: Record<
      string,
      {
        bodyId: string;
        partIds: string[];
        massKg: number;
        comWorld: [number, number, number];
        inertiaTensorWorld: [[number, number, number], [number, number, number], [number, number, number]];
        principalInertia: [number, number, number];
        principalAxesQuat: [number, number, number, number];
      }
    >;
    hashes: {
      rawMachineHash: string;
      machineHash: string;
      physicsHash: string;
    };
  };
} {
  return JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'docs/p1/python-p1-reference.json'), 'utf-8'),
  );
}

function flatten3x3(m: readonly (readonly number[])[]): Mat3 {
  return [
    m[0]![0]!, m[0]![1]!, m[0]![2]!,
    m[1]![0]!, m[1]![1]!, m[1]![2]!,
    m[2]![0]!, m[2]![1]!, m[2]![2]!,
  ];
}

function loadMachineIntoAdapter(
  adapter: RapierPhysicsAdapter,
  ir: Pick<MachineIR, 'bodies' | 'movableJoints'>,
  yOffset = 0,
): void {
  for (const body of ir.bodies) {
    adapter.createBody({
      id: body.bodyId,
      type: 'dynamic',
      translation: [
        body.centerOfMass[0],
        body.centerOfMass[1] + yOffset,
        body.centerOfMass[2],
      ],
      rotation: [0, 0, 0, 1],
      linearDamping: 0,
      angularDamping: 0,
      canSleep: false,
      explicitMassProperties: {
        mass: body.massKg,
        centerOfMass: [0, 0, 0],
        principalAngularInertia: [...body.principalInertia],
        angularInertiaLocalFrame: [...body.principalAxesQuat],
      },
    });

    for (const col of body.colliders) {
      const shape =
        col.shape.kind === 'box'
          ? ({
              kind: 'box' as const,
              halfExtents: [
                col.shape.size[0] / 2,
                col.shape.size[1] / 2,
                col.shape.size[2] / 2,
              ] as [number, number, number],
            })
          : ({
              kind: 'cylinderX' as const,
              halfLength: col.shape.length / 2,
              radius: col.shape.radius,
            });
      const frictionMu =
        col.contactMaterial === 'rubber'
          ? 0.95
          : col.contactMaterial === 'metal'
            ? 0.35
            : 0.3;
      adapter.createCollider({
        id: col.colliderId,
        bodyId: body.bodyId,
        shape,
        localTranslation: [...col.localPosition],
        localRotation: [...col.localRotation],
        frictionMu,
        restitution: 0.05,
        density: 0,
      });
    }
  }

  for (const joint of ir.movableJoints) {
    if (joint.kind === 'hinge') {
      adapter.createJoint({
        id: joint.jointId,
        kind: 'revolute',
        bodyA: joint.bodyA,
        bodyB: joint.bodyB,
        anchorA: [...joint.anchorA],
        anchorB: [...joint.anchorB],
        axisA: [...joint.axisA],
        axisB: [...joint.axisB],
        limits: joint.limit ? [joint.limit[0], joint.limit[1]] : undefined,
        contactsEnabled: true,
      });
    } else if (joint.kind === 'slider') {
      adapter.createJoint({
        id: joint.jointId,
        kind: 'prismatic',
        bodyA: joint.bodyA,
        bodyB: joint.bodyB,
        anchorA: [...joint.anchorA],
        anchorB: [...joint.anchorB],
        axis: [...joint.axisA],
        zeroOffsetM: joint.s1?.initialSeparationM ?? 0,
        limits: joint.limit ? [joint.limit[0], joint.limit[1]] : undefined,
        contactsEnabled: false,
      });
    }
  }
}

describe('PH03 + PH02: Fixed-Merge Mass/Inertia/Collider Equivalence & P1->Rapier P2 Handshake', () => {
  it('matches independent Python oracle on Reference Rover mass, cost, envelope, hashes, and every merged body inertia (relFrob <= 1e-5)', () => {
    const oracle = loadPythonOracle().referenceRover;
    const raw = readFixtureText('reference-rover.json');
    const res = validateAndAssembleMachine(raw);

    expect(res.ok, res.ok ? '' : JSON.stringify(res.errors)).toBe(true);
    if (!res.ok) return;

    const { ir, hashes } = res;

    // Exact match against Python oracle static totals & 3-level SHA-256 hashes
    expect(ir.metrics.totalMassKg).toBeCloseTo(oracle.totalMassKg, 9);
    expect(ir.metrics.totalCostCr).toBe(oracle.totalCostCr);
    expect(ir.bodies.length).toBe(oracle.bodyCount);
    expect(ir.metrics.envelopeM[0]).toBeCloseTo(oracle.boundingBox.size[0], 6);
    expect(ir.metrics.envelopeM[1]).toBeCloseTo(oracle.boundingBox.size[1], 6);
    expect(ir.metrics.envelopeM[2]).toBeCloseTo(oracle.boundingBox.size[2], 6);

    expect(hashes.rawMachineHash).toBe(oracle.hashes.rawMachineHash);
    expect(hashes.machineHash).toBe(oracle.hashes.machineHash);
    expect(hashes.physicsHash).toBe(oracle.hashes.physicsHash);

    // Match each merged rigid body by its sorted partIds set
    const oracleBodies = Object.values(oracle.bodies);
    expect(ir.bodies.length).toBe(oracleBodies.length);

    for (const body of ir.bodies) {
      const key = [...body.partIds].sort().join(',');
      const refBody = oracleBodies.find((b) => [...b.partIds].sort().join(',') === key);
      expect(refBody, `Missing oracle body for parts [${key}]`).toBeDefined();
      if (!refBody) continue;

      const massRelErr = Math.abs(body.massKg - refBody.massKg) / refBody.massKg;
      expect(massRelErr).toBeLessThanOrEqual(1e-5);

      const comErr = vec3Norm(vec3Sub(body.centerOfMass, refBody.comWorld));
      expect(comErr).toBeLessThanOrEqual(1e-6);

      const refTensor = flatten3x3(refBody.inertiaTensorWorld);
      const relFrob = mat3FrobeniusDiff(body.inertiaTensor, refTensor) / mat3FrobeniusNorm(refTensor);
      expect(relFrob).toBeLessThanOrEqual(1e-5);

      // Every collider must have density === 0 to prevent double-counting
      for (const col of body.colliders) {
        expect(col.density).toBe(0);
      }
    }
  });

  it('PH03: preserves external collision shapes and exact mass/COM/inertia across fixed merge of asymmetric L-bracket', () => {
    const lMachine = {
      schemaVersion: '1.0',
      catalogVersion: 'ground-1.1',
      name: 'PH03 L-Bracket Fixed Merge',
      root: 'armA',
      parts: [
        {
          id: 'armA',
          kind: 'box',
          pose: { p: [0, 0, 0], q: [0, 0, 0, 1] },
          material: 'AL6061',
          size: [0.4, 0.06, 0.06],
        },
        {
          id: 'armB',
          kind: 'box',
          pose: { p: [0.17, 0.13, 0], q: [0, 0, 0, 1] },
          material: 'STEEL',
          size: [0.06, 0.2, 0.06],
        },
        {
          id: 'comp',
          kind: 'computer',
          pose: { p: [-0.1, 0.045, 0], q: [0, 0, 0, 1] },
          sku: 'C1',
        },
      ],
      joints: [
        {
          id: 'jAB',
          kind: 'fixed',
          a: 'armA',
          b: 'armB',
          anchorA: [0.17, 0.03, 0],
          anchorB: [0, -0.1, 0],
        },
        {
          id: 'jComp',
          kind: 'fixed',
          a: 'armA',
          b: 'comp',
          anchorA: [-0.1, 0.03, 0],
          anchorB: [0, -0.015, 0],
        },
      ],
      actuators: [],
      sensors: [],
      controller: { registers: 1, program: [{ op: 'const', d: 0, value: 0 }] },
    };

    const res = validateAndAssembleMachine(JSON.stringify(lMachine));
    expect(res.ok, res.ok ? '' : JSON.stringify(res.errors)).toBe(true);
    if (!res.ok) return;

    // All 3 parts merged into 1 rigid body with 3 external colliders preserved
    expect(res.ir.bodies.length).toBe(1);
    const body = res.ir.bodies[0]!;
    expect(body.colliders.length).toBe(3);

    // Off-diagonal Ixy must be non-zero for asymmetric L-shape
    expect(Math.abs(body.inertiaTensor[1])).toBeGreaterThan(1e-3);

    // Verify collider world positions still match original part poses
    for (const part of lMachine.parts) {
      const col = body.colliders.find((c) => c.partId === part.id);
      expect(col).toBeDefined();
      if (!col) continue;
      const worldPos: Vec3 = [
        body.centerOfMass[0] + col.localPosition[0],
        body.centerOfMass[1] + col.localPosition[1],
        body.centerOfMass[2] + col.localPosition[2],
      ];
      expect(vec3Norm(vec3Sub(worldPos, part.pose.p as Vec3))).toBeLessThan(1e-9);
    }
  });

  it('PH02 via P1 Assembly: RapierPhysicsAdapter readback matches MachineIR inertia (relFrob <= 1e-5) for all bodies of Reference Rover, Walker, and Transformer S1', () => {
    for (const fixtureName of ['reference-rover.json', 'walker-4leg.json', 'transformer-s1.json']) {
      const res = validateAndAssembleMachine(readFixtureText(fixtureName));
      expect(res.ok, `${fixtureName}: ${res.ok ? '' : JSON.stringify(res.errors)}`).toBe(true);
      if (!res.ok) continue;

      const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
      try {
        loadMachineIntoAdapter(adapter, res.ir, 1.0);

        for (const body of res.ir.bodies) {
          const st = adapter.getBodyState(body.bodyId);
          const massRelErr = Math.abs(st.mass - body.massKg) / body.massKg;
          expect(massRelErr, `${fixtureName}/${body.bodyId} mass relErr`).toBeLessThanOrEqual(1e-5);

          const rbTensor = reconstructInertiaTensor(st.principalInertia, st.inertiaFrame);
          const relFrob =
            mat3FrobeniusDiff(rbTensor, body.inertiaTensor) / mat3FrobeniusNorm(body.inertiaTensor);
          expect(relFrob, `${fixtureName}/${body.bodyId} Rapier readback relFrob`).toBeLessThanOrEqual(
            1e-5,
          );
        }
      } finally {
        adapter.dispose();
      }
    }
  });

  it('P2 handshake: steps assembled Reference Rover and Transformer S1 in RapierPhysicsAdapter with finite state and deterministic checkpoint/restore', () => {
    for (const fixtureName of ['reference-rover.json', 'transformer-s1.json']) {
      const res = validateAndAssembleMachine(readFixtureText(fixtureName));
      expect(res.ok, `${fixtureName}: ${res.ok ? '' : JSON.stringify(res.errors)}`).toBe(true);
      if (!res.ok) continue;

      const adapter = new RapierPhysicsAdapter({ gravity: [0, -9.80665, 0] });
      try {
        // Static ground plane at y = 0 (top surface)
        adapter.createBody({
          id: 'ground',
          type: 'fixed',
          translation: [0, -0.5, 0],
        });
        adapter.createCollider({
          id: 'ground_col',
          bodyId: 'ground',
          shape: { kind: 'box', halfExtents: [20, 0.5, 20] },
          frictionMu: 0.85,
          restitution: 0.05,
        });

        // Place lowest point 5mm above ground (Section 5 #8)
        const yOffset = -res.ir.metrics.envelopeMin[1] + 0.005;
        loadMachineIntoAdapter(adapter, res.ir, yOffset);

        // Step 20 external ticks (40 substeps), take checkpoint at tick 10, verify exact restore
        for (let t = 0; t < 10; t++) {
          adapter.stepSubstep();
          adapter.stepSubstep();
        }
        const ckpt = adapter.takeCheckpoint();
        for (let t = 10; t < 20; t++) {
          adapter.stepSubstep();
          adapter.stepSubstep();
        }
        const statesAfterRun1 = res.ir.bodies.map((b: RigidBodyIR) => adapter.getBodyState(b.bodyId));

        // Verify all body poses/velocities are finite and haven't exploded
        for (const st of statesAfterRun1) {
          for (const v of [...st.translation, ...st.rotation, ...st.linvel, ...st.angvel]) {
            expect(Number.isFinite(v)).toBe(true);
          }
          expect(Math.abs(st.translation[1])).toBeLessThan(5.0);
        }

        // Restore checkpoint and re-run 10 ticks -> must match bit-for-bit
        adapter.restoreCheckpoint(ckpt);
        for (let t = 10; t < 20; t++) {
          adapter.stepSubstep();
          adapter.stepSubstep();
        }
        const statesAfterRun2 = res.ir.bodies.map((b: RigidBodyIR) => adapter.getBodyState(b.bodyId));
        expect(statesAfterRun2).toEqual(statesAfterRun1);
      } finally {
        adapter.dispose();
      }
    }
  });
});
