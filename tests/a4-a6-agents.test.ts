import { describe, expect, it, vi } from 'vitest';
import { A4ValidatorAgent } from '../src/agents/a4-validator.js';
import { A5GitHubDeliveryAgent } from '../src/agents/a5-github-delivery.js';
import { A6MorningReporterAgent, renderMorningReportMarkdown } from '../src/agents/a6-morning-reporter.js';
import { AGENT_ENGINE_OWNERSHIP, createAgentTeam } from '../src/agents/register-agent-team.js';
import type { AgentContext } from '../src/types/adapters.js';
import type { AgentId, AuditEvent, DeliveryPayload, EvidenceReference, IssueJob, JobEnvelope, LocalValidationEvidence, MorningReport, ReportPayload, RepairReport, ValidationPayload } from '../src/types/contracts.js';

const hash = 'c'.repeat(64);
const audit = { append: vi.fn(async () => {}) };
const ctx = (agentId: AgentId, signal = new AbortController().signal): AgentContext => ({ agentId, signal });
function envelope<T>(agentId: AgentId, payload: T, deadlineAt = 5000): JobEnvelope<T> {
  return { schemaVersion: 1, runId: 'r2', jobId: 'j2', idempotencyKey: 'i2', agentId, engineIds: [], issue: { stableId: 'ISS-2', source: 'sonarqube', title: 'title', severity: 'MAJOR' }, payload, attempt: 1, maxAttempts: 2, deadlineAt, createdAt: 1, checkpointVersion: 0, artifacts: [] };
}
const checks = ['typecheck', 'lint', 'test', 'build'].map((name) => ({ name, exitCode: 0 }));
const localEvidence = (commitId = 'd'.repeat(40), passed = true): LocalValidationEvidence => ({ id: 'local', kind: 'test', uri: 'file:checks', sha256: hash, commitId, passed, checks: passed ? checks : checks.map((item, index) => ({ ...item, exitCode: index === 0 ? 1 : 0 })) });
const gate = (commitId = 'd'.repeat(40), status: 'passed' | 'failed' | 'pending' = 'passed') => ({ id: 'gate', kind: 'quality-gate' as const, uri: 'sonar:analysis', sha256: hash, commitId, status, analysisId: 'analysis-1', checkedAt: 10 });
const issueJob = (state: IssueJob['state'], validation = localEvidence()): IssueJob => ({ runId: 'r2', jobId: 'j2', idempotencyKey: 'i2', state, attempt: 1, maxAttempts: 2, deadlineAt: 5000, repairedCommitId: 'd'.repeat(40), localValidation: validation, remoteQualityGate: gate() });

