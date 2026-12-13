import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalizeQuat } from '@forge-arena/math';
import {
  MAX_JSON_BYTES,
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
  parseBoundedJson,
  validateMachineSchema,
} from '@forge-arena/protocol';
import { validateAndAssembleMachine } from '@forge-arena/assembly';
import {
  ControllerVm,
  DIAG_DIV_ZERO,
  DIAG_MOD_DOMAIN,
  DIAG_SATURATED,
  DIAG_SQRT_DOMAIN,
  TRIG_PERIOD,
  VM_MAX,
  VM_MIN,
  VM_SCALE,
  VmError,
  fixedCos,
  fixedDiv,
  fixedMod,
  fixedMul,
  fixedSin,
  fixedSqrt,
  roundDiv,
  validateControllerProgram,
  verifyTrigTableIntegrity,
  type ControllerProgram,
  type VmInstruction,
} from '@forge-arena/controller-vm';

const REPO_ROOT = process.cwd();

function readFixtureText(name: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, 'fixtures/machines', name), 'utf-8');
}

interface InvalidCaseEntry {
  id: string;
  category: 'CF05' | 'CF06' | 'CF08' | 'CF12';
  description: string;
  inputKind: 'rawText' | 'machine';
  expectedStage: 'parse' | 'schema' | 'assembly' | 'vm' | 'canonicalize';
  expectedCodes: string[];
  rawText?: string;
  machine?: Record<string, unknown>;
}

interface PythonOracleData {
  vm: {
    arithmeticEdgeCases: Record<string, number>;
    trigSamples: Array<{ angle: number; sin: number; cos: number }>;
    referenceRoverSteps: Array<{
      label: string;
      tick: number;
      sensors: Record<string, number>;
      powered: boolean;
      outputs: Record<string, number>;
      brakes: Record<string, number>;
      diagFlags: number;
    }>;
    gait12JointSteps: Array<{
      tick: number;
      outputs: Record<string, number>;
      diagFlags: number;
    }>;
  };
}

function loadPythonOracle(): PythonOracleData {
  return JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'docs/p1/python-p1-reference.json'), 'utf-8'),
  ) as PythonOracleData;
}

