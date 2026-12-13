/**
 * MYRAA — ExplainabilityService (Stage 10.7)
 *
 * Core coordinator for read-only explainability:
 *   - Grounds all explanations strictly in verified audit, task, and reminder evidence
 *   - Enforces user identity, RBAC, and canonical project isolation
 *   - Distinguishes Decision, Reason, Evidence, Interpretation, and Unknown
 *   - Never claims execution success without verified evidence
 *   - Never mutates state or grants execution authority
 */

import crypto from "crypto";
import type { SecurityContext, IdentityRole } from "../security/SecurityTypes.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { planStore } from "../planner/PlanStore.ts";
import { completionVerifier } from "../planner/CompletionVerifier.ts";
import { taskOrchestrator } from "../planner/TaskOrchestrator.ts";
import { hashArgs } from "../planner/CheckpointManager.ts";
import type { OrchestratedTaskPlan } from "../planner/TaskOrchestrator.ts";
import type { VerificationReport } from "../planner/PlannerTypes.ts";
import type {
  Explanation,
  SecurityExplanationQuery,
  TaskExplanationQuery,
  ReminderExplanationQuery,
  CorrelationExplanationQuery,
  EvidenceRecord,
  CompletenessStatus,
  TaskReasonCategory,
  EpistemicMemoryClass,
  MemoryExplanationItem,
  MemoryRetrievalExplanation,
  MemoryRetrievalExplanationQuery,
  DecisionFactStatus,
  PaginationMeta,
  ExecutionDecisionFact,
  PlanExplanationReport,
  StepExplanationReport,
  PlanExplanationListResponse,
} from "./ExplainabilityTypes.ts";
import {
  MAX_EVIDENCE_PER_EXPLANATION,
  MAX_EXPLANATIONS_RETURNED,
} from "./ExplainabilityTypes.ts";
import {
  adaptiveContextRetriever,
  type AdaptiveContextResult,
  type RetrievedMemoryItem,
} from "../companion/AdaptiveContextRetriever.ts";
import { explainabilityFormatter, ExplainabilityFormatter } from "./ExplainabilityFormatter.ts";
import { explainabilityEvidenceReader, ExplainabilityEvidenceReader } from "./ExplainabilityEvidenceReader.ts";

export class ExplainabilityService {
  private _reader: ExplainabilityEvidenceReader;
  private _formatter: ExplainabilityFormatter;

  constructor(
    reader: ExplainabilityEvidenceReader = explainabilityEvidenceReader,
    formatter: ExplainabilityFormatter = explainabilityFormatter,
  ) {
    this._reader = reader;
    this._formatter = formatter;
  }

  // ---------------------------------------------------------------------------
  // 1. Security Decision Explanations
  // ---------------------------------------------------------------------------

