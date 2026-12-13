import { describe, expect, it } from 'vitest';
import { sha256Hex, QUAT_IDENTITY } from '@forge-arena/math';
import {
  REPLAY_MAX_BYTES,
  ReplayRecorder,
  computeSnapshotByteLength,
  decodeReplayChunk,
  parseAndVerifyReplay,
  type ReplayBodyMapEntry,
  type ReplayJointMapEntry,
} from '@forge-arena/replay';
import {
  CourseRulesEvaluator,
  P3_PHYSICS_INTEGRATION_STATUS,
  computeForgeStateDigest,
  createEmptyVmTag4Payload,
  createTypedFixturePhysicsAdapter,
  evaluateSweptInterval,
  runHeadlessSimulation,
  type ForgeStateSnapshot,
  type HeadlessRunHashes,
} from '@forge-arena/telemetry';
import {
  buildCompetitionCourseFromParams,
  createLabCourse,
  createPractice01Course,
  generateCompetitionCourseSet,
  getTerrainGroundHeightM,
  validateCourseGeometry,
} from '@forge-arena/tracks';

interface PercentileStats {
  readonly samples: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
}

function computeStats(samples: readonly number[]): PercentileStats {
  if (samples.length === 0) {
    return { samples: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return Math.round(sorted[idx]! * 1e6) / 1e6;
  };
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) {
    sum += sorted[i]!;
  }
  return {
    samples: sorted.length,
    minMs: Math.round(sorted[0]! * 1e6) / 1e6,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    p99Ms: pick(0.99),
    maxMs: Math.round(sorted[sorted.length - 1]! * 1e6) / 1e6,
    meanMs: Math.round((sum / sorted.length) * 1e6) / 1e6,
  };
}

const BENCH_HASHES: HeadlessRunHashes = {
  rawMachineHash: sha256Hex('p3-bench-raw-machine'),
  machineHash: sha256Hex('p3-bench-machine'),
  physicsHash: sha256Hex('p3-bench-physics'),
  rulesetHash: sha256Hex('p3-bench-ruleset'),
  catalogHash: sha256Hex('p3-bench-catalog'),
};

function buildBodyAndJointMaps(
  bodyCount: number,
  jointCount: number,
): {
  readonly bodyMap: readonly ReplayBodyMapEntry[];
  readonly jointMap: readonly ReplayJointMapEntry[];
} {
  const bodyMap: ReplayBodyMapEntry[] = [];
  for (let b = 0; b < bodyCount; b++) {
    bodyMap.push({
      bodyIndex: b,
      rootPartId: `b${b}`,
      parts: [{ partId: `b${b}`, localPos: [0, 0, 0], localQuat: QUAT_IDENTITY }],
    });
  }
  const jointMap: ReplayJointMapEntry[] = [];
  for (let j = 0; j < jointCount; j++) {
    jointMap.push({
      jointIndex: j,
      jointId: `j${j}`,
      parentBodyIndex: 0,
      childBodyIndex: bodyCount > 1 ? Math.min(j + 1, bodyCount - 1) : 0,
      anchorA: [0, 0, 0],
      anchorB: [0, 0, 0],
      axisA: [1, 0, 0],
      axisB: [1, 0, 0],
      bindFrameA: QUAT_IDENTITY,
      bindFrameB: QUAT_IDENTITY,
      treeOrder: j,
      angleSign: 1,
    });
  }
  return { bodyMap, jointMap };
}

