/**
 * MYRAA — PlannerCoordinator (Phase 5)
 *
 * Master singleton that runs the Agent Planner execution loop.
 *
 * Responsibilities:
 *   - Create, persist, and retrieve task plans.
 *   - Drive the step execution loop (step-by-step, respecting dependencies).
 *   - Issue and validate confirmation checkpoints for destructive steps.
 *   - Handle pause / resume with state persistence.
 *   - Run CompletionVerifier after the verify phase.
 *   - Enforce restart safety: plans that were `waiting_for_approval` at restart
 *     must NOT auto-resume; they stay blocked until fresh user confirmation.
 *   - Emit structured event updates via an optional callback.
 *
 * CRITICAL RULES (enforced here AND in StepExecutor):
 *   1. Destructive steps NEVER execute without a consumed, valid checkpoint.
 *   2. Plans do NOT auto-resume destructive steps after server restart.
 *   3. Sentinel step "_checkpoint" transitions plan to `waiting_for_approval`
 *      and issues a Checkpoint — it does not call any external tool.
 *   4. Sentinel step "_report" compiles and returns the final report.
 *   5. All errors are sanitized before exposure.
 */

import crypto from "crypto";
import type {
  TaskPlan,
  PlanStep,
  PlanStatus,
  StepStatus,
  ExecutionLogEntry,
  StepPhase,
  VerificationReport,
  ImpactLevel,
  ExecutionBudget,
  ExecutionBudgetUsage,
} from "./PlannerTypes.ts";
import { MODIFYING_TOOLS } from "./PlannerTypes.ts";
import { goalParser } from "./GoalParser.ts";
import { taskPlanner, type DynamicPlanOptions } from "./TaskPlanner.ts";
import { planStore } from "./PlanStore.ts";
import { checkpointManager } from "./CheckpointManager.ts";
import { stepExecutor } from "./StepExecutor.ts";
import { hashArgs } from "./CheckpointManager.ts";
import { changeSetManager } from "../coding/ChangeSetManager.ts";
import { resultEvaluator } from "./ResultEvaluator.ts";
import { recoveryEngine } from "./RecoveryEngine.ts";
import { completionVerifier } from "./CompletionVerifier.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { sanitizeError } from "../security/PermissionManager.ts";
import { contentSanitizer } from "../security/ContentSanitizer.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { projectStore } from "../projects/ProjectStore.ts";
import {
  TaskOrchestrator,
  taskOrchestrator,
  isStepDependencySatisfied,
  normalizeExecutionBudget,
  initExecutionBudgetUsage,
  evaluateBudgetState,
  type OrchestratedTaskPlan,
  type RecoveryResult,
  type RecoveryOptions,
  type PlanValidationResult,
} from "./TaskOrchestrator.ts";

// ---------------------------------------------------------------------------
// Stage 10.3 P2: Shared Canonical Project Identity Resolution
// ---------------------------------------------------------------------------

export type CanonicalProjectResolution =
  | { status: "omitted" }
  | { status: "resolved"; projectId: string }
  | { status: "unauthorized"; reason: string }
  | { status: "invalid"; reason: string };

const AUTHORIZED_PLAN_PROJECT_ROLES = new Set(["admin", "standard"]);

/**
 * Shared canonical project-identity resolver for all plan-creation paths
 * (HTTP API, AI/Tool orchestrator, Mobile workflows, and PlannerCoordinator).
 *
 * Security & Isolation Guarantees:
 *   1. Omitted (`undefined` / `null`) returns `{ status: "omitted" }` — NEVER
 *      infers ownership from global `ProjectStore.activeProjectId` or project ordering.
 *   2. Rejects non-string, empty, control-char, oversized, or prompt-injection inputs.
 *   3. When `secContext` or `requireAuthorizedContext` is supplied, requires a valid
 *      non-empty `identityId` and write-capable role (`admin` or `standard`).
 *   4. Validates exact canonical `project.id` match against `projectStore` (rejects
 *      filesystem path strings such as `"."` or unknown IDs; never falls back to
 *      another project).
 */
export async function resolveCanonicalProjectId(
  requestedProjectId: unknown,
  options?: {
    secContext?: {
      identityId?: string;
      role?: string;
      sessionId?: string;
      isLocal?: boolean;
    };
    requireAuthorizedContext?: boolean;
  },
): Promise<CanonicalProjectResolution> {
  if (requestedProjectId === undefined || requestedProjectId === null) {
    return { status: "omitted" };
  }

  if (options?.requireAuthorizedContext || options?.secContext !== undefined) {
    const ctx = options?.secContext;
    const identityId = typeof ctx?.identityId === "string" ? ctx.identityId.trim() : "";
    const role = typeof ctx?.role === "string" ? ctx.role.trim().toLowerCase() : "";
    if (!identityId || !AUTHORIZED_PLAN_PROJECT_ROLES.has(role)) {
      return {
        status: "unauthorized",
        reason: `Caller role '${role || "unauthenticated"}' is not authorized to associate a plan with a project.`,
      };
    }
  }

  if (typeof requestedProjectId !== "string") {
    return { status: "invalid", reason: "Project ID must be a non-empty string." };
  }

  const trimmed = requestedProjectId.trim();
  if (!trimmed) {
    return { status: "invalid", reason: "Project ID cannot be empty." };
  }
  if (trimmed.length > 200 || /[\r\n\0]/.test(trimmed)) {
    return { status: "invalid", reason: "Project ID contains invalid characters or exceeds maximum length." };
  }

  const scan = contentSanitizer.scanForPromptInjection(trimmed, {
    source: "planner_projectId",
  });
  if (scan.hasInjectionAttempt) {
    return { status: "invalid", reason: "Project ID rejected by security scanner." };
  }

  try {
    const proj = await projectStore.getProject(trimmed);
    // Require strict canonical ID equality so relative paths (e.g. ".") or rootPath
    // strings cannot accidentally resolve to an unintended project.
    if (!proj || proj.id !== trimmed) {
      return { status: "invalid", reason: `Project '${trimmed}' was not found.` };
    }
    return { status: "resolved", projectId: proj.id };
  } catch {
    return { status: "invalid", reason: "Project store unavailable for canonical project validation." };
  }
}

// ---------------------------------------------------------------------------
// Event types for real-time client updates
// ---------------------------------------------------------------------------

export interface PlannerEvent {
  type:
    | "plan_created"
    | "step_started"
    | "step_completed"
    | "step_failed"
    | "checkpoint_issued"
    | "checkpoint_resolved"
    | "plan_paused"
    | "plan_resumed"
    | "plan_completed"
    | "plan_failed"
    | "plan_cancelled"
    | "budget_exhausted";
  planId: string;
  stepId?: string;
  checkpointId?: string;
  message: string;
  data?: unknown;
  timestamp: string;
}

export type PlannerEventCallback = (event: PlannerEvent) => void;

// ---------------------------------------------------------------------------
// PlannerCoordinator
// ---------------------------------------------------------------------------

export class PlannerCoordinator {
  private _eventCallbacks: PlannerEventCallback[] = [];
  private _orchestrator: TaskOrchestrator;
  private _activeEmergencyStopPromise: Promise<void> | null = null;

  constructor(orchestrator: TaskOrchestrator = taskOrchestrator) {
    this._orchestrator = orchestrator;
  }

  /** Register a callback to receive real-time planner events. */
  onEvent(cb: PlannerEventCallback): void {
    this._eventCallbacks.push(cb);
  }

  /** Check if a plan currently has an active canonical execution lock. */
  isPlanLocked(planId: string): boolean {
    return this._orchestrator.isPlanLocked(planId);
  }

  /** Return the active AbortSignal for a running plan execution, if any. */
  getExecutionAbortSignal(planId: string): AbortSignal | undefined {
    return this._orchestrator.getExecutionAbortSignal(planId);
  }

