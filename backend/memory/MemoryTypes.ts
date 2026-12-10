/**
 * MYRAA — Phase 2 Advanced Memory Types
 *
 * EnhancedMemory extends the existing Memory interface with optional metadata
 * fields. All new fields have defaults so existing memories.json records load
 * without migration: MemoryStore.load() transparently fills in defaults.
 *
 * This file contains ONLY type/interface definitions — no runtime logic.
 */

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
}

export type MemoryCategory = Memory["category"];

export interface MemoryTransaction {
  action: "ADD" | "UPDATE" | "REMOVE";
  id: string;
  category: MemoryCategory;
  text: string;
}

// ---------------------------------------------------------------------------
// Scalar value types
// ---------------------------------------------------------------------------

/** Relative importance of a memory for context retrieval ranking. */
export type Importance = "low" | "medium" | "high";

/** Confidence that the memory fact is accurate. */
export type Confidence = "low" | "medium" | "high";

/**
 * How this memory was created / verified.
 *   user_explicit       — user directly stated it in conversation
 *   conversation_extracted — Gemini model extracted it during background consolidation
 *   user_confirmed      — user confirmed a previously-extracted fact
 *   system_generated    — created via POST /api/memories or saveCustomMemory tool
 *   imported            — loaded from an external source
 */
export type MemorySource =
  | "user_explicit"
  | "conversation_extracted"
  | "user_confirmed"
  | "system_generated"
  | "imported";

/**
 * Lifecycle status.
 *   active              — normal retrieval and context injection
 *   archived            — kept on disk, excluded from retrieval
 *   needs_revalidation  — still retrievable but flagged for user/AI review
 */
export type MemoryStatus = "active" | "archived" | "needs_revalidation";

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
 * Phase 14.5 — Bounded, immutable pre-mutation content snapshot stored on canonical EnhancedMemory.
 * Preserves full content and metadata before an approved UPDATE/ARCHIVE/MERGE/ROLLBACK.
 */
export interface MemoryVersionSnapshot {
  version: number;
  capturedAt: string;
  snapshotHash: string;
  text: string;
  category: MemoryCategory;
  key?: string;
  summary?: string;
  importance: Importance;
  confidence: Confidence;
  confidenceScore?: number;
  confidenceBasis?: string;
  verificationStatus?: MemoryVerificationStatus;
  knowledgeType?: KnowledgeCategory;
  tags?: string[];
  status: MemoryStatus;
  expiresAt?: string;
  projectId?: string;
  memoryScope?: MemoryScope;
  source: MemorySource;
  sourceProvenance?: MemorySourceProvenance;
  relationships?: MemoryRelationships;
  structuredAttributes?: Record<string, unknown>;
  entityRefs?: MemoryEntityReference[];
  cognitiveMeta?: CognitiveMemoryMetadata;
  updatedAt: string;
  capturedReason?: string;
  capturedBy?: string;
  approvedBy?: string;
  requestId?: string;
  proofId?: string;
}

/**
 * Phase 13.3 — Authoritative backend-computed freshness metadata attached at read/API time.
 * Never persisted inside canonical memories.json.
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

// ---------------------------------------------------------------------------
// Enhanced memory record
// ---------------------------------------------------------------------------

/**
 * Structured Phase 18 cognitive metadata persisted alongside canonical EnhancedMemory records
 * in memories.json so cognitive reads and governance writes share one schema without split-brain.
 */
export interface CognitiveMemoryMetadata {
  category:
    | "preference"
    | "correction"
    | "communication_style"
    | "command_pattern"
    | "coding_preference"
    | "workflow_preference"
    | "ui_preference";
  key: string;
  value: unknown;
  importance: number;
  confidence: number;
  sourceSignal:
    | "explicit_statement"
    | "explicit_correction"
    | "observed_pattern"
    | "user_feedback"
    | "system_configured";
  status?: "active" | "superseded" | "expired" | "archived";
  supersededBy?: string;
  lastUsedAt?: string;
  usageCount?: number;
  reinforcementCount?: number;
  rawSignal?: string;
}

/**
 * EnhancedMemory is a strict superset of Memory.
 * All new fields are optional-on-disk; MemoryStore adds defaults on load so
 * code that reads this type can always rely on importance/confidence/source/status.
 */
export interface EnhancedMemory extends Memory {
  /**
   * Short slug used as deduplication anchor (e.g. "favorite_food").
   * If two memories share the same non-empty key and category, the second is
   * treated as an update candidate rather than a new record.
   */
  key?: string;

  /** Relative importance for context ranking. Default: "medium". */
  importance: Importance;

  /** Confidence in the accuracy of this fact. Default: "medium". */
  confidence: Confidence;

  /** How this memory was created. Default: "conversation_extracted". */
  source: MemorySource;

  /** ISO8601 timestamp of the most recent context retrieval. */
  lastAccessedAt?: string;

