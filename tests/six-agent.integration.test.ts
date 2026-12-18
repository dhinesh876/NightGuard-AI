import { describe, expect, it, vi } from 'vitest';
import { createAgentTeam } from '../src/agents/register-agent-team.js';
import { completeIssue, transitionIssue } from '../src/core/issue-state-machine.js';
import { renderMorningReportMarkdown } from '../src/agents/a6-morning-reporter.js';
import type { AgentContract, OmegaCoordinatorAdapter } from '../src/types/adapters.js';
import type { AgentId, AgentResult, AuditEvent, IssueJob, IssueReference, JobEnvelope, LocalValidationEvidence, RemoteQualityGateEvidence } from '../src/types/contracts.js';

const HASH = 'f'.repeat(64);
const COMMIT = 'a'.repeat(40);
const ISSUE: IssueReference = { stableId: 'SONAR-7', source: 'sonarqube', title: 'test issue', severity: 'MAJOR' };
const checks = ['typecheck', 'lint', 'test', 'build'].map((name) => ({ name, exitCode: 0 }));
const local = (passed = true): LocalValidationEvidence => ({ id: 'local-1', kind: 'test', uri: 'file:checks', sha256: HASH, commitId: COMMIT, passed, checks: passed ? checks : checks.map((x, i) => ({ ...x, exitCode: i ? 0 : 1 })) });
const gate = (status: 'passed' | 'failed' | 'pending' = 'passed'): RemoteQualityGateEvidence => ({ id: 'gate-1', kind: 'quality-gate', uri: 'sonar:gate/1', sha256: HASH, commitId: COMMIT, status, analysisId: 'analysis-1', checkedAt: 10 });
const patch = { id: 'patch-1', kind: 'patch' as const, uri: 'file:patch', sha256: HASH, commitId: COMMIT };
const PR = { id: 'pr-1', kind: 'pull-request' as const, uri: 'https://github.com/example/repo/pull/7', sha256: HASH, commitId: COMMIT };

function makeTeam(options: { localEvidence?: LocalValidationEvidence; qualityGate?: RemoteQualityGateEvidence; issueSignal?: AbortSignal; now?: () => number } = {}) {
  const audit = { append: vi.fn(async (_event: AuditEvent) => {}) };
  const ports = {
    sonar: { discover: vi.fn(async () => [ISSUE, ISSUE]) },
    tirion: { repair: vi.fn(async () => ({ commitId: COMMIT, changedPaths: ['src/fix.ts'], artifacts: [{ id: 'artifact', uri: 'file:patch', sha256: HASH, mediaType: 'text/plain' }], evidence: [patch] })) },
    localValidation: { validate: vi.fn(async () => options.localEvidence ?? local()) },
    remoteQualityGate: { verify: vi.fn(async () => options.qualityGate ?? gate()) },
    github: { publish: vi.fn(async ({ branch }: { branch: string }) => ({ branch, pullRequestUrl: PR.uri, evidence: [PR] })) },
    reporting: { createReport: vi.fn(async ({ report }: { report: import('../src/types/contracts.js').MorningReport }) => ({ markdown: renderMorningReportMarkdown(report), evidence: [{ id: 'report', kind: 'audit' as const, uri: 'file:report', sha256: HASH }] })) }
  };
  const omega: OmegaCoordinatorAdapter = {
    async start() {}, async stop() {},
    async dispatch<T>(job: JobEnvelope<T>, executor: AgentContract<T>): Promise<AgentResult> {
      return executor.execute({ agentId: job.agentId, signal: options.issueSignal ?? new AbortController().signal }, job);
    }
  };
  const team = createAgentTeam({ omega, audit, ...ports, repairScope: { workspacePath: 'C:\\repo', allowedPaths: ['src/fix.ts'] }, now: options.now ?? (() => 10) });
  const submit = async <T>(agentId: AgentId, jobId: string, payload: T, issue: IssueReference = ISSUE, deadlineAt = 9e15) => {
    const job: JobEnvelope<T> = { schemaVersion: 1, runId: 'integration-run', jobId, idempotencyKey: `key-${jobId}`, agentId, engineIds: [], issue, payload, attempt: 1, maxAttempts: 2, deadlineAt, createdAt: 1, checkpointVersion: 0, artifacts: [] };
    return team.orchestrator.dispatch(job);
  };
  return { team, ports, submit };
}
function ledger(jobId: string, state: IssueJob['state'], extra: Partial<IssueJob> = {}): IssueJob {
  return { runId: 'integration-run', jobId, idempotencyKey: `key-${jobId}`, state, attempt: 1, maxAttempts: 2, deadlineAt: 9e15, ...extra };
}

