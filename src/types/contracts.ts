export type AgentId = 'A1' | 'A2' | 'A3' | 'A4' | 'A5' | 'A6';
export type EngineId = `E${'01'|'02'|'03'|'04'|'05'|'06'|'07'|'08'|'09'|'10'|'11'|'12'|'13'|'14'|'15'|'16'}`;
export type RunId = string;
export type JobId = string;
export type IdempotencyKey = string;
export type CommitId = string;

export type IssueState =
  | 'DISCOVERED' | 'QUEUED' | 'IN_PROGRESS' | 'REPAIR_GENERATED'
  | 'VALIDATING' | 'PR_CREATED' | 'QUALITY_GATE' | 'COMPLETED'
  | 'PAUSED' | 'DEFERRED' | 'FAILED';

export interface IssueReference {
  readonly stableId: string;
  readonly source: 'sonarqube';
  readonly title: string;
  readonly severity: string;
}

export interface ArtifactReference {
  readonly id: string;
  readonly uri: string;
  readonly sha256: string;
  readonly mediaType: string;
}

export interface EvidenceReference {
  readonly id: string;
  readonly kind: 'issue' | 'patch' | 'test' | 'quality-gate' | 'pull-request' | 'audit';
  readonly uri: string;
  readonly commitId?: CommitId;
  readonly sha256?: string;
}

export interface JobEnvelope<TPayload = unknown> {
  readonly schemaVersion: 1;
  readonly runId: RunId;
  readonly jobId: JobId;
  readonly idempotencyKey: IdempotencyKey;
  readonly agentId: AgentId;
  readonly engineIds: readonly EngineId[];
  readonly issue: IssueReference;
  readonly payload: TPayload;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly deadlineAt: number;
  readonly createdAt: number;
  readonly checkpointVersion: number;
  readonly artifacts: readonly ArtifactReference[];
}

export type AgentErrorClass = 'transient' | 'permanent' | 'quota' | 'provider-unavailable' | 'approval-required' | 'deadline-exceeded' | 'invalid-evidence';
export interface AgentError { readonly classification: AgentErrorClass; readonly code: string; readonly message: string; readonly retryable: boolean; }
export interface AgentResult<TValue = unknown> {
  readonly schemaVersion: 1;
  readonly runId: RunId;
  readonly jobId: JobId;
  readonly agentId: AgentId;
  readonly outcome: 'succeeded' | 'failed' | 'deferred' | 'paused';
  readonly value?: TValue;
  readonly evidence: readonly EvidenceReference[];
  readonly error?: AgentError;
  readonly completedAt: number;
}

export interface CheckpointMetadata {
  readonly schemaVersion: 1;
  readonly runId: RunId;
  readonly jobId: JobId;
  readonly revision: number;
  readonly state: IssueState;
  readonly resumeState?: Exclude<IssueState, 'PAUSED' | 'DEFERRED' | 'FAILED' | 'COMPLETED'>;
  readonly updatedAt: number;
  readonly idempotencyKey: IdempotencyKey;
  readonly lastCompletedTask?: string;
  readonly pendingTasks: readonly string[];
  readonly modifiedFiles: readonly string[];
  readonly verificationResults: readonly string[];
  readonly unresolvedErrors: readonly AgentError[];
}

export interface AuditEvent {
  readonly schemaVersion: 1;
  readonly eventId: string;
  readonly runId: RunId;
  readonly jobId: JobId;
  readonly actor: AgentId | 'system' | 'human';
  readonly action: string;
  readonly outcome: 'accepted' | 'rejected' | 'completed' | 'failed' | 'deferred';
  readonly occurredAt: number;
  readonly evidence: readonly EvidenceReference[];
  readonly details?: Readonly<Record<string, string | number | boolean | null>>;
}

export type ProviderAvailability = 'available' | 'unavailable' | 'unknown';
export interface ProviderState { readonly name: string; readonly availability: ProviderAvailability; readonly manuallySelected: boolean; }
export type QuotaState = 'available' | 'exhausted' | 'unknown';
export interface QuotaStatus { readonly provider: string; readonly state: QuotaState; readonly remaining?: number; readonly checkedAt: number; }

