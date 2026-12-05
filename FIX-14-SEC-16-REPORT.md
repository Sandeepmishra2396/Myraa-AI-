# MYRAA SECURITY REMEDIATION REPORT — FIX-14 (SEC-16)

## 1. FINDING AND SEVERITY

- **Finding Identifier:** SEC-16
- **Title:** Missing LLM Tool Rate Limiting & Abuse Prevention
- **Severity:** High
- **CVSS Score:** 7.5 (CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:N/A:H)
- **Status:** Remediated & Verified

---

## 2. ROOT CAUSE

LLM-backed tool invocations and agent execution routes lacked centralized server-side rate limiting, burst limits, concurrency caps, and rapid-retry loop detection:
1. **Unbounded Tool Dispatch (`ToolOrchestrator.ts` & `GeminiSessionFactory.ts`):** Every Gemini Live function call was dispatched sequentially or concurrently without rate-limit quotas, concurrency ceilings, or identical-retry loop detection.
2. **Unbounded HTTP LLM/Tool Endpoints (`HttpGateway.ts`):** High-cost LLM and agent REST endpoints (`/api/coding/*`, `/api/planner/*`, `/api/research/*`, `/api/knowledge/research/*`, `/api/multimodal/*/analyze`, `/api/remote/workflow/execute`, `/api/remote/capability/execute`) did not enforce per-actor request or concurrency limits.
3. **Cross-Route Bypass Risk:** Without a shared actor-attributed rate limiter, callers could exhaust quotas or bypass limits by switching between alternate API routes or spawning concurrent operations.

---

## 3. FILES INSPECTED

- `backend/tools/ToolOrchestrator.ts`
- `backend/ai/GeminiSessionFactory.ts`
- `backend/gateway/HttpGateway.ts`
- `backend/security/SecurityPolicyEngine.ts`
- `backend/security/SecurityAuditLogger.ts`
- `backend/security/NetworkSecurityManager.ts`
- `backend/security/index.ts`
- `desktop_agent/main.py`

---

## 4. FILES MODIFIED / CREATED

- **Created:** `backend/security/LlmToolRateLimiter.ts` — Centralized sliding-window, burst, concurrency, and rapid-retry loop rate limiter.
- **Modified:** `backend/security/index.ts` — Exported `LlmToolRateLimiter.ts`.
- **Modified:** `backend/tools/ToolOrchestrator.ts` — Enforced `llmToolRateLimiter.acquire(...)` and `try/finally` lease release in `dispatch(...)`.
- **Modified:** `backend/gateway/HttpGateway.ts` — Added `requireLlmRateLimit` middleware and applied it to all 14 LLM-backed and tool-execution REST routes.
- **Created:** `tests/integration/fix14_llm_tool_rate_limit_security.test.ts` — Dedicated 11-test integration suite for SEC-16.
- **Created:** `FIX-14-SEC-16-REPORT.md` — Remediation report.

---

## 5. CONFIRMED EXPOSURE

Before FIX-14:
- An autonomous agent loop, prompt injection, or abusive client could trigger unlimited rapid or parallel invocations of expensive tools (`autonomousCoding`, `researchQuery`, `writeFile`, `browserNavigate`, `runShellCommand`, etc.) via Gemini Live tool calls or REST APIs.
- Calling alternate routes (`/api/coding/process`, `/api/planner/plan`, `/api/research/query`, `/api/remote/workflow/execute`) incurred unbounded LLM/compute cost and risked resource exhaustion (Denial of Service).

---

## 6. REMEDIATION IMPLEMENTED

1. **Centralized `LlmToolRateLimiter` (`backend/security/LlmToolRateLimiter.ts`):**
   - Tracks per-actor sliding windows, short-term burst spikes, per-actor & global concurrency slots, and identical-argument rapid-retry loops (`RAPID_RETRY_BLOCKED`).
   - Uses `acquire()` / `release()` lease semantics so concurrency slots are always freed even when operations fail or disconnect.
   - Bounds tracked actor maps (`maxTrackedActors: 5000`) with oldest-idle eviction to prevent memory exhaustion DoS against the rate limiter itself.
   - Emits `RATE_LIMIT_EXCEEDED` audit events to `securityAuditLogger.logEvent(...)`.
2. **`ToolOrchestrator` Enforcement (`backend/tools/ToolOrchestrator.ts`):**
   - Enforces rate and concurrency limits on every `dispatch()` call using server-validated `SecurityContext` (`identityId`, `deviceId`, or `ipAddress`).
   - Exempts critical safety/security tools (`triggerEmergencyStop`, `resetEmergencyStop`, `getEmergencyStopStatus`, `confirmCheckpoint`).
   - Returns structured `{ blocked: true, rateLimited: true, code, retryAfterSeconds }` tool responses when limits are exceeded.
