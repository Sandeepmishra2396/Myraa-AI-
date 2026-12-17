# MYRAA — Complete Practical User Manual

**Version:** 1.0.0 (`myraa`, Mishtron Labs)  
**Platforms Covered:** Windows Desktop (Electron), Web Browser (`localhost:3000` / Cloud), Floating Companion (`?mode=floating`), Android Companion (`MYRAA-Android`)

This manual explains how to open and operate every feature in MYRAA using exact navigation labels, buttons, inputs, expected results, permissions, and troubleshooting steps.

---

## 1. Starting MYRAA & Initial API Key Setup

### Desktop App (Windows Electron)
1. **Launch:** Double-click **MYRAA** from the Desktop/Start Menu shortcut (installed via `MYRAA-Setup-1.0.0.exe`), run `MYRAA-Portable-1.0.0.exe`, or run `npm run app` / `npm run dev` in the workspace.
2. **Splash Screen:** A `420x300` splash window displays `"MYRAA — Starting up…"` while Electron picks a free loopback port (`3000..3019`), launches `dist/server.cjs`, and launches `myraa-agent.exe` on `127.0.0.1:8765`.
3. **API Key Gate (`ApiKeyGate`):** If no Gemini API key is configured (`GET /api/config` returns `hasApiKey: false`), MYRAA opens the **"Welcome to MYRAA"** screen:
   - Enter your Google Gemini API key into the **"Gemini API / Auth key"** field (or click **"Get a free key"** to visit Google AI Studio).
   - Click **"Continue"** (`POST /api/config/apikey`).
   - *Note:* In production cloud mode (`NODE_ENV=production` outside local Electron), changing the API key over HTTP is disabled; set `GEMINI_API_KEY` in the server environment instead.

---

## 2. Main Dashboard, Voice Dock & Core Controls (`HOME`)

- **Left Sidebar Navigation (`SidebarPanels`):** Toggle open/closed with the top-left hamburger button (`toggle-navigation-btn`). Contains:
  - **NAVIGATION:** `HOME`, `CHAT`, `MEMORY`, `PROJECTS`, `RESEARCH`, `VISION`, `AGENTS`, `PLANS & DAG`, `CONTROL`
  - **SETTINGS:** `CONFIG` (full settings modal) plus quick-jump buttons `GENERAL`, `PERSONALITY`, `VOICE`, `SYSTEM`, `SECURITY`, `MEMORY`, `ABOUT`
- **Top Header Bar:**
  - **Status Pill (`LISTENING` / `SPEAKING` / `CONNECTING` / `ONLINE`):** Click to open the **"MYRAA CORE"** (`ARCH v2.5`) subsystem status popover (Voice Engine, Adaptive Brain, Memory, Context, Knowledge Graph, Security).
  - **Runtime Diagnostics Pill:** Click to open **"MYRAA Runtime Diagnostics"**. Shows Backend, Desktop Agent (`127.0.0.1:8765`, tool count), Gemini, and Cloud status. Use **"Retry Desktop Agent"** if the agent is offline, or **"Refresh"**.
  - **Security Shield (`Protected`):** Click to open **"SECURITY CENTER"** popover:
    - Shows Desktop Gate status (`Not Set · Set Code →` or `Locked/Unlocked · Change →`).
    - **"Open Full Hub →"** opens the Production Control Hub (`CONTROL`).
    - **"Safe Halt"** immediately triggers Emergency Stop (`POST /api/remote/emergency-stop`).
  - **Context Toggle (`Context`):** Shows/hides the right-hand **Live Context** panel.
  - **Theme Toggle (Sun/Moon):** Switches between Dark and Light mode.
  - **Picture-in-Picture Button (Electron Desktop only):** Opens the compact **Floating Companion** (`320x380` always-on-top orb).
- **Bottom Unified Dock:**
  - **Hero Mic Button (`Talk to MYRAA...`):** Click to start/stop live bidirectional voice streaming (`16kHz` input / `24kHz` output). While MYRAA is speaking, speaking naturally triggers barge-in interruption.
  - **`Chat`:** Opens the slide-over Chat drawer (`CHAT`).
  - **`Vision`:** Opens the camera snapshot/video modal (`VISION`).
  - **`Screen`:** Starts screen sharing (`getDisplayMedia` — sends compressed JPEG frames every 2s to Gemini Live). While sharing, a floating Screen Sharing Hub lets you click **`Pause`/`Resume`**, **`Switch`**, **`Stop`**, or toggle **`SCREEN VISION MODE`**.
  - **Prompt Box (`"Type a prompt for MYRAA..."`):** Send typed text turns to the active live session.

