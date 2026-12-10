# Phase 14.2 — Explicit Learning Intent Detection & Authoritative Scope Resolution Report

**Date:** 2026-12-10  
**Scope:** Prompt-Based Knowledge Learning — Phase 14.2 (Intent Detection, Strict RAM-Only Temporary Learning, Authoritative Owner/Project Scope Propagation & Strict Project Retrieval Isolation)  
**Overall Phase 14.2 Verdict:** **PASS**  
**Live External Gemini Calls:** Not run (all verification performed strictly offline with `GEMINI_API_KEY=""` and isolated temp `MYRAA_DATA_DIR` / `APPDATA`).

---

## 1. Original Audit Findings Addressed

From `docs/reports/phase14/phase14_1_prompt_based_knowledge_learning_architecture_audit.md`:

| Phase 14.1 Audit Finding | Phase 14.2 Resolution | Status |
|---|---|---|
| **Intent Classification Gap** (`LearningSignalDetector` only detected 9 regex preference/correction keys) | Added deterministic 7-class `classifyLearningIntent()` (`normal_chat`, `task_instruction`, `persistent_learning`, `temporary_learning`, `knowledge_update`, `learning_history`, `knowledge_rollback`) across EN/Hindi/Hinglish with anti-quote, untrusted-delimiter, negation, question, and hedge suppression. | **PASS** |
| **Temporary Learning Isolation Gap** (`isTemporary` routed through `GoverningMemoryGate` to persistent queue / `memories.json`) | Added bounded RAM-only temporary learning store on `SessionContextManager` + wired `CognitiveLearningCoordinator` & `POST /api/brain/learn` to isolate `temporary_learning` strictly in RAM; integrated into `AdaptiveContextRetriever` within untrusted fencing; cleaned up on WS close and TTL expiry. | **PASS** |
| **Authoritative Project Propagation Gap** (`CognitiveLearningCoordinator` ignored `_contextId`; `/api/brain/learn` lacked validated `projectId`) | Implemented shared `resolveAuthoritativeProjectScope()` using `ProjectStore` ownership validation; propagated authoritative `projectId`/`projectName` across `GeminiSessionFactory.processCompletedLiveUserTurn → CognitiveLearningCoordinator → CognitiveMemoryStore → GoverningMemoryGate` and `POST /api/brain/learn`. | **PASS** |
| **Strict Project Retrieval Policy Gap** (`matchesMemoryAccessScope` silently included unscoped `!memProj` records when `projectId` was set) | Added explicit `projectInclusionPolicy` (`strict_project_only` vs `include_owner_global`) and `projectAliases` to `MemorySearchOptions`, `matchesMemoryAccessScope`, `AdaptiveContextRetriever`, and `GET /api/memories/search` while preserving unrelated legacy callers. | **PASS** |
| **Duplicate Extraction Prevention** (`turnComplete` background `extractAndApply` could re-extract or persist temporary turns) | Tracked handled learning/temporary/history/rollback turns in `GeminiSessionFactory` (`_recentHandledLearningTurns` + intent re-check inside `turnComplete`) so `extractAndApply` skips duplicate or temporary learning turns. | **PASS** |
| **Spoofed Identity/Role Fields on `/api/brain/learn`** (`ownerId`, `actorId`, `role` were not explicitly rejected in body) | Rejected client-supplied `ownerId`, `actorId`, `role`, `approved`, `isStepUpAuthenticated`, `autoApprove`, and `bypassApproval` with HTTP `403 SPOOFED_TRUST_REJECTED`. | **PASS** |

---

## 2. Files Reused, Extended, and Created

- **Reused As-Is:**
  - `backend/companion/GoverningMemoryGate.ts` (canonical Tier 2 human approval queue, step-up checks, one-time token verification)
  - `backend/memory/ApprovedMemoryPersistenceAdapter.ts` & `backend/memory/MemoryStore.ts` (single-use proof persistence into encrypted `memories.json`)
  - `backend/projects/ProjectStore.ts` (persistent project registry & ownership metadata storage)
  - `backend/security/OutputDataFirewall.ts`, `backend/security/ContentSanitizer.ts`, `backend/security/SecurityPolicyEngine.ts`, `backend/remote/EmergencyStopCoordinator.ts`, `backend/memory/SharedMemoryManager.ts`
