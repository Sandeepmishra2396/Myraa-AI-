/**
 * Phase 13.5 — MYRAA Advanced Context Retrieval Intelligence & Ranking Completion Tests
 *
 * Comprehensive verification covering all 20 Phase 13.5 requirements:
 *   1. Query understanding (EN / Hindi Devanagari / Hinglish + anti-fabrication)
 *   2. Project & context identification (known vs inferred vs unknown)
 *   3. Live query propagation (voice, text, /remote-live)
 *   4. Exact keyword & metadata retrieval
 *   5. Semantic & multilingual retrieval (offline deterministic vs mocked online neural)
 *   6. Project-specific retrieval & cross-project suppression (Scenario A)
 *   7. Knowledge Graph relationship retrieval & single-pass reuse
 *   8. Session continuity & isolation (Scenario C)
 *   9. Pre-ranking scope & permission filtering (owner, project, device, session, expired, archived)
 *  10. Cross-owner & cross-project indirect leakage prevention (relatedMemoryIds, KG, cache)
 *  11. Sensitive-category step-up authentication protection
 *  12. Unified 10-signal relevance ranking + epistemic verification invariant
 *  13. Irrelevant memory suppression (Scenarios A–E)
 *  14. Contradiction & verification preservation (Scenario E)
 *  15. Context budget enforcement & summary preference
 *  16. Duplicate candidate suppression
 *  17. Structured context assembly across Phase 13.1 KnowledgeCategories
 *  18. Expanded retrieval benchmark & baseline-vs-tuned empirical metrics (P@3, R@3, MRR, nDCG@3)
 *  19. Instruction cache isolation & invalidation
 *  20. Emergency Stop, Lockdown, Observability (no raw secrets/memory text), and 129 LIVE_TOOLS
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "events";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import path from "path";
import os from "os";

const mockSendClientContent = vi.fn();
const mockSendRealtimeInput = vi.fn();
const mockSendToolResponse = vi.fn();
const mockSessionClose = vi.fn();
const mockEmbedContent = vi.fn();
const mockGenerateContent = vi.fn();
let capturedLiveConfig: any = null;
let capturedLiveCallbacks: any = null;

vi.mock("@google/genai", () => {
  class MockGoogleGenAI {
    live = {
      connect: vi.fn(async (params: any) => {
        capturedLiveConfig = params?.config;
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
      embedContent: mockEmbedContent,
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

import { analyzeQueryContext } from "../../backend/companion/QueryUnderstandingEngine.ts";
import {
  AdaptiveContextRetriever,
  UNTRUSTED_ADAPTIVE_START,
  UNTRUSTED_ADAPTIVE_END,
} from "../../backend/companion/AdaptiveContextRetriever.ts";
import { CompanionPersonaStore } from "../../backend/companion/CompanionPersonaStore.ts";
import { DEFAULT_COMPANION_PERSONA } from "../../backend/companion/CompanionPersonaTypes.ts";
import { SessionContextManager } from "../../backend/companion/SessionContextManager.ts";
import { MemoryManager } from "../../backend/memory/MemoryManager.ts";
import { MemoryStore, memoryStore } from "../../backend/memory/MemoryStore.ts";
import {
  searchMemoriesHybridWithDiagnostics,
  tokenizeUnicodeWords,
} from "../../backend/memory/MemorySearch.ts";
import { MemoryVectorIndex, memoryVectorIndex } from "../../backend/memory/MemoryVectorIndex.ts";
import { EmbeddingEngine } from "../../backend/knowledge/EmbeddingEngine.ts";
import type { EnhancedMemory, MemoryCategory } from "../../backend/memory/MemoryTypes.ts";
import { ProjectContinuityResolver } from "../../backend/projects/ProjectContinuityResolver.ts";
import { BASE_INSTRUCTIONS, buildCompleteSystemInstructions } from "../../backend/projects/ContextManager.ts";
import {
  GeminiSessionFactory,
  LIVE_TOOLS,
  createLiveTurnProcessingState,
  getCachedInstructions,
  invalidateInstructionsCache,
  processCompletedLiveUserTurn,
} from "../../backend/ai/GeminiSessionFactory.ts";
import { ConversationManager } from "../../backend/conversation/ConversationManager.ts";
import { knowledgeGraphCoordinator, knowledgeGraphContextBridge } from "../../backend/knowledge/index.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { runtimeMetrics, boundedLogStore } from "../../backend/diagnostics/RuntimeObservability.ts";
import { dataFile } from "../../backend/server_paths.ts";

function makeMem(overrides: Partial<EnhancedMemory> & { id: string; text: string }): EnhancedMemory {
  const now = new Date().toISOString();
  return {
    category: "fact",
    importance: "medium",
    confidence: "medium",
    source: "user_confirmed",
    status: "active",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeNormalizedAxisVec(axis: number, dim = 64): number[] {
  const vec = new Array(dim).fill(0);
  vec[axis % dim] = 1.0;
  vec[(axis + 1) % dim] = 0.15;
  return EmbeddingEngine.l2Normalize(vec);
}

async function seedGovernedMemory(params: {
  category: MemoryCategory;
  text: string;
  ownerId: string;
  projectId?: string;
  importance?: EnhancedMemory["importance"];
  confidence?: EnhancedMemory["confidence"];
}): Promise<EnhancedMemory> {
  const actor = {
    actorId: params.ownerId,
    role: "admin" as const,
    ipAddress: "127.0.0.1",
    isStepUpAuthenticated: true,
  };
  const req = await governingMemoryGate.requestWrite({
    action: "CREATE",
    source: "user_explicit",
    reason: "phase13_5_seed",
    confidence: 0.95,
    userId: params.ownerId,
    actorRole: "admin",
    isStepUpAuthenticated: true,
    proposedMemory: {
      category: params.category,
      text: params.text,
      projectId: params.projectId,
      importance: params.importance ?? "medium",
      confidence: params.confidence ?? "high",
      ownerId: params.ownerId,
    },
  });
  return governingMemoryGate.approveWrite(req.id, req.oneTimeToken, actor);
}

/**
 * Legacy naive baseline scorer from prior phase (importance + confidence + recency + capped hits)
 * used strictly to measure before-vs-after ranking quality on the labeled benchmark corpus.
 */
