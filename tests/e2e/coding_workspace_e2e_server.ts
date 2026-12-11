/**
 * Phase 16.7 Real Browser + Backend E2E Harness Server
 *
 * Serves the built Vite SPA (`dist/`) over Express alongside the full
 * authenticated MYRAA backend (`createHttpApp()` + `mountCompanionRoutes(app)`),
 * isolated inside a temporary `MYRAA_DATA_DIR` with a real TypeScript workspace.
 */

import http from "http";
import fs from "fs";
import path from "path";
import express from "express";

import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { projectStore } from "../../backend/projects/ProjectStore.ts";
import { governingMemoryGate, GoverningMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { ApprovalQueueStore } from "../../backend/companion/ApprovalQueueStore.ts";
import { memoryManager } from "../../backend/memory/MemoryManager.ts";
import { MemoryStore } from "../../backend/memory/MemoryStore.ts";
import { changeSetManager, codingMemoryService } from "../../backend/coding/index.ts";
import {
  knowledgeNodeStore,
  knowledgeEdgeStore,
  KnowledgeNodeStore,
  KnowledgeEdgeStore,
  KnowledgeGraphStore,
  KnowledgeEntityResolver,
  KnowledgeRelationshipResolver,
  KnowledgeGraphCoordinator,
  KnowledgeGraphCodingBridge,
} from "../../backend/knowledge/index.ts";
import { EmbeddingEngine } from "../../backend/knowledge/EmbeddingEngine.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { dataFile } from "../../backend/server_paths.ts";

async function main() {
  const dataDir = process.env.MYRAA_DATA_DIR || process.cwd();
  fs.mkdirSync(dataDir, { recursive: true });
  process.env.SORA_WORKSPACE_DIR = dataDir;

  const workspaceAlpha = path.join(dataDir, "workspaces", "proj_alpha_e2e");
  const workspaceBeta = path.join(dataDir, "workspaces", "proj_beta_e2e");
  fs.mkdirSync(path.join(workspaceAlpha, "src"), { recursive: true });
  fs.mkdirSync(path.join(workspaceBeta, "src"), { recursive: true });

  fs.writeFileSync(
    path.join(workspaceAlpha, "package.json"),
    JSON.stringify(
      {
        name: "proj-alpha-e2e",
        version: "1.0.0",
        dependencies: { react: "^19.0.0", typescript: "^5.0.0" },
        devDependencies: { vitest: "^3.1.0" },
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(workspaceAlpha, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          noEmit: true,
          target: "ES2022",
          module: "ESNext",
          strict: true,
        },
        include: ["src/**/*"],
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(workspaceAlpha, "src", "math.ts"),
    "export function add(a: number, b: number): number {\n  return a - b;\n}\n",
    "utf8",
  );

  // Offline deterministic embeddings for memory recall
  const eeProto = EmbeddingEngine.prototype as any;
  eeProto.getMode = function () {
    return "deterministic_fallback";
  };
  eeProto.embedBatch = async function (texts: string[]) {
    this._lastCallUsedFallback = true;
    return (texts || []).map((t: string) => this.generateDeterministicVector(t));
  };

  // Seed isolated projects in ProjectStore
  await projectStore.save({
    activeProjectId: "proj_alpha_e2e",
    projects: [
      {
        id: "proj_alpha_e2e",
        name: "ProjAlphaCoding",
        rootPath: workspaceAlpha,
        type: "node_typescript",
        primaryLanguage: "TypeScript",
        frameworks: ["React", "TypeScript"],
        summary: "Phase 16.7 primary coding E2E project",
        ownerId: "local_operator",
        status: "active",
        tasks: [],
      } as any,
      {
        id: "proj_beta_e2e",
        name: "ProjBetaIsolated",
        rootPath: workspaceBeta,
        type: "node_typescript",
        primaryLanguage: "TypeScript",
        frameworks: [],
        summary: "Isolated project owned by bob_other",
        ownerId: "bob_other",
        status: "active",
        tasks: [],
      } as any,
    ],
  });

  // Configure durable ChangeSet store inside MYRAA_DATA_DIR
  changeSetManager.configureStorePath(dataFile("coding_changesets.json"));

  const app = createHttpApp();
  mountCompanionRoutes(app);

  const distDir = path.resolve(process.cwd(), "dist");
  app.use(express.static(distDir));

  // E2E inspection endpoint
  app.get("/_e2e/inspect", async (req, res) => {
    try {
      const memories = await memoryManager.load();
      const pending = governingMemoryGate.listRequests({ status: "pending" });
      const approved = governingMemoryGate.listRequests({ status: "approved" });

      let restartRecovery: any = null;
      if (req.query.verifyRestart === "true") {
        const freshGate = new GoverningMemoryGate(undefined, {
          queueStore: new ApprovalQueueStore(),
        });
        const recoveredRequests = freshGate.listRequests({ status: "all" });

        const freshNodes = new KnowledgeNodeStore();
        const freshEdges = new KnowledgeEdgeStore();
        const freshKgStore = new KnowledgeGraphStore(dataFile("knowledge_graph.json"), freshNodes, freshEdges);
        const freshKgCoord = new KnowledgeGraphCoordinator(
          freshKgStore,
          new KnowledgeEntityResolver(freshNodes),
          new KnowledgeRelationshipResolver(freshEdges, freshNodes),
        );
        const kgLoaded = await freshKgCoord.initialize();
        const freshBridge = new KnowledgeGraphCodingBridge(
          freshNodes,
          new KnowledgeRelationshipResolver(freshEdges, freshNodes),
          freshEdges,
        );
        const scopedBob = freshBridge.queryScopedCodingContext({
          projectId: "proj_alpha_e2e",
          ownerId: "bob_other",
        });

        const freshMemStore = new MemoryStore();
        const freshMemories = await freshMemStore.load();

        restartRecovery = {
          gateRequestsCount: recoveredRequests.length,
          kgNodeCount: kgLoaded.nodeCount,
          kgEdgeCount: kgLoaded.edgeCount,
          bobIsolatedFromAlphaKgCount: scopedBob.nodes.length,
          memoriesCount: freshMemories.length,
        };
      }

      const scopedBobMem = await codingMemoryService.retrieveScopedCodingMemory({
        projectId: "proj_alpha_e2e",
        ownerId: "bob_other",
      });

      res.json({
        workspaceAlpha,
        mathTsContent: fs.readFileSync(path.join(workspaceAlpha, "src", "math.ts"), "utf8"),
        memoriesCount: memories.length,
        memories: memories.map((m) => ({
          id: m.id,
          text: m.text,
          ownerId: m.ownerId,
          projectId: m.projectId,
          verificationStatus: m.verificationStatus,
        })),
        bobIsolatedMemoriesCount: scopedBobMem.memories.length,
        kgNodesCount: knowledgeNodeStore.count,
        kgFixedByCount: knowledgeEdgeStore.findByRelationType("FIXED_BY").length,
        kgVerifiedByCount: knowledgeEdgeStore.findByRelationType("VERIFIED_BY").length,
        gatePendingCount: pending.length,
        gateApprovedCount: approved.length,
        changeSetsCount: changeSetManager.listChangeSets().length,
        restartRecovery,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  app.post("/_e2e/control", async (req, res) => {
    try {
      const { action } = req.body || {};
      if (action === "create_tokens") {
        const ro = identityAuthManager.createSession({
          identityId: "reader_ro",
          role: "read_only",
          ipAddress: "127.0.0.1",
          deviceId: "e2e_ro_device",
        });
        const bob = identityAuthManager.createSession({
          identityId: "bob_other",
          role: "standard",
          ipAddress: "127.0.0.1",
          deviceId: "e2e_bob_device",
        });
        return res.json({
          ok: true,
          readOnlyToken: ro.tokens.accessToken,
          bobToken: bob.tokens.accessToken,
        });
      }
      if (action === "inject_ts_error") {
        fs.writeFileSync(
          path.join(workspaceAlpha, "src", "math.ts"),
          "export function add(a: number, b: number): number {\n  const bad: string = a + b;\n  return bad;\n}\n",
          "utf8",
        );
        return res.json({ ok: true });
      }
      if (action === "restore_valid_ts") {
        fs.writeFileSync(
          path.join(workspaceAlpha, "src", "math.ts"),
          "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
          "utf8",
        );
        return res.json({ ok: true });
      }
      if (action === "emergency_stop_on") {
        await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "p167_e2e_security" });
        return res.json({ ok: true, emergencyStop: true });
      }
      if (action === "emergency_stop_off") {
        await emergencyStopCoordinator.reset("p167_e2e_security");
        return res.json({ ok: true, emergencyStop: false });
      }
      if (action === "lockdown_on") {
        securityPolicyEngine.setMode("LOCKDOWN");
        return res.json({ ok: true, mode: securityPolicyEngine.getMode() });
      }
      if (action === "lockdown_off") {
        securityPolicyEngine.setMode("BALANCED");
        return res.json({ ok: true, mode: securityPolicyEngine.getMode() });
      }
      res.status(400).json({ error: `Unknown control action: ${String(action)}` });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  app.get("*", (_req, res) => {
    res.sendFile(path.join(distDir, "index.html"));
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  process.stdout.write(JSON.stringify({ ready: true, port: addr.port, dataDir, workspaceAlpha }) + "\n");

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
