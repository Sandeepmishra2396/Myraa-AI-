/**
 * MYRAA — Phase 17.7: Execution State Convergence Tests
 *
 * Verifies:
 *   1. Single canonical TaskPlan across MultiAgent, Coding, Recovery & Planner coordinators
 *   2. Centralized atomic step/plan transitions & rejection of stale/duplicate/conflicting updates
 *   3. Parallel waves, agent handoffs, pause/cancel & Emergency Stop race protection
 *   4. Strict verification gate & UNVERIFIED / outcome_unknown classification (no false completion)
 *   5. Restart/recovery reconciliation & SelfCorrectionCoordinator canonical convergence
 *   6. Owner/project isolation, guest RBAC, agent privilege checks, and 129 LIVE_TOOLS invariant
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

import { PlannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";
import { TaskOrchestrator } from "../../backend/planner/TaskOrchestrator.ts";
import { PlanStore, planStore } from "../../backend/planner/PlanStore.ts";
import { hashArgs } from "../../backend/planner/CheckpointManager.ts";
import { completionVerifier } from "../../backend/planner/CompletionVerifier.ts";
import { stepExecutor } from "../../backend/planner/StepExecutor.ts";
import { GoalParser } from "../../backend/planner/GoalParser.ts";
import { MultiAgentBrainCoordinator } from "../../backend/multiagent/MultiAgentBrainCoordinator.ts";
import { SelfCorrectionCoordinator } from "../../backend/recovery/SelfCorrectionCoordinator.ts";
import { AutonomousCodingEngineer } from "../../backend/coding/AutonomousCodingEngineer.ts";
import { changeSetManager } from "../../backend/coding/ChangeSetManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine, LOCKDOWN_ALLOWLIST } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { registerSafeRoot } from "../../backend/security/PermissionManager.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import type { TaskPlan, PlanStep } from "../../backend/planner/PlannerTypes.ts";

function makeStep(
  id: string,
  toolName: "analyzeProject" | "searchProjectCode" | "researchWeb" | "verifyWorkflow" | "_report",
  deps: string[] = [],
  assignedAgent?: string,
): PlanStep {
  return {
    id,
    phase: toolName === "_report" ? "report" : toolName === "verifyWorkflow" ? "verify" : "inspect",
    status: "pending",
    description: `Step ${id}`,
    toolName,
    toolArgs: {},
    argsHash: hashArgs({}),
    requiredCapabilities: [],
    dependsOn: deps,
    isDestructive: false,
    checkpointRequired: false,
    retryCount: 0,
    maxRetries: 1,
    ...(assignedAgent ? { assignedAgent } : {}),
  };
}

describe("Phase 17.7 — Execution State Convergence", () => {
  let tmpDir: string;
  let originalDataEnv: string | undefined;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-p177-"));
    registerSafeRoot(tmpDir);
    originalDataEnv = process.env.SORA_DATA_DIR;
    process.env.SORA_DATA_DIR = tmpDir;
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_7_setup");
    }
    securityPolicyEngine.setMode("BALANCED");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_7_cleanup");
    }
    securityPolicyEngine.setMode("BALANCED");
    if (originalDataEnv === undefined) {
      delete process.env.SORA_DATA_DIR;
    } else {
      process.env.SORA_DATA_DIR = originalDataEnv;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1. Multiple agents converge onto one canonical TaskPlan with handoffs in PlanStore", async () => {
    const store = new PlanStore();
    const orch = new TaskOrchestrator(store);
    const maCoordinator = new MultiAgentBrainCoordinator();
    const sharedPlanId = "canonical_shared_plan_1";

    const goal = new GoalParser().parse("Inspect auth module and verify");
    const created = await orch.createCanonicalTrackedPlan({
      planId: sharedPlanId,
      goal,
      steps: [
        makeStep("step_plan", "analyzeProject", [], "planner"),
        makeStep("step_inspect", "searchProjectCode", ["step_plan"], "coder"),
        makeStep("step_verify", "verifyWorkflow", ["step_inspect"], "verifier"),
      ],
      sourceCoordinator: "multiagent",
      externalCorrelationId: "orch_shared_1",
      ownerId: "owner_alpha",
      projectId: "proj_alpha",
    });
    expect(created.version).toBeGreaterThanOrEqual(1);

    // Step 1 updated by coordinator on behalf of planner handoff
    await orch.recordAgentHandoff(sharedPlanId, {
      stepId: "step_plan",
      fromAgent: "coordinator",
      toAgent: "planner",
      action: "plan_review",
      status: "completed",
    }, { ownerId: "owner_alpha", projectId: "proj_alpha" });
    await orch.syncExternalExecutionOutcome(sharedPlanId, {
      stepId: "step_plan",
      actor: "coordinator",
      targetStepStatus: "completed",
      verificationStatus: "verified_success",
      reason: "Plan reviewed.",
      ownerId: "owner_alpha",
      projectId: "proj_alpha",
    });

    // MultiAgentBrainCoordinator attaches onto the SAME canonical planId
    const maRes = await maCoordinator.orchestrate({
      orchestrationId: "orch_shared_1",
      planId: sharedPlanId,
      goal: "Inspect the authentication code and verify there are no syntax bugs",
      ownerId: "owner_alpha",
      projectId: "proj_alpha",
      project: "proj_alpha",
    });

    expect(maRes.canonicalPlanId).toBe(sharedPlanId);
    const persisted = await store.getPlan(sharedPlanId);
    expect(persisted).toBeDefined();
    expect((persisted?.agentHandoffs || []).length).toBeGreaterThanOrEqual(2);
    expect(persisted?.status).toBe("completed");
    expect(persisted?.consistencyStatus).toBe("CONSISTENT");
  });

  it("2. Rejects stale versions, conflicting ownership, duplicate execution, and unprivileged completion", async () => {
    const store = new PlanStore();
    const orch = new TaskOrchestrator(store);
    const goal = new GoalParser().parse("Test concurrency guards");

    const plan = await orch.createCanonicalTrackedPlan({
      planId: "plan_conflict_guard",
      goal,
      steps: [
        makeStep("s_1", "analyzeProject", [], "coder"),
        {
          id: "s_mod",
          phase: "modify",
          status: "pending",
          description: "Modifying step",
          toolName: "modifyFile",
          toolArgs: { path: path.join(tmpDir, "a.ts"), content: "x" },
          argsHash: hashArgs({ path: path.join(tmpDir, "a.ts"), content: "x" }),
          requiredCapabilities: [],
          dependsOn: ["s_1"],
          isDestructive: true,
          checkpointRequired: true,
          retryCount: 0,
          maxRetries: 0,
          assignedAgent: "coder",
        },
      ],
      sourceCoordinator: "planner",
      externalCorrelationId: "corr_1",
      ownerId: "owner_1",
      projectId: "proj_1",
    });

    // Unprivileged agent roles CANNOT declare plan completion or execute modifying steps
    expect(() =>
      orch.transitionPlan(plan, "completed", { actor: "planner" }),
    ).toThrow(/AGENT_PRIVILEGE_VIOLATION/);
    expect(() =>
      orch.transitionStep(plan, "s_mod", "in_progress", { actor: "coder" }),
    ).toThrow(/AGENT_PRIVILEGE_VIOLATION/);

    // Move plan -> running and start s_1 under attempt_A
    orch.transitionPlan(plan, "running", { actor: "coordinator" });
    orch.transitionStep(plan, "s_1", "in_progress", {
      actor: "coder",
      executionAttemptId: "attempt_A",
    });

    // Wrong agent updating in_progress step rejected
    expect(() =>
      orch.transitionStep(plan, "s_1", "completed", {
        actor: "researcher",
      }),
    ).toThrow(/CONFLICTING_AGENT_OWNERSHIP/);

    // Concurrent attempt_B rejected
    expect(() =>
      orch.transitionStep(plan, "s_1", "completed", {
        actor: "coordinator",
        executionAttemptId: "attempt_B",
      }),
    ).toThrow(/CONFLICTING_STEP_OWNERSHIP/);

    // Correct attempt completes s_1
    orch.transitionStep(plan, "s_1", "completed", {
      actor: "coordinator",
      executionAttemptId: "attempt_A",
    });

    // Duplicate re-execution under different attempt rejected
    expect(() =>
      orch.transitionStep(plan, "s_1", "completed", {
        actor: "coordinator",
        executionAttemptId: "attempt_C",
      }),
    ).toThrow(/DUPLICATE_EXECUTION_REJECTED/);

    const saved = await store.savePlanAtomic(plan, plan.version);

    // Stale expectedVersion rejected
    await expect(
      orch.syncExternalExecutionOutcome(saved.id, {
        actor: "coordinator",
        expectedVersion: saved.version - 1,
        ownerId: "owner_1",
        projectId: "proj_1",
      }),
    ).rejects.toThrow(/STALE_UPDATE_DETECTED/);

    // Cancelled terminal plan rejects late mutations
    await orch.cancelTask(saved.id, "Cancelled by user");
    await expect(
      orch.syncExternalExecutionOutcome(saved.id, {
        actor: "coordinator",
        targetPlanStatus: "failed",
        ownerId: "owner_1",
        projectId: "proj_1",
      }),
    ).rejects.toThrow(/CONFLICTING_PLAN_STATE/);
  });

  it("3. Parallel read-only waves & cancel/Emergency Stop races never overwrite cancelled state", async () => {
    const coordinator = new PlannerCoordinator();
    const goal = new GoalParser().parse("Run parallel read inspection");
    const now = new Date().toISOString();

    const s1 = makeStep("s_a", "analyzeProject", [], "coder");
    const s2 = makeStep("s_b", "searchProjectCode", [], "researcher");
    const rep = makeStep("s_rep", "_report", ["s_a", "s_b"]);

    const plan: TaskPlan = {
      id: "plan_wave_cancel_race",
      ownerId: "owner_wave",
      projectId: "proj_wave",
      goal,
      status: "created",
      steps: [s1, s2, rep],
      executionLog: [],
      artifacts: [],
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    await planStore.savePlanAtomic(plan, 0);

    let waveStartedResolve!: () => void;
    const waveStarted = new Promise<void>((r) => {
      waveStartedResolve = r;
    });

    vi.spyOn(stepExecutor, "executeStep").mockImplementation(async (step, _ctx, opts) => {
      waveStartedResolve();
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) {
          resolve();
          return;
        }
        opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 250);
      });
      return {
        output: { ok: true, stepId: step.id },
        elapsedMs: 10,
        ...(opts?.signal?.aborted ? { error: "STEP_ABORTED" } : {}),
        evaluation: {
          status: opts?.signal?.aborted ? "critical_failure" : "success",
          score: opts?.signal?.aborted ? 0 : 1,
          reason: opts?.signal?.aborted ? "Aborted" : "OK",
          suggestedAction: opts?.signal?.aborted ? "abort" : "proceed",
        },
      };
    });

    const execPromise = coordinator.executePlan(plan.id, {
      ownerId: "owner_wave",
      projectId: "proj_wave",
    });
    await waveStarted;
    await coordinator.cancelPlan(plan.id, "Race cancellation test", {
      projectId: "proj_wave",
    });

    const result = await execPromise;
    const onDisk = await planStore.getPlan(plan.id);
    expect(result.status).toBe("cancelled");
    expect(onDisk?.status).toBe("cancelled");
    expect(onDisk?.activeStepIds).toBeUndefined();
  });

  it("4. Completion gate refuses false 'completed' on UNVERIFIED Planner, MultiAgent & Coding runs", async () => {
    // (a) PlannerCoordinator: if VerificationReport returns verified: false, plan transitions to outcome_unknown
    const coordinator = new PlannerCoordinator();
    const goal = new GoalParser().parse("Inspect project module");
    const now = new Date().toISOString();
    const pPlan: TaskPlan = {
      id: "plan_unverified_gate",
      ownerId: "owner_v",
      projectId: "proj_v",
      goal,
      status: "created",
      steps: [makeStep("s_read", "analyzeProject", [])],
      executionLog: [],
      artifacts: [],
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    await planStore.savePlanAtomic(pPlan, 0);

    vi.spyOn(stepExecutor, "executeStep").mockResolvedValue({
      output: { summary: "ok" },
      elapsedMs: 5,
      evaluation: { status: "success", score: 1, reason: "OK", suggestedAction: "proceed" },
    });
    vi.spyOn(completionVerifier, "verify").mockReturnValue({
      verified: false,
      score: 40,
      summary: "UNVERIFIED: Missing verification evidence",
      checks: [],
    } as any);

    const plannerOut = await coordinator.executePlan(pPlan.id, {
      ownerId: "owner_v",
      projectId: "proj_v",
    });
    expect(plannerOut.status).toBe("outcome_unknown");
    expect(plannerOut.consistencyStatus).toBe("UNVERIFIED");

    // (b) AutonomousCodingEngineer without real runner telemetry keeps canonical TaskPlan outcome_unknown
    const coder = new AutonomousCodingEngineer();
    const cs = changeSetManager.createChangeSet({
      taskId: "t_unver",
      patch: "--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b",
      files: ["src/x.ts"],
      risk: "LOW",
      operations: ["file.replaceContent"],
    });
    const codeRes = await coder.processRequest({
      goal: "Apply fix to src/x.ts",
      changeSetId: cs.changeSetId,
      approvalToken: cs.approvalToken,
      ownerId: "owner_v",
      projectId: "proj_v",
    });
    expect(codeRes.status).toBe("COMPLETED");
    expect(codeRes.finalAnswer.startsWith("UNVERIFIED:")).toBe(true);
    expect(codeRes.canonicalPlanId).toBeDefined();
    const codingCanonical = await planStore.getPlan(codeRes.canonicalPlanId!);
    expect(codingCanonical?.status).toBe("outcome_unknown");
    expect(codingCanonical?.consistencyStatus).toBe("UNVERIFIED");
  });

  it("5. Consistency validator & SelfCorrectionCoordinator converge recovery cleanly and respect terminal/unverified states", async () => {
    const store = new PlanStore();
    const orch = new TaskOrchestrator(store);
    const recovery = new SelfCorrectionCoordinator();

    const goal = new GoalParser().parse("Recover interrupted workflow");
    const now = new Date().toISOString();
    const plan: TaskPlan = {
      id: "plan_rec_converge",
      ownerId: "op_1",
      projectId: "proj_rec",
      goal,
      status: "outcome_unknown",
      steps: [
        {
          id: "step_bad",
          phase: "modify",
          status: "outcome_unknown",
          verificationStatus: "outcome_unknown",
          description: "Interrupted write step",
          toolName: "writeFile",
          toolArgs: { path: path.join(tmpDir, "f.ts") },
          argsHash: hashArgs({ path: path.join(tmpDir, "f.ts") }),
          requiredCapabilities: [],
          dependsOn: [],
          isDestructive: true,
          checkpointRequired: true,
          retryCount: 0,
          maxRetries: 0,
        },
      ],
      uncertainStepIds: ["step_bad"],
      executionLog: [],
      artifacts: [],
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    await planStore.savePlanAtomic(plan, 0);

    // Consistency report flags fabricated completion on unverified plan
    const consistencyReport = orch.validatePlanStateConsistency({
      ...plan,
      status: "completed",
    });
    expect(consistencyReport.consistent).toBe(false);
    expect(consistencyReport.status).toBe("UNVERIFIED");
    expect(consistencyReport.uncertainStepIds).toContain("step_bad");

    const failureResp = recovery.handleFailure({
      planId: plan.id,
      stepId: "step_bad",
      operation: "writeFile_recovery",
      exitCode: 1,
      errorMessage: "ENOENT: file write interrupted",
    });
    const lowStrategy = failureResp.candidates.find((c) => !c.requiresApproval)?.strategyId || "retry_with_backoff";

    // Without executor -> UNVERIFIED and canonical plan stays outcome_unknown
    const unverifiedRec = await recovery.executeRecovery({
      failureId: failureResp.failure.id,
      strategyId: lowStrategy,
      planId: plan.id,
      stepId: "step_bad",
      operatorId: "op_1",
      projectId: "proj_rec",
    });
    expect(unverifiedRec.status).toBe("UNVERIFIED");
    expect((await planStore.getPlan(plan.id))?.status).toBe("outcome_unknown");

    // With real passing executor + verified requirement -> converges canonical plan to completed
    const token = securityPolicyEngine.generateConfirmationToken(
      "recovery_execute",
      { failureId: failureResp.failure.id, strategyId: failureResp.candidates[0].strategyId },
      "sess_rec",
      { identityId: "op_1" },
    );
    const verifiedRec = await recovery.executeRecovery({
      failureId: failureResp.failure.id,
      strategyId: failureResp.candidates[0].strategyId,
      planId: plan.id,
      stepId: "step_bad",
      operatorId: "op_1",
      sessionId: "sess_rec",
      projectId: "proj_rec",
      confirmationToken: token,
      executor: async () => ({ exitCode: 0, stdout: "Verified restored" }),
      requirements: [{ type: "EXIT_CODE_ZERO", target: "workspace", expectedValue: 0 }],
    });
    expect(verifiedRec.status).toBe("SUCCESS");

    const recoveredPlan = await planStore.getPlan(plan.id);
    expect(recoveredPlan?.status).toBe("completed");
    expect(recoveredPlan?.consistencyStatus).toBe("CONSISTENT");
    expect(recoveredPlan?.uncertainStepIds).toEqual([]);
    expect((recoveredPlan?.agentHandoffs || []).some((h) => h.toAgent === "recovery")).toBe(true);

    // Subsequent recovery against now-completed plan is blocked cleanly
    const lateFailure = recovery.handleFailure({
      planId: plan.id,
      operation: "late_retry",
      exitCode: 1,
      errorMessage: "late transient error",
    });
    const blockedLate = await recovery.executeRecovery({
      failureId: lateFailure.failure.id,
      strategyId: lowStrategy,
      planId: plan.id,
      operatorId: "op_1",
      projectId: "proj_rec",
    });
    expect(blockedLate.status).toBe("BLOCKED");
    expect(blockedLate.error).toContain("CONFLICTING_PLAN_STATE");

    const hasConvergenceAudit = (recoveredPlan?.executionLog || []).some((e) =>
      e.message.includes("state_transition:"),
    );
    expect(hasConvergenceAudit).toBe(true);
  });

  it("6. Enforces owner/project isolation, guest RBAC, and preserves 129 LIVE_TOOLS + LOCKDOWN_ALLOWLIST", async () => {
    const store = new PlanStore();
    const orch = new TaskOrchestrator(store);
    const goal = new GoalParser().parse("Scoped read analysis");

    const scoped = await orch.createCanonicalTrackedPlan({
      planId: "plan_isolated_177",
      goal,
      steps: [makeStep("s_iso", "analyzeProject", [])],
      sourceCoordinator: "planner",
      externalCorrelationId: "corr_iso",
      ownerId: "owner_A",
      projectId: "proj_A",
    });

    await expect(
      orch.syncExternalExecutionOutcome(scoped.id, {
        actor: "coordinator",
        ownerId: "owner_B",
        callerRole: "standard",
        projectId: "proj_A",
      }),
    ).rejects.toThrow(/PLAN_OWNERSHIP_DENIED/);

    await expect(
      orch.syncExternalExecutionOutcome(scoped.id, {
        actor: "coordinator",
        ownerId: "owner_A",
        callerRole: "standard",
        projectId: "proj_B",
      }),
    ).rejects.toThrow(/CROSS_PROJECT_ACCESS_DENIED/);

    await expect(
      orch.recordAgentHandoff(scoped.id, {
        fromAgent: "coordinator",
        toAgent: "researcher",
        action: "inspect",
        status: "recorded",
      }, {
        ownerId: "owner_A",
        callerRole: "guest",
        projectId: "proj_A",
      }),
    ).rejects.toThrow(/PERMISSION_DENIED/);

    // Tool & lockdown invariants
    const allDecls = LIVE_TOOLS.flatMap((entry: any) => entry.functionDeclarations || [entry]);
    const uniqueTools = new Set(allDecls.map((t: any) => t.name || t));
    expect(uniqueTools.size).toBe(129);
    expect([...LOCKDOWN_ALLOWLIST].sort()).toEqual(
      ["getEmergencyStopStatus", "resetEmergencyStop", "triggerEmergencyStop"].sort(),
    );
  });
});
