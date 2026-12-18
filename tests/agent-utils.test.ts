import { describe, expect, it, vi } from 'vitest';
import { agentContract, cancelled, checkNamesMatch, contextError, emitAgentAudit, failure, isDeadline, isRecord, makeResult, nonEmpty, validEvidence } from '../src/agents/agent-utils.js';
import type { AgentContext, AgentContract } from '../src/types/adapters.js';
import type { AgentId, JobEnvelope } from '../src/types/contracts.js';

const makeJob = (agentId: AgentId = 'A2', deadlineAt = 100): JobEnvelope => ({
  schemaVersion: 1, runId: 'r', jobId: 'j', idempotencyKey: 'i', agentId, engineIds: [],
  issue: { stableId: 's', source: 'sonarqube', title: 't', severity: 'MAJOR' }, payload: {},
  attempt: 1, maxAttempts: 1, deadlineAt, createdAt: 1, checkpointVersion: 0, artifacts: []
});
const context = (agentId: AgentId, signal = new AbortController().signal): AgentContext => ({ agentId, signal });

describe('shared agent foundation helpers', () => {
  it('validates identity and deadlines and creates standardized results', async () => {
    const job = makeJob();
    expect(contextError('A2', context('A3'), job, 1)?.code).toBe('invalid-agent-job');
    expect(contextError('A2', context('A2'), makeJob('A2', 1), 1)?.code).toBe('deadline-exceeded');
    expect(contextError('A2', context('A2'), job, 1)).toBeUndefined();
    expect(failure(job, 'A2', 'bad', 'safe', 2).error?.message).toBe('safe');
    expect(cancelled(job, 'A2', 2).outcome).toBe('paused');
    expect(makeResult(job, 'A2', 'succeeded', 2, { ok: true }).value).toEqual({ ok: true });
    const append = vi.fn(async () => {});
    await emitAgentAudit({ append }, job, 'A2', 'done', 'completed', 2);
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'r:j:A2:done', actor: 'A2' }));
  });
  it('covers value guards, evidence checks, check lists, abort/deadline and typed ports', () => {
    expect(nonEmpty(' value ')).toBe(true);
    expect(nonEmpty('  ')).toBe(false);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(validEvidence({ id: 'e', kind: 'audit', uri: 'file:e' })).toBe(true);
    expect(validEvidence({ id: '', kind: 'audit', uri: 'file:e' })).toBe(false);
    expect(validEvidence({ id: 'e', kind: 'audit', uri: 'file:e', sha256: 'bad' })).toBe(false);
    expect(checkNamesMatch([{ name: 'typecheck', exitCode: 0 }, { name: 'lint', exitCode: 0 }], ['typecheck', 'lint'])).toBe(true);
    expect(checkNamesMatch([{ name: 'lint', exitCode: 1 }], ['lint'])).toBe(false);
    const job = makeJob();
    expect(isDeadline(context('A2'), job, 99)).toBe(false);
    expect(isDeadline(context('A2'), job, 100)).toBe(true);
    const controller = new AbortController(); controller.abort();
    expect(isDeadline(context('A2', controller.signal), job, 1)).toBe(true);
    const agent: AgentContract = { agentId: 'A2', async execute(_ctx, envelope) { return makeResult(envelope, 'A2', 'succeeded', 1); } };
    expect(agentContract(agent)).toBe(agent);
  });
});
