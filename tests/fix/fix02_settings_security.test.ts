import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import { createHttpApp, redactSensitiveSettings } from "../../backend/gateway/HttpGateway.ts";
import { DesktopSecurityGate, desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { dataFile } from "../../backend/server_paths.ts";

describe("FIX-02 — SEC-06 & SEC-07 Security Remediation Verification", () => {
  let server: http.Server;
  let baseUrl: string;
  let validOperatorToken: string;
  let settingsBackup: string | null = null;
  const settingsPath = dataFile("settings.json");

  beforeEach(async () => {
    // Backup settings file if present
    if (fs.existsSync(settingsPath)) {
      settingsBackup = fs.readFileSync(settingsPath, "utf-8");
    } else {
      settingsBackup = null;
    }

    // Spin up local HTTP server with createHttpApp()
    const app = createHttpApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    baseUrl = `http://127.0.0.1:${port}`;

    // Create a fresh operator session
    const sessionRes = identityAuthManager.createSession({
      deviceId: "fix02-test-operator",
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
    // Restore settings file
    if (settingsBackup !== null) {
      fs.writeFileSync(settingsPath, settingsBackup, "utf-8");
    }
  });

  // =========================================================================
  // 1. SEC-06: Settings Read Protection & Sensitive Redaction
  // =========================================================================
  describe("1. SEC-06: Sensitive Settings Redaction", () => {
    it("never returns plaintext desktopPasscode or credentials via GET /api/settings", async () => {
      // Intentionally write a mock sensitive payload to settings.json
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          autoStart: true,
          wakePhrase: "hey myraa",
          desktopPasscode: "TopSecretPasscode123",
          apiKey: "AIzaSySecretApiKey456",
          nestedData: { token: "secretToken789", safeField: "visible" },
        }),
        "utf-8",
      );

      const res = await fetch(`${baseUrl}/api/settings`);
      expect(res.status).toBe(200);
      const data = await res.json();

      // Sensitive fields must be absent
      expect(data.desktopPasscode).toBeUndefined();
      expect(data.apiKey).toBeUndefined();
      expect(data.nestedData?.token).toBeUndefined();

      // Safe non-sensitive fields must remain intact
      expect(data.autoStart).toBe(true);
      expect(data.wakePhrase).toBe("hey myraa");
      expect(data.nestedData?.safeField).toBe("visible");

      // Non-sensitive boolean indicator must be provided
      expect(data.isPasscodeConfigured).toBe(true);
    });

    it("redactSensitiveSettings utility handles recursive redaction and indicators", () => {
      const input = {
        autoStart: false,
        desktopPasscode: "CustomSecret",
        apiKey: "raw_api_key",
        geminiApiKey: "gemini_key",
        userProfile: {
          name: "Sandeep",
          authToken: "bearer_xyz",
          preferences: {
            theme: "dark",
            password: "user_password",
          },
        },
      };

      const redacted = redactSensitiveSettings(input);
      expect(redacted.desktopPasscode).toBeUndefined();
      expect(redacted.apiKey).toBeUndefined();
      expect(redacted.geminiApiKey).toBeUndefined();
      expect((redacted.userProfile as any).authToken).toBeUndefined();
      expect((redacted.userProfile as any).preferences.password).toBeUndefined();

      expect(redacted.autoStart).toBe(false);
      expect((redacted.userProfile as any).name).toBe("Sandeep");
      expect((redacted.userProfile as any).preferences.theme).toBe("dark");
      expect(redacted.isPasscodeConfigured).toBe(true);
    });

    it("indicates isPasscodeConfigured: false when passcode is missing or deprecated default", () => {
      const unconfigured = redactSensitiveSettings({ autoStart: true });
      expect(unconfigured.isPasscodeConfigured).toBe(false);

      const defaultHardcoded = redactSensitiveSettings({
        autoStart: true,
        desktopPasscode: "Mummy Ka Beta",
      });
      expect(defaultHardcoded.isPasscodeConfigured).toBe(false);
      expect(defaultHardcoded.desktopPasscode).toBeUndefined();
    });
  });

  // =========================================================================
  // 2. SEC-06: Settings Write Security & Authorization Boundary
  // =========================================================================
  describe("2. SEC-06: Settings Write Security & Authorization", () => {
    it("rejects unauthenticated POST /api/settings requests with 401", async () => {
      const res = await fetch(`${baseUrl}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoStart: true }),
      });

      expect(res.status).toBe(401);
      const data = await res.json();
      expect(data.error).toContain("MISSING_OPERATOR_TOKEN");
    });

    it("does not treat loopback/localhost as an excuse to bypass token check on POST /api/settings", async () => {
      const res = await fetch(`${baseUrl}/api/settings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "127.0.0.1",
        },
        body: JSON.stringify({ autoStart: true }),
      });

      expect(res.status).toBe(401);
    });

    it("rejects invalid or expired operator token with 401", async () => {
      const res = await fetch(`${baseUrl}/api/settings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer invalid_operator_token_123",
        },
        body: JSON.stringify({ autoStart: true }),
      });

      expect(res.status).toBe(401);
      const data = await res.json();
      expect(data.error).toMatch(/INVALID.*TOKEN/);
    });

    it("rejects attempt to inject or overwrite desktopPasscode or apiKey via POST /api/settings", async () => {
      const res = await fetch(`${baseUrl}/api/settings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${validOperatorToken}`,
        },
        body: JSON.stringify({
          autoStart: true,
          desktopPasscode: "HackedPasscode999",
        }),
      });

      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain("Cannot modify security credentials");
    });

    it("rejects unapproved or arbitrary fields via POST /api/settings", async () => {
      const res = await fetch(`${baseUrl}/api/settings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${validOperatorToken}`,
        },
        body: JSON.stringify({
          autoStart: true,
          maliciousInjection: "evilPayload",
        }),
      });

      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain("Unrecognized or unauthorized settings field");
    });

    it("rejects invalid data types for allowed fields via POST /api/settings", async () => {
      const res = await fetch(`${baseUrl}/api/settings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${validOperatorToken}`,
        },
        body: JSON.stringify({
          sensitivity: "super_sensitive", // Must be a number 0..100
        }),
      });

      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain("Invalid value or type for setting: 'sensitivity'");
    });

    it("accepts valid schema patch when authenticated and returns redacted result", async () => {
      const res = await fetch(`${baseUrl}/api/settings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${validOperatorToken}`,
        },
        body: JSON.stringify({
          autoStart: true,
          animations: false,
          languagePreference: "hindi",
          sensitivity: 75,
        }),
      });

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.autoStart).toBe(true);
      expect(data.animations).toBe(false);
      expect(data.languagePreference).toBe("hindi");
      expect(data.sensitivity).toBe(75);
      expect(data.desktopPasscode).toBeUndefined();
    });
  });

  // =========================================================================
  // 3. SEC-07: Hardcoded Fallback Passcode Removal & Fail-Closed Gate
  // =========================================================================
  describe("3. SEC-07: Removal of Hardcoded Fallback Passcode", () => {
    let sec07TmpDir = "";

    beforeEach(() => {
      sec07TmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa_fix02_sec07_"));
      const isolatedSettingsPath = path.join(sec07TmpDir, "settings.json");
      vi.spyOn(DesktopSecurityGate.prototype as any, "_getSettingsPath").mockReturnValue(
        isolatedSettingsPath,
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
      (desktopSecurityGate as any)._loadPasscode();
      desktopSecurityGate.reset();
      if (sec07TmpDir && fs.existsSync(sec07TmpDir)) {
        fs.rmSync(sec07TmpDir, { recursive: true, force: true });
      }
    });

    it("fails closed when DesktopSecurityGate has no passcode configured", () => {
      const gate = new DesktopSecurityGate();
      expect(gate.isConfigured()).toBe(false);
      expect(gate.isUnlocked()).toBe(false);

      const verifyResult = gate.verifyPasscode("AnyInputCode");
      expect(verifyResult.success).toBe(false);
      expect(verifyResult.status).toBe("LOCKED");
      expect(gate.isUnlocked()).toBe(false);
      expect(verifyResult.message).toContain("Desktop control passcode is not configured");
    });

    it("fails closed and rejects the former hardcoded fallback 'Mummy Ka Beta'", () => {
      const gate = new DesktopSecurityGate();
      const verifyResult = gate.verifyPasscode("Mummy Ka Beta");
      expect(verifyResult.success).toBe(false);
      expect(gate.isUnlocked()).toBe(false);
      expect(verifyResult.message).toContain("Desktop control passcode is not configured");
    });

    it("rejects attempt to set known hardcoded default passcode via setPasscode", () => {
      const gate = new DesktopSecurityGate();
      const res1 = gate.setPasscode("Mummy Ka Beta");
      expect(res1.success).toBe(false);
      expect(res1.message).toContain("Known insecure default passcodes cannot be used");
      expect(gate.isConfigured()).toBe(false);

      const res2 = gate.setPasscode("मम्मी का बेटा");
      expect(res2.success).toBe(false);
      expect(res2.message).toContain("Known insecure default passcodes cannot be used");
      expect(gate.isConfigured()).toBe(false);
    });

    it("verifies and unlocks successfully when a unique secure passcode is configured", () => {
      const gate = new DesktopSecurityGate();
      const setRes = gate.setPasscode("QuantumShield#2026");
      expect(setRes.success).toBe(true);
      expect(gate.isConfigured()).toBe(true);

      // Wrong code fails
      const failRes = gate.verifyPasscode("WrongGuess");
      expect(failRes.success).toBe(false);
      expect(gate.isUnlocked()).toBe(false);

      // Correct code unlocks
      const okRes = gate.verifyPasscode("QuantumShield#2026");
      expect(okRes.success).toBe(true);
      expect(okRes.status).toBe("UNLOCKED");
      expect(gate.isUnlocked()).toBe(true);
      expect(okRes.message).toContain("Code verified!");
    });

    it("dedicated endpoint POST /api/security/desktop-passcode allows authenticated passcode setup", async () => {
      // 1. Unauthenticated fails
      const unauth = await fetch(`${baseUrl}/api/security/desktop-passcode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newPasscode: "SecureAlphaPasscode99" }),
      });
      expect(unauth.status).toBe(401);

      // 2. Insecure default fails
      const insecure = await fetch(`${baseUrl}/api/security/desktop-passcode`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${validOperatorToken}`,
        },
        body: JSON.stringify({ newPasscode: "Mummy Ka Beta" }),
      });
      expect(insecure.status).toBe(400);
      const insecureData = await insecure.json();
      expect(insecureData.error).toContain("Known insecure default passcodes cannot be used");

      // 3. Valid secure passcode succeeds
      const valid = await fetch(`${baseUrl}/api/security/desktop-passcode`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${validOperatorToken}`,
        },
        body: JSON.stringify({ newPasscode: "SecureAlphaPasscode99" }),
      });
      expect(valid.status).toBe(200);
      const validData = await valid.json();
      expect(validData.success).toBe(true);
      expect(validData.isPasscodeConfigured).toBe(true);
    });
  });
});
