# Phase 14.4 — Secure Proposal Editing & Governance Report

**Date:** 2026-12-10  
**Scope:** Prompt-Based Knowledge Learning — Phase 14.4 (Authenticated Proposal Editing, Re-Validation, Cryptographic Hash Re-Binding, Before/After Diff & Conflict Review UI)  
**Overall Phase 14.4 Verdict:** **PASS**  
**Verification Scope:** Offline execution (`GEMINI_API_KEY=""`, `SORA_API_KEY=""`, isolated temp `MYRAA_DATA_DIR` / `APPDATA`). Live external Gemini API calls were not run in this phase.

---

## 1. Phase 14.4 Objectives & Architecture Reuse

Building strictly upon the existing Phase 12–13 governance and persistence pipeline (`GoverningMemoryGate` -> `ApprovalQueueStore` -> `ApprovedMemoryPersistenceAdapter` -> `MemoryStore`) and Phases 14.1–14.3:

- **Zero Parallel Database or Second Approval Gate:** All edits flow through the canonical `GoverningMemoryGate.approveWrite(requestId, token, context, payloadOverride)` path and `POST /api/companion/memory/requests/:id/approve`.
- **Tamper Resistance Preserved First:** Prior to Phase 14.4, `GoverningMemoryGate.approveWrite()` compared `computePayloadHash(payloadOverride)` against the pre-edit `request.payloadHash`, blocking legitimate operator edits with `PAYLOAD_TAMPERED`. Now, `approveWrite()` FIRST verifies integrity of the stored `request.proposedMemory` against stored `request.payloadHash` (failing closed with `PAYLOAD_TAMPERED` if RAM or disk storage was corrupted even when `modifiedMemory` is provided), and ONLY then validates and applies authenticated operator edits.
- **Re-Validation Before Hash Recomputation & Proof Minting:**
  - Restricts editing strictly to `CREATE` and `UPDATE` actions (`EDIT_FORBIDDEN` for `DELETE`, `ARCHIVE`, `MERGE`).
  - Blocks client trust/governance keys (`approved`, `isStepUpAuthenticated`, `autoApprove`, `bypassApproval`, `actorId`, `role`, `payloadHash`, `oneTimeToken`) and immutable identity/scope/version fields (`id`, `ownerId`, `userId`, `projectId`, `memoryScope`, `sessionId`, `deviceId`, `governanceReference`, `source`, `provenance`, `createdAt`, `version`, `verificationStatus`, `relationships`, `mergeSourceId`, `supersededBy`, `supersedes`) with `EDIT_FORBIDDEN`.
  - Blocks downgrades from sensitive categories (`identity`, `credentials`, `behavior`, `command_pattern`) with `CATEGORY_DOWNGRADE_FORBIDDEN`, and enforces genuine Step-Up (`STEP_UP_REQUIRED`) BEFORE consuming `oneTimeToken` whenever pre-edit OR post-edit category is sensitive.
  - Re-screens all edited fields (`text`, `summary`, `key`, `confidenceBasis`, `tags`, `structuredAttributes`, `cognitiveMeta`) through `OutputDataFirewall` DLP secret checks (`DLP_SECRET_REJECTED`) and `ContentSanitizer` prompt-injection scanning (`PROMPT_INJECTION_BLOCKED`).
  - Re-validates the edited payload with `MemoryQualityValidator.validateMemory()` (`VALIDATION_FAILED`) before consuming `oneTimeToken`, mutating `request.proposedMemory`, refreshing `dedupHint` via `findSimilarSemantic()`, recording non-secret `editHistory` attribution, recomputing `request.payloadHash`, persisting the updated queue entry, and minting an HMAC-SHA256 `GovernanceProof` bound to the new hash.
- **Dashboard Diff, Conflict Review & Inline Editing:** `MemoryApprovalDashboard.tsx` and `GET /api/companion/memory/requests` now provide owner-isolated `targetPreview` (for `UPDATE`/`MERGE`/`ARCHIVE`/`DELETE`) and `matchedMemoryPreview` (for `dedupHint`), side-by-side Before vs After field diffs, conflict record previews, and an inline proposal editor supporting Step-Up retry without losing edits.

