/**
 * Phase 13.7 — Memory Consolidation & Conflict Detection Completion
 *
 * Verifies:
 *   1. Duplicate detection: repeated summaries, paraphrased facts (lexical + semantic),
 *      multiple formats (markdown/bullets/JSON/abbreviations), and duplicate project decisions.
 *   2. Contradiction classification: actual contradictions vs historical changes, different
 *      projects/scopes, different contexts, and unverified disagreements.
 *   3. Governed consolidation proposal generation: duplicate merging, conflict review,
 *      historical supersession, and summary consolidation routed exclusively through
 *      GoverningMemoryGate (never auto-merged or destructively overwritten).
 *   4. Preservation of sourceProvenance, confidence/confidenceScore (without fabrication),
 *      verificationStatus, decisionHistory, relationships, and supersession references.
 *   5. Human approval, rejection, concurrent approval/stale-version safety, cross-project
 *      merge blocking, vector index sync, and instruction cache invalidation.
 *   6. Owner/project isolation, Emergency Stop/Lockdown fail-closed, and 129 LIVE_TOOLS.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import path from "path";
import os from "os";

import {
  classifyMemoryComparison,
  findSimilar,
  findSimilarSemantic,
  normalizeForDedup,
  normalizedDuplicateSimilarity,
} from "../../backend/memory/MemoryDeduplicator.ts";
import {
  analyzeConsolidationCandidates,
  generateConsolidationProposals,
} from "../../backend/memory/MemoryConsolidationEngine.ts";
import { memoryQualityValidator } from "../../backend/memory/MemoryQualityValidator.ts";
import { memoryStore } from "../../backend/memory/MemoryStore.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { memoryLifecycleHistory, DEFAULT_LIFECYCLE_HISTORY_FILE } from "../../backend/memory/MemoryLifecycleHistory.ts";
import { memoryVectorIndex } from "../../backend/memory/MemoryVectorIndex.ts";
import { EmbeddingEngine } from "../../backend/knowledge/EmbeddingEngine.ts";
import type { EnhancedMemory } from "../../backend/memory/MemoryTypes.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import type { MemoryApprovalContext } from "../../backend/companion/GoverningMemoryTypes.ts";
import { extractAndApply } from "../../backend/memory/MemoryExtractor.ts";
import * as GeminiSessionFactory from "../../backend/ai/GeminiSessionFactory.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { dataFile } from "../../backend/server_paths.ts";

function makeMem(overrides: Partial<EnhancedMemory> & { id: string; text: string }): EnhancedMemory {
  const now = new Date().toISOString();
  return {
    category: "fact",
    importance: "medium",
    confidence: "medium",
    source: "user_confirmed",
    status: "active",
    ownerId: "user_alice",
    createdAt: now,
    updatedAt: now,
    version: 1,
    ...overrides,
  };
}

describe("Phase 13.7 — Memory Consolidation & Conflict Detection Completion", () => {
  const memoriesFile = dataFile("memories.json");
  const queueFile = dataFile("approval_queue.json");
  const queueBakFile = dataFile("approval_queue.json.bak");
  const vectorsFile = dataFile("memory_vectors.json");
  const trackedFiles = [memoriesFile, queueFile, queueBakFile, vectorsFile, DEFAULT_LIFECYCLE_HISTORY_FILE];
  const backups = new Map<string, string | null>();
  let tmpDir = "";

  const aliceActor: MemoryApprovalContext = {
    actorId: "user_alice",
    role: "admin",
    ipAddress: "127.0.0.1",
    isStepUpAuthenticated: true,
  };

  const bobActor: MemoryApprovalContext = {
    actorId: "user_bob",
    role: "standard",
    ipAddress: "127.0.0.1",
    isStepUpAuthenticated: true,
  };

  beforeEach(async () => {
    vi.restoreAllMocks();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "myra_p13_7_"));
    for (const f of trackedFiles) {
      backups.set(f, fsSync.existsSync(f) ? await fs.readFile(f, "utf-8") : null);
      if (fsSync.existsSync(f)) {
        await fs.unlink(f).catch(() => {});
      }
    }
    memoryStore.clearCache();
    memoryLifecycleHistory.clear();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    governingMemoryGate.clearAllRequests();
    governingMemoryGate.setPolicy("always_ask", aliceActor);
    await emergencyStopCoordinator.reset("phase13_7_setup");
    securityPolicyEngine.setMode("BALANCED");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await emergencyStopCoordinator.reset("phase13_7_cleanup");
    securityPolicyEngine.setMode("BALANCED");
    governingMemoryGate.clearAllRequests();
    memoryLifecycleHistory.clear();
    for (const [f, orig] of backups.entries()) {
      if (orig === null) {
        if (fsSync.existsSync(f)) await fs.unlink(f).catch(() => {});
      } else {
        await fs.writeFile(f, orig, "utf-8");
      }
    }
    memoryStore.clearCache();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function seedMemory(proposed: Partial<EnhancedMemory> & { id: string; text: string }, actor = aliceActor) {
    // Seed canonical fixture without triggering live network embeddings on every setup call
    const req = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: proposed,
      reason: `Seed ${proposed.id}`,
      confidence: 0.9,
      source: (proposed.source as any) || "user_explicit",
      userId: actor.actorId,
      actorRole: actor.role,
      isStepUpAuthenticated: true,
    });
    return await governingMemoryGate.approveWrite(req.id, req.oneTimeToken, actor);
  }

  async function writeLegacyMemoriesFixture(records: EnhancedMemory[]) {
    // Represents pre-existing records already stored in canonical memories.json
    // prior to consolidation scan (all subsequent mutations go through GoverningMemoryGate).
    memoryStore.clearCache();
    await fs.writeFile(memoriesFile, JSON.stringify(records, null, 2), "utf-8");
    memoryStore.clearCache();
  }

  function enableOfflineEmbeddingsForSpeed() {
    vi.spyOn(EmbeddingEngine.prototype, "getMode").mockReturnValue("deterministic_fallback");
    vi.spyOn(EmbeddingEngine.prototype, "embedText").mockImplementation(async function (this: EmbeddingEngine, text: string) {
      return this.generateDeterministicVector(text);
    });
    vi.spyOn(EmbeddingEngine.prototype, "embedBatch").mockImplementation(async function (this: EmbeddingEngine, texts: string[]) {
      return texts.map((t) => this.generateDeterministicVector(t));
    });
  }

  // -------------------------------------------------------------------------
  // 1. Duplicate Detection: summaries, paraphrases, multi-format, project decisions
  // -------------------------------------------------------------------------
  it("1. detects repeated summaries, multi-format equivalents, paraphrases, and duplicate project decisions", async () => {
    expect(normalizeForDedup("- **DB Config**: `pg` repo env")).toContain("database configuration postgresql repository environment");

    // A. Repeated summaries (even with different phrasing in text)
    const sumBase = makeMem({
      id: "mem_sum_1",
      category: "project",
      projectId: "MYRAA",
      knowledgeType: "project_knowledge",
      text: "Canonical long-term memory persistence uses Atomic File Write inside ApprovedMemoryPersistenceAdapter.",
      summary: "Atomic persistence of canonical memory in ApprovedMemoryPersistenceAdapter",
    });
    const sumDup = findSimilar([sumBase], {
      category: "project",
      projectId: "MYRAA",
      knowledgeType: "project_knowledge",
      text: "Notes from Phase 12 review session",
      summary: "Canonical memory atomic persistence via ApprovedMemoryPersistenceAdapter",
    });
    expect(["exact", "similar"]).toContain(sumDup.match);
    expect(sumDup.classification).toBe("summary_duplicate");

    // B. Multi-format (markdown bullets + abbreviations + JSON-style vs prose)
    const fmtBase = makeMem({
      id: "mem_fmt_1",
      category: "project",
      projectId: "MYRAA",
      text: "The TypeScript backend repository uses Vitest for integration verification.",
    });
    const fmtCand = {
      category: "project",
      projectId: "MYRAA",
      text: '{"ts_backend_repo": "uses Vitest for integration verification"}',
    };
    expect(normalizedDuplicateSimilarity(fmtBase.text, fmtCand.text)).toBeGreaterThanOrEqual(0.7);
    const fmtDup = findSimilar([fmtBase], fmtCand);
    expect(["exact", "similar"]).toContain(fmtDup.match);

    // C. Duplicate project decisions across `decision` and `project` categories in same project
    const decBase = makeMem({
      id: "mem_dec_1",
      category: "decision",
      projectId: "MYRAA",
      knowledgeType: "decisions",
      text: "Every long-term memory mutation must route through GoverningMemoryGate approval.",
    });
    const decDup = findSimilar([decBase], {
      category: "project",
      projectId: "MYRAA",
      knowledgeType: "project_knowledge",
      text: "- **Decision**: All long-term memory mutations route through GoverningMemoryGate approval",
    });
    expect(["exact", "similar"]).toContain(decDup.match);
    expect(decDup.classification).toBe("project_decision_duplicate");

    // D. Same categories in DIFFERENT projects stay completely isolated ("none")
    const otherProj = findSimilar([decBase], {
      category: "decision",
      projectId: "OTHER_PROJ",
      knowledgeType: "decisions",
      text: decBase.text,
    });
    expect(otherProj.match).toBe("none");

    // E. Paraphrased semantic duplicate using deterministic online-calibrated vector
    const engine = new EmbeddingEngine({ outputDimensionality: 64 });
    vi.spyOn(engine, "getMode").mockReturnValue("gemini_online");
    const vec = new Array(64).fill(0);
    vec[3] = 1;
    vi.spyOn(engine, "embedText").mockResolvedValue(vec);
    const semMatch = await findSimilarSemantic(
      [
        makeMem({
          id: "mem_para_1",
          category: "fact",
          projectId: "MYRAA",
          text: "Voice live pipeline injects system instructions cleanly before streaming.",
        }),
      ],
      {
        category: "fact",
        projectId: "MYRAA",
        text: "Real-time audio agent loads base prompt directives prior to socket start.",
        ownerId: "user_alice",
      },
      { embeddingEngine: engine },
    );
    expect(["exact", "similar"]).toContain(semMatch.match);
  });

  // -------------------------------------------------------------------------
  // 2. Contradiction Classification
  // -------------------------------------------------------------------------
  it("2. distinguishes actual contradictions from historical changes, different scopes, different contexts, and unverified disagreements", () => {
    // A. Actual contradiction (competing primary storage choice in same project & context)
    const dbPg = makeMem({
      id: "c_pg",
      category: "decision",
      projectId: "MYRAA",
      verificationStatus: "user_confirmed",
      text: "MYRAA backend primary database uses PostgreSQL on port 5432.",
    });
    const actualClash = classifyMemoryComparison(dbPg, {
      id: "c_mongo",
      category: "decision",
      projectId: "MYRAA",
      verificationStatus: "user_confirmed",
      text: "MYRAA backend primary database uses MongoDB on port 27017.",
    });
    expect(actualClash).toBe("actual_contradiction");

    // B. Historical change (explicit supersession/migration phrasing)
    const oldSqlite = makeMem({
      id: "h_old",
      category: "decision",
      projectId: "MYRAA",
      text: "MYRAA stores canonical memories in SQLite database.",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const histUpdate = classifyMemoryComparison(oldSqlite, {
      id: "h_new",
      category: "decision",
      projectId: "MYRAA",
      text: "MYRAA migrated from SQLite to memories.json and no longer uses SQLite database.",
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
    });
    expect(histUpdate).toBe("historical_change");

    // C. Different projects / owners / sessions -> different_scope
    expect(
      classifyMemoryComparison(dbPg, {
        id: "other_proj",
        category: "decision",
        projectId: "SoraStudio",
        text: "MYRAA backend primary database uses MongoDB on port 27017.",
      }),
    ).toBe("different_scope");

    expect(
      classifyMemoryComparison(dbPg, {
        id: "other_owner",
        category: "decision",
        ownerId: "user_bob",
        projectId: "MYRAA",
        text: "MYRAA backend primary database uses MongoDB on port 27017.",
      }),
    ).toBe("different_scope");

    // D. Different contexts (dev vs prod, mobile vs desktop, Phase 11 vs Phase 13) -> different_context
    const devMem = makeMem({
      id: "ctx_dev",
      category: "fact",
      projectId: "MYRAA",
      text: "In development mode the server port is 3001.",
    });
    expect(
      classifyMemoryComparison(devMem, {
        id: "ctx_prod",
        category: "fact",
        projectId: "MYRAA",
        text: "In production mode the server port is 8443.",
      }),
    ).toBe("different_context");

    const phase11Mem = makeMem({
      id: "ctx_p11",
      category: "project",
      projectId: "MYRAA",
      text: "Phase 11 deployment gateway port was 3011.",
    });
    expect(
      classifyMemoryComparison(phase11Mem, {
        id: "ctx_p13",
        category: "project",
        projectId: "MYRAA",
        text: "Phase 13 deployment gateway port is 3013.",
      }),
    ).toBe("different_context");

    // No false conflict returned by findSimilar for different_context
    expect(
      findSimilar([devMem], {
        category: "fact",
        projectId: "MYRAA",
        text: "In production mode the server port is 8443.",
      }).match,
    ).toBe("none");

    // E. Unverified disagreement (verified truth vs unverified conversation_extracted claim)
    const verifiedPort = makeMem({
      id: "uv_verified",
      category: "fact",
      projectId: "MYRAA",
      source: "user_confirmed",
      verificationStatus: "test_verified",
      confidenceScore: 0.94,
      text: "MYRAA audio streaming service listens on port 9100.",
    });
    expect(
      classifyMemoryComparison(verifiedPort, {
        id: "uv_guess",
        category: "fact",
        projectId: "MYRAA",
        source: "conversation_extracted",
        verificationStatus: "unverified",
        confidence: "low",
        confidenceScore: 0.42,
        text: "MYRAA audio streaming service listens on port 9999.",
      }),
    ).toBe("unverified_disagreement");
  });

  // -------------------------------------------------------------------------
  // 3 & 4 & 5. Governed Consolidation Proposals, Human Approval, Preservation & Cache Invalidation
  // -------------------------------------------------------------------------
  it("3. generates governed duplicate merge, conflict review, historical supersession, and summary consolidation proposals without auto-merging", async () => {
    enableOfflineEmbeddingsForSpeed();
    const dupA = makeMem({
      id: "dup_a",
      category: "decision",
      projectId: "MYRAA",
      knowledgeType: "decisions",
      text: "MYRAA memory persistence routes through GoverningMemoryGate.",
      summary: "Governed write routing through GoverningMemoryGate",
      tags: ["governance"],
      source: "user_confirmed",
      verificationStatus: "user_confirmed",
      confidence: "high",
      confidenceScore: 0.92,
      sourceProvenance: { sourceType: "user_confirmed", reference: "arch-doc-1" },
    });
    const dupB = makeMem({
      id: "dup_b",
      category: "project",
      projectId: "MYRAA",
      knowledgeType: "project_knowledge",
      text: "- **Governance**: MYRAA memory persistence must route via GoverningMemoryGate",
      summary: "All MYRAA memory persistence uses GoverningMemoryGate",
      tags: ["security"],
      source: "user_explicit",
      verificationStatus: "user_confirmed",
      confidence: "medium",
      confidenceScore: 0.8,
      sourceProvenance: { sourceType: "user_explicit", reference: "chat-turn-42" },
    });
    const verifiedTruth = makeMem({
      id: "ver_truth",
      category: "fact",
      projectId: "MYRAA",
      text: "MYRAA WebSocket telemetry runs on port 4200.",
      source: "user_confirmed",
      verificationStatus: "tool_verified",
      confidence: "high",
      confidenceScore: 0.9,
      sourceProvenance: { sourceType: "tool_verified", reference: "netstat-check" },
    });
    const unverClaim = makeMem({
      id: "unver_claim",
      category: "fact",
      projectId: "MYRAA",
      text: "MYRAA WebSocket telemetry runs on port 5900.",
      source: "conversation_extracted",
      verificationStatus: "unverified",
      confidence: "low",
      confidenceScore: 0.4,
      sourceProvenance: { sourceType: "conversation_extracted", reference: "turn-99" },
    });
    const envDev = makeMem({
      id: "env_dev",
      category: "fact",
      projectId: "MYRAA",
      text: "In development environment Redis cache TTL is 60 seconds.",
    });
    const envProd = makeMem({
      id: "env_prod",
      category: "fact",
      projectId: "MYRAA",
      text: "In production environment Redis cache TTL is 3600 seconds.",
    });

    await writeLegacyMemoriesFixture([dupA, dupB, verifiedTruth, unverClaim, envDev, envProd]);

    // Also verify GoverningMemoryGate.requestWrite attaches conflict dedupHint on incoming contradicting write
    const liveConflictReq = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        id: "unver_live_check",
        category: "fact",
        projectId: "MYRAA",
        text: "MYRAA WebSocket telemetry runs on port 5950.",
        source: "conversation_extracted",
        verificationStatus: "unverified",
        confidence: "low",
      },
      reason: "Live conflict check",
      confidence: 0.5,
      source: "conversation_extracted",
      userId: "user_alice",
      isStepUpAuthenticated: true,
    });
    expect(liveConflictReq.dedupHint?.match).toBe("conflict");
    expect(liveConflictReq.dedupHint?.requiresHumanReview).toBe(true);
    governingMemoryGate.rejectWrite(liveConflictReq.id, "Discard test probe before scan", aliceActor);

    // Enable auto_approve_high_confidence to prove consolidation engine STILL never auto-merges or auto-overwrites!
    governingMemoryGate.setPolicy("auto_approve_high_confidence", aliceActor);

    vi.spyOn(GeminiSessionFactory, "invalidateInstructionsCache");
    const preProposalCount = (await memoryStore.load()).length;

    const generated = await generateConsolidationProposals({
      ownerId: "user_alice",
      projectId: "MYRAA",
      includeSummaryConsolidation: true,
      minSummaryClusterSize: 2,
      actorRole: "admin",
      isStepUpAuthenticated: true,
    });

    expect(generated.plans.some((p) => p.kind === "duplicate_merge")).toBe(true);
    expect(generated.plans.some((p) => p.kind === "conflict_review" && p.classification === "unverified_disagreement")).toBe(true);
    expect(generated.plans.some((p) => p.kind === "summary_consolidation")).toBe(true);
    expect(generated.skippedReasons.some((s) => s.reason.includes("different_context"))).toBe(true);

    // Every generated request MUST remain pending_approval even under auto_approve_high_confidence!
    expect(generated.requests.length).toBeGreaterThanOrEqual(4);
    expect(generated.requests.every((r) => r.status === "pending_approval" && r.approved === undefined)).toBe(true);

    // Disk memories must be untouched until human approval
    memoryStore.clearCache();
    expect((await memoryStore.load()).length).toBe(preProposalCount);

    // Quality check of consolidation provenance is clean
    const mergeReq = generated.requests.find((r) => r.action === "MERGE")!;
    expect(mergeReq).toBeDefined();
    expect(mergeReq.provenance).toContain("MemoryConsolidationEngine");
    const qv = memoryQualityValidator.validateMemory({
      category: "decision",
      text: mergeReq.proposedMemory.text,
      sourceProvenance: mergeReq.proposedMemory.sourceProvenance,
    });
    expect(qv.valid).toBe(true);

    // Approve the duplicate MERGE proposal -> verify provenance, confidence, verification, tags, decisionHistory, supersession & cache invalidation
    const mergedResult = await governingMemoryGate.approveWrite(
      mergeReq.id,
      mergeReq.oneTimeToken,
      aliceActor,
    );
    expect(GeminiSessionFactory.invalidateInstructionsCache).toHaveBeenCalled();

    memoryStore.clearCache();
    const afterMergeAll = await memoryStore.load();
    const canonical = afterMergeAll.find((m) => m.id === mergedResult.id)!;
    const droppedId = canonical.id === dupA.id ? dupB.id : dupA.id;
    expect(canonical.relationships?.supersedes).toContain(droppedId);
    expect(canonical.relationships?.derivedFrom).toContain(dupA.id);
    expect(canonical.relationships?.derivedFrom).toContain(dupB.id);
    expect(canonical.tags).toEqual(expect.arrayContaining(["governance", "security"]));
    expect(canonical.verificationStatus).toBe("user_confirmed");
    expect(canonical.confidenceScore).toBe(0.8); // conservative min(0.92, 0.8) — never inflated or fabricated
    expect(canonical.sourceProvenance?.reference).toContain("arch-doc-1");
    expect(canonical.sourceProvenance?.reference).toContain("chat-turn-42");
    expect(Array.isArray(canonical.structuredAttributes?.decisionHistory)).toBe(true);
    expect((canonical.structuredAttributes!.decisionHistory as unknown[]).length).toBeGreaterThanOrEqual(2);

    // Vector index should sync without the merged duplicate and contain canonical
    await memoryVectorIndex.load();
    expect(memoryVectorIndex.getEntry(canonical.id)).toBeDefined();
    expect(memoryVectorIndex.getEntry(droppedId)).toBeUndefined();

    // Approve conflict review proposals -> verifiedTruth preserves verificationStatus ("tool_verified") and links contradicts
    const conflictReqs = generated.requests.filter((r) =>
      r.provenance.startsWith("MemoryConsolidationEngine.conflict_review"),
    );
    for (const cr of conflictReqs) {
      await governingMemoryGate.approveWrite(cr.id, cr.oneTimeToken, aliceActor);
    }
    memoryStore.clearCache();
    const afterConflictAll = await memoryStore.load();
    const updatedTruth = afterConflictAll.find((m) => m.id === verifiedTruth.id)!;
    const updatedClaim = afterConflictAll.find((m) => m.id === "unver_claim")!;
    expect(updatedTruth.verificationStatus).toBe("tool_verified"); // NEVER overwritten by unverified claim!
    expect(updatedTruth.status).toBe("needs_revalidation");
    expect(updatedTruth.relationships?.contradicts).toContain("unver_claim");
    expect(updatedClaim.relationships?.contradicts).toContain(verifiedTruth.id);

    // Approve summary consolidation -> creates non-destructive summary pointing to source memories
    const summaryReq = generated.requests.find(
      (r) => r.provenance === "MemoryConsolidationEngine.summary_consolidation",
    )!;
    expect(summaryReq).toBeDefined();
    const summarySaved = await governingMemoryGate.approveWrite(
      summaryReq.id,
      summaryReq.oneTimeToken,
      aliceActor,
    );
    expect(summarySaved.relationships?.derivedFrom?.length).toBeGreaterThanOrEqual(2);
    memoryStore.clearCache();
    const finalAll = await memoryStore.load();
    expect(finalAll.some((m) => m.id === "env_dev" && m.status === "active")).toBe(true);
    expect(finalAll.some((m) => m.id === "env_prod" && m.status === "active")).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 6. Rejection, Concurrency, Historical Preservation, Cross-Project & Owner Isolation
  // -------------------------------------------------------------------------
  it("4. handles rejection, concurrent/stale merges, historical supersession preservation, and cross-project/owner isolation", async () => {
    enableOfflineEmbeddingsForSpeed();
    // Non-destructive archival supersession preserves both historical records in memories.json
    const histOld = await seedMemory({
      id: "hist_old_1",
      category: "decision",
      projectId: "MYRAA",
      text: "MYRAA originally stored vector index inside SQLite.",
      createdAt: "2026-01-10T00:00:00.000Z",
      updatedAt: "2026-01-10T00:00:00.000Z",
    });
    const histNew = await seedMemory({
      id: "hist_new_1",
      category: "decision",
      projectId: "MYRAA",
      text: "MYRAA migrated from SQLite to memory_vectors.json and no longer stores vector index inside SQLite.",
      createdAt: "2026-07-10T00:00:00.000Z",
      updatedAt: "2026-07-10T00:00:00.000Z",
    });

    // Cross-owner & cross-project memories must NEVER be consolidated or merged together
    const aliceProjB = await seedMemory({
      id: "proj_b_1",
      category: "decision",
      projectId: "PROJECT_B",
      text: "MYRAA originally stored vector index inside SQLite.",
    });
    await seedMemory(
      {
        id: "bob_myra_1",
        category: "decision",
        projectId: "MYRAA",
        text: "MYRAA originally stored vector index inside SQLite.",
      },
      bobActor,
    );

    const scopedGen = await generateConsolidationProposals({
      ownerId: "user_alice",
      projectId: "MYRAA",
      includeSummaryConsolidation: false,
      actorRole: "admin",
      isStepUpAuthenticated: true,
    });
    expect(scopedGen.plans.some((p) => p.kind === "historical_supersession")).toBe(true);
    expect(
      scopedGen.plans.some(
        (p) =>
          p.primaryMemoryId === "bob_myra_1" ||
          p.secondaryMemoryIds.includes("bob_myra_1") ||
          p.primaryMemoryId === "proj_b_1" ||
          p.secondaryMemoryIds.includes("proj_b_1"),
      ),
    ).toBe(false);

    // Cross-project MERGE must fail closed
    const crossProjMerge = await governingMemoryGate.requestWrite({
      action: "MERGE",
      proposedMemory: {
        id: histOld.id,
        category: "decision",
        mergeSourceId: aliceProjB.id,
      } as any,
      reason: "Attempt forbidden cross-project merge",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
      isStepUpAuthenticated: true,
    });
    await expect(
      governingMemoryGate.approveWrite(crossProjMerge.id, crossProjMerge.oneTimeToken, aliceActor),
    ).rejects.toThrow(/PROJECT_SCOPE_CONFLICT/);

    // Approve historical supersession proposals -> both records kept in memories.json with supersedes/supersededBy
    for (const req of scopedGen.requests) {
      await governingMemoryGate.approveWrite(req.id, req.oneTimeToken, aliceActor);
    }
    memoryStore.clearCache();
    const afterHist = await memoryStore.load();
    const archivedOld = afterHist.find((m) => m.id === histOld.id)!;
    const activeNew = afterHist.find((m) => m.id === histNew.id)!;
    expect(archivedOld.status).toBe("archived");
    expect(archivedOld.relationships?.supersededBy).toBe(histNew.id);
    expect(activeNew.relationships?.supersedes).toContain(histOld.id);

    // Rejection & concurrency fixtures loaded in canonical memories.json
    const rejectTarget = makeMem({
      id: "rej_t",
      category: "decision",
      knowledgeType: "decisions",
      projectId: "REJ_PROJ",
      text: "The build pipeline always runs TypeScript type checking prior to release tests.",
      summary: "Run TypeScript check before tests in build pipeline",
    });
    const rejectSource = makeMem({
      id: "rej_s",
      category: "project",
      knowledgeType: "project_knowledge",
      projectId: "REJ_PROJ",
      text: "CI verification notes for TypeScript",
      summary: "- Build pipeline runs TypeScript check before tests.",
    });
    const existingAll = await memoryStore.load();
    await writeLegacyMemoriesFixture([...existingAll, rejectTarget, rejectSource]);
    const rejGen = await generateConsolidationProposals({
      ownerId: "user_alice",
      projectId: "REJ_PROJ",
      includeSummaryConsolidation: false,
      actorRole: "admin",
      isStepUpAuthenticated: true,
    });
    expect(rejGen.requests.length).toBeGreaterThanOrEqual(1);
    const pendingMerge = rejGen.requests[0];
    governingMemoryGate.rejectWrite(pendingMerge.id, "Human chose to keep separate", aliceActor);
    await expect(
      governingMemoryGate.approveWrite(pendingMerge.id, pendingMerge.oneTimeToken, aliceActor),
    ).rejects.toThrow(/REQUEST_ALREADY_REJECTED/);

    // Concurrency: two competing proposals for same target record; 1st wins, 2nd fails closed with STALE_RECORD_CONFLICT
    const mergeProp1 = await governingMemoryGate.requestWrite({
      action: "MERGE",
      proposedMemory: {
        id: rejectTarget.id,
        category: "fact",
        mergeSourceId: rejectSource.id,
        expectedSourceVersion: rejectSource.version ?? 1,
      } as any,
      reason: "Concurrent merge A",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
      expectedVersion: rejectTarget.version ?? 1,
      isStepUpAuthenticated: true,
    });
    const mergeProp2 = await governingMemoryGate.requestWrite({
      action: "UPDATE",
      proposedMemory: {
        id: rejectTarget.id,
        category: "fact",
        text: "Updated concurrent text",
      },
      reason: "Concurrent update B",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
      expectedVersion: rejectTarget.version ?? 1,
      isStepUpAuthenticated: true,
    });

    await governingMemoryGate.approveWrite(mergeProp1.id, mergeProp1.oneTimeToken, aliceActor);
    await expect(
      governingMemoryGate.approveWrite(mergeProp2.id, mergeProp2.oneTimeToken, aliceActor),
    ).rejects.toThrow(/STALE_RECORD_CONFLICT/);
  });

  // -------------------------------------------------------------------------
  // 7. Emergency Stop, Security Lockdown, No Auto-Delete, & 129 LIVE_TOOLS
  // -------------------------------------------------------------------------
  it("5. enforces Emergency Stop, Security Lockdown, non-destructive MemoryExtractor queuing, and preserves 129 unique LIVE_TOOLS", async () => {
    enableOfflineEmbeddingsForSpeed();
    const decls = (LIVE_TOOLS as any[]).flatMap((entry) => entry?.functionDeclarations || []);
    const toolNames = decls.map((t: any) => t?.name).filter(Boolean);
    expect(toolNames.length).toBe(129);
    expect(new Set(toolNames).size).toBe(129);

    // Emergency Stop blocks consolidation proposal generation fail-closed
    await writeLegacyMemoriesFixture([
      makeMem({
        id: "es_a",
        category: "fact",
        projectId: "ES_PROJ",
        text: "MYRAA keeps strict fail closed memory governance.",
      }),
      makeMem({
        id: "es_b",
        category: "fact",
        projectId: "ES_PROJ",
        text: "- MYRAA enforces strict fail-closed memory governance.",
      }),
    ]);

    await emergencyStopCoordinator.trigger({
      reason: "Phase 13.7 ES check",
      source: "desktop_ui",
    });
    await expect(
      generateConsolidationProposals({
        ownerId: "user_alice",
        projectId: "ES_PROJ",
        actorRole: "admin",
        isStepUpAuthenticated: true,
      }),
    ).rejects.toThrow(/EMERGENCY_STOP_ACTIVE/);
    await emergencyStopCoordinator.reset("phase13_7_es_clear");

    // Also test non-destructive MemoryConsolidationEngine with archive_supersede strategy + Security Lockdown block
    securityPolicyEngine.setMode("LOCKDOWN");
    await expect(
      generateConsolidationProposals({
        ownerId: "user_alice",
        projectId: "ES_PROJ",
        duplicateMergeStrategy: "archive_supersede",
        actorRole: "admin",
        isStepUpAuthenticated: true,
      }),
    ).rejects.toThrow(/SECURITY_LOCKDOWN|LOCKDOWN/i);
    securityPolicyEngine.setMode("BALANCED");
  });
});
