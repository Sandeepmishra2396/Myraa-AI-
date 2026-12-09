/**
 * MYRAA — GoverningMemoryGate (Stage 10 Phase 1 & 2)
 *
 * Mandatory security checkpoint for all permanent memory writes (Tier 2).
 * Enforces user sovereignty, cryptographic payload binding, single-use tokens,
 * actor identity binding, step-up challenges, and persistence authorization proofs.
 *
 * Security Invariants:
 *  1. Default policy is strictly "always_ask"
 *  2. No AI-generated proposal can approve itself
 *  3. Ephemeral single-use approval token bound to SHA-256 payloadHash
 *  4. Constant-time timingSafeEqual comparison prevents timing side-channels
 *  5. Expired requests (> 24h) cannot be approved
 *  6. Idempotent double-approval (no duplicate memory creation)
 *  7. Full audit trail via SecurityAuditLogger
 *  8. Cryptographic GovernanceProof minted on approved writes for Tier 3 persistence
 *  9. Bounded RAM proposal queue (max 500 entries) prevents denial-of-service
 */

import crypto from "crypto";
import type { MemoryManager } from "../memory/MemoryManager.ts";
import type {
  EnhancedMemory,
  MemoryRelationships,
  MemoryScope,
  MemorySource,
  MemoryVerificationStatus,
} from "../memory/MemoryTypes.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { contentSanitizer } from "../security/ContentSanitizer.ts";
import {
  claimGovernanceProofSigner,
  computeCanonicalPayloadHash,
} from "./GoverningMemorySecret.ts";
import {
  ApprovalQueueStore,
  type ApprovalQueuePersistenceHealth,
  type PersistedQueueEntry,
  type PersistedRequestMeta,
} from "./ApprovalQueueStore.ts";
import type {
  MemoryApprovalContext,
  MemoryWriteAction,
  MemoryWriteLifecycleStatus,
  MemoryWritePolicy,
  MemoryWriteRequest,
  PublicMemoryWriteRequest,
  GovernanceProof,
  GovernanceProofPayload,
} from "./GoverningMemoryTypes.ts";

// Module-private signing capability claimed once at module initialization (FINDING-AUD-02).
// NEVER exported or exposed outside GoverningMemoryGate.
const _signGovernanceProof = claimGovernanceProofSigner();

const MAX_PENDING_PROPOSALS = 500;
const MAX_TERMINAL_HISTORY = 500;
const SENSITIVE_CATEGORIES = new Set(["identity", "credentials", "behavior", "command_pattern"]);
const READ_ONLY_ROLES = new Set(["guest", "read_only"]);

export interface GoverningMemoryGateOptions {
  /** Path to durable encrypted queue file. Omit in isolated unit tests for RAM-only mode. */
  queueFilePath?: string;
  /** Optional secret override for queue store encryption (primarily for testing). */
  queueSecret?: string;
  /** Explicit store instance override. */
  queueStore?: ApprovalQueueStore;
}

export class GoverningMemoryGate {
  private static _instance: GoverningMemoryGate;
  private readonly _instanceBootId = crypto.randomUUID();
  private _policy: MemoryWritePolicy = "always_ask";
  private _requests: Map<string, MemoryWriteRequest> = new Map();
  private _requestMeta: Map<string, PersistedRequestMeta> = new Map();
  private _inFlightProposals: Map<string, Promise<MemoryWriteRequest>> = new Map();
  private _memoryManager?: MemoryManager;
  private _queueStore?: ApprovalQueueStore;

  constructor(customMemoryManager?: MemoryManager, options?: GoverningMemoryGateOptions) {
    if (customMemoryManager) {
      this._memoryManager = customMemoryManager;
    }
    if (options?.queueStore) {
      this._queueStore = options.queueStore;
    } else if (options?.queueFilePath) {
      this._queueStore = new ApprovalQueueStore(options.queueFilePath, options.queueSecret);
    }
    if (this._queueStore) {
      this._hydrateFromDisk();
    }
  }

  static getInstance(): GoverningMemoryGate {
    if (!GoverningMemoryGate._instance) {
      GoverningMemoryGate._instance = new GoverningMemoryGate(undefined, {
        queueStore: new ApprovalQueueStore(),
      });
    }
    return GoverningMemoryGate._instance;
  }

  getPersistenceHealth(): ApprovalQueuePersistenceHealth {
    if (!this._queueStore) {
      return {
        durable: false,
        healthy: true,
        lastRecoveredFromBackup: false,
        recoveredCount: 0,
        skippedCorruptEntries: 0,
        quarantinedFiles: [],
        sequence: 0,
      };
    }
    return this._queueStore.getHealth();
  }

  private _hydrateFromDisk(): void {
    if (!this._queueStore) return;
    const recovered = this._queueStore.loadSync();
    for (const entry of recovered) {
      const req = { ...entry.request };
      // Normalize status deterministically; NEVER auto-approve any non-approved recovered item
      if (req.approved !== true && req.approved !== false) {
        req.approved = undefined;
        if (new Date(req.expiresAt).getTime() < Date.now()) {
          req.approved = false;
          req.status = "expired";
          req.expiredAt = req.expiredAt || new Date().toISOString();
          req.oneTimeToken = "";
        } else {
          req.status = "pending_approval";
        }
      } else if (req.approved === true) {
        req.status = "approved";
        req.oneTimeToken = "";
      } else if (!req.status || req.status === "pending_approval") {
        req.status = req.cancelledAt ? "cancelled" : req.expiredAt ? "expired" : "rejected";
        req.oneTimeToken = "";
      }

      this._requests.set(req.id, req);
      this._requestMeta.set(req.id, {
        ...(entry.meta || {}),
        originBootId: entry.meta?.originBootId || "prior_boot",
      });
    }
  }

  private _pruneTerminalHistory(): void {
    const terminalIds: string[] = [];
    for (const [id, req] of this._requests.entries()) {
      if (req.approved !== undefined) {
        terminalIds.push(id);
      }
    }
    if (terminalIds.length <= MAX_TERMINAL_HISTORY) return;
    const excess = terminalIds.length - MAX_TERMINAL_HISTORY;
    for (let i = 0; i < excess; i++) {
      this._requests.delete(terminalIds[i]);
      this._requestMeta.delete(terminalIds[i]);
    }
  }

  private _persistQueue(): void {
    if (!this._queueStore) return;
    this._pruneTerminalHistory();
    const snapshot: PersistedQueueEntry[] = [];
    for (const [id, req] of this._requests.entries()) {
      const cleanReq: MemoryWriteRequest = { ...req };
      delete (cleanReq as any)._processing;
      snapshot.push({
        request: cleanReq,
        meta: this._requestMeta.get(id),
      });
    }
    this._queueStore.saveSync(snapshot);
  }

