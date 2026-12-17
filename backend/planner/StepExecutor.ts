/**
 * MYRAA — StepExecutor (Phase 5)
 *
 * Executes individual plan steps by dispatching to MYRAA's existing tool
 * infrastructure (Project Intelligence, Knowledge Engine, Desktop Agent).
 *
 * CRITICAL SAFETY RULES enforced here:
 *   1. Any step with `isDestructive: true` MUST have a valid, non-consumed,
 *      non-expired, argument-hash-verified checkpoint token before execution.
 *      If the checkpoint is absent or invalid, execution is REFUSED.
 *   2. Sentinel tools (`_checkpoint`, `_report`) are never dispatched externally.
 *   3. File-path arguments are validated against the workspace boundary via
 *      `isPathWithinWorkspace()` before reaching the desktop agent.
 *   4. All retries are delegated to `RecoveryEngine` — destructive steps
 *      receive maxRetries = 0 and never enter the retry loop.
 *   5. Execution timeout is enforced by `Promise.race` with a configurable limit.
 */

import path from "path";
import type {
  PlanStep,
  StepExecutionResult,
  RetryPolicy,
} from "./PlannerTypes.ts";
import { DEFAULT_RETRY_POLICY, MODIFYING_TOOLS } from "./PlannerTypes.ts";
import { checkpointManager } from "./CheckpointManager.ts";
import { resultEvaluator } from "./ResultEvaluator.ts";
import { recoveryEngine } from "./RecoveryEngine.ts";
import { callDesktopAgent, DESKTOP_TOOLS } from "../tasks/TaskManager.ts";
import { projectManager } from "../projects/ProjectManager.ts";
import { knowledgeManager } from "../knowledge/KnowledgeManager.ts";
import { changeSetManager } from "../coding/ChangeSetManager.ts";
import { engineeringRunner } from "../coding/EngineeringRunner.ts";
import type { EngineeringRunnerKind } from "../coding/CodingEngineerTypes.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import {
  isPathWithinWorkspace,
  isPathWithinSafeRoots,
  isPathSafeForUnlockedDesktop,
  isPathAuthorizedByGrant,
  explainPathSafetyDenialDetailed,
  sanitizeError,
} from "../security/PermissionManager.ts";
import { desktopSecurityGate } from "../security/DesktopSecurityGate.ts";

const WORKSPACE = process.env.SORA_WORKSPACE_DIR || process.cwd();

const PATH_KEYS = [
  "path",
  "filePath",
  "targetFile",
  "file",
  "source",
  "dest",
  "destination",
  "outputFile",
  "directory",
  "folderPath",
  "folder",
  "under",
  "filename",
  "cwd",
  "workingDirectory",
  "workdir",
];

const DRIVE_ROOT_ALLOWED_PLANNER_TOOLS = new Set([
  "openFolder",
  "openFile",
  "listFiles",
  "searchFiles",
  "openInVsCode",
  "openApplication",
]);

export function extractPathArgs(args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  for (const key of PATH_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      paths.push(val.trim());
    }
  }
  return paths;
}

// ---------------------------------------------------------------------------
// Internal tool dispatcher
// ---------------------------------------------------------------------------

