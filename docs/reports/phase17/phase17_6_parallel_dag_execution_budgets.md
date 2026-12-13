# Phase 17.6 — Bounded Parallel DAG Scheduling & Execution Budgets Report

**Date:** 2026-12-13  
**Workspace:** `d:\SORA AI\Sora AI`  
**Scope:** Bounded parallel wave scheduling (`TaskOrchestrator.getReadyStepWave()` + `PlannerCoordinator.executePlan()`), per-plan configurable `ExecutionBudget` (`maxSteps`, `maxToolCalls`, `maxWallClockMs`, `maxRetriesPerPlan`, `maxParallelSteps`, verified-only `maxCostTokens`), multi-step parallel abort/pause/cancel/Emergency Stop propagation, partial wave failure reconciliation, post-recovery budget enforcement, and preservation of **129 unique `LIVE_TOOLS`** + Phase 17.2–17.5 invariants.  
**Verdict:** **PASS**

---

## 1. Executive Summary

Phase 17.6 upgraded MYRAA's canonical `TaskOrchestrator` + `PlannerCoordinator` + `StepExecutor` execution engine from strict single-step loops to bounded parallel DAG wave scheduling and per-plan resource governance:

1. **Bounded Parallel Read-Only DAG Execution ([TaskOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskOrchestrator.ts), [PlannerCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerCoordinator.ts)):**
   - Added `TaskOrchestrator.getReadyStepWave()` selecting ready `pending` steps whose dependencies satisfy `isStepDependencySatisfied()`, ranking by priority (`critical > high > normal > low`), downstream unblock count, and deterministic topological index.
   - Only read-only safe tools (`READ_ONLY_PARALLELIZABLE_TOOLS` verified by `isStepParallelSafe()`, with `!isDestructive`, `!checkpointRequired`, and non-modifying phase) run concurrently via `Promise.allSettled()`, strictly capped at `min(maxParallelSteps, remainingSteps, remainingToolCalls, MAX_PARALLEL_STEPS_LIMIT=5)`.
   - Modifying, destructive, checkpoint-dependent (`_checkpoint`), process/build (`runEngineeringChecks`, `runPythonScript`, `runShellCommand`), stateful, and `_report` steps execute behind strict single-step serialization barriers (`mode: "serialized"`, `wave.length === 1`).
2. **Configurable `ExecutionBudget` & Honest Telemetry ([PlannerTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerTypes.ts), [StepExecutor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/StepExecutor.ts)):**
   - Added `ExecutionBudget`, `ExecutionBudgetUsage`, and `DEFAULT_EXECUTION_BUDGET` (`maxSteps: 50`, `maxToolCalls: 120`, `maxWallClockMs: 180_000`, `maxRetriesPerPlan: 12`, `maxParallelSteps: 3`, optional `maxCostTokens`).
   - Enforced budgets **before dispatch** (`createPlan` / `executePlan` pre-check), **during wave selection and parallel retries** (atomic synchronous `consumeToolCallSlot()` / `consumeRetrySlot()` callbacks + per-run `wallClockTimer` AbortController + `StepExecutor` `deadlineMs`), and **after recovery** (`TaskOrchestrator.recoverPlan()`).
   - Missing LLM token telemetry is never coerced to `0`: `budgetUsage.costTokens` remains `undefined` and `costTelemetryStatus` reports `"UNVERIFIED"`. When verified usage telemetry is present (`extractVerifiedTokenUsage()`), `costTelemetryStatus` switches to `"VERIFIED"` and `maxCostTokens` fails closed on overshoot.
3. **Concurrency, Atomic Versioning & Partial Failure Integrity:**
   - Fixed wave-checkpoint version drift by capturing `diskVerAfterWave = postWaveDisk.version` before `createCheckpoint()` increments `plan.version` in memory, preserving atomic `PlanStore.savePlanAtomic(plan, expectedVersion)` optimistic locking across parallel waves.
   - Tracked `plan.activeStepIds` alongside `activeStepId`, reconciled **all** concurrent `in_progress` wave steps cleanly in `cancelTask()`, `pausePlan()`, and `emergencyStop()`, guarded against late wave results overwriting `"cancelled"` / `"paused"` / `"recovery_required"` state, and preserved completed sibling steps on partial wave failures while blocking downstream steps.

---

## 2. Modified & Added Files

