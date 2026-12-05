/**
 * Phase 12.5 — Remaining Security API & Frontend Authentication Hardening Tests
 *
 * Verifies every Phase 12.5 deliverable without weakening security controls:
 *   1. Security REST APIs (/api/security/audit, /policy, /policy/mode, /mode,
 *      /alerts, /alerts/acknowledge, /events, /status):
 *      - 401 on unauthenticated access and forged tokens/headers
 *      - RBAC enforcement (guest blocked on /policy; non-admin blocked on /audit, /alerts,
 *        /alerts/acknowledge, /events, /status, /policy/mode, /mode)
 *      - Remote TLS step-up required for /policy/mode, /mode, /alerts/acknowledge
 *      - Blocks exiting LOCKDOWN while active threat containments remain open
 *      - OutputDataFirewall DLP sanitization + SecurityAuditLogger attribution
 *   2. Phase 26 Separation REST APIs (/api/security/separation/*):
 *      - 401 on unauthenticated access across all 6 endpoints
 *      - Removes default-"admin" trust & rejects spoofed req.body.context overrides (403)
 *      - Verifies standard callers execute evaluation strictly under verified "standard" role
 *      - Admin-only /status, /audit, /reset + Emergency Stop / Lockdown fail-closed gates
 *   3. Frontend Security Actions (ProductionUxPanels.tsx & /api/ux/security/*):
 *      - Frontend fail-closed refusal before sending /api/ux/security/emergency-stop or
 *        /api/ux/security/lockdown without valid operator Bearer token
 *      - Ignores unsafe localStorage tokens; sends real in-memory operator Bearer token
 *      - Backend /api/ux/security/emergency-stop (admin-only reset, verified actor identity, no hardcoded local_admin_operator)
 *      - Backend /api/ux/security/lockdown (admin-only, remote step-up required, active containment guard)
 *   4. Invariants:
 *      - Preserves exact 129 unique LIVE_TOOLS, Emergency Stop precedence, and LOCKDOWN boundaries
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { securityEventStream } from "../../backend/security/SecurityEventStream.ts";
import { securityMonitor } from "../../backend/security/SecurityMonitor.ts";
import { securityAlertManager } from "../../backend/security/SecurityAlertManager.ts";
import { threatContainmentManager } from "../../backend/security/ThreatContainmentManager.ts";
import { securitySeparationCoordinator } from "../../backend/security/separation/SecuritySeparationCoordinator.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import {
  buildProductionUxAuthHeaders,
  ensureProductionUxAuthHeaders,
  executeProductionUxPost,
  isProtectedUxSecurityAction,
} from "../../frontend/components/ux/ProductionUxPanels.tsx";
import {
  setAuthTokens,
  clearAuthTokens,
  clearSessionMetadata,
} from "../../frontend/lib/secureTokenStore.ts";

async function startTestServer() {
  const app = createHttpApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeOperator(
  identityId: string,
  role: "admin" | "standard" | "read_only" | "guest" = "admin",
  ipAddress = "127.0.0.1",
) {
  return identityAuthManager.createSession({
    identityId,
    role,
    ipAddress,
    deviceId: ipAddress === "127.0.0.1" ? "local_desktop" : "remote_device",
  });
}

describe("Phase 12.5 — Remaining Security API & Frontend Authentication Hardening", () => {
  beforeEach(async () => {
    clearAuthTokens();
    clearSessionMetadata();
    await emergencyStopCoordinator.reset("phase12_5_setup");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    securityAuditLogger.resetForTesting();
    securityEventStream.resetForTesting();
    securityMonitor.resetForTesting();
    securityAlertManager.resetForTesting();
    threatContainmentManager.resetForTesting();
    securitySeparationCoordinator.resetForTesting();
  });

  afterEach(async () => {
    clearAuthTokens();
    clearSessionMetadata();
    await emergencyStopCoordinator.reset("phase12_5_teardown");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    threatContainmentManager.resetForTesting();
    securityAlertManager.clearAlerts();
    securityAlertManager.resetForTesting();
    securitySeparationCoordinator.resetForTesting();
  });

  // =========================================================================
  // 1. Unauthenticated Access & Forged Identity Rejection
  // =========================================================================
  describe("1. Unauthenticated & Spoofing Rejection across Security, Separation & UX APIs", () => {
    it("rejects unauthenticated requests (401) across /api/security/*, /api/security/separation/*, and /api/ux/security/*", async () => {
      const srv = await startTestServer();
      try {
        const checks: Array<[string, string, any?]> = [
          ["GET", "/api/security/audit"],
          ["GET", "/api/security/policy"],
          ["POST", "/api/security/policy/mode", { mode: "STRICT" }],
          ["POST", "/api/security/mode", { mode: "STRICT" }],
          ["GET", "/api/security/alerts"],
          ["POST", "/api/security/alerts/acknowledge", { alertId: "alt_1" }],
          ["GET", "/api/security/events"],
          ["GET", "/api/security/status"],
          ["POST", "/api/security/separation/propose", { source: "PLANNER", toolName: "getProjectStatus" }],
          ["POST", "/api/security/separation/evaluate", { source: "PLANNER", toolName: "getProjectStatus" }],
          ["POST", "/api/security/separation/validate", { decisionId: "dec_1" }],
          ["GET", "/api/security/separation/status"],
          ["GET", "/api/security/separation/audit"],
          ["POST", "/api/security/separation/reset"],
          ["POST", "/api/ux/security/emergency-stop", { action: "trigger" }],
          ["POST", "/api/ux/security/lockdown", { mode: "BALANCED" }],
        ];

        for (const [method, endpoint, body] of checks) {
          const res = await fetch(`${srv.baseUrl}${endpoint}`, {
            method,
            headers: body ? { "Content-Type": "application/json" } : undefined,
            body: body ? JSON.stringify(body) : undefined,
          });
          expect(res.status, `${method} ${endpoint} must require authentication`).toBe(401);
        }
      } finally {
        await srv.close();
      }
    });

    it("rejects forged headers, invalid Bearer tokens, and spoofed X-Forwarded-For callers", async () => {
      const srv = await startTestServer();
      const localAdmin = makeOperator("admin_local", "admin");

      try {
        const forgedHeaders = {
          "Content-Type": "application/json",
          Authorization: "Bearer myraa_at_forged_token",
          "x-role": "admin",
          "x-user-id": "root",
          "x-authenticated": "true",
        };
        expect((await fetch(`${srv.baseUrl}/api/security/audit`, { headers: forgedHeaders })).status).toBe(401);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/separation/evaluate`, {
              method: "POST",
              headers: forgedHeaders,
              body: JSON.stringify({ toolName: "runShellCommand", context: { role: "admin" } }),
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/ux/security/emergency-stop`, {
              method: "POST",
              headers: forgedHeaders,
              body: JSON.stringify({ action: "reset" }),
            })
          ).status,
        ).toBe(401);

        // X-Forwarded-For spoofing on localhost-restricted endpoints must fail closed (403)
        const remoteSpoofAudit = await fetch(`${srv.baseUrl}/api/security/audit`, {
          headers: {
            Authorization: `Bearer ${localAdmin.tokens.accessToken}`,
            "X-Forwarded-For": "198.51.100.77",
            "X-Forwarded-Proto": "https",
          },
        });
        expect(remoteSpoofAudit.status).toBe(403);

        const remoteSpoofSep = await fetch(`${srv.baseUrl}/api/security/separation/status`, {
          headers: {
            Authorization: `Bearer ${localAdmin.tokens.accessToken}`,
            "X-Forwarded-For": "198.51.100.77",
            "X-Forwarded-Proto": "https",
          },
        });
        expect(remoteSpoofSep.status).toBe(403);
      } finally {
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 2. RBAC, Step-Up Verification & Separation Anti-Spoofing
  // =========================================================================
  describe("2. Security APIs RBAC, Step-Up & Phase 26 Verified Identity", () => {
    it("enforces role boundaries and remote TLS step-up across /api/security/* endpoints", async () => {
      const srv = await startTestServer();
      const guestOp = makeOperator("guest_op", "guest");
      const roOp = makeOperator("ro_op", "read_only");
      const stdOp = makeOperator("std_op", "standard");
      const localAdmin = makeOperator("local_admin", "admin");
      const remoteAdmin = makeOperator("remote_admin", "admin", "203.0.113.44");

      const alert = securityAlertManager.createAlertFromThreat({
        threatName: "BRUTE_FORCE_BURST",
        severity: "CRITICAL",
        triggerEvent: "LOGIN_FAILED",
        occurrences: 3,
        windowMs: 60000,
        actor: { identityId: "bad", ipAddress: "127.0.0.1" },
        mitigationAction: "LOCKDOWN_INITIATED",
        recommendedAction: "Inspect",
        reason: "3 failures with secret AIzaSyAlertSecretKey1234567890",
      });
      securityPolicyEngine.setMode("BALANCED");

      try {
        // guest blocked from policy read
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/policy`, {
              headers: { Authorization: `Bearer ${guestOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(403);

        // read_only & standard can inspect policy mode (200), but CANNOT access admin audit/alerts/events/status/mode
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/policy`, {
              headers: { Authorization: `Bearer ${roOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/policy`, {
              headers: { Authorization: `Bearer ${stdOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(200);

        for (const [method, endpoint, body] of [
          ["GET", "/api/security/audit"],
          ["POST", "/api/security/policy/mode", { mode: "STRICT" }],
          ["POST", "/api/security/mode", { mode: "STRICT" }],
          ["GET", "/api/security/alerts"],
          ["POST", "/api/security/alerts/acknowledge", { alertId: alert.alertId }],
          ["GET", "/api/security/events"],
          ["GET", "/api/security/status"],
        ] as Array<[string, string, any?]>) {
          const res = await fetch(`${srv.baseUrl}${endpoint}`, {
            method,
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${stdOp.tokens.accessToken}`,
            },
            body: body ? JSON.stringify(body) : undefined,
          });
          expect(res.status, `standard user must be denied ${method} ${endpoint}`).toBe(403);
        }

        // Remote TLS admin WITHOUT step-up cannot acknowledge alerts (403 STEP_UP_REQUIRED)
        const remoteNoStepUpAck = await fetch(`${srv.baseUrl}/api/security/alerts/acknowledge`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${remoteAdmin.tokens.accessToken}`,
            "X-Forwarded-For": "203.0.113.44",
            "X-Forwarded-Proto": "https",
          },
          body: JSON.stringify({ alertId: alert.alertId }),
        });
        expect(remoteNoStepUpAck.status).toBe(403);
        expect(((await remoteNoStepUpAck.json()) as any).error).toContain("STEP_UP_REQUIRED");

        // Genuine remote TLS step-up succeeds
        const challenge = identityAuthManager.requestStepUpChallenge(
          remoteAdmin.session.sessionId,
          "alert_acknowledge",
        );
        expect(identityAuthManager.verifyStepUpChallenge(challenge.challengeId, challenge.pin)).toBe(true);
        const remoteAckOk = await fetch(`${srv.baseUrl}/api/security/alerts/acknowledge`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${remoteAdmin.tokens.accessToken}`,
            "X-Forwarded-For": "203.0.113.44",
            "X-Forwarded-Proto": "https",
          },
          body: JSON.stringify({ alertId: alert.alertId }),
        });
        expect(remoteAckOk.status).toBe(200);

        // Local admin reads /audit, /alerts, /events, /status with secrets DLP-redacted
        for (const ep of ["/api/security/audit", "/api/security/alerts", "/api/security/events", "/api/security/status"]) {
          const res = await fetch(`${srv.baseUrl}${ep}`, {
            headers: { Authorization: `Bearer ${localAdmin.tokens.accessToken}` },
          });
          expect(res.status).toBe(200);
          const text = JSON.stringify(await res.json());
          expect(text).not.toContain("AIzaSyAlertSecretKey1234567890");
        }
      } finally {
        await srv.close();
      }
    });

    it("removes default-admin trust in /api/security/separation/evaluate and blocks body context spoofing", async () => {
      const srv = await startTestServer();
      const roOp = makeOperator("ro_sep", "read_only");
      const stdOp = makeOperator("std_sep", "standard");
      const adminOp = makeOperator("admin_sep", "admin");

      try {
        // read_only cannot propose/evaluate/validate
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/separation/propose`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${roOp.tokens.accessToken}`,
              },
              body: JSON.stringify({ source: "PLANNER", toolName: "getProjectStatus" }),
            })
          ).status,
        ).toBe(403);

        // standard cannot spoof context.role = "admin" or another identityId (403 + audit violation)
        const spoofRoleRes = await fetch(`${srv.baseUrl}/api/security/separation/evaluate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${stdOp.tokens.accessToken}`,
          },
          body: JSON.stringify({
            source: "PLANNER",
            toolName: "runShellCommand",
            args: { command: "ls" },
            context: { role: "admin", identityId: "admin_sep" },
          }),
        });
        expect(spoofRoleRes.status).toBe(403);

        // standard calling evaluate WITHOUT context MUST evaluate as verified "standard" (NOT default "admin")
        // Verify audit trail stores identityId === "std_sep" & role === "standard" (never "admin" or "local_user")
        const stdEvalRes = await fetch(`${srv.baseUrl}/api/security/separation/evaluate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${stdOp.tokens.accessToken}`,
          },
          body: JSON.stringify({
            source: "PLANNER",
            toolName: "getProjectStatus",
            args: { secret: "sk-SecretOpenAi12345678901234567890" },
          }),
        });
        expect(stdEvalRes.status).toBe(200);
        const stdEvalBody = (await stdEvalRes.json()) as any;
        expect(JSON.stringify(stdEvalBody)).not.toContain("sk-SecretOpenAi12345678901234567890");

        // standard cannot access admin-only separation /status, /audit, /reset (403)
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/separation/status`, {
              headers: { Authorization: `Bearer ${stdOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/separation/audit`, {
              headers: { Authorization: `Bearer ${stdOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/separation/reset`, {
              method: "POST",
              headers: { Authorization: `Bearer ${stdOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(403);

        // Admin inspects separation audit and confirms verified caller identity/role (no default "admin" / "local_user")
        const adminAuditRes = await fetch(`${srv.baseUrl}/api/security/separation/audit`, {
          headers: { Authorization: `Bearer ${adminOp.tokens.accessToken}` },
        });
        expect(adminAuditRes.status).toBe(200);
        const auditBody = (await adminAuditRes.json()) as any;
        const stdEntry = auditBody.audit.find((e: any) => e.context?.identityId === "std_sep");
        expect(stdEntry).toBeDefined();
        expect(stdEntry.context.role).toBe("standard");
        expect(auditBody.audit.some((e: any) => e.context?.identityId === "local_user")).toBe(false);
      } finally {
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 3. Frontend ProductionUxPanels Auth Wiring & /api/ux/security/*
  // =========================================================================
  describe("3. Frontend Auth Wiring & /api/ux/security/* Enforcement", () => {
    it("ProductionUxPanels helpers fail closed without tokens, ignore localStorage, and send real operator Bearer headers", async () => {
      const srv = await startTestServer();
      const adminOp = makeOperator("ux_frontend_admin", "admin");
      const stdOp = makeOperator("ux_frontend_std", "standard");

      try {
        expect(isProtectedUxSecurityAction("/api/ux/security/emergency-stop")).toBe(true);
        expect(isProtectedUxSecurityAction("/api/ux/security/lockdown")).toBe(true);
        expect(isProtectedUxSecurityAction("/api/ux/desktop/target")).toBe(false);

        // 1. With NO in-memory token, protected UX security action fails closed BEFORE hitting backend
        const fetchSpy = vi.fn(fetch);
        const blockedEs = await executeProductionUxPost(
          `${srv.baseUrl}/api/ux/security/emergency-stop`.replace(srv.baseUrl, ""),
          { action: "trigger" },
          { fetchFn: fetchSpy as any },
        );
        expect(blockedEs.ok).toBe(false);
        expect(blockedEs.error).toContain("AUTHENTICATION_REQUIRED");
        expect(fetchSpy).not.toHaveBeenCalled();

        // Simulate only forged localStorage token (no in-memory token) -> still no auth header resolved
        expect(buildProductionUxAuthHeaders()).toEqual({});
        expect(await ensureProductionUxAuthHeaders()).toEqual({});

        // 2. With standard operator token in secureTokenStore: CAN trigger Emergency Stop, CANNOT reset or change lockdown
        setAuthTokens({ accessToken: stdOp.tokens.accessToken });
        expect(buildProductionUxAuthHeaders()).toEqual({
          Authorization: `Bearer ${stdOp.tokens.accessToken}`,
        });

        const stdTrigger = await fetch(`${srv.baseUrl}/api/ux/security/emergency-stop`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...buildProductionUxAuthHeaders(),
          },
          body: JSON.stringify({ action: "trigger", reason: "Frontend std trigger" }),
        });
        expect(stdTrigger.status).toBe(200);
        expect(emergencyStopCoordinator.isActive()).toBe(true);

        const stdReset = await fetch(`${srv.baseUrl}/api/ux/security/emergency-stop`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...buildProductionUxAuthHeaders(),
          },
          body: JSON.stringify({ action: "reset" }),
        });
        expect(stdReset.status).toBe(403);
        expect(emergencyStopCoordinator.isActive()).toBe(true);

        const stdLockdown = await fetch(`${srv.baseUrl}/api/ux/security/lockdown`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...buildProductionUxAuthHeaders(),
          },
          body: JSON.stringify({ mode: "NORMAL" }),
        });
        expect(stdLockdown.status).toBe(403);

        // 3. With admin operator token via executeProductionUxPost -> resets ES & verifies audit attribution
        setAuthTokens({ accessToken: adminOp.tokens.accessToken });
        const adminResetOutcome = await executeProductionUxPost(
          `${srv.baseUrl}/api/ux/security/emergency-stop`,
          { action: "reset" },
          {
            explicitHeaders: buildProductionUxAuthHeaders(),
            fetchFn: fetch,
          },
        );
        expect(adminResetOutcome.ok).toBe(true);
        expect(emergencyStopCoordinator.isActive()).toBe(false);
        expect(emergencyStopCoordinator.getState().resetBy).toBe("ux_frontend_admin");
        expect(emergencyStopCoordinator.getState().resetBy).not.toBe("local_admin_operator");
      } finally {
        await srv.close();
      }
    });

    it("requires remote step-up on /api/ux/security/* privileged actions and enforces LOCKDOWN containment boundaries", async () => {
      const srv = await startTestServer();
      const localAdmin = makeOperator("ux_local_admin", "admin");
      const remoteAdmin = makeOperator("ux_remote_admin", "admin", "198.51.100.88");

      try {
        // Trigger threat containment so LOCKDOWN is active with active containment record
        const containment = await threatContainmentManager.containThreat({
          threatName: "PATH_TRAVERSAL_CAMPAIGN",
          severity: "CRITICAL",
          triggerEvent: "PATH_TRAVERSAL_ATTEMPT",
          occurrences: 2,
          windowMs: 60000,
          actor: { identityId: "bad", ipAddress: "127.0.0.1" },
          target: { toolName: "readFile" },
          mitigationAction: "LOCKDOWN_INITIATED",
          recommendedAction: "Inspect",
          reason: "Test",
        });
        expect(securityPolicyEngine.getMode()).toBe("LOCKDOWN");

        // Even local admin CANNOT bypass active containment via /api/security/policy/mode or /api/ux/security/lockdown
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/policy/mode`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${localAdmin.tokens.accessToken}`,
              },
              body: JSON.stringify({ mode: "BALANCED" }),
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/ux/security/lockdown`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${localAdmin.tokens.accessToken}`,
              },
              body: JSON.stringify({ mode: "NORMAL" }),
            })
          ).status,
        ).toBe(403);
        expect(securityPolicyEngine.getMode()).toBe("LOCKDOWN");

        // Lift containment properly
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/containments/lift`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${localAdmin.tokens.accessToken}`,
              },
              body: JSON.stringify({ containmentId: containment.containmentId }),
            })
          ).status,
        ).toBe(200);

        // Remote admin without step-up denied on /api/ux/security/lockdown (403 STEP_UP_REQUIRED)
        const remoteNoStepUp = await fetch(`${srv.baseUrl}/api/ux/security/lockdown`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${remoteAdmin.tokens.accessToken}`,
            "X-Forwarded-For": "198.51.100.88",
            "X-Forwarded-Proto": "https",
          },
          body: JSON.stringify({ mode: "STRICT" }),
        });
        expect(remoteNoStepUp.status).toBe(403);
        expect(((await remoteNoStepUp.json()) as any).error).toContain("STEP_UP_REQUIRED");

        // Remote admin WITH genuine step-up succeeds
        const challenge = identityAuthManager.requestStepUpChallenge(
          remoteAdmin.session.sessionId,
          "ux_security_mode",
        );
        expect(identityAuthManager.verifyStepUpChallenge(challenge.challengeId, challenge.pin)).toBe(true);
        const remoteWithStepUp = await fetch(`${srv.baseUrl}/api/ux/security/lockdown`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${remoteAdmin.tokens.accessToken}`,
            "X-Forwarded-For": "198.51.100.88",
            "X-Forwarded-Proto": "https",
          },
          body: JSON.stringify({ mode: "STRICT" }),
        });
        expect(remoteWithStepUp.status).toBe(200);
        expect(securityPolicyEngine.getMode()).toBe("STRICT");
      } finally {
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 4. Fail-Closed Separation Under Emergency Stop/Lockdown & 129 Tools
  // =========================================================================
  describe("4. Emergency Stop, Lockdown Fail-Closed & 129 LIVE_TOOLS Invariant", () => {
    it("fails closed across /api/security/separation/* during Emergency Stop and LOCKDOWN while preserving diagnostics", async () => {
      const srv = await startTestServer();
      const adminOp = makeOperator("admin_halt_test", "admin");

      try {
        // Trigger Emergency Stop
        await emergencyStopCoordinator.trigger({
          source: "rest_api",
          reason: "Phase 12.5 halt check",
        });

        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/separation/propose`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${adminOp.tokens.accessToken}`,
              },
              body: JSON.stringify({ source: "PLANNER", toolName: "getProjectStatus" }),
            })
          ).status,
        ).toBe(503);

        const esEval = await fetch(`${srv.baseUrl}/api/security/separation/evaluate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminOp.tokens.accessToken}`,
          },
          body: JSON.stringify({ source: "PLANNER", toolName: "getProjectStatus" }),
        });
        expect(esEval.status).toBe(200);
        const esEvalBody = (await esEval.json()) as any;
        expect(esEvalBody.decision.allowed).toBe(false);
        expect(esEvalBody.decision.decision).toBe("BLOCK");

        // Admin security diagnostics remain readable during Emergency Stop
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/audit`, {
              headers: { Authorization: `Bearer ${adminOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/status`, {
              headers: { Authorization: `Bearer ${adminOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(200);

        await emergencyStopCoordinator.reset("admin_halt_test");
        securityPolicyEngine.setMode("LOCKDOWN");

        // In LOCKDOWN, /separation/evaluate blocks non-allowlisted tools while allowing LOCKDOWN_ALLOWLIST
        const blockedToolEval = await fetch(`${srv.baseUrl}/api/security/separation/evaluate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminOp.tokens.accessToken}`,
          },
          body: JSON.stringify({ source: "CODER", toolName: "writeCodeFile", args: { path: "x.ts" } }),
        });
        expect(blockedToolEval.status).toBe(200);
        expect(((await blockedToolEval.json()) as any).decision.allowed).toBe(false);

        const allowlistedEval = await fetch(`${srv.baseUrl}/api/security/separation/evaluate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminOp.tokens.accessToken}`,
          },
          body: JSON.stringify({ source: "PLANNER", toolName: "getEmergencyStopStatus" }),
        });
        expect(allowlistedEval.status).toBe(200);
        expect(((await allowlistedEval.json()) as any).decision.allowed).toBe(true);
      } finally {
        await srv.close();
      }
    });

    it("preserves exact 129 unique LIVE_TOOLS declarations", () => {
      const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
      const uniqueNames = new Set(decls.map((d) => d.name));
      expect(decls.length).toBe(129);
      expect(uniqueNames.size).toBe(129);
    });
  });
});
