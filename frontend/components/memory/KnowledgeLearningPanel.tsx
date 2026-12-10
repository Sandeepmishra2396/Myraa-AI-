/**
 * MYRAA — KnowledgeLearningPanel (Phase 14.7)
 *
 * Unified frontend panel reusing MYRAA's canonical Phase 14 backend endpoints:
 *   - Explicit Prompt Learning & Temporary RAM-only Learning -> POST /api/brain/learn
 *   - Safe Document / File / URL Learning -> POST /api/knowledge/learn/{document,file,url}
 *   - Temporary Session RAM Inspector -> GET/DELETE /api/brain/temporary-learnings
 *   - Project-Scoped Adaptive Retrieval Verifier -> GET /api/memories/context?useAdaptive=true
 *
 * Security Invariants:
 *   - Never bypasses GoverningMemoryGate or simulates committed persistence on HTTP 202.
 *   - Never emits forbidden client trust fields (`approved`, `role`, `actorId`, `ownerId`, etc.).
 *   - Never stores temporary learning content inside canonical memory lists.
 */

import React, { useCallback, useEffect, useState } from "react";
import {
  FileText,
  Upload,
  Globe,
  Sparkles,
  Clock,
  Search,
  FolderGit2,
  AlertTriangle,
  CheckCircle2,
  Trash2,
  RefreshCw,
  ArrowRight,
  ShieldAlert,
} from "lucide-react";

export interface KnowledgeLearningPanelProps {
  getAuthHeaders?: () => Record<string, string>;
  onPendingCountChange?: (deltaOrRefresh?: number) => Promise<void> | void;
  onOpenPendingApprovals: () => void;
}

interface ProjectOption {
  id: string;
  name: string;
}

interface TemporaryItem {
  id: string;
  key?: string;
  category: string;
  content: string;
  createdAt?: string;
  expiresAt: string;
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Failed to read file"));
    reader.readAsText(file);
  });
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result || "");
      const idx = raw.indexOf(",");
      resolve(idx >= 0 ? raw.slice(idx + 1) : raw);
    };
    reader.onerror = () => reject(reader.error || new Error("Failed to read binary file"));
    reader.readAsDataURL(file);
  });
}

