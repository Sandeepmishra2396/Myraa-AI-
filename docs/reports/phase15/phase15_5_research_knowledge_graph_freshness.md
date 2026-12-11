# Phase 15.5 — Research Knowledge Graph & Freshness Integration

**Verdict:** **PASS**

## 1. Summary

Phase 15.5 integrates approved `research_knowledge` memories cleanly into MYRAA's governed Personal Knowledge Graph pipeline, enforces strict governance over direct Knowledge Graph writes, connects `KnowledgeManager.checkFreshness()` with `MemoryFreshnessEngine` (30-day research staleness cadence + contradiction detection), wires read-only scheduled re-verification sweeps in `TaskScheduler` that raise human-approved `UPDATE` / `MARK_CONTRADICTED` proposals through `GoverningMemoryGate`, and upgrades `AdaptiveContextRetriever` to surface approved research knowledge with freshness metadata and strict project/owner isolation.

All invariants held across every run:
- **Zero new databases, approval gates, or separate Knowledge Graphs** (reused `MemoryStore`, `KnowledgeGraphCoordinator`/`KnowledgeGraphMemoryBridge`/`KnowledgeGraphStore`, `MemoryFreshnessEngine`, `TaskScheduler`, `GoverningMemoryGate`, `ApprovedMemoryPersistenceAdapter`, and `AdaptiveContextRetriever`).
- **Zero silent overwrites or automatic memory updates** (all re-verification `UPDATE` and `MARK_CONTRADICTED` transitions require explicit human confirmation in `GoverningMemoryGate`).
- **129 unique `LIVE_TOOLS` declarations** preserved in `backend/ai/GeminiSessionFactory.ts`.
- **Phase 15.6 not started.**

---

## 2. Implemented Changes & Changed Files

### Production Modules
1. **[`backend/knowledge/KnowledgeGraphMemoryBridge.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/knowledge/KnowledgeGraphMemoryBridge.ts)**
   - Fixed constructor isolation bug when callers supply isolated `(nodeStore, edgeStore)` instances without a 5th `relationshipResolver` parameter (previously defaulted to the global `knowledgeRelationshipResolver` singleton backed by `knowledgeEdgeStore`).
   - Enriched `RESEARCH_CLAIM` anchor node synchronization in `_upsertMemoryAnchorNode()`: preserves `canonicalUrl`, `sourceUrl`, `citationId`, `publishedAt`, `fetchedAt`, `contentHash`, `sourceReliabilityComposite`, `epistemicLabel`, `contradicted`, and `needsRevalidation` attributes; assigns `"RESEARCH_EVIDENCE"` provenance for `research_knowledge`.
   - Added `_ensureScopedResearchSourceNode()` and automatic `RESEARCH_CLAIM -[SUPPORTED_BY]-> SOURCE` relationship materialization during `syncFromCanonicalMemories()` within strict `(ownerId, projectId, deviceId, sessionId)` scopes.
   - Preserves `CONTRADICTS` edge linking between conflicting scoped `RESEARCH_CLAIM` nodes cleanly across `fullReconcile` updates and `MARK_CONTRADICTED` lifecycle transitions.

2. **[`backend/knowledge/KnowledgeGraphResearchBridge.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/knowledge/KnowledgeGraphResearchBridge.ts)**
   - Blocked ungoverned direct KG mutations in `ingestResearchClaim()` and `ingestComparisonReport()` (`UNGOVERNED_KG_WRITE_FORBIDDEN` + `TOOL_BLOCKED` security audit log).
   - Added `proposeResearchClaim()` redirecting external claims through `researchMemoryBridge.proposeFromResearch()` into `GoverningMemoryGate` (`pending_approval`), so graph entities materialize solely via `KnowledgeGraphMemoryBridge` post-approval.

