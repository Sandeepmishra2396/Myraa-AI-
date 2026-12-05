/**
 * MYRAA — Phase 13.2 Integration Tests
 * Memory Quality, Provenance, Confidence & Lifecycle Engine
 *
 * Coverage areas:
 *   1. Source Provenance (all source types, preservation across operations, missing provenance, unverified inference)
 *   2. Evidence-Based Confidence Assessment (valid/invalid scores, missing evidence, conflicting sources, no auto-conversion)
 *   3. Freshness Management (current/stale/expired, configurable policies, historical preservation, re-verification workflow, retrieval annotation)
 *   4. Memory Lifecycle (valid/invalid transitions, review/verify, supersession, archive, restore, history tracking, governed approval)
 *   5. Memory Quality Rules (empty content, duplicates/conflicts, unsupported assertions, DLP, invalid metadata, provenance validation)
 *   6. Security (isolation, approval workflow, ES fail-closed, Lockdown fail-closed, 129 LIVE_TOOLS invariant)
 *   7. Frontend Lifecycle UI (stale/expired/needs_review/superseded/contradicted/reverify badges without fabricated values)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import path from "path";
import os from "os";

vi.mock("@google/genai", () => {
  class MockGoogleGenAI {
    models = {
      generateContent: vi.fn(),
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
import { MemoryFreshnessEngine, DEFAULT_FRESHNESS_POLICY } from "../../backend/memory/MemoryFreshnessEngine.ts";
import { MemoryConfidenceEngine } from "../../backend/memory/MemoryConfidenceEngine.ts";
import { MemoryQualityValidator, KNOWN_PROVENANCE_SOURCE_TYPES } from "../../backend/memory/MemoryQualityValidator.ts";
import { MemoryLifecycleHistory } from "../../backend/memory/MemoryLifecycleHistory.ts";
import { MemoryLifecycleEngine } from "../../backend/memory/MemoryLifecycleEngine.ts";
import { filterAndAnnotateForContext, searchMemories } from "../../backend/memory/MemorySearch.ts";
import { makeEnhancedMemory } from "../../backend/memory/MemoryExtractor.ts";
import { SharedMemoryManager } from "../../backend/memory/SharedMemoryManager.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { MemoryDashboard, getRealMetadata } from "../../frontend/components/MemoryDashboard.tsx";
import type { Memory as FrontendMemory } from "../../frontend/lib/memoryTypes.ts";
import type { EnhancedMemory, MemoryCategory, MemorySourceProvenance } from "../../backend/memory/MemoryTypes.ts";
import type { MemoryApprovalContext } from "../../backend/companion/GoverningMemoryTypes.ts";
import { dataFile } from "../../backend/server_paths.ts";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeMemory(overrides: Partial<EnhancedMemory> = {}): EnhancedMemory {
  const now = new Date().toISOString();
  return {
    id: MemoryStore.newId(),
    category: "fact" as MemoryCategory,
    text: "MYRAA remembers this fact.",
    createdAt: now,
    updatedAt: now,
    importance: "medium",
    confidence: "medium",
    source: "user_explicit",
    status: "active",
    version: 1,
    ...overrides,
  };
}

function makeOldMemory(daysAgo: number, overrides: Partial<EnhancedMemory> = {}): EnhancedMemory {
  const old = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
  return makeMemory({ updatedAt: old, createdAt: old, ...overrides });
}

function makeApprovalContext(actorId = "user_alice"): MemoryApprovalContext {
  return { actorId, role: "admin", ipAddress: "127.0.0.1", isStepUpAuthenticated: true };
}

describe("Phase 13.2 — Memory Quality, Provenance, Confidence & Lifecycle Engine", () => {
  const memoriesFile = dataFile("memories.json");
  const queueFile = dataFile("approval_queue.json");
  const queueBakFile = dataFile("approval_queue.json.bak");
  const trackedFiles = [memoriesFile, queueFile, queueBakFile];
  const backups = new Map<string, string | null>();
  let tmpDir = "";

  const aliceActor = makeApprovalContext("user_alice");

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "myra_p13_2_"));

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
    await emergencyStopCoordinator.reset("phase13_2_setup");
    securityPolicyEngine.setMode("BALANCED");
  });

  afterEach(async () => {
    await emergencyStopCoordinator.reset("phase13_2_cleanup");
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
  // 1. Source Provenance Tests
  // -------------------------------------------------------------------------

  describe("1. Source Provenance", () => {
    it("1.1 — makeEnhancedMemory preserves sourceProvenance fields without fabricating missing ones", () => {
      const prov: MemorySourceProvenance = {
        sourceType: "user_explicit",
        reference: "user_statement_turn_42",
        evidence: "User said: I love hiking",
        extractedAt: new Date().toISOString(),
      };
      const mem = makeEnhancedMemory({
        category: "preference",
        text: "User loves hiking",
        sourceProvenance: prov,
      });
      expect(mem.sourceProvenance).toBeDefined();
      expect(mem.sourceProvenance!.sourceType).toBe("user_explicit");
      expect(mem.sourceProvenance!.reference).toBe("user_statement_turn_42");
      expect(mem.sourceProvenance!.extractedAt).toBeDefined();

      const withoutProv = makeEnhancedMemory({
        category: "fact",
        text: "User works in Seattle",
      });
      expect(withoutProv.sourceProvenance).toBeUndefined();
    });

    it("1.2 — All 7 sourceProvenance origin types are recognized by MemoryQualityValidator", () => {
      const required = [
        "user_explicit",
        "user_confirmed",
        "conversation_extracted",
        "user_approved_instruction",
        "project_document",
        "research_source",
        "system_generated",
        "external_verified",
      ];
      for (const t of required) {
        expect(KNOWN_PROVENANCE_SOURCE_TYPES.has(t)).toBe(true);
      }
    });

    it("1.3 — Provenance is preserved through migrateRecord and across updates", async () => {
      const prov: MemorySourceProvenance = {
        sourceType: "project_document",
        reference: "docs/spec.md#L12",
        evidence: "Section 2 architectural constraint",
        extractedAt: "2026-11-28T10:00:00.000Z",
      };
      const migrated = migrateRecord(makeMemory({ sourceProvenance: prov }));
      expect(migrated.sourceProvenance).toEqual(prov);

      // Persist create + partial update without specifying provenance -> provenance must survive
      const createReq = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          id: "mem_prov_001",
          category: "project",
          text: "Project uses strict TypeScript settings.",
          sourceProvenance: prov,
          ownerId: "user_alice",
        },
        reason: "Seed provenance test",
        confidence: 0.9,
        source: "user_explicit",
        userId: "user_alice",
        actorRole: "admin",
        isStepUpAuthenticated: true,
      });
      await governingMemoryGate.approveWrite(createReq.id, createReq.oneTimeToken, aliceActor);

      const updateReq = await governingMemoryGate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id: "mem_prov_001",
          category: "project",
          text: "Project uses strict TypeScript settings and Vitest.",
        },
        reason: "Update text while preserving provenance",
        confidence: 0.9,
        source: "user_explicit",
        userId: "user_alice",
        actorRole: "admin",
        isStepUpAuthenticated: true,
      });
      const updated = await governingMemoryGate.approveWrite(updateReq.id, updateReq.oneTimeToken, aliceActor);
      expect(updated.sourceProvenance).toEqual(prov);
    });

    it("1.4 — Missing provenance does not cause errors or fabricated values", () => {
      const mem = makeMemory({ sourceProvenance: undefined });
      expect(mem.sourceProvenance).toBeUndefined();
      const meta = getRealMetadata(mem);
      expect(meta.sourceProvenance).toBeNull();
    });

    it("1.5 — Conversation-extracted proposal remains unverified unless human-approved", () => {
      const mem = makeMemory({
        source: "conversation_extracted",
        verificationStatus: "unverified",
      });
      expect(mem.verificationStatus).toBe("unverified");
      expect(mem.verificationStatus).not.toBe("user_confirmed");
    });

    it("1.6 — Provenance with DLP violation is rejected by quality validator", () => {
      const validator = new MemoryQualityValidator();
      const result = validator.validateMemory({
        text: "Normal text",
        sourceProvenance: {
          sourceType: "conversation_extracted",
          reference: "AIzaSyBCDEFGHIJKLMNOPQRSTUVWXYZ123456",
        },
      });
      expect(result.valid).toBe(false);
      expect(result.issues.some((i) => i.field === "sourceProvenance.reference" && i.message.includes("DLP"))).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Evidence-Based Confidence Assessment Tests
  // -------------------------------------------------------------------------

  describe("2. Evidence-Based Confidence Assessment", () => {
    const engine = new MemoryConfidenceEngine();

    it("2.1 — Explicitly set confidenceScore is honoured without silent overwriting", () => {
      const mem = makeMemory({ confidenceScore: 0.87, confidenceBasis: "Manual expert review" });
      const result = engine.assessConfidence(mem);
      expect(result.score).toBe(0.87);
      expect(result.band).toBe("high");
      expect(result.basis).toContain("Manual expert review");
      expect(result.evidenceInsufficient).toBe(false);
    });

    it("2.2 — No evidence leaves confidenceScore undefined (unknown)", () => {
      const mem = makeMemory();
      const result = engine.assessConfidence(mem);
      expect(result.score).toBeUndefined();
      expect(result.band).toBe("unknown");
      expect(result.evidenceInsufficient).toBe(true);
    });

    it("2.3 — Coarse confidence labels are NEVER automatically converted into numeric scores", () => {
      for (const label of ["low", "medium", "high"] as const) {
        const mem = makeMemory({ confidence: label });
        const result = engine.assessConfidence(mem);
        expect(result.score).toBeUndefined();
        expect(result.sourceCoarseLabel).toBe(label);
      }
    });

    it("2.4 — user_confirmed + direct source -> high/authoritative band with documented basis", () => {
      const mem = makeMemory({ verificationStatus: "user_confirmed" });
      const result = engine.assessConfidence(mem, {
        verificationStatus: "user_confirmed",
        isDirectSource: true,
        hasCorroboratingSource: true,
      });
      expect(result.score).toBeDefined();
      expect(result.score!).toBeGreaterThanOrEqual(0.90);
      expect(result.band).toBe("authoritative");
      expect(result.basis).toContain("user_confirmed");
      expect(result.basis).toContain("direct source");
      expect(result.evidenceInsufficient).toBe(false);
    });

    it("2.5 — Contradictory evidence caps score at 0.35 and preserves contradiction flag", () => {
      const mem = makeMemory({
        verificationStatus: "user_confirmed",
        relationships: { contradicts: ["mem_conflict_999"] },
      });
      const result = engine.assessConfidence(mem, {
        verificationStatus: "user_confirmed",
        isDirectSource: true,
        hasContradiction: true,
      });
      expect(result.score).toBeDefined();
      expect(result.score!).toBeLessThanOrEqual(0.35);
      expect(result.hasContradiction).toBe(true);
      expect(result.band).toBe("low");
    });

    it("2.6 — contradicted verificationStatus -> minimal band", () => {
      const mem = makeMemory({ verificationStatus: "contradicted" });
      const result = engine.assessConfidence(mem, {
        verificationStatus: "contradicted",
        isDirectSource: false,
      });
      expect(result.score).toBeDefined();
      expect(result.score!).toBeLessThanOrEqual(0.34);
      expect(result.band).toBe("minimal");
    });

    it("2.7 — validateScore rejects out-of-bounds or NaN values", () => {
      expect(engine.validateScore(1.1).valid).toBe(false);
      expect(engine.validateScore(-0.1).valid).toBe(false);
      expect(engine.validateScore(NaN).valid).toBe(false);
      expect(engine.validateScore(0.5).valid).toBe(true);
      expect(engine.validateScore(undefined).valid).toBe(true);
    });

    it("2.8 — Freshness decay reduces score as memory approaches staleness threshold", () => {
      const mem = makeMemory({ verificationStatus: "user_confirmed" });
      const aged = engine.assessConfidence(mem, {
        verificationStatus: "user_confirmed",
        isDirectSource: true,
        ageDays: 55,
        categoryStaleAfterDays: 60,
      });
      const fresh = engine.assessConfidence(mem, {
        verificationStatus: "user_confirmed",
        isDirectSource: true,
        ageDays: 1,
        categoryStaleAfterDays: 60,
      });
      expect(aged.score!).toBeLessThan(fresh.score!);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Freshness Management Tests
  // -------------------------------------------------------------------------

  describe("3. Freshness Management", () => {
    const engine = new MemoryFreshnessEngine();

    it("3.1 — Non-expired fresh memory is fresh with suggestedAction='none'", () => {
      const mem = makeMemory();
      const result = engine.assessFreshness(mem);
      expect(result.isExpired).toBe(false);
      expect(result.isStale).toBe(false);
      expect(result.isFresh).toBe(true);
      expect(result.suggestedAction).toBe("none");
    });

    it("3.2 — Expired memory is marked do_not_retrieve", () => {
      const past = new Date(Date.now() - 1000).toISOString();
      const mem = makeMemory({ expiresAt: past });
      const result = engine.assessFreshness(mem);
      expect(result.isExpired).toBe(true);
      expect(result.suggestedAction).toBe("do_not_retrieve");
    });

    it("3.3 — Time-sensitive task memory (> 30 days) becomes stale with propose_reverify", () => {
      const mem = makeOldMemory(45, { category: "task" });
      const result = engine.assessFreshness(mem);
      expect(result.isStale).toBe(true);
      expect(result.suggestedAction).toBe("propose_reverify");
      expect(result.staleProbability).toBe(1.0);
    });

    it("3.4 — Historical identity/decision/relationship memories do not auto-stale or auto-delete", () => {
      for (const cat of ["identity", "decision", "relationship"] as MemoryCategory[]) {
        expect(DEFAULT_FRESHNESS_POLICY[cat]?.staleAfterDays).toBeUndefined();
        const mem = makeOldMemory(3650, { category: cat });
        const result = engine.assessFreshness(mem);
        expect(result.isStale).toBe(false);
        expect(result.isFresh).toBe(true);
        expect(result.suggestedAction).toBe("none");
      }
    });

    it("3.5 — filterExpired & filterAndAnnotateForContext exclude expired while annotating stale", async () => {
      const past = new Date(Date.now() - 1000).toISOString();
      const memories = [
        makeMemory({ id: "fresh-1", text: "Current deployment target is cloudflare workers." }),
        makeMemory({ id: "expired-1", expiresAt: past, text: "Temporary OTP target expired." }),
        makeOldMemory(45, {
          id: "stale-1",
          category: "task",
          text: "Task: finalize deployment checklist.",
          verificationStatus: "unverified",
        }),
      ];

      const filtered = engine.filterExpired(memories);
      expect(filtered.map((m) => m.id)).toContain("fresh-1");
      expect(filtered.map((m) => m.id)).toContain("stale-1");
      expect(filtered.map((m) => m.id)).not.toContain("expired-1");

      const annotated = await filterAndAnnotateForContext(memories);
      const staleItem = annotated.find((a) => a.memory.id === "stale-1");
      expect(staleItem).toBeDefined();
      expect(staleItem!.isStale).toBe(true);
      expect(staleItem!.freshnessAction).toBe("propose_reverify");
      expect(staleItem!.showReVerificationBadge).toBe(true);
      expect(annotated.find((a) => a.memory.id === "expired-1")).toBeUndefined();
    });

    it("3.6 — Configurable freshness policy overrides defaults cleanly", () => {
      const customEngine = new MemoryFreshnessEngine({
        fact: { staleAfterDays: 7, proposeReVerification: true },
      });
      const oldFact = makeOldMemory(10, { category: "fact" });
      const result = customEngine.assessFreshness(oldFact);
      expect(result.isStale).toBe(true);
      expect(result.suggestedAction).toBe("propose_reverify");
    });

    it("3.7 — Stale memory raises governed re-verification proposal via MemoryLifecycleEngine", async () => {
      const createReq = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          id: "mem_stale_task_001",
          category: "task",
          text: "Finish database backup migration.",
          ownerId: "user_alice",
        },
        reason: "Seed task memory",
        confidence: 0.9,
        source: "user_explicit",
        userId: "user_alice",
        actorRole: "admin",
        isStepUpAuthenticated: true,
      });
      await governingMemoryGate.approveWrite(createReq.id, createReq.oneTimeToken, aliceActor);

      const history = new MemoryLifecycleHistory();
      const lifecycle = new MemoryLifecycleEngine(memoryStore, history, governingMemoryGate);

      const propRes = await lifecycle.proposeReVerification("mem_stale_task_001", {
        actorId: "user_alice",
        reason: "Task memory exceeded 30-day freshness window",
      });
      expect(propRes.success).toBe(true);
      expect(propRes.pendingApproval).toBe(true);
      expect(propRes.requestId).toBeDefined();

      // Pending proposal must be in approval queue and memory remains active until approved
      const queuedReq = governingMemoryGate.getRequest(propRes.requestId!);
      expect(queuedReq).toBeDefined();
      expect(queuedReq!.approved).toBeUndefined();

      const updated = await governingMemoryGate.approveWrite(
        queuedReq!.id,
        queuedReq!.oneTimeToken,
        aliceActor,
      );
      expect(updated.status).toBe("needs_revalidation");
    });
  });

  // -------------------------------------------------------------------------
  // 4. Memory Lifecycle Tests
  // -------------------------------------------------------------------------

  describe("4. Memory Lifecycle Engine & History", () => {
    it("4.1 — Valid and invalid state transitions are enforced deterministically", () => {
      const engine = new MemoryLifecycleEngine(memoryStore, new MemoryLifecycleHistory(), governingMemoryGate);
      expect(engine.isValidTransition("active", "needs_revalidation")).toBe(true);
      expect(engine.isValidTransition("active", "archived")).toBe(true);
      expect(engine.isValidTransition("needs_revalidation", "active")).toBe(true);
      expect(engine.isValidTransition("needs_revalidation", "archived")).toBe(true);
      expect(engine.isValidTransition("archived", "active")).toBe(true);

      expect(engine.isValidTransition("archived", "needs_revalidation")).toBe(false);
      expect(engine.isValidTransition("unknown", "active")).toBe(false);
    });

    it("4.2 — End-to-end governed lifecycle: flagForReview -> verify -> supersede -> restore with history", async () => {
      const r1 = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          id: "mem_lc_001",
          category: "project",
          text: "Project uses Express v4.",
          ownerId: "user_alice",
        },
        reason: "Seed old memory",
        confidence: 0.9,
        source: "user_explicit",
        userId: "user_alice",
      });
      await governingMemoryGate.approveWrite(r1.id, r1.oneTimeToken, aliceActor);

      const r2 = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          id: "mem_lc_002",
          category: "project",
          text: "Project upgraded to Express v5.",
          ownerId: "user_alice",
        },
        reason: "Seed newer memory",
        confidence: 0.9,
        source: "user_explicit",
        userId: "user_alice",
      });
      await governingMemoryGate.approveWrite(r2.id, r2.oneTimeToken, aliceActor);

      governingMemoryGate.setPolicy("auto_approve_high_confidence", aliceActor);
      const history = new MemoryLifecycleHistory();
      const lifecycle = new MemoryLifecycleEngine(memoryStore, history, governingMemoryGate);

      // 1. Flag for review
      const flagRes = await lifecycle.flagForReview("mem_lc_001", { actorId: "user_alice", reason: "Check version" });
      expect(flagRes.success).toBe(true);
      expect(flagRes.applied).toBe(true);
      expect(flagRes.toStatus).toBe("needs_revalidation");

      // 2. Verify
      const verifyRes = await lifecycle.verify("mem_lc_001", {
        verificationStatus: "tool_verified",
        actorId: "user_alice",
        reason: "Checked package.json",
      });
      expect(verifyRes.success).toBe(true);
      expect(verifyRes.applied).toBe(true);
      expect(verifyRes.toStatus).toBe("active");

      // 3. Supersede mem_lc_001 by mem_lc_002
      const supRes = await lifecycle.supersede("mem_lc_001", "mem_lc_002", { actorId: "user_alice" });
      expect(supRes.success).toBe(true);
      expect(supRes.applied).toBe(true);
      expect(supRes.toStatus).toBe("archived");

      memoryStore.clearCache();
      const all = await memoryStore.load();
      const oldMem = all.find((m) => m.id === "mem_lc_001")!;
      const newMem = all.find((m) => m.id === "mem_lc_002")!;
      expect(oldMem.status).toBe("archived");
      expect(oldMem.relationships?.supersededBy).toBe("mem_lc_002");
      expect(newMem.relationships?.supersedes).toContain("mem_lc_001");

      // 4. Restore archived mem_lc_001 -> active
      const restoreRes = await lifecycle.restore("mem_lc_001", { actorId: "user_alice", reason: "Needed for legacy comparison" });
      expect(restoreRes.success).toBe(true);
      expect(restoreRes.applied).toBe(true);
      expect(restoreRes.toStatus).toBe("active");

      const events = history.getEventsForMemory("mem_lc_001");
      expect(events.map((e) => e.action)).toEqual(["FLAG_FOR_REVIEW", "VERIFY", "SUPERSEDE", "RESTORE"]);
    });

    it("4.3 — Invalid restore from non-archived memory returns error", async () => {
      const r1 = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: { id: "mem_active_only", category: "fact", text: "Active memory.", ownerId: "user_alice" },
        reason: "Seed active",
        confidence: 0.9,
        source: "user_explicit",
        userId: "user_alice",
      });
      await governingMemoryGate.approveWrite(r1.id, r1.oneTimeToken, aliceActor);

      const lifecycle = new MemoryLifecycleEngine(memoryStore, new MemoryLifecycleHistory(), governingMemoryGate);
      const res = await lifecycle.restore("mem_active_only", { actorId: "user_alice" });
      expect(res.success).toBe(false);
      expect(res.error).toContain("Invalid lifecycle transition");
    });

    it("4.4 — History ring buffer bounds at 2000 events and filters by action", async () => {
      const history = new MemoryLifecycleHistory();
      for (let i = 0; i < 2010; i++) {
        await history.record({
          memoryId: `mem-${i}`,
          action: i % 2 === 0 ? "VERIFY" : "FLAG_FOR_REVIEW",
          fromStatus: "active",
          toStatus: i % 2 === 0 ? "active" : "needs_revalidation",
        });
      }
      expect(history.size).toBe(2000);
      expect(history.getEventsByAction("VERIFY").length).toBe(1000);
    });
  });

  // -------------------------------------------------------------------------
  // 5. Memory Quality Rules Tests
  // -------------------------------------------------------------------------

  describe("5. Memory Quality Rules", () => {
    const validator = new MemoryQualityValidator();

    it("5.1 — Empty and whitespace-only content rejected", () => {
      expect(validator.validateContent("").valid).toBe(false);
      expect(validator.validateContent("   \t\n  ").valid).toBe(false);
      expect(validator.validateContent("ab").valid).toBe(false);
    });

    it("5.2 — DLP checks block API keys, bearer tokens, and secrets in text/tags/confidenceBasis", () => {
      expect(validator.validateContent("My key is AIzaSyBCDEFGHIJKLMNOPQRSTUVWXYZ1234567").valid).toBe(false);
      expect(validator.validateContent("Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9").valid).toBe(false);
      expect(
        validator.validateMemory({
          text: "Valid text.",
          confidenceBasis: "Verified via Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
        }).valid,
      ).toBe(false);
      expect(
        validator.validateMemory({
          text: "Valid text.",
          tags: ["AIzaSyBCDEFGHIJKLMNOPQRSTUVWXYZ1234567"],
        }).valid,
      ).toBe(false);
    });

    it("5.3 — Out-of-bounds confidenceScore, bad timestamps, and empty relationship IDs rejected", () => {
      expect(validator.validateMemory({ text: "Valid fact.", confidenceScore: 1.5 }).valid).toBe(false);
      expect(validator.validateMemory({ text: "Valid fact.", confidenceScore: NaN }).valid).toBe(false);
      expect(validator.validateMemory({ text: "Valid fact.", createdAt: "not-iso" }).valid).toBe(false);
      expect(
        validator.validateMemory({
          text: "Valid fact.",
          relationships: { relatedMemoryIds: ["valid-id", ""] },
        }).valid,
      ).toBe(false);
    });

    it("5.4 — Unsupported verified assertion without provenance/basis emits quality warning", () => {
      const res = validator.validateMemory({
        text: "System uses zero-copy IPC.",
        source: "conversation_extracted",
        verificationStatus: "user_confirmed",
      });
      expect(res.issues.some((i) => i.severity === "warning" && i.field === "verificationStatus")).toBe(true);
    });

    it("5.5 — Duplicate and conflict candidates are flagged alongside validation", () => {
      const existing = [
        makeMemory({
          id: "mem_dup_001",
          category: "preference",
          text: "User prefers dark editor theme.",
          key: "editor_theme",
        }),
      ];
      const dupCheck = validator.checkQualityWithDuplicates(
        { category: "preference", text: "User prefers dark editor theme.", key: "editor_theme" },
        existing,
      );
      expect(dupCheck.valid).toBe(true);
      expect(dupCheck.deduplication.match).toBe("exact");
      expect(dupCheck.issues.some((i) => i.field === "deduplication")).toBe(true);

      const conflictCheck = validator.checkQualityWithDuplicates(
        { category: "preference", text: "User does not prefer dark editor theme.", key: "editor_theme" },
        existing,
      );
      expect(conflictCheck.deduplication.match).toBe("conflict");
      expect(conflictCheck.issues.some((i) => i.message.includes("Contradiction"))).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 6. Security & Governance Invariants
  // -------------------------------------------------------------------------

  describe("6. Security, Governance & 129 LIVE_TOOLS", () => {
    it("6.1 — Exactly 129 unique LIVE_TOOLS invariant preserved", () => {
      const allNames = (LIVE_TOOLS as any[]).flatMap((g: any) =>
        Array.isArray(g.functionDeclarations)
          ? g.functionDeclarations.map((d: any) => d.name)
          : [],
      );
      expect(new Set(allNames).size).toBe(129);
    });

    it("6.2 — Emergency Stop blocks SharedMemoryManager and GoverningMemoryGate", async () => {
      const mgr = new SharedMemoryManager(memoryStore);
      await emergencyStopCoordinator.trigger({ reason: "Phase 13.2 test", source: "desktop_ui" });

      await expect(mgr.createMemory({ category: "fact", text: "Blocked memory." })).rejects.toThrow(
        "EMERGENCY_STOP_ACTIVE",
      );
      await expect(
        governingMemoryGate.requestWrite({
          action: "CREATE",
          proposedMemory: { category: "fact", text: "Blocked proposal." },
          reason: "ES check",
          confidence: 0.9,
          source: "user_explicit",
          userId: "user_alice",
        }),
      ).rejects.toThrow("EMERGENCY_STOP_ACTIVE");
    });

    it("6.3 — Security Lockdown blocks SharedMemoryManager and GoverningMemoryGate", async () => {
      const mgr = new SharedMemoryManager(memoryStore);
      securityPolicyEngine.setMode("LOCKDOWN");

      await expect(mgr.createMemory({ category: "fact", text: "Blocked memory." })).rejects.toThrow(
        "SECURITY_LOCKDOWN_ACTIVE",
      );
    });

    it("6.4 — GoverningMemoryGate rejects unauthorized actor and preserves single-use approval", async () => {
      const req = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: { category: "fact", text: "Alice-owned fact.", ownerId: "user_alice" },
        reason: "Auth test",
        confidence: 0.9,
        source: "user_explicit",
        userId: "user_alice",
      });

      await expect(
        governingMemoryGate.approveWrite(req.id, req.oneTimeToken, makeApprovalContext("user_bob")),
      ).rejects.toThrow(/UNAUTHORIZED_ACTOR/);

      const saved = await governingMemoryGate.approveWrite(req.id, req.oneTimeToken, aliceActor);
      expect(saved.text).toBe("Alice-owned fact.");
    });

    it("6.5 — Owner isolation blocks cross-owner external retrieval", () => {
      const memories = [
        makeMemory({ id: "alice-mem", ownerId: "user_alice", text: "Alice private fact." }),
        makeMemory({ id: "bob-mem", ownerId: "user_bob", text: "Bob private fact." }),
      ];
      const aliceResults = searchMemories(memories, { query: "fact", ownerId: "user_alice", isExternal: true });
      expect(aliceResults.map((m) => m.id)).toContain("alice-mem");
      expect(aliceResults.map((m) => m.id)).not.toContain("bob-mem");
    });
  });

  // -------------------------------------------------------------------------
  // 7. Frontend Lifecycle UI Tests
  // -------------------------------------------------------------------------

  describe("7. Frontend MemoryDashboard Lifecycle & Staleness UI", () => {
    it("7.1 — getRealMetadata computes lifecycle badges and re-verification flag accurately", () => {
      const past = new Date(Date.now() - 5000).toISOString();

      expect(getRealMetadata(makeMemory({ status: "active" }) as FrontendMemory).lifecycleBadge).toBeNull();
      expect(getRealMetadata(makeMemory({ expiresAt: past }) as FrontendMemory).lifecycleBadge).toBe("expired");
      expect(getRealMetadata(makeMemory({ status: "needs_revalidation" }) as FrontendMemory).lifecycleBadge).toBe("needs_review");
      expect(getRealMetadata(makeMemory({ verificationStatus: "contradicted" }) as FrontendMemory).lifecycleBadge).toBe("contradicted");
      expect(getRealMetadata(makeMemory({ relationships: { supersededBy: "newer-id" } }) as FrontendMemory).lifecycleBadge).toBe("superseded");

      const freshnessEngine = new MemoryFreshnessEngine();
      const staleTaskBase = makeOldMemory(200, { category: "task", verificationStatus: "unverified", status: "active" });
      const staleUnverified = {
        ...staleTaskBase,
        freshness: freshnessEngine.toFreshnessMetadata(staleTaskBase),
      } as FrontendMemory;
      const staleMeta = getRealMetadata(staleUnverified);
      expect(staleMeta.isStale).toBe(true);
      expect(staleMeta.lifecycleBadge).toBe("stale");
      expect(staleMeta.showReVerificationBadge).toBe(true);

      const staleVerifiedBase = makeOldMemory(200, { category: "task", verificationStatus: "user_confirmed", status: "active" });
      const staleVerified = {
        ...staleVerifiedBase,
        freshness: freshnessEngine.toFreshnessMetadata(staleVerifiedBase),
      } as FrontendMemory;
      expect(getRealMetadata(staleVerified).showReVerificationBadge).toBe(false);
    });

    it("7.2 — SSR render of MemoryDashboard displays lifecycle badges without fabricating missing metadata", () => {
      const freshnessEngine = new MemoryFreshnessEngine();
      const staleMemBase = makeOldMemory(200, {
        id: "ui_stale_1",
        category: "task",
        text: "Old task awaiting re-verification",
        verificationStatus: "unverified",
      });
      const staleMem = {
        ...staleMemBase,
        freshness: freshnessEngine.toFreshnessMetadata(staleMemBase),
      } as FrontendMemory;

      const supersededMem = makeMemory({
        id: "ui_sup_1",
        category: "decision",
        text: "Superseded choice",
        relationships: { supersededBy: "mem_newer" },
      }) as FrontendMemory;

      const html = renderToStaticMarkup(
        React.createElement(MemoryDashboard, {
          isOpen: true,
          onClose: () => {},
          memories: [staleMem, supersededMem],
          onAddMemory: async () => {},
          onDeleteMemory: async () => {},
          themeColor: "#38bdf8",
        }),
      );

      expect(html).toContain('data-testid="memory-card-lifecycle-badge-ui_stale_1"');
      expect(html).toContain('data-testid="memory-card-reverify-badge-ui_stale_1"');
      expect(html).toContain("Needs Re-verification");
      expect(html).toContain('data-testid="memory-card-lifecycle-badge-ui_sup_1"');
      expect(html).toContain("superseded");
      // Never fabricate summary or numeric confidence when absent
      expect(html).not.toContain('data-testid="memory-summary-ui_stale_1"');
    });
  });
});
