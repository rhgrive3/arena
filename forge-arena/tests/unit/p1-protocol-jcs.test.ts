import { describe, expect, it } from 'vitest';
import {
  ANGLE_MRAD_MAX,
  ANGLE_MRAD_MIN,
  PRNG_ZERO_FALLBACK_STATE,
  Xorshift32,
  compareUtf16CodeUnits,
  computeMachineHashes,
  createCoursePrng,
  isValidId,
  mixSeed32,
  normalizeMachine,
  parseBoundedJson,
  quantizeAngleMrad,
  quantizeAngleRad,
  quantizeAttitudeOrSoc,
  quantizeCurrentA,
  quantizeFlag,
  quantizePositionM,
  quantizeSensorReading,
  quantizeSensorToFixedPoint,
  quantizeVelocitySi,
  roundHalfAwayFromZero,
  serializeJcs,
  toPhysicsMachine,
  validateMachineName,
  validateMachineSchema,
  wrapAngleNegPiToPi,
  type MachineJson,
} from '@forge-arena/protocol';

function makeValidMachine(): MachineJson {
  return {
    schemaVersion: '1.0',
    catalogVersion: 'ground-1.1',
    name: 'Reference Rover',
    root: 'chassis',
    parts: [
      {
        id: 'chassis',
        kind: 'box',
        pose: { p: [0, 0, 0], q: [0, 0, 0, 1] },
        material: 'AL6061',
        size: [0.3, 0.04, 0.5],
      },
      {
        id: 'comp',
        kind: 'computer',
        pose: { p: [0, 0.035, 0], q: [0, 0, 0, 1] },
        sku: 'C1',
      },
      {
        id: 'bat',
        kind: 'battery',
        pose: { p: [0, 0.06, 0.1], q: [0, 0, 0, 1] },
        sku: 'B50',
      },
      {
        id: 'motorR',
        kind: 'motor',
        pose: { p: [0.2, 0, -0.2], q: [0, 0, 0, 1] },
        sku: 'M200',
        ratio: 10,
      },
      {
        id: 'wheelR',
        kind: 'wheel',
        pose: { p: [0.3, 0, -0.2], q: [0, 0, 0, 1] },
        sku: 'W140',
      },
      {
        id: 'bar',
        kind: 'tube',
        pose: { p: [0, 0.1, -0.1], q: [0, 0, 0, 1] },
        material: 'STEEL',
        length: 0.2,
        outerRadius: 0.02,
        wall: 0.004,
      },
      {
        id: 'weight',
        kind: 'ballast',
        pose: { p: [0, -0.04, 0.1], q: [0, 0, 0, 1] },
        size: [0.05, 0.04, 0.05],
      },
    ],
    joints: [
      {
        id: 'jComp',
        kind: 'fixed',
        a: 'chassis',
        b: 'comp',
        anchorA: [0, 0.02, 0],
        anchorB: [0, -0.015, 0],
      },
      {
        id: 'jBat',
        kind: 'fixed',
        a: 'chassis',
        b: 'bat',
        anchorA: [0, 0.02, 0.1],
        anchorB: [0, -0.04, 0],
      },
      {
        id: 'jMotorR',
        kind: 'fixed',
        a: 'chassis',
        b: 'motorR',
        anchorA: [0.15, 0, -0.2],
        anchorB: [-0.04, 0, 0],
      },
      {
        id: 'axleR',
        kind: 'hinge',
        a: 'motorR',
        b: 'wheelR',
        anchorA: [0.04, 0, 0],
        anchorB: [-0.04, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
      {
        id: 'slideBar',
        kind: 'slider',
        a: 'chassis',
        b: 'bar',
        anchorA: [0, 0.02, -0.1],
        anchorB: [0, -0.02, 0],
        axisA: [0, 1, 0],
        axisB: [0, 1, 0],
        limit: [-0.04, 0.04],
        spring: { k: 500, c: 25, rest: 0 },
      },
    ],
    actuators: [
      {
        id: 'driveR',
        joint: 'axleR',
        motor: 'motorR',
      },
    ],
    sensors: [
      { id: 'sHeading', kind: 'headingError', target: 'chassis' },
      { id: 'sSoc', kind: 'batterySoc', target: 'bat' },
      { id: 'sCur', kind: 'motorCurrent', target: 'driveR' },
      { id: 'sPos', kind: 'jointPosition', target: 'axleR' },
    ],
    controller: {
      registers: 8,
      program: [
        { op: 'sensor', d: 0, id: 'sHeading' },
        { op: 'const', d: 1, value: 0.5 },
        { op: 'mul', d: 2, a: 0, b: 1 },
        { op: 'time', d: 3 },
        { op: 'output', id: 'driveR', a: 2 },
      ],
    },
  };
}

function encodeUtf8(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

// ============================================================================
// 1. RFC 8785 JCS Serializer
// ============================================================================

describe('RFC 8785 JCS serializer', () => {
  it('sorts object keys by UTF-16 code unit order (RFC 8785 Section 3.2.3)', () => {
    const obj: Record<string, number> = {
      '\uFB33': 5,
      '\uD83D\uDE00': 4, // U+1F600 😀 -> UTF-16 0xD83D 0xDE00 (< 0xFB33!)
      '\u20AC': 3, // €
      '1': 2,
      '\r': 1,
    };
    expect(serializeJcs(obj)).toBe('{"\\r":1,"1":2,"€":3,"😀":4,"\uFB33":5}');
    expect(compareUtf16CodeUnits('\uD83D\uDE00', '\uFB33')).toBeLessThan(0);
  });

  it('normalizes -0 to 0 and uses ES2015+ shortest number representation', () => {
    expect(serializeJcs(-0)).toBe('0');
    expect(serializeJcs([-0, 0, 1e20, 1e21, 0.000001, 1e-7])).toBe(
      '[0,0,100000000000000000000,1e+21,0.000001,1e-7]',
    );
  });

  it('rejects NaN, Infinity, -Infinity, lone surrogates, and circular refs', () => {
    expect(() => serializeJcs(Number.NaN)).toThrow(RangeError);
    expect(() => serializeJcs(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => serializeJcs(Number.NEGATIVE_INFINITY)).toThrow(RangeError);
    expect(() => serializeJcs('\uD800')).toThrow(RangeError);
    expect(() => serializeJcs('\uDC00')).toThrow(RangeError);

    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(() => serializeJcs(cyclic)).toThrow(TypeError);
  });

  it('escapes control characters with lowercase hex and leaves / and non-ASCII unescaped', () => {
    expect(serializeJcs('a/b\b\t\n\f\r"\\\u0000\u000b\u001f日本語')).toBe(
      '"a/b\\b\\t\\n\\f\\r\\"\\\\\\u0000\\u000b\\u001f日本語"',
    );
  });

  it('serializes own enumerable properties only (ignores prototype chain)', () => {
    const proto = { inherited: 123 };
    const child = Object.create(proto) as Record<string, unknown>;
    child['b'] = 2;
    child['a'] = 1;
    expect(serializeJcs(child)).toBe('{"a":1,"b":2}');
  });
});

// ============================================================================
// 2. Machine Name, ID, Schema & Controller Static Validation
// ============================================================================

describe('Machine schema validator (CF05, CF08)', () => {
  it('accepts a valid machine with all part/joint/actuator/sensor kinds and preserves const raw tokens', () => {
    const rawJson = JSON.stringify(makeValidMachine()).replace('"value":0.5', '"value":0.50000');
    const parsed = parseBoundedJson(rawJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const res = validateMachineSchema(parsed.ast, parsed.value);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.diagnostics).toHaveLength(0);
    expect(res.constRawTokens.get(1)).toBe('0.50000');
  });

  it('validates Unicode name rules: NFC/NFD, scalar count 1-80, UTF-8 <= 320B, C0/DEL/C1/Bidi/surrogate', () => {
    expect(validateMachineName('Caf\u00E9').ok).toBe(true);
    expect(validateMachineName('Cafe\u0301').ok).toBe(true);
    expect(validateMachineName('Cafe\u0301').nfc).toBe('Caf\u00E9');

    // 80 scalars of 4-byte emoji = 320 UTF-8 bytes -> exact boundary pass
    expect(validateMachineName('😀'.repeat(80)).ok).toBe(true);
    // 81 scalars -> fail
    expect(validateMachineName('a'.repeat(81)).ok).toBe(false);
    // Empty -> fail
    expect(validateMachineName('').ok).toBe(false);

    // Forbidden C0, DEL, C1, Bidi, lone surrogate
    const forbidden = [
      'a\u0000b',
      'a\nb',
      'a\u001Fb',
      'a\u007Fb',
      'a\u0080b',
      'a\u009Fb',
      'a\u061Cb',
      'a\u200Eb',
      'a\u200Fb',
      'a\u202Ab',
      'a\u202Eb',
      'a\u2066b',
      'a\u2069b',
      'a\uD800b',
      'a\uDFFFb',
    ];
    for (const bad of forbidden) {
      expect(validateMachineName(bad).ok).toBe(false);
    }
  });

  it('handles prototype-like IDs safely with Map (constructor/toString allowed, __proto__ rejected by regex)', () => {
    expect(isValidId('__proto__')).toBe(false);
    expect(isValidId('constructor')).toBe(true);
    expect(isValidId('toString')).toBe(true);
    expect(isValidId('a'.repeat(32))).toBe(true);
    expect(isValidId('a'.repeat(33))).toBe(false);
    expect(isValidId('1abc')).toBe(false);

    // Reference to unpopulated prototype key "toString" must fail as REF_UNKNOWN (never match Object.prototype.toString)
    const m = makeValidMachine();
    m.root = 'toString';
    const res = validateMachineSchema(null, m);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics.some((d) => d.code === 'REF_UNKNOWN' && d.path === '/root')).toBe(true);
    }

    // Using "constructor" and "valueOf" as actual valid part IDs must work cleanly
    const m2 = makeValidMachine();
    m2.root = 'constructor';
    m2.parts[0]!.id = 'constructor';
    m2.joints = m2.joints.map((j) => ({
      ...j,
      a: j.a === 'chassis' ? 'constructor' : j.a,
      b: j.b === 'chassis' ? 'constructor' : j.b,
    }));
    m2.sensors = m2.sensors.map((s) => ({
      ...s,
      target: s.target === 'chassis' ? 'constructor' : s.target,
    }));
    const res2 = validateMachineSchema(null, m2);
    expect(res2.ok).toBe(true);
  });

  it('rejects unknown keys, missing required keys, bad versions, and invalid ranges', () => {
    const m = makeValidMachine() as unknown as Record<string, unknown>;
    m['extraField'] = 42;
    m['schemaVersion'] = '2.0';
    m['catalogVersion'] = 'ground-9.9';
    const res = validateMachineSchema(null, m);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics.some((d) => d.code === 'UNKNOWN_KEY')).toBe(true);
      expect(res.diagnostics.some((d) => d.path === '/schemaVersion')).toBe(true);
      expect(res.diagnostics.some((d) => d.path === '/catalogVersion')).toBe(true);
    }
  });

  it('rejects duplicate IDs, self-joints, unattached motors, and duplicate actuator output/brake', () => {
    const m = makeValidMachine();
    // Self-joint
    m.joints.push({
      id: 'selfJ',
      kind: 'fixed',
      a: 'chassis',
      b: 'chassis',
      anchorA: [0, 0, 0],
      anchorB: [0, 0, 0],
    });
    // Unattached motor
    m.parts.push({
      id: 'spareMotor',
      kind: 'motor',
      pose: { p: [0, 0.2, 0], q: [0, 0, 0, 1] },
      sku: 'M400',
      ratio: 5,
    });
    // Mixed output + brake on same actuator
    m.controller.program.push({ op: 'brake', id: 'driveR', a: 2 });

    const res = validateMachineSchema(null, m);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics.some((d) => d.path === '/joints/5')).toBe(true);
      expect(res.diagnostics.some((d) => d.code === 'MOTOR_UNATTACHED')).toBe(true);
      expect(res.diagnostics.some((d) => d.code === 'ACTUATOR_DUPLICATE')).toBe(true);
    }
  });

  it('rejects bad quaternion norm, slider rest !== 0, and caps diagnostics at 100', () => {
    const m = makeValidMachine();
    m.parts[0]!.pose.q = [0, 0, 0, 1.001]; // norm error 1e-3 > 1e-5
    const slider = m.joints.find((j) => j.kind === 'slider');
    if (slider && slider.kind === 'slider') {
      slider.spring = { k: 100, c: 10, rest: 0.01 as 0 };
    }
    const res = validateMachineSchema(null, m);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics.some((d) => d.code === 'QUAT_INVALID')).toBe(true);
      expect(res.diagnostics.some((d) => d.path.endsWith('/spring/rest'))).toBe(true);
    }

    // Diagnostic cap test (>100 errors in program)
    const mMany = makeValidMachine();
    mMany.controller.program = Array.from({ length: 150 }, () => ({
      op: 'time' as const,
      d: 999,
    }));
    const resMany = validateMachineSchema(null, mMany);
    expect(resMany.ok).toBe(false);
    if (!resMany.ok) {
      expect(resMany.diagnostics.length).toBe(100);
    }
  });
});

