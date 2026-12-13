/**
 * FORGE ARENA Bounded Fixed-Point Controller VM (Spec Section 7 & Section 14.3 CF06).
 *
 * - Registers: 1..128 signed 64-bit BigInt registers (initial 0n, persisted across control ticks)
 * - Program: 1..1024 instructions, straight-line execution (no loops, jumps, recursion, or allocation)
 * - Diagnostics: per-tick bitmask (cleared at start of each tick) + cumulative counters
 * - Power gating: powered=false clears output latches to 0n and skips execution (preserving registers)
 * - Rollback: full snapshot() / restore() with strict invariant validation
 */

import {
  VM_MAX,
  VM_MIN,
  VM_SCALE,
  fixedAbs,
  fixedAdd,
  fixedDiv,
  fixedMod,
  fixedMul,
  fixedNeg,
  fixedSqrt,
  fixedSub,
  parseDecimalToFixed,
  quantizeFiniteNumberToFixed,
  saturateFixed,
} from './fixed-point';
import { fixedCos, fixedSin } from './trig-table';

export const DIAG_DIV_ZERO = 1;
export const DIAG_MOD_DOMAIN = 2;
export const DIAG_SQRT_DOMAIN = 4;
export const DIAG_SATURATED = 8;
export const DIAG_VALID_MASK = DIAG_DIV_ZERO | DIAG_MOD_DOMAIN | DIAG_SQRT_DOMAIN | DIAG_SATURATED;

export const VM_MIN_REGISTERS = 1;
export const VM_MAX_REGISTERS = 128;
export const VM_MAX_ACTUATORS = 32;
export const VM_MIN_PROGRAM_LENGTH = 1;
export const VM_MAX_PROGRAM_LENGTH = 1024;

export type VmErrorCode = 'INVALID_DESIGN' | 'SIM_NUMERICAL_FAILURE' | 'VM_ERROR';

export class VmError extends Error {
  readonly code: VmErrorCode;

  constructor(code: VmErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'VmError';
    this.code = code;
  }
}

export type VmInstruction =
  | { readonly op: 'const'; readonly d: number; readonly value: number | string | bigint; readonly rawToken?: string }
  | { readonly op: 'sensor'; readonly d: number; readonly id: string }
  | { readonly op: 'time'; readonly d: number }
  | { readonly op: 'copy'; readonly d: number; readonly a: number }
  | { readonly op: 'add'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'sub'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'mul'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'div'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'min'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'max'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'lt'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'gt'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'abs'; readonly d: number; readonly a: number }
  | { readonly op: 'neg'; readonly d: number; readonly a: number }
  | { readonly op: 'sin'; readonly d: number; readonly a: number }
  | { readonly op: 'cos'; readonly d: number; readonly a: number }
  | { readonly op: 'sqrt'; readonly d: number; readonly a: number }
  | { readonly op: 'mod'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'select'; readonly d: number; readonly c: number; readonly a: number; readonly b: number }
  | { readonly op: 'output'; readonly id: string; readonly a: number }
  | { readonly op: 'brake'; readonly id: string; readonly a: number };

export type VmOpcode = VmInstruction['op'];

export const VM_OPCODES: readonly VmOpcode[] = Object.freeze([
  'const',
  'sensor',
  'time',
  'copy',
  'add',
  'sub',
  'mul',
  'div',
  'min',
  'max',
  'lt',
  'gt',
  'abs',
  'neg',
  'sin',
  'cos',
  'sqrt',
  'mod',
  'select',
  'output',
  'brake',
]);

const ALLOWED_KEYS_BY_OP: Readonly<Record<VmOpcode, ReadonlySet<string>>> = Object.freeze({
  const: new Set(['op', 'd', 'value', 'rawToken']),
  sensor: new Set(['op', 'd', 'id']),
  time: new Set(['op', 'd']),
  copy: new Set(['op', 'd', 'a']),
  add: new Set(['op', 'd', 'a', 'b']),
  sub: new Set(['op', 'd', 'a', 'b']),
  mul: new Set(['op', 'd', 'a', 'b']),
  div: new Set(['op', 'd', 'a', 'b']),
  min: new Set(['op', 'd', 'a', 'b']),
  max: new Set(['op', 'd', 'a', 'b']),
  lt: new Set(['op', 'd', 'a', 'b']),
  gt: new Set(['op', 'd', 'a', 'b']),
  abs: new Set(['op', 'd', 'a']),
  neg: new Set(['op', 'd', 'a']),
  sin: new Set(['op', 'd', 'a']),
  cos: new Set(['op', 'd', 'a']),
  sqrt: new Set(['op', 'd', 'a']),
  mod: new Set(['op', 'd', 'a', 'b']),
  select: new Set(['op', 'd', 'c', 'a', 'b']),
  output: new Set(['op', 'id', 'a']),
  brake: new Set(['op', 'id', 'a']),
});

