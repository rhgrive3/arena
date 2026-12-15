/**
 * Machine schema, identifier, reference, and controller static validator
 * per Design Spec v1.3 Sections 3.1, 3.2, 4, 7, 12, CF05, CF08, CF12.
 *
 * - Rejects unknown keys on every object; no implicit default values.
 * - Uses `Map` exclusively for all ID tables (immune to prototype key pollution).
 * - Reuses `validateQuatInput` and `normalizeZero` from `@forge-arena/math`.
 * - Deterministically sorts diagnostics by `(path, code, message)` in UTF-16 code unit order
 *   before truncating to `MAX_DIAGNOSTICS` (100).
 * - Enforces `BATTERY_REQUIRED` when motors or actuators are present, rejects `fixed` joints
 *   as targets of `jointPosition`/`jointVelocity` sensors, and rejects degenerate joint limits (`min >= max`).
 * - Preserves raw decimal tokens for `controller.program` `const` instructions from the AST.
 */

import { deterministicHypot } from './deterministic-norm';

import {
  QUAT_INPUT_NORM_TOLERANCE,
  normalizeZero,
  validateQuatInput,
} from '@forge-arena/math';
import type { BoundedJsonAstNode } from './bounded-json';
import { compareUtf16CodeUnits } from './jcs';
import {
  BATTERY_SKUS,
  CATALOG_VERSION,
  COMPUTER_SKUS,
  GEAR_RATIOS,
  V14_GEAR_RATIOS,
  ID_PATTERN,
  MACHINE_SCHEMA_VERSION,
  MATERIAL_IDS,
  MAX_DIAGNOSTICS,
  MOTOR_SKUS,
  NAME_LIMITS,
  SCHEMA_LIMITS,
  SENSOR_TARGET_DOMAIN,
  WHEEL_SKUS,
  type ActuatorInput,
  type BatterySku,
  type BoundedJsonNode,
  type ComputerSku,
  type ControllerInstructionInput,
  type GearRatio,
  type JointInput,
  type JointLimit,
  type MachineJson,
  type MaterialId,
  type MotorSku,
  type PartInput,
  type PoseInput,
  type Quat,
  type SensorInput,
  type SensorKind,
  type SpringSpec,
  type ValidationDiagnostic,
  type ValidationErrorCode,
  type Vec3,
  type WheelSku,
} from './types';

export type MachineAstInput = BoundedJsonAstNode | BoundedJsonNode | null | undefined;

export type MachineSchemaValidationResult =
  | {
      readonly ok: true;
      readonly machine: MachineJson;
      readonly constRawTokens: ReadonlyMap<number, string>;
      readonly diagnostics: readonly ValidationDiagnostic[];
    }
  | {
      readonly ok: false;
      readonly diagnostics: readonly ValidationDiagnostic[];
    };

export interface NameValidationResult {
  readonly ok: boolean;
  readonly nfc?: string;
  readonly reason?: string;
  readonly details?: Record<string, unknown>;
}

const UTF8_ENCODER = new TextEncoder();

/** Internal collection buffer cap before deterministic sort and truncation to MAX_DIAGNOSTICS. */
const MAX_COLLECTED_DIAGNOSTICS = 2000;

const MATERIAL_SET: ReadonlySet<string> = new Set(MATERIAL_IDS);
const WHEEL_SKU_SET: ReadonlySet<string> = new Set(WHEEL_SKUS);
const MOTOR_SKU_SET: ReadonlySet<string> = new Set(MOTOR_SKUS);
const BATTERY_SKU_SET: ReadonlySet<string> = new Set(BATTERY_SKUS);
const COMPUTER_SKU_SET: ReadonlySet<string> = new Set(COMPUTER_SKUS);
const GEAR_RATIO_SET: ReadonlySet<number> = new Set(GEAR_RATIOS);

const TOP_LEVEL_KEYS: readonly string[] = [
  'schemaVersion',
  'catalogVersion',
  'name',
  'root',
  'parts',
  'joints',
  'actuators',
  'sensors',
  'controller',
];
const POSE_KEYS: readonly string[] = ['p', 'q'];
const BOX_PART_KEYS: readonly string[] = ['id', 'kind', 'pose', 'material', 'size'];
const TUBE_PART_KEYS: readonly string[] = ['id', 'kind', 'pose', 'material', 'length', 'outerRadius', 'wall'];
const WHEEL_PART_KEYS: readonly string[] = ['id', 'kind', 'pose', 'sku'];
const MOTOR_PART_KEYS: readonly string[] = ['id', 'kind', 'pose', 'sku', 'ratio'];
const BATTERY_PART_KEYS: readonly string[] = ['id', 'kind', 'pose', 'sku'];
const COMPUTER_PART_KEYS: readonly string[] = ['id', 'kind', 'pose', 'sku'];
const BALLAST_PART_KEYS: readonly string[] = ['id', 'kind', 'pose', 'size'];

const FIXED_JOINT_KEYS: readonly string[] = ['id', 'kind', 'a', 'b', 'anchorA', 'anchorB'];
const HINGE_JOINT_KEYS: readonly string[] = [
  'id',
  'kind',
  'a',
  'b',
  'anchorA',
  'anchorB',
  'axisA',
  'axisB',
  'limit',
];
const SLIDER_JOINT_KEYS: readonly string[] = [
  'id',
  'kind',
  'a',
  'b',
  'anchorA',
  'anchorB',
  'axisA',
  'axisB',
  'limit',
  'spring',
];
const SPRING_KEYS: readonly string[] = ['k', 'c', 'rest'];
const ACTUATOR_KEYS: readonly string[] = ['id', 'joint', 'motor'];
const SENSOR_KEYS: readonly string[] = ['id', 'kind', 'target'];
const CONTROLLER_KEYS: readonly string[] = ['registers', 'program'];

const OPCODE_EXACT_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ['const', ['op', 'd', 'value']],
  ['sensor', ['op', 'd', 'id']],
  ['time', ['op', 'd']],
  ['copy', ['op', 'd', 'a']],
  ['add', ['op', 'd', 'a', 'b']],
  ['sub', ['op', 'd', 'a', 'b']],
  ['mul', ['op', 'd', 'a', 'b']],
  ['div', ['op', 'd', 'a', 'b']],
  ['min', ['op', 'd', 'a', 'b']],
  ['max', ['op', 'd', 'a', 'b']],
  ['lt', ['op', 'd', 'a', 'b']],
  ['gt', ['op', 'd', 'a', 'b']],
  ['abs', ['op', 'd', 'a']],
  ['neg', ['op', 'd', 'a']],
  ['sin', ['op', 'd', 'a']],
  ['cos', ['op', 'd', 'a']],
  ['sqrt', ['op', 'd', 'a']],
  ['mod', ['op', 'd', 'a', 'b']],
  ['select', ['op', 'd', 'c', 'a', 'b']],
  ['output', ['op', 'id', 'a']],
  ['brake', ['op', 'id', 'a']],
]);

const SENSOR_DOMAIN_MAP: ReadonlyMap<string, 'joint' | 'part' | 'battery' | 'actuator'> = new Map(
  Object.entries(SENSOR_TARGET_DOMAIN) as Array<[SensorKind, 'joint' | 'part' | 'battery' | 'actuator']>,
);

