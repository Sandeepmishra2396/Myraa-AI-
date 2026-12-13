# Phase 17.2 — P0 Security & Approval Boundary Hardening Report

**Date:** 2026-12-12  
**Workspace:** `d:\SORA AI\Sora AI`  
**Scope:** P0 security & approval boundary hardening for AI self-approval, checkpoint replay, recovery confirmation, ownership/isolation/RBAC, multi-tool dispatch serialization, and rate-limit alignment.  
**Verdict:** **PASS**

---

## 1. Executive Summary

Phase 17.2 closed the P0 security and approval boundary gaps identified in `phase17_1_agentic_architecture_audit.md`:
1. Blocked AI self-approval across `confirmCheckpoint`, `ToolOrchestrator`, and `PlannerCoordinator`, requiring bound out-of-band cryptographic `sora_conf_` tokens tied to operator identity, session, plan ID, step ID, checkpoint ID, target tool, and canonical arguments hash (`argsHash`), while removing `pendingCheckpointId` disclosure from LLM tool outputs (`executeTaskPlan`, `getTaskPlanStatus`).
2. Enforced single-use atomic checkpoint consumption (`approved` → `consumed`) across `CheckpointManager`, `SecurityPolicyEngine.evaluateRequest`, `ToolOrchestrator`, and `StepExecutor`, eliminated args-blind pre-approval keys (`:latest`, `:session:`), and upgraded `hashArgs()` / `_hashArgs()` to deep canonical JSON serialization for nested objects and arrays.
3. Enforced `REQUIRES_CONFIRMATION` / `requiresUserToken` cryptographic confirmation inside `SelfCorrectionCoordinator.executeRecovery()`, removed the hardcoded `{ exitCode: 0 }` mock executor on `/api/recovery/execute` (returning honest `UNVERIFIED` until real recovery execution in Phase 17.8), and stripped/rejected boolean `userApprovalGranted: true` in `MultiAgentSecurityGate` and `/api/multiagent/orchestrate`.
4. Enforced authoritative `ownerId` and `projectId` ownership, project scoping, RBAC (`guest` and `read_only` restrictions; `admin` requirement on `/api/multiagent/reset` and `/api/recovery/execute`), and fail-closed Emergency Stop / Security Lockdown checks across `/api/planner/*`, `/api/multiagent/*`, `/api/remote/workflow/*`, and `MobileWorkflowManager`.
5. Replaced unawaited multi-tool loops and sibling confirmation-token smuggling in `GeminiSessionFactory.ts` with `ToolOrchestrator.dispatchBatch()`, serializing stateful/checkpoint/modifying batches and bounding read-only concurrency, and aligned `LlmToolRateLimiter.EXPENSIVE_TOOL_NAMES` with actual `LIVE_TOOLS` names.

Preserved invariants verified by automated tests after final edits:
- **129 unique `LIVE_TOOLS`** function declarations unchanged.
- **`LOCKDOWN_ALLOWLIST`** unchanged (`triggerEmergencyStop`, `getEmergencyStopStatus`, `resetEmergencyStop`).
- Fail-closed Emergency Stop, Security Lockdown, RBAC, DLP, SSRF, and security audit logging intact.

---

## 2. Modified & Added Files

