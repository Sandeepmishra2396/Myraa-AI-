import React, { useState, useEffect, useMemo, useCallback } from "react";
import {
  Globe,
  Search,
  X,
  Check,
  AlertTriangle,
  FileText,
  ExternalLink as LinkIcon,
  Sparkles,
  ShieldCheck,
  RefreshCw,
  BookOpen,
  Bookmark,
  BookmarkCheck,
  Download,
  Copy,
  RotateCcw,
  Layers,
  ListChecks,
  History,
  Sliders,
  CheckCircle2,
  Clock,
  FolderGit2,
  ShieldAlert,
  Ban,
  Send,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import type {
  UIClaim,
  UISource,
  UICitation,
  UIKeyFinding,
  UIContradiction,
  UISessionItem,
  UIFreshnessReport,
  UIResearchProposal,
  UIProjectOption,
  ResearchMetricState,
} from "../lib/researchTypes";

interface ResearchWorkspaceProps {
  isOpen: boolean;
  onClose: () => void;
  themeColor?: string;
  initialQuery?: string;
  getAuthHeaders?: () => Record<string, string>;
}

type TabType = "summary" | "claims" | "sources" | "proposals" | "history" | "saved";
type ProposalStatusFilter = "all" | "pending_approval" | "approved" | "rejected";

const QUICK_TOPICS = [
  "Gemini Live API Architecture",
  "React 19 Server Actions",
  "Electron Security & Context Isolation",
  "Vite 6 Multi-Target Bundling",
  "PostgreSQL Vector Embeddings",
];

function isClaimEligibleForMemory(c: UIClaim): boolean {
  const status = String(c.verificationStatus || "").toUpperCase();
  if (status !== "VERIFIED_CONCLUSION" && status !== "CORROBORATED") {
    return false;
  }
  const label = String(c.epistemicLabel || "").toUpperCase();
  if (label === "HYPOTHESIS") return false;
  if (c.hasContradiction) return false;
  if (typeof c.reliability !== "number" || c.reliability < 0.7) return false;
  return Boolean(c.sourceUrl || c.source);
}

function getProposalDisplayStatus(p: UIResearchProposal): ProposalStatusFilter {
  if (p.approved === true || p.status === "approved") return "approved";
  if (p.approved === false || p.status === "rejected") return "rejected";
  return "pending_approval";
}

export function ResearchWorkspace({
  isOpen,
  onClose,
  initialQuery = "",
  getAuthHeaders,
}: ResearchWorkspaceProps) {
  // Query & Pipeline States (no demo/mock seed values)
  const [query, setQuery] = useState(initialQuery || "");
  const [isSearching, setIsSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [statusText, setStatusText] = useState<string>("Ready for authenticated research");
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabType>("summary");

  // Scope & Search Options
  const [projects, setProjects] = useState<UIProjectOption[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [maxSources, setMaxSources] = useState<number>(8);
  const [requireOfficial, setRequireOfficial] = useState<boolean>(false);
  const [allowRefinement, setAllowRefinement] = useState<boolean>(true);
  const [showFilters, setShowFilters] = useState<boolean>(false);

  // Authentic Backend Research State
  const [metrics, setMetrics] = useState<ResearchMetricState>({
    sources: 0,
    claims: 0,
    crossCheck: false,
    contradictions: 0,
    citations: 0,
  });
  const [summaryText, setSummaryText] = useState<string>("");
  const [synthesisConfidence, setSynthesisConfidence] = useState<{
    label: string;
    score?: number;
    uncertainties?: string[];
  } | null>(null);
  const [keyFindings, setKeyFindings] = useState<UIKeyFinding[]>([]);
  const [claims, setClaims] = useState<UIClaim[]>([]);
  const [rawSessionClaims, setRawSessionClaims] = useState<any[]>([]);
  const [sources, setSources] = useState<UISource[]>([]);
  const [citations, setCitations] = useState<UICitation[]>([]);
  const [contradictions, setContradictions] = useState<UIContradiction[]>([]);

  // Freshness & Governance Proposals State
  const [freshnessReport, setFreshnessReport] = useState<UIFreshnessReport | null>(null);
  const [isCheckingFreshness, setIsCheckingFreshness] = useState(false);
  const [isReverifying, setIsReverifying] = useState(false);
  const [proposals, setProposals] = useState<UIResearchProposal[]>([]);
  const [proposalFilter, setProposalFilter] = useState<ProposalStatusFilter>("all");
  const [isLoadingProposals, setIsLoadingProposals] = useState(false);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [isProposingMemory, setIsProposingMemory] = useState(false);

  // History & Sessions State
  const [sessions, setSessions] = useState<UISessionItem[]>([]);
  const [isLoadingSessions, setIsLoadingSessions] = useState(false);

  // Saved / Bookmarked Claims
  const [savedClaims, setSavedClaims] = useState<UIClaim[]>(() => {
    try {
      const stored = localStorage.getItem("myraa_saved_research");
      return stored ? JSON.parse(stored) : [];
    } catch {
      return [];
    }
  });

  // Filters & Export
  const [claimFilter, setClaimFilter] = useState<string>("all");
  const [claimSearch, setClaimSearch] = useState<string>("");
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportCopied, setExportCopied] = useState<boolean>(false);

  const authFetch = useCallback(
    (url: string, init: RequestInit = {}) => {
      const authHeaders = getAuthHeaders ? getAuthHeaders() : {};
      const mergedHeaders: Record<string, string> = {
        ...authHeaders,
        ...((init.headers as Record<string, string>) || {}),
      };
      return fetch(url, { ...init, headers: mergedHeaders });
    },
    [getAuthHeaders]
  );

  // Persist user bookmarks only (never memory records)
  useEffect(() => {
    try {
      localStorage.setItem("myraa_saved_research", JSON.stringify(savedClaims));
    } catch {
      // ignore storage quota errors
    }
  }, [savedClaims]);

  const loadProjects = useCallback(async () => {
    try {
      const res = await authFetch("/api/projects");
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const list = Array.isArray(data) ? data : Array.isArray(data?.projects) ? data.projects : [];
      setProjects(
        list
          .filter((p: any) => p && (p.id || p.name))
          .map((p: any) => ({
            id: String(p.id || p.name),
            name: String(p.name || p.id),
          }))
      );
    } catch {
      // Non-fatal
    }
  }, [authFetch]);

  const loadSessions = useCallback(async () => {
    setIsLoadingSessions(true);
    try {
      const res = await authFetch("/api/research/session");
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || res.status === 423 || res.status === 503) {
          const errJson = await res.json().catch(() => ({}));
          setErrorBanner(
            `Session endpoint returned HTTP ${res.status}: ${errJson.error || "Access denied or halted."}`
          );
        }
        return;
      }
      const data = await res.json();
      if (data && Array.isArray(data.sessions)) {
        setSessions(
          data.sessions.map((s: any) => ({
            sessionId: s.sessionId,
            query: s.query,
            status: s.status || "COMPLETE",
            startedAt: s.startedAt || Date.now(),
            sourceCount: s.sourceCount ?? 0,
            claimCount: s.claimCount ?? 0,
            citationCount: s.citationCount ?? 0,
          }))
        );
      }
    } catch (err: any) {
      setErrorBanner(`Failed to fetch research sessions: ${err?.message || "network error"}`);
    } finally {
      setIsLoadingSessions(false);
    }
  }, [authFetch]);

  const loadProposals = useCallback(async () => {
    setIsLoadingProposals(true);
    try {
      const res = await authFetch(
        "/api/companion/memory/requests?status=all&knowledgeType=research_knowledge"
      );
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          const errJson = await res.json().catch(() => ({}));
          setErrorBanner(
            `Memory proposal access denied (HTTP ${res.status}): ${errJson.error || "Operator session required."}`
          );
        }
        return;
      }
      const list = await res.json().catch(() => []);
      if (Array.isArray(list)) {
        setProposals(list);
      }
    } catch (err: any) {
      setErrorBanner(`Failed to load memory proposals: ${err?.message || "network error"}`);
    } finally {
      setIsLoadingProposals(false);
    }
  }, [authFetch]);

  const checkTopicFreshness = useCallback(
    async (topicQuery: string, projectOverride?: string) => {
      const clean = topicQuery.trim();
      if (!clean) {
        setFreshnessReport(null);
        return;
      }
      setIsCheckingFreshness(true);
      try {
        const proj = projectOverride !== undefined ? projectOverride : selectedProjectId;
        const params = new URLSearchParams({ q: clean });
        if (proj) params.set("projectId", proj);
        const res = await authFetch(`/api/knowledge/freshness?${params.toString()}`);
        if (res.ok) {
          const report = await res.json();
          setFreshnessReport(report);
        } else {
          const errJson = await res.json().catch(() => ({}));
          setErrorBanner(
            `Freshness check blocked (HTTP ${res.status}): ${errJson.error || "Request failed."}`
          );
        }
      } catch (err: any) {
        setErrorBanner(`Freshness check error: ${err?.message || "network error"}`);
      } finally {
        setIsCheckingFreshness(false);
      }
    },
    [authFetch, selectedProjectId]
  );

  useEffect(() => {
    if (isOpen) {
      loadProjects();
      loadSessions();
      loadProposals();
    }
  }, [isOpen, loadProjects, loadSessions, loadProposals]);

  // Hydrate claims, sources, citations, and contradictions for a real backend sessionId
  const hydrateSessionDetails = useCallback(
    async (
      sessionId: string,
      opts?: { fallbackResult?: any; targetQuery?: string }
    ) => {
      const [claimsRes, sessionRes, citationsRes] = await Promise.all([
        authFetch(`/api/research/claims?sessionId=${encodeURIComponent(sessionId)}`).catch(() => null),
        authFetch(`/api/research/session?sessionId=${encodeURIComponent(sessionId)}`).catch(() => null),
        authFetch(`/api/research/citations?sessionId=${encodeURIComponent(sessionId)}`).catch(() => null),
      ]);

      let mappedClaims: UIClaim[] = [];
      let rawClaimsArr: any[] = [];
      if (claimsRes && claimsRes.ok) {
        const cJson = await claimsRes.json().catch(() => null);
        if (Array.isArray(cJson?.claims)) {
          rawClaimsArr = cJson.claims;
          mappedClaims = cJson.claims.map((c: any, idx: number) => ({
            id: c.id || `clm-${idx + 1}`,
            claim: c.claim || c.evidence || "",
            evidence: c.evidence,
            source: c.sourceTitle || c.sourceUrl || "Verified Source",
            sourceUrl: c.sourceUrl,
            sourceType: c.sourceType || "UNKNOWN",
            reliability:
              typeof c.reliability?.composite === "number"
                ? c.reliability.composite
                : typeof c.confidence === "number"
                  ? c.confidence
                  : 0,
            corroboration: Array.isArray(c.supports) ? c.supports.length : 0,
            hasContradiction:
              c.verificationStatus === "CONTRADICTED" ||
              (Array.isArray(c.contradicts) && c.contradicts.length > 0),
            epistemicLabel: c.epistemicLabel,
            verificationStatus: c.verificationStatus,
            publishedAt: c.publishedAt || c.reliability?.publishedAt || "unknown/unverified",
          }));
        }
      }

      let mappedSources: UISource[] = [];
      let sessionContradictions: any[] = [];
      if (sessionRes && sessionRes.ok) {
        const sJson = await sessionRes.json().catch(() => null);
        const sess = sJson?.session;
        if (sess && Array.isArray(sess.sources)) {
          mappedSources = sess.sources.map((s: any) => ({
            id: s.id,
            url: s.url,
            canonicalUrl: s.canonicalUrl || s.url,
            title: s.title || s.url,
            type: s.type || "UNKNOWN",
            domain: s.domain || "",
            reliabilityScore:
              typeof s.reliabilityScore === "number" ? s.reliabilityScore : 0,
            snippet: s.snippet || "",
            fetchedAt: s.fetchedAt,
            publishedAt: s.publishedAt,
            detectedVersion: s.detectedVersion,
            isDuplicate: Boolean(s.isDuplicate),
          }));
        }
        if (sess && Array.isArray(sess.contradictions)) {
          sessionContradictions = sess.contradictions;
        }
        if (opts?.targetQuery === undefined && sess?.query) {
          setQuery(sess.query);
        }
      }

      let mappedCitations: UICitation[] = [];
      const rawCitations =
        (citationsRes && citationsRes.ok
          ? (await citationsRes.json().catch(() => null))?.citations
          : null) ?? opts?.fallbackResult?.citations;
      if (Array.isArray(rawCitations)) {
        mappedCitations = rawCitations.map((cit: any, idx: number) => ({
          citationId: cit.citationId,
          index: typeof cit.index === "number" ? cit.index : idx + 1,
          claimId: cit.claimId || `cit-${idx + 1}`,
          claim: cit.claim || "",
          evidence: cit.evidence,
          sourceUrl: cit.sourceUrl || "",
          sourceTitle: cit.sourceTitle || cit.sourceUrl || "Source",
          sourceType: cit.sourceType || "UNKNOWN",
          publishedAt: cit.publishedAt,
          reliability: typeof cit.reliability === "number" ? cit.reliability : 0,
        }));
      }

      const rawContras =
        sessionContradictions.length > 0
          ? sessionContradictions
          : Array.isArray(opts?.fallbackResult?.contradictions)
            ? opts!.fallbackResult.contradictions
            : [];
      const mappedContradictions: UIContradiction[] = rawContras.map((cnt: any) => ({
        id: cnt.id,
        topic: cnt.topic || "Evidence Variance",
        claimA: typeof cnt.claimA === "string" ? cnt.claimA : cnt.claimA?.claim || "",
        claimB: typeof cnt.claimB === "string" ? cnt.claimB : cnt.claimB?.claim || "",
        severity: cnt.severity || "LOW",
        resolution: cnt.resolution || "UNRESOLVED",
        resolutionExplanation: cnt.resolutionExplanation || "",
      }));

      setActiveSessionId(sessionId);
      setRawSessionClaims(rawClaimsArr);
      setClaims(mappedClaims);
      setSources(mappedSources);
      setCitations(mappedCitations);
      setContradictions(mappedContradictions);
      setMetrics({
        sources: mappedSources.length,
        claims: mappedClaims.length,
        crossCheck: mappedClaims.some((c) => c.corroboration > 0) || mappedSources.length > 1,
        contradictions: mappedContradictions.length,
        citations: mappedCitations.length,
      });
    },
    [authFetch]
  );

  const toggleBookmark = (claim: UIClaim) => {
    setSavedClaims((prev) => {
      const exists = prev.some((c) => c.id === claim.id);
      return exists ? prev.filter((c) => c.id !== claim.id) : [...prev, { ...claim, saved: true }];
    });
  };

  // Start Authentic Multi-Source Epistemic Research (no fake fallback)
  const handleStartResearch = async (e?: React.FormEvent, customQuery?: string) => {
    if (e) e.preventDefault();
    const targetQuery = (customQuery ?? query).trim();
    if (!targetQuery) {
      setErrorBanner("Please enter a research topic or question before searching.");
      return;
    }

    setQuery(targetQuery);
    setErrorBanner(null);
    setNoticeBanner(null);
    setIsSearching(true);
    setStatusText("Executing SSRF-guarded epistemic research pipeline...");

    try {
      const endpoint = allowRefinement ? "/api/research/epistemic-query" : "/api/research/query";
      const res = await authFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: targetQuery,
          maxSources,
          requireOfficial,
          allowRefinement,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errMsg = data?.error || `HTTP ${res.status} request rejected`;
        setErrorBanner(`Research blocked (HTTP ${res.status}): ${errMsg}`);
        setStatusText(`Blocked (HTTP ${res.status})`);
        setIsSearching(false);
        return;
      }

      const r = data?.result;
      if (!r || !r.sessionId) {
        setErrorBanner("Backend returned an empty research payload.");
        setStatusText("Incomplete response");
        setIsSearching(false);
        return;
      }

      await hydrateSessionDetails(r.sessionId, { fallbackResult: r, targetQuery });

      setSummaryText(r.answer || "");
      setKeyFindings(Array.isArray(r.keyFindings) ? r.keyFindings : []);
      setSynthesisConfidence({
        label: r.confidence || "LOW",
        score: typeof r.confidenceScore === "number" ? r.confidenceScore : undefined,
        uncertainties: Array.isArray(r.uncertaintyReport) ? r.uncertaintyReport : undefined,
      });

      await Promise.all([
        loadSessions(),
        checkTopicFreshness(targetQuery),
        loadProposals(),
      ]);

      setStatusText("Epistemic research complete");
      setHasSearched(true);
    } catch (err: any) {
      setErrorBanner(`Research request failed: ${err?.message || "Network unavailable"}`);
      setStatusText("Research request failed");
    } finally {
      setIsSearching(false);
    }
  };

  // Propose one claim OR all eligible claims in session to GoverningMemoryGate
  const handleProposeClaimsToMemory = async (singleClaimId?: string) => {
    setErrorBanner(null);
    setNoticeBanner(null);
    setIsProposingMemory(true);
    try {
      const bodyPayload: Record<string, unknown> = {};
      if (selectedProjectId) {
        bodyPayload.projectId = selectedProjectId;
      }
      if (singleClaimId) {
        const matchedRaw = rawSessionClaims.find((c) => c.id === singleClaimId);
        if (matchedRaw) {
          bodyPayload.claims = [matchedRaw];
          bodyPayload.citations = citations.filter((c) => c.claimId === singleClaimId);
        } else {
          setErrorBanner("Selected claim payload is unavailable in active session.");
          setIsProposingMemory(false);
          return;
        }
      } else if (activeSessionId) {
        bodyPayload.researchSessionId = activeSessionId;
      } else if (rawSessionClaims.length > 0) {
        bodyPayload.claims = rawSessionClaims;
        bodyPayload.citations = citations;
      }

      const res = await authFetch("/api/research/propose-memory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyPayload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorBanner(
          `Memory proposal failed (HTTP ${res.status}): ${data?.error || "Rejected by governance gate."}`
        );
        return;
      }

      await loadProposals();
      if (data.proposedCount > 0) {
        setNoticeBanner(
          `Queued ${data.proposedCount} verified research proposal(s) (status: pending_approval, HTTP ${res.status}). Explicit human approval is required before saving to memory.`
        );
        setActiveTab("proposals");
      } else {
        setNoticeBanner(
          `No new memory proposals created (evaluated ${data.totalEvaluated ?? 0}, rejected ${data.rejectedCount ?? 0}, duplicates skipped ${data.duplicatesSkipped ?? 0}).`
        );
      }
    } catch (err: any) {
      setErrorBanner(`Proposal request error: ${err?.message || "network error"}`);
    } finally {
      setIsProposingMemory(false);
    }
  };

  // Read-Only Re-Verification Sweep (never auto-updates memory)
  const handleRunReverification = async () => {
    setErrorBanner(null);
    setNoticeBanner(null);
    setIsReverifying(true);
    try {
      const res = await authFetch("/api/research/reverify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(selectedProjectId ? { projectId: selectedProjectId } : {}),
          performLiveCheck: false,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorBanner(
          `Re-verification scan blocked (HTTP ${res.status}): ${data?.error || "Request failed."}`
        );
        return;
      }

      await loadProposals();
      if (data.proposedCount > 0) {
        setNoticeBanner(
          `Read-only sweep scanned ${data.scannedCount} approved claims (${data.staleDetected} stale >= 30d, ${data.contradictionsDetected} contradicted) and queued ${data.proposedCount} pending proposal(s). No automatic memory edits were made.`
        );
        setActiveTab("proposals");
      } else {
        setNoticeBanner(
          `Read-only sweep scanned ${data.scannedCount ?? 0} approved research claim(s): all up to date or already queued (${data.skippedPendingCount ?? 0} pending).`
        );
      }
    } catch (err: any) {
      setErrorBanner(`Re-verification error: ${err?.message || "network error"}`);
    } finally {
      setIsReverifying(false);
    }
  };

  // Explicit Human Approval via Bound confirmation-token -> approve
  const handleApproveProposal = async (proposal: UIResearchProposal) => {
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyProposalId(proposal.id);
    try {
      const tokRes = await authFetch(
        `/api/companion/memory/requests/${encodeURIComponent(proposal.id)}/confirmation-token`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }
      );
      const tokData = await tokRes.json().catch(() => ({}));
      const boundToken = tokData?.token || tokData?.oneTimeToken;
      if (!tokRes.ok || !boundToken) {
        setErrorBanner(
          `Cannot issue approval confirmation token (HTTP ${tokRes.status}): ${tokData?.error || "Step-up or ownership required."}`
        );
        return;
      }

      const approveRes = await authFetch(
        `/api/companion/memory/requests/${encodeURIComponent(proposal.id)}/approve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            token: boundToken,
          }),
        }
      );
      const approveData = await approveRes.json().catch(() => ({}));
      if (!approveRes.ok) {
        setErrorBanner(
          `Approval rejected (HTTP ${approveRes.status}): ${approveData?.error || "Governance validation failed."}`
        );
        return;
      }

      await Promise.all([
        loadProposals(),
        query.trim() ? checkTopicFreshness(query) : Promise.resolve(),
      ]);
      setNoticeBanner(
        `Proposal '${proposal.id.slice(0, 8)}...' explicitly approved and committed to governed MemoryStore + Knowledge Graph.`
      );
    } catch (err: any) {
      setErrorBanner(`Approval failed: ${err?.message || "network error"}`);
    } finally {
      setBusyProposalId(null);
    }
  };

  // Explicit Human Rejection
  const handleRejectProposal = async (proposal: UIResearchProposal) => {
    setErrorBanner(null);
    setNoticeBanner(null);
    setBusyProposalId(proposal.id);
    try {
      const res = await authFetch(
        `/api/companion/memory/requests/${encodeURIComponent(proposal.id)}/reject`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            reason: "Rejected by human operator from Research Workspace.",
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorBanner(
          `Rejection failed (HTTP ${res.status}): ${data?.error || "Request error."}`
        );
        return;
      }

      await loadProposals();
      setNoticeBanner(`Proposal '${proposal.id.slice(0, 8)}...' rejected and left uncommitted.`);
    } catch (err: any) {
      setErrorBanner(`Rejection failed: ${err?.message || "network error"}`);
    } finally {
      setBusyProposalId(null);
    }
  };

  const handleResetSession = async () => {
    setErrorBanner(null);
    setNoticeBanner(null);
    try {
      const res = await authFetch("/api/research/reset", { method: "POST" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setErrorBanner(`Reset failed (HTTP ${res.status}): ${err?.error || "Access denied"}`);
        return;
      }
      setQuery("");
      setActiveSessionId(null);
      setSummaryText("");
      setSynthesisConfidence(null);
      setKeyFindings([]);
      setClaims([]);
      setRawSessionClaims([]);
      setSources([]);
      setCitations([]);
      setContradictions([]);
      setFreshnessReport(null);
      setMetrics({ sources: 0, claims: 0, crossCheck: false, contradictions: 0, citations: 0 });
      setStatusText("Research session reset. Ready for authenticated research.");
      setHasSearched(false);
      loadSessions();
    } catch (e: any) {
      setErrorBanner(`Reset failed: ${e?.message || "network error"}`);
    }
  };

  const generateMarkdownReport = (): string => {
    const timestamp = new Date().toISOString();
    return `# MYRAA Epistemic Research Dossier

**Topic / Query:** ${query || "(No active query)"}  
**Generated:** ${timestamp}  
**Sources Analyzed:** ${metrics.sources} | **Claims Extracted:** ${metrics.claims} | **Citations:** ${metrics.citations}

---

## 1. Executive Summary
${summaryText || "_No research synthesis executed yet._"}

---

## 2. Key Findings
${keyFindings.length > 0 ? keyFindings.map((kf, i) => `${i + 1}. **${kf.finding}**  \n   *Source:* ${kf.citationSummary}`).join("\n\n") : "_None_"}

---

## 3. Extracted Claims & Verification Matrix
${claims.length > 0 ? claims.map((c, i) => `### [C${i + 1}] ${c.claim}
- **Status:** ${c.verificationStatus || "UNVERIFIED"} | **Epistemic:** ${c.epistemicLabel || "UNKNOWN"}
- **Reliability:** ${(c.reliability * 100).toFixed(0)}% | Corroborations: ${c.corroboration}
- **Published:** ${c.publishedAt || "unknown/unverified"}
- **Source:** ${c.source}${c.sourceUrl ? ` (${c.sourceUrl})` : ""}
${c.evidence ? `> "${c.evidence}"` : ""}
`).join("\n") : "_No claims extracted yet._"}

---

## 4. Contradiction Resolution
${contradictions.length > 0 ? contradictions.map((cnt) => `- **Topic:** ${cnt.topic} (${cnt.severity})
  - *Claim A:* ${cnt.claimA}
  - *Claim B:* ${cnt.claimB}
  - *Resolution (${cnt.resolution}):* ${cnt.resolutionExplanation}
`).join("\n") : "_No contradictions detected._"}
`;
  };

  const handleCopyMarkdown = () => {
    navigator.clipboard.writeText(generateMarkdownReport());
    setExportCopied(true);
    setTimeout(() => setExportCopied(false), 2000);
  };

  const handleDownloadReport = () => {
    const blob = new Blob([generateMarkdownReport()], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `myraa-research-${Date.now()}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const filteredClaims = useMemo(() => {
    let list = claims;
    if (claimFilter === "facts") {
      list = list.filter((c) => c.epistemicLabel === "FACT");
    } else if (claimFilter === "inferences") {
      list = list.filter((c) => c.epistemicLabel === "INFERENCE");
    } else if (claimFilter === "contradictions") {
      list = list.filter((c) => c.hasContradiction);
    } else if (claimFilter === "verified") {
      list = list.filter(
        (c) =>
          c.verificationStatus === "VERIFIED_CONCLUSION" ||
          c.verificationStatus === "CORROBORATED"
      );
    }

    if (claimSearch.trim()) {
      const q = claimSearch.toLowerCase();
      list = list.filter(
        (c) =>
          c.claim.toLowerCase().includes(q) ||
          c.source.toLowerCase().includes(q) ||
          (c.evidence && c.evidence.toLowerCase().includes(q))
      );
    }
    return list;
  }, [claims, claimFilter, claimSearch]);

  const scopedProposals = useMemo(() => {
    return proposals.filter((p) => {
      const proj = p.projectId || p.proposedMemory?.projectId || "";
      if (selectedProjectId && proj.toLowerCase() !== selectedProjectId.toLowerCase()) {
        return false;
      }
      const st = getProposalDisplayStatus(p);
      if (proposalFilter !== "all" && st !== proposalFilter) {
        return false;
      }
      return true;
    });
  }, [proposals, selectedProjectId, proposalFilter]);

  const pendingProposalCount = useMemo(
    () =>
      proposals.filter((p) => {
        const proj = p.projectId || p.proposedMemory?.projectId || "";
        if (selectedProjectId && proj.toLowerCase() !== selectedProjectId.toLowerCase()) {
          return false;
        }
        return getProposalDisplayStatus(p) === "pending_approval";
      }).length,
    [proposals, selectedProjectId]
  );

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          <motion.div
            key="research-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm z-40 transition-opacity"
            data-testid="research-backdrop"
          />

          <motion.div
            key="research-workspace-modal"
            initial={{ opacity: 0, scale: 0.98, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98, y: 10 }}
            transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
            className="fixed inset-3 sm:inset-6 md:inset-8 z-50 rounded-2xl neural-glass-panel border border-[#38bdf8]/20 dark:border-white/10 text-slate-900 dark:text-slate-100 backdrop-blur-3xl flex flex-col overflow-hidden shadow-2xl max-w-7xl mx-auto"
            data-testid="research-workspace-panel"
          >
            {/* 1. TOP HEADER */}
            <div className="px-6 py-4 border-b border-[#38bdf8]/15 dark:border-white/5 flex flex-wrap items-center justify-between gap-3 shrink-0 bg-white/50 dark:bg-[#111722]/50 backdrop-blur-md">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-sky-500/20 via-cyan-400/20 to-blue-600/10 border border-[#38bdf8]/40 flex items-center justify-center text-sky-600 dark:text-sky-400 shadow-sm">
                  <Globe className="w-5 h-5 pointer-events-none" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-base font-semibold tracking-wide text-slate-900 dark:text-white">
                      MYRAA Research
                    </h2>
                    <span className="px-2 py-0.5 text-[10px] font-mono tracking-wider font-semibold rounded-full bg-cyan-50 dark:bg-cyan-950/60 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-800/50">
                      GOVERNED EPISTEMIC WORKSPACE
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-400 font-normal">
                    Authenticated web exploration, source credibility, freshness tracking &amp; human memory approval
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* Project Isolation Scope Selector */}
                <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white/80 dark:bg-slate-900/80 text-xs">
                  <FolderGit2 className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                  <select
                    value={selectedProjectId}
                    onChange={(e) => {
                      const nextProj = e.target.value;
                      setSelectedProjectId(nextProj);
                      if (query.trim()) checkTopicFreshness(query, nextProj);
                    }}
                    data-testid="research-project-select"
                    aria-label="Project scope"
                    className="bg-transparent text-xs font-medium text-slate-800 dark:text-slate-200 focus:outline-none cursor-pointer"
                  >
                    <option value="">Owner Global Scope</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.name}>
                        Project: {p.name}
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  onClick={handleResetSession}
                  className="p-2 rounded-xl text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition cursor-pointer"
                  title="Reset Research Session"
                  data-testid="research-reset-btn"
                >
                  <RotateCcw className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  onClick={() => setIsExporting(true)}
                  className="px-3 py-1.5 rounded-xl border border-sky-200 dark:border-sky-800/50 bg-sky-50 dark:bg-sky-950/40 hover:bg-sky-100 text-sky-700 dark:text-sky-300 text-xs font-medium flex items-center gap-1.5 transition cursor-pointer shadow-sm"
                  title="Export Research Dossier"
                  data-testid="research-export-btn"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Export Dossier</span>
                </button>

                <button
                  type="button"
                  onClick={onClose}
                  className="p-2 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800/60 transition cursor-pointer"
                  data-testid="research-close-btn"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* 2. DISCOVERY SEARCH & BANNERS */}
            <div className="p-5 border-b border-[#38bdf8]/15 dark:border-white/5 bg-white/40 dark:bg-[#0c121d]/40 backdrop-blur-sm space-y-3">
              {errorBanner && (
                <div
                  data-testid="research-error-banner"
                  className="px-4 py-2.5 rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 text-xs flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-2">
                    <ShieldAlert className="w-4 h-4 shrink-0 text-rose-600" />
                    <span>{errorBanner}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setErrorBanner(null)}
                    className="text-rose-600 hover:text-rose-800 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {noticeBanner && (
                <div
                  data-testid="research-notice-banner"
                  className="px-4 py-2.5 rounded-xl border border-sky-300 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/40 text-sky-900 dark:text-sky-200 text-xs flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 shrink-0 text-sky-600" />
                    <span>{noticeBanner}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setNoticeBanner(null)}
                    className="text-sky-600 hover:text-sky-800 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              <form onSubmit={handleStartResearch} className="space-y-3">
                <div className="relative flex items-center">
                  <Search className="w-5 h-5 absolute left-4 text-sky-500 dark:text-sky-400 pointer-events-none" />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Explore a topic, technology, architecture, or claim..."
                    className="w-full pl-12 pr-44 py-3 rounded-xl border border-[#38bdf8]/30 dark:border-slate-800 bg-white/90 dark:bg-slate-900/80 text-slate-900 dark:text-slate-100 placeholder-slate-500 dark:placeholder-slate-400 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500/40 focus:border-sky-500 transition shadow-inner"
                    data-testid="research-search-input"
                  />
                  <div className="absolute right-2 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setShowFilters(!showFilters)}
                      className={`p-2 rounded-lg border text-xs transition cursor-pointer ${
                        showFilters
                          ? "bg-sky-100 dark:bg-sky-900/60 border-sky-300 dark:border-sky-700 text-sky-700 dark:text-sky-300"
                          : "bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400"
                      }`}
                      title="Toggle Search Options"
                      data-testid="research-filters-toggle"
                    >
                      <Sliders className="w-3.5 h-3.5" />
                    </button>

                    <button
                      type="submit"
                      disabled={isSearching}
                      className="px-4 py-2 rounded-lg bg-gradient-to-r from-sky-500 to-cyan-500 hover:from-sky-600 hover:to-cyan-600 text-white font-semibold text-xs tracking-wide transition flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shadow-md shadow-sky-500/20"
                      data-testid="research-submit-btn"
                    >
                      {isSearching ? (
                        <>
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          <span>RESEARCHING...</span>
                        </>
                      ) : (
                        <>
                          <Sparkles className="w-3.5 h-3.5" />
                          <span>Start Research</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {showFilters && (
                  <div className="p-3.5 rounded-xl border border-sky-100 dark:border-sky-900/40 bg-sky-50/50 dark:bg-sky-950/20 flex flex-wrap items-center gap-4 text-xs text-slate-600 dark:text-slate-300">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-slate-700 dark:text-slate-200">Max Sources:</span>
                      {[5, 8, 10].map((num) => (
                        <button
                          key={num}
                          type="button"
                          onClick={() => setMaxSources(num)}
                          className={`px-2.5 py-1 rounded-md font-mono text-[11px] cursor-pointer ${
                            maxSources === num
                              ? "bg-sky-600 text-white font-bold"
                              : "bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300"
                          }`}
                        >
                          {num}
                        </button>
                      ))}
                    </div>

                    <label className="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={requireOfficial}
                        onChange={(e) => setRequireOfficial(e.target.checked)}
                        className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                      />
                      <span>Official Documentation Only</span>
                    </label>

                    <label className="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={allowRefinement}
                        onChange={(e) => setAllowRefinement(e.target.checked)}
                        className="rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                      />
                      <span>Epistemic Contradiction Resolution</span>
                    </label>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400 flex items-center gap-1 mr-1">
                      <BookOpen className="w-3 h-3 text-sky-600 dark:text-sky-500" />
                      Suggested:
                    </span>
                    {QUICK_TOPICS.map((topic) => (
                      <button
                        key={topic}
                        type="button"
                        onClick={(ev) => handleStartResearch(ev, topic)}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-medium bg-sky-50/70 hover:bg-sky-100/80 dark:bg-slate-800/80 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-300 border border-sky-200/70 dark:border-slate-700/80 hover:border-sky-400 transition cursor-pointer"
                      >
                        {topic}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-2 text-[11px] font-mono text-slate-600 dark:text-slate-400 font-medium">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        errorBanner ? "bg-rose-500" : isSearching ? "bg-amber-500 animate-pulse" : "bg-emerald-500"
                      }`}
                    />
                    <span data-testid="research-status-text">STATUS: {statusText}</span>
                  </div>
                </div>
              </form>

              {/* Freshness & Read-Only Re-Verification Bar */}
              <div
                data-testid="research-freshness-bar"
                className="px-3.5 py-2 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/70 dark:bg-[#111722]/70 flex flex-wrap items-center justify-between gap-2 text-[11px]"
              >
                <div className="flex flex-wrap items-center gap-2 text-slate-700 dark:text-slate-300">
                  <Clock className="w-3.5 h-3.5 text-sky-500 shrink-0" />
                  <span className="font-semibold">Knowledge Freshness:</span>
                  {freshnessReport ? (
                    <>
                      <span
                        data-testid="freshness-status-badge"
                        className={`px-2 py-0.5 rounded font-mono text-[10px] font-semibold ${
                          freshnessReport.isContradicted
                            ? "bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300"
                            : freshnessReport.status === "stale"
                              ? "bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300"
                              : freshnessReport.status === "fresh" || freshnessReport.status === "recent"
                                ? "bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300"
                                : "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400"
                        }`}
                      >
                        {freshnessReport.isContradicted
                          ? "CONTRADICTED"
                          : freshnessReport.status.toUpperCase()}
                      </span>
                      {freshnessReport.ageDays >= 0 && (
                        <span className="font-mono text-slate-500">
                          {freshnessReport.ageDays}d old
                        </span>
                      )}
                      {typeof freshnessReport.staleCount === "number" && freshnessReport.staleCount > 0 && (
                        <span className="text-amber-700 dark:text-amber-400 font-medium">
                          {freshnessReport.staleCount} stale (&ge;30d)
                        </span>
                      )}
                      {typeof freshnessReport.contradictedCount === "number" &&
                        freshnessReport.contradictedCount > 0 && (
                          <span className="text-rose-700 dark:text-rose-400 font-medium">
                            {freshnessReport.contradictedCount} contradicted
                          </span>
                        )}
                    </>
                  ) : (
                    <span className="text-slate-500">
                      Run a query or click Check Freshness to inspect stored claims (30d threshold).
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={isCheckingFreshness || !query.trim()}
                    onClick={() => checkTopicFreshness(query)}
                    data-testid="research-check-freshness-btn"
                    className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 text-[11px] font-medium text-slate-700 dark:text-slate-200 disabled:opacity-50 cursor-pointer flex items-center gap-1"
                  >
                    <RefreshCw className={`w-3 h-3 ${isCheckingFreshness ? "animate-spin" : ""}`} />
                    <span>Check Freshness</span>
                  </button>

                  <button
                    type="button"
                    disabled={isReverifying}
                    onClick={handleRunReverification}
                    data-testid="research-reverify-btn"
                    title="Scans stale (>=30d) or contradicted claims read-only and queues governed proposals in GoverningMemoryGate without auto-saving."
                    className="px-2.5 py-1 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 text-[11px] font-semibold text-amber-800 dark:text-amber-300 disabled:opacity-50 cursor-pointer flex items-center gap-1"
                  >
                    <ShieldCheck className="w-3 h-3" />
                    <span>{isReverifying ? "Scanning..." : "Propose Re-Verification"}</span>
                  </button>
                </div>
              </div>
            </div>

            {/* 3. AUTHENTIC METRICS DASHBOARD */}
            <div className="px-6 py-4 border-b border-[#38bdf8]/15 dark:border-white/5 bg-slate-50/50 dark:bg-[#0e1420]/50 shrink-0">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3" data-testid="research-metrics-grid">
                <div className="p-3.5 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-[#111722]/80 flex flex-col justify-between shadow-sm">
                  <span className="text-[10px] font-mono font-semibold tracking-wider text-slate-600 dark:text-slate-400 uppercase">
                    Sources
                  </span>
                  <div className="text-2xl font-bold font-mono text-slate-900 dark:text-white mt-1 flex items-baseline gap-1">
                    <span data-testid="metric-sources-count">{metrics.sources}</span>
                    <span className="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">fetched</span>
                  </div>
                </div>

                <div className="p-3.5 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-[#111722]/80 flex flex-col justify-between shadow-sm">
                  <span className="text-[10px] font-mono font-semibold tracking-wider text-slate-600 dark:text-slate-400 uppercase">
                    Claims
                  </span>
                  <div className="text-2xl font-bold font-mono text-sky-700 dark:text-sky-400 mt-1 flex items-baseline gap-1">
                    <span data-testid="metric-claims-count">{metrics.claims}</span>
                    <span className="text-[10px] font-medium text-slate-600 dark:text-slate-400">extracted</span>
                  </div>
                </div>

                <div className="p-3.5 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-[#111722]/80 flex flex-col justify-between shadow-sm">
                  <span className="text-[10px] font-mono font-semibold tracking-wider text-slate-600 dark:text-slate-400 uppercase">
                    Cross-Check
                  </span>
                  <div className="text-2xl font-bold font-mono mt-1 flex items-center gap-1.5">
                    <CheckCircle2
                      className={`w-5 h-5 ${
                        metrics.crossCheck ? "text-emerald-600 dark:text-emerald-500" : "text-slate-400"
                      }`}
                    />
                    <span
                      className={`text-xs font-semibold ${
                        metrics.crossCheck ? "text-emerald-700 dark:text-emerald-400" : "text-slate-500"
                      }`}
                    >
                      {metrics.crossCheck ? "ACTIVE" : "IDLE"}
                    </span>
                  </div>
                </div>

                <div className="p-3.5 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-[#111722]/80 flex flex-col justify-between shadow-sm">
                  <span className="text-[10px] font-mono font-semibold tracking-wider text-slate-500 dark:text-slate-400 uppercase">
                    Contradictions
                  </span>
                  <div className="text-2xl font-bold font-mono text-amber-600 dark:text-amber-400 mt-1 flex items-baseline gap-1">
                    <span data-testid="metric-contradictions-count">{metrics.contradictions}</span>
                    <span className="text-[10px] font-normal text-amber-600 dark:text-amber-400">detected</span>
                  </div>
                </div>

                <div className="p-3.5 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-[#111722]/80 flex flex-col justify-between col-span-2 sm:col-span-1 shadow-sm">
                  <span className="text-[10px] font-mono font-semibold tracking-wider text-slate-500 dark:text-slate-400 uppercase">
                    Citations
                  </span>
                  <div className="text-2xl font-bold font-mono text-violet-600 dark:text-violet-400 mt-1 flex items-baseline gap-1">
                    <span data-testid="metric-citations-count">{metrics.citations}</span>
                    <span className="text-[10px] font-normal text-slate-500 dark:text-slate-400">linked</span>
                  </div>
                </div>
              </div>
            </div>

            {/* 4. WORKSPACE NAVIGATION TABS */}
            <div className="px-6 border-b border-[#38bdf8]/15 dark:border-white/5 bg-white/60 dark:bg-[#111722]/60 shrink-0 flex items-center justify-between overflow-x-auto">
              <div className="flex space-x-1" role="tablist">
                {[
                  { id: "summary" as TabType, label: "Overview & Summary", icon: FileText, testId: "tab-summary" },
                  { id: "claims" as TabType, label: `Claims (${claims.length})`, icon: ListChecks, testId: "tab-claims" },
                  { id: "sources" as TabType, label: `Sources (${sources.length})`, icon: Layers, testId: "tab-sources" },
                  {
                    id: "proposals" as TabType,
                    label: `Memory Proposals (${pendingProposalCount} pending)`,
                    icon: ShieldCheck,
                    testId: "tab-proposals",
                  },
                  { id: "history" as TabType, label: "Session History", icon: History, testId: "tab-history" },
                  { id: "saved" as TabType, label: `Bookmarks (${savedClaims.length})`, icon: Bookmark, testId: "tab-saved" },
                ].map((t) => {
                  const Icon = t.icon;
                  const isActive = activeTab === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setActiveTab(t.id)}
                      data-testid={t.testId}
                      className={`px-3.5 py-3 text-xs font-semibold border-b-2 flex items-center gap-2 transition cursor-pointer whitespace-nowrap ${
                        isActive
                          ? "border-sky-500 text-sky-700 dark:text-sky-400 bg-sky-50/70 dark:bg-sky-950/20 font-bold"
                          : "border-transparent text-slate-600 hover:text-slate-900 dark:hover:text-slate-200 hover:border-slate-300 font-medium"
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                      <span>{t.label}</span>
                    </button>
                  );
                })}
              </div>

              <div className="hidden xl:flex items-center gap-1.5 text-[10px] font-mono text-emerald-600 dark:text-emerald-400 whitespace-nowrap ml-4">
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Human-Governed Memory &amp; SSRF Guard Active</span>
              </div>
            </div>

            {/* 5. TAB CONTENT BODY */}
            <div className="flex-1 overflow-y-auto p-6 space-y-6 bg-slate-50/30 dark:bg-slate-950/20">
              {/* TAB 1: OVERVIEW & SYNTHESIS */}
              {activeTab === "summary" && (
                <div className="space-y-6" data-testid="tab-content-summary">
                  {!hasSearched && !summaryText ? (
                    <div
                      data-testid="research-empty-state"
                      className="p-10 text-center border border-dashed border-sky-200 dark:border-slate-800 rounded-2xl bg-white/60 dark:bg-[#111722]/60 space-y-3"
                    >
                      <Globe className="w-9 h-9 text-sky-500 mx-auto opacity-75" />
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                        No Active Research Session
                      </h3>
                      <p className="text-xs text-slate-600 dark:text-slate-400 max-w-lg mx-auto">
                        Enter a question above and click <strong>Start Research</strong> to run live authenticated multi-source extraction, reliability scoring, contradiction detection, and freshness inspection. Verified claims can then be proposed for explicit human memory approval.
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="p-5 rounded-2xl border border-sky-200/80 dark:border-sky-900/40 bg-white/90 dark:bg-[#111722]/90 shadow-sm space-y-3">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-sky-700 dark:text-sky-300">
                            <Sparkles className="w-4 h-4 text-sky-500" />
                            <h3 className="text-sm font-semibold tracking-wide">
                              AI Epistemic Synthesis
                            </h3>
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={isProposingMemory || claims.length === 0}
                              onClick={() => handleProposeClaimsToMemory()}
                              data-testid="propose-all-memory-btn"
                              className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                            >
                              <Send className="w-3.5 h-3.5" />
                              <span>{isProposingMemory ? "Proposing..." : "Propose Verified to Memory"}</span>
                            </button>
                            <button
                              type="button"
                              onClick={handleCopyMarkdown}
                              className="px-2.5 py-1 rounded-lg text-xs font-medium text-slate-500 hover:text-sky-600 hover:bg-sky-50 dark:hover:bg-slate-800 transition flex items-center gap-1 cursor-pointer"
                            >
                              {exportCopied ? (
                                <>
                                  <Check className="w-3.5 h-3.5 text-emerald-500" />
                                  <span className="text-emerald-600 text-[11px]">Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3.5 h-3.5" />
                                  <span className="text-[11px]">Copy Markdown</span>
                                </>
                              )}
                            </button>
                          </div>
                        </div>

                        <p data-testid="research-summary-text" className="text-sm text-slate-700 dark:text-slate-200 leading-relaxed font-sans">
                          {summaryText}
                        </p>

                        <div className="pt-2 border-t border-slate-100 dark:border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-500">
                          <span>
                            Query: <strong className="text-slate-700 dark:text-slate-300">{query}</strong>
                          </span>
                          {synthesisConfidence && (
                            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                              Confidence: {synthesisConfidence.label}
                              {typeof synthesisConfidence.score === "number"
                                ? ` (${(synthesisConfidence.score * 100).toFixed(0)}%)`
                                : ""}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Key Findings */}
                      <div className="p-5 rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-[#111722]/80 shadow-sm space-y-3">
                        <div className="flex items-center gap-2 text-slate-900 dark:text-white">
                          <BookOpen className="w-4 h-4 text-sky-500" />
                          <h3 className="text-sm font-semibold">Key Empirical Findings ({keyFindings.length})</h3>
                        </div>
                        {keyFindings.length === 0 ? (
                          <p className="text-xs text-slate-500">No empirical findings synthesized for this session.</p>
                        ) : (
                          <div className="space-y-2.5">
                            {keyFindings.map((kf, i) => (
                              <div
                                key={i}
                                className="p-3.5 rounded-xl border border-slate-200/70 dark:border-slate-800/70 bg-slate-50/70 dark:bg-[#0c121d]/60 flex items-start gap-3"
                              >
                                <span className="w-5 h-5 rounded-full bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-300 flex items-center justify-center font-mono font-bold text-xs shrink-0 mt-0.5">
                                  {i + 1}
                                </span>
                                <div className="space-y-1 flex-1">
                                  <p className="text-xs font-medium text-slate-800 dark:text-slate-200 leading-relaxed">
                                    {kf.finding}
                                  </p>
                                  <div className="text-[10px] font-mono text-slate-500">
                                    Citation: {kf.citationSummary}
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Contradictions Panel */}
                      <div
                        data-testid="research-contradictions-panel"
                        className="p-5 rounded-2xl border border-amber-200/80 dark:border-amber-900/40 bg-white/80 dark:bg-[#111722]/80 shadow-sm space-y-3"
                      >
                        <div className="flex items-center gap-2 text-amber-700 dark:text-amber-300">
                          <AlertTriangle className="w-4 h-4 text-amber-500" />
                          <h3 className="text-sm font-semibold">Contradictions &amp; Resolution ({contradictions.length})</h3>
                        </div>
                        {contradictions.length === 0 ? (
                          <p className="text-xs text-slate-500">No inter-source contradictions detected.</p>
                        ) : (
                          <div className="space-y-2.5">
                            {contradictions.map((cnt) => (
                              <div
                                key={cnt.id}
                                className="p-3.5 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/50 dark:bg-amber-950/20 space-y-1.5 text-xs"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-semibold text-slate-900 dark:text-white">{cnt.topic}</span>
                                  <span className="px-2 py-0.5 rounded font-mono text-[10px] font-bold bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200">
                                    {cnt.severity} • {cnt.resolution}
                                  </span>
                                </div>
                                <p className="text-slate-700 dark:text-slate-300">
                                  <strong>Claim A:</strong> {cnt.claimA}
                                </p>
                                <p className="text-slate-700 dark:text-slate-300">
                                  <strong>Claim B:</strong> {cnt.claimB}
                                </p>
                                {cnt.resolutionExplanation && (
                                  <p className="text-[11px] text-slate-500 italic">{cnt.resolutionExplanation}</p>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Citations Matrix */}
                      <div
                        data-testid="research-citations-panel"
                        className="p-5 rounded-2xl border border-violet-200/70 dark:border-violet-900/40 bg-white/80 dark:bg-[#111722]/80 shadow-sm space-y-3"
                      >
                        <div className="flex items-center gap-2 text-violet-700 dark:text-violet-300">
                          <LinkIcon className="w-4 h-4 text-violet-500" />
                          <h3 className="text-sm font-semibold">Grounded Citations ({citations.length})</h3>
                        </div>
                        {citations.length === 0 ? (
                          <p className="text-xs text-slate-500">No session citations recorded.</p>
                        ) : (
                          <div className="space-y-2">
                            {citations.map((cit, idx) => (
                              <div
                                key={`${cit.claimId}_${idx}`}
                                className="p-3 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0c121d]/70 text-xs flex flex-wrap items-center justify-between gap-2"
                              >
                                <div className="space-y-0.5 max-w-2xl">
                                  <div className="font-medium text-slate-900 dark:text-white">
                                    [{cit.citationId || idx + 1}] {cit.sourceTitle}
                                  </div>
                                  <div className="text-[11px] text-slate-600 dark:text-slate-400">
                                    {cit.claim}
                                  </div>
                                </div>
                                <div className="flex items-center gap-2 text-[10px] font-mono">
                                  <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
                                    Rel {(cit.reliability * 100).toFixed(0)}%
                                  </span>
                                  {cit.publishedAt && (
                                    <span className="text-slate-500">{cit.publishedAt}</span>
                                  )}
                                  {cit.sourceUrl && (
                                    <a
                                      href={cit.sourceUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="text-sky-600 hover:underline flex items-center gap-1 max-w-xs"
                                    >
                                      <span className="truncate">{cit.sourceUrl}</span>
                                      <LinkIcon className="w-3 h-3 shrink-0" />
                                    </a>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* TAB 2: CLAIMS & EVIDENCE */}
              {activeTab === "claims" && (
                <div className="space-y-4" data-testid="tab-content-claims">
                  <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/70 dark:bg-[#111722]/70">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {[
                        { id: "all", label: "All Claims" },
                        { id: "verified", label: "Verified / Corroborated" },
                        { id: "facts", label: "Facts" },
                        { id: "inferences", label: "Inferences" },
                        { id: "contradictions", label: "Contradictions" },
                      ].map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => setClaimFilter(f.id)}
                          className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition ${
                            claimFilter === f.id
                              ? "bg-sky-500 text-white font-semibold"
                              : "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-200"
                          }`}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>

                    <div className="flex items-center gap-2">
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-slate-400" />
                        <input
                          type="text"
                          value={claimSearch}
                          onChange={(e) => setClaimSearch(e.target.value)}
                          placeholder="Filter claims..."
                          className="pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:border-sky-500"
                        />
                      </div>
                      <button
                        type="button"
                        disabled={isProposingMemory || claims.length === 0}
                        onClick={() => handleProposeClaimsToMemory()}
                        data-testid="claims-propose-all-btn"
                        className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-40 flex items-center gap-1"
                      >
                        <Send className="w-3 h-3" />
                        <span>Propose Eligible to Memory</span>
                      </button>
                    </div>
                  </div>

                  {filteredClaims.length === 0 ? (
                    <div className="p-8 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-xl text-xs text-slate-500">
                      No claims extracted for this filter or session yet.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {filteredClaims.map((item, idx) => {
                        const isSaved = savedClaims.some((c) => c.id === item.id);
                        const eligible = isClaimEligibleForMemory(item);
                        return (
                          <div
                            key={item.id}
                            data-testid={`claim-card-${item.id}`}
                            className="p-4 rounded-xl border border-slate-200/80 dark:border-slate-800/80 bg-white/90 dark:bg-[#111722]/90 space-y-2.5 shadow-sm"
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="flex items-start gap-2.5">
                                <span className="text-xs font-mono font-bold text-sky-600 dark:text-sky-400 mt-0.5">
                                  [C{idx + 1}]
                                </span>
                                <div className="space-y-1">
                                  <p className="text-xs font-medium text-slate-900 dark:text-white leading-relaxed">
                                    {item.claim}
                                  </p>
                                  {item.evidence && (
                                    <p className="text-[11px] text-slate-600 dark:text-slate-400 italic border-l-2 border-sky-300 pl-2">
                                      Evidence: &ldquo;{item.evidence}&rdquo;
                                    </p>
                                  )}
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                {item.hasContradiction && (
                                  <span className="px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-400 border border-amber-200 dark:border-amber-800 flex items-center gap-1">
                                    <AlertTriangle className="w-3 h-3" />
                                    <span>Contradiction</span>
                                  </span>
                                )}

                                <button
                                  type="button"
                                  disabled={!eligible || isProposingMemory}
                                  onClick={() => handleProposeClaimsToMemory(item.id)}
                                  data-testid={`propose-claim-btn-${item.id}`}
                                  title={
                                    eligible
                                      ? "Submit claim as pending_approval proposal to GoverningMemoryGate"
                                      : "Only VERIFIED_CONCLUSION / CORROBORATED claims (>=70% reliability, no unresolved contradiction) can be proposed"
                                  }
                                  className="px-2.5 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800 text-[11px] font-semibold disabled:opacity-40 cursor-pointer flex items-center gap-1"
                                >
                                  <Send className="w-3 h-3" />
                                  <span>{eligible ? "Propose to Memory" : "Ineligible"}</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={() => toggleBookmark(item)}
                                  className={`p-1.5 rounded-lg border text-xs transition cursor-pointer ${
                                    isSaved
                                      ? "bg-amber-50 dark:bg-amber-950/60 border-amber-300 text-amber-600"
                                      : "bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-400 hover:text-amber-500"
                                  }`}
                                  title={isSaved ? "Remove Bookmark" : "Save Claim"}
                                >
                                  {isSaved ? <BookmarkCheck className="w-4 h-4" /> : <Bookmark className="w-4 h-4" />}
                                </button>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800/80 text-[10px] font-mono text-slate-500">
                              <div className="flex flex-wrap items-center gap-2">
                                <FileText className="w-3.5 h-3.5 text-sky-500" />
                                {item.sourceUrl ? (
                                  <a
                                    href={item.sourceUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="font-semibold text-sky-700 dark:text-sky-300 hover:underline"
                                  >
                                    {item.source}
                                  </a>
                                ) : (
                                  <span className="font-semibold text-slate-700 dark:text-slate-300">{item.source}</span>
                                )}
                                <span className="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-[9px]">
                                  {item.sourceType}
                                </span>
                                {item.publishedAt && <span>Published: {item.publishedAt}</span>}
                              </div>

                              <div className="flex items-center gap-2">
                                <span>
                                  Reliability: <strong>{(item.reliability * 100).toFixed(0)}%</strong>
                                </span>
                                <span className="text-emerald-600 dark:text-emerald-400">
                                  Corroborations: {item.corroboration}
                                </span>
                                {item.verificationStatus && (
                                  <span className="px-1.5 py-0.5 rounded font-semibold bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                                    {item.verificationStatus}
                                  </span>
                                )}
                                {item.epistemicLabel && (
                                  <span className="px-1.5 py-0.5 rounded font-semibold bg-sky-50 dark:bg-sky-950 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800">
                                    {item.epistemicLabel}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* TAB 3: SOURCES & CITATIONS */}
              {activeTab === "sources" && (
                <div className="space-y-4" data-testid="tab-content-sources">
                  <div className="flex items-center justify-between text-xs text-slate-500">
                    <span>{sources.length} Fetched Sources &amp; {citations.length} Grounded Citations</span>
                    <span className="font-mono text-[10px] text-emerald-600">Zero-Trust Sanitized</span>
                  </div>

                  {sources.length === 0 ? (
                    <div className="p-8 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-xl text-xs text-slate-500">
                      No fetched sources yet. Run a research query to populate verified external sources.
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {sources.map((s) => (
                        <div
                          key={s.id}
                          data-testid={`source-card-${s.id}`}
                          className="p-4 rounded-xl border border-slate-200/80 dark:border-slate-800/80 bg-white/90 dark:bg-[#111722]/90 space-y-2 shadow-sm"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <h4 className="text-xs font-semibold text-slate-900 dark:text-white leading-tight">
                              {s.title}
                            </h4>
                            <a
                              href={s.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="p-1 text-slate-400 hover:text-sky-600 transition shrink-0"
                              title="Open external documentation"
                            >
                              <LinkIcon className="w-3.5 h-3.5" />
                            </a>
                          </div>

                          {s.snippet && (
                            <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-normal line-clamp-3">
                              {s.snippet}
                            </p>
                          )}

                          <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-500">
                            <span className="text-sky-600 dark:text-sky-400 font-medium">{s.domain || s.type}</span>
                            <div className="flex items-center gap-2">
                              {s.publishedAt && <span>Pub: {s.publishedAt}</span>}
                              {s.detectedVersion && <span>v{s.detectedVersion}</span>}
                              {s.isDuplicate && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">
                                  Syndicated/Dup
                                </span>
                              )}
                              <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-400">
                                Reliability: {(s.reliabilityScore * 100).toFixed(0)}%
                              </span>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* TAB 4: GOVERNED MEMORY PROPOSALS */}
              {activeTab === "proposals" && (
                <div className="space-y-4" data-testid="tab-content-proposals">
                  <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-[#111722]/80">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(
                        [
                          { id: "all", label: "All Proposals" },
                          { id: "pending_approval", label: "Pending Approval" },
                          { id: "approved", label: "Approved" },
                          { id: "rejected", label: "Rejected" },
                        ] as const
                      ).map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => setProposalFilter(f.id)}
                          data-testid={`proposal-filter-${f.id}`}
                          className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition ${
                            proposalFilter === f.id
                              ? "bg-sky-500 text-white font-semibold"
                              : "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-200"
                          }`}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={loadProposals}
                        data-testid="proposals-refresh-btn"
                        className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer flex items-center gap-1"
                      >
                        <RefreshCw className={`w-3 h-3 ${isLoadingProposals ? "animate-spin" : ""}`} />
                        <span>Refresh</span>
                      </button>
                    </div>
                  </div>

                  {scopedProposals.length === 0 ? (
                    <div
                      data-testid="proposals-empty-state"
                      className="p-8 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-xl text-xs text-slate-500"
                    >
                      No governed research-to-memory proposals match this filter.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {scopedProposals.map((prop) => {
                        const displayStatus = getProposalDisplayStatus(prop);
                        const pm = prop.proposedMemory || {};
                        const sa = pm.structuredAttributes || {};
                        const citUrl = sa.canonicalUrl || sa.sourceUrl || pm.sourceProvenance?.reference;
                        const isContradictedUpdate =
                          pm.verificationStatus === "contradicted" ||
                          Boolean(pm.relationships?.contradicts && pm.relationships.contradicts.length > 0);
                        const isBusy = busyProposalId === prop.id;

                        return (
                          <div
                            key={prop.id}
                            data-testid={`proposal-card-${prop.id}`}
                            data-proposal-status={displayStatus}
                            className="p-4 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/95 dark:bg-[#111722]/95 space-y-2.5 shadow-sm"
                          >
                            <div className="flex flex-wrap items-start justify-between gap-3">
                              <div className="space-y-1 max-w-3xl">
                                <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono">
                                  <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-bold text-slate-700 dark:text-slate-200">
                                    {prop.action}
                                  </span>
                                  {isContradictedUpdate && (
                                    <span className="px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 font-bold">
                                      MARK_CONTRADICTED
                                    </span>
                                  )}
                                  <span
                                    data-testid={`proposal-status-badge-${prop.id}`}
                                    className={`px-2 py-0.5 rounded font-bold uppercase ${
                                      displayStatus === "approved"
                                        ? "bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300"
                                        : displayStatus === "rejected"
                                          ? "bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300"
                                          : "bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-300"
                                    }`}
                                  >
                                    {displayStatus}
                                  </span>
                                  {(prop.projectId || pm.projectId) && (
                                    <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300">
                                      Project: {prop.projectId || pm.projectId}
                                    </span>
                                  )}
                                </div>
                                <p className="text-xs font-medium text-slate-900 dark:text-white leading-relaxed">
                                  {pm.text || pm.summary}
                                </p>
                                <p className="text-[11px] text-slate-500">{prop.reason}</p>
                              </div>

                              {displayStatus === "pending_approval" && (
                                <div className="flex items-center gap-2 shrink-0">
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => handleApproveProposal(prop)}
                                    data-testid={`proposal-approve-btn-${prop.id}`}
                                    className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                  >
                                    <Check className="w-3.5 h-3.5" />
                                    <span>Approve</span>
                                  </button>

                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => handleRejectProposal(prop)}
                                    data-testid={`proposal-reject-btn-${prop.id}`}
                                    className="px-3 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 text-xs font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                  >
                                    <Ban className="w-3.5 h-3.5" />
                                    <span>Reject</span>
                                  </button>
                                </div>
                              )}
                            </div>

                            <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-500">
                              <div className="flex flex-wrap items-center gap-3">
                                {citUrl && (
                                  <a
                                    href={citUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-sky-600 hover:underline truncate max-w-sm"
                                  >
                                    Citation: {citUrl}
                                  </a>
                                )}
                                {sa.publishedAt && <span>Published: {String(sa.publishedAt)}</span>}
                                {sa.contentHash && (
                                  <span>SHA-256: {String(sa.contentHash).slice(0, 12)}...</span>
                                )}
                              </div>
                              <span>Request ID: {prop.id.slice(0, 8)}...</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* TAB 5: SESSION HISTORY */}
              {activeTab === "history" && (
                <div className="space-y-4" data-testid="tab-content-history">
                  <div className="flex items-center justify-between text-xs text-slate-500">
                    <span>Authenticated Backend Research Sessions</span>
                    <button
                      type="button"
                      onClick={loadSessions}
                      className="px-2.5 py-1 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 text-[11px] font-medium transition cursor-pointer flex items-center gap-1"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Refresh History</span>
                    </button>
                  </div>

                  {isLoadingSessions ? (
                    <div className="p-8 text-center text-xs text-slate-400">Loading session history...</div>
                  ) : sessions.length === 0 ? (
                    <div className="p-8 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-xl space-y-2">
                      <History className="w-8 h-8 text-slate-400 mx-auto opacity-50" />
                      <p className="text-xs text-slate-500">No backend research sessions recorded yet.</p>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {sessions.map((sess) => (
                        <div
                          key={sess.sessionId}
                          className="p-3.5 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-[#111722]/80 flex items-center justify-between gap-4"
                        >
                          <div className="space-y-1">
                            <p className="text-xs font-semibold text-slate-900 dark:text-white">{sess.query}</p>
                            <div className="flex items-center gap-2 text-[10px] font-mono text-slate-500">
                              <span>Session: {sess.sessionId.slice(0, 8)}...</span>
                              <span>•</span>
                              <span>{sess.sourceCount ?? 0} sources / {sess.claimCount ?? 0} claims</span>
                              <span>•</span>
                              <span>{new Date(sess.startedAt).toLocaleString()}</span>
                            </div>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <span className="px-2 py-0.5 rounded font-mono text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950 text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">
                              {sess.status}
                            </span>
                            <button
                              type="button"
                              onClick={async () => {
                                await hydrateSessionDetails(sess.sessionId);
                                setHasSearched(true);
                                setActiveTab("claims");
                              }}
                              className="px-3 py-1.5 rounded-lg bg-sky-50 hover:bg-sky-100 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 text-xs font-medium transition cursor-pointer"
                            >
                              Inspect Session
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* TAB 6: BOOKMARKS */}
              {activeTab === "saved" && (
                <div className="space-y-4" data-testid="tab-content-saved">
                  <div className="flex items-center justify-between text-xs text-slate-500">
                    <span>{savedClaims.length} Local UI Bookmarks</span>
                    {savedClaims.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSavedClaims([])}
                        className="text-[11px] text-rose-500 hover:text-rose-700 transition cursor-pointer"
                      >
                        Clear All Bookmarks
                      </button>
                    )}
                  </div>

                  {savedClaims.length === 0 ? (
                    <div className="p-12 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl space-y-3">
                      <Bookmark className="w-8 h-8 text-slate-400 mx-auto opacity-50" />
                      <p className="text-xs text-slate-500">No claims bookmarked yet.</p>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {savedClaims.map((item, idx) => (
                        <div
                          key={item.id}
                          className="p-4 rounded-xl border border-sky-200/80 dark:border-sky-800/80 bg-white/90 dark:bg-[#111722]/90 space-y-2"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="flex items-start gap-2.5">
                              <span className="text-xs font-mono font-bold text-sky-600 dark:text-sky-400 mt-0.5">
                                [B{idx + 1}]
                              </span>
                              <p className="text-xs font-medium text-slate-900 dark:text-white leading-relaxed">
                                {item.claim}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => toggleBookmark(item)}
                              className="text-amber-500 hover:text-slate-400 p-1 cursor-pointer"
                              title="Remove Bookmark"
                            >
                              <BookmarkCheck className="w-4 h-4" />
                            </button>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 text-[10px] font-mono text-slate-500">
                            <span>Source: {item.source}</span>
                            <span className="text-emerald-600">Reliability: {(item.reliability * 100).toFixed(0)}%</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 6. BOTTOM FOOTER */}
            <div className="px-6 py-3 border-t border-[#38bdf8]/15 dark:border-white/5 bg-white/50 dark:bg-[#111722]/50 backdrop-blur-md flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 shrink-0">
              <div className="flex items-center gap-2 text-[11px] font-mono">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                <span>GOVERNED PIPELINE: RESEARCH &rarr; APPROVAL GATE &rarr; MEMORY + KG</span>
              </div>
              <div className="font-mono text-[11px]">
                No Automatic Writes • Explicit Operator Confirmation Required
              </div>
            </div>
          </motion.div>

          {/* EXPORT MODAL */}
          {isExporting && (
            <div className="fixed inset-0 z-60 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
              <div className="w-full max-w-xl rounded-2xl neural-glass-panel border border-[#38bdf8]/30 dark:border-white/10 bg-white/95 dark:bg-[#0c121d]/95 p-6 space-y-4 shadow-2xl text-slate-900 dark:text-white">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Download className="w-5 h-5 text-sky-500" />
                    <h3 className="text-sm font-semibold">Export Epistemic Research Dossier</h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => setIsExporting(false)}
                    className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-[11px] font-mono max-h-48 overflow-y-auto whitespace-pre-wrap text-slate-600 dark:text-slate-300">
                  {generateMarkdownReport()}
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={handleCopyMarkdown}
                    className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5 cursor-pointer"
                  >
                    {exportCopied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{exportCopied ? "Copied" : "Copy Markdown"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleDownloadReport}
                    className="px-4 py-2 rounded-xl bg-gradient-to-r from-sky-500 to-cyan-500 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download Dossier (.md)</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </AnimatePresence>
  );
}
