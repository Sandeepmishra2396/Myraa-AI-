/**
 * MYRAA — KnowledgeGraphMemoryBridge (Phase 24 + Phase 13.9)
 *
 * Bridges BOTH:
 *   1. Approved canonical `EnhancedMemory` records (`memories.json` via ApprovedMemoryPersistenceAdapter / MemoryStore)
 *   2. Phase 18 CognitiveMemory projection records (`syncFromCognitiveMemories`)
 *
 * Guarantees:
 *   - Pending GoverningMemoryGate proposals NEVER create committed KG facts.
 *   - Approved CREATE / UPDATE / MERGE / ARCHIVE / SUPERSEDE / DELETE / needs_revalidation
 *     transitions synchronize idempotently and non-destructively into KnowledgeGraphStore.
 *   - Preserves owner, project, device, session, and sensitive-category isolation scopes.
 */

import crypto from "crypto";
import type {
  GraphAccessScope,
  KnowledgeEdge,
  KnowledgeNode,
  KnowledgeNodeType,
  KnowledgeProvenanceSourceType,
  KnowledgeRelationType,
} from "./KnowledgeGraphTypes.ts";
import {
  ALLOWED_RELATION_TYPES,
  DEFAULT_GRAPH_OWNER,
  SENSITIVE_GRAPH_CATEGORIES,
  isNodeAccessibleInScope,
} from "./KnowledgeGraphTypes.ts";
import type { EnhancedMemory } from "../memory/MemoryTypes.ts";
import { CognitiveMemoryStore, cognitiveMemoryStore } from "../brain/CognitiveMemoryStore.ts";
import { KnowledgeGraphExtractor, knowledgeGraphExtractor } from "./KnowledgeGraphExtractor.ts";
import { KnowledgeNodeStore, knowledgeNodeStore } from "./KnowledgeNodeStore.ts";
import { KnowledgeEdgeStore, knowledgeEdgeStore } from "./KnowledgeEdgeStore.ts";
import {
  KnowledgeRelationshipResolver,
  knowledgeRelationshipResolver,
} from "./KnowledgeRelationshipResolver.ts";
import { multiAgentContextManager } from "../multiagent/MultiAgentContextManager.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";

export interface CanonicalGraphSyncOptions {
  scope?: GraphAccessScope;
  /** True when passing a full snapshot of memories.json so deleted records are pruned cleanly. */
  fullReconcile?: boolean;
  /** Explicit IDs removed via hard DELETE / MERGE source removal. */
  deletedMemoryIds?: string[];
}

export interface CanonicalGraphSyncResult {
  syncedCount: number;
  updatedCount: number;
  archivedCount: number;
  supersededCount: number;
  deletedCount: number;
  edgesCreatedOrUpdated: number;
  warnings: string[];
}

const VALID_NODE_TYPES = new Set<KnowledgeNodeType>([
  "USER", "PERSON", "PROJECT", "SUBPROJECT", "PHASE", "FEATURE", "TASK", "GOAL",
  "SKILL", "TECHNOLOGY", "LANGUAGE", "FRAMEWORK", "TOOL", "PREFERENCE", "WORKFLOW",
  "COMMAND_PATTERN", "TOPIC", "KNOWLEDGE", "DOCUMENT", "SOURCE", "RESEARCH_CLAIM",
  "ISSUE", "ERROR", "CODE_FILE", "CODE_SYMBOL", "AGENT", "DECISION", "EVENT",
  "APPLICATION", "DEVICE",
]);

const RELATION_ALIAS_MAP: Record<string, KnowledgeRelationType> = {
  USES: "USES",
  USE: "USES",
  USES_TECHNOLOGY: "USES_TECHNOLOGY",
  USES_FRAMEWORK: "USES_FRAMEWORK",
  USES_TOOL: "USES_TOOL",
  DEPENDS_ON: "DEPENDS_ON",
  DEPEND_ON: "DEPENDS_ON",
  PART_OF: "PART_OF",
  BELONGS_TO: "PART_OF",
  CONTAINS: "CONTAINS",
  HAS_PHASE: "HAS_PHASE",
  HAS_FEATURE: "HAS_FEATURE",
  HAS_TASK: "HAS_TASK",
  HAS_GOAL: "HAS_GOAL",
  HAS_ISSUE: "HAS_ISSUE",
  HAS_SKILL: "HAS_SKILL",
  HAS_PREFERENCE: "HAS_PREFERENCE",
  PREFERS: "PREFERS",
  CAUSED_BY: "CAUSED_BY",
  CAUSES: "CAUSES",
  FIXED_BY: "FIXED_BY",
  VERIFIED_BY: "VERIFIED_BY",
  DOCUMENTED_BY: "DOCUMENTED_BY",
  SUPPORTED_BY: "SUPPORTED_BY",
  SUPPORTS: "SUPPORTS",
  CONTRADICTS: "CONTRADICTS",
  SUPERSEDES: "SUPERSEDES",
  SUPERSEDED_BY: "SUPERSEDED_BY",
  DERIVED_FROM: "DERIVED_FROM",
  MENTIONED_IN: "MENTIONED_IN",
  MENTIONED: "MENTIONED_IN",
  OBSERVED_IN: "OBSERVED_IN",
  BLOCKED_BY: "BLOCKED_BY",
  BLOCKS: "BLOCKS",
  COMPLETED_BY: "COMPLETED_BY",
  APPLIES_TO: "APPLIES_TO",
  AFFECTS: "AFFECTS",
  INVOLVES: "INVOLVES",
  DECIDED: "DECIDED",
  WORKS_ON: "WORKS_ON",
  CREATED: "CREATED",
  BUILT: "BUILT",
  RELATED_TO: "RELATED_TO",
  SIMILAR_TO: "SIMILAR_TO",
};

