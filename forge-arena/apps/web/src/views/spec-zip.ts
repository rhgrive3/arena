/**
 * FORGE ARENA — Pure-TypeScript Zero-Dependency Store ZIP Builder & AI Submission Kit (Section 12)
 *
 * Generates the complete Section 12 AI submission kit ZIP with deterministic Store (method 0)
 * framing, exact IEEE 802.3 CRC-32, Local File Headers, Central Directory, EOCD,
 * per-file SHA-256 manifest (excluding manifest.json itself), and overall ZIP SHA-256.
 *
 * Authoritative JSON sources imported directly from the repository:
 * - packages/protocol/machine.schema.json
 * - fixtures/machines/reference-rover.json
 * - fixtures/machines/invalid-cases.json
 * - docs/p1/state-layout-p1.json
 */

import {
  CATALOG_DATA,
  CATALOG_HASH,
  CATALOG_VERSION,
  TERRAIN_OPEN_1_RULESET,
  TERRAIN_OPEN_1_RULESET_HASH,
} from '@forge-arena/catalog';
import { sha256Hex } from '@forge-arena/math';
import {
  MACHINE_SCHEMA_VERSION,
  VALIDATION_ERROR_CODES,
} from '@forge-arena/protocol';

import stateLayoutP1Data from '../../../../docs/p1/state-layout-p1.json';
import invalidCasesData from '../../../../fixtures/machines/invalid-cases.json';
import referenceRoverData from '../../../../fixtures/machines/reference-rover.json';
import machineSchemaData from '../../../../packages/protocol/machine.schema.json';

const UTF8_ENCODER = new TextEncoder();

// ============================================================================
// Pure-TS IEEE 802.3 CRC-32 & Uncompressed (Store) ZIP Builder
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Computes standard IEEE 802.3 CRC-32 (unsigned 32-bit). */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = (CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  readonly path: string;
  readonly data: Uint8Array;
}

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_VERSION_20 = 20;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_STORE = 0;
/** Deterministic DOS timestamp: 1980-01-01 00:00:00 */
const ZIP_DOS_TIME = 0x0000;
const ZIP_DOS_DATE = 0x0021;

/**
 * Pure-TypeScript zero-dependency uncompressed (Store method 0) ZIP archive builder.
 * Deterministic output: fixed DOS timestamp, UTF-8 filename flag, exact CRC-32,
 * Local File Headers, Central Directory Headers, and End of Central Directory record.
 */
