/**
 * MYRAA — Phase 17.8: Real Recovery Execution Tests
 *
 * Exercises genuine end-to-end recovery execution through SelfCorrectionCoordinator,
 * RealRecoveryExecutor, EngineeringRunner, ChangeSetManager, ToolOrchestrator,
 * RecoveryVerifier, and HttpGateway /api/recovery/execute — with zero mock success.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";

import { selfCorrectionCoordinator } from "../../backend/recovery/SelfCorrectionCoordinator.ts";
import { recoveryVerifier } from "../../backend/recovery/RecoveryVerifier.ts";
import { TaskOrchestrator } from "../../backend/planner/TaskOrchestrator.ts";
import { PlanStore, planStore } from "../../backend/planner/PlanStore.ts";
import { GoalParser } from "../../backend/planner/GoalParser.ts";
import { hashArgs } from "../../backend/planner/CheckpointManager.ts";
import { changeSetManager } from "../../backend/coding/ChangeSetManager.ts";
import { sha256Hex } from "../../backend/coding/UnifiedDiffEngine.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine, LOCKDOWN_ALLOWLIST } from "../../backend/security/SecurityPolicyEngine.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { registerSafeRoot } from "../../backend/security/PermissionManager.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import type { TaskPlan } from "../../backend/planner/PlannerTypes.ts";

describe("Phase 17.8 — Real Recovery Execution", () => {
  let tmpRoot: string;
  let tmpDataDir: string;
  let origDataDir: string | undefined;

  function makeTempRepo(): string {
    const dir = fs.mkdtempSync(path.join(tmpRoot, "repo-"));
    registerSafeRoot(dir);
    return dir;
  }

  function makeTsRepo(failingType: boolean): string {
    const ws = makeTempRepo();
    fs.writeFileSync(
      path.join(ws, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext" },
        include: ["src/**/*.ts"],
      }),
      "utf-8",
    );
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "src", "calc.ts"),
      failingType
        ? `export function add(a: number, b: number): number {\n  return "bad";\n}\n`
        : `export function add(a: number, b: number): number {\n  return a + b;\n}\n`,
      "utf-8",
    );
    return ws;
  }

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-p178-"));
    tmpDataDir = fs.mkdtempSync(path.join(tmpRoot, "data-"));
    registerSafeRoot(tmpRoot);
    origDataDir = process.env.SORA_DATA_DIR;
    process.env.SORA_DATA_DIR = tmpDataDir;

    selfCorrectionCoordinator.reset();
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    securityPolicyEngine.setMode("BALANCED");
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_8_setup");
    }
  });

  afterEach(async () => {
    selfCorrectionCoordinator.reset();
    securityPolicyEngine.resetForTesting();
    securityPolicyEngine.setMode("BALANCED");
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_8_cleanup");
    }
    if (origDataDir === undefined) {
      delete process.env.SORA_DATA_DIR;
    } else {
      process.env.SORA_DATA_DIR = origDataDir;
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("1. Executes real EngineeringRunner checks (failing tsc -> real failure, fixed tsc -> verified SUCCESS), DISCOVER_EXECUTABLE_PATH, and INSPECT_PACKAGE_MANIFEST", async () => {
    const ws = makeTsRepo(true);
    const planId = "p178_real_runner_plan";
    const goal = new GoalParser().parse("Fix build error cleanly");
    const orch = new TaskOrchestrator(new PlanStore());
    await orch.createCanonicalTrackedPlan({
      planId,
      goal,
      steps: [
        {
          id: "step_tsc",
          phase: "test",
          status: "failed",
          description: "Run TypeScript check",
          toolName: "runEngineeringChecks",
          toolArgs: { checks: ["tsc"], workspaceRoot: ws },
          argsHash: hashArgs({ checks: ["tsc"], workspaceRoot: ws }),
          requiredCapabilities: [],
          dependsOn: [],
          isDestructive: false,
          checkpointRequired: false,
          retryCount: 0,
          maxRetries: 1,
        },
      ],
      sourceCoordinator: "recovery",
      externalCorrelationId: "corr_p178_1",
      ownerId: "op_p178",
      projectId: "proj_p178",
    });

    // Make plan "failed" so canonical recovery transitions work accurately
    const initialPlan = await planStore.getPlan(planId);
    expect(initialPlan).toBeDefined();
    await planStore.savePlanAtomic({ ...initialPlan!, status: "failed" }, initialPlan!.version);

    // 1a. Failing TypeScript repo MUST return FAILED (never mock exitCode: 0)
    const handled = selfCorrectionCoordinator.handleFailure({
      planId,
      stepId: "step_tsc",
      operation: "tsc --noEmit",
      stderr: "error TS2322: Type 'string' is not assignable to type 'number'.",
      exitCode: 2,
    });

    const failRec = await selfCorrectionCoordinator.executeRecovery({
      failureId: handled.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      planId,
      stepId: "step_tsc",
      workspaceRoot: ws,
      checks: ["tsc"],
      operatorId: "op_p178",
      projectId: "proj_p178",
    });
    expect(failRec.status).toBe("FAILED");
    expect(failRec.executed).toBe(true);
    expect(failRec.exitCode).not.toBe(0);
    expect(failRec.runnerResults?.[0].status).toBe("FAILED");
    expect((await planStore.getPlan(planId))?.status).toBe("failed");

    // 1b. Fix source file -> re-run real tsc check -> verified SUCCESS & canonical TaskPlan converged to completed
    fs.writeFileSync(
      path.join(ws, "src", "calc.ts"),
      `export function add(a: number, b: number): number {\n  return a + b;\n}\n`,
      "utf-8",
    );

    const passRec = await selfCorrectionCoordinator.executeRecovery({
      failureId: handled.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      planId,
      stepId: "step_tsc",
      workspaceRoot: ws,
      checks: ["tsc"],
      operatorId: "op_p178",
      projectId: "proj_p178",
    });
    expect(passRec.status).toBe("SUCCESS");
    expect(passRec.executed).toBe(true);
    expect(passRec.exitCode).toBe(0);
    expect(passRec.runnerResults?.[0].verified).toBe(true);

    const finalPlan = await planStore.getPlan(planId);
    expect(finalPlan?.status).toBe("completed");
    expect(finalPlan?.consistencyStatus).toBe("CONSISTENT");
    expect(finalPlan?.budgetUsage?.toolCalls).toBeGreaterThanOrEqual(2);
    expect(finalPlan?.budgetUsage?.costTelemetryStatus).toBe("UNVERIFIED"); // never assumed zero!

    // 1c. Duplicate recovery on already-resolved failure is blocked
    const dupRec = await selfCorrectionCoordinator.executeRecovery({
      failureId: handled.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      planId,
      workspaceRoot: ws,
      checks: ["tsc"],
      operatorId: "op_p178",
      projectId: "proj_p178",
    });
    expect(dupRec.status).toBe("BLOCKED");
    expect(dupRec.error).toContain("DUPLICATE_RECOVERY_REJECTED");

    // 1d. Real DISCOVER_EXECUTABLE_PATH for `node` + real INSPECT_PACKAGE_MANIFEST
    const nodeFail = selfCorrectionCoordinator.handleFailure({
      operation: "spawnNode",
      targetResource: "node",
      errorMessage: "spawn node ENOENT",
      exitCode: 1,
    });
    const nodeRec = await selfCorrectionCoordinator.executeRecovery({
      failureId: nodeFail.failure.id,
      strategyId: "DISCOVER_EXECUTABLE_PATH",
      operatorId: "op_p178",
    });
    expect(nodeRec.status).toBe("SUCCESS");
    expect(typeof nodeRec.stdout).toBe("string");
    expect(fs.existsSync(String(nodeRec.stdout))).toBe(true);

    const pkgFail = selfCorrectionCoordinator.handleFailure({
      operation: "importDep",
      targetResource: "vitest",
      errorMessage: "ERR_MODULE_NOT_FOUND vitest",
      exitCode: 1,
    });
    const pkgRec = await selfCorrectionCoordinator.executeRecovery({
      failureId: pkgFail.failure.id,
      strategyId: "INSPECT_PACKAGE_MANIFEST",
      workspaceRoot: process.cwd(),
      operatorId: "op_p178",
      secContext: { identityId: "op_p178", role: "admin", ipAddress: "127.0.0.1", isLocal: true },
    });
    expect(pkgRec.status).toBe("SUCCESS");
    expect(pkgRec.stdout).toContain("target 'vitest' declared");
  }, 30_000);

  it("2. Executes real atomic patch recovery & verified ChangeSet rollback with strict human approval and single-use tokens", async () => {
    const ws = makeTsRepo(true);
    const calcRel = "src/calc.ts";
    const calcAbs = path.join(ws, calcRel);
    const originalBroken = fs.readFileSync(calcAbs, "utf-8");
    const brokenHash = sha256Hex(originalBroken);

    const fixPatch = [
      `--- a/${calcRel}`,
      `+++ b/${calcRel}`,
      `@@ -1,3 +1,3 @@`,
      ` export function add(a: number, b: number): number {`,
      `-  return "bad";`,
      `+  return a + b;`,
      ` }`,
      ``,
    ].join("\n");

    // 2a. Patch recovery via APPLY_RECOVERY_PATCH requires sora_conf_ + cs_tok_ and runs real tsc post-check
    const cs = changeSetManager.createChangeSet({
      taskId: "t_patch_rec",
      patch: fixPatch,
      files: [calcRel],
      risk: "HIGH",
      operations: ["file.replaceContent"],
      workspaceRoot: ws,
      captureSnapshots: true,
    });

    const patchFail = selfCorrectionCoordinator.handleFailure({
      operation: "tsc --noEmit",
      targetResource: calcRel,
      stderr: "error TS2322: Type 'string' is not assignable to type 'number'.",
      exitCode: 2,
      context: { changeSetId: cs.changeSetId, workspaceRoot: ws },
    });

    // Missing sora_conf_ token MUST fail closed
    const missingTok = await selfCorrectionCoordinator.executeRecovery({
      failureId: patchFail.failure.id,
      strategyId: "APPLY_RECOVERY_PATCH",
      changeSetId: cs.changeSetId,
      changeSetApprovalToken: cs.approvalToken,
      workspaceRoot: ws,
      checks: ["tsc"],
      operatorId: "op_patch",
    });
    expect(missingTok.status).toBe("BLOCKED");
    expect(missingTok.error).toContain("CONFIRMATION_REQUIRED");
    expect(fs.readFileSync(calcAbs, "utf-8")).toBe(originalBroken);

    // Valid human sora_conf_ + single-use cs_tok_ applies patch atomically and verifies with real tsc!
    const patchConfTok = securityPolicyEngine.generateConfirmationToken(
      "recovery_execute",
      { failureId: patchFail.failure.id, strategyId: "APPLY_RECOVERY_PATCH", changeSetId: cs.changeSetId },
      "sess_patch",
      { identityId: "op_patch" },
    );

    const appliedRec = await selfCorrectionCoordinator.executeRecovery({
      failureId: patchFail.failure.id,
      strategyId: "APPLY_RECOVERY_PATCH",
      changeSetId: cs.changeSetId,
      changeSetApprovalToken: cs.approvalToken,
      confirmationToken: patchConfTok,
      workspaceRoot: ws,
      checks: ["tsc"],
      operatorId: "op_patch",
      sessionId: "sess_patch",
    });
    expect(appliedRec.status).toBe("SUCCESS");
    expect(appliedRec.runnerResults?.[0].verified).toBe(true);
    expect(fs.readFileSync(calcAbs, "utf-8")).toContain("return a + b;");

    // 2b. Verified Rollback recovery using single-use rb_tok_ + sora_conf_ restores brokenHash on disk!
    const rbIssued = changeSetManager.issueRollbackConfirmation(cs.changeSetId);
    const rbFail = selfCorrectionCoordinator.handleFailure({
      operation: "revertBadChange",
      targetResource: calcRel,
      errorMessage: "Regression introduced; rollback requested",
      exitCode: 1,
      context: { changeSetId: cs.changeSetId },
    });

    const rbConfTok = securityPolicyEngine.generateConfirmationToken(
      "recovery_execute",
      { failureId: rbFail.failure.id, strategyId: "ROLLBACK_CHANGESET", changeSetId: cs.changeSetId },
      "sess_rb",
      { identityId: "op_patch" },
    );

    const rbRec = await selfCorrectionCoordinator.executeRecovery({
      failureId: rbFail.failure.id,
      strategyId: "ROLLBACK_CHANGESET",
      changeSetId: cs.changeSetId,
      rollbackToken: rbIssued.rollbackToken,
      confirmationToken: rbConfTok,
      workspaceRoot: ws,
      operatorId: "op_patch",
      sessionId: "sess_rb",
    });
    expect(rbRec.status).toBe("SUCCESS");
    expect(rbRec.rollbackReport?.verifiedFiles[0].restored).toBe(true);
    expect(sha256Hex(fs.readFileSync(calcAbs, "utf-8"))).toBe(brokenHash);

    // Replay of consumed rollback confirmation token or consumed rb_tok_ is strictly blocked!
    const replayFail = selfCorrectionCoordinator.handleFailure({
      operation: "replayRollback",
      errorMessage: "replay attempt",
      exitCode: 1,
    });
    const replayRec = await selfCorrectionCoordinator.executeRecovery({
      failureId: replayFail.failure.id,
      strategyId: "ROLLBACK_CHANGESET",
      changeSetId: cs.changeSetId,
      rollbackToken: rbIssued.rollbackToken,
      confirmationToken: rbConfTok,
      workspaceRoot: ws,
      operatorId: "op_patch",
      sessionId: "sess_rb",
    });
    expect(replayRec.status).toBe("BLOCKED");
    expect(replayRec.error).toContain("CONFIRMATION_INVALID");
  }, 30_000);

  it("3. Returns UNVERIFIED when executor/runner/tests are missing or zero tests executed, never faking PASS", async () => {
    const emptyWs = makeTempRepo();

    const fail = selfCorrectionCoordinator.handleFailure({
      operation: "pytest",
      errorMessage: "AssertionError: failed test",
      exitCode: 1,
    });

    // No applicable runner present -> UNVERIFIED
    const noRunnerRec = await selfCorrectionCoordinator.executeRecovery({
      failureId: fail.failure.id,
      strategyId: "ISOLATE_FAILED_TEST_FILE",
      workspaceRoot: emptyWs,
      operatorId: "op_unver",
    });
    expect(noRunnerRec.status).toBe("UNVERIFIED");
    expect(noRunnerRec.executed).toBe(false);

    // Zero verified tests executed -> RecoveryVerifier must return UNVERIFIED, NOT SUCCESS
    const zeroTestEval = recoveryVerifier.verify({
      exitCode: 0,
      executed: true,
      runnerResults: [
        {
          runner: "vitest",
          status: "PASSED",
          executed: true,
          verified: true,
          exitCode: 0,
          durationMs: 12,
          stdout: "0 tests ran",
          stderr: "",
          counts: { total: 0, passed: 0, failed: 0 },
          diagnostics: [],
          summary: "0 tests",
        },
      ],
      requirements: [{ type: "TEST_PASSED", target: emptyWs }],
    });
    expect(zeroTestEval.status).toBe("UNVERIFIED");
    expect(zeroTestEval.verified).toBe(false);
  });

  it("4. Blocks AI self-approval, spoofed flags, Emergency Stop, Security Lockdown, guest RBAC, budget exhaustion & concurrent duplicate runs", async () => {
    const ws = makeTsRepo(false);

    const fail = selfCorrectionCoordinator.handleFailure({
      operation: "tsc --noEmit",
      errorMessage: "error TS2304: sample error",
      exitCode: 1,
    });

    // 4a. AI self-approval blocked across roles and specialist identities
    for (const aiAttempt of [
      { operatorId: "ai", callerRole: "ai" },
      { operatorId: "coder", callerRole: "standard" },
      { operatorId: "op_human", callerRole: "standard", isAiInitiated: true },
    ]) {
      const blockedAi = await selfCorrectionCoordinator.executeRecovery({
        failureId: fail.failure.id,
        strategyId: "RUN_ENGINEERING_CHECKS",
        workspaceRoot: ws,
        ...aiAttempt,
      });
      expect(blockedAi.status).toBe("BLOCKED");
      expect(blockedAi.error).toContain("AI_SELF_APPROVAL_PROHIBITED");
    }

    // 4b. Guest / read_only RBAC blocked
    const blockedGuest = await selfCorrectionCoordinator.executeRecovery({
      failureId: fail.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      workspaceRoot: ws,
      operatorId: "guest_1",
      callerRole: "guest",
    });
    expect(blockedGuest.status).toBe("BLOCKED");
    expect(blockedGuest.error).toContain("PERMISSION_DENIED");

    // 4c. Spoofed userApprovalGranted rejected
    const spoofed = await selfCorrectionCoordinator.executeRecovery({
      failureId: fail.failure.id,
      strategyId: "DIAGNOSE_AND_PATCH_SYNTAX",
      operatorId: "op_human",
      ...( { userApprovalGranted: true } as any ),
    });
    expect(spoofed.status).toBe("BLOCKED");
    expect(spoofed.error).toContain("CONFIRMATION_REQUIRED");

    // 4d. Emergency Stop blocks execution
    emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "test stop" });
    const esBlocked = await selfCorrectionCoordinator.executeRecovery({
      failureId: fail.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      workspaceRoot: ws,
      operatorId: "op_human",
    });
    expect(esBlocked.status).toBe("BLOCKED");
    expect(esBlocked.error).toContain("Emergency Stop");
    await emergencyStopCoordinator.reset("test_resume");

    // 4e. Security Lockdown blocks state-changing rollback even if invoked directly
    securityPolicyEngine.setMode("LOCKDOWN");
    const lockBlocked = await selfCorrectionCoordinator.executeRecovery({
      failureId: fail.failure.id,
      strategyId: "ROLLBACK_CHANGESET",
      changeSetId: "cs_lock",
      operatorId: "op_human",
    });
    expect(lockBlocked.status).toBe("BLOCKED");
    expect(lockBlocked.error).toContain("LOCKDOWN");
    securityPolicyEngine.setMode("BALANCED");

    // 4f. Canonical ExecutionBudget exhaustion blocks recovery BEFORE execution
    const budgetPlanId = "p178_budget_exhausted";
    const now = new Date().toISOString();
    const bPlan: TaskPlan = {
      id: budgetPlanId,
      ownerId: "op_human",
      projectId: "proj_b",
      goal: new GoalParser().parse("Fix budget plan"),
      status: "failed",
      steps: [
        {
          id: "s_1",
          phase: "test",
          status: "failed",
          description: "Test step",
          toolName: "runEngineeringChecks",
          toolArgs: {},
          argsHash: hashArgs({}),
          requiredCapabilities: [],
          dependsOn: [],
          isDestructive: false,
          checkpointRequired: false,
          retryCount: 1,
          maxRetries: 1,
        },
      ],
      budget: {
        maxSteps: 5,
        maxToolCalls: 10,
        maxWallClockMs: 60_000,
        maxRetriesPerPlan: 1,
        maxParallelSteps: 1,
      },
      budgetUsage: {
        stepsStarted: 1,
        stepsCompleted: 0,
        stepsFailed: 1,
        toolCalls: 1,
        retriesUsed: 1, // Exhausted!
        elapsedWallClockMs: 50,
        maxObservedConcurrency: 1,
        costTelemetryStatus: "UNVERIFIED",
        exhausted: false,
      },
      executionLog: [],
      artifacts: [],
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    await planStore.savePlanAtomic(bPlan, 0);

    const budgetFail = selfCorrectionCoordinator.handleFailure({
      planId: budgetPlanId,
      stepId: "s_1",
      operation: "tsc",
      errorMessage: "TS error",
      exitCode: 1,
    });
    const budgetBlocked = await selfCorrectionCoordinator.executeRecovery({
      failureId: budgetFail.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      planId: budgetPlanId,
      workspaceRoot: ws,
      checks: ["tsc"],
      operatorId: "op_human",
      projectId: "proj_b",
    });
    expect(budgetBlocked.status).toBe("BLOCKED");
    expect(budgetBlocked.error).toContain("BUDGET_EXHAUSTED");

    // 4g. Concurrent duplicate recovery on same failureId is rejected cleanly
    let releaseSlow!: () => void;
    const slowBarrier = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const slowFail = selfCorrectionCoordinator.handleFailure({
      operation: "slowCheck",
      errorMessage: "timeout error",
      exitCode: 1,
    });
    const pFirst = selfCorrectionCoordinator.executeRecovery({
      failureId: slowFail.failure.id,
      strategyId: "SLOW_RECOVERY",
      operatorId: "op_human",
      executor: async () => {
        await slowBarrier;
        return { exitCode: 0 };
      },
      requirements: [{ type: "EXIT_CODE_ZERO", target: "ws" }],
    });
    const pConcurrent = await selfCorrectionCoordinator.executeRecovery({
      failureId: slowFail.failure.id,
      strategyId: "SLOW_RECOVERY",
      operatorId: "op_human",
      executor: async () => ({ exitCode: 0 }),
    });
    expect(pConcurrent.status).toBe("BLOCKED");
    expect(pConcurrent.error).toContain("CONCURRENT_RECOVERY_REJECTED");
    releaseSlow();
    await pFirst;
  });

  it("5. Enforces timeout/AbortSignal cancellation, protected .env boundaries, HTTP API isolation & 129 LIVE_TOOLS invariant", async () => {
    // 5a. Timeout enforcement triggers abort without hanging
    const tFail = selfCorrectionCoordinator.handleFailure({
      operation: "longOp",
      errorMessage: "ETIMEDOUT",
      exitCode: 1,
    });
    let sawAbort = false;
    const tOutRes = await selfCorrectionCoordinator.executeRecovery({
      failureId: tFail.failure.id,
      strategyId: "TIMEOUT_TEST",
      timeoutMs: 80,
      operatorId: "op_time",
      executor: async (signal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () => {
            sawAbort = true;
            resolve({ exitCode: 1, stderr: "aborted" });
          }, { once: true });
        }),
    });
    expect(sawAbort).toBe(true);
    expect(tOutRes.status).toBe("FAILED");
    expect(tOutRes.error).toContain("BUDGET_EXHAUSTED");

    // 5b. Protected .env modification / normalization rejected
    const ws = makeTsRepo(false);
    const envFail = selfCorrectionCoordinator.handleFailure({
      operation: "modifyEnv",
      targetResource: ".env",
      errorMessage: "ENOENT .env",
      exitCode: 1,
    });
    const envRec = await selfCorrectionCoordinator.executeRecovery({
      failureId: envFail.failure.id,
      strategyId: "NORMALIZE_PATH_FORMAT",
      workspaceRoot: ws,
      operatorId: "op_env",
    });
    expect(envRec.status).toBe("FAILED");
    expect(envRec.stderr).toContain("PROTECTED_PATH_VIOLATION");

    // 5c. HTTP POST /api/recovery/execute real execution, owner isolation & boundary rejection
    const { tokens: adminTokens } = identityAuthManager.createSession({
      deviceId: "dev_p178_admin",
      identityId: "p178_admin",
      role: "admin",
      ipAddress: "127.0.0.1",
    });
    const adminHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminTokens.accessToken}`,
    };

    const app = createHttpApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const analyzeRes = await fetch(`${baseUrl}/api/recovery/analyze`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          operation: "tsc --noEmit",
          errorMessage: "error TS2322: compiler mismatch",
          exitCode: 2,
        }),
      });
      const analyzeBody = (await analyzeRes.json()) as any;
      const failureId = analyzeBody.failure.id;

      // Workspace traversal rejected (403)
      const escapeRes = await fetch(`${baseUrl}/api/recovery/execute`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          failureId,
          strategyId: "RUN_ENGINEERING_CHECKS",
          workspaceRoot: "../../outside_root",
        }),
      });
      expect(escapeRes.status).toBe(403);

      // Real passing tsc execution through HTTP route!
      const execRes = await fetch(`${baseUrl}/api/recovery/execute`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          failureId,
          strategyId: "RUN_ENGINEERING_CHECKS",
          workspaceRoot: ws,
          checks: ["tsc"],
        }),
      });
      expect(execRes.status).toBe(200);
      const execBody = (await execRes.json()) as any;
      expect(execBody.ok).toBe(true);
      expect(execBody.result?.status).toBe("SUCCESS");
      expect(execBody.result?.executed).toBe(true);
      expect(execBody.result?.exitCode).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 5d. Restart reconciliation remains consistent + 129 LIVE_TOOLS & LOCKDOWN_ALLOWLIST preserved
    const allDecls = LIVE_TOOLS.flatMap((entry: any) => entry.functionDeclarations || [entry]);
    const uniqueTools = new Set(allDecls.map((t: any) => t.name || t));
    expect(uniqueTools.size).toBe(129);
    expect([...LOCKDOWN_ALLOWLIST].sort()).toEqual(
      ["getEmergencyStopStatus", "resetEmergencyStop", "triggerEmergencyStop"].sort(),
    );
  }, 30_000);

  it("6. Enforces retry limits, active AbortSignal cancellation, owner/project isolation & restart recovery reconciliation", async () => {
    // 6a. Retry limit enforcement across repeated failed attempts for the same actionId
    const wsBroken = makeTsRepo(true);
    const repeatFail = selfCorrectionCoordinator.handleFailure({
      actionId: "act_retry_cap",
      operation: "tsc --noEmit",
      stderr: "error TS2322: bad type",
      exitCode: 2,
    });
    const r1 = await selfCorrectionCoordinator.executeRecovery({
      failureId: repeatFail.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      workspaceRoot: wsBroken,
      checks: ["tsc"],
      operatorId: "op_retry",
    });
    expect(r1.status).toBe("FAILED");
    const r2 = await selfCorrectionCoordinator.executeRecovery({
      failureId: repeatFail.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      workspaceRoot: wsBroken,
      checks: ["tsc"],
      operatorId: "op_retry",
    });
    expect(r2.status).toBe("FAILED");
    const r3Blocked = await selfCorrectionCoordinator.executeRecovery({
      failureId: repeatFail.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      workspaceRoot: wsBroken,
      checks: ["tsc"],
      operatorId: "op_retry",
    });
    expect(r3Blocked.status).toBe("BLOCKED");
    expect(r3Blocked.error).toContain("Repetition blocked");

    // 6b. Active mid-execution AbortSignal cancellation via cancel(reason, failureId)
    const cancelFail = selfCorrectionCoordinator.handleFailure({
      operation: "cancellableOp",
      errorMessage: "ETIMEDOUT",
      exitCode: 1,
    });
    let signalAbortedObserved = false;
    const cancelExecPromise = selfCorrectionCoordinator.executeRecovery({
      failureId: cancelFail.failure.id,
      strategyId: "CANCEL_MID_FLIGHT",
      operatorId: "op_cancel",
      executor: async (signal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () => {
            signalAbortedObserved = true;
            resolve({ exitCode: 1, stderr: "cancelled" });
          }, { once: true });
        }),
    });
    selfCorrectionCoordinator.cancel("Operator cancelled mid-flight recovery", cancelFail.failure.id);
    const cancelOut = await cancelExecPromise;
    expect(signalAbortedObserved).toBe(true);
    expect(cancelOut.status).toBe("CANCELLED");

    // 6c. Owner/project isolation & post-restart reconciliation -> real tsc recovery
    const wsFixed = makeTsRepo(false);
    const now = new Date().toISOString();
    const restartPlan: TaskPlan = {
      id: "p178_restart_plan",
      ownerId: "owner_iso_A",
      projectId: "proj_iso_A",
      goal: new GoalParser().parse("Verify TypeScript build after crash"),
      status: "running",
      activeStepId: "s_rec_build",
      steps: [
        {
          id: "s_rec_build",
          phase: "test",
          status: "in_progress",
          description: "Run tsc after restart",
          toolName: "runEngineeringChecks",
          toolArgs: { checks: ["tsc"], workspaceRoot: wsFixed },
          argsHash: hashArgs({ checks: ["tsc"], workspaceRoot: wsFixed }),
          requiredCapabilities: [],
          dependsOn: [],
          isDestructive: false,
          checkpointRequired: false,
          retryCount: 0,
          maxRetries: 1,
        },
      ],
      executionLog: [],
      artifacts: [],
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    await planStore.savePlanAtomic(restartPlan, 0);

    const orch = new TaskOrchestrator(new PlanStore());
    const startupSummary = await orch.reconcilePlansOnStartup();
    expect(startupSummary.recoveryRequiredPlanIds).toContain(restartPlan.id);

    const restartFail = selfCorrectionCoordinator.handleFailure({
      planId: restartPlan.id,
      stepId: "s_rec_build",
      operation: "tsc --noEmit",
      errorMessage: "Process interrupted while compiling",
      exitCode: 1,
    });

    // Cross-owner & cross-project blocked before execution
    await expect(
      selfCorrectionCoordinator.executeRecovery({
        failureId: restartFail.failure.id,
        strategyId: "RUN_ENGINEERING_CHECKS",
        planId: restartPlan.id,
        stepId: "s_rec_build",
        workspaceRoot: wsFixed,
        checks: ["tsc"],
        operatorId: "owner_iso_B",
        callerRole: "standard",
        projectId: "proj_iso_A",
      }),
    ).rejects.toThrow(/PLAN_OWNERSHIP_DENIED/);

    await expect(
      selfCorrectionCoordinator.executeRecovery({
        failureId: restartFail.failure.id,
        strategyId: "RUN_ENGINEERING_CHECKS",
        planId: restartPlan.id,
        stepId: "s_rec_build",
        workspaceRoot: wsFixed,
        checks: ["tsc"],
        operatorId: "owner_iso_A",
        callerRole: "standard",
        projectId: "proj_iso_B",
      }),
    ).rejects.toThrow(/CROSS_PROJECT_ACCESS_DENIED/);

    // Legitimate owner executes real recovery after startup reconciliation
    const recoveredAfterRestart = await selfCorrectionCoordinator.executeRecovery({
      failureId: restartFail.failure.id,
      strategyId: "RUN_ENGINEERING_CHECKS",
      planId: restartPlan.id,
      stepId: "s_rec_build",
      workspaceRoot: wsFixed,
      checks: ["tsc"],
      operatorId: "owner_iso_A",
      callerRole: "standard",
      projectId: "proj_iso_A",
    });
    expect(recoveredAfterRestart.status).toBe("SUCCESS");
    const persistedRecovered = await planStore.getPlan(restartPlan.id);
    expect(persistedRecovered?.status).toBe("completed");
    expect(persistedRecovered?.consistencyStatus).toBe("CONSISTENT");
  }, 30_000);
});