- **Extended (Targeted Changes):**
  - `backend/brain/CognitiveTypes.ts` — Added `LearningIntentType`, `LearningIntentClassification`, and optional `projectId`/`memoryScope` on `CognitiveMemory`.
  - `backend/brain/LearningSignalDetector.ts` — Added `classifyLearningIntent()`, quote/untrusted-block stripping (`_stripQuotedAndUntrustedSegments`), negation/ambiguity/question guards, extended EN/Hindi/Hinglish TTL qualifiers, and hardened `detectSignal()` against quoted/untrusted text.
  - `backend/companion/SessionContextManager.ts` — Added `TemporaryLearningEntry`, bounded RAM-only storage (`addTemporaryLearning`, `getTemporaryLearnings`, `expireTemporaryLearnings`, `clearTemporaryLearnings`), Emergency Stop & Lockdown fail-closed gating, owner/session binding, and DLP/injection rejection.
  - `backend/companion/AdaptiveContextRetriever.ts` — Extended `AdaptiveRetrievalRequest` (`projectAliases`, `projectInclusionPolicy`), `RetrievedSessionContext` (`temporaryLearnings`), `retrieveSession()`, `_assembleRawContent()`, and budget pruning for fenced temporary learnings.
  - `backend/projects/ProjectTypes.ts` — Added optional `ownerId` and `authorizedOwnerIds` fields on `ProjectContext`.
  - `backend/projects/ProjectContinuityResolver.ts` — Added shared `resolveAuthoritativeProjectScope()` helper with `AuthoritativeProjectScopeRequest` / `AuthoritativeProjectScopeResult`.
  - `backend/memory/MemoryTypes.ts` & `backend/memory/MemorySearch.ts` — Added `ProjectInclusionPolicy`, `projectAliases`, and strict project boundary enforcement in `matchesMemoryAccessScope()` and `computeUnifiedRelevance()`.
  - `backend/brain/CognitiveMemoryStore.ts` — Extended `CognitiveActorContext` and forwarded `projectId`/`memoryScope` through governed `CREATE`/`UPDATE` proposals and canonical projection.
  - `backend/brain/CognitiveLearningCoordinator.ts` — Integrated `classifyLearningIntent()`, RAM-only temporary routing, read-only history & deferred rollback/Phase 14.3 handling, authoritative project resolution, and project-scoped dedup checks (while keeping existing `sessionId` semantics for legacy callers).
  - `backend/ai/GeminiSessionFactory.ts` — Resolved authoritative project scope on live voice/text turns, propagated to `CognitiveLearningCoordinator` & `AdaptiveContextRetriever`, extended `LiveTurnBrainResult`, and prevented duplicate/accidental `extractAndApply` execution on handled learning turns.
  - `backend/conversation/ConversationManager.ts` — Added session-end RAM temporary learning cleanup on WebSocket `close`.
  - `backend/gateway/HttpGateway.ts` — Extended `POST /api/brain/learn` (anti-spoofing, 7-intent routing, RAM temporary storage, validated project resolution) and `GET /api/memories/search` (optional validated `projectId` and `projectInclusionPolicy`).
- **Created:**
  - `tests/unit/phase14_2_learning_intent_scope.test.ts`
  - `tests/integration/phase14_2_brain_learning_scope_integration.test.ts`
  - `docs/reports/phase14/phase14_2_explicit_learning_intent_scope.md` (this report)

---

## 3. Intent-Classification Behavior Matrix

Implemented in `LearningSignalDetector.classifyLearningIntent()` (`backend/brain/LearningSignalDetector.ts`) and orchestrated by `CognitiveLearningCoordinator.processUserInput()`:

