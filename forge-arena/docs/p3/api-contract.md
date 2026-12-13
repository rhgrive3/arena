# FORGE ARENA — P3 API Contract (for P2 Physics & P4/P5 UI/Replay Consumers)

**Spec Reference**: `FORGE_ARENA_design_v1.3.md` Sections 7.1, 8.1–8.4, 9, 9.1, 9.2, 10.4, 14.2, 14.3  
**Source-Verified Packages**: `@forge-arena/tracks`, `@forge-arena/telemetry`, `@forge-arena/replay`, `apps/web-worker/src/p3-headless-handler.ts`, `apps/web/src/main.ts`

---

## 1. Contract for P2 (Real Rapier Physics Integration)

P3 is decoupled from P2's Rapier rigid-body solver via `P2PhysicsStepAdapter`. Until P2 is connected, P3 executes against `createTypedFixturePhysicsAdapter` (`backendId: 'P3_TYPED_FIXTURE'`, `isRealPhysics: false`, `P3_PHYSICS_INTEGRATION_STATUS = { p2Connected: false, mode: 'TYPED_FIXTURE_DECOUPLED' }`), which stamps `RunResult.officialPhysicsConnected = false` and `RunResult.physicsBackend = 'P3_TYPED_FIXTURE'`.

### 1.1 `P2PhysicsStepAdapter`, `SubstepOutcome` & `ContactLatchState` (`@forge-arena/telemetry`)

Defined in `packages/telemetry/src/types.ts`:

```ts
export interface P2PhysicsStepAdapter {
  readonly backendId: 'P2_RAPIER_REAL' | 'P3_TYPED_FIXTURE';
  readonly isRealPhysics: boolean;
  readonly engineHashHex: string;         // 64-char hex SHA-256
  readonly simCoreHashHex: string;        // 64-char hex SHA-256
  readonly colliders: readonly EvaluatorColliderSpec[];
  readonly continuousJointIndices: readonly number[];
  readonly massKg: number;
  readonly costCr: number;

  /** Read initial state at tick 0 before any step. */
  getInitialBodies(): readonly BodyKinematicState[];

  /**
   * Execute 1 outer tick (2 internal substeps at 240Hz) and return both substep outcomes.
   * Must be strictly deterministic and rollback any rejected trial internally.
   */
  stepOuterTick(
    phase: SimulationPhase,
    outerTickIndex: number,
  ): readonly [SubstepOutcome, SubstepOutcome];

  /** Optional engine checkpoint digest (separate from public stateDigest). */
  getCheckpointDigest?(): string | null;

  dispose(): void;
}
```

Supporting kinematic, power, contact, and substep types (`packages/telemetry/src/types.ts`):

```ts
export interface BodyKinematicState {
  readonly bodyIndex: number;
  readonly massKg: number;
  readonly position: ReadonlyVec3;
  readonly rotation: ReadonlyQuat;
  readonly linvel: ReadonlyVec3;
  readonly angvel: ReadonlyVec3;
  readonly isSleeping: boolean;
}

export interface JointKinematicState {
  readonly jointIndex: number;
  readonly positionOrAngle: number;
  readonly velocity: number;
  readonly unwrappedAngle: number;
}

export interface ActuatorPowerState {
  readonly command: number;
  readonly actualCurrentA: number;
  readonly passiveBrake: number;
}

export interface PowerStateSnapshot {
  readonly batteryRemainingJ: number;
  readonly cumulativeEnergyJ: number;
  readonly actuators: readonly ActuatorPowerState[];
}

export interface ContactLatchState {
  readonly latchedContact: boolean;
  readonly contactNow: boolean;
}

export interface SubstepOutcome {
  readonly bodiesStart: readonly BodyKinematicState[];
  readonly bodiesEnd: readonly BodyKinematicState[];
  readonly jointsEnd: readonly JointKinematicState[];
  readonly powerEnd: PowerStateSnapshot;
  readonly vmTag4Payload: Uint8Array;
  readonly contactsEnd: readonly ContactLatchState[];
  readonly solverTrialCount: number;
  readonly contactAnomalies: number;
  readonly constraintAnomalies: number;
  readonly hasExternalContact: boolean;
  readonly touchedStepCollider: boolean;
  readonly landingPreRelSpeedMps: number | null;
  readonly landingImpulseNs: number | null;
  readonly numericalFailureReason: string | null;
  readonly vmErrorReason: string | null;
}
```

