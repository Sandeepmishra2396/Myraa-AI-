/**
 * Phase 13.9 — Knowledge Graph Synchronization & Integrity Closure
 *
 * Verifies:
 *   1. Approved canonical memories.json commits synchronize idempotently to KnowledgeGraphStore;
 *      pending GoverningMemoryGate proposals NEVER create committed KG facts.
 *   2. Lifecycle sync across CREATE, UPDATE, ARCHIVE, SUPERSEDE, needs_revalidation, and DELETE.
 *   3. Dangling edge rejection, cycle rejection across all 7 acyclic relation types, and inverse
 *      relationship resolution without duplicate reverse edges.
 *   4. Startup initialization, corrupt-file recovery, and simulated restart reload consistency.
 *   5. Strict owner, project, device, session, step-up sensitive-category filtering, removal of
 *      unsafe DEFAULT_GRAPH_OWNER fallback for named callers, and edge relevance ranking.
 *   6. Emergency Stop, Security Lockdown, and 129 unique LIVE_TOOLS invariant.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import path from "path";
import os from "os";

import {
  ALLOWED_RELATION_TYPES,
  ACYCLIC_RELATION_TYPES,
  DEFAULT_GRAPH_OWNER,
  KnowledgeGraphCoordinator,
  KnowledgeGraphStore,
  KnowledgeNodeStore,
  KnowledgeEdgeStore,
  KnowledgeEntityResolver,
  KnowledgeRelationshipResolver,
  KnowledgeGraphExtractor,
  KnowledgeGraphQueryEngine,
  KnowledgeGraphTraversalEngine,
  KnowledgeGraphTemporalEngine,
  KnowledgeGraphProvenanceTracker,
  KnowledgeGraphMemoryBridge,
  KnowledgeGraphContextSelector,
  KnowledgeGraphContextBridge,
  KnowledgeGraphResearchBridge,
  KnowledgeGraphCodingBridge,
  KnowledgeGraphAgentBridge,
  KnowledgeGraphConflictResolver,
  knowledgeGraphCoordinator,
  getInverseRelationType,
  isNodeAccessibleInScope,
} from "../../backend/knowledge/index.ts";
import { memoryStore } from "../../backend/memory/MemoryStore.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { memoryLifecycleHistory, DEFAULT_LIFECYCLE_HISTORY_FILE } from "../../backend/memory/MemoryLifecycleHistory.ts";
import { memoryLifecycleEngine } from "../../backend/memory/MemoryLifecycleEngine.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import type { MemoryApprovalContext } from "../../backend/companion/GoverningMemoryTypes.ts";
import { AdaptiveContextRetriever } from "../../backend/companion/AdaptiveContextRetriever.ts";
import { CompanionPersonaStore } from "../../backend/companion/CompanionPersonaStore.ts";
import { DEFAULT_COMPANION_PERSONA } from "../../backend/companion/CompanionPersonaTypes.ts";
import { SessionContextManager } from "../../backend/companion/SessionContextManager.ts";
import { MemoryManager } from "../../backend/memory/MemoryManager.ts";
import { ProjectContinuityResolver } from "../../backend/projects/ProjectContinuityResolver.ts";
import { EmbeddingEngine } from "../../backend/knowledge/EmbeddingEngine.ts";
import { MemoryVectorIndex } from "../../backend/memory/MemoryVectorIndex.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { dataFile } from "../../backend/server_paths.ts";

describe("Phase 13.9 — Knowledge Graph Synchronization & Integrity Closure", () => {
  const memoriesFile = dataFile("memories.json");
  const queueFile = dataFile("approval_queue.json");
  const queueBakFile = dataFile("approval_queue.json.bak");
  const vectorsFile = dataFile("memory_vectors.json");
  const kgFile = dataFile("knowledge_graph.json");
  const trackedFiles = [
    memoriesFile,
    queueFile,
    queueBakFile,
    vectorsFile,
    kgFile,
    DEFAULT_LIFECYCLE_HISTORY_FILE,
  ];
  const backups = new Map<string, string | null>();
  let tmpDir = "";

  const aliceActor: MemoryApprovalContext = {
    actorId: "user_alice",
    role: "admin",
    ipAddress: "127.0.0.1",
    isStepUpAuthenticated: true,
  };

  function offlineEmbeddings() {
    vi.spyOn(EmbeddingEngine.prototype, "getMode").mockReturnValue("deterministic_fallback");
    vi.spyOn(EmbeddingEngine.prototype, "embedText").mockImplementation(async function (this: EmbeddingEngine, t: string) {
      return this.generateDeterministicVector(t);
    });
    vi.spyOn(EmbeddingEngine.prototype, "embedBatch").mockImplementation(async function (this: EmbeddingEngine, arr: string[]) {
      return arr.map((t) => this.generateDeterministicVector(t));
    });
  }

  beforeEach(async () => {
    vi.restoreAllMocks();
    offlineEmbeddings();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "myra_p13_9_"));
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
    await emergencyStopCoordinator.reset("phase13_9_setup");
    securityPolicyEngine.setMode("BALANCED");
    await knowledgeGraphCoordinator.reset();
    await knowledgeGraphCoordinator.initialize();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await emergencyStopCoordinator.reset("phase13_9_cleanup");
    securityPolicyEngine.setMode("BALANCED");
    governingMemoryGate.clearAllRequests();
    memoryLifecycleHistory.clear();
    await knowledgeGraphCoordinator.reset().catch(() => {});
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
  // 1. Canonical Memory Sync: Pending vs Approved & Full Lifecycle
  // -------------------------------------------------------------------------
  it("1. never leaks pending proposals to KG, syncs approved CREATE/UPDATE/ARCHIVE/SUPERSEDE/DELETE, and is idempotent", async () => {
    // 1a. Pending CREATE proposal MUST NOT create KG nodes or edges
    const pendingCreate = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        id: "mem_pending_01",
        category: "decision",
        projectId: "MYRAA",
        text: "Secret unapproved architecture choice",
        entityRefs: [{ name: "DuckDB", entityType: "TECHNOLOGY", relation: "USES" }],
      },
      reason: "Pending decision",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
      isStepUpAuthenticated: true,
    });
    expect(pendingCreate.approved).toBeUndefined();
    expect(knowledgeGraphCoordinator.nodes.getNode("kg_mem_mem_pending_01")).toBeUndefined();
    expect(knowledgeGraphCoordinator.nodes.findByCanonicalName("DuckDB")).toHaveLength(0);

    // 1b. Approve CREATE -> syncs anchor node, PROJECT node, entityRef node, and edges
    await governingMemoryGate.approveWrite(pendingCreate.id, pendingCreate.oneTimeToken, aliceActor);
    const anchor = knowledgeGraphCoordinator.nodes.getNode("kg_mem_mem_pending_01");
    expect(anchor).toBeDefined();
    expect(anchor!.status).toBe("ACTIVE");
    expect(anchor!.ownerId).toBe("user_alice");
    expect(anchor!.projectId).toBe("MYRAA");
    const duckdbNodes = knowledgeGraphCoordinator.nodes.findByCanonicalName("DuckDB");
    expect(duckdbNodes).toHaveLength(1);
    const activeUsesEdges = knowledgeGraphCoordinator.edges.getOutgoingEdges(anchor!.id, "ACTIVE");
    expect(activeUsesEdges.some((e) => e.relationType === "USES" && e.targetNodeId === duckdbNodes[0].id)).toBe(true);
    expect(activeUsesEdges.some((e) => e.relationType === "PART_OF")).toBe(true);

    // 1c. Create second memory superseding first, verify UPDATE/SUPERSEDE/relationship edges
    const newerReq = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        id: "mem_approved_02",
        category: "decision",
        projectId: "MYRAA",
        text: "MYRAA migrated storage decision to canonical memories.json.",
        entityRefs: [{ name: "memories.json", entityType: "TECHNOLOGY", relation: "USES" }],
        relationships: {
          derivedFrom: ["mem_pending_01"],
          relatedMemoryIds: ["mem_pending_01"],
        },
      },
      reason: "Second decision",
      confidence: 0.92,
      source: "user_explicit",
      userId: "user_alice",
      isStepUpAuthenticated: true,
    });
    await governingMemoryGate.approveWrite(newerReq.id, newerReq.oneTimeToken, aliceActor);

    // Supersede first memory via MemoryLifecycleEngine (approve both requests)
    governingMemoryGate.setPolicy("always_ask", aliceActor);
    await memoryLifecycleEngine.supersede("mem_pending_01", "mem_approved_02", {
      actorId: "user_alice",
      reason: "Replaced by newer canonical storage decision",
      isStepUpAuthenticated: true,
    });
    for (const p of governingMemoryGate.listPendingRequests()) {
      const fullReq = governingMemoryGate.getRequest(p.id);
      if (fullReq && fullReq.userId === "user_alice") {
        await governingMemoryGate.approveWrite(fullReq.id, fullReq.oneTimeToken, aliceActor);
      }
    }

    const oldAnchorAfterSup = knowledgeGraphCoordinator.nodes.getNode("kg_mem_mem_pending_01");
    expect(oldAnchorAfterSup?.status).toBe("SUPERSEDED");
    const newAnchorAfterSup = knowledgeGraphCoordinator.nodes.getNode("kg_mem_mem_approved_02");
    expect(newAnchorAfterSup?.status).toBe("ACTIVE");
    const supEdges = knowledgeGraphCoordinator.edges
      .getOutgoingEdges(newAnchorAfterSup!.id, "ACTIVE")
      .filter((e) => e.relationType === "SUPERSEDES");
    expect(supEdges.some((e) => e.targetNodeId === "kg_mem_mem_pending_01")).toBe(true);

    // Idempotent re-sync produces zero duplicate nodes or edges
    const snapBeforeNodes = knowledgeGraphCoordinator.nodes.count;
    const snapBeforeEdges = knowledgeGraphCoordinator.edges.count;
    const allMems = await memoryStore.load();
    await knowledgeGraphCoordinator.syncFromCanonicalMemories(allMems, { fullReconcile: true });
    expect(knowledgeGraphCoordinator.nodes.count).toBe(snapBeforeNodes);
    expect(knowledgeGraphCoordinator.edges.count).toBe(snapBeforeEdges);

    // Archive & Delete transitions
    const updateReq = await governingMemoryGate.requestWrite({
      action: "UPDATE",
      proposedMemory: {
        id: "mem_approved_02",
        category: "decision",
        text: "MYRAA updated storage note with audit proof",
        status: "needs_revalidation",
      },
      reason: "Flag for review",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
      isStepUpAuthenticated: true,
    });
    await governingMemoryGate.approveWrite(updateReq.id, updateReq.oneTimeToken, aliceActor);
    const updatedAnchor = knowledgeGraphCoordinator.nodes.getNode("kg_mem_mem_approved_02")!;
    expect(updatedAnchor.attributes.needsRevalidation).toBe(true);
    expect(updatedAnchor.confidence).toBeLessThanOrEqual(0.45);

    const delReq = await governingMemoryGate.requestWrite({
      action: "DELETE",
      proposedMemory: { id: "mem_approved_02", category: "decision" },
      reason: "Delete temporary test decision",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
      isStepUpAuthenticated: true,
    });
    await governingMemoryGate.approveWrite(delReq.id, delReq.oneTimeToken, aliceActor);
    expect(knowledgeGraphCoordinator.nodes.getNode("kg_mem_mem_approved_02")?.status).toBe("ARCHIVED");
  });

  // -------------------------------------------------------------------------
  // 2. Graph Integrity: Dangling Edges, Acyclic Protection, Vocabulary & Inverse Queries
  // -------------------------------------------------------------------------
  it("2. rejects dangling edges & cycles on acyclic relation types while supporting inverse queries without duplication", async () => {
    // 2a. Verify extended vocabulary (45 original + 5 inverse/decision types = 50)
    expect(ALLOWED_RELATION_TYPES.size).toBe(50);
    expect(getInverseRelationType("SUPERSEDES")).toBe("SUPERSEDED_BY");
    expect(getInverseRelationType("BLOCKED_BY")).toBe("BLOCKS");
    expect(getInverseRelationType("SUPPORTED_BY")).toBe("SUPPORTS");
    expect(getInverseRelationType("CAUSED_BY")).toBe("CAUSES");
    expect(ALLOWED_RELATION_TYPES.has("DECIDED")).toBe(true);

    // 2b. Dangling source/target node rejection
    await expect(
      knowledgeGraphCoordinator.createEdge({
        sourceNodeId: "non_existent_src",
        relationType: "DEPENDS_ON",
        targetNodeId: "non_existent_tgt",
        provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.9 }],
      }),
    ).rejects.toThrow(/MISSING_SOURCE_NODE/);

    const n1 = await knowledgeGraphCoordinator.createNode({
      type: "TASK",
      canonicalName: "Task_A",
      ownerId: "user_alice",
      projectId: "MYRAA",
      provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    const n2 = await knowledgeGraphCoordinator.createNode({
      type: "TASK",
      canonicalName: "Task_B",
      ownerId: "user_alice",
      projectId: "MYRAA",
      provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    const n3 = await knowledgeGraphCoordinator.createNode({
      type: "TASK",
      canonicalName: "Task_C",
      ownerId: "user_alice",
      projectId: "MYRAA",
      provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });

    // Partial dangling target check
    await expect(
      knowledgeGraphCoordinator.createEdge({
        sourceNodeId: n1.id,
        relationType: "DEPENDS_ON",
        targetNodeId: "missing_target_id",
        provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.9 }],
      }),
    ).rejects.toThrow(/MISSING_TARGET_NODE/);

    // 2c. Acyclic validation across all 7 required acyclic relation types
    for (const rel of ["DEPENDS_ON", "PART_OF", "CONTAINS", "SUPERSEDES", "DERIVED_FROM", "BLOCKED_BY", "CAUSED_BY"] as const) {
      expect(ACYCLIC_RELATION_TYPES.has(rel)).toBe(true);
      const a = await knowledgeGraphCoordinator.createNode({
        type: "TASK",
        canonicalName: `CycleA_${rel}`,
        ownerId: "user_alice",
        projectId: "MYRAA",
        provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
      });
      const b = await knowledgeGraphCoordinator.createNode({
        type: "TASK",
        canonicalName: `CycleB_${rel}`,
        ownerId: "user_alice",
        projectId: "MYRAA",
        provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
      });
      const c = await knowledgeGraphCoordinator.createNode({
        type: "TASK",
        canonicalName: `CycleC_${rel}`,
        ownerId: "user_alice",
        projectId: "MYRAA",
        provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
      });
      await knowledgeGraphCoordinator.createEdge({
        sourceNodeId: a.id,
        relationType: rel,
        targetNodeId: b.id,
        ownerId: "user_alice",
        projectId: "MYRAA",
        provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
      });
      await knowledgeGraphCoordinator.createEdge({
        sourceNodeId: b.id,
        relationType: rel,
        targetNodeId: c.id,
        ownerId: "user_alice",
        projectId: "MYRAA",
        provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
      });
      // 3-hop cycle c -> a must be rejected!
      await expect(
        knowledgeGraphCoordinator.createEdge({
          sourceNodeId: c.id,
          relationType: rel,
          targetNodeId: a.id,
          ownerId: "user_alice",
          projectId: "MYRAA",
          provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
        }),
      ).rejects.toThrow(/CYCLE_DETECTED/);
    }

    // Create BLOCKED_BY and SUPERSEDES links on n1/n2/n3 to test inverse queries without duplication
    await knowledgeGraphCoordinator.createEdge({
      sourceNodeId: n1.id,
      relationType: "BLOCKED_BY",
      targetNodeId: n2.id,
      ownerId: "user_alice",
      projectId: "MYRAA",
      provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    await knowledgeGraphCoordinator.createEdge({
      sourceNodeId: n1.id,
      relationType: "SUPERSEDES",
      targetNodeId: n3.id,
      ownerId: "user_alice",
      projectId: "MYRAA",
      provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    // Cross-inverse cycle check: n1 PART_OF n2 conflicts with n1 CONTAINS n2
    await knowledgeGraphCoordinator.createEdge({
      sourceNodeId: n1.id,
      relationType: "PART_OF",
      targetNodeId: n2.id,
      ownerId: "user_alice",
      projectId: "MYRAA",
      provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    await expect(
      knowledgeGraphCoordinator.createEdge({
        sourceNodeId: n1.id,
        relationType: "CONTAINS",
        targetNodeId: n2.id,
        ownerId: "user_alice",
        projectId: "MYRAA",
        provenance: [{ source: "test", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
      }),
    ).rejects.toThrow(/CYCLE_DETECTED/);

    // 2d. Inverse queries resolve without duplicating reverse edges on disk
    const edgeCountBeforeQuery = knowledgeGraphCoordinator.edges.count;
    const inverseBlocked = knowledgeGraphCoordinator.edges.findEdgesByRelationOrInverse(n2.id, "BLOCKS", "ACTIVE");
    expect(inverseBlocked.some((hit) => hit.matchedViaInverse && hit.connectedNodeId === n1.id)).toBe(true);

    const invQueryRes = knowledgeGraphCoordinator.query({
      relationTypes: ["SUPERSEDED_BY"],
      scope: { ownerId: "user_alice", projectId: "MYRAA" },
    });
    expect(invQueryRes.edges.some((e) => e.relationType === "SUPERSEDES")).toBe(true);
    expect(knowledgeGraphCoordinator.edges.count).toBe(edgeCountBeforeQuery);
  });

  // -------------------------------------------------------------------------
  // 3. Startup Loading, Corrupt-File Recovery, and Restart Consistency
  // -------------------------------------------------------------------------
  it("3. survives simulated restart cleanly and recovers safely from corrupt persistence files", async () => {
    const req = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        id: "mem_restart_01",
        category: "project",
        projectId: "MYRAA",
        text: "MYRAA persists knowledge graph state atomically on commit.",
        entityRefs: [{ name: "KnowledgeGraphStore", entityType: "TOOL", relation: "USES" }],
      },
      reason: "Restart persistence check",
      confidence: 0.95,
      source: "user_explicit",
      userId: "user_alice",
      isStepUpAuthenticated: true,
    });
    await governingMemoryGate.approveWrite(req.id, req.oneTimeToken, aliceActor);
    expect(fsSync.existsSync(kgFile)).toBe(true);

    // Simulate cold restart with fresh stores reading the same knowledge_graph.json
    const freshNodes = new KnowledgeNodeStore();
    const freshEdges = new KnowledgeEdgeStore();
    const freshStore = new KnowledgeGraphStore(kgFile, freshNodes, freshEdges);
    const freshRel = new KnowledgeRelationshipResolver(freshEdges, freshNodes);
    const freshEntity = new KnowledgeEntityResolver(freshNodes);
    const freshCoord = new KnowledgeGraphCoordinator(
      freshStore,
      freshEntity,
      freshRel,
      new KnowledgeGraphExtractor(freshNodes, freshRel, freshEntity),
      new KnowledgeGraphQueryEngine(freshNodes, freshEdges, freshEntity, new KnowledgeGraphTemporalEngine(), new KnowledgeGraphProvenanceTracker()),
      new KnowledgeGraphTraversalEngine(freshNodes, freshEdges),
      new KnowledgeGraphProvenanceTracker(),
      new KnowledgeGraphMemoryBridge(undefined, undefined, freshNodes, freshEdges, freshRel),
      new KnowledgeGraphContextBridge(new KnowledgeGraphContextSelector(freshNodes, freshEdges, freshEntity, new KnowledgeGraphTraversalEngine(freshNodes, freshEdges)), freshNodes, freshEdges),
      new KnowledgeGraphResearchBridge(freshNodes, freshRel),
      new KnowledgeGraphCodingBridge(freshNodes, freshRel),
      new KnowledgeGraphAgentBridge(freshNodes, freshEdges, new KnowledgeGraphQueryEngine(freshNodes, freshEdges, freshEntity, new KnowledgeGraphTemporalEngine(), new KnowledgeGraphProvenanceTracker()), new KnowledgeGraphProvenanceTracker()),
      new KnowledgeGraphConflictResolver(freshEdges),
    );
    expect(freshCoord.isInitialized()).toBe(false);
    const loaded = await freshCoord.initialize();
    expect(loaded.nodeCount).toBeGreaterThanOrEqual(2);
    expect(freshCoord.isInitialized()).toBe(true);
    expect(freshNodes.getNode("kg_mem_mem_restart_01")?.canonicalName).toContain("persists knowledge graph state");

    // Corrupt persistence file must recover cleanly without throwing
    const corruptPath = path.join(tmpDir, "corrupt_kg.json");
    await fs.writeFile(corruptPath, "{broken_json:::", "utf-8");
    const recNodes = new KnowledgeNodeStore();
    const recEdges = new KnowledgeEdgeStore();
    const recCoord = new KnowledgeGraphCoordinator(
      new KnowledgeGraphStore(corruptPath, recNodes, recEdges),
      new KnowledgeEntityResolver(recNodes),
      new KnowledgeRelationshipResolver(recEdges, recNodes),
    );
    const recLoaded = await recCoord.initialize();
    expect(recLoaded).toEqual({ nodeCount: 0, edgeCount: 0 });
    expect(recCoord.isInitialized()).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 4. Permissions, Sensitive-Category Step-Up, DEFAULT_GRAPH_OWNER & Relevance Ranking
  // -------------------------------------------------------------------------
  it("4. enforces owner/project/device/session/step-up isolation, blocks DEFAULT_GRAPH_OWNER fallback for named callers, and ranks KG edges by relevance", async () => {
    // Seed unscoped DEFAULT_GRAPH_OWNER node -> named caller user_alice MUST NOT see it
    await knowledgeGraphCoordinator.createNode({
      type: "PROJECT",
      canonicalName: "GlobalDefaultProject",
      ownerId: DEFAULT_GRAPH_OWNER,
      provenance: [{ source: "sys", sourceType: "SYSTEM_DEFAULT", timestamp: Date.now(), confidence: 0.9 }],
    });
    const defaultNode = knowledgeGraphCoordinator.nodes.findByCanonicalName("GlobalDefaultProject")[0];
    expect(
      isNodeAccessibleInScope(defaultNode, { ownerId: "user_alice", includeUnscopedDefault: true }),
    ).toBe(false);
    expect(
      isNodeAccessibleInScope(defaultNode, { ownerId: DEFAULT_GRAPH_OWNER }),
    ).toBe(true);

    // Seed device-scoped, session-scoped, and sensitive-category memories & sync to KG
    const devMem = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        id: "mem_dev_01",
        category: "fact",
        projectId: "MYRAA",
        memoryScope: "device",
        deviceId: "device_desktop_1",
        text: "MYRAA desktop microphone device uses sample rate 16000Hz",
        entityRefs: [{ name: "AudioSampleRate", entityType: "TOPIC", relation: "USES" }],
      },
      reason: "Device memory",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
      isStepUpAuthenticated: true,
    });
    await governingMemoryGate.approveWrite(devMem.id, devMem.oneTimeToken, aliceActor);

    const sessMem = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        id: "mem_sess_01",
        category: "task",
        projectId: "MYRAA",
        memoryScope: "session",
        text: "Debug WebSocket handshake in session alpha",
        structuredAttributes: { sessionId: "sess_alpha" },
        entityRefs: [{ name: "WebSocketHandshake", entityType: "TOPIC", relation: "INVOLVES" }],
      },
      reason: "Session memory",
      confidence: 0.9,
      source: "user_explicit",
      userId: "user_alice",
      isStepUpAuthenticated: true,
    });
    await governingMemoryGate.approveWrite(sessMem.id, sessMem.oneTimeToken, aliceActor);

    const sensitiveMem = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        id: "mem_sens_01",
        category: "identity",
        projectId: "MYRAA",
        text: "User primary verified legal city is Bengaluru",
        entityRefs: [{ name: "Bengaluru", entityType: "TOPIC", relation: "RELATED_TO" }],
      },
      reason: "Sensitive identity",
      confidence: 0.95,
      source: "user_explicit",
      userId: "user_alice",
      isStepUpAuthenticated: true,
    });
    await governingMemoryGate.approveWrite(sensitiveMem.id, sensitiveMem.oneTimeToken, aliceActor);

    // Verify AdaptiveContextRetriever strips cross-device, cross-session, unstepped sensitive, and default KG info
    const retriever = new AdaptiveContextRetriever({
      personaStore: { getPersona: () => DEFAULT_COMPANION_PERSONA } as unknown as CompanionPersonaStore,
      sessionManager: new SessionContextManager(),
      memoryManager: new MemoryManager(memoryStore),
      projectResolver: { resolveForTurn: async () => ({ status: "none", confidence: "unknown", signals: [], projectId: "", projectName: "", summary: "", recentDecisions: [], activeTasks: [], knownIssues: [] }) } as unknown as ProjectContinuityResolver,
    });

    const restrictedCtx = await retriever.retrieveAndAssembleContext({
      query: "MYRAA desktop microphone session WebSocket Bengaluru GlobalDefaultProject",
      ownerId: "user_alice",
      projectName: "MYRAA",
      deviceId: "device_android_2",
      sessionId: "sess_beta",
      isStepUpAuthenticated: false,
      contextCharBudget: 2000,
    });
    const restrictedSummary = restrictedCtx.knowledgeGraph?.graphContextSummary || "";
    expect(restrictedSummary).not.toContain("GlobalDefaultProject");
    expect(restrictedSummary).not.toContain("AudioSampleRate");
    expect(restrictedSummary).not.toContain("WebSocketHandshake");
    expect(restrictedSummary).not.toContain("Bengaluru");

    const authorizedCtx = await retriever.retrieveAndAssembleContext({
      query: "MYRAA desktop microphone session WebSocket Bengaluru",
      ownerId: "user_alice",
      projectName: "MYRAA",
      deviceId: "device_desktop_1",
      sessionId: "sess_alpha",
      isStepUpAuthenticated: true,
      contextCharBudget: 2000,
    });
    const authorizedSummary = authorizedCtx.knowledgeGraph?.graphContextSummary || "";
    expect(authorizedSummary).toContain("AudioSampleRate");
    expect(authorizedSummary).toContain("WebSocketHandshake");
    expect(authorizedSummary).toContain("Bengaluru");

    // Relevance ranking inside KnowledgeGraphContextSelector:
    // High-confidence, recent, query-matching VERIFIED edge outranks stale low-confidence INFERRED edge
    const proj = await knowledgeGraphCoordinator.createNode({
      type: "PROJECT",
      canonicalName: "RankEngine",
      ownerId: "user_bob",
      projectId: "RankEngine",
      provenance: [{ source: "chat", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 }],
    });
    const lowRel = await knowledgeGraphCoordinator.createNode({
      type: "TOOL",
      canonicalName: "OldUnusedTool",
      ownerId: "user_bob",
      projectId: "RankEngine",
      provenance: [{ source: "guess", sourceType: "INFERENCE", timestamp: Date.now(), confidence: 0.35 }],
    });
    const highRel = await knowledgeGraphCoordinator.createNode({
      type: "TOOL",
      canonicalName: "PostgresVectorIndex",
      ownerId: "user_bob",
      projectId: "RankEngine",
      provenance: [{ source: "chat", sourceType: "VERIFIER_CONFIRMATION", timestamp: Date.now(), confidence: 0.98 }],
    });

    const eLow = await knowledgeGraphCoordinator.createEdge({
      sourceNodeId: proj.id,
      relationType: "USES_TOOL",
      targetNodeId: lowRel.id,
      confidence: 0.35,
      importance: 1,
      ownerId: "user_bob",
      projectId: "RankEngine",
      provenance: [{ source: "guess", sourceType: "INFERENCE", timestamp: Date.now(), confidence: 0.35 }],
    });
    // Backdate eLow updatedAt safely via store to test recency ranking
    knowledgeGraphCoordinator.edges.updateEdge(eLow.id, { updatedAt: Date.now() - 180 * 86400_000 });
    await knowledgeGraphCoordinator.createEdge({
      sourceNodeId: proj.id,
      relationType: "USES_TOOL",
      targetNodeId: highRel.id,
      confidence: 0.98,
      importance: 5,
      ownerId: "user_bob",
      projectId: "RankEngine",
      provenance: [{ source: "test", sourceType: "VERIFIER_CONFIRMATION", timestamp: Date.now(), confidence: 0.98 }],
    });

    const ranked = new KnowledgeGraphContextSelector(
      knowledgeGraphCoordinator.nodes,
      knowledgeGraphCoordinator.edges,
      knowledgeGraphCoordinator.entityResolver,
      knowledgeGraphCoordinator.traversalEngine,
    ).selectRelevantSubgraph({
      queryText: "PostgresVectorIndex in RankEngine",
      activeProject: "RankEngine",
      maxChars: 165, // Tight budget fits header + top-ranked edge only
      scope: { ownerId: "user_bob", projectId: "RankEngine" },
    });
    expect(ranked.contextString).toContain("PostgresVectorIndex");
    expect(ranked.contextString).not.toContain("OldUnusedTool");
  });

  // -------------------------------------------------------------------------
  // 5. Security Invariants: Emergency Stop, Lockdown & 129 LIVE_TOOLS
  // -------------------------------------------------------------------------
  it("5. enforces Emergency Stop and Security Lockdown on canonical sync and preserves 129 unique LIVE_TOOLS", async () => {
    const decls = (LIVE_TOOLS as any[]).flatMap((entry) => entry?.functionDeclarations || []);
    const names = decls.map((d: any) => d?.name).filter(Boolean);
    expect(names.length).toBe(129);
    expect(new Set(names).size).toBe(129);

    await emergencyStopCoordinator.trigger({
      reason: "Phase 13.9 ES check",
      source: "desktop_ui",
    });
    await expect(
      knowledgeGraphCoordinator.syncFromCanonicalMemories([], { fullReconcile: true }),
    ).rejects.toThrow(/EmergencyStop/);
    await emergencyStopCoordinator.reset("phase13_9_es_clear");

    securityPolicyEngine.setMode("LOCKDOWN");
    await expect(
      knowledgeGraphCoordinator.syncFromCanonicalMemories([], { fullReconcile: true }),
    ).rejects.toThrow(/SecurityLockdown/);
    securityPolicyEngine.setMode("BALANCED");
  });
});
