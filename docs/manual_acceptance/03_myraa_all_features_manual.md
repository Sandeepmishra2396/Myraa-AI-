# MYRAA — Complete Features & Architecture Manual

> **Scope:** Desktop-only Windows architecture (`electron/main.cjs`, `backend/`, `frontend/`, `desktop_agent/`).  
> **Retired / Archived Notice:** Remote device pairing, Android-to-desktop control, `/remote-live` WebSocket, `?mode=remote`, mobile handoff, and retired `/api/remote/*` & `/api/ux/mobile|remote|handoff` endpoints are **NOT active desktop features** — they are explicitly listed in **Section L (RETIRED / ARCHIVED)** below.

---

## A. Core Desktop Application

| Feature | Exact UI Navigation | Backend / Shell Implementation | Details & Notes |
|---|---|---|---|
| **Onboarding / API Key Gate** | First launch overlay (`ApiKeyGate.tsx`) | `GET /api/config`, `POST /api/config/apikey` | Launch par check karta hai ki Gemini API key configured hai ya nahi; valid key server-side `data/secrets.json` mein save hoti hai (kabhi `localStorage` mein nahi). |
| **Home Dashboard & Visualizer** | `Sidebar → HOME` (default landing view) | `frontend/App.tsx`, `MyraaCoreVisualizer.tsx` | Live voice status, emotion glow, quick prompt bar (`"Type a prompt for MYRAA..."`), **`Talk to MYRAA...`** voice connect button, bottom dock (`Chat`, `Mic`, `Vision`, `Control Hub`, `Floating`). |
| **Sidebar Navigation** | Left sidebar (`toggle-navigation-btn`) | `frontend/components/SidebarPanels.tsx` | 9 primary workspaces: `HOME`, `CHAT`, `MEMORY`, `PROJECTS`, `RESEARCH`, `VISION`, `AGENTS`, `PLANS & DAG`, `CONTROL`, plus Settings shortcuts (`GENERAL`, `PERSONALITY`, `VOICE`, `SYSTEM`, `SECURITY`, `MEMORY`, `ABOUT`, `CONFIG`). |
| **Avatar System** | Main stage on `HOME` & Floating Companion | `frontend/components/AvatarRenderer.tsx`, `avatarState.ts` | Video-driven avatar (`idle`, `thinking`, `talking`) + emotion states (`neutral`, `happy`, `excited`, `curious`, `concerned`, `calm`). Note: `Avatar3DRenderer.tsx` (VRM) source mein maujood hai par `App.tsx` mein `avatarMode="video"` hardcoded hone se unreachable hai. |
| **Floating Companion (`?mode=floating`)** | `HOME` bottom dock → Floating PiP button (or Electron Tray menu) | `FloatingAvatarApp.tsx`, `electron/main.cjs`, `electron/preload.cjs` | Always-on-top draggable transparent mini avatar window; double-click main window focus karta hai; right-click context menu se mic toggle aur transparent background toggle milta hai. |
| **Slide-Over Chat** | `Sidebar → CHAT` or Bottom Dock → `Chat` | `ChatInterface.tsx`, `ConversationManager.ts` | Text prompt bhejna, drag-and-drop file attachments, transcript copy/clear, per-message Speak Aloud (`VoiceSynthesizer`) aur Copy. |
| **Voice Interaction & Controls** | `HOME` dock → **`Talk to MYRAA...`** / `Mic` mute button / `End` | `frontend/lib/audio.ts`, WebSocket `/live` | 16kHz PCM audio stream in -> 24kHz PCM audio stream out; real-time user & model captions. |
| **Theme & Settings (`CONFIG`)** | Top bar Moon/Sun icon (`toggle-theme-mode-btn`) & `Sidebar → CONFIG` | `SettingsPanel.tsx`, `settingsStore.ts`, `GET/POST /api/settings` | Light/Dark theme (`localStorage`), 7 settings tabs (`GENERAL`, `PERSONALITY`, `VOICE`, `SYSTEM`, `SECURITY`, `MEMORY`, `ABOUT`). Note: `changeBackground` tool glow theme badalta hai. |
| **Runtime Diagnostics & Live Context** | Top bar `runtime-status-pill`, `security-center-btn`, `toggle-live-context-btn` | `RuntimeStatusIndicator.tsx`, `LiveContextPanel.tsx`, `RuntimeObservability.ts` | Backend health, Python Desktop Agent (`8765`) online status, active app/project/file/task Live Context drawer (pause/refresh/clear + developer fusion diagnostics). |
| **Application Startup / Shutdown** | Desktop shortcut (`MYRAA.exe` / `npm run app`) & System Tray | `electron/main.cjs`, `backend/server.ts`, `TaskManager.ts` | Single-instance lock (`com.myraa.desktop`), dynamic port `3000..3019`, Node backend spawn (`ELECTRON_RUN_AS_NODE=1`), Python agent spawn (`127.0.0.1:8765`), max 3 auto-restarts on crash, clean `taskkill /T /F` on exit. |

