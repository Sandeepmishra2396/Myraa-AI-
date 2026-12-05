/**
 * MYRAA — Phase 24: Personal Knowledge Graph
 * KnowledgeRelationshipResolver
 *
 * Validates, creates, and resolves relationships between knowledge nodes.
 * Enforces:
 *   - Controlled relationship types (rejects arbitrary strings).
 *   - Duplicate relationship prevention.
 *   - Relationship conflict resolution & non-destructive supersession.
 *   - Provenance attachment on every relationship.
 */

import crypto from "crypto";
import type {
  KnowledgeEdge,
  KnowledgeRelationType,
  KnowledgeProvenance,
} from "./KnowledgeGraphTypes.ts";
import {
  ACYCLIC_RELATION_TYPES,
  ALLOWED_RELATION_TYPES,
  getInverseRelationType,
} from "./KnowledgeGraphTypes.ts";
import { KnowledgeEdgeStore, knowledgeEdgeStore } from "./KnowledgeEdgeStore.ts";
import { KnowledgeNodeStore, knowledgeNodeStore } from "./KnowledgeNodeStore.ts";

export interface CreateRelationshipParams {
  sourceNodeId: string;
  relationType: KnowledgeRelationType;
  targetNodeId: string;
  confidence?: number;
  importance?: number;
  weight?: number;
  provenance: KnowledgeProvenance[];
  validFrom?: number;
  validUntil?: number;
  sourceMemoryIds?: string[];
  sourceContextIds?: string[];
  sourceTaskIds?: string[];
  sourceResearchIds?: string[];
  isSingular?: boolean; // If true, supersedes other active edges of this relationType from sourceNodeId
  ownerId?: string;
  projectId?: string;
  deviceId?: string;
  sessionId?: string;
  memoryScope?: "owner" | "project" | "session" | "device";
  sourceMemoryCategory?: string;
  nodeStore?: KnowledgeNodeStore;
}

export class KnowledgeRelationshipResolver {
  private _edgeStore: KnowledgeEdgeStore;
  private _nodeStore?: KnowledgeNodeStore;

  // Relation types that are typically singular per source node (e.g. PREFERS for a specific slot)
  private _singularRelations = new Set<KnowledgeRelationType>(["PREFERS"]);

  constructor(edgeStore = knowledgeEdgeStore, nodeStore?: KnowledgeNodeStore) {
    this._edgeStore = edgeStore;
    this._nodeStore = nodeStore ?? (edgeStore === knowledgeEdgeStore ? knowledgeNodeStore : undefined);
  }

  public attachNodeStore(nodeStore: KnowledgeNodeStore): void {
    this._nodeStore = nodeStore;
  }

  public hasNodeStore(): boolean {
    return Boolean(this._nodeStore);
  }

  /**
   * Validates if a string is a valid controlled relation type.
   */
  public isValidRelationType(type: string): type is KnowledgeRelationType {
    return ALLOWED_RELATION_TYPES.has(type as KnowledgeRelationType);
  }

