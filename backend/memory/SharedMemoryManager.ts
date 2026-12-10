/**
 * MYRAA — SharedMemoryManager (Phase 24)
 *
 * Centralized shared memory and synchronization controller bridging Desktop and Android.
 *
 * Responsibilities:
 *   1. Single Canonical Store: Operates exclusively on the canonical MemoryStore (memories.json).
 *   2. Device Attribution: Records originating deviceId, deviceType, version, and sync timestamps.
 *   3. Security & Safety Gates:
 *      - Fails closed immediately on Emergency Stop (isActive) or Security Lockdown (LOCKDOWN mode).
 *      - Aggressive DLP & credential screening: rejects API keys, passwords, private keys, cards, OTPs.
 *   4. Deterministic Conflict Resolution:
 *      - Optimistic concurrency with monotonic version numbers.
 *      - Server-authoritative Last-Write-Wins (LWW) conflict resolution with timestamp and server version tie-breaking.
 *   5. Idempotent Offline Sync:
 *      - Deduplicates mutations via clientMutationId to prevent duplicate applications across reconnects.
 *   6. Cross-Device Real-Time Broadcasts:
 *      - Dispatches sync events to connected desktop UI and paired Android companions.
 */

import fs from "fs";
import fsPromises from "fs/promises";
import crypto from "crypto";
import path from "path";
import { dataFile } from "../server_paths.ts";
import { MemoryStore, memoryStore } from "./MemoryStore.ts";
import { memoryFreshnessEngine } from "./MemoryFreshnessEngine.ts";
import { findSimilar, mergeText } from "./MemoryDeduplicator.ts";
import { searchMemories as _searchMemories, searchMemoriesHybrid } from "./MemorySearch.ts";
import { memoryVectorIndex } from "./MemoryVectorIndex.ts";
import { makeEnhancedMemory } from "./MemoryExtractor.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import type { SecurityContext } from "../security/SecurityTypes.ts";
import type {
  EnhancedMemory,
  DeviceType,
  MemorySyncMutation,
  MemorySyncBatchRequest,
  MemorySyncBatchResponse,
  SharedMemorySyncEvent,
  SharedMemoryOperationResult,
  MemorySearchOptions,
  MemoryCategory,
  Importance,
  Confidence,
  MemoryStatus,
  KnowledgeCategory,
  MemoryVerificationStatus,
  MemorySourceProvenance,
  MemoryRelationships,
  MemoryScope,
  MemoryEntityReference,
  MemoryGovernanceReference,
} from "./MemoryTypes.ts";

// ---------------------------------------------------------------------------
// DLP Secret Screening Patterns
// ---------------------------------------------------------------------------

const SENSITIVE_CREDENTIAL_PATTERNS: readonly RegExp[] = Object.freeze([
  // Google / Gemini API keys (starts with AIza followed by 20+ chars)
  /\bAIza[0-9A-Za-z_\-]{20,}\b/i,
  // OpenAI / Anthropic API keys
  /\bsk-[0-9a-zA-Z_\-]{20,}\b/i,
  // GitHub personal access tokens
  /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  // MYRAA / Sora device, access, and refresh tokens
  /\b(?:sora_(?:conf|tok|dev)_[A-Za-z0-9_\-.]+|myraa_(?:at|rf)_[A-Za-z0-9_\-.]+)\b/i,
  // Bearer authentication tokens
  /\bBearer\s+[A-Za-z0-9\-_=.]+\b/i,
  // PEM Private keys
  /-----BEGIN[ A-Z0-9_-]*PRIVATE KEY-----/i,
  // Plaintext password assignments
  /\b(?:password|passwd|pwd)\s*[:=]\s*[^\s,;]{4,}\b/i,
  // Payment card numbers (Visa, MC, Amex, Discover with spaces/dashes)
  /\b(?:4[0-9]{3}|5[1-5][0-9]{2}|6(?:011|5[0-9]{2})|3[47][0-9]{2})[ -]?[0-9]{4}[ -]?[0-9]{4}[ -]?[0-9]{3,4}\b/,
  // OTP, verification, and PIN codes (e.g. "otp is 1234", "otp code is 123456", "verification code: 482910")
  /\b(?:otp(?:\s+code)?|one[- ]time[- ]password|verification(?:\s*code)?|auth(?:\s*code)?|pin)\s*(?:is|:|=)?\s*\d{4,8}\b/i,
]);

