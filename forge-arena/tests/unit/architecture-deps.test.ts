import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

function sha256File(filePath: string): { sha256: string; byteSize: number } {
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { sha256, byteSize: buf.byteLength };
}

function readJson<T = Record<string, unknown>>(relPath: string): T {
  const fullPath = path.join(REPO_ROOT, relPath);
  return JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as T;
}

function collectSourceFiles(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const results: string[] = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      results.push(...collectSourceFiles(full));
    } else if (/\.(?:ts|tsx|mts|js|mjs|cjs)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Strip single-line and block comments so comment text mentioning forbidden APIs
 * does not trigger false positives, while keeping actual code and import paths intact.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

interface ForbiddenViolation {
  file: string;
  rule: string;
  match: string;
}

interface ForbiddenRule {
  rule: string;
  regex: RegExp;
}

const CORE_FORBIDDEN_PATTERNS: ForbiddenRule[] = [
  { rule: 'DOM global (window)', regex: /\bwindow\b/g },
  { rule: 'DOM global (document)', regex: /\bdocument\b/g },
  {
    rule: 'Three.js import',
    regex:
      /(?:from\s+['"]three(?:\/[^'"]*)?['"]|import\s*\(\s*['"]three(?:\/[^'"]*)?['"]\s*\)|require\s*\(\s*['"]three(?:\/[^'"]*)?['"]\s*\))/g,
  },
  {
    rule: 'Node builtin import (node:*)',
    regex:
      /(?:from\s+['"]node:[^'"]+['"]|import\s*\(\s*['"]node:[^'"]+['"]\s*\)|require\s*\(\s*['"]node:[^'"]+['"]\s*\))/g,
  },
  { rule: 'Wall-clock (Date.now)', regex: /\bDate\s*\.\s*now\b/g },
  { rule: 'Wall-clock (performance.now)', regex: /\bperformance\s*\.\s*now\b/g },
];

// packages/physics-probes is shared with the browser Web Worker and performs
// latency benchmarking (Section 6.1 permits wall-clock solely for performance measurement).
// DOM, Three.js, node:*, and Date.now remain strictly forbidden.
const PROBE_FORBIDDEN_PATTERNS: ForbiddenRule[] = CORE_FORBIDDEN_PATTERNS.filter(
  (r) => r.rule !== 'Wall-clock (performance.now)',
);

function scanSourceForForbiddenApis(
  filePath: string,
  rawCode: string,
  patterns: ForbiddenRule[] = CORE_FORBIDDEN_PATTERNS,
): ForbiddenViolation[] {
  const code = stripComments(rawCode);
  const violations: ForbiddenViolation[] = [];
  for (const { rule, regex } of patterns) {
    regex.lastIndex = 0;
    const match = regex.exec(code);
    if (match) {
      violations.push({
        file: path.relative(REPO_ROOT, filePath),
        rule,
        match: match[0],
      });
    }
  }
  return violations;
}

describe('P0 Architecture & Dependency Integrity', () => {
  const wasmRelPath = 'node_modules/@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm';
  const wasmFullPath = path.join(REPO_ROOT, wasmRelPath);
  const expectedWasmSha256 = '4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551';

  it('verifies deps.lock.json matches the actual rapier_wasm3d_bg.wasm SHA-256 and byte size', () => {
    expect(fs.existsSync(wasmFullPath)).toBe(true);
    const actual = sha256File(wasmFullPath);
    expect(actual.sha256).toBe(expectedWasmSha256);

    const depsLock = readJson<{
      physicsEngine: {
        package: string;
        version: string;
        license: string;
        wasm: {
          relativePath: string;
          byteSize: number;
          sha256: string;
          simdAudit: {
            relaxedSimdInstructions: number;
            standardSimdInstructions: number;
            atomicInstructions: number;
            relaxedSimdAbsentVerified: boolean;
          };
        };
      };
      packages: Array<{ name: string; version: string; resolved: string; integrity: string }>;
    }>('docs/p0/deps.lock.json');

    expect(depsLock.physicsEngine.package).toBe('@dimforge/rapier3d-deterministic');
    expect(depsLock.physicsEngine.version).toBe('0.21.0');
    expect(depsLock.physicsEngine.license).toBe('Apache-2.0');
    expect(depsLock.physicsEngine.wasm.relativePath).toBe(wasmRelPath);
    expect(depsLock.physicsEngine.wasm.sha256).toBe(actual.sha256);
    expect(depsLock.physicsEngine.wasm.byteSize).toBe(actual.byteSize);
    expect(depsLock.physicsEngine.wasm.simdAudit.relaxedSimdInstructions).toBe(0);
    expect(depsLock.physicsEngine.wasm.simdAudit.atomicInstructions).toBe(0);
    expect(depsLock.physicsEngine.wasm.simdAudit.relaxedSimdAbsentVerified).toBe(true);

    expect(depsLock.packages.length).toBeGreaterThan(0);
    for (const pkg of depsLock.packages) {
      expect(pkg.version).toBeTruthy();
      expect(pkg.resolved).toMatch(/^https:\/\//);
      expect(pkg.integrity).toMatch(/^sha(256|384|512)-/);
    }
  });

  it('verifies docs/p0/sbom.json is valid CycloneDX 1.5 and matches deps.lock.json', () => {
    const depsLock = readJson<{ packages: unknown[] }>('docs/p0/deps.lock.json');
    const sbom = readJson<{
      bomFormat: string;
      specVersion: string;
      components: Array<{
        name: string;
        version: string;
        properties?: Array<{ name: string; value: string }>;
      }>;
    }>('docs/p0/sbom.json');

    expect(sbom.bomFormat).toBe('CycloneDX');
    expect(sbom.specVersion).toBe('1.5');
    expect(sbom.components.length).toBe(depsLock.packages.length);

    const rapierComp = sbom.components.find((c) => c.name === '@dimforge/rapier3d-deterministic');
    expect(rapierComp).toBeDefined();
    expect(rapierComp?.version).toBe('0.21.0');

    const props = new Map((rapierComp?.properties ?? []).map((p) => [p.name, p.value]));
    expect(props.get('forge:wasm_sha256')).toBe(expectedWasmSha256);
    expect(props.get('forge:wasm_relaxed_simd_absent_verified')).toBe('true');
  });

  it('verifies rulesets/p0-physics-config.json matches v1.3 sections 2.1, 6.1, and 6.3', () => {
    const actualWasm = sha256File(wasmFullPath);
    const cfg = readJson<{
      engine: {
        package: string;
        version: string;
        license: string;
        wasmByteSize: number;
        wasmSha256: string;
        relaxedSimdAllowed: boolean;
        relaxedSimdVerifiedAbsent: boolean;
      };
      timing: {
        outerHz: number;
        dtNumerator: number;
        dtDenominator: number;
        outerDt: number;
        internalSubsteps: number;
        substepDtNumerator: number;
        substepDtDenominator: number;
        substepDt: number;
        controlHz: number;
        controlEveryOuterTicks: number;
        snapshotHz: number;
        telemetryHz: number;
        settlingTicks: number;
      };
      world: {
        gravity: [number, number, number];
      };
      solver: {
        numSolverIterations: number;
        numInternalPgsIterations: number;
        maxCcdSubsteps: number;
        contactNaturalFrequency: number;
        contactErp: number;
        contactErpNote: string;
      };
      contact: {
        restitution: number;
        restitutionMaxAllowed: number;
        frictionCombineRule: string;
        restitutionCombineRule: string;
        colliderDensityForExplicitMass: number;
      };
      trimesh: {
        trimeshFlags: string[];
        trimeshFlagsBitmask: number;
      };
      materialFrictionTable: Record<string, { mu: number; colliderFriction: number }>;
    }>('rulesets/p0-physics-config.json');

    expect(cfg.engine.package).toBe('@dimforge/rapier3d-deterministic');
    expect(cfg.engine.version).toBe('0.21.0');
    expect(cfg.engine.license).toBe('Apache-2.0');
    expect(cfg.engine.wasmSha256).toBe(actualWasm.sha256);
    expect(cfg.engine.wasmByteSize).toBe(actualWasm.byteSize);
    expect(cfg.engine.relaxedSimdAllowed).toBe(false);
    expect(cfg.engine.relaxedSimdVerifiedAbsent).toBe(true);

    expect(cfg.timing.outerHz).toBe(120);
    expect(cfg.timing.dtNumerator).toBe(1);
    expect(cfg.timing.dtDenominator).toBe(120);
    expect(cfg.timing.outerDt).toBeCloseTo(1 / 120, 15);
    expect(cfg.timing.internalSubsteps).toBe(2);
    expect(cfg.timing.substepDtNumerator).toBe(1);
    expect(cfg.timing.substepDtDenominator).toBe(240);
    expect(cfg.timing.substepDt).toBeCloseTo(1 / 240, 15);
    expect(cfg.timing.outerDt / cfg.timing.internalSubsteps).toBeCloseTo(cfg.timing.substepDt, 15);
    expect(cfg.timing.controlHz).toBe(30);
    expect(cfg.timing.controlEveryOuterTicks).toBe(4);
    expect(cfg.timing.snapshotHz).toBe(30);
    expect(cfg.timing.telemetryHz).toBe(10);
    expect(cfg.timing.settlingTicks).toBe(360);

    expect(cfg.world.gravity).toEqual([0, -9.80665, 0]);
    expect(cfg.solver.numSolverIterations).toBe(8);
    expect(cfg.solver.numInternalPgsIterations).toBe(1);
    expect(cfg.solver.maxCcdSubsteps).toBe(2);
    expect(cfg.solver.contactNaturalFrequency).toBe(30);
    expect(cfg.solver.contactErp).toBeCloseTo(0.037786055356264114, 15);
    expect(cfg.solver.contactErpNote).toContain('TGS-Soft');

    expect(cfg.contact.restitution).toBe(0.05);
    expect(cfg.contact.restitution).toBeLessThanOrEqual(cfg.contact.restitutionMaxAllowed);
    expect(cfg.contact.frictionCombineRule).toBe('Multiply');
    expect(['Average', 'Min', 'Max', 'Multiply']).toContain(cfg.contact.restitutionCombineRule);
    expect(cfg.contact.colliderDensityForExplicitMass).toBe(0);
    expect(cfg.trimesh.trimeshFlags).toContain('FIX_INTERNAL_EDGES');
    expect(cfg.trimesh.trimeshFlagsBitmask).toBe(144);

    const expectedMu: Record<string, number> = {
      rubber: 0.95,
      metal: 0.35,
      polymer: 0.3,
      asphalt: 0.85,
      gravel: 0.55,
      wet: 0.35,
      rock: 0.75,
    };
    expect(Object.keys(cfg.materialFrictionTable).sort()).toEqual(Object.keys(expectedMu).sort());
    for (const [mat, mu] of Object.entries(expectedMu)) {
      const entry = cfg.materialFrictionTable[mat];
      expect(entry).toBeDefined();
      if (!entry) continue;
      expect(entry.mu).toBe(mu);
      expect(entry.colliderFriction).toBeCloseTo(Math.sqrt(mu), 15);
    }
  });

  it('ensures packages/math, packages/physics-rapier, and packages/physics-probes/src have zero forbidden dependencies', () => {
    const coreTargets = [
      path.join(REPO_ROOT, 'packages/math/src'),
      path.join(REPO_ROOT, 'packages/physics-rapier/src'),
    ];
    const probeTarget = path.join(REPO_ROOT, 'packages/physics-probes/src');

    const violations: ForbiddenViolation[] = [];
    for (const dir of coreTargets) {
      expect(fs.existsSync(dir)).toBe(true);
      for (const file of collectSourceFiles(dir)) {
        const content = fs.readFileSync(file, 'utf-8');
        violations.push(...scanSourceForForbiddenApis(file, content, CORE_FORBIDDEN_PATTERNS));
      }
    }

    expect(fs.existsSync(probeTarget)).toBe(true);
    for (const file of collectSourceFiles(probeTarget)) {
      const content = fs.readFileSync(file, 'utf-8');
      violations.push(...scanSourceForForbiddenApis(file, content, PROBE_FORBIDDEN_PATTERNS));
    }

    expect(violations).toEqual([]);

    const mathPkg = readJson<{ dependencies?: Record<string, string> }>('packages/math/package.json');
    const rapierPkg = readJson<{ dependencies?: Record<string, string> }>('packages/physics-rapier/package.json');
    const probesPkg = readJson<{ dependencies?: Record<string, string> }>('packages/physics-probes/package.json');

    const mathDeps = Object.keys(mathPkg.dependencies ?? {});
    const rapierDeps = Object.keys(rapierPkg.dependencies ?? {});
    const probesDeps = Object.keys(probesPkg.dependencies ?? {});

    expect(mathDeps).not.toContain('three');
    expect(mathDeps).not.toContain('@forge-arena/physics-rapier');
    expect(mathDeps).not.toContain('@forge-arena/physics-probes');
    expect(mathDeps).not.toContain('@forge-arena/web-worker');
    expect(rapierDeps).not.toContain('three');
    expect(rapierDeps).not.toContain('@forge-arena/physics-probes');
    expect(rapierDeps).not.toContain('@forge-arena/web-worker');
    expect(probesDeps).not.toContain('three');
    expect(probesDeps).not.toContain('@forge-arena/web-worker');
  });

  it('self-tests that the forbidden-dependency scanner catches DOM, Three.js, node:*, and wall-clock usage', () => {
    const sampleBadCode = `
      // comment mentioning window and Date.now should be ignored
      import * as THREE from 'three';
      import fs from 'node:fs';
      export function bad() {
        return [window.innerWidth, document.body, Date.now(), performance.now(), THREE, fs];
      }
    `;
    const found = scanSourceForForbiddenApis('virtual/bad.ts', sampleBadCode, CORE_FORBIDDEN_PATTERNS);
    const rules = found.map((v) => v.rule);
    expect(rules).toContain('DOM global (window)');
    expect(rules).toContain('DOM global (document)');
    expect(rules).toContain('Three.js import');
    expect(rules).toContain('Node builtin import (node:*)');
    expect(rules).toContain('Wall-clock (Date.now)');
    expect(rules).toContain('Wall-clock (performance.now)');
  });

  it('verifies architecture documentation and ADR 0001 exist and are non-empty', () => {
    const archPath = path.join(REPO_ROOT, 'docs/p0/architecture.md');
    const adrPath = path.join(REPO_ROOT, 'docs/adr/0001-physics-engine-p0.md');
    expect(fs.existsSync(archPath)).toBe(true);
    expect(fs.existsSync(adrPath)).toBe(true);
    expect(fs.readFileSync(archPath, 'utf-8')).toContain('PhysicsAdapter');
    expect(fs.readFileSync(adrPath, 'utf-8')).toContain(expectedWasmSha256);
  });
});
