/**
 * MYRAA — MemoryApprovalDashboard (Phase 12.6 — BM-AUD-06)
 *
 * Human memory approval UI & workflow helpers wired to the canonical
 * `/api/companion/memory/requests` endpoints (mounted by `mountCompanionRoutes`).
 *
 * Security Invariants:
 *  1. Never emit client-supplied `approved`, `isStepUpAuthenticated`, `autoApprove`,
 *     `bypassApproval`, `actorId`, or `role` — all trust is derived server-side.
 *  2. HTTP 202 (`status: "pending_approval"`) is NEVER treated as a completed or
 *     committed write (`isCommitted: false`).
 *  3. Approval submits the bound `oneTimeToken` (either manually pasted or obtained via
 *     authenticated, ownership-bound `POST /api/companion/memory/requests/:id/confirmation-token`)
 *     to `POST /api/companion/memory/requests/:id/approve`.
 *  4. Sensitive categories (`identity`, `behavior`, `credentials`, `command_pattern`)
 *     enforce genuine server-side step-up via `/api/security/step-up/verify` (`challengeId` + PIN).
 *  5. Optimistic updates are NEVER applied — proposals stay visible until backend confirms `200`.
 */

import React, { useCallback, useEffect, useState } from "react";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ProposalRelationships {
  relatedMemoryIds?: string[];
  supersedes?: string[];
  supersededBy?: string;
  contradicts?: string[];
  derivedFrom?: string[];
}

export interface ProposalDedupHint {
  match: "exact" | "similar" | "conflict";
  matchedMemoryId?: string;
  similarityScore: number;
  requiresHumanReview: boolean;
  reason?: string;
}

export interface ProposedMemoryPayload {
  id?: string;
  category?: string;
  text?: string;
  summary?: string;
  key?: string;
  knowledgeType?: string;
  importance?: number | string;
  confidence?: number | string;
  tags?: string[];
  source?: string;
  status?: string;
  expiresAt?: string;
  memoryScope?: string;
  projectId?: string;
  confidenceBasis?: string;
  verificationStatus?: string;
  relationships?: ProposalRelationships;
  mergeSourceId?: string;
  sourceProvenance?: {
    sourceType?: string;
    reference?: string;
    evidence?: string;
    extractedAt?: string;
    epistemicOrigin?: string;
    contentHash?: string;
  };
  structuredAttributes?: {
    documentProvenance?: {
      documentName?: string;
      documentPathOrUrl?: string;
      fileType?: string;
      sectionTitle?: string;
      sectionIndex?: number;
      pageNumber?: number;
      documentContentHash?: string;
    };
    [key: string]: any;
  };
  cognitiveMeta?: {
    category?: string;
  };
}

export interface MemoryComparisonPreview {
  id: string;
  text: string;
  summary?: string;
  category?: string;
  knowledgeType?: string;
  importance?: string | number;
  confidence?: string | number;
  tags?: string[];
  memoryScope?: string;
  projectId?: string;
  version?: number;
}

export interface ProposalEditDraft {
  text: string;
  summary: string;
  category: string;
  importance: string;
  tagsText: string;
}

export interface ProposalFieldDiff {
  field: "text" | "summary" | "category" | "importance" | "tags";
  label: string;
  before: string;
  after: string;
  changed: boolean;
}

export interface ProposalDiffSummary {
  comparisonKind: "update_target" | "conflict_match" | "similar_match" | "operator_edit" | "new_proposal";
  hasComparison: boolean;
  operatorEdited: boolean;
  beforeLabel: string;
  afterLabel: string;
  beforeRecord?: MemoryComparisonPreview;
  fieldDiffs: ProposalFieldDiff[];
}

export interface PendingMemoryProposal {
  id: string;
  requestedAt: string;
  action: "CREATE" | "UPDATE" | "ARCHIVE" | "MERGE" | "DELETE" | "ROLLBACK";
  proposedMemory: ProposedMemoryPayload;
  payloadHash: string;
  reason: string;
  confidence: number;
  source: string;
  userId: string;
  provenance: string;
  status?: string;
  memoryScope?: string;
  projectId?: string;
  confidenceBasis?: string;
  verificationStatus?: string;
  relationships?: ProposalRelationships;
  dedupHint?: ProposalDedupHint;
  targetPreview?: MemoryComparisonPreview;
  matchedMemoryPreview?: MemoryComparisonPreview;
  editHistory?: Array<{
    editedAt: string;
    editedBy: string;
    changedFields: string[];
    previousPayloadHash: string;
    newPayloadHash: string;
  }>;
  rollbackMeta?: {
    targetVersion: number;
    fromVersion: number;
    snapshotHash: string;
  };
  approved?: boolean;
  approvedAt?: string;
  rejectedAt?: string;
  expiresAt: string;
}

export type ProposalSensitivityLevel = "SENSITIVE_STEP_UP_REQUIRED" | "STANDARD";

export interface MemoryMutationOutcome {
  outcome: "committed" | "pending_approval" | "error";
  isCommitted: boolean;
  statusCode: number;
  requestId?: string;
  message: string;
}

export interface StepUpChallengePrompt {
  requestId: string;
  challengeId: string;
  category?: string;
  pin: string;
  verifying: boolean;
  error?: string;
}

interface ActionState {
  requestId: string;
  status: "approving" | "rejecting" | "step_up_required" | "done" | "error";
  message?: string;
}

export interface MemoryApprovalDashboardProps {
  /** Function returning verified operator auth headers (e.g. `{ Authorization: "Bearer ..." }`). */
  getAuthHeaders?: () => Record<string, string>;
  /** Callback fired ONLY after genuine backend 200 approval confirmation so committed memory reloads. */
  onProposalApproved?: (approvedMemory?: any) => void | Promise<void>;
  /** Callback fired whenever pending proposal count changes. */
  onPendingCountChange?: (count: number) => void;
  onClose?: () => void;
  /** Optional preloaded proposals (used for SSR/test rendering or hydrated initial view). */
  initialProposals?: PendingMemoryProposal[];
}

// ── Constants ─────────────────────────────────────────────────────────────────

export const SENSITIVE_MEMORY_CATEGORIES = new Set([
  "identity",
  "behavior",
  "credentials",
  "command_pattern",
]);

export const FORBIDDEN_CLIENT_TRUST_KEYS = new Set([
  "approved",
  "isStepUpAuthenticated",
  "autoApprove",
  "bypassApproval",
  "actorId",
  "role",
]);

// ── Pure State & Security Helpers (Exported for Testing & App Wiring) ────────

export function isSensitiveMemoryCategory(category?: string): boolean {
  if (!category || typeof category !== "string") return false;
  return SENSITIVE_MEMORY_CATEGORIES.has(category.trim().toLowerCase());
}

export function getProposalSensitivityLevel(
  proposal: Pick<PendingMemoryProposal, "proposedMemory">,
): ProposalSensitivityLevel {
  return isSensitiveMemoryCategory(proposal.proposedMemory?.category) ||
    isSensitiveMemoryCategory(proposal.proposedMemory?.cognitiveMeta?.category)
    ? "SENSITIVE_STEP_UP_REQUIRED"
    : "STANDARD";
}