function escapeJsonPointer(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

function childPath(base: string, segment: string | number): string {
  const escaped = typeof segment === 'number' ? String(segment) : escapeJsonPointer(segment);
  return base === '' ? `/${escaped}` : `${base}/${escaped}`;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Check whether a JS string contains any lone UTF-16 surrogate code unit.
 */
export function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) {
        return true;
      }
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Check whether a Unicode scalar code point is forbidden in machine `name` (Section 3.2):
 * - C0 (0x00–0x1F)
 * - DEL (0x7F)
 * - C1 (0x80–0x9F)
 * - Bidi controls (U+061C, U+200E, U+200F, U+202A–U+202E, U+2066–U+2069)
 * - Surrogates (0xD800–0xDFFF)
 */
export function isForbiddenNameCodePoint(cp: number): boolean {
  if (cp <= 0x1f) return true; // C0
  if (cp === 0x7f) return true; // DEL
  if (cp >= 0x80 && cp <= 0x9f) return true; // C1
  if (cp === 0x061c || cp === 0x200e || cp === 0x200f) return true; // Bidi isolates/marks
  if (cp >= 0x202a && cp <= 0x202e) return true; // Bidi embeddings/overrides
  if (cp >= 0x2066 && cp <= 0x2069) return true; // Bidi isolates
  if (cp >= 0xd800 && cp <= 0xdfff) return true; // Lone surrogates
  return false;
}

/**
 * Validate machine `name` per Spec Section 3.2:
 * - No lone surrogates
 * - NFC-normalized length: 1–80 Unicode scalar values
 * - UTF-8 byte length of NFC string <= 320 bytes
 * - No C0, DEL, C1, or Bidi control characters
 */
export function validateMachineName(rawName: string): NameValidationResult {
  if (hasLoneSurrogate(rawName)) {
    return {
      ok: false,
      reason: 'name contains a lone UTF-16 surrogate',
    };
  }

  const nfc = rawName.normalize('NFC');
  const scalars = Array.from(nfc);
  if (
    scalars.length < NAME_LIMITS.minUnicodeScalars ||
    scalars.length > NAME_LIMITS.maxUnicodeScalars
  ) {
    return {
      ok: false,
      reason: `name must contain ${NAME_LIMITS.minUnicodeScalars}–${NAME_LIMITS.maxUnicodeScalars} Unicode scalar values after NFC normalization (got ${scalars.length})`,
      details: {
        scalarCount: scalars.length,
        min: NAME_LIMITS.minUnicodeScalars,
        max: NAME_LIMITS.maxUnicodeScalars,
      },
    };
  }

  const utf8Bytes = UTF8_ENCODER.encode(nfc).byteLength;
  if (utf8Bytes > NAME_LIMITS.maxUtf8Bytes) {
    return {
      ok: false,
      reason: `name exceeds ${NAME_LIMITS.maxUtf8Bytes} UTF-8 bytes after NFC normalization (got ${utf8Bytes})`,
      details: {
        utf8Bytes,
        maxUtf8Bytes: NAME_LIMITS.maxUtf8Bytes,
      },
    };
  }

  for (let i = 0; i < scalars.length; i++) {
    const cp = scalars[i]!.codePointAt(0)!;
    if (isForbiddenNameCodePoint(cp)) {
      const hex = 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');
      return {
        ok: false,
        reason: `name contains forbidden control/Bidi character ${hex}`,
        details: { codePoint: hex, index: i },
      };
    }
  }

  return { ok: true, nfc };
}

/**
 * Validate an identifier against `/^[A-Za-z][A-Za-z0-9_-]{0,31}$/`.
 */
export function isValidId(id: unknown): id is string {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

// ============================================================================
// AST traversal helpers (compatible with both BoundedJsonAstNode & BoundedJsonNode)
// ============================================================================

function getAstObjectProperty(
  node: MachineAstInput,
  key: string,
): MachineAstInput {
  if (!node || node.kind !== 'object') {
    return undefined;
  }
  if ('properties' in node && node.properties instanceof Map) {
    return node.properties.get(key);
  }
  if ('propertyMap' in node && node.propertyMap instanceof Map) {
    return node.propertyMap.get(key);
  }
  return undefined;
}

function getAstArrayElement(
  node: MachineAstInput,
  index: number,
): MachineAstInput {
  if (!node || node.kind !== 'array') {
    return undefined;
  }
  if ('items' in node && Array.isArray(node.items)) {
    return node.items[index];
  }
  if ('elements' in node && Array.isArray(node.elements)) {
    return node.elements[index];
  }
  return undefined;
}

function getAstNumberRaw(node: MachineAstInput): string | undefined {
  if (node && node.kind === 'number' && typeof node.raw === 'string') {
    return node.raw;
  }
  return undefined;
}

// ============================================================================
// Diagnostic Collector (buffers up to 2000, deterministically sorts & caps at 100)
// ============================================================================

class DiagnosticCollector {
  readonly list: ValidationDiagnostic[] = [];

  add(
    code: ValidationErrorCode,
    path: string,
    message: string,
    details?: Record<string, unknown>,
  ): void {
    if (this.list.length >= MAX_COLLECTED_DIAGNOSTICS) {
      return;
    }
    if (details !== undefined) {
      this.list.push({ code, path, message, details });
    } else {
      this.list.push({ code, path, message });
    }
  }

  get full(): boolean {
    return this.list.length >= MAX_COLLECTED_DIAGNOSTICS;
  }

  /**
   * Deterministically sort all collected diagnostics by `(path, code, message)` in
   * ascending UTF-16 code unit order, then truncate to `MAX_DIAGNOSTICS` (100).
   */
  finalize(): ValidationDiagnostic[] {
    const sorted = [...this.list].sort((a, b) => {
      const p = compareUtf16CodeUnits(a.path, b.path);
      if (p !== 0) return p;
      const c = compareUtf16CodeUnits(a.code, b.code);
      if (c !== 0) return c;
      return compareUtf16CodeUnits(a.message, b.message);
    });
    return sorted.slice(0, MAX_DIAGNOSTICS);
  }
}

// ============================================================================
// Strict Key & Primitive Helpers
// ============================================================================

function checkExactKeys(
  obj: Record<string, unknown>,
  allowedKeys: readonly string[],
  basePath: string,
  diags: DiagnosticCollector,
): boolean {
  const allowedSet = new Set(allowedKeys);
  let ok = true;

  // Sort Object.keys in UTF-16 code unit order for deterministic traversal (CV-02)
  const sortedKeys = Object.keys(obj).sort(compareUtf16CodeUnits);
  for (const key of sortedKeys) {
    if (!allowedSet.has(key)) {
      diags.add(
        'UNKNOWN_KEY',
        childPath(basePath, key),
        `Unknown property "${key}" is not allowed`,
        { key },
      );
      ok = false;
    }
  }

  for (const reqKey of allowedKeys) {
    if (!hasOwn(obj, reqKey)) {
      diags.add(
        'SCHEMA_INVALID',
        childPath(basePath, reqKey),
        `Missing required property "${reqKey}"`,
        { key: reqKey },
      );
      ok = false;
    }
  }

  return ok;
}

function validateFiniteNumber(
  v: unknown,
  path: string,
  diags: DiagnosticCollector,
): number | null {
  if (typeof v !== 'number') {
    diags.add('SCHEMA_INVALID', path, `Expected finite number, got ${typeof v}`);
    return null;
  }
  if (!Number.isFinite(v)) {
    diags.add('NON_FINITE_NUMBER', path, `Number must be finite, got ${String(v)}`);
    return null;
  }
  return normalizeZero(v);
}

function validateFiniteNumberInRange(
  v: unknown,
  min: number,
  max: number,
  path: string,
  diags: DiagnosticCollector,
): number | null {
  const n = validateFiniteNumber(v, path, diags);
  if (n === null) return null;
  if (n < min || n > max) {
    diags.add(
      'DIMENSION_RANGE',
      path,
      `Value ${n} is out of allowed range [${min}, ${max}]`,
      { value: n, min, max },
    );
    return null;
  }
  return n;
}

function validateVec3(
  v: unknown,
  path: string,
  diags: DiagnosticCollector,
  range?: readonly [number, number],
): Vec3 | null {
  if (!Array.isArray(v) || v.length !== 3) {
    diags.add('SCHEMA_INVALID', path, 'Expected 3-element numeric vector [x, y, z]');
    return null;
  }
  const out: number[] = [];
  let ok = true;
  for (let i = 0; i < 3; i++) {
    const p = childPath(path, i);
    const n = range
      ? validateFiniteNumberInRange(v[i], range[0], range[1], p, diags)
      : validateFiniteNumber(v[i], p, diags);
    if (n === null) {
      ok = false;
    } else {
      out.push(n);
    }
  }
  return ok ? [out[0]!, out[1]!, out[2]!] : null;
}

function validateUnitVec3(
  v: unknown,
  path: string,
  diags: DiagnosticCollector,
): Vec3 | null {
  const vec = validateVec3(v, path, diags);
  if (vec === null) return null;
  const norm = deterministicHypot(vec[0], vec[1], vec[2]);
  if (!Number.isFinite(norm) || Math.abs(norm - 1) > QUAT_INPUT_NORM_TOLERANCE) {
    diags.add(
      'AXIS_MISMATCH',
      path,
      `Axis vector must be unit length (|norm - 1| <= ${QUAT_INPUT_NORM_TOLERANCE}), got norm ${norm}`,
      { norm, tolerance: QUAT_INPUT_NORM_TOLERANCE },
    );
    return null;
  }
  return vec;
}

function validatePose(
  v: unknown,
  path: string,
  diags: DiagnosticCollector,
): PoseInput | null {
  if (!isPlainRecord(v)) {
    diags.add('SCHEMA_INVALID', path, 'pose must be an object with keys "p" and "q"');
    return null;
  }
  checkExactKeys(v, POSE_KEYS, path, diags);

  const p = hasOwn(v, 'p')
    ? validateVec3(v['p'], childPath(path, 'p'), diags, [
        -SCHEMA_LIMITS.maxPoseAbsM,
        SCHEMA_LIMITS.maxPoseAbsM,
      ])
    : null;

  let q: Quat | null = null;
  if (hasOwn(v, 'q')) {
    const qRaw = v['q'];
    const qPath = childPath(path, 'q');
    if (!Array.isArray(qRaw) || qRaw.length !== 4) {
      diags.add('QUAT_INVALID', qPath, 'pose.q must be a 4-element quaternion [x, y, z, w]');
    } else {
      const comps: number[] = [];
      let allFinite = true;
      for (let i = 0; i < 4; i++) {
        const c = validateFiniteNumber(qRaw[i], childPath(qPath, i), diags);
        if (c === null) {
          allFinite = false;
        } else {
          comps.push(c);
        }
      }
      if (allFinite) {
        const candidate: Quat = [comps[0]!, comps[1]!, comps[2]!, comps[3]!];
        try {
          validateQuatInput(candidate);
          q = candidate;
        } catch (err) {
          diags.add(
            'QUAT_INVALID',
            qPath,
            err instanceof Error ? err.message : 'Invalid quaternion',
          );
        }
      }
    }
  }

  if (p === null || q === null) {
    return null;
  }
  return { p, q };
}

function validateJointLimitPair(
  v: unknown,
  absMax: number,
  path: string,
  diags: DiagnosticCollector,
): JointLimit | null {
  if (!Array.isArray(v) || v.length !== 2) {
    diags.add('SCHEMA_INVALID', path, 'limit must be a 2-element array [min, max]');
    return null;
  }
  const minVal = validateFiniteNumber(v[0], childPath(path, 0), diags);
  const maxVal = validateFiniteNumber(v[1], childPath(path, 1), diags);
  if (minVal === null || maxVal === null) {
    return null;
  }
  if (minVal < -absMax || maxVal > absMax || minVal > 0 || maxVal < 0 || minVal >= maxVal) {
    diags.add(
      'DIMENSION_RANGE',
      path,
      `limit [${minVal}, ${maxVal}] must satisfy -${absMax} <= min <= 0 <= max <= ${absMax} and min < max`,
      { min: minVal, max: maxVal, absMax },
    );
    return null;
  }
  return [minVal, maxVal];
}

function validateRegisterIndex(
  v: unknown,
  registers: number,
  path: string,
  diags: DiagnosticCollector,
): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
    diags.add('CONTROLLER_INVALID', path, 'Register index must be an integer');
    return null;
  }
  const idx = normalizeZero(v);
  if (idx < 0 || idx >= registers) {
    diags.add(
      'CONTROLLER_INVALID',
      path,
      `Register index ${idx} out of bounds [0, ${registers - 1}]`,
      { index: idx, registers },
    );
    return null;
  }
  return idx;
}

