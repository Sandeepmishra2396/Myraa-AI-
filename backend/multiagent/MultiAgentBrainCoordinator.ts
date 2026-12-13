/**
 * MYRAA — Phase 22: Multi-Agent Brain
 * MultiAgentBrainCoordinator
 *
 * Master Orchestrator for the Multi-Agent Brain architecture:
 *   - Coordinates AgentRouter, Planner, Researcher, Coder, Critic, Executor, and Verifier.
 *   - Strictly maintains the non-agent Security Policy Gate above all agents.
 *   - Supports cancellation, timeouts, parallel specialist execution, and trace logging.
 *   - Integrates with Phase 18 Personal Brain, Phase 19 Context Fusion,
 *     Phase 20 Natural Conversation, and Phase 21 Predictive Engine.
 */

import type {
  AgentResult,
  AgentRole,
  MultiAgentOrchestrationRequest,
  MultiAgentOrchestrationResult,
  MultiAgentProposedAction,
  SanitizedAgentTrace,
} from "./MultiAgentTypes.ts";
import { agentRouter, AgentRouter } from "./AgentRouter.ts";
import { multiAgentCriticLoop, MultiAgentCriticLoop } from "./MultiAgentCriticLoop.ts";
import { multiAgentSecurityGate, MultiAgentSecurityGate } from "./MultiAgentSecurityGate.ts";
import { researcherAgent, ResearcherAgent } from "./agents/ResearcherAgent.ts";
import { coderAgent, CoderAgent } from "./agents/CoderAgent.ts";
import { executorAgent, ExecutorAgent } from "./agents/ExecutorAgent.ts";
import { verifierAgent, VerifierAgent } from "./agents/VerifierAgent.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { goalParser } from "../planner/GoalParser.ts";
import { hashArgs } from "../planner/CheckpointManager.ts";
import { planStore } from "../planner/PlanStore.ts";
import { taskOrchestrator, type OrchestratedTaskPlan } from "../planner/TaskOrchestrator.ts";
import type { PlanStep } from "../planner/PlannerTypes.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";

export class MultiAgentBrainCoordinator {
  private _router: AgentRouter;
  private _criticLoop: MultiAgentCriticLoop;
  private _securityGate: MultiAgentSecurityGate;
  private _researcher: ResearcherAgent;
  private _coder: CoderAgent;
  private _executor: ExecutorAgent;
  private _verifier: VerifierAgent;

  private _pendingGlobalCancelReason?: string;
  private _cancelledOrchestrations = new Map<string, string>();
  private _activeAbortControllers = new Map<string, AbortController>();
  private _activeCanonicalPlanIds = new Map<string, string>();
  private _recentTraces: SanitizedAgentTrace[] = [];

  constructor(
    router = agentRouter,
    criticLoop = multiAgentCriticLoop,
    securityGate = multiAgentSecurityGate,
    researcher = researcherAgent,
    coder = coderAgent,
    executor = executorAgent,
    verifier = verifierAgent
  ) {
    this._router = router;
    this._criticLoop = criticLoop;
    this._securityGate = securityGate;
    this._researcher = researcher;
    this._coder = coder;
    this._executor = executor;
    this._verifier = verifier;
  }

  /**
   * Cancels an active multi-agent orchestration by ID, or aborts all active
   * orchestrations when no ID is supplied (consumable pending cancel if idle).
   */
  public cancel(reason = "User requested cancellation", orchestrationId?: string): void {
    if (orchestrationId) {
      this._cancelledOrchestrations.set(orchestrationId, reason);
      const ctrl = this._activeAbortControllers.get(orchestrationId);
      if (ctrl && !ctrl.signal.aborted) {
        try { ctrl.abort(new Error(reason)); } catch { /* ignore */ }
      }
      const planId = this._activeCanonicalPlanIds.get(orchestrationId);
      if (planId) {
        void taskOrchestrator.cancelTask(planId, reason).catch(() => {});
      }
      return;
    }

    if (this._activeAbortControllers.size > 0) {
      for (const [id, ctrl] of this._activeAbortControllers.entries()) {
        this._cancelledOrchestrations.set(id, reason);
        if (!ctrl.signal.aborted) {
          try { ctrl.abort(new Error(reason)); } catch { /* ignore */ }
        }
        const planId = this._activeCanonicalPlanIds.get(id);
        if (planId) {
          void taskOrchestrator.cancelTask(planId, reason).catch(() => {});
        }
      }
    } else {
      this._pendingGlobalCancelReason = reason;
    }
  }

