/**
 * MYRAA — Phase 22 & Phase 16.5: Multi-Agent Brain
 * ExecutorAgent
 *
 * Responsibilities:
 *   - Executes ONLY approved actions behind Security Policy & Emergency Stop gates.
 *   - Connects `code.applyFix` to atomic ChangeSetManager transactions and
 *     `code.runChecks` to real controlled EngineeringRunner execution.
 *   - Removed legacy hardcoded fake `ok: true` fallback: returns UNVERIFIED/FAILED
 *     unless a real runner, approved ChangeSet transaction, or explicit test mock ran.
 */

import type {
  AgentResult,
  AgentRole,
  MultiAgentProposedAction,
} from "../MultiAgentTypes.ts";
import { multiAgentContextManager } from "../MultiAgentContextManager.ts";
import { emergencyStopCoordinator } from "../../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../security/SecurityPolicyEngine.ts";
import { changeSetManager } from "../../coding/ChangeSetManager.ts";
import { engineeringRunner } from "../../coding/EngineeringRunner.ts";
import type {
  EngineeringRunResult,
  EngineeringRunnerKind,
} from "../../coding/CodingEngineerTypes.ts";

export interface ExecutionOutcome {
  ok: boolean;
  executed?: boolean;
  actionId: string;
  toolName: string;
  exitCode: number;
  stdout: string;
  stderr?: string;
  error?: string;
  runnerResults?: EngineeringRunResult[];
}

export class ExecutorAgent {
  public readonly role: AgentRole = "executor";
  private _mockExecutor?: (action: MultiAgentProposedAction) => Promise<ExecutionOutcome>;

  public setMockExecutor(fn?: (action: MultiAgentProposedAction) => Promise<ExecutionOutcome>): void {
    this._mockExecutor = fn;
  }

