import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import os from "os";
import path from "path";
import fs from "fs";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { PlanStore, planStore } from "../../backend/planner/PlanStore.ts";
import { PlannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";
import { TaskOrchestrator, taskOrchestrator } from "../../backend/planner/TaskOrchestrator.ts";
import { StepExecutor, stepExecutor } from "../../backend/planner/StepExecutor.ts";
import { RecoveryEngine } from "../../backend/planner/RecoveryEngine.ts";
import { DEFAULT_RETRY_POLICY } from "../../backend/planner/PlannerTypes.ts";
import { DESKTOP_AGENT_TIMEOUT, callDesktopAgent } from "../../backend/tasks/TaskManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { projectStore } from "../../backend/projects/ProjectStore.ts";
import { selfCorrectionCoordinator } from "../../backend/recovery/SelfCorrectionCoordinator.ts";
import { multiAgentBrainCoordinator } from "../../backend/multiagent/MultiAgentBrainCoordinator.ts";
import { plannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";

describe("Phase 17.3 — Execution Loop Unification & Cancellation Integrity", () => {
  const createdPlanIds: string[] = [];
  let server: http.Server | null = null;
  let baseUrl = "";

  beforeEach(async () => {
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    selfCorrectionCoordinator.reset();
    multiAgentBrainCoordinator.reset();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_3_setup");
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
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_3_teardown");
    }
    securityPolicyEngine.resetForTesting();
    selfCorrectionCoordinator.reset();
    multiAgentBrainCoordinator.reset();
  });

  // ── 1. Canonical Execution Control & Lock Integrity ──────────────────────
  describe("1. Canonical Execution Control & Concurrency Locks", () => {
    it("unifies execution locks between PlannerCoordinator and TaskOrchestrator and prevents duplicate execution", async () => {
      const orchestrator = new TaskOrchestrator(planStore);
      const coordinator = new PlannerCoordinator(orchestrator);

      const plan = await coordinator.createPlan("Research canonical locking behavior");
      createdPlanIds.push(plan.id);

      let releaseStep!: () => void;
      const stepGate = new Promise<void>((resolve) => {
        releaseStep = resolve;
      });
      let observedSignal: AbortSignal | undefined;

      vi.spyOn(stepExecutor, "executeStep").mockImplementation(async (_step, _policy, opts) => {
        observedSignal = opts?.signal;
        await stepGate;
        return {
          output: { summary: "ok" },
          elapsedMs: 5,
          evaluation: { status: "success", score: 1, reason: "ok", suggestedAction: "proceed" },
        };
      });

      const firstRun = coordinator.executePlan(plan.id);

      // Wait briefly until firstRun enters step execution
      await vi.waitFor(() => {
        expect(coordinator.isPlanLocked(plan.id)).toBe(true);
        expect(orchestrator.isPlanLocked(plan.id)).toBe(true);
        expect(orchestrator.getExecutionAbortSignal(plan.id)).toBeDefined();
      });

      // Concurrent duplicate execution must fail immediately
      await expect(coordinator.executePlan(plan.id)).rejects.toThrow(
        /already executing \(concurrency lock active\)/i,
      );

      // An unrelated stale controller must NOT clear the active lock
      const fakeStaleController = new AbortController();
      orchestrator.releaseExecutionLock(plan.id, fakeStaleController);
      expect(orchestrator.isPlanLocked(plan.id)).toBe(true);

      releaseStep();
      const completed = await firstRun;
      expect(completed.status).toBe("completed");
      expect(observedSignal).toBeDefined();
      expect(coordinator.isPlanLocked(plan.id)).toBe(false);
      expect(orchestrator.isPlanLocked(plan.id)).toBe(false);
    });
  });

  // ── 2. Atomic Persistence & Stale-Overwrite Protection ──────────────────
  describe("2. Atomic Plan Persistence & Stale Overwrite Protection", () => {
    it("serializes concurrent writes across distinct plans without lost updates", async () => {
      const planA = await plannerCoordinator.createPlan("Research concurrent write alpha");
      const planB = await plannerCoordinator.createPlan("Research concurrent write beta");
      createdPlanIds.push(planA.id, planB.id);

      await Promise.all([
        planStore.savePlanAtomic({ ...planA, preferredLanguage: "en" }, planA.version),
        planStore.savePlanAtomic({ ...planB, preferredLanguage: "hi" }, planB.version),
      ]);

      const reloadedA = await planStore.getPlan(planA.id);
      const reloadedB = await planStore.getPlan(planB.id);
      expect(reloadedA?.preferredLanguage).toBe("en");
      expect(reloadedB?.preferredLanguage).toBe("hi");
      expect(reloadedA?.version).toBe((planA.version ?? 0) + 1);
      expect(reloadedB?.version).toBe((planB.version ?? 0) + 1);
    });

    it("prevents late in-flight step completion from overwriting cancelled or paused plan state", async () => {
      const plan = await plannerCoordinator.createPlan("Research cancellation overwrite resistance");
      createdPlanIds.push(plan.id);

      let stepStartedResolve!: () => void;
      const stepStarted = new Promise<void>((r) => {
        stepStartedResolve = r;
      });
      let finishLateStepResolve!: () => void;
      const finishLateStep = new Promise<void>((r) => {
        finishLateStepResolve = r;
      });
      let receivedAbortSignal: AbortSignal | undefined;

      vi.spyOn(stepExecutor, "executeStep").mockImplementationOnce(async (_step, _policy, opts) => {
        receivedAbortSignal = opts?.signal;
        stepStartedResolve();
        // Simulate an external slow executor resolving slightly AFTER cancel was persisted
        await finishLateStep;
        return {
          output: { result: "late completion should not overwrite cancelled" },
          elapsedMs: 10,
          evaluation: { status: "success", score: 1, reason: "late", suggestedAction: "proceed" },
        };
      });

      const runPromise = plannerCoordinator.executePlan(plan.id);
      await stepStarted;

      const cancelled = await plannerCoordinator.cancelPlan(plan.id, "Cancelled mid-step");
      expect(cancelled?.status).toBe("cancelled");
      expect(receivedAbortSignal?.aborted).toBe(true);

      finishLateStepResolve();
      const runResult = await runPromise;
      expect(runResult.status).toBe("cancelled");

      const onDisk = await planStore.getPlan(plan.id);
      expect(onDisk?.status).toBe("cancelled");
      expect(plannerCoordinator.isPlanLocked(plan.id)).toBe(false);
    });
  });

  // ── 3. AbortSignal Propagation, Timeout Alignment & Pause/Resume ────────
  describe("3. AbortSignal Propagation, Timeout Alignment & Lifecycle", () => {
    it("aligns Node DESKTOP_AGENT_TIMEOUT with Planner DEFAULT_RETRY_POLICY and cleans up on timeout", async () => {
      expect(DESKTOP_AGENT_TIMEOUT).toBe(DEFAULT_RETRY_POLICY.timeoutMs);
      expect(DESKTOP_AGENT_TIMEOUT).toBeGreaterThanOrEqual(25_000);

      const executor = new StepExecutor();
      const abortController = new AbortController();
      const recovery = new RecoveryEngine();

      // Abortable sleep interrupts cleanly when AbortSignal triggers
      const sleepPromise = recovery.sleep(5_000, 5_000, abortController.signal);
      abortController.abort();
      await expect(sleepPromise).rejects.toThrow(/STEP_ABORTED/i);

      // Already-aborted signal short-circuits StepExecutor without touching desktop agent
      const step = {
        id: "step_aborted",
        phase: "inspect" as const,
        status: "pending" as const,
        description: "Inspect repository",
        toolName: "analyzeProject",
        toolArgs: {},
        argsHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        dependsOn: [],
        isDestructive: false,
        checkpointRequired: false,
        retryCount: 0,
        maxRetries: 1,
      };
      const abortedRes = await executor.executeStep(step, DEFAULT_RETRY_POLICY, {
        signal: abortController.signal,
      });
      expect(abortedRes.evaluation.status).toBe("critical_failure");
      expect(abortedRes.error).toContain("STEP_ABORTED");

      // Timeout aborts internal signal cleanly with zero hung timer & no desktop spawn
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
        (input, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith("/health")) {
            return Promise.resolve(new Response(JSON.stringify({ status: "ok" }), { status: 200 }));
          }
          if (url.endsWith("/cancel")) {
            return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
          }
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              (err as any).name = "AbortError";
              reject(err);
            });
          });
        },
      );
      const desktopRes = await callDesktopAgent(
        "analyzeProject",
        {},
        { timeoutMs: 30, signal: new AbortController().signal },
      );
      expect(desktopRes.ok).toBe(false);
      fetchSpy.mockRestore();
    });

    it("aborts in-flight execution deterministically on pausePlan and resumes cleanly", async () => {
      const plan = await plannerCoordinator.createPlan("Research pause resume determinism");
      createdPlanIds.push(plan.id);

      let firstCall = true;
      let startedPauseTarget!: () => void;
      const readyToPause = new Promise<void>((r) => {
        startedPauseTarget = r;
      });
      let stepSignal: AbortSignal | undefined;

      vi.spyOn(stepExecutor, "executeStep").mockImplementation(async (_step, _policy, opts) => {
        if (firstCall) {
          firstCall = false;
          stepSignal = opts?.signal;
          startedPauseTarget();
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) return resolve();
            opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return {
            output: null,
            elapsedMs: 1,
            error: "STEP_ABORTED",
            evaluation: { status: "critical_failure", score: 0, reason: "paused", suggestedAction: "abort" },
          };
        }
        return {
          output: { summary: "ok" },
          elapsedMs: 1,
          evaluation: { status: "success", score: 1, reason: "ok", suggestedAction: "proceed" },
        };
      });

      const run1 = plannerCoordinator.executePlan(plan.id);
      await readyToPause;

      const paused = await plannerCoordinator.pausePlan(plan.id);
      expect(paused.status).toBe("paused");
      expect(stepSignal?.aborted).toBe(true);

      const postRun1 = await run1;
      expect(postRun1.status).toBe("paused");

      // Resume completes remaining steps
      const resumed = await plannerCoordinator.resumePlan(plan.id);
      expect(resumed.status).toBe("completed");
    });

    it("aborts active plans on Emergency Stop and preserves restart-safe waiting/unknown states", async () => {
      const plan = await plannerCoordinator.createPlan("Research emergency stop abort");
      createdPlanIds.push(plan.id);

      let startedEsTarget!: () => void;
      const readyForEs = new Promise<void>((r) => {
        startedEsTarget = r;
      });
      let esSignal: AbortSignal | undefined;

      vi.spyOn(stepExecutor, "executeStep").mockImplementation(async (_step, _policy, opts) => {
        esSignal = opts?.signal;
        startedEsTarget();
        await new Promise<void>((resolve) => {
          if (opts?.signal?.aborted) return resolve();
          opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          output: null,
          elapsedMs: 1,
          error: "EMERGENCY_STOP",
          evaluation: { status: "critical_failure", score: 0, reason: "es", suggestedAction: "abort" },
        };
      });

      const runPromise = plannerCoordinator.executePlan(plan.id);
      await readyForEs;

      await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "Phase 17.3 ES test" });
      const postEs = await runPromise;
      expect(esSignal?.aborted).toBe(true);
      expect(postEs.status).toBe("paused");
      expect(taskOrchestrator.isPlanLocked(plan.id)).toBe(false);

      await emergencyStopCoordinator.reset("phase17_3_es_reset");

      // outcome_unknown plan must NOT auto-resume on executePlan
      await planStore.updatePlan(plan.id, { status: "outcome_unknown" });
      const guarded = await plannerCoordinator.executePlan(plan.id);
      expect(guarded.status).toBe("outcome_unknown");
    });
  });

  // ── 4. Scoped Per-Execution Cancellation (No Global Poison) ─────────────
  describe("4. Scoped Cancellation Without Global Coordinator Poisoning", () => {
    it("prevents 'stop' substring in failure diagnostics from globally disabling SelfCorrectionCoordinator", async () => {
      const handledStopErr = selfCorrectionCoordinator.handleFailure({
        taskId: "t_stop",
        actionId: "a_stop",
        toolName: "runShellCommand",
        operation: "restart background daemon",
        errorMessage: "Cannot stop background daemon process cleanly",
        exitCode: 1,
      });
      expect(selfCorrectionCoordinator.getStatus().isCancelled).toBe(false);

      // Cancelling failure A by ID leaves failure B unaffected
      const handledB = selfCorrectionCoordinator.handleFailure({
        taskId: "t_other",
        actionId: "a_other",
        toolName: "runShellCommand",
        operation: "compile module",
        errorMessage: "ETIMEDOUT",
        exitCode: 1,
      });

      selfCorrectionCoordinator.cancel("Abort only failure A", handledStopErr.failure.id);
      const resA = await selfCorrectionCoordinator.executeRecovery({
        failureId: handledStopErr.failure.id,
        strategyId: "RETRY_ONCE",
        executor: async () => ({ exitCode: 0, executed: true }),
      });
      expect(resA.status).toBe("CANCELLED");

      const resB = await selfCorrectionCoordinator.executeRecovery({
        failureId: handledB.failure.id,
        strategyId: "RETRY_ONCE",
        executor: async () => ({ exitCode: 0, stdout: "ok", executed: true }),
        expectedStateCheck: () => true,
      });
      expect(resB.status).toBe("SUCCESS");
    });

    it("scopes MultiAgentBrainCoordinator cancellation per orchestrationId", async () => {
      multiAgentBrainCoordinator.cancel("Cancel only orch_target", "orch_target");

      const resCancelled = await multiAgentBrainCoordinator.orchestrate({
        orchestrationId: "orch_target",
        goal: "Weather batao",
      });
      expect(resCancelled.status).toBe("CANCELLED");

      const resOther = await multiAgentBrainCoordinator.orchestrate({
        orchestrationId: "orch_unaffected",
        goal: "Weather batao",
      });
      expect(resOther.status).toBe("COMPLETED");
    });
  });

  // ── 5. HTTP /api/planner/plans/:id/cancel Isolation & 129 Invariant ─────
  describe("5. HTTP Planner Cancel Route Isolation & 129 LIVE_TOOLS Invariant", () => {
    it("enforces owner isolation on POST /api/planner/plans/:id/cancel and preserves 129 LIVE_TOOLS", async () => {
      const app = createHttpApp();
      await new Promise<void>((resolve) => {
        server = app.listen(0, "127.0.0.1", () => {
          const addr = server!.address() as any;
          baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });

      const mkHeaders = (id: string, role: "standard" | "read_only") => {
        const s = identityAuthManager.createSession({
          deviceId: `dev_${id}`,
          identityId: id,
          role,
          ipAddress: "127.0.0.1",
          userAgent: "vitest-p17-3",
        });
        return {
          "Content-Type": "application/json",
          Authorization: `Bearer ${s.tokens.accessToken}`,
        };
      };

      const ownerHeaders = mkHeaders("p17_3_owner", "standard");
      const otherHeaders = mkHeaders("p17_3_other", "standard");
      const roHeaders = mkHeaders("p17_3_ro", "read_only");

      const createRes = await fetch(`${baseUrl}/api/planner/plan`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ goal: "Inspect workspace docs" }),
      });
      expect(createRes.status).toBe(201);
      const { planId } = (await createRes.json()) as any;
      createdPlanIds.push(planId);

      // Cross-owner & read_only must be denied
      expect(
        (await fetch(`${baseUrl}/api/planner/plans/${planId}/cancel`, { method: "POST", headers: otherHeaders })).status,
      ).toBe(403);
      expect(
        (await fetch(`${baseUrl}/api/planner/plans/${planId}/cancel`, { method: "POST", headers: roHeaders })).status,
      ).toBe(403);

      // Owner cancels cleanly
      const cancelRes = await fetch(`${baseUrl}/api/planner/plans/${planId}/cancel`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ reason: "Operator aborted via API" }),
      });
      expect(cancelRes.status).toBe(200);
      const cancelBody = (await cancelRes.json()) as any;
      expect(cancelBody.status).toBe("cancelled");

      // Verify exact 129 unique LIVE_TOOLS invariant
      const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
      expect(decls.length).toBe(129);
      expect(new Set(decls.map((d: any) => d.name)).size).toBe(129);
    });
  });
});
