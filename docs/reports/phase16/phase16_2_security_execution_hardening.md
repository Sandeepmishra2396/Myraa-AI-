# Phase 16.2 — Security & Execution-Boundary Hardening

**Date:** 2026-12-11  
**Deliverable Path:** `docs/reports/phase16/phase16_2_security_execution_hardening.md`  
**Verdict:** **PASS**

---

## 1. Summary of Security Hardening Changes

Phase 16.2 remediated all security and execution-boundary gaps identified in the Phase 16.1 audit across shell execution, HTTP API authorization/RBAC, workspace containment, and cryptographic confirmation enforcement — strictly within Phase 16.2 scope while preserving all **129 unique `LIVE_TOOLS`**, `LOCKDOWN_ALLOWLIST`, Emergency Stop, Security Lockdown, DLP, SSRF, and audit pipelines.

### Changed Files

| File | Scope | Key Changes |
|---|---|---|
| [desktop_agent/tools_coding.py](file:///d:/SORA%20AI/Sora%20AI/desktop_agent/tools_coding.py) | Shell & Python Execution | Blocked `;`, `&&`, `||`, `\|`, backticks `` ` ``, `$(`, `<(`, `>(`, `&`, and control newlines (`\r`, `\n`, `\0`) in `runShellCommand`; tightened `APPROVED_COMMANDS` to exact token matching (blocking `git-evil` prefix spoofing and path-qualified executables); validated `cwd` against `_ensure_safe()` + directory existence in both `runShellCommand` and `runPythonScript`; clamped timeout (`1..120s`, default `20s`) under Node's `25_000ms` default. |
| [backend/tasks/TaskManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/tasks/TaskManager.ts) | Node-to-Python RPC Bridge | Kept `DESKTOP_AGENT_TIMEOUT = 25_000` ms and aligned `callDesktopAgent` RPC timeout when `args.timeout` (`1..120s`) is provided (`Math.min(130_000, Math.max(DESKTOP_AGENT_TIMEOUT, (timeout + 5) * 1000))`) so Node never aborts before Python completes its bounded subprocess timeout. |
| [backend/security/SecurityRiskEngine.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/SecurityRiskEngine.ts) | Risk Classification | Added command-chaining, pipe, subshell, backtick, `&`, and newline patterns to `MALICIOUS_SHELL_PATTERNS` so chained shell commands escalate immediately to `CRITICAL` (`score = 100`). |
| [backend/security/SecurityPolicyEngine.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/SecurityPolicyEngine.ts) | Policy & Confirmation Gate | Added `cwd`, `workingDirectory`, `workdir` to `validateArguments` path-boundary checks; added shell chaining guard in `validateArguments` when command parameters are supplied; removed `isLocalDesktopGateUnlocked` per-action confirmation bypass for `HIGH`/`CRITICAL` tools; removed `isLocalOperatorApproval` (`"yes"`, `"haan"`, `"ok"`, etc.) plain-text bypass; restricted Planner Checkpoint UUID acceptance strictly to `status === "approved"`, unexpired, matching `toolName` and `argsHash`. Preserved `LOCKDOWN_ALLOWLIST` unchanged. |
| [backend/tools/ToolOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts) | Live Tool Dispatch Gate | Passed `policyAuthorized = true` from `_dispatchAuthorized` to `_handleDesktopTool`; removed `desktopSecurityGate.isUnlocked()` bypass, `isVerbalApproved` (`"yes"`), and unverified `sora_conf_` prefix bypass in `_handleDesktopTool`; added `runShellCommand` to the final dispatch gate; updated `confirmCheckpoint` to fail closed on invalid/forged `sora_conf_` tokens and revoke on rejection. |
| [backend/planner/StepExecutor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/planner/StepExecutor.ts) | Planner Step Execution | Added `cwd`, `workingDirectory`, `workdir` to `PATH_KEYS`; removed `desktopSecurityGate.isUnlocked()` bypass on modifying/destructive steps so valid `checkpointManager.consumeApproval()` is mandatory. |
| [backend/coding/AutonomousCodingEngineer.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/AutonomousCodingEngineer.ts) | Coding Engineer Auth Gate | Removed both in-memory `this._pendingPlan.approvalToken` retrieval bypasses (`"haan"`/`"yes"`/`"ok"` and missing-token `changeSetId` fallback). Plain-text confirmations and missing tokens now fail closed with `APPROVAL_TOKEN_REQUIRED`. |
| [backend/projects/ProjectManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ProjectManager.ts) | Workspace Isolation | Replaced `assertWithinWorkspace(root, root)` self-tautology in `analyzeProject()` with `assertWithinWorkspace(root, this.baseWorkspace)` and added containment validation in `setActiveWorkspace()`. |
| [backend/gateway/HttpGateway.ts](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts) | REST Auth, RBAC & Redaction | Added `requireAuthenticatedClient` across all `/api/projects/*` and `/api/planner/plans*` routes; enforced `assertWriteRoleAllowed` + `assertSystemNotHalted` on all mutating `/api/projects/*`, `/api/planner/plans/*`, and `/api/coding/*` routes; mapped workspace-boundary errors in `POST /api/projects/analyze` to HTTP `403`; added `assertNonGuestRoleAllowed` and redacted `approvalToken` & `originalFileBackups` from `GET /api/coding/changeset`. |
| [frontend/components/ProjectsDashboard.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/ProjectsDashboard.tsx) | Desktop UI Compatibility | Added `projectAuthFetch` sending `credentials: "same-origin"` and in-memory Bearer token (`getAccessToken() \|\| getDeviceToken()`) for `/api/projects/*` calls. |
| [tests/integration/code_modification_permission_verification.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/integration/code_modification_permission_verification.test.ts) | Updated Legacy Assertions | Updated 2 legacy assertions that expected unlocked `DesktopSecurityGate` to skip per-action confirmation (`modifyFile`, `writeCodeFile`, `runShellCommand`), now asserting `REQUIRE_CONFIRMATION` + `sora_conf_` token issuance. |
| [tests/integration/phase23_autonomous_coding_engineer.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase23_autonomous_coding_engineer.test.ts) | Updated Legacy Assertions | Supplied cryptographic `approvalToken` for legitimate execution tests and verified plain-text `"haan kar do"` without `approvalToken` fails closed (`APPROVAL_TOKEN_REQUIRED`). |
| [tests/fix/test_phase16_2_shell_security.py](file:///d:/SORA%20AI/Sora%20AI/tests/fix/test_phase16_2_shell_security.py) *(New)* | Python Shell Regression Suite | Added 6 tests verifying command chaining block, prefix spoofing block, `cwd` boundary enforcement, `runPythonScript` `cwd`/root validation, and legitimate command compatibility. |
| [tests/unit/phase16_2_security_hardening.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/phase16_2_security_hardening.test.ts) *(New)* | TS Security Regression Suite | Added 15 tests verifying 129 `LIVE_TOOLS`, `LOCKDOWN_ALLOWLIST`, timeout alignment, shell chaining & `cwd`, `/api/projects/*` + `/api/planner/*` + `/api/coding/*` auth/RBAC/EmergencyStop/Lockdown, workspace escape prevention, `GET /api/coding/changeset` token redaction, and confirmation bypass elimination. |

---

## 2. Verification & Exact Test Counts

All checks below were executed **after the final code and test edits** and exited with code `0`:

| Verification Check | Command | Result | Exact Counts |
|---|---|---|---|
| **TypeScript Typecheck** | `npx tsc --noEmit` | **PASS** | Exit code `0` (0 errors) |
| **Production Build** | `npm run build` | **PASS** | Exit code `0` (`dist/index.html`, `dist/assets/*`, `dist/server.cjs` 7.2 MB) |
| **Python Desktop Security Suites** | `python -m pytest tests\fix\test_fix01_desktop_security.py tests\fix\test_fix04_filesystem_security.py tests\fix\test_phase16_2_shell_security.py tests\python\test_desktop_agent_app_resolution.py` | **PASS** | **27 passed, 0 failed** (`test_fix01`: 10, `test_fix04`: 9, `test_phase16_2`: 6, `test_desktop_agent_app_resolution`: 2) |
| **Vitest Security, Coding, Planner & Projects Batch 1** | `npx vitest run tests/unit/phase16_2_security_hardening.test.ts tests/fix/fix07_coding_approval_security.test.ts tests/fix/fix14_llm_tool_rate_limit_security.test.ts tests/integration/code_modification_permission_verification.test.ts tests/integration/phase23_autonomous_coding_engineer.test.ts tests/integration/comprehensive_security_suite.test.ts tests/integration/security_foundation.test.ts tests/integration/desktop_security_gate.test.ts tests/unit/projects.test.ts tests/unit/projects_dashboard.test.ts tests/unit/planner.test.ts --fileParallelism=false` | **PASS** | **11 files, 288 passed, 0 failed** (`phase16_2`: 15, `fix07`: 13, `fix14`: 11, `code_modification_permission_verification`: 15, `phase23`: 34, `comprehensive_security_suite`: 40, `security_foundation`: 28, `desktop_security_gate`: 15, `projects`: 21, `projects_dashboard`: 3, `planner`: 93) |
| **Vitest Extended Security Batch 2** | `npx vitest run tests/fix/fix01_taskmanager_auth.test.ts tests/fix/fix03_electron_ipc_security.test.ts tests/fix/fix04_filesystem_policy.test.ts tests/fix/fix06_loopback_auth_security.test.ts tests/integration/audit_trail_and_risk_engine.test.ts tests/integration/automatic_containment_and_tamper_detection.test.ts tests/integration/coding_and_vscode_window_fix.test.ts tests/integration/phase26_security_intelligence_separation.test.ts --fileParallelism=false` | **PASS** | **8 files, 147 passed, 0 failed** (`fix01`: 2, `fix03`: 20, `fix04`: 12, `fix06`: 14, `audit_trail_and_risk_engine`: 21, `automatic_containment_and_tamper_detection`: 18, `coding_and_vscode_window_fix`: 4, `phase26_security_intelligence_separation`: 56) |

**Combined Executed Test Total:** **27 Python tests + 435 Vitest tests (19 files) = 462 passed, 0 failed** (plus `tsc --noEmit` and `npm run build`).

---

## 3. Security Evidence Summary

- **Shell Execution:** Chaining/subshell payloads (`;`, `&&`, `||`, `|`, backticks, `$(`, `<(`, `>(`, `&`, `\r`, `\n`) are rejected fail-closed in both Node (`SecurityRiskEngine` + `SecurityPolicyEngine.validateArguments`) and Python (`desktop_agent/tools_coding.py`). `cwd` outside safe workspace roots (`C:\Windows\System32`, `../../outside`, `\\server\share`, `C:\`) is blocked across `StepExecutor`, `SecurityPolicyEngine`, and `tools_coding.py`.
- **API Auth, RBAC & Workspace Containment:** Unauthenticated callers receive `401` across all `/api/projects/*` and `/api/planner/plans*` routes; `read_only` and `guest` roles receive `403` on all write endpoints across `/api/projects/*`, `/api/planner/*`, and `/api/coding/*`; Emergency Stop returns `503` and Security Lockdown returns `423`. `ProjectManager.analyzeProject()` and `setActiveWorkspace()` enforce containment against `baseWorkspace`, returning `403` on HTTP workspace escape attempts.
- **Confirmation & Token Security:** Unlocked `DesktopSecurityGate` no longer bypasses per-action confirmation (`SecurityPolicyEngine`, `ToolOrchestrator._handleDesktopTool`, `StepExecutor`). Plain-text approvals (`"yes"`, `"haan"`, `"ok"`, `"approve"`, `"confirm"`, `"true"`) are rejected everywhere. `GET /api/coding/changeset` strips `approvalToken` and `originalFileBackups`, and `AutonomousCodingEngineer` never pulls `approvalToken` from `_pendingPlan` in memory.
- **Preserved Invariants:** `LIVE_TOOLS` contains **129 declarations / 129 unique tools**; `LOCKDOWN_ALLOWLIST` remains `["triggerEmergencyStop", "getEmergencyStopStatus", "resetEmergencyStop"]`.

---

## 4. Remaining Limitations (Out of Phase 16.2 Scope)

1. **`POST /api/coding/process` Initial Token Return:** `POST /api/coding/process` still returns `result.changeSet.approvalToken` in its creation response to the authenticated write-capable caller (preserved for compatibility with `tests/fix/fix07_coding_approval_security.test.ts` test #12), while `GET /api/coding/changeset` redacts it completely. Moving approval-token issuance to a dedicated out-of-band UI channel can be revisited alongside the Phase 16.7 Coding Approval UI.
2. **Strict Chaining Filter on Inline Scripts:** Blocking `;`, `|`, and `&` across the entire `command` string in `runShellCommand` means inline one-liners containing semicolons (e.g., `python -c "import sys; print(sys.version)"`) are blocked; multi-statement Python scripts should use `createPythonFile` + `runPythonScript`.
3. **Coding Intelligence Engine Scope:** Phase 16.3–16.7 items (line-range `readFile`, AST/symbol indexing, unified-diff patch application, real disk-snapshot rollback, and real build/test runner integration replacing mocked `AutonomousCodingEngineer` / `CoderAgent` / `ExecutorAgent` stubs) were intentionally not started in Phase 16.2.

---

## 5. Final Verdict

**PASS** — All Phase 16.2 security and execution-boundary hardening objectives are implemented, fail-closed, and verified with `tsc --noEmit`, `npm run build`, and **462/462** passing Python and Vitest security/regression tests.