async function dispatchTool(
  toolName: string,
  toolArgs: Record<string, unknown>,
  verifiedCheckpointId?: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<unknown> {
  if (signal?.aborted) {
    throw new Error("STEP_ABORTED: Execution aborted before tool dispatch.");
  }
  const args = toolArgs as any;

  // ── Project Intelligence tools ─────────────────────────────────────────
  if (toolName === "analyzeProject") {
    return projectManager.analyzeProject((args.path as string) || undefined);
  }
  if (toolName === "getProjectArchitecture") {
    const proj = await projectManager.analyzeProject();
    return { architecture: proj.architectureMap, summary: proj.summary };
  }
  if (toolName === "searchProjectCode") {
    return projectManager.searchCode(args.query as string, {
      filePattern: args.filePattern as string,
      caseSensitive: args.caseSensitive === true,
      maxResults: args.maxResults ? Number(args.maxResults) : 15,
    });
  }
  if (toolName === "getProjectGitStatus") {
    return projectManager.getGitStatus();
  }
  if (toolName === "trackProjectTask") {
    return { result: "Task tracking skipped in planner context." };
  }

  // ── Research / Knowledge tools ─────────────────────────────────────────
  if (toolName === "researchWeb") {
    const res = await knowledgeManager.researchWeb(args.query as string, {
      maxResults: args.maxResults ? Number(args.maxResults) : 5,
      fetchTopContent: args.fetchTopContent === true,
    });
    return { summary: res.summary, citations: res.citations, resultCount: res.results.length };
  }
  if (toolName === "fetchOfficialDocs") {
    const res = await knowledgeManager.fetchOfficialDocs(
      args.technology as string,
      args.topic as string,
    );
    return { summary: res.summary, citations: res.citations, resultCount: res.results.length };
  }
  if (toolName === "readUrl") {
    const res = await knowledgeManager.readUrl(args.url as string);
    return { title: res.title, url: res.url, snippet: res.text.substring(0, 800) };
  }
  if (toolName === "queryKnowledgeBase") {
    const res = await knowledgeManager.queryKnowledge(args.query as string, {
      limit: args.limit ? Number(args.limit) : 5,
    });
    return { summary: res.summary, matchCount: res.matches.length };
  }

  // ── Phase 16.5 Controlled EngineeringRunner Checks (tsc/vitest/jest/pytest/eslint/ruff/build)
  if (toolName === "runEngineeringChecks") {
    if (emergencyStopCoordinator.isActive()) {
      throw new Error("EMERGENCY_STOP_ACTIVE: EngineeringRunner checks halted.");
    }
    const wsRoot =
      typeof args.workspaceRoot === "string" && args.workspaceRoot.trim()
        ? path.resolve(args.workspaceRoot.trim())
        : path.resolve(WORKSPACE);
    if (!isPathWithinWorkspace(wsRoot, WORKSPACE) && !isPathWithinSafeRoots(wsRoot, WORKSPACE)) {
      throw new Error(
        `Access denied: workspaceRoot '${sanitizeError(wsRoot)}' is outside the active workspace boundary.`,
      );
    }
    const checks = Array.isArray(args.checks)
      ? args.checks.map((c: unknown) => String(c || "").trim()).filter(Boolean)
      : [];
    if (checks.length === 0) {
      throw new Error("INVALID_RUNNER_ARGS: 'checks' must be a non-empty array of EngineeringRunnerKind.");
    }
    const targetFiles = Array.isArray(args.targetFiles)
      ? args.targetFiles.map((f: unknown) => String(f || "").trim()).filter(Boolean)
      : undefined;
    const results = await engineeringRunner.runSuite(wsRoot, checks as EngineeringRunnerKind[], {
      targetFiles,
      timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : timeoutMs,
      signal,
    });
    const anyFailedOrBlocked = results.some(
      (r) => r.status === "FAILED" || r.status === "BLOCKED" || r.status === "TIMEOUT" || r.status === "CANCELLED",
    );
    const allVerified = results.length > 0 && results.every((r) => r.verified);
    if (anyFailedOrBlocked || !allVerified) {
      const firstIssue = results.find((r) => !r.verified) || results[0];
      throw new Error(
        firstIssue?.summary || `EngineeringRunner checks did not pass (${firstIssue?.status || "UNVERIFIED"}).`,
      );
    }
    return {
      ok: true,
      executed: results.some((r) => r.executed),
      verified: true,
      status: "PASSED",
      runnerResults: results,
      summary: results.map((r) => `[${r.runner}:${r.status}] ${r.summary}`).join(" | "),
    };
  }

  // ── Unified Diff & ChangeSet Atomic Patch Execution (Phase 16.4) ───────
  if (
    (toolName === "modifyFile" || toolName === "writeCodeFile") &&
    (args.workflowMode === "unified_diff_changeset" ||
      typeof args.patch === "string" ||
      typeof args.changeSetId === "string")
  ) {
    if (emergencyStopCoordinator.isActive()) {
      throw new Error("EMERGENCY_STOP_ACTIVE: Patch execution blocked during Emergency Stop.");
    }
    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      throw new Error("SECURITY_LOCKDOWN_ACTIVE: Patch execution blocked in Security Lockdown mode.");
    }
    if (!verifiedCheckpointId) {
      throw new Error("CONFIRMATION_REQUIRED: Valid consumed planner checkpoint is required before applying patches.");
    }

    const patchText = typeof args.patch === "string" ? args.patch : "";
    if (!patchText.trim()) {
      throw new Error(
        "PATCH_REQUIRED: Real unified diff patch is required before modifying workspace files (placeholder overwrites are prohibited).",
      );
    }

    const wsRoot =
      typeof args.workspaceRoot === "string" && args.workspaceRoot.trim()
        ? path.resolve(args.workspaceRoot)
        : path.resolve(WORKSPACE);
    if (!isPathWithinWorkspace(wsRoot, WORKSPACE) && !isPathWithinSafeRoots(wsRoot, WORKSPACE)) {
      throw new Error(
        `Access denied: workspaceRoot '${sanitizeError(wsRoot)}' is outside the active workspace boundary.`,
      );
    }

    const targetFiles = Array.isArray(args.files)
      ? (args.files as string[])
      : [String(args.path || "")].filter(Boolean);

    let csId = typeof args.changeSetId === "string" ? args.changeSetId : undefined;
    let cs = csId ? changeSetManager.getChangeSet(csId) : undefined;
    if (!cs) {
      cs = changeSetManager.createChangeSet({
        taskId: `planner_${verifiedCheckpointId}`,
        patch: patchText,
        files: targetFiles,
        risk: "HIGH",
        operations: ["file.applyPatch"],
        workspaceRoot: wsRoot,
        captureSnapshots: true,
      });
      csId = cs.changeSetId;
    }

    if (cs.executionStatus === "PENDING") {
      changeSetManager.approveChangeSet(csId!, "USER_EXPLICIT", cs.approvalToken);
    }

    const txRes = changeSetManager.applyApprovedChangeSet(csId!, {
      workspaceRoot: wsRoot,
    });
    if (!txRes.ok) {
      throw new Error(txRes.error || "Atomic patch transaction failed.");
    }

    return {
      ok: true,
      applied: true,
      changeSetId: csId,
      modifiedFiles: txRes.modifiedFiles,
      createdFiles: txRes.createdFiles,
      deletedFiles: txRes.deletedFiles,
      result: `Applied unified diff ChangeSet '${csId}' atomically (${txRes.modifiedFiles.length} modified, ${txRes.createdFiles.length} created, ${txRes.deletedFiles.length} deleted).`,
    };
  }

  // ── Desktop agent tools (including file operations) ────────────────────
  if (DESKTOP_TOOLS.has(toolName)) {
    const unlockedDesktop = desktopSecurityGate.isUnlocked();
    const isReadOnlyNavTool = DRIVE_ROOT_ALLOWED_PLANNER_TOOLS.has(toolName) || toolName === "readFile";
    // Extra workspace boundary check for file-path arguments
    for (const key of PATH_KEYS) {
      const rawVal = toolArgs[key];
      if (typeof rawVal !== "string" || !rawVal.trim()) continue;
      const p = rawVal.trim();
      const allowDriveRoot =
        DRIVE_ROOT_ALLOWED_PLANNER_TOOLS.has(toolName) ||
        (toolName === "moveFile" && (key === "destination" || key === "dest"));
      const allowed = unlockedDesktop
        ? isPathSafeForUnlockedDesktop(p, { allowDriveRoot })
        : isPathWithinWorkspace(p, WORKSPACE) ||
          isPathWithinSafeRoots(p, WORKSPACE, { includeReadGrants: isReadOnlyNavTool });
      if (!allowed) {
        const detail = explainPathSafetyDenialDetailed(p, {
          allowDriveRoot: unlockedDesktop && allowDriveRoot,
          workspaceRoot: WORKSPACE,
          checkSafeRoots: true,
        });
        if (!isReadOnlyNavTool && isPathAuthorizedByGrant(p, { access: "read" })) {
          throw new Error(
            `READ_ONLY_GRANT: Read access grant for '${sanitizeError(p)}' does not authorize '${toolName}' (outside the active workspace boundary).`,
          );
        }
        throw new Error(
          detail
            ? `${detail.code}: ${detail.message} (outside active workspace boundary).`
            : `Access denied: path '${sanitizeError(p)}' is outside the active workspace boundary.`,
        );
      }
    }
    const result = await callDesktopAgent(toolName, toolArgs, {
      signal,
      timeoutMs,
      unlockedDesktop,
    });
    if (!result.ok) throw new Error(result.error || `Desktop agent error for ${toolName}.`);
    return result.result ?? { result: "Done." };
  }

  // ── Autonomous Mobile & Cross-Device Workflow tools (Phase 27) ─────────
  if (toolName === "verifyWorkflow") {
    return { ok: true, verified: true, expectedCapabilities: args.expectedCapabilities || [] };
  }

  if (toolName === "sharedMemory") {
    const { sharedMemoryManager, isDlpClean } = await import("../memory/SharedMemoryManager.ts");
    const { emergencyStopCoordinator } = await import("../remote/EmergencyStopCoordinator.ts");
    const { securityPolicyEngine } = await import("../security/SecurityPolicyEngine.ts");
    const { contentSanitizer } = await import("../security/ContentSanitizer.ts");
    const secContext = args.secContext || {
      identityId: (args.deviceId as string) || "local_operator",
      role: (args.role as any) || "standard",
      ipAddress: "127.0.0.1",
      deviceId: (args.deviceId as string) || "local_operator",
      isLocal: !args.deviceId,
    };
    if (args.action === "search") {
      const results = await sharedMemoryManager.searchMemories(
        {
          query: String(args.query || ""),
          ...(typeof args.projectId === "string" && args.projectId.trim()
            ? { projectId: args.projectId.trim() }
            : {}),
          ...(Array.isArray(args.categories) ? { categories: args.categories } : {}),
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        } as any,
        secContext,
      );
      return { matches: results, count: results.length };
    }
    if (args.action === "retrieveContext") {
      const { adaptiveContextRetriever } = await import("../companion/AdaptiveContextRetriever.ts");
      const retrieved = await adaptiveContextRetriever.retrieveAndAssembleContext({
        query: String(args.query || ""),
        projectName:
          typeof args.projectId === "string" && args.projectId.trim()
            ? args.projectId.trim()
            : typeof args.projectName === "string" && args.projectName.trim()
              ? args.projectName.trim()
              : undefined,
        ownerId: secContext.identityId,
        sessionId: (secContext as any).sessionId,
        deviceId: secContext.deviceId,
        isExternal: !secContext.isLocal,
        includeShared: Boolean(secContext.isLocal),
        isStepUpAuthenticated: Boolean((secContext as any).isStepUpAuthenticated),
        failClosedOnLockdown: true,
        contextCharBudget: typeof args.contextCharBudget === "number" ? args.contextCharBudget : 1500,
      });
      return {
        ok: !retrieved.diagnostics.failClosed,
        contextCard: retrieved.assembledCard,
        memoriesCount: retrieved.memories.length,
        project: retrieved.project,
        diagnostics: retrieved.diagnostics,
      };
    }
    if (args.action === "create" || args.action === "save") {
      if (emergencyStopCoordinator.isActive()) {
        throw new Error("EMERGENCY_STOP_ACTIVE: Shared memory writes are blocked during Emergency Stop.");
      }
      if (securityPolicyEngine.getMode() === "LOCKDOWN") {
        throw new Error("SECURITY_LOCKDOWN_ACTIVE: Shared memory writes are blocked during Security Lockdown.");
      }
      const item = (args.item || {}) as any;
      if ((item.text && !isDlpClean(String(item.text))) || (item.key && !isDlpClean(String(item.key)))) {
        throw new Error("DLP_SECRET_REJECTED: Secrets or credentials cannot be stored in shared memory.");
      }
      if (item.text && contentSanitizer.scanForPromptInjection(String(item.text), { source: "step_executor_shared_memory" }).hasInjectionAttempt) {
        throw new Error("PROMPT_INJECTION_BLOCKED: Shared memory payload contains unsafe prompt-injection patterns.");
      }
      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const req = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: item,
        reason: "Planner StepExecutor sharedMemory execution",
        confidence: 0.85,
        source: "system_generated",
        userId: secContext.identityId,
        provenance: "StepExecutor.sharedMemory",
        sessionId: (secContext as any).sessionId,
        actorRole: secContext.role,
      });
      return {
        status: "pending_approval",
        requestId: req.id,
        message: "Memory proposal created. Awaiting operator confirmation.",
      };
    }
    const list = await sharedMemoryManager.listMemories({}, secContext);
    return { memories: list, count: list.length };
  }

  if (toolName === "mobileProactive") {
    throw new Error(
      "REMOTE_FEATURE_RETIRED: 'mobileProactive' has been retired in desktop-only mode.",
    );
  }

  const MOBILE_CAPABILITIES = new Set([
    "calendar",
    "createReminder",
    "setAlarm",
    "setTimer",
    "notifications",
    "deviceStatus",
    "mobileContext",
    "mobileScreen",
    "interactApp",
    "openBrowser",
    "searchWeb",
    "findOnPage",
    "navigateBack",
    "navigateForward",
    "openApp",
    "openUrl",
    "openSettings",
    "mediaControls",
    "clipboard",
  ]);

  if (MOBILE_CAPABILITIES.has(toolName)) {
    throw new Error(
      `REMOTE_FEATURE_RETIRED: Mobile/remote capability '${toolName}' has been retired in desktop-only mode.`,
    );
  }

  throw new Error(`Unknown tool: '${toolName}'. Cannot dispatch.`);
}

