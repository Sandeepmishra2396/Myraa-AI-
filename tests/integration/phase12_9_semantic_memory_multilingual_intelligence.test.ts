/**
 * Phase 12.9 — Semantic Memory Search & Multilingual Intelligence Tests & Benchmarks
 *
 * Verifies BM-AUD-09 & BM-AUD-12 search remediation:
 *   1. Unicode-safe English, Hindi (Devanagari), and Hinglish tokenization & search
 *   2. Semantic paraphrase matching & hybrid ranking via EmbeddingEngine
 *   3. Rebuildable memory_vectors.json sidecar (canonical IDs + SHA-256 content hashes)
 *   4. Multilingual duplicate & contradiction detection routed through GoverningMemoryGate
 *   5. Owner/project isolation, DLP secret exclusion, and sensitive-category protection
 *   6. Bounded retrieval & latency benchmark (<50ms deterministic offline over 250 records)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import path from "path";
import os from "os";

const mockEmbedContent = vi.fn();

vi.mock("@google/genai", () => {
  class MockGoogleGenAI {
    models = {
      embedContent: mockEmbedContent,
      generateContent: vi.fn(),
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

import {
  searchMemories,
  searchMemoriesHybrid,
  searchMemoriesHybridWithDiagnostics,
  tokenizeUnicodeWords,
} from "../../backend/memory/MemorySearch.ts";
import {
  findSimilar,
  findSimilarSemantic,
  hasNegationPolarityConflict,
  jaccardSimilarity,
} from "../../backend/memory/MemoryDeduplicator.ts";
import { MemoryVectorIndex, memoryVectorIndex } from "../../backend/memory/MemoryVectorIndex.ts";
import { EmbeddingEngine } from "../../backend/knowledge/EmbeddingEngine.ts";
import type { EnhancedMemory, MemoryCategory } from "../../backend/memory/MemoryTypes.ts";
import { memoryStore } from "../../backend/memory/MemoryStore.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { LIVE_TOOLS, invalidateInstructionsCache } from "../../backend/ai/GeminiSessionFactory.ts";
import { dataFile } from "../../backend/server_paths.ts";

function makeMem(overrides: Partial<EnhancedMemory> & { id: string; text: string }): EnhancedMemory {
  const now = new Date().toISOString();
  return {
    category: "fact",
    importance: "medium",
    confidence: "high",
    source: "user_confirmed",
    status: "active",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeNormalizedAxisVec(axis: number, dim = 64, weight = 1.0): number[] {
  const vec = new Array(dim).fill(0);
  vec[axis % dim] = weight;
  vec[(axis + 1) % dim] = 0.2;
  return EmbeddingEngine.l2Normalize(vec);
}

async function seedGovernedMemory(params: {
  category: MemoryCategory;
  text: string;
  ownerId: string;
  key?: string;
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
    reason: "phase12_9_seed",
    confidence: 0.95,
    userId: params.ownerId,
    actorRole: "admin",
    isStepUpAuthenticated: true,
    proposedMemory: {
      category: params.category,
      text: params.text,
      key: params.key,
      importance: params.importance ?? "medium",
      confidence: params.confidence ?? "high",
      ownerId: params.ownerId,
    },
  });
  return governingMemoryGate.approveWrite(req.id, req.oneTimeToken, actor);
}

describe("Phase 12.9 — Semantic Memory Search & Multilingual Intelligence", () => {
  const memoriesFile = dataFile("memories.json");
  const vectorFile = dataFile("memory_vectors.json");
  const queueFile = dataFile("approval_queue.json");
  const queueBakFile = dataFile("approval_queue.json.bak");
  const trackedFiles = [memoriesFile, vectorFile, queueFile, queueBakFile];
  const backups = new Map<string, string | null>();
  let tmpDir = "";

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "myra_p12_9_"));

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
      actorId: "phase12_9_setup",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
    invalidateInstructionsCache();
    await emergencyStopCoordinator.reset("phase12_9_setup");
    securityPolicyEngine.setMode("BALANCED");
  });

  afterEach(async () => {
    await emergencyStopCoordinator.reset("phase12_9_cleanup");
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

  it("1. tokenizes English, Hindi (Devanagari), and Hinglish cleanly without mangling matras and fixes minConfidence ranking", () => {
    const tokens = tokenizeUnicodeWords("मुझे पायथन प्रोग्रामिंग और TypeScript पसंद है! TS use karo.");
    expect(tokens).toContain("पायथन");
    expect(tokens).toContain("प्रोग्रामिंग");
    expect(tokens).toContain("typescript");
    expect(tokens).toContain("पसंद");
    expect(tokens).toContain("ts");

    const memories: EnhancedMemory[] = [
      makeMem({ id: "hi_1", text: "उपयोगकर्ता को पायथन प्रोग्रामिंग पसंद है", category: "skill", confidence: "high" }),
      makeMem({ id: "hinglish_1", text: "Subah black coffee peena pasand hai", category: "preference", confidence: "medium" }),
      makeMem({ id: "en_1", text: "Builds API gateways in TypeScript", category: "project", confidence: "low" }),
    ];

    const hiRes = searchMemories(memories, { query: "पायथन प्रोग्रामिंग" });
    expect(hiRes).toHaveLength(1);
    expect(hiRes[0].id).toBe("hi_1");

    const hinglishRes = searchMemories(memories, { query: "coffee pasand" });
    expect(hinglishRes).toHaveLength(1);
    expect(hinglishRes[0].id).toBe("hinglish_1");

    // BM-AUD-12 verification: minConfidence filters properly via CONFIDENCE_SCORE
    const highConfOnly = searchMemories(memories, { minConfidence: "high" });
    expect(highConfOnly.map((m) => m.id)).toEqual(["hi_1"]);
    const medUp = searchMemories(memories, { minConfidence: "medium" });
    expect(medUp.map((m) => m.id).sort()).toEqual(["hi_1", "hinglish_1"]);
  });

  it("2. retrieves semantic paraphrases via EmbeddingEngine when literal keywords differ and preserves confidence provenance", async () => {
    const origKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "AIzaSyMockEmbeddingKeyForPhase12_9_000001";
    try {
      // Semantic mock vectors: TypeScript/coding cluster on axis 3, Coffee/beverage cluster on axis 12, Unrelated on axis 29
      mockEmbedContent.mockImplementation(async ({ contents }: { contents: string }) => {
        const lower = contents.toLowerCase();
        if (lower.includes("typescript") || lower.includes("coding language") || lower.includes("writes code")) {
          return { embedding: { values: makeNormalizedAxisVec(3, 64) } };
        }
        if (lower.includes("कॉफी") || lower.includes("caffeine") || lower.includes("beverage")) {
          return { embedding: { values: makeNormalizedAxisVec(12, 64) } };
        }
        return { embedding: { values: makeNormalizedAxisVec(29, 64) } };
      });

      const sidecarPath = path.join(tmpDir, "memory_vectors.json");
      const engine = new EmbeddingEngine({ outputDimensionality: 64 });
      const index = new MemoryVectorIndex(sidecarPath, engine);

      const memories: EnhancedMemory[] = [
        makeMem({
          id: "m_ts",
          category: "skill",
          text: "Sandeep writes code primarily in TypeScript",
          confidence: "low",
          source: "conversation_extracted",
        }),
        makeMem({
          id: "m_coffee",
          category: "preference",
          text: "सुबह ब्लैक कॉफी पीना पसंद है",
          confidence: "high",
          source: "user_confirmed",
        }),
        makeMem({
          id: "m_unrelated",
          category: "fact",
          text: "Owns a mechanical keyboard",
          confidence: "high",
        }),
      ];

      // Zero overlapping keywords ("preferred" / "coding language" vs "Sandeep writes code primarily in TypeScript" -> note "coding language" matches axis 3!)
      const diagRes = await searchMemoriesHybridWithDiagnostics(
        memories,
        { query: "preferred coding language", limit: 5, minSemanticSimilarity: 0.6 },
        index,
      );

      expect(diagRes.results.length).toBeGreaterThanOrEqual(1);
      expect(diagRes.results[0].id).toBe("m_ts");
      expect(diagRes.diagnostics.mode).toBe("gemini_online");
      expect(diagRes.matches[0].isInferredMatch).toBe(true);
      // Epistemology invariant: inferred semantic match MUST NOT mutate memory confidence or source
      expect(diagRes.results[0].confidence).toBe("low");
      expect(diagRes.results[0].source).toBe("conversation_extracted");

      // Cross-lingual paraphrase retrieval: English query -> Hindi Devanagari stored memory
      const hiDiag = await searchMemoriesHybridWithDiagnostics(
        memories,
        { query: "favorite morning caffeine beverage", limit: 5, minSemanticSimilarity: 0.6 },
        index,
      );
      expect(hiDiag.results[0].id).toBe("m_coffee");
    } finally {
      if (origKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = origKey;
    }
  });

  it("3. maintains rebuildable memory_vectors.json sidecar, handles corruption, and falls back deterministically offline", async () => {
    const sidecarPath = path.join(tmpDir, "memory_vectors.json");
    const engine = new EmbeddingEngine({ outputDimensionality: 64 });
    // Force true deterministic offline fallback regardless of host Gemini credentials
    vi.spyOn(engine, "getMode").mockReturnValue("deterministic_fallback");
    mockEmbedContent.mockRejectedValue(new Error("Offline network failure"));
    const index = new MemoryVectorIndex(sidecarPath, engine);

    const m1 = makeMem({ id: "vec_1", text: "User likes TypeScript and Node.js", status: "active" });
    const m2 = makeMem({ id: "vec_arch", text: "Old archived item", status: "archived" });
    const m3 = makeMem({
      id: "vec_exp",
      text: "Expired temporary token note",
      status: "active",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const m4 = makeMem({
      id: "vec_reval",
      text: "Unconfirmed contradictory fact",
      status: "needs_revalidation",
    });

    const stats1 = await index.syncWithMemories([m1, m2, m3, m4]);
    expect(stats1.indexedCount).toBe(1); // Only active non-expired m1 indexed
    expect(stats1.skippedInactiveOrExpired).toBe(3);
    expect(stats1.mode).toBe("deterministic_fallback");
    expect(fsSync.existsSync(sidecarPath)).toBe(true);
    const expectedVec = engine.generateDeterministicVector("fact User likes TypeScript and Node.js");
    expect(index.getEntry("vec_1")?.embedding).toEqual(expectedVec);

    // Subsequent sync with identical contentHash skips re-embedding cleanly
    const stats2 = await index.syncWithMemories([m1, m2, m3, m4]);
    expect(stats2.reembeddedCount).toBe(0);

    // Corrupt sidecar on disk & verify clean recovery + full rebuild from canonical records
    await fs.writeFile(sidecarPath, "{corrupted-json", "utf-8");
    index.clearCache();
    await index.load();
    expect(index.size()).toBe(0);

    const rebuildStats = await index.rebuildIndex([m1, m2, m3, m4]);
    expect(rebuildStats.indexedCount).toBe(1);
    expect(index.getEntry("vec_1")?.contentHash).toBe(MemoryVectorIndex.computeContentHash(m1));

    // Offline lexical hybrid search still retrieves Unicode Hindi/English cleanly
    const offlineHits = await searchMemoriesHybrid(
      [m1, m2, m3, m4],
      { query: "TypeScript Node.js", syncSidecar: false },
      index,
    );
    expect(offlineHits.map((m) => m.id)).toEqual(["vec_1"]);
  });

  it("4. detects Devanagari/Hinglish/English duplicates and contradictions and routes uncertain merges/conflicts to GoverningMemoryGate", async () => {
    // Previously both Devanagari strings wiped to "" causing false jaccardSimilarity === 1.0!
    const distinctHindiScore = jaccardSimilarity("मुझे पायथन पसंद है", "कल शाम बारिश होगी");
    expect(distinctHindiScore).toBeLessThan(0.2);

    expect(hasNegationPolarityConflict("User loves classical music", "User dislikes classical music")).toBe(true);
    expect(hasNegationPolarityConflict("मुझे कॉफी पसंद है", "मुझे कॉफी पसंद नहीं है")).toBe(true);

    const existingCoffee = await seedGovernedMemory({
      category: "preference",
      text: "मुझे सुबह कॉफी पीना पसंद है",
      ownerId: "user_alice",
    });
    expect(existingCoffee.id).toBeTruthy();

    // Conflict detection without explicit key across overlapping Hindi tokens
    const conflictCheck = findSimilar([existingCoffee], {
      category: "preference",
      text: "मुझे सुबह कॉफी पीना पसंद नहीं है",
    });
    expect(conflictCheck.match).toBe("conflict");

    // Verify semantic paraphrase duplicate detection with calibrated mock embeddings
    const engine = new EmbeddingEngine({ outputDimensionality: 64 });
    const semIndex = new MemoryVectorIndex(path.join(tmpDir, "dedup_vec.json"), engine);
    const origKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "AIzaSyMockDedupKeyForPhase12_9_000001";
    mockEmbedContent.mockImplementation(async () => ({
      embedding: { values: makeNormalizedAxisVec(7, 64) },
    }));

    try {
      const semMatch = await findSimilarSemantic(
        [
          makeMem({
            id: "orig_editor",
            category: "preference",
            text: "The author uses dark mode in Neovim",
            ownerId: "user_alice",
          }),
        ],
        {
          category: "preference",
          text: "Prefers black theme while coding in Neovim",
          ownerId: "user_alice",
        },
        { embeddingEngine: engine, vectorIndex: semIndex },
      );
      expect(["similar", "exact"]).toContain(semMatch.match);
      expect(semMatch.semanticScore).toBeGreaterThan(0.75);
    } finally {
      if (origKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = origKey;
    }

    // Even if auto_approve_high_confidence is enabled, contradictory updates MUST wait for human approval
    governingMemoryGate.setPolicy("auto_approve_high_confidence", {
      actorId: "user_alice",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });

    const conflictReq = await governingMemoryGate.requestWrite({
      action: "CREATE",
      source: "conversation_extracted",
      reason: "Conflicting preference detected in conversation",
      confidence: 0.95,
      userId: "user_alice",
      actorRole: "standard",
      isStepUpAuthenticated: true,
      proposedMemory: {
        category: "preference",
        text: "मुझे सुबह कॉफी पीना पसंद नहीं है",
        ownerId: "user_alice",
      },
    });

    expect(conflictReq.status).toBe("pending_approval");
    expect(conflictReq.approved).toBeUndefined();
    expect(conflictReq.dedupHint?.match).toBe("conflict");
    expect(conflictReq.dedupHint?.requiresHumanReview).toBe(true);
    expect(conflictReq.dedupHint?.matchedMemoryId).toBe(existingCoffee.id);
  });

  it("5. enforces DLP secret protection, owner/project isolation, sensitive-category gating, and 129 LIVE_TOOLS", async () => {
    const sidecarPath = path.join(tmpDir, "dlp_vectors.json");
    const index = new MemoryVectorIndex(sidecarPath, new EmbeddingEngine({ outputDimensionality: 64 }));
    mockEmbedContent.mockClear();

    const alicePref = makeMem({
      id: "alice_proj_1",
      category: "project",
      text: "Orbit project uses Postgres 16",
      ownerId: "user_alice",
      projectId: "proj_orbit",
    });
    const aliceSensitive = makeMem({
      id: "alice_id_1",
      category: "identity",
      text: "Orbit passport verification note",
      ownerId: "user_alice",
      projectId: "proj_orbit",
    });
    const bobSecretMem = makeMem({
      id: "bob_1",
      category: "project",
      text: "Bob uses API token AIzaSyFakeLeakedSecretKey1234567890",
      ownerId: "user_bob",
      projectId: "proj_orbit",
    });
    const bobClean = makeMem({
      id: "bob_clean",
      category: "project",
      text: "Bob Postgres schema uses UUIDv7",
      ownerId: "user_bob",
      projectId: "proj_other",
    });

    const syncStats = await index.syncWithMemories([alicePref, aliceSensitive, bobSecretMem, bobClean]);
    expect(syncStats.skippedDlp).toBe(1);
    expect(index.getEntry("bob_1")).toBeUndefined();

    // Secret-bearing queries stay offline (never call external Gemini embedContent)
    mockEmbedContent.mockClear();
    const origKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "AIzaSyMockSearchKeyForPhase12_9_000001";
    try {
      await index.embedQuery("my key is AIzaSyRealLookingSecret1234567890123");
      expect(mockEmbedContent).not.toHaveBeenCalled();
    } finally {
      if (origKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = origKey;
    }

    // Owner + external + step-up isolation
    const extNoStep = await searchMemoriesHybrid(
      [alicePref, aliceSensitive, bobClean],
      {
        query: "Orbit Postgres",
        ownerId: "user_alice",
        isExternal: true,
        isStepUpAuthenticated: false,
        projectId: "proj_orbit",
        syncSidecar: false,
      },
      index,
    );
    expect(extNoStep.map((m) => m.id)).toEqual(["alice_proj_1"]);

    // With step-up authenticated, Alice accesses her own identity record too, still never Bob's
    const extStep = await searchMemoriesHybrid(
      [alicePref, aliceSensitive, bobClean],
      {
        query: "Orbit",
        ownerId: "user_alice",
        isExternal: true,
        isStepUpAuthenticated: true,
        projectId: "proj_orbit",
        syncSidecar: false,
      },
      index,
    );
    expect(extStep.map((m) => m.id).sort()).toEqual(["alice_id_1", "alice_proj_1"]);

    // Anonymous external fails closed
    const anon = await searchMemoriesHybrid(
      [alicePref],
      { query: "Orbit", isExternal: true, syncSidecar: false },
      index,
    );
    expect(anon).toHaveLength(0);

    // 129 unique LIVE_TOOLS invariant
    const toolDecls = LIVE_TOOLS.flatMap((g: any) => g.functionDeclarations || []);
    expect(new Set(toolDecls.map((t: any) => t.name)).size).toBe(129);
  });

  it("6. benchmark: maintains bounded results and sub-50ms offline hybrid retrieval across 250 memories", async () => {
    const engine = new EmbeddingEngine({ outputDimensionality: 64 });
    vi.spyOn(engine, "getMode").mockReturnValue("deterministic_fallback");
    mockEmbedContent.mockRejectedValue(new Error("Offline benchmark mode"));

    const corpus: EnhancedMemory[] = Array.from({ length: 250 }, (_, i) =>
      makeMem({
        id: `bench_${i}`,
        category: i % 3 === 0 ? "project" : "fact",
        text:
          i === 173
            ? "मायरा असिस्टेंट हिंदी और TypeScript में काम करता है"
            : `Subsystem note #${i} covers module ${i} latency and build pipeline`,
        importance: i === 173 ? "high" : "low",
      }),
    );

    const benchIndex = new MemoryVectorIndex(
      path.join(tmpDir, "bench_vectors.json"),
      engine,
    );
    const rebuildStats = await benchIndex.rebuildIndex(corpus);
    expect(rebuildStats.indexedCount).toBe(250);

    const diag = await searchMemoriesHybridWithDiagnostics(
      corpus,
      { query: "हिंदी TypeScript मायरा", limit: 10, syncSidecar: false },
      benchIndex,
    );

    expect(diag.results.length).toBeLessThanOrEqual(10);
    expect(diag.results[0].id).toBe("bench_173");
    expect(diag.diagnostics.usedFallback).toBe(true);
    expect(diag.diagnostics.latencyMs).toBeLessThan(50);
    console.log(
      `[Phase 12.9 Benchmark] rebuildMs=${rebuildStats.durationMs} indexed=${rebuildStats.indexedCount} queryMs=${diag.diagnostics.latencyMs} eligible=${diag.diagnostics.eligibleCount} lexical=${diag.diagnostics.lexicalMatches} semantic=${diag.diagnostics.semanticMatches}`,
    );
  });
});
