import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { A2SonarScannerAgent } from '../src/agents/a2-sonar-scanner.js';
import { A3TirionRepairAgent } from '../src/agents/a3-tirion-repair.js';
import type { AgentContext } from '../src/types/adapters.js';
import type { AgentId, IssueJob, JobEnvelope, RepairPayload, SonarDiscoveryPayload } from '../src/types/contracts.js';

const audit = { append: vi.fn(async () => {}) };
const ctx = (agentId: AgentId, signal = new AbortController().signal): AgentContext => ({ agentId, signal });
function envelope<T>(agentId: AgentId, payload: T, deadlineAt = 5000): JobEnvelope<T> {
  return { schemaVersion: 1, runId: 'r1', jobId: 'j1', idempotencyKey: 'i1', agentId, engineIds: [], issue: { stableId: 'ISS-1', source: 'sonarqube', title: 'untrusted title', severity: 'MAJOR' }, payload, attempt: 1, maxAttempts: 2, deadlineAt, createdAt: 1, checkpointVersion: 0, artifacts: [] };
}
const issueJob = (state: IssueJob['state'] = 'IN_PROGRESS'): IssueJob => ({ runId: 'r1', jobId: 'j1', idempotencyKey: 'i1', state, attempt: 1, maxAttempts: 2, deadlineAt: 5000 });
const hash = 'a'.repeat(64);

describe('A2 Sonar scanner foundation', () => {
  it('normalizes, deduplicates and sorts issues with stable issue evidence', async () => {
    const sonar = { discover: vi.fn(async () => [
      { stableId: 'z', source: 'sonarqube' as const, title: ' Minor ', severity: 'minor' },
      { stableId: 'a', source: 'sonarqube' as const, title: 'Critical', severity: 'critical' },
      { stableId: 'm', source: 'sonarqube' as const, title: 'Major M', severity: 'major' },
      { stableId: 'b', source: 'sonarqube' as const, title: 'Major B', severity: 'MAJOR' },
      { stableId: 'a', source: 'sonarqube' as const, title: 'duplicate', severity: 'CRITICAL' }
    ]) };
    const agent = new A2SonarScannerAgent(sonar, audit, () => 10);
    const result = await agent.execute(ctx('A2'), envelope<SonarDiscoveryPayload>('A2', { commitId: 'abc' }));
    expect(result.outcome).toBe('succeeded');
    expect(result.value).toMatchObject({ issues: [{ stableId: 'a', severity: 'CRITICAL' }, { stableId: 'b', severity: 'MAJOR' }, { stableId: 'm', severity: 'MAJOR' }, { stableId: 'z', severity: 'MINOR' }], duplicatesFiltered: 1 });
    expect(result.evidence[0]).toMatchObject({ id: 'sonar:a', kind: 'issue' });
    expect(audit.append).toHaveBeenCalledOnce();
  });
  it('rejects bad issue data and handles cancellation, deadline and adapter failure', async () => {
    const bad = new A2SonarScannerAgent({ discover: async () => [{ stableId: 'x', source: 'sonarqube', title: 'X', severity: 'unknown' }] }, audit, () => 10);
    expect((await bad.execute(ctx('A2'), envelope('A2', { commitId: 'c' }))).error?.code).toBe('invalid-sonarqube-issue');
    const cancelledAgent = new A2SonarScannerAgent({ discover: vi.fn() }, audit, () => 10);
    const controller = new AbortController(); controller.abort();
    expect((await cancelledAgent.execute(ctx('A2', controller.signal), envelope('A2', { commitId: 'c' }))).outcome).toBe('paused');
    const expired = new A2SonarScannerAgent({ discover: vi.fn() }, audit, () => 10);
    expect((await expired.execute(ctx('A2'), envelope('A2', { commitId: 'c' }, 10))).error?.code).toBe('deadline-exceeded');
    const throws = new A2SonarScannerAgent({ discover: async () => { throw Error('private'); } }, audit, () => 1);
    expect((await throws.execute(ctx('A2'), envelope('A2', { commitId: 'c' }))).error?.message).not.toContain('private');
    const auditFailure = new A2SonarScannerAgent({ discover: async () => [] }, { append: async () => { throw Error('private'); } }, () => 1);
    expect((await auditFailure.execute(ctx('A2'), envelope('A2', { commitId: 'c' }))).error?.code).toBe('sonarqube-discovery-failed');
  });
});

