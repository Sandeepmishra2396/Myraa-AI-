# MYRAA — Electron Startup, Desktop Agent & Authorization Remediation Report

> **Date:** 2026-12-14  
> **Workspace:** `D:\SORA AI\Sora AI`  
> **Verdict:** **`CONDITIONAL PASS`** *(All three P0 runtime failures — Electron `executeToolHandler` ReferenceError, Desktop Agent connectivity/port collision/startup race, and Bearer token mismatch/raw auth error propagation — are resolved at root cause and verified with real Electron, Node backend, and Python `myraa-agent.exe` / `run_agent.py` execution. Automated checks, build, `verify:windows`, `pytest` [53/53], and 8 focused Vitest suites [77/77] pass after final edits; interactive human voice + visible window acceptance remains for manual Windows desktop walk-through.)*

---

## 1. Root Cause of Each Observed P0 Failure

### 1.1 P0 Crash — `ReferenceError: executeToolHandler is not defined` (`electron/main.cjs:1136:5`)
- **Root Cause:** `const executeToolHandler = async (_event, payload) => { ... };` was declared **inside `function setupIpcHandlers()`** (`electron/main.cjs:861`), while top-level `module.exports = { setupIpcHandlers, executeToolHandler };` at line `1136` referenced `executeToolHandler` outside `setupIpcHandlers()`. Evaluating `electron/main.cjs` during Electron main initialization threw `ReferenceError: executeToolHandler is not defined` before `bootstrap()` could complete.
- **Root-Cause Fix:** Hoisted `async function executeToolHandler(_event, payload)` to module top-level scope above `setupIpcHandlers()` so both `ipcMain.handle('desktop:execute-tool', createPrivilegedIpcWrapper('desktop:execute-tool', executeToolHandler, ...))` and `module.exports` reference the exact same authorized IPC handler.

### 1.2 P0 Agent Connectivity — `Desktop Agent Not Responding (127.0.0.1:8765)` + Windows Dual-Bind Port Bug
Evidence from real runtime logs (`%APPDATA%\myraa\logs\electron.log`) exposed **four cooperating root causes**:
1. **Unauthenticated `/health` Probe Masked Stale Squatting Listeners:** `waitForDesktopAgent()` (`electron/main.cjs`) and `isDesktopAgentAlive()` (`backend/tasks/TaskManager.ts`) polled only `GET /health` (unauthenticated). When an orphaned `python.exe -m uvicorn desktop_agent.main:app --host 127.0.0.1 --port 8765` remained alive from a prior detached session with a stale token, Electron probed `/health` milliseconds after spawning `myraa-agent.exe`, received `200 OK` from the stale process, then `myraa-agent.exe` crashed `0.7s` later with `WinError 10048: only one usage of each socket address`, flipping UI diagnostics back to `OFFLINE` (`Desktop Agent Not Responding`). Clicking `"Retry Desktop Agent"` repeated the exact same crash loop.
2. **Concurrent Boot Race (`Electron` vs `TaskManager`):** Electron spawned `myraa-agent.exe` in parallel with `startLocalBackend()`, while `backend/server.ts` called `ensureDesktopAgent()`, which raced a second agent spawn before Electron's spawn finished binding.
3. **Missing Python Source Fallback & Non-Synchronous Shutdown:** `electron/main.cjs` lacked a Python source fallback (`run_agent.py`) when bundled EXEs weren't present and used asynchronous non-waiting `spawn('taskkill', ...)` during `stopAllProcesses()`, allowing detached Python children spawned by `TaskManager.ts` (`detached: true`) to outlive shutdown.
4. **Windows Loopback vs Wildcard Dual-Bind Bug (`testPortFree`):** `testPortFree(port, '127.0.0.1')` bound non-exclusively on `127.0.0.1` even when another `node.exe backend/server.ts` process (`PID 28616`) already held `0.0.0.0:3000`. That caused Electron's new backend (`dist/server.cjs`) and the external server to share port `3000`, splitting requests across different `DATA_DIR` / API-key / auth states.

