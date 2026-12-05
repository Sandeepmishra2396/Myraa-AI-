import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { sharedAccountMemoryManager } from "../../backend/device/SharedAccountMemoryManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";

describe("FIX-08 — SEC-10 Account, Registration & Admin Privilege Abuse Security", () => {
  let server: http.Server;
  let baseUrl: string;
  let adminToken: string;
  let standardToken: string;
  let adminSessionId: string;
  let standardSessionId: string;

  beforeEach(async () => {
    identityAuthManager.resetForTesting();
    sharedAccountMemoryManager.resetForTesting();
    desktopSecurityGate.lock("fix08_test_setup");
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("fix08_test_setup");
    }

    const app = createHttpApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    // Create an authenticated admin operator
    const adminRes = identityAuthManager.createSession({
      deviceId: "admin_console_device",
      identityId: "admin_user",
      role: "admin",
      ipAddress: "127.0.0.1",
      userAgent: "vitest-admin",
    });
    adminToken = adminRes.tokens.accessToken;
    adminSessionId = adminRes.session.sessionId;

    // Create an authenticated standard operator
    const stdRes = identityAuthManager.createSession({
      deviceId: "std_console_device",
      identityId: "std_user",
      role: "standard",
      ipAddress: "127.0.0.1",
      userAgent: "vitest-standard",
    });
    standardToken = stdRes.tokens.accessToken;
    standardSessionId = stdRes.session.sessionId;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("fix08_test_teardown");
    }
    identityAuthManager.resetForTesting();
    sharedAccountMemoryManager.resetForTesting();
  });

  // ── 1. POST /api/security/session — Admin Enrollment & Privilege Abuse ───────
  describe("1. Admin Enrollment & Privilege Escalation Defenses", () => {
    it("1.1 Reject admin session creation without passcode when gate is configured", async () => {
      desktopSecurityGate.setPasscode("SecurePasscode#2026!");

      const res = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", deviceId: "attacker_device" }),
      });

      expect(res.status).toBe(401);
      const data = await res.json() as any;
      expect(data.error).toContain("UNAUTHORIZED");
    });

    it("1.2 Reject admin session creation with incorrect passcode", async () => {
      desktopSecurityGate.setPasscode("SecurePasscode#2026!");

      const res = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "admin",
          passcode: "WrongPassword999",
          deviceId: "attacker_device",
        }),
      });

      expect(res.status).toBe(401);
      const data = await res.json() as any;
      expect(data.error).toContain("UNAUTHORIZED");
    });

    it("1.3 Ambient gate unlock state does NOT bypass passcode requirement for new admin session", async () => {
      desktopSecurityGate.setPasscode("SecurePasscode#2026!");
      desktopSecurityGate.verifyPasscode("SecurePasscode#2026!");
      expect(desktopSecurityGate.isUnlocked()).toBe(true);

      // Even while gate is UNLOCKED, an unauthenticated session request for admin MUST supply the passcode
      const res = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", deviceId: "unauthenticated_caller" }),
      });

      expect(res.status).toBe(401);
      const data = await res.json() as any;
      expect(data.error).toContain("UNAUTHORIZED");
    });

    it("1.4 First-run setup: reject admin session creation without setting passcode", async () => {
      // Force unconfigured state
      (desktopSecurityGate as any)._passcode = null;
      expect(desktopSecurityGate.isConfigured()).toBe(false);

      const res = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", deviceId: "first_run_attacker" }),
      });

      expect(res.status).toBe(401);
      const data = await res.json() as any;
      expect(data.error).toContain("UNAUTHORIZED");
    });

    it("1.5 First-run setup: atomic owner enrollment succeeds with initial passcode", async () => {
      (desktopSecurityGate as any)._passcode = null;
      expect(desktopSecurityGate.isConfigured()).toBe(false);

      const res = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "admin",
          passcode: "OwnerInitialPasscode#1",
          deviceId: "owner_workstation",
          identityId: "primary_owner",
        }),
      });

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.tokens.role).toBe("admin");
      expect(desktopSecurityGate.isConfigured()).toBe(true);

      // Race condition defense: immediately after first-run initialization, unauthenticated request is rejected
      const raceRes = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", deviceId: "race_attacker" }),
      });
      expect(raceRes.status).toBe(401);
    });

    it("1.6 Standard user session creation does not require passcode", async () => {
      desktopSecurityGate.setPasscode("SecurePasscode#2026!");

      const res = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "standard",
          deviceId: "guest_device",
          identityId: "regular_user",
        }),
      });

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.tokens.role).toBe("standard");
    });
  });

  // ── 2. POST /api/security/revoke — Ownership & Revocation Security ───────────
  describe("2. Session & Device Revocation Security", () => {
    it("2.1 Unauthenticated session revocation is rejected with 401", async () => {
      const res = await fetch(`${baseUrl}/api/security/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: adminSessionId }),
      });

      expect(res.status).toBe(401);
      const data = await res.json() as any;
      expect(data.error).toMatch(/UNAUTHORIZED/i);
    });

    it("2.2 Standard operator cannot revoke another user's session (rejected with 403)", async () => {
      const res = await fetch(`${baseUrl}/api/security/revoke`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${standardToken}`,
        },
        body: JSON.stringify({ sessionId: adminSessionId }),
      });

      expect(res.status).toBe(403);
      const data = await res.json() as any;
      expect(data.error).toContain("FORBIDDEN");
    });

    it("2.3 Standard operator can revoke their own session", async () => {
      const res = await fetch(`${baseUrl}/api/security/revoke`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${standardToken}`,
        },
        body: JSON.stringify({ sessionId: standardSessionId }),
      });

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.revokedSessionId).toBe(standardSessionId);
    });

    it("2.4 Admin operator can revoke any session or device", async () => {
      const res = await fetch(`${baseUrl}/api/security/revoke`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ deviceId: "std_console_device" }),
      });

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
    });
  });

  // ── 3. POST /api/ux/account/auth — Account Registration & Mutation Security ──
  describe("3. UX Account Registration & Mutation Protection", () => {
    it("3.1 Unauthenticated caller cannot take over an existing account (rejected with 403)", async () => {
      // First register legitimate account
      sharedAccountMemoryManager.registerAccount({
        accountId: "acct-legit-owner",
        displayName: "Legit Owner",
        role: "admin",
      });

      // Attacker attempts to login/hijack existing account without credentials
      const res = await fetch(`${baseUrl}/api/ux/account/auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "login",
          accountId: "acct-legit-owner",
          displayName: "Attacker Hijacker",
        }),
      });

      expect(res.status).toBe(403);
      const data = await res.json() as any;
      expect(data.error).toContain("ACCOUNT_EXISTS_AUTH_REQUIRED");
    });

    it("3.2 Authenticated standard user cannot mutate another user's account (rejected with 403)", async () => {
      sharedAccountMemoryManager.registerAccount({
        accountId: "acct-other-user",
        displayName: "Other User",
        role: "standard",
      });

      // standardToken has identityId "std_user"
      const res = await fetch(`${baseUrl}/api/ux/account/auth`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${standardToken}`,
        },
        body: JSON.stringify({
          action: "login",
          accountId: "acct-other-user",
          displayName: "Tampered Name",
        }),
      });

      expect(res.status).toBe(403);
      const data = await res.json() as any;
      expect(data.error).toContain("FORBIDDEN");
    });

    it("3.3 Unauthenticated new account creation defaults to 'standard' role (never admin)", async () => {
      const res = await fetch(`${baseUrl}/api/ux/account/auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "login",
          accountId: "acct-unauthenticated-new",
          displayName: "New User",
          role: "admin", // Attacker attempts to request admin
        }),
      });

      expect(res.status).toBe(200);
      const acct = sharedAccountMemoryManager.getAccount("acct-unauthenticated-new");
      expect(acct).toBeDefined();
      expect(acct?.role).toBe("standard"); // CLAMPED TO STANDARD!
    });

    it("3.4 Unauthenticated callers cannot revoke devices or mark them lost (rejected with 401)", async () => {
      sharedAccountMemoryManager.registerAccount({
        accountId: "acct-target",
        role: "standard",
      });

      const revokeRes = await fetch(`${baseUrl}/api/ux/account/auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "revoke_device",
          accountId: "acct-target",
          deviceId: "device_target",
        }),
      });
      expect(revokeRes.status).toBe(401);

      const lostRes = await fetch(`${baseUrl}/api/ux/account/auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mark_lost",
          accountId: "acct-target",
          deviceId: "device_target",
        }),
      });
      expect(lostRes.status).toBe(401);
    });

    it("3.5 Authenticated admin operator can manage account and devices", async () => {
      sharedAccountMemoryManager.registerAccount({
        accountId: "acct-managed",
        displayName: "Managed Account",
        role: "standard",
      });
      sharedAccountMemoryManager.registerAccountDevice({
        accountId: "acct-managed",
        deviceId: "managed_phone",
        deviceName: "Phone",
        productType: "MYRAA_MOBILE",
        role: "standard",
      });

      const res = await fetch(`${baseUrl}/api/ux/account/auth`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          action: "set_online",
          accountId: "acct-managed",
          deviceId: "managed_phone",
          online: false,
        }),
      });

      expect(res.status).toBe(200);
      const dev = sharedAccountMemoryManager.getAccountDevice("acct-managed", "managed_phone");
      expect(dev?.online).toBe(false);
    });
  });

  // ── 4. In-Process SharedAccountMemoryManager Security Invariants ─────────────
  describe("4. SharedAccountMemoryManager In-Process Invariants", () => {
    it("4.1 Rejects unauthorized role escalation from standard operator", () => {
      sharedAccountMemoryManager.registerAccount({
        accountId: "acct-test-std",
        role: "standard",
      });

      expect(() => {
        sharedAccountMemoryManager.registerAccount({
          accountId: "acct-test-std",
          role: "admin",
          actorRole: "standard",
          actorIdentityId: "acct-test-std",
        });
      }).toThrow(/UNAUTHORIZED_ROLE_ESCALATION/);
    });

    it("4.2 Rejects mutation of another account by standard operator", () => {
      sharedAccountMemoryManager.registerAccount({
        accountId: "acct-victim",
        role: "standard",
      });

      expect(() => {
        sharedAccountMemoryManager.registerAccount({
          accountId: "acct-victim",
          displayName: "Hacked Name",
          actorRole: "standard",
          actorIdentityId: "acct-attacker",
        });
      }).toThrow(/FORBIDDEN_ACCOUNT_MUTATION/);
    });

    it("4.3 Clamps device role to account role for non-admin callers", () => {
      sharedAccountMemoryManager.registerAccount({
        accountId: "acct-clamped",
        role: "standard",
      });

      const reg = sharedAccountMemoryManager.registerAccountDevice({
        accountId: "acct-clamped",
        deviceId: "phone_123",
        deviceName: "My Phone",
        productType: "MYRAA_MOBILE",
        role: "admin", // attempt escalation
        actorRole: "standard",
      });

      expect(reg.role).toBe("standard"); // Clamped
    });
  });

  // ── 5. Header Spoofing & Loopback Immunity ──────────────────────────────────
  describe("5. Header Spoofing & Loopback Immunity", () => {
    it("5.1 Forged headers (X-Forwarded-For, Host, Origin) cannot bypass admin session requirements", async () => {
      desktopSecurityGate.setPasscode("SecurePasscode#2026!");

      const res = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "127.0.0.1",
          Host: "localhost",
          Origin: "http://localhost:3000",
        },
        body: JSON.stringify({ role: "admin", deviceId: "spoofed_caller" }),
      });

      expect(res.status).toBe(401);
      const data = await res.json() as any;
      expect(data.error).toContain("UNAUTHORIZED");
    });
  });
});
