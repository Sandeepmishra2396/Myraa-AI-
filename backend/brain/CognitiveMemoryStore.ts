/**
 * MYRAA — Phase 18: Adaptive Personal Brain
 * Cognitive Memory Store
 *
 * Provides atomic, thread-safe, resilient persistence for cognitive memories
 * in DATA_DIR/cognitive_memories.json and command patterns in DATA_DIR/command_patterns.json.
 * Handles TTL expiration checks, confidence/importance filtering, and frequency tracking.
 */

import * as fs from "fs";
import * as path from "path";
import crypto from "crypto";
import { dataFile } from "../server_paths.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { contentSanitizer } from "../security/ContentSanitizer.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { assertActivePersistenceSession } from "../memory/MemoryPersistenceContext.ts";
import { memoryStore } from "../memory/MemoryStore.ts";
import type {
  CognitiveMemoryMetadata,
  Confidence,
  EnhancedMemory,
  Importance,
  MemoryCategory,
  MemorySource,
} from "../memory/MemoryTypes.ts";
import type {
  CognitiveCategory,
  CognitiveMemory,
  CognitiveMemoryStatus,
  CommandPatternRecord,
  LearningSignalSource,
} from "./CognitiveTypes.ts";

const READ_ONLY_ROLES = new Set(["guest", "read_only"]);

export const SENSITIVE_COGNITIVE_KEYS_OR_CATEGORIES = new Set([
  "identity",
  "credentials",
  "behavior",
  "command_pattern",
]);

/**
 * Maps Phase 18 CognitiveCategory (and key domain) onto the canonical Phase 2 MemoryCategory
 * so sensitive behavioral/identity memories receive proper Governance / Step-Up protection.
 */
export function mapCognitiveCategoryToCanonical(
  category: CognitiveCategory | string,
  key?: string,
): MemoryCategory {
  const normKey = (key || "").trim().toLowerCase();
  if (normKey.startsWith("identity.")) return "identity";
  if (normKey.startsWith("behavior.")) return "behavior";

  switch (category) {
    case "command_pattern":
      return "behavior";
    case "correction":
      return "decision";
    case "preference":
    case "communication_style":
    case "coding_preference":
    case "workflow_preference":
    case "ui_preference":
      return "preference";
    default:
      if (category === "identity" || category === "behavior" || category === "decision") {
        return category as MemoryCategory;
      }
      return "preference";
  }
}

export function isSensitiveCognitiveRecord(category?: string, key?: string): boolean {
  const catLower = (category || "").trim().toLowerCase();
  const mapped = mapCognitiveCategoryToCanonical(catLower, key);
  return (
    SENSITIVE_COGNITIVE_KEYS_OR_CATEGORIES.has(catLower) ||
    SENSITIVE_COGNITIVE_KEYS_OR_CATEGORIES.has(mapped)
  );
}

function mapSignalToCanonicalSource(signal: LearningSignalSource): MemorySource {
  switch (signal) {
    case "explicit_correction":
    case "explicit_statement":
    case "user_feedback":
      return "user_explicit";
    case "observed_pattern":
      return "conversation_extracted";
    case "system_configured":
    default:
      return "system_generated";
  }
}

function mapNumericConfidenceToCanonical(confidence: number): Confidence {
  if (confidence >= 0.8) return "high";
  if (confidence >= 0.5) return "medium";
  return "low";
}

function mapNumericImportanceToCanonical(importance: number): Importance {
  if (importance >= 4) return "high";
  if (importance >= 2) return "medium";
  return "low";
}

function canonicalConfidenceToScore(conf?: Confidence): number {
  if (conf === "high") return 0.9;
  if (conf === "medium") return 0.7;
  return 0.4;
}

function canonicalImportanceToScore(imp?: Importance): number {
  if (imp === "high") return 4;
  if (imp === "medium") return 3;
  return 1;
}

/**
 * Projects a canonical EnhancedMemory record from memories.json into CognitiveMemory
 * if it originated from Phase 18 Brain or carries a preference key/metadata.
 */
