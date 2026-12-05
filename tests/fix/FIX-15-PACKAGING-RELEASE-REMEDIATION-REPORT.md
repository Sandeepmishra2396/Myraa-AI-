# MYRAA FIX-15 â€” WINDOWS PACKAGING & RELEASE REMEDIATION REPORT

**Date:** 2026-11-27  
**Version:** `1.0.0` (`package.json`)  
**Overall Final Verdict:** **PARTIAL / PASS (Artifacts & Security Controls Verified)** *(All 3 packaging defects fixed; `npm run build:windows` and `verifyWindowsRelease.cjs` PASS with exit code `0`; packaged `myraa-agent.exe` & packaged `dist/server.cjs` runtime security verified **PASS** on Windows 11 x64; full Electron GUI window / NSIS interactive install-uninstall **NOT VERIFIED** in automated non-desktop shell; Strix CLI re-audit **NOT VERIFIED**)*

---

## 1. EXECUTIVE SUMMARY

FIX-15 resolved all three confirmed Windows packaging and release defects uncovered during the MYRAA Final Security Verification:
1. Added `electron/IpcSecurityGate.cjs` to `electron-builder.yml` so the Electron IPC security boundary is packaged in `release/win-unpacked/resources/app/electron/IpcSecurityGate.cjs` and resolves cleanly.
2. Rebuilt `agent_dist/myraa-agent/myraa-agent.exe` from the current FIX-01/FIX-04/FIX-13 Python source code using **PyInstaller 6.22.3** on **Python 3.14.4** in an isolated virtual environment, and fixed a frozen `console=False` `uvicorn` crash in `run_agent.py` (`log_config=None` when `sys.stderr is None` / `sys.stdout is None`).
3. Removed the hardcoded `"http://localhost:3000"` SSR fallback in `frontend/components/BrowserAgent.tsx:1045`, replacing it with a safe `window.location.origin` check and empty-string SSR guard so `verifyWindowsRelease.cjs` passes cleanly.

---

## 2. ORIGINAL THREE FINDINGS

| ID | Finding | Original Severity | Status After FIX-15 |
| :--- | :--- | :--- | :--- |
| **Finding 1** | Missing `electron/IpcSecurityGate.cjs` in packaged Windows app | High / Critical | **PASS** |
| **Finding 2** | Stale pre-remediation `myraa-agent.exe` (`28-09-2026`) | High | **PASS** |
| **Finding 3** | Development `http://localhost:3000` URL in production renderer bundle | Medium | **PASS** |

---

## 3. ROOT CAUSE OF EACH FINDING

1. **Finding 1 (`electron-builder.yml`):** When FIX-03 introduced `electron/IpcSecurityGate.cjs` and `electron/main.cjs:29` imported it, `electron-builder.yml`'s explicit `files:` whitelist (`electron/main.cjs`, `electron/preload.cjs`, `electron/splash.html`) was not updated to include `electron/IpcSecurityGate.cjs`.
2. **Finding 2 (`agent_dist/myraa-agent/myraa-agent.exe` & `run_agent.py`):** `agent_dist/myraa-agent/myraa-agent.exe` had not been recompiled with PyInstaller since `28-09-2026` (before FIX-01, FIX-04, FIX-13), and `PyInstaller` was not installed in the active Python environment. Additionally, during live Windows testing of the freshly frozen binary, `uvicorn.run(...)` in `run_agent.py:70` crashed under `console=False` (`AttributeError: 'NoneType' object has no attribute 'isatty'`) when launched directly without piped stdio.
3. **Finding 3 (`frontend/components/BrowserAgent.tsx:1045`):** FIX-11 introduced `: "http://localhost:3000"` as an SSR fallback for `targetOrigin` in `BrowserAgent.tsx`, which Vite compiled into `dist/assets/index-*.js` and triggered `verifyWindowsRelease.cjs` hardening failure.

---

## 4. FILES INSPECTED

- `electron-builder.yml`
- `electron/main.cjs`
- `electron/IpcSecurityGate.cjs`
- `electron/scripts/verifyWindowsRelease.cjs`
- `electron/scripts/afterPack.cjs`
- `desktop_agent/main.py`
- `desktop_agent.spec`
- `run_agent.py`
- `frontend/components/BrowserAgent.tsx`
- `build/installer.nsh`

---

## 5. FILES MODIFIED / CREATED

