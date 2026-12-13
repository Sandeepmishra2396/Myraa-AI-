/**
 * MYRAA — TaskOrchestrator (Stage 10.5)
 *
 * Coordinates multi-step task plans through:
 *   1. Task planning & DAG validation (deterministic dependency ordering, cycle detection, bounded limits)
 *   2. Checkpoint management (durable, trustworthy progress records at safe execution boundaries)
 *   3. Cancellation (prompt propagation, safe stopping boundaries, preventing subsequent dispatches)
 *   4. Safe recovery & resumption (evidence-based resumption, protecting against replaying uncertain side-effects)
 *   5. Project continuity & isolation (canonical projectId ownership, strict cross-project boundary)
 *
 * Architectural & Security Invariants:
 *   - AI = proposal, Security = decision, Firewall = enforcement, Executor = execution, Verifier = evidence
 *   - Does not become a new security authority or alternative tool execution engine.
 *   - Preserves all 129 unique LIVE_TOOLS declarations without modification.
 *   - Emergency Stop and Security Lockdown take immediate priority over all orchestration.
 *   - A plan or checkpoint NEVER grants execution authority.
 *   - Checkpoint records NEVER store credentials, confirmation tokens, or sensitive payloads.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import type {
  TaskPlan,
  PlanStep,
  PlanStatus,
  StepPhase,
  StepStatus,
  ExecutionLogEntry,
  Goal,
  AgentHandoffRecord,
  PlanConsistencyStatus,
} from "./PlannerTypes.ts";
import {
  MODIFYING_TOOLS,
  DEFAULT_EXECUTION_BUDGET,
  MAX_PARALLEL_STEPS_LIMIT,
  type ExecutionBudget,
  type ExecutionBudgetUsage,
} from "./PlannerTypes.ts";
import { planStore, PlanStore } from "./PlanStore.ts";
import { checkpointManager } from "./CheckpointManager.ts";
import { stepExecutor } from "./StepExecutor.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { runtimeMetrics } from "../diagnostics/RuntimeObservability.ts";
import { sanitizeError, isPathWithinWorkspace } from "../security/PermissionManager.ts";
import { capabilityRegistry } from "../orchestrator/CapabilityRegistry.ts";
import type { SecurityContext } from "../security/SecurityTypes.ts";

// ---------------------------------------------------------------------------
// Constants & Established Bounded Limits
// ---------------------------------------------------------------------------

export const MAX_PLAN_STEPS = 50;
export const MAX_DEPENDENCIES_PER_STEP = 20;
export const MAX_DESCRIPTION_LENGTH = 2000;
export const MAX_LOG_ENTRIES = 1000;
export const MAX_CHECKPOINTS = 100;

export const VALID_STEP_PHASES: ReadonlySet<StepPhase> = new Set([
  "understand",
  "inspect",
  "plan",
  "checkpoint",
  "modify",
  "test",
  "verify",
  "report",
]);

export const READ_ONLY_PARALLELIZABLE_TOOLS: ReadonlySet<string> = new Set([
  "analyzeProject",
  "getProjectArchitecture",
  "searchProjectCode",
  "getProjectGitStatus",
  "trackProjectTask",
  "readFile",
  "listFiles",
  "searchFiles",
  "researchWeb",
  "fetchOfficialDocs",
  "readUrl",
  "queryKnowledgeBase",
  "calendar",
  "deviceStatus",
  "mobileContext",
  "mobileScreen",
  "systemInfo",
  "gpuInfo",
  "temperatureInfo",
  "getAutoStartStatus",
  "getClipboard",
  "verifyWorkflow",
]);

export function isStepParallelSafe(step: PlanStep): boolean {
  if (!step || typeof step !== "object") return false;
  if (step.toolName === "_checkpoint" || step.toolName === "_report") return false;
  if (step.phase === "checkpoint" || step.phase === "modify" || step.phase === "report") {
    return false;
  }
  if (step.isDestructive || step.checkpointRequired) return false;
  if (MODIFYING_TOOLS.has(step.toolName)) return false;
  return READ_ONLY_PARALLELIZABLE_TOOLS.has(step.toolName);
}

export function normalizeExecutionBudget(
  input?: Partial<ExecutionBudget>,
): ExecutionBudget {
  const clampInt = (val: unknown, fallback: number, min: number, max: number): number => {
    if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(val)));
  };

  const normalized: ExecutionBudget = {
    maxSteps: clampInt(input?.maxSteps, DEFAULT_EXECUTION_BUDGET.maxSteps, 0, MAX_PLAN_STEPS),
    maxToolCalls: clampInt(input?.maxToolCalls, DEFAULT_EXECUTION_BUDGET.maxToolCalls, 0, 1000),
    maxWallClockMs: clampInt(input?.maxWallClockMs, DEFAULT_EXECUTION_BUDGET.maxWallClockMs, 0, 600_000),
    maxRetriesPerPlan: clampInt(input?.maxRetriesPerPlan, DEFAULT_EXECUTION_BUDGET.maxRetriesPerPlan, 0, 100),
    maxParallelSteps: clampInt(input?.maxParallelSteps, DEFAULT_EXECUTION_BUDGET.maxParallelSteps, 1, MAX_PARALLEL_STEPS_LIMIT),
  };

  if (typeof input?.maxCostTokens === "number" && Number.isFinite(input.maxCostTokens) && input.maxCostTokens >= 0) {
    normalized.maxCostTokens = Math.floor(input.maxCostTokens);
  }
  return normalized;
}

export function initExecutionBudgetUsage(plan?: TaskPlan): ExecutionBudgetUsage {
  const existing = plan?.budgetUsage;
  if (existing && typeof existing === "object") {
    return {
      stepsStarted: Number.isFinite(existing.stepsStarted) ? existing.stepsStarted : 0,
      stepsCompleted: Number.isFinite(existing.stepsCompleted) ? existing.stepsCompleted : 0,
      stepsFailed: Number.isFinite(existing.stepsFailed) ? existing.stepsFailed : 0,
      toolCalls: Number.isFinite(existing.toolCalls) ? existing.toolCalls : 0,
      retriesUsed: Number.isFinite(existing.retriesUsed) ? existing.retriesUsed : 0,
      elapsedWallClockMs: Number.isFinite(existing.elapsedWallClockMs) ? existing.elapsedWallClockMs : 0,
      maxObservedConcurrency: Number.isFinite(existing.maxObservedConcurrency) ? existing.maxObservedConcurrency : 0,
      ...(typeof existing.costTokens === "number" && Number.isFinite(existing.costTokens)
        ? { costTokens: existing.costTokens }
        : {}),
      costTelemetryStatus: existing.costTelemetryStatus === "VERIFIED" ? "VERIFIED" : "UNVERIFIED",
      exhausted: Boolean(existing.exhausted),
      ...(existing.exhaustedReason ? { exhaustedReason: existing.exhaustedReason } : {}),
    };
  }
  return {
    stepsStarted: 0,
    stepsCompleted: 0,
    stepsFailed: 0,
    toolCalls: 0,
    retriesUsed: 0,
    elapsedWallClockMs: 0,
    maxObservedConcurrency: 0,
    costTelemetryStatus: "UNVERIFIED",
    exhausted: false,
  };
}

export function evaluateBudgetState(
  budget: ExecutionBudget,
  usage: ExecutionBudgetUsage,
  additionalElapsedMs = 0,
): { allowed: boolean; reason?: string } {
  if (usage.exhausted) {
    return {
      allowed: false,
      reason: usage.exhaustedReason || "BUDGET_EXHAUSTED: Plan budget already exhausted.",
    };
  }
  if (usage.stepsStarted >= budget.maxSteps) {
    return {
      allowed: false,
      reason: `BUDGET_EXHAUSTED: maxSteps limit reached (${usage.stepsStarted}/${budget.maxSteps}).`,
    };
  }
  if (usage.toolCalls >= budget.maxToolCalls) {
    return {
      allowed: false,
      reason: `BUDGET_EXHAUSTED: maxToolCalls limit reached (${usage.toolCalls}/${budget.maxToolCalls}).`,
    };
  }
  const totalElapsed = usage.elapsedWallClockMs + Math.max(0, additionalElapsedMs);
  if (totalElapsed >= budget.maxWallClockMs) {
    return {
      allowed: false,
      reason: `BUDGET_EXHAUSTED: maxWallClockMs limit reached (${totalElapsed}ms/${budget.maxWallClockMs}ms).`,
    };
  }
  if (usage.retriesUsed > budget.maxRetriesPerPlan) {
    return {
      allowed: false,
      reason: `BUDGET_EXHAUSTED: maxRetriesPerPlan exceeded (${usage.retriesUsed}/${budget.maxRetriesPerPlan}).`,
    };
  }
  if (
    budget.maxCostTokens !== undefined &&
    usage.costTelemetryStatus === "VERIFIED" &&
    typeof usage.costTokens === "number" &&
    usage.costTokens >= budget.maxCostTokens
  ) {
    return {
      allowed: false,
      reason: `BUDGET_EXHAUSTED: maxCostTokens limit reached (${usage.costTokens}/${budget.maxCostTokens}).`,
    };
  }
  return { allowed: true };
}

export interface ReadyStepWave {
  wave: PlanStep[];
  mode: "parallel_readonly" | "serialized" | "empty";
  blockedReason?: string;
}

const ALLOWED_ENGINEERING_RUNNERS: ReadonlySet<string> = new Set([
  "tsc",
  "vitest",
  "jest",
  "pytest",
  "eslint",
  "ruff",
  "build",
]);

const UNSAFE_PLAN_PATH_PATTERN = /(^|[\\/])\.\.([\\/]|$)|^\\\\|^\/\/|[;&|`$><\r\n\0]/;

function extractValidateStepPaths(args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  const obj = args as Record<string, unknown>;
  const keys = ["path", "filePath", "targetFile", "file", "outputFile", "cwd", "workingDirectory", "workspaceRoot"];
  const collected: string[] = [];
  for (const k of keys) {
    if (typeof obj[k] === "string" && obj[k].trim().length > 0) {
      collected.push(obj[k].trim());
    }
  }
  if (Array.isArray(obj.files)) {
    for (const f of obj.files) {
      if (typeof f === "string" && f.trim().length > 0) {
        collected.push(f.trim());
      }
    }
  }
  if (Array.isArray(obj.targetFiles)) {
    for (const f of obj.targetFiles) {
      if (typeof f === "string" && f.trim().length > 0) {
        collected.push(f.trim());
      }
    }
  }
  return collected;
}

export const SENSITIVE_KEY_PATTERN =
  /(token|password|secret|auth|bearer|apikey|api_key|credential|private_key|privatekey|confirmationtoken|checkpointtoken)/i;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TaskCheckpointBoundaryType =
  | "initial"
  | "pre_dispatch"
  | "post_verification"
  | "paused"
  | "waiting_approval"
  | "completed"
  | "cancelled"
  | "recovery";

export interface TaskCheckpoint {
  /** Unique checkpoint identifier (UUID) */
  id: string;
  /** Owning plan ID */
  planId: string;
  /** Canonical project ID (strictly isolated) */
  projectId?: string;
  /** Monotonically increasing plan version */
  version: number;
  /** Associated step ID at this boundary */
  stepId?: string;
  /** Step phase at boundary */
  stepPhase?: StepPhase;
  /** Boundary classification */
  boundaryType: TaskCheckpointBoundaryType;
  /** IDs of steps verified as completed up to this boundary */
  completedStepIds: string[];
  /** IDs of steps remaining pending */
  pendingStepIds: string[];
  /** Verified step outcomes map (stepId -> metadata) */
  verifiedStepOutcomes: Record<
    string,
    { status: string; verifiedAt: string; argsHash?: string }
  >;
  /** Step ID of the last safe verified boundary */
  lastSafeBoundaryStepId?: string;
  /** Step IDs whose outcomes are uncertain or interrupted */
  uncertainStepIds: string[];
  /** Creation timestamp in ISO 8601 */
  createdAt: string;
  /** Audit correlation ID for traceability */
  auditCorrelationId: string;
}

export interface PlanValidationResult {
  valid: boolean;
  errors: string[];
  warnings?: string[];
  orderedStepIds?: string[];
}

export interface OrchestratedTaskPlan extends TaskPlan {
  /** Monotonic plan version incremented with each durable checkpoint */
  version?: number;
  /** Durable execution progress checkpoints */
  checkpoints?: TaskCheckpoint[];
  /** Steps whose side-effect outcomes could not be deterministically verified */
  uncertainStepIds?: string[];
  /** ISO timestamp when cancellation was accepted */
  cancelledAt?: string;
  /** Reason for cancellation */
  cancellationReason?: string;
}

export interface OrchestrationOptions {
  projectId?: string;
  callerIdentity?: string;
  signal?: AbortSignal;
}

export interface RecoveryOptions {
  projectId?: string;
  callerIdentity?: string;
  callerRole?: string;
  forceReconciliation?: boolean;
  authorizeContinuationSteps?: string[];
  securityContext?: SecurityContext;
  startupReconciliation?: boolean;
}

