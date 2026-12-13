/**
 * MYRAA — Phase 17.8: Real Recovery Execution
 * RealRecoveryExecutor
 *
 * Replaces placeholder/mock recovery execution with grounded, governed execution
 * wired to MYRAA's canonical infrastructure:
 *   - EngineeringRunner (`tsc`, `vitest`, `jest`, `pytest`, `eslint`, `ruff`, `build`)
 *   - ChangeSetManager (verified SHA-256 snapshot rollback & atomic unified-diff patches)
 *   - ToolOrchestrator (canonical 129-tool security & dispatch boundary)
 *   - Zero-shell `execFile` executable discovery (`where.exe` / `which`)
 *
 * Guarantees:
 *   - Never fabricates exitCode 0 or synthetic recovery success.
 *   - Returns `executed: false` (mapped to `UNVERIFIED` / `outcome_unknown`) whenever a strategy
 *     is unsupported, lacks required artifacts/targets, or runner telemetry is unavailable.
 *   - Preserves Emergency Stop, Security Lockdown, AbortSignal, deadlines, DLP, and workspace bounds.
 */

import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import type {
  EngineeringRunResult,
  EngineeringRunnerKind,
  RollbackReport,
} from "../coding/CodingEngineerTypes.ts";
import { engineeringRunner } from "../coding/EngineeringRunner.ts";
import { changeSetManager } from "../coding/ChangeSetManager.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import {
  assertWithinWorkspace,
  isPathWithinSafeRoots,
  isPathWithinWorkspace,
  sanitizeError,
} from "../security/PermissionManager.ts";
import { isProtectedSecretPath } from "../projects/ProjectAstIndexer.ts";
import type { SecurityContext } from "../security/SecurityTypes.ts";
import { ToolOrchestrator } from "../tools/ToolOrchestrator.ts";
import type {
  FailureEvent,
  RecoveryCandidate,
  VerificationRequirement,
} from "./SelfCorrectionTypes.ts";

export interface RealRecoveryExecutionInput {
  failure: FailureEvent;
  candidate: RecoveryCandidate;
  workspaceRoot?: string;
  checks?: EngineeringRunnerKind[];
  targetFiles?: string[];
  changeSetId?: string;
  rollbackToken?: string;
  patch?: string;
  changeSetFiles?: string[];
  changeSetApprovalToken?: string;
  secContext?: SecurityContext;
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface RealRecoveryExecutionOutput {
  executed: boolean;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  result?: unknown;
  runnerResults?: EngineeringRunResult[];
  rollbackReport?: RollbackReport;
  appliedChangeSetId?: string;
  defaultRequirements?: VerificationRequirement[];
  verifiedValue?: unknown;
  reason?: string;
}

const SAFE_EXE_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;

export class RealRecoveryExecutor {
  private _toolOrchestrator = new ToolOrchestrator();

