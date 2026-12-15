import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';
import { loadEnvironmentIntoAdapter, SIM_SUBSTEP_DT } from '@forge-arena/sim-core';
import {
  buildCompetitionCourseFromParams, createLabCourse, createPractice01Course,
  generateCompetitionCourseSet, LAB_COURSE_IDS,
} from '@forge-arena/tracks';
import { P2WorkerSimSession, PROTOCOL_VERSION, TransferableBufferPool, type P2PostCallbacks } from '@forge-arena/web-worker';
import { createP2CourseEnvironment } from '../../apps/web-worker/src/p2p3-course-environment';

const courses = [
  createPractice01Course(),
  ...LAB_COURSE_IDS.map(createLabCourse),
  ...generateCompetitionCourseSet(42, buildCompetitionCourseFromParams).courses,
];
const machine = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../fixtures/machines/reference-rover.json'), 'utf8');

describe('canonical P3 courses in the real P2 Rapier environment', () => {
  for (const bundle of courses) {
    it(`loads every terrain segment and obstacle for ${bundle.course.id}`, () => {
      const env = createP2CourseEnvironment(bundle);
      expect(env.courseHash).toBe(bundle.courseHash);
      expect(env.spawnComXZ).toEqual([bundle.course.startPose.spawnXM, -bundle.course.startPose.spawnSM]);
      expect(env.colliders.map((c) => c.id)).toEqual([
        ...bundle.course.terrain.segments.map((s) => s.id),
        ...bundle.course.obstacles.map((o) => o.id),
      ]);
      for (let i = 0; i < bundle.course.terrain.segments.length; i++) {
        const segment = bundle.course.terrain.segments[i]!;
        const collider = env.colliders[i]!;
        expect(collider.kind).toBe('trimesh');
        if (collider.kind !== 'trimesh') throw new Error('terrain must be a mesh');
        expect(collider.vertices).toEqual(Float32Array.from(segment.vertices));
        expect(collider.indices).toEqual(Uint32Array.from(segment.indices));
        expect(collider.material).toBe(segment.material);
      }
      for (const obstacle of bundle.course.obstacles) {
        const collider = env.colliders.find((c) => c.id === obstacle.id)!;
        expect(collider.material).toBe(obstacle.material);
        if (obstacle.type === 'box' && collider.kind === 'box') {
          expect(collider.translation).toEqual([obstacle.xM, obstacle.yM, -obstacle.sM]);
          expect(collider.halfExtents).toEqual([obstacle.widthM / 2, obstacle.heightM / 2, obstacle.depthM / 2]);
        } else if (obstacle.type === 'convex' && collider.kind === 'convexHull') {
          expect(collider.points).toEqual(Float32Array.from(obstacle.vertices.flatMap((v) => [...v])));
          expect(collider.translation).toBeUndefined();
        } else {
          throw new Error('wrong physical obstacle shape');
        }
      }
      const adapter = new RapierPhysicsAdapter({ gravity: [0, -9.80665, 0], substepDt: SIM_SUBSTEP_DT });
      try {
        expect(loadEnvironmentIntoAdapter(adapter, env)).toEqual(new Set(env.colliders.map((c) => c.id)));
      } finally {
        adapter.dispose();
      }
    });
  }

  it('rejects mismatched hashes and simultaneous environment overrides', () => {
    const course = createPractice01Course();
    expect(() => createP2CourseEnvironment({ ...course, courseHash: '0'.repeat(64) })).toThrow();
    const session = new P2WorkerSimSession();
    const pool = new TransferableBufferPool(1);
    const load = { type: 'load' as const, protocolVersion: PROTOCOL_VERSION, workerEpoch: 1, runId: 'course', machineJsonBytes: machine, course };
    try {
      expect(() => session.load({ ...load, environment: createP2CourseEnvironment(course) }, 1, pool)).toThrow(/either a course or an environment/);
      expect(() => session.load({ ...load, config: { hashes: { courseHash: '0'.repeat(64) } } }, 1, pool)).toThrow(/courseHash conflicts/);
      expect(() => session.load({ ...load, config: { hashes: { physicsHash: '0'.repeat(64) } } }, 1, pool)).toThrow(/physicsHash conflicts/);
      const first = session.load(load, 1, pool);
      expect(first.snapshotLayout.bodyCount).toBeGreaterThan(0);
      const second = session.load(load, 1, pool);
      expect(second.stateDigest).toBe(first.stateDigest);
      const lab = session.load({ ...load, course: createLabCourse('lab-flat') }, 1, pool);
      expect(lab.stateDigest).not.toBe(first.stateDigest);
      const snapshots: number[] = [];
      const telemetryTicks: number[] = [];
      const callbacks: P2PostCallbacks = {
        isAborted: () => false,
        post: (msg, transfer) => {
          if (msg.type === 'snapshot') {
            const received = structuredClone(msg, { transfer: transfer ?? [] });
            expect(received.buffer.byteLength).toBeGreaterThan(0);
            snapshots.push(received.tick);
          } else if (msg.type === 'telemetry') {
            telemetryTicks.push(msg.telemetry.tick);
          } else if (msg.type === 'result') {
            throw new Error('unexpected early termination: ' + msg.result.reason);
          }
        },
      };
      session.stepTicks(12, 1, undefined, pool, callbacks);
      expect(snapshots).toEqual([4, 8, 12]);
      expect(telemetryTicks).toEqual([12]);
    } finally {
      session.dispose();
      pool.dispose();
    }
  });
});
