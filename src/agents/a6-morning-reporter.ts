import type { AgentContext, AgentContract, AuditLoggingAdapter, MorningReportingAdapter } from '../types/adapters.js';
import type { AgentResult, EvidenceReference, JobEnvelope, MorningReport, ReportPayload, ReportResult } from '../types/contracts.js';
import { cancelled, contextError, emitAgentAudit, failure, makeResult, nonEmpty, validEvidence } from './agent-utils.js';

export class A6MorningReporterAgent implements AgentContract<ReportPayload, ReportResult> {
  readonly agentId = 'A6' as const;
  constructor(private readonly renderer: MorningReportingAdapter, private readonly audit: AuditLoggingAdapter, private readonly now: () => number = Date.now) {}

  async execute(context: AgentContext, job: JobEnvelope<ReportPayload>): Promise<AgentResult<ReportResult>> {
    const start = this.now();
    const invalid = contextError(this.agentId, context, job, start);
    if (invalid) return makeResult<ReportResult>(job, this.agentId, 'failed', start, undefined, invalid);
    if (context.signal.aborted) return cancelled(job, this.agentId, start);
    const payload = job.payload;
    if (!payload || payload.runId !== job.runId || !Array.isArray(payload.items) || !Array.isArray(payload.recoveryEvents)) {
      return failure(job, this.agentId, 'invalid-report-input', 'Report input does not match the dispatched run', start);
    }
    try {
      const report = buildReport(payload, this.now());
      const rendered = await this.renderer.createReport({ report, signal: context.signal });
      const completedAt = this.now();
      if (context.signal.aborted) return cancelled(job, this.agentId, completedAt);
      if (completedAt >= job.deadlineAt) return failure(job, this.agentId, 'deadline-exceeded', 'Report generation exceeded the job deadline', completedAt, 'deadline-exceeded');
      const expectedMarkdown = renderMorningReportMarkdown(report);
      const reportEvidence = rendered.evidence.filter((item) => item.kind === 'audit' && validEvidence(item));
      if (rendered.markdown !== expectedMarkdown || reportEvidence.length === 0) {
        return failure(job, this.agentId, 'invalid-report-evidence', 'Report renderer did not preserve verified report content or provide report evidence', completedAt, 'invalid-evidence');
      }
      await emitAgentAudit(this.audit, job, this.agentId, 'morning-report-created', 'completed', completedAt, { itemCount: report.discovered.length }, reportEvidence);
      return makeResult(job, this.agentId, 'succeeded', this.now(), { report, markdown: expectedMarkdown }, undefined, reportEvidence);
    } catch (_error) {
      return failure(job, this.agentId, 'report-generation-failed', 'Morning report generation failed', this.now(), 'transient', true);
    }
  }
}

