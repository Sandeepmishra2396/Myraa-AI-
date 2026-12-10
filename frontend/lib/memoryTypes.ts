/**
 * MYRAA — Core frontend memory type definitions aligned with backend EnhancedMemory (Phase 13.1).
 *
 * The category union was expanded from 7 → 11 in Phase 2.
 * Optional metadata fields align 1:1 with backend `EnhancedMemory` schema in `backend/memory/MemoryTypes.ts`.
 */

export type MemoryImportance = "low" | "medium" | "high";
export type MemoryConfidence = "low" | "medium" | "high";
export type MemorySource =
  | "user_explicit"
  | "conversation_extracted"
  | "user_confirmed"
  | "system_generated"
  | "imported";
export type MemoryStatus = "active" | "archived" | "needs_revalidation";
export type MemoryDeviceType = "desktop" | "android" | "system";

// ---------------------------------------------------------------------------
// Phase 13.1 — Unified Knowledge Taxonomy & Structured Knowledge Types
// ---------------------------------------------------------------------------

/**
 * MYRAA — Phase 13.1 Unified Knowledge Categories (8 logical classifications).
 */
export type KnowledgeCategory =
  | "preferences"
  | "project_knowledge"
  | "instructions"
  | "facts"
  | "concepts"
  | "decisions"
  | "task_context"
  | "research_knowledge";

export const KNOWLEDGE_CATEGORIES: readonly KnowledgeCategory[] = [
  "preferences",
  "project_knowledge",
  "instructions",
  "facts",
  "concepts",
  "decisions",
  "task_context",
  "research_knowledge",
] as const;

/**
 * Deterministic mapping rules from canonical MemoryCategory to Phase 13.1 KnowledgeCategory.
 * Categories without an unambiguous mapping (e.g. relationship, emotional) return undefined
 * so legacy records remain safely unclassified rather than inaccurately categorized.
 */
export const CATEGORY_TO_KNOWLEDGE_TYPE_MAP: Record<string, KnowledgeCategory> = {
  preference: "preferences",
  behavior: "preferences",
  project: "project_knowledge",
  fact: "facts",
  identity: "facts",
  skill: "concepts",
  decision: "decisions",
  task: "task_context",
  goal: "task_context",
  // Direct identity synonyms
  preferences: "preferences",
  project_knowledge: "project_knowledge",
  instructions: "instructions",
  instruction: "instructions",
  facts: "facts",
  concepts: "concepts",
  concept: "concepts",
  decisions: "decisions",
  task_context: "task_context",
  research_knowledge: "research_knowledge",
  research: "research_knowledge",
  research_claim: "research_knowledge",
};

/**
 * Deterministic mapping rules from Cognitive Brain categories to Phase 13.1 KnowledgeCategory.
 */
export const COGNITIVE_TO_KNOWLEDGE_TYPE_MAP: Record<string, KnowledgeCategory> = {
  preference: "preferences",
  coding_preference: "preferences",
  workflow_preference: "preferences",
  ui_preference: "preferences",
  communication_style: "preferences",
  correction: "instructions",
  command_pattern: "task_context",
};

/**
 * Deterministic resolver for KnowledgeCategory from canonical category and/or cognitive category.
 * Safely returns undefined for unclassified, unknown, or ambiguous records.
 */
export function resolveKnowledgeCategory(
  category?: string,
  cognitiveCategory?: string,
): KnowledgeCategory | undefined {
  if (cognitiveCategory) {
    const cogNorm = String(cognitiveCategory).toLowerCase().trim();
    if (COGNITIVE_TO_KNOWLEDGE_TYPE_MAP[cogNorm]) {
      return COGNITIVE_TO_KNOWLEDGE_TYPE_MAP[cogNorm];
    }
  }
  if (category) {
    const catNorm = String(category).toLowerCase().trim();
    if (CATEGORY_TO_KNOWLEDGE_TYPE_MAP[catNorm]) {
      return CATEGORY_TO_KNOWLEDGE_TYPE_MAP[catNorm];
    }
  }
  return undefined;
}

/** Verification status for knowledge statements. */
export type MemoryVerificationStatus =
  | "unverified"
  | "user_confirmed"
  | "tool_verified"
  | "test_verified"
  | "contradicted";

/** Access and governance boundary scope. */
export type MemoryScope = "owner" | "project" | "session" | "device";

/** Epistemic origin distinguishing direct user claims, AI inferences, project observations, and external verifications. */
export type EpistemicOrigin =
  | "user_stated"
  | "ai_inferred"
  | "externally_verified"
  | "project_observed";

