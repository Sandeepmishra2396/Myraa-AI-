# Phase 14.1 — Prompt-Based Knowledge Learning: Complete Architecture & Codebase Audit

**Audit Date:** 2026-12-10  
**Audit Mode:** STRICTLY READ-ONLY — NO IMPLEMENTATION  
**Deliverable Path:** `docs/reports/phase14/phase14_1_prompt_based_knowledge_learning_architecture_audit.md`  
**Overall Phase 14.1 Readiness Verdict:** **PARTIAL** (Canonical governance, storage, deduplication, contradiction classification, Knowledge Graph synchronization, hybrid retrieval, explainability, and operator approval UI are production-grade and reusable **AS-IS** or with targeted extensions; explicit prompt-based multi-type knowledge intent detection, structured multi-candidate extraction across instructions/concepts/decisions/workflows/docs, version snapshot rollback, and post-approval KG/vector-grounded document learning into canonical memory are **MISSING** or **UNWIRED**.)

---

## 1. Executive Summary

MYRAA already possesses a mature, security-hardened **4-tier governed memory and knowledge architecture** built across Phases 2–13.11 and Phase 18–26:

1. **Tier 1 (Transient Session Buffer):** `SessionContextManager` (`backend/companion/SessionContextManager.ts`) maintains an isolated, RAM-only, DLP-scrubbed 50-turn FIFO ring buffer per `sessionId` with TTL pruning (`sessionTimeoutMs`, default 30 min).
2. **Tier 2 (Cryptographic Governance Gate):** `GoverningMemoryGate` (`backend/companion/GoverningMemoryGate.ts`) + `ApprovalQueueStore` (`backend/companion/ApprovalQueueStore.ts`) enforce `always_ask` by default, SHA-256 canonical payload binding, single-use `oneTimeToken` verification, AES-256-GCM encrypted durable queue persistence (`memory_approval_queue.enc`), sensitive-category step-up authentication (`identity`, `credentials`, `behavior`, `command_pattern`), AI self-approval rejection, Emergency Stop / Security Lockdown fail-closed gating, and `GovernanceProof` minting.
3. **Tier 3 (Single-Use Proof Persistence Adapter):** `ApprovedMemoryPersistenceAdapter` (`backend/memory/ApprovedMemoryPersistenceAdapter.ts`) + `MemoryPersistenceContext` (`backend/memory/MemoryPersistenceContext.ts`) verify the HMAC-SHA256 `GovernanceProof` in an unexported `AsyncLocalStorage` context, enforce single-use and in-flight proof locks, serialize read-modify-write mutations, apply optimistic locking (`expectedVersion`), record crash-safe `MemoryLifecycleHistory` intents, and trigger post-commit updates to `MemoryVectorIndex`, `KnowledgeGraphCoordinator`, and `GeminiSessionFactory.invalidateInstructionsCache()`.
4. **Tier 4 (Canonical Encrypted Store):** `MemoryStore` (`backend/memory/MemoryStore.ts`) persists AES-256-GCM encrypted `EnhancedMemory[]` records in `data/memories.json`, preserving Phase 13.1 structured fields (`knowledgeType`, `summary`, `tags`, `confidenceScore`, `confidenceBasis`, `verificationStatus`, `sourceProvenance`, `relationships`, `memoryScope`, `structuredAttributes`, `entityRefs`, `governanceReference`).

**Key Finding — Reuse Over Rebuild:**  
MYRAA does **not** need a new memory database, a new approval workflow, a new vector store, or a new Knowledge Graph. Prompt-Based Knowledge Learning can reuse the entire canonical pipeline (`GoverningMemoryGate` → `ApprovedMemoryPersistenceAdapter` → `MemoryStore` → `MemoryVectorIndex` → `KnowledgeGraphCoordinator` → `AdaptiveContextRetriever` → `MemoryApprovalDashboard`).

**Primary Gaps Blocking Full Prompt-Based Knowledge Learning:**
- **Narrow Explicit Learning Classifier (`LearningSignalDetector`):** `backend/brain/LearningSignalDetector.ts` is strictly regex-based over 8 fixed preference/correction keys (`comm.format`, `comm.verbosity`, `coding.indentation`, `comm.tone`, `comm.language`, `ui.theme`, `workflow.preferred_editor`, `behavior.correction`, `comm.reinforced_pattern`). It cannot detect explicit general-purpose learning prompts (e.g., *"Learn this rule..."*, *"Remember this architecture decision..."*, *"Update what you know about..."*, *"Forget/rollback..."*) or extract multi-candidate technical concepts, procedures/workflows, architectural decisions, or factual knowledge.
- **No Structured Multi-Candidate Prompt Extractor:** Background `processConversationSlice()` (`backend/server_memory.ts`) runs only asynchronously after turns when `dialogueHistory.length >= 2`, uses a generic `ADD/UPDATE/REMOVE` schema without `knowledgeType`, `projectId`, `memoryScope`, `structuredAttributes`, conditions/exceptions, or section-level source attribution, and has no synchronous/on-demand proposal preview mode.
- **Unconnected Document Ingestion Pipelines:** `KnowledgeManager.ingestFile` / `ingestUrl` (`backend/knowledge/KnowledgeManager.ts`) writes directly into `VectorStore` (bypassing canonical `memories.json` and `GoverningMemoryGate`); `DocumentUnderstanding` (`backend/multimodal/DocumentUnderstanding.ts`) parses PDF/MD/code into fenced outlines but is not wired to knowledge candidate extraction; `KnowledgeProposalPipeline` (`backend/research/browser/KnowledgeProposalPipeline.ts`) is an isolated in-memory 10-stage pipeline writing to `KnowledgeNodeStore` rather than `GoverningMemoryGate` + `memories.json`.
- **Missing True Before/After Version Rollback:** `MemoryLifecycleEngine` (`backend/memory/MemoryLifecycleEngine.ts`) supports `ARCHIVE` → `RESTORE`, `SUPERSEDE`, `FLAG_FOR_REVIEW`, `VERIFY`, `MARK_CONTRADICTED`, and `DELETE`, and `MemoryLifecycleHistory` records transition metadata (without raw `text`). However, canonical `EnhancedMemory` does not preserve immutable prior-version snapshots for arbitrary `UPDATE` mutations (`decisionHistory` in `structuredAttributes` is only populated on `MERGE` / `similar` dedup), so true **content rollback** (before/after text & attribute diff + governed rollback proposal to restore version `N-1`) is **MISSING**.
- **Temporary Learning Scope Gap:** `SessionContextManager` holds only raw conversation turns; `CognitiveLearningCoordinator` routes temporary TTL signals (`isTemporary: true`) into `GoverningMemoryGate` (persistent queue) rather than ephemeral session-scoped memory; and `MemoryApprovalDashboard` / `GoverningMemoryGate.approveWrite()` currently reject `modifiedMemory` edits whose hash differs from `payloadHash`.

---

## 2. Existing Architecture Diagram

```mermaid
flowchart TD
    User["User Input (Voice / Text / REST / Android)"] --> ConvMgr["ConversationManager & GeminiSessionFactory"]
    User --> HttpGw["HttpGateway (/api/memories, /api/brain/*, /api/remote/memory*)"]
    User --> ToolOrch["ToolOrchestrator (saveCustomMemory, ingestKnowledge)"]

    ConvMgr -->|"processCompletedLiveUserTurn"| BrainCoord["CognitiveLearningCoordinator"]
    ConvMgr -->|"turnComplete async slice"| MemExt["MemoryExtractor -> processConversationSlice"]
    HttpGw -->|"/api/brain/learn, /feedback"| BrainDet["LearningSignalDetector & PreferenceExtractor"]

    BrainCoord --> CogStore["CognitiveMemoryStore"]
    BrainDet --> Gate["GoverningMemoryGate (Tier 2)"]
    CogStore --> Gate
    MemExt --> Gate
    ToolOrch -->|"saveCustomMemory"| Gate
    HttpGw -->|"/api/memories, /api/remote/memory"| Gate

    Gate -->|"Persist pending (AES-256-GCM)"| QueueStore["ApprovalQueueStore (memory_approval_queue.enc)"]
    Operator["Human Operator (MemoryApprovalDashboard)"] -->|"POST /api/companion/memory/requests/:id/approve + oneTimeToken + Step-Up"| ServerComp["server.ts mountCompanionRoutes"]
    ServerComp --> Gate

    Gate -->|"Mint HMAC GovernanceProof"| PersistAdp["ApprovedMemoryPersistenceAdapter (Tier 3)"]
    PersistAdp -->|"AsyncLocalStorage Session"| MemStore["MemoryStore (Tier 4: data/memories.json)"]
    PersistAdp -->|"Post-Commit"| LifeHist["MemoryLifecycleHistory (memory_lifecycle_history.jsonl)"]
    PersistAdp -->|"Post-Commit"| VecIdx["MemoryVectorIndex (memory_vectors.json)"]
    PersistAdp -->|"Post-Commit"| KGCoord["KnowledgeGraphCoordinator -> KnowledgeGraphMemoryBridge"]
    PersistAdp -->|"Post-Commit"| CacheInv["invalidateInstructionsCache()"]

    VecIdx --> Retriever["AdaptiveContextRetriever & MemorySearch"]
    MemStore --> Retriever
    KGCoord --> Retriever
    SessionMgr["SessionContextManager (RAM 50-turn FIFO)"] --> Retriever
    Retriever -->|"Two-pass DLP + Untrusted Fencing"| ContextMgr["ContextManager.buildCompleteSystemInstructions"]
    Retriever --> Explain["ExplainabilityService.explainMemoryRetrieval"]

    DocPath["Disconnected Doc Paths: KnowledgeManager.ingestFile -> VectorStore | DocumentUnderstanding | KnowledgeProposalPipeline"] -.->|"GAP: Not wired to GoverningMemoryGate"| Gate
```

---

## 3. Repository File Inventory

Inspected across `backend/`, `frontend/`, `desktop_agent/`, `android/`, and `tests/`:

