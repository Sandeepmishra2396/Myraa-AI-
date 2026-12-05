/**
 * Phase 12.8 — MYRAA Advanced Brain Live Integration Tests
 *
 * Verifies end-to-end integration of:
 *   1. Live Cognitive Learning on finalized voice & text turns (no chunk duplicates, governed human approval)
 *   2. Single-pass bounded prompt assembly in ContextManager (BM-AUD-08 remediation, pinned BASE_INSTRUCTIONS intact)
 *   3. Query-aware AdaptiveContextRetriever + lightweight ContextFusionEngine on live turns
 *   4. Scoped Knowledge Graph context with VERIFIED vs INFERRED confidence & provenance distinctions
 *   5. Strict owner, session, and /remote-live external isolation across instructions cache & live turns
 *   6. Fail-closed security invariants (Emergency Stop, Security Lockdown, DLP, 129 unique LIVE_TOOLS)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "events";
import * as fs from "fs/promises";
import * as fsSync from "fs";

const mockSendClientContent = vi.fn();
const mockSendRealtimeInput = vi.fn();
const mockSendToolResponse = vi.fn();
const mockSessionClose = vi.fn();
let capturedLiveConnectConfig: any = null;
let capturedLiveCallbacks: any = null;

vi.mock("@google/genai", () => {
  class MockGoogleGenAI {
    live = {
      connect: vi.fn(async (params: any) => {
        capturedLiveConnectConfig = params?.config;
        capturedLiveCallbacks = params?.callbacks;
        return {
          sendClientContent: mockSendClientContent,
          sendRealtimeInput: mockSendRealtimeInput,
          sendToolResponse: mockSendToolResponse,
          close: mockSessionClose,
        };
      }),
    };
    models = {
      generateContent: vi.fn(),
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

import {
  GeminiSessionFactory,
  LIVE_TOOLS,
  createLiveTurnProcessingState,
  extractLiveCallerScope,
  getCachedInstructions,
  invalidateInstructionsCache,
  processCompletedLiveUserTurn,
} from "../../backend/ai/GeminiSessionFactory.ts";
import { ConversationManager } from "../../backend/conversation/ConversationManager.ts";
import { BASE_INSTRUCTIONS, buildCompleteSystemInstructions } from "../../backend/projects/ContextManager.ts";
import { UNTRUSTED_ADAPTIVE_END, UNTRUSTED_ADAPTIVE_START } from "../../backend/companion/AdaptiveContextRetriever.ts";
import { sessionContextManager } from "../../backend/companion/SessionContextManager.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { cognitiveLearningCoordinator, cognitiveMemoryStore } from "../../backend/brain/index.ts";
import { contextFusionEngine } from "../../backend/intelligence/ContextFusionEngine.ts";
import { knowledgeGraphCoordinator } from "../../backend/knowledge/index.ts";
import { memoryStore } from "../../backend/memory/MemoryStore.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import type { EnhancedMemory, MemoryCategory } from "../../backend/memory/MemoryTypes.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { dataFile } from "../../backend/server_paths.ts";

/**
 * Persists a canonical memory strictly through GoverningMemoryGate (real human-approved path).
 */
async function commitGovernedTestMemory(params: {
  category: MemoryCategory;
  text: string;
  ownerId: string;
  key?: string;
  stepUp?: boolean;
}): Promise<void> {
  const actor = {
    actorId: params.ownerId,
    role: "admin" as const,
    ipAddress: "127.0.0.1",
    isStepUpAuthenticated: params.stepUp ?? true,
  };
  const proposal = await governingMemoryGate.requestWrite({
    action: "CREATE",
    source: "user_explicit",
    reason: "phase12_8_test_seed",
    confidence: 0.95,
    userId: params.ownerId,
    actorRole: "admin",
    isStepUpAuthenticated: params.stepUp ?? true,
    proposedMemory: {
      category: params.category,
      text: params.text,
      key: params.key,
      importance: "high",
      confidence: "high",
      ownerId: params.ownerId,
    },
  });
  await governingMemoryGate.approveWrite(proposal.id, proposal.oneTimeToken, actor);
}

