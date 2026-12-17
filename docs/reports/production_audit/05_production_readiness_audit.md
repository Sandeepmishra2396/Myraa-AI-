# MYRAA — Production Readiness Audit

**Audit Date:** 2026-12-14  
**Version Evaluated:** `1.0.0` (`package.json`)  
**Audit Scope:** Security, Reliability, Performance, Deployment & Packaging, Platform Validation  
**Audit Mode:** Strictly Read-Only

---

## 1. Live Verification Summary Executed During This Audit

| Verification Check | Command Executed | Observed Result | Scope / Notes |
|---|---|---|---|
| **TypeScript Typecheck** | `npm run lint` (`tsc --noEmit`) | **PASS** (Exit `0`, `0` errors) | Full `frontend/`, `backend/`, `platform/` typecheck |
| **Python Security & App Resolution Suite** | `python -m pytest tests/python tests/fix/test_fix01_desktop_security.py tests/fix/test_fix04_filesystem_security.py tests/fix/test_fix13_desktop_diagnostics.py tests/fix/test_phase15_2_browser_schemes.py tests/fix/test_phase15_3_playwright_dom_extract.py tests/fix/test_phase16_2_shell_security.py tests/fix/test_phase16_3_files_and_search.py tests/fix/test_phase17_3_process_cancellation.py tests/fix/test_unlocked_desktop_access.py -q` | **PASS** (`53 passed, 0 failed` in `6.24s`) | Desktop agent auth, FS policy, browser scheme & DOM extraction, shell security, process cancellation |
| **Full Repository Vitest Suite** | `npm test` (`vitest run --fileParallelism=false`) | **PARTIAL FAIL** (`173/182` files passed; `3,522/3,535` tests passed; `9` files / `13` tests failed; `492.88s`) | `tests/external/**` & 2 live-audio tests excluded by `vite.config.ts`; see failure breakdown below |
| **Windows Release Audit** | `npm run verify:windows` (`node electron/scripts/verifyWindowsRelease.cjs`) | **PASS (Unsigned Dev Mode)** (Exit `0`, `clean: true`, `metadataValid: true`, `isProductionTrustedRelease: false`) | Audits `MYRAA-Setup-1.0.0.exe`, `MYRAA-Portable-1.0.0.exe`, `MYRAA.exe`, `myraa-agent.exe`, `elevate.exe` |
| **Android Device Connection** | `adb devices` (`D:\Platform\platform-tools\adb.exe`) | **0 devices attached** | Live Android runtime **UNVERIFIED** |
| **Gradle Android Unit Tests** | `gradle` / `gradlew` check | **`gradle` not on PATH** | Android JVM & instrumentation tests **UNVERIFIED** in this audit pass |
| **Live Cloud Gemini & Render** | `vitest.external.config.ts` | **Not run** (no live key calls in audit) | Live cloud AI & Render deployment **UNVERIFIED** in this audit pass |

### Exact Breakdown of the 13 Vitest Failures (Across 9 Files)
1. **`IntegrityMonitor` Baseline Drift (`4` failures):** `tests/integration/automatic_containment_and_tamper_detection.test.ts` (2 fails) and `tests/integration/phase12_4_api_recovery_security_closure.test.ts` (2 fails) — `IntegrityMonitor.ts` `DEFAULT_MONITORED_PATHS` omits `backend/security/PendingToolConfirmationStore.ts`, causing `verifyIntegrity()` to report `UNEXPECTED_FILE` (`tampered: true`) in `backend/security/`.
2. **Legacy Unlocked-Gate Expectation (`2` failures):** `tests/integration/app_launch_and_speech_completeness.test.ts` and `tests/integration/phase31_password_and_token_fix.test.ts` — expect unlocked `DesktopSecurityGate` to bypass per-action confirmation (intentionally hardened in Phase 16.2).
3. **Browser Scheme & Task-Scoped Origin Expectations (`3` failures):** `tests/integration/stage9_evaluation_acceptance.test.ts` (lines 986, 1370, 1714) — `data:` URL scheme blocking (`tools_browser.py` `Blocked dangerous or unsupported URL scheme: data:`) and task-scoped navigation behavior.
4. **Hardcoded Name in `BASE_INSTRUCTIONS` (`1` failure):** `tests/unit/personality_engine_phase1.test.ts:106` — `BASE_INSTRUCTIONS` in `GeminiSessionFactory.ts` contains `"Sandeep"`, failing the no-hardcoded-username test.
5. **Legacy Error-Message / SSRF / Prompt-Injection Text Assertions (`3` failures):** `tests/unit/phase10_project_continuity.test.ts:4479`, `tests/integration/phase11_5_desktop_agent_acceptance.test.ts:165`, `tests/integration/prompt_injection_and_data_protection.test.ts:248` — actions were properly blocked, but newer security error strings differ from older assertions.