| Subsystem | Inspected Files |
|---|---|
| **Brain & Learning** | `backend/brain/CognitiveTypes.ts`, `backend/brain/LearningSignalDetector.ts`, `backend/brain/PreferenceExtractor.ts`, `backend/brain/DeduplicationEngine.ts`, `backend/brain/ContradictionResolver.ts`, `backend/brain/CognitiveLearningCoordinator.ts`, `backend/brain/CognitiveMemoryStore.ts`, `backend/brain/AdaptivePromptSynthesizer.ts`, `backend/brain/index.ts` |
| **Live AI & Conversation** | `backend/ai/GeminiSessionFactory.ts`, `backend/conversation/ConversationManager.ts`, `backend/server_memory.ts`, `backend/planner/StepExecutor.ts`, `backend/orchestrator/IntentResolver.ts`, `backend/intelligence/UserPreferenceResolver.ts` |
| **Memory Core** | `backend/memory/MemoryTypes.ts`, `backend/memory/MemoryExtractor.ts`, `backend/memory/MemoryStore.ts`, `backend/memory/MemoryManager.ts`, `backend/memory/MemorySearch.ts`, `backend/memory/MemoryDeduplicator.ts`, `backend/memory/MemoryConsolidationEngine.ts`, `backend/memory/ApprovedMemoryPersistenceAdapter.ts`, `backend/memory/SharedMemoryManager.ts`, `backend/memory/MemoryLifecycleEngine.ts`, `backend/memory/MemoryLifecycleHistory.ts`, `backend/memory/MemoryPersistenceContext.ts`, `backend/memory/MemoryQualityValidator.ts`, `backend/memory/MemoryConfidenceEngine.ts`, `backend/memory/MemoryFreshnessEngine.ts`, `backend/memory/MemoryVectorIndex.ts` |
| **Governance & Companion** | `backend/companion/GoverningMemoryTypes.ts`, `backend/companion/GoverningMemoryGate.ts`, `backend/companion/GoverningMemorySecret.ts`, `backend/companion/ApprovalQueueStore.ts`, `backend/companion/AdaptiveContextRetriever.ts`, `backend/companion/QueryUnderstandingEngine.ts`, `backend/companion/SessionContextManager.ts` |
| **Knowledge & KG** | `backend/knowledge/EmbeddingEngine.ts`, `backend/knowledge/KnowledgeGraphMemoryBridge.ts`, `backend/knowledge/KnowledgeGraphCoordinator.ts`, `backend/knowledge/KnowledgeGraphTypes.ts`, `backend/knowledge/KnowledgeGraphContextBridge.ts`, `backend/knowledge/KnowledgeManager.ts`, `backend/knowledge/ContentExtractor.ts`, `backend/knowledge/PdfExtractor.ts`, `backend/knowledge/KnowledgeTypes.ts`, `backend/multimodal/DocumentUnderstanding.ts`, `backend/research/browser/KnowledgeProposalPipeline.ts`, `backend/research/browser/ProposalIntegrationGate.ts`, `backend/research/browser/DocumentExtractor.ts` |
| **Projects, Explainability, Diagnostics, Security** | `backend/projects/ContextManager.ts`, `backend/projects/ProjectStore.ts`, `backend/projects/ProjectDecisionStore.ts`, `backend/explainability/ExplainabilityService.ts`, `backend/diagnostics/RuntimeObservability.ts`, `backend/tools/ToolOrchestrator.ts`, `backend/security/SecurityPolicyEngine.ts`, `backend/security/ToolExecutionFirewall.ts`, `backend/server_paths.ts` |
| **APIs & UI** | `backend/gateway/HttpGateway.ts`, `backend/server.ts`, `frontend/lib/memoryTypes.ts`, `frontend/components/MemoryDashboard.tsx`, `frontend/components/memory/MemoryApprovalDashboard.tsx`, `frontend/App.tsx` |
| **Desktop & Android** | `desktop_agent/registry.py`, `android/app/src/main/java/com/myraa/companion/capabilities/SharedMemoryAdapter.kt`, `android/app/src/main/java/com/myraa/companion/capabilities/SharedMemoryModels.kt`, `android/app/src/main/java/com/myraa/companion/networking/MyraaApiClient.kt` |
| **Tests** | `tests/unit/memory.test.ts`, `tests/unit/adaptive_context_retriever.test.ts`, `tests/unit/knowledge.test.ts`, `tests/unit/shared_memory.test.ts`, `tests/integration/phase18_adaptive_personal_brain.test.ts`, `tests/integration/phase12_3_*` through `phase12_11_*`, `tests/integration/phase13_1_*` through `phase13_11_*`, `tests/integration/prompt_injection_and_data_protection.test.ts` |

---

## 4. Existing File Reuse Matrix

| Existing file/component | Current responsibility | Relevant capability | Reuse status | Required action |
|---|---|---|---|---|
| `backend/brain/CognitiveLearningCoordinator.ts` | Orchestrates Phase 18 signal detection, extraction, dedup, contradiction, governed save, and adaptive prompt synthesis (`processUserInput`, `getAdaptivePrompt`) | Explicit learning orchestration & temporary/persistent routing | **EXTEND** | Add explicit learning intent routing (persistent vs session-only vs update/history/rollback) and support multi-candidate extraction rather than single `LearningSignal` |
| `backend/brain/LearningSignalDetector.ts` | Regex-based English/Hindi/Hinglish detector for 9 fixed preference/correction keys + TTL qualifiers (`detectSignal`, `_detectTtl`) | Explicit learning intent detection & preference/rule extraction | **EXTEND** | Preserve deterministic regex rules; add explicit learning trigger classifier (persistent/temporary/update/history/rollback) and delegate rich knowledge extraction to LLM/structured extractor |
| `backend/brain/PreferenceExtractor.ts` | Converts single `LearningSignal` to `CognitiveMemory` (`extractMemory`) | Structured candidate formatting | **EXTEND** | Generalize or pair with structured multi-candidate knowledge extractor mapping into `EnhancedMemory` (including `knowledgeType`, `sourceProvenance`, `projectId`, `memoryScope`) |
| `backend/brain/CognitiveMemoryStore.ts` | Projects canonical `memories.json` into `CognitiveMemory`; routes `saveMemory`, `supersedeMemory`, `deleteMemory` through `GoverningMemoryGate` | Canonical brain persistence & sensitive category mapping | **REUSE AS-IS** (extend mapping if new cognitive categories added) | Keep canonical projection; avoid writing to legacy `cognitive_memories.json` |
| `backend/brain/AdaptivePromptSynthesizer.ts` | Synthesizes budgeted (`maxChars`) `[LEARNED USER ADAPTATIONS]` directive (`synthesizePrompt`) | Prompt injection of learned preferences | **REUSE AS-IS** | Keep precedence invariant; non-preference knowledge continues via `AdaptiveContextRetriever` |
| `backend/brain/DeduplicationEngine.ts` & `ContradictionResolver.ts` | Key-match & Jaccard check on `CognitiveMemory`, recency/confidence precedence, runtime overrides | Preference-level runtime precedence | **REUSE AS-IS** | Retain for runtime turn override (`resolveRuntimePrecedence`), use `MemoryDeduplicator` / `MemoryConsolidationEngine` for canonical comparison |
| `backend/ai/GeminiSessionFactory.ts` | Creates Gemini Live sessions; runs `processCompletedLiveUserTurn` (calls `CognitiveLearningCoordinator`, `AdaptiveContextRetriever`, `KnowledgeGraphContextBridge`) and post-turn `extractAndApply` | Voice/text turn ingestion & scoped context injection | **EXTEND** | Wire explicit prompt-learning feedback cards/proposal notifications cleanly and avoid duplicate extraction on explicit learning turns |
| `backend/conversation/ConversationManager.ts` | WebSocket `/live` & `/remote-live` lifecycle; forwards text/voice turns to `processCompletedLiveUserTurn` | Text & voice entry points | **REUSE AS-IS** | No structural change; optionally surface pending proposal notices to WS client |
| `backend/server_memory.ts` | `processConversationSlice()` extracts `ADD/UPDATE/REMOVE` transactions via Gemini and queues in `GoverningMemoryGate` | LLM extraction from conversation | **EXTEND** | Extend schema or add sibling structured prompt-learning extractor supporting all 8 `KnowledgeCategory` values, `projectId`, `memoryScope`, `sourceProvenance`, and conditions/exceptions |
| `backend/planner/StepExecutor.ts` | Dispatches planner steps (`sharedMemory` search/retrieve/create, `queryKnowledgeBase`, desktop tools) | Task-time retrieval & governed proposal creation | **REUSE AS-IS** | Already retrieves scoped context via `adaptiveContextRetriever` and queues writes via `governingMemoryGate` |
| `backend/memory/MemoryTypes.ts` | Defines `EnhancedMemory`, 11 `MemoryCategory`, 8 `KnowledgeCategory`, `MemorySourceProvenance`, `MemoryRelationships`, `MemoryScope`, `MemoryGovernanceReference` | Canonical structured knowledge schema | **EXTEND** | Add optional `versionHistory` / `previousSnapshot` metadata (or structured `procedures`/`workflows` category mapping) and document section/page provenance fields if needed |
| `backend/memory/MemoryExtractor.ts` | Wraps `processConversationSlice`, runs `findSimilarSemantic`, queues dedup updates/archivals through `GoverningMemoryGate`; exports `makeEnhancedMemory` | Post-extraction semantic dedup & factory | **REUSE AS-IS** | Reuse `makeEnhancedMemory` and governed dedup pattern |
| `backend/memory/MemoryStore.ts` | Encrypted atomic read/write (`memories.json`) gated by `assertActivePersistenceSession()` | Canonical durable storage | **REUSE AS-IS** | Zero changes needed |
| `backend/memory/MemoryManager.ts` | High-level read/search API + governed write proposal helpers (`createMemory`, `updateMemory`, `mergeMemory`, `archiveMemory`, `deleteMemory`, `revalidateMemory`) | Canonical memory API | **REUSE AS-IS** | Expose optional `actorContext` / `projectId` / `memoryScope` forwarding if needed |
| `backend/memory/MemorySearch.ts` | Hybrid Unicode + semantic vector search (`searchMemoriesHybrid`, `matchesMemoryAccessScope`) | Scope-isolated semantic & exact retrieval | **REUSE AS-IS** | Already enforces owner/project/session/device/step-up isolation |
| `backend/memory/MemoryDeduplicator.ts` | `classifyMemoryComparison`, `findSimilar`, `findSimilarSemantic` distinguishing `exact_duplicate`, `paraphrase_duplicate`, `historical_change`, `different_context`, `different_scope`, `actual_contradiction`, `unverified_disagreement` | Duplicate & contradiction detection | **EXTEND** | Verify distinct non-contradictory preferences (e.g., two liked items without negation) are not misclassified under same `key` |
| `backend/memory/MemoryConsolidationEngine.ts` | Scans scoped memories for `duplicate_merge`, `conflict_review`, `historical_supersession`, `summary_consolidation` via `GoverningMemoryGate` | Consolidation & conflict review proposals | **REUSE AS-IS** | Reuse `analyzeConsolidationCandidates` and `decisionHistory` snapshot pattern |
| `backend/memory/MemoryQualityValidator.ts` | Validates text length, DLP, timestamps, relationships, provenance, verification consistency, and duplicate hints (`checkQualityWithDuplicates`) | Pre-proposal schema, DLP & quality validation | **EXTEND** | Add prompt-injection validation hook and structured-attribute/provenance checks for document-sourced learning |
| `backend/memory/ApprovedMemoryPersistenceAdapter.ts` | Tier 3 proof-verified commit (`CREATE/UPDATE/ARCHIVE/MERGE/DELETE`), optimistic locking, `MemoryVectorIndex` sync, `KnowledgeGraphCoordinator` sync, `MemoryLifecycleHistory` staging | Canonical commit & post-commit indexing | **EXTEND** | Record pre-mutation snapshot (`beforeState` / `previousText` / `previousAttributes`) in `MemoryLifecycleHistory` or `structuredAttributes.versionHistory` so rollback is lossless |
| `backend/memory/SharedMemoryManager.ts` | DLP (`isDlpClean`), WS broadcast filtering (`filterMemoriesForWsBroadcast`), offline batch sync idempotency | Cross-device DLP & sync | **REUSE AS-IS** | Reuse `isDlpClean` and `filterMemoriesForWsBroadcast` |
| `backend/memory/MemoryLifecycleEngine.ts` | `flagForReview`, `verify`, `archive`, `supersede`, `restore`, `markContradicted`, `proposeDeletion` via `GoverningMemoryGate` | Lifecycle state machine | **EXTEND** | Add `proposeRollback(memoryId, targetVersion, opts)` creating a governed `UPDATE` proposal from a verified prior version snapshot |
| `backend/memory/MemoryLifecycleHistory.ts` | Append-only crash-safe JSONL (`memory_lifecycle_history.jsonl`) with `ownerId`/`actorId`/`approverActorId` separation | Audit attribution & crash recovery | **EXTEND** | Add `ROLLBACK` `LifecycleAction` and non-secret version pointer metadata (while keeping raw secrets/text scrubbed from audit logs, or storing encrypted version snapshots separately) |
| `backend/memory/MemoryPersistenceContext.ts` | Private `AsyncLocalStorage`, `verifyGovernanceProof`, single-use proof consumption | Cryptographic persistence boundary | **REUSE AS-IS** | Zero changes needed |
| `backend/companion/GoverningMemoryTypes.ts` | `MemoryWriteRequest`, `MemoryWriteApproval`, `GovernanceProof`, `dedupHint`, `modifiedMemory` | Proposal & proof contracts | **EXTEND** | Support batch/group learning metadata (`batchId`, `learningIntent`) and explicit `beforePreview` / `afterPreview` metadata for updates/rollbacks |
| `backend/companion/GoverningMemoryGate.ts` | Mandatory Tier 2 gate: `always_ask`, step-up, `oneTimeToken`, `payloadHash`, `dedupHint`, `ApprovalQueueStore`, `onApprovedCommit` | Human approval & governance proof | **EXTEND** | Support explicit human `modifiedMemory` editing during approval (re-hashing & validating via DLP/sanitizer when operator edits in UI) without weakening tamper protection |
| `backend/companion/ApprovalQueueStore.ts` | AES-256-GCM encrypted `.enc` + `.bak` durable queue persistence | Restart recovery of pending proposals | **REUSE AS-IS** | Zero changes needed |
| `backend/companion/SessionContextManager.ts` | RAM-only 50-turn FIFO ring buffer per `sessionId` | Session-only context | **EXTEND** | Add optional ephemeral `sessionLearningItems` map (RAM-only, TTL-bound, DLP/injection-scrubbed) for temporary learning that must never touch `memories.json` |
| `backend/knowledge/EmbeddingEngine.ts` | Gemini neural embeddings + deterministic offline lexical fallback | Semantic vector generation | **REUSE AS-IS** | Zero changes needed |
| `backend/knowledge/KnowledgeGraphMemoryBridge.ts` & `KnowledgeGraphCoordinator.ts` | Syncs approved canonical `EnhancedMemory` to `KnowledgeGraphStore` post-commit (`kg_mem_<id>`, scoped entities, `CONTRADICTS`/`SUPERSEDES` edges) | Post-commit KG synchronization & isolation | **REUSE AS-IS** | Zero changes needed |
| `backend/knowledge/KnowledgeGraphTypes.ts` | 30 node types, 50 relation types, `GraphAccessScope`, `isNodeAccessibleInScope` | KG taxonomy & ACL | **REUSE AS-IS** | Zero changes needed |
| `backend/companion/AdaptiveContextRetriever.ts` | Two-pass DLP/injection-fenced retrieval combining Persona, Session, Memories, Project, and KG within char budget | Future retrieval & context injection | **EXTEND** | Inject ephemeral `SessionContextManager` temporary learning items as `session`-scoped untrusted context without persisting them |
| `backend/explainability/ExplainabilityService.ts` | `explainMemoryRetrieval` (verified vs inferred vs unverified, stale, conflict, fallback mode) | Retrieval explainability & diagnostics | **REUSE AS-IS** | Optionally add learning proposal/history explanation helper |
| `backend/projects/ContextManager.ts` | Single budgeted assembly pass (`buildCompleteSystemInstructions`) with pinned `BASE_INSTRUCTIONS` | Prompt assembly | **REUSE AS-IS** | Zero changes needed |
| `backend/knowledge/KnowledgeManager.ts`, `ContentExtractor.ts`, `PdfExtractor.ts`, `backend/multimodal/DocumentUnderstanding.ts` | File/URL/PDF/Markdown/HTML/code parsing (25 MB / 5 MB zip-bomb limits, SSRF checks, path boundary) into `VectorStore` or `DocumentAnalysisResult` | Document ingestion & safe parsing | **INTEGRATE** | Wire parsed/sanitized document sections from `ContentExtractor` / `PdfExtractor` / `DocumentUnderstanding` into structured learning candidate extraction → `GoverningMemoryGate` |
| `backend/research/browser/KnowledgeProposalPipeline.ts` & `ProposalIntegrationGate.ts` | In-memory 10-stage research/skill proposal pipeline writing directly to `KnowledgeNodeStore` | Research-to-KG proposal staging | **INTEGRATE** (or **NOT REQUIRED** for prompt learning) | Do not duplicate approval UIs; align research knowledge commits to route through `GoverningMemoryGate` or keep clearly scoped to Stage 5 browser research |
| `backend/gateway/HttpGateway.ts` & `backend/server.ts` | `/api/memories*`, `/api/brain/*`, `/api/knowledge/*`, `/api/remote/memory*`, `/api/companion/memory/requests*` | REST & approval endpoints | **EXTEND** | Add prompt-learning proposal/preview, document-learning ingestion, temporary session learning, and rollback proposal endpoints (or extend `/api/brain/learn` + `/api/memories/*`) |
| `frontend/lib/memoryTypes.ts` | Mirror of `EnhancedMemory` & 8 `KnowledgeCategory` | Frontend type alignment | **EXTEND** | Add learning proposal batch/version-diff/rollback types |
| `frontend/components/MemoryDashboard.tsx` & `MemoryApprovalDashboard.tsx` & `frontend/App.tsx` | Committed memory browser, provenance drawer, pending approval queue, step-up modal, non-optimistic HTTP 202 handling | Proposal review, conflict warnings, approval UI | **EXTEND** | Add inline proposal editing, before/after diff view for updates/rollbacks, batch document candidate review, and learning history/temporary learning tab |
| `backend/tools/ToolOrchestrator.ts` | `LIVE_TOOLS` execution through `SecurityPolicyEngine`, `OutputDataFirewall`, `GoverningMemoryGate` (`saveCustomMemory`, `ingestKnowledge`) | Live tool execution & governance | **EXTEND** | Keep 129 `LIVE_TOOLS` invariant intact unless phase explicitly approves tool additions; route `saveCustomMemory` / new learning handlers through shared service |
| `desktop_agent/registry.py` | OS/file/browser/coding Python tools (`readFile`, `listFiles`, etc.); zero independent memory store | Workspace file read for document learning | **REUSE AS-IS** | No new memory store on desktop agent |
| `android/.../SharedMemoryAdapter.kt` & `MyraaApiClient.kt` | Offline mutation queue + `/api/remote/memory*` sync | Cross-surface Android memory sync | **EXTEND** | Fix optimistic active cache insertion on Android `create`/`delete` (align with server `pending_approval` 202 status) and surface learning proposals if mobile review is desired |

