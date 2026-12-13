/**
 * Assembly graph topology analysis and deterministic Union-Find rigid-body merging.
 * Compliant with FORGE ARENA Design Spec v1.3 Sections 3.2 and 5.
 *
 * Guarantees:
 * - Fixed joints are merged via deterministic Union-Find; fixed loops are allowed
 *   and redundant fixed constraints are recorded without emitting duplicate constraints.
 * - Rigid bodies are canonically ordered by the minimum part ID in each merged group
 *   so bodyId assignment is invariant under input array permutation.
 * - All parts must be connected to `root` (otherwise `DISCONNECTED`).
 * - The movable graph over merged bodies must be a connected tree containing `root`:
 *   self-loops, parallel movable edges, and movable cycles are rejected with `JOINT_CYCLE`.
 * - Every `motor` part must share its merged rigid body with at least one non-motor part
 *   (otherwise `MOTOR_UNATTACHED`).
 */

import type { JointInput, PartKind, ValidationError } from './types';

export interface GraphPartRef {
  readonly id: string;
  readonly kind: PartKind;
}

export interface FixedBodyGroup {
  readonly bodyId: string;
  /** Lexicographically smallest part ID in this merged group. */
  readonly canonicalKey: string;
  /** Sorted ascending list of part IDs belonging to this rigid body. */
  readonly partIds: readonly string[];
  readonly isRoot: boolean;
}

export interface MovableEdge {
  readonly jointId: string;
  readonly jointIndex: number;
  readonly kind: 'hinge' | 'slider';
  readonly partA: string;
  readonly partB: string;
  readonly bodyA: string;
  readonly bodyB: string;
}

export interface AssemblyGraphResult {
  readonly ok: boolean;
  readonly rootPartId: string;
  readonly rootBodyId: string | null;
  /** Canonically ordered rigid body groups (sorted by minimum part ID). */
  readonly bodyGroups: readonly FixedBodyGroup[];
  readonly partToBody: ReadonlyMap<string, string>;
  readonly bodyMap: ReadonlyMap<string, FixedBodyGroup>;
  /** Fixed joint IDs that actually merged two distinct components (spanning forest). */
  readonly keptFixedJointIds: readonly string[];
  /** Fixed joint IDs closing fixed loops (allowed, deduplicated after merging). */
  readonly redundantFixedJointIds: readonly string[];
  /** Validated movable edges between distinct merged rigid bodies. */
  readonly movableEdges: readonly MovableEdge[];
  readonly errors: readonly ValidationError[];
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Deterministic Disjoint-Set (Union-Find) keyed by string ID.
 * Always attaches the lexicographically larger root under the smaller root so
 * representative choice is independent of insertion or edge order.
 */
export class CanonicalUnionFind {
  private readonly parent = new Map<string, string>();

  constructor(ids: readonly string[]) {
    for (const id of ids) {
      this.parent.set(id, id);
    }
  }

  find(id: string): string {
    const p = this.parent.get(id);
    if (p === undefined) {
      throw new RangeError(`Unknown Union-Find element: ${id}`);
    }
    if (p === id) {
      return id;
    }
    const root = this.find(p);
    this.parent.set(id, root);
    return root;
  }

  /**
   * Merge sets containing `a` and `b`.
   * Returns `true` if two distinct sets were merged, `false` if already in the same set.
   */
  union(a: string, b: string): boolean {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) {
      return false;
    }
    if (compareLex(ra, rb) < 0) {
      this.parent.set(rb, ra);
    } else {
      this.parent.set(ra, rb);
    }
    return true;
  }

  connected(a: string, b: string): boolean {
    return this.find(a) === this.find(b);
  }
}

/**
 * Build the assembly graph: merge fixed joints into canonical rigid bodies,
 * remove redundant fixed constraints in fixed loops, verify root connectivity,
 * verify the movable graph is a tree, and verify no floating motors exist.
 */
