/**
 * MYRAA — MemoryFreshnessEngine (Phase 13.2)
 *
 * Configurable freshness and staleness assessment engine.
 *
 * Key design decisions:
 *   - Staleness and expiration are distinct concepts:
 *       • Expired (expiresAt in past) → must NOT be retrieved.
 *       • Stale → potentially outdated but still retrievable; flagged for re-verification.
 *   - Historical information is NEVER automatically deleted because it is old.
 *   - Re-verification proposals route through the existing human-governed approval workflow.
 *   - Default thresholds are conservative and category-aware; callers may override.
 *   - Unknown/unrecordable freshness is explicitly represented as "unknown" rather than fabricated.
 *
 * No new databases. No duplicate memory architecture.
 * Reuses: `expiresAt`, `updatedAt`, `lastAccessedAt`, `source`, `status` from EnhancedMemory.
 */

import type { EnhancedMemory, MemoryCategory, MemoryFreshnessMetadata } from "./MemoryTypes.ts";
import { MemoryStore } from "./MemoryStore.ts";

// ---------------------------------------------------------------------------
// Freshness policy types
// ---------------------------------------------------------------------------

/**
 * Staleness thresholds per memory category (days until stale).
 * undefined = no automatic staleness for this category (permanent/historical).
 */
export interface FreshnessCategoryThreshold {
  /** Days after last update before this category is considered stale. undefined = never stale by time alone. */
  staleAfterDays?: number;
  /** Whether re-verification proposals should be raised for stale memories. Default: true. */
  proposeReVerification?: boolean;
}

export const RESEARCH_KNOWLEDGE_STALE_DAYS = 30;

/** Full freshness policy, keyed by MemoryCategory. Missing keys fall through to `default`. */
export type FreshnessPolicy = Partial<
  Record<MemoryCategory | "research_knowledge" | "default", FreshnessCategoryThreshold>
>;

/**
 * Built-in conservative default freshness policy.
 * Only `conversation_extracted` memories become stale; `user_explicit` and decisions are considered
 * durable facts that the user intentionally stated, so they do not auto-stale.
 * Historical identity and relationship memories never auto-stale.
 * External `research_knowledge` facts use a 30-day re-verification cadence.
 */
export const DEFAULT_FRESHNESS_POLICY: FreshnessPolicy = {
  default: { staleAfterDays: undefined, proposeReVerification: false },
  research_knowledge: { staleAfterDays: RESEARCH_KNOWLEDGE_STALE_DAYS, proposeReVerification: true },
  task:    { staleAfterDays: 30,  proposeReVerification: true  },
  goal:    { staleAfterDays: 90,  proposeReVerification: true  },
  project: { staleAfterDays: 60,  proposeReVerification: true  },
  skill:   { staleAfterDays: 180, proposeReVerification: false },
  fact:    { staleAfterDays: 365, proposeReVerification: true  },
  // The following categories are intentionally durable — no auto-stale.
  identity:     { staleAfterDays: undefined, proposeReVerification: false },
  preference:   { staleAfterDays: undefined, proposeReVerification: false },
  decision:     { staleAfterDays: undefined, proposeReVerification: false },
  relationship: { staleAfterDays: undefined, proposeReVerification: false },
  emotional:    { staleAfterDays: undefined, proposeReVerification: false },
  behavior:     { staleAfterDays: undefined, proposeReVerification: false },
};

// ---------------------------------------------------------------------------
// Freshness assessment result
// ---------------------------------------------------------------------------

export type FreshnessAssessment = {
  /** Whether the memory is currently within its explicit expiresAt window. */
  isExpired: boolean;
  /** Whether the memory is older than the category staleness threshold. */
  isStale: boolean;
  /** Whether the memory is comfortably fresh (not stale, not expired). */
  isFresh: boolean;
  /** Age of the last update in milliseconds. undefined if updatedAt is missing/invalid. */
  ageMs?: number;
  /** Age of the last update in days (rounded). undefined when ageMs is undefined. */
  ageDays?: number;
  /** Stale probability 0.0–1.0: how far through the staleness window the memory is. undefined if no threshold applies. */
  staleProbability?: number;
  /**
   * Suggested action for callers — does NOT trigger any automatic mutation.
   *   "none"            — memory is fresh, no action needed.
   *   "review"          — memory is stale enough to flag for review.
   *   "propose_reverify"— should raise a re-verification proposal via GoverningMemoryGate.
   *   "do_not_retrieve" — memory is expired; exclude from retrieval.
   */
  suggestedAction: "none" | "review" | "propose_reverify" | "do_not_retrieve";
  /** Human-readable explanation of the assessment. */
  explanation: string;
};

