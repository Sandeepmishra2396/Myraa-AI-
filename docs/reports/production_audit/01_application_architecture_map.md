# MYRAA — Complete Application & Architecture Map

**Audit Date:** 2026-12-14  
**Repository:** `d:\SORA AI\Sora AI` (`myraa` v1.0.0, Mishtron Labs)  
**Audit Mode:** Strictly Read-Only (No production source code modified)

---

## 1. High-Level System Overview

MYRAA is a multi-platform, hybrid-runtime autonomous AI companion consisting of five major runtime tiers:

1. **Frontend SPA (`frontend/`):** React 19 + TypeScript + Vite 6 + Tailwind CSS v4 + Three.js (`@pixiv/three-vrm`) client running inside Chromium (via Electron `BrowserWindow`, a standard desktop web browser, or remote web/mobile mode).
2. **Core Node.js Backend (`backend/`):** Express 4 + `ws` WebSocket server (`backend/server.ts` & `backend/gateway/HttpGateway.ts`, compiled for production via `esbuild` into `dist/server.cjs`) managing Gemini Live sessions, 350 HTTP route registrations, memory/knowledge persistence, planning/DAG orchestration, multi-agent coordination, autonomous coding, study companion, proactive monitoring, and a multi-layered security & audit pipeline.
3. **Python Desktop Control Agent (`desktop_agent/`):** FastAPI + Uvicorn daemon (`127.0.0.1:8765`, packaged via PyInstaller into `agent_dist/myraa-agent/myraa-agent.exe`) executing 62 Windows OS automation handlers (applications, filesystem, clipboard, screenshots/OCR, Playwright Chromium browser via `DnsPinningProxy`, shell/Python execution, volume/brightness/power, Windows auto-start).
4. **Electron Desktop Shell (`electron/`):** Electron 43 (`asar: false`, `contextIsolation: true`, `nodeIntegration: false`) spawning the local Node backend (`ELECTRON_RUN_AS_NODE=1`) and `myraa-agent.exe`, managing the splash screen, main window (`1280x800`), floating companion widget (`320x380`), and authenticated IPC channels (`IpcSecurityGate.cjs`).
5. **Native Android Companion (`android/` & `platform/`):** Jetpack Compose (Kotlin, `minSdk 26`, `targetSdk 35`) application with hardware-backed Keystore (`EncryptedSharedPreferences`), foreground 16kHz/24kHz PCM audio service, OkHttp REST + WebSocket (`/live` standalone or `/remote-live` paired) clients, and Android Intent capability adapters.

