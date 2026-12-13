# Phase 17.5 — Semantic Goal Decomposition & Real DAG Planning Report

**Date:** 2026-12-13  
**Workspace:** `d:\SORA AI\Sora AI`  
**Scope:** Natural-language goal understanding (`GoalParser`), workspace- & capability-grounded dynamic DAG planning with constrained LLM + deterministic fallback (`TaskPlanner` + `PlannerCoordinator`), Phase 16.5 `EngineeringRunner` build/test step alignment (`StepExecutor` + `CapabilityRegistry`), strict DAG/tool/path/capability validation (`TaskOrchestrator.validatePlanGraph`), and Critic revision integration (`PlannerAgent` + `CriticAgent` + `MultiAgentCriticLoop`).  
**Verdict:** **PASS**

---

## 1. Executive Summary

Phase 17.5 upgraded MYRAA from fixed 8-phase linear templates and hardcoded defects into a workspace-grounded, semantically decomposed DAG planner while keeping `TaskOrchestrator` as canonical DAG/lifecycle authority, `ToolOrchestrator` as canonical 129-tool live security boundary, and all Phase 17.2–17.4 protections unchanged:

1. **Intelligent Goal Understanding ([GoalParser.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/GoalParser.ts), [PlannerTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerTypes.ts)):**
   - Added extraction of decomposed `objectives[]`, scoped/read-only `constraints[]`, `priority` (`critical | high | normal | low`), `expectedOutputs[]`, `successCriteria[]`, `requestedRunners[]`, `explicitPythonScriptPath`, `complexity` (`simple | moderate | complex`), and structured `subtasks: GoalSubtaskSpec[]`.
   - Differentiates local codebase lookup (`"Search code for ..."`) from external web research, respects explicit read-only constraints, and avoids unnecessary multi-step boilerplate for simple read-only queries (`"Read package.json"`, `"Search code for TaskOrchestrator"`, `"Run tsc and vitest"`).
2. **Dynamic Grounded DAG Planning & Defect Fixes ([TaskPlanner.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskPlanner.ts), [PlannerCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerCoordinator.ts)):**
   - Removed the broken `runPythonScript` `{ script: "echo Test phase placeholder..." }` test step, the broken `{ scriptPath: "build.py" }` build arg, and the hardcoded `"output.md"` default target path across both `TaskPlanner.ts` and `PlannerCoordinator.ts`.
   - Complex/modifying goals now construct true fan-out/fan-in DAGs (`understand` -> parallel independent `searchProjectCode` + `getProjectGitStatus` + per-file `readFile` + `researchWeb` -> `_checkpoint` join -> `modifyFile` -> `runEngineeringChecks` -> `analyzeProject` verify -> `_report`).
   - Added `TaskPlanner.buildDynamicPlan()` grounded with `ProjectScanner.scan()`, `CapabilityRegistry`, and `engineeringRunner.detectProjectRunners()`, supporting constrained LLM-assisted planning (`llmPlanner` / `@google/genai` JSON schema), bounded Critic revision loops, fail-closed rejection of unknown tools or hallucinated paths, and automatic fallback to grounded deterministic DAGs when LLM planning is unavailable or errors out.
   - Executed `runEngineeringChecks` directly in [StepExecutor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/StepExecutor.ts) using Phase 16.5 `EngineeringRunner.runSuite()` (`shell: false`, workspace boundary validation, `AbortSignal` + `EmergencyStopCoordinator` enforcement).
