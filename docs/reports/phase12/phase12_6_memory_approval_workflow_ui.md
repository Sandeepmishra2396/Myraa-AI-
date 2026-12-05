# Phase 12.6 — Human Memory Approval Workflow & UI

**Date:** 2026-11-28  
**Scope Source:** [phase12_1_brain_memory_audit.md](file:///d:/SORA%20AI/Sora%20AI/docs/reports/phase12/phase12_1_brain_memory_audit.md) (`BM-AUD-06` — Absent Frontend Approval UI for Pending Memory Proposals & Optimistic `PATCH` Desync)  
**Workspace:** `d:\SORA AI\Sora AI`  
**Final Status:** **PASS** *(All Phase 12.6 objectives resolved and verified with `npx tsc --noEmit` exit `0`, `10/10` passing tests in `tests/integration/phase12_6_memory_approval_workflow_ui.test.ts`, and `228/228` passing across all `11/11` Phase 12.2–12.6, companion core, memory, and security regression suites.)*

---

## 1. Executive Summary & `BM-AUD-06` Resolution

Phase 12.6 closes audit finding **BM-AUD-06** without modifying `BM-AUD-07` through `BM-AUD-13` (including RAM-only proposal storage) and without introducing parallel auth/governance systems:

1. **Human Approval Dashboard UI ([MemoryApprovalDashboard.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/memory/MemoryApprovalDashboard.tsx)):**
   - Displays all pending proposals fetched from canonical `GET /api/companion/memory/requests` with **memory content (`text`, `key`)**, **category**, **provenance (`provenance`, `source`, `reason`, `userId`)**, **sensitivity classification** (`SENSITIVE · STEP-UP REQUIRED` vs `STANDARD`), and **request status** (`PENDING_APPROVAL`, `approved`, `rejected`, `expired`).
   - Implements explicit loading, empty, pending (`202`), success (`200`), error (`401`/`403`/`404`/`409`/`410`/`423`/`503`/network), and manual refresh states.
   - Integrates both inside [MemoryDashboard.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/MemoryDashboard.tsx) (`Committed Memories` vs `Pending Approvals` tab with live count badge) and [ProductionUxPanels.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/ux/ProductionUxPanels.tsx) (`Memory Approvals` tab in `ProductionControlHubModal`).
2. **Elimination of Optimistic `202 pending_approval` State Desync ([App.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/App.tsx#L807), [MemoryDashboard.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/MemoryDashboard.tsx#L311)):**
   - Fixed `handleAddManualMemory`, `handleDeleteMemory`, and `handleUpdateMemory` in [App.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/App.tsx#L807) using `evaluateMemoryMutationResponse()` so HTTP `202 pending_approval` on `POST`, `PATCH`, and `DELETE /api/memories*` **never** updates or removes committed React state (`isCommitted: false`).
   - `MemoryDashboard` surfaces a clear `Pending Approval (HTTP 202 — not committed)` status banner with a direct `"Review Pending"` shortcut to inspect/action queued proposals, and reloads committed memories ONLY after backend `200`/`201` confirmation.
3. **Canonical Companion Governance Route Hardening ([backend/server.ts](file:///d:/SORA%20AI/Sora%20AI/backend/server.ts#L636)):**
   - Reused existing `mountCompanionRoutes` endpoints (`GET /api/companion/memory/requests`, `POST /api/companion/memory/requests/:id/approve`, `POST /api/companion/memory/requests/:id/reject`) while removing duplicate/shadowing routes from `HttpGateway.ts`.
   - Enforced `READ_ONLY_OPERATOR_ROLES` (`guest`, `read_only`) RBAC (`403 FORBIDDEN_ROLE` + audit event) and `outputDataFirewall.sanitizeResult` DLP filtering on `GET /api/companion/memory/requests` (continuing to omit `oneTimeToken` per `SEC-P1-01 §6`).
   - Added session-bound, localhost-only, ownership- and step-up-gated `POST /api/companion/memory/requests/:id/confirmation-token` ([backend/server.ts](file:///d:/SORA%20AI/Sora%20AI/backend/server.ts#L709)) so authenticated human operators in the browser can retrieve the bound `oneTimeToken` for a single confirmed request without exposing tokens in list responses or loosening `GoverningMemoryGate` verification.
   - Enforced anti-spoofing in `handleApprove` ([backend/server.ts](file:///d:/SORA%20AI/Sora%20AI/backend/server.ts#L824)): client-supplied `approved`, `isStepUpAuthenticated`, `autoApprove`, `bypassApproval`, `actorId`, and `role` keys are immediately blocked (`400 SPOOFED_TRUST_REJECTED`) and audited.
4. **Genuine Sensitive-Category Step-Up Workflow:**
   - Sensitive categories (`identity`, `behavior`, `credentials`, `command_pattern`) trigger backend `403 { stepUpRequired: true, challengeId }` when the operator session lacks active step-up authentication.
   - `MemoryApprovalDashboard` opens an inline Step-Up PIN Verification dialog wired to `POST /api/security/step-up/verify` (`challengeId` + operator PIN) and retries approval only after genuine server verification succeeds.

---

## 2. Files Changed

### Backend
1. [backend/server.ts](file:///d:/SORA%20AI/Sora%20AI/backend/server.ts#L636) — Hardened `GET /api/companion/memory/requests` with `READ_ONLY_OPERATOR_ROLES` RBAC (`403`) + audit logging + `outputDataFirewall.sanitizeResult` DLP; added shared `resolveEffectivePendingCategory` / `buildOperatorApprovalContext`; added `POST /api/companion/memory/requests/:id/confirmation-token`; enforced `SPOOFED_TRUST_REJECTED` check on `handleApprove`.
2. [backend/gateway/HttpGateway.ts](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts#L1014) — Preserved Phase 12.2–12.5 `/api/memories*` routes and ensured no duplicate `/api/companion/memory/*` routes shadow `mountCompanionRoutes` in `backend/server.ts`.

### Frontend
3. [frontend/components/memory/MemoryApprovalDashboard.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/memory/MemoryApprovalDashboard.tsx) *(New)* — Exported pure workflow/state helpers (`evaluateMemoryMutationResponse`, `fetchPendingMemoryProposalsWorkflow`, `approveMemoryProposalWorkflow`, `verifyStepUpChallengeWorkflow`, `rejectMemoryProposalWorkflow`, `getProposalSensitivityLevel`, `getProposalStatusLabel`, `buildSafeApprovalBody`) and full approval dashboard component with step-up challenge modal, loading/empty/error/success/refresh states, and fail-closed `202` guards.
4. [frontend/components/MemoryDashboard.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/MemoryDashboard.tsx#L49) — Added `Committed Memories` / `Pending Approvals` tab bar with live pending count badge, `memory-mutation-status-banner` handling `202 pending_approval` accurately, and embedded `MemoryApprovalDashboard`.
5. [frontend/App.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/App.tsx#L807) — Fixed optimistic `POST`/`PATCH`/`DELETE` `202` state updates using `evaluateMemoryMutationResponse` and wired `getAuthHeaders` + `onRefreshMemories` to `MemoryDashboard`.
6. [frontend/components/ux/ProductionUxPanels.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/ux/ProductionUxPanels.tsx#L1299) — Integrated `Memory Approvals` tab (`memory_approval` surface) lazy-loading `MemoryApprovalDashboard` inside `ProductionControlHubModal`.

### Tests
7. [tests/integration/phase12_6_memory_approval_workflow_ui.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase12_6_memory_approval_workflow_ui.test.ts) *(New)* — 10 tests covering canonical endpoint RBAC/scoping/DLP, trust-flag anti-spoofing, Emergency Stop/Lockdown blocking, anti-optimistic `202` checks across `POST`/`PATCH`/`DELETE`, live HTTP frontend approve/reject/error/401/403 flows, genuine sensitive-category step-up PIN verification, SSR UI markup verification, and the `129 LIVE_TOOLS` invariant.

---

## 3. Test & Verification Results (Post-Final-Edit)

### TypeScript Check
- Command: `npx tsc --noEmit`
- Result: **PASS** (exit code `0`, `0` errors)

### Targeted Phase 12.2–12.6, Companion & Security Regression Suites
- Command: `npx vitest run --fileParallelism=false --reporter=verbose tests/integration/phase12_6_memory_approval_workflow_ui.test.ts tests/integration/phase12_5_security_api_frontend_auth_hardening.test.ts tests/integration/phase12_4_api_recovery_security_closure.test.ts tests/integration/phase12_3_memory_architecture_write_routing.test.ts tests/integration/phase12_2_security_remediation.test.ts tests/unit/stage10_1_10_2_security_remediation.test.ts tests/unit/companion_core_phase1.test.ts tests/unit/memory.test.ts tests/integration/security_monitoring_and_alerts.test.ts tests/integration/automatic_containment_and_tamper_detection.test.ts tests/integration/stage8_security_boundary_audit.test.ts`
- Combined Result: **11 / 11 Test Files PASS; 228 / 228 Tests PASS** (`22.65s`)

| Test File | Passed / Total | Status | Scope Verified |
| :--- | :---: | :---: | :--- |
| `tests/integration/phase12_6_memory_approval_workflow_ui.test.ts` | **10 / 10** | **PASS** | `/api/companion/memory/requests/*`, RBAC, anti-spoofing, `202` anti-optimistic UI, approve/reject/step-up workflows, SSR markup, `129` tools |
| `tests/integration/phase12_5_security_api_frontend_auth_hardening.test.ts` | **8 / 8** | **PASS** | Phase 12.5 `/api/security/*`, Phase 26 separation, `ProductionUxPanels` auth |
| `tests/integration/phase12_4_api_recovery_security_closure.test.ts` | **8 / 8** | **PASS** | Phase 12.4 proactive, recovery, integrity & containment security |
| `tests/integration/phase12_3_memory_architecture_write_routing.test.ts` | **8 / 8** | **PASS** | Phase 12.3 cognitive routing, Brain API, KG isolation & DLP |
| `tests/integration/phase12_2_security_remediation.test.ts` | **14 / 14** | **PASS** | Phase 12.2 AI self-approval removal, route auth, WS broadcast DLP |
| `tests/unit/stage10_1_10_2_security_remediation.test.ts` | **19 / 19** | **PASS** | Governance proofs, one-time tokens, ownership/session binding, concurrency |
| `tests/unit/companion_core_phase1.test.ts` | **42 / 42** | **PASS** | Companion persona, `GoverningMemoryGate` & session ring buffer |
| `tests/unit/memory.test.ts` | **65 / 65** | **PASS** | Canonical `MemoryStore`, `MemoryManager`, deduplication & search |
| `tests/integration/security_monitoring_and_alerts.test.ts` | **18 / 18** | **PASS** | Security monitor, IDS & alerts REST |
| `tests/integration/automatic_containment_and_tamper_detection.test.ts` | **18 / 18** | **PASS** | Containment, integrity baseline & verify endpoints |
| `tests/integration/stage8_security_boundary_audit.test.ts` | **18 / 18** | **PASS** | Stage 8 SSRF, localhost guard, ES/Lockdown & `129` tools invariant |

---

## 4. Remaining Risks & Out-of-Scope Items

1. **Client DOM Event Simulation Coverage:** Frontend interaction tests verify all async API state transitions against a live HTTP server (`mountCompanionRoutes` + `createHttpApp`), verify `App.tsx`/`MemoryDashboard.tsx` wiring patterns, and verify React SSR output via `react-dom/server` (`renderToStaticMarkup`), rather than driving DOM button clicks in a headless browser (`@testing-library/react` / Playwright are not configured in `package.json`).
2. **Deferred Audit Findings (`BM-AUD-07` through `BM-AUD-13`):** Deliberately kept out of scope per Phase 12.6 rules — notably `BM-AUD-13` (in-RAM `GoverningMemoryGate` proposal queue resets on process restart), `BM-AUD-07`/`BM-AUD-08`/`BM-AUD-09`/`BM-AUD-10`/`BM-AUD-11`/`BM-AUD-12`.
3. **Pre-existing WebSocket Suite:** As documented in Phase 12.5, `tests/integration/remote_websocket_resilience.test.ts` has 4 pre-existing unrelated failures (unrelated to Phase 12.6).
