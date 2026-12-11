/**
 * MYRAA — CodingMemoryService (Phase 16.6)
 *
 * Governed project coding memory manager reusing existing:
 * - GoverningMemoryGate (human-approved single-use confirmation + DLP + durable queue)
 * - MemoryManager (strict project & owner isolated retrieval)
 * - ProjectDecisionStore (confirmed architectural decisions & milestones)
 * - KnowledgeGraphCodingBridge (verified-only graph linking)
 *
 * Strictly enforces:
 * - Never writes directly to canonical memory without explicit human approval
 * - Never saves failed or unverified changes as verified solutions / resolved bugs
 * - Duplicate & conflict detection before proposal creation
 * - Strict cross-project and cross-owner isolation
 */

import crypto from "node:crypto";
import {
  governingMemoryGate,
  type GoverningMemoryGate,
} from "../companion/GoverningMemoryGate.ts";
import type {
  MemoryApprovalContext,
  MemoryWriteRequest,
  PublicMemoryWriteRequest,
} from "../companion/GoverningMemoryTypes.ts";
import { memoryManager, type MemoryManager } from "../memory/MemoryManager.ts";
import type {
  EnhancedMemory,
  KnowledgeCategory,
  MemoryCategory,
} from "../memory/MemoryTypes.ts";
import {
  projectDecisionStore,
  type ProjectDecisionStore,
} from "../projects/ProjectDecisionStore.ts";
import type { ProjectDecision } from "../projects/ProjectTypes.ts";
import {
  knowledgeGraphCodingBridge,
  type KnowledgeGraphCodingBridge,
} from "../knowledge/KnowledgeGraphCodingBridge.ts";
import type { ChangeSet, CodingVerificationReport } from "./CodingEngineerTypes.ts";

export type CodingMemoryKind =
  | "convention"
  | "architecture_decision"
  | "resolved_bug"
  | "verified_solution"
  | "coding_fact";

export interface CodingMemoryProposalInput {
  kind: CodingMemoryKind;
  title: string;
  content: string;
  projectId: string;
  ownerId: string;
  key?: string;
  rationale?: string;
  tags?: string[];
  affectedFiles?: string[];
  symbols?: string[];
  changeSet?: ChangeSet;
  verificationReport?: CodingVerificationReport;
  updateExisting?: boolean;
  sessionId?: string;
  actorRole?: string;
  provenance?: string;
}

export interface DuplicateOrConflictAssessment {
  status: "unique" | "duplicate" | "similar" | "conflict";
  matchedMemoryId?: string;
  matchedText?: string;
  similarityScore: number;
  conflictReason?: string;
  requiresHumanReview: boolean;
}

export interface CodingMemoryProposalResult {
  proposalId: string;
  status: "AWAITING_HUMAN_APPROVAL" | "APPROVED";
  request: PublicMemoryWriteRequest;
  duplicateOrConflict: DuplicateOrConflictAssessment;
  requiresHumanApproval: boolean;
  approvalToken?: string;
}

export interface ArchitecturalDecisionInput {
  id?: string;
  projectId: string;
  ownerId: string;
  title: string;
  description: string;
  rationale?: string;
  type?: "decision" | "milestone";
  affectedFiles?: string[];
  symbols?: string[];
  supersedesDecisionId?: string;
  workspaceRoot?: string;
  sessionId?: string;
  actorRole?: string;
}

export interface ArchitecturalDecisionProposalResult {
  decision: ProjectDecision;
  memoryProposal: CodingMemoryProposalResult;
  duplicateOrConflict: DuplicateOrConflictAssessment;
}

export interface ScopedCodingMemoryResult {
  projectId: string;
  ownerId: string;
  memories: EnhancedMemory[];
  decisions: ProjectDecision[];
  pendingProposals: PublicMemoryWriteRequest[];
}

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "when",
  "only",
  "your",
  "have",
  "must",
  "should",
  "code",
  "project",
  "file",
  "files",
]);

const POSITIVE_DIRECTIVES = ["always", "prefer", "use", "require", "enable", "enforce", "keep"];
const NEGATIVE_DIRECTIVES = ["never", "avoid", "forbid", "ban", "disable", "do not", "don't", "dont", "stop"];

