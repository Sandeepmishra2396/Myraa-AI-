# Phase 16.1 — Existing Coding Architecture Audit

**Audit Date:** 2026-12-11  
**Audit Mode:** STRICTLY READ-ONLY (No source code, configuration, `.env`, or Git history modified; zero new dependencies/services)  
**Deliverable Path:** `docs/reports/phase16/phase16_1_coding_architecture_audit.md`  
**Overall Verdict:** **CONDITIONAL PASS** *(Foundational Security, Project Discovery, Memory/KG & 129 `LIVE_TOOLS` Infrastructure Verified; Coding Intelligence Execution, Diff/AST/LSP Tooling & Verification Layers Require Phase 16.2+ Consolidation)*

---

## 1. Executive Summary & Existing Capability Map

Direct source-code inspection across `backend/`, `desktop_agent/`, `electron/`, `platform/`, and `frontend/` confirms that MYRAA already contains substantial reusable infrastructure for repository scanning, workspace-confined regex search, read-only Git telemetry, official documentation retrieval, SSRF/DLP/prompt-injection defenses, Emergency Stop/Lockdown controls, cryptographic approval tokens, project continuity, and Personal Knowledge Graph (`CODE_FILE`, `ISSUE`, `DECISION`) persistence. `backend/ai/GeminiSessionFactory.ts` (`L817-L3165`) exposes **exactly 129 declarations (129 unique tool names)** in `LIVE_TOOLS`.

However, MYRAA's **Advanced Coding Intelligence** capability is currently **split across four disconnected tracks**, and the dedicated coding/multi-agent modules (`backend/coding/*`, `backend/multiagent/agents/*`) are predominantly **mock/template scaffolding** rather than real workspace-grounded engineering pipelines:

1. **Track A — Direct Voice-to-Desktop Tools (`GeminiSessionFactory` → `ToolOrchestrator` → `TaskManager` → `desktop_agent`):** Real file I/O (`createFile`, `modifyFile`, `readFile`, `writeCodeFile`, `createPythonFile`, `listFiles`, `searchFiles`) and command execution (`runPythonScript`, `runShellCommand`). Works on disk, but lacks line-range reads, unified diff/patch application, content grep on desktop agent, AST/LSP diagnostics, and background process management.
2. **Track B — Project Intelligence (`backend/projects/*`):** Real, workspace-confined `ProjectScanner`, `ProjectSearch`, `ProjectDetector`, `ProjectGit`, `ProjectStore`, and `ProjectDecisionStore` exposed via `LIVE_TOOLS` (`analyzeProject`, `getProjectArchitecture`, `searchProjectCode`, `getProjectGitStatus`, `trackProjectTask`) and `HttpGateway.ts`.
3. **Track C — Phase 22/23 Multi-Agent & Autonomous Coding Engineer (`backend/multiagent/*`, `backend/coding/*`):** Exposed only via HTTP (`/api/multiagent/*`, `/api/coding/*`), **not wired into `LIVE_TOOLS` or `ToolOrchestrator`**. `ProjectSubsystemDetector`, `EvidenceCollector`, `CoderAgent`, `ResearcherAgent`, and `ExecutorAgent` (when `_mockExecutor` is unset) return hardcoded/synthetic data and fake test results (`"Targeted tests: 1 passed, 0 failed"`). Only `ChangeSetManager` implements real cryptographic SHA-256 patch hashing and single-use tokens.
4. **Track D — Phase 5 TaskPlanner & Phase 10+ IntentCapabilityOrchestrator (`backend/planner/*`, `backend/orchestrator/*`):** `TaskPlanner` builds an 8-phase DAG (`understand → inspect → plan → checkpoint → modify → test → verify → report`), but hardcodes a placeholder HTML comment (`<!-- Myraa will generate... -->`) for `modify` and calls `runPythonScript` with `{ script: "echo Test phase placeholder..." }` (invalid schema) for `test`. `IntentCapabilityOrchestrator.runDesktopCodeWorkflow()` provides a regex-only `inspectCodeFile()` and a 6-step code workflow, also isolated from `ToolOrchestrator`.

### Capability Map Across All 9 Audited Areas

