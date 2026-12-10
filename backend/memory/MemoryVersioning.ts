/**
 * MYRAA — MemoryVersioning (Phase 14.5)
 *
 * Pure utilities for:
 *  1. Creating bounded, immutable, integrity-hashed content snapshots BEFORE
 *     approved UPDATE / ARCHIVE / MERGE / ROLLBACK mutations in canonical memories.json.
 *  2. Verifying stored snapshot integrity via canonical SHA-256 hash.
 *  3. Listing version history and computing current-vs-previous comparisons.
 *
 * Reuses existing MemoryStore storage and computeCanonicalPayloadHash without
 * introducing a second database or direct storage mutation path.
 */

import { computeCanonicalPayloadHash } from "../companion/GoverningMemorySecret.ts";
import type {
  EnhancedMemory,
  MemoryVersionSnapshot,
} from "./MemoryTypes.ts";

export const MAX_VERSION_SNAPSHOTS = 10;

export interface SnapshotAttribution {
  capturedReason?: string;
  capturedBy?: string;
  approvedBy?: string;
  requestId?: string;
  proofId?: string;
}

export interface MemoryVersionSummaryEntry {
  version: number;
  isCurrent: boolean;
  capturedAt: string;
  updatedAt: string;
  text: string;
  summary?: string;
  category: string;
  knowledgeType?: string;
  importance: string;
  confidence: string;
  tags?: string[];
  status: string;
  projectId?: string;
  memoryScope?: string;
  verificationStatus?: string;
  snapshotHash?: string;
  integrityValid?: boolean;
  capturedReason?: string;
  capturedBy?: string;
  approvedBy?: string;
  requestId?: string;
  proofId?: string;
}

export interface MemoryVersionFieldDiff {
  field:
    | "text"
    | "summary"
    | "category"
    | "knowledgeType"
    | "importance"
    | "confidence"
    | "tags"
    | "status"
    | "key"
    | "expiresAt"
    | "verificationStatus";
  label: string;
  before: string;
  after: string;
  changed: boolean;
}

export interface MemoryVersionComparison {
  memoryId: string;
  fromVersion: number;
  toVersion: number;
  changedFields: string[];
  fieldDiffs: MemoryVersionFieldDiff[];
  before: MemoryVersionSummaryEntry;
  after: MemoryVersionSummaryEntry;
}

function sanitizeStructuredAttrsForSnapshot(
  attrs?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!attrs || typeof attrs !== "object") return undefined;
  const copy: Record<string, unknown> = { ...attrs };
  // Prevent accidentally nesting version histories inside snapshots
  delete (copy as any).versionHistory;
  return Object.keys(copy).length > 0 ? copy : undefined;
}

function extractCanonicalSnapshotBody(
  snap: Omit<MemoryVersionSnapshot, "snapshotHash" | "capturedAt" | "capturedReason" | "capturedBy" | "approvedBy" | "requestId" | "proofId">,
): Record<string, unknown> {
  return {
    version: snap.version,
    text: snap.text,
    category: snap.category,
    ...(snap.key !== undefined ? { key: snap.key } : {}),
    ...(snap.summary !== undefined ? { summary: snap.summary } : {}),
    importance: snap.importance,
    confidence: snap.confidence,
    ...(snap.confidenceScore !== undefined ? { confidenceScore: snap.confidenceScore } : {}),
    ...(snap.confidenceBasis !== undefined ? { confidenceBasis: snap.confidenceBasis } : {}),
    ...(snap.verificationStatus !== undefined ? { verificationStatus: snap.verificationStatus } : {}),
    ...(snap.knowledgeType !== undefined ? { knowledgeType: snap.knowledgeType } : {}),
    ...(snap.tags !== undefined ? { tags: [...snap.tags] } : {}),
    status: snap.status,
    ...(snap.expiresAt !== undefined ? { expiresAt: snap.expiresAt } : {}),
    ...(snap.projectId !== undefined ? { projectId: snap.projectId } : {}),
    ...(snap.memoryScope !== undefined ? { memoryScope: snap.memoryScope } : {}),
    source: snap.source,
    ...(snap.sourceProvenance !== undefined ? { sourceProvenance: { ...snap.sourceProvenance } } : {}),
    ...(snap.relationships !== undefined ? { relationships: { ...snap.relationships } } : {}),
    ...(snap.structuredAttributes !== undefined
      ? { structuredAttributes: sanitizeStructuredAttrsForSnapshot(snap.structuredAttributes) }
      : {}),
    ...(snap.entityRefs !== undefined ? { entityRefs: snap.entityRefs.map((e) => ({ ...e })) } : {}),
    ...(snap.cognitiveMeta !== undefined ? { cognitiveMeta: { ...snap.cognitiveMeta } } : {}),
    updatedAt: snap.updatedAt,
  };
}

