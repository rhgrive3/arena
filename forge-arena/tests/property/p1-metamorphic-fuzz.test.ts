import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateAndAssembleMachine } from '@forge-arena/assembly';
import { createCoursePrng, parseBoundedJson } from '@forge-arena/protocol';

const REPO_ROOT = process.cwd();

const VALID_FIXTURES = [
  'reference-rover.json',
  'walker-4leg.json',
  'transformer-s1.json',
  'gait-12joint-vm.json',
  'max-scale-128.json',
  'boundary-valid.json',
] as const;

function readFixtureText(name: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, 'fixtures/machines', name), 'utf-8');
}

function deterministicShuffle<T>(arr: readonly T[], rng: ReturnType<typeof createCoursePrng>): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.nextInt(0, i);
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

describe('P1 Metamorphic & Deterministic Fuzz Properties', () => {
  it('all 6 valid P1 fixtures assemble cleanly with zero errors', () => {
    for (const fname of VALID_FIXTURES) {
      const res = validateAndAssembleMachine(readFixtureText(fname));
      expect(res.ok, `${fname} failed: ${res.ok ? '' : JSON.stringify(res.errors)}`).toBe(true);
    }
  });

  it('metamorphic: array shuffling, display name changes, q -> -q sign flips, and -0 injection preserve physicsHash and assembled metrics across all 6 valid fixtures', () => {
    const rng = createCoursePrng(0x5eed1234);

    for (const fname of VALID_FIXTURES) {
      const raw = readFixtureText(fname);
      const baseline = validateAndAssembleMachine(raw);
      expect(baseline.ok, `${fname} baseline failed`).toBe(true);
      if (!baseline.ok) continue;

      const parsed = JSON.parse(raw) as Record<string, unknown>;

      for (let trial = 0; trial < 5; trial++) {
        const mutated = structuredClone(parsed) as {
          name: string;
          parts: Array<{ pose: { p: number[]; q: number[] }; [k: string]: unknown }>;
          joints: unknown[];
          actuators: unknown[];
          sensors: unknown[];
        };

        // 1. Shuffle parts, joints, actuators, sensors
        mutated.parts = deterministicShuffle(mutated.parts, rng);
        mutated.joints = deterministicShuffle(mutated.joints, rng);
        mutated.actuators = deterministicShuffle(mutated.actuators, rng);
        mutated.sensors = deterministicShuffle(mutated.sensors, rng);

        // 2. Flip quaternion signs q -> -q on random subset of parts
        for (const p of mutated.parts) {
          if (rng.nextInt(0, 1) === 1) {
            p.pose.q = p.pose.q.map((c) => -c);
          }
        }

        // 3. Change display name
        mutated.name = `Metamorphic Variant ${fname} #${trial}`;

        // 4. Inject -0 into JSON text for zero coordinates
        let jsonText = JSON.stringify(mutated);
        if (trial % 2 === 0) {
          jsonText = jsonText.replace(/\[0,0,0\]/g, '[-0,-0,-0]');
        }

        const res = validateAndAssembleMachine(jsonText);
        expect(res.ok, `${fname} trial ${trial}: ${res.ok ? '' : JSON.stringify(res.errors)}`).toBe(
          true,
        );
        if (!res.ok) continue;

        // physicsHash MUST be bit-for-bit identical
        expect(res.hashes.physicsHash).toBe(baseline.hashes.physicsHash);
        // machineHash MUST differ because display name changed
        expect(res.hashes.machineHash).not.toBe(baseline.hashes.machineHash);
        // Metrics and rigid body properties MUST match
        expect(res.ir.metrics.totalMassKg).toBeCloseTo(baseline.ir.metrics.totalMassKg, 12);
        expect(res.ir.metrics.totalCostCr).toBe(baseline.ir.metrics.totalCostCr);
        expect(res.ir.bodies.length).toBe(baseline.ir.bodies.length);
        for (let b = 0; b < baseline.ir.bodies.length; b++) {
          expect(res.ir.bodies[b]!.bodyId).toBe(baseline.ir.bodies[b]!.bodyId);
          expect(res.ir.bodies[b]!.massKg).toBeCloseTo(baseline.ir.bodies[b]!.massKg, 12);
          expect(res.ir.bodies[b]!.principalInertia).toEqual(baseline.ir.bodies[b]!.principalInertia);
        }
      }
    }
  });

  it('metamorphic: Unicode NFC vs NFD equivalent display names produce identical machineHash and physicsHash', () => {
    const raw = readFixtureText('reference-rover.json');
    const objNfc = JSON.parse(raw) as { name: string };
    const objNfd = JSON.parse(raw) as { name: string };
    objNfc.name = 'Caf\u00e9 Rover'; // NFC é
    objNfd.name = 'Cafe\u0301 Rover'; // NFD e + combining acute

    const r1 = validateAndAssembleMachine(JSON.stringify(objNfc));
    const r2 = validateAndAssembleMachine(JSON.stringify(objNfd));
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    expect(r1.hashes.machineHash).toBe(r2.hashes.machineHash);
    expect(r1.hashes.physicsHash).toBe(r2.hashes.physicsHash);
  });

  it('deterministic fuzz: bounded JSON parser never crashes on 150 adversarial byte/string mutations', () => {
    const rng = createCoursePrng(0xdeadbeef);
    const seedTexts = [
      readFixtureText('boundary-valid.json'),
      '{"a":1,"b":[true,false,null,"hello\\u0020world"]}',
      '{"x":1e-99,"y":-0.000001}',
    ];
    const adversarialTokens = [
      '\\uD800',
      '\\uDFFF',
      '{"k":1,"k":2}',
      '1e101',
      '1.' + '0'.repeat(70),
      '['.repeat(40) + ']'.repeat(40),
      '\uFEFF{}',
      '\x00',
      'NaN',
      'Infinity',
      '__proto__',
    ];

    for (let i = 0; i < 150; i++) {
      let sample: string;
      if (i < adversarialTokens.length) {
        sample = adversarialTokens[i]!;
      } else {
        const base = seedTexts[rng.nextInt(0, seedTexts.length - 1)]!;
        const op = rng.nextInt(0, 4);
        const pos = rng.nextInt(0, Math.max(0, base.length - 1));
        if (op === 0) {
          // Truncate
          sample = base.slice(0, pos);
        } else if (op === 1) {
          // Splice adversarial token
          const tok = adversarialTokens[rng.nextInt(0, adversarialTokens.length - 1)]!;
          sample = base.slice(0, pos) + tok + base.slice(pos);
        } else if (op === 2) {
          // Delete slice
          const end = Math.min(base.length, pos + rng.nextInt(1, 20));
          sample = base.slice(0, pos) + base.slice(end);
        } else if (op === 3) {
          // Random ASCII mutation
          const ch = String.fromCharCode(rng.nextInt(0, 127));
          sample = base.slice(0, pos) + ch + base.slice(pos + 1);
        } else {
          // Invalid UTF-8 bytes check
          const badBytes = new Uint8Array([0xff, 0xfe, 0x80, 0xc0, 0xaf]);
          const resBytes = parseBoundedJson(badBytes);
          expect(resBytes.ok).toBe(false);
          continue;
        }
      }

      const res = parseBoundedJson(sample);
      expect(typeof res.ok).toBe('boolean');
      if (!res.ok) {
        expect(res.diagnostics.length).toBeGreaterThan(0);
      }
    }
  });

  it('deterministic fuzz: validateAndAssembleMachine never throws uncaught exceptions on 120 structural mutations', () => {
    const rng = createCoursePrng(0x1337c0de);
    const baseRover = JSON.parse(readFixtureText('reference-rover.json')) as Record<string, unknown>;
    const baseBoundary = JSON.parse(readFixtureText('boundary-valid.json')) as Record<string, unknown>;
    const bases = [baseRover, baseBoundary];
    const nastyIds = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', '', '123bad', 'a'.repeat(40)];

    for (let i = 0; i < 120; i++) {
      const m = structuredClone(bases[rng.nextInt(0, bases.length - 1)]!) as Record<string, unknown>;
      const mutation = rng.nextInt(0, 11);

      switch (mutation) {
        case 0: {
          // Corrupt top-level key
          const keys = Object.keys(m);
          delete m[keys[rng.nextInt(0, keys.length - 1)]!];
          break;
        }
        case 1: {
          // Inject unknown top-level key
          m[`fuzzKey_${i}`] = rng.nextInt(0, 100);
          break;
        }
        case 2: {
          // Corrupt a part pose coordinate
          const parts = m['parts'] as Array<{ pose: { p: unknown[]; q: unknown[] } }>;
          const p = parts[rng.nextInt(0, parts.length - 1)]!;
          const badVals = [1e308, -1e308, 999, -999, 'bad', null, 0];
          p.pose.p[rng.nextInt(0, 2)] = badVals[rng.nextInt(0, badVals.length - 1)];
          break;
        }
        case 3: {
          // Corrupt quaternion
          const parts = m['parts'] as Array<{ pose: { q: number[] } }>;
          const p = parts[rng.nextInt(0, parts.length - 1)]!;
          p.pose.q = [
            (rng.nextInt(0, 200) - 100) / 50,
            (rng.nextInt(0, 200) - 100) / 50,
            (rng.nextInt(0, 200) - 100) / 50,
            (rng.nextInt(0, 200) - 100) / 50,
          ];
          break;
        }
        case 4: {
          // Nasty ID injection
          const parts = m['parts'] as Array<{ id: string }>;
          parts[0]!.id = nastyIds[rng.nextInt(0, nastyIds.length - 1)]!;
          break;
        }
        case 5: {
          // Corrupt joint references
          const joints = m['joints'] as Array<{ a: string; b: string }>;
          if (joints.length > 0) {
            joints[rng.nextInt(0, joints.length - 1)]!.b = nastyIds[rng.nextInt(0, nastyIds.length - 1)]!;
          }
          break;
        }
        case 6: {
          // Duplicate a part
          const parts = m['parts'] as unknown[];
          parts.push(structuredClone(parts[0]));
          break;
        }
        case 7: {
          // Corrupt controller program
          const ctrl = m['controller'] as { registers: unknown; program: unknown[] };
          ctrl.registers = rng.nextInt(-5, 200);
          ctrl.program.push({ op: 'div', d: rng.nextInt(-1, 150), a: 0, b: 0 });
          break;
        }
        case 8: {
          // Remove random joint (causes disconnection)
          const joints = m['joints'] as unknown[];
          if (joints.length > 0) {
            joints.splice(rng.nextInt(0, joints.length - 1), 1);
          }
          break;
        }
        case 9: {
          // Inject Bidi / control char into name
          const badChars = ['\u202e', '\u200e', '\u0000', '\u001f', '\u007f'];
          m['name'] = `Fuzz${badChars[rng.nextInt(0, badChars.length - 1)]}Name`;
          break;
        }
        case 10: {
          // Corrupt box size
          const parts = m['parts'] as Array<{ kind: string; size?: number[] }>;
          const box = parts.find((p) => p.kind === 'box');
          if (box && box.size) {
            box.size = [0.001, 5.0, -0.1];
          }
          break;
        }
        case 11: {
          // Empty parts array
          m['parts'] = [];
          break;
        }
      }

      const res = validateAndAssembleMachine(JSON.stringify(m));
      expect(typeof res.ok).toBe('boolean');
      if (!res.ok) {
        expect(res.errors.length).toBeGreaterThan(0);
        expect(res.errors.length).toBeLessThanOrEqual(100);
      }
    }
  });
});
