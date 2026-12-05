/**
 * MYRAA — MemoryConsolidationEngine (Phase 13.7)
 *
 * Governed consolidation, contradiction review, historical supersession, and
 * summary synthesis across canonical EnhancedMemory records.
 *
 * Design & Security Invariants:
 *   - ZERO direct disk writes: every mutation MUST route through GoverningMemoryGate.
 *   - NEVER auto-merges or destructively overwrites memories: all consolidation and
 *     conflict proposals stay `pending_approval` until explicit human authorization.
 *   - Preserves owner, project, session, and device isolation boundaries.
 *   - Preserves source provenance, epistemic verification, numeric confidence bounds
 *     (never fabricates missing scores), decision history, and relationship links.
 */

import type {
  Confidence,
  EnhancedMemory,
  KnowledgeCategory,
  MemoryComparisonClassification,
  MemoryRelationships,
  MemorySource,
  MemorySourceProvenance,
  MemoryVerificationStatus,
} from "./MemoryTypes.ts";
import { MemoryStore, memoryStore } from "./MemoryStore.ts";
import {
  HISTORICAL_CHANGE_RE,
  classifyMemoryComparison,
  findSimilarSemantic,
  isScopeCompatibleForDedup,
  mergeText,
  normalizedDuplicateSimilarity,
} from "./MemoryDeduplicator.ts";
import { memoryQualityValidator } from "./MemoryQualityValidator.ts";
import {
  memoryConfidenceEngine,
  type ConfidenceAssessment,
} from "./MemoryConfidenceEngine.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { isDlpClean } from "./SharedMemoryManager.ts";
import { EmbeddingEngine } from "../knowledge/EmbeddingEngine.ts";
import { memoryVectorIndex, type MemoryVectorIndex } from "./MemoryVectorIndex.ts";
import type { GoverningMemoryGate } from "../companion/GoverningMemoryGate.ts";
import type { MemoryWriteRequest } from "../companion/GoverningMemoryTypes.ts";

export type ConsolidationProposalKind =
  | "duplicate_merge"
  | "conflict_review"
  | "historical_supersession"
  | "summary_consolidation";

export interface DecisionHistoryEntry {
  memoryId: string;
  recordedAt: string;
  text: string;
  summary?: string;
  category: string;
  projectId?: string;
  source: MemorySource;
  sourceProvenance?: MemorySourceProvenance;
  confidence: Confidence;
  confidenceScore?: number;
  verificationStatus?: MemoryVerificationStatus;
  version?: number;
  role: "canonical_base" | "merged_duplicate" | "superseded_history" | "contradicting_claim" | "consolidated_source";
  note?: string;
}

export interface ConsolidationCandidatePlan {
  kind: ConsolidationProposalKind;
  classification: MemoryComparisonClassification | "cluster_summary";
  ownerId: string;
  projectId?: string;
  primaryMemoryId: string;
  secondaryMemoryIds: string[];
  similarityScore: number;
  rationale: string;
}

export interface GeneratedConsolidationProposals {
  plans: ConsolidationCandidatePlan[];
  requests: MemoryWriteRequest[];
  skippedReasons: Array<{ pairOrCluster: string; reason: string }>;
}

export interface ConsolidationScanOptions {
  ownerId: string;
  projectId?: string;
  sessionId?: string;
  includeSummaryConsolidation?: boolean;
  minSummaryClusterSize?: number;
  duplicateMergeStrategy?: "governed_merge" | "archive_supersede";
  actorRole?: string;
  isStepUpAuthenticated?: boolean;
  store?: MemoryStore;
  gate?: GoverningMemoryGate;
  vectorIndex?: MemoryVectorIndex;
  embeddingEngine?: EmbeddingEngine;
  memoriesOverride?: EnhancedMemory[];
}

const VERIFICATION_RANK: Record<MemoryVerificationStatus, number> = {
  test_verified: 5,
  tool_verified: 4,
  user_confirmed: 3,
  unverified: 1,
  contradicted: 0,
};

const CONFIDENCE_RANK: Record<Confidence, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

const SOURCE_RANK: Record<MemorySource, number> = {
  user_explicit: 5,
  user_confirmed: 4,
  system_generated: 3,
  conversation_extracted: 2,
  imported: 1,
};

function verificationAuthorityScore(m: EnhancedMemory): number {
  const vRank = m.verificationStatus ? (VERIFICATION_RANK[m.verificationStatus] ?? 1) : 1;
  const sRank = SOURCE_RANK[m.source] ?? 1;
  const cRank = CONFIDENCE_RANK[m.confidence] ?? 1;
  return vRank * 100 + sRank * 10 + cRank;
}

