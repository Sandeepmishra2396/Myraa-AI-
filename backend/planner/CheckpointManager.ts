/**
 * MYRAA — CheckpointManager (Phase 5)
 *
 * Issues one-time, expiring confirmation tokens for destructive or
 * file-modifying plan steps.  No destructive step may execute until its
 * associated Checkpoint is in status `approved`.
 *
 * Security guarantees:
 *   1. Tokens are cryptographically random UUIDs — not guessable.
 *   2. Each token is tied to (planId + stepId + toolName + argsHash).
 *      If any of those values differ at execution time → rejected.
 *   3. Tokens become `consumed` immediately on first use (no replay).
 *   4. Tokens expire after CHECKPOINT_TTL_MS (default 10 minutes).
 *   5. A `rejected` or `expired` or `consumed` token may NEVER be reused.
 *   6. No bypass path exists: StepExecutor calls `consumeApproval()` and
 *      must receive `true` before invoking any destructive tool.
 */

import crypto from "crypto";
import type {
  Checkpoint,
  ImpactLevel,
  PersistedApprovalCheckpoint,
  PlanStep,
} from "./PlannerTypes.ts";

/** Token lifetime: 10 minutes. */
const CHECKPOINT_TTL_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Recursively canonicalize any JS value so object keys are sorted at all nested
 * depths and array element order is preserved. Prevents shallow Object.keys()
 * replacer drops on nested objects in JSON.stringify.
 */
export function canonicalizeForHash(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeForHash(item)));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const prop = obj[key];
    if (prop !== undefined) {
      sorted[key] = canonicalizeForHash(prop);
    }
  }
  return sorted;
}

export function canonicalSerialize(value: unknown): string {
  return JSON.stringify(canonicalizeForHash(value));
}

function hashArgs(toolArgs: Record<string, unknown>): string {
  const serialised = canonicalSerialize(toolArgs ?? {});
  return crypto.createHash("sha256").update(serialised).digest("hex");
}

function isExpired(cp: Checkpoint): boolean {
  return Date.now() > new Date(cp.expiresAt).getTime();
}

// ---------------------------------------------------------------------------
// CheckpointManager
// ---------------------------------------------------------------------------

const VALID_CHECKPOINT_STATUSES = new Set([
  "pending",
  "approved",
  "rejected",
  "consumed",
  "expired",
]);

function scrubFeedbackText(text: string | undefined): string | undefined {
  if (!text || typeof text !== "string") return undefined;
  return text
    .replace(/\b(sora_conf|myraa_at|myraa_rf|sora_dev)_[A-Za-z0-9_.\-]+/gi, "[REDACTED_TOKEN]")
    .replace(/\bBearer\s+[A-Za-z0-9_.\-]+/gi, "Bearer [REDACTED]")
    .replace(/AIza[0-9A-Za-z\-_]{35}/g, "[REDACTED_KEY]")
    .slice(0, 500);
}

/**
 * In-process store for pending checkpoints, synchronized to TaskPlan persistence.
 */
const _checkpoints = new Map<string, Checkpoint>();

export class CheckpointManager {
  /**
   * Issue a new checkpoint token for the given step.
   * The step must have `checkpointRequired: true` and `isDestructive: true`.
   *
   * Returns the Checkpoint so the coordinator can persist its ID in the plan.
   */
  issue(
    planId: string,
    step: PlanStep,
    impactLevel: ImpactLevel = "high",
  ): Checkpoint {
    const id = crypto.randomUUID();
    const argsSnapshot = canonicalSerialize(step.toolArgs ?? {});
    const argsHash = hashArgs(step.toolArgs ?? {});

    const cp: Checkpoint = {
      id,
      planId,
      stepId: step.id,
      toolName: step.toolName,
      argsSnapshot,
      argsHash,
      proposedAction: step.description,
      impactLevel,
      status: "pending",
      expiresAt: new Date(Date.now() + CHECKPOINT_TTL_MS).toISOString(),
      createdAt: new Date().toISOString(),
    };

    _checkpoints.set(id, cp);
    return cp;
  }