---

## 3. Chat & Conversation (`CHAT`)

- **How to Open:** Click **`CHAT`** in the left sidebar or **`Chat`** in the bottom dock.
- **Inputs & Actions:**
  - Type a message or drag-and-drop a file attachment into the composer and send.
  - Click any of the 4 quick prompt chips: **`"Analyze screen"`**, **`"Project overview"`**, **`"Recall memories"`**, **`"What can you do?"`**.
  - **Header Buttons:** Mute/Unmute voice output, Copy Transcript, Clear Chat, Close (`X`).
  - **Per-Message Controls:** Click **Speak Aloud** (`POST /api/voice/prosody` + browser speech synthesis), **Copy**, or **Like**.
- **What to Inspect:** Live transcripts appear both in the drawer and as fading captions over the avatar stage.

---

## 4. Memory, Learning & Approval Workflow (`MEMORY`)

MYRAA uses **strictly governed memory**: AI proposals and document ingestions NEVER overwrite permanent memory without human approval.

- **How to Open:** Click **`MEMORY`** in the left sidebar.
- **Header Controls:** **Export JSON**, **`Add`** (opens manual memory proposal drawer: select category, enter text, click **`Propose Memory`**), Close.
- **Tab 1 — `Committed Memories (<n>)`:**
  - Inspect summary cards (`Total`, `Long-Term`, `Preferences`, `Working`).
  - Search with the search box or filter by category pills.
  - On any memory card:
    - Click **`Why does MYRAA know this?`** to inspect source/provenance.
    - Click the **History** icon to view snapshots (`GET /api/memories/:id/versions`), click **`Compare`**, or click **`Propose Rollback`** (creates a pending rollback proposal).
    - Click **Edit** (`Save`/`Cancel`) or **Delete** (creates/applies governed mutation).
- **Tab 2 — `Learn & Ingest`:**
  - **`Prompt Learn`:** Enter an explicit instruction (e.g., `"Remember I prefer TypeScript strict mode"`) and submit (`POST /api/brain/learn`). Temporary statements go to **`RAM Temp`**.
  - **`Document Ingest`:** Choose **`Upload File`** (`POST /api/knowledge/learn/document`), **`Local File Path`** (`POST /api/knowledge/learn/file`), or **`URL Fetch`** (`POST /api/knowledge/learn/url`) to extract knowledge proposals.
  - **`RAM Temp`:** View or delete session-only temporary learnings (`GET/DELETE /api/brain/temporary-learnings`).
  - **`Verify Retrieval`:** Test what MYRAA retrieves for a query and project scope (`GET /api/memories/context`).
- **Tab 3 — `Pending Approvals`:**
  - Review every queued proposal with **Before vs. After** diff or **Conflict Preview**.
  - Edit allowed fields inline if needed, then click **Approve** or **Reject**.
  - *Permissions:* Sensitive categories (`identity`, `credentials`, `behavior`, `command_pattern`) trigger **Step-Up Authentication** (`POST /api/security/step-up/verify`) before the one-time approval token is issued.

---

## 5. Projects & Continuity (`PROJECTS`)

- **How to Open:** Click **`PROJECTS`** in the left sidebar.
- **Tab 1 — `Projects`:**
  - Click **`Analyze Project`** to scan a workspace path (`POST /api/projects/analyze`).
  - Click **`Set Active`** to make a project active for the session (`POST /api/projects/active`), or **Delete** (`DELETE /api/projects/:id`). *(Note: Archive/Unarchive state is UI-local only.)*
- **Tab 2 — `Tasks & Milestones`:**
  - Click **`New Task`** (`POST /api/projects/tasks`), advance status via **`Next Status`** (`PATCH /api/projects/tasks/:id`), or delete tasks.