describe('A3 Tirion repair foundation', () => {
  const config = { workspacePath: resolve('coverage', 'repair-workspace'), allowedPaths: ['src/allowed.ts'], now: () => 10 };
  const payload = (paths = ['src/allowed.ts'], operations: RepairPayload['operations'] = ['edit']): RepairPayload => ({ issueJob: issueJob(), requestedPaths: paths, operations });
  const repair = { repair: vi.fn(async () => ({ commitId: 'b'.repeat(40), changedPaths: ['src/allowed.ts'], artifacts: [{ id: 'art', uri: 'file:patch', sha256: hash, mediaType: 'text/plain' }], evidence: [{ id: 'patch', kind: 'patch' as const, uri: 'file:patch', commitId: 'b'.repeat(40), sha256: hash }] })) };

  it('rejects unsafe workspace policy and incomplete patch evidence', async () => {
    expect(() => new A3TirionRepairAgent(repair, audit, { ...config, workspacePath: 'relative' })).toThrow('absolute');
    expect(() => new A3TirionRepairAgent(repair, audit, { ...config, allowedPaths: ['../secret'] })).toThrow('allowlist');
    const missingEvidence = new A3TirionRepairAgent({ repair: async () => ({ ...(await repair.repair()), evidence: [] }) }, audit, config);
    expect((await missingEvidence.execute(ctx('A3'), envelope('A3', payload()))).error?.code).toBe('invalid-repair-evidence');
  });
  it('accepts only scoped changes and returns commit-bound patch evidence', async () => {
    const agent = new A3TirionRepairAgent(repair, audit, config);
    const result = await agent.execute(ctx('A3'), envelope('A3', payload()));
    expect(result.outcome).toBe('succeeded');
    expect(result.value?.changedPaths).toEqual(['src/allowed.ts']);
    expect(repair.repair).toHaveBeenCalledWith(expect.objectContaining({ allowedPaths: ['src/allowed.ts'], operations: ['edit'] }));
  });
  it('rejects traversal and unauthorized operations without invoking the repair adapter', async () => {
    repair.repair.mockClear();
    const agent = new A3TirionRepairAgent(repair, audit, config);
    expect((await agent.execute(ctx('A3'), envelope('A3', payload(['../secret'])))).error?.code).toBe('repair-scope-denied');
    expect((await agent.execute(ctx('A3'), envelope('A3', payload(['src/allowed.ts'], ['delete' as never])))).error?.code).toBe('invalid-repair-request');
    expect(repair.repair).not.toHaveBeenCalled();
  });
  it('fails closed on adapter failure, out-of-scope results, deadline and cancellation', async () => {
    const throwing = new A3TirionRepairAgent({ repair: async () => { throw Error('private'); } }, audit, config);
    expect((await throwing.execute(ctx('A3'), envelope('A3', payload()))).outcome).toBe('failed');
    const outside = new A3TirionRepairAgent({ repair: async () => ({ ...(await repair.repair()), changedPaths: ['src/elsewhere.ts'] }) }, audit, config);
    expect((await outside.execute(ctx('A3'), envelope('A3', payload()))).error?.code).toBe('invalid-repair-evidence');
    const expired = new A3TirionRepairAgent(repair, audit, { ...config, now: () => 5000 });
    expect((await expired.execute(ctx('A3'), envelope('A3', payload()))).error?.code).toBe('deadline-exceeded');
    const controller = new AbortController(); controller.abort();
    expect((await new A3TirionRepairAgent(repair, audit, config).execute(ctx('A3', controller.signal), envelope('A3', payload()))).outcome).toBe('paused');
  });
});
