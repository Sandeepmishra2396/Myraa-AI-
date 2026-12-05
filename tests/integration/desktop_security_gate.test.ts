import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import {
  DesktopSecurityGate,
  DESKTOP_CHALLENGE_PROMPT,
  desktopSecurityGate,
} from "../../backend/security/DesktopSecurityGate.ts";
import { ToolOrchestrator } from "../../backend/tools/ToolOrchestrator.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";

describe("DesktopSecurityGate — Code-Gated Desktop Control", () => {
  let gate: DesktopSecurityGate;
  let tmpDir: string;
  let pathSpy: any;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa_dgate_"));
    const isoSettings = path.join(tmpDir, "settings.json");
    pathSpy = vi
      .spyOn(DesktopSecurityGate.prototype as any, "_getSettingsPath")
      .mockReturnValue(isoSettings);
    gate = new DesktopSecurityGate();
  });

  afterEach(() => {
    pathSpy?.mockRestore();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it("initializes in LOCKED state and unconfigured by default (fail-closed)", () => {
    expect(gate.isUnlocked()).toBe(false);
    expect(gate.isConfigured()).toBe(false);
    const status = gate.getStatus();
    expect(status.status).toBe("LOCKED");
    expect(status.unlocked).toBe(false);
    expect(status.unlockedAt).toBeNull();
    expect(status.failedAttempts).toBe(0);
    expect(status.challengePrompt).toBe(DESKTOP_CHALLENGE_PROMPT);
    expect(status.isConfigured).toBe(false);
  });

  it("fails closed when verifying without a configured passcode", () => {
    const result = gate.verifyPasscode("AnyCode123");
    expect(result.success).toBe(false);
    expect(result.status).toBe("LOCKED");
    expect(gate.isUnlocked()).toBe(false);
    expect(result.message).toContain("Desktop control passcode is not configured");
  });

  it("rejects attempt to set known hardcoded default passcode ('Mummy Ka Beta')", () => {
    const res = gate.setPasscode("Mummy Ka Beta");
    expect(res.success).toBe(false);
    expect(res.message).toContain("Known insecure default passcodes cannot be used");
    expect(gate.isConfigured()).toBe(false);

    const resHindi = gate.setPasscode("मम्मी का बेटा");
    expect(resHindi.success).toBe(false);
    expect(resHindi.message).toContain("Known insecure default passcodes cannot be used");
    expect(gate.isConfigured()).toBe(false);
  });

  it("issues challenge prompt when desktop control is requested", () => {
    gate.setPasscode("SecureAlpha99");
    const res = gate.requestDesktopControl();
    expect(res.alreadyUnlocked).toBe(false);
    expect(res.challengeRequired).toBe(true);
    expect(res.prompt).toBe("Code bolo taaki mai desktop ko control kar saku");
    expect(gate.getStatus().status).toBe("AWAITING_CODE");
  });

  it("rejects incorrect passcode and tracks failed attempts", () => {
    gate.setPasscode("SecureAlpha99");
    const result = gate.verifyPasscode("Wrong Code 123");
    expect(result.success).toBe(false);
    expect(result.status).toBe("LOCKED");
    expect(gate.isUnlocked()).toBe(false);
    expect(result.failedAttempts).toBe(1);
    expect(result.message).toContain("Galat code hai");
    expect(result.message).toContain("Code bolo taaki mai desktop ko control kar saku");
  });

  it("verifies and unlocks with configured secure passcode", () => {
    gate.setPasscode("SecureAlpha99");
    const result = gate.verifyPasscode("SecureAlpha99");
    expect(result.success).toBe(true);
    expect(result.status).toBe("UNLOCKED");
    expect(gate.isUnlocked()).toBe(true);
    expect(result.message).toContain("Code verified!");
    expect(gate.getStatus().unlocked).toBe(true);
  });

  it("verifies case-insensitively and handles whitespace/punctuation variations", () => {
    gate.setPasscode("Secure Alpha 99");
    const variations = [
      "secure alpha 99",
      "SECURE ALPHA 99",
      "secure  alpha   99",
      "Secure Alpha 99!",
      "secure alpha 99.",
      "code: secure alpha 99",
    ];

    for (const v of variations) {
      gate.reset();
      const result = gate.verifyPasscode(v);
      expect(result.success).toBe(true);
      expect(gate.isUnlocked()).toBe(true);
    }
  });

  it("reports already unlocked when requested again after authorization", () => {
    gate.setPasscode("SecureAlpha99");
    gate.verifyPasscode("SecureAlpha99");
    expect(gate.isUnlocked()).toBe(true);

    const req = gate.requestDesktopControl();
    expect(req.alreadyUnlocked).toBe(true);
    expect(req.challengeRequired).toBe(false);
  });

  it("locks desktop control on demand", () => {
    gate.setPasscode("SecureAlpha99");
    gate.verifyPasscode("SecureAlpha99");
    expect(gate.isUnlocked()).toBe(true);

    const lockRes = gate.lock();
    expect(lockRes.success).toBe(true);
    expect(gate.isUnlocked()).toBe(false);
    expect(gate.getStatus().status).toBe("LOCKED");
  });

  it("allows setting a new custom passcode dynamically and unlocks with it", () => {
    gate.setPasscode("OldSecret123");
    const setRes = gate.setPasscode("Jarvis Protocol 99");
    expect(setRes.success).toBe(true);
    expect(gate.getPasscode()).toBe("Jarvis Protocol 99");
    expect(gate.isConfigured()).toBe(true);

    // Old code fails now
    const oldRes = gate.verifyPasscode("OldSecret123");
    expect(oldRes.success).toBe(false);
    expect(gate.isUnlocked()).toBe(false);

    // New code unlocks
    const newRes = gate.verifyPasscode("jarvis protocol 99");
    expect(newRes.success).toBe(true);
    expect(gate.isUnlocked()).toBe(true);
  });

  it("tracks awaitingNewPasscode during voice setup and clears it after saving", () => {
    expect(gate.isAwaitingNewPasscode()).toBe(false);
    const setup = gate.requestPasscodeSetup();
    expect(setup.prompt).toContain("Naya desktop control code");
    expect(gate.isAwaitingNewPasscode()).toBe(true);

    const saved = gate.setPasscode("VoiceCode2026");
    expect(saved.success).toBe(true);
    expect(gate.isAwaitingNewPasscode()).toBe(false);
    expect(gate.isConfigured()).toBe(true);
  });

  it("loads an existing configured passcode fixture into LOCKED state and requires matching code", () => {
    const fixtureSettings = path.join(tmpDir, "settings.json");
    fs.writeFileSync(
      fixtureSettings,
      JSON.stringify({ desktopPasscode: "FixtureSecret77" }),
      "utf-8",
    );
    const configuredGate = new DesktopSecurityGate();
    expect(configuredGate.isConfigured()).toBe(true);
    expect(configuredGate.isUnlocked()).toBe(false);
    expect(configuredGate.verifyPasscode("WrongCode").success).toBe(false);
    expect(configuredGate.verifyPasscode("FixtureSecret77").success).toBe(true);
    expect(configuredGate.isUnlocked()).toBe(true);
  });
});

