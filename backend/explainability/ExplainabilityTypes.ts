/**
 * MYRAA — ExplainabilityTypes (Stage 10.7)
 *
 * Central type definitions and contracts for the read-only Explainability system:
 *   - Structured explanations grounded strictly in verified audit, task, and reminder evidence
 *   - Clear distinction between Decision, Reason, Evidence, Interpretation, and Unknown
 *   - Tamper-resistant, secret-scrubbed evidence representation
 *   - Bounded output limits and deterministic ordering
 *
 * Architecture Invariants:
 *   - AI = proposal, Security = decision, Firewall = enforcement, Executor = execution, Verifier = evidence
 *   - Read-only observer: NEVER overrides decisions, modifies audit records, or grants execution authority.
 *   - Untrusted user, project, or memory text is defanged and NEVER elevated to trusted system evidence.
 *   - Exactly 129 unique LIVE_TOOLS declarations preserved without modification.
 */

// ---------------------------------------------------------------------------
// Constants & Bounded Limits
// ---------------------------------------------------------------------------

export const MAX_EXPLANATION_TEXT_LENGTH = 5000;
export const MAX_EXPLANATIONS_RETURNED = 50;
export const MAX_EVIDENCE_PER_EXPLANATION = 20;
export const MAX_REASON_LENGTH = 1000;

// ---------------------------------------------------------------------------
// Category & Status Types
// ---------------------------------------------------------------------------

export type ExplanationCategory =
  | "security_decision"
  | "task_orchestration"
  | "reminder_lifecycle"
  | "correlation";

export type CompletenessStatus = "complete" | "partial" | "unavailable";

export type EvidenceSource =
  | "audit_log"
  | "plan_store"
  | "checkpoint"
  | "reminder_store"
  | "security_policy"
  | "notification_hub"
  | "recovery_engine"
  | "verification_report"
  | "system_state";

// ---------------------------------------------------------------------------
// Normalized Reason Categories
// ---------------------------------------------------------------------------

export type SecurityReasonCategory =
  | "ALLOWED"
  | "ROLE_PERMISSION_DENIED"
  | "CRITICAL_PATTERN_BLOCKED"
  | "PATH_TRAVERSAL_BLOCKED"
  | "UNTRUSTED_ARGUMENT_BLOCKED"
  | "CONFIRMATION_REQUIRED"
  | "CONFIRMATION_INVALID"
  | "CONFIRMATION_EXPIRED"
  | "CONFIRMATION_REVOKED"
  | "EMERGENCY_STOP_ACTIVE"
  | "SECURITY_LOCKDOWN_ACTIVE"
  | "CONTAINMENT_ACTIVE"
  | "TOOL_DISABLED"
  | "DLP_OUTPUT_REDACTED"
  | "EXECUTION_FAILED"
  | "OUTCOME_UNCERTAIN"
  | "UNKNOWN_DECISION";

export type TaskReasonCategory =
  | "PLAN_CREATED"
  | "PLAN_REJECTED"
  | "STEP_PENDING"
  | "STEP_RUNNING"
  | "STEP_COMPLETED"
  | "STEP_FAILED"
  | "DEPENDENCY_BLOCKED"
  | "AWAITING_APPROVAL"
  | "PLAN_PAUSED"
  | "PLAN_CANCELLED"
  | "CHECKPOINT_CREATED"
  | "CHECKPOINT_REJECTED"
  | "RECOVERY_ACCEPTED"
  | "RECOVERY_BLOCKED"
  | "UNCERTAIN_SIDE_EFFECT"
  | "RECONCILIATION_REQUIRED";

export type ReminderReasonCategory =
  | "PROPOSAL_CREATED"
  | "AWAITING_APPROVAL"
  | "APPROVAL_CAPTURED"
  | "APPROVAL_REVOKED"
  | "APPROVAL_HASH_MISMATCH"
  | "REMINDER_SCHEDULED"
  | "REMINDER_DUE"
  | "NOTIFICATION_DELIVERED"
  | "DELIVERY_FAILED"
  | "DELIVERY_UNKNOWN"
  | "REMINDER_COMPLETED"
  | "REMINDER_CANCELLED";

// ---------------------------------------------------------------------------
// Evidence & Explanation Models
// ---------------------------------------------------------------------------

export interface EvidenceRecord {
  /** Identifier of the evidence record (e.g. audit ID, checkpoint ID, occurrence ID) */
  evidenceId: string;
  /** Originating system source of this evidence */
  source: EvidenceSource;
  /** Associated event type if derived from audit trail */
  eventType?: string;
  /** ISO 8601 timestamp of record generation */
  timestamp: string;
  /** Whether this evidence is cryptographically or durably verified */
  verified: boolean;
  /** Sanitized payload fields relevant to the explanation */
  fields: Record<string, unknown>;
  /** Cryptographic hash if available in source record (e.g. audit ledger hash) */
  hash?: string;
}