export function canonicalMemoryToCognitive(mem: EnhancedMemory): CognitiveMemory | null {
  const meta = mem.cognitiveMeta;
  if (!meta && !(mem.category === "preference" && Boolean(mem.key))) {
    return null;
  }

  let status: CognitiveMemoryStatus = "active";
  if (meta?.status === "superseded" || (mem.status === "archived" && Boolean(meta?.supersededBy))) {
    status = "superseded";
  } else if (mem.status === "archived" || meta?.status === "archived") {
    status = "archived";
  } else if (mem.expiresAt && Date.now() > new Date(mem.expiresAt).getTime()) {
    status = "expired";
  }

  const category: CognitiveCategory = meta?.category ?? "preference";
  const key = meta?.key || mem.key || `preference.${mem.id}`;
  const value = meta?.value !== undefined ? meta.value : mem.text;
  const importance =
    typeof meta?.importance === "number" ? meta.importance : canonicalImportanceToScore(mem.importance);
  const confidence =
    typeof meta?.confidence === "number" ? meta.confidence : canonicalConfidenceToScore(mem.confidence);
  const sourceSignal: LearningSignalSource =
    meta?.sourceSignal || (mem.source === "conversation_extracted" ? "observed_pattern" : "explicit_statement");

  return {
    id: mem.id,
    category,
    key,
    value,
    text: mem.text,
    confidence,
    importance,
    sourceSignal,
    status,
    createdAt: mem.createdAt,
    updatedAt: mem.updatedAt,
    expiresAt: mem.expiresAt,
    lastUsedAt: meta?.lastUsedAt ?? mem.lastAccessedAt,
    usageCount: meta?.usageCount ?? 1,
    reinforcementCount: meta?.reinforcementCount ?? 1,
    supersededBy: meta?.supersededBy,
    rawSignal: meta?.rawSignal,
    ownerId: mem.ownerId,
    ...(mem.projectId ? { projectId: mem.projectId } : {}),
    ...(mem.memoryScope ? { memoryScope: mem.memoryScope } : {}),
  };
}

export interface CognitiveActorContext {
  userId?: string;
  sessionId?: string;
  actorRole?: string;
  isStepUpAuthenticated?: boolean;
  isAdmin?: boolean;
  isExternal?: boolean;
  projectId?: string;
  projectName?: string;
  requestedProject?: string;
  allowActiveProjectFallback?: boolean;
  projectStoreOverride?: import("../projects/ProjectStore.ts").ProjectStore;
  sessionManager?: import("../companion/SessionContextManager.ts").SessionContextManager;
  sourceChannel?: "live_voice" | "live_text" | "rest_brain_learn" | "api";
  apiKey?: string;
  llmExtractorOverride?: (
    fencedInput: string,
  ) => Promise<import("./PromptKnowledgeExtractor.ts").RawExtractedKnowledgeCandidate[]>;
  memoryManagerOverride?: Pick<import("../memory/MemoryManager.ts").MemoryManager, "load">;
  gateOverride?: Pick<import("../companion/GoverningMemoryGate.ts").GoverningMemoryGate, "requestWrite">;
}

export interface CognitiveOwnerScope {
  ownerId?: string;
  includeShared?: boolean;
}

function assertCognitiveWriteAllowed(actorId = "system"): void {
  if (emergencyStopCoordinator.isActive()) {
    securityAuditLogger.logEvent({
      eventType: "TOOL_BLOCKED",
      actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1" },
      target: { resource: "cognitive_memories.json" },
      decision: "BLOCK",
      reason: "EMERGENCY_STOP_ACTIVE: Cognitive memory write blocked during Emergency Stop.",
      riskLevel: "HIGH",
    });
    throw new Error("EMERGENCY_STOP_ACTIVE: Cognitive memory mutations are blocked during Emergency Stop.");
  }
  if (securityPolicyEngine.getMode() === "LOCKDOWN") {
    securityAuditLogger.logEvent({
      eventType: "TOOL_BLOCKED",
      actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1" },
      target: { resource: "cognitive_memories.json" },
      decision: "BLOCK",
      reason: "SECURITY_LOCKDOWN_ACTIVE: Cognitive memory write blocked during Security Lockdown.",
      riskLevel: "HIGH",
    });
    throw new Error("SECURITY_LOCKDOWN_ACTIVE: Cognitive memory mutations are blocked during Security Lockdown.");
  }
}

