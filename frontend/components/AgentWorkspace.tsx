import React, { useState, useEffect, useCallback, useMemo } from "react";
import {
  Bot,
  X,
  ShieldCheck,
  ShieldAlert,
  Code2,
  Terminal,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  FileCode,
  Layers,
  GitBranch,
  History,
  RotateCcw,
  BookOpen,
  Database,
  Play,
  RefreshCw,
  Check,
  Ban,
  Lock,
  Sparkles,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import type { ProjectContext, ArchitectureMap } from "../lib/projectTypes";
import { getAccessToken, getDeviceToken } from "../lib/secureTokenStore";

export interface AgentWorkspaceProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenControlPlane?: () => void;
  themeColor?: string;
  getAuthHeaders?: () => Record<string, string>;
}

type WorkspaceTab = "workspace" | "diff" | "verify" | "rollback";
type AgentId = "PLANNER" | "RESEARCHER" | "CODER" | "CRITIC" | "VERIFIER" | "EXECUTOR";
type RunnerKind = "tsc" | "vitest" | "jest" | "pytest" | "eslint" | "ruff" | "build";

interface SanitizedChangeSet {
  changeSetId: string;
  taskId: string;
  patch: string;
  patchHash?: string;
  workspaceRoot?: string;
  approvedFiles: string[];
  approvedOperations: string[];
  approvedRisk: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  executionStatus: "PENDING" | "APPROVED" | "EXECUTED" | "FAILED" | "REVERTED" | "INVALIDATED";
  modifiedFiles?: string[];
  createdFiles?: string[];
  deletedFiles?: string[];
  hasApprovalToken?: boolean;
  hasRollbackToken?: boolean;
  snapshotFileCount?: number;
  backupFileCount?: number;
  snapshotSummaries?: Array<{
    filePath: string;
    operation: string;
    existsBefore: boolean;
    preHash: string | null;
    postHash: string | null;
    capturedAt?: number;
  }>;
  dryRunPreview?: PatchPreviewResult;
  rollbackReport?: {
    revertedAt: number;
    reason: string;
    verifiedFiles: Array<{
      filePath: string;
      operation: string;
      restored: boolean;
      expectedPreHash: string | null;
      verifiedHash: string | null;
    }>;
  };
}

interface FileDiffPreview {
  filePath: string;
  operation: "modify" | "create" | "delete";
  beforeContent: string | null;
  afterContent: string | null;
  hunksApplied?: number;
  linesAdded?: number;
  linesRemoved?: number;
  conflicts?: string[];
}

interface PatchPreviewResult {
  valid: boolean;
  targetFiles: string[];
  files: FileDiffPreview[];
  errors: string[];
}

interface EngineeringDiagnostic {
  filePath?: string;
  line?: number;
  column?: number;
  code?: string;
  severity: "info" | "warning" | "error";
  category: string;
  message: string;
  stackTrace?: string;
}

interface RunnerResult {
  runner: RunnerKind;
  status: "PASSED" | "FAILED" | "UNVERIFIED" | "TIMEOUT" | "CANCELLED" | "BLOCKED";
  executed: boolean;
  verified: boolean;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  counts?: {
    total?: number;
    passed?: number;
    failed?: number;
    skipped?: number;
  };
  diagnostics: EngineeringDiagnostic[];
  failureCategory?: string;
  summary: string;
}

interface CodingEngineerResultView {
  taskId: string;
  status: "INVESTIGATED" | "AWAITING_USER_APPROVAL" | "COMPLETED" | "BLOCKED" | "FAILED" | "CANCELLED";
  rootCauseAnalysis?: {
    problem: string;
    likelyRootCause: string;
    confidence: "HIGH" | "MEDIUM" | "LOW";
    confidenceScore: number;
    affectedFiles: string[];
    potentialRisk: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    evidence?: Array<{ source: string; interpretation: string; classification: string }>;
  };
  executionPlan?: {
    planId: string;
    problem: string;
    rootCause: string;
    files: string[];
    changesSummary: string;
    risk: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    tests: string[];
    approvalPrompt: string;
    changeSetId: string;
  };
  changeSet?: SanitizedChangeSet | null;
  verificationReport?: {
    verified: boolean;
    status?: string;
    changeActuallyApplied: boolean;
    testsPassed: boolean;
    buildCheckPassed: boolean;
    evidence: string[];
    exitCode: number;
    testResults: string[];
    checkResults?: RunnerResult[];
  };
  finalReport?: {
    problem: string;
    rootCause: string;
    filesChanged: string[];
    patchSummary: string;
    testsRun: string[];
    testResults: string[];
    buildStatus: string;
    verificationEvidence: string[];
    remainingRisks: string[];
  };
  runnerResults?: RunnerResult[];
  retryState?: {
    attempt: number;
    maxRetries: number;
    exhausted: boolean;
    repeatedFailureHalted: boolean;
    failureSignature?: string;
  };
  codingContext?: {
    projectId: string;
    ownerId: string;
    kgNodeCount: number;
    kgEdgeCount: number;
    kgSummary: string;
    memoryCount: number;
    decisionCount: number;
    observedFacts: string[];
    inferredConclusions: string[];
    externalResearch: Array<{
      url: string;
      title: string;
      domain: string;
      sourceTrust: string;
      versionMatch: string;
      fencedContent: string;
      rejected: boolean;
      rejectionReason?: string;
    }>;
    citations: Array<{
      citationId: string;
      title: string;
      url: string;
      versionMatch: string;
    }>;
    warnings: string[];
  };
  kgSyncResult?: {
    issueNodeId?: string;
    synced: boolean;
    relationTypes: string[];
    reason?: string;
  };
  memoryProposal?: {
    proposalId: string;
    status: string;
    requiresHumanApproval: boolean;
  };
  blockReason?: string;
  finalAnswer: string;
}

interface SecurityAlert {
  code: number;
  title: string;
  message: string;
}

interface GroundedDocsReportView {
  dependencies: Array<{
    name: string;
    rawVersion: string;
    normalizedVersion: string;
    majorVersion?: number;
    ecosystem: string;
    manifestPath: string;
  }>;
  citations: Array<{
    citationId: string;
    title: string;
    url: string;
    domain: string;
    sourceTrust: string;
    library?: string;
    documentedVersion?: string;
    installedVersion?: string;
    versionMatch: "EXACT_OR_COMPATIBLE" | "VERSION_MISMATCH" | "UNVERIFIED_VERSION";
    excerpt: string;
  }>;
  deprecationFindings: Array<{
    api: string;
    library: string;
    reason: string;
    replacement?: string;
    citationUrl?: string;
  }>;
  rejectedSources: Array<{
    url: string;
    title?: string;
    reason: string;
    category: string;
  }>;
  observedFacts: string[];
  inferredConclusions: string[];
  externalResearch: Array<{
    url: string;
    title: string;
    versionMatch: string;
    rejected: boolean;
    rejectionReason?: string;
    fencedContent: string;
  }>;
  warnings: string[];
}

interface CodingKnowledgeData {
  projectId: string;
  ownerId: string;
  knowledgeGraph: {
    nodes: Array<{ id: string; type: string; canonicalName: string; status: string }>;
    edges: Array<{ id: string; relationType: string; sourceNodeId: string; targetNodeId: string }>;
    summary: string;
  };
  codingMemory: {
    memories: Array<{ id: string; category: string; text: string; key?: string; verificationStatus?: string }>;
    decisions: Array<{ id: string; description: string; type: string; confirmed: boolean; timestamp: string }>;
    pendingProposals: Array<{
      id: string;
      action: string;
      status?: string;
      reason: string;
      proposedMemory?: { summary?: string; text?: string; projectId?: string; knowledgeType?: string };
      dedupHint?: { match: string; reason?: string; requiresHumanReview: boolean };
    }>;
  };
}

const AVAILABLE_RUNNERS: RunnerKind[] = ["tsc", "vitest", "jest", "pytest", "eslint", "ruff", "build"];

const PIPELINE_STEPS: Array<{ id: AgentId; label: string; authority: string }> = [
  { id: "PLANNER", label: "PLANNER", authority: "PROPOSE_ONLY" },
  { id: "RESEARCHER", label: "RESEARCHER", authority: "PROPOSE_ONLY" },
  { id: "CODER", label: "CODER", authority: "PROPOSE_ONLY" },
  { id: "CRITIC", label: "CRITIC", authority: "GATEKEEPING" },
  { id: "VERIFIER", label: "VERIFIER", authority: "GATEKEEPING" },
  { id: "EXECUTOR", label: "EXECUTOR", authority: "GATED_EXECUTION" },
];

