/**
 * Phase 14.5 — Knowledge Versioning & Governed Rollback Integration Tests
 *
 * Tests HTTP REST API + GoverningMemoryGate + ApprovedMemoryPersistenceAdapter + UI SSR:
 *  1. POST /api/memories -> approve (v1) -> PATCH /api/memories/:id -> approve (v2 & v3)
 *  2. GET /api/memories/:id/versions & GET /api/memories/:id/versions/compare
 *  3. POST /api/memories/:id/rollback returns 202 pending_approval (action: "ROLLBACK"),
 *     never mutating canonical memory until approved via MemoryApprovalDashboard workflow.
 *  4. POST /api/brain/learn supports rollback with explicit memoryId while keeping
 *     underspecified "Rollback my last learned rule" safely non-mutating.
 *  5. Enforces auth (401), RBAC read_only (403), spoofed trust rejection (403),
 *     cross-owner & cross-project rejection (403), stale expectedVersion (409),
 *     sensitive step-up (403 -> PIN -> 200), Emergency Stop (503), and Security Lockdown (423).
 *  6. MemoryApprovalDashboard SSR renders ROLLBACK badge and Current vs Target comparison cleanly.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import os from "os";
import path from "path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { memoryLifecycleHistory } from "../../backend/memory/MemoryLifecycleHistory.ts";
import * as MemoryPersistenceContext from "../../backend/memory/MemoryPersistenceContext.ts";
import { MemoryStore, memoryStore, migrateRecord } from "../../backend/memory/MemoryStore.ts";
import { memoryManager } from "../../backend/memory/MemoryManager.ts";
import { projectStore } from "../../backend/projects/ProjectStore.ts";
import type { EnhancedMemory } from "../../backend/memory/MemoryTypes.ts";
import {
  MemoryApprovalDashboard,
  fetchPendingMemoryProposalsWorkflow,
  approveMemoryProposalWorkflow,
  verifyStepUpChallengeWorkflow,
  type PendingMemoryProposal,
} from "../../frontend/components/memory/MemoryApprovalDashboard.tsx";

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
  role: "admin" | "standard" | "read_only" | "guest" = "standard",
) {
  return identityAuthManager.createSession({
    identityId,
    role,
    ipAddress: "127.0.0.1",
    deviceId: "local_desktop",
  });
}

function makeRelativeFetch(baseUrl: string): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = raw.startsWith("/") ? `${baseUrl}${raw}` : raw;
    return fetch(url, init);
  };
}

describe("Phase 14.5 — Knowledge Versioning & Governed Rollback (Integration)", () => {
  let isoStore: IsolatedMemoryStore;

  beforeEach(async () => {
    isoStore = new IsolatedMemoryStore();
    (approvedMemoryPersistenceAdapter as any).store = isoStore;
    (approvedMemoryPersistenceAdapter as any).history = memoryLifecycleHistory;
    (memoryManager as any)._store = isoStore;
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();

    await emergencyStopCoordinator.reset("phase14_5_int_setup");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    securityPolicyEngine.setMode("BALANCED");
    securityAuditLogger.resetForTesting();
    governingMemoryGate.clearAllRequests();
    memoryLifecycleHistory.clear();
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
    await emergencyStopCoordinator.reset("phase14_5_int_teardown");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    governingMemoryGate.clearAllRequests();
    memoryLifecycleHistory.clear();
    projectStore.clearCache();
  });

  it("supports end-to-end versioned UPDATEs, /versions, /versions/compare, governed /rollback -> approve, and lifecycle audit", async () => {
    const srv = await startTestServer();
    try {
      const alice = makeOperator("alice", "standard");
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.tokens.accessToken}`,
      };
      const relFetch = makeRelativeFetch(srv.baseUrl);

      // 1. Create memory (v1) via governed POST /api/memories + approve
      const createRes = await fetch(`${srv.baseUrl}/api/memories`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          category: "decision",
          text: "v1: Deploy backend to Fly.io",
          importance: "high",
          source: "user_explicit",
        }),
      });
      expect(createRes.status).toBe(202);
      const cBody = await createRes.json();
      const cApprove = await approveMemoryProposalWorkflow({
        requestId: cBody.requestId,
        authHeaders: { Authorization: `Bearer ${alice.tokens.accessToken}` },
        fetchFn: relFetch,
      });
      expect(cApprove.approved).toBe(true);
      const memId = cApprove.memory.id;

      // 2. Update v1 -> v2 and v2 -> v3
      for (const nextText of ["v2: Deploy backend to Render", "v3: Deploy backend to Railway"]) {
        const patchRes = await fetch(`${srv.baseUrl}/api/memories/${memId}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ text: nextText }),
        });
        expect(patchRes.status).toBe(202);
        const pBody = await patchRes.json();
        const pApprove = await approveMemoryProposalWorkflow({
          requestId: pBody.requestId,
          authHeaders: { Authorization: `Bearer ${alice.tokens.accessToken}` },
          fetchFn: relFetch,
        });
        expect(pApprove.approved).toBe(true);
      }

      // 3. List versions
      const verRes = await fetch(`${srv.baseUrl}/api/memories/${memId}/versions`, { headers });
      expect(verRes.status).toBe(200);
      const verData = await verRes.json();
      expect(verData.currentVersion).toBe(3);
      expect(verData.versions.map((v: any) => v.version)).toEqual([3, 2, 1]);

      // 4. Compare v1 vs current (v3)
      const cmpRes = await fetch(
        `${srv.baseUrl}/api/memories/${memId}/versions/compare?fromVersion=1`,
        { headers },
      );
      expect(cmpRes.status).toBe(200);
      const cmpData = await cmpRes.json();
      expect(cmpData.before.text).toBe("v1: Deploy backend to Fly.io");
      expect(cmpData.after.text).toBe("v3: Deploy backend to Railway");
      expect(cmpData.changedFields).toContain("text");

      // 5. Propose rollback to v1 -> 202 pending_approval (no direct store write yet)
      const rbRes = await fetch(`${srv.baseUrl}/api/memories/${memId}/rollback`, {
        method: "POST",
        headers,
        body: JSON.stringify({ targetVersion: 1, expectedVersion: 3, reason: "Operator requested version rollback" }),
      });
      expect(rbRes.status).toBe(202);
      const rbBody = await rbRes.json();
      expect(rbBody.status).toBe("pending_approval");
      expect(rbBody.action).toBe("ROLLBACK");
      expect(isoStore.getData().find((m) => m.id === memId)?.version).toBe(3);

      // Pending request includes targetPreview for Current Stored Record (v3)
      const pendingList = await fetchPendingMemoryProposalsWorkflow({
        authHeaders: { Authorization: `Bearer ${alice.tokens.accessToken}` },
        fetchFn: relFetch,
      });
      const pendingRb = pendingList.proposals.find((p) => p.id === rbBody.requestId)!;
      expect(pendingRb.action).toBe("ROLLBACK");
      expect(pendingRb.targetPreview?.text).toBe("v3: Deploy backend to Railway");
      expect(pendingRb.rollbackMeta?.targetVersion).toBe(1);

      // 6. Approve rollback -> commits v4 with v1 content
      const rbApprove = await approveMemoryProposalWorkflow({
        requestId: rbBody.requestId,
        authHeaders: { Authorization: `Bearer ${alice.tokens.accessToken}` },
        fetchFn: relFetch,
      });
      expect(rbApprove.ok).toBe(true);
      expect(rbApprove.approved).toBe(true);
      expect(rbApprove.memory.version).toBe(4);
      expect(rbApprove.memory.text).toBe("v1: Deploy backend to Fly.io");

      // 7. Lifecycle history shows ROLLBACK audit event without leaking text
      const lcRes = await fetch(`${srv.baseUrl}/api/memories/lifecycle-history?memoryId=${memId}`, {
        headers,
      });
      expect(lcRes.status).toBe(200);
      const lcEvents = await lcRes.json();
      expect(lcEvents).toHaveLength(1);
      expect(lcEvents[0].action).toBe("ROLLBACK");
      expect(lcEvents[0].metadata).toMatchObject({
        fromVersion: 3,
        toVersion: 4,
        restoredFromVersion: 1,
      });
      expect(JSON.stringify(lcEvents)).not.toContain("Deploy backend");
      expect(JSON.stringify(lcEvents)).not.toContain("Fly.io");
      expect(JSON.stringify(lcEvents)).not.toContain("Railway");
    } finally {
      await srv.close();
    }
  });

  it("enforces project authorization on /versions, /versions/compare, and /rollback", async () => {
    const srv = await startTestServer();
    const prevProjects = await projectStore.load();
    try {
      const alice = makeOperator("alice_proj", "standard");
      const aliceHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.tokens.accessToken}`,
      };
      const proj1 = {
        id: "proj_alpha_145_id",
        name: "proj_alpha_145",
        ownerId: "alice_proj",
        rootPath: path.join(os.tmpdir(), "proj_alpha_145_id"),
        type: "node_typescript" as const,
        primaryLanguage: "TypeScript",
        frameworks: ["Vitest"],
        summary: "Project Alpha 14.5",
        tasks: [],
      };
      const proj2 = {
        id: "proj_beta_145_id",
        name: "proj_beta_145",
        ownerId: "alice_proj",
        rootPath: path.join(os.tmpdir(), "proj_beta_145_id"),
        type: "node_typescript" as const,
        primaryLanguage: "TypeScript",
        frameworks: ["Vitest"],
        summary: "Project Beta 14.5",
        tasks: [],
      };
      await projectStore.save({ activeProjectId: proj1.id, projects: [proj1, proj2] });

      const cReq = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          category: "project",
          text: "v1: Project Alpha uses Vitest",
          projectId: proj1.name,
          memoryScope: "project",
        },
        reason: "Init",
        confidence: 0.9,
        source: "user_explicit",
        userId: "alice_proj",
      });
      const v1 = await governingMemoryGate.approveWrite(cReq.id, cReq.oneTimeToken, {
        actorId: "alice_proj",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      const uReq = await governingMemoryGate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id: v1.id,
          category: "project",
          text: "v2: Project Alpha uses Vitest + Playwright",
          projectId: proj1.name,
          memoryScope: "project",
        },
        reason: "Update",
        confidence: 0.9,
        source: "user_explicit",
        userId: "alice_proj",
        expectedVersion: 1,
      });
      await governingMemoryGate.approveWrite(uReq.id, uReq.oneTimeToken, {
        actorId: "alice_proj",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      expect(
        (await fetch(`${srv.baseUrl}/api/memories/${v1.id}/versions?projectId=${proj1.id}`, { headers: aliceHeaders })).status,
      ).toBe(200);
      expect(
        (await fetch(`${srv.baseUrl}/api/memories/${v1.id}/versions?projectId=${proj2.id}`, { headers: aliceHeaders })).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${srv.baseUrl}/api/memories/${v1.id}/versions/compare?fromVersion=1&projectId=${proj2.id}`, {
            headers: aliceHeaders,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${srv.baseUrl}/api/memories/${v1.id}/rollback`, {
            method: "POST",
            headers: aliceHeaders,
            body: JSON.stringify({ targetVersion: 1, expectedVersion: 2, projectId: proj2.id }),
          })
        ).status,
      ).toBe(403);
    } finally {
      await projectStore.save(prevProjects);
      projectStore.clearCache();
      await srv.close();
    }
  });

  it("enforces stale versions (409), spoofed trust (403), cross-owner (403), sensitive step-up (403 -> PIN -> 200), ES (503) and Lockdown (423)", async () => {
    const srv = await startTestServer();
    try {
      const alice = makeOperator("alice_sec", "standard");
      const eve = makeOperator("eve_sec", "standard");
      const ro = makeOperator("ro_sec", "read_only");
      const aliceHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.tokens.accessToken}`,
      };
      const relFetch = makeRelativeFetch(srv.baseUrl);

      // Seed a sensitive identity memory with v1 snapshot directly at v2
      const memId = "mem-sens-rb-1";
      const createSens = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          category: "identity",
          text: "v1: Preferred name is Alice",
        },
        reason: "Identity",
        confidence: 0.95,
        source: "user_explicit",
        userId: "alice_sec",
      });
      const stepAdmin = makeOperator("alice_sec_su", "standard");
      const savedV1 = await governingMemoryGate.approveWrite(createSens.id, createSens.oneTimeToken, {
        actorId: "alice_sec",
        role: "standard",
        ipAddress: "127.0.0.1",
        isStepUpAuthenticated: true,
      });
      const updSens = await governingMemoryGate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id: savedV1.id,
          category: "identity",
          text: "v2: Preferred name is Alice K.",
        },
        reason: "Update",
        confidence: 0.95,
        source: "user_explicit",
        userId: "alice_sec",
        expectedVersion: 1,
      });
      await governingMemoryGate.approveWrite(updSens.id, updSens.oneTimeToken, {
        actorId: "alice_sec",
        role: "standard",
        ipAddress: "127.0.0.1",
        isStepUpAuthenticated: true,
      });

      const targetId = savedV1.id;

      // Unauthenticated -> 401
      expect((await fetch(`${srv.baseUrl}/api/memories/${targetId}/versions`)).status).toBe(401);

      // Sensitive versions without step-up -> 403
      expect(
        (await fetch(`${srv.baseUrl}/api/memories/${targetId}/versions`, { headers: aliceHeaders })).status,
      ).toBe(403);

      // Cross-owner rollback -> 403
      expect(
        (
          await fetch(`${srv.baseUrl}/api/memories/${targetId}/rollback`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${eve.tokens.accessToken}`,
            },
            body: JSON.stringify({ targetVersion: 1 }),
          })
        ).status,
      ).toBe(403);

      // Read-only rollback -> 403
      expect(
        (
          await fetch(`${srv.baseUrl}/api/memories/${targetId}/rollback`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${ro.tokens.accessToken}`,
            },
            body: JSON.stringify({ targetVersion: 1 }),
          })
        ).status,
      ).toBe(403);

      // Spoofed trust flag -> 403
      expect(
        (
          await fetch(`${srv.baseUrl}/api/memories/${targetId}/rollback`, {
            method: "POST",
            headers: aliceHeaders,
            body: JSON.stringify({ targetVersion: 1, approved: true }),
          })
        ).status,
      ).toBe(403);

      // Stale expectedVersion -> 409
      expect(
        (
          await fetch(`${srv.baseUrl}/api/memories/${targetId}/rollback`, {
            method: "POST",
            headers: aliceHeaders,
            body: JSON.stringify({ targetVersion: 1, expectedVersion: 1 }),
          })
        ).status,
      ).toBe(409);

      // Propose rollback via /api/brain/learn with explicit memoryId -> 202 pending_approval
      const learnRbRes = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({
          utterance: "Rollback this memory to previous version",
          memoryId: targetId,
          targetVersion: 1,
        }),
      });
      expect(learnRbRes.status).toBe(202);
      const learnRbBody = await learnRbRes.json();
      expect(learnRbBody.action).toBe("ROLLBACK");

      // Approving sensitive ROLLBACK without step-up -> 403 stepUpRequired -> verify PIN -> 200
      const needStepUp = await approveMemoryProposalWorkflow({
        requestId: learnRbBody.requestId,
        authHeaders: { Authorization: `Bearer ${alice.tokens.accessToken}` },
        fetchFn: relFetch,
      });
      expect(needStepUp.status).toBe(403);
      expect(needStepUp.stepUpRequired).toBe(true);
      const challenge = (identityAuthManager as any)._stepUpChallenges.get(needStepUp.challengeId!);
      const verified = await verifyStepUpChallengeWorkflow({
        challengeId: needStepUp.challengeId!,
        pin: challenge.pin,
        authHeaders: { Authorization: `Bearer ${alice.tokens.accessToken}` },
        fetchFn: relFetch,
      });
      expect(verified.verified).toBe(true);

      const approved = await approveMemoryProposalWorkflow({
        requestId: learnRbBody.requestId,
        authHeaders: { Authorization: `Bearer ${alice.tokens.accessToken}` },
        fetchFn: relFetch,
      });
      expect(approved.ok).toBe(true);
      expect(approved.memory.version).toBe(3);
      expect(approved.memory.text).toBe("v1: Preferred name is Alice");

      // Lockdown (423) and Emergency Stop (503) fail closed
      securityPolicyEngine.setMode("LOCKDOWN");
      expect(
        (await fetch(`${srv.baseUrl}/api/memories/${targetId}/versions`, { headers: aliceHeaders })).status,
      ).toBe(423);
      expect(
        (
          await fetch(`${srv.baseUrl}/api/memories/${targetId}/rollback`, {
            method: "POST",
            headers: aliceHeaders,
            body: JSON.stringify({ targetVersion: 2 }),
          })
        ).status,
      ).toBe(423);
      securityPolicyEngine.setMode("BALANCED");

      await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "p14_5_int_es" });
      expect(
        (await fetch(`${srv.baseUrl}/api/memories/${targetId}/versions`, { headers: aliceHeaders })).status,
      ).toBe(503);
      expect(
        (
          await fetch(`${srv.baseUrl}/api/memories/${targetId}/rollback`, {
            method: "POST",
            headers: aliceHeaders,
            body: JSON.stringify({ targetVersion: 2 }),
          })
        ).status,
      ).toBe(503);
    } finally {
      await srv.close();
    }
  });

  it("renders ROLLBACK badge and Current vs Target comparison diff on MemoryApprovalDashboard SSR", () => {
    const rbProposal: PendingMemoryProposal = {
      id: "req-ssr-rollback",
      requestedAt: "2026-01-01T00:00:00.000Z",
      action: "ROLLBACK",
      proposedMemory: {
        id: "mem-rb-ui-1",
        text: "v1: Use PostgreSQL 16",
        category: "decision",
        importance: "high",
        tags: ["db", "v1"],
      },
      targetPreview: {
        id: "mem-rb-ui-1",
        text: "v3: Use DuckDB",
        category: "decision",
        importance: "low",
        tags: ["analytics"],
        version: 3,
      },
      rollbackMeta: {
        fromVersion: 3,
        targetVersion: 1,
        snapshotHash: "snap_hash_v1",
      },
      payloadHash: "hash_rb",
      reason: "Revert DB change",
      confidence: 0.95,
      source: "user_explicit",
      userId: "alice",
      provenance: "MemoryLifecycleEngine.proposeRollback",
      expiresAt: "2099-01-01T00:00:00.000Z",
    };

    const html = renderToStaticMarkup(
      React.createElement(MemoryApprovalDashboard, {
        initialProposals: [rbProposal],
      }),
    );

    expect(html).toContain("ROLLBACK");
    expect(html).not.toContain('data-testid="edit-toggle-btn-req-ssr-rollback"');
    expect(html).toContain('data-testid="proposal-diff-panel-req-ssr-rollback"');
    expect(html).toContain("Current Stored Record (v3)");
    expect(html).toContain("Rollback Target (v1)");
    expect(html).toContain("v3: Use DuckDB");
    expect(html).toContain("v1: Use PostgreSQL 16");
  });
});