| # | Audit Area | Status | Codebase Evidence | Assessment |
|---|---|---|---|---|
| **1** | **Repository Tools, FS Access & Codebase Search** | **EXISTING (Split)** | `backend/projects/ProjectScanner.ts`, `ProjectSearch.ts`, `ProjectDetector.ts`, `ProjectGit.ts`; `desktop_agent/tools_files.py`, `tools_coding.py` | Node backend has bounded, ignored-dir-aware `ProjectScanner` & `ProjectSearch`; Python agent has `readFile`/`modifyFile`/`searchFiles` (glob only, no content grep, no `startLine`/`endLine`, `searchFiles` walks `node_modules`/`.git`). |
| **2** | **Coding Modules & Code Generation** | **PARTIAL (Stubbed Orchestration)** | `desktop_agent/tools_coding.py` (`writeCodeFile`, `createPythonFile`); `backend/coding/*`; `backend/multiagent/agents/CoderAgent.ts` | Direct LLM tool calls write full files via `desktop_agent`. However, `AutonomousCodingEngineer`, `CoderAgent`, `ProjectSubsystemDetector`, and `EvidenceCollector` are regex/mock stubs with no real file reads or LLM code synthesis. |
| **3** | **Terminal, Command Execution & Process Mgmt** | **PARTIAL** | `desktop_agent/tools_coding.py` (`runShellCommand`, `runPythonScript`); `backend/tasks/TaskManager.ts` | Executes single-shot `subprocess.run` with 30s timeout and output truncation (`8000`/`4000` chars). No persistent PTY/terminal session, no background process registry/streaming logs, and `runShellCommand` has command-chaining & `cwd` validation gaps. |
| **4** | **Browser & External Documentation Integration** | **EXISTING (Fragmented)** | `backend/knowledge/DocumentationRetriever.ts`, `WebSearchEngine.ts`, `DocumentLearningBridge.ts`; `backend/research/DocumentationComparator.ts`, `ProjectResearchBridge.ts`; `desktop_agent/tools_browser.py`, `egress_proxy.py` | SSRF-guarded official doc retrieval (11 hubs) and `DocumentationComparator` exist. `tools_browser.py` lacks DOM text extraction; `ProjectResearchBridge` only does keyword token overlap. |
| **5** | **Orchestrator, Intent Detection & Task Planning** | **PARTIAL (4 Competing Loops)** | `backend/tools/ToolOrchestrator.ts`, `backend/orchestrator/IntentCapabilityOrchestrator.ts`, `backend/planner/PlannerCoordinator.ts`, `backend/multiagent/MultiAgentBrainCoordinator.ts`, `backend/coding/AutonomousCodingEngineer.ts` | Four overlapping planners/orchestrators exist. `ContextManager.ts:145` explicitly warns `NEVER CALL 'planTask' FOR DIRECT CODE WRITING` because `TaskPlanner` writes placeholder comments. |
| **6** | **Testing, Debugging, Build & Verification** | **PARTIAL / WEAK** | `backend/intelligence/ActionVerifier.ts`, `backend/planner/CompletionVerifier.ts`, `backend/recovery/*`, `backend/multimodal/CodeScreenshotAnalyzer.ts`, `backend/companion/ProjectMonitor.ts`, `GitMonitor.ts`, `DeploymentMonitor.ts` | `FailureClassifier` & `SelfCorrectionCoordinator` classify `BUILD_ERROR`/`TEST_FAILURE`/`DEPENDENCY_ERROR`, and `IntelligenceActionVerifier` verifies `exitCode === 0`. However, no real test-runner/typecheck/linter adapter exists, `ProjectMonitor` only checks `dist/index.html` or `dist/server.cjs`, and `AutonomousCodingEngineer` hardcodes passing test/tsc outputs. |
| **7** | **Code Review, Refactoring & Dependency Analysis** | **MISSING / PRIMITIVE** | `IntentCapabilityOrchestrator.inspectCodeFile()`, `CriticAgent.ts`, `ChangeSetManager.ts` | No TypeScript Compiler API / Python AST parser, no LSP integration, no symbol/import/call dependency graph, no unified diff apply/preview engine, and no static analysis/lint integration. `inspectCodeFile()` uses 4 line-by-line regexes; `CriticAgent` uses regex checks on `plan.goal`. |
| **8** | **Security, Permissions, Confirmation & Rollback** | **EXISTING (Inconsistent Enforcement)** | `EmergencyStopCoordinator.ts`, `SecurityPolicyEngine.ts`, `SecurityRiskEngine.ts`, `ToolExecutionFirewall.ts`, `PermissionManager.ts`, `OutputDataFirewall.ts`, `ContentSanitizer.ts`, `DesktopSecurityGate.ts`, `SecuritySeparationCoordinator.ts`, `CheckpointManager.ts`, `ChangeSetManager.ts`, `HttpGateway.ts`, `electron/IpcSecurityGate.cjs` | Strong core engines exist, but enforcement varies by entry point: `DesktopSecurityGate` unlock bypasses per-action confirmation in `BALANCED` mode; `SecurityPolicyEngine` accepts `"yes"`/`"ok"` strings as local `confirmationToken`; `/api/projects/*` & `/api/coding/*` lack RBAC/halted checks; `ChangeSetManager` backups are dummy strings (`"// original snapshot..."`). |
| **9** | **Memory System & Project-Specific Knowledge** | **EXISTING** | `backend/memory/*`, `backend/brain/*`, `backend/companion/GoverningMemoryGate.ts`, `AdaptiveContextRetriever.ts`, `backend/projects/ProjectDecisionStore.ts`, `ContextManager.ts`, `backend/knowledge/KnowledgeGraphCoordinator.ts`, `KnowledgeGraphCodingBridge.ts`, `KnowledgeGraphAgentBridge.ts` | Canonical 4-tier governed memory (`project_knowledge`, `decisions`, `instructions`) + Personal KG (`PROJECT`, `ISSUE`, `CODE_FILE`, `CODE_SYMBOL`, `DECISION`) + `ProjectDecisionStore` are mature. However, `KnowledgeGraphCodingBridge` is never invoked by `AutonomousCodingEngineer` or `ToolOrchestrator`, and `ProjectManager.generateArchitectureMap()` still references stale `src/backend/*` & `src/components/*` paths. |

---

## 2. Relevant Modules, File Paths & Responsibilities

