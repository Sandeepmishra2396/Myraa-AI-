/**
 * MYRAA — MemoryLifecycleEngine (Phase 13.2)
 *
 * Manages memory lifecycle state transitions via the existing human-governed approval workflow.
 *
 * Valid states and transitions:
 *
 *   active ──────────────────────────────────────────────────────► archived
 *   active ──────────────────────────────────────────────────────► needs_revalidation
 *   active ──────────────────────────────────────────────────────► (deleted via DELETE action)
 *   needs_revalidation ──────────────────────────────────────────► active  (via revalidate/verify)
 *   needs_revalidation ──────────────────────────────────────────► archived
 *   archived ────────────────────────────────────────────────────► active  (via RESTORE)
 *
 * All state changes route through GoverningMemoryGate so they require human approval
 * (unless the gate is in `auto_approve_high_confidence` policy for high-confidence operations).
 *
 * No new databases. Reuses `MemoryManager`, `GoverningMemoryGate`, and `MemoryLifecycleHistory`.
 *
 * Phase 13.2 explicit lifecycle operations:
 *   • flagForReview(id)       — sets status to needs_revalidation, records history
 *   • verify(id, evidence)    — sets verificationStatus to tool_verified/user_confirmed, records history
 *   • supersede(targetId, sourceId) — marks target supersededBy source, archives target, records history
 *   • restore(id)             — restores archived memory to active, records history
 */

import type { EnhancedMemory, MemoryVerificationStatus } from "./MemoryTypes.ts";
import { MemoryStore, memoryStore } from "./MemoryStore.ts";
import { MemoryLifecycleHistory, memoryLifecycleHistory } from "./MemoryLifecycleHistory.ts";
import type { GoverningMemoryGate } from "../companion/GoverningMemoryGate.ts";
import {
  compareMemoryVersions,
  findSnapshotByVersion,
  getLatestPreviousSnapshot,
  listMemoryVersions,
  verifyMemorySnapshotIntegrity,
  type MemoryVersionComparison,
  type MemoryVersionSummaryEntry,
} from "./MemoryVersioning.ts";

const SENSITIVE_LIFECYCLE_CATEGORIES = new Set(["identity", "credentials", "behavior", "command_pattern"]);
const READ_ONLY_LIFECYCLE_ROLES = new Set(["guest", "read_only"]);

// ---------------------------------------------------------------------------
// Lifecycle transition definitions
// ---------------------------------------------------------------------------

export type LifecycleAction =
  | "FLAG_FOR_REVIEW"
  | "VERIFY"
  | "SUPERSEDE"
  | "RESTORE"
  | "ARCHIVE"
  | "MARK_CONTRADICTED"
  | "DELETE"
  | "ROLLBACK";

/** Valid state transitions: fromStatus → Set of allowed toStatuses */
const VALID_TRANSITIONS: Partial<Record<string, Set<string>>> = {
  active:             new Set(["needs_revalidation", "archived"]),
  needs_revalidation: new Set(["active", "archived"]),
  archived:           new Set(["active"]),            // RESTORE path only
};

function isValidTransition(from: string, to: string): boolean {
  return VALID_TRANSITIONS[from]?.has(to) ?? false;
}

// ---------------------------------------------------------------------------
// Operation result
// ---------------------------------------------------------------------------

export interface LifecycleOperationResult {
  success: boolean;
  memoryId: string;
  action: LifecycleAction;
  fromStatus: string;
  toStatus?: string;
  error?: string;
  /** True when the transition was committed synchronously (e.g. auto-approved). */
  applied?: boolean;
  /** True when queued as a GoverningMemoryGate proposal awaiting human approval. */
  pendingApproval?: boolean;
  /** Queued GoverningMemoryGate proposal request ID. */
  requestId?: string;
  /** ID of the written lifecycle history event (when committed). */
  lifecycleEventId?: string;
  /** Phase 14.5 rollback metadata when proposing ROLLBACK. */
  fromVersion?: number;
  targetVersion?: number;
  comparison?: MemoryVersionComparison;
}

