/**
 * MYRAA — Phase 17.11: Final Agentic Architecture Acceptance Test Suite
 *
 * Executes all 14 cross-phase end-to-end acceptance scenarios + invariant checks
 * against the canonical TaskOrchestrator, PlannerCoordinator, PlanStore, CheckpointManager,
 * StepExecutor, ToolOrchestrator, CompletionVerifier, SelfCorrectionCoordinator,
 * ExplainabilityService, HttpGateway, and ControlPlaneApi client.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";

import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { LOCKDOWN_ALLOWLIST, securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { registerSafeRoot } from "../../backend/security/PermissionManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { ToolOrchestrator } from "../../backend/tools/ToolOrchestrator.ts";
import { plannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";
import { taskOrchestrator, type OrchestratedTaskPlan } from "../../backend/planner/TaskOrchestrator.ts";
import { planStore } from "../../backend/planner/PlanStore.ts";
import { checkpointManager, hashArgs } from "../../backend/planner/CheckpointManager.ts";
import { completionVerifier } from "../../backend/planner/CompletionVerifier.ts";
import { GoalParser } from "../../backend/planner/GoalParser.ts";
import { projectManager } from "../../backend/projects/ProjectManager.ts";
import { knowledgeManager } from "../../backend/knowledge/KnowledgeManager.ts";
import { projectStore } from "../../backend/projects/ProjectStore.ts";
import { changeSetManager } from "../../backend/coding/ChangeSetManager.ts";
import { selfCorrectionCoordinator } from "../../backend/recovery/SelfCorrectionCoordinator.ts";
import { explainabilityService } from "../../backend/explainability/ExplainabilityService.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import type { PlanStep } from "../../backend/planner/PlannerTypes.ts";
import { createControlPlaneApi } from "../../frontend/lib/controlPlaneClient.ts";
import { AgenticControlPlane } from "../../frontend/components/AgenticControlPlane.tsx";

function makeStep(
  id: string,
  toolName: string,
  deps: string[] = [],
  isDestructive = false,
  toolArgs: Record<string, unknown> = {},
  overrides: Partial<PlanStep> = {},
): PlanStep {
  return {
    id,
    phase: isDestructive ? "modify" : "inspect",
    status: "pending",
    description: `Acceptance step ${id}`,
    toolName,
    toolArgs,
    argsHash: hashArgs(toolArgs),
    dependsOn: [...deps],
    isDestructive,
    checkpointRequired: isDestructive,
    retryCount: 0,
    maxRetries: isDestructive ? 0 : 2,
    ...overrides,
  };
}

describe("Phase 17.11 — Final Agentic Architecture Acceptance", () => {
  const createdPlanIds: string[] = [];
  let server: http.Server | null = null;
  let baseUrl = "";
  let tmpRoot: string;
  let tmpWs: string;
  let origDataDir: string | undefined;
  let origWsDir: string | undefined;
  let origProjectsSnapshot: any;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-p1711-"));
    const tmpData = path.join(tmpRoot, "data");
    tmpWs = path.join(tmpRoot, "ws");
    fs.mkdirSync(tmpData, { recursive: true });
    fs.mkdirSync(tmpWs, { recursive: true });
    registerSafeRoot(tmpRoot);

    origDataDir = process.env.SORA_DATA_DIR;
    origWsDir = process.env.SORA_WORKSPACE_DIR;
    process.env.SORA_DATA_DIR = tmpData;
    process.env.SORA_WORKSPACE_DIR = tmpWs;

    origProjectsSnapshot = await projectStore.load();
    await projectStore.save({
      activeProjectId: "proj_acc",
      projects: [
        ...(origProjectsSnapshot.projects || []),
        {
          id: "proj_acc",
          name: "Phase17_11_Acceptance",
          rootPath: tmpWs,
          type: "node_typescript",
          primaryLanguage: "TypeScript",
          frameworks: ["Express"],
          summary: "Acceptance test project",
          tasks: [],
        },
      ],
    });
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    securityPolicyEngine.setMode("BALANCED");
    checkpointManager.clearAll();
    selfCorrectionCoordinator.reset();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_11_setup");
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
    selfCorrectionCoordinator.reset();
    securityPolicyEngine.resetForTesting();
    securityPolicyEngine.setMode("BALANCED");
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_11_cleanup");
    }
    await projectStore.save(origProjectsSnapshot);
    projectStore.clearCache();

    if (origDataDir === undefined) delete process.env.SORA_DATA_DIR;
    else process.env.SORA_DATA_DIR = origDataDir;
    if (origWsDir === undefined) delete process.env.SORA_WORKSPACE_DIR;
    else process.env.SORA_WORKSPACE_DIR = origWsDir;

    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  // ── Scenario 1 & 2: Read-Only Completion + Complex DAG & Bounded Parallel Waves ──
  it("Scenarios 1 & 2: executes simple read-only goal and complex DAG with bounded parallel read-only waves + serialized modification behind human approval", async () => {
    // Scenario 1: Simple read-only goal -> real CompletionVerifier + Explainability
    vi.spyOn(projectManager, "analyzeProject").mockResolvedValue({
      summary: "Workspace inspected cleanly",
      architectureMap: { nodes: [] },
    } as any);
    vi.spyOn(projectManager, "searchCode").mockResolvedValue({ matches: ["src/index.ts"], summary: "Found" } as any);
    vi.spyOn(projectManager, "getGitStatus").mockResolvedValue({ branch: "main", clean: true } as any);

    const roPlan = await plannerCoordinator.createPlan("Analyze project repository structure", {
      ownerId: "acc_owner",
      ownerRole: "standard",
      projectId: "proj_acc",
    });
    createdPlanIds.push(roPlan.id);

    const executedRo = await plannerCoordinator.executePlan(roPlan.id, {
      ownerId: "acc_owner",
      callerRole: "standard",
      projectId: "proj_acc",
    });
    expect(executedRo.status).toBe("completed");
    expect(executedRo.consistencyStatus).toBe("CONSISTENT");

    const roExp = await explainabilityService.explainPlanExecution(
      { identityId: "acc_owner", role: "standard", ipAddress: "127.0.0.1", isLocal: true },
      { planId: roPlan.id, projectId: "proj_acc" },
    );
    expect(roExp.verificationSummary.verified).toBe(true);

    // Scenario 2 & 3: Complex multi-branch DAG with bounded parallel waves -> checkpoint wait -> real unified-diff ChangeSet modification
    const targetFile = path.join(tmpWs, "accepted_output.ts");
    fs.writeFileSync(targetFile, "export const phase17Accepted = false;\n", "utf8");
    const unifiedPatch = [
      "--- a/accepted_output.ts",
      "+++ b/accepted_output.ts",
      "@@ -1 +1 @@",
      "-export const phase17Accepted = false;",
      "+export const phase17Accepted = true;",
      "",
    ].join("\n");
    const cs = changeSetManager.createChangeSet({
      taskId: "acc_complex_dag",
      patch: unifiedPatch,
      files: ["accepted_output.ts"],
      risk: "MEDIUM",
      operations: ["file.applyPatch"],
      workspaceRoot: tmpWs,
      captureSnapshots: true,
    });

    const r1 = makeStep("r1", "analyzeProject", [], false, {});
    const r2 = makeStep("r2", "searchProjectCode", [], false, { query: "auth" });
    const r3 = makeStep("r3", "getProjectGitStatus", [], false, {});
    const cpStep: PlanStep = {
      id: "cp-gate",
      phase: "checkpoint",
      status: "pending",
      description: "Require human confirmation before applying ChangeSet",
      toolName: "_checkpoint",
      toolArgs: { impactLevel: "medium" },
      argsHash: hashArgs({ impactLevel: "medium" }),
      dependsOn: ["r1", "r2", "r3"],
      isDestructive: false,
      checkpointRequired: false,
      retryCount: 0,
      maxRetries: 0,
    };
    const mod = makeStep("m1", "writeCodeFile", ["cp-gate"], true, {
      workflowMode: "unified_diff_changeset",
      changeSetId: cs.changeSetId,
      patch: unifiedPatch,
      workspaceRoot: tmpWs,
      files: ["accepted_output.ts"],
      applyToDisk: true,
    });

    let activeReads = 0;
    let peakReads = 0;
    const delayed = async (val: any) => {
      activeReads++;
      peakReads = Math.max(peakReads, activeReads);
      await new Promise((r) => setTimeout(r, 40));
      activeReads--;
      return val;
    };
    vi.spyOn(projectManager, "analyzeProject").mockImplementation(() => delayed({ summary: "ok" }));
    vi.spyOn(projectManager, "searchCode").mockImplementation(() => delayed({ matches: [], summary: "ok" }));
    vi.spyOn(projectManager, "getGitStatus").mockImplementation(() => delayed({ branch: "main", clean: true }));

    const now = new Date().toISOString();
    const complexPlan: OrchestratedTaskPlan = {
      id: "acc_complex_dag",
      ownerId: "acc_owner",
      ownerRole: "standard",
      projectId: "proj_acc",
      goal: new GoalParser().parse("Inspect repository and write accepted_output.ts"),
      status: "created",
      steps: [r1, r2, r3, cpStep, mod],
      executionLog: [],
      artifacts: [],
      checkpoints: [],
      version: 1,
      budget: { maxSteps: 10, maxToolCalls: 20, maxWallClockMs: 30_000, maxRetriesPerPlan: 3, maxParallelSteps: 2 },
      createdAt: now,
      updatedAt: now,
    };
    createdPlanIds.push(complexPlan.id);
    await planStore.savePlanAtomic(complexPlan, 0);

    const waitingPlan = await plannerCoordinator.executePlan(complexPlan.id, {
      ownerId: "acc_owner",
      callerRole: "standard",
      projectId: "proj_acc",
    });
    expect(peakReads).toBeLessThanOrEqual(2);
    expect(peakReads).toBeGreaterThanOrEqual(2);
    expect(waitingPlan.status).toBe("waiting_for_approval");
    expect(waitingPlan.pendingCheckpointId).toBeTruthy();
    expect(waitingPlan.schedulingDecisions?.some((w) => w.waveMode === "parallel_readonly")).toBe(true);
    expect(fs.readFileSync(targetFile, "utf8")).toContain("phase17Accepted = false");

    // Scenario 4: Reject AI self-approval via confirmCheckpoint tool + replay + unauthorized owner
    const cpId = waitingPlan.pendingCheckpointId!;
    const toolResponses: any[] = [];
    const fakeSession = {
      sendToolResponse: (payload: any) => toolResponses.push(payload),
    } as any;
    const ownerSecCtx = {
      identityId: "acc_owner",
      role: "standard" as const,
      ipAddress: "127.0.0.1",
      sessionId: "sess_acc",
      isLocal: true,
      isStepUpAuthenticated: false,
    };
    await new ToolOrchestrator().dispatch(
      { id: "fc_ai_self", name: "confirmCheckpoint", args: { planId: complexPlan.id, checkpointId: cpId, approved: true } },
      fakeSession,
      () => {},
      "",
      ownerSecCtx,
    );
    expect(JSON.stringify(toolResponses)).toMatch(/AI_SELF_APPROVAL_BLOCKED/i);

    await expect(
      plannerCoordinator.confirmCheckpoint(complexPlan.id, cpId, true, "other", {
        ownerId: "intruder",
        callerRole: "standard",
        projectId: "proj_acc",
      }),
    ).rejects.toThrow(/PLAN_OWNERSHIP_DENIED|does not own/i);

    // Human out-of-band approval completes serialized modification on disk
    const finished = await plannerCoordinator.confirmCheckpoint(complexPlan.id, cpId, true, "Human verified", {
      ownerId: "acc_owner",
      callerRole: "standard",
      projectId: "proj_acc",
    });
    const m1Step = finished.steps.find((s) => s.id === "m1");
    expect(m1Step?.result?.error).toBeUndefined();
    expect(finished.status).toBe("completed");
    expect(fs.readFileSync(targetFile, "utf8")).toContain("phase17Accepted = true");

    // Replaying consumed checkpoint MUST fail closed
    await expect(
      plannerCoordinator.confirmCheckpoint(complexPlan.id, cpId, true, "Replay", {
        ownerId: "acc_owner",
        callerRole: "standard",
        projectId: "proj_acc",
      }),
    ).rejects.toThrow(/consumed|already/i);
  });

  // ── Scenario 5, 6, 7 & 8: Emergency Stop, Lockdown, Budget Exhaustion, Cancel & Late Overwrite Guard ──
  it("Scenarios 5, 6, 7 & 8: Emergency Stop aborts work, Lockdown fails closed, budget exhaustion stops dispatch, and cancel rejects late state writes", async () => {
    // Scenario 7: Budget exhaustion blocks dispatch & retries
    const s1 = makeStep("b1", "searchProjectCode", [], false, { query: "q1" });
    const s2 = makeStep("b2", "getProjectGitStatus", ["b1"], false, {});
    const now = new Date().toISOString();
    const budgetPlan: OrchestratedTaskPlan = {
      id: "acc_budget_plan",
      ownerId: "acc_owner",
      ownerRole: "standard",
      goal: new GoalParser().parse("Bounded budget check"),
      status: "created",
      steps: [s1, s2],
      executionLog: [],
      artifacts: [],
      checkpoints: [],
      version: 1,
      budget: { maxSteps: 5, maxToolCalls: 1, maxWallClockMs: 30_000, maxRetriesPerPlan: 0, maxParallelSteps: 2 },
      createdAt: now,
      updatedAt: now,
    };
    createdPlanIds.push(budgetPlan.id);
    await planStore.savePlanAtomic(budgetPlan, 0);
    vi.spyOn(projectManager, "searchCode").mockResolvedValue({ matches: [], summary: "ok" } as any);

    const exhausted = await plannerCoordinator.executePlan(budgetPlan.id, { ownerId: "acc_owner" });
    expect(exhausted.budgetUsage?.exhausted).toBe(true);
    expect(["failed", "outcome_unknown", "paused"]).toContain(exhausted.status);

    // Scenario 8: Cancel blocks late result overwrite via atomic version + transition guard
    const cStep = makeStep("c1", "analyzeProject", [], false, {});
    const cancelPlan: OrchestratedTaskPlan = {
      id: "acc_cancel_plan",
      ownerId: "acc_owner",
      ownerRole: "standard",
      goal: new GoalParser().parse("Cancel race check"),
      status: "running",
      steps: [cStep],
      executionLog: [],
      artifacts: [],
      checkpoints: [],
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    createdPlanIds.push(cancelPlan.id);
    await planStore.savePlanAtomic(cancelPlan, 0);
    const staleVer = cancelPlan.version!;

    const cancelled = await plannerCoordinator.cancelPlan(cancelPlan.id, "Operator aborted");
    expect(cancelled?.status).toBe("cancelled");

    // Stale writer attempting savePlanAtomic with old version MUST be rejected
    await expect(
      planStore.savePlanAtomic({ ...cancelPlan, status: "completed" }, staleVer),
    ).rejects.toThrow(/STALE_UPDATE_DETECTED/i);
    expect((await planStore.getPlan(cancelPlan.id))?.status).toBe("cancelled");

    // Scenario 5 & 6: Emergency Stop + Security Lockdown fail-closed
    const preStopPlan = await plannerCoordinator.createPlan("Inspect workspace before halt", { ownerId: "acc_owner" });
    createdPlanIds.push(preStopPlan.id);
    await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "Halt test" });
    await expect(plannerCoordinator.executePlan(preStopPlan.id, { ownerId: "acc_owner" })).rejects.toThrow(/EMERGENCY_STOP/i);

    await emergencyStopCoordinator.reset("acc_admin");
    securityPolicyEngine.setMode("LOCKDOWN");
    const lockedResponses: any[] = [];
    const lockedSession = {
      sendToolResponse: (payload: any) => lockedResponses.push(payload),
    } as any;
    await new ToolOrchestrator().dispatch(
      { id: "fc_locked", name: "writeCodeFile", args: { path: path.join(tmpWs, "x.ts"), content: "no" } },
      lockedSession,
      () => {},
      "",
      { identityId: "acc_owner", role: "standard", ipAddress: "127.0.0.1", sessionId: "s1", isLocal: true, isStepUpAuthenticated: true },
    );
    expect(JSON.stringify(lockedResponses)).toMatch(/LOCKDOWN|blocked/i);
    securityPolicyEngine.resetForTesting();
  });

  // ── Scenario 9 & 10: Restart Recovery Without Duplicate Destructive Execution + Real Recovery Executor ──
  it("Scenarios 9 & 10: restart reconciliation skips completed steps cleanly without resuming destructive work, and RealRecoveryExecutor requires verified postconditions", async () => {
    // Scenario 9: Restart recovery reconciles interrupted plan safely
    const doneStep = makeStep("s-done", "analyzeProject", [], false, {}, {
      status: "completed",
      verificationStatus: "verified_success",
      completedAt: new Date().toISOString(),
    });
    const interruptedDestructive = makeStep("s-int", "writeCodeFile", ["s-done"], true, {
      path: path.join(tmpWs, "never_reexec.ts"),
      content: "should not auto run",
    }, {
      status: "in_progress",
      startedAt: new Date(Date.now() - 5000).toISOString(),
    });
    const now = new Date().toISOString();
    const crashedPlan: OrchestratedTaskPlan = {
      id: "acc_restart_plan",
      ownerId: "acc_owner",
      ownerRole: "standard",
      projectId: "proj_acc",
      goal: new GoalParser().parse("Interrupted multi-step plan"),
      status: "running",
      activeStepId: "s-int",
      steps: [doneStep, interruptedDestructive],
      executionLog: [],
      artifacts: [],
      checkpoints: [],
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    createdPlanIds.push(crashedPlan.id);
    await planStore.savePlan(crashedPlan);

    const reconcile = await taskOrchestrator.reconcilePlansOnStartup();
    expect(reconcile.recoveredPlans).toContain(crashedPlan.id);
    const reconciledPlan = await planStore.getPlan(crashedPlan.id);
    expect(reconciledPlan?.steps.find((s) => s.id === "s-done")?.status).toBe("completed");
    expect(["recovery_required", "outcome_unknown", "failed"]).toContain(reconciledPlan?.status);
    expect(fs.existsSync(path.join(tmpWs, "never_reexec.ts"))).toBe(false);

    // Scenario 10: RealRecoveryExecutor fails on real tsc failure, succeeds only after genuine fix + verification
    const tsRepo = path.join(tmpRoot, "ts_acc");
    fs.mkdirSync(path.join(tsRepo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tsRepo, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src/**/*.ts"] }),
      "utf8",
    );
    const srcTs = path.join(tsRepo, "src", "math.ts");
    fs.writeFileSync(srcTs, `export function double(x: number): number { return "broken"; }\n`, "utf8");

    const failEvt = selfCorrectionCoordinator.handleFailure({
      planId: crashedPlan.id,
      stepId: "s-int",
      operation: "tsc --noEmit",
      stderr: "error TS2322",
      exitCode: 2,
    });
    const failExec = await selfCorrectionCoordinator.executeRecovery({
      failureId: failEvt.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      planId: crashedPlan.id,
      stepId: "s-int",
      workspaceRoot: tsRepo,
      checks: ["tsc"],
      operatorId: "acc_owner",
      projectId: "proj_acc",
    });
    expect(failExec.status).toBe("FAILED");
    expect(failExec.exitCode).not.toBe(0);

    // Fix the TypeScript error on disk -> re-run -> VERIFIED SUCCESS
    fs.writeFileSync(srcTs, `export function double(x: number): number { return x * 2; }\n`, "utf8");
    const failEvt2 = selfCorrectionCoordinator.handleFailure({
      planId: crashedPlan.id,
      stepId: "s-int",
      operation: "tsc --noEmit",
      stderr: "retry",
      exitCode: 2,
    });
    const passExec = await selfCorrectionCoordinator.executeRecovery({
      failureId: failEvt2.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      planId: crashedPlan.id,
      stepId: "s-int",
      workspaceRoot: tsRepo,
      checks: ["tsc"],
      operatorId: "acc_owner",
      projectId: "proj_acc",
    });
    expect(passExec.status).toBe("SUCCESS");
    expect(passExec.exitCode).toBe(0);
  });

  // ── Scenarios 11, 12, 13 & 14: Verification Integrity, Provenance, Redaction & Control Plane API/UI ──
  it("Scenarios 11, 12, 13 & 14: prevents false completion, separates LLM proposals from runtime facts, enforces isolation/redaction, and handles backend RBAC/conflict controls", async () => {
    const app = createHttpApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server!.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const mkAuth = (id: string, role: "admin" | "standard" | "read_only" | "guest") => {
      const s = identityAuthManager.createSession({
        deviceId: `dev_${id}`,
        identityId: id,
        role,
        ipAddress: "127.0.0.1",
        userAgent: "vitest-p17-11",
      });
      return () => ({ Authorization: `Bearer ${s.tokens.accessToken}` });
    };

    const ownerAuth = mkAuth("acc_owner_api", "standard");
    const otherAuth = mkAuth("acc_intruder_api", "standard");
    const roAuth = mkAuth("acc_ro_api", "read_only");

    const now = new Date().toISOString();
    const tamperedStep = makeStep("tamper-1", "writeCodeFile", [], true, { path: path.join(tmpWs, "x.ts"), content: "v1" }, {
      status: "completed",
      verificationStatus: "verified_success",
      completedAt: now,
    });
    tamperedStep.toolArgs = { path: path.join(tmpWs, "x.ts"), content: "TAMPERED_WITH_SECRET_sk-proj-LEAKEDKEY1234567890" };

    const brokenPlan: OrchestratedTaskPlan = {
      id: "acc_false_complete",
      ownerId: "acc_owner_api",
      ownerRole: "standard",
      projectId: "proj_alpha",
      goal: {
        ...new GoalParser().parse("Explain proposal vs facts with sk-proj-LEAKEDKEY1234567890"),
        objective: "Deploy cleanly with sora_conf_TOPSECRET_TOKEN_99",
      },
      status: "completed",
      steps: [tamperedStep],
      executionLog: [],
      artifacts: [],
      planningMetadata: { mode: "llm_assisted", groundedInWorkspace: true, criticApproved: true },
      budget: { maxCostTokens: 5000, maxSteps: 5, maxToolCalls: 10, maxWallClockMs: 30_000, maxRetriesPerPlan: 2, maxParallelSteps: 1 },
      budgetUsage: {
        stepsStarted: 1,
        stepsCompleted: 1,
        stepsFailed: 0,
        toolCalls: 1,
        retriesUsed: 0,
        elapsedWallClockMs: 120,
        maxObservedConcurrency: 1,
        costTelemetryStatus: "UNVERIFIED",
        exhausted: false,
      },
      checkpoints: [],
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    createdPlanIds.push(brokenPlan.id);
    await planStore.savePlan(brokenPlan);

    const ownerClient = createControlPlaneApi({ baseUrl, getAuthHeaders: ownerAuth });
    const otherClient = createControlPlaneApi({ baseUrl, getAuthHeaders: otherAuth });
    const roClient = createControlPlaneApi({ baseUrl, getAuthHeaders: roAuth });

    // Scenario 11 & 12: False completion blocked, argsHash conflict flagged, LLM proposal separated from runtime facts
    const verifyRes = await ownerClient.verifyPlanReadOnly(brokenPlan.id, "proj_alpha");
    expect(verifyRes.ok).toBe(true);
    if (verifyRes.ok) {
      expect(verifyRes.data.verified).toBe(false);
      expect(verifyRes.data.explanation.goalDecomposition.isLlmAssistedProposal).toBe(true);
      const goalFact = verifyRes.data.explanation.decisions.find((d) => d.factType === "goal_decomposition");
      expect(goalFact?.isLlmAssisted).toBe(true);
      expect(goalFact?.isActualExecutionFact).toBe(false);
      expect(verifyRes.data.explanation.verificationSummary.conflictFlags.some((f) => f.includes("step_args_hash_mismatch"))).toBe(true);
      expect(verifyRes.data.explanation.budgetSummary?.costTelemetryStatus).toContain("UNVERIFIED");
      const rawText = JSON.stringify(verifyRes.data);
      expect(rawText).not.toContain("sk-proj-LEAKEDKEY1234567890");
      expect(rawText).not.toContain("sora_conf_TOPSECRET_TOKEN_99");
    }

    // Scenario 13: Cross-owner and cross-project isolation
    const crossOwner = await otherClient.getPlanExplanation(brokenPlan.id);
    expect(crossOwner.ok).toBe(false);
    if ("error" in crossOwner) expect(crossOwner.error.isForbidden).toBe(true);

    const crossProject = await ownerClient.getPlanExplanation(brokenPlan.id, { projectId: "proj_beta" });
    expect(crossProject.ok).toBe(false);
    if ("error" in crossProject) expect(crossProject.error.isForbidden).toBe(true);

    // Scenario 14: RBAC denial for read_only + 409 conflict on completed plan cancel
    const roCancel = await roClient.cancelPlan(brokenPlan.id, "Blocked");
    expect(roCancel.ok).toBe(false);
    if ("error" in roCancel) expect(roCancel.error.isForbidden).toBe(true);

    const staleCancel = await ownerClient.cancelPlan(brokenPlan.id, "Already completed");
    expect(staleCancel.ok).toBe(false);
    if ("error" in staleCancel) expect(staleCancel.error.isStaleConflict).toBe(true);

    // Control Plane SSR accessible dialog render check
    const html = renderToStaticMarkup(
      React.createElement(AgenticControlPlane, {
        isOpen: true,
        onClose: () => {},
        getAuthHeaders: ownerAuth,
      }),
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain("MYRAA AGENTIC CONTROL PLANE");
  });

  // ── Cross-Phase Invariant Check ──────────────────────────────────────────
  it("Invariant Audit: preserves 129 unique LIVE_TOOLS, unchanged LOCKDOWN_ALLOWLIST, and single canonical TaskOrchestrator", () => {
    const decls = LIVE_TOOLS[0].functionDeclarations;
    expect(decls).toHaveLength(129);
    expect(new Set(decls.map((d) => d.name)).size).toBe(129);
    expect([...LOCKDOWN_ALLOWLIST].sort()).toEqual([
      "getEmergencyStopStatus",
      "resetEmergencyStop",
      "triggerEmergencyStop",
    ]);
    expect(taskOrchestrator).toBeDefined();
    expect(securityAuditLogger.verifyChainIntegrity().valid).toBe(true);
  });
});
