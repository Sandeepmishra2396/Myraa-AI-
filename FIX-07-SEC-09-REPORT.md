# MYRAA SECURITY REMEDIATION REPORT — FIX-07 (SEC-09)
**Target Finding:** SEC-09 — Hardcoded User Approval Bypass in `/api/coding/apply`  
**Date:** November 27, 2026  
**Auditor / Engineer:** Antigravity / Senior Application Security Engineer  
**Status:** COMPLETE & VERIFIED (Pass)  

---

## 1. Executive Summary

During the initial Strix application security audit of Myraa, vulnerability **SEC-09** was identified as a critical authorization flaw: the `/api/coding/apply` HTTP endpoint unconditionally hardcoded `userApprovalGranted: true` when delegating code application requests to the `AutonomousCodingEngineer`. Furthermore, the endpoint completely lacked authentication middleware, permitting any caller (local or remote) knowing or guessing a `changeSetId` to apply filesystem modifications without genuine user authorization or cryptographic validation.

In this remediation (**FIX-07**), the hardcoded bypass has been completely eliminated. A cryptographic, task-, changeset-, patch-hash-, and expiration-bound approval token mechanism has been implemented across the coding pipeline. Every state-changing code modification now requires a valid, high-entropy, single-use approval token. Replay attacks, patch tampering, expired tokens, forged tokens, and unverified boolean approval flags are strictly rejected under a fail-closed model. Furthermore, all `/api/coding/*` endpoints now enforce `requireAuthenticatedClient` Bearer authentication, preserving the zero-trust boundaries established in FIX-06.

---

## 2. Root Cause Analysis

### Vulnerability Mechanics
Prior to this remediation, `backend/gateway/HttpGateway.ts` exposed the following implementation:

```typescript
// VULNERABLE CODE (Lines 7064–7077 before FIX-07):
app.post("/api/coding/apply", async (req, res) => {
  try {
    const { changeSetId } = req.body || {};
    const { autonomousCodingEngineer } = await import("../coding/index.ts");
    const result = await autonomousCodingEngineer.processRequest({
      goal: "Apply approved changes",
      userApprovalGranted: true,  // <-- CRITICAL VULNERABILITY: UNCONDITIONAL HARDCODED BYPASS!
      changeSetId,
    });
    res.status(200).json({ ok: true, result });
  } catch (err: any) {
    res.status(500).json({ error: sanitizeError(err?.message || "Apply changes failed") });
  }
});
```

### Key Security Defects Identified:
1. **Unconditional Hardcoded Approval:** The endpoint unconditionally injected `userApprovalGranted: true`, bypassing user interaction entirely.
2. **Missing Authentication Middleware:** Any caller could hit `/api/coding/apply` without a Bearer operator token or session authentication.
3. **Boolean-Only Trust in Coding Pipeline:** `AutonomousCodingEngineer.processRequest` evaluated `if (request.userApprovalGranted) return this._executeApprovedModification(...)` based on a plain boolean flag.
4. **Lack of Cryptographic Binding & Single-Use Enforcement:** `ChangeSetManager.approveChangeSet` set `cs.executionStatus = "APPROVED"` without verifying a cryptographic token, without checking token expiration, and without verifying patch integrity against tampering.

---

## 3. Architecture & Remediation Implementation

### 3.1 Cryptographic Approval Token Generation & Single-Use Consumption (`ChangeSetManager.ts`)
- **High-Entropy Token Issuance:** When `changeSetManager.createChangeSet(...)` is called, it generates a 32-byte cryptographic random token (`cs_tok_<64 hex chars>`).
- **Cryptographic Patch Binding:** Computes a SHA-256 hash of the proposed unified diff patch (`cs.patchHash`) and associates it with the ChangeSet.
- **TTL Expiration:** Configures `tokenExpiresAt` set to 10 minutes from creation.
- **Single-Use Burning (Replay Prevention):** Once a token is verified and consumed, `cs.tokenConsumed = true` and `cs.tokenConsumedAt = Date.now()`. Re-submitting the same token is rejected with `TOKEN_ALREADY_CONSUMED` / `ALREADY_EXECUTED`.
- **Timing-Safe Comparison:** Compares candidate tokens against `cs.approvalToken` using Node.js `crypto.timingSafeEqual` with buffer length validation.
- **Tampering Detection:** Before consumption, `verifyAndConsumeApprovalToken` re-computes the SHA-256 hash of the current patch. If the patch was altered in memory after token issuance, it fails closed with `PATCH_INTEGRITY_COMPROMISED` and invalidates the ChangeSet.
- **Approval Invalidation:** When `invalidateApproval` is called, `cs.approvalToken` is cleared and `cs.tokenConsumed = true`, preventing any subsequent execution.

### 3.2 Strict Authorization in `AutonomousCodingEngineer.ts`
- **Rejection of Unverified Booleans:** If a request attempts execution (`userApprovalGranted: true` or `changeSetId`) without an `approvalToken`, it fails closed:
  ```typescript
  return {
    taskId,
    status: "BLOCKED",
    blockReason: "APPROVAL_TOKEN_REQUIRED: State-changing code modifications require a valid cryptographic approval token.",
    requiresUserApproval: true,
    finalAnswer: "Execution blocked: State-changing code modifications require a valid cryptographic approval token. Unverified boolean flags alone cannot authorize execution.",
  };
  ```
- **Conversational Confirmation Binding:** When the user replies conversationally (e.g., `"haan"`, `"kar do"`, `"proceed"`), the engineer only permits execution if `this._pendingPlan` is actively pending in memory, matches `latestChangeSet.changeSetId`, and is unexpired. It binds the request to `this._pendingPlan.approvalToken`, ensuring that conversational confirmations also burn the cryptographic token atomically.
- **Token Verification Pre-Execution:** Before invoking `ExecutorAgent`, `_executeApprovedModification` invokes `changeSetManager.verifyAndConsumeApprovalToken(changeSetId, request.approvalToken, changeSet.patch)`. If invalid, expired, tampered, or replayed, execution is immediately halted.

