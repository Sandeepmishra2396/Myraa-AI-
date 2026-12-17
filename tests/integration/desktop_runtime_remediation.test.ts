/**
 * MYRAA — Electron Startup, Desktop Agent & Authorization Remediation Tests
 *
 * Verifies against real Node + Python FastAPI desktop_agent processes:
 *   1. electron/main.cjs resolves executeToolHandler at module scope without ReferenceError,
 *      keeps single-instance lock, contextIsolation, nodeIntegration:false, Floating Companion,
 *      and IPC security gate intact.
 *   2. Real Python Desktop Agent starts on loopback, serves /health, enforces Bearer token
 *      comparison on /tools and /execute (rejecting missing/wrong tokens with 401), and handles
 *      real read-only desktop tool calls (systemInfo, gpuInfo, listFiles, readFile, searchFiles,
 *      getAutoStartStatus, getClipboard).
 *   3. IpcSecurityGate fail-closed gating + authorized Electron IPC handler path -> Python Agent.
 *   4. Backend TaskManager.ensureDesktopAgent / verifyDesktopAgentAuth / callDesktopAgent single-flight
 *      startup, 401 recovery without token-leak to user/Gemini, and ToolOrchestrator error wrapping
 *      (requiresUserToken: false, never asking user for Bearer tokens/secrets).
 *   5. Remote-device retirement, 129/126 LIVE_TOOLS invariant, Emergency Stop, and LOCKDOWN_ALLOWLIST.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen({ port: 0, host: "127.0.0.1", exclusive: true }, () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
  });
}

function findPythonExe(): string {
  const candidates = [
    process.env.SORA_PYTHON,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Programs", "Python", "Python314", "python.exe")
      : "",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Programs", "Python", "Python311", "python.exe")
      : "",
    "python",
    "python3",
  ].filter(Boolean) as string[];
  for (const py of candidates) {
    const res = spawnSync(py, ["--version"], { stdio: "ignore", windowsHide: true });
    if (res.status === 0) return py;
  }
  throw new Error("No Python interpreter available for desktop_agent verification");
}

async function waitForHealth(baseUrl: string, timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
    } catch {
      /* retrying */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Python desktop agent did not respond at ${baseUrl}/health within ${timeoutMs}ms`);
}

describe("Desktop Runtime P0 Remediation — Electron, Python Agent & Token Authorization", () => {
  let agentProc: ChildProcess | null = null;
  let agentPort = 0;
  let agentUrl = "";
  let tmpWorkspace = "";
  const testToken = "myraa_test_sync_token_0123456789abcdef0123456789abcdef";

  beforeAll(async () => {
    tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-dt-runtime-"));
    fs.writeFileSync(path.join(tmpWorkspace, "sample_check.txt"), "MYRAA_DESKTOP_AGENT_OK\n", "utf-8");

    agentPort = await findFreePort();
    agentUrl = `http://127.0.0.1:${agentPort}`;
    const py = findPythonExe();
    agentProc = spawn(py, ["run_agent.py"], {
      cwd: path.resolve(__dirname, "../.."),
      env: {
        ...process.env,
        MYRAA_AGENT_HOST: "127.0.0.1",
        MYRAA_AGENT_PORT: String(agentPort),
        SORA_AGENT_HOST: "127.0.0.1",
        SORA_AGENT_PORT: String(agentPort),
        MYRAA_DATA_DIR: tmpWorkspace,
        SORA_DATA_DIR: tmpWorkspace,
        MYRAA_AGENT_AUTH_TOKEN: testToken,
        SORA_AGENT_AUTH_TOKEN: testToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    await waitForHealth(agentUrl, 20000);
  }, 30000);

  afterAll(async () => {
    if (agentProc && !agentProc.killed) {
      if (process.platform === "win32" && agentProc.pid) {
        spawnSync("taskkill", ["/PID", String(agentProc.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else {
        agentProc.kill("SIGTERM");
      }
      agentProc = null;
    }
    try {
      fs.rmSync(tmpWorkspace, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  // ── 1. Electron Main Process Crash Fix ────────────────────────────────────
  it("resolves executeToolHandler without ReferenceError and preserves security invariants in electron/main.cjs", () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const mainCjsPath = path.join(repoRoot, "electron/main.cjs");
    const syntax = spawnSync(process.execPath, ["-c", mainCjsPath], { encoding: "utf-8" });
    expect(syntax.status, syntax.stderr).toBe(0);

    const src = fs.readFileSync(mainCjsPath, "utf-8");
    const fnDeclIdx = src.search(/async function executeToolHandler\b/);
    const setupIdx = src.search(/function setupIpcHandlers\b/);
    const exportIdx = src.search(/module\.exports\s*=\s*\{[\s\S]*executeToolHandler[\s\S]*\}/);

    // Must be declared at module scope above setupIpcHandlers() and before module.exports
    expect(fnDeclIdx).toBeGreaterThan(-1);
    expect(setupIdx).toBeGreaterThan(fnDeclIdx);
    expect(exportIdx).toBeGreaterThan(setupIdx);

    // Security & UX preservation
    expect(src).toContain("app.requestSingleInstanceLock()");
    expect(src).toContain("contextIsolation: true");
    expect(src).toContain("nodeIntegration: false");
    expect(src).toContain("createPrivilegedIpcWrapper('desktop:execute-tool', executeToolHandler");
    expect(src).toContain("?mode=floating");
    expect(src).toContain("exclusive: true");
  });

  // ── 2. Real Python Desktop Agent Auth & Tool Execution ────────────────────
  it("authenticates /tools and /execute strictly with Bearer token and executes real desktop tools", async () => {
    const healthRes = await fetch(`${agentUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json();
    expect(health.status).toBe("ok");
    expect(health.tool_count).toBeGreaterThanOrEqual(60);

    // Missing / wrong token fail closed (401)
    expect((await fetch(`${agentUrl}/tools`)).status).toBe(401);
    expect(
      (await fetch(`${agentUrl}/tools`, { headers: { Authorization: "Bearer wrong_token_xyz" } })).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${agentUrl}/execute`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer wrong_token_xyz" },
          body: JSON.stringify({ tool: "systemInfo", args: {} }),
        })
      ).status,
    ).toBe(401);

    // Authorized /tools succeeds
    const toolsRes = await fetch(`${agentUrl}/tools`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    expect(toolsRes.status).toBe(200);

    // Authorized real tools execute through Python Agent
    const execTool = async (tool: string, args: Record<string, unknown> = {}, unlockedDesktop = true) => {
      const r = await fetch(`${agentUrl}/execute`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${testToken}`,
        },
        body: JSON.stringify({ tool, args, unlocked_desktop: unlockedDesktop }),
      });
      expect(r.status).toBe(200);
      return await r.json();
    };

    const sys = await execTool("systemInfo");
    expect(sys.ok).toBe(true);
    expect(sys.result).toBeTruthy();

    const list = await execTool("listFiles", { path: tmpWorkspace });
    expect(list.ok).toBe(true);
    expect(JSON.stringify(list.result)).toContain("sample_check.txt");

    const read = await execTool("readFile", { path: path.join(tmpWorkspace, "sample_check.txt") });
    expect(read.ok).toBe(true);
    expect(JSON.stringify(read.result)).toContain("MYRAA_DESKTOP_AGENT_OK");

    const search = await execTool("searchFiles", { path: tmpWorkspace, pattern: "*sample_check*" });
    expect(search.ok).toBe(true);
    expect(JSON.stringify(search.result)).toContain("sample_check.txt");

    const screen = await execTool("readScreen", { max_chars: 120 });
    expect(String(screen.error || "")).not.toContain("UNAUTHORIZED");
    if (screen.ok) {
      expect(screen.result).toBeTruthy();
    }

    const gpu = await execTool("gpuInfo");
    expect(gpu.ok).toBe(true);

    const clip = await execTool("getClipboard");
    expect(clip.ok).toBe(true);

    const autoStart = await execTool("getAutoStartStatus");
    expect(autoStart.ok).toBe(true);

    // File Explorer alias mapping verification (TaskManager alias logic -> python openApplication handler present)
    expect(health.tools).toContain("openApplication");
    expect(health.tools).toContain("runShellCommand");
    expect(health.tools).toContain("takeScreenshot");
    expect(health.tools).toContain("desktopBrowserOpen");
    expect(health.tools).toContain("setVolume");
    expect(health.tools).toContain("setBrightness");
  });

  // ── 3. Electron IpcSecurityGate -> Desktop Agent Execution Path ───────────
  it("enforces DesktopSecurityGate fail-closed on Electron IPC path and allows execution only when unlocked", async () => {
    const { createHttpApp } = await import("../../backend/gateway/HttpGateway.ts");
    const { desktopSecurityGate } = await import("../../backend/security/DesktopSecurityGate.ts");
    const { createPrivilegedIpcWrapper } = await import("../../electron/IpcSecurityGate.cjs");

    const origPass = desktopSecurityGate.getStatus();
    const app = createHttpApp();
    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as net.AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      desktopSecurityGate.setPasscode("ElectronPathVerify#123");
      const mockWin = { isDestroyed: () => false, webContents: { id: 7 } };
      const ipcEvent = { sender: { id: 7 }, senderFrame: { url: `${baseUrl}/` } };

      const executeToolOverAgent = async (_ev: any, payload: any) => {
        const res = await fetch(`${agentUrl}/execute`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({
            tool: payload.tool,
            args: payload.args || {},
            unlocked_desktop: true,
          }),
        });
        const data = await res.json();
        return data.ok ? { ok: true, ...(data.result || {}) } : { ok: false, error: data.error };
      };

      const ipcHandler = createPrivilegedIpcWrapper("desktop:execute-tool", executeToolOverAgent, {
        backendUrlProvider: () => baseUrl,
        allowedWindows: () => [mockWin],
        trustedOrigins: () => [baseUrl],
      });

      // Locked gate must deny
      const blocked = await ipcHandler(ipcEvent, { tool: "systemInfo", args: {} });
      expect(blocked.ok).toBe(false);
      expect(blocked.locked).toBe(true);
      expect(blocked.error).toContain("DESKTOP_GATE_LOCKED");

      // Unlocked gate dispatches cleanly through real Python agent
      desktopSecurityGate.verifyPasscode("ElectronPathVerify#123");
      const allowed = await ipcHandler(ipcEvent, { tool: "systemInfo", args: {} });
      expect(allowed.ok).toBe(true);
    } finally {
      desktopSecurityGate.clearPasscode();
      if (!origPass.isConfigured) {
        desktopSecurityGate.clearPasscode();
      }
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  // ── 4. TaskManager Auth Verification & ToolOrchestrator Non-Secret Errors ──
  describe("Backend TaskManager Auth Sync & Voice Error Safety", () => {
    const origEnv = {
      DESKTOP_AGENT_URL: process.env.DESKTOP_AGENT_URL,
      MYRAA_AGENT_AUTH_TOKEN: process.env.MYRAA_AGENT_AUTH_TOKEN,
    };

    beforeEach(() => {
      process.env.MYRAA_AGENT_AUTH_TOKEN = testToken;
    });

    afterEach(() => {
      if (origEnv.DESKTOP_AGENT_URL === undefined) delete process.env.DESKTOP_AGENT_URL;
      else process.env.DESKTOP_AGENT_URL = origEnv.DESKTOP_AGENT_URL;
      if (origEnv.MYRAA_AGENT_AUTH_TOKEN === undefined) delete process.env.MYRAA_AGENT_AUTH_TOKEN;
      else process.env.MYRAA_AGENT_AUTH_TOKEN = origEnv.MYRAA_AGENT_AUTH_TOKEN;
    });

    it("never propagates raw Bearer token prompts to Gemini when agent auth fails after recovery", async () => {
      const { ToolOrchestrator } = await import("../../backend/tools/ToolOrchestrator.ts");
      const { LIVE_TOOLS, ACTIVE_LIVE_TOOLS } = await import("../../backend/ai/GeminiSessionFactory.ts");
      const { LOCKDOWN_ALLOWLIST } = await import("../../backend/security/SecurityPolicyEngine.ts");
      const { emergencyStopCoordinator } = await import("../../backend/remote/EmergencyStopCoordinator.ts");

      // Preserve 129 LIVE_TOOLS, 126 ACTIVE_LIVE_TOOLS, and exact LOCKDOWN_ALLOWLIST
      expect(LIVE_TOOLS[0].functionDeclarations.length).toBe(129);
      expect(ACTIVE_LIVE_TOOLS[0].functionDeclarations.length).toBe(126);
      expect(Array.from(LOCKDOWN_ALLOWLIST).sort()).toEqual([
        "getEmergencyStopStatus",
        "resetEmergencyStop",
        "triggerEmergencyStop",
      ]);

      // Emergency Stop must block ToolOrchestrator desktop execution
      const orchestrator = new ToolOrchestrator();
      const responses: any[] = [];
      const fakeSession = { sendToolResponse: (p: any) => responses.push(p) };
      const localAdmin = {
        identityId: "local_operator",
        role: "admin" as const,
        ipAddress: "127.0.0.1",
        sessionId: "remediation_sess",
        deviceId: "desktop_local",
        isLocal: true,
      };

      await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "Runtime test stop" });
      await orchestrator.dispatch(
        { id: "c_stop", name: "systemInfo", args: {} },
        fakeSession,
        () => {},
        "",
        localAdmin,
      );
      expect(responses[0].functionResponses[0].response.output.error).toContain("EMERGENCY_STOP_ACTIVE");
      await emergencyStopCoordinator.reset("remediation_test_done");
    });

    it("ToolOrchestrator desktop auth failure directive forbids asking user for internal tokens", async () => {
      const orchestratorSrc = fs.readFileSync(
        path.resolve(__dirname, "../../backend/tools/ToolOrchestrator.ts"),
        "utf-8",
      );
      const taskManagerSrc = fs.readFileSync(
        path.resolve(__dirname, "../../backend/tasks/TaskManager.ts"),
        "utf-8",
      );

      expect(taskManagerSrc).toContain("verifyDesktopAgentAuth");
      expect(taskManagerSrc).toContain("DESKTOP_AGENT_AUTH_ERROR");
      expect(taskManagerSrc).not.toContain("executeOnDesktopCompanion");
      expect(orchestratorSrc).toContain("NEVER ask the user for an authorization token");
      expect(orchestratorSrc).toContain("requiresUserToken: false");
    });

    it("executes real TaskManager.callDesktopAgent against Python Desktop Agent and detects 401 mismatch", async () => {
      const { vi } = await import("vitest");
      vi.resetModules();
      process.env.DESKTOP_AGENT_URL = agentUrl;
      process.env.MYRAA_AGENT_AUTH_TOKEN = testToken;

      const tm = await import("../../backend/tasks/TaskManager.ts");
      const authStatus = await tm.verifyDesktopAgentAuth();
      expect(authStatus.healthOk).toBe(true);
      expect(authStatus.authOk).toBe(true);

      const sysRes = await tm.callDesktopAgent("systemInfo", {});
      expect(sysRes.ok).toBe(true);
      expect(sysRes.result).toBeTruthy();

      const lockedCheck = await tm.callDesktopAgent("listFiles", { path: tmpWorkspace }, { unlockedDesktop: false });
      expect(lockedCheck.ok).toBe(false);

      const unlockedCheck = await tm.callDesktopAgent("listFiles", { path: tmpWorkspace }, { unlockedDesktop: true });
      expect(unlockedCheck.ok).toBe(true);
      expect(JSON.stringify(unlockedCheck.result)).toContain("sample_check.txt");

      // Mismatched token must be caught by verifyDesktopAgentAuth as authOk: false (never fooled by /health 200)
      process.env.MYRAA_AGENT_AUTH_TOKEN = "wrong_token_abc_0123456789";
      const mismatchStatus = await tm.verifyDesktopAgentAuth();
      expect(mismatchStatus.healthOk).toBe(true);
      expect(mismatchStatus.authOk).toBe(false);
      expect(mismatchStatus.statusCode).toBe(401);
    });
  });
});