---

## B. AI Intelligence

| Feature | Where Used | Source Modules | Details & Notes |
|---|---|---|---|
| **Gemini Live Duplex Streaming** | Voice & live text sessions (`/live`) | `backend/ai/GeminiSessionFactory.ts` | Model: `gemini-3.1-flash-live-preview` (`Modality.AUDIO`, `inputAudioTranscription`, `outputAudioTranscription`, `END_SENSITIVITY_HIGH`, `300ms` silence VAD, `ACTIVE_LIVE_TOOLS` = 126 tools). |
| **Multi-Model Task Routing** | Extraction, OCR, TTS, Planning, Embeddings | `PromptKnowledgeExtractor.ts`, `OcrEngine.ts`, `VoiceSynthesizer.ts`, `TaskPlanner.ts`, `EmbeddingEngine.ts` | Uses Gemini models for specialized tasks (`gemini-3.5-flash-lite`, `gemini-2.0-flash`, `gemini-2.5-flash`, `gemini-embedding-001` with deterministic FNV-1a offline embedding fallback). |
| **Context Management & Prompt Assembly** | Every session start + every completed user turn | `backend/projects/ContextManager.ts`, `GeminiSessionFactory.ts` (`getCachedInstructions`, `processCompletedLiveUserTurn`) | `BASE_INSTRUCTIONS` + budgeted memory block + Adaptive Context + Knowledge Graph + Cognitive adaptive prompt + Live Turn Context Card (`<<<UNTRUSTED_LIVE_TURN_CONTEXT>>>`). 90s scoped instruction cache. |
| **Prompt Instructions & Guardrails** | `BASE_INSTRUCTIONS` | `backend/projects/ContextManager.ts` | Greeting anti-tool guardrail, YouTube search vs play semantics, Desktop Security Gate protocol, coding tone rules, untrusted data fencing (`<<<UNTRUSTED_*>>>`). |
| **Language Handling (10 Languages)** | `CONFIG → VOICE` / `CONFIG → PERSONALITY` / Auto-detect | `backend/voice/LanguageManager.ts`, `LanguageProfile.ts`, `POST /api/voice/language` | Auto-detect + lock support for: `hindi`, `english`, `hinglish`, `bengali`, `bhojpuri`, `maithili`, `japanese`, `tamil`, `telugu`, `russian`. |
| **Personality Engine & Mood Analyzer** | `CONFIG → PERSONALITY` & per-turn dynamic alignment | `PersonalityEngine.ts`, `PersonalityModes.ts`, `EmotionMoodAnalyzer.ts`, `PromptComposer.ts` | 6 modes (`friendly`, `playful`, `caring`, `witty`, `professional`, `expressive`) + 6 traits (`warmth`, `humor`, `empathy`, `conciseness`, `formality`, `reactionFrequency`) + technical-turn auto-override to `professional`. |
| **Voice Generation & Prosody** | Live Gemini audio + Chat Speak Aloud | `VoicePersonalityConfig.ts`, `SpeechProsodyEngine.ts`, `VoiceSynthesizer.ts`, `SentenceQualityGate.ts` | 8 Gemini presets (`Aoede`, `Puck`, `Kore`, `Charon`, `Fenrir`, `Leda`, `Orus`, `Zephyr`), rate/pitch prosody hints, procedural PCM fallback if TTS API unavailable. |
| **Conversation Management & Rotation** | WebSocket `/live` lifecycle | `ConversationManager.ts`, `NaturalConversationEngine.ts`, `FollowUpIntentResolver.ts`, `ConversationEntityTracker.ts` | Handles GoAway rotation, 24-frame `BoundedAudioRingBuffer`, follow-up intent resolution, mid-session rotation on project/persona change. |
| **Barge-In Interruption** | Speaking while MYRAA is talking | `BargeInController.ts`, `GeminiSessionFactory.ts`, `audio.ts` | Immediately halts audio playback on `serverContent.interrupted` and emits `transcription_final` (`interrupted: true`). |