- **Modified:** `electron-builder.yml` â€” Added `- electron/IpcSecurityGate.cjs` to `files:`.
- **Modified:** `frontend/components/BrowserAgent.tsx` â€” Removed `"http://localhost:3000"` fallback; uses `window.location.origin` in browser and skips `safePostMessage` when `targetOrigin` is empty in SSR.
- **Modified:** `run_agent.py` â€” Added `if sys.stderr is None or sys.stdout is None: uvicorn_kwargs["log_config"] = None` so frozen `console=False` `myraa-agent.exe` runs cleanly without `isatty()` crash.
- **Rebuilt:** `agent_dist/myraa-agent/myraa-agent.exe` (and bundled `release/win-unpacked/resources/agent/myraa-agent.exe`).
- **Created:** `tests/fix/fix15_packaging_release_security.test.ts` â€” Targeted packaging & hardening regression test suite.
- **Created:** `FIX-15-PACKAGING-RELEASE-REMEDIATION-REPORT.md` â€” This report.

---

## 6. IPC PACKAGING CORRECTION

- Added `- electron/IpcSecurityGate.cjs` directly below `electron/preload.cjs` in `electron-builder.yml`.
- Verified `electron/IpcSecurityGate.cjs` depends only on Node.js built-ins (`http`, `https`).
- **Packaged Verification (`PASS`):**
  - `Test-Path "release\win-unpacked\resources\app\electron\IpcSecurityGate.cjs"` returned `True`.
  - `node -e "require('./release/win-unpacked/resources/app/electron/IpcSecurityGate.cjs')"` resolved cleanly with exports: `['validateIpcSender', 'validateIpcPayload', 'checkDesktopGateAuthorization', 'createPrivilegedIpcWrapper']`.
  - `verifyWindowsRelease.cjs` `packagedAppAudit` confirmed `electron/IpcSecurityGate.cjs` is included in `filesCount: 25` (`clean: true`).

---

## 7. DESKTOP-AGENT REBUILD DETAILS

- Created an isolated Python packaging virtual environment (`%TEMP%\myraa-agent-venv` with `--system-site-packages`, cleaned up after verification).
- Installed PyInstaller and compiled `desktop_agent.spec` (`run_agent.py` entrypoint) with `--distpath agent_dist` (`COLLECT(..., name="myraa-agent")`).
- Replaced the stale `28-09-2026` binary in `agent_dist/myraa-agent/myraa-agent.exe`.
- During `npm run build:windows`, `electron-builder` copied `agent_dist/myraa-agent` into `release/win-unpacked/resources/agent/` and `afterPack.cjs` stamped Mishtron Labs `VS_VERSION_INFO` metadata onto `myraa-agent.exe`.

---

## 8. PYTHON AND PYINSTALLER VERSIONS USED

- **Python:** `Python 3.14.4` (64-bit Windows)
- **PyInstaller:** `6.22.3` (`pyinstaller-hooks-contrib 2026.10`)
- **Key Bundled Runtime Dependencies:** `fastapi 0.115.6`, `uvicorn 0.32.1`, `pydantic 2.12.5`, `pywin32 311`, `PyAutoGUI 0.9.54`, `pycaw 20260927`

---

## 9. RENDERER LOCALHOST FALLBACK CORRECTION

- Updated `frontend/components/BrowserAgent.tsx` lines 1040â€“1059:
  ```ts
  const isYouTube = Boolean(activeTab?.url && (activeTab.url.includes("youtube.com") || activeTab.url.includes("youtu.be")));
  const targetOrigin = isYouTube
    ? "https://www.youtube-nocookie.com"
    : typeof window !== "undefined" && window.location?.origin
    ? window.location.origin
    : "";

  if (targetOrigin) {
    safePostMessage(iframe.contentWindow, JSON.stringify({ ... }), targetOrigin);
  }
  ```
- Verified `(Get-Content release\win-unpacked\resources\app\dist\assets\index-*.js -Raw).Contains('localhost:3000')` returned `False`.

---

## 10. TARGETED TEST RESULTS

- **Suite:** `tests/fix/fix15_packaging_release_security.test.ts`
- **Status:** **PASS** (**3 / 3 passed**)
- Verified `electron-builder.yml` manifest inclusion, absence of `http://localhost:3000` in `BrowserAgent.tsx`, and fresh `agent_dist/myraa-agent/myraa-agent.exe` timestamp/size.

---

## 11. CONSOLIDATED REGRESSION RESULTS

- **Vitest Consolidated Security Regression Suite (`FIX-01` through `FIX-15`, 14 test files):**
  - Status: **PASS** (**184 / 184 tests passed, 0 failed, 0 skipped**)
  - Duration: `10.30s`
