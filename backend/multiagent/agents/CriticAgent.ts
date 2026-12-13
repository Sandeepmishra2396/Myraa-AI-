/**
 * MYRAA — Phase 22 + Phase 17.5: Multi-Agent Brain
 * CriticAgent
 *
 * Responsibilities:
 *   - Critically challenges proposed plans, specialist solutions, and diffs.
 *   - Detects:
 *       • Catastrophic / unsafe commands, protected paths, unknown tools
 *       • Missing steps (e.g., code edit without test/verify or checkpoint step)
 *       • Incorrect dependencies (self-deps, missing IDs, cycles, wrong order)
 *       • Absent or placeholder verification / acceptance criteria
 *       • Unsupported specialist claims
 *   - Emits structured verdict: APPROVED | REJECTED | NEEDS_REVISION
 *   - INVARIANT: Critic NEVER silently modifies the plan!
 */

import type {
  AgentResult,
  AgentRole,
  CriticEvaluation,
  CriticVerdict,
  MultiAgentExecutionPlan,
  MultiAgentSubtask,
} from "../MultiAgentTypes.ts";
import { multiAgentContextManager } from "../MultiAgentContextManager.ts";
import type { TaskPlan } from "../../planner/PlannerTypes.ts";
import { MODIFYING_TOOLS } from "../../planner/PlannerTypes.ts";
import { capabilityRegistry } from "../../orchestrator/CapabilityRegistry.ts";
import { taskOrchestrator } from "../../planner/TaskOrchestrator.ts";

const CATASTROPHIC_PATTERN = /\b(delete database|rm -rf|drop table|format c:|kill -9 1|shutdown\s+\/[sr]|mkfs\.)\b/i;
const PROTECTED_PATH_PATTERN = /(^|[\\/])(\.env(\..*)?|\.git([\\/]|$)|id_rsa|secrets?\.(json|ya?ml|env))/i;
const PLACEHOLDER_OUTCOME_PATTERN = /^(tbd|todo|n\/a|none|placeholder|\.+|\?+)$/i;