  /**
   * Executes a bounded, governed recovery strategy using MYRAA's real engines.
   */
  public async execute(input: RealRecoveryExecutionInput): Promise<RealRecoveryExecutionOutput> {
    if (emergencyStopCoordinator.isActive()) {
      return {
        executed: false,
        exitCode: 1,
        stderr: "EMERGENCY_STOP_ACTIVE: Recovery executor halted.",
        reason: "EMERGENCY_STOP_ACTIVE",
      };
    }

    if (input.signal?.aborted) {
      return {
        executed: false,
        exitCode: 1,
        stderr: "ABORTED: Recovery execution aborted before start.",
        reason: "ABORTED",
      };
    }

    const remainingMs = this._remainingTimeoutMs(input.deadlineMs);
    if (remainingMs <= 0) {
      return {
        executed: false,
        exitCode: 1,
        stderr: "BUDGET_EXHAUSTED: Wall-clock deadline exceeded prior to recovery execution.",
        reason: "DEADLINE_EXCEEDED",
      };
    }

    const strategy = input.candidate.strategyId.toUpperCase();

    // ── 1. Verified Atomic Snapshot Rollback (ChangeSetManager) ─────────────
    if (strategy === "ROLLBACK_CHANGESET") {
      return this._executeRollbackStrategy(input);
    }

    // ── 2. Atomic Patch Fix + Post-Patch Verification (ChangeSet + Runner) ───
    if (strategy === "APPLY_RECOVERY_PATCH" || strategy === "DIAGNOSE_AND_PATCH_SYNTAX") {
      return this._executePatchRecoveryStrategy(input, remainingMs);
    }

    // ── 3. Controlled EngineeringRunner Diagnostics / Isolated Tests ─────────
    if (strategy === "RUN_ENGINEERING_CHECKS" || strategy === "ISOLATE_FAILED_TEST_FILE") {
      return this._executeEngineeringRunnerStrategy(input, strategy, remainingMs);
    }

    // ── 4. Package Manifest Inspection via Workspace Boundary + ToolOrchestrator
    if (strategy === "INSPECT_PACKAGE_MANIFEST") {
      return this._executePackageInspectStrategy(input);
    }

    // ── 5. Bounded Zero-Shell Executable Path Discovery ──────────────────────
    if (strategy === "DISCOVER_EXECUTABLE_PATH") {
      return this._executeDiscoverExecutableStrategy(input, remainingMs);
    }

    // ── 6. Safe Path Normalization & Verification ────────────────────────────
    if (strategy === "NORMALIZE_PATH_FORMAT") {
      return this._executeNormalizePathStrategy(input);
    }

    // ── 7. Canonical LIVE_TOOL Dispatch via ToolOrchestrator (explicit actions)
    if (
      strategy === "TOOL_DISPATCH" &&
      input.candidate.requiredActions.length > 0 &&
      input.secContext
    ) {
      return this._executeToolDispatchStrategy(input);
    }

    // Fallback: Unsupported / abstract strategy or missing concrete execution target
    return {
      executed: false,
      stderr: `UNVERIFIED_EXECUTOR: Strategy '${input.candidate.strategyId}' has no concrete real executor target configured.`,
      reason: "UNSUPPORTED_OR_MISSING_TARGET",
    };
  }

  private _remainingTimeoutMs(deadlineMs?: number): number {
    if (typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs)) {
      return DEFAULT_EXEC_TIMEOUT_MS;
    }
    return Math.max(0, deadlineMs - Date.now());
  }

  private _resolveSafeWorkspace(explicitRoot?: string): { ok: true; root: string } | { ok: false; error: string } {
    const activeWorkspace = path.resolve(process.env.SORA_WORKSPACE_DIR || process.cwd());
    const target = explicitRoot && explicitRoot.trim() ? path.resolve(explicitRoot.trim()) : activeWorkspace;

    if (!isPathWithinWorkspace(target, activeWorkspace) && !isPathWithinSafeRoots(target, activeWorkspace)) {
      return {
        ok: false,
        error: `WORKSPACE_BOUNDARY_DENIED: Workspace '${sanitizeError(target)}' is outside permitted workspace/safe roots.`,
      };
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      return {
        ok: false,
        error: `WORKSPACE_NOT_FOUND: Workspace directory '${sanitizeError(target)}' does not exist.`,
      };
    }
    return { ok: true, root: target };
  }

  private _executeRollbackStrategy(input: RealRecoveryExecutionInput): RealRecoveryExecutionOutput {
    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      return {
        executed: false,
        exitCode: 1,
        stderr: "SECURITY_LOCKDOWN_ACTIVE: Rollback prohibited during Security Lockdown.",
        reason: "LOCKDOWN",
      };
    }

    const changeSetId =
      input.changeSetId ||
      (typeof input.failure.context?.changeSetId === "string" ? input.failure.context.changeSetId : undefined);
    const rollbackToken = typeof input.rollbackToken === "string" ? input.rollbackToken.trim() : undefined;