---

## C. Memory & Brain

| Feature | Exact UI Navigation | Source Modules | Details & Notes |
|---|---|---|---|
| **Persistent Long-Term Memory** | `Sidebar → MEMORY → Committed Memories` | `MemoryStore.ts`, `MemoryManager.ts`, `ApprovedMemoryPersistenceAdapter.ts` | Stored in `data/memories.json` + vector index `data/memory_vectors.json`. Categories: `identity`, `preference`, `skill`, `goal`, `project`, `task`, `decision`, `relationship`, `emotional`, `behavior`, `fact`. |
| **RAM Temporary Memory (`RAM Temp`)** | `Sidebar → MEMORY → Learn & Ingest → RAM Temp` | `SessionContextManager.ts`, `GET/DELETE /api/brain/temporary-learnings` | Session-scoped RAM-only storage (expires automatically; never written to `memories.json`). |
| **Prompt Learn** | `Sidebar → MEMORY → Learn & Ingest → Prompt Learn` | `CognitiveLearningCoordinator.ts`, `LearningSignalDetector.ts`, `PromptKnowledgeExtractor.ts`, `POST /api/brain/learn` | Extracts structured preferences/facts from natural-language utterances (`"Remember that I prefer TypeScript"`), checks duplicates/contradictions, submits to approval queue (`HTTP 202`). |
| **Memory Proposals & Human Approval** | `Sidebar → MEMORY → Pending Approvals` (and `CONTROL → Memory Approvals`) | `GoverningMemoryGate.ts`, `ApprovalQueueStore.ts`, `MemoryApprovalDashboard.tsx` | AES-256-GCM encrypted `data/memory_approval_queue.enc` (+`.bak`). Single-use bound `oneTimeToken` + HMAC `GovernanceProof`. Sensitive categories (`identity`, `credentials`, `behavior`, `command_pattern`) require Step-Up PIN (`/api/security/step-up/verify`). |
| **Memory Search & Adaptive Retrieval** | `MEMORY → Committed Memories` search bar + `Learn & Ingest → Verify Retrieval` | `MemorySearch.ts`, `MemoryVectorIndex.ts`, `AdaptiveContextRetriever.ts` | 10-signal hybrid search + semantic vector retrieval + project isolation (`strict_project_only` vs `include_owner_global`). |
| **Knowledge Graph** | Synced automatically; inspected via `AGENTS → Rollback & Memory` & `RESEARCH` | `KnowledgeGraphCoordinator.ts`, `KnowledgeNodeStore.ts`, `KnowledgeEdgeStore.ts`, `KnowledgeGraphTemporalEngine.ts` | Persisted in `data/knowledge_graph.json`. Links entities/projects/memories/research/fixes (`SUPPORTED_BY`, `CONTRADICTS`, `FIXED_BY`, `VERIFIED_BY`) with temporal decay & provenance. |
| **Document Ingestion** | `Sidebar → MEMORY → Learn & Ingest → Document Ingest` | `DocumentLearningBridge.ts`, `PdfExtractor.ts`, `Chunker.ts`, `ContentExtractor.ts` | Supports Upload File, Local File Path, URL Fetch (`.md`, `.txt`, code, `.pdf`); creates governed memory proposals + vector chunks. |
| **Memory Versioning & Rollback** | `MEMORY → Committed Memories` → card **`History`** button | `MemoryVersioning.ts`, `MemoryLifecycleHistory.ts` | Keeps up to 10 SHA-256 snapshots per memory; supports version diff compare and governed rollback proposals (`POST /api/memories/:id/rollback`). |
| **Cognitive Learning** | Automatic background on turns + `Prompt Learn` | `backend/brain/*` (`DeduplicationEngine`, `ContradictionResolver`, `PreferenceExtractor`, `AdaptivePromptSynthesizer`) | Detects conflicts/duplicates, extracts preferences, synthesizes adaptive prompt hints — always gated by `GoverningMemoryGate` for permanent writes. |

---

## D. Research