export function buildStoreZip(entries: readonly ZipEntry[]): Uint8Array {
  if (entries.length > 0xffff) {
    throw new RangeError(`ZIP entry count exceeds 65535: ${entries.length}`);
  }

  interface PreparedEntry {
    readonly nameBytes: Uint8Array;
    readonly data: Uint8Array;
    readonly crc: number;
    readonly localHeaderOffset: number;
  }

  const seenPaths = new Set<string>();
  const prepared: PreparedEntry[] = [];
  let offset = 0;
  let centralDirSize = 0;

  for (const entry of entries) {
    const cleanPath = entry.path.replace(/^\/+/, '');
    if (!cleanPath || seenPaths.has(cleanPath)) {
      throw new Error(`Invalid or duplicate ZIP entry path: "${entry.path}"`);
    }
    seenPaths.add(cleanPath);

    const nameBytes = UTF8_ENCODER.encode(cleanPath);
    if (nameBytes.length > 0xffff) {
      throw new RangeError(`ZIP filename too long: ${cleanPath}`);
    }
    const crc = crc32(entry.data);
    prepared.push({
      nameBytes,
      data: entry.data,
      crc,
      localHeaderOffset: offset,
    });
    offset += 30 + nameBytes.length + entry.data.length;
    centralDirSize += 46 + nameBytes.length;
  }

  const centralDirOffset = offset;
  const totalBytes = centralDirOffset + centralDirSize + 22;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);

  // 1. Local file headers + raw file payloads
  let pos = 0;
  for (const item of prepared) {
    view.setUint32(pos, ZIP_LOCAL_FILE_HEADER_SIG, true);
    view.setUint16(pos + 4, ZIP_VERSION_20, true);
    view.setUint16(pos + 6, ZIP_FLAG_UTF8, true);
    view.setUint16(pos + 8, ZIP_METHOD_STORE, true);
    view.setUint16(pos + 10, ZIP_DOS_TIME, true);
    view.setUint16(pos + 12, ZIP_DOS_DATE, true);
    view.setUint32(pos + 14, item.crc, true);
    view.setUint32(pos + 18, item.data.length, true);
    view.setUint32(pos + 22, item.data.length, true);
    view.setUint16(pos + 26, item.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true); // extra field length
    pos += 30;
    out.set(item.nameBytes, pos);
    pos += item.nameBytes.length;
    out.set(item.data, pos);
    pos += item.data.length;
  }

  // 2. Central directory file headers
  for (const item of prepared) {
    view.setUint32(pos, ZIP_CENTRAL_DIR_HEADER_SIG, true);
    view.setUint16(pos + 4, ZIP_VERSION_20, true); // version made by
    view.setUint16(pos + 6, ZIP_VERSION_20, true); // version needed
    view.setUint16(pos + 8, ZIP_FLAG_UTF8, true);
    view.setUint16(pos + 10, ZIP_METHOD_STORE, true);
    view.setUint16(pos + 12, ZIP_DOS_TIME, true);
    view.setUint16(pos + 14, ZIP_DOS_DATE, true);
    view.setUint32(pos + 16, item.crc, true);
    view.setUint32(pos + 20, item.data.length, true);
    view.setUint32(pos + 24, item.data.length, true);
    view.setUint16(pos + 28, item.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true); // extra length
    view.setUint16(pos + 32, 0, true); // comment length
    view.setUint16(pos + 34, 0, true); // disk number start
    view.setUint16(pos + 36, 0, true); // internal file attrs
    view.setUint32(pos + 38, 0, true); // external file attrs
    view.setUint32(pos + 42, item.localHeaderOffset, true);
    pos += 46;
    out.set(item.nameBytes, pos);
    pos += item.nameBytes.length;
  }

  // 3. End of Central Directory (EOCD)
  view.setUint32(pos, ZIP_EOCD_SIG, true);
  view.setUint16(pos + 4, 0, true); // disk number
  view.setUint16(pos + 6, 0, true); // disk with central dir
  view.setUint16(pos + 8, prepared.length, true);
  view.setUint16(pos + 10, prepared.length, true);
  view.setUint32(pos + 12, centralDirSize, true);
  view.setUint32(pos + 16, centralDirOffset, true);
  view.setUint16(pos + 20, 0, true); // comment length

  return out;
}

// ============================================================================
// Section 12 AI Submission Kit Contents & Manifest
// ============================================================================

export const SPEC_KIT_REQUIRED_FILES = [
  'machine.schema.json',
  'catalog.json',
  'ruleset.json',
  'controller-vm.md',
  'coordinate-system.md',
  'sample-machine.json',
  'invalid-cases.json',
  'practice-01.json',
  'design-controller.json',
  'control-machine.json',
  'state-layout.json',
  'README-submission.md',
  'LICENSE-NOTICES.md',
  'manifest.json',
] as const;