  /**
   * Resets coordinator state and clears any pending cancellation flags.
   */
  public reset(): void {
    this._pendingGlobalCancelReason = undefined;
    for (const ctrl of this._activeAbortControllers.values()) {
      try { ctrl.abort(new Error("Coordinator reset")); } catch { /* ignore */ }
    }
    this._activeAbortControllers.clear();
    this._cancelledOrchestrations.clear();
    this._activeCanonicalPlanIds.clear();
    this._recentTraces = [];
  }

  /**
   * Initializes or attaches a canonical TaskPlan in PlanStore so multi-agent
   * orchestrations share canonical step IDs, handoffs, and state transitions.
   */
  private async _initCanonicalPlan(
    request: MultiAgentOrchestrationRequest,
    orchestrationId: string,
    requiredAgents: AgentRole[],
  ): Promise<{ planId: string; planStepId: string; execStepId: string; verifyStepId: string }> {
    const planId = request.planId || `ma_plan_${orchestrationId}`;
    const existing = await planStore.getPlan(planId);
    if (existing) {
      if (existing.status === "created" || existing.status === "paused") {
        taskOrchestrator.transitionPlan(existing as OrchestratedTaskPlan, "running", {
          actor: "coordinator",
          reason: `Attached multi-agent orchestration '${orchestrationId}'.`,
        });
        await planStore.savePlanAtomic(existing, existing.version);
      }
      const pendingNonVerify = existing.steps.find(
        (s) => s.status !== "completed" && s.phase !== "verify",
      );
      const pendingFirst = existing.steps.find((s) => s.status !== "completed");
      const verifyCandidate =
        [...existing.steps].reverse().find((s) => s.phase === "verify") ||
        existing.steps[existing.steps.length - 1];
      return {
        planId,
        planStepId: (pendingNonVerify || pendingFirst || existing.steps[0])?.id || "ma_step_plan",
        execStepId: (pendingFirst || existing.steps[1] || existing.steps[0])?.id || "ma_step_exec",
        verifyStepId: verifyCandidate?.id || "ma_step_verify",
      };
    }

    const parsedGoal = goalParser.parse(request.goal);
    const planStepId = "ma_step_plan";
    const execStepId = "ma_step_exec";
    const verifyStepId = "ma_step_verify";

    const steps: PlanStep[] = [];
    if (requiredAgents.length === 1 && requiredAgents[0] === "researcher") {
      steps.push({
        id: execStepId,
        phase: "inspect",
        description: `Research goal: ${parsedGoal.objective}`,
        toolName: "researchWeb",
        toolArgs: {},
        argsHash: hashArgs({}),
        requiredCapabilities: [],
        dependsOn: [],
        status: "pending",
        isDestructive: false,
        checkpointRequired: false,
        maxRetries: 0,
        retryCount: 0,
        assignedAgent: "researcher",
      });
    } else if (
      requiredAgents.length === 2 &&
      requiredAgents.includes("coder") &&
      requiredAgents.includes("verifier")
    ) {
      steps.push(
        {
          id: planStepId,
          phase: "inspect",
          description: `Inspect code for: ${parsedGoal.objective}`,
          toolName: "analyzeProject",
          toolArgs: {},
          argsHash: hashArgs({}),
          requiredCapabilities: [],
          dependsOn: [],
          status: "pending",
          isDestructive: false,
          checkpointRequired: false,
          maxRetries: 0,
          retryCount: 0,
          assignedAgent: "coder",
        },
        {
          id: verifyStepId,
          phase: "verify",
          description: "Verify read-only inspection findings",
          toolName: "verifyWorkflow",
          toolArgs: {},
          argsHash: hashArgs({}),
          requiredCapabilities: [],
          dependsOn: [planStepId],
          status: "pending",
          isDestructive: false,
          checkpointRequired: false,
          maxRetries: 0,
          retryCount: 0,
          assignedAgent: "verifier",
        },
      );
    } else {
      steps.push(
        {
          id: planStepId,
          phase: "plan",
          description: `Plan & critique: ${parsedGoal.objective}`,
          toolName: "analyzeProject",
          toolArgs: {},
          argsHash: hashArgs({}),
          requiredCapabilities: [],
          dependsOn: [],
          status: "pending",
          isDestructive: false,
          checkpointRequired: false,
          maxRetries: 0,
          retryCount: 0,
          assignedAgent: "planner",
        },
        {
          id: execStepId,
          phase: "verify",
          description: "Execute approved multi-agent step",
          toolName: "verifyWorkflow",
          toolArgs: {},
          argsHash: hashArgs({}),
          requiredCapabilities: [],
          dependsOn: [planStepId],
          status: "pending",
          isDestructive: false,
          checkpointRequired: false,
          maxRetries: 0,
          retryCount: 0,
          assignedAgent: "executor",
        },
        {
          id: verifyStepId,
          phase: "verify",
          description: "Verify execution evidence",
          toolName: "verifyWorkflow",
          toolArgs: {},
          argsHash: hashArgs({}),
          requiredCapabilities: [],
          dependsOn: [execStepId],
          status: "pending",
          isDestructive: false,
          checkpointRequired: false,
          maxRetries: 0,
          retryCount: 0,
          assignedAgent: "verifier",
        },
      );
    }

    const created = await taskOrchestrator.createCanonicalTrackedPlan({
      planId,
      goal: parsedGoal,
      steps,
      sourceCoordinator: "multiagent",
      externalCorrelationId: orchestrationId,
      ownerId: request.ownerId,
      projectId: request.projectId || request.project,
    });

    taskOrchestrator.transitionPlan(created, "running", {
      actor: "coordinator",
      reason: `Multi-agent orchestration '${orchestrationId}' started.`,
    });
    await planStore.savePlanAtomic(created, created.version);

    return {
      planId,
      planStepId: steps[0].id,
      execStepId: steps.find((s) => s.id === execStepId)?.id || steps[0].id,
      verifyStepId: steps[steps.length - 1].id,
    };
  }