export function getProposalStatusLabel(
  proposal: Pick<PendingMemoryProposal, "approved" | "expiresAt" | "status">,
): string {
  if (proposal.approved === true || proposal.status === "approved") return "approved";
  if (proposal.status === "cancelled") return "cancelled";
  if (proposal.status === "expired") return "expired";
  if (proposal.approved === false || proposal.status === "rejected") return "rejected";
  if (proposal.expiresAt && new Date(proposal.expiresAt).getTime() < Date.now()) {
    return "expired";
  }
  return "pending_approval";
}

export interface ProposalDisplayMetadata {
  scope: string;
  projectId?: string;
  confidenceBasis: string;
  verificationStatus: string;
  relatedIds: string[];
  supersedesIds: string[];
  contradictsIds: string[];
  derivedFromIds: string[];
  supersededBy?: string;
  dedupHint?: ProposalDedupHint;
}

/**
 * Extracts normalized, non-fabricated governance metadata from a proposal
 * for safe display in MemoryApprovalDashboard without exposing tokens or secrets.
 */
export function extractProposalDisplayMetadata(
  proposal: PendingMemoryProposal,
): ProposalDisplayMetadata {
  const pm = proposal.proposedMemory || {};
  const projectId = proposal.projectId || pm.projectId;
  const scope = proposal.memoryScope || pm.memoryScope || (projectId ? "project" : "owner");
  const confidenceBasis =
    proposal.confidenceBasis ||
    pm.confidenceBasis ||
    `Source '${proposal.source}' (${proposal.provenance})`;
  const verificationStatus =
    proposal.verificationStatus || pm.verificationStatus || "unverified";

  const rels = proposal.relationships || pm.relationships || {};
  const dedup = (arr?: string[]) =>
    Array.from(new Set((arr || []).filter((v) => typeof v === "string" && v.trim().length > 0)));

  return {
    scope,
    projectId,
    confidenceBasis,
    verificationStatus,
    relatedIds: dedup(rels.relatedMemoryIds),
    supersedesIds: dedup(rels.supersedes),
    contradictsIds: dedup(rels.contradicts),
    derivedFromIds: dedup(rels.derivedFrom),
    supersededBy: rels.supersededBy,
    dedupHint: proposal.dedupHint,
  };
}

/**
 * Normalizes backend memory mutation responses (`POST /api/memories`,
 * `PATCH /api/memories/:id`, `DELETE /api/memories/:id`) so HTTP `202` or
 * `status === "pending_approval"` NEVER appears as a committed write.
 */
export function evaluateMemoryMutationResponse(
  statusCode: number,
  body: any,
): MemoryMutationOutcome {
  const payload = body && typeof body === "object" ? body : {};
  const statusStr = typeof payload.status === "string" ? payload.status : "";

  if (statusCode === 202 || statusStr === "pending_approval") {
    return {
      outcome: "pending_approval",
      isCommitted: false,
      statusCode,
      requestId: typeof payload.requestId === "string" ? payload.requestId : undefined,
      message:
        typeof payload.message === "string" && payload.message.trim().length > 0
          ? payload.message
          : "Proposal queued (pending operator approval) — not committed yet.",
    };
  }

  if (
    statusCode >= 200 &&
    statusCode < 300 &&
    (statusStr === "committed" || statusStr === "approved" || payload.ok === true || payload.memory || payload.id)
  ) {
    return {
      outcome: "committed",
      isCommitted: true,
      statusCode,
      requestId: typeof payload.requestId === "string" ? payload.requestId : undefined,
      message:
        typeof payload.message === "string" && payload.message.trim().length > 0
          ? payload.message
          : "Memory change committed.",
    };
  }

  const errMsg =
    typeof payload.error === "string" && payload.error.trim().length > 0
      ? payload.error
      : typeof payload.message === "string" && payload.message.trim().length > 0
      ? payload.message
      : `Request failed (HTTP ${statusCode}).`;

  return {
    outcome: "error",
    isCommitted: false,
    statusCode,
    message: errMsg,
  };
}

/**
 * Strips any forbidden trust-escalation keys so frontend code can never emit
 * `approved`, `isStepUpAuthenticated`, `autoApprove`, `actorId`, or `role`.
 */