| Feature | Exact UI Navigation | Source Modules | Details & Notes |
|---|---|---|---|
| **Autonomous Epistemic Research** | `Sidebar → RESEARCH` (or voice `researchWeb`) | `AdvancedResearchCoordinator.ts`, `ResearchWorkspace.tsx`, `POST /api/research/query` | Multi-stage pipeline: Query Planner -> Search -> Source Fetch -> Duplicate Detection -> Claim Extraction -> Cross-Check -> Epistemic Verification -> Synthesis. |
| **Research Planner & Scope Controls** | `RESEARCH` header → Project dropdown, `Filters` (`Max Sources`, `Official Documentation Only`, `Query Refinement`) | `ResearchQueryPlanner.ts` | Supports `quick` / `standard` / `deep` depth, domain allowlists, and `requireOfficial` enforcement before fetch. |
| **Browser Search & Source Fetching** | Automatic during research (`Sources` tab) | `MultiSourceSearchEngine.ts`, `SourceFetcher.ts`, `SourceReliabilityEngine.ts`, `safeSsrfFetch` | Live DuckDuckGo HTML search + SSRF-safe HTML text/metadata extraction (`author`, `publishedAt`, `contentHash`). |
| **Claim Verification & Contradictions** | `RESEARCH → Claims` tab (filter by status/search) | `ResearchClaimExtractor.ts`, `CrossCheckEngine.ts`, `ContradictionDetector.ts`, `EpistemicVerifier.ts` | Labels claims as `FACT`, `INFERENCE`, `HYPOTHESIS`, `VERIFIED_CONCLUSION`, or `CORROBORATED` and surfaces contradictions. |
| **Research Reports & Dossier Export** | `RESEARCH → Overview & Summary` → **`Export Dossier`** (Copy / Download Markdown) | `ResearchSynthesisEngine.ts`, `ResearchWorkspace.tsx` | Generates structured Markdown research report with citations, confidence, and uncertainties. |
| **Research History & Bookmarks** | `RESEARCH → Session History` & `Saved / Bookmarks` tabs | `data/research_sessions.json` (40-session cap), `localStorage` (`myraa_saved_research`) | Reload past research sessions or bookmark verified claims locally. |
| **Research-to-Memory Proposals & Freshness** | `RESEARCH → Memory Proposals` tab + **`Propose Verified to Memory`**, **`Check Freshness`**, **`Propose Re-Verification`** | `ResearchMemoryBridge.ts`, `GoverningMemoryGate.ts` | Only verified/corroborated, non-contradicted claims (`reliability >= 0.7`) can be proposed to `GoverningMemoryGate` for human approval. |

---

## E. Coding Intelligence

| Feature | Exact UI Navigation | Source Modules | Details & Notes |
|---|---|---|---|
| **Project Scanning & Detection** | `Sidebar → PROJECTS → Projects → Analyze Project` | `ProjectScanner.ts`, `ProjectDetector.ts`, `ProjectSubsystemDetector.ts` | Scans directory tree, detects Node/TS/Python/React/Vite/Electron frameworks and entry points. |
| **Code Search, File Reading & AST Indexing** | `PROJECTS → Architecture`, `AGENTS`, or voice (`analyzeProject`, `searchProjectCode`, `readFile`) | `ProjectAstIndexer.ts`, `ProjectSearch.ts`, `ProjectManager.ts` | TypeScript Compiler API + Python `ast` symbol indexing, circular dependency detection, symbol reference search. |
| **Code Modification & Unified Diff** | `Sidebar → AGENTS → Workspace & Plan` (`Preview Diff`) & `Diff & Approval` | `AutonomousCodingEngineer.ts`, `UnifiedDiffEngine.ts`, `ChangeSetManager.ts` | Multi-file/multi-hunk unified diff generation, dry-run conflict check, pre-write SHA-256 snapshots (`data/coding_changesets.json`). |
| **Patch Approval & Rollback** | `AGENTS → Diff & Approval` (`Approve & Apply` -> `Confirm & Execute Patch`) & `Rollback & Memory` (`Request Verified Rollback`) | `ChangeSetManager.ts`, `HttpGateway.ts` (`/api/coding/*`) | Human-confirmed single-use `approvalToken` (`cs_tok_...`) & `rollbackToken`; SHA-256 post-restore verification. |
| **Build / Test / Lint Execution** | `AGENTS → Test & Verify` (`Run Verification`) | `EngineeringRunner.ts` | `shell: false` execution of 7 runners: `tsc`, `vitest`, `jest`, `pytest`, `eslint`, `ruff`, `build`. Never fabricates pass results (`UNVERIFIED` if not executed). |
| **Self-Correction (Coding)** | `AGENTS → Test & Verify → Self-Correct Diagnose` | `AutonomousCodingEngineer.ts`, `SelfCorrectionCoordinator.ts` | Bounded diagnosis/replanning (`MAX_CODING_DIAGNOSIS_RETRIES = 2`), failure classification, repeated-failure halt. |
| **Coding Memory & Grounded Docs** | `AGENTS → Rollback & Memory` (`Check Docs & Manifest Versions`, `Propose Memory`) | `CodingMemoryService.ts`, `GroundedDocsService.ts`, `KnowledgeGraphCodingBridge.ts` | Compares official docs against installed `package.json`/`requirements.txt` versions; proposes verified fixes/decisions to `GoverningMemoryGate`. |

