# Phase 14.5 — Knowledge Versioning & Governed Rollback Report

**Date:** 2026-12-10  
**Scope:** Prompt-Based Knowledge Learning — Phase 14.5 (Bounded Immutable Content Snapshots, Version Comparison, `proposeRollback()`, `ROLLBACK` Lifecycle Action, Governed Rollback Pipeline & Audit Attribution)  
**Overall Phase 14.5 Verdict:** **PASS**  
**Verification Scope:** Offline execution (`GEMINI_API_KEY=""`, `SORA_API_KEY=""`, isolated temp `MYRAA_DATA_DIR` / `APPDATA`). Live external Gemini API calls were not run in this phase. Phase 14.6 (document ingestion) was not started.

---

## 1. Architecture & Reuse Summary

Building directly on the existing canonical `MemoryStore` (`memories.json`, AES-256-GCM at rest), `MemoryLifecycleEngine`, `MemoryLifecycleHistory` (`memory_lifecycle_history.jsonl`), `GoverningMemoryGate` (`ApprovalQueueStore`), `ApprovedMemoryPersistenceAdapter`, and `MemoryPersistenceContext`:

1. **Bounded, Immutable Pre-Mutation Content Snapshots (`backend/memory/MemoryVersioning.ts` + `MemoryStore.ts` + `ApprovedMemoryPersistenceAdapter.ts`):**
   - Added `MemoryVersionSnapshot` and `versionHistory?: MemoryVersionSnapshot[]` on canonical `EnhancedMemory` (`backend/memory/MemoryTypes.ts`, mirrored in `frontend/lib/memoryTypes.ts`).
   - Before any approved `UPDATE`, `ARCHIVE`, `MERGE`, `ROLLBACK`, or `exact`/`similar` in-place `CREATE` update mutates an existing memory record inside `ApprovedMemoryPersistenceAdapter._applyMemoryMutation()`, `appendMemoryVersionSnapshot()` captures a SHA-256 integrity-hashed snapshot (`snapshotHash` computed via `computeCanonicalPayloadHash`) containing `version`, `text`, `category`, `key`, `summary`, `importance`, `confidence`, `confidenceScore`, `confidenceBasis`, `verificationStatus`, `knowledgeType`, `tags`, `status`, `expiresAt`, `projectId`, `memoryScope`, `source`, `sourceProvenance`, `relationships`, `structuredAttributes` (without recursive `versionHistory`), `entityRefs`, `cognitiveMeta`, `updatedAt`, `capturedAt`, and attribution (`capturedReason`, `capturedBy`, `approvedBy`, `requestId`, `proofId`).
   - Enforces bounded storage (`MAX_VERSION_SNAPSHOTS = 10` per record), prevents nested recursive `versionHistory`, preserves existing snapshots across `MemoryStore.migrateRecord()`, and verifies integrity via `verifyMemorySnapshotIntegrity()` (`SNAPSHOT_TAMPERED` on mismatch).
2. **Version History & Current-vs-Previous Comparison (`MemoryLifecycleEngine` + `HttpGateway.ts`):**
   - Added `MemoryLifecycleEngine.getVersionHistory()` and `MemoryLifecycleEngine.compareVersions()` (`listMemoryVersions()` / `compareMemoryVersions()`), enforcing owner isolation (`UNAUTHORIZED_MEMORY_OWNER`), project scope (`PROJECT_SCOPE_CONFLICT`), and sensitive-category step-up (`STEP_UP_REQUIRED`), and verifying snapshot integrity before returning comparisons.
   - Exposed `GET /api/memories/:id/versions` and `GET /api/memories/:id/versions/compare` in `backend/gateway/HttpGateway.ts` behind `requireAuthenticatedClient`, `assertSystemNotHalted` (`503` Emergency Stop / `423` Lockdown), `resolveAuthoritativeProjectScope`, sensitive step-up (`403`), and `outputDataFirewall.sanitizeResult()`.
