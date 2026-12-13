/**
 * FORGE ARENA — Official vs Local Manifest Commitment, Reveal Verification & Result Sanitization
 * (Design Spec v1.3 Section 8.4, CF09, CF14)
 *
 * Pure deterministic logic: zero dependency on DOM, Three.js, Node builtins,
 * wall-clock time, Math.random, or JS transcendentals.
 */

import { sha256Hex } from '@forge-arena/math';
import { serializeJcs } from '@forge-arena/protocol';
import type { RunResult } from './types';

const HEX_64_RE = /^[0-9a-f]{64}$/;

export interface PreDeadlineManifestInput {
  readonly tournamentId: string;
  readonly rulesetHash: string;
  readonly catalogHash: string;
  readonly engineHash: string;
  readonly simCoreHash: string;
  readonly generatorHash: string;
  readonly courseHashes: readonly string[];
  /** 256-bit salt encoded as 64 hex characters. */
  readonly saltHex: string;
}

export interface PreDeadlineManifest {
  readonly manifestVersion: '1.3';
  readonly kind: 'pre-deadline-commit';
  readonly tournamentId: string;
  readonly rulesetHash: string;
  readonly catalogHash: string;
  readonly engineHash: string;
  readonly simCoreHash: string;
  readonly generatorHash: string;
  readonly courseHashes: readonly string[];
  readonly saltHex: string;
}

export interface PreDeadlineManifestBundle {
  readonly manifest: PreDeadlineManifest;
  readonly canonicalJson: string;
  readonly commitHash: string;
}

export interface SubmissionReceiptEntry {
  readonly rawMachineHash: string;
  readonly machineHash: string;
  readonly physicsHash: string;
  readonly modelId: string;
  readonly trialId: string;
}

export interface SubmissionReceiptManifestInput {
  readonly submissions: readonly SubmissionReceiptEntry[];
  /** Caller-supplied ISO-8601 deadline timestamp string (zero wall-clock access). */
  readonly deadlineIso: string;
  readonly preDeadlineCommitHash: string;
}

export interface SubmissionReceiptManifest {
  readonly manifestVersion: '1.3';
  readonly kind: 'submission-receipt';
  readonly deadlineIso: string;
  readonly preDeadlineCommitHash: string;
  readonly submissions: readonly SubmissionReceiptEntry[];
}

export interface SubmissionReceiptManifestBundle {
  readonly manifest: SubmissionReceiptManifest;
  readonly canonicalJson: string;
  readonly receiptHash: string;
}

/**
 * A revealed course payload accepted by `verifyPostDeadlineReveal`:
 * - `string`: raw UTF-8 serialized course JSON
 * - `Uint8Array`: raw course bytes
 * - `Record<string, unknown>`: parsed course object (hashed via JCS)
 */
export type CourseRevealBundle = string | Uint8Array | Readonly<Record<string, unknown>>;

export interface CourseHashMismatch {
  readonly index: number;
  readonly expectedHash: string;
  readonly actualHash: string;
}

export interface PostDeadlineRevealVerification {
  readonly valid: boolean;
  readonly commitHashMatches: boolean;
  readonly expectedCommitHash: string;
  readonly actualCommitHash: string;
  readonly courseCountMatches: boolean;
  readonly courseOrderMatches: boolean;
  readonly courseMismatches: readonly CourseHashMismatch[];
  readonly errors: readonly string[];
}

function assertNonEmptyString(value: string, label: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
}

function assertHex64(value: string, label: string): void {
  if (typeof value !== 'string' || !HEX_64_RE.test(value)) {
    throw new RangeError(`${label} must be a 64-character hex string (256-bit)`);
  }
}

function hashCourseRevealBundle(bundle: CourseRevealBundle): string {
  if (typeof bundle === 'string' || bundle instanceof Uint8Array) {
    return sha256Hex(bundle);
  }
  return sha256Hex(serializeJcs(bundle));
}

/**
 * Creates a pre-deadline JCS + SHA-256 commitment manifest over tournament identity,
 * fixed component hashes, ordered course hashes, and a 256-bit hex salt (Spec 8.4).
 */
export function createPreDeadlineManifest(
  input: PreDeadlineManifestInput,
): PreDeadlineManifestBundle {
  assertNonEmptyString(input.tournamentId, 'tournamentId');
  assertHex64(input.rulesetHash, 'rulesetHash');
  assertHex64(input.catalogHash, 'catalogHash');
  assertHex64(input.engineHash, 'engineHash');
  assertHex64(input.simCoreHash, 'simCoreHash');
  assertHex64(input.generatorHash, 'generatorHash');
  assertHex64(input.saltHex, 'saltHex');

  if (input.courseHashes.length === 0) {
    throw new RangeError('courseHashes must contain at least one course hash');
  }
  const orderedCourseHashes: string[] = [];
  for (let i = 0; i < input.courseHashes.length; i++) {
    const hash = input.courseHashes[i]!;
    assertHex64(hash, `courseHashes[${i}]`);
    orderedCourseHashes.push(hash);
  }

  const manifest: PreDeadlineManifest = {
    manifestVersion: '1.3',
    kind: 'pre-deadline-commit',
    tournamentId: input.tournamentId,
    rulesetHash: input.rulesetHash,
    catalogHash: input.catalogHash,
    engineHash: input.engineHash,
    simCoreHash: input.simCoreHash,
    generatorHash: input.generatorHash,
    courseHashes: orderedCourseHashes,
    saltHex: input.saltHex,
  };

  const canonicalJson = serializeJcs(manifest);
  const commitHash = sha256Hex(canonicalJson);

  return {
    manifest,
    canonicalJson,
    commitHash,
  };
}

