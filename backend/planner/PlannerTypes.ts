/**
 * MYRAA — PlannerTypes (Phase 5)
 *
 * Central type definitions for the Agent Planner + Task Execution engine.
 * All other Phase 5 modules import from here — no circular dependencies.
 *
 * Security notes:
 *   • Checkpoint tokens are one-time, cryptographically random, and bound to
 *     a specific (stepId + toolName + serializedArgs) triple at creation.
 *   • Tokens become `consumed = true` immediately on first use — replay is rejected.
 *   • Modifying step arguments after approval is rejected (hash mismatch).
 *   • Plans persist with status `waiting_for_approval` across restarts; they do NOT
 *     automatically resume modifying/destructive steps on restart.
 *   • Retry is only allowed for safe/idempotent steps (isDestructive = false).
 */

// ---------------------------------------------------------------------------
// Goal
// ---------------------------------------------------------------------------

export type GoalCategory =
  | "documentation"   // README, comments, JSDoc, wiki updates
  | "bugfix"          // patch a defect, resolve an error
  | "refactor"        // restructure or clean code
  | "feature"         // add new capability
  | "research"        // investigate and report findings
  | "exploration"     // analyse codebase / architecture
  | "build"           // compile, package, bundle
  | "testing"         // write or run tests
  | "workflow"        // autonomous mobile / cross-device workflow
  | "general";        // anything else

export interface GoalScope {
  /** Target file paths (relative to workspace). May be empty. */
  targetFiles: string[];
  /** Specific code symbols or modules mentioned. */
  symbols: string[];
  /** Maximum number of files the plan is permitted to modify. */
  maxModifiableFiles: number;
}

export interface GoalExpectedOutcome {
  description: string;
  /** How to verify this outcome after execution. */
  verificationHint: string;
}

export type GoalPriority = "low" | "normal" | "high" | "critical";
export type GoalComplexity = "simple" | "moderate" | "complex";

export interface GoalSubtaskSpec {
  id: string;
  title: string;
  intent:
    | "understand"
    | "inspect"
    | "research"
    | "modify"
    | "test"
    | "build"
    | "verify"
    | "report"
    | "workflow";
  inputs: string[];
  outputs: string[];
  requiredCapabilities: string[];
  suggestedTools: string[];
  targetFiles: string[];
  dependencies: string[];
  acceptanceCriteria: string[];
  isDestructive: boolean;
}

export interface Goal {
  id: string;
  /** Raw user utterance. */
  rawInput: string;
  /** Parsed high-level objective. */
  objective: string;
  category: GoalCategory;
  scope: GoalScope;
  expectedOutcomes: GoalExpectedOutcome[];
  /** True if the goal inherently involves modifying files or running scripts. */
  requiresModification: boolean;
  /** Phase 17.6 per-plan ExecutionBudget & accumulated usage counters. */
  budget?: ExecutionBudget;
  budgetUsage?: ExecutionBudgetUsage;

  /** Phase 17.7 canonical cross-coordinator convergence & consistency state. */
  sourceCoordinator?: "planner" | "multiagent" | "coding" | "recovery" | "workflow";
  externalCorrelationId?: string;
  agentHandoffs?: AgentHandoffRecord[];
  consistencyStatus?: PlanConsistencyStatus;
  consistencyIssues?: string[];

  /** Phase 17.9 execution wave scheduling decisions & linked recovery results. */
  schedulingDecisions?: Array<{
    timestamp: string;
    waveMode: "parallel_readonly" | "serialized";
    stepIds: string[];
    reason: string;
  }>;
  recoveryResults?: Array<{
    recoveryId: string;
    failureId: string;
    strategyId: string;
    status: string;
    stepId?: string;
    executed?: boolean;
    rollbackVerified?: boolean;
    timestamp: number;
  }>;

  createdAt: string;

  /** Phase 17.5 semantic goal-understanding fields (optional for backwards compatibility). */
  objectives?: string[];
  constraints?: string[];
  priority?: GoalPriority;
  expectedOutputs?: string[];
  successCriteria?: string[];
  complexity?: GoalComplexity;
  subtasks?: GoalSubtaskSpec[];
  requestedRunners?: Array<"tsc" | "vitest" | "jest" | "pytest" | "eslint" | "ruff" | "build">;
  explicitPythonScriptPath?: string;
}