export interface ControllerProgram {
  readonly registers: number;
  readonly program: readonly VmInstruction[];
}

export type ConstRawTokenMap =
  | ReadonlyMap<number, string>
  | Readonly<Record<number, string>>;

export interface ControllerVmOptions {
  /** Ordered list of valid actuator IDs on the machine (used for validation and Tag 4 codec order). */
  readonly actuatorIds?: readonly string[];
  /** List of valid sensor IDs on the machine (used for static validation). */
  readonly sensorIds?: readonly string[];
  /**
   * Optional mapping from instruction index (`pc`) to the original raw JSON decimal token
   * for `const` instructions so fixed-point quantization bypasses IEEE-754 float64.
   */
  readonly constRawTokens?: ConstRawTokenMap;
}

export interface VmDiagCounts {
  divZero: number;
  modDomain: number;
  sqrtDomain: number;
  saturated: number;
}

export type SensorInputMap =
  | Readonly<Record<string, number | bigint>>
  | ReadonlyMap<string, number | bigint>;

export interface VmStepInput {
  readonly tick: number;
  readonly powered: boolean;
  readonly sensors: SensorInputMap;
}

export interface VmStepOutput {
  readonly driveOutputs: ReadonlyMap<string, bigint>;
  readonly brakeOutputs: ReadonlyMap<string, bigint>;
  readonly lastTickDiagFlags: number;
  readonly cumulativeDiagCounts: Readonly<VmDiagCounts>;
  readonly executed: boolean;
}

export interface VmSnapshot {
  readonly registers: BigInt64Array;
  readonly driveOutputs: ReadonlyArray<readonly [string, bigint]>;
  readonly brakeOutputs: ReadonlyArray<readonly [string, bigint]>;
  readonly lastTickDiagFlags: number;
  readonly cumulativeDiagCounts: Readonly<VmDiagCounts>;
}

export type CompiledInstruction =
  | { readonly op: 'const'; readonly d: number; readonly value: bigint; readonly saturated: boolean }
  | { readonly op: 'sensor'; readonly d: number; readonly id: string }
  | { readonly op: 'time'; readonly d: number }
  | { readonly op: 'copy'; readonly d: number; readonly a: number }
  | { readonly op: 'add'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'sub'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'mul'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'div'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'min'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'max'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'lt'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'gt'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'abs'; readonly d: number; readonly a: number }
  | { readonly op: 'neg'; readonly d: number; readonly a: number }
  | { readonly op: 'sin'; readonly d: number; readonly a: number }
  | { readonly op: 'cos'; readonly d: number; readonly a: number }
  | { readonly op: 'sqrt'; readonly d: number; readonly a: number }
  | { readonly op: 'mod'; readonly d: number; readonly a: number; readonly b: number }
  | { readonly op: 'select'; readonly d: number; readonly c: number; readonly a: number; readonly b: number }
  | { readonly op: 'output'; readonly id: string; readonly a: number }
  | { readonly op: 'brake'; readonly id: string; readonly a: number };

export interface CompiledController {
  readonly registerCount: number;
  readonly compiled: readonly CompiledInstruction[];
  readonly actuatorOrder: readonly string[];
  readonly referencedSensors: ReadonlySet<string>;
}

function assertRegIndex(reg: unknown, registerCount: number, field: string, pc: number): number {
  if (typeof reg !== 'number' || !Number.isInteger(reg) || reg < 0 || reg >= registerCount) {
    throw new VmError(
      'INVALID_DESIGN',
      `Instruction #${pc}: register "${field}" (${String(reg)}) out of range [0, ${registerCount - 1}]`,
    );
  }
  return reg;
}

function assertNonEmptyId(id: unknown, field: string, pc: number): string {
  if (typeof id !== 'string' || id.length === 0) {
    throw new VmError('INVALID_DESIGN', `Instruction #${pc}: "${field}" must be a non-empty string`);
  }
  return id;
}

function assertAllowedInstructionKeys(inst: object, op: VmOpcode, pc: number): void {
  const allowed = ALLOWED_KEYS_BY_OP[op];
  for (const key of Object.keys(inst)) {
    if (!allowed.has(key)) {
      throw new VmError(
        'INVALID_DESIGN',
        `Instruction #${pc}: unknown property "${key}" for opcode "${op}"`,
      );
    }
  }
}