/**
 * Creates a deadline submission receipt manifest with JCS + SHA-256 hash over
 * accepted submissions, deadline ISO timestamp, and pre-deadline commitment hash (Spec 8.4).
 */
export function createSubmissionReceiptManifest(
  input: SubmissionReceiptManifestInput,
): SubmissionReceiptManifestBundle {
  assertNonEmptyString(input.deadlineIso, 'deadlineIso');
  assertHex64(input.preDeadlineCommitHash, 'preDeadlineCommitHash');

  const submissions: SubmissionReceiptEntry[] = [];
  for (let i = 0; i < input.submissions.length; i++) {
    const sub = input.submissions[i]!;
    assertHex64(sub.rawMachineHash, `submissions[${i}].rawMachineHash`);
    assertHex64(sub.machineHash, `submissions[${i}].machineHash`);
    assertHex64(sub.physicsHash, `submissions[${i}].physicsHash`);
    assertNonEmptyString(sub.modelId, `submissions[${i}].modelId`);
    assertNonEmptyString(sub.trialId, `submissions[${i}].trialId`);
    submissions.push({
      rawMachineHash: sub.rawMachineHash,
      machineHash: sub.machineHash,
      physicsHash: sub.physicsHash,
      modelId: sub.modelId,
      trialId: sub.trialId,
    });
  }

  const manifest: SubmissionReceiptManifest = {
    manifestVersion: '1.3',
    kind: 'submission-receipt',
    deadlineIso: input.deadlineIso,
    preDeadlineCommitHash: input.preDeadlineCommitHash,
    submissions,
  };

  const canonicalJson = serializeJcs(manifest);
  const receiptHash = sha256Hex(canonicalJson);

  return {
    manifest,
    canonicalJson,
    receiptHash,
  };
}

/**
 * Verifies a post-deadline reveal against the previously published commitment hash:
 * 1. SHA-256(JCS(revealedManifest)) === preDeadlineCommitHash
 * 2. Every revealed course bundle's SHA-256 matches `revealedManifest.courseHashes` in exact order.
 */
export function verifyPostDeadlineReveal(
  preDeadlineCommitHash: string,
  revealedManifest: PreDeadlineManifest,
  courseBundles: readonly CourseRevealBundle[],
): PostDeadlineRevealVerification {
  const errors: string[] = [];

  if (typeof preDeadlineCommitHash !== 'string' || !HEX_64_RE.test(preDeadlineCommitHash)) {
    errors.push('preDeadlineCommitHash must be a 64-character hex string');
  }
  if (typeof revealedManifest.saltHex !== 'string' || !HEX_64_RE.test(revealedManifest.saltHex)) {
    errors.push('revealedManifest.saltHex must be a 64-character hex string');
  }

  const actualCommitHash = sha256Hex(serializeJcs(revealedManifest));
  const commitHashMatches = actualCommitHash === preDeadlineCommitHash;
  if (!commitHashMatches) {
    errors.push(
      `Commit hash mismatch: expected ${preDeadlineCommitHash}, computed ${actualCommitHash}`,
    );
  }

  const expectedHashes = revealedManifest.courseHashes;
  if (expectedHashes.length === 0) {
    errors.push('revealedManifest.courseHashes must be non-empty');
  }

  const courseCountMatches = courseBundles.length === expectedHashes.length;
  if (!courseCountMatches) {
    errors.push(
      `Course count mismatch: expected ${expectedHashes.length}, received ${courseBundles.length}`,
    );
  }

  const courseMismatches: CourseHashMismatch[] = [];
  const compareLen = Math.min(courseBundles.length, expectedHashes.length);
  for (let i = 0; i < compareLen; i++) {
    const expectedHash = expectedHashes[i]!;
    const actualHash = hashCourseRevealBundle(courseBundles[i]!);
    if (actualHash !== expectedHash) {
      courseMismatches.push({
        index: i,
        expectedHash,
        actualHash,
      });
      errors.push(`Course hash mismatch at index ${i}: expected ${expectedHash}, got ${actualHash}`);
    }
  }

  const courseOrderMatches = courseCountMatches && courseMismatches.length === 0;
  const valid = errors.length === 0;

  return {
    valid,
    commitHashMatches,
    expectedCommitHash: preDeadlineCommitHash,
    actualCommitHash,
    courseCountMatches,
    courseOrderMatches,
    courseMismatches,
    errors,
  };
}

/**
 * Sanitizes an imported RunResult by unconditionally forcing `verified: false`
 * (Spec Section 8.4 & CF14: never trust imported `verified: true`).
 * Does not mutate the input object.
 */
export function sanitizeImportedResult(
  result: RunResult | (Omit<RunResult, 'verified'> & { readonly verified?: unknown }),
): RunResult {
  const sanitized: RunResult = {
    ...result,
    verified: false,
    ...(result.labMetrics !== undefined ? { labMetrics: { ...result.labMetrics } } : {}),
    ...(result.replayStatus !== undefined ? { replayStatus: { ...result.replayStatus } } : {}),
  };
  return sanitized;
}
