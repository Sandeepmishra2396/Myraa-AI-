import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { pairingManager } from "../../backend/remote/PairingManager.ts";
import {
  setAuthTokens,
  getAccessToken,
  getRefreshToken,
  getDeviceToken,
  clearAuthTokens,
  saveSessionMetadata,
  loadSessionMetadata,
  clearSessionMetadata,
  purgeUnsafeStorage,
  SESSION_META_KEY,
} from "../../frontend/lib/secureTokenStore.ts";

describe("FIX-09 — SEC-11 Sensitive Authentication Tokens in localStorage Remediation", () => {
  let server: http.Server;
  let baseUrl: string;
  let adminPasscode: string;

  beforeEach(async () => {
    identityAuthManager.resetForTesting();
    pairingManager.reset();
    clearAuthTokens();
    clearSessionMetadata();

    adminPasscode = "Sec11TestPass#2026";
    desktopSecurityGate.lock("fix09_setup");
    desktopSecurityGate.setPasscode(adminPasscode, "admin_owner");

    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("fix09_setup");
    }

    const app = createHttpApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe("Backend HttpOnly & SameSite=Strict Cookie Architecture", () => {
    it("T01: POST /api/security/session sets HttpOnly, SameSite=Strict cookies for session tokens", async () => {
      const res = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "desktop_console",
          identityId: "local_operator",
          role: "admin",
          passcode: adminPasscode,
        }),
      });

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.tokens?.accessToken).toBeDefined();

      const setCookieHeader = res.headers.get("set-cookie") || "";
      expect(setCookieHeader).toContain("myraa_access_token=");
      expect(setCookieHeader).toContain("myraa_refresh_token=");
      expect(setCookieHeader.toLowerCase()).toContain("httponly");
      expect(setCookieHeader.toLowerCase()).toContain("samesite=strict");
    });

    it("T02: requireAuthenticatedClient accepts requests with valid HttpOnly cookie without Authorization header", async () => {
      // 1. Establish session
      const sessionRes = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "desktop_console",
          identityId: "local_operator",
          role: "admin",
          passcode: adminPasscode,
        }),
      });
      const data = await sessionRes.json();
      const accessToken = data.tokens.accessToken;

      // 2. Request GET /api/memories passing ONLY cookie, NO Authorization header
      const memoryRes = await fetch(`${baseUrl}/api/memories`, {
        method: "GET",
        headers: {
          Cookie: `myraa_access_token=${accessToken}`,
        },
      });

      expect(memoryRes.status).toBe(200);
      const memories = await memoryRes.json();
      expect(Array.isArray(memories)).toBe(true);
    });

    it("T03: CSRF Defense: blocks mutating request with cookie when Sec-Fetch-Site is cross-site", async () => {
      const sessionRes = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "desktop_console",
          identityId: "local_operator",
          role: "admin",
          passcode: adminPasscode,
        }),
      });
      const data = await sessionRes.json();
      const accessToken = data.tokens.accessToken;

      // Mutating POST request with cross-site Sec-Fetch-Site header
      const mutateRes = await fetch(`${baseUrl}/api/memories`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `myraa_access_token=${accessToken}`,
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({
          category: "general",
          text: "Malicious cross-site injection attempt",
        }),
      });

      expect(mutateRes.status).toBe(403);
      const err = await mutateRes.json();
      expect(err.error).toContain("CSRF_CROSS_SITE_FORBIDDEN");
    });

    it("T04: CSRF Defense: blocks mutating request with cookie when Origin or Referer does not match target host", async () => {
      const sessionRes = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "desktop_console",
          identityId: "local_operator",
          role: "admin",
          passcode: adminPasscode,
        }),
      });
      const data = await sessionRes.json();
      const accessToken = data.tokens.accessToken;

      // Mutating POST request with foreign attacker Origin
      const mutateRes = await fetch(`${baseUrl}/api/memories`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `myraa_access_token=${accessToken}`,
          Origin: "http://evil-attacker.example.com",
        },
        body: JSON.stringify({
          category: "general",
          text: "Malicious cross-origin attack",
        }),
      });

      expect(mutateRes.status).toBe(403);
      const err = await mutateRes.json();
      expect(err.error).toMatch(/CSRF_ORIGIN_MISMATCH|CORS_ORIGIN_DENIED/);

      // Also test with foreign Referer (when Origin header is absent)
      const refererRes = await fetch(`${baseUrl}/api/memories`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `myraa_access_token=${accessToken}`,
          Referer: "http://evil-attacker.example.com/phishing",
        },
        body: JSON.stringify({
          category: "general",
          text: "Malicious referer attack",
        }),
      });

      expect(refererRes.status).toBe(403);
      const refErr = await refererRes.json();
      expect(refErr.error).toContain("CSRF_ORIGIN_MISMATCH");
    });

    it("T05: POST /api/security/refresh rotates tokens via cookie without body refreshToken", async () => {
      const sessionRes = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "desktop_console",
          identityId: "local_operator",
          role: "admin",
          passcode: adminPasscode,
        }),
      });
      const data = await sessionRes.json();
      const refreshToken = data.tokens.refreshToken;

      // Rotate via cookie without sending refreshToken in JSON body
      const refreshRes = await fetch(`${baseUrl}/api/security/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `myraa_refresh_token=${refreshToken}`,
          Origin: baseUrl,
        },
        body: JSON.stringify({}),
      });

      expect(refreshRes.status).toBe(200);
      const refreshData = await refreshRes.json();
      expect(refreshData.tokens?.accessToken).toBeDefined();

      const refreshCookies = refreshRes.headers.get("set-cookie") || "";
      expect(refreshCookies).toContain("myraa_access_token=");
      expect(refreshCookies).toContain("myraa_refresh_token=");
    });

    it("T06: POST /api/security/revoke clears authentication cookies with Max-Age=0", async () => {
      const sessionRes = await fetch(`${baseUrl}/api/security/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "desktop_console",
          identityId: "local_operator",
          role: "admin",
          passcode: adminPasscode,
        }),
      });
      const data = await sessionRes.json();
      const accessToken = data.tokens.accessToken;
      const sessionId = data.session.sessionId;

      const revokeRes = await fetch(`${baseUrl}/api/security/revoke`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ sessionId }),
      });

      expect(revokeRes.status).toBe(200);
      const cookieHeader = revokeRes.headers.get("set-cookie") || "";
      expect(cookieHeader).toContain("Max-Age=0");
    });

    it("T07: POST /api/remote/pair sets HttpOnly cookies for remote paired device and session", async () => {
      // 1. Generate pairing PIN as admin
      const adminRes = identityAuthManager.createSession({
        deviceId: "admin_device",
        identityId: "admin_user",
        role: "admin",
        ipAddress: "127.0.0.1",
      });
      const pinRes = await fetch(`${baseUrl}/api/remote/pair-code`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminRes.tokens.accessToken}`,
        },
      });
      const { code } = await pinRes.json();

      // 2. Pair device
      const pairRes = await fetch(`${baseUrl}/api/remote/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          deviceName: "Test Mobile Device",
          deviceType: "mobile",
        }),
      });

      expect(pairRes.status).toBe(201);
      const pairCookies = pairRes.headers.get("set-cookie") || "";
      expect(pairCookies).toContain("myraa_access_token=");
      expect(pairCookies).toContain("myraa_refresh_token=");
      expect(pairCookies).toContain("myraa_device_token=");
      expect(pairCookies.toLowerCase()).toContain("httponly");
      expect(pairCookies.toLowerCase()).toContain("samesite=strict");
    });

    it("T08: POST /api/remote/security/logout-all clears all cookies", async () => {
      const adminRes = identityAuthManager.createSession({
        deviceId: "admin_device",
        identityId: "admin_user",
        role: "admin",
        ipAddress: "127.0.0.1",
      });

      const logoutRes = await fetch(`${baseUrl}/api/remote/security/logout-all`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminRes.tokens.accessToken}`,
        },
        body: JSON.stringify({ reason: "Operator test logout" }),
      });

      expect(logoutRes.status).toBe(200);
      const cookieHeader = logoutRes.headers.get("set-cookie") || "";
      expect(cookieHeader).toContain("Max-Age=0");
    });

    it("T09: Missing token or cookie fails closed with 401 UNAUTHORIZED", async () => {
      const unauthRes = await fetch(`${baseUrl}/api/memories`, {
        method: "GET",
      });
      expect(unauthRes.status).toBe(401);
      const err = await unauthRes.json();
      expect(err.error).toContain("UNAUTHORIZED");
    });

    it("T10: Invalid or expired cookie token fails closed with 401", async () => {
      const forgedRes = await fetch(`${baseUrl}/api/memories`, {
        method: "GET",
        headers: {
          Cookie: "myraa_access_token=myraa_at_forged_invalid_token",
        },
      });
      expect(forgedRes.status).toBe(401);
    });
  });

  describe("Frontend In-Memory Token Manager & Metadata Separation", () => {
    // Mock window and localStorage for Node.js Vitest environment
    const storage: Record<string, string> = {};
    const mockLocalStorage = {
      getItem: (k: string) => storage[k] ?? null,
      setItem: (k: string, v: string) => { storage[k] = String(v); },
      removeItem: (k: string) => { delete storage[k]; },
      clear: () => { Object.keys(storage).forEach((k) => delete storage[k]); },
      key: (i: number) => Object.keys(storage)[i] ?? null,
      get length() { return Object.keys(storage).length; },
    };

    beforeEach(() => {
      mockLocalStorage.clear();
      (global as any).window = { location: { hostname: "localhost" } };
      (global as any).localStorage = mockLocalStorage;
      clearAuthTokens();
    });

    afterEach(() => {
      mockLocalStorage.clear();
    });

    it("T11: In-memory store holds access, refresh, and device tokens strictly in RAM", () => {
      setAuthTokens({
        accessToken: "myraa_at_secret_access_token_123",
        refreshToken: "myraa_rf_secret_refresh_token_456",
        deviceToken: "sora_dev_secret_device_token_789",
      });

      expect(getAccessToken()).toBe("myraa_at_secret_access_token_123");
      expect(getRefreshToken()).toBe("myraa_rf_secret_refresh_token_456");
      expect(getDeviceToken()).toBe("sora_dev_secret_device_token_789");

      // Verify ZERO tokens leaked into localStorage
      expect(storage["myraa_operator_session"]).toBeUndefined();
      expect(storage["sora_remote_session"]).toBeUndefined();
      expect(Object.keys(storage).length).toBe(0);

      clearAuthTokens();
      expect(getAccessToken()).toBeNull();
      expect(getRefreshToken()).toBeNull();
      expect(getDeviceToken()).toBeNull();
    });

    it("T12: saveSessionMetadata strictly strips sensitive tokens and secrets before persisting", () => {
      const dirtySessionWithSecrets = {
        deviceId: "dev_mobile_001",
        deviceName: "Myraa Mobile",
        deviceType: "mobile",
        role: "admin",
        pairedAt: 1700000000,
        accessToken: "myraa_at_MUST_BE_STRIPPED",
        refreshToken: "myraa_rf_MUST_BE_STRIPPED",
        token: "sora_dev_MUST_BE_STRIPPED",
        passcode: "SecretPasscode123",
      };

      saveSessionMetadata(dirtySessionWithSecrets);

      const storedRaw = storage[SESSION_META_KEY];
      expect(storedRaw).toBeDefined();
      expect(storedRaw).not.toContain("myraa_at_");
      expect(storedRaw).not.toContain("myraa_rf_");
      expect(storedRaw).not.toContain("sora_dev_");
      expect(storedRaw).not.toContain("SecretPasscode123");

      const loaded = loadSessionMetadata();
      expect(loaded).toBeDefined();
      expect(loaded?.deviceId).toBe("dev_mobile_001");
      expect(loaded?.role).toBe("admin");
      expect((loaded as any).accessToken).toBeUndefined();
      expect((loaded as any).refreshToken).toBeUndefined();
      expect((loaded as any).token).toBeUndefined();
    });

    it("T13: purgeUnsafeStorage proactively scrubs legacy tokens from localStorage and preserves memory state", () => {
      // Seed legacy storage with sensitive tokens
      storage["myraa_operator_session"] = JSON.stringify({
        tokens: {
          accessToken: "myraa_at_legacy_operator_token",
          refreshToken: "myraa_rf_legacy_refresh_token",
        },
        session: { role: "admin" },
      });
      storage["sora_remote_session"] = JSON.stringify({
        deviceId: "legacy_phone",
        deviceName: "Old iPhone",
        token: "sora_dev_legacy_device_token",
        role: "standard",
      });
      storage["random_token_key"] = "myraa_at_stray_token";

      const purgeResult = purgeUnsafeStorage();

      // Check legacy keys purged from localStorage
      expect(storage["myraa_operator_session"]).toBeUndefined();
      expect(storage["sora_remote_session"]).toBeUndefined();
      expect(storage["random_token_key"]).toBeUndefined();
      expect(purgeResult.purgedKeys).toContain("myraa_operator_session");
      expect(purgeResult.purgedKeys).toContain("sora_remote_session");
      expect(purgeResult.purgedKeys).toContain("random_token_key");

      // Verify tokens were migrated to memory only
      expect(getAccessToken()).toBe("myraa_at_legacy_operator_token");
      expect(getRefreshToken()).toBe("myraa_rf_legacy_refresh_token");
      expect(getDeviceToken()).toBe("sora_dev_legacy_device_token");

      // Verify safe metadata was saved without tokens
      const meta = loadSessionMetadata();
      expect(meta?.deviceId).toBe("legacy_phone");
      expect((meta as any)?.token).toBeUndefined();
    });
  });
});
