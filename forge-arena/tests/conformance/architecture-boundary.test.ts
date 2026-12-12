import { describe, expect, it } from 'vitest';

interface NodeDirent {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

interface NodeFsModule {
  existsSync(p: string): boolean;
  readFileSync(p: string, encoding: 'utf-8'): string;
  readFileSync(p: string): Uint8Array;
  readdirSync(p: string, opts: { withFileTypes: true }): NodeDirent[];
}

interface NodePathModule {
  dirname(p: string): string;
  join(...paths: string[]): string;
  relative(from: string, to: string): string;
  resolve(...paths: string[]): string;
}

interface NodeUrlModule {
  fileURLToPath(url: string): string;
}

interface NodeCryptoModule {
  createHash(alg: 'sha256'): {
    update(data: Uint8Array): { digest(encoding: 'hex'): string };
  };
}

async function loadBuiltin<T>(specifier: string): Promise<T> {
  return (await import(specifier)) as T;
}

const crypto = await loadBuiltin<NodeCryptoModule>('node:crypto');
const fs = await loadBuiltin<NodeFsModule>('node:fs');
const path = await loadBuiltin<NodePathModule>('node:path');
const urlMod = await loadBuiltin<NodeUrlModule>('node:url');

const __filename = urlMod.fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

interface WorkspaceInfo {
  readonly dir: string;
  readonly name: string;
  readonly dependencies: Record<string, string>;
  readonly devDependencies: Record<string, string>;
  readonly peerDependencies: Record<string, string>;
}

const WORKSPACE_DIRS = [
  'packages/math',
  'packages/physics-rapier',
  'packages/physics-probes',
  'apps/web-worker',
  'apps/web',
] as const;

/**
 * Allowed internal workspace dependency DAG (Spec 1.1 & P0 architecture):
 *   @forge-arena/math -> (none)
 *   @forge-arena/physics-rapier -> @forge-arena/math
 *   @forge-arena/physics-probes -> @forge-arena/math, @forge-arena/physics-rapier
 *   @forge-arena/web-worker -> @forge-arena/math, @forge-arena/physics-rapier, @forge-arena/physics-probes
 *   @forge-arena/web -> @forge-arena/web-worker
 */
const ALLOWED_WORKSPACE_DEPS: Record<string, ReadonlySet<string>> = {
  '@forge-arena/math': new Set([]),
  '@forge-arena/physics-rapier': new Set(['@forge-arena/math']),
  '@forge-arena/physics-probes': new Set(['@forge-arena/math', '@forge-arena/physics-rapier']),
  '@forge-arena/web-worker': new Set([
    '@forge-arena/math',
    '@forge-arena/physics-rapier',
    '@forge-arena/physics-probes',
  ]),
  '@forge-arena/web': new Set(['@forge-arena/web-worker']),
};

function readJson<T>(relPath: string): T {
  const abs = path.join(REPO_ROOT, relPath);
  return JSON.parse(fs.readFileSync(abs, 'utf-8')) as T;
}

function listTsFiles(dirRel: string): string[] {
  const absDir = path.join(REPO_ROOT, dirRel);
  if (!fs.existsSync(absDir)) {
    return [];
  }
  const results: string[] = [];
  const walk = (cur: string): void => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.(ts|tsx|mts)$/.test(entry.name)) {
        results.push(full);
      }
    }
  };
  walk(absDir);
  return results.sort();
}

/**
 * Strips single-line comments, block comments, and quoted string literals
 * to avoid false positives when scanning for forbidden global identifiers.
 */
function stripCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/.*$/gm, ' ')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

function extractImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/.*$/gm, ' ');
  const re =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(withoutComments)) !== null) {
    const spec = m[1] ?? m[2];
    if (spec) {
      specs.push(spec);
    }
  }
  return specs;
}

function loadWorkspaces(): WorkspaceInfo[] {
  return WORKSPACE_DIRS.map((dir) => {
    const pkg = readJson<{
      name: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    }>(path.join(dir, 'package.json'));
    return {
      dir,
      name: pkg.name,
      dependencies: pkg.dependencies ?? {},
      devDependencies: pkg.devDependencies ?? {},
      peerDependencies: pkg.peerDependencies ?? {},
    };
  });
}

function isFloatingVersion(spec: string): boolean {
  const trimmed = spec.trim();
  if (/^(latest|next|canary|\*)$/i.test(trimmed)) {
    return true;
  }
  if (/^[~^><=]/.test(trimmed)) {
    return true;
  }
  if (/\s|\|\||\.x\b|\.\*/i.test(trimmed)) {
    return true;
  }
  return false;
}

