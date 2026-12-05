# MYRAA SECURITY REMEDIATION REPORT â€” FIX-11 (SEC-13)

**Target Finding:** SEC-13 â€” Wildcard postMessage Origin and Message Validation Vulnerabilities  
**Severity:** High  
**Status:** **REMEDIATED & VERIFIED**  
**Date:** November 27, 2026  
**Auditor:** Application Security Engineering Team (Antigravity Strix Security Audit)

---

## 1. Executive Summary

Finding **SEC-13** from the Myraa security audit identified cross-window and iframe messaging vulnerabilities involving the use of wildcard `"*"` target origins and unvalidated incoming `MessageEvent` listeners. In modern web and hybrid desktop applications (such as Electron), dispatching `postMessage` with a wildcard target origin exposes message payloads to intercepting frames or windows if the target URL redirects or an adversarial frame loads. Furthermore, accepting incoming window messages without origin verification, source verification, and strict payload schema validation allows arbitrary external web content (including untrusted web pages embedded in iframes or running in adjacent tabs/windows) to spoof events, trigger unexpected application state mutations, or force malicious navigations.

In this strictly scoped **FIX-11** remediation:
1. **Eliminated Wildcard Target Origins:** Completely prohibited and replaced wildcard `"*"` target origins in all outgoing `postMessage` invocations. Implemented `safePostMessage` which enforces explicit target origins and throws a hard runtime error if `"*"` or empty strings are provided.
2. **Strict Origin & Sender Window Verification:** Implemented `isTrustedMessageOrigin` and `validateMessageSource` to verify that incoming messages strictly originate from explicitly whitelisted origins (`https://www.youtube.com`, `https://www.youtube-nocookie.com`, or `window.location.origin`) and strictly match the expected child `iframe.contentWindow`. Fails closed if the expected window is null or undefined.
3. **Payload Schema & Schema Validation:** Implemented strict schema parsing and validation for both proxy navigation events (`parseAndValidateNavigationMessage`) and embedded YouTube player error events (`parseAndValidateYouTubeErrorMessage`).
4. **Dangerous Scheme & SSRF / Loopback Defense:** Guaranteed that navigation payloads must use `http:` or `https:`, rejecting dangerous protocols (`javascript:`, `data:`, `file:`, `blob:`, `vbscript:`) and blocking internal network, private IP, and loopback destinations (`localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`).
5. **Backend Proxy Parent Origin Hardening:** In `backend/gateway/HttpGateway.ts`, prevented untrusted remote reflection of arbitrary `Origin` headers into the injected HTML proxy interceptor script. The parent origin is strictly validated against the request's actual host or loopback interface.
6. **Comprehensive Test Suite & Verification:** Authored a dedicated 20-test integration test suite (`tests/fix/fix11_postmessage_security.test.ts`). All 20 tests passed, all 142 tests across FIX-01 through FIX-11 passed with 0 regressions, all 19 Pytest tests passed, TypeScript compilation passed with 0 errors (`npx tsc --noEmit`), `npm run build` succeeded, and `npm audit` confirmed 0 vulnerabilities.

---

## 2. Root Cause Analysis & Vulnerability Footprint

Before FIX-11, the codebase contained three vulnerable patterns across the frontend and backend:

### 2.1 Wildcard Outgoing PostMessage Target Origin (`*`)
In `frontend/components/BrowserAgent.tsx:1079`, commands to the embedded iframe player were dispatched using:
```typescript
iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'pauseVideo', args: '' }), '*');
```
Using `"*"` allows any frame currently occupying the iframe to receive this message, exposing command data and application intentions to arbitrary third-party origins if navigation or redirection occurs.

### 2.2 Unvalidated Incoming YouTube Error Events (Spoofable Playback Hijack)
In `frontend/components/BrowserAgent.tsx:507`:
```typescript
const handleWindowMessage = (event: MessageEvent) => {
  try {
    const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
    if (data?.event === 'onError' || (data?.info && [101, 150].includes(data.info))) {
      handlePlayNextTrack();
    }
  } catch {}
};
window.addEventListener('message', handleWindowMessage);
```
**Vulnerability:**
- Did not verify `event.origin`. Any website or untrusted iframe could post `{ event: "onError", info: 150 }` to `window`.
- Did not verify `event.source`. Any window could trigger `handlePlayNextTrack()`, causing premature termination and auto-skipping of tracks in Myraa's background media player.

