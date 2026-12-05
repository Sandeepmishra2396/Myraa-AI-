/**
 * MYRAA — MemoryLifecycleHistory (Phase 13.2 + Phase 13.3 + Phase 13.4)
 *
 * Append-only durable lifecycle event log for memory state transitions.
 *
 * Phase 13.3 + 13.4 Architecture:
 *   - Default singleton (`memoryLifecycleHistory`) persists append-only NDJSON/JSONL
 *     to `dataFile("memory_lifecycle_history.jsonl")` so events remain queryable
 *     after application restarts without creating a second database.
 *   - Preserves original `ownerId`, requester `actorId`, and distinct `approverActorId`
 *     separately so post-DELETE authorization never misattributes ownership to an
 *     approving administrator or requester.
 *   - Crash-safe commit intent staging (`${filePath}.pending.jsonl`) closes the
 *     crash window between `MemoryStore.save()` and lifecycle event append via
 *     canonical verification against `memories.json` (`reconcileWithStore()`).
 *   - Isolated instances (`new MemoryLifecycleHistory()` with no `filePath`) remain
 *     in-memory for unit tests unless `filePath` is explicitly provided.
 *   - Bounded in-memory ring cache (default 2000 events) accelerates queries while
 *     `queryEventsFromDisk()` scans the full durable log across restarts.
 *   - Line-by-line crash/corruption tolerance skips malformed trailing lines safely.
 *   - Sensitive content protection strips raw `text` / secrets and runs `sanitizeData()`.
 */

import crypto from "crypto";
import fsSync from "fs";
import fs from "fs/promises";
import path from "path";
import { dataFile } from "../server_paths.ts";
import { MemoryStore } from "./MemoryStore.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import type { LifecycleAction } from "./MemoryLifecycleEngine.ts";

// ---------------------------------------------------------------------------
// Event & Staged Intent types
// ---------------------------------------------------------------------------

export interface MemoryLifecycleEvent {
  eventId: string;         // Unique UUID for this event
  memoryId: string;        // ID of the memory affected
  action: LifecycleAction;
  fromStatus: string;
  toStatus: string;
  ownerId?: string;        // Original ownerId of target memory (preserved across hard DELETE)
  actorId?: string;        // Initiating requester / actor identity
  approverActorId?: string;// Distinct human/policy approver identity when different/explicit
  timestamp: string;       // ISO8601
  reason?: string;         // Human-readable explanation (sanitized, no memory text)
  idempotencyKey?: string; // Deduplication key (e.g. `${requestId}:${memoryId}:${action}`)
  metadata?: Record<string, unknown>; // Additional sanitized metadata (no secrets/raw text)
}

export interface StagedLifecycleIntent {
  intentId: string;
  requestId: string;
  proofId: string;
  memoryId: string;
  action: LifecycleAction;
  fromStatus: string;
  toStatus: string;
  expectedPostVersion?: number;
  expectedSupersededBy?: string;
  ownerId?: string;
  actorId?: string;
  approverActorId?: string;
  reason?: string;
  idempotencyKey: string;
  metadata?: Record<string, unknown>;
  stagedAt: string;
}

export interface LifecycleHistoryQueryOptions {
  memoryId?: string;
  action?: LifecycleAction;
  actorId?: string;
  ownerId?: string;
  limit?: number;
}

export interface ReconcileResult {
  recoveredCount: number;
  discardedCount: number;
  skippedAlreadyRecorded: number;
}

// ---------------------------------------------------------------------------
// MemoryLifecycleHistory
// ---------------------------------------------------------------------------

const MAX_EVENTS = 2000;
const MAX_IDEMPOTENCY_KEYS = 5000;
export const DEFAULT_LIFECYCLE_HISTORY_FILE = dataFile("memory_lifecycle_history.jsonl");

const FORBIDDEN_AUDIT_KEYS = new Set([
  "text",
  "rawText",
  "rawSignal",
  "oneTimeToken",
  "token",
  "password",
  "secret",
  "proof",
  "signature",
  "credential",
  "apiKey",
]);

function sanitizeLifecycleMetadata(
  meta?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const stripped: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (FORBIDDEN_AUDIT_KEYS.has(k)) continue;
    stripped[k] = v;
  }
  const clean = securityAuditLogger.sanitizeData(stripped);
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function sanitizeReason(reason?: string): string | undefined {
  if (!reason || typeof reason !== "string") return undefined;
  return securityAuditLogger.sanitizeData(reason);
}

