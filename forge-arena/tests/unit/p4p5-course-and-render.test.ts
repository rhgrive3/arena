/**
 * FORGE ARENA v1.3 — P4/P5 Course Geometry, 3D Machine Render & CF07 Isolation Tests
 *
 * Covers Spec Sections 6.3, 8.2, 9, 10.1, 10.2, 11, and CF07 (read-only render isolation).
 * Runs purely in Node.js without WebGL or browser DOM.
 */

import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';

import { validateAndAssembleMachine, type MachineIR } from '@forge-arena/assembly';
import { serializeJcs, type NormalizedMachine } from '@forge-arena/protocol';
import {
  COMPETITION_COURSE_RANGES,
  CameraController,
  CourseSceneView,
  GeometryCache,
  MachineSceneView,
  MaterialRegistry,
  QUALITY_PRESETS,
  QUALITY_PRESET_IDS,
  RenderPerfMonitor,
  TERRAIN_MATERIAL_FRICTION,
  ViewportEngine,
  computeCourseHash,
  evaluateHillProfileM,
  generateCompetitionCourse,
  generateLabCourse,
  generatePracticeCourse,
  getQualityPreset,
  resolveEffectivePixelRatio,
  roundHalfAwayFromZero,
  sampleCourseTerrainHeight,
  type BodyPoseTransform,
  type CameraMode,
  type CompetitionCourseKind,
  type CourseConvexObstacle,
  type CourseData,
  type LabCourseId,
} from '@forge-arena/render';

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../..',
);

function loadFixtureMachine(filename: string): {
  ir: MachineIR;
  normalized: NormalizedMachine;
} {
  const raw = fs.readFileSync(
    path.join(REPO_ROOT, 'fixtures/machines', filename),
    'utf8',
  );
  const result = validateAndAssembleMachine(raw);
  if (!result.ok || !result.ir || !result.normalizedMachine) {
    throw new Error(
      `Fixture "${filename}" failed assembly: ${JSON.stringify(result.errors)}`,
    );
  }
  return { ir: result.ir, normalized: result.normalizedMachine };
}

function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      deepFreeze((obj as Record<string, unknown>)[key]);
    }
  }
  return obj;
}

/** Minimal mock HTMLCanvasElement for CameraController in Node (no DOM). */
function createMockCanvas(): {
  canvas: HTMLCanvasElement;
  listenerCounts: () => number;
} {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const canvasLike = {
    width: 1280,
    height: 720,
    clientWidth: 1280,
    clientHeight: 720,
    tabIndex: -1,
    style: { touchAction: '' },
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      width: 1280,
      height: 720,
      right: 1280,
      bottom: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    addEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject,
    ) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject,
    ) => {
      listeners.get(type)?.delete(listener);
    },
    setPointerCapture: () => undefined,
    releasePointerCapture: () => undefined,
    focus: () => undefined,
  };

  return {
    canvas: canvasLike as unknown as HTMLCanvasElement,
    listenerCounts: () => {
      let total = 0;
      for (const set of listeners.values()) {
        total += set.size;
      }
      return total;
    },
  };
}

// ============================================================================
// 1. Practice Course (`practice-01`) — Spec Section 8.2
// ============================================================================

