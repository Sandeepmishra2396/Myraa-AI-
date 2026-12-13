# Phase 17.1 — Existing Agentic Architecture Audit

**Audit Date:** 2026-12-11  
**Audit Mode:** STRICTLY READ-ONLY (No source code, configuration, `.env`, dependencies, or Git history modified)  
**Deliverable Path:** `docs/reports/phase17/phase17_1_agentic_architecture_audit.md`  
**Overall Verdict:** **CONDITIONAL PASS** *(Strong foundational primitives exist — `TaskOrchestrator` DAG validator, `PlanStore`, `CheckpointManager`, `ToolOrchestrator` with 129 unique `LIVE_TOOLS`, `EmergencyStopCoordinator`, `SecurityPolicyEngine`, and `FailureClassifier` — but production autonomous agentic execution is gated by 6 fragmented orchestration tracks, P0 human-approval bypass/replay paths, mocked/disconnected recovery and verification paths, and missing runtime budgets/restart reconciliation.)*

---

## 1. Existing Architecture & Component Responsibility Map

Direct inspection of `backend/`, `desktop_agent/`, `platform/`, and `frontend/` shows that MYRAA already has significant agentic infrastructure spread across multiple phases (Phase 5 Planner, Stage 10.5 `TaskOrchestrator`, Phase 22 Multi-Agent Brain, Phase 23 Coding Engineer, Phase 25 Self-Correction, Phase 26 Security Separation, Phase 27 Mobile Workflows, Phase 8 Cross-Device Handoff, and Intent/Intelligence Orchestrators).

### 1.1 High-Level Component Responsibility Map

```mermaid
flowchart TB
    User["User / Voice / HTTP / Mobile"] --> GSF["GeminiSessionFactory (129 LIVE_TOOLS)"]
    User --> HG["HttpGateway REST APIs"]

    GSF --> TO["ToolOrchestrator (Canonical Live Tool Router)"]
    TO --> TM["TaskManager -> Python desktop_agent (127.0.0.1:8765)"]
    TO --> PC["PlannerCoordinator (Execution Loop)"]
    TO --> ICO["IntentCapabilityOrchestrator (Separate Intent/Code Loop)"]
    TO --> CC["CompanionCoordinator (Background Monitors)"]

    HG --> PC
    HG --> MWM["MobileWorkflowManager -> PlannerCoordinator"]
    HG --> MABC["MultiAgentBrainCoordinator (Isolated HTTP Track)"]
    HG --> ACE["AutonomousCodingEngineer (Isolated HTTP Track)"]
    HG --> SCC["SelfCorrectionCoordinator (Isolated HTTP Track)"]

    PC --> GP["GoalParser (Regex)"]
    PC --> TP["TaskPlanner (Fixed Templates)"]
    PC --> Torc["TaskOrchestrator (DAG Validation, State Machine, Checkpoints, Cancel, Recover)"]
    PC --> SE["StepExecutor (Tool Dispatch + Timeout + Retry)"]
    PC --> CM["CheckpointManager (In-Memory Approval UUIDs)"]
    PC --> CV["CompletionVerifier"]
    PC --> PS["PlanStore (data/agent_plans.json)"]
    SE --> RE["RecoveryEngine + ResultEvaluator"]
    SE --> TM

    MABC --> AR["AgentRouter"] --> MACL["MultiAgentCriticLoop"]
    MACL --> PA["PlannerAgent"] & RA["ResearcherAgent"] & CA["CoderAgent"] & CrA["CriticAgent"]
    MABC --> MASG["MultiAgentSecurityGate"] --> EA["ExecutorAgent"] --> VA["VerifierAgent"]

    SCC --> FC["FailureClassifier"] --> FAE["FailureAnalysisEngine"] --> SAG["SafeAlternativeGenerator"]
    SCC --> RRG["RecoveryRiskGate"] & RAM["RecoveryAttemptManager"] & RV["RecoveryVerifier"]
```

### 1.2 Core Module Responsibility Breakdown