describe('CF05: Input Validation, Negative Catalog Rejection & Zero Over-Rejection on Valid Boundaries', () => {
  it('rejects every single case in fixtures/machines/invalid-cases.json with exact expectedStage and expectedCodes', () => {
    const catalog = JSON.parse(readFixtureText('invalid-cases.json')) as {
      cases: InvalidCaseEntry[];
    };
    expect(catalog.cases.length).toBeGreaterThanOrEqual(37);

    for (const c of catalog.cases) {
      expect(
        Array.isArray(c.expectedCodes) && c.expectedCodes.length > 0,
        `Case ${c.id} must define non-empty expectedCodes`,
      ).toBe(true);

      const raw = c.inputKind === 'rawText' ? c.rawText! : JSON.stringify(c.machine);
      const asmRes = validateAndAssembleMachine(raw);
      expect(
        asmRes.ok,
        `Negative case ${c.id} (${c.description}) was unexpectedly accepted by validateAndAssembleMachine`,
      ).toBe(false);
      if (asmRes.ok) continue;

      const asmReportedCodes = new Set<string>();
      for (const err of asmRes.errors) {
        asmReportedCodes.add(err.code);
        const protoCode = err.details?.protocolCode;
        if (typeof protoCode === 'string') {
          asmReportedCodes.add(protoCode);
        }
      }
      for (const expectedCode of c.expectedCodes) {
        expect(
          asmReportedCodes.has(expectedCode),
          `Case ${c.id}: expected code "${expectedCode}" in validateAndAssembleMachine diagnostics, got [${[...asmReportedCodes].join(', ')}]`,
        ).toBe(true);
      }

      const parsed = parseBoundedJson(raw);
      if (c.expectedStage === 'parse') {
        expect(parsed.ok, `Case ${c.id} expected failure at stage "parse"`).toBe(false);
        if (!parsed.ok) {
          const parseCodes = new Set<string>(parsed.diagnostics.map((d) => d.code));
          for (const expectedCode of c.expectedCodes) {
            expect(
              parseCodes.has(expectedCode),
              `Case ${c.id}: expected parse code "${expectedCode}", got [${[...parseCodes].join(', ')}]`,
            ).toBe(true);
          }
        }
        continue;
      }

      expect(parsed.ok, `Case ${c.id} should pass parse stage before failing at "${c.expectedStage}"`).toBe(true);
      if (!parsed.ok) continue;

      const schemaRes = validateMachineSchema(parsed.ast, parsed.value);
      if (c.expectedStage === 'schema') {
        expect(schemaRes.ok, `Case ${c.id} expected failure at stage "schema"`).toBe(false);
        if (!schemaRes.ok) {
          const schemaCodes = new Set<string>(schemaRes.diagnostics.map((d) => d.code));
          for (const expectedCode of c.expectedCodes) {
            expect(
              schemaCodes.has(expectedCode),
              `Case ${c.id}: expected schema code "${expectedCode}", got [${[...schemaCodes].join(', ')}]`,
            ).toBe(true);
          }
        }
        continue;
      }

      if (c.expectedStage === 'vm') {
        // Static VM rules are enforced in schema validation and independently in validateControllerProgram
        expect(schemaRes.ok, `Case ${c.id} expected static VM rejection in schema stage`).toBe(false);
        if (!schemaRes.ok) {
          const schemaCodes = new Set<string>(schemaRes.diagnostics.map((d) => d.code));
          for (const expectedCode of c.expectedCodes) {
            expect(
              schemaCodes.has(expectedCode),
              `Case ${c.id}: expected VM/schema code "${expectedCode}", got [${[...schemaCodes].join(', ')}]`,
            ).toBe(true);
          }
        }
        const m = c.machine as {
          controller: ControllerProgram;
          actuators: Array<{ id: string }>;
          sensors: Array<{ id: string }>;
        };
        expect(
          () =>
            validateControllerProgram(m.controller, {
              actuatorIds: m.actuators.map((a) => a.id),
              sensorIds: m.sensors.map((s) => s.id),
            }),
          `Case ${c.id} expected validateControllerProgram to throw VmError`,
        ).toThrow(VmError);
        continue;
      }

      if (c.expectedStage === 'assembly') {
        expect(
          schemaRes.ok,
          `Case ${c.id} should pass schema stage before failing at "assembly": ${schemaRes.ok ? '' : JSON.stringify(schemaRes.diagnostics)}`,
        ).toBe(true);
        const assemblyCodes = new Set<string>(asmRes.errors.map((e) => e.code));
        for (const expectedCode of c.expectedCodes) {
          expect(
            assemblyCodes.has(expectedCode),
            `Case ${c.id}: expected assembly code "${expectedCode}", got [${[...assemblyCodes].join(', ')}]`,
          ).toBe(true);
        }
        // F-03 regression guard: cf05_over_mass_50kg must fail ONLY with MASS_LIMIT (no OVERLAP/SURFACE_GAP/etc.)
        if (c.id === 'cf05_over_mass_50kg') {
          expect([...assemblyCodes]).toEqual(['MASS_LIMIT']);
        }
      }
    }
  });

  it('accepts all 6 valid boundary/diverse fixtures with zero over-rejection', () => {
    const validNames = [
      'reference-rover.json',
      'walker-4leg.json',
      'transformer-s1.json',
      'gait-12joint-vm.json',
      'max-scale-128.json',
      'boundary-valid.json',
    ];
    for (const name of validNames) {
      const res = validateAndAssembleMachine(readFixtureText(name));
      expect(res.ok, `${name} over-rejected: ${res.ok ? '' : JSON.stringify(res.errors)}`).toBe(
        true,
      );
    }
  });

  it('enforces exact JSON depth (32 vs 33), node count (20,000 vs 20,001), and 512 KiB size boundaries', () => {
    // Depth 32 passes, depth 33 fails
    const depth32 = '['.repeat(MAX_JSON_DEPTH) + ']'.repeat(MAX_JSON_DEPTH);
    const depth33 = '['.repeat(MAX_JSON_DEPTH + 1) + ']'.repeat(MAX_JSON_DEPTH + 1);
    expect(parseBoundedJson(depth32).ok).toBe(true);
    expect(parseBoundedJson(depth33).ok).toBe(false);

    // Node count 20,000 passes (1 root array + 19,999 elements = 20,000), 20,001 fails
    const nodes20k = '[' + Array.from({ length: MAX_JSON_NODES - 1 }, () => '0').join(',') + ']';
    const nodes20k1 = '[' + Array.from({ length: MAX_JSON_NODES }, () => '0').join(',') + ']';
    expect(parseBoundedJson(nodes20k).ok).toBe(true);
    expect(parseBoundedJson(nodes20k1).ok).toBe(false);

    // Byte size > 512 KiB rejected immediately
    const over512k = new Uint8Array(MAX_JSON_BYTES + 1);
    over512k.fill(0x20);
    expect(parseBoundedJson(over512k).ok).toBe(false);
  });
});

