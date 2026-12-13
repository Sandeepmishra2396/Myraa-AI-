/**
 * MYRAA — Phase 17.5: Semantic Goal Decomposition & Real DAG Planning Regression Suite
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";

import { GoalParser } from "../../backend/planner/GoalParser.ts";
import { TaskPlanner } from "../../backend/planner/TaskPlanner.ts";
import { TaskOrchestrator } from "../../backend/planner/TaskOrchestrator.ts";
import { PlanStore } from "../../backend/planner/PlanStore.ts";
import { PlannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";
import { StepExecutor } from "../../backend/planner/StepExecutor.ts";
import { hashArgs } from "../../backend/planner/CheckpointManager.ts";
import { capabilityRegistry } from "../../backend/orchestrator/CapabilityRegistry.ts";
import { PlannerAgent } from "../../backend/multiagent/agents/PlannerAgent.ts";
import { CriticAgent } from "../../backend/multiagent/agents/CriticAgent.ts";
import { MultiAgentCriticLoop } from "../../backend/multiagent/MultiAgentCriticLoop.ts";
import { ResearcherAgent } from "../../backend/multiagent/agents/ResearcherAgent.ts";
import { CoderAgent } from "../../backend/multiagent/agents/CoderAgent.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { projectStore } from "../../backend/projects/ProjectStore.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { registerSafeRoot } from "../../backend/security/PermissionManager.ts";
import type { TaskPlan, PlanStep } from "../../backend/planner/PlannerTypes.ts";
import type { MultiAgentExecutionPlan } from "../../backend/multiagent/MultiAgentTypes.ts";

describe("Phase 17.5 — Semantic Goal Decomposition & Real DAG Planning", () => {
  let tmpDir: string;
  let originalDataEnv: string | undefined;
  let originalProjectsSnapshot: any;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-p175-"));
    registerSafeRoot(tmpDir);
    originalDataEnv = process.env.SORA_DATA_DIR;
    process.env.SORA_DATA_DIR = tmpDir;
    originalProjectsSnapshot = await projectStore.load();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_5_setup");
    }
    securityPolicyEngine.setMode("BALANCED");
  });

  afterEach(async () => {
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_5_cleanup");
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

  // ── 1. Intelligent Goal Understanding & Complexity Classification ───────────
  it("1. GoalParser extracts objectives, constraints, priority, expectedOutputs, successCriteria, and complexity", () => {
    const parser = new GoalParser();

    const complexGoal = parser.parse(
      "URGENT: Inspect auth.ts and session.ts, then fix token expiry bug without breaking existing API, keep tests green, and run vitest and build",
    );
    expect(complexGoal.priority).toBe("critical");
    expect(complexGoal.complexity).toBe("complex");
    expect(complexGoal.category).toBe("bugfix");
    expect(complexGoal.requiresModification).toBe(true);
    expect(complexGoal.objectives!.length).toBeGreaterThanOrEqual(2);
    expect(complexGoal.constraints).toContain("preserve_existing_behavior");
    expect(complexGoal.constraints).toContain("preserve_test_suite");
    expect(complexGoal.requestedRunners).toContain("vitest");
    expect(complexGoal.requestedRunners).toContain("build");
    expect(complexGoal.scope.targetFiles).toEqual(["auth.ts", "session.ts"]);
    expect(complexGoal.expectedOutputs!.length).toBeGreaterThan(0);
    expect(complexGoal.successCriteria!.length).toBeGreaterThan(0);
    expect(complexGoal.subtasks!.length).toBeGreaterThanOrEqual(4);

    // Read-only constraint overrides modifying trigger cleanly
    const readOnlyGoal = parser.parse("Analyze auth.ts and fix suggestions read-only without modifying files");
    expect(readOnlyGoal.constraints).toContain("read_only_no_modifications");
    expect(readOnlyGoal.requiresModification).toBe(false);

    // Simple read-only requests stay simple without bloated multi-step decomposition
    const readGoal = parser.parse("Read package.json");
    expect(readGoal.complexity).toBe("simple");
    expect(readGoal.requiresModification).toBe(false);
    expect(readGoal.subtasks!.length).toBe(1);
    expect(readGoal.subtasks![0].suggestedTools).toEqual(["readFile"]);
  });

  // ── 2. Simple vs Complex DAGs + Defect Fixes (no output.md / broken runPythonScript) ──
  it("2. TaskPlanner avoids bloat on simple requests, builds parallel/join DAG for complex goals, and removes hardcoded output.md / broken script placeholders", () => {
    const parser = new GoalParser();
    const planner = new TaskPlanner();

    // Simple single read
    const readPlan = planner.buildPlan(parser.parse("Read package.json"));
    expect(readPlan.steps).toHaveLength(1);
    expect(readPlan.steps[0].toolName).toBe("readFile");
    expect(readPlan.steps[0].toolArgs).toEqual({ path: "package.json" });

    // Simple check run via EngineeringRunner
    const checkPlan = planner.buildPlan(parser.parse("Run tsc and vitest"));
    expect(checkPlan.steps).toHaveLength(1);
    expect(checkPlan.steps[0].toolName).toBe("runEngineeringChecks");
    expect(checkPlan.steps[0].toolArgs.checks).toEqual(["tsc", "vitest"]);

    // Complex multi-file modifying goal
    const complexPlan = planner.buildPlan(
      parser.parse("Inspect auth.ts and session.ts, then fix expiry bug and run vitest and tsc"),
    );

    const serialized = JSON.stringify(complexPlan);
    expect(serialized).not.toContain("output.md");
    expect(serialized).not.toContain("build.py");
    expect(serialized).not.toContain("Test phase placeholder");

    const understandStep = complexPlan.steps.find((s) => s.phase === "understand")!;
    const inspectStep = complexPlan.steps.find((s) => s.toolName === "searchProjectCode")!;
    const gitStep = complexPlan.steps.find((s) => s.toolName === "getProjectGitStatus")!;
    const readSteps = complexPlan.steps.filter((s) => s.toolName === "readFile");
    const cpStep = complexPlan.steps.find((s) => s.toolName === "_checkpoint")!;
    const modifyStep = complexPlan.steps.find((s) => s.phase === "modify")!;
    const testStep = complexPlan.steps.find((s) => s.phase === "test")!;
    const verifyStep = complexPlan.steps.find((s) => s.phase === "verify")!;

    // Fan-out: inspect, git, readSteps all independently depend on understandStep (not chained 1D)
    expect(inspectStep.dependsOn).toEqual([understandStep.id]);
    expect(gitStep.dependsOn).toEqual([understandStep.id]);
    expect(readSteps.length).toBe(2);
    for (const rs of readSteps) {
      expect(rs.dependsOn).toEqual([understandStep.id]);
    }

    // Fan-in: checkpoint waits on all inspection branches
    expect(cpStep.dependsOn).toContain(inspectStep.id);
    expect(cpStep.dependsOn).toContain(gitStep.id);
    expect(cpStep.dependsOn).toContain(readSteps[0].id);
    expect(cpStep.dependsOn).toContain(readSteps[1].id);

    // Sequential gate & Phase 16.5 EngineeringRunner test schema
    expect(modifyStep.dependsOn).toEqual([cpStep.id]);
    expect(modifyStep.isDestructive).toBe(true);
    expect(testStep.toolName).toBe("runEngineeringChecks");
    expect(Array.isArray(testStep.toolArgs.checks)).toBe(true);
    expect(testStep.toolArgs.checks).toContain("vitest");
    expect(testStep.toolArgs.checks).toContain("tsc");
    expect(testStep.dependsOn).toEqual([modifyStep.id]);
    expect(verifyStep.dependsOn).toEqual([testStep.id]);

    // Every step carries structured metadata
    for (const step of complexPlan.steps) {
      expect(Array.isArray(step.inputs)).toBe(true);
      expect(Array.isArray(step.outputs)).toBe(true);
      if (step.toolName !== "_report" && step.toolName !== "_checkpoint") {
        expect(step.acceptanceCriteria && step.acceptanceCriteria.length).toBeGreaterThan(0);
      }
    }

    // Explicit Python script goal uses valid `path` schema
    const pyPlan = planner.buildPlan(parser.parse("Run scripts/migrate.py"));
    const pyStep = pyPlan.steps.find((s) => s.toolName === "runPythonScript")!;
    expect(pyStep).toBeDefined();
    expect(pyStep.toolArgs.path).toBe("scripts/migrate.py");
    expect(pyStep.toolArgs.script).toBeUndefined();
    expect(pyStep.toolArgs.scriptPath).toBeUndefined();
  });

  // ── 3. Workspace Grounding & Validation (ProjectScanner + CapabilityRegistry + Orchestrator) ──
  it("3. Grounds plans in workspace files/runners and rejects unknown tools, cycles, invalid checks, and fabricated paths", async () => {
    const ws = path.join(tmpDir, "workspace-project");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "package.json"),
      JSON.stringify({ name: "sample", devDependencies: { typescript: "^5.0.0", vitest: "^2.0.0" } }),
      "utf-8",
    );
    fs.writeFileSync(path.join(ws, "tsconfig.json"), JSON.stringify({ compilerOptions: { noEmit: true } }), "utf-8");
    fs.writeFileSync(path.join(ws, "src", "auth.ts"), "export const ok = true;\n", "utf-8");

    const parser = new GoalParser();
    const planner = new TaskPlanner();
    const orchestrator = new TaskOrchestrator(new PlanStore());

    // Grounded dynamic plan discovers src/auth.ts and workspace runners (tsc, vitest)
    const grounded = await planner.buildDynamicPlan(
      parser.parse("Fix authentication bug in auth.ts and run vitest"),
      { workspaceRoot: ws },
    );
    expect(grounded.planningMetadata?.groundedInWorkspace).toBe(true);
    expect(grounded.planningMetadata?.targetFilesVerified).toContain("src/auth.ts");
    expect(grounded.planningMetadata?.availableRunners).toContain("tsc");
    expect(grounded.planningMetadata?.availableRunners).toContain("vitest");

    // Strict grounding rejects missing files
    await expect(
      planner.buildDynamicPlan(parser.parse("Fix bug in nonexistent_ghost_file.ts"), {
        workspaceRoot: ws,
        strictWorkspaceGrounding: true,
      }),
    ).rejects.toThrow(/GROUNDING_FAILED/);

    // ValidatePlanGraph rejects unknown tool, forbidden control tool, invalid runner, broken python args, unsupported capability, and fabricated output.md
    const basePlan = planner.buildPlan(parser.parse("Read README.md"));

    const unknownToolPlan: TaskPlan = {
      ...basePlan,
      steps: [
        { ...basePlan.steps[0], toolName: "fabricatedMagicTool", argsHash: hashArgs({}) },
      ],
    };
    expect(orchestrator.validatePlanGraph(unknownToolPlan).valid).toBe(false);

    const selfApproveStepPlan: TaskPlan = {
      ...basePlan,
      steps: [
        { ...basePlan.steps[0], toolName: "confirmCheckpoint", argsHash: hashArgs({ approved: true }) },
      ],
    };
    expect(orchestrator.validatePlanGraph(selfApproveStepPlan).valid).toBe(false);

    const badRunnerPlan: TaskPlan = {
      ...basePlan,
      steps: [
        { ...basePlan.steps[0], toolName: "runEngineeringChecks", toolArgs: { checks: ["rm_rf"] }, argsHash: hashArgs({ checks: ["rm_rf"] }) },
      ],
    };
    expect(orchestrator.validatePlanGraph(badRunnerPlan).valid).toBe(false);

    const badPyPlan: TaskPlan = {
      ...basePlan,
      steps: [
        { ...basePlan.steps[0], toolName: "runPythonScript", toolArgs: { script: "echo bad" }, argsHash: hashArgs({ script: "echo bad" }) },
      ],
    };
    expect(orchestrator.validatePlanGraph(badPyPlan).valid).toBe(false);

    const badCapPlan: TaskPlan = {
      ...basePlan,
      steps: [
        { ...basePlan.steps[0], requiredCapabilities: ["telekinesis.hack"] },
      ],
    };
    expect(orchestrator.validatePlanGraph(badCapPlan).valid).toBe(false);

    const fabricatedOutputPlan: TaskPlan = {
      ...basePlan,
      steps: [
        { ...basePlan.steps[0], toolName: "modifyFile", toolArgs: { path: "output.md" }, isDestructive: true, checkpointRequired: true, maxRetries: 0 },
      ],
    };
    expect(orchestrator.validatePlanGraph(fabricatedOutputPlan).valid).toBe(false);

    // Cycle check fails closed
    const s1: PlanStep = { ...basePlan.steps[0], id: "a", dependsOn: ["b"] };
    const s2: PlanStep = { ...basePlan.steps[0], id: "b", dependsOn: ["a"] };
    expect(orchestrator.validatePlanGraph({ ...basePlan, steps: [s1, s2] }).valid).toBe(false);
  });

  // ── 4. Constrained LLM Planning + Critic Revision + Deterministic Fallback ──
  it("4. Supports constrained LLM planning with Critic revision feedback, rejects fabricated LLM paths, and falls back deterministically when LLM fails", async () => {
    const ws = path.join(tmpDir, "llm-workspace");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "service.ts"), "export const v = 1;\n", "utf-8");
    fs.writeFileSync(path.join(ws, "tsconfig.json"), "{}", "utf-8");

    const parser = new GoalParser();
    const planner = new TaskPlanner();
    const goal = parser.parse("Refactor src/service.ts and run tsc");

    // 4a. Cycle 0 LLM plan forgets _checkpoint & runEngineeringChecks -> Critic rejects cycle 0 -> Cycle 1 fixes it
    let calls = 0;
    const revisingLlmPlan = await planner.buildDynamicPlan(goal, {
      workspaceRoot: ws,
      maxRevisionCycles: 2,
      llmPlanner: async ({ revisionFeedback }) => {
        calls++;
        if (calls === 1) {
          return {
            steps: [
              {
                id: "s1",
                phase: "inspect",
                description: "Read service.ts",
                toolName: "readFile",
                toolArgs: { path: "src/service.ts" },
                dependsOn: [],
                acceptanceCriteria: ["service.ts read"],
              },
              {
                id: "s2",
                phase: "modify",
                description: "Modify without checkpoint or tests",
                toolName: "modifyFile",
                toolArgs: { path: "src/service.ts", files: ["src/service.ts"], workflowMode: "unified_diff_changeset" },
                dependsOn: ["s1"],
                acceptanceCriteria: ["modified"],
                isDestructive: true,
              },
            ],
          };
        }
        expect(revisionFeedback && revisionFeedback.length).toBeGreaterThan(0);
        return {
          steps: [
            {
              id: "s1",
              phase: "inspect",
              description: "Read src/service.ts",
              toolName: "readFile",
              toolArgs: { path: "src/service.ts" },
              dependsOn: [],
              acceptanceCriteria: ["service.ts read"],
            },
            {
              id: "s_cp",
              phase: "checkpoint",
              description: "Human checkpoint before modifying src/service.ts",
              toolName: "_checkpoint",
              toolArgs: {},
              dependsOn: ["s1"],
              acceptanceCriteria: ["Human confirmed"],
            },
            {
              id: "s2",
              phase: "modify",
              description: "Modify src/service.ts cleanly",
              toolName: "modifyFile",
              toolArgs: { path: "src/service.ts", files: ["src/service.ts"], workflowMode: "unified_diff_changeset" },
              dependsOn: ["s_cp"],
              acceptanceCriteria: ["Unified diff applied"],
              isDestructive: true,
            },
            {
              id: "s3",
              phase: "test",
              description: "Run tsc typecheck",
              toolName: "runEngineeringChecks",
              toolArgs: { checks: ["tsc"], workspaceRoot: ws },
              dependsOn: ["s2"],
              acceptanceCriteria: ["tsc passes with exitCode 0"],
            },
            {
              id: "s4",
              phase: "verify",
              description: "Verify workspace state",
              toolName: "analyzeProject",
              toolArgs: {},
              dependsOn: ["s3"],
              acceptanceCriteria: ["Workspace state verified"],
            },
          ],
        };
      },
    });

    expect(calls).toBe(2);
    expect(revisingLlmPlan.planningMetadata?.mode).toBe("llm_assisted");
    expect(revisingLlmPlan.planningMetadata?.criticApproved).toBe(true);
    expect(revisingLlmPlan.planningMetadata?.criticRevisions).toBe(1);

    // 4b. LLM hallucinates nonexistent file -> rejected & fails closed when configured, or falls back deterministically
    await expect(
      planner.buildDynamicPlan(goal, {
        workspaceRoot: ws,
        failClosedOnInvalidLlmPlan: true,
        llmPlanner: async () => ({
          steps: [
            {
              id: "s_fake",
              phase: "inspect",
              description: "Read hallucinated path",
              toolName: "readFile",
              toolArgs: { path: "src/hallucinated_secret_module.ts" },
              dependsOn: [],
              acceptanceCriteria: ["Read"],
            },
          ],
        }),
      }),
    ).rejects.toThrow(/FABRICATED_FILE_PATH/);

    // 4c. LLM outage falls back cleanly to valid grounded deterministic DAG
    const fallbackPlan = await planner.buildDynamicPlan(goal, {
      workspaceRoot: ws,
      llmPlanner: async () => {
        throw new Error("LLM API temporarily unavailable");
      },
    });
    expect(fallbackPlan.planningMetadata?.mode).toBe("deterministic_fallback");
    expect(fallbackPlan.planningMetadata?.warnings?.length).toBeGreaterThan(0);
    expect(new TaskOrchestrator().validatePlanGraph(fallbackPlan).valid).toBe(true);
  });

  // ── 5. CriticAgent & PlannerAgent Revision Loop Bounds ────────────────────
  it("5. CriticAgent detects missing steps, dependency cycles, unsafe paths, and missing criteria; PlannerAgent applies revisionFeedback", async () => {
    const plannerAgent = new PlannerAgent();
    const criticAgent = new CriticAgent();

    // 5a. Critic catches cycle, wrong order, missing verifier, missing user approval, and blank expectedOutcome
    const flawedPlan: MultiAgentExecutionPlan = {
      planId: "bad-ma-plan",
      goal: "Fix auth.ts bug",
      requiredAgents: ["planner", "executor"],
      revisionCount: 0,
      isCriticApproved: false,
      requiresUserApproval: false,
      riskLevel: "HIGH",
      explanation: "Broken plan",
      subtasks: [
        {
          id: "t1",
          description: "Execute without critic or verifier",
          assignedAgent: "executor",
          dependencies: ["t2"],
          status: "PENDING",
          expectedOutcome: "TBD",
          isStateChanging: true,
        },
        {
          id: "t2",
          description: "Cyclic dependency",
          assignedAgent: "coder",
          dependencies: ["t1"],
          status: "PENDING",
          expectedOutcome: "",
          isStateChanging: false,
        },
      ],
    };

    const critEval = await criticAgent.evaluate(flawedPlan, {});
    expect(critEval.result.verdict).toBe("NEEDS_REVISION");
    expect(critEval.result.reasons.some((r) => /cycle/i.test(r))).toBe(true);
    expect(critEval.result.missingSteps.some((m) => /verifier|verification|expectedOutcome/i.test(m))).toBe(true);
    expect(critEval.result.securityConcerns.some((s) => /confirmation/i.test(s))).toBe(true);

    // 5b. PlannerAgent applies Critic revisionFeedback cleanly
    const revised = await plannerAgent.plan("Fix auth.ts bug", { previousPlan: flawedPlan }, [
      ...critEval.result.reasons,
      ...critEval.result.missingSteps,
      ...critEval.result.securityConcerns,
      ...critEval.result.suggestedRevisions,
    ]);
    expect(revised.result.revisionCount).toBe(1);
    expect(revised.result.requiresUserApproval).toBe(true);
    expect(revised.result.subtasks.some((s) => s.assignedAgent === "verifier")).toBe(true);
    expect(revised.result.subtasks.some((s) => s.assignedAgent === "coder")).toBe(true);
    expect(revised.result.explanation).toContain("Applied:");

    // Revised plan must pass Critic when Coder supplies proposedPatch
    const coderAgent = new CoderAgent();
    const coderRes = await coderAgent.analyzeAndProposeFix("Fix auth.ts bug", { file: "auth.ts" });
    const reEval = await criticAgent.evaluate(revised.result, { coder: coderRes });
    expect(reEval.result.verdict).toBe("APPROVED");

    // 5c. MultiAgentCriticLoop rejects unresolved plan when revision limit is exhausted and rejectAfterRevisionLimit=true
    const perpetualNeedsRevisionCritic = {
      evaluate: async () => ({
        result: {
          verdict: "NEEDS_REVISION" as const,
          reasons: ["Unresolved dependency issue"],
          critique: "Still invalid",
          missingSteps: ["Missing check"],
          securityConcerns: [],
          unsupportedConclusions: [],
          suggestedRevisions: ["Fix it"],
        },
      }),
    } as any;

    const loop = new MultiAgentCriticLoop(
      plannerAgent,
      perpetualNeedsRevisionCritic,
      new ResearcherAgent(),
      coderAgent,
    );
    const exhausted = await loop.executeLoop("Fix auth.ts bug", {}, { maxRevisionCycles: 1, rejectAfterRevisionLimit: true });
    expect(exhausted.isApproved).toBe(false);
    expect(exhausted.status).toBe("REJECTED");
    expect(exhausted.plan.isCriticApproved).toBe(false);
  });

  // ── 6. StepExecutor runEngineeringChecks Execution + Project Isolation + 129 LIVE_TOOLS ──
  it("6. StepExecutor runs controlled EngineeringRunner checks cleanly, PlannerCoordinator enforces project isolation, and preserves 129 LIVE_TOOLS", async () => {
    const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
    const toolNames = decls.map((d: any) => d.name);
    expect(toolNames).toHaveLength(129);
    expect(new Set(toolNames).size).toBe(129);
    expect(capabilityRegistry.isPlannerToolSupported("runEngineeringChecks")).toBe(true);
    expect(capabilityRegistry.isPlannerToolSupported("confirmCheckpoint")).toBe(false);

    // Run real EngineeringRunner tsc check via StepExecutor on clean temp TS file
    const tsWs = path.join(tmpDir, "ts-check-ws");
    fs.mkdirSync(tsWs, { recursive: true });
    fs.writeFileSync(path.join(tsWs, "good.ts"), "export const answer: number = 42;\n", "utf-8");

    const executor = new StepExecutor();
    const checkStep: PlanStep = {
      id: "step-check-1",
      phase: "test",
      status: "pending",
      description: "Verify clean TypeScript check",
      toolName: "runEngineeringChecks",
      toolArgs: { checks: ["tsc"], targetFiles: ["good.ts"], workspaceRoot: tsWs },
      argsHash: hashArgs({ checks: ["tsc"], targetFiles: ["good.ts"], workspaceRoot: tsWs }),
      dependsOn: [],
      isDestructive: false,
      checkpointRequired: false,
      retryCount: 0,
      maxRetries: 0,
    };
    const checkResult = await executor.executeStep(checkStep);
    expect(checkResult.evaluation.status).toBe("success");
    expect((checkResult.output as any)?.verified).toBe(true);

    // Project isolation & HTTP /api/planner/plan persistence
    const projDir = path.join(tmpDir, "isolated-proj");
    fs.mkdirSync(projDir, { recursive: true });
    await projectStore.save({
      activeProjectId: "proj-p175",
      projects: [
        {
          id: "proj-p175",
          name: "Phase 17.5 Project",
          rootPath: projDir,
          type: "node_typescript",
          primaryLanguage: "TypeScript",
          frameworks: ["Express"],
          summary: "Isolated test project",
          tasks: [],
        },
      ],
    });

    const coordinator = new PlannerCoordinator();
    const created = await coordinator.createPlan("Search code for TaskOrchestrator", {
      projectId: "proj-p175",
      ownerId: "owner-175",
      ownerRole: "admin",
    });
    expect(created.projectId).toBe("proj-p175");
    expect(created.ownerId).toBe("owner-175");
    expect(created.steps).toHaveLength(1);
    expect(created.steps[0].toolName).toBe("searchProjectCode");

    // HTTP POST /api/planner/plan rejects unauthenticated/guest and persists isolated plan for admin
    const guestSession = identityAuthManager.createSession({
      deviceId: "dev_guest",
      identityId: "guest_user",
      role: "guest",
      ipAddress: "127.0.0.1",
    });
    const adminSession = identityAuthManager.createSession({
      deviceId: "dev_admin",
      identityId: "owner-175",
      role: "admin",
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
      const guestRes = await fetch(`${baseUrl}/api/planner/plan`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${guestSession.tokens.accessToken}`,
        },
        body: JSON.stringify({ goal: "Search code for TaskOrchestrator", projectId: "proj-p175" }),
      });
      expect(guestRes.status).toBe(403);

      const adminRes = await fetch(`${baseUrl}/api/planner/plan`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminSession.tokens.accessToken}`,
        },
        body: JSON.stringify({ goal: "Search code for TaskOrchestrator", projectId: "proj-p175" }),
      });
      expect(adminRes.status).toBe(201);
      const body = (await adminRes.json()) as any;
      expect(body.projectId).toBe("proj-p175");
      expect(body.stepCount).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