function pickCanonicalTarget(a: EnhancedMemory, b: EnhancedMemory): { target: EnhancedMemory; source: EnhancedMemory } {
  const authA = verificationAuthorityScore(a);
  const authB = verificationAuthorityScore(b);
  if (authA !== authB) {
    return authA > authB ? { target: a, source: b } : { target: b, source: a };
  }
  const lenA = (a.text || "").length + (a.summary || "").length;
  const lenB = (b.text || "").length + (b.summary || "").length;
  if (Math.abs(lenA - lenB) > 8) {
    return lenA >= lenB ? { target: a, source: b } : { target: b, source: a };
  }
  return a.createdAt <= b.createdAt ? { target: a, source: b } : { target: b, source: a };
}

function mergeTags(lists: Array<string[] | undefined>): string[] | undefined {
  const merged = Array.from(
    new Set(
      lists
        .flatMap((l) => (Array.isArray(l) ? l : []))
        .map((t) => String(t).trim())
        .filter(Boolean),
    ),
  );
  return merged.length > 0 ? merged : undefined;
}

function mergeRelationships(
  base: MemoryRelationships | undefined,
  extra: MemoryRelationships | undefined,
  additions?: Partial<MemoryRelationships>,
): MemoryRelationships {
  const uniq = (arrs: Array<string[] | undefined>): string[] | undefined => {
    const out = Array.from(new Set(arrs.flatMap((a) => (Array.isArray(a) ? a : [])).filter(Boolean)));
    return out.length > 0 ? out : undefined;
  };
  return {
    ...(base || {}),
    ...(uniq([base?.relatedMemoryIds, extra?.relatedMemoryIds, additions?.relatedMemoryIds])
      ? { relatedMemoryIds: uniq([base?.relatedMemoryIds, extra?.relatedMemoryIds, additions?.relatedMemoryIds]) }
      : {}),
    ...(uniq([base?.supersedes, extra?.supersedes, additions?.supersedes])
      ? { supersedes: uniq([base?.supersedes, extra?.supersedes, additions?.supersedes]) }
      : {}),
    ...(uniq([base?.contradicts, extra?.contradicts, additions?.contradicts])
      ? { contradicts: uniq([base?.contradicts, extra?.contradicts, additions?.contradicts]) }
      : {}),
    ...(uniq([base?.derivedFrom, extra?.derivedFrom, additions?.derivedFrom])
      ? { derivedFrom: uniq([base?.derivedFrom, extra?.derivedFrom, additions?.derivedFrom]) }
      : {}),
    ...(additions?.supersededBy || base?.supersededBy
      ? { supersededBy: additions?.supersededBy ?? base?.supersededBy }
      : {}),
  };
}

function conservativeConfidence(a: EnhancedMemory, b: EnhancedMemory): Confidence {
  const rank = Math.min(CONFIDENCE_RANK[a.confidence] ?? 2, CONFIDENCE_RANK[b.confidence] ?? 2);
  if (rank >= 3) return "high";
  if (rank === 2) return "medium";
  return "low";
}

function conservativeVerificationStatus(
  a: EnhancedMemory,
  b: EnhancedMemory,
): MemoryVerificationStatus | undefined {
  const sA = a.verificationStatus;
  const sB = b.verificationStatus;
  if (!sA && !sB) return undefined;
  if (sA === "contradicted" || sB === "contradicted") return "contradicted";
  if (sA === "unverified" || sB === "unverified") return "unverified";
  // Both are verified (or one verified + one unspecified treated cautiously)
  if (!sA || !sB) return undefined;
  return VERIFICATION_RANK[sA] <= VERIFICATION_RANK[sB] ? sA : sB;
}

function conservativeNumericScore(records: EnhancedMemory[]): number | undefined {
  const scores = records
    .map((m) => m.confidenceScore)
    .filter((s): s is number => typeof s === "number" && !Number.isNaN(s) && s >= 0 && s <= 1);
  // Never fabricate numeric scores if any participating record has no numeric score
  if (scores.length === 0 || scores.length < records.length) {
    return undefined;
  }
  return Number(Math.min(...scores).toFixed(4));
}