describe('A4 validator foundation', () => {
  it('runs all local checks then separately verifies a passing remote gate for the same commit', async () => {
    const local = { validate: vi.fn(async () => localEvidence()) };
    const remote = { verify: vi.fn(async () => gate()) };
    const result = await new A4ValidatorAgent(local, remote, audit, () => 10).execute(ctx('A4'), envelope<ValidationPayload>('A4', { issueJob: issueJob('VALIDATING'), workspacePath: 'C:\\workspace' }));
    expect(result.outcome).toBe('succeeded');
    expect(local.validate).toHaveBeenCalledWith(expect.objectContaining({ checks: ['typecheck', 'lint', 'test', 'build'] }));
    expect(remote.verify).toHaveBeenCalledWith(expect.objectContaining({ commitId: 'd'.repeat(40) }));
  });
  it('fails closed on local evidence mismatch/failure and never queries the gate after local failure', async () => {
    const remote = { verify: vi.fn(async () => gate()) };
    const mismatch = new A4ValidatorAgent({ validate: async () => localEvidence('other') }, remote, audit, () => 10);
    expect((await mismatch.execute(ctx('A4'), envelope('A4', { issueJob: issueJob('VALIDATING'), workspacePath: 'relative' }))).error?.code).toBe('invalid-validation-request');
    expect((await mismatch.execute(ctx('A4'), envelope('A4', { issueJob: issueJob('VALIDATING'), workspacePath: 'C:\\workspace' }))).error?.code).toBe('invalid-local-validation-evidence');
    const invalidGate = new A4ValidatorAgent({ validate: async () => localEvidence() }, { verify: async () => ({ ...gate(), commitId: 'wrong' }) }, audit, () => 10);
    expect((await invalidGate.execute(ctx('A4'), envelope('A4', { issueJob: issueJob('VALIDATING'), workspacePath: 'C:\\\\workspace' }))).error?.code).toBe('invalid-quality-gate-evidence');
    const failed = new A4ValidatorAgent({ validate: async () => localEvidence('d'.repeat(40), false) }, remote, audit, () => 10);
    expect((await failed.execute(ctx('A4'), envelope('A4', { issueJob: issueJob('VALIDATING'), workspacePath: 'C:\\workspace' }))).error?.code).toBe('local-validation-failed');
    expect(remote.verify).not.toHaveBeenCalled();
  });
  it('rejects failed gates and handles cancellation and adapter exceptions', async () => {
    const agent = new A4ValidatorAgent({ validate: async () => localEvidence() }, { verify: async () => gate('d'.repeat(40), 'failed') }, audit, () => 10);
    expect((await agent.execute(ctx('A4'), envelope('A4', { issueJob: issueJob('VALIDATING'), workspacePath: 'C:\\workspace' }))).error?.code).toBe('quality-gate-not-passed');
    const controller = new AbortController(); controller.abort();
    expect((await agent.execute(ctx('A4', controller.signal), envelope('A4', { issueJob: issueJob('VALIDATING'), workspacePath: 'C:\\workspace' }))).outcome).toBe('paused');
    const throwing = new A4ValidatorAgent({ validate: async () => { throw Error('private'); } }, { verify: vi.fn() }, audit, () => 1);
    expect((await throwing.execute(ctx('A4'), envelope('A4', { issueJob: issueJob('VALIDATING'), workspacePath: 'C:\\workspace' }))).error?.message).not.toContain('private');
  });
});

describe('A5 GitHub delivery foundation', () => {
  const payload = (branch = 'nightguard/fix-1'): DeliveryPayload => ({ issueJob: issueJob('PR_CREATED'), commitId: 'd'.repeat(40), branch, artifacts: [] });
  const prUrl = 'https://github.com/example/repo/pull/12';
  const github = { publish: vi.fn(async () => ({ branch: 'nightguard/fix-1', pullRequestUrl: prUrl, evidence: [{ id: 'pr', kind: 'pull-request' as const, uri: prUrl, commitId: 'd'.repeat(40), sha256: hash }] })) };
  it('publishes a verified feature branch PR and explicitly requires human review', async () => {
    const result = await new A5GitHubDeliveryAgent(github, audit, () => 10).execute(ctx('A5'), envelope('A5', payload()));
    expect(result.outcome).toBe('succeeded');
    expect(result.value).toMatchObject({ branch: 'nightguard/fix-1', pullRequestUrl: prUrl, humanReviewRequired: true });
  });
  it('rejects main, missing validation, malformed PR evidence and adapter exceptions', async () => {
    const agent = new A5GitHubDeliveryAgent(github, audit, () => 10);
    expect((await agent.execute(ctx('A5'), envelope('A5', payload('main')))).error?.code).toBe('delivery-requirements-unmet');
    expect((await agent.execute(ctx('A5'), envelope('A5', payload('refs/heads/main')))).error?.code).toBe('delivery-requirements-unmet');
    expect((await agent.execute(ctx('A5'), envelope('A5', payload('feature/.lock')))).error?.code).toBe('delivery-requirements-unmet');
    const missing = { ...payload(), issueJob: { ...issueJob('PR_CREATED'), localValidation: undefined } };
    expect((await agent.execute(ctx('A5'), envelope('A5', missing))).error?.code).toBe('delivery-requirements-unmet');
    const invalid = new A5GitHubDeliveryAgent({ publish: async () => ({ branch: 'nightguard/fix-1', pullRequestUrl: 'not a URL', evidence: [] }) }, audit, () => 10);
    expect((await invalid.execute(ctx('A5'), envelope('A5', payload()))).error?.code).toBe('invalid-delivery-evidence');
    const throwing = new A5GitHubDeliveryAgent({ publish: async () => { throw Error('private'); } }, audit, () => 10);
    expect((await throwing.execute(ctx('A5'), envelope('A5', payload()))).error?.code).toBe('github-delivery-failed');
  });
});

