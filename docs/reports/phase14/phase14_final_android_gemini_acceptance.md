# MYRAA — Final Android & Live Gemini Verification Report

**Date:** 2026-12-10  
**Scope:** Unmodified Code Verification of Phase 14.7 Conditional Items — Android Build & Emulator Execution, Live Gemini API Controlled Verification, Security Invariants & Regression Retention  
**Final Verdict:** **CONDITIONAL PASS**  
*(Real Android Gradle builds, `25/25` Android JVM unit tests, `6/6` Android instrumentation tests on booted AVD `MyraaVoiceDevice`, APK cold launch, live Gemini text generation, structured JSON ping, live `gemini-embedding-001` embeddings, live prompt extraction `llm_assisted`, `129 LIVE_TOOLS`, TypeScript check, and `134/134` security/regression Vitest checks **PASSED**. Verdict remains **CONDITIONAL PASS** rather than full **PASS** because testing unmodified code uncovered two live integration/schema defects detailed below, plus emulator-app-UI memory sync over UI remains partial.)*

---

## 1. Android Build, Instrumentation & Emulator Sync Results

- **Toolchain:** Gradle `9.1.0`, Android Studio JBR (`C:\Program Files\Android\Android Studio\jbr`), Android SDK (`%LOCALAPPDATA%\Android\Sdk`), Headless AVD `MyraaVoiceDevice` (Android 14 / `emulator-5554`, `WHPX` hardware acceleration active).
- **Compilation & Unit Tests (`gradle :app:testDebugUnitTest :app:assembleDebug :app:assembleDebugAndroidTest`):**
  - **Status:** **PASS** (`BUILD SUCCESSFUL in 48s`, 67 tasks executed/up-to-date)
  - `com.myraa.companion.ReleaseArtifactVerificationTest`: `4 / 4` passed (`0` failures, `0` skipped)
  - `com.myraa.companion.StandaloneMobileLaunchUxTest`: `16 / 16` passed (`0` failures, `0` skipped), including `testM_sharedMemoryModelsAlignWithPendingApprovalState` verifying `isActiveCanonical()` & `MemorySyncBatchResponse` `pending_approval` isolation
  - `com.myraa.companion.StandaloneVoicePipelineTest`: `5 / 5` passed (`0` failures, `0` skipped)
  - **Android JVM Unit Subtotal:** **`25 / 25` PASSED**
- **Emulator Instrumentation Suite (`gradle :app:connectedDebugAndroidTest` on `MyraaVoiceDevice(AVD) - 14`):**
  - **Status:** **PASS** (`BUILD SUCCESSFUL in 1m 46s`)
  - `com.myraa.companion.MyraaCompanionInstrumentedTest`: **`6 / 6` PASSED** (`0` failures, `0` skipped):
    - `test01_appStartupAndActivityLifecycle` (`13.616s`)
    - `test02_localEncryptedPersistenceAcrossRestart` (`0.498s`)
    - `test03_offlineQueueCreationAndRecoveryAfterConnectivityReturns` (`0.288s`)
    - `test04_syncAndConflictHandling` (`1.065s`)
    - `test05_dlpEnforcementBeforeDataTransmission` (`0.264s`)
    - `test06_ownerAndDeviceIsolationAndLockdownFailClosed` (`0.947s`)
- **APK Installation & Cold Launch on `emulator-5554`:**
  - **Status:** **PASS** (`Performing Streamed Install -> Success`; `am start -W -n com.myraa.companion/.ui.MainActivity -> Status: ok, LaunchState: COLD, TotalTime: 8197ms`; `ANDROID_APP_PID=2679`; active focused window confirmed).
- **Authenticated Android / Backend Memory Sync Verification (`127.0.0.1:3478`, isolated temp store):**
  - **Pending Approval Isolation:** **PASS** — Paired Android device (`deviceType: "android"`) calling `POST /api/remote/memory` and `POST /api/remote/memory/sync` received `HTTP 202` (`status: "pending_approval"`). Subsequent `GET /api/remote/memory` and `GET /api/remote/memory/search?q=Emulator` returned `0` records, proving unapproved proposals are never exposed as active memories.
  - **Defect 1 Observed (Unmodified Code) — Cross-Device Owner/Session Binding Mismatch:** Calling `POST /api/companion/memory/requests/:id/confirmation-token` as localhost desktop operator (`local_operator`) against an Android-paired proposal returned **`403` `UNAUTHORIZED_ACTOR: Actor 'local_operator' cannot confirm request owned by '<deviceId>'`** because `HttpGateway.ts` (`/api/remote/memory`) assigns `userId: req.authContext.identityId` (`deviceId`) and `sessionId: req.authContext.sessionId` (remote session), whereas desktop approval requires matching `userId` and `sessionId` in `GoverningMemoryGate.ts`. Likewise, desktop-approved `local_operator` records were excluded (`0` items) from `GET /api/remote/memory` under paired `deviceId` ownership unless `ownerId` matches or is `"default"`/`"system"`.
  - **Partial / Unverified Check:** `adb reverse tcp:3478 tcp:3478` + `toybox nc -z 127.0.0.1 3478` probe inside `emulator-5554` returned `adbReverseBridgeOk: false`, so the paired HTTP REST sync checks ran over host loopback rather than from inside an interactive UI Compose session inside the APK.

---

## 2. Live Gemini API Controlled Verification

