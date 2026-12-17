# MYRAA — Current Implementation Reality, Limitations & Retired Features

> **Verification Status:** `RUNTIME_NOT_TESTED` (This audit performed static source inspection only — no live app, GUI, API call, or test suite was executed during this manual creation).  
> **Classification Legend:**
> - `ACTIVE_DESKTOP_PATH` — Source present and actively wired into the desktop runtime.
> - `SOURCE_PRESENT` — Source exists on disk (may be internal/conditional).
> - `PARTIALLY_IMPLEMENTED` — Core logic present, but incomplete wiring, missing UI, or documented gap exists.
> - `MOCK_OR_STUB` — Contains hardcoded fallback, stubbed behavior, or simulated action unless mocked.
> - `ARCHIVED` — Isolated legacy platform/Android source not bundled into desktop runtime.
> - `RETIRED` — Intentionally disabled fail-closed (`410 REMOTE_FEATURE_RETIRED`) in desktop-only architecture.
> - `NOT_PRESENT` — Requested/expected capability does not exist in source code.
> - `RUNTIME_NOT_TESTED` — Live execution not tested in this documentation-only pass.

---

## 1. Feature & Subsystem Classification Matrix

| Subsystem / Feature | Static Classification | Observed Source Reality |
|---|---|---|
| **Electron Desktop Shell, Tray, Floating PiP (`?mode=floating`)** | `ACTIVE_DESKTOP_PATH` + `RUNTIME_NOT_TESTED` | `electron/main.cjs`, `IpcSecurityGate.cjs`, `FloatingAvatarApp.tsx` wired. |
| **Gemini Live Voice & Chat (`/live` WS, 126 `ACTIVE_LIVE_TOOLS`)** | `ACTIVE_DESKTOP_PATH` + `RUNTIME_NOT_TESTED` | `GeminiSessionFactory.ts`, `ConversationManager.ts`, `ToolOrchestrator.ts`. |
| **Python Desktop Agent (62 `DESKTOP_TOOLS` on `127.0.0.1:8765`)** | `ACTIVE_DESKTOP_PATH` + `RUNTIME_NOT_TESTED` | `desktop_agent/main.py`, `registry.py`, `TaskManager.ts`. |
| **Memory Governance (`GoverningMemoryGate`, `Prompt Learn`, `Document Ingest`, `RAM Temp`, Versioning)** | `ACTIVE_DESKTOP_PATH` + `RUNTIME_NOT_TESTED` | `MemoryDashboard.tsx`, `KnowledgeLearningPanel.tsx`, `MemoryApprovalDashboard.tsx`, `GoverningMemoryGate.ts`. |
| **Personality Studio (6 modes, 6 traits, 8 presets, 10 languages)** | `ACTIVE_DESKTOP_PATH` + `RUNTIME_NOT_TESTED` | `PersonalityStudio.tsx`, `PersonalityEngine.ts`, `LanguageManager.ts`. |
| **Autonomous Research Workspace (`RESEARCH`)** | `ACTIVE_DESKTOP_PATH` + `RUNTIME_NOT_TESTED` | `ResearchWorkspace.tsx`, `AdvancedResearchCoordinator.ts`. |
| **Coding Workspace (`AGENTS`: Diff, ChangeSets, 7 Runners, Rollback)** | `ACTIVE_DESKTOP_PATH` + `RUNTIME_NOT_TESTED` | `AgentWorkspace.tsx`, `AutonomousCodingEngineer.ts`, `EngineeringRunner.ts`, `ChangeSetManager.ts`. |
| **Agentic Control Plane (`PLANS & DAG`, `TaskOrchestrator`, `PlannerCoordinator`)** | `ACTIVE_DESKTOP_PATH` + `RUNTIME_NOT_TESTED` | `AgenticControlPlane.tsx`, `TaskOrchestrator.ts`, `PlannerCoordinator.ts`. |
| **Emergency Stop & Security Lockdown** | `ACTIVE_DESKTOP_PATH` + `RUNTIME_NOT_TESTED` | `EmergencyStopCoordinator.ts`, `SecurityPolicyEngine.ts`, `DesktopSecurityGate.ts`. |
| **Study Companion (22 `LIVE_TOOLS` + `/api/study/*`)** | `PARTIALLY_IMPLEMENTED` + `RUNTIME_NOT_TESTED` | Full backend & 22 Gemini tools exist, **but zero React UI tab/viewer exists in `frontend/`**. |
| **`CoderAgent` Patch Generation** | `PARTIALLY_IMPLEMENTED` / `MOCK_OR_STUB` | Uses caller-supplied `proposedPatch`/`proposedContent`, or keyword templates (`ts2304`/`ts2322`/comment append) — no standalone LLM call inside `CoderAgent`. |
| **Predictive Proactive Action Execution (`PredictiveContextCoordinator.handleUserResponse`)** | `MOCK_OR_STUB` | Returns a simulated success string unless `_mockActionExecutor` is injected. |
| **Reminders Subsystem (`backend/reminders/*`)** | `SOURCE_PRESENT` (Unwired) | Files exist on disk, **not wired** into `server.ts`, `HttpGateway.ts`, `LIVE_TOOLS`, or `frontend/`. |
| **3D VRM Avatar (`Avatar3DRenderer.tsx`) & `HolographicProjector.tsx`** | `SOURCE_PRESENT` (Unreachable UI) | `App.tsx` hardcodes `avatarMode="video"`; `HolographicProjector.tsx` is unused (replaced by `BrowserAgent.tsx`). |
| **Settings Security & Memory 4 Toggles (`SettingsPanel.tsx`)** | `MOCK_OR_STUB` (Visual-Only) | Hardcoded `onChange={() => {}}` — visually rendered only, non-interactive. |
| **Token Usage & Monetary Cost Telemetry** | `NOT_PRESENT` | Control Plane explicitly marks unavailable token counts as `UNVERIFIED`. |
| **Model Weight Fine-Tuning** | `NOT_PRESENT` | MYRAA uses system prompts, memory retrieval, KG, and project context — never fine-tunes Gemini weights. |
| **Remote Pairing Tools (`generateDevicePairCode`, `listRemoteDevices`, `revokeRemoteDevice`)** | `RETIRED` | Excluded from `ACTIVE_LIVE_TOOLS` (126) & blocked with `REMOTE_FEATURE_RETIRED`. |
| **Remote WebSocket (`/remote-live`), `?mode=remote`, 46 `/api/remote/*`, 12 `/api/ux/*` mobile/handoff routes** | `RETIRED` | Fail closed with HTTP `410 REMOTE_FEATURE_RETIRED`. |
| **Android App (`android/**`) & Cross-Device `platform/**` Contracts** | `ARCHIVED` | Excluded from desktop build; dormant legacy backend modules (`PairingManager`, `handoff/*`, `MobileWorkflowManager`, `MobileProactiveManager`, `RemoteMobileApp.tsx`, `CloudPairingModal.tsx`) unreachable. |

