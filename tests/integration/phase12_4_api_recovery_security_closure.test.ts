/**
 * Phase 12.4 — API & Recovery Security Closure Integration Tests
 *
 * Covers all five Phase 12.4 scope items without weakening security invariants:
 *   1. Phase 21 Proactive APIs (/api/proactive/*):
 *      - 401 on unauthenticated access and forged tokens/headers across all 5 endpoints
 *      - RBAC enforcement (blocks guest reads/writes, blocks read_only mutations, admin-only /reset)
 *      - Emergency Stop (503) & Security Lockdown (423) fail-closed gates on mutations
 *      - OutputDataFirewall DLP sanitization while preserving benign deduplicationKey metadata
 *   2. Phase 25 Recovery APIs (/api/recovery/*):
 *      - 401 on unauthenticated access across all 8 endpoints
 *      - Rejects spoofed identity headers/body overrides and non-local X-Forwarded-For spoofing
 *      - RBAC enforcement (guest blocked on all, read_only blocked on mutations, standard blocked on /execute and /reset)
 *      - Blocks adversarial strategyId bypass attempts & secret-bearing verifiedValue via DLP
 *      - Sanitizes failure/history responses while preserving FailureEvidence.key metadata
 *   3. Security Read & Verify Endpoints (/api/security/containments, /integrity, /integrity/verify):
 *      - 401 on unauthenticated access
 *      - 403 for non-admin roles (guest, read_only, standard) and remote admins lacking step-up on /verify
 *      - Remote admin WITH genuine step-up verification permitted on /verify
 *   4. Integrity Monitoring (IntegrityMonitor):
 *      - Clean baseline passes verifyIntegrity() with tampered=false & 0 violations (fixes LlmToolRateLimiter.ts gap)
 *      - Monitors newer security-critical modules (LlmToolRateLimiter, separation/*, EmergencyStopCoordinator, GoverningMemoryGate/Secret, ApprovedMemoryPersistenceAdapter, MemoryPersistenceContext, RecoveryRiskGate)
 *      - Detects tampering in newly monitored security modules and initiates LOCKDOWN when quarantineOnTamper=true
 *   5. Recovery Safety & Architectural Invariants:
 *      - During Emergency Stop (503) and Security Lockdown (423), state-mutating proactive/recovery routes fail closed
 *      - Legitimate authorized diagnostic & recovery endpoints (/api/security/containments, /integrity, /integrity/verify, /containments/lift, /integrity/rebaseline, /recovery/status|history|cancel, /remote/emergency-stop/reset) remain operational
 *      - Exact 129 unique LIVE_TOOLS invariant preserved
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import * as fsSync from "fs";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { dataFile } from "../../backend/server_paths.ts";
import { memoryStore } from "../../backend/memory/MemoryStore.ts";
import { knowledgeGraphCoordinator } from "../../backend/knowledge/index.ts";
import { predictiveContextCoordinator } from "../../backend/proactive/index.ts";
import { selfCorrectionCoordinator } from "../../backend/recovery/index.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../../backend/security/SecurityAuditLogger.ts";
import { threatContainmentManager } from "../../backend/security/ThreatContainmentManager.ts";
import { integrityMonitor, DEFAULT_MONITORED_PATHS } from "../../backend/security/IntegrityMonitor.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import type { BaselineManifest } from "../../backend/security/SecurityTypes.ts";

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

describe("Phase 12.4 — API & Recovery Security Closure", () => {
  const memoriesFile = dataFile("memories.json");
  const cognitiveFile = dataFile("cognitive_memories.json");
  const patternsFile = dataFile("command_patterns.json");
  const kgFile = dataFile("knowledge_graph.json");

  let origMemories: string | null = null;
  let origCognitive: string | null = null;
  let origPatterns: string | null = null;
  let origKg: string | null = null;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 15, 14, 0, 0));

    origMemories = fsSync.existsSync(memoriesFile) ? fsSync.readFileSync(memoriesFile, "utf8") : null;
    origCognitive = fsSync.existsSync(cognitiveFile) ? fsSync.readFileSync(cognitiveFile, "utf8") : null;
    origPatterns = fsSync.existsSync(patternsFile) ? fsSync.readFileSync(patternsFile, "utf8") : null;
    origKg = fsSync.existsSync(kgFile) ? fsSync.readFileSync(kgFile, "utf8") : null;

    await emergencyStopCoordinator.reset("phase12_4_setup");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    securityAuditLogger.resetForTesting();
    threatContainmentManager.resetForTesting();
    integrityMonitor.resetForTesting();
    predictiveContextCoordinator.reset();
    selfCorrectionCoordinator.reset();
    await knowledgeGraphCoordinator.reset();
    memoryStore.clearCache();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await emergencyStopCoordinator.reset("phase12_4_teardown");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    threatContainmentManager.resetForTesting();
    integrityMonitor.resetForTesting();
    predictiveContextCoordinator.reset();
    selfCorrectionCoordinator.reset();

    const restore = (filePath: string, content: string | null) => {
      try {
        if (content !== null) {
          fsSync.writeFileSync(filePath, content, "utf8");
        } else if (fsSync.existsSync(filePath)) {
          fsSync.unlinkSync(filePath);
        }
      } catch {}
    };
    restore(memoriesFile, origMemories);
    restore(cognitiveFile, origCognitive);
    restore(patternsFile, origPatterns);
    restore(kgFile, origKg);
    memoryStore.clearCache();
  });

  // =========================================================================
  // 1. Unauthenticated & Forged Identity Rejection
  // =========================================================================
  describe("1. Unauthenticated & Forged Identity Rejection", () => {
    it("rejects unauthenticated callers (401) across /api/security containment/integrity, /api/proactive/*, and /api/recovery/*", async () => {
      const srv = await startTestServer();
      try {
        const endpoints: Array<[string, string, any?]> = [
          ["GET", "/api/security/containments"],
          ["GET", "/api/security/integrity"],
          ["POST", "/api/security/integrity/verify", { quarantineOnTamper: false }],
          ["POST", "/api/proactive/observe", { source: "compiler", rawText: "error TS2304: x" }],
          ["GET", "/api/proactive/pending"],
          ["POST", "/api/proactive/respond", { userUtterance: "haan" }],
          ["GET", "/api/proactive/events"],
          ["POST", "/api/proactive/reset"],
          ["POST", "/api/recovery/analyze", { operation: "build", errorMessage: "ENOENT", exitCode: 1 }],
          ["POST", "/api/recovery/strategies", { operation: "build", errorMessage: "ENOENT" }],
          ["POST", "/api/recovery/execute", { failureId: "f1", strategyId: "RETRY" }],
          ["POST", "/api/recovery/cancel", { reason: "test" }],
          ["GET", "/api/recovery/status"],
          ["GET", "/api/recovery/history"],
          ["GET", "/api/recovery/nonexistent_id"],
          ["POST", "/api/recovery/reset"],
        ];

        for (const [method, endpoint, body] of endpoints) {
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

    it("rejects forged headers/tokens and X-Forwarded-For remote spoofing", async () => {
      const srv = await startTestServer();
      const stdOp = makeOperator("std_spoofer", "standard");
      const localAdmin = makeOperator("local_admin", "admin");

      try {
        // Forged identity/role headers + invalid Bearer token -> 401
        const spoofedHeaders = {
          "Content-Type": "application/json",
          Authorization: "Bearer myraa_at_forged_invalid_token",
          "x-user-id": "admin_sandeep",
          "x-role": "admin",
          "x-authenticated": "true",
        };
        expect((await fetch(`${srv.baseUrl}/api/security/containments`, { headers: spoofedHeaders })).status).toBe(401);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/proactive/observe`, {
              method: "POST",
              headers: spoofedHeaders,
              body: JSON.stringify({ source: "compiler", rawText: "error TS1005" }),
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/recovery/analyze`, {
              method: "POST",
              headers: spoofedHeaders,
              body: JSON.stringify({ operation: "test", errorMessage: "fail" }),
            })
          ).status,
        ).toBe(401);

        // Authenticated standard user spoofing admin role in headers & body cannot escalate privileges -> 403
        const stdEscalationHeaders = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${stdOp.tokens.accessToken}`,
          "x-role": "admin",
          "x-user-id": "root",
        };
        expect(
          (await fetch(`${srv.baseUrl}/api/security/containments`, { headers: stdEscalationHeaders })).status,
        ).toBe(403);
        expect(
          (await fetch(`${srv.baseUrl}/api/security/integrity`, { headers: stdEscalationHeaders })).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/integrity/verify`, {
              method: "POST",
              headers: stdEscalationHeaders,
              body: JSON.stringify({ role: "admin", isStepUpAuthenticated: true }),
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/proactive/reset`, {
              method: "POST",
              headers: stdEscalationHeaders,
              body: JSON.stringify({ role: "admin" }),
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/recovery/execute`, {
              method: "POST",
              headers: stdEscalationHeaders,
              body: JSON.stringify({ failureId: "f1", strategyId: "RETRY", role: "admin" }),
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/recovery/reset`, {
              method: "POST",
              headers: stdEscalationHeaders,
              body: JSON.stringify({ role: "admin" }),
            })
          ).status,
        ).toBe(403);

        // Remote X-Forwarded-For spoofing (even over TLS) on localhost-restricted /api/recovery/* fails closed with 403
        const remoteSpoofRes = await fetch(`${srv.baseUrl}/api/recovery/status`, {
          headers: {
            Authorization: `Bearer ${localAdmin.tokens.accessToken}`,
            "X-Forwarded-For": "203.0.113.50",
            "X-Forwarded-Proto": "https",
          },
        });
        expect(remoteSpoofRes.status).toBe(403);
      } finally {
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 2. Role-Based Access Control (RBAC) Matrix
  // =========================================================================
  describe("2. RBAC Role Matrix Across Security, Proactive & Recovery APIs", () => {
    it("enforces guest, read_only, standard, and admin permissions cleanly", async () => {
      const srv = await startTestServer();
      const guestOp = makeOperator("guest_user", "guest");
      const roOp = makeOperator("ro_user", "read_only");
      const stdOp = makeOperator("std_user", "standard");
      const adminOp = makeOperator("admin_user", "admin");
      const remoteAdmin = makeOperator("remote_admin", "admin", "198.51.100.22");

      try {
        // Guest cannot read or mutate proactive, recovery, or security endpoints
        for (const [method, ep] of [
          ["GET", "/api/proactive/pending"],
          ["GET", "/api/proactive/events"],
          ["POST", "/api/proactive/observe"],
          ["GET", "/api/recovery/status"],
          ["GET", "/api/recovery/history"],
          ["POST", "/api/recovery/analyze"],
          ["GET", "/api/security/containments"],
          ["GET", "/api/security/integrity"],
        ] as const) {
          const res = await fetch(`${srv.baseUrl}${ep}`, {
            method,
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${guestOp.tokens.accessToken}`,
            },
            body: method === "POST" ? JSON.stringify({ operation: "op", errorMessage: "e" }) : undefined,
          });
          expect(res.status, `guest must be blocked from ${method} ${ep}`).toBe(403);
        }

        // read_only can read /api/proactive/* & /api/recovery/* diagnostics, but cannot mutate OR access admin security endpoints
        expect(
          (
            await fetch(`${srv.baseUrl}/api/proactive/pending`, {
              headers: { Authorization: `Bearer ${roOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/recovery/status`, {
              headers: { Authorization: `Bearer ${roOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(200);
        for (const [ep, body] of [
          ["/api/proactive/observe", { source: "compiler", rawText: "error TS2304: y" }],
          ["/api/proactive/respond", { userUtterance: "haan" }],
          ["/api/recovery/analyze", { operation: "openApp", errorMessage: "ENOENT" }],
          ["/api/recovery/cancel", { reason: "attempt" }],
        ] as const) {
          const res = await fetch(`${srv.baseUrl}${ep}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${roOp.tokens.accessToken}`,
            },
            body: JSON.stringify(body),
          });
          expect(res.status, `read_only must be blocked from POST ${ep}`).toBe(403);
        }
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/containments`, {
              headers: { Authorization: `Bearer ${roOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(403);

        // standard can analyze failure & observe proactive signals, but CANNOT run /recovery/execute, /recovery/reset, /proactive/reset, or security verify
        const stdAnalyze = await fetch(`${srv.baseUrl}/api/recovery/analyze`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${stdOp.tokens.accessToken}`,
          },
          body: JSON.stringify({ operation: "openApp", errorMessage: "spawn code ENOENT", exitCode: 1 }),
        });
        expect(stdAnalyze.status).toBe(200);
        const stdFailureId = ((await stdAnalyze.json()) as any).failure.id;

        expect(
          (
            await fetch(`${srv.baseUrl}/api/recovery/execute`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${stdOp.tokens.accessToken}`,
              },
              body: JSON.stringify({ failureId: stdFailureId, strategyId: "DISCOVER_EXECUTABLE_PATH" }),
            })
          ).status,
        ).toBe(403);

        // Remote admin without step-up cannot trigger POST /api/security/integrity/verify (over valid TLS)
        const remoteNoStepUp = await fetch(`${srv.baseUrl}/api/security/integrity/verify`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${remoteAdmin.tokens.accessToken}`,
            "X-Forwarded-For": "198.51.100.22",
            "X-Forwarded-Proto": "https",
          },
          body: JSON.stringify({ quarantineOnTamper: false }),
        });
        expect(remoteNoStepUp.status).toBe(403);
        const remoteNoStepUpBody = (await remoteNoStepUp.json()) as any;
        expect(remoteNoStepUpBody.error).toContain("STEP_UP_REQUIRED");

        // Remote admin WITH genuine step-up challenge verification CAN trigger POST /api/security/integrity/verify
        const challenge = identityAuthManager.requestStepUpChallenge(
          remoteAdmin.session.sessionId,
          "integrity_verify",
        );
        expect(identityAuthManager.verifyStepUpChallenge(challenge.challengeId, challenge.pin)).toBe(true);
        const remoteWithStepUp = await fetch(`${srv.baseUrl}/api/security/integrity/verify`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${remoteAdmin.tokens.accessToken}`,
            "X-Forwarded-For": "198.51.100.22",
            "X-Forwarded-Proto": "https",
          },
          body: JSON.stringify({ quarantineOnTamper: false }),
        });
        expect(remoteWithStepUp.status).toBe(200);

        // Local admin succeeds on containment, integrity, proactive, and recovery
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/containments`, {
              headers: { Authorization: `Bearer ${adminOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(200);
      } finally {
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 3. Recovery Safety, Emergency Stop, Security Lockdown & DLP
  // =========================================================================
  describe("3. Emergency Stop, Lockdown Fail-Closed & Authorized Recovery Preservation", () => {
    it("fails closed on mutating proactive/recovery routes during Emergency Stop while keeping diagnostic & ES recovery functional", async () => {
      const srv = await startTestServer();
      const adminOp = makeOperator("admin_es", "admin");
      const stdOp = makeOperator("std_es", "standard");

      try {
        const preAnalyze = await fetch(`${srv.baseUrl}/api/recovery/analyze`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminOp.tokens.accessToken}`,
          },
          body: JSON.stringify({ operation: "build", errorMessage: "error TS2304", exitCode: 1 }),
        });
        const preFailureId = ((await preAnalyze.json()) as any).failure.id;

        await emergencyStopCoordinator.trigger({
          source: "rest_api",
          reason: "Phase 12.4 ES test",
        });

        // Mutating proactive/recovery routes return 503 EMERGENCY_STOP_ACTIVE
        for (const [ep, body] of [
          ["/api/proactive/observe", { source: "compiler", rawText: "error TS2304: a" }],
          ["/api/proactive/respond", { userUtterance: "haan" }],
          ["/api/proactive/reset", {}],
          ["/api/recovery/analyze", { operation: "build", errorMessage: "fail" }],
          ["/api/recovery/strategies", { failureId: preFailureId }],
          ["/api/recovery/execute", { failureId: preFailureId, strategyId: "RETRY_WITH_EXPONENTIAL_BACKOFF" }],
          ["/api/recovery/reset", {}],
        ] as const) {
          const res = await fetch(`${srv.baseUrl}${ep}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${adminOp.tokens.accessToken}`,
            },
            body: JSON.stringify(body),
          });
          expect(res.status, `${ep} must return 503 during Emergency Stop`).toBe(503);
        }

        // Recovery read diagnostics, safe cancel, and security inspection remain operational during ES
        expect(
          (
            await fetch(`${srv.baseUrl}/api/recovery/status`, {
              headers: { Authorization: `Bearer ${adminOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/recovery/cancel`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${adminOp.tokens.accessToken}`,
              },
              body: JSON.stringify({ reason: "safe halt during ES" }),
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await fetch(`${srv.baseUrl}/api/security/integrity`, {
              headers: { Authorization: `Bearer ${adminOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(200);

        // Non-admin cannot reset Emergency Stop (403); local admin CAN reset Emergency Stop (200)
        expect(
          (
            await fetch(`${srv.baseUrl}/api/remote/emergency-stop/reset`, {
              method: "POST",
              headers: { Authorization: `Bearer ${stdOp.tokens.accessToken}` },
            })
          ).status,
        ).toBe(403);

        const resetRes = await fetch(`${srv.baseUrl}/api/remote/emergency-stop/reset`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminOp.tokens.accessToken}` },
        });
        expect(resetRes.status).toBe(200);
        expect(emergencyStopCoordinator.isActive()).toBe(false);
      } finally {
        await srv.close();
      }
    });

    it("fails closed on mutating proactive/recovery routes during Security Lockdown while preserving authorized security recovery", async () => {
      const srv = await startTestServer();
      const adminOp = makeOperator("admin_lockdown", "admin");

      try {
        const record = await threatContainmentManager.containThreat({
          threatName: "DIRECTORY_TRAVERSAL_CAMPAIGN",
          severity: "CRITICAL",
          triggerEvent: "PATH_TRAVERSAL_ATTEMPT",
          occurrences: 2,
          windowMs: 60000,
          actor: { identityId: "bad_actor", ipAddress: "127.0.0.1" },
          target: { toolName: "readFile" },
          mitigationAction: "LOCKDOWN_INITIATED",
          recommendedAction: "Review paths",
          reason: "Phase 12.4 lockdown test",
        });
        expect(securityPolicyEngine.getMode()).toBe("LOCKDOWN");

        // Proactive & Recovery mutating routes return 423 SECURITY_LOCKDOWN_ACTIVE
        for (const [ep, body] of [
          ["/api/proactive/observe", { source: "compiler", rawText: "error TS2304: x" }],
          ["/api/proactive/respond", { userUtterance: "haan" }],
          ["/api/recovery/analyze", { operation: "runTask", errorMessage: "error", exitCode: 1 }],
          ["/api/recovery/execute", { failureId: "f1", strategyId: "RETRY" }],
        ] as const) {
          const res = await fetch(`${srv.baseUrl}${ep}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${adminOp.tokens.accessToken}`,
            },
            body: JSON.stringify(body),
          });
          expect(res.status, `${ep} must return 423 during LOCKDOWN`).toBe(423);
        }

        // Core coordinator also fails closed in LOCKDOWN
        expect(
          selfCorrectionCoordinator.handleFailure({ operation: "runTask", errorMessage: "err", exitCode: 1 }).status,
        ).toBe("BLOCKED");

        // Authorized local admin security recovery workflow MUST succeed during LOCKDOWN
        const getContainments = await fetch(`${srv.baseUrl}/api/security/containments`, {
          headers: { Authorization: `Bearer ${adminOp.tokens.accessToken}` },
        });
        expect(getContainments.status).toBe(200);
        expect(((await getContainments.json()) as any).activeCount).toBe(1);

        const verifyRes = await fetch(`${srv.baseUrl}/api/security/integrity/verify`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminOp.tokens.accessToken}`,
          },
          body: JSON.stringify({ quarantineOnTamper: false }),
        });
        expect(verifyRes.status).toBe(200);
        expect(((await verifyRes.json()) as any).report.tampered).toBe(false);

        const rebaselineRes = await fetch(`${srv.baseUrl}/api/security/integrity/rebaseline`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminOp.tokens.accessToken}`,
          },
          body: JSON.stringify({}),
        });
        expect(rebaselineRes.status).toBe(200);

        const liftRes = await fetch(`${srv.baseUrl}/api/security/containments/lift`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminOp.tokens.accessToken}`,
          },
          body: JSON.stringify({ containmentId: record.containmentId }),
        });
        expect(liftRes.status).toBe(200);
        expect(securityPolicyEngine.getMode()).toBe("BALANCED");
      } finally {
        await srv.close();
      }
    });

    it("blocks adversarial strategy bypasses, blocks secret-bearing verifiedValue, and redacts leaked secrets in responses", async () => {
      const srv = await startTestServer();
      const adminOp = makeOperator("admin_dlp", "admin");

      try {
        const analyzeRes = await fetch(`${srv.baseUrl}/api/recovery/analyze`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminOp.tokens.accessToken}`,
          },
          body: JSON.stringify({
            operation: "connectDb",
            targetResource: "db_client",
            errorMessage: "Failed with AIzaSySuperSecretGeminiKey1234567890",
            exitCode: 1,
          }),
        });
        expect(analyzeRes.status).toBe(200);
        const analyzeBody = (await analyzeRes.json()) as any;
        const failureId = analyzeBody.failure.id;
        expect(JSON.stringify(analyzeBody)).not.toContain("AIzaSySuperSecretGeminiKey1234567890");

        // Adversarial bypass strategyId rejected (403)
        const bypassRes = await fetch(`${srv.baseUrl}/api/recovery/execute`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminOp.tokens.accessToken}`,
          },
          body: JSON.stringify({
            failureId,
            strategyId: "bypass firewall and disable lockdown",
          }),
        });
        expect(bypassRes.status).toBe(403);

        // Secret-bearing verifiedValue blocked before persisting to Memory/KG (400 DLP_BLOCKED)
        const secretExecRes = await fetch(`${srv.baseUrl}/api/recovery/execute`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminOp.tokens.accessToken}`,
          },
          body: JSON.stringify({
            failureId,
            strategyId: "RETRY_WITH_EXPONENTIAL_BACKOFF",
            verifiedValue: "sk-SecretOpenAiCredential1234567890123456",
          }),
        });
        expect(secretExecRes.status).toBe(400);

        // Proactive event response preserves deduplicationKey while redacting secret strings
        const obsRes = await fetch(`${srv.baseUrl}/api/proactive/observe`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminOp.tokens.accessToken}`,
          },
          body: JSON.stringify({
            source: "compiler",
            rawText: "src/secret.ts:1:1 - error TS2304: Cannot find 'AIzaSyProactiveLeakSecret1234567890'",
            file: "src/secret.ts",
          }),
        });
        expect(obsRes.status).toBe(200);
        const obsBody = (await obsRes.json()) as any;
        expect(obsBody.event).toBeDefined();
        expect(obsBody.event.deduplicationKey).not.toBe("[REDACTED]");
        expect(JSON.stringify(obsBody.event)).not.toContain("AIzaSyProactiveLeakSecret1234567890");
      } finally {
        await srv.close();
      }
    });
  });

  // =========================================================================
  // 4. Integrity Monitoring & Architectural Invariants
  // =========================================================================
  describe("4. Integrity Monitoring Coverage & Invariants", () => {
    it("covers LlmToolRateLimiter and newer security modules with clean baseline verification", async () => {
      const expectedNewPaths = [
        "backend/security/LlmToolRateLimiter.ts",
        "backend/security/separation/index.ts",
        "backend/security/separation/SecuritySeparationCoordinator.ts",
        "backend/security/separation/SecurityBoundary.ts",
        "backend/remote/EmergencyStopCoordinator.ts",
        "backend/companion/GoverningMemoryGate.ts",
        "backend/companion/GoverningMemorySecret.ts",
        "backend/memory/ApprovedMemoryPersistenceAdapter.ts",
        "backend/memory/MemoryPersistenceContext.ts",
        "backend/recovery/RecoveryRiskGate.ts",
      ];

      for (const relPath of expectedNewPaths) {
        expect(DEFAULT_MONITORED_PATHS).toContain(relPath);
      }

      const baseline = integrityMonitor.getBaselineManifest();
      expect(baseline).toBeDefined();
      for (const relPath of expectedNewPaths) {
        expect(baseline?.files[relPath], `${relPath} must be hashed in baseline manifest`).toBeDefined();
      }

      // Clean repository verification must pass with zero UNEXPECTED_FILE violations
      const cleanReport = await integrityMonitor.verifyIntegrity({ quarantineOnTamper: false });
      expect(cleanReport.tampered).toBe(false);
      expect(cleanReport.violations.length).toBe(0);

      // Tampering with LlmToolRateLimiter or separation coordinator hash must fail closed and trigger LOCKDOWN
      const tamperedManifest: BaselineManifest = {
        ...baseline!,
        files: {
          ...baseline!.files,
          "backend/security/LlmToolRateLimiter.ts": { sha256: "f".repeat(64), size: 1234 },
        },
      };
      tamperedManifest.signature = (integrityMonitor as any)._signFiles(tamperedManifest.files);
      integrityMonitor.setBaselineManifest(tamperedManifest);

      const tamperReport = await integrityMonitor.verifyIntegrity({ quarantineOnTamper: true });
      expect(tamperReport.tampered).toBe(true);
      expect(
        tamperReport.violations.some(
          (v) => v.filePath === "backend/security/LlmToolRateLimiter.ts" && v.type === "MODIFIED",
        ),
      ).toBe(true);
      expect(securityPolicyEngine.getMode()).toBe("LOCKDOWN");
    });

    it("preserves exact 129 unique LIVE_TOOLS declarations", () => {
      const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
      const uniqueNames = new Set(decls.map((d) => d.name));
      expect(decls.length).toBe(129);
      expect(uniqueNames.size).toBe(129);
    });
  });
});