```mermaid
flowchart TB
    subgraph Clients["Client Surfaces"]
        FE["Frontend SPA (React 19 / Vite)\nMain Shell, Floating PiP, Remote HUD"]
        EL["Electron Shell (electron/main.cjs)\nSplash, MainWindow, FloatingWindow, IpcSecurityGate"]
        AND["Android Companion (Jetpack Compose)\nStandalone / Paired Mode"]
    end

    subgraph Backend["Node.js Core Backend (backend/server.ts -> dist/server.cjs)"]
        HTTP["HttpGateway.ts (Express 4)\n350 Route Registrations"]
        WS["WebSocketServer\n/live (local) & /remote-live (paired)"]
        CONV["ConversationManager\nAudio Ring Buffer & Barge-In"]
        GSF["GeminiSessionFactory\n129 LIVE_TOOLS & Live API"]
        TO["ToolOrchestrator\nSole 129-Tool Security & Routing Gate"]
        SEC["Security Pipeline\nPolicy -> Risk -> Firewall -> Confirm -> OutputDLP -> Audit"]
        ORCH["Orchestration & Agents\nTaskOrchestrator, PlannerCoordinator, MultiAgentBrain,\nAutonomousCodingEngineer, SelfCorrection"]
        COG["Cognitive & Domain Engines\nGoverningMemoryGate, KnowledgeGraph, Research,\nStudy, Companion, Multimodal, Voice, Diagnostics"]
    end

    subgraph LocalOS["Local Windows Execution Tier"]
        TM["TaskManager.ts\n(61 DESKTOP_TOOLS RPC + Cancel)"]
        PY["Python desktop_agent (127.0.0.1:8765)\nFastAPI + 62 Handlers"]
        PW["Playwright Chromium + DnsPinningProxy"]
        WIN["Windows OS\nFS, Win32, PowerShell/CMD, Tesseract OCR"]
    end

    subgraph Cloud["External Services"]
        GEM["Google Gemini APIs\nLive Preview, Flash, Flash-Lite, Embeddings"]
        WEB["Public Web / DuckDuckGo\nSSRF-Guarded Fetch"]
        RENDER["Cloud Production Backend\nhttps://myraa-ai-q0h3.onrender.com"]
    end

    FE <-->|"REST / HTTP + Bearer / HttpOnly Cookies"| HTTP
    FE <-->|"WebSocket /live or /remote-live"| WS
    EL <-->|"Preload IPC (IpcSecurityGate)"| FE
    EL -->|"Spawns ELECTRON_RUN_AS_NODE=1"| HTTP
    EL -->|"Spawns myraa-agent.exe"| PY
    AND <-->|"HTTPS / WSS (/remote-live)"| RENDER
    AND <-->|"HTTPS / WSS (LAN/Cloud)"| HTTP
    WS <--> CONV <--> GSF <-->|"Bidirectional Audio/Video/ToolCalls"| GEM
    GSF --> TO
    TO <--> SEC
    TO -->|"9 UI Tools (WS toolCall)"| FE
    TO -->|"61 DESKTOP_TOOLS"| TM -->|"HTTP Bearer :8765"| PY
    TO -->|"59 In-Process Tools"| ORCH
    TO -->|"In-Process Tools"| COG
    PY --> PW --> WEB
    PY --> WIN
    COG -->|"SSRF-Safe Fetch"| WEB
    COG -->|"Embeddings / Extraction / Planning"| GEM
```

---

## 2. Complete Subsystem Map

