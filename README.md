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
- 📋 **Autonomous Task Orchestration**: Intelligent planner that decomposes complex instructions into dependency-ordered DAG task graphs with execution verification and automated failure recovery.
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
│  │ Conversation & Voice  │  │        Task Orchestrator & DAG        │  │
│  │ Gemini Live (129 Tools│  │    PlannerCoordinator & Verifier     │  │
│  └───────────┬───────────┘  └───────────────────┬───────────────────┘  │
│              │                                  │                      │
│              ▼                                  ▼                      │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │                     THE 6-STAGE SECURITY PIPELINE                │  │
│  │                                                                  │  │
│  │   [1] SecurityPolicyEngine    ──▶ Checks system mode & lockout  │  │
│  │   [2] SecurityRiskEngine      ──▶ Computes tool risk level      │  │
│  │   [3] ToolExecutionFirewall   ──▶ Validates payload & perimeter │  │
│  │   [4] Confirmation Gate       ──▶ Enforces cryptographic tokens │  │
│  │   [5] OutputDataFirewall      ──▶ Filters sensitive secrets/DLP │  │
│  │   [6] SecurityAuditLogger     ──▶ Tamper-evident append logging │  │
│  └───────────────────────────────────┬──────────────────────────────┘  │
│                                      │                                 │
│             ┌────────────────────────┴───────────────────────┐         │
│             ▼                                                ▼         │
│  ┌───────────────────────┐                      ┌───────────────────┐  │
│  │ GoverningMemoryGate   │                      │DesktopSecurityGate│  │
│  │ (Proposal / Proof)    │                      │(SSRF / Path Guard)│  │
│  └──────────┬────────────┘                      └─────────┬─────────┘  │
└─────────────┼─────────────────────────────────────────────┼────────────┘
              │                                             │ HTTP (Local)
              ▼                                             ▼
┌────────────────────────────────────┐        ┌──────────────────────────┐
│  Governed Memory & Knowledge Graph │        │  Python Desktop Agent    │
│  memories.json · memory_vectors    │        │  (FastAPI on Port 8765)  │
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

3. **Install Python Desktop Agent dependencies**:
   ```bash
   pip install -r desktop_agent/requirements.txt
   ```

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
│   ├── companion/      # GoverningMemoryGate, ApprovalQueueStore, volatile SessionContextManager & AdaptiveContextRetriever
│   ├── conversation/   # Duplex audio & turn-based conversation manager
│   ├── device/         # Cross-device account sync & pairing state management
│   ├── diagnostics/    # RuntimeObservability, metrics, and health checks
│   ├── explainability/ # Execution verification, retrieval rationale & decision traces
│   ├── knowledge/      # Knowledge Graph coordinator, stores, DocumentLearningBridge & EmbeddingEngine
│   ├── memory/         # ApprovedMemoryPersistenceAdapter, MemoryStore, MemoryVersioning, dedup, freshness, consolidation & vector index
│   ├── planner/        # Multi-step DAG task orchestrator & verifier
│   ├── reminders/      # Scheduled reminder & cron delivery engine
│   ├── research/       # Autonomous web research & epistemic verification
│   └── security/       # 6-stage security pipeline, RBAC, DLP, containment, rate limits & audit logging
├── frontend/           # React 19 + Vite Aurora UI interface
│   ├── components/     # UI components (SidebarPanels, LiveContextPanel, AvatarRenderer, MemoryDashboard, KnowledgeLearningPanel, MemoryApprovalDashboard)
│   └── lib/            # Avatar state & context app resolvers, secure token store, Web Audio, settings store
├── desktop_agent/      # Python FastAPI local OS automation agent (Port 8765)
├── android/            # Native Android Companion app (Kotlin, Jetpack Compose, Sync Queue)
├── electron/           # Electron desktop wrapper, IpcSecurityGate & packaging scripts
├── platform/           # Hardware capability abstraction layer
├── config/             # Configuration templates (env, build, testing)
├── docs/               # Architecture designs & Phase 12/13/14 verification/acceptance reports (`docs/reports/`)
├── tests/              # Automated Vitest (unit/integration/e2e), pytest & organized security suites (`tests/fix/`)
├── assets/             # Branding icons, MP4 avatar animations (idle/thinking/speaking), fallback PNGs
└── public/             # Static web assets, avatar videos, VRM models, and audio worklet processors
```

---

## 🧪 Verification & Benchmarking

All local verification gates and cross-surface acceptance checks are verified up through Phase 14 & Repository Stabilization (see [`docs/reports/final_repository_acceptance.md`](docs/reports/final_repository_acceptance.md)):

- **TypeScript (`npm run lint`) & Build (`npm run build`)**: `tsc --noEmit` exits `0` (`0` errors), Vite + esbuild bundle compiles cleanly (`dist/server.cjs`), and `129` unique `LIVE_TOOLS` declarations remain preserved.
- **Complete Repository Vitest Regression (`npm test` / sequential offline isolation)**: **`160/160` test files (`3,364/3,364` tests)** pass with `0` failures and `0` unexpected live Gemini calls (isolated via [`tests/setup/vitest_offline_embeddings.ts`](tests/setup/vitest_offline_embeddings.ts)).
- **Separate Live External Suite (`npm run test:external` / `vitest.external.config.ts`)**: Live Gemini WebSocket audio (`live_duplex_gemini_audio.test.ts` `1/1`), Gemini-to-Chromium chain (`live_gemini_to_browser_chain.test.ts` `1/1`), and Render production checks (`live_render_production.external.test.ts` `2/2`) pass; `live_gemini_embeddings.external.test.ts` runs against live `gemini-embedding-001` (subject to API free-tier quota).
- **Live Gemini API Extraction & Browser E2E**: Verified live `gemini-3.5-flash-lite` structured prompt (`2/2`) and Markdown document (`2/2`) extraction with `0` schema errors ([`phase14_final_defect_remediation.md`](docs/reports/phase14/phase14_final_defect_remediation.md)), headless Chromium `148.0.7778.96` Scenarios 0–7 with `0` JS `pageerror`s ([`phase14_7_full_integration_browser_acceptance.md`](docs/reports/phase14/phase14_7_full_integration_browser_acceptance.md)), and offline 64-memory benchmark (`MRR = 1.0`, `nDCG@5 = 1.0`, `0` cross-scope leaks).
- **Python Desktop Agent Security (`pytest`)**: `python -m pytest tests/test_desktop_agent_app_resolution.py tests/fix/test_fix01_desktop_security.py tests/fix/test_fix04_filesystem_security.py tests/fix/test_fix13_desktop_diagnostics.py tests/python/test_desktop_agent_app_resolution.py -v` (**`26/26` passed**).
- **Android Companion Suite & Emulator Sync (`MyraaVoiceDevice(AVD) - 14`)**: `:app:testDebugUnitTest` (**`25/25` passed**) + `:app:connectedDebugAndroidTest` (**`6/6` passed**), plus live `adb reverse` cross-device approval and post-approval memory sync verification.
- Detailed Phase 12–14 audit, implementation, and acceptance reports are documented in [`docs/reports/phase12/`](docs/reports/phase12/), [`docs/reports/phase13/`](docs/reports/phase13/), and [`docs/reports/phase14/`](docs/reports/phase14/).

---

## 🛠️ Build & Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Starts the backend server and Vite frontend in development mode |
| `npm run build` | Builds production frontend assets and bundles the backend server |
| `npm test` | Runs the stabilized sequential offline Vitest suite (`160` files) |
| `npm run test:external` | Runs the separate live external Gemini & production Vitest suite |
| `npm run lint` | Runs TypeScript static type checking (`tsc --noEmit`) |
| `npm run dist` | Packages the Electron Windows desktop application installer |

---

## 📄 License

Proprietary and Confidential.  
Copyright © 2026 MYRAA AI. All rights reserved.  
Unauthorized copying, modification, or distribution is strictly prohibited.
