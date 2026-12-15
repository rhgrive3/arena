/**
 * FORGE ARENA — Three.js Course Scene Renderer
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 8.2, 10.1, and 11.
 *
 * Read-only visualization strictly derived from the exact `CourseData`
 * geometry used by physics. Never alters simulation state or scoring.
 */

import * as THREE from 'three';
import {
  sampleCourseTerrainHeight,
  type CourseBoxObstacle,
  type CourseConvexObstacle,
  type CourseData,
  type CourseGate,
  type CourseObstacle,
  type TerrainMaterialId,
} from './course-data';

// ============================================================================
// Public Types & Options
// ============================================================================

export interface CourseSceneOptions {
  /** Maximum longitudinal chunk length in meters for frustum culling (default: 8m). */
  readonly maxChunkLengthM?: number;
  /** Initial visibility of the Y = limits.fallY debug grid (default: false). */
  readonly showFallPlane?: boolean;
  /** Disable procedural canvas PBR textures even when `document` exists (default: false). */
  readonly disableProceduralTextures?: boolean;
  /** Optional OPEN artwork. This view owns and disposes the returned maps. */
  readonly paintAsphalt?: () => THREE.CanvasTexture;
  readonly paintGate?: (gate: CourseGate) => THREE.CanvasTexture;
}

export interface CourseSceneStats {
  readonly chunkCount: number;
  readonly obstacleCount: number;
  readonly gateCount: number;
  readonly triangleCount: number;
}

// ============================================================================
// Industrial Motorsport Visual Palette (Spec Section 11)
// ============================================================================

interface SurfaceStyleSpec {
  readonly colorHex: number;
  readonly roughness: number;
  readonly metalness: number;
  readonly baseRgb: readonly [number, number, number];
  readonly accentRgb: readonly [number, number, number];
}

const SURFACE_STYLES: Readonly<Record<TerrainMaterialId, SurfaceStyleSpec>> = Object.freeze({
  asphalt: {
    colorHex: 0x2d323a,
    roughness: 0.84,
    metalness: 0.06,
    baseRgb: [45, 50, 58],
    accentRgb: [62, 68, 78],
  },
  rock: {
    colorHex: 0x625d56,
    roughness: 0.9,
    metalness: 0.04,
    baseRgb: [98, 93, 86],
    accentRgb: [122, 115, 104],
  },
  gravel: {
    colorHex: 0x7c705e,
    roughness: 0.94,
    metalness: 0.02,
    baseRgb: [124, 112, 94],
    accentRgb: [152, 138, 115],
  },
  wet: {
    colorHex: 0x1e2833,
    roughness: 0.22,
    metalness: 0.28,
    baseRgb: [30, 40, 51],
    accentRgb: [58, 78, 98],
  },
});

const GATE_STATE_COLORS = Object.freeze({
  upcoming: { color: 0x64748b, emissive: 0x1e293b, emissiveIntensity: 0.25 },
  active: { color: 0xf59e0b, emissive: 0xd97706, emissiveIntensity: 0.95 },
  cleared: { color: 0x22c55e, emissive: 0x15803d, emissiveIntensity: 0.65 },
  goalUpcoming: { color: 0xe2e8f0, emissive: 0x475569, emissiveIntensity: 0.35 },
  goalActive: { color: 0xf97316, emissive: 0xea580c, emissiveIntensity: 1.0 },
  goalCleared: { color: 0x10b981, emissive: 0x059669, emissiveIntensity: 0.85 },
});

// ============================================================================
// Deterministic Procedural Canvas Texture Helpers (Safe Node Fallback)
// ============================================================================

function hash2d(x: number, y: number, seed: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  return ((h ^ (h >>> 16)) >>> 0) / 0xffffffff;
}

function createCanvas2D(
  width: number,
  height: number,
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return null;
  }
  return { canvas, ctx };
}