  private _wouldCreateCycle(
    sourceNodeId: string,
    relationType: KnowledgeRelationType,
    targetNodeId: string,
  ): boolean {
    if (!ACYCLIC_RELATION_TYPES.has(relationType)) {
      return false;
    }
    const inverseRel = getInverseRelationType(relationType);
    const visited = new Set<string>([targetNodeId]);
    const queue: string[] = [targetNodeId];

    while (queue.length > 0) {
      const curr = queue.shift()!;
      if (curr === sourceNodeId) {
        return true;
      }

      const nextIds: string[] = [];
      for (const e of this._edgeStore.getOutgoingEdges(curr, "ACTIVE")) {
        if (e.relationType === relationType) {
          nextIds.push(e.targetNodeId);
        }
      }
      if (inverseRel) {
        for (const e of this._edgeStore.getIncomingEdges(curr, "ACTIVE")) {
          if (e.relationType === inverseRel) {
            nextIds.push(e.sourceNodeId);
          }
        }
      }

      for (const nxt of nextIds) {
        if (nxt === sourceNodeId) {
          return true;
        }
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    return false;
  }

  /**
   * Creates or updates a relationship edge with full provenance, target existence checks,
   * duplicate prevention, and cycle protection.
   */
  public resolveAndCreateRelationship(params: CreateRelationshipParams): KnowledgeEdge {
    if (!this.isValidRelationType(params.relationType)) {
      throw new Error(
        `Rejected arbitrary relationship type '${params.relationType}'. Controlled types only.`
      );
    }

    if (params.sourceNodeId === params.targetNodeId) {
      throw new Error("Self-referential edges are disallowed in knowledge graph.");
    }

    const effectiveNodeStore = params.nodeStore ?? this._nodeStore;
    if (effectiveNodeStore) {
      const srcNode = effectiveNodeStore.getNode(params.sourceNodeId);
      if (!srcNode) {
        throw new Error(
          `MISSING_SOURCE_NODE: Source node '${params.sourceNodeId}' does not exist in KnowledgeNodeStore.`,
        );
      }
      const tgtNode = effectiveNodeStore.getNode(params.targetNodeId);
      if (!tgtNode) {
        throw new Error(
          `MISSING_TARGET_NODE: Target node '${params.targetNodeId}' does not exist in KnowledgeNodeStore.`,
        );
      }
    }

    if (this._wouldCreateCycle(params.sourceNodeId, params.relationType, params.targetNodeId)) {
      throw new Error(
        `CYCLE_DETECTED: Edge '${params.sourceNodeId} --${params.relationType}--> ${params.targetNodeId}' would form a forbidden cycle.`,
      );
    }

    const now = Date.now();

    // ── 1. Duplicate Edge Prevention ─────────────────────────────────────────
    const existingActive = this._edgeStore.findActiveEdge(
      params.sourceNodeId,
      params.relationType,
      params.targetNodeId
    );

    if (existingActive) {
      // Edge already exists: update provenance, confidence, sourceMemoryIds, and timestamp instead of creating duplicate
      const mergedProvenance = [...existingActive.provenance, ...params.provenance];
      const mergedSourceMemoryIds = Array.from(
        new Set([...(existingActive.sourceMemoryIds || []), ...(params.sourceMemoryIds || [])]),
      );
      const mergedContextIds = Array.from(
        new Set([...(existingActive.sourceContextIds || []), ...(params.sourceContextIds || [])]),
      );
      const newConfidence = Math.max(existingActive.confidence, params.confidence ?? 0.85);

      const updated = this._edgeStore.updateEdge(existingActive.id, {
        confidence: newConfidence,
        provenance: mergedProvenance,
        sourceMemoryIds: mergedSourceMemoryIds,
        sourceContextIds: mergedContextIds,
        updatedAt: now,
      });
      return updated || existingActive;
    }

    // ── 2. Singular Conflict & Supersession ──────────────────────────────────
    // If this relation is marked as singular (e.g. PREFERS A superseding PREFERS B for same slot)
    const isSingular = params.isSingular ?? this._singularRelations.has(params.relationType);
    if (isSingular) {
      const activeOutgoing = this._edgeStore.getOutgoingEdges(params.sourceNodeId, "ACTIVE");
      for (const oldEdge of activeOutgoing) {
        if (oldEdge.relationType === params.relationType && oldEdge.targetNodeId !== params.targetNodeId) {
          // Supersede the older conflicting relationship non-destructively
          this._edgeStore.supersedeEdge(oldEdge.id);
        }
      }
    }

    const srcNode = effectiveNodeStore?.getNode(params.sourceNodeId);
    const tgtNode = effectiveNodeStore?.getNode(params.targetNodeId);
    const resolvedCategory =
      params.sourceMemoryCategory ?? srcNode?.sourceMemoryCategory ?? tgtNode?.sourceMemoryCategory;
    const resolvedDevice = params.deviceId ?? srcNode?.deviceId ?? tgtNode?.deviceId;
    const resolvedSession = params.sessionId ?? srcNode?.sessionId ?? tgtNode?.sessionId;
    const resolvedScope = params.memoryScope ?? srcNode?.memoryScope ?? tgtNode?.memoryScope;

    // ── 3. Create Fresh Active Edge ──────────────────────────────────────────
    const newEdge: KnowledgeEdge = {
      id: `kg_edge_${now}_${crypto.randomBytes(4).toString("hex")}`,
      sourceNodeId: params.sourceNodeId,
      targetNodeId: params.targetNodeId,
      relationType: params.relationType,
      confidence: params.confidence ?? 0.85,
      importance: params.importance ?? 3,
      weight: params.weight ?? 1.0,
      createdAt: now,
      updatedAt: now,
      validFrom: params.validFrom ?? now,
      validUntil: params.validUntil,
      status: "ACTIVE",
      provenance: params.provenance,
      sourceMemoryIds: params.sourceMemoryIds || [],
      sourceContextIds: params.sourceContextIds || [],
      ...(params.ownerId ? { ownerId: params.ownerId } : {}),
      ...(params.projectId ? { projectId: params.projectId } : {}),
      ...(resolvedDevice ? { deviceId: resolvedDevice } : {}),
      ...(resolvedSession ? { sessionId: resolvedSession } : {}),
      ...(resolvedScope ? { memoryScope: resolvedScope } : {}),
      ...(resolvedCategory ? { sourceMemoryCategory: resolvedCategory } : {}),
    };

    return this._edgeStore.addEdge(newEdge);
  }

  /**
   * Supersedes an existing edge by its ID when a replacement is created.
   */
  public supersedeRelationship(edgeId: string): KnowledgeEdge | null {
    return this._edgeStore.supersedeEdge(edgeId);
  }
}

export const knowledgeRelationshipResolver = new KnowledgeRelationshipResolver();