    if (!changeSetId || !rollbackToken) {
      return {
        executed: false,
        stderr: "UNVERIFIED_EXECUTOR: ROLLBACK_CHANGESET requires explicit 'changeSetId' and single-use human 'rollbackToken'.",
        reason: "MISSING_ROLLBACK_CONTEXT",
      };
    }

    const wsCheck = this._resolveSafeWorkspace(input.workspaceRoot || changeSetManager.getChangeSet(changeSetId)?.workspaceRoot);
    if (wsCheck.ok === false) {
      return { executed: true, exitCode: 1, stderr: wsCheck.error, reason: "WORKSPACE_BOUNDARY_DENIED" };
    }

    const rbRes = changeSetManager.rollbackChangeSet(changeSetId, {
      rollbackToken,
      workspaceRoot: wsCheck.root,
      reason: `Phase 17.8 governed recovery for failure '${input.failure.id}'`,
    });

    const rbVerified = Boolean(
      rbRes.ok &&
        rbRes.report &&
        rbRes.report.verifiedFiles.length > 0 &&
        rbRes.report.verifiedFiles.every((f) => f.restored),
    );
    if (!rbVerified || !rbRes.report) {
      return {
        executed: true,
        exitCode: 1,
        stderr: rbRes.error || "Rollback failed post-restore SHA-256 verification.",
        rollbackReport: rbRes.report,
        appliedChangeSetId: changeSetId,
      };
    }