---

## 2. Security Evaluation

### Strengths Verified in Source & Tests
- **Tool Execution Boundary:** All 129 `LIVE_TOOLS` route through `ToolOrchestrator.dispatch()` with `EmergencyStopCoordinator` → `LlmToolRateLimiter` → `SecurityPolicyEngine` → `SecurityRiskEngine` → `PendingToolConfirmationStore` / cryptographic `sora_conf_` token → `OutputDataFirewall` → hash-chained `SecurityAuditLogger` (`logs/security_audit.jsonl`).
- **Governance & Anti-Self-Approval:** AI cannot self-approve `confirmCheckpoint` (`AI_SELF_APPROVAL_BLOCKED`), cannot self-approve `GoverningMemoryGate` writes (`HTTP 202` + AES-256-GCM encrypted `memory_approval_queue.enc` + single-use HMAC `GovernanceProof`), and cannot self-apply `ChangeSetManager` patches (`humanConfirmed: true` + actor-bound token + SHA-256 patch hash).
- **SSRF, Egress & DLP:** `NetworkSecurityManager.fetchGuarded`, `PermissionManager.safeSsrfFetch`, and Python `DnsPinningProxy` block loopback, private RFC1918, CGNAT, link-local, and cloud metadata (`169.254.169.254`) ranges with multi-record DNS pinning. `OutputDataFirewall` and `BoundedLogStore` scrub API keys, JWTs, `myraa_at_`/`myraa_rf_`/`sora_conf_` tokens, and PEM blocks.
- **Browser Token Hygiene:** `secureTokenStore.ts` keeps auth tokens strictly in RAM (never `localStorage`) with HttpOnly `SameSite=Strict` cookies and CSRF origin checks (`HttpGateway.ts`).
- **Electron IPC Gate:** `IpcSecurityGate.cjs` validates `webContents.id`, `senderFrame.url`, prototype-pollution payloads, and `desktop-gate/status` before calling `127.0.0.1:8765`.

### Confirmed Production Security Gaps (Require Remediation Before Public / Untrusted Exposure)
1. **[P0] Standalone Mobile Token Auto-Enrollment (`backend/security/RemoteSecurityCoordinator.ts:197-237`):** Any Bearer token starting with `mob_standalone_`, `myraa_standalone_`, or `mob_` automatically enrolls a new `"standard"` device in `remoteStore` with zero signature, pairing PIN, or pre-registration.
2. **[P1] Unauthenticated HTTP Route Groups (`HttpGateway.ts`):**
   - `/api/study/*` (25 endpoints including `load`, `upload`, `companion/research`) — no auth middleware.
   - `/api/voice/*` (12 endpoints) — no auth middleware.
   - `/api/ux/*` (16 endpoints including `/api/ux/mobile/voice`, `/api/ux/remote/connect`, `/api/ux/handoff`, `/api/ux/account/auth`) — no auth middleware (`/api/ux/handoff` also hardcodes `explicitAuthorization: true`).
   - `/api/security/session` (L6920) — issues `"standard"`, `"read_only"`, and `"guest"` session tokens without credential checks (passcode enforced only for `"admin"`).
   - `/api/proxy`, `/api/youtube-search`, `/api/multimodal/*` GETs — no auth middleware.
