/**
 * MYRAA — Step 8: Advanced Browser Research Agent
 * AdvancedResearchTypes
 *
 * Core type system for the evidence-driven research architecture:
 *   Query Planner → Multi-Source Search → Claim Extraction → Cross-Check
 *   → Contradiction Detection → Synthesis → Citation Report
 *
 * Security invariant: ALL external content is UNTRUSTED_EXTERNAL_CONTENT.
 * No webpage can override instructions, trigger tools, or bypass policy.
 */

// ---------------------------------------------------------------------------
// 1. Source Classification & Reliability
// ---------------------------------------------------------------------------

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

export type ResearchDepth = "quick" | "standard" | "deep";
export type ResearchScope = "official_only" | "web_and_docs" | "workspace_plus_web";

export interface ResearchSubtask {
  id: string;
  goal: string;
  query: string;
  angle: "PRIMARY" | "OFFICIAL_DOCS" | "VERSION_COMPATIBILITY" | "KNOWN_ISSUES" | "COMPARISON";
}

export interface ChangedSourceRecord {
  url: string;
  canonicalUrl: string;
  title?: string;
  previousHash?: string;
  currentHash?: string;
  previousVersion?: string;
  currentVersion?: string;
  previousUpdatedAt?: string;
  currentUpdatedAt?: string;
  detectedAt: string;
}

export interface ClaimExcerpt {
  url: string;
  title: string;
  excerpt: string;
  sourceType: SourceType;
  publishedAt?: string;
  isIndependent?: boolean;
}

export interface ClaimProvenance {
  sourceUrl: string;
  fetchedAt: number;
  publishedAt?: string;
  lastUpdatedAt?: string;
  author?: string;
  sourceType: SourceType;
  domain: string;
  isSyndicated?: boolean;
  canonicalUrl?: string;
}

export interface SourceReliabilityScore {
  sourceType: SourceType;
  /** 0.0–1.0: authority of the originating domain/org */
  sourceAuthority: number;
  /** 0.0–1.0: how recent the content is (decay over time) */
  recency: number;
  /** 0.0–1.0: how specific/detailed the claim evidence is */
  specificity: number;
  /** Whether the source provides direct, first-hand evidence */
  directEvidence: boolean;
  /** Number of other sources that corroborate this claim */
  corroboration: number;
  /** Whether the version matches the project's current version */
  versionMatch: boolean;
  /** Composite reliability score (0.0–1.0) */
  composite: number;

  /** Stage 2 Epistemic Additions: */
  /** 0.0–1.0: measure of source independence (not syndicated/mirrored) */
  independence?: number;
  /** 0.0–1.0: topical relevance score */
  relevance?: number;
  /** 0.0–1.0: strength/directness of extracted evidence */
  evidenceQuality?: number;
  /** Whether this source is identified as duplicate or syndicated copy */
  isDuplicateOrSyndicated?: boolean;
  /** Canonical URL if detected or indicated */
  canonicalUrl?: string;
  /** ISO date string when source was published or updated */
  publishedAt?: string;
  /** ISO date string when source was last modified/updated (if explicitly reported) */
  lastUpdatedAt?: string;
  /** Extracted author/organization metadata if explicitly present in source */
  author?: string;
}

// ---------------------------------------------------------------------------
// 2. Research Claim (Structured Evidence Unit)
// ---------------------------------------------------------------------------

export interface ResearchClaim {
  id: string;
  /** The extractable, verifiable statement */
  claim: string;
  /** Evidence text from the source (quoted/summarized) */
  evidence: string;

  sourceId: string;
  sourceUrl: string;
  sourceTitle: string;
  sourceType: SourceType;
  reliability: SourceReliabilityScore;

  /** Confidence level for this individual claim */
  confidence: number; // 0.0–1.0

  /** Version this claim applies to, if stated */
  version?: string;
  /** ISO date when source was published/updated */
  publishedAt?: string;
  /** ISO date when source was last modified (if explicitly present) */
  lastUpdatedAt?: string;
  /** Source author/organization if explicitly present */
  author?: string;
  /** When the claim was extracted */
  extractedAt: number;

  /** IDs of claims this claim supports */
  supports: string[];
  /** IDs of claims this claim contradicts */
  contradicts: string[];

  /** Stage 2 Epistemic Additions: */
  /** Explicit classification: FACT | INFERENCE | HYPOTHESIS | VERIFIED_CONCLUSION */
  epistemicLabel?: EpistemicLabel;
  /** Formal verification status under epistemic verification policy */
  verificationStatus?: VerificationStatus;
  /** Supporting evidence excerpts with origin URL and source type */
  supportingExcerpts?: ClaimExcerpt[];
  /** Contradicting evidence excerpts with origin URL and source type */
  contradictingExcerpts?: ClaimExcerpt[];
  /** Full provenance and metadata */
  provenance?: ClaimProvenance;
  /** Explanation of why this verification status / label was assigned */
  verificationReason?: string;
}