// ============================================================================
// Main Validator Entry Point
// ============================================================================

/**
 * Validate a parsed machine value (and optional BoundedJson AST for `const` raw tokens)
 * against the FORGE ARENA V1 machine schema contract.
 */
export function validateMachineSchema(ast: MachineAstInput, value: unknown): MachineSchemaValidationResult {
  return validateGeometryAndLegacyController(ast, value, false);
}

/** Internal geometry input for v1.4 assembly. This result is NOT a validated controller or a runnable machine. */
export function validateV14Geometry(ast: MachineAstInput, value: unknown): MachineSchemaValidationResult {
  return validateGeometryAndLegacyController(ast, value, true);
}

function validateGeometryAndLegacyController(
  ast: MachineAstInput, value: unknown, v14: boolean,
): MachineSchemaValidationResult {
  const diags = new DiagnosticCollector();

  if (!isPlainRecord(value)) {
    diags.add('SCHEMA_INVALID', '', 'Machine root must be a JSON object');
    return { ok: false, diagnostics: diags.finalize() };
  }

  checkExactKeys(value, TOP_LEVEL_KEYS, '', diags);

  // 1. schemaVersion & catalogVersion
  const expectedSchema = v14 ? '1.1' : MACHINE_SCHEMA_VERSION;
  const expectedCatalog = v14 ? 'ground-1.2' : CATALOG_VERSION;
  if (hasOwn(value, 'schemaVersion') && value['schemaVersion'] !== expectedSchema) {
    diags.add(
      'SCHEMA_INVALID',
      '/schemaVersion',
      `schemaVersion must be "${expectedSchema}", got ${JSON.stringify(value['schemaVersion'])}`,
    );
  }
  if (hasOwn(value, 'catalogVersion') && value['catalogVersion'] !== expectedCatalog) {
    diags.add(
      'SCHEMA_INVALID',
      '/catalogVersion',
      `catalogVersion must be "${expectedCatalog}", got ${JSON.stringify(value['catalogVersion'])}`,
    );
  }

  // 2. name
  let validatedName = '';
  if (hasOwn(value, 'name')) {
    const rawName = value['name'];
    if (typeof rawName !== 'string') {
      diags.add('NAME_INVALID', '/name', 'name must be a string');
    } else {
      const nameRes = validateMachineName(rawName);
      if (!nameRes.ok) {
        diags.add('NAME_INVALID', '/name', nameRes.reason ?? 'Invalid machine name', nameRes.details);
      } else {
        validatedName = rawName;
      }
    }
  }

  // 3. root ID syntax (existence checked after parts)
  let rootId = '';
  if (hasOwn(value, 'root')) {
    const rawRoot = value['root'];
    if (!isValidId(rawRoot)) {
      diags.add(
        'ID_INVALID',
        '/root',
        `root must match ${ID_PATTERN.source}, got ${JSON.stringify(rawRoot)}`,
      );
    } else {
      rootId = rawRoot;
    }
  }

  // 4. parts (1..128)
  const partsById = new Map<string, PartInput>();
  const validatedParts: PartInput[] = [];
  let batteryCount = 0;
  let computerCount = 0;
  let hasMotorPart = false;
  const hasPartsArray = hasOwn(value, 'parts') && Array.isArray(value['parts']);

  if (hasOwn(value, 'parts')) {
    const rawParts = value['parts'];
    if (!Array.isArray(rawParts)) {
      diags.add('SCHEMA_INVALID', '/parts', 'parts must be an array');
    } else {
      if (
        rawParts.length < SCHEMA_LIMITS.minParts ||
        rawParts.length > SCHEMA_LIMITS.maxParts
      ) {
        diags.add(
          'PART_LIMIT',
          '/parts',
          `parts length must be between ${SCHEMA_LIMITS.minParts} and ${SCHEMA_LIMITS.maxParts}, got ${rawParts.length}`,
          { count: rawParts.length, min: SCHEMA_LIMITS.minParts, max: SCHEMA_LIMITS.maxParts },
        );
      }

      for (let i = 0; i < rawParts.length && !diags.full; i++) {
        const pPath = `/parts/${i}`;
        const rawPart = rawParts[i];
        if (!isPlainRecord(rawPart)) {
          diags.add('SCHEMA_INVALID', pPath, 'Part entry must be an object');
          continue;
        }

        // id
        let partId: string | null = null;
        if (hasOwn(rawPart, 'id')) {
          if (!isValidId(rawPart['id'])) {
            diags.add('ID_INVALID', `${pPath}/id`, `Invalid part id: ${JSON.stringify(rawPart['id'])}`);
          } else if (partsById.has(rawPart['id'])) {
            diags.add('ID_DUPLICATE', `${pPath}/id`, `Duplicate part id "${rawPart['id']}"`, {
              id: rawPart['id'],
            });
          } else {
            partId = rawPart['id'];
          }
        }

        // pose
        const pose = hasOwn(rawPart, 'pose')
          ? validatePose(rawPart['pose'], `${pPath}/pose`, diags)
          : null;

        // kind-specific validation
        const kind = rawPart['kind'];
        if (typeof kind !== 'string') {
          diags.add('SCHEMA_INVALID', `${pPath}/kind`, 'Part kind must be a string');
          continue;
        }

        let builtPart: PartInput | null = null;

        switch (kind) {
          case 'box': {
            checkExactKeys(rawPart, BOX_PART_KEYS, pPath, diags);
            const mat = rawPart['material'];
            let matOk = false;
            if (typeof mat !== 'string' || !MATERIAL_SET.has(mat)) {
              diags.add('SCHEMA_INVALID', `${pPath}/material`, `Invalid material: ${JSON.stringify(mat)}`);
            } else {
              matOk = true;
            }
            const size = hasOwn(rawPart, 'size')
              ? validateVec3(rawPart['size'], `${pPath}/size`, diags, [
                  SCHEMA_LIMITS.boxMinSideM,
                  SCHEMA_LIMITS.boxMaxSideM,
                ])
              : null;
            if (partId && pose && matOk && size) {
              builtPart = { id: partId, kind: 'box', pose, material: mat as MaterialId, size };
            }
            break;
          }
          case 'tube': {
            checkExactKeys(rawPart, TUBE_PART_KEYS, pPath, diags);
            const mat = rawPart['material'];
            let matOk = false;
            if (typeof mat !== 'string' || !MATERIAL_SET.has(mat)) {
              diags.add('SCHEMA_INVALID', `${pPath}/material`, `Invalid material: ${JSON.stringify(mat)}`);
            } else {
              matOk = true;
            }
            const length = hasOwn(rawPart, 'length')
              ? validateFiniteNumberInRange(
                  rawPart['length'],
                  SCHEMA_LIMITS.tubeMinLengthM,
                  SCHEMA_LIMITS.tubeMaxLengthM,
                  `${pPath}/length`,
                  diags,
                )
              : null;
            const outerRadius = hasOwn(rawPart, 'outerRadius')
              ? validateFiniteNumberInRange(
                  rawPart['outerRadius'],
                  SCHEMA_LIMITS.tubeMinOuterRadiusM,
                  SCHEMA_LIMITS.tubeMaxOuterRadiusM,
                  `${pPath}/outerRadius`,
                  diags,
                )
              : null;
            const wall = hasOwn(rawPart, 'wall')
              ? validateFiniteNumber(rawPart['wall'], `${pPath}/wall`, diags)
              : null;
            let wallOk = false;
            if (wall !== null) {
              if (wall < SCHEMA_LIMITS.tubeMinWallM) {
                diags.add(
                  'DIMENSION_RANGE',
                  `${pPath}/wall`,
                  `Tube wall ${wall} must be >= ${SCHEMA_LIMITS.tubeMinWallM}`,
                  { value: wall, min: SCHEMA_LIMITS.tubeMinWallM },
                );
              } else if (outerRadius !== null && wall >= outerRadius) {
                diags.add(
                  'DIMENSION_RANGE',
                  `${pPath}/wall`,
                  `Tube wall ${wall} must be strictly less than outerRadius ${outerRadius}`,
                  { wall, outerRadius },
                );
              } else {
                wallOk = true;
              }
            }
            if (partId && pose && matOk && length !== null && outerRadius !== null && wall !== null && wallOk) {
              builtPart = {
                id: partId,
                kind: 'tube',
                pose,
                material: mat as MaterialId,
                length,
                outerRadius,
                wall,
              };
            }
            break;
          }
          case 'wheel': {
            checkExactKeys(rawPart, WHEEL_PART_KEYS, pPath, diags);
            const sku = rawPart['sku'];
            if (typeof sku !== 'string' || !WHEEL_SKU_SET.has(sku)) {
              diags.add('SCHEMA_INVALID', `${pPath}/sku`, `Invalid wheel sku: ${JSON.stringify(sku)}`);
            } else if (partId && pose) {
              builtPart = { id: partId, kind: 'wheel', pose, sku: sku as WheelSku };
            }
            break;
          }
          case 'motor': {
            checkExactKeys(rawPart, MOTOR_PART_KEYS, pPath, diags);
            hasMotorPart = true;
            const sku = rawPart['sku'];
            let skuOk = false;
            if (typeof sku !== 'string' || !MOTOR_SKU_SET.has(sku)) {
              diags.add('SCHEMA_INVALID', `${pPath}/sku`, `Invalid motor sku: ${JSON.stringify(sku)}`);
            } else {
              skuOk = true;
            }
            const ratio = hasOwn(rawPart, 'ratio')
              ? validateFiniteNumber(rawPart['ratio'], `${pPath}/ratio`, diags)
              : null;
            let ratioOk = false;
            if (ratio !== null) {
              if (!(v14 ? (V14_GEAR_RATIOS as readonly number[]).includes(ratio) : GEAR_RATIO_SET.has(ratio))) {
                diags.add(
                  'SCHEMA_INVALID',
                  `${pPath}/ratio`,
                  `Motor ratio must be one of ${v14 ? '{10, 15, 20}' : '{1, 3, 5, 10, 20}'}, got ${ratio}`,
                  { ratio },
                );
              } else {
                ratioOk = true;
              }
            }
            if (partId && pose && skuOk && ratio !== null && ratioOk) {
              builtPart = {
                id: partId,
                kind: 'motor',
                pose,
                sku: sku as MotorSku,
                ratio: ratio as GearRatio,
              };
            }
            break;
          }
          case 'battery': {
            checkExactKeys(rawPart, BATTERY_PART_KEYS, pPath, diags);
            batteryCount++;
            const sku = rawPart['sku'];
            if (typeof sku !== 'string' || !BATTERY_SKU_SET.has(sku)) {
              diags.add('SCHEMA_INVALID', `${pPath}/sku`, `Invalid battery sku: ${JSON.stringify(sku)}`);
            } else if (partId && pose) {
              builtPart = { id: partId, kind: 'battery', pose, sku: sku as BatterySku };
            }
            break;
          }
          case 'computer': {
            checkExactKeys(rawPart, COMPUTER_PART_KEYS, pPath, diags);
            computerCount++;
            const sku = rawPart['sku'];
            if (typeof sku !== 'string' || !COMPUTER_SKU_SET.has(sku)) {
              diags.add('SCHEMA_INVALID', `${pPath}/sku`, `Invalid computer sku: ${JSON.stringify(sku)}`);
            } else if (partId && pose) {
              builtPart = { id: partId, kind: 'computer', pose, sku: sku as ComputerSku };
            }
            break;
          }
          case 'ballast': {
            checkExactKeys(rawPart, BALLAST_PART_KEYS, pPath, diags);
            const size = hasOwn(rawPart, 'size')
              ? validateVec3(rawPart['size'], `${pPath}/size`, diags, [
                  SCHEMA_LIMITS.boxMinSideM,
                  SCHEMA_LIMITS.boxMaxSideM,
                ])
              : null;
            if (partId && pose && size) {
              builtPart = { id: partId, kind: 'ballast', pose, size };
            }
            break;
          }
          default:
            diags.add('SCHEMA_INVALID', `${pPath}/kind`, `Unknown part kind: ${JSON.stringify(kind)}`);
            break;
        }

        if (builtPart !== null && partId !== null) {
          partsById.set(partId, builtPart);
          validatedParts.push(builtPart);
        } else if (partId !== null) {
          // Record the ID even if another field failed so downstream duplicate-ID / ref checks remain accurate
          partsById.set(partId, {
            id: partId,
            kind: kind as PartInput['kind'],
            pose: pose ?? { p: [0, 0, 0], q: [0, 0, 0, 1] },
          } as PartInput);
        }
      }
    }
  }

  // Battery & computer cardinality checks (only when `parts` is an array; CV-12)
  if (hasPartsArray) {
    if (batteryCount > 1) {
      diags.add(
        'BATTERY_LIMIT',
        '/parts',
        `At most 1 battery part is allowed per machine, found ${batteryCount}`,
        { count: batteryCount, max: 1 },
      );
    }
    if (computerCount === 0) {
      diags.add(
        'COMPUTER_REQUIRED',
        '/parts',
        'Exactly 1 computer part is required per machine, found 0',
        { count: 0, required: 1 },
      );
    } else if (computerCount > 1) {
      diags.add(
        'COMPUTER_LIMIT',
        '/parts',
        `Exactly 1 computer part is required per machine, found ${computerCount}`,
        { count: computerCount, required: 1 },
      );
    }
  }

  // Root existence check
  if (rootId !== '' && !partsById.has(rootId)) {
    diags.add('REF_UNKNOWN', '/root', `root part "${rootId}" does not exist in parts`, {
      root: rootId,
    });
  }

  // 5. joints (0..127)
  const jointsById = new Map<string, JointInput>();
  const validatedJoints: JointInput[] = [];

  if (hasOwn(value, 'joints')) {
    const rawJoints = value['joints'];
    if (!Array.isArray(rawJoints)) {
      diags.add('SCHEMA_INVALID', '/joints', 'joints must be an array');
    } else {
      if (rawJoints.length > SCHEMA_LIMITS.maxJoints) {
        diags.add(
          'JOINT_LIMIT',
          '/joints',
          `joints length must be <= ${SCHEMA_LIMITS.maxJoints}, got ${rawJoints.length}`,
          { count: rawJoints.length, max: SCHEMA_LIMITS.maxJoints },
        );
      }

      for (let i = 0; i < rawJoints.length && !diags.full; i++) {
        const jPath = `/joints/${i}`;
        const rawJoint = rawJoints[i];
        if (!isPlainRecord(rawJoint)) {
          diags.add('SCHEMA_INVALID', jPath, 'Joint entry must be an object');
          continue;
        }

        let jointId: string | null = null;
        if (hasOwn(rawJoint, 'id')) {
          if (!isValidId(rawJoint['id'])) {
            diags.add('ID_INVALID', `${jPath}/id`, `Invalid joint id: ${JSON.stringify(rawJoint['id'])}`);
          } else if (jointsById.has(rawJoint['id'])) {
            diags.add('ID_DUPLICATE', `${jPath}/id`, `Duplicate joint id "${rawJoint['id']}"`, {
              id: rawJoint['id'],
            });
          } else {
            jointId = rawJoint['id'];
          }
        }

        let partA: string | null = null;
        if (hasOwn(rawJoint, 'a')) {
          if (!isValidId(rawJoint['a'])) {
            diags.add('ID_INVALID', `${jPath}/a`, `Invalid part reference a: ${JSON.stringify(rawJoint['a'])}`);
          } else if (!partsById.has(rawJoint['a'])) {
            diags.add('REF_UNKNOWN', `${jPath}/a`, `Joint references unknown part "${rawJoint['a']}"`, {
              ref: rawJoint['a'],
            });
          } else {
            partA = rawJoint['a'];
          }
        }

        let partB: string | null = null;
        if (hasOwn(rawJoint, 'b')) {
          if (!isValidId(rawJoint['b'])) {
            diags.add('ID_INVALID', `${jPath}/b`, `Invalid part reference b: ${JSON.stringify(rawJoint['b'])}`);
          } else if (!partsById.has(rawJoint['b'])) {
            diags.add('REF_UNKNOWN', `${jPath}/b`, `Joint references unknown part "${rawJoint['b']}"`, {
              ref: rawJoint['b'],
            });
          } else {
            partB = rawJoint['b'];
          }
        }

        if (partA !== null && partB !== null && partA === partB) {
          diags.add('SCHEMA_INVALID', jPath, `Joint cannot connect part "${partA}" to itself`, {
            partId: partA,
          });
        }

        const anchorA = hasOwn(rawJoint, 'anchorA')
          ? validateVec3(rawJoint['anchorA'], `${jPath}/anchorA`, diags)
          : null;
        const anchorB = hasOwn(rawJoint, 'anchorB')
          ? validateVec3(rawJoint['anchorB'], `${jPath}/anchorB`, diags)
          : null;

        const kind = rawJoint['kind'];
        if (typeof kind !== 'string') {
          diags.add('SCHEMA_INVALID', `${jPath}/kind`, 'Joint kind must be a string');
          continue;
        }

        let builtJoint: JointInput | null = null;

        switch (kind) {
          case 'fixed': {
            checkExactKeys(rawJoint, FIXED_JOINT_KEYS, jPath, diags);
            if (jointId && partA && partB && partA !== partB && anchorA && anchorB) {
              builtJoint = { id: jointId, kind: 'fixed', a: partA, b: partB, anchorA, anchorB };
            }
            break;
          }
          case 'hinge': {
            checkExactKeys(rawJoint, HINGE_JOINT_KEYS, jPath, diags);
            const axisA = hasOwn(rawJoint, 'axisA')
              ? validateUnitVec3(rawJoint['axisA'], `${jPath}/axisA`, diags)
              : null;
            const axisB = hasOwn(rawJoint, 'axisB')
              ? validateUnitVec3(rawJoint['axisB'], `${jPath}/axisB`, diags)
              : null;
            let limit: JointLimit | null = null;
            let limitOk = false;
            if (hasOwn(rawJoint, 'limit')) {
              if (rawJoint['limit'] === null) {
                limit = null;
                limitOk = true;
              } else {
                const pair = validateJointLimitPair(
                  rawJoint['limit'],
                  SCHEMA_LIMITS.hingeLimitAbsRad,
                  `${jPath}/limit`,
                  diags,
                );
                if (pair !== null) {
                  limit = pair;
                  limitOk = true;
                }
              }
            }
            if (jointId && partA && partB && partA !== partB && anchorA && anchorB && axisA && axisB && limitOk) {
              builtJoint = {
                id: jointId,
                kind: 'hinge',
                a: partA,
                b: partB,
                anchorA,
                anchorB,
                axisA,
                axisB,
                limit,
              };
            }
            break;
          }
          case 'slider': {
            checkExactKeys(rawJoint, SLIDER_JOINT_KEYS, jPath, diags);
            const axisA = hasOwn(rawJoint, 'axisA')
              ? validateUnitVec3(rawJoint['axisA'], `${jPath}/axisA`, diags)
              : null;
            const axisB = hasOwn(rawJoint, 'axisB')
              ? validateUnitVec3(rawJoint['axisB'], `${jPath}/axisB`, diags)
              : null;
            const limit = hasOwn(rawJoint, 'limit')
              ? validateJointLimitPair(
                  rawJoint['limit'],
                  SCHEMA_LIMITS.sliderLimitAbsM,
                  `${jPath}/limit`,
                  diags,
                )
              : null;

            let spring: SpringSpec | null = null;
            let springOk = false;
            if (hasOwn(rawJoint, 'spring')) {
              const rawSpring = rawJoint['spring'];
              const sPath = `${jPath}/spring`;
              if (rawSpring === null) {
                spring = null;
                springOk = true;
              } else if (!isPlainRecord(rawSpring)) {
                diags.add('SCHEMA_INVALID', sPath, 'slider spring must be null or {k, c, rest}');
              } else {
                checkExactKeys(rawSpring, SPRING_KEYS, sPath, diags);
                const k = hasOwn(rawSpring, 'k')
                  ? validateFiniteNumberInRange(
                      rawSpring['k'],
                      SCHEMA_LIMITS.springKMin,
                      SCHEMA_LIMITS.springKMax,
                      `${sPath}/k`,
                      diags,
                    )
                  : null;
                const c = hasOwn(rawSpring, 'c')
                  ? validateFiniteNumberInRange(
                      rawSpring['c'],
                      SCHEMA_LIMITS.springCMin,
                      SCHEMA_LIMITS.springCMax,
                      `${sPath}/c`,
                      diags,
                    )
                  : null;
                const rest = hasOwn(rawSpring, 'rest')
                  ? validateFiniteNumber(rawSpring['rest'], `${sPath}/rest`, diags)
                  : null;
                let restOk = false;
                if (rest !== null) {
                  if (rest !== SCHEMA_LIMITS.springRestFixed) {
                    diags.add(
                      'DIMENSION_RANGE',
                      `${sPath}/rest`,
                      `slider spring.rest must be fixed to 0 in V1, got ${rest}`,
                      { rest, expected: 0 },
                    );
                  } else {
                    restOk = true;
                  }
                }
                if (k !== null && c !== null && restOk) {
                  spring = { k, c, rest: 0 };
                  springOk = true;
                }
              }
            }

            if (jointId && partA && partB && partA !== partB && anchorA && anchorB && axisA && axisB && limit && springOk) {
              builtJoint = {
                id: jointId,
                kind: 'slider',
                a: partA,
                b: partB,
                anchorA,
                anchorB,
                axisA,
                axisB,
                limit,
                spring,
              };
            }
            break;
          }
          default:
            diags.add('SCHEMA_INVALID', `${jPath}/kind`, `Unknown joint kind: ${JSON.stringify(kind)}`);
            break;
        }

        if (builtJoint !== null && jointId !== null) {
          jointsById.set(jointId, builtJoint);
          validatedJoints.push(builtJoint);
        } else if (jointId !== null) {
          jointsById.set(jointId, {
            id: jointId,
            kind: kind as JointInput['kind'],
            a: partA ?? '',
            b: partB ?? '',
            anchorA: anchorA ?? [0, 0, 0],
            anchorB: anchorB ?? [0, 0, 0],
          } as JointInput);
        }
      }
    }
  }

  // 6. actuators (0..32)
  const actuatorsById = new Map<string, ActuatorInput>();
  const actuatorByJoint = new Map<string, string>();
  const actuatorByMotor = new Map<string, string>();
  const validatedActuators: ActuatorInput[] = [];

  if (hasOwn(value, 'actuators')) {
    const rawActuators = value['actuators'];
    if (!Array.isArray(rawActuators)) {
      diags.add('SCHEMA_INVALID', '/actuators', 'actuators must be an array');
    } else {
      if (rawActuators.length > SCHEMA_LIMITS.maxActuators) {
        diags.add(
          'ACTUATOR_LIMIT',
          '/actuators',
          `actuators length must be <= ${SCHEMA_LIMITS.maxActuators}, got ${rawActuators.length}`,
          { count: rawActuators.length, max: SCHEMA_LIMITS.maxActuators },
        );
      }

      for (let i = 0; i < rawActuators.length && !diags.full; i++) {
        const aPath = `/actuators/${i}`;
        const rawAct = rawActuators[i];
        if (!isPlainRecord(rawAct)) {
          diags.add('SCHEMA_INVALID', aPath, 'Actuator entry must be an object');
          continue;
        }
        checkExactKeys(rawAct, ACTUATOR_KEYS, aPath, diags);

        let actId: string | null = null;
        if (hasOwn(rawAct, 'id')) {
          if (!isValidId(rawAct['id'])) {
            diags.add('ID_INVALID', `${aPath}/id`, `Invalid actuator id: ${JSON.stringify(rawAct['id'])}`);
          } else if (actuatorsById.has(rawAct['id'])) {
            diags.add('ID_DUPLICATE', `${aPath}/id`, `Duplicate actuator id "${rawAct['id']}"`, {
              id: rawAct['id'],
            });
          } else {
            actId = rawAct['id'];
          }
        }

        let jointRef: string | null = null;
        if (hasOwn(rawAct, 'joint')) {
          const jRef = rawAct['joint'];
          if (!isValidId(jRef)) {
            diags.add('ID_INVALID', `${aPath}/joint`, `Invalid joint reference: ${JSON.stringify(jRef)}`);
          } else {
            const targetJoint = jointsById.get(jRef);
            if (!targetJoint) {
              diags.add('REF_UNKNOWN', `${aPath}/joint`, `Actuator references unknown joint "${jRef}"`, {
                ref: jRef,
              });
            } else if (targetJoint.kind !== 'hinge') {
              diags.add(
                'REF_KIND_MISMATCH',
                `${aPath}/joint`,
                `Actuator joint "${jRef}" must have kind "hinge", got "${targetJoint.kind}"`,
                { ref: jRef, actualKind: targetJoint.kind, expectedKind: 'hinge' },
              );
            } else if (actuatorByJoint.has(jRef)) {
              diags.add(
                'ACTUATOR_DUPLICATE',
                `${aPath}/joint`,
                `Joint "${jRef}" is already driven by actuator "${actuatorByJoint.get(jRef)}"`,
                { joint: jRef, existingActuator: actuatorByJoint.get(jRef) },
              );
            } else {
              jointRef = jRef;
            }
          }
        }

        let motorRef: string | null = null;
        if (hasOwn(rawAct, 'motor')) {
          const mRef = rawAct['motor'];
          if (!isValidId(mRef)) {
            diags.add('ID_INVALID', `${aPath}/motor`, `Invalid motor reference: ${JSON.stringify(mRef)}`);
          } else {
            const targetPart = partsById.get(mRef);
            if (!targetPart) {
              diags.add('REF_UNKNOWN', `${aPath}/motor`, `Actuator references unknown part "${mRef}"`, {
                ref: mRef,
              });
            } else if (targetPart.kind !== 'motor') {
              diags.add(
                'REF_KIND_MISMATCH',
                `${aPath}/motor`,
                `Actuator motor "${mRef}" must have kind "motor", got "${targetPart.kind}"`,
                { ref: mRef, actualKind: targetPart.kind, expectedKind: 'motor' },
              );
            } else if (actuatorByMotor.has(mRef)) {
              diags.add(
                'ACTUATOR_DUPLICATE',
                `${aPath}/motor`,
                `Motor "${mRef}" is already bound to actuator "${actuatorByMotor.get(mRef)}"`,
                { motor: mRef, existingActuator: actuatorByMotor.get(mRef) },
              );
            } else {
              motorRef = mRef;
            }
          }
        }

        if (jointRef !== null && actId !== null) {
          actuatorByJoint.set(jointRef, actId);
        }
        if (motorRef !== null && actId !== null) {
          actuatorByMotor.set(motorRef, actId);
        }

        if (actId !== null && jointRef !== null && motorRef !== null) {
          const act: ActuatorInput = { id: actId, joint: jointRef, motor: motorRef };
          actuatorsById.set(actId, act);
          validatedActuators.push(act);
        } else if (actId !== null) {
          actuatorsById.set(actId, {
            id: actId,
            joint: jointRef ?? '',
            motor: motorRef ?? '',
          });
        }
      }
    }
  }

  // Powered machines (any motor part or actuator) require a battery (Spec Section 3.2; CV-01)
  if (hasPartsArray && batteryCount === 0 && (validatedActuators.length > 0 || hasMotorPart)) {
    diags.add(
      'BATTERY_REQUIRED',
      '/parts',
      'A battery part is required when motors or actuators are present',
      { batteryCount: 0, actuatorCount: validatedActuators.length, hasMotorPart },
    );
  }

  // Every motor part must correspond to an actuator (Spec Section 3.2)
  for (const [partId, part] of partsById) {
    if (diags.full) break;
    if (part.kind === 'motor' && !actuatorByMotor.has(partId)) {
      diags.add(
        'MOTOR_UNATTACHED',
        '/actuators',
        `Motor part "${partId}" does not have a corresponding actuator`,
        { motorId: partId },
      );
    }
  }

  // 7. sensors (0..32)
  const sensorsById = new Map<string, SensorInput>();
  const validatedSensors: SensorInput[] = [];

  if (hasOwn(value, 'sensors')) {
    const rawSensors = value['sensors'];
    if (!Array.isArray(rawSensors)) {
      diags.add('SCHEMA_INVALID', '/sensors', 'sensors must be an array');
    } else {
      if (rawSensors.length > SCHEMA_LIMITS.maxSensors) {
        diags.add(
          'SENSOR_LIMIT',
          '/sensors',
          `sensors length must be <= ${SCHEMA_LIMITS.maxSensors}, got ${rawSensors.length}`,
          { count: rawSensors.length, max: SCHEMA_LIMITS.maxSensors },
        );
      }

      for (let i = 0; i < rawSensors.length && !diags.full; i++) {
        const sPath = `/sensors/${i}`;
        const rawSensor = rawSensors[i];
        if (!isPlainRecord(rawSensor)) {
          diags.add('SCHEMA_INVALID', sPath, 'Sensor entry must be an object');
          continue;
        }
        checkExactKeys(rawSensor, SENSOR_KEYS, sPath, diags);

        let sensorId: string | null = null;
        if (hasOwn(rawSensor, 'id')) {
          if (!isValidId(rawSensor['id'])) {
            diags.add('ID_INVALID', `${sPath}/id`, `Invalid sensor id: ${JSON.stringify(rawSensor['id'])}`);
          } else if (sensorsById.has(rawSensor['id'])) {
            diags.add('ID_DUPLICATE', `${sPath}/id`, `Duplicate sensor id "${rawSensor['id']}"`, {
              id: rawSensor['id'],
            });
          } else {
            sensorId = rawSensor['id'];
          }
        }

        const kindRaw = rawSensor['kind'];
        const domain = typeof kindRaw === 'string' ? SENSOR_DOMAIN_MAP.get(kindRaw) : undefined;
        if (domain === undefined) {
          diags.add('SENSOR_INVALID', `${sPath}/kind`, `Unknown sensor kind: ${JSON.stringify(kindRaw)}`);
        }

        let targetId: string | null = null;
        if (hasOwn(rawSensor, 'target')) {
          const tRaw = rawSensor['target'];
          if (!isValidId(tRaw)) {
            diags.add('ID_INVALID', `${sPath}/target`, `Invalid sensor target id: ${JSON.stringify(tRaw)}`);
          } else if (domain !== undefined) {
            switch (domain) {
              case 'joint': {
                const targetJoint = jointsById.get(tRaw);
                if (!targetJoint) {
                  diags.add('REF_UNKNOWN', `${sPath}/target`, `Sensor target joint "${tRaw}" not found`, {
                    ref: tRaw,
                    expectedDomain: 'joint',
                  });
                } else if (targetJoint.kind === 'fixed') {
                  diags.add(
                    'REF_KIND_MISMATCH',
                    `${sPath}/target`,
                    `${String(kindRaw)} sensor target "${tRaw}" must be a movable joint (hinge or slider), got "fixed"`,
                    { ref: tRaw, actualKind: 'fixed', expectedKind: 'hinge|slider' },
                  );
                } else {
                  targetId = tRaw;
                }
                break;
              }
              case 'part':
                if (!partsById.has(tRaw)) {
                  diags.add('REF_UNKNOWN', `${sPath}/target`, `Sensor target part "${tRaw}" not found`, {
                    ref: tRaw,
                    expectedDomain: 'part',
                  });
                } else {
                  targetId = tRaw;
                }
                break;
              case 'battery': {
                const bat = partsById.get(tRaw);
                if (!bat) {
                  diags.add('REF_UNKNOWN', `${sPath}/target`, `Sensor target battery "${tRaw}" not found`, {
                    ref: tRaw,
                    expectedDomain: 'battery',
                  });
                } else if (bat.kind !== 'battery') {
                  diags.add(
                    'REF_KIND_MISMATCH',
                    `${sPath}/target`,
                    `batterySoc sensor target "${tRaw}" must be a battery part, got "${bat.kind}"`,
                    { ref: tRaw, actualKind: bat.kind, expectedKind: 'battery' },
                  );
                } else {
                  targetId = tRaw;
                }
                break;
              }
              case 'actuator':
                if (!actuatorsById.has(tRaw)) {
                  diags.add('REF_UNKNOWN', `${sPath}/target`, `Sensor target actuator "${tRaw}" not found`, {
                    ref: tRaw,
                    expectedDomain: 'actuator',
                  });
                } else {
                  targetId = tRaw;
                }
                break;
            }
          }
        }

        if (sensorId !== null && domain !== undefined && targetId !== null) {
          const sensor: SensorInput = {
            id: sensorId,
            kind: kindRaw as SensorKind,
            target: targetId,
          };
          sensorsById.set(sensorId, sensor);
          validatedSensors.push(sensor);
        } else if (sensorId !== null) {
          sensorsById.set(sensorId, {
            id: sensorId,
            kind: (kindRaw as SensorKind) ?? 'headingError',
            target: targetId ?? '',
          });
        }
      }
    }
  }

  // 8. controller (registers 1..128, program 1..1024)
  const constRawTokens = new Map<number, string>();
  let validatedRegisters = 0;
  const validatedProgram: ControllerInstructionInput[] = [];

  const controllerAst = getAstObjectProperty(ast, 'controller');
  const programAst = getAstObjectProperty(controllerAst, 'program');

  if (!v14 && hasOwn(value, 'controller')) {
    const rawCtrl = value['controller'];
    if (!isPlainRecord(rawCtrl)) {
      diags.add('CONTROLLER_INVALID', '/controller', 'controller must be an object');
    } else {
      checkExactKeys(rawCtrl, CONTROLLER_KEYS, '/controller', diags);

      if (hasOwn(rawCtrl, 'registers')) {
        const regRaw = rawCtrl['registers'];
        if (
          typeof regRaw !== 'number' ||
          !Number.isFinite(regRaw) ||
          !Number.isInteger(regRaw) ||
          regRaw < SCHEMA_LIMITS.minRegisters ||
          regRaw > SCHEMA_LIMITS.maxRegisters
        ) {
          diags.add(
            'CONTROLLER_INVALID',
            '/controller/registers',
            `controller.registers must be an integer in [${SCHEMA_LIMITS.minRegisters}, ${SCHEMA_LIMITS.maxRegisters}]`,
            { value: regRaw },
          );
        } else {
          validatedRegisters = normalizeZero(regRaw);
        }
      }

      if (hasOwn(rawCtrl, 'program')) {
        const rawProg = rawCtrl['program'];
        if (!Array.isArray(rawProg)) {
          diags.add('CONTROLLER_INVALID', '/controller/program', 'controller.program must be an array');
        } else {
          if (
            rawProg.length < SCHEMA_LIMITS.minProgramLength ||
            rawProg.length > SCHEMA_LIMITS.maxProgramLength
          ) {
            diags.add(
              'CONTROLLER_INVALID',
              '/controller/program',
              `controller.program length must be in [${SCHEMA_LIMITS.minProgramLength}, ${SCHEMA_LIMITS.maxProgramLength}], got ${rawProg.length}`,
              { count: rawProg.length },
            );
          }

          const actuatorCommandSeen = new Map<string, { op: 'output' | 'brake'; index: number }>();

          for (let i = 0; i < rawProg.length && !diags.full; i++) {
            const iPath = `/controller/program/${i}`;
            const rawInstr = rawProg[i];
            if (!isPlainRecord(rawInstr)) {
              diags.add('CONTROLLER_INVALID', iPath, 'Instruction must be an object');
              continue;
            }

            const op = rawInstr['op'];
            if (typeof op !== 'string') {
              diags.add('CONTROLLER_INVALID', `${iPath}/op`, 'Instruction op must be a string');
              continue;
            }

            const allowedKeys = OPCODE_EXACT_KEYS.get(op);
            if (!allowedKeys) {
              diags.add('CONTROLLER_INVALID', `${iPath}/op`, `Unknown controller opcode: ${JSON.stringify(op)}`);
              continue;
            }

            checkExactKeys(rawInstr, allowedKeys, iPath, diags);
            const regsForCheck = validatedRegisters > 0 ? validatedRegisters : SCHEMA_LIMITS.maxRegisters;

            switch (op) {
              case 'const': {
                const d = hasOwn(rawInstr, 'd')
                  ? validateRegisterIndex(rawInstr['d'], regsForCheck, `${iPath}/d`, diags)
                  : null;
                const val = hasOwn(rawInstr, 'value')
                  ? validateFiniteNumber(rawInstr['value'], `${iPath}/value`, diags)
                  : null;
                if (d !== null && val !== null) {
                  const instrAst = getAstArrayElement(programAst, i);
                  const valAst = getAstObjectProperty(instrAst, 'value');
                  const rawTok = getAstNumberRaw(valAst) ?? String(val);
                  constRawTokens.set(i, rawTok);
                  validatedProgram.push({ op: 'const', d, value: val });
                }
                break;
              }
              case 'sensor': {
                const d = hasOwn(rawInstr, 'd')
                  ? validateRegisterIndex(rawInstr['d'], regsForCheck, `${iPath}/d`, diags)
                  : null;
                const id = rawInstr['id'];
                let idOk = false;
                if (!isValidId(id)) {
                  diags.add('ID_INVALID', `${iPath}/id`, `Invalid sensor id reference: ${JSON.stringify(id)}`);
                } else if (!sensorsById.has(id)) {
                  diags.add('REF_UNKNOWN', `${iPath}/id`, `sensor instruction references unknown sensor "${id}"`, {
                    ref: id,
                  });
                } else {
                  idOk = true;
                }
                if (d !== null && idOk) {
                  validatedProgram.push({ op: 'sensor', d, id: id as string });
                }
                break;
              }
              case 'time': {
                const d = hasOwn(rawInstr, 'd')
                  ? validateRegisterIndex(rawInstr['d'], regsForCheck, `${iPath}/d`, diags)
                  : null;
                if (d !== null) {
                  validatedProgram.push({ op: 'time', d });
                }
                break;
              }
              case 'copy':
              case 'abs':
              case 'neg':
              case 'sin':
              case 'cos':
              case 'sqrt': {
                const d = hasOwn(rawInstr, 'd')
                  ? validateRegisterIndex(rawInstr['d'], regsForCheck, `${iPath}/d`, diags)
                  : null;
                const a = hasOwn(rawInstr, 'a')
                  ? validateRegisterIndex(rawInstr['a'], regsForCheck, `${iPath}/a`, diags)
                  : null;
                if (d !== null && a !== null) {
                  validatedProgram.push({ op, d, a });
                }
                break;
              }
              case 'add':
              case 'sub':
              case 'mul':
              case 'div':
              case 'min':
              case 'max':
              case 'lt':
              case 'gt':
              case 'mod': {
                const d = hasOwn(rawInstr, 'd')
                  ? validateRegisterIndex(rawInstr['d'], regsForCheck, `${iPath}/d`, diags)
                  : null;
                const a = hasOwn(rawInstr, 'a')
                  ? validateRegisterIndex(rawInstr['a'], regsForCheck, `${iPath}/a`, diags)
                  : null;
                const b = hasOwn(rawInstr, 'b')
                  ? validateRegisterIndex(rawInstr['b'], regsForCheck, `${iPath}/b`, diags)
                  : null;
                if (d !== null && a !== null && b !== null) {
                  validatedProgram.push({ op, d, a, b });
                }
                break;
              }
              case 'select': {
                const d = hasOwn(rawInstr, 'd')
                  ? validateRegisterIndex(rawInstr['d'], regsForCheck, `${iPath}/d`, diags)
                  : null;
                const c = hasOwn(rawInstr, 'c')
                  ? validateRegisterIndex(rawInstr['c'], regsForCheck, `${iPath}/c`, diags)
                  : null;
                const a = hasOwn(rawInstr, 'a')
                  ? validateRegisterIndex(rawInstr['a'], regsForCheck, `${iPath}/a`, diags)
                  : null;
                const b = hasOwn(rawInstr, 'b')
                  ? validateRegisterIndex(rawInstr['b'], regsForCheck, `${iPath}/b`, diags)
                  : null;
                if (d !== null && c !== null && a !== null && b !== null) {
                  validatedProgram.push({ op: 'select', d, c, a, b });
                }
                break;
              }
              case 'output':
              case 'brake': {
                const a = hasOwn(rawInstr, 'a')
                  ? validateRegisterIndex(rawInstr['a'], regsForCheck, `${iPath}/a`, diags)
                  : null;
                const id = rawInstr['id'];
                let idOk = false;
                if (!isValidId(id)) {
                  diags.add('ID_INVALID', `${iPath}/id`, `Invalid actuator id reference: ${JSON.stringify(id)}`);
                } else if (!actuatorsById.has(id)) {
                  diags.add('REF_UNKNOWN', `${iPath}/id`, `${op} instruction references unknown actuator "${id}"`, {
                    ref: id,
                  });
                } else {
                  const prev = actuatorCommandSeen.get(id);
                  if (prev !== undefined) {
                    diags.add(
                      'ACTUATOR_DUPLICATE',
                      iPath,
                      `Multiple output/brake commands targeting actuator "${id}" (previous: ${prev.op} at program[${prev.index}])`,
                      { actuatorId: id, previousOp: prev.op, previousIndex: prev.index, currentOp: op },
                    );
                  } else {
                    actuatorCommandSeen.set(id, { op, index: i });
                    idOk = true;
                  }
                }
                if (a !== null && idOk) {
                  validatedProgram.push({ op, id: id as string, a });
                }
                break;
              }
            }
          }
        }
      }
    }
  }

  if (diags.list.length > 0) {
    return { ok: false, diagnostics: diags.finalize() };
  }

  const machine: MachineJson = {
    schemaVersion: MACHINE_SCHEMA_VERSION,
    catalogVersion: CATALOG_VERSION,
    name: validatedName,
    root: rootId,
    parts: validatedParts,
    joints: validatedJoints,
    actuators: validatedActuators,
    sensors: validatedSensors,
    controller: {
      registers: validatedRegisters,
      program: validatedProgram,
    },
  };

  return {
    ok: true,
    machine,
    constRawTokens,
    diagnostics: diags.finalize(),
  };
}