export function computeMemorySnapshotHash(
  snap: Omit<MemoryVersionSnapshot, "snapshotHash" | "capturedAt" | "capturedReason" | "capturedBy" | "approvedBy" | "requestId" | "proofId">,
): string {
  return computeCanonicalPayloadHash(extractCanonicalSnapshotBody(snap));
}

export function verifyMemorySnapshotIntegrity(snapshot: MemoryVersionSnapshot): boolean {
  if (!snapshot || typeof snapshot !== "object" || typeof snapshot.snapshotHash !== "string") {
    return false;
  }
  const expected = computeMemorySnapshotHash(snapshot);
  return expected === snapshot.snapshotHash;
}

export function cloneVersionSnapshot(snap: MemoryVersionSnapshot): MemoryVersionSnapshot {
  const cloned: MemoryVersionSnapshot = {
    version: snap.version,
    capturedAt: snap.capturedAt,
    snapshotHash: snap.snapshotHash,
    text: snap.text,
    category: snap.category,
    importance: snap.importance,
    confidence: snap.confidence,
    status: snap.status,
    source: snap.source,
    updatedAt: snap.updatedAt,
    ...(snap.key !== undefined ? { key: snap.key } : {}),
    ...(snap.summary !== undefined ? { summary: snap.summary } : {}),
    ...(snap.confidenceScore !== undefined ? { confidenceScore: snap.confidenceScore } : {}),
    ...(snap.confidenceBasis !== undefined ? { confidenceBasis: snap.confidenceBasis } : {}),
    ...(snap.verificationStatus !== undefined ? { verificationStatus: snap.verificationStatus } : {}),
    ...(snap.knowledgeType !== undefined ? { knowledgeType: snap.knowledgeType } : {}),
    ...(Array.isArray(snap.tags) ? { tags: [...snap.tags] } : {}),
    ...(snap.expiresAt !== undefined ? { expiresAt: snap.expiresAt } : {}),
    ...(snap.projectId !== undefined ? { projectId: snap.projectId } : {}),
    ...(snap.memoryScope !== undefined ? { memoryScope: snap.memoryScope } : {}),
    ...(snap.sourceProvenance ? { sourceProvenance: { ...snap.sourceProvenance } } : {}),
    ...(snap.relationships
      ? {
          relationships: {
            ...(snap.relationships.relatedMemoryIds
              ? { relatedMemoryIds: [...snap.relationships.relatedMemoryIds] }
              : {}),
            ...(snap.relationships.supersedes ? { supersedes: [...snap.relationships.supersedes] } : {}),
            ...(snap.relationships.supersededBy ? { supersededBy: snap.relationships.supersededBy } : {}),
            ...(snap.relationships.contradicts
              ? { contradicts: [...snap.relationships.contradicts] }
              : {}),
            ...(snap.relationships.derivedFrom
              ? { derivedFrom: [...snap.relationships.derivedFrom] }
              : {}),
          },
        }
      : {}),
    ...(snap.structuredAttributes
      ? { structuredAttributes: sanitizeStructuredAttrsForSnapshot(snap.structuredAttributes) }
      : {}),
    ...(Array.isArray(snap.entityRefs)
      ? { entityRefs: snap.entityRefs.map((e) => ({ ...e })) }
      : {}),
    ...(snap.cognitiveMeta ? { cognitiveMeta: { ...snap.cognitiveMeta } } : {}),
    ...(snap.capturedReason !== undefined ? { capturedReason: snap.capturedReason } : {}),
    ...(snap.capturedBy !== undefined ? { capturedBy: snap.capturedBy } : {}),
    ...(snap.approvedBy !== undefined ? { approvedBy: snap.approvedBy } : {}),
    ...(snap.requestId !== undefined ? { requestId: snap.requestId } : {}),
    ...(snap.proofId !== undefined ? { proofId: snap.proofId } : {}),
  };
  return cloned;
}

