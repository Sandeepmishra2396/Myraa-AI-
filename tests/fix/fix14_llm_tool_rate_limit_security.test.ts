import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { llmToolRateLimiter } from "../../backend/security/LlmToolRateLimiter.ts";
import { ToolOrchestrator } from "../../backend/tools/ToolOrchestrator.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";

describe("FIX-14 (SEC-16) — LLM Tool Rate Limiting & Abuse Prevention Suite", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    identityAuthManager.resetForTesting();
    llmToolRateLimiter.resetForTesting();
    emergencyStopCoordinator.reset("test_setup");

    const app = createHttpApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as any;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    llmToolRateLimiter.resetForTesting();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe("1. Core Rate Limiter Policy, Attribution & Recovery", () => {
    it("allows legitimate requests within configured limits and tracks remaining quota", () => {
      llmToolRateLimiter.configureForTesting({
        standardMaxPerWindow: 5,
        standardMaxBurst: 5,
        rapidRetryMaxIdentical: 10,
      });

      const r1 = llmToolRateLimiter.acquire({
        actorKey: "user_alpha",
        operation: "saveCustomMemory",
        args: { id: 1 },
      });
      expect(r1.allowed).toBe(true);
      expect(r1.remaining).toBe(4);
      llmToolRateLimiter.release(r1.lease);

      const r2 = llmToolRateLimiter.acquire({
        actorKey: "user_alpha",
        operation: "saveCustomMemory",
        args: { id: 2 },
      });
      expect(r2.allowed).toBe(true);
      expect(r2.remaining).toBe(3);
      llmToolRateLimiter.release(r2.lease);
    });

    it("enforces sliding window rate limits and recovers after window expires", () => {
      llmToolRateLimiter.configureForTesting({
        expensiveWindowMs: 10_000,
        expensiveMaxPerWindow: 3,
        expensiveBurstWindowMs: 10_000,
        expensiveMaxBurst: 10,
        rapidRetryMaxIdentical: 10,
      });

      const baseTime = 1_000_000;
      for (let i = 0; i < 3; i++) {
        const res = llmToolRateLimiter.acquire(
          { actorKey: "user_window", operation: "researchQuery", args: { q: i } },
          baseTime + i * 100,
        );
        expect(res.allowed).toBe(true);
        llmToolRateLimiter.release(res.lease);
      }

      // 4th request within window must be rejected
      const blocked = llmToolRateLimiter.acquire(
        { actorKey: "user_window", operation: "researchQuery", args: { q: 4 } },
        baseTime + 500,
      );
      expect(blocked.allowed).toBe(false);
      expect(blocked.code).toBe("RATE_LIMIT_EXCEEDED");
      expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

      // After window expires (baseTime + 10_500), legitimate user recovers
      const recovered = llmToolRateLimiter.acquire(
        { actorKey: "user_window", operation: "researchQuery", args: { q: 5 } },
        baseTime + 10_500,
      );
      expect(recovered.allowed).toBe(true);
      llmToolRateLimiter.release(recovered.lease);
    });

    it("enforces burst rate limits on rapid spikes", () => {
      llmToolRateLimiter.configureForTesting({
        standardWindowMs: 60_000,
        standardMaxPerWindow: 50,
        standardBurstWindowMs: 5_000,
        standardMaxBurst: 3,
        rapidRetryMaxIdentical: 20,
      });

      const baseTime = 2_000_000;
      for (let i = 0; i < 3; i++) {
        const res = llmToolRateLimiter.acquire(
          { actorKey: "user_burst", operation: "listFiles", args: { p: i } },
          baseTime + i * 10,
        );
        expect(res.allowed).toBe(true);
        llmToolRateLimiter.release(res.lease);
      }

      const burstBlocked = llmToolRateLimiter.acquire(
        { actorKey: "user_burst", operation: "listFiles", args: { p: 99 } },
        baseTime + 100,
      );
      expect(burstBlocked.allowed).toBe(false);
      expect(burstBlocked.code).toBe("BURST_LIMIT_EXCEEDED");
    });

    it("detects and blocks abusive rapid-retry identical loops", () => {
      llmToolRateLimiter.configureForTesting({
        expensiveWindowMs: 60_000,
        expensiveMaxPerWindow: 50,
        expensiveBurstWindowMs: 5_000,
        expensiveMaxBurst: 50,
        rapidRetryWindowMs: 10_000,
        rapidRetryMaxIdentical: 3,
      });

      const baseTime = 3_000_000;
      for (let i = 0; i < 3; i++) {
        const res = llmToolRateLimiter.acquire(
          { actorKey: "user_loop", operation: "writeFile", args: { path: "a.ts", content: "x" } },
          baseTime + i * 50,
        );
        expect(res.allowed).toBe(true);
        llmToolRateLimiter.release(res.lease);
      }

      // 4th identical retry within 10s must trigger RAPID_RETRY_BLOCKED
      const loopBlocked = llmToolRateLimiter.acquire(
        { actorKey: "user_loop", operation: "writeFile", args: { path: "a.ts", content: "x" } },
        baseTime + 200,
      );
      expect(loopBlocked.allowed).toBe(false);
      expect(loopBlocked.code).toBe("RAPID_RETRY_BLOCKED");
    });

    it("isolates limits across distinct authenticated identities", () => {
      llmToolRateLimiter.configureForTesting({
        expensiveMaxPerWindow: 2,
        expensiveMaxBurst: 2,
      });

      const a1 = llmToolRateLimiter.acquire({ actorKey: "identity_A", operation: "autonomousCoding", args: { id: 1 } });
      const a2 = llmToolRateLimiter.acquire({ actorKey: "identity_A", operation: "autonomousCoding", args: { id: 2 } });
      expect(a1.allowed).toBe(true);
      expect(a2.allowed).toBe(true);
      llmToolRateLimiter.release(a1.lease);
      llmToolRateLimiter.release(a2.lease);

      const a3 = llmToolRateLimiter.acquire({ actorKey: "identity_A", operation: "autonomousCoding", args: { id: 3 } });
      expect(a3.allowed).toBe(false);

      // Distinct identity B is completely unaffected
      const b1 = llmToolRateLimiter.acquire({ actorKey: "identity_B", operation: "autonomousCoding", args: { id: 1 } });
      expect(b1.allowed).toBe(true);
      llmToolRateLimiter.release(b1.lease);
    });
  });

  describe("2. Concurrency Control & Memory Bound Safety", () => {
    it("enforces per-actor and global concurrency caps and frees slots on release", () => {
      llmToolRateLimiter.configureForTesting({
        expensiveMaxPerWindow: 50,
        expensiveMaxBurst: 50,
        expensiveMaxConcurrentPerActor: 2,
        expensiveMaxConcurrentGlobal: 3,
      });

      // Actor A acquires 2 concurrent slots
      const a1 = llmToolRateLimiter.acquire({ actorKey: "conc_A", operation: "researchQuery", args: { i: 1 } });
      const a2 = llmToolRateLimiter.acquire({ actorKey: "conc_A", operation: "researchQuery", args: { i: 2 } });
      expect(a1.allowed).toBe(true);
      expect(a2.allowed).toBe(true);

      // 3rd concurrent slot for Actor A blocked
      const a3 = llmToolRateLimiter.acquire({ actorKey: "conc_A", operation: "researchQuery", args: { i: 3 } });
      expect(a3.allowed).toBe(false);
      expect(a3.code).toBe("CONCURRENCY_LIMIT_EXCEEDED");

      // Actor B acquires 3rd global slot
      const b1 = llmToolRateLimiter.acquire({ actorKey: "conc_B", operation: "researchQuery", args: { i: 1 } });
      expect(b1.allowed).toBe(true);

      // Actor C hits global concurrency cap (3)
      const c1 = llmToolRateLimiter.acquire({ actorKey: "conc_C", operation: "researchQuery", args: { i: 1 } });
      expect(c1.allowed).toBe(false);
      expect(c1.code).toBe("CONCURRENCY_LIMIT_EXCEEDED");

      // Release Actor A's first lease -> Actor A and Global free up
      llmToolRateLimiter.release(a1.lease);
      // Idempotent double release should not underflow
      llmToolRateLimiter.release(a1.lease);

      const a4 = llmToolRateLimiter.acquire({ actorKey: "conc_A", operation: "researchQuery", args: { i: 4 } });
      expect(a4.allowed).toBe(true);

      llmToolRateLimiter.release(a2.lease);
      llmToolRateLimiter.release(a4.lease);
      llmToolRateLimiter.release(b1.lease);
      expect(llmToolRateLimiter.getStats().activeLeases).toBe(0);
    });

    it("bounds tracked actors map size to prevent memory exhaustion DoS", () => {
      llmToolRateLimiter.configureForTesting({
        maxTrackedActors: 5,
      });

      for (let i = 0; i < 12; i++) {
        const res = llmToolRateLimiter.acquire({
          actorKey: `ephemeral_actor_${i}`,
          operation: "getWeather",
          args: { i },
        });
        expect(res.allowed).toBe(true);
        llmToolRateLimiter.release(res.lease);
      }

      expect(llmToolRateLimiter.getStats().trackedActors).toBeLessThanOrEqual(5);
    });
  });

  describe("3. ToolOrchestrator Dispatch Enforcement & Exempt Security Operations", () => {
    it("blocks excessive tool dispatches in ToolOrchestrator and returns rateLimited payload", async () => {
      llmToolRateLimiter.configureForTesting({
        standardWindowMs: 60_000,
        standardMaxPerWindow: 2,
        standardMaxBurst: 2,
      });

      const orchestrator = new ToolOrchestrator();
      const responses: any[] = [];
      const mockSession = {
        sendToolResponse: (payload: any) => {
          responses.push(payload);
        },
      } as any;
      const sendToClient = () => {};
      const secCtx = {
        identityId: "op_tool_test",
        role: "standard" as const,
        sessionId: "sess_tool_test",
        deviceId: "dev_tool_test",
        ipAddress: "127.0.0.1",
        isLocal: true,
      };

      // Dispatch 3 times with missing/non-critical tool -> 3rd must be rate limited
      for (let i = 0; i < 3; i++) {
        await orchestrator.dispatch(
          { name: "openApplication", args: { name: `app_${i}` }, id: `call_${i}` },
          mockSession,
          sendToClient,
          "dummy_key",
          secCtx,
        );
      }

      expect(responses.length).toBe(3);
      const thirdOut = responses[2].functionResponses[0].response.output;
      expect(thirdOut.blocked).toBe(true);
      expect(thirdOut.rateLimited).toBe(true);
      expect(thirdOut.code).toBe("BURST_LIMIT_EXCEEDED");
      expect(llmToolRateLimiter.getStats().activeLeases).toBe(0);
    });

    it("never blocks essential security operations (triggerEmergencyStop, confirmCheckpoint)", async () => {
      llmToolRateLimiter.configureForTesting({
        standardMaxPerWindow: 1,
        standardMaxBurst: 1,
      });

      const orchestrator = new ToolOrchestrator();
      const responses: any[] = [];
      const mockSession = {
        sendToolResponse: (payload: any) => {
          responses.push(payload);
        },
      } as any;
      const secCtx = {
        identityId: "op_sec_exempt",
        role: "admin" as const,
        sessionId: "sess_sec_exempt",
        deviceId: "dev_sec_exempt",
        ipAddress: "127.0.0.1",
        isLocal: true,
      };

      // Exhaust standard limit
      await orchestrator.dispatch(
        { name: "openApplication", args: { name: "calc" }, id: "c1" },
        mockSession,
        () => {},
        "dummy",
        secCtx,
      );

      // Now triggerEmergencyStop multiple times — must NEVER be rate limited
      for (let i = 0; i < 3; i++) {
        await orchestrator.dispatch(
          { name: "triggerEmergencyStop", args: { reason: `panic_${i}` }, id: `es_${i}` },
          mockSession,
          () => {},
          "dummy",
          secCtx,
        );
      }

      for (let i = 1; i <= 3; i++) {
        const out = responses[i].functionResponses[0].response.output;
        expect(out.rateLimited).not.toBe(true);
      }
      emergencyStopCoordinator.reset("cleanup");
    });
  });

  describe("4. HTTP Gateway Enforcement, Cross-Route Bypass Prevention & Exempt Endpoints", () => {
    it("enforces shared actor rate limit across alternate LLM routes (prevents bypass)", async () => {
      llmToolRateLimiter.configureForTesting({
        expensiveWindowMs: 60_000,
        expensiveMaxPerWindow: 2,
        expensiveMaxBurst: 2,
        rapidRetryMaxIdentical: 10,
      });

      const { tokens } = identityAuthManager.createSession({
        deviceId: "dev_http_test",
        identityId: "user_http_shared",
        role: "admin",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });

      // 1st request to /api/coding/process
      const r1 = await fetch(`${baseUrl}/api/coding/process`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokens.accessToken}`,
        },
        body: JSON.stringify({ goal: "Analyze test 1" }),
      });
      expect(r1.status).not.toBe(429);

      // 2nd request to alternate route /api/planner/plan (shares expensive actor bucket!)
      const r2 = await fetch(`${baseUrl}/api/planner/plan`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokens.accessToken}`,
        },
        body: JSON.stringify({ goal: "Plan test 2" }),
      });
      expect(r2.status).not.toBe(429);

      // 3rd request to another alternate route /api/research/query or /api/coding/apply -> 429!
      const r3 = await fetch(`${baseUrl}/api/coding/apply`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokens.accessToken}`,
        },
        body: JSON.stringify({ changeSetId: "cs_1", approvalToken: "tok_1" }),
      });
      expect(r3.status).toBe(429);
      expect(r3.headers.get("Retry-After")).toBeDefined();
      const body3 = await r3.json();
      expect(body3.code).toBeDefined();
      expect(body3.retryAfterSeconds).toBeGreaterThan(0);

      // Essential security endpoints (e.g. /api/auth/logout, /api/remote/emergency-stop) remain unaffected
      const rLogout = await fetch(`${baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.accessToken}`,
        },
      });
      expect(rLogout.status).not.toBe(429);
    });

    it("enforces rate limiting on /api/research/query, /api/research/compare, and /api/remote/workflow/execute", async () => {
      llmToolRateLimiter.configureForTesting({
        expensiveWindowMs: 60_000,
        expensiveMaxPerWindow: 1,
        expensiveMaxBurst: 1,
      });

      const researchSession = identityAuthManager.createSession({
        deviceId: "dev_research_rl_test",
        identityId: "user_research_rl_test",
        role: "admin",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });

      // 1st call to /api/research/query consumes the authenticated research actor quota
      const r1 = await fetch(`${baseUrl}/api/research/query`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${researchSession.tokens.accessToken}`,
        },
        body: JSON.stringify({}), // triggers 400 after rate-limit middleware passes
      });
      expect(r1.status).toBe(400);

      // 2nd call to /api/research/compare from same actor is blocked with 429
      const r2 = await fetch(`${baseUrl}/api/research/compare`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${researchSession.tokens.accessToken}`,
        },
        body: JSON.stringify({}),
      });
      expect(r2.status).toBe(429);

      // Authenticated operator on /api/remote/workflow/execute uses operator identityId quota
      const { tokens } = identityAuthManager.createSession({
        deviceId: "dev_wf_test",
        identityId: "user_wf_test",
        role: "admin",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });
      const r3 = await fetch(`${baseUrl}/api/remote/workflow/execute`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokens.accessToken}`,
        },
        body: JSON.stringify({ query: "open notepad" }),
      });
      expect(r3.status).not.toBe(429);

      const r4 = await fetch(`${baseUrl}/api/remote/workflow/execute`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokens.accessToken}`,
        },
        body: JSON.stringify({ query: "open calculator" }),
      });
      expect(r4.status).toBe(429);
    });
  });
});
