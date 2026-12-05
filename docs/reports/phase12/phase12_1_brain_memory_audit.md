# Phase 12.1 — MYRAA Brain & Memory Architecture Audit

**Assessment Type:** Strictly Read-Only Architecture, Intelligence, Data-Flow & Security Audit  
**Scope:** Backend Brain, Memory, Knowledge, Context Fusion, Multi-Agent, Security Governance, Frontend, Desktop Agent, Android Companion & Test Suites  
**Audit Date:** 2026-11-27  
**Repository Baseline:** `d:\SORA AI\Sora AI` (No production files modified; `docs/reports/phase12/phase12_1_brain_memory_audit.md` is the sole created deliverable)

---

## Section 1 — Executive Summary

### Current Architecture Overview
MYRAA possesses an extensive, multi-layered Brain and Memory architecture evolved across multiple implementation phases (Phases 1–26, Stage 5, Stage 8, Stage 10, Phase 11, and post-Phase-11 security remediation patches FIX-01 through FIX-15). At runtime, the system combines:

1. **Real-Time Multimodal Voice Brain (`GeminiSessionFactory`, `ConversationManager`, `ContextManager`, `ToolOrchestrator`, `SpeechProsodyEngine`):** Streams bi-directional PCM audio (`16kHz` up / `24kHz` down) with `gemini-3.1-flash-live-preview`, dispatches `129` unique `LIVE_TOOLS` through the security pipeline, and runs post-turn background memory consolidation (`extractAndApply` -> `processConversationSlice`).
2. **Governed Long-Term Memory Core (`backend/memory/`, `backend/companion/GoverningMemoryGate.ts`, `backend/server_memory.ts`):** Stores `EnhancedMemory` records in `DATA_DIR/memories.json` behind a 4-tier governance architecture (`GoverningMemoryGate` -> HMAC-SHA256 `GovernanceProof` -> `ApprovedMemoryPersistenceAdapter` -> `AsyncLocalStorage` `MemoryPersistenceContext` -> `MemoryStore.save`).
3. **Additional Knowledge & Memory Subsystems (Largely Siloed from Live Voice Execution):**
   - **Adaptive Personal Brain (`backend/brain/`, Phase 18):** Pattern/preference detection (`cognitive_memories.json`, `command_patterns.json`) integrated only partially (read-only prompt synthesis in `ContextManager`, broken cross-store write redirection in `CognitiveMemoryStore.saveMemory()`, live voice turns never call `processUserInput()`).
   - **Document RAG Vector Store (`backend/knowledge/KnowledgeManager.ts`, `EmbeddingEngine.ts`, `VectorStore.ts`, Phase 4):** Hybrid semantic + lexical retrieval over chunked documents in `DATA_DIR/knowledge_vectors.json` (`256`-dim `gemini-embedding-001` online / deterministic FNV-1a lexical projection offline).
   - **Personal Knowledge Graph (`backend/knowledge/KnowledgeGraph*`, Phase 24):** Entity/relationship store (`knowledge_graph.json`) with provenance, confidence classification (`INFERENCE != FACT`), temporal validity, bounded BFS/DFS traversal, and conflict supersession — accessible via REST and recovery/coding bridges, but **not wired** into live voice session context assembly.
   - **Context Fusion, Conversational Turn Coordinator & Multi-Agent Brain (`backend/intelligence/`, `backend/conversation/`, `backend/multiagent/`):** Sophisticated REST-accessible orchestrators that currently operate mostly independently from the `/live` and `/remote-live` voice pipelines.
   - **Shared Account & Cross-Device Memory (`backend/memory/SharedMemoryManager.ts` & `backend/device/SharedAccountMemoryManager.ts`):** Canonical sync on `memories.json` via `/api/remote/memory*` alongside a separate in-RAM account/device/offline-queue ledger on `/api/ux/*`.

### Current Maturity
- **Governance Primitives & Cryptographic Persistence Barriers:** **High maturity** at the storage boundary (`GoverningMemoryGate` HMAC-SHA256 proofs, single-use `oneTimeToken` with `timingSafeEqual`, fail-closed `AsyncLocalStorage` `MemoryPersistenceContext`, atomic `.tmp` + rename writes, Emergency Stop & Lockdown allowlist enforcement).
- **Live Memory Governance Enforcement, Search Intelligence & Subsystem Cohesion:** **Fragmented / Transitional maturity.** Background extraction (`server_memory.ts`) and several REST routes (`HttpGateway.ts`) undermine `always_ask` governance by self-approving writes; live sessions inject duplicate/unbounded memory & project blocks with an empty retrieval query (`query = undefined`); non-ASCII (Devanagari/Hindi) search tokens are stripped by regex; and 6 separate memory/knowledge stores lack unified orchestration.

### Major Strengths
- Strict invariant preservation on `LIVE_TOOLS` (**129 unique declarations verified**), `LOCKDOWN_ALLOWLIST` (`triggerEmergencyStop`, `getEmergencyStopStatus`, `resetEmergencyStop`), and separation between AI proposals and security decisions (`SecuritySeparationCoordinator`).
- `MemoryStore` atomic persistence queue, serialized commit queue in `ApprovedMemoryPersistenceAdapter` (optimistic locking via `expectedVersion` + `ownerId` checks), and Phase 10D/Stage 10 two-pass DLP + prompt-injection sanitization in `AdaptiveContextRetriever`.
- Well-designed Phase 24 Knowledge Graph provenance, temporal states, and controlled relationship vocabulary ready to serve as the structural backbone if unified cleanly in Phase 12.2+.

### Major Weaknesses
1. **Self-Approval Governance Bypass (`server_memory.ts`):** `processConversationSlice()` creates AI-extracted memory write proposals and immediately self-approves them (`role: "admin"`, `isStepUpAuthenticated: true`), contradicting the invariant that AI reasoning never approves its own writes.
2. **Unfiltered `memory_sync` Leak on Socket Connect (`ConversationManager.ts`):** Emits raw `loadMemories()` over `/live` and `/remote-live` without `filterMemoriesForWsBroadcast` or `OutputDataFirewall` DLP filtering.
3. **Discarded Deduplication & Conflict Flags (`MemoryExtractor.ts`):** `extractAndApply()` computes dedup merges and `needs_revalidation` flags in memory and returns without persisting them or invalidating the 90-second system-instruction cache.
4. **Admin Auto-Approval + Missing Frontend Approval UI (`HttpGateway.ts`, `frontend/`):** Admin REST calls (`POST /api/memories`, `DELETE`, `/archive`) hardcode `isStepUpAuthenticated: true`, auto-approve immediately, yet return HTTP `202 pending_approval`; meanwhile `standard` users have zero UI in `frontend/` to inspect or approve `/api/companion/memory/requests`.
5. **Unauthenticated & Localhost-Only Knowledge/Brain Routes (`HttpGateway.ts`):** Phase 4 `/api/knowledge/*` and Phase 19/20/22 routes lack authentication middleware; Phase 24 Knowledge Graph routes rely solely on `requireLocalhost` without operator Bearer/session verification.
6. **Non-Semantic, ASCII-Only Personal Memory Search (`MemorySearch.ts`, `MemoryDeduplicator.ts`):** Keyword matching strips Hindi/Devanagari characters and lacks semantic embeddings for `memories.json`, while `ContextManager` dumps all memories verbatim and duplicates retrieval output.

### Recommended Direction
Evolve MYRAA incrementally during Phases 12.2–12.10 by **consolidating rather than duplicating**: repair live governance and socket/route boundaries first, unify `MemoryManager` + `AdaptiveContextRetriever` + `EmbeddingEngine` (already in `backend/knowledge/`) + `KnowledgeGraphCoordinator` + `CognitiveLearningCoordinator` into a single coherent governed pipeline, and build a proper human-in-the-loop proposal/approval experience in the frontend without introducing unnecessary databases, external services, or extra `LIVE_TOOLS`.

---

## Section 2 — Audit Scope

### Audited Components
- **Backend Core & Gateways:** `backend/server.ts`, `backend/server_paths.ts`, `backend/server_memory.ts`, `backend/gateway/HttpGateway.ts`.
- **Brain & Conversation:** `backend/ai/GeminiSessionFactory.ts`, `backend/conversation/ConversationManager.ts`, `backend/conversation/ConversationContextCoordinator.ts`, `backend/conversation/NaturalConversationEngine.ts`, `backend/projects/ContextManager.ts`, `backend/projects/ProjectManager.ts`, `backend/projects/ProjectContinuityResolver.ts`, `backend/voice/SpeechProsodyEngine.ts`.
- **Memory & Governance:** `backend/memory/` (`MemoryTypes.ts`, `MemoryStore.ts`, `MemoryManager.ts`, `MemoryExtractor.ts`, `MemorySearch.ts`, `MemoryDeduplicator.ts`, `ApprovedMemoryPersistenceAdapter.ts`, `MemoryPersistenceContext.ts`, `SharedMemoryManager.ts`), `backend/companion/` (`GoverningMemoryGate.ts`, `GoverningMemorySecret.ts`, `GoverningMemoryTypes.ts`, `AdaptiveContextRetriever.ts`, `SessionContextManager.ts`, `CompanionPersonaStore.ts`, `CompanionCoordinator.ts`).
- **Adaptive Brain, Knowledge & Context Subsystems:** `backend/brain/` (all 9 files), `backend/knowledge/` (`KnowledgeManager.ts`, `EmbeddingEngine.ts`, `VectorStore.ts`, `KnowledgeTypes.ts`, `KnowledgeGraph*.ts`, `KnowledgeNodeStore.ts`, `KnowledgeEdgeStore.ts`, `KnowledgeEntityResolver.ts`, `KnowledgeRelationshipResolver.ts`), `backend/intelligence/` (`ContextFusionEngine.ts`, `ContextFusionCoordinator.ts`, `ContextMemoryUpdater.ts`, `IntelligenceCoordinator.ts`, `UserPreferenceResolver.ts`, `IntelligenceTypes.ts`), `backend/orchestrator/` (`ActionContext.ts`, `CapabilityRegistry.ts`, `IntentCapabilityOrchestrator.ts`), `backend/multiagent/` (`MultiAgentBrainCoordinator.ts`, `MultiAgentContextManager.ts`), `backend/recovery/CorrectionKnowledgeBridge.ts`, `backend/research/browser/KnowledgeProposalPipeline.ts`, `backend/device/SharedAccountMemoryManager.ts`.
- **Security & Observability:** `backend/security/` (`index.ts`, `SecurityPolicyEngine.ts`, `SecurityRiskEngine.ts`, `ToolExecutionFirewall.ts`, `OutputDataFirewall.ts`, `ContentSanitizer.ts`, `SecurityAuditLogger.ts`, `ThreatContainmentManager.ts`, `DataProtectionService.ts`, `separation/SecuritySeparationCoordinator.ts`), `backend/remote/EmergencyStopCoordinator.ts`, `backend/tools/ToolOrchestrator.ts`, `backend/diagnostics/RuntimeObservability.ts`.
- **Client Surfaces & Packaging:** `frontend/App.tsx`, `frontend/components/MemoryDashboard.tsx`, `frontend/lib/memoryTypes.ts`, `frontend/lib/audio.ts`, `desktop_agent/main.py`, `desktop_agent/registry.py`, `electron/` references, `android/app/src/main/java/com/myraa/companion/` (`networking/MyraaApiClient.kt`, `MyraaWebSocketClient.kt`, `capabilities/SharedMemoryAdapter.kt`, `SharedMemoryModels.kt`, `SharedMemoryQueue.kt`).
- **Verification Suites:** `npx tsc --noEmit` and 17 targeted Vitest suites (`530` tests across unit and integration suites).