---

## 2. Unwired Backend Modules

1. **`backend/reminders/*`** (`ReminderService.ts`, `ReminderScheduler.ts`, `ReminderStore.ts`, `ReminderGovernance.ts`, `ReminderDeliveryManager.ts`): Zero imports in `server.ts`, `HttpGateway.ts`, `ToolOrchestrator.ts`, or `LIVE_TOOLS`.
2. **Dormant Remote / Mobile Backend Modules (Retired/Unreachable):**
   - `backend/remote/PairingManager.ts`, `backend/remote/RemoteCapabilityDispatcher.ts`
   - `backend/handoff/CrossDeviceHandoffManager.ts`, `HandoffStore.ts`
   - `backend/workflow/MobileWorkflowManager.ts`
   - `backend/companion/mobile/MobileProactiveManager.ts`
   - `backend/device/AndroidCapabilityEngine.ts`, `CrossDeviceWorkflowOrchestrator.ts`, `RemoteBridge.ts`, `SharedAccountMemoryManager.ts`
   - `HttpGateway.ts` unreachable legacy route handlers positioned behind `app.use("/api/remote")` and `app.use("/api/ux")` `410` short-circuit guards (`02_desktop_only_retirement_report.md`).
3. **`backend/research/browser/SkillProposalManager.ts` & `SelfImprovementEvaluator.ts`:** RAM-only (`Map` state lost on restart) with `autoExecutionAllowed: false`.

---

## 3. Mock / Simulated Methods & Stubs

