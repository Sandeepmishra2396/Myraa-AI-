/**
 * Phase 14.2 — Integration & Regression Tests:
 * Text/Voice Conversation Learning Routing, /api/brain/learn & /api/memories/search,
 * RAM-Only Temporary Learning, Authoritative Owner/Project Scope Propagation,
 * Strict Project Retrieval Isolation, and 129 LIVE_TOOLS Invariant.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import path from "path";
import os from "os";
import { EventEmitter } from "events";

const mockSendClientContent = vi.fn();
const mockSendRealtimeInput = vi.fn();
const mockSendToolResponse = vi.fn();
const mockClose = vi.fn();
const mockGenerateContent = vi.fn();
let capturedCallbacks: any = null;

vi.mock("@google/genai", () => {
  class MockGoogleGenAI {
    live = {
      connect: vi.fn(async (params: any) => {
        capturedCallbacks = params?.callbacks;
        return {
          sendClientContent: mockSendClientContent,
          sendRealtimeInput: mockSendRealtimeInput,
          sendToolResponse: mockSendToolResponse,
          close: mockClose,
        };
      }),
    };
    models = {
      generateContent: mockGenerateContent,
    };
  }
  return {
    GoogleGenAI: MockGoogleGenAI,
    Modality: { AUDIO: "AUDIO" },
    EndSensitivity: { END_SENSITIVITY_HIGH: "END_SENSITIVITY_HIGH" },
    Type: {
      OBJECT: "OBJECT",
      ARRAY: "ARRAY",
      STRING: "STRING",
      NUMBER: "NUMBER",
      INTEGER: "INTEGER",
      BOOLEAN: "BOOLEAN",
    },
  };
});

import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import {
  GeminiSessionFactory,
  LIVE_TOOLS,
  createLiveTurnProcessingState,
  invalidateInstructionsCache,
  processCompletedLiveUserTurn,
} from "../../backend/ai/GeminiSessionFactory.ts";
import { ConversationManager } from "../../backend/conversation/ConversationManager.ts";
import { sessionContextManager } from "../../backend/companion/SessionContextManager.ts";
import { adaptiveContextRetriever } from "../../backend/companion/AdaptiveContextRetriever.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { memoryStore } from "../../backend/memory/MemoryStore.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { cognitiveMemoryStore } from "../../backend/brain/CognitiveMemoryStore.ts";
import { projectStore } from "../../backend/projects/ProjectStore.ts";
import { knowledgeGraphCoordinator } from "../../backend/knowledge/index.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { dataFile } from "../../backend/server_paths.ts";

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

describe("Phase 14.2 — Brain Learning Intent & Authoritative Scope Integration", () => {
  const memoriesFile = dataFile("memories.json");
  const projectsFile = dataFile("projects.json");
  const approvalQueueFile = dataFile("memory_approval_queue.enc");
  const kgFile = dataFile("knowledge_graph.json");

  let backups: Array<[string, string | null]> = [];

  beforeEach(async () => {
    mockSendClientContent.mockReset();
    mockGenerateContent.mockReset();
    capturedCallbacks = null;

    backups = [memoriesFile, projectsFile, approvalQueueFile, kgFile].map((file) => [
      file,
      fsSync.existsSync(file) ? fsSync.readFileSync(file, "utf8") : null,
    ]);

    for (const [file] of backups) {
      try {
        await fs.unlink(file);
      } catch {
        /* ignore */
      }
    }

    memoryStore.clearCache();
    projectStore.clearCache();
    (cognitiveMemoryStore as any)._cachedMemories = null;
    (cognitiveMemoryStore as any)._cachedPatterns = null;
    sessionContextManager.clearAllSessions();
    invalidateInstructionsCache();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    identityAuthManager.resetForTesting();
    emergencyStopCoordinator.reset("phase14_2_setup");
    securityPolicyEngine.setMode("BALANCED");
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "phase14_2_setup",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
    (governingMemoryGate as any)._requests?.clear?.();
    (governingMemoryGate as any)._requestMeta?.clear?.();
    knowledgeGraphCoordinator.nodes.clear();
    knowledgeGraphCoordinator.edges.clear();

    await projectStore.save({
      activeProjectId: "proj_alpha",
      projects: [
        {
          id: "proj_alpha",
          name: "AlphaCore",
          rootPath: path.join(os.tmpdir(), "alpha_core"),
          type: "node_typescript",
          primaryLanguage: "TypeScript",
          frameworks: ["Express"],
          summary: "AlphaCore service",
          ownerId: "alice_op",
          tasks: [],
        },
        {
          id: "proj_beta",
          name: "BetaVault",
          rootPath: path.join(os.tmpdir(), "beta_vault"),
          type: "python",
          primaryLanguage: "Python",
          frameworks: ["FastAPI"],
          summary: "BetaVault service",
          ownerId: "bob_op",
          tasks: [],
        },
      ],
    });
  });

  afterEach(async () => {
    emergencyStopCoordinator.reset("phase14_2_teardown");
    securityPolicyEngine.setMode("BALANCED");
    identityAuthManager.resetForTesting();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    sessionContextManager.clearAllSessions();

    for (const [file, backup] of backups) {
      if (backup !== null) {
        fsSync.writeFileSync(file, backup, "utf8");
      } else {
        try {
          await fs.unlink(file);
        } catch {
          /* ignore */
        }
      }
    }

    memoryStore.clearCache();
    projectStore.clearCache();
    (cognitiveMemoryStore as any)._cachedMemories = null;
    (cognitiveMemoryStore as any)._cachedPatterns = null;
    invalidateInstructionsCache();
    knowledgeGraphCoordinator.nodes.clear();
    knowledgeGraphCoordinator.edges.clear();
  });

  it("REST /api/brain/learn handles all 7 intents, enforces anti-spoofing, isolates RAM temporary learning, and validates project scope", async () => {
    const srv = await startTestServer();
    try {
      const alice = identityAuthManager.createSession({
        identityId: "alice_op",
        role: "standard",
        ipAddress: "127.0.0.1",
        deviceId: "alice_pc",
      });
      const bob = identityAuthManager.createSession({
        identityId: "bob_op",
        role: "standard",
        ipAddress: "127.0.0.1",
        deviceId: "bob_pc",
      });

      const aliceHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${alice.tokens.accessToken}`,
      };
      const bobHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bob.tokens.accessToken}`,
      };

      // 1. Spoofed ownerId / actorId / role rejected with 403
      for (const spoofPayload of [
        { utterance: "Always use tabs", ownerId: "bob_op" },
        { utterance: "Always use tabs", actorId: "admin_op" },
        { utterance: "Always use tabs", role: "admin" },
      ]) {
        const spoofRes = await fetch(`${srv.baseUrl}/api/brain/learn`, {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify(spoofPayload),
        });
        expect(spoofRes.status).toBe(403);
      }

      // 2. Normal question & task instruction create zero proposals
      const qRes = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ utterance: "What is the capital of Japan?" }),
      });
      expect(qRes.status).toBe(200);
      expect(await qRes.json()).toMatchObject({ ok: true, status: "ignored", intent: "normal_chat", persistentWrite: false });

      const taskRes = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ utterance: "Refactor the helper inside MemorySearch.ts" }),
      });
      expect(taskRes.status).toBe(200);
      expect(await taskRes.json()).toMatchObject({ ok: true, status: "ignored", intent: "task_instruction", persistentWrite: false });

      // 3. Learning history is read-only & Rollback is safely deferred
      const histRes = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ utterance: "Show my learning history" }),
      });
      expect(histRes.status).toBe(200);
      expect(await histRes.json()).toMatchObject({ ok: true, status: "read_only", intent: "learning_history", persistentWrite: false });

      const rbRes = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ utterance: "Rollback my last learned rule" }),
      });
      expect(rbRes.status).toBe(200);
      expect(await rbRes.json()).toMatchObject({ ok: true, status: "deferred", intent: "knowledge_rollback", deferredToPhase: "14.5", persistentWrite: false });

      // 4. Temporary learning stored strictly in RAM (zero GoverningMemoryGate requests or disk memories)
      const tempRes = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ utterance: "For this session only, output RFC 7807 JSON" }),
      });
      expect(tempRes.status).toBe(200);
      const tempJson = await tempRes.json();
      expect(tempJson).toMatchObject({
        ok: true,
        status: "temporary_stored",
        intent: "temporary_learning",
        persistentWrite: false,
      });
      expect(governingMemoryGate.listPendingRequests()).toHaveLength(0);
      expect(await memoryStore.load()).toHaveLength(0);

      // Same session + same owner retrieves temporary learning via AdaptiveContextRetriever
      const aliceSessionCtx = await adaptiveContextRetriever.retrieveAndAssembleContext({
        sessionId: alice.session.sessionId,
        ownerId: "alice_op",
        query: "REST response format",
      });
      expect(aliceSessionCtx.assembledCard).toContain("output RFC 7807 JSON");
      expect(aliceSessionCtx.assembledCard).toContain("<<<UNTRUSTED_ADAPTIVE_CONTEXT>>>");

      // Bob in different session cannot see Alice's RAM learning
      const bobSessionCtx = await adaptiveContextRetriever.retrieveAndAssembleContext({
        sessionId: bob.session.sessionId,
        ownerId: "bob_op",
        query: "REST response format",
      });
      expect(bobSessionCtx.assembledCard).not.toContain("output RFC 7807 JSON");

      // 5. Unknown & Unauthorized project identifiers rejected cleanly
      const unknownProj = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ utterance: "Always use tabs", projectId: "NonExistentProject" }),
      });
      expect(unknownProj.status).toBe(404);

      const unauthProj = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ utterance: "Always use tabs", projectId: "BetaVault" }),
      });
      expect(unauthProj.status).toBe(403);

      // 6. Valid authorized project binds authoritative projectId + memoryScope="project"
      const alphaLearn = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ utterance: "Always use tabs", projectId: "AlphaCore" }),
      });
      expect(alphaLearn.status).toBe(202);
      const alphaJson = await alphaLearn.json();
      expect(alphaJson.projectId).toBe("proj_alpha");
      expect(alphaJson.projectName).toBe("AlphaCore");

      const reqA = governingMemoryGate.getRequest(alphaJson.requestId)!;
      expect(reqA.proposedMemory.projectId).toBe("proj_alpha");
      expect(reqA.proposedMemory.memoryScope).toBe("project");

      await governingMemoryGate.approveWrite(reqA.id, reqA.oneTimeToken, {
        actorId: "alice_op",
        role: "standard",
        ipAddress: "127.0.0.1",
        sessionId: alice.session.sessionId,
      });

      // Alice also creates an owner-global preference (no projectId)
      const globalLearn = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ utterance: "Dark mode pasand hai" }),
      });
      expect(globalLearn.status).toBe(202);
      const reqG = governingMemoryGate.getRequest((await globalLearn.json()).requestId)!;
      await governingMemoryGate.approveWrite(reqG.id, reqG.oneTimeToken, {
        actorId: "alice_op",
        role: "standard",
        ipAddress: "127.0.0.1",
        sessionId: alice.session.sessionId,
      });

      // Strict project search returns ONLY AlphaCore memory (excludes unscoped global Dark mode)
      const strictSearchRes = await fetch(
        `${srv.baseUrl}/api/memories/search?projectId=AlphaCore&projectInclusionPolicy=strict_project_only`,
        { headers: aliceHeaders },
      );
      expect(strictSearchRes.status).toBe(200);
      const strictMems = await strictSearchRes.json();
      expect(strictMems.some((m: any) => m.key === "coding.indentation")).toBe(true);
      expect(strictMems.some((m: any) => m.key === "ui.theme")).toBe(false);

      // Include owner-global policy returns AlphaCore + Alice's global Dark mode
      const globalSearchRes = await fetch(
        `${srv.baseUrl}/api/memories/search?projectId=AlphaCore&projectInclusionPolicy=include_owner_global`,
        { headers: aliceHeaders },
      );
      expect(globalSearchRes.status).toBe(200);
      const globalMems = await globalSearchRes.json();
      expect(globalMems.some((m: any) => m.key === "coding.indentation")).toBe(true);
      expect(globalMems.some((m: any) => m.key === "ui.theme")).toBe(true);

      // Alice querying BetaVault via search API is blocked 403
      const crossSearchRes = await fetch(
        `${srv.baseUrl}/api/memories/search?projectId=BetaVault&projectInclusionPolicy=strict_project_only`,
        { headers: aliceHeaders },
      );
      expect(crossSearchRes.status).toBe(403);

      // Bob cannot learn during Emergency Stop or Lockdown
      await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "test_es" });
      const esRes = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: bobHeaders,
        body: JSON.stringify({ utterance: "For this session only, use Python" }),
      });
      expect(esRes.status).toBe(503);
      await emergencyStopCoordinator.reset("test_es_reset");

      securityPolicyEngine.setMode("LOCKDOWN");
      const lockRes = await fetch(`${srv.baseUrl}/api/brain/learn`, {
        method: "POST",
        headers: bobHeaders,
        body: JSON.stringify({ utterance: "For this session only, use Python" }),
      });
      expect(lockRes.status).toBe(423);
    } finally {
      await srv.close();
    }
  });

  it("Conversation text/voice turn paths propagate authoritative scope, isolate RAM temporary learning, skip duplicate extraction, and clean up on close", async () => {
    const factory = new GeminiSessionFactory();
    const convMgr = new ConversationManager(factory);
    const fakeWs: any = Object.assign(new EventEmitter(), {
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
      remoteSession: {
        authenticated: true,
        identityId: "alice_op",
        ownerId: "alice_op",
        role: "standard",
        sessionId: "live_sess_1",
        isLocal: true,
      },
    });

    const dialogueHistory: Array<{ role: string; text: string }> = [
      { role: "user", text: "Hello MYRAA" },
      { role: "model", text: "Hello!" },
    ];
    const flags: any = {
      isClientClosed: false,
      isRotating: false,
      geminiRecreateAttempts: 0,
      isRecreateExhausted: false,
    };

    await factory.createSession({
      apiKey: "test-offline-mock-key",
      clientWs: fakeWs,
      sessionId: "live_sess_1",
      flags,
      dialogueHistory,
      currentModelResponseRef: { text: "" },
      onRotate: async () => null,
    });

    // Voice/live turn with temporary learning: routed strictly to RAM, authoritative active project AlphaCore resolved
    const voiceState = createLiveTurnProcessingState();
    const tempTurnRes = await processCompletedLiveUserTurn({
      userText: "For this session only, format output as compact JSON",
      clientWs: fakeWs,
      sessionId: "live_sess_1",
      liveSession: { sendClientContent: mockSendClientContent },
      state: voiceState,
      injectIntoLiveSession: true,
    });

    expect(tempTurnRes.learningAction).toBe("temporary_stored");
    expect(tempTurnRes.learningIntent).toBe("temporary_learning");
    expect(tempTurnRes.resolvedProjectId).toBe("proj_alpha");
    expect(tempTurnRes.turnContextCard).toContain("compact JSON");
    expect(governingMemoryGate.listPendingRequests()).toHaveLength(0);

    // Triggering turnComplete with that temporary user turn in dialogueHistory MUST skip duplicate background extraction
    dialogueHistory.push({
      role: "user",
      text: "For this session only, format output as compact JSON",
    });
    await capturedCallbacks.onmessage({ serverContent: { turnComplete: true } });
    await new Promise((r) => setTimeout(r, 30));
    expect(mockGenerateContent).not.toHaveBeenCalled();

    // Text turn with persistent preference binds authoritative project proj_alpha via GoverningMemoryGate
    const textTurnRes = await processCompletedLiveUserTurn({
      userText: "2 spaces use karo",
      clientWs: fakeWs,
      sessionId: "live_sess_1",
      liveSession: { sendClientContent: mockSendClientContent },
      state: voiceState,
      injectIntoLiveSession: true,
    });
    expect(textTurnRes.learningAction).toBe("created");
    expect(textTurnRes.resolvedProjectId).toBe("proj_alpha");
    const pending = governingMemoryGate.listPendingRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0].proposedMemory.projectId).toBe("proj_alpha");
    expect(pending[0].userId).toBe("alice_op");

    // ConversationManager session close triggers temporary learning cleanup
    expect(sessionContextManager.getTemporaryLearnings("live_sess_1", "alice_op")).toHaveLength(1);
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test_offline_mock_gemini_key";
    try {
      const connPromise = convMgr.handleConnection(fakeWs);
      await new Promise((r) => setTimeout(r, 20));
      fakeWs.emit("close");
      await connPromise.catch(() => {});
      await new Promise((r) => setTimeout(r, 20));
      expect(sessionContextManager.getTemporaryLearnings("live_sess_1", "alice_op")).toHaveLength(0);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });

  it("preserves exact 129 unique LIVE_TOOLS declarations", () => {
    const names = LIVE_TOOLS.flatMap((group) =>
      group.functionDeclarations.map((decl) => decl.name),
    );
    expect(names).toHaveLength(129);
    expect(new Set(names).size).toBe(129);
  });
});