| # | Subsystem | Primary Source Directory | Key Entry Classes / Singletons | Persistence / State Location |
|---|---|---|---|---|
| 1 | **HTTP Gateway & Server** | `backend/server.ts`, `backend/gateway/` | `startServer()`, `createHttpApp()`, `mountCompanionRoutes()`, `localLiveSessionRegistry` | `data/settings.json`, HTTP/WS sockets |
| 2 | **AI & Gemini Live** | `backend/ai/` | `GeminiSessionFactory`, `LIVE_TOOLS` (129), `prewarmInstructions()` | RAM session cache & instruction cache |
| 3 | **Conversation & Voice** | `backend/conversation/`, `backend/voice/`, `backend/personality/` | `ConversationManager`, `NaturalConversationEngine`, `BargeInController`, `VoiceSynthesizer`, `SpeechProsodyEngine`, `LanguageManager`, `PersonalityEngine`, `EmotionMoodAnalyzer` | `data/remote_session_snapshots.json`, `data/companion_persona.json`, `data/settings.json` |
| 4 | **Tool Routing & Capability** | `backend/tools/`, `backend/orchestrator/`, `backend/tasks/` | `ToolOrchestrator`, `CapabilityRegistry`, `IntentResolver`, `IntentCapabilityOrchestrator`, `TaskManager` (`callDesktopAgent`) | RAM session-project bindings |
| 5 | **Security & Governance** | `backend/security/`, `backend/security/separation/` | `SecurityPolicyEngine`, `SecurityRiskEngine`, `ToolExecutionFirewall`, `OutputDataFirewall`, `IdentityAuthManager`, `PermissionManager`, `LlmToolRateLimiter`, `DesktopSecurityGate`, `PendingToolConfirmationStore`, `SecretManager`, `SecurityAuditLogger`, `SecurityMonitor`, `SecurityAlertManager`, `ThreatContainmentManager`, `IntegrityMonitor`, `NetworkSecurityManager`, `RemoteSecurityCoordinator`, `AndroidSecurityManager`, `SecuritySeparationCoordinator` | `logs/security_audit.jsonl`, `data/secure_secrets.enc`, `data/secrets.json`, `data/remote_secret.key` |
| 6 | **Memory & Adaptive Brain** | `backend/memory/`, `backend/brain/` | `GoverningMemoryGate`, `ApprovalQueueStore`, `ApprovedMemoryPersistenceAdapter`, `MemoryStore`, `MemoryManager`, `MemorySearch`, `MemoryVectorIndex`, `MemoryConsolidationEngine`, `MemoryVersioning`, `SharedMemoryManager`, `CognitiveLearningCoordinator`, `CognitiveMemoryStore`, `AdaptivePromptSynthesizer`, `PromptKnowledgeExtractor` | `data/memories.json`, `data/memory_approval_queue.enc` (+`.bak`), `data/memory_vectors.json`, `data/memory_lifecycle_history.jsonl`, `data/shared_sync_idempotency.json`, `data/command_patterns.json` |
| 7 | **Knowledge Graph & RAG** | `backend/knowledge/` | `KnowledgeManager`, `KnowledgeGraphCoordinator`, `KnowledgeNodeStore`, `KnowledgeEdgeStore`, `VectorStore`, `EmbeddingEngine`, `PdfExtractor`, `Chunker`, `DocumentLearningBridge`, `WebSearchEngine` | `data/knowledge_graph.json`, `data/knowledge_vectors.json` |
| 8 | **Autonomous Research & Browser** | `backend/research/`, `backend/research/browser/` | `AdvancedResearchCoordinator`, `ResearchQueryPlanner`, `MultiSourceSearchEngine`, `SourceFetcher`, `EpistemicVerifier`, `ResearchMemoryBridge`, `BrowserIntelligenceCoordinator`, `KnowledgeProposalPipeline`, `SkillProposalManager`, `SelfImprovementEvaluator` | `data/research_sessions.json` (Skill/Improvement candidates in RAM `Map`) |
| 9 | **Autonomous Coding & Projects** | `backend/coding/`, `backend/projects/` | `AutonomousCodingEngineer`, `UnifiedDiffEngine`, `ChangeSetManager`, `EngineeringRunner`, `EvidenceCollector`, `GroundedDocsService`, `CodingMemoryService`, `ProjectManager`, `ProjectScanner`, `ProjectDetector`, `ProjectAstIndexer`, `ProjectSearch`, `ProjectGit`, `ProjectContinuityResolver`, `ProjectDecisionStore`, `ContextManager` | `data/projects.json`, `data/coding_changesets.json`, `data/project_decisions.json` |
| 10 | **Planner & Agentic DAG** | `backend/planner/`, `backend/explainability/` | `TaskOrchestrator`, `PlannerCoordinator`, `GoalParser`, `TaskPlanner`, `StepExecutor`, `CheckpointManager`, `CompletionVerifier`, `ResultEvaluator`, `RecoveryEngine`, `PlanStore`, `ExplainabilityService` | `data/agent_plans.json` |
| 11 | **Multi-Agent & Self-Correction** | `backend/multiagent/`, `backend/recovery/`, `backend/intelligence/` | `MultiAgentBrainCoordinator`, `AgentRouter`, `MultiAgentContextManager`, `MultiAgentCriticLoop`, `MultiAgentSecurityGate`, `PlannerAgent`, `ResearcherAgent`, `CoderAgent`, `CriticAgent`, `ExecutorAgent`, `VerifierAgent`, `SelfCorrectionCoordinator`, `RealRecoveryExecutor`, `RecoveryRiskGate`, `IntelligenceCoordinator`, `ContextFusionCoordinator` | In-memory traces + Brain/KG bridges |
| 12 | **Companion, Study, Multimodal & Proactive** | `backend/companion/`, `backend/study/`, `backend/multimodal/`, `backend/proactive/`, `backend/reminders/` | `CompanionCoordinator`, `TaskScheduler`, `NotificationManager`, `MobileProactiveManager`, `StudySessionManager`, `InteractiveTutor`, `CourseProfileManager`, `StudyProgressTracker`, `ScreenContextManager`, `OcrEngine`, `MultimodalFusionEngine`, `PredictiveContextCoordinator`, `ReminderService` *(unwired)* | `data/companion_tasks.json`, `data/companion_notifications.json`, `data/companion_preferences.json`, `data/academic_profile.json`, `data/study_progress.json`, `data/reminders.json` |
| 13 | **Remote, Cross-Device & Handoff** | `backend/remote/`, `backend/device/`, `backend/handoff/`, `backend/workflow/` | `EmergencyStopCoordinator`, `PairingManager`, `RemoteSessionManager`, `RemoteStore`, `RemoteCapabilityDispatcher`, `DeviceRegistry`, `RemoteBridge`, `AndroidCapabilityEngine`, `CrossDeviceWorkflowOrchestrator`, `SharedAccountMemoryManager`, `ProductionUxController`, `CrossDeviceHandoffManager`, `MobileWorkflowManager` | `data/remote_devices.json`, `data/remote_emergency_stop.json`, `data/remote_lost_devices.json`, `data/handoffs.json`, `data/account_sync_state.json` |
| 14 | **Diagnostics & Observability** | `backend/diagnostics/` | `BoundedLogStore`, `RuntimeMetricsRegistry`, `RuntimeHealthMonitor`, `CorrelationTracer` | `data/logs/app.log.json` (+`.1/.2/.3`), `commands.log`, `errors.log`, `startup.log` |
| 15 | **Frontend SPA & 3D Avatar** | `frontend/`, `public/` | `App.tsx`, `SidebarPanels.tsx`, `LiveContextPanel.tsx`, `ChatInterface.tsx`, `MemoryDashboard.tsx`, `ProjectsDashboard.tsx`, `ResearchWorkspace.tsx`, `AgentWorkspace.tsx`, `AgenticControlPlane.tsx`, `SettingsPanel.tsx`, `PersonalityStudio.tsx`, `BrowserAgent.tsx`, `FloatingAvatarApp.tsx`, `RemoteMobileApp.tsx`, `Avatar3DRenderer.tsx` | `localStorage` (`myraa.settings.v2`, `myraa_theme_mode`, `myraa_saved_research`, `myraa_session_meta`), RAM `secureTokenStore` |
| 16 | **Electron Desktop Shell** | `electron/` | `main.cjs`, `preload.cjs`, `IpcSecurityGate.cjs`, `splash.html`, `electron/scripts/*` | Electron `userData` (`MYRAA_USER_DATA_DIR`), `electron.log` |
| 17 | **Python Desktop Agent** | `desktop_agent/`, `run_agent.py` | FastAPI `app`, `registry.py` (`TOOLS`: 62), `DnsPinningProxy`, 13 `tools_*.py` modules | `~/Pictures/SoraScreenshots`, `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\Myraa` |
| 18 | **Android Companion** | `android/` | `MainActivity.kt`, `MyraaNavigation.kt`, `MyraaApiClient.kt`, `MyraaWebSocketClient.kt`, `SecureTokenStorage.kt`, `LiveAudioForegroundService.kt`, `VoiceSessionManager.kt`, `AndroidCapabilityAdapter.kt` | Android Keystore `EncryptedSharedPreferences` |
| 19 | **Platform Contracts** | `platform/` | `runtimeMode.ts`, `AndroidContract.ts`, `AndroidCapabilityDescriptors.ts` (129), `DesktopCapabilityAdapter.ts` | Static TS contracts |