  /**
   * Explains why an action was allowed, blocked, required confirmation, or failed.
   * Grounded strictly in audit logs and policy evaluation records.
   */
  async explainSecurityDecision(
    context: SecurityContext,
    query: SecurityExplanationQuery,
  ): Promise<Explanation> {
    this._assertAuthenticated(context);

    const explanationId = crypto.randomUUID();
    const now = new Date().toISOString();
    const correlationId = query.auditId || query.eventId || query.correlationId || "security_decision";

    // 1. Lookup specific audit record if ID provided
    if (query.auditId || query.eventId) {
      const targetId = (query.auditId || query.eventId)!;
      const event = await this._reader.getAuditEventById(targetId);

      if (!event) {
        return {
          explanationId,
          correlationId: targetId,
          timestamp: now,
          category: "security_decision",
          decision: "UNKNOWN",
          reasonCategory: "UNKNOWN_DECISION",
          humanReadableReason: `No audit record found for event ID '${targetId}'.`,
          interpretation: "The requested security event is not available in the active audit ledger or log file.",
          sourceComponent: "SecurityAuditLogger",
          completenessStatus: "unavailable",
          evidence: [],
          relatedReferences: { auditId: targetId },
          limitations: ["Audit record not found or has been aged out of the active log window."],
          unknowns: ["Actual security decision and recorded policy outcome are unknown."],
        };
      }

      // Strict user ownership check (Admin role can inspect workspace events)
      if (context.role !== "admin" && event.actor?.identityId && event.actor.identityId !== context.identityId) {
        throw new Error(
          `CROSS_USER_ACCESS_DENIED: User '${context.identityId}' cannot access security audit records belonging to user '${event.actor.identityId}'.`,
        );
      }

      // Classify reason and format
      const rawReason = event.reason || "";
      const reasonCategory = this._formatter.classifySecurityReason({
        decision: event.decision,
        eventType: event.eventType,
        reason: rawReason,
      });

      const { interpretation, safeNextSteps } = this._formatter.generateSecurityInterpretation(
        reasonCategory,
        {
          toolName: event.tool || event.target?.toolName,
          role: event.actor?.role,
          reason: rawReason,
        },
      );

      const rawEvidence = this._reader.auditEventToEvidence(event);
      const { result: sanitizedEvidence } = this._formatter.sanitizeForExplanation(rawEvidence);

      return {
        explanationId,
        correlationId: event.id || targetId,
        timestamp: now,
        category: "security_decision",
        decision: event.decision || "UNKNOWN",
        reasonCategory,
        humanReadableReason: this._formatter.sanitizeText(rawReason || "No explicit reason string recorded."),
        interpretation,
        sourceComponent: "SecurityPolicyEngine",
        completenessStatus: "complete",
        evidence: [sanitizedEvidence],
        relatedReferences: {
          auditId: event.id,
          toolName: event.tool || event.target?.toolName,
          sessionId: event.actor?.sessionId,
        },
        safeNextSteps,
        limitations: [],
      };
    }

    // 2. Query user's recent security decisions
    const userEvents = await this._reader.getAuditEventsForUser(context.identityId, {
      toolName: query.toolName,
      limit: 10,
    });

    if (userEvents.length === 0) {
      return {
        explanationId,
        correlationId,
        timestamp: now,
        category: "security_decision",
        decision: "UNKNOWN",
        reasonCategory: "UNKNOWN_DECISION",
        humanReadableReason: `No recorded security decisions found for user '${context.identityId}'${query.toolName ? ` and tool '${query.toolName}'` : ""}.`,
        interpretation: "No audit events matching the query criteria were recorded.",
        sourceComponent: "SecurityPolicyEngine",
        completenessStatus: "unavailable",
        evidence: [],
        relatedReferences: { toolName: query.toolName },
        limitations: ["No matching audit events available in the recent ledger."],
      };
    }

    const latest = userEvents[userEvents.length - 1];
    const reasonCategory = this._formatter.classifySecurityReason({
      decision: latest.decision,
      eventType: latest.eventType,
      reason: latest.reason,
    });

    const { interpretation, safeNextSteps } = this._formatter.generateSecurityInterpretation(
      reasonCategory,
      {
        toolName: latest.tool || latest.target?.toolName,
        role: latest.actor?.role,
        reason: latest.reason,
      },
    );

    const evidenceList: EvidenceRecord[] = userEvents.map((e) => {
      const ev = this._reader.auditEventToEvidence(e);
      return this._formatter.sanitizeForExplanation(ev).result;
    });

    return {
      explanationId,
      correlationId: latest.id || correlationId,
      timestamp: now,
      category: "security_decision",
      decision: latest.decision || "UNKNOWN",
      reasonCategory,
      humanReadableReason: this._formatter.sanitizeText(latest.reason || "Outcome recorded in audit ledger."),
      interpretation,
      sourceComponent: "SecurityPolicyEngine",
      completenessStatus: "complete",
      evidence: evidenceList,
      relatedReferences: {
        auditId: latest.id,
        toolName: latest.tool || latest.target?.toolName,
        sessionId: latest.actor?.sessionId,
      },
      safeNextSteps,
      limitations: [],
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Task Orchestration Explanations
  // ---------------------------------------------------------------------------

  /**
   * Explains what happened during task planning, step execution, cancellation,
   * checkpoints, or recovery. Grounded strictly in plan and checkpoint records.
   */
  async explainTaskOrchestration(
    context: SecurityContext,
    query: TaskExplanationQuery,
  ): Promise<Explanation> {
    this._assertAuthenticated(context);

    const explanationId = crypto.randomUUID();
    const now = new Date().toISOString();
    const correlationId = query.planId;

    // Retrieve plan with canonical project isolation
    const plan = await this._reader.getTaskPlan(query.planId, query.projectId);

    if (!plan) {
      return {
        explanationId,
        correlationId,
        timestamp: now,
        category: "task_orchestration",
        decision: "UNKNOWN",
        reasonCategory: "PLAN_REJECTED",
        humanReadableReason: `Task plan '${query.planId}' was not found${query.projectId ? ` in project '${query.projectId}'` : ""}.`,
        interpretation: "The requested task plan does not exist or access was denied by project isolation boundaries.",
        sourceComponent: "TaskOrchestrator",
        completenessStatus: "unavailable",
        evidence: [],
        relatedReferences: { planId: query.planId, projectId: query.projectId },
        limitations: ["Plan not found in store or excluded by cross-project isolation."],
        unknowns: ["Plan structure and execution outcomes are unknown."],
      };
    }

    // Evaluate step-specific explanation if stepId provided
    if (query.stepId) {
      const step = plan.steps.find((s) => s.id === query.stepId);
      if (!step) {
        return {
          explanationId,
          correlationId,
          timestamp: now,
          category: "task_orchestration",
          decision: "UNKNOWN",
          reasonCategory: "STEP_FAILED",
          humanReadableReason: `Step '${query.stepId}' does not exist in plan '${plan.id}'.`,
          interpretation: "The requested step ID is not part of this task plan's step DAG.",
          sourceComponent: "TaskOrchestrator",
          completenessStatus: "unavailable",
          evidence: [],
          relatedReferences: { planId: plan.id, stepId: query.stepId },
          limitations: ["Step ID not found in plan steps."],
        };
      }

      let stepReasonCategory: TaskReasonCategory = "STEP_PENDING";
      const stepLimitations: string[] = [];
      if (step.status === "completed") stepReasonCategory = "STEP_COMPLETED";
      else if (step.status === "failed") stepReasonCategory = "STEP_FAILED";
      else if (step.status === "in_progress") stepReasonCategory = "STEP_RUNNING";
      else if (step.status === "waiting_for_approval") stepReasonCategory = "AWAITING_APPROVAL";
      else if (step.status === "acknowledged_unverified") {
        stepReasonCategory = "UNCERTAIN_SIDE_EFFECT";
        stepLimitations.push(
          "Step was acknowledged by operator to unblock plan execution, but external environmental side-effects were not independently proven.",
        );
      } else if (step.status === "outcome_unknown") {
        stepReasonCategory = "UNCERTAIN_SIDE_EFFECT";
        stepLimitations.push(
          "Step was interrupted in-flight; outcome is uncertain and has not been verified.",
        );
      }

      const { interpretation, safeNextSteps } = this._formatter.generateTaskInterpretation(
        stepReasonCategory,
        { planId: plan.id, stepId: step.id },
      );

      const evidence: EvidenceRecord = {
        evidenceId: `${plan.id}_${step.id}`,
        source: "plan_store",
        eventType: step.status,
        timestamp: plan.updatedAt || now,
        verified: true,
        fields: {
          stepId: step.id,
          description: this._formatter.sanitizeText(step.description),
          phase: step.phase,
          status: step.status,
          toolName: step.toolName,
          dependsOn: step.dependsOn,
          isDestructive: step.isDestructive,
          checkpointRequired: step.checkpointRequired,
        },
      };

      return {
        explanationId,
        correlationId: plan.id,
        timestamp: now,
        category: "task_orchestration",
        decision: step.status.toUpperCase(),
        reasonCategory: stepReasonCategory,
        humanReadableReason: `Step '${step.id}' is in status '${step.status}' (${step.phase} phase).`,
        interpretation,
        sourceComponent: "TaskOrchestrator",
        completenessStatus: "complete",
        evidence: [this._formatter.sanitizeForExplanation(evidence).result],
        relatedReferences: {
          planId: plan.id,
          stepId: step.id,
          projectId: plan.projectId,
        },
        safeNextSteps,
        limitations: stepLimitations,
      };
    }

    // Whole-plan explanation
    let planReasonCategory: any = "PLAN_CREATED";
    let humanReason = `Plan is currently in status '${plan.status}'.`;
    const limitations: string[] = [];

    if (plan.status === "cancelled") {
      planReasonCategory = "PLAN_CANCELLED";
      humanReason = plan.cancellationReason || "Plan was cancelled upon request.";
    } else if (plan.status === "waiting_for_approval") {
      planReasonCategory = "AWAITING_APPROVAL";
      humanReason = "Plan paused at safe boundary awaiting user approval.";
    } else if (plan.uncertainStepIds && plan.uncertainStepIds.length > 0) {
      planReasonCategory = "UNCERTAIN_SIDE_EFFECT";
      humanReason = `Plan has uncertain modifying steps requiring manual reconciliation: ${plan.uncertainStepIds.join(", ")}.`;
      limitations.push(
        "Important: Stage 10.5 invariant requires that forceReconciliation alone does NOT prove that actions succeeded; human inspection is mandatory.",
      );
    }

    const acknowledgedSteps = plan.steps.filter((s) => s.status === "acknowledged_unverified");
    if (acknowledgedSteps.length > 0) {
      limitations.push(
        `Operator acknowledged uncertainty for step(s) [${acknowledgedSteps
          .map((s) => s.id)
          .join(", ")}]; external environmental side-effects were not independently proven.`,
      );
    }

    const { interpretation, safeNextSteps } = this._formatter.generateTaskInterpretation(
      planReasonCategory,
      {
        planId: plan.id,
        uncertainStepIds: plan.uncertainStepIds,
      },
    );

    // Build evidence from checkpoints
    const evidenceList: EvidenceRecord[] = [];
    if (plan.checkpoints && plan.checkpoints.length > 0) {
      for (const cp of plan.checkpoints.slice(-MAX_EXPLANATIONS_RETURNED)) {
        const ev = this._reader.checkpointToEvidence(cp);
        evidenceList.push(this._formatter.sanitizeForExplanation(ev).result);
      }
    }

    return {
      explanationId,
      correlationId: plan.id,
      timestamp: now,
      category: "task_orchestration",
      decision: plan.status.toUpperCase(),
      reasonCategory: planReasonCategory,
      humanReadableReason: this._formatter.sanitizeText(humanReason),
      interpretation,
      sourceComponent: "TaskOrchestrator",
      completenessStatus: evidenceList.length > 0 ? "complete" : "partial",
      evidence: evidenceList,
      relatedReferences: {
        planId: plan.id,
        projectId: plan.projectId,
      },
      safeNextSteps,
      limitations,
      unknowns: evidenceList.length === 0 ? ["No durable checkpoints recorded for this plan yet."] : undefined,
    };
  }

  // ---------------------------------------------------------------------------
  // 3. Reminder Lifecycle Explanations
  // ---------------------------------------------------------------------------

  /**
   * Explains reminder status: proposal, explicit approval, scheduling, delivery,
   * or uncertain notification state. Grounded strictly in reminderStore.
   */
  async explainReminderLifecycle(
    context: SecurityContext,
    query: ReminderExplanationQuery,
  ): Promise<Explanation> {
    this._assertAuthenticated(context);

    const explanationId = crypto.randomUUID();
    const now = new Date().toISOString();
    const correlationId = query.reminderId;

    // Enforce strict user ownership
    const reminder = await this._reader.getReminderForUser(query.reminderId, context.identityId);

    if (!reminder) {
      return {
        explanationId,
        correlationId,
        timestamp: now,
        category: "reminder_lifecycle",
        decision: "UNKNOWN",
        reasonCategory: "PROPOSAL_CREATED",
        humanReadableReason: `Reminder '${query.reminderId}' was not found for user '${context.identityId}'.`,
        interpretation: "The reminder does not exist or access is restricted by user ownership boundaries.",
        sourceComponent: "ReminderService",
        completenessStatus: "unavailable",
        evidence: [],
        relatedReferences: { reminderId: query.reminderId, projectId: query.projectId },
        limitations: ["Reminder not found or user ownership does not match caller."],
        unknowns: ["Reminder scheduling and delivery history are unknown."],
      };
    }

    // Check project isolation if specified
    if (query.projectId && reminder.projectId && reminder.projectId !== query.projectId) {
      throw new Error(
        `CROSS_PROJECT_ACCESS_DENIED: Reminder '${reminder.id}' belongs to project '${reminder.projectId}', not '${query.projectId}'.`,
      );
    }

    let reminderReasonCategory: any = "REMINDER_SCHEDULED";
    let humanReason = `Reminder status is '${reminder.status}'.`;

    if (reminder.status === "proposed" || reminder.status === "awaiting_approval") {
      reminderReasonCategory = "AWAITING_APPROVAL";
      humanReason = "Reminder proposal requires explicit user approval before scheduling.";
    } else if (reminder.status === "delivered") {
      reminderReasonCategory = "NOTIFICATION_DELIVERED";
      humanReason = `Notification was delivered to the user at ${reminder.lastDeliveredAt || reminder.dueTime}.`;
    } else if (reminder.status === "delivery_unknown") {
      reminderReasonCategory = "DELIVERY_UNKNOWN";
      humanReason = "Notification hub returned indeterminate result; delivery could not be confirmed.";
    } else if (reminder.status === "failed") {
      reminderReasonCategory = "DELIVERY_FAILED";
      humanReason = "Reminder delivery failed or was suppressed.";
    } else if (reminder.approval?.revoked) {
      reminderReasonCategory = "APPROVAL_REVOKED";
      humanReason = `Approval was revoked: ${reminder.approval.revocationReason || "Reminder was modified."}`;
    }

    const { interpretation, safeNextSteps, limitations } = this._formatter.generateReminderInterpretation(
      reminderReasonCategory,
      {
        text: reminder.text,
        dueTime: reminder.dueTime,
      },
    );

    // Build evidence from occurrences
    const evidenceList: EvidenceRecord[] = [];
    for (const occ of reminder.occurrences) {
      const ev = this._reader.occurrenceToEvidence(reminder, occ);
      evidenceList.push(this._formatter.sanitizeForExplanation(ev).result);
    }

    return {
      explanationId,
      correlationId: reminder.id,
      timestamp: now,
      category: "reminder_lifecycle",
      decision: reminder.status.toUpperCase(),
      reasonCategory: reminderReasonCategory,
      humanReadableReason: this._formatter.sanitizeText(humanReason),
      interpretation,
      sourceComponent: "ReminderService",
      completenessStatus: "complete",
      evidence: evidenceList,
      relatedReferences: {
        reminderId: reminder.id,
        projectId: reminder.projectId,
        taskPlanId: reminder.taskPlanId,
      },
      safeNextSteps,
      limitations,
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Correlation Explanations
  // ---------------------------------------------------------------------------

  /**
   * Explains an event across subsystems using an explicit correlation ID.
   * Matches audit records, plans, and reminders without timestamp guessing.
   */
  async explainByCorrelationId(
    context: SecurityContext,
    query: CorrelationExplanationQuery,
  ): Promise<Explanation> {
    this._assertAuthenticated(context);

    const explanationId = crypto.randomUUID();
    const now = new Date().toISOString();
    const correlationId = query.correlationId.trim();

    // 1. Check if correlationId corresponds directly to a TaskPlan
    const plan = await this._reader.getTaskPlan(correlationId, query.projectId);
    if (plan) {
      return this.explainTaskOrchestration(context, { planId: plan.id, projectId: query.projectId });
    }

    // 2. Check if correlationId corresponds directly to a Reminder
    const reminder = await this._reader.getReminderForUser(correlationId, context.identityId);
    if (reminder) {
      return this.explainReminderLifecycle(context, { reminderId: reminder.id, projectId: query.projectId });
    }

    // 3. Search audit events explicitly by correlationId
    const events = await this._reader.getAuditEventsByCorrelation(correlationId, query.limit);
    // Filter to user-authorized events
    const authorizedEvents = context.role === "admin"
      ? events
      : events.filter((e) => e.actor?.identityId === context.identityId);

    if (authorizedEvents.length === 0) {
      return {
        explanationId,
        correlationId,
        timestamp: now,
        category: "correlation",
        decision: "UNKNOWN",
        reasonCategory: "UNKNOWN_DECISION",
        humanReadableReason: `No verified evidence found for correlation ID '${correlationId}'.`,
        interpretation: "The correlation ID does not match any authorized audit, plan, or reminder records.",
        sourceComponent: "ExplainabilityService",
        completenessStatus: "unavailable",
        evidence: [],
        relatedReferences: {},
        limitations: ["No matching records located; cross-entity correlation requires explicit matching IDs."],
      };
    }

    const latest = authorizedEvents[authorizedEvents.length - 1];
    const reasonCategory = this._formatter.classifySecurityReason({
      decision: latest.decision,
      eventType: latest.eventType,
      reason: latest.reason,
    });

    const { interpretation, safeNextSteps } = this._formatter.generateSecurityInterpretation(
      reasonCategory,
      {
        toolName: latest.tool || latest.target?.toolName,
        role: latest.actor?.role,
        reason: latest.reason,
      },
    );

    const evidenceList = authorizedEvents.map((e) => {
      const ev = this._reader.auditEventToEvidence(e);
      return this._formatter.sanitizeForExplanation(ev).result;
    });

    return {
      explanationId,
      correlationId,
      timestamp: now,
      category: "correlation",
      decision: latest.decision || "CORRELATED",
      reasonCategory,
      humanReadableReason: this._formatter.sanitizeText(latest.reason || `Found ${authorizedEvents.length} correlated audit records.`),
      interpretation,
      sourceComponent: "ExplainabilityService",
      completenessStatus: "complete",
      evidence: evidenceList,
      relatedReferences: {
        auditId: latest.id,
        toolName: latest.tool || latest.target?.toolName,
      },
      safeNextSteps,
      limitations: [],
    };
  }

  // ---------------------------------------------------------------------------
  // 5. Read-Only Memory Retrieval Explainability (Phase 13.11)
  // ---------------------------------------------------------------------------

  /**
   * Generates a safe, user-facing explanation of which memories/categories informed
   * context assembly, why each memory was relevant, its source/verification status,
   * verified vs inferred distinction, and stale/conflict warnings.
   * Strictly read-only; never exposes hidden chain-of-thought, secrets, or cross-user records.
   */
  async explainMemoryRetrieval(
    context: SecurityContext,
    query: MemoryRetrievalExplanationQuery,
  ): Promise<MemoryRetrievalExplanation> {
    this._assertAuthenticated(context);

    const explanationId = crypto.randomUUID();
    const now = new Date().toISOString();

    let result: AdaptiveContextResult;
    if (query.retrievalResult) {
      result = query.retrievalResult;
    } else {
      result = await adaptiveContextRetriever.retrieveAndAssembleContext({
        query: query.query || "",
        projectName: query.projectName,
        ownerId: context.identityId,
        sessionId: query.sessionId || context.sessionId,
        deviceId: query.deviceId || context.deviceId,
        isExternal: query.isExternal ?? !context.isLocal,
        includeShared: query.includeShared ?? Boolean(context.isLocal),
        isStepUpAuthenticated: Boolean(query.isStepUpAuthenticated),
        failClosedOnLockdown: true,
      });
    }

    if (result.diagnostics.failClosed) {
      return {
        explanationId,
        timestamp: now,
        category: "memory_retrieval",
        completenessStatus: "unavailable",
        categoriesUsed: [],
        knowledgeTypesUsed: [],
        verifiedCount: 0,
        inferredCount: 0,
        unverifiedCount: 0,
        staleCount: 0,
        conflictCount: 0,
        items: [],
        summary: `Context retrieval was blocked fail-closed (${result.diagnostics.failClosedReason || "security policy"}).`,
        limitations: [
          `Retrieval halted: ${result.diagnostics.failClosedReason || "security gate active"}.`,
        ],
        diagnostics: {
          candidateCount: result.diagnostics.candidateCount,
          selectedCount: 0,
          filteredOutCount: result.diagnostics.filteredOutCount,
          retrievalMode: result.diagnostics.retrievalMode,
          usedFallback: result.diagnostics.usedFallback,
          latencyMs: result.diagnostics.latencyMs,
          budgetLimit: result.diagnostics.budgetLimit,
          assembledLength: result.diagnostics.assembledLength,
        },
      };
    }

    const categoriesSet = new Set<string>();
    const knowledgeTypesSet = new Set<string>();
    let verifiedCount = 0;
    let inferredCount = 0;
    let unverifiedCount = 0;
    let staleCount = 0;
    let conflictCount = 0;

    const boundedMemories = (result.memories || []).slice(0, MAX_EVIDENCE_PER_EXPLANATION);
    const items: MemoryExplanationItem[] = boundedMemories.map((m: RetrievedMemoryItem) => {
      categoriesSet.add(m.category);
      if (m.knowledgeType) knowledgeTypesSet.add(m.knowledgeType);

      const bd = m.scoreBreakdown;
      const relevanceReasons: string[] = [];
      if (bd) {
        if (bd.semanticSimilarityScore > 0.25) relevanceReasons.push("High semantic similarity");
        if (bd.keywordRelevanceScore > 0.25) relevanceReasons.push("Strong keyword/identifier match");
        if (bd.projectRelevanceScore > 0) relevanceReasons.push("Matches active project scope");
        if (bd.relationshipRelevanceScore > 0) relevanceReasons.push("Connected via Knowledge Graph relationship");
        if (bd.queryIntentScore > 0) relevanceReasons.push("Matches query intent & knowledge category");
        if (bd.verificationScore > 0 || bd.sourceQualityScore > 0.5) relevanceReasons.push("High-trust verified or explicit source");
        if (bd.freshnessScore < 0) relevanceReasons.push("Down-ranked due to age/staleness");
      }
      if (relevanceReasons.length === 0) {
        relevanceReasons.push("Selected by relevance ranking within caller scope");
      }

      const isExplicitVerified =
        (m.verificationStatus === "user_confirmed" ||
          m.verificationStatus === "tool_verified" ||
          m.verificationStatus === "test_verified") &&
        !m.isInferredMatch &&
        !m.isInferredAssertion;

      const isInferred =
        Boolean(m.isInferredMatch) ||
        Boolean(m.isInferredAssertion) ||
        ((m.source === "conversation_extracted" || m.source === "system_generated") &&
          !isExplicitVerified);

      const epistemicClass: EpistemicMemoryClass = isExplicitVerified
        ? "verified"
        : isInferred
          ? "inferred"
          : "unverified";

      if (epistemicClass === "verified") verifiedCount++;
      else if (epistemicClass === "inferred") inferredCount++;
      else unverifiedCount++;

      const isStale =
        m.status === "needs_revalidation" ||
        (Boolean(m.freshnessAction) && m.freshnessAction !== "none");
      const hasConflict =
        m.hasContradiction === true || m.verificationStatus === "contradicted";

      if (isStale) staleCount++;
      if (hasConflict) conflictCount++;

      const warnings: string[] = [];
      if (hasConflict) {
        warnings.push("Potential conflict detected; treat fact as disputed pending human confirmation.");
      }
      if (isStale) {
        warnings.push(
          m.freshnessAction === "propose_reverify" || m.status === "needs_revalidation"
            ? "Memory may be outdated and needs re-verification."
            : "Memory age triggered staleness advisory.",
        );
      }
      if (epistemicClass === "inferred") {
        warnings.push("Inferred or extracted information rather than user-verified fact.");
      }

      const rawSnippet = m.summary ? m.summary : m.text;
      const cleanSnippet = this._formatter.sanitizeText(rawSnippet).slice(0, 220);
      const cleanRef = m.sourceProvenance?.reference
        ? this._formatter.sanitizeText(m.sourceProvenance.reference)
        : undefined;

      return {
        memoryId: m.id,
        category: m.category,
        ...(m.knowledgeType ? { knowledgeType: m.knowledgeType } : {}),
        relevanceReasons,
        relevanceScore: m.relevanceScore,
        source: m.source,
        ...(m.verificationStatus ? { verificationStatus: m.verificationStatus } : {}),
        ...(cleanRef ? { sourceReference: cleanRef } : {}),
        epistemicClass,
        isStale,
        ...(m.freshnessAction ? { freshnessAction: m.freshnessAction } : {}),
        hasConflict,
        warnings,
        snippet: cleanSnippet,
      };
    });

    const categoriesUsed = Array.from(categoriesSet);
    const knowledgeTypesUsed = Array.from(knowledgeTypesSet);
    const limitations: string[] = [];
    if (result.diagnostics.usedFallback) {
      limitations.push("Semantic vectors ran in deterministic fallback mode; online embedding model was not used.");
    }
    if ((result.memories?.length || 0) > MAX_EVIDENCE_PER_EXPLANATION) {
      limitations.push(`Explanation capped at ${MAX_EVIDENCE_PER_EXPLANATION} retrieved memories.`);
    }
    if ((result.diagnostics.filteredOutCount ?? 0) > 0) {
      limitations.push(
        `${result.diagnostics.filteredOutCount} out-of-scope, archived, expired, or unauthorized memory candidate(s) were excluded before ranking.`,
      );
    }

    const summary =
      items.length === 0
        ? "No persistent memories were selected for this context."
        : `Used ${items.length} memory item(s) across categories [${categoriesUsed.join(", ")}] (${verifiedCount} verified, ${inferredCount} inferred, ${unverifiedCount} unverified; ${staleCount} stale, ${conflictCount} potential conflict(s)).`;

    return {
      explanationId,
      timestamp: now,
      category: "memory_retrieval",
      completenessStatus:
        (result.diagnostics.sourcesFailed?.length || 0) > 0 ? "partial" : "complete",
      categoriesUsed,
      knowledgeTypesUsed,
      verifiedCount,
      inferredCount,
      unverifiedCount,
      staleCount,
      conflictCount,
      items,
      summary: this._formatter.sanitizeText(summary),
      limitations,
      diagnostics: {
        candidateCount: result.diagnostics.candidateCount,
        selectedCount: items.length,
        filteredOutCount: result.diagnostics.filteredOutCount,
        retrievalMode: result.diagnostics.retrievalMode,
        usedFallback: result.diagnostics.usedFallback,
        latencyMs: result.diagnostics.latencyMs,
        budgetLimit: result.diagnostics.budgetLimit,
        assembledLength: result.diagnostics.assembledLength,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Phase 17.9 — Grounded Execution Plan & Step Explainability Engine
  // -------------------------------------------------------------------------

  /**
   * Bounded read-only listing of TaskPlans visible to the authenticated caller.
   */
  async listExplainablePlans(
    context: SecurityContext,
    options?: {
      projectId?: string;
      status?: string;
      consistencyStatus?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<PlanExplanationListResponse> {
    this._assertNonGuestPlanAccess(context);
    const effectiveProjectId = this._resolveEffectiveProjectFilter(
      context,
      options?.projectId,
    );

    const { plans, pagination } = await this._reader.listTaskPlansForCaller({
      identityId: context.identityId,
      role: context.role,
      projectId: effectiveProjectId,
      status: options?.status?.trim() || undefined,
      consistencyStatus: options?.consistencyStatus?.trim() || undefined,
      search: options?.search?.trim() || undefined,
      page: options?.page,
      limit: options?.limit,
    });

    securityAuditLogger.logEvent({
      eventType: "TOOL_ALLOW",
      actor: {
        identityId: context.identityId,
        role: (context.role || "user") as IdentityRole,
        ipAddress: context.ipAddress || "127.0.0.1",
        sessionId: context.sessionId,
        deviceId: context.deviceId,
        isLocal: context.isLocal,
      },
      target: {
        toolName: "explainability.listPlans",
        resource: effectiveProjectId || "all_visible_plans",
      },
      riskLevel: "LOW",
      decision: "ALLOW",
      reason: "Listed explainable TaskPlans",
      metadata: {
        page: pagination.page,
        limit: pagination.limit,
        returnedCount: plans.length,
        projectId: effectiveProjectId,
      },
    });

    return {
      plans: plans.map((p) => {
        const uncertainCount = Array.isArray(p.uncertainStepIds) ? p.uncertainStepIds.length : 0;
        const verified =
          p.status === "completed" &&
          p.consistencyStatus !== "INCONSISTENT" &&
          p.consistencyStatus !== "UNVERIFIED" &&
          uncertainCount === 0 &&
          p.verificationReport?.verified === true;
        return {
          id: p.id,
          status: p.status,
          consistencyStatus: p.consistencyStatus || "UNVERIFIED",
          goal: this._formatter.sanitizeText(p.goal?.objective || ""),
          category: p.goal?.category || "general",
          priority: p.goal?.priority || "normal",
          stepCount: p.steps.length,
          completedSteps: p.steps.filter((s) => s.status === "completed").length,
          uncertainStepCount: uncertainCount,
          verified,
          ownerId: p.ownerId,
          projectId: p.projectId,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        };
      }),
      pagination,
    };
  }

  /**
   * Generate a grounded, evidence-backed explanation for a TaskPlan (read-only).
   */
  async explainPlanExecution(
    context: SecurityContext,
    query: {
      planId: string;
      projectId?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<PlanExplanationReport> {
    this._assertNonGuestPlanAccess(context);
    const plan = await this._loadAndAuthorizePlan(context, query.planId, query.projectId);
    const built = await this._buildPlanExplanationCore(plan, {
      page: query.page,
      limit: query.limit,
    });

    securityAuditLogger.logEvent({
      eventType: "TOOL_ALLOW",
      actor: {
        identityId: context.identityId,
        role: (context.role || "user") as IdentityRole,
        ipAddress: context.ipAddress || "127.0.0.1",
        sessionId: context.sessionId,
        deviceId: context.deviceId,
        isLocal: context.isLocal,
      },
      target: {
        toolName: "explainability.explainPlan",
        resource: `plan:${plan.id}`,
      },
      riskLevel: "LOW",
      decision: "ALLOW",
      reason: "Read grounded plan execution explanation",
      metadata: {
        planId: plan.id,
        projectId: plan.projectId,
        page: built.report.historyPagination.page,
        limit: built.report.historyPagination.limit,
      },
    });

    return built.report;
  }

  /**
   * Generate a grounded, evidence-backed explanation for a single PlanStep (read-only).
   */
  async explainStepExecution(
    context: SecurityContext,
    query: {
      planId: string;
      stepId: string;
      projectId?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<StepExplanationReport> {
    this._assertNonGuestPlanAccess(context);
    const plan = await this._loadAndAuthorizePlan(context, query.planId, query.projectId);
    const step = plan.steps.find((s) => s.id === query.stepId);
    if (!step) {
      throw new Error(`STEP_NOT_FOUND: Step '${query.stepId}' not found on plan '${plan.id}'.`);
    }

    const built = await this._buildPlanExplanationCore(plan, {
      page: query.page,
      limit: query.limit,
    });

    const stepMap = new Map(plan.steps.map((s) => [s.id, s]));
    const dependencies = (step.dependsOn || []).map((depId) => {
      const dep = stepMap.get(depId);
      const satisfied =
        !!dep &&
        dep.status === "completed" &&
        dep.verificationStatus !== "verified_failure" &&
        dep.verificationStatus !== "outcome_unknown" &&
        dep.verificationStatus !== "acknowledged_unverified";
      return {
        stepId: depId,
        status: dep?.status || "missing",
        verificationStatus: dep?.verificationStatus,
        satisfied,
      };
    });

    const expectedArgsHash = hashArgs(step.toolArgs || {});
    const argsHashMatches = !step.argsHash || step.argsHash === expectedArgsHash;
    const staleFlags = built.report.verificationSummary.staleFlags.filter(
      (f) => f.includes(step.id) || f.startsWith("verification_report_stale"),
    );
    const conflictFlags = built.report.verificationSummary.conflictFlags.filter(
      (f) => f.includes(step.id),
    );
    if (!argsHashMatches && !conflictFlags.some((f) => f.includes("args_hash_mismatch"))) {
      conflictFlags.push(`step_args_hash_mismatch:${step.id}`);
    }
    const unverifiedFlags = built.report.verificationSummary.unverifiedFlags.filter(
      (f) => f.includes(step.id) || step.verificationStatus === "outcome_unknown" || step.verificationStatus === "unverified",
    );

    const checkpoint = (plan.approvalCheckpoints || []).find(
      (cp) => cp.stepId === step.id || cp.id === step.checkpointId,
    );
    const approvalOutcome = checkpoint
      ? {
          checkpointId: checkpoint.id,
          status: checkpoint.status,
          approvedBy: checkpoint.approvedBy,
          rejectedBy: checkpoint.rejectedBy,
          argsHashMatch: checkpoint.argsHash === expectedArgsHash,
          expiresAt: checkpoint.expiresAt,
        }
      : undefined;

    const recoveryAttempts = built.recoverySummaryList.filter(
      (r) =>
        r.stepId === step.id ||
        (step.recoveryResultIds || []).includes(r.recoveryId),
    );

    const stepDecisions = built.report.decisions.filter(
      (d) => !d.stepId || d.stepId === step.id,
    );

    const stepEvidence = built.allEvidence
      .filter((ev) => {
        const fields = ev.fields || {};
        const meta = (fields.metadata as Record<string, unknown> | undefined) || {};
        const stepMatch =
          fields.stepId === step.id ||
          meta.stepId === step.id ||
          (fields.tool && fields.tool === step.toolName);
        return Boolean(stepMatch);
      })
      .slice(0, MAX_EVIDENCE_PER_EXPLANATION);

    const selectionRationale = this._formatter.sanitizeText(
      step.selectionReason ||
        `Selected tool '${step.toolName}' for phase '${step.phase}' (${step.isDestructive ? "modifying/destructive" : "read-only"}).`,
    );

    const schedulingRationale = this._formatter.sanitizeText(
      step.waveScheduledMode === "parallel_readonly"
        ? `Scheduled in bounded parallel read-only wave (dependencies: [${step.dependsOn.join(", ") || "none"}]).`
        : step.isDestructive || step.checkpointRequired
          ? `Serialized execution required (${step.checkpointRequired ? "human checkpoint barrier" : "modifying operation"}).`
          : `Scheduled in serialized wave (dependencies: [${step.dependsOn.join(", ") || "none"}]).`,
    );

    const completenessStatus: CompletenessStatus =
      conflictFlags.length > 0 || staleFlags.length > 0 || unverifiedFlags.length > 0
        ? "partial"
        : stepDecisions.length > 0
          ? "complete"
          : "partial";

    const limitations: string[] = [];
    if (stepEvidence.length === 0) {
      limitations.push("No directly linked audit or checkpoint evidence records matched this stepId.");
    }
    if (!argsHashMatches) {
      limitations.push("Step arguments hash does not match stored argsHash — treating step provenance as CONFLICTING.");
    }

    const safeNextSteps: string[] = [];
    if (step.status === "outcome_unknown" || step.verificationStatus === "outcome_unknown") {
      safeNextSteps.push("Run read-only verification (`POST /api/explain/plans/:id/verify`) or inspect workspace artifacts before retrying.");
    } else if (checkpoint?.status === "pending") {
      safeNextSteps.push("Operator confirmation required out-of-band before executing this step.");
    }

    securityAuditLogger.logEvent({
      eventType: "TOOL_ALLOW",
      actor: {
        identityId: context.identityId,
        role: (context.role || "user") as IdentityRole,
        ipAddress: context.ipAddress || "127.0.0.1",
        sessionId: context.sessionId,
        deviceId: context.deviceId,
        isLocal: context.isLocal,
      },
      target: {
        toolName: "explainability.explainStep",
        resource: `plan:${plan.id}:step:${step.id}`,
      },
      riskLevel: "LOW",
      decision: "ALLOW",
      reason: "Read grounded step execution explanation",
      metadata: { planId: plan.id, stepId: step.id, projectId: plan.projectId },
    });

    return this._formatter.sanitizeForExplanation({
      explanationId: `exp_step_${crypto.randomUUID()}`,
      planId: plan.id,
      stepId: step.id,
      phase: step.phase,
      status: step.status,
      verificationStatus: step.verificationStatus || "unverified",
      toolName: step.toolName,
      argsHash: expectedArgsHash,
      assignedAgent: step.assignedAgent,
      executionAttemptId: step.executionAttemptId,
      generatedAt: new Date().toISOString(),
      selectionRationale,
      dependencies,
      schedulingRationale,
      approvalOutcome,
      recoveryAttempts,
      decisions: stepDecisions,
      evidence: stepEvidence,
      staleFlags,
      conflictFlags,
      unverifiedFlags,
      completenessStatus,
      limitations,
      safeNextSteps,
    }).result;
  }

  /**
   * Perform strictly read-only verification + convergence evaluation against a TaskPlan
   * without mutating PlanStore or re-running any destructive operations.
   */
  async verifyPlanReadOnly(
    context: SecurityContext,
    query: { planId: string; projectId?: string },
  ): Promise<{
    verified: boolean;
    consistencyStatus: string;
    verificationReport: VerificationReport;
    explanation: PlanExplanationReport;
  }> {
    this._assertNonGuestPlanAccess(context);
    const plan = await this._loadAndAuthorizePlan(context, query.planId, query.projectId);
    const built = await this._buildPlanExplanationCore(plan, { page: 1, limit: 20 });

    securityAuditLogger.logEvent({
      eventType: "TOOL_ALLOW",
      actor: {
        identityId: context.identityId,
        role: (context.role || "user") as IdentityRole,
        ipAddress: context.ipAddress || "127.0.0.1",
        sessionId: context.sessionId,
        deviceId: context.deviceId,
        isLocal: context.isLocal,
      },
      target: {
        toolName: "explainability.verifyPlanReadOnly",
        resource: `plan:${plan.id}`,
      },
      riskLevel: "LOW",
      decision: "ALLOW",
      reason: "Executed read-only plan verification and grounded explanation",
      metadata: {
        planId: plan.id,
        verified: built.liveVerification.verified,
        consistencyStatus: built.liveConsistency.status,
      },
    });

    return {
      verified: built.report.verificationSummary.verified,
      consistencyStatus: built.report.verificationSummary.consistencyStatus,
      verificationReport: this._formatter.sanitizeForExplanation(built.liveVerification).result,
      explanation: built.report,
    };
  }

  private _assertNonGuestPlanAccess(context: SecurityContext): void {
    this._assertAuthenticated(context);
    const roleLower = (context.role || "").toLowerCase();
    if (!roleLower || roleLower === "guest") {
      throw new Error("PERMISSION_DENIED: Guest callers are not permitted to access plan explanations.");
    }
  }

  private _resolveEffectiveProjectFilter(
    context: SecurityContext,
    requestedProjectId?: string,
  ): string | undefined {
    const reqProj = requestedProjectId?.trim() || undefined;
    const ctxProj = (context as SecurityContext & { projectId?: string }).projectId?.trim() || undefined;
    const roleLower = (context.role || "").toLowerCase();
    if (ctxProj && reqProj && ctxProj !== reqProj && roleLower !== "admin") {
      throw new Error(
        `CROSS_PROJECT_ACCESS_DENIED: Caller scoped to project '${ctxProj}' cannot query project '${reqProj}'.`,
      );
    }
    return reqProj || ctxProj;
  }

  private async _loadAndAuthorizePlan(
    context: SecurityContext,
    planId: string,
    requestedProjectId?: string,
  ): Promise<OrchestratedTaskPlan> {
    if (!planId || typeof planId !== "string" || !planId.trim()) {
      throw new Error("PLAN_NOT_FOUND: Valid planId is required.");
    }
    const plan = (await planStore.getPlan(planId.trim())) as OrchestratedTaskPlan | undefined;
    if (!plan) {
      throw new Error(`PLAN_NOT_FOUND: TaskPlan '${planId}' not found.`);
    }

    const roleLower = (context.role || "").toLowerCase();
    if (roleLower !== "admin" && plan.ownerId && plan.ownerId !== context.identityId) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: context.identityId,
          role: (context.role || "user") as IdentityRole,
          ipAddress: context.ipAddress || "127.0.0.1",
          sessionId: context.sessionId,
          deviceId: context.deviceId,
          isLocal: context.isLocal,
        },
        target: { toolName: "explainability.plan", resource: `plan:${plan.id}` },
        riskLevel: "MEDIUM",
        decision: "BLOCK",
        reason: "PLAN_OWNERSHIP_DENIED: Caller does not own this TaskPlan",
        metadata: { planId: plan.id, ownerId: plan.ownerId },
      });
      throw new Error(`PLAN_OWNERSHIP_DENIED: Caller '${context.identityId}' does not own plan '${plan.id}'.`);
    }

    const reqProj = requestedProjectId?.trim();
    const ctxProj = (context as SecurityContext & { projectId?: string }).projectId?.trim();
    if (reqProj && plan.projectId && plan.projectId !== reqProj && roleLower !== "admin") {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: context.identityId,
          role: (context.role || "user") as IdentityRole,
          ipAddress: context.ipAddress || "127.0.0.1",
          sessionId: context.sessionId,
          deviceId: context.deviceId,
          isLocal: context.isLocal,
        },
        target: { toolName: "explainability.plan", resource: `plan:${plan.id}` },
        riskLevel: "MEDIUM",
        decision: "BLOCK",
        reason: "CROSS_PROJECT_ACCESS_DENIED",
        metadata: { planId: plan.id, planProjectId: plan.projectId, requestedProjectId: reqProj },
      });
      throw new Error(`CROSS_PROJECT_ACCESS_DENIED: Plan '${plan.id}' belongs to another project.`);
    }
    if (ctxProj && plan.projectId && plan.projectId !== ctxProj && roleLower !== "admin") {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: context.identityId,
          role: (context.role || "user") as IdentityRole,
          ipAddress: context.ipAddress || "127.0.0.1",
          sessionId: context.sessionId,
          deviceId: context.deviceId,
          isLocal: context.isLocal,
        },
        target: { toolName: "explainability.plan", resource: `plan:${plan.id}` },
        riskLevel: "MEDIUM",
        decision: "BLOCK",
        reason: "CROSS_PROJECT_ACCESS_DENIED",
        metadata: { planId: plan.id, planProjectId: plan.projectId, callerProjectId: ctxProj },
      });
      throw new Error(`CROSS_PROJECT_ACCESS_DENIED: Plan '${plan.id}' belongs to another project.`);
    }

    return plan;
  }

  private async _buildPlanExplanationCore(
    plan: OrchestratedTaskPlan,
    paginationInput: { page?: number; limit?: number },
  ): Promise<{
    report: PlanExplanationReport;
    liveVerification: VerificationReport;
    liveConsistency: { consistent: boolean; status: string; issues: string[]; uncertainStepIds: string[] };
    allEvidence: EvidenceRecord[];
    recoverySummaryList: Array<{
      recoveryId: string;
      strategyId: string;
      status: string;
      stepId?: string;
      executed?: boolean;
      rollbackVerified?: boolean;
      timestamp: number;
    }>;
  }> {
    // Deep-clone before running read-only CompletionVerifier & consistency validation so PlanStore is never mutated.
    const planClone = JSON.parse(JSON.stringify(plan)) as OrchestratedTaskPlan;
    const liveVerification = await completionVerifier.verify(planClone);
    const liveConsistency = taskOrchestrator.validatePlanStateConsistency(planClone);

    const auditEvents = await this._reader.getPlanRelatedAuditEvents(plan);
    const runtimeRecoveryRecords = this._reader.getRecoveryRecordsForPlan(plan.id);

    const allEvidence: EvidenceRecord[] = [
      ...auditEvents.map((ev) => this._reader.auditEventToEvidence(ev)),
      ...(plan.approvalCheckpoints || []).map((cp) => ({
        evidenceId: cp.id,
        source: "checkpoint" as const,
        eventType: `CHECKPOINT_${cp.status.toUpperCase()}`,
        timestamp: cp.resolvedAt || cp.createdAt,
        verified: typeof cp.argsHash === "string" && cp.argsHash.length === 64,
        fields: {
          planId: cp.planId,
          stepId: cp.stepId,
          toolName: cp.toolName,
          status: cp.status,
          impactLevel: cp.impactLevel,
          approvedBy: cp.approvedBy,
          rejectedBy: cp.rejectedBy,
          argsHash: cp.argsHash,
          expiresAt: cp.expiresAt,
        },
        hash: cp.argsHash,
      })),
    ];

    for (const rr of runtimeRecoveryRecords) {
      const rollbackVerified = rr.rollbackReport
        ? rr.rollbackReport.verifiedFiles.length > 0 &&
          rr.rollbackReport.verifiedFiles.every((f) => f.restored)
        : undefined;
      allEvidence.push({
        evidenceId: rr.recoveryId,
        source: "recovery_engine",
        eventType: `RECOVERY_${rr.status}`,
        timestamp: new Date(rr.timestamp || Date.now()).toISOString(),
        verified: rr.executed === true && (rr.status === "SUCCESS" || Boolean(rollbackVerified)),
        fields: {
          recoveryId: rr.recoveryId,
          failureId: rr.failureId,
          strategyId: rr.strategyId,
          status: rr.status,
          executed: rr.executed,
          rollbackVerified,
          durationMs: rr.elapsedMs,
        },
      });
    }

    if (plan.verificationReport) {
      allEvidence.push({
        evidenceId: `ver_${plan.id}`,
        source: "verification_report",
        eventType: "VERIFICATION_REPORT",
        timestamp: plan.verificationReport.generatedAt,
        verified: plan.verificationReport.verified === true,
        fields: {
          score: plan.verificationReport.score,
          verified: plan.verificationReport.verified,
          checkResults: plan.verificationReport.checkResults,
          summary: plan.verificationReport.summary,
        },
      });
    }

    allEvidence.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

    const staleFlags: string[] = [];
    const conflictFlags: string[] = [];
    const unverifiedFlags: string[] = [];

    if (
      plan.verificationReport &&
      Date.parse(plan.verificationReport.generatedAt) < Date.parse(plan.updatedAt)
    ) {
      staleFlags.push(
        `verification_report_stale: stored VerificationReport (${plan.verificationReport.generatedAt}) predates latest TaskPlan update (${plan.updatedAt}).`,
      );
    }

    if (plan.status === "outcome_unknown" || plan.status === "recovery_required") {
      unverifiedFlags.push(`plan_status_${plan.status}`);
    }
    if (liveConsistency.status === "INCONSISTENT") {
      conflictFlags.push(...liveConsistency.issues);
    } else if (liveConsistency.status === "UNVERIFIED") {
      unverifiedFlags.push(...liveConsistency.issues);
    }

    if (plan.status === "completed" && !liveVerification.verified) {
      conflictFlags.push(
        `false_completion_detected: plan status is 'completed' but read-only re-verification returned verified=false (${liveVerification.summary}).`,
      );
    }

    const decisions: ExecutionDecisionFact[] = [];
    const planningOrigin = plan.planningMetadata?.mode || "deterministic";
    const isLlmAssisted = planningOrigin === "llm_assisted";

    decisions.push({
      id: `dec_goal_${plan.id}`,
      factType: "goal_decomposition",
      status: plan.planningMetadata?.groundedInWorkspace !== false ? "VERIFIED" : "UNVERIFIED",
      isActualExecutionFact: !isLlmAssisted,
      isLlmAssisted,
      timestamp: plan.createdAt,
      sourceComponent: isLlmAssisted ? "TaskPlanner+LLMProposal" : "GoalParser+TaskPlanner",
      summary: isLlmAssisted
        ? `Goal '${plan.goal.objective}' decomposed using constrained LLM proposal (grounded=${Boolean(plan.planningMetadata?.groundedInWorkspace)}).`
        : `Goal '${plan.goal.objective}' decomposed deterministically (${plan.steps.length} step(s)).`,
      evidenceRefs: [`plan:${plan.id}`],
      details: {
        planningOrigin,
        groundedInWorkspace: plan.planningMetadata?.groundedInWorkspace,
        criticApproved: plan.planningMetadata?.criticApproved,
        criticRevisions: plan.planningMetadata?.criticRevisions,
      },
    });

    const stepMap = new Map(plan.steps.map((s) => [s.id, s]));
    const persistedCpByStep = new Map(
      (plan.approvalCheckpoints || []).map((cp) => [cp.stepId, cp]),
    );

    for (const step of plan.steps) {
      const expectedHash = hashArgs(step.toolArgs || {});
      const argsMismatch = Boolean(step.argsHash && step.argsHash !== expectedHash);
      if (argsMismatch) {
        conflictFlags.push(`step_args_hash_mismatch:${step.id}`);
      }
      if (
        step.status === "outcome_unknown" ||
        step.verificationStatus === "outcome_unknown" ||
        step.verificationStatus === "acknowledged_unverified"
      ) {
        unverifiedFlags.push(`step_unverified:${step.id}`);
      }

      decisions.push({
        id: `dec_tool_${step.id}`,
        factType: "tool_selection",
        stepId: step.id,
        status: argsMismatch
          ? "CONFLICTING"
          : step.status === "failed"
            ? "FAILED"
            : step.status === "skipped" || step.verificationStatus === "outcome_unknown"
              ? "UNVERIFIED"
              : "VERIFIED",
        isActualExecutionFact: true,
        isLlmAssisted: false,
        timestamp: step.startedAt || step.completedAt || plan.createdAt,
        sourceComponent: "TaskPlanner+TaskOrchestrator",
        toolName: step.toolName,
        summary:
          step.selectionReason ||
          `Selected '${step.toolName}' for '${step.phase}' phase (${step.isDestructive ? "modifying" : "read-only"}).`,
        evidenceRefs: [...(step.verificationEvidenceRefs || []), `step:${step.id}`],
        details: {
          argsHashMatch: !argsMismatch,
          dependsOn: step.dependsOn,
          waveScheduledMode: step.waveScheduledMode,
        },
      });

      if (step.dependsOn.length > 0) {
        const missingDeps = step.dependsOn.filter((d) => !stepMap.has(d));
        decisions.push({
          id: `dec_dag_${step.id}`,
          factType: "dag_dependency",
          stepId: step.id,
          status: missingDeps.length > 0 ? "CONFLICTING" : "VERIFIED",
          isActualExecutionFact: true,
          isLlmAssisted: false,
          timestamp: step.startedAt || plan.createdAt,
          sourceComponent: "TaskOrchestrator",
          summary: `Step '${step.id}' depends on [${step.dependsOn.join(", ")}]${missingDeps.length > 0 ? ` (missing: ${missingDeps.join(", ")})` : ""}.`,
          evidenceRefs: step.dependsOn.map((d) => `step:${d}`),
        });
      }

      if (step.retryCount > 0) {
        decisions.push({
          id: `dec_retry_${step.id}`,
          factType: "retry_attempt",
          stepId: step.id,
          status: step.status === "completed" ? "VERIFIED" : "FAILED",
          isActualExecutionFact: true,
          isLlmAssisted: false,
          timestamp: step.completedAt || plan.updatedAt,
          sourceComponent: "StepExecutor",
          toolName: step.toolName,
          summary: `Step '${step.id}' executed ${step.retryCount} retry attempt(s) (maxRetries=${step.maxRetries}).`,
          evidenceRefs: [`step:${step.id}`],
        });
      }

      const cp = persistedCpByStep.get(step.id);
      if (cp) {
        const cpExpired = cp.status === "expired" || (cp.status === "pending" && Date.parse(cp.expiresAt) < Date.now());
        if (cpExpired && !staleFlags.includes(`checkpoint_expired:${cp.id}`)) {
          staleFlags.push(`checkpoint_expired:${cp.id}`);
        }
        decisions.push({
          id: `dec_cp_${cp.id}`,
          factType: "approval_outcome",
          stepId: step.id,
          status:
            cp.argsHash !== expectedHash
              ? "CONFLICTING"
              : cpExpired
                ? "STALE"
                : cp.status === "rejected"
                  ? "BLOCKED"
                  : cp.status === "approved" || cp.status === "consumed"
                    ? "VERIFIED"
                    : "UNVERIFIED",
          isActualExecutionFact: true,
          isLlmAssisted: false,
          timestamp: cp.resolvedAt || cp.createdAt,
          sourceComponent: "CheckpointManager",
          toolName: step.toolName,
          summary: `Checkpoint '${cp.id}' status='${cp.status}'${cp.approvedBy ? ` approvedBy='${cp.approvedBy}'` : ""}${cp.rejectedBy ? ` rejectedBy='${cp.rejectedBy}'` : ""}.`,
          evidenceRefs: [`checkpoint:${cp.id}`],
        });
      }

      if (step.verificationStatus || step.reconciliation || step.observedState) {
        decisions.push({
          id: `dec_ver_${step.id}`,
          factType: "verification_outcome",
          stepId: step.id,
          status:
            step.verificationStatus === "verified_success"
              ? "VERIFIED"
              : step.verificationStatus === "verified_failure"
                ? "FAILED"
                : "UNVERIFIED",
          isActualExecutionFact: true,
          isLlmAssisted: false,
          timestamp: step.completedAt || plan.updatedAt,
          sourceComponent: step.reconciliation ? "RecoveryReconciler" : "CompletionVerifier",
          toolName: step.toolName,
          summary: step.observedState
            ? `Verification status='${step.verificationStatus || "unverified"}': ${step.observedState}`
            : `Verification status='${step.verificationStatus || "unverified"}'.`,
          evidenceRefs: step.verificationEvidenceRefs || [`step:${step.id}`],
        });
      }
    }

    for (const wd of plan.schedulingDecisions || []) {
      decisions.push({
        id: `dec_wave_${decisions.length}`,
        factType: "wave_scheduling",
        status: "VERIFIED",
        isActualExecutionFact: true,
        isLlmAssisted: false,
        timestamp: wd.timestamp,
        sourceComponent: "PlannerCoordinator+TaskOrchestrator",
        summary: wd.reason,
        evidenceRefs: wd.stepIds.map((id) => `step:${id}`),
        details: { waveMode: wd.waveMode, stepIds: wd.stepIds },
      });
    }

    for (const h of plan.agentHandoffs || []) {
      decisions.push({
        id: `dec_handoff_${h.id}`,
        factType: "agent_handoff",
        stepId: h.stepId,
        status: h.status === "failed" || h.status === "rejected" ? "FAILED" : "VERIFIED",
        isActualExecutionFact: true,
        isLlmAssisted: false,
        timestamp: h.timestamp,
        sourceComponent: h.fromAgent,
        summary: `Agent handoff '${h.fromAgent}' -> '${h.toAgent}' (${h.status})${h.notes ? `: ${h.notes}` : ""}`,
        evidenceRefs: [`handoff:${h.id}`],
      });
    }

    // Merge canonical plan recoveryResults with live SelfCorrectionCoordinator records (deduplicated)
    const recoverySummaryMap = new Map<
      string,
      {
        recoveryId: string;
        failureId?: string;
        strategyId: string;
        status: string;
        stepId?: string;
        executed?: boolean;
        rollbackVerified?: boolean;
        timestamp: number;
      }
    >();
    for (const rr of plan.recoveryResults || []) {
      recoverySummaryMap.set(rr.recoveryId, {
        recoveryId: rr.recoveryId,
        failureId: rr.failureId,
        strategyId: rr.strategyId,
        status: rr.status,
        stepId: rr.stepId,
        executed: rr.executed,
        rollbackVerified: rr.rollbackVerified,
        timestamp: rr.timestamp,
      });
    }
    for (const rr of runtimeRecoveryRecords) {
      if (!recoverySummaryMap.has(rr.recoveryId)) {
        const rollbackVerified = rr.rollbackReport
          ? rr.rollbackReport.verifiedFiles.length > 0 &&
            rr.rollbackReport.verifiedFiles.every((f) => f.restored)
          : undefined;
        recoverySummaryMap.set(rr.recoveryId, {
          recoveryId: rr.recoveryId,
          failureId: rr.failureId,
          strategyId: rr.strategyId,
          status: rr.status,
          stepId: rr.stepId,
          executed: rr.executed,
          rollbackVerified,
          timestamp: rr.timestamp,
        });
      }
    }

    const recoverySummaryList = [...recoverySummaryMap.values()];
    for (const rec of recoverySummaryList) {
      const st: DecisionFactStatus =
        rec.status === "SUCCESS" || rec.status === "VERIFIED_FIXED"
          ? "VERIFIED"
          : rec.status === "ROLLED_BACK"
            ? (rec.rollbackVerified ? "VERIFIED" : "UNVERIFIED")
            : rec.status === "UNVERIFIED"
              ? "UNVERIFIED"
              : rec.status === "BLOCKED"
                ? "BLOCKED"
                : "FAILED";
      decisions.push({
        id: `dec_rec_${rec.recoveryId}`,
        factType: "recovery_attempt",
        stepId: rec.stepId,
        status: st,
        isActualExecutionFact: true,
        isLlmAssisted: false,
        timestamp: new Date(rec.timestamp || Date.now()).toISOString(),
        sourceComponent: "SelfCorrectionCoordinator",
        summary: `Recovery '${rec.recoveryId}' strategy='${rec.strategyId}' outcome='${rec.status}' (executed=${Boolean(rec.executed)}, rollbackVerified=${Boolean(rec.rollbackVerified)}).`,
        evidenceRefs: [`recovery:${rec.recoveryId}`],
      });
    }

    // Policy, RBAC, Emergency Stop, Security Lockdown, Rate Limit & Budget audit events
    for (const ev of auditEvents) {
      const isPolicyOrBlock =
        ev.decision === "BLOCK" ||
        ev.decision === "REQUIRE_CONFIRMATION" ||
        ev.decision === "CONFIRMATION_REQUIRED" ||
        ev.eventType === "TOOL_BLOCKED" ||
        ev.eventType === "SECURITY_LOCKDOWN" ||
        ev.eventType === "EMERGENCY_STOP_TRIGGERED" ||
        ev.eventType === "RATE_LIMIT_EXCEEDED" ||
        ev.eventType === "SECURITY_POLICY_VIOLATION";
      if (!isPolicyOrBlock) continue;

      const metaStepId = typeof ev.metadata?.stepId === "string" ? ev.metadata.stepId : undefined;
      decisions.push({
        id: `dec_audit_${ev.id || ev.eventId || crypto.randomUUID()}`,
        factType: "policy_decision",
        stepId: metaStepId,
        status: ev.decision === "BLOCK" ? "BLOCKED" : "UNVERIFIED",
        isActualExecutionFact: true,
        isLlmAssisted: false,
        timestamp: ev.timestamp,
        sourceComponent: ev.eventType,
        toolName: ev.tool || ev.target?.toolName,
        summary: ev.reason || `${ev.eventType} (${ev.decision})`,
        evidenceRefs: [ev.id || ev.eventId || "audit_event"],
      });
    }

    // Budget telemetry & exhaustion checks
    const budget = plan.budget || plan.goal.budget;
    const usage = plan.budgetUsage || plan.goal.budgetUsage;
    let costTelemetryStatus = "UNVERIFIED (cost telemetry unavailable)";
    if (budget?.maxCostTokens !== undefined) {
      if (usage?.costTelemetryStatus === "VERIFIED" && typeof usage.costTokens === "number") {
        costTelemetryStatus = `VERIFIED (${usage.costTokens}/${budget.maxCostTokens} tokens)`;
      } else {
        unverifiedFlags.push("cost_telemetry_unavailable: maxCostTokens configured without reliable token usage telemetry.");
      }
    }
    if (usage) {
      const budgetExhausted =
        usage.exhausted ||
        (budget?.maxToolCalls !== undefined && usage.toolCalls >= budget.maxToolCalls) ||
        (budget?.maxRetriesPerPlan !== undefined && usage.retriesUsed >= budget.maxRetriesPerPlan);
      decisions.push({
        id: `dec_budget_${plan.id}`,
        factType: "budget_check",
        status: budgetExhausted ? "BLOCKED" : "VERIFIED",
        isActualExecutionFact: true,
        isLlmAssisted: false,
        timestamp: plan.updatedAt,
        sourceComponent: "ExecutionBudgetGuard",
        summary: `Execution usage: stepsStarted=${usage.stepsStarted}, stepsCompleted=${usage.stepsCompleted}, toolCalls=${usage.toolCalls}, retriesUsed=${usage.retriesUsed}, wallClockMs=${usage.elapsedWallClockMs}, costTelemetry=${costTelemetryStatus}.`,
        evidenceRefs: [`plan:${plan.id}`],
      });
    }

    // Paginate audit history cleanly within bounds
    const limit = Math.min(Math.max(1, Number(paginationInput.limit) || 20), MAX_EXPLANATIONS_RETURNED);
    const totalCount = allEvidence.length;
    const totalPages = Math.max(1, Math.ceil(totalCount / limit));
    const page = Math.min(Math.max(1, Number(paginationInput.page) || 1), totalPages);
    const offset = (page - 1) * limit;
    const auditHistory = allEvidence.slice(offset, offset + limit);

    const effectiveVerified =
      plan.status === "completed" &&
      liveVerification.verified === true &&
      liveConsistency.status === "CONSISTENT" &&
      conflictFlags.length === 0 &&
      unverifiedFlags.length === 0;

    const completenessStatus: CompletenessStatus =
      allEvidence.length === 0 && plan.executionLog.length === 0
        ? "unavailable"
        : staleFlags.length > 0 || conflictFlags.length > 0 || unverifiedFlags.length > 0 || !effectiveVerified
          ? "partial"
          : "complete";

    const unknowns: string[] = [];
    if (budget?.maxCostTokens !== undefined && usage?.costTelemetryStatus !== "VERIFIED") {
      unknowns.push("Exact LLM token consumption is unverified because provider telemetry was unavailable.");
    }
    if (unverifiedFlags.length > 0) {
      unknowns.push(...unverifiedFlags);
    }

    const limitations: string[] = [];
    if (staleFlags.length > 0) {
      limitations.push("Stored VerificationReport predates latest plan mutations; live read-only re-verification evaluated.");
    }
    if (isLlmAssisted) {
      limitations.push("Initial plan structure was LLM-assisted and distinguished from observed runtime execution facts.");
    }

    const safeNextSteps: string[] = [];
    if (plan.status === "waiting_for_approval") {
      safeNextSteps.push("Await explicit out-of-band human confirmation before resuming execution.");
    } else if (plan.status === "recovery_required" || plan.status === "outcome_unknown") {
      safeNextSteps.push("Review unverified steps and use POST /api/planner/plans/:id/recover with explicit approval if modifying recovery is required.");
    }

    const report: PlanExplanationReport = {
      explanationId: `exp_plan_${crypto.randomUUID()}`,
      planId: plan.id,
      ownerId: plan.ownerId,
      projectId: plan.projectId,
      generatedAt: new Date().toISOString(),
      planStatus: plan.status,
      consistencyStatus: liveConsistency.status,
      planningOrigin,
      goalDecomposition: {
        objective: plan.goal.objective,
        category: plan.goal.category,
        complexity: plan.goal.complexity,
        priority: plan.goal.priority,
        requiresModification: plan.goal.requiresModification,
        objectives: plan.goal.objectives || [plan.goal.objective],
        constraints: plan.goal.constraints || [],
        expectedOutputs: (plan.goal.expectedOutputs || []).map((o) =>
          typeof o === "string" ? o : (o as { description?: string }).description || "",
        ),
        successCriteria: plan.goal.successCriteria || [],
        isLlmAssistedProposal: isLlmAssisted,
        provenanceNote: isLlmAssisted
          ? `LLM-assisted decomposition (groundedInWorkspace=${Boolean(plan.planningMetadata?.groundedInWorkspace)}, criticApproved=${Boolean(plan.planningMetadata?.criticApproved)}). Execution outcomes remain strictly grounded in runtime evidence.`
          : `Deterministic rule-based decomposition (origin=${planningOrigin}).`,
      },
      dagRationale: plan.steps.map((s) => ({
        stepId: s.id,
        phase: s.phase,
        status: s.status,
        toolName: s.toolName,
        description: s.description,
        dependsOn: s.dependsOn,
        selectionReason:
          s.selectionReason || `Selected '${s.toolName}' for '${s.phase}' phase.`,
        schedulingMode: s.waveScheduledMode,
        isDestructive: s.isDestructive,
        checkpointRequired: s.checkpointRequired,
        checkpointId: s.checkpointId,
        assignedAgent: s.assignedAgent,
        executionAttemptId: s.executionAttemptId,
        retryCount: s.retryCount,
        maxRetries: s.maxRetries,
        verificationStatus: s.verificationStatus,
        observedState: s.observedState,
        startedAt: s.startedAt,
        completedAt: s.completedAt,
      })),
      priority: plan.goal?.priority || "normal",
      activeStepIds: plan.activeStepIds,
      pendingCheckpointId: plan.pendingCheckpointId,
      uncertainStepIds: plan.uncertainStepIds,
      cancelledAt: plan.cancelledAt,
      cancellationReason: plan.cancellationReason,
      version: plan.version,
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
      startedAt: plan.startedAt,
      completedAt: plan.completedAt,
      approvalCheckpoints: (plan.approvalCheckpoints || []).map((cp) => ({
        id: cp.id,
        stepId: cp.stepId,
        toolName: cp.toolName,
        proposedAction: cp.proposedAction,
        impactLevel: cp.impactLevel,
        status: cp.status,
        expiresAt: cp.expiresAt,
        approvedBy: cp.approvedBy,
        rejectedBy: cp.rejectedBy,
        argsHash: cp.argsHash,
      })),
      agentHandoffs: (plan.agentHandoffs || []).map((h) => ({
        id: h.id,
        stepId: h.stepId,
        fromAgent: h.fromAgent,
        toAgent: h.toAgent,
        action: h.action,
        status: h.status,
        timestamp: h.timestamp,
        notes: h.notes,
      })),
      recoveryAttempts: recoverySummaryList,
      verificationSummary: {
        verified: effectiveVerified,
        completenessStatus,
        consistencyStatus: liveConsistency.status,
        dependenciesVerified: liveVerification.checkResults?.dependencyIntegrityVerified ?? false,
        recoveryVerified: liveVerification.checkResults?.recoveryVerified,
        reportVerified: liveVerification.verified,
        staleFlags,
        conflictFlags,
        unverifiedFlags,
        reportSummary: liveVerification.summary,
      },
      budgetSummary:
        budget || usage
          ? {
              budget: budget as unknown as Record<string, unknown>,
              usage: usage as unknown as Record<string, unknown>,
              costTelemetryStatus,
            }
          : undefined,
      decisions,
      auditHistory,
      historyPagination: {
        page,
        limit,
        totalCount,
        totalPages,
        hasMore: offset + limit < totalCount,
      },
      limitations,
      unknowns,
      safeNextSteps,
    };

    return {
      report: this._formatter.sanitizeForExplanation(report).result,
      liveVerification,
      liveConsistency,
      allEvidence,
      recoverySummaryList,
    };
  }

  private _assertAuthenticated(context: SecurityContext): void {
    if (!context || !context.identityId || typeof context.identityId !== "string" || !context.identityId.trim()) {
      throw new Error("UNAUTHORIZED: Valid caller identity required to request explanations.");
    }
  }
}

export const explainabilityService = new ExplainabilityService();