// ---------------------------------------------------------------------------
// Step phases and status
// ---------------------------------------------------------------------------

export type StepPhase =
  | "understand"          // Parse goal + load project context
  | "inspect"             // Scan workspace, read files, check git
  | "plan"                // Finalise step list with concrete args
  | "checkpoint"          // Pause for user confirmation
  | "modify"              // Write / create / delete files, run code
  | "test"                // Run tests or lint commands
  | "verify"              // Check outcomes against expected criteria
  | "report";             // Summarise and present final results

/**
 * Authoritative set of modifying/destructive tools across the entire platform.
 * Any invocation of these tools MUST pass both the planner safety gate and
 * the final dispatch-layer safety gate. Direct invocation without an approved
 * checkpoint is prohibited.
 */
export const MODIFYING_TOOLS: ReadonlySet<string> = new Set([
  // File operations
  "createFile",
  "modifyFile",
  "deleteFile",
  "renameFile",
  "moveFile",
  "createProjectFolder",
  // Code & script execution
  "writeCodeFile",
  "createPythonFile",
  "runPythonScript",
  // System side-effects
  "executePowerAction",
  "enableAutoStart",
  "disableAutoStart",
  // Mobile state-altering / modifying capabilities (Phase 27)
  "createReminder",
  "setAlarm",
  "setTimer",
  "notifications",
]);

export type StepStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "skipped"
  | "waiting_for_approval"   // Halted at checkpoint — must NOT auto-resume
  | "outcome_unknown"        // Interrupted in-flight; external outcome uncertain
  | "acknowledged_unverified"; // Operator acknowledged uncertainty to unblock next step without claiming success

export interface StepReconciliationRecord {
  reconciledAt: string;
  reconciledBy: string;
  mode: "operator_acknowledged" | "environmental_verified";
  notes?: string;
  observedState?: string;
}

// ---------------------------------------------------------------------------
// PlanStep
// ---------------------------------------------------------------------------

export interface PlanStep {
  id: string;
  phase: StepPhase;
  status: StepStatus;

  /** Human-readable description (shown in checkpoint confirmations and reports). */
  description: string;

  /** Tool to call, e.g. "readFile", "writeCodeFile", "runPythonScript". */
  toolName: string;

  /**
   * Arguments to pass verbatim to the tool.
   * Serialised + hashed at checkpoint creation; rejected if modified before approval.
   */
  toolArgs: Record<string, unknown>;

  /**
   * SHA-256 hex digest of JSON.stringify(toolArgs) captured at plan-creation time.
   * Used by CheckpointManager to detect argument tampering before approval.
   */
  argsHash: string;

  /** IDs of steps that must complete before this step may run. */
  dependsOn: string[];

  /**
   * True if the operation is file-modifying, destructive, or has observable
   * side-effects (e.g. create/overwrite/delete file, run script, git commit,
   * database write, system action, package install).
   * Retry is forbidden for destructive steps — requires a fresh checkpoint.
   */
  isDestructive: boolean;

  /** Whether this step needs a user confirmation checkpoint before execution. */
  checkpointRequired: boolean;

  /** ID of the associated Checkpoint record (set when checkpoint is issued). */
  checkpointId?: string;

  /** Retry metadata — populated only for safe/idempotent (non-destructive) steps. */
  retryCount: number;
  maxRetries: number;

  /** Execution result, populated after completion or failure. */
  result?: StepExecutionResult;

  /** Phase 17.5 structured task contract metadata. */
  inputs?: string[];
  outputs?: string[];
  requiredCapabilities?: string[];
  acceptanceCriteria?: string[];
  /** Optional Phase 17.6 scheduling priority within ready DAG waves. */
  priority?: GoalPriority;

  /** Observed real-world state (e.g. file existence on disk, stat bytes, process exit code). */
  observedState?: string;

  /** Formal postcondition verification status. */
  verificationStatus?:
    | "unverified"
    | "outcome_unknown"
    | "verified_success"
    | "verified_failure"
    | "acknowledged_unverified";

  /** Durable reconciliation record if this step was recovered from an uncertain boundary. */
  reconciliation?: StepReconciliationRecord;

  /** Phase 17.7 canonical cross-agent execution ownership & attempt fencing. */
  assignedAgent?: string;
  lastUpdatedBy?: string;
  executionAttemptId?: string;