export interface KitManifestFileEntry {
  readonly path: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export interface KitManifest {
  readonly manifestVersion: '1.0';
  readonly kitName: 'forge-arena-ai-submission-kit';
  readonly specVersion: '1.3';
  readonly versions: {
    readonly schemaVersion: string;
    readonly catalogVersion: string;
    readonly rulesetId: string;
    readonly rulesetVersion: string;
    readonly simCoreVersion: string;
    readonly engineVersion: string;
    readonly courseGeneratorVersion: string;
  };
  readonly hashes: {
    readonly catalogHash: string;
    readonly rulesetHash: string;
  };
  /** All files in the archive EXCEPT `manifest.json` itself (Section 12). */
  readonly files: readonly KitManifestFileEntry[];
}

export interface AiSubmissionKitOptions {
  readonly engineVersion?: string;
  readonly simCoreVersion?: string;
  readonly courseGeneratorVersion?: string;
  readonly sampleMachineJson?: string;
  readonly machineSchemaJson?: string;
  readonly invalidCasesJson?: string;
  readonly stateLayoutJson?: string;
}

export interface AiSubmissionKitResult {
  readonly zipBytes: Uint8Array;
  readonly zipSha256: string;
  readonly manifest: KitManifest;
  readonly fileName: string;
}

function buildPractice01CourseJson(): Record<string, unknown> {
  return {
    version: '1.0',
    id: 'practice-01',
    lengthM: 40,
    runoutLengthM: 44,
    widthM: 4,
    startPose: { spawnS: 2, spawnX: 0, forwardDir: [0, 0, -1] },
    terrain: {
      sampleStepMm: 50,
      transitionHalfWidthM: 0.5,
      segments: [
        { sStartM: 0, sEndM: 4, heightStartM: 0, heightEndM: 0, material: 'asphalt' },
        { sStartM: 4, sEndM: 10, heightStartM: 0, heightEndM: 2, material: 'asphalt' },
        { sStartM: 10, sEndM: 14, heightStartM: 2, heightEndM: 2, material: 'rock' },
        { sStartM: 14, sEndM: 20, heightStartM: 2, heightEndM: 0, material: 'gravel' },
        { sStartM: 20, sEndM: 28, heightStartM: 0, heightEndM: 0, material: 'gravel' },
        { sStartM: 28, sEndM: 36, heightStartM: 0, heightEndM: 0, material: 'rock' },
        { sStartM: 36, sEndM: 40, heightStartM: 0, heightEndM: 0, material: 'asphalt' },
        { sStartM: 40, sEndM: 44, heightStartM: 0, heightEndM: 0, material: 'asphalt', isRunout: true },
      ],
    },
    obstacles: [
      { id: 'step', type: 'box', x: 0, s: 12.5, w: 4.0, d: 0.6, h: 0.08, material: 'rock' },
      { id: 'b1', type: 'box', x: -0.85, s: 21.5, w: 1.0, d: 0.45, h: 0.08, material: 'rock' },
      { id: 'b2', type: 'box', x: 0.85, s: 23.5, w: 1.0, d: 0.45, h: 0.1, material: 'rock' },
      { id: 'b3', type: 'box', x: -0.85, s: 25.5, w: 0.9, d: 0.45, h: 0.12, material: 'rock' },
      { id: 'b4', type: 'box', x: 0.85, s: 27.0, w: 0.9, d: 0.45, h: 0.06, material: 'rock' },
      { id: 'r1', type: 'convex', x: -0.85, s: 29.5, w: 0.85, d: 0.75, h: 0.12, material: 'rock' },
      { id: 'r2', type: 'convex', x: 0.85, s: 31.5, w: 0.85, d: 0.75, h: 0.15, material: 'rock' },
      { id: 'r3', type: 'convex', x: 0, s: 34.0, w: 0.7, d: 0.8, h: 0.12, material: 'rock' },
    ],
    gates: [4, 10, 14, 20, 28, 36, 40].map((s, idx) => ({
      index: idx,
      sM: s,
      widthM: 4,
      minHeightOffsetM: -0.2,
      maxHeightM: null,
      isGoal: s === 40,
    })),
    limits: {
      boundaryHalfWidthM: 2.0,
      boundaryToleranceM: 0.01,
      maxOutOfBoundsTicks: 120,
      fallPlaneYM: -2.0,
    },
  };
}

const CONTROLLER_VM_MD = `# FORGE ARENA Controller VM Specification (v1.3 Section 7)

- Arbitrary JavaScript execution is forbidden. Controllers are pure data programs executed by the deterministic fixed-point integer VM.
- Registers: \`1..128\` (\`i64\` scaled by \`S = 1,000,000\`, internal range \`±10^12\`, representing \`±10^6\`).
- Program length: \`1..1024\` instructions. Sequential execution per control tick (30 Hz = every 4 outer 120 Hz physics ticks). No loops, jumps, recursion, dynamic allocation, randomness, or wall-clock access.
- Rounding: \`roundDiv(n, d)\` is half-away-from-zero with exact \`BigInt\` intermediates; saturation after each op.
- Comparison outputs: \`true = S (1_000_000)\`, \`false = 0\`.
- \`sin\` / \`cos\`: 4096-point fixed lookup table with linear interpolation (period \`6,283,185\`).
- \`sqrt\`: exact integer square root of \`a * S\` rounded to nearest (ties upward); negative inputs yield \`0\` + \`SQRT_DOMAIN\` diagnostic.
- \`output\`: clamps signed drive to \`[-1, 1]\`. \`brake\`: clamps passive brake to \`[0, 1]\`.
- Multiple \`output\`/\`brake\` instructions targeting the same actuator ID are statically rejected (\`ACTUATOR_DUPLICATE\`).
- Diagnostic flags (\`DIV_ZERO\`, \`MOD_DOMAIN\`, \`SQRT_DOMAIN\`, \`SATURATED\`) are cleared at control tick start and OR-accumulated with zero score penalty.
`;

const COORDINATE_SYSTEM_MD = `# FORGE ARENA Coordinate System & Units (v1.3 Section 3)

- Right-handed Cartesian world frame:
  - \`+X\`: Right
  - \`+Y\`: Up (gravity \`[0, -9.80665, 0]\` m/s²)
  - \`-Z\`: Forward (course progress distance \`s = -Z\`)
- Units: SI everywhere — meters (\`m\`), kilograms (\`kg\`), seconds (\`s\`), radians (\`rad\`), Newtons (\`N\`), Newton-meters (\`N·m\`), Joules (\`J\`), Watts (\`W\`), Volts (\`V\`), Amperes (\`A\`), credits (\`cr\`).
- Quaternions: \`[x, y, z, w]\` unit quaternion; canonicalized on \`1e-12\` grid with first non-zero component in \`(w, x, y, z)\` order positive.
- Course geometry: length \`40 m\` (+ \`4 m\` runout to \`s = 44 m\`), width \`4 m\` (\`X ∈ [-2, +2]\`), spawn COM at \`s = 2 m, X = 0\`.
- Simulation rates: physics outer tick \`120 Hz\` (\`dt = 1/120 s\`), 2 internal substeps (\`240 Hz\`, \`δ = 1/240 s\`), controller \`30 Hz\` (every 4 outer ticks).
`;

const README_SUBMISSION_MD = `# FORGE ARENA v1.3 — AI Submission Guide

1. Prepare a single UTF-8 JSON file (no BOM, <= 512 KiB, no duplicate keys) conforming to \`machine.schema.json\`, \`catalog.json\`, and \`ruleset.json\`.
2. Divisions (Section 7.1):
   - **OPEN**: Full mechanical structure + Controller VM program.
   - **DESIGN**: Must use the exact \`design-controller.json\` controller and fixed 4-wheel actuator/sensor contract.
   - **CONTROL**: Must use the exact \`control-machine.json\` chassis/parts/joints/actuators/sensors and replace only \`controller\`.
3. Load your JSON in the browser GARAGE screen to inspect mass, COM, inertia, cost, and validation diagnostics.
4. Test on \`practice-01\` and LAB diagnostics (\`flat\`, \`hill\`, \`contact-step\`, \`endurance\`).
5. Export Result JSON / Replay v2 from ARENA. Note that V1 has no server signatures: \`verified\` is always \`false\` on wire, and host browsers track local recalculation status separately.
6. Stable validation error codes (${VALIDATION_ERROR_CODES.length} codes): ${VALIDATION_ERROR_CODES.slice(0, 16).join(', ')}, ...
`;

const LICENSE_NOTICES_MD = `# FORGE ARENA — Third-Party License Notices

- **@dimforge/rapier3d-deterministic** (Apache-2.0): Deterministic WebAssembly rigid-body physics engine.
- **Three.js** (MIT): Browser 3D WebGL visualization (strictly isolated from authoritative physics and scoring).
- **FORGE ARENA Specification & Submission Kit**: Provided for local browser execution and AI competition submissions.
`;

/**
 * Generates the complete Section 12 AI submission kit ZIP archive
 * using authoritative repository JSON sources by default.
 */
export function buildAiSubmissionKitZip(
  options: AiSubmissionKitOptions = {},
): AiSubmissionKitResult {
  const engineVersion = options.engineVersion ?? '@dimforge/rapier3d-deterministic@0.21.0';
  const simCoreVersion = options.simCoreVersion ?? '0.1.0-p1';
  const courseGeneratorVersion = options.courseGeneratorVersion ?? 'v1-candidate';

  const sampleMachineObj = options.sampleMachineJson
    ? (JSON.parse(options.sampleMachineJson) as Record<string, unknown>)
    : (referenceRoverData as unknown as Record<string, unknown>);

  const sampleMachineText =
    options.sampleMachineJson ?? `${JSON.stringify(sampleMachineObj, null, 2)}\n`;
  const designControllerText = `${JSON.stringify(sampleMachineObj.controller ?? {}, null, 2)}\n`;

  const controlMachineObj: Record<string, unknown> = { ...sampleMachineObj };
  controlMachineObj.controller = {
    registers: 1,
    program: [{ op: 'const', d: 0, value: 0 }],
  };
  const controlMachineText = `${JSON.stringify(controlMachineObj, null, 2)}\n`;

  const machineSchemaText =
    options.machineSchemaJson ?? `${JSON.stringify(machineSchemaData, null, 2)}\n`;
  const catalogText = `${JSON.stringify(CATALOG_DATA, null, 2)}\n`;
  const rulesetText = `${JSON.stringify(TERRAIN_OPEN_1_RULESET, null, 2)}\n`;
  const invalidCasesText =
    options.invalidCasesJson ?? `${JSON.stringify(invalidCasesData, null, 2)}\n`;
  const practice01Text = `${JSON.stringify(buildPractice01CourseJson(), null, 2)}\n`;
  const stateLayoutText =
    options.stateLayoutJson ?? `${JSON.stringify(stateLayoutP1Data, null, 2)}\n`;

  const rawFiles: readonly { path: string; content: string }[] = [
    { path: 'machine.schema.json', content: machineSchemaText },
    { path: 'catalog.json', content: catalogText },
    { path: 'ruleset.json', content: rulesetText },
    { path: 'controller-vm.md', content: CONTROLLER_VM_MD },
    { path: 'coordinate-system.md', content: COORDINATE_SYSTEM_MD },
    { path: 'sample-machine.json', content: sampleMachineText },
    { path: 'invalid-cases.json', content: invalidCasesText },
    { path: 'practice-01.json', content: practice01Text },
    { path: 'design-controller.json', content: designControllerText },
    { path: 'control-machine.json', content: controlMachineText },
    { path: 'state-layout.json', content: stateLayoutText },
    { path: 'README-submission.md', content: README_SUBMISSION_MD },
    { path: 'LICENSE-NOTICES.md', content: LICENSE_NOTICES_MD },
  ];

  const entries: ZipEntry[] = [];
  const manifestFiles: KitManifestFileEntry[] = [];

  for (const file of rawFiles) {
    const data = UTF8_ENCODER.encode(file.content);
    entries.push({ path: file.path, data });
    manifestFiles.push({
      path: file.path,
      byteLength: data.byteLength,
      sha256: sha256Hex(data),
    });
  }

  const manifest: KitManifest = {
    manifestVersion: '1.0',
    kitName: 'forge-arena-ai-submission-kit',
    specVersion: '1.3',
    versions: {
      schemaVersion: MACHINE_SCHEMA_VERSION,
      catalogVersion: CATALOG_VERSION,
      rulesetId: TERRAIN_OPEN_1_RULESET.id,
      rulesetVersion: TERRAIN_OPEN_1_RULESET.version,
      simCoreVersion,
      engineVersion,
      courseGeneratorVersion,
    },
    hashes: {
      catalogHash: CATALOG_HASH,
      rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
    },
    files: manifestFiles,
  };

  const manifestBytes = UTF8_ENCODER.encode(`${JSON.stringify(manifest, null, 2)}\n`);
  entries.push({ path: 'manifest.json', data: manifestBytes });

  const zipBytes = buildStoreZip(entries);
  const zipSha256 = sha256Hex(zipBytes);
  const fileName = `forge-arena-ai-kit-${TERRAIN_OPEN_1_RULESET.id}-${CATALOG_VERSION}.zip`;

  return {
    zipBytes,
    zipSha256,
    manifest,
    fileName,
  };
}