describe('CF06: Fixed-Point VM Full Opcodes, 10^24 Intermediates, Trig/Mod/Sqrt, 1024-Instr & 12-Joint Gait', () => {
  it('matches independent Python oracle on BigInt 10^24 intermediates, negative half-away-from-zero rounding, Euclid mod, exact nearest sqrt, and 4096-point trig table', () => {
    const oracle = loadPythonOracle().vm;

    expect(verifyTrigTableIntegrity()).toBe(true);

    // Rounding & 10^24 intermediate
    expect(roundDiv(1n, 2n)).toBe(BigInt(oracle.arithmeticEdgeCases['roundDiv_pos_half']!));
    expect(roundDiv(-1n, 2n)).toBe(BigInt(oracle.arithmeticEdgeCases['roundDiv_neg_half']!));
    expect(roundDiv(-3n, 2n)).toBe(BigInt(oracle.arithmeticEdgeCases['roundDiv_neg_3_2']!));
    expect(roundDiv(1n, -2n)).toBe(BigInt(oracle.arithmeticEdgeCases['roundDiv_neg_denom']!));

    const satMul = fixedMul(VM_MAX, VM_MAX);
    expect(satMul.value).toBe(VM_MAX);
    expect(satMul.saturated).toBe(true);

    const exactMaxMul = fixedMul(1_000_000_000n, 1_000_000_000n);
    expect(exactMaxMul.value).toBe(VM_MAX);
    expect(exactMaxMul.saturated).toBe(false);

    // Euclid mod & domain error
    expect(fixedMod(-1_500_000n, 1_000_000n)).toEqual({
      value: 500_000n,
      saturated: false,
      modDomain: false,
    });
    expect(fixedMod(-2_000_000n, 1_000_000n).value).toBe(0n);
    expect(fixedMod(500_000n, 0n).modDomain).toBe(true);
    expect(fixedMod(500_000n, -1_000_000n).modDomain).toBe(true);

    // Div by zero
    expect(fixedDiv(1_000_000n, 0n)).toEqual({ value: 0n, saturated: false, divZero: true });

    // Exact nearest sqrt & negative domain error
    expect(fixedSqrt(0n).value).toBe(0n);
    expect(fixedSqrt(1_000_000n).value).toBe(1_000_000n);
    expect(fixedSqrt(2_000_000n).value).toBe(1_414_214n);
    expect(fixedSqrt(250_000n).value).toBe(500_000n);
    expect(fixedSqrt(VM_MAX).value).toBe(1_000_000_000n);
    expect(fixedSqrt(-1n)).toEqual({ value: 0n, saturated: false, sqrtDomain: true });

    // Trig interpolation against Python oracle across all 13 test angles
    for (const s of oracle.trigSamples) {
      const ang = BigInt(s.angle);
      expect(fixedSin(ang), `sin(${s.angle})`).toBe(BigInt(s.sin));
      expect(fixedCos(ang), `cos(${s.angle})`).toBe(BigInt(s.cos));
    }
    expect(fixedSin(0n)).toBe(0n);
    expect(fixedCos(0n)).toBe(VM_SCALE);
    expect(fixedSin(TRIG_PERIOD)).toBe(0n);
    expect(fixedCos(TRIG_PERIOD)).toBe(VM_SCALE);
  });

  it('matches Python oracle bit-for-bit on Reference Rover controller across all scenarios (including unpowered)', () => {
    const oracle = loadPythonOracle().vm;
    const rover = JSON.parse(readFixtureText('reference-rover.json')) as {
      controller: ControllerProgram;
      actuators: Array<{ id: string }>;
      sensors: Array<{ id: string }>;
    };

    for (const stepCase of oracle.referenceRoverSteps) {
      const vm = new ControllerVm(rover.controller, {
        actuatorIds: rover.actuators.map((a) => a.id),
        sensorIds: rover.sensors.map((s) => s.id),
      });
      const sensorsBig: Record<string, bigint> = {};
      for (const [k, v] of Object.entries(stepCase.sensors)) {
        sensorsBig[k] = BigInt(v);
      }
      const out = vm.step({
        tick: stepCase.tick,
        powered: stepCase.powered,
        sensors: sensorsBig,
      });

      for (const act of rover.actuators) {
        const expected = BigInt(stepCase.outputs[act.id] ?? 0);
        expect(out.driveOutputs.get(act.id), `${stepCase.label}/${act.id}`).toBe(expected);
      }
      expect(out.lastTickDiagFlags).toBe(stepCase.diagFlags);
    }
  });

  it('matches Python oracle bit-for-bit on 12-joint gait controller across ticks 0..120', () => {
    const oracle = loadPythonOracle().vm;
    const prog: VmInstruction[] = [
      { op: 'time', d: 0 },
      { op: 'const', d: 1, value: 120 },
      { op: 'div', d: 2, a: 0, b: 1 },
      { op: 'const', d: 3, value: 6.283185 },
      { op: 'const', d: 4, value: 1.5 },
      { op: 'mul', d: 5, a: 2, b: 4 },
      { op: 'mul', d: 5, a: 5, b: 3 },
      { op: 'mod', d: 5, a: 5, b: 3 },
      { op: 'const', d: 6, value: 3.141593 },
      { op: 'const', d: 7, value: 0.5 },
      { op: 'const', d: 8, value: 0.35 },
      { op: 'const', d: 9, value: 0 },
      { op: 'const', d: 10, value: 0.25 },
      { op: 'sqrt', d: 11, a: 10 },
    ];
    const actuatorIds: string[] = [];
    for (let leg = 0; leg < 6; leg++) {
      if (leg % 2 === 0) {
        prog.push({ op: 'copy', d: 12, a: 5 });
      } else {
        prog.push({ op: 'add', d: 12, a: 5, b: 6 });
      }
      prog.push({ op: 'sin', d: 13, a: 12 });
      prog.push({ op: 'cos', d: 14, a: 12 });
      prog.push({ op: 'mul', d: 13, a: 13, b: 7 });
      prog.push({ op: 'gt', d: 15, a: 14, b: 9 });
      prog.push({ op: 'mul', d: 14, a: 14, b: 8 });
      prog.push({ op: 'select', d: 14, c: 15, a: 14, b: 9 });
      prog.push({ op: 'output', id: `hip_${leg}`, a: 13 });
      prog.push({ op: 'output', id: `knee_${leg}`, a: 14 });
      actuatorIds.push(`hip_${leg}`, `knee_${leg}`);
    }

    const vm = new ControllerVm({ registers: 16, program: prog }, { actuatorIds });
    for (const s of oracle.gait12JointSteps) {
      const out = vm.step({ tick: s.tick, powered: true, sensors: {} });
      for (const id of actuatorIds) {
        expect(out.driveOutputs.get(id), `tick=${s.tick}/${id}`).toBe(BigInt(s.outputs[id]!));
      }
      expect(out.lastTickDiagFlags).toBe(s.diagFlags);
    }
  });

  it('executes gait-12joint-vm.json (all 21 opcodes) and max-scale-128.json (1024 instructions), verifies state persistence, power-off, diagnostics, and non-finite sensor failure', () => {
    // 1. All-opcode gait-12joint-vm.json
    const gait = JSON.parse(readFixtureText('gait-12joint-vm.json')) as {
      controller: ControllerProgram;
      actuators: Array<{ id: string }>;
      sensors: Array<{ id: string }>;
    };
    const gaitVm = new ControllerVm(gait.controller, {
      actuatorIds: gait.actuators.map((a) => a.id),
      sensorIds: gait.sensors.map((s) => s.id),
    });
    const gOut = gaitVm.step({
      tick: 24,
      powered: true,
      sensors: { sUp: 950_000n, sSoc: 1_000_000n, sPos0: 0n, sVel0: 0n },
    });
    expect(gOut.executed).toBe(true);
    expect(gOut.brakeOutputs.get('actL4')!).toBeGreaterThanOrEqual(0n);
    expect(gOut.brakeOutputs.get('actL4')!).toBeLessThanOrEqual(VM_SCALE);

    // 2. 1024-instruction max-scale-128.json
    const maxScale = JSON.parse(readFixtureText('max-scale-128.json')) as {
      controller: ControllerProgram;
      actuators: Array<{ id: string }>;
      sensors: Array<{ id: string }>;
    };
    expect(maxScale.controller.program.length).toBe(1024);
    const msVm = new ControllerVm(maxScale.controller, {
      actuatorIds: maxScale.actuators.map((a) => a.id),
      sensorIds: maxScale.sensors.map((s) => s.id),
    });
    const msOut = msVm.step({ tick: 4, powered: true, sensors: { sUp: 1_000_000n } });
    expect(msOut.executed).toBe(true);

    // 3. Register persistence across ticks + power-off behavior + diagnostics OR-accumulation
    const persistVm = new ControllerVm(
      {
        registers: 6,
        program: [
          { op: 'const', d: 1, value: 1 },
          { op: 'add', d: 0, a: 0, b: 1 }, // counter in r0 persists across ticks
          { op: 'const', d: 2, value: 0 },
          { op: 'div', d: 3, a: 1, b: 2 }, // triggers DIV_ZERO
          { op: 'mod', d: 3, a: 1, b: 2 }, // triggers MOD_DOMAIN
          { op: 'neg', d: 4, a: 1 },
          { op: 'sqrt', d: 3, a: 4 }, // triggers SQRT_DOMAIN
          { op: 'const', d: 5, value: 1000000 },
          { op: 'add', d: 5, a: 5, b: 1 }, // triggers SATURATED
          { op: 'output', id: 'a0', a: 0 },
        ],
      },
      { actuatorIds: ['a0'], sensorIds: ['s0'] },
    );

    const t1 = persistVm.step({ tick: 0, powered: true, sensors: {} });
    expect(persistVm.registers[0]).toBe(1_000_000n);
    expect(t1.lastTickDiagFlags).toBe(
      DIAG_DIV_ZERO | DIAG_MOD_DOMAIN | DIAG_SQRT_DOMAIN | DIAG_SATURATED,
    );
    expect(t1.driveOutputs.get('a0')).toBe(1_000_000n);

    const t2 = persistVm.step({ tick: 4, powered: true, sensors: {} });
    expect(persistVm.registers[0]).toBe(2_000_000n);
    expect(t2.cumulativeDiagCounts.divZero).toBe(2);

    // Power off: outputs cleared to 0, registers retained
    const tOff = persistVm.step({ tick: 8, powered: false, sensors: {} });
    expect(tOff.executed).toBe(false);
    expect(tOff.driveOutputs.get('a0')).toBe(0n);
    expect(persistVm.registers[0]).toBe(2_000_000n);

    // Non-finite sensor must throw SIM_NUMERICAL_FAILURE
    const sensVm = new ControllerVm(
      { registers: 2, program: [{ op: 'sensor', d: 0, id: 's0' }] },
      { sensorIds: ['s0'] },
    );
    expect(() =>
      sensVm.step({ tick: 0, powered: true, sensors: { s0: Number.NaN } }),
    ).toThrow(VmError);
  });

  it('R1-02 regression: validateAndAssembleMachine -> ControllerVm preserves exact decimal const precision (100000.0000005 -> 100_000_000_001n)', () => {
    const base = JSON.parse(readFixtureText('boundary-valid.json')) as Record<string, unknown>;
    base['controller'] = {
      registers: 2,
      program: [
        { op: 'const', d: 0, value: 0 },
        { op: 'const', d: 1, value: 0 },
      ],
    };
    const rawJson = JSON.stringify(base)
      .replace('{"op":"const","d":0,"value":0}', '{"op":"const","d":0,"value":100000.0000005}')
      .replace('{"op":"const","d":1,"value":0}', '{"op":"const","d":1,"value":-100000.0000005}');

    const assembled = validateAndAssembleMachine(rawJson);
    expect(assembled.ok, assembled.ok ? '' : JSON.stringify(assembled.errors)).toBe(true);
    if (!assembled.ok) return;

    const ctrl = assembled.ir.controller;
    expect(ctrl).toBeDefined();
    if (!ctrl) return;
    expect(ctrl.constRawTokens[0]).toBe('100000.0000005');
    expect(ctrl.constRawTokens[1]).toBe('-100000.0000005');

    const vm = new ControllerVm(ctrl, {
      actuatorIds: assembled.ir.actuators.map((a) => a.actuatorId),
      sensorIds: assembled.ir.sensors.map((s) => s.sensorId),
      constRawTokens: ctrl.constRawTokens,
    });
    const out = vm.step({ tick: 0, powered: true, sensors: { sUp: 1_000_000n } });
    expect(out.executed).toBe(true);
    expect(vm.registers[0]).toBe(100_000_000_001n);
    expect(vm.registers[1]).toBe(-100_000_000_001n);
  });
});

