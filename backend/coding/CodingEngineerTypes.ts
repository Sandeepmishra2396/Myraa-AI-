/**
 * MYRAA — Phase 23: Autonomous Coding Engineer
 * CodingEngineerTypes
 *
 * Core domain types and contracts for the Autonomous Software Engineering workflow.
 */

export type EvidenceClassification = "OBSERVED_FACT" | "INFERENCE" | "RESEARCH_FINDING";

export interface InvestigationEvidence {
  id: string;
  type: "SOURCE_CODE" | "LOG" | "COMPILER_ERROR" | "TEST_FAILURE" | "CONFIG" | "RESEARCH";
  source: string;
  snippet: string;
  interpretation: string;
  classification: EvidenceClassification;
  timestamp: number;
}

export interface RootCauseAnalysis {
  problem: string;
  evidence: InvestigationEvidence[];
  likelyRootCause: string;
  alternativeCauses: string[];
  confidence: "HIGH" | "MEDIUM" | "LOW";
  confidenceScore: number;
  affectedFiles: string[];
  potentialRisk: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  isLowConfidenceAssumption: boolean;
}

export type ChangeSetStatus =
  | "PENDING"
  | "APPROVED"
  | "EXECUTED"
  | "FAILED"
  | "REVERTED"
  | "INVALIDATED";

export type PatchOperationType = "modify" | "create" | "delete";

export interface FileSnapshotRecord {
  filePath: string;
  operation: PatchOperationType;
  existsBefore: boolean;
  beforeContent: string | null;
  preHash: string | null;
  postHash?: string | null;
  sizeBytesBefore: number;
  capturedAt: number;
}

export interface PatchPreviewFileSummary {
  filePath: string;
  operation: PatchOperationType;
  existsBefore: boolean;
  currentHash: string | null;
  predictedHash: string | null;
  hunksApplied: number;
  linesAdded: number;
  linesRemoved: number;
  beforeContent: string | null;
  afterContent: string | null;
}

export interface PatchPreviewResult {
  valid: boolean;
  errors: string[];
  files: PatchPreviewFileSummary[];
  targetFiles: string[];
}

export interface RollbackVerifiedFile {
  filePath: string;
  operation: PatchOperationType;
  restored: boolean;
  expectedPreHash: string | null;
  verifiedHash: string | null;
}

export interface RollbackReport {
  revertedAt: number;
  reason: string;
  verifiedFiles: RollbackVerifiedFile[];
}

export interface ChangeSet {
  changeSetId: string;
  taskId: string;
  patch: string;
  patchHash?: string;
  workspaceRoot?: string;
  approvedFiles: string[];
  approvedOperations: string[];
  approvedRisk: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  approvalTimestamp?: number;
  approvalSource?: "USER_EXPLICIT" | "CONVERSATIONAL_CONFIRMATION";
  executionStatus: ChangeSetStatus;
  originalFileBackups: Record<string, string>;
  snapshots?: Record<string, FileSnapshotRecord>;
  modifiedFiles?: string[];
  createdFiles?: string[];
  deletedFiles?: string[];
  dryRunPreview?: PatchPreviewResult;
  rollbackProposal?: {
    reason: string;
    restoreOperations: string[];
    targetFiles: string[];
  };
  rollbackReport?: RollbackReport;
  // SEC-09: Cryptographic approval token bindings
  approvalToken?: string;
  tokenExpiresAt?: number;
  tokenConsumed?: boolean;
  tokenConsumedAt?: number;
  issuedToActorId?: string;
  // Phase 16.4: Cryptographic single-use rollback confirmation token
  rollbackToken?: string;
  rollbackTokenExpiresAt?: number;
  rollbackTokenConsumed?: boolean;
  rollbackTokenConsumedAt?: number;
}

export interface CodingExecutionPlan {
  planId: string;
  problem: string;
  rootCause: string;
  files: string[];
  changesSummary: string;
  risk: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  tests: string[];
  approvalPrompt: string;
  isApproved: boolean;
  changeSetId: string;
  approvalToken?: string;
  tokenExpiresAt?: number;
}

export interface CodingVerificationReport {
  verified: boolean;
  status?: EngineeringCheckStatus;
  changeActuallyApplied: boolean;
  testsPassed: boolean;
  buildCheckPassed: boolean;
  evidence: string[];
  exitCode: number;
  testResults: string[];
  regressionPassed: boolean;
  checkResults?: EngineeringRunResult[];
}

export interface FinalEngineeringReport {
  problem: string;
  rootCause: string;
  evidence: InvestigationEvidence[];
  filesChanged: string[];
  patchSummary: string;
  testsRun: string[];
  testResults: string[];
  buildStatus: string;
  verificationEvidence: string[];
  remainingRisks: string[];
}