3. **`proposeRollback()` & `ROLLBACK` Lifecycle Action (`MemoryLifecycleEngine` + `GoverningMemoryGate` + `ApprovedMemoryPersistenceAdapter`):**
   - Added `"ROLLBACK"` to `LifecycleAction` (`MemoryLifecycleEngine.ts`) and `MemoryWriteAction` (`GoverningMemoryTypes.ts`, `MemoryPersistenceContext.ts`).
   - `MemoryLifecycleEngine.proposeRollback()` validates owner/project authorization, read-only RBAC blocking (`FORBIDDEN_ROLE`), `expectedVersion` optimistic concurrency (`STALE_RECORD_CONFLICT`), target snapshot existence (`ROLLBACK_VERSION_NOT_FOUND`), cryptographic snapshot integrity (`SNAPSHOT_TAMPERED`), and sensitive-category downgrade blocking (`CATEGORY_DOWNGRADE_FORBIDDEN`), then routes exclusively through `GoverningMemoryGate.requestWrite({ action: "ROLLBACK", rollbackMeta, expectedVersion, ... })` — **zero direct `MemoryStore` writes**.
   - `GoverningMemoryGate` keeps `"ROLLBACK"` pending human approval even when `auto_approve_high_confidence` is enabled (`requiresConflictOrMergeReview = true`), forbids inline `modifiedMemory` edits on `"ROLLBACK"` (`EDIT_FORBIDDEN`), enforces `expectedVersion` and `STEP_UP_REQUIRED` on `approveWrite()`, and persists the approval queue entry durably across restarts (`ApprovalQueueStore`).
   - `ApprovedMemoryPersistenceAdapter._applyMemoryMutation()` verifies target ownership, `expectedVersion`, `snapshotHash` integrity, `SNAPSHOT_MISMATCH`, sensitive downgrade, and project boundary before capturing the pre-rollback current version into `versionHistory`, restoring snapshot fields cleanly into `version + 1`, and recording a non-secret `"ROLLBACK"` event in `MemoryLifecycleHistory` (with `ownerId`, `actorId`, `approverActorId`, `fromVersion`, `toVersion`, `restoredFromVersion`, `snapshotHash` — zero plaintext memory `text` in `memory_lifecycle_history.jsonl`).
4. **REST, Brain Learning & Dashboard Alignment:**
   - Added `POST /api/memories/:id/rollback` (`202 pending_approval`, `403 SPOOFED_TRUST_REJECTED`, `409 STALE_RECORD_CONFLICT`, `404`, `422`, `503`/`423`).
   - Updated `POST /api/brain/learn` (`knowledge_rollback`): preserves non-mutating `"deferred"` response when no `memoryId` is specified (preserving Phase 14.2 contract) and proposes a governed `"ROLLBACK"` when `body.memoryId` is explicitly supplied.
   - Updated `backend/server.ts` (`GET /api/companion/memory/requests`, `resolveEffectivePendingCategory`) and `frontend/components/memory/MemoryApprovalDashboard.tsx` to render `"ROLLBACK"` badges and `Current Stored Record (vN) -> Rollback Target (vM)` comparison panels without exposing inline edit controls on rollback proposals.

---

## 2. Files Created and Extended

### Created
- `backend/memory/MemoryVersioning.ts` — `MAX_VERSION_SNAPSHOTS = 10`, `computeMemorySnapshotHash()`, `verifyMemorySnapshotIntegrity()`, `cloneVersionSnapshot()`, `buildMemoryVersionSnapshot()`, `appendMemoryVersionSnapshot()`, `findSnapshotByVersion()`, `getLatestPreviousSnapshot()`, `listMemoryVersions()`, `compareMemoryVersions()`.
- `tests/unit/phase14_5_knowledge_versioning_rollback.test.ts` — 7 unit tests covering snapshot capture & `MAX_VERSION_SNAPSHOTS` bounding, version comparison, `proposeRollback()` -> human approval -> `ROLLBACK` lifecycle event without plaintext text leakage, `expectedVersion` stale conflict guards, `SNAPSHOT_TAMPERED` detection, owner/project/RBAC/step-up/Emergency Stop/Lockdown isolation, restart/crash recovery, and `129 LIVE_TOOLS`.
- `tests/integration/phase14_5_versioning_rollback_integration.test.ts` — 4 HTTP + UI integration tests covering E2E `POST /api/memories` -> `PATCH` -> `/versions` -> `/versions/compare` -> `/rollback` -> `approveMemoryProposalWorkflow()` -> `/lifecycle-history`, project isolation across `/versions`/`/versions/compare`/`/rollback`, auth/RBAC/spoofing/stale-version/step-up/ES/Lockdown/Brain `/api/brain/learn` rollback, and `MemoryApprovalDashboard` SSR diff rendering for `ROLLBACK`.
- `docs/reports/phase14/phase14_5_knowledge_versioning_rollback.md` — This report.

