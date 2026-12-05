# MYRAA SECURITY REMEDIATION REPORT — FIX-08 (SEC-10)
**Target Finding:** SEC-10 — Unauthenticated Account/Authentication Endpoint Mutation, Registration or Administrative Privilege Abuse  
**Date:** November 27, 2026  
**Auditor / Engineer:** Antigravity / Senior Application Security Engineer  
**Status:** COMPLETE & VERIFIED (Pass)  

---

## 1. Executive Summary

During the initial Strix application security audit of Myraa, vulnerability **SEC-10** was identified as a critical authorization and account-management vulnerability: multiple authentication, session creation, account registration, and device management endpoints permitted unauthenticated or unauthorized callers to create accounts, mutate account states, escalate roles to administrator, and revoke sessions/devices without proper ownership verification.

Specifically, `/api/ux/account/auth` lacked authentication middleware and unconditionally registered accounts and cross-device sessions with `role: "admin"`. Additionally, `POST /api/security/session` permitted unauthenticated callers to acquire administrator tokens when the desktop gate was unconfigured (first-run race condition) or when the desktop gate happened to be in an unlocked state without requiring the passcode. Finally, `POST /api/security/revoke` permitted unauthenticated callers to revoke arbitrary sessions and devices.

In this remediation (**FIX-08**), all identity, registration, session creation, and account mutation paths have been hardened with strict backend-enforced authorization, account ownership validation, first-run atomic owner initialization, and privilege escalation prevention. Unauthenticated administrative enrollment is strictly blocked, and client-provided roles are clamped under a fail-closed model.

---

## 2. Root Cause Analysis

### Vulnerable Endpoints & Mechanisms

1. **`POST /api/ux/account/auth` (Unauthenticated Administrative Account Registration & Device Hijacking):**
   - **Flaw:** The endpoint completely lacked authentication middleware and had hardcoded `role: "admin"` assignments for accounts and mobile/desktop UX devices.
   - **Exploit Vector:** Any remote or loopback caller could post `{ action: "login", accountId: "attacker", displayName: "Attacker" }` to register an admin account, overwrite device memory, or call `{ action: "revoke_device" }` / `{ action: "mark_lost" }` to knock legitimate owner devices offline without credentials.

2. **`POST /api/security/session` (Ambient Unlock State Bypass & First-Run Race Takeover):**
   - **Flaw 1 (Ambient Unlock Bypass):** When `desktopSecurityGate.isConfigured()` was true, the route evaluated `passcode ? verifyPasscode(passcode).success : desktopSecurityGate.isUnlocked()`. If the user had unlocked the desktop interface previously, any unauthenticated caller (local or network) could request `role: "admin"` without supplying the passcode.
   - **Flaw 2 (First-Run Takeover):** When `desktopSecurityGate.isConfigured()` was false (prior to initial passcode setup), the gate check was skipped entirely, allowing an attacker to request `role: "admin"` and obtain an admin session token during first-run initialization.

3. **`POST /api/security/revoke` (Unauthenticated Session & Device Revocation):**
   - **Flaw:** The route accepted `{ sessionId }` or `{ deviceId }` without authentication middleware or ownership checks, enabling arbitrary denial-of-service across active operator sessions.

4. **`SharedAccountMemoryManager.registerAccount` (Default Admin Role & In-Memory Role Escalation):**
   - **Flaw:** Default role was set to `"admin"` when registering new accounts, and re-registering an existing account allowed unconditional mutation of `existing.record.role` without actor authorization checks.

5. **`POST /api/ux/handoff` (Automatic Administrative Account Provisioning):**
   - **Flaw:** Auto-provisioned missing accounts with hardcoded `role: "admin"`.

---

## 3. Security Architecture Changes

### 3.1 Strict First-Run & Admin Session Enforcement (`HttpGateway.ts`)
- **Removal of Ambient Unlock Bypass:** In `POST /api/security/session`, ambient gate unlock state (`desktopSecurityGate.isUnlocked()`) is no longer accepted as authorization to issue new admin session tokens. Any caller requesting `role: "admin"` must explicitly supply a valid passcode.
- **Atomic First-Run Owner Setup:** When `desktopSecurityGate.isConfigured()` is false, `role: "admin"` cannot be acquired without setting the initial passcode atomically via `desktopSecurityGate.setPasscode(passcode)`. Calling `{ role: "admin" }` without a passcode is rejected with HTTP 401.
- **Race Condition Prevention:** The moment the initial owner sets the passcode, `isConfigured()` transitions to `true`. All subsequent session requests must verify against the configured passcode.