export function buildSafeModifiedMemoryPayload(
  original: ProposedMemoryPayload | undefined,
  draft: ProposalEditDraft | undefined,
): Record<string, any> | undefined {
  if (!draft) return undefined;
  const orig = original || {};
  const patch: Record<string, any> = {};

  const nextText = draft.text.trim();
  const origText = (orig.text || "").trim();
  if (nextText !== origText) {
    patch.text = nextText;
  }

  const nextSummary = draft.summary.trim();
  const origSummary = (orig.summary || "").trim();
  if (nextSummary !== origSummary) {
    patch.summary = nextSummary || null;
  }

  const nextCategory = draft.category.trim().toLowerCase();
  const origCategory = String(orig.category || "").trim().toLowerCase();
  if (nextCategory && nextCategory !== origCategory) {
    patch.category = nextCategory;
  }

  const nextImportance = draft.importance.trim().toLowerCase();
  const origImportance = String(orig.importance || "").trim().toLowerCase();
  if (nextImportance && nextImportance !== origImportance) {
    patch.importance = nextImportance;
  }

  const nextTags = draft.tagsText
    .split(",")
    .map((t) => t.trim())
    .filter((t, idx, arr) => t.length > 0 && arr.indexOf(t) === idx);
  const origTags = Array.isArray(orig.tags)
    ? orig.tags.map((t) => t.trim()).filter(Boolean)
    : [];
  if (JSON.stringify(nextTags) !== JSON.stringify(origTags)) {
    patch.tags = nextTags;
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

export function buildProposalDiffSummary(
  proposal: PendingMemoryProposal,
  draft?: ProposalEditDraft,
): ProposalDiffSummary {
  const modified = buildSafeModifiedMemoryPayload(proposal.proposedMemory, draft);
  const operatorEdited = Boolean(modified && Object.keys(modified).length > 0);
  const orig = proposal.proposedMemory || {};

  const afterText = modified?.text !== undefined ? String(modified.text) : (orig.text || "");
  const afterSummary =
    modified?.summary !== undefined
      ? modified.summary === null
        ? ""
        : String(modified.summary)
      : (orig.summary || "");
  const afterCategory =
    modified?.category !== undefined ? String(modified.category) : String(orig.category || "");
  const afterImportance =
    modified?.importance !== undefined ? String(modified.importance) : String(orig.importance || "");
  const afterTags = Array.isArray(modified?.tags)
    ? (modified.tags as string[]).join(", ")
    : Array.isArray(orig.tags)
      ? orig.tags.join(", ")
      : "";

  const isTargetUpdate =
    Boolean(proposal.targetPreview) &&
    (proposal.action === "UPDATE" ||
      proposal.action === "MERGE" ||
      proposal.action === "ARCHIVE" ||
      proposal.action === "DELETE" ||
      proposal.action === "ROLLBACK");

  const beforeRecord: MemoryComparisonPreview | undefined = isTargetUpdate
    ? proposal.targetPreview
    : proposal.matchedMemoryPreview;

  let comparisonKind: ProposalDiffSummary["comparisonKind"] = "new_proposal";
  let beforeLabel = "Original Proposal";
  if (isTargetUpdate) {
    comparisonKind = "update_target";
    beforeLabel =
      proposal.action === "ROLLBACK" && proposal.rollbackMeta
        ? `Current Stored Record (v${proposal.rollbackMeta.fromVersion})`
        : `Current Stored Record${beforeRecord?.version ? ` (v${beforeRecord.version})` : ""}`;
  } else if (proposal.matchedMemoryPreview && proposal.dedupHint?.match === "conflict") {
    comparisonKind = "conflict_match";
    beforeLabel = "Conflicting Existing Record";
  } else if (proposal.matchedMemoryPreview) {
    comparisonKind = "similar_match";
    beforeLabel = "Similar Existing Record";
  } else if (operatorEdited) {
    comparisonKind = "operator_edit";
    beforeLabel = "Original AI Proposal";
  }

  const compareSource: Partial<MemoryComparisonPreview> | undefined =
    beforeRecord ??
    (operatorEdited
      ? {
          id: orig.id || proposal.id,
          text: orig.text || "",
          summary: orig.summary,
          category: orig.category,
          importance: orig.importance,
          tags: orig.tags,
        }
      : undefined);

  const fieldDiffs: ProposalFieldDiff[] = compareSource
    ? [
        {
          field: "text",
          label: "Content",
          before: compareSource.text || "",
          after: afterText,
          changed: (compareSource.text || "").trim() !== afterText.trim(),
        },
        {
          field: "summary",
          label: "Summary",
          before: compareSource.summary || "",
          after: afterSummary,
          changed: (compareSource.summary || "").trim() !== afterSummary.trim(),
        },
        {
          field: "category",
          label: "Category",
          before: String(compareSource.category || ""),
          after: afterCategory,
          changed:
            String(compareSource.category || "").toLowerCase() !== afterCategory.toLowerCase(),
        },
        {
          field: "importance",
          label: "Importance",
          before: String(compareSource.importance || ""),
          after: afterImportance,
          changed:
            String(compareSource.importance || "").toLowerCase() !== afterImportance.toLowerCase(),
        },
        {
          field: "tags",
          label: "Tags",
          before: Array.isArray(compareSource.tags) ? compareSource.tags.join(", ") : "",
          after: afterTags,
          changed:
            (Array.isArray(compareSource.tags) ? compareSource.tags.join(", ") : "") !== afterTags,
        },
      ]
    : [];

  return {
    comparisonKind,
    hasComparison: Boolean(compareSource),
    operatorEdited,
    beforeLabel,
    afterLabel:
      proposal.action === "ROLLBACK" && proposal.rollbackMeta
        ? `Rollback Target (v${proposal.rollbackMeta.targetVersion})`
        : operatorEdited
          ? "Operator-Edited Proposal"
          : "Proposed Memory",
    beforeRecord,
    fieldDiffs,
  };
}

export function buildSafeApprovalBody(input: { token: string; modifiedMemory?: Record<string, any> }): Record<string, any> {
  const clean: Record<string, any> = { token: input.token.trim() };
  if (input.modifiedMemory && typeof input.modifiedMemory === "object" && !Array.isArray(input.modifiedMemory)) {
    const safePatch: Record<string, any> = { ...input.modifiedMemory };
    for (const key of Object.keys(safePatch)) {
      if (FORBIDDEN_CLIENT_TRUST_KEYS.has(key)) {
        delete safePatch[key];
      }
    }
    if (Object.keys(safePatch).length > 0) {
      clean.modifiedMemory = safePatch;
    }
  }
  for (const key of Object.keys(clean)) {
    if (FORBIDDEN_CLIENT_TRUST_KEYS.has(key)) {
      delete clean[key];
    }
  }
  return clean;
}

// ── Network Workflows (Shared between Component & Tests) ──────────────────────

export async function fetchPendingMemoryProposalsWorkflow(options?: {
  authHeaders?: Record<string, string>;
  fetchFn?: typeof fetch;
}): Promise<{ ok: boolean; status: number; proposals: PendingMemoryProposal[]; error?: string }> {
  const doFetch = options?.fetchFn ?? fetch;
  const headers = options?.authHeaders ?? {};
  try {
    const res = await doFetch("/api/companion/memory/requests", {
      method: "GET",
      credentials: "same-origin",
      headers,
    });
    const data = await res.json().catch(() => null);
    if (res.status === 401) {
      return { ok: false, status: 401, proposals: [], error: data?.error || "Authentication required. Please sign in as an authorized operator." };
    }
    if (res.status === 403) {
      return { ok: false, status: 403, proposals: [], error: data?.error || "Access denied. Write privileges are required to review memory proposals." };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, proposals: [], error: data?.error || `Failed to load proposals (${res.status}).` };
    }
    const list: PendingMemoryProposal[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.pending)
      ? data.pending
      : [];
    return { ok: true, status: res.status, proposals: list };
  } catch (err: any) {
    return {
      ok: false,
      status: 0,
      proposals: [],
      error: `Network error loading pending proposals: ${err?.message || String(err)}`,
    };
  }
}

export async function approveMemoryProposalWorkflow(params: {
  requestId: string;
  token?: string;
  modifiedMemory?: Record<string, any>;
  authHeaders?: Record<string, string>;
  fetchFn?: typeof fetch;
}): Promise<{
  ok: boolean;
  status: number;
  approved: boolean;
  stepUpRequired?: boolean;
  challengeId?: string;
  category?: string;
  memory?: any;
  error?: string;
}> {
  const doFetch = params.fetchFn ?? fetch;
  const baseHeaders = params.authHeaders ?? {};
  const jsonHeaders: Record<string, string> = { "Content-Type": "application/json", ...baseHeaders };

  try {
    let approvalToken = (params.token || "").trim();

    if (!approvalToken) {
      const tokRes = await doFetch(
        `/api/companion/memory/requests/${encodeURIComponent(params.requestId)}/confirmation-token`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: jsonHeaders,
          body: JSON.stringify({}),
        },
      );
      const tokData = await tokRes.json().catch(() => ({}));
      if (tokRes.status === 403 && tokData?.stepUpRequired) {
        return {
          ok: false,
          status: 403,
          approved: false,
          stepUpRequired: true,
          challengeId: tokData.challengeId,
          category: tokData.category,
          error: tokData.error || "Step-up authentication required for sensitive memory category.",
        };
      }
      if (!tokRes.ok || typeof tokData?.token !== "string" || !tokData.token.trim()) {
        return {
          ok: false,
          status: tokRes.status,
          approved: false,
          error: tokData?.error || `Failed to obtain confirmation token (${tokRes.status}).`,
        };
      }
      approvalToken = tokData.token.trim();
    }

    const res = await doFetch(
      `/api/companion/memory/requests/${encodeURIComponent(params.requestId)}/approve`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: jsonHeaders,
        body: JSON.stringify(
          buildSafeApprovalBody({ token: approvalToken, modifiedMemory: params.modifiedMemory }),
        ),
      },
    );
    const data = await res.json().catch(() => ({}));

    if (res.status === 403 && data?.stepUpRequired) {
      return {
        ok: false,
        status: 403,
        approved: false,
        stepUpRequired: true,
        challengeId: data.challengeId,
        category: data.category,
        error: data.error || "Step-up authentication required for sensitive memory category.",
      };
    }

    if (res.status === 202 || data?.status === "pending_approval") {
      // Fail-closed: HTTP 202 is NEVER approved/committed
      return {
        ok: false,
        status: res.status,
        approved: false,
        error: "Request remains pending approval and has not been committed.",
      };
    }

    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        status: res.status,
        approved: false,
        error: data?.error || `Approval failed (HTTP ${res.status}).`,
      };
    }

    return {
      ok: true,
      status: res.status,
      approved: true,
      memory: data.memory,
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 0,
      approved: false,
      error: `Network error approving proposal: ${err?.message || String(err)}`,
    };
  }
}