3. **[`backend/research/browser/ProposalIntegrationGate.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/research/browser/ProposalIntegrationGate.ts)**
   - Added `emergencyStopCoordinator` and `securityPolicyEngine` (`LOCKDOWN`) checks, rejected AI/system actor self-integration (`UNAUTHORIZED_SELF_APPROVAL`), applied `outputDataFirewall.sanitizeResult()` DLP redaction on `attributes`, `summary`, and `provenance`, and routed default-store `KNOWLEDGE` integration through `knowledgeGraphCoordinator.createNode()` for persisted/audited KG storage.

4. **[`backend/memory/MemoryFreshnessEngine.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/memory/MemoryFreshnessEngine.ts)**
   - Added exported `RESEARCH_KNOWLEDGE_STALE_DAYS = 30` and `"research_knowledge"` policy threshold (`staleAfterDays: 30`, `proposeReVerification: true`) while preserving standard `"fact"` threshold at `365` days.
   - Updated `_getThresholdForMemory()`, `assessFreshness()`, and `toFreshnessMetadata()` so `research_knowledge` claims become stale at 30+ days and set `needsReVerification: true` when stale (`>= 30d`), `status === "needs_revalidation"`, or contradicted (`verificationStatus === "contradicted"` or active `contradicts` links).

5. **[`backend/knowledge/KnowledgeTypes.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/knowledge/KnowledgeTypes.ts) & [`backend/knowledge/KnowledgeManager.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/knowledge/KnowledgeManager.ts)**
   - Extended `FreshnessReport` with `sourceType`, `isContradicted`, `staleCount`, `contradictedCount`, and `memoryMatches`.
   - Connected `KnowledgeManager.checkFreshness()` to evaluate canonical approved `research_knowledge` records via `MemoryFreshnessEngine` (with optional `ownerId` / `projectId` scope isolation) alongside `VectorStore` documents.

