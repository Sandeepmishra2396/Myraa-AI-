/**
 * Phase 14 Final Two Defect Remediation — Unit & Integration Tests
 *
 * Covers:
 *   1. Defect 1: PromptKnowledgeExtractor canonical enum normalization & strict rejection
 *      for Gemini schema fields (knowledgeType, epistemicOrigin, importance).
 *   2. Defect 2: Android Cross-Device Governance & Owner/Device/Session Attribution:
 *      - Paired Android device POST /api/remote/memory & /api/remote/memory/sync
 *      - Desktop operator pending list, confirmation-token & approval across device sessions
 *      - Canonical storage with ownerId = canonical owner & deviceId = submitting Android device
 *      - Post-approval bidirectional sync back to Android (GET /api/remote/memory & /search)
 *      - Rejection of unapproved pending visibility, cross-owner approval, client flag spoofing,
 *        and revoked submitting device approval.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import http from "http";

import {
  PromptKnowledgeExtractor,
  normalizeKnowledgeType,
  normalizeEpistemicOrigin,
  normalizeImportance,
} from "../../backend/brain/PromptKnowledgeExtractor.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { MemoryStore } from "../../backend/memory/MemoryStore.ts";
import { sharedMemoryManager } from "../../backend/memory/SharedMemoryManager.ts";
import { memoryManager } from "../../backend/memory/MemoryManager.ts";
import { pairingManager } from "../../backend/remote/PairingManager.ts";
import { remoteStore } from "../../backend/remote/RemoteStore.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import * as MemoryPersistenceContext from "../../backend/memory/MemoryPersistenceContext.ts";
import type { EnhancedMemory } from "../../backend/memory/MemoryTypes.ts";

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

function makeOperatorToken(
  identityId = "local_operator",
  role: "admin" | "standard" | "guest" | "read_only" = "admin",
) {
  const { session, tokens } = identityAuthManager.createSession({
    deviceId: `desktop_${identityId}`,
    identityId,
    role,
    ipAddress: "127.0.0.1",
  });
  return { session, token: tokens.accessToken };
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

describe("Phase 14 Defect 1 — Gemini Extraction Schema Normalization & Validation", () => {
  it("normalizes valid Gemini aliases to canonical schema values and rejects unknown values", async () => {
    expect(normalizeKnowledgeType("user_instruction")).toBe("instructions");
    expect(normalizeKnowledgeType("decision")).toBe("decisions");
    expect(normalizeKnowledgeType("Preference")).toBe("preferences");
    expect(normalizeKnowledgeType("completely_unknown_type")).toBeUndefined();

    expect(normalizeEpistemicOrigin("user")).toBe("user_stated");
    expect(normalizeEpistemicOrigin("user_statement")).toBe("user_stated");
    expect(normalizeEpistemicOrigin("observed")).toBe("project_observed");
    expect(normalizeEpistemicOrigin("inferred")).toBe("ai_inferred");
    expect(normalizeEpistemicOrigin("verified")).toBe("externally_verified");
    expect(normalizeEpistemicOrigin("invented_origin")).toBeUndefined();

    expect(normalizeImportance(undefined)).toBeUndefined();
    expect(normalizeImportance("critical")).toBe("high");
    expect(normalizeImportance("normal")).toBe("medium");
    expect(normalizeImportance("minor")).toBe("low");
    expect(normalizeImportance("ultra_mega")).toBe("INVALID");

    const extractor = new PromptKnowledgeExtractor();
    const mockMemMgr = { load: vi.fn().mockResolvedValue([]) };
    const result = await extractor.extractAndValidate({
      utterance: "Remember these rules permanently",
      intent: "persistent_learning",
      ownerId: "local_operator",
      projectId: "proj_omega",
      memoryManagerOverride: mockMemMgr,
      llmExtractorOverride: async () => [
        {
          knowledgeType: "user_instruction",
          text: "Always verify SHA-256 signatures before running downloaded installers.",
          epistemicOrigin: "user",
          importance: "critical",
        },
        {
          knowledgeType: "project",
          text: "Omega backend isolates pending proposals inside encrypted queue storage.",
          epistemicOrigin: "observed",
          importance: "normal",
        },
        {
          knowledgeType: "facts",
          text: "Invalid importance value should be rejected.",
          epistemicOrigin: "user_stated",
          importance: "unsupported_importance",
        },
        {
          knowledgeType: "facts",
          text: "Invalid epistemic origin value should be rejected.",
          epistemicOrigin: "made_up_origin",
          importance: "medium",
        },
        {
          knowledgeType: "bogus_category",
          text: "Invalid knowledgeType should still be rejected.",
          epistemicOrigin: "user_stated",
          importance: "low",
        },
      ],
    });

    expect(result.validated).toHaveLength(2);
    expect(result.validated[0].candidate.knowledgeType).toBe("instructions");
    expect(result.validated[0].candidate.sourceProvenance?.epistemicOrigin).toBe("user_stated");
    expect(result.validated[0].candidate.importance).toBe("high");

    expect(result.validated[1].candidate.knowledgeType).toBe("project_knowledge");
    expect(result.validated[1].candidate.sourceProvenance?.epistemicOrigin).toBe("project_observed");
    expect(result.validated[1].candidate.importance).toBe("medium");

    expect(result.rejected).toHaveLength(3);
    expect(result.rejected.every((r) => r.errorCode === "SCHEMA_INVALID")).toBe(true);
  });
});

describe("Phase 14 Defect 2 — Android Cross-Device Governance & Owner/Session Alignment", () => {
  beforeEach(async () => {
    await emergencyStopCoordinator.reset("defect2_test_setup");
    securityPolicyEngine.resetForTesting();
    securityPolicyEngine.setMode("BALANCED");
    governingMemoryGate.clearAllRequests();
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "admin_reset",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    pairingManager.reset();
  });

  it("enables desktop operator approval of paired Android proposals and syncs approved canonical records back to Android without weakening cross-owner or spoofing checks", async () => {
    const isoStore = new IsolatedMemoryStore();
    const origAdapterStore = (approvedMemoryPersistenceAdapter as any).store;
    const origSharedStore = (sharedMemoryManager as any)._store;
    const origMemMgrStore = (memoryManager as any)._store;
    (approvedMemoryPersistenceAdapter as any).store = isoStore;
    (sharedMemoryManager as any)._store = isoStore;
    (memoryManager as any)._store = isoStore;

    // Seed an isolated cross-owner record that must NEVER leak to local_operator or local_operator's Android phone
    const now = new Date().toISOString();
    isoStore.setData([
      {
        id: "bob_secret_project_fact",
        category: "fact",
        text: "Bob private secret project fact never shared.",
        createdAt: now,
        updatedAt: now,
        importance: "high",
        confidence: "high",
        source: "user_explicit",
        status: "active",
        version: 1,
        ownerId: "op_bob_other",
      } as any,
    ]);

    const srv = await startTestServer();
    const desktopOp = makeOperatorToken("local_operator", "admin");
    const otherOwnerOp = makeOperatorToken("op_bob_other", "admin");

    try {
      // 1. Desktop operator generates pairing code & Android pairs -> binds device.ownerId = "local_operator"
      const pairCodeRes = await fetch(`${srv.baseUrl}/api/remote/pair-code`, {
        method: "POST",
        headers: { Authorization: `Bearer ${desktopOp.token}` },
      });
      expect(pairCodeRes.status).toBe(201);
      const { code } = (await pairCodeRes.json()) as { code: string };

      const pairRes = await fetch(`${srv.baseUrl}/api/remote/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          deviceName: "Pixel 9 Android Emulator",
          deviceType: "mobile",
        }),
      });
      expect(pairRes.status).toBe(201);
      const pairedBody = (await pairRes.json()) as {
        deviceId: string;
        accessToken: string;
      };
      const androidDeviceId = pairedBody.deviceId;
      const androidToken = pairedBody.accessToken;
      const savedDev = await remoteStore.getDevice(androidDeviceId);
      expect(savedDev?.ownerId).toBe("local_operator");

      // 2. Android submits a pending memory write via POST /api/remote/memory
      const submitRes = await fetch(`${srv.baseUrl}/api/remote/memory`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${androidToken}`,
        },
        body: JSON.stringify({
          category: "preference",
          text: "Prefer Jetpack Compose Material 3 dark cards on mobile",
          importance: "high",
        }),
      });
      expect(submitRes.status).toBe(202);
      const submitJson = (await submitRes.json()) as { status: string; requestId: string };
      expect(submitJson.status).toBe("pending_approval");

      // Verify pending item is NOT yet in canonical store or GET /api/remote/memory
      const preApproveSync = await fetch(`${srv.baseUrl}/api/remote/memory`, {
        headers: { Authorization: `Bearer ${androidToken}` },
      });
      expect(preApproveSync.status).toBe(200);
      const preList = (await preApproveSync.json()) as any[];
      expect(preList).toEqual([]);

      // 3. Other owner operator ('op_bob_other') CANNOT get confirmation token or approve even if spoofing headers/body
      const bobTokRes = await fetch(
        `${srv.baseUrl}/api/companion/memory/requests/${submitJson.requestId}/confirmation-token`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${otherOwnerOp.token}` },
        },
      );
      expect(bobTokRes.status).toBe(403);

      // Android device session itself MUST NOT be accepted as a desktop operator session on /confirmation-token or /approve
      const androidSelfApproveRes = await fetch(
        `${srv.baseUrl}/api/companion/memory/requests/${submitJson.requestId}/confirmation-token`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${androidToken}` },
        },
      );
      expect(androidSelfApproveRes.status).toBe(403);

      const spoofApproveRes = await fetch(
        `${srv.baseUrl}/api/companion/memory/requests/${submitJson.requestId}/approve`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${desktopOp.token}`,
          },
          body: JSON.stringify({
            token: "fake",
            isOperatorSession: true,
          }),
        },
      );
      expect(spoofApproveRes.status).toBe(400);
      const spoofBody = (await spoofApproveRes.json()) as { error: string };
      expect(spoofBody.error).toContain("SPOOFED_TRUST_REJECTED");

      // 4. Authorized desktop operator sees the proposal, gets confirmation-token, and approves across sessions
      const listRes = await fetch(`${srv.baseUrl}/api/companion/memory/requests`, {
        headers: { Authorization: `Bearer ${desktopOp.token}` },
      });
      expect(listRes.status).toBe(200);
      const pendingList = (await listRes.json()) as any[];
      const matchReq = pendingList.find((r) => r.id === submitJson.requestId);
      expect(matchReq).toBeTruthy();
      expect(matchReq.userId).toBe("local_operator");
      expect(matchReq.originDeviceId).toBe(androidDeviceId);

      const tokRes = await fetch(
        `${srv.baseUrl}/api/companion/memory/requests/${submitJson.requestId}/confirmation-token`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${desktopOp.token}` },
        },
      );
      expect(tokRes.status).toBe(200);
      const { token: confToken } = (await tokRes.json()) as { token: string };

      const approveRes = await fetch(
        `${srv.baseUrl}/api/companion/memory/requests/${submitJson.requestId}/approve`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${desktopOp.token}`,
          },
          body: JSON.stringify({ token: confToken }),
        },
      );
      expect(approveRes.status).toBe(200);
      const approveBody = (await approveRes.json()) as { ok: boolean; memory: EnhancedMemory };
      expect(approveBody.ok).toBe(true);
      expect(approveBody.memory.ownerId).toBe("local_operator");
      expect(approveBody.memory.deviceId).toBe(androidDeviceId);

      // 5. Post-approval GET /api/remote/memory & /search return the canonical memory to Android, excluding Bob's data
      const postApproveSync = await fetch(`${srv.baseUrl}/api/remote/memory`, {
        headers: { Authorization: `Bearer ${androidToken}` },
      });
      expect(postApproveSync.status).toBe(200);
      const syncedList = (await postApproveSync.json()) as EnhancedMemory[];
      expect(syncedList.map((m) => m.id)).toEqual([approveBody.memory.id]);

      const postApproveSearch = await fetch(
        `${srv.baseUrl}/api/remote/memory/search?q=Jetpack%20Compose`,
        {
          headers: { Authorization: `Bearer ${androidToken}` },
        },
      );
      expect(postApproveSearch.status).toBe(200);
      const searchHits = (await postApproveSearch.json()) as EnhancedMemory[];
      expect(searchHits.map((m) => m.id)).toEqual([approveBody.memory.id]);
      expect(searchHits.some((m) => m.ownerId === "op_bob_other")).toBe(false);

      // 5b. Paired Android device can propose a PATCH update and Desktop operator can approve it across sessions
      const patchRes = await fetch(`${srv.baseUrl}/api/remote/memory/${approveBody.memory.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${androidToken}`,
        },
        body: JSON.stringify({
          text: "Prefer Jetpack Compose Material 3 dark cards with high contrast on mobile",
          expectedVersion: approveBody.memory.version,
        }),
      });
      expect(patchRes.status).toBe(202);
      const patchJson = (await patchRes.json()) as { requestId: string };
      const patchTokRes = await fetch(
        `${srv.baseUrl}/api/companion/memory/requests/${patchJson.requestId}/confirmation-token`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${desktopOp.token}` },
        },
      );
      expect(patchTokRes.status).toBe(200);
      const { token: patchTok } = (await patchTokRes.json()) as { token: string };
      const patchAppRes = await fetch(
        `${srv.baseUrl}/api/companion/memory/requests/${patchJson.requestId}/approve`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${desktopOp.token}`,
          },
          body: JSON.stringify({ token: patchTok }),
        },
      );
      expect(patchAppRes.status).toBe(200);
      const patchAppBody = (await patchAppRes.json()) as { ok: boolean; memory: EnhancedMemory };
      expect(patchAppBody.memory.version).toBe(2);
      expect(patchAppBody.memory.text).toContain("high contrast");

      // 6. Revoking submitting device prevents desktop approval of any newly queued stale proposals from that device
      const secondSub = await fetch(`${srv.baseUrl}/api/remote/memory`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${androidToken}`,
        },
        body: JSON.stringify({
          category: "fact",
          text: "Android queued memory prior to device revocation.",
        }),
      });
      expect(secondSub.status).toBe(202);
      const secondId = ((await secondSub.json()) as { requestId: string }).requestId;

      const curDev = await remoteStore.getDevice(androidDeviceId);
      await remoteStore.saveDevice({ ...curDev!, revoked: true, revokedReason: "test_revoke" });

      const revTokRes = await fetch(
        `${srv.baseUrl}/api/companion/memory/requests/${secondId}/confirmation-token`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${desktopOp.token}` },
        },
      );
      expect(revTokRes.status).toBe(403);
      const revBody = (await revTokRes.json()) as { error: string };
      expect(revBody.error).toContain("DEVICE_REVOKED");

      // Clean up test device record from remoteStore
      await remoteStore.deleteDevice(androidDeviceId);
    } finally {
      (approvedMemoryPersistenceAdapter as any).store = origAdapterStore;
      (sharedMemoryManager as any)._store = origSharedStore;
      (memoryManager as any)._store = origMemMgrStore;
      await srv.close();
    }
  });
});
