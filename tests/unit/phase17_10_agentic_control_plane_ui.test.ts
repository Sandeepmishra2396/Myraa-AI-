import { describe, it, expect, beforeEach, afterEach } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import http from "http";
import os from "os";
import path from "path";
import fs from "fs";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { planStore } from "../../backend/planner/PlanStore.ts";
import { plannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";
import { type OrchestratedTaskPlan } from "../../backend/planner/TaskOrchestrator.ts";
import { checkpointManager, hashArgs } from "../../backend/planner/CheckpointManager.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine, LOCKDOWN_ALLOWLIST } from "../../backend/security/SecurityPolicyEngine.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import type { PlanStep } from "../../backend/planner/PlannerTypes.ts";
import {
  createControlPlaneApi,
  computeControlPlanePermissions,
  computeDagWaves,
  formatBudgetTelemetry,
  redactControlPlaneData,
  sanitizeControlPlaneText,
  type DagStepView,
} from "../../frontend/lib/controlPlaneClient.ts";
import { AgenticControlPlane } from "../../frontend/components/AgenticControlPlane.tsx";
import { SidebarPanels } from "../../frontend/components/SidebarPanels.tsx";

function makeStep(
  id: string,
  toolName: string,
  deps: string[] = [],
  isDestructive = false,
  toolArgs: Record<string, unknown> = {},
  overrides: Partial<PlanStep> = {},
): PlanStep {
  const args = Object.keys(toolArgs).length > 0 ? toolArgs : { path: `src/${id}.ts` };
  return {
    id,
    phase: isDestructive ? "modify" : "inspect",
    status: "pending",
    description: `Step ${id}`,
    toolName,
    toolArgs: args,
    argsHash: hashArgs(args),
    dependsOn: [...deps],
    isDestructive,
    checkpointRequired: isDestructive,
    retryCount: 0,
    maxRetries: isDestructive ? 0 : 3,
    ...overrides,
  };
}

describe("Phase 17.10 — Agentic Control Plane UI", () => {
  const createdPlanIds: string[] = [];
  let server: http.Server | null = null;
  let baseUrl = "";
  let tmpWorkspace: string;
  let origWorkspace: string | undefined;

  beforeEach(async () => {
    tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-p17-10-ws-"));
    origWorkspace = process.env.SORA_WORKSPACE_DIR;
    process.env.SORA_WORKSPACE_DIR = tmpWorkspace;

    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    checkpointManager.clearAll();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_10_setup");
    }
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
      baseUrl = "";
    }
    for (const id of createdPlanIds.splice(0, createdPlanIds.length)) {
      await plannerCoordinator.deletePlan(id).catch(() => {});
    }
    checkpointManager.clearAll();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase17_10_teardown");
    }
    securityPolicyEngine.resetForTesting();

    if (origWorkspace === undefined) {
      delete process.env.SORA_WORKSPACE_DIR;
    } else {
      process.env.SORA_WORKSPACE_DIR = origWorkspace;
    }
    try {
      fs.rmSync(tmpWorkspace, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  });

  // ── 1. Pure Logic: DAG Waves, Budget Telemetry, RBAC & Secret Redaction ───
  describe("1. DAG Wave Topology, Budget Telemetry, RBAC & Secret Scrubbing", () => {
    it("groups independent read-only steps into parallel waves and separates serialized destructive barriers", () => {
      const steps: DagStepView[] = [
        {
          stepId: "s-inspect-1",
          phase: "inspect",
          status: "completed",
          toolName: "readCodeFile",
          dependsOn: [],
          selectionReason: "Read file A",
          schedulingMode: "parallel_readonly",
          isDestructive: false,
          checkpointRequired: false,
        },
        {
          stepId: "s-inspect-2",
          phase: "inspect",
          status: "completed",
          toolName: "analyzeProject",
          dependsOn: [],
          selectionReason: "Scan tree",
          schedulingMode: "parallel_readonly",
          isDestructive: false,
          checkpointRequired: false,
        },
        {
          stepId: "s-modify-1",
          phase: "modify",
          status: "pending",
          toolName: "writeCodeFile",
          dependsOn: ["s-inspect-1", "s-inspect-2"],
          selectionReason: "Apply patch",
          schedulingMode: "serialized",
          isDestructive: true,
          checkpointRequired: true,
        },
      ];

      const waves = computeDagWaves(steps);
      expect(waves).toHaveLength(2);
      expect(waves[0].waveIndex).toBe(0);
      expect(waves[0].mode).toBe("parallel_readonly");
      expect(waves[0].steps.map((s) => s.stepId)).toEqual(["s-inspect-1", "s-inspect-2"]);
      expect(waves[1].waveIndex).toBe(1);
      expect(waves[1].mode).toBe("serialized");
      expect(waves[1].steps.map((s) => s.stepId)).toEqual(["s-modify-1"]);
    });

    it("never displays missing token cost as 0; marks unavailable telemetry UNVERIFIED", () => {
      const unverified = formatBudgetTelemetry({
        budget: { maxSteps: 10, maxToolCalls: 25, maxRetriesPerPlan: 3, maxWallClockMs: 60_000, maxParallelSteps: 2, maxCostTokens: 4000 },
        usage: {
          stepsStarted: 4,
          toolCalls: 9,
          retriesUsed: 1,
          elapsedWallClockMs: 1200,
          maxObservedConcurrency: 2,
          costTelemetryStatus: "UNVERIFIED",
          exhausted: false,
        },
        costTelemetryStatus: "UNVERIFIED (cost telemetry unavailable)",
      });
      expect(unverified.isTokenCostVerified).toBe(false);
      expect(unverified.tokenCostLabel).toContain("UNVERIFIED — Telemetry unavailable");
      expect(unverified.tokenCostLabel).not.toMatch(/^0\b/);
      expect(unverified.stepsLabel).toBe("4 / 10");
      expect(unverified.toolCallsLabel).toBe("9 / 25");

      const verified = formatBudgetTelemetry({
        budget: { maxCostTokens: 4000 },
        usage: { costTokens: 820, costTelemetryStatus: "VERIFIED", exhausted: true, exhaustedReason: "tool limit" },
        costTelemetryStatus: "VERIFIED (820/4000 tokens)",
      });
      expect(verified.isTokenCostVerified).toBe(true);
      expect(verified.tokenCostLabel).toBe("820 / 4000 tokens (VERIFIED)");
      expect(verified.exhausted).toBe(true);
      expect(verified.exhaustedReason).toBe("tool limit");
    });

    it("derives strict RBAC and halt/lockdown action boundaries without client-side bypass", () => {
      const guestPerms = computeControlPlanePermissions("guest", false, false);
      expect(guestPerms.canInspect).toBe(false);
      expect(guestPerms.canPauseResume).toBe(false);

      const roPerms = computeControlPlanePermissions("read_only", false, false);
      expect(roPerms.canInspect).toBe(true);
      expect(roPerms.canVerifyReadOnly).toBe(true);
      expect(roPerms.canPauseResume).toBe(false);
      expect(roPerms.canCancel).toBe(false);
      expect(roPerms.canConfirmCheckpoint).toBe(false);
      expect(roPerms.canRecoverPlan).toBe(false);
      expect(roPerms.canResetEmergencyStop).toBe(false);

      const stdStoppedPerms = computeControlPlanePermissions("standard", true, false);
      expect(stdStoppedPerms.canPauseResume).toBe(false);
      expect(stdStoppedPerms.canConfirmCheckpoint).toBe(false);
      expect(stdStoppedPerms.canRecoverPlan).toBe(false);
      expect(stdStoppedPerms.canCancel).toBe(true);
      expect(stdStoppedPerms.canResetEmergencyStop).toBe(false);

      const adminLockdownPerms = computeControlPlanePermissions("admin", false, true);
      expect(adminLockdownPerms.canPauseResume).toBe(false);
      expect(adminLockdownPerms.canResetEmergencyStop).toBe(true);
    });

    it("strips protected toolArgs, approval/recovery tokens, and API secrets from state payloads", () => {
      const dirty = {
        planId: "p1",
        toolArgs: { path: "/etc/passwd", token: "secret" },
        confirmationToken: "sora_conf_abc123456789",
        rollbackToken: "sora_tok_xyz987654",
        summary: "Failed with sora_conf_LEAKED_12345 and sk-proj-SECRETKEY1234567890ABCD + Bearer jwt.secret.tok",
      };
      const cleaned = redactControlPlaneData(dirty);
      expect(cleaned.toolArgs).toBe("[REDACTED_PROTECTED_FIELD]");
      expect(cleaned.confirmationToken).toBe("[REDACTED_PROTECTED_FIELD]");
      expect(cleaned.rollbackToken).toBe("[REDACTED_PROTECTED_FIELD]");
      const s = JSON.stringify(cleaned);
      expect(s).not.toContain("sora_conf_");
      expect(s).not.toContain("sora_tok_");
      expect(s).not.toContain("sk-proj-SECRETKEY1234567890ABCD");
      expect(s).not.toContain("jwt.secret.tok");
      expect(sanitizeControlPlaneText("Bearer top.secret.jwt")).toBe("Bearer [REDACTED]");
    });
  });

  // ── 2. Control Plane HTTP API Integration (Auth, Pagination, RBAC, Controls, Lockdowns) ──
  describe("2. Live Control Plane Client -> Express Gateway Integration", () => {
    it("supports paginated list, filter/search, detail inspection, read-only verify, RBAC denial, Emergency Stop, Lockdown & checkpoint confirmation", async () => {
      const app = createHttpApp();
      await new Promise<void>((resolve) => {
        server = app.listen(0, "127.0.0.1", () => {
          const addr = server!.address() as any;
          baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });

      const mkAuth = (id: string, role: "admin" | "standard" | "read_only" | "guest") => {
        const s = identityAuthManager.createSession({
          deviceId: `dev_${id}`,
          identityId: id,
          role,
          ipAddress: "127.0.0.1",
          userAgent: "vitest-p17-10",
        });
        return () => ({ Authorization: `Bearer ${s.tokens.accessToken}` });
      };

      const ownerAuth = mkAuth("cp_owner", "standard");
      const roAuth = mkAuth("cp_ro", "read_only");
      const guestAuth = mkAuth("cp_guest", "guest");
      const adminAuth = mkAuth("cp_admin", "admin");

      const f = path.join(tmpWorkspace, "cp_verified.txt");
      fs.writeFileSync(f, "ok", "utf8");
      const now = new Date().toISOString();

      // Plan 1: completed with wave scheduling + verified budget
      const p1Steps = [
        makeStep("p1-s1", "readCodeFile", [], false, { path: f }, {
          status: "completed",
          verificationStatus: "verified_success",
          waveScheduledMode: "parallel_readonly",
          selectionReason: "Read file before summarize",
          assignedAgent: "inspector_agent",
          executionAttemptId: "att_1",
          completedAt: now,
        }),
        makeStep("p1-s2", "writeCodeFile", ["p1-s1"], true, { path: f, content: "ok", apiKey: "sk-proj-SECRET1234567890ABCDEF" }, {
          status: "completed",
          verificationStatus: "verified_success",
          waveScheduledMode: "serialized",
          assignedAgent: "coder_agent",
          executionAttemptId: "att_2",
          completedAt: now,
        }),
      ];
      const p1: OrchestratedTaskPlan = {
        id: "cp_plan_1",
        ownerId: "cp_owner",
        ownerRole: "standard",
        goal: {
          id: "g1",
          rawInput: "Search target alpha",
          objective: "Search target alpha",
          category: "feature",
          priority: "critical",
          scope: { targetFiles: [f], symbols: [], maxModifiableFiles: 1 },
          expectedOutcomes: [{ description: "File ok", verificationHint: "Check" }],
          requiresModification: true,
          createdAt: now,
        },
        status: "completed",
        steps: p1Steps,
        executionLog: [],
        artifacts: [f],
        version: 2,
        checkpoints: [],
        consistencyStatus: "CONSISTENT",
        recoveryResults: [
          {
            recoveryId: "rec_cp_1",
            failureId: "fail_cp_1",
            strategyId: "ROLLBACK_CHANGESET",
            status: "SUCCESS",
            stepId: "p1-s2",
            executed: true,
            rollbackVerified: true,
            timestamp: Date.now(),
          },
        ],
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      };

      // Plan 2: waiting_for_approval with active CheckpointManager entry
      const p2Write = makeStep("p2-mod", "writeCodeFile", [], true, { path: f, content: "v2" }, {
        status: "pending",
      });
      const p2: OrchestratedTaskPlan = {
        id: "cp_plan_2",
        ownerId: "cp_owner",
        ownerRole: "standard",
        goal: {
          id: "g2",
          rawInput: "Apply checkpointed update",
          objective: "Apply checkpointed update",
          category: "feature",
          priority: "high",
          scope: { targetFiles: [f], symbols: [], maxModifiableFiles: 1 },
          expectedOutcomes: [{ description: "Updated", verificationHint: "Check" }],
          requiresModification: true,
          createdAt: now,
        },
        status: "waiting_for_approval",
        steps: [p2Write],
        executionLog: [],
        artifacts: [],
        version: 1,
        checkpoints: [],
        consistencyStatus: "CONSISTENT",
        createdAt: new Date(Date.now() + 1000).toISOString(),
        updatedAt: new Date(Date.now() + 1000).toISOString(),
      };
      const cp = checkpointManager.issue(p2.id, p2Write, "medium");
      p2Write.checkpointId = cp.id;
      p2.pendingCheckpointId = cp.id;
      checkpointManager.syncPlanPersistence(p2);

      // Plan 3: outcome_unknown plan
      const p3: OrchestratedTaskPlan = {
        id: "cp_plan_3",
        ownerId: "cp_owner",
        ownerRole: "standard",
        goal: {
          id: "g3",
          rawInput: "Uncertain recovery task",
          objective: "Uncertain recovery task",
          category: "bugfix",
          priority: "low",
          scope: { targetFiles: [], symbols: [], maxModifiableFiles: 1 },
          expectedOutcomes: [{ description: "Resolved", verificationHint: "Check" }],
          requiresModification: false,
          createdAt: now,
        },
        status: "outcome_unknown",
        uncertainStepIds: ["p3-s1"],
        steps: [makeStep("p3-s1", "readCodeFile", [], false, { path: f }, { status: "outcome_unknown", verificationStatus: "outcome_unknown" })],
        executionLog: [],
        artifacts: [],
        version: 1,
        checkpoints: [],
        consistencyStatus: "UNVERIFIED",
        createdAt: new Date(Date.now() + 2000).toISOString(),
        updatedAt: new Date(Date.now() + 2000).toISOString(),
      };

      createdPlanIds.push(p1.id, p2.id, p3.id);
      await planStore.savePlan(p1);
      await planStore.savePlan(p2);
      await planStore.savePlan(p3);

      const ownerClient = createControlPlaneApi({ baseUrl, getAuthHeaders: ownerAuth });
      const roClient = createControlPlaneApi({ baseUrl, getAuthHeaders: roAuth });
      const guestClient = createControlPlaneApi({ baseUrl, getAuthHeaders: guestAuth });
      const adminClient = createControlPlaneApi({ baseUrl, getAuthHeaders: adminAuth });

      // Security/role discovery
      const ownerSec = await ownerClient.fetchSecurityAndRole();
      expect(ownerSec.callerRole).toBe("standard");
      expect(ownerSec.emergencyStopActive).toBe(false);

      // Bounded pagination (page 1 & 2, limit 2)
      const listP1 = await ownerClient.listPlans({ page: 1, limit: 2 });
      expect(listP1.ok).toBe(true);
      if (listP1.ok) {
        expect(listP1.data.plans).toHaveLength(2);
        expect(listP1.data.pagination.totalCount).toBe(3);
        expect(listP1.data.pagination.hasMore).toBe(true);
      }

      // Search & status filtering
      const searchAlpha = await ownerClient.listPlans({ search: "alpha" });
      expect(searchAlpha.ok).toBe(true);
      if (searchAlpha.ok) {
        expect(searchAlpha.data.plans).toHaveLength(1);
        expect(searchAlpha.data.plans[0].id).toBe("cp_plan_1");
        expect(searchAlpha.data.plans[0].priority).toBe("critical");
      }

      // Enriched PlanExplanationDetail includes priority, recoveryAttempts, approvalCheckpoints, dagRationale without exposing raw toolArgs/secrets
      const detailRes = await ownerClient.getPlanExplanation("cp_plan_1");
      expect(detailRes.ok).toBe(true);
      if (detailRes.ok) {
        expect(detailRes.data.explanation.priority).toBe("critical");
        expect(detailRes.data.explanation.recoveryAttempts?.[0].rollbackVerified).toBe(true);
        expect(JSON.stringify(detailRes.data.explanation)).not.toContain("sk-proj-SECRET1234567890ABCDEF");
      }

      // GET /api/planner/plans/:id redacts secrets too
      const rawPlanHttp = await fetch(`${baseUrl}/api/planner/plans/cp_plan_1`, { headers: ownerAuth() });
      expect(rawPlanHttp.status).toBe(200);
      expect(await rawPlanHttp.text()).not.toContain("sk-proj-SECRET1234567890ABCDEF");

      // Guest role blocked (403)
      const guestList = await guestClient.listPlans({ page: 1, limit: 5 });
      expect(guestList.ok).toBe(false);
      if ("error" in guestList) expect(guestList.error.isForbidden).toBe(true);

      // read_only caller blocked from cancelling/resuming/checkpoint (403)
      const roCancel = await roClient.cancelPlan("cp_plan_2", "Should fail");
      expect(roCancel.ok).toBe(false);
      if ("error" in roCancel) expect(roCancel.error.isForbidden).toBe(true);

      // Stale/invalid transition (cannot cancel already-completed plan -> 409)
      const staleCancel = await ownerClient.cancelPlan("cp_plan_1", "Too late");
      expect(staleCancel.ok).toBe(false);
      if ("error" in staleCancel) expect(staleCancel.error.isStaleConflict).toBe(true);

      // Emergency Stop blocks checkpoint approval, non-admin cannot reset, admin can reset
      const stopTrig = await ownerClient.triggerEmergencyStop("UI Emergency Halt Test");
      expect(stopTrig.ok).toBe(true);
      const secActive = await ownerClient.fetchSecurityAndRole();
      expect(secActive.emergencyStopActive).toBe(true);

      const blockedDuringStop = await ownerClient.confirmCheckpoint("cp_plan_2", cp.id, true, "Blocked");
      expect(blockedDuringStop.ok).toBe(false);
      if ("error" in blockedDuringStop) expect(blockedDuringStop.error.isEmergencyStop).toBe(true);

      const nonAdminReset = await ownerClient.resetEmergencyStop();
      expect(nonAdminReset.ok).toBe(false);
      if ("error" in nonAdminReset) expect(nonAdminReset.error.isForbidden).toBe(true);

      const adminReset = await adminClient.resetEmergencyStop();
      expect(adminReset.ok).toBe(true);

      // Security Lockdown returns 423 (isLockdown) on checkpoint/resume controls
      securityPolicyEngine.setMode("LOCKDOWN");
      const lockdownSec = await ownerClient.fetchSecurityAndRole();
      expect(lockdownSec.lockdownActive).toBe(true);
      const blockedDuringLockdown = await ownerClient.confirmCheckpoint("cp_plan_2", cp.id, true, "Blocked by lockdown");
      expect(blockedDuringLockdown.ok).toBe(false);
      if ("error" in blockedDuringLockdown) expect(blockedDuringLockdown.error.isLockdown).toBe(true);
      securityPolicyEngine.resetForTesting();

      // Reject pending checkpoint validly after system resumes normal mode
      const rejectCp = await ownerClient.confirmCheckpoint("cp_plan_2", cp.id, false, "Rejected via Control Plane UI");
      expect(rejectCp.ok).toBe(true);
      if (rejectCp.ok) expect(rejectCp.data.status).toBe("cancelled");

      // Read-only verify on uncertain plan returns verified=false cleanly
      const verifyUncertain = await ownerClient.verifyPlanReadOnly("cp_plan_3");
      expect(verifyUncertain.ok).toBe(true);
      if (verifyUncertain.ok) {
        expect(verifyUncertain.data.verified).toBe(false);
        expect(verifyUncertain.data.consistencyStatus).toBe("UNVERIFIED");
      }
    });
  });

  // ── 3. Accessible React Component Rendering & Navigation Integration ──────
  describe("3. React Accessibility & Navigation Smoke Checks", () => {
    it("renders AgenticControlPlane dialog with accessible semantics, filters, controls, and SidebarPanels entry", () => {
      const html = renderToStaticMarkup(
        React.createElement(AgenticControlPlane, {
          isOpen: true,
          onClose: () => {},
          getAuthHeaders: () => ({}),
        }),
      );
      expect(html).toContain('role="dialog"');
      expect(html).toContain('aria-modal="true"');
      expect(html).toContain("MYRAA AGENTIC CONTROL PLANE");
      expect(html).toContain('data-testid="cp-search-input"');
      expect(html).toContain('data-testid="cp-status-filter"');
      expect(html).toContain('data-testid="cp-consistency-filter"');
      expect(html).toContain('data-testid="cp-emergency-stop-btn"');

      const navHtml = renderToStaticMarkup(
        React.createElement(SidebarPanels, {
          showChat: false,
          showMemoryDashboard: false,
          showProjectsDashboard: false,
          showResearchWorkspace: false,
          showAgentWorkspace: false,
          showControlPlane: true,
          showControlHub: false,
          showVisionModal: false,
          showSettings: false,
          settingsRequestedTab: "general",
          continuousScreenEnabled: false,
          isScreenSharing: false,
          chatMessageCount: 0,
          memoryCount: 0,
          hasLastCodeChange: false,
          themeMode: "dark",
          wakeWordEnabled: false,
          isRemoteHost: false,
          desktopGateInfo: null,
          onNavigateHome: () => {},
          onToggleChat: () => {},
          onOpenMemory: () => {},
          onOpenProjects: () => {},
          onOpenResearch: () => {},
          onOpenVision: () => {},
          onOpenAgents: () => {},
          onOpenControlPlane: () => {},
          onOpenControl: () => {},
          onOpenAllSettings: () => {},
          onOpenSettingsSection: () => {},
          onCloseMobileSidebar: () => {},
        }),
      );
      expect(navHtml).toContain('data-testid="nav-control-plane-btn"');
      expect(navHtml).toContain("PLANS &amp; DAG");
    });
  });

  // ── 4. Invariants ─────────────────────────────────────────────────────────
  describe("4. Invariants", () => {
    it("preserves exactly 129 unique LIVE_TOOLS and unchanged LOCKDOWN_ALLOWLIST", () => {
      const decls = LIVE_TOOLS[0].functionDeclarations;
      expect(decls).toHaveLength(129);
      const uniqueNames = new Set(decls.map((d) => d.name));
      expect(uniqueNames.size).toBe(129);
      expect([...LOCKDOWN_ALLOWLIST].sort()).toEqual([
        "getEmergencyStopStatus",
        "resetEmergencyStop",
        "triggerEmergencyStop",
      ]);
    });
  });
});