### Audit Methodology
1. Structural repository mapping avoiding dependency/build trees (`node_modules`, `.gradle`, `build`, `dist`).
2. Direct source inspection tracing execution from Express/WebSocket ingress through Brain session orchestration, tool execution, memory proposal/approval gates, atomic persistence, and client sync.
3. Programmatic static verification of `LIVE_TOOLS` declarations (`backend/ai/GeminiSessionFactory.ts` L91–2439), REST route middleware coverage (`backend/gateway/HttpGateway.ts`), frontend handler/UI searches, and Vitest test isolation (`backend/server_paths.ts`).
4. Safe read-only execution of TypeScript compiler checks (`npx tsc --noEmit`) and 17 Vitest suites (`process.env.VITEST` isolates `DATA_DIR` into per-worker temp folders under `os.tmpdir()`).

### Read-Only Status & Limitations
- **Read-Only Adherence:** Zero existing source, config, test, `.env`, schema, or Git files were modified; `.env` and secret stores were never read or printed. `git status --short` remained identical to pre-audit baseline except for creation of this report.
- **Limitations:** No live Gemini API calls, Android Gradle builds, or Playwright browser runs were executed (offline static + Vitest mock/integration verification only). Data-directory runtime file behavior was observed via schema/path inspection rather than mutating live `data/` artifacts. Baseline repo already contained pre-existing local modifications (`FIX-01`..`FIX-15` reports/hardening), which directly explained authentication-related test failures in older Phase 11 suites.

---

## Section 3 — Brain Architecture

### Brain Entry Points
1. **Primary Live Multimodal Voice/Chat Entry Points (`backend/server.ts`, `ConversationManager.ts`):**
   - WebSocket `/live` (local companion UI via Electron/browser, gated by `LocalLiveSessionRegistry` + `validateLocalLiveOrigin`).
   - WebSocket `/remote-live` (paired Android/Web remote clients, authenticated by `remoteSecurityCoordinator.authenticateRemoteCredential` via `myraa-auth` subprotocol token).
2. **Express HTTP API Entry Points (`backend/gateway/HttpGateway.ts`, `backend/server.ts`):**
   - `/api/memories*`, `/api/remote/memory*`, `/api/companion/memory/*`
   - `/api/brain/*`, `/api/knowledge/*`, `/api/intelligence/*`, `/api/context/*`, `/api/conversation/*`, `/api/multiagent/*`, `/api/ux/*`.
3. **Standalone Multi-Step Pipelines (REST / Programmatic):**
   - `NaturalConversationEngine` -> `ConversationContextCoordinator` (`/api/conversation/*`)
   - `IntelligenceCoordinator` -> `ContextFusionCoordinator` (`/api/intelligence/*`, `/api/context/*`)
   - `MultiAgentBrainCoordinator` (`/api/multiagent/*`)
   - `KnowledgeProposalPipeline` (`backend/research/browser/`).

### Component Inventory & Actual Architecture
Rather than one unified cognitive runtime, MYRAA currently operates **two loosely coupled stacks**:
- **Production Live Stack (Active in Real Voice Conversations):** `ConversationManager` -> `GeminiSessionFactory` (`gemini-3.1-flash-live-preview` via `@google/genai`) -> `ContextManager.buildCompleteSystemInstructions` -> `ToolOrchestrator.dispatch` -> `IntentResolver` / `IntentCapabilityOrchestrator` -> `MemoryExtractor.extractAndApply` -> `server_memory.ts`.
- **Advanced Intelligence Stack (Mostly REST/Test-Exposed, Partially Connected to Live Stack):**
  - `backend/brain/` (`CognitiveLearningCoordinator`, `LearningSignalDetector`, `PreferenceExtractor`, `DeduplicationEngine`, `ContradictionResolver`, `AdaptivePromptSynthesizer`, `CognitiveMemoryStore`): connected **read-only** into `ContextManager.buildCompleteSystemInstructions` via `getAdaptivePrompt()`, plus command frequency tracking via `ContextMemoryUpdater.recordCommand()`. Its text learning loop (`processUserInput`) is **not** called on live `/live` user transcripts.
  - `backend/intelligence/` (`ContextFusionEngine`, `ContextFusionCoordinator`, `SituationUnderstandingEngine`, `GoalResolver`, `DecisionEngine`, `UserPreferenceResolver`): powers `/api/intelligence/*` & `/api/context/*`; live tool calls use `ActionContext` (`ActionContext.ts`) rather than `ContextFusionCoordinator`.
  - `backend/conversation/` (`ConversationContextCoordinator`, `NaturalConversationEngine`, `BargeInController`): separate turn-based conversation engine on `/api/conversation/*`, not orchestrating `/live` Gemini WebSocket frames.
  - `backend/multiagent/` (`MultiAgentBrainCoordinator`, Planner/Researcher/Coder/Critic/Executor/Verifier + `MultiAgentContextManager`): orchestrates multi-agent tasks on `/api/multiagent/*`, decoupled from live voice loop except when explicitly invoked via API.

### Live Request-to-Response Execution Flow
1. Client opens WS (`/live` or `/remote-live`); `ConversationManager` calls `desktopSecurityGate.lockForNewSession()`, restores up to 10 recent turns from `remoteStore.getSessionSnapshot(deviceId)` into `dialogueHistory`, and calls `GeminiSessionFactory.createSession`.
2. `GeminiSessionFactory.getCachedInstructions()` (90s TTL cache) calls `loadMemories()` and `ContextManager.buildCompleteSystemInstructions(memories)` **without passing query, sessionId, or projectName**.
3. `GeminiSessionFactory` opens `@google/genai` live session with `LIVE_MODEL = "gemini-3.1-flash-live-preview"`, built instructions, and `LIVE_TOOLS` (`129` function declarations).
4. Upon `emitConnectedReadyOnce`, `ConversationManager` (L389–394) pushes `{ type: "memory_sync", memories }` over WS directly from `loadMemories()`.
5. Client streams PCM audio (`16kHz`) -> Gemini streams back audio (`24kHz`) + transcriptions -> `SpeechProsodyEngine` adapts reaction/prosody metadata.
6. When Gemini issues a `toolCall`, `GeminiSessionFactory` invokes `ToolOrchestrator.dispatch`:
   - Checks `EmergencyStopCoordinator.isActive()` (all tools blocked except `triggerEmergencyStop`), rate limit (`llmToolRateLimiter`), `SecurityPolicyEngine.evaluateRequest`, Greeting gatekeeper, and intent resolution; wraps output with `OutputDataFirewall`.
   - Desktop tools forward via authenticated loopback HTTP (`desktop_agent/main.py`); Android tools route to paired Android client WS; memory tool (`saveCustomMemory`) queues a `GoverningMemoryGate` proposal and returns `pending_approval`.
7. On `turnComplete`, `GeminiSessionFactory` asynchronously calls `extractAndApply(apiKey, dialogueHistory, memoryStore)` -> runs Gemini `gemini-3.5-flash-lite` consolidation (`server_memory.ts`), broadcasts `filterMemoriesForWsBroadcast` via `memory_sync`, and resets `isConsolidating`.
8. Session expiry (`goAway`) and upstream reconnect rotate transparently without dropping the client socket (`RemoteSessionManager` + `BoundedAudioRingBuffer`).

### Key Operational Limitations
- **Context Stagnation & Token Bloat:** 90-second instruction caching means instructions (and all memories) are only refreshed when reconnecting or after explicit cache invalidation — and `extractAndApply` does **not** invalidate the cache.
- **Resilience & Observability:** Gemini upstream errors go through `sanitizeGeminiErrorReason` / `classifyGeminiLiveCloseError`; `processConversationSlice` uses a single `isConsolidating` boolean lock (dropping overlapping turn consolidations silently); `RuntimeObservability` records bounded metrics/NDJSON logs (5MB x 3 files, 500 RAM events), but memory retrieval, search latency, and extraction drops lack dedicated instrumentation.

---

## Section 4 — Memory Architecture

MYRAA does **not** have a single unified memory store. It contains **six distinct memory/knowledge persistence & caching mechanisms**:

| Subsystem | Storage / Persistence | Primary Services | Entry APIs / Tools | Governed by `GoverningMemoryGate`? |
| :--- | :--- | :--- | :--- | :--- |
| **1. Governed Core Memory (Canonical)** | `DATA_DIR/memories.json` (atomic `.tmp` + rename via `MemoryStore`) | `MemoryStore`, `MemoryManager`, `SharedMemoryManager`, `MemoryExtractor`, `MemorySearch`, `MemoryDeduplicator`, `ApprovedMemoryPersistenceAdapter` | `saveCustomMemory` tool, `/api/memories*`, `/api/remote/memory*`, `/api/companion/memory/*`, `/live` `turnComplete` | **Partial (Bypassed at Extraction & Admin HTTP):** Proposals created, but `server_memory.ts` & Admin REST routes self-approve |
| **2. Companion Persona Config** | `DATA_DIR/companion_persona.json` | `CompanionPersonaStore` | `/api/companion/persona` | **No** (separate store + operator/localhost route guard) |
| **3. Adaptive Cognitive Brain (Phase 18)** | `DATA_DIR/cognitive_memories.json`, `command_patterns.json` | `CognitiveLearningCoordinator`, `CognitiveMemoryStore`, `AdaptivePromptSynthesizer`, `ContradictionResolver` | `/api/brain/*`, `ContextManager.getAdaptivePrompt()` | **Broken Redirect:** `CognitiveMemoryStore.saveMemory()` submits proposal to `memories.json`, never writes `cognitive_memories.json` |
| **4. Document RAG Vector Store (Phase 4)** | `DATA_DIR/knowledge_vectors.json` | `KnowledgeManager`, `VectorStore`, `EmbeddingEngine`, `Chunker`, `CitationEngine` | `ingestKnowledge`, `queryKnowledgeBase`, `/api/knowledge/*` (L1300–1396) | **No** (direct atomic write, unauthenticated routes, no Emergency Stop check in `VectorStore`) |
| **5. Personal Knowledge Graph (Phase 24)** | `DATA_DIR/knowledge_graph.json` | `KnowledgeGraphCoordinator`, `KnowledgeGraphStore`, `KnowledgeNodeStore`, `KnowledgeEdgeStore`, `*Bridge` | `/api/knowledge/node|edge|query|traverse|...` (L8592–8836), `CorrectionKnowledgeBridge` | **Partial:** Checks Emergency Stop & Lockdown via coordinator, bypasses `GoverningMemoryGate` & `MemoryPersistenceContext` |
| **6. Multi-Device UX Account Ledger & Session RAM** | In-RAM Maps (`SharedAccountMemoryManager`, `SessionContextManager`, `ContextFusionEngine`) | `SharedAccountMemoryManager`, `ProductionUxController`, `SessionContextManager` | `/api/ux/memory`, `/api/ux/*` | **Partial:** Uses DLP `isDlpClean` + `OutputDataFirewall` + ES/Lockdown; RAM-only across restarts |

### Canonical Core Memory Capability Profile (`EnhancedMemory` in `memories.json`)
- **Structured:** Partially structured JSON objects (fixed category enum + free-form `text` string + optional `key` slug; lacks typed facts/entity slots/triples).
- **Categorized:** Yes — 11 fixed categories (`identity`, `preference`, `skill`, `goal`, `project`, `task`, `decision`, `relationship`, `emotional`, `behavior`, `fact`).
- **Tagged:** No dedicated `tags: string[]` field on `EnhancedMemory` (`StoredDocument` in Phase 4 has `tags`, `EnhancedMemory` only has `category` + optional `key`).
- **Indexed:** No inverted/vector index on `memories.json`; linear scan over cached `EnhancedMemory[]` on every `searchMemories()` or `findSimilar()`.
- **Searchable:** Keyword substring + metadata heuristic (`MemorySearch.ts`), no semantic search.
- **Versioned:** Yes (`version?: number` incremented on update/merge for optimistic locking via `expectedVersion`).
- **Source-attributed:** Yes (`source: MemorySource` enum + gate `provenance` string on `MemoryWriteRequest`, though `provenance` is not persisted onto `EnhancedMemory`).
- **Confidence-aware:** Coarse 3-tier string (`"low" | "medium" | "high"`) on `EnhancedMemory`, vs `0.0–1.0` float on `CognitiveMemory` & `KnowledgeNode`.
- **Freshness-aware:** `createdAt`, `updatedAt`, `expiresAt`, in-RAM `lastAccessedAt`, and 180-day revalidation rule (`MemoryStore.shouldRevalidate` for `conversation_extracted`).
- **Relationship-aware:** **No** on `EnhancedMemory` (zero parent/child/supersedes/related IDs; relationships exist only in Phase 24 `KnowledgeGraph` which is disconnected from `memories.json`).
- **Governed:** Architecturally governed by Tier 1–4 pipeline (`GoverningMemoryGate` -> `GovernanceProof` -> `ApprovedMemoryPersistenceAdapter` -> `MemoryPersistenceContext`), but **compromised** in background auto-extraction and Admin REST paths.