  /** Phase 17.9 grounded provenance & scheduling decision metadata. */
  selectionReason?: string;
  waveScheduledMode?: "parallel_readonly" | "serialized";
  verificationEvidenceRefs?: string[];
  recoveryResultIds?: string[];

  startedAt?: string;
  completedAt?: string;
}

// ---------------------------------------------------------------------------
// Checkpoint (one-time, non-replayable confirmation token)
// ---------------------------------------------------------------------------

export type ImpactLevel = "low" | "medium" | "high" | "critical";

export interface Checkpoint {
  /** Cryptographically random UUID. One-time use. */
  id: string;

  /** The plan this checkpoint belongs to. */
  planId: string;

  /** The step that must not proceed without approval. */
  stepId: string;

  /** Snapshot of toolName exactly as in the step at creation time. */
  toolName: string;

  /**
   * Snapshot of serialised args at creation time.
   * Must match toolArgs at execution time (tamper detection).
   */
  argsSnapshot: string;

  /** SHA-256 of argsSnapshot. Verified before execution. */
  argsHash: string;

  /** Human-readable summary of the proposed change. */
  proposedAction: string;

  impactLevel: ImpactLevel;

  /**
   * Status of this checkpoint.
   * - `pending`  → awaiting user response.
   * - `approved` → user approved; token may be used exactly once.
   * - `rejected` → user declined; step is skipped or plan is aborted.
   * - `consumed` → approval was already used; replay is rejected.
   * - `expired`  → token TTL exceeded without a response.
   */
  status: "pending" | "approved" | "rejected" | "consumed" | "expired";

  /** ISO timestamp after which the token expires regardless of status. */
  expiresAt: string;

  /** Optional feedback/instruction from user when approving or rejecting. */
  userFeedback?: string;

  /** Authenticated operator identity that approved or rejected this checkpoint. */
  approvedBy?: string;
  rejectedBy?: string;

  /** Phase 17.6 per-plan ExecutionBudget & accumulated usage counters. */
  budget?: ExecutionBudget;
  budgetUsage?: ExecutionBudgetUsage;

  /** Phase 17.7 canonical cross-coordinator convergence & consistency state. */
  sourceCoordinator?: "planner" | "multiagent" | "coding" | "recovery" | "workflow";
  externalCorrelationId?: string;
  agentHandoffs?: AgentHandoffRecord[];
  consistencyStatus?: PlanConsistencyStatus;
  consistencyIssues?: string[];

  /** Phase 17.9 execution wave scheduling decisions & linked recovery results. */
  schedulingDecisions?: Array<{
    timestamp: string;
    waveMode: "parallel_readonly" | "serialized";
    stepIds: string[];
    reason: string;
  }>;
  recoveryResults?: Array<{
    recoveryId: string;
    failureId: string;
    strategyId: string;
    status: string;
    stepId?: string;
    executed?: boolean;
    rollbackVerified?: boolean;
    timestamp: number;
  }>;

  createdAt: string;
  resolvedAt?: string;
}

/**
 * Sanitized durable projection of a Checkpoint persisted inside TaskPlan.
 * Deliberately omits raw `argsSnapshot` / secrets / confirmation tokens,
 * storing only canonical `argsHash`, binding metadata, expiry, status,
 * and operator provenance.
 */
export interface PersistedApprovalCheckpoint {
  id: string;
  planId: string;
  stepId: string;
  toolName: string;
  argsHash: string;
  proposedAction: string;
  impactLevel: ImpactLevel;
  status: "pending" | "approved" | "rejected" | "consumed" | "expired";
  expiresAt: string;
  userFeedback?: string;
  approvedBy?: string;
  rejectedBy?: string;
  /** Phase 17.6 per-plan ExecutionBudget & accumulated usage counters. */
  budget?: ExecutionBudget;
  budgetUsage?: ExecutionBudgetUsage;

  /** Phase 17.7 canonical cross-coordinator convergence & consistency state. */
  sourceCoordinator?: "planner" | "multiagent" | "coding" | "recovery" | "workflow";
  externalCorrelationId?: string;
  agentHandoffs?: AgentHandoffRecord[];
  consistencyStatus?: PlanConsistencyStatus;
  consistencyIssues?: string[];

