import type { AuditLoggingAdapter, GitHubDeliveryAdapter, LocalValidationAdapter, MorningReportingAdapter, OmegaCoordinatorAdapter, RemoteQualityGateAdapter, SonarQubeIssueDiscoveryAdapter, TirionRepairAdapter, AgentContract } from '../types/adapters.js';
import type { AgentId, EngineId } from '../types/contracts.js';
import { A1Orchestrator } from './a1-orchestrator.js';
import { A2SonarScannerAgent } from './a2-sonar-scanner.js';
import { A3TirionRepairAgent, type A3RepairOptions } from './a3-tirion-repair.js';
import { A4ValidatorAgent } from './a4-validator.js';
import { A5GitHubDeliveryAgent } from './a5-github-delivery.js';
import { A6MorningReporterAgent } from './a6-morning-reporter.js';

export const AGENT_ENGINE_OWNERSHIP: Readonly<Record<AgentId, readonly EngineId[]>> = {
  A1: ['E01', 'E02', 'E08', 'E09', 'E10', 'E11', 'E12', 'E13'],
  A2: ['E03', 'E04'],
  A3: ['E05', 'E13'],
  A4: ['E06', 'E07'],
  A5: ['E14'],
  A6: ['E16']
};
export const SHARED_ENGINE_OWNERSHIP = { E15: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'] as const };

export interface AgentTeamDependencies {
  readonly omega: OmegaCoordinatorAdapter;
  readonly audit: AuditLoggingAdapter;
  readonly sonar: SonarQubeIssueDiscoveryAdapter;
  readonly tirion: TirionRepairAdapter;
  readonly repairScope: A3RepairOptions;
  readonly localValidation: LocalValidationAdapter;
  readonly remoteQualityGate: RemoteQualityGateAdapter;
  readonly github: GitHubDeliveryAdapter;
  readonly reporting: MorningReportingAdapter;
  readonly now?: () => number;
}
export interface AgentTeamComposition {
  readonly orchestrator: A1Orchestrator;
  readonly agents: Readonly<{ A2: A2SonarScannerAgent; A3: A3TirionRepairAgent; A4: A4ValidatorAgent; A5: A5GitHubDeliveryAgent; A6: A6MorningReporterAgent }>;
}

export function createAgentTeam(dependencies: AgentTeamDependencies): AgentTeamComposition {
  const orchestrator = new A1Orchestrator({ omega: dependencies.omega, audit: dependencies.audit, now: dependencies.now });
  const agents = {
    A2: new A2SonarScannerAgent(dependencies.sonar, dependencies.audit, dependencies.now),
    A3: new A3TirionRepairAgent(dependencies.tirion, dependencies.audit, dependencies.repairScope),
    A4: new A4ValidatorAgent(dependencies.localValidation, dependencies.remoteQualityGate, dependencies.audit, dependencies.now),
    A5: new A5GitHubDeliveryAgent(dependencies.github, dependencies.audit, dependencies.now),
    A6: new A6MorningReporterAgent(dependencies.reporting, dependencies.audit, dependencies.now)
  };
  register(orchestrator, agents.A2);
  register(orchestrator, agents.A3);
  register(orchestrator, agents.A4);
  register(orchestrator, agents.A5);
  register(orchestrator, agents.A6);
  return { orchestrator, agents };
}

function register<TInput, TOutput>(orchestrator: A1Orchestrator, agent: AgentContract<TInput, TOutput>): void {
  orchestrator.registerAgent(agent);
}
