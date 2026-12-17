# MYRAA — Advanced Multimodal AI Personal Assistant

[![Node.js](https://img.shields.io/badge/Node.js-v20%20%7C%20v22-green.svg)](https://nodejs.org/)
[![React](https://img.shields.io/badge/React-19-blue.svg)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-blue.svg)](https://www.typescriptlang.org/)
[![Python](https://img.shields.io/badge/Python-3.11+-yellow.svg)](https://www.python.org/)
[![Electron](https://img.shields.io/badge/Electron-Desktop-47848F.svg)](https://www.electronjs.org/)
[![Gemini Live](https://img.shields.io/badge/AI-Google%20Gemini%20Live-8E75C2.svg)](https://ai.google.dev/)
[![License](https://img.shields.io/badge/License-Proprietary-red.svg)](#license)

> **MYRAA** is a production-grade, multimodal, proactive personal AI assistant operating seamlessly across Windows Desktop and an Android Companion application. Powered by Google Gemini Live with low-latency full-duplex conversational audio, interactive 3D VRM avatar visualization, native local operating system automation, autonomous multi-step task planning, and governed long-term memory.

---

## 🌟 Key Highlights

- 🎙️ **Full-Duplex Live Voice**: Real-time bidirectional voice streaming with natural turn-taking, speech prosody management, audio interruption detection, and raw PCM streaming over WebSockets.
- 🧑‍🎨 **Interactive Holographic Avatar**: State-synchronized avatar animations (`idle.mp4`, `thinking.mp4`, `speaking.mp4`) driven by a centralized priority state resolver (`resolveAvatarAnimationState`), plus real-time lip-sync, facial expressions, and dynamic visualizer powered by React 19, Three.js, and VRM 3D models.
- 🧭 **Unified Responsive Dashboard & Live Context**: Shared `max-w-7xl` Neural Glass grid aligning Header, compact `Navigation` & `Settings` sidebars (with mobile overlay drawer), central 16:9 Avatar Stage, `LiveContextPanel` (with collapsible `Developer Details` and real OS foreground app tracking), and unified bottom Voice/Chat/Vision/Screen dock.
- 🖥️ **Native Windows Desktop Agent**: High-performance Python FastAPI service (`127.0.0.1:8765`) enabling deep OS automation — launch apps, manage windows, browse files, and control PC hardware settings.
- 🧠 **Governed Long-Term Memory & Knowledge Graph**: 4-tier acyclic memory governance (`GoverningMemoryGate` → `ApprovedMemoryPersistenceAdapter` → `MemoryStore`) backed by atomic file persistence (`memories.json`), encrypted durable approval queue (`memory_approval_queue.enc`), cryptographic HMAC-SHA256 `GovernanceProof` tokens, append-only lifecycle history (`memory_lifecycle_history.jsonl`), bounded immutable version snapshots (`MemoryVersioning`) with governed `ROLLBACK` proposals, multilingual hybrid vector search (`memory_vectors.json` with `gemini-embedding-001` + `deterministic_fallback`), and a scoped Personal Knowledge Graph (`knowledge_graph.json`).
- 📚 **Prompt-Based Knowledge Learning & Document Ingestion (Phase 14)**: Explicit EN/HI/Hinglish learning intent detection (`LearningSignalDetector`), volatile RAM-only temporary session rules (`SessionContextManager`), schema-validated atomic multi-candidate extraction (`PromptKnowledgeExtractor`) across 8 unified knowledge categories, safe Markdown/TXT/PDF/code document ingestion (`DocumentLearningBridge` with SSRF, path-traversal, magic-byte, DLP & injection checks), operator proposal editing with Before/After diff & conflict review (`MemoryApprovalDashboard`), strict project-isolated retrieval (`MemorySearch`), and a unified **Learn & Ingest** UI (`KnowledgeLearningPanel`).
- 📱 **Android Companion & Cross-Device Governance**: Native Kotlin & Jetpack Compose mobile companion offering secure device pairing tied to canonical operator `ownerId`, remote notifications, direct voice interaction, HTTP `202 pending_approval` staging in `SharedMemoryAdapter` (never exposing unapproved proposals in active memory sync), and desktop cross-device operator approval with post-approval bidirectional sync.
- 🔍 **Adaptive Context & Quality Engine**: Query understanding (`QueryUnderstandingEngine`), bounded untrusted-delimited assembly (`AdaptiveContextRetriever` with a `592`-char minimum effective security envelope), confidence/freshness scoring, duplicate/conflict classification (`MemoryDeduplicator`), and governed consolidation (`MemoryConsolidationEngine`).
- 📋 **Autonomous Task Orchestration & Agentic Control Plane (Phase 17)**: Canonical `TaskOrchestrator` + `PlannerCoordinator` ready-wave DAG scheduler (parallel read-only waves with serialized modifying barriers), out-of-band `CheckpointManager` confirmations, `ExecutionBudgetGuard`, `RealRecoveryExecutor`, `CompletionVerifier`, `ExplainabilityService` separating runtime facts from LLM proposals, and `AgenticControlPlane` UI.
- 🔬 **Governed Research Intelligence (Phase 15)**: Natural-language `WEB_RESEARCH` intent routing (`IntentResolver`), configurable depth/scope/official-domain filtering (`ResearchQueryPlanner`, `MultiSourceSearchEngine`, `SourceFetcher`), SHA-256 `contentHash` & authorship/update provenance, durable atomic session persistence (`research_sessions.json`), epistemic cross-source verification (`EpistemicVerifier`), and governed `research_knowledge` proposals via `GoverningMemoryGate` with `ResearchWorkspace` UI.
- 💻 **Unified Coding Workspace & Repository Intelligence (Phase 16)**: Read-only TypeScript/JavaScript/Python AST & dependency graph indexing (`ProjectAstIndexer`, `ProjectManager`), unified-diff patch engine with cryptographic single-use `ChangeSetManager` approval & atomic rollback snapshots, real engineering verification (`EngineeringRunner`: `tsc`, `vitest`, `jest`, `pytest`, `eslint`, `ruff`, `build`), bounded self-correction, and 4-tab `AgentWorkspace` UI.
- 📂 **Persistent Location Grants, Playwright Browser & Voice Transcript UX**: HMAC-signed persistent `location_grants.json` with read/write separation and Settings UI management, Playwright Chromium automation with RFC 6052 NAT64 SSRF checks and non-lockdown failure classification, and `VoiceTranscriptBar` sanitized async **Copy Transcript** / **Copy Exchange** controls.
- 🛡️ **Defense-in-Depth Security Pipeline**: Multi-tier fail-closed security pipeline enforcing role-based access control (RBAC), step-up authentication for sensitive memory categories (`identity`, `credentials`, `behavior`, `command_pattern`), Electron IPC gating (`IpcSecurityGate.cjs`), LLM/tool rate limiting (`LlmToolRateLimiter`), SSRF egress filters, prompt-injection fencing, and outbound data loss prevention (DLP).

---

## 🏗️ System Architecture

```text
┌────────────────────────────────────────────────────────────────────────┐
│                          OPERATOR INTERFACES                           │
│   Windows Desktop (Electron + React 19)   │   Android Companion (Compose)│
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ WebSocket (Duplex Audio / Events)
                                    │ HTTP/REST (Bearer Token Sessions)
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                        CORE BACKEND (Node.js)                          │
│                                                                        │
│  ┌───────────────────────┐  ┌───────────────────────────────────────┐  │
│  │ Conversation & Voice  │  │  TaskOrchestrator & PlannerCoordinator│  │
│  │ Gemini Live (129 Tools│  │  Ready-Wave DAG, Checkpoints & Budget │  │
│  └───────────┬───────────┘  └───────────────────┬───────────────────┘  │
│              │                                  │                      │
│              ▼                                  ▼                      │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │     ToolOrchestrator & THE 6-STAGE SECURITY PIPELINE             │  │
│  │                                                                  │  │
│  │   [1] SecurityPolicyEngine    ──▶ Checks system mode & lockout  │  │
│  │   [2] SecurityRiskEngine      ──▶ Computes tool risk level      │  │
│  │   [3] ToolExecutionFirewall   ──▶ Validates payload & perimeter │  │
│  │   [4] Confirmation Gate       ──▶ Enforces cryptographic tokens │  │
│  │   [5] OutputDataFirewall      ──▶ Filters sensitive secrets/DLP │  │
│  │   [6] SecurityAuditLogger     ──▶ Tamper-evident append logging │  │
│  └───────────────────────────────────┬──────────────────────────────┘  │
│                                      │                                 │
│     ┌────────────────────────────────┼──────────────────────────┐      │
│     ▼                                ▼                          ▼      │
│  ┌───────────────────────┐  ┌─────────────────┐  ┌───────────────────┐ │
│  │ GoverningMemoryGate   │  │Coding & Research│  │DesktopSecurityGate│ │
│  │ (Proposal / Proof)    │  │AST · Patch · Web│  │(Grants / SSRF)    │ │
│  └──────────┬────────────┘  └─────────────────┘  └─────────┬─────────┘ │
└─────────────┼──────────────────────────────────────────────┼───────────┘
              │                                              │ HTTP (Local)
              ▼                                              ▼
┌────────────────────────────────────┐        ┌──────────────────────────┐
│  Governed Memory & Knowledge Graph │        │  Python Desktop Agent    │
│  memories.json · memory_vectors    │        │  (FastAPI+Playwright8765)│
│  lifecycle_history · KG sidecar    │        └──────────────────────────┘
└────────────────────────────────────┘
```

---

## 🚀 Getting Started

### Prerequisites

- **Node.js**: `v20.x` or `v22.x` LTS recommended
- **Python**: `3.11+` (required for Desktop OS Automation Agent)
- **Google Gemini API Key**: Obtain a key from [Google AI Studio](https://aistudio.google.com/)
- **Operating System**: Windows 10/11 (for desktop automation tools; core backend runs cross-platform on Linux/macOS)

### Installation

1. **Clone the repository**:
   ```bash
   git clone https://github.com/Sandeepmishra2396/Myraa-AI-.git
   cd Myraa-AI-
   ```

2. **Install Node.js dependencies**:
   ```bash
   npm install
   ```

3. **Install Python Desktop Agent & Playwright Browser dependencies**:
   ```bash
   npm run setup:browser
   ```
   *(Or manually: `pip install -r desktop_agent/requirements.txt && python -m playwright install chromium`.)*

4. **Environment Setup**:
   Copy the example environment configuration:
   ```bash
   cp config/env/.env.example .env
   ```
   Edit `.env` to configure your API keys:
   ```ini
   NODE_ENV=development
   PORT=3000
   HOST=0.0.0.0
   GEMINI_API_KEY=your_actual_gemini_api_key_here
   GEMINI_LIVE_MODEL=gemini-3.1-flash-live-preview
   GEMINI_TEXT_MODEL=gemini-2.5-flash
   ```

---

## 🏃 Running MYRAA

### Option 1: One-Click Windows Launch (Recommended)
Double-click `start-myraa.bat` in the repository root to launch both the backend server and the desktop agent in separate terminals.

### Option 2: Manual Terminal Launch
1. **Start Core Backend & Web UI**:
   ```bash
   npm run dev
   ```
   Opens the assistant interface at `http://localhost:3000`.

2. **Start Python Desktop Agent (In a separate terminal)**:
   ```bash
   python run_agent.py
   ```
   Launches the local automation daemon on `http://127.0.0.1:8765`.

---

## 💻 Native Desktop Automation

The local Python Desktop Agent exposes native system automation capabilities, strictly monitored by `DesktopSecurityGate`:

- **Application Lifecycle**: Launch installed software, list running processes, bring windows to focus, and cleanly close applications.
- **Window Management**: Maximize, minimize, restore, resize, and reposition windows across multiple monitors.
- **Filesystem Operations**: Sandboxed file browsing, directory listing, reading, and structured writing within operator-approved paths.
- **Hardware & Telemetry**: Monitor battery status, memory utilization, CPU load, adjust system volume, and control display brightness.
- **Network Egress Guard**: Local SSRF firewall blocking requests to private ranges or cloud metadata endpoints.

---

## 📱 Android Companion

The Android companion application provides mobile continuity:
- **Location**: Source code is available in [`android/`](android/).
- **Tech Stack**: Kotlin, Jetpack Compose, Coroutines, OkHttp WebSockets.
- **Features**: Device pairing via secure QR / token exchange, background push alerts, and direct voice streaming.
- **Binaries**: Prebuilt APKs are located in `android/app/build/outputs/apk/`.

---

## 🛡️ Security & Privacy Guardrails

MYRAA is built with strict privacy and security guarantees:

- **Fail-Closed Security Pipeline**: Every tool execution passes through 6 sequential verification barriers plus per-session rate limiting (`LlmToolRateLimiter`) and hardened Electron IPC boundaries (`electron/IpcSecurityGate.cjs`).
- **Emergency Stop Killswitch**: Instantly aborts all active planner tasks, browser runs, and background agents fail-closed.
- **Human-in-the-Loop Memory Governance**: Long-term memories cannot be updated, inserted, merged, or deleted without explicit operator authorization via `GoverningMemoryGate` (AI self-approval, token replay, and sensitive-category downgrades fail closed; managed in UI via `MemoryApprovalDashboard`).
- **Data Loss Prevention (DLP) & Context Fencing**: Outbound LLM text, tool responses, memory ingestions, and assembled context blocks (`AdaptiveContextRetriever`) enforce DLP secret redaction and untrusted-data delimiter fencing.
- **Zero Hardcoded Secrets**: Encrypted secret/queue storage derives keys dynamically via `DataProtectionService` (`remote_secret.key` / `MYRAA_MASTER_KEY`), and `.env*` / runtime state remain excluded from version control.

---

## 📁 Project Structure

```text
MYRAA/
├── backend/            # Express + WebSocket core backend, Gemini Live AI session, security pipeline
│   ├── ai/             # Gemini session factory & 129 unique tool declarations
│   ├── brain/          # Intent detection (EN/HI/Hinglish), PromptKnowledgeExtractor & CognitiveLearningCoordinator
│   ├── coding/         # AutonomousCodingEngineer, ChangeSetManager, UnifiedDiffEngine & EngineeringRunner
│   ├── companion/      # GoverningMemoryGate, ApprovalQueueStore, volatile SessionContextManager & AdaptiveContextRetriever
│   ├── conversation/   # Duplex audio & turn-based conversation manager
│   ├── device/         # Cross-device account sync & pairing state management
│   ├── diagnostics/    # RuntimeObservability, metrics, and health checks
│   ├── explainability/ # Execution verification, runtime-fact vs LLM-proposal separation & decision traces
│   ├── gateway/        # HTTP/REST control plane, auth, RBAC & security route enforcement
│   ├── knowledge/      # Knowledge Graph coordinator, stores, DocumentLearningBridge & EmbeddingEngine
│   ├── memory/         # ApprovedMemoryPersistenceAdapter, MemoryStore, MemoryVersioning, dedup, freshness, consolidation & vector index
│   ├── orchestrator/   # IntentResolver & CapabilityRegistry
│   ├── planner/        # Canonical TaskOrchestrator, GoalParser, TaskPlanner, PlannerCoordinator, CheckpointManager & ExecutionBudgetGuard
│   ├── projects/       # ProjectManager, ProjectDetector, ProjectContinuityResolver & ProjectAstIndexer
│   ├── recovery/       # FailureClassifier, RealRecoveryExecutor & RecoveryVerifier
│   ├── reminders/      # Scheduled reminder & cron delivery engine
│   ├── research/       # Autonomous web research, epistemic verification, session store & ResearchMemoryBridge
│   ├── security/       # 6-stage security pipeline, PermissionManager (location_grants.json), RBAC, DLP, containment & audit logging
│   └── tools/          # ToolOrchestrator (sole execution & security boundary)
├── frontend/           # React 19 + Vite Aurora UI interface
│   ├── components/     # UI panels (SidebarPanels, LiveContextPanel, AgentWorkspace, AgenticControlPlane, ResearchWorkspace, ProjectsDashboard, MemoryDashboard, KnowledgeLearningPanel, MemoryApprovalDashboard, VoiceTranscriptBar)
│   └── lib/            # Avatar state & context app resolvers, controlPlaneClient, transcriptClipboard, Web Audio, settings store
├── desktop_agent/      # Python FastAPI local OS & Playwright browser automation agent (Port 8765)
├── android/            # Native Android Companion app (Kotlin, Jetpack Compose, Sync Queue)
├── electron/           # Electron desktop wrapper, IpcSecurityGate & packaging scripts
├── platform/           # Hardware capability abstraction layer
├── config/             # Configuration templates (env, build, testing)
├── docs/               # Architecture designs, manual acceptance guides (`docs/manual_acceptance/`) & Phase 12–17 / runtime reports (`docs/reports/`)
├── tests/              # Automated Vitest (unit/integration/e2e), pytest & organized security suites (`tests/fix/`)
├── assets/             # Branding icons, MP4 avatar animations (idle/thinking/speaking), fallback PNGs
└── public/             # Static web assets, avatar videos, VRM models, and audio worklet processors
```

---

## 🧪 Verification & Benchmarking

All local verification gates and cross-surface acceptance checks are documented through Phases 14–17 and Desktop Runtime Remediation:

- **TypeScript (`npm run lint`) & Production Build (`npm run build`)**: `tsc --noEmit` exits `0` (`0` errors), Vite + esbuild bundle compiles cleanly (`dist/server.cjs`, `17.5mb` with `typescript` in production `dependencies`), production `/health` startup verified under `NODE_ENV=production`, and `129` unique `LIVE_TOOLS` declarations remain preserved.
- **Phase 14 Baseline & External Suite**: `160/160` Phase 14 offline Vitest files (`3,364/3,364` tests), `26/26` Python desktop security tests, `25/25` Android JVM unit tests + `6/6` Android instrumentation tests, and `npm run test:external` live Gemini/Render checks documented in [`docs/reports/final_repository_acceptance.md`](docs/reports/final_repository_acceptance.md).
- **Phase 15 (Governed Research Intelligence)**: `28` research/security/browser/memory Vitest suites (`539/539` tests), `15/15` Python security & Playwright Chromium E2E tests, live outbound doc-fetch smoke checks, and `28/28` Android JVM unit tests passed ([`phase15_final_gap_closure_acceptance.md`](docs/reports/phase15/phase15_final_gap_closure_acceptance.md)).
- **Phase 16 (Unified Coding Workspace)**: `51/51` Playwright + Python security/coding tests and `164/171` Vitest files (`3,448/3,457` tests, with all Phase 16, coding, KG, memory, planner & project suites passing and `7` pre-existing legacy assertion mismatches classified separately in [`phase16_7_coding_workspace_final_acceptance.md`](docs/reports/phase16/phase16_7_coding_workspace_final_acceptance.md)).
- **Phase 17 (Agentic Intelligence Architecture)**: `32` targeted Phase 17 / core Vitest suites (`640/640` tests), `32/32` Python security & subprocess-cancellation tests, and live headless Chromium Control Plane UI acceptance passed ([`phase17_11_final_acceptance.md`](docs/reports/phase17/phase17_11_final_acceptance.md)).
- **Desktop Runtime Fixes (Location Grants, Playwright, Voice Transcript Copy)**: `10` focused Vitest suites (`161/161` tests), `63/63` `tests/python` + `tests/fix` pytest tests (including live Chromium/FastAPI runs), and a 2-session Electron desktop acceptance run passed ([`03_file_browser_transcript_fixes.md`](docs/reports/desktop_runtime/03_file_browser_transcript_fixes.md)).
- Detailed audit, implementation, and acceptance reports are documented in [`docs/reports/`](docs/reports/) (`phase12/`–`phase17/`, `desktop_runtime/`, `production_audit/`) and [`docs/manual_acceptance/`](docs/manual_acceptance/).

---

## 🛠️ Build & Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Starts the backend server and Vite frontend in development mode |
| `npm run build` | Builds production frontend assets and bundles the backend server |
| `npm test` | Runs the sequential offline Vitest suite (`vitest run --fileParallelism=false`) |
| `npm run test:external` | Runs the separate live external Gemini & Render production Vitest suite |
| `npm run lint` | Runs TypeScript static type checking (`tsc --noEmit`) |
| `npm run setup:browser` | Installs Python Desktop Agent dependencies and Playwright Chromium |
| `npm run dist` | Packages the Electron Windows desktop application installer |
| `npm run verify:windows` | Audits packaged Windows Electron release artifacts |

---

## 📄 License

Proprietary and Confidential.  
Copyright © 2026 MYRAA AI. All rights reserved.  
Unauthorized copying, modification, or distribution is strictly prohibited.
