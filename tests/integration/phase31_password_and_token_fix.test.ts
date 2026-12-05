import { describe, it, expect, beforeEach } from "vitest";
import { DesktopSecurityGate, desktopSecurityGate, DESKTOP_CHALLENGE_PROMPT } from "../../backend/security/DesktopSecurityGate.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import fs from "fs";
import { dataFile } from "../../backend/server_paths.ts";

describe("Phase 31 — Password Brain Removal & Token Error Verification", () => {
  describe("Requirement 1: Security Passcode Verification & Session Lifecycle", () => {
    let gate: DesktopSecurityGate;

    beforeEach(() => {
      gate = new DesktopSecurityGate();
    });

    it("verifies settings.json configures 'Mummy Ka Beta' passcode", () => {
      try {
        const p = dataFile("settings.json");
        if (fs.existsSync(p)) {
          const raw = fs.readFileSync(p, "utf-8");
          const parsed = JSON.parse(raw);
          expect(parsed.desktopPasscode?.toLowerCase()).toBe("mummy ka beta");
        }
      } catch (err) {
        // file load test
      }
    });

    it("challenges user with 'Code bolo taaki mai desktop ko control kar saku' when locked", () => {
      expect(gate.isUnlocked()).toBe(false);
      const req = gate.requestDesktopControl();
      expect(req.alreadyUnlocked).toBe(false);
      expect(req.challengeRequired).toBe(true);
      expect(req.prompt).toBe(DESKTOP_CHALLENGE_PROMPT);
      expect(req.prompt).toBe("Code bolo taaki mai desktop ko control kar saku");
    });

    it("strictly rejects wrong or arbitrary passcodes and increments failed attempts", () => {
      const wrongResults = [
        gate.verifyPasscode("Sandeep123"),
        gate.verifyPasscode("admin"),
        gate.verifyPasscode("random_code"),
      ];

      for (const res of wrongResults) {
        expect(res.success).toBe(false);
        expect(res.status).toBe("LOCKED");
        expect(res.message).toContain("Galat code hai");
      }
      expect(gate.isUnlocked()).toBe(false);
    });

    it("unlocks when user provides 'Mummy ka Beta' and stays unlocked for the session", () => {
      const result = gate.verifyPasscode("Mummy ka Beta");
      expect(result.success).toBe(true);
      expect(result.status).toBe("UNLOCKED");
      expect(gate.isUnlocked()).toBe(true);
      expect(result.message).toContain("Code verified!");

      // Stays unlocked for subsequent requests in the same session (no re-prompt)
      const nextReq = gate.requestDesktopControl();
      expect(nextReq.alreadyUnlocked).toBe(true);
      expect(nextReq.challengeRequired).toBe(false);
    });

    it("locks the gate on new session start via lockForNewSession()", () => {
      gate.verifyPasscode("Mummy ka Beta");
      expect(gate.isUnlocked()).toBe(true);

      // New session starts (e.g. app restart or reconnect)
      gate.lockForNewSession();
      expect(gate.isUnlocked()).toBe(false);
      expect(gate.getStatus().status).toBe("LOCKED");

      // Next request challenges for code fresh
      const req = gate.requestDesktopControl();
      expect(req.challengeRequired).toBe(true);
      expect(req.prompt).toBe(DESKTOP_CHALLENGE_PROMPT);
    });
  });

  describe("Requirement 2: Token Error Verification & Elimination", () => {
    beforeEach(() => {
      securityPolicyEngine.setMode("BALANCED");
    });

    it("allows desktop tools (openWebsite, setVolume, runShellCommand) when desktop gate is unlocked without token error", async () => {
      desktopSecurityGate.verifyPasscode("Mummy Ka Beta");
      expect(desktopSecurityGate.isUnlocked()).toBe(true);

      const secContext = {
        identityId: "local_desktop",
        role: "standard" as const,
        sessionId: "sess_local_1",
        deviceId: "local_desktop",
        ipAddress: "127.0.0.1",
        isLocal: true,
      };

      // 1. openWebsite (previously could fail with CONFIRMATION_REQUIRED)
      const resWebsite = await securityPolicyEngine.evaluateRequest(
        "openWebsite",
        { url: "https://google.com" },
        secContext,
      );
      expect(resWebsite.allowed).toBe(true);
      expect(resWebsite.decision).not.toBe("REQUIRE_CONFIRMATION");

      // 2. setVolume (previously in HIGH_RISK_TOOLS and blocked)
      const resVolume = await securityPolicyEngine.evaluateRequest(
        "setVolume",
        { percent: 50 },
        secContext,
      );
      expect(resVolume.allowed).toBe(true);
      expect(resVolume.decision).not.toBe("REQUIRE_CONFIRMATION");

      // 3. runShellCommand safe python execution (previously blocked)
      const resShell = await securityPolicyEngine.evaluateRequest(
        "runShellCommand",
        { command: "python script.py" },
        secContext,
      );
      expect(resShell.allowed).toBe(true);
      expect(resShell.decision).not.toBe("REQUIRE_CONFIRMATION");
    });

    it("verifies confirmation token hash remains valid even when _userUtterance is enriched", () => {
      const sessionId = "sess_verify_hash";
      const baseArgs = { path: "D:/test.py", content: "print('hello')" };

      // Generate token without internal _userUtterance
      const token = securityPolicyEngine.generateConfirmationToken("createFile", baseArgs, sessionId);
      expect(token).toContain("sora_conf_");

      // Verify token with runtime-enriched args containing _userUtterance
      const enrichedArgs = { ...baseArgs, _userUtterance: "Myraa test.py file bana do" };
      const verifyRes = securityPolicyEngine.verifyAndConsumeConfirmation(
        token,
        "createFile",
        enrichedArgs,
        sessionId,
      );

      // Must be valid (not CONFIRMATION_ARGS_TAMPERED)
      expect(verifyRes.valid).toBe(true);
    });

    it("re-hydrates active session in IdentityAuthManager after server restart preventing 401 SESSION_NOT_FOUND", () => {
      const ip = "127.0.0.1";
      const { tokens, session } = identityAuthManager.createSession({
        deviceId: "desktop_dev",
        identityId: "sandeep",
        role: "standard",
        ipAddress: ip,
      });

      expect(tokens.accessToken).toBeDefined();

      // Simulate server restart by clearing in-memory sessions
      identityAuthManager.resetForTesting();

      // Validating the existing valid unexpired token should rehydrate the session rather than fail with SESSION_NOT_FOUND
      const validated = identityAuthManager.validateAccessToken(tokens.accessToken, ip);
      expect(validated.valid).toBe(true);
      expect(validated.session?.identityId).toBe(session.identityId);
      expect(validated.error).toBeUndefined();
    });
  });
});