export interface RecoveryResult {
  recovered: boolean;
  planId: string;
  plan?: OrchestratedTaskPlan;
  lastSafeBoundary?: string;
  unresolvedSteps: string[];
  reason?: string;
}

export interface StartupReconciliationSummary {
  scannedPlans: number;
  restoredCheckpoints: number;
  expiredCheckpoints: number;
  recoveredPlans: string[];
  recoveryRequiredPlanIds: string[];
  failedPlanIds: string[];
}

export interface PlanConsistencyReport {
  consistent: boolean;
  status: PlanConsistencyStatus;
  issues: string[];
  uncertainStepIds: string[];
}

const NON_PRIVILEGED_AGENT_ROLES: ReadonlySet<string> = new Set([
  "planner",
  "researcher",
  "coder",
  "critic",
  "ai",
  "llm",
]);

// ---------------------------------------------------------------------------
// Secret Scrubbing Helper
// ---------------------------------------------------------------------------

/**
 * Deeply scrubs sensitive tokens, passwords, API keys, and credentials
 * from objects before storing them in durable checkpoints.
 */
export function scrubSensitiveData<T>(input: T): T {
  if (input === null || input === undefined) return input;
  if (typeof input === "string") return input;
  if (typeof input !== "object") return input;

  if (Array.isArray(input)) {
    return input.map((item) => scrubSensitiveData(item)) as unknown as T;
  }

  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      cleaned[key] = "[REDACTED]";
    } else if (typeof value === "object" && value !== null) {
      cleaned[key] = scrubSensitiveData(value);
    } else {
      cleaned[key] = value;
    }
  }
  return cleaned as T;
}

// ---------------------------------------------------------------------------
// Step Dependency Safety Evaluator & Authorization Provenance
// ---------------------------------------------------------------------------

export interface ContinuationAuthorization {
  id: string;
  planId: string;
  stepId: string;
  predecessorStepId: string;
  projectId?: string;
  toolName: string;
  authorizedBy: string;
  authorizedRole: "admin";
  authorizedAt: string;
  expiresAt: string;
  signature: string;
}

const CONTINUATION_SECRET = crypto.randomBytes(32).toString("hex");

/**
 * Computes an HMAC-SHA256 signature binding the continuation authorization
 * strictly to its scope (plan, step, predecessor, project, tool, role, time).
 */
export function computeContinuationSignature(
  grant: Omit<ContinuationAuthorization, "signature">,
): string {
  const payload = [
    grant.id,
    grant.planId,
    grant.stepId,
    grant.predecessorStepId,
    grant.projectId || "",
    grant.toolName,
    grant.authorizedBy,
    grant.authorizedRole,
    grant.authorizedAt,
    grant.expiresAt,
  ].join(":");
  return crypto
    .createHmac("sha256", CONTINUATION_SECRET)
    .update(payload)
    .digest("hex");
}

/**
 * Evaluates whether a dependency step is satisfied for a specific dependent step.
 *
 * Enforces strict dependency safety rules:
 *   1. "completed" or "skipped" dependencies are always satisfied.
 *   2. "acknowledged_unverified" dependencies:
 *      - Destructive/modifying steps (isDestructive or in MODIFYING_TOOLS) are BLOCKED
 *        unless backed by an authentic, non-expired ContinuationAuthorization issued by an admin.
 *        Raw properties on step objects (e.g. allowUnverifiedDependency) are NEVER trusted.
 *      - Direct file-reading steps (readFile, readCodeFile) targeting the unverified output file
 *        are BLOCKED if the file does not exist on disk.
 *      - Safe informational, inspect, or report steps are ALLOWED to run after operator acknowledgement.
 *   3. All other dependency statuses (pending, in_progress, failed, outcome_unknown) are NOT satisfied.
 */
