/**
 * FORGE ARENA — Deterministic Environment Fixtures & Adapter Loader (P2 Role 1)
 * Compliant with Design Spec v1.3 Sections 3.1, 6.3, 8.1, 8.2.
 * Pure deterministic module: pure deterministic simulation module (no browser, rendering, Node built-ins, wall clock, or PRNG globals).
 */

import {
  normalizeZero,
  quatRotateVec3,
  sha256Hex,
  vec3Cross,
  vec3Sub,
  type ReadonlyQuat,
  type ReadonlyVec3,
} from '@forge-arena/math';
import { serializeJcs } from '@forge-arena/protocol';
import { DEFAULT_RESTITUTION } from '@forge-arena/catalog';
import type { ActiveEventsMode, ColliderSpec, PhysicsAdapter } from '@forge-arena/physics-rapier';
import type {
  EnvironmentBoxColliderSpec,
  EnvironmentColliderSpec,
  EnvironmentSpec,
  EnvironmentTriMeshColliderSpec,
  StartAreaBounds,
  TerrainMaterial,
} from './types';

// ---------------------------------------------------------------------------
// Normative Material Friction Table (Spec 6.3)
// ---------------------------------------------------------------------------

export const TERRAIN_MATERIAL_MU: Readonly<Record<TerrainMaterial, number>> = Object.freeze({
  rubber: 0.95,
  metal: 0.35,
  polymer: 0.3,
  asphalt: 0.85,
  gravel: 0.55,
  wet: 0.35,
  rock: 0.75,
});

// ---------------------------------------------------------------------------
// Internal Validation & Canonical Hashing Helpers
// ---------------------------------------------------------------------------