- **Tab 3 — `Architecture`:** Inspect detected frontend/backend layers and entry points.
- **Tab 4 — `Git & Activity`:** Inspect current Git branch, recent commits, and last session summary.
- *Important Note:* If the backend is unreachable, `ProjectsDashboard` falls back to displaying a sample offline placeholder (`"MYRAA Desktop Core"`); check the Diagnostics pill to confirm live backend connectivity.

---

## 6. Autonomous Research Workspace (`RESEARCH`)

- **How to Open:** Click **`RESEARCH`** in the left sidebar.
- **Scope & Filters:** Choose **`Owner Global Scope`** or a specific **`Project`** from the header dropdown. Toggle **Filters** to set **`Max Sources`** (`5`/`8`/`10`), **`Official Documentation Only`**, and **`Epistemic Contradiction Resolution`**.
- **Running Research:** Enter a topic (or click one of the 5 quick topic chips) and click **`Start Research`**.
- **Tabs:**
  - **`Overview & Summary`:** Read the synthesized summary, click **`Propose Verified to Memory`**, or **`Copy Markdown`**.
  - **`Claims`:** Filter by `All Claims`, `Verified / Corroborated`, `Facts`, `Inferences`, or `Contradictions`. Click **`Propose Eligible to Memory`** or per-claim **`Propose to Memory`** (`Ineligible` claims are blocked). Toggle bookmarks.
  - **`Sources`:** Inspect fetched URLs, reliability scores, authorship, `lastUpdatedAt`, and `contentHash`.
  - **`Memory Proposals`:** Approve/Reject research memory proposals directly (`confirmation-token` + `approve`/`reject`).
  - **`Session History`:** Reload past persisted research sessions (`GET /api/research/session`) and click **`Inspect Session`**.
  - **`Bookmarks`:** Manage locally saved research bookmarks (`localStorage` `"myraa_saved_research"`).
- **Freshness & Export:** Click **`Check Freshness`** or **`Propose Re-Verification`** in the freshness bar; click **`Export Dossier`** to copy Markdown or download `.md`.

---

## 7. Autonomous Coding Workspace (`AGENTS`)

- **How to Open:** Click **`AGENTS`** in the left sidebar (opens **"MYRAA CODING WORKSPACE"**).
- **Header:** Select the active project from the dropdown, click **`Sync`** to refresh architecture/dependencies/changesets/knowledge, or click **`Plans & DAG`** to jump to the Agentic Control Plane.
- **Tab 1 — `Workspace & Plan`:**
  - Enter your coding goal, optional target file path, and select verification runners (`tsc`, `vitest`, `jest`, `pytest`, `eslint`, `ruff`, `build`).
  - Optionally supply a unified diff or proposed file content; click **`Analyze & Plan`** (`POST /api/coding/process`) or **`Preview Diff`** (`POST /api/coding/preview`).
  - Inspect root cause, plan steps, affected files, and risks.
- **Tab 2 — `Diff & Approval`:**
  - Inspect Before/After unified diff and hunks.
  - Click **`Approve & Apply`** → confirm in the modal (**`Confirm & Execute Patch`**) to issue a single-use actor-bound approval token (`POST /api/coding/approval/issue`) and write to disk (`POST /api/coding/apply`). Or click **`Reject`** (`POST /api/coding/reject`).
- **Tab 3 — `Test & Verify`:**
  - Toggle runners and optional test files, then click **`Run Verification`** (`POST /api/coding/verify`). Inspect exact exit code, duration, passed/failed/skipped counts, and status badge (`PASSED`, `FAILED`, `UNVERIFIED`, `BLOCKED`, `TIMEOUT`, `CANCELLED`).
  - If verification fails, click **`Self-Correct Diagnose`** (`POST /api/coding/self-correct`) to run bounded failure classification and diagnosis.
- **Tab 4 — `Rollback & Memory`:**
  - Inspect applied ChangeSets and click **`Request Verified Rollback`** → **`Confirm Rollback`** to restore pre-write disk snapshots.
  - Enter doc packages/URLs and click **`Check Docs & Manifest Versions`** (`POST /api/coding/docs/ground`).
  - Click **`Propose Memory (Requires Human Approval)`** and approve/reject via the embedded governance controls.

---

## 8. Agentic Control Plane & DAG Inspector (`PLANS & DAG`)

