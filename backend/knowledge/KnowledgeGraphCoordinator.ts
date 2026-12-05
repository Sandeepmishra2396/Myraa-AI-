/**
 * MYRAA — Phase 24: Personal Knowledge Graph
 * KnowledgeGraphCoordinator
 *
 * Master coordinator unifying all Personal Knowledge Graph engines, stores,
 * resolvers, and bridges. Enforces security gates, Emergency Stop,
 * Security Lockdown, audit logging, and secret redaction.
 */

import type {
  GraphAccessScope,
  KnowledgeNode,
  KnowledgeEdge,
  GraphQueryOptions,
  GraphQueryResult,
  TraversalOptions,
  TraversalResult,
  KnowledgeGraphSnapshot,
  GraphStats,
  KnowledgeNodeType,
  KnowledgeRelationType,
  KnowledgeProvenance,
} from "./KnowledgeGraphTypes.ts";
import {
  DEFAULT_GRAPH_OWNER,
  isEdgeAccessibleInScope,
  isNodeAccessibleInScope,
  normalizeGraphScopeToken,
} from "./KnowledgeGraphTypes.ts";
import { KnowledgeGraphStore, knowledgeGraphStore } from "./KnowledgeGraphStore.ts";
import { KnowledgeNodeStore } from "./KnowledgeNodeStore.ts";
import { KnowledgeEdgeStore } from "./KnowledgeEdgeStore.ts";
import { KnowledgeEntityResolver, knowledgeEntityResolver } from "./KnowledgeEntityResolver.ts";
import { KnowledgeRelationshipResolver, knowledgeRelationshipResolver } from "./KnowledgeRelationshipResolver.ts";
import { KnowledgeGraphExtractor, knowledgeGraphExtractor, ExtractionResult } from "./KnowledgeGraphExtractor.ts";
import { KnowledgeGraphQueryEngine, knowledgeGraphQueryEngine } from "./KnowledgeGraphQueryEngine.ts";
import { KnowledgeGraphTraversalEngine, knowledgeGraphTraversalEngine } from "./KnowledgeGraphTraversalEngine.ts";
import { KnowledgeGraphProvenanceTracker, knowledgeGraphProvenance, ProvenanceExplanation } from "./KnowledgeGraphProvenance.ts";
import type { EnhancedMemory } from "../memory/MemoryTypes.ts";
import { KnowledgeGraphMemoryBridge, knowledgeGraphMemoryBridge, type CanonicalGraphSyncOptions, type CanonicalGraphSyncResult } from "./KnowledgeGraphMemoryBridge.ts";
import { KnowledgeGraphContextBridge, knowledgeGraphContextBridge } from "./KnowledgeGraphContextBridge.ts";
import { KnowledgeGraphResearchBridge, knowledgeGraphResearchBridge } from "./KnowledgeGraphResearchBridge.ts";
import { KnowledgeGraphCodingBridge, knowledgeGraphCodingBridge } from "./KnowledgeGraphCodingBridge.ts";
import { KnowledgeGraphAgentBridge, knowledgeGraphAgentBridge } from "./KnowledgeGraphAgentBridge.ts";
import { KnowledgeGraphConflictResolver, knowledgeGraphConflictResolver } from "./KnowledgeGraphConflictResolver.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { multiAgentContextManager } from "../multiagent/MultiAgentContextManager.ts";

export class KnowledgeGraphCoordinator {
  public readonly store: KnowledgeGraphStore;
  public readonly nodes: KnowledgeNodeStore;
  public readonly edges: KnowledgeEdgeStore;
  public readonly entityResolver: KnowledgeEntityResolver;
  public readonly relationshipResolver: KnowledgeRelationshipResolver;
  public readonly extractor: KnowledgeGraphExtractor;
  public readonly queryEngine: KnowledgeGraphQueryEngine;
  public readonly traversalEngine: KnowledgeGraphTraversalEngine;
  public readonly provenanceTracker: KnowledgeGraphProvenanceTracker;
  public readonly memoryBridge: KnowledgeGraphMemoryBridge;
  public readonly contextBridge: KnowledgeGraphContextBridge;
  public readonly researchBridge: KnowledgeGraphResearchBridge;
  public readonly codingBridge: KnowledgeGraphCodingBridge;
  public readonly agentBridge: KnowledgeGraphAgentBridge;
  public readonly conflictResolver: KnowledgeGraphConflictResolver;