  /**
   * ISO8601 timestamp after which this memory must not be retrieved.
   * Absent (undefined) means the memory is permanent.
   * Only set when a memory is explicitly temporary or when a documented rule
   * applies (see MemoryStore.shouldExpire).
   */
  expiresAt?: string;

  /** Lifecycle status. Default: "active". */
  status: MemoryStatus;

  /** Originating or last-modifying device ID. */
  deviceId?: string;

  /** Originating or last-modifying device type. Default: "desktop". */
  deviceType?: "desktop" | "android" | "system";

  /** Monotonic record version for deterministic conflict resolution (>= 1). */
  version?: number;

  /** Timestamp of the most recent cross-device synchronization. */
  lastSyncedAt?: string;

  /** Optional client mutation ID for idempotent offline synchronization. */
  clientMutationId?: string;

  /** Authenticated owner identity ID for multi-user / remote isolation. */
  ownerId?: string;

  /** Optional explicit project ID for project-scoped retrieval. */
  projectId?: string;

  /** Canonical cognitive preference metadata when originating from Phase 18 Brain. */
  cognitiveMeta?: CognitiveMemoryMetadata;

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

  /**
   * Phase 14.5 — Bounded immutable pre-mutation content snapshots for version history & rollback.
   */
  versionHistory?: MemoryVersionSnapshot[];

  /**
   * Phase 13.3 — Derived backend freshness metadata attached dynamically on read/API responses.
   * Never persisted on disk in memories.json.
   */
  freshness?: MemoryFreshnessMetadata;
}

// ---------------------------------------------------------------------------
// Shared Memory & Synchronization Types (Phase 24)
// ---------------------------------------------------------------------------

export type DeviceType = "desktop" | "android" | "system";

export type MemoryMutationType = "CREATE" | "UPDATE" | "DELETE";

export interface MemorySyncMutation {
  /** Unique mutation identifier generated by client for idempotency. */
  clientMutationId: string;
  /** Operation type to perform. */
  mutationType: MemoryMutationType;
  /** Target memory ID (required for UPDATE and DELETE). */
  memoryId?: string;
  /** Mutation payload for CREATE or UPDATE. */
  data?: {
    category?: MemoryCategory;
    text?: string;
    key?: string;
    importance?: Importance;
    confidence?: Confidence;
    source?: MemorySource;
    expiresAt?: string;
    status?: MemoryStatus;
    projectId?: string;
    knowledgeType?: KnowledgeCategory;
    summary?: string;
    tags?: string[];
    confidenceScore?: number;
    confidenceBasis?: string;
    verificationStatus?: MemoryVerificationStatus;
    sourceProvenance?: MemorySourceProvenance;
    relationships?: MemoryRelationships;
    memoryScope?: MemoryScope;
    structuredAttributes?: Record<string, unknown>;
    entityRefs?: MemoryEntityReference[];
    governanceReference?: MemoryGovernanceReference;
  };
  /** Client-side ISO8601 mutation timestamp. */
  timestamp: string;
  /** Base version known to client at mutation creation (for optimistic concurrency). */
  clientVersion?: number;
}

export interface MemorySyncBatchRequest {
  deviceId: string;
  deviceType: "desktop" | "android";
  mutations: MemorySyncMutation[];
  lastSyncTimestamp?: string;
}

export interface MemorySyncBatchResponse {
  success: boolean;
  appliedCount: number;
  conflictsResolved: number;
  memories: EnhancedMemory[];
  serverTimestamp: string;
  rejectedMutations?: Array<{
    clientMutationId: string;
    reason: string;
    memoryId?: string;
  }>;
}

export interface SharedMemorySyncEvent {
  type: "memory_sync" | "shared_memory_event";
  action: "create" | "update" | "delete" | "batch_sync";
  deviceId: string;
  deviceType: DeviceType;
  memoryId?: string;
  memories: EnhancedMemory[];
  timestamp: string;
  version?: number;
}

export interface SharedMemoryOperationResult {
  success: boolean;
  memory?: EnhancedMemory;
  error?: string;
  conflictResolved?: boolean;
  resolutionNote?: string;
}

// ---------------------------------------------------------------------------
// Operation options
// ---------------------------------------------------------------------------

/** Policy controlling whether project-scoped retrieval permits unscoped owner-global memories. */
export type ProjectInclusionPolicy = "strict_project_only" | "include_owner_global";

