# MYRAA SECURITY REMEDIATION REPORT — FIX-05 (SEC-05)

**Vulnerability Target:** SEC-05 — Web Proxy / Remote HTML Execution / CSP & X-Frame-Options Stripping  
**Component:** Web Proxy Subsystem (`backend/gateway/HttpGateway.ts`), UI Browser Component (`frontend/components/BrowserAgent.tsx`), Holographic Projector (`frontend/components/HolographicProjector.tsx`), Electron Main (`electron/main.cjs`)  
**Remediation Date:** 2026-11-27  
**Remediation Status:** **IMPLEMENTED & VERIFIED** (Automated Test Suites Passed; Packaged Production Electron Verification Pending User Manual Test)

---

## 1. Vulnerability & Root Cause

### Root Cause Analysis
The original Strix security audit identified that `/api/web-proxy` fetched arbitrary external websites and returned their raw HTML and JavaScript directly under Myraa's local backend origin (`http://127.0.0.1:<PORT>`). Specifically:
1. **Security Header Stripping:** In `backend/gateway/HttpGateway.ts` (lines 4156–4159), the server explicitly executed `res.removeHeader("Content-Security-Policy")` and `res.removeHeader("X-Frame-Options")`, completely removing remote websites' security policies.
2. **Missing Isolating CSP:** The proxy returned remote HTML without setting an isolating Content-Security-Policy `sandbox` directive, allowing remote scripts to execute with same-origin privileges under Myraa's origin.
3. **Unsandboxed Iframe:** In `frontend/components/BrowserAgent.tsx` (line 1858), the `<iframe src="/api/web-proxy?url=...">` element lacked a `sandbox` attribute. As a consequence, remote JavaScript had full synchronous DOM access to `window.parent` (accessing parent `document`, `localStorage`, `sessionStorage`, cookies, React states, and the `window.myraa` Electron bridge).
4. **PostMessage Target Origin Wildcard:** Injected navigation script dispatched click events to the parent window with a wildcard target origin: `window.parent.postMessage({ type: 'NAVIGATE', url: resolvedUrl }, '*')`, and the parent listener failed to verify `event.source` or validate URLs against loopback/internal hosts.
5. **Cookie & Authentication Contamination:** Remote `Set-Cookie` headers were not stripped, creating cookie-planting risks on `127.0.0.1`, and incoming client authorization headers were not stripped prior to outbound fetch.
6. **Electron Navigation Escapes:** `mainWindow.webContents` lacked `will-navigate` and `will-frame-navigate` guards, allowing potential top-level window redirection by hostile web content.

---

## 2. Files Changed