  constructor(
    store = knowledgeGraphStore,
    entityResolver = knowledgeEntityResolver,
    relationshipResolver = knowledgeRelationshipResolver,
    extractor = knowledgeGraphExtractor,
    queryEngine = knowledgeGraphQueryEngine,
    traversalEngine = knowledgeGraphTraversalEngine,
    provenanceTracker = knowledgeGraphProvenance,
    memoryBridge = knowledgeGraphMemoryBridge,
    contextBridge = knowledgeGraphContextBridge,
    researchBridge = knowledgeGraphResearchBridge,
    codingBridge = knowledgeGraphCodingBridge,
    agentBridge = knowledgeGraphAgentBridge,
    conflictResolver = knowledgeGraphConflictResolver
  ) {
    this.store = store;
    this.nodes = store.nodes;
    this.edges = store.edges;
    this.entityResolver = entityResolver;
    this.relationshipResolver = relationshipResolver;
    if (!this.relationshipResolver.hasNodeStore()) {
      this.relationshipResolver.attachNodeStore(store.nodes);
    }
    this.extractor = extractor;
    this.queryEngine = queryEngine;
    this.traversalEngine = traversalEngine;
    this.provenanceTracker = provenanceTracker;
    this.memoryBridge = memoryBridge;
    this.contextBridge = contextBridge;
    this.researchBridge = researchBridge;
    this.codingBridge = codingBridge;
    this.agentBridge = agentBridge;
    this.conflictResolver = conflictResolver;
  }

