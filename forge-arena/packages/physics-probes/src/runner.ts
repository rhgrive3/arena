import type { GateOutcome, WebApiStatus } from '@forge-arena/physics-rapier';
import { runPh01Freefall } from './fixtures/ph01-freefall.js';
import { runPh02MassInertia } from './fixtures/ph02-mass-inertia.js';
import { runPh04FrictionSlope } from './fixtures/ph04-friction-slope.js';
import { runPh05IsolatedCollision } from './fixtures/ph05-isolated-collision.js';
import { runPh06JointsStability } from './fixtures/ph06-joints-stability.js';
import { runContactMechanicsProbes } from './fixtures/probe-contact-mechanics.js';
import { runMotorBrakeProbe } from './fixtures/probe-motor-brake.js';
import { runImplicitDrivePoc } from './fixtures/probe-implicit-drive.js';
import { runCheckpointDeterminismProbes } from './fixtures/probe-checkpoint-determinism.js';
import { runPh14ScalePerf } from './fixtures/ph14-scale-perf.js';

export type FixtureReturn =
  | GateOutcome
  | readonly GateOutcome[]
  | Promise<GateOutcome | readonly GateOutcome[]>;

export interface P0SuiteStepDescriptor {
  readonly id: string;
  readonly name: string;
  readonly category: GateOutcome['category'];
  readonly run: () => FixtureReturn;
}

export interface P0SuiteProgressEvent {
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly stepId: string;
  readonly stepName: string;
  readonly phase: 'start' | 'done';
  readonly outcomes?: readonly GateOutcome[];
  readonly elapsedMs?: number;
}

export interface P0SuiteOptions {
  /** Optional filter of step IDs to execute (runs all steps if omitted or empty). */
  readonly include?: readonly string[];
  /** Optional progress callback invoked before and after each suite step. */
  readonly onProgress?: (event: P0SuiteProgressEvent) => void;
  /** Optional AbortSignal to cleanly abort suite execution with HOST_ABORT. */
  readonly abortSignal?: AbortSignal;
}

export interface P0SuiteResult {
  readonly status: WebApiStatus;
  readonly gates: GateOutcome[];
  readonly summary: Record<string, unknown>;
}

const P0_SUITE_STEPS: readonly P0SuiteStepDescriptor[] = [
  {
    id: 'PH01',
    name: 'PH01 Freefall & Convergence',
    category: 'physics_gate',
    run: () => runPh01Freefall(),
  },
  {
    id: 'PH02',
    name: 'PH02 Mass, COM & Inertia Tensor',
    category: 'physics_gate',
    run: () => runPh02MassInertia(),
  },
  {
    id: 'PH04',
    name: 'PH04 Friction Slope',
    category: 'physics_gate',
    run: () => runPh04FrictionSlope(),
  },
  {
    id: 'PH05',
    name: 'PH05 Isolated Collision',
    category: 'physics_gate',
    run: () => runPh05IsolatedCollision(),
  },
  {
    id: 'PH06',
    name: 'PH06 Hinge/Slider Constraints & Stability',
    category: 'physics_gate',
    run: () => runPh06JointsStability(),
  },
  {
    id: 'PROBE_CONTACT',
    name: '2.1 Contact Mechanics & FIX_INTERNAL_EDGES Probe',
    category: 'api_probe',
    run: () => runContactMechanicsProbes(),
  },
  {
    id: 'PROBE_MOTOR_BRAKE',
    name: '2.1 ForceBased Motor & Passive Brake Probe',
    category: 'api_probe',
    run: () => runMotorBrakeProbe(),
  },
  {
    id: 'PROBE_IMPLICIT_DRIVE',
    name: '6.2 Implicit Coupled Drive PoC Probe',
    category: 'api_probe',
    run: () => runImplicitDrivePoc(),
  },
  {
    id: 'PROBE_CHECKPOINT_CF01',
    name: '2.1 Checkpoint/Restore & CF01 Determinism Probe',
    category: 'determinism',
    run: () => runCheckpointDeterminismProbes(),
  },
  {
    id: 'PH14',
    name: 'PH14 Scale Boundary (48 Bodies / 160 Colliders) & Perf',
    category: 'performance',
    run: () => runPh14ScalePerf(),
  },
];

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function normalizeOutcomes(raw: GateOutcome | readonly GateOutcome[]): GateOutcome[] {
  if (Array.isArray(raw)) {
    return [...raw];
  }
  return [raw as GateOutcome];
}