export const KnowledgeLearningPanel: React.FC<KnowledgeLearningPanelProps> = ({
  getAuthHeaders,
  onPendingCountChange,
  onOpenPendingApprovals,
}) => {
  const [subTab, setSubTab] = useState<"prompt" | "document" | "temporary" | "retrieval">("prompt");
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");

  // Prompt Learning state
  const [promptText, setPromptText] = useState("");
  const [promptTempOnly, setPromptTempOnly] = useState(false);
  const [promptSubmitting, setPromptSubmitting] = useState(false);
  const [promptResult, setPromptResult] = useState<any>(null);
  const [promptError, setPromptError] = useState<string | null>(null);

  // Document Ingestion state
  const [docSourceMode, setDocSourceMode] = useState<"upload" | "path" | "url">("upload");
  const [docName, setDocName] = useState("architecture_notes.md");
  const [docFormat, setDocFormat] = useState<"markdown" | "txt" | "code" | "pdf">("markdown");
  const [docContent, setDocContent] = useState("");
  const [docBase64, setDocBase64] = useState<string | null>(null);
  const [docFilePath, setDocFilePath] = useState("");
  const [docUrl, setDocUrl] = useState("");
  const [docTempOnly, setDocTempOnly] = useState(false);
  const [docSubmitting, setDocSubmitting] = useState(false);
  const [docResult, setDocResult] = useState<any>(null);
  const [docError, setDocError] = useState<string | null>(null);

  // Temporary RAM-only state
  const [tempItems, setTempItems] = useState<TemporaryItem[]>([]);
  const [tempLoading, setTempLoading] = useState(false);
  const [tempMessage, setTempMessage] = useState<string | null>(null);

  // Retrieval verification state
  const [retrievalQuery, setRetrievalQuery] = useState("");
  const [retrievalPolicy, setRetrievalPolicy] = useState<"strict_project_only" | "include_owner_global">(
    "strict_project_only",
  );
  const [retrievalLoading, setRetrievalLoading] = useState(false);
  const [retrievalResult, setRetrievalResult] = useState<any>(null);
  const [retrievalError, setRetrievalError] = useState<string | null>(null);

  const authHeaders = useCallback((): Record<string, string> => {
    return getAuthHeaders?.() ?? {};
  }, [getAuthHeaders]);

  const loadProjects = useCallback(async () => {
    try {
      const res = await fetch("/api/projects", {
        credentials: "same-origin",
        headers: authHeaders(),
      });
      if (res.ok) {
        const data = await res.json();
        const list = Array.isArray(data?.projects) ? data.projects : [];
        setProjects(
          list
            .filter((p: any) => p && typeof p.name === "string")
            .map((p: any) => ({ id: String(p.id || p.name), name: String(p.name) })),
        );
      }
    } catch {
      /* optional project list */
    }
  }, [authHeaders]);

  const loadTemporaryLearnings = useCallback(async () => {
    setTempLoading(true);
    try {
      const res = await fetch("/api/brain/temporary-learnings", {
        credentials: "same-origin",
        headers: authHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data?.temporaryLearnings)) {
        setTempItems(data.temporaryLearnings);
      }
    } catch {
      /* ignore temporary list fetch failure */
    } finally {
      setTempLoading(false);
    }
  }, [authHeaders]);

  useEffect(() => {
    loadProjects();
    loadTemporaryLearnings();
  }, [loadProjects, loadTemporaryLearnings]);

  const handleSubmitPrompt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!promptText.trim()) return;
    setPromptSubmitting(true);
    setPromptError(null);
    setPromptResult(null);

    try {
      const body: Record<string, any> = {
        utterance: promptText.trim(),
      };
      if (selectedProjectId) body.projectId = selectedProjectId;
      if (promptTempOnly) body.temporaryOnly = true;

      const res = await fetch("/api/brain/learn", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPromptError(data?.error || `Learning request rejected (HTTP ${res.status}).`);
        return;
      }

      setPromptResult({ statusCode: res.status, ...data });
      if (res.status === 202 || data?.status === "pending_approval") {
        await onPendingCountChange?.();
      }
      if (data?.status === "temporary_stored") {
        await loadTemporaryLearnings();
      }
    } catch (err: any) {
      setPromptError(err?.message || "Network error submitting learning request.");
    } finally {
      setPromptSubmitting(false);
    }
  };

  const handleFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setDocError(null);
    setDocName(file.name);
    const lower = file.name.toLowerCase();
    try {
      if (lower.endsWith(".pdf")) {
        setDocFormat("pdf");
        const b64 = await readFileAsBase64(file);
        setDocBase64(b64);
        setDocContent(`[PDF binary attached: ${file.name}, ${file.size} bytes]`);
      } else {
        setDocBase64(null);
        if (lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdx")) {
          setDocFormat("markdown");
        } else if (lower.endsWith(".txt")) {
          setDocFormat("txt");
        } else {
          setDocFormat("code");
        }
        const txt = await readFileAsText(file);
        setDocContent(txt);
      }
    } catch (err: any) {
      setDocError(err?.message || "Failed to read selected file.");
    }
  };

  const handleSubmitDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    setDocSubmitting(true);
    setDocError(null);
    setDocResult(null);

    try {
      let endpoint = "/api/knowledge/learn/document";
      const body: Record<string, any> = {};
      if (selectedProjectId) body.projectId = selectedProjectId;
      if (docTempOnly) body.temporaryOnly = true;

      if (docSourceMode === "path") {
        endpoint = "/api/knowledge/learn/file";
        body.path = docFilePath.trim();
      } else if (docSourceMode === "url") {
        endpoint = "/api/knowledge/learn/url";
        body.url = docUrl.trim();
      } else {
        body.documentName = docName.trim() || "document.md";
        body.format = docFormat;
        if (docFormat === "pdf" || docBase64) {
          body.contentBase64 = docBase64 || "";
        } else {
          body.content = docContent;
        }
      }

      const res = await fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setDocError(data?.error || `Document ingestion blocked/failed (HTTP ${res.status}).`);
        return;
      }

      setDocResult({ statusCode: res.status, ...data });
      if (res.status === 202 || data?.status === "pending_approval") {
        await onPendingCountChange?.();
      }
      if (data?.status === "temporary_stored") {
        await loadTemporaryLearnings();
      }
    } catch (err: any) {
      setDocError(err?.message || "Network error during document ingestion.");
    } finally {
      setDocSubmitting(false);
    }
  };

  const handleClearTemporary = async () => {
    setTempMessage(null);
    try {
      const res = await fetch("/api/brain/temporary-learnings", {
        method: "DELETE",
        credentials: "same-origin",
        headers: authHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setTempItems([]);
        setTempMessage(`Cleared ${data?.clearedCount ?? 0} volatile RAM item(s). Zero disk writes.`);
      }
    } catch (err: any) {
      setTempMessage(err?.message || "Failed to clear temporary session memory.");
    }
  };

  const handleRunRetrievalTest = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setRetrievalLoading(true);
    setRetrievalError(null);
    setRetrievalResult(null);
    try {
      const qs = new URLSearchParams({
        useAdaptive: "true",
        includeTemporary: "true",
        q: retrievalQuery.trim() || "preferences decisions architecture rules",
        maxChars: "4000",
      });
      if (selectedProjectId) {
        qs.set("projectId", selectedProjectId);
        qs.set("projectInclusionPolicy", retrievalPolicy);
      }
      const res = await fetch(`/api/memories/context?${qs.toString()}`, {
        method: "GET",
        credentials: "same-origin",
        headers: authHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRetrievalError(data?.error || `Retrieval failed (HTTP ${res.status}).`);
        return;
      }
      setRetrievalResult(data);
    } catch (err: any) {
      setRetrievalError(err?.message || "Network error retrieving Brain context.");
    } finally {
      setRetrievalLoading(false);
    }
  };

  return (
    <div data-testid="knowledge-learning-panel" className="space-y-4 text-xs">
      {/* Scope Bar + Mode Selector */}
      <div className="rounded-2xl border border-sky-300/30 dark:border-slate-700 bg-white/60 dark:bg-slate-900/50 p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              data-testid="learn-subtab-prompt"
              onClick={() => setSubTab("prompt")}
              className={`px-2.5 py-1 rounded-xl font-mono text-[11px] flex items-center gap-1 cursor-pointer transition ${
                subTab === "prompt"
                  ? "bg-sky-600 text-white font-semibold"
                  : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
              }`}
            >
              <Sparkles size={12} />
              <span>Prompt Learn</span>
            </button>
            <button
              type="button"
              data-testid="learn-subtab-document"
              onClick={() => setSubTab("document")}
              className={`px-2.5 py-1 rounded-xl font-mono text-[11px] flex items-center gap-1 cursor-pointer transition ${
                subTab === "document"
                  ? "bg-sky-600 text-white font-semibold"
                  : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
              }`}
            >
              <FileText size={12} />
              <span>Document Ingest</span>
            </button>
            <button
              type="button"
              data-testid="learn-subtab-temporary"
              onClick={() => {
                setSubTab("temporary");
                loadTemporaryLearnings();
              }}
              className={`px-2.5 py-1 rounded-xl font-mono text-[11px] flex items-center gap-1 cursor-pointer transition ${
                subTab === "temporary"
                  ? "bg-amber-600 text-white font-semibold"
                  : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
              }`}
            >
              <Clock size={12} />
              <span>RAM Temp ({tempItems.length})</span>
            </button>
            <button
              type="button"
              data-testid="learn-subtab-retrieval"
              onClick={() => setSubTab("retrieval")}
              className={`px-2.5 py-1 rounded-xl font-mono text-[11px] flex items-center gap-1 cursor-pointer transition ${
                subTab === "retrieval"
                  ? "bg-emerald-600 text-white font-semibold"
                  : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
              }`}
            >
              <Search size={12} />
              <span>Verify Retrieval</span>
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <FolderGit2 size={13} className="text-sky-600 dark:text-sky-400" />
            <label htmlFor="learn-project-scope" className="sr-only">
              Target Scope
            </label>
            <select
              id="learn-project-scope"
              data-testid="learn-project-select"
              value={selectedProjectId}
              onChange={(e) => setSelectedProjectId(e.target.value)}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-800 dark:text-slate-200"
            >
              <option value="">Scope: Owner Global</option>
              {projects.map((p) => (
                <option key={p.id} value={p.name}>
                  Project: {p.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={loadProjects}
              title="Refresh projects"
              className="p-1 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-500 hover:text-sky-600 cursor-pointer"
            >
              <RefreshCw size={12} />
            </button>
          </div>
        </div>
      </div>

      {/* 1. EXPLICIT PROMPT LEARNING */}
      {subTab === "prompt" && (
        <div className="space-y-3">
          <form
            onSubmit={handleSubmitPrompt}
            className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white/70 dark:bg-slate-950/60 p-4 space-y-3"
          >
            <div>
              <label
                htmlFor="learn-prompt-textarea"
                className="block font-mono text-[10px] uppercase tracking-wider font-semibold text-slate-600 dark:text-slate-300 mb-1.5"
              >
                Natural-Language Instruction, Rule, Decision, or Preference
              </label>
              <textarea
                id="learn-prompt-textarea"
                data-testid="learn-prompt-input"
                rows={4}
                value={promptText}
                onChange={(e) => setPromptText(e.target.value)}
                placeholder='e.g. "Remember permanently: I prefer strict TypeScript ESM imports. Project Beta uses PostgreSQL unless overridden in staging."'
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-sky-500"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-[11px] font-mono text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="learn-temp-checkbox"
                  checked={promptTempOnly}
                  onChange={(e) => setPromptTempOnly(e.target.checked)}
                />
                <span>Session-only temporary learning (RAM only, zero disk write)</span>
              </label>

              <button
                type="submit"
                data-testid="learn-prompt-submit"
                disabled={promptSubmitting || !promptText.trim()}
                className="px-4 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white font-mono text-xs font-bold cursor-pointer"
              >
                {promptSubmitting ? "Extracting..." : "Extract & Propose"}
              </button>
            </div>
          </form>

          {promptError && (
            <div
              role="alert"
              data-testid="learn-error-banner"
              className="rounded-xl border border-rose-300 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/30 p-3 text-rose-800 dark:text-rose-200 flex items-start gap-2"
            >
              <ShieldAlert size={15} className="shrink-0 mt-0.5" />
              <span>{promptError}</span>
            </div>
          )}

          {promptResult && (
            <div
              data-testid="learn-result-card"
              className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white/80 dark:bg-slate-950/70 p-4 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                  <span
                    data-testid="learn-result-status"
                    className={`px-2 py-0.5 rounded font-bold uppercase ${
                      promptResult.status === "pending_approval"
                        ? "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
                        : promptResult.status === "temporary_stored"
                          ? "bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300"
                          : "bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                    }`}
                  >
                    {promptResult.status} (HTTP {promptResult.statusCode})
                  </span>
                  {promptResult.intent && (
                    <span
                      data-testid="learn-result-intent"
                      className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300"
                    >
                      Intent: {promptResult.intent}
                    </span>
                  )}
                  {typeof promptResult.proposalsCount === "number" && (
                    <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300">
                      {promptResult.proposalsCount} Proposal(s)
                    </span>
                  )}
                </div>

                {(promptResult.status === "pending_approval" || promptResult.proposalsCount > 0) && (
                  <button
                    type="button"
                    data-testid="learn-open-approvals-btn"
                    onClick={onOpenPendingApprovals}
                    className="px-3 py-1 rounded-lg bg-purple-600 hover:bg-purple-700 text-white font-mono text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <span>Review in Pending Approvals</span>
                    <ArrowRight size={12} />
                  </button>
                )}
              </div>

              {promptResult.message && (
                <p className="text-xs text-slate-700 dark:text-slate-300">{promptResult.message}</p>
              )}

              {Array.isArray(promptResult.proposals) && promptResult.proposals.length > 0 && (
                <div className="space-y-1.5" data-testid="learn-extracted-candidates">
                  {promptResult.proposals.map((prop: any, idx: number) => (
                    <div
                      key={prop.requestId || idx}
                      className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 p-2.5 text-[11px] space-y-1"
                    >
                      <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
                        <span className="font-bold text-sky-700 dark:text-sky-300">{prop.category}</span>
                        {prop.knowledgeType && <span>· {prop.knowledgeType}</span>}
                        {prop.dedupDecision && prop.dedupDecision !== "new" && (
                          <span className="px-1.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 font-bold">
                            {prop.dedupDecision}
                          </span>
                        )}
                      </div>
                      <div className="text-slate-900 dark:text-slate-100 font-medium">{prop.text}</div>
                      {prop.provenanceReference && (
                        <div className="text-[10px] font-mono text-slate-500">
                          Provenance: {prop.provenanceReference}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {Array.isArray(promptResult.rejectedCandidates) && promptResult.rejectedCandidates.length > 0 && (
                <div className="rounded-xl border border-amber-300/60 bg-amber-50/70 dark:bg-amber-950/20 p-2 text-[11px] text-amber-800 dark:text-amber-300">
                  Skipped {promptResult.rejectedCandidates.length} candidate(s) during validation.
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 2. DOCUMENT INGESTION & REVIEW */}
      {subTab === "document" && (
        <div className="space-y-3">
          <form
            onSubmit={handleSubmitDocument}
            className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white/70 dark:bg-slate-950/60 p-4 space-y-3"
          >
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                data-testid="doc-mode-upload"
                onClick={() => setDocSourceMode("upload")}
                className={`px-2.5 py-1 rounded-lg font-mono text-[10px] flex items-center gap-1 cursor-pointer ${
                  docSourceMode === "upload"
                    ? "bg-sky-600 text-white font-bold"
                    : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                }`}
              >
                <Upload size={11} />
                <span>Upload / Paste (MD, TXT, PDF, Code)</span>
              </button>
              <button
                type="button"
                data-testid="doc-mode-path"
                onClick={() => setDocSourceMode("path")}
                className={`px-2.5 py-1 rounded-lg font-mono text-[10px] flex items-center gap-1 cursor-pointer ${
                  docSourceMode === "path"
                    ? "bg-sky-600 text-white font-bold"
                    : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                }`}
              >
                <FileText size={11} />
                <span>Workspace File Path</span>
              </button>
              <button
                type="button"
                data-testid="doc-mode-url"
                onClick={() => setDocSourceMode("url")}
                className={`px-2.5 py-1 rounded-lg font-mono text-[10px] flex items-center gap-1 cursor-pointer ${
                  docSourceMode === "url"
                    ? "bg-sky-600 text-white font-bold"
                    : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                }`}
              >
                <Globe size={11} />
                <span>Public URL (SSRF-Guarded)</span>
              </button>
            </div>

            {docSourceMode === "upload" && (
              <div className="space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div>
                    <label
                      htmlFor="doc-upload-file"
                      className="block font-mono text-[10px] uppercase text-slate-500 mb-1"
                    >
                      Attach File (.md, .txt, .pdf, code)
                    </label>
                    <input
                      id="doc-upload-file"
                      data-testid="doc-file-input"
                      type="file"
                      accept=".md,.markdown,.mdx,.txt,.pdf,.ts,.tsx,.js,.jsx,.py,.go,.rs,.java,.c,.cpp,.json,.yaml,.yml,.sql"
                      onChange={handleFilePick}
                      className="w-full text-[11px] font-mono text-slate-700 dark:text-slate-300"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="doc-name-field"
                      className="block font-mono text-[10px] uppercase text-slate-500 mb-1"
                    >
                      Document Name
                    </label>
                    <input
                      id="doc-name-field"
                      data-testid="doc-name-input"
                      type="text"
                      value={docName}
                      onChange={(e) => setDocName(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="doc-format-select"
                      className="block font-mono text-[10px] uppercase text-slate-500 mb-1"
                    >
                      Format
                    </label>
                    <select
                      id="doc-format-select"
                      data-testid="doc-format-select"
                      value={docFormat}
                      onChange={(e) => {
                        setDocFormat(e.target.value as any);
                        if (e.target.value !== "pdf") setDocBase64(null);
                      }}
                      className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-xs font-mono"
                    >
                      <option value="markdown">Markdown (.md)</option>
                      <option value="txt">Plain Text (.txt)</option>
                      <option value="code">Code (.ts/.py/...)</option>
                      <option value="pdf">PDF Binary (.pdf)</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="doc-content-area"
                    className="block font-mono text-[10px] uppercase text-slate-500 mb-1"
                  >
                    Document Content (Screened for DLP & Prompt Injection before parsing)
                  </label>
                  <textarea
                    id="doc-content-area"
                    data-testid="doc-content-input"
                    rows={5}
                    value={docContent}
                    onChange={(e) => {
                      setDocBase64(null);
                      setDocContent(e.target.value);
                    }}
                    placeholder="# Architecture&#10;Always use strict TypeScript with Zod schema validation."
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 text-xs font-mono"
                  />
                </div>
              </div>
            )}

            {docSourceMode === "path" && (
              <div>
                <label
                  htmlFor="doc-path-field"
                  className="block font-mono text-[10px] uppercase text-slate-500 mb-1"
                >
                  Workspace Relative File Path (Traversal & Symlink Blocked)
                </label>
                <input
                  id="doc-path-field"
                  data-testid="doc-path-input"
                  type="text"
                  value={docFilePath}
                  onChange={(e) => setDocFilePath(e.target.value)}
                  placeholder="docs/architecture.md"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-mono"
                />
              </div>
            )}

            {docSourceMode === "url" && (
              <div>
                <label
                  htmlFor="doc-url-field"
                  className="block font-mono text-[10px] uppercase text-slate-500 mb-1"
                >
                  Public HTTP/HTTPS URL (SSRF Blocked on Private/Loopback Hosts)
                </label>
                <input
                  id="doc-url-field"
                  data-testid="doc-url-input"
                  type="url"
                  value={docUrl}
                  onChange={(e) => setDocUrl(e.target.value)}
                  placeholder="https://example.com/docs/spec.md"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-mono"
                />
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-[11px] font-mono text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="doc-temp-checkbox"
                  checked={docTempOnly}
                  onChange={(e) => setDocTempOnly(e.target.checked)}
                />
                <span>Session-only temporary learning</span>
              </label>

              <button
                type="submit"
                data-testid="doc-ingest-submit"
                disabled={docSubmitting}
                className="px-4 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white font-mono text-xs font-bold cursor-pointer"
              >
                {docSubmitting ? "Ingesting..." : "Extract Document Proposals"}
              </button>
            </div>
          </form>

          {docError && (
            <div
              role="alert"
              data-testid="doc-error-banner"
              className="rounded-xl border border-rose-300 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/30 p-3 text-rose-800 dark:text-rose-200 flex items-start gap-2"
            >
              <AlertTriangle size={15} className="shrink-0 mt-0.5" />
              <span>{docError}</span>
            </div>
          )}

          {docResult && (
            <div
              data-testid="doc-review-result"
              className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white/80 dark:bg-slate-950/70 p-4 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                  <span
                    data-testid="doc-result-status"
                    className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 font-bold uppercase"
                  >
                    {docResult.status} (HTTP {docResult.statusCode})
                  </span>
                  <span className="text-slate-600 dark:text-slate-400">
                    {docResult.documentName} · {docResult.fileType} · {docResult.sectionsProcessed} section(s)
                  </span>
                </div>
                {docResult.status === "pending_approval" && (
                  <button
                    type="button"
                    data-testid="doc-open-approvals-btn"
                    onClick={onOpenPendingApprovals}
                    className="px-3 py-1 rounded-lg bg-purple-600 hover:bg-purple-700 text-white font-mono text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <span>Review Proposals</span>
                    <ArrowRight size={12} />
                  </button>
                )}
              </div>

              {docResult.documentContentHash && (
                <div className="font-mono text-[10px] text-slate-500 break-all" data-testid="doc-result-hash">
                  SHA-256 Content Hash: {docResult.documentContentHash}
                </div>
              )}

              {Array.isArray(docResult.proposals) && docResult.proposals.length > 0 && (
                <div className="space-y-1.5" data-testid="doc-extracted-candidates">
                  {docResult.proposals.map((prop: any, idx: number) => (
                    <div
                      key={prop.requestId || idx}
                      className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 p-2.5 text-[11px] space-y-1"
                    >
                      <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
                        <span className="font-bold text-sky-700 dark:text-sky-300">{prop.category}</span>
                        {prop.knowledgeType && <span>· {prop.knowledgeType}</span>}
                        {prop.provenanceReference && (
                          <span className="text-indigo-700 dark:text-indigo-300">
                            · {prop.provenanceReference}
                          </span>
                        )}
                      </div>
                      <div className="text-slate-900 dark:text-slate-100 font-medium">{prop.text}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 3. TEMPORARY RAM-ONLY LEARNING INSPECTOR */}
      {subTab === "temporary" && (
        <div className="rounded-2xl border border-amber-300/40 dark:border-amber-500/30 bg-amber-50/40 dark:bg-amber-950/20 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-mono text-[10px] uppercase font-bold text-amber-800 dark:text-amber-300">
                Volatile RAM-Only Session Knowledge
              </div>
              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                Stored strictly in volatile RAM for the active session. Never written to MemoryStore, VectorIndex, or Knowledge Graph.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="temp-refresh-btn"
                onClick={loadTemporaryLearnings}
                className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-[10px] cursor-pointer"
              >
                {tempLoading ? "Refreshing..." : "Refresh"}
              </button>
              <button
                type="button"
                data-testid="temp-clear-btn"
                onClick={handleClearTemporary}
                disabled={tempItems.length === 0}
                className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-40 text-white font-mono text-[10px] font-bold flex items-center gap-1 cursor-pointer"
              >
                <Trash2 size={11} />
                <span>Expire Now</span>
              </button>
            </div>
          </div>

          {tempMessage && (
            <div className="rounded-lg bg-white/80 dark:bg-slate-900 px-3 py-1.5 text-[11px] text-slate-700 dark:text-slate-300">
              {tempMessage}
            </div>
          )}

          <div data-testid="temp-learning-list" className="space-y-2">
            {tempItems.length === 0 ? (
              <div className="py-6 text-center text-[11px] font-mono text-slate-500">
                No active temporary learnings in this session.
              </div>
            ) : (
              tempItems.map((item) => (
                <div
                  key={item.id}
                  data-testid={`temp-item-${item.id}`}
                  className="rounded-xl border border-amber-300/60 dark:border-amber-500/30 bg-white dark:bg-slate-900 p-3 space-y-1"
                >
                  <div className="flex justify-between font-mono text-[10px] text-amber-800 dark:text-amber-300">
                    <span>RAM-ONLY · {item.category}</span>
                    <span>Expires: {new Date(item.expiresAt).toLocaleTimeString()}</span>
                  </div>
                  <div className="text-xs text-slate-900 dark:text-slate-100 font-medium">{item.content}</div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 4. BRAIN RETRIEVAL & SCOPE VERIFIER */}
      {subTab === "retrieval" && (
        <div className="space-y-3">
          <form
            onSubmit={handleRunRetrievalTest}
            className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white/70 dark:bg-slate-950/60 p-4 space-y-2.5"
          >
            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                data-testid="retrieval-query-input"
                value={retrievalQuery}
                onChange={(e) => setRetrievalQuery(e.target.value)}
                placeholder="Query Brain retrieval (e.g. TypeScript, PostgreSQL, project rules...)"
                className="flex-1 min-w-[200px] rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs"
              />
              {selectedProjectId && (
                <select
                  data-testid="retrieval-policy-select"
                  value={retrievalPolicy}
                  onChange={(e) => setRetrievalPolicy(e.target.value as any)}
                  className="rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-mono text-[11px]"
                >
                  <option value="strict_project_only">Strict Project Only</option>
                  <option value="include_owner_global">Project + Owner Global</option>
                </select>
              )}
              <button
                type="submit"
                data-testid="retrieval-test-btn"
                disabled={retrievalLoading}
                className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-mono text-xs font-bold cursor-pointer"
              >
                {retrievalLoading ? "Retrieving..." : "Retrieve Context"}
              </button>
            </div>
          </form>

          {retrievalError && (
            <div
              role="alert"
              data-testid="retrieval-error-banner"
              className="rounded-xl border border-rose-300 bg-rose-50 dark:bg-rose-950/30 p-3 text-rose-800 dark:text-rose-200"
            >
              {retrievalError}
            </div>
          )}

          {retrievalResult && (
            <div
              data-testid="retrieval-result-panel"
              className="rounded-2xl border border-emerald-300/40 dark:border-emerald-500/30 bg-white/80 dark:bg-slate-950/70 p-4 space-y-2.5"
            >
              <div className="flex flex-wrap items-center gap-2 font-mono text-[10px]">
                <CheckCircle2 size={13} className="text-emerald-600" />
                <span className="font-bold text-emerald-700 dark:text-emerald-300">
                  Memories Retrieved: {Array.isArray(retrievalResult.memories) ? retrievalResult.memories.length : 0}
                </span>
                <span>
                  · Temp Items: {Array.isArray(retrievalResult.temporaryLearnings) ? retrievalResult.temporaryLearnings.length : 0}
                </span>
                {retrievalResult.projectId && <span>· Project: {retrievalResult.projectId}</span>}
              </div>

              {retrievalResult.knowledgeGraphSummary && (
                <div className="rounded-xl border border-sky-200 dark:border-sky-800 bg-sky-50/50 dark:bg-sky-950/30 p-2.5 text-[11px]">
                  <div className="font-mono text-[10px] uppercase font-bold text-sky-700 dark:text-sky-300 mb-1">
                    Knowledge Graph Context
                  </div>
                  <pre className="whitespace-pre-wrap font-mono text-[10px] text-slate-700 dark:text-slate-300">
                    {retrievalResult.knowledgeGraphSummary}
                  </pre>
                </div>
              )}

              <pre
                data-testid="retrieval-context-output"
                className="max-h-60 overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 p-2.5 text-[10px] font-mono whitespace-pre-wrap break-words text-slate-800 dark:text-slate-200"
              >
                {retrievalResult.context || "(No matching context returned)"}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default KnowledgeLearningPanel;