---

## 2. Files Created and Extended

### Extended
- `backend/companion/GoverningMemoryTypes.ts` — Added `editHistory`, `targetPreview`, and `matchedMemoryPreview` optional fields on `MemoryWriteRequest` (and inherited `PublicMemoryWriteRequest`).
- `backend/companion/GoverningMemoryGate.ts` — Added `_prepareOperatorEdit()`, expanded `_screenMemoryContent()` to cover `summary`, `confidenceBasis`, `tags`, and `structuredAttributes`, preserved pre-edit `currentHash !== request.payloadHash` tamper protection, added post-edit sensitive-category step-up enforcement, refreshed `dedupHint`, recorded non-secret `editHistory` (`editedAt`, `editedBy`, `changedFields`, `previousPayloadHash`, `newPayloadHash`), recomputed `request.payloadHash`, and bound `GovernanceProof` to the edited payload.
- `backend/memory/ApprovedMemoryPersistenceAdapter.ts` — Preserved `proposed.category` updates in canonical `UPDATE` persistence (after `CATEGORY_DOWNGRADE_FORBIDDEN` enforcement).
- `backend/server.ts` — Enriched `GET /api/companion/memory/requests` with owner-isolated `targetPreview` and `matchedMemoryPreview` passed through `outputDataFirewall.sanitizeResult()`; extended `POST /api/companion/memory/requests/:id/approve` (`handleApprove`) step-up check for post-edit `modifiedMemory` categories and mapped `DLP_SECRET_REJECTED`/`PROMPT_INJECTION_BLOCKED`/`VALIDATION_FAILED` to `422` and `EDIT_FORBIDDEN`/`CATEGORY_DOWNGRADE_FORBIDDEN` to `403`.
- `frontend/components/memory/MemoryApprovalDashboard.tsx` — Added `buildSafeModifiedMemoryPayload()` and `buildProposalDiffSummary()`, stripped `FORBIDDEN_CLIENT_TRUST_KEYS` inside `modifiedMemory` in `buildSafeApprovalBody()`, added `modifiedMemory` support to `approveMemoryProposalWorkflow()`, and rendered inline proposal editing controls, Before vs After diff panels, and conflict existing-record previews.

### Created
- `tests/unit/phase14_4_governance_proposal_editing.test.ts` — 10 unit tests covering proposal edits, hash re-binding, `GovernanceProof` verification, DLP/injection/quality failures, preserved `PAYLOAD_TAMPERED` checks, immutable field & trust-key rejection, sensitive category downgrade & step-up escalation, cross-actor/session/RBAC/Emergency Stop/Lockdown fail-closed guards, UI diff/sanitization helpers, and `129 LIVE_TOOLS`.
- `tests/integration/phase14_4_approval_editing_ui_integration.test.ts` — 4 HTTP + UI integration tests covering owner-isolated `targetPreview`/`matchedMemoryPreview` enrichment, end-to-end edited `UPDATE` approval, `422` edit rejection & `403 -> step-up PIN -> 200` sensitive category escalation, Emergency Stop (`503`) / Security Lockdown (`423`), and SSR rendering of Before vs After diffs and conflict previews.
- `docs/reports/phase14/phase14_4_governance_proposal_editing.md` — This report.

---

## 3. Verification Commands & Observed Results

Executed sequentially in an isolated temporary directory (`MYRAA_DATA_DIR`, `APPDATA` set to fresh `$env:TEMP` dir, `GEMINI_API_KEY=""`, `SORA_API_KEY=""`, `--fileParallelism=false`):