/**
 * Build an immutable snapshot of an existing canonical memory BEFORE an approved mutation.
 */
export function buildMemoryVersionSnapshot(
  prev: EnhancedMemory,
  attribution?: SnapshotAttribution,
): MemoryVersionSnapshot {
  const version = typeof prev.version === "number" && prev.version > 0 ? prev.version : 1;
  const baseFields: Omit<
    MemoryVersionSnapshot,
    "snapshotHash" | "capturedAt" | "capturedReason" | "capturedBy" | "approvedBy" | "requestId" | "proofId"
  > = {
    version,
    text: prev.text,
    category: prev.category,
    ...(prev.key !== undefined ? { key: prev.key } : {}),
    ...(prev.summary !== undefined ? { summary: prev.summary } : {}),
    importance: prev.importance,
    confidence: prev.confidence,
    ...(typeof prev.confidenceScore === "number" ? { confidenceScore: prev.confidenceScore } : {}),
    ...(prev.confidenceBasis !== undefined ? { confidenceBasis: prev.confidenceBasis } : {}),
    ...(prev.verificationStatus !== undefined ? { verificationStatus: prev.verificationStatus } : {}),
    ...(prev.knowledgeType !== undefined ? { knowledgeType: prev.knowledgeType } : {}),
    ...(Array.isArray(prev.tags) ? { tags: [...prev.tags] } : {}),
    status: prev.status,
    ...(prev.expiresAt !== undefined ? { expiresAt: prev.expiresAt } : {}),
    ...(prev.projectId !== undefined ? { projectId: prev.projectId } : {}),
    ...(prev.memoryScope !== undefined ? { memoryScope: prev.memoryScope } : {}),
    source: prev.source,
    ...(prev.sourceProvenance ? { sourceProvenance: { ...prev.sourceProvenance } } : {}),
    ...(prev.relationships
      ? {
          relationships: {
            ...(prev.relationships.relatedMemoryIds
              ? { relatedMemoryIds: [...prev.relationships.relatedMemoryIds] }
              : {}),
            ...(prev.relationships.supersedes ? { supersedes: [...prev.relationships.supersedes] } : {}),
            ...(prev.relationships.supersededBy ? { supersededBy: prev.relationships.supersededBy } : {}),
            ...(prev.relationships.contradicts
              ? { contradicts: [...prev.relationships.contradicts] }
              : {}),
            ...(prev.relationships.derivedFrom
              ? { derivedFrom: [...prev.relationships.derivedFrom] }
              : {}),
          },
        }
      : {}),
    ...(prev.structuredAttributes
      ? { structuredAttributes: sanitizeStructuredAttrsForSnapshot(prev.structuredAttributes) }
      : {}),
    ...(Array.isArray(prev.entityRefs) ? { entityRefs: prev.entityRefs.map((e) => ({ ...e })) } : {}),
    ...(prev.cognitiveMeta ? { cognitiveMeta: { ...prev.cognitiveMeta } } : {}),
    updatedAt: prev.updatedAt || prev.createdAt || new Date().toISOString(),
  };

  const snapshotHash = computeMemorySnapshotHash(baseFields);
  return {
    ...baseFields,
    snapshotHash,
    capturedAt: new Date().toISOString(),
    ...(attribution?.capturedReason ? { capturedReason: attribution.capturedReason } : {}),
    ...(attribution?.capturedBy ? { capturedBy: attribution.capturedBy } : {}),
    ...(attribution?.approvedBy ? { approvedBy: attribution.approvedBy } : {}),
    ...(attribution?.requestId ? { requestId: attribution.requestId } : {}),
    ...(attribution?.proofId ? { proofId: attribution.proofId } : {}),
  };
}

/**
 * Append a newly captured pre-mutation snapshot without altering prior immutable entries,
 * enforcing the bounded `maxSnapshots` retention limit.
 */