3. **[P1] `IntegrityMonitor` False-Positive Tamper Alert (`backend/security/IntegrityMonitor.ts`):** `PendingToolConfirmationStore.ts` is missing from `DEFAULT_MONITORED_PATHS`, causing `verifyIntegrity()` to report `UNEXPECTED_FILE` (`tampered: true`) and trigger `LOCKDOWN_INITIATED` if called with `quarantineOnTamper: true`.
4. **[P1] `DesktopSecurityGate` Missing Lockout & Substring Passcode Match (`backend/security/DesktopSecurityGate.ts:48,309-382`):** `_maxFailedAttempts = 5` increments `_failedAttempts` but never blocks further guesses; line 344 accepts any `>= 4`-char substring of the passcode; `ToolOrchestrator.ts:1208` allows `unlockDesktopControl` without checking `isLocal` or blocking `guest`/`read_only`.
5. **[P1] `IntentCapabilityOrchestrator` Default Admin Fallback & Argument-Trusted Confirmation (`backend/orchestrator/IntentCapabilityOrchestrator.ts:130-136,423-427`):** Defaults `secContext` to `DEFAULT_ADMIN_CONTEXT` if omitted and accepts `intent.arguments.confirmed` / `checkpointId`.
6. **[P1] `SecurityRiskEngine` Dead Factor Composition (`backend/security/SecurityRiskEngine.ts:346-356`):** Populates `opScore`, `roleScore`, `trustScore`, `argScore` (including traversal/untrusted-data/network penalties), then ignores them in `score = dangerousFlags ? 100 : protectedPathTarget ? 95 : baseScore`.
7. **[P2] Hardcoded Fallback Secret in `SkillProposalManager.ts:381` & `SelfImprovementEvaluator.ts:373`:** Uses literal `"myraa_human_approval_secret"` fallback when env secret is unset.
8. **[P2] `AndroidSecurityManager.recoverFromLockdown` (`L163`) & `/api/remote/capability/execute` (`HttpGateway.ts:3702`):** `recoverFromLockdown` sets `BALANCED` without verifying active containments/step-up; `/api/remote/capability/execute` sets `isLocal = !req.remoteDevice` even on localhost when `requireLocalhostOrPairedDevice` attaches `req.remoteDevice`.

---

## 3. Reliability Evaluation

### Verified Strengths
- **Crash & Process Cleanup:** `server.ts` handles `SIGINT`/`SIGTERM`/`uncaughtException` with 5s drain; `electron/main.cjs` performs bounded child auto-recovery (max 3 restarts for backend & Python agent) and `taskkill /T /F` cleanup on exit.
- **Timeouts & Cancellation:** `TaskManager` enforces `30_000 ms` timeout and calls `POST /cancel` on abort/Emergency Stop (`test_phase17_3_process_cancellation.py` passed); `PlannerCoordinator` enforces `maxWallClockMs = 180_000` and optimistic concurrency (`PlanStore.savePlanAtomic` with `withPlansFileLock`).
- **Restart Recovery:** `TaskOrchestrator.reconcilePlansOnStartup()` expires previously approved checkpoints on boot and quarantines interrupted modifying plans to `recovery_required` instead of re-running side effects. `BoundedAudioRingBuffer` retains 24 frames during Gemini session rotation.

### Reliability Gaps & Unwired/Partial Modules
- **[P0 — Android Voice Breaking Bug]:** `ConversationManager.ts:110-115,761` rejects every WS audio frame `!== 4096` PCM bytes (`5464` Base64 chars), whereas `android/.../AudioRecordEngine.kt:29` streams `640`-byte chunks (`20 ms` at 16kHz), causing every Android mic frame to be dropped with `INVALID_FORMAT`.
- **[P1] `desktop_agent/tools_search.py` Missing `ToolError` Import (`L21, L31`):** Missing `query` parameter raises `NameError: name 'ToolError' is not defined` instead of `ToolError`.
- **[P2] Unwired / Simulated / Volatile Subsystems:**
  - `backend/reminders/*` is not wired into `server.ts`, `HttpGateway.ts`, or `LIVE_TOOLS`.
  - `PredictiveContextCoordinator.handleUserResponse` runs a simulated success string unless `_mockActionExecutor` is injected.
  - `MobileProactiveManager`, `SkillProposalManager`, and `SelfImprovementEvaluator` keep state in RAM `Map`s only (lost on restart).
  - `StepExecutor` stubs `trackProjectTask` and `verifyWorkflow`.
  - `ProjectsDashboard.tsx` injects a synthetic mock project if `/api/projects*` throws, masking backend errors.

---

## 4. Performance & Telemetry Evaluation

