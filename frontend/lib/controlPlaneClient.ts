/**
 * MYRAA — Phase 17.10 Agentic Control Plane Client, Sanitizers, RBAC & DAG Utilities
 *
 * Security invariants:
 *   • Consumes only verified existing backend endpoints (/api/explain/plans*, /api/planner/plans/*,
 *     /api/security/session/whoami, /api/security/policy, /api/remote/emergency-stop*).
 *   • Never exposes approval tokens, recovery tokens, auth credentials, raw secrets, or protected
 *     toolArgs in frontend state, URLs, or logs.
 *   • Never duplicates backend verification/execution logic or weakens RBAC/Lockdown/Emergency Stop.
 */

export type DecisionFactStatus =
  | "VERIFIED"
  | "FAILED"
  | "BLOCKED"
  | "UNVERIFIED"
  | "CONFLICTING"
  | "STALE";

export type PlanStatus =
  | "created"
  | "running"
  | "waiting_for_approval"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "recovery_required"
  | "verifying"
  | "outcome_unknown";

export type CallerRole = "admin" | "standard" | "read_only" | "guest" | "unknown";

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

export interface EvidenceRecord {
  evidenceId: string;
  source: string;
  eventType: string;
  timestamp: string;
  verified: boolean;
  fields: Record<string, unknown>;
  hash?: string;
}

export interface PlanListItem {
  id: string;
  status: PlanStatus | string;
  consistencyStatus: "CONSISTENT" | "UNVERIFIED" | "INCONSISTENT" | string;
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
}

export interface PlanListResponse {
  plans: PlanListItem[];
  pagination: PaginationMeta;
}

export interface DagStepView {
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
}

export interface PlanApprovalCheckpointView {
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
}

export interface PlanHandoffView {
  id: string;
  stepId?: string;
  fromAgent: string;
  toAgent: string;
  action: string;
  status: string;
  timestamp: string;
  notes?: string;
}

export interface PlanRecoveryAttemptView {
  recoveryId: string;
  failureId?: string;
  strategyId: string;
  status: string;
  stepId?: string;
  executed?: boolean;
  rollbackVerified?: boolean;
  timestamp: number;
}

