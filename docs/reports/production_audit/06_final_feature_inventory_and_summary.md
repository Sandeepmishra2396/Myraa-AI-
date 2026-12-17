# MYRAA — Complete Feature Inventory, Reality Check & Final Audit Summary

**Audit Date:** 2026-12-14  
**Version:** `1.0.0` (`myraa`, Mishtron Labs)  
**Audit Mode:** Strictly Read-Only (No production code modified)

---

## PART 2 & PART 3 — Complete Feature Inventory & Individual Feature Documentation

Each discovered feature below includes all **18 mandatory attributes**: (1) Feature Name, (2) Category & Subsystem, (3) Actual Purpose, (4) What MYRAA Can Do, (5) How User Accesses It, (6) Exact UI Navigation/Entry Point, (7) Required Input & Expected Output, (8) Backend Service/Class, (9) Related API Endpoint & Method, (10) Related Agents/Coordinators, (11) Tools Used, (12) Exact Unique Tool Count, (13) Tool Permissions & Restrictions, (14) Data Storage & Persistence, (15) Auth/Approval Requirements, (16) Failure Scenarios & Limitations, (17) Existing Tests & Verification Evidence, (18) Manual Verification Procedure.

---

### Category A — Core Application & Workspace

#### A1. Application Dashboard, Navigation & Theme (`HOME`)
1. **Feature Name:** Application Dashboard, Sidebar Navigation & Theme Mode
2. **Category / Subsystem:** Core Application & Workspace (`frontend/App.tsx`, `SidebarPanels.tsx`, `MyraaCoreVisualizer.tsx`, `AvatarRenderer.tsx`)
3. **Purpose (Simple Language):** Main control center where the user talks to MYRAA, sees live status, switches dark/light theme, and opens every workspace panel.
4. **Capabilities:** Live animated video avatar (`idle`/`thinking`/`speaking`), status pills (`MYRAA CORE`, Runtime Diagnostics, `Protected` security popover), sidebar navigation across 9 workspaces, theme persistence.
5. **User Access:** Opens automatically after passing the API Key Gate on Desktop (`MYRAA.exe`) or Browser (`http://127.0.0.1:3000`).
6. **Exact UI Navigation:** Top bar (`toggle-navigation-btn`, `core-status-btn`, `runtime-status-pill`, `security-center-btn`, `toggle-live-context-btn`, `toggle-theme-mode-btn`), Left Sidebar (`HOME`, `CHAT`, `MEMORY`, `PROJECTS`, `RESEARCH`, `VISION`, `AGENTS`, `PLANS & DAG`, `CONTROL`, `CONFIG`).
7. **Input / Output:** Clicks/toggles → renders workspace drawers, live captions, status popovers; persists theme in `localStorage` (`myraa_theme_mode`).
8. **Backend Service:** `HttpGateway.ts` (`/api/health`, `/api/config`), `RuntimeObservability.ts` (`/api/diagnostics/*`).
9. **API Endpoints:** `GET /health`, `GET /api/health`, `GET /api/config`, `GET /api/agent-health`.
10. **Agents/Coordinators:** None directly (UI shell).
11. **Tools Used:** `changeBackground` (when AI shifts glow color).
12. **Unique Tool Count:** **1** (`changeBackground`).
13. **Permissions / Restrictions:** `changeBackground` is `LOW` risk, UI-only; blocked during Emergency Stop / `LOCKDOWN`.
14. **Persistence:** `localStorage` (`myraa_theme_mode`, `myraa.settings.v2`).
15. **Auth / Approval:** `ApiKeyGate` checks `GET /api/config`; no approval needed for UI navigation.
16. **Limitations:** `App.tsx:2577` hardcodes `avatarMode="video"`, leaving the built 3D VRM avatar (`Avatar3DRenderer.tsx` + `myraa.vrm`/`myraa2.vrm`) unreachable in UI. `HolographicProjector.tsx` is unused (replaced by `BrowserAgent.tsx`).
17. **Tests:** `tests/integration/frontend_asset_serving.test.ts`, `tests/unit/avatar_state_transitions.test.ts`, `tests/e2e/phase13a_win6_local_desktop_app.test.ts` (all passed in Vitest).
18. **Manual Check:** See `CORE-001`, `CORE-003`, `CORE-004` in `03_manual_verification_checklist.md`.

#### A2. Chat Drawer, Conversation Tracking & File Attachments (`CHAT`)
1. **Feature Name:** Slide-Over Chat, File Attachments & Conversation Context Tracking
2. **Category / Subsystem:** Core Application & Workspace (`frontend/components/ChatInterface.tsx`, `backend/conversation/*`)
3. **Purpose:** Lets users type prompts, attach files, copy transcripts, and replay responses aloud alongside voice conversation.
4. **Capabilities:** Text messaging over WS, drag-and-drop file attachments, 4 quick prompts, transcript export/copy, entity & follow-up resolution (`ConversationManager`, `NaturalConversationEngine`, `ConversationEntityTracker`, `FollowUpIntentResolver`).
5. **User Access:** Click **`CHAT`** in sidebar or **`Chat`** in bottom dock.
6. **Exact UI Navigation:** Sidebar → **`CHAT`** / Dock → **`Chat`**; header mute/copy/clear/close buttons; per-message Speak Aloud/Copy/Like.
7. **Input / Output:** Text prompt or dropped file → WS `{ type: "text", text }` / `{ type: "video" }` → streamed text captions & audio replies.
8. **Backend Service:** `ConversationManager`, `ConversationContextCoordinator`, `NaturalConversationEngine`, `BargeInController`.
9. **API Endpoints:** WS `/live`, WS `/remote-live`; `GET/POST /api/conversation/*` (6 routes), `POST /api/voice/prosody`.
10. **Agents/Coordinators:** `ConversationManager`, `NaturalConversationEngine`.
11. **Tools Used:** Any of the 128 AI-callable `LIVE_TOOLS` triggered by Gemini during conversation.
12. **Unique Tool Count:** **0** dedicated Chat-only tools (delegates to Gemini session).
13. **Permissions / Restrictions:** `/live` requires strict loopback + allowed Origin; `/remote-live` requires paired token.
14. **Persistence:** Reconnect snapshots in `data/remote_session_snapshots.json`; chat transcript in component state.
15. **Auth / Approval:** Loopback session or paired token; `confirm_tool_action` modal for confirmable actions.
16. **Limitations:** `ConversationManager` enforces exact `4096`-byte PCM frames on audio, dropping Android `640`-byte frames.
17. **Tests:** `tests/integration/phase20_natural_conversation_engine.test.ts`, `tests/integration/conversational_greeting_guard.test.ts` (passed in Vitest).
18. **Manual Check:** `AI-002`, `AI-003`.

#### A3. Document Processing & RAG Ingestion
1. **Feature Name:** Workspace Document Parsing & Ingestion (`PdfExtractor`, `Chunker`, `DocumentUnderstanding`)
2. **Category / Subsystem:** Core Application & Workspace (`backend/knowledge/`, `backend/multimodal/`)
3. **Purpose:** Safely reads PDFs, Markdown, code, and specification docs into structured sections or governed memory proposals.
4. **Capabilities:** Pure-Node PDF text extraction, 600-char chunking (100 overlap, max 200 chunks), 25MB/5MB zip-bomb protection, prompt-injection fencing.
5. **User Access:** Via `MEMORY -> Learn & Ingest -> Document Ingest`, `RESEARCH`, `STUDY`, or voice (`extractDocumentContent`, `ingestKnowledge`).
6. **Exact UI Navigation:** Sidebar → **`MEMORY`** → **`Learn & Ingest`** → **`Document Ingest`** (`Upload File`, `Local File Path`, `URL Fetch`).
7. **Input / Output:** File upload, workspace path, or public URL → extracted sections or `HTTP 202 pending_approval` memory candidates.
8. **Backend Service:** `DocumentLearningBridge`, `DocumentUnderstanding`, `PdfExtractor`, `Chunker`, `ContentExtractor`.
9. **API Endpoints:** `POST /api/knowledge/learn/document`, `POST /api/knowledge/learn/file`, `POST /api/knowledge/learn/url`, `POST /api/knowledge/ingest/file`, `POST /api/knowledge/ingest/url`, `POST /api/multimodal/document`.
10. **Agents/Coordinators:** `KnowledgeManager`, `GoverningMemoryGate`.
11. **Tools Used:** `extractDocumentContent`, `ingestKnowledge`, `loadStudyDocument`.
12. **Unique Tool Count:** **3**.
13. **Permissions / Restrictions:** Workspace boundary (`assertWithinWorkspace`), SSRF guard on URLs, DLP & prompt-injection fencing.
14. **Persistence:** Candidate proposals in `data/memory_approval_queue.enc`; vector chunks in `data/knowledge_vectors.json`.
15. **Auth / Approval:** Operator auth + human approval required before persisting into `memories.json`.
16. **Limitations:** Image-only scanned PDFs without embedded text require OCR/screen vision.
17. **Tests:** `tests/unit/phase14_6_document_learning_bridge.test.ts`, `tests/integration/phase14_6_document_ingestion_integration.test.ts` (passed).
18. **Manual Check:** `MEM-005`.