### 3.3 Secured HTTP Gateway (`HttpGateway.ts`)
- **Bearer Authentication Enforced:** Added `requireAuthenticatedClient` to `POST /api/coding/apply`, `POST /api/coding/process`, `GET /api/coding/changeset`, and `POST /api/coding/reset`.
- **Parameter Validation & Bypass Removal:** `POST /api/coding/apply` requires both `changeSetId` and `approvalToken` strings (HTTP 400 if missing). `userApprovalGranted: true` is no longer unconditionally injected.
- **External Boolean Stripping:** `POST /api/coding/process` explicitly strips unverified `userApprovalGranted` from the request body unless accompanied by a valid `approvalToken`.
- **Accurate Error Mapping:** Returns HTTP 401 for unauthenticated calls, HTTP 400 for missing parameters, HTTP 403 for token validation/expiration/replay failures, and HTTP 400 for scope/protected-path violations.

---

## 4. Files Modified

| File | Changes |
| :--- | :--- |
| `backend/coding/CodingEngineerTypes.ts` | Added `approvalToken`, `tokenExpiresAt`, `tokenConsumed`, `tokenConsumedAt`, and `patchHash` to `ChangeSet`; added `approvalToken` and `tokenExpiresAt` to `CodingExecutionPlan`; added `approvalToken` to `CodingEngineerRequest`. |
| `backend/coding/ChangeSetManager.ts` | Implemented 32-byte cryptographic token generation, SHA-256 patch hashing, 10-minute TTL, timing-safe token verification, single-use atomic consumption, patch tampering detection, and token burning on invalidation. |
| `backend/coding/AutonomousCodingEngineer.ts` | Removed acceptance of standalone boolean approvals; bound conversational confirmations to active pending plan tokens; enforced `verifyAndConsumeApprovalToken` before execution; populated tokens in `executionPlan`. |
| `backend/gateway/HttpGateway.ts` | Removed hardcoded `userApprovalGranted: true` from `/api/coding/apply`; enforced `requireAuthenticatedClient` across all `/api/coding/*` routes; required `approvalToken` parameter; sanitized `userApprovalGranted` in `/api/coding/process`. |
| `tests/integration/phase23_autonomous_coding_engineer.test.ts` | Updated REST endpoint test section to supply authenticated operator Bearer tokens in compliance with `requireAuthenticatedClient`. |
| `tests/integration/fix07_coding_approval_security.test.ts` | Authoring 13 comprehensive security tests validating unauthenticated rejection, missing parameter checks, forged tokens, cross-changeset attacks, replay prevention, token expiry, tampering detection, and protected path safety. |

---

## 5. Verification & Test Evidence

### 5.1 FIX-07 Security Test Suite (`tests/integration/fix07_coding_approval_security.test.ts`)
```
 RUN  v5.0.1 D:/SORA AI/Sora AI

 ✓ tests/integration/fix07_coding_approval_security.test.ts (13 tests) 367ms
   ✓ 1. Unauthenticated request to /api/coding/apply is rejected with 401
   ✓ 2. Request to /api/coding/apply without approvalToken is rejected with 400
   ✓ 3. Request to /api/coding/apply without changeSetId is rejected with 400
   ✓ 4. Passing userApprovalGranted: true without approvalToken over HTTP is rejected with 400
   ✓ 5. In /api/coding/process, passing userApprovalGranted: true without token is stripped and does not execute
   ✓ 6. Request to /api/coding/apply with forged or invalid approvalToken is rejected with 403
   ✓ 7. Approval token for ChangeSet A cannot authorize ChangeSet B
   ✓ 8. Reusing an already-consumed approvalToken is rejected (replay attack prevention)
   ✓ 9. Expired approvalToken is rejected with 403
   ✓ 10. Patch alteration after token issuance triggers integrity failure and invalidates approval
   ✓ 11. Invalidation via invalidateApproval burns token and blocks execution
   ✓ 12. Legitimate workflow: plan -> token issued -> POST /api/coding/apply succeeds and verifies
   ✓ 13. Protected path enforcement remains strict even with valid cryptographic approval token
```
**Result:** 13/13 passed (100%).

### 5.2 Full Remediation Test Suite (FIX-01 through FIX-07 + Phase 23)
```
 Test Files  8 passed (8)
      Tests  124 passed (124)
   Duration  12.31s
```
- `tests/integration/fix01_taskmanager_auth.test.ts` (2 tests passed)
- `tests/integration/fix02_settings_security.test.ts` (15 tests passed)
- `tests/integration/fix03_electron_ipc_security.test.ts` (20 tests passed)
- `tests/integration/fix04_filesystem_policy.test.ts` (12 tests passed)
- `tests/integration/fix05_web_proxy_security.test.ts` (14 tests passed)
- `tests/integration/fix06_loopback_auth_security.test.ts` (14 tests passed)
- `tests/integration/fix07_coding_approval_security.test.ts` (13 tests passed)
- `tests/integration/phase23_autonomous_coding_engineer.test.ts` (34 tests passed)

### 5.3 Python Desktop Agent Security Suite (`pytest`)
```
====================== 23 passed in 5.18s ======================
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
- **Scope Discipline:** Only components directly participating in coding approval and change application were modified.

---

## 7. Status & Next Steps

**FIX-07 (SEC-09) is fully implemented, verified, and closed.**

Per sequential audit remediation instructions, no work on **FIX-08** will begin until explicit user review and authorization is received.