  /**
   * Approve a checkpoint by ID.
   * Validates:
   *   - Token exists.
   *   - Token is in `pending` state.
   *   - Token has not expired.
   *
   * Returns the approved Checkpoint on success, throws on any violation.
   * Status is set to `approved` (NOT yet `consumed` — that happens in consumeApproval).
   */
  approve(checkpointId: string, userFeedback?: string, approvedBy?: string): Checkpoint {
    const cp = _checkpoints.get(checkpointId);
    if (!cp) throw new Error(`Checkpoint '${checkpointId}' not found.`);
    if (cp.status !== "pending") {
      throw new Error(`Checkpoint '${checkpointId}' is in status '${cp.status}' — cannot approve.`);
    }
    if (isExpired(cp)) {
      cp.status = "expired";
      _checkpoints.set(checkpointId, cp);
      throw new Error(`Checkpoint '${checkpointId}' has expired (TTL exceeded).`);
    }

    cp.status = "approved";
    cp.userFeedback = userFeedback;
    if (approvedBy) cp.approvedBy = approvedBy;
    cp.resolvedAt = new Date().toISOString();
    _checkpoints.set(checkpointId, cp);
    return cp;
  }

  /**
   * Reject a checkpoint by ID.
   * Validates that the token is pending and not expired.
   */
  reject(checkpointId: string, reason?: string, rejectedBy?: string): Checkpoint {
    const cp = _checkpoints.get(checkpointId);
    if (!cp) throw new Error(`Checkpoint '${checkpointId}' not found.`);
    if (cp.status !== "pending") {
      throw new Error(`Checkpoint '${checkpointId}' is in status '${cp.status}' — cannot reject.`);
    }

    cp.status = "rejected";
    cp.userFeedback = reason;
    if (rejectedBy) cp.rejectedBy = rejectedBy;
    cp.resolvedAt = new Date().toISOString();
    _checkpoints.set(checkpointId, cp);
    return cp;
  }

  /**
   * Consume an approved checkpoint for a specific step before executing a
   * destructive tool.  Returns `true` if the checkpoint was validly approved
   * for this exact (checkpointId, stepId, toolName, currentArgs) combination.
   * Returns `false` and leaves the step blocked in all other cases, including:
   *   - Token not found / expired / rejected / already consumed.
   *   - stepId mismatch (token issued for a different step).
   *   - toolName mismatch (tool substitution attack).
   *   - argsHash mismatch (argument tampering after approval).
   *
   * On success the checkpoint transitions to `consumed` immediately.
   */
  consumeApproval(
    checkpointId: string,
    stepId: string,
    toolName: string,
    currentArgs: Record<string, unknown>,
    options?: { planId?: string },
  ): boolean {
    const cp = _checkpoints.get(checkpointId);
    if (!cp) return false;

    // All identity and integrity checks
    if (cp.status !== "approved")          return false;
    if (isExpired(cp)) {
      cp.status = "expired";
      _checkpoints.set(checkpointId, cp);
      return false;
    }
    if (options?.planId && cp.planId !== options.planId) return false;
    if (cp.stepId !== stepId)              return false;
    if (cp.toolName !== toolName)          return false;
    const currentHash = hashArgs(currentArgs ?? {});
    if (cp.argsHash !== currentHash)       return false;

    // Mark consumed — irreversible
    cp.status = "consumed";
    cp.resolvedAt = cp.resolvedAt || new Date().toISOString();
    _checkpoints.set(checkpointId, cp);
    return true;
  }