### Extended
- `backend/memory/MemoryTypes.ts` & `frontend/lib/memoryTypes.ts` — Added `MemoryVersionSnapshot` and `EnhancedMemory.versionHistory`.
- `backend/memory/MemoryStore.ts` — Preserved validated bounded `versionHistory` in `migrateRecord()`.
- `backend/companion/GoverningMemoryTypes.ts` — Added `"ROLLBACK"` to `MemoryWriteAction` & `GovernanceProofPayload`, and `rollbackMeta` to `MemoryWriteRequest`.
- `backend/memory/MemoryPersistenceContext.ts` — Added `"ROLLBACK"` to `VALID_ACTIONS` and `MUTATION_ACTIONS_REQUIRING_TARGET`.
- `backend/memory/ApprovedMemoryPersistenceAdapter.ts` — Captured bounded pre-mutation snapshots on `UPDATE`/`ARCHIVE`/`MERGE`/`CREATE` in-place updates; implemented governed `ROLLBACK` mutation handler with integrity/version/ownership/category/project verification and non-secret `ROLLBACK` lifecycle transitions.
- `backend/companion/GoverningMemoryGate.ts` — Added `"ROLLBACK"` validation, snapshot integrity checks, sensitive-category enforcement, and human-review forcing (`requiresConflictOrMergeReview = true`) in `requestWrite()` / `_loadExistingTargetAndSource()` / `_resolveEffectiveCategory()`.
- `backend/memory/MemoryLifecycleEngine.ts` — Added `"ROLLBACK"` to `LifecycleAction`, implemented `getVersionHistory()`, `compareVersions()`, `proposeRollback()`, and `_assertAccess()`.
- `backend/gateway/HttpGateway.ts` — Added `GET /api/memories/:id/versions`, `GET /api/memories/:id/versions/compare`, `POST /api/memories/:id/rollback`, and explicit-`memoryId` rollback support on `POST /api/brain/learn`.
- `backend/server.ts` — Enabled `targetPreview` enrichment and sensitive category target lookup for `"ROLLBACK"` pending proposals.
- `frontend/components/memory/MemoryApprovalDashboard.tsx` — Added `"ROLLBACK"` action badge styling, `rollbackMeta` type & Current-vs-Target diff labels in `buildProposalDiffSummary()`.

---

## 3. Verification Commands & Observed Results

Executed in an isolated temporary directory (`MYRAA_DATA_DIR`, `APPDATA` set to fresh `$env:TEMP` directory, `GEMINI_API_KEY=""`, `SORA_API_KEY=""`, `--fileParallelism=false`):

```powershell
npx tsc --noEmit
npx vitest run tests/unit/phase14_5_knowledge_versioning_rollback.test.ts tests/integration/phase14_5_versioning_rollback_integration.test.ts tests/unit/phase14_4_governance_proposal_editing.test.ts tests/integration/phase14_4_approval_editing_ui_integration.test.ts tests/unit/phase14_2_learning_intent_scope.test.ts tests/integration/phase14_2_brain_learning_scope_integration.test.ts tests/unit/phase14_3_prompt_knowledge_extractor.test.ts tests/integration/phase14_3_multi_candidate_learning_integration.test.ts tests/unit/companion_core_phase1.test.ts tests/unit/stage10_1_10_2_security_remediation.test.ts tests/unit/memory.test.ts tests/integration/phase12_3_memory_architecture_write_routing.test.ts tests/integration/phase12_6_memory_approval_workflow_ui.test.ts tests/integration/phase12_7_durable_memory_approval_queue.test.ts tests/integration/phase13_1_structured_knowledge_schema.test.ts tests/integration/phase13_2_memory_quality_lifecycle_engine.test.ts tests/integration/phase13_3_lifecycle_durability_freshness_closure.test.ts tests/integration/phase13_4_lifecycle_audit_attribution_crash_recovery.test.ts tests/integration/phase13_7_memory_consolidation_conflict_completion.test.ts tests/integration/phase13_9_knowledge_graph_sync_integrity_closure.test.ts tests/integration/phase13_10_governance_metadata_sensitive_merge_closure.test.ts tests/integration/phase13_11_brain_integration_e2e_acceptance.test.ts tests/integration/prompt_injection_and_data_protection.test.ts tests/integration/comprehensive_security_suite.test.ts --fileParallelism=false
```

### Observed Results
- **TypeScript (`npx tsc --noEmit`):** Exit code `0` (zero errors).
- **Vitest Run:** `Test Files  24 passed (24)` | `Tests  348 passed (348)` | Duration `33.62s` (zero failures, zero skipped assertions).
- **`LIVE_TOOLS` Invariant:** `129` unique declarations verified.

| Test File | Passed / Total |
|---|---|
| `tests/unit/phase14_5_knowledge_versioning_rollback.test.ts` | 7 / 7 |
| `tests/integration/phase14_5_versioning_rollback_integration.test.ts` | 4 / 4 |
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
| `tests/integration/phase13_3_lifecycle_durability_freshness_closure.test.ts` | 11 / 11 |
| `tests/integration/phase13_4_lifecycle_audit_attribution_crash_recovery.test.ts` | 7 / 7 |
| `tests/integration/phase13_7_memory_consolidation_conflict_completion.test.ts` | 5 / 5 |
| `tests/integration/phase13_9_knowledge_graph_sync_integrity_closure.test.ts` | 5 / 5 |
| `tests/integration/phase13_10_governance_metadata_sensitive_merge_closure.test.ts` | 4 / 4 |
| `tests/integration/phase13_11_brain_integration_e2e_acceptance.test.ts` | 5 / 5 |
| `tests/integration/prompt_injection_and_data_protection.test.ts` | 26 / 26 |
| `tests/integration/comprehensive_security_suite.test.ts` | 40 / 40 |

---

## 4. Next Phase Note

- **Phase 14.6 (Document Ingestion):** Safe Markdown/text/document ingestion into multi-candidate `GoverningMemoryGate` proposals remains cleanly deferred to Phase 14.6.