function isValidEventShape(e: any): e is MemoryLifecycleEvent {
  return (
    e &&
    typeof e === "object" &&
    typeof e.eventId === "string" &&
    e.eventId.length > 0 &&
    typeof e.memoryId === "string" &&
    e.memoryId.length > 0 &&
    typeof e.action === "string" &&
    typeof e.fromStatus === "string" &&
    typeof e.toStatus === "string" &&
    typeof e.timestamp === "string"
  );
}

function isValidIntentShape(i: any): i is StagedLifecycleIntent {
  return (
    i &&
    typeof i === "object" &&
    typeof i.intentId === "string" &&
    i.intentId.length > 0 &&
    typeof i.memoryId === "string" &&
    i.memoryId.length > 0 &&
    typeof i.action === "string" &&
    typeof i.fromStatus === "string" &&
    typeof i.toStatus === "string" &&
    typeof i.idempotencyKey === "string" &&
    i.idempotencyKey.length > 0
  );
}

export class MemoryLifecycleHistory {
  private _events: MemoryLifecycleEvent[] = [];
  private _idempotencyToEventId = new Map<string, string>();
  private _stagedIntents = new Map<string, StagedLifecycleIntent>();
  private _filePath?: string;
  private _pendingFilePath?: string;
  private _maxEvents: number;
  private _writeQueue: Promise<void> = Promise.resolve();
  private _reconcilePromise: Promise<ReconcileResult> | null = null;
  private _corruptLinesSkipped = 0;

  constructor(opts: { filePath?: string; maxEvents?: number } = {}) {
    this._filePath = opts.filePath;
    this._pendingFilePath = opts.filePath ? `${opts.filePath}.pending.jsonl` : undefined;
    this._maxEvents = typeof opts.maxEvents === "number" && opts.maxEvents > 0 ? opts.maxEvents : MAX_EVENTS;
    if (this._filePath) {
      this._hydrateSync();
      this._hydratePendingSync();
    }
  }

  /**
   * Append a sanitized lifecycle event and return its eventId.
   * Idempotent when `idempotencyKey` matches a previously recorded event.
   * When `filePath` is configured, awaits durable append before resolving.
   */
  async record(params: {
    memoryId: string;
    action: LifecycleAction;
    fromStatus: string;
    toStatus: string;
    ownerId?: string;
    actorId?: string;
    approverActorId?: string;
    reason?: string;
    idempotencyKey?: string;
    metadata?: Record<string, unknown>;
  }): Promise<string> {
    const cleanIdempotencyKey =
      typeof params.idempotencyKey === "string" && params.idempotencyKey.trim().length > 0
        ? params.idempotencyKey.trim()
        : undefined;

    if (cleanIdempotencyKey && this._idempotencyToEventId.has(cleanIdempotencyKey)) {
      return this._idempotencyToEventId.get(cleanIdempotencyKey)!;
    }

    const eventId = crypto.randomUUID();
    const event: MemoryLifecycleEvent = {
      eventId,
      memoryId: params.memoryId,
      action: params.action,
      fromStatus: params.fromStatus,
      toStatus: params.toStatus,
      ...(params.ownerId ? { ownerId: String(params.ownerId) } : {}),
      ...(params.actorId ? { actorId: String(params.actorId) } : {}),
      ...(params.approverActorId ? { approverActorId: String(params.approverActorId) } : {}),
      timestamp: MemoryStore.now(),
      ...(params.reason ? { reason: sanitizeReason(params.reason) } : {}),
      ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {}),
      ...(params.metadata ? { metadata: sanitizeLifecycleMetadata(params.metadata) } : {}),
    };

    const appendTask = async (): Promise<string> => {
      if (cleanIdempotencyKey && this._idempotencyToEventId.has(cleanIdempotencyKey)) {
        return this._idempotencyToEventId.get(cleanIdempotencyKey)!;
      }

      if (this._filePath) {
        await this._appendLine(event);
      }

      this._pushCachedEvent(event);
      return event.eventId;
    };

    const run = this._writeQueue.then(appendTask, appendTask);
    this._writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ── Phase 13.4 Crash-Recovery Staging Journal ─────────────────────────────