describe('A6 morning report foundation', () => {
  const reportInput = (): ReportPayload => {
    const commitId = 'd'.repeat(40);
    const itemJob = issueJob('COMPLETED');
    const patch: EvidenceReference = { id: 'patch', kind: 'patch', uri: 'file:patch', commitId, sha256: hash };
    const repairValue: RepairReport = { commitId, changedPaths: ['src/a.ts'], artifacts: [], evidence: [patch] };
    const repairResult = { schemaVersion: 1 as const, runId: 'r2', jobId: 'j2', agentId: 'A3' as const, outcome: 'succeeded' as const, value: repairValue, evidence: [patch], completedAt: 2 };
    const pr: EvidenceReference = { id: 'pr', kind: 'pull-request', uri: 'https://github.com/example/repo/pull/12', commitId, sha256: hash };
    const recovery: AuditEvent = { schemaVersion: 1, eventId: 'recovery-1', runId: 'r2', jobId: 'j2', actor: 'A1', action: 'recovery-reconciled', outcome: 'completed', occurredAt: 4, evidence: [{ id: 'audit', kind: 'audit', uri: 'file:audit', sha256: hash }] };
    return { runId: 'r2', items: [{ issue: { stableId: 'ISS-2', source: 'sonarqube', title: 'untrusted', severity: 'MAJOR' }, job: itemJob, repairResult, result: { schemaVersion: 1, runId: 'r2', jobId: 'j2', agentId: 'A4', outcome: 'succeeded', evidence: [itemJob.localValidation!, itemJob.remoteQualityGate!], completedAt: 3 }, deliveryReferences: [pr] }], recoveryEvents: [recovery] };
  };
  it('reports categories, verified validation/gate, recovery and delivery evidence from the run payload', async () => {
    const renderer = { createReport: vi.fn(async ({ report }: { report: MorningReport }) => ({ markdown: renderMorningReportMarkdown(report), evidence: [{ id: 'report', kind: 'audit' as const, uri: 'file:report', sha256: hash }] })) };
    const result = await new A6MorningReporterAgent(renderer, audit, () => 99).execute(ctx('A6'), envelope('A6', reportInput()));
    expect(result.outcome).toBe('succeeded');
    expect(result.value?.report).toMatchObject({ discovered: ['ISS-2'], repaired: ['ISS-2'], pending: [], localValidation: [{ status: 'verified' }], qualityGates: [{ status: 'passed' }], recoveryEvents: [{ eventId: 'recovery-1' }] });
    expect(result.value?.report.deliveryReferences).toHaveLength(1);
  });
  it('sorts issue identifiers with explicit locale-aware ordering', async () => {
    const payload = reportInput();
    const item = payload.items[0];
    const orderedItems = [
      { ...item, issue: { ...item.issue, stableId: 'a-issue' } },
      { ...item, issue: { ...item.issue, stableId: 'Z-issue' } }
    ];
    const renderer = { createReport: async ({ report }: { report: MorningReport }) => ({ markdown: renderMorningReportMarkdown(report), evidence: [{ id: 'report', kind: 'audit' as const, uri: 'file:report', sha256: hash }] }) };
    const result = await new A6MorningReporterAgent(renderer, audit, () => 99).execute(ctx('A6'), envelope('A6', { ...payload, items: orderedItems }));
    expect(result.outcome).toBe('succeeded');
    expect(result.value?.report.discovered).toEqual(['a-issue', 'Z-issue']);
  });
  it('labels missing evidence unavailable and rejects mismatched renderer content or run identity', async () => {
    const payload = reportInput();
    const mismatch = new A6MorningReporterAgent({ createReport: async () => ({ markdown: 'fabricated', evidence: [{ id: 'report', kind: 'audit', uri: 'file:report' }] }) }, audit, () => 99);
    expect((await mismatch.execute(ctx('A6'), envelope('A6', payload))).error?.code).toBe('invalid-report-evidence');
    const badIdentity = { ...payload, runId: 'other' };
    expect((await mismatch.execute(ctx('A6'), envelope('A6', badIdentity))).error?.code).toBe('invalid-report-input');
    const duplicate = { ...payload, items: [...payload.items, payload.items[0]] };
    expect((await mismatch.execute(ctx('A6'), envelope('A6', duplicate))).error?.code).toBe('report-generation-failed');
    const invalidResult = { ...payload, items: [{ ...payload.items[0], result: { ...payload.items[0].result!, jobId: 'wrong' } }] };
    expect((await mismatch.execute(ctx('A6'), envelope('A6', invalidResult))).error?.code).toBe('report-generation-failed');
    const badDelivery = { ...payload, items: [{ ...payload.items[0], deliveryReferences: [{ ...payload.items[0].deliveryReferences[0], commitId: 'wrong' }] }] };
    expect((await mismatch.execute(ctx('A6'), envelope('A6', badDelivery))).error?.code).toBe('report-generation-failed');
    const faithful = { createReport: async ({ report }: { report: MorningReport }) => ({ markdown: renderMorningReportMarkdown(report), evidence: [{ id: 'report', kind: 'audit' as const, uri: 'file:report', sha256: hash }] }) };
    const unavailableItem = { ...payload.items[0], issue: { ...payload.items[0].issue, stableId: 'ISS-3' }, job: { ...payload.items[0].job, jobId: 'j3', state: 'FAILED' as const, localValidation: undefined, remoteQualityGate: undefined }, repairResult: undefined, result: undefined, deliveryReferences: [] };
    const unavailable = await new A6MorningReporterAgent(faithful, audit, () => 99).execute(ctx('A6'), envelope('A6', { ...payload, items: [unavailableItem], recoveryEvents: [] }));
    expect(unavailable.value?.report).toMatchObject({ failed: ['ISS-3'], localValidation: [{ status: 'unavailable' }], qualityGates: [{ status: 'unavailable' }], recoveryEvents: [], deliveryReferences: [] });
  });
});

