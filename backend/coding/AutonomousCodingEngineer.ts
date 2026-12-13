/**
 * MYRAA — Phase 23: Autonomous Coding Engineer
 * AutonomousCodingEngineer
 *
 * Master orchestrator for the safe autonomous software-engineering workflow:
 *   - Phase A: Understand (Project & Subsystem Discovery)
 *   - Phase B: Investigate (Evidence Collection from code, logs, errors)
 *   - Phase C: Research (Technical documentation via ResearcherAgent, untrusted fencing)
 *   - Phase D: Root Cause (Evidence-backed diagnosis & confidence scoring)
 *   - Phase E: Fix Preparation (Minimal scoped patch generation via CoderAgent)
 *   - Phase F: Critic Review (Bounded challenge loop via CriticAgent)
 *   - Phase G: User Approval (Plan presentation + "Ye changes apply kar doon?")
 *   - Phase H: Execution (ChangeSet scope enforcement + Security Gate + ExecutorAgent)
 *   - Phase I: Testing (Targeted & regression testing)
 *   - Phase J: Verification (Evidence-based verification via VerifierAgent)
 *   - Final Report: 10-section structured engineering report
 */

import { projectSubsystemDetector } from "./ProjectSubsystemDetector.ts";
import { evidenceCollector } from "./EvidenceCollector.ts";
import path from "path";
import { changeSetManager } from "./ChangeSetManager.ts";
import { unifiedDiffEngine } from "./UnifiedDiffEngine.ts";
import { engineeringRunner } from "./EngineeringRunner.ts";
import { failureClassifier } from "../recovery/FailureClassifier.ts";
import { selfCorrectionCoordinator } from "../recovery/SelfCorrectionCoordinator.ts";
import { knowledgeGraphCodingBridge } from "../knowledge/KnowledgeGraphCodingBridge.ts";
import { codingMemoryService } from "./CodingMemoryService.ts";
import { groundedDocsService, type GroundedDocsReport } from "./GroundedDocsService.ts";
import {
  coderAgent,
  criticAgent,
  executorAgent,
  verifierAgent,
  researcherAgent,
  multiAgentSecurityGate,
} from "../multiagent/index.ts";
import type {
  MultiAgentExecutionPlan,
  MultiAgentProposedAction,
} from "../multiagent/MultiAgentTypes.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { confirmationContextManager } from "../conversation/ConfirmationContextManager.ts";
import { conversationStateManager } from "../conversation/ConversationStateManager.ts";
import { goalParser } from "../planner/GoalParser.ts";
import { hashArgs } from "../planner/CheckpointManager.ts";
import { planStore } from "../planner/PlanStore.ts";
import { taskOrchestrator, type OrchestratedTaskPlan } from "../planner/TaskOrchestrator.ts";
import type { PlanStep } from "../planner/PlannerTypes.ts";
import type {
  BoundedRetryState,
  CodingEngineerRequest,
  CodingEngineerResult,
  CodingExecutionPlan,
  CodingKnowledgeContextSummary,
  CodingVerificationReport,
  EngineeringRunResult,
  EngineeringRunnerKind,
  FinalEngineeringReport,
  RootCauseAnalysis,
} from "./CodingEngineerTypes.ts";

export const MAX_CODING_DIAGNOSIS_RETRIES = 2;

export class AutonomousCodingEngineer {
  private _isCancelled = false;
  private _cancelledTasks = new Map<string, string>();
  private _cancellationReason?: string;
  private _pendingPlan?: CodingExecutionPlan;
  private _lastIssueNodeId?: string;
  private _lastScope?: { ownerId: string; projectId: string };
  private _activeCanonicalPlanIds = new Map<string, string>();

  private async _ensureCanonicalCodingPlan(
    request: CodingEngineerRequest,
    taskId: string,
  ): Promise<{ planId: string; diagStepId: string; applyStepId: string; verifyStepId: string }> {
    const planId = request.planId || this._activeCanonicalPlanIds.get(taskId) || `coding_plan_${taskId}`;
    this._activeCanonicalPlanIds.set(taskId, planId);
    const existing = await planStore.getPlan(planId);
    if (existing) {
      if (existing.status === "created" || existing.status === "paused" || existing.status === "waiting_for_approval") {
        taskOrchestrator.transitionPlan(existing as OrchestratedTaskPlan, "running", {
          actor: "coordinator",
          reason: `Coding engineer workflow '${taskId}' active.`,
        });
        await planStore.savePlanAtomic(existing, existing.version);
      }
      const firstId = existing.steps[0]?.id || "coding_step_diagnose";
      const midId = existing.steps[1]?.id || firstId;
      const lastId = existing.steps[existing.steps.length - 1]?.id || midId;
      return { planId, diagStepId: firstId, applyStepId: midId, verifyStepId: lastId };
    }

    const parsedGoal = goalParser.parse(request.goal || "Autonomous coding task");
    const steps: PlanStep[] = [
      {
        id: "coding_step_diagnose",
        phase: "inspect",
        description: `Diagnose and prepare scoped patch: ${parsedGoal.objective}`,
        toolName: "analyzeProject",
        toolArgs: {},
        argsHash: hashArgs({}),
        requiredCapabilities: [],
        dependsOn: [],
        status: "pending",
        isDestructive: false,
        checkpointRequired: false,
        maxRetries: 0,
        retryCount: 0,
        assignedAgent: "coder",
      },
      {
        id: "coding_step_apply",
        phase: "verify",
        description: "Apply approved ChangeSet atomically",
        toolName: "verifyWorkflow",
        toolArgs: {},
        argsHash: hashArgs({}),
        requiredCapabilities: [],
        dependsOn: ["coding_step_diagnose"],
        status: "pending",
        isDestructive: false,
        checkpointRequired: false,
        maxRetries: 0,
        retryCount: 0,
        assignedAgent: "executor",
      },
      {
        id: "coding_step_verify",
        phase: "verify",
        description: "Run engineering verification checks",
        toolName: "verifyWorkflow",
        toolArgs: {},
        argsHash: hashArgs({}),
        requiredCapabilities: [],
        dependsOn: ["coding_step_apply"],
        status: "pending",
        isDestructive: false,
        checkpointRequired: false,
        maxRetries: 0,
        retryCount: 0,
        assignedAgent: "verifier",
      },
    ];

    const created = await taskOrchestrator.createCanonicalTrackedPlan({
      planId,
      goal: parsedGoal,
      steps,
      sourceCoordinator: "coding",
      externalCorrelationId: taskId,
      ownerId: request.ownerId,
      projectId: request.projectId || request.project,
    });
    taskOrchestrator.transitionPlan(created, "running", {
      actor: "coordinator",
      reason: `Coding workflow '${taskId}' started.`,
    });
    await planStore.savePlanAtomic(created, created.version);
    return {
      planId,
      diagStepId: "coding_step_diagnose",
      applyStepId: "coding_step_apply",
      verifyStepId: "coding_step_verify",
    };
  }

