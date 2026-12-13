import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import {
  LOCKDOWN_ALLOWLIST,
  securityPolicyEngine,
} from "../../backend/security/SecurityPolicyEngine.ts";
import {
  EXPENSIVE_TOOL_NAMES,
  llmToolRateLimiter,
} from "../../backend/security/LlmToolRateLimiter.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { ToolOrchestrator, type LiveSession } from "../../backend/tools/ToolOrchestrator.ts";
import { checkpointManager, hashArgs } from "../../backend/planner/CheckpointManager.ts";
import { plannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";
import { selfCorrectionCoordinator } from "../../backend/recovery/SelfCorrectionCoordinator.ts";
import { multiAgentBrainCoordinator, multiAgentSecurityGate } from "../../backend/multiagent/index.ts";
import { mobileWorkflowManager } from "../../backend/workflow/MobileWorkflowManager.ts";
import { planStore } from "../../backend/planner/PlanStore.ts";
import type { SecurityContext } from "../../backend/security/SecurityTypes.ts";

describe("Phase 17.2 — P0 Security & Approval Boundary Hardening", () => {
  let server: http.Server;
  let baseUrl: string;
  let adminHeaders: Record<string, string>;
  let standardAHeaders: Record<string, string>;
  let standardBHeaders: Record<string, string>;
  let readOnlyHeaders: Record<string, string>;
  let guestHeaders: Record<string, string>;

  const localAdminCtx: SecurityContext = {
    identityId: "p17_2_admin",
    role: "admin",
    ipAddress: "127.0.0.1",
    sessionId: "p17_2_sess_admin",
    isLocal: true,
  };

  const localStdACtx: SecurityContext = {
    identityId: "p17_2_std_a",
    role: "standard",
    ipAddress: "127.0.0.1",
    sessionId: "p17_2_sess_std_a",
    isLocal: true,
  };

  const localGuestCtx: SecurityContext = {
    identityId: "p17_2_guest",
    role: "guest",
    ipAddress: "127.0.0.1",
    sessionId: "p17_2_sess_guest",
    isLocal: true,
  };

  function makeMockSession() {
    const responses: any[] = [];
    const session: LiveSession = {
      sendToolResponse: vi.fn((payload: any) => {
        responses.push(...(payload?.functionResponses || []));
      }),
    };
    return { session, responses };
  }

  beforeEach(async () => {
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    llmToolRateLimiter.resetForTesting?.();
    checkpointManager.clearAll();
    multiAgentBrainCoordinator.reset();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("p17_2_setup");
    }

    const app = createHttpApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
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
        userAgent: "vitest-p17-2",
      });
      return {
        "Content-Type": "application/json",
        Authorization: `Bearer ${s.tokens.accessToken}`,
      };
    };

    adminHeaders = mkHeaders("p17_2_admin", "admin");
    standardAHeaders = mkHeaders("p17_2_std_a", "standard");
    standardBHeaders = mkHeaders("p17_2_std_b", "standard");
    readOnlyHeaders = mkHeaders("p17_2_ro", "read_only");
    guestHeaders = mkHeaders("p17_2_guest", "guest");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("p17_2_teardown");
    }
    securityPolicyEngine.resetForTesting();
    checkpointManager.clearAll();
    multiAgentBrainCoordinator.reset();
  });

  // ── 1. Strict Invariants ──────────────────────────────────────────────────
  describe("1. Invariants (129 LIVE_TOOLS & LOCKDOWN_ALLOWLIST)", () => {
    it("preserves exact 129 unique LIVE_TOOLS function declarations", () => {
      const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
      const uniqueNames = new Set(decls.map((d: any) => d.name));
      expect(decls.length).toBe(129);
      expect(uniqueNames.size).toBe(129);
    });

    it("keeps LOCKDOWN_ALLOWLIST strictly unchanged", () => {
      expect(Array.from(LOCKDOWN_ALLOWLIST).sort()).toEqual([
        "getEmergencyStopStatus",
        "resetEmergencyStop",
        "triggerEmergencyStop",
      ]);
    });
  });

  // ── 2. AI Self-Approval Prevention ────────────────────────────────────────
  describe("2. AI Self-Approval Prevention", () => {
    it("hides pendingCheckpointId from model outputs and rejects bare UUID / model self-approval", async () => {
      const orchestrator = new ToolOrchestrator();
      const { session, responses } = makeMockSession();
      const clientEvents: any[] = [];
      const sendToClient = vi.fn((ev: any) => clientEvents.push(ev));

      await orchestrator.dispatch(
        { id: "c1", name: "planTask", args: { goal: "Update config file README.md" } },
        session,
        sendToClient,
        "dummy-key",
        localAdminCtx,
      );
      const createdOut = responses[0]?.response?.output;
      expect(createdOut?.planId).toBeTruthy();
      const planId = createdOut.planId as string;

      const createdPlan = await plannerCoordinator.getPlan(planId);
      expect(createdPlan).toBeTruthy();
      const modStep = createdPlan!.steps.find((s) => s.phase === "modify");
      expect(modStep).toBeDefined();
      const issuedCp = checkpointManager.issue(planId, modStep!, "high");
      createdPlan!.status = "waiting_for_approval";
      createdPlan!.pendingCheckpointId = issuedCp.id;
      await planStore.savePlan(createdPlan!);

      await orchestrator.dispatch(
        { id: "c2", name: "executeTaskPlan", args: { planId } },
        session,
        sendToClient,
        "dummy-key",
        localAdminCtx,
      );
      const execOut = responses[1]?.response?.output;
      expect(execOut?.status).toBe("waiting_for_approval");
      // Must NEVER expose pendingCheckpointId to model tool response
      expect(execOut.pendingCheckpointId).toBeUndefined();
      expect(execOut.checkpointPending).toBe(true);

      await orchestrator.dispatch(
        { id: "c2b", name: "getTaskPlanStatus", args: { planId } },
        session,
        sendToClient,
        "dummy-key",
        localAdminCtx,
      );
      expect(responses[2]?.response?.output?.pendingCheckpointId).toBeUndefined();
      expect(responses[2]?.response?.output?.checkpointPending).toBe(true);

      // UI channel receives out-of-band checkpoint event
      const uiCpEvent = clientEvents.find((e) => e?.event === "checkpoint_required");
      expect(uiCpEvent).toBeDefined();
      const leakedUuid = uiCpEvent.checkpointId as string;

      // AI self-approval attempt with leaked/bare UUID MUST fail closed
      await orchestrator.dispatch(
        {
          id: "c3",
          name: "confirmCheckpoint",
          args: { planId, checkpointId: leakedUuid, approved: true },
        },
        session,
        sendToClient,
        "dummy-key",
        localAdminCtx,
      );
      const selfApproveOut = responses[3]?.response?.output;
      expect(selfApproveOut?.approved).toBe(false);
      expect(selfApproveOut?.blocked).toBe(true);
      expect(String(selfApproveOut?.error || "")).toContain("AI_SELF_APPROVAL_BLOCKED");
    });

    it("rejects forged, cross-plan, cross-operator, and replayed sora_conf_ tokens on confirmCheckpoint", async () => {
      const orchestrator = new ToolOrchestrator();
      const { session, responses } = makeMockSession();
      const sendToClient = vi.fn();

      // Forged token on standalone confirmCheckpoint
      await orchestrator.dispatch(
        {
          id: "c_forge",
          name: "confirmCheckpoint",
          args: { checkpointId: "sora_conf_forged_deadbeef", approved: true },
        },
        session,
        sendToClient,
        "dummy-key",
        localAdminCtx,
      );
      expect(responses[0]?.response?.output?.approved).toBe(false);
      expect(responses[0]?.response?.output?.blocked).toBe(true);

      // Plan-bound confirmation check
      const plan = await plannerCoordinator.createPlan("Write note to notes.txt", {
        ownerId: localStdACtx.identityId,
        ownerRole: localStdACtx.role,
      });
      const modifyStep = plan.steps.find((s) => s.phase === "modify");
      expect(modifyStep).toBeDefined();
      {
        const cp = checkpointManager.issue(plan.id, modifyStep!, "high");
        plan.status = "waiting_for_approval";
        plan.pendingCheckpointId = cp.id;
        await planStore.savePlan(plan);

        // Cross-operator token must be rejected
        const wrongOperatorToken = securityPolicyEngine.generateConfirmationToken(
          "confirmCheckpoint",
          modifyStep!.toolArgs ?? {},
          localStdACtx.sessionId,
          {
            identityId: "different_operator",
            planId: plan.id,
            stepId: modifyStep!.id,
            checkpointId: cp.id,
          },
        );
        await orchestrator.dispatch(
          {
            id: "c_wrong_op",
            name: "confirmCheckpoint",
            args: { planId: plan.id, checkpointId: wrongOperatorToken, approved: true },
          },
          session,
          sendToClient,
          "dummy-key",
          localStdACtx,
        );
        expect(responses[1]?.response?.output?.approved).toBe(false);
        expect(responses[1]?.response?.output?.blocked).toBe(true);

        // Valid bound token works once, then replay is rejected
        const validToken = securityPolicyEngine.generateConfirmationToken(
          "confirmCheckpoint",
          modifyStep!.toolArgs ?? {},
          localStdACtx.sessionId,
          {
            identityId: localStdACtx.identityId,
            planId: plan.id,
            stepId: modifyStep!.id,
            checkpointId: cp.id,
          },
        );

        await orchestrator.dispatch(
          {
            id: "c_ok",
            name: "confirmCheckpoint",
            args: { planId: plan.id, checkpointId: validToken, approved: false },
          },
          session,
          sendToClient,
          "dummy-key",
          localStdACtx,
        );
        expect(responses[2]?.response?.output?.blocked).not.toBe(true);

        // Replay must fail closed
        await orchestrator.dispatch(
          {
            id: "c_replay",
            name: "confirmCheckpoint",
            args: { planId: plan.id, checkpointId: validToken, approved: true },
          },
          session,
          sendToClient,
          "dummy-key",
          localStdACtx,
        );
        expect(responses[3]?.response?.output?.approved).toBe(false);
        expect(responses[3]?.response?.output?.blocked).toBe(true);

        // Bound sora_conf_ with approved: true approves once and blocks replay
        const planApprove = await plannerCoordinator.createPlan("Update notes.txt for approval test", {
          ownerId: localStdACtx.identityId,
          ownerRole: localStdACtx.role,
        });
        const modApprove = planApprove.steps.find((s) => s.phase === "modify");
        expect(modApprove).toBeDefined();
        const cpApprove = checkpointManager.issue(planApprove.id, modApprove!, "high");
        planApprove.status = "waiting_for_approval";
        planApprove.pendingCheckpointId = cpApprove.id;
        await planStore.savePlan(planApprove);

        const approveTok = securityPolicyEngine.generateConfirmationToken(
          "confirmCheckpoint",
          modApprove!.toolArgs ?? {},
          localStdACtx.sessionId,
          {
            identityId: localStdACtx.identityId,
            planId: planApprove.id,
            stepId: modApprove!.id,
            checkpointId: cpApprove.id,
          },
        );
        vi.spyOn(plannerCoordinator, "executePlan").mockResolvedValueOnce({
          ...planApprove,
          status: "completed",
        });
        await orchestrator.dispatch(
          {
            id: "c_approve_ok",
            name: "confirmCheckpoint",
            args: { planId: planApprove.id, checkpointId: approveTok, approved: true },
          },
          session,
          sendToClient,
          "dummy-key",
          localStdACtx,
        );
        expect(responses[4]?.response?.output?.approved).toBe(true);
        expect(responses[4]?.response?.output?.blocked).not.toBe(true);

        await orchestrator.dispatch(
          {
            id: "c_approve_replay",
            name: "confirmCheckpoint",
            args: { planId: planApprove.id, checkpointId: approveTok, approved: true },
          },
          session,
          sendToClient,
          "dummy-key",
          localStdACtx,
        );
        expect(responses[5]?.response?.output?.approved).toBe(false);
        expect(responses[5]?.response?.output?.blocked).toBe(true);
      }
    });
  });

  // ── 3. Checkpoint Replay Protection & Deep Canonical hashArgs ─────────────
  describe("3. Checkpoint Replay Protection & Deep Canonical Hashing", () => {
    it("atomically consumes approved checkpoints once across CheckpointManager and SecurityPolicyEngine", async () => {
      const targetArgs = { path: "src/app.ts", nested: { z: 2, a: [1, { y: 9, x: 8 }] } };
      const cp = checkpointManager.issue(
        "plan_replay_1",
        {
          id: "step_modify_1",
          phase: "modify",
          description: "Modify app.ts",
          toolName: "modifyFile",
          toolArgs: targetArgs,
          argsHash: hashArgs(targetArgs),
          dependsOn: [],
          status: "pending",
          isDestructive: true,
          checkpointRequired: true,
          retryCount: 0,
          maxRetries: 0,
        },
        "high",
      );

      checkpointManager.approve(cp.id, "Looks good", "p17_2_admin");

      // First consumption succeeds
      const first = checkpointManager.consumeApprovedByCheckpointId(cp.id, "modifyFile", targetArgs, {
        planId: "plan_replay_1",
        stepId: "step_modify_1",
      });
      expect(first.consumed).toBe(true);

      // Replay attempt fails closed
      const replay = checkpointManager.consumeApprovedByCheckpointId(cp.id, "modifyFile", targetArgs, {
        planId: "plan_replay_1",
        stepId: "step_modify_1",
      });
      expect(replay.consumed).toBe(false);

      // SecurityPolicyEngine single-use enforcement in STRICT mode
      securityPolicyEngine.setMode("STRICT");
      const cp2 = checkpointManager.issue(
        "plan_replay_2",
        {
          id: "step_modify_2",
          phase: "modify",
          description: "Modify file",
          toolName: "modifyFile",
          toolArgs: targetArgs,
          argsHash: hashArgs(targetArgs),
          dependsOn: [],
          status: "pending",
          isDestructive: true,
          checkpointRequired: true,
          retryCount: 0,
          maxRetries: 0,
        },
        "high",
      );
      checkpointManager.approve(cp2.id, "Approved", "p17_2_admin");

      const eval1 = await securityPolicyEngine.evaluateRequest(
        "modifyFile",
        { path: "src/app.ts", nested: { a: [1, { x: 8, y: 9 }], z: 2 } }, // reordered nested keys
        localAdminCtx,
        cp2.id,
      );
      expect(eval1.decision).toBe("ALLOW");

      const evalReplay = await securityPolicyEngine.evaluateRequest(
        "modifyFile",
        targetArgs,
        localAdminCtx,
        cp2.id,
      );
      expect(evalReplay.decision).not.toBe("ALLOW");
    });

    it("hashes nested objects deterministically regardless of key order while detecting deep mutations", () => {
      const a = { cmd: "modify", meta: { z: true, a: [{ b: 2, a: 1 }, 3] } };
      const b = { meta: { a: [{ a: 1, b: 2 }, 3], z: true }, cmd: "modify" };
      const tamperedNested = { meta: { a: [{ a: 1, b: 999 }, 3], z: true }, cmd: "modify" };
      const reorderedArray = { meta: { a: [3, { a: 1, b: 2 }], z: true }, cmd: "modify" };

      expect(hashArgs(a)).toBe(hashArgs(b));
      expect(hashArgs(a)).not.toBe(hashArgs(tamperedNested));
      expect(hashArgs(a)).not.toBe(hashArgs(reorderedArray));
    });

    it("prevents preApproveAction args-blind substitution via exact argsHash binding", () => {
      const originalArgs = { path: "safe.ts", content: "console.log('ok')" };
      const tamperedArgs = { path: "evil.ts", content: "rm -rf /" };

      securityPolicyEngine.preApproveAction("modifyFile", hashArgs(originalArgs), "p17_2_sess_admin");

      expect(securityPolicyEngine.consumePreApproval("modifyFile", tamperedArgs, "p17_2_sess_admin")).toBe(false);
      expect(securityPolicyEngine.consumePreApproval("modifyFile", originalArgs, "p17_2_sess_admin")).toBe(true);
      // Consumed single-use pre-approval cannot be replayed
      expect(securityPolicyEngine.consumePreApproval("modifyFile", originalArgs, "p17_2_sess_admin")).toBe(false);
    });
  });

  // ── 4. Recovery Approval Security & Honest UNVERIFIED ─────────────────────
  describe("4. Recovery Approval Security & Honest Mock Removal", () => {
    it("enforces REQUIRES_CONFIRMATION in SelfCorrectionCoordinator and returns honest UNVERIFIED without executor", async () => {
      const handled = selfCorrectionCoordinator.handleFailure({
        taskId: "task_rec_1",
        actionId: "act_rec_1",
        toolName: "runShellCommand",
        operation: "npm run build",
        stderr: "SyntaxError: Unexpected token in app.ts",
        errorMessage: "TypeScript compile syntax error in build",
        exitCode: 1,
      });
      const failure = handled.failure;

      // Ensure REST route /api/recovery/execute blocks non-admin and returns honest UNVERIFIED when no executor runs
      const noTokenRes = await fetch(`${baseUrl}/api/recovery/execute`, {
        method: "POST",
        headers: standardAHeaders,
        body: JSON.stringify({ failureId: failure.id, strategyId: "RETRY_ONCE" }),
      });
      expect(noTokenRes.status).toBe(403); // Non-admin blocked

      const adminRes = await fetch(`${baseUrl}/api/recovery/execute`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ failureId: failure.id, strategyId: "RETRY_ONCE" }),
      });
      const adminBody: any = await adminRes.json();
      expect(adminRes.status).toBe(200);
      expect(adminBody.result?.status).toBe("UNVERIFIED");
      expect(String(adminBody.result?.error || "")).toContain("UNVERIFIED");

      // Direct REQUIRES_CONFIRMATION check on SelfCorrectionCoordinator using DIAGNOSE_AND_PATCH_SYNTAX (requiresApproval: true)
      const approvalCand = handled.candidates.find(
        (c) => c.requiresApproval || c.risk === "HIGH" || c.risk === "CRITICAL",
      );
      expect(approvalCand).toBeDefined();

      const blocked = await selfCorrectionCoordinator.executeRecovery({
        failureId: failure.id,
        strategyId: approvalCand!.strategyId,
        operatorId: "p17_2_admin",
        sessionId: "p17_2_sess_admin",
      });
      expect(blocked.status).toBe("BLOCKED");
      expect(String(blocked.error || "")).toContain("CONFIRMATION_REQUIRED");

      const recTok = securityPolicyEngine.generateConfirmationToken(
        "recovery_execute",
        { failureId: failure.id, strategyId: approvalCand!.strategyId },
        "p17_2_sess_admin",
        { identityId: "p17_2_admin" },
      );
      const honestUnverified = await selfCorrectionCoordinator.executeRecovery({
        failureId: failure.id,
        strategyId: approvalCand!.strategyId,
        confirmationToken: recTok,
        operatorId: "p17_2_admin",
        sessionId: "p17_2_sess_admin",
      });
      expect(honestUnverified.status).toBe("UNVERIFIED");
    });
  });

  // ── 5. Ownership, Isolation, RBAC & Multi-Agent Auth ──────────────────────
  describe("5. Ownership, Project Isolation, RBAC & Multi-Agent Security", () => {
    it("rejects spoofed userApprovalGranted on MultiAgentSecurityGate and enforces multiagent RBAC", async () => {
      const gateResult = multiAgentSecurityGate.evaluateAuthorization(
        {
          planId: "ma_plan_1",
          goal: "Modify auth handler",
          subtasks: [],
          requiredAgents: ["planner", "coder", "critic", "executor", "verifier"],
          revisionCount: 0,
          isCriticApproved: true,
          requiresUserApproval: true,
          riskLevel: "MEDIUM",
          explanation: "Update auth handler",
        },
        {
          id: "act_1",
          capability: "code.applyFix",
          toolName: "modifyFile",
          args: { filePath: "src/auth.ts" },
          summary: "Update auth.ts",
          riskLevel: "MEDIUM",
          targetDevice: "DESKTOP",
          isStateChanging: true,
        },
        true as any, // Legacy spoofed boolean
      );
      expect(gateResult.authorized).toBe(false);
      expect(gateResult.status).toBe("AWAITING_USER_APPROVAL");

      // HTTP /api/multiagent/orchestrate strips userApprovalGranted: true
      const orchRes = await fetch(`${baseUrl}/api/multiagent/orchestrate`, {
        method: "POST",
        headers: standardAHeaders,
        body: JSON.stringify({
          goal: "Build fail ho raha hai, reason find karke fix prepare karo",
          file: "src/auth.ts",
          userApprovalGranted: true,
        }),
      });
      expect(orchRes.status).toBe(200);
      const orchBody: any = await orchRes.json();
      expect(orchBody.result.status).toBe("BLOCKED");
      expect(orchBody.result.requiresUserApproval).toBe(true);

      // Guest blocked from /api/multiagent/traces
      const guestTracesRes = await fetch(`${baseUrl}/api/multiagent/traces`, {
        headers: guestHeaders,
      });
      expect(guestTracesRes.status).toBe(403);

      // Non-admin blocked from /api/multiagent/reset; admin allowed
      const stdResetRes = await fetch(`${baseUrl}/api/multiagent/reset`, {
        method: "POST",
        headers: standardAHeaders,
      });
      expect(stdResetRes.status).toBe(403);

      const adminResetRes = await fetch(`${baseUrl}/api/multiagent/reset`, {
        method: "POST",
        headers: adminHeaders,
      });
      expect(adminResetRes.status).toBe(200);
    });

    it("enforces ownerId/projectId isolation and guest/read_only RBAC on planner & mobile workflow", async () => {
      // Standard A creates a plan
      const createRes = await fetch(`${baseUrl}/api/planner/plan`, {
        method: "POST",
        headers: standardAHeaders,
        body: JSON.stringify({ goal: "Inspect workspace files" }),
      });
      expect(createRes.status).toBe(201);
      const created: any = await createRes.json();
      const planId = created.planId as string;

      // Standard B cannot read, execute, pause, or delete Standard A's plan
      const readB = await fetch(`${baseUrl}/api/planner/plans/${planId}`, {
        headers: standardBHeaders,
      });
      expect(readB.status).toBe(403);

      const execB = await fetch(`${baseUrl}/api/planner/plans/${planId}/execute`, {
        method: "POST",
        headers: standardBHeaders,
      });
      expect(execB.status).toBe(403);

      const delB = await fetch(`${baseUrl}/api/planner/plans/${planId}`, {
        method: "DELETE",
        headers: standardBHeaders,
      });
      expect(delB.status).toBe(403);

      // Standard B's listPlans must not leak Standard A's plan
      const listB = await fetch(`${baseUrl}/api/planner/plans`, { headers: standardBHeaders });
      expect(listB.status).toBe(200);
      const listBBody: any = await listB.json();
      expect(listBBody.plans.some((p: any) => p.id === planId)).toBe(false);

      // Guest & read_only blocked from mutating /api/planner/plan
      expect(
        (
          await fetch(`${baseUrl}/api/planner/plan`, {
            method: "POST",
            headers: guestHeaders,
            body: JSON.stringify({ goal: "Test" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${baseUrl}/api/planner/plan`, {
            method: "POST",
            headers: readOnlyHeaders,
            body: JSON.stringify({ goal: "Test" }),
          })
        ).status,
      ).toBe(403);

      // ToolOrchestrator blocks guest from planner tools
      const orchestrator = new ToolOrchestrator();
      const { session, responses } = makeMockSession();
      await orchestrator.dispatch(
        { id: "c_guest_plan", name: "planTask", args: { goal: "Inspect repository" } },
        session,
        vi.fn(),
        "dummy-key",
        localGuestCtx,
      );
      expect(responses[0]?.response?.output?.blocked).toBe(true);

      // MobileWorkflowManager enforces ownership & role
      const wfPlan = await mobileWorkflowManager.executeVoiceWorkflow(
        { query: "Search flights", autoExecute: false },
        localStdACtx,
      );
      expect(wfPlan.planId).toBeTruthy();

      const stdBStatus = await mobileWorkflowManager.getWorkflowStatus(wfPlan.planId, {
        identityId: "p17_2_std_b",
        role: "standard",
        ipAddress: "127.0.0.1",
        isLocal: true,
      });
      expect(stdBStatus.status).toBe("failed");
      expect(stdBStatus.errorCode).toBe("SECURITY_VIOLATION");

      const guestStatus = await mobileWorkflowManager.getWorkflowStatus(wfPlan.planId, {
        identityId: "p17_2_guest",
        role: "guest",
        ipAddress: "127.0.0.1",
        isLocal: true,
      });
      expect(guestStatus.status).toBe("failed");
      expect(guestStatus.errorCode).toBe("SECURITY_VIOLATION");

      // HTTP /api/remote/workflow/execute blocks read_only & guest (no fallback to "admin")
      const roWfRes = await fetch(`${baseUrl}/api/remote/workflow/execute`, {
        method: "POST",
        headers: readOnlyHeaders,
        body: JSON.stringify({ query: "Inspect system logs", autoExecute: false }),
      });
      expect(roWfRes.status).toBe(403);

      const guestWfRes = await fetch(`${baseUrl}/api/remote/workflow/execute`, {
        method: "POST",
        headers: guestHeaders,
        body: JSON.stringify({ query: "Inspect system logs", autoExecute: false }),
      });
      expect(guestWfRes.status).toBe(403);
    });
  });

  // ── 6. Multi-Tool Dispatch Serialization & Rate-Limit Alignment ───────────
  describe("6. Dispatch Serialization & Rate-Limit Alignment", () => {
    it("serializes stateful batches without smuggling confirmation tokens across sibling calls", async () => {
      const orchestrator = new ToolOrchestrator();
      const { session, responses } = makeMockSession();
      const order: string[] = [];

      const origDispatch = orchestrator.dispatch.bind(orchestrator);
      vi.spyOn(orchestrator, "dispatch").mockImplementation(async (fc, sess, send, key, ctx) => {
        order.push(`start:${fc.name}`);
        await new Promise((r) => setTimeout(r, fc.name === "confirmCheckpoint" ? 15 : 5));
        order.push(`end:${fc.name}`);
        expect((fc.args as any)?._injectedToken).toBeUndefined();
        return origDispatch(fc, sess, send, key, ctx);
      });

      await orchestrator.dispatchBatch(
        [
          {
            id: "b1",
            name: "confirmCheckpoint",
            args: { checkpointId: "sora_conf_forged_123", approved: true },
          },
          {
            id: "b2",
            name: "modifyFile",
            args: { path: "README.md", content: "hi" },
          },
        ],
        session,
        vi.fn(),
        "dummy-key",
        localAdminCtx,
      );

      // Strictly sequential: confirmCheckpoint ends before modifyFile starts
      expect(order).toEqual([
        "start:confirmCheckpoint",
        "end:confirmCheckpoint",
        "start:modifyFile",
        "end:modifyFile",
      ]);
      expect(responses.length).toBe(2);

      // Safe read-only batch executes cleanly through bounded parallel dispatch (<= 4 concurrency)
      vi.restoreAllMocks();
      const roSession = makeMockSession();
      let activeConcurrent = 0;
      let peakConcurrent = 0;
      const origRoDispatch = orchestrator.dispatch.bind(orchestrator);
      vi.spyOn(orchestrator, "dispatch").mockImplementation(async (fc, sess, send, key, ctx) => {
        activeConcurrent++;
        peakConcurrent = Math.max(peakConcurrent, activeConcurrent);
        await new Promise((r) => setTimeout(r, 10));
        try {
          return await origRoDispatch(fc, sess, send, key, ctx);
        } finally {
          activeConcurrent--;
        }
      });

      await orchestrator.dispatchBatch(
        [
          { id: "r1", name: "listRemoteDevices", args: {} },
          { id: "r2", name: "listRemoteDevices", args: {} },
          { id: "r3", name: "listRemoteDevices", args: {} },
          { id: "r4", name: "listRemoteDevices", args: {} },
          { id: "r5", name: "listRemoteDevices", args: {} },
        ],
        roSession.session,
        vi.fn(),
        "dummy-key",
        localAdminCtx,
      );
      expect(peakConcurrent).toBeGreaterThan(1);
      expect(peakConcurrent).toBeLessThanOrEqual(4);
      expect(roSession.responses.length).toBe(5);
    });

    it("classifies actual LIVE_TOOLS expensive operations under the 'expensive' tier", () => {
      const expectedExpensive = [
        "runShellCommand",
        "modifyFile",
        "deleteFile",
        "planTask",
        "executeTaskPlan",
        "researchWeb",
        "desktopBrowserOpen",
      ];
      for (const toolName of expectedExpensive) {
        expect(EXPENSIVE_TOOL_NAMES.has(toolName)).toBe(true);
        expect(llmToolRateLimiter.resolveTier(toolName)).toBe("expensive");
        const leaseRes = llmToolRateLimiter.acquire({
          actorKey: `actor_${toolName}`,
          operation: toolName,
          args: { sample: true },
          ipAddress: "127.0.0.1",
        });
        expect(leaseRes.allowed).toBe(true);
        expect(leaseRes.lease?.tier).toBe("expensive");
        llmToolRateLimiter.release(leaseRes.lease);
      }
    });
  });
});
