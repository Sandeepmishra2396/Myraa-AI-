# Phase 17.10 — Agentic Control Plane UI Report

**Verdict:** `PASS`  
**Phase Scope:** Accessible, responsive Agentic Control Plane UI (`AgenticControlPlane.tsx`, `controlPlaneClient.ts`) integrated into MYRAA navigation (`SidebarPanels.tsx`, `AgentWorkspace.tsx`, `App.tsx`) with minimal evidence-based explainability payload refinements.

---

## 1. UI Architecture & Verified Backend Integrations

The Agentic Control Plane consumes ONLY verified existing backend endpoints and keeps `TaskOrchestrator`, `ToolOrchestrator`, `CompletionVerifier`, and `ExplainabilityService` as the sole authorities:

| Capability | Existing Backend Endpoint(s) | UI Component / State |
|---|---|---|
| Role & Security Posture | `GET /api/remote/session`, `GET /api/remote/emergency-stop/status`, `GET /api/remote/security/status` | Header role badge (`ADMIN` / `STANDARD` / `READ_ONLY` / `GUEST`), enforced Emergency Stop & Security Lockdown banners |
| Bounded Plan List & Search | `GET /api/explain/plans?page&limit&status&consistencyStatus&q&projectId` | Left master pane: search form, lifecycle/consistency/project filters, plan cards (status, consistency, objective, progress bar, priority, uncertain count, owner/project, timestamps), `Prev / Page X/Y / Next` pagination, loading/empty/error states |
| Plan Detail & DAG Waves | `GET /api/explain/plans/:id?page&limit&projectId` | `computeDagWaves()` renders topological waves labeled `PARALLEL READ-ONLY WAVE`, `SERIALIZED BARRIER`, or `MIXED WAVE`, `dependsOn` links, `assignedAgent`, `executionAttemptId`, `retryCount`, and `agentHandoffs` |
| Step Evidence Inspector | `GET /api/explain/plans/:id/steps/:stepId?projectId` | Click/keyboard-activated step drawer displaying tool-selection reason, scheduling rationale, dependency satisfaction, `argsHashMatch`, checkpoint outcome, recovery attempts, and evidence links |
| Explainability & Provenance | `GET /api/explain/plans/:id` | Separates `LLM-ASSISTED PROPOSAL (SEPARATED FROM FACTS)` / `PROPOSAL (NON-FACT)` from `RUNTIME FACT`; distinct `VERIFIED`, `UNVERIFIED`, `STALE`, `CONFLICTING`, `BLOCKED`, `FAILED` badges |
| ExecutionBudget & Recovery | `GET /api/explain/plans/:id` | Displays steps, tool calls, retries, wall-clock time, max concurrency, verified-only token cost (missing telemetry explicitly labeled `UNVERIFIED — Telemetry unavailable`, never `0`), and `recoveryResults` / `rollbackVerified` |
| Read-Only Verification | `POST /api/explain/plans/:id/verify` | Available to `read_only`, `standard`, and `admin`; refreshes verification summary without re-running destructive operations |
| Human Control Actions | `POST /api/planner/plans/:id/{pause,resume,cancel,checkpoint,recover}`, `POST /api/remote/emergency-stop`, `POST /api/remote/emergency-stop/reset` | Confirmation modal (`inFlightAction` duplicate-submission lock), RBAC gating, halt/lockdown disabled state + backend `403`/`409`/`423`/`503` conflict handling |

---

## 2. Live Browser UI & Visual Verification Evidence

Headless Chromium (`playwright` 1.x) tested the production Vite bundle served alongside live `createHttpApp()` API routes (`CONSOLE_ERRORS=0`, `PAGE_ERRORS=0`):

1. **Desktop DAG & Step Evidence Inspector (`1440×900`):** Verified `PLANS & DAG` sidebar button opens the accessible modal (`role="dialog"`, `aria-modal="true"`), displays bounded plan cards (`WAITING_FOR_APPROVAL · CRITICAL`, `COMPLETED · HIGH`), topological `Wave 1 (PARALLEL READ-ONLY WAVE)` (`step-read-a`, `step-scan-b`) feeding `Wave 2 (SERIALIZED BARRIER)` (`step-write-c`, `MODIFYING`, `Depends on: step-read-a, step-scan-b`), agent handoffs, and clicking `step-write-c` loads the grounded Step Evidence Inspector (`cp_dag_inspector.png`).
2. **Explainability & Proposal vs. Fact Separation:** Verified `Goal Decomposition Provenance` badge (`LLM-ASSISTED PROPOSAL (SEPARATED FROM FACTS)`) alongside decision ledger rows clearly distinguishing `PROPOSAL (NON-FACT)` (`goal_decomposition`) from `RUNTIME FACT` (`tool_selection`, `verification_outcome`) (`cp_explainability.png`).
3. **Budget & Unavailable Telemetry Honesty + Recovery:** Verified `Steps (3 / 10)`, `Tool Calls (4 / 25)`, `Retries (1 / 4)`, `Wall-Clock (840ms / 60000ms)`, `Max Concurrency (2 / 2)`, `Token Cost: UNVERIFIED — Telemetry unavailable`, and `ROLLBACK_CHANGESET (rec-ui-1)` (`Executed: true`, `Rollback Verified: true`, `SUCCESS`) (`cp_budget_recovery.png`).
4. **Tablet Responsive Checkpoint Approval (`820×1000`):** Verified clean vertical stacking without horizontal overflow on tablet viewports, `Human Checkpoint Approval Required (HIGH)` displaying step ID, tool name, SHA-256 `argsHash`, expiry timestamp, and zero raw confirmation tokens (`cp_checkpoint_tablet.png`).

---

## 3. Changed Files