export interface PlanExplanationDetail {
  explanationId: string;
  planId: string;
  ownerId?: string;
  projectId?: string;
  generatedAt: string;
  planStatus: PlanStatus | string;
  consistencyStatus: string;
  priority?: string;
  version?: number;
  activeStepIds?: string[];
  pendingCheckpointId?: string;
  uncertainStepIds?: string[];
  cancelledAt?: string;
  cancellationReason?: string;
  createdAt?: string;
  updatedAt?: string;
  startedAt?: string;
  completedAt?: string;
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
  dagRationale: DagStepView[];
  approvalCheckpoints?: PlanApprovalCheckpointView[];
  agentHandoffs?: PlanHandoffView[];
  recoveryAttempts?: PlanRecoveryAttemptView[];
  verificationSummary: {
    verified: boolean;
    completenessStatus: string;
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

export interface StepExplanationDetail {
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
    stepId?: string;
    executed?: boolean;
    rollbackVerified?: boolean;
    timestamp: number;
  }>;
  decisions: ExecutionDecisionFact[];
  evidence: EvidenceRecord[];
  staleFlags: string[];
  conflictFlags: string[];
  unverifiedFlags: string[];
  completenessStatus: string;
  limitations: string[];
  safeNextSteps: string[];
}

export interface ControlPlaneSecurityState {
  callerRole: CallerRole;
  identityId?: string;
  emergencyStopActive: boolean;
  emergencyStopReason?: string;
  emergencyStopSource?: string;
  lockdownActive: boolean;
  lockdownMode?: string;
}

export interface ControlPlanePermissions {
  canInspect: boolean;
  canVerifyReadOnly: boolean;
  canPauseResume: boolean;
  canCancel: boolean;
  canConfirmCheckpoint: boolean;
  canRecoverPlan: boolean;
  canTriggerEmergencyStop: boolean;
  canResetEmergencyStop: boolean;
}

export interface ControlPlaneApiError {
  status: number;
  message: string;
  isUnauthorized: boolean;
  isForbidden: boolean;
  isStaleConflict: boolean;
  isLockdown: boolean;
  isEmergencyStop: boolean;
}

export interface DagWaveGroup {
  waveIndex: number;
  mode: "parallel_readonly" | "serialized" | "mixed";
  steps: DagStepView[];
}

export interface FormattedBudgetMetrics {
  hasBudgetOrUsage: boolean;
  stepsLabel: string;
  toolCallsLabel: string;
  retriesLabel: string;
  wallClockLabel: string;
  concurrencyLabel: string;
  tokenCostLabel: string;
  isTokenCostVerified: boolean;
  exhausted: boolean;
  exhaustedReason?: string;
}

// ---------------------------------------------------------------------------
// Frontend Secret / Protected-Args Scrubbing (Defense-in-Depth)
// ---------------------------------------------------------------------------

const PROTECTED_PROPERTY_KEYS = new Set([
  "toolArgs",
  "argsSnapshot",
  "confirmationToken",
  "approvalToken",
  "rollbackToken",
  "recoveryToken",
  "changeSetApprovalToken",
  "accessToken",
  "refreshToken",
  "deviceToken",
  "secret",
  "password",
  "apiKey",
  "api_key",
]);

const SENSITIVE_TEXT_PATTERNS: Array<[RegExp, string]> = [
  [/\bsora_(?:conf|tok|dev)_[A-Za-z0-9_\-.]+/gi, "[REDACTED_TOKEN]"],
  [/\bmyraa_(?:at|rf)_[A-Za-z0-9_\-.]+/gi, "[REDACTED_TOKEN]"],
  [/\bAIza[0-9A-Za-z\-_]{16,}/g, "AIza...[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "sk-...[REDACTED]"],
  [/\bBearer\s+[A-Za-z0-9_\-.]+/gi, "Bearer [REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g, "eyJ...[REDACTED]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[PRIVATE_KEY_REDACTED]"],
];

export function sanitizeControlPlaneText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let out = raw;
  for (const [pattern, replacement] of SENSITIVE_TEXT_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out.slice(0, 4000);
}

export function redactControlPlaneData<T>(value: T): T {
  const visit = (node: unknown): unknown => {
    if (node === null || node === undefined) return node;
    if (typeof node === "string") return sanitizeControlPlaneText(node);
    if (typeof node === "number" || typeof node === "boolean") return node;
    if (Array.isArray(node)) return node.map((item) => visit(item));
    if (typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (PROTECTED_PROPERTY_KEYS.has(k)) {
          out[k] = "[REDACTED_PROTECTED_FIELD]";
        } else {
          out[k] = visit(v);
        }
      }
      return out;
    }
    return undefined;
  };
  return visit(value) as T;
}

// ---------------------------------------------------------------------------
// RBAC & Security Control Derivation
// ---------------------------------------------------------------------------

export function normalizeCallerRole(raw?: string | null): CallerRole {
  const lower = String(raw || "").trim().toLowerCase();
  if (lower === "admin") return "admin";
  if (lower === "standard" || lower === "user" || lower === "operator") return "standard";
  if (lower === "read_only" || lower === "readonly") return "read_only";
  if (lower === "guest") return "guest";
  return "unknown";
}

export function computeControlPlanePermissions(
  role: CallerRole,
  emergencyStopActive: boolean,
  lockdownActive: boolean,
): ControlPlanePermissions {
  const canInspect = role === "admin" || role === "standard" || role === "read_only";
  const isWriteRole = role === "admin" || role === "standard";
  const isSystemHalted = emergencyStopActive || lockdownActive;

  return {
    canInspect,
    canVerifyReadOnly: canInspect,
    canPauseResume: isWriteRole && !isSystemHalted,
    canCancel: isWriteRole, // Cancel remains permitted during halt/lockdown to stop active tasks
    canConfirmCheckpoint: isWriteRole && !isSystemHalted,
    canRecoverPlan: isWriteRole && !isSystemHalted,
    canTriggerEmergencyStop: canInspect,
    canResetEmergencyStop: role === "admin",
  };
}

// ---------------------------------------------------------------------------
// DAG Wave Topology & Telemetry Formatters
// ---------------------------------------------------------------------------

export function computeDagWaves(steps: DagStepView[]): DagWaveGroup[] {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const stepMap = new Map(steps.map((s) => [s.stepId, s]));
  const depthCache = new Map<string, number>();

  const getDepth = (stepId: string, visiting: Set<string>): number => {
    const cached = depthCache.get(stepId);
    if (cached !== undefined) return cached;
    if (visiting.has(stepId)) return 0; // Defensive cycle break for visualization
    visiting.add(stepId);
    const step = stepMap.get(stepId);
    let maxParent = -1;
    for (const depId of step?.dependsOn || []) {
      if (stepMap.has(depId)) {
        maxParent = Math.max(maxParent, getDepth(depId, visiting));
      }
    }
    visiting.delete(stepId);
    const depth = maxParent + 1;
    depthCache.set(stepId, depth);
    return depth;
  };

  const buckets = new Map<number, DagStepView[]>();
  for (const s of steps) {
    const d = getDepth(s.stepId, new Set<string>());
    const arr = buckets.get(d) || [];
    arr.push(s);
    buckets.set(d, arr);
  }

  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([waveIndex, waveSteps]) => {
      const hasParallel = waveSteps.some((s) => s.schedulingMode === "parallel_readonly");
      const hasSerialized = waveSteps.some(
        (s) => s.schedulingMode === "serialized" || s.isDestructive || s.checkpointRequired,
      );
      const mode: DagWaveGroup["mode"] =
        waveSteps.length > 1 && hasParallel && !hasSerialized
          ? "parallel_readonly"
          : hasParallel && hasSerialized
            ? "mixed"
            : !hasSerialized && waveSteps.length > 1
              ? "parallel_readonly"
              : "serialized";
      return { waveIndex, mode, steps: waveSteps };
    });
}

export function formatBudgetTelemetry(
  budgetSummary?: PlanExplanationDetail["budgetSummary"],
): FormattedBudgetMetrics {
  const b = (budgetSummary?.budget || {}) as Record<string, unknown>;
  const u = (budgetSummary?.usage || {}) as Record<string, unknown>;
  const hasAny = Boolean(budgetSummary && (budgetSummary.budget || budgetSummary.usage));

  const fmtPair = (used: unknown, limit: unknown, suffix = "") => {
    const uStr = typeof used === "number" ? `${used}${suffix}` : "—";
    const lStr = typeof limit === "number" ? `${limit}${suffix}` : "∞";
    return `${uStr} / ${lStr}`;
  };

  const telemetryStatus = String(u.costTelemetryStatus || budgetSummary?.costTelemetryStatus || "");
  const isVerifiedTokens =
    telemetryStatus.startsWith("VERIFIED") && typeof u.costTokens === "number";

  const tokenCostLabel = isVerifiedTokens
    ? `${u.costTokens}${typeof b.maxCostTokens === "number" ? ` / ${b.maxCostTokens}` : ""} tokens (VERIFIED)`
    : `UNVERIFIED — Telemetry unavailable${typeof b.maxCostTokens === "number" ? ` (limit: ${b.maxCostTokens})` : ""}`;

  return {
    hasBudgetOrUsage: hasAny,
    stepsLabel: fmtPair(u.stepsStarted, b.maxSteps),
    toolCallsLabel: fmtPair(u.toolCalls, b.maxToolCalls),
    retriesLabel: fmtPair(u.retriesUsed, b.maxRetriesPerPlan),
    wallClockLabel: fmtPair(u.elapsedWallClockMs, b.maxWallClockMs, "ms"),
    concurrencyLabel: fmtPair(u.maxObservedConcurrency, b.maxParallelSteps),
    tokenCostLabel,
    isTokenCostVerified: isVerifiedTokens,
    exhausted: Boolean(u.exhausted),
    exhaustedReason: typeof u.exhaustedReason === "string" ? sanitizeControlPlaneText(u.exhaustedReason) : undefined,
  };
}

// ---------------------------------------------------------------------------
// API Client Wrapper (strictly existing backend endpoints)
// ---------------------------------------------------------------------------

export function parseControlPlaneError(
  status: number,
  rawBody: any,
  fallbackMessage: string,
): ControlPlaneApiError {
  const rawMsg =
    typeof rawBody?.error === "string"
      ? rawBody.error
      : typeof rawBody?.reason === "string"
        ? rawBody.reason
        : fallbackMessage;
  const message = sanitizeControlPlaneText(rawMsg) || fallbackMessage;
  return {
    status,
    message,
    isUnauthorized: status === 401 || /UNAUTHORIZED/i.test(message),
    isForbidden:
      status === 403 ||
      /PERMISSION_DENIED|PLAN_OWNERSHIP_DENIED|CROSS_PROJECT_ACCESS_DENIED|FORBIDDEN_ROLE/i.test(message),
    isStaleConflict: status === 409 || /CONFLICT|STALE|VERSION_MISMATCH|Cannot cancel/i.test(message),
    isLockdown: status === 423 || /SECURITY_LOCKDOWN/i.test(message),
    isEmergencyStop: status === 503 || /EMERGENCY_STOP/i.test(message),
  };
}

export interface ControlPlaneApiDeps {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  getAuthHeaders: () => Record<string, string>;
}

export function createControlPlaneApi(deps: ControlPlaneApiDeps) {
  const fetchFn = deps.fetchImpl || fetch;
  const baseUrl = deps.baseUrl || "";

  const requestJson = async <T>(
    path: string,
    init?: RequestInit,
  ): Promise<{ ok: true; data: T } | { ok: false; error: ControlPlaneApiError }> => {
    try {
      const headers = {
        "Content-Type": "application/json",
        ...deps.getAuthHeaders(),
        ...(init?.headers || {}),
      };
      const res = await fetchFn(`${baseUrl}${path}`, {
        credentials: "same-origin",
        ...init,
        headers,
      });
      const rawJson = await res.json().catch(() => ({}));
      const cleanJson = redactControlPlaneData(rawJson);
      if (!res.ok) {
        return {
          ok: false,
          error: parseControlPlaneError(res.status, cleanJson, `Request failed (${res.status})`),
        };
      }
      return { ok: true, data: cleanJson as T };
    } catch (err: any) {
      return {
        ok: false,
        error: parseControlPlaneError(
          0,
          { error: err?.message || "Network error" },
          "Unable to reach MYRAA backend.",
        ),
      };
    }
  };

  return {
    async fetchSecurityAndRole(): Promise<ControlPlaneSecurityState> {
      const [whoamiRes, stopRes, policyRes] = await Promise.all([
        requestJson<{
          role?: string;
          identityId?: string;
          session?: { identityId?: string; role?: string };
          lockdownActive?: boolean;
          emergencyStopActive?: boolean;
          mode?: string;
        }>("/api/security/session/whoami", { method: "GET" }),
        requestJson<{ active?: boolean; reason?: string; triggeredBy?: { source?: string } }>(
          "/api/remote/emergency-stop/status",
          { method: "GET" },
        ),
        requestJson<{ success?: boolean; mode?: string }>(
          "/api/security/policy",
          { method: "GET" },
        ),
      ]);

      const rawRole = whoamiRes.ok
        ? whoamiRes.data.role || whoamiRes.data.session?.role
        : undefined;
      const identityId = whoamiRes.ok
        ? whoamiRes.data.identityId || whoamiRes.data.session?.identityId
        : undefined;

      const mode =
        (policyRes.ok && policyRes.data.mode) ||
        (whoamiRes.ok && whoamiRes.data.mode) ||
        undefined;

      return {
        callerRole: normalizeCallerRole(rawRole),
        identityId: identityId ? sanitizeControlPlaneText(identityId) : undefined,
        emergencyStopActive: Boolean(
          (stopRes.ok && stopRes.data.active) ||
            (whoamiRes.ok && whoamiRes.data.emergencyStopActive),
        ),
        emergencyStopReason: stopRes.ok && stopRes.data.reason ? sanitizeControlPlaneText(stopRes.data.reason) : undefined,
        emergencyStopSource:
          stopRes.ok && stopRes.data.triggeredBy?.source
            ? sanitizeControlPlaneText(stopRes.data.triggeredBy.source)
            : undefined,
        lockdownActive: Boolean(
          (whoamiRes.ok && whoamiRes.data.lockdownActive) ||
            mode === "LOCKDOWN",
        ),
      };
    },

    async listPlans(params: {
      page?: number;
      limit?: number;
      status?: string;
      consistencyStatus?: string;
      search?: string;
      projectId?: string;
    }) {
      const qs = new URLSearchParams();
      if (params.page) qs.set("page", String(params.page));
      if (params.limit) qs.set("limit", String(params.limit));
      if (params.status && params.status !== "all") qs.set("status", params.status);
      if (params.consistencyStatus && params.consistencyStatus !== "all") {
        qs.set("consistencyStatus", params.consistencyStatus);
      }
      if (params.search?.trim()) qs.set("q", params.search.trim());
      if (params.projectId?.trim()) qs.set("projectId", params.projectId.trim());
      return requestJson<{ ok: boolean } & PlanListResponse>(`/api/explain/plans?${qs.toString()}`, {
        method: "GET",
      });
    },

    async getPlanExplanation(planId: string, opts?: { page?: number; limit?: number; projectId?: string }) {
      const qs = new URLSearchParams();
      if (opts?.page) qs.set("page", String(opts.page));
      if (opts?.limit) qs.set("limit", String(opts.limit));
      if (opts?.projectId?.trim()) qs.set("projectId", opts.projectId.trim());
      const q = qs.toString();
      return requestJson<{ ok: boolean; explanation: PlanExplanationDetail }>(
        `/api/explain/plans/${encodeURIComponent(planId)}${q ? `?${q}` : ""}`,
        { method: "GET" },
      );
    },

    async getStepExplanation(planId: string, stepId: string, opts?: { projectId?: string }) {
      const qs = new URLSearchParams();
      if (opts?.projectId?.trim()) qs.set("projectId", opts.projectId.trim());
      const q = qs.toString();
      return requestJson<{ ok: boolean; explanation: StepExplanationDetail }>(
        `/api/explain/plans/${encodeURIComponent(planId)}/steps/${encodeURIComponent(stepId)}${q ? `?${q}` : ""}`,
        { method: "GET" },
      );
    },

    async verifyPlanReadOnly(planId: string, projectId?: string) {
      return requestJson<{
        ok: boolean;
        verified: boolean;
        consistencyStatus: string;
        verificationReport: Record<string, unknown>;
        explanation: PlanExplanationDetail;
      }>(`/api/explain/plans/${encodeURIComponent(planId)}/verify`, {
        method: "POST",
        body: JSON.stringify(projectId ? { projectId } : {}),
      });
    },

    async pausePlan(planId: string, projectId?: string) {
      return requestJson<{ planId: string; status: string }>(
        `/api/planner/plans/${encodeURIComponent(planId)}/pause`,
        {
          method: "POST",
          body: JSON.stringify(projectId ? { projectId } : {}),
        },
      );
    },

    async resumePlan(planId: string, projectId?: string) {
      return requestJson<{ planId: string; status: string }>(
        `/api/planner/plans/${encodeURIComponent(planId)}/resume`,
        {
          method: "POST",
          body: JSON.stringify(projectId ? { projectId } : {}),
        },
      );
    },

    async cancelPlan(planId: string, reason: string, projectId?: string) {
      return requestJson<{ planId: string; status: string; cancelledAt?: string; cancellationReason?: string }>(
        `/api/planner/plans/${encodeURIComponent(planId)}/cancel`,
        {
          method: "POST",
          body: JSON.stringify({
            reason: sanitizeControlPlaneText(reason) || "Plan cancelled by operator",
            ...(projectId ? { projectId } : {}),
          }),
        },
      );
    },

    async confirmCheckpoint(
      planId: string,
      checkpointId: string,
      approved: boolean,
      userFeedback?: string,
      projectId?: string,
    ) {
      return requestJson<{ planId: string; status: string; checkpointId: string; approved: boolean }>(
        `/api/planner/plans/${encodeURIComponent(planId)}/checkpoint`,
        {
          method: "POST",
          body: JSON.stringify({
            checkpointId,
            approved,
            ...(userFeedback?.trim() ? { userFeedback: sanitizeControlPlaneText(userFeedback.trim()) } : {}),
            ...(projectId ? { projectId } : {}),
          }),
        },
      );
    },

    async recoverPlan(
      planId: string,
      options?: { projectId?: string; forceReconciliation?: boolean; authorizeContinuationSteps?: string[] },
    ) {
      return requestJson<{
        recovered: boolean;
        planId: string;
        status?: string;
        version?: number;
        lastSafeBoundary?: string;
        unresolvedSteps: string[];
        requiresHumanIntervention: boolean;
        reason?: string;
      }>(`/api/planner/plans/${encodeURIComponent(planId)}/recover`, {
        method: "POST",
        body: JSON.stringify({
          ...(options?.projectId ? { projectId: options.projectId } : {}),
          ...(options?.forceReconciliation ? { forceReconciliation: true } : {}),
          ...(options?.authorizeContinuationSteps?.length
            ? { authorizeContinuationSteps: options.authorizeContinuationSteps }
            : {}),
        }),
      });
    },

    async triggerEmergencyStop(reason: string) {
      return requestJson<{ success: boolean; active: boolean }>(
        "/api/remote/emergency-stop",
        {
          method: "POST",
          body: JSON.stringify({ reason: sanitizeControlPlaneText(reason) || "Triggered from Agentic Control Plane" }),
        },
      );
    },

    async resetEmergencyStop() {
      return requestJson<{ success: boolean; active: boolean }>(
        "/api/remote/emergency-stop/reset",
        {
          method: "POST",
          body: JSON.stringify({}),
        },
      );
    },
  };
}