const MUTUALLY_EXCLUSIVE_PAIRS: Array<[string, string]> = [
  ["vitest", "jest"],
  ["tabs", "spaces"],
  ["pnpm", "npm"],
  ["npm", "yarn"],
  ["eslint", "biome"],
  ["postgresql", "mongodb"],
  ["rest", "graphql"],
  ["tailwind", "styled-components"],
  ["esm", "commonjs"],
];

function tokenize(text: string): Set<string> {
  const tokens = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  return new Set(tokens);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function detectDirectiveConflict(candidateText: string, existingText: string): string | undefined {
  const cLower = candidateText.toLowerCase();
  const eLower = existingText.toLowerCase();

  const cHasNeg = NEGATIVE_DIRECTIVES.some((d) => cLower.includes(d));
  const cHasPos = POSITIVE_DIRECTIVES.some((d) => cLower.includes(d));
  const eHasNeg = NEGATIVE_DIRECTIVES.some((d) => eLower.includes(d));
  const eHasPos = POSITIVE_DIRECTIVES.some((d) => eLower.includes(d));

  if ((cHasNeg && eHasPos && !eHasNeg) || (cHasPos && !cHasNeg && eHasNeg)) {
    return "Opposing directive polarity (positive vs negative requirement) on overlapping coding topic.";
  }

  for (const [left, right] of MUTUALLY_EXCLUSIVE_PAIRS) {
    const cLeft = new RegExp(`\\b${left}\\b`, "i").test(cLower);
    const cRight = new RegExp(`\\b${right}\\b`, "i").test(cLower);
    const eLeft = new RegExp(`\\b${left}\\b`, "i").test(eLower);
    const eRight = new RegExp(`\\b${right}\\b`, "i").test(eLower);
    if ((cLeft && eRight && !eLeft) || (cRight && eLeft && !eRight)) {
      return `Conflicting technology/convention choice ('${left}' vs '${right}').`;
    }
  }

  return undefined;
}

function mapKindToCategories(kind: CodingMemoryKind): {
  category: MemoryCategory;
  knowledgeType: KnowledgeCategory;
} {
  switch (kind) {
    case "convention":
      return { category: "decision", knowledgeType: "instructions" };
    case "architecture_decision":
      return { category: "decision", knowledgeType: "decisions" };
    case "resolved_bug":
      return { category: "project", knowledgeType: "project_knowledge" };
    case "verified_solution":
      return { category: "skill", knowledgeType: "project_knowledge" };
    case "coding_fact":
    default:
      return { category: "fact", knowledgeType: "facts" };
  }
}

export function assertVerifiedEvidenceForCodingMemory(
  kind: CodingMemoryKind,
  report?: CodingVerificationReport,
): void {
  if (kind !== "verified_solution" && kind !== "resolved_bug") {
    return;
  }
  if (!report) {
    throw new Error(
      `UNVERIFIED_SOLUTION_FORBIDDEN: Cannot propose '${kind}' without an executed CodingVerificationReport.`,
    );
  }
  if (!report.verified || report.status === "UNVERIFIED" || report.status === "FAILED" || report.status === "BLOCKED" || report.status === "TIMEOUT" || report.status === "CANCELLED") {
    throw new Error(
      `UNVERIFIED_SOLUTION_FORBIDDEN: VerificationReport status is '${report.status || "unknown"}' (verified=${String(report.verified)}). Failed or unverified fixes must never be saved as verified coding memory.`,
    );
  }
  if (typeof report.exitCode === "number" && report.exitCode !== 0) {
    throw new Error(
      `UNVERIFIED_SOLUTION_FORBIDDEN: VerificationReport exitCode is ${report.exitCode}; non-zero exit codes cannot be saved as verified coding memory.`,
    );
  }
  const hasPassingExecution =
    report.testsPassed ||
    report.buildCheckPassed ||
    Boolean(report.checkResults?.some((r) => r.executed && r.verified));
  if (!hasPassingExecution) {
    throw new Error(
      "UNVERIFIED_SOLUTION_FORBIDDEN: No passing test, build, or lint runner execution was recorded.",
    );
  }
}

export class CodingMemoryService {
  private readonly gate: GoverningMemoryGate;
  private readonly manager: MemoryManager;
  private readonly decisionStore: ProjectDecisionStore;
  private readonly kgBridge: KnowledgeGraphCodingBridge;

  constructor(deps?: {
    gate?: GoverningMemoryGate;
    manager?: MemoryManager;
    decisionStore?: ProjectDecisionStore;
    kgBridge?: KnowledgeGraphCodingBridge;
  }) {
    this.gate = deps?.gate ?? governingMemoryGate;
    this.manager = deps?.manager ?? memoryManager;
    this.decisionStore = deps?.decisionStore ?? projectDecisionStore;
    this.kgBridge = deps?.kgBridge ?? knowledgeGraphCodingBridge;
  }

  private assertScope(projectId?: string, ownerId?: string): { projectId: string; ownerId: string } {
    const cleanProject = String(projectId || "").trim();
    const cleanOwner = String(ownerId || "").trim();
    if (!cleanProject || !cleanOwner) {
      throw new Error(
        "CODING_MEMORY_SCOPE_REQUIRED: Both 'projectId' and 'ownerId' are required for isolated coding memory operations.",
      );
    }
    return { projectId: cleanProject, ownerId: cleanOwner };
  }

  private redactRequest(req: MemoryWriteRequest): PublicMemoryWriteRequest {
    const { oneTimeToken: _redacted, ...publicReq } = req;
    return { ...publicReq };
  }

  async detectDuplicatesAndConflicts(params: {
    projectId: string;
    ownerId: string;
    key?: string;
    text: string;
  }): Promise<DuplicateOrConflictAssessment> {
    const { projectId, ownerId } = this.assertScope(params.projectId, params.ownerId);
    const existing = await this.manager.searchMemories({
      projectId,
      ownerId,
      isExternal: true,
      includeShared: false,
      projectInclusionPolicy: "strict_project_only",
      includeNeedsRevalidation: true,
      limit: 100,
    });

    const scopedExisting = existing.filter(
      (m) => m.projectId === projectId && m.ownerId === ownerId,
    );

    const candidateNorm = params.text.trim().toLowerCase().replace(/\s+/g, " ");
    const candidateTokens = tokenize(params.text);
    const cleanKey = params.key?.trim().toLowerCase();

    let bestAssessment: DuplicateOrConflictAssessment = {
      status: "unique",
      similarityScore: 0,
      requiresHumanReview: false,
    };

    for (const mem of scopedExisting) {
      const memNorm = String(mem.text || "").trim().toLowerCase().replace(/\s+/g, " ");
      const memKey = mem.key?.trim().toLowerCase();
      const score = memNorm === candidateNorm
        ? 1.0
        : jaccardSimilarity(candidateTokens, tokenize(mem.text || ""));

      const conflictReason =
        score >= 0.2 || (cleanKey && memKey && cleanKey === memKey)
          ? detectDirectiveConflict(params.text, mem.text || "")
          : undefined;

      if (conflictReason) {
        return {
          status: "conflict",
          matchedMemoryId: mem.id,
          matchedText: mem.text,
          similarityScore: Number(Math.max(score, 0.5).toFixed(4)),
          conflictReason,
          requiresHumanReview: true,
        };
      }

      if (memNorm === candidateNorm || (cleanKey && memKey && cleanKey === memKey && score >= 0.7)) {
        return {
          status: "duplicate",
          matchedMemoryId: mem.id,
          matchedText: mem.text,
          similarityScore: Number(Math.max(score, 0.95).toFixed(4)),
          requiresHumanReview: true,
        };
      }

      if (score >= 0.6 && score > bestAssessment.similarityScore) {
        bestAssessment = {
          status: "similar",
          matchedMemoryId: mem.id,
          matchedText: mem.text,
          similarityScore: Number(score.toFixed(4)),
          requiresHumanReview: true,
        };
      }
    }

    // Also check pending human-approval queue within identical owner+project scope
    const pending = this.gate.listPendingRequests(ownerId).filter(
      (req) => req.proposedMemory?.projectId === projectId || req.projectId === projectId,
    );
    for (const req of pending) {
      const reqText = String(req.proposedMemory?.text || "");
      const reqKey = req.proposedMemory?.key?.trim().toLowerCase();
      const score = jaccardSimilarity(candidateTokens, tokenize(reqText));
      const conflictReason =
        score >= 0.2 || (cleanKey && reqKey && cleanKey === reqKey)
          ? detectDirectiveConflict(params.text, reqText)
          : undefined;

      if (conflictReason) {
        return {
          status: "conflict",
          matchedMemoryId: req.id,
          matchedText: reqText,
          similarityScore: Number(Math.max(score, 0.5).toFixed(4)),
          conflictReason: `Conflicts with pending memory proposal '${req.id}': ${conflictReason}`,
          requiresHumanReview: true,
        };
      }

      if (score >= 0.85 || (cleanKey && reqKey && cleanKey === reqKey)) {
        return {
          status: "duplicate",
          matchedMemoryId: req.id,
          matchedText: reqText,
          similarityScore: Number(Math.max(score, 0.9).toFixed(4)),
          conflictReason: `Duplicates pending memory proposal '${req.id}'.`,
          requiresHumanReview: true,
        };
      }
    }

    return bestAssessment;
  }

  /**
   * Propose coding memory via GoverningMemoryGate.
   * NEVER writes directly to canonical memory without explicit human approval.
   */
  async proposeCodingMemory(input: CodingMemoryProposalInput): Promise<CodingMemoryProposalResult> {
    const { projectId, ownerId } = this.assertScope(input.projectId, input.ownerId);
    const title = String(input.title || "").trim();
    const content = String(input.content || "").trim();
    if (!title || !content) {
      throw new Error("INVALID_CODING_MEMORY: Both 'title' and 'content' are required.");
    }

    // Never allow failed/unverified fixes to be saved as verified solutions or resolved bugs
    assertVerifiedEvidenceForCodingMemory(input.kind, input.verificationReport);

    const isVerified = Boolean(
      input.verificationReport &&
        input.verificationReport.verified &&
        input.verificationReport.status !== "UNVERIFIED" &&
        input.verificationReport.status !== "FAILED" &&
        input.verificationReport.exitCode === 0,
    );

    const formattedText = `[${input.kind}] ${title}: ${content}${
      input.rationale ? ` (Rationale: ${input.rationale})` : ""
    }`;

    const duplicateOrConflict = await this.detectDuplicatesAndConflicts({
      projectId,
      ownerId,
      key: input.key,
      text: formattedText,
    });

    const { category, knowledgeType } = mapKindToCategories(input.kind);
    const tags = Array.from(
      new Set([
        "coding-memory",
        input.kind,
        ...(input.tags || []),
        ...(input.affectedFiles || []).slice(0, 5),
      ]),
    );

    const shouldUpdateExisting =
      Boolean(input.updateExisting) &&
      Boolean(duplicateOrConflict.matchedMemoryId) &&
      (duplicateOrConflict.status === "duplicate" ||
        duplicateOrConflict.status === "similar" ||
        duplicateOrConflict.status === "conflict");

    let targetVersion: number | undefined;
    if (shouldUpdateExisting && duplicateOrConflict.matchedMemoryId) {
      const targetMem = await this.manager.getMemory(duplicateOrConflict.matchedMemoryId);
      if (targetMem && targetMem.projectId === projectId && targetMem.ownerId === ownerId) {
        targetVersion = targetMem.version ?? 1;
      }
    }

    const dedupHint =
      duplicateOrConflict.status === "unique"
        ? undefined
        : {
            match:
              duplicateOrConflict.status === "duplicate"
                ? ("exact" as const)
                : duplicateOrConflict.status === "conflict"
                  ? ("conflict" as const)
                  : ("similar" as const),
            matchedMemoryId: duplicateOrConflict.matchedMemoryId,
            similarityScore: duplicateOrConflict.similarityScore,
            requiresHumanReview: true,
            reason:
              duplicateOrConflict.conflictReason ||
              `Detected ${duplicateOrConflict.status} scoped coding memory (${duplicateOrConflict.matchedMemoryId}).`,
          };

    const req = await this.gate.requestWrite({
      action: shouldUpdateExisting && typeof targetVersion === "number" ? "UPDATE" : "CREATE",
      expectedVersion: targetVersion,
      proposedMemory: {
        ...(shouldUpdateExisting && duplicateOrConflict.matchedMemoryId
          ? { id: duplicateOrConflict.matchedMemoryId }
          : {}),
        category,
        knowledgeType,
        key: input.key || `${input.kind}:${title.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 48)}`,
        summary: title,
        text: formattedText,
        importance:
          input.kind === "architecture_decision" || input.kind === "verified_solution"
            ? "high"
            : "medium",
        confidence: isVerified ? "high" : "medium",
        source: isVerified ? "system_generated" : "conversation_extracted",
        ownerId,
        projectId,
        memoryScope: "project",
        tags,
        confidenceBasis: isVerified
          ? `Execution verified (changeSet=${input.changeSet?.changeSetId || "n/a"}, exitCode=${input.verificationReport?.exitCode ?? 0})`
          : "Proposed coding convention/knowledge awaiting human review",
        verificationStatus: isVerified ? "test_verified" : "unverified",
        sourceProvenance: {
          sourceType: "coding_memory_service",
          reference: input.changeSet?.changeSetId || input.affectedFiles?.join(", ") || projectId,
          evidence: input.verificationReport?.evidence?.join("; ") || input.verificationReport?.testResults?.join("; "),
          extractedAt: new Date().toISOString(),
          epistemicOrigin: isVerified ? "externally_verified" : "ai_inferred",
        },
        ...(duplicateOrConflict.status === "conflict" && duplicateOrConflict.matchedMemoryId
          ? {
              relationships: {
                contradicts: [duplicateOrConflict.matchedMemoryId],
              },
            }
          : {}),
      },
      reason:
        input.rationale ||
        `Coding memory proposal (${input.kind}) for project '${projectId}' requiring explicit human approval`,
      confidence: isVerified ? 0.92 : 0.72,
      source: isVerified ? "system_generated" : "conversation_extracted",
      userId: ownerId,
      provenance: input.provenance || `CodingMemoryService.${input.kind}`,
      sessionId: input.sessionId,
      actorRole: input.actorRole || "operator",
      dedupHint,
    });

    return {
      proposalId: req.id,
      status: req.approved ? "APPROVED" : "AWAITING_HUMAN_APPROVAL",
      request: this.redactRequest(req),
      duplicateOrConflict,
      requiresHumanApproval: !req.approved,
      approvalToken: req.oneTimeToken,
    };
  }

  async approveMemoryProposal(params: {
    proposalId: string;
    approvalToken: string;
    context: MemoryApprovalContext;
    payloadOverride?: Partial<EnhancedMemory>;
  }): Promise<EnhancedMemory> {
    return await this.gate.approveWrite(
      params.proposalId,
      params.approvalToken,
      params.context,
      params.payloadOverride,
    );
  }

  rejectMemoryProposal(params: {
    proposalId: string;
    reason?: string;
    context?: MemoryApprovalContext;
  }): boolean {
    return this.gate.rejectWrite(params.proposalId, params.reason, params.context);
  }

  /**
   * Proposes an architectural decision in ProjectDecisionStore (confirmed=false) AND
   * queues an explicit human-approval memory proposal in GoverningMemoryGate.
   */
  async proposeArchitecturalDecision(
    input: ArchitecturalDecisionInput,
  ): Promise<ArchitecturalDecisionProposalResult> {
    const { projectId, ownerId } = this.assertScope(input.projectId, input.ownerId);
    const title = String(input.title || "").trim();
    const description = String(input.description || "").trim();
    if (!title || !description) {
      throw new Error("INVALID_DECISION: Both 'title' and 'description' are required.");
    }

    const existingDecisions = await this.decisionStore.listByProject(projectId);
    const decisionText = `${title}: ${description}`;
    let decisionOverlap: DuplicateOrConflictAssessment | undefined;

    for (const dec of existingDecisions) {
      const score = jaccardSimilarity(tokenize(decisionText), tokenize(dec.description));
      const conflictReason = score >= 0.2 ? detectDirectiveConflict(decisionText, dec.description) : undefined;
      if (conflictReason) {
        decisionOverlap = {
          status: "conflict",
          matchedMemoryId: dec.id,
          matchedText: dec.description,
          similarityScore: Number(Math.max(score, 0.5).toFixed(4)),
          conflictReason: `Conflicts with ProjectDecision '${dec.id}': ${conflictReason}`,
          requiresHumanReview: true,
        };
        break;
      }
      if (score >= 0.85) {
        decisionOverlap = {
          status: "duplicate",
          matchedMemoryId: dec.id,
          matchedText: dec.description,
          similarityScore: Number(score.toFixed(4)),
          conflictReason: `Duplicates existing ProjectDecision '${dec.id}'.`,
          requiresHumanReview: true,
        };
        break;
      }
    }

    const decision: ProjectDecision = {
      id: input.id || `dec_${crypto.randomUUID().slice(0, 12)}`,
      projectId,
      description: decisionText,
      timestamp: new Date().toISOString(),
      type: input.type || "decision",
      source: "ai_proposed",
      confirmed: false,
    };

    await this.decisionStore.saveDecision(decision);

    const memoryProposal = await this.proposeCodingMemory({
      kind: "architecture_decision",
      title,
      content: description,
      projectId,
      ownerId,
      key: `arch_decision:${decision.id}`,
      rationale: input.rationale,
      affectedFiles: input.affectedFiles,
      symbols: input.symbols,
      sessionId: input.sessionId,
      actorRole: input.actorRole,
      provenance: `CodingMemoryService.proposeArchitecturalDecision:${decision.id}`,
    });

    return {
      decision,
      memoryProposal,
      duplicateOrConflict: decisionOverlap || memoryProposal.duplicateOrConflict,
    };
  }

  /**
   * Confirms a proposed architectural decision after explicit human confirmation,
   * optionally commits its paired GoverningMemoryGate proposal, and syncs it to
   * KnowledgeGraphCodingBridge with DECIDED / AFFECTS / SUPERSEDES edges.
   */
  async confirmArchitecturalDecision(params: {
    decisionId: string;
    projectId: string;
    ownerId: string;
    humanConfirmed: boolean;
    affectedFiles?: string[];
    symbols?: string[];
    supersedesDecisionId?: string;
    workspaceRoot?: string;
    rationale?: string;
    memoryApproval?: {
      proposalId: string;
      approvalToken: string;
      context: MemoryApprovalContext;
    };
  }): Promise<{
    decision: ProjectDecision;
    approvedMemory?: EnhancedMemory;
    kgNodesCreated: number;
  }> {
    const { projectId, ownerId } = this.assertScope(params.projectId, params.ownerId);
    if (!params.humanConfirmed) {
      throw new Error(
        "HUMAN_CONFIRMATION_REQUIRED: Architectural decisions require explicit humanConfirmed=true before confirmation.",
      );
    }

    const confirmed = await this.decisionStore.confirmDecision(params.decisionId, projectId);
    if (!confirmed) {
      throw new Error(
        `DECISION_NOT_FOUND: Architectural decision '${params.decisionId}' not found for project '${projectId}'.`,
      );
    }

    let approvedMemory: EnhancedMemory | undefined;
    if (params.memoryApproval) {
      approvedMemory = await this.approveMemoryProposal(params.memoryApproval);
    }

    const kgResult = this.kgBridge.ingestArchitecturalDecision({
      projectName: projectId,
      decisionId: confirmed.id,
      title: confirmed.description.split(":")[0] || confirmed.id,
      rationale: params.rationale || confirmed.description,
      affectedFiles: params.affectedFiles,
      supersedesDecisionNodeId: params.supersedesDecisionId,
      confirmed: confirmed.confirmed,
      scope: { ownerId, projectId },
    });

    return {
      decision: confirmed,
      approvedMemory,
      kgNodesCreated: kgResult ? 1 + kgResult.edges.length : 0,
    };
  }

  /**
   * Retrieves coding conventions, architectural decisions, verified solutions,
   * and pending proposals strictly isolated to (projectId, ownerId).
   */
  async retrieveScopedCodingMemory(params: {
    query?: string;
    projectId: string;
    ownerId: string;
    limit?: number;
  }): Promise<ScopedCodingMemoryResult> {
    const { projectId, ownerId } = this.assertScope(params.projectId, params.ownerId);
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);

    const memoriesRaw = await this.manager.searchMemories({
      query: params.query,
      projectId,
      ownerId,
      isExternal: true,
      includeShared: false,
      projectInclusionPolicy: "strict_project_only",
      includeNeedsRevalidation: false,
      limit,
    });

    // Strict defense-in-depth filter against cross-owner or cross-project leakage
    const memories = memoriesRaw.filter(
      (m) => m.projectId === projectId && m.ownerId === ownerId,
    );

    const decisions = (await this.decisionStore.listByProject(projectId)).filter(
      (d) => d.projectId === projectId,
    );

    const pendingProposals = this.gate
      .listPendingRequests(ownerId)
      .filter(
        (req) =>
          req.userId === ownerId &&
          (req.proposedMemory?.projectId === projectId || req.projectId === projectId),
      );

    return {
      projectId,
      ownerId,
      memories,
      decisions,
      pendingProposals,
    };
  }
}

export const codingMemoryService = new CodingMemoryService();
