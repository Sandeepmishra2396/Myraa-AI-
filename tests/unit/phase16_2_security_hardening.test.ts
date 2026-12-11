import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import {
  LOCKDOWN_ALLOWLIST,
  securityPolicyEngine,
} from "../../backend/security/SecurityPolicyEngine.ts";
import { securityRiskEngine } from "../../backend/security/SecurityRiskEngine.ts";
import { desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { ToolOrchestrator, type LiveSession } from "../../backend/tools/ToolOrchestrator.ts";
import { checkpointManager } from "../../backend/planner/CheckpointManager.ts";
import { stepExecutor } from "../../backend/planner/StepExecutor.ts";
import { plannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";
import { ProjectManager } from "../../backend/projects/ProjectManager.ts";
import { ProjectStore } from "../../backend/projects/ProjectStore.ts";
import { autonomousCodingEngineer, changeSetManager } from "../../backend/coding/index.ts";
import { DESKTOP_AGENT_TIMEOUT } from "../../backend/tasks/TaskManager.ts";
import type { SecurityContext } from "../../backend/security/SecurityTypes.ts";

describe("Phase 16.2 — Security & Execution-Boundary Hardening", () => {
  let server: http.Server;
  let baseUrl: string;
  let adminHeaders: Record<string, string>;
  let standardHeaders: Record<string, string>;
  let readOnlyHeaders: Record<string, string>;
  let guestHeaders: Record<string, string>;

  const localAdminCtx: SecurityContext = {
    identityId: "p16_2_admin",
    role: "admin",
    ipAddress: "127.0.0.1",
    sessionId: "p16_2_sess_admin",
    isLocal: true,
  };

  beforeEach(async () => {
    autonomousCodingEngineer.reset();
    changeSetManager.reset();
    identityAuthManager.resetForTesting();
    desktopSecurityGate.reset();
    securityPolicyEngine.resetForTesting();
    checkpointManager.clearAll();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("p16_2_setup");
    }

    const app = createHttpApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const mkHeaders = (id: string, role: "admin" | "standard" | "read_only" | "guest") => {
      const s = identityAuthManager.createSession({
        deviceId: `dev_${id}`,
        identityId: id,
        role,
        ipAddress: "127.0.0.1",
        userAgent: "vitest-p16-2",
      });
      return {
        "Content-Type": "application/json",
        Authorization: `Bearer ${s.tokens.accessToken}`,
      };
    };

    adminHeaders = mkHeaders("p16_2_admin", "admin");
    standardHeaders = mkHeaders("p16_2_std", "standard");
    readOnlyHeaders = mkHeaders("p16_2_ro", "read_only");
    guestHeaders = mkHeaders("p16_2_guest", "guest");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("p16_2_teardown");
    }
    securityPolicyEngine.resetForTesting();
    desktopSecurityGate.reset();
    checkpointManager.clearAll();
    autonomousCodingEngineer.reset();
    changeSetManager.reset();
  });

  // ── 1. Preserved Invariants ───────────────────────────────────────────────
  describe("1. Invariants (129 LIVE_TOOLS, LOCKDOWN_ALLOWLIST, Timeout Alignment)", () => {
    it("preserves exact 129 unique LIVE_TOOLS declarations", () => {
      const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
      const uniqueNames = new Set(decls.map((d: any) => d.name));
      expect(decls.length).toBe(129);
      expect(uniqueNames.size).toBe(129);
    });

    it("preserves LOCKDOWN_ALLOWLIST unchanged", () => {
      expect(Array.from(LOCKDOWN_ALLOWLIST).sort()).toEqual([
        "getEmergencyStopStatus",
        "resetEmergencyStop",
        "triggerEmergencyStop",
      ]);
    });

    it("keeps Node DESKTOP_AGENT_TIMEOUT >= 25_000ms (above Python 20s default)", () => {
      expect(DESKTOP_AGENT_TIMEOUT).toBeGreaterThanOrEqual(25_000);
    });
  });

  // ── 2. Shell Chaining & CWD Validation ───────────────────────────────────
  describe("2. Shell Chaining & CWD Validation", () => {
    it("blocks command chaining (;, &&, ||, |, backticks, $(), &) in SecurityRiskEngine & PolicyEngine", async () => {
      const payloads = [
        "echo ok; whoami",
        "git status && calc",
        "npm test || whoami",
        "dir | findstr secret",
        "echo `whoami`",
        "echo $(whoami)",
        "echo a & whoami",
        "echo a\nwhoami",
      ];

      for (const command of payloads) {
        const risk = securityRiskEngine.calculateRisk("runShellCommand", { command }, localAdminCtx);
        expect(risk.level).toBe("CRITICAL");
        expect(risk.score).toBeGreaterThanOrEqual(95);

        const decision = await securityPolicyEngine.evaluateRequest("runShellCommand", { command }, localAdminCtx);
        expect(decision.allowed).toBe(false);
        expect(decision.decision).toBe("BLOCK");
      }
    });

    it("blocks invalid or out-of-workspace cwd in validateArguments", async () => {
      const badCwds = ["../../outside", "C:\\Windows\\System32", "\\\\server\\share", "C:\\"];
      for (const cwd of badCwds) {
        const res = await securityPolicyEngine.validateArguments("runShellCommand", {
          command: "echo ok",
          cwd,
        });
        expect(res.valid).toBe(false);
        expect(res.reason).toContain("ARGUMENT_VIOLATION");
      }
    });

    it("allows legitimate single-command arguments inside workspace", async () => {
      const res = await securityPolicyEngine.validateArguments("runShellCommand", {
        command: "npm test",
        cwd: ".",
      });
      expect(res.valid).toBe(true);
    });
  });

  // ── 3. API Authentication, RBAC & Workspace Containment ──────────────────
  describe("3. API Auth, RBAC, Emergency Stop & Workspace Containment", () => {
    it("rejects unauthenticated requests across /api/projects/* and /api/planner/*", async () => {
      const endpoints: Array<[string, string, unknown?]> = [
        ["GET", "/api/projects/active"],
        ["POST", "/api/projects/analyze", {}],
        ["GET", "/api/projects/architecture"],
        ["GET", "/api/projects/search?q=test"],
        ["GET", "/api/projects/git"],
        ["GET", "/api/projects/tasks"],
        ["POST", "/api/projects/tasks", { title: "T" }],
        ["PATCH", "/api/projects/tasks/123", { status: "done" }],
        ["DELETE", "/api/projects/tasks/123"],
        ["GET", "/api/projects"],
        ["POST", "/api/projects/active", { id: "p1" }],
        ["DELETE", "/api/projects/p1"],
        ["GET", "/api/planner/plans"],
        ["GET", "/api/planner/plans/nonexistent"],
        ["POST", "/api/planner/plans/nonexistent/execute"],
        ["POST", "/api/planner/plans/nonexistent/pause"],
        ["POST", "/api/planner/plans/nonexistent/resume"],
        ["POST", "/api/planner/plans/nonexistent/checkpoint", { checkpointId: "c", approved: true }],
        ["DELETE", "/api/planner/plans/nonexistent"],
      ];

      for (const [method, url, body] of endpoints) {
        const res = await fetch(`${baseUrl}${url}`, {
          method,
          headers: body ? { "Content-Type": "application/json" } : {},
          body: body ? JSON.stringify(body) : undefined,
        });
        expect(res.status, `${method} ${url} should require auth`).toBe(401);
      }
    });

    it("blocks read_only and guest roles from write operations on /api/projects/*, /api/planner/*, /api/coding/*", async () => {
      const writeRoutes: Array<[string, string, unknown]> = [
        ["POST", "/api/projects/analyze", {}],
        ["POST", "/api/projects/tasks", { title: "Unauthorized task" }],
        ["PATCH", "/api/projects/tasks/t1", { status: "done" }],
        ["DELETE", "/api/projects/tasks/t1", {}],
        ["POST", "/api/projects/active", { id: "p1" }],
        ["DELETE", "/api/projects/p1", {}],
        ["POST", "/api/planner/plans/p1/execute", {}],
        ["POST", "/api/planner/plans/p1/pause", {}],
        ["POST", "/api/planner/plans/p1/resume", {}],
        ["POST", "/api/planner/plans/p1/checkpoint", { checkpointId: "cp1", approved: true }],
        ["DELETE", "/api/planner/plans/p1", {}],
        ["POST", "/api/coding/process", { goal: "Inspect auth" }],
        ["POST", "/api/coding/apply", { changeSetId: "cs1", approvalToken: "tok1" }],
        ["POST", "/api/coding/reset", {}],
      ];

      for (const headers of [readOnlyHeaders, guestHeaders]) {
        for (const [method, url, body] of writeRoutes) {
          const res = await fetch(`${baseUrl}${url}`, {
            method,
            headers,
            body: JSON.stringify(body),
          });
          expect(res.status, `${method} ${url} must deny write role`).toBe(403);
        }
      }
    });

    it("blocks /api/projects/*, /api/planner/*, and /api/coding/* mutations during Emergency Stop & Lockdown", async () => {
      await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "p16_2_test" });
      for (const [method, url, body] of [
        ["POST", "/api/projects/tasks", { title: "x" }],
        ["POST", "/api/planner/plans/p1/execute", {}],
        ["POST", "/api/coding/process", { goal: "fix" }],
        ["POST", "/api/coding/apply", { changeSetId: "cs1", approvalToken: "tok1" }],
        ["POST", "/api/coding/reset", {}],
      ] as const) {
        const res = await fetch(`${baseUrl}${url}`, {
          method,
          headers: adminHeaders,
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(503);
      }

      await emergencyStopCoordinator.reset("p16_2_test_reset");
      securityPolicyEngine.setMode("LOCKDOWN");
      for (const [method, url, body] of [
        ["POST", "/api/projects/tasks", { title: "x" }],
        ["POST", "/api/planner/plans/p1/execute", {}],
        ["POST", "/api/coding/process", { goal: "fix" }],
        ["POST", "/api/coding/apply", { changeSetId: "cs1", approvalToken: "tok1" }],
        ["POST", "/api/coding/reset", {}],
      ] as const) {
        const res = await fetch(`${baseUrl}${url}`, {
          method,
          headers: adminHeaders,
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(423);
      }
    });

    it("prevents workspace escape in ProjectManager.analyzeProject and POST /api/projects/analyze", async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "myraa-p16-2-proj-"));
      try {
        const store = new ProjectStore(path.join(tmpDir, "projects.json"));
        const manager = new ProjectManager(store, tmpDir);

        await expect(manager.analyzeProject("..\\outside")).rejects.toThrow(/outside active workspace boundary/i);
        await expect(manager.analyzeProject("C:\\Windows\\System32")).rejects.toThrow(/outside active workspace boundary/i);
        expect(() => manager.setActiveWorkspace("..\\outside")).toThrow(/outside active workspace boundary/i);

        const httpEscape = await fetch(`${baseUrl}/api/projects/analyze`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ path: "C:\\Windows\\System32" }),
        });
        expect(httpEscape.status).toBe(403);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });

    it("preserves legitimate authenticated project & planner operations for standard/admin users", async () => {
      const listRes = await fetch(`${baseUrl}/api/projects`, { headers: standardHeaders });
      expect(listRes.status).toBe(200);

      const plansRes = await fetch(`${baseUrl}/api/planner/plans`, { headers: readOnlyHeaders });
      expect(plansRes.status).toBe(200);
    });
  });

  // ── 4. Confirmation, Token Redaction & Bypass Elimination ────────────────
  describe("4. Confirmation & Token Security", () => {
    it("redacts approvalToken and originalFileBackups from GET /api/coding/changeset and blocks guest", async () => {
      const procRes = await fetch(`${baseUrl}/api/coding/process`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ goal: "Fix auth issue in src/auth.ts", file: "src/auth.ts" }),
      });
      expect(procRes.status).toBe(200);

      const guestGet = await fetch(`${baseUrl}/api/coding/changeset`, { headers: guestHeaders });
      expect(guestGet.status).toBe(403);

      const getRes = await fetch(`${baseUrl}/api/coding/changeset`, { headers: adminHeaders });
      expect(getRes.status).toBe(200);
      const data = (await getRes.json()) as any;
      expect(data.changeSet).toBeDefined();
      expect(data.changeSet.approvalToken).toBeUndefined();
      expect(data.changeSet.originalFileBackups).toBeUndefined();
      expect(data.changeSet.hasApprovalToken).toBe(true);
    });

    it("rejects plain-text approvals ('yes', 'haan', 'ok') in SecurityPolicyEngine, ToolOrchestrator, and AutonomousCodingEngineer", async () => {
      for (const plain of ["yes", "haan", "ok", "approve", "confirm", "true"]) {
        const dec = await securityPolicyEngine.evaluateRequest(
          "modifyFile",
          { path: "README.md", content: "x", confirmationToken: plain },
          localAdminCtx,
          plain,
        );
        expect(dec.allowed).toBe(false);
        expect(dec.decision).toBe("BLOCK");
        expect(dec.reason).toContain("CONFIRMATION_INVALID");
      }

      // AutonomousCodingEngineer: plain-text "haan" or "yes" or changeSetId without token must NOT retrieve token from memory
      const planRes = await autonomousCodingEngineer.processRequest({
        goal: "Fix auth issue in src/auth.ts",
        file: "src/auth.ts",
      });
      expect(planRes.status).toBe("AWAITING_USER_APPROVAL");

      for (const attemptGoal of ["haan", "yes", "ok", "haan kar do"]) {
        const bypassRes = await autonomousCodingEngineer.processRequest({
          goal: attemptGoal,
          changeSetId: planRes.changeSet?.changeSetId,
        });
        expect(bypassRes.status).toBe("BLOCKED");
        expect(bypassRes.blockReason).toContain("APPROVAL_TOKEN_REQUIRED");
      }
    });

    it("never allows unlocked DesktopSecurityGate to bypass per-action confirmation in PolicyEngine, ToolOrchestrator, or StepExecutor", async () => {
      desktopSecurityGate.setPasscode("Phase16_2_StrongCode!");
      expect(desktopSecurityGate.verifyPasscode("Phase16_2_StrongCode!", "p16_2_admin").success).toBe(true);
      expect(desktopSecurityGate.isUnlocked()).toBe(true);

      // 1. SecurityPolicyEngine must still require confirmation for destructive/coding tools
      for (const [toolName, args] of [
        ["modifyFile", { path: "README.md", content: "x" }],
        ["writeCodeFile", { path: "app.py", content: "print(1)" }],
        ["deleteFile", { path: "temp.txt" }],
        ["runShellCommand", { command: "npm test" }],
      ] as const) {
        const dec = await securityPolicyEngine.evaluateRequest(toolName, { ...args }, localAdminCtx);
        expect(dec.allowed).toBe(false);
        expect(dec.decision).toBe("REQUIRE_CONFIRMATION");
        expect(dec.confirmationToken).toMatch(/^sora_conf_/);
      }

      // 2. ToolOrchestrator._handleDesktopTool direct call with unlocked gate & plain-text "yes" must block
      const orchestrator = new ToolOrchestrator();
      let resp: any = null;
      const mockSession: LiveSession = {
        sendToolResponse: (p) => {
          resp = p.functionResponses[0]?.response?.output;
        },
      };
      await (orchestrator as any)._handleDesktopTool(
        { name: "writeCodeFile", args: { path: "README.md", content: "test", checkpointId: "yes" } },
        mockSession,
      );
      expect(resp?.blocked).toBe(true);

      // 3. StepExecutor must block destructive step without valid consumed Checkpoint even when gate is unlocked
      const stepRes = await stepExecutor.executeStep({
        id: "step_p16_2",
        phase: "modify",
        status: "pending",
        description: "Modify README",
        toolName: "modifyFile",
        toolArgs: { path: "README.md", content: "test" },
        argsHash: "dummy",
        dependsOn: [],
        isDestructive: true,
        checkpointRequired: true,
        retryCount: 0,
        maxRetries: 0,
      });
      expect(stepRes.evaluation.status).toBe("critical_failure");
      expect(stepRes.error).toMatch(/No checkpoint token found/i);
    });

    it("rejects forged sora_conf_ in confirmCheckpoint and rejects pending (unapproved) planner checkpoints", async () => {
      const orchestrator = new ToolOrchestrator();
      let resp: any = null;
      const mockSession: LiveSession = {
        sendToolResponse: (p) => {
          resp = p.functionResponses[0]?.response?.output;
        },
      };

      await orchestrator.dispatch(
        {
          id: "fc_forged",
          name: "confirmCheckpoint",
          args: { checkpointId: "sora_conf_forged.payload", approved: true },
        },
        mockSession,
        () => {},
        "key",
        localAdminCtx,
      );
      expect(resp?.approved).toBe(false);
      expect(resp?.blocked).toBe(true);

      // Pending (not yet approved) planner checkpoint must be rejected by SecurityPolicyEngine
      const plan = await plannerCoordinator.createPlan("Update README.md safely");
      const modifyStep = plan.steps.find((s) => s.phase === "modify")!;
      const cp = checkpointManager.issue(plan.id, modifyStep, "high");
      expect(cp.status).toBe("pending");

      const pendingDec = await securityPolicyEngine.evaluateRequest(
        modifyStep.toolName,
        modifyStep.toolArgs,
        localAdminCtx,
        cp.id,
      );
      expect(pendingDec.allowed).toBe(false);
      expect(pendingDec.decision).toBe("BLOCK");
      expect(pendingDec.reason).toContain("CONFIRMATION_INVALID");
    });
  });
});