  /**
   * Atomically verify and consume an approved Planner checkpoint by checkpointId +
   * toolName + args (without requiring callers outside StepExecutor to supply stepId).
   * Used by SecurityPolicyEngine / ToolOrchestrator so Planner UUIDs are strictly single-use.
   */
  consumeApprovedByCheckpointId(
    checkpointId: string,
    toolName: string,
    currentArgs: Record<string, unknown>,
    options?: { planId?: string; stepId?: string },
  ): { consumed: boolean; reason?: string; checkpoint?: Checkpoint } {
    const cp = _checkpoints.get(checkpointId);
    if (!cp) {
      return { consumed: false, reason: "Checkpoint not found." };
    }
    if (cp.status !== "approved") {
      return { consumed: false, reason: `Checkpoint status is '${cp.status}' (expected 'approved').` };
    }
    if (isExpired(cp)) {
      cp.status = "expired";
      _checkpoints.set(checkpointId, cp);
      return { consumed: false, reason: "Checkpoint has expired." };
    }
    if (options?.planId && cp.planId !== options.planId) {
      return { consumed: false, reason: "Checkpoint planId mismatch." };
    }
    if (options?.stepId && cp.stepId !== options.stepId) {
      return { consumed: false, reason: "Checkpoint stepId mismatch." };
    }
    if (cp.toolName !== toolName) {
      return { consumed: false, reason: `Checkpoint tool mismatch (expected '${cp.toolName}', got '${toolName}').` };
    }
    const currentHash = hashArgs(currentArgs ?? {});
    if (cp.argsHash !== currentHash) {
      return { consumed: false, reason: "Checkpoint arguments hash mismatch." };
    }

    cp.status = "consumed";
    cp.resolvedAt = cp.resolvedAt || new Date().toISOString();
    _checkpoints.set(checkpointId, cp);
    return { consumed: true, checkpoint: cp };
  }

  /** Return a checkpoint by ID (for status inspection). */
  get(checkpointId: string): Checkpoint | undefined {
    return _checkpoints.get(checkpointId);
  }

  /** Return all checkpoints currently tracked in memory for a plan. */
  listForPlan(planId: string): Checkpoint[] {
    const out: Checkpoint[] = [];
    for (const cp of _checkpoints.values()) {
      if (cp.planId === planId) out.push(cp);
    }
    return out;
  }

  /**
   * Project an in-memory Checkpoint into a sanitized persistence record.
   * Never persists raw `argsSnapshot`, confirmation tokens, or credentials.
   */
  serializeForPersistence(cp: Checkpoint): PersistedApprovalCheckpoint {
    return {
      id: cp.id,
      planId: cp.planId,
      stepId: cp.stepId,
      toolName: cp.toolName,
      argsHash: cp.argsHash,
      proposedAction: scrubFeedbackText(cp.proposedAction) || cp.proposedAction.slice(0, 240),
      impactLevel: cp.impactLevel,
      status: cp.status,
      expiresAt: cp.expiresAt,
      ...(cp.userFeedback ? { userFeedback: scrubFeedbackText(cp.userFeedback) } : {}),
      ...(cp.approvedBy ? { approvedBy: cp.approvedBy } : {}),
      ...(cp.rejectedBy ? { rejectedBy: cp.rejectedBy } : {}),
      createdAt: cp.createdAt,
      ...(cp.resolvedAt ? { resolvedAt: cp.resolvedAt } : {}),
    };
  }

  /**
   * Synchronize all in-memory checkpoints for `planId` onto `plan.approvalCheckpoints`,
   * preserving historical consumed/rejected/expired records already stored on the plan.
   */
  syncPlanPersistence(plan: { id: string; approvalCheckpoints?: PersistedApprovalCheckpoint[] }): PersistedApprovalCheckpoint[] {
    const byId = new Map<string, PersistedApprovalCheckpoint>();
    for (const existing of plan.approvalCheckpoints || []) {
      if (existing && existing.id && existing.planId === plan.id) {
        byId.set(existing.id, existing);
      }
    }
    for (const live of this.listForPlan(plan.id)) {
      byId.set(live.id, this.serializeForPersistence(live));
    }
    const merged = Array.from(byId.values());
    plan.approvalCheckpoints = merged;
    return merged;
  }

