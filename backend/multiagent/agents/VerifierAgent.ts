/**
 * MYRAA — Phase 22 & Phase 16.5: Multi-Agent Brain
 * VerifierAgent
 *
 * Responsibilities:
 *   - Verifies actual execution outcomes strictly against exit codes and parsed
 *     test/build/lint telemetry (never trusting prose assertions alone).
 *   - Reports unexecuted checks strictly as `UNVERIFIED`.
 *   - Detects partial failures, skipped/0-test runs, timeouts, and cancellations.
 *   - INVARIANT: Core Principle 8: "Never claim success without evidence."
 */

import type { AgentResult, AgentRole } from "../MultiAgentTypes.ts";
import { multiAgentContextManager } from "../MultiAgentContextManager.ts";
import { intelligenceActionVerifier } from "../../intelligence/ActionVerifier.ts";
import type {
  EngineeringCheckStatus,
  EngineeringRunResult,
} from "../../coding/CodingEngineerTypes.ts";

export interface VerificationReport {
  verified: boolean;
  status: EngineeringCheckStatus;
  expectedOutcome: string;
  actualOutcome: string;
  exitCode: number;
  partialFailureDetected: boolean;
  objectiveEvidence: string[];
  checkResults?: EngineeringRunResult[];
}

export class VerifierAgent {
  public readonly role: AgentRole = "verifier";