export class CognitiveMemoryStore {
  private _memoryFilePath: string;
  private _patternFilePath: string;
  private _isCanonicalStore: boolean;
  private _cachedMemories: CognitiveMemory[] | null = null;
  private _cachedPatterns: CommandPatternRecord[] | null = null;

  constructor(
    memoryFile = dataFile("cognitive_memories.json"),
    patternFile = dataFile("command_patterns.json")
  ) {
    this._memoryFilePath = memoryFile;
    this._patternFilePath = patternFile;
    this._isCanonicalStore =
      path.resolve(memoryFile) === path.resolve(dataFile("cognitive_memories.json"));
  }

  private _filterByOwner(
    items: CognitiveMemory[],
    ownerFilter?: string | CognitiveOwnerScope,
  ): CognitiveMemory[] {
    const ownerId = typeof ownerFilter === "string" ? ownerFilter : ownerFilter?.ownerId;
    if (!ownerId) return items;
    const includeShared = typeof ownerFilter === "object" ? Boolean(ownerFilter?.includeShared) : false;
    return items.filter((m) => {
      if (m.ownerId === ownerId) return true;
      if (includeShared && (!m.ownerId || m.ownerId === "default" || m.ownerId === "system")) {
        return true;
      }
      return false;
    });
  }

  // ── Memory Persistence ───────────────────────────────────────────────────

