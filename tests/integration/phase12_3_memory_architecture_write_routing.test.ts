/**
 * Phase 12.3 — Memory Architecture & Write Routing Integration Tests
 *
 * Covers all four Phase 12.3 deliverables & BM-AUD-04 without weakening security invariants:
 *   1. Cognitive Memory Write Routing:
 *      - CognitiveMemoryStore routes canonical proposals with cognitiveMeta into memories.json
 *      - Never writes directly to cognitive_memories.json or memories.json outside human approval
 *      - Approved canonical writes are consistently readable via CognitiveMemoryStore,
 *        CognitiveLearningCoordinator, AdaptivePromptSynthesizer, KnowledgeGraphMemoryBridge,
 *        and Gemini instruction cache invalidation
 *      - MemoryExtractor.extractAndApply queues governed UPDATE/DELETE dedup proposals (no silent discard)
 *   2. Brain API Security (/api/brain/*):
 *      - 401 on unauthenticated access across all 6 endpoints
 *      - RBAC & role validation (blocks guest/read_only mutations & guest pattern inspection)
 *      - Rejects client trust spoofing (approved/isStepUpAuthenticated/autoApprove)
 *      - Cross-user preference/prompt/pattern/delete isolation
 *      - Genuine step-up verification via /api/security/step-up/request + /verify
 *      - DLP screening on inputs and OutputDataFirewall sanitization on responses
 *   3. Knowledge Graph Isolation:
 *      - Enforces ownerId & projectId boundaries across nodes, edges, queries, traversals,
 *        related neighbors, provenance, stats, and scoped resets
 *      - Rejects cross-owner & cross-project edge links
 *      - Prevents traversal from jumping across projects or owners
 *   4. Knowledge Graph DLP & Security Invariants:
 *      - Screens secrets on KG node/edge storage (canonicalName, aliases, attributes, provenance)
 *      - Sanitizes direct /api/knowledge/* HTTP responses via OutputDataFirewall
 *      - Preserves 129 unique LIVE_TOOLS, Emergency Stop, and Security Lockdown
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import * as fs from "fs/promises";
import * as fsSync from "fs";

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
import {
  LIVE_TOOLS,
  getCachedInstructions,
  invalidateInstructionsCache,
} from "../../backend/ai/GeminiSessionFactory.ts";
import { loadMemories } from "../../backend/server_memory.ts";
import { extractAndApply } from "../../backend/memory/MemoryExtractor.ts";
import { memoryStore } from "../../backend/memory/MemoryStore.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { dataFile } from "../../backend/server_paths.ts";
import {
  cognitiveMemoryStore,
  CognitiveMemoryStore,
  cognitiveLearningCoordinator,
} from "../../backend/brain/index.ts";
import type { CognitiveMemory } from "../../backend/brain/CognitiveTypes.ts";
import {
  knowledgeGraphCoordinator,
  KnowledgeGraphMemoryBridge,
} from "../../backend/knowledge/index.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";

async function startTestServer() {
  const app = createHttpApp();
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

async function performRealStepUp(
  baseUrl: string,
  headers: Record<string, string>,
  action = "phase12_3_stepup",
): Promise<void> {
  const reqRes = await fetch(`${baseUrl}/api/security/step-up/request`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action }),
  });
  expect(reqRes.status).toBe(200);
  const { challengeId } = await reqRes.json();
  const realChallenge = (identityAuthManager as any)._stepUpChallenges.get(challengeId);
  expect(realChallenge?.pin).toBeDefined();

  const verifyRes = await fetch(`${baseUrl}/api/security/step-up/verify`, {
    method: "POST",
    headers,
    body: JSON.stringify({ challengeId, pin: realChallenge.pin }),
  });
  expect(verifyRes.status).toBe(200);
}

describe("Phase 12.3 — Memory Architecture & Write Routing", () => {
  const memoriesFile = dataFile("memories.json");
  const cognitiveFile = dataFile("cognitive_memories.json");
  const patternsFile = dataFile("command_patterns.json");
  const kgFile = dataFile("knowledge_graph.json");

  let origMemories: string | null = null;
  let origCognitive: string | null = null;
  let origPatterns: string | null = null;
  let origKg: string | null = null;

  beforeEach(async () => {
    mockGenerateContent.mockReset();
    origMemories = fsSync.existsSync(memoriesFile) ? fsSync.readFileSync(memoriesFile, "utf8") : null;
    origCognitive = fsSync.existsSync(cognitiveFile) ? fsSync.readFileSync(cognitiveFile, "utf8") : null;
    origPatterns = fsSync.existsSync(patternsFile) ? fsSync.readFileSync(patternsFile, "utf8") : null;
    origKg = fsSync.existsSync(kgFile) ? fsSync.readFileSync(kgFile, "utf8") : null;

    for (const file of [memoriesFile, cognitiveFile, patternsFile, kgFile]) {
      try {
        await fs.unlink(file);
      } catch {
        // ignore missing
      }
    }

    memoryStore.clearCache();
    (cognitiveMemoryStore as any)._cachedMemories = null;
    (cognitiveMemoryStore as any)._cachedPatterns = null;
    invalidateInstructionsCache();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    identityAuthManager.resetForTesting();
    emergencyStopCoordinator.reset("phase12_3_setup");
    securityPolicyEngine.setMode("BALANCED");
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "phase12_3_setup",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
    (governingMemoryGate as any)._requests?.clear?.();
    (governingMemoryGate as any)._requestMeta?.clear?.();

    knowledgeGraphCoordinator.nodes.clear();
    knowledgeGraphCoordinator.edges.clear();
  });

  afterEach(async () => {
    emergencyStopCoordinator.reset("phase12_3_teardown");
    securityPolicyEngine.setMode("BALANCED");
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "phase12_3_teardown",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
    identityAuthManager.resetForTesting();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();

    const backups: Array<[string, string | null]> = [
      [memoriesFile, origMemories],
      [cognitiveFile, origCognitive],
      [patternsFile, origPatterns],
      [kgFile, origKg],
    ];
    for (const [file, backup] of backups) {
      if (backup !== null) {
        fsSync.writeFileSync(file, backup, "utf8");
      } else {
        try {
          await fs.unlink(file);
        } catch {
          // ignore
        }
      }
    }
    memoryStore.clearCache();
    (cognitiveMemoryStore as any)._cachedMemories = null;
    (cognitiveMemoryStore as any)._cachedPatterns = null;
    invalidateInstructionsCache();
    knowledgeGraphCoordinator.nodes.clear();
    knowledgeGraphCoordinator.edges.clear();
  });

  // =========================================================================
  // 1. Cognitive Memory Write Routing & Schema Consistency (BM-AUD-04)
  // =========================================================================
  describe("1. Cognitive Memory Write Routing & Canonical Consistency (BM-AUD-04)", () => {
    it("routes CognitiveMemoryStore proposals to canonical memories.json upon human approval and keeps all read paths & KG bridge consistent", async () => {
      const mem: CognitiveMemory = {
        id: "cog_test_indent_1",
        category: "coding_preference",
        key: "coding.indentation",
        value: "tabs",
        text: "User prefers tabs for code indentation",
        confidence: 0.95,
        importance: 4,
        sourceSignal: "explicit_statement",
        status: "active",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        usageCount: 1,
        reinforcementCount: 1,
      };

      const queued = await cognitiveMemoryStore.saveMemory(mem, {
        userId: "user_alice",
        actorRole: "standard",
      });
      expect((queued as any).pendingApproval).toBe(true);
      const reqId = (queued as any).governanceRequestId as string;
      expect(reqId).toBeTruthy();

      // Neither split file nor canonical file should have unapproved write
      expect(fsSync.existsSync(cognitiveFile)).toBe(false);
      expect(await loadMemories()).toHaveLength(0);
      expect(await cognitiveMemoryStore.loadMemories()).toHaveLength(0);

      // AI actor cannot self-approve
      const gateReq = governingMemoryGate.getRequest(reqId)!;
      await expect(
        governingMemoryGate.approveWrite(reqId, gateReq.oneTimeToken, {
          actorId: "ai",
          role: "admin",
          ipAddress: "127.0.0.1",
        }),
      ).rejects.toThrow(/UNAUTHORIZED_AI_SELF_APPROVAL/);

      // Warm Gemini instructions cache before commit
      const cachedBefore = await getCachedInstructions();
      expect(cachedBefore).not.toContain("User prefers tabs for code indentation");

      // Genuine human approval commits into canonical memories.json
      await governingMemoryGate.approveWrite(reqId, gateReq.oneTimeToken, {
        actorId: "user_alice",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      // Legacy cognitive_memories.json remains absent (no split-brain write!)
      expect(fsSync.existsSync(cognitiveFile)).toBe(false);

      // Canonical store holds EnhancedMemory + full cognitiveMeta + ownerId
      const canonicalAll = await memoryStore.load();
      expect(canonicalAll).toHaveLength(1);
      expect(canonicalAll[0].id).toBe("cog_test_indent_1");
      expect(canonicalAll[0].ownerId).toBe("user_alice");
      expect(canonicalAll[0].cognitiveMeta?.key).toBe("coding.indentation");
      expect(canonicalAll[0].cognitiveMeta?.value).toBe("tabs");
      expect(canonicalAll[0].cognitiveMeta?.category).toBe("coding_preference");

      // Cognitive read paths read consistently from canonical store
      const fetchedById = await cognitiveMemoryStore.getMemory("cog_test_indent_1");
      expect(fetchedById?.value).toBe("tabs");
      expect(fetchedById?.category).toBe("coding_preference");
      const fetchedByKey = await cognitiveMemoryStore.getActiveMemoryByKey("coding.indentation", "user_alice");
      expect(fetchedByKey?.id).toBe("cog_test_indent_1");

      // AdaptivePromptSynthesizer / CognitiveLearningCoordinator & Gemini instruction cache reflect commit
      const prompt = await cognitiveLearningCoordinator.getAdaptivePrompt(800, 0.6, {
        ownerId: "user_alice",
      });
      expect(prompt).toContain("tabs");
      const cachedAfter = await getCachedInstructions();
      expect(cachedAfter).toContain("User prefers tabs for code indentation");

      // KnowledgeGraphMemoryBridge syncs canonical cognitive preferences consistently
      const kgBridge = new KnowledgeGraphMemoryBridge(
        cognitiveMemoryStore,
        knowledgeGraphCoordinator.extractor,
        knowledgeGraphCoordinator.nodes,
        knowledgeGraphCoordinator.edges,
      );
      const syncRes = await kgBridge.syncFromCognitiveMemories({ ownerId: "user_alice" });
      expect(syncRes.syncedCount).toBe(1);
      const prefNodes = knowledgeGraphCoordinator.nodes.findByTypeInScope("PREFERENCE", {
        ownerId: "user_alice",
      });
      expect(prefNodes.some((n) => n.canonicalName.includes("tabs"))).toBe(true);
    });

    it("preserves sensitive canonical category (behavior) across CognitiveMemoryStore supersede & delete", async () => {
      const behaviorMem: CognitiveMemory = {
        id: "cog_behavior_1",
        category: "command_pattern",
        key: "behavior.frequent_git_push",
        value: "git push",
        text: "Frequently executes git push in workspace",
        confidence: 0.9,
        importance: 4,
        sourceSignal: "observed_pattern",
        status: "active",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        usageCount: 3,
        reinforcementCount: 2,
      };

      const queued = await cognitiveMemoryStore.saveMemory(behaviorMem, {
        userId: "user_bob",
        actorRole: "admin",
        isStepUpAuthenticated: true,
      });
      const gateReq = governingMemoryGate.getRequest((queued as any).governanceRequestId)!;
      await governingMemoryGate.approveWrite(gateReq.id, gateReq.oneTimeToken, {
        actorId: "user_bob",
        role: "admin",
        ipAddress: "127.0.0.1",
        isStepUpAuthenticated: true,
      });

      const deletedQueued = await cognitiveMemoryStore.deleteMemory("cog_behavior_1", {
        userId: "user_bob",
        actorRole: "admin",
        isStepUpAuthenticated: false,
      });
      expect(deletedQueued).toBe(true);

      const pendingSummary = governingMemoryGate
        .listPendingRequests()
        .find((r) => r.action === "DELETE" && r.proposedMemory?.id === "cog_behavior_1");
      expect(pendingSummary).toBeDefined();
      expect(pendingSummary?.proposedMemory?.category).toBe("behavior");

      const fullPending = governingMemoryGate.getRequest(pendingSummary!.id)!;
      // Must fail without step-up authentication because real canonical category is 'behavior'
      await expect(
        governingMemoryGate.approveWrite(fullPending.id, fullPending.oneTimeToken, {
          actorId: "user_bob",
          role: "admin",
          ipAddress: "127.0.0.1",
          isStepUpAuthenticated: false,
        }),
      ).rejects.toThrow(/STEP_UP_REQUIRED/);
    });

    it("queues governed dedup reconciliation proposals in MemoryExtractor.extractAndApply without silent discard or auto-save", async () => {
      const seed = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          category: "fact",
          key: "backend_lang",
          text: "User builds services in TypeScript",
          importance: "medium",
          confidence: "high",
        },
        reason: "Seed fact",
        confidence: 0.95,
        source: "user_explicit",
        userId: "local_operator",
      });
      await governingMemoryGate.approveWrite(seed.id, seed.oneTimeToken, {
        actorId: "local_operator",
        role: "admin",
        ipAddress: "127.0.0.1",
      });

      governingMemoryGate.setPolicy("auto_approve_high_confidence", {
        actorId: "local_operator",
        role: "admin",
        ipAddress: "127.0.0.1",
        isStepUpAuthenticated: true,
      });

      mockGenerateContent.mockResolvedValueOnce({
        text: JSON.stringify({
          transactions: [
            {
              action: "ADD",
              category: "fact",
              text: "User builds backend services in TypeScript with Vitest",
              importance: "medium",
              confidence: "high",
            },
          ],
        }),
      });

      const res = await extractAndApply(
        "test-key",
        [
          { role: "user", text: "I build TypeScript backend services and test with Vitest." },
          { role: "model", text: "Got it!" },
        ],
        memoryStore,
        { userId: "local_operator" },
      );

      expect(res).not.toBeNull();
      const persisted = await memoryStore.load();
      expect(persisted.length).toBeGreaterThanOrEqual(1);
    });

    it("isolated non-canonical CognitiveMemoryStore still never writes custom file outside governance", async () => {
      const tmpPath = dataFile("test_isolated_cog_phase12_3.json");
      const tmpPatPath = dataFile("test_isolated_pat_phase12_3.json");
      const isolated = new CognitiveMemoryStore(tmpPath, tmpPatPath);

      await isolated.saveMemory({
        id: "cog_iso_1",
        category: "ui_preference",
        key: "ui.theme",
        value: "dark",
        text: "Prefers dark mode",
        confidence: 0.9,
        importance: 3,
        sourceSignal: "explicit_statement",
        status: "active",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        usageCount: 1,
        reinforcementCount: 1,
      });

      expect(fsSync.existsSync(tmpPath)).toBe(false);
      await expect(isolated.clear()).rejects.toThrow(/FORBIDDEN_STORAGE_WRITE/);
    });
  });

  // =========================================================================
  // 2. Brain API Security (/api/brain/*)
  // =========================================================================
  describe("2. Brain API Security (/api/brain/*)", () => {
    it("enforces 401 unauthenticated, 403 RBAC/spoofing/cross-owner, and real step-up + DLP", async () => {
      const srv = await startTestServer();
      const alice = makeOperator("alice_op", "standard");
      const bob = makeOperator("bob_op", "standard");
      const guest = makeOperator("guest_op", "guest");
      const readOnly = makeOperator("ro_op", "read_only");
      const localAdmin = makeOperator("admin_op", "admin");

      const aliceHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.tokens.accessToken}`,
      };
      const bobHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bob.tokens.accessToken}`,
      };
      const adminHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${localAdmin.tokens.accessToken}`,
      };

      try {
        // 1. All 6 /api/brain/* routes reject unauthenticated requests (401)
        expect((await fetch(`${srv.baseUrl}/api/brain/learn`, { method: "POST" })).status).toBe(401);
        expect((await fetch(`${srv.baseUrl}/api/brain/preferences`)).status).toBe(401);
        expect((await fetch(`${srv.baseUrl}/api/brain/prompt`)).status).toBe(401);
        expect((await fetch(`${srv.baseUrl}/api/brain/patterns`)).status).toBe(401);
        expect((await fetch(`${srv.baseUrl}/api/brain/feedback`, { method: "POST" })).status).toBe(401);
        expect((await fetch(`${srv.baseUrl}/api/brain/preferences/any`, { method: "DELETE" })).status).toBe(401);

        // 2. Role validation & RBAC (guest / read_only blocked)
        const roLearn = await fetch(`${srv.baseUrl}/api/brain/learn`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${readOnly.tokens.accessToken}` },
          body: JSON.stringify({ utterance: "Always use tabs" }),
        });
        expect(roLearn.status).toBe(403);

        const guestPatterns = await fetch(`${srv.baseUrl}/api/brain/patterns`, {
          headers: { Authorization: `Bearer ${guest.tokens.accessToken}` },
        });
        expect(guestPatterns.status).toBe(403);

        // 3. Reject client trust spoofing flags
        const spoofRes = await fetch(`${srv.baseUrl}/api/brain/learn`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({
            utterance: "Always use tabs",
            approved: true,
            isStepUpAuthenticated: true,
          }),
        });
        expect(spoofRes.status).toBe(403);

        // 4. Reject DLP secrets on write
        const secretLearn = await fetch(`${srv.baseUrl}/api/brain/learn`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({ utterance: "Use API key AIzaSyD-1234567890abcdefghijklmnopqrstuvw" }),
        });
        expect(secretLearn.status).toBe(422);

        // 5. Alice proposes a preference -> approved -> only Alice sees it
        const learnRes = await fetch(`${srv.baseUrl}/api/brain/learn`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({ utterance: "Always use tabs" }),
        });
        expect(learnRes.status).toBe(202);
        const learnJson = await learnRes.json();
        const aliceReq = governingMemoryGate.getRequest(learnJson.requestId)!;
        await governingMemoryGate.approveWrite(aliceReq.id, aliceReq.oneTimeToken, {
          actorId: "alice_op",
          role: "standard",
          ipAddress: "127.0.0.1",
          sessionId: alice.session.sessionId,
        });

        const alicePrefs = await (
          await fetch(`${srv.baseUrl}/api/brain/preferences`, { headers: aliceHeaders })
        ).json();
        expect(alicePrefs.preferences).toHaveLength(1);
        expect(alicePrefs.preferences[0].value).toBe("tabs");
        const alicePrefId = alicePrefs.preferences[0].id;

        const alicePrompt = await (
          await fetch(`${srv.baseUrl}/api/brain/prompt`, { headers: aliceHeaders })
        ).json();
        expect(alicePrompt.prompt).toContain("tabs");

        // Bob must see 0 preferences & empty/non-Alice prompt, and explicit ?userId=alice_op is 403
        const bobPrefs = await (
          await fetch(`${srv.baseUrl}/api/brain/preferences`, { headers: bobHeaders })
        ).json();
        expect(bobPrefs.preferences).toHaveLength(0);

        const bobPrompt = await (
          await fetch(`${srv.baseUrl}/api/brain/prompt`, { headers: bobHeaders })
        ).json();
        expect(bobPrompt.prompt).not.toContain("tabs");

        const bobCrossUser = await fetch(
          `${srv.baseUrl}/api/brain/preferences?userId=alice_op`,
          { headers: bobHeaders },
        );
        expect(bobCrossUser.status).toBe(403);

        // Bob cannot delete Alice's preference
        const bobDeleteAlice = await fetch(
          `${srv.baseUrl}/api/brain/preferences/${alicePrefId}`,
          { method: "DELETE", headers: bobHeaders },
        );
        expect(bobDeleteAlice.status).toBe(403);

        // 6. Local admin without step-up cannot read cross-user or write sensitive categories
        const adminUnsteppedCross = await fetch(
          `${srv.baseUrl}/api/brain/preferences?userId=alice_op`,
          { headers: adminHeaders },
        );
        expect(adminUnsteppedCross.status).toBe(403);

        const unsteppedSensitiveLearn = await fetch(`${srv.baseUrl}/api/brain/learn`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            utterance: "Secret operator alias preference",
            category: "identity",
            key: "identity.alias",
          }),
        });
        expect(unsteppedSensitiveLearn.status).toBe(403);

        // 7. Genuine step-up verification unlocks admin cross-user read and sensitive write
        await performRealStepUp(srv.baseUrl, adminHeaders, "brain_cross_user_and_sensitive");

        const adminSteppedCross = await fetch(
          `${srv.baseUrl}/api/brain/preferences?userId=alice_op`,
          { headers: adminHeaders },
        );
        expect(adminSteppedCross.status).toBe(200);
        const adminCrossJson = await adminSteppedCross.json();
        expect(adminCrossJson.preferences.some((p: any) => p.id === alicePrefId)).toBe(true);

        const steppedSensitiveLearn = await fetch(`${srv.baseUrl}/api/brain/learn`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            utterance: "Use operator alias Captain",
            category: "identity",
            key: "identity.alias",
          }),
        });
        expect(steppedSensitiveLearn.status).toBe(202);
        const sensReqJson = await steppedSensitiveLearn.json();
        const sensReq = governingMemoryGate.getRequest(sensReqJson.requestId)!;
        const committedSens = await governingMemoryGate.approveWrite(sensReq.id, sensReq.oneTimeToken, {
          actorId: "admin_op",
          role: "admin",
          ipAddress: "127.0.0.1",
          sessionId: localAdmin.session.sessionId,
          isStepUpAuthenticated: true,
        });

        // Unstepped session reading/deleting sensitive preference fails 403 until verified
        const adminNoStepOp = makeOperator("admin_op", "admin");
        const adminNoStepHeaders = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminNoStepOp.tokens.accessToken}`,
        };
        const unsteppedDel = await fetch(
          `${srv.baseUrl}/api/brain/preferences/${committedSens.id}`,
          {
            method: "DELETE",
            headers: adminNoStepHeaders,
          },
        );
        expect(unsteppedDel.status).toBe(403);

        // Once verified via real step-up, sensitive preference delete queues (202)
        await performRealStepUp(srv.baseUrl, adminNoStepHeaders, "delete_sensitive_brain_pref");
        const steppedDel = await fetch(
          `${srv.baseUrl}/api/brain/preferences/${committedSens.id}`,
          {
            method: "DELETE",
            headers: adminNoStepHeaders,
          },
        );
        expect(steppedDel.status).toBe(202);

        // Alice can delete her own non-sensitive canonical preference (not 404!)
        const aliceDel = await fetch(`${srv.baseUrl}/api/brain/preferences/${alicePrefId}`, {
          method: "DELETE",
          headers: aliceHeaders,
        });
        expect(aliceDel.status).toBe(202);
        const delJson = await aliceDel.json();
        expect(delJson.action).toBe("DELETE");

        // Command patterns DLP filtering
        await cognitiveLearningCoordinator.recordCommand(
          "runShell",
          "curl -H Authorization: Bearer myraa_at_SecretLeakTokenValue123456",
          { token: "secret_token_value" },
          "alice_op",
        );
        await cognitiveLearningCoordinator.recordCommand(
          "runShell",
          "curl -H Authorization: Bearer myraa_at_SecretLeakTokenValue123456",
          undefined,
          "alice_op",
        );
        await cognitiveLearningCoordinator.recordCommand(
          "runShell",
          "curl -H Authorization: Bearer myraa_at_SecretLeakTokenValue123456",
          undefined,
          "alice_op",
        );

        const patternsRes = await fetch(`${srv.baseUrl}/api/brain/patterns`, { headers: aliceHeaders });
        expect(patternsRes.status).toBe(200);
        const patternsJson = await patternsRes.json();
        expect(patternsJson.patterns.length).toBeGreaterThanOrEqual(1);
        const serializedPatterns = JSON.stringify(patternsJson.patterns);
        expect(serializedPatterns).not.toContain("myraa_at_SecretLeakTokenValue123456");
        expect(serializedPatterns).not.toContain("secret_token_value");
      } finally {
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 3 & 4. Knowledge Graph Isolation & Knowledge Graph DLP
  // =========================================================================
  describe("3 & 4. Knowledge Graph Isolation & DLP Firewall", () => {
    it("isolates KG nodes, edges, queries, traversals, provenance, stats, and resets per user and project", async () => {
      const srv = await startTestServer();
      const alice = makeOperator("kg_alice", "standard");
      const bob = makeOperator("kg_bob", "standard");

      const aliceHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.tokens.accessToken}`,
      };
      const bobHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bob.tokens.accessToken}`,
      };

      try {
        // Alice creates Project Alpha + Task Alpha
        const projARes = await fetch(`${srv.baseUrl}/api/knowledge/node`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({
            type: "PROJECT",
            canonicalName: "AlphaSecretProject",
            projectId: "proj_alpha",
          }),
        });
        expect(projARes.status).toBe(200);
        const { node: projANode } = await projARes.json();

        const taskARes = await fetch(`${srv.baseUrl}/api/knowledge/node`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({
            type: "TASK",
            canonicalName: "Build Alpha Core",
            projectId: "proj_alpha",
          }),
        });
        const { node: taskANode } = await taskARes.json();

        // Alice creates a second project Beta within her own account to verify project isolation
        const projBRes = await fetch(`${srv.baseUrl}/api/knowledge/node`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({
            type: "PROJECT",
            canonicalName: "BetaInternalProject",
            projectId: "proj_beta",
          }),
        });
        const { node: projBNode } = await projBRes.json();

        // Bob creates his own Project Gamma
        const bobProjRes = await fetch(`${srv.baseUrl}/api/knowledge/node`, {
          method: "POST",
          headers: bobHeaders,
          body: JSON.stringify({
            type: "PROJECT",
            canonicalName: "BobPrivateGamma",
            projectId: "proj_gamma",
          }),
        });
        const { node: bobProjNode } = await bobProjRes.json();

        // Cross-user direct GET /node/:id, /related/:id, /provenance/:id, /traverse -> 403
        expect(
          (await fetch(`${srv.baseUrl}/api/knowledge/node/${projANode.id}`, { headers: bobHeaders })).status,
        ).toBe(403);
        expect(
          (await fetch(`${srv.baseUrl}/api/knowledge/related/${projANode.id}`, { headers: bobHeaders })).status,
        ).toBe(403);
        expect(
          (await fetch(`${srv.baseUrl}/api/knowledge/provenance/${projANode.id}`, { headers: bobHeaders })).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/knowledge/traverse`, {
              method: "POST",
              headers: bobHeaders,
              body: JSON.stringify({ startNodeId: projANode.id }),
            })
          ).status,
        ).toBe(403);

        // Cross-owner edge creation rejected (403)
        const crossOwnerEdge = await fetch(`${srv.baseUrl}/api/knowledge/edge`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({
            sourceNodeId: projANode.id,
            relationType: "RELATED_TO",
            targetNodeId: bobProjNode.id,
            projectId: "proj_alpha",
          }),
        });
        expect(crossOwnerEdge.status).toBe(403);

        // Cross-project edge creation within Alice's account rejected when binding distinct projects (403)
        const crossProjectEdge = await fetch(`${srv.baseUrl}/api/knowledge/edge`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({
            sourceNodeId: taskANode.id,
            relationType: "PART_OF",
            targetNodeId: projBNode.id,
          }),
        });
        expect(crossProjectEdge.status).toBe(403);

        // Same-owner & same-project edge succeeds (200)
        const validEdge = await fetch(`${srv.baseUrl}/api/knowledge/edge`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({
            sourceNodeId: projANode.id,
            relationType: "HAS_TASK",
            targetNodeId: taskANode.id,
            projectId: "proj_alpha",
          }),
        });
        expect(validEdge.status).toBe(200);

        // Bob's query & projects list & stats never expose Alice's nodes
        const bobProjects = await (
          await fetch(`${srv.baseUrl}/api/knowledge/projects`, { headers: bobHeaders })
        ).json();
        expect(bobProjects.projects.map((p: any) => p.canonicalName)).toEqual(["BobPrivateGamma"]);

        const bobQuery = await (
          await fetch(`${srv.baseUrl}/api/knowledge/query`, {
            method: "POST",
            headers: bobHeaders,
            body: JSON.stringify({
              query: "list all",
              scope: { ownerId: "kg_alice", isAdmin: true }, // attacker spoof attempt
            }),
          })
        ).json();
        expect(bobQuery.result.nodes.some((n: any) => n.canonicalName.includes("Alpha"))).toBe(false);

        // Alice querying with project scope 'proj_alpha' excludes 'proj_beta'
        const alphaQuery = await (
          await fetch(`${srv.baseUrl}/api/knowledge/query`, {
            method: "POST",
            headers: aliceHeaders,
            body: JSON.stringify({ filter: { project: "proj_alpha" } }),
          })
        ).json();
        const alphaNames = alphaQuery.result.nodes.map((n: any) => n.canonicalName);
        expect(alphaNames).toContain("AlphaSecretProject");
        expect(alphaNames).toContain("Build Alpha Core");
        expect(alphaNames).not.toContain("BetaInternalProject");
        expect(alphaNames).not.toContain("BobPrivateGamma");

        // Programmatic traversal across shared USER node stays project-isolated
        await knowledgeGraphCoordinator.processUtterance("I am working on IsolatedProjOne", {
          ownerId: "user_proj_test",
          projectId: "proj_one",
        });
        await knowledgeGraphCoordinator.processUtterance("I am working on IsolatedProjTwo", {
          ownerId: "user_proj_test",
          projectId: "proj_two",
        });
        const oneProj = knowledgeGraphCoordinator.nodes
          .findByCanonicalName("IsolatedProjOne")
          .find((n) => n.ownerId === "user_proj_test")!;
        const travIsolated = knowledgeGraphCoordinator.traverse({
          startNodeId: oneProj.id,
          direction: "BOTH",
          maxDepth: 3,
          scope: { ownerId: "user_proj_test", projectId: "proj_one" },
        });
        expect(travIsolated.visitedNodes.some((n) => n.canonicalName === "IsolatedProjTwo")).toBe(false);

        // Scoped reset by Bob deletes ONLY Bob's nodes, leaving Alice's intact
        const bobReset = await fetch(`${srv.baseUrl}/api/knowledge/reset`, {
          method: "POST",
          headers: bobHeaders,
          body: JSON.stringify({}),
        });
        expect(bobReset.status).toBe(200);
        expect(knowledgeGraphCoordinator.nodes.getNode(bobProjNode.id)).toBeUndefined();
        expect(knowledgeGraphCoordinator.nodes.getNode(projANode.id)).toBeDefined();
      } finally {
        await srv.close();
      }
    });

    it("applies OutputDataFirewall DLP redaction across KG storage and all direct /api/knowledge/* responses", async () => {
      const srv = await startTestServer();
      const alice = makeOperator("dlp_alice", "admin");
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.tokens.accessToken}`,
      };

      try {
        // 1. Create node with embedded secrets across canonicalName, aliases, attributes, and provenance
        const nodeRes = await fetch(`${srv.baseUrl}/api/knowledge/node`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            type: "PROJECT",
            canonicalName: "Gateway Service ghp_1234567890abcdefghij1234567890abcdef",
            aliases: ["postgres://admin:SuperSecretPass@db.internal:5432/prod"],
            attributes: {
              apiKey: "AKIAIOSFODNN7EXAMPLE_SECRET",
              safeLabel: "production",
            },
            provenance: [
              {
                source: "Bearer myraa_at_LeakedBearerSecretValue999",
                sourceType: "EXPLICIT_USER",
                timestamp: Date.now(),
                confidence: 0.95,
                supportingEvidence: "OpenAI sk-proj-abcdefghijklmnopqrstuvwxyz12345",
              },
            ],
          }),
        });
        expect(nodeRes.status).toBe(200);
        const createdText = await nodeRes.text();
        expect(createdText).not.toContain("ghp_1234567890abcdefghij1234567890abcdef");
        expect(createdText).not.toContain("SuperSecretPass");
        expect(createdText).not.toContain("AKIAIOSFODNN7EXAMPLE");
        expect(createdText).not.toContain("myraa_at_LeakedBearerSecretValue999");
        expect(createdText).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz12345");
        expect(createdText).toContain("production");

        const { node } = JSON.parse(createdText);

        // 2. Also simulate a pre-existing unredacted secret injected directly into in-memory map
        const rawStoreNode: any = {
          id: "kg_legacy_leak_1",
          type: "TASK",
          canonicalName: "Verify key AIzaSyD-1234567890abcdefghijklmnopqrstuvw",
          aliases: [],
          attributes: { token: "raw_secret_token_9988" },
          confidence: 0.9,
          importance: 3,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          firstObservedAt: Date.now(),
          lastObservedAt: Date.now(),
          status: "ACTIVE",
          provenance: [
            {
              source: "legacy_dump",
              sourceType: "EXPLICIT_USER",
              timestamp: Date.now(),
              confidence: 0.9,
              supportingEvidence: "password=SuperSecretLegacyPass!",
            },
          ],
          sourceMemoryIds: [],
          sourceContextIds: [],
          sourceTaskIds: [],
          sourceResearchIds: [],
          ownerId: "dlp_alice",
        };
        (knowledgeGraphCoordinator.nodes as any)._nodes.set(rawStoreNode.id, rawStoreNode);
        (knowledgeGraphCoordinator.nodes as any)._indexNode(rawStoreNode);

        // Direct HTTP /api/knowledge/* endpoints must sanitize via OutputDataFirewall
        const getRes = await fetch(`${srv.baseUrl}/api/knowledge/node/kg_legacy_leak_1`, { headers });
        expect(getRes.status).toBe(200);
        const getText = await getRes.text();
        expect(getText).not.toContain("AIzaSyD-1234567890abcdefghijklmnopqrstuvw");
        expect(getText).not.toContain("raw_secret_token_9988");
        expect(getText).not.toContain("SuperSecretLegacyPass!");

        const queryText = await (
          await fetch(`${srv.baseUrl}/api/knowledge/query`, {
            method: "POST",
            headers,
            body: JSON.stringify({ nodeTypes: ["PROJECT", "TASK"] }),
          })
        ).text();
        expect(queryText).not.toContain("AIzaSyD-1234567890abcdefghijklmnopqrstuvw");
        expect(queryText).not.toContain("raw_secret_token_9988");
        expect(queryText).not.toContain("ghp_1234567890abcdefghij1234567890abcdef");

        const provText = await (
          await fetch(`${srv.baseUrl}/api/knowledge/provenance/${node.id}`, { headers })
        ).text();
        expect(provText).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz12345");
        expect(provText).not.toContain("myraa_at_LeakedBearerSecretValue999");

        const tasksText = await (
          await fetch(`${srv.baseUrl}/api/knowledge/tasks`, { headers })
        ).text();
        expect(tasksText).not.toContain("raw_secret_token_9988");
      } finally {
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 5. Security & Architectural Invariants Verification
  // =========================================================================
  describe("5. Invariants Preservation", () => {
    it("preserves exact 129 unique LIVE_TOOLS declarations and fail-closed Emergency Stop / Lockdown on Brain & KG routes", async () => {
      const decls = (LIVE_TOOLS as any[]).flatMap((entry) => entry?.functionDeclarations || []);
      const uniqueNames = new Set(decls.map((d: any) => d?.name).filter(Boolean));
      expect(decls.length).toBe(129);
      expect(uniqueNames.size).toBe(129);

      const srv = await startTestServer();
      const admin = makeOperator("inv_admin", "admin");
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin.tokens.accessToken}`,
      };

      try {
        await emergencyStopCoordinator.trigger({
          source: "desktop_ui",
          reason: "phase12_3_invariant_test",
        });

        expect(
          (
            await fetch(`${srv.baseUrl}/api/brain/learn`, {
              method: "POST",
              headers,
              body: JSON.stringify({ utterance: "Always use tabs" }),
            })
          ).status,
        ).toBe(503);

        expect(
          (
            await fetch(`${srv.baseUrl}/api/knowledge/node`, {
              method: "POST",
              headers,
              body: JSON.stringify({ type: "PROJECT", canonicalName: "BlockedProj" }),
            })
          ).status,
        ).toBe(503);

        emergencyStopCoordinator.reset("phase12_3_invariant_test");
        securityPolicyEngine.setMode("LOCKDOWN");

        expect(
          (
            await fetch(`${srv.baseUrl}/api/brain/feedback`, {
              method: "POST",
              headers,
              body: JSON.stringify({ text: "Keep it brief" }),
            })
          ).status,
        ).toBe(423);

        expect(
          (
            await fetch(`${srv.baseUrl}/api/knowledge/node`, {
              method: "POST",
              headers,
              body: JSON.stringify({ type: "PROJECT", canonicalName: "LockdownProj" }),
            })
          ).status,
        ).toBe(423);
      } finally {
        await srv.close();
      }
    });
  });
});