| Component | File | Current Responsibility |
|---|---|---|
| **`TaskPlanner`** | [TaskPlanner.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskPlanner.ts) | Deterministic template builder (`buildPlan()`). Produces either an 8-phase software plan (`understand → inspect → plan → checkpoint → modify → test → verify → report`) or 7 keyword-branched mobile workflow plans (`_buildWorkflowPlan()`). Delegates DAG validation to `taskOrchestrator.validatePlanGraph()`. |
| **`PlannerCoordinator`** | [PlannerCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerCoordinator.ts) | Owns the active `executePlan()` `while(true)` loop, `_executionLocks` set, event emission (`onEvent`), `createPlan()`, `pausePlan()`, `resumePlan()`, `confirmCheckpoint()`, and delegates `cancelPlan()`, `recoverPlan()`, and `validatePlan()` to `TaskOrchestrator`. |
| **`TaskOrchestrator`** | [TaskOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskOrchestrator.ts) | Stage 10.5 governance layer: DAG validation (DFS cycle detection + Kahn's topological sort + `MAX_PLAN_STEPS=50`), plan lifecycle state machine (`transitionPlan`), scrubbed durable progress checkpoints (`createCheckpoint`/`validateCheckpointIntegrity`), `cancelTask()`, `recoverPlan()` with disk postcondition inspection, and HMAC-signed `ContinuationAuthorization` grants. Does **not** execute steps itself. |
| **`StepExecutor`** | [StepExecutor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/StepExecutor.ts) | Executes single `PlanStep`s with `Promise.race` timeout, direct path/workspace validation (`isPathWithinWorkspace`), `CheckpointManager.consumeApproval()` gate for modifying steps, `ChangeSetManager` atomic patch dispatch, `TaskManager.callDesktopAgent()` RPC, `ResultEvaluator`, and `RecoveryEngine` backoff. |
| **`CheckpointManager`** | [CheckpointManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/CheckpointManager.ts) | Issues 10-minute TTL UUID tokens in an **in-process `Map`**, binds `SHA-256` `argsHash` + `stepId` + `toolName`, and enforces single-use `consumeApproval()`. |
| **`TaskManager`** | [TaskManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/tasks/TaskManager.ts) | Manages Python `desktop_agent` subprocess lifecycle (`spawnDesktopAgent`, `ensureDesktopAgent`), `DESKTOP_TOOLS` set, `callDesktopAgent()` HTTP bridge (`127.0.0.1:8765`, 25s default timeout), cloud companion forwarding, and `abortAllDesktopExecutions()`. |
| **`ToolOrchestrator`** | [ToolOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts) | Canonical Gemini Live tool dispatcher (`dispatch()`). Enforces Emergency Stop, `LlmToolRateLimiter`, `SecurityPolicyEngine`, `OutputDataFirewall`, `IntentResolver`, `CapabilityRegistry`, `ActionVerifier`, `CheckpointManager`, and routes all **129 `LIVE_TOOLS`** (including `PLANNER_TOOLS`). |
| **`MultiAgentBrainCoordinator`** | [MultiAgentBrainCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/MultiAgentBrainCoordinator.ts) | Isolated Phase 22 coordinator orchestrating `AgentRouter`, `MultiAgentCriticLoop` (`PlannerAgent`, `ResearcherAgent`, `CoderAgent`, `CriticAgent`), `MultiAgentSecurityGate`, `ExecutorAgent`, and `VerifierAgent` via `/api/multiagent/*`. |
| **`SelfCorrectionCoordinator`** | [SelfCorrectionCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/SelfCorrectionCoordinator.ts) | Phase 25 failure handling coordinator connecting `FailureClassifier`, `FailureEvidenceCollector`, `FailureAnalysisEngine`, `SafeAlternativeGenerator`, `RecoveryRiskGate`, `RecoveryAttemptManager`, `RecoveryVerifier`, and `CorrectionLearningBridge`. |
| **`FailureClassifier`** | [FailureClassifier.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/FailureClassifier.ts) | Deterministic keyword/exit-code classifier producing 14 `FailureErrorType` values including `SECURITY_BOUNDARY_PROTECTED`, `BUILD_ERROR`, `LINT_ERROR`, `TEST_FAILURE`, `DEPENDENCY_ERROR`, `TIMEOUT`, `NETWORK_ERROR`, `NOT_FOUND`, `PERMISSION_DENIED`. |
| **`ActionVerifier` (2 implementations)** | [backend/orchestrator/ActionVerifier.ts](file:///d:/SORA%20AI/Sora%20AI/backend/orchestrator/ActionVerifier.ts) & [backend/intelligence/ActionVerifier.ts](file:///d:/SORA%20AI/Sora%20AI/backend/intelligence/ActionVerifier.ts) | Orchestrator `ActionVerifier` verifies desktop app/file/YouTube/URL outputs inside `ToolOrchestrator`. Intelligence `ActionVerifier` wraps base verifier and adds `verifyShellCommand()` (`exitCode === 0`), `verifyTestExecution()`, and `verifyCapabilityResult()`, used by `VerifierAgent`. |

---

## 2. Actual File Paths & Integration Points

### 2.1 Core Planner, Orchestration & Execution Files
- [backend/planner/PlannerTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerTypes.ts) — `Goal`, `PlanStep`, `TaskPlan`, `Checkpoint`, `MODIFYING_TOOLS`, `DEFAULT_RETRY_POLICY`
- [backend/planner/GoalParser.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/GoalParser.ts) — deterministic keyword/regex `GoalParser`
- [backend/planner/TaskPlanner.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskPlanner.ts) — `TaskPlanner.buildPlan()` and `_buildWorkflowPlan()`
- [backend/planner/PlannerCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerCoordinator.ts) — `PlannerCoordinator`, `resolveCanonicalProjectId()`
- [backend/planner/TaskOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskOrchestrator.ts) — `TaskOrchestrator`, `isStepDependencySatisfied()`, `scrubSensitiveData()`
- [backend/planner/PlanStore.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlanStore.ts) — atomic `.tmp → rename` persistence to `DATA_DIR/agent_plans.json` (`savePlan`, `savePlanAtomic`, `getPlanWithProjectIsolation`, `listPlansByProject`)
- [backend/planner/CheckpointManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/CheckpointManager.ts) — in-memory `_checkpoints` Map, `hashArgs()`
- [backend/planner/StepExecutor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/StepExecutor.ts) — `dispatchTool()`, `extractPathArgs()`, `StepExecutor.executeStep()`
- [backend/planner/ResultEvaluator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/ResultEvaluator.ts) — deterministic error/output scoring
- [backend/planner/RecoveryEngine.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/RecoveryEngine.ts) — `computeBackoffMs()`, static `FALLBACK_CHAINS`
- [backend/planner/CompletionVerifier.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/CompletionVerifier.ts) — workspace file/artifact checks and `score >= 0.75` threshold
- [backend/tools/ToolOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts) — `PLANNER_TOOLS`, `dispatch()`, `_handlePlannerTool()`, `_handleDesktopTool()`
- [backend/tasks/TaskManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/tasks/TaskManager.ts) — `DESKTOP_TOOLS`, `callDesktopAgent()`, `abortAllDesktopExecutions()`
- [desktop_agent/tools_coding.py](file:///d:/SORA%20AI/Sora%20AI/desktop_agent/tools_coding.py) — Python handlers (`createPythonFile`, `writeCodeFile`, `runPythonScript`, `runShellCommand`)

### 2.2 Multi-Agent, Coding, Workflow & Recovery Modules
- [backend/multiagent/MultiAgentTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/MultiAgentTypes.ts) — `AgentRole`, `AgentResult`, `MultiAgentExecutionPlan`, `DEFAULT_MAX_REVISION_CYCLES=3`, `DEFAULT_MAX_AGENT_CALLS=15`, `DEFAULT_MAX_EXECUTION_TIME_MS=30000`
- [backend/multiagent/AgentRouter.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/AgentRouter.ts) — regex goal routing
- [backend/multiagent/MultiAgentBrainCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/MultiAgentBrainCoordinator.ts) — Scenarios A/B/C orchestration
- [backend/multiagent/MultiAgentCriticLoop.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/MultiAgentCriticLoop.ts) — bounded Planner → Specialists → Critic loop
- [backend/multiagent/MultiAgentSecurityGate.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/MultiAgentSecurityGate.ts) — gate checking EmergencyStop, Lockdown, boolean `userApprovalGranted`, and 4 path substrings
- [backend/multiagent/agents/PlannerAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/PlannerAgent.ts), [ResearcherAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/ResearcherAgent.ts), [CoderAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/CoderAgent.ts), [CriticAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/CriticAgent.ts), [ExecutorAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/ExecutorAgent.ts), [VerifierAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/VerifierAgent.ts)
- [backend/recovery/SelfCorrectionTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/SelfCorrectionTypes.ts), [FailureClassifier.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/FailureClassifier.ts), [FailureAnalysisEngine.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/FailureAnalysisEngine.ts), [SafeAlternativeGenerator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/SafeAlternativeGenerator.ts), [RecoveryRiskGate.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/RecoveryRiskGate.ts), [RecoveryAttemptManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/RecoveryAttemptManager.ts), [RecoveryVerifier.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/RecoveryVerifier.ts), [SelfCorrectionCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/SelfCorrectionCoordinator.ts)
- [backend/orchestrator/IntentCapabilityOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/orchestrator/IntentCapabilityOrchestrator.ts), [ActionVerifier.ts](file:///d:/SORA%20AI/Sora%20AI/backend/orchestrator/ActionVerifier.ts)
- [backend/intelligence/ActionPlanningEngine.ts](file:///d:/SORA%20AI/Sora%20AI/backend/intelligence/ActionPlanningEngine.ts), [ActionVerifier.ts](file:///d:/SORA%20AI/Sora%20AI/backend/intelligence/ActionVerifier.ts), [IntelligenceCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/intelligence/IntelligenceCoordinator.ts)
- [backend/workflow/MobileWorkflowManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/workflow/MobileWorkflowManager.ts)
- [backend/coding/AutonomousCodingEngineer.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/AutonomousCodingEngineer.ts), [ChangeSetManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/ChangeSetManager.ts)
- [backend/device/CrossDeviceWorkflowOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/device/CrossDeviceWorkflowOrchestrator.ts)
- [backend/companion/CompanionCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/CompanionCoordinator.ts)

### 2.3 APIs, AI Session, Security, Explainability & Frontend Integration Points
- **Gemini Live Tooling:** [backend/ai/GeminiSessionFactory.ts](file:///d:/SORA%20AI/Sora%20AI/backend/ai/GeminiSessionFactory.ts) — `LIVE_TOOLS` (`L817-L3165`, verified **129 declarations / 129 unique names**); tool batch dispatch loop (`L3809-L3859`).
- **System Prompt Directives:** [backend/projects/ContextManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ContextManager.ts) (`L145` explicitly warns `NEVER CALL 'planTask' FOR DIRECT CODE WRITING`, while `L112`/`L118` instruct the model to call `confirmCheckpoint(approved=true)`).
- **HTTP Gateway Routes:** [backend/gateway/HttpGateway.ts](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts):
  - Planner: `POST /api/planner/plan`, `GET /api/planner/plans`, `GET /api/planner/plans/:id`, `POST /api/planner/plans/:id/execute`, `pause`, `resume`, `checkpoint`, `DELETE /api/planner/plans/:id` (`L2396-L2563`). **Missing:** `cancel` and `recover` HTTP endpoints for `TaskOrchestrator`.
  - Mobile Workflows: `POST /api/remote/workflow/execute`, `GET /api/remote/workflow/:id`, `POST /api/remote/workflow/:id/{confirm,pause,resume,cancel}` (`L4320-L4526`).
  - Multi-Agent: `POST /api/multiagent/{orchestrate,cancel,reset}`, `GET /api/multiagent/traces` (`L10005-L10054`).
  - Autonomous Coding: `/api/coding/*` (`L10102-L10665`).
  - Recovery: `POST /api/recovery/{analyze,strategies,execute,cancel,reset}`, `GET /api/recovery/{status,history,:id}` (`L12600-L12910`).
- **Security & Rate Limiting:** [EmergencyStopCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/remote/EmergencyStopCoordinator.ts) (`L96-L99` calls `plannerCoordinator.emergencyStop()`), [SecurityPolicyEngine.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/SecurityPolicyEngine.ts), [LlmToolRateLimiter.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/LlmToolRateLimiter.ts), [SecuritySeparationCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/separation/SecuritySeparationCoordinator.ts).
- **Explainability:** [ExplainabilityService.ts](file:///d:/SORA%20AI/Sora%20AI/backend/explainability/ExplainabilityService.ts) and [ExplainabilityEvidenceReader.ts](file:///d:/SORA%20AI/Sora%20AI/backend/explainability/ExplainabilityEvidenceReader.ts) read `TaskOrchestrator` `OrchestratedTaskPlan` & `TaskCheckpoint` records (read-only).
- **Frontend:** [frontend/App.tsx](file:///d:/SORA%20AI/Sora AI/frontend/App.tsx), [AgentWorkspace.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/AgentWorkspace.tsx), and [DecisionConfirmationModal.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/DecisionConfirmationModal.tsx) are wired **only** to `/api/coding/*`, `/api/projects/*`, `/api/companion/memory/*`, and `myraa:confirmation_required` (project decisions). **No frontend UI subscribes to `planner_event` WebSocket frames or calls `/api/planner/*`, `/api/multiagent/*`, or `/api/recovery/*`.**

---

## 3. Capability Assessment (REAL / PARTIAL / MOCKED / MISSING)

| # | Capability | Classification | Observed Source-Code Evidence & Gaps |
|---|---|---|---|
| **1** | **Goal understanding & decomposition** | **PARTIAL** | `GoalParser.parse()` ([GoalParser.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/GoalParser.ts)) and `PlannerAgent.plan()` ([PlannerAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/PlannerAgent.ts)) use static regexes (`CATEGORY_KEYWORDS`, `FILE_PATTERN`, `SYMBOL_PATTERN`) with zero semantic/LLM planning. `TaskPlanner.buildPlan()` produces a fixed 8-phase template regardless of goal complexity. |
| **2** | **Multi-step planning & task DAG** | **PARTIAL** | `TaskOrchestrator.validatePlanGraph()` ([TaskOrchestrator.ts:321-516](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskOrchestrator.ts#L321-L516)) is **REAL**: DFS 3-color cycle detection, Kahn's topological sort, `MAX_PLAN_STEPS=50`, `MAX_DEPENDENCIES_PER_STEP=20`. However, `TaskPlanner` generates rigid fixed chains with a broken `test` step (`runPythonScript` with `{ script: "echo Test phase placeholder..." }`) and default `output.md`. `MultiAgentExecutionPlan.subtasks` is never walked as a DAG. |
| **3** | **Dependency resolution & scheduling** | **PARTIAL** | `isStepDependencySatisfied()` ([TaskOrchestrator.ts:245-296](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskOrchestrator.ts#L245-L296)) enforces `completed`/`skipped` plus HMAC-verified `ContinuationAuthorization` for `acknowledged_unverified` dependencies. However, `PlannerCoordinator.executePlan()` runs strictly 1 step at a time (no parallel wave execution of independent steps), and `TaskOrchestrator.getNextExecutableStep()` (`L1213`) is unused by `PlannerCoordinator`. |
| **4** | **Agent / tool selection & delegation** | **PARTIAL** | `ToolOrchestrator` routes all **129 `LIVE_TOOLS`** cleanly. `AgentRouter` ([AgentRouter.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/AgentRouter.ts)) routes by regex; `MultiAgentBrainCoordinator` only executes `agentResults.coder?.proposedActions?.[0]` (`L311-L347`), ignoring other agents/subtasks; `CoderAgent` emits `replaceFileContent` without `changeSetId`/`applyToDisk: true`, causing `ExecutorAgent` (`L173-L182`) to return `UNVERIFIED_EXECUTOR`; `TaskPlanner` selects `runPythonScript` with invalid `{ script }` / `{ scriptPath }` instead of `path` required by [tools_coding.py:159](file:///d:/SORA%20AI/Sora%20AI/desktop_agent/tools_coding.py#L159). |
| **5** | **Agent state & execution tracking** | **PARTIAL** | `PlanStore` ([PlanStore.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlanStore.ts)) persists `TaskPlan` to `agent_plans.json` with `executionLog`, `artifacts`, `version`, and `checkpoints`. `MultiAgentBrainCoordinator`, `SelfCorrectionCoordinator`, `IntentCapabilityOrchestrator._plans`, and `ActionPlanningEngine` keep state solely in memory. `AgentWorkspace.tsx` tracks only `/api/coding/*`, not planner/multiagent runs. |
| **6** | **Persistent checkpoints & restart recovery** | **PARTIAL** | `TaskOrchestrator.createCheckpoint()` + `recoverPlan()` ([TaskOrchestrator.ts:597-1203](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskOrchestrator.ts#L597-L1203)) are **REAL** for execution progress & environmental disk reconciliation (`mtimeMs`, size, content). **Critical gap:** `CheckpointManager` approval tokens live ONLY in an in-memory `Map` ([CheckpointManager.ts:47](file:///d:/SORA%20AI/Sora%20AI/backend/planner/CheckpointManager.ts#L47)); `CheckpointManager.restore()` is **never called anywhere**, and server startup never invokes `recoverPlan()` on orphaned `running` plans. |
| **7** | **Failure classification, retry & recovery** | **PARTIAL** | `FailureClassifier`, `FailureAnalysisEngine`, `SafeAlternativeGenerator`, and `RecoveryAttemptManager` are **REAL** deterministic modules; `StepExecutor` integrates `ResultEvaluator` + `RecoveryEngine` (`FALLBACK_CHAINS`, exponential backoff). **Gaps:** `SelfCorrectionCoordinator` is not wired into `PlannerCoordinator`/`StepExecutor`; `POST /api/recovery/execute` ([HttpGateway.ts:12737](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts#L12737)) passes a **MOCKED** no-op executor (`async () => ({ exitCode: 0 })`); and `StepExecutor` (`L485-L500`) skips retry when `dispatchTool()` returns a non-throwing retryable evaluation. |
| **8** | **Completion verification & execution reporting** | **PARTIAL / WEAK** | `ActionVerifier`, `IntelligenceActionVerifier`, `VerifierAgent`, `RecoveryVerifier`, and `CompletionVerifier` exist. **Weak/Mocked spots:** `StepExecutor` (`L218-L220`) stubs `verifyWorkflow` as unconditional `{ ok: true, verified: true }`; `CompletionVerifier.verify()` passes at `score >= 0.75` and `PlannerCoordinator.executePlan()` (`L414-L417`) transitions to `"completed"` **even when `verificationReport.verified === false`**; `MultiAgentBrainCoordinator` Scenario B (`L186-L190`) calls `verifier.verify(..., { ok: true, exitCode: 0 })` synthetically. |
| **9** | **Human approval & intervention** | **PARTIAL (CRITICAL BYPASS RISK)** | `CheckpointManager`, `ChangeSetManager`, and `SecurityPolicyEngine` provide cryptographic tokens/hashes. **Critical gaps:** (a) `confirmCheckpoint` is in `LIVE_TOOLS` and exempted in `SecurityPolicyEngine.ts:857`, allowing the LLM itself to read `pendingCheckpointId` returned by `executeTaskPlan` (`ToolOrchestrator.ts:2452`) and self-approve destructive steps via `confirmCheckpoint(approved=true)` (`ToolOrchestrator.ts:2481-2548`); (b) `RecoveryRiskGate` `REQUIRES_CONFIRMATION` is not enforced by `SelfCorrectionCoordinator.executeRecovery()`; (c) `MultiAgentSecurityGate` accepts client-supplied boolean `request.userApprovalGranted`. |
| **10** | **Execution budgets, timeout & cancellation** | **PARTIAL** | `LlmToolRateLimiter`, `MultiAgentCriticLoop` (`3` revisions / `15` calls / `30s`), `RecoveryAttemptManager` (`3`/`5`/`5`), `StepExecutor` (`30s` `Promise.race`), and `TaskOrchestrator.cancelTask()` exist. **Gaps:** No per-plan wall-clock/token/cost budget in `PlannerCoordinator`; `LlmToolRateLimiter.EXPENSIVE_TOOL_NAMES` uses wrong tool names (`writeFile`, `editFile`, `webSearch`, `planAndExecute` vs `modifyFile`, `researchWeb`, `planTask`); `PlannerCoordinator` never registers an `AbortController` in `taskOrchestrator._activeAbortControllers`; and `MultiAgentBrainCoordinator` / `SelfCorrectionCoordinator` use global singleton `_isCancelled` flags. |

---

## 4. Duplicate Orchestration & Execution-Loop Analysis

MYRAA currently contains **six overlapping planning/orchestration loops** and **three separate approval/checkpoint mechanisms**:

### 4.1 Competing Orchestrators & Execution Loops

| # | Loop / Coordinator | Entry Point | State & Persistence | Overlap / Conflict |
|---|---|---|---|---|
| **1** | **`PlannerCoordinator` + `TaskOrchestrator`** | `LIVE_TOOLS` (`PLANNER_TOOLS`), `/api/planner/*`, `MobileWorkflowManager` | `PlanStore` (`data/agent_plans.json`) | Canonical persistent DAG engine, but `PlannerCoordinator` owns execution loop & `_executionLocks` while `TaskOrchestrator` owns state machine, recovery, cancellation & unused `_activeAbortControllers`. |
| **2** | **`ToolOrchestrator` Direct Dispatch** | Gemini Live function calls (`129 LIVE_TOOLS`) | In-memory `ActionContext` + session map | Executes single tools directly; `ContextManager.ts:145` tells Gemini *"NEVER CALL 'planTask' FOR DIRECT CODE WRITING"* to avoid `TaskPlanner` limitations. |
| **3** | **`IntentCapabilityOrchestrator`** | `IntelligenceCoordinator` & internal workflows | In-memory `_plans` Map (`OrchestratedExecutionPlan`) | Has its own 6-step `runDesktopCodeWorkflow()` and `confirmCodeWorkflowModification()` (`L972-L1361`) writing directly via `fs.writeFileSync`, bypassing `StepExecutor`, `CheckpointManager`, `ChangeSetManager`, and `PlanStore`. |
| **4** | **`MultiAgentBrainCoordinator`** | `POST /api/multiagent/orchestrate` | In-memory singleton (`_isCancelled`, `_recentTraces`) | Runs its own `AgentRouter` → `MultiAgentCriticLoop` (`PlannerAgent`, `CoderAgent`, `ResearcherAgent`, `CriticAgent`) → `MultiAgentSecurityGate` → `ExecutorAgent` → `VerifierAgent`, completely disconnected from `TaskOrchestrator` & `LIVE_TOOLS`. |
| **5** | **`AutonomousCodingEngineer`** | `POST /api/coding/process` & `AgentWorkspace.tsx` | In-memory `_pendingPlan` + `ChangeSetManager` | Runs Phase A–J coding workflow, mixes `MultiAgent` agents (`coderAgent`, `criticAgent`, `executorAgent`, `verifierAgent`) with `SelfCorrectionCoordinator` & `ChangeSetManager`, bypassing `TaskOrchestrator` and `PlanStore`. |
| **6** | **`ActionPlanningEngine` & `CrossDeviceWorkflowOrchestrator`** | `ContextMemoryUpdater` (`ActionPlanningEngine`) & Phase 8 cross-device APIs | `ContextFusionEngine` / in-memory handoffs | `ActionPlanningEngine` tracks linear turn-by-turn steps (`createTask`/`advanceStep`); `CrossDeviceWorkflowOrchestrator` has its own multi-step handoff state machine; `CompanionCoordinator` runs scheduled background monitors. |

### 4.2 Duplicate Approval & Verification Mechanisms
- **Approval Gates (4 parallel paths):**
  1. `CheckpointManager` (`UUID` + `argsHash`, in-memory Map, `10m` TTL).
  2. `SecurityPolicyEngine` (`sora_conf_*` HMAC tokens + `_preApprovedActions` + `DecisionConfirmationModal` WS channel).
  3. `ChangeSetManager` (`approvalToken` + `rollbackToken` via `timingSafeEqual`).
  4. `MultiAgentSecurityGate` (boolean `userApprovalGranted`) and `IntentCapabilityOrchestrator` (`actionContextManager.setPendingAction` + boolean `approved`).
- **Verifiers (5 overlapping verifiers):** `CompletionVerifier` (`backend/planner`), `ActionVerifier` (`backend/orchestrator`), `IntelligenceActionVerifier` (`backend/intelligence`), `VerifierAgent` (`backend/multiagent/agents`), and `RecoveryVerifier` (`backend/recovery`).

### 4.3 Canonical Consolidation Strategy (Preserving `TaskOrchestrator` & `ToolOrchestrator`)
- **`ToolOrchestrator`** MUST remain the single canonical live-tool dispatch, security-policy, rate-limit, and DLP egress boundary for all **129 `LIVE_TOOLS`**.
- **`TaskOrchestrator`** MUST remain the single canonical plan lifecycle, DAG validation, checkpoint, cancellation, and restart-recovery authority.
- **Consolidate / Reuse:**
  - Merge `PlannerCoordinator.executePlan()` execution locking, `AbortController` propagation, and `savePlanAtomic()` directly under `TaskOrchestrator` supervision so there is no split brain.
  - Route `MultiAgentBrainCoordinator`, `AutonomousCodingEngineer`, and `IntentCapabilityOrchestrator.runDesktopCodeWorkflow()` to compile their plans into `OrchestratedTaskPlan`s executed through `TaskOrchestrator` + `StepExecutor` (or `ChangeSetManager` as a step tool) rather than separate execution loops.
  - Consolidate `ActionPlanningEngine` into a lightweight conversational projection of `TaskOrchestrator` state, and unify `VerifierAgent`/`RecoveryVerifier`/`CompletionVerifier` around objective `EngineeringRunner` + `IntelligenceActionVerifier` telemetry.

---

## 5. State, Checkpoint & Recovery Assessment

### 5.1 Persistence & State Consistency Risks
1. **Two Disconnected Checkpoint Concepts:**
   - `TaskOrchestrator.createCheckpoint()` creates `TaskCheckpoint` records stored inside `TaskPlan.checkpoints[]` in `data/agent_plans.json`.
   - `CheckpointManager` creates approval `Checkpoint` tokens stored **only in an in-process `_checkpoints` Map** ([CheckpointManager.ts:47](file:///d:/SORA%20AI/Sora%20AI/backend/planner/CheckpointManager.ts#L47)). `TaskPlan` only saves `pendingCheckpointId?: string`, not the `Checkpoint` record itself. Although `CheckpointManager.restore()` exists (`L177-L185`), it is **never called anywhere in the codebase**, and after a server restart `confirmCheckpoint` throws `Checkpoint '<id>' not found`.
2. **No Startup Orphan Recovery:**
   - Searching `backend/` and `server.ts` confirms neither startup nor `PlanStore` calls `taskOrchestrator.recoverPlan()` on plans left in `"running"` or `"verifying"` status after a crash. Only `CompanionCoordinator.start()` restores scheduled background tasks.
3. **Stale In-Memory Overwrite Race (`PlannerCoordinator.executePlan` vs `TaskOrchestrator.cancelTask`):**
   - `PlannerCoordinator.executePlan()` ([PlannerCoordinator.ts:386-489](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerCoordinator.ts#L386-L489)) checks `freshPlan.status` *before* `await stepExecutor.executeStep(nextStep)` (`L451`). If `cancelTask()` runs while `executeStep()` is in flight, `cancelTask()` writes `status: "cancelled"` to `PlanStore`; when `executeStep()` finishes, `PlannerCoordinator` overwrites `agent_plans.json` with its stale in-memory `plan` (`status: "running"`) via `planStore.savePlan(plan)` (`L488`), **never calling `planStore.savePlanAtomic(plan, expectedVersion)`**!
4. **Disconnected `AbortController` & `StepExecutor` Timeout Leak:**
   - `TaskOrchestrator._activeAbortControllers` (`L304`) is never populated by `PlannerCoordinator` or `StepExecutor`. Calling `cancelTask()` therefore cannot abort an in-flight `callDesktopAgent()` HTTP request (which can run up to 25s–130s).
   - `StepExecutor._withTimeout()` (`L514-L521`) uses `Promise.race` with an uncancelled `setTimeout` and no `AbortSignal` passed to `dispatchTool()`, leaving background desktop requests running after timeout.
5. **Shallow `hashArgs()` Limitation:**
   - `CheckpointManager.hashArgs()` (`L30`) uses `JSON.stringify(toolArgs, Object.keys(toolArgs).sort())`. In JavaScript, passing an array replacer to `JSON.stringify` filters keys at **all nested depths**, silently dropping nested object fields from the SHA-256 tamper-detection hash if `toolArgs` contains nested objects!
6. **Recovery Gaps & Mock Execution:**
   - `RecoveryEngine` fallback chain (`FALLBACK_CHAINS` in [RecoveryEngine.ts:36-46](file:///d:/SORA%20AI/Sora%20AI/backend/planner/RecoveryEngine.ts#L36-L46)) falls back `runPythonScript` → `readFile` (passing script args to `readFile`) and `writeCodeFile` → `createFile`.
   - `StepExecutor` (`L485-L500`) fails to loop on `evaluation.suggestedAction === "retry"` when `dispatchTool()` resolves without throwing; retries only happen when `dispatchTool()` throws an exception.
   - `SelfCorrectionCoordinator` is not invoked by `StepExecutor` or `PlannerCoordinator`, and `POST /api/recovery/execute` ([HttpGateway.ts:12737](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts#L12737)) uses a **mocked executor** `async () => ({ exitCode: 0, stdout: "Recovery executed successfully" })`, polluting `CorrectionLearningBridge` with unverified synthetic "successes".
   - `SelfCorrectionCoordinator.handleFailure()` (`L102`) triggers global `this.cancel()` whenever `operation` or `errorMessage` contains the word `"stop"` (e.g. `"Emergency stop"` or `"Cannot stop service"`), permanently disabling recovery for all tasks until `reset()`.

---

## 6. Security & Execution-Boundary Assessment

### 6.1 Verified Controls Working as Intended
- **Emergency Stop Precedence:** `EmergencyStopCoordinator.trigger()` ([EmergencyStopCoordinator.ts:96-117](file:///d:/SORA%20AI/Sora%20AI/backend/remote/EmergencyStopCoordinator.ts#L96-L117)) persists to `remote_emergency_stop.json`, calls `plannerCoordinator.emergencyStop()` (which calls `taskOrchestrator.emergencyStop()`), halts `companionCoordinator`, and calls `abortAllDesktopExecutions()`. All entry points (`ToolOrchestrator.dispatch`, `PlannerCoordinator.createPlan`/`executePlan`, `TaskOrchestrator.recoverPlan`/`grantContinuationAuthorization`, `StepExecutor` patch path, `MobileWorkflowManager`, `MultiAgentSecurityGate`, `RecoveryRiskGate`) check `emergencyStopCoordinator.isActive()`.
- **Workspace Boundary & Continuation Provenance:** `StepExecutor` checks `extractPathArgs()` via `isPathWithinWorkspace()` / `isPathWithinSafeRoots()` *independently* of `argsHash`. `TaskOrchestrator.validatePlanGraph()` strips any injected `allowUnverifiedDependency` property (`L356-L358`), and `TaskOrchestrator.grantContinuationAuthorization()` enforces `role === "admin"`, HMAC-SHA256 signature verification (`CONTINUATION_SECRET`), TTL, and `projectId` match.
- **DLP & Prompt Injection:** `ToolOrchestrator` wraps `session.sendToolResponse` with `OutputDataFirewall`, `ResearcherAgent` fences external content via `ContentSanitizer`, and `TaskOrchestrator.scrubSensitiveData()` scrubs secret keys before storing `TaskCheckpoint`s.

### 6.2 Critical Security & Boundary Vulnerabilities Found

| Severity | Finding | Code Evidence |
|---|---|---|
| **CRITICAL (P0)** | **AI Self-Approval via `confirmCheckpoint` in `LIVE_TOOLS`** | `confirmCheckpoint` is declared in `LIVE_TOOLS` ([GeminiSessionFactory.ts:2366](file:///d:/SORA%20AI/Sora%20AI/backend/ai/GeminiSessionFactory.ts#L2366)). `SecurityPolicyEngine.evaluateRequest()` unconditionally returns `ALLOW` for `confirmCheckpoint` (`L857-L865`). `executeTaskPlan` returns `pendingCheckpointId` in the tool response to Gemini ([ToolOrchestrator.ts:2452](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts#L2452)), and `_handlePlannerTool` (`L2481-L2548`) allows Gemini to call `confirmCheckpoint(approved=true)` with that UUID (or omit both `planId` & `checkpointId` to auto-select the first waiting plan!) and immediately approve & execute the destructive step with **no cryptographic `sora_conf_` human token**. |
| **CRITICAL (P0)** | **Planner Checkpoint UUID Replay via `policyAuthorized=true` Skip** | When an approved Planner Checkpoint UUID is passed to a desktop modifying tool, `SecurityPolicyEngine` (`L929-L942`) checks `cp.status === "approved"` **without consuming it**, then `ToolOrchestrator` calls `_handleDesktopTool(..., policyAuthorized=true)` (`L1325`), which skips `checkpointManager.consumeApproval()` (`if (!policyAuthorized && checkpointId)` at `L2176`). The UUID remains `"approved"` and replayable until its 10m TTL expires. |
| **CRITICAL (P0)** | **`RecoveryRiskGate` `REQUIRES_CONFIRMATION` Bypassed in `SelfCorrectionCoordinator`** | `RecoveryRiskGate.evaluate()` returns `{ allowed: true, status: "REQUIRES_CONFIRMATION", requiresUserToken: true }` for HIGH/CRITICAL/approval-required candidates ([RecoveryRiskGate.ts:114-121](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/RecoveryRiskGate.ts#L114-L121)), but `SelfCorrectionCoordinator.executeRecovery()` (`L252-L267`) only checks `if (!gateEval.allowed)` and executes immediately without user confirmation. |
| **HIGH (P1)** | **Missing Project Isolation & Ownership Enforcement on `/api/planner/*` & `confirmCheckpoint`** | `GET /api/planner/plans`, `GET /api/planner/plans/:id`, `POST /api/planner/plans/:id/{execute,pause,resume,checkpoint}`, and `DELETE /api/planner/plans/:id` ([HttpGateway.ts:2446-2563](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts#L2446-L2563)) do **not** check `projectId` isolation or `identityId` ownership (`TaskPlan` has no `ownerId` field). Any authenticated user (including `guest` on `GET /api/planner/plans`) can view all plans across projects, and `ToolOrchestrator.executeTaskPlan` / `confirmCheckpoint` do not pass `projectId` to `plannerCoordinator.executePlan()`. |
| **HIGH (P1)** | **Client-Controlled `userApprovalGranted` & Unscoped `/api/multiagent/*` Reset** | `POST /api/multiagent/orchestrate` ([HttpGateway.ts:10005-10016](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts#L10005-L10016)) forwards raw `req.body` directly to `multiAgentBrainCoordinator.orchestrate()`, allowing a caller to pass `userApprovalGranted: true` directly to `MultiAgentSecurityGate` (`L52`) without any cryptographic token. `POST /api/multiagent/reset` lacks an `admin` role check. |
| **HIGH (P1)** | **Unawaited Concurrent Multi-Tool Dispatch & Stale Rate-Limit Map** | `GeminiSessionFactory.ts:3837-3857` dispatches multi-call batches in a `for` loop without `await`, racing `confirmCheckpoint` against sibling calls. `LlmToolRateLimiter.EXPENSIVE_TOOL_NAMES` ([LlmToolRateLimiter.ts:69-88](file:///d:/SORA%20AI/Sora%20AI/backend/security/LlmToolRateLimiter.ts#L69-L88)) uses non-existent tool names (`writeFile`, `editFile`, `webSearch`, `planAndExecute`), so `planTask`, `executeTaskPlan`, `modifyFile`, `writeCodeFile`, and `researchWeb` fall back to `"standard"` limits instead of `"expensive"`. |
| **MEDIUM (P2)** | **Non-Atomic `ChangeSet` Auto-Approval inside `StepExecutor`** | `StepExecutor.ts:180` auto-approves `ChangeSetManager` internally using `cs.approvalToken` in memory after `CheckpointManager` check, coupling two separate token lifecycles without passing an external operator token. |

---

## 7. Missing Capabilities & Priority-Wise Gaps

### P0 — Critical Blockers (Security, Correctness & Control)
1. **Eliminate AI self-approval of `confirmCheckpoint`:** Remove LLM ability to self-approve destructive `CheckpointManager` UUIDs without an out-of-band human-signed `sora_conf_` token or explicit authenticated HTTP/UI operator action, and consume Planner Checkpoint UUIDs inside `SecurityPolicyEngine` (or always enforce `checkpointManager.consumeApproval()` in `_handleDesktopTool`).
2. **Enforce `REQUIRES_CONFIRMATION` in `SelfCorrectionCoordinator` & remove mocked `/api/recovery/execute`:** Block `executeRecovery()` when `gateEval.status === "REQUIRES_CONFIRMATION"` without verified confirmation, and replace the hardcoded `{ exitCode: 0 }` executor in `HttpGateway.ts:12737`.
3. **Fix `PlannerCoordinator` ↔ `TaskOrchestrator` split-brain & cancellation race:** Unify `_executionLocks`, populate `_activeAbortControllers`, pass `AbortSignal` to `StepExecutor`/`TaskManager`, and switch `PlannerCoordinator` writes to `PlanStore.savePlanAtomic(plan, expectedVersion)` so `cancelTask()` cannot be clobbered.
4. **Fix `StepExecutor` / `TaskPlanner` broken execution semantics:** Fix `TaskPlanner` `test` (`runPythonScript` `{ script }` → real test runner or valid schema) and `build` (`{ scriptPath }` → `{ path }`), fix `StepExecutor` retry loop for non-throwing `suggestedAction === "retry"`, and remove `verifyWorkflow` unconditional `{ ok: true }` stub.
5. **Enforce `CompletionVerifier` gate:** Prevent `PlannerCoordinator.executePlan()` from transitioning a plan with `verificationReport.verified === false` (or `failed` steps) to `"completed"`; transition to `"outcome_unknown"` or `"failed"`.

### P1 — High-Priority Architectural & Reliability Gaps
6. **Persist `CheckpointManager` state & add startup reconciliation:** Persist approval checkpoints (excluding raw secrets) alongside `TaskPlan` or restore via `CheckpointManager.restore()` on startup, and auto-run `taskOrchestrator.recoverPlan()` on orphaned `"running"`/`"verifying"` plans during server boot (pausing safely at `recovery_required`).
7. **Consolidate the 6 competing orchestrators onto `TaskOrchestrator` + `ToolOrchestrator`:** Make `MultiAgentBrainCoordinator`, `AutonomousCodingEngineer`, and `IntentCapabilityOrchestrator.runDesktopCodeWorkflow()` emit/execute `OrchestratedTaskPlan`s via `TaskOrchestrator` rather than maintaining separate unpersisted execution loops (`MultiAgentBrainCoordinator` currently ignores `subtasks` and `ExecutorAgent` fails on `CoderAgent`'s `replaceFileContent`).
8. **Enforce plan ownership, project isolation, and RBAC on `/api/planner/*`, `/api/multiagent/*`, and `/api/remote/workflow/*`:** Add `ownerId` to `TaskPlan`, isolate `GET /api/planner/plans` by caller/project, enforce `admin`/owner checks on `execute`/`confirm`/`reset`, and remove raw boolean `userApprovalGranted` trust in `/api/multiagent/orchestrate`.
9. **Fix `LlmToolRateLimiter` tool names, `hashArgs()` deep serialization, and global cancellation flags:** Align `EXPENSIVE_TOOL_NAMES` with `LIVE_TOOLS`, replace shallow `Object.keys().sort()` in `hashArgs()` with deep recursive canonical JSON serialization, and scope cancellation per `orchestrationId`/`failureId` instead of global `_isCancelled` flags (and remove the substring `"stop"` trap in `SelfCorrectionCoordinator.handleFailure`).
10. **Add `/api/planner/plans/:id/cancel` and `/api/planner/plans/:id/recover` endpoints** and wire `SelfCorrectionCoordinator` into `StepExecutor` (for bounded, risk-gated, read-only diagnosis before failing).

### P2 — Medium-Priority Capabilities Needed for True Agentic Intelligence
11. **Semantic Goal Decomposition & Dynamic Re-planning:** Augment deterministic `GoalParser`/`TaskPlanner` with an LLM-backed structured planner constrained by `validatePlanGraph()`, capability registry checks, and `CriticAgent` review (currently `PlannerAgent` ignores `revisionFeedback` in `MultiAgentCriticLoop`).
12. **Bounded Parallel DAG Wave Execution:** Enable `TaskOrchestrator` / `PlannerCoordinator` to execute independent read-only steps (`dependsOn` satisfied, `isDestructive === false`) concurrently with bounded concurrency (`MAX_PARALLEL_STEPS`), while keeping modifying steps strictly serialized behind checkpoints.
13. **Per-Plan Execution Budgets & Timeout Alignment:** Add `ExecutionBudget` (`maxSteps`, `maxToolCalls`, `maxWallClockMs`, `maxRetriesPerPlan`, `maxCostTokens`) enforced in `TaskOrchestrator`, and align `DESKTOP_AGENT_TIMEOUT` (25s) with Python's 30s default.
14. **Frontend Agentic Control Plane UI:** Connect `AgentWorkspace.tsx` / `App.tsx` to `planner_event` WebSocket events and `/api/planner/*` to display live task DAGs, step telemetry, checkpoint approval modals (using out-of-band `sora_conf_` tokens), and recovery reconciliation actions.

---

## 8. Recommended Unified Agentic Intelligence Architecture

To preserve all **129 unique `LIVE_TOOLS`**, `ToolOrchestrator`, `TaskOrchestrator`, and all existing security invariants (`AI = proposal, Security = decision, Firewall = enforcement, Executor = execution, Verifier = evidence`), Phase 17 should introduce a unified **Agentic Intelligence Layer** *above* `TaskOrchestrator` and `StepExecutor` without replacing them:

```mermaid
flowchart LR
    G["Goal Input (Voice / Chat / API / Workflow)"] --> GU["1. Goal Understanding & Scoping (GoalParser + Project/KG Context)"]
    GU --> PG["2. Plan & DAG Synthesis (TaskPlanner + Semantic Planner + CapabilityRegistry)"]
    PG --> CR["3. Critic & Policy Pre-Check (CriticAgent + TaskOrchestrator.validatePlanGraph)"]
    CR --> AS["4. Agent / Tool Binding (AgentRouter -> ToolOrchestrator / ChangeSet / EngineeringRunner)"]
    AS --> EX["5. Canonical Execution Engine (TaskOrchestrator + StepExecutor + ExecutionBudget + AbortSignal)"]
    EX -->|Modifying Step| CP["Human Approval Gate (CheckpointManager + sora_conf_ Out-of-Band UI/HTTP)"]
    CP -->|Approved & Consumed| EX
    EX -->|Failure| RC["6. Bounded Self-Correction (FailureClassifier + RecoveryAttemptManager + SelfCorrectionCoordinator)"]
    RC -->|Safe Retry / Re-plan| EX
    EX --> VF["7. Objective Verification & Reporting (IntelligenceActionVerifier + CompletionVerifier + ExplainabilityService)"]
```

### Canonical 7-Stage Workflow Contract
1. **Goal → Scoped Intent:** `GoalParser` + `resolveCanonicalProjectId()` + `AdaptiveContextRetriever` resolve `Goal` with explicit `ownerId`, `projectId`, `ExecutionBudget`, and `isModifying` classification.
2. **Tasks → Validated DAG:** Semantic/template planner emits `OrchestratedTaskPlan` steps referencing valid `LIVE_TOOLS` or internal capabilities; `TaskOrchestrator.validatePlanGraph()` enforces cycle-freedom, `MAX_PLAN_STEPS`, and `argsHash` integrity.
3. **Critic & Pre-Gate:** `CriticAgent` verifies test/verification coverage for modifying goals; `SecurityPolicyEngine` & `CapabilityRegistry` pre-validate tool schemas and target device availability without granting execution authority.
4. **Agent Selection & Delegation:** `AgentRouter` assigns specialist roles (`researcher`, `coder`, `verifier`, `executor`) to DAG nodes, while **all tool execution routes through `StepExecutor` → `ToolOrchestrator` / `ChangeSetManager` / `EngineeringRunner`** (no shadow `fs.writeFileSync` or mock executors).
5. **Bounded Execution & Checkpoints:** `TaskOrchestrator` drives ready DAG waves (parallel for safe read-only steps, serialized + checkpoint-gated for modifying steps), persisting via `PlanStore.savePlanAtomic()` and propagating `AbortSignal` on pause, cancel, budget exhaustion, or `EmergencyStop`.
6. **Failure Classification & Safe Recovery:** On step failure, `FailureClassifier` + `SelfCorrectionCoordinator` classify the error, enforce `RecoveryAttemptManager` budgets and `RecoveryRiskGate` confirmation, and propose a bounded fallback or replan without ever mutating security boundaries.
7. **Evidence-Based Verification & Audit:** `IntelligenceActionVerifier` + `EngineeringRunner` + `CompletionVerifier` require observed exit codes, file/diff checks, and test telemetry (`verified === true` required for `"completed"`, otherwise `"outcome_unknown"` / `"failed"`), feeding `ExplainabilityService` and `SecurityAuditLogger`.

---

## 9. Phase 17.2–17.11 Implementation Roadmap

| Phase | Title | Scope & Key Deliverables |
|---|---|---|
| **Phase 17.2** | **P0 Security & Approval Boundary Hardening** | Block LLM self-approval on `confirmCheckpoint` without out-of-band `sora_conf_` token; enforce single-use consumption of Planner UUIDs in `SecurityPolicyEngine`/`_handleDesktopTool`; enforce `REQUIRES_CONFIRMATION` in `SelfCorrectionCoordinator`; remove client `userApprovalGranted` trust in `MultiAgentSecurityGate`; enforce `ownerId` + `projectId` + RBAC on `/api/planner/*`, `/api/multiagent/*`, and `/api/remote/workflow/*`; fix `hashArgs()` deep canonical hashing; align `LlmToolRateLimiter.EXPENSIVE_TOOL_NAMES`. |
| **Phase 17.3** | **Execution Loop Unification & Cancellation Integrity** | Merge `PlannerCoordinator` locking/execution loop under `TaskOrchestrator`; use `PlanStore.savePlanAtomic()`; wire `AbortController`/`AbortSignal` into `StepExecutor` and `TaskManager.callDesktopAgent()`; align Node/Python timeouts; scope cancellation per `planId`/`orchestrationId`/`failureId`. |
| **Phase 17.4** | **Durable Checkpoint Persistence & Restart Recovery** | Persist `CheckpointManager` metadata cleanly; invoke `CheckpointManager.restore()` and `taskOrchestrator.recoverPlan()` on server boot for orphaned `running`/`verifying` plans; expose `/api/planner/plans/:id/{cancel,recover}`. |
| **Phase 17.5** | **Semantic Goal Decomposition & Real DAG Planning** | Upgrade `GoalParser` + `TaskPlanner` to support structured LLM-assisted + deterministic DAG decomposition grounded in `CapabilityRegistry` & `ProjectScanner`; fix `test`/`build` step schemas; wire `revisionFeedback` into `PlannerAgent`. |
| **Phase 17.6** | **Bounded Parallel DAG Scheduling & Execution Budgets** | Introduce `ExecutionBudget` (`maxSteps`, `maxToolCalls`, `maxWallClockMs`, `maxParallelSteps`) in `TaskOrchestrator`; enable bounded parallel wave execution for read-only steps while serializing modifying steps. |
| **Phase 17.7** | **Multi-Agent & Coding Convergence** | Route `MultiAgentBrainCoordinator`, `AutonomousCodingEngineer`, and `IntentCapabilityOrchestrator.runDesktopCodeWorkflow()` through `TaskOrchestrator` + `ChangeSetManager` + `EngineeringRunner`; make `MultiAgentBrainCoordinator` execute `subtasks` DAGs rather than `coder.proposedActions[0]` only. |
| **Phase 17.8** | **Real Self-Correction & Recovery Pipeline** | Wire `SelfCorrectionCoordinator` into `StepExecutor`; fix `StepExecutor` retry loop for non-throwing retryable results; replace `/api/recovery/execute` mocked executor with guarded `StepExecutor`/runner dispatch; remove `"stop"` substring global-cancel trap; gate `CorrectionLearningBridge` strictly on real verified telemetry. |
| **Phase 17.9** | **Strict Evidence-Based Verification & Reporting** | Require `verificationReport.verified === true` before `"completed"` transition; remove `verifyWorkflow` stub and `MultiAgentBrainCoordinator` Scenario B synthetic `exitCode: 0`; unify `CompletionVerifier` with `IntelligenceActionVerifier` + `EngineeringRunner`; integrate structured execution reports with `ExplainabilityService`. |
| **Phase 17.10** | **Agentic Control Plane Frontend UI** | Extend `AgentWorkspace.tsx` & `App.tsx` to subscribe to `planner_event` WebSockets and `/api/planner/*`, render live DAG progress, cancellation/pause/resume controls, out-of-band checkpoint approval modals, and recovery reconciliation UI. |
| **Phase 17.11** | **End-to-End Acceptance, Chaos & Security Verification** | Full test & verification suite: crash/restart recovery drills, Emergency Stop/Lockdown mid-DAG interruption, AI self-approval adversarial tests, budget exhaustion, parallel DAG determinism, and verification of **129 unique `LIVE_TOOLS`**. |

---

## 10. Evidence-Based Final Verdict

### Verdict: **CONDITIONAL PASS**

**Justification Grounded in Verified Source Code:**
1. **Why not PASS:** Three P0 security/approval gaps (`confirmCheckpoint` LLM self-approval, unconsumed Planner UUID replay across `SecurityPolicyEngine` → `_handleDesktopTool`, and `SelfCorrectionCoordinator` bypassing `REQUIRES_CONFIRMATION`), mocked/stubbed execution and verification paths (`/api/recovery/execute` no-op `{ exitCode: 0 }`, `verifyWorkflow` unconditional `{ ok: true }`, `TaskPlanner` placeholder `test` step, `CompletionVerifier` permitting `"completed"` even when `verified === false`), stale-overwrite cancellation races in `PlannerCoordinator` ↔ `TaskOrchestrator`, and 6 fragmented orchestration tracks prevent safe autonomous multi-step execution today.
2. **Why not FAIL:** MYRAA already possesses a mature, testable canonical foundation — `TaskOrchestrator` (DAG cycle detection, Kahn's topo sort, state machine, scrubbed checkpoints, environmental disk reconciliation, HMAC `ContinuationAuthorization`), `PlanStore` atomic writes, `StepExecutor` workspace boundary enforcement, `ToolOrchestrator` preserving all **129 unique `LIVE_TOOLS`**, `EmergencyStopCoordinator`, `SecurityPolicyEngine`, `FailureClassifier`, `RecoveryAttemptManager`, and `ExplainabilityService` — all of which can be unified cleanly in Phases 17.2–17.11 without replacing `TaskOrchestrator` or `ToolOrchestrator`.