---

## 3. Frontend-to-Backend Connections & Boundaries

### A. Entry Routing (`frontend/main.tsx`)
- `?mode=remote`, `/remote*`, `#remote` → `<RemoteMobileApp />`
- `?mode=floating`, `#floating` → `<FloatingAvatarApp />`
- Default → `<ApiKeyGate><App /></ApiKeyGate>` (`GET /api/config`, onboarding `POST /api/config/apikey`).

### B. Transport & Auth Mechanisms
1. **HTTP REST (`frontend/lib/controlPlaneClient.ts`, `frontend/App.tsx`, panel components):**
   - Base URL resolved via `platform/runtimeMode.ts` (`getBackendBaseUrl()`): `window.myraa.localBackendUrl` in Electron (`http://127.0.0.1:3000..3019`), else `window.location.origin`.
   - Operator sessions acquired via `POST /api/security/session` (`myraa_at_*` access token + `myraa_rf_*` refresh token). Tokens are stored in RAM (`secureTokenStore.ts`) and HttpOnly/SameSite=Strict cookies (`myraa_access_token`, `myraa_refresh_token`, `myraa_device_token`), with CSRF Origin/Referer/`Sec-Fetch-Site` enforcement on cookie mutations (`HttpGateway.ts:399-443`).
2. **WebSockets (`frontend/lib/audio.ts` → `backend/server.ts`):**
   - **Local Desktop / Browser (`/live`):** Loopback IP (`127.0.0.1` or `::1`), no `X-Forwarded-For`, loopback `Origin` (or omitted). Server mints frozen `local_sess_<uuid>` (`role: "standard"`, `isLocal: true`) via `LocalLiveSessionRegistry`.
   - **Remote / Mobile (`/remote-live`):** Authenticated via `Sec-WebSocket-Protocol: myraa-auth, <token>`. Non-local upgrades require `wss:` (`DataProtectionService.validateTransport`).
   - **Message Types:** Audio PCM16 (`{ audio }` — 16kHz input, 24kHz output), `{ type: "video", video }` (JPEG screen/camera frames), `{ type: "text", text }`, `{ type: "interrupted" }`, `{ type: "recreate_gemini" }`, `{ type: "ping" }` / `pong`, `toolCall` / `toolResponse`, `desktop_tool_call` / `desktop_tool_response`, `confirmation_required` / `confirm_decision` / `reject_decision`, `tool_confirmation_required` / `confirm_tool_action`, `memory_sync`, `companion_notification`, `emergency_stop`.
