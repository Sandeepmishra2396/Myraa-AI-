/**
 * Phase 13.6 — Semantic Search Final Validation & Exact Search Closure
 *
 * IMPORTANT: This suite does NOT mock @google/genai.
 *   - Offline tests force deterministic_fallback via EmbeddingEngine.getMode / embedBatch spy.
 *   - Live online validation uses the real configured gemini-embedding-001 provider
 *     when available, and explicitly reports UNVERIFIED if unavailable.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import path from "path";
import os from "os";

import {
  extractExactQueryTerms,
  searchMemories,
  searchMemoriesExact,
  searchMemoriesHybridWithDiagnostics,
} from "../../backend/memory/MemorySearch.ts";
import { MemoryVectorIndex } from "../../backend/memory/MemoryVectorIndex.ts";
import { EmbeddingEngine } from "../../backend/knowledge/EmbeddingEngine.ts";
import { MemoryStore } from "../../backend/memory/MemoryStore.ts";
import type { EnhancedMemory } from "../../backend/memory/MemoryTypes.ts";
import { AdaptiveContextRetriever } from "../../backend/companion/AdaptiveContextRetriever.ts";
import { CompanionPersonaStore } from "../../backend/companion/CompanionPersonaStore.ts";
import { DEFAULT_COMPANION_PERSONA } from "../../backend/companion/CompanionPersonaTypes.ts";
import { SessionContextManager } from "../../backend/companion/SessionContextManager.ts";
import { MemoryManager } from "../../backend/memory/MemoryManager.ts";
import { ProjectContinuityResolver } from "../../backend/projects/ProjectContinuityResolver.ts";
import { knowledgeGraphCoordinator } from "../../backend/knowledge/index.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { resolveApiKeyWithMetadata, dataFile } from "../../backend/server_paths.ts";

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

function makeOfflineVectorIndex(filePath: string): MemoryVectorIndex {
  const engine = new EmbeddingEngine({ outputDimensionality: 256 });
  vi.spyOn(engine, "getMode").mockReturnValue("deterministic_fallback");
  vi.spyOn(engine, "embedBatch").mockImplementation(async (texts: string[]) =>
    texts.map((t) => engine.generateDeterministicVector(t)),
  );
  return new MemoryVectorIndex(filePath, engine);
}

describe("Phase 13.6 — Semantic Search Final Validation & Exact Search Closure", () => {
  const trackedFiles = [dataFile("knowledge_graph.json")];
  const backups = new Map<string, string | null>();
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "myra_p13_6_"));
    for (const f of trackedFiles) {
      backups.set(f, fsSync.existsSync(f) ? await fs.readFile(f, "utf-8") : null);
      if (fsSync.existsSync(f)) {
        await fs.unlink(f).catch(() => {});
      }
    }
    await knowledgeGraphCoordinator.reset();
    await emergencyStopCoordinator.reset("phase13_6_setup");
    securityPolicyEngine.setMode("BALANCED");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await emergencyStopCoordinator.reset("phase13_6_cleanup");
    securityPolicyEngine.setMode("BALANCED");
    for (const [f, orig] of backups.entries()) {
      if (orig === null) {
        if (fsSync.existsSync(f)) await fs.unlink(f).catch(() => {});
      } else {
        await fs.writeFile(f, orig, "utf-8");
      }
    }
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("1. Exact phrase, technical identifier, and keyword search closure (searchMemoriesExact + matchMode: 'exact')", async () => {
    const exactTerms = extractExactQueryTerms(
      'Investigate "zero-copy AST parser" in GeminiSessionFactory.ts after ERR_CONNECTION_REFUSED on v2',
    );
    expect(exactTerms.quotedPhrases).toEqual(["zero-copy ast parser"]);
    expect(exactTerms.technicalIdentifiers).toContain("geminisessionfactory.ts");
    expect(exactTerms.technicalIdentifiers).toContain("err_connection_refused");
    expect(exactTerms.technicalIdentifiers).toContain("v2");

    const memories: EnhancedMemory[] = [
      makeMem({
        id: "exact_ident",
        category: "project",
        projectId: "MYRAA",
        text: "Gateway startup failed with ERR_CONNECTION_REFUSED on port 3001 in v2",
        tags: ["networking", "ERR_CONNECTION_REFUSED"],
      }),
      makeMem({
        id: "scattered_prose",
        category: "project",
        projectId: "MYRAA",
        text: "Connection was refused because of an err in v20 configuration",
        importance: "high",
        confidence: "high",
      }),
      makeMem({
        id: "exact_phrase_mem",
        category: "project",
        projectId: "SoraCompiler",
        text: "SoraCompiler implements a zero-copy AST parser written in Rust",
      }),
      makeMem({
        id: "reordered_phrase",
        category: "project",
        projectId: "SoraCompiler",
        text: "AST parser overview with zero-copy buffers in Rust",
        importance: "high",
      }),
      makeMem({
        id: "exact_file_mem",
        category: "project",
        projectId: "MYRAA",
        text: "Vector persistence lives in MemoryVectorIndex.ts and data/memory_vectors.json",
        key: "MemoryVectorIndex.ts",
      }),
      makeMem({
        id: "other_owner_ident",
        category: "project",
        ownerId: "user_bob",
        projectId: "MYRAA",
        text: "Bob hit ERR_CONNECTION_REFUSED in private sandbox",
      }),
    ];

    // 1a. Exact technical identifier search must match ERR_CONNECTION_REFUSED intact and reject scattered words
    const errRes = searchMemoriesExact(memories, {
      query: "Why did ERR_CONNECTION_REFUSED happen in v2?",
      ownerId: "user_alice",
      isExternal: false,
      includeShared: true,
    });
    expect(errRes.map((m) => m.id)).toEqual(["exact_ident"]);

    // 1b. Quoted exact phrase must match verbatim phrase and reject reordered prose
    const phraseRes = searchMemoriesExact(memories, {
      query: '"zero-copy AST parser"',
      ownerId: "user_alice",
    });
    expect(phraseRes.map((m) => m.id)).toEqual(["exact_phrase_mem"]);

    // 1c. File path / symbol identifier match
    const fileRes = searchMemoriesExact(memories, {
      query: "Where is MemoryVectorIndex.ts implemented?",
      ownerId: "user_alice",
    });
    expect(fileRes.map((m) => m.id)).toEqual(["exact_file_mem"]);

    // 1d. Hybrid mode also prioritizes exact identifier match above scattered prose
    const offIndex = makeOfflineVectorIndex(path.join(tmpDir, "exact_off.json"));
    const hybridRes = await searchMemoriesHybridWithDiagnostics(
      memories,
      {
        query: "ERR_CONNECTION_REFUSED v2",
        ownerId: "user_alice",
        syncSidecar: false,
      },
      offIndex,
    );
    expect(hybridRes.results[0].id).toBe("exact_ident");
    expect(hybridRes.matches[0].exactIdentifierHits).toBeGreaterThanOrEqual(2);

    // 1e. AdaptiveContextRetriever supports matchMode: "exact" with scope isolation
    const retriever = new AdaptiveContextRetriever({
      personaStore: {
        getPersona: vi.fn().mockResolvedValue({ ...DEFAULT_COMPANION_PERSONA }),
      } as unknown as CompanionPersonaStore,
      sessionManager: new SessionContextManager(),
      memoryManager: { load: vi.fn().mockResolvedValue(memories) } as unknown as MemoryManager,
      projectResolver: {
        resolveProjectContext: vi.fn().mockResolvedValue({ error: "not_found", reason: "none" }),
        buildContinuityCard: vi.fn().mockReturnValue(""),
      } as unknown as ProjectContinuityResolver,
    });
    const exactRet = await retriever.retrieveAndAssembleContext({
      query: "ERR_CONNECTION_REFUSED",
      ownerId: "user_alice",
      matchMode: "exact",
      preloadedMemories: memories,
      vectorIndex: offIndex,
    });
    expect(exactRet.memories.map((m) => m.id)).toEqual(["exact_ident"]);
    expect(exactRet.assembledCard).not.toContain("Bob hit ERR_CONNECTION_REFUSED");
  });

  // Live online gemini-embedding-001 validation moved to tests/external/live_gemini_embeddings.external.test.ts
  // (Run via `npm run test:external`)
  it("2. MemoryVectorIndex accurately reports deterministic_fallback when online embedding falls back under quota failure", async () => {
    const quotaFailEngine = new EmbeddingEngine({ outputDimensionality: 256 });
    vi.spyOn(quotaFailEngine, "getMode").mockReturnValue("gemini_online");
    vi.spyOn(quotaFailEngine, "embedBatch").mockImplementation(async (texts: string[]) => {
      (quotaFailEngine as any)._lastCallUsedFallback = true;
      return texts.map((t) => quotaFailEngine.generateDeterministicVector(t));
    });
    const idx = new MemoryVectorIndex(path.join(tmpDir, "fallback_mode_vectors.json"), quotaFailEngine);
    const stats = await idx.rebuildIndex([
      makeMem({
        id: "m_fallback_report",
        category: "fact",
        text: "Myraa accurately labels fallback vectors when Gemini API returns 429 quota exceeded",
      }),
    ]);
    expect(stats.mode).toBe("deterministic_fallback");
    expect(idx.getEntry("m_fallback_report")?.mode).toBe("deterministic_fallback");
  });

  it("3-4. Expanded offline deterministic benchmark across all 9 query classes & repeated-query stability", async () => {
    const offIndex = makeOfflineVectorIndex(path.join(tmpDir, "bench_off_60.json"));

    const targetDocs: EnhancedMemory[] = [
      makeMem({ id: "o_exact", category: "project", projectId: "MYRAA", text: "SoraCompiler uses zero-copy AST parser and LLVM backend", verificationStatus: "test_verified" }),
      makeMem({ id: "o_ident", category: "project", projectId: "MYRAA", text: "Error code ERR_CONNECTION_REFUSED triggers desktop_agent reconnect", tags: ["ERR_CONNECTION_REFUSED"], verificationStatus: "tool_verified" }),
      makeMem({ id: "o_hi", category: "skill", text: "उपयोगकर्ता को पायथन डेटा विज्ञान पसंद है", verificationStatus: "user_confirmed" }),
      makeMem({ id: "o_hl", category: "preference", text: "Hinglish aur concise bullet points pasand hai", verificationStatus: "user_confirmed" }),
      makeMem({ id: "o_p11", category: "project", projectId: "MYRAA", text: "Phase 11 deployment readiness probe fixed Windows port issue", verificationStatus: "tool_verified" }),
      makeMem({ id: "o_qyrox", category: "project", projectId: "QYROX", text: "QYROX analytics pipeline runs on BigQuery and Dataform", verificationStatus: "user_confirmed" }),
      makeMem({ id: "o_dec", category: "decision", projectId: "MYRAA", text: "Memory storage decision uses canonical memories.json plus memory_vectors.json", verificationStatus: "test_verified" }),
      makeMem({ id: "o_long", category: "fact", knowledgeType: "instructions", projectId: "MYRAA", text: "BASE_INSTRUCTIONS stays pinned while OutputDataFirewall sanitizes retrieved context", verificationStatus: "test_verified" }),
      makeMem({ id: "o_short", category: "project", projectId: "MYRAA", text: "Vitest runs integration regression suites", verificationStatus: "tool_verified" }),
      makeMem({ id: "o_ambig_1", category: "project", projectId: "MYRAA", text: "HttpGateway handles REST routes and auth middleware", verificationStatus: "tool_verified" }),
      makeMem({ id: "o_contra_ok", category: "decision", projectId: "MYRAA", text: "LIVE_TOOLS invariant requires 129 unique declarations", verificationStatus: "test_verified", relationships: { contradicts: ["o_contra_bad"] } }),
      makeMem({ id: "o_contra_bad", category: "fact", projectId: "MYRAA", text: "Old draft saying LIVE_TOOLS has 67 declarations", verificationStatus: "contradicted", source: "conversation_extracted", relationships: { contradicts: ["o_contra_ok"] } }),
    ];
    const distractors: EnhancedMemory[] = Array.from({ length: 48 }, (_, i) =>
      makeMem({
        id: `off_dist_${i}`,
        category: i % 2 === 0 ? "fact" : "preference",
        text: `Distractor item #${i} covering classical violin acoustics and botanical taxonomy`,
        importance: i < 10 ? "high" : "low",
        source: "conversation_extracted",
      }),
    );
    const corpus = [...targetDocs, ...distractors];
    await offIndex.rebuildIndex(corpus);

    const benchQueries: Array<{
      text: string;
      projectId?: string;
      matchMode?: "hybrid" | "exact";
      expected: Set<string>;
      unrelated?: boolean;
    }> = [
      { text: '"zero-copy AST parser"', matchMode: "exact", projectId: "MYRAA", expected: new Set(["o_exact"]) },
      { text: "ERR_CONNECTION_REFUSED", projectId: "MYRAA", expected: new Set(["o_ident"]) },
      { text: "पायथन डेटा विज्ञान", expected: new Set(["o_hi"]) },
      { text: "Hinglish concise bullet", expected: new Set(["o_hl"]) },
      { text: "MYRAA Phase 11 deployment Windows port", projectId: "MYRAA", expected: new Set(["o_p11"]) },
      { text: "QYROX BigQuery Dataform", projectId: "QYROX", expected: new Set(["o_qyrox"]) },
      { text: "memories.json memory_vectors.json decision", projectId: "MYRAA", expected: new Set(["o_dec"]) },
      { text: "Which firewall sanitizes retrieved context while keeping BASE_INSTRUCTIONS pinned?", projectId: "MYRAA", expected: new Set(["o_long"]) },
      { text: "Vitest", projectId: "MYRAA", expected: new Set(["o_short"]) },
      { text: "HttpGateway REST", projectId: "MYRAA", expected: new Set(["o_ambig_1"]) },
      { text: "LIVE_TOOLS declarations", projectId: "MYRAA", expected: new Set(["o_contra_ok", "o_contra_bad"]) },
      { text: "subatomic quark gluon plasma", projectId: "MYRAA", expected: new Set(), unrelated: true },
      { text: "medieval European castle architecture", projectId: "MYRAA", expected: new Set(), unrelated: true },
    ];

    const pos = benchQueries.filter((q) => !q.unrelated);
    const unrel = benchQueries.filter((q) => q.unrelated);

    let p3 = 0, r3 = 0, mrr = 0;
    const lats: number[] = [];
    for (const q of pos) {
      const res = await searchMemoriesHybridWithDiagnostics(
        corpus,
        { query: q.text, limit: 3, projectId: q.projectId, matchMode: q.matchMode, syncSidecar: false },
        offIndex,
      );
      lats.push(res.diagnostics.latencyMs);
      const ids = res.results.map((r) => r.id);
      const hits = ids.filter((id) => q.expected.has(id)).length;
      const first = ids.findIndex((id) => q.expected.has(id));
      p3 += hits / 3;
      r3 += hits / q.expected.size;
      mrr += first >= 0 ? 1 / (first + 1) : 0;
    }

    let unrelHits = 0;
    for (const uq of unrel) {
      const res = await searchMemoriesHybridWithDiagnostics(
        corpus,
        { query: uq.text, limit: 3, projectId: uq.projectId, syncSidecar: false },
        offIndex,
      );
      if (res.results.length > 0) unrelHits++;
    }

    // Repeated-query stability
    const run1 = searchMemories(corpus, { query: "ERR_CONNECTION_REFUSED", projectId: "MYRAA" }).map((m) => m.id);
    const run2 = searchMemories(corpus, { query: "ERR_CONNECTION_REFUSED", projectId: "MYRAA" }).map((m) => m.id);
    expect(run1).toEqual(run2);

    const summary = {
      corpusSize: corpus.length,
      precisionAt3: Number((p3 / pos.length).toFixed(4)),
      recallAt3: Number((r3 / pos.length).toFixed(4)),
      mrr: Number((mrr / pos.length).toFixed(4)),
      irrelevantResultRate: Number((unrelHits / unrel.length).toFixed(4)),
      avgLatencyMs: Number((lats.reduce((a, b) => a + b, 0) / lats.length).toFixed(2)),
    };
    console.log("[Phase 13.6 Offline 60-Memory Benchmark]", JSON.stringify(summary));

    expect(summary.recallAt3).toBe(1);
    expect(summary.mrr).toBe(1);
    expect(summary.irrelevantResultRate).toBe(0);
  });

  it("5-6. Metadata filters, Knowledge Graph relationship boost, DLP offline safety, owner/project isolation, and 129 LIVE_TOOLS", async () => {
    const offIndex = makeOfflineVectorIndex(path.join(tmpDir, "sec_off.json"));

    // Secret query MUST stay offline even when live key exists
    const realIndex = new MemoryVectorIndex(
      path.join(tmpDir, "dlp_real.json"),
      new EmbeddingEngine({ outputDimensionality: 256 }),
    );
    const secretQueryEmb = await realIndex.embedQuery("token AIzaSyRealLookingSecret1234567890abcd");
    expect(secretQueryEmb.mode).toBe("deterministic_fallback");

    // Knowledge Graph relationship boost scoped strictly by owner & project
    const projNode = await knowledgeGraphCoordinator.createNode({
      type: "PROJECT",
      canonicalName: "OrbitX",
      ownerId: "user_alice",
      projectId: "OrbitX",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    const techNode = await knowledgeGraphCoordinator.createNode({
      type: "TOOL",
      canonicalName: "RedisCache",
      ownerId: "user_alice",
      projectId: "OrbitX",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    techNode.sourceMemoryIds.push("alice_kg_linked");
    await knowledgeGraphCoordinator.createEdge({
      sourceNodeId: projNode.id,
      relationType: "USES",
      targetNodeId: techNode.id,
      confidence: 0.95,
      ownerId: "user_alice",
      projectId: "OrbitX",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });

    const memories: EnhancedMemory[] = [
      makeMem({
        id: "alice_kg_linked",
        category: "project",
        knowledgeType: "project_knowledge",
        ownerId: "user_alice",
        projectId: "OrbitX",
        text: "Session rate limiter runs in-memory cluster",
      }),
      makeMem({
        id: "bob_orbitx",
        category: "project",
        knowledgeType: "project_knowledge",
        ownerId: "user_bob",
        projectId: "OrbitX",
        text: "Bob RedisCache OrbitX private secret",
      }),
      makeMem({
        id: "alice_expired",
        category: "project",
        ownerId: "user_alice",
        projectId: "OrbitX",
        expiresAt: "2020-01-01T00:00:00.000Z",
        text: "Expired OrbitX RedisCache note",
      }),
    ];

    const retriever = new AdaptiveContextRetriever({
      personaStore: { getPersona: vi.fn().mockResolvedValue({ ...DEFAULT_COMPANION_PERSONA }) } as unknown as CompanionPersonaStore,
      sessionManager: new SessionContextManager(),
      memoryManager: { load: vi.fn().mockResolvedValue(memories) } as unknown as MemoryManager,
      projectResolver: {
        resolveProjectContext: vi.fn().mockResolvedValue({ error: "not_found", reason: "none" }),
        buildContinuityCard: vi.fn().mockReturnValue(""),
      } as unknown as ProjectContinuityResolver,
    });

    const res = await retriever.retrieveAndAssembleContext({
      query: "OrbitX RedisCache",
      ownerId: "user_alice",
      isExternal: true,
      projectName: "OrbitX",
      preloadedMemories: memories,
      vectorIndex: offIndex,
    });

    expect(res.memories.map((m) => m.id)).toEqual(["alice_kg_linked"]);
    expect(res.diagnostics.kgNodeCount).toBeGreaterThanOrEqual(1);
    expect(res.assembledCard).not.toContain("Bob RedisCache");
    expect(res.assembledCard).not.toContain("Expired OrbitX");

    // Metadata category filter
    const metaOnly = searchMemories(memories, {
      knowledgeCategories: ["project_knowledge"],
      ownerId: "user_alice",
      isExternal: true,
    });
    expect(metaOnly.map((m) => m.id)).toEqual(["alice_kg_linked"]);

    // 129 unique LIVE_TOOLS invariant
    const toolDecls = LIVE_TOOLS.flatMap((g: any) => g.functionDeclarations || []);
    expect(new Set(toolDecls.map((t: any) => t.name)).size).toBe(129);
  });
});