function getConstRawToken(
  constRawTokens: ConstRawTokenMap | undefined,
  pc: number,
): string | undefined {
  if (!constRawTokens) {
    return undefined;
  }
  if (constRawTokens instanceof Map) {
    return constRawTokens.get(pc);
  }
  const rec = constRawTokens as Readonly<Record<number, string>>;
  return Object.prototype.hasOwnProperty.call(rec, pc) ? rec[pc] : undefined;
}

function clampDrive(v: bigint): bigint {
  if (v > VM_SCALE) return VM_SCALE;
  if (v < -VM_SCALE) return -VM_SCALE;
  return v;
}

function clampBrake(v: bigint): bigint {
  if (v > VM_SCALE) return VM_SCALE;
  if (v < 0n) return 0n;
  return v;
}

/**
 * Statically validates and compiles a controller program into its fixed-point IR.
 * Throws VmError('INVALID_DESIGN', ...) on any static or schema violation.
 */
export function compileController(
  controller: ControllerProgram,
  options?: ControllerVmOptions,
): CompiledController {
  if (!controller || typeof controller !== 'object') {
    throw new VmError('INVALID_DESIGN', 'Controller program must be an object');
  }

  const { registers, program } = controller;
  if (
    typeof registers !== 'number' ||
    !Number.isInteger(registers) ||
    registers < VM_MIN_REGISTERS ||
    registers > VM_MAX_REGISTERS
  ) {
    throw new VmError(
      'INVALID_DESIGN',
      `registers (${String(registers)}) must be an integer in [${VM_MIN_REGISTERS}, ${VM_MAX_REGISTERS}]`,
    );
  }

  if (
    !Array.isArray(program) ||
    program.length < VM_MIN_PROGRAM_LENGTH ||
    program.length > VM_MAX_PROGRAM_LENGTH
  ) {
    throw new VmError(
      'INVALID_DESIGN',
      `program length (${Array.isArray(program) ? program.length : 'invalid'}) must be in [${VM_MIN_PROGRAM_LENGTH}, ${VM_MAX_PROGRAM_LENGTH}]`,
    );
  }

  let allowedActuators: Set<string> | null = null;
  if (options?.actuatorIds !== undefined) {
    if (options.actuatorIds.length > VM_MAX_ACTUATORS) {
      throw new VmError(
        'INVALID_DESIGN',
        `actuatorIds length (${options.actuatorIds.length}) exceeds limit ${VM_MAX_ACTUATORS}`,
      );
    }
    allowedActuators = new Set<string>();
    for (const id of options.actuatorIds) {
      if (allowedActuators.has(id)) {
        throw new VmError('INVALID_DESIGN', `Duplicate actuator id "${id}" in actuatorIds`);
      }
      allowedActuators.add(id);
    }
  }

  const allowedSensors = options?.sensorIds ? new Set(options.sensorIds) : null;
  const usedActuators = new Set<string>();
  const discoveredActuators: string[] = [];
  const referencedSensors = new Set<string>();
  const compiled: CompiledInstruction[] = [];

  for (let pc = 0; pc < program.length; pc++) {
    const inst = program[pc] as VmInstruction | undefined;
    if (!inst || typeof inst !== 'object' || typeof inst.op !== 'string') {
      throw new VmError('INVALID_DESIGN', `Instruction #${pc}: missing or invalid op`);
    }

    switch (inst.op) {
      case 'const': {
        assertAllowedInstructionKeys(inst, 'const', pc);
        const d = assertRegIndex(inst.d, registers, 'd', pc);
        const mappedRawToken = getConstRawToken(options?.constRawTokens, pc);
        const rawToken = mappedRawToken !== undefined ? mappedRawToken : inst.rawToken;
        let parsed: { value: bigint; saturated: boolean };
        try {
          if (rawToken !== undefined) {
            parsed = parseDecimalToFixed(rawToken);
          } else if (typeof inst.value === 'string') {
            parsed = parseDecimalToFixed(inst.value);
          } else if (typeof inst.value === 'bigint') {
            parsed = saturateFixed(inst.value);
          } else if (typeof inst.value === 'number') {
            if (!Number.isFinite(inst.value)) {
              throw new RangeError(`Non-finite const value: ${String(inst.value)}`);
            }
            parsed = parseDecimalToFixed(Object.is(inst.value, -0) ? '0' : inst.value.toString());
          } else {
            throw new RangeError(`Unsupported const value type: ${typeof inst.value}`);
          }
        } catch (err) {
          throw new VmError(
            'INVALID_DESIGN',
            `Instruction #${pc}: invalid const value (${err instanceof Error ? err.message : String(err)})`,
          );
        }
        compiled.push({ op: 'const', d, value: parsed.value, saturated: parsed.saturated });
        break;
      }

      case 'sensor': {
        assertAllowedInstructionKeys(inst, 'sensor', pc);
        const d = assertRegIndex(inst.d, registers, 'd', pc);
        const id = assertNonEmptyId(inst.id, 'id', pc);
        if (allowedSensors !== null && !allowedSensors.has(id)) {
          throw new VmError('INVALID_DESIGN', `Instruction #${pc}: unknown sensor id "${id}"`);
        }
        referencedSensors.add(id);
        compiled.push({ op: 'sensor', d, id });
        break;
      }

      case 'time': {
        assertAllowedInstructionKeys(inst, 'time', pc);
        const d = assertRegIndex(inst.d, registers, 'd', pc);
        compiled.push({ op: 'time', d });
        break;
      }

      case 'copy':
      case 'abs':
      case 'neg':
      case 'sin':
      case 'cos':
      case 'sqrt': {
        assertAllowedInstructionKeys(inst, inst.op, pc);
        const d = assertRegIndex(inst.d, registers, 'd', pc);
        const a = assertRegIndex(inst.a, registers, 'a', pc);
        compiled.push({ op: inst.op, d, a });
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
        assertAllowedInstructionKeys(inst, inst.op, pc);
        const d = assertRegIndex(inst.d, registers, 'd', pc);
        const a = assertRegIndex(inst.a, registers, 'a', pc);
        const b = assertRegIndex(inst.b, registers, 'b', pc);
        compiled.push({ op: inst.op, d, a, b });
        break;
      }

      case 'select': {
        assertAllowedInstructionKeys(inst, 'select', pc);
        const d = assertRegIndex(inst.d, registers, 'd', pc);
        const c = assertRegIndex(inst.c, registers, 'c', pc);
        const a = assertRegIndex(inst.a, registers, 'a', pc);
        const b = assertRegIndex(inst.b, registers, 'b', pc);
        compiled.push({ op: 'select', d, c, a, b });
        break;
      }

      case 'output':
      case 'brake': {
        assertAllowedInstructionKeys(inst, inst.op, pc);
        const id = assertNonEmptyId(inst.id, 'id', pc);
        const a = assertRegIndex(inst.a, registers, 'a', pc);
        if (allowedActuators !== null && !allowedActuators.has(id)) {
          throw new VmError('INVALID_DESIGN', `Instruction #${pc}: unknown actuator id "${id}"`);
        }
        if (usedActuators.has(id)) {
          throw new VmError(
            'INVALID_DESIGN',
            `Instruction #${pc}: duplicate output/brake command for actuator "${id}"`,
          );
        }
        usedActuators.add(id);
        discoveredActuators.push(id);
        compiled.push({ op: inst.op, id, a });
        break;
      }

      default: {
        const badOp = (inst as { op: string }).op;
        throw new VmError('INVALID_DESIGN', `Instruction #${pc}: unknown opcode "${badOp}"`);
      }
    }
  }

  const actuatorOrder = options?.actuatorIds
    ? Object.freeze([...options.actuatorIds].sort())
    : Object.freeze(discoveredActuators.sort());

  if (actuatorOrder.length > VM_MAX_ACTUATORS) {
    throw new VmError(
      'INVALID_DESIGN',
      `Actuator count (${actuatorOrder.length}) exceeds limit ${VM_MAX_ACTUATORS}`,
    );
  }

  return { registerCount: registers, compiled, actuatorOrder, referencedSensors };
}