describe('generatePracticeCourse (Spec Section 8.2)', () => {
  const practice = generatePracticeCourse();

  it('produces exact 50mm longitudinal sampling (881 samples, 0..44m) with integer mm heights', () => {
    expect(practice.version).toBe('1.0');
    expect(practice.id).toBe('practice-01');
    expect(practice.kind).toBe('practice');
    expect(practice.lengthM).toBe(40);
    expect(practice.runoutM).toBe(44);
    expect(practice.widthM).toBe(4);
    expect(practice.seed).toBeNull();

    expect(practice.terrain.sampleStepMm).toBe(50);
    expect(practice.terrain.sampleCount).toBe(881);
    expect(practice.terrain.heightsMm).toHaveLength(881);
    expect(practice.terrain.vertices).toHaveLength(881 * 2);
    expect(practice.terrain.triangles).toHaveLength(880 * 2);

    for (const hMm of practice.terrain.heightsMm) {
      expect(Number.isInteger(hMm)).toBe(true);
      expect(hMm).toBeGreaterThanOrEqual(0);
      expect(hMm).toBeLessThanOrEqual(2000);
    }

    // Start pose at s = 2m, X = 0
    expect(practice.startPose.sM).toBe(2);
    expect(practice.startPose.position).toEqual([0, 0, -2]);
    expect(practice.startPose.rotation).toEqual([0, 0, 0, 1]);

    // Limits per Spec Section 8.2
    expect(practice.limits.widthHalfM).toBe(2);
    expect(practice.limits.oobTolM).toBe(0.01);
    expect(practice.limits.fallY).toBe(-2);
    expect(practice.limits.oobMaxAccumulatedTicks).toBe(120);
  });

  it('matches exact ±0.50m C1 quadratic transitions at s = 4, 10, 14, 20m', () => {
    const H = 2.0;
    const mUp = H / 6;
    const mDown = -H / 6;

    // Exact formula verification at transition midpoints & endpoints
    // s = 4: L = 3.5, hL = 0, mL = 0, mR = mUp => h(4) = mUp * 0.5^2 / 2 = 1/24 m = 41.666...mm -> 42mm
    expect(evaluateHillProfileM(3.5, H)).toBeCloseTo(0, 12);
    expect(evaluateHillProfileM(4.0, H)).toBeCloseTo(mUp * 0.25 / 2, 12);
    expect(evaluateHillProfileM(4.5, H)).toBeCloseTo(mUp * 0.5, 12);
    expect(practice.terrain.heightsMm[80]).toBe(roundHalfAwayFromZero((1 / 24) * 1000)); // 42mm

    // s = 10: L = 9.5, hL = 2 * 5.5/6, mL = mUp, mR = 0 => h(10) = 2 - 1/24 -> 1958mm
    expect(evaluateHillProfileM(9.5, H)).toBeCloseTo(mUp * 5.5, 12);
    expect(evaluateHillProfileM(10.0, H)).toBeCloseTo(H - 1 / 24, 12);
    expect(evaluateHillProfileM(10.5, H)).toBeCloseTo(H, 12);
    expect(practice.terrain.heightsMm[200]).toBe(roundHalfAwayFromZero((H - 1 / 24) * 1000)); // 1958mm

    // s = 12 (plateau center) = 2000mm
    expect(practice.terrain.heightsMm[240]).toBe(2000);
    expect(sampleCourseTerrainHeight(practice, 12)).toBe(2);

    // s = 14: symmetric downward transition -> 1958mm
    expect(evaluateHillProfileM(13.5, H)).toBeCloseTo(H, 12);
    expect(evaluateHillProfileM(14.0, H)).toBeCloseTo(H + mDown * 0.25 / 2, 12);
    expect(evaluateHillProfileM(14.5, H)).toBeCloseTo(H + mDown * 0.5, 12);
    expect(practice.terrain.heightsMm[280]).toBe(1958);

    // s = 20: symmetric landing transition -> 42mm
    expect(evaluateHillProfileM(19.5, H)).toBeCloseTo(H + mDown * 5.5, 12);
    expect(evaluateHillProfileM(20.0, H)).toBeCloseTo(1 / 24, 12);
    expect(evaluateHillProfileM(20.5, H)).toBeCloseTo(0, 12);
    expect(practice.terrain.heightsMm[400]).toBe(42);

    // Flat zones: 0..3.5m and 20.5..44m are strictly 0mm
    expect(practice.terrain.heightsMm[0]).toBe(0);
    expect(practice.terrain.heightsMm[70]).toBe(0);
    expect(practice.terrain.heightsMm[410]).toBe(0);
    expect(practice.terrain.heightsMm[880]).toBe(0);

    // C1 tangent continuity numerical check across all 4 transition boundaries (L and R)
    const eps = 1e-6;
    for (const boundary of [3.5, 4.5, 9.5, 10.5, 13.5, 14.5, 19.5, 20.5]) {
      const leftSlope =
        (evaluateHillProfileM(boundary, H) - evaluateHillProfileM(boundary - eps, H)) / eps;
      const rightSlope =
        (evaluateHillProfileM(boundary + eps, H) - evaluateHillProfileM(boundary, H)) / eps;
      expect(Math.abs(rightSlope - leftSlope)).toBeLessThan(1e-5);
    }
  });

  it('generates all 1,760 terrain triangles with strictly +Y upward winding and correct material zones', () => {
    const verts = practice.terrain.vertices;
    for (const tri of practice.terrain.triangles) {
      const [ia, ib, ic] = tri.indices;
      const a = verts[ia]!;
      const b = verts[ib]!;
      const c = verts[ic]!;
      const abx = b[0] - a[0];
      const abz = b[2] - a[2];
      const acx = c[0] - a[0];
      const acz = c[2] - a[2];
      const ny = abz * acx - abx * acz;
      expect(ny).toBeGreaterThan(0);
    }

    expect(practice.terrain.materialZones.map((z) => [z.startM, z.endM, z.material])).toEqual([
      [0, 10, 'asphalt'],
      [10, 14, 'rock'],
      [14, 28, 'gravel'],
      [28, 36, 'rock'],
      [36, 44, 'asphalt'],
    ]);
    for (const z of practice.terrain.materialZones) {
      expect(z.friction).toBe(TERRAIN_MATERIAL_FRICTION[z.material]);
    }
  });

  it('places all 8 exact fixed obstacles (step, b1..b4, r1..r3) with valid box centers and convex frustum geometry', () => {
    expect(practice.obstacles.map((o) => o.id)).toEqual([
      'step',
      'b1',
      'b2',
      'b3',
      'b4',
      'r1',
      'r2',
      'r3',
    ]);

    const expectedTable = [
      { id: 'step', type: 'box', x: 0, s: 12.5, w: 4.0, d: 0.6, h: 0.08, ground: 2.0 },
      { id: 'b1', type: 'box', x: -0.85, s: 21.5, w: 1.0, d: 0.45, h: 0.08, ground: 0 },
      { id: 'b2', type: 'box', x: 0.85, s: 23.5, w: 1.0, d: 0.45, h: 0.1, ground: 0 },
      { id: 'b3', type: 'box', x: -0.85, s: 25.5, w: 0.9, d: 0.45, h: 0.12, ground: 0 },
      { id: 'b4', type: 'box', x: 0.85, s: 27.0, w: 0.9, d: 0.45, h: 0.06, ground: 0 },
      { id: 'r1', type: 'convex', x: -0.85, s: 29.5, w: 0.85, d: 0.75, h: 0.12, ground: 0 },
      { id: 'r2', type: 'convex', x: 0.85, s: 31.5, w: 0.85, d: 0.75, h: 0.15, ground: 0 },
      { id: 'r3', type: 'convex', x: 0, s: 34.0, w: 0.7, d: 0.8, h: 0.12, ground: 0 },
    ] as const;

    for (let i = 0; i < expectedTable.length; i++) {
      const exp = expectedTable[i]!;
      const obs = practice.obstacles[i]!;
      expect(obs.id).toBe(exp.id);
      expect(obs.type).toBe(exp.type);
      expect(obs.xM).toBeCloseTo(exp.x, 9);
      expect(obs.sM).toBeCloseTo(exp.s, 9);
      expect(obs.widthM).toBeCloseTo(exp.w, 9);
      expect(obs.depthM).toBeCloseTo(exp.d, 9);
      expect(obs.heightM).toBeCloseTo(exp.h, 9);
      expect(obs.groundYM).toBeCloseTo(exp.ground, 9);
      expect(obs.material).toBe('rock');

      if (obs.type === 'box') {
        expect(obs.center[0]).toBeCloseTo(exp.x, 9);
        expect(obs.center[1]).toBeCloseTo(exp.ground + exp.h / 2, 9);
        expect(obs.center[2]).toBeCloseTo(-exp.s, 9);
      } else {
        verifyConvexFrustumGeometry(obs);
      }
    }
  });

  it('defines exact gates at s = 4, 10, 14, 20, 28, 36, 40m with maxHeightM === null', () => {
    expect(practice.gates.map((g) => g.sM)).toEqual([4, 10, 14, 20, 28, 36, 40]);
    for (let i = 0; i < practice.gates.length; i++) {
      const gate = practice.gates[i]!;
      const groundY = sampleCourseTerrainHeight(practice, gate.sM);
      expect(gate.index).toBe(i);
      expect(gate.widthM).toBe(4);
      expect(gate.normal).toEqual([0, 0, -1]);
      expect(gate.center).toEqual([0, groundY, -gate.sM]);
      expect(gate.minHeightM).toBeCloseTo(groundY - 0.2, 9);
      expect(gate.maxHeightM).toBeNull();
      expect(gate.isGoal).toBe(gate.sM === 40);
    }
  });
});