### 2.3 Weak Origin and Null-Window Bypass in Navigation Handler
In `frontend/components/BrowserAgent.tsx:613`:
```typescript
const handleNavigationMessage = (event: MessageEvent) => {
  if (iframeRef.current && event.source !== iframeRef.current.contentWindow) return;
  // If iframeRef.current was null, source check was completely bypassed!
  if (event.data?.type === 'NAVIGATE' && event.data.url) {
    navigate(event.data.url);
  }
};
```
**Vulnerability:**
- If `iframeRef.current` was temporarily null or unmounted during page load, the condition `if (iframeRef.current && ...)` evaluated to `false`, bypassing the check entirely and accepting messages from any window.
- No `event.origin` check was performed. Any website could post `{ type: "NAVIGATE", url: "..." }`.
- No protocol check was performed, potentially allowing `javascript:...` execution or loopback SSRF.

### 2.4 Reflecting Foreign Origin Header into Proxy Interceptor Script
In `backend/gateway/HttpGateway.ts:4372`:
```typescript
const clientOrigin = req.get('origin') || `${req.protocol}://${req.get('host') || '127.0.0.1:4000'}`;
```
If an attacker sent a request with a foreign `Origin` header (e.g., `Origin: https://attacker.com`), the proxy interceptor script embedded `const TARGET_PARENT_ORIGIN = "https://attacker.com";`, causing the injected script to dispatch navigation postMessages to the attacker's origin.

---

## 3. Architecture & Security Design

To remediate SEC-13 cleanly and prevent any future postMessage misconfigurations, a dedicated security module was created: `frontend/lib/messageSecurity.ts`.

### 3.1 Defense-in-Depth Model

```
       Incoming MessageEvent
                 â”‚
                 â–¼
    â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
    â”‚ 1. Origin Verification  â”‚ â”€â”€ Mismatch â”€â”€â–º Drop (Log / Ignore)
    â”‚ (Strict Whitelist Check)â”‚
    â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¬â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
                 â”‚ Match
                 â–¼
    â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
    â”‚ 2. Source Verification  â”‚ â”€â”€ Mismatch / Null â”€â”€â–º Drop (Fail-Closed)
    â”‚(event.source === iframe)â”‚
    â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¬â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
                 â”‚ Match
                 â–¼
    â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
    â”‚ 3. Payload Schema Check â”‚ â”€â”€ Invalid / Malformed â”€â”€â–º Drop
    â”‚ (Type & Structure Check)â”‚
    â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¬â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
                 â”‚ Valid
                 â–¼
    â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
    â”‚ 4. URL / Code Validationâ”‚ â”€â”€ Loopback / Scheme / Code â”€â”€â–º Drop
    â”‚(No loopback / dangerous)â”‚
    â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¬â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
                 â”‚ Clean
                 â–¼
        Safe Execution Path
```

### 3.2 Outgoing `safePostMessage` Gate
All outgoing postMessage calls must pass through `safePostMessage`:
```typescript
export function safePostMessage(
  targetWindow: Window | null | undefined,
  message: unknown,
  targetOrigin: string
): boolean {
  if (!targetWindow) {
    throw new Error("SEC-13 VIOLATION: Target window is null or undefined");
  }
  if (!targetOrigin || targetOrigin === "*" || targetOrigin.trim() === "" || targetOrigin.trim() === "*") {
    throw new Error("SEC-13 VIOLATION: Wildcard '*' targetOrigin is prohibited. Explicit origin required.");
  }
  targetWindow.postMessage(message, targetOrigin);
  return true;
}
```

---

## 4. Implementation Details