export interface LocalValidationEvidence extends EvidenceReference {
  readonly kind: 'test';
  readonly commitId: CommitId;
  readonly passed: boolean;
  readonly checks: readonly { readonly name: string; readonly exitCode: number }[];
}
export interface RemoteQualityGateEvidence extends EvidenceReference {
  readonly kind: 'quality-gate';
  readonly commitId: CommitId;
  readonly status: 'passed' | 'failed' | 'pending';
  readonly analysisId: string;
  readonly checkedAt: number;
}

export interface IssueJob {
  readonly runId: RunId;
  readonly jobId: JobId;
  readonly idempotencyKey: IdempotencyKey;
  readonly state: IssueState;
  readonly resumeState?: Exclude<IssueState, 'PAUSED' | 'DEFERRED' | 'FAILED' | 'COMPLETED'>;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly deadlineAt: number;
  readonly repairedCommitId?: CommitId;
  readonly localValidation?: LocalValidationEvidence;
  readonly remoteQualityGate?: RemoteQualityGateEvidence;
}

export type RepairOperation = 'create' | 'edit';
export type ValidationCommand = 'typecheck' | 'lint' | 'test' | 'build';
export const VALIDATION_CHECK_NAMES: readonly ValidationCommand[] = ['typecheck', 'lint', 'test', 'build'];
export interface SonarDiscoveryPayload { readonly commitId: CommitId; }
export interface SonarDiscoveryReport { readonly commitId: CommitId; readonly issues: readonly IssueReference[]; readonly duplicatesFiltered: number; }
export interface RepairPayload { readonly issueJob: IssueJob; readonly requestedPaths: readonly string[]; readonly operations: readonly RepairOperation[]; }
export interface RepairReport { readonly commitId: CommitId; readonly changedPaths: readonly string[]; readonly artifacts: readonly ArtifactReference[]; readonly evidence: readonly EvidenceReference[]; }
export interface ValidationPayload { readonly issueJob: IssueJob; readonly workspacePath: string; readonly phase?: 'local' | 'quality-gate' | 'both'; }
export interface ValidationReport { readonly localValidation?: LocalValidationEvidence; readonly remoteQualityGate?: RemoteQualityGateEvidence; }
export interface DeliveryPayload { readonly issueJob: IssueJob; readonly commitId: CommitId; readonly branch: string; readonly artifacts: readonly ArtifactReference[]; }
export interface DeliveryReport { readonly branch: string; readonly pullRequestUrl: string; readonly humanReviewRequired: true; readonly evidence: readonly EvidenceReference[]; }
export interface ReportWorkItem { readonly issue: IssueReference; readonly job: IssueJob; readonly repairResult?: AgentResult<RepairReport>; readonly repairJobId?: JobId; readonly result?: AgentResult; readonly deliveryReferences: readonly EvidenceReference[]; }
export interface ReportPayload { readonly runId: RunId; readonly items: readonly ReportWorkItem[]; readonly recoveryEvents: readonly AuditEvent[]; }
export interface MorningReport {
  readonly runId: RunId;
  readonly generatedAt: number;
  readonly discovered: readonly string[];
  readonly repaired: readonly string[];
  readonly failed: readonly string[];
  readonly deferred: readonly string[];
  readonly pending: readonly string[];
  readonly localValidation: readonly { readonly jobId: JobId; readonly status: 'verified' | 'failed' | 'unavailable'; readonly commitId?: CommitId }[];
  readonly qualityGates: readonly { readonly jobId: JobId; readonly status: 'passed' | 'failed' | 'pending' | 'unavailable'; readonly commitId?: CommitId }[];
  readonly recoveryEvents: readonly AuditEvent[];
  readonly deliveryReferences: readonly EvidenceReference[];
}
export interface ReportResult { readonly report: MorningReport; readonly markdown: string; }

export interface HumanReviewStatus {
  readonly required: true;
  readonly approved: boolean;
  readonly merged: boolean;
  readonly pullRequestUrl?: string;
}
export const AUTOMATION_SCHEMA_VERSION = 1 as const;
export const ENGINE_IDS: readonly EngineId[] = [
  'E01','E02','E03','E04','E05','E06','E07','E08','E09','E10','E11','E12','E13','E14','E15','E16'
];
export const AGENT_IDS: readonly AgentId[] = ['A1','A2','A3','A4','A5','A6'];

export function isSecretFreeAuditDetails(value: Readonly<Record<string, string | number | boolean | null>>): boolean {
  const forbidden = /token|secret|password|credential|api.?key|authorization/i;
  return Object.keys(value).every((key) => !forbidden.test(key));
}