Executed with unmodified backend code using configured credentials from `resolveApiKeyWithMetadata()` (`source: "secure_secrets.enc"`, `credentialClass: "AI_STUDIO_AUTH_KEY"`, `length: 53`) against isolated temp `MYRAA_DATA_DIR` / `APPDATA`. No API key characters were printed, logged, or stored, and `.env` was never modified.

| Controlled Check | Model / Path | Result | Observed Evidence |
|---|---|---|---|
| **Live Text Generation & Structured JSON Ping** | `gemini-3.5-flash-lite` via `@google/genai` | **PASS** | `latencyMs: 9851`, returned valid structured JSON `{"category":"preferences","summary":"Prefers dark mode"}`. Also observed transient `503 UNAVAILABLE` spikes in earlier attempts and `404 NOT_FOUND` when probing deprecated `gemini-2.5-flash`. |
| **Live Neural Embeddings** | `gemini-embedding-001` (`EmbeddingEngine`) | **PASS** | Live embedding calls succeeded (`[EmbeddingEngine] Mode: NEURAL_EMBEDDING`), clearly distinct from offline `LEXICAL_FALLBACK`. |
| **Live Prompt Multi-Candidate Extraction** | `PromptKnowledgeExtractor.extractAndPropose()` | **PASS (with intermittent schema caveat)** | Run `task-1415`: `extractionMode: "llm_assisted"` (distinct from `"deterministic"`), `totalExtracted: 2`, **`proposedCount: 2`**, `rejectedCount: 0`, `preApprovalCanonicalCount: 0`. Run `task-1362` also approved 1 candidate into `MemoryStore`. Earlier run `task-1401` saw Gemini emit `"epistemicOrigin": "user_statement"` -> `SCHEMA_INVALID`. |
| **Live Document Learning Extraction** | `DocumentLearningBridge.ingestContentToProposals()` (`backend_standards.md`) | **FAIL (Defect 2)** | Gemini extracted `2` candidates across `2` sections (`totalExtracted: 2`), but Stage 3 validation rejected both (`proposedCount: 0`, `rejectedCount: 2`, `status: "no_candidates"`): Gemini emitted `"epistemicOrigin": "user"` and `"user_instruction"` (`SCHEMA_INVALID`), because `PromptKnowledgeExtractor.ts:460-495` leaves `epistemicOrigin`, `knowledgeType`, and `importance` unconstrained (`Type.STRING` without `enum` in `responseSchema`). Zero unapproved records reached `MemoryStore` (`preApprovalCanonicalCount: 0`). |
| **Error, Timeout & Offline Fallback Distinction** | Invalid key + `1ms` timeout + offline deterministic | **PASS** | Invalid key `"AIzaInvalidKey..."` failed closed (`400 INVALID_ARGUMENT`), `1ms` race timeout caught `CONTROLLED_TIMEOUT_1MS`, and offline mode (`useLlmWhenAvailable: false`) ran `extractionMode: "deterministic"` (`proposedCount: 1`) cleanly separated from live `"llm_assisted"`. |

---

## 3. Security Invariants, Phase 14.7 Retention & Regressions

- **TypeScript (`npx tsc --noEmit`):** Exit code `0` (**0 errors**)
- **`LIVE_TOOLS` Invariant:** Verified `UNIQUE_LIVE_TOOLS=129`
- **Phase 12–14.6 Regression & Security Vitest Run (`--fileParallelism=false`, isolated temp dir):**
  - **14 files passed (14) | 134 tests passed (134)** in `20.33s`:
    - `phase14_2` – `phase14_6` unit & integration suites (10 files, `63 / 63` tests)
    - `phase13_11_brain_integration_e2e_acceptance.test.ts` (`5 / 5`), `phase12_7_durable_memory_approval_queue.test.ts` (`5 / 5`)
    - `prompt_injection_and_data_protection.test.ts` (`26 / 26`), `comprehensive_security_suite.test.ts` (`40 / 40`) — proving DLP, prompt injection, project isolation, human approval, Emergency Stop, and Security Lockdown invariants intact.
- **Retained Phase 14.7 Localhost Chromium `148.0.7778.96` E2E Results (`http://127.0.0.1:3477`):**
  - `8 / 8` E2E & security scenarios **PASS** (`0` JS `pageerror`s, `0` unexpected pre-security console errors, `0` unexpected `5xx` across `125` network requests), and `30/30` Vitest suites (`422/422` tests, including Phase 12.10 Benchmark).

---

## 4. Blocking Findings Summary (To Upgrade from CONDITIONAL PASS -> PASS)

1. **`PromptKnowledgeExtractor.ts:460-495` (`_extractViaLlm` Schema Constraint Gap):** Add `enum` constraints in `responseSchema` (and explicit prompt guidance) for `epistemicOrigin` (`["user_stated", "ai_inferred", "externally_verified", "project_observed"]`), `knowledgeType`, and `importance`, or deterministically map/default LLM-emitted epistemic aliases safely, so live Gemini document and prompt extractions reliably pass Stage 3 validation.
2. **Cross-Device Android Owner/Session Governance Alignment (`HttpGateway.ts` `/api/remote/memory*` + `GoverningMemoryGate.ts`):** Align paired Android device identity/session attribution with the owning operator's canonical `ownerId` so desktop operator UI approval of mobile-submitted `pending_approval` proposals and bidirectional post-approval sync succeed cleanly across device sessions without bypassing RBAC/ownership checks.
