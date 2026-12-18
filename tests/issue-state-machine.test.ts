import { describe, expect, it } from 'vitest';
import { completeIssue, retryIssue, transitionIssue } from '../src/core/issue-state-machine.js';
import type { IssueJob } from '../src/types/contracts.js';

const base = (overrides: Partial<IssueJob> = {}): IssueJob => ({
  runId: 'run-1', jobId: 'job-1', idempotencyKey: 'idem-1', state: 'DISCOVERED',
  attempt: 1, maxAttempts: 3, deadlineAt: 1000, ...overrides
});
const passing = (overrides: Partial<IssueJob> = {}): IssueJob => base({
  state: 'QUALITY_GATE', repairedCommitId: 'commit-a',
  localValidation: { id: 'test-1', kind: 'test', uri: 'file:test', commitId: 'commit-a', sha256: 'a'.repeat(64), passed: true, checks: ['typecheck', 'lint', 'test', 'build'].map((name) => ({ name, exitCode: 0 })) },
  remoteQualityGate: { id: 'gate-1', kind: 'quality-gate', uri: 'sonar:analysis-1', commitId: 'commit-a', sha256: 'b'.repeat(64), status: 'passed', analysisId: 'analysis-1', checkedAt: 900 },
  ...overrides
});
const expectCode = (fn: () => unknown, code: string) => expect(fn).toThrow(expect.objectContaining({ code }));

describe('issue lifecycle state machine', () => {
  it('accepts every primary state transition and gates completion on evidence', () => {
    let job = base();
    job = transitionIssue(job, 'QUEUED', 1);
    job = transitionIssue(job, 'IN_PROGRESS', 1);
    job = transitionIssue(job, 'REPAIR_GENERATED', 1);
    job = transitionIssue(job, 'VALIDATING', 1);
    job = transitionIssue(job, 'PR_CREATED', 1);
    job = transitionIssue(job, 'QUALITY_GATE', 1);
    job = { ...passing(), runId: job.runId, jobId: job.jobId, idempotencyKey: job.idempotencyKey };
    expect(transitionIssue(job, 'COMPLETED', 1).state).toBe('COMPLETED');
  });
  it('rejects illegal and terminal transitions', () => {
    expectCode(() => transitionIssue(base(), 'IN_PROGRESS', 1), 'illegal-transition');
    expectCode(() => transitionIssue(base({ state: 'FAILED' }), 'QUEUED', 1), 'terminal-state');
    expectCode(() => transitionIssue(base({ state: 'COMPLETED' }), 'PAUSED', 1), 'terminal-state');
    expectCode(() => retryIssue(base({ state: 'FAILED' }), 1, true), 'terminal-state');
  });
  it('preserves and restores the paused state', () => {
    const paused = transitionIssue(base({ state: 'VALIDATING' }), 'PAUSED', 1);
    expect(paused.resumeState).toBe('VALIDATING');
    expect(transitionIssue(paused, 'VALIDATING', 2)).toMatchObject({ state: 'VALIDATING', resumeState: undefined });
    expectCode(() => transitionIssue(paused, 'QUEUED', 2), 'invalid-resume-state');
    expectCode(() => transitionIssue(base({ state: 'PAUSED' }), 'PAUSED', 1), 'invalid-resume-state');
  });
  it('preserves and restores deferred work', () => {
    const deferred = transitionIssue(base({ state: 'IN_PROGRESS' }), 'DEFERRED', 1);
    expect(transitionIssue(deferred, 'IN_PROGRESS', 2).state).toBe('IN_PROGRESS');
  });
  it('enforces retry limits, permanent failures, and attempt policy validation', () => {
    expect(retryIssue(base(), 1, true)).toMatchObject({ state: 'QUEUED', attempt: 2 });
    expect(retryIssue(base({ attempt: 3 }), 1, true).state).toBe('FAILED');
    expect(retryIssue(base(), 1, false).state).toBe('FAILED');
    expectCode(() => retryIssue(base({ attempt: 0 }), 1, true), 'invalid-attempt-policy');
    expectCode(() => retryIssue(base({ maxAttempts: 0 }), 1, true), 'invalid-attempt-policy');
  });
  it('enforces deadlines on transitions, retries and completion', () => {
    expectCode(() => transitionIssue(base(), 'QUEUED', 1001), 'deadline-exceeded');
    expectCode(() => retryIssue(base(), 1001, true), 'deadline-exceeded');
    expectCode(() => completeIssue(passing(), 1001), 'deadline-exceeded');
  });
  it('requires successful local validation evidence', () => {
    expectCode(() => completeIssue(passing({ localValidation: undefined }), 1), 'missing-validation-evidence');
    expectCode(() => completeIssue(passing({ localValidation: { ...passing().localValidation!, passed: false } }), 1), 'missing-validation-evidence');
    expectCode(() => completeIssue(passing({ localValidation: { ...passing().localValidation!, checks: [{ name: 'typecheck', exitCode: 1 }] } }), 1), 'missing-validation-evidence');
    expectCode(() => completeIssue(passing({ localValidation: { ...passing().localValidation!, id: '' } }), 1), 'missing-validation-evidence');
    expectCode(() => completeIssue(passing({ localValidation: { ...passing().localValidation!, sha256: 'bad' } }), 1), 'missing-validation-evidence');
    expectCode(() => completeIssue(passing({ localValidation: { ...passing().localValidation!, checks: [{ name: 'typecheck', exitCode: 0 }] } }), 1), 'missing-validation-evidence');
  });
  it('requires a passing remote quality gate', () => {
    expectCode(() => completeIssue(passing({ remoteQualityGate: undefined }), 1), 'missing-quality-gate-evidence');
    expectCode(() => completeIssue(passing({ remoteQualityGate: { ...passing().remoteQualityGate!, status: 'failed' } }), 1), 'quality-gate-failed');
    expectCode(() => completeIssue(passing({ remoteQualityGate: { ...passing().remoteQualityGate!, status: 'pending' } }), 1), 'quality-gate-failed');
    expectCode(() => completeIssue(passing({ remoteQualityGate: { ...passing().remoteQualityGate!, analysisId: '' } }), 1), 'missing-quality-gate-evidence');
    expectCode(() => completeIssue(passing({ remoteQualityGate: { ...passing().remoteQualityGate!, sha256: 'bad' } }), 1), 'missing-quality-gate-evidence');
  });
  it('rejects evidence for a different repaired commit', () => {
    expectCode(() => completeIssue(passing({ localValidation: { ...passing().localValidation!, commitId: 'commit-b' } }), 1), 'commit-mismatch');
    expectCode(() => completeIssue(passing({ remoteQualityGate: { ...passing().remoteQualityGate!, commitId: 'commit-b' } }), 1), 'commit-mismatch');
    expectCode(() => completeIssue(passing({ repairedCommitId: undefined }), 1), 'commit-mismatch');
  });
  it('does not complete from a non-gate state', () => {
    expectCode(() => completeIssue(base({ state: 'VALIDATING' }), 1), 'illegal-transition');
  });
});
