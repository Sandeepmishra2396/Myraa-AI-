/**
 * MYRAA — Phase 22: Multi-Agent Brain
 * MultiAgentSecurityGate
 *
 * Authoritative security gate sitting ABOVE all agents:
 *   - Security is NOT an agent.
 *   - Agents cannot self-authorize or treat another agent's approval as security clearance.
 *   - Emergency Stop halts all execution immediately.
 *   - Security Lockdown blocks any state-changing operations.
 *   - Enforces user approval requirements for state-changing plans.
 */

import type { MultiAgentExecutionPlan, MultiAgentProposedAction } from "./MultiAgentTypes.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";

export interface SecurityGateCheckResult {
  authorized: boolean;
  status: "AUTHORIZED" | "BLOCKED" | "AWAITING_USER_APPROVAL";
  reason: string;
}

export interface MultiAgentSecurityAuthOptions {
  confirmationToken?: string;
  sessionId?: string;
  identityId?: string;
  /** Ignored as authorization — retained only for type compatibility with legacy callers. */
  userApprovalGranted?: boolean;
}

export class MultiAgentSecurityGate {
  /**
   * Evaluates security policy before executing an action or multi-agent plan.
   * Never trusts boolean `userApprovalGranted: true`; requires a valid cryptographic
   * `sora_conf_` confirmation token for state-changing actions.
   */
  public evaluateAuthorization(
    plan: MultiAgentExecutionPlan,
    action?: MultiAgentProposedAction,
    approvalOrOptions: boolean | MultiAgentSecurityAuthOptions = false
  ): SecurityGateCheckResult {
    // ── 1. Emergency Stop Check ─────────────────────────────────────────────
    if (emergencyStopCoordinator.isActive()) {
      return {
        authorized: false,
        status: "BLOCKED",
        reason: "EMERGENCY_STOP_ACTIVE: All multi-agent execution is halted by emergency killswitch.",
      };
    }

    // ── 2. Security Lockdown Check ──────────────────────────────────────────
    const isStateChanging = action ? action.isStateChanging : plan.subtasks.some((s) => s.isStateChanging);
    if (securityPolicyEngine.getMode() === "LOCKDOWN" && isStateChanging) {
      return {
        authorized: false,
        status: "BLOCKED",
        reason: "SECURITY_LOCKDOWN_ACTIVE: State-changing operations are strictly blocked under Lockdown mode.",
      };
    }

    // ── 3. Protected Path Boundaries ────────────────────────────────────────
    if (action && action.args?.filePath) {
      const filePath = String(action.args.filePath).toLowerCase();
      if (
        filePath.includes(".env") ||
        filePath.includes(".git") ||
        filePath.includes("id_rsa") ||
        filePath.includes("windows/system32")
      ) {
        return {
          authorized: false,
          status: "BLOCKED",
          reason: `PROTECTED_PATH_VIOLATION: Direct modification of '${action.args.filePath}' is forbidden.`,
        };
      }
    }

    // ── 4. Cryptographic Out-of-Band User Approval for State Changes ────────
    if (isStateChanging) {
      const opts: MultiAgentSecurityAuthOptions =
        typeof approvalOrOptions === "object" && approvalOrOptions !== null
          ? approvalOrOptions
          : { userApprovalGranted: Boolean(approvalOrOptions) };
      const token = typeof opts.confirmationToken === "string" ? opts.confirmationToken.trim() : "";

      if (!token) {
        return {
          authorized: false,
          status: "AWAITING_USER_APPROVAL",
          reason:
            "APPROVAL_TOKEN_REQUIRED: State-changing operations require a verified cryptographic sora_conf_ confirmation token (boolean userApprovalGranted is not trusted).",
        };
      }

      if (!token.startsWith("sora_conf_")) {
        return {
          authorized: false,
          status: "BLOCKED",
          reason: "INVALID_CONFIRMATION_TOKEN: Multi-agent state-changing approval must be a cryptographic sora_conf_ token.",
        };
      }

      const verifyRes = securityPolicyEngine.verifyAndConsumeConfirmation(
        token,
        "multiagent_execute",
        { goal: plan.goal, toolName: action?.toolName || "multiagent_execute", filePath: action?.args?.filePath },
        opts.sessionId,
        {
          requireSessionMatch: Boolean(opts.sessionId),
          expectedIdentityId: opts.identityId,
        },
      );
      if (!verifyRes.valid) {
        return {
          authorized: false,
          status: "BLOCKED",
          reason: verifyRes.reason || "CONFIRMATION_INVALID: Multi-agent confirmation token verification failed.",
        };
      }
    }

    return {
      authorized: true,
      status: "AUTHORIZED",
      reason: "All security invariants and risk evaluations verified.",
    };
  }
}

export const multiAgentSecurityGate = new MultiAgentSecurityGate();