  /**
   * Verifies an executed task against its expected outcome and real runner telemetry.
   */
  public async verify(
    expectedOutcome: string,
    executionResult: {
      ok: boolean;
      executed?: boolean;
      stdout?: string;
      stderr?: string;
      exitCode?: number;
      error?: string;
      runnerResults?: EngineeringRunResult[];
    },
    context: Record<string, unknown> = {},
    now = Date.now(),
  ): Promise<AgentResult<VerificationReport>> {
    const runnerResults =
      executionResult.runnerResults ??
      (Array.isArray(context.runnerResults)
        ? (context.runnerResults as EngineeringRunResult[])
        : undefined);

    const scoped = multiAgentContextManager.prepareScopedContext("verifier", {
      ...context,
      expectedOutcome,
      actualOutput: executionResult.stdout || executionResult.stderr,
      exitCode: executionResult.exitCode,
      runnerCount: runnerResults?.length ?? 0,
    });

    const objectiveEvidence: string[] = [];

    // ── Path A: Structured Runner Verification (Phase 16.5) ──────────────────
    if (runnerResults !== undefined) {
      if (runnerResults.length === 0) {
        const msg = "UNVERIFIED: No verification checks were executed.";
        objectiveEvidence.push(msg);
        const report: VerificationReport = {
          verified: false,
          status: "UNVERIFIED",
          expectedOutcome,
          actualOutcome: msg,
          exitCode: executionResult.exitCode ?? 1,
          partialFailureDetected: true,
          objectiveEvidence,
          checkResults: [],
        };
        return this._buildResult(scoped, expectedOutcome, report, now);
      }

      let allVerified = true;
      let anyExecuted = false;
      let anyTimeout = false;
      let anyCancelled = false;
      let anyBlocked = false;
      let anyUnverified = false;
      let firstNonZeroExit = 0;

      for (const r of runnerResults) {
        if (r.executed) anyExecuted = true;
        if (r.timedOut || r.status === "TIMEOUT") anyTimeout = true;
        if (r.cancelled || r.status === "CANCELLED") anyCancelled = true;
        if (r.status === "BLOCKED") anyBlocked = true;
        if (r.status === "UNVERIFIED") anyUnverified = true;

        if (!r.verified) {
          allVerified = false;
          if (firstNonZeroExit === 0 && typeof r.exitCode === "number" && r.exitCode !== 0) {
            firstNonZeroExit = r.exitCode;
          }
        }

        const countsText = r.counts
          ? ` (passed=${r.counts.passed ?? 0}, failed=${r.counts.failed ?? 0}, skipped=${r.counts.skipped ?? 0})`
          : "";
        objectiveEvidence.push(
          `[${r.runner}] status=${r.status}, executed=${r.executed}, exitCode=${r.exitCode ?? "null"}, duration=${r.durationMs}ms${countsText}`,
        );
        if (r.diagnostics.length > 0) {
          objectiveEvidence.push(
            `[${r.runner}] first diagnostic: ${r.diagnostics[0].filePath || ""}${r.diagnostics[0].line ? `:${r.diagnostics[0].line}` : ""} ${r.diagnostics[0].message}`.trim(),
          );
        }
      }

      const verified = Boolean(executionResult.ok && allVerified && anyExecuted);
      let status: EngineeringCheckStatus = "PASSED";
      if (!verified) {
        if (anyBlocked) status = "BLOCKED";
        else if (anyTimeout) status = "TIMEOUT";
        else if (anyCancelled) status = "CANCELLED";
        else if (!anyExecuted || (anyUnverified && !runnerResults.some((r) => r.status === "FAILED"))) {
          status = "UNVERIFIED";
        } else {
          status = "FAILED";
        }
      }

      const exitCode = verified ? 0 : (firstNonZeroExit || executionResult.exitCode || 1);
      const report: VerificationReport = {
        verified,
        status,
        expectedOutcome,
        actualOutcome: verified
          ? `All ${runnerResults.length} executed check(s) passed with verified exit code 0.`
          : executionResult.error || `Verification ${status}: check results did not pass all assertions.`,
        exitCode,
        partialFailureDetected: !verified || anyUnverified,
        objectiveEvidence,
        checkResults: runnerResults,
      };
      return this._buildResult(scoped, expectedOutcome, report, now);
    }

    // ── Path B: Direct Process / Command Output Verification ────────────────
    if (executionResult.executed === false) {
      const msg = executionResult.error || "UNVERIFIED: No real command or test runner was executed.";
      objectiveEvidence.push(msg);
      const report: VerificationReport = {
        verified: false,
        status: "UNVERIFIED",
        expectedOutcome,
        actualOutcome: msg,
        exitCode: executionResult.exitCode ?? 1,
        partialFailureDetected: true,
        objectiveEvidence,
      };
      return this._buildResult(scoped, expectedOutcome, report, now);
    }

    const exitCode = executionResult.exitCode ?? (executionResult.ok ? 0 : 1);
    const stdout = (executionResult.stdout || "").trim();
    const stderr = (executionResult.stderr || "").trim();

    const shellVerif = intelligenceActionVerifier.verifyShellCommand("verifier_check", {
      ok: executionResult.ok,
      exitCode,
      stdout,
      stderr,
      error: executionResult.error,
    });

    objectiveEvidence.push(
      `Exit code: ${shellVerif.exitCode}`,
      `Verified by ActionVerifier: ${shellVerif.verified}`,
    );

    if (stdout) {
      objectiveEvidence.push(`Observed stdout snippet: ${stdout.slice(0, 150)}`);
    }
    if (stderr) {
      objectiveEvidence.push(`Observed stderr snippet: ${stderr.slice(0, 150)}`);
    }

    const partialFailureDetected =
      exitCode === 0 && (/warning:|partial failure|skipped/i.test(stdout) || Boolean(stderr));
    const verified = shellVerif.verified;

    const report: VerificationReport = {
      verified,
      status: verified ? "PASSED" : "FAILED",
      expectedOutcome,
      actualOutcome: verified
        ? "Outcome achieved with verified exit code 0"
        : executionResult.error || "Outcome failed verification",
      exitCode,
      partialFailureDetected,
      objectiveEvidence,
    };

    return this._buildResult(scoped, expectedOutcome, report, now);
  }

  private _buildResult(
    scoped: Record<string, unknown>,
    expectedOutcome: string,
    report: VerificationReport,
    now: number,
  ): AgentResult<VerificationReport> {
    return {
      agentId: "verifier",
      taskId: `verif_${now}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: now,
      inputContext: scoped,
      objective: `Verify actual execution outcome against '${expectedOutcome}'`,
      result: report,
      evidence: report.objectiveEvidence,
      confidence: report.verified ? "HIGH" : "LOW",
      confidenceScore: report.verified ? 0.98 : 0.2,
      riskLevel: "LOW",
      proposedActions: [],
      dependencies: [],
      status: report.verified ? "SUCCESS" : "FAILED",
      provenance: {
        agent: "VerifierAgent",
        version: "16.5.0",
        timestamp: now,
      },
      error: report.verified ? undefined : report.actualOutcome,
    };
  }
}

export const verifierAgent = new VerifierAgent();
