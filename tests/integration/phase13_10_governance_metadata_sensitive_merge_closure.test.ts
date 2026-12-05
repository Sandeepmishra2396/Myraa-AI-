/**
 * Phase 13.10 — Governance Metadata & Sensitive Merge Closure Tests
 *
 * Covers every closed gap from the Memory Governance Final Acceptance Audit:
 *  1. Complete proposal metadata (`memoryScope`, `projectId`, `confidenceBasis`,
 *     `verificationStatus`, `relationships`, `dedupHint`) across ToolOrchestrator,
 *     server_memory (ADD/UPDATE/REMOVE), REST endpoints, and GoverningMemoryGate
 *     with safe non-fabricating defaults.
 *  2. MemoryApprovalDashboard UI rendering for scope, project, confidence basis,
 *     verification status, related memories, duplicate/conflict warnings, missing-field
 *     graceful fallback, status labels, DLP filtering, and zero token/secret exposure.
 *  3. Sensitive merge protection including `command_pattern` across BOTH source and
 *     target records, category downgrade prevention, genuine server-verified step-up
 *     enforcement, AI self-approval blocking, audit logging, and 129 LIVE_TOOLS invariant.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const geminiState = vi.hoisted(() => ({
  transactions: [] as Array<Record<string, any>>,
}));

vi.mock("@google/genai", () => {
  return {
    GoogleGenAI: class MockGoogleGenAI {
      models = {
        generateContent: async () => ({
          text: JSON.stringify({ transactions: geminiState.transactions }),
        }),
      };
    },
    Type: {
      OBJECT: "OBJECT",
      ARRAY: "ARRAY",
      STRING: "STRING",
    },
  };
});

import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { ToolOrchestrator } from "../../backend/tools/ToolOrchestrator.ts";
import { processConversationSlice } from "../../backend/server_memory.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import * as MemoryPersistenceContext from "../../backend/memory/MemoryPersistenceContext.ts";
import { MemoryStore, memoryStore } from "../../backend/memory/MemoryStore.ts";
import { memoryManager } from "../../backend/memory/MemoryManager.ts";
import type { EnhancedMemory } from "../../backend/memory/MemoryTypes.ts";
import {
  MemoryApprovalDashboard,
  extractProposalDisplayMetadata,
  fetchPendingMemoryProposalsWorkflow,
  approveMemoryProposalWorkflow,
  verifyStepUpChallengeWorkflow,
  getProposalSensitivityLevel,
  getProposalStatusLabel,
  type PendingMemoryProposal,
} from "../../frontend/components/memory/MemoryApprovalDashboard.tsx";

class IsolatedMemoryStore extends MemoryStore {
  private _data: EnhancedMemory[] = [];
  setData(d: EnhancedMemory[]): void {
    this._data = d.map((x) => ({ ...x }));
  }
  getData(): EnhancedMemory[] {
    return this._data.map((x) => ({ ...x }));
  }
  override async load(): Promise<EnhancedMemory[]> {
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
    deviceId: ipAddress === "127.0.0.1" ? "local_desktop" : "remote_device",
  });
}

function makeRelativeFetch(baseUrl: string): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = raw.startsWith("/") ? `${baseUrl}${raw}` : raw;
    return fetch(url, init);
  };
}

describe("Phase 13.10 — Governance Metadata & Sensitive Merge Closure", () => {
  let isoStore: IsolatedMemoryStore;
  let origAdapterStore: any;
  let origLoadSpy: any;
  let origSaveSpy: any;

  beforeEach(async () => {
    geminiState.transactions = [];
    await emergencyStopCoordinator.reset("phase13_10_setup");
    securityPolicyEngine.setMode("BALANCED");
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "phase13_10_setup",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
    governingMemoryGate.clearAllRequests();
    identityAuthManager.resetForTesting();
    securityAuditLogger.resetForTesting();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();

    isoStore = new IsolatedMemoryStore();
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
    await emergencyStopCoordinator.reset("phase13_10_teardown");
    securityPolicyEngine.setMode("BALANCED");
    identityAuthManager.resetForTesting();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
  });

  it("1. populates and propagates non-fabricated metadata across ToolOrchestrator, server_memory, REST routes, and GoverningMemoryGate", async () => {
    // Seed an existing user_confirmed project memory in isolated store so UPDATE/conflict checks work without fabrication
    const now = new Date().toISOString();
    isoStore.setData([
      {
        id: "mem_existing_1",
        category: "decision",
        text: "Project Atlas deploys with Docker Compose and PostgreSQL 16",
        importance: "high",
        confidence: "high",
        source: "user_confirmed",
        status: "active",
        createdAt: now,
        updatedAt: now,
        version: 2,
        ownerId: "user_meta",
        projectId: "atlas-core",
        memoryScope: "project",
        confidenceBasis: "User confirmed production architecture note",
        verificationStatus: "user_confirmed",
      },
    ]);

    // A) Live tool invocation via ToolOrchestrator (saveCustomMemory)
    const toolOrchestrator = new ToolOrchestrator();
    const sentResponses: any[] = [];
    const mockSession: any = {
      sendToolResponse: (payload: any) => sentResponses.push(payload),
    };
    const op = makeOperator("user_meta", "admin");
    await toolOrchestrator.dispatch(
      {
        id: "fc_save_meta_1",
        name: "saveCustomMemory",
        args: {
          category: "project",
          text: "Atlas API gateway uses rate limiting on public endpoints",
          projectId: "atlas-core",
          relatedMemoryIds: ["mem_existing_1"],
        },
      },
      mockSession,
      () => {},
      "test-key",
      {
        identityId: op.session.identityId,
        role: op.session.role,
        ipAddress: "127.0.0.1",
        sessionId: op.session.sessionId,
        deviceId: "desktop_local",
        isLocal: true,
      },
    );

    expect(sentResponses).toHaveLength(1);
    const toolOut = sentResponses[0].functionResponses[0].response.output;
    expect(toolOut.status).toBe("pending_approval");
    const toolReq = governingMemoryGate.getRequest(toolOut.requestId)!;
    expect(toolReq.memoryScope).toBe("project");
    expect(toolReq.projectId).toBe("atlas-core");
    expect(toolReq.verificationStatus).toBe("unverified");
    expect(toolReq.confidenceBasis).toContain("saveCustomMemory");
    expect(toolReq.relationships?.relatedMemoryIds).toEqual(["mem_existing_1"]);
    expect((toolReq.proposedMemory as any).confidenceScore).toBeUndefined(); // Never fabricated

    // B) Conversation slice extraction (server_memory: ADD, UPDATE, REMOVE)
    geminiState.transactions = [
      {
        action: "ADD",
        id: "",
        category: "preference",
        text: "Prefers concise Markdown checklists in standup summaries",
        importance: "medium",
        confidence: "high",
      },
      {
        action: "UPDATE",
        id: "mem_existing_1",
        category: "decision",
        text: "Project Atlas deploys with Docker Compose, PostgreSQL 16, and Redis cache",
        importance: "high",
        confidence: "high",
      },
      {
        action: "REMOVE",
        id: "mem_existing_1",
        category: "decision",
        text: "Remove obsolete note",
      },
    ];

    const sliceResult = await processConversationSlice(
      "test-key",
      [
        { role: "user", text: "We added Redis cache to Atlas and I prefer concise checklists." },
        { role: "model", text: "Noted!" },
      ],
      { userId: "user_meta", provenance: "live_text_turn" },
    );
    expect(sliceResult).toBeNull(); // Pending only, zero direct writes

    const allPending = governingMemoryGate.listPendingRequests("user_meta");
    const addReq = allPending.find((r) => r.action === "CREATE" && r.provenance === "live_text_turn")!;
    const updReq = allPending.find((r) => r.action === "UPDATE" && r.provenance === "live_text_turn")!;
    const delReq = allPending.find((r) => r.action === "DELETE" && r.provenance === "live_text_turn")!;

    expect(addReq.memoryScope).toBe("owner");
    expect(addReq.verificationStatus).toBe("unverified");
    expect(addReq.confidenceBasis).toContain("Conversation slice extraction");

    expect(updReq.projectId).toBe("atlas-core");
    expect(updReq.memoryScope).toBe("project");
    expect(updReq.verificationStatus).toBe("user_confirmed");
    expect(updReq.confidenceBasis).toBe("User confirmed production architecture note");
    expect(updReq.relationships?.relatedMemoryIds).toContain("mem_existing_1");

    expect(delReq.projectId).toBe("atlas-core");
    expect(delReq.memoryScope).toBe("project");
    expect(delReq.relationships?.relatedMemoryIds).toContain("mem_existing_1");

    // C) Direct GoverningMemoryGate proposal with semantic conflict populates dedupHint safely
    const conflictReq = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        category: "decision",
        text: "Project Atlas does not use Docker Compose or PostgreSQL 16 anymore",
        projectId: "atlas-core",
      },
      reason: "Test conflict detection metadata",
      confidence: 0.7,
      source: "system_generated",
      userId: "user_meta",
      provenance: "phase13_10_conflict_test",
    });
    expect(conflictReq.memoryScope).toBe("project");
    expect(conflictReq.verificationStatus).toBe("unverified");
    expect(conflictReq.confidenceBasis).toContain("system_generated");
    expect(conflictReq.dedupHint).toBeDefined();
    expect(conflictReq.dedupHint?.matchedMemoryId).toBe("mem_existing_1");
    expect(conflictReq.dedupHint?.requiresHumanReview).toBe(true);
    expect((conflictReq.proposedMemory as any).confidenceScore).toBeUndefined();
  });

  it("2. renders full metadata and warnings in MemoryApprovalDashboard while safely handling missing fields and hiding secrets", async () => {
    const richProposal: PendingMemoryProposal = {
      id: "req_rich_1",
      requestedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      action: "UPDATE",
      proposedMemory: {
        id: "mem_1",
        category: "decision",
        text: "Adopt PostgreSQL 16 for Atlas storage",
        projectId: "atlas-core",
        memoryScope: "project",
        confidenceBasis: "Verified in architecture decision record #4",
        verificationStatus: "user_confirmed",
        relationships: {
          relatedMemoryIds: ["mem_rel_2"],
          supersedes: ["mem_old_1"],
        },
      },
      payloadHash: "abc123",
      reason: "Architecture update",
      confidence: 0.92,
      source: "user_explicit",
      userId: "user_ui",
      provenance: "ui_test",
      status: "pending_approval",
      memoryScope: "project",
      projectId: "atlas-core",
      confidenceBasis: "Verified in architecture decision record #4",
      verificationStatus: "user_confirmed",
      relationships: {
        relatedMemoryIds: ["mem_rel_2"],
        supersedes: ["mem_old_1"],
      },
      dedupHint: {
        match: "conflict",
        matchedMemoryId: "mem_old_1",
        similarityScore: 0.87,
        requiresHumanReview: true,
        reason: "Contradicts prior SQLite storage note.",
      },
    };

    const minimalExpiredProposal: PendingMemoryProposal = {
      id: "req_minimal_2",
      requestedAt: new Date(Date.now() - 200_000).toISOString(),
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
      action: "CREATE",
      proposedMemory: {
        category: "fact",
        text: "Legacy minimal proposal without extended fields",
      },
      payloadHash: "def456",
      reason: "Legacy payload",
      confidence: 0.5,
      source: "conversation_extracted",
      userId: "user_ui",
      provenance: "legacy_source",
    };

    const html = renderToStaticMarkup(
      React.createElement(MemoryApprovalDashboard, {
        initialProposals: [richProposal, minimalExpiredProposal],
      }),
    );

    // Rich metadata assertions
    expect(html).toContain("SCOPE: PROJECT");
    expect(html).toContain("PROJECT: atlas-core");
    expect(html).toContain("VERIFICATION: USER_CONFIRMED");
    expect(html).toContain("Verified in architecture decision record #4");
    expect(html).toContain("Related [mem_rel_2]");
    expect(html).toContain("Supersedes [mem_old_1]");
    expect(html).toContain("Potential Conflict Detected");
    expect(html).toContain("Match ID: mem_old_1");
    expect(html).toContain("Contradicts prior SQLite storage note.");

    // Missing-field safe fallback & status preservation assertions
    expect(html).toContain("SCOPE: OWNER");
    expect(html).toContain("VERIFICATION: UNVERIFIED");
    expect(html).toContain("None linked");
    expect(html).toContain("EXPIRED");
    expect(getProposalStatusLabel(minimalExpiredProposal)).toBe("expired");
    expect(extractProposalDisplayMetadata(minimalExpiredProposal).confidenceBasis).toContain("conversation_extracted");

    // REST /api/companion/memory/requests preserves DLP filtering & strips oneTimeToken
    const srv = await startTestServer();
    try {
      const op = makeOperator("user_api_meta", "admin");
      const created = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          category: "project",
          text: "Atlas repo lives at D:/projects/atlas",
          projectId: "atlas-core",
          memoryScope: "project",
          confidenceBasis: "Explicitly stated by owner",
          verificationStatus: "unverified",
        },
        reason: "API list metadata verification",
        confidence: 0.85,
        source: "user_explicit",
        userId: op.session.identityId,
        provenance: "api_list_check",
      });

      const fetched = await fetchPendingMemoryProposalsWorkflow({
        authHeaders: { Authorization: `Bearer ${op.tokens.accessToken}` },
        fetchFn: makeRelativeFetch(srv.baseUrl),
      });
      expect(fetched.ok).toBe(true);
      expect(fetched.proposals).toHaveLength(1);
      const item = fetched.proposals[0] as any;
      expect(item.oneTimeToken).toBeUndefined();
      expect(JSON.stringify(item)).not.toContain(created.oneTimeToken);
      expect(item.projectId).toBe("atlas-core");
      expect(item.memoryScope).toBe("project");
      expect(item.confidenceBasis).toBe("Explicitly stated by owner");
      expect(item.verificationStatus).toBe("unverified");

      // Also verify POST /api/memories and POST /api/companion/memory/propose propagate extended metadata
      const postRes = await fetch(`${srv.baseUrl}/api/memories`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${op.tokens.accessToken}` },
        body: JSON.stringify({
          category: "project",
          text: "Atlas uses CI pipeline workflows in GitHub Actions",
          projectId: "atlas-core",
          memoryScope: "project",
          confidenceBasis: "Direct CI config check",
          verificationStatus: "tool_verified",
          relationships: { relatedMemoryIds: ["mem_existing_1"] },
        }),
      });
      expect(postRes.status).toBe(202);
      const postJson = (await postRes.json()) as any;
      const postStoredReq = governingMemoryGate.getRequest(postJson.requestId)!;
      expect(postStoredReq.projectId).toBe("atlas-core");
      expect(postStoredReq.memoryScope).toBe("project");
      expect(postStoredReq.confidenceBasis).toBe("Direct CI config check");
      expect(postStoredReq.verificationStatus).toBe("tool_verified");
      expect(postStoredReq.relationships?.relatedMemoryIds).toEqual(["mem_existing_1"]);

      const proposeRes = await fetch(`${srv.baseUrl}/api/companion/memory/propose`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${op.tokens.accessToken}` },
        body: JSON.stringify({
          category: "decision",
          text: "Use Vitest sequential mode for integration suites",
          projectId: "atlas-core",
          memoryScope: "project",
          confidenceBasis: "Agreed during CI review",
          verificationStatus: "user_confirmed",
        }),
      });
      expect(proposeRes.status).toBe(202);
      const proposeJson = (await proposeRes.json()) as any;
      const proposeStoredReq = governingMemoryGate.getRequest(proposeJson.requestId)!;
      expect(proposeStoredReq.projectId).toBe("atlas-core");
      expect(proposeStoredReq.confidenceBasis).toBe("Agreed during CI review");
      expect(proposeStoredReq.verificationStatus).toBe("user_confirmed");
    } finally {
      await srv.close();
    }
  });

  it("3. protects command_pattern merges across source/target, blocks category downgrade, and enforces genuine step-up + audit records", async () => {
    const now = new Date().toISOString();
    const owner = makeOperator("merge_owner", "standard");
    const nonSensitiveTarget: EnhancedMemory = {
      id: "mem_target_fact",
      category: "fact",
      text: "Uses npm run test in workspace",
      importance: "medium",
      confidence: "high",
      source: "user_confirmed",
      status: "active",
      createdAt: now,
      updatedAt: now,
      version: 1,
      ownerId: owner.session.identityId,
      projectId: "sora-ai",
    };
    const cmdPatternSource: EnhancedMemory = {
      id: "mem_source_cmd",
      category: "command_pattern" as any,
      text: "Frequent deployment command pattern runs privileged scripts",
      importance: "high",
      confidence: "high",
      source: "system_generated",
      status: "active",
      createdAt: now,
      updatedAt: now,
      version: 1,
      ownerId: owner.session.identityId,
      projectId: "sora-ai",
    };
    isoStore.setData([nonSensitiveTarget, cmdPatternSource]);

    // A) MemoryManager.mergeMemory promotes non-sensitive target + command_pattern source -> command_pattern
    const mergePreview = await memoryManager.mergeMemory(nonSensitiveTarget.id, cmdPatternSource.id);
    expect(mergePreview).toBeDefined();
    expect(mergePreview?.category).toBe("command_pattern");
    const mergeReqId = (mergePreview as any).pendingRequestId as string;
    const mergeReq = governingMemoryGate.getRequest(mergeReqId)!;
    expect(mergeReq.proposedMemory.category).toBe("command_pattern");

    // UI sensitivity helper recognizes command_pattern as SENSITIVE_STEP_UP_REQUIRED
    expect(getProposalSensitivityLevel(mergeReq as any)).toBe("SENSITIVE_STEP_UP_REQUIRED");

    // Approval without step-up fails closed
    await expect(
      governingMemoryGate.approveWrite(mergeReqId, mergeReq.oneTimeToken, {
        actorId: owner.session.identityId,
        role: "standard",
        ipAddress: "127.0.0.1",
        isStepUpAuthenticated: false,
      }),
    ).rejects.toThrow(/STEP_UP_REQUIRED/);

    // Also verify target=command_pattern + source=fact preserves command_pattern & blocks downgrade
    const reverseMergePreview = await memoryManager.mergeMemory(cmdPatternSource.id, nonSensitiveTarget.id);
    expect(reverseMergePreview?.category).toBe("command_pattern");

    // Verify ApprovedMemoryPersistenceAdapter rejects forged MERGE/UPDATE category downgrade even with minted proof
    const forgedDowngradeReq: any = {
      id: "req_forged_downgrade",
      requestedAt: now,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      action: "UPDATE",
      proposedMemory: {
        id: cmdPatternSource.id,
        category: "fact",
        text: "Forged downgrade payload",
      },
      payloadHash: governingMemoryGate.computePayloadHash({
        id: cmdPatternSource.id,
        category: "fact",
        text: "Forged downgrade payload",
      }),
      reason: "Forged adapter downgrade test",
      confidence: 0.9,
      source: "user_explicit",
      userId: owner.session.identityId,
      provenance: "forged_test",
      oneTimeToken: "tok",
    };
    const forgedProof = (governingMemoryGate as any)._mintGovernanceProof(forgedDowngradeReq);
    await expect(
      approvedMemoryPersistenceAdapter.commitApproved(forgedDowngradeReq, forgedProof, {
        approverActorId: owner.session.identityId,
      }),
    ).rejects.toThrow(/CATEGORY_DOWNGRADE_FORBIDDEN/);

    // B) Direct requestWrite downgrade attempt (non-sensitive category on command_pattern merge) is blocked & audited
    await expect(
      governingMemoryGate.requestWrite({
        action: "MERGE",
        proposedMemory: {
          id: nonSensitiveTarget.id,
          mergeSourceId: cmdPatternSource.id,
          category: "fact",
          text: "Attempted downgrade merge",
        } as any,
        reason: "Downgrade test",
        confidence: 0.9,
        source: "system_generated",
        userId: owner.session.identityId,
        provenance: "downgrade_probe",
      }),
    ).rejects.toThrow(/CATEGORY_DOWNGRADE_FORBIDDEN/);

    // Same for target=command_pattern, source=fact downgrade attempt on UPDATE
    await expect(
      governingMemoryGate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id: cmdPatternSource.id,
          category: "fact",
          text: "Downgrade update",
        },
        reason: "Update downgrade test",
        confidence: 0.9,
        source: "system_generated",
        userId: owner.session.identityId,
        provenance: "update_downgrade_probe",
        expectedVersion: 1,
      }),
    ).rejects.toThrow(/CATEGORY_DOWNGRADE_FORBIDDEN/);

    // C) Direct MERGE omitting category still detects command_pattern on mergeSourceId and enforces REST step-up
    const omittedCatMerge = await governingMemoryGate.requestWrite({
      action: "MERGE",
      proposedMemory: {
        id: nonSensitiveTarget.id,
        mergeSourceId: cmdPatternSource.id,
        text: "Merged workflow command details",
      } as any,
      reason: "Omitted category sensitive source merge",
      confidence: 0.85,
      source: "user_explicit",
      userId: owner.session.identityId,
      provenance: "omitted_cat_merge",
      expectedVersion: 1,
    });
    expect(omittedCatMerge.proposedMemory.category).toBe("command_pattern");

    // AI self-approval must always fail even with token & claimed admin role
    await expect(
      governingMemoryGate.approveWrite(omittedCatMerge.id, omittedCatMerge.oneTimeToken, {
        actorId: "ai",
        role: "admin",
        ipAddress: "127.0.0.1",
        isStepUpAuthenticated: true,
      }),
    ).rejects.toThrow(/UNAUTHORIZED_AI_SELF_APPROVAL/);

    // Unauthorized cross-user approval fails closed
    const intruder = makeOperator("intruder_user", "admin");
    await expect(
      governingMemoryGate.approveWrite(omittedCatMerge.id, omittedCatMerge.oneTimeToken, {
        actorId: intruder.session.identityId,
        role: "admin",
        ipAddress: "127.0.0.1",
        isStepUpAuthenticated: true,
      }),
    ).rejects.toThrow(/UNAUTHORIZED_ACTOR/);

    // Genuine REST server-verified step-up allows omittedCatMerge approval and preserves command_pattern
    const srv = await startTestServer();
    try {
      const relFetch = makeRelativeFetch(srv.baseUrl);
      const authHeaders = { Authorization: `Bearer ${owner.tokens.accessToken}` };

      const blocked = await approveMemoryProposalWorkflow({
        requestId: omittedCatMerge.id,
        authHeaders,
        fetchFn: relFetch,
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.stepUpRequired).toBe(true);
      expect(blocked.category).toBe("command_pattern");

      const realChallenge = (identityAuthManager as any)._stepUpChallenges.get(blocked.challengeId!);
      const verified = await verifyStepUpChallengeWorkflow({
        challengeId: blocked.challengeId!,
        pin: realChallenge.pin,
        authHeaders,
        fetchFn: relFetch,
      });
      expect(verified.ok).toBe(true);
      expect(verified.verified).toBe(true);

      const finalApproved = await approveMemoryProposalWorkflow({
        requestId: omittedCatMerge.id,
        authHeaders,
        fetchFn: relFetch,
      });
      expect(finalApproved.ok).toBe(true);
      expect(finalApproved.approved).toBe(true);

      const persisted = isoStore.getData();
      const mergedRec = persisted.find((m) => m.id === nonSensitiveTarget.id);
      expect(mergedRec?.category).toBe("command_pattern");
      expect(mergedRec?.relationships?.supersedes).toContain(cmdPatternSource.id);
    } finally {
      await srv.close();
    }

    // D) Audit ledger accurately recorded downgrade block, AI self-approval block, and confirmed write
    const events = securityAuditLogger.getCanonicalEvents(50);
    expect(events.some((e) => e.reason.includes("CATEGORY_DOWNGRADE_FORBIDDEN"))).toBe(true);
    expect(events.some((e) => e.reason.includes("UNAUTHORIZED_AI_SELF_APPROVAL"))).toBe(true);
    expect(events.some((e) => e.action === "STEP_UP_VERIFIED")).toBe(true);
    expect(events.some((e) => e.action === "TOOL_CONFIRMED" && e.reason.includes(omittedCatMerge.id))).toBe(true);
  });

  it("4. preserves 129 unique LIVE_TOOLS, Emergency Stop priority, and fail-closed Security Lockdown", async () => {
    const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
    const uniqueNames = new Set(decls.map((d: any) => d.name));
    expect(decls.length).toBe(129);
    expect(uniqueNames.size).toBe(129);

    await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "phase13_10_es_check" });
    await expect(
      governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: { category: "fact", text: "Should fail under ES" },
        reason: "ES test",
        confidence: 0.8,
        source: "user_explicit",
        userId: "user_es",
      }),
    ).rejects.toThrow(/EMERGENCY_STOP_ACTIVE/);
    await emergencyStopCoordinator.reset("phase13_10_es_clear");

    securityPolicyEngine.setMode("LOCKDOWN");
    await expect(
      governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: { category: "fact", text: "Should fail under Lockdown" },
        reason: "Lockdown test",
        confidence: 0.8,
        source: "user_explicit",
        userId: "user_lockdown",
      }),
    ).rejects.toThrow(/SECURITY_LOCKDOWN_ACTIVE/);
    securityPolicyEngine.setMode("BALANCED");
  });
});
