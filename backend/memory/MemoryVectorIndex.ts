/**
 * MYRAA — MemoryVectorIndex (Phase 12.9)
 *
 * Rebuildable vector sidecar (`data/memory_vectors.json`) indexed strictly by
 * canonical memory IDs and SHA-256 content hashes.
 *
 * Security & Governance Invariants:
 *   1. `memories.json` remains the sole canonical source of truth.
 *      This module NEVER approves, creates, updates, or deletes canonical memories.
 *   2. Only active, non-expired memories are indexed (archived, expired, and
 *      unconfirmed needs_revalidation records are excluded from the vector index).
 *   3. DLP enforcement: raw secrets/credentials are screened via isDlpClean and
 *      OutputDataFirewall BEFORE hashing or passing text to EmbeddingEngine so secrets
 *      never enter `memory_vectors.json` or external Gemini embedding requests.
 *   4. Corrupted or missing sidecar files recover safely by rebuilding from canonical memories.
 */

import fs from "fs/promises";
import crypto from "crypto";
import path from "path";
import { dataFile } from "../server_paths.ts";
import { EmbeddingEngine } from "../knowledge/EmbeddingEngine.ts";
import type { EmbeddingMode } from "../knowledge/KnowledgeTypes.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { isDlpClean } from "./SharedMemoryManager.ts";
import { MemoryStore } from "./MemoryStore.ts";
import type { EnhancedMemory, MemoryCategory } from "./MemoryTypes.ts";

export interface MemoryVectorEntry {
  memoryId: string;
  contentHash: string;
  embedding: number[];
  mode: EmbeddingMode;
  ownerId?: string;
  projectId?: string;
  category: MemoryCategory;
  updatedAt: string;
}

export interface MemoryVectorSidecarFile {
  version: number;
  dimension: number;
  updatedAt: string;
  entries: Record<string, MemoryVectorEntry>;
}

export interface MemoryVectorSyncStats {
  totalCanonical: number;
  indexedCount: number;
  reembeddedCount: number;
  removedCount: number;
  skippedInactiveOrExpired: number;
  skippedDlp: number;
  mode: EmbeddingMode;
  durationMs: number;
}

const DEFAULT_VECTOR_FILE = dataFile("memory_vectors.json");
const INDEX_VERSION = 1;

export class MemoryVectorIndex {
  private readonly _filePath: string;
  private readonly _embeddingEngine: EmbeddingEngine;
  private _entries: Map<string, MemoryVectorEntry> = new Map();
  private _loaded = false;
  private _writeQueue: Promise<void> = Promise.resolve();

  constructor(
    filePath: string = DEFAULT_VECTOR_FILE,
    embeddingEngine: EmbeddingEngine = new EmbeddingEngine(),
  ) {
    this._filePath = filePath;
    this._embeddingEngine = embeddingEngine;
  }

  get embeddingEngine(): EmbeddingEngine {
    return this._embeddingEngine;
  }

  get filePath(): string {
    return this._filePath;
  }

  /**
   * Canonical eligibility check: only approved, active, non-expired memories are indexed.
   */
  static isEligibleForIndex(memory: EnhancedMemory): boolean {
    if (!memory || typeof memory.id !== "string" || !memory.id.trim()) return false;
    if (memory.status !== "active") return false;
    if (MemoryStore.isExpired(memory)) return false;
    if (!memory.text || !memory.text.trim()) return false;
    return true;
  }

  /**
   * Computes deterministic SHA-256 content hash over indexable memory content & isolation metadata.
   */
  static computeContentHash(memory: EnhancedMemory): string {
    const payload = [
      memory.category || "fact",
      memory.key || "",
      memory.text.normalize("NFKC").trim(),
      memory.ownerId || "",
      memory.projectId || "",
    ].join("\n|\n");
    return crypto.createHash("sha256").update(payload, "utf-8").digest("hex");
  }

  /**
   * Checks DLP safety before embedding or indexing. Never allows raw secrets to hit EmbeddingEngine.
   */
  private _extractSafeEmbeddingText(memory: EnhancedMemory): string | null {
    const rawCombined = [memory.category, memory.key || "", memory.text]
      .filter(Boolean)
      .join(" ");
    if (!isDlpClean(memory.text) || (memory.key && !isDlpClean(memory.key))) {
      return null;
    }
    const fw = outputDataFirewall.sanitizeResult(rawCombined, {
      toolName: "MemoryVectorIndex",
    });
    if (fw.redactedCount > 0) {
      return null;
    }
    return fw.sanitized.normalize("NFKC").trim();
  }