    return {
      executed: true,
      exitCode: 0,
      stdout: `Rolled back ChangeSet '${changeSetId}' (${rbRes.report.verifiedFiles.length} file(s) restored & SHA-256 verified).`,
      rollbackReport: rbRes.report,
      appliedChangeSetId: changeSetId,
      result: { rolledBackFiles: rbRes.report.verifiedFiles.map((f) => f.filePath) },
      defaultRequirements: [{ type: "ROLLBACK_VERIFIED", target: changeSetId }],
      verifiedValue: changeSetId,
    };
  }

  private async _executePatchRecoveryStrategy(
    input: RealRecoveryExecutionInput,
    remainingMs: number,
  ): Promise<RealRecoveryExecutionOutput> {
    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      return {
        executed: false,
        exitCode: 1,
        stderr: "SECURITY_LOCKDOWN_ACTIVE: Patch modification prohibited during Security Lockdown.",
        reason: "LOCKDOWN",
      };
    }

    if (!input.workspaceRoot && !input.changeSetId) {
      return {
        executed: false,
        stderr: "UNVERIFIED_EXECUTOR: Patch recovery requires an explicit validated workspaceRoot and ChangeSet or unified diff patch.",
        reason: "MISSING_PATCH_CONTEXT",
      };
    }

    let csId = input.changeSetId;
    const existingCs = csId ? changeSetManager.getChangeSet(csId) : undefined;
    const wsCheck = this._resolveSafeWorkspace(input.workspaceRoot || existingCs?.workspaceRoot);
    if (wsCheck.ok === false) {
      return { executed: true, exitCode: 1, stderr: wsCheck.error, reason: "WORKSPACE_BOUNDARY_DENIED" };
    }

    let cs = existingCs;
    if (!cs) {
      const patchText = typeof input.patch === "string" ? input.patch : "";
      if (!patchText.trim()) {
        return {
          executed: false,
          stderr: "UNVERIFIED_EXECUTOR: Concrete unified diff patch is required for patch recovery.",
          reason: "MISSING_PATCH",
        };
      }
      const files =
        Array.isArray(input.changeSetFiles) && input.changeSetFiles.length > 0
          ? input.changeSetFiles
          : Array.isArray(input.targetFiles) && input.targetFiles.length > 0
            ? input.targetFiles
            : input.failure.targetResource
              ? [input.failure.targetResource]
              : [];
      if (files.length === 0) {
        return {
          executed: false,
          stderr: "UNVERIFIED_EXECUTOR: No target files declared for recovery ChangeSet.",
          reason: "MISSING_TARGET_FILES",
        };
      }
      for (const f of files) {
        if (changeSetManager.isProtectedPath(f) || isProtectedSecretPath(f)) {
          return {
            executed: true,
            exitCode: 1,
            stderr: `PROTECTED_PATH_VIOLATION: Target '${f}' is protected and cannot be modified by recovery.`,
          };
        }
        assertWithinWorkspace(f, wsCheck.root);
      }
      cs = changeSetManager.createChangeSet({
        taskId: `recovery_${input.failure.id}`,
        patch: patchText,
        files,
        risk: "HIGH",
        operations: ["file.replaceContent"],
        workspaceRoot: wsCheck.root,
        captureSnapshots: true,
      });
      csId = cs.changeSetId;
    }

    // Never auto-approve ChangeSet: require either an explicit human approval token or prior human approval
    if (cs.executionStatus === "PENDING") {
      if (!input.changeSetApprovalToken) {
        return {
          executed: false,
          exitCode: 1,
          stderr: "APPROVAL_TOKEN_REQUIRED: Pending recovery ChangeSet requires explicit human approval token (cs_tok_...).",
          appliedChangeSetId: cs.changeSetId,
        };
      }
      changeSetManager.approveChangeSet(cs.changeSetId, "USER_EXPLICIT", input.changeSetApprovalToken);
    }

    const tx = changeSetManager.applyApprovedChangeSet(cs.changeSetId, {
      workspaceRoot: wsCheck.root,
    });
    if (!tx.ok) {
      return {
        executed: true,
        exitCode: 1,
        stderr: tx.error || "Atomic recovery patch transaction failed.",
        appliedChangeSetId: cs.changeSetId,
      };
    }

    if (input.signal?.aborted || emergencyStopCoordinator.isActive()) {
      return {
        executed: true,
        exitCode: 1,
        stderr: "ABORTED: Execution aborted/halted immediately after atomic patch application.",
        appliedChangeSetId: cs.changeSetId,
      };
    }

    // Run real post-patch verification checks when configured or auto-detectable
    const checksToRun: EngineeringRunnerKind[] =
      input.checks && input.checks.length > 0
        ? input.checks
        : engineeringRunner.detectProjectRunners(wsCheck.root).hasTypeScript
          ? ["tsc"]
          : [];

    if (checksToRun.length === 0) {
      return {
        executed: true,
        exitCode: 0,
        appliedChangeSetId: cs.changeSetId,
        stdout: `Patch applied atomically to [${tx.modifiedFiles.concat(tx.createdFiles).join(", ")}]. No runner verification configured.`,
      };
    }

    const runnerResults = await engineeringRunner.runSuite(wsCheck.root, checksToRun, {
      targetFiles: input.targetFiles,
      timeoutMs: remainingMs,
      signal: input.signal,
    });
    const allVerified = runnerResults.length > 0 && runnerResults.every((r) => r.executed && r.verified && r.exitCode === 0);
    if (!allVerified) {
      changeSetManager.prepareRollbackProposal(
        cs.changeSetId,
        runnerResults.map((r) => r.summary).join("; ") || "Post-patch verification failed.",
      );
    }

    return {
      executed: runnerResults.some((r) => r.executed),
      exitCode: allVerified ? 0 : 1,
      stdout: runnerResults.map((r) => `[${r.runner}:${r.status}] ${r.summary}`).join("\n"),
      stderr: runnerResults.map((r) => r.stderr).filter(Boolean).join("\n"),
      runnerResults,
      appliedChangeSetId: cs.changeSetId,
      defaultRequirements: checksToRun.some((c) => c === "vitest" || c === "jest" || c === "pytest")
        ? [{ type: "TEST_PASSED", target: wsCheck.root }]
        : [{ type: "BUILD_PASSED", target: wsCheck.root }],
      result: { modifiedFiles: tx.modifiedFiles, createdFiles: tx.createdFiles, runnerResults },
    };
  }

  private async _executeEngineeringRunnerStrategy(
    input: RealRecoveryExecutionInput,
    strategy: string,
    remainingMs: number,
  ): Promise<RealRecoveryExecutionOutput> {
    if (!input.workspaceRoot && !input.failure.context?.workspaceRoot) {
      return {
        executed: false,
        stderr: `UNVERIFIED_EXECUTOR: '${strategy}' requires an explicit workspaceRoot to run controlled verification checks.`,
        reason: "MISSING_WORKSPACE_ROOT",
      };
    }

    const rawRoot = String(input.workspaceRoot || input.failure.context?.workspaceRoot || "");
    const wsCheck = this._resolveSafeWorkspace(rawRoot);
    if (wsCheck.ok === false) {
      return { executed: true, exitCode: 1, stderr: wsCheck.error, reason: "WORKSPACE_BOUNDARY_DENIED" };
    }

    const detected = engineeringRunner.detectProjectRunners(wsCheck.root);
    let checks: EngineeringRunnerKind[] = input.checks ? [...input.checks] : [];

    if (checks.length === 0) {
      if (strategy === "ISOLATE_FAILED_TEST_FILE") {
        const preferred = detected.available.find((r) => r === "vitest" || r === "jest" || r === "pytest");
        if (preferred) checks = [preferred];
      } else {
        const preferred = detected.available.find((r) => r === "tsc" || r === "vitest" || r === "pytest" || r === "build");
        if (preferred) checks = [preferred];
      }
    }

    if (checks.length === 0) {
      return {
        executed: false,
        stderr: `UNVERIFIED_EXECUTOR: No applicable test/build runner detected in '${sanitizeError(wsCheck.root)}'.`,
        reason: "NO_RUNNER_AVAILABLE",
      };
    }

    const targets =
      input.targetFiles && input.targetFiles.length > 0
        ? input.targetFiles
        : strategy === "ISOLATE_FAILED_TEST_FILE" &&
            input.failure.targetResource &&
            input.failure.targetResource !== "target_resource"
          ? [input.failure.targetResource]
          : undefined;

    const results = await engineeringRunner.runSuite(wsCheck.root, checks, {
      targetFiles: targets,
      timeoutMs: remainingMs,
      signal: input.signal,
    });

    const anyExecuted = results.some((r) => r.executed);
    if (!anyExecuted) {
      return {
        executed: false,
        runnerResults: results,
        stderr: results.map((r) => r.summary).join("; ") || "UNVERIFIED: Runner unavailable or unexecuted.",
        reason: "RUNNER_NOT_EXECUTED",
      };
    }

    const hasTestRunner = results.some((r) => ["vitest", "jest", "pytest"].includes(r.runner));
    const hasZeroTests = results.some(
      (r) =>
        ["vitest", "jest", "pytest"].includes(r.runner) &&
        r.executed &&
        r.counts &&
        r.counts.passed === 0 &&
        r.counts.total === 0,
    );
    if (hasZeroTests) {
      return {
        executed: false,
        runnerResults: results,
        stderr: "UNVERIFIED: Zero tests were executed; zero verified tests never implies success.",
        reason: "ZERO_TESTS_EXECUTED",
      };
    }

    const allPassed = results.every((r) => r.executed && r.verified && r.exitCode === 0);
    return {
      executed: true,
      exitCode: allPassed ? 0 : results.find((r) => r.exitCode !== 0)?.exitCode ?? 1,
      stdout: results.map((r) => `[${r.runner}:${r.status}] ${r.summary}`).join("\n"),
      stderr: results.map((r) => r.stderr).filter(Boolean).join("\n"),
      runnerResults: results,
      defaultRequirements: hasTestRunner
        ? [{ type: "TEST_PASSED", target: wsCheck.root }]
        : [{ type: "BUILD_PASSED", target: wsCheck.root }],
      result: results,
    };
  }

  private async _executePackageInspectStrategy(
    input: RealRecoveryExecutionInput,
  ): Promise<RealRecoveryExecutionOutput> {
    const rawRoot =
      input.workspaceRoot ||
      (typeof input.failure.context?.workspaceRoot === "string" ? input.failure.context.workspaceRoot : undefined);
    if (!rawRoot) {
      return {
        executed: false,
        stderr: "UNVERIFIED_EXECUTOR: INSPECT_PACKAGE_MANIFEST requires explicit workspaceRoot.",
      };
    }
    const pkgWsCheck = this._resolveSafeWorkspace(rawRoot);
    if (pkgWsCheck.ok === false) {
      return { executed: true, exitCode: 1, stderr: pkgWsCheck.error };
    }

    const pkgPath = assertWithinWorkspace("package.json", pkgWsCheck.root);
    if (isProtectedSecretPath(pkgPath)) {
      return { executed: true, exitCode: 1, stderr: "PROTECTED_PATH_VIOLATION" };
    }

    if (input.secContext) {
      const dispatchRes = await this._dispatchViaToolOrchestrator(
        "analyzeProject",
        { path: pkgWsCheck.root },
        input.secContext,
      );
      if (!dispatchRes.allowed) {
        return { executed: true, exitCode: 1, stderr: dispatchRes.error };
      }
    }

    if (!fs.existsSync(pkgPath)) {
      return {
        executed: true,
        exitCode: 1,
        stderr: `package.json not found in workspace '${sanitizeError(pkgWsCheck.root)}'.`,
      };
    }

    try {
      const raw = fs.readFileSync(pkgPath, "utf-8");
      const pkg = JSON.parse(raw);
      const deps = Object.keys(pkg.dependencies || {});
      const devDeps = Object.keys(pkg.devDependencies || {});
      const missingTarget =
        input.failure.targetResource &&
        !deps.includes(input.failure.targetResource) &&
        !devDeps.includes(input.failure.targetResource);
      const summary = `Inspected package.json: ${deps.length} dependencies, ${devDeps.length} devDependencies${
        input.failure.targetResource
          ? missingTarget
            ? `; target '${input.failure.targetResource}' missing`
            : `; target '${input.failure.targetResource}' declared`
          : ""
      }.`;
      return {
        executed: true,
        exitCode: missingTarget ? 1 : 0,
        stdout: summary,
        result: { dependencies: deps, devDependencies: devDeps },
        defaultRequirements: [{ type: "FILE_EXISTS", target: pkgPath }],
      };
    } catch (err: any) {
      return {
        executed: true,
        exitCode: 1,
        stderr: sanitizeError(err?.message || "Failed to parse package.json"),
      };
    }
  }

  private async _executeDiscoverExecutableStrategy(
    input: RealRecoveryExecutionInput,
    remainingMs: number,
  ): Promise<RealRecoveryExecutionOutput> {
    const rawTarget = (input.failure.targetResource || "").trim();
    if (!rawTarget || rawTarget === "target_resource" || !SAFE_EXE_PATTERN.test(rawTarget)) {
      return {
        executed: false,
        stderr: "UNVERIFIED_EXECUTOR: Missing or invalid executable identifier for path discovery.",
      };
    }

    const locator = process.platform === "win32" ? "where.exe" : "which";
    const timeoutMs = Math.min(5_000, Math.max(500, remainingMs));

    return new Promise<RealRecoveryExecutionOutput>((resolve) => {
      execFile(
        locator,
        [rawTarget],
        {
          shell: false,
          timeout: timeoutMs,
          signal: input.signal,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const dlpOut = outputDataFirewall.sanitizeResult(stdout || "").sanitized.trim();
          const dlpErr = outputDataFirewall.sanitizeResult(stderr || "").sanitized.trim();

          if (err) {
            resolve({
              executed: true,
              exitCode: typeof (err as any).code === "number" ? (err as any).code : 1,
              stdout: dlpOut,
              stderr: dlpErr || sanitizeError(err.message),
            });
            return;
          }

          const firstMatch = dlpOut.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
          if (!firstMatch || !fs.existsSync(firstMatch)) {
            resolve({
              executed: true,
              exitCode: 1,
              stdout: dlpOut,
              stderr: `Executable '${rawTarget}' not confirmed on disk.`,
            });
            return;
          }

          resolve({
            executed: true,
            exitCode: 0,
            stdout: firstMatch,
            result: firstMatch,
            verifiedValue: firstMatch,
            defaultRequirements: [{ type: "FILE_EXISTS", target: firstMatch }],
          });
        },
      );
    });
  }

  private _executeNormalizePathStrategy(input: RealRecoveryExecutionInput): RealRecoveryExecutionOutput {
    const rawTarget = (input.failure.targetResource || "").trim();
    if (!rawTarget || rawTarget === "target_resource") {
      return { executed: false, stderr: "UNVERIFIED_EXECUTOR: No target path supplied to normalize." };
    }

    const rawRoot = input.workspaceRoot || process.env.SORA_WORKSPACE_DIR || process.cwd();
    const normWsCheck = this._resolveSafeWorkspace(rawRoot);
    if (normWsCheck.ok === false) {
      return { executed: true, exitCode: 1, stderr: normWsCheck.error };
    }

    const cleaned = rawTarget.replace(/[<>:"|?*]/g, "");
    if (changeSetManager.isProtectedPath(cleaned) || isProtectedSecretPath(cleaned)) {
      return { executed: true, exitCode: 1, stderr: `PROTECTED_PATH_VIOLATION: '${cleaned}' is protected.` };
    }

    try {
      const normalizedAbs = assertWithinWorkspace(cleaned, normWsCheck.root);
      const exists = fs.existsSync(normalizedAbs);
      return {
        executed: true,
        exitCode: exists ? 0 : 1,
        stdout: exists ? normalizedAbs : "",
        stderr: exists ? "" : `Normalized path does not exist on disk: ${sanitizeError(normalizedAbs)}`,
        result: normalizedAbs,
        verifiedValue: exists ? normalizedAbs : undefined,
        defaultRequirements: [{ type: "FILE_EXISTS", target: normalizedAbs }],
      };
    } catch (err: any) {
      return {
        executed: true,
        exitCode: 1,
        stderr: sanitizeError(err?.message || "Invalid path"),
      };
    }
  }

  private async _executeToolDispatchStrategy(
    input: RealRecoveryExecutionInput,
  ): Promise<RealRecoveryExecutionOutput> {
    const action = input.candidate.requiredActions[0];
    const dispatchRes = await this._dispatchViaToolOrchestrator(
      action.toolName,
      action.parameters || {},
      input.secContext!,
    );
    return {
      executed: dispatchRes.allowed,
      exitCode: dispatchRes.allowed && !dispatchRes.error ? 0 : 1,
      stdout: dispatchRes.output ? JSON.stringify(dispatchRes.output) : undefined,
      stderr: dispatchRes.error,
      result: dispatchRes.output,
    };
  }

  private async _dispatchViaToolOrchestrator(
    toolName: string,
    args: Record<string, unknown>,
    secContext: SecurityContext,
  ): Promise<{ allowed: boolean; output?: unknown; error?: string }> {
    let captured: any = undefined;
    const captureSession = {
      sendToolResponse: (payload: { functionResponses?: Array<{ response?: { output?: unknown } }> }) => {
        captured = payload?.functionResponses?.[0]?.response?.output;
      },
    } as any;

    await this._toolOrchestrator.dispatch(
      { id: `rec_fc_${Date.now()}`, name: toolName, args } as any,
      captureSession,
      () => {},
      "",
      secContext,
    );

    if (captured && (captured.blocked === true || typeof captured.error === "string")) {
      return {
        allowed: false,
        output: captured,
        error: String(captured.error || "ToolOrchestrator blocked recovery tool execution."),
      };
    }
    return { allowed: true, output: captured };
  }
}

export const realRecoveryExecutor = new RealRecoveryExecutor();