describe("DesktopSecurityGate — Voice Setup & Standard Operator Session Integration", () => {
  let server: http.Server | null = null;
  let baseUrl = "";
  let tmpDir: string;
  let pathSpy: any;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa_dgate_int_"));
    const isoSettings = path.join(tmpDir, "settings.json");
    pathSpy = vi
      .spyOn(DesktopSecurityGate.prototype as any, "_getSettingsPath")
      .mockReturnValue(isoSettings);
    desktopSecurityGate.clearPasscode();
    identityAuthManager.resetForTesting();
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    desktopSecurityGate.clearPasscode();
    pathSpy?.mockRestore();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
    // Restore singleton passcode state cleanly from real settings.json on disk
    (desktopSecurityGate as any)._loadPasscode();
    desktopSecurityGate.reset();
  });

  it("guides local user to set a new passcode via requestDesktopControl + unlockDesktopControl(mode='set')", async () => {
    const orchestrator = new ToolOrchestrator();
    const responses: any[] = [];
    const mockSession: any = {
      sendToolResponse: (payload: any) => responses.push(payload),
    };
    const localCtx = {
      identityId: "local_operator",
      role: "standard" as const,
      ipAddress: "127.0.0.1",
      isLocal: true,
    };

    // 1. User tries to unlock when no passcode is configured -> gets needsSetup prompt
    await orchestrator.dispatch(
      { id: "fc-1", name: "unlockDesktopControl", args: { passcode: "oldcode" } },
      mockSession,
      () => {},
      "",
      localCtx,
    );
    const r1 = responses[0].functionResponses[0].response.output;
    expect(r1.success).toBe(false);
    expect(r1.needsSetup).toBe(true);
    expect(r1.awaitingNewPasscode).toBe(true);

    // 2. User speaks new code -> saves and unlocks
    await orchestrator.dispatch(
      { id: "fc-2", name: "unlockDesktopControl", args: { passcode: "SandeepVoice77", mode: "set" } },
      mockSession,
      () => {},
      "",
      localCtx,
    );
    const r2 = responses[1].functionResponses[0].response.output;
    expect(r2.success).toBe(true);
    expect(r2.passcodeUpdated).toBe(true);
    expect(r2.status).toBe("UNLOCKED");
    expect(desktopSecurityGate.isConfigured()).toBe(true);
    expect(desktopSecurityGate.isUnlocked()).toBe(true);
  });

  it("blocks remote (non-local) sessions from setting or changing the desktop passcode via voice", async () => {
    const orchestrator = new ToolOrchestrator();
    const responses: any[] = [];
    const mockSession: any = {
      sendToolResponse: (payload: any) => responses.push(payload),
    };
    const remoteCtx = {
      identityId: "remote_phone",
      role: "standard" as const,
      ipAddress: "203.0.113.10",
      isLocal: false,
    };

    await orchestrator.dispatch(
      { id: "fc-r1", name: "unlockDesktopControl", args: { passcode: "HijackCode", mode: "set" } },
      mockSession,
      () => {},
      "",
      remoteCtx,
    );
    const res = responses[0].functionResponses[0].response.output;
    expect(res.success).toBe(false);
    expect(res.blocked).toBe(true);
    expect(desktopSecurityGate.isConfigured()).toBe(false);
  });

  it("establishes standard operator session without 401 and allows /api/memories and /api/security/desktop-passcode", async () => {
    const app = createHttpApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    baseUrl = `http://127.0.0.1:${port}`;

    // 1. Standard session succeeds (no passcode needed on startup)
    const sessRes = await fetch(`${baseUrl}/api/security/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: "desktop_local",
        identityId: "local_operator",
        role: "standard",
      }),
    });
    expect(sessRes.status).toBe(200);
    const sessData = await sessRes.json();
    const accessToken = sessData.tokens?.accessToken;
    expect(accessToken).toBeTruthy();

    // 2. /api/memories succeeds with Bearer token
    const memRes = await fetch(`${baseUrl}/api/memories`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(memRes.status).toBe(200);

    // 3. /api/security/desktop-passcode succeeds with standard operator token
    const passRes = await fetch(`${baseUrl}/api/security/desktop-passcode`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ newPasscode: "NewLocalPass2026" }),
    });
    expect(passRes.status).toBe(200);
    const passData = await passRes.json();
    expect(passData.success).toBe(true);
    expect(passData.isPasscodeConfigured).toBe(true);
  });
});
