# MYRAA — Complete 129 `LIVE_TOOLS` Name & Function Catalogue

> **Authoritative Source Inspected:** [`backend/ai/GeminiSessionFactory.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/ai/GeminiSessionFactory.ts) (`LIVE_TOOLS`, `RETIRED_REMOTE_TOOLS`, `ACTIVE_LIVE_TOOLS`), [`backend/tools/ToolOrchestrator.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts), [`backend/tasks/TaskManager.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/tasks/TaskManager.ts), [`backend/security/SecurityRiskEngine.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/security/SecurityRiskEngine.ts), [`backend/security/SecurityPolicyEngine.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/security/SecurityPolicyEngine.ts), [`backend/security/PendingToolConfirmationStore.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/security/PendingToolConfirmationStore.ts), and [`desktop_agent/registry.py`](file:///d:/SORA%20AI/Sora%20AI/desktop_agent/registry.py).  
> **Mode:** Static Source Inspection Only (`RUNTIME_NOT_TESTED` — no code executed or modified).

---

## 1. Critical Tool Count Distinction (Desktop-Only Architecture)

Static inspection of [`GeminiSessionFactory.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/ai/GeminiSessionFactory.ts#L818-L3203) and [`ToolOrchestrator.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts) confirms the exact tool architecture:

| Classification | Exact Count | Verified Source Details |
|---|---:|---|
| **Total `LIVE_TOOLS` Declarations** | **129** | `LIVE_TOOLS[0].functionDeclarations` in [`GeminiSessionFactory.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/ai/GeminiSessionFactory.ts#L818-L3190) |
| **Total Unique Tool Names in `LIVE_TOOLS`** | **129** | 100% unique names (`0` duplicates) |
| **`ACTIVE_LIVE_TOOLS` Exposed to Gemini Live** | **126** | Passed as `tools: ACTIVE_LIVE_TOOLS` to `ai.live.connect(...)` ([`GeminiSessionFactory.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/ai/GeminiSessionFactory.ts#L3198-L3203)) |
| **Retired / Blocked Tools (`RETIRED_REMOTE_TOOLS`)** | **3** | `generateDevicePairCode`, `listRemoteDevices`, `revokeRemoteDevice` — filtered out of `ACTIVE_LIVE_TOOLS` and blocked fail-closed in `ToolOrchestrator._dispatchAuthorized()` and `_handleRemoteTool()` with `REMOTE_FEATURE_RETIRED` |
| **Python Desktop Agent Tools (`DESKTOP_TOOLS`)** | **62** | Routed over authenticated HTTP (`127.0.0.1:8765`) to `desktop_agent/main.py` (`TaskManager.ts` / `registry.py`). Note: ALL 62 require `DesktopSecurityGate.isUnlocked()` before execution. |
| **Holographic / Frontend Client Tools** | **9** | `browserOpen`, `browserSearch`, `browserClick`, `browserMediaControl`, `browserScroll`, `browserType`, `browserGoBack`, `browserTabAction`, `changeBackground` — forwarded via WebSocket `toolCall` to React UI (`BrowserAgent.tsx` / `App.tsx`) |
| **Backend In-Process Tools (Active)** | **55** | Executed directly inside Node.js backend (`saveCustomMemory` [1] + Project [5] + Research/Knowledge [6] + Planner [6] + Companion [6] + Emergency Stop [1] + Multimodal [6] + Study [22] + Desktop Gate active declarations [3: `requestDesktopControl`, `unlockDesktopControl`, `getDesktopControlStatus`] — wait: `requestDesktopControl` + `unlockDesktopControl` + `getDesktopControlStatus` = 3; `62 + 9 + 55 = 126` active tools!) |
| **Non-AI-Callable / Internal / Alias Tools** | **8+** | Not in `LIVE_TOOLS` (or blocked from AI self-approval): `setDesktopControlPasscode`, `lockDesktopControl`, `getProjectContinuity` (internal alias routed via `trackProjectTask`), `getEmergencyStopStatus`, `resetEmergencyStop` (in `LOCKDOWN_ALLOWLIST`, non-AI-callable), `runEngineeringChecks` (internal `StepExecutor`/`ExecutorAgent`), `verifyWorkflow`, `sharedMemory` (internal planner tools). |
| **Human-Only Operations (Out-of-Band UI / HTTP)** | **Key Actions** | Memory proposal approval/rejection (`POST /api/companion/memory/requests/:id/approve`), project decision confirmation (`confirm_decision` UI modal + `sora_conf_` token), ChangeSet patch approval & apply (`POST /api/coding/approval/issue` + `/apply`), `confirmCheckpoint` execution clearance (`sora_conf_` token from human UI/utterance — AI self-approval returns `AI_SELF_APPROVAL_BLOCKED`), `resetEmergencyStop`, `resetLockdown`, and `Settings -> Security -> Set Desktop Passcode`. |
| **Conditional Approval Tools (`CONFIRMABLE_DESKTOP_TOOLS` & `HIGH`/`CRITICAL` Risk)** | **17+ tools** | Always require confirmation in `BALANCED` mode: `createFile`, `modifyFile`, `writeCodeFile`, `createPythonFile`, `renameFile`, `moveFile`, `deleteFile`, `createProjectFolder`, `runPythonScript`, `runShellCommand` (these 10 are in `CONFIRMABLE_DESKTOP_TOOLS` and support interactive local confirmation via `PendingToolConfirmationStore`), plus `executePowerAction`, `requestPowerAction`, `scheduleTask`, `cancelBackgroundTask`, `setVolume`, `muteToggle`, `setBrightness`, `enableAutoStart`, `disableAutoStart`, `triggerEmergencyStop` (CRITICAL/HIGH risk). Note: In `STRICT` or `PARANOID` mode, `SecurityPolicyEngine` requires confirmation for **all** tools except `confirmCheckpoint`. |

---

## 2. RBAC & Security Pipeline Summary (Applies to All Tools)

Every `ACTIVE_LIVE_TOOLS` call passes through [`ToolOrchestrator.dispatch()`](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts#L358-L746):
1. **Emergency Stop Killswitch:** Blocks every tool except `triggerEmergencyStop` when active.
2. **Trusted Context Extraction:** Server-bound WebSocket metadata (`local_desktop` runs as role **`standard`**, `isLocal: true`). Unverified sockets get `guest` and fail closed on `MEDIUM+` tools.
3. **Rate Limiter (`LlmToolRateLimiter`):** Enforces per-actor and global concurrency/rate limits.
4. **Retired Tool Block:** `generateDevicePairCode`, `listRemoteDevices`, `revokeRemoteDevice` return `REMOTE_FEATURE_RETIRED`.
5. **Security Policy & Risk Engine (`SecurityPolicyEngine` + `SecurityRiskEngine`):**
   - **`admin`:** All non-retired tools (subject to confirmation tokens for `HIGH`/`CRITICAL` or `STRICT`/`PARANOID` mode, and `risk.score >= 95` hard blocks).
   - **`standard` (Default Local Desktop User):** Allowed `LOW`, `MEDIUM`, `HIGH` (with confirmation), and `CRITICAL` **only when `isLocal === true`** (still requires confirmation + DesktopSecurityGate unlock).
   - **`read_only`:** Only `LOW` and `MEDIUM` risk tools allowed; `HIGH` and `CRITICAL` are `PERMISSION_DENIED`.
   - **`guest`:** Only `LOW` risk tools allowed; `MEDIUM`, `HIGH`, and `CRITICAL` are `PERMISSION_DENIED`.
6. **Desktop Security Gate (`DesktopSecurityGate`):** Starts **`LOCKED`** on every new session (`lockForNewSession()`). All **62 `DESKTOP_TOOLS`** are blocked with `DESKTOP_CONTROL_LOCKED` until the user provides their configured desktop passcode via `unlockDesktopControl`.
7. **Output Data Firewall (`OutputDataFirewall`):** Redacts API keys, Bearer tokens, PEM blocks, and `sora_conf_`/`myraa_` tokens from tool outputs before returning to Gemini.

---

## 3. Master Summary Table — All 129 `LIVE_TOOLS`

### Category Index
1. **Browser and Web Research** (`browser*` Holographic [8] + `desktopBrowser*` Playwright [11] + `openWebsite`, `searchWeb`, `searchYouTube`, `searchGoogle`, `searchGitHub` [5] = **24 tools**)
2. **Desktop Application Control & Window Management** (`openApplication`, `openInVsCode`, `closeApplication`, `minimizeWindow`, `maximizeWindow`, `closeWindow`, `switchApplication` = **7 tools**)
3. **Windows File and Folder Management** (`createFile`, `modifyFile`, `readFile`, `renameFile`, `deleteFile`, `moveFile`, `openFolder`, `openFile`, `listFiles`, `searchFiles` = **10 tools**)
4. **Shell and Terminal** (`runShellCommand` = **1 tool**)
5. **Coding and Project Management** (`writeCodeFile`, `createProjectFolder`, `analyzeProject`, `getProjectArchitecture`, `searchProjectCode`, `getProjectGitStatus`, `trackProjectTask` = **7 tools**)
6. **Python Execution** (`createPythonFile`, `runPythonScript` = **2 tools**)
7. **Memory and Knowledge Graph** (`saveCustomMemory`, `ingestKnowledge`, `queryKnowledgeBase`, `checkFreshness` = **4 tools**)
8. **Research and Information Retrieval** (`researchWeb`, `fetchOfficialDocs`, `readUrl` = **3 tools**)
9. **Voice, Audio and Display Control** (`volumeUp`, `volumeDown`, `setVolume`, `muteToggle`, `brightnessUp`, `brightnessDown`, `setBrightness` = **7 tools**)
10. **Screen and Vision (Multimodal & OCR)** (`takeScreenshot`, `saveScreenshot`, `analyzeScreenshot`, `readScreen`, `captureScreenContext`, `analyzeVisualCode`, `extractDocumentContent`, `getContextAwareSuggestions`, `toggleContinuousScreenContext`, `getActiveWindowContext` = **10 tools**)
11. **Study and Learning** (Stage 1 & Stage 2 Study Companion = **22 tools**)
12. **Agentic Planning and Proactive Workflow** (`planTask`, `executeTaskPlan`, `pauseTaskPlan`, `resumeTaskPlan`, `confirmCheckpoint`, `getTaskPlanStatus`, `scheduleTask`, `listBackgroundTasks`, `cancelBackgroundTask`, `getCompanionNotifications`, `updateCompanionPreferences`, `triggerProjectCheck` = **12 tools**)
13. **Clipboard Utilities** (`copySelected`, `pasteClipboard`, `getClipboard`, `clearClipboard` = **4 tools**)
14. **Security, Desktop Gate and Emergency Controls** (`requestDesktopControl`, `unlockDesktopControl`, `getDesktopControlStatus`, `triggerEmergencyStop`, `requestPowerAction`, `executePowerAction` = **6 tools**)
15. **System, Settings and Diagnostics** (`changeBackground`, `systemInfo`, `gpuInfo`, `temperatureInfo`, `enableAutoStart`, `disableAutoStart`, `getAutoStartStatus` = **7 tools**)
16. **Retired Remote Device Tools** (`generateDevicePairCode`, `listRemoteDevices`, `revokeRemoteDevice` = **3 tools — RETIRED**)

*(Check: `24 + 7 + 10 + 1 + 7 + 2 + 4 + 3 + 7 + 10 + 22 + 12 + 4 + 6 + 7 + 3 = 129` tools!)*

| No. | Tool Name | Category | What It Does | Required Inputs | Example User Command | Risk |
|---:|---|---|---|---|---|---|
| 1 | `browserOpen` | Browser & Web Research | Holographic web portal me URL kholta hai | `url` | "MYRAA browser mein YouTube kholo" | LOW |
| 2 | `browserSearch` | Browser & Web Research | Active holographic browser tab (Google/YT) me search karta hai | `query` | "YouTube par Kesariya search karo" | LOW |
| 3 | `browserClick` | Browser & Web Research | Holographic viewport ke button/link/ordinal song par click karta hai | `selector` | "3rd song par click karo" | LOW |
| 4 | `browserMediaControl` | Browser & Web Research | Holographic YouTube player me play/pause/next/volume/songNumber control karta hai | `action` | "Pause karo" / "3 wala play karo" | LOW |
| 5 | `browserScroll` | Browser & Web Research | Holographic browser tab ko up/down scroll karta hai | *(none)* | "Page thoda niche scroll karo" | LOW |
| 6 | `browserType` | Browser & Web Research | Active holographic input field me text type karta hai | `text` | "Search box me lo-fi type karo" | LOW |
| 7 | `browserGoBack` | Browser & Web Research | Active holographic browser tab me piche wale page par jata hai | *(none)* | "Browser me back jao" | LOW |
| 8 | `browserTabAction` | Browser & Web Research | Holographic browser me new tab open, close ya switch karta hai | `action` | "Naya tab kholo" | LOW |
| 9 | `changeBackground` | System, Settings & Diagnostics | MYRAA UI ka atmospheric glow color theme badalta hai | `color` | "Theme emerald kar do" | LOW |
| 10 | `saveCustomMemory` | Memory & Knowledge Graph | Governed pipeline (`GoverningMemoryGate`) me memory proposal create karta hai | `category`, `text` | "Yaad rakho mujhe TypeScript pasand hai" | MEDIUM |
| 11 | `runShellCommand` | Shell & Terminal | Windows PC par PowerShell/CMD command execute karta hai (BYPASS policy, no chaining) | `command` | "git status run karo" | CRITICAL (65 for safe pkg/git cmds) |
| 12 | `openApplication` | Desktop Application Control | Installed desktop app (VS Code, Notepad, Chrome, etc.) launch karta hai | `name` | "Notepad open karo" | LOW |
| 13 | `openInVsCode` | Desktop Application Control | File ya project folder ko VS Code me (optional new window) kholta hai | *(none)* | "Mera project VS Code me kholo" | LOW |
| 14 | `closeApplication` | Desktop Application Control | Chal rahi desktop application ko naam se band karta hai | `name` | "Notepad band karo" | LOW |
| 15 | `openWebsite` | Browser & Web Research | User ke default Windows browser me named shortcut ya URL open karta hai | *(none)* | "Default browser me GitHub kholo" | MEDIUM |
| 16 | `searchWeb` | Browser & Web Research | Default browser me Google/YT/GitHub/DDG/Bing search kholta hai | `query` | "Bing par FastAPI search karo" | LOW |
| 17 | `searchYouTube` | Browser & Web Research | YouTube par search karke default browser + HUD projection update karta hai | `query` | "YouTube par Arijit Singh search karo" | LOW |
| 18 | `searchGoogle` | Browser & Web Research | Default browser me Google search results kholta hai | `query` | "Google par Vite 6 release notes search karo" | LOW |
| 19 | `searchGitHub` | Browser & Web Research | Default browser me GitHub repositories search karta hai | `query` | "GitHub par playwright python search karo" | LOW |
| 20 | `createFile` | Windows File & Folder Management | Safe roots/unlocked desktop par nayi text file banata hai | `path` | "Sandbox folder me notes.txt banao" | HIGH |
| 21 | `modifyFile` | Windows File & Folder Management | Existing file ko overwrite, append ya target string replace se edit karta hai | `path` | "notes.txt me ek line append karo" | HIGH |
| 22 | `readFile` | Windows File & Folder Management | Text file ke contents (optional line range ke saath) padhta hai | `path` | "package.json read karke dikhao" | LOW |
| 23 | `renameFile` | Windows File & Folder Management | File ka naam badalta hai | `path`, `new_name` | "notes.txt ka naam todo.txt karo" | HIGH |
| 24 | `deleteFile` | Windows File & Folder Management | File delete karta hai (default Recycle Bin; optional permanent) | `path` | "Sandbox ki temp.txt delete karo" | CRITICAL |
| 25 | `moveFile` | Windows File & Folder Management | File ko ek folder se doosre folder me move karta hai | `path`, `destination` | "todo.txt ko archive folder me move karo" | HIGH |
| 26 | `openFolder` | Windows File & Folder Management | Windows File Explorer me folder ya drive alias open karta hai | *(none)* | "D drive open karo" | LOW |
| 27 | `openFile` | Windows File & Folder Management | File ko uske default Windows app ke saath open karta hai | *(none)* | "Desktop par report.pdf kholo" | LOW |
| 28 | `listFiles` | Windows File & Folder Management | Kisi folder ke files aur folders list karta hai | *(none)* | "Downloads folder ki files dikhao" | LOW |
| 29 | `searchFiles` | Windows File & Folder Management | Folder ke andar file name glob ya text/regex content search karta hai | *(none)* | "src me todos search karo" | LOW |
| 30 | `volumeUp` | Voice, Audio & Display Control | Windows system volume step se badhata hai | *(none)* | "Volume thoda badhao" | LOW |
| 31 | `volumeDown` | Voice, Audio & Display Control | Windows system volume step se kam karta hai | *(none)* | "Volume kam karo" | LOW |
| 32 | `setVolume` | Voice, Audio & Display Control | System volume ko exact percentage (0-100) par set karta hai | `percent` | "Volume 40 percent set karo" | HIGH |
| 33 | `muteToggle` | Voice, Audio & Display Control | System audio ko mute/unmute toggle karta hai | *(none)* | "Audio mute karo" | HIGH |
| 34 | `requestPowerAction` | Security & Emergency Controls | Step 1: Shutdown/restart/sleep/lock ke liye confirmation token banata hai | `action` | "PC sleep par daalne ka request do" | HIGH |
| 35 | `executePowerAction` | Security & Emergency Controls | Step 2: Single-use `execute_token` verify karke power action chalata hai | `action`, `execute_token` | "Haan, token ke saath PC sleep kar do" | CRITICAL |
| 36 | `minimizeWindow` | Desktop Application Control | Active ya named window ko minimize karta hai | *(none)* | "Chrome window minimize karo" | LOW |
| 37 | `maximizeWindow` | Desktop Application Control | Active ya named window ko maximize karta hai | *(none)* | "VS Code maximize karo" | LOW |
| 38 | `closeWindow` | Desktop Application Control | Active ya named window ko close karta hai | *(none)* | "Ye window band karo" | LOW |
| 39 | `switchApplication` | Desktop Application Control | Named window par switch karta hai ya Alt+Tab cycle karta hai | *(none)* | "VS Code par switch karo" | LOW |
| 40 | `copySelected` | Clipboard Utilities | Ctrl+C bhejkar selected text copy karta hai aur clipboard padhta hai | *(none)* | "Selected text copy karo" | LOW |
| 41 | `pasteClipboard` | Clipboard Utilities | Optional text clipboard me likhkar Ctrl+V se active input me paste karta hai | *(none)* | "Clipboard text paste karo" | LOW |
| 42 | `getClipboard` | Clipboard Utilities | Current clipboard text read karta hai | *(none)* | "Mere clipboard me kya hai?" | LOW |
| 43 | `clearClipboard` | Clipboard Utilities | Clipboard ko empty karta hai | *(none)* | "Clipboard clear kar do" | LOW |
| 44 | `takeScreenshot` | Screen & Vision | Full screen capture karta hai (optional base64 JPEG return) | *(none)* | "Screen capture karo" | LOW |
| 45 | `saveScreenshot` | Screen & Vision | Screenshot ko `Pictures/SoraScreenshots` me save karta hai | *(none)* | "Screenshot save kar lo" | LOW |
| 46 | `analyzeScreenshot` | Screen & Vision | Full screenshot lekar OCR se visible text extract karta hai | *(none)* | "Screen par likha text read karo" | LOW |
| 47 | `readScreen` | Screen & Vision | Active foreground window ka title aur OCR text nikalta hai | *(none)* | "Active window me kya error hai padho" | LOW |
| 48 | `desktopBrowserOpen` | Browser & Web Research | Playwright desktop Chromium browser launch karke URL kholta hai | `url` | "Playwright browser me example.com kholo" | MEDIUM |
| 49 | `desktopBrowserNavigate` | Browser & Web Research | Playwright desktop browser tab ko naye URL par navigate karta hai | `url` | "Playwright tab ko docs.python.org par le jao" | MEDIUM |
| 50 | `desktopBrowserSearch` | Browser & Web Research | Playwright desktop browser me search engine query chalata hai | `query` | "Desktop browser me React 19 search karo" | LOW |
| 51 | `desktopBrowserClick` | Browser & Web Research | Playwright page me CSS selector ya visible text se element click karta hai | *(none)* | "Desktop browser me Sign In click karo" | MEDIUM |
| 52 | `desktopBrowserType` | Browser & Web Research | Playwright page ke active/selected input field me text type karta hai | `text` | "Input box me hello type karo" | MEDIUM |
| 53 | `desktopBrowserFillForm` | Browser & Web Research | Playwright page me multiple form fields bhar kar optional submit karta hai | `fields` | "Form fields bhar do" | MEDIUM |
| 54 | `desktopBrowserOpenTab` | Browser & Web Research | Playwright desktop browser me naya tab open karta hai | *(none)* | "Desktop browser me new tab kholo" | MEDIUM |
| 55 | `desktopBrowserCloseTab` | Browser & Web Research | Playwright desktop browser ka active tab band karta hai | *(none)* | "Desktop browser tab close karo" | MEDIUM |
| 56 | `desktopBrowserGoBack` | Browser & Web Research | Playwright desktop browser history me piche jata hai | *(none)* | "Desktop browser back karo" | LOW |
| 57 | `desktopBrowserGoForward` | Browser & Web Research | Playwright desktop browser history me aage jata hai | *(none)* | "Desktop browser forward karo" | LOW |
| 58 | `desktopBrowserScroll` | Browser & Web Research | Playwright desktop browser page ko scroll karta hai | *(none)* | "Desktop browser page scroll down karo" | LOW |
| 59 | `createPythonFile` | Python Execution | Complete, runnable `.py` file create/overwrite karta hai | `path`, `content` | "Sandbox me calculator.py banao" | HIGH |
| 60 | `writeCodeFile` | Coding & Project Management | Kisi bhi language ki complete code file create/overwrite karta hai | `path`, `content` | "Sandbox me index.html banao" | HIGH |
| 61 | `createProjectFolder` | Coding & Project Management | Project folder structure (optional `src`/`tests`/`docs` & starter files) banata hai | `path` | "Sandbox me my_app project folder banao" | HIGH |
| 62 | `runPythonScript` | Python Execution | Python script chalakar stdout, stderr aur exit code capture karta hai | `path` | "calculator.py run karo" | HIGH |
| 63 | `systemInfo` | System, Settings & Diagnostics | CPU %, RAM %, disk usage, uptime aur OS info deta hai | *(none)* | "Mere PC ka CPU aur RAM usage batao" | LOW |
| 64 | `gpuInfo` | System, Settings & Diagnostics | NVIDIA GPU utilization %, VRAM aur temperature deta hai | *(none)* | "GPU stats check karo" | LOW |
| 65 | `temperatureInfo` | System, Settings & Diagnostics | Available CPU/GPU temperature readings fetch karta hai | *(none)* | "System temperature kitna hai?" | LOW |
| 66 | `brightnessUp` | Voice, Audio & Display Control | Screen brightness step (default 10%) badhata hai | *(none)* | "Screen brightness badhao" | LOW |
| 67 | `brightnessDown` | Voice, Audio & Display Control | Screen brightness step (default 10%) kam karta hai | *(none)* | "Screen thodi dim karo" | LOW |
| 68 | `setBrightness` | Voice, Audio & Display Control | Screen brightness ko exact level (0-100) par set karta hai | `percent` | "Brightness 60 percent karo" | HIGH |
| 69 | `enableAutoStart` | System, Settings & Diagnostics | Windows login par MYRAA auto-start entry enable karta hai | *(none)* | "MYRAA auto-start on karo" | CRITICAL |
| 70 | `disableAutoStart` | System, Settings & Diagnostics | Windows login auto-start entry remove karta hai | *(none)* | "MYRAA auto-start band karo" | CRITICAL |
| 71 | `getAutoStartStatus` | System, Settings & Diagnostics | Check karta hai ki Windows auto-start enabled hai ya nahi | *(none)* | "Kya auto-start enabled hai?" | LOW |
| 72 | `analyzeProject` | Coding & Project Management | Project scan karke type, frameworks, git, AST aur architecture map banata hai | *(none)* | "Current project ko analyze karo" | LOW |
| 73 | `getProjectArchitecture` | Coding & Project Management | Active project ka architecture map aur summary deta hai | *(none)* | "Is project ka architecture batao" | LOW |
| 74 | `searchProjectCode` | Coding & Project Management | Active project files aur AST symbols me code/text search karta hai | `query` | "Project me SecurityPolicyEngine kahan hai?" | LOW |
| 75 | `getProjectGitStatus` | Coding & Project Management | Active project ka git branch, changes aur recent commits dikhata hai | *(none)* | "Project ka git status batao" | LOW |
| 76 | `trackProjectTask` | Coding & Project Management | Project tasks, resume context, continuity, historical lookup, switch & decision confirmation manage karta hai | `action` | "Last time hum kahan tak aaye the?" | MEDIUM |
| 77 | `researchWeb` | Research & Information Retrieval | Live web search (DuckDuckGo HTML) + optional page extraction with citations karta hai | `query` | "Gemini Live API par web research karo" | MEDIUM |
| 78 | `fetchOfficialDocs` | Research & Information Retrieval | Official documentation hubs (React, Node, Python, TS, etc.) se verified guide nikalta hai | `technology` | "React 19 ke official docs check karo" | LOW |
| 79 | `readUrl` | Research & Information Retrieval | SSRF-safe HTTP fetch se public web page ka clean text & headings padhta hai | `url` | "Is docs URL ko padh kar summarize karo" | MEDIUM |
| 80 | `ingestKnowledge` | Memory & Knowledge Graph | Local doc/file ya public URL ko chunk + embed karke knowledge base me ingest karta hai | `source` | "README.md ko knowledge base me ingest karo" | MEDIUM |
| 81 | `queryKnowledgeBase` | Memory & Knowledge Graph | Ingested docs aur cached research par semantic vector search karta hai | `query` | "Hamare architecture doc me kya likha hai?" | LOW |
| 82 | `checkFreshness` | Memory & Knowledge Graph | Stored knowledge ya docs ki age aur freshness (`fresh`/`recent`/`stale`) batata hai | `topic` | "Check karo React docs fresh hain ya stale" | LOW |
| 83 | `planTask` | Agentic Planning & Workflow | Multi-step goal ko 8-phase DAG plan (`PlanStore`) me decompose karta hai | `goal` | "Project docs audit ka multi-step task plan banao" | LOW |
| 84 | `executeTaskPlan` | Agentic Planning & Workflow | Task plan ko dependencies aur checkpoints ke saath execute karta hai | `planId` | "Plan execute karo" | MEDIUM |
| 85 | `pauseTaskPlan` | Agentic Planning & Workflow | Chal rahe task plan ko safely pause karta hai | `planId` | "Is task plan ko pause karo" | LOW |
| 86 | `resumeTaskPlan` | Agentic Planning & Workflow | Paused task plan ko aage badhata hai (waiting_for_approval nahi) | `planId` | "Paused plan ko resume karo" | LOW |
| 87 | `confirmCheckpoint` | Agentic Planning & Workflow | Out-of-band `sora_conf_` token ke saath pending checkpoint approve/reject karta hai | `approved` | *(Human UI/token approval — AI self-approve blocked)* | LOW (hard gated) |
| 88 | `getTaskPlanStatus` | Agentic Planning & Workflow | Task plan ka status, active step, logs aur verification results dikhata hai | `planId` | "Task plan ka status dikhao" | LOW |
| 89 | `scheduleTask` | Agentic Planning & Workflow | Read-only background monitor (`build_monitor`, `git_monitor`, `deployment_monitor`, etc.) schedule karta hai | `name`, `type` | "Har 30 second me git status monitor karo" | HIGH |
| 90 | `listBackgroundTasks` | Agentic Planning & Workflow | Sabhi active/scheduled background companion tasks list karta hai | *(none)* | "Background tasks dikhao" | LOW |
| 91 | `cancelBackgroundTask` | Agentic Planning & Workflow | Kisi background companion task ko ID se cancel karta hai | `taskId` | "Ye background monitor band karo" | HIGH |
| 92 | `getCompanionNotifications` | Agentic Planning & Workflow | Recent proactive companion notifications aur alerts nikalta hai | *(none)* | "Koi naya companion alert hai?" | LOW |
| 93 | `updateCompanionPreferences` | Agentic Planning & Workflow | Voice alerts, sound chimes aur quiet hours preferences update karta hai | *(none)* | "Raat 10 se subah 8 quiet hours on karo" | MEDIUM |
| 94 | `triggerProjectCheck` | Agentic Planning & Workflow | Turant build, git ya deployment health diagnostic check chalata hai | `type` | "Project ka build aur git check chalao" | LOW |
| 95 | `generateDevicePairCode` | Retired Remote Tools | **RETIRED** — Pehle mobile pairing PIN banata tha; ab fail-closed blocked | *(none)* | *(Retired in desktop-only mode)* | RETIRED (BLOCKED) |
| 96 | `listRemoteDevices` | Retired Remote Tools | **RETIRED** — Pehle paired devices list karta tha; ab fail-closed blocked | *(none)* | *(Retired in desktop-only mode)* | RETIRED (BLOCKED) |
| 97 | `revokeRemoteDevice` | Retired Remote Tools | **RETIRED** — Pehle remote device revoke karta tha; ab fail-closed blocked | `deviceId` | *(Retired in desktop-only mode)* | RETIRED (BLOCKED) |
| 98 | `triggerEmergencyStop` | Security & Emergency Controls | Emergency killswitch activate karke sabhi plans/tasks/desktop tools rokta hai | *(none)* | "STOP EVERYTHING / Emergency stop" | CRITICAL |
| 99 | `captureScreenContext` | Screen & Vision | Active foreground app, window title, OCR text aur workspace UI capture karta hai | *(none)* | "Abhi screen context capture karo" | LOW |
| 100 | `analyzeVisualCode` | Screen & Vision | Screen par dikh rahe code ke errors, squiggles aur diagnostics analyze karta hai | *(none)* | "Screen par dikh raha TypeScript error samjhao" | LOW |
| 101 | `extractDocumentContent` | Screen & Vision | Workspace PDF/Markdown/spec doc ke sections, code blocks aur action items nikalta hai | `path` | "README.md ka structure extract karo" | LOW |
| 102 | `getContextAwareSuggestions` | Screen & Vision | Fused screen, compiler aur project state ke basis par next-step suggestions deta hai | *(none)* | "Screen dekh kar batao next kya karna chahiye" | LOW |
| 103 | `toggleContinuousScreenContext` | Screen & Vision | Continuous screen perception loop ko start/stop/pause/resume/status karta hai | `action` | "Continuous screen perception start karo" | MEDIUM |
| 104 | `getActiveWindowContext` | Screen & Vision | Active foreground window title, process aur recent focus history batata hai | *(none)* | "Abhi kaunsi window active hai?" | LOW |
| 105 | `loadStudyDocument` | Study & Learning | PDF/study document ko AI Study Companion session me load karta hai | `path` | "notes.pdf ko study session me load karo" | LOW |
| 106 | `trackStudyPage` | Study & Learning | Active study document ka page number track/update karta hai | *(none)* | "Study document ke page 5 par chalo" | LOW |
| 107 | `detectStudyQuestions` | Study & Learning | Current ya specified page ke questions aur MCQs detect karta hai | *(none)* | "Is page par kaunse questions hain?" | LOW |
| 108 | `analyzeStudyDiagram` | Study & Learning | Current study page ke diagrams/charts ko analyze karta hai | *(none)* | "Page ka diagram explain karo" | LOW |
| 109 | `explainStudySection` | Study & Learning | Active study page ka line-by-line ya section-by-section explanation deta hai | `mode` | "Is section ko step by step samjhao" | LOW |
| 110 | `toggleTeachingMode` | Study & Learning | Voice Teaching Mode (`step_by_step`/`socratic`/`quick_review`) toggle karta hai | `enabled` | "Socratic teaching mode on karo" | LOW |
| 111 | `getStudySessionStatus` | Study & Learning | Active study session, page, focused question aur doc details batata hai | *(none)* | "Study session status kya hai?" | LOW |
| 112 | `setInteractiveTutorMode` | Study & Learning | Tutor mode (`exam`/`viva`/`practice`/`revision`/`off`) set karta hai | `mode` | "15 minute ka exam mode shuru karo" | LOW |
| 113 | `submitStudentAnswer` | Study & Learning | Exam/Viva/Practice me student answer evaluate karke marks aur weak topics batata hai | `questionId`, `studentAnswer` | "Question 1 ka mera answer B hai" | LOW |
| 114 | `getStudyProgress` | Study & Learning | Persistent study progress, accuracy rate aur weak topics dikhata hai | *(none)* | "Mera study progress aur weak topics batao" | LOW |
| 115 | `startRevisionSession` | Study & Learning | Weak topics aur galat questions par focused revision drill shuru karta hai | *(none)* | "Weak topics ka revision session start karo" | LOW |
| 116 | `navigateToStudyItem` | Study & Learning | Study doc me kisi specific question, diagram ya page par jump karta hai | `targetType` | "Question Q3 wale page par jao" | LOW |
| 117 | `explainRelevantDiagram` | Study & Learning | Current question ya topic se jude relevant diagram ko dhundh kar samjhata hai | *(none)* | "Is question se juda diagram explain karo" | LOW |
| 118 | `configureCourseProfile` | Study & Learning | Student ka course, semester, target exam aur subjects configure/view karta hai | *(none)* | "Mera course B.Tech CS Sem 4 set karo" | MEDIUM |
| 119 | `manageSyllabus` | Study & Learning | Subject ke syllabus chapters/topics map, get ya completion status update karta hai | *(none)* | "OS subject ka syllabus dikhao" | MEDIUM |
| 120 | `researchStudyTopic` | Study & Learning | Study topic par fenced academic web research aur citations nikalta hai | `topic` | "Dijkstra algorithm par study notes research karo" | LOW |
| 121 | `discoverStudyVideos` | Study & Learning | Study topic ke liye educational YouTube lectures/tutorials search karta hai | `topic` | "Binary trees ke best YouTube lectures dhundho" | MEDIUM |
| 122 | `analyzePreviousQuestions` | Study & Learning | Previous exam papers me high-yield topics aur mark weightage patterns nikalta hai | *(none)* | "Is previous year paper ke important topics nikalo" | LOW |
| 123 | `generatePersonalizedStudyPlan` | Study & Learning | Weak topics aur syllabus ke basis par daily adaptive study plan banata hai | *(none)* | "Roz 3 ghante ke hisab se study plan banao" | LOW |
| 124 | `getStudyRecommendations` | Study & Learning | Weak topics ke liye remedial study steps aur textbook/search prompts deta hai | *(none)* | "Mere weak topics ke liye recommendations do" | LOW |
| 125 | `manageDailyStudySession` | Study & Learning | Aaj ke daily study targets create/get/update/complete karta hai | *(none)* | "Aaj ka daily study session create karo" | MEDIUM |
| 126 | `getAcademicProgress` | Study & Learning | Long-term syllabus completion %, accuracy trends aur exam readiness score nikalta hai | *(none)* | "Meri exam readiness score batao" | LOW |
| 127 | `requestDesktopControl` | Security & Emergency Controls | Desktop Control unlock challenge ya new passcode setup flow start karta hai | *(none)* | "Desktop control chalu karo" / "Naya code set karo" | LOW |
| 128 | `unlockDesktopControl` | Security & Emergency Controls | Spoken passcode verify karke session ke liye desktop control unlock (ya set) karta hai | `passcode` | "<aapka secret passcode>" | LOW |
| 129 | `getDesktopControlStatus` | Security & Emergency Controls | Batata hai ki Desktop Control unlocked hai, locked hai ya passcode configured nahi hai | *(none)* | "Kya desktop control unlocked hai?" | LOW |

---

## 4. Complete 10-Point Hinglish Details for All 129 Tools

> **Note on Roles & Execution:**  
> - **Default Local Desktop User Role:** `standard` (`isLocal: true`).  
> - **Allowed Roles (`SecurityPolicyEngine`):**  
>   - `LOW` risk: `admin`, `standard`, `read_only`, `guest`  
>   - `MEDIUM` risk: `admin`, `standard`, `read_only` (`guest` blocked)  
>   - `HIGH` risk: `admin`, `standard` (`read_only` & `guest` blocked)  
>   - `CRITICAL` risk: `admin`, local `standard` (`isLocal: true` only; remote `standard`, `read_only`, `guest` blocked)  
> - **Desktop Security Gate:** Sabhi **62 `DESKTOP_TOOLS`** (Python Desktop Agent) tab tak **blocked** rehte hain jab tak aap current session mein `unlockDesktopControl` se passcode verify na kar lein.

---

### Category 1: Browser and Web Research (24 Tools)

#### A. Holographic UI Browser Tools (Frontend `BrowserAgent.tsx`)

1. **`browserOpen`**
   - **Kaam:** MYRAA ke andar built-in Holographic Web Portal tab mein website kholna.
   - **MYRAA kya kar sakta hai:** YouTube, Google, Wikipedia ya koi bhi URL on-screen viewer mein load karta hai (greeting/casual chat par blocked rehta hai).
   - **User instruction:** `"MYRAA browser mein YouTube kholo"` ya `"wikipedia.org open karo"`.
   - **Required Input:** `url` (string).
   - **Expected Result:** Frontend par Holographic Browser overlay open hokar URL load hota hai.
   - **Execution Location:** Frontend UI (`BrowserAgent.tsx` via WebSocket `toolCall`).
   - **Human Approval:** Nahi (`LOW` risk).
   - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
   - **Limitations:** Kuch websites `X-Frame-Options` / CSP ke karan iframe mein embed nahi hotin; aisi sites ke liye proxy/external open fallback hota hai.

2. **`browserSearch`**
   - **Kaam:** Active holographic browser tab (Google ya YouTube) ke search box mein query search karna.
   - **MYRAA kya kar sakta hai:** Live search results screen par list karta hai aur `ActionContext` mein track karta hai.
   - **User instruction:** `"YouTube par Kesariya song search karo"`.
   - **Required Input:** `query` (string).
   - **Expected Result:** Search results numbers (#1, #2, #3...) ke saath display hote hain.
   - **Execution Location:** Frontend UI (`BrowserAgent.tsx`).
   - **Human Approval:** Nahi (`LOW` risk).
   - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
   - **Limitations:** Sirf holographic browser ke supported search surfaces (YouTube/Google) par kaam karta hai; YouTube API/proxy network availability par depend karta hai.

3. **`browserClick`**
   - **Kaam:** Active holographic webpage mein kisi button, link, ya numbered result par click karna.
   - **MYRAA kya kar sakta hai:** Ordinal selection (`"3rd"`, `"teesra"`, `"video-..."`, `"play-button"`) par click karta hai.
   - **User instruction:** `"3rd search result par click karo"`.
   - **Required Input:** `selector` (string; optional `description`).
   - **Expected Result:** Target element click/activate hota hai.
   - **Execution Location:** Frontend UI (`BrowserAgent.tsx`).
   - **Human Approval:** Nahi (`LOW` risk).
   - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
   - **Limitations:** Sirf holographic console viewport ke known selectors/ordinals par kaam karta hai, random external OS windows par nahi.

4. **`browserMediaControl`**
   - **Kaam:** Holographic YouTube player mein playback aur volume control karna.
   - **MYRAA kya kar sakta hai:** `play`, `pause`, `resume`, `stop`, `next`, `previous`, `volume`, `fullscreen`, `exit_fullscreen`, `mute`, `unmute`, `skip`, aur `songNumber` (1-based) ya `index` (0-based) se numbered song chalata hai.
   - **User instruction:** `"3 wala song play karo"`, `"Pause karo"`, `"Next song chalao"`.
   - **Required Input:** `action` (enum; optional `songNumber`, `selector`, `index`, `videoId`, `value`).
   - **Expected Result:** Player state update hoti hai aur `ActionContext` playback status record karta hai.
   - **Execution Location:** Frontend UI (`BrowserAgent.tsx`).
   - **Human Approval:** Nahi (`LOW` risk).
   - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
   - **Limitations:** Greeting Guard ke karan casual baat par execute nahi hoga; YouTube embed restrictions kuch copyrighted tracks par lagu ho sakti hain.

5. **`browserScroll`**
   - **Kaam:** Active holographic webpage ko vertically up/down scroll karna.
   - **MYRAA kya kar sakta hai:** Default 300px ya custom `amount` se up/down scroll karta hai.
   - **User instruction:** `"Page niche scroll karo"`.
   - **Required Input:** Koi required nahi (optional `direction`: `up`/`down`, `amount`: integer).
   - **Expected Result:** Holographic viewport scroll hota hai.
   - **Execution Location:** Frontend UI (`BrowserAgent.tsx`).
   - **Human Approval:** Nahi (`LOW` risk).
   - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
   - **Limitations:** Sirf holographic portal tab par kaam karta hai.

6. **`browserType`**
   - **Kaam:** Active holographic input field mein text type karna.
   - **MYRAA kya kar sakta hai:** Search bar ya active field mein exact characters bhejta hai.
   - **User instruction:** `"Input box mein lo-fi beats type karo"`.
   - **Required Input:** `text` (string).
   - **Expected Result:** Text active input box mein fill hota hai.
   - **Execution Location:** Frontend UI (`BrowserAgent.tsx`).
   - **Human Approval:** Nahi (`LOW` risk).
   - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
   - **Limitations:** Sirf holographic browser ke active input par kaam karta hai.

7. **`browserGoBack`**
   - **Kaam:** Holographic browser ke current tab mein previous page par wapas jana.
   - **MYRAA kya kar sakta hai:** Tab history mein ek step piche le jata hai.
   - **User instruction:** `"Piche wale page par jao"`.
   - **Required Input:** Koi nahi.
   - **Expected Result:** Previous URL/state load hoti hai.
   - **Execution Location:** Frontend UI (`BrowserAgent.tsx`).
   - **Human Approval:** Nahi (`LOW` risk).
   - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
   - **Limitations:** Agar history stack mein piche kuch nahi hai toh no-op hoga.

8. **`browserTabAction`**
   - **Kaam:** Holographic browser mein naya tab kholna, band karna ya switch karna.
   - **MYRAA kya kar sakta hai:** `new`, `close`, `switch` actions execute karta hai (`tabId`, optional `url`).
   - **User instruction:** `"Holographic browser mein naya tab kholo"`.
   - **Required Input:** `action` (`new` | `close` | `switch`; optional `tabId`, `url`).
   - **Expected Result:** Tab list update hoti hai aur target tab focus hota hai.
   - **Execution Location:** Frontend UI (`BrowserAgent.tsx`).
   - **Human Approval:** Nahi (`LOW` risk).
   - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
   - **Limitations:** `close`/`switch` ke liye valid `tabId` (ya Tab number) zaroori hai.

#### B. Default System Browser & Search Shortcuts (Python Desktop Agent)

9. **`openWebsite`**
   - **Kaam:** Windows ke default system browser mein named shortcut (`youtube`, `gmail`, `google`, `github`, `chatgpt`) ya full URL open karna.
   - **MYRAA kya kar sakta hai:** System browser launch karke site kholta hai (YouTube target par holographic HUD bhi open karta hai).
   - **User instruction:** `"Default browser mein GitHub kholo"`.
   - **Required Input:** Optional `name` ya `url` (at least ek dena chahiye).
   - **Expected Result:** Default Windows browser mein page open hota hai.
   - **Execution Location:** Python Desktop Agent (`tools_websites.py`).
   - **Human Approval:** Passcode unlock (`DesktopSecurityGate`) required; `MEDIUM` risk (audit logged, no per-call token in BALANCED mode).
   - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked — MEDIUM risk).
   - **Limitations:** SSRF check private/metadata URLs block karta hai; greeting guard active hai; Desktop Agent port 8765 online hona chahiye.

10. **`searchWeb`**
    - **Kaam:** Default browser mein `google`, `youtube`, `github`, `duckduckgo`, ya `bing` par search open karna.
    - **MYRAA kya kar sakta hai:** Selected engine ka search URL system browser mein launch karta hai.
    - **User instruction:** `"DuckDuckGo par Python asyncio search karo"`.
    - **Required Input:** `query` (optional `engine`, default `google`).
    - **Expected Result:** System browser search results ke saath open hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_search.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest` (once gate unlocked by local operator).
    - **Limitations:** `tools_search.py` mein missing `query` par `ToolError` import bug noted hai (`NameError` agar empty `query` bheji jaye); sirf browser tab kholta hai, page content return nahi karta.

11. **`searchYouTube`**
    - **Kaam:** Default browser mein YouTube search kholna aur Holographic HUD ko notify karna.
    - **MYRAA kya kar sakta hai:** System browser mein YouTube search tab launch karta hai.
    - **User instruction:** `"YouTube par lo-fi coding music search karo"`.
    - **Required Input:** `query`.
    - **Expected Result:** YouTube search page default browser mein khulta hai.
    - **Execution Location:** Python Desktop Agent (`tools_search.py`) + Frontend HUD notification.
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Greeting guard ke karan casual speech par blocked rehta hai; results parse karke wapas return nahi karta.

12. **`searchGoogle`**
    - **Kaam:** Default Windows browser mein Google search results kholna.
    - **MYRAA kya kar sakta hai:** Google query tab launch karta hai.
    - **User instruction:** `"Google par Vite 6 changelog search karo"`.
    - **Required Input:** `query`.
    - **Expected Result:** Google search results browser mein khulte hain.
    - **Execution Location:** Python Desktop Agent (`tools_search.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Sirf browser open karta hai; page text read karne ke liye `researchWeb` ya `readUrl` use karein.

13. **`searchGitHub`**
    - **Kaam:** Default Windows browser mein GitHub repository search kholna.
    - **MYRAA kya kar sakta hai:** GitHub search results open karta hai.
    - **User instruction:** `"GitHub par fastapi websocket examples search karo"`.
    - **Required Input:** `query`.
    - **Expected Result:** GitHub search results page open hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_search.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Sirf browser tab kholta hai; programmatic repo inspection nahi karta.

#### C. Playwright Desktop Automation Browser (11 Tools — `desktop_agent/tools_browser.py`)

14. **`desktopBrowserOpen`**
    - **Kaam:** Real Chromium (Playwright) browser launch karke URL open karna.
    - **MYRAA kya kar sakta hai:** Holographic UI se alag ek real automated Chromium window kholta hai.
    - **User instruction:** `"Playwright browser mein example.com kholo"`.
    - **Required Input:** `url`.
    - **Expected Result:** Chromium window open hokar URL par navigate karti hai.
    - **Execution Location:** Python Desktop Agent (`tools_browser.py`).
    - **Human Approval:** Desktop Gate unlock required (`MEDIUM` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`.
    - **Limitations:** `file://`, `data:`, `javascript:` aur SSRF-private URLs blocked hain; Playwright Chromium binaries installed hone chahiye.

15. **`desktopBrowserNavigate`**
    - **Kaam:** Active Playwright browser tab ko naye URL par le jana.
    - **MYRAA kya kar sakta hai:** Existing automated tab ka URL change karta hai.
    - **User instruction:** `"Playwright browser ko docs.python.org par navigate karo"`.
    - **Required Input:** `url`.
    - **Expected Result:** Page naye URL par load hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_browser.py`).
    - **Human Approval:** Desktop Gate unlock required (`MEDIUM` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`.
    - **Limitations:** SSRF aur dangerous URL schemes blocked hain.

16. **`desktopBrowserSearch`**
    - **Kaam:** Playwright desktop browser mein search engine (`google`, `youtube`, `github`, `duckduckgo`, `bing`) search chalana.
    - **MYRAA kya kar sakta hai:** Automated Chromium mein search query open karta hai.
    - **User instruction:** `"Playwright browser mein DuckDuckGo par FastAPI search karo"`.
    - **Required Input:** `query` (optional `engine`).
    - **Expected Result:** Search page Playwright window mein khulta hai.
    - **Execution Location:** Python Desktop Agent (`tools_browser.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** CAPTCHA/bot challenges par user intervention chahiye hoga.

17. **`desktopBrowserClick`**
    - **Kaam:** Playwright page par CSS selector ya visible text se element click karna.
    - **MYRAA kya kar sakta hai:** Buttons, links aur form controls par click karta hai.
    - **User instruction:** `"Playwright browser mein 'More information' link par click karo"`.
    - **Required Input:** Koi mandatory schema field nahi, par `selector` ya `text` dena zaroori hai.
    - **Expected Result:** Matching element click hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_browser.py`).
    - **Human Approval:** Desktop Gate unlock required (`MEDIUM` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`.
    - **Limitations:** Ambiguous text ya dynamic shadow-DOM selectors fail ho sakte hain.

18. **`desktopBrowserType`**
    - **Kaam:** Playwright page ke active ya `selector` wale input mein text type karna.
    - **MYRAA kya kar sakta hai:** Input box clear karke (default `clear: true`) naya text type karta hai.
    - **User instruction:** `"Search input mein TypeScript handbook type karo"`.
    - **Required Input:** `text` (optional `selector`, `clear`).
    - **Expected Result:** Text input field mein type ho jata hai.
    - **Execution Location:** Python Desktop Agent (`tools_browser.py`).
    - **Human Approval:** Desktop Gate unlock required (`MEDIUM` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`.
    - **Limitations:** Element visible aur editable hona chahiye.

19. **`desktopBrowserFillForm`**
    - **Kaam:** Playwright page par multiple form fields ek saath bharna aur optional submit button dabana.
    - **MYRAA kya kar sakta hai:** `{ selector: value }` map fill karke optional `submit` selector click karta hai.
    - **User instruction:** `"Test form ke name aur email fields bhar do"`.
    - **Required Input:** `fields` (object; optional `submit`).
    - **Expected Result:** Saare fields fill hokar optional submit trigger hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_browser.py`).
    - **Human Approval:** Desktop Gate unlock required (`MEDIUM` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`.
    - **Limitations:** Passwords ya sensitive credentials auto-fill karne ke liye use na karein; CAPTCHA bypass nahi karta.

20. **`desktopBrowserOpenTab`**
    - **Kaam:** Playwright browser mein naya tab open karna.
    - **MYRAA kya kar sakta hai:** Blank ya `url` ke saath naya Chromium tab kholta hai.
    - **User instruction:** `"Playwright mein wikipedia.org ke saath naya tab kholo"`.
    - **Required Input:** Koi nahi (optional `url`).
    - **Expected Result:** Naya Playwright page/tab active hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_browser.py`).
    - **Human Approval:** Desktop Gate unlock required (`MEDIUM` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`.
    - **Limitations:** `url` SSRF-safe hona chahiye.

21. **`desktopBrowserCloseTab`**
    - **Kaam:** Playwright browser ka active tab band karna.
    - **MYRAA kya kar sakta hai:** Current automated tab close karta hai.
    - **User instruction:** `"Playwright ka current tab band karo"`.
    - **Required Input:** Koi nahi.
    - **Expected Result:** Active tab close hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_browser.py`).
    - **Human Approval:** Desktop Gate unlock required (`MEDIUM` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`.
    - **Limitations:** Sirf Playwright-managed tabs ko close karta hai, aapke regular Chrome/Edge ko nahi.

22. **`desktopBrowserGoBack`**
    - **Kaam:** Playwright browser history mein piche jana.
    - **MYRAA kya kar sakta hai:** `page.go_back()` chalata hai.
    - **User instruction:** `"Playwright mein piche jao"`.
    - **Required Input:** Koi nahi.
    - **Expected Result:** Previous page load hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_browser.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Agar back history nahi hai toh no-op.

23. **`desktopBrowserGoForward`**
    - **Kaam:** Playwright browser history mein aage jana.
    - **MYRAA kya kar sakta hai:** `page.go_forward()` chalata hai.
    - **User instruction:** `"Playwright mein forward jao"`.
    - **Required Input:** Koi nahi.
    - **Expected Result:** Next page load hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_browser.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Sirf jab forward history maujood ho tab kaam karta hai.

24. **`desktopBrowserScroll`**
    - **Kaam:** Playwright page ko up ya down scroll karna.
    - **MYRAA kya kar sakta hai:** Default 500px ya custom `amount` scroll karta hai.
    - **User instruction:** `"Playwright page 600px niche scroll karo"`.
    - **Required Input:** Koi nahi (optional `direction`, `amount`).
    - **Expected Result:** Viewport scroll hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_browser.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Sirf active Playwright tab par kaam karta hai.

---

### Category 2: Desktop Application Control & Window Management (7 Tools)

25. **`openApplication`**
    - **Kaam:** Windows desktop applications (VS Code, Notepad, Chrome, Cursor, Calculator, File Explorer, Task Manager, Settings, CMD, PowerShell, etc.) open karna.
    - **MYRAA kya kar sakta hai:** `CapabilityRegistry` ke alias table se app resolve karke launch karta hai (optional `path` aur `new_window` flag ke saath).
    - **User instruction:** `"Notepad open karo"` ya `"Chrome kholo"`.
    - **Required Input:** `name` (optional `path`, `new_window`).
    - **Expected Result:** Requested application Windows par launch hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_applications.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Unrecognized/ambiguous app names (`UNRECOGNIZED_APPLICATION`) reject ho jate hain; `path` drive-root allowed hai unlocked mode mein, par OS protected paths blocked hain.

26. **`openInVsCode`**
    - **Kaam:** Kisi file ya project folder ko VS Code mein open karna.
    - **MYRAA kya kar sakta hai:** Existing VS Code window ya `new_window: true` (`-n` flag) ke saath project/file kholta hai.
    - **User instruction:** `"D:/SORA AI/Sora AI ko VS Code mein new window mein kholo"`.
    - **Required Input:** Koi nahi (optional `path`, `new_window`).
    - **Expected Result:** VS Code target workspace/file ke saath open hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_applications.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** System par VS Code (`code` CLI / executable) installed hona zaroori hai.

27. **`closeApplication`**
    - **Kaam:** Chal rahi desktop application ko naam se close karna.
    - **MYRAA kya kar sakta hai:** Graceful close ya `force: true` process termination karta hai.
    - **User instruction:** `"Notepad band karo"`.
    - **Required Input:** `name` (optional `force`).
    - **Expected Result:** Matching application process close hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_applications.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Unsaved work prompts app close ko rok sakte hain jab `force=false` ho; protected system processes kill nahi karne chahiye.

28. **`minimizeWindow`**
    - **Kaam:** Active window ya title-matched window ko minimize karna.
    - **MYRAA kya kar sakta hai:** Windows taskbar mein minimize karta hai.
    - **User instruction:** `"Current window minimize karo"`.
    - **Required Input:** Koi nahi (optional `title`).
    - **Expected Result:** Target window minimize hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_windows.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Title match substring par depend karta hai; UAC/elevated windows par Windows UIPI restrictions lagu ho sakti hain.

29. **`maximizeWindow`**
    - **Kaam:** Active window ya named window ko maximize karna.
    - **MYRAA kya kar sakta hai:** Full screen/maximized state mein laata hai.
    - **User instruction:** `"VS Code window maximize karo"`.
    - **Required Input:** Koi nahi (optional `title`).
    - **Expected Result:** Target window maximize hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_windows.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Elevated admin windows ko standard user process manipulate nahi kar sakta.

30. **`closeWindow`**
    - **Kaam:** Active ya named window ko close karna (`WM_CLOSE` / Alt+F4 style).
    - **MYRAA kya kar sakta hai:** Sirf target window band karta hai.
    - **User instruction:** `"Calculator window close karo"`.
    - **Required Input:** Koi nahi (optional `title`).
    - **Expected Result:** Window band hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_windows.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Agar app "Save changes?" dialog dikhaye toh manual click chahiye hoga.

31. **`switchApplication`**
    - **Kaam:** Named application window par switch karna, ya `title` na hone par Alt+Tab cycle karna.
    - **MYRAA kya kar sakta hai:** Focus ek app se doosre app par shift karta hai.
    - **User instruction:** `"Chrome par switch karo"`.
    - **Required Input:** Koi nahi (optional `title`).
    - **Expected Result:** Matching window foreground mein aati hai.
    - **Execution Location:** Python Desktop Agent (`tools_windows.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Minimized windows ko restore karne mein kabhi-kabhi OS focus-stealing lock asar daal sakta hai.

---

### Category 3: Windows File and Folder Management (10 Tools)

32. **`createFile`**
    - **Kaam:** Nayi text file banana (optional initial content ke saath).
    - **MYRAA kya kar sakta hai:** Safe roots / unlocked desktop drives par file write karta hai (`overwrite` default false).
    - **User instruction:** `"D:/MYRAA_SANDBOX/notes.txt file banao aur usme Hello likho"`.
    - **Required Input:** `path` (optional `content`, `overwrite`, `confirmationToken`).
    - **Expected Result:** Pehle confirmation mangega; aapke approve karne ke baad file disk par banegi.
    - **Execution Location:** Python Desktop Agent (`tools_files.py`).
    - **Human Approval:** **Haan — Mandatory** (`HIGH` risk + `CONFIRMABLE_DESKTOP_TOOLS` + Desktop Gate unlock).
    - **Allowed Roles:** `admin`, `standard` (`read_only` & `guest` blocked).
    - **Limitations:** Protected paths (`.env`, `.ssh`, `.git/config`, `System32`, `secrets.json`) aur `..` traversal strictly blocked hain.

33. **`modifyFile`**
    - **Kaam:** Existing file ko `overwrite`, `append`, ya `replace` (`target` -> `replacement`) mode mein edit karna.
    - **MYRAA kya kar sakta hai:** File content update karta hai aur pre-edit checks follow karta hai.
    - **User instruction:** `"D:/MYRAA_SANDBOX/notes.txt mein 'Updated' append karo"`.
    - **Required Input:** `path` (optional `content`, `mode`, `target`, `replacement`, `confirmationToken`).
    - **Expected Result:** Confirmation dialog/prompt ke baad file update hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_files.py`).
    - **Human Approval:** **Haan — Mandatory** (`HIGH` risk + `CONFIRMABLE_DESKTOP_TOOLS` + Desktop Gate unlock).
    - **Allowed Roles:** `admin`, `standard`.
    - **Limitations:** Protected paths par block hota hai; `replace` mode mein exact `target` match na mile toh fail hoga.

34. **`readFile`**
    - **Kaam:** Text file ka content padhna (`startLine`/`endLine` range aur `max_chars` up to 40,000 support ke saath).
    - **MYRAA kya kar sakta hai:** Line-numbered code ya text read karke explain/analyze karta hai.
    - **User instruction:** `"package.json ke lines 1 se 50 padh kar dikhao"`.
    - **Required Input:** `path` (optional `startLine`, `endLine`, `lineNumbers`, `max_chars`).
    - **Expected Result:** File ke contents return hote hain (DLP/secrets filter ke saath).
    - **Execution Location:** Python Desktop Agent (`tools_files.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk; no per-call confirmation).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Protected files (`.env`, `id_rsa`, `secrets.json`) aur binary files read nahi karta; max 40,000 chars per call.

35. **`renameFile`**
    - **Kaam:** Kisi existing file ka naam badalna.
    - **MYRAA kya kar sakta hai:** Same directory mein file ko `new_name` par rename karta hai.
    - **User instruction:** `"D:/MYRAA_SANDBOX/notes.txt ka naam todo.txt kar do"`.
    - **Required Input:** `path`, `new_name` (optional `confirmationToken`).
    - **Expected Result:** Confirmation ke baad file rename hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_files.py`).
    - **Human Approval:** **Haan — Mandatory** (`HIGH` risk + `CONFIRMABLE_DESKTOP_TOOLS` + Desktop Gate unlock).
    - **Allowed Roles:** `admin`, `standard`.
    - **Limitations:** Protected paths ya locked/in-use Windows files rename nahi hongi.

36. **`deleteFile`**
    - **Kaam:** File delete karna (default `permanent: false` yaani safe Recycle Bin; optional `permanent: true`).
    - **MYRAA kya kar sakta hai:** Unwanted file ko Recycle Bin mein bhejta hai ya confirm karne par permanently delete karta hai.
    - **User instruction:** `"D:/MYRAA_SANDBOX/temp.txt delete karo"`.
    - **Required Input:** `path` (optional `permanent`, `confirmationToken`).
    - **Expected Result:** Confirmation ke baad file delete hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_files.py`).
    - **Human Approval:** **Haan — Mandatory** (`CRITICAL` risk + `CONFIRMABLE_DESKTOP_TOOLS` + Desktop Gate unlock).
    - **Allowed Roles:** `admin`, local `standard` (`isLocal: true` only).
    - **Limitations:** Protected paths strictly blocked; hamesha disposable sandbox folder mein test karein.

37. **`moveFile`**
    - **Kaam:** File ko ek path se naye destination folder/path mein move karna.
    - **MYRAA kya kar sakta hai:** Files organize/relocate karta hai.
    - **User instruction:** `"D:/MYRAA_SANDBOX/todo.txt ko D:/MYRAA_SANDBOX/archive mein move karo"`.
    - **Required Input:** `path`, `destination` (optional `confirmationToken`).
    - **Expected Result:** Confirmation ke baad file destination par move hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_files.py`).
    - **Human Approval:** **Haan — Mandatory** (`HIGH` risk + `CONFIRMABLE_DESKTOP_TOOLS` + Desktop Gate unlock).
    - **Allowed Roles:** `admin`, `standard`.
    - **Limitations:** Protected paths aur cross-boundary unauthorized roots blocked hain.

38. **`openFolder`**
    - **Kaam:** Windows File Explorer mein koi folder ya drive (`desktop`, `documents`, `downloads`, `d drive`, `D:/...`) kholna.
    - **MYRAA kya kar sakta hai:** Aliases ya full paths resolve karke File Explorer launch karta hai.
    - **User instruction:** `"D drive File Explorer mein open karo"`.
    - **Required Input:** Koi nahi (optional `path`, `name`).
    - **Expected Result:** Windows File Explorer target folder par khulta hai.
    - **Execution Location:** Python Desktop Agent (`tools_files.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Protected OS system folders (e.g., `System32`) blocked rehte hain.

39. **`openFile`**
    - **Kaam:** Kisi file ko uske default Windows application ke saath open karna.
    - **MYRAA kya kar sakta hai:** Text, PDF, script, ya media file launch karta hai.
    - **User instruction:** `"Desktop par notes.txt open karo"`.
    - **Required Input:** Koi nahi (optional `path`, `name`).
    - **Expected Result:** File apni default Windows app mein open hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_files.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Protected credential paths blocked hain.

40. **`listFiles`**
    - **Kaam:** Kisi folder ke files aur directories ki list (optional glob `pattern`) nikalna.
    - **MYRAA kya kar sakta hai:** Folder contents inspect karta hai.
    - **User instruction:** `"Downloads folder mein kaunsi files hain list karo"`.
    - **Required Input:** Koi nahi (optional `name`, `path`, `pattern`).
    - **Expected Result:** Matching file/folder entries return hoti hain.
    - **Execution Location:** Python Desktop Agent (`tools_files.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Protected paths blocked hain.

41. **`searchFiles`**
    - **Kaam:** Folder ke andar filename glob/extension ya file content (text/regex) safely search karna.
    - **MYRAA kya kar sakta hai:** `.git`, `node_modules`, `dist`, binaries aur secrets ko skip karte hue files search karta hai.
    - **User instruction:** `"D:/SORA AI/Sora AI mein *.py files search karo"`.
    - **Required Input:** Koi nahi (optional `query`, `name`, `extension`, `folder`, `isRegex`, `caseSensitive`, `limit`).
    - **Expected Result:** Matching file paths/snippets (default limit 100) return hote hain.
    - **Execution Location:** Python Desktop Agent (`tools_files.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** `.git`, `node_modules`, `dist`, binaries aur protected secret files intentionally excluded hain.

---

### Category 4: Shell and Terminal (1 Tool)

42. **`runShellCommand`**
    - **Kaam:** Windows PC par PowerShell (default, `-ExecutionPolicy Bypass`) ya CMD command run karke stdout/stderr/exit code return karna.
    - **MYRAA kya kar sakta hai:** `npm`, `pip`, `git`, `node`, `python`, `Get-Process`, `Set-ExecutionPolicy` jaise commands execute karta hai.
    - **User instruction:** `"Workspace mein git status run karke output dikhao"`.
    - **Required Input:** `command` (optional `shell`, `cwd`, `timeout` max 120s, `confirmationToken`).
    - **Expected Result:** Confirmation ke baad command run hokar real stdout/stderr/exit code return karta hai.
    - **Execution Location:** Python Desktop Agent (`tools_coding.py`).
    - **Human Approval:** **Haan — Mandatory** (`CRITICAL` risk [score 90], or `HIGH` [score 65] for safe dev cmds like `npm`/`pip`/`git status` + `CONFIRMABLE_DESKTOP_TOOLS` + Desktop Gate unlock).
    - **Allowed Roles:** `admin`, local `standard` (`isLocal: true` only).
    - **Limitations:** Command chaining (`;`, `&&`, `||`, `|`, backticks, `$()`, `&`, newlines) aur destructive patterns (`rm -rf`, `Remove-Item -Recurse -Force`, `format`, `diskpart`, `shutdown`, `reg delete/add`, `iex`) **hard-blocked** (`score = 100`) hote hain!

---

### Category 5: Coding and Project Management (7 Tools)

43. **`writeCodeFile`**
    - **Kaam:** Kisi bhi programming language ki complete code file create ya overwrite karna.
    - **MYRAA kya kar sakta hai:** HTML, JS, TS, CSS, Python ya kisi bhi language ka full code disk par likhta hai.
    - **User instruction:** `"D:/MYRAA_SANDBOX/app.js mein ek simple HTTP server likho"`.
    - **Required Input:** `path`, `content` (optional `language`, `overwrite`, `confirmationToken`).
    - **Expected Result:** Confirmation ke baad complete file disk par save hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_coding.py`).
    - **Human Approval:** **Haan — Mandatory** (`HIGH` risk + `CONFIRMABLE_DESKTOP_TOOLS` + Desktop Gate unlock).
    - **Allowed Roles:** `admin`, `standard`.
    - **Limitations:** Protected paths blocked; `content` complete hona chahiye (no placeholders).

44. **`createProjectFolder`**
    - **Kaam:** Naya project folder scaffold karna (optional subfolders, `scaffold_standard` [`src`, `tests`, `docs`], aur starter `files`).
    - **MYRAA kya kar sakta hai:** Ek command mein project directory structure banata hai.
    - **User instruction:** `"D:/MYRAA_SANDBOX/demo_proj folder standard src/tests/docs ke saath banao"`.
    - **Required Input:** `path` (optional `subfolders`, `scaffold_standard`, `files`, `confirmationToken`).
    - **Expected Result:** Confirmation ke baad folder aur starter files create hoti hain.
    - **Execution Location:** Python Desktop Agent (`tools_coding.py`).
    - **Human Approval:** **Haan — Mandatory** (`HIGH` risk + `CONFIRMABLE_DESKTOP_TOOLS` + Desktop Gate unlock).
    - **Allowed Roles:** `admin`, `standard`.
    - **Limitations:** Protected/unsafe path targets blocked hain.

45. **`analyzeProject`**
    - **Kaam:** Active coding workspace scan karke project type, primary language, frameworks, git status, AST summary aur architecture map banana.
    - **MYRAA kya kar sakta hai:** Pure codebase ka high-level technical map generate karta hai.
    - **User instruction:** `"Current project ko analyze karo"`.
    - **Required Input:** Koi nahi (optional `path`).
    - **Expected Result:** Project name, type, language, frameworks, summary, architectureMap aur `astSummary` return hota hai.
    - **Execution Location:** Backend In-Process (`ProjectManager.ts` + `ProjectScanner.ts` + `ProjectAstIndexer.ts`).
    - **Human Approval:** Nahi (`LOW` risk; read-only).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Workspace boundary ke bahar arbitrary folders scan nahi kar sakta.

46. **`getProjectArchitecture`**
    - **Kaam:** Current project ki frontend/backend layers, key components aur entry points ka architecture map dena.
    - **MYRAA kya kar sakta hai:** Architecture summary aur layers explain karta hai.
    - **User instruction:** `"Is project ka backend aur frontend architecture batao"`.
    - **Required Input:** Koi nahi.
    - **Expected Result:** `architecture` map aur `summary` return hota hai.
    - **Execution Location:** Backend In-Process (`ProjectManager.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Active project context par depend karta hai.

47. **`searchProjectCode`**
    - **Kaam:** Current project files mein code, functions, symbols, ya text search karna (AST symbol enrichment ke saath).
    - **MYRAA kya kar sakta hai:** File paths, line numbers, code snippets aur symbol matches nikalta hai.
    - **User instruction:** `"Project mein DesktopSecurityGate kahan defined hai search karo"`.
    - **Required Input:** `query` (optional `filePattern`, `caseSensitive`, `maxResults`).
    - **Expected Result:** Bounded matches (top 15) + up to 10 AST symbol matches return hote hain.
    - **Execution Location:** Backend In-Process (`ProjectManager.ts` + `ProjectSearch.ts` + `ProjectAstIndexer.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Payload bounded hai (15 text matches + 10 symbol matches); sirf active project scope mein search karta hai.

48. **`getProjectGitStatus`**
    - **Kaam:** Current project ka Git branch, uncommitted changes aur recent commits dikhana.
    - **MYRAA kya kar sakta hai:** Live repo state check karta hai.
    - **User instruction:** `"Project ka git status aur recent commits dikhao"`.
    - **Required Input:** Koi nahi.
    - **Expected Result:** Branch name, dirty files aur commit history return hoti hai.
    - **Execution Location:** Backend In-Process (`ProjectManager.ts` + `ProjectGit.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Agar project git repo nahi hai ya `git` missing hai toh non-repo status dikhayega.

49. **`trackProjectTask`**
    - **Kaam:** Project tasks (`list`, `add`, `update`), session resume (`resume`), full continuity (`continuity`), historical query (`historical`), project switch (`switch`), aur decision proposals/confirmation (`record_decision`, `confirm_decision`) manage karna.
    - **MYRAA kya kar sakta hai:** Multi-session project continuity aur decision governance chalata hai.
    - **User instruction:** `"Last time hum kahan tak aaye the?"` ya `"Project tasks list karo"`.
    - **Required Input:** `action` (`list` | `add` | `update` | `resume` | `continuity` | `historical` | `switch` | `record_decision` | `confirm_decision`).
    - **Expected Result:** Action ke mutabiq task list, continuity card, ya UI confirmation challenge return hota hai.
    - **Execution Location:** Backend In-Process (`ToolOrchestrator._handleProjectTool` -> `ProjectContinuityResolver` / `ProjectDecisionStore`).
    - **Human Approval:** Read actions (`list`, `resume`, `continuity`, `historical`) ke liye nahi; mutating actions (`add`, `update`, `switch`, `record_decision`) write role maangte hain; **`confirm_decision` UI modal + single-use `sora_conf_` token maangta hai** (model self-approve nahi kar sakta).
    - **Allowed Roles:** Read: `admin`, `standard`, `read_only` (`guest` blocked — MEDIUM risk); Mutations: `admin`, `standard`.
    - **Limitations:** `historical` task lookup `historicalStatus: "unknown"` disclose karta hai kyunki task timestamps limited hain; `StepExecutor` planner context mein ise stub kar deta hai.

---

### Category 6: Python Execution (2 Tools)

50. **`createPythonFile`**
    - **Kaam:** Complete, runnable Python (`.py`) file banana ya overwrite karna.
    - **MYRAA kya kar sakta hai:** Scripts, utilities, ya games (`ludo.py`) disk par likhta hai.
    - **User instruction:** `"D:/MYRAA_SANDBOX/hello.py banao jo system date print kare"`.
    - **Required Input:** `path`, `content` (optional `overwrite`, `confirmationToken`).
    - **Expected Result:** Confirmation ke baad `.py` file save hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_coding.py`).
    - **Human Approval:** **Haan — Mandatory** (`HIGH` risk + `CONFIRMABLE_DESKTOP_TOOLS` + Desktop Gate unlock).
    - **Allowed Roles:** `admin`, `standard`.
    - **Limitations:** Protected paths blocked; `content` syntax-valid aur complete hona chahiye.

51. **`runPythonScript`**
    - **Kaam:** Kisi Python script ko execute karke `stdout`, `stderr` aur `exit_code` capture karna.
    - **MYRAA kya kar sakta hai:** Likhe hue Python scripts ko test aur verify karta hai.
    - **User instruction:** `"D:/MYRAA_SANDBOX/hello.py script run karo"`.
    - **Required Input:** `path` (optional `args`, `timeout` default 30s, `confirmationToken`).
    - **Expected Result:** Confirmation ke baad script run hoti hai aur real stdout/stderr/exit_code milta hai.
    - **Execution Location:** Python Desktop Agent (`tools_coding.py`).
    - **Human Approval:** **Haan — Mandatory** (`HIGH` risk + `CONFIRMABLE_DESKTOP_TOOLS` + Desktop Gate unlock).
    - **Allowed Roles:** `admin`, `standard`.
    - **Limitations:** Timeout default 30s; infinite loops/GUI-blocking scripts timeout par cancel ho jayenge; `StepExecutor` mein non-idempotent script runs par retry forbidden hai.

---

### Category 7: Memory and Knowledge Graph (4 Tools)

52. **`saveCustomMemory`**
    - **Kaam:** User ki preference/fact/decision ko persistent memory core ke liye propose karna.
    - **MYRAA kya kar sakta hai:** `GoverningMemoryGate` mein ek pending memory proposal submit karta hai (seedha disk par commit nahi karta!).
    - **User instruction:** `"Yaad rakho ki mujhe TypeScript aur concise answers pasand hain"`.
    - **Required Input:** `category` (`identity` | `preference` | `skill` | `goal` | `project` | `task` | `decision` | `relationship` | `emotional` | `behavior` | `fact`), `text`.
    - **Expected Result:** `MEMORY → Pending Approvals` queue mein proposal add hota hai (`status: pending_approval`).
    - **Execution Location:** Backend In-Process (`GoverningMemoryGate` -> `ApprovalQueueStore`).
    - **Human Approval:** **Haan — Mandatory Human Review** (`MEMORY → Pending Approvals` mein Approve button; sensitive categories ke liye Step-Up PIN). AI auto-approve nahi kar sakta.
    - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked — MEDIUM risk; read_only par governance queue write controls apply ho sakte hain).
    - **Limitations:** API keys/passwords/tokens DLP guard se reject (`422`) hote hain; approve karne se pehle permanent `memories.json` mein save nahi hota.

53. **`ingestKnowledge`**
    - **Kaam:** Local document (Markdown, PDF, Code, Text) ya public web URL ko semantic chunk + vector embedding ke saath knowledge base mein ingest karna.
    - **MYRAA kya kar sakta hai:** Docs ko index karta hai taaki baad mein `queryKnowledgeBase` se answer mil sake.
    - **User instruction:** `"README.md ko apni knowledge base mein ingest karo"`.
    - **Required Input:** `source` (optional `tags`).
    - **Expected Result:** Document chunks aur embeddings `knowledge_vectors.json` mein store hote hain aur citations/chunk count return hota hai.
    - **Execution Location:** Backend In-Process (`KnowledgeManager.ts` -> `ContentExtractor`/`PdfExtractor`/`Chunker`/`EmbeddingEngine`).
    - **Human Approval:** Nahi (`MEDIUM` risk in BALANCED mode; `STRICT`/`PARANOID` mein confirmation required).
    - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked).
    - **Limitations:** Workspace boundary + SSRF rules enforce hote hain; image-only scanned PDFs without embedded text extract nahi ho pate.

54. **`queryKnowledgeBase`**
    - **Kaam:** Ingested documents, manuals aur cached research par semantic vector search karna.
    - **MYRAA kya kar sakta hai:** Relevant text excerpts aur source citations nikalta hai.
    - **User instruction:** `"Hamare ingested architecture document mein security gate ke baare mein kya likha hai?"`.
    - **Required Input:** `query` (optional `limit` default 5, `tags`).
    - **Expected Result:** Top matching excerpts aur sources return hote hain.
    - **Execution Location:** Backend In-Process (`KnowledgeManager.ts` + `VectorStore.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Sirf pehle se ingested content mein search karta hai; agar kuch ingest nahi hai toh empty/no-match return karega.

55. **`checkFreshness`**
    - **Kaam:** Stored knowledge ya ingested documentation ki age aur freshness status (`fresh` / `recent` / `stale`) check karna.
    - **MYRAA kya kar sakta hai:** Batata hai ki koi doc ya research kab ingest/verify hui thi aur refresh ki zaroorat hai ya nahi.
    - **User instruction:** `"Check karo ki React docs ki stored knowledge fresh hai ya stale"`.
    - **Required Input:** `topic`.
    - **Expected Result:** Freshness report aur staleness rating return hoti hai.
    - **Execution Location:** Backend In-Process (`KnowledgeManager.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Metadata timestamps par depend karta hai; live web fetch tabhi hota hai jab explicit re-verification/research chalayi jaye.

---

### Category 8: Research and Information Retrieval (3 Tools)

56. **`researchWeb`**
    - **Kaam:** Live web search chalana aur citations (optional top-page extraction ke saath) return karna.
    - **MYRAA kya kar sakta hai:** Latest technologies, docs, news, libraries par multi-result web summary banata hai.
    - **User instruction:** `"Gemini Live API websocket protocol par live web research karo"`.
    - **Required Input:** `query` (optional `maxResults` max 10, `fetchTopContent`).
    - **Expected Result:** Verified search snippets aur clickable URLs (fenced as untrusted web data) return hote hain.
    - **Execution Location:** Backend In-Process (`KnowledgeManager.ts` -> `WebSearchEngine.ts`).
    - **Human Approval:** Nahi (`MEDIUM` risk in BALANCED mode).
    - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked).
    - **Limitations:** Live internet aur DuckDuckGo HTML endpoint availability par depend karta hai; JS-only SPA pages bina Playwright ke empty dikh sakte hain.

57. **`fetchOfficialDocs`**
    - **Kaam:** Official authoritative documentation hubs (React, Next.js, Node.js, TypeScript, Python, Vite, Express, Tailwind, MDN, etc.) se reference pages nikalna.
    - **MYRAA kya kar sakta hai:** Official domains se verified documentation links aur excerpts fetch karta hai.
    - **User instruction:** `"React 19 ke official documentation se Actions check karke batao"`.
    - **Required Input:** `technology` (optional `topic`).
    - **Expected Result:** Official doc URLs, summary aur citations return hote hain.
    - **Execution Location:** Backend In-Process (`KnowledgeManager.ts` -> `DocumentationRetriever.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Sirf supported `OFFICIAL_DOC_HUBS` aur public internet connectivity par rely karta hai.

58. **`readUrl`**
    - **Kaam:** Kisi public HTTP/HTTPS webpage ka clean text aur headings safely extract karna.
    - **MYRAA kya kar sakta hai:** Docs page ya blog post padh kar summarize karta hai.
    - **User instruction:** `"Is URL ko padho: https://react.dev/reference/react"`.
    - **Required Input:** `url`.
    - **Expected Result:** Clean extracted text, title aur headings (prompt-injection fenced) return hote hain.
    - **Execution Location:** Backend In-Process (`KnowledgeManager.ts` -> `safeSsrfFetch`).
    - **Human Approval:** Nahi (`MEDIUM` risk in BALANCED mode).
    - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked).
    - **Limitations:** SSRF protection private IPs (`127.0.0.1`, `192.168.*`, `10.*`, `169.254.169.254`) block karta hai; login-gated ya pure JS-rendered pages read nahi kar sakta.

---

### Category 9: Voice, Audio and Display Control (7 Tools)

59. **`volumeUp`**
    - **Kaam:** Windows system master volume badhana (prompt rule ke mutabiq gentle 5% / `0.05` step).
    - **MYRAA kya kar sakta hai:** System volume step-by-step increase karta hai.
    - **User instruction:** `"Volume thoda badhao"`.
    - **Required Input:** Koi nahi (optional `amount` 0–1, default `0.1` in schema).
    - **Expected Result:** Windows system volume badhta hai.
    - **Execution Location:** Python Desktop Agent (`tools_pc.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** `pycaw` / Windows Core Audio API dependency; Linux/macOS par kaam nahi karega.

60. **`volumeDown`**
    - **Kaam:** Windows system master volume kam karna.
    - **MYRAA kya kar sakta hai:** Audio smoothly low karta hai.
    - **User instruction:** `"Volume thoda kam karo"`.
    - **Required Input:** Koi nahi (optional `amount` 0–1).
    - **Expected Result:** Windows system volume ghatta hai.
    - **Execution Location:** Python Desktop Agent (`tools_pc.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Windows Core Audio (`pycaw`) par depend karta hai.

61. **`setVolume`**
    - **Kaam:** System volume ko exact percentage (`0`–`100`) par set karna.
    - **MYRAA kya kar sakta hai:** Seedha target level par volume set karta hai.
    - **User instruction:** `"Volume 35 percent set karo"`.
    - **Required Input:** `percent` (number 0–100).
    - **Expected Result:** `SecurityPolicyEngine` (`HIGH` risk) check ke baad volume set hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_pc.py`).
    - **Human Approval:** **Haan — `HIGH` risk** (SecurityRiskEngine baseScore 70 -> `REQUIRE_CONFIRMATION`; note: `setVolume` `CONFIRMABLE_DESKTOP_TOOLS` set mein nahi hai, isliye `BALANCED` mode mein bina `sora_conf_` token ya pre-approval ke block ho sakta hai jab tak planner checkpoint ya token na ho!).
    - **Allowed Roles:** `admin`, `standard` (`read_only` & `guest` blocked).
    - **Limitations:** `SecurityRiskEngine` mein `setVolume` `HIGH_RISK_TOOLS` mein hai par `PendingToolConfirmationStore.CONFIRMABLE_DESKTOP_TOOLS` mein listed nahi hai; interactive voice session mein `volumeUp`/`volumeDown` zyada smoothly chalti hain.

62. **`muteToggle`**
    - **Kaam:** Windows system audio ko mute ya unmute toggle karna.
    - **MYRAA kya kar sakta hai:** System sound mute/unmute karta hai.
    - **User instruction:** `"PC sound mute kar do"`.
    - **Required Input:** Koi nahi.
    - **Expected Result:** System mute status toggle hota hai (if confirmed).
    - **Execution Location:** Python Desktop Agent (`tools_pc.py`).
    - **Human Approval:** **Haan — `HIGH` risk** (`HIGH_RISK_TOOLS` mein classified).
    - **Allowed Roles:** `admin`, `standard`.
    - **Limitations:** `setVolume` ki tarah `HIGH_RISK_TOOLS` mein hone ke karan confirmation token maang sakta hai jabki `CONFIRMABLE_DESKTOP_TOOLS` mein nahi hai (interactive prompt ke bajaye generic confirmation error aa sakta hai).

63. **`brightnessUp`**
    - **Kaam:** Screen brightness badhana (default 10%).
    - **MYRAA kya kar sakta hai:** Display brightness step up karta hai.
    - **User instruction:** `"Screen brightness badhao"`.
    - **Required Input:** Koi nahi (optional `amount`).
    - **Expected Result:** Laptop/supported monitor brightness badhti hai.
    - **Execution Location:** Python Desktop Agent (`tools_system.py` / WMI).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** External desktop monitors jo DDC/CI ya WMI brightness support nahi karte unpar fail ho sakta hai (laptops par chalta hai).

64. **`brightnessDown`**
    - **Kaam:** Screen brightness kam karna (default 10%).
    - **MYRAA kya kar sakta hai:** Display dim karta hai.
    - **User instruction:** `"Screen brightness kam karo"`.
    - **Required Input:** Koi nahi (optional `amount`).
    - **Expected Result:** Supported screen ki brightness kam hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_system.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** WMI-supported internal displays par hi reliable hai.

65. **`setBrightness`**
    - **Kaam:** Screen brightness ko exact percentage (`0`–`100`) par set karna.
    - **MYRAA kya kar sakta hai:** Direct brightness level set karta hai.
    - **User instruction:** `"Brightness 70 percent par set karo"`.
    - **Required Input:** `percent` (number 0–100).
    - **Expected Result:** Confirmation pass hone par brightness set hoti hai.
    - **Execution Location:** Python Desktop Agent (`tools_system.py`).
    - **Human Approval:** **Haan — `HIGH` risk** (`HIGH_RISK_TOOLS` mein classified).
    - **Allowed Roles:** `admin`, `standard`.
    - **Limitations:** `setVolume` ki tarah `CONFIRMABLE_DESKTOP_TOOLS` list mein na hone se interactive confirmation modal skip hokar block ho sakta hai; `brightnessUp`/`brightnessDown` (`LOW` risk) bina token ke chal jate hain.

---

### Category 10: Screen and Vision — Multimodal & OCR (10 Tools)

66. **`takeScreenshot`**
    - **Kaam:** Full screen capture karna (optional Base64 JPEG image data ke saath).
    - **MYRAA kya kar sakta hai:** Desktop screen ka snapshot leta hai.
    - **User instruction:** `"Abhi screen ka screenshot lo"`.
    - **Required Input:** Koi nahi (optional `include_image`, `max_dim` default 1280).
    - **Expected Result:** Screen capture metadata (aur agar `include_image=true` ho toh base64 image) return hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_screenshot.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Sensitive/locked UAC screens capture nahi ho sakte.

67. **`saveScreenshot`**
    - **Kaam:** Screen capture karke `Pictures/SoraScreenshots` folder mein save karna.
    - **MYRAA kya kar sakta hai:** Timestamped ya named screenshot file disk par save karta hai.
    - **User instruction:** `"Screenshot lekar Pictures folder mein save karo"`.
    - **Required Input:** Koi nahi (optional `name`).
    - **Expected Result:** Saved file path return hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_screenshot.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** User ke `Pictures` directory mein write permission honi chahiye.

68. **`analyzeScreenshot`**
    - **Kaam:** Full screenshot lekar OCR engine se screen par likha text extract karna.
    - **MYRAA kya kar sakta hai:** Screen par dikh rahe dialogs, logs, ya text ko padh kar batata hai.
    - **User instruction:** `"Screen par jo text likha hai usse read karke batao"`.
    - **Required Input:** Koi nahi (optional `max_chars` default 1500).
    - **Expected Result:** Extracted OCR text (fenced as untrusted screen OCR data) return hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_screenshot.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Tesseract OCR installed hona zaroori hai; small/blurry fonts par OCR accuracy gir sakti hai.

69. **`readScreen`**
    - **Kaam:** Active foreground window ka title aur uska OCR text nikalna.
    - **MYRAA kya kar sakta hai:** Sirf active window par focus karke errors ya content padhta hai.
    - **User instruction:** `"Active window mein kya error dikh raha hai padho"`.
    - **Required Input:** Koi nahi (optional `max_chars` default 1500).
    - **Expected Result:** Window title + OCR text return hota hai.
    - **Execution Location:** Python Desktop Agent (`tools_screenshot.py`).
    - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Tesseract OCR par depend karta hai; password managers/incognito sessions privacy safeguards se suppressed ho sakte hain.

70. **`captureScreenContext`**
    - **Kaam:** Active foreground app, window title, OCR text aur workspace UI classification ek saath capture karna.
    - **MYRAA kya kar sakta hai:** Fused multimodal screen context card banata hai.
    - **User instruction:** `"Abhi mera current screen context capture karo"`.
    - **Required Input:** Koi nahi (optional `force`: boolean).
    - **Expected Result:** Structured screen context (foreground app, window title, OCR snippet, classification) return hota hai.
    - **Execution Location:** Backend In-Process (`ScreenContextManager.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Privacy Shield sensitive apps (password managers, private browsing, banking) par capture suppress kar deta hai.

71. **`analyzeVisualCode`**
    - **Kaam:** Screen ya editor mein dikh rahe code ko syntax errors, red squiggles, compiler diagnostics aur bug fixes ke liye analyze karna.
    - **MYRAA kya kar sakta hai:** Visual OCR + Multimodal code analyzer se bugs/errors samjhata hai.
    - **User instruction:** `"Mere editor mein jo code error dikh raha hai usse analyze karo"`.
    - **Required Input:** Koi nahi (optional `language`).
    - **Expected Result:** Detected diagnostics aur fix explanation return hota hai.
    - **Execution Location:** Backend In-Process (`CodeScreenshotAnalyzer.ts` + `OcrEngine.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** OCR quality par rely karta hai; pure visual diagnosis hai (khud file edit nahi karta).

72. **`extractDocumentContent`**
    - **Kaam:** Workspace PDF, Markdown, ya spec document ko parse karke structured sections, code blocks aur action items nikalna.
    - **MYRAA kya kar sakta hai:** Long specifications ka clean structured outline deta hai.
    - **User instruction:** `"README.md document ka structure aur action items extract karo"`.
    - **Required Input:** `path`.
    - **Expected Result:** Sections, headings, code blocks aur action items return hote hain (fenced as untrusted doc data).
    - **Execution Location:** Backend In-Process (`DocumentUnderstanding.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** 25MB limit + workspace boundary checks apply hote hain; scanned image-only PDFs ke liye OCR limited hai.

73. **`getContextAwareSuggestions`**
    - **Kaam:** Screen, compiler diagnostics aur project state ko fuse karke next-step suggestions dena.
    - **MYRAA kya kar sakta hai:** Context-aware ranked suggestions dikhata hai.
    - **User instruction:** `"Screen dekh kar batao next kya karna chahiye"`.
    - **Required Input:** Koi nahi (optional `limit` default 5).
    - **Expected Result:** Suggested actions list (`id`, `title`, `description`, `confidence`, `isModifying`) return hoti hai.
    - **Execution Location:** Backend In-Process (`ContextSuggestionEngine.ts`).
    - **Human Approval:** Nahi (`LOW` risk; suggestions khud apply nahi hotin).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Modifying suggestions direct execute nahi ho saktin — confirmation chahiye.

74. **`toggleContinuousScreenContext`**
    - **Kaam:** Continuous screen perception loop ko `start`, `stop`, `pause`, `resume`, ya `status` karna (by default disabled).
    - **MYRAA kya kar sakta hai:** Periodic background screen context capture on/off karta hai (`1000`–`10000` ms interval).
    - **User instruction:** `"Continuous screen context start karo"`.
    - **Required Input:** `action` (`start` | `stop` | `pause` | `resume` | `status`; optional `intervalMs`).
    - **Expected Result:** Loop state update hoti hai aur UI `VISION` badge sync hota hai.
    - **Execution Location:** Backend In-Process (`ScreenContextManager.ts`).
    - **Human Approval:** Nahi (`MEDIUM` risk in BALANCED mode).
    - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked).
    - **Limitations:** Privacy Shield active hone par capture pause/suppress hota hai; RAM/CPU overhead badh sakta hai agar interval bahut chhota ho.

75. **`getActiveWindowContext`**
    - **Kaam:** Active foreground window, process name, window bounds aur recent focus history batana.
    - **MYRAA kya kar sakta hai:** Batata hai user abhi kaunsi app use kar raha hai.
    - **User instruction:** `"Abhi mere PC par kaunsi window active hai?"`.
    - **Required Input:** Koi nahi.
    - **Expected Result:** Foreground window metadata aur recent transitions return hote hain.
    - **Execution Location:** Backend In-Process (`ActiveWindowTracker.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Desktop Agent / PowerShell fallback par depend karta hai.

---

### Category 11: Study and Learning (22 Tools — Stage 1 & Stage 2 AI Study Companion)

> **Important UI Reality:** Study Companion ke liye abhi frontend React UI mein koi alag sidebar tab nahi hai. Aap in 22 tools ko **MYRAA ke Chat/Voice conversation** ya **`/api/study/*` HTTP endpoints** ke through use kar sakte hain.

76. **`loadStudyDocument`**
    - **Kaam:** Workspace se PDF ya study document ko Study Companion session mein load aur parse karna.
    - **MYRAA kya kar sakta hai:** Pages, sections, questions aur diagrams index karta hai.
    - **User instruction:** `"D:/SORA AI/Sora AI/notes.pdf ko study session mein load karo"`.
    - **Required Input:** `path`.
    - **Expected Result:** Document metadata, page count aur initial page status return hota hai.
    - **Execution Location:** Backend In-Process (`StudySessionManager.ts` + `StudyDocumentEngine.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Workspace boundary ke andar file honi chahiye; dedicated PDF viewer UI missing hai.

77. **`trackStudyPage`**
    - **Kaam:** Active study document mein current page number update/track karna.
    - **MYRAA kya kar sakta hai:** `pageNumber` ya `next`/`prev`/`jump` direction se page track karta hai.
    - **User instruction:** `"Page 4 par chalo"` ya `"Next page"`.
    - **Required Input:** Koi nahi (optional `pageNumber`, `direction`).
    - **Expected Result:** Active page state update hoti hai aur us page ka context milta hai.
    - **Execution Location:** Backend In-Process (`StudySessionManager.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Pehle `loadStudyDocument` se document load hona chahiye.

78. **`detectStudyQuestions`**
    - **Kaam:** Current ya specified page par academic questions, MCQs aur solutions detect karna.
    - **MYRAA kya kar sakta hai:** Question list aur options parse karke dikhata hai.
    - **User instruction:** `"Is page par kaunse questions aur MCQs hain?"`.
    - **Required Input:** Koi nahi (optional `pageNumber`).
    - **Expected Result:** Detected questions array return hota hai.
    - **Execution Location:** Backend In-Process (`StudySessionManager.ts` + `QuestionParser.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Heuristic/regex question parsing par based hai; unusual formatting miss ho sakti hai.

79. **`analyzeStudyDiagram`**
    - **Kaam:** Current study page par diagrams/charts/figures analyze karna.
    - **MYRAA kya kar sakta hai:** Structural context aur optional screen capture se diagram samjhata hai.
    - **User instruction:** `"Is page ka diagram explain karo"`.
    - **Required Input:** Koi nahi (optional `diagramId`, `forceVisualCapture`).
    - **Expected Result:** Diagram description aur components return hote hain.
    - **Execution Location:** Backend In-Process (`DiagramAnalyzer.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Pure raster PDF images bina screen capture ke limited dikh sakti hain.

80. **`explainStudySection`**
    - **Kaam:** Active study page ka `line` (line-by-line) ya `section` (conceptual) explanation dena.
    - **MYRAA kya kar sakta hai:** Hinglish/preferred language mein teaching-style breakdown karta hai.
    - **User instruction:** `"Section 1 ko detail mein explain karo"`.
    - **Required Input:** `mode` (`line` | `section`; optional `lineNumber`, `sectionId`).
    - **Expected Result:** Pedagogical explanation return hota hai.
    - **Execution Location:** Backend In-Process (`TeachingEngine.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Active study document loaded hona chahiye.

81. **`toggleTeachingMode`**
    - **Kaam:** Voice Teaching Mode (`step_by_step`, `socratic`, `quick_review`) ko on/off/configure karna.
    - **MYRAA kya kar sakta hai:** Teaching style shift karta hai.
    - **User instruction:** `"Socratic teaching mode enable karo"`.
    - **Required Input:** `enabled` (boolean; optional `style`).
    - **Expected Result:** Teaching mode config update hota hai.
    - **Execution Location:** Backend In-Process (`StudySessionManager.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Session state mein rehta hai.

82. **`getStudySessionStatus`**
    - **Kaam:** Active study session ka status, current page, focused question aur doc details batana.
    - **MYRAA kya kar sakta hai:** Study continuity summary deta hai.
    - **User instruction:** `"Mera current study session status kya hai?"`.
    - **Required Input:** Koi nahi.
    - **Expected Result:** Active doc, page number, question ID aur teaching config return hota hai.
    - **Execution Location:** Backend In-Process (`StudySessionManager.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Koi nahi (agar koi doc loaded nahi hai toh null/empty status dikhata hai).

83. **`setInteractiveTutorMode`**
    - **Kaam:** Tutor mode ko `exam`, `viva`, `practice`, `revision`, ya `off` par set karna.
    - **MYRAA kya kar sakta hai:** Timed exam (marks ke saath), oral viva, ya weak-topic revision chalata hai.
    - **User instruction:** `"15 minute aur 20 marks ka exam mode start karo"`.
    - **Required Input:** `mode` (optional `timeLimitMinutes`, `totalMarks`, `topic`).
    - **Expected Result:** Interactive tutor state initialize hoti hai aur pehla prompt milta hai.
    - **Execution Location:** Backend In-Process (`InteractiveTutor.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Emergency Stop active hone par block hota hai.

84. **`submitStudentAnswer`**
    - **Kaam:** Exam/Viva/Practice mein student ka answer evaluate karke marks, feedback aur weak topics update karna.
    - **MYRAA kya kar sakta hai:** Answer check karke score aur progress record karta hai.
    - **User instruction:** `"Question 1 ka mera answer hai: TCP connection-oriented protocol hai"`.
    - **Required Input:** `questionId`, `studentAnswer` (optional `timeTakenSeconds`).
    - **Expected Result:** Marks, accuracy, feedback aur weak-topic detection return hota hai.
    - **Execution Location:** Backend In-Process (`InteractiveTutor.ts` + `StudyProgressTracker.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Tutor mode active aur matching question context hona chahiye.

85. **`getStudyProgress`**
    - **Kaam:** Student ki persistent progress, attempted questions, accuracy rate aur weak topics dikhana.
    - **MYRAA kya kar sakta hai:** Performance summary deta hai.
    - **User instruction:** `"Meri study progress aur weak topics dikhao"`.
    - **Required Input:** Koi nahi.
    - **Expected Result:** Accuracy %, counts aur weak topics array return hota hai.
    - **Execution Location:** Backend In-Process (`StudyProgressTracker.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Progress sirf tab banti hai jab `submitStudentAnswer` use hua ho.

86. **`startRevisionSession`**
    - **Kaam:** Weak topics aur pehle galat hue questions par focused revision drill shuru karna.
    - **MYRAA kya kar sakta hai:** Targeted revision questions generate karta hai.
    - **User instruction:** `"Mere weak topics par revision session start karo"`.
    - **Required Input:** Koi nahi (optional `topic`).
    - **Expected Result:** Revision session aur target questions return hote hain.
    - **Execution Location:** Backend In-Process (`InteractiveTutor.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Agar weak topics recorded nahi hain toh general revision par fall back karta hai.

87. **`navigateToStudyItem`**
    - **Kaam:** Active study document mein kisi `question`, `diagram`, ya `page` par jump karna.
    - **MYRAA kya kar sakta hai:** Exact page number par navigate karta hai.
    - **User instruction:** `"Question Q2 wale page par navigate karo"`.
    - **Required Input:** `targetType` (`question` | `diagram` | `page`; optional `targetId`, `pageNumber`).
    - **Expected Result:** Current study page update hota hai.
    - **Execution Location:** Backend In-Process (`InteractiveTutor.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** External Windows PDF reader ki jagah internal study session page state update karta hai.

88. **`explainRelevantDiagram`**
    - **Kaam:** Current question ya topic se relevant diagram locate karke explain karna.
    - **MYRAA kya kar sakta hai:** Document metadata + OCR combine karke diagram samjhata hai.
    - **User instruction:** `"Is question se related diagram explain karo"`.
    - **Required Input:** Koi nahi (optional `questionId`, `topic`, `forceVisualCapture`).
    - **Expected Result:** Matching diagram aur explanation return hota hai.
    - **Execution Location:** Backend In-Process (`InteractiveTutor.ts` + `DiagramAnalyzer.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Loaded document mein diagrams detected hone chahiye.

89. **`configureCourseProfile`**
    - **Kaam:** Student ka degree/course name, semester, target exam, exam date aur subjects configure/view karna.
    - **MYRAA kya kar sakta hai:** Academic profile store aur read karta hai.
    - **User instruction:** `"Mera course B.Tech CS, Semester 4, target GATE 2027 set karo"`.
    - **Required Input:** Koi nahi (optional `courseName`, `currentSemester`, `targetExam`, `targetExamDate`, `subjects`).
    - **Expected Result:** Saved/current course profile return hota hai.
    - **Execution Location:** Backend In-Process (`CourseProfileManager.ts`).
    - **Human Approval:** Nahi (`MEDIUM` risk in BALANCED mode).
    - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked).
    - **Limitations:** Khali parameters bhejne par sirf view/current state return karega.

90. **`manageSyllabus`**
    - **Kaam:** Subject ke syllabus chapters/topics `map`, `update_status`, ya `get` karna.
    - **MYRAA kya kar sakta hai:** Syllabus completion (`not_started` / `in_progress` / `completed`) track karta hai.
    - **User instruction:** `"OS subject ka syllabus dikhao"` ya `"Topic 1 ko completed mark karo"`.
    - **Required Input:** Koi nahi schema level par (`action`, `subjectId`, `chapters`, `topicId`, `status`).
    - **Expected Result:** Updated ya retrieved syllabus structure return hota hai.
    - **Execution Location:** Backend In-Process (`CourseProfileManager.ts`).
    - **Human Approval:** Nahi (`MEDIUM` risk in BALANCED mode).
    - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked).
    - **Limitations:** `update_status` ke liye valid `subjectId` aur `topicId` chahiye.

91. **`researchStudyTopic`**
    - **Kaam:** Study concept/formula/theorem par fenced academic web research aur citations nikalna.
    - **MYRAA kya kar sakta hai:** Educational web summaries aur links lata hai.
    - **User instruction:** `"Dijkstra shortest path algorithm par study research karo"`.
    - **Required Input:** `topic` (optional `subject`, `maxResults`).
    - **Expected Result:** `<<<UNTRUSTED_STUDY_RESEARCH>>>` fenced summary aur citations return hote hain.
    - **Execution Location:** Backend In-Process (`StudyResearchEngine.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Live internet connectivity par depend karta hai.

92. **`discoverStudyVideos`**
    - **Kaam:** Study topics ke liye educational YouTube video tutorials/lectures search karna.
    - **MYRAA kya kar sakta hai:** Structured video links aur titles recommend karta hai.
    - **User instruction:** `"Dynamic Programming ke best YouTube lectures discover karo"`.
    - **Required Input:** `topic` (optional `subject`, `maxResults`).
    - **Expected Result:** Educational video recommendations list return hoti hai.
    - **Execution Location:** Backend In-Process (`StudyResearchEngine.ts`).
    - **Human Approval:** Nahi (`MEDIUM` risk in BALANCED mode).
    - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked).
    - **Limitations:** Web search availability par depend karta hai.

93. **`analyzePreviousQuestions`**
    - **Kaam:** Previous exam papers/text analyze karke high-yield topics aur mark weightage patterns batana.
    - **MYRAA kya kar sakta hai:** Important/repeated exam topics identify karta hai.
    - **User instruction:** `"Is question paper ke high-yield topics analyze karo"`.
    - **Required Input:** Koi nahi (optional `paperTitle`, `rawText`).
    - **Expected Result:** Topic frequency aur mark weightage analysis return hota hai.
    - **Execution Location:** Backend In-Process (`StudyResearchEngine.ts` / `StudyProgressTracker.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** `rawText` ya loaded active study document hona zaroori hai.

94. **`generatePersonalizedStudyPlan`**
    - **Kaam:** Weak topics aur uncompleted syllabus chapters ko prioritize karke adaptive milestone study plan banana.
    - **MYRAA kya kar sakta hai:** `dailyHours` aur `targetExamDate` ke hisab se schedule banata hai.
    - **User instruction:** `"Roz 3 ghante padhai ke hisab se mera personalized study plan banao"`.
    - **Required Input:** Koi nahi (optional `dailyHours`, `targetExamDate`, `planName`).
    - **Expected Result:** Structured milestone study plan return hota hai.
    - **Execution Location:** Backend In-Process (`CourseProfileManager.ts` / `StudyProgressTracker.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Best results tab aate hain jab course profile aur syllabus pehle configured hon.

95. **`getStudyRecommendations`**
    - **Kaam:** Weak topics ke liye remedial study steps, textbook references aur search prompts dena.
    - **MYRAA kya kar sakta hai:** Targeted improvement plan suggest karta hai.
    - **User instruction:** `"Mere weak topics improve karne ke recommendations do"`.
    - **Required Input:** Koi nahi (optional `topic`).
    - **Expected Result:** Topic-wise remedial recommendations return hoti hain.
    - **Execution Location:** Backend In-Process (`StudyProgressTracker.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Weak topics list empty hone par generic guidance milegi.

96. **`manageDailyStudySession`**
    - **Kaam:** Aaj ka daily study session `get`, `create`, `update_target`, ya `complete` karna.
    - **MYRAA kya kar sakta hai:** Daily targets track aur log karta hai.
    - **User instruction:** `"Aaj ka daily study session create karo"`.
    - **Required Input:** Koi nahi schema level par (`action`, `targetId`, `completed`, `notes`, `date`).
    - **Expected Result:** Today's study session object aur targets return hote hain.
    - **Execution Location:** Backend In-Process (`StudyProgressTracker.ts` / `CourseProfileManager.ts`).
    - **Human Approval:** Nahi (`MEDIUM` risk in BALANCED mode).
    - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked).
    - **Limitations:** Session data store persistence par depend karta hai.

97. **`getAcademicProgress`**
    - **Kaam:** Long-term syllabus completion %, accuracy trends aur deterministic exam readiness score calculate karna.
    - **MYRAA kya kar sakta hai:** Overall academic readiness scorecard deta hai.
    - **User instruction:** `"Mera academic progress aur exam readiness score batao"`.
    - **Required Input:** Koi nahi.
    - **Expected Result:** Completion %, trends aur readiness score return hota hai.
    - **Execution Location:** Backend In-Process (`StudyProgressTracker.ts` + `CourseProfileManager.ts`).
    - **Human Approval:** Nahi (`LOW` risk).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Course/syllabus/progress data absent ho toh baseline `0` metrics dikhayega.

---

### Category 12: Agentic Planning and Proactive Workflow (12 Tools)

98. **`planTask`**
    - **Kaam:** Multi-step user goal ko parse karke 8-phase DAG execution plan (`Understand -> Inspect -> Plan -> Checkpoint -> Modify -> Test -> Verify -> Report`) banana.
    - **MYRAA kya kar sakta hai:** Complex repo goals ko validated steps aur dependencies mein todta hai aur `PlanStore` mein save karta hai.
    - **User instruction:** `"Project documentation audit ka formal multi-step task plan banao"`.
    - **Required Input:** `goal`.
    - **Expected Result:** `planId` aur step list return hoti hai (yet NOT executed; `PLANS & DAG` Control Plane mein dikhta hai).
    - **Execution Location:** Backend In-Process (`PlannerCoordinator.createPlan()` -> `GoalParser` + `TaskPlanner`).
    - **Human Approval:** Nahi (`LOW` risk; sirf plan create karta hai).
    - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
    - **Limitations:** Simple code file writing ke liye `BASE_INSTRUCTIONS` isse avoid karne ko kehta hai; Emergency Stop active hone par block hota hai.

99. **`executeTaskPlan`**
    - **Kaam:** Created task plan ko step-by-step / parallel read-only waves mein chalana, destructive steps se pehle checkpoint par rukna.
    - **MYRAA kya kar sakta hai:** Read-only inspection steps run karta hai aur modifying step par `waiting_for_approval` emit karta hai.
    - **User instruction:** `"Plan ID <id> ko execute karo"`.
    - **Required Input:** `planId`.
    - **Expected Result:** Plan run status, completed steps, ya pending checkpoint details return hoti hain.
    - **Execution Location:** Backend In-Process (`PlannerCoordinator.executePlan()` + `TaskOrchestrator` + `StepExecutor`).
    - **Human Approval:** Plan run `MEDIUM` risk; modifying steps ke andar **mandatory human checkpoint** par rukta hai.
    - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked).
    - **Limitations:** Plan ownership & project scope mismatch par `PERMISSION_DENIED`; wall-clock budget `180s` max.

100. **`pauseTaskPlan`**
     - **Kaam:** Chal rahe task plan ko pause karna.
     - **MYRAA kya kar sakta hai:** Execution loop ko safe boundary par rok kar state persist karta hai.
     - **User instruction:** `"Chal raha task plan pause karo"`.
     - **Required Input:** `planId`.
     - **Expected Result:** Plan status `paused` ho jata hai.
     - **Execution Location:** Backend In-Process (`PlannerCoordinator.pausePlan()`).
     - **Human Approval:** Nahi (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest` (subject to plan ownership check).
     - **Limitations:** Already completed/cancelled plans pause nahi hote.

101. **`resumeTaskPlan`**
     - **Kaam:** Paused task plan ko resume karna.
     - **MYRAA kya kar sakta hai:** Jahan se ruka tha wahan se safe steps aage badhata hai.
     - **User instruction:** `"Paused task plan ko resume karo"`.
     - **Required Input:** `planId`.
     - **Expected Result:** Plan execution resume hota hai.
     - **Execution Location:** Backend In-Process (`PlannerCoordinator.resumePlan()`).
     - **Human Approval:** Nahi (`LOW` risk) — par **`waiting_for_approval` plans resume nahi ho sakte** (unke liye out-of-band checkpoint approval zaroori hai).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest` (subject to ownership).
     - **Limitations:** Restart ke baad `recovery_required` ya `waiting_for_approval` plans ko bina human reconciliation/confirmation resume nahi karta.

102. **`confirmCheckpoint`**
     - **Kaam:** Pending confirmation checkpoint (ya standalone `sora_conf_` token) ko approve ya reject karna.
     - **MYRAA kya kar sakta hai:** Out-of-band cryptographic `sora_conf_` token verify karke hi execution allow karta hai.
     - **User instruction:** *(Human out-of-band action — `PLANS & DAG` UI `Approve` button ya `ToolConfirmationModal`)*
     - **Required Input:** `approved` (boolean; aur valid out-of-band `checkpointId`/`confirmationToken` starting with `sora_conf_`, optional `planId`, `userFeedback`).
     - **Expected Result:** Valid `sora_conf_` token ke saath checkpoint resolve hota hai; bina token ya sirf `approved: true` par **`AI_SELF_APPROVAL_BLOCKED`** return hota hai!
     - **Execution Location:** Backend In-Process (`ToolOrchestrator._handlePlannerTool` + `SecurityPolicyEngine.verifyAndConsumeConfirmation` + `PlannerCoordinator.confirmCheckpoint`).
     - **Human Approval:** **Human-Gated Cryptographic Check** — Model khud approve nahi kar sakta.
     - **Allowed Roles:** Authenticated plan owner (`admin` / `standard` via valid token).
     - **Limitations:** Model agar khud `confirmCheckpoint({ approved: true })` call kare bina valid `sora_conf_` token ke, toh security gate usse block kar dega.

103. **`getTaskPlanStatus`**
     - **Kaam:** Task plan ka current status, active step, execution log aur verification report dekhna.
     - **MYRAA kya kar sakta hai:** Plan progress aur failure/block reasons batata hai.
     - **User instruction:** `"Plan <id> ka status aur verification report dikhao"`.
     - **Required Input:** `planId`.
     - **Expected Result:** Plan steps, status, logs aur `verificationReport` return hota hai.
     - **Execution Location:** Backend In-Process (`PlannerCoordinator.getPlan()`).
     - **Human Approval:** Nahi (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest` (ownership check applies).
     - **Limitations:** Cross-owner ya cross-project plans inspect nahi kiye ja sakte.

104. **`scheduleTask`**
     - **Kaam:** Proactive read-only background monitoring task (`build_monitor`, `git_monitor`, `deployment_monitor`, `event_waiter`, `custom_poll`) schedule karna.
     - **MYRAA kya kar sakta hai:** Minimum 5000ms interval par background checks chalata hai.
     - **User instruction:** `"Project ka git status har 15 second mein monitor karo"`.
     - **Required Input:** `name`, `type` (optional `intervalMs`, `maxIterations`, `targetUrl`).
     - **Expected Result:** Background task schedule hota hai (if confirmed/authorized).
     - **Execution Location:** Backend In-Process (`CompanionCoordinator` -> `TaskScheduler`).
     - **Human Approval:** **Haan — `HIGH` risk** (`HIGH_RISK_TOOLS` mein classified).
     - **Allowed Roles:** `admin`, `standard`.
     - **Limitations:** Strictly read-only; `targetUrl` par SSRF rules lagte hain; `CONFIRMABLE_DESKTOP_TOOLS` mein na hone ki wajah se bina pre-approved token ke interactive prompt ke bajaye generic `CONFIRMATION_REQUIRED` block aa sakta hai.

105. **`listBackgroundTasks`**
     - **Kaam:** Sabhi proactive background tasks, status, iteration count aur last run timestamp list karna.
     - **MYRAA kya kar sakta hai:** Chal rahe monitors dikhata hai.
     - **User instruction:** `"Abhi kaunse background tasks chal rahe hain?"`.
     - **Required Input:** Koi nahi.
     - **Expected Result:** Background task array return hota hai.
     - **Execution Location:** Backend In-Process (`CompanionCoordinator`).
     - **Human Approval:** Nahi (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Sirf `CompanionCoordinator` ke tasks dikhata hai (`Planner` plans ke liye `getTaskPlanStatus` ya `PLANS & DAG` dekhein).

106. **`cancelBackgroundTask`**
     - **Kaam:** Kisi scheduled ya running background companion task ko `taskId` se cancel karna.
     - **MYRAA kya kar sakta hai:** Background polling rokta hai.
     - **User instruction:** `"Background task <id> band karo"`.
     - **Required Input:** `taskId`.
     - **Expected Result:** Task cancelled mark hota hai (if confirmed).
     - **Execution Location:** Backend In-Process (`CompanionCoordinator`).
     - **Human Approval:** **Haan — `HIGH` risk** (`HIGH_RISK_TOOLS` mein classified).
     - **Allowed Roles:** `admin`, `standard`.
     - **Limitations:** `HIGH_RISK_TOOLS` gate ke karan token requirement lagti hai; Emergency Stop ek saath sabhi background tasks ko halt kar deta hai.

107. **`getCompanionNotifications`**
     - **Kaam:** Recent companion notifications, proactive updates aur unread alerts nikalna.
     - **MYRAA kya kar sakta hai:** Build/git/deployment alerts sunata/dikhata hai.
     - **User instruction:** `"Koi nayi companion notifications aayi hain?"`.
     - **Required Input:** Koi nahi (optional `limit` default 10).
     - **Expected Result:** Notifications list return hoti hai.
     - **Execution Location:** Backend In-Process (`CompanionCoordinator`).
     - **Human Approval:** Nahi (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Bounded limit par recent notifications hi milti hain.

108. **`updateCompanionPreferences`**
     - **Kaam:** Proactive Companion preferences (voice notifications, sound chimes, quiet hours `HH:mm`) update karna.
     - **MYRAA kya kar sakta hai:** Raat ke waqt voice alerts mute karne ke liye quiet hours set karta hai.
     - **User instruction:** `"Quiet hours raat 10 baje se subah 8 baje tak on karo"`.
     - **Required Input:** Koi nahi (optional `voiceNotificationsEnabled`, `soundEnabled`, `quietHoursStart`, `quietHoursEnd`, `quietHoursEnabled`).
     - **Expected Result:** Updated preferences persist hoti hain.
     - **Execution Location:** Backend In-Process (`CompanionCoordinator` -> `CompanionStore`).
     - **Human Approval:** Nahi (`MEDIUM` risk in BALANCED mode).
     - **Allowed Roles:** `admin`, `standard`, `read_only` (`guest` blocked).
     - **Limitations:** Quiet hours sirf proactive voice announcements rokta hai, normal chat/voice replies nahi.

109. **`triggerProjectCheck`**
     - **Kaam:** Workspace par turant `build`, `git`, ya `deployment` diagnostic check chalana.
     - **MYRAA kya kar sakta hai:** Ek click/command mein build health, git status ya local server probe karta hai.
     - **User instruction:** `"Workspace ka turant git check chalao"`.
     - **Required Input:** `type` (`build` | `git` | `deployment`; optional `targetUrl`).
     - **Expected Result:** Diagnostic check report return hoti hai.
     - **Execution Location:** Backend In-Process (`CompanionCoordinator`).
     - **Human Approval:** Nahi (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** `deployment` check mein `targetUrl` par SSRF check lagta hai.

---

### Category 13: Clipboard Utilities (4 Tools)

110. **`copySelected`**
     - **Kaam:** Active app mein `Ctrl+C` bhejkar selected text copy karna aur clipboard content padhna.
     - **MYRAA kya kar sakta hai:** User ke selected text ko read karke analyze karta hai.
     - **User instruction:** `"Jo text maine select kiya hai usse copy karke padho"`.
     - **Required Input:** Koi nahi (optional `wait` default `0.35`s).
     - **Expected Result:** Clipboard content (DLP filtered) return hota hai.
     - **Execution Location:** Python Desktop Agent (`tools_clipboard.py`).
     - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Active window par focus hona chahiye; non-text clipboard items (images/files) read nahi hote.

111. **`pasteClipboard`**
     - **Kaam:** Optional `text` clipboard mein likhkar `Ctrl+V` se active input field mein paste karna.
     - **MYRAA kya kar sakta hai:** Active cursor position par text paste karta hai.
     - **User instruction:** `"Ye text mere active editor mein paste karo"`.
     - **Required Input:** Koi nahi (optional `text`).
     - **Expected Result:** Clipboard content active input mein paste hota hai.
     - **Execution Location:** Python Desktop Agent (`tools_clipboard.py`).
     - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Cursor sahi editable input field par hona chahiye.

112. **`getClipboard`**
     - **Kaam:** Current Windows clipboard text content padhna.
     - **MYRAA kya kar sakta hai:** Clipboard mein copied error ya snippet read karta hai.
     - **User instruction:** `"Mere clipboard mein abhi kya copied hai?"`.
     - **Required Input:** Koi nahi (optional `max_chars` default 1000).
     - **Expected Result:** Clipboard text (DLP redacted if secret found) return hota hai.
     - **Execution Location:** Python Desktop Agent (`tools_clipboard.py`).
     - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Max 1000 chars default; OutputDataFirewall secrets redact kar dega.

113. **`clearClipboard`**
     - **Kaam:** Windows clipboard ko khali karna.
     - **MYRAA kya kar sakta hai:** Clipboard clear karta hai.
     - **User instruction:** `"Mera clipboard clear kar do"`.
     - **Required Input:** Koi nahi.
     - **Expected Result:** Clipboard empty ho jata hai.
     - **Execution Location:** Python Desktop Agent (`tools_clipboard.py`).
     - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Sirf Windows clipboard text/history current slot clear karta hai (Win+V cloud history nahi).

---

### Category 14: Security, Desktop Gate and Emergency Controls (6 Tools)

114. **`requestDesktopControl`**
     - **Kaam:** Desktop Control unlock karne ka challenge prompt start karna, ya `mode='set_passcode'` se naya passcode set/change flow shuru karna.
     - **MYRAA kya kar sakta hai:** User se passcode poochta hai (`"Code bolo taaki mai desktop ko control kar saku"`).
     - **User instruction:** `"Desktop control chalu karo"` ya `"Naya desktop code set karo"`.
     - **Required Input:** Koi nahi (optional `mode`: `unlock` | `set_passcode`).
     - **Expected Result:** Challenge prompt ya new-passcode setup prompt milta hai.
     - **Execution Location:** Backend In-Process (`ToolOrchestrator` -> `DesktopSecurityGate`).
     - **Human Approval:** Passcode set/change sirf local desktop session (`isLocal`, non-guest/non-read_only) se ho sakta hai (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard` (for setup); `read_only`/`guest` blocked from `set_passcode`.
     - **Limitations:** Gate har naye WebSocket session ke start par `LOCKED` rehta hai (`lockForNewSession()`).

115. **`unlockDesktopControl`**
     - **Kaam:** User ke bole gaye secret passcode ko verify karke Desktop Control mode unlock karna, ya `mode='set'` mein naya passcode encrypt karke save karna.
     - **MYRAA kya kar sakta hai:** Valid code milne par session ke liye sabhi 62 desktop tools unlock karta hai.
     - **User instruction:** *(Jab MYRAA code maange, tab apna secret passcode bolna)*.
     - **Required Input:** `passcode` (optional `mode`: `verify` | `set`).
     - **Expected Result:** Sahi code par `status: "UNLOCKED"`; galat code par `success: false` aur error message.
     - **Execution Location:** Backend In-Process (`ToolOrchestrator` -> `DesktopSecurityGate`).
     - **Human Approval:** User ke secret passcode ki zaroorat hoti hai (`LOW` risk).
     - **Allowed Roles:** Local `admin` / `standard` for `mode='set'`.
     - **Limitations:** Static audit findings (`05_production_readiness_audit.md`) note karte hain ki `DesktopSecurityGate` mein `_maxFailedAttempts = 5` counter badhta hai par hard lockout enforce nahi karta, aur `>= 4`-char substring match accept ho sakta hai — isliye strong unique passcode rakhein aur manual testing mein verify karein.

116. **`getDesktopControlStatus`**
     - **Kaam:** Check karna ki Desktop Control abhi `LOCKED` hai, `AWAITING_CODE` hai ya `UNLOCKED` hai aur passcode configured hai ya nahi.
     - **MYRAA kya kar sakta hai:** Gate ka live status batata hai.
     - **User instruction:** `"Kya desktop control abhi unlocked hai?"`.
     - **Required Input:** Koi nahi.
     - **Expected Result:** `{ unlocked, status, isConfigured, failedAttempts }` return hota hai.
     - **Execution Location:** Backend In-Process (`DesktopSecurityGate.getStatus()`).
     - **Human Approval:** Nahi (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Koi nahi.

117. **`triggerEmergencyStop`**
     - **Kaam:** Turant emergency killswitch trigger karna — sabhi running plans, background companion tasks, study sessions aur desktop agent commands rokna.
     - **MYRAA kya kar sakta hai:** Ek command par pura execution system halt kar deta hai.
     - **User instruction:** `"STOP EVERYTHING"` ya `"Emergency stop activate karo"`.
     - **Required Input:** Koi nahi (optional `reason`).
     - **Expected Result:** Emergency Stop active ho jata hai (`data/remote_emergency_stop.json` mein persisted) aur sabhi naye tool calls block ho jate hain.
     - **Execution Location:** Backend In-Process (`EmergencyStopCoordinator.trigger()`).
     - **Human Approval:** Note: `CRITICAL_TOOLS` mein hone ki wajah se `SecurityPolicyEngine` normal `BALANCED` mode mein `REQUIRE_CONFIRMATION` de sakta hai agar pre-approved/token na ho, jabki `LOCKDOWN` allowlist mein local/admin ko allow hai; `CONTROL` Hub / `Settings -> Security -> Safe Halt` se ek click mein hamesha trigger hota hai!
     - **Allowed Roles:** `admin`, local `standard` (`isLocal: true`).
     - **Limitations:** **Reset sirf human operator** UI (`PLANS & DAG` / `CONTROL` Hub) ya `POST /api/remote/emergency-stop/reset` se kar sakta hai — AI khud reset nahi kar sakta (`resetEmergencyStop` non-AI-callable hai).

118. **`requestPowerAction`**
     - **Kaam:** Dangerous PC power actions (`shutdown`, `restart`, `sleep`, `lock`) ke liye Step 1 confirmation token generate karna.
     - **MYRAA kya kar sakta hai:** Python agent mein 60-second single-use `execute_token` banata hai.
     - **User instruction:** `"Mera PC sleep mode mein daalne ki request do"`.
     - **Required Input:** `action` (`shutdown` | `restart` | `sleep` | `lock`).
     - **Expected Result:** Confirmation token issue hota hai ya policy confirmation maangta hai.
     - **Execution Location:** Python Desktop Agent (`tools_pc.py` / `tools_confirmation.py`).
     - **Human Approval:** **Haan — Mandatory** (`HIGH` risk + Desktop Gate unlock + verbal/explicit confirmation).
     - **Allowed Roles:** `admin`, `standard`.
     - **Limitations:** `HIGH_RISK_TOOLS` mein hone ke karan `SecurityPolicyEngine` pehle policy confirmation maang sakta hai; two-step flow mein token 60 seconds mein expire ho jata hai.

119. **`executePowerAction`**
     - **Kaam:** Step 2: `requestPowerAction` se mile valid `execute_token` ko verify karke PC `shutdown`, `restart`, `sleep`, ya `lock` chalana.
     - **MYRAA kya kar sakta hai:** Confirmed power action Windows par execute karta hai.
     - **User instruction:** `"Haan, confirm hai — executePowerAction chalao"`.
     - **Required Input:** `action`, `execute_token`.
     - **Expected Result:** PC lock/sleep/restart/shutdown hota hai (agar policy aur execute_token dono valid hon).
     - **Execution Location:** Python Desktop Agent (`tools_pc.py`).
     - **Human Approval:** **Haan — Double Gated** (`CRITICAL` risk + `execute_token` + Desktop Gate unlock).
     - **Allowed Roles:** `admin`, local `standard` (`isLocal: true`).
     - **Limitations:** Manual testing mein `shutdown`/`restart` test karte waqt savdhani rakhein (unsaved work band ho sakta hai); `lock` sabse safe test option hai.

---

### Category 15: System, Settings and Diagnostics (7 Tools)

120. **`changeBackground`**
     - **Kaam:** MYRAA UI ka visual theme/atmospheric glow color (`violet`, `crimson`, `emerald`, `celestial`, `gold`, `rose`, `charcoal`) badalna.
     - **MYRAA kya kar sakta hai:** Turant UI glow theme change karta hai.
     - **User instruction:** `"Apna background glow emerald kar do"`.
     - **Required Input:** `color`.
     - **Expected Result:** Main visualizer aur UI glow selected color mein badal jata hai.
     - **Execution Location:** Frontend UI (`App.tsx` via WebSocket `toolCall`).
     - **Human Approval:** Nahi (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Sirf 7 predefined color themes supported hain.

121. **`systemInfo`**
     - **Kaam:** Windows PC ke live CPU %, RAM %, disk usage, uptime aur OS details nikalna.
     - **MYRAA kya kar sakta hai:** System health summary deta hai.
     - **User instruction:** `"Mere system ka CPU aur RAM usage kitna hai?"`.
     - **Required Input:** Koi nahi.
     - **Expected Result:** Live CPU, memory, disk aur uptime metrics return hote hain.
     - **Execution Location:** Python Desktop Agent (`tools_system.py` via `psutil`).
     - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Desktop Agent online aur unlocked hona chahiye.

122. **`gpuInfo`**
     - **Kaam:** NVIDIA GPU stats (utilization %, VRAM usage, temperature) check karna (graceful fallback agar NVIDIA GPU na ho).
     - **MYRAA kya kar sakta hai:** GPU load aur VRAM batata hai.
     - **User instruction:** `"Mere GPU ka VRAM aur utilization check karo"`.
     - **Required Input:** Koi nahi.
     - **Expected Result:** NVIDIA `nvidia-smi` stats ya graceful fallback message return hota hai.
     - **Execution Location:** Python Desktop Agent (`tools_system.py`).
     - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Sirf NVIDIA GPUs (`nvidia-smi`) ke detailed stats milte hain; AMD/Intel iGPU par fallback message aayega.

123. **`temperatureInfo`**
     - **Kaam:** Available CPU/GPU temperature readings fetch karna (best-effort on Windows).
     - **MYRAA kya kar sakta hai:** Thermal readings report karta hai.
     - **User instruction:** `"System ka temperature check karo"`.
     - **Required Input:** Koi nahi.
     - **Expected Result:** Available sensor readings ya Windows sensor unavailability note return hota hai.
     - **Execution Location:** Python Desktop Agent (`tools_system.py`).
     - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Windows par WMI/admin privileges ke bina CPU thermal sensors aksar available nahi hote (best-effort).

124. **`enableAutoStart`**
     - **Kaam:** Windows login par MYRAA ka silent auto-start registry entry banana.
     - **MYRAA kya kar sakta hai:** Startup mein MYRAA launch configure karta hai.
     - **User instruction:** `"Windows startup par MYRAA auto-start enable karo"`.
     - **Required Input:** Koi nahi.
     - **Expected Result:** Windows Registry `Run\Myraa` entry add hoti hai (if confirmed).
     - **Execution Location:** Python Desktop Agent (`tools_startup.py`).
     - **Human Approval:** **Haan — `CRITICAL` risk** (`CRITICAL_TOOLS` + Desktop Gate unlock).
     - **Allowed Roles:** `admin`, local `standard`.
     - **Limitations:** Source inspection (`05_production_readiness_audit.md`) notes `tools_startup.py` points to `start-myraa-silent.bat` (`npm run dev` in workspace) rather than packaged `MYRAA.exe`. Also `CRITICAL_TOOLS` requires confirmation token.

125. **`disableAutoStart`**
     - **Kaam:** Windows login auto-start entry remove karna.
     - **MYRAA kya kar sakta hai:** Startup entry delete karta hai.
     - **User instruction:** `"MYRAA auto-start disable karo"`.
     - **Required Input:** Koi nahi.
     - **Expected Result:** Windows Registry startup entry remove hoti hai (if confirmed).
     - **Execution Location:** Python Desktop Agent (`tools_startup.py`).
     - **Human Approval:** **Haan — `CRITICAL` risk**.
     - **Allowed Roles:** `admin`, local `standard`.
     - **Limitations:** `CRITICAL_TOOLS` confirmation token gate lagu hota hai.

126. **`getAutoStartStatus`**
     - **Kaam:** Check karna ki MYRAA Windows login par auto-start ke liye configured hai ya nahi.
     - **MYRAA kya kar sakta hai:** Current startup registry status batata hai.
     - **User instruction:** `"Check karo MYRAA auto-start enabled hai ya nahi"`.
     - **Required Input:** Koi nahi.
     - **Expected Result:** Boolean enabled status aur configured command path return hota hai.
     - **Execution Location:** Python Desktop Agent (`tools_startup.py`).
     - **Human Approval:** Desktop Gate unlock required (`LOW` risk).
     - **Allowed Roles:** `admin`, `standard`, `read_only`, `guest`.
     - **Limitations:** Desktop Agent unlocked hona chahiye.

---

### Category 16: Retired Remote Device Tools (3 Tools — INACTIVE / BLOCKED)

> **CRITICAL NOTICE:** Ye 3 tools `LIVE_TOOLS` array mein **sirf 129-count structural invariant preserve karne ke liye** rakhe gaye hain. Ye `RETIRED_REMOTE_TOOLS` mein listed hain, Gemini Live (`ACTIVE_LIVE_TOOLS` = 126) ko **expose nahi kiye jate**, aur `ToolOrchestrator` mein call karne par **fail-closed `REMOTE_FEATURE_RETIRED`** return karte hain.

127. **`generateDevicePairCode`** *(RETIRED)*
     - **Kaam (Historical):** Mobile companion device pair karne ke liye 6-digit PIN banata tha.
     - **Current Status:** **RETIRED / BLOCKED** — `ACTIVE_LIVE_TOOLS` se excluded; `ToolOrchestrator` mein `REMOTE_FEATURE_RETIRED` error deta hai.
     - **Execution Location:** Blocked in `ToolOrchestrator._dispatchAuthorized` & `_handleRemoteTool`.
     - **Human Approval:** N/A (permanently disabled in desktop-only mode).
     - **Allowed Roles:** None (`BLOCK` + `TOOL_BLOCKED` audit log).
     - **Limitations:** Desktop-only architecture mein Android/remote pairing retired hai.

128. **`listRemoteDevices`** *(RETIRED)*
     - **Kaam (Historical):** Paired remote devices aur unka status list karta tha.
     - **Current Status:** **RETIRED / BLOCKED** — `ACTIVE_LIVE_TOOLS` se excluded; fail-closed `REMOTE_FEATURE_RETIRED`.
     - **Execution Location:** Blocked in `ToolOrchestrator`.
     - **Human Approval:** N/A.
     - **Allowed Roles:** None.
     - **Limitations:** Retired in desktop-only mode.

129. **`revokeRemoteDevice`** *(RETIRED)*
     - **Kaam (Historical):** Paired remote device ki authorization revoke karta tha.
     - **Current Status:** **RETIRED / BLOCKED** — `ACTIVE_LIVE_TOOLS` se excluded; fail-closed `REMOTE_FEATURE_RETIRED`.
     - **Execution Location:** Blocked in `ToolOrchestrator`.
     - **Human Approval:** N/A.
     - **Allowed Roles:** None.
     - **Limitations:** Retired in desktop-only mode.

---

## 5. Non-AI-Callable Tools, Internal Dispatcher Hooks & Human-Only Operations

Static inspection of [`ToolOrchestrator.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts), [`StepExecutor.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/planner/StepExecutor.ts), [`SecurityPolicyEngine.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/security/SecurityPolicyEngine.ts), and [`HttpGateway.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts) reveals these operations that are **NOT** in the 126 `ACTIVE_LIVE_TOOLS` exposed to Gemini:

| Operation / Identifier | Classification | Where Found | Why / How Used |
|---|---|---|---|
| `setDesktopControlPasscode` | Internal / Non-LIVE_TOOLS handler | `ToolOrchestrator.ts:1068` | Handled if dispatched internally for local sessions; Gemini sets passcode via `requestDesktopControl(mode='set_passcode')` + `unlockDesktopControl(mode='set')` or user sets it in `Settings -> Security`. |
| `lockDesktopControl` | Internal / Non-LIVE_TOOLS handler | `ToolOrchestrator.ts:1296` | Locks `DesktopSecurityGate`; human can trigger via `POST /api/security/desktop-gate/lock` in Settings. |
| `getProjectContinuity` | Internal alias | `ToolOrchestrator.ts:81, 1941` | Reconciled in `LIVE_TOOLS` via `trackProjectTask(action="continuity"\|"historical"\|"switch")` so tool count stays 129. |
| `getEmergencyStopStatus` | Non-AI-callable (LOCKDOWN_ALLOWLIST) | `SecurityPolicyEngine.ts:76` | Read via HTTP `GET /api/remote/emergency-stop/status` (Control Plane / Control Hub). |
| `resetEmergencyStop` | Human-Only (LOCKDOWN_ALLOWLIST) | `SecurityPolicyEngine.ts:77` | Only human operator via `POST /api/remote/emergency-stop/reset` (requires local operator + admin/step-up auth; AI cannot reset killswitch). |
| `resetLockdown` | Human-Only | `SecurityPolicyEngine.ts:183` | Only `admin` + `isLocal` or `isStepUpAuthenticated` can exit `LOCKDOWN` mode. |
| `runEngineeringChecks` | Internal Planner/Executor Tool | `StepExecutor.ts:145`, `ExecutorAgent.ts:125` | Runs `tsc`, `vitest`, `jest`, `pytest`, `eslint`, `ruff`, `build` with `shell: false`; NOT in Gemini `LIVE_TOOLS`. |
| `verifyWorkflow` | Internal Planner Stub | `StepExecutor.ts:297` | Returns `{ ok: true, verified: true }` for planner workflow steps; NOT in `LIVE_TOOLS`. |
| `sharedMemory` | Internal Planner Tool | `StepExecutor.ts:301` | Read-only memory search/context retrieval inside `StepExecutor`; NOT in `LIVE_TOOLS`. |
| `mobileProactive` / `MOBILE_CAPABILITIES` | Retired in `StepExecutor` | `StepExecutor.ts` | Fails closed with `REMOTE_FEATURE_RETIRED`. |
| **Memory Proposal Approve/Reject** | Human-Only HTTP Gate | `server.ts:1238-1302`, `GoverningMemoryGate.ts` | Requires `MEMORY -> Pending Approvals` UI + bound `oneTimeToken` (+ Step-Up PIN for sensitive categories). |
| **ChangeSet Approve / Apply / Rollback** | Human-Only HTTP Gate | `HttpGateway.ts` (`/api/coding/*`), `ChangeSetManager.ts` | Requires `AGENTS` UI `Confirm & Execute Patch` (`humanConfirmed: true` + `approvalToken` / `rollbackToken`). |