### 3.2 Authenticated Account Management & Ownership Validation (`/api/ux/account/auth`)
- **Authentication Extraction:** Extracts and validates Bearer operator tokens (`myraa_at_...`).
- **Account Takeover Defense:** If an account already exists in `SharedAccountMemoryManager`, an unauthenticated caller is strictly blocked (HTTP 403 `ACCOUNT_EXISTS_AUTH_REQUIRED`).
- **Cross-Account Isolation:** Authenticated non-admin callers can only access or mutate their own account (`callerIdentityId === accountId`). Any attempt to mutate another user's account returns HTTP 403 `FORBIDDEN`.
- **Privilege Escalation Prevention:** New unauthenticated accounts default to `role: "standard"`. An account only receives `admin` if created by an authenticated admin operator or with valid desktop passcode verification.
- **Device Management Protection:** Actions `revoke_device`, `mark_lost`, `set_online`, and `logout` strictly require authentication (HTTP 401 if unauthenticated) and enforce ownership/admin validation (HTTP 403 if non-owner).

### 3.3 Authenticated & Scoped Revocation (`/api/security/revoke`)
- Protected with `requireAuthenticatedClient`.
- Admin operators can revoke any session or device.
- Standard operators can only revoke their own session (`sessionId === callerSessionId`) or their own device (`deviceId === callerDeviceId`). Attempts to revoke other sessions/devices are rejected with HTTP 403 `FORBIDDEN`.

### 3.4 In-Process Shared Account Governance (`SharedAccountMemoryManager.ts`)
- Default role for new accounts changed from `"admin"` to `"standard"`.
- Added `actorRole` and `actorIdentityId` parameters to `registerAccount` and `registerAccountDevice`.
- Standard operators attempting to escalate account roles throw `UNAUTHORIZED_ROLE_ESCALATION`.
- Standard operators attempting to mutate another account throw `FORBIDDEN_ACCOUNT_MUTATION`.
- Device roles for non-admin accounts are clamped to `"standard"`.

---

## 4. Files Modified

| File | Changes |
| :--- | :--- |
| `backend/device/SharedAccountMemoryManager.ts` | Changed default role to `"standard"`; added `actorRole` and `actorIdentityId` governance; blocked unauthorized role escalation (`UNAUTHORIZED_ROLE_ESCALATION`) and cross-account mutations (`FORBIDDEN_ACCOUNT_MUTATION`); clamped device roles to account roles. |
| `backend/gateway/HttpGateway.ts` | Secured `POST /api/security/session` against ambient unlock bypass and first-run race conditions; protected `POST /api/security/revoke` with `requireAuthenticatedClient` and ownership validation; hardened `POST /api/ux/account/auth` against unauthenticated takeovers, unauthorized device mutations, and privilege escalation; demoted `POST /api/ux/handoff` auto-provisioning to `"standard"`. |
| `tests/integration/fix08_account_auth_security.test.ts` | Authored 19 comprehensive security tests covering admin enrollment, ambient unlock immunity, first-run atomic setup, session revocation ownership, account takeover protection, privilege escalation prevention, in-process invariants, and header spoofing immunity. |

---

## 5. Verification & Test Evidence

