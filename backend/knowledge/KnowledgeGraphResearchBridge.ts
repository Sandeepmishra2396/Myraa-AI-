/**
 * MYRAA — Phase 24 + Phase 15.5: Governed Knowledge Graph Research Bridge
 * KnowledgeGraphResearchBridge
 *
 * Bridges Phase 8 / Phase 15 Research with the Personal Knowledge Graph strictly
 * through the governed ResearchMemoryBridge -> GoverningMemoryGate pipeline.
 *
 * Security & Governance Invariant:
 *   - Direct ungoverned writes to KnowledgeNodeStore/KnowledgeEdgeStore are FORBIDDEN.
 *   - External research findings MUST pass ResearchMemoryBridge + GoverningMemoryGate
 *     human approval before KnowledgeGraphMemoryBridge materializes `RESEARCH_CLAIM`,
 *     `SOURCE`, `SUPPORTED_BY`, and `CONTRADICTS` graph entities.
 */

import type {
  GraphAccessScope,
  KnowledgeNode,
  KnowledgeEdge,
} from "./KnowledgeGraphTypes.ts";
import { KnowledgeNodeStore, knowledgeNodeStore } from "./KnowledgeNodeStore.ts";
import { KnowledgeRelationshipResolver, knowledgeRelationshipResolver } from "./KnowledgeRelationshipResolver.ts";
import type {
  ResearchClaim,
  ResearchSource,
  ComparisonReport,
} from "../research/AdvancedResearchTypes.ts";
import {
  researchMemoryBridge,
  type ResearchMemoryProposalResult,
} from "../research/ResearchMemoryBridge.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";

export class KnowledgeGraphResearchBridge {
  private _nodeStore: KnowledgeNodeStore;
  private _relationshipResolver: KnowledgeRelationshipResolver;

  constructor(
    nodeStore = knowledgeNodeStore,
    relationshipResolver = knowledgeRelationshipResolver
  ) {
    this._nodeStore = nodeStore;
    this._relationshipResolver = relationshipResolver;
  }

  /**
   * Direct ungoverned KG writes for external research claims are forbidden.
   * Use `proposeResearchClaim()` so claims pass ResearchMemoryBridge + GoverningMemoryGate
   * and sync via KnowledgeGraphMemoryBridge after explicit human approval.
   */
  public ingestResearchClaim(
    claim: ResearchClaim,
    _source?: ResearchSource,
    scope?: GraphAccessScope,
  ): { claimNode: KnowledgeNode; sourceNode?: KnowledgeNode; edge?: KnowledgeEdge } {
    securityAuditLogger.logEvent({
      eventType: "TOOL_BLOCKED",
      actor: { identityId: scope?.ownerId || "unknown", role: "standard", ipAddress: "127.0.0.1" },
      target: { toolName: "KnowledgeGraphResearchBridge", resource: claim?.id || "ingestResearchClaim" },
      riskLevel: "HIGH",
      decision: "BLOCK",
      reason: "Blocked direct ungoverned external research write to Knowledge Graph.",
    });
    throw new Error(
      "UNGOVERNED_KG_WRITE_FORBIDDEN: External research claims cannot write directly to the Knowledge Graph. Route via proposeResearchClaim() / GoverningMemoryGate approval.",
    );
  }

  /**
   * Governed redirect: converts a research claim (+ optional source) into a pending
   * `research_knowledge` proposal in `GoverningMemoryGate` (`pending_approval`).
   * Does NOT mutate the Knowledge Graph prior to explicit human approval.
   */
  public async proposeResearchClaim(params: {
    claim: ResearchClaim;
    source?: ResearchSource;
    ownerId: string;
    actorRole?: string;
    projectId?: string;
    sessionId?: string;
    isStepUpAuthenticated?: boolean;
  }): Promise<ResearchMemoryProposalResult> {
    return researchMemoryBridge.proposeFromResearch({
      ownerId: params.ownerId,
      actorRole: params.actorRole,
      projectId: params.projectId,
      sessionId: params.sessionId,
      isStepUpAuthenticated: params.isStepUpAuthenticated,
      claims: [params.claim],
      sources: params.source ? [params.source] : [],
    });
  }

  /**
   * Direct ungoverned comparison-report writes to the Knowledge Graph are forbidden.
   */
  public ingestComparisonReport(
    report: ComparisonReport,
    projectName: string,
    scope?: GraphAccessScope,
  ): { nodesCreated: number; edgesCreated: number } {
    securityAuditLogger.logEvent({
      eventType: "TOOL_BLOCKED",
      actor: { identityId: scope?.ownerId || "unknown", role: "standard", ipAddress: "127.0.0.1" },
      target: { toolName: "KnowledgeGraphResearchBridge", resource: `${projectName}:${report?.reportId || "comparison"}` },
      riskLevel: "HIGH",
      decision: "BLOCK",
      reason: "Blocked direct ungoverned comparison report write to Knowledge Graph.",
    });
    throw new Error(
      "UNGOVERNED_KG_WRITE_FORBIDDEN: Research comparison reports cannot write directly to the Knowledge Graph. Route findings through GoverningMemoryGate approval.",
    );
  }
}

export const knowledgeGraphResearchBridge = new KnowledgeGraphResearchBridge();