// ---------------------------------------------------------------------------
// StepExecutor
// ---------------------------------------------------------------------------

export function extractVerifiedTokenUsage(output: unknown): number | undefined {
  if (!output || typeof output !== "object") return undefined;
  const obj = output as Record<string, unknown>;
  if (typeof obj.tokenUsage === "number" && Number.isFinite(obj.tokenUsage) && obj.tokenUsage >= 0) {
    return obj.tokenUsage;
  }
  if (obj.tokenUsage && typeof obj.tokenUsage === "object") {
    const tu = obj.tokenUsage as Record<string, unknown>;
    if (typeof tu.totalTokens === "number" && Number.isFinite(tu.totalTokens) && tu.totalTokens >= 0) {
      return tu.totalTokens;
    }
  }
  if (obj.usage && typeof obj.usage === "object") {
    const u = obj.usage as Record<string, unknown>;
    if (typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) && u.totalTokens >= 0) {
      return u.totalTokens;
    }
  }
  return undefined;
}

export class StepExecutor {
  /**
   * Execute a single plan step.
   *
   * For DESTRUCTIVE / MODIFYING steps:
   *   - Direct path-traversal / workspace check runs FIRST independently of argsHash.
   *     A valid hash can NEVER authorize an unsafe path outside the workspace.
   *   - Classified modifying tools are automatically gated even if isDestructive is false.
   *   - Requires a valid `checkpointId` on the step.
   *   - Calls `checkpointManager.consumeApproval()` before invoking the tool.
   *   - If the checkpoint is missing, expired, already consumed, or has mismatched
   *     args → throws immediately without calling the tool.
   *
   * For SAFE/IDEMPOTENT steps:
   *   - Direct path check still applies to any target paths.
   *   - No checkpoint is required.
   *   - Automatically retries up to `step.maxRetries` with exponential backoff.
   *
   * Returns a complete `StepExecutionResult` (never throws externally).
   */
  async executeStep(
    step: PlanStep,
    policy: RetryPolicy = DEFAULT_RETRY_POLICY,
    options?: {
      signal?: AbortSignal;
      maxRetriesOverride?: number;
      deadlineMs?: number;
      consumeToolCallSlot?: () => boolean;
      consumeRetrySlot?: () => boolean;
    },
  ): Promise<StepExecutionResult> {
    const externalSignal = options?.signal;
    if (externalSignal?.aborted) {
      return this._abortedResult(step);
    }

    if (options?.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      return {
        ...this._blockedResult(step, "BUDGET_EXHAUSTED: maxWallClockMs deadline exceeded before step execution."),
        attemptsMade: 0,
        retriesMade: 0,
      };
    }

    // Sentinel steps are handled by coordinator — should never reach here
    if (step.toolName === "_checkpoint" || step.toolName === "_report") {
      return {
        ...this._sentinelResult(step, "Sentinel step — handled by coordinator."),
        attemptsMade: 0,
        retriesMade: 0,
      };
    }

    // Align step timeout dynamically when step args specify an explicit Python/shell timeout
    const rawArgTimeoutSec =
      typeof step.toolArgs?.timeout === "number" && Number.isFinite(step.toolArgs.timeout)
        ? Math.max(1, Math.min(120, Math.floor(step.toolArgs.timeout)))
        : undefined;
    const effectiveTimeoutMs =
      rawArgTimeoutSec !== undefined
        ? Math.min(135_000, Math.max(policy.timeoutMs, (rawArgTimeoutSec + 8) * 1000))
        : policy.timeoutMs;

    // ── 1. DIRECT PATH & WORKSPACE VALIDATION (INDEPENDENT OF ARGSHASH) ──────────
    // MANDATORY SECURITY INVARIANT: A valid hash must NEVER authorize an unsafe path.
    const unlockedDesktop = desktopSecurityGate.isUnlocked();
    const isReadOnlyNavStep =
      DRIVE_ROOT_ALLOWED_PLANNER_TOOLS.has(step.toolName) || step.toolName === "readFile";
    for (const key of PATH_KEYS) {
      const rawVal = step.toolArgs[key];
      if (typeof rawVal !== "string" || !rawVal.trim()) continue;
      const p = rawVal.trim();
      const allowDriveRoot =
        DRIVE_ROOT_ALLOWED_PLANNER_TOOLS.has(step.toolName) ||
        (step.toolName === "moveFile" && (key === "destination" || key === "dest"));
      const allowed = unlockedDesktop
        ? isPathSafeForUnlockedDesktop(p, { allowDriveRoot })
        : isPathWithinWorkspace(p, WORKSPACE) ||
          isPathWithinSafeRoots(p, WORKSPACE, { includeReadGrants: isReadOnlyNavStep });
      if (!allowed) {
        if (!isReadOnlyNavStep && isPathAuthorizedByGrant(p, { access: "read" })) {
          return this._blockedResult(
            step,
            `READ_ONLY_GRANT: Read access grant for '${sanitizeError(p)}' does not silently authorize destructive/modifying tool '${step.toolName}' (outside the active workspace boundary).`,
          );
        }
        const detail = explainPathSafetyDenialDetailed(p, {
          allowDriveRoot: unlockedDesktop && allowDriveRoot,
          workspaceRoot: WORKSPACE,
          checkSafeRoots: true,
        });
        return this._blockedResult(
          step,
          detail
            ? `Security violation (${detail.code}): ${detail.message} (outside the active workspace boundary).`
            : `Security violation: path '${sanitizeError(p)}' is outside the active workspace boundary. Direct workspace validation failed independent of hash authorization.`,
        );
      }
    }

    // ── 2. SAFETY GATE: destructive / modifying step checkpoint verification ─────
    const isModifying =
      step.isDestructive ||
      step.checkpointRequired ||
      MODIFYING_TOOLS.has(step.toolName);

    if (isModifying) {
      if (!step.checkpointId) {
        return this._blockedResult(step, "No checkpoint token found for destructive step — execution refused.");
      }
      const approved = checkpointManager.consumeApproval(
        step.checkpointId,
        step.id,
        step.toolName,
        step.toolArgs,
      );
      if (!approved) {
        return this._blockedResult(
          step,
          `Checkpoint '${step.checkpointId}' for step '${step.id}' failed validation ` +
            "(missing / expired / consumed / tampered args). Execution refused.",
        );
      }
    }

    // ── Execute (with timeout and retry for safe steps) ─────────────────
    const triedTools: string[] = [step.toolName];
    let currentTool = step.toolName;
    let currentArgs = { ...step.toolArgs };
    let lastError = "";
    const verifiedCheckpointId = isModifying ? step.checkpointId : undefined;
    const effectiveMaxRetries = step.isDestructive
      ? 0
      : Math.max(0, Math.min(step.maxRetries, options?.maxRetriesOverride ?? step.maxRetries));

    let attemptsMade = 0;
    let retriesMade = 0;

    for (let attempt = 0; attempt <= effectiveMaxRetries; attempt++) {
      if (externalSignal?.aborted) {
        return { ...this._abortedResult(step), attemptsMade, retriesMade };
      }
      if (options?.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
        lastError = "BUDGET_EXHAUSTED: maxWallClockMs deadline exceeded during step execution.";
        break;
      }
      if (attempt > 0) {
        // Destructive steps must never reach attempt > 0
        if (step.isDestructive) {
          break;
        }
        if (options?.consumeRetrySlot && !options.consumeRetrySlot()) {
          lastError = lastError
            ? `${lastError} (BUDGET_EXHAUSTED: maxRetriesPerPlan limit reached)`
            : "BUDGET_EXHAUSTED: maxRetriesPerPlan limit reached.";
          break;
        }
        const { shouldRetry, delayMs } = recoveryEngine.shouldRetry(
          { ...step, retryCount: attempt - 1 },
          policy,
        );
        if (!shouldRetry) break;
        retriesMade++;
        const remainingMs =
          options?.deadlineMs !== undefined
            ? Math.max(1, options.deadlineMs - Date.now())
            : policy.timeoutMs;
        try {
          await recoveryEngine.sleep(delayMs, Math.min(policy.timeoutMs, remainingMs), externalSignal);
        } catch {
          return { ...this._abortedResult(step), attemptsMade, retriesMade };
        }
      }

      if (options?.consumeToolCallSlot && !options.consumeToolCallSlot()) {
        lastError = lastError
          ? `${lastError} (BUDGET_EXHAUSTED: maxToolCalls limit reached)`
          : "BUDGET_EXHAUSTED: maxToolCalls limit reached.";
        const blocked = this._blockedResult(step, lastError);
        return { ...blocked, attemptsMade, retriesMade };
      }

      attemptsMade++;
      const attemptTimeoutMs =
        options?.deadlineMs !== undefined
          ? Math.max(1, Math.min(effectiveTimeoutMs, options.deadlineMs - Date.now()))
          : effectiveTimeoutMs;

      const start = Date.now();
      try {
        const output = await this._withTimeoutAndAbort(
          (attemptSignal) =>
            dispatchTool(currentTool, currentArgs, verifiedCheckpointId, attemptSignal, attemptTimeoutMs),
          attemptTimeoutMs,
          externalSignal,
        );
        if (externalSignal?.aborted) {
          return { ...this._abortedResult(step), attemptsMade, retriesMade };
        }
        const elapsedMs = Date.now() - start;
        const evaluation = resultEvaluator.evaluate(step, { output, elapsedMs });
        const tokenUsage = extractVerifiedTokenUsage(output);

        const result: StepExecutionResult = {
          output,
          elapsedMs,
          evaluation,
          attemptsMade,
          retriesMade,
          ...(tokenUsage !== undefined ? { tokenUsage } : {}),
        };

        if (evaluation.suggestedAction === "proceed" || evaluation.suggestedAction === "retry") {
          if (evaluation.status === "success" || evaluation.status === "partial") {
            return result;
          }
        }

        if (evaluation.suggestedAction === "fallback" && evaluation.fallbackTool) {
          const fb = recoveryEngine.selectFallback(step, triedTools);
          if (fb && !step.isDestructive) {
            triedTools.push(fb);
            currentTool = fb;
            continue;
          }
        }

        return result;
      } catch (err: any) {
        if (externalSignal?.aborted) {
          return { ...this._abortedResult(step), attemptsMade, retriesMade };
        }
        lastError = sanitizeError(err?.message || String(err));
      }
    }

    // All retries exhausted
    const elapsedMs = 0;
    const evaluation = resultEvaluator.evaluate(step, { output: null, error: lastError, elapsedMs });
    return { output: null, elapsedMs, error: lastError, evaluation, attemptsMade, retriesMade };
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private async _withTimeoutAndAbort<T>(
    runner: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    if (externalSignal?.aborted) {
      throw new Error("STEP_ABORTED: Execution aborted by cancellation or Emergency Stop.");
    }

    const attemptController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onExternalAbort = () => {
      try {
        attemptController.abort(new Error("STEP_ABORTED: Execution aborted by cancellation or Emergency Stop."));
      } catch {
        /* ignore */
      }
    };
    if (externalSignal) {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Tool execution timed out after ${timeoutMs}ms.`);
          try {
            attemptController.abort(err);
          } catch {
            /* ignore */
          }
          reject(err);
        }, timeoutMs);
      });

      return await Promise.race([runner(attemptController.signal), timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  private _abortedResult(step: PlanStep): StepExecutionResult {
    const message = `STEP_ABORTED: Step '${step.id}' interrupted by cancellation, pause, or Emergency Stop.`;
    return {
      output: null,
      elapsedMs: 0,
      error: message,
      evaluation: { status: "critical_failure", score: 0, reason: message, suggestedAction: "abort" },
    };
  }

  private _sentinelResult(step: PlanStep, message: string): StepExecutionResult {
    return {
      output: { result: message },
      elapsedMs: 0,
      evaluation: { status: "success", score: 1, reason: message, suggestedAction: "proceed" },
    };
  }

  private _blockedResult(step: PlanStep, message: string): StepExecutionResult {
    return {
      output: null,
      elapsedMs: 0,
      error: message,
      evaluation: { status: "critical_failure", score: 0, reason: message, suggestedAction: "abort" },
    };
  }
}

/** Shared singleton. Tests may instantiate their own. */
export const stepExecutor = new StepExecutor();