  /**
   * Stage commit intents BEFORE canonical `MemoryStore.save()`.
   * Intents are NOT completed lifecycle events and are NEVER exposed to queries.
   */
  async stagePendingIntents(
    intents: Array<Omit<StagedLifecycleIntent, "intentId" | "stagedAt">>,
  ): Promise<string[]> {
    if (!intents || intents.length === 0) return [];
    const staged: StagedLifecycleIntent[] = intents.map((i) => ({
      ...i,
      intentId: crypto.randomUUID(),
      ...(i.reason ? { reason: sanitizeReason(i.reason) } : {}),
      ...(i.metadata ? { metadata: sanitizeLifecycleMetadata(i.metadata) } : {}),
      stagedAt: MemoryStore.now(),
    }));

    const task = async (): Promise<string[]> => {
      for (const s of staged) {
        this._stagedIntents.set(s.intentId, s);
      }
      if (this._pendingFilePath) {
        await this._writePendingFile();
      }
      return staged.map((s) => s.intentId);
    };

    const run = this._writeQueue.then(task, task);
    this._writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Remove staged intents once `store.save()` failed or once lifecycle events committed.
   */
  async clearStagedIntents(intentIds: string[]): Promise<void> {
    if (!intentIds || intentIds.length === 0) return;
    const task = async (): Promise<void> => {
      let changed = false;
      for (const id of intentIds) {
        if (this._stagedIntents.delete(id)) {
          changed = true;
        }
      }
      if (changed && this._pendingFilePath) {
        await this._writePendingFile();
      }
    };

    const run = this._writeQueue.then(task, task);
    this._writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** True if any uncommitted crash-recovery intents remain pending. */
  hasPendingIntents(): boolean {
    if (this._stagedIntents.size > 0) return true;
    if (this._pendingFilePath && fsSync.existsSync(this._pendingFilePath)) {
      try {
        return fsSync.statSync(this._pendingFilePath).size > 0;
      } catch {
        return false;
      }
    }
    return false;
  }

  /**
   * Reconcile any interrupted commit intents after crash/restart by inspecting
   * canonical `memories.json`. Safe under concurrency & repeated calls.
   *
   * Never records an event unless canonical storage reflects the committed mutation:
   *   - DELETE: target record must no longer exist in `store.load()`
   *   - UPDATE / ARCHIVE / RESTORE / VERIFY / FLAG_FOR_REVIEW / MARK_CONTRADICTED / SUPERSEDE:
   *     target record must exist with `version >= expectedPostVersion` and matching `status`
   *     (and matching `supersededBy` if applicable).
   */
  async reconcileWithStore(store: MemoryStore): Promise<ReconcileResult> {
    if (this._reconcilePromise) {
      return this._reconcilePromise;
    }

    const work = async (): Promise<ReconcileResult> => {
      await this._writeQueue;
      if (this._pendingFilePath) {
        this._hydratePendingSync();
      }

      if (this._stagedIntents.size === 0) {
        return { recoveredCount: 0, discardedCount: 0, skippedAlreadyRecorded: 0 };
      }

      // Read full recorded idempotency keys from disk if cache was bounded
      if (this._filePath) {
        const diskEvents = await this._readAllValidFromDiskAsync();
        for (const ev of diskEvents) {
          if (ev.idempotencyKey && !this._idempotencyToEventId.has(ev.idempotencyKey)) {
            this._idempotencyToEventId.set(ev.idempotencyKey, ev.eventId);
          }
        }
      }

      store.clearCache();
      const canonicalMemories = await store.load();
      const memById = new Map(canonicalMemories.map((m) => [m.id, m]));

      let recoveredCount = 0;
      let discardedCount = 0;
      let skippedAlreadyRecorded = 0;
      const resolvedIntentIds: string[] = [];

      for (const intent of Array.from(this._stagedIntents.values())) {
        if (this._idempotencyToEventId.has(intent.idempotencyKey)) {
          skippedAlreadyRecorded++;
          resolvedIntentIds.push(intent.intentId);
          continue;
        }

        let canonicalCommitted = false;
        if (intent.action === "DELETE" || intent.metadata?.viaMerge === true) {
          canonicalCommitted = !memById.has(intent.memoryId);
        } else {
          const target = memById.get(intent.memoryId);
          if (target) {
            const verOk =
              intent.expectedPostVersion === undefined ||
              (target.version ?? 1) >= intent.expectedPostVersion;
            const statusOk = target.status === intent.toStatus;
            const supersededOk =
              !intent.expectedSupersededBy ||
              target.relationships?.supersededBy === intent.expectedSupersededBy;
            canonicalCommitted = verOk && statusOk && supersededOk;
          }
        }

        if (canonicalCommitted) {
          await this.record({
            memoryId: intent.memoryId,
            action: intent.action,
            fromStatus: intent.fromStatus,
            toStatus: intent.toStatus,
            ownerId: intent.ownerId,
            actorId: intent.actorId,
            approverActorId: intent.approverActorId,
            reason: intent.reason,
            idempotencyKey: intent.idempotencyKey,
            metadata: {
              ...(intent.metadata ?? {}),
              recoveredAfterInterruption: true,
            },
          });
          recoveredCount++;
        } else {
          discardedCount++;
        }
        resolvedIntentIds.push(intent.intentId);
      }

      if (resolvedIntentIds.length > 0) {
        await this.clearStagedIntents(resolvedIntentIds);
      }

      return { recoveredCount, discardedCount, skippedAlreadyRecorded };
    };

    this._reconcilePromise = work().finally(() => {
      this._reconcilePromise = null;
    });
    return this._reconcilePromise;
  }

  private _pushCachedEvent(event: MemoryLifecycleEvent): void {
    if (event.idempotencyKey) {
      if (this._idempotencyToEventId.has(event.idempotencyKey)) {
        this._idempotencyToEventId.delete(event.idempotencyKey);
      }
      this._idempotencyToEventId.set(event.idempotencyKey, event.eventId);
      while (this._idempotencyToEventId.size > MAX_IDEMPOTENCY_KEYS) {
        const oldestKey = this._idempotencyToEventId.keys().next().value;
        if (oldestKey) this._idempotencyToEventId.delete(oldestKey);
        else break;
      }
    }

    this._events.push(event);
    while (this._events.length > this._maxEvents) {
      this._events.shift();
    }
  }

  /** Wait for all queued appends/intent clears to finish. */
  async flush(): Promise<void> {
    await this._writeQueue;
  }

  /** Check whether an idempotencyKey has already been recorded. */
  hasRecordedKey(idempotencyKey: string): boolean {
    return this._idempotencyToEventId.has(idempotencyKey);
  }

  /** Number of corrupt/partial disk lines safely skipped during hydration/loads. */
  get corruptLinesSkipped(): number {
    return this._corruptLinesSkipped;
  }

  /** File path if durable persistence is enabled. */
  get filePath(): string | undefined {
    return this._filePath;
  }

  /** Query cached lifecycle events for a specific memory ID. */
  getEventsForMemory(memoryId: string): MemoryLifecycleEvent[] {
    return this._events.filter((e) => e.memoryId === memoryId);
  }

  /** Query cached lifecycle events by action type. */
  getEventsByAction(action: LifecycleAction): MemoryLifecycleEvent[] {
    return this._events.filter((e) => e.action === action);
  }

  /** Return all cached events (most recent first, up to limit). */
  getRecentEvents(limit = 100): MemoryLifecycleEvent[] {
    const bounded = Math.max(0, Math.min(limit, this._events.length));
    return bounded === 0 ? [] : this._events.slice(-bounded).reverse();
  }

  /**
   * Query full durable history from disk (falling back to RAM cache if RAM-only).
   * Survives cache eviction (> 2000 events) and process restarts.
   */
  async queryEventsFromDisk(opts: LifecycleHistoryQueryOptions = {}): Promise<MemoryLifecycleEvent[]> {
    await this._writeQueue;
    let sourceEvents: MemoryLifecycleEvent[];
    if (this._filePath) {
      sourceEvents = await this._readAllValidFromDiskAsync();
    } else {
      sourceEvents = [...this._events];
    }

    const filtered = sourceEvents.filter((e) => {
      if (opts.memoryId && e.memoryId !== opts.memoryId) return false;
      if (opts.action && e.action !== opts.action) return false;
      if (opts.actorId && e.actorId !== opts.actorId) return false;
      if (opts.ownerId && e.ownerId !== opts.ownerId) return false;
      return true;
    });

    if (typeof opts.limit === "number" && opts.limit >= 0) {
      return filtered.slice(-opts.limit).reverse();
    }
    return filtered;
  }

  /** Return cached event count. */
  get size(): number {
    return this._events.length;
  }

  /** Clear in-process cache and staged intents in memory (useful in isolated tests). */
  clear(): void {
    this._events = [];
    this._idempotencyToEventId.clear();
    this._stagedIntents.clear();
    this._corruptLinesSkipped = 0;
  }

  // ── Append-only JSONL persistence & recovery ──────────────────────────────

  private async _appendLine(event: MemoryLifecycleEvent): Promise<void> {
    if (!this._filePath) return;
    await fs.mkdir(path.dirname(this._filePath), { recursive: true });
    const line = JSON.stringify(event) + "\n";
    await fs.appendFile(this._filePath, line, "utf-8");
  }

  private async _writePendingFile(): Promise<void> {
    if (!this._pendingFilePath) return;
    if (this._stagedIntents.size === 0) {
      await fs.unlink(this._pendingFilePath).catch(() => {});
      return;
    }
    await fs.mkdir(path.dirname(this._pendingFilePath), { recursive: true });
    const content = Array.from(this._stagedIntents.values())
      .map((i) => JSON.stringify(i))
      .join("\n") + "\n";
    const tmp = `${this._pendingFilePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(tmp, content, "utf-8");
    try {
      await fs.rename(tmp, this._pendingFilePath);
    } catch (renameErr: any) {
      if (renameErr?.code === "EPERM" || renameErr?.code === "EBUSY" || renameErr?.code === "EACCES") {
        await fs.copyFile(tmp, this._pendingFilePath);
        await fs.unlink(tmp).catch(() => {});
      } else {
        await fs.unlink(tmp).catch(() => {});
        throw renameErr;
      }
    }
  }

  private _parseLines(raw: string): { events: MemoryLifecycleEvent[]; skipped: number } {
    const events: MemoryLifecycleEvent[] = [];
    let skipped = 0;
    const trimmed = raw.replace(/^\uFEFF/, "").trim();
    if (!trimmed) return { events, skipped };

    if (trimmed.startsWith("{") && trimmed.endsWith("}") && !trimmed.includes("\n")) {
      try {
        const single = JSON.parse(trimmed);
        if (single && Array.isArray(single.events)) {
          for (const ev of single.events) {
            if (isValidEventShape(ev)) events.push(ev);
            else skipped++;
          }
          return { events, skipped };
        }
      } catch {
        // Fall through to JSONL line-by-line parser
      }
    }

    const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && Array.isArray(parsed.events)) {
          for (const ev of parsed.events) {
            if (isValidEventShape(ev)) events.push(ev);
            else skipped++;
          }
        } else if (isValidEventShape(parsed)) {
          events.push(parsed);
        } else {
          skipped++;
        }
      } catch {
        skipped++;
      }
    }
    return { events, skipped };
  }

  private _applyHydratedEvents(events: MemoryLifecycleEvent[], skipped: number): void {
    this._events = [];
    this._idempotencyToEventId.clear();
    this._corruptLinesSkipped = skipped;
    for (const ev of events) {
      this._pushCachedEvent(ev);
    }
  }

  private _hydrateSync(): void {
    if (!this._filePath) return;
    try {
      if (!fsSync.existsSync(this._filePath)) {
        this._events = [];
        return;
      }
      const raw = fsSync.readFileSync(this._filePath, "utf-8");
      const { events, skipped } = this._parseLines(raw);
      this._applyHydratedEvents(events, skipped);
    } catch {
      this._events = [];
    }
  }

  private _hydratePendingSync(): void {
    if (!this._pendingFilePath) return;
    this._stagedIntents.clear();
    try {
      if (!fsSync.existsSync(this._pendingFilePath)) return;
      const raw = fsSync.readFileSync(this._pendingFilePath, "utf-8");
      for (const rawLine of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (isValidIntentShape(parsed)) {
            this._stagedIntents.set(parsed.intentId, parsed);
          }
        } catch {
          // Skip malformed/truncated pending line
        }
      }
    } catch {
      this._stagedIntents.clear();
    }
  }

  private async _readAllValidFromDiskAsync(): Promise<MemoryLifecycleEvent[]> {
    if (!this._filePath) return [];
    try {
      const raw = await fs.readFile(this._filePath, "utf-8");
      const { events, skipped } = this._parseLines(raw);
      this._corruptLinesSkipped = skipped;
      return events;
    } catch {
      return [];
    }
  }

  /**
   * Reload events (and any pending crash intents) from disk.
   * Never throws — missing or corrupt files recover safely while preserving valid lines.
   */
  async loadFromDisk(): Promise<void> {
    if (!this._filePath) return;
    await this._writeQueue;
    try {
      const raw = await fs.readFile(this._filePath, "utf-8");
      const { events, skipped } = this._parseLines(raw);
      this._applyHydratedEvents(events, skipped);
    } catch {
      this._events = [];
      this._idempotencyToEventId.clear();
    }
    this._hydratePendingSync();
  }
}

/** Module-level singleton backed by durable append-only JSONL history. */
export const memoryLifecycleHistory = new MemoryLifecycleHistory({
  filePath: DEFAULT_LIFECYCLE_HISTORY_FILE,
});
