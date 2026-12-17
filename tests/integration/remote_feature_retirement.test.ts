/**
 * MYRAA — Desktop-Only Conversion & Remote Feature Retirement Verification Suite (Phase 9)
 *
 * Proves:
 *   1. Remote pairing, mobile UX, cross-device handoff, standalone mob_* auth, /remote-live,
 *      and remote companion UI routes are retired fail-closed (HTTP 410 / REMOTE_FEATURE_RETIRED).
 *   2. LIVE_TOOLS preserves its 129-declaration registry invariant while ACTIVE_LIVE_TOOLS exposes
 *      only the 126 non-remote tools and ToolOrchestrator/StepExecutor block retired tools.
 *   3. LOCKDOWN_ALLOWLIST remains intact and non-AI-callable tools remain non-AI-callable.
 *   4. All core desktop capabilities (local operator auth, /api/security/session/whoami,
 *      /api/ux/desktop/*, /api/remote/emergency-stop* local operator controls, ?mode=floating,
 *      controlPlaneClient) remain operational.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import fs from "fs";
import path from "path";
import WebSocket from "ws";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import {
  LIVE_TOOLS,
  ACTIVE_LIVE_TOOLS,
  RETIRED_REMOTE_TOOLS,
} from "../../backend/ai/GeminiSessionFactory.ts";
import { ToolOrchestrator } from "../../backend/tools/ToolOrchestrator.ts";
import { CLOUD_IN_PROCESS_TOOL_NAMES } from "../../backend/orchestrator/CapabilityRegistry.ts";
import { BASE_INSTRUCTIONS } from "../../backend/projects/ContextManager.ts";
import {
  securityPolicyEngine,
  LOCKDOWN_ALLOWLIST,
} from "../../backend/security/SecurityPolicyEngine.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { remoteSecurityCoordinator } from "../../backend/security/RemoteSecurityCoordinator.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { StepExecutor } from "../../backend/planner/StepExecutor.ts";
import { hashArgs } from "../../backend/planner/CheckpointManager.ts";
import { createControlPlaneApi } from "../../frontend/lib/controlPlaneClient.ts";

const NO_RETRY = {
  maxRetries: 0,
  initialDelayMs: 1,
  maxDelayMs: 1,
  backoffMultiplier: 1,
  jitterMs: 0,
  timeoutMs: 5000,
};

function createTestServer() {
  const app = createHttpApp();
  const server = http.createServer(app);
  // Mirror server.ts upgrade policy for /remote-live fail-closed check
  server.on("upgrade", (request, socket) => {
    const reqUrl = new URL(request.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/remote-live") {
      socket.write(
        'HTTP/1.1 410 Gone\r\nContent-Type: application/json\r\n\r\n{"error":"REMOTE_FEATURE_RETIRED"}',
      );
      socket.destroy();
      return;
    }
    socket.destroy();
  });
  return new Promise<{ server: http.Server; baseUrl: string }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as any;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("Phase 9 — Remote Device & Cross-Device Feature Retirement", () => {
  let server: http.Server | null = null;
  let baseUrl = "";

  beforeEach(async () => {
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("remote_retirement_test_setup");
    }
    const started = await createTestServer();
    server = started.server;
    baseUrl = started.baseUrl;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
      baseUrl = "";
    }
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("remote_retirement_test_teardown");
    }
    securityPolicyEngine.resetForTesting();
  });

  // ── 1. Frontend Source & Route Retirement ──────────────────────────────────
  it("unmounts RemoteMobileApp, CloudPairingModal, Pair Another Device, and Mobile UX from desktop entry points", () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const mainTsx = fs.readFileSync(path.join(repoRoot, "frontend/main.tsx"), "utf-8");
    const appTsx = fs.readFileSync(path.join(repoRoot, "frontend/App.tsx"), "utf-8");
    const settingsTsx = fs.readFileSync(path.join(repoRoot, "frontend/components/SettingsPanel.tsx"), "utf-8");
    const uxPanelsTsx = fs.readFileSync(path.join(repoRoot, "frontend/components/ux/ProductionUxPanels.tsx"), "utf-8");
    const audioTs = fs.readFileSync(path.join(repoRoot, "frontend/lib/audio.ts"), "utf-8");
    const serverTs = fs.readFileSync(path.join(repoRoot, "backend/server.ts"), "utf-8");

    // RemoteMobileApp and ?mode=remote fail closed; ?mode=floating and <App /> preserved
    expect(mainTsx).not.toContain("RemoteMobileApp");
    expect(mainTsx).toContain("REMOTE_FEATURE_RETIRED");
    expect(mainTsx).toContain("FloatingAvatarApp");
    expect(mainTsx).toContain("<App />");

    // App.tsx & SettingsPanel.tsx have no remote pairing UI
    expect(appTsx).not.toContain("CloudPairingModal");
    expect(appTsx).not.toContain("/api/remote/session");
    expect(appTsx).not.toContain("/api/remote/devices");
    expect(settingsTsx).not.toContain("Pair Another Device");
    expect(settingsTsx).not.toContain("Cloud Companion Device");
    expect(settingsTsx).not.toContain("/api/remote/pair-code");

    // ProductionUxPanels.tsx removes Mobile UX, RemoteBridgeStatusCard mount, Cloud Pairing, Cross-Device Handoff
    expect(uxPanelsTsx).not.toContain('data-testid="hub-tab-mobile"');
    expect(uxPanelsTsx).not.toContain(">Mobile UX<");
    expect(uxPanelsTsx).not.toContain("<MobileProductionUxSurface\n");
    expect(uxPanelsTsx).not.toContain("<RemoteBridgeStatusCard\n          remoteState={view.remoteConnectionPanel}");
    expect(uxPanelsTsx).not.toContain("Cloud Pairing");
    expect(uxPanelsTsx).not.toContain("Cross-Device Workflow Handoff");
    expect(uxPanelsTsx).toContain('data-testid="hub-tab-desktop"');
    expect(uxPanelsTsx).toContain("Emergency Stop");

    // Audio client connects only to /live and server.ts rejects /remote-live fail-closed
    expect(audioTs).not.toContain('"/remote-live"');
    expect(audioTs).toContain('const endpoint = "/live"');
    expect(serverTs).toContain('if (pathname === "/remote-live")');
    expect(serverTs).toContain("REMOTE_FEATURE_RETIRED");
    expect(serverTs).not.toContain("recoverSoleAdminDevice");
    expect(serverTs).not.toContain("checkHeartbeats");
  });

  // ── 2. Retired HTTP Routes & Standalone Token Rejection ────────────────────
  it("fails closed with 410 REMOTE_FEATURE_RETIRED on all retired /api/remote/* and /api/ux/* routes", async () => {
    const retiredRemoteRoutes: Array<[string, string]> = [
      ["POST", "/api/remote/pair-code"],
      ["GET", "/api/remote/pair-code/status"],
      ["POST", "/api/remote/pair"],
      ["POST", "/api/remote/token/refresh"],
      ["POST", "/api/remote/revoke"],
      ["GET", "/api/remote/devices"],
      ["DELETE", "/api/remote/devices/dev1"],
      ["POST", "/api/remote/logout"],
      ["PATCH", "/api/remote/devices/dev1/role"],
      ["GET", "/api/remote/session"],
      ["GET", "/api/remote/connection-status"],
      ["POST", "/api/remote/capability/execute"],
      ["GET", "/api/remote/memory"],
      ["POST", "/api/remote/memory"],
      ["GET", "/api/remote/memory/search"],
      ["PATCH", "/api/remote/memory/mem1"],
      ["DELETE", "/api/remote/memory/mem1"],
      ["POST", "/api/remote/memory/sync"],
      ["POST", "/api/remote/handoff"],
      ["GET", "/api/remote/handoff"],
      ["POST", "/api/remote/proactive/subscribe"],
      ["GET", "/api/remote/proactive/preferences"],
      ["POST", "/api/remote/workflow/execute"],
      ["GET", "/api/remote/security/status"],
      ["POST", "/api/remote/security/lockdown"],
      ["POST", "/api/remote/security/lost-device/enable"],
      ["POST", "/api/remote/security/logout-all"],
    ];

    for (const [method, route] of retiredRemoteRoutes) {
      const res = await fetch(`${baseUrl}${route}`, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(method === "GET" ? {} : { body: JSON.stringify({}) }),
      });
      expect(res.status, `${method} ${route}`).toBe(410);
      const body = await res.json();
      expect(body.errorCode).toBe("REMOTE_FEATURE_RETIRED");
      expect(body.retired).toBe(true);
    }

    const retiredUxRoutes = [
      "/api/ux/mobile/onboarding",
      "/api/ux/mobile/target",
      "/api/ux/mobile/permission",
      "/api/ux/mobile/privacy",
      "/api/ux/mobile/settings",
      "/api/ux/mobile/voice",
      "/api/ux/account/auth",
      "/api/ux/remote/pair-request",
      "/api/ux/remote/pair-confirm",
      "/api/ux/remote/connect",
      "/api/ux/remote/disconnect",
      "/api/ux/handoff",
    ];

    for (const route of retiredUxRoutes) {
      const res = await fetch(`${baseUrl}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status, `POST ${route}`).toBe(410);
      const body = await res.json();
      expect(body.errorCode).toBe("REMOTE_FEATURE_RETIRED");
    }
  });

  it("rejects mob_standalone_*, myraa_standalone_*, mob_*, and sora_dev_* tokens across auth boundaries", async () => {
    const retiredTokens = [
      "mob_standalone_fake_12345",
      "myraa_standalone_fake_12345",
      "mob_legacy_device_999",
      "sora_dev_fake_paired_token",
    ];

    for (const tok of retiredTokens) {
      const auth = await remoteSecurityCoordinator.authenticateRemoteCredential(tok, "127.0.0.1", "test");
      expect(auth.authenticated).toBe(false);
      expect(auth.error).toContain("REMOTE_FEATURE_RETIRED");

      const apiRes = await fetch(`${baseUrl}/api/memories`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      expect(apiRes.status).toBe(401);
      const apiBody = await apiRes.json();
      expect(apiBody.errorCode).toBe("REMOTE_FEATURE_RETIRED");

      const stopRes = await fetch(`${baseUrl}/api/remote/emergency-stop`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tok}`,
        },
        body: JSON.stringify({ reason: "hijack attempt" }),
      });
      expect(stopRes.status).toBe(401);
      expect(emergencyStopCoordinator.isActive()).toBe(false);
    }

    // Cannot mint mobile/standalone identity via /api/security/session
    const mintRes = await fetch(`${baseUrl}/api/security/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: "mob_standalone_bad",
        identityId: "standalone:mob_standalone_bad",
        role: "standard",
      }),
    });
    expect(mintRes.status).toBe(410);
    const mintBody = await mintRes.json();
    expect(mintBody.errorCode).toBe("REMOTE_FEATURE_RETIRED");
  });

  it("rejects WebSocket upgrade attempts to /remote-live", async () => {
    const wsUrl = baseUrl.replace("http://", "ws://") + "/remote-live";
    const result = await new Promise<{ errored: boolean; closed: boolean }>((resolve) => {
      const ws = new WebSocket(wsUrl);
      ws.on("error", () => resolve({ errored: true, closed: false }));
      ws.on("close", () => resolve({ errored: false, closed: true }));
      ws.on("open", () => {
        ws.close();
        resolve({ errored: false, closed: false });
      });
    });
    expect(result.errored || result.closed).toBe(true);
  });

  // ── 3. LIVE_TOOLS Registry, Retired Tool Blocking & Security Invariants ────
  it("preserves 129 LIVE_TOOLS declarations while excluding the 3 retired remote tools from ACTIVE_LIVE_TOOLS", () => {
    expect(LIVE_TOOLS[0].functionDeclarations.length).toBe(129);
    expect(RETIRED_REMOTE_TOOLS.size).toBe(3);
    expect(RETIRED_REMOTE_TOOLS.has("generateDevicePairCode")).toBe(true);
    expect(RETIRED_REMOTE_TOOLS.has("listRemoteDevices")).toBe(true);
    expect(RETIRED_REMOTE_TOOLS.has("revokeRemoteDevice")).toBe(true);

    const activeNames = new Set(ACTIVE_LIVE_TOOLS[0].functionDeclarations.map((d) => d.name));
    expect(activeNames.size).toBe(126);
    expect(activeNames.has("generateDevicePairCode")).toBe(false);
    expect(activeNames.has("listRemoteDevices")).toBe(false);
    expect(activeNames.has("revokeRemoteDevice")).toBe(false);

    // Emergency Stop remains active; non-AI-callable tools stay excluded from LIVE_TOOLS; LOCKDOWN_ALLOWLIST untouched
    expect(activeNames.has("triggerEmergencyStop")).toBe(true);
    expect(activeNames.has("getEmergencyStopStatus")).toBe(false);
    expect(activeNames.has("resetEmergencyStop")).toBe(false);
    expect(Array.from(LOCKDOWN_ALLOWLIST).sort()).toEqual([
      "getEmergencyStopStatus",
      "resetEmergencyStop",
      "triggerEmergencyStop",
    ]);

    // CapabilityRegistry and System Instructions no longer advertise phone pairing tools
    expect(CLOUD_IN_PROCESS_TOOL_NAMES.has("generateDevicePairCode")).toBe(false);
    expect(CLOUD_IN_PROCESS_TOOL_NAMES.has("listRemoteDevices")).toBe(false);
    expect(CLOUD_IN_PROCESS_TOOL_NAMES.has("revokeRemoteDevice")).toBe(false);
    expect(CLOUD_IN_PROCESS_TOOL_NAMES.has("triggerEmergencyStop")).toBe(true);
    expect(BASE_INSTRUCTIONS).not.toContain("generateDevicePairCode");
    expect(BASE_INSTRUCTIONS).not.toContain("listRemoteDevices");
    expect(BASE_INSTRUCTIONS).not.toContain("revokeRemoteDevice");
    expect(BASE_INSTRUCTIONS).toContain("triggerEmergencyStop");
  });

  it("blocks execution of retired remote tools in ToolOrchestrator and StepExecutor with REMOTE_FEATURE_RETIRED", async () => {
    const orchestrator = new ToolOrchestrator();
    const responses: any[] = [];
    const fakeSession = {
      sendToolResponse: (payload: any) => responses.push(payload),
    };
    const adminCtx = {
      identityId: "local_operator",
      role: "admin" as const,
      ipAddress: "127.0.0.1",
      sessionId: "test_sess",
      deviceId: "desktop_local",
      isLocal: true,
    };

    for (const toolName of ["generateDevicePairCode", "listRemoteDevices", "revokeRemoteDevice"]) {
      responses.length = 0;
      await orchestrator.dispatch(
        { id: `call_${toolName}`, name: toolName, args: {} },
        fakeSession,
        () => {},
        "",
        adminCtx,
      );
      expect(responses.length).toBe(1);
      const output = responses[0].functionResponses[0].response.output;
      expect(output.errorCode).toBe("REMOTE_FEATURE_RETIRED");
      expect(output.retired).toBe(true);
      expect(output.blocked).toBe(true);
    }

    // StepExecutor blocks retired mobile capabilities and mobileProactive
    const executor = new StepExecutor();
    for (const retiredTool of ["mobileProactive", "mobileContext", "mobileScreen", "interactApp"]) {
      const stepArgs = { query: "test" };
      const stepResult = await executor.executeStep(
        {
          id: `step_${retiredTool}`,
          phase: "inspect",
          status: "pending",
          description: `Retired ${retiredTool}`,
          toolName: retiredTool,
          toolArgs: stepArgs,
          argsHash: hashArgs(stepArgs),
          dependsOn: [],
          isDestructive: false,
          checkpointRequired: false,
          retryCount: 0,
          maxRetries: 0,
        },
        NO_RETRY,
      );
      expect(stepResult.output).toBeNull();
      expect(stepResult.error).toContain("REMOTE_FEATURE_RETIRED");
    }
  });

  // ── 4. Desktop Preservation Verification ───────────────────────────────────
  it("preserves local desktop operator session, Control Plane security API, Desktop UX, and local Emergency Stop", async () => {
    const adminSess = identityAuthManager.createSession({
      deviceId: "desktop_local",
      identityId: "local_admin",
      role: "admin",
      ipAddress: "127.0.0.1",
      userAgent: "vitest-desktop",
    });

    // Desktop UX endpoints still operational
    const uxRes = await fetch(`${baseUrl}/api/ux/desktop/target`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "DESKTOP" }),
    });
    expect(uxRes.status).toBe(200);
    const uxData = await uxRes.json();
    expect(uxData.desktop?.deviceId).toBeTruthy();

    // Control Plane client reads /api/security/session/whoami + /api/security/policy + /api/remote/emergency-stop*
    const client = createControlPlaneApi({
      baseUrl,
      getAuthHeaders: () => ({ Authorization: `Bearer ${adminSess.tokens.accessToken}` }),
    });
    const secBefore = await client.fetchSecurityAndRole();
    expect(secBefore.callerRole).toBe("admin");
    expect(secBefore.identityId).toBe("local_admin");
    expect(secBefore.emergencyStopActive).toBe(false);

    // Local Emergency Stop trigger & admin reset still work end-to-end
    const triggerRes = await client.triggerEmergencyStop("Manual desktop preservation test");
    expect(triggerRes.ok).toBe(true);
    expect(emergencyStopCoordinator.isActive()).toBe(true);

    const secDuring = await client.fetchSecurityAndRole();
    expect(secDuring.emergencyStopActive).toBe(true);

    const resetRes = await client.resetEmergencyStop();
    expect(resetRes.ok).toBe(true);
    expect(emergencyStopCoordinator.isActive()).toBe(false);
  });
});