function buildSnapshotEntry(
  mem: EnhancedMemory,
  role: DecisionHistoryEntry["role"],
  note?: string,
): DecisionHistoryEntry {
  return {
    memoryId: mem.id,
    recordedAt: MemoryStore.now(),
    text: mem.text,
    ...(mem.summary ? { summary: mem.summary } : {}),
    category: mem.category,
    ...(mem.projectId ? { projectId: mem.projectId } : {}),
    source: mem.source,
    ...(mem.sourceProvenance ? { sourceProvenance: { ...mem.sourceProvenance } } : {}),
    confidence: mem.confidence,
    ...(typeof mem.confidenceScore === "number" ? { confidenceScore: mem.confidenceScore } : {}),
    ...(mem.verificationStatus ? { verificationStatus: mem.verificationStatus } : {}),
    version: mem.version ?? 1,
    role,
    ...(note ? { note } : {}),
  };
}

function buildConsolidatedProvenance(
  target: EnhancedMemory,
  source: EnhancedMemory,
  note: string,
): MemorySourceProvenance {
  const primary = target.sourceProvenance || source.sourceProvenance;
  const refs = [
    target.sourceProvenance?.reference || target.id,
    source.sourceProvenance?.reference || source.id,
  ].filter(Boolean);
  return {
    sourceType: primary?.sourceType ?? "consolidation",
    reference: refs.join(" + "),
    extractedAt: primary?.extractedAt || MemoryStore.now(),
    evidence: note,
  };
}

function buildMergedConsolidatedText(target: EnhancedMemory, source: EnhancedMemory, simScore: number): string {
  const candidateMerged = mergeText(target.text, source.text, simScore);
  // When both add genuinely distinct clauses across formats/summaries, preserve longer cleaner text
  if (target.text.length >= source.text.length && simScore >= 0.85) {
    return target.text;
  }
  return candidateMerged;
}

function buildMergedSummary(target: EnhancedMemory, source: EnhancedMemory): string | undefined {
  if (target.summary && source.summary) {
    const sim = normalizedDuplicateSimilarity(target.summary, source.summary);
    if (sim >= 0.75) {
      return target.summary.length >= source.summary.length ? target.summary : source.summary;
    }
    return `${target.summary}; ${source.summary}`;
  }
  return target.summary ?? source.summary;
}

function isReadableAndClean(m: EnhancedMemory): boolean {
  if (!m.text || !isDlpClean(m.text)) return false;
  const fw = outputDataFirewall.sanitizeResult(m.text, { toolName: "MemoryConsolidation" });
  return fw.redactedCount === 0;
}

/**
 * Computes conservative assessment for logging/rationale using MemoryConfidenceEngine.
 */
function summarizeAssessment(m: EnhancedMemory): ConfidenceAssessment {
  return memoryConfidenceEngine.assessConfidence(m, {
    verificationStatus: m.verificationStatus,
    isDirectSource: m.source === "user_explicit" || m.source === "user_confirmed",
    hasContradiction:
      m.verificationStatus === "contradicted" ||
      Boolean(m.relationships?.contradicts?.length),
  });
}

/**
 * Analyzes authorized memories within `ownerId` (and optional `projectId`) for:
 *   - duplicate merges (repeated summaries, paraphrases, multi-format, project decisions)
 *   - actual contradictions & unverified disagreements (conflict review)
 *   - historical changes (non-destructive supersession)
 *   - topic/project summary consolidation
 *
 * Performs NO writes on its own.
 */
