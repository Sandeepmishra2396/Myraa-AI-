/**
 * MYRAA — Phase 24: Personal Knowledge Graph
 * KnowledgeGraphContextSelector
 *
 * Selects only the compact, highly-relevant subgraph for injection into
 * Gemini prompts or UnifiedMyraaContext.
 *
 * Invariant: Never dumps the entire graph into prompts.
 * Strictly respects token/character budgets (default max 1500 chars).
 */

import type {
  GraphAccessScope,
  KnowledgeNode,
  KnowledgeEdge,
} from "./KnowledgeGraphTypes.ts";
import {
  isNodeAccessibleInScope,
  isEdgeAccessibleInScope,
} from "./KnowledgeGraphTypes.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { KnowledgeNodeStore, knowledgeNodeStore } from "./KnowledgeNodeStore.ts";
import { KnowledgeEdgeStore, knowledgeEdgeStore } from "./KnowledgeEdgeStore.ts";
import { KnowledgeEntityResolver, knowledgeEntityResolver } from "./KnowledgeEntityResolver.ts";
import { KnowledgeGraphTraversalEngine, knowledgeGraphTraversalEngine } from "./KnowledgeGraphTraversalEngine.ts";

export interface SubgraphSelectionResult {
  focusedNodes: KnowledgeNode[];
  subgraphEdges: KnowledgeEdge[];
  contextString: string;
  charCount: number;
  entitiesReferenced: string[];
}

export class KnowledgeGraphContextSelector {
  private _nodeStore: KnowledgeNodeStore;
  private _edgeStore: KnowledgeEdgeStore;
  private _entityResolver: KnowledgeEntityResolver;
  private _traversalEngine: KnowledgeGraphTraversalEngine;

  public static readonly DEFAULT_MAX_CHARS = 1500;

  constructor(
    nodeStore = knowledgeNodeStore,
    edgeStore = knowledgeEdgeStore,
    entityResolver = knowledgeEntityResolver,
    traversalEngine = knowledgeGraphTraversalEngine
  ) {
    this._nodeStore = nodeStore;
    this._edgeStore = edgeStore;
    this._entityResolver = entityResolver;
    this._traversalEngine = traversalEngine;
  }

