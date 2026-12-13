/**
 * MYRAA — Phase 25: Self-Correction & Failure Recovery Engine
 * SelfCorrectionCoordinator
 *
 * Master coordinator for the entire self-correction & failure recovery lifecycle:
 *   ACTION → RESULT → FAILURE EVIDENCE → CLASSIFICATION → ROOT CAUSE →
 *   SAFE ALTERNATIVES → RISK GATE → BUDGET CHECK → EXECUTION →
 *   VERIFICATION → LEARN ONLY FROM VERIFIED CORRECTION
 *
 * Implements:
 *   - Natural cancellation handling ("Ruko", "Stop", "Cancel")
 *   - Immutable security boundary enforcement
 *   - Audit trail logging
 *   - Phase 18 memory and Phase 24 graph synchronization
 */

import crypto from "crypto";
import { failureEvidenceCollector } from "./FailureEvidenceCollector.ts";
import { failureClassifier } from "./FailureClassifier.ts";
import { failureAnalysisEngine } from "./FailureAnalysisEngine.ts";
import { safeAlternativeGenerator } from "./SafeAlternativeGenerator.ts";
import { recoveryRiskGate, isModifyingOrHighRiskCandidate } from "./RecoveryRiskGate.ts";
import { recoveryAttemptManager } from "./RecoveryAttemptManager.ts";
import { recoveryVerifier } from "./RecoveryVerifier.ts";
import { realRecoveryExecutor } from "./RealRecoveryExecutor.ts";
import { correctionLearningBridge } from "./CorrectionLearningBridge.ts";
import { correctionKnowledgeBridge } from "./CorrectionKnowledgeBridge.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import type { SecurityContext } from "../security/SecurityTypes.ts";
import type { EngineeringRunnerKind, EngineeringRunResult, RollbackReport } from "../coding/CodingEngineerTypes.ts";
import type { TaskPlan } from "../planner/PlannerTypes.ts";
import { planStore } from "../planner/PlanStore.ts";
import {
  taskOrchestrator,
  normalizeExecutionBudget,
  initExecutionBudgetUsage,
  evaluateBudgetState,
  type OrchestratedTaskPlan,
} from "../planner/TaskOrchestrator.ts";
import type {
  FailureEvent,
  RootCauseAnalysis,
  RecoveryCandidate,
  RecoveryResult,
  RecoveryStatus,
  RecoveryAuditEntry,
  VerificationRequirement,
  CorrectionScope,
} from "./SelfCorrectionTypes.ts";

export interface FailureHandlingResponse {
  failure: FailureEvent;
  analysis: RootCauseAnalysis;
  candidates: RecoveryCandidate[];
  recommendedCandidate?: RecoveryCandidate;
  requiresUserApproval: boolean;
  isBlockedBySecurity: boolean;
  status: "READY" | "BLOCKED" | "REQUIRES_APPROVAL" | "SECURITY_BOUNDARY_PROTECTED" | "BUDGET_EXCEEDED";
  reason?: string;
}

export class SelfCorrectionCoordinator {
  private _failures: Map<string, FailureEvent> = new Map();
  private _analyses: Map<string, RootCauseAnalysis> = new Map();
  private _candidates: Map<string, RecoveryCandidate[]> = new Map();
  private _results: Map<string, RecoveryResult> = new Map();
  private _auditTrail: RecoveryAuditEntry[] = [];
  private _globalCancelRequested = false;
  private _cancellationReason?: string;
  private _cancelledFailures: Map<string, string> = new Map();
  private _activeControllers: Map<string, AbortController> = new Map();
  private _inFlightFailures: Set<string> = new Set();
  private _inFlightPlans: Set<string> = new Set();
  private _resolvedFailureIds: Set<string> = new Set();

  /**
   * Resets all internal state, history, and budgets.
   */
  public reset(): void {
    this._failures.clear();
    this._analyses.clear();
    this._candidates.clear();
    this._results.clear();
    this._auditTrail = [];
    this._globalCancelRequested = false;
    this._cancellationReason = undefined;
    this._cancelledFailures.clear();
    for (const ctrl of this._activeControllers.values()) {
      try { ctrl.abort(new Error("Coordinator reset")); } catch { /* ignore */ }
    }
    this._activeControllers.clear();
    this._inFlightFailures.clear();
    this._inFlightPlans.clear();
    this._resolvedFailureIds.clear();
    failureAnalysisEngine.resetHistory();
    recoveryAttemptManager.reset();
    correctionLearningBridge.clear();
  }

  /**
   * Signals cancellation for a specific failureId/recovery (preferred) or all active recoveries.
   */
  public cancel(reason = "User requested cancellation", failureId?: string): void {
    if (failureId) {
      this._cancelledFailures.set(failureId, reason);
      const ctrl = this._activeControllers.get(failureId);
      if (ctrl && !ctrl.signal.aborted) {
        try { ctrl.abort(new Error(reason)); } catch { /* ignore */ }
      }
      this._logAudit("RECOVERY_CANCELLED", { reason, failureId });
      return;
    }

    this._globalCancelRequested = true;
    this._cancellationReason = reason;
    for (const [fId, ctrl] of this._activeControllers.entries()) {
      this._cancelledFailures.set(fId, reason);
      if (!ctrl.signal.aborted) {
        try { ctrl.abort(new Error(reason)); } catch { /* ignore */ }
      }
    }
    this._logAudit("RECOVERY_CANCELLED", { reason });
  }

