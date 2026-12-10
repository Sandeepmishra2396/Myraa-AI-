# Phase 14.3 — Structured Multi-Candidate Knowledge Extraction Report

**Date:** 2026-12-10  
**Scope:** Prompt-Based Knowledge Learning — Phase 14.3 (Multi-Candidate Extraction, Validation, Provenance, Conflict/Duplicate Comparison & Governed Proposals)  
**Overall Phase 14.3 Verdict:** **PASS**  
**Live External Gemini Calls:** Not run (all verification performed strictly offline with `GEMINI_API_KEY=""`, `SORA_API_KEY=""`, and isolated temp `MYRAA_DATA_DIR` / `APPDATA`).

---

## 1. Architecture Alignment & Reuse Summary

Building directly on the Phase 14.1 audit (`docs/reports/phase14/phase14_1_prompt_based_knowledge_learning_architecture_audit.md`) and Phase 14.2 (`docs/reports/phase14/phase14_2_explicit_learning_intent_scope.md`):

- **Zero Parallel Systems Added:** Reused canonical `EnhancedMemory` / `MemoryTypes.ts`, `MemoryQualityValidator.ts`, `MemoryDeduplicator.ts`, `MemoryStore.ts` (`memories.json`), `MemoryVectorIndex`, `GoverningMemoryGate.ts`, `SessionContextManager.ts` (RAM-only temporary learning), `OutputDataFirewall.ts`, and `ContentSanitizer.ts`.
- **Single-Prompt Multi-Candidate Extraction (`backend/brain/PromptKnowledgeExtractor.ts`):**
  - Accepts only `persistent_learning` and `knowledge_update` intents (rejects `temporary_learning` / non-learning intents fail-closed).
  - Splits one multi-rule/multi-fact prompt into atomic candidates across **all 8 `KnowledgeCategory` values** (`preferences`, `instructions`, `facts`, `concepts`, `decisions`, `project_knowledge`, `task_context`, `research_knowledge`) and maps them deterministically onto valid canonical `MemoryCategory` values (`mapKnowledgeTypeToCanonicalCategory()`).
  - Supports both deterministic offline clause extraction (`extractionMode: "deterministic"`) and fenced LLM-assisted JSON extraction (`extractionMode: "llm_assisted"` wrapped in `<<<UNTRUSTED_LEARNING_INPUT>>>...<<</UNTRUSTED_LEARNING_INPUT>>>`).
- **Condition, Exception, Provenance & Epistemic Preservation:**
  - `extractConditionsAndExceptions()` extracts conditions (`when ...`, `if ...`, `for production ...`) and exceptions (`except ...`, `unless ...`) cleanly into `structuredAttributes.conditions` / `structuredAttributes.exceptions` while preserving full context in `text`.
  - Attaches structured `sourceProvenance` (`sourceType`, `reference`, `evidence`, `extractedAt`, `epistemicOrigin: "user_stated" | "ai_inferred"`, SHA-256 `contentHash`), `confidenceBasis`, `verificationStatus: "unverified"` (pre-approval), authoritatively validated `projectId`, and `memoryScope` (`"project"` or `"owner"`).
- **Candidate Validation Before Governance:**
  - `MemoryQualityValidator.validateExtractedCandidate()` validates canonical `category`, 8-type `knowledgeType`, `memoryScope`, `ownerId`/`projectId` scope consistency, required `sourceProvenance` & `confidenceBasis`, timestamps, numeric `confidenceScore` bounds `[0, 1]`, DLP secrets across all fields, and prompt-injection/delimiter spoofing.
  - Malformed or unsafe candidates are rejected per-item into `rejectedCandidates[]` without corrupting canonical memory or blocking valid sibling candidates.
- **Duplicate & Conflict Comparison + Governed Routing:**
  - Every validated candidate is compared against scoped existing memories via `MemoryDeduplicator.findSimilarSemantic()`.
  - Conflicting/matching records on `knowledge_update` within matching owner/project scope propose governed `UPDATE` requests with `expectedVersion` and `relationships.supersedes`; conflicting `persistent_learning` candidates propose `CREATE` with `relationships.contradicts` and `dedupHint.requiresHumanReview = true`.
  - Extended `GoverningMemoryGate.requestWrite()` to accept and preserve pre-computed `dedupHint` across `UPDATE` proposals (closing a gap where passing `targetId` excluded the target record from conflict hint enrichment).
  - Canonical `memories.json` remains completely untouched until human operator approval in `GoverningMemoryGate`.

---

## 2. Files Reused, Extended, and Created

- **Created:**
  - `backend/brain/PromptKnowledgeExtractor.ts` — Core atomic multi-candidate extractor, condition/exception parser, category mapper, per-candidate validator, `MemoryDeduplicator` comparator, and `GoverningMemoryGate` proposal builder.
  - `tests/unit/phase14_3_prompt_knowledge_extractor.test.ts` — Unit suite (5 tests) covering 8-category multi-fact splitting, conditions/exceptions, malformed LLM candidate rejection, DLP/injection/scope blocking, and project-isolated conflict vs update classification.
  - `tests/integration/phase14_3_multi_candidate_learning_integration.test.ts` — Integration suite (3 tests) covering `/api/brain/learn` multi-proposal creation, pre-approval empty canonical store check, post-approval provenance persistence, cross-project/cross-owner rejection, governed `UPDATE` conflict detection, RAM-only temporary learning isolation, DLP/injection 422 blocking, and `129 LIVE_TOOLS`.
  - `docs/reports/phase14/phase14_3_structured_knowledge_extraction.md` — This verification report.