const DEFAULT_SPAWN_COM_XZ: readonly [number, number] = Object.freeze([0, -2.0]);
const DEFAULT_START_AREA: StartAreaBounds = Object.freeze({
  minX: -2,
  maxX: 2,
  minZ: -4,
  maxZ: 0,
});
const IDENTITY_QUAT: ReadonlyQuat = Object.freeze([0, 0, 0, 1]);
const ZERO_VEC3: ReadonlyVec3 = Object.freeze([0, 0, 0]);
const SLAB_HALF_THICKNESS_M = 0.5;

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function assertFiniteNumber(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Expected finite number for ${label}, got ${value}`);
  }
}

function assertPositiveFinite(value: number, label: string): void {
  assertFiniteNumber(value, label);
  if (value <= 0) {
    throw new RangeError(`Expected positive number for ${label}, got ${value}`);
  }
}

function assertFiniteVec3(v: ReadonlyVec3, label: string): void {
  assertFiniteNumber(v[0], `${label}[0]`);
  assertFiniteNumber(v[1], `${label}[1]`);
  assertFiniteNumber(v[2], `${label}[2]`);
}

function assertFiniteQuat(q: ReadonlyQuat, label: string): void {
  assertFiniteNumber(q[0], `${label}[0]`);
  assertFiniteNumber(q[1], `${label}[1]`);
  assertFiniteNumber(q[2], `${label}[2]`);
  assertFiniteNumber(q[3], `${label}[3]`);
  const normSq = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
  if (normSq <= 1e-12) {
    throw new RangeError(`Quaternion ${label} must be non-zero`);
  }
}

function hashFloat32ArrayLE(arr: Float32Array): string {
  const bytes = new Uint8Array(arr.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < arr.length; i += 1) {
    const val = arr[i]!;
    view.setFloat32(i * 4, val === 0 ? 0 : val, true);
  }
  return sha256Hex(bytes);
}

function hashUint32ArrayLE(arr: Uint32Array): string {
  const bytes = new Uint8Array(arr.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < arr.length; i += 1) {
    view.setUint32(i * 4, arr[i]!, true);
  }
  return sha256Hex(bytes);
}

function computeEnvironmentCourseHash(spec: Omit<EnvironmentSpec, 'courseHash'>): string {
  const sortedColliders = [...spec.colliders].sort((a, b) => compareAscii(a.id, b.id));
  const canonicalColliders = sortedColliders.map((c) => {
    if (c.kind === 'box') {
      return {
        id: c.id,
        kind: c.kind,
        translation: c.translation,
        rotation: c.rotation ?? IDENTITY_QUAT,
        halfExtents: c.halfExtents,
        material: c.material,
        frictionMu: c.frictionMu ?? TERRAIN_MATERIAL_MU[c.material],
        restitution: c.restitution ?? DEFAULT_RESTITUTION,
      };
    }
    if (c.kind === 'trimesh') {
      return {
        id: c.id,
        kind: c.kind,
        translation: c.translation ?? ZERO_VEC3,
        rotation: c.rotation ?? IDENTITY_QUAT,
        vertexCount: c.vertices.length / 3,
        indexCount: c.indices.length,
        verticesSha256: hashFloat32ArrayLE(c.vertices),
        indicesSha256: hashUint32ArrayLE(c.indices),
        material: c.material,
        frictionMu: c.frictionMu ?? TERRAIN_MATERIAL_MU[c.material],
        restitution: c.restitution ?? DEFAULT_RESTITUTION,
        fixInternalEdges: c.fixInternalEdges ?? true,
      };
    }
    return {
      id: c.id,
      kind: c.kind,
      translation: c.translation ?? ZERO_VEC3,
      rotation: c.rotation ?? IDENTITY_QUAT,
      pointCount: c.points.length / 3,
      pointsSha256: hashFloat32ArrayLE(c.points),
      material: c.material,
      frictionMu: c.frictionMu ?? TERRAIN_MATERIAL_MU[c.material],
      restitution: c.restitution ?? DEFAULT_RESTITUTION,
    };
  });

  const payload = {
    id: spec.id,
    groundY: spec.groundY,
    spawnComXZ: spec.spawnComXZ,
    centerlineX: spec.centerlineX,
    startArea: spec.startArea,
    colliders: canonicalColliders,
  };
  return sha256Hex(serializeJcs(payload));
}

function finalizeEnvironmentSpec(spec: Omit<EnvironmentSpec, 'courseHash'>): EnvironmentSpec {
  return {
    ...spec,
    courseHash: computeEnvironmentCourseHash(spec),
  };
}

function validateTriMeshUpwardWinding(collider: EnvironmentTriMeshColliderSpec): void {
  const { id, vertices, indices } = collider;
  if (vertices.length < 9 || vertices.length % 3 !== 0) {
    throw new RangeError(
      `TriMesh collider "${id}" vertices length must be a multiple of 3 and >= 9, got ${vertices.length}`,
    );
  }
  if (indices.length < 3 || indices.length % 3 !== 0) {
    throw new RangeError(
      `TriMesh collider "${id}" indices length must be a multiple of 3 and >= 3, got ${indices.length}`,
    );
  }

  for (let i = 0; i < vertices.length; i += 1) {
    assertFiniteNumber(vertices[i]!, `trimesh[${id}].vertices[${i}]`);
  }

  const vertexCount = vertices.length / 3;
  const rotation = collider.rotation ?? IDENTITY_QUAT;
  assertFiniteQuat(rotation, `trimesh[${id}].rotation`);

  for (let t = 0; t < indices.length; t += 3) {
    const i0 = indices[t]!;
    const i1 = indices[t + 1]!;
    const i2 = indices[t + 2]!;
    if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
      throw new RangeError(
        `TriMesh collider "${id}" triangle ${t / 3} has out-of-bounds index (${i0}, ${i1}, ${i2}) for vertexCount=${vertexCount}`,
      );
    }

    const v0: ReadonlyVec3 = [vertices[i0 * 3]!, vertices[i0 * 3 + 1]!, vertices[i0 * 3 + 2]!];
    const v1: ReadonlyVec3 = [vertices[i1 * 3]!, vertices[i1 * 3 + 1]!, vertices[i1 * 3 + 2]!];
    const v2: ReadonlyVec3 = [vertices[i2 * 3]!, vertices[i2 * 3 + 1]!, vertices[i2 * 3 + 2]!];

    const e1 = vec3Sub(v1, v0);
    const e2 = vec3Sub(v2, v0);
    const localNormal = vec3Cross(e1, e2);
    const worldNormal =
      collider.rotation !== undefined ? quatRotateVec3(rotation, localNormal) : localNormal;

    if (!Number.isFinite(worldNormal[1]) || worldNormal[1] <= 0) {
      throw new Error(
        `TriMesh collider "${id}" triangle ${t / 3} does not have upward (+Y) CCW winding (normalY=${worldNormal[1]})`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Environment Fixture Factories
// ---------------------------------------------------------------------------

/**
 * Flat asphalt slab with top surface at `groundY` (default 0).
 * Default spawn COM XZ is [0, -2.0] with startArea covering X [-2, 2] and Z [-4, 0].
 */
export function createFlatAsphaltEnvironment(options?: {
  id?: string;
  groundY?: number;
  spawnComXZ?: readonly [number, number];
  lengthM?: number;
  widthM?: number;
}): EnvironmentSpec {
  const id = options?.id ?? 'flat-asphalt';
  const groundY = normalizeZero(options?.groundY ?? 0);
  const spawnComXZ: readonly [number, number] = options?.spawnComXZ
    ? [normalizeZero(options.spawnComXZ[0]), normalizeZero(options.spawnComXZ[1])]
    : DEFAULT_SPAWN_COM_XZ;
  const lengthM = options?.lengthM ?? 200;
  const widthM = options?.widthM ?? 40;

  assertFiniteNumber(groundY, 'groundY');
  assertFiniteNumber(spawnComXZ[0], 'spawnComXZ[0]');
  assertFiniteNumber(spawnComXZ[1], 'spawnComXZ[1]');
  assertPositiveFinite(lengthM, 'lengthM');
  assertPositiveFinite(widthM, 'widthM');

  const groundSlab: EnvironmentBoxColliderSpec = {
    id: 'env_ground_asphalt',
    kind: 'box',
    translation: [spawnComXZ[0], groundY - SLAB_HALF_THICKNESS_M, spawnComXZ[1]],
    rotation: IDENTITY_QUAT,
    halfExtents: [widthM / 2, SLAB_HALF_THICKNESS_M, lengthM / 2],
    material: 'asphalt',
    frictionMu: TERRAIN_MATERIAL_MU.asphalt,
    restitution: DEFAULT_RESTITUTION,
  };

  return finalizeEnvironmentSpec({
    id,
    groundY,
    spawnComXZ,
    centerlineX: 0,
    startArea: DEFAULT_START_AREA,
    colliders: [groundSlab],
  });
}

/**
 * Inclined plane environment for hill-hold and rollback-to-climb verification tests.
 * Positive `angleDeg` tilts the forward (-Z) direction upward (+Y).
 */
export function createSlopeEnvironment(
  angleDeg: number,
  material: TerrainMaterial = 'asphalt',
): EnvironmentSpec {
  assertFiniteNumber(angleDeg, 'angleDeg');
  if (Math.abs(angleDeg) >= 85) {
    throw new RangeError(`Slope angleDeg must be strictly within (-85, 85), got ${angleDeg}`);
  }

  const cleanAngle = normalizeZero(angleDeg);
  const rad = (cleanAngle * Math.PI) / 180;
  const halfAngle = rad / 2;
  // Rotation around +X by +rad tilts -Z (forward) upward toward +Y and normal (0,1,0) toward +Z.
  const slopeQuat: ReadonlyQuat = [normalizeZero(Math.sin(halfAngle)), 0, 0, Math.cos(halfAngle)];

  const spawnComXZ = DEFAULT_SPAWN_COM_XZ;
  const halfWidth = 20;
  const halfLength = 60;

  // Top surface passes through (spawnComXZ[0], 0, spawnComXZ[1]).
  // Center is offset downward along the rotated surface normal by SLAB_HALF_THICKNESS_M.
  const centerY = -SLAB_HALF_THICKNESS_M * Math.cos(rad);
  const centerZ = spawnComXZ[1] - SLAB_HALF_THICKNESS_M * Math.sin(rad);

  // Elevate nominal spawn groundY slightly on non-zero slopes so horizontal rovers spawn
  // without front/rear wheel penetration before settling onto the inclined plane.
  const groundY = normalizeZero(Math.abs(Math.tan(rad)) * 0.6);

  const slopeSlab: EnvironmentBoxColliderSpec = {
    id: 'env_slope_plane',
    kind: 'box',
    translation: [spawnComXZ[0], normalizeZero(centerY), normalizeZero(centerZ)],
    rotation: slopeQuat,
    halfExtents: [halfWidth, SLAB_HALF_THICKNESS_M, halfLength],
    material,
    frictionMu: TERRAIN_MATERIAL_MU[material],
    restitution: DEFAULT_RESTITUTION,
  };

  return finalizeEnvironmentSpec({
    id: `slope-${cleanAngle}deg-${material}`,
    groundY,
    spawnComXZ,
    centerlineX: 0,
    startArea: DEFAULT_START_AREA,
    colliders: [slopeSlab],
  });
}

/**
 * Flat ground + rigid vertical wall in front of the rover (along -Z) for stall tests.
 * `wallZ` specifies the Z coordinate of the wall face facing the rover (default -3.5 m).
 */
export function createWallStallEnvironment(
  wallZ = -3.5,
  material: TerrainMaterial = 'asphalt',
): EnvironmentSpec {
  assertFiniteNumber(wallZ, 'wallZ');
  const cleanWallZ = normalizeZero(wallZ);
  const spawnComXZ = DEFAULT_SPAWN_COM_XZ;

  const wallHalfDepth = 0.25;
  const wallHalfHeight = 2.0;
  const wallHalfWidth = 20.0;
  const wallCenterZ =
    cleanWallZ <= spawnComXZ[1] ? cleanWallZ - wallHalfDepth : cleanWallZ + wallHalfDepth;

  const groundSlab: EnvironmentBoxColliderSpec = {
    id: 'env_ground',
    kind: 'box',
    translation: [spawnComXZ[0], -SLAB_HALF_THICKNESS_M, spawnComXZ[1]],
    rotation: IDENTITY_QUAT,
    halfExtents: [20, SLAB_HALF_THICKNESS_M, 100],
    material,
    frictionMu: TERRAIN_MATERIAL_MU[material],
    restitution: DEFAULT_RESTITUTION,
  };

  const wallBox: EnvironmentBoxColliderSpec = {
    id: 'env_wall',
    kind: 'box',
    translation: [0, wallHalfHeight, normalizeZero(wallCenterZ)],
    rotation: IDENTITY_QUAT,
    halfExtents: [wallHalfWidth, wallHalfHeight, wallHalfDepth],
    material,
    frictionMu: TERRAIN_MATERIAL_MU[material],
    restitution: DEFAULT_RESTITUTION,
  };

  return finalizeEnvironmentSpec({
    id: `wall-stall-z${cleanWallZ}-${material}`,
    groundY: 0,
    spawnComXZ,
    centerlineX: 0,
    startArea: DEFAULT_START_AREA,
    colliders: [groundSlab, wallBox],
  });
}

/**
 * Flat horizontal tri-mesh composed of shared-vertex 50mm strips along Z with upward (+Y)
 * CCW winding and `FIX_INTERNAL_EDGES` enabled by default to test ghost-collision prevention.
 */
export function createFlatTriMeshEnvironment(options?: {
  lengthM?: number;
  widthM?: number;
  stripSizeM?: number;
  material?: TerrainMaterial;
  fixInternalEdges?: boolean;
}): EnvironmentSpec {
  const lengthM = options?.lengthM ?? 40;
  const widthM = options?.widthM ?? 20;
  const stripSizeM = options?.stripSizeM ?? 0.05;
  const material: TerrainMaterial = options?.material ?? 'asphalt';
  const fixInternalEdges = options?.fixInternalEdges ?? true;

  assertPositiveFinite(lengthM, 'lengthM');
  assertPositiveFinite(widthM, 'widthM');
  assertPositiveFinite(stripSizeM, 'stripSizeM');

  const stripCount = Math.max(1, Math.round(lengthM / stripSizeM));
  const actualLengthM = stripCount * stripSizeM;
  const halfWidth = widthM / 2;
  const spawnComXZ = DEFAULT_SPAWN_COM_XZ;
  const zStart = spawnComXZ[1] - actualLengthM / 2;

  const rowCount = stripCount + 1;
  const vertices = new Float32Array(rowCount * 2 * 3);
  for (let i = 0; i < rowCount; i += 1) {
    const z = zStart + i * stripSizeM;
    const leftBase = i * 6;
    vertices[leftBase] = -halfWidth;
    vertices[leftBase + 1] = 0;
    vertices[leftBase + 2] = z;

    const rightBase = leftBase + 3;
    vertices[rightBase] = halfWidth;
    vertices[rightBase + 1] = 0;
    vertices[rightBase + 2] = z;
  }

  const indices = new Uint32Array(stripCount * 2 * 3);
  for (let i = 0; i < stripCount; i += 1) {
    const a = i * 2; // (-halfW, 0, z_i)
    const b = i * 2 + 1; // (+halfW, 0, z_i)
    const c = (i + 1) * 2; // (-halfW, 0, z_{i+1})
    const d = (i + 1) * 2 + 1; // (+halfW, 0, z_{i+1})

    const idxBase = i * 6;
    // CCW upward (+Y) normals: (c - a) x (b - a) = (0, +dz * W, 0)
    indices[idxBase] = a;
    indices[idxBase + 1] = c;
    indices[idxBase + 2] = b;

    // CCW upward (+Y) normals: (c - b) x (d - b) = (0, +dz * W, 0)
    indices[idxBase + 3] = b;
    indices[idxBase + 4] = c;
    indices[idxBase + 5] = d;
  }

  const triMeshCollider: EnvironmentTriMeshColliderSpec = {
    id: 'env_ground_trimesh',
    kind: 'trimesh',
    translation: ZERO_VEC3,
    rotation: IDENTITY_QUAT,
    vertices,
    indices,
    material,
    frictionMu: TERRAIN_MATERIAL_MU[material],
    restitution: DEFAULT_RESTITUTION,
    fixInternalEdges,
  };

  return finalizeEnvironmentSpec({
    id: `flat-trimesh-${Math.round(stripSizeM * 1000)}mm-${material}`,
    groundY: 0,
    spawnComXZ,
    centerlineX: 0,
    startArea: DEFAULT_START_AREA,
    colliders: [triMeshCollider],
  });
}

// ---------------------------------------------------------------------------
// Environment Adapter Loader
// ---------------------------------------------------------------------------

/**
 * Loads an EnvironmentSpec into a PhysicsAdapter by creating fixed rigid bodies
 * and colliders in canonical sorted collider ID order.
 * Validates finite numeric values and upward (+Y) CCW winding on all tri-meshes.
 * Returns the Set of created environment collider IDs.
 */
export function loadEnvironmentIntoAdapter(
  adapter: PhysicsAdapter,
  env: EnvironmentSpec,
  defaultRestitution: number = DEFAULT_RESTITUTION,
  activeEvents: ActiveEventsMode = 'all',
): Set<string> {
  assertFiniteNumber(env.groundY, 'env.groundY');
  assertFiniteNumber(env.spawnComXZ[0], 'env.spawnComXZ[0]');
  assertFiniteNumber(env.spawnComXZ[1], 'env.spawnComXZ[1]');
  assertFiniteNumber(env.centerlineX, 'env.centerlineX');
  assertFiniteNumber(defaultRestitution, 'defaultRestitution');
  if (defaultRestitution < 0 || defaultRestitution > 1) {
    throw new RangeError(`defaultRestitution must be in [0, 1], got ${defaultRestitution}`);
  }

  const sortedColliders: EnvironmentColliderSpec[] = [...env.colliders].sort((a, b) =>
    compareAscii(a.id, b.id),
  );

  const createdColliderIds = new Set<string>();

  for (const collider of sortedColliders) {
    if (!collider.id || collider.id.length === 0) {
      throw new Error('Environment collider ID must be non-empty');
    }
    if (createdColliderIds.has(collider.id)) {
      throw new Error(`Duplicate environment collider ID: "${collider.id}"`);
    }

    const translation = collider.translation ?? ZERO_VEC3;
    const rotation = collider.rotation ?? IDENTITY_QUAT;
    assertFiniteVec3(translation, `collider[${collider.id}].translation`);
    assertFiniteQuat(rotation, `collider[${collider.id}].rotation`);

    const frictionMu = collider.frictionMu ?? TERRAIN_MATERIAL_MU[collider.material];
    assertFiniteNumber(frictionMu, `collider[${collider.id}].frictionMu`);
    if (frictionMu < 0) {
      throw new RangeError(
        `Environment collider "${collider.id}" frictionMu must be >= 0, got ${frictionMu}`,
      );
    }

    const restitution = collider.restitution ?? defaultRestitution;
    assertFiniteNumber(restitution, `collider[${collider.id}].restitution`);
    if (restitution < 0 || restitution > 1) {
      throw new RangeError(
        `Environment collider "${collider.id}" restitution must be in [0, 1], got ${restitution}`,
      );
    }

    let colliderSpec: ColliderSpec;
    const bodyId = `env_body:${collider.id}`;

    if (collider.kind === 'box') {
      assertFiniteVec3(collider.halfExtents, `collider[${collider.id}].halfExtents`);
      assertPositiveFinite(collider.halfExtents[0], `collider[${collider.id}].halfExtents[0]`);
      assertPositiveFinite(collider.halfExtents[1], `collider[${collider.id}].halfExtents[1]`);
      assertPositiveFinite(collider.halfExtents[2], `collider[${collider.id}].halfExtents[2]`);

      colliderSpec = {
        id: collider.id,
        bodyId,
        shape: {
          kind: 'box',
          halfExtents: collider.halfExtents,
        },
        localTranslation: ZERO_VEC3,
        localRotation: IDENTITY_QUAT,
        frictionMu,
        restitution,
        activeEvents,
      };
    } else if (collider.kind === 'trimesh') {
      validateTriMeshUpwardWinding(collider);
      colliderSpec = {
        id: collider.id,
        bodyId,
        shape: {
          kind: 'trimesh',
          vertices: collider.vertices,
          indices: collider.indices,
        },
        localTranslation: ZERO_VEC3,
        localRotation: IDENTITY_QUAT,
        frictionMu,
        restitution,
        activeEvents,
        trimeshFlags: {
          fixInternalEdges: collider.fixInternalEdges ?? true,
        },
      };
    } else {
      if (collider.points.length < 12 || collider.points.length % 3 !== 0) {
        throw new RangeError(
          `ConvexHull collider "${collider.id}" points length must be a multiple of 3 and >= 12, got ${collider.points.length}`,
        );
      }
      for (let i = 0; i < collider.points.length; i += 1) {
        assertFiniteNumber(collider.points[i]!, `convexHull[${collider.id}].points[${i}]`);
      }
      colliderSpec = {
        id: collider.id,
        bodyId,
        shape: {
          kind: 'convexHull',
          points: collider.points,
        },
        localTranslation: ZERO_VEC3,
        localRotation: IDENTITY_QUAT,
        frictionMu,
        restitution,
        activeEvents,
      };
    }

    adapter.createBody({
      id: bodyId,
      type: 'fixed',
      translation,
      rotation,
    });
    adapter.createCollider(colliderSpec);
    createdColliderIds.add(collider.id);
  }

  return createdColliderIds;
}