export function isStepDependencySatisfied(
  step: PlanStep,
  dep: PlanStep,
  workspaceDir: string = process.env.SORA_WORKSPACE_DIR || process.cwd(),
  plan?: OrchestratedTaskPlan,
): boolean {
  if (dep.status === "completed" || dep.status === "skipped") {
    return true;
  }

  if (dep.status === "acknowledged_unverified") {
    // 1. Destructive step safety: A destructive or modifying step cannot blindly execute
    // on an unverified predecessor without explicit, proven continuation authorization.
    if (step.isDestructive || MODIFYING_TOOLS.has(step.toolName)) {
      if (!TaskOrchestrator.verifyContinuationAuthorization(step, dep, plan)) {
        return false;
      }
    }

    // 2. Direct file-read dependency safety: If step reads the file that dep failed to verify,
    // and the file does not exist on disk, step cannot proceed.
    const depTarget =
      (dep.toolArgs?.path as string) ||
      (dep.toolArgs?.filePath as string) ||
      (dep.toolArgs?.targetFile as string) ||
      undefined;
    const stepTarget =
      (step.toolArgs?.path as string) ||
      (step.toolArgs?.filePath as string) ||
      (step.toolArgs?.targetFile as string) ||
      undefined;

    if (
      depTarget &&
      stepTarget &&
      depTarget === stepTarget &&
      (step.toolName === "readFile" || step.toolName === "readCodeFile")
    ) {
      const absPath = path.isAbsolute(stepTarget)
        ? stepTarget
        : path.resolve(workspaceDir, stepTarget);
      if (!fs.existsSync(absPath)) {
        return false;
      }
    }

    // 3. Safe read-only / report / inspect step after operator acknowledgement: allowed
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// TaskOrchestrator
// ---------------------------------------------------------------------------

export class TaskOrchestrator {
  private _store: PlanStore;
  private _activeAbortControllers = new Map<string, AbortController>();
  private _executionLocks = new Set<string>();
  private _recoveryLocks = new Set<string>();
  private _startupReconcilePromise: Promise<StartupReconciliationSummary> | null = null;
  private _pendingTransitions = new Map<string, Promise<void>>();
  private static _continuationGrants = new Map<string, ContinuationAuthorization>();

  constructor(store: PlanStore = planStore) {
    this._store = store;
  }

  // -------------------------------------------------------------------------
  // 0. Canonical Execution Lock & Abort Supervision (Phase 17.3)
  // -------------------------------------------------------------------------

  /** Check whether a plan currently holds the canonical execution lock. */
  isPlanLocked(planId: string): boolean {
    return this._executionLocks.has(planId);
  }

  /** Return the active AbortSignal for an executing plan, if any. */
  getExecutionAbortSignal(planId: string): AbortSignal | undefined {
    return this._activeAbortControllers.get(planId)?.signal;
  }

  /**
   * Acquire the single canonical execution lock and register a per-plan
   * AbortController before driving the plan execution loop.
   */
  acquireExecutionLock(planId: string): AbortController {
    if (this._executionLocks.has(planId)) {
      throw new Error(
        `Plan '${planId}' is already executing (concurrency lock active). Concurrent execution is prohibited.`,
      );
    }
    this._executionLocks.add(planId);
    const controller = new AbortController();
    this._activeAbortControllers.set(planId, controller);
    return controller;
  }

  /**
   * Release the canonical execution lock and unregister the AbortController
   * ONLY if the caller still owns the current active controller (prevents a
   * slow cancelled worker from clearing a newer execution's lock).
   */
  releaseExecutionLock(planId: string, controller?: AbortController): void {
    const active = this._activeAbortControllers.get(planId);
    if (controller && active && active !== controller) {
      return;
    }
    this._executionLocks.delete(planId);
    if (active) {
      this._activeAbortControllers.delete(planId);
    }
  }

  /**
   * Immediately abort any in-flight step execution for the specified plan.
   */
  abortExecution(planId: string, reason = "Execution aborted"): boolean {
    const controller = this._activeAbortControllers.get(planId);
    if (!controller) return false;
    try {
      if (!controller.signal.aborted) {
        controller.abort(new Error(reason));
      }
    } catch {
      /* ignore abort listener errors */
    }
    this._activeAbortControllers.delete(planId);
    return true;
  }

  /**
   * Track an in-flight external state transition (cancel / pause) so the
   * execution loop waits for disk persistence before inspecting final state
   * after an AbortSignal fires.
   */
  registerPendingTransition(planId: string, promise: Promise<void>): void {
    const prev = this._pendingTransitions.get(planId);
    const chained = prev ? prev.then(() => promise, () => promise) : promise;
    this._pendingTransitions.set(planId, chained);
    chained.finally(() => {
      if (this._pendingTransitions.get(planId) === chained) {
        this._pendingTransitions.delete(planId);
      }
    });
  }

  async waitForPendingTransition(planId: string): Promise<void> {
    const pending = this._pendingTransitions.get(planId);
    if (pending) {
      await pending.catch(() => {});
    }
  }

  // -------------------------------------------------------------------------
  // 1. Task Planning & DAG Validation
  // -------------------------------------------------------------------------

  /**
   * Validates a plan's structural integrity, bounded step limits,
   * dependency references, self-dependencies, and acyclicity (DAG cycle detection).
   * Computes a deterministic topological execution order when valid.
   */
  validatePlanGraph(plan: TaskPlan): PlanValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!plan || typeof plan !== "object") {
      return { valid: false, errors: ["Plan object is null or undefined."] };
    }

    if (!plan.id || typeof plan.id !== "string" || !plan.id.trim()) {
      errors.push("Plan is missing a valid non-empty id.");
    }

    if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
      errors.push("Plan must contain at least one step.");
      return { valid: false, errors };
    }

    if (plan.steps.length > MAX_PLAN_STEPS) {
      errors.push(
        `Plan step count (${plan.steps.length}) exceeds maximum bounded limit of ${MAX_PLAN_STEPS}.`,
      );
    }

    const stepIdSet = new Set<string>();
    const graph = new Map<string, string[]>(); // stepId -> dependencies (dependsOn)
    const reverseGraph = new Map<string, string[]>(); // depId -> dependent steps

    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i];
      if (!step || typeof step !== "object") {
        errors.push(`Step at index ${i} is malformed or not an object.`);
        continue;
      }

      // Security boundary: untrusted plan data cannot inject continuation permissions
      if ("allowUnverifiedDependency" in step) {
        delete (step as any).allowUnverifiedDependency;
      }

      if (!step.id || typeof step.id !== "string" || !step.id.trim()) {
        errors.push(`Step at index ${i} is missing a valid string id.`);
        continue;
      }

      if (stepIdSet.has(step.id)) {
        errors.push(`Duplicate step ID detected: '${step.id}'.`);
      }
      stepIdSet.add(step.id);

      if (!VALID_STEP_PHASES.has(step.phase)) {
        errors.push(`Step '${step.id}' has invalid phase '${step.phase}'.`);
      }

      if (!step.toolName || typeof step.toolName !== "string" || !step.toolName.trim()) {
        errors.push(`Step '${step.id}' is missing a valid toolName.`);
      } else if (!capabilityRegistry.isPlannerToolSupported(step.toolName)) {
        errors.push(
          `Step '${step.id}' uses unknown or unsupported tool '${step.toolName}'.`,
        );
      }

      if (Array.isArray(step.requiredCapabilities)) {
        for (const cap of step.requiredCapabilities) {
          if (!capabilityRegistry.isKnownCapability(cap)) {
            errors.push(
              `Step '${step.id}' requires unsupported capability '${cap}'.`,
            );
          }
        }
      }

      if (step.toolName === "runEngineeringChecks") {
        const args = (step.toolArgs || {}) as Record<string, unknown>;
        const checks = Array.isArray(args.checks) ? args.checks : [];
        if (checks.length === 0) {
          errors.push(
            `Step '${step.id}' (runEngineeringChecks) requires a non-empty 'checks' array.`,
          );
        } else {
          for (const c of checks) {
            if (!ALLOWED_ENGINEERING_RUNNERS.has(String(c))) {
              errors.push(
                `Step '${step.id}' (runEngineeringChecks) references invalid runner '${String(c)}'.`,
              );
            }
          }
        }
      }

      if (step.toolName === "runPythonScript") {
        const args = (step.toolArgs || {}) as Record<string, unknown>;
        const scriptPathArg = typeof args.path === "string" ? args.path.trim() : "";
        if (!scriptPathArg || args.script !== undefined || args.scriptPath !== undefined) {
          errors.push(
            `Step '${step.id}' (runPythonScript) has invalid arguments: requires valid 'path' (.py) without legacy 'script'/'scriptPath' fields.`,
          );
        }
      }

      const candidatePaths = extractValidateStepPaths(step.toolArgs);
      const goalTargetFiles = new Set(
        Array.isArray(plan.goal?.scope?.targetFiles) ? plan.goal.scope.targetFiles : [],
      );
      const rawGoalLower = String(plan.goal?.rawInput || "").toLowerCase();
      for (const p of candidatePaths) {
        if (UNSAFE_PLAN_PATH_PATTERN.test(p)) {
          errors.push(
            `Step '${step.id}' references unsafe or traversal file path '${sanitizeError(p)}'.`,
          );
        }
        const normalizedBase = p.replace(/\\/g, "/").toLowerCase();
        if (
          (normalizedBase === "output.md" || normalizedBase === "build.py") &&
          !goalTargetFiles.has(p) &&
          !rawGoalLower.includes(normalizedBase)
        ) {
          errors.push(
            `Step '${step.id}' references fabricated default file path '${p}'.`,
          );
        }
      }

      if (step.description && step.description.length > MAX_DESCRIPTION_LENGTH) {
        errors.push(
          `Step '${step.id}' description exceeds maximum length of ${MAX_DESCRIPTION_LENGTH} characters.`,
        );
      }

      if (!Array.isArray(step.dependsOn)) {
        errors.push(`Step '${step.id}' dependsOn must be an array.`);
        graph.set(step.id, []);
      } else {
        if (step.dependsOn.length > MAX_DEPENDENCIES_PER_STEP) {
          errors.push(
            `Step '${step.id}' has ${step.dependsOn.length} dependencies, exceeding maximum limit of ${MAX_DEPENDENCIES_PER_STEP}.`,
          );
        }
        graph.set(step.id, [...step.dependsOn]);
      }
    }

    // Reference validation & self-dependency check
    for (const [stepId, deps] of graph.entries()) {
      for (const depId of deps) {
        if (!stepIdSet.has(depId)) {
          errors.push(
            `Step '${stepId}' references non-existent dependency step ID '${depId}'.`,
          );
        }
        if (depId === stepId) {
          errors.push(`Step '${stepId}' cannot depend on itself (self-dependency detected).`);
        }
      }
    }

    // Stop early if graph construction has reference errors
    if (errors.length > 0) {
      return { valid: false, errors, warnings };
    }

    // Cycle detection via Depth-First Search (DFS) with 3-color marking
    // 0: unvisited, 1: visiting (in stack), 2: visited
    const state = new Map<string, number>();
    for (const stepId of stepIdSet) {
      state.set(stepId, 0);
    }

    let cycleFound = false;
    const cyclePath: string[] = [];

    const dfs = (node: string, pathStack: string[]): boolean => {
      state.set(node, 1);
      pathStack.push(node);

      const deps = graph.get(node) || [];
      for (const dep of deps) {
        const depState = state.get(dep);
        if (depState === 1) {
          // Found back-edge -> cycle
          cycleFound = true;
          const cycleStartIndex = pathStack.indexOf(dep);
          const cycleNodes = pathStack.slice(cycleStartIndex).concat([dep]);
          errors.push(
            `Dependency cycle detected: ${cycleNodes.join(" -> ")}.`,
          );
          return true;
        }
        if (depState === 0) {
          if (dfs(dep, pathStack)) return true;
        }
      }

      pathStack.pop();
      state.set(node, 2);
      return false;
    };

    for (const stepId of stepIdSet) {
      if (state.get(stepId) === 0) {
        if (dfs(stepId, [])) break;
      }
    }

    if (cycleFound) {
      return { valid: false, errors, warnings };
    }

    // Deterministic Topological Sort (Kahn's Algorithm with index tie-breaking)
    const inDegree = new Map<string, number>();
    for (const stepId of stepIdSet) {
      inDegree.set(stepId, 0);
      reverseGraph.set(stepId, []);
    }

    for (const [stepId, deps] of graph.entries()) {
      inDegree.set(stepId, deps.length);
      for (const depId of deps) {
        const rev = reverseGraph.get(depId) || [];
        rev.push(stepId);
        reverseGraph.set(depId, rev);
      }
    }

    // Initial ready queue (in-degree 0) sorted by original step index for determinism
    const originalIndexMap = new Map<string, number>();
    plan.steps.forEach((s, idx) => originalIndexMap.set(s.id, idx));

    const readyQueue: string[] = [];
    for (const [stepId, deg] of inDegree.entries()) {
      if (deg === 0) readyQueue.push(stepId);
    }
    readyQueue.sort(
      (a, b) => (originalIndexMap.get(a) ?? 0) - (originalIndexMap.get(b) ?? 0),
    );

    const orderedStepIds: string[] = [];
    while (readyQueue.length > 0) {
      const current = readyQueue.shift()!;
      orderedStepIds.push(current);

      const dependents = reverseGraph.get(current) || [];
      for (const dep of dependents) {
        const deg = (inDegree.get(dep) || 1) - 1;
        inDegree.set(dep, deg);
        if (deg === 0) {
          readyQueue.push(dep);
          readyQueue.sort(
            (a, b) =>
              (originalIndexMap.get(a) ?? 0) - (originalIndexMap.get(b) ?? 0),
          );
        }
      }
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
      orderedStepIds,
    };
  }

  // -------------------------------------------------------------------------
  // 2. Lifecycle State Machine
  // -------------------------------------------------------------------------

  /**
   * Validates whether a proposed plan status transition is strictly allowed.
   */
  validateTransition(
    currentStatus: PlanStatus,
    targetStatus: PlanStatus,
  ): { allowed: boolean; reason?: string } {
    if (currentStatus === targetStatus) {
      return { allowed: true };
    }

    const transitions: Record<PlanStatus, ReadonlySet<PlanStatus>> = {
      created: new Set(["running", "paused", "recovery_required", "failed", "cancelled"]),
      running: new Set([
        "waiting_for_approval",
        "paused",
        "verifying",
        "completed",
        "failed",
        "cancelled",
        "outcome_unknown",
        "recovery_required",
      ]),
      waiting_for_approval: new Set(["running", "paused", "cancelled", "recovery_required"]),
      paused: new Set(["running", "failed", "cancelled", "recovery_required"]),
      verifying: new Set([
        "completed",
        "failed",
        "cancelled",
        "outcome_unknown",
        "recovery_required",
      ]),
      recovery_required: new Set(["running", "paused", "failed", "cancelled"]),
      outcome_unknown: new Set([
        "recovery_required",
        "failed",
        "cancelled",
        "paused",
      ]),
      completed: new Set([]), // Strictly terminal
      failed: new Set(["running", "recovery_required", "paused"]), // Only via explicit safe recovery
      cancelled: new Set([]), // Strictly terminal
    };

    const allowedTargets = transitions[currentStatus] || new Set();
    if (!allowedTargets.has(targetStatus)) {
      return {
        allowed: false,
        reason: `INVALID_LIFECYCLE_TRANSITION: Plan cannot transition from '${currentStatus}' to '${targetStatus}'.`,
      };
    }

    return { allowed: true };
  }

  /**
   * Transitions a plan to a target status with strict validation, agent privilege
   * guards, and durable execution + security audit trail logging.
   */
  transitionPlan(
    plan: OrchestratedTaskPlan,
    targetStatus: PlanStatus,
    opts?: { actor?: string; reason?: string },
  ): void {
    const actor = (opts?.actor || "orchestrator").trim().toLowerCase();
    if (NON_PRIVILEGED_AGENT_ROLES.has(actor) && targetStatus === "completed") {
      securityAuditLogger.logEvent({
        eventType: "SUSPICIOUS_TOOL_CALL",
        actor: { identityId: actor, role: "standard", ipAddress: "127.0.0.1" },
        target: { toolName: "transitionPlan", resource: `planner:plan:${plan.id}` },
        decision: "BLOCK",
        reason: `AGENT_PRIVILEGE_VIOLATION: Agent '${actor}' cannot declare canonical plan completion.`,
        riskLevel: "HIGH",
      });
      throw new Error(
        `AGENT_PRIVILEGE_VIOLATION: Agent '${actor}' is prohibited from declaring plan '${plan.id}' completed.`,
      );
    }

    const fromStatus = plan.status;
    const check = this.validateTransition(fromStatus, targetStatus);
    if (!check.allowed) {
      securityAuditLogger.logEvent({
        eventType: "SUSPICIOUS_TOOL_CALL",
        actor: { identityId: actor, role: "admin", ipAddress: "127.0.0.1" },
        target: { toolName: "transitionPlan", resource: `planner:plan:${plan.id}` },
        decision: "BLOCK",
        reason: check.reason || `INVALID_LIFECYCLE_TRANSITION: ${fromStatus} -> ${targetStatus}`,
        riskLevel: "MEDIUM",
      });
      throw new Error(check.reason);
    }

    if (fromStatus !== targetStatus) {
      plan.status = targetStatus;
      plan.updatedAt = new Date().toISOString();
      if (
        targetStatus === "completed" ||
        targetStatus === "failed" ||
        targetStatus === "cancelled" ||
        targetStatus === "paused" ||
        targetStatus === "recovery_required" ||
        targetStatus === "outcome_unknown"
      ) {
        delete plan.activeStepId;
        delete plan.activeStepIds;
      }
      if (Array.isArray(plan.executionLog)) {
        plan.executionLog.push({
          timestamp: plan.updatedAt,
          stepId: "plan",
          phase: "report",
          level: targetStatus === "failed" || targetStatus === "outcome_unknown" ? "warn" : "info",
          message: `state_transition: ${fromStatus} -> ${targetStatus} (actor=${actor}${opts?.reason ? `, reason=${opts.reason}` : ""})`,
        });
      }
      securityAuditLogger.logEvent({
        eventType: "TOOL_ALLOW",
        actor: { identityId: actor, role: "admin", ipAddress: "127.0.0.1" },
        target: { toolName: "transitionPlan", resource: `planner:plan:${plan.id}` },
        decision: "AUDIT",
        reason: `Plan transition ${fromStatus} -> ${targetStatus}${opts?.reason ? `: ${opts.reason}` : ""}`,
        riskLevel: targetStatus === "outcome_unknown" ? "MEDIUM" : "LOW",
      });
    } else {
      plan.updatedAt = new Date().toISOString();
    }
  }

  // -------------------------------------------------------------------------
  // 2.1 Centralized Step State Machine, Consistency & Convergence (Phase 17.7)
  // -------------------------------------------------------------------------

  validateStepTransition(
    currentStatus: StepStatus,
    targetStatus: StepStatus,
  ): { allowed: boolean; reason?: string } {
    if (currentStatus === targetStatus) {
      return { allowed: true };
    }
    const transitions: Record<StepStatus, ReadonlySet<StepStatus>> = {
      pending: new Set(["in_progress", "waiting_for_approval", "skipped", "failed", "outcome_unknown"]),
      in_progress: new Set(["completed", "failed", "pending", "skipped", "outcome_unknown", "waiting_for_approval"]),
      waiting_for_approval: new Set(["pending", "in_progress", "completed", "failed", "skipped", "outcome_unknown"]),
      failed: new Set(["pending", "completed", "outcome_unknown", "acknowledged_unverified"]),
      outcome_unknown: new Set(["completed", "acknowledged_unverified", "pending", "failed"]),
      acknowledged_unverified: new Set(["completed", "outcome_unknown", "failed"]),
      completed: new Set([]), // Terminal — prevents duplicate execution or state rollback
      skipped: new Set([]),   // Terminal
    };

    const allowed = transitions[currentStatus]?.has(targetStatus) ?? false;
    if (!allowed) {
      return {
        allowed: false,
        reason: `INVALID_STEP_TRANSITION: Step cannot transition from '${currentStatus}' to '${targetStatus}'.`,
      };
    }
    return { allowed: true };
  }

  transitionStep(
    plan: OrchestratedTaskPlan,
    stepId: string,
    targetStatus: StepStatus,
    opts?: {
      actor?: string;
      executionAttemptId?: string;
      reason?: string;
    },
  ): PlanStep {
    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) {
      throw new Error(`STEP_NOT_FOUND: Step '${stepId}' does not exist in plan '${plan.id}'.`);
    }

    const actor = (opts?.actor || "orchestrator").trim().toLowerCase();
    const isModifying = step.isDestructive || MODIFYING_TOOLS.has(step.toolName);
    if (
      NON_PRIVILEGED_AGENT_ROLES.has(actor) &&
      (targetStatus === "completed" || targetStatus === "in_progress") &&
      (isModifying || step.toolName === "_checkpoint")
    ) {
      securityAuditLogger.logEvent({
        eventType: "SUSPICIOUS_TOOL_CALL",
        actor: { identityId: actor, role: "standard", ipAddress: "127.0.0.1" },
        target: { toolName: step.toolName, resource: `planner:plan:${plan.id}:step:${stepId}` },
        decision: "BLOCK",
        reason: `AGENT_PRIVILEGE_VIOLATION: Agent '${actor}' cannot execute or complete privileged step '${stepId}'.`,
        riskLevel: "HIGH",
      });
      throw new Error(
        `AGENT_PRIVILEGE_VIOLATION: Agent '${actor}' is not authorized to transition modifying/checkpoint step '${stepId}' to '${targetStatus}'.`,
      );
    }

    // Prevent terminal completed/skipped steps from being reopened or silently rewritten
    if (step.status === "completed" && targetStatus === "completed") {
      if (
        opts?.executionAttemptId &&
        step.executionAttemptId &&
        opts.executionAttemptId !== step.executionAttemptId
      ) {
        throw new Error(
          `DUPLICATE_EXECUTION_REJECTED: Step '${stepId}' already completed under attempt '${step.executionAttemptId}'.`,
        );
      }
      return step;
    }

    // Ownership conflict check when a step is already in_progress under another active owner/attempt
    if (
      step.status === "in_progress" &&
      opts?.executionAttemptId &&
      step.executionAttemptId &&
      opts.executionAttemptId !== step.executionAttemptId &&
      actor !== "recovery" &&
      actor !== "cancel" &&
      actor !== "emergency_stop"
    ) {
      securityAuditLogger.logEvent({
        eventType: "SUSPICIOUS_TOOL_CALL",
        actor: { identityId: actor, role: "standard", ipAddress: "127.0.0.1" },
        target: { toolName: step.toolName, resource: `planner:plan:${plan.id}:step:${stepId}` },
        decision: "BLOCK",
        reason: `CONFLICTING_STEP_OWNERSHIP: Step '${stepId}' locked by attempt '${step.executionAttemptId}'.`,
        riskLevel: "MEDIUM",
      });
      throw new Error(
        `CONFLICTING_STEP_OWNERSHIP: Step '${stepId}' is actively owned by attempt '${step.executionAttemptId}'.`,
      );
    }

    if (
      step.status === "in_progress" &&
      step.assignedAgent &&
      opts?.actor &&
      actor !== step.assignedAgent.toLowerCase() &&
      !["orchestrator", "coordinator", "step_executor", "recovery", "cancel", "emergency_stop"].includes(actor)
    ) {
      throw new Error(
        `CONFLICTING_AGENT_OWNERSHIP: Step '${stepId}' is assigned to '${step.assignedAgent}', rejected update from '${actor}'.`,
      );
    }

    const check = this.validateStepTransition(step.status, targetStatus);
    if (!check.allowed) {
      securityAuditLogger.logEvent({
        eventType: "SUSPICIOUS_TOOL_CALL",
        actor: { identityId: actor, role: "standard", ipAddress: "127.0.0.1" },
        target: { toolName: step.toolName, resource: `planner:plan:${plan.id}:step:${stepId}` },
        decision: "BLOCK",
        reason: check.reason || `INVALID_STEP_TRANSITION: ${step.status} -> ${targetStatus}`,
        riskLevel: "MEDIUM",
      });
      throw new Error(check.reason);
    }

    step.status = targetStatus;
    step.lastUpdatedBy = actor;
    if (targetStatus === "in_progress" && opts?.executionAttemptId) {
      step.executionAttemptId = opts.executionAttemptId;
    } else if (
      targetStatus === "pending" ||
      targetStatus === "failed" ||
      targetStatus === "skipped" ||
      targetStatus === "outcome_unknown"
    ) {
      delete step.executionAttemptId;
    }
    plan.updatedAt = new Date().toISOString();
    return step;
  }

  /**
   * Validates holistic consistency between plan.status, step statuses, verification
   * status, agent handoffs, and execution history. Flags uncertain/unverified state
   * cleanly as UNVERIFIED or INCONSISTENT instead of claiming false completion.
   */
  validatePlanStateConsistency(plan: TaskPlan): PlanConsistencyReport {
    const issues: string[] = [];
    const uncertainSet = new Set<string>(Array.isArray(plan.uncertainStepIds) ? plan.uncertainStepIds : []);
    let hasUnverifiedOnly = false;

    const isTerminal =
      plan.status === "completed" ||
      plan.status === "failed" ||
      plan.status === "cancelled" ||
      plan.status === "outcome_unknown";

    if (isTerminal && (plan.activeStepId || (Array.isArray(plan.activeStepIds) && plan.activeStepIds.length > 0))) {
      issues.push(
        `Plan in terminal status '${plan.status}' still references active in-flight steps.`,
      );
    }

    const stepIds = new Set(plan.steps.map((s) => s.id));
    if (Array.isArray(plan.activeStepIds)) {
      for (const activeId of plan.activeStepIds) {
        if (!stepIds.has(activeId)) {
          issues.push(`activeStepIds references unknown step '${activeId}'.`);
        }
      }
    }

    for (const step of plan.steps) {
      if (
        step.status === "outcome_unknown" ||
        step.status === "acknowledged_unverified" ||
        step.verificationStatus === "outcome_unknown" ||
        step.verificationStatus === "acknowledged_unverified"
      ) {
        uncertainSet.add(step.id);
        hasUnverifiedOnly = true;
      }

      if (plan.status === "completed") {
        if (step.status !== "completed" && step.status !== "skipped") {
          issues.push(`Completed plan contains step '${step.id}' in non-terminal status '${step.status}'.`);
        }
        if (
          step.verificationStatus === "outcome_unknown" ||
          step.verificationStatus === "acknowledged_unverified" ||
          step.verificationStatus === "verified_failure"
        ) {
          hasUnverifiedOnly = true;
          issues.push(`Completed plan contains unverified/failed step '${step.id}' (${step.verificationStatus}).`);
        }
        const isModifying = step.isDestructive || MODIFYING_TOOLS.has(step.toolName);
        if (isModifying) {
          const hasEvidence =
            Boolean(step.completedAt) ||
            Boolean(step.result) ||
            Boolean(step.observedState) ||
            Boolean(step.reconciliation);
          if (!hasEvidence) {
            issues.push(`Modifying step '${step.id}' is marked completed with no execution or reconciliation evidence.`);
          }
        }
      }
    }

    if (plan.status === "completed") {
      if (uncertainSet.size > 0) {
        hasUnverifiedOnly = true;
        issues.push(`Completed plan has unresolved uncertain steps: [${[...uncertainSet].join(", ")}].`);
      }
      if (plan.verificationReport && plan.verificationReport.verified === false) {
        hasUnverifiedOnly = true;
        issues.push(`VerificationReport indicates verified=false (${plan.verificationReport.summary}).`);
      }
    }

    let status: PlanConsistencyStatus = "CONSISTENT";
    if (issues.length > 0) {
      status = hasUnverifiedOnly ? "UNVERIFIED" : "INCONSISTENT";
    } else if (hasUnverifiedOnly || plan.status === "outcome_unknown" || plan.status === "recovery_required") {
      status = "UNVERIFIED";
    }

    plan.consistencyStatus = status;
    plan.consistencyIssues = issues;

    return {
      consistent: status === "CONSISTENT",
      status,
      issues,
      uncertainStepIds: [...uncertainSet],
    };
  }

  /**
   * Atomically persists a cross-agent handoff on the canonical TaskPlan.
   * Enforces owner/project isolation and rejects mutations on terminal cancelled/completed plans.
   */
  async recordAgentHandoff(
    planId: string,
    handoff: Omit<AgentHandoffRecord, "id" | "planId" | "timestamp">,
    options?: { ownerId?: string; callerRole?: string; projectId?: string },
  ): Promise<OrchestratedTaskPlan> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const plan = (await this._store.getPlan(planId)) as OrchestratedTaskPlan | undefined;
      if (!plan) {
        throw new Error(`Plan '${planId}' not found.`);
      }
      this._assertCanonicalMutationAccess(plan, options);
      if (plan.status === "cancelled" || plan.status === "completed") {
        throw new Error(
          `CONFLICTING_PLAN_STATE: Cannot record agent handoff on terminal plan '${planId}' (status='${plan.status}').`,
        );
      }

      const expectedVer = plan.version;
      const nowIso = new Date().toISOString();
      const record: AgentHandoffRecord = {
        id: `ho_${crypto.randomUUID().slice(0, 8)}`,
        planId,
        timestamp: nowIso,
        ...handoff,
      };
      if (!Array.isArray(plan.agentHandoffs)) {
        plan.agentHandoffs = [];
      }
      plan.agentHandoffs.push(record);
      if (record.stepId && record.toAgent) {
        const targetStep = plan.steps.find((s) => s.id === record.stepId);
        if (targetStep && targetStep.status === "pending") {
          targetStep.assignedAgent = record.toAgent;
        }
      }
      plan.executionLog.push({
        timestamp: nowIso,
        stepId: record.stepId || "plan",
        phase: "plan",
        level: record.status === "rejected" || record.status === "failed" ? "warn" : "info",
        message: `agent_handoff: ${record.fromAgent} -> ${record.toAgent} (${record.action}, status=${record.status})`,
      });
      securityAuditLogger.logEvent({
        eventType: record.status === "rejected" ? "TOOL_BLOCKED" : "TOOL_ALLOW",
        actor: {
          identityId: options?.ownerId || record.fromAgent,
          role: (options?.callerRole as any) || "standard",
          ipAddress: "127.0.0.1",
        },
        target: { toolName: "agentHandoff", resource: `planner:plan:${planId}` },
        decision: record.status === "rejected" ? "BLOCK" : "AUDIT",
        reason: `Handoff ${record.fromAgent} -> ${record.toAgent}: ${record.action} (${record.status})`,
        riskLevel: "LOW",
      });

      try {
        return (await this._store.savePlanAtomic(plan, expectedVer)) as OrchestratedTaskPlan;
      } catch (err: any) {
        if (!String(err?.message || "").includes("STALE_UPDATE_DETECTED")) throw err;
      }
    }
    throw new Error(`STALE_UPDATE_DETECTED: Concurrent contention recording handoff on plan '${planId}'.`);
  }

  /**
   * Creates or attaches a canonical persisted TaskPlan for multi-agent, coding,
   * or recovery coordinators so all subsystems converge on PlanStore + TaskOrchestrator.
   */
  async createCanonicalTrackedPlan(params: {
    planId?: string;
    goal: Goal;
    steps: PlanStep[];
    sourceCoordinator: "planner" | "multiagent" | "coding" | "recovery" | "workflow";
    externalCorrelationId: string;
    ownerId?: string;
    ownerRole?: string;
    projectId?: string;
    budget?: Partial<ExecutionBudget>;
  }): Promise<OrchestratedTaskPlan> {
    const id = params.planId || crypto.randomUUID();
    const existing = (await this._store.getPlan(id)) as OrchestratedTaskPlan | undefined;
    if (existing) {
      this._assertCanonicalMutationAccess(existing, {
        ownerId: params.ownerId,
        callerRole: params.ownerRole,
        projectId: params.projectId,
      });
      return existing;
    }

    const now = new Date().toISOString();
    const plan: OrchestratedTaskPlan = {
      id,
      ...(params.ownerId ? { ownerId: params.ownerId } : {}),
      ...(params.ownerRole ? { ownerRole: params.ownerRole } : {}),
      ...(params.projectId ? { projectId: params.projectId } : {}),
      goal: params.goal,
      status: "created",
      steps: params.steps,
      executionLog: [
        {
          timestamp: now,
          stepId: "plan",
          phase: "understand",
          level: "info",
          message: `Canonical tracked plan created by ${params.sourceCoordinator} (correlation=${params.externalCorrelationId}).`,
        },
      ],
      artifacts: [],
      checkpoints: [],
      uncertainStepIds: [],
      agentHandoffs: [],
      sourceCoordinator: params.sourceCoordinator,
      externalCorrelationId: params.externalCorrelationId,
      budget: normalizeExecutionBudget(params.budget),
      budgetUsage: initExecutionBudgetUsage(),
      consistencyStatus: "CONSISTENT",
      createdAt: now,
      updatedAt: now,
      version: 1,
    };

    const validation = this.validatePlanGraph(plan);
    if (!validation.valid) {
      throw new Error(`PLAN_VALIDATION_FAILED: ${validation.errors.join("; ")}`);
    }

    this.createCheckpoint(plan, { boundaryType: "initial" });
    return (await this._store.savePlanAtomic(plan, 0)) as OrchestratedTaskPlan;
  }

  /**
   * Atomically converges an external step/plan execution or self-correction recovery
   * outcome onto the canonical TaskPlan without allowing stale overwrites or fake success.
   */
  async syncExternalExecutionOutcome(
    planId: string,
    params: {
      stepId?: string;
      actor: string;
      targetStepStatus?: StepStatus;
      targetPlanStatus?: PlanStatus;
      verificationStatus?: PlanStep["verificationStatus"];
      output?: unknown;
      error?: string;
      expectedVersion?: number;
      ownerId?: string;
      callerRole?: string;
      projectId?: string;
      reason?: string;
    },
  ): Promise<OrchestratedTaskPlan> {
    const plan = (await this._store.getPlan(planId)) as OrchestratedTaskPlan | undefined;
    if (!plan) {
      throw new Error(`Plan '${planId}' not found.`);
    }
    this._assertCanonicalMutationAccess(plan, params);

    if (
      params.expectedVersion !== undefined &&
      plan.version !== params.expectedVersion
    ) {
      throw new Error(
        `STALE_UPDATE_DETECTED: Expected plan version ${params.expectedVersion} but found ${plan.version} on plan '${planId}'.`,
      );
    }

    if (plan.status === "cancelled" || plan.status === "completed") {
      throw new Error(
        `CONFLICTING_PLAN_STATE: Cannot mutate terminal plan '${planId}' in status '${plan.status}'.`,
      );
    }

    const saveVer = plan.version;
    if (params.stepId && params.targetStepStatus) {
      const targetStep = plan.steps.find((s) => s.id === params.stepId);
      if (
        targetStep &&
        targetStep.status === "pending" &&
        (params.targetStepStatus === "completed" ||
          params.targetStepStatus === "failed" ||
          params.targetStepStatus === "outcome_unknown")
      ) {
        this.transitionStep(plan, params.stepId, "in_progress", {
          actor: params.actor,
          reason: params.reason,
        });
      }
      const updated = this.transitionStep(plan, params.stepId, params.targetStepStatus, {
        actor: params.actor,
        reason: params.reason,
      });
      if (params.verificationStatus) {
        updated.verificationStatus = params.verificationStatus;
      }
      if (params.output !== undefined || params.error !== undefined) {
        updated.result = {
          output: params.output ?? null,
          elapsedMs: 0,
          ...(params.error ? { error: params.error } : {}),
          evaluation: {
            status: params.error || updated.status === "failed" || updated.status === "outcome_unknown"
              ? "critical_failure"
              : "success",
            score: params.error || updated.status === "failed" || updated.status === "outcome_unknown" ? 0 : 1,
            reason: params.reason || params.error || "Converged external execution outcome",
            suggestedAction: params.error ? "abort" : "proceed",
          },
        };
      }
      if (updated.status === "completed") {
        updated.completedAt = updated.completedAt || new Date().toISOString();
      }
      if (updated.status === "outcome_unknown" || updated.verificationStatus === "outcome_unknown") {
        plan.uncertainStepIds = Array.isArray(plan.uncertainStepIds) ? plan.uncertainStepIds : [];
        if (!plan.uncertainStepIds.includes(updated.id)) {
          plan.uncertainStepIds.push(updated.id);
        }
      } else if (
        updated.status === "completed" &&
        updated.verificationStatus === "verified_success" &&
        Array.isArray(plan.uncertainStepIds)
      ) {
        plan.uncertainStepIds = plan.uncertainStepIds.filter((id) => id !== updated.id);
      }
    }

    if (params.targetPlanStatus) {
      if (params.targetPlanStatus === "completed") {
        // Strict verification gate: disallow completing when any step/report is unverified
        const preCheck = this.validatePlanStateConsistency({
          ...plan,
          status: "completed",
        });
        if (!preCheck.consistent) {
          this.transitionPlan(plan, "outcome_unknown", {
            actor: params.actor,
            reason: `Blocked false completion: ${preCheck.issues.join("; ")}`,
          });
        } else {
          this.transitionPlan(plan, "completed", {
            actor: params.actor,
            reason: params.reason,
          });
          plan.completedAt = plan.completedAt || new Date().toISOString();
        }
      } else {
        this.transitionPlan(plan, params.targetPlanStatus, {
          actor: params.actor,
          reason: params.reason,
        });
      }
    }

    this.validatePlanStateConsistency(plan);
    const convergedStatus = plan.status as PlanStatus;
    this.createCheckpoint(plan, {
      stepId: params.stepId,
      boundaryType:
        convergedStatus === "completed"
          ? "completed"
          : convergedStatus === "cancelled"
            ? "cancelled"
            : "post_verification",
    });

    return (await this._store.savePlanAtomic(plan, saveVer)) as OrchestratedTaskPlan;
  }

  private _assertCanonicalMutationAccess(
    plan: TaskPlan,
    options?: { ownerId?: string; callerRole?: string; projectId?: string },
  ): void {
    const role = (options?.callerRole || "").toLowerCase();
    if (role === "guest" || role === "read_only") {
      throw new Error(`PERMISSION_DENIED: Role '${role}' cannot mutate canonical task plan '${plan.id}'.`);
    }
    if (options?.projectId && plan.projectId && plan.projectId !== options.projectId) {
      throw new Error(
        `CROSS_PROJECT_ACCESS_DENIED: Plan belongs to '${plan.projectId}', caller specified '${options.projectId}'.`,
      );
    }
    if (
      plan.ownerId &&
      options?.ownerId &&
      role !== "admin" &&
      plan.ownerId !== options.ownerId
    ) {
      throw new Error(`PLAN_OWNERSHIP_DENIED: Plan '${plan.id}' belongs to another operator.`);
    }
  }

  // -------------------------------------------------------------------------
  // 3. Checkpoint Management
  // -------------------------------------------------------------------------

  /**
   * Captures a durable, trustworthy execution checkpoint at a safe boundary.
   * Monotonically increments plan version and strips any credentials/tokens.
   */
  createCheckpoint(
    plan: OrchestratedTaskPlan,
    options?: {
      stepId?: string;
      boundaryType?: TaskCheckpointBoundaryType;
      correlationId?: string;
    },
  ): TaskCheckpoint {
    const nextVersion = (plan.version ?? 0) + 1;
    plan.version = nextVersion;

    const completedStepIds = plan.steps
      .filter((s) => s.status === "completed")
      .map((s) => s.id);

    const pendingStepIds = plan.steps
      .filter((s) => s.status === "pending" || s.status === "waiting_for_approval")
      .map((s) => s.id);

    const verifiedStepOutcomes: Record<
      string,
      { status: string; verifiedAt: string; argsHash?: string }
    > = {};

    for (const step of plan.steps) {
      if (step.status === "completed") {
        verifiedStepOutcomes[step.id] = {
          status: "completed",
          verifiedAt: step.completedAt || new Date().toISOString(),
          argsHash: step.argsHash,
        };
      }
    }

    const lastSafeBoundaryStepId =
      completedStepIds.length > 0
        ? completedStepIds[completedStepIds.length - 1]
        : undefined;

    const uncertainStepIds = Array.isArray(plan.uncertainStepIds)
      ? [...plan.uncertainStepIds]
      : [];

    const checkpoint: TaskCheckpoint = {
      id: crypto.randomUUID(),
      planId: plan.id,
      projectId: plan.projectId,
      version: nextVersion,
      stepId: options?.stepId,
      stepPhase: options?.stepId
        ? plan.steps.find((s) => s.id === options.stepId)?.phase
        : undefined,
      boundaryType: options?.boundaryType || "pre_dispatch",
      completedStepIds,
      pendingStepIds,
      verifiedStepOutcomes,
      lastSafeBoundaryStepId,
      uncertainStepIds,
      createdAt: new Date().toISOString(),
      auditCorrelationId: options?.correlationId || crypto.randomUUID(),
    };

    // Scrub any sensitive data before persisting
    const scrubbed = scrubSensitiveData(checkpoint);

    if (!Array.isArray(plan.checkpoints)) {
      plan.checkpoints = [];
    }
    plan.checkpoints.push(scrubbed);

    // Keep bounded history
    if (plan.checkpoints.length > MAX_CHECKPOINTS) {
      plan.checkpoints.splice(0, plan.checkpoints.length - MAX_CHECKPOINTS);
    }

    return scrubbed;
  }

  /**
   * Verifies the structural integrity and project isolation of a checkpoint.
   */
  validateCheckpointIntegrity(
    plan: OrchestratedTaskPlan,
    checkpoint: TaskCheckpoint,
  ): { valid: boolean; reason?: string } {
    if (!checkpoint || typeof checkpoint !== "object") {
      return { valid: false, reason: "Checkpoint record is null or malformed." };
    }

    if (checkpoint.planId !== plan.id) {
      return {
        valid: false,
        reason: `CHECKPOINT_PLAN_MISMATCH: Checkpoint belongs to plan '${checkpoint.planId}', not '${plan.id}'.`,
      };
    }

    // Strict project isolation
    if (plan.projectId !== undefined && plan.projectId !== null) {
      if (checkpoint.projectId !== plan.projectId) {
        return {
          valid: false,
          reason: `CROSS_PROJECT_CHECKPOINT_MISMATCH: Checkpoint projectId '${checkpoint.projectId}' does not match plan canonical projectId '${plan.projectId}'.`,
        };
      }
    } else if (checkpoint.projectId !== undefined && checkpoint.projectId !== null) {
      return {
        valid: false,
        reason: `UNSCOPED_PLAN_CHECKPOINT_MISMATCH: Checkpoint claims projectId '${checkpoint.projectId}' but plan is unscoped.`,
      };
    }

    if (typeof checkpoint.version !== "number" || checkpoint.version <= 0) {
      return { valid: false, reason: "Checkpoint version must be a positive integer." };
    }

    const stepIdSet = new Set(plan.steps.map((s) => s.id));
    for (const compId of checkpoint.completedStepIds) {
      if (!stepIdSet.has(compId)) {
        return {
          valid: false,
          reason: `Checkpoint references completed step '${compId}' which does not exist in plan.`,
        };
      }
    }

    return { valid: true };
  }

  // -------------------------------------------------------------------------
  // 4. Cancellation & Safe Stopping
  // -------------------------------------------------------------------------

  /**
   * Cancels a plan. Signals abort to active executions, halts further step dispatch,
   * captures an uncertain boundary for in-flight destructive steps, expires pending
   * confirmation tokens, and enforces cancellation terminality.
   */
  async cancelTask(
    planId: string,
    reason = "Cancelled by user",
    options?: { projectId?: string },
  ): Promise<OrchestratedTaskPlan> {
    if (emergencyStopCoordinator.isActive()) {
      // Emergency Stop takes priority
      console.warn("[TaskOrchestrator] Emergency Stop active during cancellation request.");
    }

    const plan = (await this._store.getPlan(planId)) as OrchestratedTaskPlan | undefined;
    if (!plan) {
      throw new Error(`Plan '${planId}' not found.`);
    }

    // Project isolation check
    if (options?.projectId) {
      if (plan.projectId !== options.projectId) {
        throw new Error(
          `CROSS_PROJECT_ACCESS_DENIED: Plan belongs to project '${plan.projectId}', caller specified '${options.projectId}'.`,
        );
      }
    }

    // Cancellation is strictly terminal
    if (plan.status === "cancelled") {
      return plan;
    }

    if (plan.status === "completed") {
      throw new Error(`Cannot cancel plan '${planId}' because it has already completed.`);
    }

    // Propagate abort signal to in-flight executions BEFORE mutating state, and
    // register transition barrier so executePlan sees durable 'cancelled' state.
    let releaseTransition!: () => void;
    const transitionBarrier = new Promise<void>((r) => {
      releaseTransition = r;
    });
    this.registerPendingTransition(planId, transitionBarrier);
    try {
      const expectedVersion = plan.version;
      this.abortExecution(planId, reason);

      // Interrupted in-flight steps (single or parallel wave) must be evaluated safely
      this._markInterruptedStepsOnCancel(plan);

      // Expire all pending confirmation tokens and continuation grants immediately
      checkpointManager.expireAll(planId);
      checkpointManager.syncPlanPersistence(plan);
      this.revokeContinuationGrants(planId);
      delete plan.pendingCheckpointId;

      // Transition to terminal cancelled status
      this.transitionPlan(plan, "cancelled");
      plan.cancelledAt = new Date().toISOString();
      plan.cancellationReason = reason;

      // Capture final cancellation checkpoint
      this.createCheckpoint(plan, {
        boundaryType: "cancelled",
      });

      try {
        await this._store.savePlanAtomic(plan, expectedVersion);
      } catch (err: any) {
        if (String(err?.message || "").includes("STALE_UPDATE_DETECTED")) {
          const latest = (await this._store.getPlan(planId)) as OrchestratedTaskPlan | undefined;
          if (!latest) throw new Error(`Plan '${planId}' not found.`);
          if (latest.status === "cancelled") return latest;
          if (latest.status === "completed") {
            throw new Error(`Cannot cancel plan '${planId}' because it has already completed.`);
          }
          const latestVer = latest.version;
          this._markInterruptedStepsOnCancel(latest);
          checkpointManager.expireAll(planId);
          checkpointManager.syncPlanPersistence(latest);
          this.revokeContinuationGrants(planId);
          delete latest.pendingCheckpointId;
          this.transitionPlan(latest, "cancelled");
          latest.cancelledAt = new Date().toISOString();
          latest.cancellationReason = reason;
          this.createCheckpoint(latest, { boundaryType: "cancelled" });
          await this._store.savePlanAtomic(latest, latestVer);
          return latest;
        }
        throw err;
      }
      return plan;
    } finally {
      releaseTransition();
    }
  }

  // -------------------------------------------------------------------------
  // 5. Safe Recovery & Resumption
  // -------------------------------------------------------------------------

  /**
   * Resumes or reconciles a plan from its last verified checkpoint.
   * Enforces:
   *   - Emergency Stop / Security Lockdown precedence (recovery rejected if active)
   *   - Strict project isolation (Project A plans cannot be recovered by Project B)
   *   - Terminal state protection (cancelled or completed plans cannot be recovered)
   *   - In-flight interrupted destructive steps are flagged as uncertain and NOT replayed automatically
   *   - Reconciles step states to a verified safe boundary
   *   - Invalidation of expired or consumed confirmation tokens
   */
  async recoverPlan(
    planId: string,
    options?: RecoveryOptions,
  ): Promise<RecoveryResult> {
    runtimeMetrics.incrementCounter("task_recovery_attempted_total");
    const actorIdentity = options?.callerIdentity || "system";

    if (this._recoveryLocks.has(planId)) {
      return {
        recovered: false,
        planId,
        unresolvedSteps: [],
        reason: `RECOVERY_IN_PROGRESS: Recovery for plan '${planId}' is already in progress.`,
      };
    }

    if (this.isPlanLocked(planId)) {
      return {
        recovered: false,
        planId,
        unresolvedSteps: [],
        reason: `RECOVERY_BLOCKED_PLAN_EXECUTING: Cannot recover plan '${planId}' while an execution lock is active.`,
      };
    }

    this._recoveryLocks.add(planId);
    try {
      if (emergencyStopCoordinator.isActive()) {
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: { identityId: actorIdentity, role: (options?.callerRole as any) || "standard", ipAddress: "127.0.0.1" },
          target: { toolName: "recoverPlan", resource: `planner:plan:${planId}` },
          decision: "BLOCK",
          reason: "EMERGENCY_STOP_ACTIVE: Plan recovery blocked.",
          riskLevel: "HIGH",
        });
        return {
          recovered: false,
          planId,
          unresolvedSteps: [],
          reason:
            "EMERGENCY_STOP_ACTIVE: Cannot recover task plans while Emergency Stop is active.",
        };
      }

      if (securityPolicyEngine.getMode() === "LOCKDOWN") {
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: { identityId: actorIdentity, role: (options?.callerRole as any) || "standard", ipAddress: "127.0.0.1" },
          target: { toolName: "recoverPlan", resource: `planner:plan:${planId}` },
          decision: "BLOCK",
          reason: "SECURITY_LOCKDOWN_ACTIVE: Plan recovery blocked.",
          riskLevel: "HIGH",
        });
        return {
          recovered: false,
          planId,
          unresolvedSteps: [],
          reason:
            "SECURITY_LOCKDOWN_ACTIVE: Cannot recover task plans during Security Lockdown.",
        };
      }

      const plan = (await this._store.getPlan(planId)) as OrchestratedTaskPlan | undefined;
      if (!plan) {
        return {
          recovered: false,
          planId,
          unresolvedSteps: [],
          reason: `PLAN_NOT_FOUND: Plan '${planId}' does not exist.`,
        };
      }

      // Strict project isolation check
      if (options?.projectId !== undefined && options?.projectId !== null) {
        if (plan.projectId !== options.projectId) {
          securityAuditLogger.logEvent({
            eventType: "TOOL_BLOCKED",
            actor: { identityId: actorIdentity, role: (options?.callerRole as any) || "standard", ipAddress: "127.0.0.1" },
            target: { toolName: "recoverPlan", resource: `planner:plan:${planId}` },
            decision: "BLOCK",
            reason: "CROSS_PROJECT_RECOVERY_DENIED",
            riskLevel: "HIGH",
          });
          return {
            recovered: false,
            planId,
            unresolvedSteps: [],
            reason: `CROSS_PROJECT_RECOVERY_DENIED: Plan belongs to project '${plan.projectId}', caller requested '${options.projectId}'.`,
          };
        }
      }

      // Terminal states cannot be recovered
      if (plan.status === "cancelled") {
        return {
          recovered: false,
          planId,
          unresolvedSteps: [],
          reason:
            "CANNOT_RECOVER_CANCELLED_PLAN: Plan was cancelled and cannot be resumed or recovered.",
        };
      }

      if (plan.status === "completed") {
        return {
          recovered: false,
          planId,
          unresolvedSteps: [],
          reason:
            "PLAN_ALREADY_COMPLETED: Plan has already successfully completed all steps.",
        };
      }

      const initialVersion = plan.version;
      const originalStatus = plan.status;

      // Validate ALL durable checkpoints & version monotonicity
      const checkpoints = plan.checkpoints || [];
      let latestCheckpoint: TaskCheckpoint | undefined =
        checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : undefined;

      for (const ckpt of checkpoints) {
        const integrity = this.validateCheckpointIntegrity(plan, ckpt);
        if (!integrity.valid) {
          securityAuditLogger.logEvent({
            eventType: "SUSPICIOUS_TOOL_CALL",
            actor: { identityId: actorIdentity, role: (options?.callerRole as any) || "standard", ipAddress: "127.0.0.1" },
            target: { toolName: "recoverPlan", resource: `planner:plan:${planId}` },
            decision: "BLOCK",
            reason: `CHECKPOINT_INTEGRITY_COMPROMISED: ${integrity.reason}`,
            riskLevel: "HIGH",
          });
          return {
            recovered: false,
            planId,
            unresolvedSteps: [],
            reason: `CHECKPOINT_INTEGRITY_COMPROMISED: ${integrity.reason}`,
          };
        }
      }

      if (
        latestCheckpoint &&
        typeof plan.version === "number" &&
        latestCheckpoint.version > plan.version
      ) {
        const msg = `Plan version (${plan.version}) is older than latest durable checkpoint version (${latestCheckpoint.version}).`;
        securityAuditLogger.logEvent({
          eventType: "SUSPICIOUS_TOOL_CALL",
          actor: { identityId: actorIdentity, role: (options?.callerRole as any) || "standard", ipAddress: "127.0.0.1" },
          target: { toolName: "recoverPlan", resource: `planner:plan:${planId}` },
          decision: "BLOCK",
          reason: `CHECKPOINT_INTEGRITY_COMPROMISED: ${msg}`,
          riskLevel: "HIGH",
        });
        return {
          recovered: false,
          planId,
          unresolvedSteps: [],
          reason: `CHECKPOINT_INTEGRITY_COMPROMISED: ${msg}`,
        };
      }

      // Restore & validate persisted approval checkpoints (never reviving approved tokens)
      const approvalRestore = checkpointManager.restoreFromPersisted(
        plan.approvalCheckpoints,
        plan,
      );
      if (approvalRestore.tamperedIds.length > 0) {
        const msg = `Tampered or mismatched approval checkpoint(s) detected: [${approvalRestore.tamperedIds.join(", ")}].`;
        securityAuditLogger.logEvent({
          eventType: "SUSPICIOUS_TOOL_CALL",
          actor: { identityId: actorIdentity, role: (options?.callerRole as any) || "standard", ipAddress: "127.0.0.1" },
          target: { toolName: "recoverPlan", resource: `planner:plan:${planId}` },
          decision: "BLOCK",
          reason: `CHECKPOINT_INTEGRITY_COMPROMISED: ${msg}`,
          riskLevel: "HIGH",
        });
        return {
          recovered: false,
          planId,
          unresolvedSteps: [],
          reason: `CHECKPOINT_INTEGRITY_COMPROMISED: ${msg}`,
        };
      }

      // Reconcile step states
      if (!Array.isArray(plan.uncertainStepIds)) {
        plan.uncertainStepIds = [];
      }

      for (const step of plan.steps) {
        if (step.status === "in_progress") {
          const isModifying =
            step.isDestructive || MODIFYING_TOOLS.has(step.toolName);
          if (isModifying) {
            if (!plan.uncertainStepIds.includes(step.id)) {
              plan.uncertainStepIds.push(step.id);
            }
            step.status = "failed";
            step.verificationStatus = "outcome_unknown";
            step.result = {
              output: null,
              elapsedMs: 0,
              error:
                "INTERRUPTED_UNCERTAIN_OUTCOME: Modifying step was interrupted in-flight; side-effect outcome is uncertain.",
              evaluation: {
                status: "critical_failure",
                score: 0,
                reason: "Interrupted in-flight destructive step",
                suggestedAction: "abort",
              },
            };
          } else {
            // Non-destructive step: safe to reset to pending
            step.status = "pending";
            step.verificationStatus = undefined;
            delete step.startedAt;
          }
        } else if (
          step.status === "completed" &&
          (step.isDestructive || MODIFYING_TOOLS.has(step.toolName)) &&
          !step.completedAt &&
          !step.result &&
          !step.observedState &&
          !latestCheckpoint?.verifiedStepOutcomes?.[step.id]
        ) {
          // A destructive step claiming `completed` without any completion evidence
          // is flagged for reconciliation instead of blindly trusted.
          if (!plan.uncertainStepIds.includes(step.id)) {
            plan.uncertainStepIds.push(step.id);
          }
          step.status = "failed";
          step.verificationStatus = "outcome_unknown";
        }
      }

      // Handle interrupted verification phase without a verification report
      if (originalStatus === "verifying" && !plan.verificationReport) {
        for (const step of plan.steps) {
          if (
            (step.isDestructive || MODIFYING_TOOLS.has(step.toolName)) &&
            step.status === "completed" &&
            step.verificationStatus !== "verified_success"
          ) {
            if (!plan.uncertainStepIds.includes(step.id)) {
              plan.uncertainStepIds.push(step.id);
            }
          }
        }
      }

      // Invalidate stale or expired confirmation tokens (including unconsumed approved tokens)
      if (plan.pendingCheckpointId) {
        const cp = checkpointManager.get(plan.pendingCheckpointId);
        if (!cp || cp.status !== "pending") {
          delete plan.pendingCheckpointId;
        }
      }
      checkpointManager.syncPlanPersistence(plan);

      // If uncertain steps exist and forceReconciliation is not explicitly requested:
      // Safe recovery establishes the boundary but halts before dispatching uncertain work
      if (plan.uncertainStepIds.length > 0 && !options?.forceReconciliation) {
        const targetUncertainStatus: PlanStatus =
          options?.startupReconciliation
            ? originalStatus === "verifying"
              ? "outcome_unknown"
              : "recovery_required"
            : "paused";
        this.transitionPlan(plan, targetUncertainStatus);
        this.createCheckpoint(plan, {
          boundaryType: "recovery",
        });
        await this._store.savePlanAtomic(plan, initialVersion);
        securityAuditLogger.logEvent({
          eventType: "TOOL_ALLOW",
          actor: { identityId: actorIdentity, role: (options?.callerRole as any) || "admin", ipAddress: "127.0.0.1" },
          target: { toolName: "recoverPlan", resource: `planner:plan:${planId}` },
          decision: "AUDIT",
          reason: `Recovery paused plan in '${plan.status}' with ${plan.uncertainStepIds.length} uncertain step(s).`,
          riskLevel: "MEDIUM",
        });
        return {
          recovered: true,
          planId,
          plan,
          lastSafeBoundary: latestCheckpoint?.lastSafeBoundaryStepId,
          unresolvedSteps: [...plan.uncertainStepIds],
          reason: `UNCERTAIN_STEPS_REQUIRE_RECONCILIATION: Step(s) [${plan.uncertainStepIds.join(
            ", ",
          )}] were interrupted and require user reconciliation before proceeding.`,
        };
      }

    // If caller provided explicit reconciliation: inspect real-world postconditions
    if (options?.forceReconciliation && plan.uncertainStepIds.length > 0) {
      const workspaceDir = process.env.SORA_WORKSPACE_DIR || process.cwd();
      const reconciledBy = options.callerIdentity || "operator";
      const nowIso = new Date().toISOString();

      for (const stepId of plan.uncertainStepIds) {
        const step = plan.steps.find((s) => s.id === stepId);
        if (!step) continue;

        // Check for inspectable filesystem postcondition
        const candidatePaths: string[] = [];
        if (typeof step.toolArgs?.path === "string") candidatePaths.push(step.toolArgs.path);
        if (typeof step.toolArgs?.filePath === "string") candidatePaths.push(step.toolArgs.filePath);
        if (typeof step.toolArgs?.targetFile === "string") candidatePaths.push(step.toolArgs.targetFile);
        if (Array.isArray(step.toolArgs?.files)) {
          for (const f of step.toolArgs.files) {
            if (typeof f === "string") candidatePaths.push(f);
          }
        }
        if (Array.isArray(step.toolArgs?.paths)) {
          for (const p of step.toolArgs.paths) {
            if (typeof p === "string") candidatePaths.push(p);
          }
        }
        if (Array.isArray(step.toolArgs?.targetFiles)) {
          for (const tf of step.toolArgs.targetFiles) {
            if (typeof tf === "string") candidatePaths.push(tf);
          }
        }

        let verifiedByEnv = false;
        let envEvidence = "";

        if (candidatePaths.length > 0) {
          const checks: { path: string; verified: boolean; reason: string }[] = [];
          const stepReferenceTime = new Date(step.startedAt || plan.createdAt).getTime();

          for (const targetPath of candidatePaths) {
            // 1. Workspace Boundary Check (Path Traversal defense)
            if (!isPathWithinWorkspace(targetPath, workspaceDir)) {
              checks.push({
                path: targetPath,
                verified: false,
                reason: `Target path '${targetPath}' is outside the authorized project workspace boundary.`,
              });
              continue;
            }

            try {
              const absPath = path.isAbsolute(targetPath)
                ? targetPath
                : path.resolve(workspaceDir, targetPath);

              // 2. Existence check
              if (!fs.existsSync(absPath)) {
                checks.push({
                  path: targetPath,
                  verified: false,
                  reason: `Target file '${targetPath}' does not exist on disk.`,
                });
                continue;
              }

              const stat = fs.statSync(absPath);

              // 3. Non-empty check
              if (stat.size === 0) {
                checks.push({
                  path: targetPath,
                  verified: false,
                  reason: `Target file '${targetPath}' exists but is empty (0 bytes).`,
                });
                continue;
              }

              // 4. Stale file check (mtime must not predate step execution by more than 1 second clock resolution)
              if (stepReferenceTime > 0 && stat.mtimeMs < stepReferenceTime - 1000) {
                checks.push({
                  path: targetPath,
                  verified: false,
                  reason: `Target file '${targetPath}' mtime (${new Date(stat.mtimeMs).toISOString()}) predates step execution (${new Date(stepReferenceTime).toISOString()}); stale artifact detected.`,
                });
                continue;
              }

              // 5. Expected Content check (if content was specified in toolArgs)
              if (typeof step.toolArgs?.content === "string") {
                const actualContent = fs.readFileSync(absPath, "utf-8");
                if (!actualContent.includes(step.toolArgs.content)) {
                  checks.push({
                    path: targetPath,
                    verified: false,
                    reason: `Target file '${targetPath}' exists, but content does not match expected payload.`,
                  });
                  continue;
                }
              }

              checks.push({
                path: targetPath,
                verified: true,
                reason: `Verified on disk: ${targetPath} (size: ${stat.size} bytes, mtime: ${new Date(stat.mtimeMs).toISOString()})`,
              });
            } catch (e: any) {
              checks.push({
                path: targetPath,
                verified: false,
                reason: `Filesystem error inspecting '${targetPath}': ${e?.message || "error"}`,
              });
            }
          }

          // All candidate paths must verify
          const allVerified = checks.length > 0 && checks.every((c) => c.verified);
          if (allVerified) {
            verifiedByEnv = true;
            envEvidence = `Environmental inspection verified ${checks.length} target file(s): ${checks.map((c) => c.reason).join("; ")}`;
          } else {
            verifiedByEnv = false;
            envEvidence = `Environmental inspection failed: ${checks.filter((c) => !c.verified).map((c) => c.reason).join("; ")}`;
          }
        }

        if (verifiedByEnv) {
          step.status = "completed";
          step.verificationStatus = "verified_success";
          step.completedAt = step.completedAt || nowIso;
          step.observedState = envEvidence;
          step.result = {
            output: { verifiedByEnv: true, evidence: envEvidence },
            elapsedMs: step.result?.elapsedMs ?? 0,
            evaluation: {
              status: "success",
              score: 1,
              reason: envEvidence,
              suggestedAction: "proceed",
            },
          };
          step.reconciliation = {
            reconciledAt: nowIso,
            reconciledBy,
            mode: "environmental_verified",
            notes: "Postcondition verified by filesystem inspection.",
            observedState: envEvidence,
          };
        } else {
          step.status = "acknowledged_unverified";
          step.verificationStatus = "acknowledged_unverified";
          step.observedState =
            envEvidence ||
            `Environmental inspection could not verify postcondition for tool '${step.toolName}'. Operator acknowledged uncertainty.`;
          step.reconciliation = {
            reconciledAt: nowIso,
            reconciledBy,
            mode: "operator_acknowledged",
            notes:
              "Operator acknowledged uncertainty to unblock plan. Real-world postcondition remains unverified.",
            observedState: step.observedState,
          };
        }
      }

      plan.uncertainStepIds = [];
    }

    // Process explicit continuation authorizations if requested by operator
    if (options?.authorizeContinuationSteps && options.authorizeContinuationSteps.length > 0) {
      const isOperator =
        options.callerRole === "admin" ||
        options.securityContext?.role === "admin";
      if (!isOperator) {
        return {
          recovered: false,
          planId,
          unresolvedSteps: [...plan.uncertainStepIds],
          reason:
            "CROSS_ROLE_AUTHORIZATION_DENIED: Only an authenticated admin can authorize continuation on unverified dependencies.",
        };
      }

      for (const stepId of options.authorizeContinuationSteps) {
        const step = plan.steps.find((s) => s.id === stepId);
        if (!step) continue;
        for (const depId of step.dependsOn) {
          const dep = plan.steps.find((s) => s.id === depId);
          if (
            dep &&
            (dep.status === "acknowledged_unverified" ||
              dep.status === "outcome_unknown" ||
              dep.status === "failed")
          ) {
            this.grantContinuationAuthorization(
              options.securityContext || {
                identityId: options.callerIdentity || "admin",
                role: "admin",
                ipAddress: "127.0.0.1",
                isLocal: true,
              },
              plan,
              step.id,
              dep.id,
            );
          }
        }
      }
    }

      // Plan safely transitioned to recovery_required (startup) or paused (explicit operator recovery),
      // UNLESS persisted ExecutionBudget is already exhausted -> enforce fail-closed "failed".
      let finalTargetStatus: PlanStatus = options?.startupReconciliation
        ? "recovery_required"
        : "paused";

      if (plan.budget) {
        const normalizedBudget = normalizeExecutionBudget(plan.budget);
        plan.budget = normalizedBudget;
        plan.budgetUsage = initExecutionBudgetUsage(plan);
        const budgetCheck = evaluateBudgetState(normalizedBudget, plan.budgetUsage);
        if (!budgetCheck.allowed) {
          plan.budgetUsage.exhausted = true;
          plan.budgetUsage.exhaustedReason = budgetCheck.reason;
          finalTargetStatus = "failed";
          plan.executionLog.push({
            timestamp: new Date().toISOString(),
            stepId: "plan",
            phase: "report",
            level: "warn",
            message: `Post-recovery budget enforcement halted plan: ${budgetCheck.reason}`,
          });
        }
      }

      this.transitionPlan(plan, finalTargetStatus);
      this.createCheckpoint(plan, {
        boundaryType: "recovery",
      });
      await this._store.savePlanAtomic(plan, initialVersion);

      securityAuditLogger.logEvent({
        eventType: "TOOL_ALLOW",
        actor: { identityId: actorIdentity, role: (options?.callerRole as any) || "admin", ipAddress: "127.0.0.1" },
        target: { toolName: "recoverPlan", resource: `planner:plan:${planId}` },
        decision: "ALLOW",
        reason: `Plan '${planId}' reconciled safely to status '${finalTargetStatus}'.`,
        riskLevel: "LOW",
      });

      runtimeMetrics.incrementCounter("task_recovery_success_total");
      return {
        recovered: true,
        planId,
        plan,
        lastSafeBoundary: latestCheckpoint?.lastSafeBoundaryStepId,
        unresolvedSteps: [],
      };
    } finally {
      this._recoveryLocks.delete(planId);
    }
  }

  /**
   * Startup reconciliation run during server boot:
   *   1. Restores persisted approval checkpoints from PlanStore into CheckpointManager
   *      (fail-closed: expires any pre-restart `approved` or TTL-elapsed checkpoints).
   *   2. Reconciles orphaned `running` / `verifying` plans via recoverPlan() into
   *      `recovery_required` / `outcome_unknown` without auto-resuming destructive work.
   *   3. Deduplicates concurrent startup calls cleanly.
   */
  async reconcilePlansOnStartup(): Promise<StartupReconciliationSummary> {
    if (this._startupReconcilePromise) {
      return this._startupReconcilePromise;
    }

    const work = (async (): Promise<StartupReconciliationSummary> => {
      const summary: StartupReconciliationSummary = {
        scannedPlans: 0,
        restoredCheckpoints: 0,
        expiredCheckpoints: 0,
        recoveredPlans: [],
        recoveryRequiredPlanIds: [],
        failedPlanIds: [],
      };

      const plans = (await this._store.listPlans()) as OrchestratedTaskPlan[];
      summary.scannedPlans = plans.length;
      const isHalted =
        emergencyStopCoordinator.isActive() ||
        securityPolicyEngine.getMode() === "LOCKDOWN";

      for (const plan of plans) {
        if (plan.status === "completed" || plan.status === "cancelled") {
          continue;
        }

        // Restore persisted approval checkpoints for non-terminal plans
        const restoreRes = checkpointManager.restoreFromPersisted(
          plan.approvalCheckpoints,
          plan,
        );
        summary.restoredCheckpoints += restoreRes.restoredCount;
        summary.expiredCheckpoints += restoreRes.expiredCount;

        // If plan is waiting_for_approval and its pending checkpoint is expired,
        // approved-before-crash (now expired), or tampered: clear & quarantine.
        if (plan.status === "waiting_for_approval") {
          const livePending = plan.pendingCheckpointId
            ? checkpointManager.get(plan.pendingCheckpointId)
            : undefined;
          const checkpointInvalidated =
            restoreRes.tamperedIds.length > 0 ||
            (Boolean(plan.pendingCheckpointId) && (!livePending || livePending.status !== "pending"));

          if (checkpointInvalidated || restoreRes.expiredCount > 0) {
            const ver = plan.version;
            checkpointManager.expireAll(plan.id);
            delete plan.pendingCheckpointId;
            checkpointManager.syncPlanPersistence(plan);
            this.transitionPlan(plan, "recovery_required");
            this.createCheckpoint(plan, { boundaryType: "recovery" });
            await this._store.savePlanAtomic(plan, ver).catch(() => {});
            summary.recoveryRequiredPlanIds.push(plan.id);
            securityAuditLogger.logEvent({
              eventType: "TOOL_BLOCKED",
              actor: { identityId: "startup_reconciler", role: "admin", ipAddress: "127.0.0.1" },
              target: { toolName: "reconcilePlansOnStartup", resource: `planner:plan:${plan.id}` },
              decision: "AUDIT",
              reason: "Expired/invalidated pre-restart approval checkpoint; transitioned waiting plan to recovery_required.",
              riskLevel: "MEDIUM",
            });
          } else if (restoreRes.restoredCount > 0) {
            checkpointManager.syncPlanPersistence(plan);
          }
        }

        // Orphaned active plans left in `running` or `verifying`
        if (plan.status === "running" || plan.status === "verifying") {
          if (isHalted) {
            // Emergency Stop or Lockdown active at boot: freeze orphan into recovery_required without executing
            const ver = plan.version;
            checkpointManager.expireAll(plan.id);
            delete plan.pendingCheckpointId;
            checkpointManager.syncPlanPersistence(plan);
            this.transitionPlan(plan, "recovery_required");
            this.createCheckpoint(plan, { boundaryType: "recovery" });
            await this._store.savePlanAtomic(plan, ver).catch(() => {});
            summary.recoveryRequiredPlanIds.push(plan.id);
            continue;
          }

          const rec = await this.recoverPlan(plan.id, {
            startupReconciliation: true,
            callerIdentity: "startup_reconciler",
            callerRole: "admin",
          });
          if (rec.recovered) {
            summary.recoveredPlans.push(plan.id);
            if (
              rec.plan?.status === "recovery_required" ||
              rec.plan?.status === "outcome_unknown" ||
              rec.unresolvedSteps.length > 0
            ) {
              summary.recoveryRequiredPlanIds.push(plan.id);
            }
          } else {
            summary.failedPlanIds.push(plan.id);
          }
        }
      }

      return summary;
    })();

    this._startupReconcilePromise = work;
    try {
      return await work;
    } finally {
      if (this._startupReconcilePromise === work) {
        this._startupReconcilePromise = null;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 6. Step Selection, Wave Scheduling & Execution Helper (Phase 17.6)
  // -------------------------------------------------------------------------

  private _markInterruptedStepsOnCancel(plan: OrchestratedTaskPlan): void {
    const activeSet = new Set<string>();
    if (plan.activeStepId) activeSet.add(plan.activeStepId);
    if (Array.isArray(plan.activeStepIds)) {
      for (const id of plan.activeStepIds) activeSet.add(id);
    }

    for (const step of plan.steps) {
      if (step.status !== "in_progress" && !activeSet.has(step.id)) continue;
      if (step.status !== "in_progress") continue;

      const isModifying = step.isDestructive || MODIFYING_TOOLS.has(step.toolName);
      if (isModifying) {
        if (!Array.isArray(plan.uncertainStepIds)) {
          plan.uncertainStepIds = [];
        }
        if (!plan.uncertainStepIds.includes(step.id)) {
          plan.uncertainStepIds.push(step.id);
        }
        step.status = "failed";
        step.verificationStatus = "outcome_unknown";
        step.result = {
          output: null,
          elapsedMs: 0,
          error: "INTERRUPTED_BY_CANCELLATION: Modifying step interrupted in-flight; outcome is uncertain.",
          evaluation: {
            status: "critical_failure",
            score: 0,
            reason: "Cancelled while modifying step in-flight",
            suggestedAction: "abort",
          },
        };
      } else {
        step.status = "skipped";
      }
    }

    delete plan.activeStepId;
    delete plan.activeStepIds;
  }

  /**
   * Selects the next execution wave from the validated DAG:
   *   - Returns up to `maxParallelSteps` ready, independent, safe read-only steps
   *     ordered by priority, downstream fan-out impact, and deterministic topo index.
   *   - Enforces a strict single-step serialization barrier for any modifying,
   *     destructive, approval-dependent (`_checkpoint`), stateful, or `_report` step.
   *   - Never schedules steps whose dependencies are failed, cancelled, uncertain,
   *     or waiting on unapproved checkpoints.
   */
  getReadyStepWave(
    plan: OrchestratedTaskPlan,
    options?: {
      maxParallelSteps?: number;
      remainingSteps?: number;
      remainingToolCalls?: number;
    },
  ): ReadyStepWave {
    const validation = this.validatePlanGraph(plan);
    if (!validation.valid || !validation.orderedStepIds) {
      return {
        wave: [],
        mode: "empty",
        blockedReason: validation.errors.join("; "),
      };
    }

    const workspaceDir = process.env.SORA_WORKSPACE_DIR || process.cwd();
    const topoIndex = new Map<string, number>();
    validation.orderedStepIds.forEach((id, idx) => topoIndex.set(id, idx));

    // Compute how many pending downstream steps each step unblocks
    const downstreamCount = new Map<string, number>();
    for (const s of plan.steps) {
      if (s.status !== "pending") continue;
      for (const depId of s.dependsOn || []) {
        downstreamCount.set(depId, (downstreamCount.get(depId) || 0) + 1);
      }
    }

    const readySteps: PlanStep[] = [];
    for (const stepId of validation.orderedStepIds) {
      const step = plan.steps.find((s) => s.id === stepId);
      if (!step || step.status !== "pending") continue;

      const allDepsSatisfied = step.dependsOn.every((depId) => {
        const dep = plan.steps.find((s) => s.id === depId);
        return dep && isStepDependencySatisfied(step, dep, workspaceDir, plan);
      });
      if (allDepsSatisfied) {
        readySteps.push(step);
      }
    }

    if (readySteps.length === 0) {
      return { wave: [], mode: "empty" };
    }

    const priorityScore = (p?: string): number => {
      switch (p) {
        case "critical": return 4;
        case "high": return 3;
        case "low": return 1;
        default: return 2;
      }
    };
    const defaultGoalPriority = priorityScore(plan.goal?.priority);

    readySteps.sort((a, b) => {
      const pa = a.priority ? priorityScore(a.priority) : defaultGoalPriority;
      const pb = b.priority ? priorityScore(b.priority) : defaultGoalPriority;
      if (pa !== pb) return pb - pa;
      const da = downstreamCount.get(a.id) || 0;
      const db = downstreamCount.get(b.id) || 0;
      if (da !== db) return db - da;
      return (topoIndex.get(a.id) ?? 0) - (topoIndex.get(b.id) ?? 0);
    });

    const parallelSafe = readySteps.filter((s) => isStepParallelSafe(s));
    const serializedOnly = readySteps.filter((s) => !isStepParallelSafe(s));

    // Check remaining budget slots
    const maxPar = Math.max(
      1,
      Math.min(
        options?.maxParallelSteps ?? MAX_PARALLEL_STEPS_LIMIT,
        options?.remainingSteps ?? MAX_PARALLEL_STEPS_LIMIT,
        options?.remainingToolCalls ?? MAX_PARALLEL_STEPS_LIMIT,
        MAX_PARALLEL_STEPS_LIMIT,
      ),
    );

    if (options?.remainingSteps !== undefined && options.remainingSteps <= 0) {
      return { wave: [], mode: "empty", blockedReason: "BUDGET_EXHAUSTED: maxSteps reached." };
    }
    if (options?.remainingToolCalls !== undefined && options.remainingToolCalls <= 0) {
      return { wave: [], mode: "empty", blockedReason: "BUDGET_EXHAUSTED: maxToolCalls reached." };
    }

    if (parallelSafe.length > 0) {
      const wave = parallelSafe.slice(0, maxPar);
      return {
        wave,
        mode: wave.length > 1 ? "parallel_readonly" : "serialized",
      };
    }

    // Strict serialization barrier for modifying, destructive, approval-dependent, and stateful steps
    return {
      wave: [serializedOnly[0]],
      mode: "serialized",
    };
  }

  /**
   * Deterministically finds the next executable step whose dependencies
   * are all completed or skipped.
   */
  getNextExecutableStep(plan: OrchestratedTaskPlan): PlanStep | undefined {
    const validation = this.validatePlanGraph(plan);
    if (!validation.valid || !validation.orderedStepIds) {
      return undefined;
    }

    const workspaceDir = process.env.SORA_WORKSPACE_DIR || process.cwd();

    for (const stepId of validation.orderedStepIds) {
      const step = plan.steps.find((s) => s.id === stepId);
      if (!step || step.status !== "pending") continue;

      const allDepsSatisfied = step.dependsOn.every((depId) => {
        const dep = plan.steps.find((s) => s.id === depId);
        return dep && isStepDependencySatisfied(step, dep, workspaceDir, plan);
      });

      if (allDepsSatisfied) {
        return step;
      }
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // 7. Continuation Authorization Provenance (Phase 11.3.2)
  // -------------------------------------------------------------------------

  /**
   * Issues a cryptographically signed, time-bounded continuation authorization
   * permitting a specific downstream step to proceed on an unverified predecessor.
   *
   * STRICT SECURITY INVARIANTS:
   *   1. Only authenticated operators with role === "admin" can grant continuation.
   *   2. Rejected if Emergency Stop is active or SecurityPolicyEngine is in LOCKDOWN mode.
   *   3. Scoped strictly to (planId, stepId, predecessorStepId, projectId, toolName).
   *   4. Time-bounded with a strict TTL (default 10 minutes, max 60 minutes).
   *   5. Signed with an HMAC signature computed using CONTINUATION_SECRET.
   *   6. Logged to the plan's executionLog for audit provenance.
   *   7. DOES NOT grant execution authority: StepExecutor still enforces CheckpointManager approval.
   */
  grantContinuationAuthorization(
    context: SecurityContext,
    plan: OrchestratedTaskPlan,
    stepId: string,
    predecessorStepId: string,
    options?: { ttlMs?: number; projectId?: string },
  ): ContinuationAuthorization {
    if (emergencyStopCoordinator.isActive()) {
      throw new Error(
        "EMERGENCY_STOP_ACTIVE: Cannot grant continuation while emergency stop is active.",
      );
    }
    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      throw new Error(
        "SECURITY_LOCKDOWN: Cannot grant continuation while system is in LOCKDOWN mode.",
      );
    }

    if (!context || context.role !== "admin") {
      throw new Error(
        `CROSS_ROLE_AUTHORIZATION_DENIED: Only an authenticated admin can authorize continuation on unverified dependencies (caller role: '${context?.role || "unknown"}').`,
      );
    }

    if (!plan || !plan.id) {
      throw new Error("INVALID_PLAN: Plan is required to issue continuation authorization.");
    }

    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) {
      throw new Error(`STEP_NOT_FOUND: Step '${stepId}' not found in plan '${plan.id}'.`);
    }

    const dep = plan.steps.find((s) => s.id === predecessorStepId);
    if (!dep) {
      throw new Error(
        `DEPENDENCY_NOT_FOUND: Dependency step '${predecessorStepId}' not found in plan '${plan.id}'.`,
      );
    }

    if (!step.dependsOn.includes(predecessorStepId)) {
      throw new Error(
        `INVALID_DEPENDENCY_RELATION: Step '${stepId}' does not declare dependency on '${predecessorStepId}'.`,
      );
    }

    // Verify project isolation: caller-provided projectId must match plan projectId
    const effectiveProjectId = options?.projectId || plan.projectId;
    if (plan.projectId && effectiveProjectId && plan.projectId !== effectiveProjectId) {
      throw new Error(
        `CROSS_PROJECT_VIOLATION: Cannot authorize continuation for project '${effectiveProjectId}' on plan belonging to project '${plan.projectId}'.`,
      );
    }

    const ttlMs = Math.min(Math.max(options?.ttlMs ?? 10 * 60 * 1000, 1000), 60 * 60 * 1000);
    const now = new Date();
    const authorizedAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

    const grantId = `cont_${crypto.randomBytes(8).toString("hex")}`;
    const unsignedGrant = {
      id: grantId,
      planId: plan.id,
      stepId: step.id,
      predecessorStepId: dep.id,
      projectId: effectiveProjectId,
      toolName: step.toolName,
      authorizedBy: context.identityId,
      authorizedRole: "admin" as const,
      authorizedAt,
      expiresAt,
    };

    const signature = computeContinuationSignature(unsignedGrant);
    const grant: ContinuationAuthorization = {
      ...unsignedGrant,
      signature,
    };

    const grantKey = `${plan.id}:${step.id}:${dep.id}`;
    TaskOrchestrator._continuationGrants.set(grantKey, grant);

    plan.executionLog.push({
      timestamp: authorizedAt,
      stepId: step.id,
      phase: "verify",
      level: "info",
      message: `continuation_authorized: Operator '${context.identityId}' (admin) granted continuation on unverified predecessor '${dep.id}' for step '${step.id}' (grantId: ${grantId}, expires: ${expiresAt}).`,
    });

    return grant;
  }

  /**
   * Static implementation of continuation verification across all orchestrator instances.
   */
  static verifyContinuationAuthorization(
    step: PlanStep,
    dep: PlanStep,
    plan?: OrchestratedTaskPlan,
  ): boolean {
    if (!plan || !plan.id || !step || !dep) {
      return false;
    }

    if (
      emergencyStopCoordinator.isActive() ||
      securityPolicyEngine.getMode() === "LOCKDOWN"
    ) {
      return false;
    }

    const grantKey = `${plan.id}:${step.id}:${dep.id}`;
    const grant = TaskOrchestrator._continuationGrants.get(grantKey);
    if (!grant) {
      return false;
    }

    // Check scope bindings
    if (
      grant.planId !== plan.id ||
      grant.stepId !== step.id ||
      grant.predecessorStepId !== dep.id ||
      grant.toolName !== step.toolName
    ) {
      return false;
    }

    // Check project isolation
    if (plan.projectId && grant.projectId && plan.projectId !== grant.projectId) {
      return false;
    }

    // Check role authority
    if (grant.authorizedRole !== "admin") {
      return false;
    }

    // Check TTL expiration
    const expiresMs = new Date(grant.expiresAt).getTime();
    if (isNaN(expiresMs) || Date.now() >= expiresMs) {
      // Expired: prune grant and fail closed
      TaskOrchestrator._continuationGrants.delete(grantKey);
      return false;
    }

    // Verify cryptographic signature integrity
    const expectedSig = computeContinuationSignature({
      id: grant.id,
      planId: grant.planId,
      stepId: grant.stepId,
      predecessorStepId: grant.predecessorStepId,
      projectId: grant.projectId,
      toolName: grant.toolName,
      authorizedBy: grant.authorizedBy,
      authorizedRole: grant.authorizedRole,
      authorizedAt: grant.authorizedAt,
      expiresAt: grant.expiresAt,
    });

    if (grant.signature !== expectedSig) {
      // Signature mismatch / tampering detected: fail closed
      return false;
    }

    return true;
  }

  /**
   * Instance method delegating to static verification.
   */
  verifyContinuationAuthorization(
    step: PlanStep,
    dep: PlanStep,
    plan?: OrchestratedTaskPlan,
  ): boolean {
    return TaskOrchestrator.verifyContinuationAuthorization(step, dep, plan);
  }

  /**
   * Revokes all active continuation grants for the specified plan ID.
   * Invoked upon cancellation, plan completion, or plan failure.
   */
  revokeContinuationGrants(planId: string): void {
    if (!planId) return;
    for (const [key, grant] of TaskOrchestrator._continuationGrants.entries()) {
      if (grant.planId === planId) {
        TaskOrchestrator._continuationGrants.delete(key);
      }
    }
  }

  /**
   * Test helper to clear in-memory continuation grants.
   */
  clearContinuationGrantsForTesting(): void {
    TaskOrchestrator._continuationGrants.clear();
  }

  static clearContinuationGrantsForTesting(): void {
    TaskOrchestrator._continuationGrants.clear();
  }

  /**
   * Notifies the orchestrator of an emergency stop trigger.
   */
  emergencyStop(): void {
    for (const [planId, controller] of this._activeAbortControllers.entries()) {
      try {
        if (!controller.signal.aborted) {
          controller.abort(new Error("EMERGENCY_STOP_ACTIVE: Plan execution aborted."));
        }
      } catch {
        /* ignore */
      }
      this._executionLocks.delete(planId);
    }
    this._activeAbortControllers.clear();
    this._executionLocks.clear();
    TaskOrchestrator._continuationGrants.clear();
  }
}

/** Module-level singleton instance */
export const taskOrchestrator = new TaskOrchestrator();
