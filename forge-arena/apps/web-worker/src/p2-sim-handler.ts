/**
 * FORGE ARENA — P2 Web Worker Simulation Handler (Spec v1.3 Sections 10.4, 9.1, 9.2)
 * Thin orchestration layer calling @forge-arena/assembly, @forge-arena/sim-core, and
 * TransferableBufferPool without duplicating physics/validation logic.
 *
 * Uses a cooperative chunked async scheduler (`setTimeout(..., 0)`) so the worker
 * event loop continuously services `recycleBuffer`, `pause`, `resume`, `abort`, and `dispose`.
 */

import { validateAndAssembleMachine } from '@forge-arena/assembly';
import { CATALOG_HASH, TERRAIN_OPEN_1_RULESET, TERRAIN_OPEN_1_RULESET_HASH } from '@forge-arena/catalog';
import { P0_WASM_SHA256 } from '@forge-arena/physics-rapier';
import { createLabCourse, LAB_COURSE_IDS, type CourseBundle, type LabCourseId } from '@forge-arena/tracks';
import { sha256Hex } from '@forge-arena/math';
import { serializeJcs } from '@forge-arena/protocol';
import { createP2CourseEnvironment } from './p2p3-course-environment';
import {
  HeadlessSimulation,
  getSimCoreHash,
  SIM_SNAPSHOT_EVERY_TICKS,
  SIM_TELEMETRY_EVERY_TICKS,
  createFlatAsphaltEnvironment,
  type EnvironmentSpec,
  type RunSummaryResult,
  type SimulationConfig,
  type SnapshotLayoutMetadata,
  type TelemetryFrame,
  type TerminationReason,
} from '@forge-arena/sim-core';
import {
  PROTOCOL_VERSION,
  TransferableBufferPool,
  type MessageEnvelope,
  type SnapshotMessage,
} from './protocol';

/** Cooperative chunk size before yielding back to the worker event loop. */
const COOPERATIVE_CHUNK_TICKS = 2;

// ---------------------------------------------------------------------------
// Main -> Worker P2 Messages (Spec 10.4)
// ---------------------------------------------------------------------------

export interface LoadSimMessage extends MessageEnvelope {
  type: 'load';
  runId: string;
  machineJsonBytes: Uint8Array | string;
  environment?: EnvironmentSpec;
  /** Canonical P3 course; mutually exclusive with standalone P2 environments. */
  course?: CourseBundle;
  config?: SimulationConfig;
}

export interface StartSimMessage extends MessageEnvelope {
  type: 'start';
  runId: string;
  maxTicks?: number;
}

export interface PauseSimMessage extends MessageEnvelope {
  type: 'pause';
  runId: string;
}

export interface ResumeSimMessage extends MessageEnvelope {
  type: 'resume';
  runId: string;
}

export interface StepSimMessage extends MessageEnvelope {
  type: 'step';
  runId: string;
  ticks?: number;
}

// ---------------------------------------------------------------------------
// Worker -> Main P2 Messages (Spec 10.4)
// ---------------------------------------------------------------------------

export interface LoadedSimMessage extends MessageEnvelope {
  type: 'loaded';
  runId: string;
  poolGeneration: number;
  snapshotLayout: SnapshotLayoutMetadata;
  stateDigest: string;
}

export interface TelemetryMessage extends MessageEnvelope {
  type: 'telemetry';
  runId: string;
  telemetry: TelemetryFrame;
}

export interface ResultMessage extends MessageEnvelope {
  type: 'result';
  runId: string;
  result: RunSummaryResult;
}

export type P2MainToWorkerMessage =
  | LoadSimMessage
  | StartSimMessage
  | PauseSimMessage
  | ResumeSimMessage
  | StepSimMessage;

export type P2WorkerToMainMessage =
  | LoadedSimMessage
  | TelemetryMessage
  | ResultMessage;

// ---------------------------------------------------------------------------
// P2 Worker Session Controller
// ---------------------------------------------------------------------------