### 4.1 New Module: `frontend/lib/messageSecurity.ts`
- **`TRUSTED_YOUTUBE_ORIGINS`:** Readonly Set containing `"https://www.youtube.com"` and `"https://www.youtube-nocookie.com"`.
- **`isTrustedMessageOrigin(origin, allowedOrigins)`:** Validates strings against explicit allowed sets.
- **`validateMessageSource(event, expectedWindow)`:** Fails closed if either `expectedWindow` or `event.source` is null, or if `event.source !== expectedWindow`.
- **`parseAndValidateNavigationMessage(event, expectedWindow, expectedOrigin)`:**
  - Verifies source matches `expectedWindow`.
  - Verifies origin strictly equals `expectedOrigin` (local application origin).
  - Validates payload JSON/object format with `type: "NAVIGATE"` and non-empty `url`.
  - Enforces `http:` or `https:` scheme.
  - Rejects loopback (`localhost`, `127.0.0.0/8`, `::1`, `0.0.0.0`), private IP spaces (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local (`169.254.0.0/16`), and `.local`/`.internal` domains.
- **`parseAndValidateYouTubeErrorMessage(event, expectedWindow)`:**
  - Verifies origin is in `TRUSTED_YOUTUBE_ORIGINS`.
  - Verifies source matches `expectedWindow`.
  - Validates error structure (`event === "onError"` or numeric code in payload).
  - Enforces whitelist of recognized YouTube error codes: `2`, `5`, `100`, `101`, `150`.

### 4.2 Updated Component: `frontend/components/BrowserAgent.tsx`
1. Replaced raw `iframe.contentWindow.postMessage(..., "*")` with:
   ```typescript
   safePostMessage(iframe.contentWindow, { event: 'command', func: 'pauseVideo', args: '' }, targetOrigin);
   ```
   Where `targetOrigin` is resolved to `"https://www.youtube-nocookie.com"` or `window.location.origin`.
2. Replaced `handleWindowMessage` with:
   ```typescript
   const handleWindowMessage = (event: MessageEvent) => {
     const ytError = parseAndValidateYouTubeErrorMessage(event, iframeRef.current?.contentWindow);
     if (ytError) {
       handlePlayNextTrack();
     }
   };
   ```
3. Replaced `handleNavigationMessage` with:
   ```typescript
   const handleNavigationMessage = (event: MessageEvent) => {
     const validMsg = parseAndValidateNavigationMessage(
       event,
       iframeRef.current?.contentWindow,
       window.location.origin
     );
     if (validMsg && validMsg.url) {
       setUrl(validMsg.url);
       navigate(validMsg.url);
     }
   };
   ```

### 4.3 Updated Gateway: `backend/gateway/HttpGateway.ts`
Hardened `clientOrigin` generation when injecting the parent origin into proxied HTML:
```typescript
const incomingOrigin = req.get('origin');
const reqHost = req.get('host') || '127.0.0.1:4000';
let clientOrigin = `${req.protocol}://${reqHost}`;

if (incomingOrigin) {
  try {
    const originUrl = new URL(incomingOrigin);
    if (
      originUrl.host === reqHost ||
      originUrl.hostname === 'localhost' ||
      originUrl.hostname === '127.0.0.1' ||
      originUrl.hostname === '::1'
    ) {
      clientOrigin = incomingOrigin;
    }
  } catch {}
}
```
Reflecting arbitrary foreign origins is strictly blocked.

---

## 5. Verification & Test Strategy

### 5.1 Dedicated Test Suite: `tests/fix/fix11_postmessage_security.test.ts`
The test suite covers 20 specific security test cases:
1. `safePostMessage`: strictly rejects wildcard `"*"` target origin.
2. `safePostMessage`: strictly rejects empty or whitespace target origin.
3. `safePostMessage`: strictly throws if target window is null or undefined.
4. `safePostMessage`: successfully calls `postMessage` with explicit target origin.
5. `isTrustedMessageOrigin`: correctly identifies trusted YouTube origins (`youtube.com`, `youtube-nocookie.com`) and rejects untrusted.
6. `validateMessageSource`: fails closed on null event, null window, or mismatched window.
7. `parseAndValidateNavigationMessage`: successfully validates legitimate NAVIGATE message.
8. `parseAndValidateNavigationMessage`: successfully parses JSON stringified payload.
9. `parseAndValidateNavigationMessage`: rejects message with mismatched origin.
10. `parseAndValidateNavigationMessage`: rejects message with mismatched source window.
11. `parseAndValidateNavigationMessage`: rejects message when expected window is null.
12. `parseAndValidateNavigationMessage`: rejects malformed or unexpected payload types.
13. `parseAndValidateNavigationMessage`: rejects dangerous URL protocols (`javascript:`, `data:`, `file:`, `blob:`, `vbscript:`, `ftp:`).
14. `parseAndValidateNavigationMessage`: rejects private, loopback, and internal network navigation targets (`localhost`, `127.0.0.1`, `127.0.0.2`, `::1`, `10.0.0.1`, `172.16.0.1`, `192.168.1.1`, `169.254.169.254`).
15. `parseAndValidateYouTubeErrorMessage`: validates legitimate YouTube player error event (e.g. 150).
16. `parseAndValidateYouTubeErrorMessage`: validates parsed object format payload with known error code (e.g. 101).
17. `parseAndValidateYouTubeErrorMessage`: rejects YouTube error message from untrusted origins.
18. `parseAndValidateYouTubeErrorMessage`: rejects YouTube error message from mismatched source window.
19. `parseAndValidateYouTubeErrorMessage`: rejects YouTube error message when expected window is null.
20. `parseAndValidateYouTubeErrorMessage`: rejects non-onError events or unknown error codes.

**Execution Result:**
```
âœ“ tests/fix/fix11_postmessage_security.test.ts (20 tests) 13ms
Test Files: 1 passed (1)
Tests: 20 passed (20)
```

---

## 6. Preservation of Previous Remediations (FIX-01 to FIX-10)

To ensure that FIX-11 introduced zero regressions into the existing security posture, the entire regression suite of previous fixes was executed concurrently:

| Fix ID | Target Finding | Test Suite | Tests | Result |
|---|---|---|---|---|
| **FIX-01** | SEC-01 & SEC-02: Desktop-Agent Bearer Token Auth | `tests/fix/fix01_taskmanager_auth.test.ts` | 2 | **PASSED** |
| **FIX-02** | SEC-06 & SEC-07: Passcode Protection & Hardcoded Fallback | `tests/fix/fix02_settings_security.test.ts` | 15 | **PASSED** |
| **FIX-03** | SEC-04: Electron IPC Desktop Security Gate Enforcement | `tests/fix/fix03_electron_ipc_security.test.ts` | 20 | **PASSED** |
| **FIX-04** | SEC-03: Filesystem Scope & Path Traversal Prevention | `tests/fix/fix04_filesystem_policy.test.ts` | 12 | **PASSED** |
| **FIX-05** | SEC-05: Web Proxy Security & CSP Isolation | `tests/fix/fix05_web_proxy_security.test.ts` | 14 | **PASSED** |
| **FIX-06** | SEC-08: Loopback Privilege Escalation & Auth Bypass | `tests/fix/fix06_loopback_auth_security.test.ts` | 14 | **PASSED** |
| **FIX-07** | SEC-09: Hardcoded User Approval Bypass in Coding Apply | `tests/fix/fix07_coding_approval_security.test.ts` | 13 | **PASSED** |
| **FIX-08** | SEC-10: Account Registration & Admin Abuse Defense | `tests/fix/fix08_account_auth_security.test.ts` | 19 | **PASSED** |
| **FIX-09** | SEC-11: Token Storage in localStorage Remediation | `tests/fix/fix09_token_storage_security.test.ts` | 13 | **PASSED** |
| **FIX-10** | SEC-12: Vulnerable npm Dependencies & Supply Chain | `npm audit` (clean 0 vulnerabilities) | N/A | **PASSED** |
| **FIX-11** | SEC-13: Wildcard postMessage Origin & Message Validation | `tests/fix/fix11_postmessage_security.test.ts` | 20 | **PASSED** |

**Consolidated Vitest Results:**
- **Test Files:** 10 passed out of 10
- **Total Tests:** 142 passed out of 142 (100%)
- **Duration:** 8.52s

**Python Security Regression Suite:**
- `python -m pytest tests/fix/test_fix01_desktop_security.py tests/fix/test_fix04_filesystem_security.py`
- **Result:** 19 passed out of 19

**Full App Build & TypeScript Check:**
- `npx tsc --noEmit`: 0 errors (clean)
- `npm run build`: Vite build + Esbuild server bundle succeeded with 0 errors
- `npm audit`: `found 0 vulnerabilities`

---

## 7. Residual Risk Assessment & Recommendations

1. **New Iframe / Window Integrations:**
   Any future frontend views embedding web views, external tools, or iframes must strictly import and use `safePostMessage` and validation functions from `frontend/lib/messageSecurity.ts`. Direct `window.addEventListener("message")` without `validateMessageSource` and origin checks should be barred by linting rules (`eslint-plugin-security`).
2. **Strict Content Security Policy (CSP):**
   In combination with FIX-05, the application's CSP enforces `frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com`, restricting the iframe origins that can be embedded in the first place.

---

## 8. Verification Checklist & Sign-off

- [x] Wildcard `"*"` target origin eliminated from all `postMessage` calls.
- [x] Incoming `message` event listeners enforce origin validation against trusted origin whitelists.
- [x] Sender source validation strictly enforced (`event.source === expectedWindow`).
- [x] Null/undefined expected window fails closed.
- [x] Schema and data structure validation implemented for incoming payloads.
- [x] SSRF, private network, and loopback navigation blocked.
- [x] Dangerous protocols (`javascript:`, `data:`, `file:`, `blob:`) blocked.
- [x] Injected proxy script parent origin validated against request host.
- [x] 20/20 FIX-11 tests pass.
- [x] 142/142 FIX-01 through FIX-11 tests pass with 0 regressions.
- [x] 19/19 Python security tests pass.
- [x] `npx tsc --noEmit` exits with code 0.
- [x] `npm run build` exits with code 0.
- [x] `npm audit` reports 0 vulnerabilities.
- [x] Scope boundary respected: Stopped after FIX-11, ready for user review.