3. **Electron Preload IPC (`electron/preload.cjs` ↔ `electron/main.cjs`):**
   - Exposed identically as `window.myraa` and `window.electronAPI`.
   - `desktop:execute-tool` wrapped by `IpcSecurityGate.cjs` (`validateIpcSender` + `validateIpcPayload` + `checkDesktopGateAuthorization` against `/api/security/desktop-gate/status` before calling `127.0.0.1:8765/execute`).
   - Floating PiP IPC: `floating:open`, `floating:close`, `floating:toggle`, `floating:focus-main`, `floating:sync-state`, `floating:request-state`, `floating:toggle-mic`, `floating:set-always-on-top`, `floating:move-window`, `floating:context-menu`.

---

## 4. Agent-to-Tool Execution Pathways

MYRAA enforces distinct execution pathways depending on whether a call originates from Gemini Live, an autonomous task plan, the multi-agent brain, coding engineer, or self-correction:

```mermaid
flowchart LR
    subgraph EntryPoints["Execution Entry Points"]
        GL["Gemini Live Function Call\n(129 LIVE_TOOLS)"]
        TP["TaskPlan Step\n(PlannerCoordinator -> StepExecutor)"]
        MA["Multi-Agent Scenario C\n(MultiAgentBrainCoordinator)"]
        CE["Coding Request\n(AutonomousCodingEngineer)"]
        SC["Failure Recovery\n(SelfCorrectionCoordinator)"]
    end

    subgraph Gates["Authoritative Security Gates"]
        TO["ToolOrchestrator.dispatch()\nEmergencyStop -> RateLimit -> Policy -> Risk\n-> Confirmation -> OutputFirewall -> Audit"]
        TEF["ToolExecutionFirewall\n(Remote / CrossDevice / Workflow)"]
        MASG["MultiAgentSecurityGate\n(EmergencyStop + Lockdown + sora_conf_)"]
        CM["CheckpointManager\n(10m TTL, argsHash, Single-Use)"]
        CSM["ChangeSetManager\n(Actor-Bound Token + Patch SHA-256)"]
        RRG["RecoveryRiskGate\n(Protected Paths + sora_conf_)"]
    end

    subgraph Executors["Concrete Executors"]
        FEUI["Frontend WS Client\n(9 Holographic UI Tools)"]
        PYDA["Python desktop_agent :8765\n(61 DESKTOP_TOOLS via TaskManager)"]
        INP["In-Process TS Services\n(59 Tools: Project/Research/Study/etc.)"]
        ER["EngineeringRunner\n(shell:false: tsc, vitest, jest, pytest, eslint, ruff, build)"]
        DISK["UnifiedDiffEngine -> Disk Write\n(With Pre-Write Snapshots)"]
        EA["ExecutorAgent\n(code.runChecks / code.applyFix only)"]
    end

    GL --> TO
    TO -->|"9 tools"| FEUI
    TO -->|"61 tools (local / desktop companion)"| PYDA
    TO -->|"59 tools"| INP
    TO -.->|"Remote mobile mapped tools"| FEUI

    TP --> CM -->|"Approved"| PYDA
    TP --> CM -->|"Approved"| INP
    TP --> ER
    TP -->|"Remote capabilities"| TEF

    MA --> MASG --> EA
    EA --> ER
    EA --> CSM --> DISK

    CE --> CSM --> DISK
    CE --> ER

    SC --> RRG -->|"TOOL_DISPATCH / INSPECT_MANIFEST"| TO
    SC --> RRG -->|"RUN_ENGINEERING_CHECKS"| ER
    SC --> RRG -->|"ROLLBACK / PATCH"| CSM --> DISK
```