const SENSITIVE_BROADCAST_CATEGORIES = new Set(["identity", "credentials", "behavior"]);

export interface WsBroadcastRecipientContext {
  identityId?: string;
  ownerId?: string;
  ownerAliases?: string[];
  role?: string;
  isLocal?: boolean;
  isStepUpAuthenticated?: boolean;
  sessionId?: string;
}

/**
 * Derive an authenticated WebSocket recipient context from server-bound socket state.
 * Fail-closed: returns undefined when no valid server-verified session/device exists.
 */
export function resolveWsBroadcastRecipient(
  clientWs: any,
): WsBroadcastRecipientContext | undefined {
  if (!clientWs || typeof clientWs !== "object") return undefined;

  const wsSession = clientWs.remoteSession;
  if (wsSession && typeof wsSession === "object") {
    if (wsSession.authenticated === false) {
      return undefined;
    }
    const resolvedIdentity =
      wsSession.identityId ||
      (wsSession.isLocal && wsSession.deviceId === "local_desktop"
        ? "local_operator"
        : wsSession.deviceId);
    if (!resolvedIdentity || typeof resolvedIdentity !== "string") {
      return undefined;
    }
    const stepUpUnexpired =
      !wsSession.stepUpExpiresAt || Date.now() < Number(wsSession.stepUpExpiresAt);
    return {
      identityId: resolvedIdentity,
      role: String(wsSession.role || "standard"),
      isLocal: Boolean(wsSession.isLocal),
      isStepUpAuthenticated: Boolean(wsSession.isStepUpAuthenticated && stepUpUnexpired),
      sessionId: typeof wsSession.sessionId === "string" ? wsSession.sessionId : undefined,
    };
  }

  const remoteDevice = clientWs.remoteDevice;
  if (remoteDevice && typeof remoteDevice === "object") {
    const resolvedIdentity = remoteDevice.identityId || remoteDevice.deviceId;
    if (resolvedIdentity && typeof resolvedIdentity === "string") {
      return {
        identityId: resolvedIdentity,
        role: String(remoteDevice.role || "standard"),
        isLocal: Boolean(remoteDevice.isLocal),
        isStepUpAuthenticated: false,
      };
    }
  }

  return undefined;
}

/**
 * Filter and DLP-sanitize memory records before sending over WebSocket `memory_sync`
 * (FINDING-AUD-09 / BM-AUD-03). Enforces:
 *   0. Fail-closed during Emergency Stop or Security Lockdown; drops archived/expired records.
 *   1. Authenticated recipient required (returns [] if recipient has no identityId).
 *   2. Ownership filtering: drops records explicitly owned by another actor unless
 *      recipient is a local admin.
 *   3. Sensitive-category gating: drops `identity`, `credentials`, and `behavior`
 *      records unless the recipient session is step-up authenticated.
 *   4. DLP + OutputDataFirewall filtering: drops records failing isDlpClean or triggering
 *      OutputDataFirewall redaction, and strips any token/proof fields.
 */
