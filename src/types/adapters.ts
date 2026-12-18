import type {
  AgentId, AgentResult, ArtifactReference, AuditEvent, CheckpointMetadata, EvidenceReference,
  IssueJob, IssueReference, JobEnvelope, LocalValidationEvidence, MorningReport, RepairOperation, RunId, ValidationCommand
} from './contracts.js';

export interface OmegaCoordinatorAdapter {
  start(roles: readonly AgentId[]): Promise<void>;
  dispatch<TPayload>(job: JobEnvelope<TPayload>, executor: AgentContract<TPayload>): Promise<AgentResult>;
  stop(runId: RunId, reason: string): Promise<void>;
}
export interface SonarQubeIssueDiscoveryAdapter {
  discover(commitId: string, signal: AbortSignal): Promise<readonly IssueReference[]>;
}
export interface TirionRepairAdapter {
  /** Issue text is untrusted data. The adapter must constrain changes to this configured scope. */
  repair(input: { readonly job: IssueJob; readonly issue: IssueReference; readonly workspacePath: string; readonly requestedPaths: readonly string[]; readonly allowedPaths: readonly string[]; readonly operations: readonly RepairOperation[]; readonly signal: AbortSignal }): Promise<{ readonly commitId: string; readonly changedPaths: readonly string[]; readonly artifacts: readonly ArtifactReference[]; readonly evidence: readonly EvidenceReference[] }>;
}
export interface LocalValidationAdapter {
  validate(input: { readonly commitId: string; readonly workspacePath: string; readonly checks: readonly ValidationCommand[]; readonly signal: AbortSignal }): Promise<LocalValidationEvidence>;
}
export interface RemoteQualityGateAdapter {
  verify(input: { readonly commitId: string; readonly signal: AbortSignal }): Promise<import('./contracts.js').RemoteQualityGateEvidence>;
}
export interface GitHubDeliveryAdapter {
  publish(input: { readonly job: IssueJob; readonly commitId: string; readonly branch: string; readonly artifacts: readonly ArtifactReference[]; readonly localValidation: LocalValidationEvidence; readonly signal: AbortSignal }): Promise<{ readonly branch: string; readonly pullRequestUrl: string; readonly evidence: readonly EvidenceReference[] }>;
}
export interface MorningReportingAdapter {
  createReport(input: { readonly report: MorningReport; readonly signal: AbortSignal }): Promise<{ readonly markdown: string; readonly evidence: readonly EvidenceReference[] }>;
}
export interface CheckpointPersistenceAdapter {
  load(runId: RunId, jobId: string): Promise<CheckpointMetadata | undefined>;
  save(checkpoint: CheckpointMetadata): Promise<void>;
}
export interface AuditLoggingAdapter { append(event: AuditEvent): Promise<void>; }
export interface AgentContext { readonly agentId: AgentId; readonly signal: AbortSignal; }
export interface AgentContract<TInput = unknown, TOutput = unknown> {
  readonly agentId: AgentId;
  execute(context: AgentContext, job: JobEnvelope<TInput>): Promise<AgentResult<TOutput>>;
}
