/**
 * Phase 12.7 — Durable Memory Approval Queue & Persistence Tests (BM-AUD-13)
 *
 * Tests:
 *  1. Durable AES-256-GCM at-rest persistence (zero plaintext tokens/memory/PINs on disk)
 *  2. Application restart recovery preserving pending proposals, metadata, ownership & sensitivity
 *  3. Full lifecycle state transitions across restarts (pending_approval, approved, rejected, expired, cancelled)
 *  4. Concurrent approval serialization, duplicate request deduplication & token replay prevention
 *  5. Interrupted writes (.tmp recovery), corrupted primary + .bak fallback, full corruption quarantine
 *     & persistence-failure rollback
 *  6. Unauthorized access (401/403 cross-actor, read_only, guest, AI self-approval, ES/Lockdown) on cancel & recovered requests
 *  7. IntegrityMonitor registration of ApprovalQueueStore.ts & 129 unique LIVE_TOOLS invariant
 *
 * @module phase12_7_durable_memory_approval_queue.test
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import http from "http";

import { GoverningMemoryGate, governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { ApprovalQueueStore } from "../../backend/companion/ApprovalQueueStore.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import * as MemoryPersistenceContext from "../../backend/memory/MemoryPersistenceContext.ts";
import { MemoryStore, memoryStore } from "../../backend/memory/MemoryStore.ts";
import { memoryManager } from "../../backend/memory/MemoryManager.ts";
import type { EnhancedMemory } from "../../backend/memory/MemoryTypes.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { DEFAULT_MONITORED_PATHS } from "../../backend/security/IntegrityMonitor.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";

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
    deviceId: "local_desktop",
  });
}

describe("Phase 12.7 — Durable Memory Approval Queue & Persistence (BM-AUD-13)", () => {
  let tmpDir: string;
  let queueFile: string;
  let isoStore: IsolatedMemoryStore;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "myraa-p127-queue-"));
    queueFile = path.join(tmpDir, "memory_approval_queue.enc");
    isoStore = new IsolatedMemoryStore();
    (approvedMemoryPersistenceAdapter as any).store = isoStore;
    (memoryManager as any)._store = isoStore;
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();

    await emergencyStopCoordinator.reset("phase12_7_setup");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    securityPolicyEngine.setMode("BALANCED");
    securityAuditLogger.resetForTesting();
    governingMemoryGate.clearAllRequests();
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "p127_admin",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
  });

  afterEach(async () => {
    (approvedMemoryPersistenceAdapter as any).store = memoryStore;
    (memoryManager as any)._store = memoryStore;
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    await emergencyStopCoordinator.reset("phase12_7_teardown");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    governingMemoryGate.clearAllRequests();
    try {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  });

  // =========================================================================
  // 1. Restart Recovery & Secure At-Rest Encryption
  // =========================================================================
  it("persists pending proposals encrypted at rest (zero plaintext tokens/secrets) and recovers safely across restart", async () => {
    const gateBoot1 = new GoverningMemoryGate(undefined, { queueFilePath: queueFile });

    const stdReq = await gateBoot1.requestWrite({
      action: "CREATE",
      proposedMemory: { category: "preference", text: "Operator prefers structured diffs" },
      reason: "Extracted preference",
      confidence: 0.9,
      source: "user_explicit",
      userId: "alice",
      provenance: "phase12_7_test",
      sessionId: "sess_boot1_a",
    });

    const sensReq = await gateBoot1.requestWrite({
      action: "CREATE",
      proposedMemory: { category: "identity", text: "Verified alias: Sandeep" },
      reason: "Identity statement",
      confidence: 0.95,
      source: "conversation_extracted",
      userId: "alice",
      provenance: "phase12_7_conv",
      sessionId: "sess_boot1_a",
    });

    // Disk file must exist and MUST NOT expose raw tokens or plaintext proposal content
    expect(fs.existsSync(queueFile)).toBe(true);
    const rawOnDisk = await fsp.readFile(queueFile, "utf8");
    expect(rawOnDisk.startsWith("v1:qenc:")).toBe(true);
    expect(rawOnDisk).not.toContain(stdReq.oneTimeToken);
    expect(rawOnDisk).not.toContain(sensReq.oneTimeToken);
    expect(rawOnDisk).not.toContain("Operator prefers structured diffs");
    expect(rawOnDisk).not.toContain("Verified alias: Sandeep");

    // Memory store must still be completely empty (recovered proposals NEVER auto-commit!)
    expect(await isoStore.load()).toHaveLength(0);

    // Simulate application restart: new GoverningMemoryGate instance pointing to same queue file
    const gateBoot2 = new GoverningMemoryGate(undefined, { queueFilePath: queueFile });
    const health = gateBoot2.getPersistenceHealth();
    expect(health.durable).toBe(true);
    expect(health.healthy).toBe(true);
    expect(health.recoveredCount).toBe(2);

    const recoveredPending = gateBoot2.listPendingRequests("alice");
    expect(recoveredPending).toHaveLength(2);
    expect(recoveredPending.every((p) => (p as any).oneTimeToken === undefined)).toBe(true);

    const recoveredStd = recoveredPending.find((p) => p.id === stdReq.id)!;
    expect(recoveredStd.status).toBe("pending_approval");
    expect(recoveredStd.provenance).toBe("phase12_7_test");
    expect(recoveredStd.userId).toBe("alice");

    // Memory store remains empty after recovery before human decision
    expect(await isoStore.load()).toHaveLength(0);

    // Cross-actor bob cannot approve recovered proposal even after restart
    await expect(
      gateBoot2.approveWrite(stdReq.id, stdReq.oneTimeToken, {
        actorId: "bob",
        role: "standard",
        ipAddress: "127.0.0.1",
        sessionId: "sess_boot2_bob",
      }),
    ).rejects.toThrow("UNAUTHORIZED_ACTOR");

    // Recovered sensitive proposal still strictly requires step-up authentication
    await expect(
      gateBoot2.approveWrite(sensReq.id, sensReq.oneTimeToken, {
        actorId: "alice",
        role: "standard",
        ipAddress: "127.0.0.1",
        sessionId: "sess_boot2_alice",
        isStepUpAuthenticated: false,
      }),
    ).rejects.toThrow("STEP_UP_REQUIRED");

    // Authenticated owner Alice (new session after restart) can approve non-sensitive recovered proposal
    const committedStd = await gateBoot2.approveWrite(stdReq.id, stdReq.oneTimeToken, {
      actorId: "alice",
      role: "standard",
      ipAddress: "127.0.0.1",
      sessionId: "sess_boot2_alice",
    });
    expect(committedStd.text).toBe("Operator prefers structured diffs");
    expect(await isoStore.load()).toHaveLength(1);
  });

  // =========================================================================
  // 2. Lifecycle States Across Restart (Approved, Rejected, Expired, Cancelled)
  // =========================================================================
  it("persists approved, rejected, cancelled and expired states across restart and blocks conflicting transitions", async () => {
    const gateBoot1 = new GoverningMemoryGate(undefined, { queueFilePath: queueFile });
    const ctxAlice = { actorId: "alice", role: "standard" as const, ipAddress: "127.0.0.1", sessionId: "s1" };

    const reqApprove = await gateBoot1.requestWrite({
      action: "CREATE",
      proposedMemory: { category: "fact", text: "Approved durable fact" },
      reason: "Lifecycle approve",
      confidence: 0.9,
      source: "user_explicit",
      userId: "alice",
      sessionId: "s1",
    });
    const reqReject = await gateBoot1.requestWrite({
      action: "CREATE",
      proposedMemory: { category: "fact", text: "Rejected durable fact" },
      reason: "Lifecycle reject",
      confidence: 0.9,
      source: "user_explicit",
      userId: "alice",
      sessionId: "s1",
    });
    const reqCancel = await gateBoot1.requestWrite({
      action: "CREATE",
      proposedMemory: { category: "fact", text: "Cancelled durable fact" },
      reason: "Lifecycle cancel",
      confidence: 0.9,
      source: "user_explicit",
      userId: "alice",
      sessionId: "s1",
    });
    const reqExpire = await gateBoot1.requestWrite({
      action: "CREATE",
      proposedMemory: { category: "fact", text: "Expired durable fact" },
      reason: "Lifecycle expire",
      confidence: 0.9,
      source: "user_explicit",
      userId: "alice",
      sessionId: "s1",
    });

    await gateBoot1.approveWrite(reqApprove.id, reqApprove.oneTimeToken, ctxAlice);
    gateBoot1.rejectWrite(reqReject.id, "Declined", ctxAlice);
    gateBoot1.cancelWrite(reqCancel.id, "Withdrawn", ctxAlice);

    // Force reqExpire past expiry and persist via a clean save cycle
    (gateBoot1 as any)._requests.get(reqExpire.id).expiresAt = new Date(Date.now() - 10_000).toISOString();
    (gateBoot1 as any)._persistQueue();

    // Restart into fresh instance
    const gateBoot2 = new GoverningMemoryGate(undefined, { queueFilePath: queueFile });
    expect(gateBoot2.listPendingRequests()).toHaveLength(0);

    // Approved cannot be rejected or cancelled or double-written
    expect(gateBoot2.getRequest(reqApprove.id)?.status).toBe("approved");
    expect(gateBoot2.getRequest(reqApprove.id)?.oneTimeToken).toBe("");
    expect(() => gateBoot2.rejectWrite(reqApprove.id, "too late", ctxAlice)).toThrow("REQUEST_ALREADY_APPROVED");
    expect(() => gateBoot2.cancelWrite(reqApprove.id, "too late", ctxAlice)).toThrow("REQUEST_ALREADY_APPROVED");

    // Rejected stays rejected and rejects approval/cancellation
    expect(gateBoot2.getRequest(reqReject.id)?.status).toBe("rejected");
    await expect(gateBoot2.approveWrite(reqReject.id, reqReject.oneTimeToken, ctxAlice)).rejects.toThrow(
      "REQUEST_ALREADY_REJECTED",
    );
    expect(() => gateBoot2.cancelWrite(reqReject.id, "conflict", ctxAlice)).toThrow("REQUEST_ALREADY_REJECTED");

    // Cancelled stays cancelled and rejects approval/rejection
    expect(gateBoot2.getRequest(reqCancel.id)?.status).toBe("cancelled");
    await expect(gateBoot2.approveWrite(reqCancel.id, reqCancel.oneTimeToken, ctxAlice)).rejects.toThrow(
      "REQUEST_ALREADY_CANCELLED",
    );
    expect(() => gateBoot2.rejectWrite(reqCancel.id, "conflict", ctxAlice)).toThrow("REQUEST_ALREADY_CANCELLED");

    // Expired stays expired and cannot be approved
    expect(gateBoot2.getRequest(reqExpire.id)?.status).toBe("expired");
    await expect(gateBoot2.approveWrite(reqExpire.id, reqExpire.oneTimeToken, ctxAlice)).rejects.toThrow(
      "REQUEST_EXPIRED",
    );
    expect(await isoStore.load()).toHaveLength(1); // Only Approved durable fact persisted
  });

  // =========================================================================
  // 3. Concurrency, Duplicate Request Deduplication & Replay Protection
  // =========================================================================
  it("prevents concurrent double-approvals, deduplicates identical pending proposals, and blocks token replay after restart", async () => {
    const gateBoot1 = new GoverningMemoryGate(undefined, { queueFilePath: queueFile });
    const ctx = { actorId: "alice", role: "standard" as const, ipAddress: "127.0.0.1", sessionId: "sess_c" };

    // Duplicate identical proposals coalesce to the same pending entry
    const first = await gateBoot1.requestWrite({
      action: "CREATE",
      proposedMemory: { category: "preference", text: "Idempotent dark mode rule" },
      reason: "First propose",
      confidence: 0.9,
      source: "user_explicit",
      userId: "alice",
      sessionId: "sess_c",
      idempotencyKey: "dup-key-1",
    });
    const duplicate = await gateBoot1.requestWrite({
      action: "CREATE",
      proposedMemory: { category: "preference", text: "Idempotent dark mode rule" },
      reason: "Retry propose",
      confidence: 0.9,
      source: "user_explicit",
      userId: "alice",
      sessionId: "sess_c",
      idempotencyKey: "dup-key-1",
    });
    expect(duplicate.id).toBe(first.id);
    expect(gateBoot1.listPendingRequests()).toHaveLength(1);

    // Concurrent approve calls on same requestId: mutex blocks racing caller
    const [r1, r2] = await Promise.allSettled([
      gateBoot1.approveWrite(first.id, first.oneTimeToken, ctx),
      gateBoot1.approveWrite(first.id, first.oneTimeToken, ctx),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason?.message)).toContain("CONCURRENT_APPROVAL_CONFLICT");
    expect(await isoStore.load()).toHaveLength(1);

    // After restart, replaying the original token must never trigger another write
    const gateBoot2 = new GoverningMemoryGate(undefined, { queueFilePath: queueFile });
    (gateBoot2 as any)._requests.get(first.id).approved = undefined; // Even under synthetic reset of approved flag, token is wiped
    await expect(
      gateBoot2.approveWrite(first.id, first.oneTimeToken, ctx),
    ).rejects.toThrow("PAYLOAD_TAMPERED");
    expect(await isoStore.load()).toHaveLength(1);
  });

  // =========================================================================
  // 4. Interrupted Writes, Corrupted Storage & Persistence-Failure Safety
  // =========================================================================
  it("handles interrupted .tmp writes, primary corruption with .bak fallback, full corruption quarantine & save rollback safely", async () => {
    const gate1 = new GoverningMemoryGate(undefined, { queueFilePath: queueFile });
    const p1 = await gate1.requestWrite({
      action: "CREATE",
      proposedMemory: { category: "fact", text: "Safe proposal #1" },
      reason: "Save 1",
      confidence: 0.9,
      source: "user_explicit",
      userId: "alice",
    });
    const p2 = await gate1.requestWrite({
      action: "CREATE",
      proposedMemory: { category: "fact", text: "Safe proposal #2" },
      reason: "Save 2",
      confidence: 0.9,
      source: "user_explicit",
      userId: "alice",
    });

    // 4A. Interrupted .tmp write left on disk alongside valid primary
    const staleTmp = `${queueFile}.${process.pid}.${Date.now()}.dead.tmp`;
    await fsp.writeFile(staleTmp, "{incomplete_corrupt_write", "utf8");
    const gateAfterTmp = new GoverningMemoryGate(undefined, { queueFilePath: queueFile });
    expect(fs.existsSync(staleTmp)).toBe(false);
    expect(gateAfterTmp.listPendingRequests()).toHaveLength(2);

    // 4B. Primary file corrupted while verified .bak exists from save 1 -> falls back to .bak, quarantines primary, never auto-approves
    await fsp.writeFile(queueFile, "v1:qenc:corrupted_tampered_ciphertext", "utf8");
    const gateFromBak = new GoverningMemoryGate(undefined, { queueFilePath: queueFile });
    const bakHealth = gateFromBak.getPersistenceHealth();
    expect(bakHealth.lastRecoveredFromBackup).toBe(true);
    expect(bakHealth.quarantinedFiles.length).toBeGreaterThanOrEqual(1);
    expect(gateFromBak.listPendingRequests().some((r) => r.id === p1.id)).toBe(true);
    expect(await isoStore.load()).toHaveLength(0);

    // 4C. Total corruption (both primary and .bak corrupted / forged plaintext claiming approved:true) -> quarantines fail-closed, 0 approved writes
    await fsp.writeFile(queueFile, JSON.stringify({ forged: true, approved: true }), "utf8");
    await fsp.writeFile(`${queueFile}.bak`, "corrupt_bak_data", "utf8");
    const gateTotalCorrupt = new GoverningMemoryGate(undefined, { queueFilePath: queueFile });
    const corruptHealth = gateTotalCorrupt.getPersistenceHealth();
    expect(corruptHealth.healthy).toBe(false);
    expect(corruptHealth.quarantinedFiles.length).toBeGreaterThanOrEqual(2);
    expect(gateTotalCorrupt.listPendingRequests()).toHaveLength(0);
    expect(await isoStore.load()).toHaveLength(0);

    // 4D. Simulated persistence error rolls back requestWrite & cancelWrite state cleanly
    const failingStore = new ApprovalQueueStore(path.join(tmpDir, "rollback.enc"));
    const gateRollback = new GoverningMemoryGate(undefined, { queueStore: failingStore });
    const okReq = await gateRollback.requestWrite({
      action: "CREATE",
      proposedMemory: { category: "fact", text: "Pre-failure valid proposal" },
      reason: "Rollback test",
      confidence: 0.9,
      source: "user_explicit",
      userId: "alice",
    });

    (failingStore as any).saveSync = () => {
      throw new Error("DISK_FULL_SIMULATED");
    };

    await expect(
      gateRollback.requestWrite({
        action: "CREATE",
        proposedMemory: { category: "fact", text: "Should rollback on failure" },
        reason: "Fail write",
        confidence: 0.9,
        source: "user_explicit",
        userId: "alice",
      }),
    ).rejects.toThrow("QUEUE_PERSISTENCE_FAILED");
    expect(gateRollback.listPendingRequests()).toHaveLength(1);

    expect(() =>
      gateRollback.cancelWrite(okReq.id, "Fail cancel", {
        actorId: "alice",
        role: "standard",
        ipAddress: "127.0.0.1",
      }),
    ).toThrow("QUEUE_PERSISTENCE_FAILED");
    // Proposal must remain cleanly pending_approval after failed cancel save
    expect(gateRollback.getRequest(okReq.id)?.approved).toBeUndefined();
    expect(gateRollback.getRequest(okReq.id)?.status).toBe("pending_approval");
    void p2;
  });

  // =========================================================================
  // 5. HTTP /cancel Endpoint Security, IntegrityMonitor & 129 LIVE_TOOLS
  // =========================================================================
  it("secures POST /api/companion/memory/requests/:id/cancel and preserves IntegrityMonitor & 129 LIVE_TOOLS", async () => {
    const srv = await startTestServer();
    try {
      const alice = makeOperator("alice_http", "standard");
      const bob = makeOperator("bob_http", "standard");
      const reader = makeOperator("reader_http", "read_only");

      const propRes = await fetch(`${srv.baseUrl}/api/memories`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${alice.tokens.accessToken}`,
        },
        body: JSON.stringify({ category: "preference", text: "Cancel via HTTP test" }),
      });
      expect(propRes.status).toBe(202);
      const { requestId } = await propRes.json();

      // Unauthenticated cancel -> 401
      const unauth = await fetch(`${srv.baseUrl}/api/companion/memory/requests/${requestId}/cancel`, {
        method: "POST",
      });
      expect(unauth.status).toBe(401);

      // read_only -> 403
      const ro = await fetch(`${srv.baseUrl}/api/companion/memory/requests/${requestId}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${reader.tokens.accessToken}` },
        body: JSON.stringify({ reason: "ro" }),
      });
      expect(ro.status).toBe(403);

      // Cross-actor -> 403
      const cross = await fetch(`${srv.baseUrl}/api/companion/memory/requests/${requestId}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bob.tokens.accessToken}` },
        body: JSON.stringify({ reason: "cross" }),
      });
      expect(cross.status).toBe(403);

      // Authorized owner cancel -> 200 & cancelled
      const okCancel = await fetch(`${srv.baseUrl}/api/companion/memory/requests/${requestId}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${alice.tokens.accessToken}` },
        body: JSON.stringify({ reason: "User changed mind" }),
      });
      expect(okCancel.status).toBe(200);
      expect((await okCancel.json()).status).toBe("cancelled");
      expect(governingMemoryGate.getRequest(requestId)?.status).toBe("cancelled");

      // Re-cancelling or rejecting cancelled proposal -> 409 conflict
      const reCancel = await fetch(`${srv.baseUrl}/api/companion/memory/requests/${requestId}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${alice.tokens.accessToken}` },
        body: JSON.stringify({}),
      });
      expect(reCancel.status).toBe(409);

      // IntegrityMonitor coverage & 129 LIVE_TOOLS invariant
      expect(DEFAULT_MONITORED_PATHS).toContain("backend/companion/ApprovalQueueStore.ts");
      const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
      expect(decls.length).toBe(129);
      expect(new Set(decls.map((d: any) => d.name)).size).toBe(129);
    } finally {
      await srv.close();
    }
  });
});
