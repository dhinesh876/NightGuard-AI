import type { AgentContext, AgentContract } from '../types/adapters.js';
import type { AgentError, AgentId, AgentResult, AuditEvent, EvidenceReference, JobEnvelope } from '../types/contracts.js';
import type { AuditLoggingAdapter } from '../types/adapters.js';

export function contextError(agentId: AgentId, context: AgentContext, job: JobEnvelope, now: number): AgentError | undefined {
  if (context.agentId !== agentId || job.schemaVersion !== 1 || job.agentId !== agentId ||
      !nonEmpty(job.runId) || !nonEmpty(job.jobId) || !Number.isFinite(job.deadlineAt)) {
    return { classification: 'permanent', code: 'invalid-agent-job', message: 'Agent job identity or envelope is invalid', retryable: false };
  }
  if (now >= job.deadlineAt) {
    return { classification: 'deadline-exceeded', code: 'deadline-exceeded', message: 'Agent job deadline has passed', retryable: false };
  }
  return undefined;
}

export function makeResult<T>(job: JobEnvelope, agentId: AgentId, outcome: AgentResult['outcome'], now: number, value?: T, error?: AgentError, evidence: readonly EvidenceReference[] = []): AgentResult<T> {
  return { schemaVersion: 1, runId: job.runId, jobId: job.jobId, agentId, outcome, ...(value === undefined ? {} : { value }), evidence, ...(error ? { error } : {}), completedAt: now };
}

export function failure<T>(job: JobEnvelope, agentId: AgentId, code: string, message: string, now: number, classification: AgentError['classification'] = 'permanent', retryable = false): AgentResult<T> {
  return makeResult<T>(job, agentId, 'failed', now, undefined, { classification, code, message, retryable });
}

export function cancelled<T>(job: JobEnvelope, agentId: AgentId, now: number): AgentResult<T> {
  return makeResult<T>(job, agentId, 'paused', now, undefined, { classification: 'transient', code: 'cancelled', message: 'Agent operation was cancelled', retryable: true });
}

export async function emitAgentAudit(audit: AuditLoggingAdapter, job: JobEnvelope, agentId: AgentId, action: string, outcome: AuditEvent['outcome'], now: number, details?: AuditEvent['details'], evidence: readonly EvidenceReference[] = []): Promise<void> {
  await audit.append({
    schemaVersion: 1,
    eventId: `${job.runId}:${job.jobId}:${agentId}:${action}`,
    runId: job.runId,
    jobId: job.jobId,
    actor: agentId,
    action,
    outcome,
    occurredAt: now,
    evidence,
    ...(details ? { details } : {})
  });
}

export function nonEmpty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
export function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
export function validEvidence(value: EvidenceReference): boolean {
  return nonEmpty(value.id) && nonEmpty(value.uri) && (!value.sha256 || /^[a-f0-9]{64}$/i.test(value.sha256));
}
export function checkNamesMatch(actual: readonly { readonly name: string; readonly exitCode: number }[], required: readonly string[]): boolean {
  return actual.length === required.length && required.every((name) => actual.filter((item) => item.name === name && item.exitCode === 0).length === 1);
}

// Explicit contract assertion kept here to ensure implementations are consumed via the shared port.
export function agentContract<TInput, TOutput>(agent: AgentContract<TInput, TOutput>): AgentContract<TInput, TOutput> { return agent; }

export function isDeadline(context: AgentContext, job: JobEnvelope, now: number): boolean { return context.signal.aborted || now >= job.deadlineAt; }