/**
 * Validates a controller program statically without instantiating a full VM.
 * Throws VmError('INVALID_DESIGN', ...) on any violation.
 */
export function validateControllerProgram(
  controller: ControllerProgram,
  options?: ControllerVmOptions,
): void {
  compileController(controller, options);
}

function readSensorValue(sensors: SensorInputMap, id: string): number | bigint | undefined {
  if (sensors instanceof Map) {
    return sensors.get(id);
  }
  const rec = sensors as Readonly<Record<string, number | bigint>>;
  return Object.prototype.hasOwnProperty.call(rec, id) ? rec[id] : undefined;
}

function precheckSensorInputs(
  sensors: SensorInputMap,
  referencedSensors: ReadonlySet<string>,
): void {
  if (!sensors || typeof sensors !== 'object') {
    throw new VmError('SIM_NUMERICAL_FAILURE', 'sensors input must be a Map or plain object');
  }

  if (sensors instanceof Map) {
    for (const [id, val] of sensors.entries()) {
      if (typeof val === 'number') {
        if (!Number.isFinite(val)) {
          throw new VmError(
            'SIM_NUMERICAL_FAILURE',
            `Non-finite sensor value for "${id}": ${String(val)}`,
          );
        }
      } else if (typeof val !== 'bigint') {
        throw new VmError(
          'SIM_NUMERICAL_FAILURE',
          `Invalid sensor value type for "${id}": ${typeof val}`,
        );
      }
    }
  } else {
    const rec = sensors as Readonly<Record<string, number | bigint>>;
    for (const id of Object.keys(rec)) {
      const val = rec[id];
      if (typeof val === 'number') {
        if (!Number.isFinite(val)) {
          throw new VmError(
            'SIM_NUMERICAL_FAILURE',
            `Non-finite sensor value for "${id}": ${String(val)}`,
          );
        }
      } else if (typeof val !== 'bigint') {
        throw new VmError(
          'SIM_NUMERICAL_FAILURE',
          `Invalid sensor value type for "${id}": ${typeof val}`,
        );
      }
    }
  }

  for (const id of referencedSensors) {
    if (readSensorValue(sensors, id) === undefined) {
      throw new VmError('VM_ERROR', `Missing required sensor input "${id}"`);
    }
  }
}