describe('A1 team registration and ownership', () => {
  it('registers A2-A6 through A1 and routes a local scan through the injected ports', async () => {
    const omega = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), dispatch: async (job: JobEnvelope, executor: { execute: (context: AgentContext, job: JobEnvelope) => Promise<import('../src/types/contracts.js').AgentResult> }) => executor.execute(ctx(job.agentId), job) };
    const team = createAgentTeam({ omega, audit, sonar: { discover: async () => [] }, tirion: { repair: async () => { throw Error('unused'); } }, repairScope: { workspacePath: 'C:\\repo', allowedPaths: ['src/a.ts'] }, localValidation: { validate: async () => localEvidence() }, remoteQualityGate: { verify: async () => gate() }, github: { publish: async () => { throw Error('unused'); } }, reporting: { createReport: async ({ report }) => ({ markdown: renderMorningReportMarkdown(report), evidence: [{ id: 'report', kind: 'audit', uri: 'file:report', sha256: hash }] }) }, now: () => 10 });
    expect(Object.keys(team.agents)).toEqual(['A2', 'A3', 'A4', 'A5', 'A6']);
    expect(AGENT_ENGINE_OWNERSHIP.A3).toEqual(['E05', 'E13']);
    await team.orchestrator.start();
    const outcome = await team.orchestrator.dispatch(envelope('A2', { commitId: 'abc' }));
    expect(outcome.status).toBe('completed');
    await team.orchestrator.stop();
  });
});