describe('six-agent local workflow through A1 (test doubles only)', () => {
  it('discovers/deduplicates, repairs, validates locally, publishes a safe PR, verifies the gate and reports completion', async () => {
    const { team, ports, submit } = makeTeam();
    await team.orchestrator.start();
    const discovery = await submit('A2', 'a2-discovery', { commitId: 'base' });
    expect(discovery.status).toBe('completed');
    const scan = discovery.result!.value as { issues: IssueReference[]; duplicatesFiltered: number };
    expect(scan).toMatchObject({ issues: [ISSUE], duplicatesFiltered: 1 });

    let issueJob = transitionIssue(ledger('a3-repair', 'DISCOVERED'), 'QUEUED', 10);
    issueJob = transitionIssue(issueJob, 'IN_PROGRESS', 10);
    const repair = await submit('A3', 'a3-repair', { issueJob, requestedPaths: ['src/fix.ts'], operations: ['edit'] }, scan.issues[0]);
    expect(repair.status).toBe('completed');
    const repaired = repair.result!.value as { commitId: string; evidence: typeof patch[] };
    expect(repaired.evidence).toContainEqual(patch);
    issueJob = { ...transitionIssue(issueJob, 'REPAIR_GENERATED', 10), repairedCommitId: repaired.commitId };
    issueJob = transitionIssue(issueJob, 'VALIDATING', 10);
    const localJob = ledger('a4-local', 'VALIDATING', { repairedCommitId: COMMIT });
    const localOutcome = await submit('A4', 'a4-local', { issueJob: localJob, workspacePath: 'C:\\repo', phase: 'local' }, scan.issues[0]);
    expect(localOutcome.status).toBe('completed');
    const validation = (localOutcome.result!.value as { localValidation: LocalValidationEvidence }).localValidation;
    issueJob = { ...transitionIssue(issueJob, 'PR_CREATED', 10), jobId: 'a5-delivery', idempotencyKey: 'key-a5-delivery', localValidation: validation };
    const delivery = await submit('A5', 'a5-delivery', { issueJob, commitId: repaired.commitId, branch: 'nightguard/fix-7', artifacts: [] }, scan.issues[0]);
    expect(delivery.status).toBe('completed');
    const pr = delivery.result!.value as { evidence: typeof PR[]; pullRequestUrl: string };
    expect(pr.evidence).toContainEqual(PR);

    issueJob = { ...transitionIssue(issueJob, 'QUALITY_GATE', 10), jobId: 'a4-gate', idempotencyKey: 'key-a4-gate' };
    const gateOutcome = await submit('A4', 'a4-gate', { issueJob, workspacePath: 'C:\\repo', phase: 'quality-gate' }, scan.issues[0]);
    expect(gateOutcome.status).toBe('completed');
    const gateEvidence = (gateOutcome.result!.value as { remoteQualityGate: RemoteQualityGateEvidence }).remoteQualityGate;
    issueJob = completeIssue({ ...issueJob, remoteQualityGate: gateEvidence }, 10);
    const report = await submit('A6', 'a6-report', { runId: 'integration-run', items: [{ issue: scan.issues[0], job: issueJob, repairResult: repair.result, repairJobId: 'a3-repair', result: gateOutcome.result, deliveryReferences: pr.evidence }], recoveryEvents: [] });
    expect(report.status).toBe('completed');
    expect((report.result!.value as { report: { repaired: string[]; qualityGates: { status: string }[]; deliveryReferences: unknown[] } }).report).toMatchObject({ repaired: ['SONAR-7'], qualityGates: [{ status: 'passed' }], deliveryReferences: [PR] });
    expect(ports.github.publish).toHaveBeenCalledOnce();
    await team.orchestrator.stop();
  });

  it('blocks unauthorized repair, failed local validation, unsafe delivery and a non-passing gate from completion', async () => {
    const failedLocalTeam = makeTeam({ localEvidence: local(false), qualityGate: gate('pending') });
    await failedLocalTeam.team.orchestrator.start();
    const discovery = await failedLocalTeam.submit('A2', 'scan', { commitId: 'base' });
    const issue = (discovery.result!.value as { issues: IssueReference[] }).issues[0];
    const repairJob = ledger('repair', 'IN_PROGRESS');
    const unauthorized = await failedLocalTeam.submit('A3', 'repair', { issueJob: repairJob, requestedPaths: ['../secret'], operations: ['edit'] }, issue);
    expect(unauthorized.result?.error?.code).toBe('repair-scope-denied');
    expect(failedLocalTeam.ports.tirion.repair).not.toHaveBeenCalled();

    const a4Job = ledger('validate', 'VALIDATING', { repairedCommitId: COMMIT });
    const validation = await failedLocalTeam.submit('A4', 'validate', { issueJob: a4Job, workspacePath: 'C:\\repo', phase: 'local' }, issue);
    expect(validation.result?.error?.code).toBe('local-validation-failed');
    const a5Job = ledger('delivery', 'PR_CREATED', { repairedCommitId: COMMIT, localValidation: local(false) });
    const blockedDelivery = await failedLocalTeam.submit('A5', 'delivery', { issueJob: a5Job, commitId: COMMIT, branch: 'main', artifacts: [] }, issue);
    expect(blockedDelivery.result?.error?.code).toBe('delivery-requirements-unmet');
    expect(failedLocalTeam.ports.github.publish).not.toHaveBeenCalled();

    const gateJob = ledger('gate', 'QUALITY_GATE', { repairedCommitId: COMMIT, localValidation: local() });
    const gateOutcome = await failedLocalTeam.submit('A4', 'gate', { issueJob: gateJob, workspacePath: 'C:\\repo', phase: 'quality-gate' }, issue);
    expect(gateOutcome.result?.error?.code).toBe('quality-gate-not-passed');
    expect(() => completeIssue(gateJob, 10)).toThrow('quality-gate');
    await failedLocalTeam.team.orchestrator.stop();
  });

  it('fails closed when remote quality-gate evidence is missing', async () => {
    const { team, ports, submit } = makeTeam();
    await team.orchestrator.start();
    ports.remoteQualityGate.verify.mockResolvedValueOnce(null as unknown as RemoteQualityGateEvidence);
    const gateJob = ledger('missing-gate', 'QUALITY_GATE', { repairedCommitId: COMMIT, localValidation: local() });
    const outcome = await submit('A4', 'missing-gate', { issueJob: gateJob, workspacePath: 'C:\\repo', phase: 'quality-gate' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result?.error?.code).toBe('invalid-quality-gate-evidence');
    expect(() => completeIssue(gateJob, 10)).toThrow('quality-gate');
    await team.orchestrator.stop();
  });

  it('rejects quality-gate evidence bound to a different repaired commit', async () => {
    const { team, ports, submit } = makeTeam();
    await team.orchestrator.start();
    const mismatch = { ...gate(), commitId: 'b'.repeat(40) };
    ports.remoteQualityGate.verify.mockResolvedValueOnce(mismatch);
    const gateJob = ledger('mismatched-gate', 'QUALITY_GATE', { repairedCommitId: COMMIT, localValidation: local() });
    const outcome = await submit('A4', 'mismatched-gate', { issueJob: gateJob, workspacePath: 'C:\\repo', phase: 'quality-gate' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result?.error?.code).toBe('invalid-quality-gate-evidence');
    expect(() => completeIssue({ ...gateJob, remoteQualityGate: mismatch }, 10)).toThrow('commit');
    await team.orchestrator.stop();
  });

  it('blocks completion when the remote quality gate fails', async () => {
    const { team, ports, submit } = makeTeam();
    await team.orchestrator.start();
    ports.remoteQualityGate.verify.mockResolvedValueOnce(gate('failed'));
    const gateJob = ledger('failed-gate', 'QUALITY_GATE', { repairedCommitId: COMMIT, localValidation: local() });
    const outcome = await submit('A4', 'failed-gate', { issueJob: gateJob, workspacePath: 'C:\\repo', phase: 'quality-gate' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result?.error?.code).toBe('quality-gate-not-passed');
    expect(() => completeIssue({ ...gateJob, remoteQualityGate: gate('failed') }, 10)).toThrow('quality gate');
    await team.orchestrator.stop();
  });

  it('rejects invalid PR evidence returned by the delivery adapter', async () => {
    const { team, ports, submit } = makeTeam();
    await team.orchestrator.start();
    const invalidUrl = 'https://example.net/example/repo/pull/7';
    ports.github.publish.mockResolvedValueOnce({ branch: 'nightguard/fix-7', pullRequestUrl: invalidUrl, evidence: [{ ...PR, uri: invalidUrl }] });
    const deliveryJob = ledger('invalid-pr', 'PR_CREATED', { repairedCommitId: COMMIT, localValidation: local() });
    const outcome = await submit('A5', 'invalid-pr', { issueJob: deliveryJob, commitId: COMMIT, branch: 'nightguard/fix-7', artifacts: [] });
    expect(outcome.status).toBe('failed');
    expect(outcome.result?.error?.code).toBe('invalid-delivery-evidence');
    expect(ports.github.publish).toHaveBeenCalledOnce();
    await team.orchestrator.stop();
  });

  it('stops delivery when the deadline expires during the GitHub adapter call', async () => {
    let expired = false;
    const { team, ports, submit } = makeTeam({ now: () => expired ? 11 : 10 });
    await team.orchestrator.start();
    ports.github.publish.mockImplementationOnce(async () => {
      expired = true;
      return { branch: 'nightguard/fix-7', pullRequestUrl: PR.uri, evidence: [PR] };
    });
    const deliveryJob = ledger('deadline-delivery', 'PR_CREATED', { repairedCommitId: COMMIT, localValidation: local() });
    const outcome = await submit('A5', 'deadline-delivery', { issueJob: deliveryJob, commitId: COMMIT, branch: 'nightguard/fix-7', artifacts: [] }, ISSUE, 11);
    expect(outcome.status).toBe('failed');
    expect(outcome.result?.error?.code).toBe('deadline-exceeded');
    expect(ports.github.publish).toHaveBeenCalledOnce();
    expect(ports.remoteQualityGate.verify).not.toHaveBeenCalled();
    await team.orchestrator.stop();
  });

  it('stops after cancellation during delivery and does not request a quality gate', async () => {
    const controller = new AbortController();
    const { team, ports, submit } = makeTeam({ issueSignal: controller.signal });
    await team.orchestrator.start();
    ports.github.publish.mockImplementationOnce(async () => {
      controller.abort();
      return { branch: 'nightguard/fix-7', pullRequestUrl: PR.uri, evidence: [PR] };
    });
    const deliveryJob = ledger('cancelled-delivery', 'PR_CREATED', { repairedCommitId: COMMIT, localValidation: local() });
    const outcome = await submit('A5', 'cancelled-delivery', { issueJob: deliveryJob, commitId: COMMIT, branch: 'nightguard/fix-7', artifacts: [] });
    expect(outcome.status).toBe('failed');
    expect(outcome.result?.outcome).toBe('paused');
    expect(outcome.result?.error?.code).toBe('cancelled');
    expect(ports.github.publish).toHaveBeenCalledOnce();
    expect(ports.remoteQualityGate.verify).not.toHaveBeenCalled();
    await team.orchestrator.stop();
  });

  it('fails closed when Sonar or GitHub adapters are unavailable', async () => {
    const sonarTeam = makeTeam();
    await sonarTeam.team.orchestrator.start();
    sonarTeam.ports.sonar.discover.mockRejectedValueOnce(new Error('unavailable'));
    const scan = await sonarTeam.submit('A2', 'unavailable-sonar', { commitId: 'base' });
    expect(scan.status).toBe('failed');
    expect(scan.result?.error?.code).toBe('sonarqube-discovery-failed');
    expect(sonarTeam.ports.tirion.repair).not.toHaveBeenCalled();
    await sonarTeam.team.orchestrator.stop();

    const githubTeam = makeTeam();
    await githubTeam.team.orchestrator.start();
    githubTeam.ports.github.publish.mockRejectedValueOnce(new Error('unavailable'));
    const deliveryJob = ledger('unavailable-github', 'PR_CREATED', { repairedCommitId: COMMIT, localValidation: local() });
    const delivery = await githubTeam.submit('A5', 'unavailable-github', { issueJob: deliveryJob, commitId: COMMIT, branch: 'nightguard/fix-7', artifacts: [] });
    expect(delivery.status).toBe('failed');
    expect(delivery.result?.error?.code).toBe('github-delivery-failed');
    expect(githubTeam.ports.remoteQualityGate.verify).not.toHaveBeenCalled();
    await githubTeam.team.orchestrator.stop();
  });

  it('reports failed, deferred, pending and gate-pending work from its records', async () => {
    const { team, submit } = makeTeam();
    await team.orchestrator.start();
    const failedJob = ledger('report-failed', 'FAILED');
    const deferredJob = ledger('report-deferred', 'DEFERRED');
    const pendingJob = ledger('report-pending', 'QUALITY_GATE', { repairedCommitId: COMMIT, remoteQualityGate: gate('pending') });
    const failedResult: AgentResult = { schemaVersion: 1, runId: 'integration-run', jobId: failedJob.jobId, agentId: 'A4', outcome: 'failed', evidence: [], completedAt: 10 };
    const deferredResult: AgentResult = { schemaVersion: 1, runId: 'integration-run', jobId: deferredJob.jobId, agentId: 'A4', outcome: 'deferred', evidence: [], completedAt: 10 };
    const report = await submit('A6', 'report-aggregation', {
      runId: 'integration-run',
      items: [
        { issue: { ...ISSUE, stableId: 'ISSUE-FAILED' }, job: failedJob, result: failedResult, deliveryReferences: [] },
        { issue: { ...ISSUE, stableId: 'ISSUE-DEFERRED' }, job: deferredJob, result: deferredResult, deliveryReferences: [] },
        { issue: { ...ISSUE, stableId: 'ISSUE-PENDING' }, job: pendingJob, deliveryReferences: [] }
      ],
      recoveryEvents: []
    });
    expect(report.status).toBe('completed');
    expect((report.result?.value as { report: { failed: string[]; deferred: string[]; pending: string[]; qualityGates: { status: string }[] } }).report).toMatchObject({
      failed: ['ISSUE-FAILED'], deferred: ['ISSUE-DEFERRED'], pending: ['ISSUE-PENDING'], qualityGates: [{ status: 'unavailable' }, { status: 'unavailable' }, { status: 'pending' }]
    });
    await team.orchestrator.stop();
  });
});