export const VM_DIAG_COUNT_MAX = 0xffff_ffff;

export function assertDiagCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > VM_DIAG_COUNT_MAX) {
    throw new VmError('VM_ERROR', `Snapshot ${field} must be an unsigned 32-bit integer, got ${String(value)}`);
  }
  return value;
}

export class ControllerVm {
  readonly registerCount: number;
  readonly actuatorOrder: readonly string[];

  private readonly _registers: BigInt64Array;
  private readonly _driveOutputs: Map<string, bigint>;
  private readonly _brakeOutputs: Map<string, bigint>;
  private _lastTickDiagFlags: number;
  private readonly _cumulativeDiagCounts: VmDiagCounts;
  private readonly actuatorSet: ReadonlySet<string>;

  private readonly compiled: readonly CompiledInstruction[];
  private readonly referencedSensors: ReadonlySet<string>;

  constructor(controller: ControllerProgram, options?: ControllerVmOptions) {
    const { registerCount, compiled, actuatorOrder, referencedSensors } = compileController(
      controller,
      options,
    );
    this.registerCount = registerCount;
    this.actuatorOrder = actuatorOrder;
    this.actuatorSet = new Set(actuatorOrder);
    this.compiled = compiled;
    this.referencedSensors = referencedSensors;

    this._registers = new BigInt64Array(this.registerCount);
    this._driveOutputs = new Map<string, bigint>();
    this._brakeOutputs = new Map<string, bigint>();
    for (const id of this.actuatorOrder) {
      this._driveOutputs.set(id, 0n);
      this._brakeOutputs.set(id, 0n);
    }

    this._lastTickDiagFlags = 0;
    this._cumulativeDiagCounts = {
      divZero: 0,
      modDomain: 0,
      sqrtDomain: 0,
      saturated: 0,
    };
  }

  /** Returns a defensive copy of the current registers. */
  get registers(): BigInt64Array {
    return new BigInt64Array(this._registers);
  }

  /** Returns a defensive copy of the current registers. */
  getRegisters(): BigInt64Array {
    return new BigInt64Array(this._registers);
  }

  /** Returns a defensive copy of the current drive output latches. */
  get driveOutputs(): ReadonlyMap<string, bigint> {
    return new Map(this._driveOutputs);
  }

  /** Returns a defensive copy of the current brake output latches. */
  get brakeOutputs(): ReadonlyMap<string, bigint> {
    return new Map(this._brakeOutputs);
  }

  /** Returns the diagnostic bitmask from the most recent control tick. */
  get lastTickDiagFlags(): number {
    return this._lastTickDiagFlags;
  }

  /** Returns a defensive copy of the cumulative diagnostic counts. */
  get cumulativeDiagCounts(): Readonly<VmDiagCounts> {
    return { ...this._cumulativeDiagCounts };
  }

  private clearOutputLatches(): void {
    for (const id of this.actuatorOrder) {
      this._driveOutputs.set(id, 0n);
      this._brakeOutputs.set(id, 0n);
    }
  }

  private recordDivZero(): void {
    this._lastTickDiagFlags |= DIAG_DIV_ZERO;
    if (this._cumulativeDiagCounts.divZero === VM_DIAG_COUNT_MAX) {
      throw new VmError('VM_ERROR', 'Diagnostic counter divZero overflow');
    }
    this._cumulativeDiagCounts.divZero += 1;
  }

  private recordModDomain(): void {
    this._lastTickDiagFlags |= DIAG_MOD_DOMAIN;
    if (this._cumulativeDiagCounts.modDomain === VM_DIAG_COUNT_MAX) {
      throw new VmError('VM_ERROR', 'Diagnostic counter modDomain overflow');
    }
    this._cumulativeDiagCounts.modDomain += 1;
  }

