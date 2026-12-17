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
