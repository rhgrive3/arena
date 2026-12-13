/**
 * FORGE ARENA — P3 Core Unit & Live TS-to-Python Cross-Oracle Tests (Agent 9)
 *
 * Covers:
 * - @forge-arena/tracks (practice-01 byte-exact fixture match, 5-course generator, LAB courses, categories)
 * - @forge-arena/telemetry (envelope-sweep, scoring, ranking, manifest, FORGE-STATE-1, headless runner)
 * - @forge-arena/replay (CRC32, RLE, ReplayRecorder, parseAndVerifyReplay, decodeReplayChunk, SnapshotInterpolator)
 * - apps/web-worker/src/p3-headless-handler.ts (p3_generate_course, p3_run, p3_verify_replay)
 * - Live TS-to-Python cross-oracle verification via `python3 tests/python/verify_p3_oracle.py --verify-json`
 */

import { spawnSync } from 'node:child_process';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CATALOG_HASH,
  TERRAIN_OPEN_1_RULESET_HASH,
} from '@forge-arena/catalog';
import {
  quatMultiply,
  quatNormalize,
  quatRotateVec3,
  QUAT_IDENTITY,
  sha256Hex,
  type Quat, type ReadonlyQuat, type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';
import {
  createCoursePrng,
  mixSeed32,
  normalizeMachine,
  parseBoundedJson,
} from '@forge-arena/protocol';
import {
  align8,
  compressRle,
  computeSnapshotByteLength,
  crc32,
  decodeReplayChunk,
  decompressRle,
  interpolateSnapshots,
  parseAndVerifyReplay,
  ReplayRecorder,
  SnapshotInterpolator,
  type ReplayJointMapEntry,
  type ReplaySnapshotFrame,
} from '@forge-arena/replay';
import {
  calibrateScoringReferences,
  computeColliderMaxDistanceFromPoint,
  computeColliderWorldSupport,
  computeCompetitionScore,
  computeForgeStateDigest,
  computeMachineCom,
  computeScoringConfigHash,
  createPreDeadlineManifest,
  createSubmissionReceiptManifest,
  createTypedFixturePhysicsAdapter,
  decodeForgeStateHeaderAndTags,
  encodeForgeState,
  evaluateSweptInterval,
  evaluateTournamentEntry,
  FORGE_STATE_HEADER_BYTES,
  FORGE_STATE_TAGS,
  P3_PHYSICS_INTEGRATION_STATUS,
  PROVISIONAL_SCORING_CONFIG_V1,
  rankTournamentEntries,
  runHeadlessSimulation,
  sanitizeImportedResult,
  verifyPostDeadlineReveal,
  type BodyKinematicState,
  type EvaluatorColliderSpec,
  type FixtureScenario,
  type ForgeStateSnapshot,
  type RunResult,
} from '@forge-arena/telemetry';
import {
  assertFixedCourseHasNoSeed,
  buildCompetitionCourseFromParams,
  COMPETITION_COURSE_IDS,
  createLabCourse,
  createPractice01Course,
  extractControlMachineTemplate,
  extractDesignControllerAsset,
  FixedCourseSeedError,
  evaluatePiecewiseProfileHeightMm,
  generateCompetitionCourseSet,
  getTerrainGroundHeightM,
  roundHalfAwayFromZero,
  LAB_COURSE_IDS,
  LAB_ENDURANCE_MAX_RUN_TICKS,
  validateControlCategorySubmission,
  validateCourseGeometry,
  validateDesignCategorySubmission,
} from '@forge-arena/tracks';
import {
  handleP3GenerateCourse,
  handleP3Run,
  handleP3VerifyReplay,
  PROTOCOL_VERSION,
} from '@forge-arena/web-worker';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const PRACTICE_01_FIXTURE_PATH = path.join(REPO_ROOT, 'fixtures/tracks/practice-01.json');
const REF_ROVER_FIXTURE_PATH = path.join(REPO_ROOT, 'fixtures/machines/reference-rover.json');
const PYTHON_ORACLE_PATH = path.join(REPO_ROOT, 'tests/python/verify_p3_oracle.py');

function makeHex(byteHex: string): string {
  return byteHex.repeat(32);
}

function makeBody(
  bodyIndex: number,
  pos: Vec3,
  rot: ReadonlyQuat = QUAT_IDENTITY,
  massKg = 10,
): BodyKinematicState {
  return {
    bodyIndex,
    massKg,
    position: pos,
    rotation: rot,
    linvel: [0, 0, 0],
    angvel: [0, 0, 0],
    isSleeping: false,
  };
}

function rotAxisAngle(axis: Vec3, rad: number): Quat {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  const s = Math.sin(rad / 2) / len;
  return quatNormalize([axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(rad / 2)]);
}

function composeTransform(aPos: ReadonlyVec3, aRot: ReadonlyQuat, bPos: ReadonlyVec3, bRot: ReadonlyQuat): { pos: Vec3; rot: Quat } {
  const r = quatRotateVec3(aRot, bPos);
  return {
    pos: [aPos[0] + r[0], aPos[1] + r[1], aPos[2] + r[2]],
    rot: quatNormalize(quatMultiply(aRot, bRot)),
  };
}

function encodeSampleVmTag4Payload(
  registers: readonly bigint[],
  actuatorOutputs: readonly { drive: bigint; brake: bigint }[],
  lastTickDiagFlags: number,
  diagCounts: { divZero: number; modDomain: number; sqrtDomain: number; saturated: number },
): Uint8Array {
  const byteLen = 28 + registers.length * 8 + actuatorOutputs.length * 16;
  const buf = new Uint8Array(byteLen);
  const view = new DataView(buf.buffer);
  let off = 0;
  view.setUint32(off, registers.length, true);
  off += 4;
  for (const r of registers) {
    view.setBigInt64(off, r, true);
    off += 8;
  }
  view.setUint32(off, actuatorOutputs.length, true);
  off += 4;
  for (const act of actuatorOutputs) {
    view.setBigInt64(off, act.drive, true);
    off += 8;
    view.setBigInt64(off, act.brake, true);
    off += 8;
  }
  view.setUint32(off, lastTickDiagFlags >>> 0, true);
  off += 4;
  view.setUint32(off, diagCounts.divZero >>> 0, true);
  off += 4;
  view.setUint32(off, diagCounts.modDomain >>> 0, true);
  off += 4;
  view.setUint32(off, diagCounts.sqrtDomain >>> 0, true);
  off += 4;
  view.setUint32(off, diagCounts.saturated >>> 0, true);
  return buf;
}

describe('@forge-arena/tracks — practice-01, 5-course generator, LAB & categories', () => {
  it('practice-01 matches fixtures/tracks/practice-01.json byte-for-byte and passes geometry validation', () => {
    const bundle = createPractice01Course();
    const fixtureText = fs.readFileSync(PRACTICE_01_FIXTURE_PATH, 'utf8');

    expect(bundle.canonicalJson).toBe(fixtureText);
    expect(bundle.courseHash).toBe(sha256Hex(fixtureText));
    expect(bundle.course.id).toBe('practice-01');
    expect(bundle.course.kind).toBe('practice');
    expect(bundle.course.terrain.samples).toHaveLength(881);
    expect(bundle.course.obstacles).toHaveLength(8);
    expect(bundle.course.gates).toHaveLength(7);
    expect(bundle.course.gates.every((g) => g.maxHeightM === null)).toBe(true);
    expect(bundle.course.gates[6]?.isGoal).toBe(true);
    expect(bundle.course.gates[6]?.sM).toBe(40);
    expect(bundle.course.terrain.totalLengthM).toBe(44);

    const geom = validateCourseGeometry(bundle.course);
    expect(geom.ok).toBe(true);
    expect(geom.errors).toEqual([]);
    expect(geom.minRockPassableGapM).toBeGreaterThan(0.5);
  });

  it('generates deterministic 5-course competition sets with valid geometry across calibration/validation seeds', () => {
    const set1a = generateCompetitionCourseSet(1, buildCompetitionCourseFromParams);
    const set1b = generateCompetitionCourseSet(1, buildCompetitionCourseFromParams);
    const set2 = generateCompetitionCourseSet(2, buildCompetitionCourseFromParams);

    expect(set1a.setHash).toBe(set1b.setHash);
    expect(set1a.setHash).not.toBe(set2.setHash);
    expect(set1a.courses.map((c) => c.course.id)).toEqual([...COMPETITION_COURSE_IDS]);

    // Check wet material overrides on grip (4..20m) and mixed (14..20m)
    const grip = set1a.courses.find((c) => c.course.id === 'grip')!.course;
    const mixed = set1a.courses.find((c) => c.course.id === 'mixed')!.course;
    const gripMidSample = grip.terrain.samples.find((s) => s.sMm === 10000)!;
    const mixedUpSample = mixed.terrain.samples.find((s) => s.sMm === 8000)!;
    const mixedDownSample = mixed.terrain.samples.find((s) => s.sMm === 16000)!;
    expect(gripMidSample.material).toBe('wet');
    expect(mixedUpSample.material).toBe('asphalt');
    expect(mixedDownSample.material).toBe('wet');

    for (const seed of [1, 2, 3, 101, 102, 103]) {
      const generated = generateCompetitionCourseSet(seed, buildCompetitionCourseFromParams);
      for (const c of generated.courses) {
        const geom = validateCourseGeometry(c.course);
        expect(geom.ok, `seed=${seed} course=${c.course.id}: ${geom.errors.join('; ')}`).toBe(true);
      }
    }

    expect(() => generateCompetitionCourseSet(0, buildCompetitionCourseFromParams)).toThrow();
    expect(() => assertFixedCourseHasNoSeed({ courseId: 'practice-01', seed: 1 })).toThrow(
      FixedCourseSeedError,
    );
  });

  it('builds all 4 LAB courses with exact rules and endurance 600s tick cap', () => {
    expect(LAB_COURSE_IDS).toEqual(['lab-flat', 'lab-hill', 'lab-contact-step', 'lab-endurance']);
    for (const id of LAB_COURSE_IDS) {
      const bundle = createLabCourse(id);
      expect(bundle.course.kind).toBe('lab');
      expect(bundle.course.id).toBe(id);
      expect(validateCourseGeometry(bundle.course).ok).toBe(true);
    }
    const endurance = createLabCourse('lab-endurance');
    expect(endurance.course.limits.maxRunTicks).toBe(LAB_ENDURANCE_MAX_RUN_TICKS);
    expect(endurance.course.limits.longitudinalBoundsM).toEqual([0, 44]);
    const contactStep = createLabCourse('lab-contact-step');
    expect(contactStep.course.obstacles).toHaveLength(1);
    expect(contactStep.course.obstacles[0]?.id).toBe('step');
  });

  it('validates DESIGN fixed controller and CONTROL fixed machine category submissions', () => {
    const raw = fs.readFileSync(REF_ROVER_FIXTURE_PATH, 'utf8');
    const parsed = parseBoundedJson(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const refMachine = normalizeMachine(parsed.value as never);

    const designAsset = extractDesignControllerAsset(refMachine);
    const designOk = validateDesignCategorySubmission(refMachine, designAsset.designControllerHash);
    expect(designOk.ok).toBe(true);

    // Mutate controller in DESIGN -> must reject
    const mutatedController = {
      ...refMachine,
      controller: {
        ...refMachine.controller,
        program: [...refMachine.controller.program, { op: 'const' as const, d: 0, value: 0 }],
      },
    };
    const designBad = validateDesignCategorySubmission(mutatedController, designAsset.designControllerHash);
    expect(designBad.ok).toBe(false);

    const controlAsset = extractControlMachineTemplate(refMachine);
    const controlOk = validateControlCategorySubmission(refMachine, controlAsset.controlTemplateHash);
    expect(controlOk.ok).toBe(true);

    // Mutate part in CONTROL -> must reject
    const mutatedParts = {
      ...refMachine,
      parts: refMachine.parts.slice(0, -1),
    };
    const controlBad = validateControlCategorySubmission(mutatedParts, controlAsset.controlTemplateHash);
    expect(controlBad.ok).toBe(false);

    // MINOR-5: DESIGN wheel lateral check must be relative to translated chassis, not world X=0
    const translatedMachine = {
      ...refMachine,
      parts: refMachine.parts.map((part) => ({
        ...part,
        pose: {
          ...part.pose,
          p: [part.pose.p[0] + 2.5, part.pose.p[1], part.pose.p[2]] as Vec3,
        },
      })),
    };
    const designTranslated = validateDesignCategorySubmission(
      translatedMachine,
      designAsset.designControllerHash,
    );
    expect(designTranslated.ok, designTranslated.errors.join('; ')).toBe(true);
  });

  it('rounds half-away-from-zero safely at IEEE-754 boundary (MINOR-1)', () => {
    expect(roundHalfAwayFromZero(0.49999999999999994)).toBe(0);
    expect(roundHalfAwayFromZero(-0.49999999999999994)).toBe(0);
    expect(roundHalfAwayFromZero(0.5)).toBe(1);
    expect(roundHalfAwayFromZero(-0.5)).toBe(-1);
    expect(roundHalfAwayFromZero(196.5)).toBe(197);
    expect(roundHalfAwayFromZero(-196.5)).toBe(-197);
  });
});

describe('@forge-arena/telemetry — envelope, scoring, ranking, manifest, digest & headless runner', () => {
  it('computes exact COM, world support, envelope distance, and swept intervals', () => {
    const b0 = makeBody(0, [0, 0.5, -2.0], QUAT_IDENTITY, 10);
    const b1 = makeBody(1, [1.0, 0.5, -2.0], QUAT_IDENTITY, 10);
    const com = computeMachineCom([b0, b1]);
    expect(com).toEqual([0.5, 0.5, -2.0]);

    const boxCol: EvaluatorColliderSpec = {
      colliderIndex: 0,
      bodyIndex: 0,
      localPosition: [0, 0, 0],
      localRotation: QUAT_IDENTITY,
      shape: { kind: 'box', halfExtents: [0.5, 1.0, 1.5] },
    };
    const originBody = makeBody(0, [0, 0, 0], QUAT_IDENTITY, 10);
    const d0 = computeColliderMaxDistanceFromPoint(originBody, boxCol, [0, 0, 0]);
    expect(d0).toBeCloseTo(Math.sqrt(3.5), 12);

    // Rotation invariance around COM
    const rotBody = makeBody(0, [0, 0, 0], rotAxisAngle([1, 2, 3], 1.234), 10);
    const dRot = computeColliderMaxDistanceFromPoint(rotBody, boxCol, [0, 0, 0]);
    expect(dRot).toBeCloseTo(d0, 12);

    const sup = computeColliderWorldSupport(b0, {
      colliderIndex: 1,
      bodyIndex: 0,
      localPosition: [0, 0, 0],
      localRotation: QUAT_IDENTITY,
      shape: { kind: 'sphere', radius: 0.25 },
    });
    expect(sup.minX).toBeCloseTo(-0.25, 12);
    expect(sup.maxX).toBeCloseTo(0.25, 12);
    expect(sup.minS).toBeCloseTo(1.75, 12);
    expect(sup.maxS).toBeCloseTo(2.25, 12);

    const course = createPractice01Course().course;
    const sweep = evaluateSweptInterval(
      [b0],
      [makeBody(0, [0, 0.5, -2.5], QUAT_IDENTITY, 10)],
      [boxCol],
      course.limits,
    );
    expect(sweep.outOfBounds).toBe(false);
    expect(sweep.envelopeViolated).toBe(true); // sqrt(3.5) ~= 1.8708 > 1.751
  });

  it('computes Spec 8.3/9.1 worked scoring example, LAB null score, calibration & manifest commit-reveal', () => {
    const worked = computeCompetitionScore({
      reason: 'FINISHED',
      progress: 1,
      ticks: 7200, // 60s @ 120Hz
      energyJ: 12000,
      costCr: 430,
    });
    expect(worked).not.toBeNull();
    expect(worked!.score).toBeCloseTo(52.94340175953079, 12);

    expect(
      computeCompetitionScore({
        reason: 'FINISHED',
        progress: 1,
        ticks: 600,
        energyJ: 1000,
        costCr: 400,
        isLab: true,
      }),
    ).toBeNull();

    const cal = calibrateScoringReferences([
      { timeS: 10, energyJ: 2500, costCr: 300, finished: true },
      { timeS: 20, energyJ: 4500, costCr: 600, finished: true },
      { timeS: 45, energyJ: 9000, costCr: 900, finished: true },
    ]);
    expect(cal.meetsAllCriteria).toBe(true);
    expect(cal.config.calibrated).toBe(true);
    expect(cal.configHash).toBe(computeScoringConfigHash(cal.config));

    // Manifest commit-reveal
    const set = generateCompetitionCourseSet(1, buildCompetitionCourseFromParams);
    const commit = createPreDeadlineManifest({
      tournamentId: 'tour-p3-unit',
      rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
      catalogHash: CATALOG_HASH,
      engineHash: makeHex('aa'),
      simCoreHash: makeHex('bb'),
      generatorHash: makeHex('cc'),
      courseHashes: set.courses.map((c) => c.courseHash),
      saltHex: makeHex('11'),
    });
    const receipt = createSubmissionReceiptManifest({
      deadlineIso: '2026-12-31T23:59:59Z',
      preDeadlineCommitHash: commit.commitHash,
      submissions: [
        {
          rawMachineHash: makeHex('01'),
          machineHash: makeHex('02'),
          physicsHash: makeHex('03'),
          modelId: 'model-a',
          trialId: 'trial-1',
        },
      ],
    });
    expect(receipt.receiptHash).toMatch(/^[0-9a-f]{64}$/);

    const revealOk = verifyPostDeadlineReveal(
      commit.commitHash,
      commit.manifest,
      set.courses.map((c) => c.canonicalJson),
    );
    expect(revealOk.valid).toBe(true);

    const revealTampered = verifyPostDeadlineReveal(
      commit.commitHash,
      commit.manifest,
      [...set.courses.slice(0, 4).map((c) => c.canonicalJson), '{}'],
    );
    expect(revealTampered.valid).toBe(false);
    expect(revealTampered.courseMismatches).toHaveLength(1);
  });

  it('rejects uppercase 64-hex hashes strictly across manifest APIs (Round 4 F-04)', () => {
    const set = generateCompetitionCourseSet(1, buildCompetitionCourseFromParams);
    const upperSalt = makeHex('ab').toUpperCase();
    expect(() =>
      createPreDeadlineManifest({
        tournamentId: 'tour-upper',
        rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
        catalogHash: CATALOG_HASH,
        engineHash: makeHex('aa'),
        simCoreHash: makeHex('bb'),
        generatorHash: makeHex('cc'),
        courseHashes: set.courses.map((c) => c.courseHash),
        saltHex: upperSalt,
      }),
    ).toThrow(RangeError);

    const validCommit = createPreDeadlineManifest({
      tournamentId: 'tour-lower',
      rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
      catalogHash: CATALOG_HASH,
      engineHash: makeHex('aa'),
      simCoreHash: makeHex('bb'),
      generatorHash: makeHex('cc'),
      courseHashes: set.courses.map((c) => c.courseHash),
      saltHex: makeHex('ab'),
    });

    expect(() =>
      createSubmissionReceiptManifest({
        deadlineIso: '2026-12-31T23:59:59Z',
        preDeadlineCommitHash: validCommit.commitHash.toUpperCase(),
        submissions: [],
      }),
    ).toThrow(RangeError);

    const upperReveal = verifyPostDeadlineReveal(
      validCommit.commitHash.toUpperCase(),
      validCommit.manifest,
      set.courses.map((c) => c.canonicalJson),
    );
    expect(upperReveal.valid).toBe(false);
    expect(upperReveal.errors.some((e) => e.includes('preDeadlineCommitHash'))).toBe(true);
  });

  it('encodes FORGE-STATE-1 Tag 1-7 with exact byte layout, -0.0 and q/-q canonicalization', () => {
    const h0 = makeHex('00');
    const vmPayload = encodeSampleVmTag4Payload(
      [1000000n, -500000n],
      [{ drive: 750000n, brake: 0n }],
      0,
      { divZero: 0, modDomain: 0, sqrtDomain: 0, saturated: 0 },
    );
    const snapA: ForgeStateSnapshot = {
      physicsHashHex: h0,
      rulesetHashHex: h0,
      catalogHashHex: h0,
      engineHashHex: h0,
      courseHashHex: h0,
      simCoreHashHex: h0,
      phase: 1,
      tick: 120,
      bodies: [
        {
          bodyIndex: 0,
          massKg: 10,
          position: [-0.0, 0.5, -2.0],
          rotation: [0, 0, 0, -1],
          linvel: [0, -0.0, -1.5],
          angvel: [0, 0, 0],
          isSleeping: false,
        },
      ],
      joints: [{ jointIndex: 0, positionOrAngle: 1.25, velocity: 0.5, unwrappedAngle: 7.533185307179586 }],
      power: {
        batteryRemainingJ: 350000,
        cumulativeEnergyJ: 10000,
        actuators: [{ command: 0.75, actualCurrentA: 12.5, passiveBrake: 0 }],
      },
      vmTag4Payload: vmPayload,
      contacts: [{ latchedContact: true, contactNow: false }],
      courseProgress: {
        progressDistanceM: 12.5,
        originM: 2.0,
        maxProjectionM: 14.5,
        confirmedGateIndex: 2,
        pendingGate: false,
        outOfBoundsTicks: 0,
        envelopeViolated: false,
        terminationReason: '',
      },
      extensionBytes: new Uint8Array(0),
    };

    const bytesA = encodeForgeState(snapA);
    expect(bytesA.byteLength).toBe(538);
    const decoded = decodeForgeStateHeaderAndTags(bytesA);
    expect(decoded.header.tick).toBe(120);
    expect(decoded.header.phase).toBe(1);
    expect(decoded.sections.map((s) => s.tag)).toEqual([
      FORGE_STATE_TAGS.BODIES,
      FORGE_STATE_TAGS.JOINTS,
      FORGE_STATE_TAGS.POWER_AND_ACTUATORS,
      FORGE_STATE_TAGS.CONTROLLER_VM,
      FORGE_STATE_TAGS.CONTACTS,
      FORGE_STATE_TAGS.COURSE_PROGRESS_AND_RULES,
      FORGE_STATE_TAGS.EXTENSION_STATE,
    ]);
    expect(FORGE_STATE_HEADER_BYTES).toBe(211);

    const snapB: ForgeStateSnapshot = {
      ...snapA,
      bodies: [
        {
          ...snapA.bodies[0]!,
          position: [0.0, 0.5, -2.0],
          rotation: [0, 0, 0, 1],
          linvel: [0, 0.0, -1.5],
        },
      ],
    };
    expect(computeForgeStateDigest(snapA)).toBe(computeForgeStateDigest(snapB));
  });

  it('runs deterministic headless simulations with honest P3_TYPED_FIXTURE provenance and sanitizeImportedResult', () => {
    const practice = createPractice01Course();
    const adapter = createTypedFixturePhysicsAdapter({
      scenario: 'clean-finish',
      spawnSM: practice.course.startPose.spawnSM,
      spawnGroundYM: practice.course.startPose.groundYM,
      goalSM: 40,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(practice.course.terrain, sM),
    });

    const out = runHeadlessSimulation({
      runId: 'unit-clean-01',
      course: practice.course,
      courseHash: practice.courseHash,
      adapter,
      hashes: {
        rawMachineHash: makeHex('11'),
        machineHash: makeHex('22'),
        physicsHash: makeHex('33'),
        rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
        catalogHash: CATALOG_HASH,
      },
      recordReplay: true,
      recordTelemetry: true,
    });
    adapter.dispose();

    expect(out.result.reason).toBe('FINISHED');
    expect(out.result.score).not.toBeNull();
    expect(out.result.score!).toBeGreaterThan(40);
    expect(out.result.verified).toBe(false);
    expect(out.result.physicsBackend).toBe('P3_TYPED_FIXTURE');
    expect(out.result.officialPhysicsConnected).toBe(false);
    expect(out.replay).not.toBeNull();
    expect(out.result.replayHash).toBe(out.replay!.replayHash);
    expect(out.telemetry.length).toBeGreaterThan(0);

    // CF14 sanitization never trusts imported verified: true
    const forged = { ...out.result, verified: true } as unknown as RunResult;
    const sanitized = sanitizeImportedResult(forged);
    expect(sanitized.verified).toBe(false);
  });

  it('rejects FORGE-STATE-1 Tag 4 payloads shorter than 28 bytes (MINOR-9)', () => {
    const h0 = makeHex('00');
    const baseSnap: Omit<ForgeStateSnapshot, 'vmTag4Payload'> = {
      physicsHashHex: h0,
      rulesetHashHex: h0,
      catalogHashHex: h0,
      engineHashHex: h0,
      courseHashHex: h0,
      simCoreHashHex: h0,
      phase: 1,
      tick: 1,
      bodies: [makeBody(0, [0, 0.5, -2.0], QUAT_IDENTITY, 10)],
      joints: [],
      power: { batteryRemainingJ: 100000, cumulativeEnergyJ: 0, actuators: [] },
      contacts: [],
      courseProgress: {
        progressDistanceM: 0,
        originM: 2,
        maxProjectionM: 2,
        confirmedGateIndex: -1,
        pendingGate: false,
        outOfBoundsTicks: 0,
        envelopeViolated: false,
        terminationReason: '',
      },
      extensionBytes: new Uint8Array(0),
    };
    expect(() => encodeForgeState({ ...baseSnap, vmTag4Payload: new Uint8Array(0) })).toThrow(RangeError);
    expect(() => encodeForgeState({ ...baseSnap, vmTag4Payload: new Uint8Array(27) })).toThrow(RangeError);
  });

  it('produces schema-valid Replay v2 passing parseAndVerifyReplay for EVERY TypedFixtureScenario (MAJOR-1)', () => {
    const practice = createPractice01Course();
    const allScenarios: readonly FixtureScenario[] = [
      'clean-finish',
      'slow-finish',
      'high-energy-finish',
      'oob-lateral-intermittent',
      'oob-lateral-intermittent-safe',
      'oob-lateral-cumulative',
      'fall-below-y',
      'envelope-violation',
      'reverse-gate-crossing',
      'multi-gate-single-tick',
      'jump-flyover-open',
      'jump-flyover-contact-step',
      'contact-step-touch',
      'numerical-failure',
      'vm-error',
      'settling-drift-failure',
      'lab-endurance-shuttle',
      'max-scale-48-160-47',
    ];

    const hashes = {
      rawMachineHash: makeHex('11'),
      machineHash: makeHex('22'),
      physicsHash: makeHex('33'),
      rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
      catalogHash: CATALOG_HASH,
    };

    for (const scenario of allScenarios) {
      const adapter = createTypedFixturePhysicsAdapter({
        scenario,
        spawnSM: practice.course.startPose.spawnSM,
        spawnGroundYM: practice.course.startPose.groundYM,
        goalSM: 40,
        groundHeightAtS: (sM) => getTerrainGroundHeightM(practice.course.terrain, sM),
        ...(scenario === 'slow-finish' ? { speedMps: 4.0 } : {}),
      });
      try {
        const out = runHeadlessSimulation({
          runId: `major1-all-${scenario}`,
          course: practice.course,
          courseHash: practice.courseHash,
          adapter,
          hashes,
          recordReplay: true,
          recordTelemetry: false,
          shouldAbort:
            scenario === 'lab-endurance-shuttle'
              ? (phase, tick) => phase === 1 && tick >= 240
              : undefined,
        });
        expect(out.replay, `scenario=${scenario} replay missing`).not.toBeNull();
        const verified = parseAndVerifyReplay(out.replay!.bytes);
        expect(
          verified.ok,
          `scenario=${scenario} failed parseAndVerifyReplay: ${!verified.ok ? `${verified.error.code}: ${verified.error.message}` : ''}`,
        ).toBe(true);
      } finally {
        adapter.dispose();
      }
    }
  });
});

describe('@forge-arena/replay — CRC32, RLE, ReplayRecorder, verify, lazy decode & interpolator', () => {
  it('matches IEEE 802.3 CRC32 check vector and round-trips RLE & Replay v2 chunks', () => {
    const checkBytes = new TextEncoder().encode('123456789');
    expect(crc32(checkBytes)).toBe(0xcbf43926);
    expect(align8(28)).toBe(32);
    expect(computeSnapshotByteLength(48, 47)).toBe(1728);

    const raw = new Uint8Array([1, 2, 3, 7, 7, 7, 7, 7, 7, 4, 5, 0, 0, 0, 0]);
    const comp = compressRle(raw);
    const decomp = decompressRle(comp, raw.length);
    expect(decomp).toEqual(raw);

    const recorder = new ReplayRecorder({
      physicsHash: makeHex('01'),
      rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
      catalogHash: CATALOG_HASH,
      engineHash: makeHex('02'),
      courseHash: makeHex('03'),
      simCoreHash: makeHex('04'),
      bodyCount: 2,
      continuousJointCount: 1,
      bodyMap: [
        { bodyIndex: 0, rootPartId: 'chassis', parts: [{ partId: 'chassis', localPos: [0, 0, 0], localQuat: QUAT_IDENTITY }] },
        { bodyIndex: 1, rootPartId: 'wheel', parts: [{ partId: 'wheel', localPos: [0, 0, 0], localQuat: QUAT_IDENTITY }] },
      ],
      jointMap: [
        {
          jointIndex: 0,
          jointId: 'j0',
          parentBodyIndex: 0,
          childBodyIndex: 1,
          anchorA: [0.3, 0, 0],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
          axisB: [1, 0, 0],
          bindFrameA: QUAT_IDENTITY,
          bindFrameB: QUAT_IDENTITY,
          treeOrder: 0,
        },
      ],
    });

    for (let i = 0; i < 65; i++) {
      const tick = i * 4;
      recorder.recordSnapshot({
        tick,
        posesF32: new Float32Array([0, 0.5, -i * 0.1, 0, 0, 0, 1, 0.3, 0.5, -i * 0.1, 0, 0, 0, 1]),
        continuousAnglesF64: new Float64Array([i * 0.5]),
      });
    }
    const encoded = recorder.finalize();
    expect(encoded.chunkCount).toBe(2); // 60 + 5
    expect(encoded.snapshotCount).toBe(65);
    expect(encoded.truncated).toBe(false);

    const parsed = parseAndVerifyReplay(encoded.bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.index.replayHash).toBe(encoded.replayHash);
    expect(parsed.index.seekTable).toHaveLength(2);

    const chunk0 = decodeReplayChunk(encoded.bytes, parsed.index, 0);
    const chunk1 = decodeReplayChunk(encoded.bytes, parsed.index, 1);
    expect(chunk0).toHaveLength(60);
    expect(chunk1).toHaveLength(5);
    expect(chunk1[4]!.tick).toBe(256);
    expect(chunk1[4]!.continuousAnglesF64[0]).toBeCloseTo(32.0, 12);

    // Quick interpolator smoke check
    const interp = new SnapshotInterpolator(parsed.index.header.jointMap);
    interp.pushSnapshot(chunk0[0]!);
    interp.pushSnapshot(chunk0[1]!);
    const mid = interp.interpolate(2);
    expect(mid).not.toBeNull();
    expect(mid!.alpha).toBeCloseTo(0.5, 12);
  });

  it('guards clamp01(NaN) in interpolateSnapshots and returns finite pose without throwing (Round 4 F-05)', () => {
    const snapA: ReplaySnapshotFrame = {
      tick: 0,
      posesF32: new Float32Array([0, 0.5, -2.0, 0, 0, 0, 1]),
      continuousAnglesF64: new Float64Array([0.25]),
    };
    const snapB: ReplaySnapshotFrame = {
      tick: 4,
      posesF32: new Float32Array([1, 0.6, -3.0, 0, Math.sin(0.2), 0, Math.cos(0.2)]),
      continuousAnglesF64: new Float64Array([1.25]),
    };
    const out = interpolateSnapshots(snapA, snapB, Number.NaN, []);
    expect(out.alpha).toBe(0);
    for (let i = 0; i < out.posesF32.length; i++) {
      expect(Number.isFinite(out.posesF32[i]!)).toBe(true);
    }
    expect(Number.isFinite(out.continuousAnglesF64[0]!)).toBe(true);
    expect(out.posesF32[0]).toBeCloseTo(0, 6);
    expect(out.posesF32[2]).toBeCloseTo(-2.0, 6);
  });

  it('enforces pendingP3Requests cleanup on worker restart, monotonic runHeadless reqId, and duplicate-ID guard in apps/web/src/main.ts (Round 4 F-02)', () => {
    const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/src/main.ts'), 'utf8');
    expect(mainSrc).toContain("code: 'WORKER_RESTARTED'");
    expect(mainSrc).toContain('pendingP3Requests.clear();');
    expect(mainSrc).toContain('const reqId = req.requestId ?? `p3-run-${req.runId}-${++p3ReqSeq}`;');
    const dupGuards = mainSrc.match(/if \(pendingP3Requests\.has\(reqId\)\)/g) ?? [];
    expect(dupGuards.length).toBe(3);
    const dupCodes = mainSrc.match(/code: 'DUPLICATE_REQUEST_ID'/g) ?? [];
    expect(dupCodes.length).toBe(3);
  });

  it('enforces byte budget by dropping diagnostics first and truncating cleanly if exceeded', () => {
    const recorder = new ReplayRecorder(
      {
        physicsHash: makeHex('01'),
        rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
        catalogHash: CATALOG_HASH,
        engineHash: makeHex('02'),
        courseHash: makeHex('03'),
        simCoreHash: makeHex('04'),
        bodyCount: 2,
        continuousJointCount: 1,
        bodyMap: [
          { bodyIndex: 0, rootPartId: 'b0', parts: [] },
          { bodyIndex: 1, rootPartId: 'b1', parts: [] },
        ],
        jointMap: [],
      },
      { maxBytes: 1400 },
    );
    for (let i = 0; i < 40; i++) {
      recorder.recordDiagnostic({ tick: i * 4, kind: 'diag', message: 'x'.repeat(32) });
      recorder.recordSnapshot({
        tick: i * 4,
        posesF32: new Float32Array([i * 0.1, 0.5, -i * 0.2, 0, 0, 0, 1, 0.2, 0.3, -i * 0.1, 0, 0, 0, 1]),
        continuousAnglesF64: new Float64Array([i * 0.7]),
      });
    }
    const encoded = recorder.finalize();
    expect(encoded.bytes.byteLength).toBeLessThanOrEqual(1400);
    expect(encoded.droppedDiagnostics).toBe(true);
    expect(encoded.truncated).toBe(true);

    const parsed = parseAndVerifyReplay(encoded.bytes);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.index.header.truncated).toBe(true);
      expect(parsed.warnings.length).toBeGreaterThan(0);
    }
  });

  it('returns false from ReplayRecorder.recordSnapshot on the exact snapshot that triggers flush truncation (MINOR-8)', () => {
    const recorder = new ReplayRecorder(
      {
        physicsHash: makeHex('01'),
        rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
        catalogHash: CATALOG_HASH,
        engineHash: makeHex('02'),
        courseHash: makeHex('03'),
        simCoreHash: makeHex('04'),
        bodyCount: 2,
        continuousJointCount: 1,
        bodyMap: [
          { bodyIndex: 0, rootPartId: 'b0', parts: [] },
          { bodyIndex: 1, rootPartId: 'b1', parts: [] },
        ],
        jointMap: [],
      },
      // Tight cap that fits header+footer (~600B) + 0 full 60-snapshot chunks (~4328B)
      { maxBytes: 1500, enableCompression: false },
    );

    const results: boolean[] = [];
    for (let i = 0; i < 62; i++) {
      const accepted = recorder.recordSnapshot({
        tick: i * 4,
        posesF32: new Float32Array([i * 0.1, 0.5, -i * 0.2, 0, 0, 0, 1, 0.2, 0.3, -i * 0.1, 0, 0, 0, 1]),
        continuousAnglesF64: new Float64Array([i * 0.5]),
      });
      results.push(accepted);
    }

    // 60th snapshot (index 59) triggers flushPendingChunk(), which exceeds maxBytes and truncates -> must return false
    expect(results[59]).toBe(false);
    expect(results[60]).toBe(false);
    expect(results[61]).toBe(false);

    const encoded = recorder.finalize();
    expect(encoded.truncated).toBe(true);
    expect(encoded.bytes.byteLength).toBeLessThanOrEqual(1500);
    const verified = parseAndVerifyReplay(encoded.bytes);
    expect(verified.ok).toBe(true);
  });
});