### 5.1 FIX-08 Security Test Suite (`tests/integration/fix08_account_auth_security.test.ts`)
```
 RUN  v5.0.1 D:/SORA AI/Sora AI

 ✓ tests/integration/fix08_account_auth_security.test.ts (19 tests) 1864ms
   ✓ 1. Admin Enrollment & Privilege Escalation Defenses (6)
     ✓ 1.1 Reject admin session creation without passcode when gate is configured
     ✓ 1.2 Reject admin session creation with incorrect passcode
     ✓ 1.3 Ambient gate unlock state does NOT bypass passcode requirement for new admin session
     ✓ 1.4 First-run setup: reject admin session creation without setting passcode
     ✓ 1.5 First-run setup: atomic owner enrollment succeeds with initial passcode
     ✓ 1.6 Standard user session creation does not require passcode
   ✓ 2. Session & Device Revocation Security (4)
     ✓ 2.1 Unauthenticated session revocation is rejected with 401
     ✓ 2.2 Standard operator cannot revoke another user's session (rejected with 403)
     ✓ 2.3 Standard operator can revoke their own session
     ✓ 2.4 Admin operator can revoke any session or device
   ✓ 3. UX Account Registration & Mutation Protection (5)
     ✓ 3.1 Unauthenticated caller cannot take over an existing account (rejected with 403)
     ✓ 3.2 Authenticated standard user cannot mutate another user's account (rejected with 403)
     ✓ 3.3 Unauthenticated new account creation defaults to 'standard' role (never admin)
     ✓ 3.4 Unauthenticated callers cannot revoke devices or mark them lost (rejected with 401)
     ✓ 3.5 Authenticated admin operator can manage account and devices
   ✓ 4. SharedAccountMemoryManager In-Process Invariants (3)
     ✓ 4.1 Rejects unauthorized role escalation from standard operator
     ✓ 4.2 Rejects mutation of another account by standard operator
     ✓ 4.3 Clamps device role to account role for non-admin callers
   ✓ 5. Header Spoofing & Loopback Immunity (1)
     ✓ 5.1 Forged headers (X-Forwarded-For, Host, Origin) cannot bypass admin session requirements
```
**Result:** 19/19 passed (100%).

### 5.2 Full Remediation Test Suite (FIX-01 through FIX-08 + Phase 23)
```
 Test Files  9 passed (9)
      Tests  143 passed (143)
   Duration  11.38s
```
- `tests/integration/fix01_taskmanager_auth.test.ts` (2 tests passed)
- `tests/integration/fix02_settings_security.test.ts` (15 tests passed)
- `tests/integration/fix03_electron_ipc_security.test.ts` (20 tests passed)
- `tests/integration/fix04_filesystem_policy.test.ts` (12 tests passed)
- `tests/integration/fix05_web_proxy_security.test.ts` (14 tests passed)
- `tests/integration/fix06_loopback_auth_security.test.ts` (14 tests passed)
- `tests/integration/fix07_coding_approval_security.test.ts` (13 tests passed)
- `tests/integration/fix08_account_auth_security.test.ts` (19 tests passed)
- `tests/integration/phase23_autonomous_coding_engineer.test.ts` (34 tests passed)

### 5.3 Python Desktop Agent Test Suite (`pytest`)
```
====================== 23 passed, 1097 warnings in 4.59s ======================
tests\python\test_desktop_agent_app_resolution.py ..                     [  8%]
tests\test_desktop_agent_app_resolution.py ..                            [ 17%]
tests\test_fix01_desktop_security.py ..........                          [ 60%]
tests\test_fix04_filesystem_security.py .........                        [100%]
```
**Result:** 23/23 passed (100%).

### 5.4 TypeScript Typecheck (`npx tsc --noEmit`)
```
Command exited with code 0 (0 errors).
```

---

## 6. Regression Assessment & Safeguards

- **FIX-01 Preservation:** Python desktop agent Bearer authentication, allowed-tool whitelist, and restricted shell execution remain active and verified.
- **FIX-02 Preservation:** Settings passcode redaction and fail-closed passcode validation remain active.
- **FIX-03 Preservation:** Privileged Electron IPC gate wrapper remains active and rejects unauthenticated/locked requests.
- **FIX-04 Preservation:** Strict safe roots and path normalization in `PermissionManager` and Python `tools_files.py` remain active.
- **FIX-05 Preservation:** Web proxy CSP preservation, sandbox headers, anti-framing, and `postMessage` origin targeting remain active.
- **FIX-06 Preservation:** Loopback zero-trust authentication, removal of auto-admin privilege synthesis, and protected session creation remain active.
- **FIX-07 Preservation:** Single-use cryptographic approval tokens, patch tampering detection, and authenticated coding apply endpoints remain active.
- **First-Run Setup Preservation:** Legitimate initial owner onboarding functions smoothly via atomic first-run passcode initialization.
- **Scope Discipline:** Only components directly participating in identity, registration, account mutation, and session authorization were modified.

---

## 7. Status & Next Steps

**FIX-08 (SEC-10) is fully implemented, verified, and closed.**

Per sequential audit remediation instructions, no work on **FIX-09** will begin until explicit user review and authorization is received.