| File | Summary of Changes |
|---|---|
| [ExplainabilityTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/explainability/ExplainabilityTypes.ts) | Added `priority` on `PlanExplanationListResponse.plans` and sanitized runtime metadata (`dagRationale` step fields, `approvalCheckpoints`, `agentHandoffs`, `recoveryAttempts`, `uncertainStepIds`, timestamps) on `PlanExplanationReport`. |
| [ExplainabilityEvidenceReader.ts](file:///d:/SORA%20AI/Sora%20AI/backend/explainability/ExplainabilityEvidenceReader.ts) | Added `consistencyStatus` and `search` (`q`) filtering inside `listTaskPlansForCaller()` prior to pagination. |
| [ExplainabilityService.ts](file:///d:/SORA%20AI/Sora%20AI/backend/explainability/ExplainabilityService.ts) | Populated `priority`, filtered `listExplainablePlans()`, and mapped sanitized canonical runtime fields into `PlanExplanationReport`. |
| [HttpGateway.ts](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts) | Passed `consistencyStatus` & `q`/`search` query filters on `GET /api/explain/plans`; applied `outputDataFirewall` payload sanitization to `GET /api/planner/plans/:id`. |
| [controlPlaneClient.ts](file:///d:/SORA%20AI/Sora%20AI/frontend/lib/controlPlaneClient.ts) | Added typed API client, RBAC & Emergency Stop/Lockdown permission derivation, DAG wave grouping (`computeDagWaves`), verified-only budget formatting (`formatBudgetTelemetry`), error classification (`401`/`403`/`409`/`423`/`503`), and deep protected-arg/secret redaction (`redactControlPlaneData`). |
| [AgenticControlPlane.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/AgenticControlPlane.tsx) | Implemented responsive, accessible Agentic Control Plane dialog with plan list, filters/pagination, DAG wave visualizer, step inspector, explainability decision ledger, budget & recovery panel, security banners, and human confirmation modal. |
| [SidebarPanels.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/SidebarPanels.tsx) | Added `PLANS & DAG` (`nav-control-plane-btn`) navigation entry. |
| [AgentWorkspace.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/AgentWorkspace.tsx) | Added `Plans & DAG` (`open-control-plane-btn`) quick-launch button in workspace header. |
| [App.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/App.tsx) | Wired `showAgenticControlPlane` state and `<AgenticControlPlane />` modal inside `<ErrorBoundary>`. |
| [phase17_10_agentic_control_plane_ui.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/phase17_10_agentic_control_plane_ui.test.ts) | Added 7 unit, API integration, RBAC/Lockdown/EmergencyStop, secret-redaction, React SSR accessibility, and 129-tool invariant tests. |

---

## 4. Verification Results (Post-Final-Edit)

| Check | Command / Harness | Observed Result |
|---|---|---|
| TypeScript Check | `npm run lint` (`tsc --noEmit`) | Exit `0` (`0` errors) |
| Production Build | `npm run build` (`vite build && esbuild backend/server.ts ...`) | Exit `0` (`dist/index.html`, bundle chunks, and `dist/server.cjs` generated) |
| Targeted Vitest Regression (26 files) | `npx vitest run --fileParallelism=false --reporter=dot` across `phase17_2`–`phase17_10`, `explainability`, `planner`, `task_orchestrator`, `task_recovery_verification`, `phase16_2`/`4`/`5`/`6`/`7`, `stage10_1_10_2`, `intent_capability_orchestrator`, `mobile_workflow`, `phase22`, `phase23`, `phase25`, `phase26`, `fix07` | Exit `0` — **26/26 files passed**, **556/556 tests passed** (`0` failed, `0` skipped) in `80.45s` |
| Python Security & Cancellation (`pytest`) | `PYTHONPATH=. python -m pytest tests/fix/test_phase17_3_process_cancellation.py tests/fix/test_phase16_2_shell_security.py tests/fix/test_phase16_3_files_and_search.py tests/fix/test_fix01_desktop_security.py tests/fix/test_fix04_filesystem_security.py -v` | Exit `0` — **32/32 tests passed** (`0` failed, `0` skipped) in `7.12s` |
| Headless Chromium UI Check | Playwright against `createHttpApp()` + built `dist/` (`playwright_verify.py`) | Exit `0` (`PLAYWRIGHT_UI_VERIFIED_OK`, `CONSOLE_ERRORS=0`, `PAGE_ERRORS=0`; verified desktop & tablet responsive views) |
| Invariants | Verified inside [phase17_10_agentic_control_plane_ui.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/phase17_10_agentic_control_plane_ui.test.ts) | Exactly **129 unique `LIVE_TOOLS`**; `LOCKDOWN_ALLOWLIST` unchanged (`getEmergencyStopStatus`, `resetEmergencyStop`, `triggerEmergencyStop`) |

---

## 5. Known Limitations & Boundaries

1. **Automated Recovery Token Execution (`/api/recovery/execute`):** Because Phase 17.8 intentionally requires an out-of-band human-minted `confirmationToken` (and no web endpoint mints recovery execution tokens automatically), the UI supports governed plan-level reconciliation (`POST /api/planner/plans/:id/recover`) and checkpoint approvals (`POST /api/planner/plans/:id/checkpoint`), while rendering `/api/recovery` strategy/rollback outcomes read-only.
2. **Playwright Onboarding Stub Scope:** Headless Chromium verification fulfilled `/api/config` in browser routing (`hasApiKey: true`) so `ApiKeyGate` could be bypassed cleanly without altering active `.env` or server API key storage; all plan/session/security requests executed against real backend routes.
3. **Test Suite Scope:** Regression verification executed the focused 26 Vitest files (`556` tests), 5 Python security files (`32` tests), and Playwright browser verification rather than unrelated study/voice/external E2E suites.