/** Structured provenance for source tracking. */
export interface MemorySourceProvenance {
  sourceType: string;
  reference?: string;
  evidence?: string;
  extractedAt?: string;
  epistemicOrigin?: EpistemicOrigin;
  contentHash?: string;
}

/** Explicit graph references and supersession relations. */
export interface MemoryRelationships {
  relatedMemoryIds?: string[];
  supersedes?: string[];
  supersededBy?: string;
  contradicts?: string[];
  derivedFrom?: string[];
}

/** External knowledge entity or Knowledge Graph reference. */
export interface MemoryEntityReference {
  nodeId?: string;
  name: string;
  entityType: string;
  relation?: string;
}

/** Governance request and verified approval capability metadata. */
export interface MemoryGovernanceReference {
  requestId?: string;
  approvalStatus?: "pending_approval" | "approved" | "rejected" | "auto_approved";
  approvedBy?: string;
  approvedAt?: string;
  proofId?: string;
  policyApplied?: string;
}

/**
 * Phase 13.3 — Authoritative backend-computed freshness metadata delivered via API/sync.
 */
export interface MemoryFreshnessMetadata {
  isExpired: boolean;
  isStale: boolean;
  isFresh: boolean;
  ageDays?: number;
  staleProbability?: number;
  suggestedAction: "none" | "review" | "propose_reverify" | "do_not_retrieve";
  needsReVerification: boolean;
  policyCategory?: string;
  explanation?: string;
}

export interface Memory {
  id: string;
  category:
    | "identity"
    | "preference"
    | "skill"
    | "goal"
    | "project"
    | "task"
    | "decision"
    | "relationship"
    | "emotional"
    | "behavior"
    | "fact";
  text: string;
  createdAt: string;
  updatedAt: string;
  key?: string;
  importance?: MemoryImportance;
  confidence?: MemoryConfidence;
  source?: MemorySource;
  status?: MemoryStatus;
  lastAccessedAt?: string;
  expiresAt?: string;
  deviceId?: string;
  deviceType?: MemoryDeviceType;
  version?: number;
  lastSyncedAt?: string;
  ownerId?: string;
  projectId?: string;
  cognitiveMeta?: any;

  // Phase 13.1 — Structured Knowledge Metadata Fields
  /** High-level classification (one of the 8 Phase 13.1 unified categories). */
  knowledgeType?: KnowledgeCategory;

  /** Short retrieval-friendly summary. */
  summary?: string;

  /** Topic or domain labels. */
  tags?: string[];

  /**
   * Optional numeric confidence score from 0.0 to 1.0.
   * Note: NEVER synthesized from coarse confidence; must remain undefined if unspecified.
   */
  confidenceScore?: number;

  /** Explicit justification or basis for the confidence assessment. */
  confidenceBasis?: string;

  /** Verification status of this knowledge statement. */
  verificationStatus?: MemoryVerificationStatus;

  /** Detailed structured source provenance and supporting evidence. */
  sourceProvenance?: MemorySourceProvenance;

  /** References to related memory IDs, supersession, or contradictions. */
  relationships?: MemoryRelationships;

  /** Access and boundary scope. */
  memoryScope?: MemoryScope;

  /** Optional arbitrary typed knowledge attributes. */
  structuredAttributes?: Record<string, unknown>;

  /** Optional Knowledge Graph or entity references. */
  entityRefs?: MemoryEntityReference[];

  /** Optional governance approval request and proof metadata. */
  governanceReference?: MemoryGovernanceReference;

  /** Phase 14.5 — Bounded immutable previous-version content snapshots. */
  versionHistory?: Array<{
    version: number;
    capturedAt: string;
    snapshotHash: string;
    text: string;
    category: string;
    summary?: string;
    importance: MemoryImportance;
    confidence: MemoryConfidence;
    tags?: string[];
    status: MemoryStatus;
    updatedAt: string;
    capturedReason?: string;
    capturedBy?: string;
    approvedBy?: string;
  }>;

  /** Phase 13.3 — Backend-authoritative freshness assessment metadata. */
  freshness?: MemoryFreshnessMetadata;
}

export type EnhancedMemory = Memory;

export type MemoryCategory = Memory["category"];

export interface MemoryTransaction {
  action: "ADD" | "UPDATE" | "REMOVE";
  id: string;
  category: MemoryCategory;
  text: string;
}