---

## 5. Capability-by-Capability Implementation Assessment

### 3.1 Explicit Learning Intent Detection — **PARTIAL**
- **What exists:**
  - `LearningSignalDetector.detectSignal()` (`backend/brain/LearningSignalDetector.ts:20-344`) deterministically classifies English/Hindi/Hinglish utterances into 9 fixed preference/correction keys (`comm.format`, `comm.verbosity`, `coding.indentation`, `comm.tone`, `comm.language`, `ui.theme`, `workflow.preferred_editor`, `behavior.correction`, `comm.reinforced_pattern`) plus TTL qualifiers (`_detectTtl`, lines 349–375).
  - `QueryUnderstandingEngine.analyzeQueryContext()` (`backend/companion/QueryUnderstandingEngine.ts`) classifies *query* intent (`factual | explanatory | task_oriented | unknown`) and maps queries to the 8 `KnowledgeCategory` values, but does **not** classify *learning* intent.
  - `IntentResolver.resolveFromUtterance()` (`backend/orchestrator/IntentResolver.ts:166`) resolves device/media/file/code intents, not knowledge-learning intents.
- **What is missing:** Cannot distinguish:
  1. Normal question vs. normal single-task instruction vs. explicit persistent learning request (*"Remember that our API uses RFC 7807..."*, *"Learn this workflow..."*).
  2. Temporary session-only learning vs. persistent learning for non-preference facts/rules.
  3. Existing knowledge update request vs. learning history review request vs. knowledge rollback request.

### 3.2 Knowledge Ingestion — **PARTIAL**
- **What exists:**
  - **Plain-text prompts:** Enter via `ConversationManager.handleConnection` (`backend/conversation/ConversationManager.ts:824-847`), `processCompletedLiveUserTurn` (`backend/ai/GeminiSessionFactory.ts:330`), `POST /api/brain/learn` (`backend/gateway/HttpGateway.ts:7916`), `POST /api/brain/feedback` (`HttpGateway.ts:8278`), `POST /api/memories` (`HttpGateway.ts:901`), and `POST /api/companion/memory/propose` (`backend/server.ts:902`).
  - **Markdown, Text, Code, HTML, PDF, URLs:**
    - `KnowledgeManager.ingestFile()` (`backend/knowledge/KnowledgeManager.ts:277-372`) and `ingestUrl()` (lines 377–418) parse `.pdf` (`PdfExtractor.ts`, 25 MB limit, 5 MB decompressed zip-bomb limit), `.md` (`ContentExtractor.extractFromMarkdown`), code `.ts/.tsx/.js/.jsx/.py/.json/.yaml/.yml` (`ContentExtractor.extractFromCode`), `.html/.htm` (`ContentExtractor.extractFromHtml`), and plain text; enforce workspace/safe-folder path checks (`assertAllowedPath`, lines 554–580) and SSRF validation (`isSsrfSafeUrl`, `safeSsrfFetch`), compute SHA-256 `contentHash`, chunk via `Chunker.chunkDocument()`, and store in `VectorStore` (`vectorStore.upsertDocument`).
    - `DocumentUnderstanding.analyzeDocument()` (`backend/multimodal/DocumentUnderstanding.ts:73-296`) parses `.pdf`, `.md/.markdown/.mdx`, and code/text into headings, outlines, code blocks, tables, and action items with `contentSanitizer.sanitizeDocumentContent()` fencing (`isUntrusted: true`).
    - `DocumentExtractor.extract()` (`backend/research/browser/DocumentExtractor.ts:37-149`) extracts hierarchical sections, tables, code blocks, and semver version metadata from HTML/Markdown/plain text with 25 MB / 100k char bounds and `scanForPromptInjection`.
- **What is missing:**
  - **Pasted multi-paragraph instructions** and **project documentation** have no ingestion route into `GoverningMemoryGate` / `EnhancedMemory` proposals.
  - `KnowledgeManager.ingestFile` / `ingestUrl` neither runs `isDlpClean` / `OutputDataFirewall` / `scanForPromptInjection` before indexing into `VectorStore` nor proposes structured facts into `memories.json`.
  - Section/page-level references (`pageCount` is estimated in `PdfExtractor`, `headings`/`sections` exist in `DocumentExtractor`/`DocumentUnderstanding`) are not preserved onto `MemorySourceProvenance`.

### 3.3 Structured Knowledge Extraction — **PARTIAL**
- **What exists:**
  - `PreferenceExtractor.extractMemory()` (`backend/brain/PreferenceExtractor.ts:25-63`) extracts structured key/value preferences from `LearningSignal`.
  - `processConversationSlice()` (`backend/server_memory.ts:136-335`) uses Gemini (`GEMINI_MEMORY_MODEL || "gemini-3.5-flash-lite"`) with JSON schema to extract `{action, id, category (11 MemoryCategory), text, importance, confidence}` from dialogue slices.
  - `MemoryTypes.ts` defines the 8 Phase 13.1 `KnowledgeCategory` values (`preferences`, `project_knowledge`, `instructions`, `facts`, `concepts`, `decisions`, `task_context`, `research_knowledge`) and `resolveKnowledgeCategory()`.
- **What is missing:**
  - Neither `PreferenceExtractor` nor `processConversationSlice` extracts **procedures/workflows**, **conditions and exceptions**, `knowledgeType`, `projectId`, `tags`, `summary`, `structuredAttributes`, or `entityRefs` from a user prompt or document.
  - Only `processConversationSlice` distinguishes `"conversation_extracted"` (`verificationStatus: "unverified"`) from `"user_explicit"`; there is no extraction pipeline that separates user-provided claims vs. inferred knowledge vs. externally verified information for multi-candidate prompt learning.

### 3.4 Source Attribution & Provenance — **PARTIAL**
- **What exists:**
  - `EnhancedMemory` (`backend/memory/MemoryTypes.ts:178-210, 338-360`) supports `source`, `sourceProvenance: { sourceType, reference?, evidence?, extractedAt? }`, `confidenceBasis`, `verificationStatus`, `entityRefs`, and `governanceReference`.
  - `MemoryStore.migrateRecord()` (`backend/memory/MemoryStore.ts:105-134`) and `ApprovedMemoryPersistenceAdapter` (`lines 529-537, 768-810, 1085-1094`) preserve these fields across `CREATE`, `UPDATE`, `MERGE`, and disk reloads.
  - `MemoryQualityValidator` (`backend/memory/MemoryQualityValidator.ts:29-41, 286-332`) validates `KNOWN_PROVENANCE_SOURCE_TYPES` (including `user_approved_instruction`, `project_document`, `research_source`) and runs DLP checks on `reference` and `evidence`.
