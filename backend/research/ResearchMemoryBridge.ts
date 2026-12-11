/**
 * MYRAA — Phase 15.4: Governed Research-to-Memory Bridge (`ResearchMemoryBridge`)
 *
 * Transforms epistemically verified `ResearchClaim[]` / `SynthesizedResearchResult`
 * into atomic `EnhancedMemory` candidates (`knowledgeType: "research_knowledge"`,
 * `epistemicOrigin: "externally_verified"`) and routes every eligible candidate
 * exclusively through `GoverningMemoryGate` (`status: "pending_approval"`).
 *
 * Security & Governance Invariants:
 *   - Enforces actor authentication, non-read-only RBAC, Emergency Stop, and LOCKDOWN.
 *   - Accepts ONLY `VERIFIED_CONCLUSION` or `CORROBORATED` claims with confidence >= 0.70,
 *     zero unresolved HIGH/CRITICAL contradictions, valid non-UNKNOWN provenance,
 *     and zero prompt-injection or DLP violations.
 *   - Rejects HYPOTHESIS, UNKNOWN, CONTRADICTED, INSUFFICIENT_EVIDENCE, and UNVERIFIED claims.
 *   - Preserves citations, canonical URLs, published/fetched timestamps, reliability metrics,
 *     and SHA-256 content hashes.
 *   - Validates every candidate via `MemoryQualityValidator` and checks scoped duplicates /
 *     contradictions via `MemoryDeduplicator` (`findSimilarSemantic`).
 *   - NEVER writes unapproved findings directly to `MemoryStore`, `MemoryVectorIndex`,
 *     or `KnowledgeGraphStore`.
 */

import crypto from "crypto";
import type {
  CitationEntry,
  ContradictionRecord,
  ResearchClaim,
  ResearchSource,
  SynthesizedResearchResult,
} from "./AdvancedResearchTypes.ts";
import { advancedResearchCoordinator } from "./AdvancedResearchCoordinator.ts";
import { researchSecurityGate } from "./ResearchSecurityGate.ts";
import type {
  DeduplicationResult,
  EnhancedMemory,
  MemorySourceProvenance,
} from "../memory/MemoryTypes.ts";
import type { MemoryWriteRequest as GateWriteRequest } from "../companion/GoverningMemoryTypes.ts";
import { memoryQualityValidator } from "../memory/MemoryQualityValidator.ts";
import {
  findSimilarSemantic,
  normalizedDuplicateSimilarity,
} from "../memory/MemoryDeduplicator.ts";
import { memoryManager, type MemoryManager } from "../memory/MemoryManager.ts";
import { MemoryStore } from "../memory/MemoryStore.ts";
import { memoryFreshnessEngine } from "../memory/MemoryFreshnessEngine.ts";
import { memoryVectorIndex } from "../memory/MemoryVectorIndex.ts";
import { governingMemoryGate, type GoverningMemoryGate } from "../companion/GoverningMemoryGate.ts";
import { isDlpClean } from "../memory/SharedMemoryManager.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { contentSanitizer } from "../security/ContentSanitizer.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";

export const MAX_RESEARCH_PROPOSALS_PER_REQUEST = 15;
export const MIN_RESEARCH_PROPOSAL_CONFIDENCE = 0.70;

const READ_ONLY_ROLES = new Set(["guest", "read_only"]);
const EMBEDDED_DELIMITER_RE = /<<<\s*\/?\s*UNTRUSTED[^>]*>>>/i;
const ALLOWED_VERIFICATION_STATUSES = new Set(["VERIFIED_CONCLUSION", "CORROBORATED"]);

export interface ResearchMemoryBridgeOptions {
  ownerId: string;
  actorRole?: string;
  sessionId?: string;
  projectId?: string;
  projectName?: string;
  isStepUpAuthenticated?: boolean;
  maxProposals?: number;
  nowIso?: string;
  memoryManagerOverride?: Pick<MemoryManager, "load">;
  gateOverride?: Pick<GoverningMemoryGate, "requestWrite">;
}

export interface ResearchMemoryProposalInput extends ResearchMemoryBridgeOptions {
  researchSessionId?: string;
  synthesizedResult?: SynthesizedResearchResult;
  claims?: ResearchClaim[];
  sources?: ResearchSource[];
  contradictions?: ContradictionRecord[];
  citations?: CitationEntry[];
}

export interface RejectedResearchClaimSummary {
  claimId?: string;
  claimText: string;
  reasons: string[];
  securityBlocked: boolean;
  errorCode: string;
}

export interface ResearchMemoryProposalSummary {
  requestId: string;
  claimId: string;
  action: "CREATE";
  status: "pending_approval";
  knowledgeType: "research_knowledge";
  category: "fact";
  text: string;
  summary: string;
  projectId?: string;
  memoryScope: "owner" | "project";
  confidenceScore: number;
  sourceUrl: string;
  canonicalUrl: string;
  citationId?: string;
  publishedAt?: string;
  fetchedAt: string;
  contentHash: string;
  sourceReliabilityComposite: number;
  comparisonOutcome: "new" | "duplicate" | "similar_update" | "conflict_flag";
  dedupHint?: GateWriteRequest["dedupHint"];
  sourceProvenance: MemorySourceProvenance;
}

export interface ResearchMemoryProposalResult {
  ok: true;
  status: "pending_approval" | "no_candidates";
  researchSessionId?: string;
  totalEvaluated: number;
  eligibleCount: number;
  proposedCount: number;
  rejectedCount: number;
  duplicatesSkipped: number;
  proposals: ResearchMemoryProposalSummary[];
  requests: GateWriteRequest[];
  rejectedClaims: RejectedResearchClaimSummary[];
  comparisons: Array<{
    claimId: string;
    text: string;
    outcome: "new" | "duplicate" | "similar_update" | "conflict_flag";
    matchedMemoryId?: string;
    classification?: string;
    reason?: string;
  }>;
}