---

## Section 5 — Actual Memory Data Flow

The diagram below traces the **verified current implementation** across all active write/read paths (not an idealized design):

```mermaid
flowchart TD
    subgraph Ingestion_and_Proposals["1. Memory Creation & Proposal Paths"]
        U["Voice Turn in /live (GeminiSessionFactory)"] -->|"turnComplete async"| ME["MemoryExtractor.extractAndApply()"]
        ME -->|"gemini-3.5-flash-lite"| PCS["server_memory.processConversationSlice()"]
        PCS -->|"1. requestWrite(isStepUp=true)"| GMG["Tier 1: GoverningMemoryGate\n(DLP + Injection + SHA256 Hash)"]
        PCS -->|"2. DEFECT: Immediate self-approval\n(role=admin, isStepUp=true)"| GMG_APP["Tier 2: GoverningMemoryGate.approveWrite()"]

        TOOL["AI Calls saveCustomMemory (ToolOrchestrator)"] -->|"requestWrite(always_ask)"| GMG

        FE_ADD["Frontend / REST POST|DELETE|ARCHIVE /api/memories"] -->|"1. requestWrite()"| GMG
        FE_ADD -->|"2. If role==admin: Auto-approve\n(hardcodes isStepUp=true, returns 202!)"| GMG_APP
        FE_PATCH["Frontend PATCH /api/memories/:id"] -->|"Always returns 202 pending_approval"| GMG

        COG["Brain: CognitiveMemoryStore.saveMemory()"] -->|"Maps CognitiveMemory -> category=preference"| GMG
    end

    subgraph Governance_and_Persistence["2. Governance, Proof & Storage (Tiers 2-4)"]
        OP["Operator POST /api/companion/memory/requests/:id/approve\n(No UI in frontend/)"] -->|"Validates token + step-up"| GMG_APP
        GMG -->|"Pending in RAM (max 500, 24h TTL)"| OP
        GMG_APP -->|"Mints HMAC-SHA256 GovernanceProof"| ADAPTER["Tier 3: ApprovedMemoryPersistenceAdapter\n(_commitQueue, replay guard, ownerId, expectedVersion)"]
        ADAPTER -->|"AsyncLocalStorage Session"| CTX["MemoryPersistenceContext\n.runAuthorizedPersistence()"]
        CTX -->|"assertActivePersistenceSession()"| MS["Tier 4: MemoryStore.save()\nAtomic .tmp + rename -> memories.json"]
        MS -.->|"NOTE: ME findSimilar() dedup/conflict edits\nreturned only in RAM & NOT persisted"| ME
    end

    subgraph Retrieval_and_Injection["3. Read, Sync & Context Injection"]
        MS -->|"loadMemories()"| CM_WS["ConversationManager WS Connect\nDEFECT: Unfiltered memory_sync"]
        MS -->|"Updated array after turnComplete"| GSF_WS["GeminiSessionFactory Broadcast\nfilterMemoriesForWsBroadcast()"]
        MS -->|"90s cached getCachedInstructions()\nquery=undefined"| CM_CTX["ContextManager.buildCompleteSystemInstructions()"]
        CM_CTX -->|"Dumps ALL active memories verbatim"| PROMPT["Gemini Live System Instructions"]
        CM_CTX -->|"Also calls AdaptiveContextRetriever (top 25)\nDUPLICATING memories + project card"| PROMPT
        CM_CTX -->|"Reads cognitive_memories.json (not written by CogStore!)"| PROMPT
        FE_UI["MemoryDashboard.tsx"] -->|"GET /api/memories (filtered)"| MS
        ANDROID["Android Client (/api/remote/memory & /sync)"] -->|"SharedMemoryManager"| MS
    end
```

### Failure Handling in Persistence Flows
- Failed `requestWrite` / `approveWrite` (DLP rejection, prompt injection block, Emergency Stop, Security Lockdown, invalid token, missing step-up) throws immediately, logs a `SecurityAuditLogger` event, and writes nothing to `memories.json`.
- `ApprovedMemoryPersistenceAdapter` consumes `proofId` in `_consumedProofIds` **before** running disk I/O so failed disk writes cannot be replayed using the same `GovernanceProof`.
- `MemoryStore.save()` cleans up temporary `.tmp.<pid>.<nonce>` files on write/rename error and propagates errors through a serialized `_saveQueue` promise chain so subsequent writes do not break the queue.
- However, `MemoryExtractor.extractAndApply()` silently returns its locally deduplicated/conflicted array at L135–138 without persisting dedup merges or `needs_revalidation` conflict flags via `ApprovedMemoryPersistenceAdapter`.

---

## Section 6 — Memory Categorization

### Existing Categories
1. **Canonical Memory (`EnhancedMemory`, `backend/memory/MemoryTypes.ts` L13–24):**
   11 categories: `"identity"`, `"preference"`, `"skill"`, `"goal"`, `"project"`, `"task"`, `"decision"`, `"relationship"`, `"emotional"`, `"behavior"`, `"fact"`.
2. **Adaptive Brain (`CognitiveCategory`, `backend/brain/CognitiveTypes.ts` L14–21):**
   7 categories: `"preference"`, `"correction"`, `"communication_style"`, `"command_pattern"`, `"coding_preference"`, `"workflow_preference"`, `"ui_preference"`.
3. **Personal Knowledge Graph (`KnowledgeNodeType`, `backend/knowledge/KnowledgeGraphTypes.ts` L15–45):**
   30 entity types (`USER`, `PERSON`, `PROJECT`, `SUBPROJECT`, `PHASE`, `FEATURE`, `TASK`, `GOAL`, `SKILL`, `TECHNOLOGY`, `LANGUAGE`, `FRAMEWORK`, `TOOL`, `PREFERENCE`, `WORKFLOW`, `COMMAND_PATTERN`, `TOPIC`, `KNOWLEDGE`, `DOCUMENT`, `SOURCE`, `RESEARCH_CLAIM`, `ISSUE`, `ERROR`, `CODE_FILE`, `CODE_SYMBOL`, `AGENT`, `DECISION`, `EVENT`, `APPLICATION`, `DEVICE`) and 45 controlled `ALLOWED_RELATION_TYPES`.

### Existing Schema Comparison (`EnhancedMemory` vs Needs)
`EnhancedMemory` (`MemoryTypes.ts` L11–126) contains:
- **Core fields:** `id`, `category`, `text`, `createdAt`, `updatedAt`.
- **Metadata fields:** `key?`, `importance` (`"low" | "medium" | "high"`), `confidence` (`"low" | "medium" | "high"`), `source` (`MemorySource`), `lastAccessedAt?`, `expiresAt?`, `status` (`"active" | "archived" | "needs_revalidation"`).
- **Sync / Ownership fields:** `deviceId?`, `deviceType?`, `version?`, `lastSyncedAt?`, `clientMutationId?`, plus runtime optional `(record as any).ownerId` in `MemoryStore.migrateRecord` (L73–75).

### Missing Categories & Schema Limitations
1. **Frontend Type Drift (`frontend/lib/memoryTypes.ts` L9–26):** Exports only the 5 legacy `Memory` fields (`id, category, text, createdAt, updatedAt`), omitting all Phase 2/sync/governance metadata (`importance, confidence, source, status, key, expiresAt, version`). `MemoryDashboard.tsx` compensates with hardcoded mock provenance (`getProvenance()`).
2. **Unstructured Free-Text Payload:** Domain entities, structured attributes (e.g., preferred stack, workspace path, tool preferences, project milestones), temporal validity bounds (`validFrom`, `validUntil`), and numeric confidence (`0.0–1.0`) do not exist in `EnhancedMemory` — everything is flattened into `text`.
3. **Missing Categories / Sub-Classifications:** No dedicated categories for `"system_rule"` / `"correction"` (unlike Phase 18 Brain), `"tool_usage"` / `"workflow"`, `"resource"` / `"environment"` (paths, URLs, credentials metadata without secrets), `"episodic_event"`, or `"derived_inference"` (requiring strict `INFERENCE != FACT` separation).
4. **Lost Provenance & Lineage:** `EnhancedMemory` lacks `provenance` trace history (`KnowledgeProvenance[]`), `supportingEvidence`, `supersedesId` / `supersededById`, `mergedFromIds[]`, `tags[]`, `projectId?`, `scope` (`global | project | session | device`), `verificationStatus` (`unverified | user_confirmed | tool_verified | contradicted`), and `embedding` / vector reference.

---

## Section 7 — Context Retrieval Assessment

### Retrieval Behavior & Ranking (`AdaptiveContextRetriever.ts` & `ContextManager.ts`)
1. **Primary Live Session Assembly (`ContextManager.buildCompleteSystemInstructions` L228–330):**
   - Calls `projectManager.getProjectContextCard(1200)` -> wraps active project in `<<<UNTRUSTED_DOCUMENT_DATA>>>`.
   - Calls `buildSystemInstructions(memories, _contextCharBudget, projectCard)` -> delegates to `server_memory.formatSystemInstructionsWithMemories()`, which injects **every** non-archived, non-expired memory in `memories.json`, **completely ignoring `_contextCharBudget`**.
   - Appends `multimodalFusionEngine.buildMultimodalContextCard()`, `studySessionManager` card (if active), `languageManager.getSystemPromptDirective()`, and `cognitiveLearningCoordinator.getAdaptivePrompt()` (`cognitive_memories.json`).
   - Calls `adaptiveContextRetriever.retrieveAndAssembleContext({ query, sessionId, projectName, contextCharBudget, preloadedMemories: memories })`.
2. **`AdaptiveContextRetriever` Pipeline (`backend/companion/AdaptiveContextRetriever.ts`):**
   - Loads 4 streams: `persona` (`CompanionPersonaStore`), `session` (`SessionContextManager` RAM turns), `memory` (`searchMemories` top 25), and `project` (`ProjectContinuityResolver`).
   - Enforces Two-Pass sanitization (`OutputDataFirewall` DLP + `ContentSanitizer` prompt-injection defanging + `EMBEDDED_DELIMITER_REGEX` stripping), wraps in `<<<UNTRUSTED_ADAPTIVE_CONTEXT>>>...<<</UNTRUSTED_ADAPTIVE_CONTEXT>>>`, and applies deterministic section pruning to fit `contextCharBudget` (default `2500`, `2000` from `ContextManager`).
   - If `failClosed` triggers on tampering, returns empty card safely without crashing startup.