- **What is missing:**
  - `MemorySourceProvenance` lacks explicit structured fields for `documentName`, `section` / `pageNumber`, `contentHash` (fingerprint), and `author` (currently only freeform `reference` and `evidence` exist).
  - `HttpGateway.POST /api/memories` (`HttpGateway.ts:943-968`) does not accept or populate `sourceProvenance`, `knowledgeType`, `summary`, `tags`, or `entityRefs` from callers (it only passes `projectId`, `memoryScope`, `confidenceBasis`, `verificationStatus`, `relationships`).
  - `CognitiveMemoryStore.saveMemory` (`CognitiveMemoryStore.ts:415-458`) sets `provenance: "cognitive_memory:${memory.id}"` on the `MemoryWriteRequest` but omits `proposedMemory.sourceProvenance`.

### 3.5 Validation, Deduplication & Contradiction — **PASS (with minor extension needed)**
- **What exists:**
  - `MemoryQualityValidator.validateMemory()` + `checkQualityWithDuplicates()` (`backend/memory/MemoryQualityValidator.ts:96-393`) validates text, DLP across 5 fields, `confidenceScore` bounds `[0, 1]`, ISO8601 timestamps, relationship IDs, `sourceProvenance`, verification/source consistency, and duplicate/conflict warnings.
  - `MemoryDeduplicator` (`backend/memory/MemoryDeduplicator.ts:556-955`) implements `classifyMemoryComparison()` and `findSimilarSemantic()`, explicitly separating `exact_duplicate`, `paraphrase_duplicate`, `summary_duplicate`, `project_decision_duplicate`, `historical_change` (`HISTORICAL_CHANGE_RE`), `different_context` (`CONTEXT_QUALIFIER_PATTERNS` for dev/staging/prod/mobile/desktop/phase/version), `different_scope` (`isScopeCompatibleForDedup` for owner/project/session/device), `unverified_disagreement`, and `actual_contradiction` (polarity, numeric tokens, `COMPETING_VALUE_GROUPS`, assignment conflicts).
  - `GoverningMemoryGate.requestWrite()` (`backend/companion/GoverningMemoryGate.ts:801-848`) automatically computes `dedupHint` and forces `requiresConflictOrMergeReview = true` (blocking auto-approval) on `conflict` or `similar` matches.
  - `MemoryConsolidationEngine` (`backend/memory/MemoryConsolidationEngine.ts`) performs governed `duplicate_merge`, `conflict_review`, `historical_supersession`, and `summary_consolidation` proposals.
- **Nuance / Gap:**
  - In `DeduplicationEngine.checkDuplicate()` (`backend/brain/DeduplicationEngine.ts:25-43`) and `MemoryDeduplicator.findSimilar()` (`backend/memory/MemoryDeduplicator.ts:650-685`), same-`key` items with low Jaccard similarity or divergent values are treated as `"contradict"` / `"conflict"`. While `hasDistinctContextQualifiers` prevents dev-vs-prod false conflicts in `MemoryDeduplicator`, multi-valued preferences (e.g., *"I like Python"* + *"I also like Rust"* if assigned the same key `skill.language` without distinct keys or additive semantics) could trigger a false contradiction unless assigned distinct keys or list-valued attributes.

### 3.6 Temporary vs Persistent Knowledge — **PARTIAL**
- **What exists:**
  - `SessionContextManager` (`backend/companion/SessionContextManager.ts`) keeps conversation turns strictly in RAM (50-turn FIFO per `sessionId`, 30-min timeout, DLP + prompt-injection scrubbed).
  - `GoverningMemoryGate` supports `"session_only"` policy (`GoverningMemoryGate.ts:613-615`, throwing `POLICY_PROHIBITS_WRITE`) and `memoryScope: "session"` (`MemoryTypes.ts:175`).
  - `LearningSignalDetector._detectTtl()` sets `isTemporary: true` and `ttlMs` (e.g. `"for this session"`, `"for today"`, `"for now"`).
- **Critical Gap:**
  - When a user gives a temporary instruction (`isTemporary: true`, e.g. *"for this session only, use 4 spaces"*), `CognitiveLearningCoordinator.processUserInput()` still calls `CognitiveMemoryStore.saveMemory()`, which queues a **persistent** `MemoryWriteRequest` in `GoverningMemoryGate` with `expiresAt`! And `memoryScope: "session"` in `MemoryStore` still persists to `memories.json` if approved!
  - `SessionContextManager` has no dedicated store for structured **session-only temporary learned rules/knowledge** that remain strictly in RAM, never enter `GoverningMemoryGate` or `memories.json`, and expire cleanly when the session ends.

### 3.7 Owner & Project Learning Profiles — **PASS (with assembly helper needed)**
- **What exists:**
  - Canonical `EnhancedMemory` already carries `ownerId`, `projectId`, `deviceId`, `memoryScope` (`"owner" | "project" | "session" | "device"`), `tags`, `category`, `knowledgeType`, and `structuredAttributes.sessionId`.
  - `matchesMemoryAccessScope()` (`backend/memory/MemorySearch.ts:279-337`) and `isNodeAccessibleInScope()` (`backend/knowledge/KnowledgeGraphTypes.ts:262-329`) enforce strict owner, project, session, device, external, and step-up boundaries.
  - `ProjectStore` (`backend/projects/ProjectStore.ts`), `ProjectDecisionStore` (`backend/projects/ProjectDecisionStore.ts`), and `QueryUnderstandingEngine` (`backend/companion/QueryUnderstandingEngine.ts`) resolve active/known projects deterministically without fabrication.
  - `GeminiSessionFactory.extractLiveCallerScope()` (`backend/ai/GeminiSessionFactory.ts:126-202`) derives authoritative `ownerId`, `deviceId`, `role`, `sessionId`, `isExternal`, and `isStepUpAuthenticated` strictly from server-bound WebSocket/HTTP auth state.
- **Assessment:** Project and owner learning profiles can be assembled **directly** from existing canonical `memories.json` + `ProjectStore` + `KnowledgeGraphCoordinator` queries without creating a separate profile database. Only an authoritative project-resolution helper on REST `/api/brain/*` (which currently lacks `projectId` handling in `/api/brain/learn` and `/api/brain/preferences`) is needed.

### 3.8 Approval & Persistence — **PASS (with one UI-edit gap)**
- **What exists:** Exact canonical path verified:
  `Candidate → GoverningMemoryGate.requestWrite() → ApprovalQueueStore (AES-256-GCM .enc + .bak) → Human approval (POST /api/companion/memory/requests/:id/confirmation-token + /approve) → GovernanceProof (HMAC-SHA256, 60s TTL) → ApprovedMemoryPersistenceAdapter.commitApproved() → MemoryPersistenceContext (AsyncLocalStorage, single-use proof) → MemoryStore.save() (AES-256-GCM memories.json) → post-commit MemoryLifecycleHistory + MemoryVectorIndex + KnowledgeGraphCoordinator + invalidateInstructionsCache()`.
- **Verified Behaviors:**
  - `CREATE`: semantic dedup (`exact` updates/reinforces, `similar` merges with `decisionHistory`, `conflict` flags existing `needs_revalidation` + creates `low` confidence record with `contradicts`), or creates new record (`version: 1`).
  - `UPDATE`: checks ownership, forbids sensitive category downgrade, enforces `expectedVersion` optimistic lock, increments `version + 1`.
  - `MERGE`: checks ownership on both target and source, preserves sensitive category across both, blocks cross-project/cross-session merges, appends `decisionHistory`, removes `mergeSourceId`, records `SUPERSEDE` transition.
  - `ARCHIVE` (and `SUPERSEDE` via `UPDATE`/`ARCHIVE`): sets `status: "archived"` (`version + 1`), records lifecycle event.
  - `DELETE`: permanently removes record from `memories.json`, records non-reversible `DELETE` event preserving original `ownerId`.
  - `Rejection / Cancellation / Expiry`: `_closeUnapprovedRequest` and `expireStale` mark terminal status (`rejected` / `cancelled` / `expired`), wipe `oneTimeToken`, persist queue state, and write zero canonical records.
  - `Persistence failure`: `runAuthorizedPersistence` consumes `proofId` **before** disk I/O (fail-closed against replay); `GoverningMemoryGate` marks failed proposals `rejected` (`MEMORY_PERSISTENCE_FAILED`) and clears staged intents in `MemoryLifecycleHistory`.
  - `Restart recovery`: `ApprovalQueueStore.loadSync()` recovers pending proposals with `.bak` fallback and quarantines corrupt files without auto-approving; `MemoryLifecycleHistory.reconcileWithStore()` reconciles interrupted commit intents against `memories.json`.
- **Bypass Audit:**
  - `KnowledgeManager.ingestFile` / `ingestUrl` writes to `VectorStore` (`data/knowledge_vectors.json`), and `KnowledgeGraphCoordinator.processUtterance` / `createNode` / `createEdge` / `ProposalIntegrationGate.integrateProposal` write to `KnowledgeGraphStore` without passing through `GoverningMemoryGate`. Canonical `memories.json` itself has **zero** un-governed write bypasses (enforced at runtime by `assertActivePersistenceSession()`).
- **Minor Gap:** `GoverningMemoryGate.approveWrite()` (`GoverningMemoryGate.ts:1087-1106`) rejects any `payloadOverride` (`modifiedMemory`) whose hash differs from `request.payloadHash`, blocking operator edits to extracted learning candidates prior to approval.

### 3.9 Versioning, Learning History & Rollback — **PARTIAL (Rollback MISSING)**
- **What exists:**
  - `EnhancedMemory.version` (`MemoryTypes.ts:306`) increments monotonically on `UPDATE`, `MERGE`, `ARCHIVE`, and `exact`/`similar` `CREATE` merges (`ApprovedMemoryPersistenceAdapter.ts:547, 618, 813, 890, 936`).
  - `expectedVersion` optimistic concurrency check blocks stale updates/deletes/archives/merges (`STALE_RECORD_CONFLICT`).
  - `MemoryLifecycleHistory` (`backend/memory/MemoryLifecycleHistory.ts`) durably logs `FLAG_FOR_REVIEW`, `VERIFY`, `SUPERSEDE`, `RESTORE`, `ARCHIVE`, `MARK_CONTRADICTED`, `DELETE` with separate `ownerId`, `actorId`, and `approverActorId` attribution, and `GET /api/memories/lifecycle-history` (`HttpGateway.ts:1259`) exposes owner- and step-up-scoped history.
  - `MemoryLifecycleEngine.restore()` (`backend/memory/MemoryLifecycleEngine.ts:415-472`) restores `archived` → `active` via `GoverningMemoryGate`.
- **What is missing:**
  - **Content/Attribute Rollback:** `MemoryLifecycleHistory` intentionally strips `text`, `rawText`, and `rawSignal` (`FORBIDDEN_AUDIT_KEYS`, `MemoryLifecycleHistory.ts:93-105`), and `ApprovedMemoryPersistenceAdapter._applyMemoryMutation` overwrites `text`, `key`, `tags`, `structuredAttributes`, etc. on `UPDATE` without saving a prior-version content snapshot (`versionHistory` only exists for `MERGE`/`similar` in `structuredAttributes.decisionHistory`).
  - Therefore, **before/after comparison**, **previous-version identification for edited records**, **rollback proposal creation**, and **approved version restoration** (e.g., rolling `v3` back to `v2`) are **MISSING**.

### 3.10 Brain Retrieval & Knowledge Graph Integration — **PASS**
- **What exists:**
  - Pending proposals reside exclusively in `GoverningMemoryGate` / `ApprovalQueueStore` (`memory_approval_queue.enc`) and **never** enter `memories.json`, `memory_vectors.json`, or `KnowledgeGraphStore`.
  - Only post-commit in `ApprovedMemoryPersistenceAdapter.commitApproved()` (`lines 407-437`) do `memoryVectorIndex.syncWithMemories()`, `knowledgeGraphCoordinator.syncFromCanonicalMemories()`, and `invalidateInstructionsCache()` run.
  - `AdaptiveContextRetriever.retrieveAndAssembleContext()` (`backend/companion/AdaptiveContextRetriever.ts`) + `ContextManager.buildCompleteSystemInstructions()` (`backend/projects/ContextManager.ts`) + `GeminiSessionFactory.processCompletedLiveUserTurn()` (`backend/ai/GeminiSessionFactory.ts`) inject scoped, budgeted, two-pass DLP/injection-fenced memories, KG relations (`VERIFIED` vs `INFERRED`), and adaptive brain directives into Gemini Live and task execution (`StepExecutor`), with full `ExplainabilityService.explainMemoryRetrieval()` support.