**Provenance Contract**: When P2 connects real Rapier physics, `adapter.backendId` MUST be `'P2_RAPIER_REAL'` and `adapter.isRealPhysics` MUST be `true`, causing `runHeadlessSimulation` to emit `RunResult.officialPhysicsConnected = true` and `RunResult.physicsBackend = 'P2_RAPIER_REAL'`.

### 1.2 `CourseLimits`, `CourseEvaluationLimits` & `CourseRulesEvaluator` (`@forge-arena/tracks`, `@forge-arena/telemetry`)

Course limits (`packages/tracks/src/types.ts` & `packages/tracks/src/practice-01.ts`):

```ts
export interface CourseLimits {
  readonly halfWidthM: number;               // 2
  readonly boundaryToleranceM: number;       // 0.01
  readonly maxOutOfBoundsTicks: number;      // 120
  readonly fallPlaneYM: number;              // -2.0
  readonly maxDynamicRadiusM: number;        // 1.75 (from TERRAIN_OPEN_1_RULESET)
  readonly dynamicRadiusToleranceM: number;  // 0.001
  readonly maxRunTicks: number;              // 14400 (standard) / 72000 (lab-endurance)
  readonly settlingTicks: number;            // 60
  readonly maxSettlingDriftM: number;        // 0.05
  readonly sweepBisectionDepth: number;      // 6
  readonly longitudinalBoundsM: readonly [number, number] | null;
}
```

Evaluator extension (`packages/telemetry/src/rules-evaluator.ts`):

```ts
export const DEFAULT_MAX_SETTLING_LIN_VEL_MS = 0.05;
export const DEFAULT_MAX_SETTLING_ANG_VEL_RAD_S = 0.1;

export interface CourseEvaluationLimits extends CourseLimits {
  readonly maxSettlingLinVelMS?: number;     // default 0.05 m/s
  readonly maxSettlingAngVelRadS?: number;   // default 0.1 rad/s
}
```

`CourseRulesEvaluator` (`packages/telemetry/src/rules-evaluator.ts`):

```ts
const evaluator = new CourseRulesEvaluator(course, adapter.colliders);
const res: OuterTickEvaluationResult = evaluator.evaluateOuterTick(phase, [sub0, sub1]);
```

Public methods & getters: `phase`, `settlingTicksCompleted`, `competitionTicksCompleted`, `progress`, `terminationReason`, `terminationDetail`, `isTerminated`, `clone()`, `recordHostAbort(detail?)`, `getCourseProgressState()`, `serializeTag6()`, `serializeTag6Section()`, `getLabMetrics()`, `evaluateOuterTick(phase, [sub0, sub1])`.

- **Phase 0 (`SETTLING`)**: Enforces `settlingTicks` (`60`), swept envelope/OOB/fall-plane checks each tick, and at settling completion enforces horizontal COM drift `<= maxSettlingDriftM` (`0.05 m`) plus per-body residual velocity checks `linSpeed <= maxSettlingLinVelMS` (`0.05 m/s`) and `angSpeed <= maxSettlingAngVelRadS` (`0.1 rad/s`). Violations terminate with `INVALID_DESIGN` (non-finite velocities terminate with `SIM_NUMERICAL_FAILURE`).
- **Phase 1 (`COMPETITION`)**: Evaluates swept intervals per substep via `evaluateSweptInterval` (depth-6 bisection):
  - Sequential forward gate crossings (`sStart < gate.sM && sEnd >= gate.sM`, or `sStart === gate.sM && sEnd > gate.sM`), lateral width `|x| <= gate.widthM / 2`, height bounds `[minHeightM, maxHeightM]` (`maxHeightM === null` in OPEN).
  - Cumulative OOB tick counter (`OUT_OF_BOUNDS` at `maxOutOfBoundsTicks = 120`); immediate `OUT_OF_BOUNDS` below `fallPlaneYM` (`-2.0 m`).
  - Dynamic envelope radius (`maxDynamicRadiusM + dynamicRadiusToleranceM`, immediate `ENVELOPE_LIMIT`).
  - Goal crossing (`FINISHED`) and `maxRunTicks` (`TIME_LIMIT`).
  - LAB modes: `contact-step` tracks `contactStepTouched` / `contactStepCleared` / `contactStepValidContactPass`; `endurance` requires legal substep plane crossings (`sStart < 36 && sEnd >= 36` alternating with `sStart > 4 && sEnd <= 4`), tracking `enduranceDistanceM`, `enduranceShuttleCount`, `enduranceWhPerKm`, `enduranceBatteryRemainingJ`, and `enduranceDepletionTick`.