6. **[`backend/research/ResearchMemoryBridge.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/research/ResearchMemoryBridge.ts)**
   - Added read-only `proposeReverificationSweep()` detecting 30+ day stale and newly contradicted `research_knowledge` claims (via `MemoryFreshnessEngine`, same-scope `findSimilarSemantic()` conflicts, existing contradiction flags, and optional read-only `reverifyFn` or `advancedResearchCoordinator.epistemicQuery()`), deduplicating against already-pending `GoverningMemoryGate` requests, checking DLP/prompt-injection on updated text, and submitting governed `UPDATE` / `MARK_CONTRADICTED` (`verificationStatus: "contradicted"`) proposals with zero silent overwrites.

7. **[`backend/companion/CompanionTypes.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/companion/CompanionTypes.ts) & [`backend/companion/TaskScheduler.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/companion/TaskScheduler.ts)**
   - Added `"research_freshness_monitor"` `TaskType`, registered its read-only runner in `TaskScheduler` (respecting `EmergencyStopCoordinator` and `LOCKDOWN`), preserved runtime non-serializable hooks across `companionStore.saveTask()`, and added `triggerTask()` for deterministic execution.

8. **[`backend/memory/MemorySearch.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/memory/MemorySearch.ts) & [`backend/companion/AdaptiveContextRetriever.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/companion/AdaptiveContextRetriever.ts)**
   - Increased ranking freshness penalty weight on stale `research_knowledge` records (`1.25 * staleProbability`) in `MemorySearch.ts`.
   - Enforced approved-only (`verificationStatus !== "unverified"`) and strict project/owner isolation (blocking unmatching owners regardless of `includeShared`, and blocking project-scoped research on unscoped calls without matching `projectName`) in `AdaptiveContextRetriever.retrieveMemories()`.
   - Attached `isStale`, `ageDays`, `publishedAt`, `fetchedAt`, `canonicalUrl`, `citationId`, and `sourceReliabilityComposite` to `RetrievedMemoryItem` and rendered freshness status (`freshness: fresh (Nd)` / `[stale (Nd)]`), `[CONTRADICTION]`, `published` date, and citation URLs cleanly in `=== RELEVANT RESEARCH KNOWLEDGE ===` and `=== RELEVANT SOURCE REFERENCES ===`.

### Tests
- **New:** [`tests/integration/phase15_5_research_knowledge_graph_freshness.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase15_5_research_knowledge_graph_freshness.test.ts) (6 tests covering KG sync/relationships & restart recovery, ungoverned write blocking & `ProposalIntegrationGate` governance/DLP, 30+ day & contradiction freshness via `MemoryFreshnessEngine` & `KnowledgeManager.checkFreshness()`, `TaskScheduler` read-only sweep -> `UPDATE`/`MARK_CONTRADICTED` proposals -> human approval -> lifecycle history & KG sync, `AdaptiveContextRetriever` freshness & cross-project/owner isolation, and 129 `LIVE_TOOLS`).
- **Updated:** [`tests/integration/phase24_personal_knowledge_graph.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase24_personal_knowledge_graph.test.ts) (items 28 & 29 updated to assert `UNGOVERNED_KG_WRITE_FORBIDDEN` on direct `ingestResearchClaim()`, governed `ResearchMemoryBridge` -> `KnowledgeGraphMemoryBridge` `RESEARCH_CLAIM`/`SOURCE`/`SUPPORTED_BY` creation, and rejection of prompt-injected untrusted claims).

---

## 3. Verification Results

All checks executed **after the final edit**:

### TypeScript Type Check
- Command: `npx tsc --noEmit`
- Result: **Exit code 0** (0 errors)

### Vitest Regression & Integration Suites (14 Test Files, 294 / 294 Passed, 0 Skipped)

| Suite | Passed | Failed | Skipped | Notes |
| --- | --- | --- | --- | --- |
| [`phase15_5_research_knowledge_graph_freshness.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase15_5_research_knowledge_graph_freshness.test.ts) | 6 | 0 | 0 | KG relationships, restart recovery, blocked direct writes, 30d freshness, `TaskScheduler` re-verification, `AdaptiveContextRetriever` isolation, 129 tools |
| [`phase15_4_governed_research_memory_bridge.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase15_4_governed_research_memory_bridge.test.ts) | 6 | 0 | 0 | Governed research-to-memory bridge + HTTP `/api/research/propose-memory` |
| [`phase15_3_browser_research_accuracy.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/unit/phase15_3_browser_research_accuracy.test.ts) | 13 | 0 | 0 | Browser extraction & synthesis accuracy |
| [`phase15_2_research_security_hardening.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/unit/phase15_2_research_security_hardening.test.ts) | 14 | 0 | 0 | Research auth, RBAC, DLP, scheme blocking & injection firewall |
| [`phase24_personal_knowledge_graph.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase24_personal_knowledge_graph.test.ts) | 50 | 0 | 0 | Personal Knowledge Graph end-to-end |
| [`phase13_9_knowledge_graph_sync_integrity_closure.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase13_9_knowledge_graph_sync_integrity_closure.test.ts) | 5 | 0 | 0 | KG canonical sync, restart & scope isolation |
| [`phase13_2_memory_quality_lifecycle_engine.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase13_2_memory_quality_lifecycle_engine.test.ts) | 37 | 0 | 0 | Memory quality, deduplication & freshness policy |
| [`phase13_3_lifecycle_durability_freshness_closure.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase13_3_lifecycle_durability_freshness_closure.test.ts) | 11 | 0 | 0 | Lifecycle history durability & freshness metadata |
| [`phase13_5_advanced_context_retrieval_intelligence.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase13_5_advanced_context_retrieval_intelligence.test.ts) | 8 | 0 | 0 | Hybrid retrieval ranking & project/research grounding |
| [`stage5_adaptive_knowledge_ingestion.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/stage5_adaptive_knowledge_ingestion.test.ts) | 18 | 0 | 0 | Adaptive knowledge proposal lifecycle & rollback |
| [`knowledge.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/unit/knowledge.test.ts) | 26 | 0 | 0 | `KnowledgeManager` ingestion, query & `checkFreshness()` |
| [`companion_core_phase1.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/unit/companion_core_phase1.test.ts) | 42 | 0 | 0 | Governance proofs & companion core invariants |
| [`task_recovery_verification.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/unit/task_recovery_verification.test.ts) | 40 | 0 | 0 | Task recovery & safety verification |
| [`stage8_security_boundary_audit.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/stage8_security_boundary_audit.test.ts) | 18 | 0 | 0 | Security boundary, anti-replay, DLP & 129 tools audit |
| **Total** | **294** | **0** | **0** | **All executed suites passed cleanly** |