#### A4. User Preferences, Settings & Session Lifecycle (`CONFIG`)
1. **Feature Name:** Settings Panel, Personality Studio & Startup/Shutdown Lifecycle
2. **Category / Subsystem:** Core Application & Workspace (`SettingsPanel.tsx`, `PersonalityStudio.tsx`, `settingsStore.ts`, `server.ts`, `electron/main.cjs`)
3. **Purpose:** Configures startup behavior, Gemini API key, remote pairing, voice language, personality mode, desktop passcode, and clean lifecycle.
4. **Capabilities:** 7-tab settings (`GENERAL`, `PERSONALITY`, `VOICE`, `SYSTEM`, `SECURITY`, `MEMORY`, `ABOUT`), encrypted `desktopPasscode` persistence, persona validation with invisible-Unicode & boundary-abuse filters, graceful `SIGINT`/`SIGTERM` shutdown.
5. **User Access:** Sidebar → **`CONFIG`** (or any section button).
6. **Exact UI Navigation:** Sidebar → **`CONFIG`** → tabs `GENERAL`..`ABOUT`.
7. **Input / Output:** Toggles, API key, persona sliders, passcode → persisted JSON + live Gemini session rotation on persona change.
8. **Backend Service:** `HttpGateway.ts`, `companionPersonaStore`, `personalityEngine`, `IdentityAuthManager`, `server.ts`.
9. **API Endpoints:** `GET/POST /api/settings`, `GET /api/config`, `POST/DELETE /api/config/apikey`, `GET/PUT /api/companion/persona`, `POST /api/security/session`, `POST /api/security/refresh`, `POST /api/auth/logout`.
10. **Agents/Coordinators:** `PersonalityEngine`, `CompanionCoordinator`.
11. **Tools Used:** `getAutoStartStatus`, `enableAutoStart`, `disableAutoStart`.
12. **Unique Tool Count:** **3**.
13. **Permissions / Restrictions:** `PUT /api/companion/persona` requires localhost + operator auth + non-read-only role; `enableAutoStart`/`disableAutoStart` are `CRITICAL`.
14. **Persistence:** `data/settings.json`, `data/companion_persona.json`, `data/secrets.json`, `localStorage` (`myraa.settings.v2`).
15. **Auth / Approval:** Operator token + CSRF check on cookie mutations; `API key` HTTP mutation blocked in `NODE_ENV=production`.
16. **Limitations:** 4 toggles in `SECURITY` and `MEMORY` tabs are static (`onChange={() => {}}`). `tools_startup.py` registers dev `start-myraa-silent.bat` instead of packaged `MYRAA.exe`.
17. **Tests:** `tests/fix/fix02_settings_security.test.ts`, `tests/fix/fix12_session_lifecycle_security.test.ts`, `tests/unit/personality_studio_phase6.test.ts` (passed).
18. **Manual Check:** `CORE-002`, `CORE-006`, `VOICE-001`.

---

### Category B — AI & Model Intelligence

#### B1. Gemini Live Multimodal Streaming & Model Configuration
1. **Feature Name:** Gemini Live Audio/Video/Tool Session & Multi-Model Routing
2. **Category / Subsystem:** AI & Model Intelligence (`backend/ai/GeminiSessionFactory.ts`, `PromptKnowledgeExtractor.ts`, `OcrEngine.ts`, `VoiceSynthesizer.ts`, `TaskPlanner.ts`, `EmbeddingEngine.ts`)
3. **Purpose:** Connects MYRAA to Google Gemini models for real-time voice/vision conversation, structured task planning, memory extraction, OCR, TTS, and semantic embeddings.
4. **Capabilities:** Live duplex `gemini-3.1-flash-live-preview` (129 `LIVE_TOOLS`, VAD `EndSensitivity.END_SENSITIVITY_HIGH`, `300ms` silence), `gemini-3.5-flash-lite` (memory extraction & Vision OCR), `gemini-2.0-flash` (TTS fallback to procedural PCM), `gemini-2.5-flash` (dynamic planner), `gemini-embedding-001` (256-dim embeddings with deterministic FNV-1a offline fallback).
5. **User Access:** Click **`Talk to MYRAA...`** or send prompt in `CHAT` / bottom input bar.
6. **Exact UI Navigation:** `HOME` dock → **`Talk to MYRAA...`** or **`"Type a prompt for MYRAA..."`**.
7. **Input / Output:** 16kHz PCM audio + JPEG frames + text → 24kHz PCM audio + transcriptions + tool calls.
8. **Backend Service:** `GeminiSessionFactory`, `ConversationManager`, `ContextManager`.
9. **API Endpoints:** WS `/live`, `/remote-live`; `GET /api/config`, `POST /api/config/apikey`.
10. **Agents/Coordinators:** `ConversationManager`, `ToolOrchestrator`.
11. **Tools Used:** All **128** AI-callable `LIVE_TOOLS` (out of 129 declared).
12. **Unique Tool Count:** **128** active (`129` declared including `confirmCheckpoint`).
13. **Permissions / Restrictions:** Ephemeral `auth_tokens/` support (`v1alpha`), `sanitizeGeminiErrorReason` key redaction, `thinkingConfig` conditional on `extended-thinking`.
14. **Persistence:** Prewarmed system instruction cache in RAM; session snapshots in `data/remote_session_snapshots.json`.
15. **Auth / Approval:** `GEMINI_API_KEY` required; localhost-only key management in dev.
16. **Limitations:**
   - **Model Fallback:** Live Gemini API has session-rotation & retry backoff (`3` attempts, `500ms..4000ms`), **not** automatic multi-provider LLM fallback (only `EmbeddingEngine` has offline lexical fallback and `VoiceSynthesizer` has procedural PCM fallback).
   - **Token Usage & Cost Telemetry:** **NOT PRESENT** (`usageMetadata` / token counting / cost metrics are absent; Control Plane marks unavailable tokens `UNVERIFIED`).
   - **Hardcoded Name Bug:** `BASE_INSTRUCTIONS` still contains `"Sandeep"`, failing `personality_engine_phase1.test.ts:106`.
17. **Tests:** `tests/unit/gemini_live_auth_regression.test.ts`, `tests/unit/live_voice_acceptance_phase11_4.test.ts` (passed offline); `tests/external/*` **UNVERIFIED** without live cloud run.
18. **Manual Check:** `AI-001`, `AI-002`, `AI-003`, `AI-004`.

---

### Category C — Memory & Knowledge Intelligence

#### C1. Governed Short-Term, Long-Term Memory & Approval Queue
1. **Feature Name:** Governed Memory Lifecycle (`GoverningMemoryGate`, `ApprovalQueueStore`, `CognitiveLearningCoordinator`, `MemoryVersioning`, `MemoryConsolidationEngine`)
2. **Category / Subsystem:** Memory & Knowledge Intelligence (`backend/memory/`, `backend/brain/`, `frontend/components/MemoryDashboard.tsx`)
3. **Purpose:** Stores user facts, preferences, coding fixes, and research safely—requiring human review before any permanent memory change.
4. **Capabilities:** Short-term RAM learnings (`SessionContextManager`), long-term persistent memories (`memories.json`), encrypted pending queue (`memory_approval_queue.enc`), 10-signal hybrid search + vector index (`MemorySearch` + `MemoryVectorIndex`), duplicate/contradiction detection (`DeduplicationEngine`, `ContradictionResolver`, `MemoryConsolidationEngine`), freshness tracking (`MemoryFreshnessEngine`), 10-snapshot SHA-256 versioning & governed rollback (`MemoryVersioning`).
5. **User Access:** Sidebar → **`MEMORY`** (tabs: `Committed Memories`, `Learn & Ingest`, `Pending Approvals`).
6. **Exact UI Navigation:** `MEMORY` → `Add` (`Propose Memory`), `Learn & Ingest` (`Prompt Learn`, `Document Ingest`, `RAM Temp`, `Verify Retrieval`), `Pending Approvals` (`Approve`, `Reject`, inline edit), card `History` (`Compare`, `Propose Rollback`).
7. **Input / Output:** Explicit fact/preference/document → `HTTP 202 pending_approval` → human confirmation → atomic commit to `memories.json` + vector index + Knowledge Graph.
8. **Backend Service:** `GoverningMemoryGate`, `ApprovalQueueStore`, `ApprovedMemoryPersistenceAdapter`, `MemoryStore`, `MemoryManager`, `CognitiveMemoryStore`.
9. **API Endpoints:** `GET/POST/PATCH/DELETE /api/memories*`, `GET/POST /api/companion/memory/*`, `GET/POST/DELETE /api/brain/*`, `GET /api/remote/memory*`.
10. **Agents/Coordinators:** `CognitiveLearningCoordinator`, `GoverningMemoryGate`.
11. **Tools Used:** `saveCustomMemory`, `ingestKnowledge`, `queryKnowledgeBase`, `checkFreshness`.
12. **Unique Tool Count:** **4**.
13. **Permissions / Restrictions:** AI self-approval forbidden; DLP & prompt-injection rejection (`422`); sensitive categories (`identity`, `credentials`, `behavior`, `command_pattern`) require step-up authentication; owner/project isolation enforced.
14. **Persistence:** `data/memories.json`, `data/memory_approval_queue.enc` (+`.bak`), `data/memory_vectors.json`, `data/memory_lifecycle_history.jsonl`.
15. **Auth / Approval:** Operator session + single-use bound `oneTimeToken` + `GovernanceProof` HMAC.
16. **Limitations:** `cognitive_memories.json` / `command_patterns.json` not populated until explicitly triggered; `MemoryManager` delegates permanent writes strictly through `GoverningMemoryGate`.
17. **Tests:** `tests/unit/memory.test.ts`, `tests/integration/phase12_7_durable_memory_approval_queue.test.ts`, `tests/integration/phase13_10_governance_metadata_sensitive_merge_closure.test.ts` (all passed).
18. **Manual Check:** `MEM-001` through `MEM-006`.

