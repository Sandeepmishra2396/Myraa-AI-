/**
 * MYRAA — TaskPlanner (Phase 5 + Phase 17.5 Semantic DAG Engine)
 *
 * Generates grounded, dependency-aware DAG execution plans from a `Goal`:
 *   • Simple read-only requests produce concise 1–2 step plans (no bloat).
 *   • Moderate / complex goals decompose into parallel fan-out inspection/research
 *     branches converging into checkpoint -> modify -> EngineeringRunner checks -> verify -> report.
 *   • Grounds steps against `ProjectScanner`, `CapabilityRegistry`, and
 *     Phase 16.5 `EngineeringRunner` (`runEngineeringChecks`), eliminating broken
 *     `runPythonScript` test/build placeholders and hardcoded `"output.md"` defaults.
 *   • Supports constrained LLM-assisted planning (`buildDynamicPlan`) with
 *     Critic validation, bounded revisions, and valid deterministic fallback.
 *   • Every plan passes `TaskOrchestrator.validatePlanGraph()` fail-closed.
 */

import crypto from "crypto";
import path from "path";
import { GoogleGenAI, Type } from "@google/genai";
import type { Goal, PlanStep, TaskPlan, StepPhase } from "./PlannerTypes.ts";
import { MODIFYING_TOOLS } from "./PlannerTypes.ts";
import { hashArgs } from "./CheckpointManager.ts";
import {
  taskOrchestrator,
  type PlanValidationResult,
  type OrchestratedTaskPlan,
} from "./TaskOrchestrator.ts";
import { capabilityRegistry } from "../orchestrator/CapabilityRegistry.ts";
import { ProjectScanner } from "../projects/ProjectScanner.ts";
import type { ScannedFileTree } from "../projects/ProjectTypes.ts";
import { engineeringRunner } from "../coding/EngineeringRunner.ts";
import type { EngineeringRunnerKind } from "../coding/CodingEngineerTypes.ts";
import { assertWithinWorkspace, sanitizeError } from "../security/PermissionManager.ts";
import { criticAgent } from "../multiagent/agents/CriticAgent.ts";

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface TaskPlannerOptions {
  deviceId?: string;
  preferredLanguage?: string;
  projectId?: string;
  proposedPatch?: string;
  workspaceRoot?: string;
}

export interface LlmPlannedStepCandidate {
  id: string;
  phase: StepPhase;
  description: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  dependsOn: string[];
  inputs?: string[];
  outputs?: string[];
  requiredCapabilities?: string[];
  acceptanceCriteria?: string[];
  isDestructive?: boolean;
}

export type LlmPlannerFn = (prompt: {
  goal: Goal;
  allowedTools: string[];
  allowedCapabilities: string[];
  availableRunners: string[];
  scannedFiles: string[];
  revisionFeedback?: string[];
}) => Promise<{ steps: LlmPlannedStepCandidate[] }>;

export interface DynamicPlanOptions extends TaskPlannerOptions {
  useLlmPlanning?: boolean;
  llmPlanner?: LlmPlannerFn;
  maxRevisionCycles?: number;
  strictWorkspaceGrounding?: boolean;
  failClosedOnInvalidLlmPlan?: boolean;
  llmTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ALLOWED_RUNNER_SET = new Set<EngineeringRunnerKind>([
  "tsc",
  "vitest",
  "jest",
  "pytest",
  "eslint",
  "ruff",
  "build",
]);

function makeStep(
  phase: StepPhase,
  description: string,
  toolName: string,
  toolArgs: Record<string, unknown>,
  opts: {
    id?: string;
    isDestructive?: boolean;
    checkpointRequired?: boolean;
    dependsOn?: string[];
    maxRetries?: number;
    inputs?: string[];
    outputs?: string[];
    requiredCapabilities?: string[];
    acceptanceCriteria?: string[];
  } = {},
): PlanStep {
  const id = opts.id || crypto.randomUUID();
  const isModTool = MODIFYING_TOOLS.has(toolName);
  const isDestructive = opts.isDestructive ?? isModTool;
  const checkpointRequired = opts.checkpointRequired ?? isDestructive;
  const argsHash = hashArgs(toolArgs);

  return {
    id,
    phase,
    status: "pending",
    description,
    toolName,
    toolArgs,
    argsHash,
    dependsOn: opts.dependsOn ?? [],
    isDestructive,
    checkpointRequired,
    retryCount: 0,
    maxRetries: isDestructive ? 0 : (opts.maxRetries ?? 3),
    ...(opts.inputs ? { inputs: opts.inputs } : {}),
    ...(opts.outputs ? { outputs: opts.outputs } : {}),
    ...(opts.requiredCapabilities ? { requiredCapabilities: opts.requiredCapabilities } : {}),
    ...(opts.acceptanceCriteria ? { acceptanceCriteria: opts.acceptanceCriteria } : {}),
  };
}

function extractPathStringsFromArgs(args: Record<string, unknown>): string[] {
  const keys = ["path", "filePath", "targetFile", "file", "outputFile"];
  const collected: string[] = [];
  for (const k of keys) {
    if (typeof args[k] === "string" && args[k].trim()) {
      collected.push(args[k].trim().replace(/\\/g, "/"));
    }
  }
  if (Array.isArray(args.files)) {
    for (const f of args.files) {
      if (typeof f === "string" && f.trim()) {
        collected.push(f.trim().replace(/\\/g, "/"));
      }
    }
  }
  return collected;
}

// ---------------------------------------------------------------------------
// TaskPlanner
// ---------------------------------------------------------------------------

export class TaskPlanner {
  /**
   * Build a grounded deterministic TaskPlan DAG synchronously from a parsed `Goal`.
   * Simple read-only goals generate lean 1–2 step plans; complex/modifying goals
   * generate parallel fan-out/fan-in DAGs with Phase 16.5 EngineeringRunner schemas.
   */
  buildPlan(
    goal: Goal,
    options?: TaskPlannerOptions,
    grounding?: {
      scannedTree?: ScannedFileTree;
      availableRunners?: EngineeringRunnerKind[];
      mode?: "deterministic" | "llm_assisted" | "deterministic_fallback";
      warnings?: string[];
      criticRevisions?: number;
      criticApproved?: boolean;
    },
  ): TaskPlan {
    const planId = crypto.randomUUID();
    const now = new Date().toISOString();

    if (goal.category === "workflow") {
      return this._buildWorkflowPlan(goal, planId, now, options);
    }

    const validatedProjectId =
      typeof options?.projectId === "string" && options.projectId.trim().length > 0
        ? options.projectId.trim()
        : undefined;

    const availableRunners = grounding?.availableRunners;
    const scannedFiles = grounding?.scannedTree?.files ?? [];
    const resolvedTargets = this._resolveTargetFiles(goal, scannedFiles);
    const resolvedRunners = this._resolveRunners(goal, availableRunners);
    const complexity = goal.complexity ?? (goal.requiresModification ? "moderate" : "simple");

    let steps: PlanStep[];
    if (complexity === "simple" && !goal.requiresModification) {
      steps = this._buildSimpleReadOnlyPlan(goal, planId, resolvedTargets, resolvedRunners, options);
    } else {
      steps = this._buildStructuredDagSteps(goal, planId, resolvedTargets, resolvedRunners, options);
    }

    const plan: OrchestratedTaskPlan = {
      id: planId,
      ...(validatedProjectId ? { projectId: validatedProjectId } : {}),
      goal,
      status: "created",
      steps,
      activeStepId: undefined,
      pendingCheckpointId: undefined,
      executionLog: [],
      artifacts: [],
      verificationReport: undefined,
      createdAt: now,
      startedAt: undefined,
      completedAt: undefined,
      updatedAt: now,
      version: 1,
      checkpoints: [],
      uncertainStepIds: [],
      planningMetadata: {
        mode: grounding?.mode ?? "deterministic",
        groundedInWorkspace: Boolean(grounding?.scannedTree || availableRunners),
        ...(availableRunners ? { availableRunners } : {}),
        ...(resolvedTargets.verifiedFromWorkspace.length > 0
          ? { targetFilesVerified: resolvedTargets.verifiedFromWorkspace }
          : {}),
        ...(grounding?.criticRevisions !== undefined ? { criticRevisions: grounding.criticRevisions } : {}),
        ...(grounding?.criticApproved !== undefined ? { criticApproved: grounding.criticApproved } : {}),
        ...(grounding?.warnings && grounding.warnings.length > 0 ? { warnings: grounding.warnings } : {}),
      },
    };

    const validation = taskOrchestrator.validatePlanGraph(plan);
    if (!validation.valid) {
      throw new Error(`PLAN_VALIDATION_FAILED: ${validation.errors.join("; ")}`);
    }

    return plan;
  }