- **Same-Tick Termination Priority (`TERMINATION_PRIORITY_ORDER`)**:
  `SIM_NUMERICAL_FAILURE > VM_ERROR > HOST_ABORT > INVALID_DESIGN > ENVELOPE_LIMIT > OUT_OF_BOUNDS > FINISHED > TIME_LIMIT`. `terminationDetail` is selected from the winning highest-priority reason.

### 1.3 `FORGE-STATE-1` Encoding & Digest (`packages/telemetry/src/state-digest.ts`)

- Exports: `FORGE_STATE_MAGIC` (`'FORGE-STATE-1'`), `FORGE_STATE_MAGIC_BYTES` (`14`), `FORGE_STATE_HEADER_BYTES` (`211`), `FORGE_STATE_SECTION_HEADER_BYTES` (`6`), `FORGE_STATE_TAGS` (`BODIES: 1`, `JOINTS: 2`, `POWER_AND_ACTUATORS: 3`, `CONTROLLER_VM: 4`, `CONTACTS: 5`, `COURSE_PROGRESS_AND_RULES: 6`, `EXTENSION_STATE: 7`), `createEmptyVmTag4Payload()`, `normalizeVmTag4Payload(vmTag4Payload)`, `encodeForgeState(snapshot)`, `computeForgeStateDigest(snapshot)`, `decodeForgeStateHeaderAndTags(bytes)`.
- **Header (211 bytes)**: `'FORGE-STATE-1\0'` (14 B) + 6 × 32 B SHA-256 digests (`physicsHashHex`, `rulesetHashHex`, `catalogHashHex`, `engineHashHex`, `courseHashHex`, `simCoreHashHex`) + `phase` (`u8`) + `tick` (`u32 LE`).
- **Sections (Tags 1–7)**: Each preceded by `u16 LE tag` + `u32 LE byteLength`. Tag 1 uses sign-canonicalized quaternions and `-0 -> +0` normalized f64; Tag 4 enforces minimum payload length `>= TAG4_BASE_PAYLOAD_BYTES` (`28` bytes).

### 1.4 `runHeadlessSimulation` (`packages/telemetry/src/headless-runner.ts`)

```ts
export function runHeadlessSimulation(
  params: HeadlessSimulationParams,
): HeadlessSimulationOutput;
```

- Orchestrates Phase 0 -> Phase 1, invokes `CourseRulesEvaluator`, computes periodic (`DEFAULT_DIGEST_INTERVAL_TICKS = 120` or `digestEveryTick`) & final `FORGE-STATE-1` digests, optionally records 30 Hz Replay v2 (`DEFAULT_REPLAY_INTERVAL_TICKS = 4`) and 10 Hz telemetry (`DEFAULT_TELEMETRY_INTERVAL_TICKS = 12`), and invokes optional `onSnapshot` observer (CF03).
- On abnormal termination (`SIM_NUMERICAL_FAILURE`, `VM_ERROR`, `HOST_ABORT`), preserves the last committed finite state and tick count (never throwing on `NaN`/`Infinity` or leaking uncommitted ticks) and emits `score: null`.
- Returns `{ result: RunResult, replay: ReplayEncodeResult | null, checkpointDigests: readonly CheckpointDigestEntry[], telemetry: readonly TelemetrySample[] }`.

---

## 2. Contract for P4/P5 (Tracks, Replay, Scoring, Ranking, Manifests & Worker Protocol)

### 2.1 Tracks, Procedural Generator, LAB Courses & Categories (`@forge-arena/tracks`)

- **Fixed Practice Course (`packages/tracks/src/practice-01.ts`)**:
  - `createPractice01Course(): CourseBundle` — builds canonical `practice-01` (`CourseBundle = { course: CourseJson, canonicalJson: string, courseHash: string }`, byte-identical to `fixtures/tracks/practice-01.json`).
  - `buildCompetitionCourseFromParams(params: GeneratedCourseParams): CourseBundle`
  - `bundleCourse(course: CourseJson): CourseBundle`
  - `getCompetitionMaterialZones(courseId: CompetitionCourseId): readonly TerrainMaterialZone[]`
