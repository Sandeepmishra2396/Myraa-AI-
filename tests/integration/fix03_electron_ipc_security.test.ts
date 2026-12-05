import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import fs from "fs";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { dataFile } from "../../backend/server_paths.ts";
import {
  validateIpcSender,
  validateIpcPayload,
  checkDesktopGateAuthorization,
  createPrivilegedIpcWrapper,
} from "../../electron/IpcSecurityGate.cjs";

describe("FIX-03 — SEC-04 Electron IPC Desktop Security Gate Enforcement", () => {
  let server: http.Server;
  let baseUrl: string;
  let validOperatorToken: string;
  let settingsBackup: string | null = null;
  const settingsPath = dataFile("settings.json");

  beforeEach(async () => {
    // Backup settings
    if (fs.existsSync(settingsPath)) {
      settingsBackup = fs.readFileSync(settingsPath, "utf-8");
    } else {
      settingsBackup = null;
    }

    // Reset gate to unconfigured & locked state
    desktopSecurityGate.clearPasscode();

    // Start local backend HTTP server
    const app = createHttpApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    baseUrl = `http://127.0.0.1:${port}`;

    // Establish operator session
    const sessionRes = identityAuthManager.createSession({
      deviceId: "fix03-test-device",
      identityId: "local_operator",
      role: "admin",
      ipAddress: "127.0.0.1",
      userAgent: "vitest-test-agent",
    });
    validOperatorToken = sessionRes.tokens.accessToken;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (settingsBackup !== null) {
      fs.writeFileSync(settingsPath, settingsBackup, "utf-8");
    }
    desktopSecurityGate.clearPasscode();
  });

  // =========================================================================
  // 1. Backend Desktop Security Gate Endpoints (SEC-04 Integration)
  // =========================================================================
  describe("1. Backend Desktop Security Gate Endpoints", () => {
    it("GET /api/security/desktop-gate/status reflects real-time gate state", async () => {
      // 1. Initially unconfigured & locked
      const res1 = await fetch(`${baseUrl}/api/security/desktop-gate/status`);
      expect(res1.status).toBe(200);
      const data1 = await res1.json();
      expect(data1.unlocked).toBe(false);
      expect(data1.isConfigured).toBe(false);
      expect(data1.status).toBe("LOCKED");

      // 2. Configure a passcode
      desktopSecurityGate.setPasscode("SecureTestPasscode#2026");
      const res2 = await fetch(`${baseUrl}/api/security/desktop-gate/status`);
      const data2 = await res2.json();
      expect(data2.isConfigured).toBe(true);
      expect(data2.unlocked).toBe(false);

      // 3. Unlock with valid code
      desktopSecurityGate.verifyPasscode("SecureTestPasscode#2026");
      const res3 = await fetch(`${baseUrl}/api/security/desktop-gate/status`);
      const data3 = await res3.json();
      expect(data3.unlocked).toBe(true);
      expect(data3.status).toBe("UNLOCKED");
    });

    it("POST /api/security/desktop-gate/verify requires operator token and validates passcode", async () => {
      desktopSecurityGate.setPasscode("SecureTestPasscode#2026");

      // Unauthenticated fails
      const unauth = await fetch(`${baseUrl}/api/security/desktop-gate/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passcode: "SecureTestPasscode#2026" }),
      });
      expect(unauth.status).toBe(401);

      // Authenticated with wrong passcode fails verification
      const wrong = await fetch(`${baseUrl}/api/security/desktop-gate/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${validOperatorToken}`,
        },
        body: JSON.stringify({ passcode: "WrongCode123" }),
      });
      expect(wrong.status).toBe(200);
      const wrongData = await wrong.json();
      expect(wrongData.success).toBe(false);
      expect(desktopSecurityGate.isUnlocked()).toBe(false);

      // Authenticated with correct passcode unlocks gate
      const correct = await fetch(`${baseUrl}/api/security/desktop-gate/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${validOperatorToken}`,
        },
        body: JSON.stringify({ passcode: "SecureTestPasscode#2026" }),
      });
      expect(correct.status).toBe(200);
      const correctData = await correct.json();
      expect(correctData.success).toBe(true);
      expect(desktopSecurityGate.isUnlocked()).toBe(true);
    });

    it("POST /api/security/desktop-gate/lock locks the gate on demand", async () => {
      desktopSecurityGate.setPasscode("SecureTestPasscode#2026");
      desktopSecurityGate.verifyPasscode("SecureTestPasscode#2026");
      expect(desktopSecurityGate.isUnlocked()).toBe(true);

      const lockRes = await fetch(`${baseUrl}/api/security/desktop-gate/lock`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${validOperatorToken}`,
        },
        body: JSON.stringify({ reason: "Emergency operator lock" }),
      });
      expect(lockRes.status).toBe(200);
      const lockData = await lockRes.json();
      expect(lockData.success).toBe(true);
      expect(desktopSecurityGate.isUnlocked()).toBe(false);
    });
  });

  // =========================================================================
  // 2. Centralized IPC Gate Authorization (checkDesktopGateAuthorization)
  // =========================================================================
  describe("2. IPC Security Gate Authorization Checks", () => {
    it("rejects privileged IPC when DesktopSecurityGate is unconfigured (fail-closed)", async () => {
      // Gate is unconfigured
      const auth = await checkDesktopGateAuthorization(baseUrl);
      expect(auth.authorized).toBe(false);
      expect(auth.reason).toContain("DESKTOP_GATE_UNCONFIGURED");
    });

    it("rejects privileged IPC when DesktopSecurityGate is locked", async () => {
      desktopSecurityGate.setPasscode("SecureTestPasscode#2026");
      // Configured, but LOCKED
      const auth = await checkDesktopGateAuthorization(baseUrl);
      expect(auth.authorized).toBe(false);
      expect(auth.reason).toContain("DESKTOP_GATE_LOCKED");
    });

    it("rejects privileged IPC when backend gate service is unreachable (fail-closed)", async () => {
      // Point to non-existent backend port
      const auth = await checkDesktopGateAuthorization("http://127.0.0.1:59999");
      expect(auth.authorized).toBe(false);
      expect(auth.reason).toContain("GATE_SERVICE_UNAVAILABLE");
    });

    it("authorizes privileged IPC only when DesktopSecurityGate is UNLOCKED", async () => {
      desktopSecurityGate.setPasscode("SecureTestPasscode#2026");
      desktopSecurityGate.verifyPasscode("SecureTestPasscode#2026");
      expect(desktopSecurityGate.isUnlocked()).toBe(true);

      const auth = await checkDesktopGateAuthorization(baseUrl);
      expect(auth.authorized).toBe(true);
    });

    it("immediately revokes authorization when the gate transitions to LOCKED", async () => {
      desktopSecurityGate.setPasscode("SecureTestPasscode#2026");
      desktopSecurityGate.verifyPasscode("SecureTestPasscode#2026");
      expect(desktopSecurityGate.isUnlocked()).toBe(true);

      // Verify authorized
      const authBefore = await checkDesktopGateAuthorization(baseUrl);
      expect(authBefore.authorized).toBe(true);

      // Lock gate
      desktopSecurityGate.lock("Test lock transition");
      expect(desktopSecurityGate.isUnlocked()).toBe(false);

      // Subsequent check must immediately fail closed
      const authAfter = await checkDesktopGateAuthorization(baseUrl);
      expect(authAfter.authorized).toBe(false);
      expect(authAfter.reason).toContain("DESKTOP_GATE_LOCKED");
    });
  });

  // =========================================================================
  // 3. Sender Identity & Context Boundary Validation (validateIpcSender)
  // =========================================================================
  describe("3. Sender Identity & Context Boundary Validation", () => {
    const mockWindow = {
      isDestroyed: () => false,
      webContents: { id: 42 },
    };

    it("accepts sender from an authorized window with trusted origin", () => {
      const mockEvent = {
        sender: { id: 42 },
        senderFrame: { url: `${baseUrl}/index.html` },
      };

      const result = validateIpcSender(mockEvent as any, {
        allowedWindows: () => [mockWindow],
        trustedOrigins: () => [baseUrl],
      });
      expect(result.valid).toBe(true);
    });

    it("rejects sender if sender id does not match allowed application windows", () => {
      const mockEvent = {
        sender: { id: 999 }, // Unknown window id
        senderFrame: { url: `${baseUrl}/index.html` },
      };

      const result = validateIpcSender(mockEvent as any, {
        allowedWindows: () => [mockWindow],
        trustedOrigins: () => [baseUrl],
      });
      expect(result.valid).toBe(false);
      expect(result.error).toContain("UNAUTHORIZED_IPC_SENDER");
    });

    it("rejects sender if frame URL originates from untrusted domain or malicious iframe", () => {
      const mockEvent = {
        sender: { id: 42 },
        senderFrame: { url: "https://malicious-attacker.com/exploit.html" },
      };

      const result = validateIpcSender(mockEvent as any, {
        allowedWindows: () => [mockWindow],
        trustedOrigins: () => [baseUrl],
      });
      expect(result.valid).toBe(false);
      expect(result.error).toContain("UNTRUSTED_IPC_ORIGIN");
    });

    it("rejects sender if event or sender object is missing", () => {
      const result = validateIpcSender(null as any);
      expect(result.valid).toBe(false);
      expect(result.error).toContain("UNAUTHORIZED_IPC_SENDER");
    });
  });

  // =========================================================================
  // 4. Payload Validation & Prototype Pollution Defense (validateIpcPayload)
  // =========================================================================
  describe("4. Payload Validation & Defense-in-Depth", () => {
    it("accepts well-formed payload with allowed tool and args", () => {
      const payload = {
        tool: "openApplication",
        args: { name: "notepad" },
      };
      const result = validateIpcPayload(payload);
      expect(result.valid).toBe(true);
    });

    it("rejects non-object or null payloads", () => {
      expect(validateIpcPayload(null).valid).toBe(false);
      expect(validateIpcPayload("openApplication").valid).toBe(false);
      expect(validateIpcPayload([1, 2, 3]).valid).toBe(false);
    });

    it("rejects missing or empty tool name", () => {
      expect(validateIpcPayload({ tool: "" }).valid).toBe(false);
      expect(validateIpcPayload({ tool: "   " }).valid).toBe(false);
      expect(validateIpcPayload({ args: {} }).valid).toBe(false);
    });

    it("rejects disallowed or malicious characters in tool name", () => {
      expect(validateIpcPayload({ tool: "openApp; rm -rf /" }).valid).toBe(false);
      expect(validateIpcPayload({ tool: "../traversal" }).valid).toBe(false);
      expect(validateIpcPayload({ tool: "tool with spaces" }).valid).toBe(false);
    });

    it("rejects prototype pollution attempts in payload or args", () => {
      const maliciousPayload = JSON.parse('{"tool": "openApplication", "__proto__": {"polluted": true}}');
      expect(validateIpcPayload(maliciousPayload).valid).toBe(false);

      const maliciousArgs = JSON.parse('{"tool": "openApplication", "args": {"__proto__": {"evil": true}}}');
      expect(validateIpcPayload(maliciousArgs).valid).toBe(false);
    });
  });

  // =========================================================================
  // 5. End-to-End Privileged IPC Wrapper Enforcement
  // =========================================================================
  describe("5. End-to-End Privileged IPC Wrapper Execution", () => {
    const mockWindow = {
      isDestroyed: () => false,
      webContents: { id: 101 },
    };

    let executedToolCalls: any[] = [];
    const mockPrivilegedHandler = async (_event: any, payload: any) => {
      executedToolCalls.push(payload);
      return { ok: true, result: `Executed ${payload.tool}` };
    };

    beforeEach(() => {
      executedToolCalls = [];
    });

    it("enforces gate check: blocks handler execution when gate is LOCKED", async () => {
      desktopSecurityGate.setPasscode("SecureTestPasscode#2026");
      // Gate is configured but LOCKED
      expect(desktopSecurityGate.isUnlocked()).toBe(false);

      const wrappedHandler = createPrivilegedIpcWrapper(
        "desktop:execute-tool",
        mockPrivilegedHandler,
        {
          backendUrlProvider: () => baseUrl,
          allowedWindows: () => [mockWindow],
          trustedOrigins: () => [baseUrl],
        },
      );

      const mockEvent = {
        sender: { id: 101 },
        senderFrame: { url: `${baseUrl}/index.html` },
      };

      const res = await wrappedHandler(mockEvent, {
        tool: "openApplication",
        args: { name: "vscode" },
      });

      // Must be rejected
      expect(res.ok).toBe(false);
      expect(res.locked).toBe(true);
      expect(res.error).toContain("DESKTOP_GATE_LOCKED");

      // Privileged handler must NOT have been called
      expect(executedToolCalls.length).toBe(0);
    });

    it("allows execution when gate is UNLOCKED and context is valid", async () => {
      desktopSecurityGate.setPasscode("SecureTestPasscode#2026");
      desktopSecurityGate.verifyPasscode("SecureTestPasscode#2026");
      expect(desktopSecurityGate.isUnlocked()).toBe(true);

      const wrappedHandler = createPrivilegedIpcWrapper(
        "desktop:execute-tool",
        mockPrivilegedHandler,
        {
          backendUrlProvider: () => baseUrl,
          allowedWindows: () => [mockWindow],
          trustedOrigins: () => [baseUrl],
        },
      );

      const mockEvent = {
        sender: { id: 101 },
        senderFrame: { url: `${baseUrl}/index.html` },
      };

      const res = await wrappedHandler(mockEvent, {
        tool: "openApplication",
        args: { name: "vscode" },
      });

      expect(res.ok).toBe(true);
      expect(res.result).toBe("Executed openApplication");
      expect(executedToolCalls.length).toBe(1);
      expect(executedToolCalls[0].tool).toBe("openApplication");
    });

    it("blocks execution if untrusted origin calls even when gate is UNLOCKED", async () => {
      desktopSecurityGate.setPasscode("SecureTestPasscode#2026");
      desktopSecurityGate.verifyPasscode("SecureTestPasscode#2026");
      expect(desktopSecurityGate.isUnlocked()).toBe(true);

      const wrappedHandler = createPrivilegedIpcWrapper(
        "desktop:execute-tool",
        mockPrivilegedHandler,
        {
          backendUrlProvider: () => baseUrl,
          allowedWindows: () => [mockWindow],
          trustedOrigins: () => [baseUrl],
        },
      );

      const rogueEvent = {
        sender: { id: 101 },
        senderFrame: { url: "https://evil.attacker.org/xss.html" },
      };

      const res = await wrappedHandler(rogueEvent, {
        tool: "runShellCommand",
        args: { command: "calc.exe" },
      });

      expect(res.ok).toBe(false);
      expect(res.error).toContain("UNTRUSTED_IPC_ORIGIN");
      expect(executedToolCalls.length).toBe(0);
    });
  });
});
