/**
 * P3 canonical course -> P2 physical environment.
 * Keep this bridge in the worker workspace: neither deterministic core needs
 * to depend on the other. Course geometry is never regenerated here.
 */
import { bundleCourse, createLabCourse, LAB_COURSE_IDS, createPractice01Course, generateCompetitionCourseSet, buildCompetitionCourseFromParams, COMPETITION_COURSE_IDS, type CompetitionCourseId, type CourseBundle, type LabCourseId } from '@forge-arena/tracks';
import { TERRAIN_OPEN_1_RULESET, TERRAIN_OPEN_1_RULESET_HASH } from '@forge-arena/catalog';
import { sha256Hex } from '@forge-arena/math';
import { serializeJcs } from '@forge-arena/protocol';

export function resolveCourseRulesetHash(bundle: CourseBundle): string {
  const course = bundle.course;
  if (course.kind === 'lab') {
    if (!LAB_COURSE_IDS.includes(course.id as LabCourseId)) throw new Error('INVALID_INPUT: unsupported LAB course');
    if (createLabCourse(course.id as LabCourseId).courseHash !== bundle.courseHash) {
      throw new Error('INVALID_INPUT: LAB course does not match canonical definition');
    }
    return sha256Hex(serializeJcs({ baseRulesetHash: TERRAIN_OPEN_1_RULESET_HASH, rulesetId: course.rulesetId, limits: course.limits }));
  }
  if (course.rulesetId !== TERRAIN_OPEN_1_RULESET.id) throw new Error('INVALID_INPUT: unsupported canonical course ruleset');
  return TERRAIN_OPEN_1_RULESET_HASH;
}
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

/** Shared canonical course selector for the worker and renderer. */
export function resolveCourseForRun(courseId: string, seed?: number): CourseBundle {
  if (courseId === 'practice-01') {
    if (seed !== undefined) throw new Error('Fixed practice course cannot use seed');
    return createPractice01Course();
  }
  if (LAB_COURSE_IDS.includes(courseId as LabCourseId)) {
    if (seed !== undefined) throw new Error('Fixed LAB course cannot use seed');
    return createLabCourse(courseId as LabCourseId);
  }
  if (!COMPETITION_COURSE_IDS.includes(courseId as CompetitionCourseId)) throw new Error('Unknown course: ' + courseId);
  const bundle = generateCompetitionCourseSet(seed ?? 101, buildCompetitionCourseFromParams).courses.find((c) => c.course.id === courseId);
  if (!bundle) throw new Error('Competition course not generated: ' + courseId);
  return bundle;
}