---

## F. Agentic Intelligence

| Feature | Exact UI Navigation | Source Modules | Details & Notes |
|---|---|---|---|
| **Goal Understanding & Decomposition** | `Sidebar → PLANS & DAG` (or voice `planTask`) | `GoalParser.ts`, `TaskPlanner.ts`, `PlannerAgent.ts` | Parses objective, category, target files, complexity, requested runners, and decomposes into subtasks/DAG steps. |
| **DAG Execution & Dependency Validation** | `PLANS & DAG → DAG & Waves` | `TaskOrchestrator.ts`, `PlannerCoordinator.ts`, `CriticAgent.ts` | Kahn topological sort, cycle rejection, max 50 steps, max 20 dependencies per step. |
| **Agent Delegation & Tool Selection** | Backend `POST /api/multiagent/orchestrate` & `TaskPlanner` | `MultiAgentBrainCoordinator.ts`, `AgentRouter.ts`, `CapabilityRegistry.ts` | Deterministically routes across `Planner`, `Researcher`, `Coder`, `Critic`, `Executor`, `Verifier`. |
| **Parallel Execution & Execution Budgets** | Automatic during `executePlan` & `dispatchBatch` | `TaskOrchestrator.ts`, `ToolOrchestrator.ts` | Read-only waves run in parallel (`maxParallelSteps = 3..5`, batch read-only = 4); modifying steps run strictly serialized. Default budget: `50` steps, `120` tool calls, `180s` wall clock, `12` retries. |
| **Human Checkpoints & Cancellation** | `PLANS & DAG` (`Pause`, `Resume`, `Cancel Plan`, Checkpoint `Approve`/`Reject`) | `CheckpointManager.ts`, `PendingToolConfirmationStore.ts` | SHA-256 `argsHash`-bound single-use checkpoints (10-min TTL). Cancelling aborts `AbortSignal` & subprocesses. |
| **Restart Recovery, Classification & Real Recovery** | `PLANS & DAG → Budget & Recovery` (`Reconcile / Recover`) | `TaskOrchestrator.reconcilePlansOnStartup()`, `SelfCorrectionCoordinator.ts`, `RealRecoveryExecutor.ts`, `RecoveryEngine.ts` | Quarantines interrupted modifying steps as `outcome_unknown` / `recovery_required` on restart; classifies failures & runs 7 governed recovery strategies. |
| **Completion Verification & Explainability** | `PLANS & DAG → Explainability & Decisions` (`Verify (Read-Only)`) | `CompletionVerifier.ts`, `ExplainabilityService.ts`, `ExplainabilityEvidenceReader.ts` | Separates `VERIFIED`, `UNVERIFIED`, `STALE`, `CONFLICTING`, `BLOCKED` facts and runtime vs LLM-proposal explanations. |
| **Agentic Control Plane** | `Sidebar → PLANS & DAG` | `AgenticControlPlane.tsx`, `controlPlaneClient.ts` | Full governance console with plan list, filters, DAG wave view, explainability, budget/recovery, audit evidence, and Emergency Stop. |

---

## G. Desktop OS Automation

