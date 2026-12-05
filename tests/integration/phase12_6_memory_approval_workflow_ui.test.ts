/**
 * Phase 12.6 — Human Memory Approval Workflow & UI Integration Tests (BM-AUD-06)
 *
 * Tests the canonical companion memory governance endpoints (`mountCompanionRoutes`)
 * AND the frontend memory approval workflows + UI anti-optimistic protections:
 *   GET  /api/companion/memory/requests
 *   POST /api/companion/memory/requests/:id/confirmation-token
 *   POST /api/companion/memory/requests/:id/approve
 *   POST /api/companion/memory/requests/:id/reject
 *
 * Validates:
 *  1. Authorized human operator can list pending proposals with content, category, provenance,
 *     sensitivity & request status (with oneTimeToken stripped and DLP applied).
 *  2. Approve workflow persists non-sensitive proposal ONLY after backend 200 confirmation.
 *  3. Reject workflow rejects proposal and prevents subsequent approval.
 *  4. HTTP 202 `pending_approval` from POST/PATCH/DELETE /api/memories* is NEVER evaluated
 *     or displayed as committed in UI state (`evaluateMemoryMutationResponse` + App/MemoryDashboard).
 *  5. Unauthorized callers (401 unauthenticated, 403 guest/read_only RBAC, 403 cross-actor)
 *     and spoofed trust flags (`approved`, `isStepUpAuthenticated`, `autoApprove`, etc.) fail closed.
 *  6. Sensitive categories (`identity`, `behavior`, `credentials`) enforce genuine server-side
 *     step-up challenge + PIN verification via `/api/security/step-up/verify` before approval.
 *  7. Emergency Stop (503) & Security Lockdown (423) block mutations fail-closed.
 *  8. Failed/404/network error handling leaves proposals safely unapproved.
 *  9. Frontend SSR markup & source wiring verification + 129 unique LIVE_TOOLS invariant.
 *
 * @module phase12_6_memory_approval_workflow_ui.test
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import fs from "fs/promises";
import path from "path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import * as MemoryPersistenceContext from "../../backend/memory/MemoryPersistenceContext.ts";
import { MemoryStore, memoryStore } from "../../backend/memory/MemoryStore.ts";
import { memoryManager } from "../../backend/memory/MemoryManager.ts";
import type { EnhancedMemory } from "../../backend/memory/MemoryTypes.ts";

import {
  MemoryApprovalDashboard,
  evaluateMemoryMutationResponse,
  fetchPendingMemoryProposalsWorkflow,
  approveMemoryProposalWorkflow,
  verifyStepUpChallengeWorkflow,
  rejectMemoryProposalWorkflow,
  getProposalSensitivityLevel,
  getProposalStatusLabel,
  buildSafeApprovalBody,
} from "../../frontend/components/memory/MemoryApprovalDashboard.tsx";

// ── Isolated In-Memory Store (Never touches real memories.json on disk) ──────

class IsolatedMemoryStore extends MemoryStore {
  private _data: EnhancedMemory[] = [];
  setData(d: EnhancedMemory[]): void {
    this._data = d.map((x) => ({ ...x }));
  }
  getData(): EnhancedMemory[] {
    return this._data.map((x) => ({ ...x }));
  }
  override async load(): Promise<EnhancedMemory[]> {
    return this._data.map((x) => ({ ...x }));
  }
  override async save(memories: EnhancedMemory[]): Promise<void> {
    MemoryPersistenceContext.assertActivePersistenceSession();
    this._data = memories.map((x) => ({ ...x }));
  }
}

// ── Test Server & Auth Helpers ────────────────────────────────────────────────

async function startTestServer() {
  const app = createHttpApp();
  mountCompanionRoutes(app);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeOperator(
  identityId: string,
  role: "admin" | "standard" | "read_only" | "guest" = "admin",
  ipAddress = "127.0.0.1",
) {
  return identityAuthManager.createSession({
    identityId,
    role,
    ipAddress,
    deviceId: ipAddress === "127.0.0.1" ? "local_desktop" : "remote_device",
  });
}

function bearerHeaders(created: ReturnType<typeof makeOperator>): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${created.tokens.accessToken}`,
  };
}

/** Creates a fetch wrapper that routes relative `/api/...` paths to our ephemeral test server */
function makeRelativeFetch(baseUrl: string): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = raw.startsWith("/") ? `${baseUrl}${raw}` : raw;
    return fetch(url, init);
  };
}