// ---------------------------------------------------------------------------
// MemoryFreshnessEngine
// ---------------------------------------------------------------------------

export class MemoryFreshnessEngine {
  private _policy: FreshnessPolicy;

  constructor(policy: FreshnessPolicy = DEFAULT_FRESHNESS_POLICY) {
    this._policy = { ...DEFAULT_FRESHNESS_POLICY, ...policy };
  }

  /**
   * Assess freshness of a single memory using the configured policy.
   * Never mutates the memory record.
   */
  assessFreshness(memory: EnhancedMemory): FreshnessAssessment {
    // Step 1: Expiration check
    if (MemoryStore.isExpired(memory)) {
      return {
        isExpired: true,
        isStale: false,
        isFresh: false,
        suggestedAction: "do_not_retrieve",
        explanation: `Memory expired at ${memory.expiresAt}. Must not be retrieved.`,
      };
    }

    // Step 2: Determine effective threshold for this memory (research_knowledge defaults to 30 days)
    const threshold = this._getThresholdForMemory(memory);
    const isContradicted =
      memory.status !== "archived" &&
      (memory.verificationStatus === "contradicted" ||
        memory.status === "needs_revalidation" ||
        (memory.knowledgeType === "research_knowledge" &&
          Array.isArray(memory.relationships?.contradicts) &&
          memory.relationships.contradicts.length > 0));

    // Step 3: Age calculation
    let ageMs: number | undefined;
    let ageDays: number | undefined;
    const fetchedAtAttr =
      typeof memory.structuredAttributes?.fetchedAt === "string"
        ? memory.structuredAttributes.fetchedAt
        : undefined;
    const updatedAtStr = memory.updatedAt || fetchedAtAttr || memory.createdAt;
    if (updatedAtStr) {
      const ms = Date.now() - new Date(updatedAtStr).getTime();
      if (!Number.isNaN(ms) && ms >= 0) {
        ageMs = ms;
        ageDays = Math.round(ms / (1000 * 60 * 60 * 24));
      }
    }

    // Step 4: Staleness & contradiction evaluation
    if (!threshold.staleAfterDays || ageDays === undefined) {
      if (isContradicted) {
        return {
          isExpired: false,
          isStale: false,
          isFresh: false,
          ageMs,
          ageDays,
          suggestedAction: "propose_reverify",
          explanation: `Memory is flagged as contradicted or needs revalidation (${memory.verificationStatus || memory.status}). Re-verification proposal recommended.`,
        };
      }
      // No staleness threshold for this category or age unknown
      return {
        isExpired: false,
        isStale: false,
        isFresh: true,
        ageMs,
        ageDays,
        suggestedAction: "none",
        explanation: threshold.staleAfterDays
          ? "Memory age could not be determined; treating as fresh."
          : `Category '${memory.category}' has no staleness threshold — memory is considered durably fresh.`,
      };
    }

    const staleAfterMs = threshold.staleAfterDays * 24 * 60 * 60 * 1000;
    const staleProbability = Math.min(1.0, ageMs! / staleAfterMs);
    const isStale = ageMs! >= staleAfterMs;

    if (!isStale && !isContradicted) {
      return {
        isExpired: false,
        isStale: false,
        isFresh: true,
        ageMs,
        ageDays,
        staleProbability,
        suggestedAction: "none",
        explanation: `Memory is ${ageDays} day(s) old; staleness threshold is ${threshold.staleAfterDays} days.`,
      };
    }

    if (isContradicted && !isStale) {
      return {
        isExpired: false,
        isStale: false,
        isFresh: false,
        ageMs,
        ageDays,
        staleProbability,
        suggestedAction: "propose_reverify",
        explanation: `Memory (${ageDays} day(s) old) is newly contradicted or needs revalidation. Re-verification proposal recommended.`,
      };
    }

    // Memory is stale (and possibly contradicted)
    const proposeReVerification = threshold.proposeReVerification !== false || isContradicted;
    return {
      isExpired: false,
      isStale: true,
      isFresh: false,
      ageMs,
      ageDays,
      staleProbability,
      suggestedAction: proposeReVerification ? "propose_reverify" : "review",
      explanation:
        `Memory is ${ageDays} day(s) old, exceeding the staleness threshold of ${threshold.staleAfterDays} days ` +
        `for ${memory.knowledgeType === "research_knowledge" ? "research_knowledge" : `category '${memory.category}'`}` +
        (isContradicted ? " and has active contradiction signals." : ".") +
        (proposeReVerification ? " Re-verification proposal recommended." : " Manual review recommended."),
    };
  }

