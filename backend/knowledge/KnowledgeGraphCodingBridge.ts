/**
 * MYRAA — Phase 24 & Phase 16.6: Personal Knowledge Graph
 * KnowledgeGraphCodingBridge
 *
 * Bridges Coding Intelligence with the Personal Knowledge Graph:
 *   - Nodes: `PROJECT`, `CODE_FILE`, `CODE_SYMBOL`, `ISSUE`, `DECISION`
 *   - Relationships: `HAS_ISSUE`, `AFFECTS`, `CONTAINS`, `FIXED_BY`, `VERIFIED_BY`, `DECIDED`, `SUPERSEDES`
 *
 * Security & Verification Invariants:
 *   - `FIXED_BY` and `VERIFIED_BY` edges are strictly gated on verified execution evidence
 *     (`report.verified === true`, `report.status !== "UNVERIFIED"`, `report.exitCode === 0`,
 *      and `report.testsPassed || report.buildCheckPassed`).
 *   - Low-confidence hypotheses remain classified as `INFERENCE`.
 *   - All lookups & writes respect `GraphAccessScope` (`ownerId` + `projectId`, `includeUnscopedDefault: false`).
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import type {
  GraphAccessScope,
  KnowledgeNode,
  KnowledgeEdge,
  KnowledgeNodeType,
  KnowledgeProvenance,
} from "./KnowledgeGraphTypes.ts";
import {
  DEFAULT_GRAPH_OWNER,
  isNodeAccessibleInScope,
  isEdgeAccessibleInScope,
  normalizeGraphScopeToken,
} from "./KnowledgeGraphTypes.ts";
import { KnowledgeNodeStore, knowledgeNodeStore } from "./KnowledgeNodeStore.ts";
import { KnowledgeEdgeStore, knowledgeEdgeStore } from "./KnowledgeEdgeStore.ts";
import {
  KnowledgeRelationshipResolver,
  knowledgeRelationshipResolver,
} from "./KnowledgeRelationshipResolver.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { isPathWithinWorkspace } from "../security/PermissionManager.ts";
import { projectAstIndexer } from "../projects/ProjectAstIndexer.ts";
import type {
  RootCauseAnalysis,
  ChangeSet,
  CodingVerificationReport,
} from "../coding/CodingEngineerTypes.ts";

export interface ScopedCodingGraphContext {
  ownerId: string;
  projectId: string;
  nodes: KnowledgeNode[];
  edges: KnowledgeEdge[];
  summary: string;
}

export class KnowledgeGraphCodingBridge {
  private _nodeStore: KnowledgeNodeStore;
  private _relationshipResolver: KnowledgeRelationshipResolver;
  private _edgeStore: KnowledgeEdgeStore;

  constructor(
    nodeStore = knowledgeNodeStore,
    relationshipResolver = knowledgeRelationshipResolver,
    edgeStore = knowledgeEdgeStore,
  ) {
    this._nodeStore = nodeStore;
    this._relationshipResolver = relationshipResolver;
    this._edgeStore = edgeStore;
  }

  /**
   * Ingests an engineering issue, real repository files, and AST symbols within strict scope.
   */
  public ingestInvestigation(
    projectName: string,
    rca: RootCauseAnalysis,
    issueTitle: string,
    scope?: GraphAccessScope,
    options?: { workspaceRoot?: string; symbols?: string[] },
  ): {
    projectNode: KnowledgeNode;
    issueNode: KnowledgeNode;
    fileNodes: KnowledgeNode[];
    symbolNodes: KnowledgeNode[];
    edges: KnowledgeEdge[];
  } {
    const now = Date.now();
    const edges: KnowledgeEdge[] = [];
    const fileNodes: KnowledgeNode[] = [];
    const symbolNodes: KnowledgeNode[] = [];
    const ownerId = (scope?.ownerId || DEFAULT_GRAPH_OWNER).trim();
    const projectId = (scope?.projectId || projectName).trim();
    const effectiveScope: GraphAccessScope = { ownerId, projectId, includeUnscopedDefault: false };

    // 1. Reuse or create scoped PROJECT node
    const projNode = this._findOrCreateScopedNode({
      type: "PROJECT",
      canonicalName: projectName,
      scope: effectiveScope,
      importance: 4,
      confidence: 0.95,
      provenance: [
        { source: "coding_investigation", sourceType: "CODING_INVESTIGATION", timestamp: now, confidence: 0.95 },
      ],
    });

    // 2. Create ISSUE node (hypotheses keep low-confidence INFERENCE provenance)
    const isHypothesis = rca.isLowConfidenceAssumption || rca.confidence === "LOW";
    const issueProvenance: KnowledgeProvenance[] = [
      {
        source: "root_cause_analysis",
        sourceType: isHypothesis ? "INFERENCE" : "CODING_INVESTIGATION",
        timestamp: now,
        confidence: isHypothesis ? 0.45 : rca.confidenceScore || 0.85,
        supportingEvidence: rca.likelyRootCause,
      },
    ];

    const issueNode = this._nodeStore.addNode({
      id: `kg_node_issue_${crypto.randomBytes(4).toString("hex")}`,
      type: "ISSUE",
      canonicalName: issueTitle,
      aliases: [],
      attributes: {
        problem: rca.problem,
        rootCause: rca.likelyRootCause,
        isHypothesis,
      },
      confidence: isHypothesis ? 0.45 : rca.confidenceScore || 0.85,
      importance: 4,
      createdAt: now,
      updatedAt: now,
      firstObservedAt: now,
      lastObservedAt: now,
      status: "ACTIVE",
      provenance: issueProvenance,
      sourceMemoryIds: [],
      sourceContextIds: [],
      sourceTaskIds: [],
      sourceResearchIds: [],
      ownerId,
      projectId,
    });

    // 3. PROJECT -> HAS_ISSUE -> ISSUE
    edges.push(
      this._relationshipResolver.resolveAndCreateRelationship({
        sourceNodeId: projNode.id,
        relationType: "HAS_ISSUE",
        targetNodeId: issueNode.id,
        confidence: issueNode.confidence,
        provenance: issueNode.provenance,
        ownerId,
        projectId,
      }),
    );

    // 4. CODE_FILE + CODE_SYMBOL nodes linked via AFFECTS and CONTAINS
    const wsRoot = options?.workspaceRoot ? path.resolve(options.workspaceRoot) : undefined;
    for (const rawFilePath of rca.affectedFiles) {
      const filePath = rawFilePath.replace(/\\/g, "/");
      const fileNode = this._findOrCreateScopedNode({
        type: "CODE_FILE",
        canonicalName: filePath,
        scope: effectiveScope,
        importance: 3,
        confidence: 0.95,
        provenance: [
          { source: "affected_files_analysis", sourceType: "CODING_INVESTIGATION", timestamp: now, confidence: 0.95 },
        ],
      });
      fileNodes.push(fileNode);

      edges.push(
        this._relationshipResolver.resolveAndCreateRelationship({
          sourceNodeId: issueNode.id,
          relationType: "AFFECTS",
          targetNodeId: fileNode.id,
          confidence: 0.9,
          provenance: issueNode.provenance,
          ownerId,
          projectId,
        }),
      );

      // Extract real AST symbols when file exists in workspace
      if (wsRoot && isPathWithinWorkspace(filePath, wsRoot)) {
        const absFile = path.resolve(wsRoot, filePath);
        if (fs.existsSync(absFile) && fs.statSync(absFile).isFile()) {
          try {
            const inspected = projectAstIndexer.inspectFile(wsRoot, filePath);
            for (const sym of (inspected.symbols || []).slice(0, 6)) {
              const symLabel = sym.parentName ? `${filePath}::${sym.parentName}.${sym.name}` : `${filePath}::${sym.name}`;
              const symNode = this._findOrCreateScopedNode({
                type: "CODE_SYMBOL",
                canonicalName: symLabel,
                scope: effectiveScope,
                importance: 3,
                confidence: 0.95,
                attributes: { filePath, symbolName: sym.name, kind: sym.kind, line: sym.line },
                provenance: [
                  {
                    source: `ast_indexer:${filePath}:${sym.line}`,
                    sourceType: "CODING_INVESTIGATION",
                    timestamp: now,
                    confidence: 0.95,
                  },
                ],
              });
              symbolNodes.push(symNode);
              edges.push(
                this._relationshipResolver.resolveAndCreateRelationship({
                  sourceNodeId: fileNode.id,
                  relationType: "CONTAINS",
                  targetNodeId: symNode.id,
                  confidence: 0.95,
                  provenance: symNode.provenance,
                  ownerId,
                  projectId,
                }),
              );
              edges.push(
                this._relationshipResolver.resolveAndCreateRelationship({
                  sourceNodeId: issueNode.id,
                  relationType: "AFFECTS",
                  targetNodeId: symNode.id,
                  confidence: 0.85,
                  provenance: issueNode.provenance,
                  ownerId,
                  projectId,
                }),
              );
            }
          } catch {
            // Best-effort AST symbol enrichment
          }
        }
      }
    }

    // Also link explicit symbol names if supplied
    for (const symName of options?.symbols || []) {
      const symNode = this._findOrCreateScopedNode({
        type: "CODE_SYMBOL",
        canonicalName: symName,
        scope: effectiveScope,
        importance: 3,
        confidence: 0.9,
        provenance: issueNode.provenance,
      });
      symbolNodes.push(symNode);
      edges.push(
        this._relationshipResolver.resolveAndCreateRelationship({
          sourceNodeId: issueNode.id,
          relationType: "AFFECTS",
          targetNodeId: symNode.id,
          confidence: 0.9,
          provenance: issueNode.provenance,
          ownerId,
          projectId,
        }),
      );
    }

    return { projectNode: projNode, issueNode, fileNodes, symbolNodes, edges };
  }

  /**
   * Ingests a verified fix ONLY after objective verification passes with exit code 0.
   * Creates ISSUE -> FIXED_BY -> ChangeSet (DECISION), ISSUE -> VERIFIED_BY -> Verification,
   * and ChangeSet -> VERIFIED_BY -> Verification edges.
   */
  public ingestVerifiedFix(
    issueNodeId: string,
    changeSet: ChangeSet,
    report: CodingVerificationReport,
    scope?: GraphAccessScope,
    options?: { symbols?: string[] },
  ): { changeSetNode?: KnowledgeNode; verificationNode?: KnowledgeNode; edges: KnowledgeEdge[] } {
    if (
      !report.verified ||
      report.status === "UNVERIFIED" ||
      report.status === "FAILED" ||
      report.exitCode !== 0 ||
      (!report.testsPassed && !report.buildCheckPassed)
    ) {
      throw new Error(
        "Cannot create VERIFIED/FIXED relationships for unverified or failing changes.",
      );
    }

    const issueNode = this._nodeStore.getNode(issueNodeId);
    if (scope && (!issueNode || !isNodeAccessibleInScope(issueNode, scope))) {
      throw new Error(`FORBIDDEN_GRAPH_SCOPE: Issue node '${issueNodeId}' is outside caller scope.`);
    }

    const ownerId = (scope?.ownerId || issueNode?.ownerId || DEFAULT_GRAPH_OWNER).trim();
    const projectId = scope?.projectId?.trim() || issueNode?.projectId;
    const effectiveScope: GraphAccessScope = {
      ownerId,
      ...(projectId ? { projectId } : {}),
      includeUnscopedDefault: false,
    };

    const now = Date.now();
    const edges: KnowledgeEdge[] = [];

    const verifProvenance: KnowledgeProvenance[] = [
      {
        source: `verification_report:${changeSet.changeSetId}`,
        sourceType: "VERIFIER_CONFIRMATION",
        timestamp: now,
        confidence: 0.97,
        supportingEvidence: `exitCode=${report.exitCode}; testsPassed=${report.testsPassed}; buildCheckPassed=${report.buildCheckPassed}`,
      },
    ];

    // 1. ChangeSet DECISION node
    const changeSetNode = this._nodeStore.addNode({
      id: `kg_node_cs_${crypto.randomBytes(4).toString("hex")}`,
      type: "DECISION",
      canonicalName: `ChangeSet ${changeSet.changeSetId.slice(0, 8)}`,
      aliases: [changeSet.changeSetId],
      attributes: {
        changeSetId: changeSet.changeSetId,
        patchHash: changeSet.patchHash,
        approvedFiles: changeSet.approvedFiles,
        modifiedFiles: changeSet.modifiedFiles || [],
        createdFiles: changeSet.createdFiles || [],
        deletedFiles: changeSet.deletedFiles || [],
      },
      confidence: 0.96,
      importance: 4,
      createdAt: now,
      updatedAt: now,
      firstObservedAt: now,
      lastObservedAt: now,
      status: "ACTIVE",
      provenance: verifProvenance,
      sourceMemoryIds: [],
      sourceContextIds: [],
      sourceTaskIds: [changeSet.taskId],
      sourceResearchIds: [],
      ownerId,
      ...(projectId ? { projectId } : {}),
    });

    // 2. edges[0]: ISSUE -> FIXED_BY -> ChangeSet (order preserved for Phase 24 compatibility)
    const fixedEdge = this._relationshipResolver.resolveAndCreateRelationship({
      sourceNodeId: issueNodeId,
      relationType: "FIXED_BY",
      targetNodeId: changeSetNode.id,
      confidence: 0.96,
      provenance: verifProvenance,
      ownerId,
      ...(projectId ? { projectId } : {}),
    });
    edges.push(fixedEdge);

    // 3. Verification evidence DECISION node + VERIFIED_BY edges
    const verificationNode = this._nodeStore.addNode({
      id: `kg_node_verif_${crypto.randomBytes(4).toString("hex")}`,
      type: "DECISION",
      canonicalName: `Verification ${changeSet.changeSetId.slice(0, 8)}`,
      aliases: [],
      attributes: {
        changeSetId: changeSet.changeSetId,
        status: report.status || "PASSED",
        exitCode: report.exitCode,
        testsPassed: report.testsPassed,
        buildCheckPassed: report.buildCheckPassed,
        testResults: report.testResults.slice(0, 8),
      },
      confidence: 0.98,
      importance: 4,
      createdAt: now,
      updatedAt: now,
      firstObservedAt: now,
      lastObservedAt: now,
      status: "ACTIVE",
      provenance: verifProvenance,
      sourceMemoryIds: [],
      sourceContextIds: [],
      sourceTaskIds: [changeSet.taskId],
      sourceResearchIds: [],
      ownerId,
      ...(projectId ? { projectId } : {}),
    });

    edges.push(
      this._relationshipResolver.resolveAndCreateRelationship({
        sourceNodeId: issueNodeId,
        relationType: "VERIFIED_BY",
        targetNodeId: verificationNode.id,
        confidence: 0.98,
        provenance: verifProvenance,
        ownerId,
        ...(projectId ? { projectId } : {}),
      }),
    );

    edges.push(
      this._relationshipResolver.resolveAndCreateRelationship({
        sourceNodeId: changeSetNode.id,
        relationType: "VERIFIED_BY",
        targetNodeId: verificationNode.id,
        confidence: 0.98,
        provenance: verifProvenance,
        ownerId,
        ...(projectId ? { projectId } : {}),
      }),
    );

    // 4. Link ChangeSet -> AFFECTS -> CODE_FILE / CODE_SYMBOL
    const touchedFiles = Array.from(
      new Set([
        ...(changeSet.modifiedFiles || []),
        ...(changeSet.createdFiles || []),
        ...(changeSet.approvedFiles || []),
      ]),
    );
    for (const relPath of touchedFiles) {
      if (!relPath || relPath.endsWith("/*")) continue;
      const fileNode = this._findOrCreateScopedNode({
        type: "CODE_FILE",
        canonicalName: relPath.replace(/\\/g, "/"),
        scope: effectiveScope,
        importance: 3,
        confidence: 0.95,
        provenance: verifProvenance,
      });
      edges.push(
        this._relationshipResolver.resolveAndCreateRelationship({
          sourceNodeId: changeSetNode.id,
          relationType: "AFFECTS",
          targetNodeId: fileNode.id,
          confidence: 0.95,
          provenance: verifProvenance,
          ownerId,
          ...(projectId ? { projectId } : {}),
        }),
      );
    }

    for (const symName of options?.symbols || []) {
      const symNode = this._findOrCreateScopedNode({
        type: "CODE_SYMBOL",
        canonicalName: symName,
        scope: effectiveScope,
        importance: 3,
        confidence: 0.9,
        provenance: verifProvenance,
      });
      edges.push(
        this._relationshipResolver.resolveAndCreateRelationship({
          sourceNodeId: changeSetNode.id,
          relationType: "AFFECTS",
          targetNodeId: symNode.id,
          confidence: 0.9,
          provenance: verifProvenance,
          ownerId,
          ...(projectId ? { projectId } : {}),
        }),
      );
    }

    return { changeSetNode, verificationNode, edges };
  }

  /**
   * Ingests a human-confirmed architectural decision into the scoped coding KG.
   */
  public ingestArchitecturalDecision(params: {
    projectName: string;
    decisionId: string;
    title: string;
    rationale: string;
    confirmed: boolean;
    affectedFiles?: string[];
    supersedesDecisionNodeId?: string;
    scope: GraphAccessScope;
  }): { decisionNode: KnowledgeNode; edges: KnowledgeEdge[] } {
    if (!params.confirmed) {
      throw new Error(
        "UNCONFIRMED_DECISION_FORBIDDEN: Only human-confirmed architectural decisions can be committed to canonical Knowledge Graph decisions.",
      );
    }

    const ownerId = (params.scope.ownerId || DEFAULT_GRAPH_OWNER).trim();
    const projectId = (params.scope.projectId || params.projectName).trim();
    const effectiveScope: GraphAccessScope = { ownerId, projectId, includeUnscopedDefault: false };
    const now = Date.now();
    const edges: KnowledgeEdge[] = [];

    const prov: KnowledgeProvenance[] = [
      {
        source: `project_decision:${params.decisionId}`,
        sourceType: "EXPLICIT_USER",
        timestamp: now,
        confidence: 1.0,
        supportingEvidence: params.rationale,
      },
    ];

    const projNode = this._findOrCreateScopedNode({
      type: "PROJECT",
      canonicalName: params.projectName,
      scope: effectiveScope,
      importance: 4,
      confidence: 0.95,
      provenance: prov,
    });

    const decisionNode = this._nodeStore.addNode({
      id: `kg_node_dec_${crypto.randomBytes(4).toString("hex")}`,
      type: "DECISION",
      canonicalName: params.title,
      aliases: [params.decisionId],
      attributes: {
        decisionId: params.decisionId,
        rationale: params.rationale,
        confirmed: true,
      },
      confidence: 1.0,
      importance: 5,
      createdAt: now,
      updatedAt: now,
      firstObservedAt: now,
      lastObservedAt: now,
      status: "ACTIVE",
      provenance: prov,
      sourceMemoryIds: [],
      sourceContextIds: [],
      sourceTaskIds: [],
      sourceResearchIds: [],
      ownerId,
      projectId,
    });

    edges.push(
      this._relationshipResolver.resolveAndCreateRelationship({
        sourceNodeId: projNode.id,
        relationType: "DECIDED",
        targetNodeId: decisionNode.id,
        confidence: 1.0,
        provenance: prov,
        ownerId,
        projectId,
      }),
    );

    for (const fp of params.affectedFiles || []) {
      const fileNode = this._findOrCreateScopedNode({
        type: "CODE_FILE",
        canonicalName: fp.replace(/\\/g, "/"),
        scope: effectiveScope,
        importance: 3,
        confidence: 0.95,
        provenance: prov,
      });
      edges.push(
        this._relationshipResolver.resolveAndCreateRelationship({
          sourceNodeId: decisionNode.id,
          relationType: "AFFECTS",
          targetNodeId: fileNode.id,
          confidence: 0.95,
          provenance: prov,
          ownerId,
          projectId,
        }),
      );
    }

    if (params.supersedesDecisionNodeId) {
      const oldNode = this._nodeStore.getNode(params.supersedesDecisionNodeId);
      if (oldNode && isNodeAccessibleInScope(oldNode, effectiveScope)) {
        edges.push(
          this._relationshipResolver.resolveAndCreateRelationship({
            sourceNodeId: decisionNode.id,
            relationType: "SUPERSEDES",
            targetNodeId: oldNode.id,
            confidence: 0.95,
            provenance: prov,
            ownerId,
            projectId,
          }),
        );
      }
    }

    return { decisionNode, edges };
  }

  /**
   * Queries Coding Knowledge Graph nodes and edges strictly bounded to `ownerId` + `projectId`.
   */
  public queryScopedCodingContext(params: {
    queryText?: string;
    projectId: string;
    ownerId: string;
    activeFile?: string;
    maxChars?: number;
  }): ScopedCodingGraphContext {
    const ownerId = params.ownerId.trim();
    const projectId = params.projectId.trim();
    const scope: GraphAccessScope = {
      ownerId,
      projectId,
      includeUnscopedDefault: false,
    };
    const maxChars = params.maxChars ?? 1600;
    const tokens = (params.queryText || "")
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 2);
    const activeLower = params.activeFile?.toLowerCase().replace(/\\/g, "/");

    const scopedNodes = this._nodeStore
      .findByStatus("ACTIVE")
      .filter((n) => isNodeAccessibleInScope(n, scope));

    const scoredNodes = scopedNodes
      .map((n) => {
        const text = `${n.canonicalName} ${JSON.stringify(n.attributes || {})}`.toLowerCase();
        let score = n.importance || 1;
        if (activeLower && text.includes(activeLower)) score += 10;
        for (const t of tokens) {
          if (text.includes(t)) score += 3;
        }
        return { node: n, score };
      })
      .sort((a, b) => b.score - a.score || b.node.updatedAt - a.node.updatedAt)
      .slice(0, 20)
      .map((s) => s.node);

    const nodeIdSet = new Set(scoredNodes.map((n) => n.id));
    const scopedEdges: KnowledgeEdge[] = [];
    for (const node of scoredNodes) {
      for (const e of this._edgeStore.getOutgoingEdges(node.id, "ACTIVE")) {
        if (
          isEdgeAccessibleInScope(e, scope) &&
          (nodeIdSet.has(e.targetNodeId) || nodeIdSet.has(e.sourceNodeId))
        ) {
          scopedEdges.push(e);
        }
      }
    }

    const lines: string[] = [];
    for (const n of scoredNodes.slice(0, 12)) {
      lines.push(`[${n.type}] ${n.canonicalName}`);
    }
    for (const e of scopedEdges.slice(0, 12)) {
      const src = this._nodeStore.getNode(e.sourceNodeId)?.canonicalName || e.sourceNodeId;
      const tgt = this._nodeStore.getNode(e.targetNodeId)?.canonicalName || e.targetNodeId;
      lines.push(`(${src}) -[:${e.relationType}]-> (${tgt})`);
    }

    const rawSummary = lines.join("\n").slice(0, maxChars);
    const summary = outputDataFirewall.sanitizeResult(rawSummary).sanitized;

    return {
      ownerId,
      projectId,
      nodes: scoredNodes,
      edges: scopedEdges,
      summary,
    };
  }

  private _findOrCreateScopedNode(params: {
    type: KnowledgeNodeType;
    canonicalName: string;
    scope: GraphAccessScope;
    importance: number;
    confidence: number;
    attributes?: Record<string, unknown>;
    provenance: KnowledgeProvenance[];
  }): KnowledgeNode {
    const targetLower = params.canonicalName.trim().toLowerCase();
    const targetProject = normalizeGraphScopeToken(params.scope.projectId);
    const existing = this._nodeStore
      .findByCanonicalName(params.canonicalName)
      .find(
        (n) =>
          n.type === params.type &&
          n.canonicalName.trim().toLowerCase() === targetLower &&
          isNodeAccessibleInScope(n, params.scope) &&
          (!targetProject ||
            normalizeGraphScopeToken(n.projectId) === targetProject ||
            (n.type === "PROJECT" && normalizeGraphScopeToken(n.canonicalName) === targetProject)),
      );
    if (existing) {
      return existing;
    }

    const now = Date.now();
    return this._nodeStore.addNode({
      id: `kg_node_${params.type.toLowerCase()}_${crypto.randomBytes(4).toString("hex")}`,
      type: params.type,
      canonicalName: params.canonicalName,
      aliases: [],
      attributes: params.attributes || {},
      confidence: params.confidence,
      importance: params.importance,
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
      ownerId: params.scope.ownerId || DEFAULT_GRAPH_OWNER,
      ...(params.scope.projectId ? { projectId: params.scope.projectId } : {}),
    });
  }
}

export const knowledgeGraphCodingBridge = new KnowledgeGraphCodingBridge();