  /** Clears in-memory vector cache cleanly. */
  clearCache(): void {
    this._entries.clear();
    this._loaded = false;
  }

  /** Loads sidecar index safely from disk; corrupted/missing files start clean without throwing. */
  async load(): Promise<Map<string, MemoryVectorEntry>> {
    if (this._loaded) {
      return this._entries;
    }
    try {
      const raw = await fs.readFile(this._filePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<MemoryVectorSidecarFile>;
      if (parsed && parsed.entries && typeof parsed.entries === "object") {
        this._entries.clear();
        for (const [id, entry] of Object.entries(parsed.entries)) {
          if (
            entry &&
            typeof entry.memoryId === "string" &&
            typeof entry.contentHash === "string" &&
            Array.isArray(entry.embedding) &&
            entry.embedding.length > 0 &&
            entry.embedding.every((v) => typeof v === "number" && Number.isFinite(v))
          ) {
            this._entries.set(id, entry);
          }
        }
      }
      this._loaded = true;
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        console.warn("[MemoryVectorIndex] Corrupted or unreadable sidecar; resetting clean index:", err?.message || err);
      }
      this._entries.clear();
      this._loaded = true;
    }
    return this._entries;
  }

  /** Persists sidecar atomically using temp file + rename (serialized queue). */
  private async _persist(): Promise<void> {
    const entriesObj: Record<string, MemoryVectorEntry> = {};
    for (const [id, entry] of this._entries.entries()) {
      entriesObj[id] = entry;
    }
    const dimension =
      Object.values(entriesObj)[0]?.embedding.length || 256;
    const payload: MemoryVectorSidecarFile = {
      version: INDEX_VERSION,
      dimension,
      updatedAt: new Date().toISOString(),
      entries: entriesObj,
    };
    const json = JSON.stringify(payload, null, 2);

    const runWrite = async () => {
      const tmpFile = `${this._filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      try {
        await fs.mkdir(path.dirname(this._filePath), { recursive: true });
        await fs.writeFile(tmpFile, json, "utf-8");
        try {
          await fs.rename(tmpFile, this._filePath);
        } catch (renameErr: any) {
          if (
            renameErr?.code === "EPERM" ||
            renameErr?.code === "EBUSY" ||
            renameErr?.code === "EACCES"
          ) {
            await fs.copyFile(tmpFile, this._filePath);
            await fs.unlink(tmpFile).catch(() => {});
          } else {
            throw renameErr;
          }
        }
      } catch (err) {
        await fs.unlink(tmpFile).catch(() => {});
        throw err;
      }
    };

    const next = this._writeQueue.then(runWrite, runWrite);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  /**
   * Incrementally synchronizes `memory_vectors.json` with canonical memories.
   * Only embeds new/modified active memories whose contentHash changed (or upgrading mode).
   */
  async syncWithMemories(
    canonicalMemories: EnhancedMemory[],
    options: { persist?: boolean; forceReembed?: boolean } = {},
  ): Promise<MemoryVectorSyncStats> {
    const startMs = Date.now();
    await this.load();

    const shouldPersist = options.persist !== false;
    const currentMode = this._embeddingEngine.getMode();
    const eligibleMap = new Map<string, { memory: EnhancedMemory; hash: string; text: string }>();

    let skippedInactiveOrExpired = 0;
    let skippedDlp = 0;

    for (const mem of canonicalMemories) {
      if (!MemoryVectorIndex.isEligibleForIndex(mem)) {
        skippedInactiveOrExpired++;
        continue;
      }
      const safeText = this._extractSafeEmbeddingText(mem);
      if (!safeText) {
        skippedDlp++;
        // Remove stale vector if secret appeared or policy changed
        this._entries.delete(mem.id);
        continue;
      }
      const hash = MemoryVectorIndex.computeContentHash(mem);
      eligibleMap.set(mem.id, { memory: mem, hash, text: safeText });
    }

    // Prune entries absent from eligible canonical active memories
    let removedCount = 0;
    for (const existingId of Array.from(this._entries.keys())) {
      if (!eligibleMap.has(existingId)) {
        this._entries.delete(existingId);
        removedCount++;
      }
    }

    // Identify records requiring embedding generation
    const toEmbed: Array<{ memory: EnhancedMemory; hash: string; text: string }> = [];
    for (const item of eligibleMap.values()) {
      const existing = this._entries.get(item.memory.id);
      const needsModeUpgrade =
        existing?.mode === "deterministic_fallback" && currentMode === "gemini_online";
      if (
        options.forceReembed ||
        !existing ||
        existing.contentHash !== item.hash ||
        needsModeUpgrade
      ) {
        toEmbed.push(item);
      }
    }

    let reembeddedCount = 0;
    let resolvedMode: EmbeddingMode = currentMode;
    if (toEmbed.length > 0) {
      const vectors = await this._embeddingEngine.embedBatch(toEmbed.map((t) => t.text));
      const actualMode: EmbeddingMode =
        currentMode === "deterministic_fallback" || this._embeddingEngine.lastCallUsedFallback
          ? "deterministic_fallback"
          : "gemini_online";
      resolvedMode = actualMode;
      for (let i = 0; i < toEmbed.length; i++) {
        const item = toEmbed[i];
        const vec =
          vectors[i] && vectors[i].length > 0
            ? vectors[i]
            : this._embeddingEngine.generateDeterministicVector(item.text);
        this._entries.set(item.memory.id, {
          memoryId: item.memory.id,
          contentHash: item.hash,
          embedding: vec,
          mode: actualMode,
          ...(item.memory.ownerId ? { ownerId: item.memory.ownerId } : {}),
          ...(item.memory.projectId ? { projectId: item.memory.projectId } : {}),
          category: item.memory.category,
          updatedAt: item.memory.updatedAt,
        });
        reembeddedCount++;
      }
    }

    if (shouldPersist && (reembeddedCount > 0 || removedCount > 0 || options.forceReembed)) {
      await this._persist();
    }

    return {
      totalCanonical: canonicalMemories.length,
      indexedCount: this._entries.size,
      reembeddedCount,
      removedCount,
      skippedInactiveOrExpired,
      skippedDlp,
      mode: resolvedMode,
      durationMs: Date.now() - startMs,
    };
  }

  /**
   * Rebuilds the entire vector sidecar from scratch from canonical memories.json records.
   */
  async rebuildIndex(canonicalMemories: EnhancedMemory[]): Promise<MemoryVectorSyncStats> {
    this._entries.clear();
    this._loaded = true;
    const stats = await this.syncWithMemories(canonicalMemories, {
      persist: true,
      forceReembed: true,
    });
    // Ensure clean file exists even if 0 eligible memories remain
    if (this._entries.size === 0) {
      await this._persist();
    }
    return stats;
  }

  /**
   * Embeds a query safely (DLP-screened; secret-bearing queries stay offline).
   */
  async embedQuery(query: string): Promise<{ vector: number[]; mode: EmbeddingMode }> {
    const clean = (query || "").normalize("NFKC").trim();
    if (!clean) {
      return {
        vector: this._embeddingEngine.generateDeterministicVector(""),
        mode: "deterministic_fallback",
      };
    }

    const fw = outputDataFirewall.sanitizeResult(clean, { toolName: "MemoryQueryEmbed" });
    if (!isDlpClean(clean) || fw.redactedCount > 0) {
      // Never leak sensitive query tokens to external Gemini API
      return {
        vector: this._embeddingEngine.generateDeterministicVector(fw.sanitized),
        mode: "deterministic_fallback",
      };
    }

    const vector = await this._embeddingEngine.embedText(clean);
    const mode: EmbeddingMode =
      this._embeddingEngine.getMode() === "deterministic_fallback" ||
      this._embeddingEngine.lastCallUsedFallback
        ? "deterministic_fallback"
        : "gemini_online";
    return { vector, mode };
  }

  /**
   * Computes an ephemeral vector for a memory without touching disk (used for offline or synthetic candidates).
   */
  async getOrComputeTransientVector(memory: EnhancedMemory): Promise<number[] | null> {
    await this.load();
    const existing = this._entries.get(memory.id);
    const hash = MemoryVectorIndex.computeContentHash(memory);
    if (existing && existing.contentHash === hash) {
      return existing.embedding;
    }
    const safeText = this._extractSafeEmbeddingText(memory);
    if (!safeText) return null;
    if (MemoryVectorIndex.isEligibleForIndex(memory)) {
      return await this._embeddingEngine.embedText(safeText);
    }
    return this._embeddingEngine.generateDeterministicVector(safeText);
  }

  getEntry(memoryId: string): MemoryVectorEntry | undefined {
    return this._entries.get(memoryId);
  }

  size(): number {
    return this._entries.size;
  }
}

export const memoryVectorIndex = new MemoryVectorIndex();