  /**
   * Main multi-agent entrypoint: evaluates goal, routes, plans, critiques, executes, and verifies.
   */
  public async orchestrate(
    request: MultiAgentOrchestrationRequest
  ): Promise<MultiAgentOrchestrationResult> {
    const startTime = Date.now();
    const orchestrationId =
      request.orchestrationId ||
      `orch_${startTime}_${Math.random().toString(36).slice(2, 7)}`;
    const traces: SanitizedAgentTrace[] = [];
    const agentResults: Partial<Record<AgentRole, AgentResult>> = {};
    const executedActions: string[] = [];
    const verificationEvidence: string[] = [];

    const execController = new AbortController();
    const onExternalAbort = () => {
      this._cancelledOrchestrations.set(orchestrationId, "Aborted by caller signal");
      try { execController.abort(); } catch { /* ignore */ }
    };
    if (request.signal) {
      if (request.signal.aborted) {
        onExternalAbort();
      } else {
        request.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    // Consume pending global cancel once so one cancel() never permanently poisons unrelated runs
    if (this._pendingGlobalCancelReason !== undefined) {
      const pendingReason = this._pendingGlobalCancelReason;
      this._pendingGlobalCancelReason = undefined;
      if (request.signal) {
        request.signal.removeEventListener("abort", onExternalAbort);
      }
      return {
        orchestrationId,
        goal: request.goal,
        status: "CANCELLED",
        agentResults,
        finalAnswer: `Orchestration cancelled: ${pendingReason}`,
        executedActions,
        verificationEvidence,
        criticVerdict: "REJECTED",
        executionTimeMs: Date.now() - startTime,
        traces,
        requiresUserApproval: false,
        blockReason: "CANCELLED_BY_USER",
      };
    }

    if (this._cancelledOrchestrations.has(orchestrationId) || execController.signal.aborted) {
      const cancelReason =
        this._cancelledOrchestrations.get(orchestrationId) || "User cancellation";
      this._cancelledOrchestrations.delete(orchestrationId);
      if (request.signal) {
        request.signal.removeEventListener("abort", onExternalAbort);
      }
      return {
        orchestrationId,
        goal: request.goal,
        status: "CANCELLED",
        agentResults,
        finalAnswer: `Orchestration cancelled: ${cancelReason}`,
        executedActions,
        verificationEvidence,
        criticVerdict: "REJECTED",
        executionTimeMs: Date.now() - startTime,
        traces,
        requiresUserApproval: false,
        blockReason: "CANCELLED_BY_USER",
      };
    }

    this._activeAbortControllers.set(orchestrationId, execController);
    const isRunCancelled = () =>
      execController.signal.aborted || this._cancelledOrchestrations.has(orchestrationId);

    try {

    // ── 1. Security Pre-Check: Emergency Stop ───────────────────────────────
    if (emergencyStopCoordinator.isActive()) {
      return {
        orchestrationId,
        goal: request.goal,
        status: "BLOCKED",
        agentResults,
        finalAnswer: "Emergency Stop is active. All multi-agent operations are halted.",
        executedActions,
        verificationEvidence,
        criticVerdict: "REJECTED",
        executionTimeMs: Date.now() - startTime,
        traces,
        requiresUserApproval: false,
        blockReason: "EMERGENCY_STOP_ACTIVE",
      };
    }

    // ── 2. Deterministic Agent Routing ──────────────────────────────────────
    const routing = this._router.route(request.goal, {
      project: request.project,
      file: request.file,
    });

    traces.push({
      traceId: `tr_route_${Date.now()}`,
      step: 1,
      agentId: "orchestrator",
      action: "route_task",
      status: "OK",
      sanitizedSummary: `Routed to: [${routing.requiredAgents.join(", ")}] (${routing.rationale})`,
      timestamp: Date.now(),
    });

    // ── 3. Initialize Canonical TaskPlan & Scenario A: Researcher Lookup ────
    const canonical = await this._initCanonicalPlan(request, orchestrationId, routing.requiredAgents);
    const canonicalPlanId = canonical.planId;
    this._activeCanonicalPlanIds.set(orchestrationId, canonicalPlanId);

    const ownershipOpts = {
      ownerId: request.ownerId,
      projectId: request.projectId || request.project,
    };

    if (routing.requiredAgents.length === 1 && routing.requiredAgents[0] === "researcher") {
      await taskOrchestrator.recordAgentHandoff(canonicalPlanId, {
        stepId: canonical.execStepId,
        fromAgent: "coordinator",
        toAgent: "researcher",
        action: "delegate_research",
        status: "recorded",
      }, ownershipOpts);

      const res = await this._researcher.research(request.goal, {
        project: request.project,
      });
      agentResults.researcher = res;

      await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
        stepId: canonical.execStepId,
        actor: "coordinator",
        targetStepStatus: res.status === "SUCCESS" ? "completed" : "failed",
        targetPlanStatus: res.status === "SUCCESS" ? "completed" : "failed",
        verificationStatus: res.status === "SUCCESS" ? "verified_success" : "verified_failure",
        output: res.result,
        reason: "Researcher specialist completed lookup.",
        ...ownershipOpts,
      });

      traces.push({
        traceId: `tr_res_${Date.now()}`,
        step: 2,
        agentId: "researcher",
        action: "research",
        status: "OK",
        sanitizedSummary: res.result.summary,
        timestamp: Date.now(),
      });

      return {
        orchestrationId,
        canonicalPlanId,
        goal: request.goal,
        status: "COMPLETED",
        agentResults,
        finalAnswer: res.result.summary,
        executedActions,
        verificationEvidence: res.evidence,
        criticVerdict: "APPROVED",
        executionTimeMs: Date.now() - startTime,
        traces,
        requiresUserApproval: false,
      };
    }

    // ── 4. Scenario B: Pure Read-Only Code Inspection ───────────────────────
    if (
      routing.requiredAgents.length === 2 &&
      routing.requiredAgents.includes("coder") &&
      routing.requiredAgents.includes("verifier")
    ) {
      await taskOrchestrator.recordAgentHandoff(canonicalPlanId, {
        stepId: canonical.planStepId,
        fromAgent: "coordinator",
        toAgent: "coder",
        action: "inspect_code",
        status: "recorded",
      }, ownershipOpts);

      const coderRes = await this._coder.analyzeAndProposeFix(request.goal, {
        project: request.project,
        file: request.file,
      });
      agentResults.coder = coderRes;

      await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
        stepId: canonical.planStepId,
        actor: "coordinator",
        targetStepStatus: "completed",
        verificationStatus: "verified_success",
        output: coderRes.result,
        ...ownershipOpts,
      });
      await taskOrchestrator.recordAgentHandoff(canonicalPlanId, {
        stepId: canonical.verifyStepId,
        fromAgent: "coder",
        toAgent: "verifier",
        action: "verify_inspection",
        status: "completed",
      }, ownershipOpts);

      const verifRes = await this._verifier.verify("Code inspected successfully", {
        ok: true,
        stdout: coderRes.result.technicalReasoning,
        exitCode: 0,
      });
      agentResults.verifier = verifRes;

      const verifOk = verifRes.status === "SUCCESS";
      await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
        stepId: canonical.verifyStepId,
        actor: "coordinator",
        targetStepStatus: verifOk ? "completed" : "outcome_unknown",
        targetPlanStatus: verifOk ? "completed" : "outcome_unknown",
        verificationStatus: verifOk ? "verified_success" : "outcome_unknown",
        output: verifRes.result,
        ...ownershipOpts,
      });

      return {
        orchestrationId,
        canonicalPlanId,
        goal: request.goal,
        status: "COMPLETED",
        agentResults,
        finalAnswer: `${coderRes.result.identifiedIssue}. ${coderRes.result.technicalReasoning}`,
        executedActions,
        verificationEvidence: verifRes.evidence,
        criticVerdict: "APPROVED",
        executionTimeMs: Date.now() - startTime,
        traces,
        requiresUserApproval: false,
      };
    }

    // ── 5. Scenario C: Planning + Specialist Execution + Critic Loop ────────
    await taskOrchestrator.recordAgentHandoff(canonicalPlanId, {
      stepId: canonical.planStepId,
      fromAgent: "coordinator",
      toAgent: "planner",
      action: "critic_planning_loop",
      status: "recorded",
    }, ownershipOpts);
    const loopResult = await this._criticLoop.executeLoop(
      request.goal,
      {
        project: request.project,
        file: request.file,
      },
      {
        maxRevisionCycles: request.maxRevisionCycles,
        timeoutMs: request.timeoutMs,
        isCancelled: isRunCancelled,
        signal: execController.signal,
      }
    );

    traces.push(...loopResult.traces);
    Object.assign(agentResults, loopResult.specialistResults);

    if (loopResult.criticEvaluation && !agentResults.critic) {
      agentResults.critic = {
        agentId: "critic",
        taskId: "crit_eval",
        timestamp: Date.now(),
        inputContext: {},
        objective: "Evaluate plan validity and security",
        result: loopResult.criticEvaluation as any,
        evidence: loopResult.criticEvaluation.reasons,
        confidence: "HIGH",
        confidenceScore: 0.95,
        riskLevel: "LOW",
        proposedActions: [],
        dependencies: [],
        status: loopResult.criticEvaluation.verdict === "APPROVED" ? "SUCCESS" : "FAILED",
        provenance: { agent: "CriticAgent", timestamp: Date.now() },
      };
    }

    if (!loopResult.isApproved) {
      const targetPlanStatus = loopResult.status === "CANCELLED" ? "cancelled" : "failed";
      await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
        stepId: canonical.planStepId,
        actor: "coordinator",
        targetStepStatus: "failed",
        targetPlanStatus,
        verificationStatus: "verified_failure",
        error: loopResult.rejectionReason || "Critic rejected the plan.",
        reason: `Critic loop rejected or cancelled: ${loopResult.rejectionReason || loopResult.status}`,
        ...ownershipOpts,
      }).catch(() => {});

      return {
        orchestrationId,
        canonicalPlanId,
        goal: request.goal,
        status: loopResult.status === "CANCELLED" ? "CANCELLED" : "FAILED",
        agentResults,
        finalAnswer: `Orchestration halted: ${loopResult.rejectionReason || "Critic rejected the plan."}`,
        executedActions,
        verificationEvidence,
        criticVerdict: loopResult.criticEvaluation?.verdict || "REJECTED",
        executionTimeMs: Date.now() - startTime,
        traces,
        requiresUserApproval: false,
        blockReason: loopResult.rejectionReason,
      };
    }

    await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
      stepId: canonical.planStepId,
      actor: "coordinator",
      targetStepStatus: "completed",
      verificationStatus: "verified_success",
      output: loopResult.plan,
      reason: "Critic loop approved specialist plan.",
      ...ownershipOpts,
    }).catch(() => {});

    const approvedPlan = loopResult.plan;

    // ── 6. Security Gate: Pre-Execution Authorization & Confirmation ────────
    if (routing.requiresExecution) {
      await taskOrchestrator.recordAgentHandoff(canonicalPlanId, {
        stepId: canonical.execStepId,
        fromAgent: "critic",
        toAgent: "security_gate",
        action: "evaluate_authorization",
        status: "recorded",
      }, ownershipOpts).catch(() => {});

      const securityCheck = this._securityGate.evaluateAuthorization(
        approvedPlan,
        agentResults.coder?.proposedActions?.[0],
        {
          confirmationToken: request.confirmationToken,
          sessionId: request.sessionId,
          identityId: request.ownerId,
          userApprovalGranted: request.userApprovalGranted,
        },
      );

      if (securityCheck.status === "AWAITING_USER_APPROVAL") {
        const proposedSummary =
          (agentResults.coder?.result as any)?.suggestedAction?.summary || approvedPlan.explanation;
        await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
          stepId: canonical.execStepId,
          actor: "coordinator",
          targetStepStatus: "waiting_for_approval",
          targetPlanStatus: "waiting_for_approval",
          reason: securityCheck.reason || "Awaiting out-of-band human confirmation.",
          ...ownershipOpts,
        }).catch(() => {});

        return {
          orchestrationId,
          canonicalPlanId,
          goal: request.goal,
          status: "BLOCKED",
          agentResults,
          finalAnswer: `Maine plan ready kar liya hai: ${proposedSummary}. Kya main ise execute karun?`,
          executedActions,
          verificationEvidence,
          criticVerdict: "APPROVED",
          executionTimeMs: Date.now() - startTime,
          traces,
          requiresUserApproval: true,
          approvalPrompt: `Maine plan ready kar liya hai: ${proposedSummary}. Kya main ise execute karun?`,
          blockReason: securityCheck.reason,
        };
      }

      if (securityCheck.status === "BLOCKED") {
        await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
          stepId: canonical.execStepId,
          actor: "coordinator",
          targetStepStatus: "failed",
          targetPlanStatus: "failed",
          verificationStatus: "verified_failure",
          error: securityCheck.reason,
          ...ownershipOpts,
        }).catch(() => {});

        return {
          orchestrationId,
          canonicalPlanId,
          goal: request.goal,
          status: "BLOCKED",
          agentResults,
          finalAnswer: `Security policy blocked execution: ${securityCheck.reason}`,
          executedActions,
          verificationEvidence,
          criticVerdict: "APPROVED",
          executionTimeMs: Date.now() - startTime,
          traces,
          requiresUserApproval: false,
          blockReason: securityCheck.reason,
        };
      }
    }

    // Check per-orchestration cancellation before executing side effects
    if (isRunCancelled()) {
      const cancelReason =
        this._cancelledOrchestrations.get(orchestrationId) || "User cancellation";
      await taskOrchestrator.cancelTask(canonicalPlanId, cancelReason).catch(() => {});
      return {
        orchestrationId,
        canonicalPlanId,
        goal: request.goal,
        status: "CANCELLED",
        agentResults,
        finalAnswer: `Orchestration cancelled: ${cancelReason}`,
        executedActions,
        verificationEvidence,
        criticVerdict: "APPROVED",
        executionTimeMs: Date.now() - startTime,
        traces,
        requiresUserApproval: false,
        blockReason: "CANCELLED_BY_USER",
      };
    }

    // ── 7. Execution (ExecutorAgent) & Verification (VerifierAgent) ──────────
    const coderAction: MultiAgentProposedAction | undefined =
      agentResults.coder?.proposedActions?.[0];

    if (coderAction && routing.requiresExecution) {
      await taskOrchestrator.recordAgentHandoff(canonicalPlanId, {
        stepId: canonical.execStepId,
        fromAgent: "security_gate",
        toAgent: "executor",
        action: "execute_approved_action",
        status: "recorded",
      }, ownershipOpts).catch(() => {});

      const execResult = await this._executor.execute(coderAction, {
        project: request.project,
      });
      agentResults.executor = execResult;
      executedActions.push(coderAction.summary);

      const execOk = execResult.status === "SUCCESS";
      await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
        stepId: canonical.execStepId,
        actor: "executor",
        targetStepStatus: execOk ? "completed" : "failed",
        verificationStatus: execOk ? "verified_success" : "verified_failure",
        output: execResult.result,
        ...(execResult.error ? { error: execResult.error } : {}),
        ...ownershipOpts,
      }).catch(() => {});

      traces.push({
        traceId: `tr_exec_${Date.now()}`,
        step: traces.length + 1,
        agentId: "executor",
        action: "execute_tool",
        status: execResult.status,
        sanitizedSummary: `Executed '${coderAction.summary}' (exit: ${execResult.result.exitCode})`,
        timestamp: Date.now(),
      });

      await taskOrchestrator.recordAgentHandoff(canonicalPlanId, {
        stepId: canonical.verifyStepId,
        fromAgent: "executor",
        toAgent: "verifier",
        action: "verify_execution",
        status: execOk ? "completed" : "failed",
      }, ownershipOpts).catch(() => {});

      const verifResult = await this._verifier.verify(
        "Code change verified and clean exit code captured",
        execResult.result
      );
      agentResults.verifier = verifResult;
      verificationEvidence.push(...verifResult.evidence);

      const verifStatus =
        verifResult.status === "SUCCESS" && verifResult.result?.verified !== false
          ? "verified_success"
          : verifResult.status === "FAILED"
            ? "verified_failure"
            : "outcome_unknown";
      await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
        stepId: canonical.verifyStepId,
        actor: "verifier",
        targetStepStatus:
          verifStatus === "verified_success"
            ? "completed"
            : verifStatus === "verified_failure"
              ? "failed"
              : "outcome_unknown",
        verificationStatus: verifStatus,
        output: verifResult.result,
        ...(verifResult.error ? { error: verifResult.error } : {}),
        ...ownershipOpts,
      }).catch(() => {});

      traces.push({
        traceId: `tr_verif_${Date.now()}`,
        step: traces.length + 1,
        agentId: "verifier",
        action: "verify_result",
        status: verifResult.status,
        sanitizedSummary: `Verification: ${verifResult.result.actualOutcome}`,
        timestamp: Date.now(),
      });
    } else {
      await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
        stepId: canonical.execStepId,
        actor: "coordinator",
        targetStepStatus: "completed",
        verificationStatus: "verified_success",
        reason: "No modifying action required.",
        ...ownershipOpts,
      }).catch(() => {});
      await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
        stepId: canonical.verifyStepId,
        actor: "verifier",
        targetStepStatus: "completed",
        verificationStatus: "verified_success",
        reason: "Read-only plan validated.",
        ...ownershipOpts,
      }).catch(() => {});
    }

    const isAllSuccessful =
      (!agentResults.executor || agentResults.executor.status === "SUCCESS") &&
      (!agentResults.verifier ||
        (agentResults.verifier.status === "SUCCESS" &&
          (agentResults.verifier.result as { verified?: boolean } | undefined)?.verified !== false));

    const targetFinalPlanStatus = isAllSuccessful
      ? "completed"
      : agentResults.executor?.status === "FAILED"
        ? "failed"
        : "outcome_unknown";

    await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
      actor: "coordinator",
      targetPlanStatus: targetFinalPlanStatus,
      reason: isAllSuccessful
        ? "Multi-agent execution verified."
        : "Verification failed or uncertain; blocked false completion.",
      ...ownershipOpts,
    }).catch(() => {});

    securityAuditLogger.logEvent({
      eventType: isAllSuccessful ? "TOOL_ALLOW" : "SUSPICIOUS_TOOL_CALL",
      actor: { identityId: request.ownerId || "coordinator", role: "admin", ipAddress: "127.0.0.1" },
      target: { toolName: "multiAgentBrainCoordinator", resource: `planner:plan:${canonicalPlanId}` },
      decision: isAllSuccessful ? "AUDIT" : "BLOCK",
      reason: `Multi-agent orchestration '${orchestrationId}' finished -> canonical status '${targetFinalPlanStatus}'.`,
      riskLevel: isAllSuccessful ? "LOW" : "MEDIUM",
    });

    const finalAnswer = isAllSuccessful
      ? `Action successfully executed and verified: ${executedActions.join(", ") || "Plan complete"}.`
      : `Partial execution detected: ${agentResults.verifier?.error || "Some steps failed."}`;

    return {
      orchestrationId,
      canonicalPlanId,
      goal: request.goal,
      status: isAllSuccessful ? "COMPLETED" : "PARTIAL_SUCCESS",
      agentResults,
      finalAnswer,
      executedActions,
      verificationEvidence,
      criticVerdict: "APPROVED",
      executionTimeMs: Date.now() - startTime,
      traces,
      requiresUserApproval: false,
    };
    } finally {
      this._activeAbortControllers.delete(orchestrationId);
      this._cancelledOrchestrations.delete(orchestrationId);
      this._activeCanonicalPlanIds.delete(orchestrationId);
      if (request.signal) {
        request.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  /**
   * Retrieves recent sanitized orchestration traces.
   */
  public getRecentTraces(limit = 20): SanitizedAgentTrace[] {
    return this._recentTraces.slice(-limit);
  }
}

export const multiAgentBrainCoordinator = new MultiAgentBrainCoordinator();