export type EngineeringRunnerKind =
  | "tsc"
  | "vitest"
  | "jest"
  | "pytest"
  | "eslint"
  | "ruff"
  | "build";

export type EngineeringCheckStatus =
  | "PASSED"
  | "FAILED"
  | "UNVERIFIED"
  | "TIMEOUT"
  | "CANCELLED"
  | "BLOCKED";

export interface StructuredDiagnostic {
  filePath?: string;
  line?: number;
  column?: number;
  code?: string;
  severity: "info" | "warning" | "error";
  category: "compiler" | "test" | "lint" | "build" | "dependency" | "runtime" | "security";
  message: string;
  stackTrace?: string;
}

export interface EngineeringTestCounts {
  total?: number;
  passed?: number;
  failed?: number;
  skipped?: number;
  errors?: number;
}

export interface EngineeringRunResult {
  runner: EngineeringRunnerKind;
  status: EngineeringCheckStatus;
  executed: boolean;
  verified: boolean;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  cancelled?: boolean;
  counts?: EngineeringTestCounts;
  diagnostics: StructuredDiagnostic[];
  failureCategory?: string;
  summary: string;
}

export interface BoundedRetryState {
  attempt: number;
  maxRetries: number;
  exhausted: boolean;
  repeatedFailureHalted: boolean;
  failureSignature?: string;
}

export interface ExternalDocInputSpec {
  title: string;
  url: string;
  content: string;
  library?: string;
  targetVersion?: string;
}

export interface CodingKnowledgeContextSummary {
  projectId: string;
  ownerId: string;
  kgNodeCount: number;
  kgEdgeCount: number;
  kgSummary: string;
  memoryCount: number;
  decisionCount: number;
  observedFacts: string[];
  inferredConclusions: string[];
  externalResearch: Array<{
    url: string;
    title: string;
    domain: string;
    sourceTrust: string;
    versionMatch: string;
    fencedContent: string;
    rejected: boolean;
    rejectionReason?: string;
  }>;
  citations: Array<{
    citationId: string;
    title: string;
    url: string;
    versionMatch: string;
  }>;
  warnings: string[];
}

export interface CodingEngineerRequest {
  goal: string;
  project?: string;
  projectId?: string;
  ownerId?: string;
  subsystem?: string;
  file?: string;
  workspaceRoot?: string;
  patch?: string;
  proposedContent?: string;
  applyToDisk?: boolean;
  verificationChecks?: EngineeringRunnerKind[];
  testFiles?: string[];
  maxRetries?: number;
  retryAttempt?: number;
  previousFailureSignature?: string;
  runnerTimeoutMs?: number;
  userApprovalGranted?: boolean;
  approvalToken?: string;
  changeSetId?: string;
  mockCompilerError?: string;
  mockLogOutput?: string;
  mockTestFailure?: string;
  allowResearch?: boolean;
  externalDocs?: ExternalDocInputSpec[];
  groundedDocLibraries?: string[];
  proposeSolutionMemory?: boolean;
  issueNodeId?: string;
  conversationalConfirmation?: string;
  contextId?: string;
  /** Optional linked canonical TaskOrchestrator planId (Phase 17.7). */
  planId?: string;
}

export interface CodingEngineerResult {
  taskId: string;
  status:
    | "INVESTIGATED"
    | "AWAITING_USER_APPROVAL"
    | "COMPLETED"
    | "BLOCKED"
    | "FAILED"
    | "CANCELLED";
  rootCauseAnalysis?: RootCauseAnalysis;
  executionPlan?: CodingExecutionPlan;
  changeSet?: ChangeSet;
  verificationReport?: CodingVerificationReport;
  finalReport?: FinalEngineeringReport;
  runnerResults?: EngineeringRunResult[];
  retryState?: BoundedRetryState;
  appliedTransaction?: {
    modifiedFiles: string[];
    createdFiles: string[];
    deletedFiles: string[];
  };
  codingContext?: CodingKnowledgeContextSummary;
  kgSyncResult?: {
    issueNodeId?: string;
    synced: boolean;
    relationTypes: string[];
    reason?: string;
  };
  memoryProposal?: {
    proposalId: string;
    status: string;
    requiresHumanApproval: boolean;
  };
  approvalPrompt?: string;
  blockReason?: string;
  /** Canonical TaskOrchestrator planId synchronized for this coding workflow (Phase 17.7). */
  canonicalPlanId?: string;
  requiresUserApproval: boolean;
  finalAnswer: string;
}