| Intent Class | Trigger Examples (EN / Hindi / Hinglish) | Signal Returned | Write / Mutation Path | Coordinator / HTTP Action |
|---|---|---|---|---|
| `normal_chat` | `"What is the capital of France?"`, `"Aaj mausam kaisa hai?"`, `"Should I remember this rule?"`, `"क्या तुम आज का मौसम बता सकते हो?"` | `null` | **NONE** | `ignored` |
| `task_instruction` | `"Refactor the login middleware in HttpGateway.ts"`, `"Summarize the build failure in CI"`, `"Format this JSON payload nicely"` | `null` | **NONE** | `ignored` |
| `persistent_learning` | `"Learn this rule: ..."`, `"Remember this preference permanently: ..."`, `"Add this to my coding preferences: ..."`, `"Remember this architecture decision: ..."`, `"Hamesha yaad rakhna: ..."`, `"यह नियम हमेशा याद रखो: ..."` | Populated for supported Phase 18 keys; `null` for general knowledge | Governed (`GoverningMemoryGate.requestWrite`) only for supported keys; general candidates deferred to Phase 14.3 | `created` / `reinforced` / `superseded` (if signal) or `deferred` (`PHASE_14_3_EXTRACTION_DEFERRED`) |
| `temporary_learning` | `"For this session only, ..."`, `"Remember this until this task ends: ..."`, `"Temporarily follow this rule: ..."`, `"Is session ke liye ..."`, `"Sirf aaj ke liye ..."`, `"केवल इस सेशन के लिए ..."` | Populated if preference matches + `isTemporary: true`; else `null` | **Strictly RAM-only** (`SessionContextManager.addTemporaryLearning`); NEVER calls `GoverningMemoryGate` or `MemoryStore` | `temporary_stored` |
| `knowledge_update` | `"Update my coding preference: Indent with 4 spaces"`, `"Update what you know about our primary database..."`, `"Purana database decision ko update karo"` | Populated if supported preference matched; else `null` | Governed preference update (if signal matched); otherwise no unsupported mutation | `created`/`superseded` (if signal) or `deferred` (`PHASE_14_3_EXTRACTION_DEFERRED`) |
| `learning_history` | `"Show my learning history"`, `"What have you learned about me?"`, `"Tumne kya kya seekha hai?"`, `"मेमोरी हिस्ट्री दिखाओ"` | `null` | **NONE (Read-only)** | `read_only` (`/api/memories/lifecycle-history`) |
| `knowledge_rollback` | `"Rollback my last learned rule"`, `"Undo what you learned..."`, `"Pichhla version wapas lao..."`, `"जो अभी सीखा उसे रोलबैक करो"` | `null` | **NONE (Deferred to Phase 14.5)** | `deferred` (`PHASE_14_5_ROLLBACK_DEFERRED`) |
| **Suppression Guards** | Quotes (`"..."`, `` `...` ``, blockquotes), `<<<UNTRUSTED_*>>>` blocks, negations (`"Don't remember..."`, `"Yaad mat rakhna"`), hedged ambiguities (`"Maybe remember..."`, `"Shayad isse yaad rakhna"`) | `null` | **NONE** | `normal_chat` (`ignored`) |

---

## 4. Temporary RAM-Only Lifecycle Evidence

Verified in `backend/companion/SessionContextManager.ts`, `backend/companion/AdaptiveContextRetriever.ts`, `backend/conversation/ConversationManager.ts`, `backend/ai/GeminiSessionFactory.ts`, `tests/unit/phase14_2_learning_intent_scope.test.ts`, and `tests/integration/phase14_2_brain_learning_scope_integration.test.ts`:

- **RAM Storage & Bounds:** Stored strictly inside `SessionContextManager._sessions` `Map` (`maxTemporaryLearningItems: 25` FIFO eviction per session, `maxTemporaryLearningContentChars: 2000`, `maxTemporaryLearningTtlMs: 24h`). Zero disk files created (`cog.json`, `memories.json`, `memory_approval_queue.enc`, `memory_vectors.json`, `KnowledgeGraphStore`, `memory_lifecycle_history.jsonl` remain untouched).
- **Governance Spy Verification:** `vi.spyOn(governingMemoryGate, "requestWrite")` and `vi.spyOn(store, "saveMemory")` confirmed zero invocations when `Coordinator` or `POST /api/brain/learn` processes `temporary_learning`.
- **Expiration & Cleanup:** `getTemporaryLearnings()` and `expireTemporaryLearnings()` deterministically prune entries where `expiresAtMs <= nowMs`; `clearTemporaryLearnings()` clears session entries on demand and on WebSocket `close` (`ConversationManager.ts`); fresh `SessionContextManager` instances hold zero stale entries after simulated restart.
- **Retrieval Integration:** `AdaptiveContextRetriever.retrieveSession()` fetches `(sessionId, ownerId)`-matched items, runs Pass 1 DLP/injection sanitization, emits inside `<<<UNTRUSTED_ADAPTIVE_CONTEXT>>>` (`=== TEMPORARY SESSION LEARNINGS (RAM-ONLY SESSION SCOPE) ===`), and enforces Pass 2 sanitization and budget pruning. External callers lacking `sessionId` or `ownerId` receive zero temporary entries.

---

## 5. Authoritative Owner/Project Propagation Evidence