// ---------------------------------------------------------------------------
// MemoryLifecycleEngine
// ---------------------------------------------------------------------------

export class MemoryLifecycleEngine {
  private _store: MemoryStore;
  private _history: MemoryLifecycleHistory;
  private _gate?: GoverningMemoryGate;

  constructor(
    store: MemoryStore = memoryStore,
    history: MemoryLifecycleHistory = memoryLifecycleHistory,
    gate?: GoverningMemoryGate,
  ) {
    this._store = store;
    this._history = history;
    this._gate = gate;
  }

  private async _getGate(): Promise<GoverningMemoryGate> {
    if (this._gate) return this._gate;
    const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
    return governingMemoryGate;
  }

  /**
   * Flag a memory for human review by setting status = "needs_revalidation".
   * Routes through GoverningMemoryGate. Records history only once applied.
   */
  async flagForReview(
    id: string,
    opts: { actorId?: string; reason?: string; isStepUpAuthenticated?: boolean } = {},
  ): Promise<LifecycleOperationResult> {
    const memory = await this._getMemory(id);
    if (!memory) return this._notFound(id, "FLAG_FOR_REVIEW");
    if (memory.status === "needs_revalidation") {
      return {
        success: true,
        memoryId: id,
        action: "FLAG_FOR_REVIEW",
        fromStatus: memory.status,
        toStatus: memory.status,
        applied: true,
        pendingApproval: false,
      };
    }
    if (!isValidTransition(memory.status, "needs_revalidation")) {
      return this._invalidTransition(id, "FLAG_FOR_REVIEW", memory.status, "needs_revalidation");
    }

    try {
      const gate = await this._getGate();
      const req = await gate.requestWrite({
        action: "UPDATE",
        proposedMemory: { id, category: memory.category, status: "needs_revalidation" },
        reason: opts.reason ?? `MemoryLifecycleEngine.flagForReview: memory '${id}' flagged for review.`,
        confidence: 0.9,
        source: "system_generated",
        userId: opts.actorId ?? memory.ownerId ?? "local_operator",
        provenance: "MemoryLifecycleEngine.flagForReview",
        expectedVersion: memory.version ?? 1,
        isStepUpAuthenticated: opts.isStepUpAuthenticated,
      });

      let eventId: string | undefined;
      if (req.approved === true) {
        eventId = await this._history.record({
          memoryId: id,
          action: "FLAG_FOR_REVIEW",
          fromStatus: memory.status,
          toStatus: "needs_revalidation",
          actorId: opts.actorId,
          reason: opts.reason,
          idempotencyKey: `${req.id}:${id}:FLAG_FOR_REVIEW`,
        });
      }

      return {
        success: true,
        memoryId: id,
        action: "FLAG_FOR_REVIEW",
        fromStatus: memory.status,
        toStatus: "needs_revalidation",
        applied: req.approved === true,
        pendingApproval: req.approved !== true,
        requestId: req.id,
        lifecycleEventId: eventId,
      };
    } catch (err: any) {
      return { success: false, memoryId: id, action: "FLAG_FOR_REVIEW", fromStatus: memory.status, error: err?.message };
    }
  }

  /**
   * Propose re-verification for a stale or unverified memory via GoverningMemoryGate.
   */
  async proposeReVerification(
    id: string,
    opts: { actorId?: string; reason?: string; isStepUpAuthenticated?: boolean } = {},
  ): Promise<LifecycleOperationResult> {
    return this.flagForReview(id, {
      ...opts,
      reason: opts.reason ?? `Re-verification requested for memory '${id}' due to staleness/freshness policy.`,
    });
  }