export async function verifyStepUpChallengeWorkflow(params: {
  challengeId: string;
  pin: string;
  authHeaders?: Record<string, string>;
  fetchFn?: typeof fetch;
}): Promise<{ ok: boolean; verified: boolean; status: number; error?: string }> {
  const doFetch = params.fetchFn ?? fetch;
  const jsonHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    ...(params.authHeaders ?? {}),
  };
  try {
    const res = await doFetch("/api/security/step-up/verify", {
      method: "POST",
      credentials: "same-origin",
      headers: jsonHeaders,
      body: JSON.stringify({
        challengeId: params.challengeId.trim(),
        pin: params.pin.trim(),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.verified !== true) {
      return {
        ok: false,
        verified: false,
        status: res.status,
        error: data?.error || `Step-up verification failed (${res.status}).`,
      };
    }
    return { ok: true, verified: true, status: res.status };
  } catch (err: any) {
    return {
      ok: false,
      verified: false,
      status: 0,
      error: `Network error verifying step-up PIN: ${err?.message || String(err)}`,
    };
  }
}

export async function rejectMemoryProposalWorkflow(params: {
  requestId: string;
  reason?: string;
  authHeaders?: Record<string, string>;
  fetchFn?: typeof fetch;
}): Promise<{ ok: boolean; status: number; rejected: boolean; error?: string }> {
  const doFetch = params.fetchFn ?? fetch;
  const jsonHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    ...(params.authHeaders ?? {}),
  };
  try {
    const reason = (params.reason || "").trim() || "Operator rejected memory write";
    const res = await doFetch(
      `/api/companion/memory/requests/${encodeURIComponent(params.requestId)}/reject`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: jsonHeaders,
        body: JSON.stringify({ reason }),
      },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        status: res.status,
        rejected: false,
        error: data?.error || `Rejection failed (HTTP ${res.status}).`,
      };
    }
    return { ok: true, status: res.status, rejected: true };
  } catch (err: any) {
    return {
      ok: false,
      status: 0,
      rejected: false,
      error: `Network error rejecting proposal: ${err?.message || String(err)}`,
    };
  }
}

// ── UI Styling Helpers ────────────────────────────────────────────────────────

function categoryBadgeClass(category?: string): string {
  if (!category) return "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300";
  const c = category.toLowerCase();
  if (isSensitiveMemoryCategory(c)) return "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300";
  if (c === "preference") return "bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300";
  if (c === "fact") return "bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300";
  return "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300";
}

function actionBadgeClass(action: string): string {
  switch (action) {
    case "CREATE":
      return "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300";
    case "UPDATE":
      return "bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300";
    case "DELETE":
      return "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300";
    case "ARCHIVE":
      return "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300";
    case "ROLLBACK":
      return "bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300";
    default:
      return "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300";
  }
}