3. **Strict DAG, Tool & Capability Validation ([TaskOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskOrchestrator.ts), [CapabilityRegistry.ts](file:///d:/SORA%20AI/Sora%20AI/backend/orchestrator/CapabilityRegistry.ts)):**
   - Registered `code.runChecks` (`runEngineeringChecks`), `git.status`, and `phone.workflow` in `CapabilityRegistry` alongside `isKnownCapability()` and `isPlannerToolSupported()`, explicitly excluding self-approval/control meta-tools (`confirmCheckpoint`, `unlockDesktopControl`, `resetEmergencyStop`, etc.).
   - Hardened `TaskOrchestrator.validatePlanGraph()` to reject unknown/unsupported tools, unsupported `requiredCapabilities`, invalid `runEngineeringChecks` runner kinds, legacy broken `runPythonScript` `{ script | scriptPath }` payloads, traversal/unsafe file paths, and unrequested fabricated `output.md` / `build.py` paths.
4. **Critic & Plan Revision Loop ([CriticAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/CriticAgent.ts), [PlannerAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/PlannerAgent.ts), [MultiAgentCriticLoop.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/MultiAgentCriticLoop.ts)):**
   - Upgraded `CriticAgent` (`evaluate` + new `evaluateTaskPlan`) to detect missing verifier/coder/checkpoint steps, dependency cycles/self-deps/missing deps/wrong ordering, protected paths & catastrophic commands, and blank/placeholder verification criteria (`TBD`, `none`, missing `acceptanceCriteria`).
   - Implemented real `revisionFeedback` handling in `PlannerAgent.plan()` to add missing verifier/coder/critique subtasks, repair broken DAG dependencies cleanly (`sanitizeSubtaskDag`), populate verification outcomes, enforce `requiresUserApproval: true`, and increment `revisionCount` cumulatively across bounded revisions in `MultiAgentCriticLoop`, rejecting unresolved plans cleanly after exhausting revision bounds.

---

## 2. Modified & Added Files

### Production Files
| File | Key Changes |
| :--- | :--- |
| [PlannerTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerTypes.ts) | Added `GoalPriority`, `GoalComplexity`, `GoalSubtaskSpec`, semantic `Goal` fields (`objectives`, `constraints`, `priority`, `expectedOutputs`, `successCriteria`, `complexity`, `subtasks`, `requestedRunners`, `explicitPythonScriptPath`), `PlanStep` task contracts (`inputs`, `outputs`, `requiredCapabilities`, `acceptanceCriteria`), and `TaskPlan.planningMetadata`. |
| [GoalParser.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/GoalParser.ts) | Upgraded deterministic NLP into semantic multi-objective, constraint, priority, output/criteria, runner, complexity, and structured subtask decomposition while keeping simple read-only queries concise and distinguishing code search from web research. |
| [CapabilityRegistry.ts](file:///d:/SORA%20AI/Sora%20AI/backend/orchestrator/CapabilityRegistry.ts) | Added `code.runChecks`, `git.status`, `phone.workflow`, `PLANNER_STEP_DISPATCHABLE_TOOLS`, `PLANNER_FORBIDDEN_META_TOOLS`, `isKnownCapability()`, and `isPlannerToolSupported()`. |
| [StepExecutor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/StepExecutor.ts) | Added controlled dispatch for `runEngineeringChecks` calling `engineeringRunner.runSuite()` with workspace checks, `AbortSignal`, and fail-closed error propagation on unverified/failed runs. |
| [TaskOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskOrchestrator.ts) | Hardened `validatePlanGraph()` against unknown/control tools, unsupported capabilities, invalid `runEngineeringChecks` / `runPythonScript` arguments, unsafe/traversal paths, and fabricated `output.md` / `build.py` paths. |
| [TaskPlanner.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskPlanner.ts) | Replaced rigid chains, broken Python test/build placeholders, and hardcoded `output.md`; added fan-out/fan-in DAG synthesis and async `buildDynamicPlan()` grounded in `ProjectScanner` + `EngineeringRunner` + constrained LLM planning + Critic revision + deterministic fallback. |
| [PlannerCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerCoordinator.ts) | Wired `createPlan()` to `taskPlanner.buildDynamicPlan()`, exposed grounding/LLM options, and removed `"output.md"` fallback in ChangeSet attachment. |
| [CriticAgent.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/agents/CriticAgent.ts) | Added DAG cycle/dependency/order checks, protected-path/unsupported-tool checks, placeholder verification-criteria rejection, and `evaluateTaskPlan()` for `TaskPlan` DAG verification. |
| [PlannerAgent.ts](file:///d:/SORA AI/Sora AI/backend/multiagent/agents/PlannerAgent.ts) | Implemented real `revisionFeedback` remediation (`verifier`, `coder`, `critique`, dependency/cycle repair, `expectedOutcome`, `requiresUserApproval`) with acyclic DAG sanitization. |
| [MultiAgentCriticLoop.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/MultiAgentCriticLoop.ts) | Passed cumulative `previousPlan` context + complete feedback (`reasons`, `unsupportedConclusions`, `missingSteps`, `securityConcerns`, `suggestedRevisions`), enforced bounded `maxAgentCalls` pre-spawn, and supported `rejectAfterRevisionLimit`. |

### Test Files Added / Updated
| File | Purpose |
| :--- | :--- |
| [phase17_5_semantic_goal_planning.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/phase17_5_semantic_goal_planning.test.ts) | 6 comprehensive Phase 17.5 verification tests covering semantic goal understanding, simple vs complex DAGs, defect removal (`output.md`, `runPythonScript`), `ProjectScanner` / `EngineeringRunner` grounding, `validatePlanGraph` rejections, constrained LLM + Critic revision + deterministic fallback, `MultiAgentCriticLoop`, `StepExecutor`, project isolation, RBAC, and **129 unique `LIVE_TOOLS`**. |
| [task_recovery_verification.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/task_recovery_verification.test.ts) | Replaced 4 legacy non-existent mock step names (`reportOutcome`, `fetchExternalContext`, `inspectCode`, `reportSummary`) in Scenarios B/C/D and test 2.5 with canonical supported tools (`_report`, `researchWeb`, `searchProjectCode`) to align with strict `validatePlanGraph()` tool enforcement without relaxing any security assertions. |

---

## 3. Sample Goal-to-DAG & Critic Revision Evidence

1. **Simple Read-Only Goals (Zero Unnecessary Boilerplate):**
   - `"Read package.json"` -> `complexity: "simple"`, **1 step**: `inspect: readFile({ path: "package.json" })`.
   - `"Search code for TaskOrchestrator"` -> `complexity: "simple"`, **1 step**: `inspect: searchProjectCode({ query: "TaskOrchestrator", maxResults: 15 })`.
   - `"Run tsc and vitest"` -> `complexity: "simple"`, **1 step**: `test: runEngineeringChecks({ checks: ["tsc", "vitest"] })`.
2. **Complex Multi-File Goal-to-DAG (`"Inspect auth.ts and session.ts, then fix expiry bug and run vitest and tsc"`):**
   - `understand` (`analyzeProject`) -> root step (`dependsOn: []`).
   - **Parallel fan-out** (`dependsOn: [understand.id]`): `searchProjectCode`, `getProjectGitStatus`, `readFile(auth.ts)`, `readFile(session.ts)`, `researchWeb`.
   - **Fan-in gate:** `_checkpoint` (`dependsOn: [search, git, read_auth, read_session, research]`).
   - **Sequential modifying -> test -> verify -> report:** `modifyFile` (`dependsOn: [_checkpoint]`, `isDestructive: true`, `maxRetries: 0`) -> `runEngineeringChecks({ checks: ["vitest", "tsc"], targetFiles: ["auth.ts", "session.ts"] })` -> `analyzeProject` (`verify`) -> `_report`.
3. **Constrained LLM + Critic Revision Convergence:**
   - Verified in `phase17_5_semantic_goal_planning.test.ts` Test 4: an initial LLM candidate omitting `_checkpoint` and `runEngineeringChecks` before `modifyFile` fails `criticAgent.evaluateTaskPlan()` (`NEEDS_REVISION`), feeds explicit `revisionFeedback` back into Cycle 1, converges cleanly to `APPROVED` (`criticRevisions: 1`), rejects hallucinated workspace paths (`FABRICATED_FILE_PATH`), and falls back to `mode: "deterministic_fallback"` when the LLM throws `LLM API temporarily unavailable`.
   - Verified in Test 5: `CriticAgent.evaluate()` catches dependency cycles (`t1 <-> t2`), wrong ordering, missing verifier, missing `requiresUserApproval`, and blank/`TBD` `expectedOutcome`; `PlannerAgent.plan()` consumes that `revisionFeedback` to produce an acyclic `APPROVED` plan; and `MultiAgentCriticLoop` halts with `status: "REJECTED"` (`isApproved: false`) when a perpetual flaw hits `maxRevisionCycles`.

---

## 4. Final Verification Counts (Observed After All Edits)

### TypeScript & Production Build
- `npm run lint` (`tsc --noEmit`): **PASSED** (exit code `0`, 0 errors)
- `npm run build` (`vite build && esbuild backend/server.ts --bundle --platform=node --format=cjs --external:vite --outfile=dist/server.cjs`): **PASSED** (exit code `0`, Vite built in `7.99s`, `dist/server.cjs` `17.2mb` in `1505ms`)

### Vitest Suites (`--fileParallelism=false`) — `21` Files Passed, `481` Tests Passed, `0` Failed (`153.27s`)
- `tests/unit/phase17_5_semantic_goal_planning.test.ts` — **6 passed** (`897ms`)
- `tests/unit/phase17_4_durable_checkpoint_restart_recovery.test.ts` — **9 passed** (`1108ms`)
- `tests/unit/phase17_3_execution_unification_cancellation.test.ts` — **9 passed** (`6467ms`)
- `tests/unit/phase17_2_security_approval_hardening.test.ts` — **12 passed** (`798ms`)
- `tests/unit/planner.test.ts` — **93 passed** (`3509ms`)
- `tests/unit/task_orchestrator.test.ts` — **36 passed** (`922ms`)
- `tests/unit/task_recovery_verification.test.ts` — **40 passed** (`282ms`)
- `tests/unit/phase16_4_patch_engine_rollback.test.ts` — **6 passed** (`807ms`)
- `tests/unit/phase16_5_engineering_verification.test.ts` — **6 passed** (`25893ms`)
- `tests/unit/phase16_2_security_hardening.test.ts` — **15 passed** (`3819ms`)
- `tests/unit/stage10_1_10_2_security_remediation.test.ts` — **19 passed** (`1472ms`)
- `tests/integration/code_modification_permission_verification.test.ts` — **15 passed** (`163ms`)
- `tests/integration/phase12_2_security_remediation.test.ts` — **14 passed** (`9807ms`)
- `tests/integration/phase12_4_api_recovery_security_closure.test.ts` — **8 passed** (`1028ms`)
- `tests/integration/phase22_multi_agent_brain.test.ts` — **31 passed** (`5226ms`)
- `tests/integration/phase23_autonomous_coding_engineer.test.ts` — **34 passed** (`16951ms`)
- `tests/integration/phase25_self_correction.test.ts` — **56 passed** (`742ms`)
- `tests/integration/mobile_workflow.test.ts` — **30 passed** (`10077ms`)
- `tests/integration/stage8_security_boundary_audit.test.ts` — **18 passed** (`145ms`)
- `tests/fix/fix14_llm_tool_rate_limit_security.test.ts` — **11 passed** (`7860ms`)
- `tests/fix/fix07_coding_approval_security.test.ts` — **13 passed** (`5046ms`)

### Python Desktop-Agent & Process-Cancellation Suites (`PYTHONPATH=.`) — `5` Files Passed, `34` Tests Passed, `0` Failed (`8.42s`)
- `tests/fix/test_fix01_desktop_security.py` — **10 passed**
- `tests/fix/test_fix04_filesystem_security.py` — **9 passed**
- `tests/fix/test_phase16_2_shell_security.py` — **6 passed**
- `tests/fix/test_phase15_3_playwright_dom_extract.py` — **6 passed**
- `tests/fix/test_phase17_3_process_cancellation.py` — **3 passed**

---

## 5. Limitations & Scope Notes

1. **Injected LLM Planner Testing vs Live Gemini API Calls:** Constrained LLM planning and Critic revision loops in `phase17_5_semantic_goal_planning.test.ts` were verified deterministically offline via injected `llmPlanner` handlers rather than calling a live Gemini endpoint (the internal `_callGeminiStructuredPlanner` method requires `GEMINI_API_KEY` and automatically falls back to grounded deterministic planning when unavailable).
2. **Legacy Fixture Adjustment:** Four legacy mock tool strings in `tests/unit/task_recovery_verification.test.ts` (`reportOutcome`, `fetchExternalContext`, `inspectCode`, `reportSummary`) were updated to canonical registered tools (`_report`, `researchWeb`, `searchProjectCode`) because `TaskOrchestrator.validatePlanGraph()` now enforces registered tool allowlisting fail-closed. (`deployService` in test `1.7` remains untouched because `1.7` exercises `recoverPlan()` rather than `validatePlanGraph()`.)
3. **Sequential Execution Engine Until Phase 17.6:** Although Phase 17.5 now produces accurate branching fan-out/fan-in `dependsOn` graphs distinguishing independent inspection steps from sequential checkpoints/modifications, `PlannerCoordinator.executePlan()` still executes one ready step per tick; bounded parallel wave scheduling and `ExecutionBudget` belong to Phase 17.6 (not started).
4. **Targeted Verification Scope:** Verification covered `21` targeted Vitest suites (`481` tests) and `5` targeted Python suites (`34` tests); unrelated UI suites were not executed.

---

## 6. Final Verdict

**PASS** — Semantic goal decomposition (`GoalParser`), workspace-grounded dynamic DAG planning with constrained LLM + Critic revision + deterministic fallback (`TaskPlanner`, `PlannerCoordinator`), Phase 16.5 `EngineeringRunner` step execution (`StepExecutor`, `CapabilityRegistry`), strict DAG/tool/path validation (`TaskOrchestrator`), and Critic-driven plan revision (`PlannerAgent`, `CriticAgent`, `MultiAgentCriticLoop`) are implemented and verified across clean `tsc`, production build, Vitest (`481/481`), and Python pytest (`34/34`), preserving **129 unique `LIVE_TOOLS`** and all Phase 17.2–17.4 security/checkpoint/cancellation protections. Phase 17.6 has not been started.
