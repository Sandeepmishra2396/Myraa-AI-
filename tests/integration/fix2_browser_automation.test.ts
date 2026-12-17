import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import { desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityMonitor } from "../../backend/security/SecurityMonitor.ts";
import { threatContainmentManager } from "../../backend/security/ThreatContainmentManager.ts";
import { toolExecutionFirewall } from "../../backend/security/ToolExecutionFirewall.ts";
import { llmToolRateLimiter } from "../../backend/security/LlmToolRateLimiter.ts";
import { ToolOrchestrator, type LiveSession } from "../../backend/tools/ToolOrchestrator.ts";
import * as TaskManager from "../../backend/tasks/TaskManager.ts";
import type { SecurityContext } from "../../backend/security/SecurityTypes.ts";

describe("FIX 2 — Reliable Browser Automation, Security Classification & Real Orchestration", () => {
  let tmpDir: string;
  let pathSpy: any;

  const localCtx: SecurityContext = {
    identityId: "local_desktop",
    role: "standard",
    sessionId: "sess_fix2_browser",
    deviceId: "local_desktop",
    ipAddress: "127.0.0.1",
    isLocal: true,
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa_fix2_"));
    pathSpy = vi
      .spyOn(desktopSecurityGate as any, "_getSettingsPath")
      .mockReturnValue(path.join(tmpDir, "settings.json"));
    desktopSecurityGate.clearPasscode();
    desktopSecurityGate.setPasscode("BrowserPass#2026");
    desktopSecurityGate.verifyPasscode("BrowserPass#2026");
    securityPolicyEngine.resetForTesting();
    securityMonitor.resetForTesting();
    threatContainmentManager.resetForTesting();
    llmToolRateLimiter.resetForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    desktopSecurityGate.clearPasscode();
    (desktopSecurityGate as any)._loadPasscode();
    desktopSecurityGate.reset();
    securityPolicyEngine.resetForTesting();
    securityMonitor.resetForTesting();
    threatContainmentManager.resetForTesting();
    llmToolRateLimiter.resetForTesting();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it("permits bare and https public URLs (example.com) while blocking SSRF/private/loopback targets", async () => {
    const bareOk = await securityPolicyEngine.validateArguments(
      "desktopBrowserOpen",
      { url: "example.com" },
      localCtx,
    );
    expect(bareOk.valid).toBe(true);

    const httpsOk = await securityPolicyEngine.validateArguments(
      "desktopBrowserOpen",
      { url: "https://example.com" },
      localCtx,
    );
    expect(httpsOk.valid).toBe(true);

    for (const ssrfUrl of [
      "http://127.0.0.1:8765/health",
      "http://localhost:3000/api/config",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/",
      "http://192.168.1.1/",
      "file:///C:/Windows/System32/drivers/etc/hosts",
      "javascript:alert(1)",
    ]) {
      const res = await securityPolicyEngine.validateArguments(
        "desktopBrowserOpen",
        { url: ssrfUrl },
        localCtx,
      );
      expect(res.valid, `Expected SSRF target '${ssrfUrl}' to be blocked`).toBe(false);
      expect(res.reason).toContain("SSRF_VIOLATION");
    }
  });

  it("does NOT trigger Security Lockdown on missing Playwright/binary/timeout failures and halts retry loops", async () => {
    const orchestrator = new ToolOrchestrator();
    const responses: any[] = [];
    const mockSession: LiveSession = {
      sendToolResponse: (p) => responses.push(p.functionResponses[0]?.response?.output),
    };

    // 1. Repeated missing-binary errors via ToolExecutionFirewall must NOT escalate to LOCKDOWN
    for (let i = 0; i < 4; i++) {
      const fwOut = await toolExecutionFirewall.executeGuardedTool(
        "desktopBrowserOpen",
        { url: "https://example.com" },
        localCtx,
        async () => {
          throw new Error("BROWSER_BINARY_MISSING: Chromium browser executable not found.");
        },
      );
      expect(fwOut.ok).toBe(false);
      expect(fwOut.error).toContain("BROWSER_BINARY_MISSING");
      expect(securityPolicyEngine.getMode()).toBe("BALANCED");
    }

    // 2. Repeated timeouts via ToolOrchestrator must NOT escalate to LOCKDOWN and must emit stopRetrying
    vi.spyOn(TaskManager, "callDesktopAgent").mockResolvedValue({
      ok: false,
      error: "BROWSER_TIMEOUT: Timed out loading https://example.com after 20000ms",
    });

    await orchestrator.dispatch(
      { id: "br_1", name: "desktopBrowserOpen", args: { url: "https://example.com" } },
      mockSession,
      () => {},
      "",
      localCtx,
    );
    await orchestrator.dispatch(
      { id: "br_2", name: "desktopBrowserOpen", args: { url: "https://example.com" } },
      mockSession,
      () => {},
      "",
      localCtx,
    );

    expect(securityPolicyEngine.getMode()).toBe("BALANCED");
    expect(responses[1].opened).toBe(false);
    expect(responses[1].verified).toBe(false);
    expect(responses[1].errorCode).toBe("BROWSER_TIMEOUT");
    expect(responses[1].stopRetrying).toBe(true);
  });

  it("executes desktopBrowserOpen end-to-end through ToolOrchestrator against live Python Desktop Agent & Chromium", async () => {
    const port = 18765;
    const token = TaskManager.getDesktopAgentAuthToken();
    const pyExe = "python";
    const agentProc: ChildProcess = spawn(
      pyExe,
      ["-m", "uvicorn", "desktop_agent.main:app", "--host", "127.0.0.1", "--port", String(port)],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          MYRAA_AGENT_AUTH_TOKEN: token,
          SORA_AGENT_AUTH_TOKEN: token,
          MYRAA_BROWSER_HEADLESS: "1",
        },
        stdio: "ignore",
        windowsHide: true,
      },
    );

    try {
      // Wait for test Desktop Agent instance to become healthy
      let alive = false;
      for (let i = 0; i < 30; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/health`);
          if (r.ok) {
            alive = true;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 300));
      }
      expect(alive).toBe(true);

      // Route callDesktopAgent to our ephemeral headless Desktop Agent instance
      vi.spyOn(TaskManager, "callDesktopAgent").mockImplementation(async (tool, args, opts) => {
        const res = await fetch(`http://127.0.0.1:${port}/execute`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            tool,
            args: { ...(args || {}), headless: true },
            unlocked_desktop: Boolean(opts?.unlockedDesktop),
          }),
        });
        return await res.json();
      });

      const orchestrator = new ToolOrchestrator();
      const responses: any[] = [];
      const mockSession: LiveSession = {
        sendToolResponse: (p) => responses.push(p.functionResponses[0]?.response?.output),
      };

      await orchestrator.dispatch(
        {
          id: "live_br_1",
          name: "desktopBrowserOpen",
          args: { url: "https://example.com", extractDom: true, screenshot: true },
        },
        mockSession,
        () => {},
        "",
        localCtx,
      );

      const out = responses[0];
      expect(out.verified).toBe(true);
      expect(out.opened).toBe(true);
      expect(out.url).toContain("example.com");
      expect(out.httpStatus).toBe(200);
      expect(out.title).toContain("Example Domain");
      expect(out.content.toLowerCase()).toContain("documentation examples");
      expect(typeof out.screenshotBase64).toBe("string");
      expect(out.screenshotBase64.length).toBeGreaterThan(100);
      expect(securityPolicyEngine.getMode()).toBe("BALANCED");

      // Close browser cleanly
      await fetch(`http://127.0.0.1:${port}/browser/close`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
    } finally {
      try {
        agentProc.kill("SIGTERM");
      } catch {}
    }
  }, 45_000);
});
