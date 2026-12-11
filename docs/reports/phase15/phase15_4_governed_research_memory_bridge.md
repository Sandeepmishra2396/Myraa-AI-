# Phase 15.4 — Governed Research-to-Memory Bridge

**Date:** 2026-12-11  
**Workspace:** `d:\SORA AI\Sora AI`  
**Phase Baselines:**  
- `docs/reports/phase15/phase15_1_autonomous_research_architecture_audit.md`  
- `docs/reports/phase15/phase15_2_research_security_hardening.md`  
- `docs/reports/phase15/phase15_3_browser_research_accuracy.md`  
**Final Verdict:** **PASS**

---

## 1. Executive Summary

A strictly governed **Research-to-Memory Bridge** has been implemented in `backend/research/ResearchMemoryBridge.ts` and exposed via authenticated `POST /api/research/propose-memory` in `backend/gateway/HttpGateway.ts`, routing verified research findings exclusively through MYRAA's canonical 4-tier memory governance architecture (`GoverningMemoryGate` → human operator approval → `ApprovedMemoryPersistenceAdapter` → `MemoryStore` / `MemoryVectorIndex` / `KnowledgeGraphCoordinator`).

- **TypeScript compilation:** `npx tsc --noEmit` exited with code `0` (`0` errors) after the final edit.
- **128 tests passed across 8 Vitest suites (`0` failed, `0` skipped):**
  - `tests/integration/phase15_4_governed_research_memory_bridge.test.ts` (`6` tests)
  - `tests/integration/stage2_intelligent_search_epistemic.test.ts` (`30` tests)
  - `tests/integration/comprehensive_security_suite.test.ts` (`40` tests)
  - `tests/unit/phase15_2_research_security_hardening.test.ts` (`14` tests)
  - `tests/integration/phase14_6_document_ingestion_integration.test.ts` (`2` tests)
  - `tests/unit/phase14_6_document_learning_bridge.test.ts` (`5` tests)
  - `tests/unit/phase15_3_browser_research_accuracy.test.ts` (`13` tests)
  - `tests/integration/stage8_security_boundary_audit.test.ts` (`18` tests)
- **Constraints preserved:**
  - **129 unique `LIVE_TOOLS`** preserved in `backend/ai/GeminiSessionFactory.ts` (verified by `phase15_4`, `phase15_3`, `phase15_2`, and `stage8`).
  - No new database, approval gate, or Knowledge Graph created.
  - Strictly zero pre-approval writes to `MemoryStore`, `MemoryVectorIndex`, or `KnowledgeGraphStore`.
  - Phase 15.5 (Knowledge Graph sync, contradiction lifecycle, and scheduled freshness re-verification) was not implemented.

---

## 2. Implemented Capabilities & Security Enforcements

### 2.1 `backend/research/ResearchMemoryBridge.ts`
- **Hydration & Bounds:** Evaluates `ResearchClaim[]` directly or hydrates from `SynthesizedResearchResult` (`epistemicSummary`, `contradictions`, `citations`) or active `advancedResearchCoordinator.getSession(sessionId)`, bounded by `MAX_RESEARCH_PROPOSALS_PER_REQUEST` (`15`).
- **Pre-Flight Actor & System Gate (`_assertActorAndSystemActive`):**
  - Requires authenticated `ownerId`, blocks `guest` and `read_only` roles (`FORBIDDEN_ROLE`), and fails closed on `EmergencyStopCoordinator` (`EMERGENCY_STOP_ACTIVE`) or `LOCKDOWN` (`SECURITY_LOCKDOWN_ACTIVE`).
- **Strict Epistemic & Security Eligibility Screening (`_screenClaimEligibility`):**
  - Accepts **ONLY** claims with `verificationStatus` in `{"VERIFIED_CONCLUSION", "CORROBORATED"}`, `confidence >= 0.70` (`MIN_RESEARCH_PROPOSAL_CONFIDENCE`), valid verbatim `evidence`, SSRF-safe `http:`/`https:` `sourceUrl`, and zero unresolved `HIGH`/`CRITICAL` contradictions (and not superseded by a contradicting claim).
  - **Rejects:** `HYPOTHESIS`, `UNKNOWN` sourceType, `CONTRADICTED`, `INSUFFICIENT_EVIDENCE`, `UNVERIFIED`, `< 0.70` confidence, `source.injectionDetected === true`, `DLP_SECRET_REJECTED` (secrets/tokens/API keys across claim, evidence, title, URLs), and `PROMPT_INJECTION_BLOCKED` (injection patterns or embedded `<<<UNTRUSTED...>>>` delimiter spoofing), logging security blocks to `SecurityAuditLogger`.
- **Canonical `research_knowledge` Candidate & Provenance Preservation:**
  - Maps eligible claims into atomic `EnhancedMemory` candidates with:
    - `category: "fact"`, `knowledgeType: "research_knowledge"`, `source: "imported"`, `verificationStatus: "tool_verified"`
    - `memoryScope: "project"` (with validated `projectId`) or `"owner"`
    - `sourceProvenance`: `sourceType: "research_source"`, `reference: canonicalUrl`, `evidence: <verbatim excerpt>`, `extractedAt: <fetched ISO timestamp>`, `epistemicOrigin: "externally_verified"`, and SHA-256 `contentHash` (64-char hex digest)
    - `structuredAttributes`: `citationId`, `sourceUrl`, `canonicalUrl`, `sourceTitle`, `sourceType`, `publishedAt` (when known), `fetchedAt`, `extractedAt`, `contentHash`, `verificationStatus`, `epistemicLabel`, `sourceReliability` metrics, and `version`.
