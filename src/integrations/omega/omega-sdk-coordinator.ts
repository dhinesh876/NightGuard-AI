import { defineHarness } from '@future-agi/omega-sdk';
import type { AgentProcessDefinition, AgentProcessHandle, HarnessConfig, HarnessHandle, SocietyHandle } from '@future-agi/omega-sdk';
import type { AgentId, AgentResult, JobEnvelope } from '../../types/contracts.js';
import type { AgentContract, OmegaCoordinatorAdapter } from '../../types/adapters.js';

const ROLES: readonly AgentId[] = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'];
const DUTIES: Readonly<Record<AgentId, string>> = {
  A1: 'Omega Orchestrator', A2: 'SonarQube Scanner', A3: 'Tirion Repair',
  A4: 'Validator', A5: 'GitHub Delivery', A6: 'Morning Reporter'
};

export interface OmegaSdkCoordinatorOptions { readonly harnessName?: string; readonly rootDir?: string; readonly sandboxBaseDir?: string; readonly now?: () => number; }
export interface OmegaAssignmentReceipt { readonly agentId: AgentId; readonly workItemId: string; readonly assigneeId: string; }
export type HarnessDefinitionFactory = (config: HarnessConfig) => ReturnType<typeof defineHarness>;

export class OmegaSdkCoordinatorAdapter implements OmegaCoordinatorAdapter {
  private handle?: HarnessHandle;
  private readonly societies = new Map<AgentId, SocietyHandle>();
  private readonly assignments = new Map<string, OmegaAssignmentReceipt>();
  private readonly completedKeys = new Set<string>();
  private readonly factory: HarnessDefinitionFactory;
  private readonly harnessName: string;
  private readonly rootDir?: string;
  private readonly sandboxBaseDir?: string;
  private readonly now: () => number;

  constructor(options: OmegaSdkCoordinatorOptions = {}, factory: HarnessDefinitionFactory = defineHarness) {
    this.harnessName = options.harnessName ?? 'nightguard-a1-coordinator';
    this.rootDir = options.rootDir;
    this.sandboxBaseDir = options.sandboxBaseDir;
    this.now = options.now ?? Date.now;
    this.factory = factory;
  }

  async start(roles: readonly AgentId[]): Promise<void> {
    if (this.handle) throw new Error('Omega coordinator is already started');
    if (roles.length !== ROLES.length || ROLES.some((role) => !roles.includes(role))) {
      throw new Error('Omega coordinator requires the six approved agent roles');
    }
    const config: HarnessConfig = {
      name: this.harnessName,
      ...(this.rootDir ? { rootDir: this.rootDir } : {}),
      ...(this.sandboxBaseDir ? { sandboxOptions: { baseDir: this.sandboxBaseDir } } : {})
    };
    const handle = await this.factory(config).start();
    try {
      for (const role of ROLES) {
        const societyName = `${this.harnessName}-${role.toLowerCase()}`;
        const society = handle.defineSociety({ name: societyName, members: [{ name: role, duty: DUTIES[role], capacity: 1 }] });
        this.societies.set(role, society);
      }
      this.handle = handle;
    } catch (error) {
      this.societies.clear();
      await handle.stop();
      throw error;
    }
  }

  assignJob<TPayload>(job: JobEnvelope<TPayload>): OmegaAssignmentReceipt {
    const society = this.societies.get(job.agentId);
    if (!this.handle || !society) throw new Error('Omega role is not initialized');
    if (job.deadlineAt <= this.now()) throw new Error('Job deadline has passed');
    if (this.assignments.has(job.idempotencyKey) || this.completedKeys.has(job.idempotencyKey)) {
      throw new Error('Omega assignment idempotency key was already used');
    }
    const assigned = society.assign(
      { id: job.idempotencyKey, description: `${job.agentId}:${job.jobId}` },
      { dueBy: new Date(job.deadlineAt).toISOString() }
    );
    const scheduler = this.handle.os.society(society.societyId);
    scheduler.acceptAssignment(assigned.workItemId);
    scheduler.startAssignment(assigned.workItemId);
    const receipt = { agentId: job.agentId, workItemId: assigned.workItemId, assigneeId: assigned.assigneeId };
    this.assignments.set(job.idempotencyKey, receipt);
    return receipt;
  }

  prepareAgentProcess<TPayload>(job: JobEnvelope<TPayload>, executor: AgentContract<TPayload>): AgentProcessHandle<AgentResult> {
    const handle = this.handle;
    const society = this.societies.get(job.agentId);
    if (!handle || !society) throw new Error('Omega role is not initialized');
    const remainingMs = job.deadlineAt - this.now();
    if (remainingMs <= 0) throw new Error('Job deadline has passed');
    const definition: AgentProcessDefinition<AgentResult> = {
      name: `${job.agentId}-${job.jobId}`,
      societyId: society.societyId,
      duty: DUTIES[job.agentId],
      budget: { maxWallMs: remainingMs },
      main: (ctx) => executor.execute({ agentId: job.agentId, signal: ctx.signal }, job)
    };
    return handle.defineAgentProcess(definition);
  }

  completeAssignment<TPayload>(job: JobEnvelope<TPayload>, receipt: OmegaAssignmentReceipt, result: AgentResult): void {
    const society = this.societies.get(job.agentId);
    const saved = this.assignments.get(job.idempotencyKey);
    if (!society || !saved || saved.workItemId !== receipt.workItemId || receipt.agentId !== job.agentId ||
      result.outcome !== 'succeeded' || result.runId !== job.runId || result.jobId !== job.jobId || result.agentId !== job.agentId) {
      throw new Error('Omega assignment completion evidence is invalid');
    }
    society.complete(receipt.workItemId, { evidenceRefs: result.evidence.map((item) => item.id) });
    this.assignments.delete(job.idempotencyKey);
    this.completedKeys.add(job.idempotencyKey);
  }

  async dispatch<TPayload>(job: JobEnvelope<TPayload>, executor: AgentContract<TPayload>): Promise<AgentResult> {
    try {
      const assignment = this.assignJob(job);
      const execution = await this.prepareAgentProcess(job, executor).start();
    if (execution.record.status !== 'stopped' || !execution.value) {
      return this.failure(job, `Omega process ended as ${execution.record.status}`);
    }
    const result = execution.value;
    if (result.schemaVersion !== 1 || result.runId !== job.runId || result.jobId !== job.jobId || result.agentId !== job.agentId) {
      return this.failure(job, 'Agent result identity did not match the dispatched job');
    }
      if (result.outcome === 'succeeded') this.completeAssignment(job, assignment, result);
      return result;
    } catch (_error) {
      return this.failure(job, 'Omega assignment or governed process failed');
    }
  }

  async stop(_runId: string, _reason: string): Promise<void> {
    const handle = this.handle;
    if (!handle) return;
    this.handle = undefined;
    this.societies.clear();
    this.assignments.clear();
    await handle.stop();
  }

  private failure<TPayload>(job: JobEnvelope<TPayload>, message: string): AgentResult {
    return {
      schemaVersion: 1, runId: job.runId, jobId: job.jobId, agentId: job.agentId,
      outcome: 'failed', evidence: [], completedAt: Date.now(),
      error: { classification: 'permanent', code: 'omega-process-failed', message, retryable: false }
    };
  }
}