| Feature | How to Trigger | Source Modules | Details & Notes |
|---|---|---|---|
| **Opening Apps & VS Code** | Voice/Chat (`openApplication`, `openInVsCode`) | `desktop_agent/tools_applications.py` | Launches VS Code (with optional `-n` new window), Cursor, Chrome, Edge, Notepad, Calculator, Explorer, Task Manager, Terminal, etc. |
| **File Manager & File Operations** | Voice/Chat (`openFolder`, `openFile`, `listFiles`, `searchFiles`, `createFile`, `modifyFile`, `renameFile`, `moveFile`, `deleteFile`) | `desktop_agent/tools_files.py` | Explorer shortcuts (`desktop`, `d drive`, etc.), safe search (skips `.git`/`node_modules`), Recycle Bin default delete, mandatory confirmation on writes. |
| **Clipboard & Screenshots** | Voice/Chat (`copySelected`, `pasteClipboard`, `getClipboard`, `clearClipboard`, `takeScreenshot`, `saveScreenshot`) | `tools_clipboard.py`, `tools_screenshot.py` | `Ctrl+C`/`Ctrl+V` helpers, screen capture, `Pictures/SoraScreenshots` save. |
| **Screen Reading (OCR)** | Voice/Chat (`analyzeScreenshot`, `readScreen`) | `tools_screenshot.py`, `OcrEngine.ts` | Tesseract OCR extraction (requires Tesseract installed on Windows). |
| **Browser Automation** | Voice/Chat (`browser*` Holographic [8] & `desktopBrowser*` Playwright [11] & `openWebsite`/`search*` [5]) | `BrowserAgent.tsx`, `tools_browser.py`, `tools_websites.py`, `tools_search.py` | Supports Holographic web portal, default Windows browser, and real Playwright Chromium automation. |
| **Terminal, PowerShell & Python Execution** | Voice/Chat (`runShellCommand`, `createPythonFile`, `writeCodeFile`, `createProjectFolder`, `runPythonScript`) | `tools_coding.py` | PowerShell runs with `-ExecutionPolicy Bypass`; command chaining & destructive shell patterns blocked; human confirmation required. |
| **Volume, Brightness, Windows & Power** | Voice/Chat (`volume*`, `setVolume`, `muteToggle`, `brightness*`, `setBrightness`, `*Window`, `switchApplication`, `requestPowerAction`/`executePowerAction`) | `tools_pc.py`, `tools_windows.py`, `tools_system.py` | Audio (`pycaw`), display brightness (WMI), window focus/min/max/close, 2-step token-gated shutdown/restart/sleep/lock. |
| **Desktop Security Gate** | Voice (`requestDesktopControl`, `unlockDesktopControl`) & `CONFIG → SECURITY` | `DesktopSecurityGate.ts`, `SettingsPanel.tsx` | Always `LOCKED` on every new session start; blocks all 62 Python desktop tools until user speaks/verifies passcode. |

---

## H. Voice, Vision & Multimodal

| Feature | Exact UI Navigation | Source Modules | Details & Notes |
|---|---|---|---|
| **Microphone & Voice Output** | `HOME` dock → **`Talk to MYRAA...`**, `CONFIG → VOICE` | `frontend/lib/audio.ts`, `VoiceSynthesizer.ts` | Mic device selector, duplex PCM streaming, Chat message Speak Aloud. |
| **Language Settings** | `CONFIG → VOICE` & `CONFIG → PERSONALITY` | `LanguageManager.ts`, `SettingsPanel.tsx` | Auto-detect + 10 explicit languages. |
| **Wake-Word Detection** | `CONFIG → VOICE → WAKE WORD DETECTION` | `frontend/lib/wakeWord.ts`, `SettingsPanel.tsx` | Browser Web Speech API (`hey myraa` default, configurable phrase & sensitivity 0–100%). Note: requires active app + mic permission + Web Speech API support. |
| **Screen Sharing & Continuous Perception** | `Sidebar → VISION` (`VisionModal.tsx`) or `HOME` dock → `Vision` | `App.tsx`, `VisionModal.tsx`, `ScreenContextManager.ts` | Streams compressed frames (max 960px) to Gemini Live; continuous background OCR/context loop disabled by default; Privacy Shield blocks sensitive windows. |
| **Active Window, Visual Code & Document Understanding** | Voice/Chat (`getActiveWindowContext`, `analyzeVisualCode`, `extractDocumentContent`, `getContextAwareSuggestions`) | `backend/multimodal/*` | Fuses active window, OCR, compiler errors, and workspace documents into context suggestions. |