  /** Phase 17.9 execution wave scheduling decisions & linked recovery results. */
  schedulingDecisions?: Array<{
    timestamp: string;
    waveMode: "parallel_readonly" | "serialized";
    stepIds: string[];
    reason: string;
  }>;
  recoveryResults?: Array<{
    recoveryId: string;
    failureId: string;
    strategyId: string;
    status: string;
    stepId?: string;
    executed?: boolean;
    rollbackVerified?: boolean;
    timestamp: number;
  }>;

  createdAt: string;
  resolvedAt?: string;
}

// ---------------------------------------------------------------------------
// Execution result and evaluation
// ---------------------------------------------------------------------------

export type EvaluationStatus =
  | "success"
  | "partial"
  | "retryable_failure"   // transient — e.g. network timeout, busy agent
  | "critical_failure";   // deterministic — permission denied, syntax error, etc.

export type SuggestedAction = "proceed" | "retry" | "fallback" | "abort";

export interface ResultEvaluation {
  status: EvaluationStatus;
  /** 0–1 confidence that the step achieved its objective. */
  score: number;
  reason: string;
  suggestedAction: SuggestedAction;
  /** Alternative tool to try on fallback. */
  fallbackTool?: string;
}

export interface StepExecutionResult {
  /** Raw output from the tool. */
  output: unknown;
  elapsedMs: number;
  error?: string;
  evaluation: ResultEvaluation;
  /** Phase 17.6 per-step attempt & retry accounting for ExecutionBudget enforcement. */
  attemptsMade?: number;
  retriesMade?: number;
  /** Reliable verified LLM token usage ONLY when explicitly emitted by execution telemetry. */
  tokenUsage?: number;
}

// ---------------------------------------------------------------------------
// Per-plan Execution Budget & Usage Telemetry (Phase 17.6)
// ---------------------------------------------------------------------------

export const MAX_PARALLEL_STEPS_LIMIT = 5;

export interface ExecutionBudget {
  maxSteps: number;
  maxToolCalls: number;
  maxWallClockMs: number;
  maxRetriesPerPlan: number;
  maxParallelSteps: number;
  /** Optional token ceiling enforced strictly against verified telemetry (never assumed 0 when missing). */
  maxCostTokens?: number;
}

export interface AgentHandoffRecord {
  id: string;
  planId: string;
  stepId?: string;
  fromAgent: string;
  toAgent: string;
  action: string;
  status: "recorded" | "completed" | "failed" | "rejected";
  timestamp: string;
  notes?: string;
}

export type PlanConsistencyStatus = "CONSISTENT" | "UNVERIFIED" | "INCONSISTENT";

export interface ExecutionBudgetUsage {
  stepsStarted: number;
  stepsCompleted: number;
  stepsFailed: number;
  toolCalls: number;
  retriesUsed: number;
  elapsedWallClockMs: number;
  maxObservedConcurrency: number;
  /** Verified consumed token count; undefined whenever reliable telemetry is unavailable. */
  costTokens?: number;
  costTelemetryStatus: "VERIFIED" | "UNVERIFIED";
  exhausted: boolean;
  exhaustedReason?: string;
}

export const DEFAULT_EXECUTION_BUDGET: ExecutionBudget = {
  maxSteps: 50,
  maxToolCalls: 120,
  maxWallClockMs: 180_000,
  maxRetriesPerPlan: 12,
  maxParallelSteps: 3,
};

// ---------------------------------------------------------------------------
// Retry policy
// ---------------------------------------------------------------------------

export interface RetryPolicy {
  initialDelayMs: number;
  backoffMultiplier: number;
  maxDelayMs: number;
  maxRetries: number;
  timeoutMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  initialDelayMs: 500,
  backoffMultiplier: 2,
  maxDelayMs: 8_000,
  maxRetries: 3,
  timeoutMs: 30_000,
};

// ---------------------------------------------------------------------------
// Verification report
// ---------------------------------------------------------------------------

export interface OutcomeCriteria {
  description: string;
  verificationHint: string;
  satisfied: boolean;
  evidence?: string;
}

export interface VerificationReport {
  planId: string;
  goal: string;
  criteria: OutcomeCriteria[];
  /** 0–1 overall satisfaction ratio. */
  score: number;
  verified: boolean;
  summary: string;
  generatedAt: string;
  /** Explicit verification scope — clarifies whether only workspace outcomes were checked. */
  scope?: "workspace_outcomes_only" | "full_verification";
  verificationMethod?: string;
  checkResults?: {
    filesChecked: number;
    artifactsChecked: number;
    testsVerified?: boolean;
    buildVerified?: boolean;
    dependencyIntegrityVerified?: boolean;
    recoveryVerified?: boolean;
    consistencyVerified?: boolean;
  };
}

