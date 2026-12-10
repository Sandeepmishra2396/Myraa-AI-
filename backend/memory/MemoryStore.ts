/**
 * MYRAA — MemoryStore
 *
 * Single source-of-truth for reading and writing memories.json.
 * Responsibilities:
 *   • load()   — read from disk, migrate old records by adding defaults
 *   • save()   — write to disk atomically (temp file + rename)
 *   • In-memory cache — avoids redundant disk reads within the same process
 *
 * This file wraps the existing loadMemories / saveMemories functions from
 * server_memory.ts so that all disk access is co-located and the migration
 * logic has exactly one home.
 *
 * There is ONE memories.json file. No second database. No duplicate cache.
 */

import fs from "fs/promises";
import crypto from "crypto";
import path from "path";
import { dataFile } from "../server_paths.ts";
import { assertActivePersistenceSession } from "./MemoryPersistenceContext.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import {
  atomicWriteText,
  encryptJsonEnvelope,
  parseEncryptedOrLegacyJson,
} from "../security/EncryptedJsonStore.ts";
import {
  cloneVersionSnapshot,
  MAX_VERSION_SNAPSHOTS,
} from "./MemoryVersioning.ts";
import type { Memory } from "./MemoryTypes.ts";
import type {
  EnhancedMemory,
  Importance,
  Confidence,
  MemorySource,
  MemoryStatus,
} from "./MemoryTypes.ts";

const MEMORY_FILE = dataFile("memories.json");

// Module-level serialized write queue to prevent concurrent rename/write races (FINDING-AUD-09)
let _saveQueue: Promise<void> = Promise.resolve();

// ---------------------------------------------------------------------------
// Default values for missing fields (migration from Phase 1 records)
// ---------------------------------------------------------------------------
const DEFAULTS = {
  importance: "medium" as Importance,
  confidence: "medium" as Confidence,
  source: "conversation_extracted" as MemorySource,
  status: "active" as MemoryStatus,
} as const;

/**
 * Migrate a raw Memory or partial EnhancedMemory record to a full
 * EnhancedMemory object by filling in defaults for any missing fields.
 * Existing fields are preserved as-is.
 */
export function migrateRecord(raw: Memory): EnhancedMemory {
  const r = raw as Partial<EnhancedMemory>;
  const record: EnhancedMemory = {
    id: raw.id,
    category: raw.category,
    text: raw.text,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    key: r.key,
    importance: r.importance ?? DEFAULTS.importance,
    confidence: r.confidence ?? DEFAULTS.confidence,
    source: r.source ?? DEFAULTS.source,
    lastAccessedAt: r.lastAccessedAt,
    expiresAt: r.expiresAt,
    status: r.status ?? DEFAULTS.status,
    deviceId: r.deviceId,
    deviceType: r.deviceType ?? "desktop",
    version: typeof r.version === "number" && r.version > 0 ? r.version : 1,
    lastSyncedAt: r.lastSyncedAt,
    clientMutationId: r.clientMutationId,
  };
  if (r.ownerId) {
    record.ownerId = r.ownerId;
  }
  if (r.projectId) {
    record.projectId = r.projectId;
  }
  if (r.cognitiveMeta) {
    record.cognitiveMeta = r.cognitiveMeta;
  }
  // Phase 13.1 — Structured Knowledge Metadata Preservation
  if (r.knowledgeType) {
    record.knowledgeType = r.knowledgeType;
  }
  if (typeof r.summary === "string") {
    record.summary = r.summary;
  }
  if (Array.isArray(r.tags)) {
    record.tags = [...r.tags];
  }
  if (
    typeof r.confidenceScore === "number" &&
    !Number.isNaN(r.confidenceScore) &&
    r.confidenceScore >= 0 &&
    r.confidenceScore <= 1
  ) {
    record.confidenceScore = r.confidenceScore;
  }
  if (typeof r.confidenceBasis === "string") {
    record.confidenceBasis = r.confidenceBasis;
  }
  if (r.verificationStatus) {
    record.verificationStatus = r.verificationStatus;
  }
  if (r.sourceProvenance) {
    record.sourceProvenance = { ...r.sourceProvenance };
  }
  if (r.relationships) {
    record.relationships = {
      ...(r.relationships.relatedMemoryIds ? { relatedMemoryIds: [...r.relationships.relatedMemoryIds] } : {}),
      ...(r.relationships.supersedes ? { supersedes: [...r.relationships.supersedes] } : {}),
      ...(r.relationships.supersededBy ? { supersededBy: r.relationships.supersededBy } : {}),
      ...(r.relationships.contradicts ? { contradicts: [...r.relationships.contradicts] } : {}),
      ...(r.relationships.derivedFrom ? { derivedFrom: [...r.relationships.derivedFrom] } : {}),
    };
  }
  if (r.memoryScope) {
    record.memoryScope = r.memoryScope;
  }
  if (r.structuredAttributes && typeof r.structuredAttributes === "object") {
    record.structuredAttributes = { ...r.structuredAttributes };
  }
  if (Array.isArray(r.entityRefs)) {
    record.entityRefs = r.entityRefs.map((e) => ({ ...e }));
  }
  if (r.governanceReference) {
    record.governanceReference = { ...r.governanceReference };
  }
  if (Array.isArray(r.versionHistory) && r.versionHistory.length > 0) {
    const validSnapshots = r.versionHistory
      .filter(
        (s) =>
          s &&
          typeof s === "object" &&
          typeof s.version === "number" &&
          typeof s.text === "string" &&
          typeof s.snapshotHash === "string",
      )
      .map(cloneVersionSnapshot);
    if (validSnapshots.length > 0) {
      record.versionHistory =
        validSnapshots.length > MAX_VERSION_SNAPSHOTS
          ? validSnapshots.slice(validSnapshots.length - MAX_VERSION_SNAPSHOTS)
          : validSnapshots;
    }
  }
  return record;
}