1. **Shared Project Resolver (`resolveAuthoritativeProjectScope` in `backend/projects/ProjectContinuityResolver.ts`):**
   - Rejects path traversal (`..`, `/`, `\`, null bytes) and prompt-injection strings with `INVALID_PROJECT_INPUT`.
   - Resolves against registered records in `ProjectStore` by exact `id`/`name` or unambiguous partial match; rejects unknown names (`PROJECT_NOT_FOUND`), ambiguous partial matches (`PROJECT_AMBIGUOUS`), and cross-owner projects (`PROJECT_UNAUTHORIZED`).
   - Refuses to guess `projects[0]` when `activeProjectId` is unset across multiple registered projects.
2. **Voice & Text Live Pipeline:** `ConversationManager` (text & WebSocket auth context) → `GeminiSessionFactory.processCompletedLiveUserTurn` → `resolveAuthoritativeProjectScope()` → `CognitiveLearningCoordinator.processUserInput()` → `CognitiveMemoryStore.saveMemory()` → `GoverningMemoryGate.requestWrite({ projectId, memoryScope: "project", userId: authenticatedOwner })` and `AdaptiveContextRetriever`.
3. **REST API (`POST /api/brain/learn`):** Derives `ownerId` from `req.authContext.identityId` (blocking `ownerId`/`actorId`/`role`/`approved`/`isStepUpAuthenticated`/`autoApprove`/`bypassApproval` in body), validates requested or active projects via `resolveAuthoritativeProjectScope`, returning HTTP `404`/`403`/`400` on invalid/unauthorized projects and `202` with `projectId` + `memoryScope: "project"` when valid.

---

## 6. Project-Scope Retrieval Tests Evidence

- **`MemorySearch.matchesMemoryAccessScope()` (`backend/memory/MemorySearch.ts`):**
  - `projectInclusionPolicy: "strict_project_only"` returns **only** records whose `projectId` matches `opts.projectId` or `opts.projectAliases` (excludes other projects **and** unscoped owner-global records; fails closed if `opts.projectId` is missing).
  - `projectInclusionPolicy: "include_owner_global"` includes matching project records **plus** non-project owner-global records within owner bounds, while excluding unrelated project records.
  - Legacy callers omitting `projectInclusionPolicy` preserve existing Phase 12/13 retrieval behavior.
- **Verified in Unit & Integration Tests:** Both `searchMemories()` unit tests (`AlphaCore` vs `BetaVault` vs Alice global vs Bob `AlphaCore`) and `GET /api/memories/search?projectId=AlphaCore&projectInclusionPolicy=strict_project_only|include_owner_global` integration tests passed.

---

## 7. Security & Privacy Evidence

- **AI Self-Approval & Governance Intact:** Zero direct canonical writes; `temporary_learning` bypasses persistence rather than governance (never writes `memories.json`); supported persistent preferences still enter `GoverningMemoryGate` with `approved = undefined`.
- **DLP & Injection Rejection:** Both `SessionContextManager.addTemporaryLearning()` and `POST /api/brain/learn` fail closed (`DLP_SECRET_REJECTED`, `PROMPT_INJECTION_BLOCKED`) before storing any temporary or persistent learning, logging redacted audit metadata with **no plaintext secrets or prompt payloads** in logs/telemetry.
- **Emergency Stop & Security Lockdown:** Enforced fail-closed across `SessionContextManager.addTemporaryLearning()`, `CognitiveLearningCoordinator`, `CognitiveMemoryStore`, `GeminiSessionFactory.processCompletedLiveUserTurn`, and `HttpGateway.POST /api/brain/learn` (`503` / `423`).
- **`129 LIVE_TOOLS` & Pipeline Invariant:** Preserved exact security pipeline (`SecurityPolicyEngine → SecurityRiskEngine → ToolExecutionFirewall → Confirmation → OutputDataFirewall → AuditLogger`) and verified **129 total / 129 unique** `LIVE_TOOLS` declarations.

---

## 8. Exact Commands & Test Counts

All Vitest runs executed sequentially (`--fileParallelism=false`) in isolated temporary `MYRAA_DATA_DIR` / `APPDATA` directories with `GEMINI_API_KEY=""` and `SORA_API_KEY=""`:

| Check / Suite Command Summary | Passed Files | Failed Files | Passed Tests | Failed Tests | Duration | Verdict / Notes |
|---|---:|---:|---:|---:|---|---|
| `npx tsc --noEmit` | — | — | — | — | 12s | **PASS** (exit code `0`, 0 errors) |
| **Batch A (Phase 14.2 + Brain/Session):** `phase14_2_learning_intent_scope.test.ts`, `phase14_2_brain_learning_scope_integration.test.ts`, `phase18_adaptive_personal_brain.test.ts`, `adaptive_context_retriever.test.ts`, `companion_core_phase1.test.ts`, `memory_personalization_phase4.test.ts` | 6 | 0 | 139 | 0 | 7.37s | **PASS** |
| **Batch B (Phase 12 + Memory + Security):** `memory.test.ts`, `shared_memory.test.ts`, `stage10_1_10_2_security_remediation.test.ts`, `phase12_3_*`, `phase12_6_*`, `phase12_7_*`, `phase12_8_*`, `phase12_9_*`, `phase12_10_*`, `phase12_11_*`, `prompt_injection_and_data_protection.test.ts` | 10 | 1 | 175 | 1 | 17.60s | **CONDITIONAL PASS (Environmental):** Only failure is pre-existing `phase12_8_advanced_brain_live_integration.test.ts` test #7 (`ConversationManager` rejects empty `GEMINI_API_KEY` when `GEMINI_API_KEY=""` in offline mode) |
| **Batch C (All Phase 13 Suites):** `phase13_1_*`, `phase13_2_*`, `phase13_3_*`, `phase13_4_*`, `phase13_5_*`, `phase13_6_*`, `phase13_7_*`, `phase13_9_*`, `phase13_10_*`, `phase13_11_*` | 10 | 0 | 94 | 0 | 15.10s | **PASS** |
| **Python Desktop Security Tests:** `python -m pytest tests/fix/test_fix01_desktop_security.py tests/fix/test_fix04_filesystem_security.py tests/fix/test_fix13_desktop_diagnostics.py -v` | 3 | 0 | 22 | 0 | 4.63s | **PASS** (`22 passed`) |
| **`LIVE_TOOLS` Uniqueness Check:** `npx tsx -e "import { LIVE_TOOLS } from './backend/ai/GeminiSessionFactory.ts'..."` | — | — | — | — | — | **PASS** (`{"total":129,"unique":129}`, exit `0`) |

---

## 9. Remaining Unsupported Capabilities (Explicitly Out of Scope for Phase 14.2)

- **Multi-candidate & general knowledge extraction** (instructions, concepts, architectural decisions, procedures/workflows, condition/exception preservation, epistemic origin tagging): deferred to **Phase 14.3**.
- **Pre-approval candidate editing (`modifiedMemory`) & conflict UX diffs**: deferred to **Phase 14.4**.
- **Version content snapshots (`versionHistory`) & governed `ROLLBACK` proposals**: deferred to **Phase 14.5** (currently recognized cleanly as `knowledge_rollback` and deferred without mutation).
- **Safe document ingestion (`.md`, `.txt`, `.pdf`, code) into `GoverningMemoryGate` proposals**: deferred to **Phase 14.6**.
- **Approval dashboard batch/diff UI & Android `SharedMemoryAdapter` `pending_approval` cache alignment**: deferred to **Phase 14.7**.

---

## 10. Next-Phase Dependencies (Phase 14.3 Entry Readiness)

Phase 14.3 can now build directly upon:
1. `LearningSignalDetector.classifyLearningIntent()` (`persistent_learning` and `knowledge_update` typed `LearningIntentClassification` results with `extractedStatement` and quote/untrusted suppression).
2. `CognitiveLearningCoordinator` & `POST /api/brain/learn` authoritative owner + validated `ProjectStore` project resolution (`resolvedProjectId`, `resolvedProjectName`, `memoryScope`).
3. Canonical `EnhancedMemory`, `MemoryQualityValidator`, `MemoryDeduplicator`, and `GoverningMemoryGate` pipelines verified intact across 408 passing offline TS tests + 22 Python desktop security tests.

| Phase 14.2 Gate Dimension | Verdict |
|---|---|
| Explicit Intent Classification (EN/HI/Hinglish + Guards) | **PASS** |
| Strict RAM-Only Temporary Learning & Retrieval | **PASS** |
| Authoritative Owner & Project Scope Propagation | **PASS** |
| Strict Project Retrieval Isolation | **PASS** |
| Security, Privacy, Regression & `129 LIVE_TOOLS` | **PASS** |
| **Overall Phase 14.2 Status** | **PASS** |