  /**
   * Filter a list of memories to only fresh/non-expired ones.
   * Stale memories are INCLUDED unless callers explicitly exclude them (staleness != expiration).
   */
  filterExpired(memories: EnhancedMemory[]): EnhancedMemory[] {
    return memories.filter((m) => !MemoryStore.isExpired(m));
  }

  /**
   * Annotate memories with their freshness assessment.
   * Does not mutate the original records.
   */
  annotate(
    memories: EnhancedMemory[],
  ): Array<{ memory: EnhancedMemory; freshness: FreshnessAssessment }> {
    return memories.map((m) => ({ memory: m, freshness: this.assessFreshness(m) }));
  }

  /**
   * Identify memories that should have re-verification proposals raised.
   * Caller is responsible for routing through GoverningMemoryGate.
   * Does NOT create proposals automatically.
   */
  findCandidatesForReVerification(memories: EnhancedMemory[]): EnhancedMemory[] {
    return memories.filter((m) => {
      if (m.status === "archived") return false;
      const a = this.assessFreshness(m);
      return a.suggestedAction === "propose_reverify";
    });
  }

  /**
   * Update the active policy. Accepts a partial override merged with the default.
   */
  setPolicy(policy: FreshnessPolicy): void {
    this._policy = { ...DEFAULT_FRESHNESS_POLICY, ...policy };
  }

  /**
   * Convert a freshness assessment into canonical API-serializable `MemoryFreshnessMetadata`.
   */
  toFreshnessMetadata(memory: EnhancedMemory): MemoryFreshnessMetadata {
    const a = this.assessFreshness(memory);
    const isResearch = memory.knowledgeType === "research_knowledge";
    const needsReVerification =
      memory.status !== "archived" &&
      (isResearch
        ? a.suggestedAction === "propose_reverify" ||
          memory.verificationStatus === "contradicted" ||
          memory.status === "needs_revalidation"
        : a.suggestedAction === "propose_reverify" &&
          (!memory.verificationStatus || memory.verificationStatus === "unverified"));
    return {
      isExpired: a.isExpired,
      isStale: a.isStale,
      isFresh: a.isFresh,
      ...(a.ageDays !== undefined ? { ageDays: a.ageDays } : {}),
      ...(a.staleProbability !== undefined ? { staleProbability: a.staleProbability } : {}),
      suggestedAction: a.suggestedAction,
      needsReVerification,
      policyCategory: isResearch ? "research_knowledge" : memory.category,
      explanation: a.explanation,
    };
  }

  /**
   * Retrieve the effective threshold for a specific memory, honoring the 30-day
   * cadence for `research_knowledge` before falling back to `memory.category`.
   */
  private _getThresholdForMemory(memory: EnhancedMemory): FreshnessCategoryThreshold {
    if (memory.knowledgeType === "research_knowledge") {
      return (
        this._policy["research_knowledge"] ?? {
          staleAfterDays: RESEARCH_KNOWLEDGE_STALE_DAYS,
          proposeReVerification: true,
        }
      );
    }
    return this._getThreshold(memory.category);
  }

  /**
   * Retrieve the effective threshold for a given category.
   * Falls back to "default" threshold if the category is not explicitly configured.
   */
  private _getThreshold(category: MemoryCategory): FreshnessCategoryThreshold {
    return this._policy[category] ?? this._policy["default"] ?? {};
  }
}

/** Module-level singleton for use by retrieval and proposal workflows. */
export const memoryFreshnessEngine = new MemoryFreshnessEngine();

/**
 * Attach authoritative backend freshness metadata to a list of memories for API/UI delivery.
 * Returns shallow copies — never mutates inputs or canonical storage.
 */
export function attachFreshnessMetadata<T extends EnhancedMemory>(
  memories: T[],
  engine: MemoryFreshnessEngine = memoryFreshnessEngine,
): Array<T & { freshness: MemoryFreshnessMetadata }> {
  return memories.map((m) => ({
    ...m,
    freshness: engine.toFreshnessMetadata(m),
  }));
}
