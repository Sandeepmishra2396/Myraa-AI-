/**
 * MYRAA — Phase 24: Personal Knowledge Graph
 * KnowledgeGraphTypes
 *
 * Core type system for MYRAA's structured, relationship-aware Personal Knowledge Graph.
 * Sits as a relationship layer above Phase 18 Memory and Phase 19 Context.
 *
 * Invariant: Never stores raw secrets, tokens, or credentials in node attributes or edges.
 */

// ---------------------------------------------------------------------------
// 1. Node Types
// ---------------------------------------------------------------------------

export type KnowledgeNodeType =
  | "USER"
  | "PERSON"
  | "PROJECT"
  | "SUBPROJECT"
  | "PHASE"
  | "FEATURE"
  | "TASK"
  | "GOAL"
  | "SKILL"
  | "TECHNOLOGY"
  | "LANGUAGE"
  | "FRAMEWORK"
  | "TOOL"
  | "PREFERENCE"
  | "WORKFLOW"
  | "COMMAND_PATTERN"
  | "TOPIC"
  | "KNOWLEDGE"
  | "DOCUMENT"
  | "SOURCE"
  | "RESEARCH_CLAIM"
  | "ISSUE"
  | "ERROR"
  | "CODE_FILE"
  | "CODE_SYMBOL"
  | "AGENT"
  | "DECISION"
  | "EVENT"
  | "APPLICATION"
  | "DEVICE";

// ---------------------------------------------------------------------------
// 2. Controlled Relationship Types
// ---------------------------------------------------------------------------

export type KnowledgeRelationType =
  | "OWNS"
  | "WORKS_ON"
  | "CREATED"
  | "BUILT"
  | "CONTAINS"
  | "PART_OF"
  | "HAS_PHASE"
  | "HAS_FEATURE"
  | "HAS_TASK"
  | "HAS_GOAL"
  | "HAS_ISSUE"
  | "HAS_SKILL"
  | "HAS_PREFERENCE"
  | "PREFERS"
  | "USES"
  | "USES_TECHNOLOGY"
  | "USES_FRAMEWORK"
  | "USES_TOOL"
  | "DEPENDS_ON"
  | "RELATED_TO"
  | "LEARNING"
  | "LEARNED"
  | "INTERESTED_IN"
  | "WORKFLOW_FOR"
  | "COMMAND_FOR"
  | "CAUSED_BY"
  | "FIXED_BY"
  | "INVESTIGATED_BY"
  | "VERIFIED_BY"
  | "DOCUMENTED_BY"
  | "SUPPORTED_BY"
  | "SUPPORTS"
  | "CONTRADICTS"
  | "SUPERSEDES"
  | "SUPERSEDED_BY"
  | "SIMILAR_TO"
  | "DERIVED_FROM"
  | "MENTIONED_IN"
  | "OBSERVED_IN"
  | "BLOCKED_BY"
  | "BLOCKS"
  | "COMPLETED_BY"
  | "RELATED_TO_PHASE"
  | "APPLIES_TO"
  | "COMPARES_WITH"
  | "AFFECTS"
  | "INVOLVES"
  | "FREQUENTLY_WORKS_ON"
  | "CAUSES"
  | "DECIDED";

