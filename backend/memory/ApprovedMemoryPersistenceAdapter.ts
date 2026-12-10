/**
 * MYRAA — ApprovedMemoryPersistenceAdapter (Stage 10 Phase 2)
 *
 * Internal-only persistence adapter for governed memory writes.
 *
 * Architecture Position:
 *   Tier 3 in the 4-Tier acyclic memory governance architecture:
 *   GoverningMemoryGate (Tier 2) → ApprovedMemoryPersistenceAdapter (Tier 3) → MemoryStore (Tier 4)
 *
 * Responsibilities:
 *   1. Verify GovernanceProof at runtime via HMAC-SHA256 + timingSafeEqual.
 *   2. Validate proof expiration (60-second window).
 *   3. Enforce single-use proof consumption via _consumedProofIds Set.
 *   4. Prevent concurrent duplicate execution via _inFlightProofIds Set.
 *   5. Execute deduplication (findSimilar / mergeText), conflict resolution,
 *      version increments, and schema defaults — exactly as MemoryManager did.
 *   6. Establish the AsyncLocalStorage authorized context before calling MemoryStore.save().
 *   7. Ensure exactly one committed mutation per approved governance request.
 *
 * Security Invariants:
 *   - Cannot be instantiated or called outside this module without a valid GovernanceProof.
 *   - The HMAC secret is imported from GoverningMemoryGate's internal module-scoped variable.
 *   - TypeScript types alone are NOT the security boundary — runtime HMAC verification is.
 *   - Consumed proofIds cannot be reused even if the signature is valid.
 *   - Concurrent calls with the same proofId are blocked until the first completes.
 *   - Process restart clears _consumedProofIds and _inFlightProofIds (proofs from
 *     previous process lifetime become cryptographically invalid anyway).
 *
 * CRITICAL: This adapter must NOT call MemoryManager methods. It calls MemoryStore.save()
 *           directly (within the authorized AsyncLocalStorage context) to avoid circular
 *           dependency: Gate → Manager → Gate.
 */

import { memoryStore, MemoryStore } from "./MemoryStore.ts";
import { findSimilarSemantic, mergeText } from "./MemoryDeduplicator.ts";
import { memoryVectorIndex } from "./MemoryVectorIndex.ts";
import { makeEnhancedMemory } from "./MemoryExtractor.ts";
import {
  runAuthorizedPersistence,
  verifyGovernanceProof,
  isProofConsumed,
  isProofInFlight,
  _clearPersistenceContextForTesting,
} from "./MemoryPersistenceContext.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { memoryLifecycleHistory, MemoryLifecycleHistory } from "./MemoryLifecycleHistory.ts";
import {
  appendMemoryVersionSnapshot,
  findSnapshotByVersion,
  verifyMemorySnapshotIntegrity,
} from "./MemoryVersioning.ts";
import type { LifecycleAction } from "./MemoryLifecycleEngine.ts";
import type { GovernanceProof } from "../companion/GoverningMemoryTypes.ts";
import type { EnhancedMemory, MemoryStatus, MemorySource, MemoryCategory, Importance, Confidence } from "./MemoryTypes.ts";
import type { MemoryWriteRequest } from "../companion/GoverningMemoryTypes.ts";

// ---------------------------------------------------------------------------
// Module-level state for concurrent execution protection
// (Single-use consumed-proof enforcement is unified in MemoryPersistenceContext)
// ---------------------------------------------------------------------------

/** In-flight proofIds — prevents concurrent duplicate execution before load/save. */
const _inFlightProofIds = new Set<string>();

/**
 * Module-level serialized commit queue (FINDING-AUD-09).
 * Covers the ENTIRE read-modify-write critical section:
 *   store.load() -> _applyMemoryMutation() -> store.save()
 * Shared across all ApprovedMemoryPersistenceAdapter instances so concurrent
 * approved commits never read stale snapshots or lose updates.
 */
let _commitQueue: Promise<void> = Promise.resolve();