describe('FORGE ARENA P0 Architecture Boundary Conformance', () => {
  it('enforces acyclic workspace dependency DAG with no forbidden edges', () => {
    const workspaces = loadWorkspaces();
    const wsNames = new Set(workspaces.map((w) => w.name));
    const adjacency = new Map<string, Set<string>>();

    for (const ws of workspaces) {
      const allowed = ALLOWED_WORKSPACE_DEPS[ws.name];
      expect(allowed, `Missing DAG policy for workspace ${ws.name}`).toBeDefined();

      const actualInternalDeps = new Set<string>();
      for (const depMap of [ws.dependencies, ws.devDependencies, ws.peerDependencies]) {
        for (const depName of Object.keys(depMap)) {
          if (wsNames.has(depName)) {
            actualInternalDeps.add(depName);
            expect(
              allowed!.has(depName),
              `Forbidden package.json workspace dependency: ${ws.name} -> ${depName}`,
            ).toBe(true);
          }
        }
      }

      for (const file of listTsFiles(path.join(ws.dir, 'src'))) {
        const src = fs.readFileSync(file, 'utf-8');
        for (const spec of extractImportSpecifiers(src)) {
          for (const candidate of wsNames) {
            if (spec === candidate || spec.startsWith(`${candidate}/`)) {
              actualInternalDeps.add(candidate);
              expect(
                allowed!.has(candidate),
                `Forbidden source import in ${path.relative(REPO_ROOT, file)}: ${ws.name} -> ${spec}`,
              ).toBe(true);
            }
          }
          if (ws.name === '@forge-arena/web') {
            expect(
              spec.startsWith('@dimforge/rapier'),
              `apps/web must not import Rapier directly: ${path.relative(REPO_ROOT, file)} -> ${spec}`,
            ).toBe(false);
          }
          if (ws.name === '@forge-arena/math') {
            expect(
              spec.startsWith('@dimforge/rapier'),
              `packages/math must not import Rapier: ${path.relative(REPO_ROOT, file)} -> ${spec}`,
            ).toBe(false);
          }
        }
      }

      adjacency.set(ws.name, actualInternalDeps);
    }

    const state = new Map<string, 0 | 1 | 2>();
    const dfs = (node: string, trail: string[]): void => {
      state.set(node, 1);
      for (const next of adjacency.get(node) ?? []) {
        const s = state.get(next) ?? 0;
        if (s === 1) {
          throw new Error(`Circular workspace dependency detected: ${[...trail, next].join(' -> ')}`);
        }
        if (s === 0) {
          dfs(next, [...trail, next]);
        }
      }
      state.set(node, 2);
    };

    for (const ws of workspaces) {
      if ((state.get(ws.name) ?? 0) === 0) {
        dfs(ws.name, [ws.name]);
      }
    }
  });

  it('keeps packages/math and packages/physics-rapier free of DOM/browser/Math.random', () => {
    const pureDirs = ['packages/math/src', 'packages/physics-rapier/src'];
    const forbiddenPatterns: ReadonlyArray<{ label: string; regex: RegExp }> = [
      { label: 'window', regex: /\bwindow\b/ },
      { label: 'document', regex: /\bdocument\b/ },
      { label: 'HTMLElement', regex: /\bHTMLElement\b/ },
      { label: 'localStorage', regex: /\blocalStorage\b/ },
      { label: 'sessionStorage', regex: /\bsessionStorage\b/ },
      { label: 'Math.random', regex: /\bMath\s*\.\s*random\b/ },
    ];

    for (const dir of pureDirs) {
      const files = listTsFiles(dir);
      for (const file of files) {
        const raw = fs.readFileSync(file, 'utf-8');
        const codeOnly = stripCommentsAndStrings(raw);
        for (const { label, regex } of forbiddenPatterns) {
          expect(
            regex.test(codeOnly),
            `Forbidden identifier "${label}" found in ${path.relative(REPO_ROOT, file)}`,
          ).toBe(false);
        }
        for (const spec of extractImportSpecifiers(raw)) {
          expect(
            spec === 'three' || spec.startsWith('three/'),
            `Forbidden Three.js import in ${path.relative(REPO_ROOT, file)}: ${spec}`,
          ).toBe(false);
        }
      }
    }
  });

  it('pins all package.json versions without ^, ~, or latest and forbids non-deterministic Rapier', () => {
    const pkgPaths = ['package.json', ...WORKSPACE_DIRS.map((d) => path.join(d, 'package.json'))];

    for (const rel of pkgPaths) {
      const pkg = readJson<{
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      }>(rel);

      for (const section of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
        const deps = pkg[section] ?? {};
        for (const [depName, versionSpec] of Object.entries(deps)) {
          expect(
            isFloatingVersion(versionSpec),
            `Floating version "${versionSpec}" for "${depName}" in ${rel}`,
          ).toBe(false);

          expect(
            depName === '@dimforge/rapier3d' || depName === '@dimforge/rapier3d-compat',
            `Non-deterministic Rapier package "${depName}" is forbidden in ${rel}`,
          ).toBe(false);
        }
      }
    }
  });

  it('verifies deps.lock.json, sbom.cdx.json, and p0-physics-config.json match actual WASM & lockfile SHA-256', () => {
    const depsLock = readJson<{
      lockfile: { path: string; sha256: string };
      wasmSummary: {
        enginePackage: string;
        engineVersion: string;
        relativePath: string;
        byteLength: number;
        sha256: string;
        relaxedSimdPresent: boolean;
      };
      runtimePackages: Array<{
        name: string;
        version: string;
        license: string;
        wasmArtifacts?: Array<{
          relativePath: string;
          byteLength: number;
          sha256: string;
          relaxedSimdPresent: boolean;
        }>;
      }>;
      browserCompatibility: Record<string, { status: string }>;
    }>('deps.lock.json');

    const p0Config = readJson<{
      engine: {
        packageName: string;
        packageVersion: string;
        wasmPath: string;
        wasmByteLength: number;
        wasmSha256: string;
        relaxedSimdPresent: boolean;
      };
    }>('rulesets/p0-physics-config.json');

    const sbom = readJson<{
      bomFormat: string;
      specVersion: string;
      components: Array<{
        name: string;
        version: string;
        purl: string;
        hashes?: Array<{ alg: string; content: string }>;
      }>;
    }>('docs/p0/sbom.cdx.json');

    const wasmAbs = path.join(REPO_ROOT, depsLock.wasmSummary.relativePath);
    expect(fs.existsSync(wasmAbs), `WASM file missing at ${depsLock.wasmSummary.relativePath}`).toBe(true);
    const wasmBytes = fs.readFileSync(wasmAbs);
    const actualWasmSha256 = crypto.createHash('sha256').update(wasmBytes).digest('hex');

    expect(wasmBytes.byteLength).toBe(depsLock.wasmSummary.byteLength);
    expect(actualWasmSha256).toBe(depsLock.wasmSummary.sha256);
    expect(depsLock.wasmSummary.relaxedSimdPresent).toBe(false);

    expect(p0Config.engine.packageName).toBe('@dimforge/rapier3d-deterministic');
    expect(p0Config.engine.wasmByteLength).toBe(wasmBytes.byteLength);
    expect(p0Config.engine.wasmSha256).toBe(actualWasmSha256);
    expect(p0Config.engine.relaxedSimdPresent).toBe(false);

    const lockBytes = fs.readFileSync(path.join(REPO_ROOT, depsLock.lockfile.path));
    const actualLockSha256 = crypto.createHash('sha256').update(lockBytes).digest('hex');
    expect(actualLockSha256).toBe(depsLock.lockfile.sha256);

    expect(sbom.bomFormat).toBe('CycloneDX');
    expect(sbom.specVersion).toBe('1.5');
    const rapierComp = sbom.components.find((c) => c.name === '@dimforge/rapier3d-deterministic');
    expect(rapierComp).toBeDefined();
    expect(rapierComp!.version).toBe('0.21.0');
    expect(rapierComp!.hashes?.some((h) => h.alg === 'SHA-256' && h.content === actualWasmSha256)).toBe(
      true,
    );

    const rapierRuntime = depsLock.runtimePackages.find(
      (p) => p.name === '@dimforge/rapier3d-deterministic',
    );
    expect(rapierRuntime).toBeDefined();
    expect(rapierRuntime!.license).toBe('Apache-2.0');
    expect(rapierRuntime!.wasmArtifacts?.[0]?.sha256).toBe(actualWasmSha256);

    expect(depsLock.browserCompatibility.iosIpadMini6?.status).toBe('unverified');
    expect(depsLock.browserCompatibility.androidNothing?.status).toBe('unverified');
  });
});