describe('apps/web-worker/src/p3-headless-handler.ts', () => {
  it('handles p3_generate_course, p3_run, and p3_verify_replay cleanly including CF12 and CF10 errors', () => {
    const genPractice = handleP3GenerateCourse({
      type: 'p3_generate_course',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: null,
      mode: 'practice',
    });
    expect(genPractice.status).toBe('OK');
    expect(genPractice.courses).toHaveLength(1);

    // CF12: seed on practice course rejected
    const genPracticeSeed = handleP3GenerateCourse({
      type: 'p3_generate_course',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: null,
      mode: 'practice',
      seed: 1,
    });
    expect(genPracticeSeed.status).toBe('INVALID_INPUT');
    expect(genPracticeSeed.error).toContain('must not receive a seed');

    // Competition set generation
    const genComp = handleP3GenerateCourse({
      type: 'p3_generate_course',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: null,
      mode: 'competition-set',
      seed: 1,
    });
    expect(genComp.status).toBe('OK');
    expect(genComp.courses).toHaveLength(5);
    expect(genComp.setHash).toMatch(/^[0-9a-f]{64}$/);

    // p3_run on fixed practice-01
    const practiceBundle = genPractice.courses[0]!;
    const runRes = handleP3Run({
      type: 'p3_run',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'handler-run-1',
      course: practiceBundle.course,
      courseHash: practiceBundle.courseHash,
      fixtureScenario: 'clean-finish',
      recordReplay: true,
      recordTelemetry: true,
    });
    expect(runRes.status).toBe('OK');
    expect(runRes.result?.reason).toBe('FINISHED');
    expect(runRes.replayBytes).toBeInstanceOf(Uint8Array);
    expect(runRes.physicsIntegrationStatus).toEqual(P3_PHYSICS_INTEGRATION_STATUS);

    // CF12: seed passed to p3_run rejected
    const runSeedReject = handleP3Run({
      type: 'p3_run',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'handler-run-seed-reject',
      course: practiceBundle.course,
      courseHash: practiceBundle.courseHash,
      seed: 42,
    });
    expect(runSeedReject.status).toBe('INVALID_INPUT');
    expect(runSeedReject.result).toBeNull();

    // p3_run with 48-body / 47-joint max-scale fixture produces a schema-valid Replay v2 buffer
    const runReplayRes = handleP3Run({
      type: 'p3_run',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'handler-run-replay-48',
      course: practiceBundle.course,
      courseHash: practiceBundle.courseHash,
      fixtureScenario: 'max-scale-48-160-47',
      fixtureOptions: { speedMps: 10.0 },
      recordReplay: true,
      recordTelemetry: false,
    });
    expect(runReplayRes.status).toBe('OK');
    expect(runReplayRes.replayBytes).toBeInstanceOf(Uint8Array);

    // p3_verify_replay valid & corrupted
    const verifyOk = handleP3VerifyReplay({
      type: 'p3_verify_replay',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'handler-run-replay-48',
      replayBytes: runReplayRes.replayBytes!,
      expectedReplayHash: runReplayRes.replayHash!,
    });
    expect({ status: verifyOk.status, error: verifyOk.error }).toEqual({ status: 'OK', error: null });
    expect(verifyOk.valid).toBe(true);
    expect(verifyOk.hashMatches).toBe(true);

    const corrupted = new Uint8Array(runReplayRes.replayBytes!);
    corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1] ?? 0) ^ 0xff;
    const verifyBad = handleP3VerifyReplay({
      type: 'p3_verify_replay',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'handler-run-1',
      replayBytes: corrupted,
    });
    expect(verifyBad.status).toBe('INVALID_INPUT');
    expect(verifyBad.valid).toBe(false);
    expect(verifyBad.error).not.toBeNull();

    // MINOR-3: handleP3Run rejects malformed (non-hex / uppercase / short) and mismatched courseHash
    const badHexRun = handleP3Run({
      type: 'p3_run',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'handler-bad-hex-hash',
      course: practiceBundle.course,
      courseHash: 'z'.repeat(64),
      fixtureScenario: 'clean-finish',
    });
    expect(badHexRun.status).toBe('INVALID_INPUT');
    expect(badHexRun.result).toBeNull();

    const upperHexRun = handleP3Run({
      type: 'p3_run',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'handler-upper-hex-hash',
      course: practiceBundle.course,
      courseHash: practiceBundle.courseHash.toUpperCase(),
      fixtureScenario: 'clean-finish',
    });
    expect(upperHexRun.status).toBe('INVALID_INPUT');
    expect(upperHexRun.result).toBeNull();

    const mismatchHashRun = handleP3Run({
      type: 'p3_run',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'handler-mismatch-hash',
      course: practiceBundle.course,
      courseHash: makeHex('ff'),
      fixtureScenario: 'clean-finish',
    });
    expect(mismatchHashRun.status).toBe('INVALID_INPUT');
    expect(mismatchHashRun.result).toBeNull();
    expect(mismatchHashRun.error).toContain('courseHash mismatch');
  });
});