---

## I. Study & Learning

| Feature | How Accessed | Source Modules | Details & Notes |
|---|---|---|---|
| **Study Companion & Document Learning** | **Voice/Chat (`loadStudyDocument`, `trackStudyPage`, `explainStudySection`, `detectStudyQuestions`, `analyzeStudyDiagram`) or HTTP `/api/study/*`** | `StudySessionManager.ts`, `StudyDocumentEngine.ts`, `TeachingEngine.ts`, `QuestionParser.ts`, `DiagramAnalyzer.ts` | **No dedicated React sidebar tab exists in UI**; operates via Gemini Live tools & backend REST APIs. |
| **Course Profile & Syllabus** | Voice/Chat (`configureCourseProfile`, `manageSyllabus`, `generatePersonalizedStudyPlan`, `manageDailyStudySession`) | `CourseProfileManager.ts` | Stores course, semester, target exam, subjects, syllabus chapter completion, and daily study targets. |
| **Interactive Tutor & Progress** | Voice/Chat (`setInteractiveTutorMode`, `submitStudentAnswer`, `startRevisionSession`, `getStudyProgress`, `getAcademicProgress`, `getStudyRecommendations`) | `InteractiveTutor.ts`, `StudyProgressTracker.ts` | Timed Exam, Viva, Practice, and Weak-Topic Revision modes with exam readiness scoring. |
| **Study Research & Video Discovery** | Voice/Chat (`researchStudyTopic`, `discoverStudyVideos`, `analyzePreviousQuestions`) | `StudyResearchEngine.ts` | Fenced academic search, YouTube educational lecture discovery, previous paper high-yield analysis. |

---

## J. Security

