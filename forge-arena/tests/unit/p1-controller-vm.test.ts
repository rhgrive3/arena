import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ControllerVm,
  DIAG_DIV_ZERO,
  DIAG_MOD_DOMAIN,
  DIAG_SATURATED,
  DIAG_SQRT_DOMAIN,
  SIN_TABLE_4096,
  STATE_TAG4_BASE_PAYLOAD_BYTES,
  STATE_TAG4_HEADER_BYTES,
  STATE_TAG_CONTROLLER_VM,
  TRIG_PERIOD,
  TRIG_PI,
  TRIG_TABLE_I32_SHA256,
  TRIG_TABLE_SHA256,
  TRIG_TABLE_SIZE,
  VM_MAX,
  VM_MAX_ACTUATORS,
  VM_MAX_PROGRAM_LENGTH,
  VM_MAX_REGISTERS,
  VM_MIN,
  VM_OPCODES,
  VM_SCALE,
  VmError,
  compileController,
  computeTrigTableI32Sha256,
  computeTrigTableSha256,
  computeVmStateDigest,
  decodeVmStateSection,
  encodeVmStateSection,
  fixedAbs,
  fixedAdd,
  fixedCos,
  fixedDiv,
  fixedMod,
  fixedMul,
  fixedNeg,
  fixedSin,
  fixedSqrt,
  fixedSub,
  isqrtFloor,
  parseDecimalToFixed,
  quantizeFiniteNumberToFixed,
  roundDiv,
  saturateFixed,
  validateControllerProgram,
  verifyTrigTableIntegrity,
  type ControllerProgram,
  type VmInstruction,
} from '@forge-arena/controller-vm';