### Production Files
| File | Key Changes |
| :--- | :--- |
| [PlannerTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerTypes.ts) | Added `ExecutionBudget`, `ExecutionBudgetUsage`, `DEFAULT_EXECUTION_BUDGET`, `MAX_PARALLEL_STEPS_LIMIT`, `PlanStep.priority`, `StepExecutionResult.attemptsMade` / `retriesMade` / `tokenUsage`, and `TaskPlan.activeStepIds` / `budget` / `budgetUsage`. |
| [TaskOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/TaskOrchestrator.ts) | Added `READ_ONLY_PARALLELIZABLE_TOOLS`, `isStepParallelSafe()`, `normalizeExecutionBudget()`, `initExecutionBudgetUsage()`, `evaluateBudgetState()`, `getReadyStepWave()`, multi-step `cancelTask()` reconciliation (`_markInterruptedStepsOnCancel`), `"failed"` transition support from `created`/`paused`, and post-recovery budget enforcement in `recoverPlan()`. |
| [StepExecutor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/StepExecutor.ts) | Added `extractVerifiedTokenUsage()`, `deadlineMs`, `maxRetriesOverride`, `consumeToolCallSlot`, and `consumeRetrySlot` enforcement; reports exact `attemptsMade`, `retriesMade`, and optional verified `tokenUsage`. |
| [PlannerCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerCoordinator.ts) | Replaced single-step loop in `executePlan()` with bounded parallel wave execution (`Promise.allSettled`), per-run wall-clock timeout AbortController cleanup, `diskVerAfterWave` atomic save ordering, partial wave reconciliation, `_reconcileInterruptedStepsOnPause()`, and `_failPlanDueToBudget()`. |
| [HttpGateway.ts](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts) | Forwarded optional object `budget` on `POST /api/planner/plan` (clamped server-side via `normalizeExecutionBudget`) and exposed `budget` + `budgetUsage` on `/plan` and `/execute` responses. |

### Test File Added
| File | Purpose |
| :--- | :--- |
| [phase17_6_parallel_dag_execution_budgets.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/phase17_6_parallel_dag_execution_budgets.test.ts) | 5 integration/unit verification tests proving actual concurrent read-only wave execution overlap, `maxParallelSteps` enforcement, modifying/stateful serialization, scheduling priority, all 6 `ExecutionBudget` limits (`UNVERIFIED` vs `VERIFIED` cost telemetry), partial wave failure reconciliation, mid-wave cancellation/Emergency Stop abort & non-overwrite, recovery budget enforcement, HTTP isolation, and **129 unique `LIVE_TOOLS`**. |

---

## 3. Concurrent Execution Waves & Budget Verification Evidence

1. **Actual Concurrent Read-Only Wave Execution (`phase17_6_parallel_dag_execution_budgets.test.ts` Test 1):**
   - Ran a 6-step diamond DAG (`s_root -> [s_b1, s_b2, s_b3, s_b4] -> s_report`) with `budget.maxParallelSteps = 2` against real `StepExecutor.executeStep()` calls and live `inFlight` instrumentation at underlying tool handlers (`55ms` async work per branch).
   - Observed scheduler logs:
     - `Scheduling parallel read-only wave (2 steps, maxParallel=2): [searchProjectCode, getProjectGitStatus]`
     - `Scheduling parallel read-only wave (2 steps, maxParallel=2): [researchWeb, searchProjectCode]`
   - Observed `peakInFlight === 2`, `budgetUsage.maxObservedConcurrency === 2`, genuine timestamp overlap (`max(start) < min(end)`) inside waves, and `s_report.startedAt` strictly after all 4 upstream branches finished.
2. **Serialization & Priority Barriers (Test 2):**
   - Verified two ready `modifyFile` steps schedule with `mode: "serialized"`, `wave.length === 1`, keeping destructive/approval-dependent/engineering-runner operations isolated; verified `critical > high > low` & bottleneck fan-out ordering within bounded waves.
3. **ExecutionBudget Enforcement & Cost Telemetry Honesty (Tests 3 & 5):**
   - `maxSteps: 0`: failed pre-dispatch (`BUDGET_EXHAUSTED: maxSteps limit reached (0/0)`) with `0` steps executed.
   - `maxSteps: 2` + `maxCostTokens: 1000` (without token telemetry): halted at `stepsStarted === 2`, reporting `costTelemetryStatus: "UNVERIFIED"` and `costTokens: undefined` (never `0`).
   - `maxRetriesPerPlan: 1` + `maxToolCalls: 2`: capped a `maxRetries: 3` transient failing step to exactly 2 tool attempts (`1` initial + `1` retry).
   - `maxWallClockMs: 80`: aborted both concurrent tasks via `AbortSignal` (`sawAbortCount === 2`) and transitioned cleanly to `"failed"`.
   - `maxCostTokens: 500` with verified `{ tokenUsage: { totalTokens: 600 } }`: reported `costTelemetryStatus: "VERIFIED"`, `costTokens: 600`, blocked downstream step `tok-2`, and failed closed.
   - Post-recovery (`recoverPlan`): reconciled plan whose persisted `toolCalls >= maxToolCalls` transitioned directly to `"failed"` (`exhausted: true`).
4. **Partial Wave Failure, Mid-Wave Cancel & Emergency Stop (Test 4):**
   - Parallel wave `[pw-1 (ok), pw-2 (Access denied)] -> pw-down`: recorded `pw-1: completed`, `pw-2: failed`, `pw-down: pending`, plan `"failed"`.
   - Mid-wave `cancelPlan()` & `emergencyStopCoordinator.trigger()` aborted every in-flight wave `AbortSignal`, prevented late promise resolutions from overwriting `"cancelled"` / `"paused"` state on disk, and left zero steps stuck `"in_progress"`.

---

## 4. Final Verification Counts (Observed After All Edits)