// ---------------------------------------------------------------------------
// In-process cache
// ---------------------------------------------------------------------------
let _cache: EnhancedMemory[] | null = null;
let _cacheWriteTime: number = 0;

function invalidateCache(): void {
  _cache = null;
  _cacheWriteTime = 0;
}

// ---------------------------------------------------------------------------
// MemoryStore
// ---------------------------------------------------------------------------

export class MemoryStore {
  /**
   * Load all memories from disk (with in-process caching).
   * Supports both AES-256-GCM encrypted envelopes and legacy plaintext JSON arrays
   * so existing user memories are never lost.
   * Fail-closed with [] and audit log on corrupt/tampered ciphertext.
   */
  async load(): Promise<EnhancedMemory[]> {
    if (_cache !== null) {
      return _cache;
    }
    try {
      const data = await fs.readFile(MEMORY_FILE, "utf-8");
      const clean = data.replace(/^\uFEFF/, "").trim();
      if (!clean) {
        _cache = [];
        return [];
      }
      const parsed = parseEncryptedOrLegacyJson<Memory[]>(clean, "memories");
      const raw: Memory[] = Array.isArray(parsed.data) ? parsed.data : [];
      const migrated = raw.map(migrateRecord);
      _cache = migrated;
      return migrated;
    } catch (err: any) {
      if (err.code === "ENOENT") {
        _cache = [];
        return [];
      }
      if (String(err?.message || "").includes("ENCRYPTED_STORE_") || String(err?.message || "").includes("Unsupported state")) {
        securityAuditLogger.logEvent({
          eventType: "SECURITY_POLICY_VIOLATION",
          actor: { identityId: "system", role: "admin", ipAddress: "127.0.0.1" },
          target: { resource: "memories.json" },
          decision: "BLOCK",
          reason: `MEMORY_STORE_INTEGRITY_FAILED: ${err?.message || "Tampered or unreadable encrypted memory envelope."}`,
          riskLevel: "CRITICAL",
        });
      }
      console.error("[MemoryStore] Error loading memories.json:", err);
      return [];
    }
  }

  /**
   * Persist the full memory list atomically using AES-256-GCM encryption at rest.
   *
   * SEC-P1-02: Runtime authorization boundary. Direct calls outside an
   * authorized persistenceStorageContext throw FORBIDDEN_STORAGE_WRITE.
   */
  async save(memories: EnhancedMemory[]): Promise<void> {
    // Assert active verified persistence session synchronously in caller's ALS context
    const session = assertActivePersistenceSession();

    const payload = encryptJsonEnvelope(memories, "memories");
    const runWrite = async (): Promise<void> => {
      try {
        await atomicWriteText(MEMORY_FILE, payload);
        _cache = memories.map((m) => ({ ...m }));
        _cacheWriteTime = Date.now();
        console.log(`[MemoryStore] Saved ${memories.length} memories (Proof: ${session.proofId}).`);
      } catch (err) {
        console.error("[MemoryStore] Error saving memories:", err);
        throw err;
      }
    };

    // Serialize disk writes so concurrent saves never race or corrupt memories.json
    const next = _saveQueue.then(runWrite, runWrite);
    _saveQueue = next.catch(() => {});
    return next;
  }

  /**
   * Inspects disk file status and upgrades legacy plaintext memories.json to AES-256-GCM
   * when an authorized persistence session is active.
   */
  async inspectAtRestSecurity(): Promise<{ exists: boolean; encrypted: boolean; legacyPlaintext: boolean }> {
    try {
      const raw = await fs.readFile(MEMORY_FILE, "utf-8");
      const res = parseEncryptedOrLegacyJson<Memory[]>(raw, "memories");
      return { exists: true, encrypted: res.wasEncrypted, legacyPlaintext: res.migratedFromLegacy };
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        return { exists: false, encrypted: false, legacyPlaintext: false };
      }
      throw err;
    }
  }

  /** Forcibly clear the in-process cache (useful in tests). */
  clearCache(): void {
    invalidateCache();
  }

  /**
   * Check whether a memory is currently expired.
   * Returns true if expiresAt is set AND is in the past.
   */
  static isExpired(memory: EnhancedMemory): boolean {
    if (!memory.expiresAt) return false;
    return new Date(memory.expiresAt) < new Date();
  }

  /**
   * Check whether a memory should be flagged needs_revalidation based on age.
   * Rule: conversation_extracted memories older than 180 days → revalidation.
   * No other category-based expiration is applied automatically.
   */
  static shouldRevalidate(memory: EnhancedMemory): boolean {
    if (memory.source !== "conversation_extracted") return false;
    if (memory.status !== "active") return false;
    const age = Date.now() - new Date(memory.updatedAt).getTime();
    const days180 = 180 * 24 * 60 * 60 * 1000;
    return age > days180;
  }

  /**
   * Generate a new cryptographically unique memory ID (BM-AUD-12).
   */
  static newId(): string {
    return crypto.randomUUID();
  }

  /**
   * Current ISO8601 timestamp string.
   */
  static now(): string {
    return new Date().toISOString();
  }
}

/**
 * Module-level singleton for use by MemoryManager and other modules.
 * Tests can use `new MemoryStore()` with a different backing for isolation.
 */
export const memoryStore = new MemoryStore();