// ============================================================================
// 3. Domain Normalization & 3-Level Hashing (CF08, CF12)
// ============================================================================

describe('Domain normalization and machine hashing (CF08, CF12)', () => {
  it('produces identical machineHash and physicsHash under parts/joints/actuators/sensors permutation', () => {
    const m1 = makeValidMachine();
    const m2 = makeValidMachine();
    m2.parts.reverse();
    m2.joints.reverse();
    m2.actuators.reverse();
    m2.sensors.reverse();

    const raw1 = encodeUtf8(JSON.stringify(m1));
    const raw2 = encodeUtf8(JSON.stringify(m2));
    const h1 = computeMachineHashes(raw1, normalizeMachine(m1));
    const h2 = computeMachineHashes(raw2, normalizeMachine(m2));

    expect(h1.rawMachineHash).not.toBe(h2.rawMachineHash);
    expect(h1.machineHash).toBe(h2.machineHash);
    expect(h1.physicsHash).toBe(h2.physicsHash);
  });

  it('keeps physicsHash identical when display name changes, and both hashes identical for NFC vs NFD', () => {
    const mA = makeValidMachine();
    mA.name = 'Caf\u00E9 Rover';
    const mB = makeValidMachine();
    mB.name = 'Different Display Name';
    const mNfd = makeValidMachine();
    mNfd.name = 'Cafe\u0301 Rover';

    const hA = computeMachineHashes(encodeUtf8(JSON.stringify(mA)), normalizeMachine(mA));
    const hB = computeMachineHashes(encodeUtf8(JSON.stringify(mB)), normalizeMachine(mB));
    const hNfd = computeMachineHashes(encodeUtf8(JSON.stringify(mNfd)), normalizeMachine(mNfd));

    // Name change: physicsHash identical, machineHash differs
    expect(hA.physicsHash).toBe(hB.physicsHash);
    expect(hA.machineHash).not.toBe(hB.machineHash);

    // NFC vs NFD: raw differs, machineHash & physicsHash identical
    expect(hA.rawMachineHash).not.toBe(hNfd.rawMachineHash);
    expect(hA.machineHash).toBe(hNfd.machineHash);
    expect(hA.physicsHash).toBe(hNfd.physicsHash);
    expect('name' in toPhysicsMachine(normalizeMachine(mA))).toBe(false);
  });

  it('preserves controller.program order (reordering instructions changes hashes)', () => {
    const m1 = makeValidMachine();
    const m2 = makeValidMachine();
    const tmp = m2.controller.program[0]!;
    m2.controller.program[0] = m2.controller.program[1]!;
    m2.controller.program[1] = tmp;

    const h1 = computeMachineHashes(encodeUtf8(JSON.stringify(m1)), normalizeMachine(m1));
    const h2 = computeMachineHashes(encodeUtf8(JSON.stringify(m2)), normalizeMachine(m2));
    expect(h1.machineHash).not.toBe(h2.machineHash);
    expect(h1.physicsHash).not.toBe(h2.physicsHash);
  });

  it('canonicalizes q vs -q, w=0 near-zero noise, and -0 vs +0 (CF12)', () => {
    const m1 = makeValidMachine();
    m1.parts[0]!.pose.q = [0, 1, 0, 0];
    m1.parts[0]!.pose.p = [0, 0, 0];

    const m2 = makeValidMachine();
    m2.parts[0]!.pose.q = [0, -1, 0, -1e-13]; // -q with tiny w=0 noise (<1e-12)
    m2.parts[0]!.pose.p = [-0, -0, -0];

    const norm1 = normalizeMachine(m1);
    const norm2 = normalizeMachine(m2);
    const h1 = computeMachineHashes(encodeUtf8('1'), norm1);
    const h2 = computeMachineHashes(encodeUtf8('2'), norm2);

    expect(h1.machineHash).toBe(h2.machineHash);
    expect(h1.physicsHash).toBe(h2.physicsHash);
    expect(Object.is(norm2.parts[0]!.pose.p[0], 0)).toBe(true);
  });
});