export function filterMemoriesForWsBroadcast<T extends Partial<EnhancedMemory>>(
  memories: T[],
  recipient?: WsBroadcastRecipientContext,
): T[] {
  if (!Array.isArray(memories) || memories.length === 0) return [];
  if (!recipient || !recipient.identityId) return [];
  if (emergencyStopCoordinator.isActive() || securityPolicyEngine.getMode() === "LOCKDOWN") {
    return [];
  }

  const allowSensitive = Boolean(recipient.isStepUpAuthenticated);
  const isLocalAdmin = Boolean(recipient.isLocal && recipient.role === "admin");

  const filtered: T[] = [];
  for (const mem of memories) {
    if (!mem || typeof mem !== "object") continue;

    // 0. Lifecycle check: never broadcast archived or expired memories
    if (String((mem as any).status || "").toLowerCase() === "archived") {
      continue;
    }
    if ((mem as any).expiresAt && MemoryStore.isExpired(mem as any)) {
      continue;
    }

    // 1. Category policy: never broadcast sensitive categories without step-up auth
    const cat = String(mem.category || "").toLowerCase();
    if (SENSITIVE_BROADCAST_CATEGORIES.has(cat) && !allowSensitive) {
      continue;
    }

    // 2. Ownership boundary check
    const ownerId = (mem as any).ownerId as string | undefined;
    const ownerAliasMatch = Boolean(
      (recipient.ownerId && ownerId === recipient.ownerId) ||
        (Array.isArray(recipient.ownerAliases) && ownerId && recipient.ownerAliases.includes(ownerId)),
    );
    if (
      ownerId &&
      ownerId !== "default" &&
      ownerId !== "system" &&
      ownerId !== recipient.identityId &&
      !ownerAliasMatch &&
      !isLocalAdmin
    ) {
      continue;
    }

    // 3. DLP filtering — drop dirty secret records completely
    const provenanceText = (mem as any).provenance ? String((mem as any).provenance) : "";
    if (
      !isDlpClean(mem.text) ||
      (mem.key && !isDlpClean(mem.key)) ||
      (provenanceText && !isDlpClean(provenanceText))
    ) {
      continue;
    }

    // 4. OutputDataFirewall filtering per string field & strip sensitive/token properties
    const textResult = outputDataFirewall.sanitizeResult(String(mem.text || ""), {
      toolName: "ws_memory_sync",
      sessionId: recipient.sessionId,
    });
    if (textResult.redactedCount > 0) {
      continue;
    }

    let safeKey = mem.key;
    if (typeof mem.key === "string" && mem.key.length > 0) {
      const keyResult = outputDataFirewall.sanitizeResult(mem.key, {
        toolName: "ws_memory_sync",
        sessionId: recipient.sessionId,
      });
      if (keyResult.redactedCount > 0) {
        continue;
      }
      safeKey = keyResult.sanitized;
    }

    const {
      oneTimeToken: _tok,
      proof: _proof,
      signature: _sig,
      ...safeCopy
    } = mem as any;
    safeCopy.text = textResult.sanitized;
    if (safeKey !== undefined) {
      safeCopy.key = safeKey;
    }
    if (provenanceText) {
      const provResult = outputDataFirewall.sanitizeResult(provenanceText, {
        toolName: "ws_memory_sync",
        sessionId: recipient.sessionId,
      });
      if (provResult.redactedCount > 0) {
        continue;
      }
      safeCopy.provenance = provResult.sanitized;
    }
    if (mem.createdAt || mem.updatedAt) {
      safeCopy.freshness = memoryFreshnessEngine.toFreshnessMetadata(mem as EnhancedMemory);
    }
    filtered.push(safeCopy as T);
  }
  return filtered;
}

/**
 * Validates whether text contains any forbidden secrets or credentials.
 * Returns true if clean, false if sensitive credential detected.
 */
