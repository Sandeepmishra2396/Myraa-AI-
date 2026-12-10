import React, { useState, useMemo, useEffect, useCallback } from "react";
import { Memory, MemoryCategory } from "../lib/memoryTypes";
import {
  MemoryApprovalDashboard,
  fetchPendingMemoryProposalsWorkflow,
  evaluateMemoryMutationResponse,
  type MemoryMutationOutcome,
} from "./memory/MemoryApprovalDashboard";
import { KnowledgeLearningPanel } from "./memory/KnowledgeLearningPanel";
import { History } from "lucide-react";
import {
  Brain,
  X,
  Trash2,
  Plus,
  User,
  Heart,
  Target,
  Briefcase,
  Users,
  Flame,
  Sparkles,
  RefreshCw,
  HelpCircle,
  ChevronDown,
  ChevronUp,
  ShieldCheck,
  Check,
  Search,
  Download,
  Edit2,
  Save,
  Clock,
  Database,
  Layers,
  ArrowRight,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";

interface MemoryDashboardProps {
  isOpen: boolean;
  onClose: () => void;
  memories: Memory[];
  onAddMemory: (category: MemoryCategory, text: string) => Promise<MemoryMutationOutcome | void>;
  onDeleteMemory: (id: string) => Promise<MemoryMutationOutcome | void>;
  onUpdateMemory?: (id: string, text: string, category?: MemoryCategory) => Promise<MemoryMutationOutcome | void>;
  getAuthHeaders?: () => Record<string, string>;
  onRefreshMemories?: () => Promise<void>;
  themeColor: string;
}

type MemoryHorizon = "all" | "long_term" | "short_term" | "preferences";

const formatDate = (isoStr: string) => {
  try {
    const d = new Date(isoStr);
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  } catch (e) {
    return "Durable Record";
  }
};

export const getRealMetadata = (m: Memory) => {
  const sourceLabels: Record<NonNullable<Memory["source"]>, string> = {
    user_explicit: "User Explicit Statement",
    user_confirmed: "User Confirmed Fact",
    conversation_extracted: "Conversation Extraction (Governed)",
    system_generated: "System / Manual Seed",
    imported: "Imported External Record",
  };
  const confidenceLabels: Record<NonNullable<Memory["confidence"]>, string> = {
    high: "High Confidence",
    medium: "Medium Confidence",
    low: "Low Confidence",
  };
  const importanceLabels: Record<NonNullable<Memory["importance"]>, string> = {
    high: "High Importance",
    medium: "Medium Importance",
    low: "Low Importance",
  };
  const statusLabels: Record<NonNullable<Memory["status"]>, { label: string; isVerified: boolean; badge?: string }> = {
    active: { label: "Active", isVerified: true },
    needs_revalidation: { label: "Needs Review", isVerified: false, badge: "review" },
    archived: { label: "Archived", isVerified: false, badge: "archived" },
  };

  const verificationLabels: Record<NonNullable<Memory["verificationStatus"]>, string> = {
    unverified: "Unverified",
    user_confirmed: "User Confirmed",
    tool_verified: "Tool Verified",
    test_verified: "Test Verified",
    contradicted: "Contradicted",
  };
  const knowledgeTypeLabels: Record<NonNullable<Memory["knowledgeType"]>, string> = {
    preferences: "Preferences",
    project_knowledge: "Project Knowledge",
    instructions: "Instructions",
    facts: "Facts",
    concepts: "Concepts",
    decisions: "Decisions",
    task_context: "Task Context",
    research_knowledge: "Research Knowledge",
  };
  const scopeLabels: Record<NonNullable<Memory["memoryScope"]>, string> = {
    owner: "Owner Scope",
    project: "Project Scope",
    session: "Session Scope",
    device: "Device Scope",
  };

  const source = m.source ? sourceLabels[m.source] || m.source : "Source Unrecorded";
  const confidence = m.confidence ? confidenceLabels[m.confidence] || m.confidence : "Confidence Unspecified";
  const numericConfidence =
    typeof m.confidenceScore === "number"
      ? `${(m.confidenceScore * 100).toFixed(0)}% (${m.confidenceScore.toFixed(2)})`
      : null;
  const confidenceBasis = m.confidenceBasis || null;
  const importance = m.importance ? importanceLabels[m.importance] || m.importance : "Importance Unspecified";
  const statusInfo = m.status ? statusLabels[m.status] : { label: "Active", isVerified: false, badge: undefined };
  const versionLabel = typeof m.version === "number" ? `v${m.version}` : "v1";
  const expiryLabel = m.expiresAt ? formatDate(m.expiresAt) : "Permanent";
  const freshnessLabel = m.updatedAt ? `Updated ${formatDate(m.updatedAt)}` : `Created ${formatDate(m.createdAt)}`;
  const verificationLabel = m.verificationStatus
    ? verificationLabels[m.verificationStatus] || m.verificationStatus
    : null;
  const knowledgeTypeLabel = m.knowledgeType
    ? knowledgeTypeLabels[m.knowledgeType] || m.knowledgeType
    : null;
  const scopeLabel = m.memoryScope ? scopeLabels[m.memoryScope] || m.memoryScope : null;
  const summary = m.summary || null;
  const tags = Array.isArray(m.tags) && m.tags.length > 0 ? m.tags : [];
  const sourceProvenance = m.sourceProvenance || null;
  const relationships = m.relationships || null;
  const entityRefs = Array.isArray(m.entityRefs) && m.entityRefs.length > 0 ? m.entityRefs : [];

  // Phase 13.3 — Authoritative Backend Freshness & Lifecycle Badges
  // Never independently calculate stale status using a fixed frontend threshold.
  // Missing backend freshness metadata is handled safely without fabrication.
  const backendFreshness = m.freshness;
  const hasBackendFreshness = Boolean(backendFreshness && typeof backendFreshness === "object");
  const isExpired =
    typeof backendFreshness?.isExpired === "boolean"
      ? backendFreshness.isExpired
      : Boolean(m.expiresAt && new Date(m.expiresAt) < new Date());
  const isStale = hasBackendFreshness ? Boolean(backendFreshness!.isStale) : false;
  const freshnessAction = hasBackendFreshness && backendFreshness!.suggestedAction
    ? backendFreshness!.suggestedAction
    : null;
  const showReVerificationBadge =
    hasBackendFreshness &&
    Boolean(
      backendFreshness!.needsReVerification ||
        (backendFreshness!.suggestedAction === "propose_reverify" &&
          (!m.verificationStatus || m.verificationStatus === "unverified") &&
          m.status !== "archived"),
    );
  // Superseded: relationships.supersededBy is set
  const isSuperseded = typeof m.relationships?.supersededBy === "string" && m.relationships.supersededBy.length > 0;
  const lifecycleBadge: "stale" | "expired" | "needs_review" | "superseded" | "contradicted" | null =
    isExpired
      ? "expired"
      : isSuperseded
        ? "superseded"
        : m.verificationStatus === "contradicted"
          ? "contradicted"
          : m.status === "needs_revalidation"
            ? "needs_review"
            : isStale
              ? "stale"
              : null;

  const freshnessStatusLabel = hasBackendFreshness
    ? isExpired
      ? "Expired"
      : isStale
        ? "Stale"
        : "Fresh"
    : null;

  return {
    source,
    confidence,
    numericConfidence,
    confidenceBasis,
    importance,
    statusLabel: statusInfo.label,
    isVerifiedStatus: statusInfo.isVerified && (m.source === "user_explicit" || m.source === "user_confirmed"),
    versionLabel,
    expiryLabel,
    freshnessLabel,
    verificationLabel,
    knowledgeTypeLabel,
    scopeLabel,
    summary,
    tags,
    sourceProvenance,
    relationships,
    entityRefs,
    keyLabel: m.key || null,
    deviceLabel: m.deviceId ? `${m.deviceType || "device"}:${m.deviceId}` : null,
    // Phase 13.2 + 13.3 lifecycle/freshness fields
    hasBackendFreshness,
    isExpired,
    isStale,
    isSuperseded,
    freshnessAction,
    freshnessStatusLabel,
    showReVerificationBadge,
    lifecycleBadge,
  };
};

export function MemoryDashboard({
  isOpen,
  onClose,
  memories,
  onAddMemory,
  onDeleteMemory,
  onUpdateMemory,
  getAuthHeaders,
  onRefreshMemories,
  themeColor,
}: MemoryDashboardProps) {
  const [viewMode, setViewMode] = useState<"memories" | "learning" | "pending_approvals">("memories");
  const [pendingCount, setPendingCount] = useState<number>(0);
  const [mutationBanner, setMutationBanner] = useState<MemoryMutationOutcome | null>(null);
  const [activeCategory, setActiveCategory] = useState<MemoryCategory | "all">("all");
  const [activeHorizon, setActiveHorizon] = useState<MemoryHorizon>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [isAdding, setIsAdding] = useState(false);
  const [newText, setNewText] = useState("");
  const [newCategory, setNewCategory] = useState<MemoryCategory>("identity");
  const [submitting, setSubmitting] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [editCategory, setEditCategory] = useState<MemoryCategory>("identity");
  const [expandedProvenance, setExpandedProvenance] = useState<Record<string, boolean>>({});
  const [expandedHistory, setExpandedHistory] = useState<Record<string, boolean>>({});
  const [versionDataByMemory, setVersionDataByMemory] = useState<Record<string, any>>({});
  const [versionCompareByMemory, setVersionCompareByMemory] = useState<Record<string, any>>({});
  const [versionLoadingId, setVersionLoadingId] = useState<string | null>(null);
  const [copiedExport, setCopiedExport] = useState(false);

  // Category Configuration with Aurora Pastel Palettes
  const categoryConfig: Record<
    MemoryCategory,
    { label: string; icon: any; color: string; border: string; bg: string; horizon: "long_term" | "short_term" | "preferences" }
  > = {
    identity: {
      label: "Identity Core",
      icon: User,
      color: "text-amber-600 dark:text-amber-400",
      border: "border-amber-400/30",
      bg: "bg-amber-500/10",
      horizon: "long_term",
    },
    preference: {
      label: "Preferences",
      icon: Heart,
      color: "text-pink-600 dark:text-pink-400",
      border: "border-pink-400/30",
      bg: "bg-pink-500/10",
      horizon: "preferences",
    },
    skill: {
      label: "Skills & Tools",
      icon: Sparkles,
      color: "text-teal-600 dark:text-teal-400",
      border: "border-teal-400/30",
      bg: "bg-teal-500/10",
      horizon: "short_term",
    },
    goal: {
      label: "Life Goals",
      icon: Target,
      color: "text-emerald-600 dark:text-emerald-400",
      border: "border-emerald-400/30",
      bg: "bg-emerald-500/10",
      horizon: "long_term",
    },
    project: {
      label: "Active Projects",
      icon: Briefcase,
      color: "text-sky-600 dark:text-sky-400",
      border: "border-sky-400/30",
      bg: "bg-sky-500/10",
      horizon: "short_term",
    },
    task: {
      label: "Tasks & Routines",
      icon: RefreshCw,
      color: "text-blue-600 dark:text-blue-400",
      border: "border-blue-400/30",
      bg: "bg-blue-500/10",
      horizon: "short_term",
    },
    decision: {
      label: "Key Decisions",
      icon: Brain,
      color: "text-indigo-600 dark:text-indigo-400",
      border: "border-indigo-400/30",
      bg: "bg-indigo-500/10",
      horizon: "short_term",
    },
    relationship: {
      label: "Relationships",
      icon: Users,
      color: "text-purple-600 dark:text-purple-400",
      border: "border-purple-400/30",
      bg: "bg-purple-500/10",
      horizon: "long_term",
    },
    emotional: {
      label: "Milestones",
      icon: Flame,
      color: "text-rose-600 dark:text-rose-400",
      border: "border-rose-400/30",
      bg: "bg-rose-500/10",
      horizon: "long_term",
    },
    behavior: {
      label: "Habits & Patterns",
      icon: Brain,
      color: "text-cyan-600 dark:text-cyan-400",
      border: "border-cyan-400/30",
      bg: "bg-cyan-500/10",
      horizon: "preferences",
    },
    fact: {
      label: "Knowledge & Facts",
      icon: Database,
      color: "text-slate-600 dark:text-slate-400",
      border: "border-slate-400/30",
      bg: "bg-slate-500/10",
      horizon: "long_term",
    },
  };

  const DEFAULT_CATEGORY_CONFIG = {
    label: "Unclassified Knowledge",
    icon: Brain,
    color: "text-slate-600 dark:text-slate-400",
    border: "border-slate-400/30",
    bg: "bg-slate-500/10",
    horizon: "long_term" as const,
  };

  const normalizeCategory = (cat?: string): MemoryCategory | "unclassified" => {
    if (!cat) return "unclassified";
    const lower = String(cat).toLowerCase().trim();
    if (lower === "user_preference" || lower === "preferences") return "preference";
    if (lower in categoryConfig) return lower as MemoryCategory;
    return "unclassified";
  };

  const safeMemories = useMemo(() => {
    return Array.isArray(memories)
      ? memories.filter((m) => m && typeof m === "object" && typeof m.text === "string")
      : [];
  }, [memories]);

  // Counts by Horizon
  const horizonCounts = useMemo(() => {
    let longTerm = 0;
    let shortTerm = 0;
    let prefs = 0;

    safeMemories.forEach((m) => {
      const norm = normalizeCategory(m.category);
      const cfg = (norm !== "unclassified" ? categoryConfig[norm] : undefined) || DEFAULT_CATEGORY_CONFIG;
      if (cfg.horizon === "long_term") longTerm++;
      else if (cfg.horizon === "short_term") shortTerm++;
      else if (cfg.horizon === "preferences") prefs++;
    });

    return {
      total: safeMemories.length,
      longTerm,
      shortTerm,
      preferences: prefs,
    };
  }, [safeMemories, categoryConfig]);

  // Filtered Memories according to Horizon, Category, and Search Query
  const filteredMemories = useMemo(() => {
    return safeMemories.filter((m) => {
      const norm = normalizeCategory(m.category);
      const cfg = (norm !== "unclassified" ? categoryConfig[norm] : undefined) || DEFAULT_CATEGORY_CONFIG;

      // Horizon filter
      if (activeHorizon === "long_term" && cfg.horizon !== "long_term") return false;
      if (activeHorizon === "short_term" && cfg.horizon !== "short_term") return false;
      if (activeHorizon === "preferences" && cfg.horizon !== "preferences") return false;

      // Category filter
      if (activeCategory !== "all" && norm !== activeCategory) return false;

      // Search query
      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase();
        const textMatch = m.text.toLowerCase().includes(query);
        const catMatch = cfg.label.toLowerCase().includes(query) || (norm !== "unclassified" && norm.includes(query));
        return textMatch || catMatch;
      }

      return true;
    });
  }, [safeMemories, activeHorizon, activeCategory, searchQuery, categoryConfig]);

  const toggleProvenance = (id: string) => {
    setExpandedProvenance((prev) => ({
      ...prev,
      [id]: !prev[id],
    }));
  };

  const fetchMemoryVersionHistory = useCallback(
    async (memory: Memory) => {
      setVersionLoadingId(memory.id);
      try {
        const headers = getAuthHeaders?.() ?? {};
        const qs = memory.projectId ? `?projectId=${encodeURIComponent(memory.projectId)}` : "";
        const res = await fetch(`/api/memories/${encodeURIComponent(memory.id)}/versions${qs}`, {
          credentials: "same-origin",
          headers,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setVersionDataByMemory((prev) => ({
            ...prev,
            [memory.id]: { error: data?.error || `Failed to load versions (HTTP ${res.status})` },
          }));
          return;
        }
        setVersionDataByMemory((prev) => ({ ...prev, [memory.id]: data }));
      } catch (err: any) {
        setVersionDataByMemory((prev) => ({
          ...prev,
          [memory.id]: { error: err?.message || "Failed to load version history" },
        }));
      } finally {
        setVersionLoadingId(null);
      }
    },
    [getAuthHeaders],
  );

  const toggleVersionHistory = async (memory: Memory) => {
    const nextOpen = !expandedHistory[memory.id];
    setExpandedHistory((prev) => ({ ...prev, [memory.id]: nextOpen }));
    if (nextOpen) {
      await fetchMemoryVersionHistory(memory);
    }
  };

  const handleCompareVersion = async (memory: Memory, targetVersion: number, currentVersion: number) => {
    try {
      const headers = getAuthHeaders?.() ?? {};
      const qs = new URLSearchParams({
        fromVersion: String(targetVersion),
        toVersion: String(currentVersion),
      });
      if (memory.projectId) qs.set("projectId", memory.projectId);
      const res = await fetch(
        `/api/memories/${encodeURIComponent(memory.id)}/versions/compare?${qs.toString()}`,
        { credentials: "same-origin", headers },
      );
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setVersionCompareByMemory((prev) => ({ ...prev, [memory.id]: data }));
      } else {
        setVersionCompareByMemory((prev) => ({
          ...prev,
          [memory.id]: { error: data?.error || `Comparison failed (HTTP ${res.status})` },
        }));
      }
    } catch (err: any) {
      setVersionCompareByMemory((prev) => ({
        ...prev,
        [memory.id]: { error: err?.message || "Version comparison error" },
      }));
    }
  };

  const handleProposeRollback = async (memory: Memory, targetVersion: number, expectedVersion: number) => {
    setSubmitting(true);
    setMutationBanner(null);
    try {
      const headers = { "Content-Type": "application/json", ...(getAuthHeaders?.() ?? {}) };
      const body: Record<string, any> = {
        targetVersion,
        expectedVersion,
        reason: `Operator UI rollback proposal to v${targetVersion}`,
      };
      if (memory.projectId) body.projectId = memory.projectId;
      const res = await fetch(`/api/memories/${encodeURIComponent(memory.id)}/rollback`, {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      const outcome = evaluateMemoryMutationResponse(res.status, data);
      setMutationBanner(outcome);
      if (outcome.outcome === "pending_approval") {
        await refreshPendingCount();
      }
    } catch (err: any) {
      setMutationBanner({
        outcome: "error",
        isCommitted: false,
        statusCode: 0,
        message: err?.message || "Failed to propose rollback.",
      });
    } finally {
      setSubmitting(false);
    }
  };

  const refreshPendingCount = useCallback(async () => {
    if (!getAuthHeaders) return;
    const res = await fetchPendingMemoryProposalsWorkflow({
      authHeaders: getAuthHeaders(),
    });
    if (res.ok) {
      setPendingCount(res.proposals.length);
    }
  }, [getAuthHeaders]);

  useEffect(() => {
    if (isOpen) {
      refreshPendingCount();
    }
  }, [isOpen, refreshPendingCount]);

  const handleManualAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newText.trim()) return;

    setSubmitting(true);
    setMutationBanner(null);
    try {
      const result = await onAddMemory(newCategory, newText.trim());
      if (result) {
        setMutationBanner(result);
        if (result.outcome === "pending_approval") {
          await refreshPendingCount();
        }
      }
      if (!result || result.outcome !== "error") {
        setNewText("");
        setIsAdding(false);
      }
    } catch (e: any) {
      console.error("[MemoryDashboard] Error adding memory:", e);
      setMutationBanner({
        outcome: "error",
        isCommitted: false,
        statusCode: 0,
        message: e?.message || "Failed to submit memory proposal.",
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartEdit = (m: Memory) => {
    setEditingId(m.id);
    setEditText(m.text);
    setEditCategory(normalizeCategory(m.category));
  };

  const handleSaveEdit = async (id: string) => {
    if (!editText.trim()) return;
    setSubmitting(true);
    setMutationBanner(null);
    try {
      let result: MemoryMutationOutcome | void;
      if (onUpdateMemory) {
        result = await onUpdateMemory(id, editText.trim(), editCategory);
      } else {
        await onDeleteMemory(id);
        result = await onAddMemory(editCategory, editText.trim());
      }
      if (result) {
        setMutationBanner(result);
        if (result.outcome === "pending_approval") {
          await refreshPendingCount();
        }
      }
      if (!result || result.outcome !== "error") {
        setEditingId(null);
      }
    } catch (e: any) {
      console.error("[MemoryDashboard] Error updating memory:", e);
      setMutationBanner({
        outcome: "error",
        isCommitted: false,
        statusCode: 0,
        message: e?.message || "Failed to update memory.",
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (id: string) => {
    setMutationBanner(null);
    try {
      const result = await onDeleteMemory(id);
      if (result) {
        setMutationBanner(result);
        if (result.outcome === "pending_approval") {
          await refreshPendingCount();
        }
      }
    } catch (e: any) {
      console.error("[MemoryDashboard] Error deleting memory:", e);
      setMutationBanner({
        outcome: "error",
        isCommitted: false,
        statusCode: 0,
        message: e?.message || "Failed to propose deletion.",
      });
    }
  };

  const handleExportJSON = () => {
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(safeMemories, null, 2));
    const dl = document.createElement("a");
    dl.setAttribute("href", dataStr);
    dl.setAttribute("download", `myraa_memories_${new Date().toISOString().slice(0, 10)}.json`);
    document.body.appendChild(dl);
    dl.click();
    dl.remove();
    setCopiedExport(true);
    setTimeout(() => setCopiedExport(false), 2000);
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          key="memory-dashboard-root"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className="fixed inset-0 z-50 pointer-events-none overflow-hidden"
        >
          {/* Backdrop Overlay */}
          <motion.div
            key="memory-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm pointer-events-auto transition-opacity"
            data-testid="memory-backdrop"
          />

          {/* Slide-over Container — Light Blue and White Aurora Glass Panel */}
          <motion.div
            key="memory-slideover-panel"
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
            className="absolute inset-y-0 right-0 w-full max-w-xl md:max-w-2xl neural-glass-panel border-l border-[#38bdf8]/20 dark:border-[#202938] text-slate-900 dark:text-slate-100 backdrop-blur-3xl flex flex-col shadow-2xl pointer-events-auto"
            data-testid="memory-dashboard-panel"
          >
            {/* 1. PREMIUM HEADER */}
            <div className="px-5 py-4 border-b border-[#38bdf8]/20 dark:border-[#202938] flex items-center justify-between shrink-0 bg-white/40 dark:bg-[#0B0F17]/40 backdrop-blur-md">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-sky-400/20 via-sky-300/30 to-blue-500/20 border border-sky-400/40 flex items-center justify-center shadow-[0_0_15px_rgba(14,165,233,0.2)]">
                  <Brain size={20} className="text-sky-600 dark:text-sky-400 animate-pulse" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-display font-bold text-sm tracking-tight text-slate-900 dark:text-white uppercase">
                      MYRAA MEMORY GRAPH
                    </h3>
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-400/30 font-semibold flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                      <span>{safeMemories.length} RECORDS</span>
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-0.5">
                    Episodic &amp; Semantic Long-Term Knowledge
                  </p>
                </div>
              </div>

              {/* Action Buttons in Header */}
              <div className="flex items-center gap-1.5">
                {/* Export Memories */}
                <button
                  type="button"
                  onClick={handleExportJSON}
                  className="p-2 rounded-xl text-slate-500 hover:text-sky-600 hover:bg-sky-500/10 transition cursor-pointer"
                  title="Export Memories as JSON"
                  data-testid="export-memory-btn"
                >
                  {copiedExport ? <Check size={16} className="text-emerald-500" /> : <Download size={16} />}
                </button>

                {/* Seed Manual Memory Toggle */}
                <button
                  type="button"
                  onClick={() => setIsAdding(!isAdding)}
                  className={`p-2 rounded-xl transition cursor-pointer flex items-center gap-1 text-xs font-mono font-medium ${
                    isAdding
                      ? "bg-sky-500 text-white shadow-md shadow-sky-500/25"
                      : "text-slate-500 hover:text-sky-600 hover:bg-sky-500/10"
                  }`}
                  title="Add new memory statement"
                  data-testid="add-memory-btn"
                >
                  <Plus size={16} />
                  <span className="hidden sm:inline">Add</span>
                </button>

                {/* Close Button */}
                <button
                  type="button"
                  onClick={onClose}
                  className="p-2 rounded-xl text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/50 dark:hover:bg-slate-800 transition cursor-pointer"
                  title="Close Memory Dashboard (Esc)"
                  data-testid="close-memory-btn"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            {/* View Mode Bar + Mutation Status Banner */}
            <div className="px-5 py-2.5 border-b border-[#38bdf8]/15 dark:border-[#202938] shrink-0 bg-white/30 dark:bg-[#0B0F17]/30 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="memory-tab-committed"
                  onClick={() => setViewMode("memories")}
                  className={`px-3 py-1 rounded-xl text-[11px] font-mono transition cursor-pointer ${
                    viewMode === "memories"
                      ? "bg-sky-500 text-white font-semibold shadow-sm"
                      : "neural-pill text-slate-700 dark:text-slate-300 hover:text-sky-700"
                  }`}
                >
                  Committed Memories ({safeMemories.length})
                </button>
                <button
                  type="button"
                  data-testid="memory-tab-learning"
                  onClick={() => setViewMode("learning")}
                  className={`px-3 py-1 rounded-xl text-[11px] font-mono transition cursor-pointer flex items-center gap-1 ${
                    viewMode === "learning"
                      ? "bg-indigo-600 text-white font-semibold shadow-sm"
                      : "neural-pill text-slate-700 dark:text-slate-300 hover:text-indigo-700"
                  }`}
                >
                  <Sparkles size={11} />
                  <span>Learn &amp; Ingest</span>
                </button>
                <button
                  type="button"
                  data-testid="memory-tab-pending-approvals"
                  onClick={() => setViewMode("pending_approvals")}
                  className={`px-3 py-1 rounded-xl text-[11px] font-mono transition cursor-pointer flex items-center gap-1.5 ${
                    viewMode === "pending_approvals"
                      ? "bg-purple-600 text-white font-semibold shadow-sm"
                      : "neural-pill text-slate-700 dark:text-slate-300 hover:text-purple-700"
                  }`}
                >
                  <span>Pending Approvals</span>
                  <span
                    data-testid="memory-pending-badge"
                    className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                      pendingCount > 0
                        ? "bg-amber-400 text-slate-950"
                        : "bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400"
                    }`}
                  >
                    {pendingCount}
                  </span>
                </button>
              </div>
            </div>

            {mutationBanner && (
              <div
                role={mutationBanner.outcome === "error" ? "alert" : "status"}
                data-testid="memory-mutation-status-banner"
                className={`mx-5 mt-3 rounded-xl border p-2.5 text-xs flex items-center justify-between gap-2 ${
                  mutationBanner.outcome === "pending_approval"
                    ? "border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300"
                    : mutationBanner.outcome === "committed"
                    ? "border-emerald-300 dark:border-emerald-500/40 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300"
                    : "border-rose-300 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/30 text-rose-800 dark:text-rose-300"
                }`}
              >
                <span className="font-medium">
                  {mutationBanner.outcome === "pending_approval"
                    ? `Pending Approval (HTTP 202 — not committed): ${mutationBanner.message}`
                    : mutationBanner.message}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  {mutationBanner.outcome === "pending_approval" && (
                    <button
                      type="button"
                      data-testid="memory-review-pending-btn"
                      onClick={() => setViewMode("pending_approvals")}
                      className="text-[10px] font-mono font-bold underline cursor-pointer"
                    >
                      Review Pending
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setMutationBanner(null)}
                    className="text-[10px] font-mono underline cursor-pointer opacity-80"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            {viewMode === "pending_approvals" ? (
              <div className="flex-1 overflow-y-auto p-4 sm:p-5 scroll-smooth">
                <MemoryApprovalDashboard
                  getAuthHeaders={getAuthHeaders}
                  onPendingCountChange={setPendingCount}
                  onProposalApproved={async () => {
                    await onRefreshMemories?.();
                    await refreshPendingCount();
                  }}
                />
              </div>
            ) : viewMode === "learning" ? (
              <div className="flex-1 overflow-y-auto p-4 sm:p-5 scroll-smooth">
                <KnowledgeLearningPanel
                  getAuthHeaders={getAuthHeaders}
                  onPendingCountChange={refreshPendingCount}
                  onOpenPendingApprovals={() => setViewMode("pending_approvals")}
                />
              </div>
            ) : (
            <>
            {/* 2. OVERVIEW METRICS: 4 INTERACTIVE HORIZON CARDS */}
            <div className="p-4 sm:p-5 border-b border-[#38bdf8]/15 dark:border-[#202938] shrink-0 bg-white/30 dark:bg-[#0B0F17]/30">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                {/* Total All Memories */}
                <button
                  type="button"
                  onClick={() => {
                    setActiveHorizon("all");
                    setActiveCategory("all");
                  }}
                  className={`p-3 rounded-2xl border text-left transition-all cursor-pointer relative overflow-hidden ${
                    activeHorizon === "all" && activeCategory === "all"
                      ? "neural-glass-elevated border-sky-500 shadow-[0_0_15px_rgba(14,165,233,0.18)]"
                      : "neural-glass-subtle hover:border-sky-300/40"
                  }`}
                  data-testid="memory-metric-total"
                >
                  <div className="flex items-center justify-between text-[11px] font-mono text-slate-600 dark:text-slate-400 font-semibold">
                    <span>Total</span>
                    <Database size={13} className="text-sky-600 dark:text-sky-500" />
                  </div>
                  <div className="text-xl font-bold font-mono text-slate-900 dark:text-white mt-1">
                    {horizonCounts.total}
                  </div>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 font-sans block mt-0.5 font-medium">All Knowledge</span>
                </button>

                {/* Long-Term Core */}
                <button
                  type="button"
                  onClick={() => {
                    setActiveHorizon("long_term");
                    setActiveCategory("all");
                  }}
                  className={`p-3 rounded-2xl border text-left transition-all cursor-pointer relative overflow-hidden ${
                    activeHorizon === "long_term"
                      ? "neural-glass-elevated border-amber-500 shadow-[0_0_15px_rgba(245,158,11,0.18)]"
                      : "neural-glass-subtle hover:border-amber-300/40"
                  }`}
                  data-testid="memory-metric-longterm"
                >
                  <div className="flex items-center justify-between text-[11px] font-mono text-slate-600 dark:text-slate-400 font-semibold">
                    <span>Long-Term</span>
                    <Target size={13} className="text-amber-600 dark:text-amber-500" />
                  </div>
                  <div className="text-xl font-bold font-mono text-slate-900 dark:text-white mt-1">
                    {horizonCounts.longTerm}
                  </div>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 font-sans block mt-0.5 font-medium">Core Identity</span>
                </button>

                {/* User Preferences */}
                <button
                  type="button"
                  onClick={() => {
                    setActiveHorizon("preferences");
                    setActiveCategory("all");
                  }}
                  className={`p-3 rounded-2xl border text-left transition-all cursor-pointer relative overflow-hidden ${
                    activeHorizon === "preferences"
                      ? "neural-glass-elevated border-pink-500 shadow-[0_0_15px_rgba(236,72,153,0.18)]"
                      : "neural-glass-subtle hover:border-pink-300/40"
                  }`}
                  data-testid="memory-metric-preferences"
                >
                  <div className="flex items-center justify-between text-[11px] font-mono text-slate-600 dark:text-slate-400 font-semibold">
                    <span>Preferences</span>
                    <Heart size={13} className="text-pink-600 dark:text-pink-500" />
                  </div>
                  <div className="text-xl font-bold font-mono text-slate-900 dark:text-white mt-1">
                    {horizonCounts.preferences}
                  </div>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 font-sans block mt-0.5 font-medium">Adaptive Habits</span>
                </button>

                {/* Short-Term / Working Context */}
                <button
                  type="button"
                  onClick={() => {
                    setActiveHorizon("short_term");
                    setActiveCategory("all");
                  }}
                  className={`p-3 rounded-2xl border text-left transition-all cursor-pointer relative overflow-hidden ${
                    activeHorizon === "short_term"
                      ? "neural-glass-elevated border-teal-500 shadow-[0_0_15px_rgba(20,184,166,0.18)]"
                      : "neural-glass-subtle hover:border-teal-300/40"
                  }`}
                  data-testid="memory-metric-shortterm"
                >
                  <div className="flex items-center justify-between text-[11px] font-mono text-slate-600 dark:text-slate-400 font-semibold">
                    <span>Working</span>
                    <Clock size={13} className="text-teal-600 dark:text-teal-500" />
                  </div>
                  <div className="text-xl font-bold font-mono text-slate-900 dark:text-white mt-1">
                    {horizonCounts.shortTerm}
                  </div>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 font-sans block mt-0.5 font-medium">Projects &amp; Tasks</span>
                </button>
              </div>
            </div>

            {/* 3. SEARCH & CATEGORY FILTER BAR */}
            <div className="px-5 py-3 border-b border-[#38bdf8]/15 dark:border-[#202938] shrink-0 bg-white/20 dark:bg-[#0B0F17]/20 space-y-2.5">
              {/* Search Bar */}
              <div className="neural-glass-subtle rounded-xl border border-[#38bdf8]/30 dark:border-[#202938] px-3 py-1.5 flex items-center gap-2 focus-within:border-sky-500 focus-within:ring-2 focus-within:ring-sky-500/20">
                <Search size={14} className="text-slate-500 dark:text-slate-400 shrink-0" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search memories, keywords, facts, entities..."
                  className="w-full bg-transparent border-none text-xs text-slate-900 dark:text-slate-100 placeholder-slate-500 dark:placeholder-slate-400 focus:outline-none font-sans"
                  data-testid="memory-search-input"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    className="text-slate-400 hover:text-slate-600 p-0.5"
                    title="Clear search"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              {/* Horizontal Category Filter Pills */}
              <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5">
                <button
                  type="button"
                  onClick={() => setActiveCategory("all")}
                  className={`px-2.5 py-1 rounded-xl text-[11px] font-mono whitespace-nowrap transition cursor-pointer ${
                    activeCategory === "all"
                      ? "bg-sky-500 text-white font-semibold shadow-sm"
                      : "neural-pill text-slate-700 dark:text-slate-300 hover:text-sky-700 font-medium"
                  }`}
                  data-testid="category-filter-all"
                >
                  All ({safeMemories.length})
                </button>
                {(Object.keys(categoryConfig) as MemoryCategory[]).map((cat) => {
                  const cfg = categoryConfig[cat];
                  const Icon = cfg.icon;
                  const count = safeMemories.filter((m) => normalizeCategory(m.category) === cat).length;
                  if (count === 0 && activeCategory !== cat) return null;

                  return (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setActiveCategory(cat)}
                      className={`px-2.5 py-1 rounded-xl text-[11px] font-mono whitespace-nowrap transition cursor-pointer flex items-center gap-1.5 ${
                        activeCategory === cat
                          ? "bg-sky-500 text-white font-semibold shadow-sm"
                          : "neural-pill text-slate-700 dark:text-slate-300 hover:text-sky-700 font-medium"
                      }`}
                      data-testid={`category-filter-${cat}`}
                    >
                      <Icon size={11} />
                      <span>{cfg.label.split(" ")[0]}</span>
                      <span className="opacity-75">({count})</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 4. MANUAL SEED DRAWER */}
            <AnimatePresence>
              {isAdding && (
                <motion.div
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.2 }}
                  className="overflow-hidden border-b border-[#38bdf8]/20 dark:border-[#202938] bg-sky-50/50 dark:bg-slate-900/50"
                  data-testid="manual-memory-drawer"
                >
                  <form onSubmit={handleManualAdd} className="p-4 sm:p-5 space-y-3.5">
                    <div>
                      <label className="block text-[11px] font-mono font-semibold tracking-wider text-slate-600 dark:text-slate-300 uppercase mb-2">
                        Memory Archetype Category
                      </label>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                        {(Object.keys(categoryConfig) as MemoryCategory[]).map((cat) => {
                          const cfg = categoryConfig[cat];
                          const Icon = cfg.icon;
                          const active = newCategory === cat;
                          return (
                            <button
                              key={cat}
                              type="button"
                              onClick={() => setNewCategory(cat)}
                              className={`flex items-center gap-1.5 p-2 rounded-xl border text-xs font-sans transition cursor-pointer ${
                                active
                                  ? "border-sky-500 bg-sky-500/15 text-sky-700 dark:text-sky-300 font-semibold"
                                  : "neural-glass-subtle text-slate-600 dark:text-slate-400 hover:text-slate-900"
                              }`}
                            >
                              <Icon size={12} className={cfg.color} />
                              <span className="truncate">{cfg.label.split(" ")[0]}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div>
                      <label
                        htmlFor="memory-statement-input"
                        className="block text-[11px] font-mono font-semibold tracking-wider text-slate-600 dark:text-slate-300 uppercase mb-1.5"
                      >
                        Recollection Statement (Declarative statement)
                      </label>
                      <textarea
                        id="memory-statement-input"
                        value={newText}
                        onChange={(e) => setNewText(e.target.value)}
                        placeholder="e.g. User prefers concise answers with typescript code examples and dark terminal themes."
                        rows={3}
                        required
                        className="w-full text-xs p-3 rounded-xl border border-[#38bdf8]/30 dark:border-[#202938] bg-white/80 dark:bg-slate-900/80 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-sky-500 focus:ring-2 focus:ring-sky-500/20 resize-none font-sans"
                        data-testid="new-memory-text-input"
                      />
                    </div>

                    <div className="flex gap-2 justify-end">
                      <button
                        type="button"
                        onClick={() => setIsAdding(false)}
                        className="px-3.5 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-mono text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={submitting || !newText.trim()}
                        className="px-4 py-1.5 rounded-xl bg-gradient-to-r from-sky-500 to-blue-600 hover:from-sky-600 hover:to-blue-700 text-white font-mono font-bold text-xs uppercase tracking-wider transition disabled:opacity-50 cursor-pointer shadow-md shadow-sky-500/20"
                        data-testid="commit-memory-btn"
                      >
                        {submitting ? "Submitting..." : "Propose Memory"}
                      </button>
                    </div>
                  </form>
                </motion.div>
              )}
            </AnimatePresence>

            {/* 5. MEMORIES LIST SECTION */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-3 relative scroll-smooth">
              <AnimatePresence initial={false}>
                {filteredMemories.length === 0 ? (
                  <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    className="h-full flex flex-col items-center justify-center p-8 text-center text-slate-400"
                  >
                    <div className="p-4 rounded-full border border-dashed border-[#38bdf8]/30 bg-sky-500/5 mb-3">
                      <Brain size={32} className="text-sky-500/60" />
                    </div>
                    <h4 className="text-sm font-semibold tracking-wide text-slate-800 dark:text-slate-100">
                      No memories match your query
                    </h4>
                    <p className="text-xs max-w-xs mt-1.5 leading-relaxed font-mono text-slate-500">
                      {searchQuery
                        ? `No recollections found matching "${searchQuery}".`
                        : "Start speaking or working with MYRAA to consolidate automatic long-term memory."}
                    </p>
                  </motion.div>
                ) : (
                  filteredMemories.map((m) => {
                    const normalized = normalizeCategory(m.category);
                    const cfg = (normalized !== "unclassified" ? categoryConfig[normalized] : undefined) || DEFAULT_CATEGORY_CONFIG;
                    const Icon = cfg.icon || Brain;
                    const meta = getRealMetadata(m);
                    const isProvOpen = !!expandedProvenance[m.id];
                    const isEditing = editingId === m.id;

                    return (
                      <motion.div
                        key={m.id}
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.98 }}
                        transition={{ duration: 0.18 }}
                        className="p-3.5 sm:p-4 rounded-2xl neural-glass-subtle border border-[#38bdf8]/20 dark:border-[#202938] hover:border-sky-400/40 transition-all shadow-sm group relative"
                        data-testid={`memory-item-${m.id}`}
                      >
                        {/* Edit Mode or Normal Display */}
                        {isEditing ? (
                          <div className="space-y-3">
                            <div className="flex items-center justify-between">
                              <span className="text-[10px] font-mono uppercase tracking-wider text-sky-600 font-bold">
                                Edit Memory
                              </span>
                              <select
                                value={editCategory}
                                onChange={(e) => setEditCategory(e.target.value as MemoryCategory)}
                                className="text-xs font-mono p-1 rounded-lg border border-[#38bdf8]/30 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200"
                              >
                                {(Object.keys(categoryConfig) as MemoryCategory[]).map((c) => (
                                  <option key={c} value={c}>
                                    {categoryConfig[c].label}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <textarea
                              value={editText}
                              onChange={(e) => setEditText(e.target.value)}
                              rows={3}
                              className="w-full text-xs p-2.5 rounded-xl border border-sky-400/50 bg-white/90 dark:bg-slate-900/90 text-slate-900 dark:text-slate-100 focus:outline-none font-sans"
                            />
                            <div className="flex gap-2 justify-end">
                              <button
                                type="button"
                                onClick={() => setEditingId(null)}
                                className="px-3 py-1 rounded-lg border text-xs font-mono text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                onClick={() => handleSaveEdit(m.id)}
                                disabled={submitting}
                                className="px-3 py-1 rounded-lg bg-sky-500 hover:bg-sky-600 text-white font-mono text-xs flex items-center gap-1 transition cursor-pointer shadow-sm"
                              >
                                <Save size={12} />
                                <span>Save</span>
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className="flex items-start justify-between gap-3">
                              <div className="flex gap-3 overflow-hidden">
                                {/* Category Icon Badge */}
                                <div
                                  className={`p-2 rounded-xl border mt-0.5 shrink-0 ${cfg.bg} ${cfg.border} ${cfg.color}`}
                                >
                                  <Icon size={15} />
                                </div>

                                <div className="overflow-hidden">
                                  <div className="flex items-center gap-2">
                                    <span
                                      className={`text-[9px] font-mono uppercase tracking-wider font-bold ${cfg.color}`}
                                      data-testid={`memory-card-category-${m.id}`}
                                    >
                                      {cfg.label}
                                    </span>
                                    {meta.knowledgeTypeLabel && (
                                      <span
                                        className="text-[8px] font-mono uppercase px-1.5 py-0.2 rounded bg-sky-500/10 text-sky-600 dark:text-sky-400 border border-sky-400/30 font-semibold"
                                        data-testid={`memory-card-knowledge-type-${m.id}`}
                                      >
                                        {meta.knowledgeTypeLabel}
                                      </span>
                                    )}
                                    {meta.lifecycleBadge && (
                                      <span
                                        className={`text-[8px] font-mono uppercase px-1.5 py-0.2 rounded border font-semibold ${
                                          meta.lifecycleBadge === "expired" || meta.lifecycleBadge === "contradicted"
                                            ? "bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-400/30"
                                            : meta.lifecycleBadge === "superseded"
                                              ? "bg-slate-500/10 text-slate-600 dark:text-slate-400 border-slate-400/30"
                                              : "bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-400/30"
                                        }`}
                                        data-testid={`memory-card-lifecycle-badge-${m.id}`}
                                      >
                                        {meta.lifecycleBadge.replace("_", " ")}
                                      </span>
                                    )}
                                    {meta.showReVerificationBadge && (
                                      <span
                                        className="text-[8px] font-mono uppercase px-1.5 py-0.2 rounded bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-400/30 font-semibold"
                                        data-testid={`memory-card-reverify-badge-${m.id}`}
                                      >
                                        Needs Re-verification
                                      </span>
                                    )}
                                    <span className="text-[9px] font-mono text-slate-500 dark:text-slate-400 font-medium">
                                      · {formatDate(m.createdAt)} · {meta.versionLabel}
                                    </span>
                                    {m.projectId && (
                                      <span
                                        className="text-[8px] font-mono uppercase px-1.5 py-0.2 rounded bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 border border-cyan-400/30 font-semibold"
                                        data-testid={`memory-project-badge-${m.id}`}
                                      >
                                        {m.projectId}
                                      </span>
                                    )}
                                  </div>

                                  {meta.summary && (
                                    <div
                                      className="text-[11px] font-sans font-medium text-sky-800 dark:text-sky-300 italic mt-1 bg-sky-50 dark:bg-sky-950/40 px-2 py-0.5 rounded border border-sky-300/30"
                                      data-testid={`memory-summary-${m.id}`}
                                    >
                                      Summary: {meta.summary}
                                    </div>
                                  )}

                                  <p className="text-xs text-slate-900 dark:text-slate-100 mt-1 font-sans leading-relaxed break-words font-medium">
                                    {m.text}
                                  </p>

                                  {meta.tags.length > 0 && (
                                    <div
                                      className="flex flex-wrap gap-1 mt-1.5"
                                      data-testid={`memory-tags-${m.id}`}
                                    >
                                      {meta.tags.map((tag) => (
                                        <span
                                          key={tag}
                                          className="px-1.5 py-0.5 text-[9px] font-mono rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700"
                                        >
                                          #{tag}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              </div>

                              {/* Card Action Controls: History, Edit & Delete */}
                              <div className="flex items-center gap-1 shrink-0 opacity-80 sm:opacity-0 group-hover:opacity-100 transition-opacity">
                                <button
                                  type="button"
                                  onClick={() => toggleVersionHistory(m)}
                                  className="p-1.5 rounded-lg text-slate-500 hover:text-purple-600 hover:bg-purple-500/10 transition cursor-pointer"
                                  title="Version history & governed rollback"
                                  data-testid={`version-history-btn-${m.id}`}
                                >
                                  <History size={13} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleStartEdit(m)}
                                  className="p-1.5 rounded-lg text-slate-500 hover:text-sky-600 hover:bg-sky-500/10 transition cursor-pointer"
                                  title="Edit memory"
                                  data-testid={`edit-memory-${m.id}`}
                                >
                                  <Edit2 size={13} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDelete(m.id)}
                                  className="p-1.5 rounded-lg text-slate-500 hover:text-rose-500 hover:bg-rose-500/10 transition cursor-pointer"
                                  title="Propose forgetting memory"
                                  data-testid={`delete-memory-${m.id}`}
                                >
                                  <Trash2 size={13} />
                                </button>
                              </div>
                            </div>

                            {/* Version History & Rollback Panel */}
                            {expandedHistory[m.id] && (
                              <div
                                data-testid={`version-history-panel-${m.id}`}
                                className="mt-3 p-3 rounded-xl border border-purple-300/40 dark:border-purple-500/30 bg-purple-50/40 dark:bg-purple-950/20 text-[10px] font-mono space-y-2"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-bold text-purple-800 dark:text-purple-300 uppercase">
                                    Version History (Current: v{m.version ?? 1})
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => fetchMemoryVersionHistory(m)}
                                    className="text-[10px] underline text-purple-700 dark:text-purple-300 cursor-pointer"
                                  >
                                    {versionLoadingId === m.id ? "Loading..." : "Refresh"}
                                  </button>
                                </div>

                                {versionDataByMemory[m.id]?.error && (
                                  <div className="text-rose-700 dark:text-rose-300">
                                    {versionDataByMemory[m.id].error}
                                  </div>
                                )}

                                {Array.isArray(versionDataByMemory[m.id]?.versions) &&
                                versionDataByMemory[m.id].versions.some((v: any) => !v.isCurrent) ? (
                                  <div className="space-y-1.5">
                                    {versionDataByMemory[m.id].versions
                                      .filter((snap: any) => !snap.isCurrent)
                                      .map((snap: any) => (
                                        <div
                                          key={snap.version}
                                          data-testid={`version-snapshot-${m.id}-v${snap.version}`}
                                          className="rounded-lg border border-purple-200/60 dark:border-purple-800/50 bg-white/80 dark:bg-slate-900/70 p-2 space-y-1"
                                        >
                                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                                            <span className="font-bold text-slate-800 dark:text-slate-200">
                                              v{snap.version} · {formatDate(snap.capturedAt)}
                                              {snap.approvedBy ? ` · Approved by ${snap.approvedBy}` : ""}
                                            </span>
                                            <div className="flex items-center gap-1.5">
                                              <button
                                                type="button"
                                                data-testid={`compare-version-btn-${m.id}-v${snap.version}`}
                                                onClick={() => handleCompareVersion(m, snap.version, m.version ?? 1)}
                                                className="px-2 py-0.5 rounded bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-200 font-bold cursor-pointer"
                                              >
                                                Compare
                                              </button>
                                              <button
                                                type="button"
                                                data-testid={`propose-rollback-btn-${m.id}-v${snap.version}`}
                                                disabled={submitting}
                                                onClick={() => handleProposeRollback(m, snap.version, m.version ?? 1)}
                                                className="px-2 py-0.5 rounded bg-purple-600 hover:bg-purple-700 text-white font-bold cursor-pointer disabled:opacity-50"
                                              >
                                                Propose Rollback
                                              </button>
                                            </div>
                                          </div>
                                          <div className="text-slate-700 dark:text-slate-300 font-sans">
                                            {snap.text}
                                          </div>
                                        </div>
                                      ))}
                                  </div>
                                ) : (
                                  !versionDataByMemory[m.id]?.error && (
                                    <div className="text-slate-500">
                                      No prior immutable snapshots recorded yet for this memory.
                                    </div>
                                  )
                                )}

                                {versionCompareByMemory[m.id] && !versionCompareByMemory[m.id].error && (
                                  <div
                                    data-testid={`version-compare-panel-${m.id}`}
                                    className="rounded-lg border border-indigo-300/60 dark:border-indigo-700 bg-indigo-50/70 dark:bg-indigo-950/30 p-2 space-y-1"
                                  >
                                    <div className="font-bold text-indigo-800 dark:text-indigo-200">
                                      Comparison: v{versionCompareByMemory[m.id].fromVersion} vs v
                                      {versionCompareByMemory[m.id].toVersion}
                                    </div>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[10px]">
                                      <div className="rounded bg-rose-50/80 dark:bg-rose-950/30 p-1.5">
                                        <span className="font-bold block">
                                          Before (v{versionCompareByMemory[m.id].fromVersion})
                                        </span>
                                        {versionCompareByMemory[m.id].before?.text || "—"}
                                      </div>
                                      <div className="rounded bg-emerald-50/80 dark:bg-emerald-950/30 p-1.5">
                                        <span className="font-bold block">
                                          Current (v{versionCompareByMemory[m.id].toVersion})
                                        </span>
                                        {versionCompareByMemory[m.id].after?.text || m.text}
                                      </div>
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}

                            {/* Provenance Disclosure ("Why does MYRAA know this?") */}
                            <div className="mt-3 pt-2 border-t border-[#38bdf8]/15 dark:border-[#202938]">
                              <button
                                type="button"
                                onClick={() => toggleProvenance(m.id)}
                                className="flex items-center gap-1.5 text-[10px] font-mono text-slate-600 dark:text-slate-400 hover:text-sky-700 transition cursor-pointer font-medium"
                                data-testid={`provenance-btn-${m.id}`}
                              >
                                <HelpCircle size={11} className="text-sky-600 dark:text-sky-500" />
                                <span className="font-medium">Why does MYRAA know this?</span>
                                {isProvOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                              </button>

                              <AnimatePresence>
                                {isProvOpen && (
                                  <motion.div
                                    initial={{ opacity: 0, height: 0 }}
                                    animate={{ opacity: 1, height: "auto" }}
                                    exit={{ opacity: 0, height: 0 }}
                                    transition={{ duration: 0.15 }}
                                    className="mt-2 p-2.5 rounded-xl neural-glass-elevated border border-[#38bdf8]/20 dark:border-[#202938] text-[10px] font-mono space-y-1.5 text-slate-700 dark:text-slate-300"
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="font-bold text-slate-900 dark:text-white flex items-center gap-1">
                                        <ShieldCheck size={12} className="text-sky-600 dark:text-sky-400" />
                                        <span>Memory Metadata ({meta.versionLabel})</span>
                                      </span>
                                      <span
                                        className="text-sky-700 dark:text-sky-400 font-bold"
                                        data-testid={`memory-confidence-${m.id}`}
                                      >
                                        {meta.confidence}
                                        {meta.numericConfidence ? ` • ${meta.numericConfidence}` : ""}
                                      </span>
                                    </div>
                                    <div>
                                      <span className="text-slate-500 dark:text-slate-400 font-medium">Category:</span>{" "}
                                      <span className="text-slate-900 dark:text-slate-200" data-testid={`memory-category-${m.id}`}>
                                        {cfg.label}
                                      </span>
                                      {meta.knowledgeTypeLabel && (
                                        <span
                                          data-testid={`memory-knowledge-type-${m.id}`}
                                          className="ml-1 text-sky-700 dark:text-sky-300 font-semibold"
                                        >
                                          ({meta.knowledgeTypeLabel})
                                        </span>
                                      )}
                                    </div>
                                    {meta.confidenceBasis && (
                                      <div
                                        className="text-[9px] text-slate-500 dark:text-slate-400"
                                        data-testid={`memory-confidence-basis-${m.id}`}
                                      >
                                        Basis: {meta.confidenceBasis}
                                      </div>
                                    )}
                                    <div>
                                      <span className="text-slate-500 dark:text-slate-400 font-medium">Source:</span>{" "}
                                      <span className="text-slate-900 dark:text-slate-200" data-testid={`memory-source-${m.id}`}>
                                        {meta.source}
                                      </span>
                                      {meta.sourceProvenance && (
                                        <div
                                          className="text-[9px] text-slate-500 dark:text-slate-400 mt-0.5"
                                          data-testid={`memory-provenance-${m.id}`}
                                        >
                                          Provenance: {meta.sourceProvenance.sourceType}
                                          {meta.sourceProvenance.reference ? ` (${meta.sourceProvenance.reference})` : ""}
                                          {meta.sourceProvenance.evidence ? ` — ${meta.sourceProvenance.evidence}` : ""}
                                        </div>
                                      )}
                                    </div>
                                    {meta.verificationLabel && (
                                      <div
                                        className="text-[9px] font-semibold text-sky-700 dark:text-sky-400"
                                        data-testid={`memory-verification-status-${m.id}`}
                                      >
                                        Verification: {meta.verificationLabel}
                                      </div>
                                    )}
                                    <div>
                                      <span className="text-slate-500 dark:text-slate-400 font-medium">Importance:</span>{" "}
                                      <span className="text-slate-900 dark:text-slate-200" data-testid={`memory-importance-${m.id}`}>
                                        {meta.importance}
                                      </span>
                                    </div>
                                    {meta.scopeLabel && (
                                      <div
                                        className="text-[9px] text-slate-500 dark:text-slate-400 font-medium"
                                        data-testid={`memory-scope-${m.id}`}
                                      >
                                        Scope: {meta.scopeLabel}
                                      </div>
                                    )}
                                    {meta.relationships && (
                                      <div
                                        className="text-[9px] text-slate-600 dark:text-slate-400"
                                        data-testid={`memory-relationships-${m.id}`}
                                      >
                                        Relationships:{" "}
                                        {meta.relationships.supersedes?.length
                                          ? `Supersedes: ${meta.relationships.supersedes.join(", ")}; `
                                          : ""}
                                        {meta.relationships.relatedMemoryIds?.length
                                          ? `Related: ${meta.relationships.relatedMemoryIds.join(", ")}`
                                          : ""}
                                        {meta.relationships.contradicts?.length
                                          ? `; Contradicts: ${meta.relationships.contradicts.join(", ")}`
                                          : ""}
                                      </div>
                                    )}
                                    {meta.entityRefs.length > 0 && (
                                      <div
                                        className="flex flex-wrap gap-1 mt-1 text-[9px]"
                                        data-testid={`memory-entity-refs-${m.id}`}
                                      >
                                        {meta.entityRefs.map((e, idx) => (
                                          <span
                                            key={idx}
                                            className="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-300/30"
                                          >
                                            {e.entityType}: {e.name}
                                          </span>
                                        ))}
                                      </div>
                                    )}
                                    <div
                                      className="text-[9px] text-slate-500 dark:text-slate-400 font-medium"
                                      data-testid={`memory-freshness-${m.id}`}
                                    >
                                      Freshness: {meta.freshnessLabel}
                                      {meta.freshnessStatusLabel ? ` · ${meta.freshnessStatusLabel}` : ""}
                                      {meta.freshnessAction && meta.freshnessAction !== "none"
                                        ? ` (${meta.freshnessAction})`
                                        : ""}
                                    </div>
                                    {meta.keyLabel && (
                                      <div>
                                        <span className="text-slate-500 dark:text-slate-400 font-medium">Key:</span>{" "}
                                        <span className="text-slate-900 dark:text-slate-200">{meta.keyLabel}</span>
                                      </div>
                                    )}
                                    <div className="pt-1.5 border-t border-[#38bdf8]/15 dark:border-[#202938] flex flex-wrap items-center justify-between gap-2 text-[9px]">
                                      <span className="text-slate-500 dark:text-slate-400 font-medium" data-testid={`memory-expiry-${m.id}`}>
                                        Expires: {meta.expiryLabel}
                                      </span>
                                      <span
                                        className={`flex items-center gap-1 font-semibold ${
                                          meta.statusLabel === "Needs Review"
                                            ? "text-amber-700 dark:text-amber-400"
                                            : meta.statusLabel === "Archived"
                                              ? "text-slate-500 dark:text-slate-400"
                                              : "text-emerald-700 dark:text-emerald-400"
                                        }`}
                                        data-testid={`memory-status-${m.id}`}
                                      >
                                        <Check size={10} />
                                        <span>
                                          Status: {meta.statusLabel}
                                          {meta.isVerifiedStatus ? " • User Grounded" : ""}
                                        </span>
                                      </span>
                                    </div>
                                  </motion.div>
                                )}
                              </AnimatePresence>
                            </div>
                          </>
                        )}
                      </motion.div>
                    );
                  })
                )}
              </AnimatePresence>
            </div>
            </>
            )}

            {/* 6. STATUS FOOTER */}
            <div className="px-5 py-3 border-t border-[#38bdf8]/20 dark:border-[#202938] bg-white/40 dark:bg-[#0B0F17]/40 backdrop-blur-md flex items-center justify-between text-[10px] font-mono text-slate-600 dark:text-slate-400 tracking-wider">
              <span className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                <span className="font-semibold text-slate-800 dark:text-slate-300">
                  EPISODIC &amp; SEMANTIC GRAPH SYNCD
                </span>
              </span>
              <span className="text-slate-500 dark:text-slate-400 font-medium">AES-256-GCM ENCRYPTED MEMORY STORE</span>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