export interface RelatedReferences {
  planId?: string;
  stepId?: string;
  checkpointId?: string;
  reminderId?: string;
  occurrenceId?: string;
  projectId?: string;
  toolName?: string;
  deliveryKey?: string;
  auditId?: string;
  sessionId?: string;
  taskPlanId?: string;
}

export interface Explanation {
  /** Unique identifier for this explanation query response */
  explanationId: string;
  /** Primary correlation identifier (audit eventId, planId, reminderId, etc.) */
  correlationId: string;
  /** Timestamp when explanation was generated */
  timestamp: string;
  /** Category of explanation */
  category: ExplanationCategory;
  /** What the system actually decided (e.g. "ALLOW", "BLOCK", "REQUIRE_CONFIRMATION", "DELIVERED") */
  decision: string;
  /** Normalized, safe reason category supporting the decision */
  reasonCategory: string;
  /** Plain-language factual reason recorded for the decision */
  humanReadableReason: string;
  /** Plain-language interpretation of the recorded facts */
  interpretation: string;
  /** Source component responsible for the action or decision */
  sourceComponent: string;
  /** Completeness status of the gathered evidence */
  completenessStatus: CompletenessStatus;
  /** Verified factual records supporting this explanation */
  evidence: EvidenceRecord[];
  /** Related entity references */
  relatedReferences: RelatedReferences;
  /** Safe next steps available to the user (if any exist in approved workflows) */
  safeNextSteps?: string[];
  /** Explicit limitations or caveats regarding the evidence */
  limitations: string[];
  /** Factual elements that could not be established from available records */
  unknowns?: string[];
}

// ---------------------------------------------------------------------------
// Query Interfaces
// ---------------------------------------------------------------------------

export interface SecurityExplanationQuery {
  auditId?: string;
  eventId?: string;
  toolName?: string;
  correlationId?: string;
  limit?: number;
}

export interface TaskExplanationQuery {
  planId: string;
  stepId?: string;
  projectId?: string;
}

export interface ReminderExplanationQuery {
  reminderId: string;
  occurrenceId?: string;
  projectId?: string;
}

export interface CorrelationExplanationQuery {
  correlationId: string;
  projectId?: string;
  limit?: number;
}

// ---------------------------------------------------------------------------
// Phase 13.11 — Read-Only Memory Retrieval Explainability Types
// ---------------------------------------------------------------------------

export type EpistemicMemoryClass = "verified" | "inferred" | "unverified";

export interface MemoryExplanationItem {
  memoryId: string;
  category: string;
  knowledgeType?: string;
  relevanceReasons: string[];
  relevanceScore: number;
  source: string;
  verificationStatus?: string;
  sourceReference?: string;
  epistemicClass: EpistemicMemoryClass;
  isStale: boolean;
  freshnessAction?: string;
  hasConflict: boolean;
  warnings: string[];
  snippet: string;
}

export interface MemoryRetrievalExplanationQuery {
  query?: string;
  projectName?: string;
  sessionId?: string;
  deviceId?: string;
  isExternal?: boolean;
  includeShared?: boolean;
  isStepUpAuthenticated?: boolean;
  retrievalResult?: import("../companion/AdaptiveContextRetriever.ts").AdaptiveContextResult;
}

export interface MemoryRetrievalExplanation {
  explanationId: string;
  timestamp: string;
  category: "memory_retrieval";
  completenessStatus: CompletenessStatus;
  categoriesUsed: string[];
  knowledgeTypesUsed: string[];
  verifiedCount: number;
  inferredCount: number;
  unverifiedCount: number;
  staleCount: number;
  conflictCount: number;
  items: MemoryExplanationItem[];
  summary: string;
  limitations: string[];
  diagnostics?: {
    candidateCount?: number;
    selectedCount?: number;
    filteredOutCount?: number;
    retrievalMode?: string;
    usedFallback?: boolean;
    latencyMs?: number;
    budgetLimit?: number;
    assembledLength?: number;
  };
}

// ---------------------------------------------------------------------------
// Phase 17.9 — Grounded Execution Plan & Step Explainability Types
// ---------------------------------------------------------------------------

export type DecisionFactStatus =
  | "VERIFIED"
  | "FAILED"
  | "BLOCKED"
  | "UNVERIFIED"
  | "CONFLICTING"
  | "STALE";

export interface PaginationMeta {
  page: number;
  limit: number;
  totalCount: number;
  totalPages: number;
  hasMore: boolean;
}

export interface ExecutionDecisionFact {
  id: string;
  factType:
    | "goal_decomposition"
    | "dag_dependency"
    | "wave_scheduling"
    | "tool_selection"
    | "capability_check"
    | "policy_decision"
    | "approval_outcome"
    | "retry_attempt"
    | "budget_check"
    | "recovery_attempt"
    | "verification_outcome"
    | "agent_handoff";
  stepId?: string;
  status: DecisionFactStatus;
  isActualExecutionFact: boolean;
  isLlmAssisted: boolean;
  timestamp: string;
  sourceComponent: string;
  toolName?: string;
  summary: string;
  evidenceRefs: string[];
  details?: Record<string, unknown>;
}