| File | Purpose of Changes |
| :--- | :--- |
| [backend/gateway/HttpGateway.ts](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts) | Rewrote `/api/web-proxy` to enforce early loopback/private IP blocking (403), dangerous scheme rejection (400), client cookie/auth stripping, remote `Set-Cookie` removal, remote CSP preservation, and mandatory `sandbox allow-scripts allow-forms allow-popups` CSP enforcement. Replaced wildcard `'*'` postMessage target origin with the verified parent origin. |
| [frontend/components/BrowserAgent.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/BrowserAgent.tsx) | Added `sandbox="allow-scripts allow-forms allow-popups"` to the viewer iframe (strictly omitting `allow-same-origin` and `allow-top-navigation`). Hardened `handleNavigationMessage` to verify `event.source === iframeRef.current.contentWindow`, require `http:`/`https:`, and reject loopback/private hosts. |
| [frontend/components/HolographicProjector.tsx](file:///d:/SORA%20AI/Sora%20AI/frontend/components/HolographicProjector.tsx) | Removed `allow-same-origin` from iframe sandbox to eliminate origin privilege escalation in preview frames. |
| [electron/main.cjs](file:///d:/SORA%20AI/Sora%20AI/electron/main.cjs) | Added `will-navigate` guard preventing top-level application redirection, `will-frame-navigate` guard blocking unauthorized `file:` scheme escapes, and updated `setWindowOpenHandler` to deny popups targeting internal `/api/` endpoints. |
| [tests/integration/fix05_web_proxy_security.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/integration/fix05_web_proxy_security.test.ts) | **NEW:** 14 automated integration tests for URL validation, SSRF/loopback rejection, remote CSP preservation, sandbox CSP enforcement, asset serving, cookie isolation, and postMessage target origin verification. |

---

## 3. Architectural Changes

1. **Opaque Null Origin Sandbox Guarantee:**
   - Both the HTTP response layer (via CSP `sandbox allow-scripts allow-forms allow-popups`) and the DOM embedding layer (via iframe `sandbox="allow-scripts allow-forms allow-popups"`) enforce that remote content is treated as a unique, opaque `null` origin.
   - Remote JavaScript is strictly forbidden from accessing `window.parent.document`, `window.parent.localStorage`, `window.parent.sessionStorage`, cookies, tokens, or the `window.myraa` Electron bridge.
2. **Preservation of Remote CSP:**
   - Instead of discarding remote security policies, `/api/web-proxy` merges the remote server's `Content-Security-Policy` with the sandbox directive (`sandbox allow-scripts allow-forms allow-popups; <remote-csp>`). If the remote server does not provide a CSP, a fallback isolating CSP is applied (`sandbox allow-scripts allow-forms allow-popups; default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; frame-ancestors 'self'`).
3. **Defense-in-Depth Framing Policy:**
   - `X-Frame-Options: SAMEORIGIN` is preserved and enforced, ensuring proxied content can only be embedded inside Myraa's application interface and cannot be clickjacked by third-party web domains.
4. **Strict Boundary Message Passing:**
   - Click navigation interception computes the exact host origin (`http://127.0.0.1:<PORT>`) and replaces wildcard `'*'` target origin. The parent window listener strictly confirms `event.source === iframe.contentWindow` and verifies URL protocols before accepting navigation requests.

---

## 4. Security Protections Implemented

- **No Remote CSP Stripping:** Remote Content-Security-Policy headers are retained and enforced.
- **Mandatory Sandboxing:** Both HTTP CSP sandbox directive and iframe sandbox attribute enforce unique null origin.
- **Omission of `allow-same-origin`:** Prevents sandboxed content from escalating privileges to the application origin.
- **Omission of `allow-top-navigation`:** Prevents sandboxed frames from hijacking or redirecting the main application window.
- **SSRF & Loopback Blocking:** Rejects `localhost`, `127.0.0.1`, `::1`, `10.x`, `192.168.x`, `172.16.x`, `169.254.169.254`, and internal hostnames with HTTP 403 Forbidden.
- **Scheme Validation:** Rejects `javascript:`, `data:`, `file:`, and `blob:` schemes with HTTP 400 Bad Request.
- **Cookie & Token Stripping:** Client `Cookie` and `Authorization` headers are stripped from outbound proxy fetches; remote `Set-Cookie` headers are stripped from proxy responses.
- **Electron Navigation Restrictions:** `will-navigate` blocks external top-level redirects and routes external links to the OS default browser; `will-frame-navigate` blocks unauthorized `file:` schemes; `setWindowOpenHandler` blocks popups targeting internal administrative APIs.

---

## 5. Tests Added

A comprehensive automated test suite was added in [tests/integration/fix05_web_proxy_security.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/integration/fix05_web_proxy_security.test.ts):
1. `rejects missing url parameter with 400 Bad Request`
2. `rejects javascript: scheme with 400 Bad Request`
3. `rejects data: scheme with 400 Bad Request`
4. `rejects file: scheme with 400 Bad Request`
5. `rejects relative path target with 400 Bad Request`
6. `blocks access to localhost with 403 Forbidden`
7. `blocks access to 127.0.0.1 with 403 Forbidden`
8. `blocks access to IPv6 loopback [::1] with 403 Forbidden`
9. `blocks access to 169.254.169.254 (AWS metadata) with 403 Forbidden`
10. `blocks access to RFC 1918 private subnets (10.x, 192.168.x, 172.16.x) with 403 Forbidden`
11. `preserves remote CSP without stripping it, prepending sandbox isolation`
12. `applies default sandbox CSP when remote site has no CSP`
13. `serves non-HTML assets with nosniff and safe cache headers`
14. `replaces wildcard '*' with specific parent origin in interceptor script`

---

## 6. Actual Test Execution Results

### Vitest Test Suite Execution
```powershell
npx vitest run tests/integration/fix05_web_proxy_security.test.ts
```
**Exit Code:** `0`  
**Result:** **14 passed, 0 failed** (100% pass rate)

### TypeScript Static Typecheck
```powershell
npx tsc --noEmit
```
**Exit Code:** `0` (Zero compiler errors across the entire codebase).

---

## 7. Regression Results for FIX-01 through FIX-04

All previous security fixes and core application regression suites were executed:

### Vitest Suites (FIX-01 to FIX-05 + Core Integration)
```powershell
npx vitest run \
  tests/integration/fix01_taskmanager_auth.test.ts \
  tests/integration/fix02_settings_security.test.ts \
  tests/integration/fix03_electron_ipc_security.test.ts \
  tests/integration/fix04_filesystem_policy.test.ts \
  tests/integration/fix05_web_proxy_security.test.ts \
  tests/integration/app_launch_and_speech_completeness.test.ts \
  tests/integration/code_modification_permission_verification.test.ts
```
**Exit Code:** `0`  
**Result:** **88 passed, 0 failed across 7 test suites**
- `fix01_taskmanager_auth.test.ts`: **2/2 PASSED**
- `fix02_settings_security.test.ts`: **15/15 PASSED**
- `fix03_electron_ipc_security.test.ts`: **20/20 PASSED**
- `fix04_filesystem_policy.test.ts`: **12/12 PASSED**
- `fix05_web_proxy_security.test.ts`: **14/14 PASSED**
- `app_launch_and_speech_completeness.test.ts`: **10/10 PASSED**
- `code_modification_permission_verification.test.ts`: **15/15 PASSED**

### Pytest Suites (Python Desktop Agent)
```powershell
python -m pytest \
  tests/test_fix01_desktop_security.py \
  tests/test_fix04_filesystem_security.py \
  tests/test_desktop_agent_app_resolution.py -v
```
**Exit Code:** `0`  
**Result:** **21 passed, 0 failed across 3 test suites**
- `test_fix01_desktop_security.py`: **10/10 PASSED**
- `test_fix04_filesystem_security.py`: **9/9 PASSED**
- `test_desktop_agent_app_resolution.py`: **2/2 PASSED**

---

## 8. Remaining Risks or Limitations

1. **Websites with Extreme Anti-Embedding Policies:**
   - Some external websites (e.g. Google Search accounts login, certain banking portals) employ anti-framing JavaScript frame-busting scripts. While sandboxing prevents them from redirecting the parent Myraa application, the frame may show a blank display or broken login. The user interface already displays the "Open Native" / "Open in Chrome/Edge" button to handle these cases legitimately.
2. **Complex Web Applications with Multi-Origin Subresources:**
   - Websites that load dynamic modules via absolute root paths (`/chunks/...`) may require proxy subresource mapping if navigated outside the base tag. The Playwright local browser option (`Local Browser Sync Mode`) provides a full native browser alternative for interactive multi-page web applications.

---

## 9. Manual Verification Required

Per strict security requirements:
- **Packaged Electron Testing:** A manual launch of the packaged Electron desktop build (`npm run electron:dev` or packaged installer) should be performed to visually verify that:
  1. The Browser Hub loads external search pages (e.g., DuckDuckGo, Wikipedia) inside the sandboxed iframe.
  2. Clicking external links inside the sandboxed iframe opens the expected page or triggers OS browser launch.
  3. Attempting to navigate the browser hub to `http://localhost:3000` or `http://127.0.0.1:4000` displays the access forbidden message.
  4. Inspecting the iframe in DevTools confirms `sandbox="allow-scripts allow-forms allow-popups"` is active and `window.parent.document` access is rejected with `SecurityError: Blocked a frame with origin "null" from accessing a cross-origin frame`.

---

## 10. Confirmation of Strict Scope

- **Exclusivity:** Remediation was conducted **strictly on SEC-05** and directly related web proxy origin isolation concerns.
- **Integrity of Prior Fixes:** All protections introduced in FIX-01 (Bearer token auth, shell whitelist), FIX-02 (Settings redaction, fail-closed passcode gate), FIX-03 (Privileged IPC wrapper, gate verification), and FIX-04 (Safe filesystem roots, traversal defense) remain 100% active and passing with zero regressions.
- **No Unrelated Changes:** No changes were made to database schemas, unrelated frontend modules, external integrations, or subsequent audit findings (e.g. FIX-06).