export const ALLOWED_RELATION_TYPES = new Set<KnowledgeRelationType>([
  "OWNS",
  "WORKS_ON",
  "CREATED",
  "BUILT",
  "CONTAINS",
  "PART_OF",
  "HAS_PHASE",
  "HAS_FEATURE",
  "HAS_TASK",
  "HAS_GOAL",
  "HAS_ISSUE",
  "HAS_SKILL",
  "HAS_PREFERENCE",
  "PREFERS",
  "USES",
  "USES_TECHNOLOGY",
  "USES_FRAMEWORK",
  "USES_TOOL",
  "DEPENDS_ON",
  "RELATED_TO",
  "LEARNING",
  "LEARNED",
  "INTERESTED_IN",
  "WORKFLOW_FOR",
  "COMMAND_FOR",
  "CAUSED_BY",
  "CAUSES",
  "FIXED_BY",
  "INVESTIGATED_BY",
  "VERIFIED_BY",
  "DOCUMENTED_BY",
  "SUPPORTED_BY",
  "SUPPORTS",
  "CONTRADICTS",
  "SUPERSEDES",
  "SUPERSEDED_BY",
  "SIMILAR_TO",
  "DERIVED_FROM",
  "MENTIONED_IN",
  "OBSERVED_IN",
  "BLOCKED_BY",
  "BLOCKS",
  "COMPLETED_BY",
  "RELATED_TO_PHASE",
  "APPLIES_TO",
  "COMPARES_WITH",
  "AFFECTS",
  "INVOLVES",
  "FREQUENTLY_WORKS_ON",
  "DECIDED",
]);

/** Acyclic structural, dependency, causal, and lineage relations that must not form directed cycles. */
export const ACYCLIC_RELATION_TYPES = new Set<KnowledgeRelationType>([
  "DEPENDS_ON",
  "PART_OF",
  "CONTAINS",
  "SUPERSEDES",
  "SUPERSEDED_BY",
  "DERIVED_FROM",
  "BLOCKED_BY",
  "BLOCKS",
  "CAUSED_BY",
  "CAUSES",
]);

/** Bidirectional inverse vocabulary lookup used to answer inverse queries without duplicating edges. */
export const INVERSE_RELATION_MAP: Readonly<Partial<Record<KnowledgeRelationType, KnowledgeRelationType>>> = {
  SUPERSEDES: "SUPERSEDED_BY",
  SUPERSEDED_BY: "SUPERSEDES",
  BLOCKED_BY: "BLOCKS",
  BLOCKS: "BLOCKED_BY",
  SUPPORTED_BY: "SUPPORTS",
  SUPPORTS: "SUPPORTED_BY",
  CAUSED_BY: "CAUSES",
  CAUSES: "CAUSED_BY",
  CONTAINS: "PART_OF",
  PART_OF: "CONTAINS",
};

export function getInverseRelationType(rel: KnowledgeRelationType): KnowledgeRelationType | undefined {
  return INVERSE_RELATION_MAP[rel];
}

export const SENSITIVE_GRAPH_CATEGORIES = new Set<string>([
  "identity",
  "credentials",
  "behavior",
]);

// ---------------------------------------------------------------------------
// 3. Status & Lifecycle
// ---------------------------------------------------------------------------

export type KnowledgeStatus = "ACTIVE" | "SUPERSEDED" | "ARCHIVED";

export type TemporalState = "CURRENT" | "HISTORICAL" | "PLANNED" | "EXPIRED" | "SUPERSEDED";

// ---------------------------------------------------------------------------
// 4. Provenance & Evidence Types
// ---------------------------------------------------------------------------

export type KnowledgeProvenanceSourceType =
  | "EXPLICIT_USER"
  | "EXPLICIT_CORRECTION"
  | "OBSERVED_PROJECT_DATA"
  | "OBSERVED_CONTEXT"
  | "RESEARCH_EVIDENCE"
  | "CODING_INVESTIGATION"
  | "VERIFIER_CONFIRMATION"
  | "INFERENCE"
  | "DERIVED_RELATIONSHIP"
  | "SYSTEM_DEFAULT";