### Critical Pathway Invariants
1. **Sole Live Boundary:** `GeminiSessionFactory.ts` passes `LIVE_TOOLS` (129 tools) to Gemini Live and forwards all tool calls exclusively through `ToolOrchestrator.dispatchBatch()` / `dispatch()`.
2. **Batch Serialization:** `ToolOrchestrator.dispatchBatch()` serializes sequentially whenever any call in the batch is in `SEQUENTIAL_OR_STATEFUL_TOOLS`; purely read-only batches execute up to 4 concurrent calls (`BOUNDED_PARALLEL_READONLY_CONCURRENCY = 4`).
3. **No AI Self-Approval:** `confirmCheckpoint` is explicitly in `PLANNER_FORBIDDEN_META_TOOLS`, and `ToolOrchestrator.dispatch("confirmCheckpoint")` blocks AI invocation with `AI_SELF_APPROVAL_BLOCKED`.
4. **Canonical Security Chain:** `SecurityPolicyEngine` → `SecurityRiskEngine` → `ToolExecutionFirewall` (or inline policy+output firewall in `ToolOrchestrator`) → Confirmation (`sora_conf_` HMAC token or `PendingToolConfirmationStore` grant) → `OutputDataFirewall` → `SecurityAuditLogger` (SHA-256 hash-chained `logs/security_audit.jsonl`).

---

## 5. Internal Service Dependencies & API Boundaries

### A. HTTP & WebSocket API Boundaries
- **Express Routes (`backend/gateway/HttpGateway.ts` & `backend/server.ts`):** **350 route registrations** across 31 prefix groups (top groups: `/api/remote` 49, `/api/browser-intelligence` 34, `/api/security` 28, `/api/study` 28, `/api/knowledge` 25, `/api/companion` 22, `/api/ux` 20, `/api/projects` 15, `/api/coding` 15, `/api/voice` 12, `/api/memories` 11, `/api/planner` 10, `/api/research` 10, `/api/multimodal` 9, `/api/brain` 8, `/api/recovery` 8, `/api/conversation` 6, `/api/explain` 5, `/api/intelligence` 5, `/api/proactive` 5, `/api/multiagent` 4).
- **WebSocket Endpoints (`backend/server.ts`):** `/live` (trusted loopback) and `/remote-live` (paired token via `Sec-WebSocket-Protocol: myraa-auth, <token>`).
- **Python FastAPI (`desktop_agent/main.py` on `127.0.0.1:8765`):** 5 endpoints (`GET /health` unauthenticated; `GET /tools`, `POST /execute`, `POST /cancel`, `POST /browser/extract` requiring Bearer token via `secrets.compare_digest`).

### B. External Service Boundaries
1. **Google Gemini API (`@google/genai ^2.4.0`):**
   - Live Audio/Video/Tool session: `gemini-3.1-flash-live-preview`
   - Memory/Knowledge extraction & consolidation & Vision OCR fallback: `gemini-3.5-flash-lite`
   - Voice TTS synthesis: `gemini-2.0-flash`
   - Structured Dynamic Task Planning: `gemini-2.5-flash`
   - Semantic Vector Embeddings (256-dim): `gemini-embedding-001` (with deterministic offline lexical fallback)