export interface P2PostCallbacks {
  post: (msg: P2WorkerToMainMessage | SnapshotMessage, transfer?: Transferable[]) => void;
  isAborted: () => boolean;
  onFinished?: () => void;
  onError?: (err: unknown) => void;
}

interface ActiveRunState {
  readonly runId: string;
  readonly workerEpoch: number;
  readonly requestId: string | undefined;
  readonly pool: TransferableBufferPool;
  readonly callbacks: P2PostCallbacks;
  readonly limit: number;
  steps: number;
  timerId: ReturnType<typeof setTimeout> | null;
  finished: boolean;
}

export class P2WorkerSimSession {
  private sim: HeadlessSimulation | null = null;
  private runId: string | null = null;
  private paused = false;
  private activeRun: ActiveRunState | null = null;

  public load(
    msg: LoadSimMessage,
    workerEpoch: number,
    pool: TransferableBufferPool,
  ): LoadedSimMessage {
    this.dispose();

    const assembled = validateAndAssembleMachine(msg.machineJsonBytes);
    if (!assembled.ok) {
      const firstErr = assembled.errors[0];
      throw new Error(
        `INVALID_INPUT: machine validation failed (${firstErr?.code ?? 'UNKNOWN'}: ${firstErr?.message ?? 'invalid machine'})`,
      );
    }

    if (msg.environment && msg.course) {
      throw new Error('INVALID_INPUT: supply either a course or an environment, not both');
    }
    const env = msg.course ? createP2CourseEnvironment(msg.course) : (msg.environment ?? createFlatAsphaltEnvironment());
    let config = msg.config;
    if (msg.course) {
      const course = msg.course.course;
      let rulesetHash = TERRAIN_OPEN_1_RULESET_HASH;
      if (course.kind === 'lab') {
        if (!LAB_COURSE_IDS.includes(course.id as LabCourseId)) {
          throw new Error('INVALID_INPUT: unsupported LAB course');
        }
        const canonical = createLabCourse(course.id as LabCourseId);
        if (canonical.courseHash !== env.courseHash) {
          throw new Error('INVALID_INPUT: LAB course does not match canonical definition');
        }
        rulesetHash = sha256Hex(serializeJcs({
          baseRulesetHash: TERRAIN_OPEN_1_RULESET_HASH,
          rulesetId: course.rulesetId,
          limits: course.limits,
        }));
      } else if (course.rulesetId !== TERRAIN_OPEN_1_RULESET.id) {
        throw new Error('INVALID_INPUT: unsupported canonical course ruleset');
      }
      const hashes = {
        physicsHash: assembled.hashes.physicsHash,
        rulesetHash,
        catalogHash: CATALOG_HASH,
        engineHash: P0_WASM_SHA256,
        courseHash: env.courseHash,
        simCoreHash: getSimCoreHash(),
      };
      for (const key of Object.keys(hashes) as (keyof typeof hashes)[]) {
        if (msg.config?.hashes?.[key] !== undefined && msg.config.hashes[key] !== hashes[key]) {
          throw new Error('INVALID_INPUT: simulation ' + key + ' conflicts with canonical course or runtime');
        }
      }
      config = {
        ...msg.config,
        settlingTicks: msg.config?.settlingTicks ?? course.limits.settlingTicks,
        maxCompetitionTicks: msg.config?.maxCompetitionTicks ?? course.limits.maxRunTicks,
        hashes,
      };
    }
    const sim = new HeadlessSimulation(assembled.ir, env, config);
    const layout = sim.getSnapshotLayout();
    const poolGeneration = pool.configure(layout.bodyCount, layout.continuousJointCount, msg.runId);

    this.sim = sim;
    this.runId = msg.runId;
    this.paused = false;
    this.activeRun = null;

    return {
      type: 'loaded',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch,
      runId: msg.runId,
      requestId: msg.requestId,
      poolGeneration,
      snapshotLayout: layout,
      stateDigest: sim.getStateDigest(),
    };
  }

  public pause(): void {
    this.paused = true;
    if (this.activeRun) {
      this.clearRunTimer(this.activeRun);
    }
  }

