import type { AgentContext, AgentContract, AuditLoggingAdapter, TirionRepairAdapter } from '../types/adapters.js';
import type { AgentResult, IssueReference, JobEnvelope, RepairPayload, RepairReport } from '../types/contracts.js';
import { cancelled, contextError, emitAgentAudit, failure, makeResult, nonEmpty, validEvidence } from './agent-utils.js';

export interface A3RepairOptions { readonly workspacePath: string; readonly allowedPaths: readonly string[]; readonly now?: () => number; }

/** Scope is fixed by trusted application configuration; issue text is passed as untrusted data only. */
export class A3TirionRepairAgent implements AgentContract<RepairPayload, RepairReport> {
  readonly agentId = 'A3' as const;
  private readonly allowedPaths: ReadonlySet<string>;
  private readonly now: () => number;

  constructor(private readonly tirion: TirionRepairAdapter, private readonly audit: AuditLoggingAdapter, private readonly options: A3RepairOptions) {
    if (!isAbsolutePath(options.workspacePath)) throw new Error('A3 workspace path must be absolute');
    const allowed = options.allowedPaths.map(normalizeRelativePath);
    if (allowed.some((path) => !path) || allowed.length === 0) throw new Error('A3 requires a non-empty safe path allowlist');
    this.allowedPaths = new Set(allowed as string[]);
    this.now = options.now ?? Date.now;
  }

  async execute(context: AgentContext, job: JobEnvelope<RepairPayload>): Promise<AgentResult<RepairReport>> {
    const start = this.now();
    const invalid = contextError(this.agentId, context, job, start);
    if (invalid) return makeResult<RepairReport>(job, this.agentId, 'failed', start, undefined, invalid);
    if (context.signal.aborted) return cancelled(job, this.agentId, start);
    const request = job.payload;
    if (!request || request.issueJob.runId !== job.runId || request.issueJob.jobId !== job.jobId || request.issueJob.state !== 'IN_PROGRESS' ||
      !nonEmpty(job.issue.stableId) || !nonEmpty(job.issue.title) || !Array.isArray(request.requestedPaths) || request.requestedPaths.length === 0 ||
      !Array.isArray(request.operations) || request.operations.length === 0 || request.operations.some((op) => op !== 'create' && op !== 'edit')) {
      return failure(job, this.agentId, 'invalid-repair-request', 'Repair request identity, scope, or operation is invalid', start);
    }
    const paths = request.requestedPaths.map(normalizeRelativePath);
    if (paths.some((path) => !path) || paths.some((path) => !this.allowedPaths.has(path as string))) {
      return failure(job, this.agentId, 'repair-scope-denied', 'Repair request includes a path outside the configured allowlist', start);
    }
    try {
      const repaired = await this.tirion.repair({
        job: request.issueJob,
        issue: untrustedIssue(job.issue),
        workspacePath: this.options.workspacePath,
        requestedPaths: paths as string[],
        allowedPaths: [...this.allowedPaths],
        operations: request.operations,
        signal: context.signal
      });
      const completedAt = this.now();
      if (context.signal.aborted) return cancelled(job, this.agentId, completedAt);
      if (completedAt >= job.deadlineAt) return failure(job, this.agentId, 'deadline-exceeded', 'Repair exceeded the job deadline', completedAt, 'deadline-exceeded');
      const changedPaths = repaired.changedPaths.map(normalizeRelativePath);
      const validResult = nonEmpty(repaired.commitId) && changedPaths.length > 0 && changedPaths.every((path) => !!path && paths.includes(path)) &&
        repaired.artifacts.length > 0 && repaired.evidence.some((item) => item.kind === 'patch' && item.commitId === repaired.commitId && validEvidence(item));
      if (!validResult) return failure(job, this.agentId, 'invalid-repair-evidence', 'Repair adapter returned changes outside scope or incomplete commit evidence', completedAt, 'invalid-evidence');
      const report: RepairReport = { commitId: repaired.commitId, changedPaths: changedPaths as string[], artifacts: repaired.artifacts, evidence: repaired.evidence };
      await emitAgentAudit(this.audit, job, this.agentId, 'repair-completed', 'completed', this.now(), { changedPathCount: changedPaths.length }, repaired.evidence);
      return makeResult(job, this.agentId, 'succeeded', this.now(), report, undefined, repaired.evidence);
    } catch (_error) {
      return failure(job, this.agentId, 'tirion-repair-failed', 'Tirion repair adapter failed', this.now(), 'transient', true);
    }
  }
}

function isAbsolutePath(value: string): boolean { return /^([a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/i.test(value); }
function normalizeRelativePath(value: string): string | undefined {
  if (typeof value !== 'string' || !value.trim() || [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return undefined;
  const normalized = value.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized) || normalized.includes(':')) return undefined;
  const segments = normalized.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git' || part.toLowerCase() === 'node_modules')) return undefined;
  return segments.join('/');
}
function untrustedIssue(issue: IssueReference): IssueReference {
  return { stableId: issue.stableId, source: 'sonarqube', title: issue.title, severity: issue.severity };
}