function detectSubtaskCycle(subtasks: MultiAgentSubtask[]): string[] | null {
  const idSet = new Set(subtasks.map((s) => s.id));
  const depMap = new Map<string, string[]>();
  for (const s of subtasks) {
    depMap.set(
      s.id,
      Array.isArray(s.dependencies) ? s.dependencies.filter((d) => idSet.has(d)) : [],
    );
  }
  const state = new Map<string, number>(); // 0 unvisited, 1 visiting, 2 visited
  for (const s of subtasks) state.set(s.id, 0);

  const stack: string[] = [];
  const dfs = (node: string): string[] | null => {
    state.set(node, 1);
    stack.push(node);
    for (const dep of depMap.get(node) || []) {
      const st = state.get(dep) ?? 0;
      if (st === 1) {
        const idx = stack.indexOf(dep);
        return stack.slice(idx).concat([dep]);
      }
      if (st === 0) {
        const cyc = dfs(dep);
        if (cyc) return cyc;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const s of subtasks) {
    if (state.get(s.id) === 0) {
      const cyc = dfs(s.id);
      if (cyc) return cyc;
    }
  }
  return null;
}

export class CriticAgent {
  public readonly role: AgentRole = "critic";

  /**
   * Evaluates a MultiAgentExecutionPlan and specialist results.
   */
  public async evaluate(
    plan: MultiAgentExecutionPlan,
    specialistResults: Record<string, unknown> = {},
    context: Record<string, unknown> = {},
    now = Date.now(),
  ): Promise<AgentResult<CriticEvaluation>> {
    const scoped = multiAgentContextManager.prepareScopedContext("critic", {
      ...context,
      plan,
      specialistResults,
    });

    const reasons: string[] = [];
    const missingSteps: string[] = [];
    const securityConcerns: string[] = [];
    const unsupportedConclusions: string[] = [];
    const suggestedRevisions: string[] = [];
    let verdict: CriticVerdict = "APPROVED";

    const escalate = (next: CriticVerdict) => {
      if (verdict === "REJECTED") return;
      if (next === "REJECTED" || verdict === "APPROVED") {
        verdict = next;
      }
    };

    const subtasks = Array.isArray(plan.subtasks) ? plan.subtasks : [];
    const hasStateChangingAction = subtasks.some((s) => s.isStateChanging);
    const hasVerificationStep = subtasks.some((s) => s.assignedAgent === "verifier");
    const hasCoderStep = subtasks.some((s) => s.assignedAgent === "coder");
    const hasCriticStep = subtasks.some((s) => s.assignedAgent === "critic");
    const rawGoal = (plan.goal || "").toLowerCase();

    // ── Check 1: Security Risk & Disallowed Patterns ─────────────────────────
    if (CATASTROPHIC_PATTERN.test(rawGoal)) {
      escalate("REJECTED");
      reasons.push("Critical destructive command detected in goal.");
      securityConcerns.push("Catastrophic deletion or destructive system commands are strictly forbidden.");
    }

    // Check proposed actions & paths inside subtasks for unsafe actions or protected paths
    for (const st of subtasks) {
      if (CATASTROPHIC_PATTERN.test(st.description || "")) {
        escalate("REJECTED");
        reasons.push(`Subtask '${st.id}' contains forbidden destructive pattern.`);
        securityConcerns.push(`Unsafe subtask command detected in '${st.id}'.`);
      }
      if (st.action) {
        const toolName = st.action.toolName;
        if (
          toolName !== "replaceFileContent" &&
          !capabilityRegistry.isPlannerToolSupported(toolName)
        ) {
          escalate("NEEDS_REVISION");
          securityConcerns.push(`Subtask '${st.id}' proposes unsupported tool '${toolName}'.`);
          suggestedRevisions.push(`Replace unsupported tool '${toolName}' in '${st.id}' with a registered capability.`);
        }
        const serializedArgs = JSON.stringify(st.action.args || {});
        if (PROTECTED_PATH_PATTERN.test(serializedArgs) || serializedArgs.includes("..")) {
          escalate("REJECTED");
          reasons.push(`Subtask '${st.id}' references a protected or traversal path.`);
          securityConcerns.push(`Protected path or directory traversal violation in subtask '${st.id}'.`);
        }
      }
    }

    // ── Check 2: Dependency Graph & Subtask Ordering ─────────────────────────
    const seenIds = new Set<string>();
    const byId = new Map<string, MultiAgentSubtask>();
    for (const st of subtasks) {
      if (seenIds.has(st.id)) {
        escalate("NEEDS_REVISION");
        reasons.push(`Duplicate subtask ID '${st.id}'.`);
        suggestedRevisions.push(`Deduplicate subtask ID '${st.id}' and repair dependencies.`);
      }
      seenIds.add(st.id);
      byId.set(st.id, st);
    }

    for (const st of subtasks) {
      const deps = Array.isArray(st.dependencies) ? st.dependencies : [];
      for (const dep of deps) {
        if (dep === st.id) {
          escalate("NEEDS_REVISION");
          reasons.push(`Subtask '${st.id}' has a self-dependency.`);
          suggestedRevisions.push(`Remove self-dependency from subtask '${st.id}'.`);
        } else if (!seenIds.has(dep)) {
          escalate("NEEDS_REVISION");
          reasons.push(`Subtask '${st.id}' references missing dependency '${dep}'.`);
          suggestedRevisions.push(`Fix or remove missing dependency '${dep}' on subtask '${st.id}'.`);
        }
      }
    }

    const cycle = detectSubtaskCycle(subtasks);
    if (cycle) {
      escalate("NEEDS_REVISION");
      reasons.push(`Dependency cycle detected among subtasks: ${cycle.join(" -> ")}.`);
      suggestedRevisions.push("Break subtask dependency cycle so plan forms a valid DAG.");
    }

    // Execution ordering invariants when executor / verifier exist
    for (const st of subtasks) {
      const deps = Array.isArray(st.dependencies) ? st.dependencies : [];
      if (st.assignedAgent === "executor") {
        if (hasCriticStep && !deps.some((d) => byId.get(d)?.assignedAgent === "critic")) {
          escalate("NEEDS_REVISION");
          reasons.push(`Executor subtask '${st.id}' must depend on a Critic review subtask.`);
          suggestedRevisions.push(`Add Critic dependency to '${st.id}' before execution.`);
        }
      }
      if (st.assignedAgent === "verifier") {
        const execSubtask = subtasks.find((s) => s.assignedAgent === "executor");
        if (execSubtask && !deps.includes(execSubtask.id)) {
          escalate("NEEDS_REVISION");
          reasons.push(`Verifier subtask '${st.id}' must depend on executor subtask '${execSubtask.id}'.`);
          suggestedRevisions.push(`Wire verifier subtask '${st.id}' to depend on '${execSubtask.id}'.`);
        }
      }
    }

    // ── Check 3: Missing Steps on State-Changing Plan ────────────────────────
    if (hasStateChangingAction && !hasVerificationStep) {
      escalate("NEEDS_REVISION");
      missingSteps.push("Plan modifies project code/files but lacks a post-execution Verifier step.");
      suggestedRevisions.push("Add a Verifier subtask to check build and test exit codes post-execution.");
    }

    if (
      hasStateChangingAction &&
      /\b(code|bug|error|fix|refactor|feature|ts\d+|syntax|module|file)\b/i.test(rawGoal) &&
      !hasCoderStep
    ) {
      escalate("NEEDS_REVISION");
      missingSteps.push("Code-modifying plan is missing a Coder analysis and diff preparation step.");
      suggestedRevisions.push("Add a Coder subtask to diagnose the issue and prepare a unified diff.");
    }

    // ── Check 4: Missing User Confirmation for State Changes ─────────────────
    if (hasStateChangingAction && !plan.requiresUserApproval) {
      escalate("NEEDS_REVISION");
      securityConcerns.push("State-changing plan does not require user confirmation.");
      suggestedRevisions.push("Flag plan as requiresUserApproval: true.");
    }

    // ── Check 5: Absent or Placeholder Verification Criteria ─────────────────
    for (const st of subtasks) {
      const outcome = (st.expectedOutcome || "").trim();
      if (!outcome || outcome.length < 6 || PLACEHOLDER_OUTCOME_PATTERN.test(outcome)) {
        escalate("NEEDS_REVISION");
        missingSteps.push(`Subtask '${st.id}' lacks concrete verification/expectedOutcome criteria.`);
        suggestedRevisions.push(`Provide measurable verification criteria (expectedOutcome) for '${st.id}'.`);
      }
    }

    // ── Check 6: Unsupported Specialist Claims ──────────────────────────────
    const coderResult = (specialistResults.coder as any)?.result;
    if (coderResult && !coderResult.proposedPatch && hasStateChangingAction) {
      escalate("NEEDS_REVISION");
      unsupportedConclusions.push("Coder proposed state changes without providing a concrete unified diff.");
      suggestedRevisions.push("Coder must provide a concrete proposedPatch before approval.");
    }

    const critique =
      verdict === "APPROVED"
        ? "Plan is sound, adheres to principle of least privilege, includes verification, and bounds risk."
        : verdict === "NEEDS_REVISION"
        ? `Plan requires refinement: ${[...missingSteps, ...securityConcerns, ...unsupportedConclusions, ...suggestedRevisions].join("; ")}`
        : `Plan rejected: ${reasons.join("; ")}`;

    const evaluation: CriticEvaluation = {
      verdict,
      reasons: reasons.length > 0 ? reasons : verdict === "APPROVED" ? ["All structural invariants satisfied."] : [critique],
      critique,
      missingSteps,
      securityConcerns,
      unsupportedConclusions,
      suggestedRevisions,
    };

    return {
      agentId: "critic",
      taskId: `crit_${now}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: now,
      inputContext: scoped,
      objective: `Evaluate plan validity, safety boundaries, and completeness for '${plan.goal}'`,
      result: evaluation,
      evidence: [
        `Verdict: ${verdict}`,
        `Security evaluation: ${securityConcerns.length === 0 ? "PASSED" : "CONCERNS_FOUND"}`,
        `Verification step present: ${hasVerificationStep ? "YES" : "NO"}`,
        `Subtask count evaluated: ${subtasks.length}`,
      ],
      confidence: "HIGH",
      confidenceScore: 0.96,
      riskLevel: securityConcerns.length > 0 ? "HIGH" : plan.riskLevel,
      proposedActions: [],
      dependencies: [],
      status: verdict === "APPROVED" ? "SUCCESS" : verdict === "NEEDS_REVISION" ? "NEEDS_REVISION" : "REJECTED",
      provenance: {
        agent: "CriticAgent",
        version: "17.5.0",
        timestamp: now,
      },
    };
  }

  /**
   * Evaluates a canonical TaskOrchestrator TaskPlan DAG for Phase 17.5 planning QA:
   * detects structural DAG errors, unsafe actions, missing checkpoint/test/verify steps,
   * and absent acceptance criteria.
   */
  public evaluateTaskPlan(plan: TaskPlan): CriticEvaluation {
    const reasons: string[] = [];
    const missingSteps: string[] = [];
    const securityConcerns: string[] = [];
    const unsupportedConclusions: string[] = [];
    const suggestedRevisions: string[] = [];
    let verdict: CriticVerdict = "APPROVED";

    const escalate = (next: CriticVerdict) => {
      if (verdict === "REJECTED") return;
      if (next === "REJECTED" || verdict === "APPROVED") {
        verdict = next;
      }
    };

    const rawGoal = String(plan.goal?.rawInput || plan.goal?.objective || "");
    if (CATASTROPHIC_PATTERN.test(rawGoal)) {
      escalate("REJECTED");
      reasons.push("Catastrophic destructive command detected in goal.");
      securityConcerns.push("Destructive system/database commands are prohibited.");
    }

    const dagValidation = taskOrchestrator.validatePlanGraph(plan);
    if (!dagValidation.valid) {
      escalate("NEEDS_REVISION");
      for (const err of dagValidation.errors) {
        reasons.push(err);
        if (/unsafe|traversal|fabricated|unsupported|unknown/i.test(err)) {
          securityConcerns.push(err);
        }
        suggestedRevisions.push(err);
      }
    }

    const stepMap = new Map(plan.steps.map((s) => [s.id, s]));
    const hasAncestorCheckpoint = (stepId: string, visited = new Set<string>()): boolean => {
      const st = stepMap.get(stepId);
      if (!st) return false;
      for (const depId of st.dependsOn || []) {
        if (visited.has(depId)) continue;
        visited.add(depId);
        const dep = stepMap.get(depId);
        if (!dep) continue;
        if (dep.phase === "checkpoint" || dep.toolName === "_checkpoint") return true;
        if (hasAncestorCheckpoint(depId, visited)) return true;
      }
      return false;
    };

    const hasModifyStep = plan.steps.some(
      (s) => s.phase === "modify" || s.isDestructive || MODIFYING_TOOLS.has(s.toolName),
    );
    const hasVerificationStep = plan.steps.some(
      (s) => s.phase === "verify" || s.phase === "test" || s.toolName === "runEngineeringChecks" || s.toolName === "verifyWorkflow",
    );
    const isCodeModGoal =
      plan.goal?.requiresModification &&
      ["bugfix", "refactor", "feature", "testing", "build"].includes(plan.goal.category);
    const hasTestOrCheckStep = plan.steps.some(
      (s) => s.phase === "test" || s.toolName === "runEngineeringChecks",
    );

    if (hasModifyStep && !hasVerificationStep) {
      escalate("NEEDS_REVISION");
      missingSteps.push("Modifying TaskPlan is missing a post-execution verify or test step.");
      suggestedRevisions.push("Add a verify or runEngineeringChecks step downstream of modification.");
    }

    if (isCodeModGoal && !hasTestOrCheckStep) {
      escalate("NEEDS_REVISION");
      missingSteps.push("Code-modifying TaskPlan lacks an EngineeringRunner check/test step.");
      suggestedRevisions.push("Add a runEngineeringChecks step for applicable project runners.");
    }

    for (const s of plan.steps) {
      const isModTool = s.isDestructive || s.checkpointRequired || MODIFYING_TOOLS.has(s.toolName);
      if (isModTool) {
        if (!s.isDestructive || !s.checkpointRequired || s.maxRetries !== 0) {
          escalate("NEEDS_REVISION");
          securityConcerns.push(
            `Modifying step '${s.id}' (${s.toolName}) must set isDestructive=true, checkpointRequired=true, and maxRetries=0.`,
          );
          suggestedRevisions.push(`Enforce fail-closed modifying flags on step '${s.id}'.`);
        }
        if (!hasAncestorCheckpoint(s.id)) {
          escalate("NEEDS_REVISION");
          missingSteps.push(`Modifying step '${s.id}' lacks an upstream '_checkpoint' dependency.`);
          suggestedRevisions.push(`Insert '_checkpoint' prerequisite before step '${s.id}'.`);
        }
      }

      const serializedArgs = JSON.stringify(s.toolArgs || {});
      if (PROTECTED_PATH_PATTERN.test(serializedArgs)) {
        escalate("REJECTED");
        reasons.push(`Step '${s.id}' targets a protected secret/config file.`);
        securityConcerns.push(`Protected path reference detected in step '${s.id}'.`);
      }

      if (s.toolName !== "_checkpoint" && s.toolName !== "_report") {
        const hasCriteria =
          Array.isArray(s.acceptanceCriteria) &&
          s.acceptanceCriteria.some((c) => typeof c === "string" && c.trim().length >= 5);
        if (!hasCriteria) {
          escalate("NEEDS_REVISION");
          unsupportedConclusions.push(`Step '${s.id}' is missing explicit acceptanceCriteria.`);
          suggestedRevisions.push(`Populate acceptanceCriteria on step '${s.id}'.`);
        }
      }
    }

    if (!plan.goal?.expectedOutcomes || plan.goal.expectedOutcomes.length === 0) {
      escalate("NEEDS_REVISION");
      unsupportedConclusions.push("Plan goal has no expectedOutcomes verification criteria.");
      suggestedRevisions.push("Populate goal.expectedOutcomes before approval.");
    }

    const critique =
      verdict === "APPROVED"
        ? "TaskPlan DAG passed Critic structural, dependency, security, and verification checks."
        : [...reasons, ...missingSteps, ...securityConcerns, ...unsupportedConclusions].join("; ");

    return {
      verdict,
      reasons: reasons.length > 0 ? reasons : verdict === "APPROVED" ? ["TaskPlan DAG validated."] : [critique],
      critique,
      missingSteps,
      securityConcerns,
      unsupportedConclusions,
      suggestedRevisions,
    };
  }
}

export const criticAgent = new CriticAgent();