export interface PlanExplanationReport {
  explanationId: string;
  planId: string;
  ownerId?: string;
  projectId?: string;
  generatedAt: string;
  planStatus: string;
  consistencyStatus: string;
  planningOrigin: "deterministic" | "llm_assisted" | "deterministic_fallback";
  goalDecomposition: {
    objective: string;
    category: string;
    complexity?: string;
    priority?: string;
    requiresModification: boolean;
    objectives: string[];
    constraints: string[];
    expectedOutputs: string[];
    successCriteria: string[];
    isLlmAssistedProposal: boolean;
    provenanceNote: string;
  };
  dagRationale: Array<{
    stepId: string;
    phase: string;
    status: string;
    toolName: string;
    description?: string;
    dependsOn: string[];
    selectionReason: string;
    schedulingMode?: "parallel_readonly" | "serialized";
    isDestructive: boolean;
    checkpointRequired: boolean;
    checkpointId?: string;
    assignedAgent?: string;
    executionAttemptId?: string;
    retryCount?: number;
    maxRetries?: number;
    verificationStatus?: string;
    observedState?: string;
    startedAt?: string;
    completedAt?: string;
  }>;
  priority?: string;
  activeStepIds?: string[];
  pendingCheckpointId?: string;
  uncertainStepIds?: string[];
  cancelledAt?: string;
  cancellationReason?: string;
  version?: number;
  createdAt?: string;
  updatedAt?: string;
  startedAt?: string;
  completedAt?: string;
  approvalCheckpoints?: Array<{
    id: string;
    stepId: string;
    toolName: string;
    proposedAction: string;
    impactLevel: string;
    status: string;
    expiresAt: string;
    approvedBy?: string;
    rejectedBy?: string;
    argsHash: string;
  }>;
  agentHandoffs?: Array<{
    id: string;
    stepId?: string;
    fromAgent: string;
    toAgent: string;
    action: string;
    status: string;
    timestamp: string;
    notes?: string;
  }>;
  recoveryAttempts?: Array<{
    recoveryId: string;
    failureId?: string;
    strategyId: string;
    status: string;
    stepId?: string;
    executed?: boolean;
    rollbackVerified?: boolean;
    timestamp: number;
  }>;
  verificationSummary: {
    verified: boolean;
    completenessStatus: CompletenessStatus;
    consistencyStatus: string;
    dependenciesVerified: boolean;
    recoveryVerified?: boolean;
    reportVerified?: boolean;
    staleFlags: string[];
    conflictFlags: string[];
    unverifiedFlags: string[];
    reportSummary?: string;
  };
  budgetSummary?: {
    budget?: Record<string, unknown>;
    usage?: Record<string, unknown>;
    costTelemetryStatus: string;
  };
  decisions: ExecutionDecisionFact[];
  auditHistory: EvidenceRecord[];
  historyPagination: PaginationMeta;
  limitations: string[];
  unknowns: string[];
  safeNextSteps: string[];
}

export interface StepExplanationReport {
  explanationId: string;
  planId: string;
  stepId: string;
  phase: string;
  status: string;
  verificationStatus: string;
  toolName: string;
  argsHash: string;
  assignedAgent?: string;
  executionAttemptId?: string;
  generatedAt: string;
  selectionRationale: string;
  dependencies: Array<{
    stepId: string;
    status: string;
    verificationStatus?: string;
    satisfied: boolean;
  }>;
  schedulingRationale: string;
  approvalOutcome?: {
    checkpointId: string;
    status: string;
    approvedBy?: string;
    rejectedBy?: string;
    argsHashMatch: boolean;
    expiresAt: string;
  };
  recoveryAttempts: Array<{
    recoveryId: string;
    strategyId: string;
    status: string;
    executed?: boolean;
    rollbackVerified?: boolean;
    timestamp: number;
  }>;
  decisions: ExecutionDecisionFact[];
  evidence: EvidenceRecord[];
  staleFlags: string[];
  conflictFlags: string[];
  unverifiedFlags: string[];
  completenessStatus: CompletenessStatus;
  limitations: string[];
  safeNextSteps: string[];
}

export interface PlanExplanationListResponse {
  plans: Array<{
    id: string;
    status: string;
    consistencyStatus: string;
    goal: string;
    category: string;
    priority?: string;
    stepCount: number;
    completedSteps: number;
    uncertainStepCount: number;
    verified: boolean;
    ownerId?: string;
    projectId?: string;
    createdAt: string;
    updatedAt: string;
  }>;
  pagination: PaginationMeta;
}
