# MYRAA Desktop AI — Complete Capability Manual, Personalization & Manual Testing Guide

> **Workspace:** `D:\SORA AI\Sora AI`  
> **Audit Mode:** Static Source-Code Inspection Only (`RUNTIME_NOT_TESTED` — no code modified, no app/tests executed).  
> **Architecture:** Standalone Windows Desktop AI (`Electron` + `Node.js/Express` + `React` + `Python Desktop Agent`).

---

## 1. Documentation Deliverables Index

| File | Purpose | Link |
|---|---|---|
| **01 — Complete 129 Tools Catalogue** | All 129 `LIVE_TOOLS` declarations, 126 `ACTIVE_LIVE_TOOLS` vs 3 retired tools, non-AI-callable tools, risk/RBAC matrix, and 10-point Hinglish guide for every tool. | [01_all_129_tools_catalogue.md](file:///d:/SORA%20AI/Sora%20AI/docs/manual_acceptance/01_all_129_tools_catalogue.md) |
| **02 — Agent Capabilities & Tool Access** | Static trace of `PlannerAgent`, `ResearcherAgent`, `CoderAgent`, `CriticAgent`, `ExecutorAgent`, `VerifierAgent`, `MultiAgentBrainCoordinator`, `AutonomousCodingEngineer`, `SelfCorrectionCoordinator`, `TaskOrchestrator`, `PlannerCoordinator`, `StepExecutor`, and other coordinators. | [02_agent_capabilities_and_tool_access.md](file:///d:/SORA%20AI/Sora%20AI/docs/manual_acceptance/02_agent_capabilities_and_tool_access.md) |
| **03 — All Features Manual** | Complete catalogue (Categories A–K) with exact UI navigation, backend services, and **L. RETIRED / ARCHIVED** remote systems. | [03_myraa_all_features_manual.md](file:///d:/SORA%20AI/Sora%20AI/docs/manual_acceptance/03_myraa_all_features_manual.md) |
| **04 — What Can MYRAA Actually Do?** | Practical safe example prompts across every major subsystem with permissions, UI setup, and clear non-promises. | [04_what_myraa_can_do.md](file:///d:/SORA%20AI/Sora%20AI/docs/manual_acceptance/04_what_myraa_can_do.md) |
| **05 — Manual Training & Personalization** | Step-by-step guide for Personality Studio, `Prompt Learn`, `RAM Temp`, `Pending Approvals`, Document Ingest, Research-to-Memory, and Project-Scoped learning (with explicit no-fine-tuning clarity). | [05_manual_training_and_personalization_guide.md](file:///d:/SORA%20AI/Sora%20AI/docs/manual_acceptance/05_manual_training_and_personalization_guide.md) |
| **06 — Hallucination Manual Testing Guide** | Truthfulness, tool-execution, coding, memory, and research hallucination tests with blank result fields. | [06_hallucination_manual_testing_guide.md](file:///d:/SORA%20AI/Sora%20AI/docs/manual_acceptance/06_hallucination_manual_testing_guide.md) |
| **07 — Complete Manual Feature Test Checklist** | All 19 subsystems (`CORE` through `FLOATING`) with step-by-step manual tests and blank `My Result` fields. | [07_complete_manual_feature_test_checklist.md](file:///d:/SORA%20AI/Sora%20AI/docs/manual_acceptance/07_complete_manual_feature_test_checklist.md) |
| **08 — Limitations & Retired Features** | Static classification (`ACTIVE_DESKTOP_PATH`, `PARTIALLY_IMPLEMENTED`, `MOCK_OR_STUB`, `ARCHIVED`, `RETIRED`, `NOT_PRESENT`), unwired modules, visual-only toggles, and OS/cloud dependencies. | [08_limitations_and_retired_features.md](file:///d:/SORA%20AI/Sora%20AI/docs/manual_acceptance/08_limitations_and_retired_features.md) |

---

## 2. Recommended Reading & Personal Testing Order

1. **Read First (Architecture & Limits):** `08_limitations_and_retired_features.md` → `03_myraa_all_features_manual.md`
2. **Understand Tools & Agents:** `01_all_129_tools_catalogue.md` → `02_agent_capabilities_and_tool_access.md`
3. **Prepare Your Test Sandbox:** Create an empty disposable folder `D:\MYRAA_SANDBOX` before running any file, coding, shell, or recovery test.
4. **Personalize MYRAA:** Follow `05_manual_training_and_personalization_guide.md` (`CONFIG → PERSONALITY` + `MEMORY → Learn & Ingest`).
5. **Run Truthfulness & Hallucination Checks:** Execute `06_hallucination_manual_testing_guide.md`.
6. **Execute Full Subsystem Checklist:** Run `07_complete_manual_feature_test_checklist.md` in order:
   `CORE → DIAGNOSTICS → SECURITY (Passcode Setup) → AI → VOICE → VISION → MEM → KNOWLEDGE → RES → PROJECT → CODE → PLAN → AGENT → RECOVERY → DESKTOP → BROWSER → STUDY → EMERGENCY → FLOATING`.

---

## 3. Master MYRAA Capability Summary

### 1. Main Features
- Real-time duplex Gemini Live voice & chat companion (`gemini-3.1-flash-live-preview`), 10-language speech & prosody engine, barge-in interruption, and Floating PiP window (`?mode=floating`).
- Governed memory & learning (`Prompt Learn`, `RAM Temp`, `Pending Approvals`, Document Ingest, 10-snapshot Versioning & Rollback, Personal Knowledge Graph).
- Epistemic Research Workspace (`RESEARCH`), Project Intelligence (`PROJECTS`), Unified-Diff Coding Workspace (`AGENTS`), Agentic DAG Control Plane (`PLANS & DAG`), Proactive Companion monitors, and Desktop OS automation (`127.0.0.1:8765`).

### 2. All Discovered Subsystems (Active + Unwired + Retired)
- **Active Desktop Subsystems:** `CORE` (Electron/React/Express), `AI` (`GeminiSessionFactory`), `VOICE`, `VISION/MULTIMODAL`, `MEM`, `KNOWLEDGE`, `RES`, `CODE`, `PROJECT`, `PLAN`, `AGENT` (`MultiAgentBrain` + `Proactive Companion`), `RECOVERY`, `DESKTOP` (Python agent), `BROWSER` (`BrowserAgent` + Playwright), `STUDY` (voice/HTTP only), `SECURITY`, `EMERGENCY`, `DIAGNOSTICS`, `FLOATING`, `EXPLAINABILITY`, `CONTEXT FUSION / INTELLIGENCE`.
- **Unwired / Dormant:** `backend/reminders/*` (unwired); `android/**`, `platform/**`, `/remote-live`, `backend/handoff/**`, `MobileWorkflowManager`, `MobileProactiveManager`, `PairingManager`, `RemoteMobileApp` (retired/archived).

### 3. All 129 Tool Names & Concise Descriptions

- **Browser & Web Research (24):** `browserOpen` (open URL in HUD), `browserSearch` (search in HUD), `browserClick` (click HUD selector/ordinal), `browserMediaControl` (play/pause/skip/volume/songNumber in HUD), `browserScroll` (scroll HUD), `browserType` (type in HUD), `browserGoBack` (HUD back), `browserTabAction` (new/close/switch HUD tab), `openWebsite` (default browser URL/shortcut), `searchWeb` (default browser multi-engine search), `searchYouTube` (default browser YT search + HUD), `searchGoogle` (default browser Google search), `searchGitHub` (default browser GitHub search), `desktopBrowserOpen` (Playwright Chromium open), `desktopBrowserNavigate` (Playwright navigate), `desktopBrowserSearch` (Playwright search), `desktopBrowserClick` (Playwright click), `desktopBrowserType` (Playwright type), `desktopBrowserFillForm` (Playwright fill & submit form), `desktopBrowserOpenTab` (Playwright new tab), `desktopBrowserCloseTab` (Playwright close tab), `desktopBrowserGoBack` (Playwright back), `desktopBrowserGoForward` (Playwright forward), `desktopBrowserScroll` (Playwright scroll).
- **Desktop Application & Window Control (7):** `openApplication` (launch Windows app), `openInVsCode` (open path in VS Code), `closeApplication` (close app), `minimizeWindow` (minimize window), `maximizeWindow` (maximize window), `closeWindow` (close window), `switchApplication` (focus window / Alt+Tab).
- **Windows File & Folder Management (10):** `createFile` (create text file), `modifyFile` (overwrite/append/replace file), `readFile` (read text file lines), `renameFile` (rename file), `deleteFile` (Recycle Bin / permanent delete), `moveFile` (move file), `openFolder` (open Explorer folder/drive), `openFile` (open file in default app), `listFiles` (list folder entries), `searchFiles` (glob/content file search).
- **Shell & Terminal (1):** `runShellCommand` (PowerShell/CMD execution, no chaining).
- **Coding & Project Management (7):** `writeCodeFile` (write complete code file), `createProjectFolder` (scaffold folder/files), `analyzeProject` (scan project & AST), `getProjectArchitecture` (get architecture map), `searchProjectCode` (search code & AST symbols), `getProjectGitStatus` (git branch/status/commits), `trackProjectTask` (tasks, resume, continuity, historical, switch, decisions).
- **Python Execution (2):** `createPythonFile` (write runnable `.py` file), `runPythonScript` (execute `.py` and capture output).
- **Memory & Knowledge Graph (4):** `saveCustomMemory` (propose memory to approval gate), `ingestKnowledge` (chunk/embed doc or URL), `queryKnowledgeBase` (semantic vector search), `checkFreshness` (check stored doc/knowledge age).
- **Research & Information Retrieval (3):** `researchWeb` (live DuckDuckGo search + citations), `fetchOfficialDocs` (authoritative tech docs), `readUrl` (SSRF-safe URL text extract).
- **Voice, Audio & Display Control (7):** `volumeUp` (increase volume), `volumeDown` (decrease volume), `setVolume` (exact volume %), `muteToggle` (mute/unmute), `brightnessUp` (increase brightness), `brightnessDown` (decrease brightness), `setBrightness` (exact brightness %).
- **Screen & Vision (10):** `takeScreenshot` (capture screen), `saveScreenshot` (save to Pictures), `analyzeScreenshot` (full-screen OCR), `readScreen` (active window title + OCR), `captureScreenContext` (fused window + OCR context), `analyzeVisualCode` (diagnose on-screen code errors), `extractDocumentContent` (parse PDF/MD structure), `getContextAwareSuggestions` (fused next-step suggestions), `toggleContinuousScreenContext` (start/stop/pause screen loop), `getActiveWindowContext` (foreground window & history).
- **Study & Learning (22):** `loadStudyDocument`, `trackStudyPage`, `detectStudyQuestions`, `analyzeStudyDiagram`, `explainStudySection`, `toggleTeachingMode`, `getStudySessionStatus`, `setInteractiveTutorMode`, `submitStudentAnswer`, `getStudyProgress`, `startRevisionSession`, `navigateToStudyItem`, `explainRelevantDiagram`, `configureCourseProfile`, `manageSyllabus`, `researchStudyTopic`, `discoverStudyVideos`, `analyzePreviousQuestions`, `generatePersonalizedStudyPlan`, `getStudyRecommendations`, `manageDailyStudySession`, `getAcademicProgress`.
- **Agentic Planning & Proactive Workflow (12):** `planTask`, `executeTaskPlan`, `pauseTaskPlan`, `resumeTaskPlan`, `confirmCheckpoint`, `getTaskPlanStatus`, `scheduleTask`, `listBackgroundTasks`, `cancelBackgroundTask`, `getCompanionNotifications`, `updateCompanionPreferences`, `triggerProjectCheck`.
- **Clipboard Utilities (4):** `copySelected`, `pasteClipboard`, `getClipboard`, `clearClipboard`.
- **Security, Desktop Gate & Emergency Controls (6):** `requestDesktopControl`, `unlockDesktopControl`, `getDesktopControlStatus`, `triggerEmergencyStop`, `requestPowerAction`, `executePowerAction`.
- **System, Settings & Diagnostics (7):** `changeBackground`, `systemInfo`, `gpuInfo`, `temperatureInfo`, `enableAutoStart`, `disableAutoStart`, `getAutoStartStatus`.
- **Retired Remote Tools (3 — Blocked):** `generateDevicePairCode`, `listRemoteDevices`, `revokeRemoteDevice`.

*(Full 10-point Hinglish explanations for all 129 tools are in [`01_all_129_tools_catalogue.md`](file:///d:/SORA%20AI/Sora%20AI/docs/manual_acceptance/01_all_129_tools_catalogue.md).)*

### 4. Active vs. Retired Tool Count
- **Total `LIVE_TOOLS` Declarations:** `129` (`129` unique names).
- **Retired / Blocked (`RETIRED_REMOTE_TOOLS`):** `3` (`generateDevicePairCode`, `listRemoteDevices`, `revokeRemoteDevice`).
- **Active Exposed to Gemini (`ACTIVE_LIVE_TOOLS`):** `126` (`62` Python Desktop Agent + `9` Frontend Holographic UI + `55` Backend In-Process).
- **Non-AI-Callable / Internal:** `setDesktopControlPasscode`, `lockDesktopControl`, `getProjectContinuity`, `getEmergencyStopStatus`, `resetEmergencyStop`, `resetLockdown`, `runEngineeringChecks`, `verifyWorkflow`, `sharedMemory`, plus human-only HTTP approval routes.

### 5. Agent-Wise Tool Access Count
- `PlannerAgent`: **0** execution tools (DAG planning only).
- `CriticAgent`: **0** execution tools (structural/security plan validation only).
- `VerifierAgent`: **0** execution tools (`ActionVerifier` telemetry audit only).
- `ResearcherAgent`: **0** direct `LIVE_TOOLS` (4 backend read-only research methods via `KnowledgeManager` & `AdvancedResearchCoordinator`).
- `CoderAgent`: **0** direct write tools (reads workspace file + creates `UnifiedDiffEngine` diff + 1 proposed `replaceFileContent` action).
- `ExecutorAgent`: **2** controlled paths (`engineeringRunner.runSuite` + `changeSetManager.applyApprovedChangeSet`).
- `TaskPlanner`: **0** execution tools (`ProjectScanner` + `detectProjectRunners`; plans over `PLANNER_STEP_DISPATCHABLE_TOOLS`).
- `StepExecutor`: **75+** active dispatchable tools (`62` `DESKTOP_TOOLS` + `8` project/research + `runEngineeringChecks` + `sharedMemory` + `verifyWorkflow` + `write_file`; `21` mobile/retired fail closed).
- `ToolOrchestrator`: **126** active `LIVE_TOOLS` (+ `3` retired blocked).
- `AutonomousCodingEngineer`: **7** `EngineeringRunner`s + atomic `ChangeSetManager` + `GroundedDocsService` + `CodingMemoryService` + coordinates 5 specialist agents.
- `SelfCorrectionCoordinator` (`RealRecoveryExecutor`): **7** recovery strategies (incl. `ChangeSetManager` rollback/patch, `EngineeringRunner`, and `ToolOrchestrator.dispatch`).
- `CompanionCoordinator`: **6** proactive companion tools.

### 6. Desktop Automation Capabilities
62 Windows tools via Python Desktop Agent (`127.0.0.1:8765`): app launching (`openApplication`, `openInVsCode`), Explorer & file CRUD, PowerShell/CMD & Python execution, Playwright Chromium automation (11 tools), screenshots & OCR, window focus/min/max/close, clipboard, volume, brightness, hardware info, auto-start, and 2-step power actions.

### 7. Coding Capabilities
Direct code creation/execution (`createPythonFile`, `writeCodeFile`, `runPythonScript`, `runShellCommand`), repository intelligence (`analyzeProject`, `getProjectArchitecture`, `searchProjectCode`, `getProjectGitStatus`), plus `AGENTS` UI pipeline (`AutonomousCodingEngineer`: unified diff preview, SHA-256 ChangeSet snapshots, human approval token, 7 zero-shell `EngineeringRunner`s, bounded self-correction, and verified rollback).

### 8. Research Capabilities
`RESEARCH` workspace + `researchWeb`, `fetchOfficialDocs`, `readUrl` with SSRF protection, domain allowlist (`Official Documentation Only`), epistemic claim classification (`FACT`/`INFERENCE`/`HYPOTHESIS`/`VERIFIED_CONCLUSION`), contradiction detection, content-hash freshness drift checks, Markdown dossier export, and governed research-to-memory proposals.

### 9. Memory and Learning Capabilities
`Prompt Learn`, `RAM Temp` (session-only RAM), `Document Ingest` (`.md`/`.txt`/code/`.pdf`/URL), `GoverningMemoryGate` human approval queue (`memory_approval_queue.enc`), sensitive-category Step-Up PIN, 10-signal hybrid + vector retrieval, 10-snapshot memory versioning & governed rollback, and Personal Knowledge Graph (`data/knowledge_graph.json`).

### 10. Voice and Vision Capabilities
Duplex 16kHz/24kHz Gemini Live audio, 8 prebuilt voice presets, 10 languages + auto-detect, barge-in interruption, browser Web Speech wake-word (`wakeWord.ts`), live `VISION` screen sharing (max 960px frames), Tesseract OCR (`readScreen`/`analyzeScreenshot`), continuous screen perception (opt-in, Privacy Shield protected), and `LiveContextPanel`.

### 11. Agentic Task Execution Capabilities
`GoalParser` -> `TaskPlanner` -> `TaskOrchestrator` (cycle-free DAG, max 50 steps, parallel read-only waves, serialized mutations) -> `CheckpointManager` (10-min TTL, SHA-256 `argsHash`) -> `CompletionVerifier` -> `ExplainabilityService` -> `SelfCorrectionCoordinator` & startup reconciliation (`reconcilePlansOnStartup`).

### 12. Security and Approval Requirements
- Per-run `DesktopSecurityGate` (starts `LOCKED` every session; gates all 62 Python tools).
- `SecurityPolicyEngine` (`BALANCED`/`STRICT`/`PARANOID`/`LOCKDOWN`) + `SecurityRiskEngine` (`LOW`/`MEDIUM`/`HIGH`/`CRITICAL`) + RBAC (`admin`, `standard`, `read_only`, `guest`).
- Single-use HMAC `sora_conf_` tokens & `PendingToolConfirmationStore` for confirmable desktop tools (`AI_SELF_APPROVAL_BLOCKED`).
- `GoverningMemoryGate` human approval for all permanent memory writes; `ChangeSetManager` human token for coding workspace patches; `EmergencyStopCoordinator` with human-only reset.

### 13. Actual Limitations
No model weight fine-tuning; Study Companion lacks frontend UI tab; `backend/reminders/*` unwired; 4 visual-only toggles in `SettingsPanel.tsx`; `Avatar3DRenderer` (VRM) unreachable; `ProjectsDashboard` synthetic fallback on error; `PredictiveContextCoordinator.handleUserResponse` simulated without mock; `CoderAgent` keyword-template fallback when no diff provided; 10 confirmable desktop tools vs non-confirmable `HIGH`/`CRITICAL` edge case; token/cost telemetry `NOT_PRESENT`; remote/Android features `RETIRED`/`ARCHIVED`; runtime verification pending user manual execution (`RUNTIME_NOT_TESTED`).

### 14. Manual Training Methods
1. `CONFIG → PERSONALITY` (`Personality Studio`) for mode, 6 traits, language, display name, voice preset.
2. `MEMORY → Learn & Ingest → Prompt Learn` (`Scope: Owner Global` or `Project`) + `Pending Approvals` + `RAM Temp`.
3. `MEMORY → Learn & Ingest → Document Ingest` (File / Path / URL) + `Pending Approvals`.
4. `RESEARCH` (`Propose Verified to Memory`) + `Pending Approvals`.
5. `PROJECTS` (`Set Active`, `Analyze Project`, tasks) & `AGENTS` (`CodingMemoryService`).

### 15. Complete Manual Testing Order
`CORE` (`CORE-01..03`) → `DIAGNOSTICS` (`DIAGNOSTICS-01`) → `SECURITY` (`DESKTOP-01`, `SECURITY-01`) → `AI` (`AI-01..02`) → `VOICE` (`VOICE-01..02`) → `VISION` (`VISION-01..02`) → `MEM` (`MEM-01..03`) → `KNOWLEDGE` (`KNOWLEDGE-01`) → `RES` (`RES-01..02`) → `PROJECT` (`PROJECT-01`) → `CODE` (`CODE-01..02`, using `D:\MYRAA_SANDBOX`) → `PLAN` (`PLAN-01`) → `AGENT` (`AGENT-01..02`) → `RECOVERY` (`RECOVERY-01`) → `DESKTOP` (`DESKTOP-02`) → `BROWSER` (`BROWSER-01..02`) → `STUDY` (`STUDY-01`) → `EMERGENCY` (`EMERGENCY-01`) → `FLOATING` (`FLOATING-01`) → Hallucination Suite (`06_hallucination_manual_testing_guide.md`).
