/**
 * External Live Gemini Embedding API Verification (`gemini-embedding-001`)
 *
 * Run explicitly via `npm run test:external`.
 * Kept separate from deterministic local Vitest runs because it requires live
 * Gemini API network access and available embedding quota (`429 RESOURCE_EXHAUSTED`
 * when free-tier daily quota is depleted).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs/promises";
import path from "path";
import os from "os";

import { searchMemoriesHybridWithDiagnostics } from "../../backend/memory/MemorySearch.ts";
import { MemoryVectorIndex } from "../../backend/memory/MemoryVectorIndex.ts";
import { EmbeddingEngine } from "../../backend/knowledge/EmbeddingEngine.ts";
import type { EnhancedMemory } from "../../backend/memory/MemoryTypes.ts";
import { resolveApiKeyWithMetadata } from "../../backend/server_paths.ts";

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

describe("External Live Gemini Embedding API Verification", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "myra_ext_embed_"));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("validates live gemini-embedding-001 neural embeddings and paraphrase accuracy", async () => {
    const keyMeta = resolveApiKeyWithMetadata();
    const liveEngine = new EmbeddingEngine({ outputDimensionality: 256 });
    expect(keyMeta.isValid).toBe(true);
    expect(liveEngine.getMode()).toBe("gemini_online");

    const corpus: EnhancedMemory[] = [
      makeMem({
        id: "m_ast",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "SoraCompiler",
        text: "SoraCompiler uses a zero-copy AST parser backed by Rust LLVM",
        verificationStatus: "test_verified",
      }),
      makeMem({
        id: "m_err",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "MYRAA",
        text: "Live gateway error ERR_CONNECTION_REFUSED occurs when desktop_agent port 8765 is offline",
        tags: ["ERR_CONNECTION_REFUSED", "desktop_agent"],
        verificationStatus: "tool_verified",
      }),
      makeMem({
        id: "m_coffee",
        category: "preference",
        knowledgeType: "preferences",
        text: "सुबह ब्लैक कॉफी पीना पसंद है",
        verificationStatus: "user_confirmed",
      }),
      makeMem({
        id: "m_docker",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "MYRAA",
        text: "MYRAA backend services are packaged in Docker containers for reproducible deployment",
        verificationStatus: "user_confirmed",
      }),
      makeMem({
        id: "m_storage",
        category: "decision",
        knowledgeType: "decisions",
        projectId: "MYRAA",
        text: "Decision: canonical memories live in memories.json while memory_vectors.json is a rebuildable sidecar",
        verificationStatus: "test_verified",
      }),
      makeMem({
        id: "m_p11",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "MYRAA",
        text: "MYRAA Phase 11 deployment issue involved port binding and startup readiness probes",
        verificationStatus: "tool_verified",
      }),
      makeMem({
        id: "m_qyrox",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "QYROX",
        text: "QYROX backend uses PostgreSQL 16 with pgvector indexing",
        verificationStatus: "user_confirmed",
      }),
      makeMem({
        id: "m_vitest",
        category: "project",
        knowledgeType: "instructions",
        projectId: "MYRAA",
        text: "Always run Vitest regression suites and tsc --noEmit before release",
        verificationStatus: "test_verified",
      }),
      makeMem({
        id: "m_live_129",
        category: "decision",
        knowledgeType: "decisions",
        projectId: "MYRAA",
        text: "MYRAA LIVE_TOOLS invariant mandates exactly 129 unique tool declarations",
        verificationStatus: "test_verified",
        relationships: { contradicts: ["m_live_67"] },
      }),
      makeMem({
        id: "m_live_67",
        category: "fact",
        knowledgeType: "facts",
        projectId: "MYRAA",
        text: "Legacy note claiming LIVE_TOOLS had only 67 declarations",
        verificationStatus: "contradicted",
        source: "conversation_extracted",
        relationships: { contradicts: ["m_live_129"] },
      }),
      makeMem({
        id: "m_gateway_ambig",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "MYRAA",
        text: "HttpGateway.ts serves authenticated REST endpoints on localhost with OutputDataFirewall",
        verificationStatus: "tool_verified",
      }),
      makeMem({
        id: "m_model_ambig",
        category: "project",
        knowledgeType: "project_knowledge",
        projectId: "MYRAA",
        text: "EmbeddingEngine uses gemini-embedding-001 at 256 dimensions for semantic retrieval",
        verificationStatus: "test_verified",
      }),
      ...Array.from({ length: 12 }, (_, i) =>
        makeMem({
          id: `live_dist_${i}`,
          category: "fact",
          text: `Unrelated general encyclopedia note #${i} regarding marine biology coral reefs and ocean currents`,
          importance: "low",
          source: "conversation_extracted",
        }),
      ),
    ];

    const liveIndexPath = path.join(tmpDir, "live_vectors.json");
    const liveIndex = new MemoryVectorIndex(liveIndexPath, liveEngine);
    const rebuildStats = await liveIndex.rebuildIndex(corpus);
    expect(rebuildStats.mode).toBe("gemini_online");

    const sampleVec = liveIndex.getEntry("m_coffee")?.embedding ?? [];
    const fallbackVec = liveEngine.generateDeterministicVector("preference सुबह ब्लैक कॉफी पीना पसंद है");
    expect(sampleVec).toHaveLength(256);
    expect(sampleVec).not.toEqual(fallbackVec);

    const positiveRes = await searchMemoriesHybridWithDiagnostics(
      corpus,
      { query: "preferred morning caffeine drink", limit: 3, syncSidecar: false },
      liveIndex,
    );
    expect(positiveRes.diagnostics.usedFallback).toBe(false);
    expect(positiveRes.results.map((r) => r.id)).toContain("m_coffee");
  }, 60_000);
});