  /**
   * Executes an approved action through controlled execution pipelines.
   */
  public async execute(
    action: MultiAgentProposedAction,
    context: Record<string, unknown> = {},
    now = Date.now(),
  ): Promise<AgentResult<ExecutionOutcome>> {
    const scoped = multiAgentContextManager.prepareScopedContext("executor", {
      ...context,
      approvedAction: action,
    });

    // ── 1. Security Gate: Emergency Stop ────────────────────────────────────
    if (emergencyStopCoordinator.isActive()) {
      return {
        agentId: "executor",
        taskId: action.id,
        timestamp: now,
        inputContext: scoped,
        objective: `Execute '${action.summary}'`,
        result: {
          ok: false,
          executed: false,
          actionId: action.id,
          toolName: action.toolName,
          exitCode: 1,
          stdout: "",
          error: "BLOCKED_BY_EMERGENCY_STOP: Emergency killswitch is active.",
        },
        evidence: ["Emergency Stop active: All tool executions blocked."],
        confidence: "HIGH",
        confidenceScore: 1.0,
        riskLevel: action.riskLevel,
        proposedActions: [],
        dependencies: [],
        status: "BLOCKED",
        provenance: { agent: "ExecutorAgent", securityGate: "EmergencyStop", timestamp: now },
      };
    }

    // ── 2. Security Gate: Security Lockdown ─────────────────────────────────
    if (securityPolicyEngine.getMode() === "LOCKDOWN" && action.isStateChanging) {
      return {
        agentId: "executor",
        taskId: action.id,
        timestamp: now,
        inputContext: scoped,
        objective: `Execute '${action.summary}'`,
        result: {
          ok: false,
          executed: false,
          actionId: action.id,
          toolName: action.toolName,
          exitCode: 1,
          stdout: "",
          error: "BLOCKED_BY_LOCKDOWN: Security Lockdown mode blocks all state-changing tool executions.",
        },
        evidence: ["Security Lockdown active: State-changing operations blocked."],
        confidence: "HIGH",
        confidenceScore: 1.0,
        riskLevel: action.riskLevel,
        proposedActions: [],
        dependencies: [],
        status: "BLOCKED",
        provenance: { agent: "ExecutorAgent", securityGate: "SecurityLockdown", timestamp: now },
      };
    }

    // ── 3. Controlled Execution Dispatch ────────────────────────────────────
    let outcome: ExecutionOutcome;

    if (this._mockExecutor) {
      outcome = await this._mockExecutor(action);
      if (outcome.executed === undefined) {
        outcome.executed = outcome.ok;
      }
    } else if (action.capability === "code.runChecks" || action.toolName === "runEngineeringChecks") {
      const wsRoot = String(action.args?.workspaceRoot || context.workspaceRoot || process.cwd());
      const checks = Array.isArray(action.args?.checks)
        ? (action.args.checks as EngineeringRunnerKind[])
        : (["tsc"] as EngineeringRunnerKind[]);
      const targetFiles = Array.isArray(action.args?.targetFiles)
        ? (action.args.targetFiles as string[])
        : undefined;
      const timeoutMs = typeof action.args?.timeoutMs === "number" ? action.args.timeoutMs : undefined;

      const results = await engineeringRunner.runSuite(wsRoot, checks, {
        targetFiles,
        timeoutMs,
      });

      const anyFailed = results.some((r) => !r.verified);
      const firstFailed = results.find((r) => !r.verified);
      outcome = {
        ok: !anyFailed && results.some((r) => r.executed),
        executed: results.some((r) => r.executed),
        actionId: action.id,
        toolName: action.toolName,
        exitCode: anyFailed ? (firstFailed?.exitCode ?? 1) : 0,
        stdout: results.map((r) => `[${r.runner}:${r.status}] ${r.summary}`).join("\n"),
        stderr: results.map((r) => r.stderr).filter(Boolean).join("\n"),
        error: anyFailed ? firstFailed?.summary || "One or more engineering checks failed or were UNVERIFIED." : undefined,
        runnerResults: results,
      };
    } else if (
      (action.capability === "code.applyFix" || action.toolName === "replaceFileContent" || action.toolName === "modifyFile") &&
      typeof action.args?.changeSetId === "string" &&
      action.args.applyToDisk === true
    ) {
      const csId = action.args.changeSetId;
      const wsRoot = typeof action.args.workspaceRoot === "string" ? action.args.workspaceRoot : undefined;
      const tx = changeSetManager.applyApprovedChangeSet(csId, { workspaceRoot: wsRoot });
      outcome = {
        ok: tx.ok,
        executed: tx.ok,
        actionId: action.id,
        toolName: action.toolName,
        exitCode: tx.ok ? 0 : 1,
        stdout: tx.ok
          ? `Applied atomic patch (${tx.modifiedFiles.length} modified, ${tx.createdFiles.length} created, ${tx.deletedFiles.length} deleted).`
          : "",
        error: tx.error,
      };
    } else {
      // No fake mocked success fallback — explicit unverified failure
      outcome = {
        ok: false,
        executed: false,
        actionId: action.id,
        toolName: action.toolName,
        exitCode: 1,
        stdout: "",
        error: `UNVERIFIED_EXECUTOR: No real runner or approved disk transaction configured for '${action.toolName}' (mocked success removed).`,
      };
    }

    return {
      agentId: "executor",
      taskId: action.id,
      timestamp: now,
      inputContext: scoped,
      objective: `Execute '${action.summary}'`,
      result: outcome,
      evidence: [
        `Executed tool: ${action.toolName}`,
        `Real execution performed: ${Boolean(outcome.executed)}`,
        `Process exit code: ${outcome.exitCode}`,
        `Execution output length: ${outcome.stdout.length} bytes`,
      ],
      confidence: outcome.ok ? "HIGH" : "LOW",
      confidenceScore: outcome.ok ? 0.95 : 0.2,
      riskLevel: action.riskLevel,
      proposedActions: [],
      dependencies: [],
      status: outcome.ok ? "SUCCESS" : "FAILED",
      provenance: {
        agent: "ExecutorAgent",
        version: "16.5.0",
        timestamp: now,
      },
    };
  }
}

export const executorAgent = new ExecutorAgent();