function sanitizeText(raw: string): string {
  const step1 = multiAgentContextManager.redactSecrets(raw || "");
  return outputDataFirewall.sanitizeResult(step1, { toolName: "KGMemoryBridge" }).sanitized;
}

function mapCategoryToNodeType(m: EnhancedMemory): KnowledgeNodeType {
  if (m.category === "decision" || m.knowledgeType === "decisions") return "DECISION";
  if (m.category === "task") return "TASK";
  if (m.category === "goal") return "GOAL";
  if (m.category === "skill") return "SKILL";
  if (m.category === "preference" || m.category === "behavior") return "PREFERENCE";
  if (m.knowledgeType === "research_knowledge") return "RESEARCH_CLAIM";
  if (m.category === "relationship" || m.category === "identity") return "PERSON";
  return "KNOWLEDGE";
}

function mapEntityType(rawType?: string): KnowledgeNodeType {
  const upper = String(rawType || "TOPIC").trim().toUpperCase().replace(/[\s\-]+/g, "_");
  if (VALID_NODE_TYPES.has(upper as KnowledgeNodeType)) {
    return upper as KnowledgeNodeType;
  }
  if (upper === "TECH" || upper === "DATABASE" || upper === "STORAGE") return "TECHNOLOGY";
  if (upper === "CONCEPT") return "TOPIC";
  if (upper === "FILE") return "CODE_FILE";
  if (upper === "SYMBOL") return "CODE_SYMBOL";
  return "TOPIC";
}

function mapEntityRelation(rawRel?: string): KnowledgeRelationType {
  const upper = String(rawRel || "RELATED_TO").trim().toUpperCase().replace(/[\s\-]+/g, "_");
  if (RELATION_ALIAS_MAP[upper]) return RELATION_ALIAS_MAP[upper];
  if (ALLOWED_RELATION_TYPES.has(upper as KnowledgeRelationType)) {
    return upper as KnowledgeRelationType;
  }
  return "RELATED_TO";
}

function deriveProvenanceAndConfidence(m: EnhancedMemory): {
  sourceType: KnowledgeProvenanceSourceType;
  confidence: number;
} {
  const isUnverifiedExtracted =
    m.source === "conversation_extracted" &&
    (!m.verificationStatus || m.verificationStatus === "unverified");
  const isContradictedOrReview =
    m.status === "needs_revalidation" || m.verificationStatus === "contradicted";

  let sourceType: KnowledgeProvenanceSourceType = "OBSERVED_PROJECT_DATA";
  if (m.knowledgeType === "research_knowledge") {
    sourceType = "RESEARCH_EVIDENCE";
  } else if (
    m.verificationStatus === "test_verified" ||
    m.verificationStatus === "tool_verified"
  ) {
    sourceType = "VERIFIER_CONFIRMATION";
  } else if (m.verificationStatus === "user_confirmed" || m.source === "user_confirmed" || m.source === "user_explicit") {
    sourceType = "EXPLICIT_USER";
  } else if (isUnverifiedExtracted) {
    sourceType = "INFERENCE";
  }

  let conf =
    typeof m.confidenceScore === "number" && !Number.isNaN(m.confidenceScore)
      ? m.confidenceScore
      : m.confidence === "high"
        ? 0.9
        : m.confidence === "low"
          ? 0.45
          : 0.75;

  if (sourceType === "INFERENCE") {
    conf = Math.min(conf, 0.45);
  }
  if (isContradictedOrReview) {
    conf = Math.min(conf, 0.45);
  }
  conf = Math.max(0.05, Math.min(1, conf));
  return { sourceType, confidence: conf };
}

function areMemoriesScopeCompatible(a: EnhancedMemory, b: EnhancedMemory): boolean {
  const ownerA = (a.ownerId || DEFAULT_GRAPH_OWNER).trim();
  const ownerB = (b.ownerId || DEFAULT_GRAPH_OWNER).trim();
  if (ownerA !== ownerB) return false;
  if (a.projectId && b.projectId && a.projectId.trim().toLowerCase() !== b.projectId.trim().toLowerCase()) {
    return false;
  }
  if ((a.memoryScope === "device" || b.memoryScope === "device") && a.deviceId && b.deviceId && a.deviceId !== b.deviceId) {
    return false;
  }
  const sessA = typeof a.structuredAttributes?.sessionId === "string" ? a.structuredAttributes.sessionId : undefined;
  const sessB = typeof b.structuredAttributes?.sessionId === "string" ? b.structuredAttributes.sessionId : undefined;
  if ((a.memoryScope === "session" || b.memoryScope === "session") && sessA && sessB && sessA !== sessB) {
    return false;
  }
  return true;
}