  /**
   * Persist a plan atomically using expectedVersion optimistic concurrency.
   * Returns `{ saved: true, plan }` on success, or `{ saved: false, plan: latest }`
   * if a concurrent writer modified the plan first (STALE_UPDATE_DETECTED).
   */
  private async _savePlanVersioned(
    plan: TaskPlan,
    expectedVersion: number | undefined,
  ): Promise<{ saved: boolean; plan?: TaskPlan }> {
    try {
      const persisted = await planStore.savePlanAtomic(plan, expectedVersion);
      plan.version = persisted.version;
      return { saved: true, plan: persisted };
    } catch (err: any) {
      if (String(err?.message || "").includes("STALE_UPDATE_DETECTED")) {
        const latest = await planStore.getPlan(plan.id);
        return { saved: false, plan: latest };
      }
      throw err;
    }
  }

  private _emit(event: Omit<PlannerEvent, "timestamp">): void {
    const full: PlannerEvent = { ...event, timestamp: new Date().toISOString() };
    for (const cb of this._eventCallbacks) {
      try { cb(full); } catch { /* event callback errors must not crash the loop */ }
    }
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Parse `rawGoal` into a Goal, build a TaskPlan, persist it, and return
   * the plan (NOT yet executing — caller must call `executePlan(planId)`).
   *
   * @param options.projectId  Optional canonical project ID (Stage 10.3 P2).
   *   MUST be a pre-validated server-side ID; callers are responsible for
   *   verifying project existence and caller authorization before passing it.
   *   When present, this method performs a final existence re-check against
   *   ProjectStore — if the project no longer exists the plan is created without
   *   a projectId rather than attaching to an unknown or wrong project.
   *   Never infer project identity from active-project ordering.
   */
  async createPlan(
    rawGoal: string,
    options?: {
      deviceId?: string;
      preferredLanguage?: string;
      projectId?: string;
      ownerId?: string;
      ownerRole?: string;
      proposedPatch?: string;
      workspaceRoot?: string;
      useLlmPlanning?: boolean;
      llmPlanner?: DynamicPlanOptions["llmPlanner"];
      strictWorkspaceGrounding?: boolean;
      maxRevisionCycles?: number;
      failClosedOnInvalidLlmPlan?: boolean;
      budget?: Partial<ExecutionBudget>;
    },
  ): Promise<TaskPlan> {
    if (emergencyStopCoordinator.isActive()) {
      throw new Error("EMERGENCY_STOP_ACTIVE: Cannot create new task plans while emergency stop is active. Reset emergency stop first.");
    }

    // ── Stage 10.3 P2: Canonical project identity validation ───────────────
    // Validate BEFORE building & persisting the plan so only a verified canonical
    // project ID propagates into TaskPlanner and PlanStore.
    // Never infer project ownership from global active-project state or ordering.
    // Invalid/unknown project IDs are never silently converted to another project.
    let canonicalProjectId: string | undefined;
    if (options?.projectId !== undefined && options?.projectId !== null) {
      const resolution = await resolveCanonicalProjectId(options.projectId);
      if (resolution.status === "resolved") {
        canonicalProjectId = resolution.projectId;
      }
      // Unknown/invalid project ID → plan remains unscoped (fail-closed isolation).
    }

    const goal = goalParser.parse(rawGoal);
    const plan = await taskPlanner.buildDynamicPlan(goal, {
      deviceId: options?.deviceId,
      preferredLanguage: options?.preferredLanguage,
      ...(canonicalProjectId ? { projectId: canonicalProjectId } : {}),
      ...(options?.proposedPatch ? { proposedPatch: options.proposedPatch } : {}),
      ...(options?.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
      ...(options?.useLlmPlanning !== undefined ? { useLlmPlanning: options.useLlmPlanning } : {}),
      ...(options?.llmPlanner ? { llmPlanner: options.llmPlanner } : {}),
      ...(options?.strictWorkspaceGrounding !== undefined
        ? { strictWorkspaceGrounding: options.strictWorkspaceGrounding }
        : {}),
      ...(options?.maxRevisionCycles !== undefined ? { maxRevisionCycles: options.maxRevisionCycles } : {}),
      ...(options?.failClosedOnInvalidLlmPlan !== undefined
        ? { failClosedOnInvalidLlmPlan: options.failClosedOnInvalidLlmPlan }
        : {}),
    });

    // Attach unified ChangeSet & real pre-edit snapshots when a proposed diff is supplied
    const modifySteps = plan.steps.filter((s) => s.phase === "modify");
    for (const modifyStep of modifySteps) {
      if (modifyStep.toolArgs?.workflowMode === "unified_diff_changeset") {
        const targetFiles = Array.isArray(modifyStep.toolArgs.files)
          ? (modifyStep.toolArgs.files as string[])
          : modifyStep.toolArgs.path
            ? [String(modifyStep.toolArgs.path)]
            : [];
        const patchText =
          typeof modifyStep.toolArgs.patch === "string" ? modifyStep.toolArgs.patch : "";
        const cs = changeSetManager.createChangeSet({
          taskId: plan.id,
          patch: patchText,
          files: targetFiles,
          risk: "HIGH",
          operations: ["file.applyPatch"],
          workspaceRoot: options?.workspaceRoot,
          captureSnapshots: true,
        });
        modifyStep.toolArgs = {
          ...modifyStep.toolArgs,
          changeSetId: cs.changeSetId,
        };
        modifyStep.argsHash = hashArgs(modifyStep.toolArgs);
      }
    }
    if (options?.deviceId) plan.deviceId = options.deviceId;
    if (options?.preferredLanguage) plan.preferredLanguage = options.preferredLanguage;
    if (typeof options?.ownerId === "string" && options.ownerId.trim()) {
      plan.ownerId = options.ownerId.trim();
    }
    if (typeof options?.ownerRole === "string" && options.ownerRole.trim()) {
      plan.ownerRole = options.ownerRole.trim();
    }
    if (canonicalProjectId) {
      plan.projectId = canonicalProjectId;
    } else {
      delete plan.projectId;
    }

    // Stage 10.5: Validate plan graph structure & DAG limits
    const validation = this._orchestrator.validatePlanGraph(plan);
    if (!validation.valid) {
      throw new Error(`PLAN_VALIDATION_FAILED: ${validation.errors.join("; ")}`);
    }

    // Phase 17.6: Attach normalized per-plan ExecutionBudget & initial telemetry
    plan.budget = normalizeExecutionBudget(options?.budget);
    plan.budgetUsage = initExecutionBudgetUsage(plan);

    // Stage 10.5: Capture durable initial checkpoint
    this._orchestrator.createCheckpoint(plan as OrchestratedTaskPlan, { boundaryType: "initial" });

    await planStore.savePlanAtomic(plan, 0);
    this._emit({ type: "plan_created", planId: plan.id, message: `Plan created: ${goal.objective}`, data: { stepCount: plan.steps.length, projectId: plan.projectId } });
    return plan;
  }

  /** Return a plan by ID. */
  async getPlan(planId: string): Promise<TaskPlan | undefined> {
    return planStore.getPlan(planId);
  }

  /** Return all plans ordered by createdAt descending. */
  async listPlans(): Promise<TaskPlan[]> {
    return planStore.listPlans();
  }

  private _assertPlanAccess(
    plan: TaskPlan,
    options?: { projectId?: string; ownerId?: string; callerRole?: string },
  ): void {
    if (options?.projectId !== undefined && options?.projectId !== null) {
      if (plan.projectId !== options.projectId) {
        throw new Error(
          `CROSS_PROJECT_ACCESS_DENIED: Plan belongs to project '${plan.projectId}', caller requested '${options.projectId}'.`,
        );
      }
    }
    const role = (options?.callerRole || "").toLowerCase();
    if (role === "guest" || role === "read_only") {
      throw new Error(`PERMISSION_DENIED: Role '${role}' cannot modify or execute task plans.`);
    }
    if (plan.ownerId && options?.ownerId && role !== "admin" && plan.ownerId !== options.ownerId) {
      throw new Error(
        `PLAN_OWNERSHIP_DENIED: Plan '${plan.id}' belongs to another operator.`,
      );
    }
  }

  /**
   * Delete a plan by ID.
   * Cancels any pending checkpoints for the plan before deletion.
   */
  async deletePlan(
    planId: string,
    options?: { projectId?: string; ownerId?: string; callerRole?: string },
  ): Promise<boolean> {
    if (options) {
      const existing = await planStore.getPlan(planId);
      if (!existing) return false;
      this._assertPlanAccess(existing, options);
    }
    this._orchestrator.abortExecution(planId, "Plan deleted");
    this._orchestrator.releaseExecutionLock(planId);
    checkpointManager.expireAll(planId);
    const existingForSync = await planStore.getPlan(planId);
    if (existingForSync) {
      checkpointManager.syncPlanPersistence(existingForSync);
    }
    this._orchestrator.revokeContinuationGrants(planId);
    return planStore.deletePlan(planId);
  }

  /** Halt all active plans immediately when an Emergency Stop is triggered. */
  async emergencyStop(): Promise<void> {
    const work = (async () => {
      this._orchestrator.emergencyStop();
      const plans = await planStore.listPlans();
      for (const plan of plans) {
        if (plan.status === "running") {
          for (let attempt = 0; attempt < 2; attempt++) {
            const current = attempt === 0 ? plan : await planStore.getPlan(plan.id);
            if (!current || current.status !== "running") break;
            const expectedVer = current.version;
            this._orchestrator.transitionPlan(current as OrchestratedTaskPlan, "paused");
            this._reconcileInterruptedStepsOnPause(current);
            this._log(current, "plan", "warn", "Plan halted immediately due to EMERGENCY STOP.");
            const res = await this._savePlanVersioned(current, expectedVer);
            if (res.saved) {
              this._emit({ type: "plan_paused", planId: current.id, message: "EMERGENCY STOP: Plan execution halted." });
              break;
            }
          }
        }
      }
    })();

    this._activeEmergencyStopPromise = work;
    try {
      await work;
    } finally {
      if (this._activeEmergencyStopPromise === work) {
        this._activeEmergencyStopPromise = null;
      }
    }
  }

  /**
   * Execute a plan from its current state.
   * - Plans in `waiting_for_approval` are returned immediately (checkpoint required).
   * - Plans in `paused` resume from the next pending step.
   * - After restart, plans that were `waiting_for_approval` remain blocked.
   * - Concurrency lock prevents simultaneous execution of the same plan.
   */
  async executePlan(
    planId: string,
    options?: {
      projectId?: string;
      ownerId?: string;
      callerRole?: string;
      budget?: Partial<ExecutionBudget>;
    },
  ): Promise<TaskPlan> {
    if (emergencyStopCoordinator.isActive()) {
      throw new Error("EMERGENCY_STOP_ACTIVE: Cannot execute task plans while emergency stop is active. Reset emergency stop first.");
    }
    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      throw new Error("SECURITY_LOCKDOWN_ACTIVE: Cannot execute task plans during security lockdown.");
    }
    const execController = this._orchestrator.acquireExecutionLock(planId);
    let wallClockTimer: ReturnType<typeof setTimeout> | undefined;
    const waveController = new AbortController();
    const onExecAbort = () => {
      try {
        if (!waveController.signal.aborted) {
          waveController.abort(execController.signal.reason || new Error("EXECUTION_ABORTED"));
        }
      } catch {
        /* ignore */
      }
    };
    execController.signal.addEventListener("abort", onExecAbort, { once: true });

    try {
      let plan = await planStore.getPlan(planId);
      if (!plan) throw new Error(`Plan '${planId}' not found.`);

      // Stage 10.5 + Phase 17.2 Project & Owner Isolation check
      this._assertPlanAccess(plan, options);

      // RESTART SAFETY: do not auto-resume plans awaiting approval
      if (plan.status === "waiting_for_approval") {
        this._log(plan, "plan", "warn", "Plan is waiting_for_approval — cannot auto-resume. User must confirm the checkpoint.");
        return plan;
      }
      if (
        plan.status === "completed" ||
        plan.status === "failed" ||
        plan.status === "cancelled" ||
        plan.status === "outcome_unknown" ||
        plan.status === "recovery_required"
      ) {
        return plan;
      }

      // Phase 17.6: Initialize/restore ExecutionBudget and check BEFORE dispatching any step
      const budget: ExecutionBudget = plan.budget
        ? normalizeExecutionBudget(plan.budget)
        : normalizeExecutionBudget(options?.budget);
      plan.budget = budget;
      const usage: ExecutionBudgetUsage = initExecutionBudgetUsage(plan);
      plan.budgetUsage = usage;

      const preCheck = evaluateBudgetState(budget, usage, 0);
      if (!preCheck.allowed) {
        return await this._failPlanDueToBudget(plan, usage, preCheck.reason!);
      }

      // Wall-clock deadline accounting across pauses/resumes
      const runStartMs = Date.now();
      const baseElapsedMs = usage.elapsedWallClockMs;
      const remainingWallClockMs = Math.max(0, budget.maxWallClockMs - baseElapsedMs);
      const deadlineMs = runStartMs + remainingWallClockMs;
      let wallClockExpired = false;
      const syncElapsed = () => {
        usage.elapsedWallClockMs = baseElapsedMs + Math.max(0, Date.now() - runStartMs);
      };

      wallClockTimer = setTimeout(() => {
        wallClockExpired = true;
        try {
          if (!waveController.signal.aborted) {
            waveController.abort(new Error(`BUDGET_EXHAUSTED: maxWallClockMs limit (${budget.maxWallClockMs}ms) reached.`));
          }
        } catch {
          /* ignore */
        }
      }, remainingWallClockMs);

      let liveToolCallsReserved = usage.toolCalls;
      let liveRetriesReserved = usage.retriesUsed;
      const consumeToolCallSlot = (): boolean => {
        if (liveToolCallsReserved >= budget.maxToolCalls) return false;
        liveToolCallsReserved++;
        return true;
      };
      const consumeRetrySlot = (): boolean => {
        if (liveRetriesReserved >= budget.maxRetriesPerPlan) return false;
        liveRetriesReserved++;
        return true;
      };

      // Transition to running via canonical TaskOrchestrator state machine + atomic persistence
      const startVer = plan.version;
      this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, "running");
      plan.startedAt = plan.startedAt || new Date().toISOString();
      const startSave = await this._savePlanVersioned(plan, startVer);
      if (!startSave.saved) {
        return startSave.plan ?? plan;
      }
      this._emit({ type: "plan_resumed", planId, message: "Plan execution started." });

      // ── Bounded DAG Wave Execution Loop ──────────────────────────────────
      while (true) {
        syncElapsed();

        // Check if plan was aborted, paused, or cancelled externally
        const freshPlan = await planStore.getPlan(planId);
        if (
          !freshPlan ||
          execController.signal.aborted ||
          freshPlan.status === "paused" ||
          freshPlan.status === "cancelled" ||
          freshPlan.status === "waiting_for_approval" ||
          freshPlan.status === "recovery_required"
        ) {
          if (freshPlan) {
            this._log(freshPlan, "report", "info", `Plan execution stopped because status is '${freshPlan.status}'.`);
            return freshPlan;
          }
          return plan;
        }
        plan.version = freshPlan.version;

        // Enforce budgets BEFORE selecting/dispatching the next wave
        if (wallClockExpired) {
          syncElapsed();
          return await this._failPlanDueToBudget(
            plan,
            usage,
            `BUDGET_EXHAUSTED: maxWallClockMs limit reached (${usage.elapsedWallClockMs}ms/${budget.maxWallClockMs}ms).`,
          );
        }
        const loopBudgetCheck = evaluateBudgetState(budget, usage, 0);
        if (!loopBudgetCheck.allowed) {
          return await this._failPlanDueToBudget(plan, usage, loopBudgetCheck.reason!);
        }

        const remainingSteps = Math.max(0, budget.maxSteps - usage.stepsStarted);
        const remainingToolCalls = Math.max(0, budget.maxToolCalls - usage.toolCalls);
        const hasCustomNextHook =
          this._nextPendingStep !== PlannerCoordinator.prototype._nextPendingStep;

        let wave: PlanStep[] = [];
        let waveMode: "parallel_readonly" | "serialized" | "empty" = "empty";
        let waveBlockedReason: string | undefined;

        if (hasCustomNextHook) {
          const single = this._nextPendingStep(plan);
          if (single) {
            wave = [single];
            waveMode = "serialized";
          }
        } else {
          const selection = this._orchestrator.getReadyStepWave(plan as OrchestratedTaskPlan, {
            maxParallelSteps: budget.maxParallelSteps,
            remainingSteps,
            remainingToolCalls,
          });
          wave = selection.wave;
          waveMode = selection.mode;
          waveBlockedReason = selection.blockedReason;
        }

        if (wave.length === 0) {
          const preEndVer = plan.version;
          plan.activeStepId = undefined;
          plan.activeStepIds = undefined;
          const hasPending = plan.steps.some((s) => s.status === "pending");
          const hasUnresolved = plan.steps.some(
            (s) =>
              s.status === "failed" ||
              s.status === "outcome_unknown" ||
              s.status === "acknowledged_unverified",
          );
          if (hasPending && (remainingSteps <= 0 || remainingToolCalls <= 0)) {
            syncElapsed();
            return await this._failPlanDueToBudget(
              plan,
              usage,
              waveBlockedReason ||
                (remainingSteps <= 0
                  ? `BUDGET_EXHAUSTED: maxSteps limit reached (${usage.stepsStarted}/${budget.maxSteps}).`
                  : `BUDGET_EXHAUSTED: maxToolCalls limit reached (${usage.toolCalls}/${budget.maxToolCalls}).`),
            );
          }
          if (hasPending) {
            this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, "failed", {
              actor: "coordinator",
              reason: waveBlockedReason || "Pending steps blocked by unsatisfied dependencies.",
            });
            this._log(
              plan,
              "report",
              "warn",
              waveBlockedReason || "Execution halted: pending steps blocked by unsatisfied dependencies.",
            );
          } else if (hasUnresolved) {
            const hasUnknown = plan.steps.some(
              (s) => s.status === "outcome_unknown" || s.status === "acknowledged_unverified",
            );
            const targetState: "outcome_unknown" | "failed" = hasUnknown ? "outcome_unknown" : "failed";
            this._orchestrator.validatePlanStateConsistency({ ...plan, status: targetState });
            this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, targetState, {
              actor: "coordinator",
              reason: "Execution halted: steps failed or have uncertain outcomes.",
            });
            this._log(
              plan,
              "report",
              "warn",
              "Execution halted: some steps failed or have unknown outcomes.",
            );
          } else {
            if (plan.status === "running") {
              this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, "verifying", {
                actor: "coordinator",
              });
            }
            if (!plan.verificationReport || (plan.updatedAt && plan.verificationReport.generatedAt < plan.updatedAt)) {
              plan.verificationReport = completionVerifier.verify(plan);
            }
            if (usage.costTelemetryStatus === "UNVERIFIED") {
              this._log(
                plan,
                "report",
                "info",
                "Execution completed (costTelemetryStatus: UNVERIFIED — token usage telemetry unavailable; never assumed zero).",
              );
            }

            const consistency = this._orchestrator.validatePlanStateConsistency({
              ...plan,
              status: "completed",
            });
            if (!plan.verificationReport.verified || !consistency.consistent) {
              const issues = [...consistency.issues];
              if (!plan.verificationReport.verified && !issues.some((i) => i.includes("VerificationReport"))) {
                issues.push(`VerificationReport indicates verified=false (${plan.verificationReport.summary}).`);
              }
              plan.consistencyStatus = consistency.status === "INCONSISTENT" ? "INCONSISTENT" : "UNVERIFIED";
              plan.consistencyIssues = issues;
              this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, "outcome_unknown", {
                actor: "coordinator",
                reason: `Completion gate blocked false completion: ${issues.join("; ")}`,
              });
              this._log(
                plan,
                "report",
                "warn",
                `Completion blocked (${plan.consistencyStatus}): ${issues.join("; ")}`,
              );
              this._emit({
                type: "plan_failed",
                planId,
                message: `Plan completion blocked (${plan.consistencyStatus}): outcome unverified.`,
                data: { consistencyStatus: plan.consistencyStatus, issues },
              });
            } else {
              plan.consistencyStatus = "CONSISTENT";
              plan.consistencyIssues = undefined;
              this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, "completed", {
                actor: "coordinator",
                reason: "All steps verified and consistent.",
              });
              plan.completedAt = new Date().toISOString();
              this._log(plan, "report", "info", "All steps completed.");
              this._orchestrator.createCheckpoint(plan as OrchestratedTaskPlan, {
                boundaryType: "completed",
              });
              this._emit({ type: "plan_completed", planId, message: "Plan completed successfully." });
            }
          }
          syncElapsed();
          const endSave = await this._savePlanVersioned(plan, preEndVer);
          return endSave.plan ?? plan;
        }

        // ── Dispatch Sentinel Steps Strictly Serialized ───────────────────
        if (wave.length === 1 && wave[0].toolName === "_checkpoint") {
          const cpStep = wave[0];
          const preVer = plan.version;
          const cpAttemptId = `cp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          plan.activeStepId = cpStep.id;
          plan.activeStepIds = [cpStep.id];
          this._orchestrator.transitionStep(plan as OrchestratedTaskPlan, cpStep.id, "in_progress", {
            actor: "coordinator",
            executionAttemptId: cpAttemptId,
          });
          cpStep.startedAt = new Date().toISOString();
          usage.stepsStarted++;
          usage.maxObservedConcurrency = Math.max(usage.maxObservedConcurrency, 1);
          this._log(plan, cpStep.phase, "info", `Starting step: ${cpStep.description}`);
          this._emit({ type: "step_started", planId, stepId: cpStep.id, message: cpStep.description });
          const stepStartSave = await this._savePlanVersioned(plan, preVer);
          if (!stepStartSave.saved) return stepStartSave.plan ?? plan;

          plan = await this._issueCheckpointForStep(plan, cpStep);
          plan.activeStepIds = undefined;
          if (plan.status === "waiting_for_approval" || plan.status === "cancelled" || plan.status === "paused") break;
          continue;
        }

        if (wave.length === 1 && wave[0].toolName === "_report") {
          const repStep = wave[0];
          const preVer = plan.version;
          const repAttemptId = `rep_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          plan.activeStepId = repStep.id;
          plan.activeStepIds = [repStep.id];
          this._orchestrator.transitionStep(plan as OrchestratedTaskPlan, repStep.id, "in_progress", {
            actor: "coordinator",
            executionAttemptId: repAttemptId,
          });
          repStep.startedAt = new Date().toISOString();
          usage.stepsStarted++;
          usage.maxObservedConcurrency = Math.max(usage.maxObservedConcurrency, 1);
          this._log(plan, repStep.phase, "info", `Starting step: ${repStep.description}`);
          this._emit({ type: "step_started", planId, stepId: repStep.id, message: repStep.description });
          const stepStartSave = await this._savePlanVersioned(plan, preVer);
          if (!stepStartSave.saved) return stepStartSave.plan ?? plan;

          plan = await this._generateReport(plan, repStep, waveController.signal, {
            budget,
            usage,
            deadlineMs,
            consumeToolCallSlot,
            consumeRetrySlot,
            syncCounters: () => {
              usage.toolCalls = Math.max(usage.toolCalls, liveToolCallsReserved);
              usage.retriesUsed = Math.max(usage.retriesUsed, liveRetriesReserved);
              syncElapsed();
            },
          }, repAttemptId);
          plan.activeStepIds = undefined;
          if (plan.status === "cancelled" || plan.status === "paused" || execController.signal.aborted) {
            const latestAfterReport = await planStore.getPlan(planId);
            return latestAfterReport ?? plan;
          }
          continue;
        }

        // ── Bounded Wave Execution (1 serialized OR <= maxParallelSteps read-only) ─
        const preWaveVer = plan.version;
        const nowStartIso = new Date().toISOString();
        const waveAttemptId = `wave_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        plan.activeStepId = wave[0].id;
        plan.activeStepIds = wave.map((s) => s.id);
        usage.stepsStarted += wave.length;
        usage.maxObservedConcurrency = Math.max(usage.maxObservedConcurrency, wave.length);

        if (wave.length > 1) {
          this._log(
            plan,
            wave[0].phase,
            "info",
            `Scheduling parallel read-only wave (${wave.length} steps, maxParallel=${budget.maxParallelSteps}): [${wave.map((s) => s.toolName).join(", ")}]`,
          );
        }

        const effectiveWaveMode: "parallel_readonly" | "serialized" =
          waveMode === "parallel_readonly" && wave.length > 1 ? "parallel_readonly" : "serialized";
        plan.schedulingDecisions = Array.isArray(plan.schedulingDecisions) ? plan.schedulingDecisions : [];
        plan.schedulingDecisions.push({
          timestamp: nowStartIso,
          waveMode: effectiveWaveMode,
          stepIds: wave.map((w) => w.id),
          reason:
            effectiveWaveMode === "parallel_readonly"
              ? `Ready independent read-only steps (${wave.length}/${budget.maxParallelSteps} maxParallel) scheduled concurrently.`
              : wave.length === 1 && (wave[0].isDestructive || wave[0].checkpointRequired)
                ? `Modifying/checkpoint step '${wave[0].toolName}' strictly serialized behind approval/execution barrier.`
                : `Single ready step '${wave[0].toolName}' serialized according to DAG dependencies.`,
        });
        if (plan.schedulingDecisions.length > 100) {
          plan.schedulingDecisions.shift();
        }

        for (const s of wave) {
          this._transitionPlanStep(plan, s, "in_progress", {
            actor: "coordinator",
            executionAttemptId: waveAttemptId,
          });
          s.waveScheduledMode = effectiveWaveMode;
          if (!s.selectionReason) {
            s.selectionReason = `Selected tool '${s.toolName}' for phase '${s.phase}' (${s.isDestructive ? "modifying/checkpoint-gated" : "read-only/safe"}).`;
          }
          s.startedAt = nowStartIso;
          this._log(plan, s.phase, "info", `Starting step: ${s.description}`);
          this._emit({ type: "step_started", planId, stepId: s.id, message: s.description });
        }

        const waveStartSave = await this._savePlanVersioned(plan, preWaveVer);
        if (!waveStartSave.saved) {
          return waveStartSave.plan ?? plan;
        }

        const settled = await Promise.allSettled(
          wave.map((step) => {
            const remainingRetryBudget = Math.max(0, budget.maxRetriesPerPlan - liveRetriesReserved);
            return stepExecutor.executeStep(step, undefined, {
              signal: waveController.signal,
              deadlineMs,
              maxRetriesOverride: step.isDestructive ? 0 : Math.min(step.maxRetries, remainingRetryBudget),
              consumeToolCallSlot,
              consumeRetrySlot,
            });
          }),
        );

        // Reconcile telemetry immediately after concurrent execution completes
        for (const entry of settled) {
          if (entry.status === "fulfilled") {
            const r = entry.value;
            if (r.attemptsMade === undefined) {
              // Mocked StepExecutor in legacy unit tests: count 1 logical dispatch
              liveToolCallsReserved++;
            }
            if (r.retriesMade === undefined && r.evaluation.suggestedAction === "retry") {
              liveRetriesReserved++;
            }
            if (typeof r.tokenUsage === "number" && Number.isFinite(r.tokenUsage)) {
              usage.costTokens = (usage.costTokens ?? 0) + r.tokenUsage;
              usage.costTelemetryStatus = "VERIFIED";
            }
          } else {
            liveToolCallsReserved++;
          }
        }
        usage.toolCalls = Math.max(usage.toolCalls, liveToolCallsReserved);
        usage.retriesUsed = Math.max(usage.retriesUsed, liveRetriesReserved);
        syncElapsed();

        checkpointManager.syncPlanPersistence(plan);

        // Guard against late execution results overwriting cancelled / paused / ES state
        if (execController.signal.aborted) {
          await this._orchestrator.waitForPendingTransition(planId);
          if (this._activeEmergencyStopPromise) {
            await this._activeEmergencyStopPromise.catch(() => {});
          }
        }
        const postWaveDisk = await planStore.getPlan(planId);
        if (
          !postWaveDisk ||
          execController.signal.aborted ||
          postWaveDisk.status === "cancelled" ||
          postWaveDisk.status === "paused" ||
          postWaveDisk.status === "waiting_for_approval" ||
          postWaveDisk.status === "recovery_required" ||
          postWaveDisk.status === "outcome_unknown"
        ) {
          return postWaveDisk ?? plan;
        }

        plan.activeStepId = undefined;
        plan.activeStepIds = undefined;
        const diskVerAfterWave = postWaveDisk.version;

        // Reconcile every step outcome from the wave cleanly (handling partial failures!)
        let firstFailureMsg: string | undefined;
        let budgetFailureMsg: string | undefined;

        for (let i = 0; i < wave.length; i++) {
          const step = wave[i];
          const entry = settled[i];

          if (entry.status === "rejected") {
            const errMsg = sanitizeError(String(entry.reason?.message || entry.reason || "Step execution failed"));
            this._transitionPlanStep(plan, step, "failed", {
              actor: "coordinator",
              executionAttemptId: waveAttemptId,
              reason: errMsg,
            });
            step.verificationStatus = "verified_failure";
            step.completedAt = new Date().toISOString();
            step.result = {
              output: null,
              elapsedMs: 0,
              error: errMsg,
              evaluation: { status: "critical_failure", score: 0, reason: errMsg, suggestedAction: "abort" },
            };
            usage.stepsFailed++;
            this._log(plan, step.phase, "error", `Step failed: ${errMsg}`);
            this._emit({ type: "step_failed", planId, stepId: step.id, message: errMsg });
            if (!firstFailureMsg) firstFailureMsg = errMsg;
            if (!budgetFailureMsg && errMsg.includes("BUDGET_EXHAUSTED")) budgetFailureMsg = errMsg;
            continue;
          }

          const res = entry.value;
          step.result = res;
          step.completedAt = new Date().toISOString();

          const abortedByWallClock =
            wallClockExpired &&
            (res.error?.includes("STEP_ABORTED") || res.error?.includes("BUDGET_EXHAUSTED"));

          if (abortedByWallClock) {
            if (step.isDestructive || MODIFYING_TOOLS.has(step.toolName)) {
              this._transitionPlanStep(plan, step, "failed", {
                actor: "coordinator",
                executionAttemptId: waveAttemptId,
                reason: "Aborted due to wall-clock budget expiration.",
              });
              step.verificationStatus = "outcome_unknown";
              plan.uncertainStepIds = Array.isArray(plan.uncertainStepIds) ? plan.uncertainStepIds : [];
              if (!plan.uncertainStepIds.includes(step.id)) plan.uncertainStepIds.push(step.id);
              usage.stepsFailed++;
            } else {
              this._transitionPlanStep(plan, step, "pending", {
                actor: "coordinator",
                executionAttemptId: waveAttemptId,
                reason: "Read-only step reset to pending after wall-clock abort.",
              });
              step.verificationStatus = undefined;
            }
            budgetFailureMsg =
              budgetFailureMsg ||
              `BUDGET_EXHAUSTED: maxWallClockMs limit reached (${usage.elapsedWallClockMs}ms/${budget.maxWallClockMs}ms).`;
            continue;
          }

          if (res.evaluation.status === "critical_failure" || res.evaluation.suggestedAction === "abort") {
            const errMsg = sanitizeError(res.error || res.evaluation.reason);
            this._transitionPlanStep(plan, step, "failed", {
              actor: "coordinator",
              executionAttemptId: waveAttemptId,
              reason: errMsg,
            });
            step.verificationStatus = "verified_failure";
            usage.stepsFailed++;
            this._log(plan, step.phase, "error", `Step failed: ${errMsg}`);
            this._emit({ type: "step_failed", planId, stepId: step.id, message: errMsg });
            if (!firstFailureMsg) firstFailureMsg = errMsg;
            if (!budgetFailureMsg && errMsg.includes("BUDGET_EXHAUSTED")) budgetFailureMsg = errMsg;
            continue;
          }

          this._transitionPlanStep(plan, step, "completed", {
            actor: "coordinator",
            executionAttemptId: waveAttemptId,
          });
          step.verificationStatus = "verified_success";
          usage.stepsCompleted++;
          if (typeof res.retriesMade === "number" && !step.isDestructive) {
            step.retryCount += res.retriesMade;
          } else if (res.evaluation.suggestedAction === "retry" && !step.isDestructive) {
            step.retryCount++;
          }

          if (step.phase === "modify" && step.toolArgs.path) {
            const p = step.toolArgs.path as string;
            if (!plan.artifacts.includes(p)) plan.artifacts.push(p);
            step.observedState = `Modified/created workspace path '${p}'.`;
          }

          this._log(plan, step.phase, "info", `Step completed: ${step.description}`);
          this._emit({ type: "step_completed", planId, stepId: step.id, message: `Completed: ${step.description}` });
          this._orchestrator.createCheckpoint(plan as OrchestratedTaskPlan, {
            stepId: step.id,
            boundaryType: "post_verification",
          });
        }

        // Check post-wave budget violations (wallClock / maxToolCalls / maxCostTokens / retries)
        if (!budgetFailureMsg) {
          const postBudgetCheck = evaluateBudgetState(budget, usage, 0);
          if (!postBudgetCheck.allowed) {
            budgetFailureMsg = postBudgetCheck.reason;
          } else if (wallClockExpired) {
            budgetFailureMsg = `BUDGET_EXHAUSTED: maxWallClockMs limit reached (${usage.elapsedWallClockMs}ms/${budget.maxWallClockMs}ms).`;
          }
        }

        if (budgetFailureMsg) {
          return await this._failPlanDueToBudget(plan, usage, budgetFailureMsg, diskVerAfterWave);
        }

        if (firstFailureMsg) {
          this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, "failed");
          const failSave = await this._savePlanVersioned(plan, diskVerAfterWave);
          return failSave.plan ?? plan;
        }

        const waveEndSave = await this._savePlanVersioned(plan, diskVerAfterWave);
        if (!waveEndSave.saved) {
          return waveEndSave.plan ?? plan;
        }
      }

      return plan;
    } finally {
      if (wallClockTimer !== undefined) clearTimeout(wallClockTimer);
      execController.signal.removeEventListener("abort", onExecAbort);
      this._orchestrator.releaseExecutionLock(planId, execController);
    }
  }

  private _reconcileInterruptedStepsOnPause(plan: TaskPlan): void {
    for (const step of plan.steps) {
      if (step.status !== "in_progress") continue;
      const isMod = step.isDestructive || MODIFYING_TOOLS.has(step.toolName);
      if (isMod) {
        this._orchestrator.transitionStep(plan as OrchestratedTaskPlan, step.id, "failed", {
          actor: "coordinator",
          reason: "Interrupted on pause (modifying step outcome unknown).",
        });
        step.verificationStatus = "outcome_unknown";
        plan.uncertainStepIds = Array.isArray(plan.uncertainStepIds) ? plan.uncertainStepIds : [];
        if (!plan.uncertainStepIds.includes(step.id)) {
          plan.uncertainStepIds.push(step.id);
        }
      } else {
        this._orchestrator.transitionStep(plan as OrchestratedTaskPlan, step.id, "pending", {
          actor: "coordinator",
          reason: "Interrupted on pause (read-only step reset to pending).",
        });
        step.verificationStatus = undefined;
      }
    }
    delete plan.activeStepId;
    delete plan.activeStepIds;
  }

  private async _failPlanDueToBudget(
    plan: TaskPlan,
    usage: ExecutionBudgetUsage,
    reason: string,
    expectedVersion?: number,
  ): Promise<TaskPlan> {
    const ver = expectedVersion !== undefined ? expectedVersion : plan.version;
    usage.exhausted = true;
    usage.exhaustedReason = reason;
    plan.budgetUsage = usage;
    plan.activeStepId = undefined;
    plan.activeStepIds = undefined;
    if (plan.status !== "failed" && plan.status !== "cancelled" && plan.status !== "completed") {
      this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, "failed");
    }
    this._log(plan, "report", "warn", reason);
    this._emit({ type: "budget_exhausted", planId: plan.id, message: reason, data: usage });
    this._emit({ type: "plan_failed", planId: plan.id, message: reason });
    const saved = await this._savePlanVersioned(plan, ver);
    return saved.plan ?? plan;
  }

  /**
   * Pause an actively running plan.
   * Sets status to `paused` and persists. The next call to `executePlan` will
   * resume from the next pending step.
   */
  async pausePlan(
    planId: string,
    options?: { projectId?: string; ownerId?: string; callerRole?: string },
  ): Promise<TaskPlan> {
    // Signal in-flight execution to abort promptly BEFORE transitioning status
    const initial = await planStore.getPlan(planId);
    if (!initial) throw new Error(`Plan '${planId}' not found.`);
    this._assertPlanAccess(initial, options);

    let releaseTransition!: () => void;
    const transitionBarrier = new Promise<void>((r) => {
      releaseTransition = r;
    });
    this._orchestrator.registerPendingTransition(planId, transitionBarrier);
    try {
      this._orchestrator.abortExecution(planId, "Plan paused by user");

      for (let attempt = 0; attempt < 3; attempt++) {
        const plan = await planStore.getPlan(planId);
        if (!plan) throw new Error(`Plan '${planId}' not found.`);
        this._assertPlanAccess(plan, options);
        if (plan.status !== "running") return plan;

        const expectedVer = plan.version;
        this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, "paused");
        this._reconcileInterruptedStepsOnPause(plan);
        this._log(plan, "report", "info", "Plan paused by user.");
        const res = await this._savePlanVersioned(plan, expectedVer);
        if (res.saved) {
          this._emit({ type: "plan_paused", planId, message: "Plan paused." });
          return res.plan ?? plan;
        }
      }

      const latest = await planStore.getPlan(planId);
      if (!latest) throw new Error(`Plan '${planId}' not found.`);
      return latest;
    } finally {
      releaseTransition();
    }
  }

  /**
   * Resume a paused plan (does NOT auto-resume `waiting_for_approval` plans).
   */
  async resumePlan(
    planId: string,
    options?: { projectId?: string; ownerId?: string; callerRole?: string },
  ): Promise<TaskPlan> {
    const plan = await planStore.getPlan(planId);
    if (!plan) throw new Error(`Plan '${planId}' not found.`);
    this._assertPlanAccess(plan, options);
    if (plan.status === "waiting_for_approval") {
      throw new Error("Plan is waiting for checkpoint approval — call confirmCheckpoint() first.");
    }
    if (plan.status !== "paused") return plan;
    return this.executePlan(planId, options);
  }

  /**
   * Cancel a plan. Delegates to TaskOrchestrator to ensure prompt
   * cancellation, safe stopping boundary, and terminal state preservation.
   */
  async cancelPlan(
    planId: string,
    reason = "Plan cancelled by user",
    options?: { projectId?: string },
  ): Promise<TaskPlan | undefined> {
    const existing = await planStore.getPlan(planId);
    if (!existing) return undefined;
    try {
      const plan = await this._orchestrator.cancelTask(planId, reason, options);
      this._emit({ type: "plan_cancelled", planId, message: `Plan cancelled: ${reason}` });
      return plan;
    } catch (err: any) {
      if (err?.message?.includes("not found")) return undefined;
      throw err;
    }
  }

  /**
   * Recover a plan from its latest verified checkpoint.
   * Reconciles step states, protects against replaying uncertain side effects,
   * enforces strict project isolation, and restores safe continuation boundaries.
   */
  async recoverPlan(planId: string, options?: RecoveryOptions): Promise<RecoveryResult> {
    return this._orchestrator.recoverPlan(planId, options);
  }

  /**
   * Validate a plan structure and dependency DAG using TaskOrchestrator.
   */
  validatePlan(plan: TaskPlan): PlanValidationResult {
    return this._orchestrator.validatePlanGraph(plan);
  }

  /**
   * Approve a checkpoint and resume plan execution.
   *
   * Security: validates that the checkpoint belongs to this plan and is pending.
   * After approval the step's `checkpointId` is set so StepExecutor can
   * consume it when it executes the next destructive step.
   */
  async confirmCheckpoint(
    planId: string,
    checkpointId: string,
    approved: boolean,
    userFeedback?: string,
    options?: { projectId?: string; ownerId?: string; callerRole?: string },
  ): Promise<TaskPlan> {
    if (emergencyStopCoordinator.isActive()) {
      throw new Error("EMERGENCY_STOP_ACTIVE: Cannot confirm checkpoints while emergency stop is active.");
    }
    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      throw new Error("SECURITY_LOCKDOWN_ACTIVE: Cannot confirm checkpoints during security lockdown.");
    }

    let plan = await planStore.getPlan(planId);
    if (!plan) throw new Error(`Plan '${planId}' not found.`);
    this._assertPlanAccess(plan, options);

    const cp = checkpointManager.get(checkpointId);
    if (!cp) throw new Error(`Checkpoint '${checkpointId}' not found.`);
    if (cp.planId !== planId) throw new Error("Checkpoint does not belong to this plan.");
    if (cp.status !== "pending") throw new Error(`Checkpoint is already in status '${cp.status}'.`);

    const checkpointStep =
      plan.steps.find((s) => s.toolName === "_checkpoint" && s.checkpointId === checkpointId) ??
      plan.steps.find((s) => s.checkpointId === checkpointId);
    const modifyStep = plan.steps.find(
      (s) => s.phase === "modify" && s.status === "pending" && (checkpointStep ? s.dependsOn.includes(checkpointStep.id) : false),
    );
    const targetStep = modifyStep ?? plan.steps.find((s) => s.id === cp.stepId);

    // Integrity check: ensure step args were not tampered before approval
    if (targetStep && cp.toolName === targetStep.toolName && cp.argsHash !== hashArgs(targetStep.toolArgs ?? {})) {
      throw new Error("CHECKPOINT_ARGS_TAMPERED: Step arguments do not match checkpoint snapshot.");
    }

    const actorId = options?.ownerId || "authenticated_operator";
    const actorRole = (options?.callerRole as any) || "admin";

    if (approved) {
      checkpointManager.approve(checkpointId, userFeedback, actorId);
      checkpointManager.syncPlanPersistence(plan);
      this._log(plan, "checkpoint", "info", `Checkpoint '${checkpointId}' approved by '${actorId}'.`);
      securityAuditLogger.logEvent({
        eventType: "TOOL_CONFIRMED",
        actor: { identityId: actorId, role: actorRole, ipAddress: "127.0.0.1" },
        target: { toolName: cp.toolName, resource: `plan:${planId}:step:${cp.stepId}` },
        decision: "ALLOW",
        reason: `Planner checkpoint '${checkpointId}' approved out-of-band.`,
        riskLevel: "HIGH",
      });
      this._emit({ type: "checkpoint_resolved", planId, checkpointId, message: "Checkpoint approved — resuming plan." });

      // Wire the checkpoint ID into the next destructive step so StepExecutor can consume it
      if (modifyStep) {
        modifyStep.checkpointId = checkpointId;
      }

      // Mark the sentinel checkpoint step as completed via canonical transition
      if (checkpointStep) {
        this._orchestrator.transitionStep(plan as OrchestratedTaskPlan, checkpointStep.id, "completed", {
          actor: "coordinator",
          reason: `Checkpoint '${checkpointId}' approved by '${actorId}'.`,
        });
        checkpointStep.verificationStatus = "verified_success";
      }

      const expectedVer = plan.version;
      this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, "running");
      plan.pendingCheckpointId = undefined;
      const saveRes = await this._savePlanVersioned(plan, expectedVer);
      if (!saveRes.saved) {
        return saveRes.plan ?? plan;
      }

      // Continue execution
      plan = await this.executePlan(planId, options);
    } else {
      checkpointManager.reject(checkpointId, userFeedback, actorId);
      checkpointManager.syncPlanPersistence(plan);
      this._log(plan, "checkpoint", "warn", `Checkpoint '${checkpointId}' rejected by '${actorId}' — plan cancelled.`);
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: { identityId: actorId, role: actorRole, ipAddress: "127.0.0.1" },
        target: { toolName: cp.toolName, resource: `plan:${planId}:step:${cp.stepId}` },
        decision: "BLOCK",
        reason: `Planner checkpoint '${checkpointId}' rejected by operator.`,
        riskLevel: "MEDIUM",
      });
      this._emit({ type: "checkpoint_resolved", planId, checkpointId, message: "Checkpoint rejected — plan cancelled." });
      const expectedVer = plan.version;
      this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, "cancelled");
      plan.pendingCheckpointId = undefined;
      const saveRes = await this._savePlanVersioned(plan, expectedVer);
      if (!saveRes.saved && saveRes.plan) {
        return saveRes.plan;
      }
    }

    return plan;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Find the next step that is `pending` and has all dependencies completed.
   * Returns undefined when no more eligible steps exist.
   */
  private _nextPendingStep(plan: TaskPlan): PlanStep | undefined {
    const workspaceDir = process.env.SORA_WORKSPACE_DIR || process.cwd();
    for (const step of plan.steps) {
      if (step.status !== "pending") continue;
      const allDepsDone = step.dependsOn.every((depId) => {
        const dep = plan.steps.find((s) => s.id === depId);
        return dep && isStepDependencySatisfied(step, dep, workspaceDir, plan as any);
      });
      if (allDepsDone) return step;
    }
    return undefined;
  }

  /**
   * Issue a confirmation checkpoint for the sentinel `_checkpoint` step.
   * Transitions plan to `waiting_for_approval`.
   */
  private async _issueCheckpointForStep(plan: TaskPlan, step: PlanStep): Promise<TaskPlan> {
    // Determine the first downstream destructive step
    const destroyStep = plan.steps.find(
      (s) => s.phase === "modify" && s.isDestructive && s.dependsOn.includes(step.id),
    );

    const impactLevel: ImpactLevel =
      destroyStep?.phase === "modify" ? "high" : "medium";

    const checkpointStep = destroyStep ?? step;
    // Capture fresh pre-edit disk snapshots before user confirms checkpoint
    if (destroyStep?.toolArgs?.changeSetId && typeof destroyStep.toolArgs.changeSetId === "string") {
      try {
        const ws =
          typeof destroyStep.toolArgs.workspaceRoot === "string"
            ? destroyStep.toolArgs.workspaceRoot
            : undefined;
        changeSetManager.captureDiskSnapshots(destroyStep.toolArgs.changeSetId, ws);
      } catch {
        // Non-fatal if target path is external/deferred
      }
    }

    const cp = checkpointManager.issue(plan.id, {
      ...checkpointStep,
      id: destroyStep?.id ?? step.id,
      toolName: destroyStep?.toolName ?? "_checkpoint",
      toolArgs: destroyStep?.toolArgs ?? {},
      argsHash: destroyStep?.argsHash ?? "",
      description: step.description,
    }, impactLevel);

    const expectedVer = plan.version;
    // Wire checkpoint ID into sentinel step and the downstream modify step
    step.checkpointId = cp.id;
    this._orchestrator.transitionStep(plan as OrchestratedTaskPlan, step.id, "waiting_for_approval", {
      actor: "coordinator",
      reason: `Issued approval checkpoint '${cp.id}'.`,
    });
    if (destroyStep) {
      destroyStep.checkpointId = cp.id;
    }

    this._orchestrator.transitionPlan(plan as OrchestratedTaskPlan, "waiting_for_approval");
    plan.pendingCheckpointId = cp.id;
    checkpointManager.syncPlanPersistence(plan);

    this._log(plan, "checkpoint", "warn",
      `Awaiting approval for: ${step.description}. Checkpoint ID: ${cp.id}`);
    this._emit({
      type: "checkpoint_issued",
      planId: plan.id,
      stepId: step.id,
      checkpointId: cp.id,
      message: step.description,
      data: {
        proposedAction: cp.proposedAction,
        impactLevel: cp.impactLevel,
        expiresAt: cp.expiresAt,
      },
    });

    const saveRes = await this._savePlanVersioned(plan, expectedVer);
    if (!saveRes.saved && saveRes.plan) {
      checkpointManager.expireAll(plan.id);
      return saveRes.plan;
    }
    return plan;
  }

  /**
   * Generate and attach the final VerificationReport for the sentinel `_report` step.
   */
  private async _generateReport(
    plan: TaskPlan,
    step: PlanStep,
    signal?: AbortSignal,
    budgetCtx?: {
      budget: ExecutionBudget;
      usage: ExecutionBudgetUsage;
      deadlineMs: number;
      consumeToolCallSlot: () => boolean;
      consumeRetrySlot: () => boolean;
      syncCounters: () => void;
    },
    attemptId?: string,
  ): Promise<TaskPlan> {
    // Run verify phase
    const verifyStep = plan.steps.find((s) => s.phase === "verify");
    if (verifyStep && verifyStep.status !== "completed") {
      if (signal?.aborted) {
        return (await planStore.getPlan(plan.id)) ?? plan;
      }
      if (verifyStep.status === "pending") {
        this._orchestrator.transitionStep(plan as OrchestratedTaskPlan, verifyStep.id, "in_progress", {
          actor: "coordinator",
          executionAttemptId: attemptId,
        });
      }
      const vResult = await stepExecutor.executeStep(verifyStep, undefined, {
        signal,
        ...(budgetCtx
          ? {
              deadlineMs: budgetCtx.deadlineMs,
              consumeToolCallSlot: budgetCtx.consumeToolCallSlot,
              consumeRetrySlot: budgetCtx.consumeRetrySlot,
            }
          : {}),
      });
      if (budgetCtx) {
        if (vResult.attemptsMade === undefined) {
          budgetCtx.usage.toolCalls++;
        }
        if (typeof vResult.tokenUsage === "number" && Number.isFinite(vResult.tokenUsage)) {
          budgetCtx.usage.costTokens = (budgetCtx.usage.costTokens ?? 0) + vResult.tokenUsage;
          budgetCtx.usage.costTelemetryStatus = "VERIFIED";
        }
        budgetCtx.syncCounters();
      }
      if (signal?.aborted) {
        return (await planStore.getPlan(plan.id)) ?? plan;
      }
      verifyStep.result = vResult;
      const verifyTargetStatus = vResult.evaluation.status === "critical_failure" ? "failed" : "completed";
      this._orchestrator.transitionStep(plan as OrchestratedTaskPlan, verifyStep.id, verifyTargetStatus, {
        actor: "coordinator",
        executionAttemptId: attemptId,
      });
      verifyStep.verificationStatus = verifyTargetStatus === "completed" ? "verified_success" : "verified_failure";
      verifyStep.completedAt = new Date().toISOString();
      if (verifyTargetStatus === "completed") {
        if (budgetCtx) budgetCtx.usage.stepsCompleted++;
      } else if (budgetCtx) {
        budgetCtx.usage.stepsFailed++;
      }
    }

    const report = completionVerifier.verify(plan);
    plan.verificationReport = report;

    this._orchestrator.transitionStep(plan as OrchestratedTaskPlan, step.id, "completed", {
      actor: "coordinator",
      executionAttemptId: attemptId,
    });
    step.verificationStatus = "verified_success";
    step.completedAt = new Date().toISOString();
    if (budgetCtx) budgetCtx.usage.stepsCompleted++;
    step.result = {
      output: report,
      elapsedMs: 0,
      evaluation: {
        status: report.verified ? "success" : "partial",
        score: report.score,
        reason: report.summary,
        suggestedAction: "proceed",
      },
    };

    const expectedVer = plan.version;
    this._log(plan, "report", "info", report.summary);
    const saveRes = await this._savePlanVersioned(plan, expectedVer);
    if (!saveRes.saved && saveRes.plan) {
      return saveRes.plan;
    }
    return plan;
  }

  private _transitionPlanStep(
    plan: TaskPlan,
    step: PlanStep,
    targetStatus: StepStatus,
    opts?: { actor?: string; executionAttemptId?: string; reason?: string },
  ): void {
    if (plan.steps.some((s) => s.id === step.id)) {
      this._orchestrator.transitionStep(plan as OrchestratedTaskPlan, step.id, targetStatus, opts);
      return;
    }
    const check = this._orchestrator.validateStepTransition(step.status, targetStatus);
    if (!check.allowed) {
      throw new Error(check.reason);
    }
    step.status = targetStatus;
  }

  private _log(plan: TaskPlan, phase: StepPhase | "plan" | "checkpoint" | "report", level: "info" | "warn" | "error", message: string): void {
    const entry: ExecutionLogEntry = {
      timestamp: new Date().toISOString(),
      stepId: plan.activeStepId ?? "coordinator",
      phase: phase as StepPhase,
      message,
      level,
    };
    plan.executionLog.push(entry);
    if (level === "error") {
      console.error(`[Planner][${phase}] ${message}`);
    } else {
      console.log(`[Planner][${phase}] ${message}`);
    }
  }
}

/** Module-level singleton. */
export const plannerCoordinator = new PlannerCoordinator();