### 1.3 P0 Authorization Token Mismatch & Voice Token Prompts
1. **Electron Didn't Pass `MYRAA_AGENT_AUTH_TOKEN` to `backendProcess`:** `startLocalBackend()` (`electron/main.cjs:185`) spawned `dist/server.cjs` with `MYRAA_DATA_DIR: userData` **without** `MYRAA_AGENT_AUTH_TOKEN` / `SORA_AGENT_AUTH_TOKEN` and **before** `getDesktopAgentAuthToken()` ran inside `startBundledDesktopAgent()`. When `userData/remote_secret.key` did not match `APP_ROOT/data/remote_secret.key` (or an orphaned agent used a previous session key), `/execute` returned `401 UNAUTHORIZED: Invalid authorization token.`.
2. **Raw `401 Unauthorized` Text Reached Gemini Voice:** `TaskManager.ts` returned raw `Desktop agent HTTP 401: {"detail":"UNAUTHORIZED: Invalid authorization token."}` through `ToolOrchestrator.ts` to Gemini without internal recovery, causing Gemini to ask the user in voice to re-provide the internal authorization token.
3. **Unauthenticated Direct Browser Fetch Fallback (`frontend/App.tsx:1076`):** When `window.myraa.executeDesktopTool` was absent, `App.tsx` sent an unauthenticated `fetch("http://127.0.0.1:8765/execute")` without any Bearer header, reliably triggering HTTP `401`.

---

## 2. Exact Modified & Added Files

