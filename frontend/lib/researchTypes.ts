/**
 * MYRAA — Research Interface Types
 * Strong typing for the Aurora Light Research Workspace.
 */

export type SourceType =
  | "OFFICIAL_DOCUMENTATION"
  | "OFFICIAL_API_REFERENCE"
  | "OFFICIAL_GITHUB"
  | "ACADEMIC"
  | "TRUSTED_TECHNICAL_SOURCE"
  | "COMMUNITY"
  | "FORUM"
  | "UNKNOWN";

export type EpistemicLabel = "FACT" | "INFERENCE" | "HYPOTHESIS" | "VERIFIED_CONCLUSION";

export type VerificationStatus =
  | "UNVERIFIED"
  | "CORROBORATED"
  | "CONTRADICTED"
  | "VERIFIED_CONCLUSION"
  | "INSUFFICIENT_EVIDENCE";

export interface ResearchMetricState {
  sources: number;
  claims: number;
  crossCheck: boolean;
  contradictions: number;
  citations: number;
}

export interface UIClaim {
  id: string;
  claim: string;
  evidence?: string;
  source: string;
  sourceUrl?: string;
  sourceType: SourceType | string;
  reliability: number;
  corroboration: number;
  hasContradiction?: boolean;
  epistemicLabel?: EpistemicLabel;
  verificationStatus?: VerificationStatus;
  publishedAt?: string;
  saved?: boolean;
}

export interface UISource {
  id: string;
  url: string;
  title: string;
  type: SourceType | string;
  domain?: string;
  reliabilityScore: number;
  snippet?: string;
  fetchedAt?: number;
  publishedAt?: string;
  detectedVersion?: string;
  isDuplicate?: boolean;
  canonicalUrl?: string;
}

export interface UICitation {
  citationId?: string;
  index?: number;
  claimId: string;
  claim: string;
  evidence?: string;
  sourceUrl: string;
  sourceTitle: string;
  sourceType: SourceType | string;
  publishedAt?: string;
  reliability: number;
}

export interface UIFreshnessMemoryMatch {
  memoryId: string;
  text: string;
  url?: string;
  ageDays?: number;
  isStale: boolean;
  isContradicted: boolean;
  verificationStatus?: string;
  projectId?: string;
  suggestedAction: string;
}

export interface UIFreshnessReport {
  sourceId: string;
  title: string;
  url: string;
  ageDays: number;
  status: "fresh" | "recent" | "stale" | "unknown/unverified";
  needsRefresh: boolean;
  isContradicted?: boolean;
  staleCount?: number;
  contradictedCount?: number;
  sourceType?: "vector_doc" | "research_memory" | "not_found";
  memoryMatches?: UIFreshnessMemoryMatch[];
}

export interface UIResearchProposal {
  id: string;
  action: "CREATE" | "UPDATE" | "DELETE" | "MERGE" | "ROLLBACK";
  status: "pending_approval" | "approved" | "rejected" | "cancelled" | "expired";
  approved?: boolean;
  reason: string;
  confidence: number;
  source: string;
  provenance: string;
  userId: string;
  projectId?: string;
  memoryScope?: string;
  verificationStatus?: string;
  createdAt: string;
  expiresAt: string;
  rejectionReason?: string;
  dedupHint?: {
    match: "exact" | "similar" | "conflict";
    matchedMemoryId?: string;
    similarityScore: number;
    requiresHumanReview: boolean;
    reason?: string;
  };
  proposedMemory: {
    id?: string;
    text?: string;
    summary?: string;
    category?: string;
    knowledgeType?: string;
    verificationStatus?: string;
    status?: string;
    projectId?: string;
    memoryScope?: string;
    relationships?: {
      contradicts?: string[];
      supersedes?: string[];
      relatedMemoryIds?: string[];
    };
    sourceProvenance?: {
      sourceType?: string;
      reference?: string;
      epistemicOrigin?: string;
      contentHash?: string;
      fetchedAt?: string;
      publishedAt?: string;
    };
    structuredAttributes?: {
      canonicalUrl?: string;
      sourceUrl?: string;
      citationId?: string;
      publishedAt?: string;
      fetchedAt?: string;
      contentHash?: string;
      [key: string]: unknown;
    };
  };
}

export interface UIProjectOption {
  id: string;
  name: string;
}

export interface UIKeyFinding {
  finding: string;
  supportingClaims: string[];
  citationSummary: string;
}

export interface UIContradiction {
  id: string;
  topic: string;
  claimA: string;
  claimB: string;
  severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  resolution: string;
  resolutionExplanation: string;
}

export interface UIEpistemicSummary {
  verifiedConclusions: number;
  facts: number;
  inferences: number;
  hypotheses: number;
  uncertainties: string[];
}

export interface UISessionItem {
  sessionId: string;
  query: string;
  status: "ACTIVE" | "COMPLETE" | "FAILED" | "CANCELLED";
  startedAt: number;
  sourceCount?: number;
  claimCount?: number;
  citationCount?: number;
}