function formatTimestamp(iso?: string): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function expiresIn(expiresAt: string): string {
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return "Expired";
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// ── Main Component ────────────────────────────────────────────────────────────

export const MemoryApprovalDashboard: React.FC<MemoryApprovalDashboardProps> = ({
  getAuthHeaders,
  onProposalApproved,
  onPendingCountChange,
  onClose,
  initialProposals,
}) => {
  const [proposals, setProposals] = useState<PendingMemoryProposal[]>(initialProposals ?? []);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [globalSuccess, setGlobalSuccess] = useState<string | null>(null);
  const [actionStates, setActionStates] = useState<Map<string, ActionState>>(new Map());
  const [rejectReasons, setRejectReasons] = useState<Record<string, string>>({});
  const [manualTokens, setManualTokens] = useState<Record<string, string>>({});
  const [editingIds, setEditingIds] = useState<Record<string, boolean>>({});
  const [editDrafts, setEditDrafts] = useState<Record<string, ProposalEditDraft>>({});
  const [stepUpPrompt, setStepUpPrompt] = useState<StepUpChallengePrompt | null>(null);

  const resolvedHeaders = useCallback((): Record<string, string> => {
    return getAuthHeaders?.() ?? {};
  }, [getAuthHeaders]);

  const fetchPending = useCallback(async () => {
    setLoading(true);
    setFetchError(null);
    const result = await fetchPendingMemoryProposalsWorkflow({
      authHeaders: resolvedHeaders(),
    });
    if (!result.ok) {
      setFetchError(result.error || "Failed to load pending proposals.");
    } else {
      setProposals(result.proposals);
      onPendingCountChange?.(result.proposals.length);
    }
    setLoading(false);
  }, [resolvedHeaders, onPendingCountChange]);

  useEffect(() => {
    fetchPending();
  }, [fetchPending]);

  function setAction(requestId: string, state: ActionState) {
    setActionStates((prev) => {
      const next = new Map(prev);
      next.set(requestId, state);
      return next;
    });
  }

  function clearAction(requestId: string) {
    setActionStates((prev) => {
      const next = new Map(prev);
      next.delete(requestId);
      return next;
    });
  }

  function createInitialDraft(proposal: PendingMemoryProposal): ProposalEditDraft {
    const pm = proposal.proposedMemory || {};
    return {
      text: pm.text || "",
      summary: pm.summary || "",
      category: String(pm.category || ""),
      importance: String(pm.importance || "medium"),
      tagsText: Array.isArray(pm.tags) ? pm.tags.join(", ") : "",
    };
  }

  function toggleEditProposal(proposal: PendingMemoryProposal) {
    setEditingIds((prev) => {
      const nextOpen = !prev[proposal.id];
      if (nextOpen && !editDrafts[proposal.id]) {
        setEditDrafts((d) => ({ ...d, [proposal.id]: createInitialDraft(proposal) }));
      }
      return { ...prev, [proposal.id]: nextOpen };
    });
  }

  function updateDraftField(
    proposal: PendingMemoryProposal,
    field: keyof ProposalEditDraft,
    value: string,
  ) {
    setEditDrafts((prev) => {
      const current = prev[proposal.id] ?? createInitialDraft(proposal);
      return {
        ...prev,
        [proposal.id]: {
          ...current,
          [field]: value,
        },
      };
    });
  }

  function resetDraft(proposalId: string) {
    setEditDrafts((prev) => {
      const next = { ...prev };
      delete next[proposalId];
      return next;
    });
    setEditingIds((prev) => ({ ...prev, [proposalId]: false }));
  }

  async function handleApprove(proposal: PendingMemoryProposal) {
    setGlobalSuccess(null);
    setAction(proposal.id, { requestId: proposal.id, status: "approving" });

    const draft = editDrafts[proposal.id];
    const modifiedMemory = buildSafeModifiedMemoryPayload(proposal.proposedMemory, draft);

    const res = await approveMemoryProposalWorkflow({
      requestId: proposal.id,
      token: manualTokens[proposal.id],
      modifiedMemory,
      authHeaders: resolvedHeaders(),
    });

    if (res.stepUpRequired && res.challengeId) {
      setAction(proposal.id, {
        requestId: proposal.id,
        status: "step_up_required",
        message: "Sensitive memory category requires step-up PIN verification.",
      });
      setStepUpPrompt({
        requestId: proposal.id,
        challengeId: res.challengeId,
        category: res.category || draft?.category || proposal.proposedMemory?.category,
        pin: "",
        verifying: false,
      });
      return;
    }

    if (!res.ok || !res.approved) {
      setAction(proposal.id, {
        requestId: proposal.id,
        status: "error",
        message: res.error || "Approval failed. Proposal remains pending.",
      });
      if (res.status === 410 || res.status === 409 || res.status === 404) {
        await fetchPending();
      }
      return;
    }

    // Genuine backend confirmation received
    setAction(proposal.id, {
      requestId: proposal.id,
      status: "done",
      message: `Approved & persisted (Memory ID: ${res.memory?.id || "—"}).`,
    });
    setGlobalSuccess(`Memory proposal '${proposal.id}' approved and persisted.`);
    setProposals((prev) => {
      const next = prev.filter((p) => p.id !== proposal.id);
      onPendingCountChange?.(next.length);
      return next;
    });
    await onProposalApproved?.(res.memory);
  }

  async function handleVerifyStepUpAndApprove() {
    if (!stepUpPrompt || !stepUpPrompt.pin.trim()) return;
    const targetProposal = proposals.find((p) => p.id === stepUpPrompt.requestId);
    if (!targetProposal) return;

    setStepUpPrompt((prev) => (prev ? { ...prev, verifying: true, error: undefined } : null));
    const verifyRes = await verifyStepUpChallengeWorkflow({
      challengeId: stepUpPrompt.challengeId,
      pin: stepUpPrompt.pin,
      authHeaders: resolvedHeaders(),
    });

    if (!verifyRes.verified) {
      setStepUpPrompt((prev) =>
        prev
          ? { ...prev, verifying: false, error: verifyRes.error || "Invalid or expired step-up PIN." }
          : null,
      );
      return;
    }

    setStepUpPrompt(null);
    await handleApprove(targetProposal);
  }

  async function handleReject(proposal: PendingMemoryProposal) {
    setGlobalSuccess(null);
    setAction(proposal.id, { requestId: proposal.id, status: "rejecting" });

    const res = await rejectMemoryProposalWorkflow({
      requestId: proposal.id,
      reason: rejectReasons[proposal.id],
      authHeaders: resolvedHeaders(),
    });

    if (!res.ok || !res.rejected) {
      setAction(proposal.id, {
        requestId: proposal.id,
        status: "error",
        message: res.error || "Rejection failed.",
      });
      return;
    }

    setAction(proposal.id, {
      requestId: proposal.id,
      status: "done",
      message: "Proposal rejected.",
    });
    setGlobalSuccess(`Memory proposal '${proposal.id}' rejected.`);
    setProposals((prev) => {
      const next = prev.filter((p) => p.id !== proposal.id);
      onPendingCountChange?.(next.length);
      return next;
    });
  }

  return (
    <div
      data-testid="memory-approval-dashboard"
      className="space-y-4 rounded-3xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 p-5 text-xs text-slate-800 dark:text-slate-100"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="font-mono text-[10px] uppercase text-purple-700 dark:text-purple-400 font-semibold tracking-widest">
            Memory Governance Queue
          </div>
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">
            Pending Memory Proposals ({proposals.length})
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
            Review AI-proposed and queued memory mutations. Writes remain unpersisted until human approval confirms.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            data-testid="memory-approval-refresh"
            onClick={fetchPending}
            disabled={loading}
            className="rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-mono text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer disabled:opacity-50 transition"
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
          {onClose && (
            <button
              type="button"
              data-testid="memory-approval-close"
              onClick={onClose}
              className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 px-3 py-1.5 text-xs font-mono text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
            >
              Close
            </button>
          )}
        </div>
      </div>

      {/* Security Banner */}
      <div className="rounded-2xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-950/20 p-3 text-[11px] text-amber-800 dark:text-amber-300">
        <span className="font-bold">Governance Invariant:</span> Pending proposals (`HTTP 202 pending_approval`) are{" "}
        <strong>not committed</strong>. Sensitive categories (`identity`, `behavior`, `credentials`, `command_pattern`)
        enforce server-side step-up PIN verification before persistence.
      </div>

      {/* Global Success Banner */}
      {globalSuccess && (
        <div
          role="status"
          data-testid="memory-approval-success-banner"
          className="rounded-2xl border border-emerald-200 dark:border-emerald-500/40 bg-emerald-50 dark:bg-emerald-950/40 p-3 text-xs text-emerald-700 dark:text-emerald-300 font-medium flex items-center justify-between gap-2"
        >
          <span>{globalSuccess}</span>
          <button
            type="button"
            onClick={() => setGlobalSuccess(null)}
            className="text-[10px] font-mono underline cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Step-Up PIN Verification Panel */}
      {stepUpPrompt && (
        <div
          role="dialog"
          aria-label="Step-Up Verification Challenge"
          data-testid="memory-approval-stepup-modal"
          className="rounded-2xl border border-rose-300 dark:border-rose-500/50 bg-rose-50 dark:bg-rose-950/40 p-4 space-y-3"
        >
          <div className="flex items-center justify-between">
            <div className="font-bold text-rose-800 dark:text-rose-200 text-xs">
              Step-Up Authentication Required ({stepUpPrompt.category || "sensitive"})
            </div>
            <button
              type="button"
              onClick={() => setStepUpPrompt(null)}
              className="text-[10px] font-mono text-rose-600 dark:text-rose-300 underline cursor-pointer"
            >
              Cancel
            </button>
          </div>
          <p className="text-[11px] text-rose-700 dark:text-rose-300">
            Challenge ID: <code className="font-mono font-bold">{stepUpPrompt.challengeId}</code>. Enter the
            out-of-band step-up PIN displayed in the MYRAA operator console to authorize approving this sensitive memory.
          </p>
          {stepUpPrompt.error && (
            <div data-testid="memory-approval-stepup-error" className="text-[11px] font-semibold text-rose-700 dark:text-rose-300">
              {stepUpPrompt.error}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <input
              type="password"
              inputMode="numeric"
              data-testid="memory-approval-stepup-pin-input"
              placeholder="Enter 6-digit Step-Up PIN"
              value={stepUpPrompt.pin}
              onChange={(e) =>
                setStepUpPrompt((prev) => (prev ? { ...prev, pin: e.target.value } : null))
              }
              disabled={stepUpPrompt.verifying}
              className="flex-1 min-w-[180px] rounded-xl border border-rose-300 dark:border-rose-600 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-white"
            />
            <button
              type="button"
              data-testid="memory-approval-stepup-verify-btn"
              onClick={handleVerifyStepUpAndApprove}
              disabled={stepUpPrompt.verifying || !stepUpPrompt.pin.trim()}
              className="rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 px-3.5 py-1.5 text-xs font-bold text-white cursor-pointer"
            >
              {stepUpPrompt.verifying ? "Verifying..." : "Verify PIN & Approve"}
            </button>
          </div>
        </div>
      )}

      {/* Fetch error */}
      {fetchError && (
        <div
          role="alert"
          data-testid="memory-approval-fetch-error"
          className="rounded-2xl border border-rose-200 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/40 p-3 text-xs text-rose-700 dark:text-rose-300 font-medium flex items-center justify-between gap-2"
        >
          <span>{fetchError}</span>
          <button
            type="button"
            onClick={fetchPending}
            className="text-[10px] font-mono underline cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Loading state */}
      {loading && proposals.length === 0 && (
        <div
          data-testid="memory-approval-loading"
          className="py-10 text-center text-xs font-mono text-slate-500 dark:text-slate-400"
        >
          Loading pending proposals...
        </div>
      )}

      {/* Empty state */}
      {!loading && !fetchError && proposals.length === 0 && (
        <div
          data-testid="memory-approval-empty"
          className="py-10 text-center text-sm text-slate-500 dark:text-slate-400"
        >
          No pending memory proposals awaiting confirmation.
        </div>
      )}

      {/* Proposal list */}
      {proposals.length > 0 && (
        <div className="space-y-3" data-testid="memory-approval-list">
          {proposals.map((proposal) => {
            const action = actionStates.get(proposal.id);
            const sensitivity = getProposalSensitivityLevel(proposal);
            const sensitive = sensitivity === "SENSITIVE_STEP_UP_REQUIRED";
            const statusLabel = getProposalStatusLabel(proposal);
            const meta = extractProposalDisplayMetadata(proposal);
            const hasRelationships =
              meta.relatedIds.length > 0 ||
              meta.supersedesIds.length > 0 ||
              meta.contradictsIds.length > 0 ||
              meta.derivedFromIds.length > 0 ||
              Boolean(meta.supersededBy);
            const isActing = action?.status === "approving" || action?.status === "rejecting";

            return (
              <div
                key={proposal.id}
                data-testid={`proposal-${proposal.id}`}
                className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-4 space-y-3 shadow-xs"
              >
                {/* Proposal Header Metadata */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap gap-1.5 items-center">
                      <span
                        data-testid={`proposal-action-${proposal.id}`}
                        className={`inline-block rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold ${actionBadgeClass(proposal.action)}`}
                      >
                        {proposal.action}
                      </span>
                      <span
                        data-testid={`proposal-category-${proposal.id}`}
                        className={`inline-block rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold ${categoryBadgeClass(proposal.proposedMemory?.category)}`}
                      >
                        {proposal.proposedMemory?.category || "unknown"}
                      </span>
                      <span
                        data-testid={`proposal-sensitivity-${proposal.id}`}
                        className={`inline-block rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                          sensitive
                            ? "bg-rose-600 text-white"
                            : "bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                        }`}
                      >
                        {sensitive ? "SENSITIVE · STEP-UP REQUIRED" : "STANDARD"}
                      </span>
                      <span
                        data-testid={`proposal-status-${proposal.id}`}
                        className="inline-block rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
                      >
                        {statusLabel.toUpperCase()}
                      </span>
                      <span
                        data-testid={`proposal-scope-${proposal.id}`}
                        className="inline-block rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300"
                      >
                        SCOPE: {meta.scope.toUpperCase()}
                      </span>
                      {meta.projectId && (
                        <span
                          data-testid={`proposal-project-${proposal.id}`}
                          className="inline-block rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold bg-cyan-100 text-cyan-800 dark:bg-cyan-900/40 dark:text-cyan-300"
                        >
                          PROJECT: {meta.projectId}
                        </span>
                      )}
                      <span
                        data-testid={`proposal-verification-${proposal.id}`}
                        className="inline-block rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                      >
                        VERIFICATION: {meta.verificationStatus.toUpperCase()}
                      </span>
                    </div>
                    <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
                      ID: {proposal.id} · Owner: {proposal.userId} · Requested: {formatTimestamp(proposal.requestedAt)} · Expires: {expiresIn(proposal.expiresAt)}
                    </div>
                  </div>
                  <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400 text-right">
                    <div>Source: {proposal.source}</div>
                    <div>Confidence: {Math.round((proposal.confidence ?? 0) * 100)}%</div>
                  </div>
                </div>

                {/* Content & Provenance */}
                {(() => {
                  const activeDraft = editDrafts[proposal.id];
                  const isEditing = Boolean(editingIds[proposal.id]);
                  const canEdit = proposal.action === "CREATE" || proposal.action === "UPDATE";
                  const diffSummary = buildProposalDiffSummary(proposal, activeDraft);
                  const originalSensitive =
                    isSensitiveMemoryCategory(proposal.proposedMemory?.category) ||
                    isSensitiveMemoryCategory(proposal.proposedMemory?.cognitiveMeta?.category);

                  return (
                    <div className="space-y-2.5">
                      <div className="rounded-xl border border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 p-3 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="font-mono text-[10px] uppercase text-slate-500 dark:text-slate-400 font-medium">
                            {diffSummary.operatorEdited ? "Proposed Memory Content (Edited)" : "Proposed Memory Content"}
                          </div>
                          {canEdit && (
                            <div className="flex items-center gap-1.5">
                              {diffSummary.operatorEdited && (
                                <button
                                  type="button"
                                  data-testid={`edit-reset-btn-${proposal.id}`}
                                  onClick={() => resetDraft(proposal.id)}
                                  disabled={isActing}
                                  className="rounded-lg border border-slate-300 dark:border-slate-700 px-2 py-0.5 text-[10px] font-mono text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                >
                                  Reset
                                </button>
                              )}
                              <button
                                type="button"
                                data-testid={`edit-toggle-btn-${proposal.id}`}
                                onClick={() => toggleEditProposal(proposal)}
                                disabled={isActing}
                                className="rounded-lg border border-purple-300 dark:border-purple-500/40 bg-purple-50 dark:bg-purple-950/30 px-2 py-0.5 text-[10px] font-mono font-semibold text-purple-700 dark:text-purple-300 hover:bg-purple-100 dark:hover:bg-purple-900/40 cursor-pointer"
                              >
                                {isEditing ? "Close Editor" : "Edit Proposal"}
                              </button>
                            </div>
                          )}
                        </div>
                        {proposal.proposedMemory?.key && (
                          <div className="text-xs">
                            <span className="font-semibold text-slate-700 dark:text-slate-300">Key:</span>{" "}
                            <span className="font-mono text-slate-600 dark:text-slate-400">{proposal.proposedMemory.key}</span>
                          </div>
                        )}
                        <div
                          data-testid={`proposal-content-${proposal.id}`}
                          className="text-xs text-slate-800 dark:text-slate-200 whitespace-pre-wrap break-words"
                        >
                          {(activeDraft ? activeDraft.text : proposal.proposedMemory?.text) || (
                            <span className="italic text-slate-400">(No text payload — e.g. metadata/delete target)</span>
                          )}
                        </div>

                        {/* Inline Proposal Editor */}
                        {isEditing && canEdit && (
                          <div
                            data-testid={`proposal-editor-${proposal.id}`}
                            className="mt-2 rounded-xl border border-purple-200 dark:border-purple-500/30 bg-white dark:bg-slate-950 p-3 space-y-2"
                          >
                            <div>
                              <label
                                htmlFor={`edit-text-${proposal.id}`}
                                className="block font-mono text-[10px] uppercase text-slate-500 dark:text-slate-400 mb-1"
                              >
                                Edited Content (Re-screened via DLP, Prompt-Injection & Quality Validator)
                              </label>
                              <textarea
                                id={`edit-text-${proposal.id}`}
                                data-testid={`edit-text-input-${proposal.id}`}
                                rows={3}
                                value={activeDraft?.text ?? proposal.proposedMemory?.text ?? ""}
                                onChange={(e) => updateDraftField(proposal, "text", e.target.value)}
                                disabled={isActing}
                                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-800 dark:text-white"
                              />
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                              <div>
                                <label
                                  htmlFor={`edit-summary-${proposal.id}`}
                                  className="block font-mono text-[10px] uppercase text-slate-500 dark:text-slate-400 mb-1"
                                >
                                  Summary
                                </label>
                                <input
                                  id={`edit-summary-${proposal.id}`}
                                  data-testid={`edit-summary-input-${proposal.id}`}
                                  type="text"
                                  value={activeDraft?.summary ?? proposal.proposedMemory?.summary ?? ""}
                                  onChange={(e) => updateDraftField(proposal, "summary", e.target.value)}
                                  disabled={isActing}
                                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-800 dark:text-white"
                                />
                              </div>
                              <div>
                                <label
                                  htmlFor={`edit-category-${proposal.id}`}
                                  className="block font-mono text-[10px] uppercase text-slate-500 dark:text-slate-400 mb-1"
                                >
                                  Category {originalSensitive ? "(Sensitive Locked)" : ""}
                                </label>
                                <select
                                  id={`edit-category-${proposal.id}`}
                                  data-testid={`edit-category-select-${proposal.id}`}
                                  value={activeDraft?.category ?? String(proposal.proposedMemory?.category || "fact")}
                                  onChange={(e) => updateDraftField(proposal, "category", e.target.value)}
                                  disabled={isActing || originalSensitive}
                                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-800 dark:text-white disabled:opacity-60"
                                >
                                  <option value="fact">fact</option>
                                  <option value="preference">preference</option>
                                  <option value="project">project</option>
                                  <option value="decision">decision</option>
                                  <option value="skill">skill</option>
                                  <option value="goal">goal</option>
                                  <option value="task">task</option>
                                  <option value="relationship">relationship</option>
                                  <option value="identity">identity (step-up)</option>
                                  <option value="behavior">behavior (step-up)</option>
                                  <option value="credentials">credentials (step-up)</option>
                                </select>
                              </div>
                              <div>
                                <label
                                  htmlFor={`edit-importance-${proposal.id}`}
                                  className="block font-mono text-[10px] uppercase text-slate-500 dark:text-slate-400 mb-1"
                                >
                                  Importance
                                </label>
                                <select
                                  id={`edit-importance-${proposal.id}`}
                                  data-testid={`edit-importance-select-${proposal.id}`}
                                  value={activeDraft?.importance ?? String(proposal.proposedMemory?.importance || "medium")}
                                  onChange={(e) => updateDraftField(proposal, "importance", e.target.value)}
                                  disabled={isActing}
                                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-800 dark:text-white"
                                >
                                  <option value="low">low</option>
                                  <option value="medium">medium</option>
                                  <option value="high">high</option>
                                </select>
                              </div>
                            </div>
                            <div>
                              <label
                                htmlFor={`edit-tags-${proposal.id}`}
                                className="block font-mono text-[10px] uppercase text-slate-500 dark:text-slate-400 mb-1"
                              >
                                Tags (comma-separated)
                              </label>
                              <input
                                id={`edit-tags-${proposal.id}`}
                                data-testid={`edit-tags-input-${proposal.id}`}
                                type="text"
                                value={
                                  activeDraft?.tagsText ??
                                  (Array.isArray(proposal.proposedMemory?.tags) ? proposal.proposedMemory.tags.join(", ") : "")
                                }
                                onChange={(e) => updateDraftField(proposal, "tagsText", e.target.value)}
                                disabled={isActing}
                                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-800 dark:text-white"
                              />
                            </div>
                          </div>
                        )}

                        <div
                          data-testid={`proposal-provenance-${proposal.id}`}
                          className="text-[10px] text-slate-500 dark:text-slate-400 pt-1 border-t border-slate-200/70 dark:border-slate-800 space-y-1"
                        >
                          <div>
                            <strong>Provenance:</strong> {proposal.provenance} · <strong>Reason:</strong> {proposal.reason}
                          </div>
                          <div data-testid={`proposal-confidence-basis-${proposal.id}`}>
                            <strong>Confidence Basis:</strong> {meta.confidenceBasis}
                          </div>
                          {(proposal.proposedMemory?.sourceProvenance ||
                            proposal.proposedMemory?.structuredAttributes?.documentProvenance) && (
                            <div
                              data-testid={`proposal-doc-provenance-${proposal.id}`}
                              className="rounded-lg bg-sky-50/70 dark:bg-sky-950/30 border border-sky-200/70 dark:border-sky-800/50 px-2 py-1 text-[10px] text-sky-900 dark:text-sky-200"
                            >
                              {(() => {
                                const docP = proposal.proposedMemory?.structuredAttributes?.documentProvenance;
                                const sp = proposal.proposedMemory?.sourceProvenance;
                                return (
                                  <>
                                    <strong>Source Attribution:</strong>{" "}
                                    {docP?.documentName ? `${docP.documentName} (${docP.fileType || "doc"})` : sp?.sourceType || "source"}
                                    {docP?.sectionTitle ? ` · Section: ${docP.sectionTitle}` : ""}
                                    {typeof docP?.pageNumber === "number" ? ` · Page ${docP.pageNumber}` : ""}
                                    {sp?.reference ? ` · Ref: ${sp.reference}` : ""}
                                    {(docP?.documentContentHash || sp?.contentHash) && (
                                      <span className="ml-1 opacity-75">
                                        · Hash {(docP?.documentContentHash || sp?.contentHash || "").slice(0, 12)}
                                      </span>
                                    )}
                                  </>
                                );
                              })()}
                            </div>
                          )}
                          <div data-testid={`proposal-related-${proposal.id}`}>
                            <strong>Related Memories:</strong>{" "}
                            {hasRelationships ? (
                              <span>
                                {meta.relatedIds.length > 0 && `Related [${meta.relatedIds.join(", ")}] `}
                                {meta.supersedesIds.length > 0 && `Supersedes [${meta.supersedesIds.join(", ")}] `}
                                {meta.contradictsIds.length > 0 && `Contradicts [${meta.contradictsIds.join(", ")}] `}
                                {meta.derivedFromIds.length > 0 && `DerivedFrom [${meta.derivedFromIds.join(", ")}] `}
                                {meta.supersededBy && `SupersededBy [${meta.supersededBy}]`}
                              </span>
                            ) : (
                              <span className="italic text-slate-400">None linked</span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Before vs After Diff View */}
                      {diffSummary.hasComparison && (
                        <div
                          data-testid={`proposal-diff-panel-${proposal.id}`}
                          className="rounded-xl border border-indigo-200 dark:border-indigo-500/30 bg-indigo-50/60 dark:bg-indigo-950/30 p-3 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2 font-mono text-[10px] uppercase font-semibold text-indigo-800 dark:text-indigo-200">
                            <span>
                              Before vs After Diff ({diffSummary.beforeLabel} → {diffSummary.afterLabel})
                            </span>
                            <span>
                              {diffSummary.fieldDiffs.filter((d) => d.changed).length} field(s) changed
                            </span>
                          </div>
                          <div className="space-y-1.5">
                            {diffSummary.fieldDiffs.map((diff) => (
                              <div
                                key={diff.field}
                                data-testid={`proposal-diff-field-${proposal.id}-${diff.field}`}
                                className={`rounded-lg border px-2.5 py-1.5 text-[11px] ${
                                  diff.changed
                                    ? "border-indigo-200 dark:border-indigo-700 bg-white dark:bg-slate-900"
                                    : "border-slate-200/70 dark:border-slate-800 bg-white/50 dark:bg-slate-900/40 opacity-75"
                                }`}
                              >
                                <div className="font-mono text-[10px] uppercase font-semibold text-slate-500 dark:text-slate-400">
                                  {diff.label} {diff.changed ? "(Changed)" : "(Unchanged)"}
                                </div>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-1">
                                  <div className="rounded bg-rose-50/70 dark:bg-rose-950/30 px-2 py-1 text-rose-900 dark:text-rose-200 break-words">
                                    <span className="font-mono text-[9px] uppercase block opacity-70">Before</span>
                                    {diff.before || <span className="italic opacity-60">(empty)</span>}
                                  </div>
                                  <div className="rounded bg-emerald-50/70 dark:bg-emerald-950/30 px-2 py-1 text-emerald-900 dark:text-emerald-200 break-words">
                                    <span className="font-mono text-[9px] uppercase block opacity-70">After</span>
                                    {diff.after || <span className="italic opacity-60">(empty)</span>}
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Duplicate / Conflict Warning Banner */}
                {meta.dedupHint && (
                  <div
                    role="note"
                    data-testid={`proposal-dedup-warning-${proposal.id}`}
                    className={`rounded-xl border p-2.5 text-[11px] font-medium ${
                      meta.dedupHint.match === "conflict"
                        ? "border-rose-300 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200"
                        : "border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200"
                    }`}
                  >
                    <div className="font-bold uppercase text-[10px] font-mono">
                      {meta.dedupHint.match === "conflict"
                        ? "Potential Conflict Detected"
                        : meta.dedupHint.match === "exact"
                          ? "Exact Duplicate Match"
                          : "Similar Memory Match"}
                      {meta.dedupHint.matchedMemoryId ? ` · Match ID: ${meta.dedupHint.matchedMemoryId}` : ""}
                      {" · "}Similarity: {Math.round((meta.dedupHint.similarityScore ?? 0) * 100)}%
                      {meta.dedupHint.requiresHumanReview ? " · Human Review Required" : ""}
                    </div>
                    {meta.dedupHint.reason && (
                      <div className="mt-0.5 text-[11px]">{meta.dedupHint.reason}</div>
                    )}
                    {proposal.matchedMemoryPreview && (
                      <div
                        data-testid={`proposal-conflict-existing-${proposal.id}`}
                        className="mt-1.5 rounded-lg bg-white/70 dark:bg-slate-900/60 px-2 py-1 text-[11px] border border-current/20"
                      >
                        <span className="font-mono text-[10px] uppercase font-semibold">Existing Record: </span>
                        {proposal.matchedMemoryPreview.text}
                      </div>
                    )}
                  </div>
                )}

                {/* Optional One-Time Approval Token Override */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <label
                      htmlFor={`token-${proposal.id}`}
                      className="block font-mono text-[10px] uppercase text-slate-500 dark:text-slate-400 font-medium"
                    >
                      Approval Token (Optional Out-of-Band Override)
                    </label>
                    <input
                      id={`token-${proposal.id}`}
                      data-testid={`approval-token-input-${proposal.id}`}
                      type="text"
                      placeholder="Leave blank to confirm via authenticated operator session"
                      value={manualTokens[proposal.id] || ""}
                      onChange={(e) =>
                        setManualTokens((prev) => ({ ...prev, [proposal.id]: e.target.value }))
                      }
                      disabled={isActing}
                      className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-mono text-slate-800 dark:text-white placeholder-slate-400 disabled:opacity-50"
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor={`reason-${proposal.id}`}
                      className="block font-mono text-[10px] uppercase text-slate-500 dark:text-slate-400 font-medium"
                    >
                      Rejection Reason (Optional)
                    </label>
                    <input
                      id={`reason-${proposal.id}`}
                      data-testid={`reject-reason-input-${proposal.id}`}
                      type="text"
                      placeholder="Reason for rejecting this proposal..."
                      value={rejectReasons[proposal.id] || ""}
                      onChange={(e) =>
                        setRejectReasons((prev) => ({ ...prev, [proposal.id]: e.target.value }))
                      }
                      disabled={isActing}
                      className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-800 dark:text-white placeholder-slate-400 disabled:opacity-50"
                    />
                  </div>
                </div>

                {/* Action Result Banner */}
                {action && (
                  <div
                    role={action.status === "error" || action.status === "step_up_required" ? "alert" : "status"}
                    data-testid={`action-result-${proposal.id}`}
                    className={`rounded-xl p-2.5 text-xs font-medium ${
                      action.status === "error" || action.status === "step_up_required"
                        ? "border border-rose-200 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300"
                        : action.status === "done"
                        ? "border border-emerald-200 dark:border-emerald-500/40 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300"
                        : "border border-sky-200 dark:border-sky-500/40 bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300"
                    }`}
                  >
                    {action.status === "approving" && "Submitting operator approval to backend..."}
                    {action.status === "rejecting" && "Submitting operator rejection to backend..."}
                    {(action.status === "done" || action.status === "step_up_required") && action.message}
                    {action.status === "error" && (
                      <div className="flex items-start justify-between gap-2">
                        <span>{action.message}</span>
                        <button
                          type="button"
                          onClick={() => clearAction(proposal.id)}
                          className="text-rose-500 hover:text-rose-700 font-mono text-[10px] cursor-pointer underline shrink-0"
                        >
                          Dismiss
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Action Buttons */}
                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    data-testid={`approve-btn-${proposal.id}`}
                    onClick={() => handleApprove(proposal)}
                    disabled={isActing}
                    className="rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed px-4 py-1.5 text-xs font-bold text-white cursor-pointer shadow-xs transition"
                  >
                    {action?.status === "approving"
                      ? "Approving..."
                      : buildSafeModifiedMemoryPayload(proposal.proposedMemory, editDrafts[proposal.id])
                        ? "Save Edits & Approve"
                        : "Approve & Persist"}
                  </button>
                  <button
                    type="button"
                    data-testid={`reject-btn-${proposal.id}`}
                    onClick={() => handleReject(proposal)}
                    disabled={isActing}
                    className="rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 disabled:cursor-not-allowed px-4 py-1.5 text-xs font-bold text-white cursor-pointer shadow-xs transition"
                  >
                    {action?.status === "rejecting" ? "Rejecting..." : "Reject"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default MemoryApprovalDashboard;