function buildReport(payload: ReportPayload, generatedAt: number): MorningReport {
  if (!Number.isFinite(generatedAt)) throw new Error('Invalid report timestamp');
  const items = payload.items;
  const byId = new Map<string, typeof items[number]>();
  for (const item of items) {
    if (!item || !nonEmpty(item.issue?.stableId) || item.issue.source !== 'sonarqube' || !nonEmpty(item.job?.jobId) || item.job.runId !== payload.runId) {
      throw new Error('Invalid report work item');
    }
    if (byId.has(item.issue.stableId)) throw new Error('Duplicate issue in report input');
    if (item.result && (item.result.runId !== payload.runId || item.result.jobId !== item.job.jobId || item.result.schemaVersion !== 1)) throw new Error('Mismatched result identity');
    if (item.repairResult && !verifiedRepair(item.repairResult, payload.runId, item.repairJobId ?? item.job.jobId)) throw new Error('Unverified repair result');
    if (item.deliveryReferences.some((ref) => !validDeliveryReference(ref, item.job.repairedCommitId))) throw new Error('Unverified delivery reference');
    byId.set(item.issue.stableId, item);
  }
  const discovered = [...byId.keys()].sort((left, right) => left.localeCompare(right, 'en'));
  const repaired = discovered.filter((id) => {
    const repair = byId.get(id)?.repairResult;
    return !!repair && repair.outcome === 'succeeded';
  });
  const failed = discovered.filter((id) => {
    const item = byId.get(id)!;
    return item.job.state === 'FAILED' || item.result?.outcome === 'failed' || item.repairResult?.outcome === 'failed';
  });
  const deferred = discovered.filter((id) => byId.get(id)?.job.state === 'DEFERRED' || byId.get(id)?.result?.outcome === 'deferred');
  const pending = discovered.filter((id) => {
    const item = byId.get(id)!;
    return !['COMPLETED', 'FAILED', 'DEFERRED'].includes(item.job.state) || (item.job.state === 'COMPLETED' && !item.result);
  });
  const localValidation = discovered.map((id) => {
    const { job } = byId.get(id)!;
    const evidence = job.localValidation;
    const identityValid = !!evidence && validEvidence(evidence) && evidence.commitId === job.repairedCommitId && evidence.checks.length === 4 &&
      ['typecheck', 'lint', 'test', 'build'].every((name) => evidence.checks.filter((check) => check.name === name && Number.isInteger(check.exitCode)).length === 1);
    const allPassed = identityValid && evidence!.checks.every((check) => check.exitCode === 0);
    const allFailedConsistently = identityValid && !evidence!.passed && evidence!.checks.some((check) => check.exitCode !== 0);
    return { jobId: job.jobId, status: !identityValid || (evidence!.passed !== allPassed) ? 'unavailable' as const : evidence!.passed ? 'verified' as const : allFailedConsistently ? 'failed' as const : 'unavailable' as const, ...(identityValid ? { commitId: evidence!.commitId } : {}) };
  });
  const qualityGates = discovered.map((id) => {
    const { job } = byId.get(id)!;
    const gate = job.remoteQualityGate;
    const trusted = !!gate && validEvidence(gate) && gate.commitId === job.repairedCommitId && nonEmpty(gate.analysisId) &&
      (gate.status === 'passed' || gate.status === 'failed' || gate.status === 'pending');
    return { jobId: job.jobId, status: !trusted ? 'unavailable' as const : gate!.status, ...(trusted ? { commitId: gate!.commitId } : {}) };
  });
  const recoveryEvents = payload.recoveryEvents.filter((event) => event.schemaVersion === 1 && event.runId === payload.runId &&
    event.action.startsWith('recovery-') && nonEmpty(event.eventId) && event.evidence.some((ref) => ref.kind === 'audit' && validEvidence(ref)));
  const deliveryReferences = items.flatMap((item) => item.deliveryReferences);
  return { runId: payload.runId, generatedAt, discovered, repaired, failed, deferred, pending, localValidation, qualityGates, recoveryEvents, deliveryReferences };
}

function verifiedRepair(result: NonNullable<ReportPayload['items'][number]['repairResult']>, runId: string, jobId: string): boolean {
  const value = result.value;
  return result.schemaVersion === 1 && result.runId === runId && result.jobId === jobId && result.agentId === 'A3' && result.outcome === 'succeeded' &&
    !!value && nonEmpty(value.commitId) && value.changedPaths.length > 0 && value.evidence.some((ref) => ref.kind === 'patch' && ref.commitId === value.commitId && validEvidence(ref)) &&
    result.evidence.some((ref) => ref.kind === 'patch' && ref.commitId === value.commitId && validEvidence(ref));
}
function validDeliveryReference(ref: EvidenceReference, commitId?: string): boolean {
  if (ref.kind !== 'pull-request' || !validEvidence(ref) || !commitId || ref.commitId !== commitId) return false;
  try { const url = new URL(ref.uri); return url.protocol === 'https:' && url.hostname === 'github.com' && /\/pull\/[1-9][0-9]*\/?$/.test(url.pathname); }
  catch { return false; }
}
export function renderMorningReportMarkdown(report: MorningReport): string {
  const list = (items: readonly string[]) => items.length ? items.map((item) => `- ${item}`).join('\n') : '- None';
  return [
    `# Verified morning report: ${report.runId}`,
    `Generated at: ${report.generatedAt}`,
    `Discovered (${report.discovered.length}):\n${list(report.discovered)}`,
    `Repaired (${report.repaired.length}):\n${list(report.repaired)}`,
    `Failed (${report.failed.length}):\n${list(report.failed)}`,
    `Deferred (${report.deferred.length}):\n${list(report.deferred)}`,
    `Pending (${report.pending.length}):\n${list(report.pending)}`,
    `Local validation: ${report.localValidation.map((item) => `${item.jobId}=${item.status}`).join(', ') || 'Unavailable'}`,
    `Quality gates: ${report.qualityGates.map((item) => `${item.jobId}=${item.status}`).join(', ') || 'Unavailable'}`,
    `Recovery events: ${report.recoveryEvents.map((event) => event.eventId).join(', ') || 'None verified'}`,
    `Delivery references: ${report.deliveryReferences.map((item) => item.uri).join(', ') || 'None verified'}`
  ].join('\n\n');
}
