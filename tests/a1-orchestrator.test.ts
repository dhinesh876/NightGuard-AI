import { afterEach, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { A1Orchestrator } from '../src/agents/a1-orchestrator.js';
import { OmegaSdkCoordinatorAdapter } from '../src/integrations/omega/omega-sdk-coordinator.js';
import { AGENT_IDS } from '../src/types/contracts.js';
import type { AgentContract, AuditLoggingAdapter, OmegaCoordinatorAdapter } from '../src/types/adapters.js';
import type { AgentId, AgentResult, AuditEvent, JobEnvelope } from '../src/types/contracts.js';

const makeJob = (overrides: Partial<JobEnvelope> = {}): JobEnvelope => ({
  schemaVersion: 1, runId: 'run-a', jobId: 'job-a', idempotencyKey: 'idem-a', agentId: 'A1',
  engineIds: ['E02'], issue: { stableId: 'SONAR-1', source: 'sonarqube', title: 'Issue', severity: 'MAJOR' },
  payload: { task: 'local-only' }, attempt: 1, maxAttempts: 2, deadlineAt: 5000, createdAt: 1000,
  checkpointVersion: 0, artifacts: [], ...overrides
});
const successAgent = (agentId: AgentId = 'A1'): AgentContract => ({
  agentId,
  async execute(_context, job) {
    return { schemaVersion: 1, runId: job.runId, jobId: job.jobId, agentId, outcome: 'succeeded', evidence: [], completedAt: 1100 };
  }
});
class FakeAudit implements AuditLoggingAdapter {
  readonly events: AuditEvent[] = [];
  fail = false;
  async append(event: AuditEvent) { if (this.fail) throw new Error('hidden audit failure'); this.events.push(event); }
}
class FakeOmega implements OmegaCoordinatorAdapter {
  started = false;
  calls = 0;
  roles: readonly AgentId[] = [];
  shouldFail = false;
  overrideResult?: AgentResult;
  async start(roles: readonly AgentId[]) { this.started = true; this.roles = roles; }
  async stop() { this.started = false; }
  async dispatch<T>(job: JobEnvelope<T>, executor: AgentContract<T>): Promise<AgentResult> {
    this.calls += 1;
    if (this.shouldFail) throw new Error('private adapter details');
    if (this.overrideResult) return this.overrideResult;
    return executor.execute({ agentId: job.agentId, signal: new AbortController().signal }, job);
  }
}
function setup(agentId: AgentId = 'A1') {
  const omega = new FakeOmega();
  const audit = new FakeAudit();
  const orchestrator = new A1Orchestrator({ omega, audit, now: () => 1200 });
  orchestrator.registerAgent(successAgent(agentId));
  return { omega, audit, orchestrator };
}

const realAdapters: OmegaSdkCoordinatorAdapter[] = [];
afterEach(async () => { await Promise.all(realAdapters.splice(0).map((adapter) => adapter.stop('test', 'cleanup'))); });

describe('A1 orchestrator with injected ports', () => {
  it('starts the approved six-role roster and shuts down once', async () => {
    const { omega, orchestrator } = setup();
    await orchestrator.start();
    expect(omega.roles).toEqual(AGENT_IDS);
    await expect(orchestrator.start()).rejects.toThrow('current lifecycle');
    await expect(() => orchestrator.registerAgent(successAgent('A2'))).toThrow('before coordinator startup');
    await orchestrator.stop();
    await orchestrator.stop();
    expect(omega.started).toBe(false);
    await expect(orchestrator.start()).rejects.toThrow('current lifecycle');
  });
  it('rejects duplicate and unsupported agent registrations before startup', () => {
    const { orchestrator } = setup();
    expect(() => orchestrator.registerAgent(successAgent())).toThrow('already registered');
    const invalidAgent = { ...successAgent(), agentId: 'A7' as AgentId };
    expect(() => orchestrator.registerAgent(invalidAgent)).toThrow('Unsupported agent role');
  });
  it('uses the system clock when no clock is injected', async () => {
    const omega = new FakeOmega();
    const orchestrator = new A1Orchestrator({ omega, audit: new FakeAudit() });
    orchestrator.registerAgent(successAgent());
    await orchestrator.start();
    const now = Date.now();
    expect((await orchestrator.dispatch(makeJob({ deadlineAt: now + 60_000, createdAt: now }))).status).toBe('completed');
    await orchestrator.stop();
  });
  it('rejects dispatch before startup and after shutdown', async () => {
    const { orchestrator } = setup();
    expect((await orchestrator.dispatch(makeJob())).status).toBe('blocked');
    await orchestrator.start();
    await orchestrator.stop();
    expect((await orchestrator.dispatch(makeJob({ jobId: 'later', idempotencyKey: 'later' }))).status).toBe('blocked');
  });
  it('runs a valid typed job and emits structured audit events', async () => {
    const { omega, audit, orchestrator } = setup();
    await orchestrator.start();
    const outcome = await orchestrator.dispatch(makeJob());
    expect(outcome).toMatchObject({ status: 'completed', issueState: 'IN_PROGRESS', result: { outcome: 'succeeded' } });
    expect(omega.calls).toBe(1);
    expect(audit.events.map((event) => event.action)).toEqual(['job-dispatch-started', 'agent-succeeded']);
    expect(audit.events.every((event) => event.actor === 'A1')).toBe(true);
  });
  it('rejects malformed identifiers, unsupported engine ids and invalid attempt limits', async () => {
    const { orchestrator } = setup();
    await orchestrator.start();
    expect((await orchestrator.dispatch(makeJob({ jobId: ' ' }))).error?.code).toBe('invalid-job');
    expect((await orchestrator.dispatch(makeJob({ engineIds: ['E99' as never] }))).status).toBe('rejected');
    expect((await orchestrator.dispatch(makeJob({ issue: { ...makeJob().issue, source: 'other' as never } }))).status).toBe('rejected');
    expect((await orchestrator.dispatch(makeJob({ issue: { ...makeJob().issue, severity: ' ' } }))).status).toBe('rejected');
    expect((await orchestrator.dispatch(makeJob({ attempt: 3 }))).error?.code).toBe('invalid-job');
  });
  it('rejects expired work and unavailable roles without assigning', async () => {
    const { omega, orchestrator } = setup();
    await orchestrator.start();
    expect((await orchestrator.dispatch(makeJob({ deadlineAt: 1100 }))).error?.code).toBe('invalid-job');
    expect((await orchestrator.dispatch(makeJob({ agentId: 'A2', jobId: 'a2', idempotencyKey: 'a2' }))).status).toBe('deferred');
    expect(omega.calls).toBe(0);
  });
  it('prevents duplicate job and idempotency dispatches', async () => {
    const { omega, orchestrator } = setup();
    await orchestrator.start();
    await orchestrator.dispatch(makeJob());
    expect((await orchestrator.dispatch(makeJob())).error?.code).toBe('duplicate-job');
    expect((await orchestrator.dispatch(makeJob({ jobId: 'job-b' }))).error?.code).toBe('duplicate-job');
    expect(omega.calls).toBe(1);
  });
  it('returns fail-closed outcomes for failed assignment and mismatched agent results', async () => {
    const failed = setup();
    await failed.orchestrator.start();
    failed.omega.shouldFail = true;
    const failure = await failed.orchestrator.dispatch(makeJob());
    expect(failure).toMatchObject({ status: 'failed', error: { code: 'dispatch-failed', message: 'Agent dispatch or audit operation failed' } });
    expect(failure.error?.message).not.toContain('private');

    const mismatch = setup();
    await mismatch.orchestrator.start();
    mismatch.omega.overrideResult = { schemaVersion: 1, runId: 'other', jobId: 'job-a', agentId: 'A1', outcome: 'succeeded', evidence: [], completedAt: 1 };
    expect((await mismatch.orchestrator.dispatch(makeJob())).error?.code).toBe('invalid-agent-result');
  });
  it('returns deferred or failed results without claiming completion', async () => {
    const deferred = setup();
    await deferred.orchestrator.start();
    deferred.omega.overrideResult = { schemaVersion: 1, runId: 'run-a', jobId: 'job-a', agentId: 'A1', outcome: 'deferred', error: { classification: 'provider-unavailable', code: 'offline', message: 'not configured', retryable: false }, evidence: [], completedAt: 1300 };
    expect((await deferred.orchestrator.dispatch(makeJob())).status).toBe('deferred');
    expect(deferred.audit.events.at(-1)?.outcome).toBe('deferred');

    const failedResult = setup();
    await failedResult.orchestrator.start();
    failedResult.omega.overrideResult = { schemaVersion: 1, runId: 'run-a', jobId: 'job-a', agentId: 'A1', outcome: 'failed', evidence: [], completedAt: 1300 };
    expect((await failedResult.orchestrator.dispatch(makeJob())).status).toBe('failed');
  });
  it('does not dispatch when the audit logger fails before assignment', async () => {
    const { omega, audit, orchestrator } = setup();
    await orchestrator.start();
    audit.fail = true;
    expect((await orchestrator.dispatch(makeJob())).status).toBe('failed');
    expect(omega.calls).toBe(0);
  });
});

describe('real local Omega SDK adapter (no model or network calls)', () => {
  it('starts six real role societies, assigns and completes SDK work, and prepares a local process without running it', async () => {
    const adapter = new OmegaSdkCoordinatorAdapter({ harnessName: `nightguard-sdk-test-${Date.now()}`, sandboxBaseDir: resolve('coverage', 'omega-sdk'), now: () => 1000 });
    realAdapters.push(adapter);
    await adapter.start(AGENT_IDS);
    const job = makeJob({ deadlineAt: 5000 });
    const assignment = adapter.assignJob(job);
    expect(() => adapter.completeAssignment(job, assignment, { schemaVersion: 1, runId: 'other', jobId: job.jobId, agentId: 'A1', outcome: 'succeeded', evidence: [], completedAt: 1200 })).toThrow('completion evidence is invalid');
    const process = adapter.prepareAgentProcess(job, successAgent());
    expect(process.definition.name).toBe('A1-job-a');
    expect(process.definition.budget?.maxWallMs).toBe(4000);
    const result: AgentResult = { schemaVersion: 1, runId: job.runId, jobId: job.jobId, agentId: job.agentId, outcome: 'succeeded', evidence: [], completedAt: 1200 };
    adapter.completeAssignment(job, assignment, result);
    expect(() => adapter.assignJob(job)).toThrow('already used');
    await adapter.stop('run-a', 'test complete');
    realAdapters.splice(realAdapters.indexOf(adapter), 1);
  });
  it('rejects invalid role registration and duplicate start', async () => {
    const adapter = new OmegaSdkCoordinatorAdapter({ harnessName: `nightguard-sdk-invalid-${Date.now()}`, sandboxBaseDir: resolve('coverage', 'omega-sdk-invalid') });
    await expect(adapter.start(['A1'])).rejects.toThrow('six approved agent roles');
    await adapter.start(AGENT_IDS);
    await expect(adapter.start(AGENT_IDS)).rejects.toThrow('already started');
    await adapter.stop('test', 'cleanup');
  });
});