// ---------------------------------------------------------------------------
// 3. Research Source
// ---------------------------------------------------------------------------

export interface ResearchSource {
  id: string;
  url: string;
  title: string;
  type: SourceType;
  /** Raw sanitized text (prompt-injection stripped) */
  sanitizedContent: string;
  fetchedAt: number;
  reliability: SourceReliabilityScore;
  /** Whether prompt injection was detected in the content */
  injectionDetected: boolean;
  /** Extracted ISO publication timestamp if available */
  publishedAt?: string;
  /** Extracted ISO last-modified timestamp if explicitly reported */
  lastUpdatedAt?: string;
  /** Extracted author or organization name if explicitly reported */
  author?: string;
  /** SHA-256 hash of sanitized content for change/version tracking */
  contentHash?: string;
  /** Detected framework/library/document version if available */
  detectedVersion?: string;
}

// ---------------------------------------------------------------------------
// 4. Contradiction Detection
// ---------------------------------------------------------------------------

export type ContradictionSeverity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
export type ContradictionResolution =
  | "VERSION_DEPENDENT"
  | "CONTEXT_DEPENDENT"
  | "SOURCE_AUTHORITY_RESOLVED"
  | "RECENCY_RESOLVED"
  | "UNRESOLVED";

export interface ContradictionRecord {
  id: string;
  topic: string;
  claimA: ResearchClaim;
  claimB: ResearchClaim;
  severity: ContradictionSeverity;
  resolution: ContradictionResolution;
  resolutionExplanation: string;
  /** Which claim is more likely correct after resolution attempt */
  preferredClaimId: string | null;
  /** Final confidence after contradiction analysis */
  resolvedConfidence: number;
}

// ---------------------------------------------------------------------------
// 5. Query Planning
// ---------------------------------------------------------------------------

export interface ResearchQueryPlan {
  originalQuestion: string;
  primaryQuery: string;
  secondaryQueries: string[];
  officialDocQuery: string;
  versionSpecificQuery: string;
  knownIssueQuery: string;
  implementationQuery: string;
  searchDomains: string[];
  estimatedComplexity: "SIMPLE" | "MODERATE" | "COMPLEX";
  depth?: ResearchDepth;
  scope?: ResearchScope;
  maxSources?: number;
  allowedDomains?: string[];
  researchGoals?: string[];
  subtasks?: ResearchSubtask[];
}

// ---------------------------------------------------------------------------
// 6. Browser Context
// ---------------------------------------------------------------------------

export interface BrowserPageContext {
  currentUrl: string;
  pageTitle: string;
  visibleText: string;
  selectedText?: string;
  pageHeadings: string[];
  codeSnippets: string[];
  tabId?: string;
  capturedAt: number;
  publishedAt?: string;
}

// ---------------------------------------------------------------------------
// 7. Project Research Bridge
// ---------------------------------------------------------------------------

export interface ProjectResearchContext {
  projectName: string;
  projectPath: string;
  packageJson?: Record<string, unknown>;
  architecture?: string;
  dependencies?: Record<string, string>;
  relevantFiles: Array<{
    path: string;
    content: string;
    relevanceScore: number;
  }>;
  runtimeErrors?: string[];
  testResults?: string;
}

// ---------------------------------------------------------------------------
// 8. Documentation Comparison
// ---------------------------------------------------------------------------

export type ComparisonStatus =
  | "MATCH"
  | "PARTIAL_MATCH"
  | "MISMATCH"
  | "NOT_FOUND"
  | "PARTIALLY_ALIGNED"
  | "MISSING_REQUIREMENT";

export interface DocumentationRequirement {
  requirementId: string;
  description: string;
  evidenceFromDocs: string;
  sourceUrl: string;
  sourceSection: string;
  isCritical: boolean;
}

export interface ImplementationFinding {
  requirementId: string;
  requirement: DocumentationRequirement;
  implementationLocation: string; // e.g., "src/backend/voice/GeminiLive.ts:142"
  implementationSnippet: string;
  status: ComparisonStatus;
  explanation: string;
  potentialIssue?: string;
}

export interface ComparisonReport {
  reportId: string;
  generatedAt: number;
  documentationSources: ResearchSource[];
  requirements: DocumentationRequirement[];
  findings: ImplementationFinding[];
  overallStatus: ComparisonStatus;
  summary: string;
  criticalMismatches: ImplementationFinding[];
}

// ---------------------------------------------------------------------------
// 9. Research Session & Results
// ---------------------------------------------------------------------------

export interface ResearchSession {
  sessionId: string;
  startedAt: number;
  completedAt?: number;
  query: string;
  queryPlan: ResearchQueryPlan;
  sources: ResearchSource[];
  claims: ResearchClaim[];
  contradictions: ContradictionRecord[];
  citations?: CitationEntry[];
  browserContext?: BrowserPageContext;
  projectContext?: ProjectResearchContext;
  depth?: ResearchDepth;
  scope?: ResearchScope;
  changedSources?: ChangedSourceRecord[];
  status: "ACTIVE" | "COMPLETE" | "FAILED" | "CANCELLED";
}