  /**
   * Restore a checkpoint from persisted plan state (e.g. after restart).
   * Enforces fail-closed restart rules:
   *   - Malformed records or non-finite expiry are rejected / marked expired.
   *   - Any previously `approved` checkpoint that was not yet consumed is immediately
   *     expired on restart so destructive steps NEVER auto-resume without fresh confirmation.
   *   - `consumed`, `rejected`, and `expired` records remain non-reusable in runtime map.
   */
  restore(cp: Checkpoint | PersistedApprovalCheckpoint): void {
    if (!cp || !cp.id || !cp.planId || !cp.stepId || !cp.toolName) return;
    if (!VALID_CHECKPOINT_STATUSES.has(cp.status)) return;

    const normalized: Checkpoint = {
      id: cp.id,
      planId: cp.planId,
      stepId: cp.stepId,
      toolName: cp.toolName,
      argsSnapshot: "argsSnapshot" in cp && typeof cp.argsSnapshot === "string" ? cp.argsSnapshot : "",
      argsHash: cp.argsHash || "",
      proposedAction: cp.proposedAction || "",
      impactLevel: cp.impactLevel || "high",
      status: cp.status,
      expiresAt: cp.expiresAt,
      userFeedback: cp.userFeedback,
      approvedBy: cp.approvedBy,
      rejectedBy: cp.rejectedBy,
      createdAt: cp.createdAt,
      resolvedAt: cp.resolvedAt,
    };

    const expMs = new Date(normalized.expiresAt).getTime();
    if (Number.isNaN(expMs) || Date.now() > expMs || normalized.status === "approved") {
      if (normalized.status === "pending" || normalized.status === "approved") {
        normalized.status = "expired";
        normalized.resolvedAt = normalized.resolvedAt || new Date().toISOString();
      }
    }
    _checkpoints.set(normalized.id, normalized);
  }

  /**
   * Restore and validate all persisted approval checkpoints for a TaskPlan at startup.
   * Cross-checks planId and step argsHash integrity against the owning plan.
   */
  restoreFromPersisted(
    records: PersistedApprovalCheckpoint[] | undefined,
    plan?: { id: string; steps?: PlanStep[] },
  ): {
    restoredCount: number;
    expiredCount: number;
    tamperedIds: string[];
  } {
    if (!Array.isArray(records) || records.length === 0) {
      return { restoredCount: 0, expiredCount: 0, tamperedIds: [] };
    }

    let restoredCount = 0;
    let expiredCount = 0;
    const tamperedIds: string[] = [];

    for (const rec of records) {
      if (!rec || typeof rec !== "object" || !rec.id || !rec.planId || !rec.stepId || !rec.toolName) {
        if (rec && typeof (rec as any).id === "string") tamperedIds.push((rec as any).id);
        continue;
      }
      if (plan && rec.planId !== plan.id) {
        tamperedIds.push(rec.id);
        continue;
      }
      if (!VALID_CHECKPOINT_STATUSES.has(rec.status)) {
        tamperedIds.push(rec.id);
        continue;
      }

      // Cross-verify argsHash binding against referenced modifying step if available
      if (plan?.steps) {
        const step = plan.steps.find((s) => s.id === rec.stepId);
        if (step && rec.toolName === step.toolName) {
          const stepHash = hashArgs(step.toolArgs ?? {});
          if (rec.argsHash !== stepHash) {
            // Tampered persisted args or checkpoint hash: mark expired & reject
            const invalidated: Checkpoint = {
              ...rec,
              argsSnapshot: "",
              status: "expired",
              resolvedAt: new Date().toISOString(),
            };
            _checkpoints.set(rec.id, invalidated);
            tamperedIds.push(rec.id);
            expiredCount++;
            continue;
          }
        }
      }

      const wasUsable = rec.status === "pending" || rec.status === "approved";
      this.restore(rec);
      const restored = _checkpoints.get(rec.id);
      if (restored) {
        restoredCount++;
        if (wasUsable && restored.status === "expired") {
          expiredCount++;
        }
      }
    }

    return { restoredCount, expiredCount, tamperedIds };
  }

  /** Expire all pending and approved tokens for a plan (called on server shutdown or plan cancellation). */
  expireAll(planId: string): void {
    for (const [id, cp] of _checkpoints) {
      if (cp.planId === planId && (cp.status === "pending" || cp.status === "approved")) {
        cp.status = "expired";
        _checkpoints.set(id, cp);
      }
    }
  }

  /** Clear all in-memory checkpoints (used in tests). */
  clearAll(): void {
    _checkpoints.clear();
  }
}

/** Module-level singleton. */
export const checkpointManager = new CheckpointManager();

/** Exported helper for hash computation (used by tests and StepExecutor). */
export { hashArgs };
