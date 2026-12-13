import React, { useState, useEffect, useCallback, useMemo } from "react";
import {
  Activity,
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Cpu,
  GitBranch,
  History,
  Layers,
  Lock,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import {
  createControlPlaneApi,
  computeControlPlanePermissions,
  computeDagWaves,
  formatBudgetTelemetry,
  sanitizeControlPlaneText,
  type ControlPlaneApiError,
  type ControlPlaneSecurityState,
  type DagStepView,
  type DecisionFactStatus,
  type PaginationMeta,
  type PlanApprovalCheckpointView,
  type PlanExplanationDetail,
  type PlanListItem,
  type StepExplanationDetail,
} from "../lib/controlPlaneClient";

export interface AgenticControlPlaneProps {
  isOpen: boolean;
  onClose: () => void;
  getAuthHeaders: () => Record<string, string>;
  initialProjectId?: string;
}

type DetailSectionTab = "dag" | "explain" | "budget_recovery" | "audit";

type PendingHumanAction =
  | { kind: "pause"; planId: string }
  | { kind: "resume"; planId: string }
  | { kind: "cancel"; planId: string }
  | { kind: "recover"; planId: string; uncertainSteps: string[] }
  | { kind: "checkpoint"; planId: string; checkpoint: PlanApprovalCheckpointView; approved: boolean }
  | { kind: "emergency_stop" }
  | { kind: "reset_emergency_stop" };

export function badgeClassForPlanStatus(status: string): string {
  switch (status) {
    case "completed":
      return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/40";
    case "running":
    case "verifying":
      return "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/40";
    case "waiting_for_approval":
      return "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40";
    case "paused":
      return "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/40";
    case "recovery_required":
      return "bg-orange-500/15 text-orange-700 dark:text-orange-300 border-orange-500/40";
    case "outcome_unknown":
      return "bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/40";
    case "cancelled":
      return "bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/40";
    case "failed":
      return "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/40";
    default:
      return "bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-400/30";
  }
}

export function badgeClassForDecisionStatus(status: DecisionFactStatus | string): string {
  switch (status) {
    case "VERIFIED":
    case "CONSISTENT":
      return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/40";
    case "UNVERIFIED":
      return "bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/40";
    case "STALE":
      return "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40";
    case "CONFLICTING":
    case "INCONSISTENT":
      return "bg-rose-500/20 text-rose-700 dark:text-rose-300 border-rose-500/50";
    case "BLOCKED":
    case "FAILED":
      return "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/40";
    default:
      return "bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-400/30";
  }
}

export const AgenticControlPlane: React.FC<AgenticControlPlaneProps> = ({
  isOpen,
  onClose,
  getAuthHeaders,
  initialProjectId,
}) => {
  const api = useMemo(() => createControlPlaneApi({ getAuthHeaders }), [getAuthHeaders]);

  const [securityState, setSecurityState] = useState<ControlPlaneSecurityState>({
    callerRole: "unknown",
    emergencyStopActive: false,
    lockdownActive: false,
  });

  // Plan List State
  const [plans, setPlans] = useState<PlanListItem[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta>({
    page: 1,
    limit: 8,
    totalCount: 0,
    totalPages: 1,
    hasMore: false,
  });
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState("all");
  const [consistencyFilter, setConsistencyFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState(initialProjectId || "");
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState<ControlPlaneApiError | null>(null);

  // Selected Plan Detail & Audit Pagination
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null);
  const [auditPage, setAuditPage] = useState(1);
  const [detail, setDetail] = useState<PlanExplanationDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<ControlPlaneApiError | null>(null);
  const [activeSection, setActiveSection] = useState<DetailSectionTab>("dag");

  // Selected Step Detail
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [stepDetail, setStepDetail] = useState<StepExplanationDetail | null>(null);
  const [loadingStep, setLoadingStep] = useState(false);

  // Action Confirmation & Duplicate Submission Prevention
  const [pendingAction, setPendingAction] = useState<PendingHumanAction | null>(null);
  const [actionInput, setActionInput] = useState("");
  const [selectedContinuationSteps, setSelectedContinuationSteps] = useState<string[]>([]);
  const [inFlightAction, setInFlightAction] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<{
    kind: "success" | "error" | "warn";
    message: string;
  } | null>(null);

  const permissions = useMemo(
    () =>
      computeControlPlanePermissions(
        securityState.callerRole,
        securityState.emergencyStopActive,
        securityState.lockdownActive,
      ),
    [securityState],
  );

  const loadSecurityAndList = useCallback(
    async (targetPage = page) => {
      setLoadingList(true);
      setListError(null);
      try {
        const sec = await api.fetchSecurityAndRole();
        setSecurityState(sec);

        const res = await api.listPlans({
          page: targetPage,
          limit: 8,
          status: statusFilter,
          consistencyStatus: consistencyFilter,
          search: searchQuery,
          projectId: projectFilter || undefined,
        });
        if (!res.ok) {
          setListError(res.error);
          setPlans([]);
          return;
        }
        setPlans(res.data.plans);
        setPagination(res.data.pagination);
        if (!selectedPlanId && res.data.plans.length > 0) {
          setSelectedPlanId(res.data.plans[0].id);
        }
      } finally {
        setLoadingList(false);
      }
    },
    [api, page, statusFilter, consistencyFilter, searchQuery, projectFilter, selectedPlanId],
  );

  const loadPlanDetail = useCallback(
    async (planId: string, targetAuditPage = 1) => {
      setLoadingDetail(true);
      setDetailError(null);
      try {
        const res = await api.getPlanExplanation(planId, {
          page: targetAuditPage,
          limit: 10,
          projectId: projectFilter || undefined,
        });
        if (!res.ok) {
          setDetailError(res.error);
          setDetail(null);
          return;
        }
        setDetail(res.data.explanation);
      } finally {
        setLoadingDetail(false);
      }
    },
    [api, projectFilter],
  );

  const loadStepDetail = useCallback(
    async (planId: string, stepId: string) => {
      setLoadingStep(true);
      try {
        const res = await api.getStepExplanation(planId, stepId, {
          projectId: projectFilter || undefined,
        });
        if (res.ok) {
          setStepDetail(res.data.explanation);
        } else {
          setActionFeedback({ kind: "error", message: res.error.message });
        }
      } finally {
        setLoadingStep(false);
      }
    },
    [api, projectFilter],
  );

  useEffect(() => {
    if (!isOpen) return;
    void loadSecurityAndList(page);
  }, [isOpen, page, statusFilter, consistencyFilter, projectFilter]);

  useEffect(() => {
    if (!isOpen || !selectedPlanId) return;
    void loadPlanDetail(selectedPlanId, auditPage);
  }, [isOpen, selectedPlanId, auditPage]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (pendingAction && !inFlightAction) {
          setPendingAction(null);
        } else if (!inFlightAction) {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, pendingAction, inFlightAction, onClose]);

  const handleSelectPlan = (planId: string) => {
    setSelectedPlanId(planId);
    setAuditPage(1);
    setSelectedStepId(null);
    setStepDetail(null);
    setActionFeedback(null);
  };

  const handleSelectStep = (step: DagStepView) => {
    if (!selectedPlanId) return;
    setSelectedStepId(step.stepId);
    void loadStepDetail(selectedPlanId, step.stepId);
  };

  const handleReadOnlyVerify = async () => {
    if (!selectedPlanId || inFlightAction) return;
    setInFlightAction(true);
    setActionFeedback(null);
    try {
      const res = await api.verifyPlanReadOnly(selectedPlanId, projectFilter || undefined);
      if (!res.ok) {
        setActionFeedback({ kind: "error", message: res.error.message });
      } else {
        setDetail(res.data.explanation);
        setActionFeedback({
          kind: res.data.verified ? "success" : "warn",
          message: `Read-only verification complete: verified=${res.data.verified}, consistency=${res.data.consistencyStatus}.`,
        });
      }
    } finally {
      setInFlightAction(false);
    }
  };

  const openActionModal = (act: PendingHumanAction) => {
    if (inFlightAction) return;
    setActionInput("");
    setSelectedContinuationSteps([]);
    setPendingAction(act);
  };

  const executeConfirmedAction = async () => {
    if (!pendingAction || inFlightAction) return;
    setInFlightAction(true);
    setActionFeedback(null);
    const current = pendingAction;

    try {
      if (current.kind === "emergency_stop") {
        const res = await api.triggerEmergencyStop(actionInput || "Manual Emergency Stop via Agentic Control Plane");
        if (!res.ok) {
          setActionFeedback({ kind: "error", message: res.error.message });
        } else {
          setActionFeedback({ kind: "warn", message: "Emergency Stop activated. All modifying execution halted." });
        }
      } else if (current.kind === "reset_emergency_stop") {
        const res = await api.resetEmergencyStop();
        if (!res.ok) {
          setActionFeedback({ kind: "error", message: res.error.message });
        } else {
          setActionFeedback({ kind: "success", message: "Emergency Stop reset by admin operator." });
        }
      } else if (current.kind === "pause") {
        const res = await api.pausePlan(current.planId, projectFilter || undefined);
        if (!res.ok) {
          setActionFeedback({ kind: "error", message: res.error.message });
        } else {
          setActionFeedback({ kind: "success", message: `Plan '${current.planId}' transitioned to '${res.data.status}'.` });
        }
      } else if (current.kind === "resume") {
        const res = await api.resumePlan(current.planId, projectFilter || undefined);
        if (!res.ok) {
          setActionFeedback({ kind: "error", message: res.error.message });
        } else {
          setActionFeedback({ kind: "success", message: `Plan '${current.planId}' resumed (${res.data.status}).` });
        }
      } else if (current.kind === "cancel") {
        const res = await api.cancelPlan(current.planId, actionInput || "Cancelled by operator", projectFilter || undefined);
        if (!res.ok) {
          setActionFeedback({ kind: "error", message: res.error.message });
        } else {
          setActionFeedback({ kind: "success", message: `Plan '${current.planId}' cancelled.` });
        }
      } else if (current.kind === "checkpoint") {
        const res = await api.confirmCheckpoint(
          current.planId,
          current.checkpoint.id,
          current.approved,
          actionInput,
          projectFilter || undefined,
        );
        if (!res.ok) {
          setActionFeedback({ kind: "error", message: res.error.message });
        } else {
          setActionFeedback({
            kind: current.approved ? "success" : "warn",
            message: `Checkpoint '${current.checkpoint.id}' ${current.approved ? "approved" : "rejected"} -> status '${res.data.status}'.`,
          });
        }
      } else if (current.kind === "recover") {
        const res = await api.recoverPlan(current.planId, {
          projectId: projectFilter || undefined,
          authorizeContinuationSteps: selectedContinuationSteps,
        });
        if (!res.ok) {
          setActionFeedback({ kind: "error", message: res.error.message });
        } else {
          setActionFeedback({
            kind: res.data.requiresHumanIntervention ? "warn" : "success",
            message: res.data.reason || `Recovery reconciled plan -> '${res.data.status || "updated"}'.`,
          });
        }
      }

      setPendingAction(null);
      await loadSecurityAndList(page);
      if (selectedPlanId) {
        await loadPlanDetail(selectedPlanId, auditPage);
      }
    } finally {
      setInFlightAction(false);
    }
  };

  const dagWaves = useMemo(
    () => (detail ? computeDagWaves(detail.dagRationale) : []),
    [detail],
  );
  const budgetMetrics = useMemo(
    () => (detail ? formatBudgetTelemetry(detail.budgetSummary) : null),
    [detail],
  );

  const pendingCheckpoint = useMemo(() => {
    if (!detail?.approvalCheckpoints?.length) return undefined;
    return detail.approvalCheckpoints.find(
      (cp) => cp.id === detail.pendingCheckpointId || cp.status === "pending",
    );
  }, [detail]);

  if (!isOpen) return null;

  return (
    <>
      <div
        onClick={() => !inFlightAction && onClose()}
        className="fixed inset-0 bg-slate-900/45 dark:bg-black/75 z-40 backdrop-blur-md"
        aria-hidden="true"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="control-plane-title"
        data-testid="agentic-control-plane-modal"
        className="fixed inset-2 sm:inset-5 z-50 rounded-2xl bg-white/95 dark:bg-[#05070D]/95 border border-slate-200/90 dark:border-[#202938] text-slate-900 dark:text-[#F4F7FB] backdrop-blur-2xl flex flex-col overflow-hidden shadow-2xl max-w-7xl mx-auto"
      >
        {/* Header */}
        <header className="px-4 sm:px-6 py-3.5 border-b border-slate-200/80 dark:border-[#202938]/80 flex flex-wrap items-center justify-between gap-3 bg-slate-50/85 dark:bg-[#0B0F17]/80 shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-xl border border-sky-200 dark:border-[#00F0FF]/30 bg-sky-50 dark:bg-[#00F0FF]/10 text-sky-600 dark:text-[#00F0FF]">
              <Activity size={18} aria-hidden="true" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  id="control-plane-title"
                  className="font-display font-bold text-sm sm:text-base tracking-[0.16em] uppercase"
                >
                  MYRAA AGENTIC CONTROL PLANE
                </h2>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full border border-sky-300/60 dark:border-[#00F0FF]/30 bg-sky-500/10 text-sky-700 dark:text-[#00F0FF]">
                  ROLE: {securityState.callerRole.toUpperCase()}
                </span>
              </div>
              <p className="text-[11px] font-mono text-slate-600 dark:text-[#8994A6]">
                Canonical DAG Execution · Grounded Explainability · ExecutionBudget &amp; Safe Human Controls
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {permissions.canResetEmergencyStop && securityState.emergencyStopActive && (
              <button
                type="button"
                data-testid="cp-reset-emergency-stop-btn"
                disabled={inFlightAction}
                onClick={() => openActionModal({ kind: "reset_emergency_stop" })}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-mono font-semibold flex items-center gap-1.5 cursor-pointer focus:outline-none focus:ring-2 focus:ring-emerald-400"
              >
                <RotateCcw size={13} aria-hidden="true" />
                Reset Emergency Stop
              </button>
            )}

            <button
              type="button"
              data-testid="cp-emergency-stop-btn"
              disabled={!permissions.canTriggerEmergencyStop || inFlightAction}
              onClick={() => openActionModal({ kind: "emergency_stop" })}
              className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-40 text-white text-xs font-mono font-semibold flex items-center gap-1.5 cursor-pointer focus:outline-none focus:ring-2 focus:ring-rose-400"
            >
              <ShieldAlert size={13} aria-hidden="true" />
              Emergency Stop
            </button>

            <button
              type="button"
              data-testid="cp-refresh-btn"
              disabled={loadingList || loadingDetail}
              onClick={() => {
                void loadSecurityAndList(page);
                if (selectedPlanId) void loadPlanDetail(selectedPlanId, auditPage);
              }}
              aria-label="Refresh control plane state"
              className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-[#202938] bg-slate-100 hover:bg-slate-200 dark:bg-[#111722] text-xs font-mono flex items-center gap-1.5 cursor-pointer focus:outline-none focus:ring-2 focus:ring-sky-500"
            >
              <RefreshCw size={13} className={loadingList ? "animate-spin" : ""} aria-hidden="true" />
              Refresh
            </button>

            <button
              type="button"
              data-testid="cp-close-btn"
              onClick={onClose}
              aria-label="Close Agentic Control Plane"
              className="p-2 rounded-xl border border-slate-200 dark:border-[#202938] bg-slate-100 hover:bg-slate-200 dark:bg-[#111722] text-slate-600 hover:text-slate-900 dark:text-[#8994A6] dark:hover:text-[#F4F7FB] cursor-pointer focus:outline-none focus:ring-2 focus:ring-sky-500"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* Prominent Backend-Enforced Security Banners */}
        {(securityState.emergencyStopActive ||
          securityState.lockdownActive ||
          securityState.callerRole === "read_only" ||
          securityState.callerRole === "guest") && (
          <div className="px-4 sm:px-6 py-2.5 border-b border-slate-200/80 dark:border-[#202938] space-y-1.5 bg-slate-100/70 dark:bg-[#090D16] shrink-0">
            {securityState.emergencyStopActive && (
              <div
                role="alert"
                data-testid="cp-emergency-stop-banner"
                className="px-3 py-2 rounded-lg border border-rose-500/50 bg-rose-500/15 text-rose-700 dark:text-rose-300 text-xs font-mono flex items-center gap-2"
              >
                <ShieldAlert size={15} className="shrink-0" aria-hidden="true" />
                <span>
                  <strong>EMERGENCY STOP ACTIVE:</strong> Modifying, approval, resume, and recovery controls are enforced-blocked.{" "}
                  {securityState.emergencyStopReason ? `Reason: ${securityState.emergencyStopReason}` : ""}
                </span>
              </div>
            )}
            {securityState.lockdownActive && (
              <div
                role="alert"
                data-testid="cp-lockdown-banner"
                className="px-3 py-2 rounded-lg border border-amber-500/50 bg-amber-500/15 text-amber-800 dark:text-amber-300 text-xs font-mono flex items-center gap-2"
              >
                <Lock size={15} className="shrink-0" aria-hidden="true" />
                <span>
                  <strong>SECURITY LOCKDOWN ACTIVE:</strong> System is in strict fail-closed lockdown. Mutating operations are prohibited until admin recovery.
                </span>
              </div>
            )}
            {(securityState.callerRole === "read_only" || securityState.callerRole === "guest") && (
              <div
                data-testid="cp-rbac-notice"
                className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-800/60 text-slate-700 dark:text-slate-300 text-[11px] font-mono flex items-center gap-2"
              >
                <Ban size={13} className="shrink-0" aria-hidden="true" />
                <span>
                  RBAC ({securityState.callerRole.toUpperCase()}):{" "}
                  {securityState.callerRole === "guest"
                    ? "Guest accounts cannot inspect plan explanations or mutate execution state."
                    : "Read-only operator access — inspection and read-only verification permitted; state-changing controls disabled."}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Action Feedback Banner */}
        {actionFeedback && (
          <div
            role="status"
            aria-live="polite"
            data-testid="cp-action-feedback"
            className={`mx-4 sm:mx-6 mt-3 px-3.5 py-2 rounded-lg border text-xs font-mono flex items-center justify-between gap-2 shrink-0 ${
              actionFeedback.kind === "success"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : actionFeedback.kind === "warn"
                  ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                  : "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300"
            }`}
          >
            <span>{actionFeedback.message}</span>
            <button
              type="button"
              onClick={() => setActionFeedback(null)}
              aria-label="Dismiss status message"
              className="underline text-[11px] cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Main Responsive Master / Detail Body */}
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
          {/* LEFT: Plan List, Search, Filters, Pagination */}
          <aside
            aria-label="Execution Plans List"
            className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-slate-200/80 dark:border-[#202938]/80 flex flex-col min-h-0 bg-slate-50/50 dark:bg-[#080C15]"
          >
            <div className="p-3.5 border-b border-slate-200/80 dark:border-[#202938]/80 space-y-2.5 shrink-0">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setPage(1);
                  void loadSecurityAndList(1);
                }}
                className="flex gap-1.5"
              >
                <div className="relative flex-1">
                  <Search size={13} className="absolute left-2.5 top-2.5 text-slate-400" aria-hidden="true" />
                  <input
                    data-testid="cp-search-input"
                    aria-label="Search plans by objective, ID, or project"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search objective, planId..."
                    className="w-full pl-8 pr-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#05070D] text-xs font-mono focus:outline-none focus:ring-2 focus:ring-sky-500"
                  />
                </div>
                <button
                  type="submit"
                  data-testid="cp-search-submit"
                  className="px-2.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-mono cursor-pointer"
                >
                  Go
                </button>
              </form>

              <div className="grid grid-cols-2 gap-2">
                <select
                  aria-label="Filter plans by lifecycle status"
                  data-testid="cp-status-filter"
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value);
                    setPage(1);
                  }}
                  className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#05070D] text-[11px] font-mono"
                >
                  <option value="all">Status: All</option>
                  <option value="running">running</option>
                  <option value="waiting_for_approval">waiting_for_approval</option>
                  <option value="paused">paused</option>
                  <option value="completed">completed</option>
                  <option value="recovery_required">recovery_required</option>
                  <option value="outcome_unknown">outcome_unknown</option>
                  <option value="cancelled">cancelled</option>
                  <option value="failed">failed</option>
                </select>

                <select
                  aria-label="Filter plans by consistency status"
                  data-testid="cp-consistency-filter"
                  value={consistencyFilter}
                  onChange={(e) => {
                    setConsistencyFilter(e.target.value);
                    setPage(1);
                  }}
                  className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#05070D] text-[11px] font-mono"
                >
                  <option value="all">Consistency: All</option>
                  <option value="CONSISTENT">CONSISTENT</option>
                  <option value="UNVERIFIED">UNVERIFIED</option>
                  <option value="INCONSISTENT">INCONSISTENT</option>
                </select>
              </div>

              <input
                aria-label="Filter plans by project ID"
                data-testid="cp-project-filter"
                value={projectFilter}
                onChange={(e) => {
                  setProjectFilter(e.target.value);
                  setPage(1);
                }}
                placeholder="Project scope filter (optional)"
                className="w-full px-2.5 py-1 rounded-lg border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#05070D] text-[11px] font-mono focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            {/* List Body */}
            <div className="flex-1 overflow-y-auto p-3 space-y-2.5" role="list">
              {loadingList && (
                <div data-testid="cp-list-loading" className="p-4 text-xs font-mono text-slate-500 text-center">
                  Loading execution plans...
                </div>
              )}

              {!loadingList && listError && (
                <div
                  role="alert"
                  data-testid="cp-list-error"
                  className="p-3 rounded-xl border border-rose-500/40 bg-rose-500/10 text-xs font-mono text-rose-700 dark:text-rose-300 space-y-2"
                >
                  <div className="font-semibold">Unable to load plans ({listError.status})</div>
                  <div>{listError.message}</div>
                  <button
                    type="button"
                    onClick={() => void loadSecurityAndList(page)}
                    className="px-2.5 py-1 rounded bg-rose-600 text-white text-[11px] cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              )}

              {!loadingList && !listError && plans.length === 0 && (
                <div
                  data-testid="cp-list-empty"
                  className="p-6 rounded-xl border border-dashed border-slate-300 dark:border-[#202938] text-xs font-mono text-slate-500 text-center"
                >
                  No TaskPlans match your current scope or filter criteria.
                </div>
              )}

              {!loadingList &&
                !listError &&
                plans.map((p) => {
                  const isSelected = p.id === selectedPlanId;
                  const pct = p.stepCount > 0 ? Math.round((p.completedSteps / p.stepCount) * 100) : 0;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="listitem"
                      data-testid={`cp-plan-card-${p.id}`}
                      onClick={() => handleSelectPlan(p.id)}
                      className={`w-full text-left p-3 rounded-xl border transition space-y-2 cursor-pointer focus:outline-none focus:ring-2 focus:ring-sky-500 ${
                        isSelected
                          ? "border-sky-500 bg-sky-500/10 dark:bg-[#111722]"
                          : "border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17] hover:border-sky-400/50"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5 flex-wrap">
                        <span
                          className={`text-[10px] font-mono px-2 py-0.5 rounded-full border uppercase ${badgeClassForPlanStatus(p.status)}`}
                        >
                          {p.status}
                        </span>
                        <span
                          className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${badgeClassForDecisionStatus(p.consistencyStatus)}`}
                        >
                          {p.consistencyStatus}
                        </span>
                      </div>

                      <div className="text-xs font-semibold line-clamp-2">
                        {sanitizeControlPlaneText(p.goal)}
                      </div>

                      <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-[#1A2232] overflow-hidden">
                        <div
                          className="h-full bg-sky-500 transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>

                      <div className="flex items-center justify-between text-[10px] font-mono text-slate-500 dark:text-[#8994A6] gap-2 flex-wrap">
                        <span>
                          {p.completedSteps}/{p.stepCount} steps · priority: {(p.priority || "normal").toUpperCase()}
                        </span>
                        {p.uncertainStepCount > 0 && (
                          <span className="text-violet-600 dark:text-violet-300 font-semibold">
                            {p.uncertainStepCount} uncertain
                          </span>
                        )}
                      </div>

                      <div className="text-[10px] font-mono text-slate-500 truncate">
                        {p.ownerId ? `owner:${p.ownerId}` : "owner:n/a"}
                        {p.projectId ? ` · proj:${p.projectId}` : ""} · {new Date(p.updatedAt).toLocaleString()}
                      </div>
                    </button>
                  );
                })}
            </div>

            {/* Bounded Pagination Footer */}
            <div className="px-3.5 py-2.5 border-t border-slate-200/80 dark:border-[#202938]/80 flex items-center justify-between text-[11px] font-mono shrink-0">
              <button
                type="button"
                data-testid="cp-page-prev"
                disabled={pagination.page <= 1 || loadingList}
                onClick={() => setPage((curr) => Math.max(1, curr - 1))}
                className="px-2 py-1 rounded border border-slate-200 dark:border-[#202938] disabled:opacity-40 flex items-center gap-1 cursor-pointer"
              >
                <ChevronLeft size={12} aria-hidden="true" />
                Prev
              </button>
              <span data-testid="cp-page-indicator">
                Page {pagination.page}/{pagination.totalPages} ({pagination.totalCount})
              </span>
              <button
                type="button"
                data-testid="cp-page-next"
                disabled={!pagination.hasMore || loadingList}
                onClick={() => setPage((curr) => curr + 1)}
                className="px-2 py-1 rounded border border-slate-200 dark:border-[#202938] disabled:opacity-40 flex items-center gap-1 cursor-pointer"
              >
                Next
                <ChevronRight size={12} aria-hidden="true" />
              </button>
            </div>
          </aside>

          {/* RIGHT: Plan Detail, Controls, DAG, Explainability & Recovery */}
          <main className="lg:col-span-8 flex flex-col min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4">
            {loadingDetail && (
              <div data-testid="cp-detail-loading" className="p-6 text-xs font-mono text-slate-500">
                Loading grounded plan explanation...
              </div>
            )}

            {!loadingDetail && detailError && (
              <div
                role="alert"
                data-testid="cp-detail-error"
                className="p-4 rounded-xl border border-rose-500/40 bg-rose-500/10 text-xs font-mono text-rose-700 dark:text-rose-300 space-y-2"
              >
                <div className="font-bold">Plan Inspection Blocked / Error ({detailError.status})</div>
                <div>{detailError.message}</div>
              </div>
            )}

            {!loadingDetail && !detailError && !detail && (
              <div
                data-testid="cp-detail-empty"
                className="p-8 rounded-xl border border-dashed border-slate-300 dark:border-[#202938] text-center text-xs font-mono text-slate-500"
              >
                Select an execution plan from the left panel to inspect its DAG, grounded explanations, budget telemetry, and controls.
              </div>
            )}

            {!loadingDetail && detail && (
              <>
                {/* Top Summary & Human Controls */}
                <section className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-slate-50/70 dark:bg-[#0B0F17] space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`text-[11px] font-mono px-2.5 py-0.5 rounded-full border uppercase ${badgeClassForPlanStatus(detail.planStatus)}`}>
                          {detail.planStatus}
                        </span>
                        <span
                          data-testid="cp-detail-verification-badge"
                          className={`text-[11px] font-mono px-2.5 py-0.5 rounded-full border ${
                            detail.verificationSummary.verified
                              ? badgeClassForDecisionStatus("VERIFIED")
                              : badgeClassForDecisionStatus("UNVERIFIED")
                          }`}
                        >
                          {detail.verificationSummary.verified ? "VERIFIED" : "UNVERIFIED"}
                        </span>
                        <span
                          className={`text-[11px] font-mono px-2.5 py-0.5 rounded-full border ${badgeClassForDecisionStatus(detail.consistencyStatus)}`}
                        >
                          {detail.consistencyStatus}
                        </span>
                        <span className="text-[11px] font-mono px-2 py-0.5 rounded border border-slate-300 dark:border-[#202938]">
                          v{detail.version ?? 1} · {detail.planningOrigin}
                        </span>
                      </div>
                      <h3 className="text-sm sm:text-base font-bold">
                        {sanitizeControlPlaneText(detail.goalDecomposition.objective)}
                      </h3>
                      <div className="text-[11px] font-mono text-slate-500 dark:text-[#8994A6]">
                        Plan ID: {detail.planId}
                        {detail.ownerId ? ` · Owner: ${detail.ownerId}` : ""}
                        {detail.projectId ? ` · Project: ${detail.projectId}` : ""}
                      </div>
                      {detail.cancellationReason && (
                        <div className="text-[11px] font-mono text-rose-600 dark:text-rose-300">
                          Cancelled: {detail.cancellationReason} ({detail.cancelledAt})
                        </div>
                      )}
                    </div>

                    {/* Control Buttons — strictly gated by RBAC + Emergency Stop + Lockdown */}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-testid="cp-action-verify"
                        disabled={!permissions.canVerifyReadOnly || inFlightAction}
                        onClick={() => void handleReadOnlyVerify()}
                        className="px-2.5 py-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 disabled:opacity-40 text-xs font-mono flex items-center gap-1 cursor-pointer"
                      >
                        <ShieldCheck size={13} aria-hidden="true" />
                        Verify (Read-Only)
                      </button>

                      {detail.planStatus === "running" && (
                        <button
                          type="button"
                          data-testid="cp-action-pause"
                          disabled={!permissions.canPauseResume || inFlightAction}
                          onClick={() => openActionModal({ kind: "pause", planId: detail.planId })}
                          className="px-2.5 py-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/10 hover:bg-indigo-500/20 disabled:opacity-40 text-xs font-mono flex items-center gap-1 cursor-pointer"
                        >
                          <Pause size={13} aria-hidden="true" />
                          Pause
                        </button>
                      )}

                      {detail.planStatus === "paused" && (
                        <button
                          type="button"
                          data-testid="cp-action-resume"
                          disabled={!permissions.canPauseResume || inFlightAction}
                          onClick={() => openActionModal({ kind: "resume", planId: detail.planId })}
                          className="px-2.5 py-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 disabled:opacity-40 text-xs font-mono flex items-center gap-1 cursor-pointer"
                        >
                          <Play size={13} aria-hidden="true" />
                          Resume
                        </button>
                      )}

                      {(detail.planStatus === "running" ||
                        detail.planStatus === "paused" ||
                        detail.planStatus === "waiting_for_approval" ||
                        detail.planStatus === "recovery_required") && (
                        <button
                          type="button"
                          data-testid="cp-action-cancel"
                          disabled={!permissions.canCancel || inFlightAction}
                          onClick={() => openActionModal({ kind: "cancel", planId: detail.planId })}
                          className="px-2.5 py-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 disabled:opacity-40 text-xs font-mono text-rose-700 dark:text-rose-300 flex items-center gap-1 cursor-pointer"
                        >
                          <Square size={12} aria-hidden="true" />
                          Cancel Plan
                        </button>
                      )}

                      {(detail.planStatus === "recovery_required" ||
                        detail.planStatus === "outcome_unknown" ||
                        detail.planStatus === "paused") && (
                        <button
                          type="button"
                          data-testid="cp-action-recover"
                          disabled={!permissions.canRecoverPlan || inFlightAction}
                          onClick={() =>
                            openActionModal({
                              kind: "recover",
                              planId: detail.planId,
                              uncertainSteps: detail.uncertainStepIds || [],
                            })
                          }
                          className="px-2.5 py-1.5 rounded-lg border border-orange-500/40 bg-orange-500/10 hover:bg-orange-500/20 disabled:opacity-40 text-xs font-mono text-orange-700 dark:text-orange-300 flex items-center gap-1 cursor-pointer"
                        >
                          <RotateCcw size={13} aria-hidden="true" />
                          Reconcile / Recover
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Pending Checkpoint Approval Callout (no raw token in state) */}
                  {pendingCheckpoint && (
                    <div
                      data-testid="cp-pending-checkpoint-box"
                      className="p-3 rounded-xl border border-amber-500/50 bg-amber-500/10 text-xs font-mono flex flex-wrap items-center justify-between gap-3"
                    >
                      <div className="space-y-1">
                        <div className="font-bold text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
                          <AlertTriangle size={14} aria-hidden="true" />
                          Human Checkpoint Approval Required ({pendingCheckpoint.impactLevel.toUpperCase()})
                        </div>
                        <div>
                          Step: <strong>{pendingCheckpoint.stepId}</strong> · Tool: <strong>{pendingCheckpoint.toolName}</strong>
                        </div>
                        <div>Action: {sanitizeControlPlaneText(pendingCheckpoint.proposedAction)}</div>
                        <div className="text-[10px] text-slate-600 dark:text-slate-400">
                          Args SHA-256: {pendingCheckpoint.argsHash} · Expires: {new Date(pendingCheckpoint.expiresAt).toLocaleString()}
                        </div>
                      </div>

                      <div className="flex gap-2">
                        <button
                          type="button"
                          data-testid="cp-checkpoint-approve-btn"
                          disabled={!permissions.canConfirmCheckpoint || inFlightAction}
                          onClick={() =>
                            openActionModal({
                              kind: "checkpoint",
                              planId: detail.planId,
                              checkpoint: pendingCheckpoint,
                              approved: true,
                            })
                          }
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white font-semibold cursor-pointer"
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          data-testid="cp-checkpoint-reject-btn"
                          disabled={!permissions.canConfirmCheckpoint || inFlightAction}
                          onClick={() =>
                            openActionModal({
                              kind: "checkpoint",
                              planId: detail.planId,
                              checkpoint: pendingCheckpoint,
                              approved: false,
                            })
                          }
                          className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-40 text-white font-semibold cursor-pointer"
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Stale / Conflicting / Unverified Evidence Alerts */}
                  {(detail.verificationSummary.staleFlags.length > 0 ||
                    detail.verificationSummary.conflictFlags.length > 0 ||
                    detail.verificationSummary.unverifiedFlags.length > 0) && (
                    <div
                      data-testid="cp-verification-flags"
                      className="p-3 rounded-xl border border-slate-300 dark:border-[#202938] bg-white/80 dark:bg-[#05070D] text-[11px] font-mono space-y-1.5"
                    >
                      {detail.verificationSummary.conflictFlags.map((flag, i) => (
                        <div key={`c-${i}`} className="text-rose-600 dark:text-rose-300 flex items-center gap-1.5">
                          <span className={`px-1.5 py-0.5 rounded border text-[9px] ${badgeClassForDecisionStatus("CONFLICTING")}`}>
                            CONFLICTING
                          </span>
                          <span>{flag}</span>
                        </div>
                      ))}
                      {detail.verificationSummary.staleFlags.map((flag, i) => (
                        <div key={`s-${i}`} className="text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
                          <span className={`px-1.5 py-0.5 rounded border text-[9px] ${badgeClassForDecisionStatus("STALE")}`}>
                            STALE
                          </span>
                          <span>{flag}</span>
                        </div>
                      ))}
                      {detail.verificationSummary.unverifiedFlags.map((flag, i) => (
                        <div key={`u-${i}`} className="text-violet-700 dark:text-violet-300 flex items-center gap-1.5">
                          <span className={`px-1.5 py-0.5 rounded border text-[9px] ${badgeClassForDecisionStatus("UNVERIFIED")}`}>
                            UNVERIFIED
                          </span>
                          <span>{flag}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Detail Navigation Tabs */}
                <div role="tablist" aria-label="Plan detail sections" className="flex flex-wrap gap-2">
                  {(
                    [
                      { id: "dag", label: "DAG & Waves", icon: GitBranch },
                      { id: "explain", label: "Explainability & Decisions", icon: Sparkles },
                      { id: "budget_recovery", label: "Budget & Recovery", icon: Cpu },
                      { id: "audit", label: "Audit Evidence", icon: History },
                    ] as const
                  ).map((tab) => {
                    const Icon = tab.icon;
                    const active = activeSection === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        data-testid={`cp-tab-${tab.id}`}
                        onClick={() => setActiveSection(tab.id)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 border cursor-pointer focus:outline-none focus:ring-2 focus:ring-sky-500 ${
                          active
                            ? "border-sky-500 bg-sky-500/15 text-sky-700 dark:text-[#00F0FF]"
                            : "border-slate-200 dark:border-[#202938] text-slate-600 dark:text-[#8994A6]"
                        }`}
                      >
                        <Icon size={13} aria-hidden="true" />
                        {tab.label}
                      </button>
                    );
                  })}
                </div>

                {/* TAB 1: DAG & Parallel/Serialized Waves + Step Inspector */}
                {activeSection === "dag" && (
                  <div className="space-y-4">
                    <section aria-label="Execution DAG Waves" className="space-y-3" data-testid="cp-dag-waves">
                      {dagWaves.map((wave) => (
                        <div
                          key={wave.waveIndex}
                          className="p-3.5 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17] space-y-2.5"
                        >
                          <div className="flex items-center justify-between gap-2 text-xs font-mono">
                            <span className="font-bold flex items-center gap-1.5">
                              <Layers size={13} aria-hidden="true" />
                              Wave {wave.waveIndex + 1}
                            </span>
                            <span
                              data-testid={`cp-wave-mode-${wave.waveIndex}`}
                              className={`px-2 py-0.5 rounded-full border text-[10px] uppercase ${
                                wave.mode === "parallel_readonly"
                                  ? "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300"
                                  : "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                              }`}
                            >
                              {wave.mode === "parallel_readonly"
                                ? "PARALLEL READ-ONLY WAVE"
                                : wave.mode === "mixed"
                                  ? "MIXED WAVE"
                                  : "SERIALIZED BARRIER"}
                            </span>
                          </div>

                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                            {wave.steps.map((step) => {
                              const isStepSelected = step.stepId === selectedStepId;
                              return (
                                <button
                                  key={step.stepId}
                                  type="button"
                                  data-testid={`cp-dag-step-${step.stepId}`}
                                  onClick={() => handleSelectStep(step)}
                                  className={`p-3 rounded-lg border text-left space-y-1.5 transition cursor-pointer focus:outline-none focus:ring-2 focus:ring-sky-500 ${
                                    isStepSelected
                                      ? "border-sky-500 bg-sky-500/10"
                                      : "border-slate-200 dark:border-[#202938] bg-slate-50/70 dark:bg-[#05070D] hover:border-sky-400/50"
                                  }`}
                                >
                                  <div className="flex items-center justify-between gap-2 flex-wrap">
                                    <span className="font-mono text-xs font-bold">{step.stepId}</span>
                                    <div className="flex items-center gap-1">
                                      <span className={`text-[9px] font-mono px-1.5 py-0.5 rounded border ${badgeClassForPlanStatus(step.status)}`}>
                                        {step.status}
                                      </span>
                                      {step.isDestructive && (
                                        <span className="text-[9px] font-mono px-1.5 py-0.5 rounded border border-rose-500/40 text-rose-600 dark:text-rose-300">
                                          MODIFYING
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                  <div className="text-[11px] font-mono text-sky-700 dark:text-[#00F0FF]">
                                    Tool: {step.toolName} ({step.phase})
                                  </div>
                                  {step.description && (
                                    <div className="text-[11px] text-slate-600 dark:text-slate-300 line-clamp-2">
                                      {sanitizeControlPlaneText(step.description)}
                                    </div>
                                  )}
                                  <div className="text-[10px] font-mono text-slate-500 space-y-0.5">
                                    <div>Depends on: {step.dependsOn.length > 0 ? step.dependsOn.join(", ") : "none (root)"}</div>
                                    <div>
                                      Agent: {step.assignedAgent || "unassigned"} · Attempt: {step.executionAttemptId || "—"}
                                    </div>
                                    {(step.retryCount ?? 0) > 0 && (
                                      <div className="text-amber-600 dark:text-amber-300">
                                        Retries: {step.retryCount}/{step.maxRetries ?? 0}
                                      </div>
                                    )}
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </section>

                    {/* Agent Handoffs */}
                    {detail.agentHandoffs && detail.agentHandoffs.length > 0 && (
                      <section className="p-3.5 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17] space-y-2">
                        <h4 className="text-xs font-mono font-bold uppercase">Agent Handoffs</h4>
                        <div className="space-y-1.5">
                          {detail.agentHandoffs.map((h) => (
                            <div
                              key={h.id}
                              className="p-2 rounded border border-slate-200 dark:border-[#202938] text-[11px] font-mono flex flex-wrap justify-between gap-2"
                            >
                              <span>
                                <strong>{h.fromAgent}</strong> → <strong>{h.toAgent}</strong> ({h.action})
                                {h.stepId ? ` [step:${h.stepId}]` : ""}
                              </span>
                              <span className="text-slate-500">
                                {h.status} · {new Date(h.timestamp).toLocaleTimeString()}
                              </span>
                            </div>
                          ))}
                        </div>
                      </section>
                    )}

                    {/* Selected Step Grounded Inspector */}
                    {selectedStepId && (
                      <section
                        data-testid="cp-step-inspector"
                        className="p-4 rounded-xl border border-sky-500/40 bg-sky-500/5 dark:bg-[#0B0F17] space-y-2.5 text-xs font-mono"
                      >
                        <div className="flex items-center justify-between">
                          <h4 className="font-bold uppercase">Step Evidence Inspector: {selectedStepId}</h4>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedStepId(null);
                              setStepDetail(null);
                            }}
                            className="text-[11px] underline cursor-pointer"
                          >
                            Close
                          </button>
                        </div>

                        {loadingStep && <div>Loading step details...</div>}
                        {!loadingStep && stepDetail && (
                          <div className="space-y-2">
                            <div>
                              <strong>Tool Selection Reason:</strong> {stepDetail.selectionRationale}
                            </div>
                            <div>
                              <strong>Wave / Scheduling Rationale:</strong> {stepDetail.schedulingRationale}
                            </div>
                            <div>
                              <strong>Verification Status:</strong> {stepDetail.verificationStatus} ·{" "}
                              <strong>Args SHA-256:</strong> {stepDetail.argsHash}
                            </div>
                            {stepDetail.approvalOutcome && (
                              <div className="p-2 rounded border border-slate-200 dark:border-[#202938]">
                                Checkpoint {stepDetail.approvalOutcome.checkpointId}:{" "}
                                <strong>{stepDetail.approvalOutcome.status}</strong> · Args Hash Match:{" "}
                                <strong>{String(stepDetail.approvalOutcome.argsHashMatch)}</strong>
                                {stepDetail.approvalOutcome.approvedBy ? ` · Approved by ${stepDetail.approvalOutcome.approvedBy}` : ""}
                              </div>
                            )}
                            {stepDetail.evidence.length > 0 && (
                              <div>
                                <strong>Linked Evidence ({stepDetail.evidence.length}):</strong>
                                <ul className="mt-1 space-y-1">
                                  {stepDetail.evidence.map((ev) => (
                                    <li key={ev.evidenceId} className="text-[11px] text-slate-600 dark:text-slate-300">
                                      • [{ev.source}] {ev.eventType} ({ev.verified ? "VERIFIED" : "UNVERIFIED"}) — {ev.evidenceId}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </div>
                        )}
                      </section>
                    )}
                  </div>
                )}

                {/* TAB 2: Grounded Explainability & LLM vs Runtime Separation */}
                {activeSection === "explain" && (
                  <div className="space-y-4">
                    <section
                      data-testid="cp-goal-provenance"
                      className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17] space-y-2.5 text-xs font-mono"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="font-bold uppercase">Goal Decomposition Provenance</h4>
                        <span
                          className={`px-2 py-0.5 rounded-full border text-[10px] ${
                            detail.goalDecomposition.isLlmAssistedProposal
                              ? "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300"
                              : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                          }`}
                        >
                          {detail.goalDecomposition.isLlmAssistedProposal
                            ? "LLM-ASSISTED PROPOSAL (SEPARATED FROM FACTS)"
                            : "DETERMINISTIC DECOMPOSITION"}
                        </span>
                      </div>
                      <p className="text-slate-600 dark:text-[#8994A6]">
                        {detail.goalDecomposition.provenanceNote}
                      </p>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-[11px]">
                        <div className="p-2.5 rounded border border-slate-200 dark:border-[#202938]">
                          <div className="font-bold mb-1">Objectives &amp; Constraints</div>
                          <div>Objectives: {detail.goalDecomposition.objectives.join(" | ") || "None"}</div>
                          <div>Constraints: {detail.goalDecomposition.constraints.join(" | ") || "None"}</div>
                        </div>
                        <div className="p-2.5 rounded border border-slate-200 dark:border-[#202938]">
                          <div className="font-bold mb-1">Expected Outputs &amp; Success Criteria</div>
                          <div>Outputs: {detail.goalDecomposition.expectedOutputs.join(" | ") || "None"}</div>
                          <div>Criteria: {detail.goalDecomposition.successCriteria.join(" | ") || "None"}</div>
                        </div>
                      </div>
                    </section>

                    <section className="space-y-2" data-testid="cp-decisions-list">
                      <h4 className="text-xs font-mono font-bold uppercase">Grounded Decision Ledger</h4>
                      {detail.decisions.map((d) => (
                        <div
                          key={d.id}
                          className="p-3 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17] text-xs font-mono space-y-1"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className={`px-2 py-0.5 rounded border text-[10px] ${badgeClassForDecisionStatus(d.status)}`}>
                                {d.status}
                              </span>
                              <span className="font-bold">{d.factType}</span>
                              {d.stepId && <span className="text-slate-500">[{d.stepId}]</span>}
                              {d.toolName && <span className="text-sky-600 dark:text-[#00F0FF]">({d.toolName})</span>}
                            </div>
                            <span
                              className={`text-[10px] px-2 py-0.5 rounded border ${
                                d.isActualExecutionFact
                                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                                  : "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300"
                              }`}
                            >
                              {d.isActualExecutionFact ? "RUNTIME FACT" : "PROPOSAL (NON-FACT)"}
                            </span>
                          </div>
                          <div>{sanitizeControlPlaneText(d.summary)}</div>
                          <div className="text-[10px] text-slate-500">
                            Source: {d.sourceComponent} · Evidence Refs: {d.evidenceRefs.join(", ") || "none"} · {new Date(d.timestamp).toLocaleString()}
                          </div>
                        </div>
                      ))}
                    </section>
                  </div>
                )}

                {/* TAB 3: ExecutionBudget & Recovery Evidence */}
                {activeSection === "budget_recovery" && (
                  <div className="space-y-4">
                    <section
                      data-testid="cp-budget-panel"
                      className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17] space-y-3 text-xs font-mono"
                    >
                      <div className="flex items-center justify-between">
                        <h4 className="font-bold uppercase">ExecutionBudget Limits &amp; Telemetry</h4>
                        {budgetMetrics?.exhausted && (
                          <span className="px-2 py-0.5 rounded border border-rose-500/50 bg-rose-500/15 text-rose-700 dark:text-rose-300">
                            BUDGET EXHAUSTED {budgetMetrics.exhaustedReason ? `(${budgetMetrics.exhaustedReason})` : ""}
                          </span>
                        )}
                      </div>

                      {budgetMetrics && budgetMetrics.hasBudgetOrUsage ? (
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-[11px]">
                          <div className="p-2.5 rounded border border-slate-200 dark:border-[#202938]">
                            <div className="text-slate-500">Steps</div>
                            <div className="font-bold">{budgetMetrics.stepsLabel}</div>
                          </div>
                          <div className="p-2.5 rounded border border-slate-200 dark:border-[#202938]">
                            <div className="text-slate-500">Tool Calls</div>
                            <div className="font-bold">{budgetMetrics.toolCallsLabel}</div>
                          </div>
                          <div className="p-2.5 rounded border border-slate-200 dark:border-[#202938]">
                            <div className="text-slate-500">Retries</div>
                            <div className="font-bold">{budgetMetrics.retriesLabel}</div>
                          </div>
                          <div className="p-2.5 rounded border border-slate-200 dark:border-[#202938]">
                            <div className="text-slate-500">Wall-Clock</div>
                            <div className="font-bold">{budgetMetrics.wallClockLabel}</div>
                          </div>
                          <div className="p-2.5 rounded border border-slate-200 dark:border-[#202938]">
                            <div className="text-slate-500">Max Concurrency</div>
                            <div className="font-bold">{budgetMetrics.concurrencyLabel}</div>
                          </div>
                          <div
                            data-testid="cp-token-telemetry"
                            className={`p-2.5 rounded border ${
                              budgetMetrics.isTokenCostVerified
                                ? "border-emerald-500/40 bg-emerald-500/10"
                                : "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300"
                            }`}
                          >
                            <div className="text-slate-500 dark:text-slate-400">Token Cost</div>
                            <div className="font-bold">{budgetMetrics.tokenCostLabel}</div>
                          </div>
                        </div>
                      ) : (
                        <div className="text-slate-500">No ExecutionBudget limits or usage telemetry recorded on this plan.</div>
                      )}
                    </section>

                    <section
                      data-testid="cp-recovery-panel"
                      className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17] space-y-2.5 text-xs font-mono"
                    >
                      <h4 className="font-bold uppercase">Recovery Strategy, Rollback &amp; Post-Verification</h4>
                      {detail.recoveryAttempts && detail.recoveryAttempts.length > 0 ? (
                        <div className="space-y-2">
                          {detail.recoveryAttempts.map((rec) => (
                            <div
                              key={rec.recoveryId}
                              className="p-2.5 rounded border border-slate-200 dark:border-[#202938] space-y-1"
                            >
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <span className="font-bold">
                                  {rec.strategyId} ({rec.recoveryId})
                                </span>
                                <span className={`px-2 py-0.5 rounded border text-[10px] ${badgeClassForDecisionStatus(rec.status === "SUCCESS" ? "VERIFIED" : rec.status)}`}>
                                  {rec.status}
                                </span>
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-300">
                                Executed: <strong>{String(Boolean(rec.executed))}</strong> · Rollback Verified:{" "}
                                <strong>{rec.rollbackVerified === undefined ? "N/A" : String(rec.rollbackVerified)}</strong>
                                {rec.stepId ? ` · Step: ${rec.stepId}` : ""}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="text-slate-500">No recovery executions linked to this plan.</div>
                      )}
                    </section>
                  </div>
                )}

                {/* TAB 4: Bounded Paginated Audit Evidence */}
                {activeSection === "audit" && (
                  <section
                    data-testid="cp-audit-panel"
                    className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17] space-y-3 text-xs font-mono"
                  >
                    <div className="flex items-center justify-between">
                      <h4 className="font-bold uppercase">Redacted Plan Audit History</h4>
                      <span>
                        Page {detail.historyPagination.page}/{detail.historyPagination.totalPages} ({detail.historyPagination.totalCount})
                      </span>
                    </div>
                    {detail.auditHistory.length === 0 ? (
                      <div className="text-slate-500">No audit records matched this plan within the recent ring window.</div>
                    ) : (
                      <div className="space-y-2">
                        {detail.auditHistory.map((ev) => (
                          <div
                            key={ev.evidenceId}
                            className="p-2.5 rounded border border-slate-200 dark:border-[#202938] text-[11px] space-y-1"
                          >
                            <div className="flex items-center justify-between">
                              <span className="font-bold">
                                [{ev.source}] {ev.eventType}
                              </span>
                              <span>{new Date(ev.timestamp).toLocaleString()}</span>
                            </div>
                            <div className="text-slate-600 dark:text-slate-300">
                              ID: {ev.evidenceId} · Chain Digest Verified: {String(ev.verified)}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="flex justify-between pt-2">
                      <button
                        type="button"
                        disabled={detail.historyPagination.page <= 1}
                        onClick={() => setAuditPage((p) => Math.max(1, p - 1))}
                        className="px-2.5 py-1 rounded border border-slate-200 dark:border-[#202938] disabled:opacity-40 cursor-pointer"
                      >
                        Prev Audit Page
                      </button>
                      <button
                        type="button"
                        disabled={!detail.historyPagination.hasMore}
                        onClick={() => setAuditPage((p) => p + 1)}
                        className="px-2.5 py-1 rounded border border-slate-200 dark:border-[#202938] disabled:opacity-40 cursor-pointer"
                      >
                        Next Audit Page
                      </button>
                    </div>
                  </section>
                )}
              </>
            )}
          </main>
        </div>
      </div>

      {/* Explicit Human Confirmation Modal for State-Changing Actions */}
      {pendingAction && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="cp-confirm-title"
          data-testid="cp-human-confirm-modal"
          className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-2xl border border-amber-500/40 bg-white dark:bg-[#0B0F17] p-5 shadow-2xl space-y-3 text-xs font-mono text-slate-900 dark:text-[#F4F7FB]">
            <h3 id="cp-confirm-title" className="text-sm font-bold flex items-center gap-2 text-amber-700 dark:text-amber-300">
              <CheckCircle2 size={16} aria-hidden="true" />
              Confirm Operator Control Action
            </h3>

            <p>
              Action: <strong className="uppercase">{pendingAction.kind.replace("_", " ")}</strong>
            </p>

            {pendingAction.kind === "checkpoint" && (
              <div className="p-2.5 rounded border border-slate-200 dark:border-[#202938] space-y-1">
                <div>Step: {pendingAction.checkpoint.stepId} ({pendingAction.checkpoint.toolName})</div>
                <div>Decision: <strong>{pendingAction.approved ? "APPROVE" : "REJECT"}</strong></div>
                <div>Args SHA-256: {pendingAction.checkpoint.argsHash}</div>
              </div>
            )}

            {(pendingAction.kind === "cancel" ||
              pendingAction.kind === "checkpoint" ||
              pendingAction.kind === "emergency_stop") && (
              <label className="block space-y-1">
                <span>Reason / Operator Note:</span>
                <input
                  data-testid="cp-confirm-reason-input"
                  value={actionInput}
                  onChange={(e) => setActionInput(e.target.value)}
                  placeholder="Enter reason or note..."
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D]"
                />
              </label>
            )}

            {pendingAction.kind === "recover" && pendingAction.uncertainSteps.length > 0 && (
              <div className="space-y-1">
                <div>Authorize continuation for reconciled non-completed steps (optional):</div>
                {pendingAction.uncertainSteps.map((sId) => (
                  <label key={sId} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selectedContinuationSteps.includes(sId)}
                      onChange={(e) =>
                        setSelectedContinuationSteps((prev) =>
                          e.target.checked ? [...prev, sId] : prev.filter((x) => x !== sId),
                        )
                      }
                    />
                    <span>{sId}</span>
                  </label>
                ))}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                data-testid="cp-confirm-cancel-btn"
                disabled={inFlightAction}
                onClick={() => setPendingAction(null)}
                className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-[#202938] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="cp-confirm-submit-btn"
                disabled={inFlightAction}
                onClick={() => void executeConfirmedAction()}
                className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white font-semibold cursor-pointer"
              >
                {inFlightAction ? "Submitting..." : "Confirm Action"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