- **Quality & Scoped Deduplication (`MemoryQualityValidator` + `MemoryDeduplicator`):**
  - Runs `memoryQualityValidator.validateExtractedCandidate(..., { expectedOwnerId, expectedProjectId })`.
  - Prevents intra-batch duplicates via `normalizedDuplicateSimilarity >= 0.90` and calls `findSimilarSemantic()` scoped to compatible `ownerId` / `projectId`:
    - Exact duplicates in the same scope are skipped (`duplicatesSkipped`, tracked in `comparisons`).
    - Conflicting claims attach `relationships.contradicts` and `dedupHint: { match: "conflict", requiresHumanReview: true }`.
    - Similar overlaps attach `dedupHint: { match: "similar", requiresHumanReview: true }`.
- **Exclusive `GoverningMemoryGate` Routing:**
  - Submits every eligible candidate via `governingMemoryGate.requestWrite(...)` and verifies `status === "pending_approval"` and `approved === undefined`. Never invokes `MemoryStore.save`, `MemoryVectorIndex`, or `KnowledgeNodeStore` directly.

### 2.2 `POST /api/research/propose-memory` (`backend/gateway/HttpGateway.ts`)
- **Middlewares & Pre-Flight:** Enforces `requireLocalhost`, `requireAuthenticatedClient`, `requireLlmRateLimit("research:propose_memory", "standard")`, and `assertResearchOrBrowserAccess(..., "write")` (`403` for `guest`/`read_only`, `503` during Emergency Stop, `423` during `LOCKDOWN`).
- **Spoofed-Trust Rejection (`HTTP 403 SPOOFED_TRUST_REJECTED`):** Rejects and audits any client-supplied `approved`, `isStepUpAuthenticated`, `autoApprove`, `bypassApproval`, `ownerId`, `actorId`, `userId`, `role`, or `verificationStatus`.
- **Authoritative Project Scope Validation:** Validates `projectId`/`projectName` consistency (`400` on conflict) and verifies ownership/existence via `resolveAuthoritativeProjectScope()` (`403` cross-user, `404` unknown project).
- **Safe Output & Status Codes:** Returns **HTTP 202** when `result.status === "pending_approval"` (`requestIds` + sanitized `proposals`, stripping raw `requests` / `oneTimeToken`), or **HTTP 200** when `result.status === "no_candidates"`, passed through `outputDataFirewall.sanitizeResult()`.

---

## 3. Changed & Added Files

### Source Files (3)
1. `backend/research/ResearchMemoryBridge.ts` *(new)*
2. `backend/research/index.ts` *(updated — exports `researchMemoryBridge`, `ResearchMemoryBridge`, constants, and types)*
3. `backend/gateway/HttpGateway.ts` *(updated — added `POST /api/research/propose-memory`)*

### Test Files (1)
1. `tests/integration/phase15_4_governed_research_memory_bridge.test.ts` *(new — 6 comprehensive unit & HTTP integration tests)*

---

## 4. Verification Results (Executed After Final Edit)

- **TypeScript (`npx tsc --noEmit`):** Exit code `0` (`0` errors).
- **Vitest Run (`npx vitest run --fileParallelism=false ...`):** Exit code `0` — **8 passed (8), 128 tests passed (128), 0 failed, 0 skipped** (`Duration 13.47s`):
  - `tests/integration/phase15_4_governed_research_memory_bridge.test.ts` — `6 passed` (`298ms`)
  - `tests/integration/stage2_intelligent_search_epistemic.test.ts` — `30 passed` (`4097ms`)
  - `tests/integration/comprehensive_security_suite.test.ts` — `40 passed` (`327ms`)
  - `tests/unit/phase15_2_research_security_hardening.test.ts` — `14 passed` (`274ms`)
  - `tests/integration/phase14_6_document_ingestion_integration.test.ts` — `2 passed` (`219ms`)
  - `tests/unit/phase14_6_document_learning_bridge.test.ts` — `5 passed` (`192ms`)
  - `tests/unit/phase15_3_browser_research_accuracy.test.ts` — `13 passed` (`144ms`)
  - `tests/integration/stage8_security_boundary_audit.test.ts` — `18 passed` (`83ms`)

---

## 5. Honest Verdict & Scope Disclosure

**Verdict: PASS**

- All 8 Phase 15.4 functional and security requirements are implemented, type-checked with zero errors, and verified by `128/128` passing tests across the Phase 15.4 integration suite and 7 related research, governance, document-learning, and security suites.
- **Verification Scope Disclosure:** Tests exercised an in-memory `IsolatedMemoryStore` (preserving real `MemoryPersistenceContext`, `ApprovedMemoryPersistenceAdapter`, and `GoverningMemoryGate` token/proof enforcement without mutating on-disk `data/memories.json`) and mocked `isSsrfSafeUrl` for unit fixture URLs. Unrelated suites outside research/memory/security were not executed.
- **Next Phase:** Codebase is ready for **Phase 15.5** (Knowledge Graph / contradiction lifecycle / scheduled freshness re-verification / UI integration) when requested.