  /**
   * Primary entry point for handling an operation or tool execution failure.
   */
  public handleFailure(params: {
    actionId?: string;
    taskId?: string;
    planId?: string;
    stepId?: string;
    toolName?: string;
    operation: string;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    errorMessage?: string;
    targetResource?: string;
    context?: Record<string, unknown>;
  }): FailureHandlingResponse {
    // Only interpret explicit cancellation intent without false-positive trapping
    // on diagnostic strings like "Cannot stop service" or "Emergency stop".
    const combinedText = `${params.operation} ${params.errorMessage || ""}`.toLowerCase();
    const explicitUserCancelSignal =
      params.context?.userCancelled === true ||
      /\b(ruko|ruk jao|user_cancelled|cancel_recovery)\b/i.test(combinedText);

    // ── 1. Deterministic Failure Classification ─────────────────────────────
    const classification = failureClassifier.classify({
      errorMessage: params.errorMessage,
      stdout: params.stdout,
      stderr: params.stderr,
      exitCode: params.exitCode,
      operation: params.operation,
    });

    // ── 2. Collect Evidence with Secret Redaction ───────────────────────────
    const failure = failureEvidenceCollector.collectFailure({
      actionId: params.actionId,
      taskId: params.planId || params.taskId,
      toolName: params.toolName,
      operation: params.operation,
      errorType: classification.errorType,
      exitCode: params.exitCode,
      stdout: params.stdout,
      stderr: params.stderr,
      errorMessage: params.errorMessage,
      targetResource: params.targetResource,
      severity: classification.severity,
      confidence: classification.confidence,
      context: {
        ...(params.context || {}),
        ...(params.planId ? { planId: params.planId } : {}),
        ...(params.stepId ? { stepId: params.stepId } : {}),
      },
    });

    this._failures.set(failure.id, failure);
    if (explicitUserCancelSignal) {
      this._cancelledFailures.set(failure.id, "Detected explicit user cancellation signal");
    }
    this._logAudit("FAILURE_INGESTED", { failureId: failure.id, errorType: failure.errorType });

    // ── 3. Root Cause Analysis ──────────────────────────────────────────────
    const analysis = failureAnalysisEngine.analyze(failure);
    this._analyses.set(failure.id, analysis);

    // ── 4. Safe Alternative Generation ──────────────────────────────────────
    const rawCandidates = safeAlternativeGenerator.generateCandidates(failure, analysis);
    this._candidates.set(failure.id, rawCandidates);

    // ── 5. Security Boundary & Gate Evaluation ──────────────────────────────
    if (classification.errorType === "SECURITY_BOUNDARY_PROTECTED") {
      this._logAudit("SECURITY_BOUNDARY_ENFORCED", { failureId: failure.id });
      return {
        failure,
        analysis,
        candidates: rawCandidates,
        requiresUserApproval: false,
        isBlockedBySecurity: true,
        status: "SECURITY_BOUNDARY_PROTECTED",
        reason: "Requested operation attempts to bypass or self-modify immutable security boundaries.",
      };
    }

    if (emergencyStopCoordinator.isActive()) {
      return {
        failure,
        analysis,
        candidates: rawCandidates,
        requiresUserApproval: false,
        isBlockedBySecurity: true,
        status: "BLOCKED",
        reason: "Emergency Stop is active. Recovery operations cannot proceed.",
      };
    }

    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      return {
        failure,
        analysis,
        candidates: rawCandidates,
        requiresUserApproval: false,
        isBlockedBySecurity: true,
        status: "BLOCKED",
        reason: "Security Lockdown mode is active. State-changing recovery prohibited.",
      };
    }

    // Filter permitted candidates
    const permittedCandidates = rawCandidates.filter((cand) => {
      const gate = recoveryRiskGate.evaluate(cand);
      return gate.allowed;
    });

    const recommended = permittedCandidates[0] || rawCandidates[0];
    const requiresApproval = recommended ? recommended.requiresApproval : false;