| Feature | Exact UI Navigation / Where Enforced | Source Modules | Details & Notes |
|---|---|---|---|
| **Authentication & Sessions** | Automatic local operator session (`POST /api/security/session`, `GET /api/security/session/whoami`) + Step-Up PIN (`POST /api/security/step-up/verify`) | `IdentityAuthManager.ts`, `HttpGateway.ts`, `secureTokenStore.ts` | Tokens held strictly in RAM (`secureTokenStore.ts`, never `localStorage`), HttpOnly cookies, CSRF Origin checks. |
| **RBAC & Policy Engine** | Enforced on every tool & HTTP call; viewed in `PLANS & DAG` & `CONTROL` | `SecurityPolicyEngine.ts`, `PermissionManager.ts` | 4 roles (`admin`, `standard`, `read_only`, `guest`); 4 modes (`BALANCED`, `STRICT`, `PARANOID`, `LOCKDOWN`). |
| **SecurityRiskEngine & Tool Firewall** | Automatic pre-dispatch gate | `SecurityRiskEngine.ts`, `ToolExecutionFirewall.ts`, `LlmToolRateLimiter.ts` | 4 risk tiers (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`); blocks malicious shell flags (`score = 100`), protected paths (`score = 95`), rate-limit bursts. |
| **Confirmation Workflow & Cryptographic Tokens** | `DecisionConfirmationModal.tsx` (in-chat/UI) & `MemoryApprovalDashboard` | `PendingToolConfirmationStore.ts`, `SecurityPolicyEngine.ts` | HMAC-SHA256 `sora_conf_` tokens bound to `processBootId`, `sessionId`, `identityId`, `toolName`, and canonical `argsHash`; single-use; 2-min TTL. |
| **OutputDataFirewall (DLP) & ContentSanitizer (SSRF/Injection)** | Automatic on tool results, web/doc ingestion, logs | `OutputDataFirewall.ts`, `ContentSanitizer.ts`, `NetworkSecurityManager.ts`, `desktop_agent/egress_proxy.py` | Redacts `AIza*`, `sk-*`, `Bearer *`, `myraa_*`, `sora_conf_*`, PEM keys; fences untrusted external text; blocks loopback/private/metadata SSRF. |
| **Emergency Stop & Security Lockdown** | `Sidebar → CONTROL → Security`, `PLANS & DAG`, `CONFIG → SECURITY → Safe Halt`, or voice `triggerEmergencyStop` | `EmergencyStopCoordinator.ts`, `ThreatContainmentManager.ts`, `IntegrityMonitor.ts` | Persists `data/remote_emergency_stop.json`; halts all tools/plans/tasks; `resetEmergencyStop` & `resetLockdown` restricted to human operators. |
| **Audit History & Desktop Security Gate** | `PLANS & DAG → Audit Evidence`, `CONFIG → SECURITY` | `SecurityAuditLogger.ts` (`logs/security_audit.jsonl`), `DesktopSecurityGate.ts` | Hash-chained audit log + AES-256-GCM encrypted `desktopPasscode` (`data/settings.json`), per-run session lock. |

---

## K. Other Discovered Systems

- **Proactive Companion (`backend/companion/*`):** Background read-only monitors (`ProjectMonitor`, `GitMonitor`, `DeploymentMonitor`, `TaskScheduler`, `NotificationManager`, `EventBus`) with quiet hours & voice alerts.
- **Context Fusion & Intelligence (`backend/intelligence/*`, `backend/multimodal/MultimodalFusionEngine.ts`):** `ContextFusionEngine`, `ContextFreshnessManager`, `ContextConflictResolver`, `SituationUnderstandingEngine`, `GoalResolver`, `ReferenceResolver`, `DecisionEngine` — surfaced in top-bar `LiveContextPanel`.
- **Explainability Subsystem (`backend/explainability/*`):** Separates verified evidence from LLM proposals and stale/conflicting data (`GET /api/explain/plans*`, `POST /api/explain/memory-retrieval`).
- **Security Separation Boundary (`backend/security/separation/*`):** `SecuritySeparationCoordinator` (`/api/security/separation/*`) isolating AI proposals from security authority & execution adapter.
- **Electron IPC Security Gate (`electron/IpcSecurityGate.cjs`):** Validates renderer frame origin, `webContents.id`, prototype pollution, and desktop gate before Electron IPC actions.
- **Reminders Subsystem (`backend/reminders/*`):** Source files exist (`ReminderService`, `ReminderScheduler`, `ReminderStore`, `ReminderGovernance`, `ReminderDeliveryManager`), **but are UNWIRED** from `server.ts`, `HttpGateway.ts`, `LIVE_TOOLS`, and frontend UI.

---

## L. RETIRED / ARCHIVED Features (Not Active in Desktop-Only Mode)

> **Warning for Manual Testing:** Niche listed features **active desktop capabilities nahi hain**. Inhe test karne par `410 REMOTE_FEATURE_RETIRED` ya disabled behavior aana **expected aur correct** hai:

1. **Android Companion App (`android/**`):** **ARCHIVED (`ANDROID_ARCHIVE`)** — Not built or connected in desktop-only mode.
2. **Cross-Device Platform Contracts (`platform/android/*`, `platform/capabilities/RemoteSessionCapability.ts`, `platform/runtimeMode.ts`):** **ARCHIVED** — Excluded from production desktop bundle.
3. **Remote Pairing & Device Management Tools (`generateDevicePairCode`, `listRemoteDevices`, `revokeRemoteDevice`):** **RETIRED** — Excluded from `ACTIVE_LIVE_TOOLS` (126) and fail-closed blocked in `ToolOrchestrator`.
4. **Remote WebSocket (`/remote-live`):** **RETIRED (`410 Gone`)** — Rejected before upgrade in `backend/server.ts`.
5. **Remote UI Surfaces (`?mode=remote`, `/remote`, `#remote`, `RemoteMobileApp.tsx`, `CloudPairingModal.tsx`, `Mobile UX` tab, `Cloud Companion Device` card):** **RETIRED** — Replaced by fail-closed `RetiredRemoteNotice` (`REMOTE_FEATURE_RETIRED`).
6. **46 Remote HTTP Routes (`/api/remote/*` except `/api/remote/emergency-stop*`) & 12 Mobile/Handoff UX Routes (`/api/ux/mobile/*`, `/api/ux/remote/*`, `/api/ux/handoff`, `/api/ux/account/auth`):** **RETIRED (`410 REMOTE_FEATURE_RETIRED`)** in `HttpGateway.ts`.
7. **Dormant Remote Backend Modules:** `PairingManager`, `RemoteCapabilityDispatcher`, `backend/handoff/*`, `MobileWorkflowManager`, `MobileProactiveManager`, `AndroidCapabilityEngine`, `CrossDeviceWorkflowOrchestrator`, `RemoteBridge`, `SharedAccountMemoryManager` — retained dormant on disk, unreachable via active routes.