export interface KnowledgeProvenance {
  source: string;
  sourceType: KnowledgeProvenanceSourceType;
  timestamp: number;
  confidence: number;
  supportingEvidence?: string;
  sourceId?: string;
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 5. Knowledge Node
// ---------------------------------------------------------------------------

export const DEFAULT_GRAPH_OWNER = "default";

export interface GraphAccessScope {
  ownerId?: string;
  projectId?: string;
  deviceId?: string;
  sessionId?: string;
  isAdmin?: boolean;
  isExternal?: boolean;
  isStepUpAuthenticated?: boolean;
  includeUnscopedDefault?: boolean;
}

export function normalizeGraphScopeToken(value?: string): string | undefined {
  if (!value || typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isSensitiveGraphItem(item: {
  sourceMemoryCategory?: string;
  attributes?: Record<string, unknown>;
  type?: KnowledgeNodeType;
}): boolean {
  const cat = String(item.sourceMemoryCategory || item.attributes?.category || "").toLowerCase().trim();
  if (cat && SENSITIVE_GRAPH_CATEGORIES.has(cat)) return true;
  if (item.attributes?.sensitive === true) return true;
  return false;
}

export function isNodeAccessibleInScope(
  node: KnowledgeNode | undefined,
  scope?: GraphAccessScope,
): boolean {
  if (!node) return false;
  if (!scope) return true;

  if (scope.isExternal && !scope.ownerId && !scope.isAdmin) {
    return false;
  }

  const nodeOwner = (node.ownerId || DEFAULT_GRAPH_OWNER).trim();
  if (scope.ownerId && !scope.isAdmin) {
    const callerOwner = scope.ownerId.trim();
    const sameOwner = nodeOwner === callerOwner;
    // Named callers (callerOwner !== DEFAULT_GRAPH_OWNER) MUST NOT inherit "default" nodes
    const allowDefault = callerOwner === DEFAULT_GRAPH_OWNER || Boolean(scope.includeUnscopedDefault && callerOwner === DEFAULT_GRAPH_OWNER);
    const isUnscopedDefault = nodeOwner === DEFAULT_GRAPH_OWNER;
    if (!sameOwner && !(allowDefault && isUnscopedDefault)) {
      return false;
    }
  }

  const targetProject = normalizeGraphScopeToken(scope.projectId);
  if (targetProject) {
    const nodeProject = normalizeGraphScopeToken(node.projectId);
    const matchesProjectAttr =
      node.type === "PROJECT" && normalizeGraphScopeToken(node.canonicalName) === targetProject;
    if (nodeProject !== targetProject && !matchesProjectAttr) {
      return false;
    }
  }

  // Device isolation
  const nodeDevice = normalizeGraphScopeToken(node.deviceId);
  const scopeDevice = normalizeGraphScopeToken(scope.deviceId);
  if (node.memoryScope === "device") {
    if (!nodeDevice || !scopeDevice || nodeDevice !== scopeDevice) {
      return false;
    }
  } else if (nodeDevice && scopeDevice && nodeDevice !== scopeDevice) {
    return false;
  }

  // Session isolation
  const nodeSession = normalizeGraphScopeToken(node.sessionId);
  const scopeSession = normalizeGraphScopeToken(scope.sessionId);
  if (node.memoryScope === "session") {
    if (!nodeSession || !scopeSession || nodeSession !== scopeSession) {
      return false;
    }
  } else if (nodeSession && scopeSession && nodeSession !== scopeSession) {
    return false;
  }

  // Step-up authentication check for sensitive graph entries
  if (isSensitiveGraphItem(node)) {
    const blockSensitive =
      scope.isStepUpAuthenticated === false ||
      (Boolean(scope.isExternal) && !scope.isStepUpAuthenticated) ||
      Boolean(scope.ownerId && !scope.isAdmin && scope.isStepUpAuthenticated !== true);
    if (blockSensitive) {
      return false;
    }
  }

  return true;
}

export function isEdgeAccessibleInScope(
  edge: KnowledgeEdge | undefined,
  scope?: GraphAccessScope,
  resolveNode?: (id: string) => KnowledgeNode | undefined,
): boolean {
  if (!edge) return false;
  if (!scope) return true;

  if (scope.isExternal && !scope.ownerId && !scope.isAdmin) {
    return false;
  }

  const edgeOwner = (edge.ownerId || DEFAULT_GRAPH_OWNER).trim();
  if (scope.ownerId && !scope.isAdmin) {
    const callerOwner = scope.ownerId.trim();
    const sameOwner = edgeOwner === callerOwner;
    const allowDefault = callerOwner === DEFAULT_GRAPH_OWNER || Boolean(scope.includeUnscopedDefault && callerOwner === DEFAULT_GRAPH_OWNER);
    const isUnscopedDefault = edgeOwner === DEFAULT_GRAPH_OWNER;
    if (!sameOwner && !(allowDefault && isUnscopedDefault)) {
      return false;
    }
  }

  const targetProject = normalizeGraphScopeToken(scope.projectId);
  if (targetProject) {
    const edgeProject = normalizeGraphScopeToken(edge.projectId);
    if (edgeProject && edgeProject !== targetProject) {
      return false;
    }
  }

  const edgeDevice = normalizeGraphScopeToken(edge.deviceId);
  const scopeDevice = normalizeGraphScopeToken(scope.deviceId);
  if (edge.memoryScope === "device") {
    if (!edgeDevice || !scopeDevice || edgeDevice !== scopeDevice) {
      return false;
    }
  } else if (edgeDevice && scopeDevice && edgeDevice !== scopeDevice) {
    return false;
  }

  const edgeSession = normalizeGraphScopeToken(edge.sessionId);
  const scopeSession = normalizeGraphScopeToken(scope.sessionId);
  if (edge.memoryScope === "session") {
    if (!edgeSession || !scopeSession || edgeSession !== scopeSession) {
      return false;
    }
  } else if (edgeSession && scopeSession && edgeSession !== scopeSession) {
    return false;
  }

  if (isSensitiveGraphItem(edge)) {
    const blockSensitive =
      scope.isStepUpAuthenticated === false ||
      (Boolean(scope.isExternal) && !scope.isStepUpAuthenticated) ||
      Boolean(scope.ownerId && !scope.isAdmin && scope.isStepUpAuthenticated !== true);
    if (blockSensitive) {
      return false;
    }
  }

  if (resolveNode) {
    const src = resolveNode(edge.sourceNodeId);
    const tgt = resolveNode(edge.targetNodeId);
    if (!src || !tgt) return false;
    if (!isNodeAccessibleInScope(src, scope) || !isNodeAccessibleInScope(tgt, scope)) {
      return false;
    }
  } else if (targetProject && normalizeGraphScopeToken(edge.projectId) !== targetProject) {
    return false;
  }

  return true;
}

export interface KnowledgeNode {
  id: string;
  type: KnowledgeNodeType;
  canonicalName: string;
  aliases: string[];
  attributes: Record<string, unknown>;
  confidence: number;
  importance: number;
  createdAt: number;
  updatedAt: number;
  firstObservedAt: number;
  lastObservedAt: number;
  validFrom?: number;
  validUntil?: number;
  status: KnowledgeStatus;
  provenance: KnowledgeProvenance[];
  sourceMemoryIds: string[];
  sourceContextIds: string[];
  sourceTaskIds: string[];
  sourceResearchIds: string[];
  /** Authenticated owner identity for user-level graph isolation. */
  ownerId?: string;
  /** Explicit project identifier for project-level graph isolation. */
  projectId?: string;
  /** Optional device scope for device-isolated knowledge. */
  deviceId?: string;
  /** Optional session scope for session-isolated knowledge. */
  sessionId?: string;
  /** Boundary scope matching canonical EnhancedMemory.memoryScope. */
  memoryScope?: "owner" | "project" | "session" | "device";
  /** Source canonical memory category for sensitive-category step-up enforcement. */
  sourceMemoryCategory?: string;
}

// ---------------------------------------------------------------------------
// 6. Knowledge Edge
// ---------------------------------------------------------------------------

export interface KnowledgeEdge {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  relationType: KnowledgeRelationType;
  confidence: number;
  importance: number;
  weight: number;
  createdAt: number;
  updatedAt: number;
  validFrom?: number;
  validUntil?: number;
  status: KnowledgeStatus;
  provenance: KnowledgeProvenance[];
  sourceMemoryIds: string[];
  sourceContextIds: string[];
  /** Authenticated owner identity for user-level graph isolation. */
  ownerId?: string;
  /** Explicit project identifier for project-level graph isolation. */
  projectId?: string;
  /** Optional device scope for device-isolated edges. */
  deviceId?: string;
  /** Optional session scope for session-isolated edges. */
  sessionId?: string;
  /** Boundary scope matching canonical EnhancedMemory.memoryScope. */
  memoryScope?: "owner" | "project" | "session" | "device";
  /** Source canonical memory category for sensitive-category step-up enforcement. */
  sourceMemoryCategory?: string;
}

// ---------------------------------------------------------------------------
// 7. Graph-Derived Fact
// ---------------------------------------------------------------------------

export interface GraphDerivedFact {
  fact: string;
  sourceNodeIds: string[];
  sourceEdgeIds: string[];
  reasoningType: "DIRECT_RELATION" | "TRANSITIVE_TRAVERSAL" | "TEMPORAL_STATE" | "AGGREGATE";
  confidence: number;
  provenanceExplanation: string;
}

// ---------------------------------------------------------------------------
// 8. Query & Traversal Types
// ---------------------------------------------------------------------------

export interface GraphQueryFilter {
  types?: KnowledgeNodeType[];
  relationTypes?: KnowledgeRelationType[];
  status?: KnowledgeStatus;
  temporal?: TemporalState;
  minConfidence?: number;
  atTimestamp?: number;
  project?: string;
  tag?: string;
}

export interface GraphQueryOptions {
  query?: string;
  nodeTypes?: KnowledgeNodeType[];
  relationTypes?: KnowledgeRelationType[];
  filter?: GraphQueryFilter;
  maxResults?: number;
  includeSuperseded?: boolean;
  /** Optional caller isolation scope (ownerId / projectId / admin). */
  scope?: GraphAccessScope;
}

export interface GraphQueryResult {
  nodes: KnowledgeNode[];
  edges: KnowledgeEdge[];
  derivedFacts: GraphDerivedFact[];
  explanation: string;
  totalNodesMatched: number;
  totalEdgesMatched: number;
}

export interface TraversalOptions {
  startNodeId: string;
  maxDepth?: number; // Default 3, max 6
  direction?: "OUTGOING" | "INCOMING" | "BOTH";
  relationTypes?: KnowledgeRelationType[];
  nodeTypes?: KnowledgeNodeType[];
  status?: KnowledgeStatus;
  maxNodes?: number;
  /** Optional caller isolation scope (ownerId / projectId / admin). */
  scope?: GraphAccessScope;
}

export interface TraversalStep {
  fromNode: KnowledgeNode;
  edge: KnowledgeEdge;
  toNode: KnowledgeNode;
  depth: number;
}

export interface TraversalResult {
  startNode: KnowledgeNode | null;
  visitedNodes: KnowledgeNode[];
  traversedEdges: KnowledgeEdge[];
  steps: TraversalStep[];
  maxDepthReached: number;
  hasCycles: boolean;
}

// ---------------------------------------------------------------------------
// 9. Snapshot & Stats
// ---------------------------------------------------------------------------

export interface KnowledgeGraphSnapshot {
  snapshotId: string;
  timestamp: number;
  nodes: KnowledgeNode[];
  edges: KnowledgeEdge[];
  metadata: {
    nodeCount: number;
    edgeCount: number;
    reason?: string;
  };
}

export interface GraphStats {
  nodeCount: number;
  edgeCount: number;
  activeNodes: number;
  activeEdges: number;
  supersededNodes: number;
  supersededEdges: number;
  nodesByType: Record<string, number>;
  edgesByRelation: Record<string, number>;
  avgConfidence: number;
  lastUpdated: number;
}