### TypeScript & Production Build
- `npm run lint` (`tsc --noEmit`): **PASSED** (exit code `0`, 0 errors)
- `npm run build` (`vite build && esbuild backend/server.ts --bundle --platform=node --format=cjs --external:vite --outfile=dist/server.cjs`): **PASSED** (exit code `0`, Vite built in `8.58s`, `dist/server.cjs` `17.2mb` in `1656ms`)

### Vitest Suites (`--fileParallelism=false`) — `22` Files Passed, `486` Tests Passed, `0` Failed (`97.31s`)
- `tests/unit/phase17_6_parallel_dag_execution_budgets.test.ts` — **5 passed** (`1168ms`)
- `tests/unit/phase17_5_semantic_goal_planning.test.ts` — **6 passed** (`760ms`)
- `tests/unit/phase17_4_durable_checkpoint_restart_recovery.test.ts` — **9 passed** (`537ms`)
- `tests/unit/phase17_3_execution_unification_cancellation.test.ts` — **9 passed** (`4188ms`)
- `tests/unit/phase17_2_security_approval_hardening.test.ts` — **12 passed** (`460ms`)
- `tests/unit/planner.test.ts` — **93 passed** (`1920ms`)
- `tests/unit/task_orchestrator.test.ts` — **36 passed** (`453ms`)
- `tests/unit/task_recovery_verification.test.ts` — **40 passed** (`240ms`)
- `tests/unit/phase16_4_patch_engine_rollback.test.ts` — **6 passed** (`428ms`)
- `tests/unit/phase16_5_engineering_verification.test.ts` — **6 passed** (`26493ms`)
- `tests/unit/phase16_2_security_hardening.test.ts` — **15 passed** (`832ms`)
- `tests/unit/stage10_1_10_2_security_remediation.test.ts` — **19 passed** (`1122ms`)
- `tests/integration/code_modification_permission_verification.test.ts` — **15 passed** (`108ms`)
- `tests/integration/phase12_2_security_remediation.test.ts` — **14 passed** (`3827ms`)
- `tests/integration/phase12_4_api_recovery_security_closure.test.ts` — **8 passed** (`579ms`)
- `tests/integration/phase22_multi_agent_brain.test.ts` — **31 passed** (`4621ms`)
- `tests/integration/phase23_autonomous_coding_engineer.test.ts` — **34 passed** (`8211ms`)
- `tests/integration/phase25_self_correction.test.ts` — **56 passed** (`422ms`)
- `tests/integration/mobile_workflow.test.ts` — **30 passed** (`8204ms`)
- `tests/integration/stage8_security_boundary_audit.test.ts` — **18 passed** (`85ms`)
- `tests/fix/fix14_llm_tool_rate_limit_security.test.ts` — **11 passed** (`5835ms`)
- `tests/fix/fix07_coding_approval_security.test.ts` — **13 passed** (`929ms`)

### Python Desktop-Agent & Process-Cancellation Suites (`PYTHONPATH=.`) — `5` Files Passed, `34` Tests Passed, `0` Failed (`8.74s`)
- `tests/fix/test_fix01_desktop_security.py` — **10 passed**
- `tests/fix/test_fix04_filesystem_security.py` — **9 passed**
- `tests/fix/test_phase16_2_shell_security.py` — **6 passed**
- `tests/fix/test_phase15_3_playwright_dom_extract.py` — **6 passed**
- `tests/fix/test_phase17_3_process_cancellation.py` — **3 passed**

---

## 5. Limitations & Scope Notes

1. **Tool-Level Timing Instrumentation for Parallel Test:** Concurrent execution overlap in Test 1 ran through the real `TaskOrchestrator.getReadyStepWave()`, `PlannerCoordinator.executePlan()`, and `StepExecutor.executeStep()` code paths, while stubbing only the leaf `projectManager` / `knowledgeManager` I/O functions to inject deterministic `55ms` async delays and measure concurrent overlap without external network calls.
2. **Token Telemetry Availability:** Standard deterministic tools (`readFile`, `analyzeProject`, `searchProjectCode`, `getProjectGitStatus`, desktop tools) do not emit LLM token usage, so plans running only non-LLM tools report `costTelemetryStatus: "UNVERIFIED"` with `costTokens: undefined` by design (never zero-assumed).
3. **Targeted Test Scope:** Verification covered `22` targeted Vitest suites (`486` tests) and `5` targeted Python suites (`34` tests); unrelated UI suites were not executed. Phase 17.7 has not been started.

---

## 6. Final Verdict

**PASS** — Bounded parallel read-only DAG wave scheduling, strict modifying/stateful serialization barriers, per-plan `ExecutionBudget` enforcement (`maxSteps`, `maxToolCalls`, `maxWallClockMs`, `maxRetriesPerPlan`, `maxParallelSteps`, verified-only `maxCostTokens` with honest `UNVERIFIED` fallback telemetry), partial wave failure reconciliation, multi-task cancellation/Emergency Stop abort propagation, and post-recovery budget checks are implemented and verified across clean `tsc`, production build, Vitest (`486/486`), and Python pytest (`34/34`), preserving **129 unique `LIVE_TOOLS`** and all Phase 17.2–17.5 security and checkpoint protections. Phase 17.7 has not been started.