### Verified Retrieval Weaknesses
1. **Live Sessions Pass No Contextual Signal (`GeminiSessionFactory.ts` L62–71, L2575):** `getCachedInstructions()` calls `buildCompleteSystemInstructions(memories)` with no `options` argument. Consequently, `AdaptiveContextRetriever` receives `query = undefined`, `sessionId = undefined`, `projectName = undefined` — retrieving no session turns and ranking memories only by static `importance + confidence + recency` regardless of what the user just asked.
2. **Triple Redundancy & Context Wasting:** Because `buildCompleteSystemInstructions` **always** prepends full unbounded memories (`formatSystemInstructionsWithMemories`) AND `projectCard` (`getProjectContextCard`) AND THEN appends `adaptiveCard`, live system instructions inject **all memories twice** (unbounded + top 25) and **project intelligence twice**! Confirmed directly during Vitest failure output in `phase18_adaptive_personal_brain.test.ts`, where the assembled prompt contained both `=== MYRAA ACTIVE PROJECT INTELLIGENCE ===` and `=== PROJECT CONTINUITY (Phase 10.3) ===` (with `[DELIMITER_REDACTED]` artifacts where `ProjectContinuityResolver` stripped `ProjectManager`'s delimiters).
3. **Personal Knowledge Graph Excluded from Live Context:** `KnowledgeGraphContextBridge.enrichUnifiedContext` (`KnowledgeGraphContextBridge.ts` L48–72) injects graph subgraphs into `UnifiedMyraaContext` for Phase 19/REST flows, **never** into `ContextManager` or `AdaptiveContextRetriever`.
4. **No Memory Consolidation / Summary Compression:** Long memory lists are injected line-by-line rather than summarized by topic/project/recency.
5. **No Cross-Owner / Role Filtering During Context Assembly:** All memories in `memories.json` are read identically into shared Brain system prompts regardless of remote session role or `ownerId`.

---

## Section 8 — Search Assessment

### Existing Search Capabilities
1. **Personal Memory Search (`backend/memory/MemorySearch.ts`):**
   - Pure synchronous in-memory filter + additive heuristic scorer (max score `12`):
     - `importance`: `high=3`, `medium=2`, `low=1`
     - `confidence`: `high=3`, `medium=2`, `low=1`
     - `recency`: linear `3 * (1 - ageDays / 90)` over `90` days (0 after 90d)
     - `keyword`: `+1` per matching query word in `${text} ${key} ${category}`, capped at `3`
   - Filters: `status !== "archived"`, optional `needs_revalidation` toggle, `!MemoryStore.isExpired(m)`, `categories`, `minImportance`, `minConfidence`, `source`, plus Boolean OR match (`queryWords.some(w => haystack.includes(w))`).
2. **Document Knowledge RAG Search (`backend/knowledge/VectorStore.ts` & `EmbeddingEngine.ts`):**
   - Stores `VectorChunk` embeddings (`256`-dim) in `knowledge_vectors.json`.
   - Online: `@google/genai` `gemini-embedding-001` (configurable `SORA_EMBEDDING_MODEL`).
   - Offline fallback: deterministic L2-normalized FNV-1a word + character 3/4-gram projection (explicitly documented as lexical fallback, not neural semantics).
   - Hybrid scoring (`VectorStore.ts` L241–246): `0.7 * normalizedCosineSim + 0.3 * lexicalTokenOverlap` + per-document dedup (max 2 chunks per doc).

### Semantic Search Status
- **For Documents (`knowledge_vectors.json`):** **Implemented** (Phase 4 `EmbeddingEngine` + `VectorStore`).
- **For Personal Memories (`memories.json`), Adaptive Brain (`cognitive_memories.json`), and Knowledge Graph (`knowledge_graph.json`):** **ABSENT.** Zero embedding vectors, zero synonym/concept matching, zero semantic similarity search across memories or KG entities.

### Verified Search Limitations & Bugs
1. **ASCII-Only Regex Breaks Hindi / Devanagari (`MemorySearch.ts` L99, `MemoryDeduplicator.ts` L35):** `query.toLowerCase().replace(/[^a-z0-9\s]/g, " ")` strips all Unicode/Devanagari characters (`अ-ह`). Any Hindi-script query turns into `queryWords = []`, disabling keyword filtering and ranking purely by static score.
2. **Code Bug on `minConfidence` Lookup (`MemorySearch.ts` L103):**
   `const minConfidenceRank = minConfidence ? MIN_IMPORTANCE_RANK[minConfidence] : 0;`
   Uses `MIN_IMPORTANCE_RANK` instead of `CONFIDENCE_SCORE` (happens not to fail today only because `"low"|"medium"|"high"` share `{1,2,3}`).
3. **Substring False Positives (`haystack.includes(word)`):** Matches arbitrary substrings inside unrelated words; short words (`<= 2` chars like `"ai"`, `"go"`, `"db"`, `"c"`, `"ui"`) are completely discarded by `w.length > 2`.
4. **Additive Score Bias:** High importance/confidence/recency (`3+3+3 = 9`) outweighs matching all query keywords (`max 3`), causing recent high-importance unrelated memories to outrank older exact matches.

### Architectural Prerequisites for Semantic Memory Search (Without New Databases)
MYRAA already contains `EmbeddingEngine` (`backend/knowledge/EmbeddingEngine.ts`), so no external vector database or new third-party service is needed:
1. Reuse existing `EmbeddingEngine` (with graceful offline fallback) to generate normalized `256`-dim vectors for `EnhancedMemory` records on approved commit (never storing raw secrets).
2. Store a lightweight derived/rebuildable sidecar index (e.g., `DATA_DIR/memory_vectors.json`, strictly derived from approved `memories.json` via `memoryId + contentHash`) rather than bloating `memories.json` or adding SQLite/Qdrant/Pinecone.
3. Combine semantic cosine similarity + Unicode-safe tokenization (`\p{L}\p{N}`) + metadata/graph boosts inside `MemorySearch.ts` with fallback to lexical ranking when embeddings are unavailable.

---

## Section 9 — Memory Quality and Lifecycle

| Capability | Classification | Verified Code Evidence & Limitations |
| :--- | :--- | :--- |
| **Source Provenance** | **Partially implemented** | `EnhancedMemory.source` records coarse 5-value enum (`user_explicit`, `conversation_extracted`, `user_confirmed`, `system_generated`, `imported`). `KnowledgeNode`/`KnowledgeEdge` track full `KnowledgeProvenance[]` arrays (`KnowledgeGraphProvenanceTracker`). However, `EnhancedMemory` drops gate `provenance` string on persistence and has no multi-source citation list. |
| **Confidence** | **Partially implemented** | `EnhancedMemory` uses `"low"\|"medium"\|"high"` string; `MemoryWriteRequest` & `CognitiveMemory` & `KnowledgeGraph` use `0.0–1.0` numeric floats. `KnowledgeGraphConfidenceEngine` enforces `INFERENCE (<0.50) != FACT`, but `memories.json` mixes AI guesses & user facts under the same `"medium"` default without Bayesian reinforcement. |
| **Verification Status** | **Partially implemented** | `MemoryStatus` (`active`, `archived`, `needs_revalidation`) + `MemoryManager.revalidateMemory` (`user_confirmed`, confidence `"high"`). No distinction between tool-verified, test-verified, or unverified claims in `memories.json` (exists in Phase 24 KG via `VERIFIER_CONFIRMATION`). |
| **Freshness** | **Partially implemented** | `updatedAt`, `expiresAt`, `lastAccessedAt` (RAM-only update in `MemoryManager` & `AdaptiveContextRetriever`), and 180-day `shouldRevalidate` for `conversation_extracted`. Phase 4 has `computeFreshness` (`<7d fresh`, `<30d recent`, `>=30d stale`). No access-decay or periodic revalidation job runs automatically. |
| **Timestamps** | **Fully implemented and verified** | ISO-8601 `createdAt`, `updatedAt`, `lastSyncedAt`, `expiresAt` (`EnhancedMemory`); epoch ms `createdAt`, `updatedAt`, `firstObservedAt`, `lastObservedAt`, `validFrom`, `validUntil` (`KnowledgeNode`). |
| **Expiration / TTL** | **Partially implemented** | `MemoryStore.isExpired()` filters past `expiresAt` on load/search/context (`memories.json`); `CognitiveMemoryStore` marks TTL memories `"expired"`; `CompanionCoordinator` runs hourly `governingMemoryGate.expireStale()` for pending proposals (>24h). Expired `memories.json` records remain on disk forever unless deleted manually; `server_memory.ts` never sets `expiresAt`. |
| **Duplicate Detection** | **Partially implemented** | `MemoryDeduplicator.findSimilar()` checks exact `(key+category)`, Jaccard (`>=0.9` exact, `>=0.7` similar), and 40-char prefix. **Defect:** `MemoryExtractor.extractAndApply()` runs `findSimilar()` then discards its changes at L135–138! `MemoryDeduplicator.wordSet()` strips non-ASCII, and no semantic similarity exists for paraphrases. |
| **Contradiction Detection** | **Partially implemented** | Three disconnected implementations: `MemoryDeduplicator` flags `"conflict"` only when `same key + same category + Jaccard < 0.3`; Phase 18 `ContradictionResolver` compares `CognitiveMemory.key`; Phase 24 `KnowledgeGraphConflictResolver` handles exclusive relation slots. Neither `MemorySearch` nor `ContextManager` prevents contradictory `memories.json` entries from both being injected into the prompt simultaneously. |
| **Consolidation** | **Partially implemented** | `processConversationSlice()` asks Gemini to emit `ADD`/`UPDATE`/`REMOVE` vs current memories, but then self-approves directly; no background offline consolidation/summarization or cross-silo sync exists. |
| **Archival & Superseded Records** | **Partially implemented** | `memories.json` has `status: "archived"` (`archiveMemory` sets it) and `MemoryManager.mergeMemory` archives source IDs, but lacks `superseded` / `supersededById` history chains (Phase 18 uses `"superseded"`, Phase 24 KG uses `"SUPERSEDED"` edges/nodes cleanly). |
| **Lifecycle Transitions & Maintenance** | **Partially implemented** | Pending proposals expire in RAM (`GoverningMemoryGate` 1h timer in `CompanionCoordinator`); no scheduled background cleanup, pruning, re-embedding, or contradiction scan runs on persisted `memories.json`. |

---

## Section 10 — Knowledge Relationships

### Existing Relationships (`backend/knowledge/`, Phase 24)
MYRAA already contains a **feature-rich Personal Knowledge Graph** inside `backend/knowledge/`:
- **Schema (`KnowledgeGraphTypes.ts`):** `30` `KnowledgeNodeType`s, `45` controlled `ALLOWED_RELATION_TYPES` (`OWNS`, `WORKS_ON`, `BUILT`, `HAS_PHASE`, `HAS_FEATURE`, `HAS_TASK`, `PREFERS`, `USES_TECHNOLOGY`, `FIXED_BY`, `VERIFIED_BY`, `CONTRADICTS`, `SUPERSEDES`, `DERIVED_FROM`, etc.), temporal bounds (`validFrom`, `validUntil`), numeric `confidence`, `importance`, `weight`, and cross-links (`sourceMemoryIds`, `sourceContextIds`, `sourceTaskIds`, `sourceResearchIds`).
- **Services Verified:**
  - `KnowledgeNodeStore` / `KnowledgeEdgeStore`: Multi-key in-memory O(1) indexes, duplicate edge prevention, `multiAgentContextManager.redactSecrets` sanitization on node attributes.
  - `KnowledgeEntityResolver`: Canonicalization (including Hindi/Hinglish articles `"mera/meri/hamara"`), alias resolution, and ambiguity flagging (`NEVER merge entities only because names are similar`).
  - `KnowledgeRelationshipResolver`: Validates controlled relationship types, rejects self-referential edges, supersedes conflicting singular edges (e.g., `PREFERS`).
  - `KnowledgeGraphTraversalEngine` & `KnowledgeGraphQueryEngine` & `KnowledgeGraphContextSelector`: Bounded depth traversal (`maxDepth`), cycle detection, temporal state filtering, `maxChars` (`1200`) budget subgraph selection.
  - Bridges: `KnowledgeGraphMemoryBridge` (`CognitiveMemoryStore`), `KnowledgeGraphContextBridge` (`UnifiedMyraaContext`), `KnowledgeGraphAgentBridge` (`MultiAgent`), `KnowledgeGraphCodingBridge` (`RootCauseAnalysis`/`ChangeSet`), `KnowledgeGraphResearchBridge` (`ResearchClaim`/`Source`), `CorrectionKnowledgeBridge` (`backend/recovery/`).

### Critical Limitations & Missing Wiring
1. **Disconnected from Canonical `memories.json`:** `KnowledgeGraphMemoryBridge` ingests from Phase 18 `CognitiveMemoryStore`, **not** `MemoryManager`/`memories.json`. Memories created in voice chat, REST `/api/memories`, or Android `/api/remote/memory` never populate or link to Knowledge Graph nodes/edges.
2. **Disconnected from Live Voice Context (`ContextManager` / `GeminiSessionFactory`):** Live Gemini conversations **never query or inject** Knowledge Graph subgraphs or relationships.
3. **Disconnected from `GoverningMemoryGate`:** KG nodes/edges persist via `KnowledgeGraphStore` (`knowledge_graph.json`) with Emergency Stop and Lockdown checks in `KnowledgeGraphCoordinator`, **without** passing through `GoverningMemoryGate`, `MemoryPersistenceContext`, or `OutputDataFirewall` DLP scan (relies only on narrower regex in `MultiAgentContextManager.redactSecrets`).
4. **Auth Gap on KG REST APIs:** All 14 `/api/knowledge/*` Phase 24 routes (`HttpGateway.ts` L8592–8836) enforce only `requireLocalhost` without operator session/Bearer authentication.

---

## Section 11 — Security and Governance

### Security Pipeline Interaction Tracing
1. **Tool Calls (`ToolOrchestrator.ts`):** Follows `EmergencyStopCoordinator.isActive()` -> `LlmToolRateLimiter` -> `SecurityPolicyEngine.evaluateRequest` (LOCKDOWN allowlist -> Disabled Tool -> `SecurityRiskEngine` score >= 95 block -> RBAC -> Parameter/Confirmation checks) -> `ToolExecutionFirewall` -> User confirmation -> `OutputDataFirewall` -> `SecurityAuditLogger`.
   - `saveCustomMemory` obeys this full pipeline and calls `governingMemoryGate.requestWrite(...)`, returning `{ status: "pending_approval" }` cleanly.
   - `ingestKnowledge` / `queryKnowledgeBase` execute through `ToolOrchestrator`, though internal `VectorStore` mutations lack secondary persistence guards.
2. **Memory Writes (`GoverningMemoryGate` -> `ApprovedMemoryPersistenceAdapter` -> `MemoryPersistenceContext` -> `MemoryStore`):**
   - Strong at Tiers 2–4: SHA-256 `payloadHash` binding, single-use `oneTimeToken` via `timingSafeEqual`, HMAC-SHA256 `GovernanceProof` bound to `proofId`, `requestId`, `action`, `userId`, `expectedVersion`, `destinationStorage: "memories.json"`, consumed before disk write, and verified via `AsyncLocalStorage`.
   - RBAC (`READ_ONLY_ROLES = {"guest", "read_only"}`), cross-actor & cross-session checks, and `SENSITIVE_CATEGORIES = {"identity", "credentials", "behavior"}` requiring `isStepUpAuthenticated`.

### Verified Security & Governance Findings Summary
- **Critical Self-Approval (`server_memory.ts` L313–395):** `processConversationSlice()` automatically approves Gemini-extracted `ADD`/`UPDATE`/`REMOVE` transactions using hardcoded admin/step-up context, defeating Tier 1 `always_ask` governance.
- **Unfiltered `memory_sync` (`ConversationManager.ts` L389–394):** Pushes unfiltered `loadMemories()` on WS readiness without `filterMemoriesForWsBroadcast` or DLP redaction.
- **Admin Hardcoded Step-Up + Misleading `202` (`HttpGateway.ts` L880–902, L947–966, L1109–1128):** `POST /api/memories`, `DELETE`, `/archive` auto-approve with `isStepUpAuthenticated: true` regardless of whether caller actually completed `/api/security/step-up/verify`.
- **Unauthenticated / Localhost-Only Knowledge & Brain Endpoints (`HttpGateway.ts`):** Phase 4 `/api/knowledge/*` (`ingest/url`, `ingest/file`, `DELETE`, `research/*`), `/api/intelligence/evaluate|execute`, `/api/conversation/*`, `/api/multiagent/*` have zero auth middleware; Phase 24 KG `/api/knowledge/*` routes allow unauthenticated localhost callers (CSRF/local-process risk, conflicting with SEC-08 principle).
- **Prompt Injection Risk in Background Consolidation (`server_memory.ts` L164):** Existing `currentMemories` and `dialogueHistory` are interpolated into Gemini extraction prompt without `<<<UNTRUSTED_...>>>` delimiters (unlike `AdaptiveContextRetriever` which implements strict two-pass fencing).
- **Static Encryption Fallback Key (`DataProtectionService.ts` L25–28):** Falls back to hardcoded literal `"myraa_master_fallback_key_32_bytes_long!!"` if env vars `MYRAA_MASTER_KEY` and `MYRAA_SECURITY_SECRET` are unset.
- **Weak Memory ID Entropy (`MemoryStore.ts` L206–208):** `Math.random().toString(36).substring(2, 11)` instead of `crypto.randomUUID()` or `crypto.randomBytes`.

---

## Section 12 — Integration Assessment

- **Backend:** Modular directories (`ai`, `brain`, `companion`, `conversation`, `device`, `diagnostics`, `gateway`, `intelligence`, `knowledge`, `memory`, `multiagent`, `orchestrator`, `projects`, `recovery`, `remote`, `research`, `security`, `tools`, `voice`), but cross-layer orchestration is uneven. `HttpGateway.ts` exceeds 9,000 lines and exhibits inconsistent auth middleware across older vs newer route blocks.
- **Frontend (`frontend/App.tsx`, `frontend/components/MemoryDashboard.tsx`, `frontend/lib/audio.ts`, `frontend/lib/memoryTypes.ts`):**
  - Supports fetching `GET /api/memories`, creating via `POST /api/memories`, deleting via `DELETE /api/memories/:id`, updating via `PATCH /api/memories/:id`, and receiving `memory_sync` WS updates in `MyraAudioSession`.
  - **Major Mismatches Verified:**
    1. Zero UI exists for listing, reviewing, approving, or rejecting pending proposals (`/api/companion/memory/requests`, `approve`, `reject`).
    2. `handleUpdateMemory` (`PATCH`) optimistically updates UI even when server returns `202 pending_approval` (and never auto-approves on `PATCH`).
    3. `MemoryDashboard.getProvenance()` fabricates static confidence/grounding strings (`"98% • High Grounding"`) from `category`, ignoring backend `confidence`/`source`/`status`/`expiresAt`/`version`.
    4. `frontend/lib/memoryTypes.ts` lacks `EnhancedMemory` fields; `MemoryDashboard` search only filters locally in client React state.
- **Desktop Agent (`desktop_agent/main.py`, `desktop_agent/registry.py`) & Electron (`electron/main.cjs`, `IpcSecurityGate.cjs`):**
  - Python Desktop Agent has **no direct Brain or Memory logic**; it registers desktop/browser/file/coding OS tools (`desktop_agent/registry.py`) invoked over loopback HTTP from `ToolOrchestrator`. Electron sets `MYRAA_DATA_DIR`/`SORA_DATA_DIR` and manages desktop splash/tray/IPC security without touching memory stores directly.
- **Android Companion (`android/.../networking/MyraaApiClient.kt`, `MyraaWebSocketClient.kt`, `capabilities/SharedMemoryAdapter.kt`, `SharedMemoryQueue.kt`, `SharedMemoryModels.kt`):**
  - Integrates with canonical `memories.json` via authenticated `/api/remote/memory`, `/api/remote/memory/sync`, and WS `memory_sync` / `shared_memory_event` frames.
  - Maintains local RAM cache (`SharedMemoryAdapter`) and bounded offline mutation queue (`SharedMemoryQueue`) with conflict resolution & DLP checks via `SharedMemoryManager`, plus `/api/remote/emergency-stop*` controls. Note: Android client does not currently consume Phase 18 Brain, Phase 24 KG, or `/api/companion/memory/requests` proposal-approval endpoints.
- **Task Orchestration (`ToolOrchestrator.ts`, `IntentCapabilityOrchestrator.ts`, `ActionContext.ts`):** Uses `ActionContext` (`ActionContextManager`) for immediate conversational entity tracking (`currentMedia`, `searchResults`, ordinals, active file/app/project) cleanly for desktop commands, separated from long-term `memories.json` and `CognitiveLearningCoordinator` command-pattern tracking.

---

## Section 13 — Testing and Reliability

### Verified Check Execution Results
1. **TypeScript Compiler Check (`npx tsc --noEmit`):** **Passed** (`TSC_EXIT=0`).
2. **Targeted Vitest Suites (`npx vitest run --fileParallelism=false` across 17 suites):** **14 files passed, 3 files failed; 519 passed, 11 failed (530 total)** in `28.16s` (strictly isolated under `os.tmpdir()` via `backend/server_paths.ts` `process.env.VITEST` guard; verified `git status --short` and `data/memories.json` timestamps untouched):

| Test File | Suite Focus | Passed / Total | Result & Verified Cause (If Failed) |
| :--- | :--- | :---: | :--- |
| `tests/unit/memory.test.ts` | Dedup, Search, Store, Manager, Adapter | **65 / 65** | PASS |
| `tests/unit/knowledge.test.ts` | Chunker, VectorStore, KnowledgeManager | **26 / 26** | PASS |
| `tests/unit/shared_memory.test.ts` | Cross-device SharedMemoryManager & DLP | **20 / 20** | PASS |
| `tests/unit/adaptive_context_retriever.test.ts` | Stage 10.4 Retrieval, 2-Pass Sanitization, Budget | **32 / 32** | PASS |
| `tests/unit/companion_core_phase1.test.ts` | Persona isolation, GoverningMemoryGate | **42 / 42** | PASS |
| `tests/unit/stage10_1_10_2_security_remediation.test.ts` | Proof HMAC, ALS Context, Concurrent Commits | **19 / 19** | PASS |
| `tests/unit/live_voice_acceptance_phase11_4.test.ts` | Phase 11.4 Gemini Live, GoAway, Audio Pipeline | **32 / 32** | PASS |
| `tests/integration/phase7_shared_account_memory.test.ts` | SharedAccountMemoryManager, Conflict & DLP | **16 / 16** | PASS |
| `tests/integration/phase18_adaptive_personal_brain.test.ts` | Learning, Contradiction, Prompt Synthesis | **36 / 37** | **1 FAIL** at L498: `buildCompleteSystemInstructions` now begins `"You are MYRAA"` instead of `"You are Myraa"` |
| `tests/integration/phase19_advanced_context_fusion.test.ts` | 12-Channel Context Fusion, Deictic Ref, Security | **29 / 29** | PASS |
| `tests/integration/phase22_multi_agent_brain.test.ts` | Routing, Critic Loop, Execution Fence | **31 / 31** | PASS |
| `tests/integration/phase24_personal_knowledge_graph.test.ts` | KG Nodes, Edges, Provenance, Temporal, Bridges | **50 / 50** | PASS |
| `tests/integration/phase26_security_intelligence_separation.test.ts` | AI Proposal vs Signed SecurityDecision Fence | **56 / 56** | PASS |
| `tests/integration/stage5_adaptive_knowledge_ingestion.test.ts` | 10-Stage Browser Knowledge Proposal Pipeline | **18 / 18** | PASS |
| `tests/integration/stage8_security_boundary_audit.test.ts` | SSRF, Lockdown, Anti-Replay, Zero Unapproved Writes | **18 / 18** | PASS |
| `tests/integration/phase11_5_desktop_agent_acceptance.test.ts` | Desktop Agent HTTP/RPC Acceptance | **4 / 11** | **7 FAIL** (HTTP `401` on `/tools` & `/execute` due to pre-existing `FIX-01`/`FIX-06` Bearer auth hardening) |
| `tests/integration/phase11_6_runtime_observability.test.ts` | Observability Metrics, Logs & HTTP Endpoints | **25 / 28** | **3 FAIL** (HTTP `401` on `/api/diagnostics/metrics|health|events` due to pre-existing `FIX-13` auth hardening) |

### Coverage & Observability Gaps
- **Coverage Gaps:** Zero tests verify live end-to-end `processConversationSlice()` governance without self-approval; zero frontend React/UI component tests cover `MemoryDashboard.tsx` / proposal approval; zero semantic recall precision/relevance benchmarks exist; zero tests verify Hindi/Devanagari `MemorySearch` & `MemoryDeduplicator` matching; and zero automated Gradle/Kotlin tests were run here for Android.
- **Observability Gaps:** `RuntimeObservability.ts` provides strong secret redaction (`SENSITIVE_KEY_PATTERN`, `sanitizeDiagnosticString`) and bounded metrics/events, yet Brain/Memory subsystems do not emit structured telemetry counters for retrieval latency, context truncation count, proposal approval/rejection ratios, extraction failures, conflict frequency, or cache hit/staleness rates.

---

## Section 14 — Findings and Risk Classification

| ID | Title | Severity |
| :--- | :--- | :--- |
| **BM-AUD-01** | Background Conversation Consolidation Self-Approves AI-Extracted Memory Writes | **CRITICAL** |
| **BM-AUD-02** | Unauthenticated Phase 4 RAG & Intelligence/MultiAgent/Conversation Endpoints; Localhost-Only Phase 24 KG Routes | **HIGH** |
| **BM-AUD-03** | Unfiltered `memory_sync` WebSocket Broadcast Bypassing `filterMemoriesForWsBroadcast` and DLP on Connect | **HIGH** |
| **BM-AUD-04** | `MemoryExtractor.extractAndApply` Discards Deduplication & Conflict Results Instead of Persisting | **HIGH** |
| **BM-AUD-05** | `HttpGateway` Hardcodes `isStepUpAuthenticated: true` for Admin Auto-Approvals While Returning Misleading `202` | **HIGH** |
| **BM-AUD-06** | Absent Frontend Approval UI for Pending Memory Proposals & Optimistic `PATCH` Desync | **HIGH** |
| **BM-AUD-07** | Fragmented Multi-Memory Architecture & Disconnected Live Voice Wiring (KG, Cognitive Brain, RAG Silos) | **MEDIUM** |
| **BM-AUD-08** | Live System Prompt Duplicates Memories & Project Cards, Ignores Budget, and Passes `query = undefined` | **MEDIUM** |
| **BM-AUD-09** | ASCII-Only Tokenization Breaks Hindi/Devanagari Search & Deduplication; Absent Semantic Search for Memories | **MEDIUM** |
| **BM-AUD-10** | Unsanitized Memory Interpolation in Consolidation Prompt & Static Master Encryption Key Fallback | **MEDIUM** |
| **BM-AUD-11** | `frontend/lib/memoryTypes.ts` Schema Drift & Hardcoded Mock Provenance in `MemoryDashboard` | **MEDIUM** |
| **BM-AUD-12** | Low-Entropy `Math.random()` Memory IDs & `minConfidence` Lookup Typo in `MemorySearch.ts` | **LOW** |
| **BM-AUD-13** | RAM-Only Proposal Queue, Sync Idempotency Set & Stale Phase 11.5 / 11.6 / 18 Test Assertions | **INFO** |

*(Full Evidence Breakdown per Finding)*

- **BM-AUD-01 — Background Conversation Consolidation Self-Approves AI-Extracted Memory Writes**
  - **Severity:** CRITICAL
  - **Description:** `processConversationSlice()` extracts AI-generated `ADD`/`UPDATE`/`REMOVE` memory transactions via Gemini, submits `governingMemoryGate.requestWrite(...)` with `isStepUpAuthenticated: true`, and immediately executes `governingMemoryGate.approveWrite(req.id, req.oneTimeToken, { actorId: "local_operator", role: "admin", ipAddress: "127.0.0.1", isStepUpAuthenticated: true })`.
  - **Evidence:** `backend/server_memory.ts` L313–395.
  - **Impact:** AI extraction effectively self-authorizes permanent `memories.json` creations, modifications, and deletions — including sensitive `identity` and `behavior` records — bypassing `always_ask` governance and human step-up confirmation.
  - **Existing Mitigation:** `GoverningMemoryGate._screenMemoryContent` still blocks DLP secrets and prompt-injection patterns before approval.
  - **Recommendation:** Remove autonomous `approveWrite()` from `processConversationSlice`; keep AI-extracted items in `"pending_approval"` status (or restricted candidate queue) for explicit human confirmation via `/api/companion/memory/requests`.

- **BM-AUD-02 — Unauthenticated Phase 4 RAG & Intelligence/MultiAgent/Conversation Routes; Localhost-Only KG Routes**
  - **Severity:** HIGH
  - **Description:** Phase 4 Knowledge RAG endpoints (`/api/knowledge/documents`, `/search`, `/ingest/file`, `/ingest/url`, `DELETE`, `/research/web`, `/research/docs`, `/freshness`), Intelligence/Context endpoints (`/api/intelligence/evaluate|execute|task/active|traces`), Conversation endpoints (`/api/conversation/*`), and MultiAgent endpoints (`/api/multiagent/*`) have zero auth middleware. Phase 24 KG endpoints (`/api/knowledge/node`, `/edge`, `/query`, `/traverse`, `/refresh`, `/reset`) use only `requireLocalhost` without operator Bearer/session verification.
  - **Evidence:** `backend/gateway/HttpGateway.ts` L1300–1396, L6913–6963, L7378–7545, L8592–8836.
  - **Impact:** Any reachable HTTP client (or local untrusted script/CSRF against localhost KG routes) can ingest URLs/files, delete vector knowledge, manipulate KG entities, or trigger multi-agent orchestration without identity/RBAC verification.
  - **Existing Mitigation:** SSRF checks inside `KnowledgeManager`, rate-limiting on two `/research/*` routes, and Emergency Stop / Lockdown checks in `KnowledgeGraphCoordinator`.
  - **Recommendation:** Apply `requireAuthenticatedClient` (+ `requireOperatorSessionMiddleware` / `assertWriteRoleAllowed` for mutations) across all `/api/knowledge/*`, `/api/intelligence/*`, `/api/conversation/*`, and `/api/multiagent/*` routes, and gate `VectorStore` mutations behind Emergency Stop and Lockdown checks.

- **BM-AUD-03 — Unfiltered `memory_sync` WebSocket Broadcast on Socket Connect**
  - **Severity:** HIGH
  - **Description:** `ConversationManager.emitConnectedReadyOnce()` loads raw `loadMemories()` and emits `{ type: "memory_sync", memories }` over both `/live` and `/remote-live` without invoking `filterMemoriesForWsBroadcast` or `OutputDataFirewall`.
  - **Evidence:** `backend/conversation/ConversationManager.ts` L385–398 vs `backend/ai/GeminiSessionFactory.ts` L2746–2759.
  - **Impact:** Remote/standard/guest sessions can receive sensitive `identity` and `behavior` records, cross-owner records, and unredacted strings immediately on connect.
  - **Existing Mitigation:** Post-turn updates in `GeminiSessionFactory.ts` L2750 apply `filterMemoriesForWsBroadcast`.
  - **Recommendation:** Route initial `memory_sync` in `ConversationManager.ts` through the same `filterMemoriesForWsBroadcast` + `OutputDataFirewall` boundary scoped to `clientWs.remoteSession` / `remoteDevice`.

- **BM-AUD-04 — `MemoryExtractor.extractAndApply` Discards Deduplication & Conflict Results**
  - **Severity:** HIGH
  - **Description:** `extractAndApply()` calls `processConversationSlice()`, reloads `store.load()`, runs `findSimilar()` to merge similar memories and flag conflicts (`status: "needs_revalidation"`, `confidence: "low"`), mutates a local `result` array, and returns `result` at L135–138 with a comment referencing `ApprovedMemoryPersistenceAdapter` without submitting any `UPDATE`/`MERGE` proposal or invalidating `getCachedInstructions()`.
  - **Evidence:** `backend/memory/MemoryExtractor.ts` L105–143; `backend/ai/GeminiSessionFactory.ts` L2740.
  - **Impact:** Conflict detection and deduplication merges performed after extraction are silently lost on next read, allowing contradictory/duplicate active memories to persist on disk, while cached system instructions remain stale for up to 90s.
  - **Existing Mitigation:** `findSimilar()` algorithm works deterministically in unit tests (`tests/unit/memory.test.ts`) when called via `MemoryManager.createMemory()`.
  - **Recommendation:** Enqueue deduplication/conflict mutations through `GoverningMemoryGate` proposals (or integrate dedup *before* creating write proposals in `server_memory.ts`) and invalidate `GeminiSessionFactory` instruction cache on committed changes.

- **BM-AUD-05 — `HttpGateway` Hardcodes `isStepUpAuthenticated: true` for Admin Auto-Approvals & Misleading `202`**
  - **Severity:** HIGH
  - **Description:** `POST /api/memories`, `DELETE /api/memories/:id`, and `POST /api/memories/:id/archive` check `if (req.authContext?.role === "admin")` and immediately invoke `approveWrite(..., isStepUpAuthenticated: true)` even if `req.authContext.isStepUpAuthenticated` is false/expired, and still return HTTP `202 { status: "pending_approval" }`.
  - **Evidence:** `backend/gateway/HttpGateway.ts` L880–902, L947–966, L1109–1128 vs `backend/server.ts` L745–816 (`isStepUpAuthenticated` check).
  - **Impact:** Weakens step-up protection for `identity` and `behavior` categories on REST endpoints and creates client-server state confusion (`202 pending_approval` when actually committed vs `PATCH` which truly stays `pending_approval`).
  - **Existing Mitigation:** Requires `requireAuthenticatedClient` and write role checks; `PATCH` does not auto-approve.
  - **Recommendation:** Enforce actual `req.authContext.isStepUpAuthenticated` verification for sensitive categories, return `201`/`200 { status: "committed" }` when validly approved or `202` when truly pending.

- **BM-AUD-06 — Absent Frontend Approval UI & Optimistic `PATCH` State Desync**
  - **Severity:** HIGH
  - **Description:** No frontend component calls `/api/companion/memory/requests` or renders a confirmation queue for pending proposals (`search` across all `frontend/` files). Meanwhile `handleUpdateMemory` (`PATCH /api/memories/:id`) treats `202` as immediately committed in React state even though backend `PATCH` does not auto-approve.
  - **Evidence:** `frontend/App.tsx` L786–845; `frontend/components/MemoryDashboard.tsx`; `backend/gateway/HttpGateway.ts` L1009–1067; `backend/server.ts` L797–845.
  - **Impact:** When `always_ask` is respected (`saveCustomMemory` AI tool, `standard` role users, `PATCH` edits), proposals remain invisible in RAM until 24h expiry, leaving users unable to approve or reject MYRAA's memory requests.
  - **Existing Mitigation:** Operator REST API exists in `backend/server.ts` (`mountCompanionRoutes`).
  - **Recommendation:** Build a dedicated "Pending Memory Proposals & Conflicts" review surface inside `MemoryDashboard` wired to `/api/companion/memory/requests` (+ approve/reject with step-up support) and fix `202` optimistic state handling.

- **BM-AUD-07 — Fragmented Multi-Memory Architecture & Disconnected Live Voice Wiring**
  - **Severity:** MEDIUM
  - **Description:** Six separate memory/knowledge systems operate asynchronously without canonical synchronization: `memories.json`, `cognitive_memories.json`, `knowledge_vectors.json`, `knowledge_graph.json`, `SharedAccountMemoryManager` RAM ledger, and `ContextFusionEngine`. Furthermore, `CognitiveMemoryStore.saveMemory()` proposes to `memories.json` (`category: "preference"`) rather than `cognitive_memories.json` (while prompts read `cognitive_memories.json`), `CognitiveLearningCoordinator.processUserInput()` is disconnected from live `/live` voice turns, and live sessions never read `KnowledgeGraphCoordinator` or `VectorStore`.
  - **Evidence:** `backend/brain/CognitiveMemoryStore.ts` L154–178; `backend/projects/ContextManager.ts` L276–320; `backend/ai/GeminiSessionFactory.ts`; `backend/knowledge/KnowledgeGraphMemoryBridge.ts`.
  - **Impact:** High architectural complexity, duplicate functionality, invisible learned preferences during live voice chat, and unused relational intelligence.
  - **Existing Mitigation:** Each subsystem has clean internal module boundaries and passing unit/integration tests.
  - **Recommendation:** Unify around canonical governed storage + KG relationship index + `EmbeddingEngine` vector sidecar without adding new DB engines.

- **BM-AUD-08 — Live System Prompt Duplicates Memories & Project Cards, Ignores Budget & Passes `query = undefined`**
  - **Severity:** MEDIUM
  - **Description:** `ContextManager.buildCompleteSystemInstructions` injects ALL non-archived `memories` verbatim (ignoring `_contextCharBudget`), injects `projectManager.getProjectContextCard(1200)`, and also appends `AdaptiveContextRetriever` output containing top-25 memories plus `ProjectContinuityResolver` continuity card (producing `[DELIMITER_REDACTED]` artifacts). In live sessions, `GeminiSessionFactory.getCachedInstructions()` omits `options`, passing `query = undefined`.
  - **Evidence:** `backend/projects/ContextManager.ts` L212–330; `backend/ai/GeminiSessionFactory.ts` L62–71, L2575; `backend/projects/ProjectContinuityResolver.ts` L83–99; `tests/integration/phase18_adaptive_personal_brain.test.ts` output log.
  - **Impact:** Wastes prompt tokens as memory count grows, degrades signal-to-noise ratio, risks context truncation/dilution, and prevents query-aware retrieval during live turns.
  - **Existing Mitigation:** `AdaptiveContextRetriever` enforces strict char budget and `failClosed` security fencing internally.
  - **Recommendation:** Make `AdaptiveContextRetriever` the single bounded injection mechanism (with core pinned identity/critical rules capped explicitly), eliminate double memory/project injection, and feed current turn/session signals into retrieval.

- **BM-AUD-09 — ASCII-Only Tokenization Breaks Hindi/Devanagari Search & Dedup; No Semantic Search on Personal Memories**
  - **Severity:** MEDIUM
  - **Description:** `MemorySearch.searchMemories` (L99) and `MemoryDeduplicator.wordSet` (L35) apply `.replace(/[^a-z0-9\s]/g, " ")`, wiping non-Latin/Devanagari words. Personal memories (`memories.json`) rely strictly on keyword substring overlap (`includes`) + additive metadata score, lacking semantic embeddings despite `EmbeddingEngine` existing in `backend/knowledge/`.
  - **Evidence:** `backend/memory/MemorySearch.ts` L56–162; `backend/memory/MemoryDeduplicator.ts` L31–39; `backend/knowledge/EmbeddingEngine.ts` L33–95.
  - **Impact:** Multilingual (Hindi/Devanagari) searches and dedup checks silently degrade; paraphrased memories (e.g., `"uses TypeScript"` vs `"codes in TS"`) fail keyword lookup and exact/similar dedup (`jaccardSimilarity` near 0).
  - **Existing Mitigation:** Phase 4 `EmbeddingEngine` + `VectorStore` already implement online Gemini embeddings + offline lexical projection for documents.
  - **Recommendation:** Upgrade tokenization to Unicode letter/number regex (`\p{L}\p{N}`) and integrate `EmbeddingEngine` via a rebuildable memory vector index in Phase 12.

- **BM-AUD-10 — Unsanitized Memory Interpolation in Consolidation Prompt & Static Master Encryption Key Fallback**
  - **Severity:** MEDIUM
  - **Description:** `server_memory.ts` L164 formats existing memory texts directly into Gemini extraction prompts without untrusted-data fencing. Separately, `DataProtectionService.ts` L25–28 falls back to a static hardcoded literal when `MYRAA_MASTER_KEY` and `MYRAA_SECURITY_SECRET` are unset.
  - **Evidence:** `backend/server_memory.ts` L164; `backend/security/DataProtectionService.ts` L25–30.
  - **Impact:** Stored untrusted text could influence subsequent extraction transactions (mitigated partially by Gate injection scan on output), and at-rest `secure_secrets.enc` in unconfigured dev/standalone environments uses a known static fallback key.
  - **Existing Mitigation:** `GoverningMemoryGate._screenMemoryContent` scans proposed memory outputs; `getPersistentServerSecret()` generates random per-install secret in `remote_secret.key`.
  - **Recommendation:** Fence `currentMemories` and `dialogueHistory` inside extraction prompts as untrusted data and derive fallback local encryption keys via `getPersistentServerSecret()` / OS keystore when env vars are unset.

- **BM-AUD-11 — Frontend Schema Drift & Hardcoded Mock Provenance Display**
  - **Severity:** MEDIUM
  - **Description:** `frontend/lib/memoryTypes.ts` lacks `EnhancedMemory` metadata fields, and `MemoryDashboard.getProvenance()` maps `category` to hardcoded static provenance strings (`"98% • High Grounding"`, `"Inferred • Medium Confidence"`) rather than rendering backend metadata.
  - **Evidence:** `frontend/lib/memoryTypes.ts` L1–35; `frontend/components/MemoryDashboard.tsx` L238–284.
  - **Impact:** Users see misleading fabricated confidence/provenance labels in the Memory UI and cannot inspect `status` (`needs_revalidation`), `expiresAt`, `source`, or `version`.
  - **Existing Mitigation:** Backend preserves accurate fields on `EnhancedMemory` inside `memories.json`.
  - **Recommendation:** Extend frontend shared memory types cleanly to align with `EnhancedMemory` and display verified backend `source`, `confidence`, `status`, `updatedAt`, and `expiresAt`.

- **BM-AUD-12 — Low-Entropy `Math.random()` Memory IDs & `minConfidence` Lookup Typo**
  - **Severity:** LOW
  - **Description:** `MemoryStore.newId()` uses `Math.random().toString(36).substring(2, 11)`; `MemorySearch.ts` L103 indexes `MIN_IMPORTANCE_RANK[minConfidence]` instead of `CONFIDENCE_SCORE[minConfidence]`.
  - **Evidence:** `backend/memory/MemoryStore.ts` L206–208; `backend/memory/MemorySearch.ts` L103.
  - **Impact:** Minor collision risk over large memory stores and maintenance trap if `Confidence` and `Importance` weights diverge.
  - **Existing Mitigation:** `IMPORTANCE_SCORE` and `CONFIDENCE_SCORE` currently share `{1, 2, 3}` values.
  - **Recommendation:** Switch `newId()` to `crypto.randomUUID()` and fix `CONFIDENCE_SCORE` lookup in future Phase 12 work.

- **BM-AUD-13 — RAM-Only Pending Queues/Deduplication State & Stale Test Assertions (`phase11_5`, `phase11_6`, `phase18`)**
  - **Severity:** INFORMATIONAL
  - **Description:** `GoverningMemoryGate._requests`, `SharedMemoryManager._processedMutations`, and `SharedAccountMemoryManager` stores live in RAM only; 11 test assertions in `phase11_5_desktop_agent_acceptance`, `phase11_6_runtime_observability`, and `phase18_adaptive_personal_brain` reflect older auth/prompt expectations prior to recent security fixes (`FIX-01`, `FIX-06`, `FIX-13`, `MYRAA` branding).
  - **Evidence:** `backend/companion/GoverningMemoryGate.ts` L59; `backend/memory/SharedMemoryManager.ts` L335; `tests/integration/phase11_5*`, `phase11_6*`, `phase18*` execution log (`519/530` pass).
  - **Impact:** Pending approvals and offline sync idempotency keys reset across server restarts; CI runs fail unless updated auth headers/test assertions are aligned in an authorized fix pass.
  - **Existing Mitigation:** Core security (`FIX-01`..`FIX-15`, `stage8`, `stage10`, `phase24`, `phase26`) and `live_voice_acceptance_phase11_4` tests pass completely.
  - **Recommendation:** Persist bounded pending proposals or notify clients cleanly on restart; reconcile stale integration tests with existing auth hardening outside Phase 12 memory changes (after user review).

---

## Section 15 — Recommended Phase 12.2–12.10 Architecture

To avoid duplicating existing Phase 4 (`EmbeddingEngine`), Phase 18 (`backend/brain/`), Phase 24 (`backend/knowledge/KnowledgeGraph*`), and Stage 10 (`GoverningMemoryGate`, `AdaptiveContextRetriever`) modules, the roadmap below sequences remediation first, then convergence:

1. **Phase 12.2 — Governance, Auth & Broadcast Hardening (Prerequisite Stability Gate):**
   - Stop autonomous self-approval in `server_memory.ts` (emit true `pending_approval` candidates); fix `HttpGateway` Admin step-up verification & HTTP status semantics; apply `filterMemoriesForWsBroadcast` + `OutputDataFirewall` to `ConversationManager.emitConnectedReadyOnce`; secure unauthenticated `/api/knowledge/*`, `/api/intelligence/*`, `/api/conversation/*`, `/api/multiagent/*` routes; fence extraction prompts; persist `MemoryExtractor` dedup/conflict updates via governance.
2. **Phase 12.3 — Structured Knowledge Architecture & Unified Schema:**
   - Extend `EnhancedMemory` (backward-compatible defaults on load) with `tags[]`, `scope` (`global|project|session|device`), `projectId?`, numeric `confidenceScore` (`0.0–1.0`), `verificationStatus`, `supersededById?`, `relatedMemoryIds[]`, and structured `attributes?` / `entityRefs[]`; align `frontend/lib/memoryTypes.ts`.
   - Connect canonical `memories.json` and `CognitiveLearningCoordinator` cleanly rather than routing `CognitiveMemoryStore.saveMemory` into unconsumed preference rows.
3. **Phase 12.4 — Memory Quality, Freshness & Contradiction Lifecycle:**
   - Fix `MemorySearch` `CONFIDENCE_SCORE` typo and `MemoryStore.newId()`; enforce semantic/key contradiction detection (`INFERENCE != FACT`) before proposal creation; surface contradictions cleanly for human resolution rather than injecting conflicting statements side by side.
   - Persist pending governance proposals (`MAX_PENDING_PROPOSALS = 500`) across restarts optionally inside an authenticated/integrity-checked local file, or expose deterministic expiry/reconciliation.
4. **Phase 12.5 — Semantic Search Reuse (`EmbeddingEngine` + Sidecar Index):**
   - Reuse `backend/knowledge/EmbeddingEngine.ts` (no new vector DB or dependencies) with Unicode-safe tokenization (`\p{L}\p{N}`) for `MemorySearch` and `MemoryDeduplicator`; build a lazily repairable derived vector cache (`DATA_DIR/memory_vectors.json` keyed by `memoryId + sha256(text)`) enabling hybrid semantic + lexical + metadata + recency memory ranking.
5. **Phase 12.6 — Consolidation & Lifecycle Maintenance:**
   - Convert periodic/turn-end consolidation into governed batch proposals (dedup merge, stale archival/revalidation, summary consolidation) validated through `GoverningMemoryGate`, plus cache invalidation on commit.
6. **Phase 12.7 — Context Retrieval & Live Brain Unification:**
   - Eliminate duplicate memory & project injection in `ContextManager.buildCompleteSystemInstructions`: make `AdaptiveContextRetriever` the single bounded assembler with explicit pinned-identity budget, inject live session context (`SessionContextManager`) + last user turn text as retrieval `query`, and connect `KnowledgeGraphContextBridge` subgraph selection into live session context when relevant.
7. **Phase 12.8 — Knowledge Relationships Integration (`Personal Knowledge Graph`):**
   - Wire `KnowledgeGraphMemoryBridge` to canonical `MemoryManager` events (post-approval only!) so approved `memories.json` facts, project links, decisions, and tools synchronize into `KnowledgeGraphCoordinator`; enforce consistent `OutputDataFirewall` DLP + authorization across graph queries and graph persistence.
8. **Phase 12.9 — Governance & Approval UI + Cross-Surface Sync:**
   - Add human-in-the-loop Proposal/Conflict/Provenance UI in `MemoryDashboard.tsx` (wired to `/api/companion/memory/requests`, `approve`, `reject`, with real backend confidence/source/status fields); propagate proposal notifications/sync safely to Android Companion (`MyraaApiClient`/`SharedMemoryAdapter`).
9. **Phase 12.10 — Benchmarking, Observability & End-to-End Acceptance:**
   - Add structured observability counters/histograms in `RuntimeObservability.ts` (retrieval latency, semantic vs fallback mode, proposal accept/reject rates, dedup/conflict rates, budget utilization) and build multilingual (English/Hinglish/Hindi) retrieval quality + governance + regression benchmarks without altering any `LIVE_TOOLS` or security invariants.

---

## Section 16 — File-Level Implementation Planning (Planning Only — Not Executed)

*(No files created or modified during Phase 12.1; listing existing paths for future approved Phase 12.2+ planning)*

- **Backend:**
  - `backend/server_memory.ts` (remove self-approval, fence extraction prompt)
  - `backend/server.ts` (companion memory proposal WS events / route hardening)
  - `backend/gateway/HttpGateway.ts` (step-up enforcement on `/api/memories*`, auth middleware on `/api/knowledge/*`, `/api/intelligence/*`, `/api/conversation/*`, `/api/multiagent/*`)
  - `backend/conversation/ConversationManager.ts` (apply `filterMemoriesForWsBroadcast` on connect, feed live transcript into `SessionContextManager`/`CognitiveLearningCoordinator`)
  - `backend/ai/GeminiSessionFactory.ts` (invalidate instruction cache on memory commit, pass active session/query context cleanly, avoid stale static retrieval)
  - `backend/projects/ContextManager.ts` (remove duplicate unbounded memory/project injection, unify on bounded `AdaptiveContextRetriever` + KG bridge)
  - `backend/memory/` (`MemoryTypes.ts`, `MemoryStore.ts`, `MemoryManager.ts`, `MemoryExtractor.ts`, `MemorySearch.ts`, `MemoryDeduplicator.ts`, `ApprovedMemoryPersistenceAdapter.ts`, `SharedMemoryManager.ts`)
  - `backend/companion/` (`AdaptiveContextRetriever.ts`, `GoverningMemoryGate.ts`, `SessionContextManager.ts`)
  - `backend/brain/` (`CognitiveMemoryStore.ts`, `CognitiveLearningCoordinator.ts`)
  - `backend/knowledge/` (`VectorStore.ts`, `KnowledgeManager.ts`, `KnowledgeGraphCoordinator.ts`, `KnowledgeGraphMemoryBridge.ts`, `KnowledgeGraphStore.ts`)
  - `backend/security/DataProtectionService.ts` (replace hardcoded fallback encryption secret)
  - `backend/diagnostics/RuntimeObservability.ts` (memory/search/proposal metrics)
- **Frontend:**
  - `frontend/lib/memoryTypes.ts` (align contract with `EnhancedMemory` + `PublicMemoryWriteRequest`)
  - `frontend/App.tsx` (fix `202 pending_approval` handling, add pending proposal fetch/WS updates)
  - `frontend/components/MemoryDashboard.tsx` (replace mock `getProvenance()`, add proposal review/conflict/revalidation tabs)
  - `frontend/lib/audio.ts` (handle memory proposal WS notifications if emitted)
- **Shared Types / Contracts & Storage:**
  - `backend/memory/MemoryTypes.ts`, `backend/companion/GoverningMemoryTypes.ts`, `frontend/lib/memoryTypes.ts`, `DATA_DIR/memories.json` (backward-compatible schema defaults via `migrateRecord`), derived `DATA_DIR/memory_vectors.json`.
- **Android (`android/app/src/main/java/com/myraa/companion/`):**
  - `capabilities/SharedMemoryModels.kt`, `capabilities/SharedMemoryAdapter.kt`, `networking/MyraaApiClient.kt`, `networking/MyraaWebSocketClient.kt` (metadata parity & proposal/conflict sync if needed).
- **Desktop Agent & Python:**
  - `desktop_agent/` (`main.py`, `registry.py`): **No Memory/Brain changes anticipated** (unless test harness expectations are reconciled separately).
- **Tests (`tests/`):**
  - `tests/unit/memory.test.ts`, `tests/unit/adaptive_context_retriever.test.ts`, `tests/unit/knowledge.test.ts`, `tests/unit/shared_memory.test.ts`, `tests/unit/stage10_1_10_2_security_remediation.test.ts`, `tests/integration/phase18_adaptive_personal_brain.test.ts`, `tests/integration/phase24_personal_knowledge_graph.test.ts`, plus new Phase 12 unit/integration/security/multilingual benchmark suites.
- **Documentation (`docs/`):**
  - Phase 12 architecture/design specs and acceptance reports under `docs/reports/phase12/`.

---

## Section 17 — Acceptance Criteria (For Future Approved Implementation Phases)

1. **Zero Self-Authorization:** Every AI-extracted or tool-proposed memory write (`server_memory.ts`, `ToolOrchestrator`, `CognitiveMemoryStore`) MUST remain `pending_approval` until approved with valid human `oneTimeToken`, RBAC, and verified `isStepUpAuthenticated` (for sensitive categories). Zero production paths may pass hardcoded `isStepUpAuthenticated: true`.
2. **Zero Unfiltered Broadcasts or Unauthenticated Routes:** Initial `memory_sync` (`ConversationManager`) and all `/api/knowledge/*`, `/api/intelligence/*`, `/api/conversation/*`, `/api/multiagent/*` routes MUST enforce authenticated identity/RBAC + `filterMemoriesForWsBroadcast` + `OutputDataFirewall` DLP.
3. **Deduplication & Conflict Persistence:** 100% of dedup merges and `needs_revalidation` conflict markers generated during extraction MUST persist cleanly through `ApprovedMemoryPersistenceAdapter` and invalidate system-instruction caches.
4. **Bounded Single-Pass Context Injection:** `ContextManager.buildCompleteSystemInstructions` MUST eliminate double memory & double project injection and strictly honor `contextCharBudget` (verified via token/char budget assertions).
5. **Multilingual & Semantic Recall Benchmark:** Semantic + Unicode lexical retrieval (`English`, `Hinglish`, `Hindi Devanagari`) MUST achieve deterministic top-k recall improvement on paraphrase/Devanagari benchmarks with graceful offline fallback and zero external vector-DB dependencies.
6. **Knowledge Graph Live Synchronization:** Approved memory commits MUST synchronize entities/relationships cleanly into `KnowledgeGraphCoordinator` while preserving `INFERENCE (<0.50) != FACT`, bounded traversal, and non-destructive supersession.
7. **Frontend Approval Parity:** Users MUST be able to inspect, approve, reject, and review provenance/confidence/conflicts of pending memory proposals inside `MemoryDashboard` with zero fabricated UI confidence strings.
8. **Invariant & Suite Preservation:** `LIVE_TOOLS` remains **129 unique declarations**; `SecurityPolicyEngine -> SecurityRiskEngine -> ToolExecutionFirewall -> Confirmation -> OutputDataFirewall -> AuditLogger` remains intact; Emergency Stop and `LOCKDOWN_ALLOWLIST` remain fail-closed; `tsc --noEmit` and all regression suites pass.

---

## Section 18 — Invariant Verification

| Invariant | Verified Status | Method & Source Evidence |
| :--- | :---: | :--- |
| **`LIVE_TOOLS` Count & Uniqueness (`129`)** | **VERIFIED (`129 / 129`)** | Parsed `export const LIVE_TOOLS` block (`backend/ai/GeminiSessionFactory.ts` L91–2439): `129` top-level declarations (`INDENT=8`), `129` unique names, `0` duplicates. Also passed `stage5`, `stage8`, `live_voice_acceptance_phase11_4` invariant checks. |
| **Security Pipeline Preserved** | **VERIFIED** | `ToolOrchestrator.ts` + `SecurityPolicyEngine.ts` L671–775 + `SecurityRiskEngine.ts` + `ToolExecutionFirewall.ts` + `OutputDataFirewall.ts` + `SecurityAuditLogger.ts` + Phase 26 `SecuritySeparationCoordinator.ts` (`56/56` tests pass). |
| **Emergency Stop Absolute Precedence** | **VERIFIED** | Checked first in `ToolOrchestrator.dispatch` (`L311`), `CapabilityRegistry` (`L711`), `GoverningMemoryGate._assertSystemActive`, `CognitiveMemoryStore`, `KnowledgeGraphCoordinator`, `CompanionCoordinator`. Verified in Phase 19, 22, 24, 26 & Stage 8 suites. |
| **Security Lockdown & `LOCKDOWN_ALLOWLIST`** | **VERIFIED** | `SecurityPolicyEngine.ts` L74–77 & L680–716 contains exact `Set(["triggerEmergencyStop", "getEmergencyStopStatus", "resetEmergencyStop"])`; enforced across `CapabilityRegistry.ts` L728, `RemoteBridge.ts` L1259, `SecurityAuthority.ts` L124. |
| **Admin Ops Excluded from `LIVE_TOOLS`** | **VERIFIED** | Verified via regex extraction over `LIVE_TOOLS` (`L91–2439`): `triggerEmergencyStop` IS declared (`L1817`); `getEmergencyStopStatus` and `resetEmergencyStop` are **absent** from `LIVE_TOOLS`. |
| **Memory Governance (Tiers 1–4)** | **MIXED / GAP FLAGGED** | Tier 2–4 cryptographic proof (`GovernanceProof` + `AsyncLocalStorage`) is verified intact (`stage10_1_10_2_security_remediation.test.ts` `19/19` pass). However, Tier 1–2 human-approval policy is **bypassed in practice** by `server_memory.ts` L313–395 and Admin auto-approve in `HttpGateway.ts` (reported as `BM-AUD-01`, `BM-AUD-05`). |
| **RBAC, Auth, DLP, SSRF, Audit Logging** | **MIXED / GAPS FLAGGED** | Cryptographic auth, SSRF guards, DLP (`OutputDataFirewall`, `isDlpClean`), and `SecurityAuditLogger` are intact and verified (`stage8` `18/18` pass), except specific unauthenticated Knowledge/Intelligence/MultiAgent routes (`BM-AUD-02`), unfiltered initial `memory_sync` (`BM-AUD-03`), and static fallback key (`BM-AUD-10`). |
| **Phase 11 Non-Regression** | **VERIFIED (No Code Regression Found)** | `tests/unit/live_voice_acceptance_phase11_4.test.ts` passed **`32/32`**. Pre-existing failures in `phase11_5` (`4/11`) and `phase11_6` (`25/28`) stem solely from HTTP `401` rejections introduced by pre-existing `FIX-01`/`FIX-06`/`FIX-13` loopback/diagnostics auth hardening (not modified during this audit). |

---

## Section 19 — Audit Conclusion

**Classification: CONDITIONAL PASS**

**Rationale:**  
MYRAA already possesses strong foundational primitives across cryptography-bound persistence (`GoverningMemoryGate` + `ApprovedMemoryPersistenceAdapter` + `MemoryPersistenceContext`), security separation (`SecuritySeparationCoordinator`), vector document indexing (`EmbeddingEngine` + `VectorStore`), adaptive context sanitization (`AdaptiveContextRetriever`), and relational graph modeling (`KnowledgeGraphCoordinator`), while preserving all core tool (`129 LIVE_TOOLS`) and emergency/lockdown invariants (`tsc --noEmit` exits `0`; `519/530` targeted tests pass across core memory/knowledge/KG/security/voice suites).  

The audit is **CONDITIONAL** (not an unconditional PASS) because before evolving Phase 12 features on top of this stack, Phase 12.2 must close the **CRITICAL** background self-approval bypass (`server_memory.ts`), **HIGH** route authentication & unfiltered WS `memory_sync` exposures (`HttpGateway.ts`, `ConversationManager.ts`), discarded extraction dedup/conflict persistence (`MemoryExtractor.ts`), Admin step-up bypass + `202` contract mismatch (`HttpGateway.ts`), absent frontend proposal-approval UI, and fragmented/duplicated context assembly.

---

## Section 20 — Next Step

**Phase 12.1 is strictly an audit-only assessment.**  
No production code refactoring, schema changes, feature additions, or bug fixes — including fixes for findings `BM-AUD-01` through `BM-AUD-13` — may begin until this audit report (`docs/reports/phase12/phase12_1_brain_memory_audit.md`) has been reviewed and **Phase 12.2 (or explicit remediation/design work)** is explicitly approved by the project owner.