export interface ResearchReverifyCallbackResult {
  updatedText?: string;
  summary?: string;
  sourceUrl?: string;
  canonicalUrl?: string;
  publishedAt?: string;
  fetchedAt?: string;
  contradicted?: boolean;
  contradictedByMemoryId?: string;
  reason?: string;
}

export interface ResearchReverificationSweepOptions {
  ownerId?: string;
  actorRole?: string;
  sessionId?: string;
  projectId?: string;
  isStepUpAuthenticated?: boolean;
  maxProposals?: number;
  nowIso?: string;
  /** Optional read-only remote/live verification hook (defaults to metadata + peer-conflict scan). */
  performLiveCheck?: boolean;
  reverifyFn?: (memory: EnhancedMemory) => Promise<ResearchReverifyCallbackResult | null>;
  memoryManagerOverride?: Pick<MemoryManager, "load">;
  gateOverride?: Pick<GoverningMemoryGate, "requestWrite" | "listPendingRequests">;
}

export interface ResearchReverificationProposalItem {
  requestId: string;
  memoryId: string;
  proposalKind: "MARK_CONTRADICTED" | "UPDATE";
  status: "pending_approval";
  reason: string;
  ageDays?: number;
  isStale: boolean;
  isContradicted: boolean;
  projectId?: string;
}

export interface ResearchReverificationSweepResult {
  ok: true;
  readOnly: true;
  scannedCount: number;
  staleDetected: number;
  contradictionsDetected: number;
  proposedCount: number;
  skippedPendingCount: number;
  proposals: ResearchReverificationProposalItem[];
  requests: Awaited<ReturnType<GoverningMemoryGate["requestWrite"]>>[];
}