  /**
   * Main entrypoint for autonomous coding workflows.
   */
  public async processRequest(request: CodingEngineerRequest): Promise<CodingEngineerResult> {
    const taskId = `code_task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const rawGoal = (request.goal || "").trim();
    const lower = rawGoal.toLowerCase();

    // ── 0. Cancellation Check (consume pending cancel without trapping words like "stop" in technical goals)
    if (this._isCancelled || this._cancelledTasks.has(taskId) || /\b(ruko|ruk jao)\b/i.test(lower)) {
      this._isCancelled = false;
      this._cancelledTasks.delete(taskId);
      return {
        taskId,
        status: "CANCELLED",
        requiresUserApproval: false,
        finalAnswer: `Autonomous coding workflow cancelled: ${this._cancellationReason || "User requested cancellation."}`,
      };
    }

    // ── 0. Emergency Stop & Security Gate ────────────────────────────────────
    if (emergencyStopCoordinator.isActive()) {
      return {
        taskId,
        status: "BLOCKED",
        blockReason: "EMERGENCY_STOP_ACTIVE",
        requiresUserApproval: false,
        finalAnswer: "Emergency Stop is active. All autonomous coding operations are halted.",
      };
    }

    // ── Canonical TaskPlan Helper Binding (Phase 17.7) ──────────────────────
    const canonicalPlanId = request.planId || `coding_plan_${taskId}`;
    this._activeCanonicalPlanIds.set(taskId, canonicalPlanId);
    if (request.planId) {
      const existing = await planStore.getPlan(request.planId);
      if (existing) {
        if (existing.ownerId && request.ownerId && existing.ownerId !== request.ownerId) {
          throw new Error(`PLAN_OWNERSHIP_DENIED: Plan '${request.planId}' belongs to another operator.`);
        }
        if (existing.projectId && request.projectId && existing.projectId !== request.projectId) {
          throw new Error(`CROSS_PROJECT_ACCESS_DENIED: Plan belongs to '${existing.projectId}'.`);
        }
      }
    }
    const isAffirmative =
      /\b(haan|ha|yes|kar do|chalo kar do|theek hai|proceed|confirm|go ahead|ok)\b/i.test(lower) &&
      !/\b(nahi|not|cancel|mat|dont|no)\b/i.test(lower);

    if (isAffirmative && !request.approvalToken) {
      const latestChangeSet = changeSetManager.getLatestChangeSet();
      if (!this._pendingPlan || !latestChangeSet || latestChangeSet.executionStatus !== "PENDING" || this._pendingPlan.changeSetId !== latestChangeSet.changeSetId) {
        // INVARIANT ENFORCEMENT: "haan" with no pending modification plan -> NOOP
        return {
          taskId,
          status: "COMPLETED",
          requiresUserApproval: false,
          finalAnswer: "Koi pending modification plan nahi hai jise approve kiya ja sake. Kripya pehle issue batayein.",
        };
      }
      // SEC-09 / Phase 16.2: Never pull approvalToken from in-memory _pendingPlan on plain-text "haan"/"yes"/"ok".
      // Fail closed until an explicit cryptographic single-use approvalToken is presented.
      return {
        taskId,
        canonicalPlanId,
        status: "BLOCKED",
        blockReason: "APPROVAL_TOKEN_REQUIRED: Plain-text confirmations cannot authorize code modifications; present a valid cryptographic approval token.",
        requiresUserApproval: true,
        finalAnswer: "Execution blocked: Plain-text confirmations ('haan'/'yes'/'ok') cannot authorize code modifications. Please provide the cryptographic approval token.",
      };
    }

    // ── SEC-09: Execution Authorization Check ─────────────────────────────────
    // Determine if execution of a changeset is being requested:
    const isExecutionIntent = Boolean(
      request.approvalToken ||
      request.changeSetId ||
      request.userApprovalGranted
    );

    if (isExecutionIntent && (request.changeSetId || this._pendingPlan?.changeSetId)) {
      if (!request.approvalToken) {
        // Phase 16.2: Fail closed unconditionally when approvalToken is absent;
        // never retrieve approvalToken from in-memory _pendingPlan.
        return {
          taskId,
          canonicalPlanId,
          status: "BLOCKED",
          blockReason: "APPROVAL_TOKEN_REQUIRED: State-changing code modifications require a valid cryptographic approval token.",
          requiresUserApproval: true,
          finalAnswer: "Execution blocked: State-changing code modifications require a valid cryptographic approval token. Unverified boolean flags or in-memory plan references cannot authorize execution.",
        };
      }

      return this._executeApprovedModification(request, taskId);
    }

    // ── Bounded Self-Correction Retry Guard (Phase 16.5: Max 2 retries) ─────
    const maxRetries = Math.min(
      MAX_CODING_DIAGNOSIS_RETRIES,
      Math.max(0, request.maxRetries ?? MAX_CODING_DIAGNOSIS_RETRIES),
    );
    const retryAttempt = Math.max(0, request.retryAttempt ?? 0);
    if (retryAttempt > maxRetries) {
      return {
        taskId,
        status: "FAILED",
        blockReason: `RETRY_LIMIT_EXCEEDED: Reached maximum allowed diagnosis/replanning retries (${maxRetries}).`,
        retryState: {
          attempt: retryAttempt,
          maxRetries,
          exhausted: true,
          repeatedFailureHalted: false,
          failureSignature: request.previousFailureSignature,
        },
        requiresUserApproval: false,
        finalAnswer: `Stopped bounded self-correction: retry limit (${maxRetries}) exceeded.`,
      };
    }

    // ── Phase A: Understand ─────────────────────────────────────────────────
    const effectiveRoot = request.workspaceRoot ? path.resolve(request.workspaceRoot) : process.cwd();
    const projectInfo = projectSubsystemDetector.discoverProject(
      request.goal,
      request.project,
      request.file,
      effectiveRoot,
    );

    // ── Phase B0: Optional Real Runner Checks Before Diagnosis ──────────────
    let preRunnerResults: EngineeringRunResult[] | undefined;
    let currentFailureSignature: string | undefined;
    if (
      request.verificationChecks &&
      request.verificationChecks.length > 0 &&
      request.workspaceRoot
    ) {
      preRunnerResults = await engineeringRunner.runSuite(
        effectiveRoot,
        request.verificationChecks,
        {
          targetFiles: request.testFiles,
          timeoutMs: request.runnerTimeoutMs,
        },
      );

      const firstFailed = preRunnerResults.find((r) => !r.verified && r.executed);
      if (firstFailed) {
        const classified = failureClassifier.classify({
          errorMessage: firstFailed.stderr,
          stdout: firstFailed.stdout,
          exitCode: firstFailed.exitCode ?? 1,
          operation: firstFailed.runner,
        });
        const corrResp = selfCorrectionCoordinator.handleFailure({
          taskId,
          toolName: firstFailed.runner,
          operation: firstFailed.runner,
          exitCode: firstFailed.exitCode ?? 1,
          stdout: firstFailed.stdout,
          stderr: firstFailed.stderr,
          errorMessage: firstFailed.summary,
          targetResource: firstFailed.diagnostics[0]?.filePath || request.file,
        });
        if (corrResp.status === "SECURITY_BOUNDARY_PROTECTED") {
          return {
            taskId,
            status: "BLOCKED",
            blockReason: "SECURITY_BOUNDARY_PROTECTED",
            runnerResults: preRunnerResults,
            requiresUserApproval: false,
            finalAnswer: "Blocked: Failure telemetry indicates an attempt to alter immutable security boundaries.",
          };
        }
        if (corrResp.isBlockedBySecurity) {
          return {
            taskId,
            status: "BLOCKED",
            blockReason: corrResp.reason || "SECURITY_GATE_BLOCKED",
            runnerResults: preRunnerResults,
            requiresUserApproval: false,
            finalAnswer: `Recovery halted by security gate: ${corrResp.reason}`,
          };
        }

        const diagKey = firstFailed.diagnostics[0]
          ? `${firstFailed.diagnostics[0].filePath || ""}:${firstFailed.diagnostics[0].line || ""}:${firstFailed.diagnostics[0].code || firstFailed.diagnostics[0].message.slice(0, 60)}`
          : firstFailed.summary.slice(0, 80);
        currentFailureSignature = `${classified.errorType}::${firstFailed.runner}::${diagKey}`;

        if (
          retryAttempt >= 1 &&
          request.previousFailureSignature &&
          request.previousFailureSignature === currentFailureSignature
        ) {
          return {
            taskId,
            status: "FAILED",
            blockReason: "REPEATED_FAILURE_HALTED: Identical failure repeated after prior correction attempt.",
            runnerResults: preRunnerResults,
            retryState: {
              attempt: retryAttempt,
              maxRetries,
              exhausted: false,
              repeatedFailureHalted: true,
              failureSignature: currentFailureSignature,
            },
            requiresUserApproval: false,
            finalAnswer: `Stopped bounded self-correction: identical failure '${currentFailureSignature}' repeated.`,
          };
        }
      }
    }

    // ── Phase C: Research (if required / permitted) ─────────────────────────
    const researchFindings: string[] = [];
    if (request.allowResearch || /\b(research|docs|documentation|standard|best practice)\b/i.test(lower)) {
      const researchRes = await researcherAgent.research(request.goal, {
        project: projectInfo.projectName,
      });
      researchFindings.push(researchRes.result.summary);
    }

    // ── Phase B / C2: Scoped Coding Memory, Knowledge Graph & Grounded Docs ─
    let codingContext: CodingKnowledgeContextSummary | undefined;
    const effectiveOwner = request.ownerId?.trim();
    const effectiveProject = request.projectId?.trim();

    let groundedReport: GroundedDocsReport | undefined;
    if (
      (request.externalDocs && request.externalDocs.length > 0) ||
      (request.groundedDocLibraries && request.groundedDocLibraries.length > 0) ||
      (effectiveOwner && effectiveProject && request.workspaceRoot)
    ) {
      groundedReport = await groundedDocsService.groundDocumentation({
        workspaceRoot: request.workspaceRoot,
        query: request.goal,
        libraries: request.groundedDocLibraries,
        externalDocs: request.externalDocs,
        codeToInspect: request.proposedContent || request.patch,
        fetchLive: Boolean(request.allowResearch && request.groundedDocLibraries?.length),
      });
    }

    if (effectiveOwner && effectiveProject) {
      const scopedMem = await codingMemoryService.retrieveScopedCodingMemory({
        query: request.goal,
        projectId: effectiveProject,
        ownerId: effectiveOwner,
        limit: 15,
      });
      const scopedKg = knowledgeGraphCodingBridge.queryScopedCodingContext({
        queryText: request.goal,
        projectId: effectiveProject,
        ownerId: effectiveOwner,
        activeFile: request.file,
      });

      const observedFacts = [
        ...(groundedReport?.observedFacts || []),
        ...scopedMem.memories.slice(0, 5).map((m) => `Approved project memory (${m.key || m.category}): ${m.text}`),
        ...scopedMem.decisions.filter((d) => d.confirmed).slice(0, 3).map((d) => `Confirmed decision (${d.id}): ${d.description}`),
      ];
      const inferredConclusions = [...(groundedReport?.inferredConclusions || [])];
      if (scopedKg.summary) {
        inferredConclusions.push(`Scoped KG context (${scopedKg.nodes.length} nodes): ${scopedKg.summary}`);
      }

      codingContext = {
        projectId: effectiveProject,
        ownerId: effectiveOwner,
        kgNodeCount: scopedKg.nodes.length,
        kgEdgeCount: scopedKg.edges.length,
        kgSummary: scopedKg.summary,
        memoryCount: scopedMem.memories.length,
        decisionCount: scopedMem.decisions.length,
        observedFacts,
        inferredConclusions,
        externalResearch: (groundedReport?.externalResearch || []).map((entry) => ({
          url: entry.url,
          title: entry.title,
          domain: entry.domain,
          sourceTrust: entry.sourceTrust,
          versionMatch: entry.versionMatch,
          fencedContent: entry.fencedContent,
          rejected: entry.rejected,
          rejectionReason: entry.rejectionReason,
        })),
        citations: (groundedReport?.citations || []).map((c) => ({
          citationId: c.citationId,
          title: c.title,
          url: c.url,
          versionMatch: c.versionMatch,
        })),
        warnings: groundedReport?.warnings || [],
      };
    } else if (groundedReport) {
      codingContext = {
        projectId: projectInfo.projectName,
        ownerId: "unscoped",
        kgNodeCount: 0,
        kgEdgeCount: 0,
        kgSummary: "",
        memoryCount: 0,
        decisionCount: 0,
        observedFacts: groundedReport.observedFacts,
        inferredConclusions: groundedReport.inferredConclusions,
        externalResearch: groundedReport.externalResearch.map((entry) => ({
          url: entry.url,
          title: entry.title,
          domain: entry.domain,
          sourceTrust: entry.sourceTrust,
          versionMatch: entry.versionMatch,
          fencedContent: entry.fencedContent,
          rejected: entry.rejected,
          rejectionReason: entry.rejectionReason,
        })),
        citations: groundedReport.citations.map((c) => ({
          citationId: c.citationId,
          title: c.title,
          url: c.url,
          versionMatch: c.versionMatch,
        })),
        warnings: groundedReport.warnings,
      };
    }

    // ── Phase B: Investigate & Phase D: Root Cause Analysis ─────────────────
    const rootCause = evidenceCollector.analyzeEvidence({
      goal: request.goal,
      targetFiles: projectInfo.relevantFiles,
      workspaceRoot: effectiveRoot,
      runnerResults: preRunnerResults,
      mockCompilerError: request.mockCompilerError,
      mockLogOutput: request.mockLogOutput,
      mockTestFailure: request.mockTestFailure,
      researchFindings,
    });

    if (effectiveOwner && effectiveProject) {
      const kgInv = await knowledgeGraphCodingBridge.ingestInvestigation(
        request.project || effectiveProject,
        rootCause,
        request.goal,
        { ownerId: effectiveOwner, projectId: effectiveProject },
        { workspaceRoot: request.workspaceRoot ? effectiveRoot : undefined },
      );
      this._lastIssueNodeId = kgInv.issueNode.id;
      this._lastScope = { ownerId: effectiveOwner, projectId: effectiveProject };
    }

    // ── Phase E: Fix Preparation (CoderAgent) ───────────────────────────────
    const primaryTargetFile = request.file || projectInfo.relevantFiles[0] || "src/auth.ts";
    const coderRes = await coderAgent.analyzeAndProposeFix(request.goal, {
      project: projectInfo.projectName,
      file: primaryTargetFile,
      workspaceRoot: effectiveRoot,
      proposedPatch: request.patch,
      proposedContent: request.proposedContent,
      rootCause: rootCause.likelyRootCause,
    });

    const proposedPatch = coderRes.result.proposedPatch;
    const targetFile = coderRes.result.targetFile;

    // Validate explicit unified-diff patches upfront via dry-run preview
    let targetFilesList = [targetFile];
    if (request.patch || request.proposedContent !== undefined) {
      const dryRun = unifiedDiffEngine.previewPatch(effectiveRoot, proposedPatch, {
        isProtectedPathFn: (p) => changeSetManager.isProtectedPath(p),
      });
      if (!dryRun.valid) {
        return {
          taskId,
          status: "BLOCKED",
          blockReason: `PATCH_VALIDATION_FAILED: ${dryRun.errors.join("; ")}`,
          rootCauseAnalysis: rootCause,
          requiresUserApproval: false,
          finalAnswer: `Patch validation blocked execution: ${dryRun.errors.join("; ")}`,
        };
      }
      targetFilesList = dryRun.targetFiles;
    }

    // ── Phase F: Critic Review (CriticAgent) ────────────────────────────────
    const mockExecutionPlan: MultiAgentExecutionPlan = {
      planId: `crit_plan_${taskId}`,
      goal: request.goal,
      revisionCount: 0,
      subtasks: [
        {
          id: "sub_patch",
          description: `Apply patch to ${targetFile}`,
          assignedAgent: "executor" as const,
          dependencies: [],
          status: "PENDING" as const,
          expectedOutcome: "Patch applied",
          isStateChanging: true,
        },
        {
          id: "sub_verify",
          description: `Run tests and verify exit code`,
          assignedAgent: "verifier" as const,
          dependencies: ["sub_patch"],
          status: "PENDING" as const,
          expectedOutcome: "Tests pass with exit code 0",
          isStateChanging: false,
        },
      ],
      requiredAgents: ["coder" as const, "critic" as const, "executor" as const, "verifier" as const],
      isCriticApproved: false,
      riskLevel: rootCause.potentialRisk,
      requiresUserApproval: true,
      explanation: coderRes.result.technicalReasoning,
    };

    const criticRes = await criticAgent.evaluate(
      mockExecutionPlan,
      { coder: coderRes },
      { project: projectInfo.projectName }
    );

    if (criticRes.result.verdict === "REJECTED") {
      return {
        taskId,
        status: "BLOCKED",
        blockReason: criticRes.result.reasons.join("; "),
        rootCauseAnalysis: rootCause,
        requiresUserApproval: false,
        finalAnswer: `Critic rejected plan: ${criticRes.result.reasons.join("; ")}`,
      };
    }

    // ── Create ChangeSet with Real Pre-Edit Disk Snapshots (Pending Approval) ─
    const explicitWorkspaceOrPatch = Boolean(
      request.workspaceRoot ||
      request.patch ||
      request.proposedContent !== undefined ||
      request.applyToDisk,
    );
    const changeSet = changeSetManager.createChangeSet({
      taskId,
      patch: proposedPatch,
      files: targetFilesList,
      risk: rootCause.potentialRisk,
      operations: ["file.replaceContent"],
      ...(explicitWorkspaceOrPatch ? { workspaceRoot: effectiveRoot } : {}),
      captureSnapshots: true,
    });

    // ── Phase G: User Approval (Plan Presentation) ──────────────────────────
    const executionPlan: CodingExecutionPlan = {
      planId: `plan_${taskId}`,
      problem: rootCause.problem,
      rootCause: rootCause.likelyRootCause,
      files: [...targetFilesList],
      changesSummary: coderRes.result.identifiedIssue,
      risk: rootCause.potentialRisk,
      tests: [`npm test -- ${targetFile.replace('src/', '')}`],
      approvalPrompt: "Ye changes apply kar doon?",
      isApproved: false,
      changeSetId: changeSet.changeSetId,
      approvalToken: changeSet.approvalToken,
      tokenExpiresAt: changeSet.tokenExpiresAt,
    };

    this._pendingPlan = executionPlan;

    // INVARIANT ENFORCEMENT: "Investigate" does NOT mean "modify".
    // Even if a likely fix was found, return plan and ask user confirmation!
    const formattedPlan =
      `Problem: ${executionPlan.problem}\n` +
      `Root cause: ${executionPlan.rootCause}\n` +
      `Files: ${executionPlan.files.join(", ")}\n` +
      `Changes: ${executionPlan.changesSummary}\n` +
      `Risk: ${executionPlan.risk}\n` +
      `Tests: ${executionPlan.tests.join(", ")}\n\n` +
      `${executionPlan.approvalPrompt}`;

    const canonicalMeta = await this._ensureCanonicalCodingPlan(request, taskId).catch(() => ({
      planId: canonicalPlanId,
      diagStepId: "coding_step_diagnose",
      applyStepId: "coding_step_apply",
      verifyStepId: "coding_step_verify",
    }));
    const trackedPlanId = canonicalMeta.planId;
    await taskOrchestrator.recordAgentHandoff(trackedPlanId, {
      stepId: canonicalMeta.diagStepId,
      fromAgent: "coder",
      toAgent: "security_gate",
      action: "await_human_approval",
      status: "recorded",
      notes: `changeSetId=${changeSet.changeSetId}`,
    }, { ownerId: request.ownerId, projectId: request.projectId || request.project }).catch(() => {});
    await taskOrchestrator.syncExternalExecutionOutcome(trackedPlanId, {
      stepId: canonicalMeta.diagStepId,
      actor: "coordinator",
      targetStepStatus: "completed",
      targetPlanStatus: "waiting_for_approval",
      verificationStatus: "verified_success",
      output: executionPlan,
      ownerId: request.ownerId,
      projectId: request.projectId || request.project,
      reason: "Diagnosis & ChangeSet prepared; awaiting human approval.",
    }).catch(() => {});

    return {
      taskId,
      canonicalPlanId: trackedPlanId,
      status: "AWAITING_USER_APPROVAL",
      rootCauseAnalysis: rootCause,
      executionPlan,
      changeSet,
      ...(codingContext ? { codingContext } : {}),
      ...(this._lastIssueNodeId
        ? {
            kgSyncResult: {
              issueNodeId: this._lastIssueNodeId,
              synced: true,
              relationTypes: ["HAS_ISSUE", "AFFECTS"],
            },
          }
        : {}),
      ...(preRunnerResults ? { runnerResults: preRunnerResults } : {}),
      ...(currentFailureSignature
        ? {
            retryState: {
              attempt: retryAttempt,
              maxRetries,
              exhausted: false,
              repeatedFailureHalted: false,
              failureSignature: currentFailureSignature,
            },
          }
        : {}),
      approvalPrompt: executionPlan.approvalPrompt,
      requiresUserApproval: true,
      finalAnswer: formattedPlan,
    };
  }

  /**
   * Executes approved code modifications through Security Gate, ChangeSet scope validation,
   * testing, and evidence-based verification (Phases H through J).
   */
  private async _executeApprovedModification(
    request: CodingEngineerRequest,
    taskId: string
  ): Promise<CodingEngineerResult> {
    const canonicalMeta = await this._ensureCanonicalCodingPlan(request, taskId).catch(() => ({
      planId: request.planId || `coding_plan_${taskId}`,
      diagStepId: "coding_step_diagnose",
      applyStepId: "coding_step_apply",
      verifyStepId: "coding_step_verify",
    }));
    const canonicalPlanId = canonicalMeta.planId;
    const ownershipOpts = {
      ownerId: request.ownerId,
      projectId: request.projectId || request.project,
    };
    const latestChangeSet = changeSetManager.getLatestChangeSet();
    const changeSetId = request.changeSetId || latestChangeSet?.changeSetId;

    if (!changeSetId) {
      await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
        stepId: canonicalMeta.applyStepId,
        actor: "coordinator",
        targetStepStatus: "failed",
        targetPlanStatus: "failed",
        verificationStatus: "verified_failure",
        error: "No active change set found to execute.",
        ...ownershipOpts,
      }).catch(() => {});
      return {
        taskId,
        canonicalPlanId,
        status: "FAILED",
        requiresUserApproval: false,
        finalAnswer: "No active change set found to execute.",
      };
    }

    const changeSet = changeSetManager.getChangeSet(changeSetId);
    if (!changeSet) {
      return {
        taskId,
        status: "FAILED",
        requiresUserApproval: false,
        finalAnswer: `ChangeSet '${changeSetId}' not found.`,
      };
    }

    // ── 1. Security Gate: Security Lockdown Check ───────────────────────────
    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      return {
        taskId,
        status: "BLOCKED",
        blockReason: "SECURITY_LOCKDOWN_ACTIVE",
        requiresUserApproval: false,
        finalAnswer: "Security Lockdown mode is active. State-changing operations are strictly blocked.",
      };
    }

    // ── 2. Cryptographic Approval Token Verification & Single-Use Consumption (SEC-09) ──
    if (!request.approvalToken) {
      return {
        taskId,
        status: "BLOCKED",
        blockReason: "APPROVAL_TOKEN_REQUIRED: State-changing code modifications require a valid cryptographic approval token.",
        requiresUserApproval: true,
        finalAnswer: "Execution blocked: State-changing code modifications require a valid cryptographic approval token.",
      };
    }

    const tokenVerification = changeSetManager.verifyAndConsumeApprovalToken(
      changeSetId,
      request.approvalToken,
      changeSet.patch,
      request.ownerId,
    );

    if (!tokenVerification.valid) {
      return {
        taskId,
        status: "BLOCKED",
        blockReason: tokenVerification.reason || "INVALID_APPROVAL_TOKEN",
        requiresUserApproval: false,
        finalAnswer: `Execution blocked: ${tokenVerification.reason}`,
      };
    }

    // ── 3. Scope & Protected Path Validation ────────────────────────────────
    const targetFiles = request.file ? [request.file] : changeSet.approvedFiles;
    const scopeCheck = changeSetManager.validateScope(changeSetId, targetFiles);

    if (!scopeCheck.allowed) {
      return {
        taskId,
        status: "BLOCKED",
        blockReason: scopeCheck.reason,
        requiresUserApproval: false,
        finalAnswer: `Execution blocked by Scope Policy: ${scopeCheck.reason}`,
      };
    }

    // ── 4. Phase H: Execution (ExecutorAgent -> ChangeSet Transaction) ───────
    const effectiveWorkspace = request.workspaceRoot || changeSet.workspaceRoot;
    const hasRealDiskPatch = Boolean(
      request.applyToDisk ||
      request.patch ||
      request.proposedContent !== undefined ||
      request.workspaceRoot ||
      changeSet.workspaceRoot,
    );
    const hasMockExecutor = Boolean((executorAgent as any)._mockExecutor);

    let appliedTransaction: CodingEngineerResult["appliedTransaction"];
    let execOutcomeForVerifier: {
      ok: boolean;
      executed?: boolean;
      stdout?: string;
      stderr?: string;
      exitCode?: number;
      error?: string;
      runnerResults?: EngineeringRunResult[];
    };

    if (hasMockExecutor) {
      const execAction: MultiAgentProposedAction = {
        id: `act_${taskId}`,
        capability: "code.applyFix",
        toolName: "replaceFileContent",
        args: {
          filePath: targetFiles[0],
          patch: changeSet.patch,
        },
        summary: `Apply approved patch to ${targetFiles.join(", ")}`,
        isStateChanging: true,
        riskLevel: changeSet.approvedRisk,
        targetDevice: "DESKTOP",
        proposedPatch: changeSet.patch,
      };
      const execRes = await executorAgent.execute(execAction, { project: request.project });
      if (!execRes.result.ok) {
        const rollback = changeSetManager.prepareRollbackProposal(
          changeSetId,
          execRes.result.error || "Execution failed with non-zero exit code",
        );
        await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
          stepId: canonicalMeta.applyStepId,
          actor: "executor",
          targetStepStatus: "failed",
          targetPlanStatus: "failed",
          verificationStatus: "verified_failure",
          error: execRes.result.error || "Execution failed with non-zero exit code",
          ...ownershipOpts,
        }).catch(() => {});
        return {
          taskId,
          canonicalPlanId,
          status: "FAILED",
          changeSet,
          requiresUserApproval: false,
          finalAnswer: `Execution failed: ${execRes.result.error}. Rollback proposal prepared for [${rollback.targetFiles.join(", ")}].`,
        };
      }
      changeSetManager.markExecuted(changeSetId);
      execOutcomeForVerifier = execRes.result;
    } else if (hasRealDiskPatch) {
      const execAction: MultiAgentProposedAction = {
        id: `act_${taskId}`,
        capability: "code.applyFix",
        toolName: "replaceFileContent",
        args: {
          filePath: targetFiles[0],
          patch: changeSet.patch,
          changeSetId,
          workspaceRoot: effectiveWorkspace,
          applyToDisk: true,
        },
        summary: `Apply approved atomic patch to ${targetFiles.join(", ")}`,
        isStateChanging: true,
        riskLevel: changeSet.approvedRisk,
        targetDevice: "DESKTOP",
        proposedPatch: changeSet.patch,
      };
      const execRes = await executorAgent.execute(execAction, {
        project: request.project,
        workspaceRoot: effectiveWorkspace,
      });
      if (!execRes.result.ok) {
        const rollback = changeSetManager.prepareRollbackProposal(
          changeSetId,
          execRes.result.error || "Atomic patch transaction failed",
        );
        await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
          stepId: canonicalMeta.applyStepId,
          actor: "executor",
          targetStepStatus: "failed",
          targetPlanStatus: "failed",
          verificationStatus: "verified_failure",
          error: execRes.result.error || "Atomic patch transaction failed",
          ...ownershipOpts,
        }).catch(() => {});
        return {
          taskId,
          canonicalPlanId,
          status: "FAILED",
          changeSet,
          requiresUserApproval: false,
          finalAnswer: `Execution failed: ${execRes.result.error}. Rollback proposal prepared for [${rollback.targetFiles.join(", ")}].`,
        };
      }
      const latestAfterTx = changeSetManager.getChangeSet(changeSetId);
      appliedTransaction = {
        modifiedFiles: latestAfterTx?.modifiedFiles || [],
        createdFiles: latestAfterTx?.createdFiles || [],
        deletedFiles: latestAfterTx?.deletedFiles || [],
      };
      execOutcomeForVerifier = execRes.result;
    } else {
      // No disk target & no mock executor: mark ChangeSet executed without fake verification claims
      changeSetManager.markExecuted(changeSetId);
      execOutcomeForVerifier = {
        ok: true,
        executed: false,
        exitCode: 0,
        stdout: "Patch state transitioned without disk target; no verification runners executed.",
      };
    }

    // ── 5. Phase I: Real Testing/Build/Lint & Phase J: Evidence Verification ─
    let runnerResults: EngineeringRunResult[] = [];
    const requestedChecks = request.verificationChecks;

    if (requestedChecks && requestedChecks.length > 0 && (effectiveWorkspace || request.workspaceRoot)) {
      const runnerRoot = path.resolve(effectiveWorkspace || process.cwd());
      runnerResults = await engineeringRunner.runSuite(runnerRoot, requestedChecks, {
        targetFiles: request.testFiles,
        timeoutMs: request.runnerTimeoutMs,
      });
    }

    const verifInput =
      runnerResults.length > 0
        ? {
            ok: runnerResults.every((r) => r.verified) && runnerResults.some((r) => r.executed),
            executed: runnerResults.some((r) => r.executed),
            exitCode: runnerResults.find((r) => !r.verified && typeof r.exitCode === "number")?.exitCode ?? 0,
            stdout: runnerResults.map((r) => `[${r.runner}:${r.status}] ${r.summary}`).join("\n"),
            stderr: runnerResults.map((r) => r.stderr).filter(Boolean).join("\n"),
            error: runnerResults.find((r) => !r.verified)?.summary,
            runnerResults,
          }
        : execOutcomeForVerifier;

    const verifRes = await verifierAgent.verify(
      "Applied patch passes executed verification checks",
      verifInput,
      runnerResults.length > 0 ? { runnerResults } : {},
    );

    const isVerified = verifRes.result.verified;
    const isExecutedTests = runnerResults.some((r) => ["vitest", "jest", "pytest"].includes(r.runner) && r.executed);
    const isExecutedBuild = runnerResults.some((r) => ["tsc", "build"].includes(r.runner) && r.executed);
    const testsPassed = isExecutedTests
      ? runnerResults.filter((r) => ["vitest", "jest", "pytest"].includes(r.runner)).every((r) => r.verified)
      : false;
    const buildCheckPassed = isExecutedBuild
      ? runnerResults.filter((r) => ["tsc", "build"].includes(r.runner)).every((r) => r.verified)
      : false;

    const realTestResults =
      runnerResults.length > 0
        ? runnerResults.map((r) => `[${r.runner}:${r.status}] ${r.summary}`)
        : ["UNVERIFIED: No real test, build, or lint runner was executed."];

    const realTestsRun =
      runnerResults.length > 0
        ? runnerResults.filter((r) => r.executed).map((r) => `${r.runner} (${r.status})`)
        : [];

    const buildRun = runnerResults.find((r) => r.runner === "build" || r.runner === "tsc");
    const buildStatus = buildRun
      ? `${buildRun.runner}: ${buildRun.status} (exitCode=${buildRun.exitCode ?? "null"}, ${buildRun.durationMs}ms)`
      : "UNVERIFIED: Build/compiler check was not executed.";

    const verificationReport: CodingVerificationReport = {
      verified: isVerified,
      status: verifRes.result.status,
      changeActuallyApplied: hasRealDiskPatch,
      testsPassed,
      buildCheckPassed,
      evidence: verifRes.evidence,
      exitCode: verifRes.result.exitCode,
      testResults: realTestResults,
      regressionPassed: isExecutedTests ? testsPassed : false,
      ...(runnerResults.length > 0 ? { checkResults: runnerResults } : {}),
    };

    // If real runner verification failed (FAILED / TIMEOUT / CANCELLED / BLOCKED): do NOT claim success
    if (runnerResults.length > 0 && !isVerified) {
      const rollback = changeSetManager.prepareRollbackProposal(
        changeSetId,
        verifRes.result.actualOutcome || "Real verification checks failed.",
      );

      const firstFailed = runnerResults.find((r) => !r.verified);
      let retryState: BoundedRetryState | undefined;
      if (firstFailed) {
        const cls = failureClassifier.classify({
          errorMessage: firstFailed.stderr,
          stdout: firstFailed.stdout,
          exitCode: firstFailed.exitCode ?? 1,
          operation: firstFailed.runner,
        });
        const maxRetries = Math.min(
          MAX_CODING_DIAGNOSIS_RETRIES,
          Math.max(0, request.maxRetries ?? MAX_CODING_DIAGNOSIS_RETRIES),
        );
        const attempt = Math.max(0, request.retryAttempt ?? 0);
        const sig = `${cls.errorType}::${firstFailed.runner}::${firstFailed.diagnostics[0]?.message.slice(0, 60) || firstFailed.summary.slice(0, 60)}`;
        retryState = {
          attempt,
          maxRetries,
          exhausted: attempt >= maxRetries,
          repeatedFailureHalted: Boolean(request.previousFailureSignature && request.previousFailureSignature === sig),
          failureSignature: sig,
        };
      }

      const effectiveIssueId = request.issueNodeId || this._lastIssueNodeId;
      await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
        stepId: canonicalMeta.verifyStepId,
        actor: "verifier",
        targetStepStatus: "failed",
        targetPlanStatus: "failed",
        verificationStatus: "verified_failure",
        error: verifRes.result.actualOutcome || "Real verification checks failed.",
        ...ownershipOpts,
      }).catch(() => {});
      return {
        taskId,
        canonicalPlanId,
        status: "FAILED",
        changeSet,
        verificationReport,
        runnerResults,
        ...(retryState ? { retryState } : {}),
        ...(appliedTransaction ? { appliedTransaction } : {}),
        ...(effectiveIssueId
          ? {
              kgSyncResult: {
                issueNodeId: effectiveIssueId,
                synced: false,
                relationTypes: [],
                reason: "VERIFICATION_FAILED_NO_KG_FIX_LINK",
              },
            }
          : {}),
        requiresUserApproval: false,
        finalAnswer: `Verification ${verifRes.result.status}: ${verifRes.result.actualOutcome}. Rollback proposal prepared for [${rollback.targetFiles.join(", ")}].`,
      };
    }

    // ── Knowledge Graph & Governed Memory Sync (Verified Execution Only) ────
    const scopeOwner = request.ownerId?.trim() || this._lastScope?.ownerId;
    const scopeProject = request.projectId?.trim() || this._lastScope?.projectId;
    let effectiveIssueId = request.issueNodeId || this._lastIssueNodeId;
    let kgSyncResult: CodingEngineerResult["kgSyncResult"];
    let memoryProposal: CodingEngineerResult["memoryProposal"];

    const hasVerifiedRunnerEvidence =
      isVerified &&
      (testsPassed ||
        buildCheckPassed ||
        runnerResults.some((r) => r.executed && r.verified));

    if (scopeOwner && scopeProject) {
      if (hasVerifiedRunnerEvidence) {
        if (!effectiveIssueId) {
          const fallbackRca: RootCauseAnalysis = {
            problem: this._pendingPlan?.problem || request.goal,
            evidence: [],
            likelyRootCause: this._pendingPlan?.rootCause || "Issue resolved by approved patch",
            alternativeCauses: [],
            confidence: "HIGH",
            affectedFiles: targetFiles,
            confidenceScore: 0.85,
            potentialRisk: changeSet.approvedRisk,
            isLowConfidenceAssumption: false,
          };
          const inv = await knowledgeGraphCodingBridge.ingestInvestigation(
            request.project || scopeProject,
            fallbackRca,
            fallbackRca.problem,
            { ownerId: scopeOwner, projectId: scopeProject },
            { workspaceRoot: effectiveWorkspace },
          );
          effectiveIssueId = inv.issueNode.id;
        }
        const kgFix = await knowledgeGraphCodingBridge.ingestVerifiedFix(
          effectiveIssueId,
          changeSet,
          verificationReport,
          { ownerId: scopeOwner, projectId: scopeProject },
        );
        kgSyncResult = {
          issueNodeId: effectiveIssueId,
          synced: true,
          relationTypes: Array.from(new Set(kgFix.edges.map((e) => e.relationType))),
        };

        if (request.proposeSolutionMemory) {
          const memProp = await codingMemoryService.proposeCodingMemory({
            kind: "verified_solution",
            title: this._pendingPlan?.problem || request.goal.slice(0, 80),
            content: `Verified fix in [${targetFiles.join(", ")}] via ChangeSet ${changeSetId}: ${this._pendingPlan?.changesSummary || request.goal}`,
            projectId: scopeProject,
            ownerId: scopeOwner,
            affectedFiles: targetFiles,
            changeSet,
            verificationReport,
          });
          memoryProposal = {
            proposalId: memProp.proposalId,
            status: memProp.status,
            requiresHumanApproval: memProp.requiresHumanApproval,
          };
        }
      } else {
        kgSyncResult = {
          issueNodeId: effectiveIssueId,
          synced: false,
          relationTypes: [],
          reason: "UNVERIFIED_EXECUTION_NO_FIXED_BY_CREATED",
        };
      }
    }

    // ── Final Engineering Report Generation (Grounded in Observed Evidence) ─
    const finalReport: FinalEngineeringReport = {
      problem: this._pendingPlan?.problem || "Issue identified in subsystem",
      rootCause: this._pendingPlan?.rootCause || "Root cause diagnosed and repaired",
      evidence: [],
      filesChanged: targetFiles,
      patchSummary: `Applied approved ChangeSet '${changeSetId}' to ${targetFiles.join(", ")}`,
      testsRun: realTestsRun,
      testResults: realTestResults,
      buildStatus,
      verificationEvidence: verifRes.evidence,
      remainingRisks: isVerified
        ? ["Monitor downstream integration checks if scope expands"]
        : ["Checks remain UNVERIFIED until real build/test runners execute and exit 0"],
    };

    // Converge verified/unverified outcome onto canonical TaskPlan (never mark UNVERIFIED as completed)
    await taskOrchestrator.recordAgentHandoff(canonicalPlanId, {
      stepId: canonicalMeta.applyStepId,
      fromAgent: "security_gate",
      toAgent: "executor",
      action: "apply_changeset",
      status: "completed",
      notes: `changeSetId=${changeSetId}`,
    }, ownershipOpts).catch(() => {});
    await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
      stepId: canonicalMeta.applyStepId,
      actor: "executor",
      targetStepStatus: "completed",
      verificationStatus: "verified_success",
      output: appliedTransaction || { changeSetId },
      ...ownershipOpts,
    }).catch(() => {});
    await taskOrchestrator.recordAgentHandoff(canonicalPlanId, {
      stepId: canonicalMeta.verifyStepId,
      fromAgent: "executor",
      toAgent: "verifier",
      action: "verify_changeset",
      status: isVerified ? "completed" : "recorded",
    }, ownershipOpts).catch(() => {});
    await taskOrchestrator.syncExternalExecutionOutcome(canonicalPlanId, {
      stepId: canonicalMeta.verifyStepId,
      actor: "verifier",
      targetStepStatus: isVerified ? "completed" : "outcome_unknown",
      targetPlanStatus: isVerified ? "completed" : "outcome_unknown",
      verificationStatus: isVerified ? "verified_success" : "outcome_unknown",
      output: verificationReport,
      reason: isVerified
        ? "Approved ChangeSet verified."
        : "UNVERIFIED: Executed without real build/test runner verification.",
      ...ownershipOpts,
    }).catch(() => {});
    securityAuditLogger.logEvent({
      eventType: isVerified ? "TOOL_ALLOW" : "SUSPICIOUS_TOOL_CALL",
      actor: { identityId: request.ownerId || "coding_engineer", role: "standard", ipAddress: "127.0.0.1" },
      target: { toolName: "autonomousCodingEngineer", resource: `planner:plan:${canonicalPlanId}` },
      decision: "AUDIT",
      reason: `Coding ChangeSet '${changeSetId}' finished -> canonical status '${isVerified ? "completed" : "outcome_unknown"}'.`,
      riskLevel: isVerified ? "LOW" : "MEDIUM",
    });

    this._pendingPlan = undefined;
    this._lastIssueNodeId = undefined;
    this._lastScope = undefined;

    return {
      taskId,
      canonicalPlanId,
      status: "COMPLETED",
      changeSet,
      verificationReport,
      finalReport,
      ...(runnerResults.length > 0 ? { runnerResults } : {}),
      ...(appliedTransaction ? { appliedTransaction } : {}),
      ...(kgSyncResult ? { kgSyncResult } : {}),
      ...(memoryProposal ? { memoryProposal } : {}),
      requiresUserApproval: false,
      finalAnswer: isVerified
        ? `Verified: Action successfully executed and verified.\nFiles changed: ${targetFiles.join(", ")}\nEvidence: ${verifRes.evidence.join("; ")}`
        : `UNVERIFIED: Approved ChangeSet '${changeSetId}' executed without real build/test runner verification.`,
    };
  }

  /**
   * Bounded Self-Correction Step 1 (Diagnose -> Fix Proposal -> Await Human Approval).
   * Never self-approves or modifies files; stops at maxRetries = 2 or repeated/blocked failure.
   */
  public async runBoundedDiagnosis(params: {
    goal: string;
    workspaceRoot: string;
    file?: string;
    checks: EngineeringRunnerKind[];
    testFiles?: string[];
    retryAttempt?: number;
    maxRetries?: number;
    previousFailureSignature?: string;
    proposedPatch?: string;
    proposedContent?: string;
  }): Promise<CodingEngineerResult> {
    return this.processRequest({
      goal: params.goal,
      workspaceRoot: params.workspaceRoot,
      file: params.file,
      verificationChecks: params.checks,
      testFiles: params.testFiles,
      retryAttempt: params.retryAttempt ?? 1,
      maxRetries: params.maxRetries ?? MAX_CODING_DIAGNOSIS_RETRIES,
      previousFailureSignature: params.previousFailureSignature,
      patch: params.proposedPatch,
      proposedContent: params.proposedContent,
    });
  }

  /**
   * Bounded Self-Correction Step 2 (Human Token -> Atomic Patch -> Real Retest).
   */
  public async applyCorrectionAndRetest(params: {
    goal: string;
    changeSetId: string;
    approvalToken: string;
    workspaceRoot: string;
    checks: EngineeringRunnerKind[];
    testFiles?: string[];
    retryAttempt?: number;
    maxRetries?: number;
    previousFailureSignature?: string;
  }): Promise<CodingEngineerResult> {
    return this.processRequest({
      goal: params.goal,
      changeSetId: params.changeSetId,
      approvalToken: params.approvalToken,
      workspaceRoot: params.workspaceRoot,
      verificationChecks: params.checks,
      testFiles: params.testFiles,
      applyToDisk: true,
      retryAttempt: params.retryAttempt ?? 1,
      maxRetries: params.maxRetries ?? MAX_CODING_DIAGNOSIS_RETRIES,
      previousFailureSignature: params.previousFailureSignature,
    });
  }

  /**
   * Cancels any active autonomous coding task.
   */
  public cancel(reason = "User requested cancellation", taskId?: string): void {
    if (taskId) {
      this._cancelledTasks.set(taskId, reason);
      if (this._pendingPlan?.planId === taskId) {
        this._pendingPlan = undefined;
      }
      return;
    }
    this._isCancelled = true;
    this._cancellationReason = reason;
    this._pendingPlan = undefined;
  }

  /**
   * Clears only the currently staged pending plan (without flagging cancellation on the next task).
   */
  public clearPendingPlan(): void {
    this._pendingPlan = undefined;
    this._lastIssueNodeId = undefined;
    this._lastScope = undefined;
  }

  /**
   * Resets all internal state.
   */
  public reset(): void {
    this._isCancelled = false;
    this._cancelledTasks.clear();
    this._cancellationReason = undefined;
    this._pendingPlan = undefined;
    this._lastIssueNodeId = undefined;
    this._lastScope = undefined;
    changeSetManager.reset();
  }

  /**
   * Returns current pending execution plan, if any.
   */
  public getPendingPlan(): CodingExecutionPlan | undefined {
    return this._pendingPlan;
  }
}

export const autonomousCodingEngineer = new AutonomousCodingEngineer();
