/**
 * P3 canonical course -> P2 physical environment.
 * Keep this bridge in the worker workspace: neither deterministic core needs
 * to depend on the other. Course geometry is never regenerated here.
 */
import { bundleCourse, type CourseBundle } from '@forge-arena/tracks';
import type { EnvironmentColliderSpec, EnvironmentSpec } from '@forge-arena/sim-core';

export function createP2CourseEnvironment(bundle: CourseBundle): EnvironmentSpec {
  const course = bundle.course;
  if (bundleCourse(course).courseHash !== bundle.courseHash) {
    throw new Error('P3 course hash does not match canonical course data');
  }
  const colliders: EnvironmentColliderSpec[] = course.terrain.segments.map((segment) => ({
    id: segment.id,
    kind: 'trimesh',
    vertices: Float32Array.from(segment.vertices),
    indices: Uint32Array.from(segment.indices),
    material: segment.material,
    fixInternalEdges: true,
  }));
  for (const obstacle of course.obstacles) {
    if (obstacle.type === 'box') {
      colliders.push({
        id: obstacle.id,
        kind: 'box',
        translation: [obstacle.xM, obstacle.yM, -obstacle.sM],
        rotation: obstacle.rotation,
        halfExtents: [obstacle.widthM / 2, obstacle.heightM / 2, obstacle.depthM / 2],
        material: obstacle.material,
      });
    } else {
      // The track's convex vertices are already in world coordinates.
      colliders.push({
        id: obstacle.id,
        kind: 'convexHull',
        points: Float32Array.from(obstacle.vertices.flatMap((v) => [...v])),
        material: obstacle.material,
      });
    }
  }
  if (new Set(colliders.map((c) => c.id)).size !== colliders.length) {
    throw new Error('Duplicate P3 course collider ID');
  }
  return {
    id: course.id,
    courseHash: bundle.courseHash,
    groundY: course.startPose.groundYM,
    spawnComXZ: [course.startPose.spawnXM, -course.startPose.spawnSM],
    centerlineX: 0,
    startArea: { minX: -course.terrain.halfWidthM, maxX: course.terrain.halfWidthM, minZ: -4, maxZ: 0 },
    colliders,
  };
}