  private recordSqrtDomain(): void {
    this._lastTickDiagFlags |= DIAG_SQRT_DOMAIN;
    if (this._cumulativeDiagCounts.sqrtDomain === VM_DIAG_COUNT_MAX) {
      throw new VmError('VM_ERROR', 'Diagnostic counter sqrtDomain overflow');
    }
    this._cumulativeDiagCounts.sqrtDomain += 1;
  }

  private recordSaturated(): void {
    this._lastTickDiagFlags |= DIAG_SATURATED;
    if (this._cumulativeDiagCounts.saturated === VM_DIAG_COUNT_MAX) {
      throw new VmError('VM_ERROR', 'Diagnostic counter saturated overflow');
    }
    this._cumulativeDiagCounts.saturated += 1;
  }

  /**
   * Executes one control tick.
   * - powered=false: clears all output latches to 0n, clears lastTickDiagFlags to 0, skips VM execution (preserves registers).
   * - powered=true: validates tick is a non-negative safe integer, pre-validates all sensor inputs for finiteness
   *   (throwing SIM_NUMERICAL_FAILURE on NaN/Infinity), clears output latches and lastTickDiagFlags, then executes all
   *   instructions sequentially.
   * Always returns defensive copies of driveOutputs/brakeOutputs so subsequent ticks cannot mutate prior results.
   */
  step(input: VmStepInput): VmStepOutput {
    if (!input.powered) {
      this.clearOutputLatches();
      this._lastTickDiagFlags = 0;
      return {
        driveOutputs: new Map(this._driveOutputs),
        brakeOutputs: new Map(this._brakeOutputs),
        lastTickDiagFlags: this._lastTickDiagFlags,
        cumulativeDiagCounts: { ...this._cumulativeDiagCounts },
        executed: false,
      };
    }

    const { tick, sensors } = input;
    if (typeof tick !== 'number' || !Number.isSafeInteger(tick) || tick < 0) {
      throw new VmError('SIM_NUMERICAL_FAILURE', `Invalid tick value: ${String(tick)}`);
    }

    // Finite check BEFORE any mutation or clamping.
    precheckSensorInputs(sensors, this.referencedSensors);

    // Snapshot only near the u32 boundary; reject actual overflow atomically.
    // Ordinary competition ticks incur no additional snapshot cost.
    const rollback = Object.values(this._cumulativeDiagCounts).some(
      (count) => count > VM_DIAG_COUNT_MAX - this.compiled.length,
    ) ? this.snapshot() : null;
    try {
    // Clear per-tick output latches and diagnostic flags at start of control tick.
    this.clearOutputLatches();
    this._lastTickDiagFlags = 0;

    const regs = this._registers;
    const prog = this.compiled;

    for (let pc = 0; pc < prog.length; pc++) {
      const inst = prog[pc]!;
      switch (inst.op) {
        case 'const': {
          regs[inst.d] = inst.value;
          if (inst.saturated) {
            this.recordSaturated();
          }
          break;
        }

        case 'sensor': {
          const raw = readSensorValue(sensors, inst.id);
          if (raw === undefined) {
            throw new VmError('VM_ERROR', `Missing required sensor input "${inst.id}"`);
          }
          const quantized =
            typeof raw === 'bigint' ? saturateFixed(raw) : quantizeFiniteNumberToFixed(raw);
          regs[inst.d] = quantized.value;
          if (quantized.saturated) {
            this.recordSaturated();
          }
          break;
        }

        case 'time': {
          const t = saturateFixed(BigInt(tick) * VM_SCALE);
          regs[inst.d] = t.value;
          if (t.saturated) {
            this.recordSaturated();
          }
          break;
        }

        case 'copy': {
          regs[inst.d] = regs[inst.a]!;
          break;
        }

        case 'add': {
          const res = fixedAdd(regs[inst.a]!, regs[inst.b]!);
          regs[inst.d] = res.value;
          if (res.saturated) {
            this.recordSaturated();
          }
          break;
        }

        case 'sub': {
          const res = fixedSub(regs[inst.a]!, regs[inst.b]!);
          regs[inst.d] = res.value;
          if (res.saturated) {
            this.recordSaturated();
          }
          break;
        }

        case 'mul': {
          const res = fixedMul(regs[inst.a]!, regs[inst.b]!);
          regs[inst.d] = res.value;
          if (res.saturated) {
            this.recordSaturated();
          }
          break;
        }

        case 'div': {
          const res = fixedDiv(regs[inst.a]!, regs[inst.b]!);
          regs[inst.d] = res.value;
          if (res.divZero) {
            this.recordDivZero();
          }
          if (res.saturated) {
            this.recordSaturated();
          }
          break;
        }

        case 'min': {
          const a = regs[inst.a]!;
          const b = regs[inst.b]!;
          regs[inst.d] = a <= b ? a : b;
          break;
        }

        case 'max': {
          const a = regs[inst.a]!;
          const b = regs[inst.b]!;
          regs[inst.d] = a >= b ? a : b;
          break;
        }

        case 'lt': {
          regs[inst.d] = regs[inst.a]! < regs[inst.b]! ? VM_SCALE : 0n;
          break;
        }

        case 'gt': {
          regs[inst.d] = regs[inst.a]! > regs[inst.b]! ? VM_SCALE : 0n;
          break;
        }

        case 'abs': {
          const res = fixedAbs(regs[inst.a]!);
          regs[inst.d] = res.value;
          if (res.saturated) {
            this.recordSaturated();
          }
          break;
        }

        case 'neg': {
          const res = fixedNeg(regs[inst.a]!);
          regs[inst.d] = res.value;
          if (res.saturated) {
            this.recordSaturated();
          }
          break;
        }

        case 'sin': {
          regs[inst.d] = fixedSin(regs[inst.a]!);
          break;
        }

        case 'cos': {
          regs[inst.d] = fixedCos(regs[inst.a]!);
          break;
        }

        case 'sqrt': {
          const res = fixedSqrt(regs[inst.a]!);
          regs[inst.d] = res.value;
          if (res.sqrtDomain) {
            this.recordSqrtDomain();
          }
          if (res.saturated) {
            this.recordSaturated();
          }
          break;
        }

        case 'mod': {
          const res = fixedMod(regs[inst.a]!, regs[inst.b]!);
          regs[inst.d] = res.value;
          if (res.modDomain) {
            this.recordModDomain();
          }
          if (res.saturated) {
            this.recordSaturated();
          }
          break;
        }

        case 'select': {
          regs[inst.d] = regs[inst.c]! !== 0n ? regs[inst.a]! : regs[inst.b]!;
          break;
        }

        case 'output': {
          this._driveOutputs.set(inst.id, clampDrive(regs[inst.a]!));
          break;
        }

        case 'brake': {
          this._brakeOutputs.set(inst.id, clampBrake(regs[inst.a]!));
          break;
        }

        default: {
          const neverInst: never = inst;
          throw new VmError('VM_ERROR', `Impossible runtime opcode: ${String(neverInst)}`);
        }
      }
    }

    return {
      driveOutputs: new Map(this._driveOutputs),
      brakeOutputs: new Map(this._brakeOutputs),
      lastTickDiagFlags: this._lastTickDiagFlags,
      cumulativeDiagCounts: { ...this._cumulativeDiagCounts },
      executed: true,
    };
    } catch (error) {
      if (rollback !== null) this.restore(rollback);
      throw error;
    }
  }