### Production Files
| File | Key Hardening Changes |
| :--- | :--- |
| [SecurityTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/SecurityTypes.ts) | Added optional `identityId`, `planId`, `stepId`, `checkpointId` bindings to `ConfirmationTokenPayload`. |
| [SecurityPolicyEngine.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/SecurityPolicyEngine.ts) | Removed args-blind `:latest` and `:session:${sessionId}` pre-approval fallbacks; upgraded `_hashArgs()` via recursive `_canonicalizeArgValue()`; added identity/plan/step/checkpoint/target-tool/args verification to `generateConfirmationToken()`, `_verifyConfirmationToken()`, `verifyAndConsumeConfirmation()`, and `revokeConfirmationToken()`; fixed trailing `|| isConfirmStep` check; replaced passive checkpoint status check in `evaluateRequest()` with atomic `checkpointManager.consumeApprovedByCheckpointId()`; preserved `LOCKDOWN_ALLOWLIST`. |
| [LlmToolRateLimiter.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/LlmToolRateLimiter.ts) | Aligned `EXPENSIVE_TOOL_NAMES` with actual expensive `LIVE_TOOLS` (`runShellCommand`, `modifyFile`, `deleteFile`, `planTask`, `executeTaskPlan`, `researchWeb`, `desktopBrowserOpen`, etc.) while keeping legacy compatibility aliases. |
| [PlannerTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerTypes.ts) | Added `approvedBy`, `rejectedBy` on `Checkpoint` and authoritative `ownerId`, `ownerRole` on `TaskPlan`. |
| [CheckpointManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/CheckpointManager.ts) | Upgraded `hashArgs()` to deep canonical serialization (`canonicalizeForHash()`, `canonicalSerialize()`); tracked `approvedBy` / `rejectedBy`; added `planId` validation and expiry persistence in `consumeApproval()`; added atomic `consumeApprovedByCheckpointId()`. |
| [PlannerCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/PlannerCoordinator.ts) | Stamped authoritative `ownerId` / `ownerRole` on `createPlan()`; enforced `_assertPlanAccess()` (owner, project, non-guest/write role) across `executePlan()`, `pausePlan()`, `resumePlan()`, `deletePlan()`, and `confirmCheckpoint()`; enforced Emergency Stop, Security Lockdown, checkpoint `argsHash` integrity, and audit logging. |
| [ToolOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts) | Added `dispatchBatch()` (`SEQUENTIAL_OR_STATEFUL_TOOLS` strict serialization; bounded `BOUNDED_PARALLEL_READONLY_CONCURRENCY = 4` for safe read-only calls); hardened `_handlePlannerTool()` with `secContext`, RBAC, `ownerId`/`projectId` scoping, hiding `pendingCheckpointId` from LLM tool responses while emitting UI `checkpoint_required`, rejecting bare UUID/self-approval (`AI_SELF_APPROVAL_BLOCKED`), and verifying/revoking bound `sora_conf_` tokens. |
| [GeminiSessionFactory.ts](file:///d:/SORA%20AI/Sora%20AI/backend/ai/GeminiSessionFactory.ts) | Replaced unawaited `for (const fc of sortedCalls)` loop and sibling confirmation-token injection with `this.orchestrator.dispatchBatch(...)`. |
| [SelfCorrectionCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/recovery/SelfCorrectionCoordinator.ts) | Enforced `REQUIRES_CONFIRMATION` / `requiresUserToken` cryptographic confirmation via `verifyAndConsumeConfirmation(..., "recovery_execute", ...)`; made `executor` optional and returned honest `status: "UNVERIFIED"` when no real executor ran or `executed === false`. |
| [MultiAgentTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/MultiAgentTypes.ts) | Added `confirmationToken?`, `ownerId?`, `sessionId?` to `MultiAgentOrchestrationRequest`. |
| [MultiAgentSecurityGate.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/MultiAgentSecurityGate.ts) | Rejected untrusted `userApprovalGranted: true` without cryptographic `sora_conf_` verification against `verifyAndConsumeConfirmation("multiagent_execute", ...)`. |
| [MultiAgentBrainCoordinator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/multiagent/MultiAgentBrainCoordinator.ts) | Passed `confirmationToken`, `sessionId`, and `ownerId` through to `MultiAgentSecurityGate.evaluateAuthorization()`. |
| [MobileWorkflowManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/workflow/MobileWorkflowManager.ts) | Stamped `ownerId` / `ownerRole` on workflow plan creation and enforced `_isAuthorizedForWorkflow()` on `getWorkflowStatus()`, `confirmWorkflowStep()`, `pauseWorkflow()`, `resumeWorkflow()`, and `cancelWorkflow()`. |
| [HttpGateway.ts](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts) | Enforced `ownerId` + `projectId` + RBAC (`validatePlanRouteAccess`, `assertWriteRoleAllowed`, `assertNonGuestRoleAllowed`) on `/api/planner/*`; fixed `/api/remote/workflow/*` role fallback bug (`|| "admin"` removed) via `buildWorkflowSecContext()`; stripped `userApprovalGranted` and enforced `admin` on `/api/multiagent/reset`, non-guest on `/api/multiagent/traces`, and rate limits on `/api/multiagent/orchestrate`; removed mock `{ exitCode: 0 }` executor on `/api/recovery/execute`. |

### Test Files
| File | Purpose |
| :--- | :--- |
| [phase17_2_security_approval_hardening.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/phase17_2_security_approval_hardening.test.ts) | New 12-test Phase 17.2 security & approval regression suite. |
| [phase22_multi_agent_brain.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase22_multi_agent_brain.test.ts) | Updated E2E Workflow A step 2 to assert `userApprovalGranted: true` alone stays `BLOCKED` and execute verified action with a bound `sora_conf_` token + explicit test `ExecutorAgent` mock (cleared in `afterEach`). |

---

## 3. Security Control Verification Evidence

1. **AI Self-Approval Prevention:**
   - Verified `executeTaskPlan` and `getTaskPlanStatus` omit `pendingCheckpointId` from model-visible tool responses while still notifying the authenticated UI channel via `checkpoint_required`.
   - Verified `confirmCheckpoint` fails closed with `AI_SELF_APPROVAL_BLOCKED` on bare UUIDs, forged `sora_conf_` strings, cross-operator tokens, and replayed tokens (both `approved: true` and `approved: false`), while accepting a single bound out-of-band `sora_conf_` token once.
2. **Checkpoint Replay & Deep Canonical `hashArgs()`:**
   - Verified `CheckpointManager.consumeApprovedByCheckpointId()` and `SecurityPolicyEngine.evaluateRequest()` atomically consume an `"approved"` checkpoint on first use and reject replay.
   - Verified deep canonical hashing produces identical SHA-256 hashes across reordered nested object keys while rejecting deep array-order and nested-value mutations.
   - Verified `preApproveAction()` / `consumePreApproval()` enforces exact `argsHash` matching (no args-blind substitution).
3. **Recovery Approval Security:**
   - Verified `SelfCorrectionCoordinator.executeRecovery()` blocks `REQUIRES_CONFIRMATION` strategies without a valid `sora_conf_` token (`CONFIRMATION_REQUIRED`) and returns honest `UNVERIFIED` when no real executor exists.
   - Verified `POST /api/recovery/execute` blocks non-admin operators (`403`) and returns `result.status === "UNVERIFIED"` without running any mock `{ exitCode: 0 }` executor.
4. **Ownership, Project Isolation & RBAC:**
   - Verified `TaskPlan` owner isolation (`standardA` vs `standardB` `403` and filtered `/api/planner/plans`), `guest` and `read_only` blocking across `/api/planner/*`, `ToolOrchestrator`, `MobileWorkflowManager`, and `/api/remote/workflow/execute` (`403`).
   - Verified `MultiAgentSecurityGate` and `POST /api/multiagent/orchestrate` reject/strip `userApprovalGranted: true`, `GET /api/multiagent/traces` blocks `guest` (`403`), and `POST /api/multiagent/reset` blocks non-admins (`403`) and allows `admin` (`200`).
5. **Dispatch Serialization & Rate-Limit Alignment:**
   - Verified `ToolOrchestrator.dispatchBatch()` awaits stateful/checkpoint/modifying calls sequentially in order, does not inject confirmation tokens into sibling calls, and bounds safe read-only parallel waves to concurrency `<= 4`.
   - Verified real `LIVE_TOOLS` expensive tools (`runShellCommand`, `modifyFile`, `deleteFile`, `planTask`, `executeTaskPlan`, `researchWeb`, `desktopBrowserOpen`) resolve to tier `"expensive"`.

---

## 4. Verification Results (Observed After Final Edit)

### Build & Static Typecheck
- `npm run lint` (`tsc --noEmit`): **PASSED** (exit code `0`, 0 errors)
- `npm run build` (`vite build && esbuild backend/server.ts --bundle --platform=node --format=cjs --external:vite --outfile=dist/server.cjs`): **PASSED** (exit code `0`, Vite built in `6.64s`, `dist/server.cjs` `17.0mb` in `482ms`)

### Vitest Suites — `15` Files Passed, `411` Tests Passed, `0` Failed (`48.07s`)
- `tests/unit/phase17_2_security_approval_hardening.test.ts` — **12 passed** (`380ms`)
- `tests/unit/planner.test.ts` — **93 passed** (`1514ms`)
- `tests/unit/task_orchestrator.test.ts` — **36 passed** (`327ms`)
- `tests/unit/task_recovery_verification.test.ts` — **40 passed** (`128ms`)
- `tests/unit/phase16_2_security_hardening.test.ts` — **15 passed** (`1122ms`)
- `tests/unit/stage10_1_10_2_security_remediation.test.ts` — **19 passed** (`998ms`)
- `tests/integration/code_modification_permission_verification.test.ts` — **15 passed** (`73ms`)
- `tests/integration/phase12_2_security_remediation.test.ts` — **14 passed** (`3513ms`)
- `tests/integration/phase12_4_api_recovery_security_closure.test.ts` — **8 passed** (`454ms`)
- `tests/integration/phase22_multi_agent_brain.test.ts` — **31 passed** (`9412ms`)
- `tests/integration/phase25_self_correction.test.ts` — **56 passed** (`340ms`)
- `tests/integration/mobile_workflow.test.ts` — **30 passed** (`6665ms`)
- `tests/integration/stage8_security_boundary_audit.test.ts` — **18 passed** (`75ms`)
- `tests/fix/fix14_llm_tool_rate_limit_security.test.ts` — **11 passed** (`8646ms`)
- `tests/fix/fix07_coding_approval_security.test.ts` — **13 passed** (`1345ms`)

### Python Security Suites — `3` Files Passed, `25` Tests Passed, `0` Failed (`4.72s`, with `PYTHONPATH=.`)
- `tests/fix/test_fix01_desktop_security.py` — **10 passed**
- `tests/fix/test_fix04_filesystem_security.py` — **9 passed**
- `tests/fix/test_phase16_2_shell_security.py` — **6 passed**

---

## 5. Limitations & Deferred Scope

1. **Real Recovery Executor Deferred to Phase 17.8:** `/api/recovery/execute` and `SelfCorrectionCoordinator.executeRecovery()` (when no explicit `executor` callback is supplied) now return honest `status: "UNVERIFIED"` instead of faking `{ exitCode: 0 }`. Real recovery strategy execution remains out of scope until Phase 17.8.
2. **In-Memory Rate-Limit & Checkpoint Store Boundaries:** Consistent with the single-node MYRAA runtime, `LlmToolRateLimiter` quotas and `CheckpointManager` live approvals remain in memory and do not survive full process restarts (restored checkpoints expire fail-closed on restart). Legacy aliases remain in `EXPENSIVE_TOOL_NAMES` alongside actual `LIVE_TOOLS` for existing caller/test compatibility.
3. **Targeted Test Scope:** Verification ran the 15 targeted Vitest security/orchestration suites (`411` tests) and 3 targeted Python security suites (`25` tests) rather than unrelated frontend UI or non-security backend suites.

---

## 6. Final Verdict

**PASS** — All Phase 17.2 P0 security and approval boundary hardening objectives and invariants are implemented and verified with observed typecheck, production build, and regression test evidence. Phase 17.3 has not been started.