export class KnowledgeGraphMemoryBridge {
  private _memoryStore: CognitiveMemoryStore;
  private _extractor: KnowledgeGraphExtractor;
  private _nodeStore: KnowledgeNodeStore;
  private _edgeStore: KnowledgeEdgeStore;
  private _relationshipResolver: KnowledgeRelationshipResolver;

  constructor(
    memoryStore = cognitiveMemoryStore,
    extractor = knowledgeGraphExtractor,
    nodeStore = knowledgeNodeStore,
    edgeStore = knowledgeEdgeStore,
    relationshipResolver?: KnowledgeRelationshipResolver,
  ) {
    this._memoryStore = memoryStore;
    this._extractor = extractor;
    this._nodeStore = nodeStore;
    this._edgeStore = edgeStore;
    this._relationshipResolver =
      relationshipResolver ??
      (edgeStore === knowledgeEdgeStore && nodeStore === knowledgeNodeStore
        ? knowledgeRelationshipResolver
        : new KnowledgeRelationshipResolver(edgeStore, nodeStore));
    if (!this._relationshipResolver.hasNodeStore() || this._relationshipResolver === knowledgeRelationshipResolver) {
      this._relationshipResolver.attachNodeStore(nodeStore);
    }
  }

  private _getResolver(): KnowledgeRelationshipResolver {
    if (!this._relationshipResolver.hasNodeStore()) {
      this._relationshipResolver.attachNodeStore(this._nodeStore);
    }
    return this._relationshipResolver;
  }

  private _canonicalNodeId(memoryId: string): string {
    return `kg_mem_${memoryId}`;
  }

