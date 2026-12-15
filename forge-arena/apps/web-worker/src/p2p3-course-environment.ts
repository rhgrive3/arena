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

/**
 * Coalesce only exactly collinear mm-grid stations in a canonical extruded strip.
 * Surface, material boundaries, collision normals and all sample heights are unchanged.
 * Noncanonical input falls back to the original mesh rather than guessing.
 */
export function compactCoplanarTerrainStrip(vertices:readonly number[],indices:readonly number[]):{vertices:Float32Array;indices:Uint32Array}{
  const original=()=>({vertices:Float32Array.from(vertices),indices:Uint32Array.from(indices)});
  const n=vertices.length/6;
  if(!Number.isInteger(n)||n<3||indices.length!==(n-1)*6)return original();
  const x0=vertices[0]!,x1=vertices[3]!;
  if(!(x1>x0))return original();
  const stations:{s:number;y:number;at:number}[]=[];
  for(let i=0;i<n;i++){
    const at=i*6,v=vertices.slice(at,at+6);
    const y=Math.round(v[1]!*1000),s=Math.round(-v[2]!*1000);
    if(!v.every(Number.isFinite)||!Number.isSafeInteger(y)||!Number.isSafeInteger(s)||
       v[0]!==x0||v[3]!==x1||v[1]!==v[4]||v[2]!==v[5]||
       Math.abs(v[1]!-y/1000)>1e-10||Math.abs(v[2]!+s/1000)>1e-10||
       (i>0&&s<=stations[i-1]!.s))return original();
    if(i<n-1){
      const expected=[i*2,i*2+1,i*2+3,i*2,i*2+3,i*2+2];
      if(!expected.every((v,j)=>indices[i*6+j]===v))return original();
    }
    stations.push({s,y,at});
  }
  const keep=[stations[0]!];
  for(let i=1;i<n-1;i++){
    const a=keep[keep.length-1]!,b=stations[i]!,c=stations[i+1]!;
    // All products are small integers for the canonical 44m course.
    const lhs=(b.y-a.y)*(c.s-b.s),rhs=(c.y-b.y)*(b.s-a.s);
    if(!Number.isSafeInteger(lhs)||!Number.isSafeInteger(rhs)||lhs!==rhs)keep.push(b);
  }
  keep.push(stations[n-1]!);
  if(keep.length===n)return original();
  const outV=new Float32Array(keep.length*6),outI=new Uint32Array((keep.length-1)*6);
  keep.forEach((v,i)=>outV.set(vertices.slice(v.at,v.at+6),i*6));
  for(let i=0;i<keep.length-1;i++)outI.set([i*2,i*2+1,i*2+3,i*2,i*2+3,i*2+2],i*6);
  return {vertices:outV,indices:outI};
}
export function createP2CourseEnvironment(bundle: CourseBundle, compactTerrain=false): EnvironmentSpec {
  const course = bundle.course;
  if (bundleCourse(course).courseHash !== bundle.courseHash) {
    throw new Error('P3 course hash does not match canonical course data');
  }
  const colliders: EnvironmentColliderSpec[] = course.terrain.segments.map((segment) => ({
    id: segment.id,
    kind: 'trimesh',
    ...(compactTerrain?compactCoplanarTerrainStrip(segment.vertices,segment.indices):{
      vertices: Float32Array.from(segment.vertices),indices: Uint32Array.from(segment.indices),
    }),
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