### 2.1 Desktop Execution & Repository Primitives (`desktop_agent/` & `backend/tasks/`)
- [desktop_agent/main.py](file:///d:/SORA%20AI/Sora%20AI/desktop_agent/main.py): FastAPI server (`127.0.0.1:8765`) authenticating requests with Bearer token (`verify_agent_token`) and dispatching `POST /execute` to registered handlers.
- [desktop_agent/registry.py](file:///d:/SORA%20AI/Sora%20AI/desktop_agent/registry.py): Central `TOOLS` registry and `DESKTOP_TOOL_NAMES` list synchronized with `backend/tasks/TaskManager.ts`.
- [desktop_agent/tools_files.py](file:///d:/SORA%20AI/Sora%20AI/desktop_agent/tools_files.py): `createFile`, `modifyFile` (`overwrite`/`append`/`replace`), `readFile` (`max_chars=8000` truncation), `renameFile`, `deleteFile` (Recycle Bin via `send2trash` unless `permanent=true`), `moveFile`, `openFolder`, `openFile`, `listFiles`, `searchFiles`. Enforces `_ensure_safe()` (blocks UNC paths, `..`, drive roots, Windows/Program Files, `.ssh`/`.env`/`secrets.json`/browser profiles, and enforces `SAFE_ROOTS`).
- [desktop_agent/tools_coding.py](file:///d:/SORA%20AI/Sora%20AI/desktop_agent/tools_coding.py): `createPythonFile`, `writeCodeFile` (31 language extensions in `LANG_EXT`), `createProjectFolder`, `runPythonScript` (30s timeout, `cwd=p.parent`), `runShellCommand` (allowlisted prefixes + blocklists, PowerShell/cmd, 30s timeout).
- [desktop_agent/tools_applications.py](file:///d:/SORA%20AI/Sora%20AI/desktop_agent/tools_applications.py): `openApplication`, `openInVsCode` (`-n` new window flag supported), `closeApplication`.
- [backend/tasks/TaskManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/tasks/TaskManager.ts): Node-to-Python HTTP bridge (`callDesktopAgent`, 25s `DESKTOP_AGENT_TIMEOUT`, `spawnDesktopAgent`, `abortAllDesktopExecutions`). Note mismatch: Python tools allow 30s timeout while `DESKTOP_AGENT_TIMEOUT` in Node is 25s.

### 2.2 Project Intelligence (`backend/projects/`)
- [backend/projects/ProjectScanner.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ProjectScanner.ts): Bounded workspace walker (`maxDepth=5`, `maxFiles=500` default, `600` from `ProjectManager`) skipping `DEFAULT_IGNORE_DIRS` (`node_modules`, `.git`, `dist`, `build`, `.venv`, etc.) and enforcing `assertWithinWorkspace`.
- [backend/projects/ProjectSearch.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ProjectSearch.ts): Literal/regex workspace code search with extension filters, `maxFileSize=500KB`, `maxResults=25`, skipping `BINARY_EXTENSIONS` and returning `{ file, line, column, content, snippet }`.
- [backend/projects/ProjectDetector.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ProjectDetector.ts): Parses `package.json`, `requirements.txt`, `Cargo.toml`, `go.mod` and detects ecosystems/frameworks (`React`, `Vite`, `Express`, `Electron`, `FastAPI`, etc.).
- [backend/projects/ProjectGit.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ProjectGit.ts): Safe read-only `execFile("git", ...)` wrapper (5s timeout, 512KB buffer, 1s cache) for `branch`, `status --porcelain`, `log -n 5`, `diff --stat`.
- [backend/projects/ProjectManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ProjectManager.ts): Orchestrates `analyzeProject`, `searchCode`, `getGitStatus`, task CRUD, `lastSession`, and `getProjectContextCard`. *(Bug: `generateArchitectureMap()` at `L280-L332` still checks legacy `src/components`, `src/backend/*`, `src/main.tsx` paths rather than `frontend/` and `backend/`.)*
- [backend/projects/ProjectDecisionStore.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ProjectDecisionStore.ts): Atomic BOM-safe serialized JSON persistence (`data/project_decisions.json`) with immutable confirmed decisions and strict `projectId` ownership checks.

### 2.3 Autonomous Coding & Multi-Agent Modules (`backend/coding/`, `backend/multiagent/`)
- [backend/coding/AutonomousCodingEngineer.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/AutonomousCodingEngineer.ts): Phase 23 workflow (`Phase A–J`), wired only to `/api/coding/*` in `HttpGateway.ts`. Creates `ChangeSet`s, runs mock investigation/patch/critic/execution/verification, and returns `AWAITING_USER_APPROVAL` (`"Ye changes apply kar doon?"`) or `COMPLETED`.
- [backend/coding/ChangeSetManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/ChangeSetManager.ts): Real cryptographic token & scope manager: SHA-256 `patchHash`, 32-byte `approvalToken` (`timingSafeEqual`, 10m TTL, single-use `tokenConsumed`), `validateScope` (scope-drift check), `isProtectedPath` (`.env`, `.git/`, `id_rsa`, `credentials`, `private_key`, `node_modules`, `secrets.*`), and `prepareRollbackProposal`.
- [backend/coding/ProjectSubsystemDetector.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/ProjectSubsystemDetector.ts): Regex-based goal classifier returning hardcoded file paths (`src/auth.ts`, `src/backend/db.ts`, `src/backend/__tests__/phase23_autonomous_coding_engineer.test.ts`); does not inspect the real filesystem.
- [backend/coding/EvidenceCollector.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/EvidenceCollector.ts): Separates `OBSERVED_FACT` vs `INFERENCE` vs `RESEARCH_FINDING` structurally, but synthesizes mock code snippets (`jwt.verify(...)`) from regexes and accepts `mockCompilerError`/`mockLogOutput`/`mockTestFailure`.
- [backend/multiagent/MultiAgentBrainCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/MultiAgentBrainCoordinator.ts): Coordinates `AgentRouter`, `PlannerAgent`, `ResearcherAgent`, `CoderAgent`, `CriticAgent`, `ExecutorAgent`, `VerifierAgent`, `MultiAgentCriticLoop`, and `MultiAgentSecurityGate`.
- [backend/multiagent/agents/CoderAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/CoderAgent.ts): Hardcoded 3-branch patch generator (no file reading or LLM synthesis).
- [backend/multiagent/agents/ExecutorAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/ExecutorAgent.ts): Checks `EmergencyStopCoordinator` and `SecurityPolicyEngine.getMode() === "LOCKDOWN"`, then runs `_mockExecutor` or returns a no-op `{ ok: true, exitCode: 0 }` success without invoking `ToolOrchestrator` or `desktop_agent`.
- [backend/multiagent/agents/CriticAgent.ts](file:///d:/SORA AI/Sora AI/backend/multiagent/agents/CriticAgent.ts): Checks goal string for catastrophic commands, checks `plan.subtasks` for a `verifier` step and `requiresUserApproval`, and checks `proposedPatch` presence.
- [backend/multiagent/agents/VerifierAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/VerifierAgent.ts): Delegates execution result verification to `intelligenceActionVerifier.verifyShellCommand()` and flags partial failures on `stderr` / `"warning:"` / `"skipped"`.

### 2.4 Orchestration, Planning, Recovery & Verification (`backend/tools/`, `backend/orchestrator/`, `backend/planner/`, `backend/intelligence/`, `backend/recovery/`)
- [backend/ai/GeminiSessionFactory.ts](file:///d:/SORA%20AI/Sora%20AI/backend/ai/GeminiSessionFactory.ts): Declares `LIVE_TOOLS` (`L817-L3165`: **129 declarations, 129 unique tools**) and injects system instructions.
- [backend/tools/ToolOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts): Canonical live tool dispatcher enforcing `EmergencyStopCoordinator`, `LlmToolRateLimiter`, `SecurityPolicyEngine`, `OutputDataFirewall` (`guardedSession`), `IntentResolver`, `DesktopSecurityGate`, `MODIFYING_TOOLS` boundary/checkpoint checks, and emitting `code_change` WebSocket events (`L2247-L2266`).
- [backend/orchestrator/IntentCapabilityOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/orchestrator/IntentCapabilityOrchestrator.ts): Includes `inspectCodeFile()` (`L928-L1024`) and 6-step `runDesktopCodeWorkflow()` / `confirmCodeWorkflowModification()` (`L1035-L1424`), fenced with `ContentSanitizer`.
- [backend/planner/PlannerCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerCoordinator.ts), [TaskPlanner.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskPlanner.ts), [StepExecutor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/StepExecutor.ts), [CheckpointManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/CheckpointManager.ts), [CompletionVerifier.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/CompletionVerifier.ts): Persistent DAG planner with cryptographic SHA-256 arg-bound checkpoints and restart safety; `TaskPlanner` generates placeholder modify/test steps.
- [backend/intelligence/ActionVerifier.ts](file:///d:/SORA%20AI/Sora%20AI/backend/intelligence/ActionVerifier.ts): `verifyShellCommand`, `verifyTestExecution`, `verifyCapabilityResult`.
- [backend/recovery/SelfCorrectionCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/SelfCorrectionCoordinator.ts), [FailureClassifier.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/FailureClassifier.ts), [FailureAnalysisEngine.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/FailureAnalysisEngine.ts): Deterministic classification (`BUILD_ERROR`, `TEST_FAILURE`, `DEPENDENCY_ERROR`, `NOT_FOUND`, `PERMISSION_DENIED`, `TIMEOUT`, `SECURITY_BOUNDARY_PROTECTED`), recurrence tracking (`>= 3`), risk gating, and recovery verification.

### 2.5 Documentation, Research, Multimodal & Proactive Monitors (`backend/knowledge/`, `backend/research/`, `backend/multimodal/`, `backend/companion/`)
- [backend/knowledge/DocumentationRetriever.ts](file:///d:/SORA%20AI/Sora%20AI/backend/knowledge/DocumentationRetriever.ts): 11 official doc hubs (`react.dev`, `nextjs.org`, `nodejs.org`, `typescriptlang.org`, `docs.python.org`, `vite.dev`, `expressjs.com`, `tailwindcss.com`, `fastapi.tiangolo.com`, `developer.mozilla.org`, `vuejs.org`), strict hostname verification, SSRF-guarded fetch.
- [backend/research/ProjectResearchBridge.ts](file:///d:/SORA%20AI/Sora%20AI/backend/research/ProjectResearchBridge.ts) & [DocumentationComparator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/research/DocumentationComparator.ts): Reads up to 20 workspace files (`MAX_FILE_SIZE=50KB`) and matches extracted doc claims against project files via keyword overlap.
- [backend/multimodal/CodeScreenshotAnalyzer.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multimodal/CodeScreenshotAnalyzer.ts): OCR-based visual code/error extractor (TS2322/TS2304/TS2345/`ModuleNotFoundError`), marks `isUntrusted: true`.
- [backend/companion/ProjectMonitor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/ProjectMonitor.ts), [GitMonitor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/GitMonitor.ts), [DeploymentMonitor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/DeploymentMonitor.ts): Background read-only monitors (`dist/` artifact probe, `ProjectGit` diff/branch watch, SSRF-guarded localhost/approved URL health probe).

### 2.6 Security, Memory, Knowledge Graph & UI (`backend/security/`, `backend/remote/`, `backend/memory/`, `backend/gateway/`, `electron/`, `frontend/`)
- [backend/remote/EmergencyStopCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/remote/EmergencyStopCoordinator.ts): Persistent global killswitch halting planner, companion monitors, desktop executions, screen capture, and study sessions.
- [backend/security/SecurityPolicyEngine.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/SecurityPolicyEngine.ts), [SecurityRiskEngine.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/SecurityRiskEngine.ts), [ToolExecutionFirewall.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/ToolExecutionFirewall.ts), [PermissionManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/PermissionManager.ts), [OutputDataFirewall.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/OutputDataFirewall.ts), [ContentSanitizer.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/ContentSanitizer.ts): Core RBAC, 4-tier risk scoring, DLP redaction, SSRF/DNS-rebinding defense, workspace boundary checks, and prompt-injection fencing.
- [backend/security/separation/SecuritySeparationCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/separation/SecuritySeparationCoordinator.ts): Phase 26 trust-boundary separation (`AIActionProposal` → `SecurityDecision` → `SecurityExecutionAdapter`). Currently standalone (tested, not wired into `ToolOrchestrator` or `AutonomousCodingEngineer`).
- [backend/knowledge/KnowledgeGraphCodingBridge.ts](file:///d:/SORA%20AI/Sora%20AI/backend/knowledge/KnowledgeGraphCodingBridge.ts) *(re-exported by `backend/coding/KnowledgeGraphCodingBridge.ts`)*: Ingests `PROJECT`, `ISSUE`, `CODE_FILE`, `DECISION` (ChangeSet) nodes and `HAS_ISSUE` / `AFFECTS` / `FIXED_BY` / `VERIFIED_BY` edges; enforces verified-only `FIXED_BY` invariant and scope isolation.
- [backend/projects/ContextManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ContextManager.ts) & [backend/companion/AdaptiveContextRetriever.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/AdaptiveContextRetriever.ts): Single budgeted system-prompt builder (`buildCompleteSystemInstructions`) injecting `project_knowledge`, `decisions`, `instructions`, and fenced `<<<UNTRUSTED_KNOWLEDGE_GRAPH>>>`.
- [frontend/components/ProjectsDashboard.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/ProjectsDashboard.tsx), [AgentWorkspace.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/AgentWorkspace.tsx), [DecisionConfirmationModal.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/DecisionConfirmationModal.tsx): `ProjectsDashboard` consumes `/api/projects/*`; `DecisionConfirmationModal` handles token-guarded project decision confirmation; `AgentWorkspace` is currently a static hardcoded showcase (`AGENTS` const, no live backend wiring).

---

## 3. Reusable Components & Integration Points

| Existing Component | Location | Reuse Value for Phase 16 | Primary Integration Point |
|---|---|---|---|
| **`ProjectScanner`, `ProjectSearch`, `ProjectDetector`, `ProjectGit`** | `backend/projects/` | **High** — Production-grade bounded file tree, regex/literal grep, manifest/framework detection, read-only git status/diff/log. | Grounded Context Builder & Repo Intelligence Service (replacing `ProjectSubsystemDetector` mocks). |
| **`ChangeSetManager`** | `backend/coding/ChangeSetManager.ts` | **High** — Cryptographic SHA-256 `patchHash`, 32-byte single-use `approvalToken`, `timingSafeEqual`, scope-drift & protected-path enforcement. | Canonical Patch/ChangeSet lifecycle (once upgraded with real disk snapshots, unified diff parsing, and atomic rollback). |
| **`ToolOrchestrator` + `TaskManager` (`callDesktopAgent`)** | `backend/tools/`, `backend/tasks/` | **High** — Single authorized bridge for `LIVE_TOOLS` with `LlmToolRateLimiter`, `OutputDataFirewall`, and `code_change` WebSocket telemetry. | Real execution backend for `ExecutorAgent` and `AutonomousCodingEngineer` (instead of no-op mocks). |
| **`SecurityPolicyEngine` + `ToolExecutionFirewall` + `EmergencyStopCoordinator`** | `backend/security/`, `backend/remote/` | **High** — Deterministic RBAC, DLP, SSRF, prompt-injection defanging, and persistent killswitch. | Mandatory pre-execution and post-execution gate for all coding, shell, test, and patch tools. |
| **`CheckpointManager` + `DecisionConfirmationModal`** | `backend/planner/`, `frontend/components/` | **High** — Out-of-band human confirmation UX & arg-hash-bound single-use checkpoints. | Unified human approval flow for `ChangeSet` / high-risk coding plans (eliminating bare `"yes"` strings). |
| **`FailureClassifier` + `FailureAnalysisEngine` + `SelfCorrectionCoordinator`** | `backend/recovery/` | **High** — Deterministic classification of `BUILD_ERROR`, `TEST_FAILURE`, `DEPENDENCY_ERROR`, recurrence escalation (`>= 3`), and recovery budgets. | Closed-loop Fix → Test → Diagnose → Retry engine (`bounded retries`). |
| **`IntelligenceActionVerifier`** | `backend/intelligence/ActionVerifier.ts` | **Medium-High** — Exit-code & output-snippet verification (`verifyShellCommand`, `verifyTestExecution`). | Evidence verifier for real `tsc`, `vitest`, `pytest`, and lint runs. |
| **`DocumentationRetriever` + `ProjectResearchBridge` + `ContentSanitizer`** | `backend/knowledge/`, `backend/research/`, `backend/security/` | **High** — SSRF-safe official docs + `<<<UNTRUSTED_WEB_DATA>>>` fencing. | Grounded library/API lookup during coding & debugging without prompt injection. |
| **`GoverningMemoryGate` + `ProjectDecisionStore` + `KnowledgeGraphCodingBridge`** | `backend/companion/`, `backend/projects/`, `backend/knowledge/` | **High** — Persistent architectural decisions, coding-issue/fix provenance graph, and `project_knowledge` retrieval. | Automatic ingestion of verified fixes (`ISSUE → FIXED_BY → ChangeSet`) and architectural decisions post-verification. |

---

## 4. Missing Capabilities, Duplicates & Architectural Gaps

### 4.1 Critical Functional Gaps for Advanced Coding Intelligence
1. **No Real Patch / Unified Diff Engine:** `desktop_agent/tools_files.py` (`modifyFile`) only supports `overwrite`, `append`, or global `existing.replace(target, replacement)` (replaces **all** occurrences, fails on multi-hunk edits, no line numbers, no dry-run diff preview). Neither Node nor Python can apply/validate unified diffs (`---`/`+++`/`@@`) or perform atomic multi-file transactions with real pre-edit disk backups.
2. **No Line-Range File Reader or Content Grep in `desktop_agent`:** `readFile` truncates at `max_chars=8000` from byte 0 (`tools_files.py:360-369`), making large files unreadable beyond ~200 lines. `searchFiles` only globs filenames (`tools_files.py:560-602`) and walks `node_modules`/`.git`/`dist`. (Real content search exists only in Node `ProjectSearch.ts`, not wired to `AutonomousCodingEngineer` or `StepExecutor`'s file reader.)
3. **No AST, Symbol Graph, LSP, or Dependency Graph:** No TypeScript Compiler API (`ts.createProgram` / language service), Python `ast` analysis, import/export graph, call-site finder, or circular-dependency detector exists. `IntentCapabilityOrchestrator.inspectCodeFile()` (`L960-L1012`) relies on 4 naive single-line regexes (`: any`, `eval(`, `catch {}`, `var `).
4. **No Real Build, Typecheck, Test-Runner, or Linter Adapter:** `AutonomousCodingEngineer.ts:400,439` hardcodes `["Targeted tests: 1 passed, 0 failed", "Typecheck (tsc): 0 errors"]` and `"TypeScript exit code: 0 (PASSED)"`. `TaskPlanner.ts:200-201` passes invalid `{ script: "echo Test phase placeholder..." }` to `runPythonScript`. `ProjectMonitor.ts:28-38` only checks whether `dist/index.html` or `dist/server.cjs` exists. There is no structured parser for `tsc`, `vitest`, `jest`, `pytest`, `eslint`, or `ruff` diagnostics.
5. **No Persistent Terminal / Background Process Lifecycle:** `runShellCommand` and `runPythonScript` are blocking single-shot calls (30s Python timeout vs 25s Node `DESKTOP_AGENT_TIMEOUT`). There is no process registry, dev-server lifecycle (`start`/`logs`/`stop`), streaming stdout/stderr, or process-tree termination on timeout/Emergency Stop.
6. **Mocked Coding & Multi-Agent Core:**
   - `ProjectSubsystemDetector.ts` fabricates `"src/auth.ts"`, `"src/backend/db.ts"`, `"prisma/schema.prisma"`.
   - `EvidenceCollector.ts` fabricates snippets (`jwt.verify(...)`) from goal keywords.
   - `CoderAgent.ts` returns 3 static template patches.
   - `ExecutorAgent.ts` is a no-op when `_mockExecutor` is unset.
   - `ResearcherAgent.ts` returns canned strings (`phase15_1` finding, confirmed still isolated).
7. **Stale Project Path Assumptions:** `ProjectManager.generateArchitectureMap()` (`L280-L332`) checks `src/components`, `src/backend/*`, `src/main.tsx` which no longer match the current top-level `frontend/`, `backend/` layout.
8. **Static / Unwired UI:** `AgentWorkspace.tsx` renders static mocked `AGENTS` data with no connection to `/api/coding/*`, `/api/multiagent/*`, or diff/test approvals. No diff-viewer or patch-approval modal exists (only `DecisionConfirmationModal` for project decisions and `MemoryApprovalDashboard` for memories).

### 4.2 Architectural Duplication Detected
- **4 Overlapping Planning/Coding Orchestrators:** `ToolOrchestrator` (direct `LIVE_TOOLS` execution), `TaskPlanner`/`PlannerCoordinator` (Phase 5 DAG), `IntentCapabilityOrchestrator.runDesktopCodeWorkflow` (Phase 10+ 6-step code workflow), and `MultiAgentBrainCoordinator` + `AutonomousCodingEngineer` (Phase 22/23).
- **2 Re-exported/Duplicate Bridge Files & Dual Code Inspection:** `backend/coding/KnowledgeGraphCodingBridge.ts` re-exports `backend/knowledge/KnowledgeGraphCodingBridge.ts`; `KnowledgeGraphCodingBridge` is instantiated on `KnowledgeGraphCoordinator.codingBridge`, yet neither `AutonomousCodingEngineer` nor `ToolOrchestrator` calls it.
- **2 Separate ActionVerifiers:** `backend/orchestrator/ActionVerifier.ts` and `backend/intelligence/ActionVerifier.ts` (the latter wraps the former).
- **4 Separate Approval/Confirmation Mechanisms:** `SecurityPolicyEngine` (`sora_conf_` + verbal `"yes"` fallback), `CheckpointManager` (UUID + `argsHash`), `ChangeSetManager` (`cs_tok_` + `patchHash`), and `GoverningMemoryGate` (Tier-2 `ApprovalQueueStore` + `GovernanceProof`).

---

## 5. Security & Execution-Boundary Assessment

### 5.1 Controls Verified Intact (Read-Only Inspection)
- **Emergency Stop (`EmergencyStopCoordinator.ts`):** Persistent (`remote_emergency_stop.json`), checked at `ToolOrchestrator.dispatch` (`L312`), `PlannerCoordinator`, `AutonomousCodingEngineer` (`L72`), `MultiAgentBrainCoordinator` (`L109`), `ExecutorAgent` (`L54`), and `GoverningMemoryGate`; aborts desktop agent executions via `TaskManager.abortAllDesktopExecutions`.
- **Security Lockdown (`SecurityPolicyEngine.ts:680-716`):** Fail-closed in `LOCKDOWN` mode (only `LOCKDOWN_ALLOWLIST` allowed for `admin`/`isLocal`).
- **DLP & Output Firewall (`OutputDataFirewall.ts`, `ToolOrchestrator.ts:563-582`):** `guardedSession` redacts secrets/tokens from all tool outputs before returning to Gemini.
- **SSRF & DNS Rebinding (`NetworkSecurityManager.ts`, `PermissionManager.ts`, `egress_proxy.py`):** Blocks private/CGNAT/loopback/metadata IPs, validates redirect hops, pins sockets for Playwright.
- **Prompt Injection Defense (`ContentSanitizer.ts`, `SecurityPolicyEngine.ts:649-658`):** Fences untrusted web/OCR/KG data and blocks fenced untrusted strings from entering execution args (`command`, `url`, `code`, `CRITICAL_TOOLS`).
- **Electron IPC (`electron/IpcSecurityGate.cjs`):** Enforces window/origin validation, prototype-pollution rejection, and `DesktopSecurityGate` enforcement on privileged IPC.
- **`LIVE_TOOLS` Invariant:** Verified at **129 declarations / 129 unique tool names** (`backend/ai/GeminiSessionFactory.ts:817-3165`).

### 5.2 High-Severity Security & Boundary Findings Requiring Remediation
1. **`runShellCommand` Command Chaining & Unvalidated `cwd` (`desktop_agent/tools_coding.py:228-290`):**
   - Comments state *"command chaining are prohibited"*, yet `BLOCKED_PATTERNS` and `CRADLE_PATTERNS` do **not** block `;`, `&&`, `||`, `|`, backticks, or `$()` subexpressions. Only `tokens[0]` / `cmd_lower.startswith(p)` is checked against `APPROVED_PREFIXES` (`L272-L274`), allowing `git status; <arbitrary_powershell>` or `npm test | ...` to pass the prefix gate.
   - `cwd = args.get("cwd") or os.getcwd()` (`L228`) is passed to `subprocess.run` **without** `_ensure_safe(Path(cwd))` and is not checked by `SecurityPolicyEngine.validateArguments` (`pathKeys` at `L599` omits `"cwd"`).
2. **`SecurityPolicyEngine` Confirmation Bypass When Desktop Gate Is Unlocked (`SecurityPolicyEngine.ts:875-926`):**
   - In `BALANCED` mode (default), once `desktopSecurityGate.isUnlocked()` is true for a local session, **destructive/critical tools** (`deleteFile`, `modifyFile`, `writeCodeFile`, `runPythonScript`, and almost any `runShellCommand` matching `isSafePackageCommand` at `L919-L921`) skip per-action confirmation completely.
   - Even when confirmation is triggered (`L957-L977`), `isLocalOperatorApproval` treats plain strings like `"yes"`, `"ok"`, `"true"`, `"haan"` passed in `args.confirmationToken` as valid approval, and `ToolOrchestrator._handleDesktopTool` (`L2162-L2168`) similarly accepts `"yes"` / `checkpointId.startsWith("sora_conf_")` without verifying signature/consumption!
3. **`HttpGateway.ts` Unauthenticated & Missing-RBAC Routes:**
   - **All `/api/projects/*` routes (`L1821-L1963`)** have **no** `requireAuthenticatedClient`, **no** `requireLocalhost`, **no** `assertWriteRoleAllowed`, and **no** `assertSystemNotHalted`. Furthermore, `POST /api/projects/analyze` passes `req.body.path` to `ProjectManager.analyzeProject(root)`, which runs `assertWithinWorkspace(root, root)` — a self-referential tautology allowing arbitrary directory scanning outside the active workspace.
   - **Most `/api/planner/plans*` routes (`L2348-L2436`)** (`GET`, `execute`, `pause`, `resume`, `checkpoint`) lack `requireAuthenticatedClient` and `assertWriteRoleAllowed`.
   - **`/api/coding/process`, `/api/coding/apply`, `/api/coding/reset` (`L9939-L10047`)** have `requireAuthenticatedClient`, but lack `assertWriteRoleAllowed` and `assertSystemNotHalted`.
   - **`GET /api/coding/changeset` (`L10026-L10037`)** returns the raw `ChangeSet` object including `approvalToken`, allowing an authenticated caller (including `read_only`/`guest` if not role-checked) to read the single-use `approvalToken`.
   - **`AutonomousCodingEngineer.processRequest` (`L87-L120`)** allows conversational `"haan"`/`"yes"` or `changeSetId` without `approvalToken` to pull `this._pendingPlan.approvalToken` directly out of memory, bypassing strict cryptographic token presentation.
4. **Fake Rollback Snapshots (`AutonomousCodingEngineer.ts:228-230`):**
   - `fileBackups: { [targetFile]: "// original snapshot before modification" }` stores a placeholder string instead of reading actual pre-modification file contents or git HEAD state, rendering `prepareRollbackProposal()` non-functional for real disk restoration.
5. **Cross-Layer Path Normalization Gap:** `desktop_agent/tools_files.py` (`get_safe_roots`) and `backend/security/PermissionManager.ts` (`getSafeRoots`) both hardcode `"D:/Daily New Coding Game"` and duplicate root/blocklist logic independently.

---

## 6. Recommended Phase 16 Implementation Architecture

To achieve true **Advanced Coding Intelligence** while **preserving all 129 unique `LIVE_TOOLS`**, existing folder structure, and security invariants (no new database or external service required):

```
┌─────────────────────────────────────────────────────────────────────────┐
│                    PRESENTATION & CONTROL SURFACES                      │
│  Voice/Gemini Live (129 LIVE_TOOLS)  │  Frontend Coding/Diff Panel      │
│  (No new tool count > 129; route     │  (Patch preview, test output,    │
│   multi-step coding via existing     │   cryptographic approval UI)     │
│   analyzeProject/searchProjectCode/  │                                  │
│   planTask/trackProjectTask)         │                                  │
└──────────────────┬───────────────────┴─────────────────┬────────────────┘
                   ▼                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│              UNIFIED CODING INTELLIGENCE COORDINATOR (Phase 16)         │
│  Consolidates AutonomousCodingEngineer + MultiAgent coding flow behind  │
│  a single real-workspace engine (replaces hardcoded stubs):             │
│   1. Grounded Repo Context  ──► ProjectScanner + ProjectSearch +        │
│                                 ProjectDetector + ProjectGit +          │
│                                 AST/Symbol/Dependency Indexer (TS/Py)   │
│   2. Diagnostic & Doc Ground ──► DocumentationRetriever +               │
│                                 ContentSanitizer (UNTRUSTED fencing)    │
│   3. Patch & Diff Planner    ──► Real file reads (line-ranged) +        │
│                                 Structured Multi-File Unified Diff      │
│   4. Bounded Critic Gate     ──► Scope/Protected-Path/Risk/Test check   │
└──────────────────┬──────────────────────────────────────────────────────┘
                   ▼
┌─────────────────────────────────────────────────────────────────────────┐
│         AUTHORITATIVE SECURITY, APPROVAL & SNAPSHOT BOUNDARY            │
│  EmergencyStopCoordinator → SecurityPolicyEngine (RBAC, Lockdown,       │
│  validateArguments incl. cwd & shell-chaining block) →                  │
│  ChangeSetManager (real disk/git snapshot backups + SHA-256 patchHash   │
│  + out-of-band cryptographic approvalToken) → ToolExecutionFirewall     │
└──────────────────┬──────────────────────────────────────────────────────┘
                   ▼
┌─────────────────────────────────────────────────────────────────────────┐
│             REAL EXECUTION & EVIDENCE VERIFICATION LAYER                │
│  • Atomic Patch Applier (hunk-verified unified diff + line-range I/O)   │
│  • Controlled Command/Test Runner (execFile / hardened desktop_agent,   │
│    parsed tsc/vitest/pytest/lint results, exitCode + stdout/stderr)     │
│  • SelfCorrectionCoordinator (FailureClassifier → bounded fix retry)    │
│  • Post-Verification Sync → KnowledgeGraphCodingBridge +                │
│    GoverningMemoryGate + ProjectDecisionStore                           │
└─────────────────────────────────────────────────────────────────────────┘
```

### Key Design Principles for Phase 16
1. **Zero `LIVE_TOOLS` Bloat (Keep Exactly 129):** Do not inflate `LIVE_TOOLS`. Enhance existing tool handlers (`readFile` optional `startLine`/`endLine`, `modifyFile` optional unified-patch/hunk mode, `searchProjectCode` symbol mode) and wire `ToolOrchestrator` / `HttpGateway` to the unified coding engine cleanly.
2. **One Canonical Coding Execution Path:** Deprecate/replace the synthetic branches in `ProjectSubsystemDetector`, `EvidenceCollector`, `CoderAgent`, and `ExecutorAgent` with real workspace reads, real patch generation, real `ToolExecutionFirewall`-guarded execution, and real `IntelligenceActionVerifier` test/build verification.
3. **Strict Trust & Rollback Guarantees:** Every multi-file or high-risk code modification must create a `ChangeSet` with **actual pre-edit file snapshots**, enforce **out-of-band human confirmation** (never self-approved via model `"yes"` strings or leaked over `GET /api/coding/changeset`), and support **deterministic 1-click rollback** from captured snapshots.
4. **Evidence-Only Verification:** Never report `testsPassed: true` or `buildCheckPassed: true` without captured exit code `0` and parsed runner telemetry (`tsc`, `vitest`, `pytest`). Unverified fixes cannot create `FIXED_BY` / `VERIFIED_BY` edges in `KnowledgeGraphCodingBridge`.

---

## 7. Sequential Implementation Roadmap (Phase 16.2 Onwards)

| Phase | Title | Scope & Concrete Deliverables | Dependencies |
|---|---|---|---|
| **Phase 16.2** | **Security & Execution-Boundary Hardening** | • Block shell chaining (`;`, `&&`, `\|\|`, `\|`, backticks, `$()`) & validate `cwd` in `desktop_agent/tools_coding.py` + `SecurityPolicyEngine.validateArguments`.<br>• Add `requireAuthenticatedClient`, `assertWriteRoleAllowed`, `assertSystemNotHalted`, and real workspace-root containment to `/api/projects/*`, `/api/planner/*`, `/api/coding/*`.<br>• Strip `approvalToken` from `GET /api/coding/changeset`, remove in-memory `"haan"`/`"yes"` token bypasses in `AutonomousCodingEngineer` & `SecurityPolicyEngine` for high-risk code/shell ops.<br>• Align Node `DESKTOP_AGENT_TIMEOUT` and Python execution timeouts. | Phase 16.1 |
| **Phase 16.3** | **Real Repository Intelligence, Line-Range I/O & AST/Dependency Indexing** | • Add `startLine`/`endLine` & line-numbered reads to `readFile` and ignored-dir filtering + content grep to `desktop_agent` / `ProjectSearch`.<br>• Fix `ProjectManager.generateArchitectureMap()` paths (`frontend/`, `backend/`).<br>• Build lightweight workspace AST/Symbol & Import-Graph analyzer (TypeScript Compiler API + Python `ast`) replacing regex `inspectCodeFile` and mocked `ProjectSubsystemDetector`. | Phase 16.2 |
| **Phase 16.4** | **Deterministic Diff/Patch Engine & Atomic Snapshot Rollback** | • Implement real unified-diff / search-replace hunk applier with ambiguity & context verification (dry-run preview + line diffs).<br>• Upgrade `ChangeSetManager` to capture real disk file snapshots (plus untracked/new file markers) and implement deterministic `rollbackChangeSet()` execution.<br>• Replace `CoderAgent` & `TaskPlanner` placeholder strings with real grounded patch synthesis. | Phase 16.3 |
| **Phase 16.5** | **Real Build, Test, Lint Execution & Bounded Self-Correction Loop** | • Build structured runner adapters (`tsc --noEmit`, `vitest`, `pytest`, linter) returning structured pass/fail counts, file/line diagnostics, and exit codes.<br>• Wire `ExecutorAgent` to real `ToolExecutionFirewall` + `desktop_agent` / Node runner, and `EvidenceCollector` / `VerifierAgent` to real compiler/test outputs.<br>• Connect `FailureClassifier` + `SelfCorrectionCoordinator` for bounded fix-test-diagnose loops (with cancellation & Emergency Stop hooks). | Phase 16.4 |
| **Phase 16.6** | **Coding Memory, Knowledge Graph & Grounded Docs Integration** | • Wire `AutonomousCodingEngineer` verified outcomes into `KnowledgeGraphCodingBridge` (`ingestInvestigation` + `ingestVerifiedFix`) and governed `GoverningMemoryGate` (`project_knowledge` / `decisions`) + `ProjectDecisionStore`.<br>• Connect `DocumentationRetriever` + `ProjectResearchBridge` + `ContentSanitizer` cleanly for framework/API verification during debugging & refactoring. | Phase 16.5 |
| **Phase 16.7** | **Unified Coding UI, Approval Workflow & End-to-End Acceptance** | • Upgrade `AgentWorkspace.tsx` / `ProjectsDashboard` with live coding session traces, unified diff preview, cryptographic approval controls (reusing `DecisionConfirmationModal` pattern), test/build evidence viewer, and 1-click rollback.<br>• Full integration, security regression, and `129 LIVE_TOOLS` preservation verification suite. | Phase 16.6 |

---

## 8. Evidence-Based Audit Verdict

| Criterion | Status | Evidence Summary |
|---|---|---|
| **Read-Only Audit Compliance** | **PASS** | Zero source/config/`.env`/Git modifications; zero new dependencies/services; all 9 areas inspected directly from source files. |
| **`LIVE_TOOLS` & Core Security Pipeline Integrity** | **PASS** | `GeminiSessionFactory.ts:817-3165` verified at **129 declarations / 129 unique tool names**; `EmergencyStopCoordinator`, `SecurityPolicyEngine`, `ToolExecutionFirewall`, `OutputDataFirewall`, `ContentSanitizer`, and `NetworkSecurityManager` verified intact. |
| **Repository Discovery, Git & Memory/KG Foundations** | **PASS** | `ProjectScanner`, `ProjectSearch`, `ProjectDetector`, `ProjectGit`, `GoverningMemoryGate`, `ProjectDecisionStore`, and `KnowledgeGraphCodingBridge` are real, bounded, and reusable. |
| **Coding Execution, AST/Diff, Verification & Boundary Consistency** | **CONDITIONAL / GAPS FOUND** | `AutonomousCodingEngineer`, `ProjectSubsystemDetector`, `EvidenceCollector`, `CoderAgent`, `ExecutorAgent`, and `TaskPlanner` coding paths rely on mocks/placeholders; `runShellCommand` has chaining/`cwd` gaps; `/api/projects/*`, `/api/planner/*`, and `/api/coding/*` have auth/RBAC/token-exposure gaps. |

### Final Verdict: **CONDITIONAL PASS**
MYRAA possesses a strong foundational security, project-discovery, documentation, and governed-memory architecture on which Advanced Coding Intelligence can be built **without adding new databases or expanding `LIVE_TOOLS`**. However, the existing Phase 22/23 coding layer is currently non-production scaffolding with concrete verification and boundary gaps. Implementation should proceed strictly in sequence from **Phase 16.2 → Phase 16.7**.