describe('P3 Performance, 600s LAB Long-Duration & Max-Scale Benchmarks', () => {
  it('1. 600s LAB endurance (72,000 ticks @ 120Hz): preserves RunResult & stateDigest under replay truncation and enforces 32 MiB hard cap', () => {
    expect(P3_PHYSICS_INTEGRATION_STATUS.p2Connected).toBe(false);

    const enduranceBundle = createLabCourse('lab-endurance');
    expect(enduranceBundle.course.limits.maxRunTicks).toBe(72000);

    // 1a. Full 600s LAB endurance run (72,000 ticks @ 120Hz) without truncation
    const t0 = performance.now();
    const adapterFull = createTypedFixturePhysicsAdapter({
      scenario: 'lab-endurance-shuttle',
      spawnSM: enduranceBundle.course.startPose.spawnSM,
      spawnGroundYM: enduranceBundle.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(enduranceBundle.course.terrain, sM),
      batteryCapacityJ: 288000, // 80 Wh
      powerW: 480, // Depletes at 600s exactly (tick 72000)
      speedMps: 4.0,
    });
    const singleBodyMaps = buildBodyAndJointMaps(
      adapterFull.getInitialBodies().length,
      adapterFull.continuousJointIndices.length,
    );
    const fullRun = runHeadlessSimulation({
      runId: 'p3-bench-endurance-600s-full',
      course: enduranceBundle.course,
      courseHash: enduranceBundle.courseHash,
      adapter: adapterFull,
      hashes: BENCH_HASHES,
      recordReplay: true,
      replayBodyMap: singleBodyMaps.bodyMap,
      replayJointMap: singleBodyMaps.jointMap,
      recordTelemetry: false,
      digestIntervalTicks: 1200,
    });
    const fullRunMs = performance.now() - t0;
    adapterFull.dispose();

    expect(fullRun.result.officialPhysicsConnected).toBe(false);
    expect(fullRun.result.physicsBackend).toBe('P3_TYPED_FIXTURE');
    expect(fullRun.result.ticks).toBe(72000);
    expect(fullRun.result.reason).toBe('TIME_LIMIT');
    expect(fullRun.result.score).toBeNull();
    expect(fullRun.result.labMetrics?.labMode).toBe('endurance');
    expect(fullRun.result.labMetrics?.enduranceShuttleCount).toBeGreaterThan(20);
    expect(fullRun.result.labMetrics?.enduranceDistanceM).toBeGreaterThan(1000);
    expect(fullRun.replay).not.toBeNull();
    expect(fullRun.replay!.bytes.byteLength).toBeLessThanOrEqual(REPLAY_MAX_BYTES);

    const verifiedFull = parseAndVerifyReplay(fullRun.replay!.bytes);
    expect(verifiedFull.ok).toBe(true);

    // 1b. Identical 600s LAB endurance run with tight replay cap to verify RunResult & stateDigest preservation
    const adapterTrunc = createTypedFixturePhysicsAdapter({
      scenario: 'lab-endurance-shuttle',
      spawnSM: enduranceBundle.course.startPose.spawnSM,
      spawnGroundYM: enduranceBundle.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(enduranceBundle.course.terrain, sM),
      batteryCapacityJ: 288000,
      powerW: 480,
      speedMps: 4.0,
    });
    const truncatedCapBytes = 64 * 1024; // 64 KiB cap to trigger truncation during 600s run
    const truncRun = runHeadlessSimulation({
      runId: 'p3-bench-endurance-600s-full',
      course: enduranceBundle.course,
      courseHash: enduranceBundle.courseHash,
      adapter: adapterTrunc,
      hashes: BENCH_HASHES,
      recordReplay: true,
      replayBodyMap: singleBodyMaps.bodyMap,
      replayJointMap: singleBodyMaps.jointMap,
      replayMaxBytes: truncatedCapBytes,
      recordTelemetry: false,
      digestIntervalTicks: 1200,
    });
    adapterTrunc.dispose();

    expect(truncRun.result.officialPhysicsConnected).toBe(false);
    expect(truncRun.replay).not.toBeNull();
    expect(truncRun.replay!.truncated).toBe(true);
    expect(truncRun.replay!.bytes.byteLength).toBeLessThanOrEqual(truncatedCapBytes);
    expect(truncRun.replay!.lastRecordedTick).not.toBeNull();
    expect(truncRun.replay!.lastRecordedTick!).toBeLessThan(72000);
    expect(truncRun.result.replayStatus?.truncated).toBe(true);
    expect(truncRun.result.replayStatus?.lastRecordedTick).toBe(truncRun.replay!.lastRecordedTick);

    // RunResult and final stateDigest are completely preserved despite replay truncation
    expect(truncRun.result.ticks).toBe(fullRun.result.ticks);
    expect(truncRun.result.reason).toBe(fullRun.result.reason);
    expect(truncRun.result.progress).toBe(fullRun.result.progress);
    expect(truncRun.result.energyJ).toBe(fullRun.result.energyJ);
    expect(truncRun.result.score).toBe(fullRun.result.score);
    expect(truncRun.result.stateDigest).toBe(fullRun.result.stateDigest);
    expect(truncRun.result.labMetrics).toEqual(fullRun.result.labMetrics);

    const verifiedTrunc = parseAndVerifyReplay(truncRun.replay!.bytes);
    expect(verifiedTrunc.ok).toBe(true);
    if (verifiedTrunc.ok) {
      expect(verifiedTrunc.index.header.truncated).toBe(true);
      expect(verifiedTrunc.index.header.lastRecordedTick).toBe(truncRun.replay!.lastRecordedTick);
      const lastChunkIdx = verifiedTrunc.index.seekTable.length - 1;
      expect(verifiedTrunc.index.seekTable[lastChunkIdx]!.endTick).toBe(
        truncRun.replay!.lastRecordedTick,
      );
    }

    // 1c. Exact 32 MiB (33,554,432 bytes) hard-cap stress test at max-scale 48 bodies / 47 joints
    const bodyCount = 48;
    const jointCount = 47;
    const snapBytes = computeSnapshotByteLength(bodyCount, jointCount);
    expect(snapBytes).toBe(1728); // align8(4 + 48*28) + 47*8 = 1352 + 376 = 1728 bytes/snapshot
    const { bodyMap, jointMap } = buildBodyAndJointMaps(bodyCount, jointCount);

    const recorder32MiB = new ReplayRecorder(
      {
        physicsHash: BENCH_HASHES.physicsHash,
        rulesetHash: BENCH_HASHES.rulesetHash,
        catalogHash: BENCH_HASHES.catalogHash,
        engineHash: sha256Hex('p3-bench-engine'),
        courseHash: enduranceBundle.courseHash,
        simCoreHash: sha256Hex('p3-bench-simcore'),
        bodyCount,
        continuousJointCount: jointCount,
        bodyMap,
        jointMap,
        runId: 'p3-bench-32mib-stress',
        snapshotRateHz: 30,
        simTickRateHz: 120,
      },
      // Default 32 MiB hard cap (REPLAY_MAX_BYTES = 33,554,432), raw mode to guarantee > 32 MiB raw stream
      { maxBytes: REPLAY_MAX_BYTES, enableCompression: false },
    );

    // 20,000 snapshots * 1,728 B = 34,560,000 B (> 33,554,432 B = 32 MiB)
    const totalStressSnapshots = 20000;
    const poses = new Float32Array(bodyCount * 7);
    const angles = new Float64Array(jointCount);
    for (let b = 0; b < bodyCount; b++) {
      poses[b * 7 + 6] = 1.0; // unit quat w=1
    }

    const tStressStart = performance.now();
    let acceptedCount = 0;
    let firstDroppedTick: number | null = null;
    for (let i = 0; i < totalStressSnapshots; i++) {
      const tick = i * 4;
      poses[0] = (i % 97) * 0.01;
      poses[2] = -2.0 - (i % 1000) * 0.03;
      angles[0] = i * 0.125;
      const accepted = recorder32MiB.recordSnapshot({
        tick,
        posesF32: poses,
        continuousAnglesF64: angles,
      });
      if (accepted) {
        acceptedCount++;
      } else if (firstDroppedTick === null) {
        firstDroppedTick = tick;
      }
    }
    const encoded32MiB = recorder32MiB.finalize();
    const stressMs = performance.now() - tStressStart;

    expect(REPLAY_MAX_BYTES).toBe(33_554_432);
    expect(totalStressSnapshots * snapBytes).toBeGreaterThan(REPLAY_MAX_BYTES);
    expect(encoded32MiB.bytes.byteLength).toBeLessThanOrEqual(REPLAY_MAX_BYTES);
    expect(encoded32MiB.truncated).toBe(true);
    expect(firstDroppedTick).not.toBeNull();
    expect(encoded32MiB.lastRecordedTick).not.toBeNull();
    expect(encoded32MiB.lastRecordedTick!).toBeLessThan((totalStressSnapshots - 1) * 4);
    expect(acceptedCount).toBeLessThan(totalStressSnapshots);

    // parseAndVerifyReplay must accept the cleanly truncated 32 MiB replay
    const verified32MiB = parseAndVerifyReplay(encoded32MiB.bytes);
    expect(verified32MiB.ok).toBe(true);
    if (verified32MiB.ok) {
      expect(verified32MiB.index.totalBytes).toBe(encoded32MiB.bytes.byteLength);
      expect(verified32MiB.index.header.truncated).toBe(true);
      expect(verified32MiB.index.header.lastRecordedTick).toBe(encoded32MiB.lastRecordedTick);
      expect(verified32MiB.index.seekTable.length).toBeGreaterThan(300);

      // Verify first and last chunks decode cleanly
      const firstChunk = decodeReplayChunk(encoded32MiB.bytes, verified32MiB.index, 0);
      expect(firstChunk.length).toBe(60);
      expect(firstChunk[0]!.tick).toBe(0);

      const lastChunkIndex = verified32MiB.index.seekTable.length - 1;
      const lastChunk = decodeReplayChunk(encoded32MiB.bytes, verified32MiB.index, lastChunkIndex);
      expect(lastChunk[lastChunk.length - 1]!.tick).toBe(encoded32MiB.lastRecordedTick);
    }

    console.log(
      `[P3 Benchmark] 600s LAB endurance (72,000 ticks): ${fullRunMs.toFixed(1)} ms | ` +
        `32 MiB max-scale replay stress (${totalStressSnapshots} snaps -> ${encoded32MiB.bytes.byteLength} B, ` +
        `lastTick=${encoded32MiB.lastRecordedTick}, truncated=${encoded32MiB.truncated}): ${stressMs.toFixed(1)} ms`,
    );
  });

  it('2. Max-scale 48-body / 160-collider / 47-joint envelope sweep, rules evaluator, replay & stateDigest throughput benchmark', () => {
    expect(P3_PHYSICS_INTEGRATION_STATUS.p2Connected).toBe(false);

    const practiceBundle = createPractice01Course();
    const adapter = createTypedFixturePhysicsAdapter({
      scenario: 'max-scale-48-160-47',
      spawnSM: practiceBundle.course.startPose.spawnSM,
      spawnGroundYM: practiceBundle.course.startPose.groundYM,
      groundHeightAtS: (sM) => getTerrainGroundHeightM(practiceBundle.course.terrain, sM),
      speedMps: 6.0,
    });

    expect(adapter.isRealPhysics).toBe(false);
    expect(adapter.getInitialBodies().length).toBe(48);
    expect(adapter.colliders.length).toBe(160);
    expect(adapter.continuousJointIndices.length).toBe(47);

    const evaluator = new CourseRulesEvaluator(practiceBundle.course, adapter.colliders);
    const { bodyMap, jointMap } = buildBodyAndJointMaps(48, 47);
    const recorder = new ReplayRecorder({
      physicsHash: BENCH_HASHES.physicsHash,
      rulesetHash: BENCH_HASHES.rulesetHash,
      catalogHash: BENCH_HASHES.catalogHash,
      engineHash: adapter.engineHashHex,
      courseHash: practiceBundle.courseHash,
      simCoreHash: adapter.simCoreHashHex,
      bodyCount: 48,
      continuousJointCount: 47,
      bodyMap,
      jointMap,
      runId: 'p3-bench-max-scale',
      snapshotRateHz: 30,
      simTickRateHz: 120,
    });

    // Run settling ticks first so evaluator transitions to Phase 1
    for (let t = 1; t <= practiceBundle.course.limits.settlingTicks; t++) {
      const substeps = adapter.stepOuterTick(0, t);
      evaluator.evaluateOuterTick(0, substeps);
    }
    expect(evaluator.phase).toBe(1);

    const emptyVm = createEmptyVmTag4Payload();
    const posesBuf = new Float32Array(48 * 7);
    const anglesBuf = new Float64Array(47);

    const warmupTicks = 24;
    const measuredTicks = 240; // 2.0s @ 120Hz

    const sweepSamples: number[] = [];
    const evalSamples: number[] = [];
    const replaySamples: number[] = [];
    const digestSamples: number[] = [];
    const totalSamples: number[] = [];

    for (let t = 1; t <= warmupTicks + measuredTicks; t++) {
      const substeps = adapter.stepOuterTick(1, t);
      const [sub0, sub1] = substeps;

      const tTotal0 = performance.now();

      // Measure standalone evaluateSweptInterval (2 substeps)
      const tSweep0 = performance.now();
      const s0 = evaluateSweptInterval(
        sub0.bodiesStart,
        sub0.bodiesEnd,
        adapter.colliders,
        practiceBundle.course.limits,
      );
      const s1 = evaluateSweptInterval(
        sub1.bodiesStart,
        sub1.bodiesEnd,
        adapter.colliders,
        practiceBundle.course.limits,
      );
      const sweepMs = performance.now() - tSweep0;
      expect(s0.envelopeViolated).toBe(false);
      expect(s1.envelopeViolated).toBe(false);

      // Measure CourseRulesEvaluator.evaluateOuterTick (includes its own sweep + gates + progress)
      const tEval0 = performance.now();
      const evalRes = evaluator.evaluateOuterTick(1, substeps);
      const evalMs = performance.now() - tEval0;
      expect(evalRes.tickIsLegal).toBe(true);

      // Measure ReplayRecorder.recordSnapshot (30Hz cadence = every 4 outer ticks)
      let replayMs = 0;
      if (t % 4 === 0) {
        const tRep0 = performance.now();
        for (let b = 0; b < 48; b++) {
          const body = sub1.bodiesEnd[b]!;
          const base = b * 7;
          posesBuf[base] = body.position[0];
          posesBuf[base + 1] = body.position[1];
          posesBuf[base + 2] = body.position[2];
          posesBuf[base + 3] = body.rotation[0];
          posesBuf[base + 4] = body.rotation[1];
          posesBuf[base + 5] = body.rotation[2];
          posesBuf[base + 6] = body.rotation[3];
        }
        for (let j = 0; j < 47; j++) {
          anglesBuf[j] = sub1.jointsEnd[j]!.unwrappedAngle;
        }
        recorder.recordSnapshot({
          tick: t,
          posesF32: posesBuf,
          continuousAnglesF64: anglesBuf,
        });
        replayMs = performance.now() - tRep0;
      }

      // Measure computeForgeStateDigest
      const tDig0 = performance.now();
      const snap: ForgeStateSnapshot = {
        physicsHashHex: BENCH_HASHES.physicsHash,
        rulesetHashHex: BENCH_HASHES.rulesetHash,
        catalogHashHex: BENCH_HASHES.catalogHash,
        engineHashHex: adapter.engineHashHex,
        courseHashHex: practiceBundle.courseHash,
        simCoreHashHex: adapter.simCoreHashHex,
        phase: 1,
        tick: t,
        bodies: sub1.bodiesEnd,
        joints: sub1.jointsEnd,
        power: sub1.powerEnd,
        vmTag4Payload: emptyVm,
        contacts: sub1.contactsEnd,
        courseProgress: evaluator.getCourseProgressState(),
        extensionBytes: new Uint8Array(0),
      };
      const digest = computeForgeStateDigest(snap);
      const digestMs = performance.now() - tDig0;
      expect(digest).toHaveLength(64);

      const totalMs = performance.now() - tTotal0;

      if (t > warmupTicks) {
        sweepSamples.push(sweepMs);
        evalSamples.push(evalMs);
        if (t % 4 === 0) {
          replaySamples.push(replayMs);
        }
        digestSamples.push(digestMs);
        totalSamples.push(totalMs);
      }
    }

    const encodedReplay = recorder.finalize();
    adapter.dispose();

    const verified = parseAndVerifyReplay(encodedReplay.bytes);
    expect(verified.ok).toBe(true);

    const sweepStats = computeStats(sweepSamples);
    const evalStats = computeStats(evalSamples);
    const replayStats = computeStats(replaySamples);
    const digestStats = computeStats(digestSamples);
    const totalStats = computeStats(totalSamples);

    console.log(
      `[P3 Max-Scale 48b/160c/47j Benchmark (${measuredTicks} ticks)]\n` +
        `  evaluateSweptInterval (2x) : p50=${sweepStats.p50Ms.toFixed(3)}ms, p95=${sweepStats.p95Ms.toFixed(3)}ms, max=${sweepStats.maxMs.toFixed(3)}ms\n` +
        `  CourseRulesEvaluator       : p50=${evalStats.p50Ms.toFixed(3)}ms, p95=${evalStats.p95Ms.toFixed(3)}ms, max=${evalStats.maxMs.toFixed(3)}ms\n` +
        `  ReplayRecorder (30Hz)      : p50=${replayStats.p50Ms.toFixed(3)}ms, p95=${replayStats.p95Ms.toFixed(3)}ms, max=${replayStats.maxMs.toFixed(3)}ms\n` +
        `  computeForgeStateDigest    : p50=${digestStats.p50Ms.toFixed(3)}ms, p95=${digestStats.p95Ms.toFixed(3)}ms, max=${digestStats.maxMs.toFixed(3)}ms\n` +
        `  Combined outer-tick        : p50=${totalStats.p50Ms.toFixed(3)}ms, p95=${totalStats.p95Ms.toFixed(3)}ms, max=${totalStats.maxMs.toFixed(3)}ms`,
    );

    // Sanity bounds (generous for CI stability while catching algorithmic regressions)
    expect(sweepStats.p95Ms).toBeLessThan(15);
    expect(evalStats.p95Ms).toBeLessThan(15);
    expect(replayStats.p95Ms).toBeLessThan(5);
    expect(digestStats.p95Ms).toBeLessThan(10);
    expect(totalStats.p50Ms).toBeLessThan(15);
  });

  it('3. Course generation (practice-01 + 5-course competition set) performance and determinism check', () => {
    const practiceSamples: number[] = [];
    const setSamples: number[] = [];

    // Warmup
    createPractice01Course();
    generateCompetitionCourseSet(42, buildCompetitionCourseFromParams);

    let baselinePracticeHash = '';
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const bundle = createPractice01Course();
      practiceSamples.push(performance.now() - t0);
      expect(validateCourseGeometry(bundle.course).ok).toBe(true);
      if (i === 0) {
        baselinePracticeHash = bundle.courseHash;
      } else {
        expect(bundle.courseHash).toBe(baselinePracticeHash);
      }
    }

    const seeds = [1, 2, 3, 101, 102, 103, 2026, 99999];
    for (const seed of seeds) {
      const t0 = performance.now();
      const set = generateCompetitionCourseSet(seed, buildCompetitionCourseFromParams);
      setSamples.push(performance.now() - t0);
      expect(set.courses).toHaveLength(5);
      for (const bundle of set.courses) {
        expect(validateCourseGeometry(bundle.course).ok).toBe(true);
      }
    }

    const practiceStats = computeStats(practiceSamples);
    const setStats = computeStats(setSamples);

    console.log(
      `[P3 Course Generation Benchmark]\n` +
        `  practice-01 (n=${practiceStats.samples})        : p50=${practiceStats.p50Ms.toFixed(2)}ms, p95=${practiceStats.p95Ms.toFixed(2)}ms\n` +
        `  5-course set (n=${setStats.samples})       : p50=${setStats.p50Ms.toFixed(2)}ms, p95=${setStats.p95Ms.toFixed(2)}ms`,
    );

    expect(practiceStats.p95Ms).toBeLessThan(250);
    expect(setStats.p95Ms).toBeLessThan(1000);
  });
});