  /**
   * Initializes the knowledge graph coordinator, loading persistence from disk.
   * Safe against corrupt or unreadable storage files (logs warning and degrades cleanly).
   */
  public async initialize(): Promise<{ nodeCount: number; edgeCount: number }> {
    try {
      const res = await this.store.load();
      securityAuditLogger.logEvent({
        eventType: "TOOL_ALLOW",
        actor: { identityId: "knowledge_coordinator", role: "standard", ipAddress: "127.0.0.1" },
        target: { toolName: "KnowledgeGraphCoordinator", resource: "initialize" },
        riskLevel: "LOW",
        decision: "ALLOW",
        reason: `Knowledge graph loaded with ${res.nodeCount} nodes and ${res.edgeCount} edges.`,
      });
      return res;
    } catch (err: any) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: { identityId: "knowledge_coordinator", role: "standard", ipAddress: "127.0.0.1" },
        target: { toolName: "KnowledgeGraphCoordinator", resource: "initialize" },
        riskLevel: "MEDIUM",
        decision: "BLOCK",
        reason: `Knowledge graph initialization recovered from failure: ${err?.message || err}`,
      });
      return { nodeCount: this.nodes.count, edgeCount: this.edges.count };
    }
  }

  public isInitialized(): boolean {
    return Boolean((this.store as any)._isLoaded);
  }

  /**
   * Processes a user utterance, extracting qualified entities and relationships.
   * Supports optional owner/project isolation scope.
   */
  public async processUtterance(
    utterance: string,
    scope?: GraphAccessScope,
  ): Promise<ExtractionResult> {
    this.store.assertMutationPermitted("PROCESS_UTTERANCE");

    // Redact any secrets in utterance before processing
    const cleanUtterance = multiAgentContextManager.redactSecrets(utterance);
    const result = this.extractor.extractFromUtterance(cleanUtterance, Date.now(), scope);

    if (result.nodesCreated.length > 0 || result.edgesCreated.length > 0) {
      await this.store.persist();
      securityAuditLogger.logEvent({
        eventType: "TOOL_ALLOW",
        actor: {
          identityId: scope?.ownerId || "user",
          role: "standard",
          ipAddress: "127.0.0.1",
        },
        target: { toolName: "KnowledgeGraphExtractor" },
        riskLevel: "LOW",
        decision: "ALLOW",
        reason: `Created ${result.nodesCreated.length} nodes and ${result.edgesCreated.length} edges from utterance.`,
      });
    }

    return result;
  }

  /**
   * Queries the Knowledge Graph.
   */
  public query(options: GraphQueryOptions): GraphQueryResult {
    return this.queryEngine.query(options);
  }

  /**
   * Traverses from a start node up to a bounded depth.
   */
  public traverse(options: TraversalOptions): TraversalResult {
    return this.traversalEngine.traverse(options);
  }

  /**
   * Creates a new KnowledgeNode with security assertions, isolation scope, and persistence.
   */
  public async createNode(params: {
    type: KnowledgeNodeType;
    canonicalName: string;
    aliases?: string[];
    attributes?: Record<string, unknown>;
    confidence?: number;
    importance?: number;
    provenance: KnowledgeProvenance[];
    ownerId?: string;
    projectId?: string;
  }): Promise<KnowledgeNode> {
    this.store.assertMutationPermitted("CREATE_NODE");

    const now = Date.now();
    const cleanName = this.entityResolver.canonicalize(params.canonicalName);
    const ownerId = (params.ownerId || DEFAULT_GRAPH_OWNER).trim();
    const projectId =
      params.projectId?.trim() || (params.type === "PROJECT" ? cleanName : undefined);

    const lookupScope: GraphAccessScope = {
      ownerId,
      ...(projectId ? { projectId } : {}),
      includeUnscopedDefault: false,
    };

    // Check if node with same canonical name, type, and isolation scope exists
    const existing = this.nodes
      .findByCanonicalName(cleanName)
      .filter(
        (n) =>
          n.type === params.type &&
          n.status === "ACTIVE" &&
          isNodeAccessibleInScope(n, lookupScope) &&
          (n.ownerId || DEFAULT_GRAPH_OWNER) === ownerId,
      );
    if (existing.length > 0) {
      // Return existing or update aliases
      const node = existing[0];
      if (params.aliases) {
        for (const a of params.aliases) {
          this.nodes.addAlias(node.id, a);
        }
      }
      return this.nodes.getNode(node.id)!;
    }

    const node: KnowledgeNode = {
      id: `kg_node_${params.type.toLowerCase()}_${now}_${Math.random().toString(36).slice(2, 7)}`,
      type: params.type,
      canonicalName: cleanName,
      aliases: params.aliases || [],
      attributes: params.attributes || {},
      confidence: params.confidence ?? 0.85,
      importance: params.importance ?? 3,
      createdAt: now,
      updatedAt: now,
      firstObservedAt: now,
      lastObservedAt: now,
      status: "ACTIVE",
      provenance: params.provenance,
      sourceMemoryIds: [],
      sourceContextIds: [],
      sourceTaskIds: [],
      sourceResearchIds: [],
      ownerId,
      ...(projectId ? { projectId } : {}),
    };

    const saved = this.nodes.addNode(node);
    await this.store.persist();
    return saved;
  }

  /**
   * Creates a new KnowledgeEdge with conflict resolution, security/isolation assertions, and persistence.
   * Rejects edges crossing incompatible user owners or explicit distinct projects.
   */
  public async createEdge(params: {
    sourceNodeId: string;
    relationType: KnowledgeRelationType;
    targetNodeId: string;
    confidence?: number;
    importance?: number;
    weight?: number;
    provenance: KnowledgeProvenance[];
    ownerId?: string;
    projectId?: string;
    callerScope?: GraphAccessScope;
  }): Promise<KnowledgeEdge> {
    this.store.assertMutationPermitted("CREATE_EDGE");

    const sourceNode = this.nodes.getNode(params.sourceNodeId);
    const targetNode = this.nodes.getNode(params.targetNodeId);

    if (params.callerScope) {
      if (!sourceNode || !isNodeAccessibleInScope(sourceNode, params.callerScope)) {
        throw new Error(
          `FORBIDDEN_GRAPH_SCOPE: Source node '${params.sourceNodeId}' does not exist or is outside caller scope.`,
        );
      }
      if (!targetNode || !isNodeAccessibleInScope(targetNode, params.callerScope)) {
        throw new Error(
          `FORBIDDEN_GRAPH_SCOPE: Target node '${params.targetNodeId}' does not exist or is outside caller scope.`,
        );
      }
    }

    if (sourceNode && targetNode) {
      const srcOwner = (sourceNode.ownerId || DEFAULT_GRAPH_OWNER).trim();
      const tgtOwner = (targetNode.ownerId || DEFAULT_GRAPH_OWNER).trim();
      if (srcOwner !== tgtOwner) {
        throw new Error(
          `FORBIDDEN_CROSS_OWNER_LINK: Cannot link nodes belonging to different owners ('${srcOwner}' vs '${tgtOwner}').`,
        );
      }
      const srcProj = normalizeGraphScopeToken(sourceNode.projectId);
      const tgtProj = normalizeGraphScopeToken(targetNode.projectId);
      if (srcProj && tgtProj && srcProj !== tgtProj) {
        throw new Error(
          `FORBIDDEN_CROSS_PROJECT_LINK: Cannot link nodes across isolated projects ('${sourceNode.projectId}' vs '${targetNode.projectId}').`,
        );
      }
    }

    const effectiveOwner =
      (params.ownerId || params.callerScope?.ownerId || sourceNode?.ownerId || targetNode?.ownerId || DEFAULT_GRAPH_OWNER).trim();
    const effectiveProject =
      params.projectId?.trim() ||
      params.callerScope?.projectId?.trim() ||
      sourceNode?.projectId ||
      targetNode?.projectId;

    // Resolve any singular conflict
    this.conflictResolver.resolveConflict(params.sourceNodeId, params.relationType, params.targetNodeId);

    const edge = this.relationshipResolver.resolveAndCreateRelationship({
      sourceNodeId: params.sourceNodeId,
      relationType: params.relationType,
      targetNodeId: params.targetNodeId,
      confidence: params.confidence,
      importance: params.importance,
      weight: params.weight,
      provenance: params.provenance,
      ownerId: effectiveOwner,
      ...(effectiveProject ? { projectId: effectiveProject } : {}),
      ...(params.callerScope?.deviceId ? { deviceId: params.callerScope.deviceId } : {}),
      ...(params.callerScope?.sessionId ? { sessionId: params.callerScope.sessionId } : {}),
      nodeStore: this.nodes,
    });

    await this.store.persist();
    return edge;
  }

  /**
   * Explains provenance for a node or relationship ("Why do you know this?").
   * Respects caller isolation scope when provided.
   */
  public explainKnowledge(id: string, scope?: GraphAccessScope): ProvenanceExplanation {
    const node = this.nodes.getNode(id);
    if (node && (!scope || isNodeAccessibleInScope(node, scope))) {
      return this.provenanceTracker.explainNode(node);
    }

    const edge = this.edges.getEdge(id);
    if (
      edge &&
      (!scope ||
        isEdgeAccessibleInScope(edge, scope, (nid) => this.nodes.getNode(nid)))
    ) {
      const src = this.nodes.getNode(edge.sourceNodeId)?.canonicalName || edge.sourceNodeId;
      const tgt = this.nodes.getNode(edge.targetNodeId)?.canonicalName || edge.targetNodeId;
      return this.provenanceTracker.explainEdge(edge, src, tgt);
    }

    return {
      entityOrRelationship: id,
      sourceType: "NOT_FOUND",
      sourceDescription: "Entity or relationship not found in knowledge graph",
      timestamp: Date.now(),
      formattedDate: new Date().toLocaleString(),
      confidence: 0,
      confidenceTier: "LOW",
      explanation: `I have no record of entity or relationship '${id}' in my knowledge graph.`,
    };
  }

  /**
   * Synchronizes committed canonical EnhancedMemory records into the Knowledge Graph
   * idempotently and persists to disk.
   */
  public async syncFromCanonicalMemories(
    memories: EnhancedMemory[],
    options?: CanonicalGraphSyncOptions,
  ): Promise<CanonicalGraphSyncResult> {
    this.store.assertMutationPermitted("SYNC_CANONICAL_MEMORIES");
    await this.store.load();
    const res = this.memoryBridge.syncFromCanonicalMemories(memories, options);
    await this.store.persist();
    return res;
  }

  /**
   * Synchronizes memories from Phase 18 CognitiveMemoryStore.
   */
  public async refreshFromMemory(
    scope?: GraphAccessScope,
  ): Promise<{ syncedCount: number; supersededCount: number }> {
    this.store.assertMutationPermitted("REFRESH_MEMORY");
    await this.store.load();
    const res = await this.memoryBridge.syncFromCognitiveMemories(scope);
    await this.store.persist();
    return res;
  }

  /**
   * Creates a snapshot of the current knowledge graph.
   */
  public createSnapshot(reason?: string): KnowledgeGraphSnapshot {
    return this.store.createSnapshot(reason);
  }

  /**
   * Restores the knowledge graph to a previous snapshot state.
   */
  public async restoreSnapshot(snapshot: KnowledgeGraphSnapshot): Promise<boolean> {
    return this.store.restoreSnapshot(snapshot);
  }

  /**
   * Returns comprehensive statistics (optionally scoped by owner/project).
   */
  public getStats(scope?: GraphAccessScope): GraphStats {
    return this.store.getStats(scope);
  }

  /**
   * Resets the knowledge graph (globally when unscoped/admin, or scoped to caller owner/project).
   */
  public async reset(scope?: GraphAccessScope): Promise<void> {
    await this.store.reset(scope);
  }
}

export const knowledgeGraphCoordinator = new KnowledgeGraphCoordinator();
