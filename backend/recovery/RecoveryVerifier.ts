/**
 * MYRAA — Phase 25: Self-Correction & Failure Recovery Engine
 * RecoveryVerifier
 *
 * Enforces Core Principle 8: "Never claim success without evidence."
 * Verifies actual post-recovery state rather than blindly trusting exit codes.
 * Distinguishes SUCCESS, PARTIAL_SUCCESS, FAILED, BLOCKED, CANCELLED, and UNVERIFIED.
 */

import * as fs from "fs";
import * as path from "path";
import type { EngineeringRunResult, RollbackReport } from "../coding/CodingEngineerTypes.ts";
import type {
  RecoveryStatus,
  VerificationEvidence,
  VerificationRequirement,
} from "./SelfCorrectionTypes.ts";

export interface VerificationEvaluation {
  status: RecoveryStatus;
  verified: boolean;
  evidence: VerificationEvidence[];
  explanation: string;
}

export class RecoveryVerifier {
  /**
   * Verifies an operation outcome against explicit verification requirements.
   */
  public verify(params: {
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    executed?: boolean;
    runnerResults?: EngineeringRunResult[];
    rollbackReport?: RollbackReport;
    workspaceRoot?: string;
    requirements?: VerificationRequirement[];
    expectedStateCheck?: () => Promise<boolean> | boolean;
    processRunningCheck?: (target: string) => boolean;
  }): VerificationEvaluation {
    const evidenceList: VerificationEvidence[] = [];
    const exitCode = params.exitCode;
    const requirements = params.requirements || [];

    if (params.executed === false) {
      evidenceList.push({
        verified: false,
        checkType: "EXECUTION_STATUS",
        observedValue: "NOT_EXECUTED",
        expectedValue: "EXECUTED",
        timestamp: Date.now(),
        failureReason: "UNVERIFIED_EXECUTOR: Recovery action did not execute.",
      });
      return {
        status: "UNVERIFIED",
        verified: false,
        evidence: evidenceList,
        explanation: "UNVERIFIED_EXECUTOR: Recovery action did not execute; no state changes verified.",
      };
    }

    // ── 1. Check Exit Code ──────────────────────────────────────────────────
    const exitCodeOk = typeof exitCode === "number" ? exitCode === 0 : true;
    evidenceList.push({
      verified: exitCodeOk,
      checkType: "EXIT_CODE",
      observedValue: exitCode ?? "N/A",
      expectedValue: 0,
      timestamp: Date.now(),
      failureReason: exitCodeOk ? undefined : `Non-zero exit code: ${exitCode}`,
    });

    // If exit code itself failed, status is FAILED
    if (!exitCodeOk) {
      return {
        status: "FAILED",
        verified: false,
        evidence: evidenceList,
        explanation: `Execution failed with exit code ${exitCode}.`,
      };
    }

    // ── 2. Check Specific Requirements (Process, File, Tests, Build, Rollback)
    let allRequirementsMet = true;
    let anyRequirementMet = false;
    let hasUnverifiedRunnerOrState = false;
    let hasHardFailure = false;

    for (const req of requirements) {
      if (req.type === "EXIT_CODE_ZERO") {
        const ok = typeof exitCode === "number" && exitCode === 0;
        evidenceList.push({
          verified: ok,
          checkType: "EXIT_CODE_ZERO",
          observedValue: exitCode ?? "MISSING",
          expectedValue: 0,
          timestamp: Date.now(),
          failureReason: ok ? undefined : "Missing or non-zero exit code.",
        });
        if (ok) anyRequirementMet = true;
        else {
          allRequirementsMet = false;
          if (typeof exitCode !== "number") hasUnverifiedRunnerOrState = true;
          else hasHardFailure = true;
        }
      } else if (req.type === "FILE_EXISTS") {
        const resolved = req.target && params.workspaceRoot && !path.isAbsolute(req.target)
          ? path.resolve(params.workspaceRoot, req.target)
          : req.target;
        const fileExists = Boolean(resolved && fs.existsSync(resolved));
        evidenceList.push({
          verified: fileExists,
          checkType: "FILE_EXISTS",
          observedValue: fileExists,
          expectedValue: true,
          evidenceSnippet: req.target,
          timestamp: Date.now(),
          failureReason: fileExists ? undefined : `File does not exist: ${req.target}`,
        });
        if (fileExists) anyRequirementMet = true;
        else {
          allRequirementsMet = false;
          hasHardFailure = true;
        }
      } else if (req.type === "PROCESS_RUNNING") {
        const running = params.processRunningCheck ? params.processRunningCheck(req.target) : false;
        evidenceList.push({
          verified: running,
          checkType: "PROCESS_RUNNING",
          observedValue: running,
          expectedValue: true,
          evidenceSnippet: req.target,
          timestamp: Date.now(),
          failureReason: running ? undefined : `Expected process '${req.target}' is not running.`,
        });
        if (running) anyRequirementMet = true;
        else {
          allRequirementsMet = false;
          hasHardFailure = true;
        }
      } else if (req.type === "TEST_PASSED") {
        const runners = params.runnerResults;
        if (Array.isArray(runners)) {
          const testRuns = runners.filter((r) => ["vitest", "jest", "pytest"].includes(r.runner));
          const executedRuns = testRuns.filter((r) => r.executed);
          const hasZeroCountRun = executedRuns.some(
            (r) => r.counts && r.counts.passed === 0 && r.counts.total === 0,
          );
          if (testRuns.length === 0 || executedRuns.length === 0 || hasZeroCountRun) {
            evidenceList.push({
              verified: false,
              checkType: "TEST_PASSED",
              observedValue: testRuns.length === 0 ? "NO_TEST_RUNNER" : executedRuns.length === 0 ? "NOT_EXECUTED" : "ZERO_TESTS_RUN",
              expectedValue: "EXECUTED_NONZERO_PASSED_TESTS",
              timestamp: Date.now(),
              failureReason:
                testRuns.length === 0
                  ? "UNVERIFIED: No test runner was invoked."
                  : hasZeroCountRun
                    ? "UNVERIFIED: Zero tests ran; zero verified tests never implies success."
                    : "UNVERIFIED: Applicable test runner is not available or did not execute.",
            });
            allRequirementsMet = false;
            hasUnverifiedRunnerOrState = true;
          } else {
            const passed = executedRuns.every((r) => r.verified && r.exitCode === 0);
            evidenceList.push({
              verified: passed,
              checkType: "TEST_PASSED",
              observedValue: executedRuns.map((r) => `${r.runner}:${r.status}`).join(", "),
              expectedValue: "PASSED",
              timestamp: Date.now(),
              failureReason: passed ? undefined : "One or more test suites failed.",
            });
            if (passed) anyRequirementMet = true;
            else {
              allRequirementsMet = false;
              hasHardFailure = true;
            }
          }
        } else {
          const passed =
            !(params.stderr || "").includes("FAIL") &&
            !(params.stdout || "").includes("FAIL") &&
            Boolean((params.stdout || "").trim());
          evidenceList.push({
            verified: passed,
            checkType: "TEST_PASSED",
            observedValue: passed,
            expectedValue: true,
            timestamp: Date.now(),
            failureReason: passed ? undefined : "Missing or failing test output evidence.",
          });
          if (passed) anyRequirementMet = true;
          else {
            allRequirementsMet = false;
            hasHardFailure = true;
          }
        }
      } else if (req.type === "BUILD_PASSED") {
        const runners = params.runnerResults || [];
        const buildRuns = runners.filter((r) => ["tsc", "build", "eslint", "ruff"].includes(r.runner));
        const executedRuns = buildRuns.filter((r) => r.executed);
        if (executedRuns.length === 0) {
          evidenceList.push({
            verified: false,
            checkType: "BUILD_PASSED",
            observedValue: "NO_EXECUTED_BUILD_RUNNER",
            expectedValue: "PASSED",
            timestamp: Date.now(),
            failureReason: "UNVERIFIED: Build/typecheck runner did not execute.",
          });
          allRequirementsMet = false;
          hasUnverifiedRunnerOrState = true;
        } else {
          const passed = executedRuns.every((r) => r.verified && r.exitCode === 0);
          evidenceList.push({
            verified: passed,
            checkType: "BUILD_PASSED",
            observedValue: executedRuns.map((r) => `${r.runner}:${r.status}`).join(", "),
            expectedValue: "PASSED",
            timestamp: Date.now(),
            failureReason: passed ? undefined : "Build/compiler check failed.",
          });
          if (passed) anyRequirementMet = true;
          else {
            allRequirementsMet = false;
            hasHardFailure = true;
          }
        }
      } else if (req.type === "ROLLBACK_VERIFIED") {
        const rb = params.rollbackReport;
        const diskAllOk = Boolean(
          rb &&
            rb.verifiedFiles.length > 0 &&
            rb.verifiedFiles.every((f) => {
              if (!f.restored) return false;
              if (!params.workspaceRoot) return true;
              const abs = path.resolve(params.workspaceRoot, f.filePath);
              return f.operation === "create" ? !fs.existsSync(abs) : fs.existsSync(abs);
            }),
        );
        evidenceList.push({
          verified: diskAllOk,
          checkType: "ROLLBACK_VERIFIED",
          observedValue: rb ? `${rb.verifiedFiles.length} file(s), verified=${diskAllOk}` : "NO_ROLLBACK_REPORT",
          expectedValue: "RESTORED_AND_HASH_VERIFIED",
          timestamp: Date.now(),
          failureReason: diskAllOk ? undefined : "Rollback snapshot/postcondition verification failed.",
        });
        if (diskAllOk) anyRequirementMet = true;
        else {
          allRequirementsMet = false;
          hasHardFailure = true;
        }
      }
    }

    // Custom state check if provided
    if (params.expectedStateCheck) {
      const statePassed = Boolean(params.expectedStateCheck());
      evidenceList.push({
        verified: statePassed,
        checkType: "CUSTOM_STATE_CHECK",
        observedValue: statePassed,
        expectedValue: true,
        timestamp: Date.now(),
        failureReason: statePassed ? undefined : "Custom post-condition verification check failed.",
      });
      if (statePassed) anyRequirementMet = true;
      else {
        allRequirementsMet = false;
        hasHardFailure = true;
      }
    }

    // ── 3. Evaluate Verification Status ──────────────────────────────────────
    // If no explicit state checks were defined, exitCode 0 is UNVERIFIED (never blindly SUCCESS)
    if (requirements.length === 0 && !params.expectedStateCheck) {
      return {
        status: "UNVERIFIED",
        verified: false,
        evidence: evidenceList,
        explanation: "Command completed with exit code 0, but no post-state verification requirements were provided.",
      };
    }

    if (allRequirementsMet && !hasUnverifiedRunnerOrState && !hasHardFailure) {
      return {
        status: "SUCCESS",
        verified: true,
        evidence: evidenceList,
        explanation: "All post-recovery verification requirements verified successfully with evidence.",
      };
    }

    if (hasUnverifiedRunnerOrState && !hasHardFailure) {
      return {
        status: "UNVERIFIED",
        verified: false,
        evidence: evidenceList,
        explanation: "UNVERIFIED: Required test/build/rollback verification runner was unavailable or executed zero checks.",
      };
    }

    if (anyRequirementMet) {
      return {
        status: "PARTIAL_SUCCESS",
        verified: false,
        evidence: evidenceList,
        explanation: "Some verification requirements passed, but one or more expected conditions failed.",
      };
    }

    return {
      status: "FAILED",
      verified: false,
      evidence: evidenceList,
      explanation: "All post-recovery state verification requirements failed.",
    };
  }
}

export const recoveryVerifier = new RecoveryVerifier();