  public resume(): void {
    this.paused = false;
    if (this.activeRun && !this.activeRun.finished) {
      this.schedulePump(this.activeRun);
    }
  }

  public abort(): void {
    if (this.activeRun && !this.activeRun.finished) {
      this.finishRun(this.activeRun, 'HOST_ABORT');
    }
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public hasActiveRun(): boolean {
    return this.activeRun !== null && !this.activeRun.finished;
  }

  public isRunning(): boolean {
    return this.activeRun !== null && !this.activeRun.finished && !this.paused;
  }

  public getActiveRunId(): string | null {
    return this.runId;
  }

  private clearRunTimer(run: ActiveRunState): void {
    if (run.timerId !== null) {
      clearTimeout(run.timerId);
      run.timerId = null;
    }
  }

  private schedulePump(run: ActiveRunState): void {
    if (run.finished || this.activeRun !== run || this.paused) {
      return;
    }
    if (run.timerId !== null) {
      return;
    }
    run.timerId = setTimeout(() => {
      run.timerId = null;
      this.pumpRunChunk(run);
    }, 0);
  }

  private finishRun(run: ActiveRunState, overrideReason?: TerminationReason): void {
    if (run.finished) {
      return;
    }
    run.finished = true;
    this.clearRunTimer(run);
    if (this.activeRun === run) {
      this.activeRun = null;
    }
    this.paused = false;

    if (this.sim) {
      this.emitResult(run.workerEpoch, run.runId, run.requestId, run.callbacks, overrideReason);
    }
    run.callbacks.onFinished?.();
  }

  private pumpRunChunk(run: ActiveRunState): void {
    if (run.finished || this.activeRun !== run || !this.sim) {
      return;
    }
    if (run.callbacks.isAborted()) {
      this.finishRun(run, 'HOST_ABORT');
      return;
    }
    if (this.paused) {
      return;
    }

    try {
      let chunkTicks = 0;
      while (
        !run.finished &&
        this.activeRun === run &&
        !this.paused &&
        !this.sim.isTerminated() &&
        run.steps < run.limit &&
        chunkTicks < COOPERATIVE_CHUNK_TICKS
      ) {
        if (run.callbacks.isAborted()) {
          this.finishRun(run, 'HOST_ABORT');
          return;
        }

        const outcome = this.sim.stepOuterTick();
        run.steps += 1;
        chunkTicks += 1;

        let emittedSnapshot = false;
        if (outcome.committed && outcome.tick % SIM_SNAPSHOT_EVERY_TICKS === 0) {
          this.emitSnapshot(run.workerEpoch, run.runId, run.requestId, run.pool, run.callbacks);
          emittedSnapshot = true;
        }
        if (outcome.telemetry && (outcome.tick % SIM_TELEMETRY_EVERY_TICKS === 0 || outcome.terminated)) {
          run.callbacks.post({
            type: 'telemetry',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: run.workerEpoch,
            runId: run.runId,
            requestId: run.requestId,
            telemetry: outcome.telemetry,
          });
        }
        if (emittedSnapshot) {
          // Yield immediately after snapshot transfer so main thread's recycleBuffer is serviced live
          break;
        }
      }

      if (run.finished || this.activeRun !== run || !this.sim) {
        return;
      }
      if (run.callbacks.isAborted()) {
        this.finishRun(run, 'HOST_ABORT');
        return;
      }
      if (this.sim.isTerminated() || run.steps >= run.limit) {
        this.finishRun(run);
        return;
      }
      if (this.paused) {
        return;
      }

      this.schedulePump(run);
    } catch (err) {
      run.finished = true;
      this.clearRunTimer(run);
      if (this.activeRun === run) {
        this.activeRun = null;
      }
      this.paused = false;
      run.callbacks.onError?.(err);
      run.callbacks.onFinished?.();
    }
  }

  private emitSnapshot(
    workerEpoch: number,
    runId: string,
    requestId: string | undefined,
    pool: TransferableBufferPool,
    callbacks: P2PostCallbacks,
  ): void {
    if (!this.sim) return;
    const acquired = pool.acquireForFill();
    if (!acquired) {
      // Spec 10.4: skip snapshot emission if all 4 buffers are occupied; physics/scoring continues
      return;
    }
    try {
      this.sim.writeSnapshot(acquired.buffer);
      const tick = this.sim.getTick();
      pool.commitTransfer(acquired.bufferId, (buf) => {
        callbacks.post(
          {
            type: 'snapshot',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch,
            runId,
            requestId,
            poolGeneration: acquired.poolGeneration,
            bufferId: acquired.bufferId,
            tick,
            bodyCount: acquired.bodyCount,
            continuousJointCount: acquired.continuousJointCount,
            buffer: buf,
          },
          [buf],
        );
      });
    } catch {
      pool.releaseUnstartedFill(acquired.bufferId);
    }
  }

  public stepTicks(
    count: number,
    workerEpoch: number,
    requestId: string | undefined,
    pool: TransferableBufferPool,
    callbacks: P2PostCallbacks,
  ): void {
    if (!this.sim || !this.runId) {
      throw new Error('NO_ACTIVE_SIMULATION');
    }
    const runId = this.runId;
    const n = Math.max(1, Math.floor(count));
    for (let i = 0; i < n; i += 1) {
      if (callbacks.isAborted() || this.sim.isTerminated()) {
        break;
      }
      const outcome = this.sim.stepOuterTick();
      if (this.activeRun && !this.activeRun.finished) {
        this.activeRun.steps += 1;
      }
      if (outcome.committed && outcome.tick % SIM_SNAPSHOT_EVERY_TICKS === 0) {
        this.emitSnapshot(workerEpoch, runId, requestId, pool, callbacks);
      }
      if (outcome.telemetry && (outcome.tick % SIM_TELEMETRY_EVERY_TICKS === 0 || outcome.terminated)) {
        callbacks.post({
          type: 'telemetry',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch,
          runId,
          requestId,
          telemetry: outcome.telemetry,
        });
      }
      if (outcome.terminated) {
        if (this.activeRun && !this.activeRun.finished) {
          this.finishRun(this.activeRun);
        } else {
          this.emitResult(workerEpoch, runId, requestId, callbacks);
        }
        break;
      }
      if (this.activeRun && !this.activeRun.finished && this.activeRun.steps >= this.activeRun.limit) {
        this.finishRun(this.activeRun);
        break;
      }
    }
  }

  public runToCompletion(
    maxTicks: number | undefined,
    workerEpoch: number,
    requestId: string | undefined,
    pool: TransferableBufferPool,
    callbacks: P2PostCallbacks,
  ): void {
    if (!this.sim || !this.runId) {
      throw new Error('NO_ACTIVE_SIMULATION');
    }
    if (this.activeRun && !this.activeRun.finished) {
      throw new Error('RUN_ALREADY_ACTIVE');
    }

    const run: ActiveRunState = {
      runId: this.runId,
      workerEpoch,
      requestId,
      pool,
      callbacks,
      limit: maxTicks !== undefined ? Math.max(1, Math.floor(maxTicks)) : Number.MAX_SAFE_INTEGER,
      steps: 0,
      timerId: null,
      finished: false,
    };

    this.paused = false;
    this.activeRun = run;
    this.pumpRunChunk(run);
  }

  private emitResult(
    workerEpoch: number,
    runId: string,
    requestId: string | undefined,
    callbacks: P2PostCallbacks,
    overrideReason?: TerminationReason,
  ): void {
    if (!this.sim) return;
    const result = this.sim.buildSummaryResult(runId, overrideReason);
    callbacks.post({
      type: 'result',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch,
      runId,
      requestId,
      result,
    });
  }

  public dispose(): void {
    if (this.activeRun) {
      this.activeRun.finished = true;
      this.clearRunTimer(this.activeRun);
      this.activeRun = null;
    }
    if (this.sim) {
      this.sim.dispose();
      this.sim = null;
    }
    this.runId = null;
    this.paused = false;
  }
}
