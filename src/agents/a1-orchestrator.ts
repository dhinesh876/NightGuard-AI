import { AGENT_IDS, ENGINE_IDS } from '../types/contracts.js';
import type { AgentError, AgentId, AgentResult, AuditEvent, IssueJob, JobEnvelope, IssueState } from '../types/contracts.js';
import type { AgentContract, AuditLoggingAdapter, OmegaCoordinatorAdapter } from '../types/adapters.js';
import { transitionIssue } from '../core/issue-state-machine.js';

export type OrchestrationStatus = 'completed' | 'blocked' | 'rejected' | 'failed' | 'deferred';
export interface OrchestrationOutcome {
  readonly status: OrchestrationStatus;
  readonly jobId?: string;
  readonly issueState?: IssueState;
  readonly result?: AgentResult;
  readonly error?: AgentError;
}
export interface A1OrchestratorOptions {
  readonly omega: OmegaCoordinatorAdapter;
  readonly audit: AuditLoggingAdapter;
  readonly now?: () => number;
}

export class A1Orchestrator {
  private readonly agents = new Map<AgentId, AgentContract<unknown>>();
  private readonly jobIds = new Set<string>();
  private readonly idempotencyKeys = new Set<string>();
  private readonly omega: OmegaCoordinatorAdapter;
  private readonly audit: AuditLoggingAdapter;
  private readonly now: () => number;
  private started = false;
  private stopped = false;
  private auditSequence = 0;

  constructor(options: A1OrchestratorOptions) {
    this.omega = options.omega;
    this.audit = options.audit;
    this.now = options.now ?? Date.now;
  }

  registerAgent<TInput, TOutput>(agent: AgentContract<TInput, TOutput>): void {
    if (this.started || this.stopped) throw new Error('Agents can only be registered before coordinator startup');
    if (!AGENT_IDS.includes(agent.agentId)) throw new Error('Unsupported agent role');
    if (this.agents.has(agent.agentId)) throw new Error(`Agent ${agent.agentId} is already registered`);
    this.agents.set(agent.agentId, agent as AgentContract<unknown>);
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) throw new Error('Coordinator cannot be started in its current lifecycle');
    await this.omega.start(AGENT_IDS);
    this.started = true;
  }

  async stop(runId = 'coordinator', reason = 'shutdown'): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.started = false;
    await this.omega.stop(runId, reason);
  }

  async dispatch(job: JobEnvelope): Promise<OrchestrationOutcome> {
    const now = this.now();
    const invalid = this.validateJob(job, now);
    if (invalid) return { status: 'rejected', jobId: job.jobId, error: invalid };
    if (!this.started || this.stopped) return this.reject(job, 'coordinator-unavailable', 'Coordinator is not running', 'blocked');
    if (this.jobIds.has(job.jobId) || this.idempotencyKeys.has(job.idempotencyKey)) {
      return this.reject(job, 'duplicate-job', 'Job identity was already dispatched by this coordinator', 'rejected');
    }
    const agent = this.agents.get(job.agentId);
    if (!agent) return this.reject(job, 'agent-unavailable', `Agent ${job.agentId} is not implemented or registered`, 'deferred');

    let issue: IssueJob = {
      runId: job.runId, jobId: job.jobId, idempotencyKey: job.idempotencyKey,
      state: 'DISCOVERED', attempt: job.attempt, maxAttempts: job.maxAttempts, deadlineAt: job.deadlineAt
    };
    issue = transitionIssue(issue, 'QUEUED', now);
    issue = transitionIssue(issue, 'IN_PROGRESS', now);

    this.jobIds.add(job.jobId);
    this.idempotencyKeys.add(job.idempotencyKey);
    try {
      await this.emit(job, 'job-dispatch-started', 'accepted', now);
      const result = await this.omega.dispatch(job, agent);
      if (result.runId !== job.runId || result.jobId !== job.jobId || result.agentId !== job.agentId || result.schemaVersion !== 1) {
        return this.reject(job, 'invalid-agent-result', 'Agent result does not match the dispatched job', 'failed');
      }
      await this.emit(job, `agent-${result.outcome}`, result.outcome === 'succeeded' ? 'completed' : result.outcome === 'deferred' ? 'deferred' : 'failed', this.now(), result.error?.code);
      const status = result.outcome === 'succeeded' ? 'completed' : result.outcome === 'deferred' ? 'deferred' : 'failed';
      return { status, jobId: job.jobId, issueState: issue.state, result, ...(result.error ? { error: result.error } : {}) };
    } catch (_error) {
      try { await this.emit(job, 'job-dispatch-failed', 'failed', this.now(), 'dispatch-failed'); }
      catch (_auditError) { /* Preserve a safe structured result without exposing adapter details. */ }
      const error: AgentError = { classification: 'transient', code: 'dispatch-failed', message: 'Agent dispatch or audit operation failed', retryable: job.attempt < job.maxAttempts };
      return { status: 'failed', jobId: job.jobId, issueState: issue.state, error };
    }
  }

  private validateJob(job: JobEnvelope, now: number): AgentError | undefined {
    const valid = job.schemaVersion === 1 && nonEmpty(job.runId) && nonEmpty(job.jobId) &&
      nonEmpty(job.idempotencyKey) && nonEmpty(job.issue?.stableId) && nonEmpty(job.issue?.title) &&
      job.issue?.source === 'sonarqube' && nonEmpty(job.issue?.severity) &&
      nonEmpty(job.agentId) && AGENT_IDS.includes(job.agentId) && Array.isArray(job.engineIds) &&
      job.engineIds.every((id) => ENGINE_IDS.includes(id)) && Number.isInteger(job.attempt) &&
      Number.isInteger(job.maxAttempts) && job.attempt >= 1 && job.maxAttempts >= 1 && job.attempt <= job.maxAttempts &&
      Number.isFinite(job.deadlineAt) && job.deadlineAt >= now && Number.isFinite(job.createdAt) &&
      Number.isInteger(job.checkpointVersion) && job.checkpointVersion >= 0 && Array.isArray(job.artifacts);
    return valid ? undefined : { classification: 'permanent', code: 'invalid-job', message: 'Job envelope failed validation', retryable: false };
  }

  private async reject(job: JobEnvelope, code: string, message: string, status: OrchestrationStatus): Promise<OrchestrationOutcome> {
    try { await this.emit(job, code, status === 'deferred' ? 'deferred' : 'rejected', this.now()); }
    catch (_error) { /* Return the original fail-closed result; do not expose adapter errors. */ }
    return { status, jobId: job.jobId, error: { classification: status === 'deferred' ? 'provider-unavailable' : 'permanent', code, message, retryable: false } };
  }

  private async emit(job: JobEnvelope, action: string, outcome: AuditEvent['outcome'], occurredAt: number, code?: string): Promise<void> {
    this.auditSequence += 1;
    await this.audit.append({
      schemaVersion: 1, eventId: `${job.runId}:${job.jobId}:a1:${this.auditSequence}`,
      runId: job.runId, jobId: job.jobId, actor: 'A1', action, outcome, occurredAt,
      evidence: [], ...(code ? { details: { errorCode: code } } : {})
    });
  }
}

function nonEmpty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