function isNumericalFailureError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const msg = `${err.name} ${err.message}`;
  return /SIM_NUMERICAL_FAILURE|NaN|non-finite|Infinity/i.test(msg);
}

/**
 * Returns the canonical ordered list of P0 suite step descriptors.
 */
export function listP0SuiteSteps(): readonly Omit<P0SuiteStepDescriptor, 'run'>[] {
  return P0_SUITE_STEPS.map(({ id, name, category }) => ({ id, name, category }));
}

/**
 * Executes the full FORGE ARENA P0 physics conformance & API probe suite.
 * Supports both synchronous and asynchronous fixture implementations.
 */
export async function runP0Suite(options: P0SuiteOptions = {}): Promise<P0SuiteResult> {
  const suiteStartMs = nowMs();
  const includeSet =
    options.include && options.include.length > 0 ? new Set(options.include) : null;

  const selectedSteps = includeSet
    ? P0_SUITE_STEPS.filter((step) => includeSet.has(step.id))
    : P0_SUITE_STEPS;

  const skippedStepIds = P0_SUITE_STEPS.filter((step) => !selectedSteps.includes(step)).map(
    (step) => step.id,
  );

  const gates: GateOutcome[] = [];
  const executedStepIds: string[] = [];
  let aborted = false;
  let numericalFailureDetected = false;

  for (let i = 0; i < selectedSteps.length; i += 1) {
    const step = selectedSteps[i]!;

    if (options.abortSignal?.aborted) {
      aborted = true;
      gates.push({
        id: step.id,
        name: step.name,
        category: step.category,
        status: 'NOT_RUN',
        durationMs: 0,
        metrics: { aborted: true },
        notes: 'Aborted before step execution via AbortSignal',
      });
      continue;
    }

    options.onProgress?.({
      stepIndex: i,
      totalSteps: selectedSteps.length,
      stepId: step.id,
      stepName: step.name,
      phase: 'start',
    });

    const stepStartMs = nowMs();
    let stepOutcomes: GateOutcome[];

    try {
      const raw = await Promise.resolve(step.run());
      stepOutcomes = normalizeOutcomes(raw);
      executedStepIds.push(step.id);
    } catch (err) {
      const elapsedMs = Math.max(0, nowMs() - stepStartMs);
      if (isNumericalFailureError(err)) {
        numericalFailureDetected = true;
      }
      const message = err instanceof Error ? err.message : String(err);
      stepOutcomes = [
        {
          id: step.id,
          name: step.name,
          category: step.category,
          status: 'FAIL',
          durationMs: elapsedMs,
          metrics: {
            error: message,
          },
          notes: `Unhandled exception during ${step.id}: ${message}`,
        },
      ];
      executedStepIds.push(step.id);
    }

    const stepElapsedMs = Math.max(0, nowMs() - stepStartMs);
    gates.push(...stepOutcomes);

    options.onProgress?.({
      stepIndex: i,
      totalSteps: selectedSteps.length,
      stepId: step.id,
      stepName: step.name,
      phase: 'done',
      outcomes: stepOutcomes,
      elapsedMs: stepElapsedMs,
    });
  }

  const totalDurationMs = Math.max(0, nowMs() - suiteStartMs);
  let passed = 0;
  let failed = 0;
  let notRun = 0;

  for (const gate of gates) {
    if (gate.status === 'PASS') {
      passed += 1;
    } else if (gate.status === 'FAIL') {
      failed += 1;
    } else {
      notRun += 1;
    }
  }

  // Spec 12: never treat NOT_RUN as OK; prioritize numerical/abort failures cleanly.
  let status: WebApiStatus;
  if (aborted) {
    status = 'HOST_ABORT';
  } else if (numericalFailureDetected) {
    status = 'NUMERICAL_FAILURE';
  } else if (failed > 0 || notRun > 0 || gates.length === 0) {
    status = 'BENCH_FAILED';
  } else {
    status = 'OK';
  }

  const summary: Record<string, unknown> = {
    phase: 'P0',
    enginePackage: '@dimforge/rapier3d-deterministic',
    engineVersion: '0.21.0',
    wasmSha256: '4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551',
    totalGates: gates.length,
    passed,
    failed,
    notRun,
    executedSteps: executedStepIds,
    skippedSteps: skippedStepIds,
    totalDurationMs,
    completedAtIso: new Date().toISOString(),
  };

  return {
    status,
    gates,
    summary,
  };
}