1. **`PredictiveContextCoordinator.handleUserResponse()` (`backend/proactive/PredictiveContextCoordinator.ts`):** When no `_mockActionExecutor` is supplied, affirmative confirmation returns a simulated execution string rather than executing a real desktop/coding tool.
2. **`ProjectsDashboard.tsx` (`frontend/components/ProjectsDashboard.tsx:150-177`):** If `/api/projects*` fails or throws offline, UI silently falls back to a synthetic mock project (`"sora-ai-default"`, `"MYRAA Desktop Core"`, fake `"Antigravity"` commits).
3. **`StepExecutor.ts` (`backend/planner/StepExecutor.ts:114-116, 297-299`):**
   - `trackProjectTask` inside a planner step returns `{ result: "Task tracking skipped in planner context." }` (stubbed).
   - `verifyWorkflow` returns static `{ ok: true, verified: true }`.
4. **`CoderAgent.ts` (`backend/multiagent/agents/CoderAgent.ts:89-119`):** If neither `proposedPatch` nor `proposedContent` is passed in context, falls back to static keyword templates (`ts2304`, `ts2322`, or appending a comment).
5. **`EmbeddingEngine.ts` & `VoiceSynthesizer.ts`:** Include deterministic offline FNV-1a lexical embedding fallback and procedural PCM audio fallback when Gemini API calls fail/are offline.
6. **`ProjectContinuityResolver.getHistoricalTasks()`:** Discloses `historicalStatus: "unknown"` (`historicalLimitation`) because task history lacks full date-range snapshots.

---

## 4. Visual-Only UI Toggles (Confirmed in `SettingsPanel.tsx`)

