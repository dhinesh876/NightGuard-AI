import { VALIDATION_CHECK_NAMES, type IssueJob, type IssueState } from '../types/contracts.js';

export type TransitionErrorCode = 'illegal-transition' | 'deadline-exceeded' | 'invalid-attempt-policy' | 'invalid-resume-state' | 'missing-validation-evidence' | 'quality-gate-failed' | 'commit-mismatch' | 'missing-quality-gate-evidence' | 'terminal-state';
export class TransitionError extends Error {
  constructor(readonly code: TransitionErrorCode, message: string) { super(message); this.name = 'TransitionError'; }
}

const TERMINAL = new Set<IssueState>(['COMPLETED', 'FAILED']);
const RESUMABLE = new Set<IssueState>(['DISCOVERED','QUEUED','IN_PROGRESS','REPAIR_GENERATED','VALIDATING','PR_CREATED','QUALITY_GATE']);
const ALLOWED: Readonly<Record<IssueState, readonly IssueState[]>> = {
  DISCOVERED: ['QUEUED','PAUSED','DEFERRED','FAILED'],
  QUEUED: ['IN_PROGRESS','PAUSED','DEFERRED','FAILED'],
  IN_PROGRESS: ['REPAIR_GENERATED','PAUSED','DEFERRED','FAILED'],
  REPAIR_GENERATED: ['VALIDATING','PAUSED','DEFERRED','FAILED'],
  VALIDATING: ['PR_CREATED','PAUSED','DEFERRED','FAILED'],
  PR_CREATED: ['QUALITY_GATE','PAUSED','DEFERRED','FAILED'],
  QUALITY_GATE: ['COMPLETED','PAUSED','DEFERRED','FAILED'],
  PAUSED: [], DEFERRED: [], FAILED: [], COMPLETED: []
};

export function transitionIssue(job: IssueJob, next: IssueState, now: number): IssueJob {
  if (TERMINAL.has(job.state)) throw new TransitionError('terminal-state', `${job.state} jobs cannot transition`);
  if (now > job.deadlineAt) throw new TransitionError('deadline-exceeded', 'Job deadline has passed');
  if (next === 'COMPLETED') return completeIssue(job, now);
  if (next === 'PAUSED' || next === 'DEFERRED') {
    if (!RESUMABLE.has(job.state)) throw new TransitionError('invalid-resume-state', 'Current state cannot be resumed');
    return { ...job, state: next, resumeState: job.state as NonNullable<IssueJob['resumeState']> };
  }
  if (job.state === 'PAUSED' || job.state === 'DEFERRED') {
    if (next !== job.resumeState || !next) throw new TransitionError('invalid-resume-state', 'Resume must return to the saved active state');
    return { ...job, state: next, resumeState: undefined };
  }
  if (!ALLOWED[job.state].includes(next)) throw new TransitionError('illegal-transition', `${job.state} cannot transition to ${next}`);
  return { ...job, state: next };
}

export function completeIssue(job: IssueJob, now: number): IssueJob {
  if (job.state !== 'QUALITY_GATE') throw new TransitionError('illegal-transition', 'Only a quality-gate job can complete');
  if (now > job.deadlineAt) throw new TransitionError('deadline-exceeded', 'Job deadline has passed');
  const validation = job.localValidation;
  if (!validation) throw new TransitionError('missing-validation-evidence', 'Successful local validation evidence is required');
  if (!job.repairedCommitId || validation.commitId !== job.repairedCommitId) {
    throw new TransitionError('commit-mismatch', 'Validation evidence must match the repaired commit');
  }
  const checks = validation.checks;
  const validChecks = Array.isArray(checks) && checks.length === VALIDATION_CHECK_NAMES.length &&
    VALIDATION_CHECK_NAMES.every((name) => checks.filter((check) => check?.name === name && Number.isInteger(check.exitCode)).length === 1);
  if (!isValidEvidence(validation) || validation.kind !== 'test' || validation.passed !== true || !validChecks || checks.some((check) => check.exitCode !== 0)) {
    throw new TransitionError('missing-validation-evidence', 'Successful local validation evidence is required');
  }
  const gate = job.remoteQualityGate;
  if (!gate) throw new TransitionError('missing-quality-gate-evidence', 'Remote quality-gate evidence is required');
  if (gate.commitId !== job.repairedCommitId) throw new TransitionError('commit-mismatch', 'Quality-gate evidence must match the repaired commit');
  if (!isValidEvidence(gate) || gate.kind !== 'quality-gate' || !gate.analysisId?.trim() || !Number.isFinite(gate.checkedAt)) {
    throw new TransitionError('missing-quality-gate-evidence', 'Complete remote quality-gate evidence is required');
  }
  if (gate.status !== 'passed') throw new TransitionError('quality-gate-failed', 'Remote quality gate has not passed');
  return { ...job, state: 'COMPLETED', resumeState: undefined };
}

function isValidEvidence(evidence: { readonly id?: string; readonly uri?: string; readonly sha256?: string }): boolean {
  return !!evidence.id?.trim() && !!evidence.uri?.trim() && /^[a-f0-9]{64}$/i.test(evidence.sha256 ?? '');
}

export function retryIssue(job: IssueJob, now: number, retryable: boolean): IssueJob {
  if (TERMINAL.has(job.state)) throw new TransitionError('terminal-state', `${job.state} jobs cannot retry`);
  if (now > job.deadlineAt) throw new TransitionError('deadline-exceeded', 'Job deadline has passed');
  if (!Number.isInteger(job.attempt) || !Number.isInteger(job.maxAttempts) || job.attempt < 1 || job.maxAttempts < 1 || job.attempt > job.maxAttempts) {
    throw new TransitionError('invalid-attempt-policy', 'Attempt policy must be positive integers with attempt <= maxAttempts');
  }
  if (!retryable || job.attempt >= job.maxAttempts) return { ...job, state: 'FAILED', resumeState: undefined };
  return { ...job, state: 'QUEUED', resumeState: undefined, attempt: job.attempt + 1 };
}