function createProceduralSurfaceTexture(
  material: TerrainMaterialId,
): THREE.CanvasTexture | null {
  const created = createCanvas2D(128, 128);
  if (!created) {
    return null;
  }
  const { canvas, ctx } = created;
  const style = SURFACE_STYLES[material];
  const [br, bg, bb] = style.baseRgb;
  const [ar, ag, ab] = style.accentRgb;
  const seed =
    material === 'asphalt' ? 11 : material === 'rock' ? 23 : material === 'gravel' ? 37 : 53;

  ctx.fillStyle = `rgb(${br}, ${bg}, ${bb})`;
  ctx.fillRect(0, 0, 128, 128);

  if (material === 'asphalt') {
    // Fine mineral aggregate speckle + subtle longitudinal wear bands
    for (let y = 0; y < 128; y += 2) {
      for (let x = 0; x < 128; x += 2) {
        const n = hash2d(x, y, seed);
        if (n > 0.62) {
          const k = (n - 0.62) / 0.38;
          const r = Math.round(br + (ar - br) * k);
          const g = Math.round(bg + (ag - bg) * k);
          const b = Math.round(bb + (ab - bb) * k);
          ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
          ctx.fillRect(x, y, 2, 2);
        }
      }
    }
  } else if (material === 'rock') {
    // Stratified stone grain and subtle fractures
    for (let i = 0; i < 64; i++) {
      const x = Math.floor(hash2d(i, 1, seed) * 128);
      const y = Math.floor(hash2d(i, 2, seed) * 128);
      const w = 8 + Math.floor(hash2d(i, 3, seed) * 26);
      const h = 4 + Math.floor(hash2d(i, 4, seed) * 14);
      const k = hash2d(i, 5, seed);
      const r = Math.round(br * 0.85 + (ar - br * 0.85) * k);
      const g = Math.round(bg * 0.85 + (ag - bg * 0.85) * k);
      const b = Math.round(bb * 0.85 + (ab - bb * 0.85) * k);
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.55)`;
      ctx.fillRect(x, y, w, h);
    }
  } else if (material === 'gravel') {
    // Loose multi-tone pebbles
    for (let i = 0; i < 260; i++) {
      const x = hash2d(i, 1, seed) * 128;
      const y = hash2d(i, 2, seed) * 128;
      const rad = 1.2 + hash2d(i, 3, seed) * 2.6;
      const k = hash2d(i, 4, seed);
      const r = Math.round(br * 0.78 + (ar - br * 0.78) * k);
      const g = Math.round(bg * 0.78 + (ag - bg * 0.78) * k);
      const b = Math.round(bb * 0.78 + (ab - bb * 0.78) * k);
      ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
      ctx.beginPath();
      ctx.arc(x, y, rad, 0, Math.PI * 2);
      ctx.fill();
    }
  } else {
    // Wet surface: dark glossy asphalt with subtle reflective sheen streaks
    for (let i = 0; i < 24; i++) {
      const x = hash2d(i, 1, seed) * 128;
      const y = hash2d(i, 2, seed) * 128;
      const rx = 10 + hash2d(i, 3, seed) * 24;
      const ry = 6 + hash2d(i, 4, seed) * 16;
      ctx.fillStyle = `rgba(${ar}, ${ag}, ${ab}, 0.32)`;
      ctx.beginPath();
      ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function createPlaqueTexture(
  label: string,
  sublabel: string,
  isGoal: boolean,
): THREE.CanvasTexture | null {
  const created = createCanvas2D(256, 64);
  if (!created) {
    return null;
  }
  const { canvas, ctx } = created;

  // High-contrast industrial motorsport plaque
  ctx.fillStyle = isGoal ? '#0f172a' : '#181c22';
  ctx.fillRect(0, 0, 256, 64);

  // Subtle top accent bar
  ctx.fillStyle = isGoal ? '#f97316' : '#94a3b8';
  ctx.fillRect(0, 0, 256, 6);

  // Border
  ctx.strokeStyle = isGoal ? '#f97316' : '#475569';
  ctx.lineWidth = 3;
  ctx.strokeRect(2, 2, 252, 60);

  if (isGoal) {
    // Subtle checkered edge blocks on goal banner
    const cell = 8;
    for (let row = 0; row < 6; row++) {
      for (let col = 0; col < 2; col++) {
        ctx.fillStyle = (row + col) % 2 === 0 ? '#f8fafc' : '#1e293b';
        ctx.fillRect(8 + col * cell, 10 + row * cell, cell, cell);
        ctx.fillRect(256 - 8 - (col + 1) * cell, 10 + row * cell, cell, cell);
      }
    }
  }

  ctx.fillStyle = '#f8fafc';
  ctx.font = '700 24px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 128, 28);

  ctx.fillStyle = '#cbd5e1';
  ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(sublabel, 128, 50);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function createCheckeredStripTexture(
  cellsX: number,
  cellsY: number,
  lightHex: string,
  darkHex: string,
): THREE.CanvasTexture | null {
  const created = createCanvas2D(256, 32);
  if (!created) {
    return null;
  }
  const { canvas, ctx } = created;
  const cw = 256 / cellsX;
  const ch = 32 / cellsY;
  for (let y = 0; y < cellsY; y++) {
    for (let x = 0; x < cellsX; x++) {
      ctx.fillStyle = (x + y) % 2 === 0 ? lightHex : darkHex;
      ctx.fillRect(x * cw, y * ch, cw + 0.5, ch + 0.5);
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

// ============================================================================
// Geometry Triangle Counter
// ============================================================================

function countGeometryTriangles(geometry: THREE.BufferGeometry): number {
  if (geometry.index) {
    return Math.floor(geometry.index.count / 3);
  }
  const pos = geometry.getAttribute('position');
  return pos ? Math.floor(pos.count / 3) : 0;
}

// ============================================================================
// CourseSceneView
// ============================================================================

interface GateVisualHandle {
  readonly gate: CourseGate;
  readonly indicatorMaterial: THREE.MeshStandardMaterial;
  readonly clearedBadgeMesh: THREE.Mesh;
}

/**
 * Builds and manages the Three.js scene graph for a FORGE ARENA `CourseData`.
 */
export class CourseSceneView {
  public readonly group: THREE.Group;
  public readonly course: CourseData;

  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];
  private readonly ownedTextures: THREE.Texture[] = [];
  private readonly surfaceMaterials = new Map<TerrainMaterialId, THREE.MeshStandardMaterial>();
  private readonly gateHandles: GateVisualHandle[] = [];

  private fallPlaneGrid: THREE.LineSegments | null = null;
  private chunkCount = 0;
  private obstacleCount = 0;
  private gateCount = 0;
  private triangleCount = 0;
  private disposed = false;

  constructor(course: CourseData, options: CourseSceneOptions = {}) {
    this.course = course;
    this.group = new THREE.Group();
    this.group.name = `course:${course.id}`;

    const maxChunkLengthM = Math.max(1, options.maxChunkLengthM ?? 8);
    const useProceduralTextures = !(options.disableProceduralTextures ?? false);

    this.initSurfaceMaterials(useProceduralTextures, options.paintAsphalt);
    this.buildTerrainChunks(maxChunkLengthM);
    this.buildObstacles();
    this.buildBoundaryLines();
    this.buildStartLine(useProceduralTextures);
    this.buildRunoutMarkings();
    this.buildGates(useProceduralTextures, options.paintGate);
    this.buildFallPlaneGrid(options.showFallPlane ?? false);

    // Highlight gate 0 as initial active target when gates exist
    if (this.gateHandles.length > 0) {
      this.highlightGate(0);
    }
  }

  private trackGeometry<T extends THREE.BufferGeometry>(geom: T): T {
    this.ownedGeometries.push(geom);
    return geom;
  }

  private trackMaterial<T extends THREE.Material>(mat: T): T {
    this.ownedMaterials.push(mat);
    return mat;
  }

  private trackTexture<T extends THREE.Texture>(tex: T): T {
    this.ownedTextures.push(tex);
    return tex;
  }

  private initSurfaceMaterials(useProceduralTextures: boolean, paint?: CourseSceneOptions['paintAsphalt']): void {
    const materialIds: readonly TerrainMaterialId[] = ['asphalt', 'rock', 'gravel', 'wet'];
    for (const id of materialIds) {
      const spec = SURFACE_STYLES[id];
      const map = useProceduralTextures
        ? (id==='asphalt' && paint ? paint() : createProceduralSurfaceTexture(id))
        : null;
      if (map) {
        this.trackTexture(map);
      }
      const mat = this.trackMaterial(
        new THREE.MeshStandardMaterial({
          color: map ? 0xffffff : spec.colorHex,
          map,
          roughness: spec.roughness,
          metalness: spec.metalness,
        }),
      );
      mat.name = `course-surface:${id}`;
      this.surfaceMaterials.set(id, mat);
    }
  }

  private getSurfaceMaterial(id: TerrainMaterialId): THREE.MeshStandardMaterial {
    const mat = this.surfaceMaterials.get(id);
    if (!mat) {
      throw new Error(`Missing initialized surface material for "${id}"`);
    }
    return mat;
  }

  // --------------------------------------------------------------------------
  // 1. Chunked Terrain Meshes per Material Zone (Spec 8.2 & 10.1)
  // --------------------------------------------------------------------------

  private buildTerrainChunks(maxChunkLengthM: number): void {
    const terrainGroup = new THREE.Group();
    terrainGroup.name = 'course-terrain';

    const { terrain } = this.course;
    const stepM = terrain.sampleStepMm / 1000;
    const maxSamplesPerChunk = Math.max(1, Math.round(maxChunkLengthM / stepM));

    for (let zIdx = 0; zIdx < terrain.materialZones.length; zIdx++) {
      const zone = terrain.materialZones[zIdx]!;
      const material = this.getSurfaceMaterial(zone.material);

      for (
        let startIdx = zone.startSampleIndex;
        startIdx < zone.endSampleIndex;
        startIdx += maxSamplesPerChunk
      ) {
        const endIdx = Math.min(startIdx + maxSamplesPerChunk, zone.endSampleIndex);
        if (endIdx <= startIdx) {
          continue;
        }

        const chunkVertexCount = (endIdx - startIdx + 1) * 2;
        const positions = new Float32Array(chunkVertexCount * 3);
        const uvs = new Float32Array(chunkVertexCount * 2);

        for (let i = startIdx; i <= endIdx; i++) {
          const localRow = i - startIdx;
          const vLeft = terrain.vertices[2 * i]!;
          const vRight = terrain.vertices[2 * i + 1]!;

          const pOff = localRow * 6;
          positions[pOff] = vLeft[0];
          positions[pOff + 1] = vLeft[1];
          positions[pOff + 2] = vLeft[2];
          positions[pOff + 3] = vRight[0];
          positions[pOff + 4] = vRight[1];
          positions[pOff + 5] = vRight[2];

          const sM = -vLeft[2];
          const uvOff = localRow * 4;
          uvs[uvOff] = 0;
          uvs[uvOff + 1] = sM * 0.5;
          uvs[uvOff + 2] = this.course.widthM * 0.5;
          uvs[uvOff + 3] = sM * 0.5;
        }

        const stripCount = endIdx - startIdx;
        const indices = new Uint32Array(stripCount * 6);
        for (let s = 0; s < stripCount; s++) {
          const l0 = 2 * s;
          const r0 = 2 * s + 1;
          const l1 = 2 * (s + 1);
          const r1 = 2 * (s + 1) + 1;
          const iOff = s * 6;
          // Exact same +Y upward winding and L0->R1 diagonal as CourseData
          indices[iOff] = l0;
          indices[iOff + 1] = r0;
          indices[iOff + 2] = r1;
          indices[iOff + 3] = l0;
          indices[iOff + 4] = r1;
          indices[iOff + 5] = l1;
        }

        const geom = this.trackGeometry(new THREE.BufferGeometry());
        geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
        geom.setIndex(new THREE.BufferAttribute(indices, 1));
        geom.computeVertexNormals();
        geom.computeBoundingBox();
        geom.computeBoundingSphere();

        const mesh = new THREE.Mesh(geom, material);
        mesh.name = `terrain-chunk:${zone.material}:${startIdx}-${endIdx}`;
        mesh.frustumCulled = true;
        mesh.receiveShadow = true;
        mesh.castShadow = false;

        terrainGroup.add(mesh);
        this.chunkCount++;
        this.triangleCount += countGeometryTriangles(geom);
      }
    }

    this.group.add(terrainGroup);
  }

  // --------------------------------------------------------------------------
  // 2. Exact Obstacle Meshes from CourseData (Spec Section 8.2)
  // --------------------------------------------------------------------------

  private buildObstacles(): void {
    const obstacleGroup = new THREE.Group();
    obstacleGroup.name = 'course-obstacles';

    for (const obs of this.course.obstacles) {
      const mesh = this.createObstacleMesh(obs);
      obstacleGroup.add(mesh);
      this.obstacleCount++;
      this.triangleCount += countGeometryTriangles(mesh.geometry);
    }

    this.group.add(obstacleGroup);
  }

  private createObstacleMesh(obs: CourseObstacle): THREE.Mesh {
    const material = this.getSurfaceMaterial(obs.material);
    if (obs.type === 'box') {
      return this.createBoxObstacleMesh(obs, material);
    }
    return this.createConvexObstacleMesh(obs, material);
  }

  private createBoxObstacleMesh(
    obs: CourseBoxObstacle,
    material: THREE.MeshStandardMaterial,
  ): THREE.Mesh {
    const geom = this.trackGeometry(
      new THREE.BoxGeometry(obs.size[0], obs.size[1], obs.size[2]),
    );
    geom.computeBoundingBox();
    geom.computeBoundingSphere();

    const mesh = new THREE.Mesh(geom, material);
    mesh.name = `obstacle:${obs.id}`;
    mesh.position.set(obs.center[0], obs.center[1], obs.center[2]);
    mesh.quaternion.set(obs.rotation[0], obs.rotation[1], obs.rotation[2], obs.rotation[3]);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = true;
    return mesh;
  }

  private createConvexObstacleMesh(
    obs: CourseConvexObstacle,
    material: THREE.MeshStandardMaterial,
  ): THREE.Mesh {
    // Build non-indexed triangles directly from exact CourseData vertices & triangles
    // so each frustum face has crisp flat shading while matching physics 1:1.
    const triCount = obs.triangles.length;
    const positions = new Float32Array(triCount * 9);
    const uvs = new Float32Array(triCount * 6);

    for (let t = 0; t < triCount; t++) {
      const [ia, ib, ic] = obs.triangles[t]!;
      const va = obs.vertices[ia]!;
      const vb = obs.vertices[ib]!;
      const vc = obs.vertices[ic]!;

      const pOff = t * 9;
      positions[pOff] = va[0];
      positions[pOff + 1] = va[1];
      positions[pOff + 2] = va[2];
      positions[pOff + 3] = vb[0];
      positions[pOff + 4] = vb[1];
      positions[pOff + 5] = vb[2];
      positions[pOff + 6] = vc[0];
      positions[pOff + 7] = vc[1];
      positions[pOff + 8] = vc[2];

      const uvOff = t * 6;
      uvs[uvOff] = va[0];
      uvs[uvOff + 1] = -va[2];
      uvs[uvOff + 2] = vb[0];
      uvs[uvOff + 3] = -vb[2];
      uvs[uvOff + 4] = vc[0];
      uvs[uvOff + 5] = -vc[2];
    }

    const geom = this.trackGeometry(new THREE.BufferGeometry());
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    geom.computeBoundingSphere();

    const mesh = new THREE.Mesh(geom, material);
    mesh.name = `obstacle:${obs.id}`;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = true;
    return mesh;
  }

  // --------------------------------------------------------------------------
  // 3. Visible Course Boundary Lines at X = ±widthHalfM (s = 0..44m)
  // --------------------------------------------------------------------------

  private buildBoundaryLines(): void {
    const boundaryGroup = new THREE.Group();
    boundaryGroup.name = 'course-boundaries';

    const { terrain, limits } = this.course;
    const stripWidth = 0.06;
    const yOffset = 0.006;

    const lineMat = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0xe2e8f0,
        emissive: 0x334155,
        emissiveIntensity: 0.25,
        roughness: 0.55,
        metalness: 0.1,
      }),
    );

    const sides: readonly number[] = [-limits.widthHalfM, limits.widthHalfM];
    for (const edgeX of sides) {
      const sign = edgeX < 0 ? -1 : 1;
      // Place ribbon flush along outer edge [edgeX, edgeX + sign * stripWidth]
      const xInner = edgeX;
      const xOuter = edgeX + sign * stripWidth;
      const xMin = Math.min(xInner, xOuter);
      const xMax = Math.max(xInner, xOuter);

      const sampleCount = terrain.sampleCount;
      const positions = new Float32Array(sampleCount * 2 * 3);
      for (let i = 0; i < sampleCount; i++) {
        const vRef = terrain.vertices[2 * i]!;
        const y = vRef[1] + yOffset;
        const z = vRef[2];
        const off = i * 6;
        positions[off] = xMin;
        positions[off + 1] = y;
        positions[off + 2] = z;
        positions[off + 3] = xMax;
        positions[off + 4] = y;
        positions[off + 5] = z;
      }

      const stripCount = sampleCount - 1;
      const indices = new Uint32Array(stripCount * 6);
      for (let i = 0; i < stripCount; i++) {
        const l0 = 2 * i;
        const r0 = 2 * i + 1;
        const l1 = 2 * (i + 1);
        const r1 = 2 * (i + 1) + 1;
        const off = i * 6;
        indices[off] = l0;
        indices[off + 1] = r0;
        indices[off + 2] = r1;
        indices[off + 3] = l0;
        indices[off + 4] = r1;
        indices[off + 5] = l1;
      }

      const geom = this.trackGeometry(new THREE.BufferGeometry());
      geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geom.setIndex(new THREE.BufferAttribute(indices, 1));
      geom.computeVertexNormals();
      geom.computeBoundingBox();
      geom.computeBoundingSphere();

      const mesh = new THREE.Mesh(geom, lineMat);
      mesh.name = edgeX < 0 ? 'boundary-left' : 'boundary-right';
      mesh.frustumCulled = true;
      mesh.receiveShadow = true;
      boundaryGroup.add(mesh);
      this.triangleCount += countGeometryTriangles(geom);
    }

    this.group.add(boundaryGroup);
  }

  // --------------------------------------------------------------------------
  // 4. Start Line Marker at s = startPose.sM (2m)
  // --------------------------------------------------------------------------

  private buildStartLine(useProceduralTextures: boolean): void {
    const startGroup = new THREE.Group();
    startGroup.name = 'course-start-line';

    const sM = this.course.startPose.sM;
    const groundY = sampleCourseTerrainHeight(this.course, sM);
    const widthM = this.course.widthM;

    const stripTex = useProceduralTextures
      ? createCheckeredStripTexture(16, 2, '#f8fafc', '#1e293b')
      : null;
    if (stripTex) {
      this.trackTexture(stripTex);
    }

    const stripGeom = this.trackGeometry(new THREE.PlaneGeometry(widthM, 0.28));
    stripGeom.rotateX(-Math.PI / 2);

    const stripMat = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: stripTex ? 0xffffff : 0xf8fafc,
        map: stripTex,
        roughness: 0.6,
        metalness: 0.05,
      }),
    );

    const stripMesh = new THREE.Mesh(stripGeom, stripMat);
    stripMesh.name = 'start-line-strip';
    stripMesh.position.set(0, groundY + 0.005, -sM);
    stripMesh.receiveShadow = true;
    startGroup.add(stripMesh);
    this.triangleCount += countGeometryTriangles(stripGeom);

    // Compact industrial start stanchions outside track edges (X = ±2.14m)
    const postGeom = this.trackGeometry(new THREE.BoxGeometry(0.08, 0.7, 0.08));
    const postMat = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.45,
        metalness: 0.6,
      }),
    );
    const capGeom = this.trackGeometry(new THREE.BoxGeometry(0.1, 0.12, 0.1));
    const capMat = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x38bdf8,
        emissive: 0x0284c7,
        emissiveIntensity: 0.6,
        roughness: 0.35,
        metalness: 0.2,
      }),
    );

    const postX = this.course.limits.widthHalfM + 0.14;
    for (const sign of [-1, 1] as const) {
      const post = new THREE.Mesh(postGeom, postMat);
      post.position.set(sign * postX, groundY + 0.35, -sM);
      post.castShadow = true;
      startGroup.add(post);
      this.triangleCount += countGeometryTriangles(postGeom);

      const cap = new THREE.Mesh(capGeom, capMat);
      cap.position.set(sign * postX, groundY + 0.72, -sM);
      startGroup.add(cap);
      this.triangleCount += countGeometryTriangles(capGeom);
    }

    this.group.add(startGroup);
  }

  // --------------------------------------------------------------------------
  // 5. Runout Zone Markings (lengthM .. runoutM, i.e., 40..44m)
  // --------------------------------------------------------------------------

  private buildRunoutMarkings(): void {
    const runoutLen = this.course.runoutM - this.course.lengthM;
    if (runoutLen <= 0) {
      return;
    }

    const runoutGroup = new THREE.Group();
    runoutGroup.name = 'course-runout-markings';

    const stripeMat = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        roughness: 0.75,
        metalness: 0.08,
        transparent: true,
        opacity: 0.45,
      }),
    );

    const stripeGeom = this.trackGeometry(new THREE.PlaneGeometry(this.course.widthM * 0.85, 0.14));
    stripeGeom.rotateX(-Math.PI / 2);

    const stripeCount = Math.max(1, Math.floor(runoutLen));
    for (let i = 0; i < stripeCount; i++) {
      const sM = this.course.lengthM + 0.5 + i;
      const groundY = sampleCourseTerrainHeight(this.course, sM);
      const mesh = new THREE.Mesh(stripeGeom, stripeMat);
      mesh.position.set(0, groundY + 0.004, -sM);
      mesh.receiveShadow = true;
      runoutGroup.add(mesh);
      this.triangleCount += countGeometryTriangles(stripeGeom);
    }

    this.group.add(runoutGroup);
  }

  // --------------------------------------------------------------------------
  // 6. Intermediate Gate Arches & Distinct GOAL Arch (Spec 8.2 & 11)
  // --------------------------------------------------------------------------

  private buildGates(useProceduralTextures: boolean, paint?: CourseSceneOptions['paintGate']): void {
    const gatesGroup = new THREE.Group();
    gatesGroup.name = 'course-gates';

    // Shared structural steel material for gate frames
    const frameMat = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.42,
        metalness: 0.68,
      }),
    );
    const goalFrameMat = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x1e293b,
        roughness: 0.35,
        metalness: 0.75,
      }),
    );
    const thresholdMat = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        roughness: 0.65,
        metalness: 0.1,
        transparent: true,
        opacity: 0.55,
      }),
    );
    const clearedBadgeMat = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x22c55e,
        emissive: 0x16a34a,
        emissiveIntensity: 0.8,
        roughness: 0.3,
        metalness: 0.15,
      }),
    );

    const goalStripTex = useProceduralTextures
      ? createCheckeredStripTexture(20, 2, '#f8fafc', '#0f172a')
      : null;
    if (goalStripTex) {
      this.trackTexture(goalStripTex);
    }
    const goalStripMat = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: goalStripTex ? 0xffffff : 0xf97316,
        map: goalStripTex,
        roughness: 0.55,
        metalness: 0.08,
      }),
    );

    // Reusable geometries for intermediate and goal gates
    const stdPillarGeom = this.trackGeometry(new THREE.BoxGeometry(0.12, 2.6, 0.12));
    const stdSpan = this.course.widthM + 0.42;
    const stdBeamGeom = this.trackGeometry(new THREE.BoxGeometry(stdSpan, 0.14, 0.14));
    const stdIndicatorGeom = this.trackGeometry(new THREE.BoxGeometry(0.15, 0.75, 0.15));
    const stdThresholdGeom = this.trackGeometry(new THREE.PlaneGeometry(this.course.widthM, 0.08));
    stdThresholdGeom.rotateX(-Math.PI / 2);

    const goalPillarGeom = this.trackGeometry(new THREE.BoxGeometry(0.18, 3.2, 0.18));
    const goalSpan = this.course.widthM + 0.58;
    const goalBeamGeom = this.trackGeometry(new THREE.BoxGeometry(goalSpan, 0.24, 0.2));
    const goalIndicatorGeom = this.trackGeometry(new THREE.BoxGeometry(0.22, 1.1, 0.22));
    const goalThresholdGeom = this.trackGeometry(new THREE.PlaneGeometry(this.course.widthM, 0.42));
    goalThresholdGeom.rotateX(-Math.PI / 2);

    const plaqueGeom = this.trackGeometry(new THREE.PlaneGeometry(...(paint ? [1.92, 0.32] : [1.1, 0.28])));
    const goalPlaqueGeom = this.trackGeometry(new THREE.PlaneGeometry(...(paint ? [this.course.widthM + 0.48, 0.7] : [1.8, 0.45])));
    const clearedBadgeGeom = this.trackGeometry(new THREE.BoxGeometry(0.24, 0.24, 0.24));

    for (const gate of this.course.gates) {
      const gateGroup = new THREE.Group();
      gateGroup.name = `gate:${gate.id}`;
      const groundY = gate.center[1];
      const z = gate.center[2];
      const isGoal = gate.isGoal;

      const pillarGeom = isGoal ? goalPillarGeom : stdPillarGeom;
      const beamGeom = isGoal ? goalBeamGeom : stdBeamGeom;
      const indicatorGeom = isGoal ? goalIndicatorGeom : stdIndicatorGeom;
      const pillarH = isGoal ? 3.2 : 2.6;
      const pillarX = this.course.limits.widthHalfM + (isGoal ? 0.2 : 0.15);
      const activeFrameMat = isGoal ? goalFrameMat : frameMat;

      const initState = isGoal ? GATE_STATE_COLORS.goalUpcoming : GATE_STATE_COLORS.upcoming;
      const indicatorMaterial = this.trackMaterial(
        new THREE.MeshStandardMaterial({
          color: initState.color,
          emissive: initState.emissive,
          emissiveIntensity: initState.emissiveIntensity,
          roughness: 0.35,
          metalness: 0.2,
        }),
      );

      // Left & right pillars + status light bars
      for (const sign of [-1, 1] as const) {
        const pillar = new THREE.Mesh(pillarGeom, activeFrameMat);
        pillar.position.set(sign * pillarX, groundY + pillarH / 2, z);
        pillar.castShadow = true;
        pillar.receiveShadow = true;
        gateGroup.add(pillar);
        this.triangleCount += countGeometryTriangles(pillarGeom);

        const indicator = new THREE.Mesh(indicatorGeom, indicatorMaterial);
        indicator.position.set(sign * pillarX, groundY + pillarH * 0.55, z);
        gateGroup.add(indicator);
        this.triangleCount += countGeometryTriangles(indicatorGeom);
      }

      // Overhead crossbar
      const beam = new THREE.Mesh(beamGeom, activeFrameMat);
      beam.position.set(0, groundY + pillarH + (isGoal ? 0.08 : 0.04), z);
      beam.castShadow = true;
      gateGroup.add(beam);
      this.triangleCount += countGeometryTriangles(beamGeom);

      // Ground threshold strip
      const tGeom = isGoal ? goalThresholdGeom : stdThresholdGeom;
      const tMat = isGoal ? goalStripMat : thresholdMat;
      const threshold = new THREE.Mesh(tGeom, tMat);
      threshold.name = 'gate-threshold';
      threshold.position.set(0, groundY + 0.005, z);
      threshold.receiveShadow = true;
      gateGroup.add(threshold);
      this.triangleCount += countGeometryTriangles(tGeom);

      // Distance / GOAL plaque on front (+Z) and back (-Z) of crossbar
      const label = isGoal ? 'GOAL' : `G${gate.index + 1}`;
      const sublabel = `${gate.sM}m`;
      const plaqueTex = useProceduralTextures
        ? (paint ? paint(gate) : createPlaqueTexture(label, sublabel, isGoal))
        : null;
      if (plaqueTex) {
        this.trackTexture(plaqueTex);
      }
      const plaqueMat = this.trackMaterial(
        paint && plaqueTex ? new THREE.MeshBasicMaterial({map:plaqueTex, toneMapped:false}) :
        new THREE.MeshStandardMaterial({
          color: plaqueTex ? 0xffffff : isGoal ? 0xf97316 : 0x475569,
          map: plaqueTex,
          roughness: 0.45,
          metalness: 0.1,
        }),
      );
      const pGeom = isGoal ? goalPlaqueGeom : plaqueGeom;
      const beamY = groundY + pillarH + (isGoal ? 0.08 : 0.04);
      const zFaceOffset = isGoal ? 0.11 : 0.08;

      const frontPlaque = new THREE.Mesh(pGeom, plaqueMat);
      frontPlaque.position.set(0, beamY, z + zFaceOffset);
      gateGroup.add(frontPlaque);
      this.triangleCount += countGeometryTriangles(pGeom);

      const backPlaque = new THREE.Mesh(pGeom, plaqueMat);
      backPlaque.position.set(0, beamY, z - zFaceOffset);
      backPlaque.rotation.y = Math.PI;
      gateGroup.add(backPlaque);
      this.triangleCount += countGeometryTriangles(pGeom);

      // Cleared crown badge (non-color-only geometric cue per Section 11)
      const clearedBadgeMesh = new THREE.Mesh(clearedBadgeGeom, clearedBadgeMat);
      clearedBadgeMesh.position.set(0, beamY + (isGoal ? 0.34 : 0.22), z);
      clearedBadgeMesh.rotation.set(0, Math.PI / 4, Math.PI / 4);
      clearedBadgeMesh.visible = false;
      gateGroup.add(clearedBadgeMesh);
      this.triangleCount += countGeometryTriangles(clearedBadgeGeom);

      this.gateHandles.push({ gate, indicatorMaterial, clearedBadgeMesh });
      gatesGroup.add(gateGroup);
      this.gateCount++;
    }

    this.group.add(gatesGroup);
  }

  // --------------------------------------------------------------------------
  // 7. Optional Fall-Plane Debug Grid at Y = limits.fallY (-2m)
  // --------------------------------------------------------------------------

  private buildFallPlaneGrid(visible: boolean): void {
    const y = this.course.limits.fallY;
    const xMin = -6;
    const xMax = 6;
    const zMin = -(this.course.runoutM + 2);
    const zMax = 2;
    const step = 2;

    const verts: number[] = [];
    for (let x = xMin; x <= xMax; x += step) {
      verts.push(x, y, zMin, x, y, zMax);
    }
    for (let z = zMin; z <= zMax; z += step) {
      verts.push(xMin, y, z, xMax, y, z);
    }

    const geom = this.trackGeometry(new THREE.BufferGeometry());
    geom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geom.computeBoundingBox();
    geom.computeBoundingSphere();

    const mat = this.trackMaterial(
      new THREE.LineBasicMaterial({
        color: 0xef4444,
        transparent: true,
        opacity: 0.25,
      }),
    );

    const grid = new THREE.LineSegments(geom, mat);
    grid.name = 'debug-fall-plane-grid';
    grid.visible = visible;
    this.fallPlaneGrid = grid;
    this.group.add(grid);
  }

  // --------------------------------------------------------------------------
  // Public Runtime API
  // --------------------------------------------------------------------------

  /**
   * Highlights the active next gate (`index === gateIndex`) and marks
   * prior gates (`index < gateIndex`) as cleared with both color and
   * geometric crown-badge cues (Spec Section 11).
   */
  public highlightGate(gateIndex: number): void {
    for (let i = 0; i < this.gateHandles.length; i++) {
      const handle = this.gateHandles[i]!;
      const isGoal = handle.gate.isGoal;

      if (i < gateIndex) {
        const st = isGoal ? GATE_STATE_COLORS.goalCleared : GATE_STATE_COLORS.cleared;
        handle.indicatorMaterial.color.setHex(st.color);
        handle.indicatorMaterial.emissive.setHex(st.emissive);
        handle.indicatorMaterial.emissiveIntensity = st.emissiveIntensity;
        handle.clearedBadgeMesh.visible = true;
      } else if (i === gateIndex) {
        const st = isGoal ? GATE_STATE_COLORS.goalActive : GATE_STATE_COLORS.active;
        handle.indicatorMaterial.color.setHex(st.color);
        handle.indicatorMaterial.emissive.setHex(st.emissive);
        handle.indicatorMaterial.emissiveIntensity = st.emissiveIntensity;
        handle.clearedBadgeMesh.visible = false;
      } else {
        const st = isGoal ? GATE_STATE_COLORS.goalUpcoming : GATE_STATE_COLORS.upcoming;
        handle.indicatorMaterial.color.setHex(st.color);
        handle.indicatorMaterial.emissive.setHex(st.emissive);
        handle.indicatorMaterial.emissiveIntensity = st.emissiveIntensity;
        handle.clearedBadgeMesh.visible = false;
      }
    }
  }

  /** Toggle visibility of the Y = limits.fallY debug grid. */
  public setFallPlaneVisible(visible: boolean): void {
    if (this.fallPlaneGrid) {
      this.fallPlaneGrid.visible = visible;
    }
  }

  /** Returns render geometry statistics for performance budgeting (Spec 10.3). */
  public getStats(): CourseSceneStats {
    return {
      chunkCount: this.chunkCount,
      obstacleCount: this.obstacleCount,
      gateCount: this.gateCount,
      triangleCount: this.triangleCount,
    };
  }

  /** Releases all Three.js geometries, materials, and textures owned by this view. */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    for (const geom of this.ownedGeometries) {
      geom.dispose();
    }
    for (const mat of this.ownedMaterials) {
      mat.dispose();
    }
    for (const tex of this.ownedTextures) {
      tex.dispose();
    }

    this.ownedGeometries.length = 0;
    this.ownedMaterials.length = 0;
    this.ownedTextures.length = 0;
    this.surfaceMaterials.clear();
    this.gateHandles.length = 0;
    this.fallPlaneGrid = null;
    this.group.clear();
  }
}