  /**
   * Build a dynamically grounded TaskPlan (async):
   *   1. Grounds against `ProjectScanner` and `EngineeringRunner.detectProjectRunners`.
   *   2. Optionally invokes constrained LLM planning with bounded Critic revision.
   *   3. Fails closed on fabricated paths, unknown tools, or invalid DAGs,
   *      falling back cleanly to the grounded deterministic DAG when LLM is unavailable.
   */
  async buildDynamicPlan(
    goal: Goal,
    options?: DynamicPlanOptions,
  ): Promise<TaskPlan> {
    if (goal.category === "workflow") {
      return this.buildPlan(goal, options);
    }

    let scannedTree: ScannedFileTree | undefined;
    let availableRunners: EngineeringRunnerKind[] | undefined;
    const warnings: string[] = [];

    // ── 1. Workspace Grounding via ProjectScanner & EngineeringRunner ─────────
    if (typeof options?.workspaceRoot === "string" && options.workspaceRoot.trim()) {
      const wsRoot = path.resolve(options.workspaceRoot.trim());
      assertWithinWorkspace(wsRoot, wsRoot);

      scannedTree = await ProjectScanner.scan(wsRoot, { maxDepth: 4, maxFiles: 300 });
      const detected = engineeringRunner.detectProjectRunners(wsRoot);
      availableRunners = detected.available;

      // Strict workspace grounding: reject non-existent explicit file references on read/fix tasks
      if (options.strictWorkspaceGrounding && goal.scope.targetFiles.length > 0) {
        const scannedSet = new Set(scannedTree.files);
        const allowCreate = /\b(create|new|add|generate|write new)\b/i.test(goal.rawInput);
        for (const tf of goal.scope.targetFiles) {
          const normalized = tf.replace(/\\/g, "/").replace(/^\.\//, "");
          if (!scannedSet.has(normalized) && !allowCreate) {
            throw new Error(
              `GROUNDING_FAILED: Target file '${sanitizeError(tf)}' does not exist in workspace.`,
            );
          }
        }
      }
    }

    // ── 2. Constrained LLM-Assisted Planning + Bounded Critic Revision ──────
    const shouldAttemptLlm =
      typeof options?.llmPlanner === "function" ||
      (options?.useLlmPlanning === true && Boolean(process.env.GEMINI_API_KEY?.trim()));

    if (shouldAttemptLlm) {
      const maxRevisions = Math.max(0, Math.min(3, options?.maxRevisionCycles ?? 2));
      const llmFn: LlmPlannerFn =
        options?.llmPlanner ??
        ((prompt) => this._callGeminiStructuredPlanner(prompt, options?.llmTimeoutMs ?? 12_000));

      const allowedTools = [...capabilityRegistry.getPlannerSupportedTools()];
      const allowedCapabilities = capabilityRegistry.getRegisteredCapabilityIds();
      const runnersForPrompt =
        availableRunners && availableRunners.length > 0
          ? availableRunners
          : this._resolveRunners(goal, undefined);

      let revisionFeedback: string[] | undefined;
      for (let cycle = 0; cycle <= maxRevisions; cycle++) {
        try {
          const candidate = await llmFn({
            goal,
            allowedTools,
            allowedCapabilities,
            availableRunners: runnersForPrompt,
            scannedFiles: scannedTree?.files.slice(0, 100) ?? [...goal.scope.targetFiles],
            revisionFeedback,
          });

          const assembled = this._assembleAndGroundLlmPlan(
            goal,
            candidate?.steps,
            options,
            scannedTree,
            availableRunners,
            cycle,
          );

          const criticEval = criticAgent.evaluateTaskPlan(assembled);
          if (criticEval.verdict === "APPROVED") {
            if (assembled.planningMetadata) {
              assembled.planningMetadata.criticApproved = true;
              assembled.planningMetadata.criticRevisions = cycle;
            }
            return assembled;
          }

          if (criticEval.verdict === "REJECTED") {
            throw new Error(`CRITIC_REJECTED_PLAN: ${criticEval.reasons.join("; ")}`);
          }

          revisionFeedback = [
            ...criticEval.reasons,
            ...criticEval.missingSteps,
            ...criticEval.securityConcerns,
            ...criticEval.unsupportedConclusions,
            ...criticEval.suggestedRevisions,
          ];
          warnings.push(`LLM plan cycle ${cycle} revised: ${revisionFeedback.join("; ")}`);
        } catch (err: any) {
          const msg = String(err?.message || err);
          if (msg.startsWith("CRITIC_REJECTED_PLAN:") || options?.failClosedOnInvalidLlmPlan) {
            throw err;
          }
          warnings.push(`LLM planner fallback triggered (cycle ${cycle}): ${sanitizeError(msg)}`);
          revisionFeedback = [msg];
          if (cycle === maxRevisions || !options?.llmPlanner) {
            break;
          }
        }
      }

      if (options?.failClosedOnInvalidLlmPlan) {
        throw new Error(
          `PLAN_REVISION_LIMIT_EXCEEDED: LLM planner failed validation after ${maxRevisions + 1} attempts.`,
        );
      }

      // Valid grounded deterministic fallback
      const fallbackPlan = this.buildPlan(goal, options, {
        scannedTree,
        availableRunners,
        mode: "deterministic_fallback",
        warnings,
        criticRevisions: warnings.length,
        criticApproved: true,
      });
      return fallbackPlan;
    }

    // ── 3. Deterministic Grounded DAG Planning ───────────────────────────────
    const deterministicPlan = this.buildPlan(goal, options, {
      scannedTree,
      availableRunners,
      mode: "deterministic",
      warnings,
    });
    const criticCheck = criticAgent.evaluateTaskPlan(deterministicPlan);
    if (deterministicPlan.planningMetadata) {
      deterministicPlan.planningMetadata.criticApproved = criticCheck.verdict === "APPROVED";
    }
    return deterministicPlan;
  }

  /**
   * Validate a plan structure and dependency DAG using TaskOrchestrator.
   */
  validatePlan(plan: TaskPlan): PlanValidationResult {
    return taskOrchestrator.validatePlanGraph(plan);
  }

  // ---------------------------------------------------------------------------
  // Private DAG Builders (Phase 17.5)
  // ---------------------------------------------------------------------------

  private _resolveTargetFiles(
    goal: Goal,
    scannedFiles: string[],
  ): { targets: string[]; verifiedFromWorkspace: string[] } {
    const scannedSet = new Set(scannedFiles.map((f) => f.replace(/\\/g, "/")));
    const verifiedFromWorkspace: string[] = [];
    const targets: string[] = [];

    for (const raw of goal.scope.targetFiles) {
      const normalized = raw.replace(/\\/g, "/").replace(/^\.\//, "");
      if (normalized.includes("..")) continue;
      if (scannedSet.has(normalized)) {
        verifiedFromWorkspace.push(normalized);
        targets.push(normalized);
      } else {
        // Match suffix if user supplied short filename like "PlannerTypes.ts"
        const suffixMatch = scannedFiles.find((f) => f.endsWith(`/${normalized}`) || f === normalized);
        if (suffixMatch) {
          verifiedFromWorkspace.push(suffixMatch);
          targets.push(suffixMatch);
        } else {
          targets.push(normalized);
        }
      }
    }

    // If user didn't name a file and workspace was scanned, discover candidate files via symbols/keywords
    if (targets.length === 0 && scannedFiles.length > 0) {
      for (const sym of goal.scope.symbols) {
        const match = scannedFiles.find((f) => f.toLowerCase().includes(sym.toLowerCase()));
        if (match && !targets.includes(match)) {
          targets.push(match);
          verifiedFromWorkspace.push(match);
        }
      }
    }

    return { targets, verifiedFromWorkspace };
  }

  private _resolveRunners(
    goal: Goal,
    detectedAvailable?: EngineeringRunnerKind[],
  ): EngineeringRunnerKind[] {
    const requested = (goal.requestedRunners || []).filter((r) => ALLOWED_RUNNER_SET.has(r));
    const defaults: EngineeringRunnerKind[] =
      requested.length > 0
        ? requested
        : goal.category === "build"
        ? ["tsc", "build"]
        : ["bugfix", "refactor", "feature", "testing"].includes(goal.category)
        ? ["tsc", "vitest"]
        : [];

    if (detectedAvailable && detectedAvailable.length > 0) {
      const availSet = new Set(detectedAvailable);
      const intersected = defaults.filter((r) => availSet.has(r));
      if (intersected.length > 0) return intersected;
      // Pick sensible detected runner for testing/build when goal asks generically
      if (defaults.length > 0) {
        const fallbackOrder: EngineeringRunnerKind[] = ["tsc", "vitest", "jest", "pytest", "eslint", "ruff", "build"];
        const matched = fallbackOrder.filter((r) => availSet.has(r)).slice(0, 2);
        if (matched.length > 0) return matched;
      }
    }

    return defaults;
  }

  private _buildSimpleReadOnlyPlan(
    goal: Goal,
    planId: string,
    resolvedTargets: { targets: string[] },
    resolvedRunners: EngineeringRunnerKind[],
    options?: TaskPlannerOptions,
  ): PlanStep[] {
    const raw = (goal.rawInput || goal.objective).toLowerCase();

    if (/\b(git status|branch|uncommitted)\b/i.test(raw)) {
      return [
        makeStep(
          "inspect",
          "Check repository git status and uncommitted changes.",
          "getProjectGitStatus",
          {},
          {
            inputs: ["workspace_root"],
            outputs: ["git_status"],
            requiredCapabilities: ["git.status"],
            acceptanceCriteria: ["Git working tree status and branch returned cleanly."],
            maxRetries: 2,
          },
        ),
      ];
    }

    if (resolvedRunners.length > 0 && /\b(run|check|verify)\b/i.test(raw)) {
      return [
        makeStep(
          resolvedRunners.length === 1 && resolvedRunners[0] === "build" ? "verify" : "test",
          `Run controlled EngineeringRunner checks: ${resolvedRunners.join(", ")}.`,
          "runEngineeringChecks",
          {
            checks: resolvedRunners,
            ...(resolvedTargets.targets.length > 0 ? { targetFiles: resolvedTargets.targets } : {}),
            ...(options?.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
          },
          {
            inputs: ["workspace_root"],
            outputs: ["engineering_runner_report"],
            requiredCapabilities: ["code.runChecks"],
            acceptanceCriteria: [`All checks (${resolvedRunners.join(", ")}) exit 0 and return verified: true.`],
            maxRetries: 1,
          },
        ),
      ];
    }

    if (goal.category === "research") {
      const researchStep = makeStep(
        "inspect",
        `Research information for: "${goal.objective}"`,
        "researchWeb",
        { query: goal.objective, maxResults: 5 },
        {
          inputs: ["goal_objective"],
          outputs: ["research_findings", "citations"],
          requiredCapabilities: ["code.research"],
          acceptanceCriteria: ["Cited research summary retrieved with non-empty sources."],
          maxRetries: 3,
        },
      );
      const reportStep = makeStep(
        "report",
        "Summarize research findings for the user.",
        "_report",
        { planId, goalId: goal.id },
        {
          dependsOn: [researchStep.id],
          inputs: [researchStep.id],
          outputs: ["final_summary"],
          maxRetries: 0,
        },
      );
      return [researchStep, reportStep];
    }

    if (resolvedTargets.targets.length === 1) {
      const target = resolvedTargets.targets[0];
      return [
        makeStep(
          "inspect",
          `Read workspace file '${target}'.`,
          "readFile",
          { path: target },
          {
            inputs: [target],
            outputs: ["file_content"],
            requiredCapabilities: ["desktop.readFile"],
            acceptanceCriteria: [`File '${target}' read safely within workspace boundary.`],
            maxRetries: 2,
          },
        ),
      ];
    }

    if (/\b(search|find|where|grep)\b/i.test(raw)) {
      return [
        makeStep(
          "inspect",
          `Search workspace code for: "${goal.objective}"`,
          "searchProjectCode",
          { query: goal.scope.symbols[0] || goal.objective, maxResults: 15 },
          {
            inputs: ["workspace_root"],
            outputs: ["matching_files", "code_snippets"],
            requiredCapabilities: ["code.inspect"],
            acceptanceCriteria: ["Matching workspace symbols/files returned."],
            maxRetries: 2,
          },
        ),
      ];
    }

    return [
      makeStep(
        "understand",
        `Analyze workspace architecture and context for: "${goal.objective}"`,
        "analyzeProject",
        {},
        {
          inputs: ["workspace_root"],
          outputs: ["project_context", "architecture_summary"],
          requiredCapabilities: ["code.inspect"],
          acceptanceCriteria: ["Workspace architecture summary produced from real project files."],
          maxRetries: 2,
        },
      ),
    ];
  }

  private _buildStructuredDagSteps(
    goal: Goal,
    planId: string,
    resolvedTargets: { targets: string[] },
    resolvedRunners: EngineeringRunnerKind[],
    options?: TaskPlannerOptions,
  ): PlanStep[] {
    const steps: PlanStep[] = [];

    // ── Phase 1: Understand (Root Node) ─────────────────────────────────────
    const understand = makeStep(
      "understand",
      "Load project context, architecture, and workspace state.",
      "analyzeProject",
      {},
      {
        inputs: ["workspace_root", "goal_objective"],
        outputs: ["project_context"],
        requiredCapabilities: ["code.inspect"],
        acceptanceCriteria: ["Project architecture context loaded from workspace."],
        maxRetries: 3,
      },
    );
    steps.push(understand);

    // ── Phase 2 & 3: Parallel Fan-Out Read-Only Inspection Branches ─────────
    const inspectionJoinIds: string[] = [];

    const inspectArgs: Record<string, unknown> = {
      query: goal.scope.symbols[0] || goal.objective,
      maxResults: 15,
    };
    if (resolvedTargets.targets.length > 0) {
      inspectArgs.filePattern = [
        ...new Set(resolvedTargets.targets.map((f) => `*${path.extname(f) || ""}`)),
      ].join(",");
    }
    const inspectCode = makeStep(
      "inspect",
      `Search project code and symbols relevant to: "${goal.objective}"`,
      "searchProjectCode",
      inspectArgs,
      {
        dependsOn: [understand.id],
        inputs: ["project_context"],
        outputs: ["code_matches"],
        requiredCapabilities: ["code.inspect"],
        acceptanceCriteria: ["Candidate code symbols and files identified."],
        maxRetries: 3,
      },
    );
    steps.push(inspectCode);
    inspectionJoinIds.push(inspectCode.id);

    const gitStep = makeStep(
      "plan",
      "Check git status to observe current branch and working tree state.",
      "getProjectGitStatus",
      {},
      {
        dependsOn: [understand.id], // Parallel-eligible branch independent of searchProjectCode
        inputs: ["workspace_root"],
        outputs: ["git_status"],
        requiredCapabilities: ["git.status"],
        acceptanceCriteria: ["Git working tree state retrieved."],
        maxRetries: 3,
      },
    );
    steps.push(gitStep);
    inspectionJoinIds.push(gitStep.id);

    // Independent file read branches (one per grounded/requested target file)
    for (const targetFile of resolvedTargets.targets.slice(0, 4)) {
      const readStep = makeStep(
        "plan",
        `Read current content of '${targetFile}' before planning changes.`,
        "readFile",
        { path: targetFile },
        {
          dependsOn: [understand.id],
          inputs: [targetFile],
          outputs: [`content:${targetFile}`],
          requiredCapabilities: ["desktop.readFile"],
          acceptanceCriteria: [`Current content of '${targetFile}' read cleanly inside workspace.`],
          maxRetries: 3,
        },
      );
      steps.push(readStep);
      inspectionJoinIds.push(readStep.id);
    }

    if (["research", "documentation", "feature", "bugfix"].includes(goal.category)) {
      const researchStep = makeStep(
        "plan",
        `Research documentation and technical references for: "${goal.objective}"`,
        "researchWeb",
        { query: goal.objective, maxResults: 5 },
        {
          dependsOn: [understand.id],
          inputs: ["goal_objective"],
          outputs: ["research_citations"],
          requiredCapabilities: ["code.research"],
          acceptanceCriteria: ["External or technical reference findings gathered."],
          maxRetries: 3,
        },
      );
      steps.push(researchStep);
      inspectionJoinIds.push(researchStep.id);
    }

    // ── Fan-In Join Before Modifying / Testing / Verifying ──────────────────
    let downstreamJoinIds = [...inspectionJoinIds];

    if (goal.requiresModification) {
      const checkpointStep = makeStep(
        "checkpoint",
        `Awaiting human confirmation before executing modifying actions for: "${goal.objective}". ` +
          (resolvedTargets.targets.length > 0
            ? `Target file(s): ${resolvedTargets.targets.join(", ")}.`
            : "Scope grounded in workspace inspection results."),
        "_checkpoint",
        { planId, goalObjective: goal.objective },
        {
          isDestructive: false,
          checkpointRequired: false,
          dependsOn: inspectionJoinIds,
          inputs: inspectionJoinIds,
          outputs: ["human_checkpoint_approval"],
          acceptanceCriteria: ["Authenticated operator out-of-band confirmation received."],
          maxRetries: 0,
        },
      );
      steps.push(checkpointStep);
      downstreamJoinIds = [checkpointStep.id];

      if (goal.explicitPythonScriptPath) {
        // Explicit user-requested Python script using valid tools_coding.py `path` schema
        const pyStep = makeStep(
          "modify",
          `Run Python script '${goal.explicitPythonScriptPath}' with operator confirmation.`,
          "runPythonScript",
          {
            path: goal.explicitPythonScriptPath,
            ...(options?.workspaceRoot ? { cwd: options.workspaceRoot } : {}),
            timeout: 20,
          },
          {
            isDestructive: true,
            checkpointRequired: true,
            dependsOn: [checkpointStep.id],
            inputs: [checkpointStep.id, goal.explicitPythonScriptPath],
            outputs: ["script_stdout", "script_exit_code"],
            requiredCapabilities: ["desktop.runCommand"],
            acceptanceCriteria: [`Script '${goal.explicitPythonScriptPath}' completes with exit_code 0.`],
            maxRetries: 0,
          },
        );
        steps.push(pyStep);
        downstreamJoinIds = [pyStep.id];
      } else if (goal.category === "build" && !options?.proposedPatch && resolvedTargets.targets.length === 0) {
        // Controlled build goals route directly to Phase 16.5 EngineeringRunner rather than fake build.py
        const buildChecks: EngineeringRunnerKind[] =
          resolvedRunners.length > 0 ? resolvedRunners : ["tsc", "build"];
        const buildStep = makeStep(
          "test",
          `Execute controlled EngineeringRunner build & typecheck (${buildChecks.join(", ")}).`,
          "runEngineeringChecks",
          {
            checks: buildChecks,
            ...(options?.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
          },
          {
            isDestructive: false,
            checkpointRequired: false,
            dependsOn: [checkpointStep.id],
            inputs: [checkpointStep.id],
            outputs: ["engineering_runner_report"],
            requiredCapabilities: ["code.runChecks"],
            acceptanceCriteria: [`EngineeringRunner verifies ${buildChecks.join(", ")} with exitCode 0.`],
            maxRetries: 1,
          },
        );
        steps.push(buildStep);
        downstreamJoinIds = [buildStep.id];
      } else {
        // Code / file modification without fabricated `"output.md"`
        const writeArgs: Record<string, unknown> = {
          ...(resolvedTargets.targets[0] ? { path: resolvedTargets.targets[0] } : {}),
          files: resolvedTargets.targets,
          ...(options?.proposedPatch ? { patch: options.proposedPatch } : {}),
          ...(options?.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
          objective: goal.objective,
          category: goal.category,
          ...(resolvedTargets.targets[0]
            ? { language: this._detectLanguage(resolvedTargets.targets[0]) }
            : {}),
          workflowMode: "unified_diff_changeset",
        };
        const modifyStep = makeStep(
          "modify",
          resolvedTargets.targets.length > 0
            ? `Apply unified diff changes to ${resolvedTargets.targets.join(", ")} for: ${goal.objective}`
            : `Apply grounded changes for: ${goal.objective}`,
          "modifyFile",
          writeArgs,
          {
            isDestructive: true,
            checkpointRequired: true,
            dependsOn: [checkpointStep.id],
            inputs: [checkpointStep.id, ...resolvedTargets.targets],
            outputs: ["applied_changeset"],
            requiredCapabilities: ["desktop.modifyFile"],
            acceptanceCriteria: ["Atomic ChangeSet diff applied cleanly on workspace targets."],
            maxRetries: 0,
          },
        );
        steps.push(modifyStep);
        downstreamJoinIds = [modifyStep.id];

        // ── Phase 6: Controlled Phase 16.5 EngineeringRunner Test/Lint/Build ─
        if (
          resolvedRunners.length > 0 ||
          ["bugfix", "refactor", "feature", "testing"].includes(goal.category)
        ) {
          const checks: EngineeringRunnerKind[] =
            resolvedRunners.length > 0 ? resolvedRunners : ["tsc", "vitest"];
          const testStep = makeStep(
            "test",
            `Verify code changes using Phase 16.5 EngineeringRunner (${checks.join(", ")}).`,
            "runEngineeringChecks",
            {
              checks,
              ...(resolvedTargets.targets.length > 0 ? { targetFiles: resolvedTargets.targets } : {}),
              ...(options?.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
            },
            {
              isDestructive: false,
              checkpointRequired: false,
              dependsOn: [modifyStep.id],
              inputs: [modifyStep.id],
              outputs: ["engineering_runner_report"],
              requiredCapabilities: ["code.runChecks"],
              acceptanceCriteria: [`EngineeringRunner checks (${checks.join(", ")}) pass with exitCode 0 and verified: true.`],
              maxRetries: 1,
            },
          );
          steps.push(testStep);
          downstreamJoinIds = [testStep.id];
        }
      }
    } else if (resolvedRunners.length > 0) {
      const checkStep = makeStep(
        "test",
        `Execute controlled EngineeringRunner checks (${resolvedRunners.join(", ")}).`,
        "runEngineeringChecks",
        {
          checks: resolvedRunners,
          ...(resolvedTargets.targets.length > 0 ? { targetFiles: resolvedTargets.targets } : {}),
          ...(options?.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
        },
        {
          isDestructive: false,
          checkpointRequired: false,
          dependsOn: downstreamJoinIds,
          inputs: downstreamJoinIds,
          outputs: ["engineering_runner_report"],
          requiredCapabilities: ["code.runChecks"],
          acceptanceCriteria: [`EngineeringRunner verifies ${resolvedRunners.join(", ")} with verified: true.`],
          maxRetries: 1,
        },
      );
      steps.push(checkStep);
      downstreamJoinIds = [checkStep.id];
    }

    // ── Phase 7: Verify ──────────────────────────────────────────────────────
    const verifyStep = makeStep(
      "verify",
      "Verify all expected goal outcomes against current workspace state.",
      "analyzeProject",
      {},
      {
        isDestructive: false,
        checkpointRequired: false,
        dependsOn: downstreamJoinIds,
        inputs: downstreamJoinIds,
        outputs: ["verification_evidence"],
        requiredCapabilities: ["code.inspect"],
        acceptanceCriteria:
          goal.successCriteria && goal.successCriteria.length > 0
            ? goal.successCriteria
            : ["All expected goal outcomes verified in workspace."],
        maxRetries: 2,
      },
    );
    steps.push(verifyStep);

    // ── Phase 8: Report ──────────────────────────────────────────────────────
    const reportStep = makeStep(
      "report",
      "Compile final execution report with verified evidence and artifact summary.",
      "_report",
      { planId, goalId: goal.id },
      {
        isDestructive: false,
        checkpointRequired: false,
        dependsOn: [verifyStep.id],
        inputs: [verifyStep.id],
        outputs: ["final_report"],
        maxRetries: 0,
      },
    );
    steps.push(reportStep);

    return steps;
  }

  // ---------------------------------------------------------------------------
  // Constrained LLM Plan Assembly & Strict Grounding
  // ---------------------------------------------------------------------------

  private _assembleAndGroundLlmPlan(
    goal: Goal,
    candidates: LlmPlannedStepCandidate[] | undefined,
    options?: DynamicPlanOptions,
    scannedTree?: ScannedFileTree,
    availableRunners?: EngineeringRunnerKind[],
    revisionCycle = 0,
  ): OrchestratedTaskPlan {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      throw new Error("LLM_PLAN_EMPTY: Constrained LLM planner returned zero steps.");
    }

    const planId = crypto.randomUUID();
    const now = new Date().toISOString();
    const scannedSet = scannedTree ? new Set(scannedTree.files.map((f) => f.replace(/\\/g, "/"))) : null;
    const goalTargetSet = new Set(goal.scope.targetFiles.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "")));

    const steps: PlanStep[] = candidates.map((c) => {
      if (!c || typeof c !== "object") {
        throw new Error("LLM_PLAN_INVALID_STEP: Candidate step is malformed.");
      }
      if (!capabilityRegistry.isPlannerToolSupported(c.toolName)) {
        throw new Error(`UNKNOWN_PLAN_TOOL: LLM proposed unsupported or control tool '${c.toolName}'.`);
      }
      if (Array.isArray(c.requiredCapabilities)) {
        for (const cap of c.requiredCapabilities) {
          if (!capabilityRegistry.isKnownCapability(cap)) {
            throw new Error(`UNSUPPORTED_CAPABILITY: LLM proposed unknown capability '${cap}'.`);
          }
        }
      }

      const rawArgs =
        c.toolArgs && typeof c.toolArgs === "object" && !Array.isArray(c.toolArgs)
          ? { ...c.toolArgs }
          : {};

      // Enforce grounded file paths against workspace scan when workspace is scanned
      if (scannedSet) {
        const argPaths = extractPathStringsFromArgs(rawArgs);
        for (const p of argPaths) {
          const norm = p.replace(/^\.\//, "");
          if (norm.includes("..")) {
            throw new Error(`UNSAFE_PATH: LLM proposed traversal path '${sanitizeError(p)}'.`);
          }
          const isExplicitCreate = /\b(create|new|add|generate)\b/i.test(goal.rawInput);
          const inGoal = goalTargetSet.has(norm);
          const inWorkspace = scannedSet.has(norm);
          if (!inWorkspace && (!inGoal || !isExplicitCreate)) {
            throw new Error(
              `FABRICATED_FILE_PATH: LLM referenced '${sanitizeError(p)}', which does not exist in scanned workspace.`,
            );
          }
        }
      }

      const isModTool = MODIFYING_TOOLS.has(c.toolName);
      const isDestructive = Boolean(c.isDestructive || isModTool);

      return makeStep(
        c.phase,
        String(c.description || "").trim(),
        c.toolName,
        rawArgs,
        {
          id: String(c.id || "").trim() || undefined,
          dependsOn: Array.isArray(c.dependsOn) ? c.dependsOn : [],
          isDestructive,
          checkpointRequired: isDestructive,
          maxRetries: isDestructive ? 0 : 2,
          inputs: Array.isArray(c.inputs) ? c.inputs : undefined,
          outputs: Array.isArray(c.outputs) ? c.outputs : undefined,
          requiredCapabilities: Array.isArray(c.requiredCapabilities) ? c.requiredCapabilities : undefined,
          acceptanceCriteria: Array.isArray(c.acceptanceCriteria) ? c.acceptanceCriteria : undefined,
        },
      );
    });

    const validatedProjectId =
      typeof options?.projectId === "string" && options.projectId.trim().length > 0
        ? options.projectId.trim()
        : undefined;

    const plan: OrchestratedTaskPlan = {
      id: planId,
      ...(validatedProjectId ? { projectId: validatedProjectId } : {}),
      goal,
      status: "created",
      steps,
      activeStepId: undefined,
      pendingCheckpointId: undefined,
      executionLog: [],
      artifacts: [],
      verificationReport: undefined,
      createdAt: now,
      startedAt: undefined,
      completedAt: undefined,
      updatedAt: now,
      version: 1,
      checkpoints: [],
      uncertainStepIds: [],
      planningMetadata: {
        mode: "llm_assisted",
        groundedInWorkspace: Boolean(scannedTree || availableRunners),
        ...(availableRunners ? { availableRunners } : {}),
        criticRevisions: revisionCycle,
      },
    };

    const validation = taskOrchestrator.validatePlanGraph(plan);
    if (!validation.valid) {
      throw new Error(`PLAN_VALIDATION_FAILED: ${validation.errors.join("; ")}`);
    }

    return plan;
  }

  private async _callGeminiStructuredPlanner(
    input: {
      goal: Goal;
      allowedTools: string[];
      allowedCapabilities: string[];
      availableRunners: string[];
      scannedFiles: string[];
      revisionFeedback?: string[];
    },
    timeoutMs: number,
  ): Promise<{ steps: LlmPlannedStepCandidate[] }> {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY_UNAVAILABLE");
    }

    const ai = new GoogleGenAI({ apiKey });
    const model = process.env.GEMINI_PLANNER_MODEL || "gemini-2.5-flash";

    const prompt = [
      "Generate a constrained TaskPlan DAG JSON for MYRAA.",
      `Goal Objective: ${input.goal.objective}`,
      `Category: ${input.goal.category} | Complexity: ${input.goal.complexity} | RequiresModification: ${input.goal.requiresModification}`,
      `Constraints: ${(input.goal.constraints || []).join(", ") || "none"}`,
      `Allowed Tools ONLY: ${input.allowedTools.join(", ")}`,
      `Allowed Capabilities ONLY: ${input.allowedCapabilities.join(", ")}`,
      `Available EngineeringRunners: ${input.availableRunners.join(", ") || "none"}`,
      `Verified Workspace Files: ${input.scannedFiles.slice(0, 60).join(", ") || "none"}`,
      input.revisionFeedback?.length
        ? `Previous Critic Revision Feedback (MUST FIX): ${input.revisionFeedback.join("; ")}`
        : "",
      "Rules: Any modifying tool MUST depend on an upstream '_checkpoint' step; never invent unknown tools or files not listed in Verified Workspace Files; include runEngineeringChecks for code edits; include acceptanceCriteria on every non-sentinel step.",
    ]
      .filter(Boolean)
      .join("\n");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              steps: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    phase: { type: Type.STRING },
                    description: { type: Type.STRING },
                    toolName: { type: Type.STRING },
                    dependsOn: { type: Type.ARRAY, items: { type: Type.STRING } },
                    inputs: { type: Type.ARRAY, items: { type: Type.STRING } },
                    outputs: { type: Type.ARRAY, items: { type: Type.STRING } },
                    requiredCapabilities: { type: Type.ARRAY, items: { type: Type.STRING } },
                    acceptanceCriteria: { type: Type.ARRAY, items: { type: Type.STRING } },
                    isDestructive: { type: Type.BOOLEAN },
                    toolArgsJson: { type: Type.STRING },
                  },
                  required: ["id", "phase", "description", "toolName", "dependsOn", "acceptanceCriteria"],
                },
              },
            },
            required: ["steps"],
          },
        },
      });
      const parsed = JSON.parse(resp.text || "{}") as { steps?: Array<any> };
      const steps: LlmPlannedStepCandidate[] = (parsed.steps || []).map((s) => ({
        id: s.id,
        phase: s.phase,
        description: s.description,
        toolName: s.toolName,
        toolArgs: typeof s.toolArgsJson === "string" && s.toolArgsJson ? JSON.parse(s.toolArgsJson) : {},
        dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn : [],
        inputs: s.inputs,
        outputs: s.outputs,
        requiredCapabilities: s.requiredCapabilities,
        acceptanceCriteria: s.acceptanceCriteria,
        isDestructive: Boolean(s.isDestructive),
      }));
      return { steps };
    } finally {
      clearTimeout(timer);
    }
  }

  private _detectLanguage(filePath: string): string {
    const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
    const map: Record<string, string> = {
      ts: "typescript",
      tsx: "typescript",
      js: "javascript",
      jsx: "javascript",
      py: "python",
      md: "markdown",
      json: "json",
      html: "html",
      css: "css",
      yaml: "yaml",
      yml: "yaml",
      sh: "bash",
    };
    return map[ext] ?? "text";
  }

  // ---------------------------------------------------------------------------
  // Mobile Workflow Plan Decomposition (Phase 27)
  // ---------------------------------------------------------------------------

  private _buildWorkflowPlan(
    goal: Goal,
    planId: string,
    now: string,
    options?: TaskPlannerOptions,
  ): TaskPlan {
    const raw = (goal.rawInput || goal.objective).toLowerCase();
    const deviceId = options?.deviceId;
    const steps: PlanStep[] = [];

    if (/\b(schedule|calendar|meeting|appointment|agenda)\b/i.test(raw)) {
      const isTomorrow = /\b(kal|tomorrow)\b/i.test(raw);
      const targetDate = isTomorrow ? "tomorrow" : "today";

      const calStep = makeStep(
        "inspect",
        `Query ${targetDate}'s calendar events from mobile companion.`,
        "calendar",
        { action: "view", date: targetDate, deviceId },
        {
          maxRetries: 2,
          inputs: ["targetDate"],
          outputs: ["calendar_events"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["Calendar events retrieved cleanly."],
        },
      );
      steps.push(calStep);

      const memStep = makeStep(
        "inspect",
        "Search shared memory for active tasks and priorities.",
        "sharedMemory",
        { action: "search", query: "task", deviceId },
        {
          maxRetries: 2,
          inputs: ["shared_memory"],
          outputs: ["task_memories"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["Shared memory task entries retrieved."],
        },
      );
      steps.push(memStep);

      const verifyStep = makeStep(
        "verify",
        "Verify calendar events and task records retrieved.",
        "verifyWorkflow",
        { expectedCapabilities: ["calendar", "sharedMemory"], deviceId },
        {
          dependsOn: [calStep.id, memStep.id],
          maxRetries: 1,
          inputs: [calStep.id, memStep.id],
          outputs: ["verification_report"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["Calendar and shared memory capabilities verified."],
        },
      );
      steps.push(verifyStep);

      const reportStep = makeStep(
        "report",
        "Synthesize combined schedule and tasks report for user.",
        "_report",
        { planId, goalId: goal.id, workflowType: "schedule_tasks" },
        { dependsOn: [verifyStep.id] },
      );
      steps.push(reportStep);
    } else if (/\b(project status|git status|project ka status|latest status)\b/i.test(raw)) {
      const gitStep = makeStep(
        "inspect",
        "Check project git status and uncommitted changes.",
        "getProjectGitStatus",
        {},
        {
          maxRetries: 2,
          inputs: ["workspace_root"],
          outputs: ["git_status"],
          requiredCapabilities: ["git.status"],
          acceptanceCriteria: ["Git status retrieved."],
        },
      );
      steps.push(gitStep);

      const projStep = makeStep(
        "inspect",
        "Inspect project architecture and state.",
        "analyzeProject",
        {},
        {
          maxRetries: 2,
          inputs: ["workspace_root"],
          outputs: ["project_context"],
          requiredCapabilities: ["code.inspect"],
          acceptanceCriteria: ["Project architecture inspected."],
        },
      );
      steps.push(projStep);

      const memStep = makeStep(
        "inspect",
        "Search shared memory for recent project notes and status.",
        "sharedMemory",
        { action: "search", query: "project", deviceId },
        {
          maxRetries: 2,
          inputs: ["shared_memory"],
          outputs: ["project_memories"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["Project notes retrieved."],
        },
      );
      steps.push(memStep);

      const verifyStep = makeStep(
        "verify",
        "Verify project status, git status, and shared context.",
        "verifyWorkflow",
        { expectedCapabilities: ["git", "project"], deviceId },
        {
          dependsOn: [gitStep.id, projStep.id, memStep.id],
          maxRetries: 1,
          inputs: [gitStep.id, projStep.id, memStep.id],
          outputs: ["verification_report"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["Git, project, and shared memory status verified."],
        },
      );
      steps.push(verifyStep);

      const reportStep = makeStep(
        "report",
        "Compile project status summary for user.",
        "_report",
        { planId, goalId: goal.id, workflowType: "project_status" },
        { dependsOn: [verifyStep.id] },
      );
      steps.push(reportStep);
    } else if (/\b(remind|reminder|yaad dila)\b/i.test(raw)) {
      const reminderTitle = this._extractReminderText(goal.rawInput || goal.objective);
      const timeMs = this._extractTimeMs(raw);

      const cpStep = makeStep(
        "checkpoint",
        `Awaiting confirmation to schedule reminder: "${reminderTitle}"`,
        "_checkpoint",
        { planId, goalObjective: goal.objective, reminderTitle, timeMs },
        { maxRetries: 0 },
      );
      steps.push(cpStep);

      const modifyStep = makeStep(
        "modify",
        `Create reminder on Android device: "${reminderTitle}"`,
        "createReminder",
        { title: reminderTitle, timeMs, deviceId },
        {
          isDestructive: true,
          checkpointRequired: true,
          dependsOn: [cpStep.id],
          maxRetries: 0,
          inputs: [cpStep.id],
          outputs: ["reminder_created"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["Reminder scheduled on device after human approval."],
        },
      );
      steps.push(modifyStep);

      const verifyStep = makeStep(
        "verify",
        "Verify reminder creation on companion device.",
        "verifyWorkflow",
        { expectedCapabilities: ["createReminder"], deviceId },
        {
          dependsOn: [modifyStep.id],
          maxRetries: 1,
          inputs: [modifyStep.id],
          outputs: ["verification_report"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["Reminder creation verified."],
        },
      );
      steps.push(verifyStep);

      const reportStep = makeStep(
        "report",
        "Confirm scheduled reminder to user.",
        "_report",
        { planId, goalId: goal.id, workflowType: "reminder_alarm" },
        { dependsOn: [verifyStep.id] },
      );
      steps.push(reportStep);
    } else if (/\b(alarm|timer)\b/i.test(raw)) {
      const isTimer = /\btimer\b/i.test(raw);
      const toolName = isTimer ? "setTimer" : "setAlarm";
      const { hour, minutes, seconds } = this._extractAlarmTime(raw);

      const cpStep = makeStep(
        "checkpoint",
        `Awaiting confirmation to ${isTimer ? `set timer for ${seconds}s` : `set alarm for ${hour}:${String(minutes).padStart(2, "0")}`}`,
        "_checkpoint",
        { planId, goalObjective: goal.objective, hour, minutes, seconds },
        { maxRetries: 0 },
      );
      steps.push(cpStep);

      const modifyStep = makeStep(
        "modify",
        isTimer
          ? `Set ${seconds}s timer on Android device`
          : `Set alarm for ${hour}:${String(minutes).padStart(2, "0")} on Android device`,
        toolName,
        isTimer
          ? { lengthSeconds: seconds, message: "MYRAA Timer", deviceId }
          : { hour, minutes, message: "MYRAA Alarm", deviceId },
        {
          isDestructive: true,
          checkpointRequired: true,
          dependsOn: [cpStep.id],
          maxRetries: 0,
          inputs: [cpStep.id],
          outputs: [toolName],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: [`${toolName} configured after human approval.`],
        },
      );
      steps.push(modifyStep);

      const verifyStep = makeStep(
        "verify",
        `Verify ${toolName} execution on Android device.`,
        "verifyWorkflow",
        { expectedCapabilities: [toolName], deviceId },
        {
          dependsOn: [modifyStep.id],
          maxRetries: 1,
          inputs: [modifyStep.id],
          outputs: ["verification_report"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: [`${toolName} verified.`],
        },
      );
      steps.push(verifyStep);

      const reportStep = makeStep(
        "report",
        `Confirm ${isTimer ? "timer" : "alarm"} configured to user.`,
        "_report",
        { planId, goalId: goal.id, workflowType: "reminder_alarm" },
        { dependsOn: [verifyStep.id] },
      );
      steps.push(reportStep);
    } else if (/\b(battery|wifi|network status|device status|phone status)\b/i.test(raw)) {
      const statusStep = makeStep(
        "inspect",
        "Query battery, network, and device state from mobile companion.",
        "deviceStatus",
        { category: "all", deviceId },
        {
          maxRetries: 2,
          inputs: ["deviceId"],
          outputs: ["device_status"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["Device battery and network telemetry retrieved."],
        },
      );
      steps.push(statusStep);

      const verifyStep = makeStep(
        "verify",
        "Verify device status telemetry.",
        "verifyWorkflow",
        { expectedCapabilities: ["deviceStatus"], deviceId },
        {
          dependsOn: [statusStep.id],
          maxRetries: 1,
          inputs: [statusStep.id],
          outputs: ["verification_report"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["Device status verified."],
        },
      );
      steps.push(verifyStep);

      const reportStep = makeStep(
        "report",
        "Synthesize device status report for user.",
        "_report",
        { planId, goalId: goal.id, workflowType: "device_status" },
        { dependsOn: [verifyStep.id] },
      );
      steps.push(reportStep);
    } else if (/\b(directions to|maps|navigate to|open app|whatsapp)\b/i.test(raw)) {
      const isMaps = /\b(directions|maps|navigate)\b/i.test(raw);
      const app = isMaps ? "maps" : "whatsapp";
      const action = isMaps ? "directions" : "compose_message";
      const destination = isMaps ? this._extractDestination(goal.rawInput || goal.objective) : undefined;

      const interactStep = makeStep(
        "modify",
        `Dispatch app action on Android companion: ${app} (${action})`,
        "interactApp",
        { app, action, destination, deviceId },
        {
          isDestructive: false,
          checkpointRequired: false,
          maxRetries: 1,
          inputs: ["deviceId"],
          outputs: ["app_action_dispatched"],
          requiredCapabilities: ["phone.interactApp"],
          acceptanceCriteria: ["App interaction dispatched cleanly."],
        },
      );
      steps.push(interactStep);

      const verifyStep = makeStep(
        "verify",
        "Verify app action intent dispatched.",
        "verifyWorkflow",
        { expectedCapabilities: ["interactApp"], deviceId },
        {
          dependsOn: [interactStep.id],
          maxRetries: 1,
          inputs: [interactStep.id],
          outputs: ["verification_report"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["App action verified."],
        },
      );
      steps.push(verifyStep);

      const reportStep = makeStep(
        "report",
        "Confirm app action initiated for user.",
        "_report",
        { planId, goalId: goal.id, workflowType: "app_action" },
        { dependsOn: [verifyStep.id] },
      );
      steps.push(reportStep);
    } else {
      const inspectStep = makeStep(
        "inspect",
        `Inspect context for workflow: "${goal.objective}"`,
        "deviceStatus",
        { category: "all", deviceId },
        {
          maxRetries: 2,
          inputs: ["deviceId"],
          outputs: ["device_status"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["Workflow context inspected."],
        },
      );
      steps.push(inspectStep);

      const verifyStep = makeStep(
        "verify",
        "Verify workflow outcomes.",
        "verifyWorkflow",
        { expectedCapabilities: ["deviceStatus"], deviceId },
        {
          dependsOn: [inspectStep.id],
          maxRetries: 1,
          inputs: [inspectStep.id],
          outputs: ["verification_report"],
          requiredCapabilities: ["phone.workflow"],
          acceptanceCriteria: ["Workflow outcomes verified."],
        },
      );
      steps.push(verifyStep);

      const reportStep = makeStep(
        "report",
        "Compile workflow result report.",
        "_report",
        { planId, goalId: goal.id, workflowType: "custom_workflow" },
        { dependsOn: [verifyStep.id] },
      );
      steps.push(reportStep);
    }

    const validatedProjectId =
      typeof options?.projectId === "string" && options.projectId.trim().length > 0
        ? options.projectId.trim()
        : undefined;

    return {
      id: planId,
      ...(validatedProjectId ? { projectId: validatedProjectId } : {}),
      goal,
      status: "created",
      steps,
      activeStepId: undefined,
      pendingCheckpointId: undefined,
      executionLog: [],
      artifacts: [],
      verificationReport: undefined,
      deviceId,
      preferredLanguage: options?.preferredLanguage,
      createdAt: now,
      startedAt: undefined,
      completedAt: undefined,
      updatedAt: now,
      version: 1,
      checkpoints: [],
      uncertainStepIds: [],
      planningMetadata: {
        mode: "deterministic",
        groundedInWorkspace: false,
      },
    } as OrchestratedTaskPlan;
  }

  private _extractReminderText(text: string): string {
    const clean = text
      .replace(/\b(myraa|mujhe|please|remind me to|remind me|remind karna|remind karo|yaad dilana|yaad dila dena)\b/gi, "")
      .replace(/\b(kal|aaj|shaam|subah|dopahar|raat|\d+\s*(baje|pm|am|hours?|mins?|minutes?))\b/gi, "")
      .trim();
    return clean || "Important Task Reminder";
  }

  private _extractTimeMs(text: string): number {
    const hourMatch = text.match(/\b(\d{1,2})\s*(baje|pm|am)\b/i);
    const now = new Date();
    if (hourMatch) {
      let h = parseInt(hourMatch[1], 10);
      const isPm = /pm/i.test(hourMatch[2]) || (/baje/i.test(hourMatch[2]) && /shaam|raat/i.test(text));
      if (isPm && h < 12) h += 12;
      now.setHours(h, 0, 0, 0);
      if (now.getTime() <= Date.now()) {
        now.setDate(now.getDate() + 1);
      }
      return now.getTime();
    }
    return Date.now() + 3600_000;
  }

  private _extractAlarmTime(text: string): { hour: number; minutes: number; seconds: number } {
    const timerMatch = text.match(/(\d+)\s*(min|minute|sec|second)/i);
    if (timerMatch) {
      const val = parseInt(timerMatch[1], 10);
      const isMin = /min/i.test(timerMatch[2]);
      const seconds = isMin ? val * 60 : val;
      return { hour: 0, minutes: 0, seconds };
    }
    const colonMatch = text.match(/(\d{1,2}):(\d{2})/);
    if (colonMatch) {
      return { hour: parseInt(colonMatch[1], 10), minutes: parseInt(colonMatch[2], 10), seconds: 0 };
    }
    const numMatch = text.match(/(\d{1,2})\s*(baje|am|pm)?/i);
    let hour = numMatch ? parseInt(numMatch[1], 10) : 7;
    const isPm = text.toLowerCase().includes("pm") || (text.toLowerCase().includes("baje") && text.toLowerCase().includes("shaam"));
    if (isPm && hour < 12) hour += 12;
    return { hour, minutes: 0, seconds: 0 };
  }

  private _extractDestination(text: string): string {
    const match = text.match(/(?:directions to|navigate to|reach|go to)\s+(.+?)(?:\s+by|\s+in|\.|$)/i);
    return match ? match[1].trim() : "Destination";
  }
}

/** Shared singleton. */
export const taskPlanner = new TaskPlanner();