#### C2. Personal Knowledge Graph (`KnowledgeGraphCoordinator`)
1. **Feature Name:** Personal Knowledge Graph, Entity Resolution & Provenance
2. **Category / Subsystem:** Memory & Knowledge Intelligence (`backend/knowledge/KnowledgeGraph*.ts`)
3. **Purpose:** Links projects, people, research claims, sources, decisions, and code fixes into a queryable graph with provenance and temporal confidence.
4. **Capabilities:** Entity & relationship resolution (`KnowledgeEntityResolver`, `KnowledgeRelationshipResolver`), temporal decay (`KnowledgeGraphTemporalEngine`), contradiction tracking (`KnowledgeGraphConflictResolver`), traversal & context selection (`KnowledgeGraphTraversalEngine`, `KnowledgeGraphContextSelector`), coding/research/memory bridges.
5. **User Access:** Synced automatically on approved memories/coding/research; inspected via `AGENTS -> Rollback & Memory`, `RESEARCH`, or Knowledge APIs.
6. **Exact UI Navigation:** `AGENTS -> Rollback & Memory` (`GET /api/coding/knowledge`), `RESEARCH` (`Sources`/`Claims`).
7. **Input / Output:** Approved memory/research/coding record → typed nodes & edges (`SUPPORTED_BY`, `CONTRADICTS`, `FIXED_BY`, `VERIFIED_BY`) + graph query results.
8. **Backend Service:** `KnowledgeGraphCoordinator`, `KnowledgeNodeStore`, `KnowledgeEdgeStore`, `KnowledgeGraphProvenance`.
9. **API Endpoints:** `/api/knowledge/node`, `/api/knowledge/edge`, `/api/knowledge/related/:id`, `/api/knowledge/query`, `/api/knowledge/traverse`, `/api/knowledge/provenance/:id`, `/api/knowledge/stats`, `/api/knowledge/refresh`, `/api/knowledge/reset`.
10. **Agents/Coordinators:** `KnowledgeGraphCoordinator` + 4 bridges (`Memory`, `Research`, `Coding`, `Agent`).
11. **Tools Used:** `queryKnowledgeBase`, `ingestKnowledge`, `checkFreshness`.
12. **Unique Tool Count:** **3** (shared with C1).
13. **Permissions / Restrictions:** Authenticated operator/device access; owner/project isolation; verified evidence required for `FIXED_BY`/`VERIFIED_BY`.
14. **Persistence:** `data/knowledge_graph.json`, `data/knowledge_vectors.json`.
15. **Auth / Approval:** Operator auth on Knowledge Graph mutations; memory sync only after `GoverningMemoryGate` approval.
16. **Limitations:** Graph queries are primarily surfaced indirectly via `ContextManager`, `AGENTS`, and `RESEARCH` rather than a visual graph canvas UI.
17. **Tests:** `tests/integration/phase24_personal_knowledge_graph.test.ts`, `tests/integration/phase13_9_knowledge_graph_sync_integrity_closure.test.ts` (passed).
18. **Manual Check:** `MEM-005`, `RES-002`.

---

### Category D — Research Intelligence