describe('P1 Agent 7: Fixed-Point BigInt Arithmetic', () => {
  it('verifies constants and saturation bounds', () => {
    expect(VM_SCALE).toBe(1_000_000n);
    expect(VM_MIN).toBe(-1_000_000_000_000n);
    expect(VM_MAX).toBe(1_000_000_000_000n);

    expect(saturateFixed(0n)).toEqual({ value: 0n, saturated: false });
    expect(saturateFixed(VM_MAX)).toEqual({ value: VM_MAX, saturated: false });
    expect(saturateFixed(VM_MIN)).toEqual({ value: VM_MIN, saturated: false });
    expect(saturateFixed(VM_MAX + 1n)).toEqual({ value: VM_MAX, saturated: true });
    expect(saturateFixed(VM_MIN - 1n)).toEqual({ value: VM_MIN, saturated: true });
  });

  it('implements exact half-away-from-zero roundDiv including negative signs and 10^24 intermediates', () => {
    // Ties round away from zero
    expect(roundDiv(1n, 2n)).toBe(1n);
    expect(roundDiv(-1n, 2n)).toBe(-1n);
    expect(roundDiv(3n, 2n)).toBe(2n);
    expect(roundDiv(-3n, 2n)).toBe(-2n);
    expect(roundDiv(5n, 2n)).toBe(3n);
    expect(roundDiv(-5n, 2n)).toBe(-3n);

    // Negative divisors normalized to d > 0
    expect(roundDiv(1n, -2n)).toBe(-1n);
    expect(roundDiv(-1n, -2n)).toBe(1n);
    expect(roundDiv(3n, -2n)).toBe(-2n);
    expect(roundDiv(-3n, -2n)).toBe(2n);
    expect(roundDiv(0n, -7n)).toBe(0n);

    // Just below / above half
    expect(roundDiv(499_999n, 1_000_000n)).toBe(0n);
    expect(roundDiv(500_000n, 1_000_000n)).toBe(1n);
    expect(roundDiv(-499_999n, 1_000_000n)).toBe(0n);
    expect(roundDiv(-500_000n, 1_000_000n)).toBe(-1n);

    // 10^24 intermediate precision without BigInt overflow
    const ten24 = 10n ** 24n;
    expect(roundDiv(ten24 + 500_000n, VM_SCALE)).toBe(10n ** 18n + 1n);
    expect(roundDiv(-(ten24 + 500_000n), VM_SCALE)).toBe(-(10n ** 18n + 1n));
    expect(roundDiv(ten24 + 499_999n, VM_SCALE)).toBe(10n ** 18n);

    expect(() => roundDiv(1n, 0n)).toThrow(RangeError);
  });

  it('parses raw JSON decimal tokens without float64 drift and enforces limits', () => {
    // Exact decimal tokens
    expect(parseDecimalToFixed('0')).toEqual({ value: 0n, saturated: false });
    expect(parseDecimalToFixed('-0')).toEqual({ value: 0n, saturated: false });
    expect(parseDecimalToFixed('-0.0000000')).toEqual({ value: 0n, saturated: false });
    expect(parseDecimalToFixed('-0e100')).toEqual({ value: 0n, saturated: false });
    expect(parseDecimalToFixed('0.65')).toEqual({ value: 650_000n, saturated: false });
    expect(parseDecimalToFixed('-0.3')).toEqual({ value: -300_000n, saturated: false });
    expect(parseDecimalToFixed('1.2345675')).toEqual({ value: 1_234_568n, saturated: false });
    expect(parseDecimalToFixed('-1.2345675')).toEqual({ value: -1_234_568n, saturated: false });
    expect(parseDecimalToFixed('1.2345674999999999999999999')).toEqual({
      value: 1_234_567n,
      saturated: false,
    });

    // Scientific notation
    expect(parseDecimalToFixed('5e-7')).toEqual({ value: 1n, saturated: false });
    expect(parseDecimalToFixed('-5E-7')).toEqual({ value: -1n, saturated: false });
    expect(parseDecimalToFixed('4.999999999999999999999e-7')).toEqual({
      value: 0n,
      saturated: false,
    });
    expect(parseDecimalToFixed('1e6')).toEqual({ value: VM_MAX, saturated: false });
    expect(parseDecimalToFixed('-1e6')).toEqual({ value: VM_MIN, saturated: false });
    expect(parseDecimalToFixed('1e7')).toEqual({ value: VM_MAX, saturated: true });
    expect(parseDecimalToFixed('-1e100')).toEqual({ value: VM_MIN, saturated: true });
    expect(parseDecimalToFixed('1e-100')).toEqual({ value: 0n, saturated: false });

    // Token length boundary (64 ok, 65 rejected)
    const tok64 = '0.' + '0'.repeat(61) + '1';
    expect(tok64.length).toBe(64);
    expect(parseDecimalToFixed(tok64)).toEqual({ value: 0n, saturated: false });
    const tok65 = '0.' + '0'.repeat(62) + '1';
    expect(tok65.length).toBe(65);
    expect(() => parseDecimalToFixed(tok65)).toThrow();

    // Exponent |exp| <= 100 boundary
    expect(() => parseDecimalToFixed('1e101')).toThrow();
    expect(() => parseDecimalToFixed('1e-101')).toThrow();
    expect(() => parseDecimalToFixed('1e999999')).toThrow();

    // Malformed / non-JSON tokens rejected
    for (const bad of ['', ' ', 'NaN', 'Infinity', '-Infinity', '+1', '01', '.5', '5.', '1e', ' 1']) {
      expect(() => parseDecimalToFixed(bad)).toThrow();
    }
  });

  it('handles fixedAdd, fixedSub, fixedMul (10^24 intermediates), fixedDiv, fixedAbs, fixedNeg', () => {
    expect(fixedAdd(VM_MAX, 1n)).toEqual({ value: VM_MAX, saturated: true });
    expect(fixedSub(VM_MIN, 1n)).toEqual({ value: VM_MIN, saturated: true });

    // 10^12 * 10^12 = 10^24 intermediate in fixedMul -> saturates cleanly to VM_MAX
    expect(fixedMul(VM_MAX, VM_MAX)).toEqual({ value: VM_MAX, saturated: true });
    expect(fixedMul(VM_MAX, VM_MIN)).toEqual({ value: VM_MIN, saturated: true });
    expect(fixedMul(VM_MAX, VM_SCALE)).toEqual({ value: VM_MAX, saturated: false });
    expect(fixedMul(1_500_000n, -2_000_000n)).toEqual({ value: -3_000_000n, saturated: false });

    // fixedDiv including divZero and saturation
    expect(fixedDiv(1_000_000n, 0n)).toEqual({ value: 0n, divZero: true, saturated: false });
    expect(fixedDiv(1_000_000n, 3_000_000n)).toEqual({
      value: 333_333n,
      divZero: false,
      saturated: false,
    });
    expect(fixedDiv(-2_000_000n, 3_000_000n)).toEqual({
      value: -666_667n,
      divZero: false,
      saturated: false,
    });
    expect(fixedDiv(VM_MAX, 1n)).toEqual({ value: VM_MAX, divZero: false, saturated: true });

    expect(fixedAbs(-42n)).toEqual({ value: 42n, saturated: false });
    expect(fixedAbs(VM_MIN)).toEqual({ value: VM_MAX, saturated: false });
    expect(fixedNeg(42n)).toEqual({ value: -42n, saturated: false });
    expect(fixedNeg(VM_MIN)).toEqual({ value: VM_MAX, saturated: false });
  });

  it('handles Euclidean fixedMod and domain errors (b <= 0)', () => {
    expect(fixedMod(7_000_000n, 3_000_000n)).toEqual({
      value: 1_000_000n,
      modDomain: false,
      saturated: false,
    });
    // Negative dividend -> Euclidean result in [0, b)
    expect(fixedMod(-1_000_000n, 3_000_000n)).toEqual({
      value: 2_000_000n,
      modDomain: false,
      saturated: false,
    });
    expect(fixedMod(-6_000_000n, 3_000_000n)).toEqual({
      value: 0n,
      modDomain: false,
      saturated: false,
    });
    expect(fixedMod(-7_000_000n, 3_000_000n)).toEqual({
      value: 2_000_000n,
      modDomain: false,
      saturated: false,
    });

    // Domain errors: b === 0 and b < 0
    expect(fixedMod(5_000_000n, 0n)).toEqual({ value: 0n, modDomain: true, saturated: false });
    expect(fixedMod(5_000_000n, -3_000_000n)).toEqual({
      value: 0n,
      modDomain: true,
      saturated: false,
    });
  });

  it('handles fixedSqrt domain errors, exact squares, boundaries, and nearest-integer rounding', () => {
    expect(fixedSqrt(-1n)).toEqual({ value: 0n, sqrtDomain: true, saturated: false });
    expect(fixedSqrt(VM_MIN)).toEqual({ value: 0n, sqrtDomain: true, saturated: false });
    expect(fixedSqrt(0n)).toEqual({ value: 0n, sqrtDomain: false, saturated: false });

    // Exact squares
    expect(fixedSqrt(1_000_000n)).toEqual({ value: 1_000_000n, sqrtDomain: false, saturated: false });
    expect(fixedSqrt(4_000_000n)).toEqual({ value: 2_000_000n, sqrtDomain: false, saturated: false });
    expect(fixedSqrt(1n)).toEqual({ value: 1_000n, sqrtDomain: false, saturated: false }); // sqrt(1e-6) = 1e-3 = 1000
    expect(fixedSqrt(VM_MAX)).toEqual({
      value: 1_000_000_000n,
      sqrtDomain: false,
      saturated: false,
    }); // sqrt(10^6) = 10^3 -> 10^9

    // sqrt(2) = 1.41421356237... -> rounds up to 1_414_214n
    expect(fixedSqrt(2_000_000n)).toEqual({
      value: 1_414_214n,
      sqrtDomain: false,
      saturated: false,
    });
    // sqrt(3) = 1.73205080757... -> rounds up to 1_732_051n
    expect(fixedSqrt(3_000_000n)).toEqual({
      value: 1_732_051n,
      sqrtDomain: false,
      saturated: false,
    });

    // Verify threshold (r + 0.5)^2 <= N <-> 4*r^2 + 4*r + 1 <= 4*N across boundary cases
    // For a = 2n: N = 2_000_000, sqrt(2_000_000) = 1414.2135... -> 1414n
    expect(fixedSqrt(2n).value).toBe(1414n);
    // For a = 5n: N = 5_000_000, sqrt(5_000_000) = 2236.0679... -> 2236n
    expect(fixedSqrt(5n).value).toBe(2236n);
    // For a = 7n: N = 7_000_000, sqrt(7_000_000) = 2645.7513... -> 2646n (rounds up!)
    expect(fixedSqrt(7n).value).toBe(2646n);

    // Direct isqrtFloor check
    expect(isqrtFloor(0n)).toBe(0n);
    expect(isqrtFloor(1n)).toBe(1n);
    expect(isqrtFloor(10n ** 18n)).toBe(10n ** 9n);
    expect(isqrtFloor(10n ** 18n - 1n)).toBe(10n ** 9n - 1n);
  });

  it('quantizes finite numbers accurately and rejects non-finite numbers', () => {
    expect(quantizeFiniteNumberToFixed(-0)).toEqual({ value: 0n, saturated: false });
    expect(quantizeFiniteNumberToFixed(1e-200)).toEqual({ value: 0n, saturated: false });
    expect(quantizeFiniteNumberToFixed(1e200)).toEqual({ value: VM_MAX, saturated: true });
    expect(quantizeFiniteNumberToFixed(-1e200)).toEqual({ value: VM_MIN, saturated: true });
    expect(() => quantizeFiniteNumberToFixed(Number.NaN)).toThrow(RangeError);
    expect(() => quantizeFiniteNumberToFixed(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => quantizeFiniteNumberToFixed(Number.NEGATIVE_INFINITY)).toThrow(RangeError);
  });
});

describe('P1 Agent 7: 4096-Point Trig Table, Periodicity, Quarter Shift & SHA-256 Pin', () => {
  it('verifies pinned SHA-256 hash and exact quadrant symmetries of SIN_TABLE_4096', () => {
    expect(SIN_TABLE_4096.length).toBe(TRIG_TABLE_SIZE);
    expect(TRIG_TABLE_SIZE).toBe(4096);
    expect(TRIG_PERIOD).toBe(6_283_185n);
    expect(TRIG_PI).toBe(3_141_593n);

    expect(verifyTrigTableIntegrity()).toBe(true);
    expect(computeTrigTableSha256(SIN_TABLE_4096)).toBe(TRIG_TABLE_SHA256);

    expect(SIN_TABLE_4096[0]).toBe(0n);
    expect(SIN_TABLE_4096[1024]).toBe(1_000_000n);
    expect(SIN_TABLE_4096[2048]).toBe(0n);
    expect(SIN_TABLE_4096[3072]).toBe(-1_000_000n);

    for (let i = 1; i < 2048; i++) {
      expect(SIN_TABLE_4096[2048 - i]).toBe(SIN_TABLE_4096[i]);
    }
    for (let i = 1; i < 4096; i++) {
      expect(SIN_TABLE_4096[4096 - i]).toBe(-SIN_TABLE_4096[i]!);
    }
  });

  it('verifies exact periodicity, boundaries, and 1/4-period cosine shift', () => {
    expect(fixedSin(0n)).toBe(0n);
    expect(fixedCos(0n)).toBe(1_000_000n);

    // Exact periodicity across positive, negative, and extreme angles
    const samples = [0n, 1n, 123_456n, 1_570_796n, 3_141_593n, 4_712_389n, TRIG_PERIOD - 1n];
    for (const x of samples) {
      expect(fixedSin(x + TRIG_PERIOD)).toBe(fixedSin(x));
      expect(fixedSin(x - TRIG_PERIOD)).toBe(fixedSin(x));
      expect(fixedSin(x + 100_000n * TRIG_PERIOD)).toBe(fixedSin(x));
      expect(fixedSin(x - 100_000n * TRIG_PERIOD)).toBe(fixedSin(x));
      expect(fixedCos(x + TRIG_PERIOD)).toBe(fixedCos(x));
      expect(fixedCos(x - TRIG_PERIOD)).toBe(fixedCos(x));
      expect(fixedCos(x + 100_000n * TRIG_PERIOD)).toBe(fixedCos(x));
      expect(fixedCos(x - 100_000n * TRIG_PERIOD)).toBe(fixedCos(x));
    }

    // Pythagorean identity sin^2 + cos^2 ~= 1 within tight fixed-point tolerance
    for (let k = 0; k < 64; k++) {
      const x = (TRIG_PERIOD * BigInt(k)) / 64n;
      const s = fixedSin(x);
      const c = fixedCos(x);
      const normSq = fixedAdd(fixedMul(s, s).value, fixedMul(c, c).value).value;
      expect(normSq >= 999_990n && normSq <= 1_000_010n).toBe(true);
    }

    // Extreme VM_MIN / VM_MAX inputs do not overflow
    const sMax = fixedSin(VM_MAX);
    const cMin = fixedCos(VM_MIN);
    expect(sMax >= -VM_SCALE && sMax <= VM_SCALE).toBe(true);
    expect(cMin >= -VM_SCALE && cMin <= VM_SCALE).toBe(true);
  });
});

describe('P1 Agent 7: ControllerVm All Opcodes, Diagnostics, Power-Off & Rollback', () => {
  it('executes every opcode in VM_OPCODES accurately', () => {
    expect(VM_OPCODES.length).toBe(21);

    const program: ControllerProgram = {
      registers: 24,
      program: [
        { op: 'const', d: 0, value: '2.5' }, // r0 = 2.5
        { op: 'sensor', d: 1, id: 's1' }, // r1 = -1.25
        { op: 'time', d: 2 }, // r2 = tick * S
        { op: 'copy', d: 3, a: 0 }, // r3 = 2.5
        { op: 'add', d: 4, a: 0, b: 1 }, // r4 = 1.25
        { op: 'sub', d: 5, a: 0, b: 1 }, // r5 = 3.75
        { op: 'mul', d: 6, a: 0, b: 1 }, // r6 = -3.125
        { op: 'div', d: 7, a: 0, b: 1 }, // r7 = -2.0
        { op: 'min', d: 8, a: 0, b: 1 }, // r8 = -1.25
        { op: 'max', d: 9, a: 0, b: 1 }, // r9 = 2.5
        { op: 'lt', d: 10, a: 1, b: 0 }, // r10 = 1.0 (true)
        { op: 'gt', d: 11, a: 1, b: 0 }, // r11 = 0.0 (false)
        { op: 'abs', d: 12, a: 1 }, // r12 = 1.25
        { op: 'neg', d: 13, a: 0 }, // r13 = -2.5
        { op: 'sin', d: 14, a: 11 }, // r14 = sin(0) = 0
        { op: 'cos', d: 15, a: 11 }, // r15 = cos(0) = 1.0
        { op: 'sqrt', d: 16, a: 15 }, // r16 = sqrt(1) = 1.0
        { op: 'mod', d: 17, a: 1, b: 0 }, // r17 = (-1.25 mod 2.5) = 1.25
        { op: 'select', d: 18, c: 10, a: 4, b: 5 }, // c != 0 -> r4 = 1.25
        { op: 'select', d: 19, c: 11, a: 4, b: 5 }, // c == 0 -> r5 = 3.75
        { op: 'output', id: 'actDrive', a: 0 }, // 2.5 clamped to +1.0
        { op: 'brake', id: 'actBrake', a: 1 }, // -1.25 clamped to 0.0
      ],
    };

    const vm = new ControllerVm(program, {
      actuatorIds: ['actDrive', 'actBrake', 'actUnused'],
      sensorIds: ['s1'],
    });
    const out = vm.step({ tick: 42, powered: true, sensors: { s1: -1.25 } });

    expect(out.executed).toBe(true);
    expect(out.lastTickDiagFlags).toBe(0);
    expect(vm.registers[0]).toBe(2_500_000n);
    expect(vm.registers[1]).toBe(-1_250_000n);
    expect(vm.registers[2]).toBe(42_000_000n);
    expect(vm.registers[3]).toBe(2_500_000n);
    expect(vm.registers[4]).toBe(1_250_000n);
    expect(vm.registers[5]).toBe(3_750_000n);
    expect(vm.registers[6]).toBe(-3_125_000n);
    expect(vm.registers[7]).toBe(-2_000_000n);
    expect(vm.registers[8]).toBe(-1_250_000n);
    expect(vm.registers[9]).toBe(2_500_000n);
    expect(vm.registers[10]).toBe(VM_SCALE);
    expect(vm.registers[11]).toBe(0n);
    expect(vm.registers[12]).toBe(1_250_000n);
    expect(vm.registers[13]).toBe(-2_500_000n);
    expect(vm.registers[14]).toBe(0n);
    expect(vm.registers[15]).toBe(VM_SCALE);
    expect(vm.registers[16]).toBe(VM_SCALE);
    expect(vm.registers[17]).toBe(1_250_000n);
    expect(vm.registers[18]).toBe(1_250_000n);
    expect(vm.registers[19]).toBe(3_750_000n);

    expect(out.driveOutputs.get('actDrive')).toBe(VM_SCALE);
    expect(out.brakeOutputs.get('actDrive')).toBe(0n);
    expect(out.driveOutputs.get('actBrake')).toBe(0n);
    expect(out.brakeOutputs.get('actBrake')).toBe(0n);
    expect(out.driveOutputs.get('actUnused')).toBe(0n);
    expect(out.brakeOutputs.get('actUnused')).toBe(0n);
  });

  it('tracks per-tick diagnostic bitflags and cumulative counters across ticks', () => {
    const program: ControllerProgram = {
      registers: 8,
      program: [
        { op: 'sensor', d: 0, id: 'trigger' }, // > 0 triggers all 4 diagnostics
        { op: 'const', d: 1, value: 0 },
        { op: 'const', d: 2, value: -1 },
        { op: 'const', d: 3, value: '1000000' }, // VM_MAX
        // Conditionally divide by 0 when trigger != 0
        { op: 'select', d: 4, c: 0, a: 1, b: 3 },
        { op: 'div', d: 5, a: 3, b: 4 },
        // Conditionally mod by -1
        { op: 'select', d: 4, c: 0, a: 2, b: 3 },
        { op: 'mod', d: 5, a: 3, b: 4 },
        // Conditionally sqrt(-1)
        { op: 'select', d: 4, c: 0, a: 2, b: 3 },
        { op: 'sqrt', d: 5, a: 4 },
        // Conditionally saturate VM_MAX + VM_MAX
        { op: 'select', d: 4, c: 0, a: 3, b: 1 },
        { op: 'add', d: 5, a: 3, b: 4 },
      ],
    };

    const vm = new ControllerVm(program);

    // Tick 0: trigger all 4 diagnostics
    const t0 = vm.step({ tick: 0, powered: true, sensors: { trigger: 1 } });
    expect(t0.lastTickDiagFlags).toBe(
      DIAG_DIV_ZERO | DIAG_MOD_DOMAIN | DIAG_SQRT_DOMAIN | DIAG_SATURATED,
    );
    expect(t0.cumulativeDiagCounts).toEqual({
      divZero: 1,
      modDomain: 1,
      sqrtDomain: 1,
      saturated: 1,
    });

    // Tick 1: clean tick clears lastTickDiagFlags to 0 while keeping cumulative counts
    const t1 = vm.step({ tick: 1, powered: true, sensors: { trigger: 0 } });
    expect(t1.lastTickDiagFlags).toBe(0);
    expect(t1.cumulativeDiagCounts).toEqual({
      divZero: 1,
      modDomain: 1,
      sqrtDomain: 1,
      saturated: 1,
    });

    // Tick 2: trigger again -> cumulative counts reach 2
    const t2 = vm.step({ tick: 2, powered: true, sensors: { trigger: 1 } });
    expect(t2.lastTickDiagFlags).toBe(
      DIAG_DIV_ZERO | DIAG_MOD_DOMAIN | DIAG_SQRT_DOMAIN | DIAG_SATURATED,
    );
    expect(t2.cumulativeDiagCounts).toEqual({
      divZero: 2,
      modDomain: 2,
      sqrtDomain: 2,
      saturated: 2,
    });
  });

  it('rejects non-finite sensor inputs with SIM_NUMERICAL_FAILURE without mutating state', () => {
    const vm = new ControllerVm({
      registers: 2,
      program: [
        { op: 'sensor', d: 0, id: 's' },
        { op: 'output', id: 'm', a: 0 },
      ],
    });

    vm.step({ tick: 0, powered: true, sensors: { s: 0.5 } });
    const digestBefore = computeVmStateDigest(vm);

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      let caught: unknown;
      try {
        vm.step({ tick: 1, powered: true, sensors: { s: bad } });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(VmError);
      expect((caught as VmError).code).toBe('SIM_NUMERICAL_FAILURE');
      expect(computeVmStateDigest(vm)).toBe(digestBefore);
    }
  });

  it('clears outputs and preserves registers when powered === false', () => {
    // Accumulator program: r0 = r0 + 1, drive = r0 * 0.1
    const vm = new ControllerVm(
      {
        registers: 3,
        program: [
          { op: 'const', d: 1, value: 1 },
          { op: 'add', d: 0, a: 0, b: 1 },
          { op: 'const', d: 2, value: 0.1 },
          { op: 'mul', d: 2, a: 0, b: 2 },
          { op: 'output', id: 'wheel', a: 2 },
        ],
      },
      { actuatorIds: ['wheel'] },
    );

    vm.step({ tick: 0, powered: true, sensors: {} });
    vm.step({ tick: 1, powered: true, sensors: {} });
    expect(vm.registers[0]).toBe(2_000_000n);
    expect(vm.driveOutputs.get('wheel')).toBe(200_000n);

    // Power off: outputs cleared to 0n, registers preserved!
    const offOut = vm.step({ tick: 2, powered: false, sensors: {} });
    expect(offOut.executed).toBe(false);
    expect(offOut.driveOutputs.get('wheel')).toBe(0n);
    expect(offOut.brakeOutputs.get('wheel')).toBe(0n);
    expect(vm.registers[0]).toBe(2_000_000n);

    // Power back on: resumes from r0 = 2 -> r0 = 3
    const onOut = vm.step({ tick: 3, powered: true, sensors: {} });
    expect(onOut.executed).toBe(true);
    expect(vm.registers[0]).toBe(3_000_000n);
    expect(onOut.driveOutputs.get('wheel')).toBe(300_000n);
  });

  it('enforces static INVALID_DESIGN constraints (registers, program length, duplicate output/brake, unknown ids)', () => {
    const expectInvalid = (fn: () => void) => {
      let caught: unknown;
      try {
        fn();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(VmError);
      expect((caught as VmError).code).toBe('INVALID_DESIGN');
    };

    expectInvalid(() => validateControllerProgram({ registers: 0, program: [{ op: 'time', d: 0 }] }));
    expectInvalid(() =>
      validateControllerProgram({ registers: VM_MAX_REGISTERS + 1, program: [{ op: 'time', d: 0 }] }),
    );
    expectInvalid(() => validateControllerProgram({ registers: 1, program: [] }));
    expectInvalid(() =>
      validateControllerProgram({
        registers: 1,
        program: Array.from({ length: VM_MAX_PROGRAM_LENGTH + 1 }, () => ({ op: 'time' as const, d: 0 })),
      }),
    );
    expectInvalid(() => validateControllerProgram({ registers: 2, program: [{ op: 'time', d: 2 }] }));
    // Duplicate output on same actuator
    expectInvalid(() =>
      validateControllerProgram({
        registers: 1,
        program: [
          { op: 'output', id: 'm1', a: 0 },
          { op: 'output', id: 'm1', a: 0 },
        ],
      }),
    );
    // Mixed output + brake on same actuator
    expectInvalid(() =>
      validateControllerProgram({
        registers: 1,
        program: [
          { op: 'output', id: 'm1', a: 0 },
          { op: 'brake', id: 'm1', a: 0 },
        ],
      }),
    );
    // Unknown actuator / sensor when allowlist provided
    expectInvalid(() =>
      validateControllerProgram(
        { registers: 1, program: [{ op: 'output', id: 'badAct', a: 0 }] },
        { actuatorIds: ['m1'] },
      ),
    );
    expectInvalid(() =>
      validateControllerProgram(
        { registers: 1, program: [{ op: 'sensor', d: 0, id: 'badSens' }] },
        { sensorIds: ['s1'] },
      ),
    );
  });

  it('performs exact snapshot/restore rollback and Spec 9.1 Tag 4 binary codec roundtrip', () => {
    const vm = new ControllerVm(
      {
        registers: 4,
        program: [
          { op: 'const', d: 1, value: 1 },
          { op: 'add', d: 0, a: 0, b: 1 },
          { op: 'const', d: 2, value: 0 },
          { op: 'div', d: 3, a: 0, b: 2 }, // triggers divZero every tick
          { op: 'output', id: 'mL', a: 0 },
          { op: 'brake', id: 'mR', a: 1 },
        ],
      },
      { actuatorIds: ['mL', 'mR'] },
    );

    vm.step({ tick: 0, powered: true, sensors: {} });
    vm.step({ tick: 1, powered: true, sensors: {} });

    const snap = vm.snapshot();
    const digestAtTick1 = computeVmStateDigest(vm);
    const section = encodeVmStateSection(vm);
    const decoded = decodeVmStateSection(section);

    expect(decoded.tag).toBe(STATE_TAG_CONTROLLER_VM);
    expect(Array.from(decoded.registers)).toEqual(Array.from(vm.registers));
    expect(decoded.actuatorOutputs).toEqual([
      { drive: VM_SCALE, brake: 0n },
      { drive: 0n, brake: VM_SCALE },
    ]);
    expect(decoded.lastTickDiagFlags).toBe(DIAG_DIV_ZERO);
    expect(decoded.cumulativeDiagCounts).toEqual({
      divZero: 2,
      modDomain: 0,
      sqrtDomain: 0,
      saturated: 0,
    });
    expect(computeVmStateDigest(snap)).toBe(digestAtTick1);

    // Advance 5 more ticks, then roll back to tick 1
    for (let t = 2; t <= 6; t++) {
      vm.step({ tick: t, powered: true, sensors: {} });
    }
    expect(computeVmStateDigest(vm)).not.toBe(digestAtTick1);
    expect(vm.cumulativeDiagCounts.divZero).toBe(7);

    vm.restore(snap);
    expect(computeVmStateDigest(vm)).toBe(digestAtTick1);
    expect(vm.registers[0]).toBe(2_000_000n);
    expect(vm.cumulativeDiagCounts.divZero).toBe(2);
    expect(vm.lastTickDiagFlags).toBe(DIAG_DIV_ZERO);
    expect(vm.driveOutputs.get('mL')).toBe(VM_SCALE);
    expect(vm.brakeOutputs.get('mR')).toBe(VM_SCALE);
  });
});

describe('P1 Agent 7: Reference Rover & CF06 1024-Instruction / 12-Joint Gait Tests', () => {
  it('executes Section 13 Reference Rover controller program with exact fixed-point outputs', () => {
    const referenceRoverController: ControllerProgram = {
      registers: 10,
      program: [
        { op: 'sensor', d: 0, id: 'heading' },
        { op: 'sensor', d: 1, id: 'lat' },
        { op: 'sensor', d: 2, id: 'valid' },
        { op: 'const', d: 3, value: 0.65 },
        { op: 'const', d: 4, value: 0.3 },
        { op: 'mul', d: 0, a: 0, b: 3 },
        { op: 'mul', d: 1, a: 1, b: 4 },
        { op: 'add', d: 5, a: 0, b: 1 },
        { op: 'const', d: 6, value: 0 },
        { op: 'select', d: 5, c: 2, a: 5, b: 6 },
        { op: 'const', d: 7, value: 0.25 },
        { op: 'min', d: 5, a: 5, b: 7 },
        { op: 'neg', d: 7, a: 7 },
        { op: 'max', d: 5, a: 5, b: 7 },
        { op: 'const', d: 7, value: 0.75 },
        { op: 'add', d: 8, a: 7, b: 5 },
        { op: 'sub', d: 9, a: 7, b: 5 },
        { op: 'neg', d: 8, a: 8 },
        { op: 'output', id: 'driveR', a: 8 },
        { op: 'output', id: 'driveRearR', a: 8 },
        { op: 'output', id: 'driveL', a: 9 },
        { op: 'output', id: 'driveRearL', a: 9 },
      ],
    };

    const vm = new ControllerVm(referenceRoverController, {
      actuatorIds: ['driveR', 'driveRearR', 'driveL', 'driveRearL'],
      sensorIds: ['heading', 'lat', 'valid'],
    });

    // Case 1: valid=1, heading=0.2, lat=0.1 -> steer = 0.2*0.65 + 0.1*0.3 = 0.13 + 0.03 = 0.16
    // right = -(0.75 + 0.16) = -0.91, left = 0.75 - 0.16 = 0.59
    const r1 = vm.step({ tick: 0, powered: true, sensors: { heading: 0.2, lat: 0.1, valid: 1 } });
    expect(r1.driveOutputs.get('driveR')).toBe(-910_000n);
    expect(r1.driveOutputs.get('driveRearR')).toBe(-910_000n);
    expect(r1.driveOutputs.get('driveL')).toBe(590_000n);
    expect(r1.driveOutputs.get('driveRearL')).toBe(590_000n);
    expect(r1.lastTickDiagFlags).toBe(0);

    // Case 2: valid=1, large heading=1.0, lat=1.0 -> steer clamped to +0.25
    // right = -(0.75 + 0.25) = -1.0, left = 0.75 - 0.25 = 0.50
    const r2 = vm.step({ tick: 1, powered: true, sensors: { heading: 1.0, lat: 1.0, valid: 1 } });
    expect(r2.driveOutputs.get('driveR')).toBe(-1_000_000n);
    expect(r2.driveOutputs.get('driveL')).toBe(500_000n);

    // Case 3: valid=0 -> steer bypassed to 0 -> straight at 0.75
    const r3 = vm.step({ tick: 2, powered: true, sensors: { heading: 1.0, lat: 1.0, valid: 0 } });
    expect(r3.driveOutputs.get('driveR')).toBe(-750_000n);
    expect(r3.driveOutputs.get('driveRearR')).toBe(-750_000n);
    expect(r3.driveOutputs.get('driveL')).toBe(750_000n);
    expect(r3.driveOutputs.get('driveRearL')).toBe(750_000n);
  });

  it('executes a 1024-instruction program and a 12-joint walking gait deterministically (CF06)', () => {
    // 1. 12-joint gait fixture (4 legs x 3 joints = 12 actuators)
    const jointIds = Array.from({ length: 12 }, (_, i) => `joint_${i}`);
    const gaitInsts: VmInstruction[] = [
      { op: 'time', d: 0 }, // tick * S
      { op: 'const', d: 1, value: '0.052359877' }, // ~2*pi/120 rad/tick
      { op: 'mul', d: 2, a: 0, b: 1 }, // base phase
      { op: 'const', d: 3, value: '0.6' }, // amplitude
    ];

    for (let j = 0; j < 12; j++) {
      const phaseOffset = ((j * 3.141593) / 6).toFixed(6);
      gaitInsts.push(
        { op: 'const', d: 4, value: phaseOffset },
        { op: 'add', d: 5, a: 2, b: 4 },
        j % 2 === 0 ? { op: 'sin', d: 6, a: 5 } : { op: 'cos', d: 6, a: 5 },
        { op: 'mul', d: 6, a: 6, b: 3 },
        { op: 'output', id: jointIds[j]!, a: 6 },
      );
    }

    const gaitProgram: ControllerProgram = { registers: 8, program: gaitInsts };
    const vmA = new ControllerVm(gaitProgram, { actuatorIds: jointIds });
    const vmB = new ControllerVm(gaitProgram, { actuatorIds: jointIds });

    for (let tick = 0; tick < 120; tick++) {
      vmA.step({ tick, powered: true, sensors: {} });
      vmB.step({ tick, powered: true, sensors: {} });
      expect(computeVmStateDigest(vmA)).toBe(computeVmStateDigest(vmB));
    }
    // Verify outputs are bounded in [-0.6, +0.6]
    for (const id of jointIds) {
      const v = vmA.driveOutputs.get(id)!;
      expect(v >= -600_000n && v <= 600_000n).toBe(true);
    }

    // 2. Maximum-length 1024-instruction program
    const maxInsts: VmInstruction[] = [
      { op: 'time', d: 0 },
      { op: 'const', d: 1, value: '0.01' },
      { op: 'mul', d: 2, a: 0, b: 1 },
    ];
    while (maxInsts.length < VM_MAX_PROGRAM_LENGTH - 1) {
      const idx = maxInsts.length;
      const d = 3 + (idx % 60);
      if (idx % 4 === 0) {
        maxInsts.push({ op: 'sin', d, a: 2 });
      } else if (idx % 4 === 1) {
        maxInsts.push({ op: 'cos', d, a: 2 });
      } else if (idx % 4 === 2) {
        maxInsts.push({ op: 'add', d, a: d, b: 1 });
      } else {
        maxInsts.push({ op: 'mul', d, a: d, b: 1 });
      }
    }
    maxInsts.push({ op: 'output', id: 'drive0', a: 3 });
    expect(maxInsts.length).toBe(1024);

    const vmMax1 = new ControllerVm({ registers: 64, program: maxInsts }, { actuatorIds: ['drive0'] });
    const vmMax2 = new ControllerVm({ registers: 64, program: maxInsts }, { actuatorIds: ['drive0'] });
    for (let tick = 0; tick < 60; tick++) {
      vmMax1.step({ tick, powered: true, sensors: {} });
      vmMax2.step({ tick, powered: true, sensors: {} });
    }
    expect(computeVmStateDigest(vmMax1)).toBe(computeVmStateDigest(vmMax2));
  });

  it('contains zero forbidden platform or non-deterministic APIs in packages/controller-vm/src', () => {
    const srcDir = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      '../../packages/controller-vm/src',
    );
    const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.ts'));
    expect(files.sort()).toEqual(['expr-v14.ts', 'fixed-point.ts', 'index.ts', 'state-codec.ts', 'trig-table.ts', 'vm.ts']);

    const forbidden = [
      /\bwindow\b/,
      /\bdocument\b/,
      /['"]three['"]/,
      /['"]node:/,
      /\bDate\.now\b/,
      /\bperformance\.now\b/,
      /\bMath\.random\b/,
      /\bMath\.sin\b/,
      /\bMath\.cos\b/,
    ];

    for (const file of files) {
      const content = fs.readFileSync(path.join(srcDir, file), 'utf-8');
      for (const re of forbidden) {
        expect(re.test(content), `${file} matched forbidden pattern ${re}`).toBe(false);
      }
    }
  });
});

describe('P1 Agent 7 Round 1 Remediation: Security, Contract, Encapsulation & Raw Tokens', () => {
  it('matches docs/p1/state-layout-p1.json Tag 4 binary contract (field lengths, offsets, base 28B)', () => {
    const layoutPath = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      '../../docs/p1/state-layout-p1.json',
    );
    const layout = JSON.parse(fs.readFileSync(layoutPath, 'utf-8')) as {
      layoutId: string;
      phase: string;
      p0RevisionAdr: { adrId: string; p0FrozenContractUntouched: boolean };
      sections: Array<{
        tag: number;
        name: string;
        sectionHeaderByteLength?: number;
        basePayloadByteLength?: number;
        limits?: {
          maxRegisters: number;
          maxActuators: number;
          registerMin: number;
          registerMax: number;
          driveMin: number;
          driveMax: number;
          brakeMin: number;
          brakeMax: number;
          diagFlagsValidMask: number;
        };
        fields?: Array<{
          name: string;
          countBytes?: number;
          elementByteLength?: number;
          bytes?: number;
        }>;
      }>;
    };

    expect(layout.layoutId).toBe('forge-state-layout-p1');
    expect(layout.phase).toBe('P1');
    expect(layout.p0RevisionAdr.p0FrozenContractUntouched).toBe(true);

    const tag4 = layout.sections.find((s) => s.tag === STATE_TAG_CONTROLLER_VM);
    expect(tag4).toBeDefined();
    expect(tag4!.name).toBe('controller_vm');
    expect(tag4!.sectionHeaderByteLength).toBe(STATE_TAG4_HEADER_BYTES);
    expect(tag4!.basePayloadByteLength).toBe(STATE_TAG4_BASE_PAYLOAD_BYTES);
    expect(tag4!.basePayloadByteLength).toBe(28);
    expect(tag4!.limits!.maxRegisters).toBe(VM_MAX_REGISTERS);
    expect(tag4!.limits!.maxActuators).toBe(VM_MAX_ACTUATORS);
    expect(BigInt(tag4!.limits!.registerMin)).toBe(VM_MIN);
    expect(BigInt(tag4!.limits!.registerMax)).toBe(VM_MAX);
    expect(BigInt(tag4!.limits!.driveMin)).toBe(-VM_SCALE);
    expect(BigInt(tag4!.limits!.driveMax)).toBe(VM_SCALE);
    expect(BigInt(tag4!.limits!.brakeMin)).toBe(0n);
    expect(BigInt(tag4!.limits!.brakeMax)).toBe(VM_SCALE);
    expect(tag4!.limits!.diagFlagsValidMask).toBe(0x0f);

    // Verify field byte sum equals basePayloadByteLength (4 + 4 + 4 + 16 = 28)
    const fields = tag4!.fields!;
    const baseSum =
      fields[0]!.countBytes! +
      fields[1]!.countBytes! +
      fields[2]!.bytes! +
      fields[3]!.bytes!;
    expect(baseSum).toBe(28);

    // Verify actual encoded section header, payload length, and field offsets
    const vm = new ControllerVm(
      {
        registers: 3,
        program: [
          { op: 'const', d: 0, value: 1.5 },
          { op: 'const', d: 1, value: -0.5 },
          { op: 'const', d: 2, value: 0.25 },
          { op: 'output', id: 'a0', a: 1 },
          { op: 'brake', id: 'a1', a: 2 },
        ],
      },
      { actuatorIds: ['a0', 'a1'] },
    );
    vm.step({ tick: 0, powered: true, sensors: {} });
    const bytes = encodeVmStateSection(vm);
    const expectedPayloadLen = 28 + 3 * 8 + 2 * 16; // 84
    expect(bytes.byteLength).toBe(6 + expectedPayloadLen);

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint16(0, true)).toBe(4);
    expect(view.getUint32(2, true)).toBe(expectedPayloadLen);
    expect(view.getUint32(6, true)).toBe(3); // regCount
    expect(view.getBigInt64(10, true)).toBe(1_500_000n);
    expect(view.getBigInt64(18, true)).toBe(-500_000n);
    expect(view.getBigInt64(26, true)).toBe(250_000n);
    expect(view.getUint32(34, true)).toBe(2); // actCount
    expect(view.getBigInt64(38, true)).toBe(-500_000n); // a0.drive
    expect(view.getBigInt64(46, true)).toBe(0n); // a0.brake
    expect(view.getBigInt64(54, true)).toBe(0n); // a1.drive
    expect(view.getBigInt64(62, true)).toBe(250_000n); // a1.brake
    expect(view.getUint32(70, true)).toBe(0); // lastTickDiagFlags
  });

  it('rejects crafted 34-byte Tag 4 input (regCount = 0xFFFFFFFF) without OOM and rejects invalid decoded ranges', () => {
    const expectVmError = (fn: () => void) => {
      let caught: unknown;
      try {
        fn();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(VmError);
      expect((caught as VmError).code).toBe('VM_ERROR');
    };

    // Crafted 34-byte payload with regCount = 0xFFFFFFFF
    const crafted = new Uint8Array(34);
    const cv = new DataView(crafted.buffer);
    cv.setUint16(0, STATE_TAG_CONTROLLER_VM, true);
    cv.setUint32(2, 28, true);
    cv.setUint32(6, 0xffffffff, true);
    expectVmError(() => decodeVmStateSection(crafted));

    // Crafted actCount = 33 (> VM_MAX_ACTUATORS)
    const craftedAct = new Uint8Array(34);
    const av = new DataView(craftedAct.buffer);
    av.setUint16(0, STATE_TAG_CONTROLLER_VM, true);
    av.setUint32(2, 28, true);
    av.setUint32(6, 0, true);
    av.setUint32(10, 33, true);
    expectVmError(() => decodeVmStateSection(craftedAct));

    // Valid section tampered with out-of-range register, drive, brake, or diagFlags upper bits
    const vm = new ControllerVm(
      { registers: 1, program: [{ op: 'const', d: 0, value: 0.5 }, { op: 'output', id: 'm0', a: 0 }] },
      { actuatorIds: ['m0'] },
    );
    vm.step({ tick: 0, powered: true, sensors: {} });
    const baseBytes = encodeVmStateSection(vm);

    // Out-of-range register (VM_MAX + 1n)
    const badReg = new Uint8Array(baseBytes);
    new DataView(badReg.buffer).setBigInt64(10, VM_MAX + 1n, true);
    expectVmError(() => decodeVmStateSection(badReg));

    // Out-of-range drive (VM_SCALE + 1n)
    const badDrive = new Uint8Array(baseBytes);
    new DataView(badDrive.buffer).setBigInt64(22, VM_SCALE + 1n, true);
    expectVmError(() => decodeVmStateSection(badDrive));

    // Out-of-range brake (-1n)
    const badBrake = new Uint8Array(baseBytes);
    new DataView(badBrake.buffer).setBigInt64(30, -1n, true);
    expectVmError(() => decodeVmStateSection(badBrake));

    // Invalid upper bits in lastTickDiagFlags (0x10)
    const badFlags = new Uint8Array(baseBytes);
    new DataView(badFlags.buffer).setUint32(38, 0x10, true);
    expectVmError(() => decodeVmStateSection(badFlags));

    // Duplicate actuatorOrder in encodeVmStateSection
    expectVmError(() => encodeVmStateSection(vm, ['m0', 'm0']));
  });

  it('verifies both i64 LE and i32 LE SHA-256 hashes of SIN_TABLE_4096', () => {
    expect(TRIG_TABLE_I32_SHA256).toBe(
      '0cb98c4525df284dea8a57d7600078d9ea640c246e248112d340a7b7e41e6b44',
    );
    expect(computeTrigTableI32Sha256(SIN_TABLE_4096)).toBe(TRIG_TABLE_I32_SHA256);
    expect(verifyTrigTableIntegrity()).toBe(true);
  });

  it('uses constRawTokens to preserve exact decimal precision (100000.0000005 -> 100_000_000_001n)', () => {
    const program: ControllerProgram = {
      registers: 1,
      program: [{ op: 'const', d: 0, value: 100000.0000005 }],
    };

    // Map form
    const vmMap = new ControllerVm(program, {
      constRawTokens: new Map([[0, '100000.0000005']]),
    });
    vmMap.step({ tick: 0, powered: true, sensors: {} });
    expect(vmMap.getRegisters()[0]).toBe(100_000_000_001n);

    // Record form + compileController
    const compiled = compileController(program, {
      constRawTokens: { 0: '100000.0000005' },
    });
    expect(compiled.compiled[0]).toEqual({
      op: 'const',
      d: 0,
      value: 100_000_000_001n,
      saturated: false,
    });
  });

  it('returns defensive copies from step() and getters so consecutive steps or caller mutations never corrupt state', () => {
    const vm = new ControllerVm(
      {
        registers: 2,
        program: [
          { op: 'sensor', d: 0, id: 's' },
          { op: 'output', id: 'm0', a: 0 },
        ],
      },
      { actuatorIds: ['m0'], sensorIds: ['s'] },
    );

    const out0 = vm.step({ tick: 0, powered: true, sensors: { s: 0.25 } });
    expect(out0.driveOutputs.get('m0')).toBe(250_000n);

    const out1 = vm.step({ tick: 1, powered: true, sensors: { s: 0.75 } });
    expect(out1.driveOutputs.get('m0')).toBe(750_000n);
    // out0 must remain intact after subsequent step()!
    expect(out0.driveOutputs.get('m0')).toBe(250_000n);

    // Mutating returned register copy must not affect VM internal registers
    const regsCopy = vm.registers;
    regsCopy[0] = -999_999n;
    expect(vm.registers[0]).toBe(750_000n);
    expect(vm.getRegisters()[0]).toBe(750_000n);
  });

  it('rejects unknown instruction properties in compileController and non-safe-integer ticks (e.g. 1e20) in step()', () => {
    const badProgram = {
      registers: 2,
      program: [{ op: 'time', d: 0, unknownProp: 123 }],
    } as unknown as ControllerProgram;

    let caughtCompile: unknown;
    try {
      compileController(badProgram);
    } catch (e) {
      caughtCompile = e;
    }
    expect(caughtCompile).toBeInstanceOf(VmError);
    expect((caughtCompile as VmError).code).toBe('INVALID_DESIGN');

    const vm = new ControllerVm({ registers: 1, program: [{ op: 'time', d: 0 }] });
    for (const badTick of [1e20, Number.MAX_SAFE_INTEGER + 1, -1, 1.5, Number.NaN]) {
      let caughtStep: unknown;
      try {
        vm.step({ tick: badTick, powered: true, sensors: {} });
      } catch (e) {
        caughtStep = e;
      }
      expect(caughtStep).toBeInstanceOf(VmError);
      expect((caughtStep as VmError).code).toBe('SIM_NUMERICAL_FAILURE');
    }
  });

  it('rejects invalid snapshots in restore() atomically without mutating VM state', () => {
    const vm = new ControllerVm(
      {
        registers: 2,
        program: [
          { op: 'const', d: 0, value: 0.4 },
          { op: 'output', id: 'm0', a: 0 },
        ],
      },
      { actuatorIds: ['m0'] },
    );
    vm.step({ tick: 0, powered: true, sensors: {} });
    const validSnap = vm.snapshot();
    const digestBefore = computeVmStateDigest(vm);

    const expectRestoreReject = (badSnap: typeof validSnap) => {
      let caught: unknown;
      try {
        vm.restore(badSnap);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(VmError);
      expect((caught as VmError).code).toBe('VM_ERROR');
      expect(computeVmStateDigest(vm)).toBe(digestBefore);
    };

    // Out-of-range register
    expectRestoreReject({
      ...validSnap,
      registers: new BigInt64Array([VM_MAX + 1n, 0n]),
    });

    // Mismatched actuator set (missing m0 / unknown m1)
    expectRestoreReject({
      ...validSnap,
      driveOutputs: [['m1', 0n]],
    });

    // Out-of-range drive
    expectRestoreReject({
      ...validSnap,
      driveOutputs: [['m0', VM_SCALE + 1n]],
    });

    // Out-of-range brake
    expectRestoreReject({
      ...validSnap,
      brakeOutputs: [['m0', -1n]],
    });

    // Invalid lastTickDiagFlags upper bits
    expectRestoreReject({
      ...validSnap,
      lastTickDiagFlags: 0x10,
    });

    // Negative cumulativeDiagCounts
    expectRestoreReject({
      ...validSnap,
      cumulativeDiagCounts: { divZero: -1, modDomain: 0, sqrtDomain: 0, saturated: 0 },
    });

    // Non-safe-integer cumulativeDiagCounts
    expectRestoreReject({
      ...validSnap,
      cumulativeDiagCounts: { divZero: 1e20, modDomain: 0, sqrtDomain: 0, saturated: 0 },
    });
  });
});
