# NightGuard-AI Architecture

NightGuard-AI is an autonomous overnight code maintenance system built on top of:
- **Tirion**: Coding agent infrastructure and runtime guidance.
- **Omega**: Agent framework, subagents, and runtime execution.
- **SonarQube Cloud**: Code quality, security, and maintainability gating.
- **GitHub & GitHub Actions**: Source control, automated pipelines, and OIDC workflows.

## Core Layers
- `src/agents`: Autonomous maintenance agents.
- `src/engines`: Specialized analysis and remediation engines.
- `src/integrations`: Connectors for Omega, SonarQube, GitHub, and Tirion.
- `src/core`: Execution loops, state management, and checkpointing.
- `src/config`: Configuration management.
- `src/types`: TypeScript interfaces.
- `src/utils`: Reporting and utility helpers.

## Agent team and engine ownership

The six cooperating agents are the workflow roles; the engine IDs and responsibilities below describe the target architecture and remain distinct components. E15 is a shared audit capability, not a separate seventh agent. Current code provides agent, contract, adapter and state-machine foundations; E08 checkpoint persistence, E09 crash recovery, E10 durable duplicate prevention, E11 provider fallback, E12 quota management and end-to-end lifecycle wiring are not implemented. Live SonarQube, Tirion and GitHub adapters remain external dependencies.

| Agent | Role | Engine ownership |
|---|---|---|
| A1 | Omega Orchestrator | E01 Scheduling; E02 Orchestration; E08 Checkpoint Persistence; E09 Crash Recovery; E10 Duplicate Prevention; E11 Retry and Provider Fallback; E12 Quota Management; E13 Rollback and Safety |
| A2 | SonarQube Scanner | E03 SonarQube Scanning; E04 Issue Prioritization |
| A3 | Tirion Repair | E05 Tirion Repair; E13 Rollback and Safety |
| A4 | Validator | E06 Automated Testing; E07 Quality Gate |
| A5 | GitHub Delivery | E14 GitHub Delivery |
| A6 | Morning Reporter | E16 Morning Reporting |
| A1–A6 | Shared | E15 Logging and Audit |

The full engine inventory is: E01 Scheduling Engine; E02 Orchestration Engine; E03 SonarQube Scanning Engine; E04 Issue Prioritization Engine; E05 Tirion Repair Engine; E06 Automated Testing Engine; E07 Quality Gate Engine; E08 Checkpoint Persistence Engine; E09 Crash Recovery Engine; E10 Duplicate Prevention Engine; E11 Retry and Provider Fallback Engine; E12 Quota Management Engine; E13 Rollback and Safety Engine; E14 GitHub Delivery Engine; E15 Logging and Audit Engine; E16 Morning Reporting Engine.

## Issue workflow and lifecycle

The target issue lifecycle is `DISCOVERED → QUEUED → IN_PROGRESS → REPAIR_GENERATED → VALIDATING → PR_CREATED → QUALITY_GATE → COMPLETED`. The current A1 and state-machine code provide coordinator and transition foundations, but do not yet persist or automatically drive the complete lifecycle. The `completeIssue` guard requires all four successful local checks and passing, complete remote quality-gate evidence bound to the same repaired commit. `COMPLETED` is intended to mean automation is done and the PR is ready for people; human review and merge remain mandatory and are not implied by completion.

The agent foundations validate and normalize adapter results: A2 deduplicates and prioritizes issue records; A3 scopes requested changes to an allowlist; A4 validates local checks and remote-gate evidence; A5 validates branch and pull-request evidence without merging; A6 renders evidence-backed reports. These are adapter-backed foundations, not live SonarQube, Tirion, or GitHub integrations, nor an OS-level workspace isolation guarantee. Agent messages carry versioned run/job IDs, idempotency key, deadline/attempt metadata, artifact/evidence references, and status; results include outcome, evidence, errors and audit references.

## Failure handling, checkpoints, and recovery

Jobs may also be `PAUSED` (with the last active state recorded for resume), `DEFERRED` (for a human, provider, or quota prerequisite), or `FAILED` (after permitted retries are exhausted or for a terminal error). Retries are bounded by both attempt limit and deadline. E11 may select a provider fallback only under an explicit, classified policy; it must not automatically change a user's manually selected Tirion model or activate paid billing.

E08 persists versioned checkpoint records atomically before and after external side effects. E09 restarts by reconciling persisted state with external facts such as a branch, PR, test result or SonarQube analysis. E10 uses stable job/idempotency keys, an operation ledger and reconciliation before retrying side effects. This reduces duplicates but does not guarantee exactly-once execution. Missing or inconsistent evidence fails closed; E13 stops or rolls back an unsafe branch/workspace without bypassing human merge approval. E12 enforces configured spend/token/time ceilings and defers if safe budget is unavailable.

E15 emits structured, append-only audit events with correlation IDs, timestamps, actor/agent, action, outcome and evidence references. It must redact secrets and omit credential values, prompt/session traces, and unnecessary personal data. E16's morning report is derived from verified checkpoint/audit/evidence records, not unverified agent prose.

## Verified Omega capabilities and integration boundaries

The installed `@future-agi/omega-sdk@1.4.2` exposes the core agent API (`createOmega`, `agent`, `tool`, `runAgent`) and `defineHarness`; governed-process and society operations are methods on the started harness handle. With a configured `rootDir`, the harness persists runtime memory, artifacts, process table and promotion ledger and reloads them on a subsequent start. `defineSociety` provides a governed roster and work assignment/ledger primitives, but admission does not execute member code. Application logic must dispatch, reconcile and coordinate work. Durable runtime state does not guarantee resumption of partially executed agent code.

Tirion's official documentation supports headless `tirion --prompt`, JSON/JSONL results, resuming a session with `--resume`, and scheduled/event automations. These interfaces were not executed here. A provider is required; no local provider was found on PATH in the planning check. E05 must fail closed until an approved zero-cost provider and access configuration are verified. No model calls or live external adapters are part of this architecture document.

## Security boundaries and unresolved operational limits

A Git worktree provides file/branch separation, not OS-level isolation. Omega's local sandbox executes host child processes and is not an OS security boundary; the SDK documents its container sandbox option as unavailable on Windows. Tirion documents a sandbox, but its Windows enforcement was not tested here. Before unattended repair, verify the actual Windows sandbox boundary and restrict filesystem/network/credential access; do not describe worktree separation as a security sandbox.

Six-hour unattended execution is not established by the SDK or by this design. It requires a powered, available host, verified provider/quota, bounded deadlines, restart monitoring and a real six-hour test. The CI workflow now explicitly includes the supported workflow/configuration scope while retaining production-source coverage measurement; remote analysis remains unverified until CI runs. Automatic runtime provider fallback (E11) remains distinct from manually switching the model in Tirion.