- **Startup & Bundle (`dist/`):** Previously verified `npm run build` output (`dist/server.cjs` 17.0 MB in Phase 16.7 / `npm run verify:windows` `filesCount: 25`, `clean: true`); `prewarmInstructions()` runs asynchronously at startup; `BoundedLogStore` rotates `app.log.json` at `5 MB × 3` backups (`500` RAM events).
- **Concurrency & Bounds:** `ToolOrchestrator.dispatchBatch()` bounds parallel read-only tool calls to `4`; `PlannerCoordinator` bounds parallel DAG steps to `maxParallelSteps = 3` (`MAX_PARALLEL_STEPS_LIMIT = 5`), `MAX_PLAN_STEPS = 50`, `maxToolCalls = 120`, `maxRetriesPerPlan = 12`; `LlmToolRateLimiter` bounds per-actor & global concurrency (`5/15` expensive, `10/30` standard) and `maxTrackedActors = 5_000`.
- **Missing Telemetry (`NOT PRESENT`):** Token usage (`usageMetadata`: `promptTokenCount`, `candidatesTokenCount`, `totalTokenCount`) and monetary cost telemetry are **not implemented** (Control Plane explicitly marks unavailable token counts as `UNVERIFIED`). Latency/CPU/RSS runtime load benchmarks under concurrent production load were **not executed** (`UNVERIFIED`).

---

## 5. Deployment & Packaging Evaluation

- **Build & Artifacts Present (`release/` & `agent_dist/`):**
  - `release/MYRAA-Setup-1.0.0.exe` (`169,427,343` bytes, NSIS x64, `2026-11-27`)
  - `release/MYRAA-Portable-1.0.0.exe` (`148,522,735` bytes, Portable x64, `2026-11-27`)
  - `release/win-unpacked/MYRAA.exe` (`239,036,928` bytes, Electron)
  - `release/win-unpacked/resources/agent/myraa-agent.exe` (`15,220,649` bytes, PE-stamped PyInstaller binary)
- **`verifyWindowsRelease.cjs` Audit (Run live 2026-12-14):** Exit `0`, `packagedAppAudit.clean === true` (`25` files, `IpcSecurityGate.cjs` & `dist/server.cjs` present, zero `.map`/`-backup`/private keys/`localhost:3000` in renderer bundle), `metadataValid === true` (`Mishtron Labs`).
- **Deployment Blockers / Gaps:**
  1. **Unsigned Windows Binaries:** `isProductionTrustedRelease: false` (`productionCertificatePresentInEnv: false`, `status: "NotSigned"`). Windows SmartScreen will warn end users until signed with Azure Artifact Signing or an OV/EV Authenticode cert (`MYRAA_REQUIRE_WINDOWS_SIGNING=true`).
  2. **Auto-Start Script Mismatch (`desktop_agent/tools_startup.py`):** Points Windows Registry `Run\Myraa` at `start-myraa-silent.bat` (which runs `npm run dev` in workspace) rather than installed `MYRAA.exe`.
  3. **Backup & Restore:** `data/memory_approval_queue.enc.bak` provides single-file queue backup and `ChangeSetManager` captures pre-write file snapshots, but there is **no unified backup/restore CLI or UI** for `data/`.
  4. **Interactive NSIS Install/Uninstall & GUI Smoke:** Historical `FIX-15` report noted headless `MYRAA.exe` automation timed out before `app.whenReady()`, leaving interactive NSIS install/uninstall and GUI launch **UNVERIFIED** pending manual desktop acceptance.

---

## 6. Platform Validation Matrix

| Platform | Verified Evidence | `UNVERIFIED` / Blocked Checks |
|---|---|---|
| **Browser (SPA + Vite/Express)** | `tsc --noEmit` (0 errors); Vitest integration suites + historical Phase 15.6 & 16.7 & 17.11 Playwright Chromium E2E against `dist/` | Live interactive user session in browser with live microphone & Gemini key not run during this read-only audit |
| **Windows Desktop (Electron + Python Agent)** | `53/53` Python pytest checks pass; `verify:windows` (`clean: true`, `metadataValid: true`) passes; `IpcSecurityGate.cjs` & `agent_dist/myraa-agent.exe` verified | Interactive `MYRAA-Setup-1.0.0.exe` NSIS install/uninstall, live `MYRAA.exe` Chromium GUI window, and Windows Authenticode signing (`NotSigned`) |
| **Android / Mobile** | Source code (`50` Kotlin main files) & `AndroidManifest.xml` audited; `adb.exe` present on host | `0` devices on `adb devices`; `gradle` missing from PATH; live APK install, `/remote-live` WS, and `640B` audio frame test **UNVERIFIED** (code audit confirms `640B` vs `4096B` mismatch) |
| **Live Cloud AI Provider & Render** | `GeminiSessionFactory.ts` & `config/env/` templates inspected | `vitest.external.config.ts` and `https://myraa-ai-q0h3.onrender.com` live latency/E2E **UNVERIFIED** in this offline read-only pass |