  /**
   * Selects a relevant subgraph based on a user prompt or active entities.
   */
  public selectRelevantSubgraph(params: {
    queryText: string;
    activeProject?: string;
    activeFile?: string;
    maxChars?: number;
    scope?: GraphAccessScope;
  }): SubgraphSelectionResult {
    const maxChars = params.maxChars ?? KnowledgeGraphContextSelector.DEFAULT_MAX_CHARS;
    const query = params.queryText.toLowerCase();
    const effectiveScope: GraphAccessScope | undefined = params.scope;

    // 1. Identify anchor nodes from query & context
    const anchorNodeIds = new Set<string>();

    // Check query for explicit entity references
    const resolution = this._entityResolver.resolveEntity(params.queryText, {
      activeProject: params.activeProject,
      activeFile: params.activeFile,
      scope: effectiveScope,
    });
    if (resolution.matchedNode) {
      anchorNodeIds.add(resolution.matchedNode.id);
    }

    // Search for entities mentioned in query words within caller scope
    const allActiveNodes = this._nodeStore
      .findByStatus("ACTIVE")
      .filter((n) => isNodeAccessibleInScope(n, effectiveScope));
    for (const node of allActiveNodes) {
      const canon = node.canonicalName.toLowerCase();
      if (canon.length > 2 && query.includes(canon)) {
        anchorNodeIds.add(node.id);
      }
      for (const alias of node.aliases || []) {
        const al = alias.toLowerCase();
        if (al.length > 2 && query.includes(al)) {
          anchorNodeIds.add(node.id);
        }
      }
    }

    // If context project exists and nothing found yet, anchor on project within scope
    if (anchorNodeIds.size === 0 && params.activeProject) {
      const projNodes = this._nodeStore
        .findByCanonicalName(params.activeProject)
        .filter((n) => isNodeAccessibleInScope(n, effectiveScope));
      if (projNodes.length > 0) {
        anchorNodeIds.add(projNodes[0].id);
      }
    }

    // If still no anchors found, return empty context
    if (anchorNodeIds.size === 0) {
      return {
        focusedNodes: [],
        subgraphEdges: [],
        contextString: "",
        charCount: 0,
        entitiesReferenced: [],
      };
    }

    // 2. Traverse 1-2 hops around anchor nodes
    const collectedNodes = new Map<string, KnowledgeNode>();
    const collectedEdges = new Map<string, KnowledgeEdge>();

    for (const anchorId of anchorNodeIds) {
      const traversal = this._traversalEngine.traverse({
        startNodeId: anchorId,
        maxDepth: 2, // Tight 2-hop neighborhood
        direction: "BOTH",
        maxNodes: 15,
        status: "ACTIVE",
        scope: effectiveScope,
      });

      for (const node of traversal.visitedNodes) {
        collectedNodes.set(node.id, node);
      }
      for (const edge of traversal.traversedEdges) {
        collectedEdges.set(edge.id, edge);
      }
    }

    // 3. Rank accessible edges by query relevance, epistemology/confidence, recency, and importance
    const header = "[Personal Knowledge Graph Context]\n";
    const statements: string[] = [];
    let currentLength = header.length;

    const resolveNode = (id: string): KnowledgeNode | undefined =>
      collectedNodes.get(id) ?? this._nodeStore.getNode(id);

    const accessibleEdges = Array.from(collectedEdges.values()).filter((edge) =>
      isEdgeAccessibleInScope(edge, effectiveScope, resolveNode),
    );

    const queryTokens = query
      .split(/[\s,.;:!?()[\]{}"'`]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);
    const activeProjLower = params.activeProject?.toLowerCase().trim();
    const activeFileLower = params.activeFile?.toLowerCase().trim();
    const nowMs = Date.now();

    const scoredEdges = accessibleEdges
      .map((edge) => {
        const src = resolveNode(edge.sourceNodeId);
        const tgt = resolveNode(edge.targetNodeId);
        const hay = `${src?.canonicalName || ""} ${edge.relationType} ${tgt?.canonicalName || ""}`.toLowerCase();
        let queryHits = 0;
        for (const tok of queryTokens) {
          if (hay.includes(tok)) queryHits++;
        }
        const queryRelevance =
          queryTokens.length > 0 ? queryHits / queryTokens.length : 0;
        const projectMatch =
          activeProjLower &&
          (hay.includes(activeProjLower) ||
            edge.projectId?.toLowerCase().trim() === activeProjLower)
            ? 0.25
            : 0;
        const fileMatch =
          activeFileLower && hay.includes(activeFileLower) ? 0.2 : 0;

        const latestProv =
          Array.isArray(edge.provenance) && edge.provenance.length > 0
            ? edge.provenance[edge.provenance.length - 1]
            : undefined;
        const sourceType = latestProv?.sourceType || "SYSTEM_DEFAULT";
        const isInferred =
          sourceType === "INFERENCE" ||
          sourceType === "DERIVED_RELATIONSHIP" ||
          sourceType === "SYSTEM_DEFAULT" ||
          edge.confidence < 0.7;

        const conf = Math.max(0, Math.min(1, edge.confidence || 0));
        const ageDays = Math.max(0, (nowMs - (edge.updatedAt || edge.createdAt || nowMs)) / (1000 * 60 * 60 * 24));
        const recency = Math.exp(-ageDays / 90);
        const imp = Math.max(0, Math.min(1, (edge.importance || 3) / 5));

        const compositeScore =
          queryRelevance * 0.45 +
          projectMatch +
          fileMatch +
          conf * 0.25 +
          (isInferred ? 0 : 0.12) +
          recency * 0.1 +
          imp * 0.08;

        return { edge, src, tgt, sourceType, isInferred, compositeScore };
      })
      .sort((a, b) => b.compositeScore - a.compositeScore);

    const includedEdges: KnowledgeEdge[] = [];
    for (const item of scoredEdges) {
      const { edge, src, tgt, sourceType, isInferred } = item;
      if (!src || !tgt) continue;

      const epistemologyLabel = isInferred ? "INFERRED" : "VERIFIED";
      const confPct = Math.round(Math.max(0, Math.min(1, edge.confidence)) * 100);
      const provTag = `${epistemologyLabel} | conf=${confPct}% | src=${sourceType}`;

      const rawStatement = `- ${src.canonicalName} ${edge.relationType} ${tgt.canonicalName} [${provTag}]`;
      const sanitizedStatement = outputDataFirewall
        .sanitizeResult(rawStatement, { toolName: "KGContextSelector" })
        .sanitized.replace(/<<<\/?[A-Z0-9_]+>>>/g, "[DELIMITER_REDACTED]");

      if (currentLength + sanitizedStatement.length + 1 > maxChars) {
        continue;
      }
      statements.push(sanitizedStatement);
      includedEdges.push(edge);
      currentLength += sanitizedStatement.length + 1;
    }

    const rawContextString =
      statements.length > 0 ? `${header}${statements.join("\n")}` : "";
    const contextString = rawContextString
      ? outputDataFirewall.sanitizeResult(rawContextString, {
          toolName: "KGContextSelector",
        }).sanitized
      : "";

    const entitiesReferenced = Array.from(collectedNodes.values())
      .filter((n) => isNodeAccessibleInScope(n, effectiveScope))
      .map((n) => n.canonicalName);

    return {
      focusedNodes: Array.from(collectedNodes.values()).filter((n) =>
        isNodeAccessibleInScope(n, effectiveScope),
      ),
      subgraphEdges: includedEdges.length > 0 ? includedEdges : accessibleEdges,
      contextString,
      charCount: contextString.length,
      entitiesReferenced,
    };
  }
}

export const knowledgeGraphContextSelector = new KnowledgeGraphContextSelector();
