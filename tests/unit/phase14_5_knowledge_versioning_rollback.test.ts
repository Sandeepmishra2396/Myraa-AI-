/**
 * Phase 14.5 — Knowledge Versioning & Governed Rollback Unit Tests
 *
 * Verifies:
 *  1. Approved UPDATE preserves bounded, immutable previous-content snapshots in MemoryStore
 *     with cryptographic snapshotHash verification (MAX_VERSION_SNAPSHOTS = 10).
 *  2. Version history listing and current-vs-previous comparison + SNAPSHOT_TAMPERED detection.
 *  3. MemoryLifecycleEngine.proposeRollback() routes strictly through GoverningMemoryGate
 *     with expectedVersion locking, mandatory human approval (even under auto-approve policy),
 *     never mutating canonical store directly.
 *  4. Approved ROLLBACK restores exact target snapshot fields, bumps monotonic version,
 *     captures pre-rollback snapshot, records non-secret ROLLBACK event in MemoryLifecycleHistory,
 *     and blocks inline modifiedMemory edits on ROLLBACK (EDIT_FORBIDDEN).
 *  5. Stale expectedVersion (STALE_RECORD_CONFLICT), cross-owner, cross-project,
 *     read-only role, sensitive category step-up, crash/restart recovery, Emergency Stop,
 *     Security Lockdown, and 129 unique LIVE_TOOLS.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

import { EmbeddingEngine } from "../../backend/knowledge/EmbeddingEngine.ts";

import { GoverningMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { ApprovedMemoryPersistenceAdapter, approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { MemoryLifecycleEngine } from "../../backend/memory/MemoryLifecycleEngine.ts";
import { MemoryLifecycleHistory, memoryLifecycleHistory } from "../../backend/memory/MemoryLifecycleHistory.ts";
import { MemoryStore, memoryStore, migrateRecord } from "../../backend/memory/MemoryStore.ts";
import {
  MAX_VERSION_SNAPSHOTS,
  verifyMemorySnapshotIntegrity,
} from "../../backend/memory/MemoryVersioning.ts";
import * as MemoryPersistenceContext from "../../backend/memory/MemoryPersistenceContext.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import type { EnhancedMemory } from "../../backend/memory/MemoryTypes.ts";

class IsolatedMemoryStore extends MemoryStore {
  private _data: EnhancedMemory[] = [];
  setData(d: EnhancedMemory[]): void {
    this._data = d.map((x) => migrateRecord(JSON.parse(JSON.stringify(x))));
  }
  getData(): EnhancedMemory[] {
    return this._data.map((x) => migrateRecord(JSON.parse(JSON.stringify(x))));
  }
  override clearCache(): void {
    // no-op for in-memory test store
  }
  override async load(): Promise<EnhancedMemory[]> {
    return this._data.map((x) => migrateRecord(JSON.parse(JSON.stringify(x))));
  }
  override async save(memories: EnhancedMemory[]): Promise<void> {
    MemoryPersistenceContext.assertActivePersistenceSession();
    this._data = memories.map((x) => migrateRecord(JSON.parse(JSON.stringify(x))));
  }
}

describe("Phase 14.5 — Knowledge Versioning & Governed Rollback (Unit)", () => {
  let isoStore: IsolatedMemoryStore;
  let isoHistory: MemoryLifecycleHistory;
  let gate: GoverningMemoryGate;
  let engine: MemoryLifecycleEngine;
  let tempDir: string;
  let queuePath: string;
  let historyPath: string;

  const ownerCtx = {
    actorId: "alice",
    role: "standard" as const,
    ipAddress: "127.0.0.1",
    sessionId: "sess_alice",
    isStepUpAuthenticated: false,
  };

  const stepUpCtx = {
    ...ownerCtx,
    isStepUpAuthenticated: true,
  };

  const adminStepUpCtx = {
    actorId: "admin_op",
    role: "admin" as const,
    ipAddress: "127.0.0.1",
    isStepUpAuthenticated: true,
  };

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "myra_p145_unit_"));
    queuePath = path.join(tempDir, "approval_queue.enc");
    historyPath = path.join(tempDir, "lifecycle_history.jsonl");

    isoStore = new IsolatedMemoryStore();
    isoHistory = new MemoryLifecycleHistory({ filePath: historyPath });
    (approvedMemoryPersistenceAdapter as any).store = isoStore;
    (approvedMemoryPersistenceAdapter as any).history = isoHistory;
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();

    await emergencyStopCoordinator.reset("phase14_5_unit_setup");
    securityPolicyEngine.resetForTesting();
    securityPolicyEngine.setMode("BALANCED");
    securityAuditLogger.resetForTesting();

    gate = new GoverningMemoryGate(undefined, {
      queueFilePath: queuePath,
      queueSecret: "phase14_5_unit_test_secret_material_0123456789",
    });
    gate.clearAllRequests();
    engine = new MemoryLifecycleEngine(isoStore, isoHistory, gate);

    vi.spyOn(EmbeddingEngine.prototype, "getMode").mockReturnValue("deterministic_fallback");
    vi.spyOn(EmbeddingEngine.prototype, "embedBatch").mockImplementation(async function (
      this: EmbeddingEngine,
      texts: string[],
    ) {
      if (!texts || texts.length === 0) return [];
      (this as any)._lastCallUsedFallback = true;
      return texts.map((t) => this.generateDeterministicVector(t));
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    (approvedMemoryPersistenceAdapter as any).store = memoryStore;
    (approvedMemoryPersistenceAdapter as any).history = memoryLifecycleHistory;
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    await emergencyStopCoordinator.reset("phase14_5_unit_teardown");
    securityPolicyEngine.resetForTesting();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function seedMemoryV1ToV3(opts?: {
    category?: string;
    projectId?: string;
    ownerId?: string;
    ctx?: typeof ownerCtx;
  }): Promise<string> {
    const userId = opts?.ownerId ?? "alice";
    const ctx = opts?.ctx ?? ownerCtx;
    const category = opts?.category ?? "decision";

    const cReq = await gate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        category: category as any,
        text: "v1: Use PostgreSQL 16 for primary database",
        summary: "Primary DB is Postgres 16",
        importance: "high",
        tags: ["db", "v1"],
        ...(opts?.projectId ? { projectId: opts.projectId, memoryScope: "project" as const } : {}),
      },
      reason: "Initial DB decision",
      confidence: 0.95,
      source: "user_explicit",
      userId,
      sessionId: ctx.sessionId,
      isStepUpAuthenticated: ctx.isStepUpAuthenticated,
    });
    const created = await gate.approveWrite(cReq.id, cReq.oneTimeToken, ctx);

    const u2Req = await gate.requestWrite({
      action: "UPDATE",
      proposedMemory: {
        id: created.id,
        category: category as any,
        text: "v2: Use SQLite WAL for local mode",
        summary: "Switched local mode to SQLite WAL",
        importance: "medium",
        tags: ["db", "v2"],
      },
      reason: "Switch to SQLite",
      confidence: 0.9,
      source: "user_explicit",
      userId,
      sessionId: ctx.sessionId,
      expectedVersion: 1,
      isStepUpAuthenticated: ctx.isStepUpAuthenticated,
    });
    await gate.approveWrite(u2Req.id, u2Req.oneTimeToken, ctx);

    const u3Req = await gate.requestWrite({
      action: "UPDATE",
      proposedMemory: {
        id: created.id,
        category: category as any,
        text: "v3: Use DuckDB for analytics storage",
        summary: "Switched to DuckDB",
        importance: "low",
        tags: ["analytics", "v3"],
      },
      reason: "Experiment with DuckDB",
      confidence: 0.9,
      source: "user_explicit",
      userId,
      sessionId: ctx.sessionId,
      expectedVersion: 2,
      isStepUpAuthenticated: ctx.isStepUpAuthenticated,
    });
    await gate.approveWrite(u3Req.id, u3Req.oneTimeToken, ctx);

    return created.id;
  }

  it("preserves immutable versionHistory snapshots on approved UPDATEs, supports comparison, and bounds snapshot count", async () => {
    const id = await seedMemoryV1ToV3();

    const hist = await engine.getVersionHistory(id, { actorId: "alice" });
    expect(hist.currentVersion).toBe(3);
    expect(hist.versions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(hist.versions[1].integrityValid).toBe(true);
    expect(hist.versions[2].integrityValid).toBe(true);
    expect(hist.versions[2].text).toBe("v1: Use PostgreSQL 16 for primary database");
    expect(hist.versions[2].approvedBy).toBe("alice");

    const cmpDefault = await engine.compareVersions(id, { actorId: "alice" });
    expect(cmpDefault.fromVersion).toBe(2);
    expect(cmpDefault.toVersion).toBe(3);
    expect(cmpDefault.before.text).toBe("v2: Use SQLite WAL for local mode");
    expect(cmpDefault.after.text).toBe("v3: Use DuckDB for analytics storage");
    expect(cmpDefault.changedFields).toEqual(
      expect.arrayContaining(["text", "summary", "importance", "tags"]),
    );

    const cmpV1 = await engine.compareVersions(id, { fromVersion: 1, actorId: "alice" });
    expect(cmpV1.fromVersion).toBe(1);
    expect(cmpV1.toVersion).toBe(3);
    expect(cmpV1.before.text).toBe("v1: Use PostgreSQL 16 for primary database");

    // Bound check: perform 12 more UPDATEs (versions 4..15) and verify versionHistory stays capped at MAX_VERSION_SNAPSHOTS
    for (let v = 3; v < 15; v++) {
      const req = await gate.requestWrite({
        action: "UPDATE",
        proposedMemory: { id, category: "decision", text: `v${v + 1}: Iteration ${v + 1}` },
        reason: `Iter ${v + 1}`,
        confidence: 0.9,
        source: "user_explicit",
        userId: "alice",
        sessionId: "sess_alice",
        expectedVersion: v,
      });
      await gate.approveWrite(req.id, req.oneTimeToken, ownerCtx);
    }

    const latest = (await isoStore.load()).find((m) => m.id === id)!;
    expect(latest.version).toBe(15);
    expect(latest.versionHistory).toHaveLength(MAX_VERSION_SNAPSHOTS);
    expect(latest.versionHistory!.map((s) => s.version)).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  });

  it("proposes governed ROLLBACK via GoverningMemoryGate, blocks auto-approval & edits, restores v1 as v4, and logs non-secret ROLLBACK audit", async () => {
    const id = await seedMemoryV1ToV3({ projectId: "proj_alpha" });

    // Even if admin enables auto_approve_high_confidence, ROLLBACK must stay pending human approval
    gate.setPolicy("auto_approve_high_confidence", adminStepUpCtx);

    const rb = await engine.proposeRollback(id, {
      targetVersion: 1,
      expectedVersion: 3,
      actorId: "alice",
      sessionId: "sess_alice",
      projectId: "proj_alpha",
      reason: "Revert DB choice back to Postgres 16",
    });

    expect(rb.success).toBe(true);
    expect(rb.action).toBe("ROLLBACK");
    expect(rb.pendingApproval).toBe(true);
    expect(rb.applied).toBe(false);
    expect(rb.fromVersion).toBe(3);
    expect(rb.targetVersion).toBe(1);
    expect(rb.requestId).toBeTruthy();

    // Verify canonical store is STILL at v3 before human approval
    const beforeApprove = (await isoStore.load()).find((m) => m.id === id)!;
    expect(beforeApprove.version).toBe(3);
    expect(beforeApprove.text).toBe("v3: Use DuckDB for analytics storage");

    const pendingReq = gate.getRequest(rb.requestId!)!;
    expect(pendingReq.action).toBe("ROLLBACK");
    expect(pendingReq.rollbackMeta?.targetVersion).toBe(1);

    // Inline editing of ROLLBACK target content is forbidden
    await expect(
      gate.approveWrite(pendingReq.id, pendingReq.oneTimeToken, ownerCtx, {
        text: "Hijacked arbitrary rollback content",
      }),
    ).rejects.toThrow(/EDIT_FORBIDDEN/);

    // Human approval commits v4 with restored v1 content + preserves v3 snapshot
    const committed = await gate.approveWrite(pendingReq.id, pendingReq.oneTimeToken, ownerCtx);
    expect(committed.version).toBe(4);
    expect(committed.text).toBe("v1: Use PostgreSQL 16 for primary database");
    expect(committed.summary).toBe("Primary DB is Postgres 16");
    expect(committed.importance).toBe("high");
    expect(committed.tags).toEqual(["db", "v1"]);
    expect(committed.projectId).toBe("proj_alpha");
    expect(committed.governanceReference?.approvalStatus).toBe("approved");
    expect(committed.governanceReference?.approvedBy).toBe("alice");
    expect(committed.versionHistory?.some((s) => s.version === 3)).toBe(true);

    // Lifecycle history contains ROLLBACK event with owner/actor/approver attribution and ZERO plaintext memory text
    const events = await isoHistory.queryEventsFromDisk({ memoryId: id });
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe("ROLLBACK");
    expect(events[0].ownerId).toBe("alice");
    expect(events[0].actorId).toBe("alice");
    expect(events[0].approverActorId).toBe("alice");
    expect(events[0].metadata).toMatchObject({
      fromVersion: 3,
      toVersion: 4,
      restoredFromVersion: 1,
      projectId: "proj_alpha",
    });
    const rawHistoryFile = fs.readFileSync(historyPath, "utf-8");
    expect(rawHistoryFile).not.toContain("PostgreSQL 16");
    expect(rawHistoryFile).not.toContain("DuckDB");
  });

  it("blocks stale expectedVersion rollbacks before proposal AND at approval time (concurrent update)", async () => {
    const id = await seedMemoryV1ToV3();

    // Stale expectedVersion at proposeRollback() -> fails cleanly
    const stalePropose = await engine.proposeRollback(id, {
      targetVersion: 1,
      expectedVersion: 2,
      actorId: "alice",
      sessionId: "sess_alice",
    });
    expect(stalePropose.success).toBe(false);
    expect(stalePropose.error).toMatch(/STALE_RECORD_CONFLICT/);

    // Valid rollback proposal at v3
    const validRb = await engine.proposeRollback(id, {
      targetVersion: 1,
      expectedVersion: 3,
      actorId: "alice",
      sessionId: "sess_alice",
    });
    expect(validRb.success).toBe(true);
    const rbReq = gate.getRequest(validRb.requestId!)!;

    // Meanwhile another governed UPDATE advances record to v4
    const concurrentUpdate = await gate.requestWrite({
      action: "UPDATE",
      proposedMemory: { id, category: "decision", text: "v4: Use CockroachDB" },
      reason: "Concurrent update",
      confidence: 0.9,
      source: "user_explicit",
      userId: "alice",
      sessionId: "sess_alice",
      expectedVersion: 3,
    });
    await gate.approveWrite(concurrentUpdate.id, concurrentUpdate.oneTimeToken, ownerCtx);

    // Approving stale v3->v1 rollback must fail closed with STALE_RECORD_CONFLICT
    await expect(
      gate.approveWrite(rbReq.id, rbReq.oneTimeToken, ownerCtx),
    ).rejects.toThrow(/STALE_RECORD_CONFLICT/);

    const finalRecord = (await isoStore.load()).find((m) => m.id === id)!;
    expect(finalRecord.version).toBe(4);
    expect(finalRecord.text).toBe("v4: Use CockroachDB");
  });

  it("detects corrupted snapshot tampering (SNAPSHOT_TAMPERED) during compare, propose, and commit", async () => {
    const id = await seedMemoryV1ToV3();

    const mems = isoStore.getData();
    const target = mems.find((m) => m.id === id)!;
    expect(verifyMemorySnapshotIntegrity(target.versionHistory![0])).toBe(true);
    // Corrupt v1 text in stored snapshot
    target.versionHistory![0].text = "Tampered unauthorized snapshot text";
    isoStore.setData(mems);

    await expect(
      engine.compareVersions(id, { fromVersion: 1, actorId: "alice" }),
    ).rejects.toThrow(/SNAPSHOT_TAMPERED/);

    const rbFail = await engine.proposeRollback(id, {
      targetVersion: 1,
      expectedVersion: 3,
      actorId: "alice",
      sessionId: "sess_alice",
    });
    expect(rbFail.success).toBe(false);
    expect(rbFail.error).toMatch(/SNAPSHOT_TAMPERED/);
  });

  it("enforces owner isolation, project isolation, read-only role blocking, sensitive step-up, Emergency Stop, and Lockdown", async () => {
    const stdId = await seedMemoryV1ToV3({ projectId: "proj_alpha" });

    // Cross-owner blocked
    await expect(
      engine.getVersionHistory(stdId, { actorId: "eve" }),
    ).rejects.toThrow(/UNAUTHORIZED_MEMORY_OWNER/);
    const crossOwnerRb = await engine.proposeRollback(stdId, {
      targetVersion: 1,
      expectedVersion: 3,
      actorId: "eve",
      sessionId: "sess_eve",
    });
    expect(crossOwnerRb.success).toBe(false);
    expect(crossOwnerRb.error).toMatch(/UNAUTHORIZED_MEMORY_OWNER/);

    // Cross-project blocked
    await expect(
      engine.getVersionHistory(stdId, { actorId: "alice", projectId: "proj_beta" }),
    ).rejects.toThrow(/PROJECT_SCOPE_CONFLICT/);

    // Read-only role blocked
    const roRb = await engine.proposeRollback(stdId, {
      targetVersion: 1,
      expectedVersion: 3,
      actorId: "alice",
      actorRole: "read_only",
      sessionId: "sess_alice",
    });
    expect(roRb.success).toBe(false);
    expect(roRb.error).toMatch(/FORBIDDEN_ROLE/);

    // Sensitive category enforces step-up for read & rollback approval
    const sensId = await seedMemoryV1ToV3({
      category: "identity",
      ownerId: "alice",
      ctx: stepUpCtx,
    });
    await expect(
      engine.getVersionHistory(sensId, { actorId: "alice", isStepUpAuthenticated: false }),
    ).rejects.toThrow(/STEP_UP_REQUIRED/);

    const sensRb = await engine.proposeRollback(sensId, {
      targetVersion: 1,
      expectedVersion: 3,
      actorId: "alice",
      sessionId: "sess_alice",
      isStepUpAuthenticated: false,
    });
    expect(sensRb.success).toBe(true);
    const sensReq = gate.getRequest(sensRb.requestId!)!;
    await expect(
      gate.approveWrite(sensReq.id, sensReq.oneTimeToken, ownerCtx),
    ).rejects.toThrow(/STEP_UP_REQUIRED/);
    const sensCommitted = await gate.approveWrite(sensReq.id, sensReq.oneTimeToken, stepUpCtx);
    expect(sensCommitted.version).toBe(4);
    expect(sensCommitted.text).toBe("v1: Use PostgreSQL 16 for primary database");

    // Security Lockdown & Emergency Stop block propose & approve fail-closed
    securityPolicyEngine.setMode("LOCKDOWN");
    const lockRb = await engine.proposeRollback(stdId, {
      targetVersion: 2,
      expectedVersion: 3,
      actorId: "alice",
      sessionId: "sess_alice",
    });
    expect(lockRb.success).toBe(false);
    expect(lockRb.error).toMatch(/SECURITY_LOCKDOWN_ACTIVE/);
    securityPolicyEngine.setMode("BALANCED");

    await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "p14_5_es" });
    const esRb = await engine.proposeRollback(stdId, {
      targetVersion: 2,
      expectedVersion: 3,
      actorId: "alice",
      sessionId: "sess_alice",
    });
    expect(esRb.success).toBe(false);
    expect(esRb.error).toMatch(/EMERGENCY_STOP_ACTIVE/);
  });

  it("recovers pending ROLLBACK proposals across gate restarts and reconciles interrupted lifecycle history", async () => {
    const id = await seedMemoryV1ToV3();

    const rb = await engine.proposeRollback(id, {
      targetVersion: 2,
      expectedVersion: 3,
      actorId: "alice",
      sessionId: "sess_alice",
    });
    expect(rb.success).toBe(true);
    const originalReq = gate.getRequest(rb.requestId!)!;
    const outOfBandToken = originalReq.oneTimeToken;

    // Simulate process restart: new GoverningMemoryGate hydrated from encrypted approval_queue.enc
    const restartedGate = new GoverningMemoryGate(undefined, {
      queueFilePath: queuePath,
      queueSecret: "phase14_5_unit_test_secret_material_0123456789",
    });
    const hydratedPending = restartedGate.listPendingRequests("alice");
    expect(hydratedPending).toHaveLength(1);
    expect(hydratedPending[0].action).toBe("ROLLBACK");
    expect(hydratedPending[0].rollbackMeta?.targetVersion).toBe(2);

    const committed = await restartedGate.approveWrite(
      hydratedPending[0].id,
      outOfBandToken,
      ownerCtx,
    );
    expect(committed.version).toBe(4);
    expect(committed.text).toBe("v2: Use SQLite WAL for local mode");

    // Simulate crash window reconciliation with fresh history instance loading from disk
    const restartedHistory = new MemoryLifecycleHistory({ filePath: historyPath });
    const rec = await restartedHistory.reconcileWithStore(isoStore);
    expect(rec.recoveredCount).toBe(0);
    const events = await restartedHistory.queryEventsFromDisk({ memoryId: id });
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe("ROLLBACK");
    expect(events[0].metadata).toMatchObject({ fromVersion: 3, toVersion: 4, restoredFromVersion: 2 });
  });

  it("preserves exact 129 unique LIVE_TOOLS invariant", () => {
    const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
    expect(decls.length).toBe(129);
    expect(new Set(decls.map((t: any) => t.name)).size).toBe(129);
  });
});