- **How to Open:** Click **`PLANS & DAG`** in the left sidebar (opens **"MYRAA AGENTIC CONTROL PLANE"**).
- **Emergency Header Controls:** **`Emergency Stop`**, **`Reset Emergency Stop`** (admin + local/step-up), **`Refresh`**.
- **Master List (Left):** Search plans (`"Go"`), filter by Status, Consistency, or Project, and paginate (**`Prev`** / **`Next`**).
- **Plan Lifecycle Controls:** Click **`Verify (Read-Only)`**, **`Pause`**, **`Resume`**, **`Cancel Plan`**, or **`Reconcile / Recover`**. When a plan is `waiting_for_approval`, click **`Approve`** or **`Reject`** on the pending checkpoint and confirm in the modal (**`Confirm Action`**).
- **4 Inspection Tabs:**
  - **`DAG & Waves`:** View parallel read-only execution waves vs. serialized modifying steps; click any step to inspect inputs/outputs (secrets/tokens redacted).
  - **`Explainability & Decisions`:** Strictly separates **Runtime Facts** from **LLM-Assisted Proposals** and displays `UNVERIFIED` telemetry explicitly.
  - **`Budget & Recovery`:** View `maxSteps`, `maxToolCalls`, `maxRetriesPerPlan`, `maxWallClockMs`, `maxParallelSteps`, and recovery attempt history.
  - **`Audit Evidence`:** Paginate through SHA-256 hash-chained `SecurityAuditLogger` entries (**`Prev Audit Page`** / **`Next Audit Page`**).

---

## 9. Live Context Panel, Proactive Suggestions & Decision Confirmations

- **Live Context (`Context` button in Header):** Displays current App, Project, File, Task, Screen Perception status, Context Confidence, Context Sources, and collapsible **`Developer Details`** (fusion latency, conflicts, diff lines). Footer buttons: **`Pause`/`Resume`**, **`Refresh`**, **`Clear`**.
- **Proactive Suggestions Bar (Bottom):** When a proactive event triggers (`GET /api/proactive/pending`), click **`Verify`** to approve/inspect or **`Dismiss`** (`POST /api/proactive/respond`).
- **Workspace Code Suggestion Bar:** Click **`View Diff`** to inspect or **`Apply`** (`POST /api/multimodal/suggestions/:id/apply`).
- **Decision Confirmation Modal:** Appears automatically whenever Gemini Live requests a confirmable desktop tool or project decision (`tool_confirmation_required` / `confirmation_required`). Click **`Authorize Action`** / **`Confirm Approval`** or **`Decline`** / **`Reject`**.

---

## 10. Settings, Personality Studio & Security (`CONFIG`)

- **How to Open:** Click **`CONFIG`** (or any section button) in the left sidebar under **SETTINGS**.
- **7 Tabs:**
  1. **`GENERAL`:** Toggle **`LAUNCH AT STARTUP`** and **`UI ANIMATIONS`**; enter/save/delete your Gemini API key; view paired Cloud Companion device or click **`Pair Another Device`** (`POST /api/remote/pair-code` → copy 6-digit/10-char PIN) or **`Unpair Device`**.
  2. **`PERSONALITY` (`PersonalityStudio`):** Choose from 6 modes (**`Friendly`**, **`Playful`**, **`Caring`**, **`Witty`**, **`Professional`**, **`Expressive`**), adjust 6 trait sliders (**`Warmth`**, **`Humor`**, **`Empathy`**, **`Conciseness`**, **`Formality`**, **`Reaction Frequency`**), select **`Gemini Prebuilt Voice Preset`**, set **`Your Display Name`** and **`Preferred Language`** (10 languages), test **`Response Preview`**, and click **`Save Personality`** (triggers automatic Gemini Live session rotation).
  3. **`VOICE`:** Select active language (`Auto Detect` + 10 languages: English, Hindi, Hinglish, Bengali, Bhojpuri, Maithili, Japanese, Tamil, Telugu, Russian), toggle **`WAKE WORD DETECTION`**, edit **`Wake Phrase`**, choose **`Microphone Input Device`**, and tune **`Wake Sensitivity`**.
  4. **`SYSTEM`:** Live-polls Python Desktop Agent health (`127.0.0.1:8765/health` or `/api/agent-health`) every 5s.
  5. **`SECURITY`:** Set or update the **Desktop Control Passcode** (**`Set Code`** / **`Update Code`**), click **`Lock Desktop Control Now`**, or click **`Safe Halt`** (Emergency Stop). *(Note: The `"STRICT TOOL CONFIRMATION"` and `"AUTOMATIC SECRET MASKING"` toggles in this tab are currently non-interactive visual indicators.)*
  6. **`MEMORY`:** Click **`Open Memory Database`** to jump to `MEMORY`. *(Note: `"AUTO-LEARN PREFERENCES"` and `"STRICT LOCAL MEMORY ISOLATION"` toggles are currently non-interactive visual indicators.)*
  7. **`ABOUT`:** Displays MYRAA metadata and architecture attribution.