// ---------------------------------------------------------------------------
// TaskPlan — the full persisted state of a plan
// ---------------------------------------------------------------------------

export type PlanStatus =
  | "created"              // plan created, not yet started
  | "running"              // actively executing steps
  | "waiting_for_approval" // paused at checkpoint — must NOT auto-resume on restart
  | "paused"               // manually paused by user or system
  | "completed"            // all steps done and verification passed
  | "failed"               // irrecoverable failure
  | "cancelled"            // user or system cancelled
  | "recovery_required"    // interrupted steps require reconciliation
  | "verifying"            // postcondition verification in progress
  | "outcome_unknown";     // execution finished with unverified/uncertain outcome

export interface ExecutionLogEntry {
  timestamp: string;
  stepId: string;
  phase: StepPhase;
  message: string;
  level: "info" | "warn" | "error";
}

export interface TaskPlan {
  id: string;
  /** Authoritative creator/owner identity ID for strict per-user plan isolation (Phase 17.2). */
  ownerId?: string;
  /** Role of the creator at plan creation time. */
  ownerRole?: string;
  /** Optional owning project ID for strict cross-project plan isolation (Stage 10.3 GAP-10.3-01). */
  projectId?: string;
  goal: Goal;
  status: PlanStatus;
  steps: PlanStep[];

  /** Currently executing or last-executed step ID (primary). */
  activeStepId?: string;

  /** Concurrent in-flight step IDs in the active bounded DAG wave (Phase 17.6). */
  activeStepIds?: string[];

  /** Pending checkpoint ID (if status is waiting_for_approval). */
  pendingCheckpointId?: string;

  executionLog: ExecutionLogEntry[];

  /** Paths of files created or modified during execution. */
  artifacts: string[];

  /** Populated after the verify phase. */
  verificationReport?: VerificationReport;

  /** Target Android device ID (if workflow/mobile targeted). */
  deviceId?: string;

  /** Preferred language for voice synthesis (hi, en, hinglish). */
  preferredLanguage?: string;

  /** Synthesized natural language voice response for mobile companion. */
  voiceResponse?: string;

  /** Synthesized natural language text response for display. */
  textResponse?: string;

  /** Optimistic concurrency version incremented on atomic state updates (Phase 17.3). */
  version?: number;

  /** Durable cancellation metadata written by TaskOrchestrator.cancelTask. */
  cancelledAt?: string;
  cancellationReason?: string;
  uncertainStepIds?: string[];

  /** Sanitized approval checkpoint metadata persisted across restarts (Phase 17.4). */
  approvalCheckpoints?: PersistedApprovalCheckpoint[];

  /** Phase 17.5 semantic/grounded planning provenance metadata. */
  planningMetadata?: {
    mode: "deterministic" | "llm_assisted" | "deterministic_fallback";
    groundedInWorkspace: boolean;
    availableRunners?: string[];
    targetFilesVerified?: string[];
    criticRevisions?: number;
    criticApproved?: boolean;
    warnings?: string[];
  };

  /** Phase 17.6 per-plan ExecutionBudget & accumulated usage counters. */
  budget?: ExecutionBudget;
  budgetUsage?: ExecutionBudgetUsage;

  /** Phase 17.7 canonical cross-coordinator convergence & consistency state. */
  sourceCoordinator?: "planner" | "multiagent" | "coding" | "recovery" | "workflow";
  externalCorrelationId?: string;
  agentHandoffs?: AgentHandoffRecord[];
  consistencyStatus?: PlanConsistencyStatus;
  consistencyIssues?: string[];

  /** Phase 17.9 execution wave scheduling decisions & linked recovery results. */
  schedulingDecisions?: Array<{
    timestamp: string;
    waveMode: "parallel_readonly" | "serialized";
    stepIds: string[];
    reason: string;
  }>;
  recoveryResults?: Array<{
    recoveryId: string;
    failureId: string;
    strategyId: string;
    status: string;
    stepId?: string;
    executed?: boolean;
    rollbackVerified?: boolean;
    timestamp: number;
  }>;

  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  updatedAt: string;
}
