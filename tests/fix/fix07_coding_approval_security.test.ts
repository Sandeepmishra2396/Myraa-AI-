import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import {
  autonomousCodingEngineer,
  changeSetManager,
} from "../../backend/coding/index.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { executorAgent } from "../../backend/multiagent/index.ts";

describe("FIX-07 — SEC-09 Coding Apply User Approval Bypass Security", () => {
  let server: http.Server;
  let baseUrl: string;
  let operatorToken: string;
  let authHeaders: Record<string, string>;

  beforeEach(async () => {
    autonomousCodingEngineer.reset();
    changeSetManager.reset();
    identityAuthManager.resetForTesting();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("fix07_test_setup");
    }
    securityPolicyEngine.setMode("BALANCED");
    executorAgent.setMockExecutor(undefined);

    const app = createHttpApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const session = identityAuthManager.createSession({
      deviceId: "fix07-test-device",
      identityId: "fix07_operator",
      role: "admin",
      ipAddress: "127.0.0.1",
      userAgent: "vitest-fix07",
    });
    operatorToken = session.tokens.accessToken;
    authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${operatorToken}`,
    };
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("fix07_test_teardown");
    }
    securityPolicyEngine.setMode("BALANCED");
    autonomousCodingEngineer.reset();
    changeSetManager.reset();
    executorAgent.setMockExecutor(undefined);
  });

  // ── 1. Authentication & Missing Parameters ─────────────────────────────────
  it("1. Unauthenticated request to /api/coding/apply is rejected with 401", async () => {
    const res = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ changeSetId: "cs_dummy", approvalToken: "cs_tok_dummy" }),
    });

    expect(res.status).toBe(401);
    const body = await res.json() as any;
    expect(body.error).toMatch(/UNAUTHORIZED/i);
  });

  it("2. Request to /api/coding/apply without approvalToken is rejected with 400", async () => {
    const res = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ changeSetId: "cs_dummy" }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toContain("MISSING_REQUIRED_PARAMS");
  });

  it("3. Request to /api/coding/apply without changeSetId is rejected with 400", async () => {
    const res = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ approvalToken: "cs_tok_dummy" }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toContain("MISSING_REQUIRED_PARAMS");
  });

  // ── 2. Bypass Prevention: Frontend Boolean Alone Never Authorizes Execution ─
  it("4. Passing userApprovalGranted: true without approvalToken over HTTP is rejected with 400", async () => {
    // Attempt the historical vulnerability: passing userApprovalGranted: true without token
    const res = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ changeSetId: "cs_dummy", userApprovalGranted: true }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toContain("MISSING_REQUIRED_PARAMS");
  });

  it("5. In /api/coding/process, passing userApprovalGranted: true without token is stripped and does not execute", async () => {
    const res = await fetch(`${baseUrl}/api/coding/process`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        goal: "QYROX ka login issue investigate karo",
        file: "src/auth.ts",
        userApprovalGranted: true, // Attempt bypass
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.ok).toBe(true);
    // Must remain awaiting approval, not executed!
    expect(body.result.status).toBe("AWAITING_USER_APPROVAL");
    expect(body.result.requiresUserApproval).toBe(true);
  });

  // ── 3. Forged, Invalid & Cross-ChangeSet Tokens ─────────────────────────────
  it("6. Request to /api/coding/apply with forged or invalid approvalToken is rejected with 403", async () => {
    const cs = changeSetManager.createChangeSet({
      taskId: "task_test",
      patch: "--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1 @@\n-old\n+new",
      files: ["src/auth.ts"],
      risk: "LOW",
    });

    const res = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        changeSetId: cs.changeSetId,
        approvalToken: "cs_tok_forged_invalid_token_1234567890",
      }),
    });

    expect(res.status).toBe(403);
    const body = await res.json() as any;
    expect(body.error).toContain("INVALID_APPROVAL_TOKEN");
  });

  it("7. Approval token for ChangeSet A cannot authorize ChangeSet B", async () => {
    const csA = changeSetManager.createChangeSet({
      taskId: "task_a",
      patch: "patch A",
      files: ["src/a.ts"],
      risk: "LOW",
    });
    const csB = changeSetManager.createChangeSet({
      taskId: "task_b",
      patch: "patch B",
      files: ["src/b.ts"],
      risk: "LOW",
    });

    const res = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        changeSetId: csB.changeSetId,
        approvalToken: csA.approvalToken, // Cross-token attack
      }),
    });

    expect(res.status).toBe(403);
    const body = await res.json() as any;
    expect(body.error).toContain("INVALID_APPROVAL_TOKEN");
  });

  // ── 4. Replay Prevention & Single-Use Consumption ──────────────────────────
  it("8. Reusing an already-consumed approvalToken is rejected (replay attack prevention)", async () => {
    const planRes = await autonomousCodingEngineer.processRequest({
      goal: "QYROX login issue investigate karo",
      file: "src/auth.ts",
    });
    expect(planRes.status).toBe("AWAITING_USER_APPROVAL");
    const csId = planRes.changeSet?.changeSetId!;
    const token = planRes.changeSet?.approvalToken!;
    expect(token).toBeDefined();

    // First apply: should succeed
    const res1 = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ changeSetId: csId, approvalToken: token }),
    });
    expect(res1.status).toBe(200);
    const data1 = await res1.json() as any;
    expect(data1.ok).toBe(true);
    expect(data1.result.status).toBe("COMPLETED");

    // Second apply with identical token: must be rejected with 403 (TOKEN_ALREADY_CONSUMED)
    const res2 = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ changeSetId: csId, approvalToken: token }),
    });
    expect(res2.status).toBe(403);
    const data2 = await res2.json() as any;
    expect(data2.error).toMatch(/TOKEN_ALREADY_CONSUMED|ALREADY_EXECUTED/);
  });

  // ── 5. Token Expiry & Patch Tampering ───────────────────────────────────────
  it("9. Expired approvalToken is rejected with 403", async () => {
    const cs = changeSetManager.createChangeSet({
      taskId: "task_expire",
      patch: "patch content",
      files: ["src/auth.ts"],
      risk: "LOW",
    });

    // Artificially expire the token
    cs.tokenExpiresAt = Date.now() - 1000;

    const res = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        changeSetId: cs.changeSetId,
        approvalToken: cs.approvalToken,
      }),
    });

    expect(res.status).toBe(403);
    const body = await res.json() as any;
    expect(body.error).toContain("TOKEN_EXPIRED");
  });

  it("10. Patch alteration after token issuance triggers integrity failure and invalidates approval", async () => {
    const cs = changeSetManager.createChangeSet({
      taskId: "task_tamper",
      patch: "original benign patch",
      files: ["src/auth.ts"],
      risk: "LOW",
    });
    const token = cs.approvalToken!;

    // Tamper with the patch in memory
    cs.patch = "malicious injected patch";

    const res = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        changeSetId: cs.changeSetId,
        approvalToken: token,
      }),
    });

    expect(res.status).toBe(403);
    const body = await res.json() as any;
    expect(body.error).toContain("PATCH_INTEGRITY_COMPROMISED");
    expect(cs.executionStatus).toBe("INVALIDATED");
  });

  it("11. Invalidation via invalidateApproval burns token and blocks execution", async () => {
    const cs = changeSetManager.createChangeSet({
      taskId: "task_inval",
      patch: "patch content",
      files: ["src/auth.ts"],
      risk: "LOW",
    });
    const token = cs.approvalToken!;

    changeSetManager.invalidateApproval(cs.changeSetId, "User requested revision");

    const res = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        changeSetId: cs.changeSetId,
        approvalToken: token,
      }),
    });

    expect(res.status).toBe(403);
    const body = await res.json() as any;
    expect(body.error).toContain("APPROVAL_INVALIDATED");
  });

  // ── 6. Legitimate End-to-End Workflows ─────────────────────────────────────
  it("12. Legitimate workflow: plan (token redacted) -> POST /api/coding/approval/issue -> POST /api/coding/apply succeeds", async () => {
    // 1. Process investigation (Phase 16.7: approvalToken is redacted from process response)
    const procRes = await fetch(`${baseUrl}/api/coding/process`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        goal: "QYROX ka login issue investigate karo",
        file: "src/auth.ts",
      }),
    });
    expect(procRes.status).toBe(200);
    const procData = await procRes.json() as any;
    expect(procData.result.status).toBe("AWAITING_USER_APPROVAL");
    const csId = procData.result.changeSet.changeSetId;
    expect(procData.result.changeSet.approvalToken).toBeUndefined();
    expect(procData.result.changeSet.hasApprovalToken).toBe(true);

    // 2. Explicitly confirm and request single-use approval token out-of-band
    const issueRes = await fetch(`${baseUrl}/api/coding/approval/issue`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ changeSetId: csId, humanConfirmed: true }),
    });
    expect(issueRes.status).toBe(200);
    const issueData = await issueRes.json() as any;
    const approvalToken = issueData.approvalToken;
    expect(approvalToken).toMatch(/^cs_tok_[0-9a-f]{64}$/);

    // 3. Apply with valid cryptographic token
    const applyRes = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        changeSetId: csId,
        approvalToken,
      }),
    });
    expect(applyRes.status).toBe(200);
    const applyData = await applyRes.json() as any;
    expect(applyData.ok).toBe(true);
    expect(applyData.result.status).toBe("COMPLETED");
    expect(applyData.result.changeSet?.executionStatus).toBe("EXECUTED");
    // Phase 16.5: When no test/build runner executes for synthetic src/auth.ts, status is honestly UNVERIFIED
    expect(applyData.result.verificationReport?.status).toBe("UNVERIFIED");
    expect(applyData.result.verificationReport?.verified).toBe(false);
  });

  it("13. Protected path enforcement remains strict even with valid cryptographic approval token", async () => {
    const cs = changeSetManager.createChangeSet({
      taskId: "task_protected",
      patch: "malicious env patch",
      files: [".env"],
      risk: "CRITICAL",
    });
    const token = cs.approvalToken!;

    const res = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        changeSetId: cs.changeSetId,
        approvalToken: token,
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toContain("PROTECTED_PATH_VIOLATION");
  });
});