  /**
   * Captures a deep immutable snapshot of all VM state for exact rollback.
   */
  snapshot(): VmSnapshot {
    const driveEntries: Array<readonly [string, bigint]> = [];
    const brakeEntries: Array<readonly [string, bigint]> = [];
    for (const id of this.actuatorOrder) {
      driveEntries.push([id, this._driveOutputs.get(id) ?? 0n]);
      brakeEntries.push([id, this._brakeOutputs.get(id) ?? 0n]);
    }
    return {
      registers: new BigInt64Array(this._registers),
      driveOutputs: driveEntries,
      brakeOutputs: brakeEntries,
      lastTickDiagFlags: this._lastTickDiagFlags,
      cumulativeDiagCounts: { ...this._cumulativeDiagCounts },
    };
  }

  /**
   * Atomically validates and restores all VM state (registers, drive/brake latches,
   * lastTickDiagFlags, and cumulativeDiagCounts) from a prior snapshot.
   * Throws VmError('VM_ERROR', ...) without mutating internal state on any invariant violation.
   */
  restore(snap: VmSnapshot): void {
    if (!snap || typeof snap !== 'object') {
      throw new VmError('VM_ERROR', 'Snapshot must be an object');
    }
    if (!(snap.registers instanceof BigInt64Array)) {
      throw new VmError('VM_ERROR', 'Snapshot registers must be a BigInt64Array');
    }
    if (snap.registers.length !== this._registers.length) {
      throw new VmError(
        'VM_ERROR',
        `Snapshot register count (${snap.registers.length}) does not match VM (${this._registers.length})`,
      );
    }
    for (let i = 0; i < snap.registers.length; i++) {
      const val = snap.registers[i]!;
      if (val < VM_MIN || val > VM_MAX) {
        throw new VmError(
          'VM_ERROR',
          `Snapshot register[${i}] (${val}) out of valid range [${VM_MIN}, ${VM_MAX}]`,
        );
      }
    }

    if (!Array.isArray(snap.driveOutputs) || !Array.isArray(snap.brakeOutputs)) {
      throw new VmError('VM_ERROR', 'Snapshot driveOutputs and brakeOutputs must be arrays');
    }

    const nextDrive = new Map<string, bigint>();
    for (const entry of snap.driveOutputs) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new VmError('VM_ERROR', 'Snapshot driveOutputs contains malformed entry');
      }
      const [id, val] = entry;
      if (typeof id !== 'string' || !this.actuatorSet.has(id)) {
        throw new VmError('VM_ERROR', `Snapshot driveOutputs contains unknown actuator "${String(id)}"`);
      }
      if (nextDrive.has(id)) {
        throw new VmError('VM_ERROR', `Snapshot driveOutputs contains duplicate actuator "${id}"`);
      }
      if (typeof val !== 'bigint' || val < -VM_SCALE || val > VM_SCALE) {
        throw new VmError(
          'VM_ERROR',
          `Snapshot driveOutputs["${id}"] (${String(val)}) out of valid range [${-VM_SCALE}, ${VM_SCALE}]`,
        );
      }
      nextDrive.set(id, val);
    }
    if (nextDrive.size !== this.actuatorSet.size) {
      throw new VmError(
        'VM_ERROR',
        `Snapshot driveOutputs actuator set mismatch (got ${nextDrive.size}, expected ${this.actuatorSet.size})`,
      );
    }

    const nextBrake = new Map<string, bigint>();
    for (const entry of snap.brakeOutputs) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new VmError('VM_ERROR', 'Snapshot brakeOutputs contains malformed entry');
      }
      const [id, val] = entry;
      if (typeof id !== 'string' || !this.actuatorSet.has(id)) {
        throw new VmError('VM_ERROR', `Snapshot brakeOutputs contains unknown actuator "${String(id)}"`);
      }
      if (nextBrake.has(id)) {
        throw new VmError('VM_ERROR', `Snapshot brakeOutputs contains duplicate actuator "${id}"`);
      }
      if (typeof val !== 'bigint' || val < 0n || val > VM_SCALE) {
        throw new VmError(
          'VM_ERROR',
          `Snapshot brakeOutputs["${id}"] (${String(val)}) out of valid range [0, ${VM_SCALE}]`,
        );
      }
      nextBrake.set(id, val);
    }
    if (nextBrake.size !== this.actuatorSet.size) {
      throw new VmError(
        'VM_ERROR',
        `Snapshot brakeOutputs actuator set mismatch (got ${nextBrake.size}, expected ${this.actuatorSet.size})`,
      );
    }

    if (
      typeof snap.lastTickDiagFlags !== 'number' ||
      !Number.isSafeInteger(snap.lastTickDiagFlags) ||
      snap.lastTickDiagFlags < 0 ||
      snap.lastTickDiagFlags > DIAG_VALID_MASK
    ) {
      throw new VmError(
        'VM_ERROR',
        `Snapshot lastTickDiagFlags (${String(snap.lastTickDiagFlags)}) has invalid bits outside 0x0F`,
      );
    }

    if (!snap.cumulativeDiagCounts || typeof snap.cumulativeDiagCounts !== 'object') {
      throw new VmError('VM_ERROR', 'Snapshot cumulativeDiagCounts must be an object');
    }
    const divZero = assertDiagCount(snap.cumulativeDiagCounts.divZero, 'cumulativeDiagCounts.divZero');
    const modDomain = assertDiagCount(snap.cumulativeDiagCounts.modDomain, 'cumulativeDiagCounts.modDomain');
    const sqrtDomain = assertDiagCount(snap.cumulativeDiagCounts.sqrtDomain, 'cumulativeDiagCounts.sqrtDomain');
    const saturated = assertDiagCount(snap.cumulativeDiagCounts.saturated, 'cumulativeDiagCounts.saturated');

    // All validations succeeded — commit atomically.
    this._registers.set(snap.registers);

    this._driveOutputs.clear();
    this._brakeOutputs.clear();
    for (const id of this.actuatorOrder) {
      this._driveOutputs.set(id, nextDrive.get(id)!);
      this._brakeOutputs.set(id, nextBrake.get(id)!);
    }

    this._lastTickDiagFlags = snap.lastTickDiagFlags;
    this._cumulativeDiagCounts.divZero = divZero;
    this._cumulativeDiagCounts.modDomain = modDomain;
    this._cumulativeDiagCounts.sqrtDomain = sqrtDomain;
    this._cumulativeDiagCounts.saturated = saturated;
  }
}