- **5-Course Procedural Generator (`packages/tracks/src/prng-generator.ts`)**:
  - `COMPETITION_COURSE_IDS = ['hill', 'step', 'grip', 'offset', 'mixed'] as const` (`CompetitionCourseId = 'hill' | 'step' | 'grip' | 'offset' | 'mixed'`).
  - `sampleCompetitionCourseParams(seed: number): readonly GeneratedCourseParams[]` (non-zero `u32` seed, 11 draws/course, 55 total).
  - `generateCompetitionCourseSet(seed: number, buildCourseFn: CompetitionCourseBuilder): GeneratedCompetitionSet` — returns `{ seed, courses, params, setHash }`.
  - `scaleMmHalfAwayFromZero(baseMm: number, pct: number): number` — exact `BigInt` integer scaling.
- **Terrain (`packages/tracks/src/terrain.ts`)**:
  - `evaluatePiecewiseProfileHeightMm(sMm, hillHeightMm, mode)` & `roundRationalHalfAwayFromZero(numerator, denominator)` — exact `BigInt` rational arithmetic at 50 mm grid spacing (`TERRAIN_SAMPLE_STEP_MM = 50`).
  - `buildTerrainMesh`, `getTerrainGroundHeightM`, `buildBoxObstacle`, `buildConvexObstacle`, `buildConvexRockVerticesAndIndices`, `buildStandardGates`, `validateCourseGeometry`, `roundHalfAwayFromZero`.
- **LAB Courses (`packages/tracks/src/lab-courses.ts`)**:
  - `LAB_COURSE_IDS = ['lab-flat', 'lab-hill', 'lab-contact-step', 'lab-endurance'] as const` (`LabCourseId`).
  - `LAB_ENDURANCE_MAX_RUN_TICKS = 72000`, `LAB_ENDURANCE_SHUTTLE_S_M = [4, 36]`.
  - `createLabCourse(id: LabCourseId): CourseBundle`.
- **CF12 Guard (`packages/tracks/src/prng-generator.ts`)**:
  - `assertFixedCourseHasNoSeed(input: { courseId?: string; seed?: unknown }): void` throws `FixedCourseSeedError` (`code: 'FIXED_COURSE_SEED_FORBIDDEN'`) whenever `seed !== undefined && seed !== null`.
- **Category Assets & Validators (`packages/tracks/src/categories.ts`)**:
  - `extractDesignControllerAsset(referenceRoverNormalized): DesignControllerAsset`
  - `validateDesignCategorySubmission(submission, referenceDesignControllerHash): DesignCategoryValidationResult` (validates controller hash, `root === 'chassis'` identity orientation, exact 4 actuators `['driveL', 'driveR', 'driveRearL', 'driveRearR']`, wheel lateral X in chassis local frame, front/rear ordering, hinge/motor axes, exact 3 sensors `heading`/`lat`/`valid`).
  - `extractControlMachineTemplate(referenceRoverNormalized): ControlMachineTemplateAsset`
  - `validateControlCategorySubmission(submission, referenceControlTemplateHash): ControlCategoryValidationResult`

### 2.2 Replay v2 Binary Format, Codec & Interpolation (`@forge-arena/replay`)