- **Python Desktop-Agent Security Suite (`test_fix01`, `test_fix04`, `test_fix13`, 3 test files):**
  - Status: **PASS** (**22 / 22 tests passed, 0 failed, 0 skipped**)

---

## 12. TYPESCRIPT RESULT

- **Command:** `npx tsc --noEmit`
- **Status:** **PASS** (Exit code `0`, `0` errors)

---

## 13. PRODUCTION BUILD RESULT

- **Command:** `npm run build` (executed as part of `npm run build:windows`)
- **Status:** **PASS** (Exit code `0`)
- **Outputs:** `dist/index.html` (`0.51 kB`), `dist/assets/index-BHLc_t4B.css` (`243.93 kB`), `dist/assets/index-DrRNXpKO.js` (`1,681.95 kB`), `dist/server.cjs` (`6.2 MB`).

---

## 14. NPM AUDIT RESULT

- **Command:** `npm audit`
- **Status:** **PASS** (Exit code `0`, `found 0 vulnerabilities`)

---

## 15. WINDOWS PACKAGING EXIT CODE

- **Build Command:** `npm run build:windows` (`npm run dist` -> `npm run build && electron-builder --win nsis portable`)
- **Exit Code:** `0` (**PASS**)
- **Verification Script (`npm run verify:windows`):** Exit Code `0` (**PASS**, `clean: true`, `issues: []`, `metadataValid: true`)
- **Authenticode Signing Status:** **NOT CONFIGURED** (`MYRAA_REQUIRE_WINDOWS_SIGNING=false` -> `Unsigned Development / Personal Testing Build`)

---

## 16. NEW INSTALLER AND PORTABLE EXECUTABLE DETAILS

- **Windows Environment:** Windows 11 x64 (`os=10.0.26300`), Electron `43.8.13`, `electron-builder 26.18.1`
- **Product / Version:** `MYRAA` `1.0.0` (`Mishtron Labs`)

| Artifact | Format | Size (Bytes) | Build Timestamp |
| :--- | :--- | ---: | :--- |
| `release\MYRAA-Setup-1.0.0.exe` | NSIS Installer (x64) | `169,427,343` | `2026-11-27 21:02:00` |
| `release\MYRAA-Portable-1.0.0.exe` | Portable EXE (x64) | `148,522,735` | `2026-11-27 21:04:19` |
| `release\win-unpacked\MYRAA.exe` | Unpacked Electron App | `239,036,928` | `2026-11-27 21:04:20` |
| `release\win-unpacked\resources\agent\myraa-agent.exe` | Frozen Python Agent (PE-stamped) | `15,220,649` | `2026-11-27 21:01:22` |
| `agent_dist\myraa-agent\myraa-agent.exe` | PyInstaller Agent Output | `15,058,857` | `2026-11-27 21:00:38` |

---

## 17. SHA-256 HASHES

| Artifact | SHA-256 Hash |
| :--- | :--- |
| `release\MYRAA-Setup-1.0.0.exe` | `C80644D74CE26E289D5EC957936D6EFFCD60AF8D3109F575DE50FE9D0EBE352F` |
| `release\MYRAA-Portable-1.0.0.exe` | `96F6E5333722C85F65343D4DE1CE4EA52AD7501E23E551284884B5D9A383C987` |
| `release\win-unpacked\MYRAA.exe` | `A4E90AB6730B01B8EB9C7F3D7DD76ADB58F230EA530E5904DC661A05670BC4BD` |
| `release\win-unpacked\resources\agent\myraa-agent.exe` | `FCAEC60322C62860D2FEBB67262BD2336E9B3A96D516785EB391F20AC6B6019E` |
| `agent_dist\myraa-agent\myraa-agent.exe` | `974DCC875A331DF26C50B15923B6ABE33867A03D2075B3D2BEAD9A3E56972D28` |

---

## 18. ACTUAL WINDOWS RUNTIME TEST RESULTS