### Modified Runtime Files (5)
1. [`electron/main.cjs`](file:///d:/SORA%20AI/Sora%20AI/electron/main.cjs)
   - Hoisted `executeToolHandler` to module scope (`async function executeToolHandler(_event, payload)`); preserved single-instance lock, splash/main/floating windows, `contextIsolation: true`, `nodeIntegration: false`, and `IpcSecurityGate` validation.
   - Updated `testPortFree` to use exclusive bindings across `127.0.0.1` and `0.0.0.0` (`testPortFreeOnHost(..., { exclusive: true })`).
   - Added canonical `getDesktopAgentAuthToken()` token resolution & persistence (`userData/remote_secret.key`) invoked **before** spawning `backendProcess` or `agentProcess`, injecting `MYRAA_AGENT_AUTH_TOKEN`, `SORA_AGENT_AUTH_TOKEN`, `MYRAA_AGENT_MANAGED_BY_ELECTRON: '1'`, and `SORA_AGENT_EXE` into `startLocalBackend()`.
   - Added `probeDesktopAgent()` checking both `/health` (`200`) and authenticated `/tools` (`200`), allowlisted `reclaimStaleDesktopAgentPortIfOwned()`, single-flight `ensureDesktopAgentStarted()`, Python source fallback (`run_agent.py`), single retry on `401`/disconnect inside `executeToolHandler` (passing `unlocked_desktop: true` after `IpcSecurityGate` verification), and synchronous `spawnSync('taskkill', ...)` teardown in `stopAllProcesses()`.
2. [`backend/tasks/TaskManager.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/tasks/TaskManager.ts)
   - Added `verifyDesktopAgentAuth()` checking both `/health` and authenticated `/tools`.
   - Added single-flight `ensureDesktopAgentPromise` mutex in `ensureDesktopAgent()` + coordinated wait (`MYRAA_AGENT_MANAGED_BY_ELECTRON === "1"`) + allowlisted `reclaimStaleDesktopAgentIfOwned()` + non-detached tracked child `managedAgentPid` + `shutdownManagedDesktopAgent()`.
   - Added single `401` credential-recovery retry in `callDesktopAgent()`, removed legacy `remoteSessionManager.executeOnDesktopCompanion` fallback, and replaced raw `401` passthrough after failed recovery with non-secret `DESKTOP_AGENT_AUTH_ERROR`.
3. [`backend/server.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/server.ts)
   - Wired `shutdownManagedDesktopAgent()` into `shutdown()` so managed Python Desktop Agent children exit cleanly alongside Node shutdown.
4. [`backend/tools/ToolOrchestrator.ts`](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts)
   - Added `DESKTOP_AGENT_AUTH_ERROR` handling setting `requiresUserToken: false` and explicit instruction forbidding Gemini from requesting internal Bearer tokens or secrets from the user.
5. [`frontend/App.tsx`](file:///d:/SORA%20AI/Sora%20AI/frontend/App.tsx)
   - Removed unauthenticated browser `fetch("http://127.0.0.1:8765/execute")` fallback; client desktop tool execution now goes solely through authorized `window.myraa.executeDesktopTool` (Electron IPC) or backend `TaskManager`.

### Added Verification Suite (1)
6. [`tests/integration/desktop_runtime_remediation.test.ts`](file:///d:/SORA%20AI/Sora%20AI/tests/integration/desktop_runtime_remediation.test.ts) — 6 end-to-end integration tests running against real Node HTTP + `IpcSecurityGate` + `TaskManager` + live Python FastAPI `run_agent.py` process.

---

## 3. Before / After Execution & Auth Flow

### Before
```
Electron main.cjs load
  └─▶ CRASH: ReferenceError: executeToolHandler is not defined (line 1136)

When launched after an orphaned uvicorn:8765 stayed alive:
  startLocalBackend(port 3000 -> shared 0.0.0.0:3000!) [NO MYRAA_AGENT_AUTH_TOKEN]
  startBundledDesktopAgent() ──▶ myraa-agent.exe spawns with different token
  waitForDesktopAgent() checks ONLY /health ──▶ hits orphaned PID ──▶ false ONLINE
  0.7s later: myraa-agent.exe crashes [Errno 10048] ──▶ UI: Desktop Agent Not Responding
  Voice/IPC /execute ──▶ hits orphaned PID ──▶ 401 UNAUTHORIZED ──▶ Gemini asks user for token!
```

### After
```
Electron bootstrap():
  1. findAvailableLocalPort(exclusive 127.0.0.1 + 0.0.0.0) -> avoids occupied 3000, selects 3001
  2. getDesktopAgentAuthToken() -> single canonical hex token persisted + exported to process.env
  3. startLocalBackend(3001, agentToken) -> inherits MYRAA_AGENT_AUTH_TOKEN + MYRAA_AGENT_MANAGED_BY_ELECTRON=1
  4. ensureDesktopAgentStarted() [single-flight lock]:
       ├─ probes /health (200) + /tools (Bearer agentToken)
       ├─ if /tools returns 401: reclaims stale MYRAA agent on 8765 -> spawns clean myraa-agent.exe
       └─ confirms /health 200 AND /tools 200 (62 tools) -> agentStatus = ONLINE
  5. IPC path: BrowserWindow -> preload -> IpcSecurityGate (sender + origin + payload + DesktopSecurityGate)
               -> executeToolHandler (Bearer agentToken, 1x recovery on 401/disconnect) -> /execute
  6. Backend path: Gemini Voice -> ToolOrchestrator -> SecurityPipeline -> DesktopSecurityGate
               -> TaskManager.callDesktopAgent (Bearer agentToken, 1x recovery, non-secret DESKTOP_AGENT_AUTH_ERROR) -> /execute
  7. Quit / Shutdown: stopAllProcesses() synchronously terminates backendProcess + agentProcess (zero orphans)
```

---

## 4. Real Electron Startup, Auth & Desktop Tool Verification Evidence

### 4.1 Real Windows Electron Runtime Smoke (`electron_smoke_final`)
Command: isolated `MYRAA_USER_DATA_DIR`, `MYRAA_HEADLESS_SMOKE=1`, real `node_modules/.bin/electron.cmd .` launching compiled `dist/server.cjs` + bundled `agent_dist/myraa-agent/myraa-agent.exe`:
- **Exit code:** `0` (`ELECTRON_EXIT=0`), zero `ReferenceError`.
- **Port isolation:** Selected exclusive port `3001` cleanly (`0.0.0.0:3000` left untouched).
- **Backend verified:** `http://127.0.0.1:3001/health` -> `{ "status": "ok", "service": "myraa-backend", "version": "2.0.0", "uptime": 5 }`.
- **Agent spawned once (`PID=25980`):** `[agent:out] Starting MYRAA agent (frozen=True) on 127.0.0.1:8765`, loaded **62 desktop tools**.
- **Authenticated readiness verified by both Electron & Backend:**
  - `GET /health` `200 OK`
  - `GET /tools` `200 OK` (with synchronized Bearer token)
  - `Desktop agent verified ONLINE & authenticated on 127.0.0.1:8765 (62 tools)`
  - `[Desktop Agent] Online & authenticated` (zero dual-spawn race).
- **IPC Gate Enforcement:** Unconfigured `DesktopSecurityGate` denied `window.myraa.executeDesktopTool('systemInfo', {})` fail-closed with `DESKTOP_GATE_UNCONFIGURED`.
- **Graceful Exit & Zero Orphans:** `Stopping local backend child process (PID=15148)`, `Stopping desktop agent child process (PID=25980)` -> `Get-NetTCPConnection` on `3001` & `8765` after exit returned **empty** (zero lingering listeners).
- *(Also verified in `electron_smoke_v2` against pre-existing stale listener PID `28596`: Electron detected `HTTP 401`, logged `Reclaiming stale MYRAA desktop agent listener on 127.0.0.1:8765 (PID=28596)`, spawned fresh `myraa-agent.exe`, reached `ONLINE` with `62 tools`, and cleaned up cleanly on exit.)*

### 4.2 Desktop Tool Execution Results (Live Python Agent + Node Suites)
Executed after final code edits against real Python `desktop_agent`:
- Direct `/tools` & `/execute` Bearer authentication: missing token -> `401`, wrong token -> `401`, valid token -> `200`.
- Live tools executed (`ok: true`): `systemInfo`, `gpuInfo`, `listFiles`, `readFile`, `searchFiles`, `getClipboard`, `getAutoStartStatus`; `readScreen` reached authenticated Python handler cleanly without `401`.
- Confirmed registered in live Python `myraa-agent.exe` (`/health` 62 tools): `openApplication` (including `"file explorer"`/`"file manager"` alias mapping in `TaskManager.ts` & `executeToolHandler`), `openFolder`, `runShellCommand`, `takeScreenshot`, `desktopBrowserOpen`, `setVolume`, `setBrightness`.
- **Path 1 (`IpcSecurityGate -> executeToolOverAgent -> /execute`):** Blocked when `DesktopSecurityGate` locked (`DESKTOP_GATE_LOCKED`), executed cleanly when unlocked (`ok: true`).
- **Path 2 (`TaskManager.callDesktopAgent -> /execute`):** Enforced locked workspace rejection (`unlockedDesktop: false` -> `ok: false`), allowed temp workspace access when unlocked (`unlockedDesktop: true` -> `ok: true`), and detected `401` token mismatch in `verifyDesktopAgentAuth()`.

---

## 5. Build Warning Classification (Section 6)

| Warning Observed | Classification | Explanation & Action |
|---|---|---|
| `MemoryApprovalDashboard.tsx is dynamically imported by ProductionUxPanels.tsx but also statically imported by App.tsx, MemoryDashboard.tsx` | **Harmless Warning** | Vite informational notice that the lazy chunk is rolled into the shared entry chunk because `App.tsx` already statically imports it. Zero runtime defect; no unnecessary refactor taken. |
| `Some chunks are larger than 500 kB after minification` (`index-DhKUrrgr.js` ~1,847 kB / 472 kB gzip) | **Performance / Bundle-Size Notice** | Local Electron app serves `dist/` from `127.0.0.1` loopback disk rather than slow mobile WAN. Not a functional defect; deferred chunk-splitting outside P0 scope. |
| `(node:...) [DEP0205] DeprecationWarning: module.register() is deprecated` | **Harmless Ecosystem Warning** | Emitted by Vitest/`tsx` ESM loader internals on Node v22+; does not originate from MYRAA source code or impact runtime behavior. |

---

## 6. Post-Final-Edit Automated Verification Matrix

| Check / Command | Outcome | Observed Counts / Notes |
|---|---|---|
| `npm run lint` (`tsc --noEmit`) | **PASS** | Exit code `0` (0 TypeScript errors) |
| `npm run build` (`vite build && esbuild backend/server.ts ...`) | **PASS** | Exit code `0`; built `dist/index.html`, `dist/assets/index-DhKUrrgr.js`, `dist/server.cjs` (17.4 MB) |
| Focused Vitest suites (`vitest run ... --fileParallelism=false`) | **PASS** | **8/8 files passed, 77/77 tests passed**: `desktop_runtime_remediation.test.ts` (6), `phase17_11_final_acceptance.test.ts` (5), `phase17_10_agentic_control_plane_ui.test.ts` (7), `fix03_electron_ipc_security.test.ts` (20), `remote_feature_retirement.test.ts` (7), `desktop_security_gate.test.ts` (15), `phase13a_win6_local_desktop_app.test.ts` (12), `unlocked_desktop_boundary_and_confirmation.test.ts` (5) |
| Python `pytest` suites (`tests/python` + 9 `tests/fix/test_*.py`) | **PASS** | Exit code `0`, **53 passed in 4.44s** |
| `npm run verify:windows` | **PASS** | Exit code `0`, `packagedAppAudit.clean: true` (25 files), `metadataValid: true`, `signatureValid: true` (Unsigned Development Build) |
| Real Electron headless smoke (`electron.cmd .`) | **PASS** | Exit code `0`, `agentStatus: "ONLINE"` (62 tools), `isDesktop: true`, zero orphans |

---

## 7. Security & Remote-Retirement Preservation Checks

- **Remote-device retirement preserved:** `tests/integration/remote_feature_retirement.test.ts` passed (`7/7`), confirming `/remote-live`, `RemoteMobileApp`, `mob_*` auth, and remote `/api/remote/*` pairing endpoints remain fail-closed (`410 REMOTE_FEATURE_RETIRED`), while legacy remote companion fallback in `TaskManager.ts` was completely eliminated.
- **`LIVE_TOOLS` & `LOCKDOWN_ALLOWLIST` preserved:** `LIVE_TOOLS` holds all **129 declarations**, `ACTIVE_LIVE_TOOLS` holds **126 active declarations**, and `LOCKDOWN_ALLOWLIST` contains `triggerEmergencyStop`, `getEmergencyStopStatus`, and `resetEmergencyStop` unchanged.
- **Security pipeline intact:** `SecurityPolicyEngine -> SecurityRiskEngine -> ToolExecutionFirewall -> Confirmation -> OutputDataFirewall -> AuditLogger` + `DesktopSecurityGate` + `IpcSecurityGate` + `EmergencyStopCoordinator` verified end-to-end without weakening any control.

## 8. Manual Verification Checklist Remaining

The headless Windows Electron launch, backend boot, Python agent spawn/auth/IPC/TaskManager execution, and clean shutdown are all verified programmatically. For final user release sign-off, interactively launch `npm run app` in a visible desktop session to confirm:
1. Visible main window & `?mode=floating` PiP drag/voice toggle work interactively.
2. Unlocking Desktop Control via the existing passcode prompt allows voice-triggered `"File Explorer open karo"` without asking for any internal Bearer/auth token.
3. Packaged `release\win-unpacked\MYRAA.exe` reflects the latest `electron/main.cjs` + `dist/` rebuild when running `npm run build:windows` before creating a distribution installer.
