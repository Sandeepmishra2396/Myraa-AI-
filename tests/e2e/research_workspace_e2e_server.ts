/**
 * Phase 15.6 Real Browser + Backend E2E Harness Server
 *
 * Serves the real production Vite bundle (`dist/`) over Express alongside the
 * full authenticated MYRAA backend (`HttpGateway` + `mountCompanionRoutes`),
 * isolated cleanly inside a temporary `MYRAA_DATA_DIR`.
 *
 * Only outbound network web search (`multiSourceSearchEngine.search`) is stubbed
 * so E2E execution is offline-deterministic while running 100% of MYRAA's
 * extraction, verification, governance, persistence, KG sync, freshness, and UI.
 */

import http from "http";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import express from "express";

import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { multiSourceSearchEngine } from "../../backend/research/MultiSourceSearchEngine.ts";
import type { ResearchSource } from "../../backend/research/AdvancedResearchTypes.ts";
import { projectStore } from "../../backend/projects/ProjectStore.ts";
import { governingMemoryGate, GoverningMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { ApprovalQueueStore } from "../../backend/companion/ApprovalQueueStore.ts";
import { memoryManager } from "../../backend/memory/MemoryManager.ts";
import { MemoryStore, memoryStore } from "../../backend/memory/MemoryStore.ts";
import {
  knowledgeGraphCoordinator,
  knowledgeGraphStore,
  knowledgeNodeStore,
  knowledgeEdgeStore,
  KnowledgeNodeStore,
  KnowledgeEdgeStore,
  KnowledgeGraphStore,
  KnowledgeEntityResolver,
  KnowledgeRelationshipResolver,
  KnowledgeGraphCoordinator,
} from "../../backend/knowledge/index.ts";
import { EmbeddingEngine } from "../../backend/knowledge/EmbeddingEngine.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { dataFile } from "../../backend/server_paths.ts";

async function main() {
  const dataDir = process.env.MYRAA_DATA_DIR || process.cwd();
  fs.mkdirSync(dataDir, { recursive: true });

  // Use deterministic local embeddings in E2E harness (matches tests/setup/vitest_offline_embeddings.ts)
  const eeProto = EmbeddingEngine.prototype as any;
  eeProto.getMode = function () {
    return "deterministic_fallback";
  };
  eeProto.embedBatch = async function (texts: string[]) {
    this._lastCallUsedFallback = true;
    return (texts || []).map((t: string) => this.generateDeterministicVector(t));
  };

  // Seed ProjAlpha (owned by local_operator) & ProjBeta (owned by bob_other)
  await projectStore.save({
    activeProjectId: "proj_alpha_e2e",
    projects: [
      {
        id: "proj_alpha_e2e",
        name: "ProjAlpha",
        path: dataDir,
        ownerId: "local_operator",
        status: "active",
        summary: "Phase 15.6 E2E primary project for local_operator",
        techStack: ["React", "TypeScript"],
        phases: [],
        tasks: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as any,
      {
        id: "proj_beta_e2e",
        name: "ProjBeta",
        path: dataDir,
        ownerId: "bob_other",
        status: "active",
        summary: "Isolated project owned strictly by bob_other",
        techStack: ["Go"],
        phases: [],
        tasks: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as any,
    ],
  });

  // Deterministic outbound search stub (SSRF/network replacement only)
  (multiSourceSearchEngine as any).search = async (
    _urls: string[],
    _maxSources: number,
  ): Promise<ResearchSource[]> => {
    const now = Date.now();
    return [
      {
        id: "src_react_official",
        url: "https://react.dev/reference/react/useActionState",
        title: "useActionState Reference – React 19 Docs",
        type: "OFFICIAL_DOCUMENTATION",
        sanitizedContent: [
          "React 19 useActionState supports pending state management and server actions for form transitions.",
          "Calling useActionState requires passing an async reducer action and an initial state object.",
        ].join(" "),
        fetchedAt: now,
        publishedAt: "2026-10-15T00:00:00.000Z",
        detectedVersion: "19.0",
        reliability: {
          sourceType: "OFFICIAL_DOCUMENTATION",
          sourceAuthority: 0.96,
          recency: 0.94,
          specificity: 0.90,
          directEvidence: true,
          corroboration: 0.35,
          versionMatch: true,
          composite: 0.92,
          independence: 1.0,
          relevance: 0.95,
          canonicalUrl: "https://react.dev/reference/react/useActionState",
          publishedAt: "2026-10-15T00:00:00.000Z",
        },
        injectionDetected: false,
      },
      {
        id: "src_github_react",
        url: "https://github.com/facebook/react/releases/tag/v19.0.0",
        title: "React v19 Release Notes – GitHub",
        type: "OFFICIAL_GITHUB",
        sanitizedContent: [
          "React 19 introduces useActionState and async action transitions across client and server forms.",
          "useFormState is deprecated in favor of useActionState in React 19 releases.",
        ].join(" "),
        fetchedAt: now,
        publishedAt: "2026-10-16T00:00:00.000Z",
        detectedVersion: "19.0",
        reliability: {
          sourceType: "OFFICIAL_GITHUB",
          sourceAuthority: 0.93,
          recency: 0.92,
          specificity: 0.88,
          directEvidence: true,
          corroboration: 0.30,
          versionMatch: true,
          composite: 0.88,
          independence: 1.0,
          relevance: 0.91,
          canonicalUrl: "https://github.com/facebook/react/releases/tag/v19.0.0",
          publishedAt: "2026-10-16T00:00:00.000Z",
        },
        injectionDetected: false,
      },
      {
        id: "src_community_contradiction",
        url: "https://community-notes.example.org/react-forms",
        title: "Community Forum Discussion on React Form Hooks",
        type: "FORUM",
        sanitizedContent: [
          "Hypothesis: maybe useFormState never deprecated useActionState in legacy setups, or perhaps form actions fail silently without progressive enhancement.",
        ].join(" "),
        fetchedAt: now,
        publishedAt: "2026-09-01T00:00:00.000Z",
        reliability: {
          sourceType: "FORUM",
          sourceAuthority: 0.35,
          recency: 0.70,
          specificity: 0.45,
          directEvidence: false,
          corroboration: 0,
          versionMatch: false,
          composite: 0.41,
          independence: 1.0,
          relevance: 0.65,
          canonicalUrl: "https://community-notes.example.org/react-forms",
          publishedAt: "2026-09-01T00:00:00.000Z",
        },
        injectionDetected: false,
      },
    ];
  };

  // Helper endpoint app mounted on top of HttpGateway + companion routes
  const app = createHttpApp();
  mountCompanionRoutes(app);

  // Serve real built Vite SPA (dist/) before SPA fallback
  const distDir = path.resolve(process.cwd(), "dist");
  app.use(express.static(distDir));

  // E2E inspection endpoint
  app.get("/_e2e/inspect", async (req, res) => {
    try {
      const memories = await memoryManager.load();
      const pending = governingMemoryGate.listRequests({ status: "pending", knowledgeType: "research_knowledge" });
      const approved = governingMemoryGate.listRequests({ status: "approved", knowledgeType: "research_knowledge" });
      const rejected = governingMemoryGate.listRequests({ status: "rejected", knowledgeType: "research_knowledge" });

      let restartRecovery: any = null;
      if (req.query.verifyRestart === "true") {
        // Instantiate fresh instances reading persisted disk state
        const freshGate = new GoverningMemoryGate(undefined, {
          queueStore: new ApprovalQueueStore(),
        });
        const recoveredPending = freshGate.listRequests({ status: "all", knowledgeType: "research_knowledge" });

        const freshNodes = new KnowledgeNodeStore();
        const freshEdges = new KnowledgeEdgeStore();
        const freshKgStore = new KnowledgeGraphStore(dataFile("knowledge_graph.json"), freshNodes, freshEdges);
        const freshKgCoord = new KnowledgeGraphCoordinator(
          freshKgStore,
          new KnowledgeEntityResolver(freshNodes),
          new KnowledgeRelationshipResolver(freshEdges, freshNodes),
        );
        const kgLoaded = await freshKgCoord.initialize();

        const freshMemStore = new MemoryStore();
        const freshMemories = await freshMemStore.load();

        restartRecovery = {
          gateRequestsCount: recoveredPending.length,
          kgNodeCount: kgLoaded.nodeCount,
          kgEdgeCount: kgLoaded.edgeCount,
          kgHasResearchClaim: freshNodes.findByType("RESEARCH_CLAIM").length > 0,
          kgHasSource: freshNodes.findByType("SOURCE").length > 0,
          kgHasSupportedBy: freshEdges.findByRelationType("SUPPORTED_BY").length > 0,
          memoriesCount: freshMemories.length,
        };
      }

      res.json({
        memoriesCount: memories.length,
        memories: memories.map((m) => ({
          id: m.id,
          text: m.text,
          ownerId: m.ownerId,
          projectId: m.projectId,
          knowledgeType: m.knowledgeType,
          verificationStatus: m.verificationStatus,
          status: m.status,
          version: m.version,
        })),
        kgNodesCount: knowledgeNodeStore.count,
        kgResearchClaimCount: knowledgeNodeStore.findByType("RESEARCH_CLAIM").length,
        kgSourceCount: knowledgeNodeStore.findByType("SOURCE").length,
        kgSupportedByCount: knowledgeEdgeStore.findByRelationType("SUPPORTED_BY").length,
        kgContradictsCount: knowledgeEdgeStore.findByRelationType("CONTRADICTS").length,
        gatePendingCount: pending.length,
        gateApprovedCount: approved.length,
        gateRejectedCount: rejected.length,
        restartRecovery,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  // E2E state control (seed stale claim, toggle Emergency Stop / Lockdown, create RBAC test sessions)
  app.post("/_e2e/control", async (req, res) => {
    try {
      const { action } = req.body || {};
      if (action === "seed_stale_and_isolated") {
        const staleDate = new Date(Date.now() - 42 * 24 * 60 * 60 * 1000).toISOString();
        const existing = await memoryManager.load();
        const staleAlice = {
          id: "mem_e2e_stale_react",
          text: "React useActionState experimental beta hook requires unstable_ flag in React 18.",
          summary: "Stale React 18 hook claim",
          category: "fact" as const,
          knowledgeType: "research_knowledge" as const,
          verificationStatus: "tool_verified" as const,
          confidence: "high" as const,
          confidenceScore: 0.85,
          importance: "medium" as const,
          source: "imported" as const,
          status: "active" as const,
          ownerId: "local_operator",
          projectId: "ProjAlpha",
          memoryScope: "project" as const,
          version: 1,
          sourceProvenance: {
            sourceType: "imported" as const,
            reference: "https://react.dev/reference/react/useActionState",
          },
          structuredAttributes: {
            canonicalUrl: "https://react.dev/reference/react/useActionState",
            fetchedAt: staleDate,
          },
          createdAt: staleDate,
          updatedAt: staleDate,
          lastAccessedAt: staleDate,
          accessCount: 1,
          tags: ["research", "project:ProjAlpha"],
        };
        const isolatedBob = {
          id: "mem_e2e_bob_secret",
          text: "ProjBeta confidential Go service architecture secret owned by Bob.",
          summary: "Bob isolated research",
          category: "fact" as const,
          knowledgeType: "research_knowledge" as const,
          verificationStatus: "tool_verified" as const,
          confidence: "high" as const,
          confidenceScore: 0.90,
          importance: "high" as const,
          source: "imported" as const,
          status: "active" as const,
          ownerId: "bob_other",
          projectId: "ProjBeta",
          memoryScope: "project" as const,
          version: 1,
          sourceProvenance: {
            sourceType: "imported" as const,
            reference: "https://go.dev/doc/effective_go",
          },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          lastAccessedAt: new Date().toISOString(),
          accessCount: 1,
          tags: ["research", "project:ProjBeta"],
        };
        const nextList = [
          ...existing.filter((m) => m.id !== staleAlice.id && m.id !== isolatedBob.id),
          staleAlice,
          isolatedBob,
        ];
        await fs.promises.writeFile(
          dataFile("memories.json"),
          JSON.stringify(nextList, null, 2),
          "utf8",
        );
        memoryStore.clearCache();
        (memoryManager as any)._store?.clearCache?.();
        return res.json({ ok: true, seeded: [staleAlice.id, isolatedBob.id] });
      }
      if (action === "emergency_stop_on") {
        await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "e2e_security_test" });
        return res.json({ ok: true, emergencyStop: true });
      }
      if (action === "emergency_stop_off") {
        await emergencyStopCoordinator.reset("e2e_security_test");
        return res.json({ ok: true, emergencyStop: false });
      }
      if (action === "lockdown_on") {
        securityPolicyEngine.setMode("LOCKDOWN");
        return res.json({ ok: true, mode: "LOCKDOWN" });
      }
      if (action === "lockdown_off") {
        securityPolicyEngine.setMode("BALANCED");
        return res.json({ ok: true, mode: "BALANCED" });
      }
      if (action === "create_tokens") {
        const readOnly = identityAuthManager.createSession({
          identityId: "viewer_ro",
          role: "read_only",
          ipAddress: "127.0.0.1",
          deviceId: "e2e_device",
        });
        const bob = identityAuthManager.createSession({
          identityId: "bob_other",
          role: "standard",
          ipAddress: "127.0.0.1",
          deviceId: "e2e_device",
        });
        return res.json({
          readOnlyToken: readOnly.tokens.accessToken,
          bobToken: bob.tokens.accessToken,
        });
      }
      res.status(400).json({ error: `Unknown control action: ${action}` });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  // SPA fallback route for Chromium
  app.get("*", (_req, res) => {
    res.sendFile(path.join(distDir, "index.html"));
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  console.log(JSON.stringify({ ready: true, port, dataDir }));
}

main().catch((err) => {
  console.error("[E2E Server] Fatal startup error:", err);
  process.exit(1);
});
