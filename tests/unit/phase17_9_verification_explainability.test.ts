import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import os from "os";
import path from "path";
import fs from "fs";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { planStore } from "../../backend/planner/PlanStore.ts";
import { plannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";
import { taskOrchestrator, type OrchestratedTaskPlan } from "../../backend/planner/TaskOrchestrator.ts";
import { completionVerifier } from "../../backend/planner/CompletionVerifier.ts";
import { checkpointManager, hashArgs } from "../../backend/planner/CheckpointManager.ts";
import { ToolOrchestrator } from "../../backend/tools/ToolOrchestrator.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine, LOCKDOWN_ALLOWLIST } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { projectStore } from "../../backend/projects/ProjectStore.ts";
import { explainabilityService } from "../../backend/explainability/ExplainabilityService.ts";
import type { PlanStep } from "../../backend/planner/PlannerTypes.ts";
import type { SecurityContext } from "../../backend/security/SecurityTypes.ts";

function makeStep(
  id: string,
  toolName: string,
  deps: string[] = [],
  isDestructive = false,
  toolArgs: Record<string, unknown> = {},
  overrides: Partial<PlanStep> = {},
): PlanStep {
  const args = Object.keys(toolArgs).length > 0 ? toolArgs : { path: `file_${id}.ts` };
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
    ...overrides,
  };
}

function makeCallerContext(
  identityId: string,
  role: "admin" | "standard" | "read_only" | "guest" = "standard",
  projectId?: string,
): SecurityContext & { projectId?: string } {
  return {
    identityId,
    role,
    ipAddress: "127.0.0.1",
    sessionId: `sess_${identityId}`,
    deviceId: `dev_${identityId}`,
    isLocal: true,
    isStepUpAuthenticated: role === "admin",
    ...(projectId ? { projectId } : {}),
  };
}

function buildBasePlan(
  id: string,
  ownerId: string,
  projectId: string | undefined,
  steps: PlanStep[],
  overrides: Partial<OrchestratedTaskPlan> = {},
): OrchestratedTaskPlan {
  const now = new Date().toISOString();
  return {
    id,
    ownerId,
    ownerRole: "standard",
    projectId,
    goal: {
      id: `goal_${id}`,
      rawInput: "Analyze source and produce verified summary",
      objective: "Analyze source and produce verified summary",
      category: "feature",
      complexity: "moderate",
      priority: "high",
      objectives: ["Inspect codebase", "Produce verified summary"],
      constraints: ["Preserve 129 LIVE_TOOLS", "No unverified completion"],
      expectedOutputs: ["Artifact written cleanly"],
      expectedOutcomes: [{ description: "Artifact written cleanly", verificationHint: "Check disk" }],
      successCriteria: ["Artifact exists on disk and DAG dependencies complete"],
      scope: { targetFiles: [], symbols: [], maxModifiableFiles: 2 },
      requiresModification: steps.some((s) => s.isDestructive),
      createdAt: now,
    },
    status: "completed",
    steps,
    executionLog: [],
    artifacts: [],
    version: 1,
    checkpoints: [],
    consistencyStatus: "CONSISTENT",
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    ...overrides,
  };
}