async function seedPendingProposal(
  baseUrl: string,
  operator: ReturnType<typeof makeOperator>,
  overrides?: Record<string, any>,
) {
  const res = await fetch(`${baseUrl}/api/memories`, {
    method: "POST",
    headers: bearerHeaders(operator),
    body: JSON.stringify({
      category: "preference",
      text: "User prefers dark theme in VS Code",
      importance: "high",
      source: "user_explicit",
      ...overrides,
    }),
  });
  const data = await res.json();
  if (res.status !== 202 || !data.requestId) {
    throw new Error(`Expected 202 pending_approval with requestId, got ${res.status}: ${JSON.stringify(data)}`);
  }
  const gateReq = governingMemoryGate.getRequest(data.requestId);
  if (!gateReq) throw new Error(`Gate request '${data.requestId}' missing`);
  return {
    requestId: data.requestId as string,
    oneTimeToken: gateReq.oneTimeToken,
    status: data.status as string,
    resStatus: res.status,
    data,
  };
}

// ── Test Suite ────────────────────────────────────────────────────────────────

describe("Phase 12.6 — Human Memory Approval Workflow & UI (BM-AUD-06)", () => {
  let isoStore: IsolatedMemoryStore;

  beforeEach(async () => {
    isoStore = new IsolatedMemoryStore();
    (approvedMemoryPersistenceAdapter as any).store = isoStore;
    (memoryManager as any)._store = isoStore;
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();

    await emergencyStopCoordinator.reset("phase12_6_setup");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    securityPolicyEngine.setMode("BALANCED");
    securityAuditLogger.resetForTesting();
    governingMemoryGate.clearAllRequests();
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "test_admin",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
  });

  afterEach(async () => {
    (approvedMemoryPersistenceAdapter as any).store = memoryStore;
    (memoryManager as any)._store = memoryStore;
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    await emergencyStopCoordinator.reset("phase12_6_teardown");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    governingMemoryGate.clearAllRequests();
  });

  // =========================================================================
  // 1. Canonical Companion Memory Approval REST API & RBAC
  // =========================================================================
  describe("1. Canonical /api/companion/memory/requests Auth, RBAC, Scoping & DLP", () => {
    it("enforces 401 unauthenticated, 403 guest/read_only RBAC, actor scoping, token redaction & DLP", async () => {
      const srv = await startTestServer();
      try {
        const alice = makeOperator("alice_std", "standard");
        const bob = makeOperator("bob_std", "standard");
        const admin = makeOperator("root_admin", "admin");
        const reader = makeOperator("ro_user", "read_only");
        const guest = makeOperator("guest_user", "guest");

        // Unauthenticated GET/POST blocked with 401
        const unauthList = await fetch(`${srv.baseUrl}/api/companion/memory/requests`);
        expect(unauthList.status).toBe(401);

        const unauthTok = await fetch(`${srv.baseUrl}/api/companion/memory/requests/req1/confirmation-token`, {
          method: "POST",
        });
        expect(unauthTok.status).toBe(401);

        // read_only and guest blocked with 403 FORBIDDEN_ROLE on GET list
        const roList = await fetch(`${srv.baseUrl}/api/companion/memory/requests`, {
          headers: { Authorization: `Bearer ${reader.tokens.accessToken}` },
        });
        expect(roList.status).toBe(403);
        expect((await roList.json()).error).toContain("FORBIDDEN_ROLE");

        const guestList = await fetch(`${srv.baseUrl}/api/companion/memory/requests`, {
          headers: { Authorization: `Bearer ${guest.tokens.accessToken}` },
        });
        expect(guestList.status).toBe(403);

        // Seed one proposal for Alice and one for Bob
        const aliceProp = await seedPendingProposal(srv.baseUrl, alice, {
          category: "preference",
          text: "Alice likes compact TypeScript diagnostics",
        });
        const bobProp = await seedPendingProposal(srv.baseUrl, bob, {
          category: "fact",
          text: "Bob works on telemetry module",
        });

        // Alice sees only Alice's proposal; oneTimeToken is redacted
        const aliceListRes = await fetch(`${srv.baseUrl}/api/companion/memory/requests`, {
          headers: { Authorization: `Bearer ${alice.tokens.accessToken}` },
        });
        expect(aliceListRes.status).toBe(200);
        const aliceList = await aliceListRes.json();
        expect(Array.isArray(aliceList)).toBe(true);
        expect(aliceList.some((r: any) => r.id === aliceProp.requestId)).toBe(true);
        expect(aliceList.some((r: any) => r.id === bobProp.requestId)).toBe(false);
        expect(aliceList[0].oneTimeToken).toBeUndefined();
        expect(aliceList[0].provenance).toBeDefined();

        // Admin sees both Alice's and Bob's proposals
        const adminListRes = await fetch(`${srv.baseUrl}/api/companion/memory/requests`, {
          headers: { Authorization: `Bearer ${admin.tokens.accessToken}` },
        });
        expect(adminListRes.status).toBe(200);
        const adminList = await adminListRes.json();
        expect(adminList.some((r: any) => r.id === aliceProp.requestId)).toBe(true);
        expect(adminList.some((r: any) => r.id === bobProp.requestId)).toBe(true);
      } finally {
        await srv.close();
      }
    });

    it("rejects spoofed client trust flags, cross-actor approvals, and Emergency Stop / Lockdown mutations", async () => {
      const srv = await startTestServer();
      try {
        const alice = makeOperator("alice_owner", "standard");
        const bob = makeOperator("bob_attacker", "standard");
        const admin = makeOperator("admin_ops", "admin");
        const { requestId, oneTimeToken } = await seedPendingProposal(srv.baseUrl, alice);

        // Spoofed trust flags rejected with 400 SPOOFED_TRUST_REJECTED
        for (const badBody of [
          { token: oneTimeToken, approved: true },
          { token: oneTimeToken, isStepUpAuthenticated: true },
          { token: oneTimeToken, autoApprove: true },
          { token: oneTimeToken, bypassApproval: true },
          { token: oneTimeToken, actorId: "alice_owner" },
          { token: oneTimeToken, role: "admin" },
        ]) {
          const spoofRes = await fetch(`${srv.baseUrl}/api/companion/memory/requests/${requestId}/approve`, {
            method: "POST",
            headers: bearerHeaders(alice),
            body: JSON.stringify(badBody),
          });
          expect(spoofRes.status).toBe(400);
          expect((await spoofRes.json()).error).toContain("SPOOFED_TRUST_REJECTED");
        }

        // Cross-actor confirmation-token and approve attempts fail with 403
        const crossTokRes = await fetch(
          `${srv.baseUrl}/api/companion/memory/requests/${requestId}/confirmation-token`,
          { method: "POST", headers: bearerHeaders(bob), body: JSON.stringify({}) },
        );
        expect(crossTokRes.status).toBe(403);

        const crossApproveRes = await fetch(
          `${srv.baseUrl}/api/companion/memory/requests/${requestId}/approve`,
          {
            method: "POST",
            headers: bearerHeaders(bob),
            body: JSON.stringify({ token: oneTimeToken }),
          },
        );
        expect(crossApproveRes.status).toBe(403);

        // Emergency Stop blocks confirmation-token, approve & reject with 503
        await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "phase12_6_es" });
        const esApprove = await fetch(
          `${srv.baseUrl}/api/companion/memory/requests/${requestId}/approve`,
          { method: "POST", headers: bearerHeaders(alice), body: JSON.stringify({ token: oneTimeToken }) },
        );
        expect(esApprove.status).toBe(503);
        await emergencyStopCoordinator.reset("phase12_6_es_clear");

        // Security Lockdown blocks mutations with 423
        securityPolicyEngine.setMode("LOCKDOWN");
        const lockReject = await fetch(
          `${srv.baseUrl}/api/companion/memory/requests/${requestId}/reject`,
          { method: "POST", headers: bearerHeaders(alice), body: JSON.stringify({ reason: "Blocked test" }) },
        );
        expect(lockReject.status).toBe(423);
        securityPolicyEngine.setMode("BALANCED");

        // Admin cannot hijack standard user's pending proposal either (strict ownership)
        const adminSteal = await fetch(
          `${srv.baseUrl}/api/companion/memory/requests/${requestId}/confirmation-token`,
          { method: "POST", headers: bearerHeaders(admin), body: JSON.stringify({}) },
        );
        expect(adminSteal.status).toBe(403);
      } finally {
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 2. Anti-Optimistic 202 Handling & Pure UI State Evaluations
  // =========================================================================
  describe("2. Anti-Optimistic 202 Handling (BM-AUD-06)", () => {
    it("never classifies HTTP 202 pending_approval as committed for POST, PATCH, or DELETE", async () => {
      const srv = await startTestServer();
      try {
        const op = makeOperator("op_202", "admin");
        // Seed one committed memory directly in isolated store for PATCH/DELETE testing
        const reqSeed = await governingMemoryGate.requestWrite({
          action: "CREATE",
          proposedMemory: { category: "fact", text: "Original committed fact v1" },
          reason: "Seed baseline",
          confidence: 0.95,
          source: "user_explicit",
          userId: "op_202",
        });
        const saved = await governingMemoryGate.approveWrite(reqSeed.id, reqSeed.oneTimeToken, {
          actorId: "op_202",
          role: "admin",
          ipAddress: "127.0.0.1",
        });

        // POST /api/memories -> 202 pending_approval -> isCommitted MUST be false
        const postRes = await fetch(`${srv.baseUrl}/api/memories`, {
          method: "POST",
          headers: bearerHeaders(op),
          body: JSON.stringify({ category: "preference", text: "New pending item" }),
        });
        const postOutcome = evaluateMemoryMutationResponse(postRes.status, await postRes.json());
        expect(postRes.status).toBe(202);
        expect(postOutcome.outcome).toBe("pending_approval");
        expect(postOutcome.isCommitted).toBe(false);
        expect(postOutcome.requestId).toBeDefined();

        // PATCH /api/memories/:id -> 202 pending_approval -> isCommitted MUST be false & disk unchanged
        const patchRes = await fetch(`${srv.baseUrl}/api/memories/${saved.id}`, {
          method: "PATCH",
          headers: bearerHeaders(op),
          body: JSON.stringify({ text: "Updated unapproved text v2" }),
        });
        const patchOutcome = evaluateMemoryMutationResponse(patchRes.status, await patchRes.json());
        expect(patchRes.status).toBe(202);
        expect(patchOutcome.outcome).toBe("pending_approval");
        expect(patchOutcome.isCommitted).toBe(false);
        expect((await isoStore.load()).find((m) => m.id === saved.id)?.text).toBe("Original committed fact v1");

        // DELETE /api/memories/:id -> 202 pending_approval -> isCommitted MUST be false & record remains
        const delRes = await fetch(`${srv.baseUrl}/api/memories/${saved.id}`, {
          method: "DELETE",
          headers: bearerHeaders(op),
        });
        const delOutcome = evaluateMemoryMutationResponse(delRes.status, await delRes.json());
        expect(delRes.status).toBe(202);
        expect(delOutcome.outcome).toBe("pending_approval");
        expect(delOutcome.isCommitted).toBe(false);
        expect((await isoStore.load()).some((m) => m.id === saved.id)).toBe(true);

        // Error and committed responses also evaluate cleanly
        expect(evaluateMemoryMutationResponse(403, { error: "FORBIDDEN" })).toEqual({
          outcome: "error",
          isCommitted: false,
          statusCode: 403,
          message: "FORBIDDEN",
        });
        expect(evaluateMemoryMutationResponse(200, { ok: true, status: "approved", message: "Done" }).isCommitted).toBe(true);
      } finally {
        await srv.close();
      }
    });

    it("frontend App.tsx & MemoryDashboard.tsx no longer optimistically mutate memories on 202 PATCH/DELETE", async () => {
      const appSrc = await fs.readFile(path.resolve("frontend/App.tsx"), "utf-8");
      const dashSrc = await fs.readFile(path.resolve("frontend/components/MemoryDashboard.tsx"), "utf-8");

      expect(appSrc).toContain("evaluateMemoryMutationResponse");
      expect(appSrc).toContain("if (outcome.isCommitted)");
      // Old bug check: must NOT filter or map memories on `resp.status === 202`
      expect(appSrc).not.toMatch(/if\s*\(\s*resp\.ok\s*\|\|\s*resp\.status\s*===\s*202\s*\)/);

      expect(dashSrc).toContain("MemoryApprovalDashboard");
      expect(dashSrc).toContain("memory-tab-pending-approvals");
      expect(dashSrc).toContain("memory-mutation-status-banner");
      expect(dashSrc).toContain("Pending Approval (HTTP 202");
    });
  });

  // =========================================================================
  // 3. Frontend Interaction Workflows: Approve, Reject, Step-Up, Error & Refresh
  // =========================================================================
  describe("3. Frontend Approval Workflow Interactions (End-to-End over HTTP)", () => {
    it("loads pending proposals, approves a non-sensitive proposal through governed backend, and refreshes clean empty list", async () => {
      const srv = await startTestServer();
      const relFetch = makeRelativeFetch(srv.baseUrl);
      try {
        const op = makeOperator("op_approve_flow", "standard");
        const { requestId } = await seedPendingProposal(srv.baseUrl, op, {
          category: "preference",
          text: "Prefers concise Markdown tables",
        });

        // 1. Fetch pending proposals
        const listRes = await fetchPendingMemoryProposalsWorkflow({
          authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(listRes.ok).toBe(true);
        expect(listRes.proposals).toHaveLength(1);
        const proposal = listRes.proposals[0];
        expect(proposal.id).toBe(requestId);
        expect(proposal.proposedMemory.text).toBe("Prefers concise Markdown tables");
        expect(getProposalSensitivityLevel(proposal)).toBe("STANDARD");
        expect(getProposalStatusLabel(proposal)).toBe("pending_approval");

        // 2. Approve using UI confirmation-token + approve workflow (without manually passing token)
        const approveRes = await approveMemoryProposalWorkflow({
          requestId,
          authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(approveRes.ok).toBe(true);
        expect(approveRes.approved).toBe(true);
        expect(approveRes.memory?.text).toBe("Prefers concise Markdown tables");

        // Verify persisted into isolated memory store
        expect((await isoStore.load()).some((m) => m.text === "Prefers concise Markdown tables")).toBe(true);

        // 3. Refresh list -> empty
        const afterList = await fetchPendingMemoryProposalsWorkflow({
          authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(afterList.ok).toBe(true);
        expect(afterList.proposals).toHaveLength(0);
      } finally {
        await srv.close();
      }
    });

    it("rejects a pending proposal cleanly without writing to memory store", async () => {
      const srv = await startTestServer();
      const relFetch = makeRelativeFetch(srv.baseUrl);
      try {
        const op = makeOperator("op_reject_flow", "standard");
        const { requestId, oneTimeToken } = await seedPendingProposal(srv.baseUrl, op, {
          category: "fact",
          text: "Do not persist this temporary note",
        });

        const rejectRes = await rejectMemoryProposalWorkflow({
          requestId,
          reason: "Temporary note declined by user",
          authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(rejectRes.ok).toBe(true);
        expect(rejectRes.rejected).toBe(true);

        // Must NOT exist in memory store
        expect(await isoStore.load()).toHaveLength(0);

        // Refresh returns 0 pending
        const afterList = await fetchPendingMemoryProposalsWorkflow({
          authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(afterList.proposals).toHaveLength(0);

        // Subsequent approve attempt must fail (REQUEST_ALREADY_REJECTED -> 400/409)
        const lateApprove = await approveMemoryProposalWorkflow({
          requestId,
          token: oneTimeToken,
          authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(lateApprove.ok).toBe(false);
        expect(lateApprove.approved).toBe(false);
      } finally {
        await srv.close();
      }
    });

    it("enforces sensitive-category step-up challenge & genuine PIN verification before permitting approval", async () => {
      const srv = await startTestServer();
      const relFetch = makeRelativeFetch(srv.baseUrl);
      try {
        const op = makeOperator("op_stepup_flow", "standard");
        const { requestId } = await seedPendingProposal(srv.baseUrl, op, {
          category: "identity",
          text: "Primary workspace alias is Sandeep",
        });

        const listRes = await fetchPendingMemoryProposalsWorkflow({
          authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(listRes.proposals).toHaveLength(1);
        expect(getProposalSensitivityLevel(listRes.proposals[0])).toBe("SENSITIVE_STEP_UP_REQUIRED");

        // Step 1: Attempting approve without step-up returns stepUpRequired + challengeId
        const firstAttempt = await approveMemoryProposalWorkflow({
          requestId,
          authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(firstAttempt.ok).toBe(false);
        expect(firstAttempt.approved).toBe(false);
        expect(firstAttempt.status).toBe(403);
        expect(firstAttempt.stepUpRequired).toBe(true);
        expect(typeof firstAttempt.challengeId).toBe("string");

        // Wrong PIN fails verification and leaves proposal unapproved
        const badVerify = await verifyStepUpChallengeWorkflow({
          challengeId: firstAttempt.challengeId!,
          pin: "000000",
          authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(badVerify.verified).toBe(false);
        expect(badVerify.status).toBe(403);
        expect(await isoStore.load()).toHaveLength(0);

        // Step 2: Genuine PIN from out-of-band operator challenge verifies session
        const realChallenge = (identityAuthManager as any)._stepUpChallenges.get(firstAttempt.challengeId!);
        expect(realChallenge?.pin).toBeDefined();
        const goodVerify = await verifyStepUpChallengeWorkflow({
          challengeId: firstAttempt.challengeId!,
          pin: realChallenge.pin,
          authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(goodVerify.ok).toBe(true);
        expect(goodVerify.verified).toBe(true);

        // Step 3: Retry approval now succeeds and persists sensitive memory
        const finalApprove = await approveMemoryProposalWorkflow({
          requestId,
          authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(finalApprove.ok).toBe(true);
        expect(finalApprove.approved).toBe(true);
        expect((await isoStore.load()).some((m) => m.text === "Primary workspace alias is Sandeep")).toBe(true);
      } finally {
        await srv.close();
      }
    });

    it("handles unauthorized callers, failed requests, and simulated 202 approve responses fail-closed", async () => {
      const srv = await startTestServer();
      const relFetch = makeRelativeFetch(srv.baseUrl);
      try {
        // 1. Unauthenticated fetchPending -> 401 actionable error
        const unauth = await fetchPendingMemoryProposalsWorkflow({ fetchFn: relFetch });
        expect(unauth.ok).toBe(false);
        expect(unauth.status).toBe(401);
        expect(unauth.error).toBeDefined();

        // 2. Unauthorized role (read_only) -> 403 actionable error
        const ro = makeOperator("ro_ui", "read_only");
        const roRes = await fetchPendingMemoryProposalsWorkflow({
          authHeaders: { Authorization: `Bearer ${ro.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(roRes.ok).toBe(false);
        expect(roRes.status).toBe(403);

        // 3. Missing proposal (404) on approve/reject returns clean error
        const admin = makeOperator("admin_404", "admin");
        const missingApprove = await approveMemoryProposalWorkflow({
          requestId: "00000000-0000-0000-0000-000000000000",
          authHeaders: { Authorization: `Bearer ${admin.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(missingApprove.ok).toBe(false);
        expect(missingApprove.approved).toBe(false);
        expect(missingApprove.status).toBe(404);

        const missingReject = await rejectMemoryProposalWorkflow({
          requestId: "00000000-0000-0000-0000-000000000000",
          authHeaders: { Authorization: `Bearer ${admin.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(missingReject.ok).toBe(false);
        expect(missingReject.rejected).toBe(false);
        expect(missingReject.status).toBe(404);

        // 4. Defensive check: if a mock/broken endpoint ever returned 202 pending_approval on approve,
        //    workflow refuses to mark approved=true
        const mock202Fetch = (async () =>
          new Response(JSON.stringify({ status: "pending_approval" }), {
            status: 202,
            headers: { "Content-Type": "application/json" },
          })) as unknown as typeof fetch;
        const fake202Approve = await approveMemoryProposalWorkflow({
          requestId: "req-fake-202",
          token: "tok-fake",
          fetchFn: mock202Fetch,
        });
        expect(fake202Approve.ok).toBe(false);
        expect(fake202Approve.approved).toBe(false);

        // 5. buildSafeApprovalBody strips any trust escalation keys
        const sanitized = buildSafeApprovalBody({
          token: " valid_tok ",
          approved: true,
          isStepUpAuthenticated: true,
          autoApprove: true,
          role: "admin",
        } as any);
        expect(sanitized).toEqual({ token: "valid_tok" });
      } finally {
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 4. UI Component Markup & 129 LIVE_TOOLS Invariant
  // =========================================================================
  describe("4. UI Component Rendering & 129 LIVE_TOOLS Invariant", () => {
    it("renders MemoryApprovalDashboard cleanly with governance banner and refresh control", () => {
      const html = renderToStaticMarkup(
        React.createElement(MemoryApprovalDashboard, {
          getAuthHeaders: () => ({ Authorization: "Bearer test_tok" }),
        }),
      );
      expect(html).toContain("memory-approval-dashboard");
      expect(html).toContain("Pending Memory Proposals");
      expect(html).toContain("memory-approval-refresh");
      expect(html).toContain("HTTP 202 pending_approval");
    });

    it("preserves exactly 129 unique LIVE_TOOLS declarations", () => {
      const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
      const uniqueTools = new Set(decls.map((d: any) => d.name));
      expect(decls.length).toBe(129);
      expect(uniqueTools.size).toBe(129);
    });
  });
});
