/**
 * MYRAA — Phase 15.5: Research Knowledge Graph & Freshness Integration Tests
 *
 * Verifies:
 *   1. Approved `research_knowledge` memories sync cleanly via `ApprovedMemoryPersistenceAdapter` ->
 *      `KnowledgeGraphCoordinator` -> `KnowledgeGraphMemoryBridge` (`RESEARCH_CLAIM`, `SOURCE`,
 *      `SUPPORTED_BY`, `CONTRADICTS`) and leave zero KG artifacts prior to human approval.
 *   2. KnowledgeGraph disk persistence and restart recovery preserves `RESEARCH_CLAIM`, `SOURCE`,
 *      `SUPPORTED_BY`, and `CONTRADICTS` across fresh `KnowledgeGraphStore` + `KnowledgeGraphCoordinator` reloads.
 *   3. Ungoverned direct KG writes (`KnowledgeGraphResearchBridge.ingestResearchClaim` &
 *      `ingestComparisonReport`) are strictly blocked (`UNGOVERNED_KG_WRITE_FORBIDDEN`),
 *      while `proposeResearchClaim` redirects safely into `GoverningMemoryGate` (`pending_approval`).
 *      `ProposalIntegrationGate.integrateProposal()` enforces Emergency Stop, Lockdown, AI actor rejection,
 *      and DLP redaction.
 *   4. `KnowledgeManager.checkFreshness()` + `MemoryFreshnessEngine` detect 30+ day stale research
 *      (`research_knowledge`, while keeping standard `fact` at 365 days) and contradicted claims.
 *   5. `TaskScheduler` `"research_freshness_monitor"` executes read-only re-verification sweeps, queues
 *      governed `UPDATE` / `MARK_CONTRADICTED` proposals through `GoverningMemoryGate` with ZERO
 *      silent overwrites prior to explicit human `approveWrite()`, and avoids duplicate pending proposals.
 *   6. `AdaptiveContextRetriever` retrieves approved `research_knowledge` with freshness annotations,
 *      contradiction flags, and citation URLs while strictly enforcing project & owner isolation.
 *   7. Strict invariant: Exactly 129 unique `LIVE_TOOLS` preserved.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

import {
  researchMemoryBridge,
  advancedResearchCoordinator,
  type ResearchClaim,
} from "../../backend/research/index.ts";
import type { ResearchSource } from "../../backend/research/AdvancedResearchTypes.ts";
import { ProposalIntegrationGate } from "../../backend/research/browser/ProposalIntegrationGate.ts";
import { knowledgeProposalPipeline } from "../../backend/research/browser/KnowledgeProposalPipeline.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { memoryLifecycleHistory } from "../../backend/memory/MemoryLifecycleHistory.ts";
import * as MemoryPersistenceContext from "../../backend/memory/MemoryPersistenceContext.ts";
import { MemoryStore, memoryStore, migrateRecord } from "../../backend/memory/MemoryStore.ts";
import { memoryManager } from "../../backend/memory/MemoryManager.ts";
import {
  MemoryFreshnessEngine,
  memoryFreshnessEngine,
  RESEARCH_KNOWLEDGE_STALE_DAYS,
} from "../../backend/memory/MemoryFreshnessEngine.ts";
import {
  KnowledgeGraphCoordinator,
  KnowledgeGraphStore,
  KnowledgeNodeStore,
  KnowledgeEdgeStore,
  KnowledgeEntityResolver,
  KnowledgeRelationshipResolver,
  KnowledgeGraphExtractor,
  KnowledgeGraphQueryEngine,
  KnowledgeGraphTraversalEngine,
  KnowledgeGraphProvenanceTracker,
  KnowledgeGraphMemoryBridge,
  KnowledgeGraphContextBridge,
  KnowledgeGraphContextSelector,
  KnowledgeGraphResearchBridge,
  KnowledgeGraphCodingBridge,
  KnowledgeGraphAgentBridge,
  KnowledgeGraphConflictResolver,
  KnowledgeGraphTemporalEngine,
  knowledgeGraphCoordinator,
  knowledgeNodeStore,
  knowledgeEdgeStore,
  knowledgeGraphStore,
  knowledgeGraphResearchBridge,
  KnowledgeManager,
} from "../../backend/knowledge/index.ts";
import { VectorStore } from "../../backend/knowledge/VectorStore.ts";
import { EmbeddingEngine } from "../../backend/knowledge/EmbeddingEngine.ts";
import { isNodeAccessibleInScope } from "../../backend/knowledge/KnowledgeGraphTypes.ts";
import { taskScheduler } from "../../backend/companion/TaskScheduler.ts";
import { companionStore } from "../../backend/companion/CompanionStore.ts";
import { AdaptiveContextRetriever } from "../../backend/companion/AdaptiveContextRetriever.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import type { EnhancedMemory } from "../../backend/memory/MemoryTypes.ts";
import * as permissionManager from "../../backend/security/PermissionManager.ts";

class IsolatedMemoryStore extends MemoryStore {
  private _data: EnhancedMemory[] = [];
  setData(d: EnhancedMemory[]): void {
    this._data = d.map((x) => migrateRecord(JSON.parse(JSON.stringify(x))));
  }
  getData(): EnhancedMemory[] {
    return this._data.map((x) => migrateRecord(JSON.parse(JSON.stringify(x))));
  }
  override clearCache(): void {
    // no-op
  }
  override async load(): Promise<EnhancedMemory[]> {
    return this._data.map((x) => migrateRecord(JSON.parse(JSON.stringify(x))));
  }
  override async save(memories: EnhancedMemory[]): Promise<void> {
    MemoryPersistenceContext.assertActivePersistenceSession();
    this._data = memories.map((x) => migrateRecord(JSON.parse(JSON.stringify(x))));
  }
}

function makeActor(identityId: string, role: "admin" | "standard" = "admin") {
  return {
    actorId: identityId,
    role,
    ipAddress: "127.0.0.1",
    sessionId: "sess_phase15_5",
    isStepUpAuthenticated: true,
  };
}

function makeSource(url = "https://react.dev/reference/react/useActionState"): ResearchSource {
  return {
    id: `src_${crypto.randomBytes(4).toString("hex")}`,
    url,
    title: "Official React Documentation",
    type: "OFFICIAL_DOCUMENTATION",
    sanitizedContent: "useActionState manages async form transitions safely.",
    fetchedAt: Date.now(),
    publishedAt: "2026-10-01T00:00:00.000Z",
    detectedVersion: "19.0",
    reliability: {
      sourceType: "OFFICIAL_DOCUMENTATION",
      sourceAuthority: 0.95,
      recency: 0.92,
      specificity: 0.88,
      directEvidence: true,
      corroboration: 0.3,
      versionMatch: true,
      composite: 0.91,
      independence: 1.0,
      relevance: 0.93,
      canonicalUrl: url,
      publishedAt: "2026-10-01T00:00:00.000Z",
    },
    injectionDetected: false,
  };
}

function makeClaim(overrides?: Partial<ResearchClaim>): ResearchClaim {
  const sourceUrl = overrides?.sourceUrl || "https://react.dev/reference/react/useActionState";
  const text =
    overrides?.claim ||
    "React 19 useActionState supports pending state and form action reducers.";
  return {
    id: overrides?.id || `rc_${crypto.randomBytes(4).toString("hex")}`,
    claim: text,
    evidence:
      overrides?.evidence ||
      "useActionState returns [state, formAction, isPending] for React 19 form transitions.",
    sourceId: overrides?.sourceId || "src_react_19",
    sourceUrl,
    sourceTitle: overrides?.sourceTitle || "Official React Documentation",
    sourceType: overrides?.sourceType || "OFFICIAL_DOCUMENTATION",
    reliability: {
      sourceType: overrides?.sourceType || "OFFICIAL_DOCUMENTATION",
      sourceAuthority: 0.95,
      recency: 0.92,
      specificity: 0.88,
      directEvidence: true,
      corroboration: 0.3,
      versionMatch: true,
      composite: 0.91,
      independence: 1.0,
      relevance: 0.93,
      canonicalUrl: sourceUrl,
      publishedAt: overrides?.publishedAt || "2026-10-01T00:00:00.000Z",
    },
    confidence: overrides?.confidence ?? 0.90,
    version: overrides?.version ?? "19.0",
    publishedAt: overrides?.publishedAt ?? "2026-10-01T00:00:00.000Z",
    extractedAt: overrides?.extractedAt ?? Date.now(),
    supports: overrides?.supports || [],
    contradicts: overrides?.contradicts || [],
    epistemicLabel: overrides?.epistemicLabel ?? "VERIFIED_CONCLUSION",
    verificationStatus: overrides?.verificationStatus ?? "VERIFIED_CONCLUSION",
    provenance: {
      sourceUrl,
      fetchedAt: Date.now(),
      publishedAt: overrides?.publishedAt ?? "2026-10-01T00:00:00.000Z",
      sourceType: overrides?.sourceType || "OFFICIAL_DOCUMENTATION",
      domain: new URL(sourceUrl).hostname,
      isSyndicated: false,
      canonicalUrl: sourceUrl,
    },
  };
}

describe("Phase 15.5 — Research Knowledge Graph & Freshness Integration", () => {
  let isoStore: IsolatedMemoryStore;
  let tempDir: string;
  let originalKgFilePath: string;
  let originalKm: KnowledgeManager;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "myra_p15_5_"));
    isoStore = new IsolatedMemoryStore();
    (approvedMemoryPersistenceAdapter as any).store = isoStore;
    (approvedMemoryPersistenceAdapter as any).history = memoryLifecycleHistory;
    (memoryManager as any)._store = isoStore;
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();

    originalKgFilePath = (knowledgeGraphStore as any)._storageFilePath;
    (knowledgeGraphStore as any)._storageFilePath = path.join(tempDir, "knowledge_graph.json");
    (knowledgeGraphStore as any)._isLoaded = false;
    knowledgeGraphCoordinator.reset();

    await emergencyStopCoordinator.reset("phase15_5_setup");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    securityPolicyEngine.setMode("BALANCED");
    securityAuditLogger.resetForTesting();
    governingMemoryGate.clearAllRequests();
    memoryLifecycleHistory.clear();
    advancedResearchCoordinator.reset();
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "test_admin",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
    vi.spyOn(permissionManager, "isSsrfSafeUrl").mockResolvedValue({ safe: true });

    const vecStore = new VectorStore(path.join(tempDir, "vector_store.json"));
    originalKm = new KnowledgeManager(vecStore, new EmbeddingEngine(), tempDir);
  });

  afterEach(async () => {
    taskScheduler.stopAll();
    knowledgeGraphCoordinator.reset();
    (knowledgeGraphStore as any)._storageFilePath = originalKgFilePath;
    (knowledgeGraphStore as any)._isLoaded = false;

    (approvedMemoryPersistenceAdapter as any).store = memoryStore;
    (memoryManager as any)._store = memoryStore;
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    await emergencyStopCoordinator.reset("phase15_5_teardown");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    governingMemoryGate.clearAllRequests();
    memoryLifecycleHistory.clear();
    advancedResearchCoordinator.reset();
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // ── 1. Governed Research -> KG Sync & Restart Recovery ─────────────────────
  it("1. syncs approved research_knowledge into RESEARCH_CLAIM, SOURCE, SUPPORTED_BY & CONTRADICTS nodes with restart recovery", async () => {
    const actor = makeActor("user_alice", "admin");
    const source1 = makeSource("https://react.dev/reference/react/useActionState");
    const claim1 = makeClaim({
      id: "claim_alpha_1",
      claim: "GraphQL pagination uses cursor tokens for scalable lists in Apollo Client 4.",
      sourceUrl: source1.url,
    });

    // Propose claim 1 via ResearchMemoryBridge -> pending_approval
    const prop1 = await researchMemoryBridge.proposeFromResearch({
      ownerId: "user_alice",
      actorRole: "admin",
      projectId: "ProjAlpha",
      claims: [claim1],
      sources: [source1],
      isStepUpAuthenticated: true,
    });
    expect(prop1.proposedCount).toBe(1);
    const req1 = prop1.requests[0];

    // ZERO KG nodes or canonical memories before human approval
    expect(isoStore.getData().length).toBe(0);
    expect(knowledgeNodeStore.findByType("RESEARCH_CLAIM").length).toBe(0);
    expect(knowledgeNodeStore.findByType("SOURCE").length).toBe(0);

    // Human approves claim 1 -> commits MemoryStore AND syncs KnowledgeGraph
    const committed1 = await governingMemoryGate.approveWrite(req1.id, req1.oneTimeToken, actor);
    expect(committed1.id).toBeTruthy();
    const mem1Id = committed1.id;

    const claimNode1 = knowledgeNodeStore.getNode(`kg_mem_${mem1Id}`);
    expect(claimNode1).toBeDefined();
    expect(claimNode1!.type).toBe("RESEARCH_CLAIM");
    expect(claimNode1!.ownerId).toBe("user_alice");
    expect(claimNode1!.projectId).toBe("ProjAlpha");
    expect(claimNode1!.attributes.canonicalUrl).toBe(source1.url);
    expect(claimNode1!.attributes.publishedAt).toBe("2026-10-01T00:00:00.000Z");

    const sourceNode1 = knowledgeNodeStore
      .findByType("SOURCE")
      .find((n) => n.canonicalName === source1.url && n.projectId === "ProjAlpha");
    expect(sourceNode1).toBeDefined();
    const supportedEdge = knowledgeEdgeStore
      .getOutgoingEdges(claimNode1!.id)
      .find((e) => e.relationType === "SUPPORTED_BY" && e.targetNodeId === sourceNode1!.id);
    expect(supportedEdge).toBeDefined();

    // Propose a conflicting claim in same owner/project scope
    const source2 = makeSource("https://graphql.org/learn/pagination/");
    const claim2 = makeClaim({
      id: "claim_alpha_conflict",
      claim: "GraphQL pagination does not use cursor tokens, it uses offset numbers in Apollo Client 4.",
      sourceUrl: source2.url,
    });
    const prop2 = await researchMemoryBridge.proposeFromResearch({
      ownerId: "user_alice",
      actorRole: "admin",
      projectId: "ProjAlpha",
      claims: [claim2],
      sources: [source2],
      isStepUpAuthenticated: true,
    });
    expect(prop2.proposedCount).toBe(1);
    expect(prop2.proposals[0].comparisonOutcome).toBe("conflict_flag");
    const req2 = prop2.requests[0];

    const committed2 = await governingMemoryGate.approveWrite(req2.id, req2.oneTimeToken, actor);
    expect(committed2.id).toBeTruthy();
    const mem2Id = committed2.id;

    const claimNode2 = knowledgeNodeStore.getNode(`kg_mem_${mem2Id}`);
    expect(claimNode2?.type).toBe("RESEARCH_CLAIM");
    const contradictsEdge = knowledgeEdgeStore
      .getOutgoingEdges(claimNode2!.id)
      .find((e) => e.relationType === "CONTRADICTS" && e.targetNodeId === claimNode1!.id);
    expect(contradictsEdge).toBeDefined();

    // Restart recovery: instantiate fresh KG stores loading persisted knowledge_graph.json
    const kgFile = path.join(tempDir, "knowledge_graph.json");
    expect(fs.existsSync(kgFile)).toBe(true);

    const freshNodes = new KnowledgeNodeStore();
    const freshEdges = new KnowledgeEdgeStore();
    const freshStore = new KnowledgeGraphStore(kgFile, freshNodes, freshEdges);
    const freshCoord = new KnowledgeGraphCoordinator(
      freshStore,
      new KnowledgeEntityResolver(freshNodes),
      new KnowledgeRelationshipResolver(freshEdges, freshNodes),
    );
    const loaded = await freshCoord.initialize();
    expect(loaded.nodeCount).toBeGreaterThanOrEqual(4);
    expect(freshNodes.getNode(`kg_mem_${mem1Id}`)?.type).toBe("RESEARCH_CLAIM");
    expect(freshNodes.getNode(`kg_mem_${mem2Id}`)?.type).toBe("RESEARCH_CLAIM");
    expect(
      freshEdges
        .getOutgoingEdges(`kg_mem_${mem1Id}`)
        .some((e) => e.relationType === "SUPPORTED_BY"),
    ).toBe(true);
    expect(
      freshEdges
        .getOutgoingEdges(`kg_mem_${mem2Id}`)
        .some((e) => e.relationType === "CONTRADICTS" && e.targetNodeId === `kg_mem_${mem1Id}`),
    ).toBe(true);
  });

  // ── 2. Ungoverned Direct KG Writes Blocked / Redirected ────────────────────
  it("2. blocks ungoverned direct Knowledge Graph writes and enforces governance/DLP on ProposalIntegrationGate", async () => {
    const claim = makeClaim();
    const source = makeSource();

    // Direct ingestResearchClaim & ingestComparisonReport MUST reject
    expect(() =>
      knowledgeGraphResearchBridge.ingestResearchClaim(claim, source, { ownerId: "user_alice" }),
    ).toThrow(/UNGOVERNED_KG_WRITE_FORBIDDEN/);

    expect(() =>
      knowledgeGraphResearchBridge.ingestComparisonReport(
        { reportId: "cmp_1", findings: [] } as any,
        "ProjAlpha",
        { ownerId: "user_alice" },
      ),
    ).toThrow(/UNGOVERNED_KG_WRITE_FORBIDDEN/);

    // proposeResearchClaim redirects safely to GoverningMemoryGate without writing KG directly
    const beforeCount = knowledgeNodeStore.count;
    const redirected = await knowledgeGraphResearchBridge.proposeResearchClaim({
      claim,
      source,
      ownerId: "user_alice",
      actorRole: "standard",
      projectId: "ProjAlpha",
    });
    expect(redirected.proposedCount).toBe(1);
    expect(redirected.proposals[0].status).toBe("pending_approval");
    expect(knowledgeNodeStore.count).toBe(beforeCount);

    // ProposalIntegrationGate rejects AI actors and redacts DLP secrets on integration
    const isoNodes = new KnowledgeNodeStore();
    const gate = new ProposalIntegrationGate(isoNodes);
    const prop = await knowledgeProposalPipeline.discover({
      type: "KNOWLEDGE",
      title: "Secret Safe Spec",
      description: "Test DLP in proposal",
      rawContent: "<p>Use bearer tokens cleanly.</p>",
      sourceUrl: "https://example.com/spec",
    });
    prop.lifecycleState = "APPROVED";
    prop.approval = {
      status: "APPROVED",
      approver: "operator_alice",
      approvedAt: Date.now(),
      isSelfApproved: false,
    };
    prop.payload = {
      kind: "KNOWLEDGE",
      targetDomain: "example.com",
      canonicalName: "SafeSpec",
      entityType: "TECHNOLOGY",
      attributes: { leakedKey: "AIzaSyD-1234567890abcdefghijklmnopqrstuvw" },
      summary: "Safe summary",
    } as any;
    gate.registerProposal(prop);

    await expect(gate.integrateProposal(prop.id, { actor: "ai_agent" })).rejects.toThrow(
      /UNAUTHORIZED_SELF_APPROVAL/,
    );

    const integrated = await gate.integrateProposal(prop.id, { actor: "operator_alice" });
    expect(integrated.lifecycleState).toBe("INTEGRATED");
    const createdNode = isoNodes.getNode(integrated.integration!.integratedEntityId);
    expect(String(createdNode?.attributes.leakedKey)).toContain("[REDACTED");
  });

  // ── 3. Freshness Detection (30+ Days & Contradicted) + KnowledgeManager ───
  it("3. detects 30+ day stale research & contradicted claims in MemoryFreshnessEngine and KnowledgeManager.checkFreshness()", async () => {
    const staleDate = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000).toISOString();
    const freshDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

    const staleResearch = migrateRecord({
      id: "mem_res_stale_35d",
      text: "Vitest v2 supports browser mode via @vitest/browser.",
      summary: "Vitest browser mode support",
      category: "fact",
      knowledgeType: "research_knowledge",
      verificationStatus: "tool_verified",
      confidence: "high",
      importance: "medium",
      source: "imported",
      status: "active",
      ownerId: "user_alice",
      projectId: "ProjAlpha",
      memoryScope: "project",
      sourceProvenance: { sourceType: "imported", reference: "https://vitest.dev/guide/browser/" },
      structuredAttributes: {
        canonicalUrl: "https://vitest.dev/guide/browser/",
        fetchedAt: staleDate,
      },
      createdAt: staleDate,
      updatedAt: staleDate,
    } as any);

    const freshResearch = migrateRecord({
      id: "mem_res_fresh_2d",
      text: "Playwright Chromium headless extraction returns visible innerText.",
      category: "fact",
      knowledgeType: "research_knowledge",
      verificationStatus: "tool_verified",
      confidence: "high",
      importance: "medium",
      source: "imported",
      status: "active",
      ownerId: "user_alice",
      projectId: "ProjAlpha",
      memoryScope: "project",
      sourceProvenance: { sourceType: "imported", reference: "https://playwright.dev/docs/api/class-locator" },
      createdAt: freshDate,
      updatedAt: freshDate,
    } as any);

    const contradictedResearch = migrateRecord({
      id: "mem_res_contra_1",
      text: "Deno Deploy disables WebSocket upgrades on free tier.",
      category: "fact",
      knowledgeType: "research_knowledge",
      verificationStatus: "contradicted",
      confidence: "medium",
      importance: "medium",
      source: "imported",
      status: "needs_revalidation",
      ownerId: "user_alice",
      projectId: "ProjAlpha",
      memoryScope: "project",
      sourceProvenance: { sourceType: "imported", reference: "https://deno.com/deploy/docs" },
      createdAt: freshDate,
      updatedAt: freshDate,
    } as any);

    const normalOldFact = migrateRecord({
      id: "mem_regular_fact_35d",
      text: "Alice prefers dark theme IDEs.",
      category: "fact",
      knowledgeType: "facts",
      verificationStatus: "user_confirmed",
      confidence: "high",
      importance: "medium",
      source: "user_explicit",
      status: "active",
      ownerId: "user_alice",
      createdAt: staleDate,
      updatedAt: staleDate,
    } as any);

    expect(RESEARCH_KNOWLEDGE_STALE_DAYS).toBe(30);
    const engine = new MemoryFreshnessEngine();

    const staleMeta = engine.toFreshnessMetadata(staleResearch);
    expect(staleMeta.isStale).toBe(true);
    expect(staleMeta.needsReVerification).toBe(true);
    expect(staleMeta.suggestedAction).toBe("propose_reverify");
    expect(staleMeta.policyCategory).toBe("research_knowledge");

    const freshMeta = engine.toFreshnessMetadata(freshResearch);
    expect(freshMeta.isFresh).toBe(true);
    expect(freshMeta.isStale).toBe(false);
    expect(freshMeta.needsReVerification).toBe(false);

    const contraMeta = engine.toFreshnessMetadata(contradictedResearch);
    expect(contraMeta.needsReVerification).toBe(true);
    expect(contraMeta.suggestedAction).toBe("propose_reverify");

    // Regular non-research fact stays at 365-day cadence -> NOT stale at 35 days
    const regularMeta = engine.toFreshnessMetadata(normalOldFact);
    expect(regularMeta.isStale).toBe(false);
    expect(regularMeta.policyCategory).toBe("fact");

    // KnowledgeManager.checkFreshness() integrates with canonical research_knowledge memories
    isoStore.setData([staleResearch, freshResearch, contradictedResearch, normalOldFact]);
    const kmStale = await originalKm.checkFreshness("Vitest browser mode", {
      ownerId: "user_alice",
      projectId: "ProjAlpha",
    });
    expect(kmStale.sourceType).toBe("research_memory");
    expect(kmStale.status).toBe("stale");
    expect(kmStale.needsRefresh).toBe(true);
    expect(kmStale.staleCount).toBe(1);

    const kmContra = await originalKm.checkFreshness("Deno Deploy", {
      ownerId: "user_alice",
      projectId: "ProjAlpha",
    });
    expect(kmContra.isContradicted).toBe(true);
    expect(kmContra.needsRefresh).toBe(true);
    expect(kmContra.contradictedCount).toBe(1);

    // Project isolation on checkFreshness
    const kmCrossProj = await originalKm.checkFreshness("Vitest browser mode", {
      ownerId: "user_alice",
      projectId: "OtherProject",
    });
    expect(kmCrossProj.sourceType).toBe("not_found");
  });

  // ── 4. TaskScheduler Read-Only Re-Verification & Governed Approval ─────────
  it("4. runs TaskScheduler research_freshness_monitor read-only, proposes UPDATE & MARK_CONTRADICTED without silent overwrites, and applies on human approval", async () => {
    const actor = makeActor("user_alice", "admin");
    const staleDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();

    const staleMem = migrateRecord({
      id: "mem_sched_stale_1",
      text: "Node 20 requires --experimental-fetch flag for global fetch.",
      summary: "Node 20 global fetch flag",
      category: "fact",
      knowledgeType: "research_knowledge",
      verificationStatus: "tool_verified",
      confidence: "high",
      importance: "medium",
      source: "imported",
      status: "active",
      ownerId: "user_alice",
      projectId: "ProjAlpha",
      memoryScope: "project",
      version: 1,
      sourceProvenance: { sourceType: "imported", reference: "https://nodejs.org/api/globals.html" },
      structuredAttributes: {
        canonicalUrl: "https://nodejs.org/api/globals.html",
        fetchedAt: staleDate,
      },
      createdAt: staleDate,
      updatedAt: staleDate,
    } as any);

    const freshContradictedTarget = migrateRecord({
      id: "mem_sched_contra_target",
      text: "Next.js App Router caches fetch requests by default in v14.",
      summary: "Next.js v14 fetch caching default",
      category: "fact",
      knowledgeType: "research_knowledge",
      verificationStatus: "tool_verified",
      confidence: "high",
      importance: "medium",
      source: "imported",
      status: "active",
      ownerId: "user_alice",
      projectId: "ProjAlpha",
      memoryScope: "project",
      version: 1,
      sourceProvenance: { sourceType: "imported", reference: "https://nextjs.org/docs/app" },
      createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
      updatedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    } as any);

    const newerContradictingPeer = migrateRecord({
      id: "mem_sched_newer_peer",
      text: "Next.js App Router does not cache fetch requests by default in v15.",
      summary: "Next.js v15 no default fetch cache",
      category: "fact",
      knowledgeType: "research_knowledge",
      verificationStatus: "tool_verified",
      confidence: "high",
      importance: "medium",
      source: "imported",
      status: "active",
      ownerId: "user_alice",
      projectId: "ProjAlpha",
      memoryScope: "project",
      version: 1,
      relationships: { contradicts: ["mem_sched_contra_target"] },
      sourceProvenance: { sourceType: "imported", reference: "https://nextjs.org/docs/app/building-your-application/upgrading/version-15" },
      createdAt: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString(),
      updatedAt: new Date().toISOString(),
    } as any);

    isoStore.setData([staleMem, freshContradictedTarget, newerContradictingPeer]);

    // Sync initial approved state to KG
    await knowledgeGraphCoordinator.syncFromCanonicalMemories(isoStore.getData(), {
      fullReconcile: true,
    });

    const saveSpy = vi.spyOn(isoStore, "save");

    // Schedule read-only TaskScheduler job
    const task = await taskScheduler.schedule({
      name: "Phase15_5_Research_Freshness_Monitor",
      type: "research_freshness_monitor",
      intervalMs: 60000,
      maxIterations: 2,
      params: {
        ownerId: "user_alice",
        actorRole: "standard",
        projectId: "ProjAlpha",
        isStepUpAuthenticated: true,
        reverifyFn: async (m: EnhancedMemory) => {
          if (m.id === "mem_sched_stale_1") {
            return {
              contradicted: true,
              reason: "Official Node.js docs confirm global fetch is enabled by default without --experimental-fetch.",
              fetchedAt: new Date().toISOString(),
            };
          }
          return null;
        },
      },
    });
    expect(task.isReadOnly).toBe(true);
    expect(task.schedule.intervalMs).toBeGreaterThanOrEqual(5000);

    // Execute tick 1
    const afterTick = await taskScheduler.triggerTask(task.id);
    expect(afterTick?.iterationCount).toBe(1);
    const sweepResult = afterTick?.lastResult as any;
    expect(sweepResult.readOnly).toBe(true);
    expect(sweepResult.proposedCount).toBeGreaterThanOrEqual(1);

    // STRICT INVARIANT: ZERO saves / ZERO silent overwrites before human approval
    expect(saveSpy).not.toHaveBeenCalled();
    const beforeApprMem = isoStore.getData().find((m) => m.id === "mem_sched_stale_1")!;
    expect(beforeApprMem.verificationStatus).toBe("tool_verified");
    expect(beforeApprMem.status).toBe("active");

    const pending = governingMemoryGate.listPendingRequests();
    expect(pending.length).toBeGreaterThanOrEqual(1);
    const reqForStale = pending.find((p) => p.proposedMemory.id === "mem_sched_stale_1")!;
    expect(reqForStale.action).toBe("UPDATE");
    expect(reqForStale.proposedMemory.verificationStatus).toBe("contradicted");

    // Execute tick 2 -> MUST deduplicate existing pending proposal rather than flooding
    const afterTick2 = await taskScheduler.triggerTask(task.id);
    const sweep2 = afterTick2?.lastResult as any;
    expect(sweep2.skippedPendingCount).toBeGreaterThanOrEqual(1);

    // Explicit human approval applies MARK_CONTRADICTED transition & updates KG
    const fullPendingReq = governingMemoryGate.getRequest(reqForStale.id)!;
    const approved = await governingMemoryGate.approveWrite(
      fullPendingReq.id,
      fullPendingReq.oneTimeToken,
      actor,
    );
    expect(approved.id).toBe("mem_sched_stale_1");
    expect(saveSpy).toHaveBeenCalledTimes(1);

    const updatedMem = isoStore.getData().find((m) => m.id === "mem_sched_stale_1")!;
    expect(updatedMem.verificationStatus).toBe("contradicted");
    expect(updatedMem.status).toBe("needs_revalidation");

    const historyEvents = memoryLifecycleHistory.getEventsForMemory("mem_sched_stale_1");
    expect(historyEvents.some((e) => e.action === "MARK_CONTRADICTED")).toBe(true);

    const kgClaim = knowledgeNodeStore.getNode("kg_mem_mem_sched_stale_1");
    expect(kgClaim?.attributes.contradicted).toBe(true);
    expect(kgClaim?.attributes.needsRevalidation).toBe(true);
    expect(kgClaim?.confidence).toBeLessThanOrEqual(0.45);
  });

  // ── 5. AdaptiveContextRetriever Freshness & Cross-Project / Owner Isolation ─
  it("5. retrieves approved research_knowledge in AdaptiveContextRetriever with freshness tags & strict project/owner isolation", async () => {
    const staleDate = new Date(Date.now() - 36 * 24 * 60 * 60 * 1000).toISOString();
    const freshDate = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();

    const approvedFreshAlpha = migrateRecord({
      id: "mem_acr_alpha_fresh",
      text: "PostgreSQL 17 introduces incremental base backups in pg_basebackup for ProjAlpha.",
      summary: "PostgreSQL 17 incremental backups",
      category: "fact",
      knowledgeType: "research_knowledge",
      verificationStatus: "tool_verified",
      confidence: "high",
      confidenceScore: 0.92,
      importance: "high",
      source: "imported",
      status: "active",
      ownerId: "user_alice",
      projectId: "ProjAlpha",
      memoryScope: "project",
      sourceProvenance: {
        sourceType: "imported",
        reference: "https://www.postgresql.org/docs/17/app-pgbasebackup.html",
      },
      structuredAttributes: {
        canonicalUrl: "https://www.postgresql.org/docs/17/app-pgbasebackup.html",
        publishedAt: "2026-09-20T00:00:00.000Z",
        fetchedAt: freshDate,
      },
      createdAt: freshDate,
      updatedAt: freshDate,
    } as any);

    const approvedStaleAlpha = migrateRecord({
      id: "mem_acr_alpha_stale",
      text: "PostgreSQL legacy wal_keep_segments flag configured for older clusters in ProjAlpha.",
      category: "fact",
      knowledgeType: "research_knowledge",
      verificationStatus: "tool_verified",
      confidence: "medium",
      confidenceScore: 0.72,
      importance: "medium",
      source: "imported",
      status: "active",
      ownerId: "user_alice",
      projectId: "ProjAlpha",
      memoryScope: "project",
      sourceProvenance: {
        sourceType: "imported",
        reference: "https://www.postgresql.org/docs/12/runtime-config-replication.html",
      },
      structuredAttributes: {
        canonicalUrl: "https://www.postgresql.org/docs/12/runtime-config-replication.html",
        fetchedAt: staleDate,
      },
      createdAt: staleDate,
      updatedAt: staleDate,
    } as any);

    const unverifiedAlpha = migrateRecord({
      id: "mem_acr_alpha_unverified",
      text: "PostgreSQL 17 disables ACID transactions on unlogged clusters.",
      category: "fact",
      knowledgeType: "research_knowledge",
      verificationStatus: "unverified",
      confidence: "low",
      importance: "low",
      source: "conversation_extracted",
      status: "active",
      ownerId: "user_alice",
      projectId: "ProjAlpha",
      memoryScope: "project",
      createdAt: freshDate,
      updatedAt: freshDate,
    } as any);

    const otherProjectBeta = migrateRecord({
      id: "mem_acr_beta_secret",
      text: "PostgreSQL secret ProjBeta custom replication topology token.",
      category: "fact",
      knowledgeType: "research_knowledge",
      verificationStatus: "tool_verified",
      confidence: "high",
      importance: "high",
      source: "imported",
      status: "active",
      ownerId: "user_alice",
      projectId: "ProjBeta",
      memoryScope: "project",
      sourceProvenance: {
        sourceType: "imported",
        reference: "https://internal.example.com/projbeta",
      },
      createdAt: freshDate,
      updatedAt: freshDate,
    } as any);

    const otherOwnerBob = migrateRecord({
      id: "mem_acr_bob_isolated",
      text: "PostgreSQL deployment runbook owned exclusively by Bob in ProjAlpha.",
      category: "fact",
      knowledgeType: "research_knowledge",
      verificationStatus: "tool_verified",
      confidence: "high",
      importance: "high",
      source: "imported",
      status: "active",
      ownerId: "user_bob",
      projectId: "ProjAlpha",
      memoryScope: "project",
      createdAt: freshDate,
      updatedAt: freshDate,
    } as any);

    isoStore.setData([
      approvedFreshAlpha,
      approvedStaleAlpha,
      unverifiedAlpha,
      otherProjectBeta,
      otherOwnerBob,
    ]);

    const retriever = new AdaptiveContextRetriever({ memoryManager });
    const ctx = await retriever.retrieveAndAssembleContext({
      query: "PostgreSQL backup replication config",
      ownerId: "user_alice",
      projectName: "ProjAlpha",
      includeShared: true,
      contextCharBudget: 6000,
    });

    const ids = ctx.memories.map((m) => m.id);
    expect(ids).toContain("mem_acr_alpha_fresh");
    expect(ids).toContain("mem_acr_alpha_stale");
    // Unverified research, ProjBeta research, and Bob's research MUST NEVER leak
    expect(ids).not.toContain("mem_acr_alpha_unverified");
    expect(ids).not.toContain("mem_acr_beta_secret");
    expect(ids).not.toContain("mem_acr_bob_isolated");

    // Verify freshness ranking & metadata annotations
    const freshItem = ctx.memories.find((m) => m.id === "mem_acr_alpha_fresh")!;
    const staleItem = ctx.memories.find((m) => m.id === "mem_acr_alpha_stale")!;
    expect(freshItem.isStale).toBe(false);
    expect(freshItem.freshnessAction).toBe("none");
    expect(staleItem.isStale).toBe(true);
    expect(staleItem.freshnessAction).toBe("propose_reverify");
    expect(freshItem.relevanceScore).toBeGreaterThan(staleItem.relevanceScore);

    expect(ctx.assembledCard).toContain("=== RELEVANT RESEARCH KNOWLEDGE ===");
    expect(ctx.assembledCard).toContain("freshness: fresh");
    expect(ctx.assembledCard).toContain("[stale (");
    expect(ctx.assembledCard).toContain("https://www.postgresql.org/docs/17/app-pgbasebackup.html");

    // Unscoped call without projectName must NOT leak project-scoped research memories
    const unscopedCtx = await retriever.retrieveAndAssembleContext({
      query: "PostgreSQL backup replication",
      ownerId: "user_alice",
      contextCharBudget: 4000,
    });
    expect(unscopedCtx.memories.some((m) => m.projectId === "ProjAlpha")).toBe(false);
    expect(unscopedCtx.memories.some((m) => m.projectId === "ProjBeta")).toBe(false);

    // KG cross-project SOURCE node isolation
    await knowledgeGraphCoordinator.syncFromCanonicalMemories(isoStore.getData(), {
      fullReconcile: true,
    });
    const alphaSources = knowledgeNodeStore
      .findByType("SOURCE")
      .filter((n) => isNodeAccessibleInScope(n, { ownerId: "user_alice", projectId: "ProjAlpha" }));
    expect(
      alphaSources.some((n) => n.canonicalName.includes("pgbasebackup.html")),
    ).toBe(true);
    expect(
      alphaSources.some((n) => n.canonicalName.includes("projbeta")),
    ).toBe(false);
  });

  // ── 6. 129 Unique LIVE_TOOLS Invariant ─────────────────────────────────────
  it("6. preserves strictly 129 unique LIVE_TOOLS declarations", () => {
    const decls = LIVE_TOOLS[0].functionDeclarations;
    expect(decls.length).toBe(129);
    const uniqueNames = new Set(decls.map((t: any) => t.name));
    expect(uniqueNames.size).toBe(129);
  });
});
