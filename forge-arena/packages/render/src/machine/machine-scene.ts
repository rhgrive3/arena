/**
 * Read-Only 3D Machine Scene Builder & Pose View (`MachineSceneView`) for FORGE ARENA v1.3.
 *
 * Builds a faithful Three.js `Group` from either a `MachineIR` (`@forge-arena/assembly`)
 * or raw `NormalizedMachine` / `MachineJson` (`@forge-arena/protocol`).
 *
 * Strictly read-only: NEVER mutates input IR, NormalizedMachine, bodyTransforms, or physics state
 * (Spec v1.3 Sections 1, 3.1, 3.2, 4, 5, 10.1, 11).
 */

import * as THREE from 'three';
import {
  BATTERIES,
  COMPUTERS,
  SLIDER_S1_SPEC,
  WHEELS,
  computeMotorHousingSizeM,
  computePartProperties,
  type BatterySku,
  type ComputerSku,
  type GearRatio,
  type MaterialId,
  type MotorSku,
  type WheelSku,
} from '@forge-arena/catalog';
import {
  quatFromXAxis,
  type ColliderIR,
  type MachineIR,
  type PartKind,
} from '@forge-arena/assembly';
import type {
  MachineJson,
  NormalizedMachine,
  PartInput,
} from '@forge-arena/protocol';
import {
  GeometryCache,
  boxGeometryKey,
  countGeometryTriangles,
  createBoxGeometry,
  createCylinderXGeometry,
  createInstancedPartBatch,
  createMotorGeometry,
  createS1BarrelColliderGeometry,
  createS1BarrelGeometry,
  createS1RodGeometry,
  createTubeApproxColliderGeometry,
  createTubeGeometry,
  createWheelGeometry,
  cylinderXGeometryKey,
  motorShaftGeometryKey,
  tubeGeometryKey,
  wheelGeometryKey,
  type InstancedPartBatch,
  type InstancedPartMember,
} from './geometry';
import {
  MaterialRegistry,
  THERMAL_POWER_LEGEND,
  getThermalColor,
  type MachineMaterialKey,
  type ThermalPowerLegend,
} from './materials';

export type MachineSceneInput = MachineIR | NormalizedMachine | MachineJson;

export interface BodyPoseTransform {
  readonly position: readonly [number, number, number];
  readonly quaternion: readonly [number, number, number, number];
}

export interface MachineSceneOptions {
  /**
   * Optional raw/normalized machine paired with a `MachineIR` to preserve exact
   * material distinctions (e.g. `AL6061` vs `STEEL`) and catalog SKUs.
   */
  readonly sourceMachine?: NormalizedMachine | MachineJson;
  /** Optional shared MaterialRegistry (caller retains ownership and disposal). */
  readonly materials?: MaterialRegistry;
  /** Optional shared GeometryCache (caller retains ownership and disposal). */
  readonly geometries?: GeometryCache;
  /** Batch identical boxes/wheels/tubes into InstancedMesh when count > 1 (default: true). */
  readonly enableInstancing?: boolean;
  /** Maximum radial offset (m) at explodedFactor = 1.0 (default: 0.45). */
  readonly maxExplodeDistanceM?: number;
}

export interface MachineSceneStats {
  readonly partCount: number;
  readonly meshCount: number;
  readonly instancedBatchCount: number;
  readonly triangleCount: number;
}

export interface PickedPartInfo {
  readonly partId: string;
  readonly partKind: string;
  readonly bodyIndex: number;
}

interface InternalColliderDesc {
  readonly colliderId: string;
  readonly bodyIndex: number;
  readonly partId: string;
  readonly ownerKind: 'part' | 's1_barrel' | 's1_rod';
  readonly isTubeApprox: boolean;
  readonly shapeKind: 'box' | 'cylinderX';
  readonly boxSize?: readonly [number, number, number];
  readonly cylLength?: number;
  readonly cylRadius?: number;
  readonly localPosition: THREE.Vector3;
  readonly localQuaternion: THREE.Quaternion;
}

interface InternalVisualPart {
  readonly partId: string;
  readonly partKind: PartKind | 's1_barrel' | 's1_rod';
  readonly bodyIndex: number;
  readonly materialKey: MachineMaterialKey;
  readonly secondaryMaterialKey?: MachineMaterialKey;
  readonly geometryKey: string;
  readonly createGeometry: () => THREE.BufferGeometry;
  readonly localPosition: THREE.Vector3;
  readonly localQuaternion: THREE.Quaternion;
  readonly initialWorldPosition: THREE.Vector3;
  readonly canInstance: boolean;
  readonly motorShaft?: {
    readonly offsetXM: number;
    readonly lengthM: number;
    readonly radiusM: number;
  };
}

interface BodyNodeState {
  readonly bodyIndex: number;
  readonly bodyId: string;
  readonly massKg: number;
  readonly group: THREE.Group;
  readonly initialPosition: THREE.Vector3;
  readonly initialQuaternion: THREE.Quaternion;
  readonly currentPosition: THREE.Vector3;
  readonly currentQuaternion: THREE.Quaternion;
}

interface IndividualPartRecord {
  readonly partId: string;
  readonly partKind: string;
  readonly bodyIndex: number;
  readonly mesh: THREE.Mesh;
  readonly baseLocalPosition: THREE.Vector3;
  readonly baseLocalQuaternion: THREE.Quaternion;
  readonly explodeDirLocal: THREE.Vector3;
  readonly originalMaterial: THREE.Material | THREE.Material[];
  readonly extraVisualChildren: readonly {
    readonly mesh: THREE.Mesh;
    readonly originalMaterial: THREE.Material;
  }[];
  overrideMaterial: THREE.MeshStandardMaterial | THREE.MeshStandardMaterial[] | null;
}

interface InstancedBatchRecord {
  readonly batch: InstancedPartBatch;
  readonly originalMaterial: THREE.Material | THREE.Material[];
  readonly baseLocalPositions: readonly THREE.Vector3[];
  readonly baseLocalQuaternions: readonly THREE.Quaternion[];
  readonly explodeDirsWorld: readonly THREE.Vector3[];
}

function isMachineIR(input: MachineSceneInput): input is MachineIR {
  return (
    typeof input === 'object' &&
    input !== null &&
    'bodies' in input &&
    Array.isArray((input as MachineIR).bodies) &&
    'metrics' in input
  );
}

function resolveMaterialKeyFromIR(
  partKind: PartKind,
  contactMaterial: 'rubber' | 'metal' | 'polymer',
  sourcePart?: PartInput,
): MachineMaterialKey {
  if (sourcePart) {
    switch (sourcePart.kind) {
      case 'box':
      case 'tube':
        return sourcePart.material;
      case 'wheel':
        return 'rubber';
      case 'motor':
        return 'motor';
      case 'battery':
        return 'battery';
      case 'computer':
        return 'computer';
      case 'ballast':
        return 'ballast';
    }
  }
  switch (partKind) {
    case 'wheel':
      return 'rubber';
    case 'motor':
      return 'motor';
    case 'battery':
      return 'battery';
    case 'computer':
      return 'computer';
    case 'ballast':
      return 'ballast';
    case 'box':
    case 'tube':
      return contactMaterial === 'polymer' ? 'HDPE' : 'AL6061';
  }
}