export async function analyzeConsolidationCandidates(
  memories: EnhancedMemory[],
  options: ConsolidationScanOptions,
): Promise<{
  plans: ConsolidationCandidatePlan[];
  skippedReasons: Array<{ pairOrCluster: string; reason: string }>;
  scopedMemories: EnhancedMemory[];
}> {
  const ownerId = options.ownerId;
  const scopedMemories = memories.filter((m) => {
    if (m.status === "archived") return false;
    if (MemoryStore.isExpired(m)) return false;
    if (m.ownerId && m.ownerId !== ownerId) return false;
    if (!m.ownerId && ownerId !== "local_operator" && ownerId !== "default") return false;
    if (options.projectId && m.projectId && m.projectId !== options.projectId) return false;
    if (options.projectId && !m.projectId) return false;
    if (options.sessionId && m.memoryScope === "session") {
      const mSessionId = m.structuredAttributes?.sessionId as string | undefined;
      if (mSessionId && mSessionId !== options.sessionId) {
        return false;
      }
    }
    return isReadableAndClean(m);
  });

  const effectiveVectorIndex = options.vectorIndex ?? memoryVectorIndex;
  try {
    await effectiveVectorIndex.load();
  } catch {
    // Non-fatal if sidecar doesn't exist yet
  }
  const sharedEngine = options.embeddingEngine ?? effectiveVectorIndex.embeddingEngine;

  const plans: ConsolidationCandidatePlan[] = [];
  const skippedReasons: Array<{ pairOrCluster: string; reason: string }> = [];
  const pairedIds = new Set<string>();

  for (let i = 0; i < scopedMemories.length; i++) {
    const a = scopedMemories[i];
    if (pairedIds.has(a.id)) continue;

    for (let j = i + 1; j < scopedMemories.length; j++) {
      const b = scopedMemories[j];
      if (pairedIds.has(b.id)) continue;

      if (!isScopeCompatibleForDedup(a, b)) {
        skippedReasons.push({
          pairOrCluster: `${a.id}:${b.id}`,
          reason: "different_scope: owner, project, session, or device boundary differs.",
        });
        continue;
      }

      const dedup = await findSimilarSemantic(
        [a],
        {
          id: b.id,
          category: b.category,
          text: b.text,
          key: b.key,
          ownerId: b.ownerId || ownerId,
          projectId: b.projectId,
          summary: b.summary,
          knowledgeType: b.knowledgeType,
          verificationStatus: b.verificationStatus,
          source: b.source,
          confidence: b.confidence,
          confidenceScore: b.confidenceScore,
          memoryScope: b.memoryScope,
          sessionId: (b.structuredAttributes?.sessionId as string | undefined) ?? options.sessionId,
          deviceId: b.deviceId,
          createdAt: b.createdAt,
          updatedAt: b.updatedAt,
        },
        { embeddingEngine: sharedEngine, vectorIndex: effectiveVectorIndex },
      );

      const directClass = dedup.classification ?? classifyMemoryComparison(a, b, {
        semanticScore: dedup.semanticScore,
      });

      if (directClass === "different_context") {
        skippedReasons.push({
          pairOrCluster: `${a.id}:${b.id}`,
          reason: "different_context: statements apply to distinct environments/platforms/phases.",
        });
        continue;
      }

      if (directClass === "different_scope") {
        skippedReasons.push({
          pairOrCluster: `${a.id}:${b.id}`,
          reason: "different_scope: incompatible scope isolation.",
        });
        continue;
      }

      if (
        dedup.match === "exact" ||
        dedup.match === "similar" ||
        directClass === "exact_duplicate" ||
        directClass === "paraphrase_duplicate" ||
        directClass === "summary_duplicate" ||
        directClass === "project_decision_duplicate"
      ) {
        const { target, source } = pickCanonicalTarget(a, b);
        plans.push({
          kind: "duplicate_merge",
          classification: directClass,
          ownerId,
          projectId: target.projectId || source.projectId,
          primaryMemoryId: target.id,
          secondaryMemoryIds: [source.id],
          similarityScore: Number(dedup.score.toFixed(4)),
          rationale: `Duplicate/paraphrase (${directClass}, score=${dedup.score.toFixed(2)}) between '${target.id}' and '${source.id}'.`,
        });
        pairedIds.add(a.id);
        pairedIds.add(b.id);
        break;
      }

      if (directClass === "historical_change") {
        // Explicit historical-transition statement wins, else newer creation/update supersedes older record
        const aCue = HISTORICAL_CHANGE_RE.test(a.text);
        const bCue = HISTORICAL_CHANGE_RE.test(b.text);
        let superseding: EnhancedMemory;
        if (aCue !== bCue) {
          superseding = bCue ? b : a;
        } else {
          const aCreated = Date.parse(a.createdAt);
          const bCreated = Date.parse(b.createdAt);
          if (aCreated !== bCreated) {
            superseding = bCreated >= aCreated ? b : a;
          } else {
            const aTime = Date.parse(a.updatedAt || a.createdAt);
            const bTime = Date.parse(b.updatedAt || b.createdAt);
            superseding = bTime >= aTime ? b : a;
          }
        }
        const superseded = superseding.id === a.id ? b : a;
        plans.push({
          kind: "historical_supersession",
          classification: "historical_change",
          ownerId,
          projectId: superseding.projectId || superseded.projectId,
          primaryMemoryId: superseding.id,
          secondaryMemoryIds: [superseded.id],
          similarityScore: Number(dedup.score.toFixed(4)),
          rationale: `Historical update detected: '${superseding.id}' supersedes '${superseded.id}' while preserving timeline.`,
        });
        pairedIds.add(a.id);
        pairedIds.add(b.id);
        break;
      }

      if (
        directClass === "actual_contradiction" ||
        directClass === "unverified_disagreement" ||
        dedup.match === "conflict"
      ) {
        // Avoid re-proposing pairs that already link each other via `contradicts`
        const alreadyLinked =
          a.relationships?.contradicts?.includes(b.id) &&
          b.relationships?.contradicts?.includes(a.id) &&
          a.status === "needs_revalidation" &&
          b.status === "needs_revalidation";
        if (alreadyLinked) {
          skippedReasons.push({
            pairOrCluster: `${a.id}:${b.id}`,
            reason: "Already linked in relationships.contradicts under needs_revalidation.",
          });
          continue;
        }
        const { target, source } = pickCanonicalTarget(a, b);
        plans.push({
          kind: "conflict_review",
          classification: directClass === "unrelated" ? "actual_contradiction" : directClass,
          ownerId,
          projectId: target.projectId || source.projectId,
          primaryMemoryId: target.id,
          secondaryMemoryIds: [source.id],
          similarityScore: Number(dedup.score.toFixed(4)),
          rationale:
            directClass === "unverified_disagreement"
              ? `Unverified disagreement: '${source.id}' disagrees with higher-authority '${target.id}'; requires human review without overwriting.`
              : `Actual contradiction detected between '${target.id}' and '${source.id}'; requires human review.`,
        });
        pairedIds.add(a.id);
        pairedIds.add(b.id);
        break;
      }
    }
  }

  // Summary consolidation for active, non-conflicted project clusters
  if (options.includeSummaryConsolidation !== false) {
    const minCluster = Math.max(2, options.minSummaryClusterSize ?? 3);
    const conflictIds = new Set(
      plans
        .filter((p) => p.kind === "conflict_review")
        .flatMap((p) => [p.primaryMemoryId, ...p.secondaryMemoryIds]),
    );
    const duplicateSecondaryIds = new Set(
      plans.filter((p) => p.kind !== "conflict_review").flatMap((p) => p.secondaryMemoryIds),
    );

    const byProject = new Map<string, EnhancedMemory[]>();
    for (const m of scopedMemories) {
      if (!m.projectId) continue;
      if (m.status !== "active") continue;
      if (conflictIds.has(m.id) || duplicateSecondaryIds.has(m.id)) continue;
      if (m.structuredAttributes?.consolidatedSummary === true) continue;
      if (!byProject.has(m.projectId)) byProject.set(m.projectId, []);
      byProject.get(m.projectId)!.push(m);
    }

    for (const [projectId, cluster] of byProject.entries()) {
      if (cluster.length < minCluster) continue;
      const sourceIds = cluster.map((m) => m.id).sort();
      // Skip if an existing consolidated summary already covers the exact same sources
      const existingSummaryCovers = scopedMemories.some(
        (m) =>
          m.projectId === projectId &&
          m.structuredAttributes?.consolidatedSummary === true &&
          sourceIds.every((id) => m.relationships?.derivedFrom?.includes(id)),
      );
      if (existingSummaryCovers) continue;

      plans.push({
        kind: "summary_consolidation",
        classification: "cluster_summary",
        ownerId,
        projectId,
        primaryMemoryId: cluster[0].id,
        secondaryMemoryIds: cluster.slice(1).map((m) => m.id),
        similarityScore: 1,
        rationale: `Project '${projectId}' has ${cluster.length} related active memories eligible for non-destructive summary consolidation.`,
      });
    }
  }

  return { plans, skippedReasons, scopedMemories };
}