export function isDlpClean(text?: string): boolean {
  if (!text || typeof text !== "string") return true;
  for (const pattern of SENSITIVE_CREDENTIAL_PATTERNS) {
    if (pattern.test(text)) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// SharedMemoryManager Class
// ---------------------------------------------------------------------------

const MAX_PROCESSED_MUTATIONS = 2000;
const DEFAULT_SYNC_IDEMPOTENCY_FILE = dataFile("shared_sync_idempotency.json");

export class SharedMemoryManager {
  private _store?: MemoryStore;
  private _idempotencyFilePath: string;
  private _idempotencyLoaded = false;
  private _processedMutations = new Map<string, string>(); // `${deviceId}::${clientMutationId}` -> ISO timestamp
  private _inFlightMutations = new Map<string, Promise<void>>();
  private _idempotencyWriteQueue: Promise<void> = Promise.resolve();
  private _syncListeners: Array<(event: SharedMemorySyncEvent) => void> = [];

  constructor(store?: MemoryStore, options?: { idempotencyFilePath?: string }) {
    if (store) {
      this._store = store;
    }
    this._idempotencyFilePath =
      options?.idempotencyFilePath ||
      (store && store !== memoryStore
        ? dataFile(`shared_sync_idempotency_${crypto.randomBytes(6).toString("hex")}.json`)
        : DEFAULT_SYNC_IDEMPOTENCY_FILE);
  }

  private get store(): MemoryStore {
    if (!this._store) {
      this._store = memoryStore;
    }
    return this._store;
  }

  private _scopedMutationKey(deviceId: string, clientMutationId: string): string {
    return `${(deviceId || "unknown").trim()}::${clientMutationId.trim()}`;
  }

  private async _ensureIdempotencyLoaded(): Promise<void> {
    if (this._idempotencyLoaded) return;
    try {
      const raw = await fsPromises.readFile(this._idempotencyFilePath, "utf-8");
      const parsed = JSON.parse(raw) as { entries?: Array<[string, string]> };
      if (parsed && Array.isArray(parsed.entries)) {
        this._processedMutations.clear();
        for (const pair of parsed.entries) {
          if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
            this._processedMutations.set(pair[0], pair[1]);
          }
        }
      }
    } catch {
      /* missing or corrupt sidecar starts clean without duplicating live writes */
      this._processedMutations.clear();
    } finally {
      this._idempotencyLoaded = true;
    }
  }

  private async _persistIdempotency(): Promise<void> {
    const entries = Array.from(this._processedMutations.entries()).slice(-MAX_PROCESSED_MUTATIONS);
    const json = JSON.stringify(
      { version: 1, updatedAt: new Date().toISOString(), entries },
      null,
      2,
    );
    const runWrite = async () => {
      const tmp = `${this._idempotencyFilePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      try {
        await fsPromises.mkdir(path.dirname(this._idempotencyFilePath), { recursive: true });
        await fsPromises.writeFile(tmp, json, "utf-8");
        try {
          await fsPromises.rename(tmp, this._idempotencyFilePath);
        } catch (renameErr: any) {
          if (renameErr?.code === "EPERM" || renameErr?.code === "EBUSY" || renameErr?.code === "EACCES") {
            await fsPromises.copyFile(tmp, this._idempotencyFilePath);
            await fsPromises.unlink(tmp).catch(() => {});
          } else {
            throw renameErr;
          }
        }
      } catch (err) {
        await fsPromises.unlink(tmp).catch(() => {});
        throw err;
      }
    };
    const next = this._idempotencyWriteQueue.then(runWrite, runWrite);
    this._idempotencyWriteQueue = next.catch(() => {});
    return next;
  }

  private async _hasProcessedMutation(deviceId: string, clientMutationId?: string): Promise<boolean> {
    if (!clientMutationId || !clientMutationId.trim()) return false;
    await this._ensureIdempotencyLoaded();
    return this._processedMutations.has(this._scopedMutationKey(deviceId, clientMutationId));
  }

  private async _recordProcessedMutation(deviceId: string, clientMutationId?: string): Promise<void> {
    if (!clientMutationId || !clientMutationId.trim()) return;
    await this._ensureIdempotencyLoaded();
    const key = this._scopedMutationKey(deviceId, clientMutationId);
    if (this._processedMutations.has(key)) {
      this._processedMutations.delete(key);
    }
    this._processedMutations.set(key, new Date().toISOString());
    while (this._processedMutations.size > MAX_PROCESSED_MUTATIONS) {
      const oldest = this._processedMutations.keys().next().value;
      if (oldest) this._processedMutations.delete(oldest);
      else break;
    }
    await this._persistIdempotency();
  }

  // ── Sync Listener Registration ───────────────────────────────────────────

  /**
   * Register a callback for real-time memory synchronization events.
   * Returns an unregister function.
   */
  registerSyncListener(listener: (event: SharedMemorySyncEvent) => void): () => void {
    this._syncListeners.push(listener);
    return () => {
      this._syncListeners = this._syncListeners.filter((l) => l !== listener);
    };
  }

  /**
   * Broadcast sync event to local listeners and authenticated remote subscribers
   * with per-client ownership, sensitive-category, and DLP filtering (FINDING-AUD-09).
   */
  private async _broadcastSync(
    action: "create" | "update" | "delete" | "batch_sync",
    deviceId: string,
    deviceType: DeviceType,
    memories: EnhancedMemory[],
    memoryId?: string,
    version?: number,
  ): Promise<void> {
    if (emergencyStopCoordinator.isActive() || securityPolicyEngine.getMode() === "LOCKDOWN") {
      return;
    }

    // Filter sensitive/DLP memories for general in-process listeners
    const listenerSafeMemories = filterMemoriesForWsBroadcast(memories, {
      identityId: deviceId || "local_operator",
      role: "standard",
      isLocal: true,
      isStepUpAuthenticated: false,
    });

    const listenerEvent: SharedMemorySyncEvent = {
      type: "memory_sync",
      action,
      deviceId,
      deviceType,
      memoryId,
      memories: listenerSafeMemories,
      timestamp: MemoryStore.now(),
      version,
    };

    // 1. Notify direct in-process listeners
    for (const listener of this._syncListeners) {
      try {
        listener(listenerEvent);
      } catch (err) {
        console.warn("[SharedMemoryManager] Listener error:", err);
      }
    }

    // 2. Notify remote session manager with strict per-client ownership/category/DLP filtering
    try {
      const { remoteSessionManager } = await import("../remote/RemoteSessionManager.ts");
      const { remoteStore } = await import("../remote/RemoteStore.ts");
      const sessions = remoteSessionManager.getActiveSessions();
      for (const s of sessions) {
        const client = remoteSessionManager.getClientForDevice(s.deviceId);
        if (!client || !client.ws || client.ws.readyState !== 1) continue;

        const storedDev = await remoteStore.getDevice(s.deviceId).catch(() => undefined);
        const isStandalone =
          s.deviceId.startsWith("mob_standalone_") ||
          s.deviceId.startsWith("myraa_standalone_") ||
          s.deviceId.startsWith("mob_");
        const resolvedDevOwner = isStandalone
          ? s.deviceId
          : (storedDev?.ownerId || "local_operator");

        const isStepUp = Boolean(
          (s as any).isStepUpAuthenticated &&
            (!(s as any).stepUpExpiresAt || Date.now() < (s as any).stepUpExpiresAt),
        );
        const clientSafeMemories = filterMemoriesForWsBroadcast(memories, {
          identityId: s.deviceId,
          ownerId: resolvedDevOwner,
          role: (s as any).role || "standard",
          isLocal: Boolean((s as any).isLocal),
          isStepUpAuthenticated: isStepUp,
        });

        const clientEvent: SharedMemorySyncEvent = {
          type: "memory_sync",
          action,
          deviceId,
          deviceType,
          memoryId,
          memories: clientSafeMemories,
          timestamp: MemoryStore.now(),
          version,
        };

        try {
          client.ws.send(JSON.stringify(clientEvent));
        } catch {
          /* ignore dropped frame */
        }
      }
    } catch {
      /* ignore if remoteSessionManager not yet initialized */
    }
  }

  // ── Pre-flight Security Gate ─────────────────────────────────────────────

  /**
   * Verifies Emergency Stop and Security Policy Lockdown.
   * Throws if either security safeguard is active.
   */
  private _assertSecurityClearance(): void {
    if (emergencyStopCoordinator.isActive()) {
      throw new Error("EMERGENCY_STOP_ACTIVE: Shared memory operations are blocked while emergency stop is active.");
    }
    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      throw new Error("SECURITY_LOCKDOWN_ACTIVE: Shared memory access is forbidden during security lockdown.");
    }
  }

  // ── Core CRUD Operations ─────────────────────────────────────────────────

  /**
   * Create a new memory with full deduplication, DLP screening, and device attribution.
   */
  async createMemory(
    data: {
      category: MemoryCategory;
      text: string;
      key?: string;
      source?: any;
      importance?: Importance;
      confidence?: Confidence;
      expiresAt?: string;
      deviceId?: string;
      deviceType?: DeviceType;
      clientMutationId?: string;
      projectId?: string;
      knowledgeType?: KnowledgeCategory;
      summary?: string;
      tags?: string[];
      confidenceScore?: number;
      confidenceBasis?: string;
      verificationStatus?: MemoryVerificationStatus;
      sourceProvenance?: MemorySourceProvenance;
      relationships?: MemoryRelationships;
      memoryScope?: MemoryScope;
      structuredAttributes?: Record<string, unknown>;
      entityRefs?: MemoryEntityReference[];
      governanceReference?: MemoryGovernanceReference;
    },
    secContext?: SecurityContext,
  ): Promise<EnhancedMemory> {
    this._assertSecurityClearance();

    // DLP Screening
    if (!isDlpClean(data.text) || !isDlpClean(data.key)) {
      throw new Error("DLP_SECRET_REJECTED: Secrets, credentials, or API keys cannot be stored in shared memory.");
    }

    const deviceId = data.deviceId || secContext?.deviceId || "desktop_local";
    const deviceType: DeviceType = data.deviceType || (secContext?.isLocal ? "desktop" : "android");

    // SEC-P1-02: Route through GoverningMemoryGate
    const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
    const req = await governingMemoryGate.requestWrite({
      action: "CREATE",
      proposedMemory: {
        category: data.category,
        text: data.text,
        key: data.key,
        importance: data.importance,
        confidence: data.confidence,
        expiresAt: data.expiresAt,
        deviceId,
        deviceType,
        clientMutationId: data.clientMutationId,
        projectId: data.projectId,
        knowledgeType: data.knowledgeType,
        summary: data.summary,
        tags: data.tags,
        confidenceScore: data.confidenceScore,
        confidenceBasis: data.confidenceBasis,
        verificationStatus: data.verificationStatus,
        sourceProvenance: data.sourceProvenance,
        relationships: data.relationships,
        memoryScope: data.memoryScope,
        structuredAttributes: data.structuredAttributes,
        entityRefs: data.entityRefs,
        governanceReference: data.governanceReference,
      },
      reason: "SharedMemoryManager createMemory proposal",
      confidence: data.confidence === "high" ? 0.9 : data.confidence === "low" ? 0.4 : 0.8,
      source: data.source ?? (deviceType === "android" ? "user_explicit" : "system_generated"),
      userId: deviceId,
      provenance: `device:${deviceId}`,
    });

    if (data.clientMutationId) {
      await this._recordProcessedMutation(deviceId, data.clientMutationId);
    }

    if (req.approved) {
      const all = await this.store.load();
      const match = all.find((m) => m.text === data.text && m.category === data.category);
      if (match) return match;
    }

    return {
      id: req.id,
      category: data.category,
      text: data.text,
      key: data.key,
      source: data.source ?? (deviceType === "android" ? "user_explicit" : "system_generated"),
      importance: data.importance ?? "medium",
      confidence: data.confidence ?? "medium",
      status: "pending_approval" as any,
      createdAt: req.requestedAt,
      updatedAt: req.requestedAt,
      version: 1,
      deviceId,
      deviceType,
      clientMutationId: data.clientMutationId,
    };
  }

  /**
   * Update an existing memory proposal through GoverningMemoryGate.
   */
  async updateMemory(
    id: string,
    patch: {
      text?: string;
      key?: string;
      importance?: Importance;
      confidence?: Confidence;
      status?: MemoryStatus;
      expiresAt?: string;
      deviceId?: string;
      deviceType?: DeviceType;
      clientMutationId?: string;
      clientVersion?: number;
      timestamp?: string;
    },
    secContext?: SecurityContext,
  ): Promise<SharedMemoryOperationResult> {
    this._assertSecurityClearance();

    // DLP Screening
    if ((patch.text && !isDlpClean(patch.text)) || (patch.key && !isDlpClean(patch.key))) {
      throw new Error("DLP_SECRET_REJECTED: Secrets, credentials, or API keys cannot be stored in shared memory.");
    }

    const all = await this.store.load();
    const existing = all.find((m) => m.id === id);
    if (!existing) {
      return { success: false, error: `Memory '${id}' not found.` };
    }

    const deviceId = patch.deviceId || secContext?.deviceId || existing.deviceId || "desktop_local";
    const deviceType = patch.deviceType || (secContext?.isLocal ? "desktop" : "android");

    // SEC-P1-02 + FINDING-AUD-07: Route through GoverningMemoryGate preserving target category & expectedVersion
    const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
    const req = await governingMemoryGate.requestWrite({
      action: "UPDATE",
      proposedMemory: {
        id,
        category: existing.category,
        ...patch,
        deviceId,
        deviceType,
      },
      reason: `SharedMemoryManager updateMemory proposal for ${id}`,
      confidence: 0.85,
      source: "user_explicit",
      userId: deviceId,
      provenance: `device:${deviceId}`,
      expectedVersion: patch.clientVersion ?? existing.version ?? 1,
    });

    if (patch.clientMutationId) {
      await this._recordProcessedMutation(deviceId, patch.clientMutationId);
    }

    return {
      success: true,
      memory: {
        ...existing,
        ...patch,
        status: "pending_approval" as any,
        updatedAt: req.requestedAt,
      },
      conflictResolved: false,
    };
  }

  /**
   * Propose deletion of a memory from the canonical store through GoverningMemoryGate.
   * FINDING-AUD-07: Preserves target category and expectedVersion.
   */
  async deleteMemory(id: string, secContext?: SecurityContext): Promise<boolean> {
    this._assertSecurityClearance();

    const all = await this.store.load();
    const target = all.find((m) => m.id === id);
    if (!target) return false;

    const deviceId = secContext?.deviceId || target.deviceId || "desktop_local";

    const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
    await governingMemoryGate.requestWrite({
      action: "DELETE",
      proposedMemory: {
        id,
        category: target.category,
        text: target.text,
        key: target.key,
      },
      reason: `SharedMemoryManager delete proposal for ${id}`,
      confidence: 0.9,
      source: "user_explicit",
      userId: deviceId,
      provenance: `device:${deviceId}`,
      expectedVersion: target.version ?? 1,
    });

    return true;
  }

    /**
   * Get a single memory by ID.
   */
  async getMemory(id: string, _secContext?: SecurityContext): Promise<EnhancedMemory | undefined> {
    this._assertSecurityClearance();
    const all = await this.store.load();
    return all.find((m) => m.id === id);
  }

  /**
   * List active memories (excluding archived and expired unless requested).
   */
  async listMemories(
    opts: {
      includeNeedsRevalidation?: boolean;
      includeArchived?: boolean;
      category?: MemoryCategory;
      deviceId?: string;
    } = {},
    _secContext?: SecurityContext,
  ): Promise<EnhancedMemory[]> {
    this._assertSecurityClearance();
    const all = await this.store.load();
    return all.filter((m) => {
      if (MemoryStore.isExpired(m)) return false;
      if (m.status === "archived" && !opts.includeArchived) return false;
      if (m.status === "needs_revalidation" && opts.includeNeedsRevalidation === false) return false;
      if (opts.category && m.category !== opts.category) return false;
      if (opts.deviceId && m.deviceId !== opts.deviceId) return false;
      return true;
    });
  }

  /**
   * Search memories by query string, semantic meaning, category, and ranking.
   * Enforces caller ownership/external/step-up isolation when secContext is provided.
   */
  async searchMemories(opts: MemorySearchOptions, secContext?: SecurityContext): Promise<EnhancedMemory[]> {
    this._assertSecurityClearance();
    const all = await this.store.load();
    const scopedOpts: MemorySearchOptions & { syncSidecar?: boolean } = {
      ...opts,
      ownerId: opts.ownerId,
      isExternal: opts.isExternal,
      includeShared: opts.includeShared ?? (opts.isExternal ? false : true),
      isStepUpAuthenticated:
        opts.isStepUpAuthenticated ??
        (secContext && secContext.isLocal && secContext.role === "admin" ? true : undefined),
      syncSidecar: this.store === memoryStore,
    };
    return searchMemoriesHybrid(all, scopedOpts, memoryVectorIndex);
  }

  // ── Offline Batch Synchronization ────────────────────────────────────────

  /**
   * Process an offline mutation queue from an Android companion device.
   * Deterministically applies mutations, resolves conflicts, and returns the current canonical snapshot.
   */
  async syncBatch(
    batch: MemorySyncBatchRequest,
    secContext?: SecurityContext,
  ): Promise<MemorySyncBatchResponse> {
    this._assertSecurityClearance();

    const deviceId = batch.deviceId || secContext?.deviceId || "unknown_remote";
    const deviceType: DeviceType = batch.deviceType || (secContext?.isLocal ? "desktop" : "android");

    let appliedCount = 0;
    let conflictsResolved = 0;
    const rejectedMutations: Array<{ clientMutationId: string; reason: string; memoryId?: string }> = [];

    // Sort mutations by client timestamp ascending to preserve intent order
    const sortedMutations = [...batch.mutations].sort((a, b) => {
      const ta = new Date(a.timestamp).getTime();
      const tb = new Date(b.timestamp).getTime();
      return (isNaN(ta) ? 0 : ta) - (isNaN(tb) ? 0 : tb);
    });

    for (const mut of sortedMutations) {
      const scopedKey = mut.clientMutationId
        ? this._scopedMutationKey(deviceId, mut.clientMutationId)
        : undefined;

      // Coalesce concurrent replays of identical clientMutationId before execution
      if (scopedKey && this._inFlightMutations.has(scopedKey)) {
        await this._inFlightMutations.get(scopedKey)!.catch(() => {});
      }

      // 1. Restart-safe scoped idempotency check: Skip duplicate mutations already processed for this device
      if (await this._hasProcessedMutation(deviceId, mut.clientMutationId)) {
        appliedCount++;
        continue;
      }

      // 2. DLP Screening
      if (mut.data?.text && !isDlpClean(mut.data.text)) {
        rejectedMutations.push({
          clientMutationId: mut.clientMutationId,
          reason: "DLP_SECRET_REJECTED: Secrets or credentials prohibited in shared memory.",
          memoryId: mut.memoryId,
        });
        continue;
      }

      let resolveInFlight: (() => void) | undefined;
      if (scopedKey) {
        const p = new Promise<void>((res) => {
          resolveInFlight = res;
        });
        this._inFlightMutations.set(scopedKey, p);
      }

      try {
        switch (mut.mutationType) {
          case "CREATE": {
            if (!mut.data?.category || !mut.data?.text) {
              rejectedMutations.push({
                clientMutationId: mut.clientMutationId,
                reason: "MISSING_REQUIRED_FIELDS: Category and text required.",
              });
              break;
            }
            await this.createMemory(
              {
                ...mut.data,
                category: mut.data.category,
                text: mut.data.text,
                deviceId,
                deviceType,
                clientMutationId: mut.clientMutationId,
              },
              secContext,
            );
            appliedCount++;
            break;
          }

          case "UPDATE": {
            if (!mut.memoryId) {
              rejectedMutations.push({
                clientMutationId: mut.clientMutationId,
                reason: "MISSING_MEMORY_ID: Update mutation requires memoryId.",
              });
              break;
            }
            const res = await this.updateMemory(
              mut.memoryId,
              {
                ...mut.data,
                deviceId,
                deviceType,
                clientMutationId: mut.clientMutationId,
                clientVersion: mut.clientVersion,
                timestamp: mut.timestamp,
              },
              secContext,
            );
            if (res.success) {
              appliedCount++;
              if (res.conflictResolved) {
                conflictsResolved++;
              }
            } else {
              rejectedMutations.push({
                clientMutationId: mut.clientMutationId,
                reason: res.error || "UPDATE_FAILED",
                memoryId: mut.memoryId,
              });
            }
            break;
          }

          case "DELETE": {
            if (!mut.memoryId) {
              rejectedMutations.push({
                clientMutationId: mut.clientMutationId,
                reason: "MISSING_MEMORY_ID: Delete mutation requires memoryId.",
              });
              break;
            }
            const deleted = await this.deleteMemory(mut.memoryId, secContext);
            if (deleted) {
              appliedCount++;
            }
            await this._recordProcessedMutation(deviceId, mut.clientMutationId);
            break;
          }

          default:
            rejectedMutations.push({
              clientMutationId: mut.clientMutationId,
              reason: `UNKNOWN_MUTATION_TYPE: ${(mut as any).mutationType}`,
              memoryId: mut.memoryId,
            });
        }
      } catch (err: any) {
        rejectedMutations.push({
          clientMutationId: mut.clientMutationId,
          reason: err.message || "MUTATION_ERROR",
          memoryId: mut.memoryId,
        });
      } finally {
        if (scopedKey) {
          this._inFlightMutations.delete(scopedKey);
        }
        resolveInFlight?.();
      }
    }

    const currentMemories = await this.listMemories({ includeNeedsRevalidation: true });

    return {
      success: rejectedMutations.length === 0,
      appliedCount,
      conflictsResolved,
      memories: currentMemories,
      serverTimestamp: MemoryStore.now(),
      rejectedMutations: rejectedMutations.length > 0 ? rejectedMutations : undefined,
    };
  }

  /**
   * Forcibly clear in-memory and persisted idempotency caches (useful in tests).
   */
  clearCaches(): void {
    this._processedMutations.clear();
    this._idempotencyLoaded = false;
    try {
      if (fs.existsSync(this._idempotencyFilePath)) {
        fs.unlinkSync(this._idempotencyFilePath);
      }
    } catch {
      /* ignore cleanup error */
    }
    this.store.clearCache();
  }
}

// ---------------------------------------------------------------------------
// Module-level Singleton
// ---------------------------------------------------------------------------

export const sharedMemoryManager = new SharedMemoryManager();
