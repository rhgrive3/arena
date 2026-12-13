/**
 * Exact Procedural 3D Machine Part Geometries, GeometryCache, and InstancedMesh Batching
 * for FORGE ARENA v1.3.
 *
 * Coordinate convention (Spec v1.3 Section 3.1):
 *   Right-handed: +X right, +Y up, -Z forward.
 *   All cylinders, tubes, wheels, and S1 slider components are aligned along local +X.
 *
 * Strictly read-only visualization layer (Spec v1.3 Sections 3.1, 3.2, 4, 10.1, 11).
 */

import * as THREE from 'three';
import {
  BATTERIES,
  COMPUTERS,
  SLIDER_S1_SPEC,
  WHEELS,
  computeMotorHousingSizeM,
  type BatterySku,
  type ComputerSku,
  type GearRatio,
  type MotorSku,
  type WheelSku,
} from '@forge-arena/catalog';
import type { ReadonlyVec3, Vec3 } from '@forge-arena/math';

export const DEFAULT_RADIAL_SEGMENTS = 24;

// ---------------------------------------------------------------------------
// Internal Geometry Helpers
// ---------------------------------------------------------------------------

interface MergePiece {
  readonly geometry: THREE.BufferGeometry;
  readonly materialIndex: number;
}

/**
 * Merges multiple indexed or non-indexed BufferGeometries into a single indexed
 * BufferGeometry with material groups preserved. Disposes temporary inputs if `disposeInputs` is true.
 */
function mergeGroupedGeometries(
  pieces: readonly MergePiece[],
  disposeInputs = true,
): THREE.BufferGeometry {
  let totalVertices = 0;
  let totalIndices = 0;

  const prepared: {
    pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
    norm: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
    uv: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null;
    index: THREE.BufferAttribute | null;
    vertexCount: number;
    indexCount: number;
    materialIndex: number;
  }[] = [];

  for (const piece of pieces) {
    const geom = piece.geometry;
    const pos = geom.getAttribute('position');
    if (!pos) continue;
    if (!geom.getAttribute('normal')) {
      geom.computeVertexNormals();
    }
    const norm = geom.getAttribute('normal');
    const uv = geom.getAttribute('uv') ?? null;
    const index = geom.getIndex();
    const vertexCount = pos.count;
    const indexCount = index ? index.count : vertexCount;
    prepared.push({
      pos,
      norm,
      uv,
      index,
      vertexCount,
      indexCount,
      materialIndex: piece.materialIndex,
    });
    totalVertices += vertexCount;
    totalIndices += indexCount;
  }

  const positions = new Float32Array(totalVertices * 3);
  const normals = new Float32Array(totalVertices * 3);
  const uvs = new Float32Array(totalVertices * 2);
  const indices =
    totalVertices > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

  const merged = new THREE.BufferGeometry();
  let vOffset = 0;
  let iOffset = 0;

  for (const item of prepared) {
    for (let v = 0; v < item.vertexCount; v++) {
      const dst3 = (vOffset + v) * 3;
      positions[dst3] = item.pos.getX(v);
      positions[dst3 + 1] = item.pos.getY(v);
      positions[dst3 + 2] = item.pos.getZ(v);

      normals[dst3] = item.norm.getX(v);
      normals[dst3 + 1] = item.norm.getY(v);
      normals[dst3 + 2] = item.norm.getZ(v);

      const dst2 = (vOffset + v) * 2;
      if (item.uv) {
        uvs[dst2] = item.uv.getX(v);
        uvs[dst2 + 1] = item.uv.getY(v);
      } else {
        uvs[dst2] = 0;
        uvs[dst2 + 1] = 0;
      }
    }

    const groupStart = iOffset;
    if (item.index) {
      for (let i = 0; i < item.indexCount; i++) {
        indices[iOffset++] = item.index.getX(i) + vOffset;
      }
    } else {
      for (let i = 0; i < item.vertexCount; i++) {
        indices[iOffset++] = vOffset + i;
      }
    }
    merged.addGroup(groupStart, item.indexCount, item.materialIndex);
    vOffset += item.vertexCount;
  }

  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();

  if (disposeInputs) {
    for (const piece of pieces) {
      piece.geometry.dispose();
    }
  }

  return merged;
}

