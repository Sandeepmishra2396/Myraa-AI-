/**
 * Phase 13.11 — Brain Integration E2E Acceptance & Cross-Surface Validation
 *
 * Offline-deterministic E2E & cross-surface verification covering:
 *  - Full Brain pipeline: Intent -> Context Analysis -> Memory Retrieval ->
 *    Scope Filtering -> Relationship Expansion -> Ranking -> Context Assembly ->
 *    AI Response / Task Execution
 *  - Cross-surface integration: local voice/text live turns, /remote-live
 *    external sessions, Desktop/Intent tool execution, Android SharedMemory sync,
 *    MemoryDashboard + REST APIs + Explainability API, and Planner StepExecutor
 *  - Read-only Explainability (categories, relevance reasons, source & verification,
 *    verified vs inferred, stale & conflicts, strict privacy)
 *  - Retrieval Diagnostics (scoreDistribution, conflictCount, staleCount,
 *    retrievalFailureCount, latencyMs, budgetUtilization, privacy-safe logging)
 *  - All 12 mandatory E2E scenarios & security invariants (129 LIVE_TOOLS,
 *    Emergency Stop, Security Lockdown, DLP, isolation, governance)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import {
  LIVE_TOOLS,
  createLiveTurnProcessingState,
  processCompletedLiveUserTurn,
} from "../../backend/ai/GeminiSessionFactory.ts";
import { AdaptiveContextRetriever } from "../../backend/companion/AdaptiveContextRetriever.ts";
import { SessionContextManager } from "../../backend/companion/SessionContextManager.ts";
import { ContextFusionEngine } from "../../backend/intelligence/ContextFusionEngine.ts";
import { ToolOrchestrator } from "../../backend/tools/ToolOrchestrator.ts";
import { IntentCapabilityOrchestrator } from "../../backend/orchestrator/IntentCapabilityOrchestrator.ts";
import { StepExecutor } from "../../backend/planner/StepExecutor.ts";
import { explainabilityService } from "../../backend/explainability/index.ts";
import {
  boundedLogStore,
  runtimeMetrics,
} from "../../backend/diagnostics/RuntimeObservability.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import * as MemoryPersistenceContext from "../../backend/memory/MemoryPersistenceContext.ts";
import { MemoryStore, memoryStore } from "../../backend/memory/MemoryStore.ts";
import { MemoryManager, memoryManager } from "../../backend/memory/MemoryManager.ts";
import { SharedMemoryManager } from "../../backend/memory/SharedMemoryManager.ts";
import { EmbeddingEngine } from "../../backend/knowledge/EmbeddingEngine.ts";
import type { EnhancedMemory } from "../../backend/memory/MemoryTypes.ts";
import { MemoryDashboard } from "../../frontend/components/MemoryDashboard.tsx";

class IsolatedMemoryStore extends MemoryStore {
  private _data: EnhancedMemory[] = [];
  shouldThrowOnLoad = false;

  setData(d: EnhancedMemory[]): void {
    this._data = d.map((x) => ({ ...x }));
  }
  getData(): EnhancedMemory[] {
    return this._data.map((x) => ({ ...x }));
  }
  override async load(): Promise<EnhancedMemory[]> {
    if (this.shouldThrowOnLoad) {
      throw new Error("SIMULATED_STORE_READ_FAILURE");
    }
    return this._data.map((x) => ({ ...x }));
  }
  override async save(memories: EnhancedMemory[]): Promise<void> {
    MemoryPersistenceContext.assertActivePersistenceSession();
    this._data = memories.map((x) => ({ ...x }));
  }
}

async function startTestServer() {
  const app = createHttpApp();
  mountCompanionRoutes(app);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeOperator(
  identityId: string,
  role: "admin" | "standard" | "read_only" | "guest" = "admin",
  ipAddress = "127.0.0.1",
) {
  return identityAuthManager.createSession({
    identityId,
    role,
    ipAddress,
    deviceId: ipAddress === "127.0.0.1" ? "local_desktop" : "android_companion_1",
  });
}

describe("Phase 13.11 — Brain Integration E2E Acceptance & Cross-Surface Validation", () => {
  let isoStore: IsolatedMemoryStore;
  let isolatedManager: MemoryManager;
  let origAdapterStore: any;
  let origLoadSpy: any;
  let origSaveSpy: any;

  beforeEach(async () => {
    await emergencyStopCoordinator.reset("phase13_11_setup");
    securityPolicyEngine.setMode("BALANCED");
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "phase13_11_setup",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
    governingMemoryGate.clearAllRequests();
    identityAuthManager.resetForTesting();
    securityAuditLogger.resetForTesting();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    boundedLogStore.resetForTesting();

    isoStore = new IsolatedMemoryStore();
    isolatedManager = new MemoryManager(isoStore);
    origAdapterStore = (approvedMemoryPersistenceAdapter as any).store;
    (approvedMemoryPersistenceAdapter as any).store = isoStore;
    origLoadSpy = vi.spyOn(memoryStore, "load").mockImplementation(() => isoStore.load());
    origSaveSpy = vi.spyOn(memoryStore, "save").mockImplementation((m) => isoStore.save(m));
  });

  afterEach(async () => {
    origSaveSpy?.mockRestore();
    origLoadSpy?.mockRestore();
    (approvedMemoryPersistenceAdapter as any).store = origAdapterStore;
    governingMemoryGate.clearAllRequests();
    await emergencyStopCoordinator.reset("phase13_11_teardown");
    securityPolicyEngine.setMode("BALANCED");
    identityAuthManager.resetForTesting();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
  });

  it("Scenarios 1-3 & Explainability/Diagnostics: handles empty store, relevant ranking, irrelevant suppression, scoreDistribution, and privacy-safe logs", async () => {
    const sessionMgr = new SessionContextManager();
    const retriever = new AdaptiveContextRetriever({
      memoryManager: isolatedManager,
      sessionManager: sessionMgr,
      projectResolver: {
        resolveProjectContext: async () => ({ error: "not_found", reason: "none" }),
        buildContinuityCard: () => "",
      } as any,
    });

    // Scenario 1: Conversation without memories (cold start)
    const cold = await retriever.retrieveAndAssembleContext({
      query: "Hello MYRAA, let's get started",
      ownerId: "user_alice",
      sessionId: "sess_cold",
      contextCharBudget: 2000,
    });
    expect(cold.memories).toHaveLength(0);
    expect(cold.diagnostics.candidateCount).toBe(0);
    expect(cold.diagnostics.selectedCount).toBe(0);
    expect(cold.diagnostics.scoreDistribution).toEqual({ count: 0, min: 0, max: 0, mean: 0, median: 0 });

    const coldExp = await explainabilityService.explainMemoryRetrieval(
      { identityId: "user_alice", role: "standard", ipAddress: "127.0.0.1", isLocal: true },
      { retrievalResult: cold },
    );
    expect(coldExp.items).toHaveLength(0);
    expect(coldExp.summary).toContain("No persistent memories");

    // Scenario 2 & 3: Relevant ranking vs Irrelevant memory suppression + verified vs inferred explainability
    const now = new Date().toISOString();
    const privateQuerySecretTag = "PRIVATE_CANARY_QUERY_XYZ987";
    const privateMemorySecret = "PRIVATE_CANARY_MEMORY_SECRET_ABC123";
    isoStore.setData([
      {
        id: "mem_rel_1",
        category: "decision",
        knowledgeType: "decisions",
        text: `Atlas backend uses Vitest sequential execution and PostgreSQL 16 (${privateMemorySecret})`,
        importance: "high",
        confidence: "high",
        source: "user_confirmed",
        verificationStatus: "user_confirmed",
        sourceProvenance: { sourceType: "user_confirmed", reference: "adr_vitest_pg16" },
        status: "active",
        createdAt: now,
        updatedAt: now,
        version: 1,
        ownerId: "user_alice",
        projectId: "atlas-core",
      },
      {
        id: "mem_rel_inferred",
        category: "fact",
        knowledgeType: "facts",
        text: "Atlas gateway exposes /api/explain/memory-retrieval for read-only tracing",
        importance: "medium",
        confidence: "medium",
        source: "conversation_extracted",
        verificationStatus: "unverified",
        status: "active",
        createdAt: now,
        updatedAt: now,
        version: 1,
        ownerId: "user_alice",
        projectId: "atlas-core",
      },
      {
        id: "mem_irrel_1",
        category: "preference",
        text: "Enjoys chocolate ice cream on weekend evenings",
        importance: "low",
        confidence: "low",
        source: "conversation_extracted",
        status: "active",
        createdAt: now,
        updatedAt: now,
        version: 1,
        ownerId: "user_alice",
      },
    ]);

    const retrieved = await retriever.retrieveAndAssembleContext({
      query: `Why does Atlas use PostgreSQL 16 and Vitest? ${privateQuerySecretTag}`,
      ownerId: "user_alice",
      projectName: "atlas-core",
      sessionId: "sess_warm",
      contextCharBudget: 2500,
    });

    expect(retrieved.memories.length).toBeGreaterThanOrEqual(1);
    expect(retrieved.memories[0].id).toBe("mem_rel_1");
    expect(retrieved.memories.some((m) => m.id === "mem_irrel_1")).toBe(false);
    expect(retrieved.diagnostics.scoreDistribution?.count).toBeGreaterThanOrEqual(1);
    expect(retrieved.diagnostics.scoreDistribution!.max).toBeGreaterThanOrEqual(
      retrieved.diagnostics.scoreDistribution!.min,
    );
    expect(retrieved.diagnostics.latencyMs).toBeGreaterThanOrEqual(0);
    expect(retrieved.diagnostics.budgetLimit).toBe(2500);

    // Privacy-safe diagnostic logging: neither query secret nor memory body appears in logs/metrics
    const recentLogs = JSON.stringify(boundedLogStore.getRecentEvents(30));
    const metricsJson = JSON.stringify(runtimeMetrics.getMetricsSummary());
    expect(recentLogs).not.toContain(privateQuerySecretTag);
    expect(recentLogs).not.toContain(privateMemorySecret);
    expect(metricsJson).not.toContain(privateQuerySecretTag);
    expect(metricsJson).not.toContain(privateMemorySecret);

    // Explainability output covers categories, relevance reasons, source/verification, verified vs inferred
    const exp = await explainabilityService.explainMemoryRetrieval(
      { identityId: "user_alice", role: "admin", ipAddress: "127.0.0.1", isLocal: true },
      { retrievalResult: retrieved },
    );
    expect(exp.categoriesUsed).toContain("decision");
    expect(exp.verifiedCount).toBeGreaterThanOrEqual(1);
    const verifiedItem = exp.items.find((i) => i.memoryId === "mem_rel_1")!;
    expect(verifiedItem.epistemicClass).toBe("verified");
    expect(verifiedItem.relevanceReasons.length).toBeGreaterThan(0);
    expect(verifiedItem.sourceReference).toBe("adr_vitest_pg16");
    if (exp.items.some((i) => i.memoryId === "mem_rel_inferred")) {
      const inferredItem = exp.items.find((i) => i.memoryId === "mem_rel_inferred")!;
      expect(inferredItem.epistemicClass).toBe("inferred");
      expect(exp.inferredCount).toBeGreaterThanOrEqual(1);
    }
  });

  it("Scenarios 4-6: handles project continuity, deterministic offline fallback, contradictory & outdated memories", async () => {
    const oldIso = new Date(Date.now() - 220 * 86_400_000).toISOString();
    const now = new Date().toISOString();
    isoStore.setData([
      {
        id: "mem_proj_current",
        category: "project",
        knowledgeType: "project_knowledge",
        text: "Orion uses FastAPI and Redis for worker queues",
        importance: "high",
        confidence: "high",
        source: "user_confirmed",
        verificationStatus: "user_confirmed",
        status: "active",
        createdAt: now,
        updatedAt: now,
        version: 1,
        ownerId: "user_alice",
        projectId: "orion",
      },
      {
        id: "mem_proj_stale_conflict",
        category: "decision",
        knowledgeType: "decisions",
        text: "Orion avoids Redis completely and uses RabbitMQ only",
        importance: "medium",
        confidence: "low",
        source: "conversation_extracted",
        verificationStatus: "contradicted",
        status: "needs_revalidation",
        relationships: { contradicts: ["mem_proj_current"] },
        createdAt: oldIso,
        updatedAt: oldIso,
        version: 1,
        ownerId: "user_alice",
        projectId: "orion",
      },
    ]);

    const retriever = new AdaptiveContextRetriever({
      memoryManager: isolatedManager,
      sessionManager: new SessionContextManager(),
      projectResolver: {
        resolveProjectContext: async (name?: string) => ({
          project: { id: "p_orion", name: name || "orion" },
        }),
        buildContinuityCard: (ctx: any) =>
          `=== PROJECT CONTINUITY ===\nActive Project: ${ctx.project.name} (FastAPI + Redis)`,
      } as any,
    });

    const getModeSpy = vi
      .spyOn(EmbeddingEngine.prototype, "getMode")
      .mockReturnValue("deterministic_fallback");
    const embedBatchSpy = vi
      .spyOn(EmbeddingEngine.prototype, "embedBatch")
      .mockImplementation(async function (this: EmbeddingEngine, texts: string[]) {
        (this as any)._lastCallUsedFallback = true;
        return texts.map((t) => this.generateDeterministicVector(t));
      });

    let res: Awaited<ReturnType<AdaptiveContextRetriever["retrieveAndAssembleContext"]>>;
    try {
      res = await retriever.retrieveAndAssembleContext({
        query: "Orion queue worker architecture",
        ownerId: "user_alice",
        projectName: "orion",
        contextCharBudget: 2500,
      });
    } finally {
      getModeSpy.mockRestore();
      embedBatchSpy.mockRestore();
    }

    expect(res.diagnostics.usedFallback).toBe(true);
    expect(res.diagnostics.retrievalMode).toBe("deterministic_fallback");
    expect(res.project?.status).toBe("resolved");
    expect(res.assembledCard).toContain("Active Project: orion");
    expect(res.diagnostics.conflictCount).toBeGreaterThanOrEqual(1);
    expect(res.diagnostics.staleCount).toBeGreaterThanOrEqual(1);

    const exp = await explainabilityService.explainMemoryRetrieval(
      { identityId: "user_alice", role: "standard", ipAddress: "127.0.0.1", isLocal: true },
      { retrievalResult: res },
    );
    expect(exp.conflictCount).toBeGreaterThanOrEqual(1);
    expect(exp.staleCount).toBeGreaterThanOrEqual(1);
    const conflictItem = exp.items.find((i) => i.memoryId === "mem_proj_stale_conflict");
    expect(conflictItem?.hasConflict).toBe(true);
    expect(conflictItem?.isStale).toBe(true);
    expect(conflictItem?.warnings.some((w) => /conflict/i.test(w))).toBe(true);
    expect(conflictItem?.warnings.some((w) => /outdated|staleness|re-verification/i.test(w))).toBe(true);
  });

  it("Scenarios 7-8 & Cross-Surface Live/Remote/REST: enforces owner/project/external/step-up isolation, governance approval flow, and explainability API", async () => {
    const now = new Date().toISOString();
    isoStore.setData([
      {
        id: "mem_alice_fact",
        category: "fact",
        text: "Alice works on Atlas TypeScript backend",
        importance: "high",
        confidence: "high",
        source: "user_confirmed",
        verificationStatus: "user_confirmed",
        status: "active",
        createdAt: now,
        updatedAt: now,
        version: 1,
        ownerId: "alice",
        projectId: "atlas",
      },
      {
        id: "mem_alice_secret_cat",
        category: "identity",
        text: "Alice internal legal identifier REC-991",
        importance: "high",
        confidence: "high",
        source: "user_confirmed",
        verificationStatus: "user_confirmed",
        status: "active",
        createdAt: now,
        updatedAt: now,
        version: 1,
        ownerId: "alice",
      },
      {
        id: "mem_bob_private",
        category: "fact",
        text: "Bob confidential note should never leak to Alice",
        importance: "high",
        confidence: "high",
        source: "user_confirmed",
        status: "active",
        createdAt: now,
        updatedAt: now,
        version: 1,
        ownerId: "bob",
      },
    ]);

    // Cross-surface live turn (voice/text local vs /remote-live external without step-up)
    const sentLocal: any[] = [];
    const localWs = {
      remoteSession: { identityId: "alice", role: "admin", isLocal: true, sessionId: "ws_local_1" },
    };
    const mockLiveSession = {
      sendClientContent: (payload: any) => sentLocal.push(payload),
    };
    const localTurn = await processCompletedLiveUserTurn({
      userText: "Check Alice Atlas backend configuration",
      clientWs: localWs,
      sessionId: "ws_local_1",
      liveSession: mockLiveSession,
      state: createLiveTurnProcessingState(),
      injectIntoLiveSession: true,
    });
    expect(localTurn.processed).toBe(true);
    expect(localTurn.contextInjected).toBe(true);
    expect(localTurn.turnContextCard).toContain("Atlas TypeScript backend");
    expect(localTurn.turnContextCard).not.toContain("Bob confidential");

    // External /remote-live session without step-up excludes sensitive identity & Bob's records
    const extWs = {
      remoteSession: {
        identityId: "alice",
        role: "standard",
        isLocal: false,
        sessionId: "ws_ext_1",
        deviceId: "android_ext",
        isStepUpAuthenticated: false,
      },
    };
    const extTurn = await processCompletedLiveUserTurn({
      userText: "Tell me about Alice's identity and Atlas backend",
      clientWs: extWs,
      sessionId: "ws_ext_1",
      liveSession: { sendClientContent: () => {} },
      state: createLiveTurnProcessingState(),
      injectIntoLiveSession: true,
    });
    expect(extTurn.turnContextCard).not.toContain("REC-991");
    expect(extTurn.turnContextCard).not.toContain("Alice internal legal identifier");
    expect(extTurn.turnContextCard).not.toContain("Bob confidential");

    // Scenario 8: Governance workflow — pending proposals are NOT retrievable until human approval
    const retriever = new AdaptiveContextRetriever({
      memoryManager: isolatedManager,
      sessionManager: new SessionContextManager(),
    });
    const pendingReq = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        category: "fact",
        text: "Alice newly proposed PostgreSQL shard configuration",
        ownerId: "alice",
        projectId: "atlas",
      },
      reason: "New architecture note",
      confidence: 0.9,
      source: "system_generated",
      userId: "alice",
      provenance: "e2e_test",
    });
    const beforeApprove = await retriever.retrieveAndAssembleContext({
      query: "PostgreSQL shard configuration",
      ownerId: "alice",
      projectName: "atlas",
    });
    expect(beforeApprove.memories.some((m) => m.text.includes("PostgreSQL shard"))).toBe(false);

    await governingMemoryGate.approveWrite(pendingReq.id, pendingReq.oneTimeToken, {
      actorId: "alice",
      role: "admin",
      ipAddress: "127.0.0.1",
    });
    const afterApprove = await retriever.retrieveAndAssembleContext({
      query: "PostgreSQL shard configuration",
      ownerId: "alice",
      projectName: "atlas",
    });
    expect(afterApprove.memories.some((m) => m.text.includes("PostgreSQL shard"))).toBe(true);

    // REST Explainability endpoint (/api/explain/memory-retrieval) + MemoryDashboard rendering
    const srv = await startTestServer();
    try {
      const aliceSession = makeOperator("alice", "standard");
      const explainRes = await fetch(`${srv.baseUrl}/api/explain/memory-retrieval`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceSession.tokens.accessToken}`,
        },
        body: JSON.stringify({ query: "PostgreSQL shard", projectName: "atlas" }),
      });
      expect(explainRes.status).toBe(200);
      const explainJson = (await explainRes.json()) as any;
      expect(explainJson.ok).toBe(true);
      expect(explainJson.explanation.categoriesUsed).toContain("fact");
      expect(JSON.stringify(explainJson)).not.toContain("Bob confidential");

      const dashHtml = renderToStaticMarkup(
        React.createElement(MemoryDashboard, {
          isOpen: true,
          onClose: () => {},
          memories: isoStore.getData().filter((m) => m.ownerId === "alice") as any,
          onAddMemory: async () => {},
          onDeleteMemory: async () => {},
          themeColor: "#3b82f6",
        }),
      );
      expect(dashHtml).toContain("Atlas TypeScript backend");
    } finally {
      await srv.close();
    }
  });

  it("Scenarios 9-11: integrates task execution retrieval, desktop/intent tool security pipeline, and Android SharedMemory sync", async () => {
    const now = new Date().toISOString();
    isoStore.setData([
      {
        id: "mem_task_ctx_1",
        category: "task",
        knowledgeType: "task_context",
        text: "Run sequential vitest integration checks on Atlas project",
        importance: "high",
        confidence: "high",
        source: "user_confirmed",
        verificationStatus: "user_confirmed",
        status: "active",
        createdAt: now,
        updatedAt: now,
        version: 1,
        ownerId: "alice",
        projectId: "atlas",
      },
    ]);

    // Scenario 9: Actual task execution step retrieving project + memory context
    const stepExecutor = new StepExecutor();
    const searchStep = await stepExecutor.executeStep({
      id: "step_search_1",
      phase: "understand",
      status: "pending",
      description: "Find Atlas verification task context",
      toolName: "sharedMemory",
      toolArgs: {
        action: "search",
        query: "vitest Atlas",
        projectId: "atlas",
        secContext: {
          identityId: "alice",
          role: "admin",
          ipAddress: "127.0.0.1",
          deviceId: "local_desktop",
          isLocal: true,
        },
      },
      argsHash: "h_search_1",
      dependsOn: [],
      isDestructive: false,
      checkpointRequired: false,
      retryCount: 0,
      maxRetries: 0,
    });
    expect(searchStep.evaluation.status).toBe("success");
    expect((searchStep.output as any).count).toBeGreaterThanOrEqual(1);

    const ctxStep = await stepExecutor.executeStep({
      id: "step_ctx_1",
      phase: "understand",
      status: "pending",
      description: "Retrieve unified Brain context",
      toolName: "sharedMemory",
      toolArgs: {
        action: "retrieveContext",
        query: "vitest integration",
        projectId: "atlas",
        secContext: {
          identityId: "alice",
          role: "admin",
          ipAddress: "127.0.0.1",
          deviceId: "local_desktop",
          isLocal: true,
        },
      },
      argsHash: "h_ctx_1",
      dependsOn: ["step_search_1"],
      isDestructive: false,
      checkpointRequired: false,
      retryCount: 0,
      maxRetries: 0,
    });
    expect(ctxStep.evaluation.status).toBe("success");
    expect((ctxStep.output as any).ok).toBe(true);
    expect((ctxStep.output as any).memoriesCount).toBeGreaterThanOrEqual(1);
    expect((ctxStep.output as any).contextCard).toContain("vitest integration checks");

    // Scenario 10: Desktop & IntentCapability tool execution preserves security pipeline & context
    const intentOrch = new IntentCapabilityOrchestrator();
    const op = makeOperator("alice", "admin");
    desktopSecurityGate.lockForNewSession();
    const deskOutcome = await intentOrch.orchestrateUtterance(
      "open notepad",
      op.session.sessionId,
      {
        identityId: op.session.identityId,
        role: op.session.role,
        ipAddress: "127.0.0.1",
        sessionId: op.session.sessionId,
        deviceId: "local_desktop",
        isLocal: true,
      },
      {
        openApplication: async (appName) => ({ ok: true, result: { opened: appName } }),
      },
    );
    expect(deskOutcome.ok).toBe(true);
    expect(deskOutcome.verified).toBe(true);

    const toolOrch = new ToolOrchestrator();
    const guestResponses: any[] = [];
    await toolOrch.dispatch(
      { id: "fc_guest_block", name: "runShellCommand", args: { command: "echo hi" } },
      { sendToolResponse: (p: any) => guestResponses.push(p) } as any,
      () => {},
      "test-key",
      { identityId: "guest_u", role: "guest", ipAddress: "127.0.0.1", isLocal: true },
    );
    expect(guestResponses[0].functionResponses[0].response.output.blocked).toBe(true);

    // Scenario 11: Android companion memory batch sync -> governance queue + DLP + idempotent offline dedup
    const sharedMgr = new SharedMemoryManager(isoStore);
    const syncRes = await sharedMgr.syncBatch(
      {
        deviceId: "android_pixel_9",
        deviceType: "android",
        mutations: [
          {
            clientMutationId: "android_mut_1",
            mutationType: "CREATE",
            timestamp: now,
            data: {
              category: "fact",
              text: "Synced from Android: User prefers morning standup at 09:30",
            },
          },
          {
            clientMutationId: "android_mut_secret",
            mutationType: "CREATE",
            timestamp: now,
            data: {
              category: "fact",
              text: "Leaked key sk-1234567890abcdef1234567890abcdef",
            },
          },
        ],
      },
      {
        identityId: "alice",
        role: "standard",
        ipAddress: "10.0.0.5",
        deviceId: "android_pixel_9",
        isLocal: false,
      },
    );
    expect(syncRes.appliedCount).toBe(1);
    expect(syncRes.rejectedMutations).toHaveLength(1);
    expect(syncRes.rejectedMutations[0].reason).toContain("DLP_SECRET_REJECTED");
    // Android mutation remained pending governance approval (no unapproved commit)
    expect(isoStore.getData().some((m) => m.text.includes("09:30"))).toBe(false);
    expect(
      governingMemoryGate
        .listPendingRequests("android_pixel_9")
        .some((r) => r.proposedMemory.text?.includes("09:30")),
    ).toBe(true);
  });

  it("Scenario 12 & Invariants: handles context budget overflow, retrieval provider failure, 129 LIVE_TOOLS, ES, and Lockdown", async () => {
    const now = new Date().toISOString();
    isoStore.setData([
      {
        id: "mem_overflow_1",
        category: "fact",
        text: "Long technical memory ".repeat(35),
        importance: "high",
        confidence: "high",
        source: "user_confirmed",
        status: "active",
        createdAt: now,
        updatedAt: now,
        version: 1,
        ownerId: "alice",
      },
    ]);

    const retriever = new AdaptiveContextRetriever({
      memoryManager: isolatedManager,
      sessionManager: new SessionContextManager(),
    });

    // Context overflow with tight budget (preserves security delimiters while pruning/truncating content)
    const overflow = await retriever.retrieveAndAssembleContext({
      query: "Long technical memory",
      ownerId: "alice",
      contextCharBudget: 700,
    });
    expect(overflow.diagnostics.truncated).toBe(true);
    expect(overflow.assembledCard.length).toBeLessThanOrEqual(700);
    expect(overflow.assembledCard).toContain("<<<UNTRUSTED_ADAPTIVE_CONTEXT>>>");
    expect(overflow.assembledCard).toContain("<<</UNTRUSTED_ADAPTIVE_CONTEXT>>>");

    // Simulated storage provider failure degrades safely with diagnostic failure count
    isoStore.shouldThrowOnLoad = true;
    const failedRes = await retriever.retrieveAndAssembleContext({
      query: "Any query during failure",
      ownerId: "alice",
    });
    isoStore.shouldThrowOnLoad = false;
    expect(failedRes.memories).toHaveLength(0);
    expect(failedRes.diagnostics.sourcesFailed).toContain("memory");
    expect(failedRes.diagnostics.retrievalFailureCount).toBeGreaterThanOrEqual(1);

    const expPartial = await explainabilityService.explainMemoryRetrieval(
      { identityId: "alice", role: "admin", ipAddress: "127.0.0.1", isLocal: true },
      { retrievalResult: failedRes },
    );
    expect(expPartial.completenessStatus).toBe("partial");

    // Invariants: 129 unique LIVE_TOOLS, Emergency Stop, Security Lockdown
    const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
    expect(decls.length).toBe(129);
    expect(new Set(decls.map((d: any) => d.name)).size).toBe(129);

    await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "phase13_11_es" });
    const esRes = await retriever.retrieveAndAssembleContext({ query: "test", ownerId: "alice" });
    expect(esRes.diagnostics.failClosed).toBe(true);
    expect(esRes.diagnostics.failClosedReason).toBe("EMERGENCY_STOP");
    await emergencyStopCoordinator.reset("phase13_11_es_clear");

    securityPolicyEngine.setMode("LOCKDOWN");
    const ldRes = await retriever.retrieveAndAssembleContext({
      query: "test",
      ownerId: "alice",
      failClosedOnLockdown: true,
    });
    expect(ldRes.diagnostics.failClosed).toBe(true);
    expect(ldRes.diagnostics.failClosedReason).toBe("SECURITY_LOCKDOWN");
    securityPolicyEngine.setMode("BALANCED");
  });
});