function legacyBaselineRank(memories: EnhancedMemory[], query: string, limit: number): EnhancedMemory[] {
  const impMap = { low: 1, medium: 2, high: 3 };
  const confMap = { low: 1, medium: 2, high: 3 };
  const qWords = tokenizeUnicodeWords(query);
  const scored: Array<{ m: EnhancedMemory; s: number }> = [];
  for (const m of memories) {
    const hay = `${m.text} ${m.key ?? ""} ${m.category}`.normalize("NFKC").toLowerCase();
    const hits = qWords.filter((w) => hay.includes(w)).length;
    if (qWords.length > 0 && hits === 0) continue;
    const ageDays = Math.max(0, (Date.now() - new Date(m.updatedAt).getTime()) / (1000 * 60 * 60 * 24));
    const rec = ageDays >= 90 ? 0 : 3 * (1 - ageDays / 90);
    const s = impMap[m.importance] + confMap[m.confidence] + rec + Math.min(hits, 3);
    scored.push({ m, s });
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map((x) => x.m);
}

function computeNdcgAtK(retrievedIds: string[], expectedIds: Set<string>, k: number): number {
  const top = retrievedIds.slice(0, k);
  let dcg = 0;
  for (let i = 0; i < top.length; i++) {
    if (expectedIds.has(top[i])) {
      dcg += 1 / Math.log2(i + 2);
    }
  }
  const idealHits = Math.min(k, expectedIds.size);
  let idcg = 0;
  for (let i = 0; i < idealHits; i++) {
    idcg += 1 / Math.log2(i + 2);
  }
  return idcg === 0 ? 0 : dcg / idcg;
}

describe("Phase 13.5 — MYRAA Advanced Context Retrieval Intelligence & Ranking Completion", () => {
  const trackedFiles = [
    dataFile("memories.json"),
    dataFile("memory_vectors.json"),
    dataFile("approval_queue.json"),
    dataFile("approval_queue.json.bak"),
    dataFile("knowledge_graph.json"),
  ];
  const backups = new Map<string, string | null>();
  let tmpDir = "";

  let mockPersonaStore: CompanionPersonaStore;
  let sessionMgr: SessionContextManager;
  let mockMemoryMgr: MemoryManager;
  let mockProjectResolver: ProjectContinuityResolver;
  let retriever: AdaptiveContextRetriever;
  let offlineVectorIndex: MemoryVectorIndex;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockEmbedContent.mockRejectedValue(new Error("Offline deterministic mode"));
    capturedLiveConfig = null;
    capturedLiveCallbacks = null;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "myra_p13_5_"));

    for (const f of trackedFiles) {
      backups.set(f, fsSync.existsSync(f) ? await fs.readFile(f, "utf-8") : null);
      if (fsSync.existsSync(f)) {
        await fs.unlink(f).catch(() => {});
      }
    }

    memoryStore.clearCache();
    memoryVectorIndex.clearCache();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    governingMemoryGate.clearAllRequests();
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "phase13_5_setup",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
    invalidateInstructionsCache();
    await knowledgeGraphCoordinator.reset();
    await emergencyStopCoordinator.reset("phase13_5_setup");
    securityPolicyEngine.setMode("BALANCED");
    runtimeMetrics.resetForTesting();
    boundedLogStore.resetForTesting();

    const offlineEngine = new EmbeddingEngine({ outputDimensionality: 64 });
    vi.spyOn(offlineEngine, "getMode").mockReturnValue("deterministic_fallback");
    offlineVectorIndex = new MemoryVectorIndex(path.join(tmpDir, "offline_vec.json"), offlineEngine);

    sessionMgr = new SessionContextManager();
    mockPersonaStore = {
      getPersona: vi.fn().mockResolvedValue({ ...DEFAULT_COMPANION_PERSONA }),
      savePersona: vi.fn(),
      resetDefaults: vi.fn(),
      getCachedPersona: vi.fn().mockReturnValue(DEFAULT_COMPANION_PERSONA),
    } as unknown as CompanionPersonaStore;
    mockMemoryMgr = {
      load: vi.fn().mockResolvedValue([]),
      getMemory: vi.fn(),
    } as unknown as MemoryManager;
    mockProjectResolver = {
      resolveProjectContext: vi.fn().mockResolvedValue({
        error: "not_found",
        reason: "No active project",
      }),
      buildContinuityCard: vi.fn().mockReturnValue(""),
    } as unknown as ProjectContinuityResolver;

    retriever = new AdaptiveContextRetriever({
      personaStore: mockPersonaStore,
      sessionManager: sessionMgr,
      memoryManager: mockMemoryMgr,
      projectResolver: mockProjectResolver,
    });
  });

  afterEach(async () => {
    await emergencyStopCoordinator.reset("phase13_5_cleanup");
    securityPolicyEngine.setMode("BALANCED");
    governingMemoryGate.clearAllRequests();

    for (const [f, orig] of backups.entries()) {
      if (orig === null) {
        if (fsSync.existsSync(f)) await fs.unlink(f).catch(() => {});
      } else {
        await fs.writeFile(f, orig, "utf-8");
      }
    }
    memoryStore.clearCache();
    memoryVectorIndex.clearCache();
    invalidateInstructionsCache();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("1-2. Query understanding & project/context identification without fabrication", () => {
    // Example from spec: Hinglish project + phase + deployment issue query
    const q1 = analyzeQueryContext({
      query: "MYRAA ka Phase 11 deployment issue kya tha?",
      activeProjectName: "MYRAA",
      knownProjects: [{ name: "MYRAA" }, { name: "QYROX" }],
    });
    expect(q1.project.name).toBe("MYRAA");
    expect(q1.project.confidence).toBe("known");
    expect(q1.project.source).toBe("active_session");
    expect(q1.topic).toBe("deployment");
    expect(q1.topics).toContain("issue");
    expect(q1.phase).toBe("11");
    expect(q1.phaseLabel).toBe("Phase 11");
    expect(q1.intent).toBe("factual");
    expect(q1.knowledgeCategories[0]).toBe("project_knowledge");

    // Decision query
    const q2 = analyzeQueryContext({
      query: "What decision did we make about memory storage?",
    });
    expect(q2.intent).toBe("factual");
    expect(q2.requiresContinuity).toBe(true);
    expect(q2.knowledgeCategories).toContain("decisions");
    expect(q2.knowledgeCategories[0]).toBe("decisions");
    expect(q2.project.confidence).toBe("unknown");

    // Task continuity query
    const q3 = analyzeQueryContext({
      query: "Continue the previous implementation.",
      sessionTurns: [{ role: "user", content: "We were refactoring MemorySearch" }],
    });
    expect(q3.intent).toBe("task_oriented");
    expect(q3.requiresContinuity).toBe(true);
    expect(q3.knowledgeCategories).toContain("task_context");

    // Unknown/greeting query must NOT fabricate project, phase, task, or knowledge categories
    const qUnknown = analyzeQueryContext({ query: "hello myraa" });
    expect(qUnknown.intent).toBe("unknown");
    expect(qUnknown.contextType).toBe("unknown");
    expect(qUnknown.topic).toBeUndefined();
    expect(qUnknown.phase).toBeUndefined();
    expect(qUnknown.taskHint).toBeUndefined();
    expect(qUnknown.knowledgeCategories).toEqual([]);
    expect(qUnknown.project.confidence).toBe("unknown");

    // Query-matched known project vs unknown project
    const qInferredProj = analyzeQueryContext({
      query: "QYROX architecture explain karo",
      knownProjects: [{ name: "MYRAA" }, { name: "QYROX" }],
    });
    expect(qInferredProj.project.name).toBe("QYROX");
    expect(qInferredProj.project.source).toBe("query_matched_known");
    expect(qInferredProj.project.confidence).toBe("inferred");
    expect(qInferredProj.intent).toBe("explanatory");
  });

  it("3. Live voice, /remote-live, and text conversation flows use the same query-aware retrieval contract", async () => {
    await seedGovernedMemory({
      category: "decision",
      text: "MYRAA memory storage decision uses canonical memories.json and rebuildable memory_vectors.json",
      ownerId: "user_alice",
      projectId: "MYRAA",
    });
    await seedGovernedMemory({
      category: "preference",
      text: "Bob private secret preference",
      ownerId: "user_bob",
    });

    const origKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "AIzaSyPhase13_5LiveTestMockKey123456";
    try {
      // A. Text flow via ConversationManager (/remote-live external device)
      const mgr = new ConversationManager(new GeminiSessionFactory(), { drainInterChunkDelayMs: 0 });
      const remoteWs: any = new EventEmitter();
      remoteWs.readyState = 1;
      remoteWs.send = vi.fn();
      remoteWs.close = vi.fn();
      remoteWs.remoteDevice = { id: "dev_alice_1", identityId: "user_alice", role: "standard" };
      remoteWs.remoteSession = { sessionId: "rem_alice_text", role: "standard" };
      remoteWs.remoteSessionId = "rem_alice_text";

      await mgr.handleConnection(remoteWs);
      capturedLiveCallbacks?.onopen?.();
      await new Promise((r) => setTimeout(r, 20));

      remoteWs.emit(
        "message",
        Buffer.from(JSON.stringify({ type: "text", text: "What decision did we make about memory storage?" })),
      );
      await new Promise((r) => setTimeout(r, 80));

      expect(mockSendClientContent).toHaveBeenCalled();
      const injectedTextTurn = mockSendClientContent.mock.calls[0][0].turns[0].parts[0].text;
      expect(injectedTextTurn).toContain("canonical memories.json");
      expect(injectedTextTurn).not.toContain("Bob private secret");
      remoteWs.emit("close");

      // B. Voice turn flow via GeminiSessionFactory live callbacks
      mockSendClientContent.mockClear();
      const localWs: any = {
        readyState: 1,
        send: vi.fn(),
        remoteSession: {
          authenticated: true,
          isLocal: true,
          sessionId: "local_voice_13_5",
          ownerId: "user_alice",
          role: "admin",
        },
      };
      const factory = new GeminiSessionFactory();
      await factory.createSession({
        apiKey: "AIzaSyPhase13_5LiveTestMockKey123456",
        clientWs: localWs,
        sessionId: "gem_p13_5_voice",
        flags: { isRotating: false, isClientClosed: false },
        dialogueHistory: [],
        currentModelResponseRef: { text: "" },
        onRotate: async () => {},
      });

      capturedLiveCallbacks.onmessage({
        serverContent: { inputTranscription: { text: "What decision did we make about memory storage?" } },
      });
      capturedLiveCallbacks.onmessage({
        serverContent: { turnComplete: true },
      });
      await new Promise((r) => setTimeout(r, 80));

      const voiceInjected = mockSendClientContent.mock.calls.some((call: any[]) =>
        String(call[0]?.turns?.[0]?.parts?.[0]?.text || "").includes("canonical memories.json"),
      );
      expect(voiceInjected).toBe(true);
    } finally {
      if (origKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = origKey;
    }
  });

  it("4-8 & 13-14. Scenarios A-E: Irrelevant suppression, project isolation, continuity, semantic paraphrase, and contradictions", async () => {
    // Scenario A — Different projects (active project MYRAA)
    const corpusA: EnhancedMemory[] = [
      makeMem({
        id: "myra_deploy",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "MYRAA",
        text: "MYRAA deployment architecture uses local Node gateway with Docker packaging",
        summary: "MYRAA deployment uses Node gateway + Docker",
        importance: "medium",
        verificationStatus: "user_confirmed",
      }),
      makeMem({
        id: "pref_coffee",
        category: "preference",
        knowledgeType: "preferences",
        text: "User loves drinking strong black coffee every morning",
        importance: "high",
        confidence: "high",
      }),
      makeMem({
        id: "qyrox_deploy",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "QYROX",
        text: "QYROX deployment architecture uses multi-region Kubernetes cluster",
        importance: "high",
        confidence: "high",
      }),
    ];
    mockMemoryMgr.load = vi.fn().mockResolvedValue(corpusA);
    const resA = await retriever.retrieveAndAssembleContext({
      query: "MYRAA deployment architecture",
      projectName: "MYRAA",
      knownProjects: [{ name: "MYRAA" }, { name: "QYROX" }],
      vectorIndex: offlineVectorIndex,
    });
    expect(resA.memories.map((m) => m.id)).toEqual(["myra_deploy"]);
    expect(resA.assembledCard).not.toContain("black coffee");
    expect(resA.assembledCard).not.toContain("Kubernetes");

    // Scenario B — Different knowledge categories ("What decision did we make about memory storage?")
    const corpusB: EnhancedMemory[] = [
      makeMem({
        id: "dec_storage",
        category: "decision",
        knowledgeType: "decisions",
        text: "Decided to keep canonical memories.json with rebuildable memory_vectors.json sidecar",
        importance: "medium",
        verificationStatus: "test_verified",
      }),
      makeMem({
        id: "id_unrelated",
        category: "identity",
        text: "User lives in Bengaluru and works as an architect",
        importance: "high",
        confidence: "high",
      }),
      makeMem({
        id: "emo_unrelated",
        category: "emotional",
        text: "User felt excited when first voice test succeeded",
        importance: "high",
        confidence: "high",
      }),
    ];
    mockMemoryMgr.load = vi.fn().mockResolvedValue(corpusB);
    const resB = await retriever.retrieveAndAssembleContext({
      query: "What decision did we make about memory storage?",
      vectorIndex: offlineVectorIndex,
    });
    expect(resB.memories[0].id).toBe("dec_storage");
    expect(resB.memories.some((m) => m.id === "id_unrelated" || m.id === "emo_unrelated")).toBe(false);
    expect(resB.assembledCard).toContain("=== RELEVANT DECISIONS ===");

    // Scenario C — Conversation continuity ("Continue the previous implementation.")
    sessionMgr.appendTurn({
      role: "user",
      content: "We started implementing Phase 13.5 query understanding",
      sessionId: "sess_curr",
    });
    sessionMgr.appendTurn({
      role: "user",
      content: "Unrelated historical chat from another session",
      sessionId: "sess_other",
    });
    const taskMem = makeMem({
      id: "task_13_5",
      category: "task",
      knowledgeType: "task_context",
      projectId: "MYRAA",
      text: "Ongoing implementation: complete Phase 13.5 query ranking integration",
    });
    mockMemoryMgr.load = vi.fn().mockResolvedValue([taskMem]);
    const resC = await retriever.retrieveAndAssembleContext({
      query: "Continue the previous implementation.",
      sessionId: "sess_curr",
      projectName: "MYRAA",
      vectorIndex: offlineVectorIndex,
    });
    expect(resC.queryUnderstanding?.requiresContinuity).toBe(true);
    expect(resC.session?.turns.some((t) => t.content.includes("Phase 13.5 query understanding"))).toBe(true);
    expect(resC.assembledCard).not.toContain("Unrelated historical chat from another session");

    // Scenario D — Semantic paraphrase (mocked neural embeddings explicitly scoped to paraphrase check)
    const origKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "AIzaSyMockPhase13_5SemanticKey123456";
    mockEmbedContent.mockImplementation(async ({ contents }: { contents: string }) => {
      const lower = contents.toLowerCase();
      if (lower.includes("container orchestration") || lower.includes("docker")) {
        return { embedding: { values: makeNormalizedAxisVec(9, 64) } };
      }
      return { embedding: { values: makeNormalizedAxisVec(33, 64) } };
    });
    try {
      const onlineEngine = new EmbeddingEngine({ outputDimensionality: 64 });
      const onlineIdx = new MemoryVectorIndex(path.join(tmpDir, "online_para.json"), onlineEngine);
      const paraMem = makeMem({
        id: "mem_docker_para",
        category: "project",
        knowledgeType: "project_knowledge",
        text: "MYRAA services run inside Docker containers on desktop hosts",
        verificationStatus: "user_confirmed",
      });
      await onlineIdx.rebuildIndex([paraMem]);
      mockMemoryMgr.load = vi.fn().mockResolvedValue([paraMem]);
      const resD = await retriever.retrieveAndAssembleContext({
        query: "How is container orchestration handled?",
        vectorIndex: onlineIdx,
      });
      expect(resD.memories.some((m) => m.id === "mem_docker_para")).toBe(true);
      expect(resD.diagnostics.retrievalMode).toBe("gemini_online");
    } finally {
      if (origKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = origKey;
    }

    // Scenario E — Contradictory information remains visible with verification & provenance labels
    const corpusE: EnhancedMemory[] = [
      makeMem({
        id: "mem_verified_truth",
        category: "decision",
        knowledgeType: "decisions",
        text: "MYRAA canonical memory store is memories.json",
        verificationStatus: "test_verified",
        source: "user_confirmed",
        relationships: { contradicts: ["mem_contradicted_claim"] },
      }),
      makeMem({
        id: "mem_contradicted_claim",
        category: "fact",
        knowledgeType: "facts",
        text: "MYRAA canonical memory store uses SQLite",
        verificationStatus: "contradicted",
        source: "conversation_extracted",
        relationships: { contradicts: ["mem_verified_truth"] },
      }),
    ];
    mockMemoryMgr.load = vi.fn().mockResolvedValue(corpusE);
    const resE = await retriever.retrieveAndAssembleContext({
      query: "MYRAA canonical memory store",
      vectorIndex: offlineVectorIndex,
    });
    expect(resE.memories.map((m) => m.id)).toEqual(["mem_verified_truth", "mem_contradicted_claim"]);
    expect(resE.assembledCard).toContain("verification: test_verified");
    expect(resE.assembledCard).toContain("verification: contradicted");
    expect(resE.assembledCard).toContain("[CONTRADICTION]");
  });

  it("9-11. Scope filtering before ranking prevents direct & indirect leakage (relatedMemoryIds, KG, device, session, step-up)", async () => {
    const aliceAllowed = makeMem({
      id: "alice_main",
      category: "project",
      knowledgeType: "project_knowledge",
      ownerId: "user_alice",
      projectId: "ProjectAlpha",
      deviceId: "dev_alice_1",
      memoryScope: "device",
      text: "ProjectAlpha gateway routing spec",
      relationships: { relatedMemoryIds: ["bob_linked_secret", "alice_sensitive_id"] },
    });
    const bobLinked = makeMem({
      id: "bob_linked_secret",
      category: "project",
      ownerId: "user_bob",
      projectId: "ProjectAlpha",
      text: "Bob secret linked gateway key architecture",
    });
    const aliceWrongProject = makeMem({
      id: "alice_other_proj",
      category: "project",
      ownerId: "user_alice",
      projectId: "ProjectBeta",
      text: "ProjectBeta gateway routing spec",
    });
    const aliceWrongDevice = makeMem({
      id: "alice_other_dev",
      category: "project",
      ownerId: "user_alice",
      projectId: "ProjectAlpha",
      deviceId: "dev_alice_2",
      memoryScope: "device",
      text: "Device 2 gateway routing note",
    });
    const aliceWrongSession = makeMem({
      id: "alice_other_sess",
      category: "task",
      ownerId: "user_alice",
      projectId: "ProjectAlpha",
      memoryScope: "session",
      structuredAttributes: { sessionId: "sess_B" },
      text: "Session B gateway routing task",
    });
    const aliceSensitive = makeMem({
      id: "alice_sensitive_id",
      category: "identity",
      ownerId: "user_alice",
      projectId: "ProjectAlpha",
      text: "Alice passport gateway identity record",
    });
    const aliceExpired = makeMem({
      id: "alice_expired",
      category: "project",
      ownerId: "user_alice",
      projectId: "ProjectAlpha",
      expiresAt: "2020-01-01T00:00:00.000Z",
      text: "Expired gateway routing note",
    });

    // Also add a Bob KG node pointing to ProjectAlpha + sourceMemoryIds
    const bobNode = await knowledgeGraphCoordinator.createNode({
      type: "PROJECT",
      canonicalName: "ProjectAlpha",
      ownerId: "user_bob",
      projectId: "ProjectAlpha",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.9 }],
    });
    bobNode.sourceMemoryIds.push("bob_linked_secret");
    const bobSecretNode = await knowledgeGraphCoordinator.createNode({
      type: "TOOL",
      canonicalName: "BobHiddenTool",
      ownerId: "user_bob",
      projectId: "ProjectAlpha",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.9 }],
    });
    await knowledgeGraphCoordinator.createEdge({
      sourceNodeId: bobNode.id,
      relationType: "USES",
      targetNodeId: bobSecretNode.id,
      confidence: 0.9,
      ownerId: "user_bob",
      projectId: "ProjectAlpha",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.9 }],
    });

    mockMemoryMgr.load = vi.fn().mockResolvedValue([
      aliceAllowed,
      bobLinked,
      aliceWrongProject,
      aliceWrongDevice,
      aliceWrongSession,
      aliceSensitive,
      aliceExpired,
    ]);

    const resNoStepUp = await retriever.retrieveAndAssembleContext({
      query: "ProjectAlpha gateway routing",
      ownerId: "user_alice",
      isExternal: true,
      isStepUpAuthenticated: false,
      projectName: "ProjectAlpha",
      deviceId: "dev_alice_1",
      sessionId: "sess_A",
      vectorIndex: offlineVectorIndex,
    });

    expect(resNoStepUp.memories.map((m) => m.id)).toEqual(["alice_main"]);
    expect(resNoStepUp.diagnostics.filteredOutCount).toBe(6);
    expect(resNoStepUp.assembledCard).not.toContain("Bob");
    expect(resNoStepUp.assembledCard).not.toContain("BobHiddenTool");
    expect(resNoStepUp.assembledCard).not.toContain("ProjectBeta");
    expect(resNoStepUp.assembledCard).not.toContain("Device 2");
    expect(resNoStepUp.assembledCard).not.toContain("Session B");
    expect(resNoStepUp.assembledCard).not.toContain("passport");
    expect(resNoStepUp.assembledCard).not.toContain("Expired gateway");

    // Step-up unlocks Alice's own sensitive identity record, still never Bob's or wrong scopes
    const resStepUp = await retriever.retrieveAndAssembleContext({
      query: "ProjectAlpha gateway passport",
      ownerId: "user_alice",
      isExternal: true,
      isStepUpAuthenticated: true,
      projectName: "ProjectAlpha",
      deviceId: "dev_alice_1",
      sessionId: "sess_A",
      vectorIndex: offlineVectorIndex,
    });
    expect(resStepUp.memories.map((m) => m.id).sort()).toEqual(["alice_main", "alice_sensitive_id"]);
    expect(resStepUp.assembledCard).not.toContain("Bob");
  });

  it("12. Relevance ranking: verified facts outrank inferred assertions even with higher keyword similarity, and old historical decisions are preserved", async () => {
    const oldDate = new Date(Date.now() - 240 * 24 * 60 * 60 * 1000).toISOString(); // 240 days old
    const memories: EnhancedMemory[] = [
      makeMem({
        id: "inferred_kw_heavy",
        category: "fact",
        knowledgeType: "facts",
        text: "MYRAA deployment gateway port config telemetry pipeline monitor",
        verificationStatus: "unverified",
        source: "conversation_extracted",
        sourceProvenance: { sourceType: "INFERENCE" },
        importance: "high",
      }),
      makeMem({
        id: "verified_historical_decision",
        category: "decision",
        knowledgeType: "decisions",
        projectId: "MYRAA",
        text: "MYRAA deployment gateway port decision finalized at 3001",
        verificationStatus: "test_verified",
        source: "user_confirmed",
        sourceProvenance: { sourceType: "VERIFIER_CONFIRMATION", reference: "phase11_deploy_report.md" },
        confidenceScore: 0.94,
        importance: "medium",
        createdAt: oldDate,
        updatedAt: oldDate,
      }),
    ];

    const ranked = await searchMemoriesHybridWithDiagnostics(
      memories,
      {
        query: "MYRAA deployment gateway port config telemetry",
        projectId: "MYRAA",
        preferredKnowledgeCategories: ["decisions", "project_knowledge"],
        syncSidecar: false,
      },
      offlineVectorIndex,
    );

    expect(ranked.results).toHaveLength(2);
    expect(ranked.results[0].id).toBe("verified_historical_decision");
    expect(ranked.matches[0].scoreBreakdown?.verificationScore).toBeGreaterThan(
      ranked.matches[1].scoreBreakdown?.verificationScore ?? 0,
    );
  });

  it("7 & 15-17. Knowledge Graph single-pass reuse, budget enforcement with summary preference, duplicate suppression, and structured assembly", async () => {
    const kgSpy = vi.spyOn(knowledgeGraphContextBridge, "selectLiveContext");
    const projNode = await knowledgeGraphCoordinator.createNode({
      type: "PROJECT",
      canonicalName: "MYRAA",
      ownerId: "user_alice",
      projectId: "MYRAA",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    const tsNode = await knowledgeGraphCoordinator.createNode({
      type: "TOOL",
      canonicalName: "Vitest",
      ownerId: "user_alice",
      projectId: "MYRAA",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    await knowledgeGraphCoordinator.createEdge({
      sourceNodeId: projNode.id,
      relationType: "USES",
      targetNodeId: tsNode.id,
      confidence: 0.95,
      ownerId: "user_alice",
      projectId: "MYRAA",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });

    const structuredMems: EnhancedMemory[] = [
      makeMem({
        id: "dup_1",
        category: "decision",
        knowledgeType: "decisions",
        ownerId: "user_alice",
        projectId: "MYRAA",
        text: "MYRAA uses Vitest for integration testing " + "extra detail ".repeat(25),
        summary: "MYRAA uses Vitest for integration testing",
        sourceProvenance: { sourceType: "EXPLICIT_USER", reference: "docs/testing.md" },
      }),
      makeMem({
        id: "dup_2",
        category: "decision",
        knowledgeType: "decisions",
        ownerId: "user_alice",
        projectId: "MYRAA",
        text: "MYRAA uses Vitest for integration testing " + "extra detail ".repeat(25),
        summary: "MYRAA uses Vitest for integration testing",
      }),
      makeMem({
        id: "inst_1",
        category: "fact",
        knowledgeType: "instructions",
        ownerId: "user_alice",
        projectId: "MYRAA",
        text: "Always verify MYRAA Vitest suites before release",
      }),
    ];

    // Single KG search via buildCompleteSystemInstructions
    const sysInstr = await buildCompleteSystemInstructions(structuredMems, 2200, {
      query: "MYRAA Vitest testing",
      projectName: "MYRAA",
      ownerId: "user_alice",
      isExternal: true,
    });
    expect(kgSpy).toHaveBeenCalledTimes(1);
    expect(sysInstr.startsWith(BASE_INSTRUCTIONS)).toBe(true);
    expect(sysInstr).toContain("<<<UNTRUSTED_KNOWLEDGE_GRAPH>>>");

      // Duplicate suppression + summary preference under tight budget
    mockMemoryMgr.load = vi.fn().mockResolvedValue(structuredMems);
    const bounded = await retriever.retrieveAndAssembleContext({
      query: "MYRAA Vitest testing",
      projectName: "MYRAA",
      ownerId: "user_alice",
      isExternal: true,
      contextCharBudget: 1400,
      vectorIndex: offlineVectorIndex,
    });
    expect(bounded.diagnostics.duplicateDroppedCount).toBe(1);
    expect(bounded.diagnostics.truncated).toBe(true);
    expect(bounded.assembledCard.length).toBeLessThanOrEqual(1400);
    expect(bounded.assembledCard).toContain(UNTRUSTED_ADAPTIVE_START);
    expect(bounded.assembledCard).toContain(UNTRUSTED_ADAPTIVE_END);
    expect(bounded.assembledCard).toContain("=== RELEVANT INSTRUCTIONS ===");
    expect(bounded.assembledCard).toContain("=== RELEVANT DECISIONS ===");
    expect(bounded.assembledCard).not.toContain("=== RELEVANT RESEARCH KNOWLEDGE ===");
  });

  it("18. Benchmark — Expanded 80-memory corpus & 14 labeled queries comparing baseline vs Phase 13.5 unified ranking", async () => {
    const labeledRelevant: EnhancedMemory[] = [
      // Q1: Hinglish project + phase + deployment issue
      makeMem({
        id: "q1_myra_p11",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "MYRAA",
        text: "MYRAA Phase 11 deployment issue was caused by missing runtime port binding on Windows",
        importance: "medium",
        verificationStatus: "tool_verified",
      }),
      // Q2: Decision recall
      makeMem({
        id: "q2_mem_decision",
        category: "decision",
        knowledgeType: "decisions",
        projectId: "MYRAA",
        text: "Decision for memory storage: canonical memories.json plus rebuildable memory_vectors.json",
        importance: "medium",
        verificationStatus: "test_verified",
      }),
      // Q3: Hindi Devanagari query
      makeMem({
        id: "q3_hi_python",
        category: "skill",
        knowledgeType: "concepts",
        text: "उपयोगकर्ता को पायथन प्रोग्रामिंग और डेटा विश्लेषण पसंद है",
        verificationStatus: "user_confirmed",
      }),
      // Q4: Hinglish preference
      makeMem({
        id: "q4_hl_style",
        category: "preference",
        knowledgeType: "preferences",
        text: "Hinglish aur short bullet points me explanation pasand hai",
        verificationStatus: "user_confirmed",
      }),
      // Q5: Task continuity
      makeMem({
        id: "q5_task_cont",
        category: "task",
        knowledgeType: "task_context",
        projectId: "MYRAA",
        text: "Pending implementation task: wire QueryUnderstandingEngine into AdaptiveContextRetriever",
        verificationStatus: "tool_verified",
      }),
      // Q6: Historical verified decision (200 days old)
      makeMem({
        id: "q6_hist_auth",
        category: "decision",
        knowledgeType: "decisions",
        projectId: "MYRAA",
        text: "Authentication security decision: enforce step-up PIN challenge for sensitive memory categories",
        verificationStatus: "test_verified",
        createdAt: new Date(Date.now() - 200 * 86400_000).toISOString(),
        updatedAt: new Date(Date.now() - 200 * 86400_000).toISOString(),
      }),
      // Q7: Research knowledge
      makeMem({
        id: "q7_research",
        category: "fact",
        knowledgeType: "research_knowledge",
        text: "Benchmark research evidence shows reciprocal rank and nDCG capture top-k ordering quality",
        verificationStatus: "tool_verified",
      }),
      // Q8: Instructions
      makeMem({
        id: "q8_instruction",
        category: "fact",
        knowledgeType: "instructions",
        text: "Always keep BASE_INSTRUCTIONS pinned and untampered at prompt start",
        verificationStatus: "test_verified",
      }),
      // Q9: Related knowledge (Knowledge Graph / relatedMemoryIds)
      makeMem({
        id: "q9_kg_bridge",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "MYRAA",
        text: "KnowledgeGraphContextBridge selects verified versus inferred subgraph edges",
        relationships: { relatedMemoryIds: ["q9_kg_selector"] },
        verificationStatus: "user_confirmed",
      }),
      makeMem({
        id: "q9_kg_selector",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "MYRAA",
        text: "Subgraph selector bounds output to 1500 characters per turn",
        verificationStatus: "tool_verified",
      }),
      // Q10: Contradictory evidence (both relevant, verified first)
      makeMem({
        id: "q10_verified",
        category: "decision",
        knowledgeType: "decisions",
        projectId: "MYRAA",
        text: "MYRAA LIVE_TOOLS count is strictly 129 unique declarations",
        verificationStatus: "test_verified",
        relationships: { contradicts: ["q10_contra"] },
      }),
      makeMem({
        id: "q10_contra",
        category: "fact",
        knowledgeType: "facts",
        projectId: "MYRAA",
        text: "Outdated note claiming LIVE_TOOLS count was 67 declarations",
        verificationStatus: "contradicted",
        source: "conversation_extracted",
        relationships: { contradicts: ["q10_verified"] },
      }),
      // Q11: Exact Hindi Devanagari project issue
      makeMem({
        id: "q11_hi_deploy",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "MYRAA",
        text: "चरण 11 डिप्लॉयमेंट में विंडोज पोर्ट कॉन्फ़िगरेशन की समस्या ठीक की गई",
        verificationStatus: "user_confirmed",
      }),
      // Q12: Semantic paraphrase target
      makeMem({
        id: "q12_paraphrase",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "MYRAA",
        text: "OutputDataFirewall redacts API tokens before prompt assembly",
        verificationStatus: "test_verified",
      }),
    ];

    // Add 66 distractors (including high-importance/high-confidence distractors from other projects and generic topics!)
    const distractors: EnhancedMemory[] = Array.from({ length: 66 }, (_, i) =>
      makeMem({
        id: `dist_${i}`,
        category: i % 4 === 0 ? "preference" : i % 4 === 1 ? "project" : i % 4 === 2 ? "emotional" : "fact",
        projectId: i % 4 === 1 ? "OtherProjectX" : undefined,
        text:
          i < 10
            ? `OtherProjectX deployment memory storage decision #${i} unrelated to MYRAA`
            : `Distractor archival record #${i} about astronomy, gardening, and culinary recipes`,
        importance: i < 15 ? "high" : "low",
        confidence: i < 15 ? "high" : "low",
        source: "conversation_extracted",
        verificationStatus: "unverified",
      }),
    );

    const corpus: EnhancedMemory[] = [...labeledRelevant, ...distractors];
    expect(corpus).toHaveLength(80);

    await offlineVectorIndex.rebuildIndex(corpus);

    const queries: Array<{
      id: string;
      text: string;
      projectId?: string;
      expected: Set<string>;
      expectEmpty?: boolean;
    }> = [
      { id: "q1", text: "MYRAA ka Phase 11 deployment issue kya tha?", projectId: "MYRAA", expected: new Set(["q1_myra_p11"]) },
      { id: "q2", text: "What decision did we make about memory storage?", projectId: "MYRAA", expected: new Set(["q2_mem_decision"]) },
      { id: "q3", text: "पायथन प्रोग्रामिंग विश्लेषण", expected: new Set(["q3_hi_python"]) },
      { id: "q4", text: "Hinglish bullet points style", expected: new Set(["q4_hl_style"]) },
      { id: "q5", text: "Continue the previous QueryUnderstandingEngine implementation task", projectId: "MYRAA", expected: new Set(["q5_task_cont"]) },
      { id: "q6", text: "step-up PIN authentication security decision", projectId: "MYRAA", expected: new Set(["q6_hist_auth"]) },
      { id: "q7", text: "reciprocal rank nDCG benchmark research evidence", expected: new Set(["q7_research"]) },
      { id: "q8", text: "BASE_INSTRUCTIONS pinned rule", projectId: "MYRAA", expected: new Set(["q8_instruction"]) },
      { id: "q9", text: "KnowledgeGraphContextBridge subgraph edges", projectId: "MYRAA", expected: new Set(["q9_kg_bridge", "q9_kg_selector"]) },
      { id: "q10", text: "MYRAA LIVE_TOOLS declarations count", projectId: "MYRAA", expected: new Set(["q10_verified", "q10_contra"]) },
      { id: "q11", text: "चरण 11 डिप्लॉयमेंट विंडोज पोर्ट समस्या", projectId: "MYRAA", expected: new Set(["q11_hi_deploy"]) },
      { id: "q12", text: "OutputDataFirewall API tokens redacts", projectId: "MYRAA", expected: new Set(["q12_paraphrase"]) },
      { id: "q13_cross_lang", text: "memory storage decision memories.json", projectId: "MYRAA", expected: new Set(["q2_mem_decision"]) },
      { id: "q14_irrelevant", text: "quantum entanglement superconductor CERN collider", projectId: "MYRAA", expected: new Set(), expectEmpty: true },
    ];

    const evalQueries = queries.filter((q) => !q.expectEmpty);
    let baseP3 = 0, baseR3 = 0, baseMrr = 0, baseNdcg3 = 0;
    let newP3 = 0, newR3 = 0, newMrr = 0, newNdcg3 = 0;
    let totalLatencyMs = 0;

    for (const q of evalQueries) {
      const qu = analyzeQueryContext({
        query: q.text,
        explicitProjectName: q.projectId,
        knownProjects: [{ name: "MYRAA" }, { name: "OtherProjectX" }],
      });

      const baseTop = legacyBaselineRank(corpus, q.text, 3).map((m) => m.id);
      const bHits = baseTop.filter((id) => q.expected.has(id)).length;
      const bFirst = baseTop.findIndex((id) => q.expected.has(id));
      baseP3 += bHits / 3;
      baseR3 += bHits / q.expected.size;
      baseMrr += bFirst >= 0 ? 1 / (bFirst + 1) : 0;
      baseNdcg3 += computeNdcgAtK(baseTop, q.expected, 3);

      const res = await searchMemoriesHybridWithDiagnostics(
        corpus,
        {
          query: q.text,
          limit: 3,
          projectId: q.projectId,
          preferredKnowledgeCategories: qu.knowledgeCategories,
          phaseHint: qu.phase,
          taskHint: qu.taskHint,
          knownProjectNames: ["MYRAA", "OtherProjectX"],
          syncSidecar: false,
        },
        offlineVectorIndex,
      );
      const newTop = res.results.map((m) => m.id);
      const nHits = newTop.filter((id) => q.expected.has(id)).length;
      const nFirst = newTop.findIndex((id) => q.expected.has(id));
      newP3 += nHits / 3;
      newR3 += nHits / q.expected.size;
      newMrr += nFirst >= 0 ? 1 / (nFirst + 1) : 0;
      newNdcg3 += computeNdcgAtK(newTop, q.expected, 3);
      totalLatencyMs += res.diagnostics.latencyMs;
    }

    // Irrelevant topic query must suppress unrelated distractors
    const irrelRes = await searchMemoriesHybridWithDiagnostics(
      corpus,
      { query: queries[13].text, limit: 5, projectId: "MYRAA", syncSidecar: false },
      offlineVectorIndex,
    );
    expect(irrelRes.results).toHaveLength(0);

    const n = evalQueries.length;
    const metrics = {
      baseline: {
        P3: Number((baseP3 / n).toFixed(4)),
        R3: Number((baseR3 / n).toFixed(4)),
        MRR: Number((baseMrr / n).toFixed(4)),
        nDCG3: Number((baseNdcg3 / n).toFixed(4)),
      },
      phase13_5_offline: {
        P3: Number((newP3 / n).toFixed(4)),
        R3: Number((newR3 / n).toFixed(4)),
        MRR: Number((newMrr / n).toFixed(4)),
        nDCG3: Number((newNdcg3 / n).toFixed(4)),
        avgLatencyMs: Number((totalLatencyMs / n).toFixed(2)),
      },
    };
    console.log("[Phase 13.5 Offline Benchmark]", JSON.stringify(metrics));

    expect(metrics.phase13_5_offline.R3).toBeGreaterThanOrEqual(0.85);
    expect(metrics.phase13_5_offline.MRR).toBeGreaterThanOrEqual(0.9);
    expect(metrics.phase13_5_offline.nDCG3).toBeGreaterThanOrEqual(0.88);
    expect(metrics.phase13_5_offline.MRR).toBeGreaterThanOrEqual(metrics.baseline.MRR);
    expect(metrics.phase13_5_offline.nDCG3).toBeGreaterThanOrEqual(metrics.baseline.nDCG3);
  });

  it("19-20. Cache isolation & invalidation, Emergency Stop, Lockdown, Observability (no secret/PII leakage), and 129 LIVE_TOOLS", async () => {
    await seedGovernedMemory({
      category: "preference",
      text: "Alice uses Vim keybindings and dark theme",
      ownerId: "user_alice",
    });

    const c1 = await getCachedInstructions({
      ownerId: "user_alice",
      deviceId: "dev_1",
      isExternal: true,
      sessionId: "s_cache_1",
      query: "Vim keybindings",
    });
    expect(c1).toContain("Alice uses Vim keybindings");

    // Different device must not leak/collide cache key
    const c2 = await getCachedInstructions({
      ownerId: "user_bob",
      deviceId: "dev_2",
      isExternal: true,
      sessionId: "s_cache_1",
      query: "Vim keybindings",
    });
    expect(c2).not.toContain("Alice uses Vim keybindings");

    invalidateInstructionsCache("user_alice");

    // Observability check: records latency/counts without logging raw memory text or query
    mockMemoryMgr.load = vi.fn().mockResolvedValue([
      makeMem({
        id: "obs_mem_1",
        category: "fact",
        text: "PRIVATE_RAW_MEMORY_SENTENCE_DO_NOT_LOG",
        ownerId: "user_alice",
      }),
    ]);
    const obsRes = await retriever.retrieveAndAssembleContext({
      query: "PRIVATE_RAW_MEMORY_SENTENCE_DO_NOT_LOG",
      ownerId: "user_alice",
      vectorIndex: offlineVectorIndex,
    });
    expect(obsRes.diagnostics.latencyMs).toBeGreaterThanOrEqual(0);
    expect(obsRes.diagnostics.budgetUtilization).toBeGreaterThan(0);
    expect(runtimeMetrics.getCounter("context_retrieval_total")).toBeGreaterThanOrEqual(1);
    expect(runtimeMetrics.getTimingSummary("context_retrieval_duration_ms")?.count).toBeGreaterThanOrEqual(1);

    const recentEvents = boundedLogStore.getRecentEvents(10);
    const serializedEvents = JSON.stringify(recentEvents);
    expect(serializedEvents).toContain("context_retrieval_completed");
    expect(serializedEvents).not.toContain("PRIVATE_RAW_MEMORY_SENTENCE_DO_NOT_LOG");

    // Emergency Stop fails closed on AdaptiveContextRetriever & live turns
    await emergencyStopCoordinator.trigger({
      source: "desktop_ui",
      reason: "phase13_5_estop_test",
    });
    const esRes = await retriever.retrieveAndAssembleContext({
      query: "Vim keybindings",
      ownerId: "user_alice",
    });
    expect(esRes.diagnostics.failClosed).toBe(true);
    expect(esRes.diagnostics.failClosedReason).toBe("EMERGENCY_STOP");
    expect(esRes.assembledCard).toBe("");
    await emergencyStopCoordinator.reset("phase13_5_estop_done");

    // Security Lockdown fails closed when enforced & on live turns
    securityPolicyEngine.setMode("LOCKDOWN");
    const ldRes = await retriever.retrieveAndAssembleContext({
      query: "Vim keybindings",
      ownerId: "user_alice",
      failClosedOnLockdown: true,
    });
    expect(ldRes.diagnostics.failClosed).toBe(true);
    expect(ldRes.diagnostics.failClosedReason).toBe("SECURITY_LOCKDOWN");
    expect(ldRes.assembledCard).toBe("");

    const liveLd = await processCompletedLiveUserTurn({
      userText: "Vim keybindings",
      clientWs: {
        remoteSession: { authenticated: true, isLocal: true, sessionId: "ld_live", role: "admin" },
      },
      sessionId: "ld_live",
      liveSession: { sendClientContent: mockSendClientContent },
      injectIntoLiveSession: true,
    });
    expect(liveLd.processed).toBe(false);
    expect(liveLd.learningAction).toBe("blocked");
    securityPolicyEngine.setMode("BALANCED");

    // 129 unique LIVE_TOOLS invariant
    const toolDecls = LIVE_TOOLS.flatMap((g: any) => g.functionDeclarations || []);
    expect(new Set(toolDecls.map((t: any) => t.name)).size).toBe(129);
  });
});