describe('CF08: Hash Invariance, Unicode NFC/NFD, Bidi Rejection & Prototype Safety', () => {
  it('keeps physicsHash identical under array reordering and display name change while varying machineHash', () => {
    const raw = readFixtureText('reference-rover.json');
    const a = validateAndAssembleMachine(raw);
    expect(a.ok).toBe(true);
    if (!a.ok) return;

    const mod = JSON.parse(raw) as {
      name: string;
      parts: unknown[];
      joints: unknown[];
      actuators: unknown[];
      sensors: unknown[];
    };
    mod.name = 'Renamed Reference Rover';
    mod.parts.reverse();
    mod.joints.reverse();
    mod.actuators.reverse();
    mod.sensors.reverse();

    const b = validateAndAssembleMachine(JSON.stringify(mod));
    expect(b.ok).toBe(true);
    if (!b.ok) return;

    expect(b.hashes.physicsHash).toBe(a.hashes.physicsHash);
    expect(b.hashes.machineHash).not.toBe(a.hashes.machineHash);
    expect(b.hashes.rawMachineHash).not.toBe(a.hashes.rawMachineHash);
  });

  it('rejects Bidi overrides, C0/C1 controls, and prototype-polluting IDs while normalizing NFC/NFD', () => {
    const base = JSON.parse(readFixtureText('boundary-valid.json')) as Record<string, unknown>;

    const nfc = { ...base, name: '\u30ac\u30ec\u30fc\u30b8' };
    const nfd = { ...base, name: '\u30ab\u3099\u30ec\u30fc\u30b7\u3099' };
    const rNfc = validateAndAssembleMachine(JSON.stringify(nfc));
    const rNfd = validateAndAssembleMachine(JSON.stringify(nfd));
    expect(rNfc.ok && rNfd.ok).toBe(true);
    if (rNfc.ok && rNfd.ok) {
      expect(rNfc.hashes.machineHash).toBe(rNfd.hashes.machineHash);
      expect(rNfc.hashes.physicsHash).toBe(rNfd.hashes.physicsHash);
    }

    for (const badName of ['Bad\u202eBidi', 'Bad\u2066Isolate', 'Bad\u0000Null', 'Bad\u0085C1']) {
      const rBad = validateAndAssembleMachine(JSON.stringify({ ...base, name: badName }));
      expect(rBad.ok, `Expected rejection for name ${JSON.stringify(badName)}`).toBe(false);
    }

    for (const protoId of ['__proto__', 'constructor', 'prototype']) {
      const m = structuredClone(base) as { root: string; parts: Array<{ id: string }> };
      m.root = protoId;
      m.parts[0]!.id = protoId;
      const rProto = validateAndAssembleMachine(JSON.stringify(m));
      expect(rProto.ok, `Expected rejection for ID ${protoId}`).toBe(false);
    }
  });
});