/**
 * Scans memories and queues governed, pending-approval consolidation proposals through
 * GoverningMemoryGate. Never bypasses governance or auto-deletes canonical memories.
 */
export async function generateConsolidationProposals(
  options: ConsolidationScanOptions,
): Promise<GeneratedConsolidationProposals> {
  const store = options.store ?? memoryStore;
  const gate =
    options.gate ??
    (await import("../companion/GoverningMemoryGate.ts")).governingMemoryGate;

  const allMemories = options.memoriesOverride ?? (await store.load());
  const byId = new Map(allMemories.map((m) => [m.id, m]));
  const { plans, skippedReasons } = await analyzeConsolidationCandidates(allMemories, options);
  const requests: MemoryWriteRequest[] = [];

  for (const plan of plans) {
    if (plan.kind === "duplicate_merge") {
      const target = byId.get(plan.primaryMemoryId);
      const source = byId.get(plan.secondaryMemoryIds[0]);
      if (!target || !source) continue;

      const consolidatedText = buildMergedConsolidatedText(target, source, plan.similarityScore);
      const consolidatedSummary = buildMergedSummary(target, source);
      const existingHistory = Array.isArray(target.structuredAttributes?.decisionHistory)
        ? (target.structuredAttributes!.decisionHistory as DecisionHistoryEntry[])
        : [];
      const decisionHistory: DecisionHistoryEntry[] = [
        ...existingHistory,
        buildSnapshotEntry(target, "canonical_base", `Pre-merge state before consolidating ${source.id}`),
        buildSnapshotEntry(source, "merged_duplicate", plan.rationale),
      ];
      const mergedTags = mergeTags([target.tags, source.tags]);
      const mergedConfScore = conservativeNumericScore([target, source]);
      const mergedVerif = conservativeVerificationStatus(target, source);
      const mergedConf = conservativeConfidence(target, source);
      const mergedProvenance = buildConsolidatedProvenance(target, source, plan.rationale);
      const mergedRels = mergeRelationships(target.relationships, source.relationships, {
        supersedes: [source.id],
        derivedFrom: [target.id, source.id],
        relatedMemoryIds: [source.id],
      });
      const existingAttrs = {
        ...(target.structuredAttributes || {}),
        decisionHistory,
        consolidationClassification: plan.classification,
      };

      const validation = memoryQualityValidator.validateMemory({
        category: target.category,
        text: consolidatedText,
        summary: consolidatedSummary,
        sourceProvenance: mergedProvenance,
      });
      if (!validation.valid) {
        skippedReasons.push({
          pairOrCluster: `${target.id}:${source.id}`,
          reason: `Quality validation failed: ${validation.issues.map((i) => i.message).join("; ")}`,
        });
        continue;
      }

      if (options.duplicateMergeStrategy === "archive_supersede") {
        // Non-destructive archival supersession: preserves both records in memories.json
        const targetReq = await gate.requestWrite({
          action: "UPDATE",
          proposedMemory: {
            id: target.id,
            category: target.category,
            text: consolidatedText,
            ...(consolidatedSummary ? { summary: consolidatedSummary } : {}),
            ...(mergedTags ? { tags: mergedTags } : {}),
            ...(typeof mergedConfScore === "number" ? { confidenceScore: mergedConfScore } : {}),
            ...(mergedVerif ? { verificationStatus: mergedVerif } : {}),
            confidence: mergedConf,
            sourceProvenance: mergedProvenance,
            relationships: mergedRels,
            structuredAttributes: existingAttrs,
          },
          reason: plan.rationale,
          confidence: 0.85,
          source: "system_generated",
          userId: options.ownerId,
          provenance: "MemoryConsolidationEngine.duplicate_supersede_target",
          expectedVersion: target.version ?? 1,
          actorRole: options.actorRole,
          isStepUpAuthenticated: options.isStepUpAuthenticated,
          idempotencyKey: `consolidation:dup_target:${target.id}:v${target.version ?? 1}:${source.id}:v${source.version ?? 1}`,
        });

        const sourceReq = await gate.requestWrite({
          action: "UPDATE",
          proposedMemory: {
            id: source.id,
            category: source.category,
            status: "archived",
            relationships: mergeRelationships(source.relationships, undefined, {
              supersededBy: target.id,
              relatedMemoryIds: [target.id],
            }),
            structuredAttributes: {
              ...(source.structuredAttributes || {}),
              consolidatedInto: target.id,
              consolidationClassification: plan.classification,
            },
          },
          reason: `Archive duplicate '${source.id}' superseded into canonical memory '${target.id}' (${plan.classification}).`,
          confidence: 0.85,
          source: "system_generated",
          userId: options.ownerId,
          provenance: "MemoryConsolidationEngine.duplicate_supersede_source",
          expectedVersion: source.version ?? 1,
          actorRole: options.actorRole,
          isStepUpAuthenticated: options.isStepUpAuthenticated,
          idempotencyKey: `consolidation:dup_source:${source.id}:v${source.version ?? 1}:${target.id}:v${target.version ?? 1}`,
        });
        requests.push(targetReq, sourceReq);
      } else {
        const mergeReq = await gate.requestWrite({
          action: "MERGE",
          proposedMemory: {
            id: target.id,
            category: target.category,
            mergeSourceId: source.id,
            expectedSourceVersion: source.version ?? 1,
            text: consolidatedText,
            ...(consolidatedSummary ? { summary: consolidatedSummary } : {}),
            ...(mergedTags ? { tags: mergedTags } : {}),
            ...(target.projectId || source.projectId ? { projectId: target.projectId || source.projectId } : {}),
            ...(target.knowledgeType || source.knowledgeType
              ? { knowledgeType: target.knowledgeType || source.knowledgeType }
              : {}),
            ...(typeof mergedConfScore === "number" ? { confidenceScore: mergedConfScore } : {}),
            ...(mergedVerif ? { verificationStatus: mergedVerif } : {}),
            confidence: mergedConf,
            sourceProvenance: mergedProvenance,
            relationships: mergedRels,
            structuredAttributes: existingAttrs,
          } as any,
          reason: plan.rationale,
          confidence: 0.85,
          source: "system_generated",
          userId: options.ownerId,
          provenance: "MemoryConsolidationEngine.duplicate_merge",
          expectedVersion: target.version ?? 1,
          actorRole: options.actorRole,
          isStepUpAuthenticated: options.isStepUpAuthenticated,
          idempotencyKey: `consolidation:merge:${target.id}:v${target.version ?? 1}:${source.id}:v${source.version ?? 1}`,
        });
        requests.push(mergeReq);
      }
      continue;
    }

    if (plan.kind === "historical_supersession") {
      const superseding = byId.get(plan.primaryMemoryId);
      const superseded = byId.get(plan.secondaryMemoryIds[0]);
      if (!superseding || !superseded) continue;

      const supAssessment = summarizeAssessment(superseded);
      const historyList: DecisionHistoryEntry[] = [
        ...(Array.isArray(superseding.structuredAttributes?.decisionHistory)
          ? (superseding.structuredAttributes!.decisionHistory as DecisionHistoryEntry[])
          : []),
        buildSnapshotEntry(
          superseded,
          "superseded_history",
          `Historical record superseded by '${superseding.id}' (${supAssessment.band} prior confidence).`,
        ),
      ];

      const archiveOlderReq = await gate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id: superseded.id,
          category: superseded.category,
          status: "archived",
          relationships: mergeRelationships(superseded.relationships, undefined, {
            supersededBy: superseding.id,
            relatedMemoryIds: [superseding.id],
          }),
          structuredAttributes: {
            ...(superseded.structuredAttributes || {}),
            historicalChangeSupersededBy: superseding.id,
          },
        },
        reason: plan.rationale,
        confidence: 0.85,
        source: "system_generated",
        userId: options.ownerId,
        provenance: "MemoryConsolidationEngine.historical_supersession.older",
        expectedVersion: superseded.version ?? 1,
        actorRole: options.actorRole,
        isStepUpAuthenticated: options.isStepUpAuthenticated,
        idempotencyKey: `consolidation:hist_old:${superseded.id}:v${superseded.version ?? 1}:${superseding.id}`,
      });

      const linkNewerReq = await gate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id: superseding.id,
          category: superseding.category,
          relationships: mergeRelationships(superseding.relationships, undefined, {
            supersedes: [superseded.id],
            relatedMemoryIds: [superseded.id],
          }),
          structuredAttributes: {
            ...(superseding.structuredAttributes || {}),
            decisionHistory: historyList,
          },
        },
        reason: `Link historical supersession from '${superseding.id}' to '${superseded.id}'.`,
        confidence: 0.85,
        source: "system_generated",
        userId: options.ownerId,
        provenance: "MemoryConsolidationEngine.historical_supersession.newer",
        expectedVersion: superseding.version ?? 1,
        actorRole: options.actorRole,
        isStepUpAuthenticated: options.isStepUpAuthenticated,
        idempotencyKey: `consolidation:hist_new:${superseding.id}:v${superseding.version ?? 1}:${superseded.id}`,
      });

      requests.push(archiveOlderReq, linkNewerReq);
      continue;
    }

    if (plan.kind === "conflict_review") {
      const primary = byId.get(plan.primaryMemoryId);
      const secondary = byId.get(plan.secondaryMemoryIds[0]);
      if (!primary || !secondary) continue;

      const isUnverifiedDisagreement = plan.classification === "unverified_disagreement";
      const primaryReq = await gate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id: primary.id,
          category: primary.category,
          // On unverified disagreement, keep verified record's verificationStatus intact while still flagging review
          status: "needs_revalidation",
          ...(isUnverifiedDisagreement || !primary.verificationStatus
            ? {}
            : { verificationStatus: primary.verificationStatus }),
          relationships: mergeRelationships(primary.relationships, undefined, {
            contradicts: [secondary.id],
            relatedMemoryIds: [secondary.id],
          }),
          structuredAttributes: {
            ...(primary.structuredAttributes || {}),
            conflictReview: {
              classification: plan.classification,
              conflictingMemoryId: secondary.id,
              detectedAt: MemoryStore.now(),
              rationale: plan.rationale,
            },
          },
        },
        reason: plan.rationale,
        confidence: 0.85,
        source: "system_generated",
        userId: options.ownerId,
        provenance: "MemoryConsolidationEngine.conflict_review.primary",
        expectedVersion: primary.version ?? 1,
        actorRole: options.actorRole,
        isStepUpAuthenticated: options.isStepUpAuthenticated,
        idempotencyKey: `consolidation:conflict:${primary.id}:v${primary.version ?? 1}:${secondary.id}:v${secondary.version ?? 1}`,
      });

      const secondaryReq = await gate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id: secondary.id,
          category: secondary.category,
          status: "needs_revalidation",
          verificationStatus: isUnverifiedDisagreement ? (secondary.verificationStatus ?? "unverified") : "contradicted",
          relationships: mergeRelationships(secondary.relationships, undefined, {
            contradicts: [primary.id],
            relatedMemoryIds: [primary.id],
          }),
          structuredAttributes: {
            ...(secondary.structuredAttributes || {}),
            conflictReview: {
              classification: plan.classification,
              conflictingMemoryId: primary.id,
              detectedAt: MemoryStore.now(),
              rationale: plan.rationale,
            },
          },
        },
        reason: plan.rationale,
        confidence: 0.85,
        source: "system_generated",
        userId: options.ownerId,
        provenance: "MemoryConsolidationEngine.conflict_review.secondary",
        expectedVersion: secondary.version ?? 1,
        actorRole: options.actorRole,
        isStepUpAuthenticated: options.isStepUpAuthenticated,
        idempotencyKey: `consolidation:conflict:${secondary.id}:v${secondary.version ?? 1}:${primary.id}:v${primary.version ?? 1}`,
      });

      requests.push(primaryReq, secondaryReq);
      continue;
    }

    if (plan.kind === "summary_consolidation") {
      const clusterIds = [plan.primaryMemoryId, ...plan.secondaryMemoryIds];
      const cluster = clusterIds
        .map((id) => byId.get(id))
        .filter((m): m is EnhancedMemory => Boolean(m));
      if (cluster.length < 2) continue;

      const summaryBullets = cluster.map((m) => `- ${m.summary || m.text}`).join("\n");
      const consolidatedText = `Consolidated project summary (${plan.projectId}):\n${summaryBullets}`;
      const consolidatedSummary = `Consolidated summary across ${cluster.length} ${plan.projectId} memories`;
      const clusterConfScore = conservativeNumericScore(cluster);
      const minConfRank = Math.min(...cluster.map((m) => CONFIDENCE_RANK[m.confidence] ?? 2));
      const clusterConf: Confidence = minConfRank >= 3 ? "high" : minConfRank === 2 ? "medium" : "low";
      const allVerified = cluster.every((m) => m.verificationStatus && VERIFICATION_RANK[m.verificationStatus] >= 3);
      const summaryVerif: MemoryVerificationStatus = allVerified ? "user_confirmed" : "unverified";
      const clusterTags = mergeTags([...cluster.map((m) => m.tags), ["consolidated_summary"]]);
      const decisionHistory = cluster.map((m) =>
        buildSnapshotEntry(m, "consolidated_source", "Included in governed project summary consolidation"),
      );

      const summaryReq = await gate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          category: "project",
          knowledgeType: "project_knowledge" as KnowledgeCategory,
          projectId: plan.projectId,
          memoryScope: "project",
          text: consolidatedText,
          summary: consolidatedSummary,
          tags: clusterTags,
          importance: "medium",
          confidence: clusterConf,
          ...(typeof clusterConfScore === "number" ? { confidenceScore: clusterConfScore } : {}),
          verificationStatus: summaryVerif,
          source: "system_generated",
          sourceProvenance: {
            sourceType: "consolidation",
            reference: cluster.map((m) => m.id).join(","),
            extractedAt: MemoryStore.now(),
            evidence: plan.rationale,
          },
          relationships: {
            derivedFrom: cluster.map((m) => m.id),
            relatedMemoryIds: cluster.map((m) => m.id),
          },
          structuredAttributes: {
            consolidatedSummary: true,
            sourceMemoryCount: cluster.length,
            decisionHistory,
          },
        },
        reason: plan.rationale,
        confidence: 0.8,
        source: "system_generated",
        userId: options.ownerId,
        provenance: "MemoryConsolidationEngine.summary_consolidation",
        actorRole: options.actorRole,
        isStepUpAuthenticated: options.isStepUpAuthenticated,
        idempotencyKey: `consolidation:summary:${plan.projectId}:${cluster.map((m) => `${m.id}v${m.version ?? 1}`).sort().join("+")}`,
      });

      requests.push(summaryReq);
    }
  }

  return { plans, requests, skippedReasons };
}
