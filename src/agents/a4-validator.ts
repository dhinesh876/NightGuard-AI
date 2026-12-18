import type { AgentContext, AgentContract, AuditLoggingAdapter, LocalValidationAdapter, RemoteQualityGateAdapter } from '../types/adapters.js';
import { VALIDATION_CHECK_NAMES, type AgentResult, type EvidenceReference, type JobEnvelope, type ValidationPayload, type ValidationReport } from '../types/contracts.js';
import { cancelled, contextError, emitAgentAudit, failure, makeResult, nonEmpty } from './agent-utils.js';

export const REQUIRED_VALIDATION_CHECKS = VALIDATION_CHECK_NAMES;

export class A4ValidatorAgent implements AgentContract<ValidationPayload, ValidationReport> {
  readonly agentId = 'A4' as const;
  constructor(private readonly local: LocalValidationAdapter, private readonly remote: RemoteQualityGateAdapter, private readonly audit: AuditLoggingAdapter, private readonly now: () => number = Date.now) {}

  async execute(context: AgentContext, job: JobEnvelope<ValidationPayload>): Promise<AgentResult<ValidationReport>> {
    const start = this.now();
    const invalid = contextError(this.agentId, context, job, start);
    if (invalid) return makeResult<ValidationReport>(job, this.agentId, 'failed', start, undefined, invalid);
    if (context.signal.aborted) return cancelled(job, this.agentId, start);
    const request = job.payload;
    const phase = request?.phase ?? 'both';
    const isGatePhase = phase === 'quality-gate';
    if (!request || !['local', 'quality-gate', 'both'].includes(phase) || !request.issueJob || request.issueJob.runId !== job.runId || request.issueJob.jobId !== job.jobId ||
      request.issueJob.state !== (isGatePhase ? 'QUALITY_GATE' : 'VALIDATING') || !nonEmpty(request.issueJob.repairedCommitId) || !isAbsolutePath(request.workspacePath)) {
      return failure(job, this.agentId, 'invalid-validation-request', 'Validation requires matching job identity, commit, state, and absolute workspace', start);
    }
    const commitId = request.issueJob.repairedCommitId;
    let now = this.now();
    try {
      let local = request.issueJob.localValidation;
      if (!isGatePhase) {
        local = await this.local.validate({ commitId, workspacePath: request.workspacePath, checks: REQUIRED_VALIDATION_CHECKS, signal: context.signal });
        now = this.now();
        if (context.signal.aborted) return cancelled(job, this.agentId, now);
        if (now >= job.deadlineAt) return failure(job, this.agentId, 'deadline-exceeded', 'Local validation exceeded the job deadline', now, 'deadline-exceeded');
        if (!validLocalEvidence(local, commitId)) {
          await emitAgentAudit(this.audit, job, this.agentId, 'local-validation-rejected', 'rejected', now);
          return failure(job, this.agentId, 'invalid-local-validation-evidence', 'Local validation evidence is missing, failed, or does not match the repaired commit', now, 'invalid-evidence');
        }
        if (!local.passed) {
          await emitAgentAudit(this.audit, job, this.agentId, 'local-validation-failed', 'failed', now, undefined, [local]);
          return makeResult<ValidationReport>(job, this.agentId, 'failed', now, undefined, { classification: 'invalid-evidence', code: 'local-validation-failed', message: 'One or more required local checks failed', retryable: false }, [local]);
        }
        if (phase === 'local') {
          await emitAgentAudit(this.audit, job, this.agentId, 'local-validation-passed', 'completed', now, { checkCount: local.checks.length }, [local]);
          return makeResult(job, this.agentId, 'succeeded', now, { localValidation: local }, undefined, [local]);
        }
      } else if (!local || !validLocalEvidence(local, commitId) || !local.passed) {
        return failure(job, this.agentId, 'invalid-local-validation-evidence', 'A passing local validation result is required before remote gate verification', this.now(), 'invalid-evidence');
      }
      const gate = await this.remote.verify({ commitId, signal: context.signal });
      now = this.now();
      if (context.signal.aborted) return cancelled(job, this.agentId, now);
      if (now >= job.deadlineAt) return failure(job, this.agentId, 'deadline-exceeded', 'Quality-gate verification exceeded the job deadline', now, 'deadline-exceeded');
      if (!validGateEvidence(gate, commitId)) {
        await emitAgentAudit(this.audit, job, this.agentId, 'quality-gate-evidence-rejected', 'rejected', now, undefined, [local]);
        return failure(job, this.agentId, 'invalid-quality-gate-evidence', 'Quality-gate evidence is missing or does not match the repaired commit', now, 'invalid-evidence');
      }
      const evidence: EvidenceReference[] = [local!, gate];
      if (gate.status !== 'passed') {
        await emitAgentAudit(this.audit, job, this.agentId, 'quality-gate-not-passed', 'failed', now, { gateStatus: gate.status }, evidence);
        return makeResult<ValidationReport>(job, this.agentId, 'failed', now, undefined, { classification: 'invalid-evidence', code: 'quality-gate-not-passed', message: 'Remote quality gate did not pass', retryable: false }, evidence);
      }
      await emitAgentAudit(this.audit, job, this.agentId, 'validation-completed', 'completed', now, { checkCount: local.checks.length }, evidence);
      return makeResult(job, this.agentId, 'succeeded', now, { localValidation: local!, remoteQualityGate: gate }, undefined, evidence);
    } catch (_error) {
      return failure(job, this.agentId, 'validation-adapter-failed', 'Validation adapter failed', this.now(), 'transient', true);
    }
  }
}

function isAbsolutePath(value: string): boolean { return /^([a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/i.test(value); }
function validLocalEvidence(evidence: EvidenceReference & { readonly kind: 'test'; readonly commitId: string; readonly passed: boolean; readonly checks: readonly { readonly name: string; readonly exitCode: number }[] }, commitId: string): boolean {
  if (!evidence || !nonEmpty(evidence.id) || !nonEmpty(evidence.uri) || !/^[a-f0-9]{64}$/i.test(evidence.sha256 ?? '') ||
      evidence.commitId !== commitId || evidence.kind !== 'test' || !Array.isArray(evidence.checks) || evidence.checks.length !== REQUIRED_VALIDATION_CHECKS.length) return false;
  const checksValid = REQUIRED_VALIDATION_CHECKS.every((name) => evidence.checks.filter((check) => check.name === name && Number.isInteger(check.exitCode)).length === 1);
  const allPassed = evidence.checks.every((check) => check.exitCode === 0);
  return checksValid && evidence.passed === allPassed;
}
function validGateEvidence(evidence: EvidenceReference & { readonly kind: 'quality-gate'; readonly commitId: string; readonly status: 'passed' | 'failed' | 'pending'; readonly analysisId: string }, commitId: string): boolean {
  return !!evidence && nonEmpty(evidence.id) && nonEmpty(evidence.uri) && /^[a-f0-9]{64}$/i.test(evidence.sha256 ?? '') &&
    evidence.kind === 'quality-gate' && evidence.commitId === commitId && nonEmpty(evidence.analysisId) &&
    (evidence.status === 'passed' || evidence.status === 'failed' || evidence.status === 'pending');
}