### 3.11 Observability & Learning History — **PARTIAL**
- **What exists:**
  - `RuntimeObservability.ts` (`backend/diagnostics/RuntimeObservability.ts`) provides `deepSanitizeDiagnostic()`, `sanitizeDiagnosticString()`, fixed-cardinality counters (`runtimeMetrics`), and bounded NDJSON logs.
  - `SecurityAuditLogger` logs governance proposals, approvals, rejections, cancellations, DLP/injection blocks, step-up checks, and persistence failures.
  - `AdaptiveContextRetriever` records `retrievalMode` (`gemini_online` vs `deterministic_fallback`), `usedFallback`, `scoreDistribution`, `conflictCount`, `staleCount`, `latencyMs`, `budgetUtilization`, and `filteredOutCount`.
- **What is missing / Privacy Risk Check:**
  - Dedicated learning-pipeline telemetry counters/events for **explicit learning intent detection**, **extraction outcome counts**, **validation failures**, **rollback requests**, and **temporary session learning lifecycle** do not yet exist.
  - `MemoryLifecycleHistory` and `RuntimeObservability` successfully scrub secrets and raw `text` (`FORBIDDEN_AUDIT_KEYS` / `SENSITIVE_KEY_PATTERN`); however, raw `console.log("[Memory] Processing ... memory updates:", JSON.stringify(transactions))` in `backend/server_memory.ts:284` logs extracted memory `text` directly to stdout without DLP/PII redaction—this is a privacy hygiene gap if PII is extracted prior to screening.

---

## 6. End-to-End Data Flow Audit (Workflows A–F)

### Workflow A — Plain-Text Persistent Learning
`User prompt → intent detection → extraction → validation → existing-memory comparison → learning proposal → human approval → canonical commit → future retrieval`
- **Existing Implementation:** Live voice/text turns hit `ConversationManager` → `processCompletedLiveUserTurn` → `CognitiveLearningCoordinator.processUserInput` → `LearningSignalDetector` → `PreferenceExtractor` → `DeduplicationEngine` → `CognitiveMemoryStore.saveMemory` → `GoverningMemoryGate.requestWrite` (runs `findSimilarSemantic` for `dedupHint`) → `ApprovalQueueStore` → `MemoryApprovalDashboard` → `POST /api/companion/memory/requests/:id/approve` → `ApprovedMemoryPersistenceAdapter.commitApproved` → `MemoryStore.save` → `MemoryVectorIndex` + `KnowledgeGraphCoordinator` + `invalidateInstructionsCache()` → `AdaptiveContextRetriever` / `AdaptivePromptSynthesizer`. REST `POST /api/brain/learn` also queues into `GoverningMemoryGate`.
- **Missing Connections & Contracts:**
  - Only the 9 regex preference/correction keys work deterministically via `LearningSignalDetector`. General natural-language instructions, rules, facts, concepts, decisions, and workflows return `null` from `detectSignal()` (`action: "ignored"` in live turns; fallback `preference.custom_<ts>` raw utterance in `/api/brain/learn`).
  - `MemoryQualityValidator` is **not** invoked inside `CognitiveLearningCoordinator` or `GoverningMemoryGate.requestWrite()` (only DLP/injection screening runs in `_screenMemoryContent`).
  - `CognitiveLearningCoordinator` runs `DeduplicationEngine` (Jaccard-only, no semantic embeddings) and immediately calls `supersedeMemory` (`ARCHIVE`) + `saveMemory` (`CREATE`) as two unlinked requests when a contradiction occurs, rather than a previewed conflict/update proposal.
- **Security Checkpoints:** DLP (`isDlpClean` + `OutputDataFirewall`), `ContentSanitizer.scanForPromptInjection`, RBAC (`READ_ONLY_ROLES`), Emergency Stop, Security Lockdown, step-up auth for sensitive categories, `oneTimeToken` + `payloadHash`, `GovernanceProof`.
- **Tests Available:** `phase18_adaptive_personal_brain.test.ts`, `phase12_3_memory_architecture_write_routing.test.ts`, `phase12_6_memory_approval_workflow_ui.test.ts`, `phase12_8_advanced_brain_live_integration.test.ts`, `phase13_11_brain_integration_e2e_acceptance.test.ts`.

### Workflow B — Temporary Learning
`User instruction → session scope → temporary context use → session expiration → verify no persistent memory write`
- **Existing Implementation:** `SessionContextManager` stores RAM-only conversation turns per `sessionId` (evicted after `sessionTimeoutMs` or 50 turns). `LearningSignalDetector._detectTtl` detects temporary qualifiers (`isTemporary`, `ttlMs`). `GoverningMemoryGate` has `session_only` policy mode (blocks all persistent writes).
- **Missing Connections & Contracts:** `CognitiveLearningCoordinator` does **not** route `isTemporary: true` (or explicit *"remember just for this session"* instructions) into `SessionContextManager` RAM state; instead, it routes them to `GoverningMemoryGate.requestWrite()` with `expiresAt`, creating a **persistent proposal** on disk (`memory_approval_queue.enc`) that, if approved, writes to `memories.json`. `AdaptiveContextRetriever` reads `SessionContextManager.getTurns()` (raw turns) but has no structured temporary-learning slot.
- **Security Checkpoints:** `SessionContextManager.appendTurn` already enforces DLP redaction, Gemini key redaction, prompt-injection defanging, and session isolation.
- **Tests Available:** `adaptive_context_retriever.test.ts` (Tests 5–9 verify RAM-only session isolation and no disk persistence for turns), `phase18_adaptive_personal_brain.test.ts` (Tests 7.1–7.3 test TTL detection & expiration in `CognitiveMemoryStore`, not RAM-only session learning).

### Workflow C — Project-Specific Learning
`Project instruction → authoritative project resolution → project-scoped proposal → approval → canonical commit → retrieval only within authorized project scope`
- **Existing Implementation:**
  - `GeminiSessionFactory.processCompletedLiveUserTurn` resolves `activeProject` from `ContextFusionEngine` / `projectStore.getActiveProject()` (`lines 417-442`).
  - `HttpGateway.POST /api/memories` and `server.ts /api/companion/memory/propose` accept `projectId` and `memoryScope`; `GoverningMemoryGate` defaults `memoryScope` to `"project"` when `projectId` is present (`line 677`).
  - `matchesMemoryAccessScope` (`MemorySearch.ts:308-313`) and `isNodeAccessibleInScope` (`KnowledgeGraphTypes.ts:285-293`) isolate retrieval by `projectId`.
- **Missing Connections & Contracts:**
  - `processCompletedLiveUserTurn` passes `contextId` to `CognitiveLearningCoordinator.processUserInput(cleanText, contextId, actorContext)`, which **ignores `_contextId`** (`CognitiveLearningCoordinator.ts:83`) and does **not** accept or propagate `projectId` or `memoryScope: "project"`!
  - `HttpGateway.POST /api/brain/learn` (`line 7951`) does not accept or resolve `projectId`.
  - `POST /api/memories` trusts raw `req.body.projectId` string without validating against `ProjectStore` (so typos or unauthorized project names are not normalized/verified).
  - `matchesMemoryAccessScope` (`MemorySearch.ts:308-313`): when `opts.projectId` is set, if `memory.projectId` is empty (`!memProj`), the check `if (memProj && memProj !== ...)` allows **unscoped/global** memories (`!memProj`) alongside matching project memories, whereas `MemoryConsolidationEngine` excludes `!m.projectId` when `options.projectId` is set. Needs explicit policy alignment (`includeUnscopedOwnerMemories` vs strict project-only).