function verifyConvexFrustumGeometry(obs: CourseConvexObstacle): void {
  expect(obs.vertices).toHaveLength(8);
  expect(obs.triangles).toHaveLength(12);

  // Compute frustum centroid and verify every triangle normal points outward from centroid
  const cx = obs.xM;
  const cy = obs.groundYM + obs.heightM * 0.5;
  const cz = -obs.sM;

  for (const [ia, ib, ic] of obs.triangles) {
    const a = obs.vertices[ia]!;
    const b = obs.vertices[ib]!;
    const c = obs.vertices[ic]!;
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const acx = c[0] - a[0];
    const acy = c[1] - a[1];
    const acz = c[2] - a[2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;

    // Face center minus centroid
    const fx = (a[0] + b[0] + c[0]) / 3 - cx;
    const fy = (a[1] + b[1] + c[1]) / 3 - cy;
    const fz = (a[2] + b[2] + c[2]) / 3 - cz;
    const dot = nx * fx + ny * fy + nz * fz;
    expect(dot).toBeGreaterThan(0);
  }
}

// ============================================================================
// 2. Competition Course Generator (5 Kinds) — Spec Section 8.2
// ============================================================================

describe('generateCompetitionCourse (5 competition kinds)', () => {
  const kinds: readonly CompetitionCourseKind[] = ['hill', 'step', 'grip', 'offset', 'mixed'];

  it.each(kinds)('generates deterministic, geometrically valid "%s" courses', (kind) => {
    const c1 = generateCompetitionCourse(kind, 101);
    const c2 = generateCompetitionCourse(kind, 101);
    const cOther = generateCompetitionCourse(kind, 102);

    const hash1 = computeCourseHash(c1);
    const hash2 = computeCourseHash(c2);
    const hashOther = computeCourseHash(cOther);

    expect(hash1).toMatch(/^[0-9a-f]{64}$/);
    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(hashOther);
    expect(c1.kind).toBe('competition');
    expect(c1.seed).toBe(101);

    // Parameter bounds from Spec Section 8.2 table
    const ranges = COMPETITION_COURSE_RANGES[kind];
    const plateauMm = c1.terrain.heightsMm[240]!;
    expect(plateauMm).toBeGreaterThanOrEqual(ranges.hMinMm);
    expect(plateauMm).toBeLessThanOrEqual(ranges.hMaxMm);

    const step = c1.obstacles[0]!;
    expect(step.id).toBe('step');
    const stepHMm = Math.round(step.heightM * 1000);
    expect(stepHMm).toBeGreaterThanOrEqual(ranges.stepHMinMm);
    expect(stepHMm).toBeLessThanOrEqual(ranges.stepHMaxMm);

    // X bounds within ±2m and zero s-overlap across multiple seeds
    for (const seed of [1, 2, 3, 101, 202, 99999]) {
      const course = generateCompetitionCourse(kind, seed);
      for (let i = 0; i < course.obstacles.length; i++) {
        const obs = course.obstacles[i]!;
        expect(obs.xM - obs.widthM / 2).toBeGreaterThanOrEqual(-2 - 1e-9);
        expect(obs.xM + obs.widthM / 2).toBeLessThanOrEqual(2 + 1e-9);
        if (i > 0) {
          const prev = course.obstacles[i - 1]!;
          expect(obs.sM - obs.depthM / 2).toBeGreaterThan(prev.sM + prev.depthM / 2);
        }
      }
    }
  });

  it('applies wet surface overrides for grip (4–20m) and mixed (14–20m)', () => {
    const grip = generateCompetitionCourse('grip', 42);
    const mixed = generateCompetitionCourse('mixed', 42);

    const gripWet = grip.terrain.materialZones.find((z) => z.material === 'wet');
    expect(gripWet).toBeDefined();
    expect(gripWet?.startM).toBe(4);
    expect(gripWet?.endM).toBe(20);

    const mixedWet = mixed.terrain.materialZones.find((z) => z.material === 'wet');
    expect(mixedWet).toBeDefined();
    expect(mixedWet?.startM).toBe(14);
    expect(mixedWet?.endM).toBe(20);
  });

  it('rejects seed = 0, negative, and non-integer seeds', () => {
    expect(() => generateCompetitionCourse('hill', 0)).toThrow(RangeError);
    expect(() => generateCompetitionCourse('step', -1)).toThrow(RangeError);
    expect(() => generateCompetitionCourse('mixed', 1.5)).toThrow(RangeError);
  });
});

// ============================================================================
// 3. LAB Courses (4 Modes) — Spec Section 8.2
// ============================================================================

describe('generateLabCourse (4 LAB modes)', () => {
  const labIds: readonly LabCourseId[] = [
    'lab-flat',
    'lab-hill',
    'lab-contact-step',
    'lab-endurance',
  ];

  it('generates distinct deterministic hashes for all 4 LAB courses', () => {
    const hashes = new Set(labIds.map((id) => computeCourseHash(generateLabCourse(id))));
    expect(hashes.size).toBe(4);
  });

  it('matches Spec Section 8.2 geometry for each LAB mode', () => {
    const flat = generateLabCourse('lab-flat');
    expect(flat.obstacles).toHaveLength(0);
    expect(flat.terrain.heightsMm.every((h) => h === 0)).toBe(true);
    expect(flat.terrain.materialZones).toHaveLength(1);
    expect(flat.terrain.materialZones[0]?.material).toBe('asphalt');
    expect(flat.gates.map((g) => g.sM)).toEqual([4, 10, 14, 20, 28, 36, 40]);

    const hill = generateLabCourse('lab-hill');
    expect(hill.obstacles).toHaveLength(0);
    expect(hill.terrain.heightsMm[240]).toBe(2000);
    expect(hill.terrain.heightsMm[410]).toBe(0);
    expect(hill.terrain.materialZones.map((z) => z.material)).toEqual([
      'asphalt',
      'rock',
      'gravel',
      'asphalt',
    ]);

    const contactStep = generateLabCourse('lab-contact-step');
    expect(contactStep.terrain.heightsMm.every((h) => h === 0)).toBe(true);
    expect(contactStep.obstacles).toHaveLength(1);
    expect(contactStep.obstacles[0]?.id).toBe('step');
    expect(contactStep.obstacles[0]?.sM).toBe(12.5);
    expect(contactStep.obstacles[0]?.groundYM).toBe(0);

    const endurance = generateLabCourse('lab-endurance');
    expect(endurance.obstacles).toHaveLength(0);
    expect(endurance.terrain.heightsMm.every((h) => h === 0)).toBe(true);
    expect(endurance.gates.map((g) => g.sM)).toEqual([4, 36]);
    expect(endurance.gates.every((g) => !g.isGoal)).toBe(true);
  });
});

// ============================================================================
// 4. MachineSceneView & CourseSceneView in Node + CF07 Isolation + Dispose
// ============================================================================

describe('MachineSceneView & CourseSceneView (Node, CF07 isolation, disposal)', () => {
  const fixtureFiles = [
    'reference-rover.json',
    'walker-4leg.json',
    'transformer-s1.json',
    'max-scale-128.json',
  ] as const;

  it.each(fixtureFiles)('builds %s in Node without WebGL and reports valid stats', (file) => {
    const { ir, normalized } = loadFixtureMachine(file);
    const view = new MachineSceneView(ir, { sourceMachine: normalized });
    const stats = view.getStats();

    expect(stats.partCount).toBeGreaterThan(0);
    expect(stats.meshCount).toBeGreaterThan(0);
    expect(stats.triangleCount).toBeGreaterThan(0);
    expect(view.getGroup().children.length).toBeGreaterThan(0);

    view.dispose();
    expect(view.getGroup().children.length).toBe(0);
  });

  it('never mutates input MachineIR or bodyTransforms across all visual modes (CF07)', () => {
    const { ir, normalized } = loadFixtureMachine('reference-rover.json');
    const irBeforeJcs = serializeJcs(ir);
    const normBeforeJcs = serializeJcs(normalized);
    deepFreeze(ir);
    deepFreeze(normalized);

    const view = new MachineSceneView(ir, { sourceMachine: normalized });

    const poses: readonly BodyPoseTransform[] = Object.freeze(
      ir.bodies.map((b, idx) =>
        Object.freeze({
          position: Object.freeze([
            b.centerOfMass[0] + idx * 0.05,
            b.centerOfMass[1] + 0.1,
            b.centerOfMass[2] - 1.5,
          ] as const),
          quaternion: Object.freeze([0, 0, 0, 1] as const),
        }),
      ),
    );
    const posesBeforeJcs = serializeJcs(poses);

    // Exercise every visual mode & pose update
    view.setExplodedFactor(0.75);
    view.setCollisionDebug(true);
    view.setShowCom(true);
    view.setShowAxes(true);
    const firstPartId = normalized.parts[0]?.id ?? null;
    view.setSelectedPart(firstPartId);
    view.setGhostMode(1);
    view.applyBodyPoses(poses);

    // Reset visual modes
    view.setExplodedFactor(0);
    view.setCollisionDebug(false);
    view.setShowCom(false);
    view.setShowAxes(false);
    view.setSelectedPart(null);
    view.setGhostMode(null);

    expect(serializeJcs(ir)).toBe(irBeforeJcs);
    expect(serializeJcs(normalized)).toBe(normBeforeJcs);
    expect(serializeJcs(poses)).toBe(posesBeforeJcs);

    view.dispose();
  });

  it('cleanly releases all tracked materials, geometries, and textures on MachineSceneView.dispose()', () => {
    const { ir, normalized } = loadFixtureMachine('walker-4leg.json');
    const materials = new MaterialRegistry();
    const geometries = new GeometryCache();

    const view = new MachineSceneView(ir, {
      sourceMachine: normalized,
      materials,
      geometries,
    });

    // Trigger ad-hoc geometries/materials (selection highlight, ghost, collision debug)
    view.setCollisionDebug(true);
    view.setSelectedPart(normalized.parts[0]?.id ?? null);
    view.setGhostMode(0);

    expect(materials.getStats().totalRefCount).toBeGreaterThan(0);
    expect(geometries.size).toBeGreaterThan(0);

    view.dispose();
    // Idempotent second dispose call
    view.dispose();

    expect(materials.getStats().totalRefCount).toBe(0);
    expect(materials.getStats().ghostMaterialCount).toBe(0);
    expect(geometries.size).toBe(0);

    materials.dispose();
    geometries.dispose();
  });

  it('builds CourseSceneView in Node without document, highlights gates, and disposes all GPU resources', () => {
    const courses: readonly CourseData[] = [
      generatePracticeCourse(),
      generateCompetitionCourse('grip', 7),
      generateLabCourse('lab-endurance'),
    ];

    for (const course of courses) {
      const courseBeforeJcs = serializeJcs(course);
      const view = new CourseSceneView(course, { showFallPlane: true });
      const stats = view.getStats();

      expect(stats.chunkCount).toBeGreaterThanOrEqual(course.terrain.materialZones.length);
      expect(stats.obstacleCount).toBe(course.obstacles.length);
      expect(stats.gateCount).toBe(course.gates.length);
      expect(stats.triangleCount).toBeGreaterThan(0);

      // Exercise gate highlighting & fall-plane toggle
      view.highlightGate(0);
      view.highlightGate(Math.min(3, course.gates.length));
      view.highlightGate(course.gates.length); // all cleared
      view.setFallPlaneVisible(false);
      view.setFallPlaneVisible(true);

      // Verify course input was never mutated (CF07)
      expect(serializeJcs(course)).toBe(courseBeforeJcs);

      // Spy on BufferGeometry.dispose and Material.dispose during dispose()
      const geomDisposeSpy = vi.spyOn(THREE.BufferGeometry.prototype, 'dispose');
      const matDisposeSpy = vi.spyOn(THREE.Material.prototype, 'dispose');
      try {
        view.dispose();
        expect(geomDisposeSpy).toHaveBeenCalled();
        expect(matDisposeSpy).toHaveBeenCalled();
        expect(view.group.children).toHaveLength(0);

        const callsAfterFirst = geomDisposeSpy.mock.calls.length;
        view.dispose(); // idempotent
        expect(geomDisposeSpy.mock.calls.length).toBe(callsAfterFirst);
      } finally {
        geomDisposeSpy.mockRestore();
        matDisposeSpy.mockRestore();
      }
    }
  });
});

// ============================================================================
// 5. QualityPreset & CameraController CF07 Isolation
// ============================================================================

describe('QualityPreset & CameraController CF07 isolation', () => {
  it('guarantees all QualityPresets are strictly visual-only and frozen (Spec Section 10.2)', () => {
    expect(QUALITY_PRESET_IDS).toEqual(['low', 'standard', 'high']);

    for (const id of QUALITY_PRESET_IDS) {
      const preset = getQualityPreset(id);
      expect(preset).toBe(QUALITY_PRESETS[id]);
      expect(Object.isFrozen(preset)).toBe(true);
      expect(Object.isFrozen(preset.guarantee)).toBe(true);
      expect(preset.guarantee.affectsPhysics).toBe(false);
      expect(preset.guarantee.affectsCollisionPrecision).toBe(false);
      expect(preset.guarantee.affectsMovableParts).toBe(false);
      expect(preset.guarantee.omitsColliderOrMechanismDisplay).toBe(false);
      expect(preset.maxDpr).toBeGreaterThanOrEqual(1.0);
    }

    expect(resolveEffectivePixelRatio(3.0, 'low')).toBe(1.0);
    expect(resolveEffectivePixelRatio(3.0, 'standard')).toBe(1.5);
    expect(resolveEffectivePixelRatio(3.0, 'high')).toBe(2.0);
    expect(resolveEffectivePixelRatio(Number.NaN, 'standard')).toBe(1.0);
  });

  it('CameraController never mutates caller simulation pose vectors and cleans up listeners on dispose', () => {
    const { canvas, listenerCounts } = createMockCanvas();
    const controller = new CameraController(canvas, {
      initialMode: 'orbit',
      reducedMotion: false,
    });

    expect(listenerCounts()).toBeGreaterThan(0);
    expect(canvas.style.touchAction).toBe('none');

    // Freeze simulation pose inputs so any mutation would throw
    const simPosition = Object.freeze([0.25, 0.6, -12.5] as const);
    const simForward = Object.freeze([0, 0, -1] as const);

    const modes: readonly CameraMode[] = ['orbit', 'chase', 'side', 'top', 'free'];
    for (const mode of modes) {
      controller.setMode(mode);
      expect(controller.getMode()).toBe(mode);
      controller.setFollowTarget(simPosition, simForward);
      controller.update(1 / 60);
    }

    controller.setReducedMotion(true);
    controller.resetView(2.0, [0, 0.5, -2]);
    controller.resize(800, 600);
    controller.update(1 / 60);

    // Caller simulation state remains bit-for-bit identical
    expect(simPosition).toEqual([0.25, 0.6, -12.5]);
    expect(simForward).toEqual([0, 0, -1]);

    controller.dispose();
    expect(listenerCounts()).toBe(0);
  });
});

// ============================================================================
// 6. Round 1 Audit Regression Tests (B-2, B-8, C-10)
// ============================================================================

describe('Round 1 audit regressions (B-2 instanced pickPart, B-8 axesGroup COM sync, C-10 cpuRenderMs)', () => {
  it('B-2: CameraController.pickPart resolves instancePartIds[instanceId] on instanced batches', () => {
    const { canvas } = createMockCanvas();
    const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
    const controller = new CameraController(camera, canvas, { reducedMotion: true });

    const geom = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshBasicMaterial();
    const instanced = new THREE.InstancedMesh(geom, mat, 2);
    instanced.userData = {
      isInstancedBatch: true,
      instancePartIds: ['wheel_fl', 'wheel_fr'],
    };

    const m0 = new THREE.Matrix4().makeTranslation(-3, 0, 0);
    const m1 = new THREE.Matrix4().makeTranslation(3, 0, 0);
    instanced.setMatrixAt(0, m0);
    instanced.setMatrixAt(1, m1);
    instanced.instanceMatrix.needsUpdate = true;
    instanced.computeBoundingSphere();

    // Point camera directly at instance 1 ('wheel_fr') at (3, 0, 0)
    camera.position.set(3, 0, 5);
    camera.lookAt(3, 0, 0);
    camera.updateMatrixWorld(true);
    expect(controller.pickPart(0, 0, [instanced])).toBe('wheel_fr');

    // Point camera directly at instance 0 ('wheel_fl') at (-3, 0, 0)
    camera.position.set(-3, 0, 5);
    camera.lookAt(-3, 0, 0);
    camera.updateMatrixWorld(true);
    expect(controller.pickPart(0, 0, [instanced])).toBe('wheel_fl');

    // Fallback to standard userData.partId on non-instanced meshes
    const regular = new THREE.Mesh(geom, mat);
    regular.position.set(0, 0, 0);
    regular.userData = { partId: 'chassis_main' };
    regular.updateMatrixWorld(true);
    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    expect(controller.pickPart(0, 0, [regular])).toBe('chassis_main');

    instanced.dispose();
    geom.dispose();
    mat.dispose();
    controller.dispose();
  });

  it('B-8: MachineSceneView syncs axesGroup position with liveCom initially and after applyBodyPoses', () => {
    const { ir, normalized } = loadFixtureMachine('reference-rover.json');
    const view = new MachineSceneView(ir, { sourceMachine: normalized });
    const group = view.getGroup();

    const comGroup = group.getObjectByName('com_marker');
    const axesGroup = group.getObjectByName('axes_arrows');
    expect(comGroup).toBeDefined();
    expect(axesGroup).toBeDefined();

    // Initial position of axesGroup matches comGroup (liveCom)
    expect(axesGroup!.position.x).toBeCloseTo(comGroup!.position.x, 6);
    expect(axesGroup!.position.y).toBeCloseTo(comGroup!.position.y, 6);
    expect(axesGroup!.position.z).toBeCloseTo(comGroup!.position.z, 6);

    // Translate every rigid body by (+1.5, +0.4, -10.0)
    const dx = 1.5;
    const dy = 0.4;
    const dz = -10.0;
    const shiftedPoses: BodyPoseTransform[] = ir.bodies.map((b) => ({
      position: [b.centerOfMass[0] + dx, b.centerOfMass[1] + dy, b.centerOfMass[2] + dz],
      quaternion: [0, 0, 0, 1],
    }));

    view.setShowAxes(true);
    view.applyBodyPoses(shiftedPoses);

    expect(axesGroup!.position.x).toBeCloseTo(comGroup!.position.x, 6);
    expect(axesGroup!.position.y).toBeCloseTo(comGroup!.position.y, 6);
    expect(axesGroup!.position.z).toBeCloseTo(comGroup!.position.z, 6);
    expect(axesGroup!.position.z).toBeLessThan(-5);

    view.dispose();
  });

  it('C-10: RenderPerfMonitor keeps cpuRenderMs independent of synthetic nowMs frame timestamps', () => {
    const monitor = new RenderPerfMonitor();

    // Synthetic rAF/external timestamps far removed from performance.now()
    const syntheticT0 = 1_000_000;
    const syntheticT1 = 1_000_016.5;
    const syntheticT2 = 1_000_033.0;

    const r0 = performance.now();
    monitor.beginFrame(syntheticT0, r0);
    monitor.endFrame(undefined, r0 + 1.2, 1.2);

    const r1 = performance.now();
    monitor.beginFrame(syntheticT1, r1);
    monitor.endFrame(undefined, r1 + 1.4, 1.4);

    const r2 = performance.now();
    monitor.beginFrame(syntheticT2, r2);
    monitor.endFrame(undefined, r2 + 1.6, 1.6);

    const snap = monitor.getSnapshot();
    expect(snap.frameIntervalMs.count).toBe(2);
    expect(snap.frameIntervalMs.p50).toBeCloseTo(16.5, 4);

    // cpuRenderMs must reflect actual render duration (~1.2..1.6ms), NOT millions of ms
    expect(snap.cpuRenderMs.count).toBe(3);
    expect(snap.cpuRenderMs.p50).toBeCloseTo(1.4, 4);
    expect(snap.cpuRenderMs.max).toBeLessThan(10);
  });

  it('D-2: CameraController.setOrbitPreset switches immediately to front/iso/orbit and resetView() preserves prior bounds', () => {
    const { canvas } = createMockCanvas();
    const controller = new CameraController(canvas, {
      initialMode: 'orbit',
      reducedMotion: false,
    });

    const customCenter: [number, number, number] = [1.5, 0.8, -2.0];
    const customRadius = 3.2;
    controller.resetView(customRadius, customCenter);
    // Advance damped resetView to settled orbit position (reducedMotion: false)
    for (let i = 0; i < 60; i += 1) controller.update(0.1);
    const orbitPosAfterReset = controller.camera.position.clone();

    controller.setMode('chase');
    expect(controller.getMode()).toBe('chase');

    controller.setOrbitPreset('front');
    expect(controller.getMode()).toBe('orbit');
    const frontPos = controller.camera.position.clone();
    // front: azimuth = 0 -> x === target.x, z > target.z
    expect(frontPos.x).toBeCloseTo(customCenter[0], 5);
    expect(frontPos.z).toBeGreaterThan(customCenter[2]);

    controller.setOrbitPreset('iso');
    expect(controller.getMode()).toBe('orbit');
    const isoPos = controller.camera.position.clone();
    // iso: azimuth = PI/4 -> dx === dz > 0 and higher polar angle than front
    expect(isoPos.x - customCenter[0]).toBeCloseTo(isoPos.z - customCenter[2], 5);
    expect(isoPos.y).toBeGreaterThan(frontPos.y);

    controller.setOrbitPreset('orbit');
    expect(controller.getMode()).toBe('orbit');
    expect(controller.camera.position.distanceTo(orbitPosAfterReset)).toBeLessThan(1e-5);

    // No-arg resetView() preserves the registered lastResetBoundsRadius / lastResetCenter
    controller.setOrbitPreset('front');
    controller.resetView();
    for (let i = 0; i < 60; i += 1) controller.update(0.1);
    expect(controller.camera.position.distanceTo(orbitPosAfterReset)).toBeLessThan(1e-4);

    controller.dispose();
  });

  it('D-3: MachineSceneView preserves multi-material arrays on selection/powerLoad and rotates instanced explode offset with body quaternion', () => {
    const { ir, normalized } = loadFixtureMachine('reference-rover.json');

    // Part A: Multi-material array preservation (enableInstancing: false so wheels are standalone meshes)
    const standaloneView = new MachineSceneView(ir, {
      sourceMachine: normalized,
      enableInstancing: false,
    });
    const wheelMeshes: THREE.Mesh[] = [];
    standaloneView.getGroup().traverse((obj) => {
      if (obj instanceof THREE.Mesh && Array.isArray(obj.material)) {
        wheelMeshes.push(obj);
      }
    });
    expect(wheelMeshes.length).toBeGreaterThan(0);

    const targetWheel = wheelMeshes[0]!;
    const wheelPartId = targetWheel.userData.partId as string;
    const originalMats = targetWheel.material as THREE.Material[];
    expect(originalMats.length).toBeGreaterThan(1);

    // Selection highlight preserves array length and does not collapse to single material
    standaloneView.setSelectedPart(wheelPartId);
    expect(Array.isArray(targetWheel.material)).toBe(true);
    expect((targetWheel.material as THREE.Material[]).length).toBe(originalMats.length);
    expect(targetWheel.material).not.toBe(originalMats);

    // Power load override also preserves array
    standaloneView.setPowerLoadMap(new Map([[wheelPartId, 0.9]]));
    expect(Array.isArray(targetWheel.material)).toBe(true);
    expect((targetWheel.material as THREE.Material[]).length).toBe(originalMats.length);

    // Clearing selection and power load restores the exact original material array
    standaloneView.setSelectedPart(null);
    standaloneView.setPowerLoadMap(null);
    expect(targetWheel.material).toBe(originalMats);

    standaloneView.dispose();

    // Part B: Instanced exploded offset rotates with body quaternion
    const instancedView = new MachineSceneView(ir, {
      sourceMachine: normalized,
      enableInstancing: true,
    });
    const instancedMeshes: THREE.InstancedMesh[] = [];
    instancedView.getGroup().traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) {
        instancedMeshes.push(obj);
      }
    });
    expect(instancedMeshes.length).toBeGreaterThan(0);

    const identityPoses: BodyPoseTransform[] = ir.bodies.map((b) => ({
      position: [b.centerOfMass[0], b.centerOfMass[1], b.centerOfMass[2]],
      quaternion: [0, 0, 0, 1],
    }));
    // 90 deg rotation around +Y
    const q90 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    const rotatedPoses: BodyPoseTransform[] = ir.bodies.map((b) => ({
      position: [b.centerOfMass[0], b.centerOfMass[1], b.centerOfMass[2]],
      quaternion: [q90.x, q90.y, q90.z, q90.w],
    }));

    const mesh = instancedMeshes[0]!;
    const m0 = new THREE.Matrix4();
    const mExploded = new THREE.Matrix4();
    const p0 = new THREE.Vector3();
    const pExploded = new THREE.Vector3();

    // Measure unrotated explode delta
    instancedView.setExplodedFactor(0);
    instancedView.applyBodyPoses(identityPoses);
    mesh.getMatrixAt(0, m0);
    p0.setFromMatrixPosition(m0);

    instancedView.setExplodedFactor(1);
    instancedView.applyBodyPoses(identityPoses);
    mesh.getMatrixAt(0, mExploded);
    pExploded.setFromMatrixPosition(mExploded);
    const unrotatedDelta = pExploded.clone().sub(p0);

    // Measure rotated explode delta
    instancedView.setExplodedFactor(0);
    instancedView.applyBodyPoses(rotatedPoses);
    mesh.getMatrixAt(0, m0);
    p0.setFromMatrixPosition(m0);

    instancedView.setExplodedFactor(1);
    instancedView.applyBodyPoses(rotatedPoses);
    mesh.getMatrixAt(0, mExploded);
    pExploded.setFromMatrixPosition(mExploded);
    const rotatedDelta = pExploded.clone().sub(p0);

    const expectedRotatedDelta = unrotatedDelta.clone().applyQuaternion(q90);
    expect(rotatedDelta.x).toBeCloseTo(expectedRotatedDelta.x, 4);
    expect(rotatedDelta.y).toBeCloseTo(expectedRotatedDelta.y, 4);
    expect(rotatedDelta.z).toBeCloseTo(expectedRotatedDelta.z, 4);

    instancedView.dispose();
  });

  it('D-4: ViewportEngine tracks lodDetail and reports requiresContextRecreate on quality preset changes', () => {
    const events: Array<{
      preset: string;
      lodDetail: string;
      requiresContextRecreate: boolean;
    }> = [];
    const mockContainer = {
      clientWidth: 800,
      clientHeight: 600,
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
      appendChild: () => undefined,
      removeChild: () => undefined,
    } as unknown as HTMLElement;

    const engine = new ViewportEngine({
      container: mockContainer,
      qualityPreset: 'standard',
      onQualityPresetChange: (preset, config, requiresContextRecreate) => {
        events.push({ preset, lodDetail: config.lodDetail, requiresContextRecreate });
      },
    });

    expect(engine.getLodDetail()).toBe('medium');
    expect(engine.scene.userData.lodDetail).toBe('medium');

    // standard (antialias=true) -> low (antialias=false): requiresContextRecreate = true
    const toLow = engine.setQualityPreset('low');
    expect(engine.getLodDetail()).toBe('low');
    expect(engine.scene.userData.lodDetail).toBe('low');
    expect(toLow.requiresContextRecreate).toBe(true);

    // low (antialias=false) -> high (antialias=true): requiresContextRecreate = true
    const toHigh = engine.setQualityPreset('high');
    expect(engine.getLodDetail()).toBe('high');
    expect(engine.scene.userData.lodDetail).toBe('high');
    expect(toHigh.requiresContextRecreate).toBe(true);

    // high (antialias=true) -> standard (antialias=true): requiresContextRecreate = false
    const toStandard = engine.setQualityPreset('standard');
    expect(engine.getLodDetail()).toBe('medium');
    expect(engine.scene.userData.lodDetail).toBe('medium');
    expect(toStandard.requiresContextRecreate).toBe(false);

    expect(events).toEqual([
      { preset: 'low', lodDetail: 'low', requiresContextRecreate: true },
      { preset: 'high', lodDetail: 'high', requiresContextRecreate: true },
      { preset: 'standard', lodDetail: 'medium', requiresContextRecreate: false },
    ]);

    engine.dispose();
  });
});
