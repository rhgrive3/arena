import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { deterministicHypot, canonicalVmConstant, computeMachineHashes, normalizeMachine, parseBoundedJson, validateMachineSchema } from '@forge-arena/protocol';
import { ControllerVm, parseDecimalToFixed, computeVmStateDigest, encodeVmStateSection, decodeVmStateSection, VM_MAX } from '@forge-arena/controller-vm';
import { handleValidateRequest, MAX_VM_PROBE_TICKS, validateAndProbeVm } from '../../apps/web-worker/src/p1-validate-handler';
import { PROTOCOL_VERSION } from '../../apps/web-worker/src/protocol';

const reference = readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../fixtures/machines/reference-rover.json'), 'utf8');
function normalized(rawConst: string) {
  const source = JSON.stringify({ ...JSON.parse(reference), controller: { registers: 1, program: [{ op: 'const', d: 0, value: 0.5 }] } }).replace('"value":0.5', `"value":${rawConst}`);
  const parsed = parseBoundedJson(source);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
  const validated = validateMachineSchema(parsed.ast, parsed.value);
  if (!validated.ok) throw new Error(JSON.stringify(validated.diagnostics));
  const n = normalizeMachine(validated.machine, validated.constRawTokens);
  const hashes = computeMachineHashes(parsed.rawBytes, n);
  const original = new ControllerVm(validated.machine.controller, { constRawTokens: validated.constRawTokens });
  const canonical = new ControllerVm(n.controller);
  for (const vm of [original, canonical]) vm.step({ tick: 0, powered: true, sensors: {} });
  expect(computeVmStateDigest(original)).toBe(computeVmStateDigest(canonical));
  return { hashes, digest: computeVmStateDigest(canonical) };
}
describe('Independent review regressions', () => {
  it('separates exact decimal boundary values lost by Float64 and preserves saturation diagnostics', () => {
    for (const [a,b] of [['0.0000004999999999999999999999','0.0000005'], ['-0.0000004999999999999999999999','-0.0000005'], ['1000000.0000004999999999999999999','1000000.0000005'], ['-1000000.0000004999999999999999999','-1000000.0000005']]) {
      const x = normalized(a!), y = normalized(b!);
      expect(x.hashes.physicsHash).not.toBe(y.hashes.physicsHash);
      expect(x.hashes.machineHash).not.toBe(y.hashes.machineHash);
      expect(x.digest).not.toBe(y.digest);
    }
    expect(normalized('0.5000').hashes.physicsHash).toBe(normalized('5e-1').hashes.physicsHash);
    expect(normalized('1000001').hashes.physicsHash).toBe(normalized('1e100').hashes.physicsHash);
  });
  it('canonical representatives round trip exact fixed value AND saturation flag', () => {
    for (const token of ['0','-0','1e-100','1e100','-1e100','0.0000005','-0.0000005','999999.999999','1000000','1000000.0000005','-1000000.0000005']) {
      expect(parseDecimalToFixed(String(canonicalVmConstant(token)))).toEqual(parseDecimalToFixed(token));
    }
  });
  it('rejects malformed snapshots consistently and preserves valid u32 boundary states', () => {
    const vm = new ControllerVm({ registers: 1, program: [{ op: 'const', d: 0, value: 1 }] }, { actuatorIds: ['a'] });
    const valid = vm.snapshot();
    const before = computeVmStateDigest(vm);
    for (const invalid of [
      { ...valid, lastTickDiagFlags: 2 ** 32 },
      { ...valid, cumulativeDiagCounts: { ...valid.cumulativeDiagCounts, saturated: 2 ** 32 } },
      { ...valid, registers: new BigInt64Array([VM_MAX + 1n]) },
      { ...valid, driveOutputs: [['a', 1000001n]] as const },
      { ...valid, brakeOutputs: [] },
      { ...valid, driveOutputs: [['a', 0n], ['a', 0n]] as const },
    ]) {
      expect(() => vm.restore(invalid)).toThrow();
      expect(() => encodeVmStateSection(invalid)).toThrow();
      expect(computeVmStateDigest(vm)).toBe(before);
    }
    const boundary = { ...valid, cumulativeDiagCounts: { ...valid.cumulativeDiagCounts, saturated: 0xffff_ffff } };
    vm.restore(boundary);
    expect(decodeVmStateSection(encodeVmStateSection(vm)).cumulativeDiagCounts.saturated).toBe(0xffff_ffff);
    expect(() => vm.step({ tick: 0, powered: true, sensors: {} })).not.toThrow();
    expect(vm.cumulativeDiagCounts.saturated).toBe(0xffff_ffff);
    const overflow = new ControllerVm({ registers: 1, program: [{ op: 'const', d: 0, value: '1e100' }] });
    const initial = overflow.snapshot();
    overflow.restore({ ...initial, cumulativeDiagCounts: { ...initial.cumulativeDiagCounts, saturated: 0xffff_ffff } });
    const boundaryDigest = computeVmStateDigest(overflow);
    expect(() => overflow.step({ tick: 0, powered: true, sensors: {} })).toThrow();
    expect(computeVmStateDigest(overflow)).toBe(boundaryDigest);
  });
  it('rejects invalid probe lengths before assembly and allocation, including direct helper calls', () => {
    const msg = { type: 'validate' as const, protocolVersion: PROTOCOL_VERSION, workerEpoch: 1, runId: 'review', machineJson: reference };
    for (const ticks of [0, -1, 0.5, NaN, Infinity, MAX_VM_PROBE_TICKS + 1]) {
      const a = handleValidateRequest({ ...msg, probeVmTicks: ticks });
      expect(a.valid).toBe(false);
      expect(a.diagnostics[0]?.path).toBe('/probeVmTicks');
      expect(validateAndProbeVm(msg, { ticks }).vmProbe).toBeNull();
    }
    expect(validateAndProbeVm(msg, { ticks: 1 }).vmProbe?.executedTicks).toBe(1);
  });
});


describe('Fixed-order geometry length', () => {
  it('uses one arithmetic order and keeps scale boundaries finite', () => {
    expect(deterministicHypot(3, 4)).toBe(5);
    expect(deterministicHypot(0, -0, 0)).toBe(0);
    expect(Math.abs(deterministicHypot(1e308, 1e308) / 1e308 - Math.SQRT2)).toBeLessThanOrEqual(2 * Number.EPSILON);
    expect(deterministicHypot(1e-300, 0)).toBe(1e-300);
    expect(Number.isNaN(deterministicHypot(NaN, 0))).toBe(true);
    expect(Number.isNaN(deterministicHypot(0, Infinity))).toBe(true);
    let seed = 1729;
    for (let i = 0; i < 2000; i++) {
      const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2**32 * 4 - 2; };
      const x = next(), y = next(), z = next();
      const expected = Math.hypot(x, y, z);
      expect(Math.abs(deterministicHypot(x, y, z) - expected)).toBeLessThanOrEqual(4 * Number.EPSILON * Math.max(expected, 1));
    }
  });
  it('rejects oversized register snapshots before encoding', () => {
    const vm = new ControllerVm({ registers: 1, program: [{ op: 'const', d: 0, value: 1 }] });
    expect(() => encodeVmStateSection({ ...vm.snapshot(), registers: new BigInt64Array(129) })).toThrow();
  });
});