/** Creates a solid cylinder aligned along local +X axis (`[-length/2, +length/2]` on X). */
export function createCylinderXGeometry(
  length: number,
  radius: number,
  radialSegments = DEFAULT_RADIAL_SEGMENTS,
): THREE.BufferGeometry {
  const geom = new THREE.CylinderGeometry(radius, radius, length, radialSegments, 1, false);
  geom.rotateZ(-Math.PI / 2);
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

// ---------------------------------------------------------------------------
// Exact Part Geometry Builders (Spec Sections 3.1, 3.2, 4)
// ---------------------------------------------------------------------------

/** Exact box / ballast geometry with dimensions `size: [sx, sy, sz]` (m). */
export function createBoxGeometry(size: ReadonlyVec3): THREE.BufferGeometry {
  const geom = new THREE.BoxGeometry(size[0], size[1], size[2]);
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Exact hollow ring/tube geometry aligned along local +X axis (`[-length/2, +length/2]`).
 * Outer radius = `outerRadius`, inner radius = `outerRadius - wall`.
 * Watertight right-handed outward normals on outer wall, inner wall, and both annular end caps.
 */
export function createTubeGeometry(
  length: number,
  outerRadius: number,
  wall: number,
  radialSegments = DEFAULT_RADIAL_SEGMENTS,
): THREE.BufferGeometry {
  const segs = Math.max(8, Math.floor(radialSegments));
  const innerRadius = Math.max(0.0005, outerRadius - wall);
  const halfLen = length * 0.5;

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const pushVertex = (
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
  ): number => {
    const idx = positions.length / 3;
    positions.push(x, y, z);
    normals.push(nx, ny, nz);
    uvs.push(u, v);
    return idx;
  };

  // 1. Outer cylindrical surface (outward normal = (0, cos, sin))
  const outerBase = positions.length / 3;
  for (let i = 0; i <= segs; i++) {
    const u = i / segs;
    const theta = u * Math.PI * 2;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    pushVertex(-halfLen, outerRadius * c, outerRadius * s, 0, c, s, 0, u);
    pushVertex(halfLen, outerRadius * c, outerRadius * s, 0, c, s, 1, u);
  }
  for (let i = 0; i < segs; i++) {
    const v00 = outerBase + i * 2;
    const v10 = v00 + 1;
    const v01 = v00 + 2;
    const v11 = v00 + 3;
    indices.push(v00, v01, v11, v00, v11, v10);
  }

  // 2. Inner cylindrical surface (inward normal = (0, -cos, -sin))
  const innerBase = positions.length / 3;
  for (let i = 0; i <= segs; i++) {
    const u = i / segs;
    const theta = u * Math.PI * 2;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    pushVertex(-halfLen, innerRadius * c, innerRadius * s, 0, -c, -s, 0, u);
    pushVertex(halfLen, innerRadius * c, innerRadius * s, 0, -c, -s, 1, u);
  }
  for (let i = 0; i < segs; i++) {
    const v00 = innerBase + i * 2;
    const v10 = v00 + 1;
    const v01 = v00 + 2;
    const v11 = v00 + 3;
    indices.push(v00, v11, v01, v00, v10, v11);
  }

  // 3. +X annular end cap (normal = (+1, 0, 0))
  const capPosBase = positions.length / 3;
  for (let i = 0; i <= segs; i++) {
    const u = i / segs;
    const theta = u * Math.PI * 2;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const riFrac = innerRadius / outerRadius;
    pushVertex(halfLen, innerRadius * c, innerRadius * s, 1, 0, 0, 0.5 + 0.5 * riFrac * c, 0.5 + 0.5 * riFrac * s);
    pushVertex(halfLen, outerRadius * c, outerRadius * s, 1, 0, 0, 0.5 + 0.5 * c, 0.5 + 0.5 * s);
  }
  for (let i = 0; i < segs; i++) {
    const in0 = capPosBase + i * 2;
    const out0 = in0 + 1;
    const in1 = in0 + 2;
    const out1 = in0 + 3;
    indices.push(in0, out0, out1, in0, out1, in1);
  }

  // 4. -X annular end cap (normal = (-1, 0, 0))
  const capNegBase = positions.length / 3;
  for (let i = 0; i <= segs; i++) {
    const u = i / segs;
    const theta = u * Math.PI * 2;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const riFrac = innerRadius / outerRadius;
    pushVertex(-halfLen, innerRadius * c, innerRadius * s, -1, 0, 0, 0.5 + 0.5 * riFrac * c, 0.5 + 0.5 * riFrac * s);
    pushVertex(-halfLen, outerRadius * c, outerRadius * s, -1, 0, 0, 0.5 + 0.5 * c, 0.5 + 0.5 * s);
  }
  for (let i = 0; i < segs; i++) {
    const in0 = capNegBase + i * 2;
    const out0 = in0 + 1;
    const in1 = in0 + 2;
    const out1 = in0 + 3;
    indices.push(in0, out1, out0, in0, in1, out1);
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Outer-cylinder collision approximation geometry for a hollow tube (Spec Section 3.2:
 * "tubeの衝突形状はV1では外径の円柱、その近似は仕様書とビューアに表示").
 */
export function createTubeApproxColliderGeometry(
  length: number,
  outerRadius: number,
  radialSegments = DEFAULT_RADIAL_SEGMENTS,
): THREE.BufferGeometry {
  const geom = createCylinderXGeometry(length, outerRadius, radialSegments);
  geom.userData.isTubeOuterCylinderApprox = true;
  return geom;
}

export interface WheelDimensions {
  readonly radiusM: number;
  readonly widthM: number;
}

/**
 * Procedural wheel geometry along local +X axis matching exact catalog `radiusM` & `widthM`.
 * Multi-material BufferGeometry:
 *   - materialIndex 0: treaded rubber tire (outer envelope = exact radiusM x widthM)
 *   - materialIndex 1: machined alloy rim, central hub, 5 radial spokes, and 1 bold
 *                      reference spoke/bar so wheel rotation is unmistakably visible.
 */
export function createWheelGeometry(
  skuOrDims: WheelSku | WheelDimensions,
  radialSegments = DEFAULT_RADIAL_SEGMENTS,
): THREE.BufferGeometry {
  const dims = typeof skuOrDims === 'string' ? WHEELS[skuOrDims] : skuOrDims;
  const r = dims.radiusM;
  const w = dims.widthM;

  const rimRadius = r * 0.62;
  const tireWall = r - rimRadius;
  const treadLugHeight = Math.min(r * 0.035, 0.005);
  const carcassOuterRadius = r - treadLugHeight;

  const pieces: MergePiece[] = [];

  // 1. Rubber tire carcass (hollow ring from rimRadius to carcassOuterRadius)
  const tireCarcass = createTubeGeometry(w, carcassOuterRadius, carcassOuterRadius - rimRadius, radialSegments);
  pieces.push({ geometry: tireCarcass, materialIndex: 0 });

  // 2. Circumferential tread lugs staying strictly within outer radius `r` and width `w`
  const lugCount = 12;
  const lugThickness = treadLugHeight;
  const lugArcWidth = (2 * Math.PI * r) / (lugCount * 2.4);
  const lugSpanX = w * 0.88;
  for (let i = 0; i < lugCount; i++) {
    const theta = (i / lugCount) * Math.PI * 2;
    const lug = new THREE.BoxGeometry(lugSpanX, lugThickness, lugArcWidth);
    const centerR = carcassOuterRadius + lugThickness * 0.5;
    // Box local +Y points radially outward at angle theta around +X
    lug.rotateX(theta);
    lug.translate(0, centerR * Math.cos(theta), centerR * Math.sin(theta));
    pieces.push({ geometry: lug, materialIndex: 0 });
  }

  // 3. Recessed alloy rim cylinder (slightly narrower than tire width for realistic sidewall profile)
  const rimWidth = w * 0.78;
  const rimBandWall = Math.max(0.004, rimRadius * 0.16);
  const rimRing = createTubeGeometry(rimWidth, rimRadius, rimBandWall, radialSegments);
  pieces.push({ geometry: rimRing, materialIndex: 1 });

  // 4. Central wheel hub
  const hubRadius = rimRadius * 0.34;
  const hubWidth = w * 0.92;
  const hub = createCylinderXGeometry(hubWidth, hubRadius, 16);
  pieces.push({ geometry: hub, materialIndex: 1 });

  // 5. Five radial spokes + asymmetric thickness on spoke 0 for instant rotation legibility
  const spokeCount = 5;
  const spokeLen = rimRadius - rimBandWall * 0.6 - hubRadius * 0.5;
  const spokeCenterR = hubRadius * 0.5 + spokeLen * 0.5;
  const spokeDepthX = w * 0.68;
  for (let i = 0; i < spokeCount; i++) {
    const theta = (i / spokeCount) * Math.PI * 2;
    const isPrimary = i === 0;
    const spokeWidthTangential = isPrimary ? Math.max(0.014, r * 0.14) : Math.max(0.008, r * 0.08);
    const spoke = new THREE.BoxGeometry(spokeDepthX, spokeLen, spokeWidthTangential);
    spoke.rotateX(theta);
    spoke.translate(0, spokeCenterR * Math.cos(theta), spokeCenterR * Math.sin(theta));
    pieces.push({ geometry: spoke, materialIndex: 1 });
  }

  // 6. Recessed inner web disc (ensures wheel is visually solid through the center)
  const webDisc = createCylinderXGeometry(w * 0.18, rimRadius * 0.92, radialSegments);
  pieces.push({ geometry: webDisc, materialIndex: 1 });

  const merged = mergeGroupedGeometries(pieces, true);
  // Keep tireWall reference used for clarity in metadata
  merged.userData.wheelRadiusM = r;
  merged.userData.wheelWidthM = w;
  merged.userData.tireSidewallM = tireWall;
  return merged;
}

export interface MotorGeometryParts {
  /** Exact collision & housing box [sx, sy, sz] where sx = baseX + 0.02 + 0.001 * ratio. */
  readonly housing: THREE.BufferGeometry;
  /**
   * Visual-only output shaft boss on the +X face (Spec Sections 3.2 & 11:
   * visual fastener/boss detail; not part of the physics collision box).
   */
  readonly shaftBoss: THREE.BufferGeometry;
  readonly sizeM: Vec3;
  /** Local X center offset of the visual shaft boss relative to motor origin. */
  readonly shaftBossOffsetXM: number;
  readonly shaftBossLengthM: number;
  readonly shaftBossRadiusM: number;
}

/**
 * Exact motor + gearbox housing geometry using `computeMotorHousingSizeM(sku, ratio)`
 * from `@forge-arena/catalog`, plus a small visual output shaft boss on the +X face.
 */
export function createMotorGeometry(sku: MotorSku, ratio: GearRatio): MotorGeometryParts {
  const sizeM = computeMotorHousingSizeM(sku, ratio);
  const housing = createBoxGeometry(sizeM);

  const shaftBossRadiusM = Math.min(sizeM[1], sizeM[2]) * 0.18;
  const shaftBossLengthM = 0.008;
  const shaftBoss = createCylinderXGeometry(shaftBossLengthM, shaftBossRadiusM, 16);
  shaftBoss.userData.isVisualFastenerDetail = true;
  shaftBoss.userData.physicsApproximationNote =
    'Visual output shaft boss only; physics collider is the exact motor housing box.';

  return {
    housing,
    shaftBoss,
    sizeM,
    shaftBossOffsetXM: sizeM[0] * 0.5 + shaftBossLengthM * 0.5,
    shaftBossLengthM,
    shaftBossRadiusM,
  };
}

/** Exact battery housing box from `@forge-arena/catalog`. */
export function createBatteryGeometry(sku: BatterySku): THREE.BufferGeometry {
  return createBoxGeometry(BATTERIES[sku].sizeM);
}

/** Exact computer enclosure box from `@forge-arena/catalog`. */
export function createComputerGeometry(sku: ComputerSku): THREE.BufferGeometry {
  return createBoxGeometry(COMPUTERS[sku].sizeM);
}

/**
 * Exact S1 linear slider barrel geometry along local +X axis (Spec Sections 3.2 & 4):
 * L = 0.20 m, Ro = 0.025 m, Ri = 0.014 m.
 */
export function createS1BarrelGeometry(
  radialSegments = DEFAULT_RADIAL_SEGMENTS,
): THREE.BufferGeometry {
  const { lengthM, outerRadiusM, innerRadiusM } = SLIDER_S1_SPEC.outer;
  return createTubeGeometry(lengthM, outerRadiusM, outerRadiusM - innerRadiusM, radialSegments);
}

/** Exact S1 linear slider barrel outer-cylinder collider geometry (L = 0.20 m, R = 0.025 m). */
export function createS1BarrelColliderGeometry(
  radialSegments = DEFAULT_RADIAL_SEGMENTS,
): THREE.BufferGeometry {
  const { lengthM, outerRadiusM } = SLIDER_S1_SPEC.outer;
  return createCylinderXGeometry(lengthM, outerRadiusM, radialSegments);
}

/**
 * Exact S1 linear slider rod geometry along local +X axis (Spec Sections 3.2 & 4):
 * L = 0.19 m, R = 0.012 m.
 */
export function createS1RodGeometry(
  radialSegments = DEFAULT_RADIAL_SEGMENTS,
): THREE.BufferGeometry {
  const { lengthM, outerRadiusM } = SLIDER_S1_SPEC.rod;
  return createCylinderXGeometry(lengthM, outerRadiusM, radialSegments);
}

/** Counts triangles in a BufferGeometry (indexed or non-indexed). */
export function countGeometryTriangles(geometry: THREE.BufferGeometry): number {
  const index = geometry.getIndex();
  if (index) {
    return Math.floor(index.count / 3);
  }
  const pos = geometry.getAttribute('position');
  return pos ? Math.floor(pos.count / 3) : 0;
}

// ---------------------------------------------------------------------------
// Shared GeometryCache with Refcounting & Dispose (Spec Section 10.1)
// ---------------------------------------------------------------------------

interface GeometryCacheEntry {
  readonly geometry: THREE.BufferGeometry;
  refCount: number;
}

export class GeometryCache {
  private readonly entries = new Map<string, GeometryCacheEntry>();
  private disposed = false;

  /**
   * Acquires a cached geometry by canonical `key` (creating it via `factory` on cache miss)
   * and increments its refcount.
   */
  public acquire(key: string, factory: () => THREE.BufferGeometry): THREE.BufferGeometry {
    if (this.disposed) {
      throw new Error(`GeometryCache has already been disposed (requested key: ${key})`);
    }
    const existing = this.entries.get(key);
    if (existing) {
      existing.refCount += 1;
      return existing.geometry;
    }
    const geometry = factory();
    this.entries.set(key, { geometry, refCount: 1 });
    return geometry;
  }

  /** Decrements refcount for `key` and disposes the BufferGeometry when refcount hits 0. */
  public release(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount === 0) {
      entry.geometry.dispose();
      this.entries.delete(key);
    }
  }

  public getRefCount(key: string): number {
    return this.entries.get(key)?.refCount ?? 0;
  }

  public has(key: string): boolean {
    return this.entries.has(key);
  }

  public get size(): number {
    return this.entries.size;
  }

  /** Disposes all cached BufferGeometries. */
  public dispose(): void {
    if (this.disposed) return;
    for (const entry of this.entries.values()) {
      entry.geometry.dispose();
    }
    this.entries.clear();
    this.disposed = true;
  }
}

/** Deterministic cache key helpers so identical shapes share a single GPU BufferGeometry. */
export function boxGeometryKey(size: ReadonlyVec3): string {
  return `box:${size[0].toFixed(6)}:${size[1].toFixed(6)}:${size[2].toFixed(6)}`;
}

export function tubeGeometryKey(length: number, outerRadius: number, wall: number): string {
  return `tube:${length.toFixed(6)}:${outerRadius.toFixed(6)}:${wall.toFixed(6)}`;
}

export function cylinderXGeometryKey(length: number, radius: number): string {
  return `cylX:${length.toFixed(6)}:${radius.toFixed(6)}`;
}

export function wheelGeometryKey(radiusM: number, widthM: number): string {
  return `wheel:${radiusM.toFixed(6)}:${widthM.toFixed(6)}`;
}

export function motorShaftGeometryKey(lengthM: number, radiusM: number): string {
  return `motor_shaft:${lengthM.toFixed(6)}:${radiusM.toFixed(6)}`;
}

// ---------------------------------------------------------------------------
// InstancedMesh Batching Helper (Spec Section 10.1)
// ---------------------------------------------------------------------------

export interface InstancedPartMember {
  readonly partId: string;
  readonly partKind: string;
  readonly bodyIndex: number;
  readonly localMatrix: THREE.Matrix4;
}

export interface InstancedPartBatch {
  readonly mesh: THREE.InstancedMesh;
  readonly geometryKey: string;
  readonly members: readonly InstancedPartMember[];
  readonly trianglesPerInstance: number;
  /** Updates a single instance's matrix without mutating source data. */
  setMemberMatrix(instanceIndex: number, matrix: THREE.Matrix4): void;
  /** Marks instanceMatrix dirty and recomputes dynamic bounding box/sphere (Spec Section 10.1). */
  commitTransforms(): void;
}

/**
 * Creates a `THREE.InstancedMesh` batch for `members.length > 1` identical parts
 * (boxes, wheels, tubes) with per-instance metadata for raycast picking and dynamic bounds updates.
 */
export function createInstancedPartBatch(
  geometry: THREE.BufferGeometry,
  geometryKey: string,
  material: THREE.Material | THREE.Material[],
  members: readonly InstancedPartMember[],
): InstancedPartBatch {
  if (members.length < 2) {
    throw new RangeError(
      `createInstancedPartBatch requires at least 2 members, got ${members.length}`,
    );
  }

  const mesh = new THREE.InstancedMesh(geometry, material, members.length);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.frustumCulled = true;
  mesh.name = `instanced_${geometryKey}`;

  const first = members[0]!;
  mesh.userData = {
    isInstancedBatch: true,
    partId: first.partId,
    partKind: first.partKind,
    bodyIndex: first.bodyIndex,
    instancePartIds: members.map((m) => m.partId),
    instancePartKinds: members.map((m) => m.partKind),
    instanceBodyIndices: members.map((m) => m.bodyIndex),
  };

  const white = new THREE.Color(0xffffff);
  for (let i = 0; i < members.length; i++) {
    const member = members[i]!;
    mesh.setMatrixAt(i, member.localMatrix);
    mesh.setColorAt(i, white);
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) {
    mesh.instanceColor.needsUpdate = true;
  }
  mesh.computeBoundingBox();
  mesh.computeBoundingSphere();

  const trianglesPerInstance = countGeometryTriangles(geometry);

  return {
    mesh,
    geometryKey,
    members,
    trianglesPerInstance,
    setMemberMatrix(instanceIndex: number, matrix: THREE.Matrix4): void {
      mesh.setMatrixAt(instanceIndex, matrix);
    },
    commitTransforms(): void {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingBox();
      mesh.computeBoundingSphere();
    },
  };
}
