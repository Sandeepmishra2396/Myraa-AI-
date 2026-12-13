/**
 * MYRAA — Phase 17.6: Bounded Parallel DAG Scheduling & Execution Budgets Tests
 *
 * Includes real concurrent execution timing/overlap proof via actual async
 * StepExecutor dispatch (no mocked scheduler loops).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";

import { PlannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";
import { TaskOrchestrator } from "../../backend/planner/TaskOrchestrator.ts";
import { PlanStore } from "../../backend/planner/PlanStore.ts";
import { CheckpointManager, hashArgs } from "../../backend/planner/CheckpointManager.ts";
import { stepExecutor } from "../../backend/planner/StepExecutor.ts";
import { GoalParser } from "../../backend/planner/GoalParser.ts";
import { projectManager } from "../../backend/projects/ProjectManager.ts";
import { knowledgeManager } from "../../backend/knowledge/KnowledgeManager.ts";
import { projectStore } from "../../backend/projects/ProjectStore.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { registerSafeRoot } from "../../backend/security/PermissionManager.ts";
import type { TaskPlan, PlanStep, ExecutionBudget } from "../../backend/planner/PlannerTypes.ts";

function makeReadStep(
  id: string,
  toolName: "analyzeProject" | "searchProjectCode" | "getProjectGitStatus" | "researchWeb" | "readFile",
  deps: string[] = [],
  toolArgs: Record<string, unknown> = {},
  priority?: "low" | "normal" | "high" | "critical",
): PlanStep {
  return {
    id,
    phase: "inspect",
    status: "pending",
    description: `Read step ${id}`,
    toolName,
    toolArgs,
    argsHash: hashArgs(toolArgs),
    dependsOn: deps,
    isDestructive: false,
    checkpointRequired: false,
    retryCount: 0,
    maxRetries: 1,
    ...(priority ? { priority } : {}),
  };
}

function makePlanWithSteps(
  id: string,
  steps: PlanStep[],
  budget?: Partial<ExecutionBudget>,
  extra: Partial<TaskPlan> = {},
): TaskPlan {
  const goal = new GoalParser().parse("Inspect project modules");
  const now = new Date().toISOString();
  return {
    id,
    goal,
    status: "created",
    steps,
    executionLog: [],
    artifacts: [],
    createdAt: now,
    updatedAt: now,
    version: 1,
    ...(budget ? { budget: budget as ExecutionBudget } : {}),
    ...extra,
  };
}

describe("Phase 17.6 — Bounded Parallel DAG Scheduling & Execution Budgets", () => {
  let tmpDir: string;
  let originalDataEnv: string | undefined;
  let originalProjectsSnapshot: any;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-p176-"));
    registerSafeRoot(tmpDir);
    originalDataEnv = process.env.SORA_DATA_DIR;
    process.env.SORA_DATA_DIR = tmpDir;
    originalProjectsSnapshot = await projectStore.load();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_6_setup");
    }
    securityPolicyEngine.setMode("BALANCED");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_6_cleanup");
    }
    securityPolicyEngine.setMode("BALANCED");
    await projectStore.save(originalProjectsSnapshot);
    projectStore.clearCache();
    if (originalDataEnv === undefined) {
      delete process.env.SORA_DATA_DIR;
    } else {
      process.env.SORA_DATA_DIR = originalDataEnv;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── 1. Real Concurrent Read-Only Wave Execution + Concurrency Cap + Barriers ──
  it("1. Executes independent read-only steps truly concurrently up to maxParallelSteps while keeping barriers sequential", async () => {
    const store = new PlanStore();
    const coordinator = new PlannerCoordinator();

    // Real DAG: root -> [b1, b2, b3, b4] (all independent safe read-only) -> verify -> report
    const root = makeReadStep("s_root", "analyzeProject", []);
    const b1 = makeReadStep("s_b1", "searchProjectCode", ["s_root"], { query: "alpha" });
    const b2 = makeReadStep("s_b2", "getProjectGitStatus", ["s_root"], {});
    const b3 = makeReadStep("s_b3", "researchWeb", ["s_root"], { query: "beta" });
    const b4 = makeReadStep("s_b4", "searchProjectCode", ["s_root"], { query: "gamma" });
    const rep: PlanStep = {
      id: "s_report",
      phase: "report",
      status: "pending",
      description: "Final report barrier",
      toolName: "_report",
      toolArgs: {},
      argsHash: hashArgs({}),
      dependsOn: ["s_b1", "s_b2", "s_b3", "s_b4"],
      isDestructive: false,
      checkpointRequired: false,
      retryCount: 0,
      maxRetries: 0,
    };

    const plan = makePlanWithSteps("plan-concurrent-wave", [root, b1, b2, b3, b4, rep], {
      maxParallelSteps: 2,
      maxSteps: 10,
      maxToolCalls: 20,
      maxWallClockMs: 15_000,
      maxRetriesPerPlan: 2,
    });
    await store.savePlanAtomic(plan, 0);

    // Spy ONLY at underlying tool endpoints so StepExecutor.executeStep() & wave dispatch run genuinely concurrently
    let inFlight = 0;
    let peakInFlight = 0;
    const intervals: Record<string, { start: number; end: number }> = {};
    const track = async <T>(key: string, delayMs: number, val: T): Promise<T> => {
      const start = Date.now();
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, delayMs));
      inFlight--;
      intervals[key] = { start, end: Date.now() };
      return val;
    };

    vi.spyOn(projectManager, "analyzeProject").mockImplementation(() =>
      track("analyzeProject", 25, { summary: "ok", architectureMap: {} } as any),
    );
    vi.spyOn(projectManager, "searchCode").mockImplementation((q) =>
      track(`search:${q}`, 55, { matches: [], summary: "ok" } as any),
    );
    vi.spyOn(projectManager, "getGitStatus").mockImplementation(() =>
      track("git", 55, { branch: "main", clean: true } as any),
    );
    vi.spyOn(knowledgeManager, "researchWeb").mockImplementation(() =>
      track("research", 55, { summary: "ok", citations: [], results: ["r1"] } as any),
    );

    const completed = await coordinator.executePlan(plan.id);
    expect(completed.status).toBe("completed");
    expect(peakInFlight).toBe(2); // Strictly bounded by maxParallelSteps=2 while 4 branches were ready!
    expect(completed.budgetUsage?.maxObservedConcurrency).toBe(2);
    expect(completed.budgetUsage?.stepsCompleted).toBe(6);

    // Proof of actual concurrent overlap inside waves (max start < min end for wave pairs)
    const branchKeys = ["search:alpha", "git", "research", "search:gamma"];
    const overlaps = branchKeys.some((k1, idx) =>
      branchKeys.slice(idx + 1).some((k2) => {
        const a = intervals[k1];
        const b = intervals[k2];
        return a && b && Math.max(a.start, b.start) < Math.min(a.end, b.end);
      }),
    );
    expect(overlaps).toBe(true);
    // Downstream barrier ran strictly after every upstream branch finished
    const completedRep = completed.steps.find((s) => s.id === "s_report")!;
    expect(new Date(completedRep.startedAt || 0).getTime() >= Math.max(...branchKeys.map((k) => intervals[k].end)) - 5).toBe(true);
  });

  // ── 2. Strict Serialization of Modifying/Destructive Steps + Scheduling Priority ──
  it("2. Strictly serializes modifying, destructive, checkpoint, and stateful steps and prioritizes critical/high fan-out tasks", () => {
    const orchestrator = new TaskOrchestrator(new PlanStore());

    // Two destructive steps both dependency-ready must NEVER run together in one wave
    const modA: PlanStep = {
      id: "mod-a",
      phase: "modify",
      status: "pending",
      description: "Modify A",
      toolName: "modifyFile",
      toolArgs: { path: "a.ts" },
      argsHash: hashArgs({ path: "a.ts" }),
      dependsOn: [],
      isDestructive: true,
      checkpointRequired: true,
      retryCount: 0,
      maxRetries: 0,
    };
    const modB: PlanStep = {
      ...modA,
      id: "mod-b",
      description: "Modify B",
      toolArgs: { path: "b.ts" },
      argsHash: hashArgs({ path: "b.ts" }),
    };
    const engCheck: PlanStep = {
      id: "check-1",
      phase: "test",
      status: "pending",
      description: "Run engineering checks",
      toolName: "runEngineeringChecks",
      toolArgs: { checks: ["tsc"] },
      argsHash: hashArgs({ checks: ["tsc"] }),
      dependsOn: [],
      isDestructive: false,
      checkpointRequired: false,
      retryCount: 0,
      maxRetries: 0,
    };

    const destWave = orchestrator.getReadyStepWave(
      makePlanWithSteps("p-serial-mod", [modA, modB]),
      { maxParallelSteps: 4 },
    );
    expect(destWave.mode).toBe("serialized");
    expect(destWave.wave).toHaveLength(1);

    const checkWave = orchestrator.getReadyStepWave(
      makePlanWithSteps("p-serial-eng", [engCheck, makeReadStep("ro-1", "getProjectGitStatus")]),
      { maxParallelSteps: 4 },
    );
    // Safe read-only step schedules independently of serialized engineering check (or engCheck stays serialized)
    expect(checkWave.wave.every((s) => s.id !== "check-1" || checkWave.wave.length === 1)).toBe(true);

    // Priority + fan-out ranking inside maxParallelSteps=1 / 2
    const lowLeaf = makeReadStep("s_low", "readFile", [], { path: "low.ts" }, "low");
    const highBottleneck = makeReadStep("s_high", "analyzeProject", [], {}, "high");
    const critStep = makeReadStep("s_crit", "getProjectGitStatus", [], {}, "critical");
    const downstream = makeReadStep("s_down", "searchProjectCode", ["s_high"], { query: "x" }, "normal");

    const prioritized = orchestrator.getReadyStepWave(
      makePlanWithSteps("p-prio", [lowLeaf, highBottleneck, critStep, downstream]),
      { maxParallelSteps: 2 },
    );
    expect(prioritized.wave.map((s) => s.id)).toEqual(["s_crit", "s_high"]);
  });

  // ── 3. ExecutionBudget Enforcement Across maxSteps, maxToolCalls, maxRetriesPerPlan, maxWallClockMs, maxCostTokens & UNVERIFIED ──
  it("3. Enforces maxSteps (pre-dispatch & mid-plan), maxRetriesPerPlan, maxToolCalls, maxWallClockMs, and verified maxCostTokens vs UNVERIFIED telemetry", async () => {
    const store = new PlanStore();
    const coordinator = new PlannerCoordinator();

    // 3a. maxSteps=0 blocks BEFORE any step executes
    const zeroBudgetPlan = makePlanWithSteps(
      "plan-zero-steps",
      [makeReadStep("s1", "getProjectGitStatus")],
      { maxSteps: 0 },
    );
    await store.savePlanAtomic(zeroBudgetPlan, 0);
    const execSpy = vi.spyOn(stepExecutor, "executeStep");
    const zeroRes = await coordinator.executePlan(zeroBudgetPlan.id);
    expect(zeroRes.status).toBe("failed");
    expect(zeroRes.budgetUsage?.exhausted).toBe(true);
    expect(zeroRes.budgetUsage?.exhaustedReason).toContain("maxSteps");
    expect(execSpy).not.toHaveBeenCalled();
    execSpy.mockRestore();

    // 3b. maxSteps=2 executes 2 steps then halts before 3rd step, reporting UNVERIFIED when token telemetry is absent
    const step1 = makeReadStep("ms-1", "analyzeProject");
    const step2 = makeReadStep("ms-2", "getProjectGitStatus", ["ms-1"]);
    const step3 = makeReadStep("ms-3", "searchProjectCode", ["ms-2"], { query: "q" });
    const maxStepsPlan = makePlanWithSteps("plan-max-steps-2", [step1, step2, step3], {
      maxSteps: 2,
      maxCostTokens: 1000,
    });
    await store.savePlanAtomic(maxStepsPlan, 0);

    vi.spyOn(projectManager, "analyzeProject").mockResolvedValue({ summary: "ok", architectureMap: {} } as any);
    vi.spyOn(projectManager, "getGitStatus").mockResolvedValue({ branch: "main", clean: true } as any);

    const maxStepRes = await coordinator.executePlan(maxStepsPlan.id);
    expect(maxStepRes.status).toBe("failed");
    expect(maxStepRes.budgetUsage?.stepsStarted).toBe(2);
    expect(maxStepRes.budgetUsage?.exhaustedReason).toContain("maxSteps");
    // Missing cost telemetry is NEVER assumed 0
    expect(maxStepRes.budgetUsage?.costTelemetryStatus).toBe("UNVERIFIED");
    expect(maxStepRes.budgetUsage?.costTokens).toBeUndefined();

    // 3c. maxRetriesPerPlan + maxToolCalls cap retries inside concurrent/sequential steps
    const retryStep: PlanStep = {
      ...makeReadStep("retry-1", "getProjectGitStatus"),
      maxRetries: 3, // step wants 3 retries, plan budget only allows 1!
    };
    const retryPlan = makePlanWithSteps("plan-retry-cap", [retryStep], {
      maxRetriesPerPlan: 1,
      maxToolCalls: 2,
    });
    await store.savePlanAtomic(retryPlan, 0);

    let gitCalls = 0;
    vi.spyOn(projectManager, "getGitStatus").mockImplementation(async () => {
      gitCalls++;
      throw new Error("ETIMEDOUT: simulated transient failure");
    });
    const retryRes = await coordinator.executePlan(retryPlan.id);
    expect(retryRes.status).toBe("failed");
    expect(gitCalls).toBe(2); // 1 initial attempt + 1 retry (capped by maxRetriesPerPlan=1 & maxToolCalls=2)
    expect(retryRes.budgetUsage?.retriesUsed).toBeLessThanOrEqual(1);
    expect(retryRes.budgetUsage?.toolCalls).toBeLessThanOrEqual(2);

    // 3d. maxWallClockMs aborts parallel tasks mid-flight
    const slowA = makeReadStep("wc-a", "analyzeProject");
    const slowB = makeReadStep("wc-b", "getProjectGitStatus");
    const wcPlan = makePlanWithSteps("plan-wallclock", [slowA, slowB], {
      maxWallClockMs: 80,
      maxParallelSteps: 2,
    });
    await store.savePlanAtomic(wcPlan, 0);

    let sawAbortCount = 0;
    vi.spyOn(stepExecutor, "executeStep").mockImplementation(
      (step, _policy, opts) =>
        new Promise((resolve) => {
          const onAbort = () => {
            sawAbortCount++;
            resolve({
              output: null,
              elapsedMs: 80,
              error: "STEP_ABORTED: maxWallClockMs timeout",
              evaluation: { status: "critical_failure", score: 0, reason: "aborted", suggestedAction: "abort" },
              attemptsMade: 1,
              retriesMade: 0,
            });
          };
          if (opts?.signal?.aborted) return onAbort();
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
        }),
    );

    const wcRes = await coordinator.executePlan(wcPlan.id);
    expect(wcRes.status).toBe("failed");
    expect(wcRes.budgetUsage?.exhausted).toBe(true);
    expect(wcRes.budgetUsage?.exhaustedReason).toContain("maxWallClockMs");
    expect(sawAbortCount).toBe(2);

    // 3e. Verified token telemetry triggers maxCostTokens failure when ceiling is exceeded
    const tok1 = makeReadStep("tok-1", "analyzeProject");
    const tok2 = makeReadStep("tok-2", "getProjectGitStatus", ["tok-1"]);
    const costPlan = makePlanWithSteps("plan-cost-tokens", [tok1, tok2], {
      maxCostTokens: 500,
    });
    await store.savePlanAtomic(costPlan, 0);
    vi.spyOn(stepExecutor, "executeStep").mockResolvedValue({
      output: { ok: true, tokenUsage: { totalTokens: 600 } },
      elapsedMs: 10,
      evaluation: { status: "success", score: 1, reason: "ok", suggestedAction: "proceed" },
      attemptsMade: 1,
      retriesMade: 0,
      tokenUsage: 600,
    });

    const costRes = await coordinator.executePlan(costPlan.id);
    expect(costRes.status).toBe("failed");
    expect(costRes.budgetUsage?.costTelemetryStatus).toBe("VERIFIED");
    expect(costRes.budgetUsage?.costTokens).toBe(600);
    expect(costRes.budgetUsage?.exhaustedReason).toContain("maxCostTokens");
    expect(costRes.steps[1].status).toBe("pending"); // tok2 never dispatched
  });

  // ── 4. Partial Wave Failure + Cancellation / Emergency Stop During Parallel Wave ──
  it("4. Reconciles partial wave failure cleanly, blocks downstream steps, and prevents cancelled parallel waves from overwriting state", async () => {
    const store = new PlanStore();
    const coordinator = new PlannerCoordinator();

    // 4a. Partial wave failure: b1 succeeds, b2 fails, downstream stays pending
    const b1 = makeReadStep("pw-1", "analyzeProject");
    const b2 = makeReadStep("pw-2", "getProjectGitStatus");
    const down = makeReadStep("pw-down", "searchProjectCode", ["pw-1", "pw-2"], { query: "x" });
    const partialPlan = makePlanWithSteps("plan-partial-wave", [b1, b2, down], { maxParallelSteps: 2 });
    await store.savePlanAtomic(partialPlan, 0);

    vi.spyOn(stepExecutor, "executeStep").mockImplementation(async (step) => {
      if (step.id === "pw-1") {
        return {
          output: { summary: "ok" },
          elapsedMs: 10,
          evaluation: { status: "success", score: 1, reason: "ok", suggestedAction: "proceed" },
          attemptsMade: 1,
          retriesMade: 0,
        };
      }
      return {
        output: null,
        elapsedMs: 10,
        error: "Access denied: simulated failure",
        evaluation: { status: "critical_failure", score: 0, reason: "Access denied", suggestedAction: "abort" },
        attemptsMade: 1,
        retriesMade: 0,
      };
    });

    const partialRes = await coordinator.executePlan(partialPlan.id);
    expect(partialRes.status).toBe("failed");
    expect(partialRes.steps.find((s) => s.id === "pw-1")?.status).toBe("completed");
    expect(partialRes.steps.find((s) => s.id === "pw-2")?.status).toBe("failed");
    expect(partialRes.steps.find((s) => s.id === "pw-down")?.status).toBe("pending");

    // 4b. Cancellation mid parallel wave aborts all wave tasks & preserves cancelled state
    const c1 = makeReadStep("cw-1", "analyzeProject");
    const c2 = makeReadStep("cw-2", "getProjectGitStatus");
    const c3 = makeReadStep("cw-3", "searchProjectCode", ["cw-1", "cw-2"], { query: "y" });
    const cancelPlan = makePlanWithSteps("plan-cancel-wave", [c1, c2, c3], { maxParallelSteps: 2 });
    await store.savePlanAtomic(cancelPlan, 0);

    let waveStartedResolve!: () => void;
    const waveStartedPromise = new Promise<void>((r) => {
      waveStartedResolve = r;
    });
    let releaseLate!: () => void;
    const lateGate = new Promise<void>((r) => {
      releaseLate = r;
    });

    let started = 0;
    let abortedSignals = 0;
    vi.spyOn(stepExecutor, "executeStep").mockImplementation((step, _p, opts) => {
      started++;
      if (started === 2) waveStartedResolve();
      opts?.signal?.addEventListener("abort", () => {
        abortedSignals++;
      });
      return lateGate.then(() => ({
        output: { summary: "late completion should not overwrite cancelled" },
        elapsedMs: 50,
        evaluation: { status: "success", score: 1, reason: "late", suggestedAction: "proceed" },
        attemptsMade: 1,
        retriesMade: 0,
      }));
    });

    const runPromise = coordinator.executePlan(cancelPlan.id);
    await waveStartedPromise;
    await coordinator.cancelPlan(cancelPlan.id, "Mid-wave cancel");
    releaseLate();
    const afterCancel = await runPromise;
    expect(abortedSignals).toBe(2);
    expect(afterCancel.status).toBe("cancelled");
    const persistedCancel = await store.getPlan(cancelPlan.id);
    expect(persistedCancel?.status).toBe("cancelled");
    expect(persistedCancel?.steps.every((s) => s.status !== "in_progress")).toBe(true);

    // 4c. Emergency Stop pauses multi-step parallel wave safely without stuck in_progress steps
    const e1 = makeReadStep("es-1", "analyzeProject");
    const e2 = makeReadStep("es-2", "getProjectGitStatus");
    const esPlan = makePlanWithSteps("plan-es-wave", [e1, e2], { maxParallelSteps: 2 });
    await store.savePlanAtomic(esPlan, 0);

    let esReadyResolve!: () => void;
    const esReady = new Promise<void>((r) => {
      esReadyResolve = r;
    });
    let esRelease!: () => void;
    const esLate = new Promise<void>((r) => {
      esRelease = r;
    });
    let esStarted = 0;
    vi.spyOn(stepExecutor, "executeStep").mockImplementation((_step, _p, opts) => {
      esStarted++;
      if (esStarted === 2) esReadyResolve();
      return new Promise((resolve) => {
        opts?.signal?.addEventListener("abort", () => {
          esLate.then(() =>
            resolve({
              output: null,
              elapsedMs: 20,
              error: "STEP_ABORTED",
              evaluation: { status: "critical_failure", score: 0, reason: "aborted", suggestedAction: "abort" },
            }),
          );
        });
      });
    });

    const esRun = coordinator.executePlan(esPlan.id);
    await esReady;
    await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "wave_stop_test" });
    esRelease();
    const afterEs = await esRun;
    expect(["paused", "cancelled"]).toContain(afterEs.status);
    expect(afterEs.steps.every((s) => s.status !== "in_progress")).toBe(true);
  });

  // ── 5. Restart Recovery Budget Enforcement, Owner/Project Isolation & 129 LIVE_TOOLS ──
  it("5. Enforces exhausted budget on recoverPlan, enforces HTTP budget & isolation, and preserves 129 LIVE_TOOLS", async () => {
    const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
    expect(decls).toHaveLength(129);
    expect(new Set(decls.map((d: any) => d.name)).size).toBe(129);

    const store = new PlanStore();
    const orchestrator = new TaskOrchestrator(store);
    const coordinator = new PlannerCoordinator(orchestrator);

    // Recovered plan whose persisted toolCalls already hit maxToolCalls fails closed after recovery
    const s1 = makeReadStep("rec-1", "analyzeProject");
    s1.status = "completed";
    const s2 = makeReadStep("rec-2", "getProjectGitStatus", ["rec-1"]);
    const exhaustedPlan = makePlanWithSteps(
      "plan-rec-budget-exhausted",
      [s1, s2],
      { maxSteps: 5, maxToolCalls: 1, maxWallClockMs: 10_000, maxRetriesPerPlan: 1, maxParallelSteps: 2 },
      {
        status: "running",
        budgetUsage: {
          stepsStarted: 1,
          stepsCompleted: 1,
          stepsFailed: 0,
          toolCalls: 1,
          retriesUsed: 0,
          elapsedWallClockMs: 50,
          maxObservedConcurrency: 1,
          costTelemetryStatus: "UNVERIFIED",
          exhausted: false,
        },
      },
    );
    await store.savePlanAtomic(exhaustedPlan, 0);

    const rec = await orchestrator.recoverPlan(exhaustedPlan.id, { callerIdentity: "admin-op" });
    expect(rec.recovered).toBe(true);
    expect(rec.plan?.status).toBe("failed");
    expect(rec.plan?.budgetUsage?.exhausted).toBe(true);
    expect(rec.plan?.budgetUsage?.exhaustedReason).toContain("maxToolCalls");

    // HTTP isolation & server-clamped budget
    const projDir = path.join(tmpDir, "proj-176");
    fs.mkdirSync(projDir, { recursive: true });
    await projectStore.save({
      activeProjectId: "proj-176",
      projects: [
        {
          id: "proj-176",
          name: "P176",
          rootPath: projDir,
          type: "node_typescript",
          primaryLanguage: "TypeScript",
          frameworks: ["Express"],
          summary: "Test",
          tasks: [],
        },
      ],
    });

    const ownerSess = identityAuthManager.createSession({
      deviceId: "dev_owner_176",
      identityId: "owner_176",
      role: "standard",
      ipAddress: "127.0.0.1",
    });
    const otherSess = identityAuthManager.createSession({
      deviceId: "dev_other_176",
      identityId: "other_176",
      role: "standard",
      ipAddress: "127.0.0.1",
    });

    const app = createHttpApp();
    let server!: http.Server;
    let baseUrl = "";
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    try {
      const createRes = await fetch(`${baseUrl}/api/planner/plan`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ownerSess.tokens.accessToken}`,
        },
        body: JSON.stringify({
          goal: "Search code for TaskOrchestrator",
          projectId: "proj-176",
          budget: { maxParallelSteps: 999, maxSteps: 5 }, // Server clamps maxParallelSteps <= 5!
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as any;
      expect(created.budget.maxParallelSteps).toBeLessThanOrEqual(5);
      expect(created.budget.maxSteps).toBe(5);

      // Cross-owner cannot execute owner_176's plan
      const crossExec = await fetch(`${baseUrl}/api/planner/plans/${created.planId}/execute`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${otherSess.tokens.accessToken}`,
        },
        body: JSON.stringify({}),
      });
      expect(crossExec.status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