- **Binary Layout (`packages/replay/src/types.ts`, `packages/replay/src/codec.ts`)** (all integers little-endian):
  - **Header Prefix (20 bytes, `REPLAY_V2_HEADER_PREFIX_BYTES = 20`)**:
    - `[0..11]`: `REPLAY_V2_MAGIC = 'FORGE-RPL2\0\0'` (12 bytes)
    - `[12..15]`: `version: u32` (`REPLAY_V2_VERSION = 2`)
    - `[16..19]`: `headerJsonLen: u32`
  - **Header JSON (`headerJsonLen` bytes)**: UTF-8 RFC 8785 JCS (`ReplayHeaderMetadata`).
  - **Chunks (0..N concatenated, max `REPLAY_MAX_SNAPSHOTS_PER_CHUNK = 60` snapshots/chunk, `REPLAY_CODEC_RAW = 0` or `REPLAY_CODEC_RLE = 1`)**:
    - 8-byte raw chunk header (`REPLAY_V2_CHUNK_RAW_HEADER_BYTES = 8`): `[u32 snapshotCount][u32 reservedZero = 0]`.
    - Per-snapshot stride (`computeSnapshotByteLength(bodyCount, continuousJointCount)`):
      `align8(4 + bodyCount * 28) + continuousJointCount * 8` (always `0 mod 8`):
      - `u32 tick` (4 B) + `f32[bodyCount * 7]` (`bodyCount * 28` B) + zero-pad to 8-byte boundary + `f64[continuousJointCount]` (`continuousJointCount * 8` B, exact 8-byte alignment for every snapshot).
  - **Seek Table (`4 + chunkCount * 28` bytes, `REPLAY_V2_SEEK_ENTRY_BYTES = 28`)**:
    - `u32 chunkCount` + entries `[u32 startTick, u32 endTick, u32 byteOffset, u32 storedLength, u32 rawLength, u32 crc32, u32 codecId]`.
  - **Footer (16 bytes, `REPLAY_V2_FOOTER_BYTES = 16`)**:
    - `[u32 seekTableOffset, u32 seekTableByteLength, u32 footerCrc32, u32 0x324C5052 ('RPL2')]`.
  - **Hard Limits**:
    - `MAX_BODY_COUNT = REPLAY_MAX_BODY_COUNT = 48`
    - `MAX_JOINT_COUNT = REPLAY_MAX_JOINT_COUNT = 47`
    - `MAX_RAW_CHUNK_BYTES = REPLAY_MAX_RAW_CHUNK_BYTES = 1_048_576` (1 MiB)
    - `REPLAY_MAX_BYTES = 33_554_432` (32 MiB)
- **Codec API (`packages/replay/src/codec.ts`)**:
  - `new ReplayRecorder(header: ReplayRecorderHeaderInput, options?: ReplayRecorderOptions)`
    - `recordDiagnostic(event: ReplayDiagnosticEvent): boolean`
    - `recordSnapshot(frame: ReplaySnapshotFrame): boolean`
    - `finalize(): ReplayEncodeResult`
  - `parseAndVerifyReplay(bytes: Uint8Array, options?: ParseAndVerifyReplayOptions): ReplayValidationResult` — verifies magic, version, 32 MiB cap, footer magic & CRC32, header schema & `lastRecordedTick` consistency with seek table, non-overlapping chunk bounds, monotonic ticks, per-chunk CRC32, and `MAX_RAW_CHUNK_BYTES` cap.
  - `decodeReplayChunk(bytes: Uint8Array, parsed: ParsedReplayIndex, chunkIndex: number, options?: DecodeReplayChunkOptions): ReplaySnapshotFrame[]` (throws `ReplayChunkDecodeError` on corruption).
  - Utilities: `align8`, `computeSnapshotByteLength`, `compressRle`, `decompressRle`, `crc32`.
- **Interpolation API (`packages/replay/src/interpolator.ts`)**:
  - `ReplayJointKind = 'continuous' | 'limitedHinge' | 'slider'` (`ReplayJointMapEntry.jointKind?: ReplayJointKind`, defaults to `'continuous'`).
  - `new SnapshotInterpolator(jointMap?: readonly ReplayJointMapEntry[], options?: { readonly maxGapTicks?: number })`:
    - `setJointMap(jointMap: readonly ReplayJointMapEntry[]): void`
    - `reset(runId?: string | null): void`
    - `pushSnapshot(frame: ReplaySnapshotFrame, options?: PushSnapshotOptions): PushSnapshotOutcome`
    - `interpolate(renderTick: number, outPosesF32?: Float32Array): InterpolatedPoseResult | null`
    - `getWindow(): { readonly snapA: ReplaySnapshotFrame | null; readonly snapB: ReplaySnapshotFrame | null; readonly runId: string | null }`
  - Stateless helpers: `interpolateSnapshots(snapA, snapB, alphaInput, jointMap?, outPosesF32?)`, `slerpShortestQuat(a, b, alpha)`.
  - Guarantees: exact at `alpha = 0` / `alpha = 1`, shortest-path SLERP, continuous hinge twist reconstruction across `±240°/±400°/±1200°+` and reversals, parent-relative transform propagation for `limitedHinge` and `slider`, automatic reset on seek / `runId` change / body or joint count change / gap `> 12` ticks (`REPLAY_MAX_INTERPOLATION_GAP_TICKS`), and never extrapolates beyond `snapB.tick`.

### 2.3 Scoring, Ranking & Manifests (`@forge-arena/telemetry`)

