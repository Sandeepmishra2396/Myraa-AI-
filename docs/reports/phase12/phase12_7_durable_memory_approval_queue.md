# Phase 12.7 — Durable Memory Approval Queue & Persistence

**Date:** 2026-11-28  
**Scope Source:** [phase12_1_brain_memory_audit.md](file:///d:/SORA%20AI/Sora%20AI/docs/reports/phase12/phase12_1_brain_memory_audit.md) (`BM-AUD-13` — RAM-only pending approval queue)  
**Workspace:** `d:\SORA AI\Sora AI`  
**Final Status:** **PASS** *(All Phase 12.7 durability, lifecycle, concurrency, encryption-at-rest, corruption-recovery, and security invariants implemented and verified with `npx tsc --noEmit` exit `0`, `5/5` passing integration tests in `tests/integration/phase12_7_durable_memory_approval_queue.test.ts`, and `233/233` passing across all `12/12` Phase 12.2–12.7, companion, memory, and security regression suites.)*

---

## 1. Architecture Decisions

1. **Encrypted Atomic Queue Persistence ([ApprovalQueueStore.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/ApprovalQueueStore.ts)):**
   - Stored in per-user `dataFile("memory_approval_queue.enc")` (respecting Electron `APPDATA`, `MYRAA_DATA_DIR`/`SORA_DATA_DIR`, and Vitest per-worker isolation via [server_paths.ts](file:///d:/SORA%20AI/Sora%20AI/backend/server_paths.ts#L71)) — zero new databases or dependencies added.
   - **Authenticated Encryption at Rest:** Envelope is AES-256-GCM encrypted (`v1:qenc:<iv>:<authTag>:<ciphertext>`) with AAD `myraa:memory_approval_queue:v1` using a 256-bit key derived from `getPersistentServerSecret()`, plus an internal SHA-256 checksum and per-entry canonical `payloadHash` verification. Raw `oneTimeToken`s, memory text, and step-up PINs are never persisted in plaintext on disk (and PINs are never persisted in any form).
   - **Crash-Safe Atomic Writes & Backup Fallback:** Uses temp-file writes (`<file>.<pid>.<ts>.<rand>.tmp`) + atomic rename (with Windows `EPERM`/`EBUSY` copy+unlink fallback, mirroring [MemoryStore.ts](file:///d:/SORA%20AI/Sora%20AI/backend/memory/MemoryStore.ts#L138)), while maintaining a verified `.bak` snapshot of the previous clean state.
2. **Synchronous Hydration & Write-Through Commit in [GoverningMemoryGate.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/GoverningMemoryGate.ts#L67):**
   - `GoverningMemoryGate.getInstance()` enables `ApprovalQueueStore` by default (`_hydrateFromDisk()` at startup). Isolated unit test constructors (`new GoverningMemoryGate()`) remain RAM-only unless `{ queueFilePath }` or `{ queueStore }` is explicitly provided, preserving test isolation.
   - Synchronous atomic persistence (`_persistQueue()`) executes before mutating calls (`requestWrite`, `approveWrite`, `rejectWrite`, `cancelWrite`, `expireStale`) return, eliminating shutdown/restart race windows.
   - **Fail-Closed Recovery:** Recovered proposals retain `"pending_approval"` status and ownership/sensitivity/provenance metadata, and are **never** automatically approved. Cross-boot session IDs rotate cleanly (`_instanceBootId` comparison) while continuing to enforce strict `userId` ownership, RBAC, step-up authentication, and token verification (`sameBoot` sessions still strictly enforce `sessionId` binding).
   - **Rollback on Persistence Failure:** Failed disk writes during `requestWrite`, `rejectWrite`, or `cancelWrite` restore the prior snapshot (`QUEUE_PERSISTENCE_FAILED`).
3. **Full Lifecycle, Deduplication & Concurrency Guards:**
   - Explicit `MemoryWriteLifecycleStatus` (`pending_approval`, `approved`, `rejected`, `expired`, `cancelled`) persisted across restarts alongside terminal timestamps (`approvedAt`, `rejectedAt`, `expiredAt`, `cancelledAt`, `tokenConsumedAt`).
   - Added `cancelWrite()` ([GoverningMemoryGate.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/GoverningMemoryGate.ts#L1053)) and `POST /api/companion/memory/requests/:id/cancel` ([backend/server.ts](file:///d:/SORA%20AI/Sora%20AI/backend/server.ts#L1000)) behind full operator auth, RBAC, actor/session ownership, Emergency Stop, and Lockdown controls.
   - Coalesces duplicate unexpired active pending proposals matching `{ userId, action, payloadHash, expectedVersion, sessionId }` or `idempotencyKey`.
   - `_processing` lock + persisted `approved` / cleared `oneTimeToken` state prevents concurrent double-approvals and post-restart token replay.

---

## 2. Files Changed & Created

1. [backend/companion/ApprovalQueueStore.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/ApprovalQueueStore.ts) *(New)* — AES-256-GCM encrypted atomic disk persistence, `.tmp` interrupted-write cleanup, `.bak` fallback recovery, tamper/corruption quarantine + `SecurityAuditLogger` alerts, and `getHealth()` telemetry.
2. [backend/companion/GoverningMemoryTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/GoverningMemoryTypes.ts#L11) — Added `MemoryWriteLifecycleStatus`, `status`, `expiredAt`, `cancelledAt`, `statusReason`, `tokenConsumedAt`, and `idempotencyKey` fields (backward-compatible with existing types).
3. [backend/companion/GoverningMemoryGate.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/GoverningMemoryGate.ts#L67) — Integrated `ApprovalQueueStore`, `_hydrateFromDisk()`, `_persistQueue()`, duplicate pending deduplication, `cancelWrite()`, terminal state conflict guards, `_instanceBootId` session handling, `getPersistenceHealth()`, and disk cleanup in `clearAllRequests()`.
4. [backend/server.ts](file:///d:/SORA%20AI/Sora%20AI/backend/server.ts#L946) — Consolidated `reject` and `cancel` routes via `makeCloseRequestHandler`, adding `POST /api/companion/memory/requests/:id/cancel` and `/api/companion/memory/cancel/:id` with `409` conflict / `410` expiry / `403` RBAC+ownership / `503` ES / `423` Lockdown handling.
5. [backend/security/IntegrityMonitor.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/IntegrityMonitor.ts#L66) — Registered `"backend/companion/ApprovalQueueStore.ts"` in `DEFAULT_MONITORED_PATHS`.
6. [tests/integration/phase12_7_durable_memory_approval_queue.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase12_7_durable_memory_approval_queue.test.ts) *(New)* — 5 integration tests covering encrypted persistence, restart recovery, lifecycle state persistence & conflict prevention, concurrent/duplicate/replay protections, `.tmp` interruption + `.bak` fallback + full corruption quarantine + disk failure rollback, HTTP `/cancel` security, `IntegrityMonitor`, and `129 LIVE_TOOLS`.

---

## 3. Migration & Recovery Behavior

- **First Boot / Clean Start:** Missing `memory_approval_queue.enc` initializes an empty pending queue cleanly without error (`healthy: true`, `recoveredCount: 0`).
- **Legacy / Corrupted File Handling:** Unencrypted plaintext or malformed/tampered files fail AEAD/schema/hash checks fail-closed: primary file is quarantined (`<file>.corrupt.<ts>.<hex>`), a `CRITICAL` `DATA_ENCRYPTION_ERROR` / `APPROVAL_QUEUE_CORRUPTION` audit event is emitted, and recovery falls back to verified `.bak` if available (or starts fail-closed empty if both are unusable). Stale `.tmp` files from interrupted writes are cleaned up automatically on load while leaving intact `.enc` untouched.
- **Zero Auto-Approval:** Recovered proposals whose `expiresAt < now` transition directly to `"expired"` (`approved = false`, `oneTimeToken = ""`); valid pending proposals always restore with `approved === undefined`, `status: "pending_approval"`.

---

## 4. Test & Verification Results (Post-Final-Edit)

### TypeScript Check
- Command: `npx tsc --noEmit`
- Result: **PASS** (exit code `0`, `0` errors)

### Targeted Phase 12.2–12.7 Regression Run
- Command: `npx vitest run --fileParallelism=false --reporter=verbose tests/integration/phase12_7_durable_memory_approval_queue.test.ts tests/integration/phase12_6_memory_approval_workflow_ui.test.ts tests/integration/phase12_5_security_api_frontend_auth_hardening.test.ts tests/integration/phase12_4_api_recovery_security_closure.test.ts tests/integration/phase12_3_memory_architecture_write_routing.test.ts tests/integration/phase12_2_security_remediation.test.ts tests/unit/stage10_1_10_2_security_remediation.test.ts tests/unit/companion_core_phase1.test.ts tests/unit/memory.test.ts tests/integration/security_monitoring_and_alerts.test.ts tests/integration/automatic_containment_and_tamper_detection.test.ts tests/integration/stage8_security_boundary_audit.test.ts`
- Combined Result: **12 / 12 Test Files PASS; 233 / 233 Tests PASS** (`18.26s`)

| Test File | Passed / Total | Status | Scope Verified |
| :--- | :---: | :---: | :--- |
| `tests/integration/phase12_7_durable_memory_approval_queue.test.ts` | **5 / 5** | **PASS** | Encrypted persistence, restart recovery, lifecycle states, concurrency/dedup/replay, `.tmp`/`.bak`/corruption quarantine, `/cancel` RBAC, `IntegrityMonitor`, `129` tools |
| `tests/integration/phase12_6_memory_approval_workflow_ui.test.ts` | **10 / 10** | **PASS** | Human approval UI, `202` anti-optimistic handling, step-up challenge & workflows |
| `tests/integration/phase12_5_security_api_frontend_auth_hardening.test.ts` | **8 / 8** | **PASS** | Phase 12.5 `/api/security/*`, Phase 26 separation & `ProductionUxPanels` auth |
| `tests/integration/phase12_4_api_recovery_security_closure.test.ts` | **8 / 8** | **PASS** | Phase 12.4 proactive, recovery, integrity & containment protections |
| `tests/integration/phase12_3_memory_architecture_write_routing.test.ts` | **8 / 8** | **PASS** | Phase 12.3 cognitive routing, Brain API, KG isolation & DLP |
| `tests/integration/phase12_2_security_remediation.test.ts` | **14 / 14** | **PASS** | Phase 12.2 AI self-approval removal, route auth & WS DLP |
| `tests/unit/stage10_1_10_2_security_remediation.test.ts` | **19 / 19** | **PASS** | Governance proofs, session/actor binding, concurrent updates & Stage 10 invariants |
| `tests/unit/companion_core_phase1.test.ts` | **42 / 42** | **PASS** | Companion persona, `GoverningMemoryGate` & session ring buffer |
| `tests/unit/memory.test.ts` | **65 / 65** | **PASS** | Canonical `MemoryStore`, `MemoryManager`, deduplication & search |
| `tests/integration/security_monitoring_and_alerts.test.ts` | **18 / 18** | **PASS** | Security monitor, IDS & alerts REST |
| `tests/integration/automatic_containment_and_tamper_detection.test.ts` | **18 / 18** | **PASS** | Containment, integrity baseline & verify endpoints |
| `tests/integration/stage8_security_boundary_audit.test.ts` | **18 / 18** | **PASS** | Stage 8 SSRF, localhost guard, ES/Lockdown & `129` tools invariant |

---

## 5. Remaining Risks & Out-of-Scope Items

1. **Other RAM-Only Caches Noted in `BM-AUD-13`:** Phase 12.7 scoped durability to the pending approval queue (`GoverningMemoryGate` / `ApprovalQueueStore`). `SharedMemoryManager._processedMutations` (remote sync idempotency cache), `SharedAccountMemoryManager`, and stale assertions in legacy suites (`phase11_5`, `phase11_6`, `phase18`, `remote_websocket_resilience`) remain out of scope for separate follow-up work.
2. **Ephemeral Step-Up Challenges (`IdentityAuthManager`):** Active 5-minute step-up challenge PINs remain strictly RAM-only by design (never persisted on disk); after a server restart, operators complete a fresh step-up challenge to approve recovered sensitive-category proposals.
3. **Deferred Audit Findings (`BM-AUD-07` through `BM-AUD-12`):** Intentionally kept out of scope per Phase 12.7 rules.