describe("Phase 12.8 — MYRAA Advanced Brain Live Integration", () => {
  const backupFiles = [
    dataFile("memories.json"),
    dataFile("cognitive_memories.json"),
    dataFile("command_patterns.json"),
    dataFile("approval_queue.json"),
    dataFile("approval_queue.json.bak"),
    dataFile("knowledge_graph.json"),
    dataFile("companion_persona.json"),
  ];
  const fileBackups = new Map<string, string | null>();

  beforeEach(async () => {
    vi.clearAllMocks();
    capturedLiveConnectConfig = null;
    capturedLiveCallbacks = null;

    for (const filePath of backupFiles) {
      if (fsSync.existsSync(filePath)) {
        fileBackups.set(filePath, await fs.readFile(filePath, "utf-8"));
      } else {
        fileBackups.set(filePath, null);
      }
    }

    for (const filePath of backupFiles.slice(0, 6)) {
      if (fsSync.existsSync(filePath)) {
        await fs.unlink(filePath).catch(() => {});
      }
    }

    memoryStore.clearCache();
    (cognitiveMemoryStore as any)._cachedMemories = null;
    (cognitiveMemoryStore as any)._cachedPatterns = null;
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    governingMemoryGate.clearAllRequests();
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "phase12_8_setup",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
    invalidateInstructionsCache();
    identityAuthManager.resetForTesting();
    await cognitiveMemoryStore.clearCommandPatterns();
    await knowledgeGraphCoordinator.reset();
    await emergencyStopCoordinator.reset("phase12_8_setup");
    securityPolicyEngine.setMode("BALANCED");
  });

  afterEach(async () => {
    await emergencyStopCoordinator.reset("phase12_8_cleanup");
    securityPolicyEngine.setMode("BALANCED");
    governingMemoryGate.clearAllRequests();

    for (const [filePath, orig] of fileBackups.entries()) {
      if (orig === null) {
        if (fsSync.existsSync(filePath)) {
          await fs.unlink(filePath).catch(() => {});
        }
      } else {
        await fs.writeFile(filePath, orig, "utf-8");
      }
    }
    memoryStore.clearCache();
    (cognitiveMemoryStore as any)._cachedMemories = null;
    (cognitiveMemoryStore as any)._cachedPatterns = null;
    invalidateInstructionsCache();
  });

  it("1. triggers CognitiveLearningCoordinator once per finalized live voice turn under human approval governance", async () => {
    const learnSpy = vi.spyOn(cognitiveLearningCoordinator, "processUserInput");
    const factory = new GeminiSessionFactory();

    const localWs: any = {
      readyState: 1,
      send: vi.fn(),
      remoteSession: {
        authenticated: true,
        isLocal: true,
        sessionId: "local_sess_phase12_8_voice",
        deviceId: "local_desktop",
        role: "standard",
      },
    };

    const dialogueHistory: Array<{ role: string; text: string }> = [];
    await factory.createSession({
      apiKey: "AIzaSyPhase12_8FakeTestKey1234567890",
      clientWs: localWs,
      sessionId: "gem_voice_1",
      flags: { isRotating: false, isClientClosed: false },
      dialogueHistory,
      currentModelResponseRef: { text: "" },
      onRotate: async () => {},
    });

    expect(typeof capturedLiveCallbacks?.onmessage).toBe("function");
    expect(typeof capturedLiveConnectConfig?.systemInstruction).toBe("string");

    // Simulate two rapid streaming transcription chunks in the same user turn
    capturedLiveCallbacks.onmessage({
      serverContent: { inputTranscription: { text: "Always use" } },
    });
    capturedLiveCallbacks.onmessage({
      serverContent: { inputTranscription: { text: "4 spaces for indentation" } },
    });

    // Must NOT have processed partial streaming chunks yet
    expect(learnSpy).not.toHaveBeenCalled();

    // Finalize turn when model turn completes
    capturedLiveCallbacks.onmessage({
      serverContent: { turnComplete: true },
    });

    await new Promise((r) => setTimeout(r, 60));

    // Must process finalized transcript ONCE
    expect(learnSpy).toHaveBeenCalledTimes(1);
    expect(learnSpy.mock.calls[0][0]).toContain("Always use 4 spaces for indentation");

    // Must remain governed (queued as pending_approval, NEVER auto-committed to canonical memories.json)
    const canonicalMemories = await memoryStore.load();
    expect(canonicalMemories).toHaveLength(0);

    const pending = governingMemoryGate.listPendingRequests();
    expect(pending.length).toBeGreaterThanOrEqual(1);
  });

  it("2. deduplicates identical live turns and pushes query-aware scoped context via sendClientContent(turnComplete: false)", async () => {
    await commitGovernedTestMemory({
      category: "project",
      text: "SoraCompiler uses Rust LLVM backend and zero-copy parser",
      ownerId: "local_operator",
    });
    await commitGovernedTestMemory({
      category: "preference",
      text: "User listens to Hindustani classical flute on Sundays",
      ownerId: "local_operator",
    });

    const localWs: any = {
      readyState: 1,
      send: vi.fn(),
      remoteSession: {
        authenticated: true,
        isLocal: true,
        sessionId: "sess_text_dedup_1",
        ownerId: "local_operator",
        deviceId: "local_desktop",
        role: "admin",
      },
    };

    const state = createLiveTurnProcessingState();
    const fakeSession = { sendClientContent: mockSendClientContent };

    const contextId = "loc:local_operator:sess_text_dedup_1";
    contextFusionEngine.setCurrentApplication(contextId, "VSCode");
    contextFusionEngine.setCurrentFile(contextId, "parser.rs");

    const first = await processCompletedLiveUserTurn({
      userText: "How does SoraCompiler Rust parser handle tokens?",
      clientWs: localWs,
      sessionId: "sess_text_dedup_1",
      liveSession: fakeSession,
      state,
      injectIntoLiveSession: true,
    });

    expect(first.processed).toBe(true);
    expect(first.deduplicated).toBe(false);
    expect(first.contextInjected).toBe(true);
    expect(first.turnContextCard).toContain("<<<UNTRUSTED_LIVE_TURN_CONTEXT>>>");
    expect(first.turnContextCard).toContain("SoraCompiler uses Rust LLVM backend");
    expect(first.turnContextCard).toContain("App=VSCode | File=parser.rs");
    expect(mockSendClientContent).toHaveBeenCalledTimes(1);
    expect(mockSendClientContent.mock.calls[0][0].turnComplete).toBe(false);

    // Repeating identical turn text must be deduplicated (no duplicate learning or WS spam)
    const duplicate = await processCompletedLiveUserTurn({
      userText: "How does SoraCompiler Rust parser handle tokens?",
      clientWs: localWs,
      sessionId: "sess_text_dedup_1",
      liveSession: fakeSession,
      state,
      injectIntoLiveSession: true,
    });
    expect(duplicate.processed).toBe(false);
    expect(duplicate.deduplicated).toBe(true);
    expect(mockSendClientContent).toHaveBeenCalledTimes(1);

    // SessionContextManager recorded user turn safely in session partition
    const turns = sessionContextManager.getTurns("sess_text_dedup_1");
    expect(turns).toHaveLength(1);
    expect(turns[0].content).toContain("SoraCompiler Rust parser");
  });

  it("3. eliminates duplicate memory/project prompt injection and keeps pinned BASE_INSTRUCTIONS intact (BM-AUD-08)", async () => {
    const manyMemories: EnhancedMemory[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `mem_bulk_${idx}`,
      category: "fact",
      text: `Long architectural fact #${idx} about subsystem ${idx} and deployment topology.`,
      importance: "medium",
      confidence: "high",
      source: "user_confirmed",
      status: "active",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));

    const instructions = await buildCompleteSystemInstructions(manyMemories, 1400, {
      query: "subsystem 3",
      sessionId: "sess_single_pass",
    });

    // Pinned BASE_INSTRUCTIONS present verbatim
    expect(instructions.startsWith(BASE_INSTRUCTIONS)).toBe(true);
    expect(instructions).toContain("18. DETERMINISTIC PROMPT-INJECTION DEFENSE & TRUST BOUNDARY (PHASE 10B):");

    // Must contain only ONE UNTRUSTED_ADAPTIVE_CONTEXT block
    const startCount = (instructions.match(new RegExp(UNTRUSTED_ADAPTIVE_START, "g")) || []).length;
    const endCount = (instructions.match(new RegExp(UNTRUSTED_ADAPTIVE_END, "g")) || []).length;
    expect(startCount).toBe(1);
    expect(endCount).toBe(1);

    // Must NOT include the legacy duplicate memory dump or duplicate project card headers
    expect(instructions).not.toContain("=== MYRAA PERSISTENT MEMORY CORE (RECOLLECTIONS) ===");
    expect(instructions).not.toContain("=== MYRAA ACTIVE PROJECT INTELLIGENCE ===");
  });

  it("4. enforces strict owner, external (/remote-live), and sensitive-category isolation across instructions cache", async () => {
    await commitGovernedTestMemory({
      category: "preference",
      text: "Alice prefers Neovim with gruvbox theme",
      ownerId: "user_alice",
    });
    await commitGovernedTestMemory({
      category: "identity",
      text: "Alice passport ID SECRET-PASS-9988",
      ownerId: "user_alice",
      stepUp: true,
    });
    await commitGovernedTestMemory({
      category: "preference",
      text: "Bob prefers IntelliJ IDEA with darkula",
      ownerId: "user_bob",
    });
    // Also create a truly unscoped legacy/default record owned by local_operator (no ownerId)
    const existing = await memoryStore.load();
    existing.push({
      id: "mem_unscoped_default",
      category: "project",
      text: "Local desktop unscoped operator roadmap item",
      importance: "high",
      confidence: "high",
      source: "user_confirmed",
      status: "active",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    // Use buildCompleteSystemInstructions directly to verify unscoped isolation without bypass,
    // plus getCachedInstructions with the governed user_alice / user_bob records:
    const unscopedProbe = await buildCompleteSystemInstructions(existing, 2500, {
      ownerId: "user_alice",
      isExternal: true,
      isStepUpAuthenticated: false,
    });
    expect(unscopedProbe).toContain("Alice prefers Neovim");
    expect(unscopedProbe).not.toContain("Local desktop unscoped operator roadmap item");
    expect(unscopedProbe).not.toContain("Bob prefers IntelliJ");
    expect(unscopedProbe).not.toContain("SECRET-PASS-9988");

    // External Alice session via getCachedInstructions (no step-up)
    const alicePrompt = await getCachedInstructions({
      ownerId: "user_alice",
      isExternal: true,
      sessionId: "rem_alice_1",
      isStepUpAuthenticated: false,
    });
    expect(alicePrompt).toContain("Alice prefers Neovim");
    expect(alicePrompt).not.toContain("Bob prefers IntelliJ");
    expect(alicePrompt).not.toContain("SECRET-PASS-9988");

    // External Bob session must NOT reuse Alice's cached entry
    const bobPrompt = await getCachedInstructions({
      ownerId: "user_bob",
      isExternal: true,
      sessionId: "rem_bob_1",
      isStepUpAuthenticated: false,
    });
    expect(bobPrompt).toContain("Bob prefers IntelliJ");
    expect(bobPrompt).not.toContain("Alice prefers Neovim");

    // External Alice WITH step-up unlocks her own sensitive category safely (never Bob's)
    const aliceStepUpPrompt = await getCachedInstructions({
      ownerId: "user_alice",
      isExternal: true,
      sessionId: "rem_alice_1",
      isStepUpAuthenticated: true,
    });
    expect(aliceStepUpPrompt).toContain("SECRET-PASS-9988");
    expect(aliceStepUpPrompt).not.toContain("Bob prefers IntelliJ");

    // Anonymous external session fails closed (0 memories)
    const anonExtPrompt = await getCachedInstructions({
      ownerId: undefined,
      isExternal: true,
      sessionId: "rem_anon",
    });
    expect(anonExtPrompt).not.toContain("Alice prefers Neovim");
    expect(anonExtPrompt).not.toContain("Bob prefers IntelliJ");

    // Verify extractLiveCallerScope trusts server WS objects only (remoteDevice -> external owner)
    const extScope = extractLiveCallerScope({
      remoteDevice: { id: "dev_android_alice", identityId: "user_alice", role: "standard" },
      remoteSession: { sessionId: "rem_sess_42", role: "standard" },
    });
    expect(extScope.isExternal).toBe(true);
    expect(extScope.ownerId).toBe("user_alice");
    expect(extScope.includeShared).toBe(false);
  });

  it("5. includes scoped Knowledge Graph relations preserving VERIFIED vs INFERRED confidence and provenance", async () => {
    const srcNode = await knowledgeGraphCoordinator.createNode({
      type: "PROJECT",
      canonicalName: "OrbitCore",
      ownerId: "user_alice",
      projectId: "OrbitCore",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    const tsNode = await knowledgeGraphCoordinator.createNode({
      type: "TOOL",
      canonicalName: "TypeScript",
      ownerId: "user_alice",
      projectId: "OrbitCore",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    const wasmNode = await knowledgeGraphCoordinator.createNode({
      type: "KNOWLEDGE",
      canonicalName: "WebAssembly",
      ownerId: "user_alice",
      projectId: "OrbitCore",
      provenance: [{ source: "reasoner", sourceType: "INFERENCE", timestamp: Date.now(), confidence: 0.55 }],
    });

    await knowledgeGraphCoordinator.createEdge({
      sourceNodeId: srcNode.id,
      relationType: "USES",
      targetNodeId: tsNode.id,
      confidence: 0.95,
      ownerId: "user_alice",
      projectId: "OrbitCore",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    await knowledgeGraphCoordinator.createEdge({
      sourceNodeId: srcNode.id,
      relationType: "RELATED_TO",
      targetNodeId: wasmNode.id,
      confidence: 0.55,
      ownerId: "user_alice",
      projectId: "OrbitCore",
      provenance: [{ source: "reasoner", sourceType: "INFERENCE", timestamp: Date.now(), confidence: 0.55 }],
    });

    // Bob's cross-owner node that must NEVER leak into Alice's session
    const bobProj = await knowledgeGraphCoordinator.createNode({
      type: "PROJECT",
      canonicalName: "OrbitCore",
      ownerId: "user_bob",
      projectId: "OrbitCore",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.99 }],
    });
    const bobSecret = await knowledgeGraphCoordinator.createNode({
      type: "TOOL",
      canonicalName: "BobPrivateVault",
      ownerId: "user_bob",
      projectId: "OrbitCore",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.99 }],
    });
    await knowledgeGraphCoordinator.createEdge({
      sourceNodeId: bobProj.id,
      relationType: "USES",
      targetNodeId: bobSecret.id,
      confidence: 0.99,
      ownerId: "user_bob",
      projectId: "OrbitCore",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.99 }],
    });

    const alicePrompt = await buildCompleteSystemInstructions([], 2200, {
      query: "What stack does OrbitCore use?",
      projectName: "OrbitCore",
      ownerId: "user_alice",
      isExternal: true,
    });

    expect(alicePrompt).toContain("<<<UNTRUSTED_KNOWLEDGE_GRAPH>>>");
    expect(alicePrompt).toContain("TypeScript");
    expect(alicePrompt).toContain("VERIFIED | conf=95% | src=EXPLICIT_USER");
    expect(alicePrompt).toContain("WebAssembly");
    expect(alicePrompt).toContain("INFERRED | conf=55% | src=INFERENCE");
    expect(alicePrompt).not.toContain("BobPrivateVault");
  });

  it("6. invalidates instruction cache cleanly, fails closed during Emergency Stop / Lockdown, and preserves 129 LIVE_TOOLS", async () => {
    const initial = await getCachedInstructions({
      ownerId: "user_alice",
      isExternal: true,
      sessionId: "cache_inv_test",
    });
    expect(initial).not.toContain("Freshly committed GraphQL preference");

    await commitGovernedTestMemory({
      category: "preference",
      text: "Freshly committed GraphQL preference",
      ownerId: "user_alice",
    });

    // Note: commitGovernedTestMemory triggers ApprovedMemoryPersistenceAdapter which calls invalidateInstructionsCache();
    // explicitly verify warm cache -> update -> invalidate flow cleanly as well:
    const warm1 = await getCachedInstructions({
      ownerId: "user_alice",
      isExternal: true,
      sessionId: "cache_inv_test",
    });
    expect(warm1).toContain("Freshly committed GraphQL preference");

    invalidateInstructionsCache("user_alice");
    const warmAfterInvalidate = await getCachedInstructions({
      ownerId: "user_alice",
      isExternal: true,
      sessionId: "cache_inv_test",
    });
    expect(warmAfterInvalidate).toContain("Freshly committed GraphQL preference");

    // Emergency Stop blocks live turn learning & live turn context injection
    await emergencyStopCoordinator.trigger({
      source: "desktop_ui",
      reason: "phase12_8_test",
    });
    const blockedRes = await processCompletedLiveUserTurn({
      userText: "Always use Vim keybindings",
      clientWs: {
        remoteSession: { authenticated: true, isLocal: true, sessionId: "estop_sess", role: "admin" },
      },
      sessionId: "estop_sess",
      liveSession: { sendClientContent: mockSendClientContent },
      injectIntoLiveSession: true,
    });
    expect(blockedRes.processed).toBe(false);
    expect(blockedRes.learningAction).toBe("blocked");
    expect(blockedRes.contextInjected).toBe(false);
    await emergencyStopCoordinator.reset("phase12_8_test_done");

    // Security Lockdown also fails closed
    securityPolicyEngine.setMode("LOCKDOWN");
    const lockdownRes = await processCompletedLiveUserTurn({
      userText: "Always use light mode",
      clientWs: {
        remoteSession: { authenticated: true, isLocal: true, sessionId: "lockdown_sess", role: "admin" },
      },
      sessionId: "lockdown_sess",
      liveSession: { sendClientContent: mockSendClientContent },
      injectIntoLiveSession: true,
    });
    expect(lockdownRes.processed).toBe(false);
    expect(lockdownRes.learningAction).toBe("blocked");

    // Exact 129 unique LIVE_TOOLS preserved
    const toolDecls = LIVE_TOOLS.flatMap((g: any) => g.functionDeclarations || []);
    const uniqueToolNames = new Set(toolDecls.map((t: any) => t.name));
    expect(uniqueToolNames.size).toBe(129);
  });

  it("7. wires ConversationManager text turns over /remote-live through scoped instructions, turn enrichment, and governed learning", async () => {
    await commitGovernedTestMemory({
      category: "preference",
      text: "Alice backend uses Fastify microservice architecture",
      ownerId: "user_alice",
    });
    await commitGovernedTestMemory({
      category: "preference",
      text: "Bob private secret project Orion",
      ownerId: "user_bob",
    });

    const mgr = new ConversationManager(new GeminiSessionFactory(), { drainInterChunkDelayMs: 0 });
    const fakeWs: any = new EventEmitter();
    fakeWs.readyState = 1;
    fakeWs.send = vi.fn();
    fakeWs.close = vi.fn();
    fakeWs.remoteDevice = { id: "rem_alice_phone", identityId: "user_alice", role: "standard", lastIp: "10.0.0.5" };
    fakeWs.remoteSession = { sessionId: "rem_sess_conv_1", role: "standard" };
    fakeWs.remoteSessionId = "rem_sess_conv_1";

    await mgr.handleConnection(fakeWs);
    expect(capturedLiveConnectConfig?.systemInstruction).toContain("Fastify microservice architecture");
    expect(capturedLiveConnectConfig?.systemInstruction).not.toContain("Bob private secret project Orion");

    // Mark live session open & READY before sending text turn
    capturedLiveCallbacks?.onopen?.();
    await new Promise((r) => setTimeout(r, 20));

    fakeWs.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "text",
          text: "Always use dark mode for my Fastify dashboard",
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 80));

    // Must have sent silent context enrichment (turnComplete: false) BEFORE user turn (turnComplete: true)
    expect(mockSendClientContent).toHaveBeenCalledTimes(2);
    const contextCall = mockSendClientContent.mock.calls[0][0];
    const userCall = mockSendClientContent.mock.calls[1][0];
    expect(contextCall.turnComplete).toBe(false);
    expect(contextCall.turns[0].parts[0].text).toContain("<<<UNTRUSTED_LIVE_TURN_CONTEXT>>>");
    expect(contextCall.turns[0].parts[0].text).toContain("Fastify microservice architecture");
    expect(contextCall.turns[0].parts[0].text).not.toContain("Bob private secret project Orion");
    expect(userCall.turnComplete).toBe(true);
    expect(userCall.turns[0].parts[0].text).toContain("Always use dark mode");

    // Cleanly close socket so remote session cleanup completes
    fakeWs.emit("close");
    await new Promise((r) => setTimeout(r, 20));

    // Cognitive learning proposal must be pending human approval (never auto-committed)
    const pending = governingMemoryGate.listPendingRequests();
    expect(pending.some((r) => r.userId === "user_alice")).toBe(true);
  });
});
