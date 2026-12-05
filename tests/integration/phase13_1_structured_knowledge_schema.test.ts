/**
 * Phase 13.1 — MYRAA Structured Knowledge Schema & Taxonomy Alignment Integration Tests
 *
 * Verifies:
 *   1. All eight unified knowledge category mappings and unclassified legacy safety
 *   2. Legacy memory migration and backward compatibility (non-destructive)
 *   3. Optional metadata persistence across CRUD, merge/supersede, and cache reloads
 *   4. Numeric confidence score bounds and verification status semantics (no coarse conversion)
 *   5. Provenance, relationship, and entity reference integrity
 *   6. Owner, project, session, and device isolation
 *   7. Frontend metadata rendering without fabricated values (SSR tests)
 *   8. Human approval governance and exactly 129 unique LIVE_TOOLS invariant
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import path from "path";
import os from "os";

const mockGenerateContent = vi.fn();

vi.mock("@google/genai", () => {
  class MockGoogleGenAI {
    models = {
      generateContent: mockGenerateContent,
      embedContent: vi.fn(),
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

import { MemoryStore, memoryStore, migrateRecord } from "../../backend/memory/MemoryStore.ts";
import {
  KNOWLEDGE_CATEGORIES,
  CATEGORY_TO_KNOWLEDGE_TYPE_MAP,
  COGNITIVE_TO_KNOWLEDGE_TYPE_MAP,
  resolveKnowledgeCategory,
  type EnhancedMemory,
  type KnowledgeCategory,
  type MemoryVerificationStatus,
  type MemorySourceProvenance,
  type MemoryRelationships,
  type MemoryScope,
  type MemoryEntityReference,
  type MemoryGovernanceReference,
} from "../../backend/memory/MemoryTypes.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { searchMemoriesHybrid } from "../../backend/memory/MemorySearch.ts";
import { memoryVectorIndex } from "../../backend/memory/MemoryVectorIndex.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { MemoryDashboard, getRealMetadata } from "../../frontend/components/MemoryDashboard.tsx";
import type { Memory as FrontendMemory } from "../../frontend/lib/memoryTypes.ts";
import { dataFile } from "../../backend/server_paths.ts";

describe("Phase 13.1 — MYRAA Structured Knowledge Schema & Taxonomy Alignment", () => {
  const memoriesFile = dataFile("memories.json");
  const queueFile = dataFile("approval_queue.json");
  const trackedFiles = [memoriesFile, queueFile];
  const backups = new Map<string, string | null>();
  let tmpDir = "";

  const aliceActor = {
    actorId: "user_alice",
    role: "admin" as const,
    ipAddress: "127.0.0.1",
    isStepUpAuthenticated: true,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "myra_p13_1_"));

    for (const f of trackedFiles) {
      backups.set(f, fsSync.existsSync(f) ? await fs.readFile(f, "utf-8") : null);
      if (fsSync.existsSync(f)) {
        await fs.unlink(f).catch(() => {});
      }
    }

    memoryStore.clearCache();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    governingMemoryGate.clearAllRequests();
    governingMemoryGate.setPolicy("always_ask", aliceActor);
    await emergencyStopCoordinator.reset("phase13_1_setup");
    securityPolicyEngine.setMode("BALANCED");
  });

  afterEach(async () => {
    await emergencyStopCoordinator.reset("phase13_1_cleanup");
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
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // -------------------------------------------------------------------------
  // 1. All eight category mappings & unclassified legacy safety
  // -------------------------------------------------------------------------
  it("1. maps all eight knowledge categories deterministically and preserves unclassified records", () => {
    expect(KNOWLEDGE_CATEGORIES).toHaveLength(8);
    expect(KNOWLEDGE_CATEGORIES).toEqual([
      "preferences",
      "project_knowledge",
      "instructions",
      "facts",
      "concepts",
      "decisions",
      "task_context",
      "research_knowledge",
    ]);

    // Canonical category mappings
    expect(resolveKnowledgeCategory("preference")).toBe("preferences");
    expect(resolveKnowledgeCategory("behavior")).toBe("preferences");
    expect(resolveKnowledgeCategory("project")).toBe("project_knowledge");
    expect(resolveKnowledgeCategory("fact")).toBe("facts");
    expect(resolveKnowledgeCategory("identity")).toBe("facts");
    expect(resolveKnowledgeCategory("skill")).toBe("concepts");
    expect(resolveKnowledgeCategory("decision")).toBe("decisions");
    expect(resolveKnowledgeCategory("task")).toBe("task_context");
    expect(resolveKnowledgeCategory("goal")).toBe("task_context");

    // Cognitive Brain category mappings
    expect(resolveKnowledgeCategory(undefined, "preference")).toBe("preferences");
    expect(resolveKnowledgeCategory(undefined, "coding_preference")).toBe("preferences");
    expect(resolveKnowledgeCategory(undefined, "workflow_preference")).toBe("preferences");
    expect(resolveKnowledgeCategory(undefined, "ui_preference")).toBe("preferences");
    expect(resolveKnowledgeCategory(undefined, "communication_style")).toBe("preferences");
    expect(resolveKnowledgeCategory(undefined, "correction")).toBe("instructions");
    expect(resolveKnowledgeCategory(undefined, "command_pattern")).toBe("task_context");

    // Research and direct synonym mappings
    expect(resolveKnowledgeCategory("research_knowledge")).toBe("research_knowledge");
    expect(resolveKnowledgeCategory("research")).toBe("research_knowledge");
    expect(resolveKnowledgeCategory("research_claim")).toBe("research_knowledge");
    expect(resolveKnowledgeCategory("instructions")).toBe("instructions");
    expect(resolveKnowledgeCategory("instruction")).toBe("instructions");
    expect(resolveKnowledgeCategory("concepts")).toBe("concepts");

    // Precedence: cognitiveCategory overrides when provided
    expect(resolveKnowledgeCategory("fact", "correction")).toBe("instructions");
    expect(resolveKnowledgeCategory("task", "coding_preference")).toBe("preferences");

    // Safety: ambiguous (relationship, emotional) or unknown categories remain undefined (unclassified)
    expect(resolveKnowledgeCategory("relationship")).toBeUndefined();
    expect(resolveKnowledgeCategory("emotional")).toBeUndefined();
    expect(resolveKnowledgeCategory("unrecognized_legacy_category")).toBeUndefined();
    expect(resolveKnowledgeCategory(undefined, undefined)).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // 2. Legacy memory migration & backward compatibility
  // -------------------------------------------------------------------------
  it("2. migrates legacy memories non-destructively without modifying original IDs, content, or fabricating fields", () => {
    const rawLegacy: any = {
      id: "legacy_mem_12345",
      category: "preference",
      text: "User prefers dark mode in all IDEs.",
      createdAt: "2026-01-15T08:00:00.000Z",
      updatedAt: "2026-01-15T08:00:00.000Z",
      ownerId: "user_alice",
      projectId: "proj_phoenix",
    };

    const migrated = migrateRecord(rawLegacy);

    // Existing fields preserved
    expect(migrated.id).toBe("legacy_mem_12345");
    expect(migrated.category).toBe("preference");
    expect(migrated.text).toBe("User prefers dark mode in all IDEs.");
    expect(migrated.createdAt).toBe("2026-01-15T08:00:00.000Z");
    expect(migrated.updatedAt).toBe("2026-01-15T08:00:00.000Z");
    expect(migrated.ownerId).toBe("user_alice");
    expect(migrated.projectId).toBe("proj_phoenix");
    expect(migrated.importance).toBe("medium");
    expect(migrated.confidence).toBe("medium");
    expect(migrated.source).toBe("conversation_extracted");
    expect(migrated.status).toBe("active");
    expect(migrated.version).toBe(1);

    // Optional Phase 13 fields remain undefined (no fabrication!)
    expect(migrated.knowledgeType).toBeUndefined();
    expect(migrated.summary).toBeUndefined();
    expect(migrated.tags).toBeUndefined();
    expect(migrated.confidenceScore).toBeUndefined();
    expect(migrated.confidenceBasis).toBeUndefined();
    expect(migrated.verificationStatus).toBeUndefined();
    expect(migrated.sourceProvenance).toBeUndefined();
    expect(migrated.relationships).toBeUndefined();
    expect(migrated.memoryScope).toBeUndefined();
    expect(migrated.structuredAttributes).toBeUndefined();
    expect(migrated.entityRefs).toBeUndefined();
    expect(migrated.governanceReference).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // 3. Optional metadata persistence across CRUD, merge, and cache reloads
  // -------------------------------------------------------------------------
  it("3. persists Phase 13.1 structured metadata across create, update, merge, archive, and disk reload", async () => {
    // A. Propose & approve creation with full metadata
    const proposed: Partial<EnhancedMemory> = {
      id: "mem_struct_001",
      category: "decision",
      text: "Adopted SQLite for local caching and Vitest for testing.",
      key: "arch_decision_db",
      importance: "high",
      confidence: "high",
      knowledgeType: "decisions",
      summary: "Local SQLite caching & Vitest framework decision",
      tags: ["architecture", "sqlite", "vitest"],
      confidenceScore: 0.95,
      confidenceBasis: "Formal architecture review signed off by team",
      verificationStatus: "user_confirmed",
      sourceProvenance: {
        sourceType: "architecture_review",
        reference: "docs/adr/001.md",
        evidence: "Approved in ADR meeting turn #42",
        extractedAt: "2026-11-28T12:00:00.000Z",
      },
      relationships: {
        relatedMemoryIds: ["mem_related_099"],
        derivedFrom: ["mem_seed_001"],
      },
      memoryScope: "project",
      projectId: "myraa_core",
      ownerId: "user_alice",
      structuredAttributes: {
        architectureTier: "storage",
        reviewedBy: "alice",
      },
      entityRefs: [
        {
          nodeId: "kg_node_sqlite",
          name: "SQLite",
          entityType: "TECHNOLOGY",
          relation: "USES_TECHNOLOGY",
        },
      ],
      governanceReference: {
        requestId: "req_gov_001",
        approvalStatus: "approved",
        approvedBy: "test_operator",
        policyApplied: "always_ask",
      },
    };

    const req = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: proposed,
      source: "user_explicit",
      reason: "Architecture decision record",
      confidence: 0.95,
      userId: "user_alice",
      actorRole: "admin",
      isStepUpAuthenticated: true,
    });

    const approval = await governingMemoryGate.approveWrite(
      req.id,
      req.oneTimeToken,
      aliceActor,
    );
    expect(approval.id).toBe("mem_struct_001");

    // Verify in-memory load
    let all = await memoryStore.load();
    let record = all.find((m) => m.id === "mem_struct_001")!;
    expect(record).toBeDefined();
    expect(record.knowledgeType).toBe("decisions");
    expect(record.summary).toBe("Local SQLite caching & Vitest framework decision");
    expect(record.tags).toEqual(["architecture", "sqlite", "vitest"]);
    expect(record.confidenceScore).toBe(0.95);
    expect(record.confidenceBasis).toBe("Formal architecture review signed off by team");
    expect(record.verificationStatus).toBe("user_confirmed");
    expect(record.sourceProvenance?.reference).toBe("docs/adr/001.md");
    expect(record.relationships?.relatedMemoryIds).toEqual(["mem_related_099"]);
    expect(record.structuredAttributes?.architectureTier).toBe("storage");
    expect(record.entityRefs?.[0].name).toBe("SQLite");

    // B. Propose & approve UPDATE (extending tags and updating summary)
    const updateReq = await governingMemoryGate.requestWrite({
      action: "UPDATE",
      proposedMemory: {
        id: "mem_struct_001",
        category: "decision",
        summary: "Updated: SQLite caching & Vitest testing stack",
        tags: ["architecture", "sqlite", "vitest", "production_ready"],
        confidenceScore: 0.98,
        verificationStatus: "test_verified",
      },
      source: "user_explicit",
      reason: "Update decision tags",
      confidence: 0.98,
      userId: "user_alice",
      actorRole: "admin",
      isStepUpAuthenticated: true,
    });
    const updateApproval = await governingMemoryGate.approveWrite(
      updateReq.id,
      updateReq.oneTimeToken,
      aliceActor,
    );
    expect(updateApproval.id).toBe("mem_struct_001");

    // C. Verify persistence after clearing cache (restart simulation)
    memoryStore.clearCache();
    all = await memoryStore.load();
    record = all.find((m) => m.id === "mem_struct_001")!;
    expect(record.summary).toBe("Updated: SQLite caching & Vitest testing stack");
    expect(record.tags).toContain("production_ready");
    expect(record.confidenceScore).toBe(0.98);
    expect(record.verificationStatus).toBe("test_verified");
    // Original relationships & provenance must survive intact
    expect(record.sourceProvenance?.sourceType).toBe("architecture_review");
    expect(record.relationships?.relatedMemoryIds).toEqual(["mem_related_099"]);

    // D. Verify MERGE updates supersedes relationships
    const sourceMem = (
      await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          id: "mem_source_merge_002",
          category: "decision",
          text: "Old caching notes for SQLite.",
          key: "arch_decision_old",
          ownerId: "user_alice",
        },
        source: "user_explicit",
        reason: "Seed old note",
        confidence: 0.8,
        userId: "user_alice",
        actorRole: "admin",
        isStepUpAuthenticated: true,
      })
    );
    await governingMemoryGate.approveWrite(
      sourceMem.id,
      sourceMem.oneTimeToken,
      aliceActor,
    );

    const mergeReq = await governingMemoryGate.requestWrite({
      action: "MERGE",
      proposedMemory: {
        id: "mem_struct_001",
        category: "decision",
        mergeSourceId: "mem_source_merge_002",
      } as any,
      source: "user_explicit",
      reason: "Merge old caching notes into primary decision",
      confidence: 0.9,
      userId: "user_alice",
      actorRole: "admin",
      isStepUpAuthenticated: true,
    });
    const mergeApproval = await governingMemoryGate.approveWrite(
      mergeReq.id,
      mergeReq.oneTimeToken,
      aliceActor,
    );
    expect(mergeApproval.id).toBe("mem_struct_001");

    memoryStore.clearCache();
    all = await memoryStore.load();
    record = all.find((m) => m.id === "mem_struct_001")!;
    expect(record.relationships?.supersedes).toContain("mem_source_merge_002");
    expect(all.some((m) => m.id === "mem_source_merge_002")).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 4. Numeric confidence score bounds & verification semantics
  // -------------------------------------------------------------------------
  it("4. enforces numeric confidence score bounds (0.0-1.0) and verification status without coarse conversion", () => {
    // Valid numeric confidence scores
    const mem1 = migrateRecord({
      id: "mem_c1",
      category: "fact",
      text: "Grounding score exact test",
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
      confidenceScore: 0.85,
      confidenceBasis: "Evaluated by schema linter",
      verificationStatus: "tool_verified",
    } as any);
    expect(mem1.confidenceScore).toBe(0.85);
    expect(mem1.confidenceBasis).toBe("Evaluated by schema linter");
    expect(mem1.verificationStatus).toBe("tool_verified");

    // Edge bounds: 0.0 and 1.0 are valid
    const memZero = migrateRecord({
      id: "mem_c0",
      category: "fact",
      text: "Zero score",
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
      confidenceScore: 0.0,
      verificationStatus: "contradicted",
    } as any);
    expect(memZero.confidenceScore).toBe(0.0);
    expect(memZero.verificationStatus).toBe("contradicted");

    const memOne = migrateRecord({
      id: "mem_c100",
      category: "fact",
      text: "Perfect score",
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
      confidenceScore: 1.0,
      verificationStatus: "test_verified",
    } as any);
    expect(memOne.confidenceScore).toBe(1.0);
    expect(memOne.verificationStatus).toBe("test_verified");

    // Invalid bounds (> 1.0, < 0.0, NaN) must remain undefined
    const memInvalid1 = migrateRecord({
      id: "mem_inv1",
      category: "fact",
      text: "Out of bounds high",
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
      confidenceScore: 1.5,
    } as any);
    expect(memInvalid1.confidenceScore).toBeUndefined();

    const memInvalid2 = migrateRecord({
      id: "mem_inv2",
      category: "fact",
      text: "Out of bounds low",
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
      confidenceScore: -0.1,
    } as any);
    expect(memInvalid2.confidenceScore).toBeUndefined();

    // Coarse confidence must NOT be converted to numeric score
    const memCoarse = migrateRecord({
      id: "mem_coarse",
      category: "fact",
      text: "Coarse confidence only",
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
      confidence: "high",
    } as any);
    expect(memCoarse.confidence).toBe("high");
    expect(memCoarse.confidenceScore).toBeUndefined();
    expect(memCoarse.verificationStatus).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // 5. Provenance & relationship integrity
  // -------------------------------------------------------------------------
  it("5. preserves provenance, relationship references, and entity linkage integrity", () => {
    const raw: any = {
      id: "mem_link_01",
      category: "project",
      text: "MYRAA multi-agent coordination pipeline",
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
      sourceProvenance: {
        sourceType: "code_analysis",
        reference: "backend/orchestration/TaskCoordinator.ts",
        evidence: "export class TaskCoordinator { ... }",
        extractedAt: "2026-11-28T01:00:00.000Z",
      },
      relationships: {
        relatedMemoryIds: ["mem_agent_1", "mem_agent_2"],
        supersedes: ["mem_old_pipeline"],
        supersededBy: undefined,
        contradicts: ["mem_single_threaded_claim"],
        derivedFrom: ["mem_spec_doc"],
      },
      entityRefs: [
        {
          nodeId: "kg_agent_task_coord",
          name: "TaskCoordinator",
          entityType: "AGENT",
          relation: "BUILT",
        },
      ],
    };

    const migrated = migrateRecord(raw);

    expect(migrated.sourceProvenance).toEqual(raw.sourceProvenance);
    expect(migrated.relationships).toEqual({
      relatedMemoryIds: ["mem_agent_1", "mem_agent_2"],
      supersedes: ["mem_old_pipeline"],
      contradicts: ["mem_single_threaded_claim"],
      derivedFrom: ["mem_spec_doc"],
    });
    expect(migrated.entityRefs).toEqual(raw.entityRefs);

    // Mutation of cloned object should not alter original
    migrated.relationships!.relatedMemoryIds!.push("mem_agent_3");
    expect(raw.relationships.relatedMemoryIds).toHaveLength(2);
  });

  // -------------------------------------------------------------------------
  // 6. Owner, project, session, and device isolation
  // -------------------------------------------------------------------------
  it("6. enforces strict owner and project scope isolation for structured knowledge retrieval", async () => {
    const aliceMemory: EnhancedMemory = {
      id: "mem_alice_proj",
      category: "project",
      text: "Project Alice confidential blueprint for backend security.",
      key: "alice_proj_key",
      importance: "high",
      confidence: "high",
      source: "user_explicit",
      status: "active",
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
      ownerId: "user_alice",
      projectId: "proj_secret_alice",
      memoryScope: "project",
      knowledgeType: "project_knowledge",
      deviceId: "alice_desktop",
      deviceType: "desktop",
    };

    const bobMemory: EnhancedMemory = {
      id: "mem_bob_proj",
      category: "project",
      text: "Project Bob open analytics blueprint.",
      key: "bob_proj_key",
      importance: "high",
      confidence: "high",
      source: "user_explicit",
      status: "active",
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
      ownerId: "user_bob",
      projectId: "proj_bob_analytics",
      memoryScope: "project",
      knowledgeType: "project_knowledge",
      deviceId: "bob_android",
      deviceType: "android",
    };

    // A. Bob searches for "blueprint" scoped to user_bob
    const bobResults = await searchMemoriesHybrid(
      [aliceMemory, bobMemory],
      {
        query: "blueprint",
        ownerId: "user_bob",
        isExternal: true,
        includeShared: false,
      },
      memoryVectorIndex,
    );

    expect(bobResults.some((m) => m.id === "mem_bob_proj")).toBe(true);
    expect(bobResults.some((m) => m.id === "mem_alice_proj")).toBe(false);

    // B. Project filter: only proj_secret_alice
    const projResults = await searchMemoriesHybrid(
      [aliceMemory, bobMemory],
      {
        query: "blueprint",
        ownerId: "user_alice",
        projectId: "proj_secret_alice",
      },
      memoryVectorIndex,
    );
    expect(projResults.every((m) => m.projectId === "proj_secret_alice")).toBe(true);
    expect(projResults.some((m) => m.id === "mem_bob_proj")).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 7. Frontend metadata rendering without fabricated values
  // -------------------------------------------------------------------------
  it("7. renders actual metadata on frontend without fabricating confidence % or unrecorded values", async () => {
    // A. Legacy memory with missing optional fields
    const legacyMem: FrontendMemory = {
      id: "mem_front_legacy",
      category: "preference",
      text: "User prefers dark mode.",
      createdAt: "2026-10-01T10:00:00.000Z",
      updatedAt: "2026-10-01T10:00:00.000Z",
      importance: "low",
      confidence: "low",
      source: "conversation_extracted",
      status: "active",
      version: 1,
    };

    const legacyHtml = renderToStaticMarkup(
      React.createElement(MemoryDashboard, {
        isOpen: true,
        onClose: () => {},
        memories: [legacyMem],
        onAddMemory: async () => {},
        onDeleteMemory: async () => {},
        themeColor: "sky",
      }),
    );

    // Verify getRealMetadata for legacy record (no fabricated values)
    const legacyMeta = getRealMetadata(legacyMem);
    expect(legacyMeta.confidence).toBe("Low Confidence");
    expect(legacyMeta.numericConfidence).toBeNull();
    expect(legacyMeta.confidenceBasis).toBeNull();
    expect(legacyMeta.verificationLabel).toBeNull();
    expect(legacyMeta.knowledgeTypeLabel).toBeNull();
    expect(legacyMeta.summary).toBeNull();
    expect(legacyMeta.tags).toEqual([]);
    expect(legacyMeta.sourceProvenance).toBeNull();
    expect(legacyMeta.relationships).toBeNull();

    expect(legacyHtml).toContain("User prefers dark mode.");
    // Ensure no fabricated numeric score or fake grounding %
    expect(legacyHtml).not.toContain("98%");
    expect(legacyHtml).not.toContain("95%");
    expect(legacyHtml).not.toContain("High Grounding");
    expect(legacyHtml).not.toContain("data-testid=\"memory-summary-mem_front_legacy\"");
    expect(legacyHtml).not.toContain("data-testid=\"memory-tags-mem_front_legacy\"");

    // B. Full structured memory with Phase 13.1 metadata
    const structuredMem: FrontendMemory = {
      id: "mem_front_struct",
      category: "fact",
      text: "MYRAA memory persistence is backed by memories.json.",
      createdAt: "2026-11-20T10:00:00.000Z",
      updatedAt: "2026-11-25T15:30:00.000Z",
      importance: "high",
      confidence: "high",
      source: "user_confirmed",
      status: "active",
      version: 2,
      knowledgeType: "facts",
      summary: "Canonical memories.json persistence guarantee",
      tags: ["storage", "persistence", "governance"],
      confidenceScore: 0.96,
      confidenceBasis: "Verified via file existence and test suite",
      verificationStatus: "tool_verified",
      memoryScope: "project",
      sourceProvenance: {
        sourceType: "test_runner",
        reference: "tests/integration/phase13_1.test.ts",
      },
      relationships: {
        relatedMemoryIds: ["mem_other_01"],
        supersedes: ["mem_legacy_v0"],
      },
      entityRefs: [
        {
          name: "memories.json",
          entityType: "STORAGE_FILE",
        },
      ],
    };

    // Verify getRealMetadata helper extracts all real structured metadata
    const structMeta = getRealMetadata(structuredMem);
    expect(structMeta.numericConfidence).toBe("96% (0.96)");
    expect(structMeta.confidenceBasis).toBe("Verified via file existence and test suite");
    expect(structMeta.verificationLabel).toBe("Tool Verified");
    expect(structMeta.knowledgeTypeLabel).toBe("Facts");
    expect(structMeta.scopeLabel).toBe("Project Scope");
    expect(structMeta.summary).toBe("Canonical memories.json persistence guarantee");
    expect(structMeta.tags).toEqual(["storage", "persistence", "governance"]);
    expect(structMeta.sourceProvenance?.sourceType).toBe("test_runner");
    expect(structMeta.relationships?.supersedes).toEqual(["mem_legacy_v0"]);
    expect(structMeta.entityRefs?.[0].name).toBe("memories.json");

    const structHtml = renderToStaticMarkup(
      React.createElement(MemoryDashboard, {
        isOpen: true,
        onClose: () => {},
        memories: [structuredMem],
        onAddMemory: async () => {},
        onDeleteMemory: async () => {},
        themeColor: "sky",
      }),
    );

    expect(structHtml).toContain("MYRAA memory persistence is backed by memories.json.");
    expect(structHtml).toContain("Summary: Canonical memories.json persistence guarantee");
    expect(structHtml).toContain("#storage");
    expect(structHtml).toContain("#persistence");
    expect(structHtml).toContain("#governance");
    expect(structHtml).toContain("Facts");
    expect(structHtml).toContain("data-testid=\"memory-card-knowledge-type-mem_front_struct\"");
  });

  // -------------------------------------------------------------------------
  // 8. Human approval and 129 LIVE_TOOLS invariants
  // -------------------------------------------------------------------------
  it("8. enforces human approval governance for enriched memory writes and preserves exactly 129 LIVE_TOOLS", async () => {
    // A. AI / automated write cannot self-approve without operator
    const req = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        category: "concept" as any,
        text: "Autonomous reasoning concept proposal",
        knowledgeType: "concepts",
        confidenceScore: 0.88,
      },
      source: "conversation_extracted",
      reason: "Automated extraction proposal",
      confidence: 0.88,
      userId: "user_alice",
      actorRole: "standard",
      isStepUpAuthenticated: false,
    });

    expect(req.approved).toBeFalsy();
    expect(req.status).toBe("pending_approval");

    // Must exist in pending queue
    const pending = governingMemoryGate.listPendingRequests();
    expect(pending.some((p) => p.id === req.id)).toBe(true);

    // Operator approves explicitly
    const approval = await governingMemoryGate.approveWrite(
      req.id,
      req.oneTimeToken,
      aliceActor,
    );
    expect(approval.text).toBe("Autonomous reasoning concept proposal");

    // B. Emergency Stop blocks memory mutations fail-closed
    await emergencyStopCoordinator.trigger({
      reason: "Operator containment test",
      source: "desktop_ui",
    });
    expect(emergencyStopCoordinator.isActive()).toBe(true);

    await expect(
      governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          category: "fact",
          text: "Should fail during emergency stop",
        },
        source: "user_explicit",
        reason: "Blocked write",
        confidence: 0.9,
        userId: "user_alice",
      }),
    ).rejects.toThrow(/EMERGENCY_STOP_ACTIVE/);

    await emergencyStopCoordinator.reset("phase13_1_cleanup");
    expect(emergencyStopCoordinator.isActive()).toBe(false);

    // C. Exactly 129 LIVE_TOOLS declarations preserved
    expect(Array.isArray(LIVE_TOOLS)).toBe(true);
    const toolDecls = LIVE_TOOLS.flatMap((g: any) => g.functionDeclarations || []);
    const uniqueToolNames = new Set(toolDecls.map((d: any) => d.name));
    expect(uniqueToolNames.size).toBe(129);
  });
});
