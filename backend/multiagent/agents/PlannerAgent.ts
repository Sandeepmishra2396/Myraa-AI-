/**
 * MYRAA — Phase 22 + Phase 17.5: Multi-Agent Brain
 * PlannerAgent
 *
 * Responsibilities:
 *   - Understand the goal semantically via GoalParser and decompose into DAG subtasks.
 *   - Map accurate dependency graphs between subtasks.
 *   - Identify required capabilities and specialist agents.
 *   - Process Critic `revisionFeedback` deterministically to repair missing steps,
 *     dependency cycles/order, approval flags, and verification criteria.
 *   - INVARIANT: Planner NEVER executes actions directly!
 */

import type {
  AgentResult,
  MultiAgentExecutionPlan,
  MultiAgentSubtask,
  AgentRole,
} from "../MultiAgentTypes.ts";
import { multiAgentContextManager } from "../MultiAgentContextManager.ts";
import { goalParser } from "../../planner/GoalParser.ts";

function sanitizeSubtaskDag(subtasks: MultiAgentSubtask[]): MultiAgentSubtask[] {
  const seen = new Set<string>();
  const deduped: MultiAgentSubtask[] = [];
  for (const st of subtasks) {
    if (seen.has(st.id)) continue;
    seen.add(st.id);
    deduped.push({
      ...st,
      dependencies: Array.isArray(st.dependencies) ? [...st.dependencies] : [],
    });
  }

  const validIds = new Set(deduped.map((s) => s.id));
  const indexMap = new Map<string, number>();
  deduped.forEach((s, idx) => indexMap.set(s.id, idx));

  // Remove self-dependencies, unknown IDs, and backward dependencies so DAG is guaranteed acyclic
  return deduped.map((st, idx) => {
    const cleanDeps: string[] = [];
    const depSeen = new Set<string>();
    for (const dep of st.dependencies) {
      if (dep === st.id || !validIds.has(dep) || depSeen.has(dep)) continue;
      const depIdx = indexMap.get(dep) ?? -1;
      if (depIdx >= 0 && depIdx < idx) {
        depSeen.add(dep);
        cleanDeps.push(dep);
      }
    }
    return {
      ...st,
      dependencies: cleanDeps,
    };
  });
}

export class PlannerAgent {
  public readonly role: AgentRole = "planner";

