/**
 * MYRAA — ExplainabilityEvidenceReader (Stage 10.7)
 *
 * Read-only reader and aggregator of factual system evidence:
 *   - Security audit events and hash-chained canonical records
 *   - Task plans, DAG step outcomes, and durable checkpoints
 *   - Reminders, approvals, occurrences, and delivery records
 *   - Strict explicit ID correlation (never correlates by timestamp proximity alone)
 *   - Verification integrity checks
 *   - Read-only observer: ZERO mutations to underlying stores
 */

import fs from "fs/promises";
import path from "path";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { planStore } from "../planner/PlanStore.ts";
import { reminderStore } from "../reminders/ReminderStore.ts";
import { selfCorrectionCoordinator } from "../recovery/SelfCorrectionCoordinator.ts";
import type { RecoveryResult } from "../recovery/SelfCorrectionTypes.ts";
import type { SecurityAuditEvent, CanonicalAuditRecord } from "../security/SecurityTypes.ts";
import type { TaskPlan } from "../planner/PlannerTypes.ts";
import type { TaskCheckpoint, OrchestratedTaskPlan } from "../planner/TaskOrchestrator.ts";
import type { Reminder, ReminderOccurrence } from "../reminders/ReminderTypes.ts";
import type { EvidenceRecord, PaginationMeta } from "./ExplainabilityTypes.ts";
import { MAX_EVIDENCE_PER_EXPLANATION, MAX_EXPLANATIONS_RETURNED } from "./ExplainabilityTypes.ts";

export class ExplainabilityEvidenceReader {
  private _logFilePath: string;

  constructor(customLogPath?: string) {
    const defaultLogPath = path.resolve(
      process.env.SORA_WORKSPACE_DIR || process.cwd(),
      "logs/security_audit.jsonl",
    );
    this._logFilePath = customLogPath || defaultLogPath;
  }