function badgeForStatus(status?: string): string {
  switch (String(status || "").toUpperCase()) {
    case "PASSED":
    case "COMPLETED":
    case "VERIFIED":
    case "EXACT_OR_COMPATIBLE":
    case "EXECUTED":
      return "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
    case "FAILED":
    case "BLOCKED":
    case "INVALIDATED":
    case "VERSION_MISMATCH":
      return "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300";
    case "AWAITING_USER_APPROVAL":
    case "PENDING":
    case "TIMEOUT":
      return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300";
    case "REVERTED":
    case "CANCELLED":
    case "UNVERIFIED":
    case "UNVERIFIED_VERSION":
    default:
      return "border-slate-400/40 bg-slate-500/10 text-slate-700 dark:text-slate-300";
  }
}

export function AgentWorkspace({
  isOpen,
  onClose,
  onOpenControlPlane,
  getAuthHeaders,
}: AgentWorkspaceProps) {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("workspace");

  // Projects & Repository Context
  const [projects, setProjects] = useState<ProjectContext[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [architecture, setArchitecture] = useState<ArchitectureMap | null>(null);
  const [depStats, setDepStats] = useState<{ totalEdges?: number; circularCount?: number; cycles?: string[][] } | null>(null);

  // Coding Request & Execution State
  const [goal, setGoal] = useState<string>("");
  const [targetFile, setTargetFile] = useState<string>("");
  const [patchText, setPatchText] = useState<string>("");
  const [proposedContent, setProposedContent] = useState<string>("");
  const [selectedChecks, setSelectedChecks] = useState<RunnerKind[]>(["tsc"]);
  const [proposeSolutionMemory, setProposeSolutionMemory] = useState<boolean>(true);
  const [executionLogs, setExecutionLogs] = useState<string[]>([]);

  // Active Result, Diff Preview & Approvals
  const [codingResult, setCodingResult] = useState<CodingEngineerResultView | null>(null);
  const [diffPreview, setDiffPreview] = useState<PatchPreviewResult | null>(null);
  const [activeChangeSet, setActiveChangeSet] = useState<SanitizedChangeSet | null>(null);
  const [changeSetHistory, setChangeSetHistory] = useState<SanitizedChangeSet[]>([]);

  // Approval / Rejection / Rollback Confirmation Modals
  const [showApprovalConfirmModal, setShowApprovalConfirmModal] = useState<boolean>(false);
  const [rejectReason, setRejectReason] = useState<string>("Needs scope revision");
  const [rollbackTargetId, setRollbackTargetId] = useState<string | null>(null);
  const [rollbackReason, setRollbackReason] = useState<string>("Revert applied patch via verified snapshot");

  // Verification & Bounded Self-Correction State
  const [verifyTargetFiles, setVerifyTargetFiles] = useState<string>("");
  const [runnerResults, setRunnerResults] = useState<RunnerResult[]>([]);
  const [overallVerifyStatus, setOverallVerifyStatus] = useState<string>("UNVERIFIED");
  const [retryState, setRetryState] = useState<CodingEngineerResultView["retryState"] | null>(null);

  // Documentation Grounding & Project Memory State
  const [docTitle, setDocTitle] = useState<string>("");
  const [docUrl, setDocUrl] = useState<string>("");
  const [docLibrary, setDocLibrary] = useState<string>("");
  const [docVersion, setDocVersion] = useState<string>("");
  const [docContent, setDocContent] = useState<string>("");
  const [docsReport, setDocsReport] = useState<GroundedDocsReportView | null>(null);
  const [knowledgeData, setKnowledgeData] = useState<CodingKnowledgeData | null>(null);
  const [memoryKind, setMemoryKind] = useState<"convention" | "architecture_decision" | "resolved_bug" | "verified_solution">("convention");
  const [memoryTitle, setMemoryTitle] = useState<string>("");
  const [memoryContent, setMemoryContent] = useState<string>("");

  // Loading & Security Alert Banners
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [securityAlert, setSecurityAlert] = useState<SecurityAlert | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const appendLog = useCallback((line: string) => {
    const stamp = new Date().toLocaleTimeString();
    setExecutionLogs((prev) => [`[${stamp}] ${line}`, ...prev].slice(0, 60));
  }, []);

  const authFetch = useCallback(
    async (url: string, init: RequestInit = {}): Promise<Response> => {
      const provided = getAuthHeaders ? getAuthHeaders() : {};
      const fallbackToken = getAccessToken() || getDeviceToken();
      const headers: Record<string, string> = {
        ...provided,
        ...(init.headers as Record<string, string> | undefined),
      };
      if (!headers["Authorization"] && fallbackToken) {
        headers["Authorization"] = `Bearer ${fallbackToken}`;
      }
      if (init.body && !headers["Content-Type"]) {
        headers["Content-Type"] = "application/json";
      }

      const res = await fetch(url, {
        ...init,
        credentials: "same-origin",
        headers,
      });

      if (res.status === 401 || res.status === 403 || res.status === 423 || res.status === 503) {
        let detail = "";
        try {
          const clone = res.clone();
          const data = (await clone.json()) as any;
          detail = data?.error || data?.message || "";
        } catch {
          detail = res.statusText;
        }
        const title =
          res.status === 401
            ? "Authentication Required (401)"
            : res.status === 423
              ? "Security Lockdown Active (423)"
              : res.status === 503
                ? "Emergency Stop Halted Execution (503)"
                : "Access or Policy Blocked (403)";
        setSecurityAlert({
          code: res.status,
          title,
          message: detail || `Request to ${url} failed with HTTP ${res.status}.`,
        });
      }
      return res;
    },
    [getAuthHeaders],
  );

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) || projects[0] || null,
    [projects, selectedProjectId],
  );

  const loadKnowledgeAndHistory = useCallback(
    async (projectId: string) => {
      if (!projectId) return;
      try {
        const [knowRes, histRes] = await Promise.all([
          authFetch(`/api/coding/knowledge?projectId=${encodeURIComponent(projectId)}`),
          authFetch("/api/coding/changesets"),
        ]);
        if (knowRes.ok) {
          const kJson = (await knowRes.json()) as CodingKnowledgeData & { ok: boolean };
          setKnowledgeData({
            projectId: kJson.projectId,
            ownerId: kJson.ownerId,
            knowledgeGraph: kJson.knowledgeGraph,
            codingMemory: kJson.codingMemory,
          });
        }
        if (histRes.ok) {
          const hJson = (await histRes.json()) as { ok: boolean; changeSets?: SanitizedChangeSet[] };
          const list = hJson.changeSets || [];
          setChangeSetHistory(list);
          if (list.length > 0 && !activeChangeSet) {
            setActiveChangeSet(list[0]);
          }
        }
      } catch {
        /* ignore transient poll error */
      }
    },
    [authFetch, activeChangeSet],
  );

  const refreshWorkspaceContext = useCallback(async () => {
    setSecurityAlert(null);
    try {
      const projRes = await authFetch("/api/projects");
      let activeId = selectedProjectId;
      let loadedProjects: ProjectContext[] = [];
      if (projRes.ok) {
        const storeData = (await projRes.json()) as { activeProjectId?: string; projects?: ProjectContext[] };
        loadedProjects = storeData.projects || [];
        setProjects(loadedProjects);
        if (!activeId) {
          activeId = storeData.activeProjectId || loadedProjects[0]?.id || "";
          setSelectedProjectId(activeId);
        }
      }

      const [archRes, depRes, latestCsRes, histRes] = await Promise.all([
        authFetch("/api/projects/architecture"),
        authFetch("/api/projects/dependencies"),
        authFetch("/api/coding/changeset"),
        authFetch("/api/coding/changesets"),
      ]);

      if (archRes.ok) {
        setArchitecture((await archRes.json()) as ArchitectureMap);
      }
      if (depRes.ok) {
        const dJson = (await depRes.json()) as any;
        const cycles = Array.isArray(dJson?.circularDependencies) ? dJson.circularDependencies : [];
        const edges = Array.isArray(dJson?.edges) ? dJson.edges.length : 0;
        setDepStats({
          totalEdges: edges,
          circularCount: cycles.length,
          cycles,
        });
      }
      if (latestCsRes.ok) {
        const csJson = (await latestCsRes.json()) as { ok: boolean; changeSet?: SanitizedChangeSet | null };
        if (csJson.changeSet) {
          setActiveChangeSet(csJson.changeSet);
          if (csJson.changeSet.dryRunPreview) {
            setDiffPreview(csJson.changeSet.dryRunPreview);
          }
        }
      }
      if (histRes.ok) {
        const hJson = (await histRes.json()) as { changeSets?: SanitizedChangeSet[] };
        setChangeSetHistory(hJson.changeSets || []);
      }

      const effectiveProjectId = activeId || loadedProjects[0]?.id || "";
      if (effectiveProjectId) {
        await loadKnowledgeAndHistory(effectiveProjectId);
      }
      appendLog("Workspace context synchronized with backend.");
    } catch (err: any) {
      appendLog(`Workspace sync error: ${err?.message || "unknown error"}`);
    }
  }, [authFetch, selectedProjectId, loadKnowledgeAndHistory, appendLog]);

  useEffect(() => {
    if (isOpen) {
      void refreshWorkspaceContext();
    }
  }, [isOpen]);

  const handleProjectChange = async (newProjectId: string) => {
    setSelectedProjectId(newProjectId);
    const chosen = projects.find((p) => p.id === newProjectId);
    if (!chosen) return;
    setIsBusy(true);
    try {
      await authFetch("/api/projects/active", {
        method: "POST",
        body: JSON.stringify({ id: chosen.id }),
      });
      await authFetch("/api/projects/analyze", {
        method: "POST",
        body: JSON.stringify({ path: chosen.rootPath }),
      });
      await refreshWorkspaceContext();
      appendLog(`Switched project workspace to '${chosen.name}' (${chosen.rootPath}).`);
    } finally {
      setIsBusy(false);
    }
  };

  const toggleCheck = (runner: RunnerKind) => {
    setSelectedChecks((prev) =>
      prev.includes(runner) ? prev.filter((r) => r !== runner) : [...prev, runner],
    );
  };

  const handleAnalyzeAndPlan = async () => {
    if (!goal.trim()) return;
    setIsBusy(true);
    setSecurityAlert(null);
    setStatusMessage(null);
    setCodingResult(null);
    setDiffPreview(null);
    try {
      const externalDocs =
        docUrl.trim() && docTitle.trim()
          ? [
              {
                title: docTitle.trim(),
                url: docUrl.trim(),
                content: docContent.trim() || `${docTitle.trim()} reference documentation`,
                ...(docLibrary.trim() ? { library: docLibrary.trim() } : {}),
                ...(docVersion.trim() ? { targetVersion: docVersion.trim() } : {}),
              },
            ]
          : undefined;

      const res = await authFetch("/api/coding/process", {
        method: "POST",
        body: JSON.stringify({
          goal: goal.trim(),
          project: selectedProject?.name,
          projectId: selectedProject?.id,
          workspaceRoot: selectedProject?.rootPath,
          ...(targetFile.trim() ? { file: targetFile.trim() } : {}),
          ...(patchText.trim() ? { patch: patchText } : {}),
          ...(proposedContent ? { proposedContent } : {}),
          ...(selectedChecks.length > 0 ? { verificationChecks: selectedChecks } : {}),
          ...(externalDocs ? { externalDocs } : {}),
          proposeSolutionMemory,
        }),
      });

      const data = (await res.json()) as { ok: boolean; error?: string; result?: CodingEngineerResultView };
      if (data.result) {
        setCodingResult(data.result);
        if (data.result.changeSet) {
          setActiveChangeSet(data.result.changeSet);
          if (data.result.changeSet.dryRunPreview) {
            setDiffPreview(data.result.changeSet.dryRunPreview);
          }
        }
        if (data.result.runnerResults) {
          setRunnerResults(data.result.runnerResults);
        }
        if (data.result.retryState) {
          setRetryState(data.result.retryState);
        }
        appendLog(`Coding process [${data.result.status}]: ${data.result.rootCauseAnalysis?.problem || goal}`);
      } else if (data.error) {
        setStatusMessage(data.error);
        appendLog(`Blocked/Error: ${data.error}`);
      }

      if (data.result?.changeSet?.dryRunPreview === undefined && (patchText.trim() || data.result?.changeSet?.patch)) {
        const previewRes = await authFetch("/api/coding/preview", {
          method: "POST",
          body: JSON.stringify({
            patch: patchText.trim() || data.result?.changeSet?.patch,
            workspaceRoot: selectedProject?.rootPath,
          }),
        });
        if (previewRes.ok) {
          const pData = (await previewRes.json()) as { preview?: PatchPreviewResult };
          if (pData.preview) setDiffPreview(pData.preview);
        }
      }

      if (selectedProject?.id) {
        await loadKnowledgeAndHistory(selectedProject.id);
      }
    } catch (err: any) {
      setStatusMessage(err?.message || "Failed to analyze coding request");
    } finally {
      setIsBusy(false);
    }
  };

  const handlePreviewDiff = async () => {
    const rawPatch = patchText.trim() || activeChangeSet?.patch || "";
    if (!rawPatch) {
      setStatusMessage("Enter a unified diff patch or run Analyze & Plan first.");
      return;
    }
    setIsBusy(true);
    setStatusMessage(null);
    try {
      const res = await authFetch("/api/coding/preview", {
        method: "POST",
        body: JSON.stringify({
          patch: rawPatch,
          workspaceRoot: selectedProject?.rootPath,
        }),
      });
      const data = (await res.json()) as { ok: boolean; preview?: PatchPreviewResult; error?: string };
      if (data.preview) {
        setDiffPreview(data.preview);
        setActiveTab("diff");
        appendLog(`Dry-run diff preview (${data.preview.valid ? "VALID" : "CONFLICT/INVALID"}) for ${data.preview.targetFiles.length} file(s).`);
      } else if (data.error) {
        setStatusMessage(data.error);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleConfirmCryptographicApply = async () => {
    if (!activeChangeSet) return;
    setIsBusy(true);
    setSecurityAlert(null);
    setStatusMessage(null);
    try {
      // Step 1: Out-of-band single-use cryptographic approval token issuance (explicit humanConfirmed=true)
      const issueRes = await authFetch("/api/coding/approval/issue", {
        method: "POST",
        body: JSON.stringify({
          changeSetId: activeChangeSet.changeSetId,
          humanConfirmed: true,
        }),
      });
      const issueData = (await issueRes.json()) as { ok?: boolean; approvalToken?: string; error?: string };
      if (!issueRes.ok || !issueData.approvalToken) {
        setStatusMessage(issueData.error || "Approval confirmation failed.");
        appendLog(`Approval issuance denied: ${issueData.error || issueRes.status}`);
        setShowApprovalConfirmModal(false);
        return;
      }

      // Step 2: Immediately redeem single-use token in memory via /api/coding/apply (never stored or logged)
      const applyRes = await authFetch("/api/coding/apply", {
        method: "POST",
        body: JSON.stringify({
          changeSetId: activeChangeSet.changeSetId,
          approvalToken: issueData.approvalToken,
          projectId: selectedProject?.id,
          workspaceRoot: selectedProject?.rootPath,
          applyToDisk: Boolean(selectedProject?.rootPath),
          verificationChecks: selectedChecks,
          testFiles: verifyTargetFiles
            ? verifyTargetFiles.split(",").map((s) => s.trim()).filter(Boolean)
            : undefined,
          proposeSolutionMemory,
        }),
      });

      const applyData = (await applyRes.json()) as {
        ok: boolean;
        error?: string;
        result?: CodingEngineerResultView;
      };
      setShowApprovalConfirmModal(false);

      if (applyData.result) {
        setCodingResult(applyData.result);
        if (applyData.result.changeSet) {
          setActiveChangeSet(applyData.result.changeSet);
        }
        if (applyData.result.runnerResults) {
          setRunnerResults(applyData.result.runnerResults);
        }
        if (applyData.result.verificationReport) {
          setOverallVerifyStatus(
            applyData.result.verificationReport.status ||
              (applyData.result.verificationReport.verified ? "PASSED" : "UNVERIFIED"),
          );
        }
        if (applyData.result.retryState) {
          setRetryState(applyData.result.retryState);
        }
        appendLog(`Applied ChangeSet '${activeChangeSet.changeSetId}' -> ${applyData.result.status}.`);
      } else if (applyData.error) {
        setStatusMessage(applyData.error);
      }

      if (selectedProject?.id) {
        await loadKnowledgeAndHistory(selectedProject.id);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleRejectChangeSet = async () => {
    if (!activeChangeSet) return;
    setIsBusy(true);
    setStatusMessage(null);
    try {
      const res = await authFetch("/api/coding/reject", {
        method: "POST",
        body: JSON.stringify({
          changeSetId: activeChangeSet.changeSetId,
          reason: rejectReason.trim() || "Rejected in Coding Workspace",
        }),
      });
      const data = (await res.json()) as { ok: boolean; changeSet?: SanitizedChangeSet; error?: string };
      if (res.ok && data.changeSet) {
        setActiveChangeSet(data.changeSet);
        appendLog(`Rejected ChangeSet '${data.changeSet.changeSetId}' (token burned).`);
      } else if (data.error) {
        setStatusMessage(data.error);
      }
      if (selectedProject?.id) {
        await loadKnowledgeAndHistory(selectedProject.id);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleRunVerification = async () => {
    if (selectedChecks.length === 0) {
      setStatusMessage("Select at least one runner check (tsc, vitest, eslint, etc.).");
      return;
    }
    setIsBusy(true);
    setSecurityAlert(null);
    setStatusMessage(null);
    try {
      const res = await authFetch("/api/coding/verify", {
        method: "POST",
        body: JSON.stringify({
          checks: selectedChecks,
          workspaceRoot: selectedProject?.rootPath,
          targetFiles: verifyTargetFiles
            ? verifyTargetFiles.split(",").map((s) => s.trim()).filter(Boolean)
            : undefined,
        }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        status?: string;
        error?: string;
        runnerResults?: RunnerResult[];
      };
      if (data.runnerResults) {
        setRunnerResults(data.runnerResults);
      }
      if (data.status) {
        setOverallVerifyStatus(data.status);
      } else {
        setOverallVerifyStatus(data.ok ? "PASSED" : "FAILED");
      }
      if (data.error && !res.ok) {
        setStatusMessage(data.error);
      }
      appendLog(`Verification run [${selectedChecks.join(", ")}] finished -> ${data.status || (data.ok ? "PASSED" : "FAILED")}.`);
    } finally {
      setIsBusy(false);
    }
  };

  const handleSelfCorrectDiagnose = async () => {
    setIsBusy(true);
    setStatusMessage(null);
    try {
      const res = await authFetch("/api/coding/self-correct", {
        method: "POST",
        body: JSON.stringify({
          action: "diagnose",
          goal: goal.trim() || "Diagnose failing checks and propose fix",
          workspaceRoot: selectedProject?.rootPath,
          file: targetFile.trim() || undefined,
          checks: selectedChecks.length > 0 ? selectedChecks : ["tsc"],
          testFiles: verifyTargetFiles
            ? verifyTargetFiles.split(",").map((s) => s.trim()).filter(Boolean)
            : undefined,
          retryAttempt: (retryState?.attempt ?? 0) + 1,
          previousFailureSignature: retryState?.failureSignature,
          proposedPatch: patchText.trim() || undefined,
          proposedContent: proposedContent || undefined,
        }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string; result?: CodingEngineerResultView };
      if (data.result) {
        setCodingResult(data.result);
        if (data.result.changeSet) setActiveChangeSet(data.result.changeSet);
        if (data.result.runnerResults) setRunnerResults(data.result.runnerResults);
        if (data.result.retryState) setRetryState(data.result.retryState);
        appendLog(`Self-correction diagnosis (${data.result.status}): retry attempt=${data.result.retryState?.attempt ?? 0}.`);
      } else if (data.error) {
        setStatusMessage(data.error);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleConfirmRollback = async () => {
    if (!rollbackTargetId) return;
    setIsBusy(true);
    setSecurityAlert(null);
    setStatusMessage(null);
    try {
      const reqRes = await authFetch("/api/coding/rollback/request", {
        method: "POST",
        body: JSON.stringify({ changeSetId: rollbackTargetId }),
      });
      const reqData = (await reqRes.json()) as { ok?: boolean; rollbackToken?: string; error?: string };
      if (!reqRes.ok || !reqData.rollbackToken) {
        setStatusMessage(reqData.error || "Rollback token request failed.");
        setRollbackTargetId(null);
        return;
      }

      const rbRes = await authFetch("/api/coding/rollback", {
        method: "POST",
        body: JSON.stringify({
          changeSetId: rollbackTargetId,
          rollbackToken: reqData.rollbackToken,
          workspaceRoot: selectedProject?.rootPath,
          reason: rollbackReason.trim() || "Operator initiated verified snapshot rollback",
        }),
      });
      const rbData = (await rbRes.json()) as { ok?: boolean; error?: string; status?: string };
      setRollbackTargetId(null);
      if (rbRes.ok) {
        appendLog(`Rollback verified and completed for ChangeSet '${rollbackTargetId}'.`);
        setStatusMessage(`Snapshot rollback completed (${rbData.status || "REVERTED"}).`);
      } else if (rbData.error) {
        setStatusMessage(rbData.error);
      }
      if (selectedProject?.id) {
        await loadKnowledgeAndHistory(selectedProject.id);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleGroundDocs = async () => {
    setIsBusy(true);
    setStatusMessage(null);
    try {
      const externalDocs =
        docUrl.trim() && docTitle.trim()
          ? [
              {
                title: docTitle.trim(),
                url: docUrl.trim(),
                content: docContent.trim() || `${docTitle.trim()} reference documentation`,
                ...(docLibrary.trim() ? { library: docLibrary.trim() } : {}),
                ...(docVersion.trim() ? { targetVersion: docVersion.trim() } : {}),
              },
            ]
          : undefined;
      const res = await authFetch("/api/coding/docs/ground", {
        method: "POST",
        body: JSON.stringify({
          workspaceRoot: selectedProject?.rootPath,
          query: goal.trim() || docLibrary.trim() || "project dependency compatibility",
          ...(docLibrary.trim() ? { libraries: [docLibrary.trim()] } : {}),
          ...(externalDocs ? { externalDocs } : {}),
          codeToInspect: proposedContent || patchText || undefined,
        }),
      });
      const data = (await res.json()) as { ok: boolean; report?: GroundedDocsReportView; error?: string };
      if (data.report) {
        setDocsReport(data.report);
        appendLog(`Grounded docs checked: ${data.report.citations.length} citation(s), ${data.report.rejectedSources.length} rejected.`);
      } else if (data.error) {
        setStatusMessage(data.error);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleProposeMemory = async () => {
    if (!selectedProject?.id || !memoryTitle.trim() || !memoryContent.trim()) {
      setStatusMessage("Select a project and enter both memory title and content.");
      return;
    }
    setIsBusy(true);
    setStatusMessage(null);
    try {
      const res = await authFetch("/api/coding/memory/propose", {
        method: "POST",
        body: JSON.stringify({
          kind: memoryKind,
          projectId: selectedProject.id,
          title: memoryTitle.trim(),
          content: memoryContent.trim(),
          affectedFiles: activeChangeSet?.approvedFiles,
          verificationReport: codingResult?.verificationReport,
        }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string; proposal?: { proposalId: string; status: string } };
      if (res.ok && data.proposal) {
        setMemoryTitle("");
        setMemoryContent("");
        appendLog(`Queued human-gated coding memory proposal '${data.proposal.proposalId}' (${data.proposal.status}).`);
        await loadKnowledgeAndHistory(selectedProject.id);
      } else if (data.error) {
        setStatusMessage(data.error);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleMemoryProposalDecision = async (proposalId: string, approve: boolean) => {
    setIsBusy(true);
    setStatusMessage(null);
    try {
      if (!approve) {
        const res = await authFetch(`/api/companion/memory/requests/${encodeURIComponent(proposalId)}/reject`, {
          method: "POST",
          body: JSON.stringify({ reason: "Rejected from Coding Workspace" }),
        });
        if (res.ok) {
          appendLog(`Rejected memory proposal '${proposalId}'.`);
        }
      } else {
        const tokRes = await authFetch(
          `/api/companion/memory/requests/${encodeURIComponent(proposalId)}/confirmation-token`,
          { method: "POST" },
        );
        const tokData = (await tokRes.json()) as { token?: string; error?: string };
        if (!tokRes.ok || !tokData.token) {
          setStatusMessage(tokData.error || "Failed to issue memory approval token.");
          return;
        }
        const appRes = await authFetch(
          `/api/companion/memory/requests/${encodeURIComponent(proposalId)}/approve`,
          {
            method: "POST",
            body: JSON.stringify({ token: tokData.token }),
          },
        );
        if (appRes.ok) {
          appendLog(`Approved & persisted memory proposal '${proposalId}'.`);
        } else {
          const errJson = (await appRes.json().catch(() => ({}))) as any;
          setStatusMessage(errJson.error || "Memory approval failed.");
        }
      }
      if (selectedProject?.id) {
        await loadKnowledgeAndHistory(selectedProject.id);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const activeStageAgent: AgentId = useMemo(() => {
    if (!codingResult) return "PLANNER";
    if (codingResult.status === "AWAITING_USER_APPROVAL") return "CRITIC";
    if (codingResult.status === "COMPLETED" && codingResult.verificationReport?.verified) return "EXECUTOR";
    if (codingResult.status === "FAILED") return "VERIFIER";
    return "CODER";
  }, [codingResult]);

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 bg-slate-900/40 dark:bg-black/75 z-40 backdrop-blur-md"
          />

          <motion.div
            data-testid="coding-workspace-modal"
            initial={{ opacity: 0, scale: 0.97, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 12 }}
            transition={{ type: "spring", damping: 25, stiffness: 220 }}
            className="fixed inset-3 sm:inset-6 z-50 rounded-2xl bg-white/95 dark:bg-[#05070D]/95 border border-slate-200/90 dark:border-[#202938] text-slate-900 dark:text-[#F4F7FB] backdrop-blur-2xl flex flex-col overflow-hidden shadow-2xl dark:shadow-[0_0_60px_rgba(0,0,0,0.85)] max-w-7xl mx-auto"
          >
            {/* Header */}
            <div className="px-5 py-3.5 border-b border-slate-200/80 dark:border-[#202938]/80 flex flex-wrap items-center justify-between gap-3 shrink-0 bg-slate-50/80 dark:bg-[#0B0F17]/60">
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-xl border border-violet-200 dark:border-[#8B5CF6]/30 bg-violet-50 dark:bg-[#8B5CF6]/10 text-violet-600 dark:text-[#8B5CF6]">
                  <Code2 size={18} />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="font-display font-bold text-base tracking-[0.18em] text-slate-900 dark:text-[#F4F7FB] uppercase">
                      MYRAA CODING WORKSPACE
                    </h2>
                    <span className="text-[9px] font-mono tracking-widest text-violet-700 dark:text-[#8B5CF6] px-2 py-0.5 rounded-full border border-violet-200 dark:border-[#8B5CF6]/30 bg-violet-50 dark:bg-[#8B5CF6]/10">
                      PHASE 16 ENGINE
                    </span>
                  </div>
                  <p className="text-[11px] font-mono text-slate-600 dark:text-[#8994A6]">
                    AST Intelligence · Cryptographic Diff Approval · Live Runner Verification · Governed Memory
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <select
                  data-testid="coding-project-select"
                  value={selectedProjectId}
                  onChange={(e) => void handleProjectChange(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#111722] text-xs font-mono text-slate-800 dark:text-[#F4F7FB]"
                >
                  {projects.length === 0 ? (
                    <option value="">No registered projects (cwd workspace)</option>
                  ) : (
                    projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.rootPath})
                      </option>
                    ))
                  )}
                </select>

                {onOpenControlPlane && (
                  <button
                    type="button"
                    data-testid="open-control-plane-btn"
                    onClick={onOpenControlPlane}
                    className="px-2.5 py-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-[#00F0FF] text-xs font-mono flex items-center gap-1.5 cursor-pointer"
                  >
                    <GitBranch size={13} />
                    Plans &amp; DAG
                  </button>
                )}

                <button
                  data-testid="coding-refresh-btn"
                  onClick={() => void refreshWorkspaceContext()}
                  disabled={isBusy}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-[#202938] bg-slate-100 hover:bg-slate-200 dark:bg-[#111722] text-xs font-mono flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw size={13} className={isBusy ? "animate-spin" : ""} />
                  Sync
                </button>

                <button
                  data-testid="close-agent-workspace-btn"
                  onClick={onClose}
                  className="p-2 rounded-xl border border-slate-200 dark:border-[#202938] bg-slate-100 hover:bg-slate-200 dark:bg-[#111722]/80 text-slate-600 hover:text-slate-900 dark:text-[#8994A6] dark:hover:text-[#F4F7FB] transition cursor-pointer"
                >
                  <X size={17} />
                </button>
              </div>
            </div>

            {/* Navigation Tabs */}
            <div className="px-5 py-2 border-b border-slate-200/80 dark:border-[#202938]/80 flex items-center gap-2 overflow-x-auto bg-slate-50/40 dark:bg-[#070B13]">
              {(
                [
                  { id: "workspace", label: "Workspace & Plan", icon: Layers, testId: "tab-coding-workspace" },
                  { id: "diff", label: "Diff & Approval", icon: FileCode, testId: "tab-coding-diff" },
                  { id: "verify", label: "Test & Verify", icon: Terminal, testId: "tab-coding-verify" },
                  { id: "rollback", label: "Rollback & Memory", icon: History, testId: "tab-coding-rollback" },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon;
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    data-testid={tab.testId}
                    onClick={() => setActiveTab(tab.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-mono flex items-center gap-1.5 border transition cursor-pointer ${
                      active
                        ? "border-violet-500/50 bg-violet-500/15 text-violet-700 dark:text-[#F4F7FB]"
                        : "border-transparent text-slate-600 dark:text-[#8994A6] hover:bg-slate-200/50 dark:hover:bg-[#111722]"
                    }`}
                  >
                    <Icon size={13} />
                    {tab.label}
                    {tab.id === "diff" && activeChangeSet?.executionStatus === "PENDING" && (
                      <span className="ml-1 px-1.5 py-0.2 rounded-full bg-amber-500/20 text-amber-400 text-[10px]">
                        PENDING
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Security Alert Banner (401/403/423/503 Fail-Closed UI) */}
            {securityAlert && (
              <div
                data-testid="coding-security-banner"
                className="mx-5 mt-3 px-4 py-2.5 rounded-xl border border-rose-500/50 bg-rose-500/10 text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3 text-xs font-mono"
              >
                <div className="flex items-center gap-2">
                  <ShieldAlert size={16} />
                  <span className="font-bold">{securityAlert.title}:</span>
                  <span>{securityAlert.message}</span>
                </div>
                <button
                  onClick={() => setSecurityAlert(null)}
                  className="text-xs underline cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            )}

            {statusMessage && (
              <div
                data-testid="coding-status-banner"
                className="mx-5 mt-2 px-4 py-2 rounded-xl border border-sky-500/30 bg-sky-500/10 text-sky-800 dark:text-sky-200 text-xs font-mono flex items-center justify-between"
              >
                <span>{statusMessage}</span>
                <button onClick={() => setStatusMessage(null)} className="text-[11px] underline cursor-pointer">
                  Close
                </button>
              </div>
            )}

            {/* Main Content */}
            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {/* TAB 1: WORKSPACE & PLAN */}
              {activeTab === "workspace" && (
                <div className="space-y-5">
                  {/* Live Multi-Agent Pipeline Strip */}
                  <div className="p-3 rounded-xl border border-slate-200 dark:border-[#202938] bg-slate-50/70 dark:bg-[#0B0F17]/70 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      {PIPELINE_STEPS.map((st, idx) => {
                        const isActive = activeStageAgent === st.id;
                        return (
                          <React.Fragment key={st.id}>
                            <div
                              className={`px-2.5 py-1 rounded-lg border text-[10px] font-mono ${
                                isActive
                                  ? "border-violet-500 bg-violet-500/15 text-violet-700 dark:text-violet-200 font-bold"
                                  : "border-slate-200 dark:border-[#202938] text-slate-600 dark:text-[#8994A6]"
                              }`}
                            >
                              {st.label} · <span className="opacity-75">{st.authority}</span>
                            </div>
                            {idx < PIPELINE_STEPS.length - 1 && (
                              <span className="text-xs font-mono text-slate-400">→</span>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </div>
                    <span className="text-[10px] font-mono text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                      <ShieldCheck size={12} /> FAIL-CLOSED SECURITY GATE
                    </span>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                    {/* Coding Request Form */}
                    <div className="lg:col-span-6 p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17]/80 space-y-3">
                      <div className="text-xs font-mono font-bold uppercase tracking-wider text-slate-700 dark:text-[#F4F7FB] flex items-center gap-2">
                        <Sparkles size={14} className="text-violet-500" />
                        Coding Request &amp; Patch Scope
                      </div>

                      <textarea
                        data-testid="coding-goal-input"
                        value={goal}
                        onChange={(e) => setGoal(e.target.value)}
                        rows={3}
                        placeholder="Describe bug, feature, or refactor requirement..."
                        className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-xs font-mono"
                      />

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <input
                          data-testid="coding-file-input"
                          value={targetFile}
                          onChange={(e) => setTargetFile(e.target.value)}
                          placeholder="Target relative file (e.g. src/math.ts)"
                          className="px-2.5 py-2 rounded-lg border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-xs font-mono"
                        />
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {AVAILABLE_RUNNERS.slice(0, 4).map((r) => (
                            <button
                              key={r}
                              type="button"
                              onClick={() => toggleCheck(r)}
                              className={`px-2 py-1 rounded text-[10px] font-mono border cursor-pointer ${
                                selectedChecks.includes(r)
                                  ? "border-sky-500 bg-sky-500/15 text-sky-700 dark:text-sky-300"
                                  : "border-slate-200 dark:border-[#202938] text-slate-500"
                              }`}
                            >
                              {r}
                            </button>
                          ))}
                        </div>
                      </div>

                      <textarea
                        data-testid="coding-patch-input"
                        value={patchText}
                        onChange={(e) => setPatchText(e.target.value)}
                        rows={3}
                        placeholder="Optional unified diff (--- a/... +++ b/... @@ ...)"
                        className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-[11px] font-mono"
                      />

                      <textarea
                        data-testid="coding-proposed-content-input"
                        value={proposedContent}
                        onChange={(e) => setProposedContent(e.target.value)}
                        rows={2}
                        placeholder="Optional full target file proposed content (if not using unified diff)"
                        className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-[11px] font-mono"
                      />

                      <label className="flex items-center gap-2 text-xs font-mono text-slate-600 dark:text-[#8994A6]">
                        <input
                          type="checkbox"
                          checked={proposeSolutionMemory}
                          onChange={(e) => setProposeSolutionMemory(e.target.checked)}
                        />
                        Propose human-approved coding memory after verified fix
                      </label>

                      <div className="flex items-center gap-2 pt-1">
                        <button
                          data-testid="coding-plan-btn"
                          onClick={() => void handleAnalyzeAndPlan()}
                          disabled={isBusy || !goal.trim()}
                          className="px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white text-xs font-mono font-semibold flex items-center gap-1.5 cursor-pointer"
                        >
                          <Play size={13} /> Analyze &amp; Plan
                        </button>
                        <button
                          data-testid="coding-preview-btn"
                          onClick={() => void handlePreviewDiff()}
                          disabled={isBusy}
                          className="px-3 py-2 rounded-lg border border-slate-200 dark:border-[#202938] bg-slate-100 dark:bg-[#111722] text-xs font-mono cursor-pointer"
                        >
                          Preview Diff
                        </button>
                      </div>
                    </div>

                    {/* Repository Context + Analysis Plan */}
                    <div className="lg:col-span-6 space-y-4">
                      <div className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17]/80 space-y-2.5">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-mono font-bold uppercase tracking-wider flex items-center gap-1.5">
                            <GitBranch size={14} className="text-sky-500" />
                            Repository Context &amp; Architecture
                          </span>
                          {depStats && (
                            <span className="text-[10px] font-mono text-slate-500 dark:text-[#8994A6]">
                              {depStats.totalEdges ?? 0} dep edges · {depStats.circularCount ?? 0} cycles
                            </span>
                          )}
                        </div>
                        {architecture && architecture.layers.length > 0 ? (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            {architecture.layers.slice(0, 4).map((l) => (
                              <div
                                key={l.name}
                                className="p-2 rounded-lg border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D]"
                              >
                                <div className="text-[11px] font-mono font-semibold">{l.name}</div>
                                <div className="text-[10px] text-slate-500 truncate">{l.paths.join(", ")}</div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="text-xs font-mono text-slate-500">
                            Click Sync or select a project to inspect architecture layers and AST dependency graph.
                          </div>
                        )}
                      </div>

                      {codingResult && (
                        <div
                          data-testid="coding-plan-summary"
                          className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17]/80 space-y-2.5"
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-mono font-bold uppercase">
                              Requirements &amp; Implementation Plan
                            </span>
                            <span className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${badgeForStatus(codingResult.status)}`}>
                              {codingResult.status}
                            </span>
                          </div>
                          {codingResult.rootCauseAnalysis && (
                            <div className="text-xs space-y-1">
                              <div>
                                <span className="font-mono text-slate-500">Diagnosis: </span>
                                {codingResult.rootCauseAnalysis.likelyRootCause}
                              </div>
                              <div className="font-mono text-[11px] text-slate-500">
                                Affected Files: {codingResult.rootCauseAnalysis.affectedFiles.join(", ")} · Risk:{" "}
                                <span className="font-bold text-amber-500">
                                  {codingResult.rootCauseAnalysis.potentialRisk}
                                </span>
                              </div>
                            </div>
                          )}
                          {codingResult.executionPlan && (
                            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#05070D] border border-slate-200 dark:border-[#202938] text-xs font-mono space-y-1">
                              <div>Changes: {codingResult.executionPlan.changesSummary}</div>
                              <div>Checks: {codingResult.executionPlan.tests.join(", ")}</div>
                              {codingResult.finalReport?.remainingRisks && (
                                <div className="text-amber-500">
                                  Risks: {codingResult.finalReport.remainingRisks.join("; ")}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      <div className="p-3 rounded-xl border border-slate-200 dark:border-[#202938] bg-slate-950 text-emerald-300 font-mono text-[11px] h-32 overflow-y-auto" data-testid="coding-logs">
                        <div className="text-slate-400 uppercase text-[10px] mb-1">Live Workflow Logs</div>
                        {executionLogs.length === 0 ? (
                          <div className="text-slate-500">Awaiting coding workflow activity...</div>
                        ) : (
                          executionLogs.map((l, idx) => <div key={idx}>{l}</div>)
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* TAB 2: DIFF & APPROVAL UI */}
              {activeTab === "diff" && (
                <div className="space-y-4">
                  <div className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17]/80 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="text-xs font-mono font-bold uppercase flex items-center gap-2">
                        <Lock size={14} className="text-amber-500" />
                        ChangeSet Cryptographic Gate
                      </div>
                      {activeChangeSet ? (
                        <div className="text-xs font-mono text-slate-600 dark:text-[#8994A6] mt-1">
                          ID: <span data-testid="active-changeset-id">{activeChangeSet.changeSetId}</span> · Risk:{" "}
                          <span className="font-semibold">{activeChangeSet.approvedRisk}</span> · Files:{" "}
                          {activeChangeSet.approvedFiles.join(", ")} · Token:{" "}
                          <span className="text-emerald-600 dark:text-emerald-400">
                            {activeChangeSet.hasApprovalToken ? "Server-Held Single-Use Token" : "Consumed/None"}
                          </span>
                        </div>
                      ) : (
                        <div className="text-xs font-mono text-slate-500 mt-1">
                          No active ChangeSet. Submit a request in Workspace &amp; Plan first.
                        </div>
                      )}
                    </div>

                    {activeChangeSet && (
                      <div className="flex items-center gap-2">
                        <span className={`text-[10px] font-mono px-2 py-1 rounded-full border ${badgeForStatus(activeChangeSet.executionStatus)}`}>
                          {activeChangeSet.executionStatus}
                        </span>
                        {activeChangeSet.executionStatus === "PENDING" && (
                          <>
                            <button
                              data-testid="coding-open-approve-btn"
                              onClick={() => setShowApprovalConfirmModal(true)}
                              disabled={isBusy}
                              className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-mono font-semibold flex items-center gap-1.5 cursor-pointer"
                            >
                              <Check size={13} /> Approve &amp; Apply
                            </button>
                            <button
                              data-testid="coding-reject-btn"
                              onClick={() => void handleRejectChangeSet()}
                              disabled={isBusy}
                              className="px-3 py-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 text-xs font-mono flex items-center gap-1.5 cursor-pointer"
                            >
                              <Ban size={13} /> Reject
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  {showApprovalConfirmModal && activeChangeSet && (
                    <div
                      data-testid="coding-approval-modal"
                      className="p-4 rounded-xl border-2 border-amber-500/60 bg-amber-500/10 space-y-3"
                    >
                      <div className="text-xs font-mono font-bold uppercase text-amber-800 dark:text-amber-300">
                        Confirm Single-Use Cryptographic Code Modification
                      </div>
                      <div className="text-xs font-mono space-y-1">
                        <div>ChangeSet: {activeChangeSet.changeSetId}</div>
                        <div>Patch SHA-256: {activeChangeSet.patchHash || "computed"}</div>
                        <div>Approved Files: {activeChangeSet.approvedFiles.join(", ")}</div>
                        <div>Checks After Apply: {selectedChecks.join(", ") || "none"}</div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          data-testid="coding-confirm-apply-btn"
                          onClick={() => void handleConfirmCryptographicApply()}
                          disabled={isBusy}
                          className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-mono font-semibold cursor-pointer"
                        >
                          Confirm &amp; Execute Patch
                        </button>
                        <button
                          onClick={() => setShowApprovalConfirmModal(false)}
                          className="px-3 py-2 rounded-lg border border-slate-300 dark:border-[#202938] text-xs font-mono cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Per-file Unified & Before/After Preview */}
                  {diffPreview && Array.isArray(diffPreview.files) && diffPreview.files.length > 0 ? (
                    <div className="space-y-3" data-testid="diff-preview-list">
                      {Array.isArray(diffPreview.errors) && diffPreview.errors.length > 0 && (
                        <div className="p-3 rounded-lg border border-rose-500/40 bg-rose-500/10 text-xs font-mono text-rose-700 dark:text-rose-300">
                          Preview Errors: {diffPreview.errors.join("; ")}
                        </div>
                      )}
                      {diffPreview.files.map((f) => (
                        <div
                          key={f.filePath}
                          className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17]/80 space-y-3"
                        >
                          <div className="flex items-center justify-between flex-wrap gap-2">
                            <div className="font-mono text-xs font-bold">
                              {f.filePath} <span className="text-slate-500">({f.operation})</span>
                            </div>
                            <div className="flex items-center gap-2 text-xs font-mono">
                              <span className="text-emerald-600 dark:text-emerald-400">+{f.linesAdded ?? 0}</span>
                              <span className="text-rose-600 dark:text-rose-400">-{f.linesRemoved ?? 0}</span>
                              <span>{f.hunksApplied ?? 0} hunk(s)</span>
                              {Array.isArray(f.conflicts) && f.conflicts.length > 0 && (
                                <span className="px-2 py-0.5 rounded bg-rose-500/15 text-rose-400">
                                  {f.conflicts.length} conflict(s)
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                            <div>
                              <div className="text-[10px] font-mono uppercase text-slate-500 mb-1">Before</div>
                              <pre
                                data-testid="diff-before-view"
                                className="p-2.5 rounded-lg bg-slate-950 text-rose-200 text-[11px] font-mono overflow-x-auto max-h-56"
                              >
                                {f.beforeContent ?? "(new file)"}
                              </pre>
                            </div>
                            <div>
                              <div className="text-[10px] font-mono uppercase text-slate-500 mb-1">After</div>
                              <pre
                                data-testid="diff-after-view"
                                className="p-2.5 rounded-lg bg-slate-950 text-emerald-200 text-[11px] font-mono overflow-x-auto max-h-56"
                              >
                                {f.afterContent ?? "(deleted file)"}
                              </pre>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : activeChangeSet?.patch ? (
                    <pre className="p-4 rounded-xl bg-slate-950 text-slate-200 text-xs font-mono overflow-x-auto">
                      {activeChangeSet.patch}
                    </pre>
                  ) : null}
                </div>
              )}

              {/* TAB 3: TESTING & VERIFICATION DASHBOARD */}
              {activeTab === "verify" && (
                <div className="space-y-4">
                  <div className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17]/80 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2 flex-wrap">
                      {AVAILABLE_RUNNERS.map((r) => (
                        <button
                          key={r}
                          data-testid={`runner-toggle-${r}`}
                          onClick={() => toggleCheck(r)}
                          className={`px-2.5 py-1 rounded-lg text-xs font-mono border cursor-pointer ${
                            selectedChecks.includes(r)
                              ? "border-sky-500 bg-sky-500/15 text-sky-700 dark:text-sky-300"
                              : "border-slate-200 dark:border-[#202938] text-slate-500"
                          }`}
                        >
                          {r}
                        </button>
                      ))}
                      <input
                        data-testid="verify-target-files-input"
                        value={verifyTargetFiles}
                        onChange={(e) => setVerifyTargetFiles(e.target.value)}
                        placeholder="Optional test files (comma-separated)"
                        className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-xs font-mono w-64"
                      />
                    </div>

                    <div className="flex items-center gap-2">
                      <span
                        data-testid="verify-overall-status"
                        className={`text-xs font-mono px-2.5 py-1 rounded-full border font-bold ${badgeForStatus(overallVerifyStatus)}`}
                      >
                        {overallVerifyStatus}
                      </span>
                      <button
                        data-testid="coding-run-verify-btn"
                        onClick={() => void handleRunVerification()}
                        disabled={isBusy}
                        className="px-3.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-mono font-semibold cursor-pointer"
                      >
                        Run Verification
                      </button>
                      <button
                        data-testid="coding-self-correct-btn"
                        onClick={() => void handleSelfCorrectDiagnose()}
                        disabled={isBusy}
                        className="px-3 py-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300 text-xs font-mono cursor-pointer"
                      >
                        Self-Correct Diagnose
                      </button>
                    </div>
                  </div>

                  {retryState && (
                    <div
                      data-testid="coding-retry-state"
                      className="p-3 rounded-xl border border-amber-500/30 bg-amber-500/10 text-xs font-mono flex flex-wrap items-center justify-between gap-2"
                    >
                      <span>
                        Bounded Self-Correction: Attempt {retryState.attempt}/{retryState.maxRetries} · Exhausted:{" "}
                        {String(retryState.exhausted)} · Repeated Halted: {String(retryState.repeatedFailureHalted)}
                      </span>
                      {retryState.failureSignature && (
                        <span className="opacity-80">Signature: {retryState.failureSignature}</span>
                      )}
                    </div>
                  )}

                  {runnerResults.length === 0 ? (
                    <div className="p-6 rounded-xl border border-slate-200 dark:border-[#202938] text-xs font-mono text-slate-500 text-center">
                      No checks executed yet (UNVERIFIED). Select checks and click Run Verification.
                    </div>
                  ) : (
                    <div className="space-y-3" data-testid="runner-results-list">
                      {runnerResults.map((rr, idx) => (
                        <div
                          key={`${rr.runner}-${idx}`}
                          className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17]/80 space-y-2"
                        >
                          <div className="flex items-center justify-between flex-wrap gap-2">
                            <div className="flex items-center gap-2 font-mono text-xs font-bold">
                              <span>{rr.runner.toUpperCase()}</span>
                              <span className={`px-2 py-0.5 rounded-full border text-[10px] ${badgeForStatus(rr.status)}`}>
                                {rr.status}
                              </span>
                            </div>
                            <div className="text-[11px] font-mono text-slate-500 dark:text-[#8994A6]">
                              exitCode={rr.exitCode ?? "null"} · {rr.durationMs}ms
                              {rr.counts
                                ? ` · passed=${rr.counts.passed ?? 0}, failed=${rr.counts.failed ?? 0}, skipped=${rr.counts.skipped ?? 0}`
                                : ""}
                            </div>
                          </div>
                          <div className="text-xs font-mono">{rr.summary}</div>
                          {rr.diagnostics.length > 0 && (
                            <div className="space-y-1">
                              {rr.diagnostics.map((d, di) => (
                                <div
                                  key={di}
                                  className="p-2 rounded bg-rose-500/10 border border-rose-500/20 text-[11px] font-mono text-rose-700 dark:text-rose-200"
                                >
                                  [{d.severity}/{d.category}] {d.filePath || "unknown"}
                                  {d.line ? `:${d.line}` : ""}: {d.message}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* TAB 4: ROLLBACK, KNOWLEDGE GRAPH, DOCS & MEMORY */}
              {activeTab === "rollback" && (
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                  {/* Left: ChangeSet History & Snapshot Rollback */}
                  <div className="lg:col-span-6 space-y-4">
                    <div className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17]/80 space-y-3">
                      <div className="text-xs font-mono font-bold uppercase flex items-center gap-2">
                        <RotateCcw size={14} className="text-violet-500" />
                        Approved ChangeSet History &amp; Snapshots
                      </div>

                      {rollbackTargetId && (
                        <div
                          data-testid="coding-rollback-modal"
                          className="p-3 rounded-lg border-2 border-rose-500/50 bg-rose-500/10 space-y-2"
                        >
                          <div className="text-xs font-mono font-bold">
                            Confirm Cryptographic Snapshot Rollback ({rollbackTargetId})
                          </div>
                          <input
                            value={rollbackReason}
                            onChange={(e) => setRollbackReason(e.target.value)}
                            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-[#202938] bg-white dark:bg-[#05070D] text-xs font-mono"
                          />
                          <div className="flex gap-2">
                            <button
                              data-testid="coding-confirm-rollback-btn"
                              onClick={() => void handleConfirmRollback()}
                              disabled={isBusy}
                              className="px-3 py-1.5 rounded bg-rose-600 text-white text-xs font-mono font-semibold cursor-pointer"
                            >
                              Confirm Rollback
                            </button>
                            <button
                              onClick={() => setRollbackTargetId(null)}
                              className="px-3 py-1.5 rounded border border-slate-300 dark:border-[#202938] text-xs font-mono cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}

                      {changeSetHistory.length === 0 ? (
                        <div className="text-xs font-mono text-slate-500">No ChangeSets recorded yet.</div>
                      ) : (
                        <div className="space-y-2 max-h-64 overflow-y-auto" data-testid="changeset-history-list">
                          {changeSetHistory.map((cs) => (
                            <div
                              key={cs.changeSetId}
                              className="p-3 rounded-lg border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] space-y-1.5"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-mono font-bold">{cs.changeSetId}</span>
                                <span className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${badgeForStatus(cs.executionStatus)}`}>
                                  {cs.executionStatus}
                                </span>
                              </div>
                              <div className="text-[11px] font-mono text-slate-600 dark:text-[#8994A6]">
                                Files: {cs.approvedFiles.join(", ")} · Snapshots: {cs.snapshotFileCount ?? 0}
                              </div>
                              {(cs.executionStatus === "EXECUTED" || cs.executionStatus === "FAILED") &&
                                (cs.snapshotFileCount ?? 0) > 0 && (
                                  <button
                                    data-testid="coding-request-rollback-btn"
                                    onClick={() => setRollbackTargetId(cs.changeSetId)}
                                    className="px-2.5 py-1 rounded bg-rose-600/15 border border-rose-500/40 text-rose-700 dark:text-rose-300 text-[11px] font-mono cursor-pointer"
                                  >
                                    Request Verified Rollback
                                  </button>
                                )}
                              {cs.rollbackReport && (
                                <div className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400">
                                  Reverted: {cs.rollbackReport.verifiedFiles.map((v) => `${v.filePath}=${v.restored}`).join(", ")}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Grounded Documentation Citations */}
                    <div className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17]/80 space-y-2.5">
                      <div className="text-xs font-mono font-bold uppercase flex items-center gap-2">
                        <BookOpen size={14} className="text-sky-500" />
                        Documentation Grounding &amp; Version Checks
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          data-testid="coding-doc-title-input"
                          value={docTitle}
                          onChange={(e) => setDocTitle(e.target.value)}
                          placeholder="Doc Title (e.g. React 19 Guide)"
                          className="px-2.5 py-1.5 rounded border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-xs font-mono"
                        />
                        <input
                          data-testid="coding-doc-url-input"
                          value={docUrl}
                          onChange={(e) => setDocUrl(e.target.value)}
                          placeholder="Official Doc URL (https://...)"
                          className="px-2.5 py-1.5 rounded border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-xs font-mono"
                        />
                        <input
                          data-testid="coding-doc-library-input"
                          value={docLibrary}
                          onChange={(e) => setDocLibrary(e.target.value)}
                          placeholder="Library (e.g. react, vitest)"
                          className="px-2.5 py-1.5 rounded border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-xs font-mono"
                        />
                        <input
                          data-testid="coding-doc-version-input"
                          value={docVersion}
                          onChange={(e) => setDocVersion(e.target.value)}
                          placeholder="Target Version (e.g. 19.0.0)"
                          className="px-2.5 py-1.5 rounded border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-xs font-mono"
                        />
                      </div>
                      <textarea
                        data-testid="coding-doc-content-input"
                        value={docContent}
                        onChange={(e) => setDocContent(e.target.value)}
                        rows={2}
                        placeholder="Doc excerpt or API guidance..."
                        className="w-full p-2 rounded border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-xs font-mono"
                      />
                      <button
                        data-testid="coding-ground-docs-btn"
                        onClick={() => void handleGroundDocs()}
                        disabled={isBusy}
                        className="px-3 py-1.5 rounded-lg bg-sky-600 text-white text-xs font-mono font-semibold cursor-pointer"
                      >
                        Check Docs &amp; Manifest Versions
                      </button>

                      {docsReport && (
                        <div className="space-y-2 pt-2" data-testid="grounded-docs-report">
                          {docsReport.citations.map((c) => (
                            <div
                              key={c.citationId}
                              className="p-2.5 rounded-lg border border-slate-200 dark:border-[#202938] text-[11px] font-mono space-y-1"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-bold">[{c.citationId}] {c.title}</span>
                                <span className={`px-2 py-0.5 rounded-full border text-[10px] ${badgeForStatus(c.versionMatch)}`}>
                                  {c.versionMatch}
                                </span>
                              </div>
                              <div className="text-slate-500 truncate">{c.url}</div>
                            </div>
                          ))}
                          {docsReport.rejectedSources.map((r, i) => (
                            <div
                              key={i}
                              className="p-2 rounded bg-rose-500/10 border border-rose-500/30 text-[11px] font-mono text-rose-700 dark:text-rose-300"
                            >
                              Rejected ({r.category}): {r.url} — {r.reason}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Right: Scoped Knowledge Graph & Governed Project Memory */}
                  <div className="lg:col-span-6 space-y-4">
                    <div className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17]/80 space-y-2.5">
                      <div className="text-xs font-mono font-bold uppercase flex items-center gap-2">
                        <Database size={14} className="text-emerald-500" />
                        Project Knowledge Graph &amp; Decisions
                      </div>
                      {knowledgeData ? (
                        <div className="space-y-2 text-xs font-mono" data-testid="coding-knowledge-summary">
                          <div>
                            Scope: {knowledgeData.ownerId} / {knowledgeData.projectId} · Nodes:{" "}
                            {knowledgeData.knowledgeGraph.nodes.length} · Edges:{" "}
                            {knowledgeData.knowledgeGraph.edges.length}
                          </div>
                          {knowledgeData.knowledgeGraph.summary && (
                            <div className="p-2 rounded bg-slate-50 dark:bg-[#05070D] border border-slate-200 dark:border-[#202938] text-[11px] whitespace-pre-wrap max-h-28 overflow-y-auto">
                              {knowledgeData.knowledgeGraph.summary}
                            </div>
                          )}
                          <div className="text-[11px] text-slate-500">
                            Approved Memories: {knowledgeData.codingMemory.memories.length} · Decisions:{" "}
                            {knowledgeData.codingMemory.decisions.length}
                          </div>
                        </div>
                      ) : (
                        <div className="text-xs font-mono text-slate-500">No project selected.</div>
                      )}
                    </div>

                    {/* Propose & Approve Coding Memory */}
                    <div className="p-4 rounded-xl border border-slate-200 dark:border-[#202938] bg-white dark:bg-[#0B0F17]/80 space-y-2.5">
                      <div className="text-xs font-mono font-bold uppercase">
                        Governed Project Memory Proposals (Human Approval Required)
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <select
                          value={memoryKind}
                          onChange={(e) => setMemoryKind(e.target.value as any)}
                          className="px-2.5 py-1.5 rounded border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-xs font-mono"
                        >
                          <option value="convention">Convention</option>
                          <option value="architecture_decision">Architecture Decision</option>
                          <option value="resolved_bug">Resolved Bug</option>
                          <option value="verified_solution">Verified Solution</option>
                        </select>
                        <input
                          data-testid="coding-memory-title-input"
                          value={memoryTitle}
                          onChange={(e) => setMemoryTitle(e.target.value)}
                          placeholder="Memory Title"
                          className="px-2.5 py-1.5 rounded border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-xs font-mono"
                        />
                      </div>
                      <textarea
                        data-testid="coding-memory-content-input"
                        value={memoryContent}
                        onChange={(e) => setMemoryContent(e.target.value)}
                        rows={2}
                        placeholder="Convention or verified fix rule..."
                        className="w-full p-2 rounded border border-slate-200 dark:border-[#202938] bg-slate-50 dark:bg-[#05070D] text-xs font-mono"
                      />
                      <button
                        data-testid="coding-memory-propose-btn"
                        onClick={() => void handleProposeMemory()}
                        disabled={isBusy}
                        className="px-3 py-1.5 rounded-lg bg-violet-600 text-white text-xs font-mono font-semibold cursor-pointer"
                      >
                        Propose Memory (Requires Human Approval)
                      </button>

                      {/* Pending Proposals Queue */}
                      {knowledgeData && knowledgeData.codingMemory.pendingProposals.length > 0 && (
                        <div className="space-y-2 pt-2" data-testid="coding-pending-memory-list">
                          {knowledgeData.codingMemory.pendingProposals.map((p) => (
                            <div
                              key={p.id}
                              className="p-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 text-xs font-mono space-y-1.5"
                            >
                              <div className="font-bold">
                                {p.proposedMemory?.summary || p.id} ({p.action})
                              </div>
                              <div className="text-[11px]">{p.proposedMemory?.text}</div>
                              {p.dedupHint && (
                                <div className="text-[10px] text-amber-700 dark:text-amber-300">
                                  Dedup/Conflict ({p.dedupHint.match}): {p.dedupHint.reason}
                                </div>
                              )}
                              <div className="flex gap-2">
                                <button
                                  data-testid="coding-memory-approve-btn"
                                  onClick={() => void handleMemoryProposalDecision(p.id, true)}
                                  className="px-2.5 py-1 rounded bg-emerald-600 text-white text-[11px] cursor-pointer"
                                >
                                  Approve Memory
                                </button>
                                <button
                                  data-testid="coding-memory-reject-btn"
                                  onClick={() => void handleMemoryProposalDecision(p.id, false)}
                                  className="px-2.5 py-1 rounded bg-rose-600/20 border border-rose-500/40 text-rose-700 dark:text-rose-300 text-[11px] cursor-pointer"
                                >
                                  Reject
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