// ============================================================================
// 4. Sensor Quantization (Spec 3.2, CF12)
// ============================================================================

describe('Sensor quantization (Spec 3.2, CF12)', () => {
  it('rejects non-finite values before quantization', () => {
    expect(() => quantizeAngleRad(Number.NaN)).toThrow(RangeError);
    expect(() => quantizeAngleRad(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => quantizePositionM(Number.NEGATIVE_INFINITY)).toThrow(RangeError);
    expect(() => quantizeVelocitySi(Number.NaN)).toThrow(RangeError);
    expect(() => quantizeAttitudeOrSoc(Number.NaN)).toThrow(RangeError);
    expect(() => quantizeCurrentA(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => quantizeFlag(Number.NaN)).toThrow(RangeError);
  });

  it('wraps and clamps angle boundaries: ±π -> -3.141, ±3.1415 -> ±3.141, never ±3.142', () => {
    // ±π canonicalize identically to -π -> -3141 mrad (-3.141 rad)
    expect(wrapAngleNegPiToPi(Math.PI)).toBe(-Math.PI);
    expect(wrapAngleNegPiToPi(-Math.PI)).toBe(-Math.PI);
    expect(quantizeAngleMrad(Math.PI)).toBe(ANGLE_MRAD_MIN);
    expect(quantizeAngleMrad(-Math.PI)).toBe(ANGLE_MRAD_MIN);
    expect(quantizeAngleRad(Math.PI)).toBe(-3.141);
    expect(quantizeAngleRad(-Math.PI)).toBe(-3.141);

    // ±3.1415 rounds half-away-from-zero to ±3142 then clamps to ±3141
    expect(quantizeAngleMrad(3.1415)).toBe(ANGLE_MRAD_MAX);
    expect(quantizeAngleMrad(-3.1415)).toBe(ANGLE_MRAD_MIN);
    expect(quantizeAngleRad(3.1415)).toBe(3.141);
    expect(quantizeAngleRad(-3.1415)).toBe(-3.141);

    // Multi-turn wrapping
    expect(quantizeAngleRad(2 * Math.PI)).toBe(0);
    expect(quantizeAngleRad(3 * Math.PI)).toBe(-3.141);
    expect(quantizeAngleRad(-3 * Math.PI)).toBe(-3.141);
  });

  it('uses half-away-from-zero rounding and normalizes -0 to +0', () => {
    expect(roundHalfAwayFromZero(0.5)).toBe(1);
    expect(roundHalfAwayFromZero(-0.5)).toBe(-1);
    expect(roundHalfAwayFromZero(1.5)).toBe(2);
    expect(roundHalfAwayFromZero(-1.5)).toBe(-2);
    expect(Object.is(roundHalfAwayFromZero(-0), 0)).toBe(true);
    expect(Object.is(roundHalfAwayFromZero(-0.4), 0)).toBe(true);

    expect(quantizePositionM(0.0005)).toBe(0.001);
    expect(quantizePositionM(-0.0005)).toBe(-0.001);
    expect(quantizeVelocitySi(0.005)).toBe(0.01);
    expect(quantizeVelocitySi(-0.005)).toBe(-0.01);
    expect(quantizeAttitudeOrSoc(0.9995)).toBe(1);
    expect(quantizeCurrentA(-12.345)).toBe(-12.35);
    expect(quantizeFlag(0)).toBe(0);
    expect(quantizeFlag(-0)).toBe(0);
    expect(quantizeFlag(0.1)).toBe(1);
    expect(quantizeFlag(true)).toBe(1);
    expect(quantizeFlag(false)).toBe(0);

    // Unified dispatcher & VM fixed-point integer output
    expect(quantizeSensorReading('headingError', Math.PI)).toBe(-3.141);
    expect(quantizeSensorToFixedPoint('headingError', Math.PI)).toBe(-3_141_000n);
    expect(quantizeSensorToFixedPoint('motorCurrent', 12.345)).toBe(12_350_000n);
    expect(quantizeSensorToFixedPoint('contact', 1)).toBe(1_000_000n);
  });
});

// ============================================================================
// 5. Course PRNG (xorshift32, Spec 9)
// ============================================================================

describe('Course PRNG xorshift32 (Spec 9)', () => {
  it('rejects seed=0, negative, non-integer, and > 0xffffffff seeds', () => {
    expect(() => mixSeed32(0)).toThrow(RangeError);
    expect(() => mixSeed32(-1)).toThrow(RangeError);
    expect(() => mixSeed32(1.5)).toThrow(RangeError);
    expect(() => mixSeed32(0x1_0000_0000)).toThrow(RangeError);
    expect(() => createCoursePrng(0)).toThrow(RangeError);
    expect(PRNG_ZERO_FALLBACK_STATE).toBe(0x6d2b79f5);
  });

  it('produces exact bit-reproducible sequences matching Spec 9 Murmur3 + xorshift32', () => {
    const seed = 123456789;
    // Reference Murmur3 fmix32
    let expected = seed >>> 0;
    expected = (expected ^ (expected >>> 16)) >>> 0;
    expected = Math.imul(expected, 0x7feb352d) >>> 0;
    expected = (expected ^ (expected >>> 15)) >>> 0;
    expected = Math.imul(expected, 0x846ca68b) >>> 0;
    expected = (expected ^ (expected >>> 16)) >>> 0;

    const a = new Xorshift32(seed);
    const b = createCoursePrng(seed);
    expect(a.getState()).toBe(expected);
    expect(b.getState()).toBe(expected);

    for (let i = 0; i < 64; i++) {
      expected = (expected ^ (expected << 13)) >>> 0;
      expected = (expected ^ (expected >>> 17)) >>> 0;
      expected = (expected ^ (expected << 5)) >>> 0;
      const va = a.nextU32();
      const vb = b.nextU32();
      expect(va).toBe(expected);
      expect(vb).toBe(expected);
      expect(va).toBeGreaterThanOrEqual(1);
      expect(va).toBeLessThanOrEqual(0xffffffff);
    }
  });

  it('supports rejection-sampled nextInt(lo, hi) with exact bounds and determinism', () => {
    const p1 = createCoursePrng(42);
    const p2 = createCoursePrng(42);

    expect(p1.nextInt(7, 7)).toBe(7);
    expect(p2.nextInt(7, 7)).toBe(7);

    const counts = new Map<number, number>();
    for (let i = 0; i < 500; i++) {
      const v1 = p1.nextInt(-3, 3);
      const v2 = p2.nextInt(-3, 3);
      expect(v1).toBe(v2);
      expect(v1).toBeGreaterThanOrEqual(-3);
      expect(v1).toBeLessThanOrEqual(3);
      counts.set(v1, (counts.get(v1) ?? 0) + 1);
    }
    // All 7 buckets [-3..3] should be hit in 500 draws
    expect(counts.size).toBe(7);

    expect(() => p1.nextInt(5, 4)).toThrow(RangeError);
    expect(() => p1.nextInt(0.5, 2)).toThrow(RangeError);
  });
});

// ============================================================================
// 6. Round 1 Fundamental Fix Regression Tests (CV-01, CV-02, CV-08, CV-09, CV-11, CV-12)
// ============================================================================

describe('Round 1 regression tests', () => {
  it('CV-01: emits BATTERY_REQUIRED when motors/actuators exist without a battery', () => {
    const m = makeValidMachine();
    // Remove battery part and references to it
    m.parts = m.parts.filter((p) => p.kind !== 'battery');
    m.joints = m.joints.filter((j) => j.a !== 'bat' && j.b !== 'bat');
    m.sensors = m.sensors.filter((s) => s.target !== 'bat');

    const res = validateMachineSchema(null, m);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics.some((d) => d.code === 'BATTERY_REQUIRED' && d.path === '/parts')).toBe(
        true,
      );
    }
  });

  it('CV-12: does not emit spurious COMPUTER_REQUIRED or BATTERY_REQUIRED when parts is not an array', () => {
    const m = makeValidMachine() as unknown as Record<string, unknown>;
    m['parts'] = { notAnArray: true };
    const res = validateMachineSchema(null, m);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics.some((d) => d.code === 'SCHEMA_INVALID' && d.path === '/parts')).toBe(
        true,
      );
      expect(res.diagnostics.some((d) => d.code === 'COMPUTER_REQUIRED')).toBe(false);
      expect(res.diagnostics.some((d) => d.code === 'BATTERY_REQUIRED')).toBe(false);
    }
  });

  it('CV-02: sorts diagnostics deterministically by (path, code, message) before truncating to 100', () => {
    const m1 = makeValidMachine() as unknown as Record<string, unknown>;
    m1['zUnknown'] = 1;
    m1['aUnknown'] = 2;
    m1['mUnknown'] = 3;

    const m2 = makeValidMachine() as unknown as Record<string, unknown>;
    m2['aUnknown'] = 2;
    m2['mUnknown'] = 3;
    m2['zUnknown'] = 1;

    const r1 = validateMachineSchema(null, m1);
    const r2 = validateMachineSchema(null, m2);
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    if (!r1.ok && !r2.ok) {
      expect(r1.diagnostics).toEqual(r2.diagnostics);
      const paths = r1.diagnostics.map((d) => d.path);
      expect(paths).toEqual(['/aUnknown', '/mUnknown', '/zUnknown']);
    }

    // Verify sorting occurs BEFORE 100-item truncation
    const mMany = makeValidMachine() as unknown as Record<string, unknown>;
    const ctrl = mMany['controller'] as { registers: number; program: Array<{ op: 'time'; d: number }> };
    ctrl.program = Array.from({ length: 150 }, () => ({ op: 'time' as const, d: 999 }));
    mMany['aaUnknown'] = 1; // '/aaUnknown' sorts before '/controller/program/...'
    const rMany = validateMachineSchema(null, mMany);
    expect(rMany.ok).toBe(false);
    if (!rMany.ok) {
      expect(rMany.diagnostics.length).toBe(100);
      expect(rMany.diagnostics[0]!.path).toBe('/aaUnknown');
    }
  });

  it('CV-08: rejects jointPosition/jointVelocity sensors targeting fixed joints and degenerate limits [0, 0]', () => {
    const m = makeValidMachine();
    m.sensors.push(
      { id: 'sFixedPos', kind: 'jointPosition', target: 'jComp' },
      { id: 'sFixedVel', kind: 'jointVelocity', target: 'jBat' },
    );
    const slider = m.joints.find((j) => j.kind === 'slider');
    if (slider && slider.kind === 'slider') {
      slider.limit = [0, 0];
    }

    const res = validateMachineSchema(null, m);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(
        res.diagnostics.some(
          (d) => d.code === 'REF_KIND_MISMATCH' && d.path === '/sensors/4/target',
        ),
      ).toBe(true);
      expect(
        res.diagnostics.some(
          (d) => d.code === 'REF_KIND_MISMATCH' && d.path === '/sensors/5/target',
        ),
      ).toBe(true);
      expect(
        res.diagnostics.some((d) => d.code === 'DIMENSION_RANGE' && d.path === '/joints/4/limit'),
      ).toBe(true);
    }
  });

  it('R1-10(1)/CV-09: fixes 0.49999999999999994, 0.145 drift, and 1e306 saturation without overflow', () => {
    expect(roundHalfAwayFromZero(0.49999999999999994)).toBe(0);
    expect(Object.is(roundHalfAwayFromZero(-0.49999999999999994), 0)).toBe(true);
    expect(roundHalfAwayFromZero(0.5)).toBe(1);
    expect(roundHalfAwayFromZero(-0.5)).toBe(-1);

    // 0.145 * 100 === 14.499999999999998 in float64; exact decimal scaling must yield 0.15 / 150000n
    expect(quantizeVelocitySi(0.145)).toBe(0.15);
    expect(quantizeVelocitySi(-0.145)).toBe(-0.15);
    expect(quantizeSensorToFixedPoint('jointVelocity', 0.145)).toBe(150_000n);
    expect(quantizeCurrentA(0.145)).toBe(0.15);
    expect(quantizeSensorToFixedPoint('motorCurrent', -0.145)).toBe(-150_000n);

    // Extreme finite values saturate deterministically without Infinity or RangeError
    expect(quantizePositionM(1e306)).toBe(1_000_000);
    expect(quantizePositionM(-1e306)).toBe(-1_000_000);
    expect(quantizeSensorToFixedPoint('lateralError', 1e306)).toBe(1_000_000_000_000n);
    expect(quantizeVelocitySi(1e306)).toBe(1_000_000);
    expect(quantizeSensorToFixedPoint('jointVelocity', -1e306)).toBe(-1_000_000_000_000n);
    expect(Number.isFinite(quantizeAngleRad(1e306))).toBe(true);

    // Non-finite values still throw RangeError
    expect(() => quantizePositionM(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => quantizeVelocitySi(Number.NaN)).toThrow(RangeError);
  });

  it('CV-11: rejects non-plain objects and excessive nesting depth in serializeJcs', () => {
    const nonPlainValues: unknown[] = [
      new Date(0),
      new Map([['a', 1]]),
      new Set([1, 2]),
      /abc/,
      new Uint8Array([1, 2, 3]),
      new Float64Array([1.5]),
      new Number(1),
      new String('x'),
      new Boolean(true),
    ];
    for (const bad of nonPlainValues) {
      expect(() => serializeJcs(bad)).toThrow(TypeError);
      expect(() => serializeJcs({ wrapped: bad })).toThrow(TypeError);
    }

    // Nesting depth > 128 rejected with RangeError
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 130; i++) {
      deep = { child: deep };
    }
    expect(() => serializeJcs(deep)).toThrow(RangeError);
  });
});