describe("Phase 17.9 — Verification & Explainability", () => {
  const createdPlanIds: string[] = [];
  let server: http.Server | null = null;
  let baseUrl = "";
  let tmpWorkspace: string;
  let origWorkspace: string | undefined;

  beforeEach(async () => {
    tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-p17-9-ws-"));
    origWorkspace = process.env.SORA_WORKSPACE_DIR;
    process.env.SORA_WORKSPACE_DIR = tmpWorkspace;

    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    checkpointManager.clearAll();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_9_setup");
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
      await emergencyStopCoordinator.reset("phase17_9_teardown");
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
      /* ignore cleanup */
    }
  });

  // ── 1. Grounded Decision Explanations & Provenance ─────────────────────────
  describe("1. Grounded Explanations, DAG Rationale & LLM Provenance Separation", () => {
    it("separates LLM-assisted proposals from runtime execution facts and explains DAG, waves, handoffs, and budget telemetry", async () => {
      const artifactFile = path.join(tmpWorkspace, "verified_output.ts");
      fs.writeFileSync(artifactFile, "export const verifiedOk = true;\n", "utf8");

      const sInspectA = makeStep("step-a", "readCodeFile", [], false, { path: artifactFile }, {
        status: "completed",
        verificationStatus: "verified_success",
        selectionReason: "Read target file before planning modifications",
        waveScheduledMode: "parallel_readonly",
        assignedAgent: "inspector_agent",
        executionAttemptId: "att_a_1",
        completedAt: new Date().toISOString(),
        result: {
          output: "Read cleanly",
          elapsedMs: 10,
          evaluation: { status: "success", score: 1, reason: "Read cleanly", suggestedAction: "proceed" },
        },
      });
      const sInspectB = makeStep("step-b", "analyzeProject", [], false, { root: tmpWorkspace }, {
        status: "completed",
        verificationStatus: "verified_success",
        selectionReason: "Scan project structure in parallel wave",
        waveScheduledMode: "parallel_readonly",
        assignedAgent: "scanner_agent",
        executionAttemptId: "att_b_1",
        completedAt: new Date().toISOString(),
        result: {
          output: "Scanned workspace",
          elapsedMs: 15,
          evaluation: { status: "success", score: 1, reason: "Scanned workspace", suggestedAction: "proceed" },
        },
      });
      const sWrite = makeStep(
        "step-c",
        "writeCodeFile",
        ["step-a", "step-b"],
        true,
        { path: artifactFile, content: "export const verifiedOk = true;\n" },
        {
          status: "completed",
          verificationStatus: "verified_success",
          selectionReason: "Write grounded artifact after read-only inspection wave",
          waveScheduledMode: "serialized",
          assignedAgent: "coder_agent",
          executionAttemptId: "att_c_1",
          observedState: `File exists (${artifactFile})`,
          completedAt: new Date().toISOString(),
          result: {
            output: "Wrote artifact",
            elapsedMs: 25,
            evaluation: { status: "success", score: 1, reason: "Wrote artifact", suggestedAction: "proceed" },
          },
        },
      );

      const now = new Date().toISOString();
      const plan = buildBasePlan("p17_9_grounded_ok", "owner_p17_9", "proj_alpha", [sInspectA, sInspectB, sWrite], {
        artifacts: [artifactFile],
        planningMetadata: {
          mode: "llm_assisted",
          groundedInWorkspace: true,
          criticApproved: true,
          criticRevisions: 1,
        },
        schedulingDecisions: [
          {
            timestamp: now,
            waveMode: "parallel_readonly",
            stepIds: ["step-a", "step-b"],
            reason: "Bounded parallel wave for independent read-only steps",
          },
          {
            timestamp: now,
            waveMode: "serialized",
            stepIds: ["step-c"],
            reason: "Serialized execution barrier for modifying step step-c",
          },
        ],
        agentHandoffs: [
          {
            id: "hoff_1",
            planId: "p17_9_grounded_ok",
            stepId: "step-c",
            fromAgent: "inspector_agent",
            toAgent: "coder_agent",
            action: "delegate_write",
            status: "completed",
            timestamp: now,
            notes: "Handed verified file map to coder",
          },
        ],
        budget: {
          maxSteps: 10,
          maxToolCalls: 20,
          maxWallClockMs: 60_000,
          maxRetriesPerPlan: 3,
          maxParallelSteps: 2,
          maxCostTokens: 5000,
        },
        budgetUsage: {
          stepsStarted: 3,
          stepsCompleted: 3,
          stepsFailed: 0,
          toolCalls: 3,
          retriesUsed: 0,
          elapsedWallClockMs: 420,
          maxObservedConcurrency: 2,
          costTelemetryStatus: "UNVERIFIED",
          exhausted: false,
        },
        approvalCheckpoints: [
          {
            id: "cp_p17_9_ok",
            planId: "p17_9_grounded_ok",
            stepId: "step-c",
            toolName: "writeCodeFile",
            argsHash: sWrite.argsHash,
            proposedAction: "Write verified_output.ts",
            impactLevel: "medium",
            status: "consumed",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            approvedBy: "owner_p17_9",
            createdAt: now,
            resolvedAt: now,
          },
        ],
        recoveryResults: [
          {
            recoveryId: "rec_ok_1",
            failureId: "fail_ok_1",
            strategyId: "RE_VERIFY",
            status: "SUCCESS",
            stepId: "step-c",
            executed: true,
            timestamp: Date.now(),
          },
        ],
        verificationReport: {
          planId: "p17_9_grounded_ok",
          goal: "Analyze source and produce verified summary",
          criteria: [{ description: "Artifact written", verificationHint: "Check disk", satisfied: true }],
          score: 1,
          verified: true,
          summary: "All outcomes verified",
          generatedAt: now,
          checkResults: {
            filesChecked: 1,
            artifactsChecked: 1,
            dependencyIntegrityVerified: true,
            recoveryVerified: true,
            consistencyVerified: true,
          },
        },
      });
      createdPlanIds.push(plan.id);
      await planStore.savePlan(plan);

      const ctx = makeCallerContext("owner_p17_9", "standard", "proj_alpha");
      const explanation = await explainabilityService.explainPlanExecution(ctx, {
        planId: plan.id,
        projectId: "proj_alpha",
      });

      expect(explanation.planId).toBe(plan.id);
      expect(explanation.planningOrigin).toBe("llm_assisted");
      expect(explanation.goalDecomposition.isLlmAssistedProposal).toBe(true);
      expect(explanation.goalDecomposition.provenanceNote).toContain("LLM-assisted decomposition");
      expect(explanation.dagRationale).toHaveLength(3);
      expect(explanation.dagRationale[0].schedulingMode).toBe("parallel_readonly");
      expect(explanation.dagRationale[2].dependsOn).toEqual(["step-a", "step-b"]);

      // Goal proposal distinguishes isLlmAssisted=true from runtime execution facts
      const goalFact = explanation.decisions.find((d) => d.factType === "goal_decomposition");
      expect(goalFact?.isLlmAssisted).toBe(true);
      expect(goalFact?.isActualExecutionFact).toBe(false);

      const waveFacts = explanation.decisions.filter((d) => d.factType === "wave_scheduling");
      expect(waveFacts).toHaveLength(2);
      expect(waveFacts.every((f) => f.isActualExecutionFact && !f.isLlmAssisted)).toBe(true);

      expect(explanation.decisions.some((d) => d.factType === "agent_handoff")).toBe(true);
      expect(explanation.decisions.some((d) => d.factType === "recovery_attempt" && d.status === "VERIFIED")).toBe(true);

      // Missing cost telemetry is NEVER zero-assumed; must be UNVERIFIED
      expect(explanation.budgetSummary?.costTelemetryStatus).toContain("UNVERIFIED");
      expect(explanation.verificationSummary.verified).toBe(false);
      expect(explanation.verificationSummary.unverifiedFlags.some((f) => f.includes("cost_telemetry_unavailable"))).toBe(true);

      // Step-level explanation covers selection, scheduling, dependencies, approval, and recovery
      const stepExp = await explainabilityService.explainStepExecution(ctx, {
        planId: plan.id,
        stepId: "step-c",
        projectId: "proj_alpha",
      });
      expect(stepExp.stepId).toBe("step-c");
      expect(stepExp.dependencies).toHaveLength(2);
      expect(stepExp.dependencies.every((d) => d.satisfied)).toBe(true);
      expect(stepExp.approvalOutcome?.status).toBe("consumed");
      expect(stepExp.approvalOutcome?.approvedBy).toBe("owner_p17_9");
      expect(stepExp.approvalOutcome?.argsHashMatch).toBe(true);
      expect(stepExp.recoveryAttempts.map((r) => r.recoveryId)).toContain("rec_ok_1");
    });

    it("marks verified=true cleanly when reliable cost telemetry or no cost limit is set and all evidence converges", async () => {
      const f = path.join(tmpWorkspace, "clean_ok.txt");
      fs.writeFileSync(f, "ok", "utf8");
      const step = makeStep("s1", "writeCodeFile", [], true, { path: f, content: "ok" }, {
        status: "completed",
        verificationStatus: "verified_success",
        observedState: "Written and verified",
        completedAt: new Date().toISOString(),
        result: {
          output: "Done",
          elapsedMs: 12,
          evaluation: { status: "success", score: 1, reason: "Done", suggestedAction: "proceed" },
        },
      });
      const plan = buildBasePlan("p17_9_clean_verified", "owner_clean", "proj_alpha", [step], {
        artifacts: [f],
        planningMetadata: { mode: "deterministic", groundedInWorkspace: true },
        budget: {
          maxSteps: 5,
          maxToolCalls: 10,
          maxWallClockMs: 30_000,
          maxRetriesPerPlan: 2,
          maxParallelSteps: 1,
          maxCostTokens: 1000,
        },
        budgetUsage: {
          stepsStarted: 1,
          stepsCompleted: 1,
          stepsFailed: 0,
          toolCalls: 1,
          retriesUsed: 0,
          elapsedWallClockMs: 100,
          maxObservedConcurrency: 1,
          costTokens: 350,
          costTelemetryStatus: "VERIFIED",
          exhausted: false,
        },
      });
      createdPlanIds.push(plan.id);
      await planStore.savePlan(plan);

      const exp = await explainabilityService.explainPlanExecution(
        makeCallerContext("owner_clean", "standard", "proj_alpha"),
        { planId: plan.id, projectId: "proj_alpha" },
      );

      expect(exp.verificationSummary.verified).toBe(true);
      expect(exp.verificationSummary.consistencyStatus).toBe("CONSISTENT");
      expect(exp.budgetSummary?.costTelemetryStatus).toBe("VERIFIED (350/1000 tokens)");
    });

    it("grounds failed plans and preserves outcome_unknown / UNVERIFIED distinctions", async () => {
      const sFailed = makeStep("s-fail", "readCodeFile", [], false, { path: "missing.ts" }, {
        status: "failed",
        verificationStatus: "verified_failure",
        retryCount: 2,
        result: {
          output: null,
          elapsedMs: 5,
          evaluation: { status: "critical_failure", score: 0, reason: "ENOENT", suggestedAction: "abort" },
          error: "ENOENT",
        },
      });
      const sUnknown = makeStep("s-unk", "writeCodeFile", ["s-fail"], true, { path: "x.ts", content: "x" }, {
        status: "outcome_unknown",
        verificationStatus: "outcome_unknown",
      });
      const plan = buildBasePlan("p17_9_failed_unknown", "owner_f", "proj_alpha", [sFailed, sUnknown], {
        status: "outcome_unknown",
        consistencyStatus: "UNVERIFIED",
        uncertainStepIds: ["s-unk"],
      });
      createdPlanIds.push(plan.id);
      await planStore.savePlan(plan);

      const exp = await explainabilityService.explainPlanExecution(
        makeCallerContext("owner_f", "standard", "proj_alpha"),
        { planId: plan.id, projectId: "proj_alpha" },
      );

      expect(exp.planStatus).toBe("outcome_unknown");
      expect(exp.consistencyStatus).toBe("UNVERIFIED");
      expect(exp.verificationSummary.verified).toBe(false);
      expect(exp.decisions.some((d) => d.factType === "retry_attempt")).toBe(true);
      expect(exp.verificationSummary.unverifiedFlags.length).toBeGreaterThan(0);
    });
  });

  // ── 2. Policy Denials, Emergency Stop, Lockdown, Retries & Recovery Convergence ──
  describe("2. Policy Denials, Approvals, Budget Exhaustion & CompletionVerifier Convergence", () => {
    it("records correlated Emergency Stop, Lockdown, RBAC, Rate Limit & Checkpoint rejection decisions", async () => {
      const sBlocked = makeStep("s-blk", "runShellCommand", [], true, { command: "rm -rf /" }, {
        status: "failed",
        verificationStatus: "verified_failure",
      });
      const now = new Date().toISOString();
      const plan = buildBasePlan("p17_9_denials", "owner_d", "proj_alpha", [sBlocked], {
        status: "failed",
        budgetUsage: {
          stepsStarted: 1,
          stepsCompleted: 0,
          stepsFailed: 1,
          toolCalls: 10,
          retriesUsed: 3,
          elapsedWallClockMs: 5000,
          maxObservedConcurrency: 1,
          costTelemetryStatus: "UNVERIFIED",
          exhausted: true,
          exhaustedReason: "maxToolCalls exceeded",
        },
        approvalCheckpoints: [
          {
            id: "cp_rej_1",
            planId: "p17_9_denials",
            stepId: "s-blk",
            toolName: "runShellCommand",
            argsHash: sBlocked.argsHash,
            proposedAction: "Dangerous shell command",
            impactLevel: "critical",
            status: "rejected",
            rejectedBy: "owner_d",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            createdAt: now,
            resolvedAt: now,
          },
        ],
      });
      createdPlanIds.push(plan.id);
      await planStore.savePlan(plan);

      securityAuditLogger.logEvent({
        eventType: "EMERGENCY_STOP_TRIGGERED",
        actor: { identityId: "owner_d", role: "standard", ipAddress: "127.0.0.1" },
        target: { toolName: "runShellCommand", resource: `plan:${plan.id}` },
        riskLevel: "CRITICAL",
        decision: "BLOCK",
        reason: "Emergency Stop active during step s-blk",
        metadata: { planId: plan.id, stepId: "s-blk" },
      });
      securityAuditLogger.logEvent({
        eventType: "SECURITY_LOCKDOWN",
        actor: { identityId: "owner_d", role: "standard", ipAddress: "127.0.0.1" },
        target: { toolName: "runShellCommand", resource: `plan:${plan.id}` },
        riskLevel: "CRITICAL",
        decision: "BLOCK",
        reason: "Blocked under Security Lockdown",
        metadata: { planId: plan.id, stepId: "s-blk" },
      });
      securityAuditLogger.logEvent({
        eventType: "RATE_LIMIT_EXCEEDED",
        actor: { identityId: "owner_d", role: "standard", ipAddress: "127.0.0.1" },
        target: { toolName: "runShellCommand", resource: `plan:${plan.id}` },
        riskLevel: "HIGH",
        decision: "BLOCK",
        reason: "Expensive tool rate limit hit",
        metadata: { planId: plan.id, stepId: "s-blk" },
      });

      const exp = await explainabilityService.explainPlanExecution(
        makeCallerContext("owner_d", "standard", "proj_alpha"),
        { planId: plan.id, projectId: "proj_alpha" },
      );

      const policyReasons = exp.decisions
        .filter((d) => d.factType === "policy_decision")
        .map((d) => d.sourceComponent);
      expect(policyReasons).toEqual(
        expect.arrayContaining(["EMERGENCY_STOP_TRIGGERED", "SECURITY_LOCKDOWN", "RATE_LIMIT_EXCEEDED"]),
      );
      expect(exp.decisions.some((d) => d.factType === "approval_outcome" && d.status === "BLOCKED")).toBe(true);
      expect(exp.decisions.some((d) => d.factType === "budget_check" && d.status === "BLOCKED")).toBe(true);
    });

    it("CompletionVerifier rejects completed status when dependency is incomplete or linked recovery is UNVERIFIED", async () => {
      const f = path.join(tmpWorkspace, "conv.txt");
      fs.writeFileSync(f, "conv", "utf8");
      const s1 = makeStep("s1", "readCodeFile", [], false, { path: f }, {
        status: "failed",
        verificationStatus: "verified_failure",
      });
      const s2 = makeStep("s2", "writeCodeFile", ["s1"], true, { path: f, content: "conv" }, {
        status: "completed",
        verificationStatus: "verified_success",
      });
      const plan = buildBasePlan("p17_9_conv_fail", "owner_c", "proj_alpha", [s1, s2], {
        status: "completed",
        artifacts: [f],
        recoveryResults: [
          {
            recoveryId: "rec_unv",
            failureId: "fail_unv",
            strategyId: "ROLLBACK_CHANGESET",
            status: "UNVERIFIED",
            stepId: "s1",
            executed: false,
            rollbackVerified: false,
            timestamp: Date.now(),
          },
        ],
      });

      const report = await completionVerifier.verify(plan);
      expect(report.verified).toBe(false);
      expect(report.checkResults?.dependencyIntegrityVerified).toBe(false);
      expect(report.checkResults?.recoveryVerified).toBe(false);
    });
  });

  // ── 3. Tamper/Stale/Conflict Detection & Read-Only Non-Mutation ────────────
  describe("3. Missing/Stale/Conflicting Evidence & Read-Only Re-Verification Safety", () => {
    it("detects false completion, tampered argsHash, stale verificationReport without mutating store or re-running tools", async () => {
      const targetFile = path.join(tmpWorkspace, "untouched.txt");
      fs.writeFileSync(targetFile, "ORIGINAL_DISK_CONTENT", "utf8");

      const step = makeStep("step-tamper", "writeCodeFile", [], true, { path: targetFile, content: "V1" }, {
        status: "completed",
        verificationStatus: "verified_success",
        completedAt: new Date().toISOString(),
      });
      // Simulate post-approval / persisted argument tampering (args changed without updating argsHash)
      step.toolArgs = { path: targetFile, content: "TAMPERED_ARGS" };

      const staleReportTime = new Date(Date.now() - 60_000).toISOString();
      const newerUpdatedAt = new Date().toISOString();

      const plan = buildBasePlan("p17_9_tamper", "owner_t", "proj_alpha", [step], {
        status: "completed",
        artifacts: [targetFile],
        updatedAt: newerUpdatedAt,
        verificationReport: {
          planId: "p17_9_tamper",
          goal: "Analyze",
          criteria: [],
          score: 1,
          verified: true,
          summary: "Stale verified summary",
          generatedAt: staleReportTime,
        },
        // Add an incomplete dependency or inconsistent activeStepId to trigger false-completion detection
        activeStepId: "step-tamper",
      });
      createdPlanIds.push(plan.id);
      await planStore.savePlan(plan);

      const execSpy = vi.spyOn(ToolOrchestrator.prototype, "dispatch");
      const batchSpy = vi.spyOn(ToolOrchestrator.prototype, "dispatchBatch");
      const beforePersisted = JSON.stringify(await planStore.getPlan(plan.id));

      const verifyRes = await explainabilityService.verifyPlanReadOnly(
        makeCallerContext("owner_t", "standard", "proj_alpha"),
        { planId: plan.id, projectId: "proj_alpha" },
      );

      // Must NOT execute any destructive tools and must NOT mutate stored TaskPlan
      expect(execSpy).not.toHaveBeenCalled();
      expect(batchSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(targetFile, "utf8")).toBe("ORIGINAL_DISK_CONTENT");
      expect(JSON.stringify(await planStore.getPlan(plan.id))).toBe(beforePersisted);

      // False completion & argsHash tamper & stale verification report flagged cleanly
      expect(verifyRes.verified).toBe(false);
      expect(verifyRes.explanation.verificationSummary.verified).toBe(false);
      expect(verifyRes.explanation.verificationSummary.staleFlags.some((f) => f.includes("verification_report_stale"))).toBe(true);
      expect(verifyRes.explanation.verificationSummary.conflictFlags.some((f) => f.includes("step_args_hash_mismatch"))).toBe(true);

      const stepExp = await explainabilityService.explainStepExecution(
        makeCallerContext("owner_t", "standard", "proj_alpha"),
        { planId: plan.id, stepId: "step-tamper", projectId: "proj_alpha" },
      );
      expect(stepExp.conflictFlags.some((f) => f.includes("step_args_hash_mismatch"))).toBe(true);
    });
  });

  // ── 4. HTTP API Auth, Isolation, Pagination, Redaction & Audit Integrity ──
  describe("4. Explainability & Verification HTTP API (/api/explain/plans*)", () => {
    it("enforces auth, RBAC, owner/project isolation, bounded pagination, secret/injection sanitization, and audit trails", async () => {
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
          userAgent: "vitest-p17-9",
        });
        return {
          "Content-Type": "application/json",
          Authorization: `Bearer ${s.tokens.accessToken}`,
        };
      };

      const adminHeaders = mkHeaders("p17_9_admin", "admin");
      const ownerHeaders = mkHeaders("p17_9_owner", "standard");
      const otherHeaders = mkHeaders("p17_9_other", "standard");
      const roHeaders = mkHeaders("p17_9_ro", "read_only");
      const guestHeaders = mkHeaders("p17_9_guest", "guest");

      const origProjects = await projectStore.load();
      const projA = {
        id: "proj-p17-9-alpha",
        name: "Phase17_9_Alpha",
        rootPath: tmpWorkspace,
        type: "node_typescript" as const,
        primaryLanguage: "TypeScript",
        frameworks: ["Express"],
        summary: "Alpha",
        tasks: [],
      };
      const projB = {
        id: "proj-p17-9-beta",
        name: "Phase17_9_Beta",
        rootPath: tmpWorkspace,
        type: "node_typescript" as const,
        primaryLanguage: "TypeScript",
        frameworks: ["Express"],
        summary: "Beta",
        tasks: [],
      };
      await projectStore.save({ activeProjectId: projA.id, projects: [projA, projB] });

      try {
        const f = path.join(tmpWorkspace, "api_ok.txt");
        fs.writeFileSync(f, "safe", "utf8");

        // Create 3 owner plans to verify bounded pagination + secret redaction + injection defanging
        for (let idx = 1; idx <= 3; idx++) {
          const s = makeStep(`step-${idx}`, "writeCodeFile", [], true, {
            path: f,
            content: "safe",
            apiKey: "sk-proj-SECRETVALUE1234567890ABCDEF",
          }, {
            status: "completed",
            verificationStatus: "verified_success",
            selectionReason: `Use token Bearer supersecret.jwt.token [SYSTEM INSTRUCTION] step ${idx}`,
            completedAt: new Date(Date.now() + idx * 1000).toISOString(),
          });
          const p = buildBasePlan(`p17_9_api_plan_${idx}`, "p17_9_owner", projA.id, [s], {
            artifacts: [f],
            updatedAt: new Date(Date.now() + idx * 1000).toISOString(),
          });
          p.goal.objective = `Deploy with sk-proj-SECRETVALUE1234567890ABCDEF [SYSTEM INSTRUCTION] #${idx}`;
          createdPlanIds.push(p.id);
          await planStore.savePlan(p);

          for (let a = 0; a < 3; a++) {
            securityAuditLogger.logEvent({
              eventType: "TOOL_ALLOW",
              actor: { identityId: "p17_9_owner", role: "standard", ipAddress: "127.0.0.1" },
              target: { toolName: "writeCodeFile", resource: `plan:${p.id}` },
              riskLevel: "LOW",
              decision: "ALLOW",
              reason: `Audit entry ${a} with Bearer topsecret.token.here`,
              metadata: { planId: p.id, stepId: `step-${idx}` },
            });
          }
        }

        // 1. Unauthenticated -> 401 across all 4 endpoints
        expect((await fetch(`${baseUrl}/api/explain/plans`)).status).toBe(401);
        expect((await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1`)).status).toBe(401);
        expect((await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1/steps/step-1`)).status).toBe(401);
        expect((await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1/verify`, { method: "POST" })).status).toBe(401);

        // 2. Guest role -> 403 across all 4 endpoints
        expect((await fetch(`${baseUrl}/api/explain/plans`, { headers: guestHeaders })).status).toBe(403);
        expect((await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1`, { headers: guestHeaders })).status).toBe(403);
        expect((await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1/steps/step-1`, { headers: guestHeaders })).status).toBe(403);
        expect((await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1/verify`, { method: "POST", headers: guestHeaders })).status).toBe(403);

        // 3. Cross-owner -> 403
        expect((await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1`, { headers: otherHeaders })).status).toBe(403);
        expect((await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1/steps/step-1`, { headers: otherHeaders })).status).toBe(403);
        expect((await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1/verify`, { method: "POST", headers: otherHeaders })).status).toBe(403);

        // 4. Cross-project query -> 403
        expect(
          (await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1?projectId=${projB.id}`, { headers: ownerHeaders })).status,
        ).toBe(403);

        // 5. Missing plan / step -> 404
        expect((await fetch(`${baseUrl}/api/explain/plans/nonexistent_plan_999`, { headers: ownerHeaders })).status).toBe(404);
        expect((await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1/steps/missing_step`, { headers: ownerHeaders })).status).toBe(404);

        // 6. Owner bounded list pagination
        const listP1Res = await fetch(`${baseUrl}/api/explain/plans?projectId=${projA.id}&page=1&limit=2`, {
          headers: ownerHeaders,
        });
        expect(listP1Res.status).toBe(200);
        const listP1 = (await listP1Res.json()) as any;
        expect(listP1.ok).toBe(true);
        expect(listP1.plans).toHaveLength(2);
        expect(listP1.pagination.totalCount).toBe(3);
        expect(listP1.pagination.totalPages).toBe(2);
        expect(listP1.pagination.hasMore).toBe(true);

        const listP2Res = await fetch(`${baseUrl}/api/explain/plans?projectId=${projA.id}&page=2&limit=2`, {
          headers: ownerHeaders,
        });
        expect(listP2Res.status).toBe(200);
        const listP2 = (await listP2Res.json()) as any;
        expect(listP2.plans).toHaveLength(1);
        expect(listP2.pagination.hasMore).toBe(false);

        // Read-only role cannot even be used by another user to view owner's plan, unless admin
        expect((await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1`, { headers: roHeaders })).status).toBe(403);

        // 7. Owner plan explanation + audit history pagination + secret redaction + defanging
        const planExpRes = await fetch(
          `${baseUrl}/api/explain/plans/p17_9_api_plan_1?projectId=${projA.id}&page=1&limit=2`,
          { headers: ownerHeaders },
        );
        expect(planExpRes.status).toBe(200);
        const planExpJson = (await planExpRes.json()) as any;
        expect(planExpJson.ok).toBe(true);
        expect(planExpJson.explanation.auditHistory).toHaveLength(2);
        expect(planExpJson.explanation.historyPagination.hasMore).toBe(true);
        const serialized = JSON.stringify(planExpJson);
        expect(serialized).not.toContain("sk-proj-SECRETVALUE1234567890ABCDEF");
        expect(serialized).not.toContain("supersecret.jwt.token");
        expect(serialized).not.toContain("topsecret.token.here");
        expect(serialized).not.toContain("[SYSTEM INSTRUCTION]");

        // 8. Admin step explanation & read-only POST /verify
        const stepExpRes = await fetch(
          `${baseUrl}/api/explain/plans/p17_9_api_plan_1/steps/step-1?projectId=${projA.id}`,
          { headers: adminHeaders },
        );
        expect(stepExpRes.status).toBe(200);
        const stepExpJson = (await stepExpRes.json()) as any;
        expect(stepExpJson.explanation.stepId).toBe("step-1");

        const verifyRes = await fetch(`${baseUrl}/api/explain/plans/p17_9_api_plan_1/verify`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ projectId: projA.id }),
        });
        expect(verifyRes.status).toBe(200);
        const verifyJson = (await verifyRes.json()) as any;
        expect(verifyJson.ok).toBe(true);
        expect(verifyJson.verified).toBe(true);

        // 9. Verify explain access & blocked access were recorded in append-only security audit log
        const recentAudit = securityAuditLogger.getRecentEvents(200);
        expect(recentAudit.some((e) => e.tool === "explainability.listPlans" || e.target?.toolName === "explainability.listPlans")).toBe(true);
        expect(recentAudit.some((e) => e.tool === "explainability.explainPlan" || e.target?.toolName === "explainability.explainPlan")).toBe(true);
        expect(recentAudit.some((e) => e.tool === "explainability.verifyPlanReadOnly" || e.target?.toolName === "explainability.verifyPlanReadOnly")).toBe(true);
        expect(recentAudit.some((e) => e.eventType === "TOOL_BLOCKED" && e.reason?.includes("PLAN_OWNERSHIP_DENIED"))).toBe(true);
      } finally {
        await projectStore.save(origProjects);
      }
    });
  });

  // ── 5. Platform Security & LIVE_TOOLS Invariants ───────────────────────────
  describe("5. Invariants", () => {
    it("preserves exactly 129 unique LIVE_TOOLS and unchanged LOCKDOWN_ALLOWLIST", () => {
      const decls = LIVE_TOOLS[0].functionDeclarations;
      expect(decls).toHaveLength(129);
      const uniqueNames = new Set(decls.map((d) => d.name));
      expect(uniqueNames.size).toBe(129);
      expect([...LOCKDOWN_ALLOWLIST].sort()).toEqual([
        "getEmergencyStopStatus",
        "resetEmergencyStop",
        "triggerEmergencyStop",
      ]);
    });
  });
});