In [`frontend/components/SettingsPanel.tsx`](file:///d:/SORA%20AI/Sora%20AI/frontend/components/SettingsPanel.tsx):
1. **`CONFIG → SECURITY → STRICT TOOL CONFIRMATION`** (`line 1045-1050`): `checked={true}`, `onChange={() => {}}` — static visual indicator only; cannot be toggled off in UI.
2. **`CONFIG → SECURITY → AUTOMATIC SECRET MASKING`** (`line 1052-1057`): `checked={true}`, `onChange={() => {}}` — static visual indicator only (`OutputDataFirewall` is always enforced in backend).
3. **`CONFIG → MEMORY → AUTO-LEARN PREFERENCES`** (`line 1144-1149`): `checked={true}`, `onChange={() => {}}` — static visual indicator only.
4. **`CONFIG → MEMORY → STRICT LOCAL MEMORY ISOLATION`** (`line 1151-1156`): `checked={false}`, `onChange={() => {}}` — static visual indicator only (remote sync is already retired in desktop-only mode).

---

## 5. Missing UI Entry Points

1. **AI Study Companion (22 tools + `/api/study/*`):** No sidebar tab, modal, or PDF viewer UI in `frontend/` — accessible only via Voice/Chat tools or REST endpoints.
2. **3D VRM Avatar (`Avatar3DRenderer.tsx` + `myraa.vrm` / `myraa2.vrm`):** No UI switch to enable 3D mode (`App.tsx` hardcodes `avatarMode="video"`).
3. **Visual Knowledge Graph Explorer:** No interactive node-edge graph canvas in UI (KG context is shown as text summaries in `AGENTS → Rollback & Memory`, `MEMORY → Verify Retrieval`, and `RESEARCH`).
4. **Unified Backup / Restore UI for `data/`:** No CLI/UI button to export/restore encrypted `data/` stores as a single bundle.

---

## 6. Security & Tool-Routing Edge Cases Found in Source

1. **`CONFIRMABLE_DESKTOP_TOOLS` vs `HIGH_RISK_TOOLS` / `CRITICAL_TOOLS` (`PendingToolConfirmationStore.ts` vs `SecurityRiskEngine.ts`):**
   - Only **10 tools** (`createFile`, `modifyFile`, `writeCodeFile`, `createPythonFile`, `renameFile`, `moveFile`, `deleteFile`, `createProjectFolder`, `runPythonScript`, `runShellCommand`) trigger the interactive local confirmation prompt (`tool_confirmation_required` + spoken `"haan"`).
   - Other `HIGH`/`CRITICAL` tools (`setVolume`, `muteToggle`, `setBrightness`, `scheduleTask`, `cancelBackgroundTask`, `requestPowerAction`, `executePowerAction`, `enableAutoStart`, `disableAutoStart`, `triggerEmergencyStop` in BALANCED mode without pre-approval) return `REQUIRE_CONFIRMATION` without interactive UI modal registration, revoking the token and blocking unless invoked via a valid planner checkpoint or UI control (e.g., `CONTROL` Hub for Emergency Stop, `volumeUp`/`volumeDown`/`brightnessUp`/`brightnessDown` for audio/brightness).
2. **`IntegrityMonitor` Baseline Drift (`backend/security/IntegrityMonitor.ts`):** `PendingToolConfirmationStore.ts` is missing from `DEFAULT_MONITORED_PATHS`, which previously caused `verifyIntegrity()` to flag `UNEXPECTED_FILE` in `backend/security/` (`05_production_readiness_audit.md`).
3. **`DesktopSecurityGate` Failed-Attempt Counter (`DesktopSecurityGate.ts:48`):** `_maxFailedAttempts = 5` tracks failures, while `05_production_readiness_audit.md` noted lockout enforcement and `>= 4`-char substring matching in `verifyPasscode` — test carefully and choose a strong unique passcode.
4. **`tools_search.py` Missing `ToolError` Import:** Calling `searchWeb`/`searchYouTube`/`searchGoogle`/`searchGitHub` with an empty `query` raises `NameError` instead of clean `ToolError`.
5. **`tools_startup.py` Auto-Start Target:** Points Windows Registry `Run\Myraa` at `start-myraa-silent.bat` (`npm run dev` workspace flow) rather than installed `MYRAA.exe`.
6. **`BASE_INSTRUCTIONS` Hardcoded User Name:** `backend/projects/ContextManager.ts` contains hardcoded `"Sandeep"` references in prompt instructions (flagged by `personality_engine_phase1.test.ts`).

---

## 7. External Credentials, Desktop Agent, Cloud & Windows Dependencies

| Dependency Category | Exact Requirements & Failure Behavior |
|---|---|
| **External API Credentials** | **`GEMINI_API_KEY`** (Google AI Studio `AIza...` or `AQ...` key in `.env` or `CONFIG → GENERAL` -> `data/secrets.json`). Required for Gemini Live (`gemini-3.1-flash-live-preview`), Memory Extractor (`gemini-3.5-flash-lite`), Vision OCR (`gemini-3.5-flash-lite`), Dynamic LLM Planner (`gemini-2.5-flash`), TTS (`gemini-2.0-flash`), and Embeddings (`gemini-embedding-001`, has offline FNV-1a fallback). |
| **Desktop Agent (`127.0.0.1:8765`)** | `desktop_agent/main.py` (or bundled `myraa-agent.exe`) must be online with matching auth token (`getDesktopAgentAuthToken()`) for all **62 `DESKTOP_TOOLS`**. Optional dependencies inside agent: **Playwright + Chromium** (for `desktopBrowser*`), **Tesseract OCR** (`tesseract.exe` for `analyzeScreenshot`/`readScreen`), **NVIDIA `nvidia-smi`** (for `gpuInfo`), **`pycaw`** (volume), **WMI** (brightness/temps). |
| **Cloud / Internet Dependencies** | Live Gemini Live WebSocket (`generativelanguage.googleapis.com`), DuckDuckGo HTML (`researchWeb` / `MultiSourceSearchEngine`), Official doc URLs (`fetchOfficialDocs` / `readUrl`), Electron renderer Web Speech API (`wakeWord.ts`). Offline mode allows UI boot & local memory/project reads, but live AI & web research fail. |
| **Windows OS Permissions** | Microphone permission (voice/wake word), Screen Capture permission (`VISION`), File write permissions on target folders, Windows Registry `HKCU\...\Run` write (`enableAutoStart`), standard non-elevated UIPI restrictions (cannot control elevated Admin windows), Windows SmartScreen warning on unsigned dev builds (`NotSigned`). |
| **Unavailable in Desktop-Only Mode** | Android mobile companion app, `/remote-live` WebSocket, `?mode=remote`, QR/6-digit PIN device pairing, cross-device workflow handoff, remote desktop control from mobile browser, and `generateDevicePairCode`/`listRemoteDevices`/`revokeRemoteDevice` tools. |