2. **Outbound Web & Search:** `WebSearchEngine` (DuckDuckGo HTML) + `SourceFetcher` / `NetworkSecurityManager.fetchGuarded` + `PermissionManager.safeSsrfFetch` + Python `DnsPinningProxy` (blocks private/loopback/CGNAT/metadata IPs, restricted ports, and local suffixes).
3. **Cloud Relay:** `https://myraa-ai-q0h3.onrender.com` (default production URL for Electron cloud health probe and Android companion).

---

## 6. Persistent Data Locations

| Location | Format / Protection | Contents |
|---|---|---|
| `data/memories.json` | JSON (gated via `ApprovedMemoryPersistenceAdapter` ALS token) | Approved canonical user, project, coding & research memories |
| `data/memory_approval_queue.enc` (+ `.bak`) | AES-256-GCM encrypted JSON + SHA-256 envelope | Pending, approved, rejected & expired memory write proposals |
| `data/memory_vectors.json` | JSON sidecar (DLP-gated) | Semantic embedding vectors for memories |
| `data/memory_lifecycle_history.jsonl` | Append-only JSONL | Memory lifecycle audit transitions (archive, merge, rollback) |
| `data/knowledge_graph.json` | JSON | Nodes, typed edges, provenance & temporal confidence |
| `data/knowledge_vectors.json` | JSON | Chunked document & RAG embeddings |
| `data/agent_plans.json` | Atomic JSON (`MAX_STORED_PLANS = 50`) | TaskPlans, DAG steps, checkpoints (scrubbed of raw tokens), logs |
| `data/projects.json` | JSON | Registered workspaces, tasks, architecture scans |
| `data/coding_changesets.json` | JSON | ChangeSets, diff metadata, snapshot hashes |
| `data/project_decisions.json` | JSON | Architectural/project decisions awaiting or past confirmation |
| `data/research_sessions.json` | Atomic JSON (`40` session cap) | Persisted research plans, sources, `contentHash`, claims |
| `data/companion_tasks.json`, `companion_notifications.json`, `companion_preferences.json`, `companion_persona.json` | JSON | Background companion jobs, notifications, preferences, active persona |
| `data/academic_profile.json`, `study_progress.json` | JSON | Course profile, syllabus, study accuracy & session progress |
| `data/remote_devices.json`, `remote_emergency_stop.json`, `remote_lost_devices.json`, `remote_session_snapshots.json`, `handoffs.json`, `account_sync_state.json` | JSON | Paired devices, durable killswitch flag, lost device list, WS reconnect snapshots, handoffs |
| `data/settings.json`, `data/secrets.json`, `data/secure_secrets.enc`, `data/remote_secret.key` | Encrypted JSON / field-encrypted `desktopPasscode` / key file | App settings, local API keys, persistent server secret |
| `data/logs/app.log.json` (+`.1-.3`), `logs/security_audit.jsonl`, `commands.log`, `errors.log`, `startup.log` | Rotating redacted NDJSON & SHA-256 hash-chained JSONL | Runtime telemetry & tamper-evident security audit trail |
| Browser `localStorage` | Plaintext non-secret JSON only | `myraa.settings.v2`, `myraa_theme_mode`, `myraa_saved_research`, `myraa_session_meta` (auth tokens strictly RAM-only in `secureTokenStore.ts`) |
| Android Keystore | `EncryptedSharedPreferences` (AES-256-GCM) | Paired/operator bearer & refresh tokens, host/port, privacy flags |
| Windows Registry | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\Myraa` | Optional Windows login auto-start entry (`tools_startup.py`) |

---

## 7. Critical Execution Flows

### Flow 1: Application Startup & Shutdown (`electron/main.cjs` → `backend/server.ts`)
1. **Desktop Startup:** `electron/main.cjs` acquires single-instance lock → opens `splash.html` → finds free local port (`3000..3019`) → spawns `dist/server.cjs` via `ELECTRON_RUN_AS_NODE=1` → spawns `myraa-agent.exe` on `127.0.0.1:8765` with Bearer secret → probes `/health` on both → opens `mainWindow` (`1280x800`).
2. **Backend Startup (`server.ts`):** Prewarms system instructions → starts HTTP + `/live` & `/remote-live` WSS → probes Python desktop agent (`ensureDesktopAgent`) → starts `companionCoordinator` → initializes `emergencyStopCoordinator` → reconciles interrupted plans (`taskOrchestrator.reconcilePlansOnStartup()`, freezing modifying orphans and expiring old approved checkpoints) → initializes `knowledgeGraphCoordinator` → starts 20s remote WS heartbeat monitor.
3. **Shutdown:** `SIGINT`/`SIGTERM` stops `companionCoordinator`, closes active WS clients (`1001`), closes HTTP server (5s force timeout); Electron kills child PID trees (`taskkill /T /F`).

### Flow 2: Live Voice Turn & Tool Execution (`ConversationManager.ts` → `GeminiSessionFactory.ts` → `ToolOrchestrator.ts`)
1. Client streams 16kHz PCM16 Int16 frames (4,096 bytes / 5,464 Base64 chars) over `/live` or `/remote-live`; `ConversationManager` validates exact frame size (`validatePcmBase64Frame`) and routes to Gemini Live (`BoundedAudioRingBuffer` retains up to 24 frames during session rotation).
2. Gemini Live emits audio + transcriptions + `functionCalls` → `ToolOrchestrator.dispatchBatch()` → serializes stateful calls or runs up to 4 read-only calls in parallel.
3. Every call passes: `EmergencyStop` → Trusted `SecurityContext` → `LlmToolRateLimiter` → `SecurityPolicyEngine` (`LOCKDOWN`, `_disabledTools`, `SecurityRiskEngine`, RBAC, arg/SSRF/path validation, confirmation token) → interactive `PendingToolConfirmationStore` if confirmable local desktop tool → Executor (Frontend WS / Python Agent / TS Service) → `OutputDataFirewall` (DLP redaction) → `SecurityAuditLogger` → `session.sendToolResponse`.

### Flow 3: Governed Memory Write (`Prompt` / `Research` / `Coding` → `GoverningMemoryGate` → `MemoryStore`)
1. Candidate extraction (`PromptKnowledgeExtractor`, `ResearchMemoryBridge`, `CodingMemoryService`, or `saveCustomMemory`) submits `requestWrite()` to `GoverningMemoryGate` (runs DLP + prompt injection + dedup checks).
2. Proposal is encrypted and persisted to `data/memory_approval_queue.enc` (`HTTP 202 pending_approval`); AI cannot self-approve.
3. Authenticated human operator inspects diff preview in `MemoryDashboard` (`Pending Approvals`) or `ResearchWorkspace`, requests bound `confirmation-token` (plus step-up auth if sensitive category: `identity`, `credentials`, `behavior`, `command_pattern`), and submits `POST /api/companion/memory/requests/:id/approve`.
4. `ApprovedMemoryPersistenceAdapter` verifies HMAC `GovernanceProof` (60s TTL, single-use), snapshots previous version (`MemoryVersioning`), writes atomically to `data/memories.json`, logs to `memory_lifecycle_history.jsonl`, updates `memory_vectors.json`, and syncs `knowledge_graph.json`.

### Flow 4: Autonomous Coding Patch, Verification & Rollback (`AgentWorkspace.tsx` → `AutonomousCodingEngineer`)
1. User selects project (`POST /api/projects/active`), enters coding goal + target file + runners, clicks `"Analyze & Plan"` (`POST /api/coding/process`).
2. `AutonomousCodingEngineer` runs pre-check (`EngineeringRunner`), gathers AST/dependency/docs/memory context, generates diff via `CoderAgent` + `UnifiedDiffEngine`, creates a `ChangeSet` (`data/coding_changesets.json`), and returns redacted plan (no `approvalToken` in HTTP response).
3. User reviews diff in `Diff & Approval`, clicks `"Approve & Apply"` → issues actor-bound single-use token (`POST /api/coding/approval/issue` with `humanConfirmed: true`) → applies patch (`POST /api/coding/apply` via `ChangeSetManager`, taking pre-write disk snapshots).
4. User runs `"Run Verification"` (`POST /api/coding/verify` executing `tsc`/`vitest`/`jest`/`pytest`/`eslint`/`ruff`/`build` with `shell: false`) or `"Request Verified Rollback"` (`POST /api/coding/rollback/request` → `POST /api/coding/rollback`).