3. **`HttpGateway` Enforcement (`backend/gateway/HttpGateway.ts`):**
   - Added `requireLlmRateLimit(operation, tier)` middleware deriving actor identity strictly from server-authenticated context (`req.authContext?.identityId`, `req.operatorSession?.identityId`, `req.remoteDevice?.id`, or client IP).
   - Applied across 14 LLM/tool endpoints:
     - `POST /api/coding/process` (`expensive`)
     - `POST /api/coding/apply` (`expensive`)
     - `POST /api/planner/plan` (`expensive`)
     - `POST /api/planner/plans/:id/execute` (`expensive`)
     - `POST /api/remote/workflow/execute` (`expensive`)
     - `POST /api/remote/capability/execute` (`standard`)
     - `POST /api/multimodal/code/analyze` (`expensive`)
     - `POST /api/multimodal/document/analyze` (`expensive`)
     - `POST /api/knowledge/research/web` (`expensive`)
     - `POST /api/knowledge/research/docs` (`expensive`)
     - `POST /api/research/query` (`expensive`)
     - `POST /api/research/compare` (`expensive`)
     - `POST /api/research/browser-context` (`expensive`)
     - `POST /api/research/epistemic-query` (`expensive`)
   - Returns HTTP `429 Too Many Requests` with `Retry-After` header and structured JSON `{ error, code, retryAfterSeconds }`.
   - Leaves essential security endpoints (`/api/auth/logout`, `/api/remote/logout`, `/api/remote/revoke`, `/api/remote/emergency-stop`, `/api/security/*`) unaffected.

---

## 7. RATE-LIMIT POLICY AND ENFORCEMENT ARCHITECTURE

| Policy Dimension | `expensive` Tier | `standard` Tier |
| :--- | :--- | :--- |
| **Sliding Window** | 25 requests / 60s per actor | 60 requests / 60s per actor |
| **Burst Guard** | 15 requests / 5s per actor | 25 requests / 5s per actor |
| **Per-Actor Concurrency** | 5 concurrent operations | 10 concurrent operations |
| **Global Concurrency** | 15 concurrent operations | 30 concurrent operations |
| **Rapid-Retry Loop Guard** | Max 8 identical `(actor, operation, argsHash)` calls per 10s | Max 8 identical `(actor, operation, argsHash)` calls per 10s |
| **Exempt Operations** | `triggerEmergencyStop`, `resetEmergencyStop`, `getEmergencyStopStatus`, `confirmCheckpoint`, auth logout/revocation |

- **Cross-Route Attribution:** All endpoints and `ToolOrchestrator` share the same `llmToolRateLimiter` singleton keyed by server-validated `actorKey`, preventing bypass via alternate API routes.

---

## 8. DEDICATED TESTS AND RESULTS

- **Test File:** `tests/integration/fix14_llm_tool_rate_limit_security.test.ts`
- **Result:** **11 / 11 Passed (100%)**
- **Verified Behaviors:**
  - Legitimate requests within quota succeed and decrement remaining allowance.
  - Sliding window limits reject excess requests and recover cleanly after window expiration.
  - Burst spike limits reject rapid bursts (`BURST_LIMIT_EXCEEDED`).
  - Identical-argument rapid retries trigger `RAPID_RETRY_BLOCKED`.
  - Per-identity isolation: exhausting Actor A's quota does not affect Actor B.
  - Per-actor and global concurrency caps block excess concurrent operations and release slots idempotently.
  - Bounded actor map eviction caps memory usage.
  - `ToolOrchestrator.dispatch` enforces limits while never blocking essential security operations (`triggerEmergencyStop`).
  - HTTP gateway returns `429` + `Retry-After` across `/api/coding/process`, `/api/planner/plan`, `/api/coding/apply`, `/api/research/query`, `/api/research/compare`, and `/api/remote/workflow/execute`, preventing cross-route bypass while keeping `/api/auth/logout` unaffected.

---

## 9. CONSOLIDATED REGRESSION RESULTS

- **Vitest Security Regression Suite (FIX-01 through FIX-14, 13 test files):**
  - **181 / 181 Passed (100%)** (`fix01`, `fix02`, `fix03`, `fix04`, `fix05`, `fix06`, `fix07`, `fix08`, `fix09`, `fix11`, `fix12`, `fix13`, `fix14`).
- **Python Security Regression Suite (3 test files):**
  - **22 / 22 Passed (100%)** (`test_fix01_desktop_security.py`, `test_fix04_filesystem_security.py`, `test_fix13_desktop_diagnostics.py`).

---

## 10. TYPESCRIPT / BUILD / AUDIT RESULTS

- **TypeScript (`npx tsc --noEmit`):** **Passed (0 Errors)**
- **Production Build (`npm run build`):** **Passed** (`vite build` + `esbuild` -> `dist/server.cjs` 6.2MB)
- **Dependency Audit (`npm audit`):** **0 Vulnerabilities**

---

## 11. REMAINING RISKS AND LIMITATIONS

- **In-Memory State Across Restarts:** Consistent with Myraa's single-node architecture and SEC-14 in-memory session lifecycle, rate-limit counters and active leases are stored in-memory and reset if the Node.js backend process is restarted.
- **Per-Tool Cost Variance:** Tools are grouped into `expensive` and `standard` tiers rather than token-weighted billing quotas.

---

## 12. MANUAL VERIFICATION REQUIREMENTS

- During interactive desktop/mobile operation, verify that normal multi-step coding, planning, and voice tool workflows operate smoothly under the default 25/min (`expensive`) and 60/min (`standard`) limits without false-positive throttling.
- Verify that triggering an intentional rapid loop in the UI surfaces a clean, user-friendly rate-limit notice (`429` / `rateLimited: true`) and recovers after the cooldown window.