```powershell
npx tsc --noEmit
npx vitest run tests/unit/phase14_4_governance_proposal_editing.test.ts tests/integration/phase14_4_approval_editing_ui_integration.test.ts tests/unit/phase14_2_learning_intent_scope.test.ts tests/integration/phase14_2_brain_learning_scope_integration.test.ts tests/unit/phase14_3_prompt_knowledge_extractor.test.ts tests/integration/phase14_3_multi_candidate_learning_integration.test.ts tests/unit/companion_core_phase1.test.ts tests/unit/stage10_1_10_2_security_remediation.test.ts tests/unit/memory.test.ts tests/integration/phase12_3_memory_architecture_write_routing.test.ts tests/integration/phase12_6_memory_approval_workflow_ui.test.ts tests/integration/phase12_7_durable_memory_approval_queue.test.ts tests/integration/phase13_1_structured_knowledge_schema.test.ts tests/integration/phase13_2_memory_quality_lifecycle_engine.test.ts tests/integration/phase13_4_lifecycle_audit_attribution_crash_recovery.test.ts tests/integration/phase13_7_memory_consolidation_conflict_completion.test.ts tests/integration/phase13_9_knowledge_graph_sync_integrity_closure.test.ts tests/integration/phase13_10_governance_metadata_sensitive_merge_closure.test.ts tests/integration/phase13_11_brain_integration_e2e_acceptance.test.ts tests/integration/prompt_injection_and_data_protection.test.ts tests/integration/comprehensive_security_suite.test.ts --fileParallelism=false
```

### Observed Summary
- **TypeScript (`npx tsc --noEmit`):** Exit code `0` (zero errors).
- **Vitest Run:** `Test Files  21 passed (21)` | `Tests  326 passed (326)` | Duration `33.60s`.
- **`LIVE_TOOLS` Invariant:** `129` unique declarations verified (`tests/unit/phase14_4_governance_proposal_editing.test.ts` and `tests/integration/phase12_6_memory_approval_workflow_ui.test.ts`).

| Test File | Passed / Total |
|---|---|
| `tests/unit/phase14_4_governance_proposal_editing.test.ts` | 10 / 10 |
| `tests/integration/phase14_4_approval_editing_ui_integration.test.ts` | 4 / 4 |
| `tests/unit/phase14_2_learning_intent_scope.test.ts` | 15 / 15 |
| `tests/integration/phase14_2_brain_learning_scope_integration.test.ts` | 3 / 3 |
| `tests/unit/phase14_3_prompt_knowledge_extractor.test.ts` | 5 / 5 |
| `tests/integration/phase14_3_multi_candidate_learning_integration.test.ts` | 3 / 3 |
| `tests/unit/companion_core_phase1.test.ts` | 42 / 42 |
| `tests/unit/stage10_1_10_2_security_remediation.test.ts` | 19 / 19 |
| `tests/unit/memory.test.ts` | 65 / 65 |
| `tests/integration/phase12_3_memory_architecture_write_routing.test.ts` | 8 / 8 |
| `tests/integration/phase12_6_memory_approval_workflow_ui.test.ts` | 10 / 10 |
| `tests/integration/phase12_7_durable_memory_approval_queue.test.ts` | 5 / 5 |
| `tests/integration/phase13_1_structured_knowledge_schema.test.ts` | 8 / 8 |
| `tests/integration/phase13_2_memory_quality_lifecycle_engine.test.ts` | 37 / 37 |
| `tests/integration/phase13_4_lifecycle_audit_attribution_crash_recovery.test.ts` | 7 / 7 |
| `tests/integration/phase13_7_memory_consolidation_conflict_completion.test.ts` | 5 / 5 |
| `tests/integration/phase13_9_knowledge_graph_sync_integrity_closure.test.ts` | 5 / 5 |
| `tests/integration/phase13_10_governance_metadata_sensitive_merge_closure.test.ts` | 4 / 4 |
| `tests/integration/phase13_11_brain_integration_e2e_acceptance.test.ts` | 5 / 5 |
| `tests/integration/prompt_injection_and_data_protection.test.ts` | 26 / 26 |
| `tests/integration/comprehensive_security_suite.test.ts` | 40 / 40 |

---

## 4. Remaining Out-of-Scope Work

- **Phase 14.5 (Content Rollback):** Before/after content snapshot storage and governed rollback proposals remain intentionally unimplemented in this phase.
- **Phase 14.6 (Document Ingestion):** File/Markdown/document learning ingestion remains reserved for Phase 14.6.