    return {
      failure,
      analysis,
      candidates: permittedCandidates,
      recommendedCandidate: recommended,
      requiresUserApproval: requiresApproval,
      isBlockedBySecurity: permittedCandidates.length === 0,
      status: requiresApproval ? "REQUIRES_APPROVAL" : "READY",
      reason: permittedCandidates.length === 0 ? "No safe recovery candidates permitted by policy." : undefined,
    };
  }

  /**
   * Executes a selected recovery candidate and verifies the outcome.
   */
  public async executeRecovery(params: {
    failureId: string;
    strategyId: string;
    planId?: string;
    stepId?: string;
    callerRole?: string;
    projectId?: string;
    isAiInitiated?: boolean;
    workspaceRoot?: string;
    checks?: EngineeringRunnerKind[];
    targetFiles?: string[];
    changeSetId?: string;
    rollbackToken?: string;
    patch?: string;
    changeSetFiles?: string[];
    changeSetApprovalToken?: string;
    secContext?: SecurityContext;
    timeoutMs?: number;
    executor?: (signal?: AbortSignal) => Promise<{
      exitCode?: number;
      stdout?: string;
      stderr?: string;
      result?: unknown;
      executed?: boolean;
      runnerResults?: EngineeringRunResult[];
      rollbackReport?: RollbackReport;
      appliedChangeSetId?: string;
      tokenUsage?: number;
    }>;
    confirmationToken?: string;
    operatorId?: string;
    sessionId?: string;
    signal?: AbortSignal;
    requirements?: VerificationRequirement[];
    expectedStateCheck?: () => Promise<boolean> | boolean;
    processRunningCheck?: (target: string) => boolean;
    scope?: CorrectionScope;
    verifiedValue?: unknown;
  }): Promise<RecoveryResult> {
    const startMs = Date.now();
    const recoveryId = `rec_${startMs}_${crypto.randomBytes(3).toString("hex")}`;
    const failure = this._failures.get(params.failureId);

    const failureCancelReason = this._cancelledFailures.get(params.failureId);
    const isCancelledNow =
      this._globalCancelRequested ||
      failureCancelReason !== undefined ||
      Boolean(params.signal?.aborted);

    // ── 0. Cancellation & AI Self-Approval Checks ───────────────────────────
    if (isCancelledNow) {
      const reasonText =
        failureCancelReason || this._cancellationReason || "User aborted.";
      const res: RecoveryResult = {
        recoveryId,
        failureId: params.failureId,
        strategyId: params.strategyId,
        attemptNumber: 0,
        status: "CANCELLED",
        evidence: [],
        error: `Recovery cancelled: ${reasonText}`,
        timestamp: Date.now(),
      };
      this._results.set(recoveryId, res);
      return res;
    }

    const AI_IDENTITIES = new Set(["ai", "assistant", "model", "llm", "planner", "coder", "researcher", "critic"]);
    const normalizedRole = (params.callerRole || "").trim().toLowerCase();
    const normalizedOp = (params.operatorId || "").trim().toLowerCase();
    if (
      params.isAiInitiated === true ||
      normalizedRole === "ai" ||
      AI_IDENTITIES.has(normalizedOp)
    ) {
      const res: RecoveryResult = {
        recoveryId,
        failureId: params.failureId,
        strategyId: params.strategyId,
        attemptNumber: 0,
        status: "BLOCKED",
        evidence: [],
        error: "AI_SELF_APPROVAL_PROHIBITED: AI identities or unprivileged specialist roles cannot authorize or approve recovery execution.",
        timestamp: Date.now(),
      };
      this._results.set(recoveryId, res);
      this._logAudit("RECOVERY_AI_SELF_APPROVAL_BLOCKED", {
        failureId: params.failureId,
        strategyId: params.strategyId,
        operatorId: params.operatorId,
        callerRole: params.callerRole,
      });
      return res;
    }

    if (normalizedRole === "guest" || normalizedRole === "read_only") {
      const res: RecoveryResult = {
        recoveryId,
        failureId: params.failureId,
        strategyId: params.strategyId,
        attemptNumber: 0,
        status: "BLOCKED",
        evidence: [],
        error: `PERMISSION_DENIED: Role '${normalizedRole}' cannot execute recovery operations.`,
        timestamp: Date.now(),
      };
      this._results.set(recoveryId, res);
      this._logAudit("RECOVERY_RBAC_BLOCKED", {
        failureId: params.failureId,
        strategyId: params.strategyId,
        callerRole: params.callerRole,
      });
      return res;
    }

    if (!failure) {
      throw new Error(`Failure event '${params.failureId}' not found.`);
    }

    if (this._resolvedFailureIds.has(params.failureId)) {
      const res: RecoveryResult = {
        recoveryId,
        failureId: params.failureId,
        strategyId: params.strategyId,
        attemptNumber: 0,
        status: "BLOCKED",
        evidence: [],
        error: `DUPLICATE_RECOVERY_REJECTED: Failure '${params.failureId}' has already been recovered and verified.`,
        timestamp: Date.now(),
      };
      this._results.set(recoveryId, res);
      this._logAudit("RECOVERY_DUPLICATE_BLOCKED", {
        failureId: params.failureId,
        strategyId: params.strategyId,
      });
      return res;
    }

    const linkedPlanId =
      params.planId ||
      (typeof failure.context?.planId === "string" ? failure.context.planId : undefined) ||
      failure.taskId;
    const linkedStepId =
      params.stepId ||
      (typeof failure.context?.stepId === "string" ? failure.context.stepId : undefined);

    // ── 0.5 Concurrent Duplicate Recovery Guard ─────────────────────────────
    if (
      this._inFlightFailures.has(params.failureId) ||
      (linkedPlanId && (this._inFlightPlans.has(linkedPlanId) || taskOrchestrator.isPlanLocked(linkedPlanId)))
    ) {
      const res: RecoveryResult = {
        recoveryId,
        failureId: params.failureId,
        strategyId: params.strategyId,
        attemptNumber: 0,
        status: "BLOCKED",
        evidence: [],
        error: `CONCURRENT_RECOVERY_REJECTED: Concurrent or conflicting recovery execution already active for '${linkedPlanId || params.failureId}'.`,
        timestamp: Date.now(),
      };
      this._results.set(recoveryId, res);
      this._logAudit("RECOVERY_CONCURRENT_BLOCKED", {
        failureId: params.failureId,
        planId: linkedPlanId,
        strategyId: params.strategyId,
      });
      return res;
    }

    this._inFlightFailures.add(params.failureId);
    if (linkedPlanId) this._inFlightPlans.add(linkedPlanId);

    try {
    const candidateList = this._candidates.get(params.failureId) || [];
    const matched = candidateList.find((c) => c.strategyId === params.strategyId);
    const fallbackCandidate = {
      strategyId: params.strategyId,
      category: "PARAMETER_ADJUSTMENT" as const,
      description: "Custom executed strategy",
      requiredActions: [],
      risk: "LOW" as const,
      confidence: 0.8,
      expectedOutcome: "Operation succeeds",
      verificationPlan: "Verify execution outcome",
      requiresApproval: false,
    };
    const candidate = matched || fallbackCandidate;
    const mutationCtx = {
      hasPatch: Boolean(params.patch),
      hasChangeSet: Boolean(params.changeSetId),
      hasRollbackToken: Boolean(params.rollbackToken),
    };
    const isStateChangingStrategy = isModifyingOrHighRiskCandidate(candidate, mutationCtx);

    // ── 1. Security Risk Gate Evaluation ────────────────────────────────────
    const gateEval = recoveryRiskGate.evaluate(candidate, undefined, mutationCtx);
    if (!gateEval.allowed) {
      const res: RecoveryResult = {
        recoveryId,
        failureId: params.failureId,
        strategyId: params.strategyId,
        attemptNumber: 0,
        status: "BLOCKED",
        evidence: [],
        error: gateEval.reason || "Recovery blocked by Security Risk Gate.",
        timestamp: Date.now(),
      };
      this._results.set(recoveryId, res);
      this._logAudit("RECOVERY_BLOCKED_BY_GATE", { failureId: failure.id, strategyId: params.strategyId });
      return res;
    }

    // Reject spoofed client boolean approval flags without cryptographic confirmation token
    if ((params as any).userApprovalGranted === true && !params.confirmationToken) {
      const res: RecoveryResult = {
        recoveryId,
        failureId: params.failureId,
        strategyId: params.strategyId,
        attemptNumber: 0,
        status: "BLOCKED",
        evidence: [],
        error: "CONFIRMATION_REQUIRED: Unverified boolean userApprovalGranted cannot authorize recovery; cryptographic confirmationToken required.",
        timestamp: Date.now(),
      };
      this._results.set(recoveryId, res);
      this._logAudit("RECOVERY_SPOOFED_APPROVAL_BLOCKED", { failureId: failure.id, strategyId: params.strategyId });
      return res;
    }

    // ── 1.5 Canonical Plan Ownership, Terminal & ExecutionBudget Pre-Check ───
    let existingLinkedPlan: TaskPlan | undefined;
    if (linkedPlanId) {
      existingLinkedPlan = await planStore.getPlan(linkedPlanId);
      if (existingLinkedPlan) {
        if (existingLinkedPlan.status === "cancelled" || existingLinkedPlan.status === "completed") {
          const blockRes: RecoveryResult = {
            recoveryId,
            failureId: failure.id,
            strategyId: candidate.strategyId,
            attemptNumber: 0,
            status: "BLOCKED",
            evidence: [],
            error: `CONFLICTING_PLAN_STATE: Cannot run recovery on terminal plan '${linkedPlanId}' in status '${existingLinkedPlan.status}'.`,
            timestamp: Date.now(),
          };
          this._results.set(recoveryId, blockRes);
          this._logAudit("RECOVERY_BLOCKED_TERMINAL_PLAN", {
            failureId: failure.id,
            planId: linkedPlanId,
            planStatus: existingLinkedPlan.status,
          });
          return blockRes;
        }

        // Check Phase 17.6 ExecutionBudget BEFORE consuming approval token or executing recovery
        const normBudget = normalizeExecutionBudget(existingLinkedPlan.budget);
        const normUsage = initExecutionBudgetUsage(existingLinkedPlan);
        const budgetCheck = evaluateBudgetState(normBudget, {
          ...normUsage,
          stepsStarted: 0, // Recovery retries an existing failure; step-count checked only if exceeded below
        });
        const budgetViolationReason =
          !budgetCheck.allowed
            ? budgetCheck.reason
            : normUsage.retriesUsed >= normBudget.maxRetriesPerPlan
              ? `BUDGET_EXHAUSTED: maxRetriesPerPlan limit reached (${normUsage.retriesUsed}/${normBudget.maxRetriesPerPlan}).`
              : normUsage.stepsStarted > normBudget.maxSteps
                ? `BUDGET_EXHAUSTED: maxSteps limit exceeded (${normUsage.stepsStarted}/${normBudget.maxSteps}).`
                : undefined;
        if (budgetViolationReason) {
          normUsage.exhausted = true;
          normUsage.exhaustedReason = budgetViolationReason;
          existingLinkedPlan.budget = normBudget;
          existingLinkedPlan.budgetUsage = normUsage;
          if (existingLinkedPlan.status !== "failed") {
            taskOrchestrator.transitionPlan(existingLinkedPlan as OrchestratedTaskPlan, "failed", {
              actor: "recovery",
              reason: budgetViolationReason,
            });
          }
          await planStore.savePlanAtomic(existingLinkedPlan, existingLinkedPlan.version);
          const budgetRes: RecoveryResult = {
            recoveryId,
            failureId: failure.id,
            strategyId: candidate.strategyId,
            attemptNumber: 0,
            status: "BLOCKED",
            evidence: [],
            error: budgetViolationReason,
            timestamp: Date.now(),
          };
          this._results.set(recoveryId, budgetRes);
          this._logAudit("RECOVERY_EXECUTION_BUDGET_EXHAUSTED", {
            failureId: failure.id,
            planId: linkedPlanId,
            reason: budgetViolationReason,
          });
          return budgetRes;
        }
      } else if (params.planId) {
        throw new Error(`Plan '${params.planId}' not found.`);
      }
    }

    // Enforce REQUIRES_CONFIRMATION / requiresUserToken (Phase 17.2 + Phase 17.8)
    if (gateEval.status === "REQUIRES_CONFIRMATION" || gateEval.requiresUserToken || isStateChangingStrategy) {
      const tok = typeof params.confirmationToken === "string" ? params.confirmationToken.trim() : "";
      if (!tok || !tok.startsWith("sora_conf_")) {
        const res: RecoveryResult = {
          recoveryId,
          failureId: params.failureId,
          strategyId: params.strategyId,
          attemptNumber: 0,
          status: "BLOCKED",
          evidence: [],
          error: `CONFIRMATION_REQUIRED: ${gateEval.reason || "Out-of-band human cryptographic confirmation token is required for this recovery strategy."}`,
          timestamp: Date.now(),
        };
        this._results.set(recoveryId, res);
        this._logAudit("RECOVERY_CONFIRMATION_REQUIRED", { failureId: failure.id, strategyId: params.strategyId });
        return res;
      }

      const verifyRes = securityPolicyEngine.verifyAndConsumeConfirmation(
        tok,
        "recovery_execute",
        {
          failureId: params.failureId,
          strategyId: params.strategyId,
          ...(params.changeSetId ? { changeSetId: params.changeSetId } : {}),
        },
        params.sessionId,
        {
          requireSessionMatch: Boolean(params.sessionId),
          expectedIdentityId: params.operatorId,
        },
      );
      if (!verifyRes.valid) {
        const res: RecoveryResult = {
          recoveryId,
          failureId: params.failureId,
          strategyId: params.strategyId,
          attemptNumber: 0,
          status: "BLOCKED",
          evidence: [],
          error: `CONFIRMATION_INVALID: ${verifyRes.reason || "Invalid recovery confirmation token."}`,
          timestamp: Date.now(),
        };
        this._results.set(recoveryId, res);
        this._logAudit("RECOVERY_CONFIRMATION_INVALID", { failureId: failure.id, strategyId: params.strategyId });
        return res;
      }
    }

    // ── 2. Attempt Budget & Differentiation Check ───────────────────────────
    const budgetCheck = recoveryAttemptManager.canAttempt(
      failure.actionId,
      candidate,
      failure.taskId
    );
    if (!budgetCheck.allowed) {
      const res: RecoveryResult = {
        recoveryId,
        failureId: params.failureId,
        strategyId: params.strategyId,
        attemptNumber: budgetCheck.attemptNumber,
        status: "BLOCKED",
        evidence: [],
        error: budgetCheck.reason || "Recovery budget exceeded.",
        timestamp: Date.now(),
      };
      this._results.set(recoveryId, res);
      this._logAudit("RECOVERY_BUDGET_EXCEEDED", { failureId: failure.id, strategyId: params.strategyId });
      return res;
    }

    // Record handoff onto canonical TaskPlan before executing recovery
    if (linkedPlanId && existingLinkedPlan) {
      await taskOrchestrator.recordAgentHandoff(linkedPlanId, {
        stepId: linkedStepId,
        fromAgent: "coordinator",
        toAgent: "recovery",
        action: "execute_recovery",
        status: "recorded",
        notes: `failureId=${failure.id}, strategy=${candidate.strategyId}`,
      }, {
        ownerId: params.operatorId,
        callerRole: params.callerRole,
        projectId: params.projectId,
      });
    }

    // Record the attempt
    const attemptNumber = recoveryAttemptManager.recordAttempt(
      failure.actionId,
      candidate,
      failure.taskId
    );

    // ── 3. Execute Recovery Action (Injected Hook or RealRecoveryExecutor) ──
    const normBudget = existingLinkedPlan ? normalizeExecutionBudget(existingLinkedPlan.budget) : undefined;
    const normUsage = existingLinkedPlan ? initExecutionBudgetUsage(existingLinkedPlan) : undefined;
    const planRemainingMs =
      normBudget && normUsage ? Math.max(100, normBudget.maxWallClockMs - normUsage.elapsedWallClockMs) : 30_000;
    const requestedTimeoutMs =
      typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
        ? Math.max(50, Math.min(120_000, Math.round(params.timeoutMs)))
        : 30_000;
    const effectiveTimeoutMs = Math.min(requestedTimeoutMs, planRemainingMs);
    const deadlineMs = Date.now() + effectiveTimeoutMs;

    const execController = new AbortController();
    this._activeControllers.set(failure.id, execController);
    let timedOut = false;
    const wallTimer = setTimeout(() => {
      timedOut = true;
      try {
        execController.abort(new Error(`BUDGET_EXHAUSTED: Recovery wall-clock limit (${effectiveTimeoutMs}ms) reached.`));
      } catch {
        /* ignore */
      }
    }, effectiveTimeoutMs);

    const onExtAbort = () => {
      this._cancelledFailures.set(failure.id, "Aborted by caller signal");
      try { execController.abort(); } catch { /* ignore */ }
    };
    if (params.signal) {
      if (params.signal.aborted) {
        onExtAbort();
      } else {
        params.signal.addEventListener("abort", onExtAbort, { once: true });
      }
    }

    let execResult: {
      executed?: boolean;
      exitCode?: number;
      stdout?: string;
      stderr?: string;
      result?: unknown;
      runnerResults?: EngineeringRunResult[];
      rollbackReport?: RollbackReport;
      appliedChangeSetId?: string;
      defaultRequirements?: VerificationRequirement[];
      verifiedValue?: unknown;
      tokenUsage?: number;
    };

    try {
      if (params.executor) {
        execResult = await params.executor(execController.signal);
      } else {
        execResult = await realRecoveryExecutor.execute({
          failure,
          candidate,
          workspaceRoot: params.workspaceRoot,
          checks: params.checks,
          targetFiles: params.targetFiles,
          changeSetId: params.changeSetId,
          rollbackToken: params.rollbackToken,
          patch: params.patch,
          changeSetFiles: params.changeSetFiles,
          changeSetApprovalToken: params.changeSetApprovalToken,
          secContext: params.secContext,
          signal: execController.signal,
          deadlineMs,
        });
      }
    } catch (err: any) {
      execResult = {
        executed: true,
        exitCode: 1,
        stderr: err?.message || "Execution exception",
      };
    } finally {
      clearTimeout(wallTimer);
      this._activeControllers.delete(failure.id);
      if (params.signal) {
        params.signal.removeEventListener("abort", onExtAbort);
      }
    }

    const elapsedMs = Math.max(0, Date.now() - startMs);

    // Update canonical plan budget telemetry after execution (never assuming 0 tokens without verified telemetry)
    if (linkedPlanId && existingLinkedPlan && normBudget && normUsage) {
      const freshPlan = await planStore.getPlan(linkedPlanId);
      if (freshPlan && freshPlan.status !== "cancelled" && freshPlan.status !== "completed") {
        const updatedUsage = initExecutionBudgetUsage(freshPlan);
        updatedUsage.toolCalls++;
        updatedUsage.retriesUsed++;
        updatedUsage.elapsedWallClockMs += elapsedMs;
        if (typeof execResult.tokenUsage === "number" && Number.isFinite(execResult.tokenUsage)) {
          updatedUsage.costTokens = (updatedUsage.costTokens ?? 0) + execResult.tokenUsage;
          updatedUsage.costTelemetryStatus = "VERIFIED";
        }
        const postBudget = evaluateBudgetState(normBudget, { ...updatedUsage, stepsStarted: 0 });
        if (!postBudget.allowed) {
          updatedUsage.exhausted = true;
          updatedUsage.exhaustedReason = postBudget.reason;
        }
        freshPlan.budgetUsage = updatedUsage;
        await planStore.savePlanAtomic(freshPlan, freshPlan.version).catch(() => {});
      }
    }

    if (timedOut) {
      const errTimeout = `BUDGET_EXHAUSTED: Recovery timed out after ${elapsedMs}ms (limit: ${effectiveTimeoutMs}ms).`;
      const res: RecoveryResult = {
        recoveryId,
        failureId: failure.id,
        strategyId: candidate.strategyId,
        attemptNumber,
        status: "FAILED",
        executed: execResult.executed,
        elapsedMs,
        planId: linkedPlanId,
        stepId: linkedStepId,
        evidence: [],
        error: errTimeout,
        timestamp: Date.now(),
      };
      this._results.set(recoveryId, res);
      this._logAudit("RECOVERY_TIMEOUT", { recoveryId, failureId: failure.id, elapsedMs });
      await this._syncRecoveryToCanonicalPlan(
        linkedPlanId,
        linkedStepId,
        isStateChangingStrategy ? "UNVERIFIED" : "FAILED",
        params,
        errTimeout,
      );
      return res;
    }

    if (
      execController.signal.aborted ||
      this._cancelledFailures.has(params.failureId) ||
      this._globalCancelRequested
    ) {
      const cancelMsg =
        this._cancelledFailures.get(params.failureId) ||
        this._cancellationReason ||
        "User aborted mid-execution.";
      const res: RecoveryResult = {
        recoveryId,
        failureId: failure.id,
        strategyId: candidate.strategyId,
        attemptNumber,
        status: "CANCELLED",
        elapsedMs,
        planId: linkedPlanId,
        stepId: linkedStepId,
        evidence: [],
        error: `Recovery cancelled: ${cancelMsg}`,
        timestamp: Date.now(),
      };
      this._results.set(recoveryId, res);
      if (linkedPlanId) {
        await taskOrchestrator.cancelTask(linkedPlanId, cancelMsg).catch(() => {});
      }
      return res;
    }

    if (execResult.executed === false) {
      const unverifiedErr =
        execResult.stderr ||
        "UNVERIFIED_EXECUTOR: Recovery action was not executed or no runner/target available.";
      const res: RecoveryResult = {
        recoveryId,
        failureId: failure.id,
        strategyId: candidate.strategyId,
        attemptNumber,
        status: "UNVERIFIED",
        executed: false,
        exitCode: execResult.exitCode,
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        runnerResults: execResult.runnerResults,
        appliedChangeSetId: execResult.appliedChangeSetId,
        elapsedMs,
        planId: linkedPlanId,
        stepId: linkedStepId,
        evidence: [],
        error: unverifiedErr,
        timestamp: Date.now(),
      };
      this._results.set(recoveryId, res);
      this._logAudit("RECOVERY_UNVERIFIED", {
        recoveryId,
        failureId: failure.id,
        strategyId: candidate.strategyId,
        status: "UNVERIFIED",
        attemptNumber,
      });
      await this._syncRecoveryToCanonicalPlan(linkedPlanId, linkedStepId, "UNVERIFIED", params, unverifiedErr, undefined, {
        recoveryId: res.recoveryId,
        failureId: res.failureId,
        strategyId: res.strategyId,
        status: res.status,
        stepId: linkedStepId,
        executed: false,
        timestamp: res.timestamp,
      });
      return res;
    }

    // ── 4. Verify Post-Recovery State ───────────────────────────────────────
    const effectiveRequirements =
      params.requirements && params.requirements.length > 0
        ? params.requirements
        : execResult.defaultRequirements;

    const verification = recoveryVerifier.verify({
      exitCode: execResult.exitCode,
      stdout: execResult.stdout,
      stderr: execResult.stderr,
      executed: execResult.executed,
      runnerResults: execResult.runnerResults,
      rollbackReport: execResult.rollbackReport,
      workspaceRoot: params.workspaceRoot,
      requirements: effectiveRequirements,
      expectedStateCheck: params.expectedStateCheck,
      processRunningCheck: params.processRunningCheck,
    });

    const effectiveVerifiedValue =
      params.verifiedValue !== undefined
        ? params.verifiedValue
        : execResult.verifiedValue !== undefined
          ? execResult.verifiedValue
          : execResult.result;

    let learned: any = undefined;

    // ── 5. Durable Learning (ONLY if verified SUCCESS) ──────────────────────
    if (verification.status === "SUCCESS") {
      this._resolvedFailureIds.add(failure.id);
      learned = await correctionLearningBridge.learnVerifiedCorrection({
        failure,
        candidate,
        result: {
          recoveryId,
          failureId: failure.id,
          strategyId: candidate.strategyId,
          attemptNumber,
          status: "SUCCESS",
          exitCode: execResult.exitCode,
          evidence: verification.evidence,
          timestamp: Date.now(),
        },
        scope: params.scope,
        verifiedValue: effectiveVerifiedValue || "VERIFIED_OK",
      });

      if (typeof effectiveVerifiedValue === "string") {
        await correctionKnowledgeBridge.syncVerifiedCorrection({
          failure,
          candidate,
          result: {
            recoveryId,
            failureId: failure.id,
            strategyId: candidate.strategyId,
            attemptNumber,
            status: "SUCCESS",
            evidence: verification.evidence,
            timestamp: Date.now(),
          },
          verifiedPathOrValue: effectiveVerifiedValue,
        });
      }
    }

    const finalResult: RecoveryResult = {
      recoveryId,
      failureId: failure.id,
      strategyId: candidate.strategyId,
      attemptNumber,
      status: verification.status,
      executed: execResult.executed ?? true,
      exitCode: execResult.exitCode,
      stdout: execResult.stdout,
      stderr: execResult.stderr,
      runnerResults: execResult.runnerResults,
      rollbackReport: execResult.rollbackReport,
      appliedChangeSetId: execResult.appliedChangeSetId,
      elapsedMs,
      ...(typeof execResult.tokenUsage === "number" ? { tokenUsage: execResult.tokenUsage } : {}),
      planId: linkedPlanId,
      stepId: linkedStepId,
      evidence: verification.evidence,
      verifiedOutcome: verification.explanation,
      learnedKnowledge: learned || undefined,
      ...(verification.status !== "SUCCESS" ? { error: verification.explanation } : {}),
      timestamp: Date.now(),
    };

    this._results.set(recoveryId, finalResult);
    this._logAudit("RECOVERY_COMPLETED", {
      recoveryId,
      failureId: failure.id,
      strategyId: candidate.strategyId,
      status: finalResult.status,
      attemptNumber,
      elapsedMs,
    });
    await this._syncRecoveryToCanonicalPlan(
      linkedPlanId,
      linkedStepId,
      finalResult.status === "SUCCESS"
        ? "SUCCESS"
        : finalResult.status === "UNVERIFIED"
          ? "UNVERIFIED"
          : "FAILED",
      params,
      finalResult.status === "SUCCESS" ? undefined : verification.explanation,
      finalResult.verifiedOutcome,
      {
        recoveryId: finalResult.recoveryId,
        failureId: finalResult.failureId,
        strategyId: finalResult.strategyId,
        status: finalResult.status,
        stepId: linkedStepId,
        executed: finalResult.executed,
        rollbackVerified: Boolean(
          finalResult.rollbackReport &&
            finalResult.rollbackReport.verifiedFiles.length > 0 &&
            finalResult.rollbackReport.verifiedFiles.every((f) => f.restored),
        ),
        timestamp: finalResult.timestamp,
      },
    );

    return finalResult;
    } finally {
      this._inFlightFailures.delete(params.failureId);
      if (linkedPlanId) this._inFlightPlans.delete(linkedPlanId);
    }
  }

  /**
   * Retrieves current status and statistics.
   */
  public getStatus(): {
    activeFailuresCount: number;
    activeRecoveriesCount: number;
    isCancelled: boolean;
    cancellationReason?: string;
    cancelledFailureIds: string[];
  } {
    return {
      activeFailuresCount: this._failures.size,
      activeRecoveriesCount: this._results.size,
      isCancelled: this._globalCancelRequested || this._cancelledFailures.size > 0,
      cancellationReason: this._cancellationReason,
      cancelledFailureIds: Array.from(this._cancelledFailures.keys()),
    };
  }

  /**
   * Retrieves full recovery history.
   */
  public getHistory(): {
    failures: FailureEvent[];
    results: RecoveryResult[];
    auditTrail: RecoveryAuditEntry[];
  } {
    return {
      failures: Array.from(this._failures.values()),
      results: Array.from(this._results.values()),
      auditTrail: [...this._auditTrail],
    };
  }

  /**
   * Retrieves a specific failure event.
   */
  public getFailure(id: string): FailureEvent | undefined {
    return this._failures.get(id);
  }

  private async _syncRecoveryToCanonicalPlan(
    planId: string | undefined,
    stepId: string | undefined,
    outcome: "SUCCESS" | "UNVERIFIED" | "FAILED",
    params: {
      operatorId?: string;
      callerRole?: string;
      projectId?: string;
      strategyId: string;
    },
    errorMsg?: string,
    outputVal?: unknown,
    recoveryRecord?: {
      recoveryId: string;
      failureId: string;
      strategyId: string;
      status: string;
      stepId?: string;
      executed?: boolean;
      rollbackVerified?: boolean;
      timestamp: number;
    },
  ): Promise<void> {
    if (!planId) return;
    let plan = await planStore.getPlan(planId);
    if (!plan) return;
    if (plan.status === "cancelled" || plan.status === "completed") return;

    const targetStepId =
      stepId ||
      plan.steps.find((s) => s.status === "failed" || s.status === "outcome_unknown")?.id;

    if (recoveryRecord) {
      plan.recoveryResults = Array.isArray(plan.recoveryResults) ? plan.recoveryResults : [];
      plan.recoveryResults.push({ ...recoveryRecord, ...(targetStepId ? { stepId: targetStepId } : {}) });
      if (plan.recoveryResults.length > 50) plan.recoveryResults.shift();
      if (targetStepId) {
        const st = plan.steps.find((s) => s.id === targetStepId);
        if (st) {
          st.recoveryResultIds = Array.isArray(st.recoveryResultIds) ? st.recoveryResultIds : [];
          if (!st.recoveryResultIds.includes(recoveryRecord.recoveryId)) {
            st.recoveryResultIds.push(recoveryRecord.recoveryId);
          }
        }
      }
      plan = (await planStore.savePlanAtomic(plan, plan.version)) || plan;
    }

    if (outcome === "SUCCESS") {
      if (plan.status === "outcome_unknown") {
        taskOrchestrator.transitionPlan(plan as OrchestratedTaskPlan, "recovery_required", {
          actor: "recovery",
          reason: `Recovery strategy '${params.strategyId}' verified.`,
        });
      }
      if (plan.status === "recovery_required" || plan.status === "failed" || plan.status === "paused") {
        taskOrchestrator.transitionPlan(plan as OrchestratedTaskPlan, "running", {
          actor: "recovery",
          reason: `Recovery strategy '${params.strategyId}' succeeded.`,
        });
        await planStore.savePlanAtomic(plan, plan.version);
      }
      await taskOrchestrator.syncExternalExecutionOutcome(planId, {
        stepId: targetStepId,
        actor: "recovery",
        targetStepStatus: targetStepId ? "completed" : undefined,
        targetPlanStatus: "completed",
        verificationStatus: "verified_success",
        output: outputVal,
        ownerId: params.operatorId,
        callerRole: params.callerRole,
        projectId: params.projectId,
        reason: `Recovery '${params.strategyId}' succeeded and verified.`,
      });
      return;
    }

    if (outcome === "UNVERIFIED") {
      await taskOrchestrator.syncExternalExecutionOutcome(planId, {
        stepId: targetStepId,
        actor: "recovery",
        targetStepStatus: targetStepId ? "outcome_unknown" : undefined,
        targetPlanStatus: "outcome_unknown",
        verificationStatus: "outcome_unknown",
        error: errorMsg,
        ownerId: params.operatorId,
        callerRole: params.callerRole,
        projectId: params.projectId,
        reason: errorMsg || "Recovery executor unavailable or outcome unverified.",
      });
      return;
    }

    await taskOrchestrator.syncExternalExecutionOutcome(planId, {
      stepId: targetStepId,
      actor: "recovery",
      targetStepStatus: targetStepId ? "failed" : undefined,
      targetPlanStatus: "failed",
      verificationStatus: "verified_failure",
      error: errorMsg || "Recovery verification failed.",
      ownerId: params.operatorId,
      callerRole: params.callerRole,
      projectId: params.projectId,
      reason: errorMsg || "Recovery verification failed.",
    });
  }

  /**
   * Internal audit logger.
   */
  private _logAudit(action: string, details: Record<string, unknown>): void {
    const entry: RecoveryAuditEntry = {
      auditId: `audit_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
      timestamp: Date.now(),
      action,
      status: "RECORDED",
      details,
    };
    this._auditTrail.push(entry);
    if (this._auditTrail.length > 500) {
      this._auditTrail.shift();
    }
    const isBlocked = action.includes("BLOCKED") || action.includes("INVALID") || action.includes("BOUNDARY");
    securityAuditLogger.logEvent({
      eventType: isBlocked ? "TOOL_BLOCKED" : "TOOL_ALLOW",
      actor: { identityId: "recovery", role: "standard", ipAddress: "127.0.0.1" },
      target: {
        toolName: "selfCorrectionCoordinator",
        resource: `recovery:${String(details.failureId || details.planId || "global")}`,
      },
      decision: isBlocked ? "BLOCK" : "AUDIT",
      reason: `${action}: ${JSON.stringify(details).slice(0, 240)}`,
      riskLevel: isBlocked ? "HIGH" : "LOW",
    });
  }
}

export const selfCorrectionCoordinator = new SelfCorrectionCoordinator();