export class ResearchMemoryBridge {
  /**
   * Evaluate research findings and propose eligible, verified claims to GoverningMemoryGate.
   * All proposals stay strictly pending human approval; zero direct MemoryStore/Vector/KG writes.
   */
  public async proposeFromResearch(
    input: ResearchMemoryProposalInput,
  ): Promise<ResearchMemoryProposalResult> {
    this._assertActorAndSystemActive(input);

    // 1. Hydrate claims, sources, contradictions, and citations
    const hydrated = this._hydrateInputs(input);
    const maxProposals =
      typeof input.maxProposals === "number" && input.maxProposals > 0
        ? Math.min(input.maxProposals, MAX_RESEARCH_PROPOSALS_PER_REQUEST)
        : MAX_RESEARCH_PROPOSALS_PER_REQUEST;

    const sourceById = new Map<string, ResearchSource>();
    const sourceByUrl = new Map<string, ResearchSource>();
    for (const src of hydrated.sources) {
      if (src.id) sourceById.set(src.id, src);
      if (src.url) sourceByUrl.set(src.url, src);
    }

    const citationByClaimId = new Map<string, CitationEntry>();
    const citationByUrl = new Map<string, CitationEntry>();
    for (const cit of hydrated.citations) {
      if (cit.claimId) citationByClaimId.set(cit.claimId, cit);
      if (cit.sourceUrl) citationByUrl.set(cit.sourceUrl, cit);
    }

    const activeMemMgr = input.memoryManagerOverride ?? memoryManager;
    const activeGate = input.gateOverride ?? governingMemoryGate;
    const existingMemories = await activeMemMgr.load();
    const nowIso = input.nowIso || new Date().toISOString();

    const rejectedClaims: RejectedResearchClaimSummary[] = [];
    const proposals: ResearchMemoryProposalSummary[] = [];
    const requests: GateWriteRequest[] = [];
    const comparisons: ResearchMemoryProposalResult["comparisons"] = [];
    const acceptedTextsInBatch: string[] = [];

    let eligibleCount = 0;
    let duplicatesSkipped = 0;

    for (const claim of hydrated.claims) {
      if (proposals.length >= maxProposals) break;

      const source =
        sourceById.get(claim.sourceId) || sourceByUrl.get(claim.sourceUrl);
      const citation =
        citationByClaimId.get(claim.id) || citationByUrl.get(claim.sourceUrl);

      // 2. Epistemic + Provenance + Contradiction + DLP + Injection Screening
      const eligibility = await this._screenClaimEligibility(
        claim,
        source,
        hydrated.contradictions,
        input,
      );
      if ("reasons" in eligibility) {
        rejectedClaims.push({
          claimId: claim.id,
          claimText: String(claim.claim || "").slice(0, 200),
          reasons: eligibility.reasons,
          securityBlocked: eligibility.securityBlocked,
          errorCode: eligibility.errorCode,
        });
        continue;
      }

      // 3. Build canonical atomic EnhancedMemory candidate
      const canonicalUrl =
        claim.provenance?.canonicalUrl ||
        source?.reliability?.canonicalUrl ||
        claim.sourceUrl;
      const publishedAt =
        claim.publishedAt ||
        citation?.publishedAt ||
        source?.publishedAt ||
        source?.reliability?.publishedAt;
      const fetchedAtMs =
        claim.provenance?.fetchedAt || source?.fetchedAt || claim.extractedAt || Date.now();
      const fetchedAtIso = new Date(fetchedAtMs).toISOString();
      const extractedAtIso = new Date(claim.extractedAt || fetchedAtMs).toISOString();

      const cleanClaimText = claim.claim.trim();
      const cleanEvidence = claim.evidence.trim();
      const cleanTitle = (claim.sourceTitle || source?.title || canonicalUrl).trim();
      const contentHash = crypto
        .createHash("sha256")
        .update(`${canonicalUrl}\n${cleanClaimText}\n${cleanEvidence}`)
        .digest("hex");

      const scope: "owner" | "project" =
        input.projectId && input.projectId.trim().length > 0 ? "project" : "owner";
      const projectId = scope === "project" ? input.projectId!.trim() : undefined;

      const sourceProvenance: MemorySourceProvenance = {
        sourceType: "research_source",
        reference: canonicalUrl,
        evidence: cleanEvidence,
        extractedAt: fetchedAtIso,
        epistemicOrigin: "externally_verified",
        contentHash,
      };

      const reliabilityComposite = Number(
        (claim.reliability?.composite ?? source?.reliability?.composite ?? 0).toFixed(4),
      );
      const confidenceScore = Number(
        Math.max(0, Math.min(1, claim.confidence)).toFixed(4),
      );

      const confidenceBasis = [
        `Research verification=${claim.verificationStatus}`,
        `label=${claim.epistemicLabel || "FACT"}`,
        `sourceType=${claim.sourceType}`,
        `reliability=${reliabilityComposite.toFixed(2)}`,
        citation?.citationId ? `citation=${citation.citationId}` : `url=${canonicalUrl}`,
      ].join("; ");

      const tags: string[] = [
        "research_knowledge",
        `source:${claim.sourceType.toLowerCase()}`,
        `status:${String(claim.verificationStatus).toLowerCase()}`,
      ];
      if (claim.version) tags.push(`version:${claim.version}`);
      if (projectId) tags.push(`project:${projectId}`);

      const candidate: Partial<EnhancedMemory> = {
        category: "fact",
        knowledgeType: "research_knowledge",
        text: cleanClaimText,
        summary: cleanClaimText.slice(0, 260),
        importance: reliabilityComposite >= 0.85 ? "high" : "medium",
        confidence: confidenceScore >= 0.85 ? "high" : "medium",
        confidenceScore,
        confidenceBasis,
        source: "imported",
        verificationStatus: "tool_verified",
        ownerId: input.ownerId.trim(),
        memoryScope: scope,
        ...(projectId ? { projectId } : {}),
        sourceProvenance,
        tags,
        structuredAttributes: {
          citationId: citation?.citationId,
          sourceUrl: claim.sourceUrl,
          canonicalUrl,
          sourceTitle: cleanTitle,
          sourceType: claim.sourceType,
          ...(publishedAt ? { publishedAt } : {}),
          fetchedAt: fetchedAtIso,
          extractedAt: extractedAtIso,
          contentHash,
          ...(source?.contentHash ? { sourceContentHash: source.contentHash } : {}),
          verificationStatus: claim.verificationStatus,
          epistemicLabel: claim.epistemicLabel,
          sourceReliability: {
            sourceType: claim.reliability?.sourceType || claim.sourceType,
            sourceAuthority: claim.reliability?.sourceAuthority,
            recency: claim.reliability?.recency,
            specificity: claim.reliability?.specificity,
            corroboration: claim.reliability?.corroboration,
            versionMatch: claim.reliability?.versionMatch,
            composite: reliabilityComposite,
            independence: claim.reliability?.independence,
            relevance: claim.reliability?.relevance,
          },
          ...(claim.version ? { version: claim.version } : {}),
        },
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      // 4. MemoryQualityValidator enforcement
      const qualityResult = memoryQualityValidator.validateExtractedCandidate(candidate, {
        expectedOwnerId: input.ownerId.trim(),
        expectedProjectId: projectId,
      });

      if (!qualityResult.valid) {
        const errorReasons = qualityResult.issues
          .filter((i) => i.severity === "error")
          .map((i) => `${i.field}: ${i.message}`);
        const hasDlp = errorReasons.some((r) => r.includes("DLP"));
        const hasInj = errorReasons.some((r) => r.includes("PROMPT_INJECTION"));
        if (hasDlp || hasInj) {
          this._auditSecurityBlock(
            input,
            claim.sourceUrl || claim.id,
            hasInj ? "PROMPT_INJECTION_DETECTED" : "TOOL_BLOCKED",
            errorReasons.join(" | "),
          );
        }
        rejectedClaims.push({
          claimId: claim.id,
          claimText: cleanClaimText.slice(0, 200),
          reasons: errorReasons,
          securityBlocked: hasDlp || hasInj,
          errorCode: hasInj
            ? "PROMPT_INJECTION_BLOCKED"
            : hasDlp
              ? "DLP_SECRET_REJECTED"
              : "QUALITY_VALIDATION_FAILED",
        });
        continue;
      }

      eligibleCount++;

      // 5. Intra-batch duplicate guard + Scoped MemoryDeduplicator comparison
      const intraDuplicate = acceptedTextsInBatch.some(
        (prev) => normalizedDuplicateSimilarity(prev, cleanClaimText) >= 0.90,
      );
      if (intraDuplicate) {
        duplicatesSkipped++;
        comparisons.push({
          claimId: claim.id,
          text: cleanClaimText,
          outcome: "duplicate",
          classification: "intra_batch_duplicate",
          reason: "Duplicate claim already queued within the same research proposal batch.",
        });
        continue;
      }

      const dedup: DeduplicationResult = await findSimilarSemantic(
        existingMemories,
        {
          category: "fact",
          text: cleanClaimText,
          ownerId: input.ownerId.trim(),
          projectId,
          summary: candidate.summary,
          knowledgeType: "research_knowledge",
          verificationStatus: "tool_verified",
          source: "imported",
          confidence: candidate.confidence,
          confidenceScore,
          memoryScope: scope,
          sessionId: input.sessionId,
        },
        { vectorIndex: memoryVectorIndex },
      );

      let comparisonOutcome: ResearchMemoryProposalSummary["comparisonOutcome"] = "new";
      if (dedup.match === "exact" && dedup.existing) {
        duplicatesSkipped++;
        comparisons.push({
          claimId: claim.id,
          text: cleanClaimText,
          outcome: "duplicate",
          matchedMemoryId: dedup.existing.id,
          classification: dedup.classification,
          reason: dedup.reason || "Exact match already exists in scoped MemoryStore.",
        });
        continue;
      }

      let dedupHint: GateWriteRequest["dedupHint"];
      if (dedup.match === "conflict" && dedup.existing) {
        comparisonOutcome = "conflict_flag";
        candidate.relationships = {
          ...(candidate.relationships || {}),
          contradicts: [dedup.existing.id],
        };
        dedupHint = {
          match: "conflict",
          matchedMemoryId: dedup.existing.id,
          similarityScore: Number(dedup.score.toFixed(4)),
          requiresHumanReview: true,
          reason: dedup.reason || "Research claim conflicts with existing scoped memory.",
        };
      } else if (dedup.match === "similar" && dedup.existing) {
        comparisonOutcome = "similar_update";
        dedupHint = {
          match: "similar",
          matchedMemoryId: dedup.existing.id,
          similarityScore: Number(dedup.score.toFixed(4)),
          requiresHumanReview: true,
          reason: dedup.reason || "Research claim closely overlaps existing scoped memory.",
        };
      }

      comparisons.push({
        claimId: claim.id,
        text: cleanClaimText,
        outcome: comparisonOutcome,
        ...(dedup.existing ? { matchedMemoryId: dedup.existing.id } : {}),
        ...(dedup.classification ? { classification: dedup.classification } : {}),
        ...(dedup.reason ? { reason: dedup.reason } : {}),
      });

      // 6. Route strictly through GoverningMemoryGate (always pending_approval)
      const reason =
        comparisonOutcome === "conflict_flag"
          ? `Verified research claim conflicts with memory '${dedup.existing?.id}' (source: ${canonicalUrl})`
          : comparisonOutcome === "similar_update"
            ? `Verified research claim overlaps memory '${dedup.existing?.id}' (source: ${canonicalUrl})`
            : `Verified research claim (${claim.verificationStatus}) from ${claim.sourceType}: ${canonicalUrl}`;

      const writeReq = await activeGate.requestWrite({
        action: "CREATE",
        proposedMemory: candidate as any,
        reason,
        confidence: confidenceScore,
        source: "imported",
        userId: input.ownerId.trim(),
        actorRole: input.actorRole,
        provenance: "ResearchMemoryBridge.proposeFromResearch",
        sessionId: input.sessionId,
        isStepUpAuthenticated: Boolean(input.isStepUpAuthenticated),
        ...(dedupHint ? { dedupHint } : {}),
      });

      if (writeReq.status !== "pending_approval" || writeReq.approved !== undefined) {
        throw new Error(
          `GOVERNANCE_INVARIANT_VIOLATION: Research proposal '${writeReq.id}' must remain pending_approval prior to explicit human confirmation.`,
        );
      }

      acceptedTextsInBatch.push(cleanClaimText);
      requests.push(writeReq);
      proposals.push({
        requestId: writeReq.id,
        claimId: claim.id,
        action: "CREATE",
        status: "pending_approval",
        knowledgeType: "research_knowledge",
        category: "fact",
        text: cleanClaimText,
        summary: candidate.summary!,
        ...(projectId ? { projectId } : {}),
        memoryScope: scope,
        confidenceScore,
        sourceUrl: claim.sourceUrl,
        canonicalUrl,
        ...(citation?.citationId ? { citationId: citation.citationId } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        fetchedAt: fetchedAtIso,
        contentHash,
        sourceReliabilityComposite: reliabilityComposite,
        comparisonOutcome,
        ...(writeReq.dedupHint ? { dedupHint: writeReq.dedupHint } : {}),
        sourceProvenance,
      });
    }

    return {
      ok: true,
      status: proposals.length > 0 ? "pending_approval" : "no_candidates",
      ...(hydrated.researchSessionId ? { researchSessionId: hydrated.researchSessionId } : {}),
      totalEvaluated: hydrated.claims.length,
      eligibleCount,
      proposedCount: proposals.length,
      rejectedCount: rejectedClaims.length,
      duplicatesSkipped,
      proposals,
      requests,
      rejectedClaims,
      comparisons,
    };
  }

  // ---------------------------------------------------------------------------
  // Private Security & Eligibility Screening Helpers
  // ---------------------------------------------------------------------------

  private _assertActorAndSystemActive(opts: ResearchMemoryBridgeOptions): void {
    if (!opts.ownerId || !opts.ownerId.trim()) {
      throw new Error(
        "UNAUTHORIZED_ACTOR: Authenticated ownerId is required to propose research memories.",
      );
    }
    if (opts.actorRole && READ_ONLY_ROLES.has(opts.actorRole.toLowerCase())) {
      throw new Error(
        `FORBIDDEN_ROLE: Role '${opts.actorRole}' is not permitted to propose research memories.`,
      );
    }
    if (emergencyStopCoordinator.isActive()) {
      throw new Error(
        "EMERGENCY_STOP_ACTIVE: Research-to-memory proposals are halted during Emergency Stop.",
      );
    }
    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      throw new Error(
        "SECURITY_LOCKDOWN_ACTIVE: Research-to-memory proposals are blocked in LOCKDOWN mode.",
      );
    }
  }

  private _hydrateInputs(input: ResearchMemoryProposalInput): {
    researchSessionId?: string;
    claims: ResearchClaim[];
    sources: ResearchSource[];
    contradictions: ContradictionRecord[];
    citations: CitationEntry[];
  } {
    let session = undefined;
    const lookupSessionId =
      input.researchSessionId || input.synthesizedResult?.sessionId;
    if (lookupSessionId) {
      session = advancedResearchCoordinator.getSession(lookupSessionId);
    }

    const resultClaims = input.synthesizedResult?.epistemicSummary
      ? [
          ...input.synthesizedResult.epistemicSummary.verifiedConclusions,
          ...input.synthesizedResult.epistemicSummary.facts,
          ...input.synthesizedResult.epistemicSummary.inferences,
          ...input.synthesizedResult.epistemicSummary.hypotheses,
        ]
      : [];

    const claims =
      (Array.isArray(input.claims) && input.claims.length > 0
        ? input.claims
        : resultClaims.length > 0
          ? resultClaims
          : session?.claims) || [];

    const sources =
      (Array.isArray(input.sources) && input.sources.length > 0
        ? input.sources
        : session?.sources) || [];

    const contradictions =
      (Array.isArray(input.contradictions) && input.contradictions.length > 0
        ? input.contradictions
        : input.synthesizedResult?.contradictions && input.synthesizedResult.contradictions.length > 0
          ? input.synthesizedResult.contradictions
          : session?.contradictions) || [];

    const citations =
      (Array.isArray(input.citations) && input.citations.length > 0
        ? input.citations
        : input.synthesizedResult?.citations && input.synthesizedResult.citations.length > 0
          ? input.synthesizedResult.citations
          : session?.citations) || [];

    return {
      researchSessionId: lookupSessionId,
      claims,
      sources,
      contradictions,
      citations,
    };
  }

  private async _screenClaimEligibility(
    claim: ResearchClaim,
    source: ResearchSource | undefined,
    contradictions: ContradictionRecord[],
    opts: ResearchMemoryBridgeOptions,
  ): Promise<
    | { eligible: true }
    | { eligible: false; reasons: string[]; securityBlocked: boolean; errorCode: string }
  > {
    const reasons: string[] = [];

    if (!claim || typeof claim.claim !== "string" || !claim.claim.trim()) {
      return {
        eligible: false,
        reasons: ["Claim text is empty."],
        securityBlocked: false,
        errorCode: "REJECTED_EMPTY_CLAIM",
      };
    }

    // 1. Source or flag injection rejection
    if (source?.injectionDetected) {
      this._auditSecurityBlock(
        opts,
        claim.sourceUrl || claim.id,
        "PROMPT_INJECTION_DETECTED",
        "PROMPT_INJECTION_BLOCKED: Originating research source was flagged for prompt injection.",
      );
      return {
        eligible: false,
        reasons: ["Originating research source contains flagged prompt injection."],
        securityBlocked: true,
        errorCode: "PROMPT_INJECTION_BLOCKED",
      };
    }

    // 2. Reject speculative HYPOTHESIS or UNKNOWN sourceType
    if (claim.epistemicLabel === "HYPOTHESIS") {
      return {
        eligible: false,
        reasons: ["HYPOTHESIS claims are never promoted to persistent memory proposals."],
        securityBlocked: false,
        errorCode: "REJECTED_HYPOTHESIS",
      };
    }

    if (!claim.sourceType || claim.sourceType === "UNKNOWN") {
      return {
        eligible: false,
        reasons: ["UNKNOWN sourceType is not eligible for persistent memory proposals."],
        securityBlocked: false,
        errorCode: "REJECTED_UNKNOWN_SOURCE",
      };
    }

    // 3. Require explicit VERIFIED_CONCLUSION or CORROBORATED verification status
    const status = claim.verificationStatus;
    if (status === "CONTRADICTED") {
      return {
        eligible: false,
        reasons: ["CONTRADICTED claims are rejected from persistent memory proposals."],
        securityBlocked: false,
        errorCode: "REJECTED_CONTRADICTED",
      };
    }
    if (status === "INSUFFICIENT_EVIDENCE") {
      return {
        eligible: false,
        reasons: ["INSUFFICIENT_EVIDENCE claims are rejected from persistent memory proposals."],
        securityBlocked: false,
        errorCode: "REJECTED_INSUFFICIENT_EVIDENCE",
      };
    }
    if (!status || !ALLOWED_VERIFICATION_STATUSES.has(status)) {
      return {
        eligible: false,
        reasons: [
          `Only VERIFIED_CONCLUSION or CORROBORATED claims are eligible (got '${String(status || "UNVERIFIED")}').`,
        ],
        securityBlocked: false,
        errorCode: "REJECTED_UNVERIFIED",
      };
    }

    // 4. Require minimum confidence >= 0.70
    const conf = typeof claim.confidence === "number" ? claim.confidence : 0;
    if (conf < MIN_RESEARCH_PROPOSAL_CONFIDENCE) {
      return {
        eligible: false,
        reasons: [
          `Confidence ${conf.toFixed(2)} is below required threshold ${MIN_RESEARCH_PROPOSAL_CONFIDENCE.toFixed(2)}.`,
        ],
        securityBlocked: false,
        errorCode: "REJECTED_LOW_CONFIDENCE",
      };
    }

    // 5. Reject unresolved HIGH / CRITICAL contradictions (or contradictions resolved against claim)
    const relevantContradictions = contradictions.filter(
      (c) => c.claimA?.id === claim.id || c.claimB?.id === claim.id,
    );
    for (const contra of relevantContradictions) {
      if (contra.preferredClaimId && contra.preferredClaimId !== claim.id) {
        return {
          eligible: false,
          reasons: [`Claim is superseded/contradicted by preferred claim '${contra.preferredClaimId}'.`],
          securityBlocked: false,
          errorCode: "REJECTED_CONTRADICTED",
        };
      }
      if (
        contra.resolution === "UNRESOLVED" &&
        (contra.severity === "HIGH" || contra.severity === "CRITICAL")
      ) {
        return {
          eligible: false,
          reasons: [
            `Unresolved ${contra.severity} contradiction on topic '${contra.topic}' blocks persistence proposal.`,
          ],
          securityBlocked: false,
          errorCode: "REJECTED_HIGH_CRITICAL_CONTRADICTION",
        };
      }
    }

    // 6. Evidence & SSRF-safe HTTP/HTTPS source URL check
    if (!claim.evidence || typeof claim.evidence !== "string" || claim.evidence.trim().length < 15) {
      return {
        eligible: false,
        reasons: ["Claim lacks sufficient verbatim evidence excerpt."],
        securityBlocked: false,
        errorCode: "REJECTED_INSUFFICIENT_EVIDENCE",
      };
    }
    if (!claim.sourceUrl || typeof claim.sourceUrl !== "string") {
      return {
        eligible: false,
        reasons: ["Claim lacks verifiable sourceUrl."],
        securityBlocked: false,
        errorCode: "REJECTED_MISSING_SOURCE_URL",
      };
    }
    try {
      const parsed = new URL(claim.sourceUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return {
          eligible: false,
          reasons: [`Unsupported sourceUrl protocol '${parsed.protocol}'.`],
          securityBlocked: true,
          errorCode: "SSRF_BLOCKED",
        };
      }
    } catch {
      return {
        eligible: false,
        reasons: ["Malformed sourceUrl."],
        securityBlocked: false,
        errorCode: "VALIDATION_FAILED",
      };
    }
    const urlCheck = await researchSecurityGate.validateUrl(claim.sourceUrl);
    if (!urlCheck.safe) {
      this._auditSecurityBlock(
        opts,
        claim.sourceUrl,
        "TOOL_BLOCKED",
        `SSRF_BLOCKED: Unsafe claim sourceUrl rejected: ${urlCheck.reason}`,
      );
      return {
        eligible: false,
        reasons: [`SSRF_BLOCKED: ${urlCheck.reason}`],
        securityBlocked: true,
        errorCode: "SSRF_BLOCKED",
      };
    }

    // 7. DLP & Prompt-Injection screening across all claim text/evidence/metadata
    const fields = [
      claim.claim,
      claim.evidence,
      claim.sourceTitle || "",
      claim.sourceUrl,
      claim.provenance?.canonicalUrl || "",
    ];
    for (const val of fields) {
      if (!val) continue;
      if (
        /AIza[0-9A-Za-z\-_]{20,}/.test(val) ||
        !isDlpClean(val) ||
        outputDataFirewall.sanitizeResult(val, { toolName: "ResearchMemoryBridge" }).redactedCount > 0
      ) {
        this._auditSecurityBlock(
          opts,
          claim.sourceUrl || claim.id,
          "TOOL_BLOCKED",
          "DLP_SECRET_REJECTED: Sensitive secret/credential detected in research claim.",
        );
        return {
          eligible: false,
          reasons: ["DLP_SECRET_REJECTED: Secrets or credentials cannot enter memory proposals."],
          securityBlocked: true,
          errorCode: "DLP_SECRET_REJECTED",
        };
      }

      const inj = contentSanitizer.scanForPromptInjection(val, {
        source: "research_memory_bridge",
        identifier: claim.sourceUrl || claim.id,
      });
      if (inj.hasInjectionAttempt || EMBEDDED_DELIMITER_RE.test(val)) {
        this._auditSecurityBlock(
          opts,
          claim.sourceUrl || claim.id,
          "PROMPT_INJECTION_DETECTED",
          "PROMPT_INJECTION_BLOCKED: Unsafe prompt-injection or delimiter spoofing detected in research claim.",
        );
        return {
          eligible: false,
          reasons: ["PROMPT_INJECTION_BLOCKED: Unsafe prompt-injection pattern rejected."],
          securityBlocked: true,
          errorCode: "PROMPT_INJECTION_BLOCKED",
        };
      }
    }

    void reasons;
    return { eligible: true };
  }

  /**
   * Read-only freshness & contradiction sweep for approved `research_knowledge` memories.
   * Detects 30+ day stale claims and newly contradicted claims within strict owner/project
   * isolation scope, optionally performs read-only re-verification, and creates governed
   * `UPDATE` / `MARK_CONTRADICTED` proposals through `GoverningMemoryGate` (`pending_approval`).
   * NEVER overwrites or mutates `MemoryStore`, `MemoryVectorIndex`, or `KnowledgeGraphStore`.
   */
  public async proposeReverificationSweep(
    options: ResearchReverificationSweepOptions = {},
  ): Promise<ResearchReverificationSweepResult> {
    if (emergencyStopCoordinator.isActive()) {
      throw new Error(
        "EMERGENCY_STOP_ACTIVE: Research re-verification sweep halted while Emergency Stop is active.",
      );
    }
    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      throw new Error(
        "LOCKDOWN_ACTIVE: Research re-verification sweep blocked during Security Lockdown.",
      );
    }
    if (options.actorRole && READ_ONLY_ROLES.has(options.actorRole.trim().toLowerCase())) {
      throw new Error(
        `FORBIDDEN_ROLE: Read-only role '${options.actorRole}' cannot submit re-verification proposals.`,
      );
    }

    const activeMemoryManager = options.memoryManagerOverride ?? memoryManager;
    const activeGate = options.gateOverride ?? governingMemoryGate;
    const allMemories = await activeMemoryManager.load();
    const pendingRequests = activeGate.listPendingRequests();
    const pendingTargetIds = new Set(
      pendingRequests
        .filter((r) => r.action === "UPDATE" || r.action === "DELETE" || r.action === "MERGE")
        .map((r) => r.proposedMemory?.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    );

    const maxProposals = Math.max(
      1,
      Math.min(options.maxProposals ?? MAX_RESEARCH_PROPOSALS_PER_REQUEST, MAX_RESEARCH_PROPOSALS_PER_REQUEST),
    );

    const ownerFilter = options.ownerId?.trim();
    const projectFilter = options.projectId?.trim().toLowerCase();

    const researchMemories = allMemories.filter((m) => {
      if (m.knowledgeType !== "research_knowledge") return false;
      if (m.status === "archived" || MemoryStore.isExpired(m)) return false;
      if (ownerFilter && (m.ownerId || "").trim() !== ownerFilter) return false;
      if (projectFilter && (m.projectId || "").trim().toLowerCase() !== projectFilter) return false;
      return true;
    });

    let staleDetected = 0;
    let contradictionsDetected = 0;
    let skippedPendingCount = 0;
    const proposals: ResearchReverificationProposalItem[] = [];
    const requests: Awaited<ReturnType<GoverningMemoryGate["requestWrite"]>>[] = [];

    for (const mem of researchMemories) {
      if (proposals.length >= maxProposals) break;

      const assessment = memoryFreshnessEngine.assessFreshness(mem);
      const isStale = assessment.isStale;
      if (isStale) staleDetected++;

      // Check existing contradiction signals + same-scope peer conflict via MemoryDeduplicator
      const memOwner = (mem.ownerId || "").trim();
      const memProj = (mem.projectId || "").trim().toLowerCase();
      const sameScopePeers = allMemories.filter((peer) => {
        if (peer.id === mem.id) return false;
        if (peer.status === "archived" || MemoryStore.isExpired(peer)) return false;
        if (memOwner && (peer.ownerId || "").trim() !== memOwner) return false;
        if (memProj && (peer.projectId || "").trim().toLowerCase() !== memProj) return false;
        return true;
      });

      let conflictTargetId: string | undefined;
      let hasContradiction =
        mem.verificationStatus === "contradicted" ||
        mem.status === "needs_revalidation" ||
        Boolean(mem.relationships?.contradicts && mem.relationships.contradicts.length > 0);

      if (!hasContradiction && sameScopePeers.length > 0) {
        try {
          const dedup = await findSimilarSemantic(sameScopePeers, {
            id: mem.id,
            category: mem.category,
            text: mem.text,
            summary: mem.summary,
            ownerId: mem.ownerId,
            projectId: mem.projectId,
            memoryScope: mem.memoryScope,
          });
          if (dedup.match === "conflict" && dedup.existing) {
            // Flag the older record when a newer same-scope memory conflicts with it
            const peerUpdatedMs = Date.parse(dedup.existing.updatedAt || dedup.existing.createdAt || "");
            const memUpdatedMs = Date.parse(mem.updatedAt || mem.createdAt || "");
            if (!Number.isNaN(peerUpdatedMs) && (Number.isNaN(memUpdatedMs) || peerUpdatedMs >= memUpdatedMs)) {
              hasContradiction = true;
              conflictTargetId = dedup.existing.id;
            }
          }
        } catch {
          // Deterministic lexical fallback handled below if needed
        }
      }

      // Check existing persisted session source hash/version drift (read-only)
      let sourceChangedReason: string | undefined;
      let changedSourceSnapshot: { contentHash?: string; lastUpdatedAt?: string } | undefined;
      const recordedSourceUrl =
        (typeof mem.structuredAttributes?.canonicalUrl === "string" && mem.structuredAttributes.canonicalUrl) ||
        (typeof mem.structuredAttributes?.sourceUrl === "string" && mem.structuredAttributes.sourceUrl) ||
        mem.sourceProvenance?.reference ||
        "";
      const recordedSourceHash =
        typeof mem.structuredAttributes?.sourceContentHash === "string"
          ? mem.structuredAttributes.sourceContentHash
          : undefined;
      if (recordedSourceUrl && recordedSourceHash) {
        const latestSource = advancedResearchCoordinator.findLatestSourceByUrl(recordedSourceUrl);
        if (latestSource?.contentHash && latestSource.contentHash !== recordedSourceHash) {
          sourceChangedReason = `Source content hash changed for '${recordedSourceUrl}' (requires human review before updating memory).`;
          changedSourceSnapshot = {
            contentHash: latestSource.contentHash,
            lastUpdatedAt: latestSource.lastUpdatedAt,
          };
        }
      }

      if (!isStale && !hasContradiction && !sourceChangedReason) continue;

      if (pendingTargetIds.has(mem.id)) {
        skippedPendingCount++;
        if (hasContradiction) contradictionsDetected++;
        continue;
      }

      // Optional read-only re-verification fetch/hook
      let reverifyResult: ResearchReverifyCallbackResult | null = null;
      if (options.reverifyFn) {
        reverifyResult = await options.reverifyFn(mem);
      } else if (options.performLiveCheck) {
        try {
          const refUrl =
            (typeof mem.structuredAttributes?.canonicalUrl === "string" && mem.structuredAttributes.canonicalUrl) ||
            (typeof mem.structuredAttributes?.sourceUrl === "string" && mem.structuredAttributes.sourceUrl) ||
            mem.sourceProvenance?.reference ||
            "";
          const res = await advancedResearchCoordinator.epistemicQuery({
            question: mem.summary || mem.text.slice(0, 120),
            maxSources: 2,
          });
          if (res.contradictions.some((c) => c.severity === "HIGH" || c.severity === "CRITICAL")) {
            const firstContra = res.contradictions.find(
              (c) => c.severity === "HIGH" || c.severity === "CRITICAL",
            )!;
            reverifyResult = {
              contradicted: true,
              reason: firstContra.resolutionExplanation || firstContra.topic,
              fetchedAt: new Date().toISOString(),
            };
          } else if (res.citations && res.citations.length > 0) {
            const c0 = res.citations[0];
            reverifyResult = {
              updatedText: c0.claim,
              fetchedAt: new Date().toISOString(),
              publishedAt: c0.publishedAt,
              reason: `Read-only re-verification found updated evidence (${c0.sourceUrl}).`,
            };
          }
        } catch {
          // Graceful non-fatal offline fallback
        }
      }

      const finalContradicted = Boolean(hasContradiction || reverifyResult?.contradicted);
      if (finalContradicted) contradictionsDetected++;

      // DLP & prompt-injection check on any candidate re-verified text
      let safeUpdatedText: string | undefined;
      if (reverifyResult?.updatedText && reverifyResult.updatedText.trim()) {
        const cleaned = reverifyResult.updatedText.trim();
        const dlpOk = isDlpClean(cleaned);
        const injCheck = contentSanitizer.scanForPromptInjection(cleaned, {
          source: "research_reverification",
          identifier: mem.id,
        });
        if (dlpOk && !injCheck.hasInjectionAttempt && !EMBEDDED_DELIMITER_RE.test(cleaned)) {
          safeUpdatedText = cleaned;
        }
      }

      const nowIso = options.nowIso || new Date().toISOString();
      const targetUserId = (mem.ownerId || options.ownerId || "").trim();
      if (!targetUserId) continue;

      const mergedContradicts = Array.from(
        new Set([
          ...(mem.relationships?.contradicts || []),
          ...(conflictTargetId ? [conflictTargetId] : []),
          ...(reverifyResult?.contradictedByMemoryId ? [reverifyResult.contradictedByMemoryId] : []),
        ]),
      );

      const proposalKind: "MARK_CONTRADICTED" | "UPDATE" = finalContradicted
        ? "MARK_CONTRADICTED"
        : "UPDATE";

      const proposedMemory: Record<string, unknown> = {
        id: mem.id,
        category: mem.category,
        knowledgeType: "research_knowledge",
        projectId: mem.projectId,
        memoryScope: mem.memoryScope,
        text: safeUpdatedText || mem.text,
        summary: reverifyResult?.summary
          ? outputDataFirewall.sanitizeResult(reverifyResult.summary, {
              toolName: "ResearchReverification",
            }).sanitized
          : mem.summary,
        verificationStatus: finalContradicted ? "contradicted" : mem.verificationStatus || "tool_verified",
        status: finalContradicted || !safeUpdatedText ? "needs_revalidation" : "active",
        ...(mergedContradicts.length > 0
          ? {
              relationships: {
                ...(mem.relationships || {}),
                contradicts: mergedContradicts,
              },
            }
          : {}),
        structuredAttributes: {
          ...(mem.structuredAttributes || {}),
          lastReverifiedCheckAt: nowIso,
          ...(reverifyResult?.fetchedAt ? { fetchedAt: reverifyResult.fetchedAt } : {}),
          ...(reverifyResult?.publishedAt ? { publishedAt: reverifyResult.publishedAt } : {}),
          ...(reverifyResult?.canonicalUrl ? { canonicalUrl: reverifyResult.canonicalUrl } : {}),
          ...(changedSourceSnapshot?.contentHash ? { sourceContentHash: changedSourceSnapshot.contentHash } : {}),
          ...(changedSourceSnapshot?.lastUpdatedAt ? { sourceLastUpdatedAt: changedSourceSnapshot.lastUpdatedAt } : {}),
          ...(safeUpdatedText
            ? {
                contentHash: crypto.createHash("sha256").update(safeUpdatedText).digest("hex"),
              }
            : {}),
          ...(finalContradicted ? { contradictionDetectedAt: nowIso } : {}),
        },
      };

      const reason = finalContradicted
        ? reverifyResult?.reason ||
          (conflictTargetId
            ? `Contradiction detected against scoped memory '${conflictTargetId}'. Review and confirm MARK_CONTRADICTED.`
            : "Research claim flagged as contradicted and requires human review.")
        : sourceChangedReason ||
          reverifyResult?.reason ||
          `Research claim is stale (${assessment.ageDays ?? 30}+ days) and requires human-approved re-verification.`;

      const writeReq = await activeGate.requestWrite({
        action: "UPDATE",
        proposedMemory: proposedMemory as any,
        expectedVersion: mem.version,
        reason,
        confidence: finalContradicted ? 0.5 : Math.max(0.7, mem.confidenceScore ?? 0.75),
        source: "imported",
        userId: targetUserId,
        actorRole: options.actorRole,
        provenance: "ResearchFreshnessMonitor.proposeReverificationSweep",
        sessionId: options.sessionId,
        isStepUpAuthenticated: Boolean(options.isStepUpAuthenticated),
        ...(finalContradicted
          ? {
              dedupHint: {
                match: "conflict" as const,
                matchedMemoryId: conflictTargetId || mem.id,
                similarityScore: 0.9,
                requiresHumanReview: true,
                reason,
              },
            }
          : {}),
      });

      if (writeReq.status !== "pending_approval" || writeReq.approved !== undefined) {
        throw new Error(
          `GOVERNANCE_INVARIANT_VIOLATION: Re-verification proposal '${writeReq.id}' must stay pending_approval.`,
        );
      }

      pendingTargetIds.add(mem.id);
      requests.push(writeReq);
      proposals.push({
        requestId: writeReq.id,
        memoryId: mem.id,
        proposalKind,
        status: "pending_approval",
        reason,
        ...(assessment.ageDays !== undefined ? { ageDays: assessment.ageDays } : {}),
        isStale,
        isContradicted: finalContradicted,
        ...(mem.projectId ? { projectId: mem.projectId } : {}),
      });
    }

    return {
      ok: true,
      readOnly: true,
      scannedCount: researchMemories.length,
      staleDetected,
      contradictionsDetected,
      proposedCount: proposals.length,
      skippedPendingCount,
      proposals,
      requests,
    };
  }

  private _auditSecurityBlock(
    opts: ResearchMemoryBridgeOptions,
    resource: string,
    eventType: "TOOL_BLOCKED" | "PROMPT_INJECTION_DETECTED",
    reason: string,
  ): void {
    securityAuditLogger.logEvent({
      eventType,
      actor: {
        identityId: opts.ownerId,
        role: (opts.actorRole as any) || "standard",
        ipAddress: "127.0.0.1",
        sessionId: opts.sessionId,
      },
      target: { resource },
      decision: "BLOCK",
      reason,
      riskLevel: "HIGH",
    });
  }
}

export const researchMemoryBridge = new ResearchMemoryBridge();
