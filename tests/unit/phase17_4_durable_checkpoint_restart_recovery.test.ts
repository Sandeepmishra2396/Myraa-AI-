import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import os from "os";
import path from "path";
import fs from "fs";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { dataFile } from "../../backend/server_paths.ts";
import { PlanStore, planStore } from "../../backend/planner/PlanStore.ts";
import { PlannerCoordinator, plannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";
import { TaskOrchestrator, taskOrchestrator, type OrchestratedTaskPlan } from "../../backend/planner/TaskOrchestrator.ts";
import { checkpointManager, hashArgs } from "../../backend/planner/CheckpointManager.ts";
import { stepExecutor } from "../../backend/planner/StepExecutor.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { projectStore } from "../../backend/projects/ProjectStore.ts";
import type { PlanStep } from "../../backend/planner/PlannerTypes.ts";

function makeStep(
  id: string,
  toolName: string,
  deps: string[] = [],
  isDestructive = false,
  toolArgs: Record<string, unknown> = {},
): PlanStep {
  const args = Object.keys(toolArgs).length > 0 ? toolArgs : { query: `q-${id}` };
  return {
    id,
    phase: isDestructive ? "modify" : "inspect",
    status: "pending",
    description: `Step ${id}`,
    toolName,
    toolArgs: args,
    argsHash: hashArgs(args),
    dependsOn: [...deps],
    isDestructive,
    checkpointRequired: isDestructive,
    retryCount: 0,
    maxRetries: isDestructive ? 0 : 3,
  };
}

describe("Phase 17.4 — Durable Checkpoint Persistence & Restart Recovery", () => {
  const createdPlanIds: string[] = [];
  let server: http.Server | null = null;
  let baseUrl = "";
  let tmpWorkspace: string;
  let origWorkspace: string | undefined;

  beforeEach(async () => {
    tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-p17-4-ws-"));
    origWorkspace = process.env.SORA_WORKSPACE_DIR;
    process.env.SORA_WORKSPACE_DIR = tmpWorkspace;

    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    checkpointManager.clearAll();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_4_setup");
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
      baseUrl = "";
    }
    for (const id of createdPlanIds.splice(0, createdPlanIds.length)) {
      await plannerCoordinator.deletePlan(id).catch(() => {});
    }
    checkpointManager.clearAll();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_4_teardown");
    }
    securityPolicyEngine.resetForTesting();

    if (origWorkspace === undefined) {
      delete process.env.SORA_WORKSPACE_DIR;
    } else {
      process.env.SORA_WORKSPACE_DIR = origWorkspace;
    }
    try {
      fs.rmSync(tmpWorkspace, { recursive: true, force: true });
    } catch {
      /* ignore cleanup error */
    }
  });

  // ── 1. Durable Checkpoint Persistence & Fail-Closed Restore ──────────────
  describe("1. Durable Checkpoint Persistence & Fail-Closed Restore", () => {
    it("persists sanitized checkpoint metadata without raw tokens/secrets and blocks replay after restart", async () => {
      const plan = await plannerCoordinator.createPlan("Update notes.md safely");
      createdPlanIds.push(plan.id);

      const modStep = plan.steps.find((s) => s.phase === "modify");
      expect(modStep).toBeDefined();

      // Inject secret-like text into feedback to ensure sanitizer scrubs persistence
      const cp = checkpointManager.issue(plan.id, modStep!, "high");
      plan.pendingCheckpointId = cp.id;
      checkpointManager.approve(
        cp.id,
        "Approved with sora_conf_deadbeef1234 and Bearer myraa_at_supersecret999",
        "op_admin_1",
      );
      checkpointManager.syncPlanPersistence(plan);

      // Consume the checkpoint in memory and persist consumed state
      const consumed = checkpointManager.consumeApproval(
        cp.id,
        modStep!.id,
        modStep!.toolName,
        modStep!.toolArgs,
        { planId: plan.id },
      );
      expect(consumed).toBe(true);
      checkpointManager.syncPlanPersistence(plan);
      await planStore.savePlanAtomic(plan, plan.version);

      // Verify raw persisted JSON on disk NEVER contains raw secrets, tokens, or argsSnapshot
      const rawDiskJson = fs.readFileSync(dataFile("agent_plans.json"), "utf-8");
      const parsedAll = JSON.parse(rawDiskJson.replace(/^\uFEFF/, "")) as any[];
      const persistedPlan = parsedAll.find((p) => p.id === plan.id);
      expect(persistedPlan).toBeDefined();
      expect(Array.isArray(persistedPlan.approvalCheckpoints)).toBe(true);
      expect(persistedPlan.approvalCheckpoints[0].status).toBe("consumed");
      expect(persistedPlan.approvalCheckpoints[0].approvedBy).toBe("op_admin_1");
      expect(persistedPlan.approvalCheckpoints[0].argsSnapshot).toBeUndefined();
      expect(persistedPlan.approvalCheckpoints[0].userFeedback).not.toContain("sora_conf_deadbeef1234");
      expect(persistedPlan.approvalCheckpoints[0].userFeedback).not.toContain("myraa_at_supersecret999");

      // Simulate process restart: wipe in-memory CheckpointManager & run startup restore
      checkpointManager.clearAll();
      expect(checkpointManager.get(cp.id)).toBeUndefined();

      const freshOrchestrator = new TaskOrchestrator(planStore);
      await freshOrchestrator.reconcilePlansOnStartup();

      const restoredCp = checkpointManager.get(cp.id);
      expect(restoredCp?.status).toBe("consumed");
      expect(
        checkpointManager.consumeApproval(cp.id, modStep!.id, modStep!.toolName, modStep!.toolArgs),
      ).toBe(false);
    });

    it("expires pre-restart unconsumed approved checkpoints on startup and quarantines waiting plans", async () => {
      const plan = await plannerCoordinator.createPlan("Update app.ts before crash");
      createdPlanIds.push(plan.id);
      const modStep = plan.steps.find((s) => s.phase === "modify")!;
      const cp = checkpointManager.issue(plan.id, modStep, "high");
      checkpointManager.approve(cp.id, "Approved right before crash", "op_admin_2");
      plan.status = "waiting_for_approval";
      plan.pendingCheckpointId = cp.id;
      checkpointManager.syncPlanPersistence(plan);
      await planStore.savePlanAtomic(plan, plan.version);

      // Simulate restart before StepExecutor could consume approval
      checkpointManager.clearAll();
      const restartedOrch = new TaskOrchestrator(planStore);
      const summary = await restartedOrch.reconcilePlansOnStartup();

      expect(summary.expiredCheckpoints).toBeGreaterThanOrEqual(1);
      expect(summary.recoveryRequiredPlanIds).toContain(plan.id);

      const postRestartCp = checkpointManager.get(cp.id);
      expect(postRestartCp?.status).toBe("expired");
      expect(
        checkpointManager.consumeApproval(cp.id, modStep.id, modStep.toolName, modStep.toolArgs),
      ).toBe(false);

      const reloaded = await planStore.getPlan(plan.id);
      expect(reloaded?.status).toBe("recovery_required");
      expect(reloaded?.pendingCheckpointId).toBeUndefined();

      // executePlan must NOT auto-resume quarantined plan
      const execOut = await plannerCoordinator.executePlan(plan.id);
      expect(execOut.status).toBe("recovery_required");
    });

    it("expires TTL-elapsed pending checkpoints fail-closed across restarts", async () => {
      const plan = await plannerCoordinator.createPlan("Modify README.md");
      createdPlanIds.push(plan.id);
      const modStep = plan.steps.find((s) => s.phase === "modify")!;
      const cp = checkpointManager.issue(plan.id, modStep, "high");
      cp.expiresAt = new Date(Date.now() - 60_000).toISOString(); // already expired
      plan.status = "waiting_for_approval";
      plan.pendingCheckpointId = cp.id;
      checkpointManager.syncPlanPersistence(plan);
      await planStore.savePlanAtomic(plan, plan.version);

      checkpointManager.clearAll();
      const restartedOrch = new TaskOrchestrator(planStore);
      const summary = await restartedOrch.reconcilePlansOnStartup();

      expect(summary.recoveryRequiredPlanIds).toContain(plan.id);
      expect(checkpointManager.get(cp.id)?.status).toBe("expired");
      const reloaded = await planStore.getPlan(plan.id);
      expect(reloaded?.status).toBe("recovery_required");
    });

    it("restores valid unexpired pending checkpoint without auto-approving and accepts fresh out-of-band confirmation", async () => {
      const plan = await plannerCoordinator.createPlan("Update notes.md after reboot", {
        ownerId: "p17_4_op",
        ownerRole: "standard",
      });
      createdPlanIds.push(plan.id);
      const modStep = plan.steps.find((s) => s.phase === "modify")!;
      const cp = checkpointManager.issue(plan.id, modStep, "high");
      plan.status = "waiting_for_approval";
      plan.pendingCheckpointId = cp.id;
      checkpointManager.syncPlanPersistence(plan);
      await planStore.savePlanAtomic(plan, plan.version);

      // Restart wipes memory and rotates process generation
      checkpointManager.clearAll();
      const restartedOrch = new TaskOrchestrator(planStore);
      await restartedOrch.reconcilePlansOnStartup();

      const restored = checkpointManager.get(cp.id);
      expect(restored?.status).toBe("pending");
      // Must NOT auto-execute or accept direct consumption before fresh human approval
      expect(
        checkpointManager.consumeApproval(cp.id, modStep.id, modStep.toolName, modStep.toolArgs),
      ).toBe(false);
      const waitPlan = await plannerCoordinator.executePlan(plan.id, {
        ownerId: "p17_4_op",
        callerRole: "standard",
      });
      expect(waitPlan.status).toBe("waiting_for_approval");

      // Fresh out-of-band human confirmation with boot-bound sora_conf_ succeeds via confirmCheckpoint
      const bootToken = securityPolicyEngine.generateConfirmationToken(
        "confirmCheckpoint",
        modStep.toolArgs,
        "p17_4_reboot_sess",
        {
          identityId: "p17_4_op",
          planId: plan.id,
          stepId: modStep.id,
          checkpointId: cp.id,
        },
      );
      const verifyRes = securityPolicyEngine.verifyAndConsumeConfirmation(
        bootToken,
        "confirmCheckpoint",
        modStep.toolArgs,
        "p17_4_reboot_sess",
        {
          requireSessionMatch: true,
          expectedIdentityId: "p17_4_op",
          expectedPlanId: plan.id,
          expectedStepId: modStep.id,
          expectedCheckpointId: cp.id,
          expectedTargetToolName: modStep.toolName,
          expectedToolArgs: modStep.toolArgs,
        },
      );
      expect(verifyRes.valid).toBe(true);
    });
  });

  // ── 2. Startup Reconciliation, Evidence Preservation & Corrupted Records ──
  describe("2. Startup Plan Reconciliation & Corrupted Persistence Defense", () => {
    it("reconciles orphaned running/verifying plans on startup without re-executing completed steps", async () => {
      const s1 = makeStep("s-inspect", "analyzeProject", [], false);
      s1.status = "completed";
      s1.completedAt = new Date().toISOString();
      s1.verificationStatus = "verified_success";

      const targetFile = path.join(tmpWorkspace, "crash_artifact.txt");
      const s2 = makeStep("s-modify", "writeCodeFile", ["s-inspect"], true, {
        path: targetFile,
        content: "hello",
      });
      s2.status = "in_progress";
      s2.startedAt = new Date(Date.now() - 5000).toISOString();

      const s3 = makeStep("s-report", "analyzeProject", ["s-modify"], false);

      const runningOrphan: OrchestratedTaskPlan = {
        id: "p17_4_orphan_running",
        ownerId: "p17_4_owner",
        goal: {
          id: "g_orphan_run",
          rawInput: "Modify crash_artifact.txt",
          objective: "Modify crash_artifact.txt",
          category: "feature",
          scope: { targetFiles: [targetFile], symbols: [], maxModifiableFiles: 1 },
          expectedOutcomes: [{ description: "File modified", verificationHint: "Exists" }],
          requiresModification: true,
          createdAt: new Date().toISOString(),
        },
        status: "running",
        activeStepId: "s-modify",
        steps: [s1, s2, s3],
        executionLog: [],
        artifacts: [],
        version: 1,
        checkpoints: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      createdPlanIds.push(runningOrphan.id);
      taskOrchestrator.createCheckpoint(runningOrphan, {
        stepId: "s-inspect",
        boundaryType: "post_verification",
      });
      await planStore.savePlan(runningOrphan);

      // Completed clean plan should remain completed on clean restart
      const cleanPlan = await plannerCoordinator.createPlan("Research system info");
      createdPlanIds.push(cleanPlan.id);
      await planStore.updatePlan(cleanPlan.id, { status: "completed" });

      // Simulate restart reconciliation (including concurrent startup invocation guard)
      const [sum1, sum2] = await Promise.all([
        taskOrchestrator.reconcilePlansOnStartup(),
        taskOrchestrator.reconcilePlansOnStartup(),
      ]);
      expect(sum1.recoveredPlans).toContain(runningOrphan.id);
      expect(sum1.recoveryRequiredPlanIds).toContain(runningOrphan.id);
      expect(sum2).toEqual(sum1);

      const afterStartup = await planStore.getPlan(runningOrphan.id);
      expect(afterStartup?.status).toBe("recovery_required");
      expect(afterStartup?.uncertainStepIds).toContain("s-modify");
      expect(afterStartup?.steps[0].status).toBe("completed"); // Preserved, never reset!
      expect(afterStartup?.steps[1].status).toBe("failed");
      expect(afterStartup?.steps[1].verificationStatus).toBe("outcome_unknown");

      // Completed clean plan untouched
      const afterClean = await planStore.getPlan(cleanPlan.id);
      expect(afterClean?.status).toBe("completed");

      // Create the expected file on disk to simulate side effect that actually succeeded before crash
      fs.writeFileSync(targetFile, "hello", "utf-8");

      // Explicit operator recovery with forceReconciliation verifies disk postcondition -> paused
      const rec = await plannerCoordinator.recoverPlan(runningOrphan.id, {
        forceReconciliation: true,
        callerIdentity: "p17_4_owner",
        callerRole: "standard",
      });
      expect(rec.recovered).toBe(true);
      expect(rec.plan?.status).toBe("paused");
      expect(rec.plan?.steps[1].status).toBe("completed");
      expect(rec.plan?.steps[1].verificationStatus).toBe("verified_success");

      // When resumed, Step 1 (s-inspect) and Step 2 (s-modify) must NOT be re-executed; only Step 3 runs!
      const executedStepIds: string[] = [];
      vi.spyOn(stepExecutor, "executeStep").mockImplementation(async (step) => {
        executedStepIds.push(step.id);
        return {
          output: { summary: "ok" },
          elapsedMs: 1,
          evaluation: { status: "success", score: 1, reason: "ok", suggestedAction: "proceed" },
        };
      });

      const resumed = await plannerCoordinator.resumePlan(runningOrphan.id, {
        ownerId: "p17_4_owner",
        callerRole: "standard",
      });
      expect(resumed.status).toBe("completed");
      expect(executedStepIds).toEqual(["s-report"]);
    });

    it("transitions interrupted verifying plan without report to outcome_unknown at startup", async () => {
      const s1 = makeStep("v-modify", "writeCodeFile", [], true, { path: "v.txt" });
      s1.status = "completed";
      s1.completedAt = new Date().toISOString();

      const verifyingOrphan: OrchestratedTaskPlan = {
        id: "p17_4_orphan_verifying",
        goal: {
          id: "g_verify",
          rawInput: "Modify v.txt",
          objective: "Modify v.txt",
          category: "feature",
          scope: { targetFiles: ["v.txt"], symbols: [], maxModifiableFiles: 1 },
          expectedOutcomes: [{ description: "Modified", verificationHint: "Check" }],
          requiresModification: true,
          createdAt: new Date().toISOString(),
        },
        status: "verifying",
        steps: [s1],
        executionLog: [],
        artifacts: [],
        version: 2,
        checkpoints: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      createdPlanIds.push(verifyingOrphan.id);
      await planStore.savePlan(verifyingOrphan);

      const summary = await taskOrchestrator.reconcilePlansOnStartup();
      expect(summary.recoveredPlans).toContain(verifyingOrphan.id);
      const reloaded = await planStore.getPlan(verifyingOrphan.id);
      expect(reloaded?.status).toBe("outcome_unknown");
      expect(reloaded?.uncertainStepIds).toContain("v-modify");
    });

    it("rejects corrupted version inversions and tampered persisted approvalCheckpoint hashes", async () => {
      const plan = await plannerCoordinator.createPlan("Update tampered.txt");
      createdPlanIds.push(plan.id);
      const modStep = plan.steps.find((s) => s.phase === "modify")!;
      const cp = checkpointManager.issue(plan.id, modStep, "high");
      plan.pendingCheckpointId = cp.id;
      checkpointManager.syncPlanPersistence(plan);

      // Tamper the persisted argsHash on disk
      plan.approvalCheckpoints![0].argsHash = "0000tamperedhash0000";
      await planStore.savePlan(plan);

      checkpointManager.clearAll();
      const rec = await taskOrchestrator.recoverPlan(plan.id);
      expect(rec.recovered).toBe(false);
      expect(rec.reason).toContain("CHECKPOINT_INTEGRITY_COMPROMISED");

      // Version inversion tampering (latest checkpoint version > plan.version)
      const invPlan = await plannerCoordinator.createPlan("Research version inversion check");
      createdPlanIds.push(invPlan.id);
      (invPlan as OrchestratedTaskPlan).checkpoints!.push({
        id: "ck_future",
        planId: invPlan.id,
        version: 999,
        boundaryType: "post_verification",
        completedStepIds: [],
        pendingStepIds: [invPlan.steps[0].id],
        verifiedStepOutcomes: {},
        uncertainStepIds: [],
        createdAt: new Date().toISOString(),
        auditCorrelationId: "corr_future",
      });
      await planStore.savePlan(invPlan);

      const recInv = await taskOrchestrator.recoverPlan(invPlan.id);
      expect(recInv.recovered).toBe(false);
      expect(recInv.reason).toContain("CHECKPOINT_INTEGRITY_COMPROMISED");
    });

    it("prevents concurrent duplicate recoverPlan execution on the same planId", async () => {
      const plan = await plannerCoordinator.createPlan("Research concurrent recovery lock");
      createdPlanIds.push(plan.id);

      const origGetPlan = planStore.getPlan.bind(planStore);
      let releaseFirstRead!: () => void;
      const firstReadGate = new Promise<void>((r) => {
        releaseFirstRead = r;
      });
      let firstCall = true;
      vi.spyOn(planStore, "getPlan").mockImplementation(async (id) => {
        if (id === plan.id && firstCall) {
          firstCall = false;
          await firstReadGate;
        }
        return origGetPlan(id);
      });

      const p1 = taskOrchestrator.recoverPlan(plan.id);
      const p2 = taskOrchestrator.recoverPlan(plan.id);
      releaseFirstRead();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.recovered).toBe(true);
      expect(r2.recovered).toBe(false);
      expect(r2.reason).toContain("RECOVERY_IN_PROGRESS");
    });
  });

  // ── 3. Authenticated Recovery API, Isolation & Security Gates ─────────────
  describe("3. POST /api/planner/plans/:id/recover Security & Isolation", () => {
    it("enforces auth, RBAC, owner/project isolation, Emergency Stop & Lockdown on /recover", async () => {
      const app = createHttpApp();
      await new Promise<void>((resolve) => {
        server = app.listen(0, "127.0.0.1", () => {
          const addr = server!.address() as any;
          baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });

      const mkHeaders = (id: string, role: "admin" | "standard" | "read_only" | "guest") => {
        const s = identityAuthManager.createSession({
          deviceId: `dev_${id}`,
          identityId: id,
          role,
          ipAddress: "127.0.0.1",
          userAgent: "vitest-p17-4",
        });
        return {
          "Content-Type": "application/json",
          Authorization: `Bearer ${s.tokens.accessToken}`,
        };
      };

      const adminHeaders = mkHeaders("p17_4_admin", "admin");
      const ownerHeaders = mkHeaders("p17_4_owner", "standard");
      const otherHeaders = mkHeaders("p17_4_other", "standard");
      const roHeaders = mkHeaders("p17_4_ro", "read_only");
      const guestHeaders = mkHeaders("p17_4_guest", "guest");

      const origProjects = await projectStore.load();
      const projA = {
        id: "proj-p17-4-alpha",
        name: "Phase17_4_Project_A",
        rootPath: tmpWorkspace,
        type: "node_typescript" as const,
        primaryLanguage: "TypeScript",
        frameworks: ["Express"],
        summary: "Phase 17.4 test project A",
        tasks: [],
      };
      const projB = {
        id: "proj-p17-4-beta",
        name: "Phase17_4_Project_B",
        rootPath: tmpWorkspace,
        type: "node_typescript" as const,
        primaryLanguage: "TypeScript",
        frameworks: ["Express"],
        summary: "Phase 17.4 test project B",
        tasks: [],
      };
      await projectStore.save({ activeProjectId: projA.id, projects: [projA, projB] });

      try {
        const targetFile = path.join(tmpWorkspace, "recovered_via_api.txt");
        const sMod = makeStep("mod-api", "writeCodeFile", [], true, {
          path: targetFile,
          content: "api_ok",
        });
        sMod.status = "in_progress";
        sMod.startedAt = new Date(Date.now() - 2000).toISOString();

        const plan: OrchestratedTaskPlan = {
          id: "p17_4_api_plan",
          ownerId: "p17_4_owner",
          ownerRole: "standard",
          projectId: projA.id,
          goal: {
            id: "g_api",
            rawInput: "Modify recovered_via_api.txt",
            objective: "Modify recovered_via_api.txt",
            category: "feature",
            scope: { targetFiles: [targetFile], symbols: [], maxModifiableFiles: 1 },
            expectedOutcomes: [{ description: "Modified", verificationHint: "Check" }],
            requiresModification: true,
            createdAt: new Date().toISOString(),
          },
          status: "running",
          activeStepId: "mod-api",
          steps: [sMod, makeStep("rep-api", "analyzeProject", ["mod-api"], false)],
          executionLog: [],
          artifacts: [],
          version: 1,
          checkpoints: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        createdPlanIds.push(plan.id);
        await planStore.savePlan(plan);

        // 1. Unauthenticated -> 401
        expect(
          (await fetch(`${baseUrl}/api/planner/plans/${plan.id}/recover`, { method: "POST" })).status,
        ).toBe(401);

        // 2. Guest & read_only -> 403
        expect(
          (
            await fetch(`${baseUrl}/api/planner/plans/${plan.id}/recover`, {
              method: "POST",
              headers: guestHeaders,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${baseUrl}/api/planner/plans/${plan.id}/recover`, {
              method: "POST",
              headers: roHeaders,
            })
          ).status,
        ).toBe(403);

        // 3. Cross-owner & cross-project -> 403
        expect(
          (
            await fetch(`${baseUrl}/api/planner/plans/${plan.id}/recover`, {
              method: "POST",
              headers: otherHeaders,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${baseUrl}/api/planner/plans/${plan.id}/recover`, {
              method: "POST",
              headers: ownerHeaders,
              body: JSON.stringify({ projectId: projB.id }),
            })
          ).status,
        ).toBe(403);

        // 4. Emergency Stop -> 503 & Security Lockdown -> 423
        await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "P17.4 ES test" });
        expect(
          (
            await fetch(`${baseUrl}/api/planner/plans/${plan.id}/recover`, {
              method: "POST",
              headers: ownerHeaders,
            })
          ).status,
        ).toBe(503);
        await emergencyStopCoordinator.reset("p17_4_es_clear");

        securityPolicyEngine.setMode("LOCKDOWN");
        expect(
          (
            await fetch(`${baseUrl}/api/planner/plans/${plan.id}/recover`, {
              method: "POST",
              headers: ownerHeaders,
            })
          ).status,
        ).toBe(423);
        securityPolicyEngine.setMode("BALANCED");

        // 5. Initial owner recovery without forceReconciliation reports unresolvedSteps & human intervention
        const initRecRes = await fetch(`${baseUrl}/api/planner/plans/${plan.id}/recover`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ projectId: projA.id }),
        });
        expect(initRecRes.status).toBe(200);
        const initBody = (await initRecRes.json()) as any;
        expect(initBody.recovered).toBe(true);
        expect(initBody.unresolvedSteps).toContain("mod-api");
        expect(initBody.requiresHumanIntervention).toBe(true);
        expect(initBody.status).toBe("paused");

        // 6. Standard user cannot grant continuation authorization on unverified dependencies -> 403
        const nonAdminCont = await fetch(`${baseUrl}/api/planner/plans/${plan.id}/recover`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({
            projectId: projA.id,
            forceReconciliation: true,
            authorizeContinuationSteps: ["rep-api"],
          }),
        });
        expect(nonAdminCont.status).toBe(403);

        // 7. Admin recovery with verified file on disk reconciles cleanly -> 200
        fs.writeFileSync(targetFile, "api_ok", "utf-8");
        const adminRec = await fetch(`${baseUrl}/api/planner/plans/${plan.id}/recover`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            projectId: projA.id,
            forceReconciliation: true,
          }),
        });
        expect(adminRec.status).toBe(200);
        const adminBody = (await adminRec.json()) as any;
        expect(adminBody.recovered).toBe(true);
        expect(adminBody.unresolvedSteps).toHaveLength(0);
        expect(adminBody.requiresHumanIntervention).toBe(false);

        // 8. Phase 17.3 cancel route preserved & exact 129 unique LIVE_TOOLS intact
        const cancelRes = await fetch(`${baseUrl}/api/planner/plans/${plan.id}/cancel`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ reason: "Cleanup cancel verify" }),
        });
        expect(cancelRes.status).toBe(200);
        expect(((await cancelRes.json()) as any).status).toBe("cancelled");

        const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
        expect(decls.length).toBe(129);
        expect(new Set(decls.map((d: any) => d.name)).size).toBe(129);
      } finally {
        await projectStore.save(origProjects);
        projectStore.clearCache();
      }
    });
  });
});