- **Extended:**
  - `backend/memory/MemoryTypes.ts` & `frontend/lib/memoryTypes.ts` — Added `EpistemicOrigin` (`"user_stated" | "ai_inferred" | "externally_verified" | "project_observed"`) and optional `epistemicOrigin` / `contentHash` on `MemorySourceProvenance`.
  - `backend/memory/MemoryQualityValidator.ts` — Added `validateExtractedCandidate()` for schema, scope, provenance, DLP, and prompt-injection enforcement.
  - `backend/brain/index.ts` — Exported `PromptKnowledgeExtractor.ts`.
  - `backend/brain/CognitiveMemoryStore.ts` — Added optional extractor/gate/channel hooks on `CognitiveActorContext`.
  - `backend/brain/CognitiveLearningCoordinator.ts` — Routed general or multi-candidate `persistent_learning` / `knowledge_update` requests through `PromptKnowledgeExtractor.extractAndPropose()` while keeping `temporary_learning` RAM-only and preserving legacy single-clause Phase 18 preference behavior.
  - `backend/brain/LearningSignalDetector.ts` — Extended explicit multi-item trigger recognition (`these|those`) and `KNOWLEDGE_UPDATE_RE` optional determiner phrasing.
  - `backend/companion/GoverningMemoryGate.ts` — Preserved `dedupHint` and `requiresConflictOrMergeReview` on `UPDATE` proposals.
  - `backend/ai/GeminiSessionFactory.ts` — Added `"proposed"` to `LiveTurnBrainResult["learningAction"]`.
  - `backend/gateway/HttpGateway.ts` — Wired `POST /api/brain/learn` for general and multi-candidate `persistent_learning` / `knowledge_update` proposals (`202 pending_approval` with `requestIds`, `proposals`, `rejectedCandidates`, `comparisons`, `422 validation_failed` when zero valid candidates remain).

---

## 3. Exact Commands & Verification Counts

All Vitest checks ran sequentially (`--fileParallelism=false`) in isolated temporary `MYRAA_DATA_DIR` / `APPDATA` directories with `GEMINI_API_KEY=""` and `SORA_API_KEY=""`:

| Check / Suite | Files Passed / Total | Tests Passed / Total | Duration | Verdict |
|---|---:|---:|---|---|
| `npx tsc --noEmit` | — | — | — | **PASS** (exit code `0`, 0 errors) |
| `npx tsx -e` (`LIVE_TOOLS` uniqueness check) | — | — | — | **PASS** (`{"total":129,"unique":129}`, exit `0`) |
| **Batch A (Phase 14.3 + Phase 14.2 + Brain + Retrieval + Memory + Shared Memory):** `phase14_3_prompt_knowledge_extractor.test.ts` (5), `phase14_3_multi_candidate_learning_integration.test.ts` (3), `phase14_2_learning_intent_scope.test.ts` (15), `phase14_2_brain_learning_scope_integration.test.ts` (3), `phase18_adaptive_personal_brain.test.ts` (37), `adaptive_context_retriever.test.ts` (33), `memory.test.ts` (65), `shared_memory.test.ts` (20) | **8 / 8** | **181 / 181** | 7.43s | **PASS** |
| **Batch B (Phase 12, Phase 13 Governance/Schema/Quality/Consolidation/KG/E2E & Security):** `phase12_3_*` (8), `phase12_6_*` (10), `phase12_7_*` (5), `phase12_9_*` (6), `phase12_10_*` (5), `phase12_11_*` (5), `phase13_1_*` (8), `phase13_2_*` (37), `phase13_7_*` (5), `phase13_9_*` (5), `phase13_10_*` (4), `phase13_11_*` (5), `prompt_injection_and_data_protection.test.ts` (26) | **13 / 13** | **129 / 129** | 22.44s | **PASS** |
| **Combined Verified Vitest Offline Total** | **21 / 21** | **310 / 310** | 29.87s | **PASS** |

- Live external suite (`tests/external/*`): Not executed (offline verification constraint).
- `git status --short` verified changes remain strictly scoped to the Phase 14.2 & 14.3 files, tests, and `docs/reports/phase14/`, with `.env`, secrets, and `129 LIVE_TOOLS` completely untouched.

---

## 4. Scope Boundary Compliance

- Document ingestion integration (Phase 14.6) and Phase 14.4 UX/operator proposal editing have **not** been started.
- No parallel memory database, approval gate, vector store, or Knowledge Graph was introduced.
- Honest Phase 14.3 Verdict: **PASS** (all acceptance criteria — multi-fact 8-category extraction, malformed candidate rejection, provenance & condition/exception preservation, conflict/update detection, DLP/injection blocking, project isolation, temporary RAM isolation, TypeScript clean check, and 310/310 regression tests — verified passing).
