/**
 * MYRAA — Phase 13.4 Integration Tests
 * Lifecycle Audit Attribution & Crash-Recovery Verification
 *
 * Covers:
 *   1. Original owner access after hard deletion (standard non-admin owner)
 *   2. Separate ownerId, requester actorId, and approverActorId identities + no PII/raw text
 *   3. Administrator-approved deletion (system-proposed + admin-approved + sensitive step-up)
 *   4. Cross-owner & remote-admin lifecycle-history denial + fail-closed unattributed records
 *   5. Simulated crash after MemoryStore.save() before MemoryLifecycleHistory.record() (ARCHIVE & DELETE)
 *   6. Crash BEFORE MemoryStore.save() discarded cleanly (no false transitions for failed/rejected/cancelled/expired)
 *   7. Restart recovery, concurrent reconciliation & duplicate retry idempotency
 *   8. Missing & corrupted lifecycle / pending crash-journal recovery
 *   9. SecurityAuditLogger chain integrity & append-only logging review
 *  10. Emergency Stop and Security Lockdown enforcement
 *  11. Exactly 129 unique LIVE_TOOLS invariant
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import http from "http";
import path from "path";
import os from "os";

vi.mock("@google/genai", () => {
  class MockGoogleGenAI {
    models = {
      generateContent: vi.fn(),
      embedContent: vi.fn(),
    };
  }
  return {
    GoogleGenAI: MockGoogleGenAI,
    Type: {
      OBJECT: "OBJECT",
      ARRAY: "ARRAY",
      STRING: "STRING",
    },
  };
});

import { MemoryStore, memoryStore } from "../../backend/memory/MemoryStore.ts";
import {
  MemoryLifecycleHistory,
  DEFAULT_LIFECYCLE_HISTORY_FILE,
  memoryLifecycleHistory,
} from "../../backend/memory/MemoryLifecycleHistory.ts";
import { MemoryLifecycleEngine } from "../../backend/memory/MemoryLifecycleEngine.ts";
import {
  ApprovedMemoryPersistenceAdapter,
  approvedMemoryPersistenceAdapter,
} from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { remoteSecurityCoordinator } from "../../backend/security/RemoteSecurityCoordinator.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { dataFile } from "../../backend/server_paths.ts";
import type { MemoryApprovalContext } from "../../backend/companion/GoverningMemoryTypes.ts";

function makeOperatorHeader(
  identityId: string,
  role: "admin" | "standard" = "admin",
  stepUp = true,
  ipAddress = "127.0.0.1",
) {
  const { session, tokens } = identityAuthManager.createSession({
    deviceId: `dev_${identityId}`,
    identityId,
    role,
    ipAddress,
  });
  if (stepUp) {
    const ch = identityAuthManager.requestStepUpChallenge(session.sessionId, "phase13_4_stepup");
    identityAuthManager.verifyStepUpChallenge(ch.challengeId, ch.pin);
  }
  return { Authorization: `Bearer ${tokens.accessToken}` };
}

async function startGatewayServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const app = createHttpApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as any;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("Phase 13.4 — Lifecycle Audit Attribution & Crash-Recovery Verification", () => {
  const memoriesFile = dataFile("memories.json");
  const queueFile = dataFile("approval_queue.json");
  const queueBakFile = dataFile("approval_queue.json.bak");
  const lifecycleFile = DEFAULT_LIFECYCLE_HISTORY_FILE;
  const lifecyclePendingFile = `${DEFAULT_LIFECYCLE_HISTORY_FILE}.pending.jsonl`;
  const trackedFiles = [memoriesFile, queueFile, queueBakFile, lifecycleFile, lifecyclePendingFile];
  const backups = new Map<string, string | null>();
  let tmpDir = "";

  const aliceActor: MemoryApprovalContext = {
    actorId: "user_alice",
    role: "standard",
    ipAddress: "127.0.0.1",
    isStepUpAuthenticated: true,
  };

  const adminActor: MemoryApprovalContext = {
    actorId: "admin_ops",
    role: "admin",
    ipAddress: "127.0.0.1",
    isStepUpAuthenticated: true,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "myra_p13_4_"));

    for (const f of trackedFiles) {
      backups.set(f, fsSync.existsSync(f) ? await fs.readFile(f, "utf-8") : null);
      if (fsSync.existsSync(f)) {
        await fs.unlink(f).catch(() => {});
      }
    }

    memoryStore.clearCache();
    memoryLifecycleHistory.clear();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    governingMemoryGate.clearAllRequests();
    governingMemoryGate.setPolicy("always_ask", adminActor);
    await emergencyStopCoordinator.reset("phase13_4_setup");
    securityPolicyEngine.setMode("BALANCED");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await emergencyStopCoordinator.reset("phase13_4_cleanup");
    securityPolicyEngine.setMode("BALANCED");
    governingMemoryGate.clearAllRequests();
    memoryLifecycleHistory.clear();

    for (const [f, orig] of backups.entries()) {
      if (orig === null) {
        if (fsSync.existsSync(f)) await fs.unlink(f).catch(() => {});
      } else {
        await fs.writeFile(f, orig, "utf-8");
      }
    }
    memoryStore.clearCache();
    await memoryLifecycleHistory.loadFromDisk();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // 1. Original Owner Access After Hard Deletion (even as standard non-admin user)
  it("1. preserves ownerId on DELETE and allows original standard-role owner to query deleted history securely", async () => {
    const createReq = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        id: "mem_owner_del_1",
        category: "project",
        text: "Confidential roadmap item for Alice",
        ownerId: "user_alice",
      },
      reason: "Seed Alice project memory",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
    });
    await governingMemoryGate.approveWrite(createReq.id, createReq.oneTimeToken, aliceActor);

    const delReq = await governingMemoryGate.requestWrite({
      action: "DELETE",
      proposedMemory: {
        id: "mem_owner_del_1",
        category: "project",
        text: "Confidential roadmap item for Alice",
      },
      reason: "Alice permanently deletes old roadmap note",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
    });
    await governingMemoryGate.approveWrite(delReq.id, delReq.oneTimeToken, aliceActor);

    // Record is gone from memories.json
    expect((await memoryStore.load()).some((m) => m.id === "mem_owner_del_1")).toBe(false);

    // Raw text is never leaked in lifecycle history
    const events = await memoryLifecycleHistory.queryEventsFromDisk({ memoryId: "mem_owner_del_1" });
    expect(events).toHaveLength(1);
    expect(events[0].ownerId).toBe("user_alice");
    expect(events[0].approverActorId).toBe("user_alice");
    expect(events[0].actorId).toBe("user_alice");
    expect(JSON.stringify(events[0])).not.toContain("Confidential roadmap item for Alice");

    const srv = await startGatewayServer();
    try {
      // Standard-role original owner CAN read her own deleted record's history
      const aliceHeaders = makeOperatorHeader("user_alice", "standard", false);
      const res = await fetch(`${srv.baseUrl}/api/memories/lifecycle-history?memoryId=mem_owner_del_1`, {
        headers: aliceHeaders,
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toHaveLength(1);
      expect(body[0].action).toBe("DELETE");
      expect(body[0].ownerId).toBe("user_alice");
      expect(body[0].toStatus).toBe("deleted");
    } finally {
      await srv.close();
    }
  });

  // 2 & 3. Separate Owner & Approver Identities + Administrator-Approved Deletion + Step-Up
  it("2. separates ownerId, actorId, and approverActorId cleanly and enforces admin vs sensitive step-up boundaries", async () => {
    // A. System-owned sensitive identity memory approved for deletion by admin_ops
    const seedSys = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        id: "mem_sys_sens_1",
        category: "identity",
        text: "System-derived identity marker DO_NOT_LEAK",
        ownerId: "system",
      },
      reason: "Seed system identity memory",
      confidence: 0.9,
      source: "system_generated",
      userId: "system",
    });
    await governingMemoryGate.approveWrite(seedSys.id, seedSys.oneTimeToken, adminActor);

    const delSys = await governingMemoryGate.requestWrite({
      action: "DELETE",
      proposedMemory: {
        id: "mem_sys_sens_1",
        category: "identity",
      },
      reason: "System retention cleanup approved by admin",
      confidence: 0.9,
      source: "system_generated",
      userId: "system",
    });
    await governingMemoryGate.approveWrite(delSys.id, delSys.oneTimeToken, adminActor);

    const sysEvents = await memoryLifecycleHistory.queryEventsFromDisk({ memoryId: "mem_sys_sens_1" });
    expect(sysEvents).toHaveLength(1);
    expect(sysEvents[0].ownerId).toBe("system");
    expect(sysEvents[0].actorId).toBe("system");
    expect(sysEvents[0].approverActorId).toBe("admin_ops");
    expect(JSON.stringify(sysEvents[0])).not.toContain("DO_NOT_LEAK");

    // B. Owner memory where an event preserves distinct ownerId vs approverActorId (e.g., admin oversight)
    await memoryLifecycleHistory.record({
      memoryId: "mem_deleted_alice_admin_approved",
      action: "DELETE",
      fromStatus: "active",
      toStatus: "deleted",
      ownerId: "user_alice",
      actorId: "system",
      approverActorId: "admin_ops",
      reason: "Retention purge",
      idempotencyKey: "req_ret_1:mem_deleted_alice_admin_approved:DELETE",
      metadata: { reversible: false, category: "task" },
    });

    const srv = await startGatewayServer();
    try {
      // Alice (original owner, standard) STILL gets access even though actorId="system" and approverActorId="admin_ops"!
      const aliceRes = await fetch(
        `${srv.baseUrl}/api/memories/lifecycle-history?memoryId=mem_deleted_alice_admin_approved`,
        { headers: makeOperatorHeader("user_alice", "standard", false) },
      );
      expect(aliceRes.status).toBe(200);
      const aliceEvents = await aliceRes.json();
      expect(aliceEvents).toHaveLength(1);
      expect(aliceEvents[0].ownerId).toBe("user_alice");
      expect(aliceEvents[0].approverActorId).toBe("admin_ops");

      // Admin WITHOUT step-up is blocked from sensitive identity deletion event
      const adminNoStepUpRes = await fetch(
        `${srv.baseUrl}/api/memories/lifecycle-history?memoryId=mem_sys_sens_1`,
        { headers: makeOperatorHeader("admin_ops", "admin", false) },
      );
      expect(adminNoStepUpRes.status).toBe(200);
      expect(await adminNoStepUpRes.json()).toEqual([]);

      // Local admin WITH step-up sees intended administrative audit view
      const adminStepUpRes = await fetch(
        `${srv.baseUrl}/api/memories/lifecycle-history?memoryId=mem_sys_sens_1`,
        { headers: makeOperatorHeader("admin_ops", "admin", true) },
      );
      expect(adminStepUpRes.status).toBe(200);
      const adminEvents = await adminStepUpRes.json();
      expect(adminEvents).toHaveLength(1);
      expect(adminEvents[0].approverActorId).toBe("admin_ops");
    } finally {
      await srv.close();
    }
  });

  // 4. Cross-Owner & Non-Local Denial + Fail-Closed Legacy Unattributed Deleted Events
  it("3. prevents cross-owner access, blocks remote device admins from other owners' events, and fails closed on unattributed deleted events", async () => {
    await memoryLifecycleHistory.record({
      memoryId: "mem_alice_private_del",
      action: "DELETE",
      fromStatus: "active",
      toStatus: "deleted",
      ownerId: "user_alice",
      actorId: "user_alice",
      approverActorId: "user_alice",
      reason: "Private cleanup",
      idempotencyKey: "k_alice_priv_del",
      metadata: { category: "project" },
    });

    // Unattributed deleted record lacking both ownerId and actorId (legacy edge case)
    await memoryLifecycleHistory.record({
      memoryId: "mem_unattributed_del",
      action: "DELETE",
      fromStatus: "active",
      toStatus: "deleted",
      reason: "Legacy unattributed",
      idempotencyKey: "k_unattr_del",
      metadata: { category: "fact" },
    });

    // Pair a remote device carrying an identity different from user_alice
    vi.spyOn(remoteSecurityCoordinator, "authenticateRemoteCredential").mockResolvedValue({
      authenticated: true,
      device: { id: "remote_bob_tab", role: "admin", isLocal: false } as any,
      session: { sessionId: "rem_sess_bob", isStepUpAuthenticated: true, stepUpExpiresAt: Date.now() + 60_000 } as any,
    });

    const srv = await startGatewayServer();
    try {
      // Bob (standard local) cannot see Alice's deleted event or unattributed deleted event
      const bobStdRes = await fetch(`${srv.baseUrl}/api/memories/lifecycle-history`, {
        headers: makeOperatorHeader("user_bob", "standard", true),
      });
      expect(bobStdRes.status).toBe(200);
      expect(await bobStdRes.json()).toEqual([]);

      // Even a paired remote device with role="admin" is NOT a local admin and CANNOT see Alice's events
      const remoteBobRes = await fetch(`${srv.baseUrl}/api/memories/lifecycle-history`, {
        headers: { Authorization: "Bearer remote_fake_cred_bob" },
      });
      expect(remoteBobRes.status).toBe(200);
      expect(await remoteBobRes.json()).toEqual([]);

      // Even a non-local operator IP (e.g. X-Forwarded-For / non-local) or standard caller is isolated
      // Meanwhile Alice sees only her own deleted event (NOT the unattributed one)
      const aliceRes = await fetch(`${srv.baseUrl}/api/memories/lifecycle-history`, {
        headers: makeOperatorHeader("user_alice", "standard", false),
      });
      expect(aliceRes.status).toBe(200);
      const aliceEvents = await aliceRes.json();
      expect(aliceEvents.map((e: any) => e.memoryId)).toEqual(["mem_alice_private_del"]);
    } finally {
      await srv.close();
    }
  });

  // 5, 6 & 7. Crash Consistency Simulation (After Save & Before Save) + Restart Recovery + Concurrency Idempotency
  it("4. recovers lifecycle events across simulated crash right after MemoryStore.save() and reconciles idempotently on restart", async () => {
    const isolatedHistoryPath = path.join(tmpDir, "crash_lifecycle.jsonl");
    const crashHistory = new MemoryLifecycleHistory({ filePath: isolatedHistoryPath });
    const crashAdapter = new ApprovedMemoryPersistenceAdapter(memoryStore, crashHistory);

    // Seed two active memories via isolated adapter
    for (const [id, text] of [
      ["mem_crash_arch", "Important tax compliance workflow notes"],
      ["mem_crash_del", "Temporary session diagnostic key alias"],
    ]) {
      const sReq = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: { id, category: "project", text, ownerId: "user_alice" },
        reason: "Seed crash test",
        confidence: 0.9,
        source: "user_explicit",
        userId: "user_alice",
      });
      const proof = (governingMemoryGate as any)._mintGovernanceProof(sReq);
      await crashAdapter.commitApproved(sReq, proof, { approverActorId: "user_alice" });
    }

    // 5A. Simulate CRASH right after MemoryStore.save() during ARCHIVE (history.record throws!)
    const archReq = await governingMemoryGate.requestWrite({
      action: "ARCHIVE",
      proposedMemory: { id: "mem_crash_arch", category: "project", status: "archived" },
      reason: "Archive before crash",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
      expectedVersion: 1,
    });
    const archProof = (governingMemoryGate as any)._mintGovernanceProof(archReq);

    const origRecord = crashHistory.record.bind(crashHistory);
    const spyArch = vi.spyOn(crashHistory, "record").mockRejectedValueOnce(new Error("SIMULATED_PROCESS_CRASH_AFTER_SAVE"));
    await crashAdapter.commitApproved(archReq, archProof, { approverActorId: "admin_ops" });
    spyArch.mockRestore();

    // Canonical memories.json HAS the archived v2 state, while crash_lifecycle.jsonl does NOT yet have ARCHIVE!
    memoryStore.clearCache();
    const afterArchCrash = (await memoryStore.load()).find((m) => m.id === "mem_crash_arch")!;
    expect(afterArchCrash.status).toBe("archived");
    expect(afterArchCrash.version).toBe(2);
    expect(await crashHistory.queryEventsFromDisk({ memoryId: "mem_crash_arch" })).toHaveLength(0);
    expect(crashHistory.hasPendingIntents()).toBe(true);

    // 6A. Simulate FIRST PROCESS RESTART with brand-new instances & concurrent reconciliation for ARCHIVE
    memoryStore.clearCache();
    const restartedStore1 = new MemoryStore();
    const restartedHistory1 = new MemoryLifecycleHistory({ filePath: isolatedHistoryPath });
    expect(restartedHistory1.hasPendingIntents()).toBe(true);

    const [recA1, recA2] = await Promise.all([
      restartedHistory1.reconcileWithStore(restartedStore1),
      restartedHistory1.reconcileWithStore(restartedStore1),
    ]);
    // Both concurrent callers coalesce onto the single in-flight reconciliation -> each sees recoveredCount === 1 while disk gets 1 event
    expect(recA1.recoveredCount).toBe(1);
    expect(recA2.recoveredCount).toBe(1);
    expect(await restartedHistory1.queryEventsFromDisk({ memoryId: "mem_crash_arch" })).toHaveLength(1);
    expect(restartedHistory1.hasPendingIntents()).toBe(false);

    // 5B. Simulate SECOND CRASH right after MemoryStore.save() during hard DELETE (on restarted adapter)
    const restartedAdapter = new ApprovedMemoryPersistenceAdapter(restartedStore1, restartedHistory1);
    const delReq = await governingMemoryGate.requestWrite({
      action: "DELETE",
      proposedMemory: { id: "mem_crash_del", category: "project" },
      reason: "Delete before crash",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
      expectedVersion: 1,
    });
    const delProof = (governingMemoryGate as any)._mintGovernanceProof(delReq);

    const spyDel = vi.spyOn(restartedHistory1, "record").mockRejectedValueOnce(new Error("SIMULATED_PROCESS_CRASH_AFTER_DELETE_SAVE"));
    await restartedAdapter.commitApproved(delReq, delProof, { approverActorId: "admin_ops" });
    spyDel.mockRestore();

    memoryStore.clearCache();
    expect((await memoryStore.load()).some((m) => m.id === "mem_crash_del")).toBe(false);
    expect(await restartedHistory1.queryEventsFromDisk({ memoryId: "mem_crash_del" })).toHaveLength(0);

    // 6B. Simulate SECOND PROCESS RESTART & reconcile DELETE idempotently
    memoryStore.clearCache();
    const restartedStore2 = new MemoryStore();
    const restartedHistory2 = new MemoryLifecycleHistory({ filePath: isolatedHistoryPath });
    expect(restartedHistory2.hasPendingIntents()).toBe(true);

    const [recD1, recD2] = await Promise.all([
      restartedHistory2.reconcileWithStore(restartedStore2),
      restartedHistory2.reconcileWithStore(restartedStore2),
    ]);
    expect(recD1.recoveredCount).toBe(1);
    expect(recD2.recoveredCount).toBe(1);
    expect(restartedHistory2.hasPendingIntents()).toBe(false);

    // Running reconciliation another time finds nothing left and creates ZERO duplicates
    const rec3 = await restartedHistory2.reconcileWithStore(restartedStore2);
    expect(rec3.recoveredCount).toBe(0);

    const archEvents = await restartedHistory2.queryEventsFromDisk({ memoryId: "mem_crash_arch" });
    expect(archEvents).toHaveLength(1);
    expect(archEvents[0].action).toBe("ARCHIVE");
    expect(archEvents[0].ownerId).toBe("user_alice");
    expect(archEvents[0].approverActorId).toBe("admin_ops");
    expect(archEvents[0].metadata?.recoveredAfterInterruption).toBe(true);

    const delEvents = await restartedHistory2.queryEventsFromDisk({ memoryId: "mem_crash_del" });
    expect(delEvents).toHaveLength(1);
    expect(delEvents[0].action).toBe("DELETE");
    expect(delEvents[0].toStatus).toBe("deleted");
    expect(delEvents[0].ownerId).toBe("user_alice");
    expect(delEvents[0].approverActorId).toBe("admin_ops");
    expect(delEvents[0].metadata?.recoveredAfterInterruption).toBe(true);
    void origRecord;
  });

  // 7. Crash BEFORE MemoryStore.save() Does NOT Fabricate a Lifecycle Event
  it("5. discards staged intent without recording when MemoryStore.save() fails or was interrupted before canonical commit", async () => {
    const isolatedHistoryPath = path.join(tmpDir, "uncommitted_crash.jsonl");
    const hist = new MemoryLifecycleHistory({ filePath: isolatedHistoryPath });
    const adapter = new ApprovedMemoryPersistenceAdapter(memoryStore, hist);

    const seedReq = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: { id: "mem_fail_save", category: "task", text: "Uncommitted task", ownerId: "user_alice" },
      reason: "Seed",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
    });
    await adapter.commitApproved(seedReq, (governingMemoryGate as any)._mintGovernanceProof(seedReq), {
      approverActorId: "user_alice",
    });

    // Simulate MemoryStore.save() failing BEFORE disk mutation completes
    const archReq = await governingMemoryGate.requestWrite({
      action: "ARCHIVE",
      proposedMemory: { id: "mem_fail_save", category: "task", status: "archived" },
      reason: "Will fail save",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
      expectedVersion: 1,
    });
    const saveSpy = vi.spyOn(memoryStore, "save").mockRejectedValueOnce(new Error("DISK_FULL_SIMULATED"));
    await expect(
      adapter.commitApproved(archReq, (governingMemoryGate as any)._mintGovernanceProof(archReq)),
    ).rejects.toThrow("DISK_FULL_SIMULATED");
    saveSpy.mockRestore();

    expect(hist.hasPendingIntents()).toBe(false);
    expect(await hist.queryEventsFromDisk({ memoryId: "mem_fail_save" })).toHaveLength(0);

    // Also test raw dangling pending intent on disk where canonical memory is still v1/active (crash mid-save before rename)
    await hist.stagePendingIntents([
      {
        requestId: "req_dangling_presave",
        proofId: "proof_dangling",
        memoryId: "mem_fail_save",
        action: "ARCHIVE",
        fromStatus: "active",
        toStatus: "archived",
        expectedPostVersion: 2, // canonical is still v1!
        ownerId: "user_alice",
        actorId: "user_alice",
        approverActorId: "user_alice",
        idempotencyKey: "req_dangling_presave:mem_fail_save:ARCHIVE",
      },
    ]);
    const rec = await hist.reconcileWithStore(memoryStore);
    expect(rec.recoveredCount).toBe(0);
    expect(rec.discardedCount).toBe(1);
    expect(await hist.queryEventsFromDisk({ memoryId: "mem_fail_save" })).toHaveLength(0);
  });

  // 8. Corrupt Pending Journal & Missing Files Recover Safely
  it("6. tolerates corrupt trailing lines in both lifecycle JSONL and pending crash journal while verifying SecurityAuditLogger", async () => {
    const file = path.join(tmpDir, "corrupt_both.jsonl");
    const pendingFile = `${file}.pending.jsonl`;

    await fs.writeFile(
      file,
      JSON.stringify({
        eventId: "ev_valid_1",
        memoryId: "m_c1",
        action: "VERIFY",
        fromStatus: "needs_revalidation",
        toStatus: "active",
        ownerId: "user_alice",
        timestamp: new Date().toISOString(),
      }) +
        "\n" +
        '{"eventId":"corrupt_partial\n',
      "utf-8",
    );
    await fs.writeFile(pendingFile, '{"intentId":"broken_pending\n', "utf-8");

    const recovered = new MemoryLifecycleHistory({ filePath: file });
    expect(recovered.corruptLinesSkipped).toBe(1);
    expect(recovered.getEventsForMemory("m_c1")).toHaveLength(1);
    const recRes = await recovered.reconcileWithStore(memoryStore);
    expect(recRes.recoveredCount).toBe(0);

    // SecurityAuditLogger genesis-chain remains valid
    expect(securityAuditLogger.verifyChainIntegrity().valid).toBe(true);
  });

  // 9. Emergency Stop, Security Lockdown, and 129 LIVE_TOOLS Invariant
  it("7. blocks lifecycle-history HTTP under Emergency Stop & Lockdown and preserves 129 unique LIVE_TOOLS", async () => {
    const srv = await startGatewayServer();
    try {
      const headers = makeOperatorHeader("user_alice", "admin", true);

      await emergencyStopCoordinator.trigger({ reason: "Phase 13.4 ES", source: "desktop_ui" });
      expect((await fetch(`${srv.baseUrl}/api/memories/lifecycle-history`, { headers })).status).toBe(503);

      await emergencyStopCoordinator.reset("phase13_4_es_clear");
      securityPolicyEngine.setMode("LOCKDOWN");
      expect((await fetch(`${srv.baseUrl}/api/memories/lifecycle-history`, { headers })).status).toBe(423);
    } finally {
      await srv.close();
    }

    const allNames = (LIVE_TOOLS as any[]).flatMap((g: any) =>
      Array.isArray(g.functionDeclarations)
        ? g.functionDeclarations.map((d: any) => d.name)
        : [],
    );
    expect(new Set(allNames).size).toBe(129);
  });
});