  /**
   * Mark a memory as verified (tool_verified, user_confirmed, or test_verified).
   * Also transitions status from "needs_revalidation" → "active".
   * Routes through GoverningMemoryGate.
   */
  async verify(
    id: string,
    opts: {
      verificationStatus: Extract<MemoryVerificationStatus, "tool_verified" | "user_confirmed" | "test_verified">;
      actorId?: string;
      reason?: string;
      confidenceBasis?: string;
      isStepUpAuthenticated?: boolean;
    },
  ): Promise<LifecycleOperationResult> {
    const memory = await this._getMemory(id);
    if (!memory) return this._notFound(id, "VERIFY");

    const targetStatus = memory.status === "needs_revalidation" ? "active" : memory.status;

    try {
      const gate = await this._getGate();
      const req = await gate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id,
          category: memory.category,
          status: targetStatus,
          verificationStatus: opts.verificationStatus,
          ...(opts.confidenceBasis ? { confidenceBasis: opts.confidenceBasis } : {}),
        },
        reason: opts.reason ?? `MemoryLifecycleEngine.verify: memory '${id}' marked ${opts.verificationStatus}.`,
        confidence: 0.9,
        source: opts.verificationStatus === "user_confirmed" ? "user_confirmed" : "system_generated",
        userId: opts.actorId ?? memory.ownerId ?? "local_operator",
        provenance: "MemoryLifecycleEngine.verify",
        expectedVersion: memory.version ?? 1,
        isStepUpAuthenticated: opts.isStepUpAuthenticated,
      });

      let eventId: string | undefined;
      if (req.approved === true) {
        eventId = await this._history.record({
          memoryId: id,
          action: "VERIFY",
          fromStatus: memory.status,
          toStatus: targetStatus,
          actorId: opts.actorId,
          reason: opts.reason ?? `Verified as ${opts.verificationStatus}`,
          idempotencyKey: `${req.id}:${id}:VERIFY`,
          metadata: { verificationStatus: opts.verificationStatus },
        });
      }

      return {
        success: true,
        memoryId: id,
        action: "VERIFY",
        fromStatus: memory.status,
        toStatus: targetStatus,
        applied: req.approved === true,
        pendingApproval: req.approved !== true,
        requestId: req.id,
        lifecycleEventId: eventId,
      };
    } catch (err: any) {
      return { success: false, memoryId: id, action: "VERIFY", fromStatus: memory.status, error: err?.message };
    }
  }

  /**
   * Archive an active or needs_revalidation memory via GoverningMemoryGate.
   */
  async archive(
    id: string,
    opts: { actorId?: string; reason?: string; isStepUpAuthenticated?: boolean } = {},
  ): Promise<LifecycleOperationResult> {
    const memory = await this._getMemory(id);
    if (!memory) return this._notFound(id, "ARCHIVE");

    if (!isValidTransition(memory.status, "archived")) {
      return this._invalidTransition(id, "ARCHIVE", memory.status, "archived");
    }

    try {
      const gate = await this._getGate();
      const req = await gate.requestWrite({
        action: "ARCHIVE",
        proposedMemory: {
          id,
          category: memory.category,
          text: memory.text,
          key: memory.key,
          status: "archived",
        },
        reason: opts.reason ?? `MemoryLifecycleEngine.archive: memory '${id}' archived.`,
        confidence: 0.9,
        source: "system_generated",
        userId: opts.actorId ?? memory.ownerId ?? "local_operator",
        provenance: "MemoryLifecycleEngine.archive",
        expectedVersion: memory.version ?? 1,
        isStepUpAuthenticated: opts.isStepUpAuthenticated,
      });

      let eventId: string | undefined;
      if (req.approved === true) {
        eventId = await this._history.record({
          memoryId: id,
          action: "ARCHIVE",
          fromStatus: memory.status,
          toStatus: "archived",
          actorId: opts.actorId,
          reason: opts.reason,
          idempotencyKey: `${req.id}:${id}:ARCHIVE`,
        });
      }

      return {
        success: true,
        memoryId: id,
        action: "ARCHIVE",
        fromStatus: memory.status,
        toStatus: "archived",
        applied: req.approved === true,
        pendingApproval: req.approved !== true,
        requestId: req.id,
        lifecycleEventId: eventId,
      };
    } catch (err: any) {
      return { success: false, memoryId: id, action: "ARCHIVE", fromStatus: memory.status, error: err?.message };
    }
  }

  /**
   * Mark targetId as superseded by sourceId.
   * Archives the superseded target; records supersession in both memories' relationships.
   * Routes through GoverningMemoryGate.
   */
  async supersede(
    targetId: string,
    sourceId: string,
    opts: { actorId?: string; reason?: string; isStepUpAuthenticated?: boolean } = {},
  ): Promise<LifecycleOperationResult> {
    const target = await this._getMemory(targetId);
    if (!target) return this._notFound(targetId, "SUPERSEDE");
    const source = await this._getMemory(sourceId);
    if (!source) {
      return { success: false, memoryId: targetId, action: "SUPERSEDE", fromStatus: target.status, error: `Source memory '${sourceId}' not found.` };
    }

    if (!isValidTransition(target.status, "archived")) {
      return this._invalidTransition(targetId, "SUPERSEDE", target.status, "archived");
    }

    try {
      const gate = await this._getGate();

      // Update target: set supersededBy + archive
      const targetReq = await gate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id: targetId,
          category: target.category,
          status: "archived",
          relationships: {
            ...(target.relationships ?? {}),
            supersededBy: sourceId,
          },
        },
        reason: opts.reason ?? `MemoryLifecycleEngine.supersede: '${targetId}' superseded by '${sourceId}'.`,
        confidence: 0.9,
        source: "system_generated",
        userId: opts.actorId ?? target.ownerId ?? "local_operator",
        provenance: "MemoryLifecycleEngine.supersede",
        expectedVersion: target.version ?? 1,
        isStepUpAuthenticated: opts.isStepUpAuthenticated,
      });

      // Update source: add targetId to its supersedes list
      await gate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id: sourceId,
          category: source.category,
          relationships: {
            ...(source.relationships ?? {}),
            supersedes: Array.from(new Set([...(source.relationships?.supersedes ?? []), targetId])),
          },
        },
        reason: `MemoryLifecycleEngine.supersede: '${sourceId}' now supersedes '${targetId}'.`,
        confidence: 0.9,
        source: "system_generated",
        userId: opts.actorId ?? source.ownerId ?? "local_operator",
        provenance: "MemoryLifecycleEngine.supersede",
        expectedVersion: source.version ?? 1,
        isStepUpAuthenticated: opts.isStepUpAuthenticated,
      });

      let eventId: string | undefined;
      if (targetReq.approved === true) {
        eventId = await this._history.record({
          memoryId: targetId,
          action: "SUPERSEDE",
          fromStatus: target.status,
          toStatus: "archived",
          actorId: opts.actorId,
          reason: opts.reason,
          idempotencyKey: `${targetReq.id}:${targetId}:SUPERSEDE`,
          metadata: { supersededByMemoryId: sourceId },
        });
      }

      return {
        success: true,
        memoryId: targetId,
        action: "SUPERSEDE",
        fromStatus: target.status,
        toStatus: "archived",
        applied: targetReq.approved === true,
        pendingApproval: targetReq.approved !== true,
        requestId: targetReq.id,
        lifecycleEventId: eventId,
      };
    } catch (err: any) {
      return { success: false, memoryId: targetId, action: "SUPERSEDE", fromStatus: target.status, error: err?.message };
    }
  }

  /**
   * Restore an archived memory to active status.
   * Routes through GoverningMemoryGate.
   */
  async restore(
    id: string,
    opts: { actorId?: string; reason?: string; isStepUpAuthenticated?: boolean } = {},
  ): Promise<LifecycleOperationResult> {
    const memory = await this._getMemory(id);
    if (!memory) return this._notFound(id, "RESTORE");

    if (!isValidTransition(memory.status, "active")) {
      return this._invalidTransition(id, "RESTORE", memory.status, "active");
    }

    try {
      const gate = await this._getGate();
      const req = await gate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id,
          category: memory.category,
          status: "active",
          ...(memory.cognitiveMeta ? { cognitiveMeta: { ...memory.cognitiveMeta, status: "active" } } : {}),
        },
        reason: opts.reason ?? `MemoryLifecycleEngine.restore: memory '${id}' restored to active.`,
        confidence: 0.9,
        source: "system_generated",
        userId: opts.actorId ?? memory.ownerId ?? "local_operator",
        provenance: "MemoryLifecycleEngine.restore",
        expectedVersion: memory.version ?? 1,
        isStepUpAuthenticated: opts.isStepUpAuthenticated,
      });

      let eventId: string | undefined;
      if (req.approved === true) {
        eventId = await this._history.record({
          memoryId: id,
          action: "RESTORE",
          fromStatus: memory.status,
          toStatus: "active",
          actorId: opts.actorId,
          reason: opts.reason,
          idempotencyKey: `${req.id}:${id}:RESTORE`,
        });
      }

      return {
        success: true,
        memoryId: id,
        action: "RESTORE",
        fromStatus: memory.status,
        toStatus: "active",
        applied: req.approved === true,
        pendingApproval: req.approved !== true,
        requestId: req.id,
        lifecycleEventId: eventId,
      };
    } catch (err: any) {
      return { success: false, memoryId: id, action: "RESTORE", fromStatus: memory.status, error: err?.message };
    }
  }

  /**
   * Mark a memory as contradicted (preserves the record; sets verificationStatus).
   */
  async markContradicted(
    id: string,
    contradictingMemoryId: string,
    opts: { actorId?: string; reason?: string; isStepUpAuthenticated?: boolean } = {},
  ): Promise<LifecycleOperationResult> {
    const memory = await this._getMemory(id);
    if (!memory) return this._notFound(id, "MARK_CONTRADICTED");

    try {
      const gate = await this._getGate();
      const req = await gate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id,
          category: memory.category,
          status: "needs_revalidation",
          verificationStatus: "contradicted",
          relationships: {
            ...(memory.relationships ?? {}),
            contradicts: Array.from(new Set([...(memory.relationships?.contradicts ?? []), contradictingMemoryId])),
          },
        },
        reason: opts.reason ?? `MemoryLifecycleEngine.markContradicted: '${id}' contradicted by '${contradictingMemoryId}'.`,
        confidence: 0.85,
        source: "system_generated",
        userId: opts.actorId ?? memory.ownerId ?? "local_operator",
        provenance: "MemoryLifecycleEngine.markContradicted",
        expectedVersion: memory.version ?? 1,
        isStepUpAuthenticated: opts.isStepUpAuthenticated,
      });

      let eventId: string | undefined;
      if (req.approved === true) {
        eventId = await this._history.record({
          memoryId: id,
          action: "MARK_CONTRADICTED",
          fromStatus: memory.status,
          toStatus: "needs_revalidation",
          actorId: opts.actorId,
          reason: opts.reason,
          idempotencyKey: `${req.id}:${id}:MARK_CONTRADICTED`,
          metadata: { contradictedByMemoryId: contradictingMemoryId },
        });
      }

      return {
        success: true,
        memoryId: id,
        action: "MARK_CONTRADICTED",
        fromStatus: memory.status,
        toStatus: "needs_revalidation",
        applied: req.approved === true,
        pendingApproval: req.approved !== true,
        requestId: req.id,
        lifecycleEventId: eventId,
      };
    } catch (err: any) {
      return { success: false, memoryId: id, action: "MARK_CONTRADICTED", fromStatus: memory.status, error: err?.message };
    }
  }

  /**
   * Propose authorized hard deletion of a memory record through GoverningMemoryGate.
   *
   * Retention & Recovery Policy:
   *   - Hard deletion (`DELETE`) removes the record from `memories.json` and is
   *     NOT restorable via `restore()`. Callers requiring recoverability must
   *     use `archive()` instead.
   *   - Enforces ownership, sensitive-category step-up, Emergency Stop, Security
   *     Lockdown, optimistic locking (`expectedVersion`), and immutable lifecycle/security auditing.
   */
  async proposeDeletion(
    id: string,
    opts: { actorId?: string; reason?: string; isStepUpAuthenticated?: boolean } = {},
  ): Promise<LifecycleOperationResult> {
    const memory = await this._getMemory(id);
    if (!memory) return this._notFound(id, "DELETE");

    try {
      const gate = await this._getGate();
      const req = await gate.requestWrite({
        action: "DELETE",
        proposedMemory: {
          id,
          category: memory.category,
          text: memory.text,
          key: memory.key,
        },
        reason: opts.reason ?? `MemoryLifecycleEngine.proposeDeletion: permanent removal requested for '${id}'.`,
        confidence: 0.9,
        source: memory.source || "user_explicit",
        userId: opts.actorId ?? memory.ownerId ?? "local_operator",
        provenance: "MemoryLifecycleEngine.proposeDeletion",
        expectedVersion: memory.version ?? 1,
        isStepUpAuthenticated: opts.isStepUpAuthenticated,
      });

      let eventId: string | undefined;
      if (req.approved === true) {
        eventId = await this._history.record({
          memoryId: id,
          action: "DELETE",
          fromStatus: memory.status,
          toStatus: "deleted",
          ownerId: memory.ownerId,
          actorId: opts.actorId ?? memory.ownerId,
          approverActorId: opts.actorId ?? memory.ownerId,
          reason: opts.reason ?? "Authorized hard deletion",
          idempotencyKey: `${req.id}:${id}:DELETE`,
          metadata: { reversible: false, category: memory.category },
        });
      }

      return {
        success: true,
        memoryId: id,
        action: "DELETE",
        fromStatus: memory.status,
        toStatus: "deleted",
        applied: req.approved === true,
        pendingApproval: req.approved !== true,
        requestId: req.id,
        lifecycleEventId: eventId,
      };
    } catch (err: any) {
      return { success: false, memoryId: id, action: "DELETE", fromStatus: memory.status, error: err?.message };
    }
  }

  /**
   * List bounded version snapshots and current version for an authorized owner/project.
   */
  async getVersionHistory(
    id: string,
    opts: {
      actorId?: string;
      actorRole?: string;
      projectId?: string;
      isStepUpAuthenticated?: boolean;
    } = {},
  ): Promise<{ memoryId: string; currentVersion: number; versions: MemoryVersionSummaryEntry[] }> {
    const memory = await this._getMemory(id);
    if (!memory) {
      throw new Error(`MEMORY_NOT_FOUND: Memory '${id}' not found.`);
    }
    this._assertAccess(memory, opts, true);
    return {
      memoryId: id,
      currentVersion: memory.version ?? 1,
      versions: listMemoryVersions(memory),
    };
  }

  /**
   * Compare two versions (defaults to latest previous snapshot vs current) with integrity check.
   */
  async compareVersions(
    id: string,
    opts: {
      fromVersion?: number;
      toVersion?: number;
      actorId?: string;
      actorRole?: string;
      projectId?: string;
      isStepUpAuthenticated?: boolean;
    } = {},
  ): Promise<MemoryVersionComparison> {
    const memory = await this._getMemory(id);
    if (!memory) {
      throw new Error(`MEMORY_NOT_FOUND: Memory '${id}' not found.`);
    }
    this._assertAccess(memory, opts, true);
    return compareMemoryVersions(memory, {
      fromVersion: opts.fromVersion,
      toVersion: opts.toVersion,
    });
  }

  /**
   * Phase 14.5 — Propose a governed rollback to an immutable previous-content snapshot.
   * Never writes directly to MemoryStore; routes exclusively through GoverningMemoryGate
   * with expectedVersion locking and mandatory human approval.
   */
  async proposeRollback(
    id: string,
    opts: {
      targetVersion?: number;
      expectedVersion?: number;
      actorId?: string;
      actorRole?: string;
      sessionId?: string;
      projectId?: string;
      reason?: string;
      isStepUpAuthenticated?: boolean;
    } = {},
  ): Promise<LifecycleOperationResult> {
    const memory = await this._getMemory(id);
    if (!memory) {
      return {
        success: false,
        memoryId: id,
        action: "ROLLBACK",
        fromStatus: "unknown",
        error: `MEMORY_NOT_FOUND: Memory '${id}' not found.`,
      };
    }

    try {
      if (opts.actorRole && READ_ONLY_LIFECYCLE_ROLES.has(opts.actorRole.toLowerCase())) {
        throw new Error(
          `FORBIDDEN_ROLE: Role '${opts.actorRole}' is not permitted to propose memory rollback.`,
        );
      }
      this._assertAccess(memory, opts, false);

      const currentVersion = memory.version ?? 1;
      if (opts.expectedVersion !== undefined && opts.expectedVersion !== currentVersion) {
        throw new Error(
          `STALE_RECORD_CONFLICT: Memory '${id}' version mismatch for rollback. Expected ${opts.expectedVersion}, found ${currentVersion}.`,
        );
      }

      const snapshot =
        opts.targetVersion !== undefined
          ? findSnapshotByVersion(memory, opts.targetVersion)
          : getLatestPreviousSnapshot(memory);

      if (!snapshot) {
        throw new Error(
          opts.targetVersion !== undefined
            ? `ROLLBACK_VERSION_NOT_FOUND: Version snapshot v${opts.targetVersion} not found for memory '${id}'.`
            : `ROLLBACK_VERSION_NOT_FOUND: Memory '${id}' has no previous version snapshot to rollback to.`,
        );
      }

      if (!verifyMemorySnapshotIntegrity(snapshot)) {
        throw new Error(
          `SNAPSHOT_TAMPERED: Version snapshot v${snapshot.version} for memory '${id}' failed cryptographic integrity check.`,
        );
      }

      const curSensitive =
        SENSITIVE_LIFECYCLE_CATEGORIES.has(String(memory.category || "").toLowerCase()) ||
        SENSITIVE_LIFECYCLE_CATEGORIES.has(String(memory.cognitiveMeta?.category || "").toLowerCase());
      const snapSensitive =
        SENSITIVE_LIFECYCLE_CATEGORIES.has(String(snapshot.category || "").toLowerCase()) ||
        SENSITIVE_LIFECYCLE_CATEGORIES.has(String(snapshot.cognitiveMeta?.category || "").toLowerCase());
      if (curSensitive && !snapSensitive) {
        throw new Error(
          `CATEGORY_DOWNGRADE_FORBIDDEN: Cannot rollback sensitive category '${memory.category}' to '${snapshot.category}'.`,
        );
      }

      if (memory.projectId && snapshot.projectId && memory.projectId !== snapshot.projectId) {
        throw new Error(
          `PROJECT_SCOPE_CONFLICT: Cannot rollback memory '${id}' across project boundary ('${memory.projectId}' vs '${snapshot.projectId}').`,
        );
      }

      const comparison = compareMemoryVersions(memory, {
        fromVersion: snapshot.version,
        toVersion: currentVersion,
      });

      const gate = await this._getGate();
      const req = await gate.requestWrite({
        action: "ROLLBACK",
        proposedMemory: {
          id,
          category: snapshot.category,
          text: snapshot.text,
          key: snapshot.key,
          summary: snapshot.summary,
          importance: snapshot.importance,
          confidence: snapshot.confidence,
          tags: snapshot.tags,
          status: snapshot.status,
          ...(memory.projectId ?? snapshot.projectId
            ? { projectId: memory.projectId ?? snapshot.projectId }
            : {}),
          ...(memory.memoryScope ?? snapshot.memoryScope
            ? { memoryScope: memory.memoryScope ?? snapshot.memoryScope }
            : {}),
          ...(snapshot.cognitiveMeta ? { cognitiveMeta: { ...snapshot.cognitiveMeta } } : {}),
        },
        rollbackMeta: {
          targetVersion: snapshot.version,
          fromVersion: currentVersion,
          snapshotHash: snapshot.snapshotHash,
        },
        reason:
          opts.reason ??
          `MemoryLifecycleEngine.proposeRollback: revert '${id}' from v${currentVersion} to v${snapshot.version}.`,
        confidence: 0.95,
        source: "user_explicit",
        userId: opts.actorId ?? memory.ownerId ?? "local_operator",
        actorRole: opts.actorRole,
        sessionId: opts.sessionId,
        provenance: "MemoryLifecycleEngine.proposeRollback",
        expectedVersion: currentVersion,
        isStepUpAuthenticated: opts.isStepUpAuthenticated,
      });

      return {
        success: true,
        memoryId: id,
        action: "ROLLBACK",
        fromStatus: memory.status,
        toStatus: snapshot.status,
        applied: req.approved === true,
        pendingApproval: req.approved !== true,
        requestId: req.id,
        fromVersion: currentVersion,
        targetVersion: snapshot.version,
        comparison,
      };
    } catch (err: any) {
      return {
        success: false,
        memoryId: id,
        action: "ROLLBACK",
        fromStatus: memory.status,
        error: err?.message,
      };
    }
  }

  /**
   * Record a lifecycle history entry once a pending lifecycle proposal has been externally approved.
   * Safe for duplicate calls when `idempotencyKey` is provided.
   */
  async recordApprovedTransition(params: {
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
    return this._history.record(params);
  }

  /**
   * Validate whether a state transition is allowed without executing it.
   */
  isValidTransition(fromStatus: string, toStatus: string): boolean {
    return isValidTransition(fromStatus, toStatus);
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private _assertAccess(
    memory: EnhancedMemory,
    opts: { actorId?: string; projectId?: string; isStepUpAuthenticated?: boolean },
    requireStepUpForSensitive: boolean,
  ): void {
    if (
      memory.ownerId &&
      memory.ownerId !== "default" &&
      memory.ownerId !== "system" &&
      opts.actorId &&
      opts.actorId !== memory.ownerId
    ) {
      throw new Error(
        `UNAUTHORIZED_MEMORY_OWNER: Actor '${opts.actorId}' is not authorized to access memory '${memory.id}'.`,
      );
    }
    if (opts.projectId && memory.projectId && memory.projectId !== opts.projectId) {
      throw new Error(
        `PROJECT_SCOPE_CONFLICT: Memory '${memory.id}' does not belong to project '${opts.projectId}'.`,
      );
    }
    if (opts.projectId && !memory.projectId) {
      throw new Error(
        `PROJECT_SCOPE_CONFLICT: Unscoped memory '${memory.id}' is not scoped to project '${opts.projectId}'.`,
      );
    }
    if (requireStepUpForSensitive) {
      const cat = String(memory.category || "").toLowerCase();
      const cogCat = String(memory.cognitiveMeta?.category || "").toLowerCase();
      if (
        (SENSITIVE_LIFECYCLE_CATEGORIES.has(cat) || SENSITIVE_LIFECYCLE_CATEGORIES.has(cogCat)) &&
        !opts.isStepUpAuthenticated
      ) {
        throw new Error(
          `STEP_UP_REQUIRED: Reading version history of sensitive memory '${memory.id}' requires step-up authentication.`,
        );
      }
    }
  }

  private async _getMemory(id: string): Promise<EnhancedMemory | undefined> {
    const all = await this._store.load();
    return all.find((m) => m.id === id);
  }

  private _notFound(id: string, action: LifecycleAction): LifecycleOperationResult {
    return { success: false, memoryId: id, action, fromStatus: "unknown", error: `Memory '${id}' not found.` };
  }

  private _invalidTransition(id: string, action: LifecycleAction, from: string, to: string): LifecycleOperationResult {
    return {
      success: false,
      memoryId: id,
      action,
      fromStatus: from,
      error: `Invalid lifecycle transition: '${from}' → '${to}' is not allowed for action '${action}'.`,
    };
  }
}

/** Module-level singleton. */
export const memoryLifecycleEngine = new MemoryLifecycleEngine();