---

## 11. Production Control Hub (`CONTROL`), Floating Avatar & Holographic Browser

- **Production Control Hub (`CONTROL`):** 4 tabs (`Desktop UX`, `Mobile UX`, `Handoff & Security`, `Memory Approvals`) allowing manual testing of hotkeys/tray state, mobile voice/gesture/camera simulation, remote execution, handoffs, and Emergency Stop / Lockdown controls.
- **Floating Companion (Electron Desktop PiP button):** Compact `320x380` always-on-top avatar orb. Drag anywhere, click Mic to talk, right-click for **`Return to Full App`**, **`Always on Top`**, **`Transparent Background`**, **`Hide Floating Avatar`**, **`Exit MYRAA`**.
- **Holographic Browser (`BrowserAgent`):** Automatically appears when MYRAA opens websites or plays YouTube via voice (`"YouTube par <song> play karo"`). Includes tabs, YouTube player with Error 101/150 auto-skip, web-proxy iframe (`/api/web-proxy`), and a collapsible `DEBUG PANEL`.

---

## 12. Android Companion (`MYRAA-Android`)

- **How to Open:** Launch **MYRAA** on Android 8.0+ (grant Microphone and Notification permissions).
- **Modes (`MyraaNavigation`):**
  - **Standalone Mode (`ONBOARDING` → `SESSION`):** Connects directly without pairing (`wss://<host>/live?deviceId=mob_standalone_<uuid>`).
  - **Paired Mode (`PAIRING`):** Enter host URL/port and the temporary pairing PIN generated on Desktop (`SETTINGS -> GENERAL -> Pair Another Device` or voice `"pairing code do"`) to pair and connect over `wss://<host>/remote-live`.
- **5 Navigation Tabs:** `HOME`, `VOICE` (live duplex push/hands-free audio + foreground service), `CHAT`, `ACTIONS` (`ActionCatalog` for Android Intents: open apps, alarms, timers, calendar, YouTube, Spotify, Gmail, Maps, WhatsApp), `SETTINGS` (server host, privacy toggles, `DiagnosticsModal`), plus persistent **Emergency Stop Banner**.
- *Known Limitation Alert:* Live Android microphone audio (`640`-byte frames) currently mismatches the backend's strict `4096`-byte WebSocket frame check (`ConversationManager.ts`), causing `INVALID_FORMAT` warnings on live audio turns until aligned.

---

## 13. Features Without a UI Entry Point (CLI / Voice / API Only)

| Feature | How It Is Accessed Today | UI Status |
|---|---|---|
| **3D VRM Avatar (`Avatar3DRenderer`)** | Not reachable (`App.tsx` hardcodes `avatarMode="video"`) | **No UI toggle** |
| **Simple `HolographicProjector.tsx`** | Superseded by `<BrowserAgent>` | **Not mounted** |
| **Reminders Engine (`backend/reminders/*`)** | Unit tests only; not wired into `server.ts`, `HttpGateway.ts`, or `LIVE_TOOLS` | **No UI / No live route** |
| **Playwright Desktop Browser (`desktopBrowser*`)** | Voice / `ToolOrchestrator` / `POST 127.0.0.1:8765/execute` | **No dedicated UI panel** |
| **Phase 26 Security Separation (`/api/security/separation/*`)** | Direct REST API calls only | **No dedicated UI panel** |
| **Skill & Self-Improvement Proposals (`/api/browser-intelligence/improvements/*`)** | Direct REST API calls only (RAM-only `Map`) | **No dedicated UI panel** |