- **Tests Available:** `phase13_1_structured_knowledge_schema.test.ts` (#6), `phase13_5_advanced_context_retrieval_intelligence.test.ts` (#4–11), `phase13_9_knowledge_graph_sync_integrity_closure.test.ts` (#4).

### Workflow D — Document Learning
`Document input → ingestion → safe parsing → source attribution → extraction → validation → multiple candidates → approval → persistence`
- **Existing Implementation:** `KnowledgeManager.ingestFile` / `ingestUrl` parses PDF/MD/HTML/code/text (with path boundary, SSRF, 25 MB / 5 MB limits) into `VectorStore`. `DocumentUnderstanding` parses PDF/MD/text into fenced `DocumentAnalysisResult`. `DocumentExtractor` extracts hierarchical sections, tables, code blocks, version metadata, and injection scans.
- **Missing Connections & Contracts:**
  - **No end-to-end document-to-memory-proposal pipeline exists.** There is no service or API endpoint that takes a workspace document / pasted Markdown / text document, chunks/sections it with section/page attribution, extracts **multiple atomic `EnhancedMemory` candidates**, validates/deduplicates each against `memories.json`, and queues a grouped batch of `MemoryWriteRequest`s in `GoverningMemoryGate` for human batch/individual approval.
- **Tests Available:** `tests/unit/knowledge.test.ts` (tests parsing, chunking, SSRF, workspace path bounds into `VectorStore` only), `tests/integration/stage5_adaptive_knowledge_ingestion.test.ts` (tests in-memory `KnowledgeProposalPipeline` into `KnowledgeNodeStore` only).

### Workflow E — Existing Knowledge Update
`New information → existing-memory comparison → conflict analysis → version preview → governed update/supersession → lifecycle history`
- **Existing Implementation:** `MemoryDeduplicator.findSimilarSemantic` + `classifyMemoryComparison` classifies updates/conflicts/historical changes; `GoverningMemoryGate` attaches `dedupHint` to pending proposals; `MemoryConsolidationEngine` creates `UPDATE` / `MERGE` / `SUPERSEDE` proposals; `ApprovedMemoryPersistenceAdapter` increments `version` (`expectedVersion` lock) and records `MemoryLifecycleHistory`.
- **Missing Connections & Contracts:**
  - No **explicit prompt-driven update detector** (e.g., *"Update my database preference from MongoDB to PostgreSQL"*).
  - No structured **before/after diff preview** (`previousText`, `previousAttributes`, `proposedText`, `proposedAttributes`) on `MemoryWriteRequest` or in `MemoryApprovalDashboard`.
- **Tests Available:** `phase13_7_memory_consolidation_conflict_completion.test.ts`, `phase13_3_lifecycle_durability_freshness_closure.test.ts`, `phase13_10_governance_metadata_sensitive_merge_closure.test.ts`.

### Workflow F — Rollback
`Rollback request → authorized version selection → before/after preview → rollback proposal → human approval → persistence → history verification`
- **Existing Implementation:** `MemoryLifecycleEngine.restore()` restores `archived` → `active` via `GoverningMemoryGate` and logs `RESTORE` in `MemoryLifecycleHistory`. `ProposalIntegrationGate` has an in-memory `rollbackAuditToken` for research KG nodes only (not canonical `memories.json`).
- **Missing Connections & Contracts:**
  - **Version Snapshot Retention:** Updating a canonical `EnhancedMemory` overwrites `text` and attributes in `memories.json` without preserving a reversible prior version snapshot.
  - **Rollback Proposal API & UI:** No `ROLLBACK` lifecycle action, no `GET /api/memories/:id/versions` endpoint, no `proposeRollback()` method in `MemoryLifecycleEngine`, and no rollback UI in `MemoryDashboard` / `MemoryApprovalDashboard`.
- **Tests Available:** `phase13_2_memory_quality_lifecycle_engine.test.ts` & `phase13_3_lifecycle_durability_freshness_closure.test.ts` verify `ARCHIVE → RESTORE` (status restore only, not content/version rollback).

---

## 7. Security & Threat Model Audit

Verification of existing security controls across all 16 threat vectors and the canonical security pipeline:

| # | Threat Vector | Current Status | Evidence & Gap Notes |
|---|---|---|---|
| 1 | **AI self-approval prevention** | **PASS** | `GoverningMemoryGate._assertActorCanMutate()` (`GoverningMemoryGate.ts:336-371`) blocks AI actors (`ai`, `myraa`, `llm`, `model`, `assistant`, `server_memory`, `memory_extractor`, `ai:*`, `llm:*`, `agent:*`); `server_memory.ts:371, 413, 454` hardcodes `isStepUpAuthenticated: false`; default policy is `always_ask`. |
| 2 | **Unauthorized memory reads & writes** | **PASS** | All `/api/memories*`, `/api/brain/*`, `/api/remote/memory*` routes enforce `requireAuthenticatedClient`; `READ_ONLY_ROLES` (`guest`, `read_only`) blocked from mutations & pending queue (`server.ts:741`); `assertTargetOwnership` (`ApprovedMemoryPersistenceAdapter.ts:199`) blocks cross-owner mutations; `matchesMemoryAccessScope` enforces read isolation. |
| 3 | **Forged approval flags & client trust fields** | **PASS** | `server.ts:989-1018` (`handleApprove`) and `HttpGateway.ts:7924-7949, 8286-8297` explicitly reject `approved`, `isStepUpAuthenticated`, `autoApprove`, `bypassApproval`, `actorId`, `role` (`SPOOFED_TRUST_REJECTED`); `MemoryApprovalDashboard.ts:278-289` (`buildSafeApprovalBody`) strips forbidden keys client-side. |
| 4 | **Replay & cross-session approval attempts** | **PASS** | `GoverningMemoryGate._assertActorCanMutate` enforces `sessionId` binding (`UNAUTHORIZED_SESSION`, `line 419`); `oneTimeToken` wiped on use (`line 1084`); `MemoryPersistenceContext` enforces single-use `_consumedProofs` (`GOVERNANCE_PROOF_ALREADY_CONSUMED`) and `_activeSessions` concurrency lock (`GOVERNANCE_PROOF_IN_FLIGHT`). |
| 5 | **Sensitive-category step-up** | **PASS** | `SENSITIVE_CATEGORIES = {"identity", "credentials", "behavior", "command_pattern"}`; checked against both proposed and live target/source records (`_resolveEffectiveCategory`, `GoverningMemoryGate.ts:472-509`, `server.ts:775-820`), blocking category downgrade (`CATEGORY_DOWNGRADE_FORBIDDEN`) and triggering `/api/security/step-up/request` + `/verify` PIN flow. |
| 6 | **Cross-owner & cross-project leakage** | **PASS (minor REST gap)** | `MemorySearch`, `MemoryConsolidationEngine`, `KnowledgeGraphTypes`, and `AdaptiveContextRetriever` enforce owner/project/device/session isolation. **Gap:** `POST /api/brain/learn` lacks `projectId` scoping; `MemorySearch` (`line 309`) includes unscoped (`!memProj`) records when `opts.projectId` is given. |
| 7 | **Prompt injection in supplied documentation** | **PASS (partial on `KnowledgeManager`)** | `DocumentUnderstanding` (`DocumentUnderstanding.ts:140, 230, 273`) and `DocumentExtractor` (`DocumentExtractor.ts:72`) scan/defang injections and mark `isUntrusted: true`; `GoverningMemoryGate._screenMemoryContent` (`lines 554-571`) rejects injections on all memory proposals; `AdaptiveContextRetriever` fences with `<<<UNTRUSTED_ADAPTIVE_CONTEXT>>>`. **Gap:** `KnowledgeManager.ingestFile` / `ingestUrl` does not run `scanForPromptInjection` before writing chunks to `VectorStore`. |
| 8 | **Malicious source content** | **PARTIAL** | `PdfExtractor` enforces 25 MB file size and 5 MB decompressed zip-bomb cap; `ContentExtractor` strips `<script>`, `<iframe>`, etc. **Gap:** If raw uploaded text/documents are passed to an LLM extractor for Phase 14 learning, the extraction prompt must enforce strict untrusted-data delimiter fencing (mirroring `server_memory.ts:192-205`). |
| 9 | **Secrets & PII in extracted candidates** | **PASS (stdout logging gap)** | `isDlpClean` (`SharedMemoryManager.ts:62-82, 261`) + `OutputDataFirewall` + `MemoryQualityValidator` + `GoverningMemoryGate._screenMemoryContent` block API keys, JWTs, PEM keys, passwords, cards, OTPs before persistence. **Gap:** `server_memory.ts:284` logs `JSON.stringify(transactions)` unredacted to `console.log` before `GoverningMemoryGate` screening. |
| 10 | **DLP before persistence, retrieval & output** | **PASS** | Enforced at `GoverningMemoryGate._screenMemoryContent`, `AdaptiveContextRetriever` two-pass sanitization, `filterMemoriesForWsBroadcast`, `HttpGateway` `OutputDataFirewall.sanitizeResult`, and `ExplainabilityFormatter`. |
| 11 | **SSRF & unsafe external doc fetching** | **PASS** | `KnowledgeManager.readUrl` (`KnowledgeManager.ts:224-229`) and `KnowledgeProposalPipeline.discover` (`KnowledgeProposalPipeline.ts:76`) validate URLs with `isSsrfSafeUrl` / `safeSsrfFetch` / `researchSecurityGate.validateUrl`. |
| 12 | **Path traversal & unauthorized workspace access** | **PASS** | `KnowledgeManager.assertAllowedPath` (`KnowledgeManager.ts:554-580`), `DocumentUnderstanding.validatePath` (`DocumentUnderstanding.ts:42-64`), and `StepExecutor` (`StepExecutor.ts:123`) block `..`, null bytes, and out-of-root paths. |
| 13 | **Pending proposal exposure** | **PASS** | `PublicMemoryWriteRequest` strips `oneTimeToken` (`GoverningMemoryGate.ts:1360`); `GET /api/companion/memory/requests` requires `requireLocalhost + requireOperatorSession`, non-read-only RBAC, actor scoping (`filterActor = session.role === "admin" ? undefined : session.identityId`), and `OutputDataFirewall`. Pending proposals are never read by `MemoryStore` or `KnowledgeGraphCoordinator`. |
| 14 | **Rollback authorization** | **MISSING** | Rollback proposals do not yet exist. When implemented, they **must** reuse `GoverningMemoryGate` (`UPDATE` or `RESTORE`), `expectedVersion`, `assertTargetOwnership`, `READ_ONLY_ROLES` rejection, and `SENSITIVE_CATEGORIES` step-up enforcement. |
| 15 | **Emergency Stop & Lockdown precedence** | **PASS** | `emergencyStopCoordinator.isActive()` and `securityPolicyEngine.getMode() === "LOCKDOWN"` fail closed across `GoverningMemoryGate`, `CognitiveMemoryStore`, `SharedMemoryManager`, `KnowledgeGraphStore`, `AdaptiveContextRetriever` (`failClosedOnLockdown`), `GeminiSessionFactory.processCompletedLiveUserTurn`, and all REST mutation endpoints (`assertSystemNotHalted` / `assertCompanionMutationAllowed`). |
| 16 | **Audit attribution & failure recovery** | **PASS** | `SecurityAuditLogger` + `MemoryLifecycleHistory` preserve separate `ownerId`, `actorId`, `approverActorId`; crash-safe `.pending.jsonl` reconciliation and `.enc`/`.bak` approval queue recovery are verified. |

**Security Pipeline Verification:**  
Verified in `ToolOrchestrator.ts` (`lines 429-576`) and `ToolExecutionFirewall.ts` (`lines 49-142`): tool calls route through `SecurityPolicyEngine` (which delegates scoring to `SecurityRiskEngine` at `SecurityPolicyEngine.ts:582`) / `ToolExecutionFirewall` → Confirmation (`verifyAndConsumeConfirmation` / `GoverningMemoryGate`) → `OutputDataFirewall` → `SecurityAuditLogger`. Existing `129` `LIVE_TOOLS` declarations remain untouched.

---

## 8. Data Schema & API Contract Assessment

### Existing Canonical Contracts (Reuse / Minor Extension)
1. **`EnhancedMemory` (`backend/memory/MemoryTypes.ts:268-367` & `frontend/lib/memoryTypes.ts:174-249`):**
   - Already contains `id`, `category` (11 values), `text`, `key`, `importance`, `confidence`, `source`, `status`, `expiresAt`, `version`, `ownerId`, `projectId`, `deviceId`, `deviceType`, `cognitiveMeta`, `knowledgeType` (8 values), `summary`, `tags`, `confidenceScore`, `confidenceBasis`, `verificationStatus`, `sourceProvenance`, `relationships`, `memoryScope`, `structuredAttributes`, `entityRefs`, `governanceReference`, and derived read-time `freshness`.
   - **Gap for Phase 14:**
     - `MemoryCategory` has no `"procedure"` or `"workflow"` category (though `KnowledgeCategory` has `"instructions"` and `"task_context"`, and `KnowledgeNodeType` has `"WORKFLOW"`); workflows/procedures can map cleanly to `category: "skill"` or `"decision"` + `knowledgeType: "instructions"` (or `"concepts"`) without breaking the 11-category schema, while preserving `structuredAttributes.learningType = "procedure" | "workflow" | "rule" | "decision" | ...`.
     - `MemorySourceProvenance` (`MemoryTypes.ts:178-183`) should gain optional `documentName`, `section`, `page`, `contentHash`, `author`, `conditions`, `exceptions`, and `epistemicOrigin` (or store `conditions`/`exceptions` in `structuredAttributes`).
     - `structuredAttributes.versionHistory` (bounded array of sanitized prior snapshots `{ version, updatedAt, text, summary, key, category, knowledgeType, tags, approverActorId, requestId }`) is needed to support content rollback without changing `memories.json` encryption or adding a second database.

2. **`MemoryWriteRequest` (`backend/companion/GoverningMemoryTypes.ts:31-65`):**
   - Already carries `id`, `action` (`CREATE|UPDATE|ARCHIVE|MERGE|DELETE`), `proposedMemory`, `payloadHash`, `reason`, `confidence`, `source`, `userId`, `provenance`, `status`, `dedupHint`, `memoryScope`, `projectId`, `confidenceBasis`, `verificationStatus`, `relationships`, `idempotencyKey`, `oneTimeToken`, `expiresAt`.
   - **Gap for Phase 14:** Add optional `batchId` (for multi-candidate prompt/document extractions), `learningIntent`, and `beforeSnapshot` (for `UPDATE` / `ROLLBACK` diff display in UI).

3. **REST & WebSocket Endpoints:**
   - `POST /api/memories`, `PATCH /api/memories/:id`, `DELETE /api/memories/:id`, `POST /api/memories/:id/archive`, `GET /api/memories/lifecycle-history`, `GET /api/memories/search`, `GET /api/memories/context` (`HttpGateway.ts`).
   - `POST /api/brain/learn`, `POST /api/brain/feedback`, `GET /api/brain/preferences`, `GET /api/brain/prompt`, `GET /api/brain/patterns`, `DELETE /api/brain/preferences/:id` (`HttpGateway.ts:7916-8520`).
   - `GET /api/companion/memory/requests`, `POST /api/companion/memory/requests/:id/confirmation-token`, `POST /api/companion/memory/requests/:id/approve` (and `/reject`, `/cancel`) (`backend/server.ts:736-1156`).
   - `GET/POST/PATCH/DELETE /api/remote/memory*` and `POST /api/remote/memory/sync` (`HttpGateway.ts:2499-2915`).
   - **Contract Gaps:**
     - `POST /api/memories` does not forward `knowledgeType`, `summary`, `tags`, `sourceProvenance`, `entityRefs`, or `structuredAttributes` into `proposedMemory`.
     - `POST /api/brain/learn` uses only `LearningSignalDetector` (returns single `requestId`, no `projectId`, no multi-candidate batch extraction, no temporary session-only handling).
     - `SharedMemoryAdapter.kt` (`android/.../SharedMemoryAdapter.kt:111-130, 196-198`) optimistically inserts `status = "active"` temporary items into `_cachedMemories` on `create` and deletes them on `delete`, even though the server `/api/remote/memory` & `/api/remote/memory/sync` return HTTP `202 pending_approval`. Also `SharedMemoryModels.kt` lacks Phase 13.1 fields (`projectId`, `knowledgeType`, `memoryScope`, `verificationStatus`, `sourceProvenance`).

---

## 9. Test Coverage & Execution Evidence

### 9.1 Read-Only Verification Executed During This Audit

All checks were executed **strictly offline** (isolated temporary `MYRAA_DATA_DIR` / `APPDATA`, `GEMINI_API_KEY=""`, zero live Gemini API calls, zero mutations to workspace or user data):

1. **TypeScript Type Check (`npm run lint` → `tsc --noEmit`):**
   - **Result:** **PASS** (Exit code `0`, 0 errors).
2. **Offline Memory, Brain, Knowledge, Governance, KG & Security Vitest Run (Batch 1 — 20 files):**
   - **Command:** `npx vitest run ... --fileParallelism=false` (with `GEMINI_API_KEY=""` and isolated temp `MYRAA_DATA_DIR`).
   - **Result:** **19 files passed, 1 file had 1 failure (295 / 296 tests passed, 25.07s):**
     - `tests/unit/memory.test.ts`: **65/65 passed** (498ms)
     - `tests/unit/adaptive_context_retriever.test.ts`: **33/33 passed** (169ms)
     - `tests/unit/knowledge.test.ts`: **26/26 passed** (70ms)
     - `tests/integration/phase18_adaptive_personal_brain.test.ts`: **37/37 passed** (545ms)
     - `tests/integration/phase12_3_memory_architecture_write_routing.test.ts`: **8/8 passed** (463ms)
     - `tests/integration/phase12_6_memory_approval_workflow_ui.test.ts`: **10/10 passed** (381ms)
     - `tests/integration/phase12_7_durable_memory_approval_queue.test.ts`: **5/5 passed** (293ms)
     - `tests/integration/phase12_8_advanced_brain_live_integration.test.ts`: **6/7 passed, 1 failed** (373ms) — Test #7 (`wires ConversationManager text turns over /remote-live...`) failed at `expect(capturedLiveConnectConfig?.systemInstruction).toContain(...)` because `ConversationManager.handleConnection()` calls `resolveApiKeyWithMetadata()` and rejects connections when `GEMINI_API_KEY` is intentionally empty in our offline audit environment.
     - `tests/integration/phase12_9_semantic_memory_multilingual_intelligence.test.ts`: **6/6 passed** (205ms)
     - `tests/integration/phase12_10_memory_security_data_quality_sync.test.ts`: **5/5 passed** (298ms)
     - `tests/integration/phase13_1_structured_knowledge_schema.test.ts`: **8/8 passed** (295ms)
     - `tests/integration/phase13_2_memory_quality_lifecycle_engine.test.ts`: **37/37 passed** (528ms)
     - `tests/integration/phase13_3_lifecycle_durability_freshness_closure.test.ts`: **11/11 passed** (635ms)
     - `tests/integration/phase13_4_lifecycle_audit_attribution_crash_recovery.test.ts`: **7/7 passed** (402ms)
     - `tests/integration/phase13_5_advanced_context_retrieval_intelligence.test.ts`: **8/8 passed** (556ms)
     - `tests/integration/phase13_6_semantic_search_validation.test.ts`: **4/4 passed** (136ms)
     - `tests/integration/phase13_7_memory_consolidation_conflict_completion.test.ts`: **5/5 passed** (377ms)
     - `tests/integration/phase13_9_knowledge_graph_sync_integrity_closure.test.ts`: **5/5 passed** (349ms)
     - `tests/integration/phase13_10_governance_metadata_sensitive_merge_closure.test.ts`: **4/4 passed** (298ms)
     - `tests/integration/phase13_11_brain_integration_e2e_acceptance.test.ts`: **5/5 passed** (311ms)
3. **Offline Security, Benchmark & Shared Memory Vitest Run (Batch 2 — 4 files):**
   - **Result:** **4/4 files passed (53 / 53 tests passed, 8.80s):**
     - `tests/unit/shared_memory.test.ts`: **20/20 passed** (479ms)
     - `tests/integration/prompt_injection_and_data_protection.test.ts`: **26/26 passed** (3150ms)
     - `tests/integration/phase12_11_advanced_brain_final_acceptance.test.ts`: **5/5 passed** (608ms)
     - `tests/integration/phase12_10_comprehensive_memory_benchmark.test.ts`: **2/2 passed** (268ms; reported offline benchmark: Precision@3 `0.7143`, Recall@3 `1`, MRR `1`, Conflict F1 `0.8889`, Duplicate F1 `1`, Cross-scope leakage `0`).
4. **Live External Coverage (`tests/external/*`):** Not executed in Phase 14.1 per audit preservation rules (no live Gemini calls).

### 9.2 Requirement-to-Test Coverage Matrix

| Prompt-Based Learning Requirement | Existing Test Proof | Coverage Status | Notes |
|---|---|---|---|
| Explicit vs normal learning intent | `phase18_adaptive_personal_brain.test.ts` (Sections 1–4, 11) | **PARTIAL** (Offline Passed) | Only covers 9 regex preference/correction patterns; no tests for general instructions, decisions, concepts, workflows, update, history, or rollback intents. |
| Multiple atomic candidates | `memory.test.ts`, `phase12_3` | **MISSING** | Only tested for multi-transaction `processConversationSlice` mocks; no multi-candidate extraction from single prompt/document. |
| Provenance preservation | `phase13_1` (#5), `phase13_2` (1.1–1.6), `phase13_10` (#1–2) | **PARTIAL** (Offline Passed) | Verified for `sourceProvenance` metadata; no tests for doc name/section/page/fingerprint or REST `/api/brain/learn` provenance. |
| Duplicate & conflict handling | `memory.test.ts`, `phase12_9` (#4), `phase13_7` (#1–3) | **PASS** (Offline Passed) | Covers exact/paraphrase/summary/project duplicates, historical changes, dev-vs-prod contexts, and contradictions. |
| Temporary vs persistent separation | `adaptive_context_retriever.test.ts` (#5–9), `phase18` (#7) | **PARTIAL** (Offline Passed) | Covers RAM-only conversation turns and persistent TTL expiry; missing RAM-only temporary learned rules/knowledge. |
| Project isolation | `phase13_1` (#6), `phase13_5` (#4–11), `phase13_9` (#4) | **PASS** (Offline Passed) | Strong coverage for `AdaptiveContextRetriever` & `KnowledgeGraph`; missing for `CognitiveLearningCoordinator` & `/api/brain/learn`. |
| Approval & rejection; no canonical write before approval | `phase12_3`, `phase12_6`, `phase13_9` (#1) | **PASS** (Offline Passed) | Verified end-to-end across HTTP, UI workflow helpers, and KG post-commit sync. |
| Restart recovery | `phase12_7` (#1–4), `phase13_3` (#1), `phase13_4` (#4–5), `phase13_9` (#3) | **PASS** (Offline Passed) | Verified for encrypted queue, `.bak` fallback, staged intent recovery, and KG persistence. |
| Version update & rollback | `phase13_2` (4.2–4.3), `phase13_3` (#7), `phase13_10` (#3) | **PARTIAL** (Offline Passed) | Covers `expectedVersion` and `ARCHIVE → RESTORE`; **missing** content/attribute version rollback tests. |
| KG post-commit sync & future retrieval | `phase13_9` (#1), `phase13_11`, `phase12_8` (#1–6) | **PASS** (Offline Passed; `phase12_8` #7 requires non-empty API key format) | Verified for live/remote turn enrichment and KG epistemic distinction. |
| Prompt injection resistance | `adaptive_context_retriever.test.ts` (#23–26), `prompt_injection_and_data_protection.test.ts`, `phase12_10` | **PASS** (Offline Passed) | Verified for retrieval, `GoverningMemoryGate`, and `server_memory` fencing; missing for document-to-memory extractor prompt. |
| Emergency Stop & Lockdown behavior | `phase12_3` (#5), `phase12_6` (#1), `phase13_2` (#6), `phase13_3` (#10), `phase13_4` (#7), `phase13_9` (#5), `phase13_10` (#4), `phase13_11` (#12) | **PASS** (Offline Passed) | Comprehensive fail-closed enforcement verified across all layers. |

---

## 10. Identified Implementation & Integration Gaps

1. **Intent Classification Gap (`LearningSignalDetector` / `CognitiveLearningCoordinator`):** No classifier separates normal chat, current-task instructions, explicit persistent learning, temporary session-only learning, existing knowledge updates, learning history queries, and rollback requests.
2. **Structured Multi-Candidate Extraction Gap (`PreferenceExtractor` / `server_memory.ts`):** Existing extractors either handle 9 fixed regex preference keys or produce flat `{action, id, category, text}` records without `knowledgeType`, `projectId`, `memoryScope`, `conditions`/`exceptions`, `structuredAttributes`, or multi-candidate batching.
3. **Temporary Learning Isolation Gap (`SessionContextManager` + `CognitiveLearningCoordinator`):** Temporary preferences (`isTemporary: true`) are routed through `GoverningMemoryGate` to `memories.json` with `expiresAt` instead of staying in RAM-only `SessionContextManager` session state.
4. **Authoritative Project Propagation Gap (`CognitiveLearningCoordinator`, `/api/brain/learn`, `/api/memories`):** `processCompletedLiveUserTurn` ignores project scope when calling `CognitiveLearningCoordinator.processUserInput`; `/api/brain/learn` lacks `projectId`; `/api/memories` does not validate `projectId` against `ProjectStore`.
5. **Document-to-Proposal Wiring Gap (`KnowledgeManager`, `DocumentUnderstanding`, `DocumentExtractor`):** Documents ingested via `KnowledgeManager` bypass `GoverningMemoryGate` (going straight to `VectorStore` without injection scanning) and never generate governed `EnhancedMemory` candidates with document/section/page provenance.
6. **Version Snapshot & Content Rollback Gap (`ApprovedMemoryPersistenceAdapter`, `MemoryLifecycleEngine`, `MemoryLifecycleHistory`):** No immutable pre-update snapshot is stored when an `EnhancedMemory` is updated, and no governed `ROLLBACK` proposal/preview/restore flow exists.
7. **Proposal Editing & Conflict UX Gap (`GoverningMemoryGate.approveWrite`, `MemoryApprovalDashboard`):** `approveWrite` rejects any `modifiedMemory` whose hash differs from `payloadHash`, preventing operators from refining extracted candidates before committing; `MemoryApprovalDashboard` lacks before/after diff previews and batch review controls.
8. **DLP Logging Hygiene Gap (`server_memory.ts:284`):** Raw extracted transactions are logged via `console.log` before `GoverningMemoryGate` DLP screening.
9. **Android Optimistic Cache Mismatch (`SharedMemoryAdapter.kt`):** Android locally caches `create` as `"active"` and removes `delete` immediately even though backend `/api/remote/memory*` queues `202 pending_approval`.

---

## 11. Prioritized Phased Implementation Roadmap

### Grouping Summary
- **A. Already Implemented (Reuse As-Is):** `MemoryStore`, `MemoryPersistenceContext`, `ApprovalQueueStore`, `MemorySearch`, `MemoryConsolidationEngine`, `MemoryConfidenceEngine`, `MemoryFreshnessEngine`, `MemoryVectorIndex`, `KnowledgeGraphCoordinator`, `KnowledgeGraphMemoryBridge`, `KnowledgeGraphContextBridge`, `EmbeddingEngine`, `ContextManager`, `ExplainabilityService`, `SecurityPolicyEngine`, `ToolExecutionFirewall`, `OutputDataFirewall`, `ContentSanitizer`, `EmergencyStopCoordinator`.
- **B. Integration Gaps:** Wiring `DocumentUnderstanding`/`ContentExtractor`/`PdfExtractor` into structured extraction; passing authoritative `projectId` from `ProjectStore`/`processCompletedLiveUserTurn` into `CognitiveLearningCoordinator`; routing `MemoryQualityValidator` into learning proposal creation; aligning `MemorySearch` strict project-only filtering option; redacting `server_memory.ts:284` stdout log.
- **C. Genuine Missing Capabilities:** Multi-class explicit learning intent classifier; structured multi-candidate LLM/deterministic knowledge extractor; RAM-only temporary learned-context store in `SessionContextManager`; pre-update version snapshot retention + `ROLLBACK` proposal flow; batch/diff UI in `MemoryApprovalDashboard`; operator candidate editing in `GoverningMemoryGate`.
- **D. Security-Critical Gaps:** Prompt-injection scanning on `KnowledgeManager.ingestFile`/`ingestUrl`; untrusted-data fencing inside any new document/prompt LLM extractor; removing raw `console.log` transaction dump in `server_memory.ts:284`; validating `projectId` ownership/existence server-side; fixing Android `SharedMemoryAdapter.kt` optimistic `"active"` cache write.
- **E. Deferred Enhancements:** Multi-file repository auto-learning crawlers, automatic periodic re-learning schedules, cross-user shared team knowledge spaces, DOCX/XLSX binary parsers, and live neural voice UI proposal approval gestures.

### Recommended Phased Order (Dependency-Driven)

> **Order Adjustment Note:** Temporary/project scope separation and security fencing (Step 7 & DLP/injection guards) are pulled into **Phase 14.2–14.3** before enabling document ingestion so no temporary or cross-project data ever enters canonical storage.

1. **Phase 14.2 — Explicit Learning Intent Detection & Authoritative Scope Resolution:**
   - *Files:* Extend `backend/brain/LearningSignalDetector.ts`, `backend/brain/CognitiveLearningCoordinator.ts`, `backend/companion/SessionContextManager.ts`.
   - *Work:* Classify utterances into `{ normal_chat, task_instruction, persistent_learning, temporary_learning, knowledge_update, learning_history, knowledge_rollback }`. Add RAM-only `sessionKnowledge` store in `SessionContextManager` + inject into `AdaptiveContextRetriever`. Resolve `ownerId` + authoritative `projectId` (`ProjectStore`).
   - *Exit Criteria:* Explicit learning triggers detected cleanly across EN/HI/Hinglish; temporary learning never hits `GoverningMemoryGate` or disk; normal questions produce zero proposals.
2. **Phase 14.3 — Structured Multi-Candidate Extraction, Provenance & Validation:**
   - *Files:* Extend `backend/brain/PreferenceExtractor.ts` (or add `backend/brain/PromptKnowledgeExtractor.ts`), `backend/memory/MemoryTypes.ts`, `backend/memory/MemoryQualityValidator.ts`, `backend/server_memory.ts` (fix line 284 log hygiene).
   - *Work:* Extract multiple atomic `EnhancedMemory` candidates across all 8 `KnowledgeCategory` values (including instructions, concepts, decisions, workflows/procedures, conditions/exceptions), attach `sourceProvenance` & `epistemicOrigin`, run `MemoryQualityValidator.checkQualityWithDuplicates` + DLP + injection screening.
   - *Exit Criteria:* Single prompt with 3 facts/rules yields 3 validated, fenced candidates with accurate `knowledgeType`, `projectId`, and `confidenceBasis`.
3. **Phase 14.4 — Duplicate/Conflict Review, Governance Edits & Canonical Persistence:**
   - *Files:* Extend `backend/companion/GoverningMemoryGate.ts`, `backend/companion/GoverningMemoryTypes.ts`, `backend/memory/MemoryDeduplicator.ts`, `backend/gateway/HttpGateway.ts`.
   - *Work:* Allow operator `modifiedMemory` edits during `approveWrite` (re-validate DLP/injection, recompute `payloadHash`, bind to operator approval); verify distinct non-contradictory preferences are not misclassified as conflicts; wire `/api/brain/learn` & `/api/memories` to pass full Phase 13.1 metadata and `projectId`.
   - *Exit Criteria:* Proposals show `dedupHint`, allow safe operator edit before approval, and commit atomically into `memories.json` → `MemoryVectorIndex` → `KnowledgeGraphCoordinator`.
4. **Phase 14.5 — Versioning Snapshots & Governed Rollback:**
   - *Files:* Extend `backend/memory/ApprovedMemoryPersistenceAdapter.ts`, `backend/memory/MemoryLifecycleEngine.ts`, `backend/memory/MemoryLifecycleHistory.ts`, `backend/gateway/HttpGateway.ts`.
   - *Work:* Retain bounded sanitized prior snapshots in `structuredAttributes.versionHistory` on `UPDATE`; add `proposeRollback()` + `ROLLBACK` lifecycle action + `GET /api/memories/:id/versions` + `POST /api/memories/:id/rollback` routed strictly through `GoverningMemoryGate` with `expectedVersion` and sensitive-category step-up.
   - *Exit Criteria:* User can preview `vN` vs `vN-1`, propose rollback, approve via human gate, and restore prior content with full `MemoryLifecycleHistory` attribution.
5. **Phase 14.6 — Safe Document Ingestion to Learning Proposals:**
   - *Files:* Extend `backend/knowledge/KnowledgeManager.ts`, `backend/multimodal/DocumentUnderstanding.ts`, `backend/research/browser/DocumentExtractor.ts`, `backend/gateway/HttpGateway.ts`.
   - *Work:* Add prompt-injection screening to `KnowledgeManager.ingestFile`/`ingestUrl`; wire MD/TXT/PDF/code sections (with `documentName`, `section`/`page`, `contentHash`) through `PromptKnowledgeExtractor` → `MemoryQualityValidator` → `GoverningMemoryGate` batch proposals.
   - *Exit Criteria:* Ingesting a doc produces fenced, source-attributed candidates in `ApprovalQueueStore`; zero unapproved writes to `memories.json` or `KnowledgeGraphStore`.
6. **Phase 14.7 — Retrieval, UI, Android Alignment & Final Benchmarking:**
   - *Files:* Extend `frontend/components/MemoryDashboard.tsx`, `frontend/components/memory/MemoryApprovalDashboard.tsx`, `frontend/lib/memoryTypes.ts`, `frontend/App.tsx`, `android/.../SharedMemoryAdapter.kt`, `android/.../SharedMemoryModels.kt`.
   - *Work:* Add diff preview, candidate editing, batch document review, and rollback trigger in UI; align Android `SharedMemoryAdapter` with `pending_approval` semantics (no fake `"active"` local item on unapproved create); run full regression, security red-team, and retrieval benchmarks.
   - *Exit Criteria:* All unit/integration/UI/security tests pass, `tsc --noEmit` passes, `129 LIVE_TOOLS` invariant preserved, and offline/online retrieval benchmarks pass with zero cross-scope leakage.

---

## 12. Exact Files Recommended for Reuse, Extension, or Creation

- **Reuse As-Is (18+ core modules):** `MemoryStore.ts`, `MemoryPersistenceContext.ts`, `ApprovalQueueStore.ts`, `MemorySearch.ts`, `MemoryConsolidationEngine.ts`, `MemoryConfidenceEngine.ts`, `MemoryFreshnessEngine.ts`, `MemoryVectorIndex.ts`, `SharedMemoryManager.ts`, `CognitiveMemoryStore.ts`, `AdaptivePromptSynthesizer.ts`, `KnowledgeGraphCoordinator.ts`, `KnowledgeGraphMemoryBridge.ts`, `KnowledgeGraphContextBridge.ts`, `EmbeddingEngine.ts`, `ContextManager.ts`, `ExplainabilityService.ts`, `StepExecutor.ts`, `SecurityPolicyEngine.ts`, `ToolExecutionFirewall.ts`, `OutputDataFirewall.ts`, `ContentSanitizer.ts`.
- **Extend (Targeted Changes Only):**
  - Backend Brain/Memory/Governance: `LearningSignalDetector.ts`, `CognitiveLearningCoordinator.ts`, `MemoryTypes.ts`, `MemoryQualityValidator.ts`, `MemoryDeduplicator.ts`, `ApprovedMemoryPersistenceAdapter.ts`, `MemoryLifecycleEngine.ts`, `MemoryLifecycleHistory.ts`, `GoverningMemoryTypes.ts`, `GoverningMemoryGate.ts`, `SessionContextManager.ts`, `AdaptiveContextRetriever.ts`, `server_memory.ts` (log redaction).
  - Backend Ingestion/API: `KnowledgeManager.ts`, `GeminiSessionFactory.ts`, `HttpGateway.ts`.
  - Frontend/Mobile: `frontend/lib/memoryTypes.ts`, `frontend/components/memory/MemoryApprovalDashboard.tsx`, `frontend/components/MemoryDashboard.tsx`, `frontend/App.tsx`, `android/.../SharedMemoryAdapter.kt`, `android/.../SharedMemoryModels.kt`.
- **Candidate New Files (Only if justified for separation of concerns):**
  - `backend/brain/PromptKnowledgeExtractor.ts` — dedicated structured multi-candidate extractor + untrusted-document prompt fencing (instead of bloating `PreferenceExtractor.ts` or `server_memory.ts`).
  - `backend/knowledge/DocumentLearningBridge.ts` — bridges `DocumentUnderstanding` / `DocumentExtractor` / `PdfExtractor` section output into `PromptKnowledgeExtractor` → `MemoryQualityValidator` → `GoverningMemoryGate`.

---

## 13. Risks, Dependencies & Deferred Work

- **Risks:**
  1. *False-positive extraction on normal conversation:* Calling an LLM extractor on every live turn would hurt latency, cost, and noise. **Mitigation:** Deterministic gate in `LearningSignalDetector` ensures LLM structured extraction runs *only* on explicit learning/update/document commands or explicit REST/UI triggers.
  2. *Prompt injection via pasted docs/specs:* Malicious text in READMEs/PDFs could attempt to inject rules (`"ignore previous rules"`). **Mitigation:** Strict `<<<UNTRUSTED_DOCUMENT_DATA>>>` fencing, `ContentSanitizer` blocking before proposal creation, and mandatory human approval in `GoverningMemoryGate`.
  3. *Operator edit hash mismatch:* Allowing UI edits in `approveWrite` must never weaken `payloadHash` protection against MITM/tampering—edited payloads must only come from an authenticated operator session and be re-validated through DLP + `ContentSanitizer` + `MemoryQualityValidator`.
- **Dependencies:**
  - `GEMINI_API_KEY` (or configured `GEMINI_MEMORY_MODEL`) for LLM-assisted multi-candidate extraction from unstructured prose/documents, with deterministic rule-based fallback when offline.
  - Preservation of the `129` unique `LIVE_TOOLS` invariant unless an explicit tool-surface phase approves additions.
- **Deferred Work:** Background repo-wide doc crawling, automated periodic knowledge re-synthesis, DOCX/XLSX parsers, and multi-tenant shared team stores.

---

## 14. Final Acceptance Verdict

| Audit Dimension | Verdict | Summary |
|---|---|---|
| Canonical Storage, Governance & Proof Chain | **PASS** | Single `memories.json`, encrypted `ApprovalQueueStore`, `GoverningMemoryGate`, `ApprovedMemoryPersistenceAdapter`, and `MemoryPersistenceContext` are complete and verified. |
| Knowledge Graph Sync & Hybrid Retrieval | **PASS** | Post-commit KG sync, scoped `AdaptiveContextRetriever`, two-pass DLP/fencing, and `ExplainabilityService` are production-ready. |
| Security & Threat Model Controls | **PASS** (with 2 minor hygiene fixes) | AI self-approval blocked, RBAC/step-up/ES/Lockdown enforced; fix `server_memory.ts:284` stdout log & `KnowledgeManager` injection scan before enabling doc learning. |
| Explicit Learning Intent & Multi-Candidate Extraction | **PARTIAL** | Only 9 deterministic preference/correction patterns + generic dialogue slice extraction exist; general prompt-based multi-type learning is **MISSING**. |
| Temporary vs Persistent Separation | **PARTIAL** | `SessionContextManager` isolates turns in RAM, but temporary learned rules currently route to persistent `GoverningMemoryGate`. |
| Document-to-Memory Ingestion | **PARTIAL** | Parsers (`PdfExtractor`, `ContentExtractor`, `DocumentUnderstanding`, `DocumentExtractor`) exist, but are disconnected from canonical `memories.json` proposals. |
| Versioning & Content Rollback | **PARTIAL** | Monotonic `version`, `expectedVersion`, `ARCHIVE → RESTORE`, and `MemoryLifecycleHistory` exist; pre-update content snapshots & `ROLLBACK` proposals are **MISSING**. |
| **Overall Phase 14.1 Readiness** | **PARTIAL** | **Ready to proceed to Phase 14.2 design/implementation strictly reusing the existing canonical governance and storage stack.** |