export function appendMemoryVersionSnapshot(
  existingHistory: MemoryVersionSnapshot[] | undefined,
  prev: EnhancedMemory,
  attribution?: SnapshotAttribution,
  maxSnapshots: number = MAX_VERSION_SNAPSHOTS,
): MemoryVersionSnapshot[] {
  const newSnap = buildMemoryVersionSnapshot(prev, attribution);
  const existing = Array.isArray(existingHistory)
    ? existingHistory.map(cloneVersionSnapshot).filter((s) => s.version !== newSnap.version)
    : [];
  const combined = [...existing, newSnap];
  if (combined.length > maxSnapshots) {
    return combined.slice(combined.length - maxSnapshots);
  }
  return combined;
}

export function findSnapshotByVersion(
  memory: EnhancedMemory,
  targetVersion: number,
): MemoryVersionSnapshot | undefined {
  if (!Array.isArray(memory.versionHistory)) return undefined;
  return memory.versionHistory.find((s) => s.version === targetVersion);
}

export function getLatestPreviousSnapshot(memory: EnhancedMemory): MemoryVersionSnapshot | undefined {
  if (!Array.isArray(memory.versionHistory) || memory.versionHistory.length === 0) {
    return undefined;
  }
  const currentVersion = memory.version ?? 1;
  const prior = memory.versionHistory
    .filter((s) => s.version < currentVersion)
    .sort((a, b) => b.version - a.version);
  return prior[0] ?? memory.versionHistory[memory.versionHistory.length - 1];
}

function snapshotToSummary(
  snap: MemoryVersionSnapshot,
  verify = true,
): MemoryVersionSummaryEntry {
  return {
    version: snap.version,
    isCurrent: false,
    capturedAt: snap.capturedAt,
    updatedAt: snap.updatedAt,
    text: snap.text,
    summary: snap.summary,
    category: snap.category,
    knowledgeType: snap.knowledgeType,
    importance: snap.importance,
    confidence: snap.confidence,
    tags: snap.tags ? [...snap.tags] : undefined,
    status: snap.status,
    projectId: snap.projectId,
    memoryScope: snap.memoryScope,
    verificationStatus: snap.verificationStatus,
    snapshotHash: snap.snapshotHash,
    ...(verify ? { integrityValid: verifyMemorySnapshotIntegrity(snap) } : {}),
    capturedReason: snap.capturedReason,
    capturedBy: snap.capturedBy,
    approvedBy: snap.approvedBy,
    requestId: snap.requestId,
    proofId: snap.proofId,
  };
}

function currentToSummary(memory: EnhancedMemory): MemoryVersionSummaryEntry {
  const version = memory.version ?? 1;
  return {
    version,
    isCurrent: true,
    capturedAt: memory.updatedAt || memory.createdAt,
    updatedAt: memory.updatedAt || memory.createdAt,
    text: memory.text,
    summary: memory.summary,
    category: memory.category,
    knowledgeType: memory.knowledgeType,
    importance: memory.importance,
    confidence: memory.confidence,
    tags: memory.tags ? [...memory.tags] : undefined,
    status: memory.status,
    projectId: memory.projectId,
    memoryScope: memory.memoryScope,
    verificationStatus: memory.verificationStatus,
  };
}

/**
 * List available versions (immutable prior snapshots + current version) sorted descending.
 */
export function listMemoryVersions(memory: EnhancedMemory): MemoryVersionSummaryEntry[] {
  const currentVersion = memory.version ?? 1;
  const snapshots = Array.isArray(memory.versionHistory)
    ? memory.versionHistory
        .filter((s) => s.version !== currentVersion)
        .map((s) => snapshotToSummary(s, true))
    : [];
  const all = [currentToSummary(memory), ...snapshots];
  return all.sort((a, b) => b.version - a.version);
}

/**
 * Compare two versions of a memory (defaults to latest previous snapshot vs current version).
 * Verifies cryptographic integrity of any referenced snapshot before returning comparison.
 */