  private _countActivePending(): number {
    let count = 0;
    for (const req of this._requests.values()) {
      if (req.approved === undefined) count++;
    }
    return count;
  }

  /**
   * Replace MemoryManager instance (for unit testing mocks).
   */
  setMemoryManager(mm: MemoryManager): void {
    this._memoryManager = mm;
  }

  private _approvedListeners = new Set<
    (saved: EnhancedMemory, request: MemoryWriteRequest) => void | Promise<void>
  >();

  /**
   * Registers a post-commit listener triggered strictly AFTER a governed write is
   * approved and durably committed to canonical storage.
   */
  public onApprovedCommit(
    listener: (saved: EnhancedMemory, request: MemoryWriteRequest) => void | Promise<void>,
  ): () => void {
    this._approvedListeners.add(listener);
    return () => {
      this._approvedListeners.delete(listener);
    };
  }

  private async _notifyApprovedCommit(saved: EnhancedMemory, request: MemoryWriteRequest): Promise<void> {
    for (const listener of this._approvedListeners) {
      try {
        await listener(saved, request);
      } catch {
        /* listener failure must never abort committed governance */
      }
    }
  }

  getPolicy(): MemoryWritePolicy {
    return this._policy;
  }

  /**
   * FINDING-AUD-05: Protect setPolicy() with trusted admin authorization.
   * Relaxing from "always_ask" to "auto_approve_high_confidence" also requires
   * verified step-up authentication.
   */
  setPolicy(policy: MemoryWritePolicy, adminContext?: MemoryApprovalContext): void {
    this._assertSystemActive(adminContext?.actorId || "unknown", "setPolicy");

    if (!adminContext || !adminContext.actorId || adminContext.role !== "admin") {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: adminContext?.actorId || "unknown",
          role: adminContext?.role || "guest",
          ipAddress: adminContext?.ipAddress || "127.0.0.1",
          sessionId: adminContext?.sessionId,
        },
        target: { resource: "memory_governance_policy" },
        decision: "BLOCK",
        reason: `UNAUTHORIZED_POLICY_CHANGE: Only authenticated admin actors may change memory governance policy to '${policy}'.`,
        riskLevel: "CRITICAL",
        metadata: { requestedPolicy: policy },
      });
      throw new Error(
        "UNAUTHORIZED_POLICY_CHANGE: Changing memory governance policy requires authenticated admin authorization.",
      );
    }

    if (policy === "auto_approve_high_confidence" && !adminContext.isStepUpAuthenticated) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: adminContext.actorId,
          role: adminContext.role,
          ipAddress: adminContext.ipAddress || "127.0.0.1",
          sessionId: adminContext.sessionId,
        },
        target: { resource: "memory_governance_policy" },
        decision: "BLOCK",
        reason: "STEP_UP_REQUIRED: Enabling auto_approve_high_confidence requires step-up authentication.",
        riskLevel: "HIGH",
        metadata: { requestedPolicy: policy },
      });
      throw new Error(
        "STEP_UP_REQUIRED: Enabling auto_approve_high_confidence requires admin step-up authentication.",
      );
    }

    const previous = this._policy;
    this._policy = policy;
    securityAuditLogger.logEvent({
      eventType: "TOOL_CONFIRMED",
      actor: {
        identityId: adminContext.actorId,
        role: adminContext.role,
        ipAddress: adminContext.ipAddress || "127.0.0.1",
        sessionId: adminContext.sessionId,
      },
      target: { resource: "memory_governance_policy" },
      decision: "ALLOW",
      reason: `MEMORY_POLICY_CHANGED: Policy changed from '${previous}' to '${policy}' by admin '${adminContext.actorId}'.`,
      riskLevel: policy === "auto_approve_high_confidence" ? "HIGH" : "LOW",
      metadata: { previousPolicy: previous, newPolicy: policy },
    });
  }

  private _assertSystemActive(actorId: string, operation: string): void {
    if (emergencyStopCoordinator.isActive()) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1" },
        target: { resource: "memories.json" },
        decision: "BLOCK",
        reason: `EMERGENCY_STOP_ACTIVE: Memory governance '${operation}' blocked during Emergency Stop.`,
        riskLevel: "HIGH",
      });
      throw new Error(
        `EMERGENCY_STOP_ACTIVE: Memory governance '${operation}' is blocked while Emergency Stop is active.`,
      );
    }

    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1" },
        target: { resource: "memories.json" },
        decision: "BLOCK",
        reason: `SECURITY_LOCKDOWN_ACTIVE: Memory governance '${operation}' blocked during Security Lockdown.`,
        riskLevel: "HIGH",
      });
      throw new Error(
        `SECURITY_LOCKDOWN_ACTIVE: Memory governance '${operation}' is blocked while Security Lockdown is active.`,
      );
    }
  }

  private _assertActorCanMutate(
    request: MemoryWriteRequest,
    context: MemoryApprovalContext | undefined,
    operation: "approve" | "reject" | "cancel",
  ): MemoryApprovalContext {
    if (!context || !context.actorId || typeof context.actorId !== "string" || !context.role) {
      throw new Error(
        `MISSING_APPROVAL_CONTEXT: Authenticated MemoryApprovalContext is required to ${operation} memory write requests.`,
      );
    }

    const normalizedActorId = context.actorId.trim().toLowerCase();
    const AI_ACTORS = new Set([
      "ai",
      "myraa",
      "llm",
      "model",
      "assistant",
      "autonomous_agent",
      "server_memory",
      "memory_extractor",
      "conversation_extractor",
    ]);
    if (
      AI_ACTORS.has(normalizedActorId) ||
      normalizedActorId.startsWith("ai:") ||
      normalizedActorId.startsWith("llm:") ||
      normalizedActorId.startsWith("agent:")
    ) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: context.actorId,
          role: context.role,
          ipAddress: context.ipAddress || "127.0.0.1",
          sessionId: context.sessionId,
        },
        target: { resource: "memories.json" },
        decision: "BLOCK",
        reason: `UNAUTHORIZED_AI_SELF_APPROVAL: Non-human actor '${context.actorId}' cannot ${operation} memory write request '${request.id}'.`,
        riskLevel: "CRITICAL",
        metadata: { requestId: request.id, operation },
      });
      throw new Error(
        `UNAUTHORIZED_AI_SELF_APPROVAL: Autonomous or AI actor '${context.actorId}' is not permitted to ${operation} memory write requests.`,
      );
    }

    // RBAC check: guest and read_only roles may never approve or reject memory mutations
    if (READ_ONLY_ROLES.has(String(context.role).toLowerCase())) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: context.actorId,
          role: context.role,
          ipAddress: context.ipAddress || "127.0.0.1",
          sessionId: context.sessionId,
        },
        target: { resource: "memories.json" },
        decision: "BLOCK",
        reason: `FORBIDDEN_ROLE: Role '${context.role}' cannot ${operation} memory write request '${request.id}'.`,
        riskLevel: "HIGH",
        metadata: { requestId: request.id, operation },
      });
      throw new Error(
        `FORBIDDEN_ROLE: Role '${context.role}' is not permitted to ${operation} memory write requests.`,
      );
    }

    // Strict actor ownership check — NO local_operator wildcard bypass (FINDING-AUD-05)
    const isSystemOwnedAdminAction = request.userId === "system" && context.role === "admin";
    if (request.userId && request.userId !== context.actorId && !isSystemOwnedAdminAction) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: context.actorId,
          role: context.role,
          ipAddress: context.ipAddress || "127.0.0.1",
          sessionId: context.sessionId,
        },
        target: { resource: "memories.json" },
        decision: "BLOCK",
        reason: `UNAUTHORIZED_ACTOR: Actor '${context.actorId}' cannot ${operation} request owned by '${request.userId}'.`,
        riskLevel: "HIGH",
        metadata: { requestId: request.id, operation },
      });
      throw new Error(
        `UNAUTHORIZED_ACTOR: Actor '${context.actorId}' is not authorized to ${operation} this request.`,
      );
    }

    // Strict session binding check when proposal was bound to a sessionId in the current boot/instance
    const meta = this._requestMeta.get(request.id);
    const sameBoot = !meta?.originBootId || meta.originBootId === this._instanceBootId;
    if (sameBoot && meta?.sessionId && context.sessionId !== meta.sessionId) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: context.actorId,
          role: context.role,
          ipAddress: context.ipAddress || "127.0.0.1",
          sessionId: context.sessionId,
        },
        target: { resource: "memories.json" },
        decision: "BLOCK",
        reason: `UNAUTHORIZED_SESSION: Cross-session ${operation} blocked for request '${request.id}'.`,
        riskLevel: "HIGH",
        metadata: { requestId: request.id, operation },
      });
      throw new Error(
        `UNAUTHORIZED_SESSION: Cross-session ${operation} is forbidden for request '${request.id}'.`,
      );
    }

    return context;
  }

  private async _loadExistingTargetAndSource(
    action: MemoryWriteAction,
    proposedMemory: Partial<EnhancedMemory>,
  ): Promise<{ target?: EnhancedMemory; source?: EnhancedMemory }> {
    if (!["UPDATE", "DELETE", "ARCHIVE", "MERGE"].includes(action)) {
      return {};
    }
    const targetId = proposedMemory?.id;
    const mergeSourceId = action === "MERGE" ? (proposedMemory as any)?.mergeSourceId : undefined;
    if (!targetId && !mergeSourceId) {
      return {};
    }
    try {
      const { approvedMemoryPersistenceAdapter } = await import(
        "../memory/ApprovedMemoryPersistenceAdapter.ts"
      );
      const { memoryStore } = await import("../memory/MemoryStore.ts");
      const activeStore = (approvedMemoryPersistenceAdapter as any)?.store || memoryStore;
      const all: EnhancedMemory[] = this._memoryManager
        ? await this._memoryManager.load()
        : await activeStore.load();
      return {
        target: targetId ? all.find((m: any) => m.id === targetId) : undefined,
        source: mergeSourceId ? all.find((m: any) => m.id === mergeSourceId) : undefined,
      };
    } catch {
      return {};
    }
  }

  private async _resolveEffectiveCategory(
    action: MemoryWriteAction,
    proposedMemory: Partial<EnhancedMemory>,
    loaded?: { target?: EnhancedMemory; source?: EnhancedMemory },
  ): Promise<string | undefined> {
    const proposedCat = (proposedMemory as any)?.category
      ? String((proposedMemory as any).category).toLowerCase()
      : undefined;
    const proposedCogCat = (proposedMemory as any)?.cognitiveMeta?.category
      ? String((proposedMemory as any).cognitiveMeta.category).toLowerCase()
      : undefined;

    if (
      action === "UPDATE" ||
      action === "DELETE" ||
      action === "ARCHIVE" ||
      action === "MERGE"
    ) {
      const { target, source } = loaded ?? (await this._loadExistingTargetAndSource(action, proposedMemory));
      const existingCats = [
        target?.category ? String(target.category).toLowerCase() : undefined,
        target?.cognitiveMeta?.category ? String(target.cognitiveMeta.category).toLowerCase() : undefined,
        source?.category ? String(source.category).toLowerCase() : undefined,
        source?.cognitiveMeta?.category ? String(source.cognitiveMeta.category).toLowerCase() : undefined,
      ].filter((c): c is string => Boolean(c));

      for (const cat of existingCats) {
        if (SENSITIVE_CATEGORIES.has(cat)) return cat;
      }
      if (proposedCat && SENSITIVE_CATEGORIES.has(proposedCat)) return proposedCat;
      if (proposedCogCat && SENSITIVE_CATEGORIES.has(proposedCogCat)) return proposedCogCat;
      return proposedCat || existingCats[0];
    }

    if (proposedCat && SENSITIVE_CATEGORIES.has(proposedCat)) return proposedCat;
    if (proposedCogCat && SENSITIVE_CATEGORIES.has(proposedCogCat)) return proposedCogCat;
    return proposedCat;
  }

  private _screenMemoryContent(
    proposedMemory: Partial<EnhancedMemory> | undefined,
    actorId: string,
    sessionId?: string,
    provenance?: string,
  ): void {
    if (!proposedMemory) return;
    const fieldsToInspect = [
      { name: "text", value: proposedMemory.text },
      { name: "key", value: proposedMemory.key },
      { name: "cognitiveMeta.key", value: proposedMemory.cognitiveMeta?.key },
      { name: "cognitiveMeta.rawSignal", value: proposedMemory.cognitiveMeta?.rawSignal },
      {
        name: "cognitiveMeta.value",
        value:
          proposedMemory.cognitiveMeta?.value !== undefined
            ? typeof proposedMemory.cognitiveMeta.value === "string"
              ? proposedMemory.cognitiveMeta.value
              : JSON.stringify(proposedMemory.cognitiveMeta.value)
            : undefined,
      },
    ];
    for (const field of fieldsToInspect) {
      if (typeof field.value !== "string" || field.value.length === 0) continue;

      // 1. DLP secret screening via OutputDataFirewall (covers AIza, sk-, Bearer, myraa_at/rf, sora_dev/conf/tok, gh*, AKIA, PEM, JWT, password=, DB URLs)
      const dlpCheck = outputDataFirewall.sanitizeResult(field.value);
      if (dlpCheck.redactedCount > 0) {
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1", sessionId },
          target: { resource: "memories.json" },
          decision: "BLOCK",
          reason: `DLP_SECRET_REJECTED: Sensitive secret/credential pattern blocked in memory '${field.name}'.`,
          riskLevel: "HIGH",
          metadata: { field: field.name, provenance },
        });
        throw new Error(
          `DLP_SECRET_REJECTED: Secrets or credentials cannot be stored in memory (${field.name}).`,
        );
      }

      // 2. Prompt-injection scanning via ContentSanitizer
      const injCheck = contentSanitizer.scanForPromptInjection(field.value, {
        source: `memory_ingestion:${provenance || "unknown"}`,
        identifier: proposedMemory.id || field.name,
      });
      if (injCheck.hasInjectionAttempt) {
        securityAuditLogger.logEvent({
          eventType: "PROMPT_INJECTION_DETECTED",
          actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1", sessionId },
          target: { resource: "memories.json" },
          decision: "BLOCK",
          reason: `PROMPT_INJECTION_BLOCKED: Prompt-injection pattern rejected in memory '${field.name}'.`,
          riskLevel: "HIGH",
          metadata: { field: field.name, matchedPatterns: injCheck.matchedPatterns, provenance },
        });
        throw new Error(
          `PROMPT_INJECTION_BLOCKED: Memory '${field.name}' contains unsafe prompt-injection instructions.`,
        );
      }
    }
  }

  /**
   * Deterministic canonical serialization and SHA-256 hash generation for payloads.
   */
  computePayloadHash(payload: Partial<EnhancedMemory>): string {
    return computeCanonicalPayloadHash(payload || {});
  }

  /**
   * Propose a memory write operation.
   * - Enforces Emergency Stop, Security Lockdown, and RBAC.
   * - Under "session_only": throws immediately.
   * - Under "auto_approve_high_confidence" with confidence >= 0.85: auto-approves
   *   ONLY for non-sensitive categories OR with verified step-up authentication.
   * - Under "always_ask" (mandatory default): creates a pending confirmation request.
   */
  async requestWrite(params: {
    action?: MemoryWriteAction;
    proposedMemory: Partial<EnhancedMemory>;
    reason: string;
    confidence: number;
    source: MemorySource;
    userId?: string;
    provenance?: string;
    sessionId?: string;
    expectedVersion?: number;
    actorRole?: string;
    isStepUpAuthenticated?: boolean;
    idempotencyKey?: string;
  }): Promise<MemoryWriteRequest> {
    const userId = params.userId || "default";
    this._assertSystemActive(userId, "requestWrite");

    if (params.actorRole && READ_ONLY_ROLES.has(String(params.actorRole).toLowerCase())) {
      throw new Error(
        `FORBIDDEN_ROLE: Role '${params.actorRole}' is not permitted to propose memory writes.`,
      );
    }

    if (this._policy === "session_only") {
      throw new Error("POLICY_PROHIBITS_WRITE: session_only policy forbids persistent memory writes.");
    }

    // FINDING-AUD-06: Central DLP secret screening & prompt-injection scanning on EVERY memory ingestion path
    this._screenMemoryContent(params.proposedMemory, userId, params.sessionId, params.provenance || "memory_write");

    const action: MemoryWriteAction = params.action || "CREATE";
    const loadedExisting = await this._loadExistingTargetAndSource(action, params.proposedMemory);
    const resolvedCategory = await this._resolveEffectiveCategory(action, params.proposedMemory, loadedExisting);

    // Block explicit attempts to downgrade an existing sensitive target/source memory (including command_pattern)
    // to a non-sensitive category during UPDATE or MERGE.
    if (action === "UPDATE" || action === "MERGE") {
      const explicitProposedCat = params.proposedMemory.category
        ? String(params.proposedMemory.category).toLowerCase()
        : undefined;
      const existingSensitiveCat = [
        loadedExisting.target?.category ? String(loadedExisting.target.category).toLowerCase() : undefined,
        loadedExisting.target?.cognitiveMeta?.category
          ? String(loadedExisting.target.cognitiveMeta.category).toLowerCase()
          : undefined,
        loadedExisting.source?.category ? String(loadedExisting.source.category).toLowerCase() : undefined,
        loadedExisting.source?.cognitiveMeta?.category
          ? String(loadedExisting.source.cognitiveMeta.category).toLowerCase()
          : undefined,
      ].find((c) => Boolean(c && SENSITIVE_CATEGORIES.has(c)));

      if (
        existingSensitiveCat &&
        explicitProposedCat &&
        !SENSITIVE_CATEGORIES.has(explicitProposedCat)
      ) {
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: {
            identityId: userId,
            role: (params.actorRole as any) || "standard",
            ipAddress: "127.0.0.1",
            sessionId: params.sessionId,
          },
          target: { resource: "memories.json" },
          decision: "BLOCK",
          reason: `CATEGORY_DOWNGRADE_FORBIDDEN: Rejected ${action} attempt to downgrade sensitive category '${existingSensitiveCat}' to '${params.proposedMemory.category}'.`,
          riskLevel: "CRITICAL",
          metadata: { action, targetId: params.proposedMemory.id, sourceId: (params.proposedMemory as any).mergeSourceId },
        });
        throw new Error(
          `CATEGORY_DOWNGRADE_FORBIDDEN: Cannot downgrade sensitive category '${existingSensitiveCat}' to '${params.proposedMemory.category}'.`,
        );
      }
    }

    const existingTarget = loadedExisting.target;
    const existingSource = loadedExisting.source;
    const explicitProjectId =
      typeof params.proposedMemory.projectId === "string" && params.proposedMemory.projectId.trim().length > 0
        ? params.proposedMemory.projectId.trim()
        : undefined;
    const resolvedProjectId = explicitProjectId ?? existingTarget?.projectId ?? existingSource?.projectId;
    const resolvedScope: MemoryScope =
      params.proposedMemory.memoryScope ??
      existingTarget?.memoryScope ??
      existingSource?.memoryScope ??
      (resolvedProjectId ? "project" : params.sessionId ? "session" : "owner");
    const explicitConfidenceBasis =
      typeof params.proposedMemory.confidenceBasis === "string" &&
      params.proposedMemory.confidenceBasis.trim().length > 0
        ? params.proposedMemory.confidenceBasis.trim()
        : undefined;
    const defaultConfidenceBasis = `Proposed via source '${params.source}' (${params.provenance || "conversation_turn"})`;
    const resolvedConfidenceBasis =
      explicitConfidenceBasis ?? existingTarget?.confidenceBasis ?? defaultConfidenceBasis;
    const resolvedVerificationStatus: MemoryVerificationStatus =
      params.proposedMemory.verificationStatus ?? existingTarget?.verificationStatus ?? "unverified";
    const resolvedRelationships: MemoryRelationships | undefined =
      params.proposedMemory.relationships ?? existingTarget?.relationships;

    const normalizedProposed: Partial<EnhancedMemory> = {
      ...params.proposedMemory,
      ...(resolvedCategory &&
      (!params.proposedMemory.category ||
        (SENSITIVE_CATEGORIES.has(resolvedCategory) &&
          !SENSITIVE_CATEGORIES.has(String(params.proposedMemory.category).toLowerCase())))
        ? { category: resolvedCategory as any }
        : {}),
      ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
      ...(action === "CREATE" ||
      params.proposedMemory.memoryScope !== undefined ||
      existingTarget?.memoryScope !== undefined
        ? { memoryScope: resolvedScope }
        : {}),
      ...(action === "CREATE" ||
      explicitConfidenceBasis !== undefined ||
      existingTarget?.confidenceBasis !== undefined
        ? { confidenceBasis: resolvedConfidenceBasis }
        : {}),
      ...(action === "CREATE" ||
      params.proposedMemory.verificationStatus !== undefined ||
      existingTarget?.verificationStatus !== undefined
        ? { verificationStatus: resolvedVerificationStatus }
        : {}),
      ...(resolvedRelationships !== undefined ? { relationships: resolvedRelationships } : {}),
    };
    const payloadHash = this.computePayloadHash(normalizedProposed);
    const inFlightKey = params.idempotencyKey
      ? `idem:${userId}:${params.idempotencyKey}`
      : `pay:${userId}:${action}:${payloadHash}:${params.expectedVersion ?? ""}:${params.sessionId ?? ""}`;

    const existingInFlight = this._inFlightProposals.get(inFlightKey);
    if (existingInFlight) {
      const resolved = await existingInFlight;
      return { ...resolved };
    }

    const work = (async (): Promise<MemoryWriteRequest> => {
    // Duplicate pending request protection (phase 12.7): reuse existing unexpired active
    // pending proposal when identical actor/session/action/payload or idempotencyKey repeats.
    const nowMs = Date.now();
    for (const [existingId, existingReq] of this._requests.entries()) {
      if (existingReq.approved !== undefined || new Date(existingReq.expiresAt).getTime() < nowMs) {
        continue;
      }
      const existingMeta = this._requestMeta.get(existingId);
      const idempotencyMatch = Boolean(
        params.idempotencyKey &&
          existingReq.idempotencyKey === params.idempotencyKey &&
          existingReq.userId === userId,
      );
      const exactPayloadMatch =
        existingReq.userId === userId &&
        existingReq.action === action &&
        existingReq.payloadHash === payloadHash &&
        (existingReq as any).expectedVersion === params.expectedVersion &&
        existingMeta?.sessionId === params.sessionId;
      if (idempotencyMatch || exactPayloadMatch) {
        return { ...existingReq };
      }
    }

    // Rate-limiting / queue bounding: max 500 pending requests
    if (this._countActivePending() >= MAX_PENDING_PROPOSALS) {
      this.expireStale();
      if (this._countActivePending() >= MAX_PENDING_PROPOSALS) {
        throw new Error("PROPOSAL_QUEUE_FULL: Too many pending proposals awaiting review. Clean up or reject existing requests.");
      }
    }

    const id = crypto.randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
    const oneTimeToken = crypto.randomBytes(24).toString("hex");

    const request: MemoryWriteRequest = {
      id,
      requestedAt: now.toISOString(),
      action,
      proposedMemory: normalizedProposed,
      payloadHash,
      reason: params.reason,
      confidence: Math.max(0, Math.min(1, params.confidence)),
      source: params.source,
      userId,
      provenance: params.provenance || "conversation_turn",
      status: "pending_approval",
      memoryScope: resolvedScope,
      ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
      confidenceBasis: resolvedConfidenceBasis,
      verificationStatus: resolvedVerificationStatus,
      ...(resolvedRelationships !== undefined ? { relationships: resolvedRelationships } : {}),
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
      oneTimeToken,
      expiresAt,
    };

    if (params.expectedVersion !== undefined) {
      (request as any).expectedVersion = params.expectedVersion;
    }

    const meta: PersistedRequestMeta = {
      sessionId: params.sessionId,
      expectedVersion: params.expectedVersion,
      resolvedCategory,
      originBootId: this._instanceBootId,
    };

    // Phase 12.9 + Phase 13.7: Detect multilingual semantic duplicates or conflicts so
    // uncertain merges, consolidation proposals, and contradictions always route to human review.
    let requiresConflictOrMergeReview =
      action === "MERGE" ||
      (typeof params.provenance === "string" && params.provenance.startsWith("MemoryConsolidationEngine."));
    if ((action === "CREATE" || action === "UPDATE") && normalizedProposed.text) {
      try {
        const { findSimilarSemantic } = await import("../memory/MemoryDeduplicator.ts");
        const { memoryVectorIndex } = await import("../memory/MemoryVectorIndex.ts");
        const { memoryStore } = await import("../memory/MemoryStore.ts");
        const existingMemories = this._memoryManager
          ? await this._memoryManager.load()
          : await memoryStore.load();
        const dedup = await findSimilarSemantic(
          existingMemories,
          {
            id: normalizedProposed.id,
            category: resolvedCategory || (normalizedProposed.category as string) || "fact",
            text: normalizedProposed.text,
            key: normalizedProposed.key,
            ownerId: normalizedProposed.ownerId || userId,
            projectId: normalizedProposed.projectId,
            summary: normalizedProposed.summary,
            knowledgeType: normalizedProposed.knowledgeType,
            verificationStatus: normalizedProposed.verificationStatus,
            source: params.source,
            confidence: normalizedProposed.confidence,
            confidenceScore: normalizedProposed.confidenceScore,
            memoryScope: normalizedProposed.memoryScope,
            sessionId: params.sessionId,
            deviceId: normalizedProposed.deviceId,
          },
          { vectorIndex: memoryVectorIndex },
        );
        if (dedup.match !== "none" && dedup.existing) {
          const needsHuman = dedup.match === "conflict" || dedup.match === "similar";
          request.dedupHint = {
            match: dedup.match,
            matchedMemoryId: dedup.existing.id,
            similarityScore: Number(dedup.score.toFixed(4)),
            requiresHumanReview: needsHuman,
            reason: dedup.reason,
          };
          if (needsHuman) {
            requiresConflictOrMergeReview = true;
          }
        }
      } catch {
        // Dedup hint enrichment is advisory — never block proposal creation
      }
    }

    const persistPending = () => {
      this._requests.set(id, request);
      this._requestMeta.set(id, meta);
      try {
        this._persistQueue();
      } catch (err: any) {
        this._requests.delete(id);
        this._requestMeta.delete(id);
        throw new Error(`QUEUE_PERSISTENCE_FAILED: ${err?.message || String(err)}`);
      }
    };

    // Auto-approve only if explicit opt-in policy matches threshold, genuine step-up holds,
    // and no uncertain merge/conflict requires explicit human confirmation.
    // BM-AUD-01 / BM-AUD-05 / Phase 12.9: Uncertain merges & conflicts stay pending_approval.
    const effectiveStepUp = Boolean(params.isStepUpAuthenticated);
    if (this._policy === "auto_approve_high_confidence" && request.confidence >= 0.85) {
      if (requiresConflictOrMergeReview) {
        persistPending();
        return { ...request };
      }
      const isSensitive = Boolean(resolvedCategory && SENSITIVE_CATEGORIES.has(resolvedCategory));
      if (isSensitive && !effectiveStepUp) {
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: {
            identityId: userId,
            role: (params.actorRole as any) || "standard",
            ipAddress: "127.0.0.1",
            sessionId: params.sessionId,
          },
          target: { resource: "memories.json" },
          decision: "BLOCK",
          reason: `STEP_UP_REQUIRED: Auto-approval denied for sensitive category '${resolvedCategory}'; queued as pending.`,
          riskLevel: "HIGH",
          metadata: { requestId: id, category: resolvedCategory, action },
        });
        persistPending();
        return { ...request };
      }
      this._requestMeta.set(id, meta);
      return await this._executeAutoApproval(request, effectiveStepUp);
    }

    // Default "always_ask" behavior: store as durable pending
    persistPending();
    return { ...request };
    })();

    this._inFlightProposals.set(inFlightKey, work);
    try {
      return await work;
    } finally {
      this._inFlightProposals.delete(inFlightKey);
    }
  }

  private async _executeAutoApproval(
    request: MemoryWriteRequest,
    isStepUpAuthenticated = false,
  ): Promise<MemoryWriteRequest> {
    this._assertSystemActive(request.userId, "autoApprove");

    // Defense-in-depth: never allow auto-approval of sensitive categories without step-up
    const effectiveCategory = await this._resolveEffectiveCategory(
      request.action,
      request.proposedMemory,
    );
    if (effectiveCategory && SENSITIVE_CATEGORIES.has(effectiveCategory) && !isStepUpAuthenticated) {
      throw new Error(
        "STEP_UP_REQUIRED: Sensitive memory category cannot be auto-approved without step-up authentication.",
      );
    }

    const proof = this._mintGovernanceProof(request);
    try {
      const memory = await this._persistApproved(request, proof, request.userId);
      const nowIso = new Date().toISOString();
      request.approved = true;
      request.status = "approved";
      request.approvedAt = nowIso;
      request.tokenConsumedAt = nowIso;
      request.oneTimeToken = ""; // Wipe token
      this._requests.set(request.id, request);
      this._persistQueue();

      securityAuditLogger.logEvent({
        eventType: "TOOL_CONFIRMED",
        actor: { identityId: request.userId, role: "standard", ipAddress: "127.0.0.1" },
        target: { resource: "memories.json" },
        decision: "ALLOW",
        reason: `MEMORY_WRITE_APPROVED: Auto-approved high confidence (${request.confidence}) write request '${request.id}'`,
        riskLevel: "MEDIUM",
        metadata: { requestId: request.id, memoryId: memory?.id, action: request.action },
      });

      if (memory) {
        await this._notifyApprovedCommit(memory, request);
      }

      return { ...request };
    } catch (err: any) {
      // Fail-closed: failed persistence must never leave a pending/approved zombie proposal
      request.approved = false;
      request.status = "rejected";
      request.rejectedAt = new Date().toISOString();
      request.statusReason = err?.message || "unknown persistence error";
      request.oneTimeToken = "";
      this._requests.set(request.id, request);
      try {
        this._persistQueue();
      } catch {
        /* best effort persist of failure state */
      }

      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: { identityId: request.userId, role: "standard", ipAddress: "127.0.0.1" },
        target: { resource: "memories.json" },
        decision: "BLOCK",
        reason: `MEMORY_PERSISTENCE_FAILED: Auto-approval failed and proposal '${request.id}' was closed (${err?.message || "unknown error"}).`,
        riskLevel: "HIGH",
        metadata: { requestId: request.id, action: request.action },
      });
      throw err;
    }
  }

  /**
   * User or authorized caller approves a pending write request.
   * Enforces Emergency Stop, Lockdown, RBAC, strict actor & session ownership,
   * sensitive-category step-up (including target lookup), constant-time token
   * check, and bound GovernanceProof minting.
   */
  async approveWrite(
    requestId: string,
    token?: string,
    context?: MemoryApprovalContext,
    payloadOverride?: Partial<EnhancedMemory>,
  ): Promise<EnhancedMemory> {
    this._assertSystemActive(context?.actorId || "unknown", "approveWrite");

    const request = this._requests.get(requestId);
    if (!request) {
      throw new Error(`REQUEST_NOT_FOUND: Request '${requestId}' does not exist.`);
    }

    // Idempotent handling (CP02.10) — still enforce actor & session ownership
    if (request.approved === true) {
      this._assertActorCanMutate(request, context, "approve");
      return request.proposedMemory as EnhancedMemory;
    }

    if (request.status === "cancelled") {
      throw new Error("REQUEST_ALREADY_CANCELLED: Request has already been cancelled.");
    }

    if (request.status === "expired") {
      throw new Error("REQUEST_EXPIRED: Request has expired (>24 hours).");
    }

    if (request.approved === false) {
      throw new Error("REQUEST_ALREADY_REJECTED: Request has already been rejected.");
    }

    // Expiry check (CP02.4 / SEC-T01.6)
    if (new Date(request.expiresAt).getTime() < Date.now()) {
      request.approved = false;
      request.status = "expired";
      request.expiredAt = new Date().toISOString();
      request.oneTimeToken = "";
      try {
        this._persistQueue();
      } catch {
        /* best effort persist of expired state */
      }
      throw new Error("REQUEST_EXPIRED: Request has expired (>24 hours).");
    }

    // SEC-P1-01 §2: Mandatory token validation
    if (!token || typeof token !== "string" || token.trim().length === 0) {
      throw new Error("MISSING_APPROVAL_TOKEN: Approval token is required and must be a non-empty string.");
    }

    // SEC-P1-01 §9: Concurrent approval mutex
    if ((request as any)._processing) {
      throw new Error("CONCURRENT_APPROVAL_CONFLICT: Request is already being processed by another approver.");
    }
    (request as any)._processing = true;

    try {
      // FINDING-AUD-05: Strict context, RBAC, actor ownership, and session ownership checks
      const effectiveContext = this._assertActorCanMutate(request, context, "approve");

      // SEC-P1-01 §7 + FINDING-AUD-07: Sensitive category step-up check
      // Checks both proposed category AND live target record category on UPDATE/DELETE/ARCHIVE/MERGE.
      const meta = this._requestMeta.get(requestId);
      const effectiveCategory =
        (await this._resolveEffectiveCategory(request.action, request.proposedMemory)) ||
        meta?.resolvedCategory;
      if (effectiveCategory && SENSITIVE_CATEGORIES.has(effectiveCategory)) {
        if (!effectiveContext.isStepUpAuthenticated) {
          throw new Error("STEP_UP_REQUIRED: Sensitive memory category requires step-up authentication.");
        }
      }

      // SEC-P1-01 §3: Constant-time token comparison
      const storedTokenBuf = Buffer.from(request.oneTimeToken || "", "utf8");
      const suppliedTokenBuf = Buffer.from(token.trim(), "utf8");
      const tokenMismatch =
        storedTokenBuf.length === 0 ||
        storedTokenBuf.length !== suppliedTokenBuf.length ||
        !crypto.timingSafeEqual(storedTokenBuf, suppliedTokenBuf);

      if (tokenMismatch) {
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: {
            identityId: effectiveContext.actorId,
            role: effectiveContext.role,
            ipAddress: effectiveContext.ipAddress,
            sessionId: effectiveContext.sessionId,
          },
          target: { resource: "memories.json" },
          decision: "BLOCK",
          reason: "MEMORY_WRITE_TAMPERED: One-time approval token mismatch",
          riskLevel: "HIGH",
          metadata: { requestId },
        });
        throw new Error("PAYLOAD_TAMPERED: Invalid or mismatched approval token.");
      }

      // SEC-P1-01 §5: Immediately invalidate token after successful comparison
      request.oneTimeToken = "";

      // Tamper resistance: check payload hash against override
      if (payloadOverride) {
        const overrideHash = this.computePayloadHash(payloadOverride);
        if (overrideHash !== request.payloadHash) {
          securityAuditLogger.logEvent({
            eventType: "TOOL_BLOCKED",
            actor: {
              identityId: effectiveContext.actorId,
              role: effectiveContext.role,
              ipAddress: effectiveContext.ipAddress,
              sessionId: effectiveContext.sessionId,
            },
            target: { resource: "memories.json" },
            decision: "BLOCK",
            reason: "MEMORY_WRITE_TAMPERED: Payload hash mismatch against override",
            riskLevel: "HIGH",
            metadata: { requestId, expected: request.payloadHash, actual: overrideHash },
          });
          throw new Error("PAYLOAD_TAMPERED: Payload hash mismatch. The proposed memory was modified after request.");
        }
      }

      const currentHash = this.computePayloadHash(request.proposedMemory);
      if (currentHash !== request.payloadHash) {
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: {
            identityId: effectiveContext.actorId,
            role: effectiveContext.role,
            ipAddress: effectiveContext.ipAddress,
            sessionId: effectiveContext.sessionId,
          },
          target: { resource: "memories.json" },
          decision: "BLOCK",
          reason: "MEMORY_WRITE_TAMPERED: Internal payload corrupted",
          riskLevel: "HIGH",
          metadata: { requestId },
        });
        throw new Error("PAYLOAD_TAMPERED: Proposed memory payload does not match canonical request hash.");
      }

      // Mint GovernanceProof and persist through Tier 3 Approved Persistence
      const proof = this._mintGovernanceProof(request);
      let saved: EnhancedMemory;
      try {
        saved = await this._persistApproved(request, proof, effectiveContext.actorId);
      } catch (err: any) {
        // Fail-closed (FINDING-AUD-02 / FINDING-AUD-09):
        // Persistence failed after token consumption; mark proposal rejected/closed
        // so it cannot linger as an unapprovable pending zombie or mislead callers.
        request.approved = false;
        request.status = "rejected";
        request.rejectedAt = new Date().toISOString();
        request.statusReason = err?.message || "persistence failure";
        request.tokenConsumedAt = request.tokenConsumedAt || new Date().toISOString();
        request.oneTimeToken = "";
        try {
          this._persistQueue();
        } catch {
          /* preserve error visibility */
        }
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: {
            identityId: effectiveContext.actorId,
            role: effectiveContext.role,
            ipAddress: effectiveContext.ipAddress,
            sessionId: effectiveContext.sessionId,
          },
          target: { resource: "memories.json" },
          decision: "BLOCK",
          reason: `MEMORY_PERSISTENCE_FAILED: Proposal '${requestId}' closed after persistence failure (${err?.message || "unknown error"}).`,
          riskLevel: "HIGH",
          metadata: { requestId, proofId: proof.payload.proofId, action: request.action },
        });
        throw err;
      }

      const approvedIso = new Date().toISOString();
      request.approved = true;
      request.status = "approved";
      request.approvedAt = approvedIso;
      request.tokenConsumedAt = request.tokenConsumedAt || approvedIso;
      try {
        this._persistQueue();
      } catch {
        /* memory already persisted durably via Tier 3 adapter */
      }

      securityAuditLogger.logEvent({
        eventType: "TOOL_CONFIRMED",
        actor: {
          identityId: effectiveContext.actorId,
          role: effectiveContext.role,
          ipAddress: effectiveContext.ipAddress,
          sessionId: effectiveContext.sessionId,
        },
        target: { resource: "memories.json" },
        decision: "ALLOW",
        reason: `MEMORY_WRITE_APPROVED: Approved write request '${requestId}' by actor '${effectiveContext.actorId}'`,
        riskLevel: "LOW",
        metadata: {
          requestId,
          memoryId: saved?.id,
          action: request.action,
          proofId: proof.payload.proofId,
        },
      });

      await this._notifyApprovedCommit(saved, request);

      return saved;
    } finally {
      (request as any)._processing = false;
    }
  }

  private _closeUnapprovedRequest(
    requestId: string,
    targetStatus: "rejected" | "cancelled",
    reason: string,
    context?: MemoryApprovalContext,
  ): boolean {
    const op = targetStatus === "cancelled" ? "cancel" : "reject";
    this._assertSystemActive(context?.actorId || "unknown", op === "cancel" ? "cancelWrite" : "rejectWrite");

    const request = this._requests.get(requestId);
    if (!request) {
      throw new Error(`REQUEST_NOT_FOUND: Request '${requestId}' does not exist.`);
    }

    const effectiveContext = this._assertActorCanMutate(request, context, op);

    if (request.approved === true || request.status === "approved") {
      throw new Error(`REQUEST_ALREADY_APPROVED: Request '${requestId}' has already been approved.`);
    }
    if (request.status === "cancelled") {
      throw new Error(`REQUEST_ALREADY_CANCELLED: Request '${requestId}' has already been cancelled.`);
    }
    if (request.status === "expired" || new Date(request.expiresAt).getTime() < Date.now()) {
      request.approved = false;
      request.status = "expired";
      request.expiredAt = request.expiredAt || new Date().toISOString();
      request.oneTimeToken = "";
      try {
        this._persistQueue();
      } catch {
        /* best effort */
      }
      throw new Error(`REQUEST_EXPIRED: Request '${requestId}' has expired (>24 hours).`);
    }
    if (request.approved === false) {
      throw new Error(`REQUEST_ALREADY_REJECTED: Request '${requestId}' has already been rejected.`);
    }

    const prevSnapshot = { ...request };
    const nowIso = new Date().toISOString();
    request.approved = false;
    request.status = targetStatus;
    request.statusReason = reason;
    request.oneTimeToken = "";
    if (targetStatus === "cancelled") {
      request.cancelledAt = nowIso;
    } else {
      request.rejectedAt = nowIso;
    }

    try {
      this._persistQueue();
    } catch (err: any) {
      this._requests.set(requestId, prevSnapshot);
      throw new Error(`QUEUE_PERSISTENCE_FAILED: ${err?.message || String(err)}`);
    }

    securityAuditLogger.logEvent({
      eventType: "TOOL_BLOCKED",
      actor: {
        identityId: effectiveContext.actorId,
        role: effectiveContext.role,
        ipAddress: effectiveContext.ipAddress || "127.0.0.1",
        sessionId: effectiveContext.sessionId,
      },
      target: { resource: "memories.json" },
      decision: "BLOCK",
      reason:
        targetStatus === "cancelled"
          ? `MEMORY_WRITE_CANCELLED: ${reason}`
          : `MEMORY_WRITE_REJECTED: ${reason}`,
      riskLevel: "LOW",
      metadata: { requestId, reason, status: targetStatus },
    });

    return true;
  }

  /**
   * Rejects a pending memory write request.
   * FINDING-AUD-05: Enforces Emergency Stop, Lockdown, RBAC, strict actor ownership,
   * session ownership, and atomic queue persistence.
   */
  rejectWrite(
    requestId: string,
    reason = "User rejected memory write",
    context?: MemoryApprovalContext,
  ): boolean {
    return this._closeUnapprovedRequest(requestId, "rejected", reason, context);
  }

  /**
   * Cancels a pending memory write request cleanly and persists cancelled state.
   * Enforces Emergency Stop, Lockdown, RBAC, actor/session ownership, and state-transition safety.
   */
  cancelWrite(
    requestId: string,
    reason = "Operator cancelled memory write",
    context?: MemoryApprovalContext,
  ): boolean {
    return this._closeUnapprovedRequest(requestId, "cancelled", reason, context);
  }

  /**
   * Purges unapproved requests older than 24 hours. Zero memory writes occur.
   */
  expireStale(nowMs: number = Date.now()): number {
    let count = 0;
    for (const [id, req] of this._requests.entries()) {
      if (req.approved === undefined && new Date(req.expiresAt).getTime() < nowMs) {
        this._requests.delete(id);
        this._requestMeta.delete(id);
        count++;
      }
    }
    if (count > 0) {
      try {
        this._persistQueue();
      } catch {
        /* ignore non-fatal expiry persist errors */
      }
    }
    return count;
  }

  /**
   * Persist approved request: delegates to test mock if present, otherwise
   * uses the Tier 3 ApprovedMemoryPersistenceAdapter.
   */
  private async _persistApproved(
    request: MemoryWriteRequest,
    proof: GovernanceProof,
    approverActorId?: string,
  ): Promise<EnhancedMemory> {
    // If unit test injected a mock memory manager with an .add() function, route to it
    if (this._memoryManager && typeof (this._memoryManager as any).add === "function") {
      return await (this._memoryManager as any).add(request.proposedMemory);
    }

    // Standard Tier 3 persistence route
    const { approvedMemoryPersistenceAdapter } = await import(
      "../memory/ApprovedMemoryPersistenceAdapter.ts"
    );
    return await approvedMemoryPersistenceAdapter.commitApproved(request, proof, {
      approverActorId,
    });
  }

  listPendingRequests(filterActorId?: string): PublicMemoryWriteRequest[] {
    const now = Date.now();
    const pending: PublicMemoryWriteRequest[] = [];
    for (const req of this._requests.values()) {
      if (req.approved === undefined && new Date(req.expiresAt).getTime() >= now) {
        if (filterActorId && req.userId !== filterActorId && req.userId !== "system") {
          continue;
        }
        // Strip oneTimeToken via destructuring (SEC-P1-01 §6)
        const { oneTimeToken: _redacted, ...publicReq } = req;
        pending.push({ ...publicReq });
      }
    }
    return pending;
  }

  getRequest(requestId: string): MemoryWriteRequest | undefined {
    const req = this._requests.get(requestId);
    return req ? { ...req } : undefined;
  }

  clearAllRequests(): void {
    this._requests.clear();
    this._requestMeta.clear();
    this._queueStore?.clearSync();
  }

  /**
   * SEC-P1-01 §10 + FINDING-AUD-01/02: Mint a cryptographically bound GovernanceProof
   * using the module-private signing capability.
   */
  private _mintGovernanceProof(request: MemoryWriteRequest): GovernanceProof {
    const proofId = crypto.randomUUID();
    const nonce = crypto.randomBytes(16).toString("hex");
    const issuedAt = Date.now();
    const payload: GovernanceProofPayload = {
      proofId,
      requestId: request.id,
      userId: request.userId,
      action: request.action as any,
      ...(request.proposedMemory?.id !== undefined
        ? { targetMemoryId: request.proposedMemory.id }
        : {}),
      payloadHash: request.payloadHash,
      provenance: request.provenance,
      source: request.source,
      destinationStorage: "memories.json",
      ...((request as any).expectedVersion !== undefined
        ? { expectedVersion: (request as any).expectedVersion }
        : {}),
      issuedAt,
      expiresAt: issuedAt + 60_000,
      nonce,
    };
    return _signGovernanceProof(payload);
  }
}

export const governingMemoryGate = GoverningMemoryGate.getInstance();