/** Options for MemoryManager.searchMemories(). */
export interface MemorySearchOptions {
  /** Free-text keyword or semantic search across text, key, category. */
  query?: string;
  /** Filter to one or more categories. */
  categories?: MemoryCategory[];
  /** Only return memories with this minimum importance. */
  minImportance?: Importance;
  /** Only return memories with this minimum confidence. */
  minConfidence?: Confidence;
  /** Only return memories with this source. */
  source?: MemorySource;
  /** Maximum number of results. Default: 20 (capped at 100). */
  limit?: number;
  /** Include archived memories. Default: false. */
  includeArchived?: boolean;
  /** Include needs_revalidation memories. Default: true. */
  includeNeedsRevalidation?: boolean;
  /** Owner scope filter (authenticated caller identity). */
  ownerId?: string;
  /** Optional alternate owner identifiers (e.g. paired deviceId / shared defaults) permitted in caller scope. */
  ownerAliases?: string[];
  /** External / remote session indicator (disables unscoped default-owner fallback). */
  isExternal?: boolean;
  /** Whether unscoped memories (no ownerId) are visible to local callers. Default: true for local. */
  includeShared?: boolean;
  /** Whether sensitive categories (identity, credentials, behavior) are unlocked via step-up. */
  isStepUpAuthenticated?: boolean;
  /** Project scope filter (matches memory.projectId when present). */
  projectId?: string;
  /** Optional alternate project identifiers (e.g., canonical project.id alongside project.name). */
  projectAliases?: string[];
  /**
   * Phase 14.2 — Explicit project inclusion policy:
   * - "strict_project_only": require memory.projectId to match projectId/projectAliases (excludes unscoped globals; fails closed if projectId absent).
   * - "include_owner_global": include matching project memories plus owner-global non-project memories; excludes other projects.
   */
  projectInclusionPolicy?: ProjectInclusionPolicy;
  /** Semantic similarity weight for hybrid search (default: 6 online, 3.5 fallback). */
  semanticWeight?: number;
  /** Override minimum cosine similarity threshold for pure semantic recall. */
  minSemanticSimilarity?: number;
  /** Optional session ID for session-scoped memory isolation. */
  sessionId?: string;
  /** Optional device ID for device-scoped memory isolation. */
  deviceId?: string;
  /** Phase 13.5 — Query-identified preferred knowledge categories (ordered primary -> secondary). */
  preferredKnowledgeCategories?: KnowledgeCategory[];
  /** Phase 13.5 — Explicit phase hint extracted from query (e.g. "11", "13.5"). */
  phaseHint?: string;
  /** Phase 13.5 — Explicit task hint extracted from query. */
  taskHint?: string;
  /** Phase 13.5 — Whether query project context is known (explicit/active) vs inferred. */
  projectConfidence?: "known" | "inferred" | "unknown";
  /** Phase 13.5 — Known project names used to detect cross-project mismatch in legacy untagged records. */
  knownProjectNames?: string[];
  /** Phase 13.5 — Scope-verified memory IDs linked via Knowledge Graph or relatedMemoryIds. */
  boostedMemoryIds?: string[];
  /** Phase 13.5 — Filter strictly to memories matching these knowledge categories when specified. */
  knowledgeCategories?: KnowledgeCategory[];
  /** Phase 13.6 — Retrieval mode: "hybrid" (default), "lexical", or "exact" (strict phrase/identifier/all-token match). */
  matchMode?: "hybrid" | "lexical" | "exact";
}

/** Options for MemoryManager.getRelevantContext(). */
export interface ContextOptions {
  /**
   * Free-text query hint for ranking (e.g. the current user turn).
   * When provided, memories whose text contains query words score higher.
   */
  query?: string;
  /**
   * Maximum total characters to include in the injected memory block.
   * Never exceeded. Default: 2000.
   */
  contextCharBudget?: number;
  /** Update lastAccessedAt for each retrieved memory. Default: true. */
  touchLastAccessed?: boolean;
}

// ---------------------------------------------------------------------------
// Deduplication result
// ---------------------------------------------------------------------------

export type DeduplicationMatch = "exact" | "similar" | "conflict" | "none";

export type MemoryComparisonClassification =
  | "exact_duplicate"
  | "paraphrase_duplicate"
  | "summary_duplicate"
  | "project_decision_duplicate"
  | "actual_contradiction"
  | "historical_change"
  | "different_scope"
  | "different_context"
  | "unverified_disagreement"
  | "unrelated";

export interface DeduplicationResult {
  match: DeduplicationMatch;
  /** The existing memory that matched (undefined when match === "none"). */
  existing?: EnhancedMemory;
  /** Similarity score 0–1 (combined lexical + semantic when available). */
  score: number;
  /** Lexical Unicode Jaccard score 0–1 when evaluated. */
  lexicalScore?: number;
  /** Normalized/summary similarity score 0–1 when evaluated. */
  normalizedScore?: number;
  /** Semantic cosine similarity 0–1 when evaluated via EmbeddingEngine. */
  semanticScore?: number;
  /** Fine-grained duplicate vs conflict vs non-conflict classification (Phase 13.7). */
  classification?: MemoryComparisonClassification;
  /** Diagnostic explanation of duplicate/conflict detection. */
  reason?: string;
}

// Re-export base types for convenience