  private _upsertMemoryAnchorNode(m: EnhancedMemory, now: number): {
    node: KnowledgeNode;
    action: "created" | "updated" | "archived" | "superseded";
  } {
    const anchorId = this._canonicalNodeId(m.id);
    const ownerId = (m.ownerId || DEFAULT_GRAPH_OWNER).trim();
    const projectId = m.projectId?.trim() || undefined;
    const deviceId = m.deviceId?.trim() || undefined;
    const sessionId =
      typeof m.structuredAttributes?.sessionId === "string" && m.structuredAttributes.sessionId.trim()
        ? m.structuredAttributes.sessionId.trim()
        : undefined;
    const memoryScope = m.memoryScope;
    const isSensitive = SENSITIVE_GRAPH_CATEGORIES.has(String(m.category || "").toLowerCase());
    const cleanText = sanitizeText(m.summary || m.text || m.key || m.id);
    const { sourceType, confidence } = deriveProvenanceAndConfidence(m);
    const importance = m.importance === "high" ? 5 : m.importance === "low" ? 2 : 3;

    const needsRevalidation =
      m.status === "needs_revalidation" || m.verificationStatus === "contradicted";

    const researchAttrs: Record<string, unknown> = {};
    if (m.knowledgeType === "research_knowledge") {
      const sa = m.structuredAttributes || {};
      const sourceRef =
        (typeof sa.canonicalUrl === "string" && sa.canonicalUrl.trim()) ||
        (typeof sa.sourceUrl === "string" && sa.sourceUrl.trim()) ||
        (m.sourceProvenance?.reference ? String(m.sourceProvenance.reference).trim() : "");
      if (sourceRef) {
        researchAttrs.canonicalUrl = sanitizeText(sourceRef);
      }
      if (typeof sa.sourceUrl === "string" && sa.sourceUrl.trim()) {
        researchAttrs.sourceUrl = sanitizeText(sa.sourceUrl.trim());
      }
      if (typeof sa.citationId === "string" && sa.citationId.trim()) {
        researchAttrs.citationId = sanitizeText(sa.citationId.trim());
      }
      if (typeof sa.publishedAt === "string" && sa.publishedAt.trim()) {
        researchAttrs.publishedAt = sa.publishedAt.trim();
      }
      if (typeof sa.fetchedAt === "string" && sa.fetchedAt.trim()) {
        researchAttrs.fetchedAt = sa.fetchedAt.trim();
      }
      if (typeof sa.contentHash === "string" && sa.contentHash.trim()) {
        researchAttrs.contentHash = sa.contentHash.trim();
      }
      if (typeof sa.sourceReliabilityComposite === "number") {
        researchAttrs.sourceReliabilityComposite = sa.sourceReliabilityComposite;
      }
      if (typeof sa.epistemicLabel === "string" && sa.epistemicLabel.trim()) {
        researchAttrs.epistemicLabel = sa.epistemicLabel.trim();
      }
    }

    const attributes: Record<string, unknown> = {
      memoryId: m.id,
      category: m.category,
      ...(m.knowledgeType ? { knowledgeType: m.knowledgeType } : {}),
      ...(m.key ? { memoryKey: m.key } : {}),
      ...(m.verificationStatus ? { verificationStatus: m.verificationStatus } : {}),
      ...(m.verificationStatus === "contradicted" ? { contradicted: true } : {}),
      ...(needsRevalidation ? { needsRevalidation: true } : {}),
      ...(m.tags && m.tags.length > 0 ? { tags: [...m.tags] } : {}),
      ...(isSensitive ? { sensitive: true } : {}),
      ...researchAttrs,
    };

    const provEntry = {
      source: `memory:${m.id}`,
      sourceType,
      timestamp: Date.parse(m.updatedAt || m.createdAt) || now,
      confidence,
      supportingEvidence: cleanText,
      sourceId: m.id,
    };

    const existing = this._nodeStore.getNode(anchorId);
    const desiredStatus: KnowledgeNode["status"] =
      m.status === "archived"
        ? m.relationships?.supersededBy
          ? "SUPERSEDED"
          : "ARCHIVED"
        : "ACTIVE";

    if (existing) {
      const updated = this._nodeStore.updateNode(anchorId, {
        type: mapCategoryToNodeType(m),
        canonicalName: cleanText,
        ...(m.key ? { aliases: Array.from(new Set([...(existing.aliases || []), m.key])) } : {}),
        attributes,
        confidence,
        importance,
        status: desiredStatus,
        validUntil: desiredStatus === "ACTIVE" ? undefined : now,
        ownerId,
        projectId,
        deviceId,
        sessionId,
        memoryScope,
        sourceMemoryCategory: m.category,
        lastObservedAt: now,
        sourceMemoryIds: Array.from(new Set([...(existing.sourceMemoryIds || []), m.id])),
        provenance: [provEntry],
      })!;
      const action =
        desiredStatus === "SUPERSEDED"
          ? "superseded"
          : desiredStatus === "ARCHIVED"
            ? "archived"
            : "updated";
      return { node: updated, action };
    }

    const created = this._nodeStore.addNode({
      id: anchorId,
      type: mapCategoryToNodeType(m),
      canonicalName: cleanText,
      aliases: m.key ? [m.key] : [],
      attributes,
      confidence,
      importance,
      createdAt: Date.parse(m.createdAt) || now,
      updatedAt: now,
      firstObservedAt: Date.parse(m.createdAt) || now,
      lastObservedAt: now,
      ...(desiredStatus !== "ACTIVE" ? { validUntil: now } : {}),
      status: desiredStatus,
      provenance: [provEntry],
      sourceMemoryIds: [m.id],
      sourceContextIds: [],
      sourceTaskIds: [],
      sourceResearchIds: [],
      ownerId,
      ...(projectId ? { projectId } : {}),
      ...(deviceId ? { deviceId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(memoryScope ? { memoryScope } : {}),
      sourceMemoryCategory: m.category,
    });

    const action =
      desiredStatus === "SUPERSEDED"
        ? "superseded"
        : desiredStatus === "ARCHIVED"
          ? "archived"
          : "created";
    return { node: created, action };
  }

  private _ensureScopedEntityNode(params: {
    name: string;
    type: KnowledgeNodeType;
    ownerId: string;
    projectId?: string;
    deviceId?: string;
    sessionId?: string;
    memoryScope?: EnhancedMemory["memoryScope"];
    sourceMemoryCategory?: string;
    memoryId: string;
    sourceType: KnowledgeProvenanceSourceType;
    confidence: number;
    now: number;
  }): KnowledgeNode {
    const cleanName = sanitizeText(params.name.trim());
    const lookupScope: GraphAccessScope = {
      ownerId: params.ownerId,
      ...(params.projectId ? { projectId: params.projectId } : {}),
      ...(params.deviceId ? { deviceId: params.deviceId } : {}),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      isStepUpAuthenticated: true,
      includeUnscopedDefault: false,
    };

    const existing = this._nodeStore
      .findByCanonicalName(cleanName)
      .find(
        (n) =>
          n.type === params.type &&
          n.status === "ACTIVE" &&
          (n.ownerId || DEFAULT_GRAPH_OWNER) === params.ownerId &&
          isNodeAccessibleInScope(n, lookupScope),
      );
    if (existing) {
      const updated = this._nodeStore.updateNode(existing.id, {
        sourceMemoryIds: Array.from(new Set([...(existing.sourceMemoryIds || []), params.memoryId])),
        lastObservedAt: params.now,
      });
      return updated || existing;
    }

    const normalizedSlug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40) || "entity";
    const ownerSlug = params.ownerId.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 20);
    const projSlug = params.projectId ? `_${params.projectId.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 20)}` : "";
    const devSlug = params.deviceId && params.memoryScope === "device" ? `_${params.deviceId.slice(0, 12)}` : "";
    const sessSlug = params.sessionId && params.memoryScope === "session" ? `_${params.sessionId.slice(0, 12)}` : "";
    const deterministicId = `kg_ent_${params.type.toLowerCase()}_${ownerSlug}${projSlug}${devSlug}${sessSlug}_${normalizedSlug}`;

    const byId = this._nodeStore.getNode(deterministicId);
    if (byId) {
      const updated = this._nodeStore.updateNode(byId.id, {
        status: "ACTIVE",
        validUntil: undefined,
        sourceMemoryIds: Array.from(new Set([...(byId.sourceMemoryIds || []), params.memoryId])),
        lastObservedAt: params.now,
      });
      return updated || byId;
    }

    const isSensitive = Boolean(
      params.sourceMemoryCategory &&
        SENSITIVE_GRAPH_CATEGORIES.has(params.sourceMemoryCategory.toLowerCase()),
    );

    return this._nodeStore.addNode({
      id: deterministicId,
      type: params.type,
      canonicalName: cleanName,
      aliases: [],
      attributes: isSensitive ? { sensitive: true, category: params.sourceMemoryCategory } : {},
      confidence: params.confidence,
      importance: 3,
      createdAt: params.now,
      updatedAt: params.now,
      firstObservedAt: params.now,
      lastObservedAt: params.now,
      status: "ACTIVE",
      provenance: [
        {
          source: `memory:${params.memoryId}`,
          sourceType: params.sourceType,
          timestamp: params.now,
          confidence: params.confidence,
          sourceId: params.memoryId,
        },
      ],
      sourceMemoryIds: [params.memoryId],
      sourceContextIds: [],
      sourceTaskIds: [],
      sourceResearchIds: [],
      ownerId: params.ownerId,
      ...(params.projectId ? { projectId: params.projectId } : {}),
      ...(params.deviceId ? { deviceId: params.deviceId } : {}),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.memoryScope ? { memoryScope: params.memoryScope } : {}),
      ...(params.sourceMemoryCategory ? { sourceMemoryCategory: params.sourceMemoryCategory } : {}),
    });
  }

  /**
   * Ensures a scoped `SOURCE` node exists for an approved `research_knowledge` memory's
   * canonical citation/URL without cross-owner or cross-project leakage.
   */
  private _ensureScopedResearchSourceNode(params: {
    sourceUrl: string;
    ownerId: string;
    projectId?: string;
    deviceId?: string;
    sessionId?: string;
    memoryScope?: EnhancedMemory["memoryScope"];
    memory: EnhancedMemory;
    confidence: number;
    now: number;
  }): KnowledgeNode {
    const cleanUrl = sanitizeText(params.sourceUrl.trim());
    const sa = params.memory.structuredAttributes || {};
    const urlHash = crypto.createHash("sha256").update(cleanUrl.toLowerCase()).digest("hex").slice(0, 12);
    const ownerSlug = params.ownerId.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 20);
    const projSlug = params.projectId
      ? `_${params.projectId.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 20)}`
      : "";
    const devSlug =
      params.deviceId && params.memoryScope === "device" ? `_${params.deviceId.slice(0, 12)}` : "";
    const sessSlug =
      params.sessionId && params.memoryScope === "session" ? `_${params.sessionId.slice(0, 12)}` : "";
    const deterministicId = `kg_src_${ownerSlug}${projSlug}${devSlug}${sessSlug}_${urlHash}`;

    const sourceAttributes: Record<string, unknown> = {
      url: cleanUrl,
      canonicalUrl:
        typeof sa.canonicalUrl === "string" && sa.canonicalUrl.trim()
          ? sanitizeText(sa.canonicalUrl.trim())
          : cleanUrl,
      ...(typeof sa.publishedAt === "string" && sa.publishedAt.trim()
        ? { publishedAt: sa.publishedAt.trim() }
        : {}),
      ...(typeof sa.fetchedAt === "string" && sa.fetchedAt.trim()
        ? { fetchedAt: sa.fetchedAt.trim() }
        : {}),
      ...(typeof sa.contentHash === "string" && sa.contentHash.trim()
        ? { contentHash: sa.contentHash.trim() }
        : {}),
      ...(typeof sa.sourceReliabilityComposite === "number"
        ? { reliability: sa.sourceReliabilityComposite }
        : {}),
      ...(typeof sa.citationId === "string" && sa.citationId.trim()
        ? { citationId: sanitizeText(sa.citationId.trim()) }
        : {}),
      ...(params.memory.sourceProvenance?.sourceType
        ? { sourceType: params.memory.sourceProvenance.sourceType }
        : {}),
    };

    const existingById = this._nodeStore.getNode(deterministicId);
    if (existingById) {
      const updated = this._nodeStore.updateNode(existingById.id, {
        status: "ACTIVE",
        validUntil: undefined,
        attributes: {
          ...existingById.attributes,
          ...sourceAttributes,
        },
        sourceMemoryIds: Array.from(new Set([...(existingById.sourceMemoryIds || []), params.memory.id])),
        lastObservedAt: params.now,
      });
      return updated || existingById;
    }

    return this._nodeStore.addNode({
      id: deterministicId,
      type: "SOURCE",
      canonicalName: cleanUrl,
      aliases: [],
      attributes: sourceAttributes,
      confidence: params.confidence,
      importance: 3,
      createdAt: params.now,
      updatedAt: params.now,
      firstObservedAt: params.now,
      lastObservedAt: params.now,
      status: "ACTIVE",
      provenance: [
        {
          source: cleanUrl,
          sourceType: "RESEARCH_EVIDENCE",
          timestamp: params.now,
          confidence: params.confidence,
          sourceId: params.memory.id,
        },
      ],
      sourceMemoryIds: [params.memory.id],
      sourceContextIds: [],
      sourceTaskIds: [],
      sourceResearchIds: [],
      ownerId: params.ownerId,
      ...(params.projectId ? { projectId: params.projectId } : {}),
      ...(params.deviceId ? { deviceId: params.deviceId } : {}),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.memoryScope ? { memoryScope: params.memoryScope } : {}),
      sourceMemoryCategory: params.memory.category,
    });
  }

  private _retireEdgesForMemory(memoryId: string, mode: "SUPERSEDED" | "ARCHIVED", preserveSupersessionTarget = true): number {
    let count = 0;
    for (const edge of this._edgeStore.getAllEdges()) {
      if (edge.status !== "ACTIVE") continue;
      if (!edge.sourceMemoryIds || !edge.sourceMemoryIds.includes(memoryId)) continue;
      // Preserve incoming SUPERSEDES edge authored by the newer superseding memory
      if (
        preserveSupersessionTarget &&
        edge.relationType === "SUPERSEDES" &&
        edge.targetNodeId === this._canonicalNodeId(memoryId)
      ) {
        continue;
      }
      if (mode === "SUPERSEDED") {
        this._edgeStore.supersedeEdge(edge.id);
      } else {
        this._edgeStore.archiveEdge(edge.id);
      }
      count++;
    }
    return count;
  }

  /**
   * Idempotently synchronizes approved canonical EnhancedMemory records into the Knowledge Graph.
   * Only committed canonical memories should ever be passed here (never pending proposals).
   */
  public syncFromCanonicalMemories(
    memories: EnhancedMemory[],
    options: CanonicalGraphSyncOptions = {},
  ): CanonicalGraphSyncResult {
    const now = Date.now();
    const resolver = this._getResolver();
    const byId = new Map(memories.map((m) => [m.id, m]));
    const warnings: string[] = [];

    let syncedCount = 0;
    let updatedCount = 0;
    let archivedCount = 0;
    let supersededCount = 0;
    let deletedCount = 0;
    let edgesCreatedOrUpdated = 0;

    // 1. Prune explicitly deleted memories or stale canonical anchors in fullReconcile mode
    const toDeleteIds = new Set<string>(options.deletedMemoryIds || []);
    if (options.fullReconcile) {
      for (const node of this._nodeStore.getAllNodes(options.scope)) {
        if (node.id.startsWith("kg_mem_")) {
          const mid = node.id.slice("kg_mem_".length);
          if (!byId.has(mid) && node.status === "ACTIVE") {
            toDeleteIds.add(mid);
          }
        }
      }
    }
    for (const delId of toDeleteIds) {
      const delNodeId = this._canonicalNodeId(delId);
      const delNode = this._nodeStore.getNode(delNodeId);
      if (delNode && delNode.status === "ACTIVE") {
        this._nodeStore.archiveNode(delNodeId);
        deletedCount++;
      }
      deletedCount += this._retireEdgesForMemory(delId, "ARCHIVED", false);
    }

    // 2. First pass: upsert anchor nodes & handle ARCHIVE / SUPERSEDE status transitions
    for (const m of memories) {
      const ownerId = (m.ownerId || DEFAULT_GRAPH_OWNER).trim();
      const projectId = m.projectId?.trim() || undefined;
      if (options.scope?.ownerId && !options.scope.isAdmin && ownerId !== options.scope.ownerId.trim()) {
        continue;
      }

      const res = this._upsertMemoryAnchorNode(m, now);
      if (res.action === "created") syncedCount++;
      else if (res.action === "updated") updatedCount++;
      else if (res.action === "archived") {
        archivedCount++;
        this._retireEdgesForMemory(m.id, "ARCHIVED");
        continue;
      } else if (res.action === "superseded") {
        supersededCount++;
        this._retireEdgesForMemory(m.id, "SUPERSEDED");
        // Still allow newer superseding memory or explicit supersededBy link on second pass
        continue;
      }

      const { sourceType, confidence } = deriveProvenanceAndConfidence(m);
      const deviceId = m.deviceId?.trim() || undefined;
      const sessionId =
        typeof m.structuredAttributes?.sessionId === "string" && m.structuredAttributes.sessionId.trim()
          ? m.structuredAttributes.sessionId.trim()
          : undefined;
      const memoryScope = m.memoryScope;

      // Link active memory node to its PROJECT hub if projectId is present
      if (projectId) {
        const projNode = this._ensureScopedEntityNode({
          name: projectId,
          type: "PROJECT",
          ownerId,
          projectId,
          deviceId,
          sessionId,
          memoryScope,
          sourceMemoryCategory: m.category,
          memoryId: m.id,
          sourceType,
          confidence,
          now,
        });
        if (projNode.id !== res.node.id) {
          try {
            resolver.resolveAndCreateRelationship({
              sourceNodeId: res.node.id,
              relationType: "PART_OF",
              targetNodeId: projNode.id,
              confidence,
              importance: res.node.importance,
              ownerId,
              projectId,
              deviceId,
              sessionId,
              memoryScope,
              sourceMemoryCategory: m.category,
              sourceMemoryIds: [m.id],
              provenance: [
                {
                  source: `memory:${m.id}`,
                  sourceType,
                  timestamp: now,
                  confidence,
                  sourceId: m.id,
                },
              ],
              nodeStore: this._nodeStore,
            });
            edgesCreatedOrUpdated++;
          } catch (err: any) {
            warnings.push(`project link failed for ${m.id}: ${err?.message || err}`);
          }
        }
      }

      // Materialize scoped SOURCE node and SUPPORTED_BY link for approved research_knowledge
      if (m.knowledgeType === "research_knowledge") {
        const sa = m.structuredAttributes || {};
        const sourceUrl =
          (typeof sa.canonicalUrl === "string" && sa.canonicalUrl.trim()) ||
          (typeof sa.sourceUrl === "string" && sa.sourceUrl.trim()) ||
          (m.sourceProvenance?.reference ? String(m.sourceProvenance.reference).trim() : "");
        if (sourceUrl) {
          const sourceNode = this._ensureScopedResearchSourceNode({
            sourceUrl,
            ownerId,
            projectId,
            deviceId,
            sessionId,
            memoryScope,
            memory: m,
            confidence,
            now,
          });
          if (sourceNode.id !== res.node.id) {
            try {
              resolver.resolveAndCreateRelationship({
                sourceNodeId: res.node.id,
                relationType: "SUPPORTED_BY",
                targetNodeId: sourceNode.id,
                confidence,
                importance: res.node.importance,
                ownerId,
                projectId,
                deviceId,
                sessionId,
                memoryScope,
                sourceMemoryCategory: m.category,
                sourceMemoryIds: [m.id],
                provenance: [
                  {
                    source: `memory:${m.id}:source`,
                    sourceType: "RESEARCH_EVIDENCE",
                    timestamp: now,
                    confidence,
                    supportingEvidence: sanitizeText(sourceUrl),
                    sourceId: m.id,
                  },
                ],
                nodeStore: this._nodeStore,
              });
              edgesCreatedOrUpdated++;
            } catch (err: any) {
              warnings.push(`source link failed for ${m.id}: ${err?.message || err}`);
            }
          }
        }
      }

      // Materialize entityRefs into nodes & edges
      if (Array.isArray(m.entityRefs)) {
        for (const ref of m.entityRefs) {
          if (!ref?.name || !ref.name.trim()) continue;
          const targetType = mapEntityType(ref.entityType);
          const relType = mapEntityRelation(ref.relation);
          const targetNode =
            ref.nodeId && this._nodeStore.getNode(ref.nodeId)
              ? this._nodeStore.getNode(ref.nodeId)!
              : this._ensureScopedEntityNode({
                  name: ref.name,
                  type: targetType,
                  ownerId,
                  projectId,
                  deviceId,
                  sessionId,
                  memoryScope,
                  sourceMemoryCategory: m.category,
                  memoryId: m.id,
                  sourceType,
                  confidence,
                  now,
                });

          if (targetNode.id === res.node.id) continue;
          try {
            resolver.resolveAndCreateRelationship({
              sourceNodeId: res.node.id,
              relationType: relType,
              targetNodeId: targetNode.id,
              confidence,
              importance: res.node.importance,
              ownerId,
              projectId,
              deviceId,
              sessionId,
              memoryScope,
              sourceMemoryCategory: m.category,
              sourceMemoryIds: [m.id],
              provenance: [
                {
                  source: `memory:${m.id}:entityRef`,
                  sourceType,
                  timestamp: now,
                  confidence,
                  supportingEvidence: sanitizeText(ref.name),
                  sourceId: m.id,
                },
              ],
              nodeStore: this._nodeStore,
            });
            edgesCreatedOrUpdated++;
          } catch (err: any) {
            warnings.push(`entityRef ${ref.name} for ${m.id}: ${err?.message || err}`);
          }
        }
      }
    }

    // 3. Second pass: materialize inter-memory relationships (relatedMemoryIds, supersedes, supersededBy, contradicts, derivedFrom)
    for (const m of memories) {
      if (!m.relationships) continue;
      const anchorId = this._canonicalNodeId(m.id);
      const anchorNode = this._nodeStore.getNode(anchorId);
      if (!anchorNode) continue;

      const ownerId = (m.ownerId || DEFAULT_GRAPH_OWNER).trim();
      const projectId = m.projectId?.trim() || undefined;
      const deviceId = m.deviceId?.trim() || undefined;
      const sessionId =
        typeof m.structuredAttributes?.sessionId === "string" && m.structuredAttributes.sessionId.trim()
          ? m.structuredAttributes.sessionId.trim()
          : undefined;
      const { sourceType, confidence } = deriveProvenanceAndConfidence(m);

      const linkMemoryRel = (targetMemId: string, rel: KnowledgeRelationType, reverseDirection = false) => {
        if (!targetMemId || targetMemId === m.id) return;
        const targetMem = byId.get(targetMemId);
        // If target record is present in memories array, verify cross-owner/project/device/session isolation
        if (targetMem && !areMemoriesScopeCompatible(m, targetMem)) {
          warnings.push(`Skipped cross-scope relationship ${m.id} -[${rel}]-> ${targetMemId}`);
          return;
        }
        const targetAnchorId = this._canonicalNodeId(targetMemId);
        if (!this._nodeStore.getNode(targetAnchorId)) {
          return;
        }
        const sourceId = reverseDirection ? targetAnchorId : anchorId;
        const destId = reverseDirection ? anchorId : targetAnchorId;
        const authoringMemId = reverseDirection ? targetMemId : m.id;
        const destNode = this._nodeStore.getNode(destId);
        // Never mark edges owned by newer/active memories with older target's ID in sourceMemoryIds,
        // or retiring the older target would repeatedly retire and recreate active lineage edges.
        if (destNode?.status === "ARCHIVED" && rel !== "SUPERSEDES") {
          return;
        }
        try {
          resolver.resolveAndCreateRelationship({
            sourceNodeId: sourceId,
            relationType: rel,
            targetNodeId: destId,
            confidence,
            importance: anchorNode.importance,
            ownerId,
            projectId,
            deviceId,
            sessionId,
            memoryScope: m.memoryScope,
            sourceMemoryCategory: m.category,
            sourceMemoryIds: [authoringMemId],
            provenance: [
              {
                source: `memory:${m.id}:relationship`,
                sourceType,
                timestamp: now,
                confidence,
                sourceId: m.id,
              },
            ],
            nodeStore: this._nodeStore,
          });
          edgesCreatedOrUpdated++;
        } catch (err: any) {
          warnings.push(`relationship ${m.id} -[${rel}]-> ${targetMemId}: ${err?.message || err}`);
        }
      };

      for (const relId of m.relationships.relatedMemoryIds || []) {
        linkMemoryRel(relId, "RELATED_TO");
      }
      for (const supId of m.relationships.supersedes || []) {
        linkMemoryRel(supId, "SUPERSEDES");
      }
      if (m.relationships.supersededBy) {
        // Store directional SUPERSEDES from superseding -> superseded without duplicating reverse edges
        linkMemoryRel(m.relationships.supersededBy, "SUPERSEDES", true);
      }
      for (const contraId of m.relationships.contradicts || []) {
        linkMemoryRel(contraId, "CONTRADICTS");
      }
      for (const derId of m.relationships.derivedFrom || []) {
        linkMemoryRel(derId, "DERIVED_FROM");
      }
    }

    return {
      syncedCount,
      updatedCount,
      archivedCount,
      supersededCount,
      deletedCount,
      edgesCreatedOrUpdated,
      warnings,
    };
  }

  /**
   * Synchronizes qualified active cognitive memories into the knowledge graph.
   * Respects optional caller owner/project isolation scope.
   */
  public async syncFromCognitiveMemories(
    scope?: GraphAccessScope,
  ): Promise<{ syncedCount: number; supersededCount: number }> {
    const memories = await this._memoryStore.loadMemories(
      scope?.ownerId && !scope?.isAdmin
        ? { ownerId: scope.ownerId, includeShared: Boolean(scope.includeUnscopedDefault) }
        : undefined,
    );
    let syncedCount = 0;
    let supersededCount = 0;

    for (const mem of memories) {
      if (mem.status === "active") {
        this._extractor.extractFromCognitiveMemory(mem, Date.now(), scope);
        syncedCount++;
      } else if (mem.status === "superseded" || mem.status === "expired" || (mem.status as string) === "archived") {
        // Find edges originating from this memory ID and mark them superseded/archived
        const allEdges = this._edgeStore.getAllEdges(scope, (id) => this._nodeStore.getNode(id));
        for (const edge of allEdges) {
          if (edge.sourceMemoryIds && edge.sourceMemoryIds.includes(mem.id) && edge.status === "ACTIVE") {
            if ((mem.status as string) === "archived") {
              this._edgeStore.archiveEdge(edge.id);
            } else {
              this._edgeStore.supersedeEdge(edge.id);
            }
            supersededCount++;
          }
        }
      }
    }

    return { syncedCount, supersededCount };
  }
}

export const knowledgeGraphMemoryBridge = new KnowledgeGraphMemoryBridge();