- **Scoring (`packages/telemetry/src/scoring.ts`)**:
  - `PROVISIONAL_SCORING_CONFIG_V1` (`tRefS: 6`, `eRefJ: 3500`, `cMaxCr: 1000`, weights `40/30/20/10`, `calibrated: false`).
  - `computeCompetitionScore(input: CompetitionScoreInput, config?: ScoringConfig): ScoreBreakdown | null` — returns `null` when `isLab === true` or `isAnomalousReason(reason)`. Uses `timeS = (ticks * dtNumerator) / dtDenominator` (1/120 s, zero wall-clock).
  - `calibrateScoringReferences(samples: readonly CalibrationSample[], options?: CalibrationOptions): ScoringCalibrationResult`
  - `computeScoringConfigHash(config: ScoringConfig): string`
  - `isAnomalousReason(reason)`, `isNormalCompetitionReason(reason)`.
- **Ranking (`packages/telemetry/src/ranking.ts`)**:
  - `evaluateTournamentEntry(entryId: string, expectedCourseHashes: readonly string[], expectedRulesetHash: string, results: readonly RunResult[]): TournamentEntryEvaluation` — returns `EvaluatedRankedEntry` (`status: 'RANKED'`) or `HeldEntry` (`status: 'HELD'` with `holdReasons`).
  - `compareTournamentEntries(a: ComparableTournamentMetrics, b: ComparableTournamentMetrics): -1 | 0 | 1` — exact unrounded f64 lexicographic order: `finishedCount DESC -> meanScore DESC -> meanProgress DESC -> totalTimeS ASC -> totalEnergyJ ASC`.
  - `rankTournamentEntries(entries: readonly TournamentEntryEvaluation[]): TournamentRankingResult` — standard competition tie ranking (`1, 1, 3, ...`), throws `RangeError` if ranked entries mix different `rulesetHash` values (CF09).
- **Manifests & Sanitization (`packages/telemetry/src/manifest.ts`)**:
  - `createPreDeadlineManifest(input: PreDeadlineManifestInput): PreDeadlineManifestBundle`
  - `createSubmissionReceiptManifest(input: SubmissionReceiptManifestInput): SubmissionReceiptManifestBundle`
  - `verifyPostDeadlineReveal(preDeadlineCommitHash: string, revealedManifest: PreDeadlineManifest, courseBundles: readonly CourseRevealBundle[]): PostDeadlineRevealVerification`
  - `sanitizeImportedResult(result): RunResult` — unconditionally sets `verified: false` (CF14).

### 2.4 Web Worker P3 Message Protocol & `window.__FORGE_P3_API__`

Defined in `apps/web-worker/src/p3-headless-handler.ts` (all messages extend Section 10.4 `MessageEnvelope`: `protocolVersion`, `workerEpoch`, `runId`, `requestId`):

| Request `type` (Interface) | Response `type` (Interface) | Pure Handler | Behavior |
|---|---|---|---|
| `p3_generate_course` (`P3GenerateCourseMessage`) | `p3_course_generated` (`P3CourseGeneratedMessage`) | `handleP3GenerateCourse(msg)` | Modes: `'practice'`, `'lab'` (requires `labCourseId`), `'competition-set'` (requires non-zero u32 `seed`). Enforces CF12 on fixed modes. |
| `p3_run` (`P3RunMessage`) | `p3_run_result` (`P3RunResultMessage`) | `handleP3Run(msg, options?: HandleP3RunOptions)` | Validates `courseHash` hex format and match against `msg.course`, enforces CF12 (rejects `seed`), executes `runHeadlessSimulation` (using `options.adapterOverride` or `createTypedFixturePhysicsAdapter`), returns `result`, `replayBytes`, `replayHash`, `checkpointDigests`, `telemetry`, `physicsIntegrationStatus`. |
| `p3_verify_replay` (`P3VerifyReplayMessage`) | `p3_replay_verified` (`P3ReplayVerifiedMessage`) | `handleP3VerifyReplay(msg)` | Runs `parseAndVerifyReplay` (CF10) and optional `expectedReplayHash` comparison. |

Browser integration surface (`apps/web/src/main.ts`, monotonic `++p3ReqSeq` request IDs):
- `window.__FORGE_P3_API__.generateCourse(req, timeoutMs?)` (default 15,000 ms)
- `window.__FORGE_P3_API__.runHeadless(req, timeoutMs?)` (default 30,000 ms)
- `window.__FORGE_P3_API__.verifyReplay(req, timeoutMs?)` (default 15,000 ms)
- `window.__FORGE_P3_API__.getEpoch()`