function _enqueueCommit<T>(task: () => Promise<T>): Promise<T> {
  const next = _commitQueue.then(task, task);
  _commitQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

// Re-export verifyGovernanceProof from MemoryPersistenceContext for backwards compatibility
export { verifyGovernanceProof };

interface DerivedLifecycleTransition {
  memoryId: string;
  action: LifecycleAction;
  fromStatus: string;
  toStatus: string;
  ownerId?: string;
  expectedPostVersion?: number;
  expectedSupersededBy?: string;
  reason?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Derive lifecycle transition descriptor from an approved UPDATE mutation
 * without leaking raw memory text.
 */
function deriveUpdateLifecycleTransition(
  prev: EnhancedMemory,
  next: EnhancedMemory,
  proposed: Partial<EnhancedMemory>,
): DerivedLifecycleTransition | null {
  if (prev.status === "archived" && next.status === "active") {
    return {
      memoryId: next.id,
      action: "RESTORE",
      fromStatus: prev.status,
      toStatus: next.status,
      ownerId: prev.ownerId,
      expectedPostVersion: next.version ?? 1,
      metadata: { category: next.category, fromVersion: prev.version ?? 1, toVersion: next.version },
    };
  }
  if (proposed.relationships?.supersededBy && next.status === "archived") {
    return {
      memoryId: next.id,
      action: "SUPERSEDE",
      fromStatus: prev.status,
      toStatus: next.status,
      ownerId: prev.ownerId,
      expectedPostVersion: next.version ?? 1,
      expectedSupersededBy: proposed.relationships.supersededBy,
      metadata: {
        category: next.category,
        supersededByMemoryId: proposed.relationships.supersededBy,
        fromVersion: prev.version ?? 1,
        toVersion: next.version,
      },
    };
  }
  if (
    proposed.verificationStatus === "contradicted" &&
    prev.verificationStatus !== "contradicted"
  ) {
    return {
      memoryId: next.id,
      action: "MARK_CONTRADICTED",
      fromStatus: prev.status,
      toStatus: next.status,
      ownerId: prev.ownerId,
      expectedPostVersion: next.version ?? 1,
      metadata: {
        category: next.category,
        verificationStatus: next.verificationStatus,
        contradicts: next.relationships?.contradicts,
        fromVersion: prev.version ?? 1,
        toVersion: next.version,
      },
    };
  }
  if (prev.status !== "needs_revalidation" && next.status === "needs_revalidation") {
    return {
      memoryId: next.id,
      action: "FLAG_FOR_REVIEW",
      fromStatus: prev.status,
      toStatus: next.status,
      ownerId: prev.ownerId,
      expectedPostVersion: next.version ?? 1,
      metadata: { category: next.category, fromVersion: prev.version ?? 1, toVersion: next.version },
    };
  }
  if (
    proposed.verificationStatus &&
    ["user_confirmed", "tool_verified", "test_verified"].includes(proposed.verificationStatus) &&
    (prev.verificationStatus !== proposed.verificationStatus || prev.status === "needs_revalidation")
  ) {
    return {
      memoryId: next.id,
      action: "VERIFY",
      fromStatus: prev.status,
      toStatus: next.status,
      ownerId: prev.ownerId,
      expectedPostVersion: next.version ?? 1,
      metadata: {
        category: next.category,
        verificationStatus: proposed.verificationStatus,
        fromVersion: prev.version ?? 1,
        toVersion: next.version,
      },
    };
  }
  if (prev.status !== "archived" && next.status === "archived") {
    return {
      memoryId: next.id,
      action: "ARCHIVE",
      fromStatus: prev.status,
      toStatus: next.status,
      ownerId: prev.ownerId,
      expectedPostVersion: next.version ?? 1,
      metadata: { category: next.category, fromVersion: prev.version ?? 1, toVersion: next.version },
    };
  }
  return null;
}

/**
 * Helper to check ownership of an existing target memory record.
 * Rejects cross-actor mutations when a record carries an explicit ownerId.
 */
function assertTargetOwnership(
  existing: EnhancedMemory,
  request: MemoryWriteRequest,
): void {
  const existingOwner = (existing as any).ownerId as string | undefined;
  if (
    existingOwner &&
    existingOwner !== "default" &&
    existingOwner !== "system" &&
    request.userId !== existingOwner
  ) {
    securityAuditLogger.logEvent({
      eventType: "TOOL_BLOCKED",
      actor: { identityId: request.userId, role: "standard", ipAddress: "127.0.0.1" },
      target: { resource: `memory:${existing.id}` },
      decision: "BLOCK",
      reason: `UNAUTHORIZED_MEMORY_OWNER: Actor '${request.userId}' cannot mutate memory '${existing.id}' owned by '${existingOwner}'.`,
      riskLevel: "HIGH",
      metadata: { requestId: request.id, memoryId: existing.id, action: request.action },
    });
    throw new Error(
      `UNAUTHORIZED_MEMORY_OWNER: Actor '${request.userId}' is not the owner of memory '${existing.id}'.`,
    );
  }
}

// ---------------------------------------------------------------------------
// ApprovedMemoryPersistenceAdapter
// ---------------------------------------------------------------------------

export class ApprovedMemoryPersistenceAdapter {
  private store: MemoryStore;
  private history: MemoryLifecycleHistory;

  constructor(store: MemoryStore = memoryStore, history: MemoryLifecycleHistory = memoryLifecycleHistory) {
    this.store = store;
    this.history = history;
  }

  /**
   * Execute an approved memory persistence operation.
   *
   * Security flow (FINDING-AUD-01, FINDING-AUD-02, FINDING-AUD-07):
   *   1. Verify GovernanceProof (structure, expiry, HMAC-SHA256, and exact
   *      binding to requestId, action, userId, payloadHash, targetMemoryId,
   *      expectedVersion, destinationStorage, and pending proposal state).
   *   2. Reject concurrent execution of same proofId (GOVERNANCE_PROOF_IN_FLIGHT).
   *   3. Reject replay of consumed proofId (GOVERNANCE_PROOF_ALREADY_CONSUMED).
   *   4. Establish single-use fail-closed AsyncLocalStorage persistence context
   *      via runAuthorizedPersistence(proof, request, ...) — proofId is consumed
   *      atomically BEFORE disk I/O so failed writes cannot be replayed.
   *   5. Enforce target ownership, expectedVersion optimistic locking, dedup,
   *      and persist atomically through MemoryStore.save().
   */
  async commitApproved(
    request: MemoryWriteRequest,
    proof: GovernanceProof,
    opts?: { approverActorId?: string },
  ): Promise<EnhancedMemory> {
    // Step 1: Verify proof + exact cryptographic binding to request
    verifyGovernanceProof(proof, request);

    const proofId = proof.payload.proofId;

    // Step 2: Concurrency protection (before any async await)
    if (_inFlightProofIds.has(proofId) || isProofInFlight(proofId)) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: { identityId: request.userId, role: "standard", ipAddress: "127.0.0.1" },
        target: { resource: "memories.json" },
        decision: "BLOCK",
        reason: "GOVERNANCE_PROOF_IN_FLIGHT: Concurrent execution of same proof blocked.",
        riskLevel: "HIGH",
        metadata: { proofId, requestId: request.id },
      });
      throw new Error(
        "GOVERNANCE_PROOF_IN_FLIGHT: A concurrent persistence operation is already in progress for this proof.",
      );
    }

    // Step 3: Replay protection (single-use check)
    if (isProofConsumed(proofId)) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: { identityId: request.userId, role: "standard", ipAddress: "127.0.0.1" },
        target: { resource: "memories.json" },
        decision: "BLOCK",
        reason: "GOVERNANCE_PROOF_ALREADY_CONSUMED: Replay of consumed proof detected.",
        riskLevel: "CRITICAL",
        metadata: { proofId, requestId: request.id },
      });
      throw new Error(
        "GOVERNANCE_PROOF_ALREADY_CONSUMED: This GovernanceProof has already been consumed.",
      );
    }

    _inFlightProofIds.add(proofId);

    try {
      // Step 4 & 5: Serialize the ENTIRE read-modify-write critical section
      // (store.load -> _applyMemoryMutation -> stage pending intent -> store.save) across all adapters
      // via _enqueueCommit so concurrent approved writes never lose updates
      // (FINDING-AUD-09), while keeping single-use fail-closed proof consumption
      // and ALS persistence authorization intact inside runAuthorizedPersistence.
      const approverActorId = opts?.approverActorId;
      const effectiveActorId = approverActorId || request.userId;

      if (this.history.hasPendingIntents()) {
        await this.history.reconcileWithStore(this.store);
      }

      const {
        committedMemory: resultMemory,
        updatedList: finalMemoriesList,
        lifecycleTransitions,
        stagedIntentIds,
      } = await _enqueueCommit(() =>
        runAuthorizedPersistence(proof, request, async () => {
          const all = await this.store.load();
          const {
            updatedList,
            resultMemory: committed,
            lifecycleTransitions: transitions,
          } = await this._applyMemoryMutation(
            request,
            all,
            { approverActorId, proofId },
          );

          let intentIds: string[] = [];
          if (transitions.length > 0) {
            intentIds = await this.history.stagePendingIntents(
              transitions.map((tr) => ({
                requestId: request.id,
                proofId,
                memoryId: tr.memoryId,
                action: tr.action,
                fromStatus: tr.fromStatus,
                toStatus: tr.toStatus,
                expectedPostVersion: tr.expectedPostVersion,
                expectedSupersededBy: tr.expectedSupersededBy,
                ownerId: tr.ownerId,
                actorId: request.userId,
                approverActorId,
                reason: tr.reason ?? request.reason,
                idempotencyKey: `${request.id}:${tr.memoryId}:${tr.action}`,
                metadata: {
                  ...tr.metadata,
                  requestId: request.id,
                  proofId,
                  source: request.source,
                },
              })),
            );
          }

          try {
            await this.store.save(updatedList);
          } catch (saveErr) {
            if (intentIds.length > 0) {
              await this.history.clearStagedIntents(intentIds).catch(() => {});
            }
            throw saveErr;
          }

          return {
            committedMemory: committed,
            updatedList,
            lifecycleTransitions: transitions,
            stagedIntentIds: intentIds,
          };
        }),
      );

      // Phase 13.3 + 13.4 — Record approved lifecycle transitions strictly AFTER canonical persistence succeeds,
      // preserving distinct ownerId, requester actorId, and approverActorId, then clearing staged intents.
      const recordedIntentIds: string[] = [];
      for (let i = 0; i < lifecycleTransitions.length; i++) {
        const tr = lifecycleTransitions[i];
        try {
          await this.history.record({
            memoryId: tr.memoryId,
            action: tr.action,
            fromStatus: tr.fromStatus,
            toStatus: tr.toStatus,
            ownerId: tr.ownerId,
            actorId: request.userId,
            approverActorId,
            reason: tr.reason ?? request.reason,
            idempotencyKey: `${request.id}:${tr.memoryId}:${tr.action}`,
            metadata: {
              ...tr.metadata,
              requestId: request.id,
              proofId,
              source: request.source,
            },
          });
          if (stagedIntentIds[i]) {
            recordedIntentIds.push(stagedIntentIds[i]);
          }
        } catch (histErr: any) {
          console.warn("[ApprovedMemoryPersistenceAdapter] Lifecycle history append warning:", histErr?.message || histErr);
        }
      }
      if (recordedIntentIds.length > 0) {
        await this.history.clearStagedIntents(recordedIntentIds).catch(() => {});
      }

      // Update rebuildable memory_vectors.json sidecar with committed canonical memories (best-effort)
      try {
        await memoryVectorIndex.syncWithMemories(finalMemoriesList, { persist: true });
      } catch {
        // Sidecar index sync failure must never fail an approved canonical commit
      }

      // Phase 13.9: Synchronize committed canonical memories into KnowledgeGraphStore (best-effort, post-commit only)
      try {
        const { knowledgeGraphCoordinator } = await import("../knowledge/index.ts");
        const deletedIds: string[] = [];
        if (request.action === "DELETE" && request.proposedMemory?.id) {
          deletedIds.push(request.proposedMemory.id);
        }
        if (request.action === "MERGE" && (request.proposedMemory as any)?.mergeSourceId) {
          deletedIds.push(String((request.proposedMemory as any).mergeSourceId));
        }
        await knowledgeGraphCoordinator.syncFromCanonicalMemories(finalMemoriesList, {
          fullReconcile: true,
          ...(deletedIds.length > 0 ? { deletedMemoryIds: deletedIds } : {}),
        });
      } catch {
        // Best-effort KG synchronization never invalidates committed canonical persistence
      }

      // Invalidate live Gemini system instruction cache after canonical persistence commit
      try {
        const { invalidateInstructionsCache } = await import("../ai/GeminiSessionFactory.ts");
        invalidateInstructionsCache();
      } catch {
        // Ignore in isolated module test contexts if factory cannot initialize
      }

      securityAuditLogger.logEvent({
        eventType: "TOOL_CONFIRMED",
        actor: { identityId: effectiveActorId, role: "standard", ipAddress: "127.0.0.1" },
        target: { resource: "memories.json" },
        decision: "ALLOW",
        reason: `GOVERNANCE_COMMITTED: Memory '${resultMemory.id}' committed via GovernanceProof '${proofId}'.`,
        riskLevel: request.action === "DELETE" ? "MEDIUM" : "LOW",
        metadata: {
          proofId,
          requestId: request.id,
          memoryId: resultMemory.id,
          action: request.action,
          ...(lifecycleTransitions.length > 0
            ? {
                lifecycleTransitions: lifecycleTransitions.map((t) => ({
                  memoryId: t.memoryId,
                  action: t.action,
                  fromStatus: t.fromStatus,
                  toStatus: t.toStatus,
                })),
              }
            : {}),
        },
      });

      return resultMemory;
    } finally {
      _inFlightProofIds.delete(proofId);
    }
  }

  /**
   * Apply the memory mutation (dedup, merge, conflict resolution, or create)
   * and return the updated full list, resulting record, and derived lifecycle transitions.
   */
  private async _applyMemoryMutation(
    request: MemoryWriteRequest,
    all: EnhancedMemory[],
    auditMeta?: { approverActorId?: string; proofId?: string },
  ): Promise<{
    updatedList: EnhancedMemory[];
    resultMemory: EnhancedMemory;
    lifecycleTransitions: DerivedLifecycleTransition[];
  }> {
    const proposed = request.proposedMemory;
    const action = request.action;
    const expectedVersion = (request as any).expectedVersion as number | undefined;
    const snapshotAttribution = {
      capturedReason: request.reason,
      capturedBy: request.userId,
      approvedBy: auditMeta?.approverActorId,
      requestId: request.id,
      proofId: auditMeta?.proofId,
    };

    // ROLLBACK path (Phase 14.5) — restores immutable content snapshot through governance & expectedVersion
    if (action === "ROLLBACK" && proposed.id) {
      const idx = all.findIndex((m) => m.id === proposed.id);
      if (idx === -1) {
        throw new Error(`MEMORY_NOT_FOUND: Target memory '${proposed.id}' not found for rollback.`);
      }

      const current = all[idx];
      assertTargetOwnership(current, request);

      const currentVersion = current.version ?? 1;
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw new Error(
          `STALE_RECORD_CONFLICT: Memory '${proposed.id}' version mismatch for rollback. Expected ${expectedVersion}, found ${currentVersion}.`,
        );
      }

      const targetVersion = request.rollbackMeta?.targetVersion;
      if (typeof targetVersion !== "number" || !Number.isFinite(targetVersion)) {
        throw new Error("VALIDATION_FAILED: ROLLBACK requires rollbackMeta.targetVersion.");
      }

      const targetSnap = findSnapshotByVersion(current, targetVersion);
      if (!targetSnap) {
        throw new Error(
          `ROLLBACK_VERSION_NOT_FOUND: Version snapshot v${targetVersion} not found for memory '${proposed.id}'.`,
        );
      }

      if (
        !verifyMemorySnapshotIntegrity(targetSnap) ||
        (request.rollbackMeta?.snapshotHash && request.rollbackMeta.snapshotHash !== targetSnap.snapshotHash)
      ) {
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: { identityId: request.userId, role: "standard", ipAddress: "127.0.0.1" },
          target: { resource: `memory:${current.id}` },
          decision: "BLOCK",
          reason: `SNAPSHOT_TAMPERED: Version snapshot v${targetVersion} integrity verification failed during rollback.`,
          riskLevel: "CRITICAL",
          metadata: { requestId: request.id, memoryId: current.id, targetVersion },
        });
        throw new Error(
          `SNAPSHOT_TAMPERED: Version snapshot v${targetVersion} for memory '${proposed.id}' failed cryptographic integrity check.`,
        );
      }

      if (
        proposed.text !== targetSnap.text ||
        String(proposed.category || "").toLowerCase() !== String(targetSnap.category || "").toLowerCase()
      ) {
        throw new Error(
          `SNAPSHOT_MISMATCH: Rollback proposal payload does not match immutable snapshot v${targetVersion}.`,
        );
      }

      const SENSITIVE_CATEGORIES_SET = new Set(["identity", "credentials", "behavior", "command_pattern"]);
      const currentSensitive =
        SENSITIVE_CATEGORIES_SET.has(String(current.category || "").toLowerCase()) ||
        SENSITIVE_CATEGORIES_SET.has(String(current.cognitiveMeta?.category || "").toLowerCase());
      const targetSensitive =
        SENSITIVE_CATEGORIES_SET.has(String(targetSnap.category || "").toLowerCase()) ||
        SENSITIVE_CATEGORIES_SET.has(String(targetSnap.cognitiveMeta?.category || "").toLowerCase());
      if (currentSensitive && !targetSensitive) {
        throw new Error(
          `CATEGORY_DOWNGRADE_FORBIDDEN: Cannot rollback sensitive category '${current.category}' to non-sensitive '${targetSnap.category}'.`,
        );
      }

      if (current.projectId && targetSnap.projectId && current.projectId !== targetSnap.projectId) {
        throw new Error(
          `PROJECT_SCOPE_CONFLICT: Cannot rollback memory '${current.id}' across differing project scopes.`,
        );
      }

      const nextHistory = appendMemoryVersionSnapshot(
        current.versionHistory,
        current,
        snapshotAttribution,
      );
      const nowIso = MemoryStore.now();
      const rolledBack: EnhancedMemory = {
        id: current.id,
        createdAt: current.createdAt,
        updatedAt: nowIso,
        category: targetSnap.category,
        text: targetSnap.text,
        importance: targetSnap.importance,
        confidence: targetSnap.confidence,
        source: targetSnap.source,
        status: targetSnap.status,
        version: currentVersion + 1,
        ...(current.ownerId ? { ownerId: current.ownerId } : {}),
        ...(current.deviceId ? { deviceId: current.deviceId } : {}),
        ...(current.deviceType ? { deviceType: current.deviceType } : {}),
        ...(current.lastAccessedAt ? { lastAccessedAt: current.lastAccessedAt } : {}),
        ...(current.projectId ?? targetSnap.projectId
          ? { projectId: current.projectId ?? targetSnap.projectId }
          : {}),
        ...(current.memoryScope ?? targetSnap.memoryScope
          ? { memoryScope: current.memoryScope ?? targetSnap.memoryScope }
          : {}),
        ...(targetSnap.key !== undefined ? { key: targetSnap.key } : {}),
        ...(targetSnap.summary !== undefined ? { summary: targetSnap.summary } : {}),
        ...(typeof targetSnap.confidenceScore === "number"
          ? { confidenceScore: targetSnap.confidenceScore }
          : {}),
        ...(targetSnap.confidenceBasis !== undefined ? { confidenceBasis: targetSnap.confidenceBasis } : {}),
        ...(targetSnap.verificationStatus !== undefined
          ? { verificationStatus: targetSnap.verificationStatus }
          : {}),
        ...(targetSnap.knowledgeType !== undefined ? { knowledgeType: targetSnap.knowledgeType } : {}),
        ...(Array.isArray(targetSnap.tags) ? { tags: [...targetSnap.tags] } : {}),
        ...(targetSnap.expiresAt !== undefined ? { expiresAt: targetSnap.expiresAt } : {}),
        ...(targetSnap.sourceProvenance ? { sourceProvenance: { ...targetSnap.sourceProvenance } } : {}),
        ...(targetSnap.relationships ? { relationships: { ...targetSnap.relationships } } : {}),
        ...(targetSnap.structuredAttributes
          ? { structuredAttributes: { ...targetSnap.structuredAttributes } }
          : {}),
        ...(Array.isArray(targetSnap.entityRefs)
          ? { entityRefs: targetSnap.entityRefs.map((e) => ({ ...e })) }
          : {}),
        ...(targetSnap.cognitiveMeta ? { cognitiveMeta: { ...targetSnap.cognitiveMeta } } : {}),
        governanceReference: {
          requestId: request.id,
          approvalStatus: "approved",
          approvedBy: auditMeta?.approverActorId || request.userId,
          approvedAt: nowIso,
          proofId: auditMeta?.proofId,
          policyApplied: "governed_rollback",
        },
        versionHistory: nextHistory,
      };

      const updatedList = all.map((m) => (m.id === rolledBack.id ? rolledBack : m));
      return {
        updatedList,
        resultMemory: rolledBack,
        lifecycleTransitions: [
          {
            memoryId: rolledBack.id,
            action: "ROLLBACK",
            fromStatus: current.status,
            toStatus: rolledBack.status,
            ownerId: current.ownerId,
            expectedPostVersion: rolledBack.version,
            reason: request.reason,
            metadata: {
              category: rolledBack.category,
              ...(rolledBack.projectId ? { projectId: rolledBack.projectId } : {}),
              fromVersion: currentVersion,
              toVersion: rolledBack.version,
              restoredFromVersion: targetSnap.version,
              snapshotHash: targetSnap.snapshotHash,
            },
          },
        ],
      };
    }

    // UPDATE path
    if (action === "UPDATE" && proposed.id) {
      const idx = all.findIndex((m) => m.id === proposed.id);
      if (idx === -1) {
        throw new Error(`MEMORY_NOT_FOUND: Target memory '${proposed.id}' not found for update.`);
      }

      assertTargetOwnership(all[idx], request);

      const SENSITIVE_CATEGORIES_SET = new Set(["identity", "credentials", "behavior", "command_pattern"]);
      const existingCategoryLower = String(all[idx].category || "").toLowerCase();
      const existingCogLower = String(all[idx].cognitiveMeta?.category || "").toLowerCase();
      const proposedCategoryLower = proposed.category ? String(proposed.category).toLowerCase() : undefined;
      if (
        proposedCategoryLower &&
        (SENSITIVE_CATEGORIES_SET.has(existingCategoryLower) || SENSITIVE_CATEGORIES_SET.has(existingCogLower)) &&
        !SENSITIVE_CATEGORIES_SET.has(proposedCategoryLower)
      ) {
        throw new Error(
          `CATEGORY_DOWNGRADE_FORBIDDEN: Cannot downgrade sensitive category '${existingCategoryLower || existingCogLower}' to '${proposed.category}'.`,
        );
      }

      // Optimistic concurrency: enforce expectedVersion if set
      const currentVersion = all[idx].version ?? 1;
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw new Error(
          `STALE_RECORD_CONFLICT: Memory '${proposed.id}' version mismatch. Expected ${expectedVersion}, found ${currentVersion}.`,
        );
      }

      const nextHistory = appendMemoryVersionSnapshot(
        all[idx].versionHistory,
        all[idx],
        snapshotAttribution,
      );

      const updated: EnhancedMemory = {
        ...all[idx],
        ...(proposed.category !== undefined ? { category: proposed.category } : {}),
        ...(proposed.text !== undefined ? { text: proposed.text } : {}),
        ...(proposed.key !== undefined ? { key: proposed.key } : {}),
        ...(proposed.importance !== undefined ? { importance: proposed.importance } : {}),
        ...(proposed.confidence !== undefined ? { confidence: proposed.confidence } : {}),
        ...(proposed.status !== undefined ? { status: proposed.status } : {}),
        ...(proposed.expiresAt !== undefined ? { expiresAt: proposed.expiresAt } : {}),
        ...(proposed.projectId !== undefined ? { projectId: proposed.projectId } : {}),
        ...(proposed.knowledgeType !== undefined ? { knowledgeType: proposed.knowledgeType } : {}),
        ...(proposed.summary !== undefined ? { summary: proposed.summary } : {}),
        ...(proposed.tags !== undefined ? { tags: proposed.tags } : {}),
        ...(proposed.confidenceScore !== undefined ? { confidenceScore: proposed.confidenceScore } : {}),
        ...(proposed.confidenceBasis !== undefined ? { confidenceBasis: proposed.confidenceBasis } : {}),
        ...(proposed.verificationStatus !== undefined ? { verificationStatus: proposed.verificationStatus } : {}),
        ...(proposed.sourceProvenance !== undefined ? { sourceProvenance: proposed.sourceProvenance } : {}),
        ...(proposed.relationships !== undefined ? { relationships: proposed.relationships } : {}),
        ...(proposed.memoryScope !== undefined ? { memoryScope: proposed.memoryScope } : {}),
        ...(proposed.structuredAttributes !== undefined ? { structuredAttributes: proposed.structuredAttributes } : {}),
        ...(proposed.entityRefs !== undefined ? { entityRefs: proposed.entityRefs } : {}),
        ...(proposed.governanceReference !== undefined ? { governanceReference: proposed.governanceReference } : {}),
        ...(proposed.cognitiveMeta !== undefined
          ? {
              cognitiveMeta: {
                ...(all[idx].cognitiveMeta || ({} as any)),
                ...proposed.cognitiveMeta,
              },
            }
          : {}),
        versionHistory: nextHistory,
        updatedAt: MemoryStore.now(),
        version: currentVersion + 1,
      };
      const updatedList = all.map((m) => (m.id === updated.id ? updated : m));
      const tr = deriveUpdateLifecycleTransition(all[idx], updated, proposed);
      return {
        updatedList,
        resultMemory: updated,
        lifecycleTransitions: tr ? [tr] : [],
      };
    }

    // DELETE path
    if (action === "DELETE" && proposed.id) {
      const target = all.find((m) => m.id === proposed.id);
      if (!target) {
        throw new Error(`MEMORY_NOT_FOUND: Target memory '${proposed.id}' not found for deletion.`);
      }
      assertTargetOwnership(target, request);
      const currentVersion = target.version ?? 1;
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw new Error(
          `STALE_RECORD_CONFLICT: Memory '${proposed.id}' version mismatch. Expected ${expectedVersion}, found ${currentVersion}.`,
        );
      }
      const updatedList = all.filter((m) => m.id !== proposed.id);
      return {
        updatedList,
        resultMemory: { ...target, status: "archived" as MemoryStatus },
        lifecycleTransitions: [
          {
            memoryId: target.id,
            action: "DELETE",
            fromStatus: target.status,
            toStatus: "deleted",
            ownerId: target.ownerId,
            metadata: {
              reversible: false,
              category: target.category,
              deletedVersion: currentVersion,
            },
          },
        ],
      };
    }

    // ARCHIVE path
    if (action === "ARCHIVE" && proposed.id) {
      const idx = all.findIndex((m) => m.id === proposed.id);
      if (idx === -1) {
        throw new Error(`MEMORY_NOT_FOUND: Target memory '${proposed.id}' not found for archive.`);
      }
      assertTargetOwnership(all[idx], request);
      const currentVersion = all[idx].version ?? 1;
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw new Error(
          `STALE_RECORD_CONFLICT: Memory '${proposed.id}' version mismatch. Expected ${expectedVersion}, found ${currentVersion}.`,
        );
      }
      const nextHistory = appendMemoryVersionSnapshot(
        all[idx].versionHistory,
        all[idx],
        snapshotAttribution,
      );
      const archived: EnhancedMemory = {
        ...all[idx],
        status: "archived" as MemoryStatus,
        ...(all[idx].cognitiveMeta || proposed.cognitiveMeta
          ? {
              cognitiveMeta: {
                ...(all[idx].cognitiveMeta || ({} as any)),
                ...(proposed.cognitiveMeta || {}),
                status: proposed.cognitiveMeta?.status ?? "archived",
              },
            }
          : {}),
        versionHistory: nextHistory,
        updatedAt: MemoryStore.now(),
        version: currentVersion + 1,
      };
      const updatedList = all.map((m) => (m.id === archived.id ? archived : m));
      return {
        updatedList,
        resultMemory: archived,
        lifecycleTransitions: [
          {
            memoryId: archived.id,
            action: "ARCHIVE",
            fromStatus: all[idx].status,
            toStatus: "archived",
            ownerId: all[idx].ownerId,
            expectedPostVersion: archived.version ?? currentVersion + 1,
            metadata: {
              reversible: true,
              category: all[idx].category,
              fromVersion: currentVersion,
              toVersion: archived.version,
            },
          },
        ],
      };
    }

    // MERGE path
    if (action === "MERGE" && proposed.id && (proposed as any).mergeSourceId) {
      const targetId = proposed.id;
      const sourceId = (proposed as any).mergeSourceId;
      const target = all.find((m) => m.id === targetId);
      const source = all.find((m) => m.id === sourceId);
      if (!target || !source) {
        throw new Error(`MEMORY_NOT_FOUND: Merge target '${targetId}' or source '${sourceId}' not found.`);
      }
      assertTargetOwnership(target, request);
      assertTargetOwnership(source, request);

      const SENSITIVE_CATEGORIES_SET = new Set(["identity", "credentials", "behavior", "command_pattern"]);
      const targetCatLower = String(target.category || "").toLowerCase();
      const sourceCatLower = String(source.category || "").toLowerCase();
      const targetCogLower = String(target.cognitiveMeta?.category || "").toLowerCase();
      const sourceCogLower = String(source.cognitiveMeta?.category || "").toLowerCase();
      const proposedCatLower = proposed.category ? String(proposed.category).toLowerCase() : undefined;
      const sensitiveMergedCategory =
        (SENSITIVE_CATEGORIES_SET.has(targetCatLower) ? target.category : undefined) ??
        (SENSITIVE_CATEGORIES_SET.has(sourceCatLower) ? source.category : undefined) ??
        (SENSITIVE_CATEGORIES_SET.has(targetCogLower) ? (target.cognitiveMeta!.category as any) : undefined) ??
        (SENSITIVE_CATEGORIES_SET.has(sourceCogLower) ? (source.cognitiveMeta!.category as any) : undefined);

      if (
        sensitiveMergedCategory &&
        proposedCatLower &&
        !SENSITIVE_CATEGORIES_SET.has(proposedCatLower)
      ) {
        throw new Error(
          `CATEGORY_DOWNGRADE_FORBIDDEN: Cannot downgrade sensitive merged category '${String(sensitiveMergedCategory)}' to '${proposed.category}'.`,
        );
      }

      // Phase 13.7: Enforce project & scope isolation on merges
      if (target.projectId && source.projectId && target.projectId !== source.projectId) {
        throw new Error(
          `PROJECT_SCOPE_CONFLICT: Cannot merge memories across different projects ('${target.projectId}' vs '${source.projectId}').`,
        );
      }
      const targetSessionId = target.structuredAttributes?.sessionId as string | undefined;
      const sourceSessionId = source.structuredAttributes?.sessionId as string | undefined;
      if (
        (target.memoryScope === "session" || source.memoryScope === "session") &&
        targetSessionId &&
        sourceSessionId &&
        targetSessionId !== sourceSessionId
      ) {
        throw new Error("PROJECT_SCOPE_CONFLICT: Cannot merge memories across isolated sessions.");
      }

      const currentVersion = target.version ?? 1;
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw new Error(
          `STALE_RECORD_CONFLICT: Memory '${targetId}' version mismatch. Expected ${expectedVersion}, found ${currentVersion}.`,
        );
      }
      const expectedSourceVersion = (proposed as any).expectedSourceVersion as number | undefined;
      const currentSourceVersion = source.version ?? 1;
      if (expectedSourceVersion !== undefined && currentSourceVersion !== expectedSourceVersion) {
        throw new Error(
          `STALE_RECORD_CONFLICT: Merge source memory '${sourceId}' version mismatch. Expected ${expectedSourceVersion}, found ${currentSourceVersion}.`,
        );
      }

      const mergedText =
        typeof proposed.text === "string" && proposed.text.trim().length > 0
          ? proposed.text
          : mergeText(target.text, source.text, 0.5);
      const mergedSummary = proposed.summary ?? target.summary ?? source.summary;
      const mergedTags = Array.from(
        new Set([...(target.tags || []), ...(source.tags || []), ...(proposed.tags || [])].filter(Boolean)),
      );
      const targetRels = target.relationships || {};
      const sourceRels = source.relationships || {};
      const proposedRels = proposed.relationships || {};
      const uniqIds = (lists: Array<string[] | undefined>): string[] | undefined => {
        const s = Array.from(new Set(lists.flatMap((l) => (Array.isArray(l) ? l : [])).filter(Boolean)));
        return s.length > 0 ? s : undefined;
      };
      const mergedRels = {
        ...targetRels,
        ...proposedRels,
        supersedes: Array.from(
          new Set([...(targetRels.supersedes || []), ...(sourceRels.supersedes || []), ...(proposedRels.supersedes || []), sourceId]),
        ),
        ...(uniqIds([targetRels.derivedFrom, sourceRels.derivedFrom, proposedRels.derivedFrom, [targetId, sourceId]])
          ? { derivedFrom: uniqIds([targetRels.derivedFrom, sourceRels.derivedFrom, proposedRels.derivedFrom, [targetId, sourceId]]) }
          : {}),
        ...(uniqIds([targetRels.relatedMemoryIds, sourceRels.relatedMemoryIds, proposedRels.relatedMemoryIds, [sourceId]])
          ? { relatedMemoryIds: uniqIds([targetRels.relatedMemoryIds, sourceRels.relatedMemoryIds, proposedRels.relatedMemoryIds, [sourceId]]) }
          : {}),
        ...(uniqIds([targetRels.contradicts, sourceRels.contradicts, proposedRels.contradicts])
          ? { contradicts: uniqIds([targetRels.contradicts, sourceRels.contradicts, proposedRels.contradicts]) }
          : {}),
      };

      const existingHistory = Array.isArray(target.structuredAttributes?.decisionHistory)
        ? (target.structuredAttributes!.decisionHistory as unknown[])
        : [];
      const fallbackMergedHistory = [
        ...existingHistory,
        {
          memoryId: source.id,
          recordedAt: MemoryStore.now(),
          text: source.text,
          ...(source.summary ? { summary: source.summary } : {}),
          category: source.category,
          ...(source.projectId ? { projectId: source.projectId } : {}),
          source: source.source,
          ...(source.sourceProvenance ? { sourceProvenance: { ...source.sourceProvenance } } : {}),
          confidence: source.confidence,
          ...(typeof source.confidenceScore === "number" ? { confidenceScore: source.confidenceScore } : {}),
          ...(source.verificationStatus ? { verificationStatus: source.verificationStatus } : {}),
          version: currentSourceVersion,
          role: "merged_duplicate",
        },
      ];
      const mergedAttrs = {
        ...(target.structuredAttributes || {}),
        ...(source.structuredAttributes || {}),
        ...(proposed.structuredAttributes || {}),
        decisionHistory:
          proposed.structuredAttributes?.decisionHistory ?? fallbackMergedHistory,
      };
      const mergedProvenance =
        proposed.sourceProvenance ??
        target.sourceProvenance ??
        source.sourceProvenance ?? {
          sourceType: "consolidation",
          reference: `${targetId}+${sourceId}`,
          extractedAt: MemoryStore.now(),
        };
      const mergedConfScore =
        typeof proposed.confidenceScore === "number"
          ? proposed.confidenceScore
          : typeof target.confidenceScore === "number" && typeof source.confidenceScore === "number"
            ? Number(Math.min(target.confidenceScore, source.confidenceScore).toFixed(4))
            : target.confidenceScore ?? source.confidenceScore;

      const effectiveMergedCategory =
        sensitiveMergedCategory ??
        (proposed.category && SENSITIVE_CATEGORIES_SET.has(String(proposed.category).toLowerCase())
          ? proposed.category
          : target.category);

      const nextHistory = appendMemoryVersionSnapshot(
        target.versionHistory,
        target,
        snapshotAttribution,
      );

      const merged: EnhancedMemory = {
        ...target,
        category: effectiveMergedCategory,
        text: mergedText,
        ...(mergedSummary !== undefined ? { summary: mergedSummary } : {}),
        ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
        ...(proposed.projectId ?? target.projectId ?? source.projectId
          ? { projectId: proposed.projectId ?? target.projectId ?? source.projectId }
          : {}),
        ...(proposed.knowledgeType ?? target.knowledgeType ?? source.knowledgeType
          ? { knowledgeType: proposed.knowledgeType ?? target.knowledgeType ?? source.knowledgeType }
          : {}),
        ...(proposed.confidence ? { confidence: proposed.confidence } : {}),
        ...(typeof mergedConfScore === "number" ? { confidenceScore: mergedConfScore } : {}),
        ...(proposed.confidenceBasis ?? target.confidenceBasis ?? source.confidenceBasis
          ? { confidenceBasis: proposed.confidenceBasis ?? target.confidenceBasis ?? source.confidenceBasis }
          : {}),
        ...(proposed.verificationStatus ?? target.verificationStatus ?? source.verificationStatus
          ? { verificationStatus: proposed.verificationStatus ?? target.verificationStatus ?? source.verificationStatus }
          : {}),
        sourceProvenance: mergedProvenance,
        relationships: mergedRels,
        structuredAttributes: mergedAttrs,
        versionHistory: nextHistory,
        updatedAt: MemoryStore.now(),
        version: currentVersion + 1,
      };
      const updatedList = all
        .filter((m) => m.id !== sourceId)
        .map((m) => (m.id === targetId ? merged : m));
      return {
        updatedList,
        resultMemory: merged,
        lifecycleTransitions: [
          {
            memoryId: source.id,
            action: "SUPERSEDE",
            fromStatus: source.status,
            toStatus: "archived",
            ownerId: source.ownerId,
            expectedSupersededBy: target.id,
            metadata: {
              category: source.category,
              supersededByMemoryId: target.id,
              viaMerge: true,
            },
          },
        ],
      };
    }

    // CREATE path (default) — full multilingual & semantic deduplication
    // Non-destructive consolidated summaries deduplicate only against other consolidated summaries
    // so they never fold back into individual source records referenced via derivedFrom.
    const dedupCandidatePool =
      proposed.structuredAttributes?.consolidatedSummary === true
        ? all.filter((m) => m.structuredAttributes?.consolidatedSummary === true)
        : all;
    const dedup = await findSimilarSemantic(
      dedupCandidatePool,
      {
        id: proposed.id,
        category: (proposed.category as MemoryCategory) || "fact",
        text: proposed.text || "",
        key: proposed.key,
        ownerId: proposed.ownerId || request.userId,
        projectId: proposed.projectId,
        summary: proposed.summary,
        knowledgeType: proposed.knowledgeType,
        verificationStatus: proposed.verificationStatus,
        source: (proposed.source as MemorySource) ?? request.source,
        confidence: proposed.confidence,
        confidenceScore: proposed.confidenceScore,
        memoryScope: proposed.memoryScope,
        deviceId: proposed.deviceId,
      },
      { vectorIndex: memoryVectorIndex },
    );

    if (dedup.match === "exact" && dedup.existing) {
      assertTargetOwnership(dedup.existing, request);
      const updatedCognitiveMeta =
        proposed.cognitiveMeta || dedup.existing.cognitiveMeta
          ? {
              ...(dedup.existing.cognitiveMeta || ({} as any)),
              ...(proposed.cognitiveMeta || {}),
              reinforcementCount:
                (dedup.existing.cognitiveMeta?.reinforcementCount || 1) + 1,
            }
          : undefined;
      const mergedTags = Array.from(
        new Set([...(dedup.existing.tags || []), ...(proposed.tags || [])].filter(Boolean)),
      );
      const nextHistory = appendMemoryVersionSnapshot(
        dedup.existing.versionHistory,
        dedup.existing,
        snapshotAttribution,
      );
      const updated: EnhancedMemory = {
        ...dedup.existing,
        text: proposed.text || dedup.existing.text,
        ...(proposed.summary ? { summary: proposed.summary } : {}),
        ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
        versionHistory: nextHistory,
        updatedAt: MemoryStore.now(),
        importance: (proposed.importance as Importance) ?? dedup.existing.importance,
        confidence: (proposed.confidence as Confidence) ?? dedup.existing.confidence,
        ...(updatedCognitiveMeta ? { cognitiveMeta: updatedCognitiveMeta } : {}),
        version: (dedup.existing.version || 1) + 1,
      };
      const updatedList = all.map((m) => (m.id === updated.id ? updated : m));
      return { updatedList, resultMemory: updated, lifecycleTransitions: [] };
    }

    if (dedup.match === "similar" && dedup.existing) {
      assertTargetOwnership(dedup.existing, request);
      const mergedText = mergeText(dedup.existing.text, proposed.text || "", dedup.score);
      const mergedCognitiveMeta =
        proposed.cognitiveMeta || dedup.existing.cognitiveMeta
          ? {
              ...(dedup.existing.cognitiveMeta || ({} as any)),
              ...(proposed.cognitiveMeta || {}),
            }
          : undefined;
      const mergedTags = Array.from(
        new Set([...(dedup.existing.tags || []), ...(proposed.tags || [])].filter(Boolean)),
      );
      const existingHistory = Array.isArray(dedup.existing.structuredAttributes?.decisionHistory)
        ? (dedup.existing.structuredAttributes!.decisionHistory as unknown[])
        : [];
      const nextHistory = appendMemoryVersionSnapshot(
        dedup.existing.versionHistory,
        dedup.existing,
        snapshotAttribution,
      );
      const merged: EnhancedMemory = {
        ...dedup.existing,
        text: mergedText,
        ...(proposed.summary ?? dedup.existing.summary
          ? { summary: proposed.summary ?? dedup.existing.summary }
          : {}),
        ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
        structuredAttributes: {
          ...(dedup.existing.structuredAttributes || {}),
          ...(proposed.structuredAttributes || {}),
          decisionHistory: [
            ...existingHistory,
            {
              memoryId: dedup.existing.id,
              recordedAt: MemoryStore.now(),
              text: proposed.text || "",
              source: (proposed.source as MemorySource) ?? request.source,
              ...(proposed.sourceProvenance ? { sourceProvenance: { ...proposed.sourceProvenance } } : {}),
              role: "merged_duplicate",
            },
          ],
        },
        versionHistory: nextHistory,
        updatedAt: MemoryStore.now(),
        ...(mergedCognitiveMeta ? { cognitiveMeta: mergedCognitiveMeta } : {}),
        version: (dedup.existing.version || 1) + 1,
      };
      const updatedList = all.map((m) => (m.id === merged.id ? merged : m));
      return { updatedList, resultMemory: merged, lifecycleTransitions: [] };
    }

    if (dedup.match === "conflict" && dedup.existing) {
      assertTargetOwnership(dedup.existing, request);
      const prevStatus = dedup.existing.status;
      const newRecord = makeEnhancedMemory({
        category: (proposed.category as MemoryCategory) || "fact",
        text: proposed.text || "",
        key: proposed.key,
        confidence: "low",
        importance: (proposed.importance as Importance),
        source: (proposed.source as MemorySource) ?? request.source,
        expiresAt: proposed.expiresAt,
      });
      if (typeof proposed.id === "string" && proposed.id.trim().length > 0 && !all.some((m) => m.id === proposed.id)) {
        newRecord.id = proposed.id.trim();
      }
      newRecord.version = 1;
      if (proposed.deviceId) newRecord.deviceId = proposed.deviceId;
      if (proposed.deviceType) newRecord.deviceType = proposed.deviceType;
      if (proposed.clientMutationId) newRecord.clientMutationId = proposed.clientMutationId;
      if (proposed.cognitiveMeta) newRecord.cognitiveMeta = { ...proposed.cognitiveMeta };
      if (proposed.projectId) newRecord.projectId = proposed.projectId;
      if (proposed.knowledgeType) newRecord.knowledgeType = proposed.knowledgeType;
      if (typeof proposed.summary === "string") newRecord.summary = proposed.summary;
      if (Array.isArray(proposed.tags)) newRecord.tags = [...proposed.tags];
      if (
        typeof proposed.confidenceScore === "number" &&
        !Number.isNaN(proposed.confidenceScore) &&
        proposed.confidenceScore >= 0 &&
        proposed.confidenceScore <= 1
      ) {
        newRecord.confidenceScore = proposed.confidenceScore;
      }
      if (typeof proposed.confidenceBasis === "string") newRecord.confidenceBasis = proposed.confidenceBasis;
      newRecord.verificationStatus = proposed.verificationStatus ?? "unverified";
      if (proposed.sourceProvenance) newRecord.sourceProvenance = { ...proposed.sourceProvenance };
      newRecord.relationships = {
        ...(proposed.relationships || {}),
        contradicts: Array.from(
          new Set([...(proposed.relationships?.contradicts || []), dedup.existing.id]),
        ),
        relatedMemoryIds: Array.from(
          new Set([...(proposed.relationships?.relatedMemoryIds || []), dedup.existing.id]),
        ),
      };
      if (proposed.memoryScope) newRecord.memoryScope = proposed.memoryScope;
      newRecord.structuredAttributes = {
        ...(proposed.structuredAttributes && typeof proposed.structuredAttributes === "object"
          ? proposed.structuredAttributes
          : {}),
        conflictReview: {
          classification: dedup.classification ?? "actual_contradiction",
          conflictingMemoryId: dedup.existing.id,
          detectedAt: MemoryStore.now(),
        },
      };
      if (Array.isArray(proposed.entityRefs)) newRecord.entityRefs = proposed.entityRefs.map((e) => ({ ...e }));
      if (proposed.governanceReference) newRecord.governanceReference = { ...proposed.governanceReference };
      if (request.userId) {
        newRecord.ownerId = request.userId;
      }

      const updatedList = all.map((m) =>
        m.id === dedup.existing!.id
          ? {
              ...m,
              status: "needs_revalidation" as MemoryStatus,
              relationships: {
                ...(m.relationships || {}),
                contradicts: Array.from(
                  new Set([...(m.relationships?.contradicts || []), newRecord.id]),
                ),
                relatedMemoryIds: Array.from(
                  new Set([...(m.relationships?.relatedMemoryIds || []), newRecord.id]),
                ),
              },
              structuredAttributes: {
                ...(m.structuredAttributes || {}),
                conflictReview: {
                  classification: dedup.classification ?? "actual_contradiction",
                  conflictingMemoryId: newRecord.id,
                  detectedAt: MemoryStore.now(),
                },
              },
              updatedAt: MemoryStore.now(),
              version: (m.version ?? 1) + 1,
            }
          : m,
      );
      updatedList.push(newRecord);
      return {
        updatedList,
        resultMemory: newRecord,
        lifecycleTransitions:
          prevStatus === "active"
            ? [
                {
                  memoryId: dedup.existing.id,
                  action: "FLAG_FOR_REVIEW",
                  fromStatus: prevStatus,
                  toStatus: "needs_revalidation",
                  ownerId: dedup.existing.ownerId,
                  expectedPostVersion: (dedup.existing.version ?? 1) + 1,
                  metadata: {
                    category: dedup.existing.category,
                    conflictWithMemoryId: newRecord.id,
                    classification: dedup.classification ?? "actual_contradiction",
                  },
                },
              ]
            : [],
      };
    }

    // No match — add fresh record
    const newRecord = makeEnhancedMemory({
      category: (proposed.category as MemoryCategory) || "fact",
      text: proposed.text || "",
      key: proposed.key,
      importance: (proposed.importance as Importance),
      confidence: (proposed.confidence as Confidence),
      source: (proposed.source as MemorySource) ?? request.source,
      expiresAt: proposed.expiresAt,
    });
    if (typeof proposed.id === "string" && proposed.id.trim().length > 0 && !all.some((m) => m.id === proposed.id)) {
      newRecord.id = proposed.id.trim();
    }
    newRecord.version = 1;
    if (proposed.deviceId) newRecord.deviceId = proposed.deviceId;
    if (proposed.deviceType) newRecord.deviceType = proposed.deviceType;
    if (proposed.clientMutationId) newRecord.clientMutationId = proposed.clientMutationId;
    if (proposed.cognitiveMeta) newRecord.cognitiveMeta = { ...proposed.cognitiveMeta };
    if (proposed.projectId) newRecord.projectId = proposed.projectId;
    if (proposed.knowledgeType) newRecord.knowledgeType = proposed.knowledgeType;
    if (typeof proposed.summary === "string") newRecord.summary = proposed.summary;
    if (Array.isArray(proposed.tags)) newRecord.tags = [...proposed.tags];
    if (
      typeof proposed.confidenceScore === "number" &&
      !Number.isNaN(proposed.confidenceScore) &&
      proposed.confidenceScore >= 0 &&
      proposed.confidenceScore <= 1
    ) {
      newRecord.confidenceScore = proposed.confidenceScore;
    }
    if (typeof proposed.confidenceBasis === "string") newRecord.confidenceBasis = proposed.confidenceBasis;
    if (proposed.verificationStatus) newRecord.verificationStatus = proposed.verificationStatus;
    if (proposed.sourceProvenance) newRecord.sourceProvenance = { ...proposed.sourceProvenance };
    if (proposed.relationships) newRecord.relationships = { ...proposed.relationships };
    if (proposed.memoryScope) newRecord.memoryScope = proposed.memoryScope;
    if (proposed.structuredAttributes && typeof proposed.structuredAttributes === "object") {
      newRecord.structuredAttributes = { ...proposed.structuredAttributes };
    }
    if (Array.isArray(proposed.entityRefs)) newRecord.entityRefs = proposed.entityRefs.map((e) => ({ ...e }));
    if (proposed.governanceReference) newRecord.governanceReference = { ...proposed.governanceReference };
    if (request.userId) {
      newRecord.ownerId = request.userId;
    }
    const updatedList = [...all, newRecord];
    return { updatedList, resultMemory: newRecord, lifecycleTransitions: [] };
  }

  /**
   * Test-only: clear all consumed and in-flight proof IDs.
   * MUST NOT be called in production paths.
   */
  _clearProofStateForTesting(): void {
    _inFlightProofIds.clear();
    _clearPersistenceContextForTesting();
  }
}

/**
 * Singleton instance for use by GoverningMemoryGate.
 */
export const approvedMemoryPersistenceAdapter = new ApprovedMemoryPersistenceAdapter();