#### D1. Autonomous Epistemic Research & Research Workspace UI (`RESEARCH`)
1. **Feature Name:** Multi-Source Epistemic Research, Freshness Drift & Dossier Workspace
2. **Category / Subsystem:** Research Intelligence (`backend/research/`, `frontend/components/ResearchWorkspace.tsx`)
3. **Purpose:** Searches public web & official docs, cross-checks claims for contradictions, tracks source hashes for drift, and lets the user approve verified findings into memory.
4. **Capabilities:** Depth/scope planning (`quick`/`standard`/`deep`, `official_only`), SSRF-safe HTML extraction (`author`, `publishedAt`, `lastUpdatedAt`, SHA-256 `contentHash`), duplicate/syndication detection, claim classification (`FACT`/`INFERENCE`/`HYPOTHESIS`/`VERIFIED_CONCLUSION`), 40-session disk persistence, `research_freshness_monitor` sweeps, Markdown dossier export.
5. **User Access:** Sidebar → **`RESEARCH`**, or voice (`"React 19 official docs research karo"`).
6. **Exact UI Navigation:** Sidebar → **`RESEARCH`** → Scope dropdown, Filters, **`Start Research`**, 6 tabs (`Overview & Summary`, `Claims`, `Sources`, `Memory Proposals`, `Session History`, `Bookmarks`), **`Check Freshness`**, **`Propose Re-Verification`**, **`Export Dossier`**.
7. **Input / Output:** Query + depth/official filter → claims, reliability-scored sources, contradictions, Markdown dossier, optional `pending_approval` memory proposals.
8. **Backend Service:** `AdvancedResearchCoordinator`, `ResearchQueryPlanner`, `MultiSourceSearchEngine`, `SourceFetcher`, `EpistemicVerifier`, `ResearchMemoryBridge`.
9. **API Endpoints:** `POST /api/research/query`, `POST /api/research/epistemic-query`, `GET /api/research/session`, `GET /api/research/claims`, `GET /api/research/citations`, `POST /api/research/propose-memory`, `POST /api/research/reverify`, `POST /api/research/reset`, `POST /api/research/detect-duplicates`, `POST /api/research/verify-claims`.
10. **Agents/Coordinators:** `ResearcherAgent`, `AdvancedResearchCoordinator`.
11. **Tools Used:** `researchWeb`, `fetchOfficialDocs`, `readUrl`, `checkFreshness`, `ingestKnowledge`, `queryKnowledgeBase`.
12. **Unique Tool Count:** **6**.
13. **Permissions / Restrictions:** Read-only `ResearchSecurityGate` + `safeSsrfFetch`; `requireOfficial` & `allowedDomains` enforced pre-fetch; unverified `research_knowledge` excluded from retrieval.
14. **Persistence:** `data/research_sessions.json` (40-session cap); bookmarks in `localStorage` (`myraa_saved_research`).
15. **Auth / Approval:** Operator auth + `GoverningMemoryGate` human approval before saving research claims to memory.
16. **Limitations:** Live web search depends on DuckDuckGo HTML availability; SPA pages without static HTML metadata require Playwright browser extraction. `SkillProposalManager` & `SelfImprovementEvaluator` (`/api/browser-intelligence/improvements/*`) are RAM-only (`Map`) with `autoExecutionAllowed: false`.
17. **Tests:** `tests/integration/phase15_final_gap_closure.test.ts`, `tests/unit/phase15_2_research_security_hardening.test.ts`, `tests/unit/phase15_3_browser_research_accuracy.test.ts`, `tests/e2e/test_phase15_6_research_workspace_e2e.py` (passed in Phase 15; Vitest suites passed in this audit's `npm test`).
18. **Manual Check:** `RES-001`, `RES-002`, `RES-003`.

---

### Category E — Coding Intelligence

#### E1. Project Scanner, AST Indexer, Code Search & Continuity (`PROJECTS`)
1. **Feature Name:** Workspace Project Scanner, TS/Python AST Indexer, Git & Continuity Tracker
2. **Category / Subsystem:** Coding Intelligence (`backend/projects/`, `frontend/components/ProjectsDashboard.tsx`)
3. **Purpose:** Understands any workspace repository's languages, frameworks, AST symbols, dependency graph, git history, tasks, and architectural decisions.
4. **Capabilities:** Manifest detection, TypeScript Compiler API + Python `ast` indexing, circular dependency detection, bounded code search, git status/commits, project continuity cards & decision confirmation.
5. **User Access:** Sidebar → **`PROJECTS`** or voice (`"current project samjho"`).
6. **Exact UI Navigation:** Sidebar → **`PROJECTS`** → `Projects` (`Analyze Project`, `Set Active`), `Tasks & Milestones` (`New Task`, `Next Status`), `Architecture`, `Git & Activity`.
7. **Input / Output:** Workspace path / search pattern → architecture map, symbol refs, dependency graph, task list.
8. **Backend Service:** `ProjectManager`, `ProjectScanner`, `ProjectDetector`, `ProjectAstIndexer`, `ProjectSearch`, `ProjectGit`, `ProjectContinuityResolver`, `ProjectDecisionStore`.
9. **API Endpoints:** `/api/projects*` (15 endpoints).
10. **Agents/Coordinators:** `CoderAgent`, `TaskPlanner`, `AutonomousCodingEngineer`.
11. **Tools Used:** `analyzeProject`, `getProjectArchitecture`, `searchProjectCode`, `getProjectGitStatus`, `trackProjectTask`.
12. **Unique Tool Count:** **5** (plus FS tools `readFile`, `listFiles`, `searchFiles`).
13. **Permissions / Restrictions:** Workspace containment (`assertWithinWorkspace`); blocks protected paths; decisions require human confirmation (`confirm_decision`).
14. **Persistence:** `data/projects.json`, `data/project_decisions.json`.
15. **Auth / Approval:** Authenticated client; read-only analysis allowed for `read_only`+, mutations require write role.
16. **Limitations:** `ProjectContinuityResolver.getHistoricalTasks` returns `historicalStatus: "unknown"` (`historicalLimitation` disclosed). `ProjectsDashboard.tsx` shows a synthetic mock project if `/api/projects*` fails. `StepExecutor` stubs `trackProjectTask` inside planner steps.
17. **Tests:** `tests/unit/projects.test.ts`, `tests/unit/projects_dashboard.test.ts`, `tests/unit/phase16_3_repository_intelligence.test.ts` (all passed).
18. **Manual Check:** `CODE-001`.

#### E2. Autonomous Coding Engineer, Unified Diff, ChangeSets, Runners & Rollback (`AGENTS`)
1. **Feature Name:** Unified Coding Workspace (`AutonomousCodingEngineer`, `UnifiedDiffEngine`, `ChangeSetManager`, `EngineeringRunner`, `GroundedDocsService`)
2. **Category / Subsystem:** Coding Intelligence (`backend/coding/`, `frontend/components/AgentWorkspace.tsx`)
3. **Purpose:** Plans code fixes, previews unified diffs, requires cryptographic human confirmation before disk writes, runs real test/lint/build tools, performs bounded self-correction, and supports atomic rollback.
4. **Capabilities:** 10-phase coding workflow, multi-file unified diff preview, pre-write SHA-256 snapshots, `shell: false` execution of 7 runners (`tsc`, `vitest`, `jest`, `pytest`, `eslint`, `ruff`, `build`), bounded diagnosis (`MAX_CODING_DIAGNOSIS_RETRIES = 2`), version-aware doc grounding, coding memory/KG sync.
5. **User Access:** Sidebar → **`AGENTS`** (opens `MYRAA CODING WORKSPACE`).
6. **Exact UI Navigation:** `AGENTS` → `Workspace & Plan` (`Analyze & Plan`, `Preview Diff`), `Diff & Approval` (`Approve & Apply` -> `Confirm & Execute Patch`, `Reject`), `Test & Verify` (`Run Verification`, `Self-Correct Diagnose`), `Rollback & Memory` (`Request Verified Rollback` -> `Confirm Rollback`, `Check Docs & Manifest Versions`, `Propose Memory`).
7. **Input / Output:** Goal + file + optional patch/content + runners → diff preview → applied disk edit + runner exit code/diagnostics + optional rollback.
8. **Backend Service:** `AutonomousCodingEngineer`, `UnifiedDiffEngine`, `ChangeSetManager`, `EngineeringRunner`, `EvidenceCollector`, `GroundedDocsService`, `CodingMemoryService`.
9. **API Endpoints:** `/api/coding/*` (15 endpoints: `process`, `preview`, `approval/issue`, `apply`, `reject`, `verify`, `self-correct`, `rollback/request`, `rollback`, `changeset`, `changesets`, `knowledge`, `docs/ground`, `memory/propose`).
10. **Agents/Coordinators:** `CoderAgent`, `CriticAgent`, `ExecutorAgent`, `VerifierAgent`, `SelfCorrectionCoordinator`, `ResearcherAgent`.
11. **Tools Used:** `createPythonFile`, `writeCodeFile`, `createProjectFolder`, `runPythonScript`, `runShellCommand`, `createFile`, `modifyFile`, `readFile` (direct coding tools) + internal `EngineeringRunner`.
12. **Unique Tool Count:** **8** `LIVE_TOOLS` (direct coding/file tools) + `runEngineeringChecks` (internal planner/executor binding).
13. **Permissions / Restrictions:** `POST /api/coding/process` redacts `approvalToken`; `approval/issue` requires `humanConfirmed: true`, write role, Emergency Stop/Lockdown clear, actor match (`issuedToActorId`), and patch SHA-256 integrity.
14. **Persistence:** `data/coding_changesets.json`, `data/memories.json` (approved), `data/knowledge_graph.json`.
15. **Auth / Approval:** Operator auth + explicit modal confirmation + single-use token.
16. **Limitations:** `CoderAgent` relies on caller-supplied `proposedPatch`/`proposedContent` or keyword templates (no built-in LLM code generator inside `CoderAgent`).
17. **Tests:** `tests/unit/phase16_7_coding_workspace_acceptance.test.ts`, `tests/fix/fix07_coding_approval_security.test.ts`, `tests/integration/phase23_autonomous_coding_engineer.test.ts` (all passed), `tests/e2e/test_phase16_7_coding_workspace_e2e.py`.
18. **Manual Check:** `CODE-002`, `CODE-003`, `CODE-004`.

---

### Category F — Agentic Intelligence

#### F1. Goal Parsing, Semantic DAG Planning, Execution Budgets, Checkpoints & Recovery (`PLANS & DAG`)
1. **Feature Name:** Agentic Control Plane, `TaskOrchestrator`, `PlannerCoordinator` & `ExplainabilityService`
2. **Category / Subsystem:** Agentic Intelligence (`backend/planner/`, `backend/recovery/`, `backend/explainability/`, `frontend/components/AgenticControlPlane.tsx`)
3. **Purpose:** Breaks complex multi-step goals into validated dependency graphs (DAGs), runs safe read-only steps in parallel waves within strict budgets, pauses before modifying steps for human approval, recovers safely across restarts, and explains every decision.
4. **Capabilities:** `GoalParser`, `TaskPlanner` (grounded + Gemini `gemini-2.5-flash` structured fallback), `TaskOrchestrator` (DFS cycle check + Kahn topological sort, `MAX_PLAN_STEPS = 50`, `MAX_DEPENDENCIES_PER_STEP = 20`), `ExecutionBudget` (`50` steps, `120` tool calls, `180s`, `12` retries, `maxParallelSteps = 3..5`), `CheckpointManager` (`10m` TTL, SHA-256 `argsHash`), pause/resume/cancel, startup reconciliation (`reconcilePlansOnStartup`), `FailureClassifier`, `RealRecoveryExecutor` (7 concrete strategies), `CompletionVerifier`, `ExplainabilityService`.
5. **User Access:** Sidebar → **`PLANS & DAG`** (or voice `planTask` / `executeTaskPlan`).
6. **Exact UI Navigation:** `PLANS & DAG` → Plan List, **`Verify (Read-Only)`**, **`Pause`**, **`Resume`**, **`Cancel Plan`**, **`Reconcile / Recover`**, Checkpoint **`Approve`/`Reject`**, tabs `DAG & Waves`, `Explainability & Decisions`, `Budget & Recovery`, `Audit Evidence`.
7. **Input / Output:** Goal string / Plan ID → validated DAG waves, live step status, checkpoint approvals, runtime vs LLM-proposal explainability report.
8. **Backend Service:** `TaskOrchestrator`, `PlannerCoordinator`, `GoalParser`, `TaskPlanner`, `StepExecutor`, `CheckpointManager`, `CompletionVerifier`, `RecoveryEngine`, `SelfCorrectionCoordinator`, `ExplainabilityService`, `IntelligenceCoordinator`.
9. **API Endpoints:** `/api/planner/*` (10), `/api/explain/*` (5), `/api/recovery/*` (8), `/api/intelligence/*` (5).
10. **Agents/Coordinators:** `TaskOrchestrator`, `PlannerCoordinator`, `SelfCorrectionCoordinator`, `CriticAgent`.
11. **Tools Used:** `planTask`, `executeTaskPlan`, `pauseTaskPlan`, `resumeTaskPlan`, `confirmCheckpoint` *(blocked for AI)*, `getTaskPlanStatus` (plus 93 dispatchable step tools inside `StepExecutor`).
12. **Unique Tool Count:** **6** planner meta-tools in `LIVE_TOOLS` (**95** entries in `PLANNER_STEP_DISPATCHABLE_TOOLS`).
13. **Permissions / Restrictions:** `PLANNER_FORBIDDEN_META_TOOLS` (10) blocked inside steps; `AI_SELF_APPROVAL_BLOCKED`; Emergency Stop & `LOCKDOWN` abort and freeze plans.
14. **Persistence:** `data/agent_plans.json` (atomic mutex write, `MAX_STORED_PLANS = 50`, raw tokens stripped).
15. **Auth / Approval:** Authenticated operator + owner/project isolation + out-of-band human checkpoint confirmation.
16. **Limitations:**
    - **Critical-Path Calculation:** **NOT PRESENT** (ready steps ordered by `priorityScore` → direct `downstreamCount` → `topoIndex`).
    - `StepExecutor` stubs `trackProjectTask` and `verifyWorkflow`.
    - `RealRecoveryExecutor` fails closed (`UNVERIFIED`) on abstract fallback strategies without concrete targets.
17. **Tests:** `tests/unit/planner.test.ts`, `tests/unit/phase17_2`..`phase17_11` (all passed).
18. **Manual Check:** `PLAN-001`, `PLAN-002`, `PLAN-003`, `REC-001`.

---

### Category G — Multi-Agent Systems

All 7 coordinators/agents in `backend/multiagent/` are documented in detail in `04_complete_tool_inventory.md` Part 4C. Summary:
- **`MultiAgentBrainCoordinator`** (`backend/multiagent/MultiAgentBrainCoordinator.ts`): **PARTIAL / MIXED REAL** — orchestrates `AgentRouter` → `MultiAgentContextManager` → `MultiAgentCriticLoop` → `MultiAgentSecurityGate` → `ExecutorAgent` → `VerifierAgent`. *Caveats:* Scenario B wraps `CoderAgent` reasoning into a synthetic `exitCode: 0` `VerifierAgent` check; `_recentTraces` is never populated in `orchestrate()`.
- **`PlannerAgent`**: **REAL (deterministic)** — 0 executing tools (`goalParser.parse`).
- **`ResearcherAgent`**: **REAL** — 3 read-only backends (`knowledgeManager.queryKnowledge`, `advancedResearchCoordinator.query`, `knowledgeManager.researchWeb`).
- **`CoderAgent`**: **PARTIAL / HEURISTIC FALLBACK** — 1 read-only FS API (`fs.readFileSync`) + `UnifiedDiffEngine`; uses caller `proposedPatch`/`proposedContent` or keyword templates (no LLM code synthesis).
- **`CriticAgent`**: **REAL (deterministic)** — 0 mutating tools; evaluates DAG/safety/alignment.
- **`ExecutorAgent`**: **REAL (narrowly scoped)** — only `runEngineeringChecks` (`EngineeringRunner`) and `replaceFileContent`/`modifyFile` (`ChangeSetManager`); rejects others with `UNVERIFIED_EXECUTOR`.
- **`VerifierAgent`**: **REAL** — inspects `EngineeringRunResult[]` & `intelligenceActionVerifier.verifyShellCommand`; 0 mutating tools.
- **API:** `/api/multiagent/*` (4 routes: `orchestrate`, `cancel`, `traces`, `status`).
- **Tests:** `tests/integration/phase22_multi_agent_brain.test.ts` (passed in this audit's `npm test`!).

---

### Category H — Desktop & Operating System Integration

#### H1. Python Desktop Control Agent (`desktop_agent/` & Electron Shell)
1. **Feature Name:** Native Windows OS Automation, Playwright Browser, OCR & Electron Floating Companion
2. **Category / Subsystem:** Desktop & OS Integration (`desktop_agent/*.py`, `electron/main.cjs`, `backend/tasks/TaskManager.ts`)
3. **Purpose:** Controls Windows apps, files, clipboard, screen OCR, audio volume, display brightness, power actions, and an isolated Playwright browser.
4. **Capabilities:** 62 Python `@register` handlers across 13 modules (`tools_applications`, `tools_websites`, `tools_search`, `tools_files`, `tools_pc`, `tools_confirmation`, `tools_windows`, `tools_clipboard`, `tools_screenshot`, `tools_browser`, `tools_coding`, `tools_system`, `tools_startup`), `DnsPinningProxy` SSRF proxy, Electron splash + main window + floating PiP widget (`320x380`).
5. **User Access:** Voice/chat commands, Electron header PiP button, or `CONFIG -> SYSTEM`.
6. **Exact UI Navigation:** `HOME` (triggers Desktop tools), Header PiP button (`FloatingAvatarApp`), `SETTINGS -> SYSTEM` & `SECURITY` (`Set Code` / `Lock Desktop Control Now`).
7. **Input / Output:** Tool name + args → HTTP POST `127.0.0.1:8765/execute` (with Bearer token & `unlocked_desktop` flag) → sanitized `{ ok, result, error }`.
8. **Backend Service:** `TaskManager.ts`, `DesktopSecurityGate.ts`, `PendingToolConfirmationStore.ts`, `desktop_agent/main.py`.
9. **API Endpoints:** Electron IPC `desktop:execute-tool`, `desktop:get-system-status`, `desktop:retry-agent`; FastAPI `GET /health`, `GET /tools`, `POST /execute`, `POST /cancel`, `POST /browser/extract`.
10. **Agents/Coordinators:** `ToolOrchestrator`, `StepExecutor`, `TaskManager`.
11. **Tools Used:** All **61** `DESKTOP_TOOLS` + **3** `DesktopSecurityGate` tools (`requestDesktopControl`, `unlockDesktopControl`, `getDesktopControlStatus`).
12. **Unique Tool Count:** **64** in `LIVE_TOOLS` (plus `_cancelPowerTimer` in Python `TOOLS`).
13. **Permissions / Restrictions:** Bearer token (`secrets.compare_digest`), `IpcSecurityGate`, protected Windows/secret path block, `APPROVED_COMMANDS` shell allowlist, 2-step power token (`60s`), `DnsPinningProxy`.
14. **Persistence:** Screenshots in `~/Pictures/SoraScreenshots`; auto-start in `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\Myraa`; passcode encrypted in `data/settings.json`.
15. **Auth / Approval:** `DesktopSecurityGate` unlock + per-action confirmation for `CONFIRMABLE_DESKTOP_TOOLS` (10) & `CRITICAL`/`HIGH` tools.
16. **Limitations:** `tools_search.py` missing `ToolError` import; `tools_startup.py` points to dev `.bat`; `DesktopSecurityGate` lacks lockout enforcement & accepts `>=4`-char substrings; Electron has **no** system tray or `myraa://` protocol handler (**NOT PRESENT**).
17. **Tests:** `53/53` Python pytest tests passed; `fix03_electron_ipc_security.test.ts` passed.
18. **Manual Check:** `CORE-005`, `DESK-001`, `DESK-002`, `DESK-003`, `TOOL-001`.

---

### Category I — Android & Mobile

#### I1. Android Companion App & Cross-Device Capabilities (`android/`)
1. **Feature Name:** Native Android Companion (`MYRAA-Android`, Standalone & Paired Modes)
2. **Category / Subsystem:** Android & Mobile (`android/`, `backend/device/`, `backend/handoff/`, `backend/workflow/`, `backend/remote/`)
3. **Purpose:** Lets users talk to MYRAA from Android, trigger phone Intents (apps, alarms, timers, YouTube, WhatsApp), view desktop context, hand off sessions, and trigger Emergency Stop remotely.
4. **Capabilities:** 5-tab Compose UI (`HOME`, `VOICE`, `CHAT`, `ACTIONS`, `SETTINGS`), `LiveAudioForegroundService`, Keystore `EncryptedSharedPreferences`, 11 Android capability descriptors, cross-device handoff (`CrossDeviceHandoffManager`), shared memory sync (`SharedAccountMemoryManager`), mobile workflows (`MobileWorkflowManager`).
5. **User Access:** Install `MYRAA-Android-1.0.0.apk` on Android 8.0+ (standalone or paired via PIN).
6. **Exact UI Navigation:** `ONBOARDING` → `HOME`/`VOICE`/`CHAT`/`ACTIONS`/`SETTINGS`, or `PAIRING`, plus `EmergencyStopBanner`.
7. **Input / Output:** Pairing PIN / voice PCM / Intent actions → HTTPS REST & `/remote-live` (or `/live`) WSS frames.
8. **Backend Service:** `PairingManager`, `RemoteSessionManager`, `DeviceRegistry`, `RemoteBridge`, `AndroidCapabilityEngine`, `CrossDeviceHandoffManager`, `MobileWorkflowManager`, `MobileProactiveManager`.
9. **API Endpoints:** `/api/remote/*` (49 routes), `/api/ux/mobile/*`.
10. **Agents/Coordinators:** `CrossDeviceWorkflowOrchestrator`, `MobileWorkflowManager`.
11. **Tools Used:** `generateDevicePairCode`, `listRemoteDevices`, `revokeRemoteDevice`, `triggerEmergencyStop` + `mobileMapped` forwarding of 18 desktop/browser tools.
12. **Unique Tool Count:** **4** `REMOTE_TOOLS` (0 Android-only tools in `LIVE_TOOLS`).
13. **Permissions / Restrictions:** Android `RECORD_AUDIO`, `POST_NOTIFICATIONS`, `SET_ALARM`, `READ/WRITE_CALENDAR`, `PACKAGE_USAGE_STATS`; release APK enforces HTTPS/WSS (`cleartextTrafficPermitted="false"`).
14. **Persistence:** Android Keystore `EncryptedSharedPreferences`; backend `data/remote_devices.json`, `data/handoffs.json`, `data/account_sync_state.json`. (`MobileProactiveManager` prefs/queues are RAM-only.)
15. **Auth / Approval:** Paired `Sec-WebSocket-Protocol: myraa-auth, <token>`; standalone uses `mob_standalone_<uuid>`.
16. **Limitations:**
    - **[P0 Audio Framing Bug]:** Android sends `640`-byte PCM chunks; backend `ConversationManager.ts` rejects any chunk `!== 4096` bytes (`INVALID_FORMAT`).
    - **[P0 Standalone Auto-Enrollment]:** `RemoteSecurityCoordinator.ts` auto-enrolls arbitrary `mob_standalone_`/`mob_` tokens without signature or PIN.
    - **ADB Integration:** **NOT PRESENT** in MYRAA codebase (only `adb.exe` on host PATH; 0 devices attached).
    - **Unsupported on Android:** `findOnPage`, `navigateBack`, `navigateForward`, `flashlight` (`NOT_SUPPORTED`), `MobileScreenAdapter` has no `MediaProjection` capture (analyzes caller text summary only).
17. **Tests:** Backend `remote_*.test.ts` passed in Vitest; Android JVM & `connectedDebugAndroidTest` **UNVERIFIED** (`gradle` missing, 0 `adb devices`).
18. **Manual Check:** `ANDROID-001`, `ANDROID-002`, `ANDROID-003`.

---

### Category J — Security & Safety

#### J1. End-to-End Security Pipeline, Emergency Stop, Lockdown, Audit & Separation
1. **Feature Name:** 6-Stage Security Pipeline, Emergency Stop, Lockdown, IDS & Phase 26 Separation
2. **Category / Subsystem:** Security & Safety (`backend/security/`, `backend/remote/EmergencyStopCoordinator.ts`, `frontend/components/ux/ProductionUxPanels.tsx`)
3. **Purpose:** Enforces zero-trust boundaries around tool calls, filesystem/network access, secret redaction, human confirmations, tamper detection, and instant emergency killswitch.
4. **Capabilities:** `SecurityPolicyEngine`, `SecurityRiskEngine`, `ToolExecutionFirewall`, `OutputDataFirewall` (DLP secret redaction), `PermissionManager` (SSRF + workspace containment), `LlmToolRateLimiter`, `IdentityAuthManager` (HMAC/AES sessions, step-up, revocation), `PendingToolConfirmationStore`, `SecretManager` (`EncryptedJsonStore`), `SecurityAuditLogger` (SHA-256 hash-chained `logs/security_audit.jsonl`), `SecurityMonitor` + `SecurityAlertManager` + `ThreatContainmentManager`, `IntegrityMonitor`, `EmergencyStopCoordinator`, `SecuritySeparationCoordinator` (Phase 26).
5. **User Access:** Header **`Protected`** (`SECURITY CENTER`), **`PLANS & DAG`** (`Emergency Stop` / `Reset Emergency Stop`), **`CONTROL`** (`ProductionControlHubModal`), **`CONFIG -> SECURITY`**.
6. **Exact UI Navigation:** `Protected` → `Safe Halt`; `PLANS & DAG` → `Emergency Stop` / `Reset Emergency Stop`; `CONTROL` → `Handoff & Security`.
7. **Input / Output:** Security commands / tool evaluations → `ALLOW | AUDIT | REQUIRE_CONFIRMATION | BLOCK`, HTTP `401/403/423/503`, tamper-evident audit entries.
8. **Backend Service:** All modules in `backend/security/*` and `EmergencyStopCoordinator`.
9. **API Endpoints:** `/api/security/*` (28 routes), `/api/remote/emergency-stop*`, `/api/ux/security/*`, `/api/logs/:file`.
10. **Agents/Coordinators:** `SecurityPolicyEngine`, `SecuritySeparationCoordinator`, `EmergencyStopCoordinator`, `ThreatContainmentManager`.
11. **Tools Used:** `triggerEmergencyStop`, `requestDesktopControl`, `unlockDesktopControl`, `getDesktopControlStatus`, `revokeRemoteDevice`, `generateDevicePairCode`, `listRemoteDevices`.
12. **Unique Tool Count:** **7** (`getEmergencyStopStatus` and `resetEmergencyStop` are strictly non-AI-callable).
13. **Permissions / Restrictions:** `LOCKDOWN_ALLOWLIST` unchanged (`triggerEmergencyStop`, `getEmergencyStopStatus`, `resetEmergencyStop`); `admin` + (`isLocal` or `isStepUpAuthenticated`) required for lockdown/containment reset and sensitive memory.
14. **Persistence:** `logs/security_audit.jsonl`, `data/remote_emergency_stop.json`, `data/secure_secrets.enc`, `data/remote_secret.key`.
15. **Auth / Approval:** Operator/Admin session + step-up challenge for remote admin recovery.
16. **Limitations:** See P0/P1 findings in `05_production_readiness_audit.md` (`IntegrityMonitor` missing `PendingToolConfirmationStore.ts`, `DesktopSecurityGate` missing lockout + substring match, unauthenticated `/api/study`, `/api/voice`, `/api/ux` routes, dead factor composition in `SecurityRiskEngine`, `IntentCapabilityOrchestrator` default admin fallback).
17. **Tests:** `comprehensive_security_suite.test.ts`, `security_foundation.test.ts`, `fix01`–`fix15` passed; `automatic_containment_and_tamper_detection.test.ts` & `phase12_4` failed on `IntegrityMonitor`.
18. **Manual Check:** `SEC-001`, `SEC-002`, `ES-001`, `ES-002`.

---

### Category K — Other Discovered Systems

| System | Purpose & Capabilities | Entry Point / APIs | Tools (`LIVE_TOOLS`) | Reality Status & Key Notes |
|---|---|---|---|---|
| **K1. AI Study Companion & Interactive Tutor** (`backend/study/`) | Loads study PDFs, tracks pages, detects MCQs, analyzes diagrams, runs Exam/Viva/Practice/Revision modes, syllabus/course planning, academic research/video discovery. | Voice / Chat (`LIVE_TOOLS`) + `/api/study/*` (28 endpoints) | **22** (`STUDY_TOOLS`) | **IMPLEMENTED_AND_VERIFIED** (core engine real; note `/api/study/*` HTTP routes lack auth middleware and `ai_study_companion.test.ts` passed in Vitest) |
| **K2. Multilingual Voice, Prosody & Personality** (`backend/voice/`, `backend/personality/`, `wakeWord.ts`, `audio.ts`) | 10-language detection/prosody, dual TTS (`gemini-2.0-flash` + procedural PCM), wake word (`SpeechRecognition`), WebAudio 16k/24k PCM + VAD barge-in, 6 personality modes + emotion mood analyzer. | `CONFIG -> PERSONALITY` & `VOICE`, Dock Mic, `/api/voice/*` (12), `/api/companion/persona` | **0** dedicated tools | **PARTIALLY_IMPLEMENTED / MIXED** (real engines, but `/api/voice/*` lacks auth middleware & `BASE_INSTRUCTIONS` fails hardcoded `"Sandeep"` test) |
| **K3. Multimodal Screen, Code & Document** (`backend/multimodal/`, `VISION`, `Screen Share`) | Camera vision modal, live `getDisplayMedia` screen frames, active window tracking, OCR + secret redaction, privacy shield for password managers/incognito, workspace code suggestions. | `VISION`, Dock `Screen`, `Live Context`, `/api/multimodal/*` (9) | **6** (`MULTIMODAL_TOOLS`) | **IMPLEMENTED_AND_VERIFIED** (volatile RAM frames, privacy shield active; 4 GET routes lack auth middleware) |
| **K4. Proactive Companion & Background Monitor** (`backend/companion/`, `backend/proactive/`) | `CompanionCoordinator` + `TaskScheduler` (`build_monitor`, `git_monitor`, `deployment_monitor`, `research_freshness_monitor`), quiet-hours notifications; `PredictiveContextCoordinator` suggestion bar. | Bottom suggestion bar, `CONTROL`, `/api/companion/*` (22), `/api/proactive/*` (5) | **6** (`COMPANION_TOOLS`) | **PARTIALLY_IMPLEMENTED** (`CompanionCoordinator` real; `PredictiveContextCoordinator` executes simulated string by default; `MobileProactiveManager` RAM-only) |
| **K5. Reminders Engine** (`backend/reminders/`) | Atomic `ReminderStore` (`data/reminders.json`), DST `TimezoneUtil`, `ReminderScheduler`, `ReminderDeliveryManager`. | None (no UI, no HTTP route, not started in `server.ts`) | **0** | **PARTIALLY_IMPLEMENTED (UNWIRED)** — unit-tested in `tests/unit/reminders/*` only |
| **K6. Diagnostics & Runtime Observability** (`backend/diagnostics/`) | Redacted rotating NDJSON logs (`data/logs/app.log.json`), counters/timings, health monitor. | Runtime Diagnostics header pill, `/api/diagnostics/{metrics,health,events}`, `/api/logs/:file` | **0** | **IMPLEMENTED_AND_VERIFIED** (excludes LLM token/cost telemetry) |
| **K7. Browser Intelligence & Self-Improvement** (`backend/research/browser/`) | Bounded Playwright DOM targeting, `KnowledgeProposalPipeline`, `SkillProposalManager`, `SelfImprovementEvaluator`. | `/api/browser-intelligence/*` (34 routes) | **0** | **PARTIALLY_IMPLEMENTED** (`SkillProposalManager` & `SelfImprovementEvaluator` RAM-only `Map` with hardcoded `"myraa_human_approval_secret"`) |
| **K8. Production UX Hub & Handoff** (`backend/device/`, `backend/handoff/`, `ProductionUxPanels.tsx`) | Multi-device UX simulation, cross-device handoff tokens (`handoffs.json`), account sync (`SharedAccountMemoryManager`). | Sidebar `CONTROL`, `/api/ux/*` (20), `/api/remote/handoff*` | **0** | **PARTIALLY_IMPLEMENTED** (16 `/api/ux/*` routes lack auth; `/api/ux/mobile/voice` returns template replies; `/api/ux/handoff` hardcodes `explicitAuthorization: true`) |
| **K9. 3D VRM Avatar** (`frontend/components/avatar3d/*`) | Three.js + `@pixiv/three-vrm` loader, lip-sync, look-at, idle/breathing animations + `myraa.vrm`/`myraa2.vrm`. | **None** (`App.tsx:2577` hardcodes `avatarMode="video"`) | **0** | **PARTIALLY_IMPLEMENTED (UNREACHABLE IN UI)** |
| **K10. Missing / `NOT PRESENT` Capabilities** | Critical-path DAG scheduling, ADB backend/device bridge, LLM token/cost telemetry, third-party plugin system, Electron system tray, `myraa://` protocol handler, multi-LLM provider fallback. | N/A | **0** | **`NOT_PRESENT`** |

---

## PART 8 — Feature Implementation Reality Check Matrix

| Feature Area | Classification | Confidence | Evidence Reference |
|---|---|---|---|
| **Core Shell, Navigation, Chat, Settings UI** | `IMPLEMENTED_AND_VERIFIED` | High | `frontend/App.tsx`, `SidebarPanels.tsx`, `npm run lint` (`0` errors), `frontend_asset_serving.test.ts` |
| **3D VRM Avatar (`Avatar3DRenderer`)** | `PARTIALLY_IMPLEMENTED` | High | Code + `.vrm` assets exist, `App.tsx:2577` hardcodes `avatarMode="video"` |
| **Gemini Live & Multi-Model Integration** | `IMPLEMENTED_BUT_NOT_RUNTIME_VERIFIED` | High | `GeminiSessionFactory.ts` audited; offline tests pass; live cloud API (`vitest.external.config.ts`) not run |
| **Token Usage & Cost Telemetry** | `NOT_PRESENT` | High | Zero `usageMetadata` / token accounting in `GeminiSessionFactory.ts` or `RuntimeObservability.ts` |
| **Governed Memory & Approval Queue** | `IMPLEMENTED_AND_VERIFIED` | High | `GoverningMemoryGate.ts`, `ApprovalQueueStore.ts`, `ApprovedMemoryPersistenceAdapter.ts`, Vitest suites pass |
| **Personal Knowledge Graph & RAG** | `IMPLEMENTED_AND_VERIFIED` | High | `KnowledgeGraphCoordinator.ts`, `VectorStore.ts`, `phase24_personal_knowledge_graph.test.ts` pass |
| **Autonomous Epistemic Research & UI** | `IMPLEMENTED_AND_VERIFIED` | High | `AdvancedResearchCoordinator.ts`, `ResearchWorkspace.tsx`, Phase 15 Vitest suites pass |
| **Skill Proposal & Self-Improvement Eval** | `PARTIALLY_IMPLEMENTED` | High | `SkillProposalManager.ts`, `SelfImprovementEvaluator.ts` — RAM `Map` only, `ACTIVE_STANDBY`, hardcoded fallback secret |
| **Project Scanner, AST Indexer & Git** | `IMPLEMENTED_AND_VERIFIED` | High | `ProjectAstIndexer.ts`, `projects.test.ts`, `phase16_3_repository_intelligence.test.ts` pass |
| **Autonomous Coding, Diff, Runners, Rollback** | `IMPLEMENTED_AND_VERIFIED` | High | `AutonomousCodingEngineer.ts`, `EngineeringRunner.ts`, `ChangeSetManager.ts`, `phase16_7` pass *(CoderAgent uses caller/template diffs)* |
| **TaskPlanner, DAG, Budgets, Checkpoints** | `IMPLEMENTED_AND_VERIFIED` | High | `TaskOrchestrator.ts`, `PlannerCoordinator.ts`, `planner.test.ts` + `phase17_2..11` pass |
| **Critical-Path DAG Calculation** | `NOT_PRESENT` | High | Verified absent in `TaskOrchestrator.ts:2573-2618` |
| **StepExecutor `trackProjectTask` & `verifyWorkflow`** | `MOCK_OR_STUB` | High | `StepExecutor.ts:114-116, 297-299` |
| **Multi-Agent Brain (6 Specialists)** | `PARTIALLY_IMPLEMENTED` | High | `MultiAgentBrainCoordinator.ts` real orchestration, but Scenario B wraps Coder text in synthetic `exitCode: 0`, `_recentTraces` unused |
| **Self-Correction & Real Recovery** | `IMPLEMENTED_AND_VERIFIED` | High | `SelfCorrectionCoordinator.ts`, `RealRecoveryExecutor.ts` (7 concrete paths; abstract strategies fail closed `UNVERIFIED`) |
| **Desktop Agent (`desktop_agent/` 62 handlers)** | `IMPLEMENTED_AND_VERIFIED` | High | `53/53` Python pytest tests pass (`test_fix01`, `test_fix04`, `test_phase15_2/3`, `test_phase16_2/3`, `test_phase17_3`) |
| **Electron Packaged Windows App (`MYRAA.exe`)** | `IMPLEMENTED_BUT_NOT_RUNTIME_VERIFIED` | Medium | `npm run verify:windows` exit `0` (`clean: true`), but **unsigned** and interactive GUI / NSIS install not executed |
| **Electron System Tray & Protocol Handler** | `NOT_PRESENT` | High | Absent in `electron/main.cjs` |
| **Android Companion APK & Compose UI** | `UNVERIFIED` / `PARTIALLY_IMPLEMENTED` | High | Source audited (50 `.kt` files), **P0** `640B` vs `4096B` audio bug found; `gradle` missing & `0` `adb devices` |
| **ADB Integration in MYRAA** | `NOT_PRESENT` | High | Zero ADB code in `backend/` or `android/` |
| **Security Pipeline, ES, Lockdown, Audit** | `PARTIALLY_IMPLEMENTED` | High | Core pipeline strong, **but** P0 standalone auto-enrollment, unauthenticated `/api/study`/`voice`/`ux`, `IntegrityMonitor` baseline drift, `DesktopSecurityGate` missing lockout/substring match |
| **AI Study Companion & Interactive Tutor** | `IMPLEMENTED_AND_VERIFIED` | High | `StudySessionManager.ts`, `InteractiveTutor.ts`, `study.test.ts`, `ai_study_companion.test.ts` pass |
| **Predictive Proactive Executor** | `MOCK_OR_STUB` | High | `PredictiveContextCoordinator.ts:307-312` executes simulated string by default |
| **Reminders Subsystem (`backend/reminders/`)** | `PARTIALLY_IMPLEMENTED` | High | Code & unit tests pass, completely unwired from `server.ts`, `HttpGateway.ts`, `LIVE_TOOLS` |

---

## PART 10 — Final Audit Dashboard & Summary

### 1. Global Statistics (Strictly Verified Counts)

| Metric | Exact Discovered Count | Source / Evidence |
|---|---:|---|
| **Total Major Discovered Feature Areas** | **24** | Categories A–K above (19 active/partial + 5 explicit `NOT_PRESENT` gaps) |
| **Implemented & Verified Features** | **11** | Core Shell, Chat/Context, Doc Processing, Memory/Governance, Knowledge Graph, Research/UI, Projects/AST, Autonomous Coding/Runners, Planner/DAG/Recovery, Desktop Agent (62 tools), Study Companion & Multimodal |
| **Partially Implemented / Stubbed Features** | **8** | Multi-Agent Brain, Security Perimeter (P0/P1 auth/integrity/gate gaps), Voice/Personality, Proactive Suggestions (simulated default), Reminders (unwired), Browser Self-Improvement (RAM-only), Android Companion (640B audio mismatch), 3D VRM Avatar (unreachable) |
| **Implemented But Not Runtime-Verified (This Audit)** | **2** | Live Cloud Gemini AI (`vitest.external`), Packaged Windows GUI / NSIS Installer |
| **`UNVERIFIED` Platform Runtimes** | **2** | Android JVM/Instrumentation (`gradle` missing, `0` `adb devices`), Live Cloud Render (`myraa-ai-q0h3.onrender.com`) |
| **Missing (`NOT_PRESENT`) Features** | **5** | Critical-path DAG, ADB integration, Token/Cost telemetry, Third-party Plugins, Electron System Tray / Protocol Handler |
| **Total Unique `LIVE_TOOLS`** | **129** | `backend/ai/GeminiSessionFactory.ts` (`129` declarations, `129` unique; `128` AI-callable + `confirmCheckpoint` blocked) |
| **Total HTTP Route Registrations** | **350** | `HttpGateway.ts` + `server.ts` across 31 prefixes (+ 2 WS `/live`, `/remote-live`; + 5 Python FastAPI endpoints) |
| **Total Specialist Agents + Coordinators** | **11** | 6 specialist agents (`Planner`, `Researcher`, `Coder`, `Critic`, `Executor`, `Verifier`) + 5 coordinators (`MultiAgentBrain`, `TaskOrchestrator`, `PlannerCoordinator`, `AutonomousCodingEngineer`, `SelfCorrectionCoordinator`) |
| **Total Major Subsystems** | **19** | Listed in `01_application_architecture_map.md` §2 |
| **External Integrations** | **4** | Google Gemini APIs, Public Web/DuckDuckGo, Render Cloud, Playwright Chromium |
| **Manual Verification Test Cases Provided** | **31** | `03_manual_verification_checklist.md` (all `Pending` for operator manual execution) |
| **Automated Checks Run in This Audit** | **3** runners | `tsc --noEmit`: **PASS (0)**; `pytest`: **53/53 PASS**; `npm test` (Vitest): **173/182 files (3,522/3,535 tests) PASS, 9 files / 13 tests FAIL**; `verify:windows`: **PASS (Unsigned Dev Build)** |

### 2. Feature Coverage Matrix (By Subsystem)

| Subsystem | Features Found | Verified | Partially Verified / Stub | Unverified (Runtime) |
|---|---:|---:|---:|---:|
| Core App & Workspace | 4 | 3 | 1 *(3D VRM unreachable)* | 0 |
| AI Intelligence | 1 *(+1 `NOT_PRESENT` telemetry)* | 0 | 0 | 1 *(live cloud key)* |
| Memory & Knowledge | 2 | 2 | 0 | 0 |
| Research & Browser | 2 | 1 | 1 *(Skill/SelfImprovement RAM-only)* | 0 |
| Coding & Projects | 2 | 2 | 0 | 0 |
| Agentic & Multi-Agent | 2 *(+1 `NOT_PRESENT` critical path)* | 1 | 1 *(MultiAgent Scenario B / StepExecutor stubs)* | 0 |
| Desktop & Electron | 2 *(+1 `NOT_PRESENT` tray/protocol)* | 1 *(Python agent)* | 0 | 1 *(Packaged GUI / NSIS)* |
| Android & Mobile | 1 *(+1 `NOT_PRESENT` ADB)* | 0 | 1 *(640B audio bug / no MediaProjection)* | 1 *(0 devices / no gradle)* |
| Security & Safety | 1 | 0 | 1 *(P0/P1 auth, integrity, gate gaps)* | 0 |
| Other Systems (Study, Voice, Multimodal, Proactive, Reminders, UX, Diagnostics) | 7 | 3 *(Study, Multimodal, Diagnostics)* | 4 *(Voice, Proactive, Reminders, UX/Handoff)* | 0 |
| **Total** | **24** *(+5 `NOT_PRESENT`)* | **13** | **9** | **3** *(overlap on Android)* |

---

### 3. Prioritized Findings (P0 / P1 / P2)

#### P0 — Release Blockers (Must Fix Before Production Release)
1. **Unauthenticated Standalone Mobile Device Auto-Enrollment (`backend/security/RemoteSecurityCoordinator.ts:197-237`):** Any token prefixed `mob_standalone_`, `myraa_standalone_`, or `mob_` auto-registers a `"standard"` device without signature or pairing PIN.
2. **Android Live Audio Frame Rejection (`android/.../AudioRecordEngine.kt:29` vs `backend/conversation/ConversationManager.ts:110-115,761`):** Android streams `640`-byte PCM chunks while the backend hard-rejects anything `!== 4096` bytes (`INVALID_FORMAT`), breaking live Android microphone streaming.

#### P1 — High-Priority Security, Integrity & Packaging Gaps
3. **Unauthenticated Sensitive/Mutating HTTP Route Groups (`HttpGateway.ts`):** `/api/study/*` (25 endpoints), `/api/voice/*` (12 endpoints), `/api/ux/*` (16 endpoints including `/api/ux/remote/connect` and `/api/ux/handoff`), `/api/proxy`, `/api/youtube-search`, and `/api/multimodal/*` GETs have no Express auth middleware; `/api/security/session` mints `standard`/`read_only`/`guest` tokens without credentials.
4. **`IntegrityMonitor` Baseline Drift (`backend/security/IntegrityMonitor.ts:30-72`):** `PendingToolConfirmationStore.ts` is missing from `DEFAULT_MONITORED_PATHS`, causing `verifyIntegrity()` to return `tampered: true` (`UNEXPECTED_FILE`) and fail 4 integration tests.
5. **`DesktopSecurityGate` Missing Lockout & Substring Passcode Match (`backend/security/DesktopSecurityGate.ts:48,309-382` + `ToolOrchestrator.ts:1208`):** `_maxFailedAttempts = 5` never locks out failed attempts; 4+ char substrings match the passcode; `unlockDesktopControl` omits `isLocal`/`guest`/`read_only` checks.
6. **`IntentCapabilityOrchestrator` Default Admin Context (`backend/orchestrator/IntentCapabilityOrchestrator.ts:130-136,423-427`):** Defaults omitted `secContext` to `admin` and trusts argument-supplied `confirmed`/`checkpointId`.
7. **Unsigned Windows Installers (`release/MYRAA-Setup-1.0.0.exe`, `MYRAA-Portable-1.0.0.exe`):** `verify:windows` reports `UNSIGNED DEVELOPMENT BUILD` (`NotSigned`), which triggers SmartScreen warnings for end users.
8. **`desktop_agent/tools_search.py:21,31` Missing `ToolError` Import:** Empty query triggers unhandled `NameError`.

#### P2 — Functional, Reliability & Cleanup Defects
9. **`SecurityRiskEngine.ts:346-356`:** Factor scores (`opScore`, `roleScore`, `trustScore`, `argScore`) are calculated then ignored in final score composition.
10. **Hardcoded `"Sandeep"` in `BASE_INSTRUCTIONS` (`GeminiSessionFactory.ts`):** Fails `personality_engine_phase1.test.ts:106` and conflicts with multi-user personalization.
11. **Unwired / Simulated / Volatile Features:** `backend/reminders/*` unwired; `PredictiveContextCoordinator.handleUserResponse` simulated; `MobileProactiveManager`, `SkillProposalManager`, `SelfImprovementEvaluator` RAM-only (and latter two contain hardcoded fallback `"myraa_human_approval_secret"`); `StepExecutor` stubs `trackProjectTask` & `verifyWorkflow`.
12. **UI & Packaging Polish:** `App.tsx:2577` hardcodes `avatarMode="video"` (3D VRM unreachable); 4 static toggles in `SettingsPanel.tsx`; `tools_startup.py` points to dev `.bat`; `ProjectsDashboard.tsx` shows synthetic fallback on error; `AndroidSecurityManager.recoverFromLockdown` bypasses containment/step-up checks; `9` failing Vitest files (`13` tests) need alignment or code remediation.

---

### 4. Final Production Verdict

## Verdict: **`NOT_READY`** *(for General / Remote Production Release)*

**Justification:**
- While MYRAA's core local architecture (129 `LIVE_TOOLS`, `ToolOrchestrator`, `GoverningMemoryGate`, `ResearchWorkspace`, `AutonomousCodingEngineer`, `TaskOrchestrator` DAG/budgets/checkpoints, `EngineeringRunner`, and Python `desktop_agent` sandbox) is impressively engineered and verified (`tsc --noEmit` 0 errors, `53/53` Python pytest, `3,522/3,535` Vitest passing), **public/remote production release is blocked** by:
  1. Two **P0 defects** (unauthenticated `mob_*` standalone device auto-enrollment in `RemoteSecurityCoordinator.ts`, and the Android `640B` vs `4096B` WebSocket PCM framing mismatch breaking Android live audio).
  2. High-severity **P1 gaps** (unauthenticated `/api/study/*`, `/api/voice/*`, `/api/ux/*` routes, `IntegrityMonitor` false-positive tamper detection on `PendingToolConfirmationStore.ts`, `DesktopSecurityGate` missing lockout & substring bypass, unsigned Windows installers, and unverified Android hardware / live cloud E2E).
- **Local Single-User Manual Acceptance:** You **can** proceed with local sandboxed manual verification (`03_manual_verification_checklist.md`) on Windows `127.0.0.1` right away, **prioritizing fixes for Items #1–#8 before any public download, remote internet exposure, or Play Store release.**

### 5. Prioritized Release-Validation Checklist
1. **[Blocker]** Fix `RemoteSecurityCoordinator.ts` Case C to require cryptographic/signed challenge or explicit pairing rather than arbitrary `mob_*` prefix enrollment.
2. **[Blocker]** Fix Android `AudioRecordEngine` / `VoiceSessionManager` chunk batching (buffer to 4,096 bytes) or backend framing alignment + re-test on physical Android device via `adb` + `gradle testDebugUnitTest`.
3. **[High]** Add `requireAuthenticatedClient` + RBAC checks to `/api/study/*`, `/api/voice/*`, `/api/ux/*`, `/api/proxy`, `/api/youtube-search`, and `/api/multimodal/*` GETs, and require credentials/pairing on `/api/security/session`.
4. **[High]** Add `backend/security/PendingToolConfirmationStore.ts` to `IntegrityMonitor.ts` `DEFAULT_MONITORED_PATHS` and fix `DesktopSecurityGate` lockout + exact passcode verification + `ToolOrchestrator` local/role checks.
5. **[High]** Fix `tools_search.py` `ToolError` import, remove hardcoded `"Sandeep"` from `BASE_INSTRUCTIONS`, and resolve the remaining Vitest assertions (`0` failed tests).
6. **[Release]** Configure production Authenticode certificate (`MYRAA_REQUIRE_WINDOWS_SIGNING=true`), rebuild & sign Windows installers, run interactive `MYRAA-Setup-1.0.0.exe` install/launch/uninstall check, and run `npm run test:external` with a live Gemini key.