  /**
   * Load cognitive memories from canonical DATA_DIR/memories.json (when using the
   * default singleton store) or isolated custom backing file (for unit tests).
   * Flags expired records in memory without performing unauthenticated disk writes.
   */
  public async loadMemories(
    ownerFilter?: string | CognitiveOwnerScope,
  ): Promise<CognitiveMemory[]> {
    if (this._isCanonicalStore) {
      // Read consistently from the canonical approved store (memories.json)
      const canonical = await memoryStore.load();
      const projected: CognitiveMemory[] = [];
      for (const mem of canonical) {
        const converted = canonicalMemoryToCognitive(mem);
        if (converted) {
          projected.push(converted);
        }
      }
      this._expireMemories(projected);
      this._cachedMemories = projected;
      return this._filterByOwner(
        projected.map((m) => ({ ...m })),
        ownerFilter,
      );
    }

    if (this._cachedMemories) {
      this._expireMemories(this._cachedMemories);
      return this._filterByOwner(
        this._cachedMemories.map((m) => ({ ...m })),
        ownerFilter,
      );
    }

    try {
      if (!fs.existsSync(this._memoryFilePath)) {
        this._cachedMemories = [];
        return [];
      }

      let content = fs.readFileSync(this._memoryFilePath, "utf8");
      // Remove UTF-8 BOM if present
      if (content.charCodeAt(0) === 0xfeff) {
        content = content.slice(1);
      }

      if (!content.trim()) {
        this._cachedMemories = [];
        return [];
      }

      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        this._cachedMemories = parsed;
        this._expireMemories(this._cachedMemories);
        return this._filterByOwner(
          this._cachedMemories.map((m) => ({ ...m })),
          ownerFilter,
        );
      }
      this._cachedMemories = [];
      return [];
    } catch (err) {
      console.warn(`[CognitiveMemoryStore] Failed to parse ${this._memoryFilePath}, starting empty:`, err);
      this._cachedMemories = [];
      return [];
    }
  }

  /**
   * Governed memory proposal path (FINDING-AUD-03 + BM-AUD-04):
   * Routes cognitive proposals into the canonical memories.json schema with full
   * cognitiveMeta metadata so canonical writes and cognitive reads remain unified.
   * Never writes directly to cognitive_memories.json without human approval.
   */
  public async saveMemory(
    memory: CognitiveMemory,
    actorContext?: CognitiveActorContext,
  ): Promise<CognitiveMemory> {
    const actorId = actorContext?.userId || memory.ownerId || "local_operator";
    assertCognitiveWriteAllowed(actorId);

    if (actorContext?.actorRole && READ_ONLY_ROLES.has(actorContext.actorRole.toLowerCase())) {
      throw new Error(
        `FORBIDDEN_ROLE: Role '${actorContext.actorRole}' is not permitted to propose cognitive memory writes.`,
      );
    }

    const serializedVal = typeof memory.value === "string" ? memory.value : JSON.stringify(memory.value);
    const textRepr = memory.text || `${memory.key}: ${serializedVal}`;
    const sourceText = String((memory as any).sourceUtterance || memory.rawSignal || "");

    const { isDlpClean } = await import("../memory/SharedMemoryManager.ts");
    if (
      !isDlpClean(memory.key) ||
      !isDlpClean(textRepr) ||
      !isDlpClean(serializedVal) ||
      (sourceText && !isDlpClean(sourceText))
    ) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: actorId,
          role: (actorContext?.actorRole as any) || "standard",
          ipAddress: "127.0.0.1",
          sessionId: actorContext?.sessionId,
        },
        target: { resource: "memories.json" },
        decision: "BLOCK",
        reason: "DLP_SECRET_REJECTED: Secret/credential pattern detected in cognitive memory proposal.",
        riskLevel: "HIGH",
      });
      throw new Error("DLP_SECRET_REJECTED: Secrets or credentials cannot be stored in cognitive memory.");
    }

    const scanVal = contentSanitizer.scanForPromptInjection(`${memory.key}: ${textRepr}`, {
      source: "cognitive_memory",
      identifier: memory.id,
    });
    const scanSrc = sourceText
      ? contentSanitizer.scanForPromptInjection(sourceText, {
          source: "cognitive_memory_source",
          identifier: memory.id,
        })
      : { hasInjectionAttempt: false, matchedPatterns: [] };
    if (scanVal.hasInjectionAttempt || scanSrc.hasInjectionAttempt) {
      securityAuditLogger.logEvent({
        eventType: "PROMPT_INJECTION_DETECTED",
        actor: {
          identityId: actorId,
          role: (actorContext?.actorRole as any) || "standard",
          ipAddress: "127.0.0.1",
          sessionId: actorContext?.sessionId,
        },
        target: { resource: "memories.json" },
        decision: "BLOCK",
        reason: "PROMPT_INJECTION_BLOCKED: Injection pattern detected in cognitive memory content.",
        riskLevel: "HIGH",
      });
      throw new Error("PROMPT_INJECTION_BLOCKED: Cognitive memory content contains unsafe prompt-injection instructions.");
    }

    const canonicalCategory = mapCognitiveCategoryToCanonical(memory.category, memory.key);
    const canonicalSource = mapSignalToCanonicalSource(memory.sourceSignal);
    const cognitiveMeta: CognitiveMemoryMetadata = {
      category: memory.category,
      key: memory.key,
      value: memory.value,
      importance: Math.max(1, Math.min(5, Math.round(memory.importance || 3))),
      confidence: typeof memory.confidence === "number" ? memory.confidence : 0.7,
      sourceSignal: memory.sourceSignal,
      status: memory.status || "active",
      supersededBy: memory.supersededBy,
      lastUsedAt: memory.lastUsedAt,
      usageCount: memory.usageCount ?? 1,
      reinforcementCount: memory.reinforcementCount ?? 1,
      rawSignal: memory.rawSignal,
    };

    let existingCanonical: EnhancedMemory | undefined;
    if (this._isCanonicalStore && memory.id) {
      const allCanonical = await memoryStore.load();
      existingCanonical = allCanonical.find((m) => m.id === memory.id);
    }

    const resolvedProjectId =
      typeof actorContext?.projectId === "string" && actorContext.projectId.trim()
        ? actorContext.projectId.trim()
        : typeof memory.projectId === "string" && memory.projectId.trim()
          ? memory.projectId.trim()
          : undefined;
    const resolvedScope =
      resolvedProjectId ? "project" : memory.memoryScope;

    const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
    const proposal = existingCanonical
      ? await governingMemoryGate.requestWrite({
          action: "UPDATE",
          proposedMemory: {
            id: existingCanonical.id,
            category: existingCanonical.category,
            key: memory.key,
            text: textRepr,
            importance: mapNumericImportanceToCanonical(cognitiveMeta.importance),
            confidence: mapNumericConfidenceToCanonical(cognitiveMeta.confidence),
            expiresAt: memory.expiresAt,
            ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
            ...(resolvedScope ? { memoryScope: resolvedScope } : {}),
            cognitiveMeta,
          },
          reason: `Governed cognitive memory update for key '${memory.key}'`,
          confidence: cognitiveMeta.confidence,
          source: canonicalSource,
          userId: actorId,
          actorRole: actorContext?.actorRole,
          provenance: `cognitive_memory:${memory.id}`,
          sessionId: actorContext?.sessionId,
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          ...(resolvedScope ? { memoryScope: resolvedScope } : {}),
          expectedVersion: existingCanonical.version ?? 1,
          isStepUpAuthenticated: Boolean(actorContext?.isStepUpAuthenticated),
        })
      : await governingMemoryGate.requestWrite({
          action: "CREATE",
          proposedMemory: {
            id: memory.id,
            category: canonicalCategory,
            key: memory.key,
            text: textRepr,
            importance: mapNumericImportanceToCanonical(cognitiveMeta.importance),
            confidence: mapNumericConfidenceToCanonical(cognitiveMeta.confidence),
            source: canonicalSource,
            expiresAt: memory.expiresAt,
            ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
            ...(resolvedScope ? { memoryScope: resolvedScope } : {}),
            cognitiveMeta,
          },
          reason: `Governed cognitive memory proposal for key '${memory.key}'`,
          confidence: cognitiveMeta.confidence,
          source: canonicalSource,
          userId: actorId,
          actorRole: actorContext?.actorRole,
          provenance: `cognitive_memory:${memory.id}`,
          sessionId: actorContext?.sessionId,
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          ...(resolvedScope ? { memoryScope: resolvedScope } : {}),
          isStepUpAuthenticated: Boolean(actorContext?.isStepUpAuthenticated),
        });

    const updatedMemory: CognitiveMemory = {
      ...memory,
      ownerId: actorId,
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      ...(resolvedScope ? { memoryScope: resolvedScope } : {}),
      updatedAt: new Date().toISOString(),
    };
    (updatedMemory as any).pendingApproval = proposal.approved !== true;
    (updatedMemory as any).governanceRequestId = proposal.id;
    return updatedMemory;
  }

  /**
   * Fetch a single memory by ID.
   */
  public async getMemory(
    id: string,
    ownerFilter?: string | CognitiveOwnerScope,
  ): Promise<CognitiveMemory | null> {
    const list = await this.loadMemories(ownerFilter);
    const match = list.find((m) => m.id === id);
    return match ? { ...match } : null;
  }

  /**
   * Fetch active memory by exact dot-key.
   */
  public async getActiveMemoryByKey(
    key: string,
    ownerFilter?: string | CognitiveOwnerScope,
  ): Promise<CognitiveMemory | null> {
    const list = await this.loadMemories(ownerFilter);
    const match = list.find((m) => m.key === key && m.status === "active");
    return match ? { ...match } : null;
  }

  /**
   * Get all active memories, optionally filtered by category, minConfidence, and owner.
   */
  public async getActiveMemories(
    category?: CognitiveCategory,
    minConfidence = 0.5,
    ownerFilter?: string | CognitiveOwnerScope,
  ): Promise<CognitiveMemory[]> {
    const list = await this.loadMemories(ownerFilter);
    return list.filter((m) => {
      if (m.status !== "active") return false;
      if (category && m.category !== category) return false;
      if (m.confidence < minConfidence) return false;
      return true;
    });
  }

  /**
   * List memories with arbitrary filters including optional owner scoping.
   */
  public async listMemories(filter?: {
    category?: CognitiveCategory;
    status?: CognitiveMemoryStatus;
    minConfidence?: number;
    ownerId?: string;
    includeShared?: boolean;
  }): Promise<CognitiveMemory[]> {
    const ownerScope = filter?.ownerId
      ? { ownerId: filter.ownerId, includeShared: filter.includeShared }
      : undefined;
    const list = await this.loadMemories(ownerScope);
    return list.filter((m) => {
      if (filter?.category && m.category !== filter.category) return false;
      if (filter?.status && m.status !== filter.status) return false;
      if (typeof filter?.minConfidence === "number" && m.confidence < filter.minConfidence) return false;
      return true;
    });
  }

  /**
   * Record usage of a memory in RAM cache only (no unauthenticated disk writes).
   */
  public async recordUsage(id: string): Promise<void> {
    const list = await this.loadMemories();
    const item = list.find((m) => m.id === id);
    if (item && item.status === "active") {
      item.usageCount = (item.usageCount || 0) + 1;
      item.lastUsedAt = new Date().toISOString();
      item.updatedAt = new Date().toISOString();
    }
  }

  /**
   * Proposes superseding a memory via GoverningMemoryGate (never writes disk directly).
   * Preserves real canonical category, version, ownership, and step-up context.
   */
  public async supersedeMemory(
    oldId: string,
    newId: string,
    reason: string,
    actorContext?: CognitiveActorContext,
  ): Promise<void> {
    const actorId = actorContext?.userId || "local_operator";
    assertCognitiveWriteAllowed(actorId);

    if (actorContext?.actorRole && READ_ONLY_ROLES.has(actorContext.actorRole.toLowerCase())) {
      throw new Error(
        `FORBIDDEN_ROLE: Role '${actorContext.actorRole}' is not permitted to supersede cognitive memory.`,
      );
    }

    const oldItem = await this.getMemory(oldId);
    if (!oldItem) return;

    let canonicalRecord: EnhancedMemory | undefined;
    if (this._isCanonicalStore) {
      const allCanonical = await memoryStore.load();
      canonicalRecord = allCanonical.find((m) => m.id === oldId);
    }

    const ownerId = canonicalRecord?.ownerId || oldItem.ownerId;
    if (
      actorContext?.userId &&
      !actorContext.isAdmin &&
      ownerId &&
      ownerId !== "default" &&
      ownerId !== "system" &&
      ownerId !== actorContext.userId
    ) {
      throw new Error(`UNAUTHORIZED_ACTOR: Actor '${actorId}' cannot supersede memory owned by '${ownerId}'.`);
    }

    const canonicalCategory =
      canonicalRecord?.category || mapCognitiveCategoryToCanonical(oldItem.category, oldItem.key);

    const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
    await governingMemoryGate.requestWrite({
      action: "ARCHIVE",
      proposedMemory: {
        id: oldId,
        category: canonicalCategory,
        key: oldItem.key,
        text: `${oldItem.key}: superseded by ${newId} (${reason})`,
        status: "archived",
        cognitiveMeta: {
          category: oldItem.category,
          key: oldItem.key,
          value: oldItem.value,
          importance: oldItem.importance,
          confidence: oldItem.confidence,
          sourceSignal: oldItem.sourceSignal,
          status: "superseded",
          supersededBy: newId,
        },
      },
      reason: `Supersede cognitive memory '${oldId}' with '${newId}': ${reason}`,
      confidence: 0.85,
      source: "system_generated",
      userId: actorId,
      actorRole: actorContext?.actorRole,
      provenance: `cognitive_supersede:${oldId}`,
      sessionId: actorContext?.sessionId,
      expectedVersion: canonicalRecord?.version ?? 1,
      isStepUpAuthenticated: Boolean(actorContext?.isStepUpAuthenticated),
    });
  }

  /**
   * Proposes permanent deletion via GoverningMemoryGate (FINDING-AUD-03 + BM-AUD-04).
   * Never deletes directly without human governance approval.
   */
  public async deleteMemory(
    id: string,
    actorContext?: CognitiveActorContext,
  ): Promise<boolean> {
    const actorId = actorContext?.userId || "local_operator";
    assertCognitiveWriteAllowed(actorId);

    if (actorContext?.actorRole && READ_ONLY_ROLES.has(actorContext.actorRole.toLowerCase())) {
      throw new Error(
        `FORBIDDEN_ROLE: Role '${actorContext.actorRole}' is not permitted to delete cognitive memory.`,
      );
    }

    const existing = await this.getMemory(id);
    if (!existing) {
      return false;
    }

    let canonicalRecord: EnhancedMemory | undefined;
    if (this._isCanonicalStore) {
      const allCanonical = await memoryStore.load();
      canonicalRecord = allCanonical.find((m) => m.id === id);
    }

    const ownerId = canonicalRecord?.ownerId || existing.ownerId;
    if (
      actorContext?.userId &&
      !actorContext.isAdmin &&
      ownerId &&
      ownerId !== "default" &&
      ownerId !== "system" &&
      ownerId !== actorContext.userId
    ) {
      throw new Error(`UNAUTHORIZED_ACTOR: Actor '${actorId}' cannot delete memory owned by '${ownerId}'.`);
    }

    const canonicalCategory =
      canonicalRecord?.category || mapCognitiveCategoryToCanonical(existing.category, existing.key);

    const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
    await governingMemoryGate.requestWrite({
      action: "DELETE",
      proposedMemory: {
        id,
        category: canonicalCategory,
        key: existing.key,
        text: `${existing.key}: ${typeof existing.value === "string" ? existing.value : JSON.stringify(existing.value)}`,
      },
      reason: `Governed cognitive memory deletion for '${id}'`,
      confidence: 0.85,
      source: "user_explicit",
      userId: actorId,
      actorRole: actorContext?.actorRole,
      provenance: `cognitive_delete:${id}`,
      sessionId: actorContext?.sessionId,
      expectedVersion: canonicalRecord?.version ?? 1,
      isStepUpAuthenticated: Boolean(actorContext?.isStepUpAuthenticated),
    });
    return true;
  }

  /**
   * Direct disk clear is blocked outside an active verified persistence session.
   */
  public async clear(): Promise<void> {
    assertActivePersistenceSession();
    this._cachedMemories = [];
    await this._persistMemories([]);
  }

  // ── Command Pattern Frequency Tracking ────────────────────────────────────

  /**
   * Load all command patterns.
   */
  public async loadPatterns(): Promise<CommandPatternRecord[]> {
    if (this._cachedPatterns) {
      return [...this._cachedPatterns];
    }

    try {
      if (!fs.existsSync(this._patternFilePath)) {
        this._cachedPatterns = [];
        return [];
      }

      let content = fs.readFileSync(this._patternFilePath, "utf8");
      if (content.charCodeAt(0) === 0xfeff) {
        content = content.slice(1);
      }
      if (!content.trim()) {
        this._cachedPatterns = [];
        return [];
      }

      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        this._cachedPatterns = parsed;
        return [...this._cachedPatterns];
      }
      this._cachedPatterns = [];
      return [];
    } catch {
      this._cachedPatterns = [];
      return [];
    }
  }

  /**
   * Records a command execution and updates its pattern frequency.
   */
  public async recordCommandPattern(
    toolName: string,
    target: string,
    contextHints?: Record<string, any>,
    ownerId?: string,
  ): Promise<CommandPatternRecord> {
    const safeTool = outputDataFirewall.sanitizeResult(toolName, { toolName: "recordCommandPattern" }).sanitized;
    const safeTarget = outputDataFirewall.sanitizeResult(target, { toolName: "recordCommandPattern" }).sanitized;
    const safeHints = contextHints
      ? outputDataFirewall.sanitizeResult(contextHints, { toolName: "recordCommandPattern" }).sanitized
      : undefined;
    const normalizedOwner = ownerId?.trim() || undefined;

    const patterns = await this.loadPatterns();
    const baseKey = `${safeTool}:${safeTarget.toLowerCase().trim()}`;
    const patternKey = normalizedOwner ? `${normalizedOwner}:${baseKey}` : baseKey;
    const now = new Date().toISOString();

    const existingIdx = patterns.findIndex((p) => p.patternKey === patternKey);
    let record: CommandPatternRecord;

    if (existingIdx >= 0) {
      record = {
        ...patterns[existingIdx],
        frequency: patterns[existingIdx].frequency + 1,
        lastExecutedAt: now,
        ownerId: normalizedOwner ?? patterns[existingIdx].ownerId,
        contextHints: {
          ...(patterns[existingIdx].contextHints || {}),
          ...(safeHints || {}),
        },
      };
      patterns[existingIdx] = record;
    } else {
      record = {
        patternKey,
        toolName: safeTool,
        target: safeTarget,
        frequency: 1,
        firstSeenAt: now,
        lastExecutedAt: now,
        contextHints: safeHints,
        ...(normalizedOwner ? { ownerId: normalizedOwner } : {}),
      };
      patterns.push(record);
    }

    this._cachedPatterns = patterns;
    await this._persistPatterns(patterns);
    return { ...record };
  }

  /**
   * Retrieves frequently used command patterns (frequency >= minFrequency).
   * Supports optional owner scoping + output sanitization.
   */
  public async getFrequentCommandPatterns(
    minFrequency = 3,
    ownerScope?: CognitiveOwnerScope,
  ): Promise<CommandPatternRecord[]> {
    const patterns = await this.loadPatterns();
    const ownerId = ownerScope?.ownerId;
    const includeShared = Boolean(ownerScope?.includeShared);
    const filtered = patterns
      .filter((p) => p.frequency >= minFrequency)
      .filter((p) => {
        if (!ownerId) return true;
        if (p.ownerId === ownerId) return true;
        if (includeShared && (!p.ownerId || p.ownerId === "default" || p.ownerId === "system")) {
          return true;
        }
        return false;
      })
      .sort((a, b) => b.frequency - a.frequency);
    return filtered.map((p) => ({
      ...p,
      patternKey: outputDataFirewall.sanitizeResult(p.patternKey).sanitized,
      toolName: outputDataFirewall.sanitizeResult(p.toolName).sanitized,
      target: outputDataFirewall.sanitizeResult(p.target).sanitized,
      ...(p.contextHints
        ? {
            contextHints: outputDataFirewall.sanitizeResult(p.contextHints, {
              toolName: "getFrequentCommandPatterns",
            }).sanitized,
          }
        : {}),
    }));
  }

  /**
   * Clears command patterns.
   */
  public async clearCommandPatterns(): Promise<void> {
    this._cachedPatterns = [];
    await this._persistPatterns([]);
  }

  // ── Internal Helpers ─────────────────────────────────────────────────────

  /**
   * Flags expired memories in-place and returns number of newly expired items.
   */
  private _expireMemories(memories: CognitiveMemory[]): number {
    const now = Date.now();
    let count = 0;
    for (const m of memories) {
      if (m.status === "active" && m.expiresAt) {
        const exp = new Date(m.expiresAt).getTime();
        if (now > exp) {
          m.status = "expired";
          m.updatedAt = new Date().toISOString();
          count++;
        }
      }
    }
    return count;
  }

  /**
   * Atomic file write for memories — strictly requires an active verified
   * persistence session (FINDING-AUD-03).
   */
  private async _persistMemories(memories: CognitiveMemory[]): Promise<void> {
    assertActivePersistenceSession();
    const dir = path.dirname(this._memoryFilePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {}

    const tmpFile = `${this._memoryFilePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    const json = JSON.stringify(memories, null, 2);
    fs.writeFileSync(tmpFile, json, "utf8");
    try {
      fs.renameSync(tmpFile, this._memoryFilePath);
    } catch {
      // Windows file lock fallback: copy and unlink
      fs.copyFileSync(tmpFile, this._memoryFilePath);
      try {
        fs.unlinkSync(tmpFile);
      } catch {}
    }
  }

  /**
   * Atomic file write for command patterns.
   */
  private async _persistPatterns(patterns: CommandPatternRecord[]): Promise<void> {
    const dir = path.dirname(this._patternFilePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {}

    const tmpFile = `${this._patternFilePath}.${Date.now()}.tmp`;
    const json = JSON.stringify(patterns, null, 2);
    fs.writeFileSync(tmpFile, json, "utf8");
    try {
      fs.renameSync(tmpFile, this._patternFilePath);
    } catch {
      fs.copyFileSync(tmpFile, this._patternFilePath);
      try {
        fs.unlinkSync(tmpFile);
      } catch {}
    }
  }
}

export const cognitiveMemoryStore = new CognitiveMemoryStore();