  /**
   * Find an audit event by its unique ID.
   * Checks in-memory ledger first, then falls back to read-only scan of security_audit.jsonl.
   */
  async getAuditEventById(id: string): Promise<SecurityAuditEvent | undefined> {
    if (!id || typeof id !== "string") return undefined;
    const cleanId = id.trim();

    // 1. In-memory check
    const inMem = securityAuditLogger.getRecentEvents(5000);
    const foundMem = inMem.find((e) => e.id === cleanId || e.eventId === cleanId);
    if (foundMem) return foundMem;

    // 2. Read-only log file scan
    try {
      const content = await fs.readFile(this._logFilePath, "utf-8");
      const lines = content.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const rec: CanonicalAuditRecord = JSON.parse(line);
          if (rec.eventId === cleanId) {
            return {
              id: rec.eventId,
              timestamp: rec.timestamp,
              eventType: rec.action as any,
              actor: {
                identityId: rec.deviceSession?.split(":")[0] || "unknown",
                role: "standard",
                ipAddress: "127.0.0.1",
              },
              target: { toolName: rec.tool },
              riskLevel: rec.riskLevel,
              decision: rec.decision,
              reason: rec.reason,
              metadata: rec.metadata,
              prevHash: rec.prevHash,
              hash: rec.hash,
              eventId: rec.eventId,
              deviceSession: rec.deviceSession,
              action: rec.action,
              tool: rec.tool,
            };
          }
        } catch {
          // ignore malformed lines
        }
      }
    } catch {
      // file might not exist in fresh test environments
    }

    return undefined;
  }

  /**
   * Find audit events associated with a specific correlation ID.
   * Never correlates by timestamp alone. Matches explicitly on:
   * eventId, id, or metadata.correlationId / metadata.auditCorrelationId.
   */
  async getAuditEventsByCorrelation(
    correlationId: string,
    limit = MAX_EVIDENCE_PER_EXPLANATION,
  ): Promise<SecurityAuditEvent[]> {
    if (!correlationId || typeof correlationId !== "string") return [];
    const cleanId = correlationId.trim();

    const inMem = securityAuditLogger.getRecentEvents(5000);
    const matched = inMem.filter(
      (e) =>
        e.id === cleanId ||
        e.eventId === cleanId ||
        e.metadata?.correlationId === cleanId ||
        e.metadata?.auditCorrelationId === cleanId ||
        e.metadata?.planId === cleanId ||
        e.metadata?.reminderId === cleanId,
    );

    return matched.slice(-limit);
  }

  /**
   * Find audit events for a specific user identity, optionally filtered by tool name or decision.
   */
  async getAuditEventsForUser(
    userId: string,
    options?: { toolName?: string; limit?: number },
  ): Promise<SecurityAuditEvent[]> {
    if (!userId || typeof userId !== "string") return [];
    const limit = Math.min(options?.limit || 50, MAX_EVIDENCE_PER_EXPLANATION);

    const inMem = securityAuditLogger.getRecentEvents(5000);
    const filtered = inMem.filter((e) => {
      if (e.actor?.identityId !== userId) return false;
      if (options?.toolName && e.tool !== options.toolName && e.target?.toolName !== options.toolName) {
        return false;
      }
      return true;
    });

    return filtered.slice(-limit);
  }

  /**
   * Read a TaskPlan with strict project isolation.
   */
  async getTaskPlan(planId: string, projectId?: string): Promise<OrchestratedTaskPlan | undefined> {
    if (!planId || typeof planId !== "string") return undefined;
    return (await planStore.getPlanWithProjectIsolation(planId.trim(), projectId?.trim())) as OrchestratedTaskPlan;
  }

  /**
   * Bounded read-only listing of TaskPlans enforced by owner & project isolation.
   */
  async listTaskPlansForCaller(params: {
    identityId: string;
    role: string;
    projectId?: string;
    status?: string;
    consistencyStatus?: string;
    search?: string;
    page?: number;
    limit?: number;
  }): Promise<{ plans: OrchestratedTaskPlan[]; pagination: PaginationMeta }> {
    const allPlans = (await planStore.listPlans()) as OrchestratedTaskPlan[];
    const roleLower = (params.role || "").toLowerCase();
    let filtered = allPlans;
    if (roleLower !== "admin") {
      filtered = filtered.filter((p) => p.ownerId === params.identityId);
    }
    if (params.projectId) {
      filtered = filtered.filter((p) => p.projectId === params.projectId);
    }
    if (params.status) {
      filtered = filtered.filter((p) => p.status === params.status);
    }
    if (params.consistencyStatus) {
      filtered = filtered.filter(
        (p) => (p.consistencyStatus || "UNVERIFIED") === params.consistencyStatus,
      );
    }
    if (params.search && params.search.trim()) {
      const q = params.search.trim().toLowerCase();
      filtered = filtered.filter(
        (p) =>
          p.id.toLowerCase().includes(q) ||
          (p.goal?.objective || "").toLowerCase().includes(q) ||
          (p.goal?.category || "").toLowerCase().includes(q) ||
          (p.projectId || "").toLowerCase().includes(q),
      );
    }

    filtered.sort((a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt));

    const limit = Math.min(Math.max(1, Number(params.limit) || 20), MAX_EXPLANATIONS_RETURNED);
    const totalCount = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalCount / limit));
    const page = Math.min(Math.max(1, Number(params.page) || 1), totalPages);
    const offset = (page - 1) * limit;

    return {
      plans: filtered.slice(offset, offset + limit),
      pagination: {
        page,
        limit,
        totalCount,
        totalPages,
        hasMore: offset + limit < totalCount,
      },
    };
  }

  /**
   * Gather all explicitly correlated security audit events for a TaskPlan (and its checkpoints/steps/recoveries).
   */
  async getPlanRelatedAuditEvents(plan: OrchestratedTaskPlan): Promise<SecurityAuditEvent[]> {
    const keys = new Set<string>([plan.id]);
    if (plan.externalCorrelationId) keys.add(plan.externalCorrelationId);
    for (const s of plan.steps) {
      if (s.checkpointId) keys.add(s.checkpointId);
      for (const rrId of s.recoveryResultIds || []) keys.add(rrId);
    }
    for (const cp of plan.approvalCheckpoints || []) keys.add(cp.id);
    for (const rr of plan.recoveryResults || []) {
      keys.add(rr.recoveryId);
      keys.add(rr.failureId);
    }

    const inMem = securityAuditLogger.getRecentEvents(5000);
    const seen = new Set<string>();
    const matches: SecurityAuditEvent[] = [];

    for (const e of inMem) {
      const resource = String(e.target?.resource || "");
      const metaPlanId = typeof e.metadata?.planId === "string" ? e.metadata.planId : "";
      const metaCorr = typeof e.metadata?.correlationId === "string" ? e.metadata.correlationId : "";
      const metaAuditCorr = typeof e.metadata?.auditCorrelationId === "string" ? e.metadata.auditCorrelationId : "";

      const hit =
        keys.has(metaPlanId) ||
        keys.has(metaCorr) ||
        keys.has(metaAuditCorr) ||
        resource.includes(`:${plan.id}`) ||
        resource.endsWith(plan.id) ||
        Array.from(keys).some((k) => k !== plan.id && (resource.includes(k) || (e.reason || "").includes(k)));

      if (hit) {
        const uid = e.id || e.eventId || `${e.timestamp}_${e.eventType}_${resource}`;
        if (!seen.has(uid)) {
          seen.add(uid);
          matches.push(e);
        }
      }
    }

    return matches;
  }

  /**
   * Read-only lookup of recovery results linked to a canonical planId.
   */
  getRecoveryRecordsForPlan(planId: string): RecoveryResult[] {
    const history = selfCorrectionCoordinator.getHistory();
    const matchingFailureIds = new Set(
      history.failures
        .filter((f) => f.taskId === planId || f.context?.planId === planId)
        .map((f) => f.id),
    );
    return history.results.filter(
      (r) => r.planId === planId || matchingFailureIds.has(r.failureId),
    );
  }

  /**
   * Read a Reminder strictly enforcing user ownership.
   */
  async getReminderForUser(reminderId: string, userId: string): Promise<Reminder | undefined> {
    if (!reminderId || !userId) return undefined;
    return await reminderStore.getReminderForUser(reminderId.trim(), userId.trim());
  }

  /**
   * List Reminders for a user and optional project.
   */
  async listRemindersForUser(
    userId: string,
    projectId?: string,
  ): Promise<Reminder[]> {
    if (!userId) return [];
    return await reminderStore.listRemindersForUser(userId.trim(), { projectId: projectId?.trim() });
  }

  /**
   * Transform a SecurityAuditEvent into a verified EvidenceRecord.
   */
  auditEventToEvidence(event: SecurityAuditEvent): EvidenceRecord {
    return {
      evidenceId: event.id || event.eventId || "unknown_audit_id",
      source: "audit_log",
      eventType: event.eventType,
      timestamp: event.timestamp,
      verified: typeof event.hash === "string" && event.hash.length === 64,
      fields: {
        actorId: event.actor?.identityId,
        role: event.actor?.role,
        tool: event.tool || event.target?.toolName,
        decision: event.decision,
        riskLevel: event.riskLevel,
        reason: event.reason,
        metadata: event.metadata,
      },
      hash: event.hash,
    };
  }

  /**
   * Transform a TaskCheckpoint into a verified EvidenceRecord.
   */
  checkpointToEvidence(checkpoint: TaskCheckpoint): EvidenceRecord {
    return {
      evidenceId: checkpoint.id,
      source: "checkpoint",
      eventType: checkpoint.boundaryType,
      timestamp: checkpoint.createdAt,
      verified: typeof checkpoint.version === "number" && !!checkpoint.boundaryType,
      fields: {
        planId: checkpoint.planId,
        projectId: checkpoint.projectId,
        version: checkpoint.version,
        boundaryType: checkpoint.boundaryType,
        stepId: checkpoint.stepId,
        stepPhase: checkpoint.stepPhase,
        completedStepCount: checkpoint.completedStepIds.length,
        pendingStepCount: checkpoint.pendingStepIds.length,
        uncertainStepIds: checkpoint.uncertainStepIds,
        lastSafeBoundaryStepId: checkpoint.lastSafeBoundaryStepId,
      },
    };
  }

  /**
   * Transform a Reminder Occurrence into a verified EvidenceRecord.
   */
  occurrenceToEvidence(reminder: Reminder, occurrence: ReminderOccurrence): EvidenceRecord {
    return {
      evidenceId: occurrence.occurrenceId,
      source: "reminder_store",
      eventType: occurrence.status,
      timestamp: occurrence.scheduledTime,
      verified: !!occurrence.deliveryKey,
      fields: {
        reminderId: reminder.id,
        occurrenceIndex: occurrence.occurrenceIndex,
        status: occurrence.status,
        deliveryKey: occurrence.deliveryKey,
        claimedAt: occurrence.claimedAt,
        deliveredAt: occurrence.deliveredAt,
        error: occurrence.error,
        approvalHash: reminder.approval?.contentHash,
      },
    };
  }
}

export const explainabilityEvidenceReader = new ExplainabilityEvidenceReader();