  /**
   * Plans the execution for a given user goal and incorporates Critic `revisionFeedback`
   * across bounded revision cycles.
   */
  public async plan(
    goal: string,
    context: Record<string, unknown>,
    revisionFeedback?: string[],
    now = Date.now(),
  ): Promise<AgentResult<MultiAgentExecutionPlan>> {
    const scopedContext = multiAgentContextManager.prepareScopedContext("planner", {
      ...context,
      goal,
    });

    const parsedGoal = goalParser.parse(goal);
    const lower = goal.toLowerCase();
    const feedbackList = Array.isArray(revisionFeedback)
      ? revisionFeedback.filter((f) => typeof f === "string" && f.trim().length > 0)
      : [];
    const feedbackCombined = feedbackList.join(" \n ").toLowerCase();
    const previousPlan = context.previousPlan as MultiAgentExecutionPlan | undefined;

    let subtasks: MultiAgentSubtask[] = [];
    const requiredAgents: AgentRole[] = ["planner"];

    // ── 1. Decompose Goal into Subtasks ──────────────────────────────────────
    if (
      /\b(research|compare|documentation|find out|search)\b/i.test(lower) ||
      /\b(research|citation|documentation|ground)\b/i.test(feedbackCombined)
    ) {
      requiredAgents.push("researcher");
      subtasks.push({
        id: "task_research_1",
        description: `Research documentation and best practices for '${goal}'`,
        assignedAgent: "researcher",
        dependencies: [],
        status: "PENDING",
        expectedOutcome: "Sourced technical findings and verifiable citations",
        isStateChanging: false,
      });
    }

    if (
      /\b(code|build|bug|error|ts\d+|syntax|fix|improve|inspect|refactor|feature|test)\b/i.test(lower) ||
      /\b(coder|patch|diff|diagnosis|analysis)\b/i.test(feedbackCombined)
    ) {
      requiredAgents.push("coder");
      const coderDeps = subtasks.map((s) => s.id);
      subtasks.push({
        id: "task_code_analysis_1",
        description: `Inspect code, ground target files (${parsedGoal.scope.targetFiles.join(", ") || "workspace"}), and prepare diff for '${goal}'`,
        assignedAgent: "coder",
        dependencies: coderDeps,
        status: "PENDING",
        expectedOutcome: "Diagnosed root cause grounded in workspace code with concrete proposedPatch",
        isStateChanging: false, // Preparation is read-only
      });
    }

    if (subtasks.length > 0) {
      requiredAgents.push("critic");
      const criticDeps = subtasks.map((s) => s.id);
      subtasks.push({
        id: "task_critique_1",
        description: "Critically review proposed plan, DAG dependencies, security boundaries, and specialist solutions",
        assignedAgent: "critic",
        dependencies: criticDeps,
        status: "PENDING",
        expectedOutcome: "Critic approval or structured revision feedback",
        isStateChanging: false,
      });
    }

    const isExecutionRequired =
      /\b(fix|apply|modify|edit|build|run|install|update|refactor|implement|create|theek karo)\b/i.test(lower) &&
      !(parsedGoal.constraints || []).includes("read_only_no_modifications");

    if (isExecutionRequired) {
      requiredAgents.push("executor", "verifier");
      const critiqueDep = subtasks.some((s) => s.id === "task_critique_1") ? ["task_critique_1"] : [];
      if (critiqueDep.length === 0) {
        requiredAgents.push("critic");
        const preDeps = subtasks.map((s) => s.id);
        subtasks.push({
          id: "task_critique_1",
          description: "Critically review plan safety boundaries before execution",
          assignedAgent: "critic",
          dependencies: preDeps,
          status: "PENDING",
          expectedOutcome: "Critic approval before state-changing execution",
          isStateChanging: false,
        });
      }

      subtasks.push({
        id: "task_execute_1",
        description: "Execute approved actions through Security Gate and ToolExecutionFirewall",
        assignedAgent: "executor",
        dependencies: ["task_critique_1"],
        status: "PENDING",
        expectedOutcome: "Action executed with captured process output and exit code 0",
        isStateChanging: true,
      });

      subtasks.push({
        id: "task_verify_1",
        description: "Verify execution exit codes, workspace diffs, and EngineeringRunner results",
        assignedAgent: "verifier",
        dependencies: ["task_execute_1"],
        status: "PENDING",
        expectedOutcome: "Objective evidence-based verification report (verified: true, exitCode: 0)",
        isStateChanging: false,
      });
    }

    // Fallback informational subtask if nothing else matched
    if (subtasks.length === 0) {
      requiredAgents.push("researcher");
      subtasks.push({
        id: "task_info_1",
        description: `Fulfill informational query: '${goal}'`,
        assignedAgent: "researcher",
        dependencies: [],
        status: "PENDING",
        expectedOutcome: "Direct verified informational answer",
        isStateChanging: false,
      });
    }

    // ── 2. Apply Targeted Critic Revision Feedback ───────────────────────────
    const appliedRevisions: string[] = [];

    if (feedbackList.length > 0) {
      // Repair missing Verifier step or verification criteria
      if (/\b(verifier|verification|exit code|post-execution|test|criteria|expectedoutcome)\b/i.test(feedbackCombined)) {
        if (!subtasks.some((s) => s.assignedAgent === "verifier")) {
          if (!requiredAgents.includes("verifier")) requiredAgents.push("verifier");
          const execNode = subtasks.find((s) => s.assignedAgent === "executor");
          const deps = execNode ? [execNode.id] : subtasks.slice(-1).map((s) => s.id);
          subtasks.push({
            id: "task_verify_1",
            description: "Post-execution Verifier step checking build, lint, and test exit codes",
            assignedAgent: "verifier",
            dependencies: deps,
            status: "PENDING",
            expectedOutcome: "Objective evidence-based verification report with exit code verification",
            isStateChanging: false,
          });
          appliedRevisions.push("Added missing post-execution Verifier subtask");
        }
        // Repair any empty or placeholder expectedOutcome values
        for (const st of subtasks) {
          if (!st.expectedOutcome || st.expectedOutcome.trim().length < 6) {
            st.expectedOutcome = `Verified completion criteria for '${st.description}'`;
          }
        }
        appliedRevisions.push("Ensured concrete expectedOutcome verification criteria on all subtasks");
      }

      // Repair missing Critique step before Executor
      if (/\b(critic|dependency|dependencies|cycle|self-dependency|order)\b/i.test(feedbackCombined)) {
        if (!subtasks.some((s) => s.id === "task_critique_1")) {
          if (!requiredAgents.includes("critic")) requiredAgents.push("critic");
          const preIds = subtasks
            .filter((s) => s.assignedAgent === "researcher" || s.assignedAgent === "coder")
            .map((s) => s.id);
          const execIdx = subtasks.findIndex((s) => s.assignedAgent === "executor");
          const critiqueSubtask: MultiAgentSubtask = {
            id: "task_critique_1",
            description: "Critically review dependencies, safety boundaries, and verification coverage",
            assignedAgent: "critic",
            dependencies: preIds,
            status: "PENDING",
            expectedOutcome: "Critic approval of DAG dependencies and safety boundaries",
            isStateChanging: false,
          };
          if (execIdx >= 0) {
            subtasks.splice(execIdx, 0, critiqueSubtask);
          } else {
            subtasks.push(critiqueSubtask);
          }
        }
        const execTask = subtasks.find((s) => s.assignedAgent === "executor");
        if (execTask && !execTask.dependencies.includes("task_critique_1")) {
          execTask.dependencies.push("task_critique_1");
        }
        const verifTask = subtasks.find((s) => s.assignedAgent === "verifier");
        if (execTask && verifTask && !verifTask.dependencies.includes(execTask.id)) {
          verifTask.dependencies.push(execTask.id);
        }
        appliedRevisions.push("Repaired DAG subtask dependencies and ordering");
      }

      // Repair missing specialist context if Critic flagged unsupported claims or missing coder/researcher
      if (/\b(proposedpatch|concrete|unsupported)\b/i.test(feedbackCombined)) {
        if (!subtasks.some((s) => s.assignedAgent === "coder")) {
          if (!requiredAgents.includes("coder")) requiredAgents.push("coder");
          const coderTask: MultiAgentSubtask = {
            id: "task_code_analysis_1",
            description: `Produce grounded diagnosis and concrete unified diff patch for '${goal}'`,
            assignedAgent: "coder",
            dependencies: subtasks.some((s) => s.id === "task_research_1") ? ["task_research_1"] : [],
            status: "PENDING",
            expectedOutcome: "Concrete proposedPatch diff verified before execution",
            isStateChanging: false,
          };
          subtasks.unshift(coderTask);
        }
        appliedRevisions.push("Grounded Coder analysis prerequisite for patch generation");
      }

      if (/\b(confirmation|requiresuserapproval|human approval)\b/i.test(feedbackCombined)) {
        appliedRevisions.push("Enforced requiresUserApproval: true for state-changing actions");
      }
    }

    // Guarantee valid acyclic subtask ordering and unique agent list
    subtasks = sanitizeSubtaskDag(subtasks);
    const dedupedAgents = [...new Set(requiredAgents)] as AgentRole[];

    const isStateChanging = subtasks.some((s) => s.isStateChanging);
    const requiresUserApproval =
      isStateChanging || /\b(confirmation|requiresuserapproval|human approval)\b/i.test(feedbackCombined);
    const revisionCount = previousPlan
      ? (previousPlan.revisionCount ?? 0) + 1
      : feedbackList.length > 0
      ? 1
      : 0;
    const planId = `plan_${now}_${Math.random().toString(36).slice(2, 7)}`;

    const executionPlan: MultiAgentExecutionPlan = {
      planId,
      goal,
      subtasks,
      requiredAgents: dedupedAgents,
      revisionCount,
      isCriticApproved: false,
      requiresUserApproval,
      riskLevel: parsedGoal.priority === "critical" && isStateChanging ? "HIGH" : isStateChanging ? "MEDIUM" : "LOW",
      explanation:
        feedbackList.length > 0
          ? `Revised plan (cycle ${revisionCount}) addressing critic feedback [${feedbackList.join("; ")}]` +
            (appliedRevisions.length > 0 ? ` — Applied: ${appliedRevisions.join(", ")}` : "")
          : `Generated ${subtasks.length}-step ${parsedGoal.complexity || "structured"} execution plan for '${goal}'`,
    };

    return {
      agentId: "planner",
      taskId: planId,
      timestamp: now,
      inputContext: scopedContext,
      objective: `Decompose '${goal}' into structured, dependency-ordered subtasks`,
      result: executionPlan,
      evidence: [
        `Identified ${subtasks.length} subtasks with ${dedupedAgents.length} assigned agents (complexity: ${parsedGoal.complexity}).`,
        ...(appliedRevisions.length > 0 ? [`Revisions applied: ${appliedRevisions.join("; ")}`] : []),
        isStateChanging
          ? "State-changing operations flagged: out-of-band human approval strictly required."
          : "All subtasks are read-only.",
      ],
      confidence: "HIGH",
      confidenceScore: 0.95,
      riskLevel: executionPlan.riskLevel,
      proposedActions: [],
      dependencies: [],
      status: "SUCCESS",
      provenance: {
        agent: "PlannerAgent",
        version: "17.5.0",
        timestamp: now,
      },
    };
  }
}

export const plannerAgent = new PlannerAgent();