describe('CF12: Quaternion Sign Canonicalization (q/-q), w=0 Neighborhood, -0 & Quantization Boundaries', () => {
  it('canonicalizes q and -q, w=0 neighborhood, and -0 identically and enforces 1e-12 grid', () => {
    expect(canonicalizeQuat([0.5, -0.5, 0.5, 0.5])).toEqual(
      canonicalizeQuat([-0.5, 0.5, -0.5, -0.5]),
    );

    // w near 0 within 1e-12 snaps to 0, then first non-zero in (w, x, y, z) becomes positive
    const qNear0 = canonicalizeQuat([-0, -1, 0, -5e-13]);
    expect(qNear0).toEqual([0, 1, 0, 0]);
    expect(Object.is(qNear0[0], -0)).toBe(false);

    // Identical physicsHash & machineHash when flipping q -> -q and injecting -0 on a full machine
    const raw = readFixtureText('reference-rover.json');
    const r0 = validateAndAssembleMachine(raw);
    const mod = JSON.parse(raw) as { parts: Array<{ pose: { q: number[] } }> };
    for (const p of mod.parts) {
      p.pose.q = p.pose.q.map((c) => -c);
    }
    const r1 = validateAndAssembleMachine(JSON.stringify(mod).replace(/\[0,0,0\]/g, '[-0,-0,-0]'));
    expect(r0.ok && r1.ok).toBe(true);
    if (r0.ok && r1.ok) {
      expect(r1.hashes.machineHash).toBe(r0.hashes.machineHash);
      expect(r1.hashes.physicsHash).toBe(r0.hashes.physicsHash);
    }

    // Norm drift > 1e-5 rejected
    expect(() => canonicalizeQuat([0, 0, 0, 1.00002])).toThrow();
    expect(() => canonicalizeQuat([0, 0, 0, Number.NaN])).toThrow();
  });
});
