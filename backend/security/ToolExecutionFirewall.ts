/**
 * MYRAA — ToolExecutionFirewall (Phase 10A)
 *
 * Enforces the mandatory security pipeline between MYRAA AI and all 129 tools:
 *
 *   AI/User Request
 *          │
 *          ▼
 *    Policy Engine
 *          │
 *          ▼
 *    Risk Analysis (LOW / MEDIUM / HIGH / CRITICAL)
 *          │
 *          ▼
 *   Permission Check (Role-based access)
 *          │
 *          ▼
 *  Argument Validation (Path boundaries, SSRF, dangerous shell tokens)
 *          │
 *          ▼
 *   [Confirmation Gate] (HIGH/CRITICAL requires cryptographic token)
 *          │
 *          ▼
 *    Tool Execution
 *          │
 *          ▼
 *  Result Validation (DLP & Secret Redaction)
 *          │
 *          ▼
 *     Audit Record
 */

import type { SecurityContext, PolicyDecision } from "./SecurityTypes.ts";
import { securityPolicyEngine } from "./SecurityPolicyEngine.ts";
import { outputDataFirewall } from "./OutputDataFirewall.ts";
import { securityAuditLogger } from "./SecurityAuditLogger.ts";
import { contentSanitizer } from "./ContentSanitizer.ts";

export interface GuardedExecutionResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: string;
  requiresLocationGrant?: boolean;
  targetPath?: string;
  decision: PolicyDecision;
  blocked?: boolean;
  requiresConfirmation?: boolean;
  confirmationToken?: string;
}

export function sanitizePayloadForPromptInjection<T>(
  value: T,
  source: string,
  identifier?: string,
  seen = new WeakSet<object>(),
): T {
  if (typeof value === "string") {
    return contentSanitizer.scanForPromptInjection(value, { source, identifier }).sanitizedText as unknown as T;
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    return value.map((item) =>
      sanitizePayloadForPromptInjection(item, source, identifier, seen),
    ) as unknown as T;
  }

  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return value;
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizePayloadForPromptInjection(v, source, identifier, seen);
    }
    return out as T;
  }

  return value;
}

export class ToolExecutionFirewall {
  /**
   * Execute a tool through the deterministic security pipeline.
   */
  async executeGuardedTool(
    toolName: string,
    args: Record<string, unknown>,
    context: SecurityContext,
    executor: () => Promise<unknown>,
    confirmationToken?: string,
  ): Promise<GuardedExecutionResult> {
    // ── 1. Policy Engine Evaluation (Risk, Role Permission, Argument Validation) ──
    const decision = await securityPolicyEngine.evaluateRequest(
      toolName,
      args,
      context,
      confirmationToken,
    );

    // If decision is NOT allowed (BLOCK or REQUIRE_CONFIRMATION), halt immediately!
    if (!decision.allowed) {
      if (decision.decision === "REQUIRE_CONFIRMATION" || decision.decision === "CONFIRMATION_REQUIRED") {
        return {
          ok: false,
          error: decision.reason,
          decision,
          blocked: true,
          requiresConfirmation: true,
          confirmationToken: decision.confirmationToken,
        };
      }

      return {
        ok: false,
        error: decision.reason,
        ...(decision.code ? { code: decision.code } : {}),
        ...(decision.requiresLocationGrant ? { requiresLocationGrant: true } : {}),
        ...(decision.targetPath ? { targetPath: decision.targetPath } : {}),
        decision,
        blocked: true,
        requiresConfirmation: false,
      };
    }

    // ── 2. Tool Execution ────────────────────────────────────────────────
    let rawResult: unknown;
    try {
      rawResult = await executor();
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      const isSecurityError = /SSRF_VIOLATION|PATH_TRAVERSAL|SECURITY_LOCKDOWN|CRITICAL_SECURITY_BLOCK|PROTECTED_SYSTEM_LOCATION|PROTECTED_SECRET_PATH/i.test(
        errMsg,
      );
      securityAuditLogger.logEvent({
        eventType: isSecurityError ? "ARGUMENT_VIOLATION" : "TOOL_BLOCKED",
        actor: {
          identityId: context.identityId,
          role: context.role,
          ipAddress: context.ipAddress,
          sessionId: context.sessionId,
        },
        target: { toolName },
        decision: "BLOCK",
        reason: isSecurityError
          ? errMsg
          : `Operational tool failure (non-security): ${errMsg}`,
        riskLevel: isSecurityError ? decision.risk.level : "LOW",
      });

      return {
        ok: false,
        error: errMsg,
        decision,
      };
    }

    // ── 3. Result Validation & DLP ───────────────────────────────────────
    const { sanitized } = outputDataFirewall.sanitizeResult(rawResult, {
      toolName,
      sessionId: context.sessionId,
      ipAddress: context.ipAddress,
    });

    // ── 4. Recursive Prompt Injection Scan & Defanging ──────────────────
    const finalResult = sanitizePayloadForPromptInjection(sanitized, "tool_result", toolName);

    return {
      ok: true,
      result: finalResult,
      decision,
    };
  }
}

export const toolExecutionFirewall = new ToolExecutionFirewall();