### 18.1. Packaged Desktop Agent (`release\win-unpacked\resources\agent\myraa-agent.exe`) â€” **PASS**
Executed directly on Windows 11 x64 (`127.0.0.1:18765`, `MYRAA_AGENT_AUTH_TOKEN` set):
- `GET /health` -> `200 OK` (`MYRAA Desktop Control Agent v1.0.0`, `62` tools registered).
- `POST /execute` (unauthenticated) -> **`401 Unauthorized`** (FIX-01).
- `POST /execute` (invalid Bearer token) -> **`401 Unauthorized`** (FIX-01).
- `POST /execute` (authenticated `readFile` on `C:\Windows\System32\drivers\etc\hosts`) -> **Rejected (`ok: false`)**: `"Access denied: Path 'C:\\Windows\\System32\\drivers\\etc\\hosts' is inside a protected Windows system folder."` (FIX-04).
- `POST /execute` (authenticated `listFiles` traversal `..\..\Windows\System32`) -> **Rejected (`ok: false`)**: `"Access denied: Path 'D:\\Windows\\System32' is outside MYRAA's authorized workspace roots."` (FIX-04).
- `POST /execute` (authenticated `listFiles` drive root `C:\`) -> **Rejected (`ok: false`)**: `"Access denied: Direct drive root access to 'C:' is not permitted."` (FIX-04).
- `POST /execute` (authenticated `runShellCommand` `powershell -c whoami`) -> **Rejected (`ok: false`)**: `"Command 'powershell' blocked: Unrestricted shell execution is disabled..."` (FIX-01).
- `POST /execute` (authenticated `systemInfo`) -> **`ok: true`** (`VALID_AUTH_OK=True`).

### 18.2. Packaged Backend (`release\win-unpacked\resources\app\dist\server.cjs` via `MYRAA.exe` `ELECTRON_RUN_AS_NODE=1`) â€” **PASS**
Executed on Windows 11 x64 (`127.0.0.1:13000`, `NODE_ENV=production`):
- `GET /api/health` -> **`200 OK`** (`service: "myraa-backend"`, `environment: "production"`).
- `GET /api/diagnostics/metrics` (unauthenticated) -> **`401`** (FIX-13 / FIX-06).
- `GET /api/logs/errors` (unauthenticated) -> **`401`** (FIX-13 / FIX-06).
- `GET /api/remote/session` (unauthenticated) -> **`401`** (FIX-06).

### 18.3. Full Electron GUI App & Interactive NSIS Install/Uninstall â€” **NOT VERIFIED**
- When launching `release\win-unpacked\MYRAA.exe` in non-interactive headless agent automation (`Start-Process`), the process created `lockfile` in `MYRAA_USER_DATA_DIR` but `app.whenReady()` did not progress to `bootstrap()` within the headless timeout. Therefore, interactive Chromium GUI rendering, interactive NSIS installer wizard (`MYRAA-Setup-1.0.0.exe`) / uninstaller execution, and live UI BrowserWindow IPC/BrowserAgent clicks remain **NOT VERIFIED** pending interactive desktop sign-off.

---

## 19. REMAINING LIMITATIONS

1. **Interactive Desktop GUI & NSIS Install/Uninstall Verification (`NOT VERIFIED`):** Must be launched manually from an interactive Windows user desktop to observe splash screen -> main BrowserWindow -> IPC/BrowserAgent/session/rate-limit UI workflows -> clean uninstall.
2. **Authenticode Code Signing (`NOT CONFIGURED`):** Build is an `Unsigned Development / Personal Testing Build`; production public distribution requires configuring Azure Artifact Signing or an OV/EV certificate (`MYRAA_REQUIRE_WINDOWS_SIGNING=true`).

---

## 20. STRIX RE-AUDIT STATUS

- **Status:** **NOT VERIFIED**
- The previous Strix CLI (`v1.7.1`) scan in WSL2 Ubuntu remains **NOT VERIFIED** because the configured Groq account failed with provider limitations (`model_not_found` for `llama-3.3-70b-versatile`, `400 invalid JSON schema for tool list_mcps` on `openai/gpt-oss-120b`, and `413 ITPM 7000 limit` on `qwen/qwen3.8-27b`). No automated Strix pass is claimed.

---

## 21. FINAL VERDICT

- **Packaging & Release Hardening Remediation (FIX-15):** **PASS** (`npm run build:windows` exit `0`, `npm run verify:windows` exit `0`, `IpcSecurityGate.cjs` packaged & resolved, fresh `myraa-agent.exe` built & runtime-verified, zero `localhost:3000` in renderer bundle, 184/184 Vitest + 22/22 Pytest + 0 TS errors + 0 npm audit vulnerabilities).
- **Overall Release Sign-off:** **PARTIAL** *(Awaiting interactive desktop launch/install-uninstall verification of `MYRAA-Setup-1.0.0.exe`, production Authenticode certificate signing when ready to distribute, and a Strix re-audit using an LLM provider supporting >65k input tokens and full tool schemas).*
