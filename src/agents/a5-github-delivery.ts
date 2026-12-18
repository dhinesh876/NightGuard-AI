import type { AgentContext, AgentContract, AuditLoggingAdapter, GitHubDeliveryAdapter } from '../types/adapters.js';
import type { AgentResult, DeliveryPayload, DeliveryReport, EvidenceReference, JobEnvelope, LocalValidationEvidence } from '../types/contracts.js';
import { cancelled, contextError, emitAgentAudit, failure, makeResult, nonEmpty, validEvidence } from './agent-utils.js';

export class A5GitHubDeliveryAgent implements AgentContract<DeliveryPayload, DeliveryReport> {
  readonly agentId = 'A5' as const;
  constructor(private readonly github: GitHubDeliveryAdapter, private readonly audit: AuditLoggingAdapter, private readonly now: () => number = Date.now) {}

  async execute(context: AgentContext, job: JobEnvelope<DeliveryPayload>): Promise<AgentResult<DeliveryReport>> {
    const start = this.now();
    const invalid = contextError(this.agentId, context, job, start);
    if (invalid) return makeResult<DeliveryReport>(job, this.agentId, 'failed', start, undefined, invalid);
    if (context.signal.aborted) return cancelled(job, this.agentId, start);
    const request = job.payload;
    if (!request || !request.issueJob || request.issueJob.runId !== job.runId || request.issueJob.jobId !== job.jobId ||
      request.issueJob.state !== 'PR_CREATED' || !nonEmpty(request.commitId) || request.issueJob.repairedCommitId !== request.commitId ||
      !validBranch(request.branch) || !validLocalValidation(request.issueJob.localValidation, request.commitId) || !Array.isArray(request.artifacts)) {
      return failure(job, this.agentId, 'delivery-requirements-unmet', 'Delivery requires a safe feature branch and verified local validation for the requested commit', start, 'invalid-evidence');
    }
    try {
      const result = await this.github.publish({
        job: request.issueJob,
        commitId: request.commitId,
        branch: request.branch,
        artifacts: request.artifacts,
        localValidation: request.issueJob.localValidation!,
        signal: context.signal
      });
      const completedAt = this.now();
      if (context.signal.aborted) return cancelled(job, this.agentId, completedAt);
      if (completedAt >= job.deadlineAt) return failure(job, this.agentId, 'deadline-exceeded', 'GitHub delivery exceeded the job deadline', completedAt, 'deadline-exceeded');
      const prEvidence = result.evidence.find((item) => item.kind === 'pull-request' && item.commitId === request.commitId && item.uri === result.pullRequestUrl && validEvidence(item));
      if (!validBranch(result.branch) || result.branch.toLowerCase() === 'main' || result.branch !== request.branch || !validPullRequestUrl(result.pullRequestUrl) || !prEvidence) {
        return failure(job, this.agentId, 'invalid-delivery-evidence', 'GitHub adapter returned an invalid branch or pull-request reference', completedAt, 'invalid-evidence');
      }
      const evidence: readonly EvidenceReference[] = result.evidence;
      await emitAgentAudit(this.audit, job, this.agentId, 'pull-request-created', 'completed', completedAt, { branch: result.branch }, evidence);
      const report: DeliveryReport = { branch: result.branch, pullRequestUrl: result.pullRequestUrl, humanReviewRequired: true, evidence };
      return makeResult(job, this.agentId, 'succeeded', this.now(), report, undefined, evidence);
    } catch (_error) {
      return failure(job, this.agentId, 'github-delivery-failed', 'GitHub delivery adapter failed', this.now(), 'transient', true);
    }
  }
}

function validBranch(branch: string): boolean {
  if (!nonEmpty(branch) || branch.toLowerCase().split('/').at(-1) === 'main' || branch.includes('..') || branch.includes('//') || branch.includes('@{') ||
      branch.startsWith('/') || branch.endsWith('/') || branch.startsWith('.') || branch.endsWith('.') || [...branch].some((char) => char.charCodeAt(0) <= 32 || '~^:?*[\\\\'.includes(char))) return false;
  return branch.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}
function validPullRequestUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/pull\/[1-9][0-9]*\/?$/.test(url.pathname);
  } catch { return false; }
}
function validLocalValidation(evidence: LocalValidationEvidence | undefined, commitId: string): boolean {
  return !!evidence && evidence.kind === 'test' && evidence.passed && evidence.commitId === commitId && nonEmpty(evidence.id) && nonEmpty(evidence.uri) &&
    /^[a-f0-9]{64}$/i.test(evidence.sha256 ?? '') && ['typecheck', 'lint', 'test', 'build'].every((name) => evidence.checks.filter((item) => item.name === name && item.exitCode === 0).length === 1) && evidence.checks.length === 4;
}