export interface EpistemicUncertaintyNote {
  topic: string;
  reason: string;
  conflictingClaims?: string[];
  severity: "LOW" | "MEDIUM" | "HIGH";
}

export interface EpistemicSummary {
  verifiedConclusions: ResearchClaim[];
  facts: ResearchClaim[];
  inferences: ResearchClaim[];
  hypotheses: ResearchClaim[];
  uncertainties: EpistemicUncertaintyNote[];
}

export interface SynthesizedResearchResult {
  sessionId: string;
  query: string;
  answer: string;
  confidence: "HIGH" | "MEDIUM" | "LOW";
  confidenceScore: number;
  keyFindings: Array<{
    finding: string;
    supportingClaims: string[]; // claim IDs
    citationSummary: string;
  }>;
  contradictions: ContradictionRecord[];
  citations: CitationEntry[];
  comparisonReport?: ComparisonReport;
  generatedAt: number;
  securityFlags: string[];

  /** Stage 2 Epistemic Additions */
  epistemicSummary?: EpistemicSummary;
  hasUncertainty?: boolean;
  uncertaintyReport?: string[];
  duplicateClusters?: DuplicateCluster[];
  /** Phase 15 Gap Closure Additions: Explicit planning bounds and source change detection */
  researchPlan?: {
    depth: ResearchDepth;
    scope: ResearchScope;
    maxSources: number;
    allowedDomains?: string[];
    researchGoals: string[];
    subtasks: ResearchSubtask[];
  };
  changedSources?: ChangedSourceRecord[];
}

export interface DuplicateCluster {
  canonicalUrl: string;
  duplicateUrls: string[];
  similarityScore: number;
  isSyndicated: boolean;
  reason: string;
}

export interface DuplicateDetectionReport {
  clusters: DuplicateCluster[];
  uniqueSourceCount: number;
  duplicateSourceCount: number;
  totalEvaluated: number;
}

export interface QueryRefinementStep {
  iteration: number;
  originalQuery: string;
  refinedQuery: string;
  targetAngle: "OFFICIAL_DOC" | "VERSION_SPECIFIC" | "KNOWN_ISSUE" | "DISAMBIGUATION" | "DEEPER_EVIDENCE";
  reason: string;
}

export interface RefinedQueryPlan extends ResearchQueryPlan {
  refinements: QueryRefinementStep[];
  currentIteration: number;
  maxIterations: number;
}

// ---------------------------------------------------------------------------
// 10. Citation System
// ---------------------------------------------------------------------------

export interface CitationEntry {
  citationId: string;
  claimId: string;
  claim: string;
  evidence: string;
  sourceUrl: string;
  sourceTitle: string;
  sourceType: SourceType;
  relevantSection?: string;
  publishedAt?: string;
  lastUpdatedAt?: string;
  author?: string;
  reliability: number;
}

// ---------------------------------------------------------------------------
// 11. REST API Request/Response models
// ---------------------------------------------------------------------------

export interface ResearchQueryRequest {
  question: string;
  projectPath?: string;
  projectVersion?: string;
  browserContext?: BrowserPageContext;
  browserContexts?: BrowserPageContext[];
  disableExternalSearch?: boolean;
  maxSources?: number;
  requireOfficial?: boolean;
  depth?: ResearchDepth;
  scope?: ResearchScope;
  allowedDomains?: string[];
}

export interface ResearchCompareRequest {
  documentationUrl: string;
  projectPath: string;
  specificFiles?: string[];
  focusArea?: string;
}

export interface ResearchBrowserContextRequest {
  browserContext: BrowserPageContext;
  projectPath?: string;
  question?: string;
}

export interface ResearchSessionResponse {
  sessionId: string;
  status: string;
  query: string;
  sourceCount: number;
  claimCount: number;
  contradictionCount: number;
  startedAt: number;
}

export interface ResearchClaimsResponse {
  sessionId: string;
  claims: ResearchClaim[];
  totalCount: number;
}

export interface ResearchCitationsResponse {
  sessionId: string;
  citations: CitationEntry[];
  totalCount: number;
}

export interface EpistemicQueryRequest {
  question: string;
  maxSources?: number;
  requireOfficial?: boolean;
  projectPath?: string;
  projectVersion?: string;
  browserContext?: BrowserPageContext;
  browserContexts?: BrowserPageContext[];
  disableExternalSearch?: boolean;
  allowRefinement?: boolean;
  depth?: ResearchDepth;
  scope?: ResearchScope;
  allowedDomains?: string[];
}

export interface DuplicateDetectionRequest {
  sources: Array<{ url: string; title: string; content: string; canonicalUrl?: string }>;
}

export interface VerifyClaimsRequest {
  claims: ResearchClaim[];
  sources?: ResearchSource[];
}