export function buildAssemblyGraph(
  parts: readonly GraphPartRef[],
  joints: readonly JointInput[],
  rootPartId: string,
): AssemblyGraphResult {
  const errors: ValidationError[] = [];

  const partMap = new Map<string, GraphPartRef>();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    partMap.set(part.id, part);
  }

  if (!partMap.has(rootPartId)) {
    errors.push({
      code: 'REF_UNKNOWN',
      path: '/root',
      message: `Root part "${rootPartId}" does not exist in parts list.`,
      details: { rootPartId },
    });
  }

  // Canonical part ID list
  const sortedPartIds = Array.from(partMap.keys()).sort(compareLex);
  const fixedUf = new CanonicalUnionFind(sortedPartIds);

  // Separate fixed and movable joints while checking part references.
  // Keep original joint indices for accurate diagnostic paths, and sort fixed joints
  // by ID before unioning so kept/redundant classification is also deterministic.
  const fixedJointEntries: Array<{ joint: JointInput; index: number }> = [];
  const movableJointEntries: Array<{ joint: JointInput; index: number }> = [];

  for (let i = 0; i < joints.length; i++) {
    const joint = joints[i]!;
    let refValid = true;
    if (!partMap.has(joint.a)) {
      errors.push({
        code: 'REF_UNKNOWN',
        path: `/joints/${i}/a`,
        message: `Joint "${joint.id}" references unknown part "${joint.a}".`,
        details: { jointId: joint.id, partId: joint.a },
      });
      refValid = false;
    }
    if (!partMap.has(joint.b)) {
      errors.push({
        code: 'REF_UNKNOWN',
        path: `/joints/${i}/b`,
        message: `Joint "${joint.id}" references unknown part "${joint.b}".`,
        details: { jointId: joint.id, partId: joint.b },
      });
      refValid = false;
    }
    if (!refValid) {
      continue;
    }
    if (joint.a === joint.b) {
      errors.push({
        code: 'JOINT_CYCLE',
        path: `/joints/${i}`,
        message: `Joint "${joint.id}" cannot connect part "${joint.a}" to itself.`,
        details: { jointId: joint.id, partId: joint.a },
      });
      continue;
    }
    if (joint.kind === 'fixed') {
      fixedJointEntries.push({ joint, index: i });
    } else {
      movableJointEntries.push({ joint, index: i });
    }
  }

  // 1. Fixed-joint Union-Find (deterministic order by joint.id)
  fixedJointEntries.sort((x, y) => compareLex(x.joint.id, y.joint.id));
  const keptFixedJointIds: string[] = [];
  const redundantFixedJointIds: string[] = [];

  for (const { joint } of fixedJointEntries) {
    if (fixedUf.union(joint.a, joint.b)) {
      keptFixedJointIds.push(joint.id);
    } else {
      // Fixed loop is permitted; record as redundant constraint so no duplicate constraint is created.
      redundantFixedJointIds.push(joint.id);
    }
  }

  // 2. Group parts by Union-Find root, sort each group's partIds, and sort groups by minPartId
  const rawGroups = new Map<string, string[]>();
  for (const partId of sortedPartIds) {
    const rep = fixedUf.find(partId);
    let list = rawGroups.get(rep);
    if (!list) {
      list = [];
      rawGroups.set(rep, list);
    }
    list.push(partId);
  }

  const sortedGroupLists = Array.from(rawGroups.values())
    .map((list) => list.sort(compareLex))
    .sort((a, b) => compareLex(a[0]!, b[0]!));

  const bodyGroups: FixedBodyGroup[] = [];
  const partToBody = new Map<string, string>();
  const bodyMap = new Map<string, FixedBodyGroup>();
  let rootBodyId: string | null = null;

  for (let idx = 0; idx < sortedGroupLists.length; idx++) {
    const partIds = sortedGroupLists[idx]!;
    const canonicalKey = partIds[0]!;
    const bodyId = `body_${idx}`;
    const isRoot = partIds.includes(rootPartId);
    if (isRoot) {
      rootBodyId = bodyId;
    }
    const group: FixedBodyGroup = {
      bodyId,
      canonicalKey,
      partIds,
      isRoot,
    };
    bodyGroups.push(group);
    bodyMap.set(bodyId, group);
    for (const partId of partIds) {
      partToBody.set(partId, bodyId);
    }
  }

  // 3. Validate movable joints form a tree over merged rigid bodies
  //    Reject: (a) movable joint inside same rigid body, (b) parallel movable edges, (c) movable cycles
  const bodyIds = bodyGroups.map((g) => g.bodyId);
  const movableUf = new CanonicalUnionFind(bodyIds);
  const seenBodyPairs = new Map<string, string>();
  const movableAdj = new Map<string, string[]>();
  for (const bId of bodyIds) {
    movableAdj.set(bId, []);
  }

  const movableEdges: MovableEdge[] = [];
  // Sort movable joints by ID for deterministic cycle/parallel-edge reporting
  const sortedMovableEntries = [...movableJointEntries].sort((x, y) =>
    compareLex(x.joint.id, y.joint.id),
  );

  for (const { joint, index } of sortedMovableEntries) {
    if (joint.kind === 'fixed') continue;
    const bodyA = partToBody.get(joint.a)!;
    const bodyB = partToBody.get(joint.b)!;

    if (bodyA === bodyB) {
      errors.push({
        code: 'JOINT_CYCLE',
        path: `/joints/${index}`,
        message: `Movable ${joint.kind} joint "${joint.id}" connects parts "${joint.a}" and "${joint.b}" within the same fixed rigid body "${bodyA}".`,
        details: {
          jointId: joint.id,
          kind: joint.kind,
          bodyA,
          bodyB,
          reason: 'same_rigid_body',
        },
      });
      continue;
    }

    const pairKey = compareLex(bodyA, bodyB) < 0 ? `${bodyA}|${bodyB}` : `${bodyB}|${bodyA}`;
    const existingJointId = seenBodyPairs.get(pairKey);
    if (existingJointId !== undefined) {
      errors.push({
        code: 'JOINT_CYCLE',
        path: `/joints/${index}`,
        message: `Movable ${joint.kind} joint "${joint.id}" creates a parallel movable edge between "${bodyA}" and "${bodyB}" (already connected by "${existingJointId}").`,
        details: {
          jointId: joint.id,
          existingJointId,
          bodyA,
          bodyB,
          reason: 'parallel_movable_edge',
        },
      });
      continue;
    }
    seenBodyPairs.set(pairKey, joint.id);

    if (!movableUf.union(bodyA, bodyB)) {
      errors.push({
        code: 'JOINT_CYCLE',
        path: `/joints/${index}`,
        message: `Movable ${joint.kind} joint "${joint.id}" closes a movable kinematic cycle between "${bodyA}" and "${bodyB}".`,
        details: {
          jointId: joint.id,
          bodyA,
          bodyB,
          reason: 'movable_cycle',
        },
      });
      continue;
    }

    movableAdj.get(bodyA)!.push(bodyB);
    movableAdj.get(bodyB)!.push(bodyA);
    movableEdges.push({
      jointId: joint.id,
      jointIndex: index,
      kind: joint.kind,
      partA: joint.a,
      partB: joint.b,
      bodyA,
      bodyB,
    });
  }

  // 4. Connectivity to root (BFS over merged rigid bodies)
  if (rootBodyId !== null) {
    const visited = new Set<string>();
    const queue: string[] = [rootBodyId];
    visited.add(rootBodyId);

    while (queue.length > 0) {
      const curr = queue.shift()!;
      const neighbors = movableAdj.get(curr) ?? [];
      for (const next of neighbors) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }

    for (const group of bodyGroups) {
      if (!visited.has(group.bodyId)) {
        errors.push({
          code: 'DISCONNECTED',
          path: `/parts`,
          message: `Rigid body "${group.bodyId}" (parts: ${group.partIds.join(', ')}) is not connected to root part "${rootPartId}".`,
          details: {
            bodyId: group.bodyId,
            partIds: group.partIds,
            rootPartId,
          },
        });
      }
    }
  }

  // 5. Every motor part must be fixed-merged with at least one non-motor part (Section 3.2)
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.kind !== 'motor') continue;
    const bodyId = partToBody.get(part.id);
    if (!bodyId) continue;
    const group = bodyMap.get(bodyId)!;
    const hasNonMotorHost = group.partIds.some((pid) => {
      const p = partMap.get(pid);
      return p !== undefined && p.kind !== 'motor';
    });
    if (!hasNonMotorHost) {
      errors.push({
        code: 'MOTOR_UNATTACHED',
        path: `/parts/${i}`,
        message: `Motor "${part.id}" is not fixed-attached to any non-motor structural part (rigid body "${bodyId}" contains only motor part(s): ${group.partIds.join(', ')}).`,
        details: {
          partId: part.id,
          bodyId,
          bodyPartIds: group.partIds,
        },
      });
    }
  }

  return {
    ok: errors.length === 0,
    rootPartId,
    rootBodyId,
    bodyGroups,
    partToBody,
    bodyMap,
    keptFixedJointIds,
    redundantFixedJointIds,
    movableEdges,
    errors,
  };
}