describe('Live TS-to-Python Cross-Oracle Verification (verify_p3_oracle.py)', () => {
  it('achieves bit-exact agreement with Python oracle across PRNG, courses, envelope, scoring, stateDigest, and replay', () => {
    // 1. PRNG draws
    const prngCases: Array<Record<string, unknown>> = [{ seed: 0, expectError: true }];
    for (const seed of [1, 42, 101, 0xffffffff]) {
      const mixedSeed = mixSeed32(seed);
      const rng = createCoursePrng(seed);
      const u32Draws: number[] = [];
      for (let i = 0; i < 8; i++) {
        u32Draws.push(rng.nextU32());
      }
      const intRanges: Array<[number, number]> = [
        [2000, 2600],
        [-200, 200],
        [50, 80],
        [70, 100],
      ];
      const intDraws = intRanges.map(([lo, hi]) => ({
        lo,
        hi,
        expected: rng.nextInt(lo, hi),
      }));
      prngCases.push({ seed, mixedSeed, u32Draws, intDraws });
    }

    // 2. Courses (practice-01 + 5-course sets for seed=41, seed=1, and seed=101 with full terrain heights)
    const practice = createPractice01Course().course;
    const practicePayload = {
      terrainHeightsMm: practice.terrain.samples.map((s) => s.heightMm),
      obstacles: practice.obstacles.map((o) => ({
        id: o.id,
        xMm: Math.round(o.xM * 1000),
        sMm: Math.round(o.sM * 1000),
        wMm: Math.round(o.widthM * 1000),
        dMm: Math.round(o.depthM * 1000),
        hMm: Math.round(o.heightM * 1000),
        groundMm: Math.round(o.groundYM * 1000),
      })),
    };

    const generatedSets = [
      { seed: 41, includeHeights: true },
      { seed: 1, includeHeights: true },
      { seed: 101, includeHeights: true },
    ].map(({ seed, includeHeights }) => {
      const gen = generateCompetitionCourseSet(seed, buildCompetitionCourseFromParams);
      return {
        seed,
        courses: gen.courses.map((bundle, idx) => {
          const p = gen.params[idx]!;
          return {
            id: bundle.course.id,
            plateauHMm: p.hillHeightMm,
            stepHMm: p.stepHeightMm,
            bPct: p.boxScalePct,
            rPct: p.rockScalePct,
            xJittersMm: { ...p.xJitterMm },
            ...(includeHeights
              ? { terrainHeightsMm: bundle.course.terrain.samples.map((s) => s.heightMm) }
              : {}),
          };
        }),
      };
    });

    // 3. Envelope & Support
    const q1 = rotAxisAngle([1, 2, 3], 0.9);
    const body0 = makeBody(0, [0.1, 0.5, -2.0], q1, 10);
    const body1 = makeBody(1, [0.4, 0.8, -2.4], QUAT_IDENTITY, 10);
    const body2 = makeBody(2, [-0.6, 0.3, -1.7], QUAT_IDENTITY, 10);
    const envCom: Vec3 = [0, 0.5, -2.0];
    const envCols: EvaluatorColliderSpec[] = [
      {
        colliderIndex: 0,
        bodyIndex: 0,
        localPosition: [0, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'box', halfExtents: [0.4, 0.25, 0.5] },
      },
      {
        colliderIndex: 1,
        bodyIndex: 1,
        localPosition: [0, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'cylinderX', halfLength: 0.3, radius: 0.2 },
      },
      {
        colliderIndex: 2,
        bodyIndex: 2,
        localPosition: [0, 0, 0],
        localRotation: QUAT_IDENTITY,
        shape: { kind: 'sphere', radius: 0.25 },
      },
    ];
    const envBodies = [body0, body1, body2];
    let maxDist = 0;
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minS = Number.POSITIVE_INFINITY;
    let maxS = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < envCols.length; i++) {
      const d = computeColliderMaxDistanceFromPoint(envBodies[i]!, envCols[i]!, envCom);
      if (d > maxDist) maxDist = d;
      const sup = computeColliderWorldSupport(envBodies[i]!, envCols[i]!);
      if (sup.minX < minX) minX = sup.minX;
      if (sup.maxX > maxX) maxX = sup.maxX;
      if (sup.minS < minS) minS = sup.minS;
      if (sup.maxS > maxS) maxS = sup.maxS;
    }

    const envelopeCases = [
      {
        com: envCom,
        colliders: [
          { shape: 'box', pos: body0.position, quat: body0.rotation, halfExtents: [0.4, 0.25, 0.5] },
          {
            shape: 'cylinder',
            pos: body1.position,
            quat: body1.rotation,
            radius: 0.2,
            length: 0.6,
            localAxis: [1, 0, 0],
          },
          { shape: 'sphere', pos: body2.position, radius: 0.25 },
        ],
        expectedMaxDist: maxDist,
        expectedViolated: maxDist > 1.751,
        expectedSupportX: [minX, maxX],
        expectedSupportS: [minS, maxS],
      },
    ];

    // 4. Scoring & Ranking
    const scoreInputs = [
      { progress: 1, finished: true, ticks: 7200, energyJ: 12000, costCr: 430 },
      { progress: 1, finished: true, ticks: 720, energyJ: 3500, costCr: 500 },
      { progress: 0.75, finished: false, ticks: 14400, energyJ: 8000, costCr: 300 },
      { progress: 1, finished: true, ticks: 0, energyJ: 0, costCr: 0 },
    ];
    const scoringCases = scoreInputs.map((c) => {
      const res = computeCompetitionScore(
        {
          reason: c.finished ? 'FINISHED' : 'TIME_LIMIT',
          progress: c.progress,
          ticks: c.ticks,
          energyJ: c.energyJ,
          costCr: c.costCr,
        },
        PROVISIONAL_SCORING_CONFIG_V1,
      )!;
      return {
        progress: c.progress,
        finished: c.finished,
        timeS: c.ticks / 120,
        energyJ: c.energyJ,
        costCr: c.costCr,
        expectedScore: res.score,
      };
    });

    const courseHashes = ['a', 'b', 'c', 'd', 'e'].map((ch) => ch.repeat(64));
    const mkRunResult = (
      courseHash: string,
      reason: RunResult['reason'],
      score: number | null,
      progress: number,
      ticks: number,
      energyJ: number,
    ): RunResult => ({
      resultVersion: '1.2',
      runId: `rk-${courseHash.slice(0, 4)}`,
      rawMachineHash: makeHex('01'),
      machineHash: makeHex('02'),
      physicsHash: makeHex('03'),
      simCoreHash: makeHex('04'),
      replayHash: null,
      rulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
      catalogHash: CATALOG_HASH,
      engineHash: makeHex('05'),
      courseHash,
      dtNumerator: 1,
      dtDenominator: 120,
      ticks,
      reason,
      progress,
      energyJ,
      massKg: 18,
      costCr: 430,
      score,
      stateDigest: makeHex('06'),
      verified: false,
      physicsBackend: 'P3_TYPED_FIXTURE',
      officialPhysicsConnected: false,
    });

    const tsRankingEntries = [
      evaluateTournamentEntry(
        'sub_held',
        courseHashes,
        TERRAIN_OPEN_1_RULESET_HASH,
        courseHashes.map((h, i) =>
          i === 4
            ? mkRunResult(h, 'VM_ERROR', null, 0, 100, 0)
            : mkRunResult(h, 'FINISHED', 90, 1, 600, 1000),
        ),
      ),
      evaluateTournamentEntry(
        'sub_dnf4',
        courseHashes,
        TERRAIN_OPEN_1_RULESET_HASH,
        courseHashes.map((h, i) =>
          i === 4
            ? mkRunResult(h, 'TIME_LIMIT', 38, 0.95, 14400, 5000)
            : mkRunResult(h, 'FINISHED', 95, 1, 480, 1000),
        ),
      ),
      evaluateTournamentEntry(
        'sub_fast',
        courseHashes,
        TERRAIN_OPEN_1_RULESET_HASH,
        courseHashes.map((h) => mkRunResult(h, 'FINISHED', 75, 1, 1200, 2500)),
      ),
      evaluateTournamentEntry(
        'sub_slow',
        courseHashes,
        TERRAIN_OPEN_1_RULESET_HASH,
        courseHashes.map((h) => mkRunResult(h, 'FINISHED', 60, 1, 2400, 5000)),
      ),
    ];
    const tsRanked = rankTournamentEntries(tsRankingEntries);

    // 5. FORGE-STATE-1 Digest
    const h0 = makeHex('00');
    const vmPayload = encodeSampleVmTag4Payload(
      [1000000n, -500000n],
      [{ drive: 750000n, brake: 0n }],
      0,
      { divZero: 0, modDomain: 0, sqrtDomain: 0, saturated: 0 },
    );
    const stateSnap: ForgeStateSnapshot = {
      physicsHashHex: h0,
      rulesetHashHex: h0,
      catalogHashHex: h0,
      engineHashHex: h0,
      courseHashHex: h0,
      simCoreHashHex: h0,
      phase: 1,
      tick: 120,
      bodies: [
        {
          bodyIndex: 0,
          massKg: 10,
          position: [0.0, 0.5, -2.0],
          rotation: [0, 0, 0, 1],
          linvel: [0, 0, -1.5],
          angvel: [0, 0, 0],
          isSleeping: false,
        },
      ],
      joints: [{ jointIndex: 0, positionOrAngle: 1.25, velocity: 0.5, unwrappedAngle: 7.533185307179586 }],
      power: {
        batteryRemainingJ: 350000,
        cumulativeEnergyJ: 10000,
        actuators: [{ command: 0.75, actualCurrentA: 12.5, passiveBrake: 0 }],
      },
      vmTag4Payload: vmPayload,
      contacts: [{ latchedContact: true, contactNow: false }],
      courseProgress: {
        progressDistanceM: 12.5,
        originM: 2.0,
        maxProjectionM: 14.5,
        confirmedGateIndex: 2,
        pendingGate: false,
        outOfBoundsTicks: 0,
        envelopeViolated: false,
        terminationReason: '',
      },
      extensionBytes: new Uint8Array(0),
    };
    const encodedStateBytes = encodeForgeState(stateSnap);
    const stateDigestHex = computeForgeStateDigest(stateSnap);

    // 6. Replay CRC32, SHA-256, Size Budgets, Continuous-Hinge Twist Interpolation
    // Use exact binary-representable coordinates & 360° twist (alpha=0.5 -> 180° -> [1,0,0,0])
    // so Float32Array output matches Python float64 oracle within 1e-9.
    const crcSample = new TextEncoder().encode('FORGE-ARENA-P3-CRC32-TEST');
    const parentAPos: Vec3 = [0, 0.5, -1.0];
    const parentARot: ReadonlyQuat = QUAT_IDENTITY;
    const parentBPos: Vec3 = [1.0, 0.5, -2.0];
    const parentBRot: ReadonlyQuat = QUAT_IDENTITY;
    const jointAPos: Vec3 = [0.5, -0.25, 0];
    const jointARot: ReadonlyQuat = QUAT_IDENTITY;
    const jointBPos: Vec3 = [0, 0, 0];
    const jointBRot: ReadonlyQuat = QUAT_IDENTITY;
    const thetaA = 0.0;
    const thetaB = 2 * Math.PI; // 360 deg twist -> midpoint is exact 180 deg [1, 0, 0, 0]
    const pa = composeTransform(parentAPos, parentARot, jointAPos, jointARot);
    const childA = composeTransform(pa.pos, pa.rot, [0, 0, 0], QUAT_IDENTITY);
    const pb = composeTransform(parentBPos, parentBRot, jointAPos, jointARot);
    const childB = composeTransform(pb.pos, pb.rot, [0, 0, 0], QUAT_IDENTITY);

    const snapA: ReplaySnapshotFrame = {
      tick: 0,
      posesF32: new Float32Array([
        ...parentAPos,
        ...parentARot,
        ...childA.pos,
        ...childA.rot,
      ]),
      continuousAnglesF64: new Float64Array([thetaA]),
    };
    const snapB: ReplaySnapshotFrame = {
      tick: 4,
      posesF32: new Float32Array([
        ...parentBPos,
        ...parentBRot,
        ...childB.pos,
        ...childB.rot,
      ]),
      continuousAnglesF64: new Float64Array([thetaB]),
    };
    const jointMap: ReplayJointMapEntry[] = [
      {
        jointIndex: 0,
        jointId: 'wheel0',
        parentBodyIndex: 0,
        childBodyIndex: 1,
        anchorA: jointAPos,
        anchorB: jointBPos,
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        bindFrameA: jointARot,
        bindFrameB: jointBRot,
        treeOrder: 0,
      },
    ];
    const interpMid = interpolateSnapshots(snapA, snapB, 0.5, jointMap);
    const readF32Transform = (arr: Float32Array, idx: number) => ({
      pos: [arr[idx * 7]!, arr[idx * 7 + 1]!, arr[idx * 7 + 2]!],
      quat: [arr[idx * 7 + 3]!, arr[idx * 7 + 4]!, arr[idx * 7 + 5]!, arr[idx * 7 + 6]!],
    });

    const payload = {
      prng: prngCases,
      courses: {
        practice01: practicePayload,
        generatedSets,
      },
      envelope: envelopeCases,
      scoring: {
        cases: scoringCases,
        ranking: {
          submissions: [
            {
              id: 'sub_held',
              results: [
                ...Array(4).fill({ reason: 'FINISHED', score: 90, progress: 1, timeS: 5, energyJ: 1000 }),
                { reason: 'VM_ERROR', score: 0, progress: 0, timeS: 100 / 120, energyJ: 0 },
              ],
            },
            {
              id: 'sub_dnf4',
              results: [
                ...Array(4).fill({ reason: 'FINISHED', score: 95, progress: 1, timeS: 4, energyJ: 1000 }),
                { reason: 'TIME_LIMIT', score: 38, progress: 0.95, timeS: 120, energyJ: 5000 },
              ],
            },
            {
              id: 'sub_fast',
              results: Array(5).fill({ reason: 'FINISHED', score: 75, progress: 1, timeS: 10, energyJ: 2500 }),
            },
            {
              id: 'sub_slow',
              results: Array(5).fill({ reason: 'FINISHED', score: 60, progress: 1, timeS: 20, energyJ: 5000 }),
            },
          ],
          expectedOrder: tsRanked.ranked.map((r) => r.entryId),
          expectedHeld: tsRanked.held.map((h) => h.entryId),
        },
      },
      stateDigests: [
        {
          input: {
            header: {
              physicsHash: h0,
              rulesetHash: h0,
              catalogHash: h0,
              engineHash: h0,
              courseHash: h0,
              simCoreHash: h0,
              phase: 'COMPETITION',
              tick: 120,
            },
            bodies: [
              {
                positionX: 0.0,
                positionY: 0.5,
                positionZ: -2.0,
                rotationX: 0.0,
                rotationY: 0.0,
                rotationZ: 0.0,
                rotationW: 1.0,
                linvelX: 0.0,
                linvelY: 0.0,
                linvelZ: -1.5,
                angvelX: 0.0,
                angvelY: 0.0,
                angvelZ: 0.0,
                isSleeping: false,
              },
            ],
            joints: [{ positionOrAngle: 1.25, velocity: 0.5, unwrappedAngle: 7.533185307179586 }],
            power: {
              batteryRemainingJ: 350000.0,
              cumulativeEnergyJ: 10000.0,
              actuators: [{ command: 0.75, actualCurrentA: 12.5, passiveBrake: 0.0 }],
            },
            vm: {
              registers: [1000000, -500000],
              actuatorOutputs: [{ drive: 750000, brake: 0 }],
              lastTickDiagFlags: 0,
              cumulativeDiagCounts: { divZero: 0, modDomain: 0, sqrtDomain: 0, saturated: 0 },
            },
            contacts: [{ latchedContact: true, contactNow: false }],
            progress: {
              progressDistanceM: 12.5,
              originM: 2.0,
              maxProjectionM: 14.5,
              confirmedGateIndex: 2,
              pendingGate: false,
              outOfBoundsTicks: 0,
              envelopeViolated: false,
              terminationReason: '',
            },
            extension: '',
          },
          expectedHex: stateDigestHex,
          expectedByteLength: encodedStateBytes.byteLength,
        },
      ],
      replays: {
        crc32Cases: [
          {
            dataBase64: btoa(String.fromCharCode(...crcSample)),
            expectedCrc32: crc32(crcSample),
          },
        ],
        sha256Cases: [
          {
            dataBase64: btoa(String.fromCharCode(...crcSample)),
            expectedSha256: sha256Hex(crcSample),
          },
        ],
        sizeBudgets: [
          {
            bodyCount: 48,
            continuousJointCount: 47,
            hz: 30,
            durationS: 120,
            includeTick0: false,
            expectedBytes: computeSnapshotByteLength(48, 47) * 30 * 120,
          },
          {
            bodyCount: 48,
            continuousJointCount: 47,
            hz: 30,
            durationS: 600,
            includeTick0: false,
            expectedBytes: computeSnapshotByteLength(48, 47) * 30 * 600,
          },
        ],
        twistInterpolation: [
          {
            parentA: readF32Transform(snapA.posesF32, 0),
            parentB: readF32Transform(snapB.posesF32, 0),
            childA: readF32Transform(snapA.posesF32, 1),
            childB: readF32Transform(snapB.posesF32, 1),
            jointA: { pos: jointAPos, quat: jointARot },
            jointB: { pos: jointBPos, quat: jointBRot },
            thetaA,
            thetaB,
            alpha: 0.5,
            expectedChildPos: [
              interpMid.posesF32[7]!,
              interpMid.posesF32[8]!,
              interpMid.posesF32[9]!,
            ],
            expectedChildQuat: [
              interpMid.posesF32[10]!,
              interpMid.posesF32[11]!,
              interpMid.posesF32[12]!,
              interpMid.posesF32[13]!,
            ],
          },
        ],
      },
    };

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'fa-p3-oracle-'));
    const tmpFile = path.join(tmpDir, 'ts-export.json');
    try {
      fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
      const proc = spawnSync('python3', [PYTHON_ORACLE_PATH, '--verify-json', tmpFile], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      expect(proc.status, `Python oracle stderr:\n${proc.stderr}\nstdout:\n${proc.stdout}`).toBe(0);
      const parsed = JSON.parse(proc.stdout) as {
        verifyJson: { status: string; errors: string[]; verifiedCounts: Record<string, number> };
      };
      expect(parsed.verifyJson.status).toBe('PASS');
      expect(parsed.verifyJson.errors).toEqual([]);
      expect(parsed.verifyJson.verifiedCounts.prng).toBe(5);
      expect(parsed.verifyJson.verifiedCounts.courses).toBe(4);
      expect(parsed.verifyJson.verifiedCounts.envelope).toBe(1);
      expect(parsed.verifyJson.verifiedCounts.scoring).toBe(5);
      expect(parsed.verifyJson.verifiedCounts.stateDigests).toBe(1);
      expect(parsed.verifyJson.verifiedCounts.replays).toBe(5);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('matches Python oracle exact mm rounding for H_mm multiples of 12 (1200, 1572, 2400) and seed=1 step sample 95 = 197mm (BLOCKER-2)', () => {
    // Verify seed=1 step course has H_mm=1572 and sample 95 (s=4750mm) === 197mm
    const seed1 = generateCompetitionCourseSet(1, buildCompetitionCourseFromParams);
    const stepIdx = seed1.courses.findIndex((c) => c.course.id === 'step');
    expect(stepIdx).toBeGreaterThanOrEqual(0);
    expect(seed1.params[stepIdx]!.hillHeightMm).toBe(1572);
    expect(seed1.courses[stepIdx]!.course.terrain.samples[95]!.heightMm).toBe(197);

    // Compare all 881 samples for H_mm in [1200, 1572, 2400] directly against verify_p3_oracle.py
    const testHeightsMm = [1200, 1572, 2400];
    const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'tests/python'))})
import verify_p3_oracle as oracle
out = {str(h): oracle.sample_terrain_heights_mm(h) for h in ${JSON.stringify(testHeightsMm)}}
print(json.dumps(out))
`;
    const proc = spawnSync('python3', ['-c', pyScript], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(proc.status, `Python oracle stderr:
${proc.stderr}`).toBe(0);
    const oracleHeights = JSON.parse(proc.stdout) as Record<string, number[]>;

    for (const hMm of testHeightsMm) {
      const tsHeights: number[] = [];
      for (let i = 0; i <= 880; i++) {
        tsHeights.push(evaluatePiecewiseProfileHeightMm(i * 50, hMm, 'standard'));
      }
      expect(tsHeights, `Exact mm mismatch for H_mm=${hMm}`).toEqual(oracleHeights[String(hMm)]);
    }
  });
});
