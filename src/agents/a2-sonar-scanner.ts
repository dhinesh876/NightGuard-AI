import type { AgentContext, AgentContract, AuditLoggingAdapter, SonarQubeIssueDiscoveryAdapter } from '../types/adapters.js';
import type { AgentResult, EvidenceReference, IssueReference, SonarDiscoveryPayload, SonarDiscoveryReport, JobEnvelope } from '../types/contracts.js';
import { cancelled, contextError, emitAgentAudit, failure, makeResult, nonEmpty } from './agent-utils.js';

const SEVERITY_ORDER = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO'] as const;

export class A2SonarScannerAgent implements AgentContract<SonarDiscoveryPayload, SonarDiscoveryReport> {
  readonly agentId = 'A2' as const;
  constructor(private readonly sonar: SonarQubeIssueDiscoveryAdapter, private readonly audit: AuditLoggingAdapter, private readonly now: () => number = Date.now) {}

  async execute(context: AgentContext, job: JobEnvelope<SonarDiscoveryPayload>): Promise<AgentResult<SonarDiscoveryReport>> {
    const start = this.now();
    const invalid = contextError(this.agentId, context, job, start);
    if (invalid) return makeResult<SonarDiscoveryReport>(job, this.agentId, 'failed', start, undefined, invalid);
    if (context.signal.aborted) return cancelled(job, this.agentId, start);
    if (!nonEmpty(job.payload?.commitId)) return failure(job, this.agentId, 'invalid-discovery-request', 'A target commit is required for discovery', start);

    try {
      const raw = await this.sonar.discover(job.payload.commitId, context.signal);
      if (context.signal.aborted) return cancelled(job, this.agentId, this.now());
      if (this.now() >= job.deadlineAt) return failure(job, this.agentId, 'deadline-exceeded', 'Discovery exceeded the job deadline', this.now(), 'deadline-exceeded');
      const unique = new Map<string, IssueReference>();
      for (const candidate of raw) {
        const issue = normalizeIssue(candidate);
        if (!issue) return failure(job, this.agentId, 'invalid-sonarqube-issue', 'SonarQube returned an invalid issue record', this.now());
        if (!unique.has(issue.stableId)) unique.set(issue.stableId, issue);
      }
      const issues = [...unique.values()].sort(compareIssues);
      const report = { commitId: job.payload.commitId, issues, duplicatesFiltered: raw.length - unique.size };
      const evidence: EvidenceReference[] = issues.map((issue) => ({ id: `sonar:${issue.stableId}`, kind: 'issue', uri: `sonarqube:issue/${encodeURIComponent(issue.stableId)}` }));
      await emitAgentAudit(this.audit, job, this.agentId, 'issues-discovered', 'completed', this.now(), { issueCount: issues.length, duplicatesFiltered: report.duplicatesFiltered }, evidence);
      return makeResult(job, this.agentId, 'succeeded', this.now(), report, undefined, evidence);
    } catch (_error) {
      return failure(job, this.agentId, 'sonarqube-discovery-failed', 'SonarQube issue discovery failed', this.now(), 'transient', true);
    }
  }
}

function normalizeIssue(issue: IssueReference): IssueReference | undefined {
  if (!issue || issue.source !== 'sonarqube' || !nonEmpty(issue.stableId) || !nonEmpty(issue.title) || !nonEmpty(issue.severity)) return undefined;
  const severity = issue.severity.trim().toUpperCase() === 'INFORMATIONAL' ? 'INFO' : issue.severity.trim().toUpperCase();
  if (!SEVERITY_ORDER.includes(severity as typeof SEVERITY_ORDER[number])) return undefined;
  return { stableId: issue.stableId.trim(), source: 'sonarqube', title: issue.title.trim(), severity };
}
function compareIssues(left: IssueReference, right: IssueReference): number {
  const leftRank = SEVERITY_ORDER.indexOf(left.severity as typeof SEVERITY_ORDER[number]);
  const rightRank = SEVERITY_ORDER.indexOf(right.severity as typeof SEVERITY_ORDER[number]);
  if (leftRank !== rightRank) return leftRank - rightRank;
  return left.stableId < right.stableId ? -1 : left.stableId > right.stableId ? 1 : 0;
}