function buildAxisLetterGeometry(letter: 'X' | 'Y' | 'Z', size: number): THREE.BufferGeometry {
  const s = size * 0.5;
  const verts: number[] = [];
  if (letter === 'X') {
    verts.push(-s, -s, 0, s, s, 0, -s, s, 0, s, -s, 0);
  } else if (letter === 'Y') {
    verts.push(-s, s, 0, 0, 0, 0, s, s, 0, 0, 0, 0, 0, 0, 0, 0, -s, 0);
  } else {
    verts.push(-s, s, 0, s, s, 0, s, s, 0, -s, -s, 0, -s, -s, 0, s, -s, 0);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  return geom;
}

export class MachineSceneView {
  public readonly root: THREE.Group;

  private readonly materials: MaterialRegistry;
  private readonly ownsMaterials: boolean;
  private readonly geometries: GeometryCache;
  private readonly ownsGeometries: boolean;
  private readonly maxExplodeDistanceM: number;

  private readonly acquiredMaterialKeys: MachineMaterialKey[] = [];
  private readonly acquiredGeometryKeys: string[] = [];
  private readonly ownedAdHocGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedAdHocMaterials: THREE.Material[] = [];

  private readonly bodyNodes: BodyNodeState[] = [];
  private readonly individualParts = new Map<string, IndividualPartRecord>();
  private readonly instancedBatches: InstancedBatchRecord[] = [];
  private readonly partToInstancedSlot = new Map<
    string,
    { readonly batchIndex: number; readonly instanceIndex: number }
  >();
  private readonly actuatorToMotorPart = new Map<string, string>();

  private readonly collisionDebugMeshes: THREE.Mesh[] = [];
  private readonly pickableObjects: THREE.Object3D[] = [];
  private readonly instancedContainer: THREE.Group;
  private readonly comGroup: THREE.Group;
  private readonly axesGroup: THREE.Group;
  private readonly selectionGroup: THREE.Group;
  private selectionHighlightMaterial: THREE.Material | null = null;

  private readonly initialCom: THREE.Vector3;
  private readonly liveCom = new THREE.Vector3();

  private explodedFactor = 0;
  private collisionDebugEnabled = false;
  private showComEnabled = false;
  private showAxesEnabled = false;
  private selectedPartId: string | null = null;
  private ghostSlotIndex: number | null = null;
  private activeGhostMaterial: THREE.MeshStandardMaterial | null = null;
  private activePowerLoadMap: ReadonlyMap<string, number> | null = null;

  private partCount = 0;
  private totalTriangleCount = 0;
  private disposed = false;

  // Scratch math objects to avoid per-frame allocations in applyBodyPoses
  private readonly tmpMatBody = new THREE.Matrix4();
  private readonly tmpMatLocal = new THREE.Matrix4();
  private readonly tmpMatFinal = new THREE.Matrix4();
  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpScaleOne = new THREE.Vector3(1, 1, 1);
  private readonly tmpColor = new THREE.Color();

  public constructor(input: MachineSceneInput, options: MachineSceneOptions = {}) {
    this.materials = options.materials ?? new MaterialRegistry();
    this.ownsMaterials = !options.materials;
    this.geometries = options.geometries ?? new GeometryCache();
    this.ownsGeometries = !options.geometries;
    this.maxExplodeDistanceM = options.maxExplodeDistanceM ?? 0.45;
    const enableInstancing = options.enableInstancing ?? true;

    this.root = new THREE.Group();
    this.root.name = `machine_${input.name}`;

    this.instancedContainer = new THREE.Group();
    this.instancedContainer.name = 'instanced_parts';
    this.root.add(this.instancedContainer);

    // 1. Normalize input (MachineIR or NormalizedMachine / MachineJson) into internal descriptors
    const { visualParts, colliders, com } = this.extractSceneDescriptors(
      input,
      options.sourceMachine,
    );
    this.initialCom = com.clone();
    this.liveCom.copy(com);
    this.partCount = visualParts.filter(
      (p) => p.partKind !== 's1_barrel' && p.partKind !== 's1_rod',
    ).length;

    // 2. Partition visual parts into instanced batches (identical boxes/wheels/tubes when count > 1)
    //    vs individual meshes
    const batchBuckets = new Map<string, InternalVisualPart[]>();
    const standaloneParts: InternalVisualPart[] = [];

    for (const part of visualParts) {
      if (enableInstancing && part.canInstance) {
        const bucketKey = `${part.geometryKey}|${part.materialKey}|${part.secondaryMaterialKey ?? ''}`;
        let list = batchBuckets.get(bucketKey);
        if (!list) {
          list = [];
          batchBuckets.set(bucketKey, list);
        }
        list.push(part);
      } else {
        standaloneParts.push(part);
      }
    }

    for (const [, list] of batchBuckets) {
      if (list.length > 1) {
        this.buildInstancedBatch(list);
      } else if (list.length === 1) {
        standaloneParts.push(list[0]!);
      }
    }

    for (const part of standaloneParts) {
      this.buildStandalonePart(part);
    }

    // 3. Build collision debug meshes (hidden by default)
    for (const col of colliders) {
      this.buildCollisionDebugMesh(col);
    }

    // 4. Build observation helpers: COM marker, X/Y/Z axis arrows, selection highlight cage
    this.comGroup = this.createComMarkerGroup();
    this.comGroup.position.copy(this.liveCom);
    this.comGroup.visible = false;
    this.root.add(this.comGroup);

    this.axesGroup = this.createAxesHelperGroup();
    this.axesGroup.position.copy(this.liveCom);
    this.axesGroup.visible = false;
    this.root.add(this.axesGroup);

    this.selectionGroup = new THREE.Group();
    this.selectionGroup.name = 'selection_highlight';
    this.selectionGroup.visible = false;
    this.root.add(this.selectionGroup);
  }

  public getGroup(): THREE.Group {
    return this.root;
  }

  /** Returns the numeric legend & unit metadata for thermal power-load coloring. */
  public getPowerLoadLegend(): ThermalPowerLegend {
    return THERMAL_POWER_LEGEND;
  }

  /**
   * Resolves a Three.js raycast intersection back to the exact part ID, kind, and bodyIndex
   * (transparently handling both regular meshes and InstancedMesh batches).
   */
  public resolvePartFromIntersection(hit: THREE.Intersection): PickedPartInfo | null {
    const ud = hit.object.userData as Record<string, unknown> | undefined;
    if (!ud) return null;
    if (ud.isInstancedBatch === true && typeof hit.instanceId === 'number') {
      const ids = ud.instancePartIds as readonly string[] | undefined;
      const kinds = ud.instancePartKinds as readonly string[] | undefined;
      const bodies = ud.instanceBodyIndices as readonly number[] | undefined;
      const partId = ids?.[hit.instanceId];
      const partKind = kinds?.[hit.instanceId];
      const bodyIndex = bodies?.[hit.instanceId];
      if (partId !== undefined && partKind !== undefined && bodyIndex !== undefined) {
        return { partId, partKind, bodyIndex };
      }
      return null;
    }
    if (
      typeof ud.partId === 'string' &&
      typeof ud.partKind === 'string' &&
      typeof ud.bodyIndex === 'number'
    ) {
      return { partId: ud.partId, partKind: ud.partKind, bodyIndex: ud.bodyIndex };
    }
    return null;
  }

  /**
   * Applies interpolated rigid-body poses from a read-only physics snapshot.
   * Never mutates `bodyTransforms` or any source IR/machine data.
   */
  public applyBodyPoses(bodyTransforms: ReadonlyArray<BodyPoseTransform>): void {
    if (this.disposed) return;

    const count = Math.min(this.bodyNodes.length, bodyTransforms.length);
    let weightedX = 0;
    let weightedY = 0;
    let weightedZ = 0;
    let massSum = 0;

    for (let i = 0; i < count; i++) {
      const node = this.bodyNodes[i]!;
      const pose = bodyTransforms[i]!;
      const [px, py, pz] = pose.position;
      const [qx, qy, qz, qw] = pose.quaternion;

      node.currentPosition.set(px, py, pz);
      node.currentQuaternion.set(qx, qy, qz, qw);
      node.group.position.set(px, py, pz);
      node.group.quaternion.set(qx, qy, qz, qw);

      weightedX += px * node.massKg;
      weightedY += py * node.massKg;
      weightedZ += pz * node.massKg;
      massSum += node.massKg;
    }

    if (massSum > 0) {
      this.liveCom.set(weightedX / massSum, weightedY / massSum, weightedZ / massSum);
      this.comGroup.position.copy(this.liveCom);
      this.axesGroup.position.copy(this.liveCom);
    }

    this.syncInstancedMatrices();
    this.updateSelectionHighlightTransform();
  }

  /**
   * Observation-only radial exploded view (`t` in `[0, 1]`).
   * Offsets parts visually away from the machine COM without mutating IR or physics.
   */
  public setExplodedFactor(t: number): void {
    if (this.disposed) return;
    const clamped = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
    this.explodedFactor = clamped;
    const dist = clamped * this.maxExplodeDistanceM;

    for (const rec of this.individualParts.values()) {
      rec.mesh.position.copy(rec.baseLocalPosition).addScaledVector(rec.explodeDirLocal, dist);
    }

    this.syncInstancedMatrices();
    this.updateSelectionHighlightTransform();
  }

  public setCollisionDebug(enabled: boolean): void {
    if (this.disposed) return;
    this.collisionDebugEnabled = Boolean(enabled);
    for (const mesh of this.collisionDebugMeshes) {
      mesh.visible = this.collisionDebugEnabled;
    }
  }

  public setShowCom(enabled: boolean): void {
    if (this.disposed) return;
    this.showComEnabled = Boolean(enabled);
    this.comGroup.visible = this.showComEnabled;
  }

  public setShowAxes(enabled: boolean): void {
    if (this.disposed) return;
    this.showAxesEnabled = Boolean(enabled);
    this.axesGroup.visible = this.showAxesEnabled;
  }

  public setSelectedPart(partId: string | null): void {
    if (this.disposed) return;
    if (this.selectedPartId === partId) return;
    this.selectedPartId = partId;
    this.rebuildSelectionHighlight();
    this.applyVisualMaterialState();
  }

  /**
   * Color-codes motors/parts by normalized power load ratio `[0, 1]` using `getThermalColor`.
   * Accepts keys by either `actuatorId` or `partId`. Pass `null` to clear.
   * Pair with `getPowerLoadLegend()` for numeric/unit display (never claims structural stress).
   */
  public setPowerLoadMap(actuatorPowerRatio: ReadonlyMap<string, number> | null): void {
    if (this.disposed) return;
    this.activePowerLoadMap = actuatorPowerRatio;
    this.applyVisualMaterialState();
  }

  /**
   * Enables or disables ghost comparison mode with semi-transparent tint by `slotIndex`.
   * Pass `null` to restore normal PBR materials.
   */
  public setGhostMode(slotIndex: number | null): void {
    if (this.disposed) return;
    if (this.ghostSlotIndex === slotIndex) return;
    this.ghostSlotIndex = slotIndex;

    if (this.activeGhostMaterial) {
      this.materials.releaseGhostMaterial(this.activeGhostMaterial);
      this.activeGhostMaterial = null;
    }
    if (slotIndex !== null) {
      this.activeGhostMaterial = this.materials.createGhostMaterial(slotIndex);
    }
    this.applyVisualMaterialState();
  }

  public getPickableObjects(): THREE.Object3D[] {
    return this.pickableObjects.slice();
  }

  public getStats(): MachineSceneStats {
    return {
      partCount: this.partCount,
      meshCount: this.individualParts.size + this.instancedBatches.length,
      instancedBatchCount: this.instancedBatches.length,
      triangleCount: this.totalTriangleCount,
    };
  }

  /**
   * Releases all owned GPU resources and decrements refcounts on MaterialRegistry and GeometryCache.
   */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.clearSelectionHighlightGeometry();
    this.selectionHighlightMaterial = null;

    if (this.activeGhostMaterial) {
      this.materials.releaseGhostMaterial(this.activeGhostMaterial);
      this.activeGhostMaterial = null;
    }

    for (const rec of this.individualParts.values()) {
      if (rec.overrideMaterial) {
        if (Array.isArray(rec.overrideMaterial)) {
          for (const mat of rec.overrideMaterial) {
            mat.dispose();
          }
        } else {
          rec.overrideMaterial.dispose();
        }
        rec.overrideMaterial = null;
      }
    }

    for (const batchRec of this.instancedBatches) {
      batchRec.batch.mesh.dispose();
    }

    for (const geom of this.ownedAdHocGeometries) {
      geom.dispose();
    }
    this.ownedAdHocGeometries.length = 0;

    for (const mat of this.ownedAdHocMaterials) {
      mat.dispose();
    }
    this.ownedAdHocMaterials.length = 0;

    for (const key of this.acquiredMaterialKeys) {
      this.materials.release(key);
    }
    this.acquiredMaterialKeys.length = 0;

    for (const key of this.acquiredGeometryKeys) {
      this.geometries.release(key);
    }
    this.acquiredGeometryKeys.length = 0;

    if (this.ownsMaterials) {
      this.materials.dispose();
    }
    if (this.ownsGeometries) {
      this.geometries.dispose();
    }

    this.root.clear();
    this.individualParts.clear();
    this.instancedBatches.length = 0;
    this.partToInstancedSlot.clear();
    this.collisionDebugMeshes.length = 0;
    this.pickableObjects.length = 0;
  }

  // -------------------------------------------------------------------------
  // Resource Acquisition Helpers (Tracked for Refcounting)
  // -------------------------------------------------------------------------

  private acquireMaterial(key: MachineMaterialKey): THREE.Material {
    const mat = this.materials.acquire(key);
    this.acquiredMaterialKeys.push(key);
    return mat;
  }

  private acquireGeometry(key: string, factory: () => THREE.BufferGeometry): THREE.BufferGeometry {
    const geom = this.geometries.acquire(key, factory);
    this.acquiredGeometryKeys.push(key);
    return geom;
  }

  // -------------------------------------------------------------------------
  // Scene Extraction from MachineIR or NormalizedMachine / MachineJson
  // -------------------------------------------------------------------------

  private extractSceneDescriptors(
    input: MachineSceneInput,
    sourceMachine?: NormalizedMachine | MachineJson,
  ): {
    visualParts: InternalVisualPart[];
    colliders: InternalColliderDesc[];
    com: THREE.Vector3;
  } {
    if (isMachineIR(input)) {
      return this.extractFromMachineIR(input, sourceMachine);
    }
    return this.extractFromRawMachine(input);
  }

  private extractFromMachineIR(
    ir: MachineIR,
    sourceMachine?: NormalizedMachine | MachineJson,
  ): {
    visualParts: InternalVisualPart[];
    colliders: InternalColliderDesc[];
    com: THREE.Vector3;
  } {
    const sourcePartMap = new Map<string, PartInput>();
    if (sourceMachine) {
      for (const p of sourceMachine.parts) {
        sourcePartMap.set(p.id, p);
      }
    }

    const actuatorByMotorPart = new Map<string, { sku: string; ratio: number }>();
    for (const act of ir.actuators) {
      this.actuatorToMotorPart.set(act.actuatorId, act.motorPartId);
      actuatorByMotorPart.set(act.motorPartId, { sku: act.sku, ratio: act.ratio });
    }

    const visualParts: InternalVisualPart[] = [];
    const colliders: InternalColliderDesc[] = [];

    for (let bodyIndex = 0; bodyIndex < ir.bodies.length; bodyIndex++) {
      const body = ir.bodies[bodyIndex]!;
      const bodyGroup = new THREE.Group();
      bodyGroup.name = `body_${body.bodyId}`;
      const initPos = new THREE.Vector3(
        body.centerOfMass[0],
        body.centerOfMass[1],
        body.centerOfMass[2],
      );
      const initQuat = new THREE.Quaternion(0, 0, 0, 1);
      bodyGroup.position.copy(initPos);
      bodyGroup.quaternion.copy(initQuat);
      this.root.add(bodyGroup);

      this.bodyNodes.push({
        bodyIndex,
        bodyId: body.bodyId,
        massKg: body.massKg,
        group: bodyGroup,
        initialPosition: initPos.clone(),
        initialQuaternion: initQuat.clone(),
        currentPosition: initPos.clone(),
        currentQuaternion: initQuat.clone(),
      });

      const partKindById = new Map<string, PartKind>();
      for (const p of body.parts) {
        partKindById.set(p.partId, p.partKind);
      }

      for (const col of body.colliders) {
        const localPosition = new THREE.Vector3(
          col.localPosition[0],
          col.localPosition[1],
          col.localPosition[2],
        );
        const localQuaternion = new THREE.Quaternion(
          col.localRotation[0],
          col.localRotation[1],
          col.localRotation[2],
          col.localRotation[3],
        );
        const initialWorldPosition = new THREE.Vector3(
          col.worldPosition[0],
          col.worldPosition[1],
          col.worldPosition[2],
        );

        if (col.ownerKind === 's1_barrel') {
          const { lengthM, outerRadiusM, innerRadiusM } = SLIDER_S1_SPEC.outer;
          const wall = outerRadiusM - innerRadiusM;
          visualParts.push({
            partId: col.colliderId,
            partKind: 's1_barrel',
            bodyIndex,
            materialKey: 's1_barrel',
            geometryKey: tubeGeometryKey(lengthM, outerRadiusM, wall),
            createGeometry: () => createS1BarrelGeometry(),
            localPosition,
            localQuaternion,
            initialWorldPosition,
            canInstance: true,
          });
          colliders.push({
            colliderId: col.colliderId,
            bodyIndex,
            partId: col.colliderId,
            ownerKind: 's1_barrel',
            isTubeApprox: true,
            shapeKind: 'cylinderX',
            cylLength: lengthM,
            cylRadius: outerRadiusM,
            localPosition,
            localQuaternion,
          });
          continue;
        }

        if (col.ownerKind === 's1_rod') {
          const { lengthM, outerRadiusM } = SLIDER_S1_SPEC.rod;
          visualParts.push({
            partId: col.colliderId,
            partKind: 's1_rod',
            bodyIndex,
            materialKey: 's1_rod',
            geometryKey: cylinderXGeometryKey(lengthM, outerRadiusM),
            createGeometry: () => createS1RodGeometry(),
            localPosition,
            localQuaternion,
            initialWorldPosition,
            canInstance: true,
          });
          colliders.push({
            colliderId: col.colliderId,
            bodyIndex,
            partId: col.colliderId,
            ownerKind: 's1_rod',
            isTubeApprox: false,
            shapeKind: 'cylinderX',
            cylLength: lengthM,
            cylRadius: outerRadiusM,
            localPosition,
            localQuaternion,
          });
          continue;
        }

        // Standard part collider
        const partKind = partKindById.get(col.partId) ?? 'box';
        const sourcePart = sourcePartMap.get(col.partId);
        const matKey = resolveMaterialKeyFromIR(partKind, col.contactMaterial, sourcePart);

        const visual = this.createVisualDescriptorForPart(
          col,
          partKind,
          bodyIndex,
          matKey,
          localPosition,
          localQuaternion,
          initialWorldPosition,
          sourcePart,
          actuatorByMotorPart.get(col.partId),
        );
        visualParts.push(visual);

        const isTubeApprox = partKind === 'tube';
        colliders.push(
          col.shape.kind === 'box'
            ? {
                colliderId: col.colliderId,
                bodyIndex,
                partId: col.partId,
                ownerKind: 'part',
                isTubeApprox: false,
                shapeKind: 'box',
                boxSize: col.shape.size,
                localPosition,
                localQuaternion,
              }
            : {
                colliderId: col.colliderId,
                bodyIndex,
                partId: col.partId,
                ownerKind: 'part',
                isTubeApprox,
                shapeKind: 'cylinderX',
                cylLength: col.shape.length,
                cylRadius: col.shape.radius,
                localPosition,
                localQuaternion,
              },
        );
      }
    }

    const com = new THREE.Vector3(
      ir.metrics.centerOfMass[0],
      ir.metrics.centerOfMass[1],
      ir.metrics.centerOfMass[2],
    );
    return { visualParts, colliders, com };
  }

  private createVisualDescriptorForPart(
    col: ColliderIR,
    partKind: PartKind,
    bodyIndex: number,
    materialKey: MachineMaterialKey,
    localPosition: THREE.Vector3,
    localQuaternion: THREE.Quaternion,
    initialWorldPosition: THREE.Vector3,
    sourcePart?: PartInput,
    actuatorInfo?: { sku: string; ratio: number },
  ): InternalVisualPart {
    if (partKind === 'wheel' && col.shape.kind === 'cylinderX') {
      const radiusM = col.shape.radius;
      const widthM = col.shape.length;
      return {
        partId: col.partId,
        partKind,
        bodyIndex,
        materialKey: 'rubber',
        secondaryMaterialKey: 'wheel_rim',
        geometryKey: wheelGeometryKey(radiusM, widthM),
        createGeometry: () => createWheelGeometry({ radiusM, widthM }),
        localPosition,
        localQuaternion,
        initialWorldPosition,
        canInstance: true,
      };
    }

    if (partKind === 'tube' && col.shape.kind === 'cylinderX') {
      const length = col.shape.length;
      const outerRadius = col.shape.radius;
      const innerRadius =
        col.shape.innerRadius ??
        (sourcePart && sourcePart.kind === 'tube'
          ? sourcePart.outerRadius - sourcePart.wall
          : outerRadius * 0.7);
      const wall = Math.max(0.001, outerRadius - innerRadius);
      return {
        partId: col.partId,
        partKind,
        bodyIndex,
        materialKey,
        geometryKey: tubeGeometryKey(length, outerRadius, wall),
        createGeometry: () => createTubeGeometry(length, outerRadius, wall),
        localPosition,
        localQuaternion,
        initialWorldPosition,
        canInstance: true,
      };
    }

    if (partKind === 'motor' && col.shape.kind === 'box') {
      let sizeM = col.shape.size;
      if (sourcePart && sourcePart.kind === 'motor') {
        sizeM = computeMotorHousingSizeM(sourcePart.sku, sourcePart.ratio);
      } else if (actuatorInfo) {
        sizeM = computeMotorHousingSizeM(
          actuatorInfo.sku as MotorSku,
          actuatorInfo.ratio as GearRatio,
        );
      }
      const shaftRadius = Math.min(sizeM[1], sizeM[2]) * 0.18;
      const shaftLength = 0.008;
      return {
        partId: col.partId,
        partKind,
        bodyIndex,
        materialKey: 'motor',
        geometryKey: boxGeometryKey(sizeM),
        createGeometry: () => createBoxGeometry(sizeM),
        localPosition,
        localQuaternion,
        initialWorldPosition,
        canInstance: false,
        motorShaft: {
          offsetXM: sizeM[0] * 0.5 + shaftLength * 0.5,
          lengthM: shaftLength,
          radiusM: shaftRadius,
        },
      };
    }

    // box, ballast, battery, computer
    const size: readonly [number, number, number] =
      col.shape.kind === 'box'
        ? col.shape.size
        : [col.shape.length, col.shape.radius * 2, col.shape.radius * 2];
    const canInstance = partKind === 'box' || partKind === 'ballast';
    return {
      partId: col.partId,
      partKind,
      bodyIndex,
      materialKey,
      geometryKey: boxGeometryKey(size),
      createGeometry: () => createBoxGeometry(size),
      localPosition,
      localQuaternion,
      initialWorldPosition,
      canInstance,
    };
  }

  private extractFromRawMachine(machine: NormalizedMachine | MachineJson): {
    visualParts: InternalVisualPart[];
    colliders: InternalColliderDesc[];
    com: THREE.Vector3;
  } {
    for (const act of machine.actuators) {
      this.actuatorToMotorPart.set(act.id, act.motor);
    }

    const visualParts: InternalVisualPart[] = [];
    const colliders: InternalColliderDesc[] = [];
    const partById = new Map<string, { part: PartInput; bodyIndex: number }>();

    let weightedX = 0;
    let weightedY = 0;
    let weightedZ = 0;
    let totalMassKg = 0;

    for (let i = 0; i < machine.parts.length; i++) {
      const part = machine.parts[i]!;
      const props = computePartProperties(part);
      const pos = new THREE.Vector3(part.pose.p[0], part.pose.p[1], part.pose.p[2]);
      const quat = new THREE.Quaternion(
        part.pose.q[0],
        part.pose.q[1],
        part.pose.q[2],
        part.pose.q[3],
      );

      const bodyGroup = new THREE.Group();
      bodyGroup.name = `body_${part.id}`;
      bodyGroup.position.copy(pos);
      bodyGroup.quaternion.copy(quat);
      this.root.add(bodyGroup);

      this.bodyNodes.push({
        bodyIndex: i,
        bodyId: part.id,
        massKg: props.massKg,
        group: bodyGroup,
        initialPosition: pos.clone(),
        initialQuaternion: quat.clone(),
        currentPosition: pos.clone(),
        currentQuaternion: quat.clone(),
      });
      partById.set(part.id, { part, bodyIndex: i });

      weightedX += pos.x * props.massKg;
      weightedY += pos.y * props.massKg;
      weightedZ += pos.z * props.massKg;
      totalMassKg += props.massKg;

      const zeroPos = new THREE.Vector3(0, 0, 0);
      const idQuat = new THREE.Quaternion(0, 0, 0, 1);

      switch (part.kind) {
        case 'box': {
          visualParts.push({
            partId: part.id,
            partKind: 'box',
            bodyIndex: i,
            materialKey: part.material as MaterialId,
            geometryKey: boxGeometryKey(part.size),
            createGeometry: () => createBoxGeometry(part.size),
            localPosition: zeroPos,
            localQuaternion: idQuat,
            initialWorldPosition: pos.clone(),
            canInstance: true,
          });
          colliders.push({
            colliderId: `part:${part.id}`,
            bodyIndex: i,
            partId: part.id,
            ownerKind: 'part',
            isTubeApprox: false,
            shapeKind: 'box',
            boxSize: part.size,
            localPosition: zeroPos,
            localQuaternion: idQuat,
          });
          break;
        }
        case 'ballast': {
          visualParts.push({
            partId: part.id,
            partKind: 'ballast',
            bodyIndex: i,
            materialKey: 'ballast',
            geometryKey: boxGeometryKey(part.size),
            createGeometry: () => createBoxGeometry(part.size),
            localPosition: zeroPos,
            localQuaternion: idQuat,
            initialWorldPosition: pos.clone(),
            canInstance: true,
          });
          colliders.push({
            colliderId: `part:${part.id}`,
            bodyIndex: i,
            partId: part.id,
            ownerKind: 'part',
            isTubeApprox: false,
            shapeKind: 'box',
            boxSize: part.size,
            localPosition: zeroPos,
            localQuaternion: idQuat,
          });
          break;
        }
        case 'tube': {
          visualParts.push({
            partId: part.id,
            partKind: 'tube',
            bodyIndex: i,
            materialKey: part.material as MaterialId,
            geometryKey: tubeGeometryKey(part.length, part.outerRadius, part.wall),
            createGeometry: () => createTubeGeometry(part.length, part.outerRadius, part.wall),
            localPosition: zeroPos,
            localQuaternion: idQuat,
            initialWorldPosition: pos.clone(),
            canInstance: true,
          });
          colliders.push({
            colliderId: `part:${part.id}`,
            bodyIndex: i,
            partId: part.id,
            ownerKind: 'part',
            isTubeApprox: true,
            shapeKind: 'cylinderX',
            cylLength: part.length,
            cylRadius: part.outerRadius,
            localPosition: zeroPos,
            localQuaternion: idQuat,
          });
          break;
        }
        case 'wheel': {
          const spec = WHEELS[part.sku as WheelSku];
          visualParts.push({
            partId: part.id,
            partKind: 'wheel',
            bodyIndex: i,
            materialKey: 'rubber',
            secondaryMaterialKey: 'wheel_rim',
            geometryKey: wheelGeometryKey(spec.radiusM, spec.widthM),
            createGeometry: () => createWheelGeometry(part.sku as WheelSku),
            localPosition: zeroPos,
            localQuaternion: idQuat,
            initialWorldPosition: pos.clone(),
            canInstance: true,
          });
          colliders.push({
            colliderId: `part:${part.id}`,
            bodyIndex: i,
            partId: part.id,
            ownerKind: 'part',
            isTubeApprox: false,
            shapeKind: 'cylinderX',
            cylLength: spec.widthM,
            cylRadius: spec.radiusM,
            localPosition: zeroPos,
            localQuaternion: idQuat,
          });
          break;
        }
        case 'motor': {
          const sizeM = computeMotorHousingSizeM(part.sku as MotorSku, part.ratio as GearRatio);
          const motorGeom = createMotorGeometry(part.sku as MotorSku, part.ratio as GearRatio);
          motorGeom.housing.dispose();
          motorGeom.shaftBoss.dispose();
          visualParts.push({
            partId: part.id,
            partKind: 'motor',
            bodyIndex: i,
            materialKey: 'motor',
            geometryKey: boxGeometryKey(sizeM),
            createGeometry: () => createBoxGeometry(sizeM),
            localPosition: zeroPos,
            localQuaternion: idQuat,
            initialWorldPosition: pos.clone(),
            canInstance: false,
            motorShaft: {
              offsetXM: motorGeom.shaftBossOffsetXM,
              lengthM: motorGeom.shaftBossLengthM,
              radiusM: motorGeom.shaftBossRadiusM,
            },
          });
          colliders.push({
            colliderId: `part:${part.id}`,
            bodyIndex: i,
            partId: part.id,
            ownerKind: 'part',
            isTubeApprox: false,
            shapeKind: 'box',
            boxSize: sizeM,
            localPosition: zeroPos,
            localQuaternion: idQuat,
          });
          break;
        }
        case 'battery': {
          const sizeM = BATTERIES[part.sku as BatterySku].sizeM;
          visualParts.push({
            partId: part.id,
            partKind: 'battery',
            bodyIndex: i,
            materialKey: 'battery',
            geometryKey: boxGeometryKey(sizeM),
            createGeometry: () => createBoxGeometry(sizeM),
            localPosition: zeroPos,
            localQuaternion: idQuat,
            initialWorldPosition: pos.clone(),
            canInstance: false,
          });
          colliders.push({
            colliderId: `part:${part.id}`,
            bodyIndex: i,
            partId: part.id,
            ownerKind: 'part',
            isTubeApprox: false,
            shapeKind: 'box',
            boxSize: sizeM,
            localPosition: zeroPos,
            localQuaternion: idQuat,
          });
          break;
        }
        case 'computer': {
          const sizeM = COMPUTERS[part.sku as ComputerSku].sizeM;
          visualParts.push({
            partId: part.id,
            partKind: 'computer',
            bodyIndex: i,
            materialKey: 'computer',
            geometryKey: boxGeometryKey(sizeM),
            createGeometry: () => createBoxGeometry(sizeM),
            localPosition: zeroPos,
            localQuaternion: idQuat,
            initialWorldPosition: pos.clone(),
            canInstance: false,
          });
          colliders.push({
            colliderId: `part:${part.id}`,
            bodyIndex: i,
            partId: part.id,
            ownerKind: 'part',
            isTubeApprox: false,
            shapeKind: 'box',
            boxSize: sizeM,
            localPosition: zeroPos,
            localQuaternion: idQuat,
          });
          break;
        }
      }
    }

    // Add S1 barrel/rod visual + collider units for slider joints in raw machine JSON
    for (const joint of machine.joints) {
      if (joint.kind !== 'slider') continue;
      const hostA = partById.get(joint.a);
      const hostB = partById.get(joint.b);
      if (!hostA || !hostB) continue;

      const qAxisA = quatFromXAxis(joint.axisA);
      const qAxisB = quatFromXAxis(joint.axisB);
      const axisAVec = new THREE.Vector3(joint.axisA[0], joint.axisA[1], joint.axisA[2]).normalize();
      const axisBVec = new THREE.Vector3(joint.axisB[0], joint.axisB[1], joint.axisB[2]).normalize();

      const barrelLocalPos = new THREE.Vector3(
        joint.anchorA[0],
        joint.anchorA[1],
        joint.anchorA[2],
      ).addScaledVector(axisAVec, SLIDER_S1_SPEC.outer.lengthM * 0.5);
      const barrelLocalQuat = new THREE.Quaternion(qAxisA[0], qAxisA[1], qAxisA[2], qAxisA[3]);
      const barrelWorldPos = barrelLocalPos
        .clone()
        .applyQuaternion(this.bodyNodes[hostA.bodyIndex]!.initialQuaternion)
        .add(this.bodyNodes[hostA.bodyIndex]!.initialPosition);

      const { lengthM: bLen, outerRadiusM: bRo, innerRadiusM: bRi } = SLIDER_S1_SPEC.outer;
      const barrelId = `s1_barrel:${joint.id}`;
      visualParts.push({
        partId: barrelId,
        partKind: 's1_barrel',
        bodyIndex: hostA.bodyIndex,
        materialKey: 's1_barrel',
        geometryKey: tubeGeometryKey(bLen, bRo, bRo - bRi),
        createGeometry: () => createS1BarrelGeometry(),
        localPosition: barrelLocalPos,
        localQuaternion: barrelLocalQuat,
        initialWorldPosition: barrelWorldPos,
        canInstance: true,
      });
      colliders.push({
        colliderId: barrelId,
        bodyIndex: hostA.bodyIndex,
        partId: barrelId,
        ownerKind: 's1_barrel',
        isTubeApprox: true,
        shapeKind: 'cylinderX',
        cylLength: bLen,
        cylRadius: bRo,
        localPosition: barrelLocalPos,
        localQuaternion: barrelLocalQuat,
      });

      const rodLocalPos = new THREE.Vector3(
        joint.anchorB[0],
        joint.anchorB[1],
        joint.anchorB[2],
      ).addScaledVector(axisBVec, -SLIDER_S1_SPEC.rod.lengthM * 0.5);
      const rodLocalQuat = new THREE.Quaternion(qAxisB[0], qAxisB[1], qAxisB[2], qAxisB[3]);
      const rodWorldPos = rodLocalPos
        .clone()
        .applyQuaternion(this.bodyNodes[hostB.bodyIndex]!.initialQuaternion)
        .add(this.bodyNodes[hostB.bodyIndex]!.initialPosition);

      const { lengthM: rLen, outerRadiusM: rRo } = SLIDER_S1_SPEC.rod;
      const rodId = `s1_rod:${joint.id}`;
      visualParts.push({
        partId: rodId,
        partKind: 's1_rod',
        bodyIndex: hostB.bodyIndex,
        materialKey: 's1_rod',
        geometryKey: cylinderXGeometryKey(rLen, rRo),
        createGeometry: () => createS1RodGeometry(),
        localPosition: rodLocalPos,
        localQuaternion: rodLocalQuat,
        initialWorldPosition: rodWorldPos,
        canInstance: true,
      });
      colliders.push({
        colliderId: rodId,
        bodyIndex: hostB.bodyIndex,
        partId: rodId,
        ownerKind: 's1_rod',
        isTubeApprox: false,
        shapeKind: 'cylinderX',
        cylLength: rLen,
        cylRadius: rRo,
        localPosition: rodLocalPos,
        localQuaternion: rodLocalQuat,
      });
    }

    const com =
      totalMassKg > 0
        ? new THREE.Vector3(weightedX / totalMassKg, weightedY / totalMassKg, weightedZ / totalMassKg)
        : new THREE.Vector3(0, 0, 0);

    return { visualParts, colliders, com };
  }

  // -------------------------------------------------------------------------
  // Mesh & Batch Construction
  // -------------------------------------------------------------------------

  private computeExplodeDirectionWorld(worldPos: THREE.Vector3, indexSeed: number): THREE.Vector3 {
    const dir = worldPos.clone().sub(this.initialCom);
    if (dir.lengthSq() > 1e-8) {
      return dir.normalize();
    }
    // Deterministic fallback radial vector if part sits exactly at machine COM
    const angle = (indexSeed * 2.399963229728653) % (Math.PI * 2);
    return new THREE.Vector3(Math.cos(angle), 0.35, Math.sin(angle)).normalize();
  }

  private buildStandalonePart(part: InternalVisualPart): void {
    const bodyNode = this.bodyNodes[part.bodyIndex]!;
    const geometry = this.acquireGeometry(part.geometryKey, part.createGeometry);

    const material: THREE.Material | THREE.Material[] = part.secondaryMaterialKey
      ? [this.acquireMaterial(part.materialKey), this.acquireMaterial(part.secondaryMaterialKey)]
      : this.acquireMaterial(part.materialKey);

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `part_${part.partId}`;
    mesh.position.copy(part.localPosition);
    mesh.quaternion.copy(part.localQuaternion);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData = {
      partId: part.partId,
      partKind: part.partKind,
      bodyIndex: part.bodyIndex,
    };

    const extraVisualChildren: { readonly mesh: THREE.Mesh; readonly originalMaterial: THREE.Material }[] =
      [];
    if (part.motorShaft) {
      const shaftKey = motorShaftGeometryKey(part.motorShaft.lengthM, part.motorShaft.radiusM);
      const shaftGeom = this.acquireGeometry(shaftKey, () =>
        createCylinderXGeometry(part.motorShaft!.lengthM, part.motorShaft!.radiusM, 16),
      );
      const shaftMat = this.acquireMaterial('motor_shaft');
      const shaftMesh = new THREE.Mesh(shaftGeom, shaftMat);
      shaftMesh.name = `part_${part.partId}_shaft_boss`;
      shaftMesh.position.set(part.motorShaft.offsetXM, 0, 0);
      shaftMesh.castShadow = true;
      shaftMesh.receiveShadow = true;
      shaftMesh.userData = {
        partId: part.partId,
        partKind: part.partKind,
        bodyIndex: part.bodyIndex,
        isVisualFastenerDetail: true,
      };
      mesh.add(shaftMesh);
      extraVisualChildren.push({ mesh: shaftMesh, originalMaterial: shaftMat });
      this.totalTriangleCount += countGeometryTriangles(shaftGeom);
    }

    bodyNode.group.add(mesh);
    this.pickableObjects.push(mesh);
    this.totalTriangleCount += countGeometryTriangles(geometry);

    const explodeWorld = this.computeExplodeDirectionWorld(
      part.initialWorldPosition,
      this.individualParts.size,
    );
    const invBodyQuat = bodyNode.initialQuaternion.clone().invert();
    const explodeDirLocal = explodeWorld.clone().applyQuaternion(invBodyQuat);

    this.individualParts.set(part.partId, {
      partId: part.partId,
      partKind: part.partKind,
      bodyIndex: part.bodyIndex,
      mesh,
      baseLocalPosition: part.localPosition.clone(),
      baseLocalQuaternion: part.localQuaternion.clone(),
      explodeDirLocal,
      originalMaterial: material,
      extraVisualChildren,
      overrideMaterial: null,
    });
  }

  private buildInstancedBatch(parts: readonly InternalVisualPart[]): void {
    const first = parts[0]!;
    const geometry = this.acquireGeometry(first.geometryKey, first.createGeometry);
    const material: THREE.Material | THREE.Material[] = first.secondaryMaterialKey
      ? [this.acquireMaterial(first.materialKey), this.acquireMaterial(first.secondaryMaterialKey)]
      : this.acquireMaterial(first.materialKey);

    const members: InstancedPartMember[] = [];
    const baseLocalPositions: THREE.Vector3[] = [];
    const baseLocalQuaternions: THREE.Quaternion[] = [];
    const explodeDirsWorld: THREE.Vector3[] = [];

    const batchIndex = this.instancedBatches.length;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const bodyNode = this.bodyNodes[part.bodyIndex]!;
      const matBody = new THREE.Matrix4().compose(
        bodyNode.currentPosition,
        bodyNode.currentQuaternion,
        this.tmpScaleOne,
      );
      const matLocal = new THREE.Matrix4().compose(
        part.localPosition,
        part.localQuaternion,
        this.tmpScaleOne,
      );
      const matWorld = new THREE.Matrix4().multiplyMatrices(matBody, matLocal);

      members.push({
        partId: part.partId,
        partKind: part.partKind,
        bodyIndex: part.bodyIndex,
        localMatrix: matWorld,
      });
      baseLocalPositions.push(part.localPosition.clone());
      baseLocalQuaternions.push(part.localQuaternion.clone());
      explodeDirsWorld.push(
        this.computeExplodeDirectionWorld(part.initialWorldPosition, batchIndex * 31 + i),
      );

      this.partToInstancedSlot.set(part.partId, { batchIndex, instanceIndex: i });
    }

    const batch = createInstancedPartBatch(geometry, first.geometryKey, material, members);
    this.instancedContainer.add(batch.mesh);
    this.pickableObjects.push(batch.mesh);
    this.totalTriangleCount += batch.trianglesPerInstance * members.length;

    this.instancedBatches.push({
      batch,
      originalMaterial: material,
      baseLocalPositions,
      baseLocalQuaternions,
      explodeDirsWorld,
    });
  }

  private buildCollisionDebugMesh(col: InternalColliderDesc): void {
    const bodyNode = this.bodyNodes[col.bodyIndex]!;
    const matKey: MachineMaterialKey = col.isTubeApprox ? 'tubeApprox' : 'collisionDebug';
    const material = this.acquireMaterial(matKey);

    let geometry: THREE.BufferGeometry;
    if (col.shapeKind === 'box' && col.boxSize) {
      const size = col.boxSize;
      geometry = this.acquireGeometry(boxGeometryKey(size), () => createBoxGeometry(size));
    } else {
      const len = col.cylLength ?? 0.1;
      const rad = col.cylRadius ?? 0.025;
      const key = col.isTubeApprox
        ? `tube_approx_col:${len.toFixed(6)}:${rad.toFixed(6)}`
        : cylinderXGeometryKey(len, rad);
      geometry = this.acquireGeometry(key, () =>
        col.ownerKind === 's1_barrel'
          ? createS1BarrelColliderGeometry()
          : col.isTubeApprox
            ? createTubeApproxColliderGeometry(len, rad)
            : createCylinderXGeometry(len, rad),
      );
    }

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `collider_debug_${col.colliderId}`;
    mesh.position.copy(col.localPosition);
    mesh.quaternion.copy(col.localQuaternion);
    mesh.visible = false;
    mesh.renderOrder = 2;
    mesh.userData = {
      isCollisionDebug: true,
      colliderId: col.colliderId,
      colliderOwnerKind: col.ownerKind,
      isTubeOuterCylinderApprox: col.isTubeApprox,
      partId: col.partId,
      bodyIndex: col.bodyIndex,
    };

    bodyNode.group.add(mesh);
    this.collisionDebugMeshes.push(mesh);
  }

  // -------------------------------------------------------------------------
  // Observation Helpers: COM Marker, X/Y/Z Axes, Selection Highlight
  // -------------------------------------------------------------------------

  private createComMarkerGroup(): THREE.Group {
    const group = new THREE.Group();
    group.name = 'com_marker';

    const sphereGeom = new THREE.SphereGeometry(0.022, 16, 12);
    const sphereMat = new THREE.MeshBasicMaterial({
      color: 0xfacc15,
      depthTest: false,
      transparent: true,
      opacity: 0.92,
    });
    this.ownedAdHocGeometries.push(sphereGeom);
    this.ownedAdHocMaterials.push(sphereMat);

    const sphere = new THREE.Mesh(sphereGeom, sphereMat);
    sphere.renderOrder = 10;
    group.add(sphere);

    const arm = 0.08;
    const crossVerts = new Float32Array([
      -arm, 0, 0, arm, 0, 0,
      0, -arm, 0, 0, arm, 0,
      0, 0, -arm, 0, 0, arm,
    ]);
    const crossGeom = new THREE.BufferGeometry();
    crossGeom.setAttribute('position', new THREE.BufferAttribute(crossVerts, 3));
    const crossMat = new THREE.LineBasicMaterial({
      color: 0xfef08a,
      depthTest: false,
    });
    this.ownedAdHocGeometries.push(crossGeom);
    this.ownedAdHocMaterials.push(crossMat);

    const cross = new THREE.LineSegments(crossGeom, crossMat);
    cross.renderOrder = 10;
    group.add(cross);

    return group;
  }

  private createAxesHelperGroup(): THREE.Group {
    const group = new THREE.Group();
    group.name = 'axes_arrows';

    const axisLength = 0.32;
    const headLength = 0.06;
    const headRadius = 0.016;
    const shaftRadius = 0.0055;
    const labelSize = 0.045;

    const specs: readonly {
      readonly letter: 'X' | 'Y' | 'Z';
      readonly dir: THREE.Vector3;
      readonly color: number;
    }[] = [
      { letter: 'X', dir: new THREE.Vector3(1, 0, 0), color: 0xef4444 },
      { letter: 'Y', dir: new THREE.Vector3(0, 1, 0), color: 0x22c55e },
      { letter: 'Z', dir: new THREE.Vector3(0, 0, 1), color: 0x3b82f6 },
    ];

    const up = new THREE.Vector3(0, 1, 0);

    for (const spec of specs) {
      const mat = new THREE.MeshBasicMaterial({ color: spec.color, depthTest: false });
      const lineMat = new THREE.LineBasicMaterial({ color: spec.color, depthTest: false });
      this.ownedAdHocMaterials.push(mat, lineMat);

      const shaftLen = axisLength - headLength;
      const shaftGeom = new THREE.CylinderGeometry(shaftRadius, shaftRadius, shaftLen, 10);
      const coneGeom = new THREE.ConeGeometry(headRadius, headLength, 12);
      const labelGeom = buildAxisLetterGeometry(spec.letter, labelSize);
      this.ownedAdHocGeometries.push(shaftGeom, coneGeom, labelGeom);

      const axisSub = new THREE.Group();
      axisSub.name = `axis_${spec.letter}`;

      const q = new THREE.Quaternion().setFromUnitVectors(up, spec.dir);
      const shaft = new THREE.Mesh(shaftGeom, mat);
      shaft.position.copy(spec.dir).multiplyScalar(shaftLen * 0.5);
      shaft.quaternion.copy(q);
      shaft.renderOrder = 9;
      axisSub.add(shaft);

      const cone = new THREE.Mesh(coneGeom, mat);
      cone.position.copy(spec.dir).multiplyScalar(shaftLen + headLength * 0.5);
      cone.quaternion.copy(q);
      cone.renderOrder = 9;
      axisSub.add(cone);

      const label = new THREE.LineSegments(labelGeom, lineMat);
      label.name = `axis_label_${spec.letter}`;
      label.position.copy(spec.dir).multiplyScalar(axisLength + labelSize * 0.85);
      label.renderOrder = 10;
      axisSub.add(label);

      group.add(axisSub);
    }

    return group;
  }

  private clearSelectionHighlightGeometry(): void {
    while (this.selectionGroup.children.length > 0) {
      const child = this.selectionGroup.children[0]!;
      this.selectionGroup.remove(child);
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
      }
    }
  }

  private rebuildSelectionHighlight(): void {
    this.clearSelectionHighlightGeometry();
    if (!this.selectedPartId) {
      this.selectionGroup.visible = false;
      return;
    }

    let sourceGeometry: THREE.BufferGeometry | null = null;
    const standalone = this.individualParts.get(this.selectedPartId);
    if (standalone) {
      sourceGeometry = standalone.mesh.geometry;
    } else {
      const slot = this.partToInstancedSlot.get(this.selectedPartId);
      if (slot) {
        sourceGeometry = this.instancedBatches[slot.batchIndex]!.batch.mesh.geometry;
      }
    }

    if (!sourceGeometry) {
      this.selectionGroup.visible = false;
      return;
    }

    if (!this.selectionHighlightMaterial) {
      this.selectionHighlightMaterial = this.acquireMaterial('selectionHighlight');
    }

    const highlightGeom = sourceGeometry.clone();
    const highlightMesh = new THREE.Mesh(highlightGeom, this.selectionHighlightMaterial);
    highlightMesh.scale.setScalar(1.03);
    highlightMesh.renderOrder = 12;
    highlightMesh.userData = { isSelectionHighlight: true, partId: this.selectedPartId };

    this.selectionGroup.add(highlightMesh);
    this.selectionGroup.visible = true;
    this.updateSelectionHighlightTransform();
  }

  private updateSelectionHighlightTransform(): void {
    if (!this.selectedPartId || !this.selectionGroup.visible) return;

    const standalone = this.individualParts.get(this.selectedPartId);
    if (standalone) {
      const bodyNode = this.bodyNodes[standalone.bodyIndex]!;
      this.tmpMatBody.compose(bodyNode.currentPosition, bodyNode.currentQuaternion, this.tmpScaleOne);
      this.tmpMatLocal.compose(standalone.mesh.position, standalone.mesh.quaternion, this.tmpScaleOne);
      this.tmpMatFinal.multiplyMatrices(this.tmpMatBody, this.tmpMatLocal);
      this.tmpMatFinal.decompose(
        this.selectionGroup.position,
        this.selectionGroup.quaternion,
        this.tmpVecA,
      );
      return;
    }

    const slot = this.partToInstancedSlot.get(this.selectedPartId);
    if (slot) {
      const batchRec = this.instancedBatches[slot.batchIndex]!;
      batchRec.batch.mesh.getMatrixAt(slot.instanceIndex, this.tmpMatFinal);
      this.tmpMatFinal.decompose(
        this.selectionGroup.position,
        this.selectionGroup.quaternion,
        this.tmpVecA,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Transform & Material Synchronization
  // -------------------------------------------------------------------------

  private syncInstancedMatrices(): void {
    const explodeDist = this.explodedFactor * this.maxExplodeDistanceM;

    for (const batchRec of this.instancedBatches) {
      const { batch, baseLocalPositions, baseLocalQuaternions, explodeDirsWorld } = batchRec;
      for (let i = 0; i < batch.members.length; i++) {
        const member = batch.members[i]!;
        const bodyNode = this.bodyNodes[member.bodyIndex]!;
        const localPos = baseLocalPositions[i]!;
        const localQuat = baseLocalQuaternions[i]!;

        this.tmpMatBody.compose(
          bodyNode.currentPosition,
          bodyNode.currentQuaternion,
          this.tmpScaleOne,
        );
        this.tmpMatLocal.compose(localPos, localQuat, this.tmpScaleOne);
        this.tmpMatFinal.multiplyMatrices(this.tmpMatBody, this.tmpMatLocal);

        if (explodeDist > 0) {
          const dir = explodeDirsWorld[i]!;
          this.tmpVecA.copy(dir).applyQuaternion(bodyNode.currentQuaternion);
          this.tmpMatFinal.elements[12] =
            (this.tmpMatFinal.elements[12] ?? 0) + this.tmpVecA.x * explodeDist;
          this.tmpMatFinal.elements[13] =
            (this.tmpMatFinal.elements[13] ?? 0) + this.tmpVecA.y * explodeDist;
          this.tmpMatFinal.elements[14] =
            (this.tmpMatFinal.elements[14] ?? 0) + this.tmpVecA.z * explodeDist;
        }

        batch.setMemberMatrix(i, this.tmpMatFinal);
      }
      batch.commitTransforms();
    }
  }

  private resolvePowerRatioForPart(partId: string): number | null {
    if (!this.activePowerLoadMap) return null;
    const direct = this.activePowerLoadMap.get(partId);
    if (direct !== undefined) return direct;

    for (const [actId, motorPartId] of this.actuatorToMotorPart.entries()) {
      if (motorPartId === partId) {
        const ratio = this.activePowerLoadMap.get(actId);
        if (ratio !== undefined) return ratio;
      }
    }
    return null;
  }

  private applyVisualMaterialState(): void {
    const ghostMat = this.activeGhostMaterial;

    // 1. Standalone meshes
    for (const rec of this.individualParts.values()) {
      if (ghostMat) {
        rec.mesh.material = ghostMat;
        for (const extra of rec.extraVisualChildren) {
          extra.mesh.material = ghostMat;
        }
        continue;
      }

      const powerRatio = this.resolvePowerRatioForPart(rec.partId);
      const isSelected = this.selectedPartId === rec.partId;

      if (powerRatio !== null || isSelected) {
        if (Array.isArray(rec.originalMaterial)) {
          if (!Array.isArray(rec.overrideMaterial)) {
            if (rec.overrideMaterial) {
              rec.overrideMaterial.dispose();
            }
            rec.overrideMaterial = rec.originalMaterial.map((m) =>
              m instanceof THREE.MeshStandardMaterial
                ? m.clone()
                : new THREE.MeshStandardMaterial({ metalness: 0.5, roughness: 0.45 }),
            );
          }
          for (let k = 0; k < rec.overrideMaterial.length; k++) {
            const ov = rec.overrideMaterial[k]!;
            const orig = rec.originalMaterial[k];
            if (powerRatio !== null) {
              getThermalColor(powerRatio, this.tmpColor);
              ov.color.copy(this.tmpColor);
              ov.emissive.copy(this.tmpColor);
              ov.emissiveIntensity = isSelected ? 0.42 : 0.25;
            } else {
              if (orig instanceof THREE.MeshStandardMaterial) {
                ov.color.copy(orig.color);
              }
              ov.emissive.setHex(0x38bdf8);
              ov.emissiveIntensity = 0.3;
            }
          }
          rec.mesh.material = rec.overrideMaterial;
        } else {
          const baseMat = rec.originalMaterial;
          if (!rec.overrideMaterial || Array.isArray(rec.overrideMaterial)) {
            if (Array.isArray(rec.overrideMaterial)) {
              for (const m of rec.overrideMaterial) m.dispose();
            }
            rec.overrideMaterial =
              baseMat instanceof THREE.MeshStandardMaterial
                ? baseMat.clone()
                : new THREE.MeshStandardMaterial({ metalness: 0.5, roughness: 0.45 });
          }
          if (powerRatio !== null) {
            getThermalColor(powerRatio, this.tmpColor);
            rec.overrideMaterial.color.copy(this.tmpColor);
            rec.overrideMaterial.emissive.copy(this.tmpColor);
            rec.overrideMaterial.emissiveIntensity = isSelected ? 0.42 : 0.25;
          } else {
            if (baseMat instanceof THREE.MeshStandardMaterial) {
              rec.overrideMaterial.color.copy(baseMat.color);
            }
            rec.overrideMaterial.emissive.setHex(0x38bdf8);
            rec.overrideMaterial.emissiveIntensity = 0.3;
          }
          rec.mesh.material = rec.overrideMaterial;
        }
      } else {
        rec.mesh.material = rec.originalMaterial;
      }

      for (const extra of rec.extraVisualChildren) {
        extra.mesh.material = extra.originalMaterial;
      }
    }

    // 2. Instanced batches
    for (const batchRec of this.instancedBatches) {
      const { batch, originalMaterial } = batchRec;
      batch.mesh.material = ghostMat ?? originalMaterial;

      for (let i = 0; i < batch.members.length; i++) {
        const member = batch.members[i]!;
        const powerRatio = this.resolvePowerRatioForPart(member.partId);
        const isSelected = this.selectedPartId === member.partId;

        if (!ghostMat && powerRatio !== null) {
          getThermalColor(powerRatio, this.tmpColor);
          batch.mesh.setColorAt(i, this.tmpColor);
        } else if (!ghostMat && isSelected) {
          this.tmpColor.setHex(0x7dd3fc);
          batch.mesh.setColorAt(i, this.tmpColor);
        } else {
          this.tmpColor.setHex(0xffffff);
          batch.mesh.setColorAt(i, this.tmpColor);
        }
      }
      if (batch.mesh.instanceColor) {
        batch.mesh.instanceColor.needsUpdate = true;
      }
    }
  }
}
