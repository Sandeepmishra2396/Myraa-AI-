/**
 * Phase 12.2 — Governance, Authentication & Memory Broadcast Security Remediation Tests
 *
 * Covers the four in-scope Phase 12.1 audit findings (without weakening security invariants):
 *   1. BM-AUD-01 (CRITICAL): No AI-driven memory self-approval; genuine human approval required.
 *   2. BM-AUD-02 (HIGH): Authentication, RBAC, Emergency Stop & Lockdown on exposed routes + VectorStore.
 *   3. BM-AUD-03 (HIGH): Fail-closed WebSocket `memory_sync` access control & OutputDataFirewall/DLP filtering.
 *   4. BM-AUD-05 (HIGH): No hardcoded admin / step-up trust; real authorization & step-up workflows.
 *   5. Invariants: 129 LIVE_TOOLS preserved, LOCKDOWN_ALLOWLIST intact, ES precedence.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import path from "path";
import os from "os";
import fs from "fs/promises";
import { EventEmitter } from "events";

const mockGenerateContent = vi.fn();

vi.mock("@google/genai", () => {
  class MockGoogleGenAI {
    models = {
      generateContent: mockGenerateContent,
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

import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { processConversationSlice, loadMemories } from "../../backend/server_memory.ts";
import { dataFile } from "../../backend/server_paths.ts";
import { extractAndApply } from "../../backend/memory/MemoryExtractor.ts";
import { MemoryStore, memoryStore } from "../../backend/memory/MemoryStore.ts";
import {
  filterMemoriesForWsBroadcast,
  resolveWsBroadcastRecipient,
} from "../../backend/memory/SharedMemoryManager.ts";
import { ConversationManager } from "../../backend/conversation/ConversationManager.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine, LOCKDOWN_ALLOWLIST } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { threatContainmentManager } from "../../backend/security/ThreatContainmentManager.ts";
import { VectorStore } from "../../backend/knowledge/VectorStore.ts";
import type { MemoryApprovalContext } from "../../backend/companion/GoverningMemoryTypes.ts";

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
  const created = identityAuthManager.createSession({
    identityId,
    role,
    ipAddress,
    deviceId: ipAddress === "127.0.0.1" ? "local_desktop" : "remote_device",
  });
  return created;
}

class MockWsSocket extends EventEmitter {
  readyState = 1;
  sentFrames: any[] = [];
  remoteSession?: any;
  remoteDevice?: any;

  send(data: string) {
    try {
      this.sentFrames.push(JSON.parse(data));
    } catch {
      this.sentFrames.push(data);
    }
  }

  close() {
    this.readyState = 3;
    this.emit("close");
  }
}

async function seedTestMemories(records: any[]): Promise<void> {
  const target = dataFile("memories.json");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify(records, null, 2), "utf-8");
  memoryStore.clearCache();
}

describe("Phase 12.2 — Governance, Authentication & Memory Broadcast Security Remediation", () => {
  const adminCtx: MemoryApprovalContext = {
    actorId: "local_operator",
    role: "admin",
    ipAddress: "127.0.0.1",
    isStepUpAuthenticated: true,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    identityAuthManager.resetForTesting();
    await emergencyStopCoordinator.reset("phase12_2_setup");
    securityPolicyEngine.resetForTesting();
    governingMemoryGate.setPolicy("always_ask", adminCtx);
    for (const pending of governingMemoryGate.listPendingRequests()) {
      try {
        governingMemoryGate.rejectWrite(pending.id, "phase12_2_cleanup", {
          actorId: pending.userId || "local_operator",
          role: "admin",
          ipAddress: "127.0.0.1",
          sessionId: undefined,
        });
      } catch {
        // Ignore cross-session pending cleanup from other suites
      }
    }
    await seedTestMemories([]);
  });

  afterEach(async () => {
    identityAuthManager.resetForTesting();
    await emergencyStopCoordinator.reset("phase12_2_teardown");
    securityPolicyEngine.resetForTesting();
    governingMemoryGate.setPolicy("always_ask", adminCtx);
  });

  // =========================================================================
  // 1. BM-AUD-01: Remove AI-driven memory self-approval
  // =========================================================================
  describe("BM-AUD-01: Remove AI-driven memory self-approval", () => {
    it("processConversationSlice & extractAndApply queue pending proposals without self-approving or writing disk", async () => {
      mockGenerateContent.mockResolvedValueOnce({
        text: JSON.stringify({
          transactions: [
            {
              action: "ADD",
              category: "fact",
              text: "User works in TypeScript backend engineering.",
              importance: "medium",
              confidence: "high",
            },
            {
              action: "ADD",
              category: "identity",
              text: "User prefers to be addressed as Captain.",
              importance: "high",
              confidence: "high",
            },
          ],
        }),
      });

      const pendingBefore = governingMemoryGate.listPendingRequests().length;
      const result = await extractAndApply(
        "test-gemini-key",
        [
          { role: "user", text: "I work in TypeScript and call me Captain." },
          { role: "model", text: "Noted!" },
        ],
        memoryStore,
        { userId: "local_operator" },
      );

      // Must NOT return unapproved speculative memories for WS broadcast
      expect(result).toBeNull();

      // Disk must remain untouched until human approval
      const persisted = await loadMemories();
      expect(persisted).toHaveLength(0);

      // Both proposals must sit in GoverningMemoryGate pending
      const pendingAfter = governingMemoryGate.listPendingRequests();
      expect(pendingAfter.length).toBe(pendingBefore + 2);
      const addedProposals = pendingAfter.slice(pendingBefore);
      expect(addedProposals.every((p) => p.approved === undefined)).toBe(true);
    });

    it("rejects approval/rejection attempts from AI or autonomous actorIds", async () => {
      const req = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: { category: "fact", text: "Queued AI fact" },
        reason: "Extracted by AI",
        confidence: 0.9,
        source: "conversation_extracted",
        userId: "ai",
        provenance: "test",
      });

      for (const aiActor of ["ai", "myraa", "llm", "model", "server_memory", "ai:consolidation"]) {
        await expect(
          governingMemoryGate.approveWrite(req.id, req.oneTimeToken, {
            actorId: aiActor,
            role: "admin",
            ipAddress: "127.0.0.1",
            isStepUpAuthenticated: true,
          }),
        ).rejects.toThrow("UNAUTHORIZED_AI_SELF_APPROVAL");

        expect(() =>
          governingMemoryGate.rejectWrite(req.id, "spoof", {
            actorId: aiActor,
            role: "admin",
            ipAddress: "127.0.0.1",
          }),
        ).toThrow("UNAUTHORIZED_AI_SELF_APPROVAL");
      }

      const events = securityAuditLogger.getRecentEvents(15);
      expect(
        events.some((e) => e.decision === "BLOCK" && e.reason.includes("UNAUTHORIZED_AI_SELF_APPROVAL")),
      ).toBe(true);
    });
  });

  // =========================================================================
  // 2. BM-AUD-02: Exposed REST endpoints & VectorStore security gates
  // =========================================================================
  describe("BM-AUD-02: Exposed Phase 4, Intelligence, Context, Conversation, Multi-Agent & Phase 24 KG routes", () => {
    it("rejects unauthenticated and forged-header requests with 401 across all exposed routes", async () => {
      const srv = await startTestServer();
      try {
        const routes: Array<[string, string, unknown?]> = [
          // Phase 4 Knowledge
          ["GET", "/api/knowledge/documents"],
          ["GET", "/api/knowledge/search?q=test"],
          ["POST", "/api/knowledge/ingest/file", { path: "README.md" }],
          ["POST", "/api/knowledge/ingest/url", { url: "https://example.com" }],
          ["DELETE", "/api/knowledge/documents/doc_1"],
          ["POST", "/api/knowledge/research/web", { query: "nodejs" }],
          ["POST", "/api/knowledge/research/docs", { technology: "typescript", topic: "strict" }],
          ["GET", "/api/knowledge/freshness?q=test"],
          // Phase 17 Intelligence
          ["POST", "/api/intelligence/evaluate", { input: "open editor" }],
          ["POST", "/api/intelligence/execute", { input: "open editor" }],
          ["GET", "/api/intelligence/task/active"],
          ["GET", "/api/intelligence/traces"],
          // Phase 19 Context
          ["POST", "/api/intelligence/unified-context", { contextId: "c1" }],
          ["POST", "/api/context/unified", { contextId: "c1" }],
          ["POST", "/api/intelligence/resolve-reference", { input: "ye file" }],
          ["POST", "/api/context/resolve-reference", { input: "ye file" }],
          ["GET", "/api/intelligence/provenance"],
          ["GET", "/api/context/provenance"],
          // Phase 20 Conversation
          ["POST", "/api/conversation/message", { message: "hello" }],
          ["POST", "/api/conversation/interrupt", { utterance: "stop" }],
          ["GET", "/api/conversation/state"],
          ["POST", "/api/conversation/confirm", { contextId: "c1" }],
          ["POST", "/api/conversation/cancel", { contextId: "c1" }],
          ["POST", "/api/conversation/reset", { contextId: "c1" }],
          // Phase 22 Multi-Agent
          ["POST", "/api/multiagent/orchestrate", { goal: "check" }],
          ["POST", "/api/multiagent/cancel", { reason: "stop" }],
          ["GET", "/api/multiagent/traces"],
          ["POST", "/api/multiagent/reset"],
          // Phase 24 KG
          ["POST", "/api/knowledge/node", { type: "PROJECT", canonicalName: "Demo" }],
          ["GET", "/api/knowledge/node/n1"],
          ["POST", "/api/knowledge/edge", { sourceNodeId: "a", relationType: "USES", targetNodeId: "b" }],
          ["GET", "/api/knowledge/related/n1"],
          ["POST", "/api/knowledge/query", {}],
          ["POST", "/api/knowledge/traverse", { startNodeId: "n1" }],
          ["GET", "/api/knowledge/projects"],
          ["GET", "/api/knowledge/preferences"],
          ["GET", "/api/knowledge/tasks"],
          ["GET", "/api/knowledge/skills"],
          ["GET", "/api/knowledge/provenance/n1"],
          ["GET", "/api/knowledge/stats"],
          ["POST", "/api/knowledge/refresh"],
          ["POST", "/api/knowledge/reset"],
        ];

        for (const [method, urlPath, body] of routes) {
          const unauthRes = await fetch(`${srv.baseUrl}${urlPath}`, {
            method,
            headers: {
              ...(body ? { "Content-Type": "application/json" } : {}),
              "x-operator-id": "spoofed_admin",
              "x-role": "admin",
            },
            body: body ? JSON.stringify(body) : undefined,
          });
          expect(unauthRes.status, `${method} ${urlPath} (unauth)`).toBe(401);
        }

        // Verify forged/invalid Bearer rejection across representative routes per module (reset lockout afterward)
        const forgedSample: Array<[string, string, unknown?]> = [
          ["POST", "/api/knowledge/ingest/file", { path: "README.md" }],
          ["POST", "/api/intelligence/evaluate", { input: "open editor" }],
          ["POST", "/api/context/unified", { contextId: "c1" }],
          ["POST", "/api/conversation/message", { message: "hello" }],
          ["POST", "/api/multiagent/orchestrate", { goal: "check" }],
          ["POST", "/api/knowledge/node", { type: "PROJECT", canonicalName: "Demo" }],
        ];
        for (const [method, urlPath, body] of forgedSample) {
          identityAuthManager.resetForTesting();
          const badBearerRes = await fetch(`${srv.baseUrl}${urlPath}`, {
            method,
            headers: {
              ...(body ? { "Content-Type": "application/json" } : {}),
              Authorization: "Bearer myraa_at_invalid_forged_token",
            },
            body: body ? JSON.stringify(body) : undefined,
          });
          expect(badBearerRes.status, `${method} ${urlPath} (bad bearer)`).toBe(401);
        }
        identityAuthManager.resetForTesting();
      } finally {
        await srv.close();
      }
    });

    it("enforces read_only RBAC (403) on mutating endpoints across Phase 4, Intelligence, Conversation, Multi-Agent and KG", async () => {
      const srv = await startTestServer();
      const ro = makeOperator("ro_viewer", "read_only");
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ro.tokens.accessToken}`,
      };

      try {
        const mutations: Array<[string, string, unknown?]> = [
          ["POST", "/api/knowledge/ingest/file", { path: "README.md" }],
          ["POST", "/api/knowledge/ingest/url", { url: "https://example.com" }],
          ["DELETE", "/api/knowledge/documents/doc_1"],
          ["POST", "/api/knowledge/research/web", { query: "test" }],
          ["POST", "/api/knowledge/research/docs", { technology: "ts" }],
          ["POST", "/api/intelligence/execute", { input: "run tests" }],
          ["POST", "/api/conversation/message", { message: "hello" }],
          ["POST", "/api/conversation/confirm", { contextId: "default" }],
          ["POST", "/api/conversation/reset", { contextId: "default" }],
          ["POST", "/api/multiagent/orchestrate", { goal: "audit" }],
          ["POST", "/api/multiagent/reset"],
          ["POST", "/api/knowledge/node", { type: "PROJECT", canonicalName: "Denied" }],
          ["POST", "/api/knowledge/edge", { sourceNodeId: "a", relationType: "USES", targetNodeId: "b" }],
          ["POST", "/api/knowledge/refresh"],
          ["POST", "/api/knowledge/reset"],
        ];

        for (const [method, urlPath, body] of mutations) {
          const res = await fetch(`${srv.baseUrl}${urlPath}`, {
            method,
            headers,
            body: body ? JSON.stringify(body) : undefined,
          });
          expect(res.status, `${method} ${urlPath} read_only`).toBe(403);
        }
      } finally {
        await srv.close();
      }
    });

    it("enforces Emergency Stop (503) and Security Lockdown (423) on HTTP mutations and VectorStore writes", async () => {
      const srv = await startTestServer();
      const op = makeOperator("op_halt_test", "admin");
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${op.tokens.accessToken}`,
      };

      const tmpVecFile = path.join(os.tmpdir(), `phase12_2_vec_${Date.now()}.json`);
      const vecStore = new VectorStore(tmpVecFile);
      const sampleDoc = {
        id: "doc_vec_1",
        title: "Test Doc",
        sourceType: "manual" as const,
        url: "",
        filePath: "",
        contentHash: "abc123",
        characterCount: 10,
        chunkCount: 0,
        tags: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastVerifiedAt: new Date().toISOString(),
      };

      try {
        // Emergency Stop
        emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "phase12_2_es_test" });

        const esRoutes: Array<[string, string, unknown?]> = [
          ["POST", "/api/knowledge/ingest/file", { path: "README.md" }],
          ["POST", "/api/intelligence/evaluate", { input: "hello" }],
          ["POST", "/api/intelligence/execute", { input: "hello" }],
          ["POST", "/api/context/unified", { contextId: "c1" }],
          ["POST", "/api/conversation/message", { message: "hello" }],
          ["POST", "/api/multiagent/orchestrate", { goal: "hello" }],
          ["POST", "/api/knowledge/node", { type: "PROJECT", canonicalName: "BlockedES" }],
        ];
        for (const [method, urlPath, body] of esRoutes) {
          const res = await fetch(`${srv.baseUrl}${urlPath}`, {
            method,
            headers,
            body: JSON.stringify(body),
          });
          expect(res.status, `${method} ${urlPath} during ES`).toBe(503);
        }

        await expect(vecStore.upsertDocument(sampleDoc, [])).rejects.toThrow("EMERGENCY_STOP_ACTIVE");
        await expect(vecStore.deleteDocument("doc_vec_1")).rejects.toThrow("EMERGENCY_STOP_ACTIVE");

        // Security Lockdown
        await emergencyStopCoordinator.reset("phase12_2_es_clear");
        securityPolicyEngine.setMode("LOCKDOWN");

        for (const [method, urlPath, body] of esRoutes) {
          const res = await fetch(`${srv.baseUrl}${urlPath}`, {
            method,
            headers,
            body: JSON.stringify(body),
          });
          expect(res.status, `${method} ${urlPath} during LOCKDOWN`).toBe(423);
        }

        await expect(vecStore.upsertDocument(sampleDoc, [])).rejects.toThrow("SECURITY_LOCKDOWN");
        await expect(vecStore.deleteDocument("doc_vec_1")).rejects.toThrow("SECURITY_LOCKDOWN");
      } finally {
        await fs.unlink(tmpVecFile).catch(() => {});
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 3. BM-AUD-03: Secure WebSocket memory_sync & OutputDataFirewall/DLP
  // =========================================================================
  describe("BM-AUD-03: Secure WebSocket memory_sync broadcasts", () => {
    it("resolveWsBroadcastRecipient fails closed on missing/unauthenticated sockets and honors step-up expiry", () => {
      expect(resolveWsBroadcastRecipient(undefined)).toBeUndefined();
      expect(resolveWsBroadcastRecipient({})).toBeUndefined();
      expect(
        resolveWsBroadcastRecipient({
          remoteSession: { identityId: "u1", authenticated: false },
        }),
      ).toBeUndefined();

      const expired = resolveWsBroadcastRecipient({
        remoteSession: {
          identityId: "u1",
          role: "admin",
          isLocal: true,
          isStepUpAuthenticated: true,
          stepUpExpiresAt: Date.now() - 5000,
        },
      });
      expect(expired?.isStepUpAuthenticated).toBe(false);

      const validLocal = resolveWsBroadcastRecipient({
        remoteSession: {
          sessionId: "local_sess_1",
          deviceId: "local_desktop",
          role: "standard",
          authenticated: true,
          isLocal: true,
          isStepUpAuthenticated: false,
        },
      });
      expect(validLocal).toEqual({
        identityId: "local_operator",
        role: "standard",
        isLocal: true,
        isStepUpAuthenticated: false,
        sessionId: "local_sess_1",
      });
    });

    it("suppresses initial connect memory_sync on unauthenticated WS and filters sensitive/DLP/archived/cross-owner memories on authenticated WS", async () => {
      const prevKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = "AIzaSyPhase11VoiceSessionTestKey123456";

      await seedTestMemories([
        {
          id: "ws_pub",
          category: "fact",
          text: "User works on Backend Security",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ws_sensitive_id",
          category: "identity",
          text: "Personal identifier record",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ws_secret_ghp",
          category: "fact",
          text: "GitHub token ghp_1234567890abcdefghij1234567890abcdef",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ws_secret_aws",
          category: "fact",
          text: "AWS Access Key AKIAIOSFODNN7EXAMPLE leaked in note",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ws_secret_keyfield",
          category: "fact",
          key: "password=supersecret_db_pass_123",
          text: "Harmless outer summary text",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ws_cross_owner",
          category: "fact",
          text: "Other user private note",
          ownerId: "other_user_id",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ws_archived",
          category: "fact",
          text: "Old archived note",
          status: "archived",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ]);

      const fakeFactory: any = {
        createSession: async ({ sessionId, flags }: any) => {
          const fakeSession = {
            sendRealtimeInput: () => {},
            sendClientContent: () => {},
            sendToolResponse: () => {},
            close: () => {},
          };
          flags.onSessionOpen?.(sessionId, fakeSession);
          flags.onGeminiStateChange?.("READY", sessionId);
          return fakeSession;
        },
      };

      try {
        const cmUnauth = new ConversationManager(fakeFactory);
        const unauthWs = new MockWsSocket();
        cmUnauth.handleConnection(unauthWs as any);
        await new Promise((r) => setTimeout(r, 80));
        expect(unauthWs.sentFrames.some((f) => f?.type === "status" && f?.status === "connected")).toBe(true);
        expect(unauthWs.sentFrames.some((f) => f?.type === "memory_sync")).toBe(false);
        unauthWs.close();

        const cmAuth = new ConversationManager(fakeFactory);
        const authWs = new MockWsSocket();
        authWs.remoteSession = {
          sessionId: "sess_ws_auth",
          identityId: "dev_alice",
          role: "standard",
          isLocal: false,
          authenticated: true,
          isStepUpAuthenticated: false,
        };
        cmAuth.handleConnection(authWs as any);
        await new Promise((r) => setTimeout(r, 120));

        const syncFrame = authWs.sentFrames.find((f) => f?.type === "memory_sync");
        expect(syncFrame).toBeDefined();
        expect(syncFrame.memories.map((m: any) => m.id)).toEqual(["ws_pub"]);
        authWs.close();

        // Emergency Stop suppresses filterMemoriesForWsBroadcast & ConversationManager connect memory_sync
        emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "phase12_2_ws_es" });
        expect(
          filterMemoriesForWsBroadcast([{ id: "1", category: "fact", text: "Safe" }], {
            identityId: "dev_alice",
            role: "admin",
            isLocal: true,
            isStepUpAuthenticated: true,
          }),
        ).toEqual([]);

        const cmEs = new ConversationManager(fakeFactory);
        const esWs = new MockWsSocket();
        esWs.remoteSession = authWs.remoteSession;
        cmEs.handleConnection(esWs as any);
        await new Promise((r) => setTimeout(r, 80));
        expect(esWs.sentFrames.some((f) => f?.type === "memory_sync")).toBe(false);
        esWs.close();
      } finally {
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
      }
    });
  });

  // =========================================================================
  // 4. BM-AUD-05: Remove hardcoded admin & step-up authentication trust
  // =========================================================================
  describe("BM-AUD-05: Remove hardcoded admin and step-up trust values", () => {
    it("admin HTTP memory mutations stay pending_approval without auto-commit or step-up bypass", async () => {
      const srv = await startTestServer();
      const admin = makeOperator("admin_p12", "admin");
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin.tokens.accessToken}`,
      };

      try {
        // Seed one non-sensitive memory via legitimate GoverningMemoryGate flow
        const seedReq = await governingMemoryGate.requestWrite({
          action: "CREATE",
          proposedMemory: { category: "fact", text: "Existing verified fact" },
          reason: "Seed for delete/archive test",
          confidence: 0.95,
          source: "user_explicit",
          userId: "admin_p12",
        });
        const seeded = await governingMemoryGate.approveWrite(seedReq.id, seedReq.oneTimeToken, {
          actorId: "admin_p12",
          role: "admin",
          ipAddress: "127.0.0.1",
        });

        // 1. POST /api/memories as admin returns 202 pending_approval & keeps isStepUpAuthenticated false
        const postRes = await fetch(`${srv.baseUrl}/api/memories`, {
          method: "POST",
          headers,
          body: JSON.stringify({ category: "identity", text: "Sensitive unstepped admin entry" }),
        });
        expect(postRes.status).toBe(202);
        const postBody = await postRes.json();
        expect(postBody.status).toBe("pending_approval");
        const createdReq = governingMemoryGate.getRequest(postBody.requestId);
        expect(createdReq?.approved).toBeUndefined();

        // Attempting to approve that sensitive request without genuine step-up must fail 403 stepUpRequired
        const unsteppedApproveRes = await fetch(
          `${srv.baseUrl}/api/companion/memory/requests/${postBody.requestId}/approve`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ token: createdReq?.oneTimeToken }),
          },
        );
        expect(unsteppedApproveRes.status).toBe(403);
        const unsteppedApproveJson = await unsteppedApproveRes.json();
        expect(unsteppedApproveJson.stepUpRequired).toBe(true);

        // 2. DELETE /api/memories/:id as admin stays pending_approval and record remains on disk
        const delRes = await fetch(`${srv.baseUrl}/api/memories/${seeded.id}`, {
          method: "DELETE",
          headers,
        });
        expect(delRes.status).toBe(202);
        const delJson = await delRes.json();
        expect(delJson.status).toBe("pending_approval");
        expect((await loadMemories()).some((m) => m.id === seeded.id)).toBe(true);

        // 3. POST /api/memories/:id/archive as admin stays pending_approval
        const archRes = await fetch(`${srv.baseUrl}/api/memories/${seeded.id}/archive`, {
          method: "POST",
          headers,
        });
        expect(archRes.status).toBe(202);
        const archJson = await archRes.json();
        expect(archJson.status).toBe("pending_approval");
        const stillActive = (await memoryStore.load()).find((m) => m.id === seeded.id);
        expect(stillActive?.status).toBe("active");
      } finally {
        await srv.close();
      }
    });

    it("GET /api/memories and /api/memories/search withhold sensitive categories from un-stepped admin callers", async () => {
      const srv = await startTestServer();
      const admin = makeOperator("admin_reader", "admin");

      await seedTestMemories([
        {
          id: "pub_mem",
          category: "fact",
          text: "Public workspace preference",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "sens_mem",
          category: "behavior",
          text: "Sensitive non-broadcast behavioral category",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ]);

      try {
        const listRes = await fetch(`${srv.baseUrl}/api/memories`, {
          headers: { Authorization: `Bearer ${admin.tokens.accessToken}` },
        });
        expect(listRes.status).toBe(200);
        const listJson = await listRes.json();
        expect(listJson.map((m: any) => m.id)).toEqual(["pub_mem"]);

        const searchRes = await fetch(`${srv.baseUrl}/api/memories/search?q=Sensitive`, {
          headers: { Authorization: `Bearer ${admin.tokens.accessToken}` },
        });
        expect(searchRes.status).toBe(200);
        const searchJson = await searchRes.json();
        const returnedResults = Array.isArray(searchJson.results) ? searchJson.results : [];
        expect(returnedResults.some((m: any) => m.id === "sens_mem")).toBe(false);
      } finally {
        await srv.close();
      }
    });

    it("GoverningMemoryGate no longer grants step-up implicitly to local_operator conversation_extracted sensitive proposals", async () => {
      governingMemoryGate.setPolicy("auto_approve_high_confidence", adminCtx);

      const pendingSensitive = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: { category: "identity", text: "Auto-extracted sensitive identity" },
        reason: "AI extraction",
        confidence: 0.99,
        source: "conversation_extracted",
        userId: "local_operator",
        isStepUpAuthenticated: false,
      });

      expect(pendingSensitive.approved).toBeUndefined();
      expect(await loadMemories()).toHaveLength(0);
      const events = securityAuditLogger.getRecentEvents(10);
      expect(events.some((e) => e.decision === "BLOCK" && e.reason.includes("STEP_UP_REQUIRED"))).toBe(true);
    });

    it("containment lift and integrity rebaseline reject unauthenticated callers, non-admins, and forged stepUpPin/confirmationToken strings", async () => {
      const srv = await startTestServer();
      const containment = await threatContainmentManager.containThreat({
        threatName: "TEST_CONTAINMENT",
        severity: "CRITICAL",
        triggerEvent: "PATH_TRAVERSAL_ATTEMPT",
        occurrences: 2,
        windowMs: 60000,
        actor: { identityId: "attacker", ipAddress: "198.51.100.5" },
        target: { toolName: "readFile" },
        mitigationAction: "LOCKDOWN_INITIATED",
        recommendedAction: "Inspect",
        reason: "Test",
      });

      const stdOp = makeOperator("std_user", "standard");
      const remoteAdmin = makeOperator("remote_admin", "admin", "203.0.113.10");

      try {
        // 1. Unauthenticated -> 401
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/containments/lift`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ containmentId: containment.containmentId, stepUpPin: "any_pin" }),
            })
          ).status,
        ).toBe(401);

        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/integrity/rebaseline`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ confirmationToken: "fake_confirm" }),
            })
          ).status,
        ).toBe(401);

        // 2. Non-admin -> 403
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/containments/lift`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${stdOp.tokens.accessToken}`,
              },
              body: JSON.stringify({ containmentId: containment.containmentId }),
            })
          ).status,
        ).toBe(403);

        // 3. Remote admin supplying arbitrary stepUpPin / confirmationToken without real session step-up -> 403
        const liftFakePinRes = await fetch(`${srv.baseUrl}/api/security/containments/lift`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${remoteAdmin.tokens.accessToken}`,
            "X-Forwarded-For": "203.0.113.10",
          },
          body: JSON.stringify({
            containmentId: containment.containmentId,
            stepUpPin: "arbitrary_fake_pin",
          }),
        });
        expect(liftFakePinRes.status).toBe(403);

        const rebaselineFakeRes = await fetch(`${srv.baseUrl}/api/security/integrity/rebaseline`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${remoteAdmin.tokens.accessToken}`,
            "X-Forwarded-For": "203.0.113.10",
          },
          body: JSON.stringify({ confirmationToken: "arbitrary_fake_token" }),
        });
        expect(rebaselineFakeRes.status).toBe(403);
      } finally {
        const localAdmin = makeOperator("local_cleanup_admin", "admin", "127.0.0.1");
        await threatContainmentManager.liftContainment(containment.containmentId, {
          identityId: localAdmin.session.identityId,
          role: "admin",
          ipAddress: "127.0.0.1",
          isLocal: true,
          isStepUpAuthenticated: true,
        });
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 5. End-to-End Authorized Workflows & Security Invariants
  // =========================================================================
  describe("Authorized E2E Workflows & Core Security Invariants", () => {
    it("completes full AI proposal -> step-up challenge -> human operator approval -> step-up read workflow", async () => {
      const srv = await startTestServer();
      const operator = makeOperator("local_operator", "admin", "127.0.0.1");
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${operator.tokens.accessToken}`,
      };

      mockGenerateContent.mockResolvedValueOnce({
        text: JSON.stringify({
          transactions: [
            {
              action: "ADD",
              category: "identity",
              text: "Verified operator alias is Sandeep.",
              importance: "high",
              confidence: "high",
            },
          ],
        }),
      });

      try {
        // 1. AI slice creates pending proposal ONLY (does not persist)
        const extractRes = await processConversationSlice(
          "test-key",
          [
            { role: "user", text: "My verified alias is Sandeep." },
            { role: "model", text: "Understood." },
          ],
          { userId: "local_operator" },
        );
        expect(extractRes).toBeNull();
        expect(await loadMemories()).toHaveLength(0);

        const pending = governingMemoryGate.listPendingRequests();
        const targetPending = pending.find(
          (p) => p.proposedMemory?.text === "Verified operator alias is Sandeep.",
        );
        expect(targetPending).toBeDefined();
        const requestId = targetPending!.id;
        const oneTimeToken = governingMemoryGate.getRequest(requestId)?.oneTimeToken;

        // 2. Human approve without step-up triggers real step-up challenge (403)
        const challengeRes = await fetch(
          `${srv.baseUrl}/api/companion/memory/requests/${requestId}/approve`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ token: oneTimeToken }),
          },
        );
        expect(challengeRes.status).toBe(403);
        const challengeJson = await challengeRes.json();
        expect(challengeJson.stepUpRequired).toBe(true);
        expect(typeof challengeJson.challengeId).toBe("string");

        // 3. Operator retrieves genuine out-of-band PIN and verifies via HTTP /api/security/step-up/verify
        const realChallenge = (identityAuthManager as any)._stepUpChallenges.get(challengeJson.challengeId);
        expect(realChallenge?.pin).toBeDefined();

        const verifyRes = await fetch(`${srv.baseUrl}/api/security/step-up/verify`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            challengeId: challengeJson.challengeId,
            pin: realChallenge.pin,
          }),
        });
        expect(verifyRes.status).toBe(200);
        const verifyJson = await verifyRes.json();
        expect(verifyJson.verified).toBe(true);

        // 4. Re-approve with verified step-up session commits to memories.json
        const approveRes = await fetch(
          `${srv.baseUrl}/api/companion/memory/requests/${requestId}/approve`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ token: oneTimeToken }),
          },
        );
        expect(approveRes.status).toBe(200);
        const approveJson = await approveRes.json();
        expect(approveJson.ok).toBe(true);
        expect(approveJson.memory.text).toBe("Verified operator alias is Sandeep.");

        const diskMemories = await loadMemories();
        expect(diskMemories).toHaveLength(1);

        // 5. Verified step-up session can now read the sensitive memory over HTTP
        const readRes = await fetch(`${srv.baseUrl}/api/memories`, {
          headers: { Authorization: `Bearer ${operator.tokens.accessToken}` },
        });
        expect(readRes.status).toBe(200);
        const readJson = await readRes.json();
        expect(readJson.some((m: any) => m.text === "Verified operator alias is Sandeep.")).toBe(true);
      } finally {
        await srv.close();
      }
    });

    it("permits authenticated authorized requests across Phase 4 Knowledge, Intelligence, Context, Conversation, Multi-Agent & KG", async () => {
      const srv = await startTestServer();
      const admin = makeOperator("authorized_admin", "admin", "127.0.0.1");
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin.tokens.accessToken}`,
      };

      try {
        expect((await fetch(`${srv.baseUrl}/api/knowledge/documents`, { headers })).status).toBe(200);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/intelligence/evaluate`, {
              method: "POST",
              headers,
              body: JSON.stringify({ input: "check status", contextId: "p12_auth" }),
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/context/unified`, {
              method: "POST",
              headers,
              body: JSON.stringify({ contextId: "p12_auth" }),
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/conversation/message`, {
              method: "POST",
              headers,
              body: JSON.stringify({ message: "hello", contextId: "p12_auth" }),
            })
          ).status,
        ).toBe(200);
        expect((await fetch(`${srv.baseUrl}/api/multiagent/traces`, { headers })).status).toBe(200);

        const nodeRes = await fetch(`${srv.baseUrl}/api/knowledge/node`, {
          method: "POST",
          headers,
          body: JSON.stringify({ type: "PROJECT", canonicalName: "Phase12AuthorizedProject" }),
        });
        expect(nodeRes.status).toBe(200);
        expect((await fetch(`${srv.baseUrl}/api/knowledge/stats`, { headers })).status).toBe(200);
      } finally {
        await srv.close();
      }
    });

    it("preserves exact 129 unique LIVE_TOOLS declarations and Lockdown / Emergency Stop invariants", () => {
      const declarations = LIVE_TOOLS[0].functionDeclarations;
      expect(declarations).toHaveLength(129);
      const uniqueNames = new Set(declarations.map((d: { name: string }) => d.name));
      expect(uniqueNames.size).toBe(129);

      expect(LOCKDOWN_ALLOWLIST.has("triggerEmergencyStop")).toBe(true);
      expect(LOCKDOWN_ALLOWLIST.has("getEmergencyStopStatus")).toBe(true);
      expect(LOCKDOWN_ALLOWLIST.has("resetEmergencyStop")).toBe(true);
    });
  });
});