export function compareMemoryVersions(
  memory: EnhancedMemory,
  opts?: { fromVersion?: number; toVersion?: number },
): MemoryVersionComparison {
  const currentVersion = memory.version ?? 1;
  const toVer = opts?.toVersion ?? currentVersion;

  let beforeEntry: MemoryVersionSummaryEntry;
  if (opts?.fromVersion !== undefined) {
    if (opts.fromVersion === currentVersion) {
      beforeEntry = currentToSummary(memory);
    } else {
      const snap = findSnapshotByVersion(memory, opts.fromVersion);
      if (!snap) {
        throw new Error(
          `ROLLBACK_VERSION_NOT_FOUND: Version v${opts.fromVersion} does not exist in history for memory '${memory.id}'.`,
        );
      }
      if (!verifyMemorySnapshotIntegrity(snap)) {
        throw new Error(
          `SNAPSHOT_TAMPERED: Version snapshot v${opts.fromVersion} for memory '${memory.id}' failed integrity verification.`,
        );
      }
      beforeEntry = snapshotToSummary(snap, true);
    }
  } else {
    const prevSnap = getLatestPreviousSnapshot(memory);
    if (!prevSnap) {
      throw new Error(
        `ROLLBACK_VERSION_NOT_FOUND: Memory '${memory.id}' has no previous version snapshot to compare.`,
      );
    }
    if (!verifyMemorySnapshotIntegrity(prevSnap)) {
      throw new Error(
        `SNAPSHOT_TAMPERED: Previous version snapshot v${prevSnap.version} for memory '${memory.id}' failed integrity verification.`,
      );
    }
    beforeEntry = snapshotToSummary(prevSnap, true);
  }

  let afterEntry: MemoryVersionSummaryEntry;
  if (toVer === currentVersion) {
    afterEntry = currentToSummary(memory);
  } else {
    const snap = findSnapshotByVersion(memory, toVer);
    if (!snap) {
      throw new Error(
        `ROLLBACK_VERSION_NOT_FOUND: Target comparison version v${toVer} does not exist in history for memory '${memory.id}'.`,
      );
    }
    if (!verifyMemorySnapshotIntegrity(snap)) {
      throw new Error(
        `SNAPSHOT_TAMPERED: Version snapshot v${toVer} for memory '${memory.id}' failed integrity verification.`,
      );
    }
    afterEntry = snapshotToSummary(snap, true);
  }

  const candidateFields: Array<{
    field: MemoryVersionFieldDiff["field"];
    label: string;
    before: string;
    after: string;
  }> = [
    { field: "text", label: "Content", before: beforeEntry.text || "", after: afterEntry.text || "" },
    {
      field: "summary",
      label: "Summary",
      before: beforeEntry.summary || "",
      after: afterEntry.summary || "",
    },
    {
      field: "category",
      label: "Category",
      before: beforeEntry.category || "",
      after: afterEntry.category || "",
    },
    {
      field: "knowledgeType",
      label: "Knowledge Type",
      before: beforeEntry.knowledgeType || "",
      after: afterEntry.knowledgeType || "",
    },
    {
      field: "importance",
      label: "Importance",
      before: beforeEntry.importance || "",
      after: afterEntry.importance || "",
    },
    {
      field: "confidence",
      label: "Confidence",
      before: beforeEntry.confidence || "",
      after: afterEntry.confidence || "",
    },
    {
      field: "tags",
      label: "Tags",
      before: Array.isArray(beforeEntry.tags) ? beforeEntry.tags.join(", ") : "",
      after: Array.isArray(afterEntry.tags) ? afterEntry.tags.join(", ") : "",
    },
    {
      field: "status",
      label: "Status",
      before: beforeEntry.status || "",
      after: afterEntry.status || "",
    },
    {
      field: "verificationStatus",
      label: "Verification",
      before: beforeEntry.verificationStatus || "",
      after: afterEntry.verificationStatus || "",
    },
  ];

  const fieldDiffs: MemoryVersionFieldDiff[] = candidateFields.map((item) => ({
    ...item,
    changed: item.before !== item.after,
  }));

  return {
    memoryId: memory.id,
    fromVersion: beforeEntry.version,
    toVersion: afterEntry.version,
    changedFields: fieldDiffs.filter((f) => f.changed).map((f) => f.field),
    fieldDiffs,
    before: beforeEntry,
    after: afterEntry,
  };
}
