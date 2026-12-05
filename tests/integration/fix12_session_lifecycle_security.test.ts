import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { remoteSessionManager } from "../../backend/remote/RemoteSessionManager.ts";
import { remoteStore } from "../../backend/remote/RemoteStore.ts";
import {
  ACCESS_TOKEN_TTL_MS,
  REFRESH_TOKEN_TTL_MS,
  SESSION_IDLE_TIMEOUT_MS,
  MAX_SESSION_LIFETIME_MS,
} from "../../backend/security/SecurityTypes.ts";

describe("FIX-12 (SEC-14) — In-Memory-Only Session Management & Lifecycle Security Suite", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    identityAuthManager.resetForTesting();
    remoteSessionManager.resetForTesting();
    await remoteStore.clearStore();

    const app = createHttpApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as any;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe("1. Session Creation & Core Validation", () => {
    it("creates a secure session with valid access and refresh token", () => {
      const { session, tokens } = identityAuthManager.createSession({
        deviceId: "dev_test_01",
        identityId: "user_test_01",
        role: "standard",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });

      expect(session.sessionId).toBeDefined();
      expect(session.revoked).toBe(false);
      expect(tokens.accessToken).toMatch(/^myraa_at_/);
      expect(tokens.refreshToken).toMatch(/^[0-9a-f-]+\.myraa_rf_/);

      const validation = identityAuthManager.validateAccessToken(tokens.accessToken, "127.0.0.1");
      expect(validation.valid).toBe(true);
      expect(validation.session?.sessionId).toBe(session.sessionId);
      expect(validation.session?.deviceId).toBe("dev_test_01");
      expect(validation.session?.role).toBe("standard");
    });

    it("rejects malformed tokens, bad signatures, or empty input", () => {
      expect(identityAuthManager.validateAccessToken("").valid).toBe(false);
      expect(identityAuthManager.validateAccessToken("invalid_prefix_xxx").valid).toBe(false);
      expect(identityAuthManager.validateAccessToken("myraa_at_badpayload.badsig").valid).toBe(false);
    });
  });

  describe("2. Expiration & Idle Timeout Lifecycle Enforcement", () => {
    it("rejects token past access token expiration", () => {
      const { tokens } = identityAuthManager.createSession({
        deviceId: "dev_exp_01",
        identityId: "user_exp_01",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      // Advance time beyond access token TTL
      const originalNow = Date.now;
      try {
        Date.now = () => originalNow() + ACCESS_TOKEN_TTL_MS + 5000;
        const validation = identityAuthManager.validateAccessToken(tokens.accessToken, "127.0.0.1");
        expect(validation.valid).toBe(false);
        expect(validation.error).toMatch(/TOKEN_EXPIRED/);
      } finally {
        Date.now = originalNow;
      }
    });

    it("rejects session that exceeds idle inactivity threshold", () => {
      const { session, tokens } = identityAuthManager.createSession({
        deviceId: "dev_idle_01",
        identityId: "user_idle_01",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      // Simulate idle gap greater than SESSION_IDLE_TIMEOUT_MS
      identityAuthManager.updateSessionForTesting(session.sessionId, {
        lastActivityAt: Date.now() - (SESSION_IDLE_TIMEOUT_MS + 1000),
      });

      const validation = identityAuthManager.validateAccessToken(tokens.accessToken, "127.0.0.1");
      expect(validation.valid).toBe(false);
      expect(validation.error).toMatch(/SESSION_EXPIRED.*inactivity/i);
      expect(identityAuthManager.isSessionRevoked(session.sessionId)).toBe(true);
    });

    it("rejects session past absolute session max lifetime", () => {
      const { session, tokens } = identityAuthManager.createSession({
        deviceId: "dev_max_01",
        identityId: "user_max_01",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      identityAuthManager.updateSessionForTesting(session.sessionId, {
        expiresAt: Date.now() - 1000,
      });

      const validation = identityAuthManager.validateAccessToken(tokens.accessToken, "127.0.0.1");
      expect(validation.valid).toBe(false);
      expect(validation.error).toMatch(/SESSION_EXPIRED/);
    });

    it("refreshSession rejects session that has exceeded idle timeout or expiration", () => {
      const { session, tokens } = identityAuthManager.createSession({
        deviceId: "dev_ref_idle",
        identityId: "user_ref_idle",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      identityAuthManager.updateSessionForTesting(session.sessionId, {
        lastActivityAt: Date.now() - (SESSION_IDLE_TIMEOUT_MS + 2000),
      });

      expect(() => {
        identityAuthManager.refreshSession(tokens.refreshToken, "127.0.0.1");
      }).toThrow(/SESSION_EXPIRED.*inactivity/i);
    });
  });

  describe("3. Immediate Session Revocation & Persistent Tombstones", () => {
    it("revoking a session immediately blocks token validation and refresh", () => {
      const { session, tokens } = identityAuthManager.createSession({
        deviceId: "dev_rev_01",
        identityId: "user_rev_01",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      expect(identityAuthManager.isSessionRevoked(session.sessionId)).toBe(false);

      const revoked = identityAuthManager.revokeSession(session.sessionId, "Test operator termination");
      expect(revoked).toBe(true);
      expect(identityAuthManager.isSessionRevoked(session.sessionId)).toBe(true);

      const validation = identityAuthManager.validateAccessToken(tokens.accessToken, "127.0.0.1");
      expect(validation.valid).toBe(false);
      expect(validation.error).toMatch(/SESSION_REVOKED/);

      expect(() => {
        identityAuthManager.refreshSession(tokens.refreshToken, "127.0.0.1");
      }).toThrow(/SESSION_REVOKED/);
    });

    it("revoking a device revokes all current sessions and blocks future tokens for that device", () => {
      const { session: s1, tokens: t1 } = identityAuthManager.createSession({
        deviceId: "dev_target_multi",
        identityId: "user_multi",
        role: "standard",
        ipAddress: "127.0.0.1",
      });
      const { session: s2, tokens: t2 } = identityAuthManager.createSession({
        deviceId: "dev_target_multi",
        identityId: "user_multi",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      const count = identityAuthManager.revokeDevice("dev_target_multi", "Lost device security containment");
      expect(count).toBeGreaterThanOrEqual(2);
      expect(identityAuthManager.isDeviceRevoked("dev_target_multi")).toBe(true);
      expect(identityAuthManager.isSessionRevoked(s1.sessionId)).toBe(true);
      expect(identityAuthManager.isSessionRevoked(s2.sessionId)).toBe(true);

      expect(identityAuthManager.validateAccessToken(t1.accessToken).valid).toBe(false);
      expect(identityAuthManager.validateAccessToken(t2.accessToken).valid).toBe(false);
    });
  });

  describe("4. Server Restart & Recovery Anti-Resurrection Protection", () => {
    it("prevents a revoked session from resurrecting as valid after a server restart", async () => {
      const { session, tokens } = identityAuthManager.createSession({
        deviceId: "dev_restart_test",
        identityId: "user_restart",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      // Revoke the session before restart
      identityAuthManager.revokeSession(session.sessionId, "Revoked prior to restart");
      expect(identityAuthManager.isSessionRevoked(session.sessionId)).toBe(true);

      // Wait a tick for async disk persistence
      await new Promise((r) => setTimeout(r, 50));

      // Simulate server crash or restart (clearing all in-memory sessions, re-reading disk)
      identityAuthManager.simulateServerRestart();

      // Access token is mathematically unexpired, but persistent tombstone must block resurrection
      const postRestartValidation = identityAuthManager.validateAccessToken(tokens.accessToken, "127.0.0.1");
      expect(postRestartValidation.valid).toBe(false);
      expect(postRestartValidation.error).toMatch(/SESSION_REVOKED/);
      expect(identityAuthManager.isSessionRevoked(session.sessionId)).toBe(true);
    });

    it("prevents tokens from a revoked device from resurrecting after a server restart", async () => {
      const { tokens } = identityAuthManager.createSession({
        deviceId: "dev_revoked_device_restart",
        identityId: "user_dev_restart",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      identityAuthManager.revokeDevice("dev_revoked_device_restart", "Device stolen");
      await new Promise((r) => setTimeout(r, 50));

      identityAuthManager.simulateServerRestart();

      const validation = identityAuthManager.validateAccessToken(tokens.accessToken, "127.0.0.1");
      expect(validation.valid).toBe(false);
      expect(validation.error).toMatch(/SESSION_REVOKED/);
    });

    it("safely rehydrates a legitimate, non-revoked session after a server restart", async () => {
      const { session, tokens } = identityAuthManager.createSession({
        deviceId: "dev_legit_restart",
        identityId: "user_legit",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      // Wipe memory to simulate restart without revoking
      identityAuthManager.simulateServerRestart();

      const validation = identityAuthManager.validateAccessToken(tokens.accessToken, "127.0.0.1");
      expect(validation.valid).toBe(true);
      expect(validation.session?.sessionId).toBe(session.sessionId);
      expect(validation.session?.deviceId).toBe("dev_legit_restart");
      expect(validation.session?.revoked).toBe(false);
    });
  });

  describe("5. RemoteSessionManager & Device Revocation Synchronization", () => {
    it("remoteSessionManager.revokeDevice triggers identityAuthManager.revokeDevice", async () => {
      const device = {
        id: "dev_sync_rev",
        name: "Sync Test Phone",
        deviceType: "mobile" as const,
        role: "standard" as const,
        tokenHash: "abc",
        pairedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        revoked: false,
      };
      await remoteStore.saveDevice(device);

      const { session, tokens } = identityAuthManager.createSession({
        deviceId: device.id,
        identityId: `device:${device.id}`,
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      expect(identityAuthManager.validateAccessToken(tokens.accessToken).valid).toBe(true);

      // Revoke through RemoteSessionManager
      const success = await remoteSessionManager.revokeDevice(device.id, "Device unlinked via remote manager");
      expect(success).toBe(true);

      // Verify that IdentityAuthManager is synchronized and rejects tokens
      expect(identityAuthManager.isDeviceRevoked(device.id)).toBe(true);
      const postRevoke = identityAuthManager.validateAccessToken(tokens.accessToken);
      expect(postRevoke.valid).toBe(false);
      expect(postRevoke.error).toMatch(/SESSION_REVOKED/);
    });
  });

  describe("6. First-Class Logout Endpoints (/api/auth/logout & /api/remote/logout)", () => {
    it("POST /api/auth/logout revokes the active session and clears auth cookies", async () => {
      const { session, tokens } = identityAuthManager.createSession({
        deviceId: "dev_logout_test",
        identityId: "user_logout",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      const res = await fetch(`${baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.accessToken}`,
        },
      });

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);

      // Check Set-Cookie headers clear auth cookies
      const rawCookies = res.headers.get("set-cookie") || "";
      expect(rawCookies).toMatch(/myraa_access_token=/);

      // Session is now revoked server-side
      expect(identityAuthManager.isSessionRevoked(session.sessionId)).toBe(true);
      const validation = identityAuthManager.validateAccessToken(tokens.accessToken);
      expect(validation.valid).toBe(false);
      expect(validation.error).toMatch(/SESSION_REVOKED/);
    });

    it("POST /api/remote/logout revokes session presented via HttpOnly cookies", async () => {
      const { session, tokens } = identityAuthManager.createSession({
        deviceId: "dev_cookie_logout",
        identityId: "user_cookie_logout",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      const res = await fetch(`${baseUrl}/api/remote/logout`, {
        method: "POST",
        headers: {
          Cookie: `myraa_access_token=${tokens.accessToken}`,
        },
      });

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);

      expect(identityAuthManager.isSessionRevoked(session.sessionId)).toBe(true);
    });
  });

  describe("7. Session Sweeping & Resource Hygiene", () => {
    it("sweepExpiredSessions prunes stale in-memory sessions", () => {
      const { session: s1 } = identityAuthManager.createSession({
        deviceId: "dev_sweep_1",
        identityId: "user_sweep_1",
        role: "standard",
        ipAddress: "127.0.0.1",
      });
      const { session: s2 } = identityAuthManager.createSession({
        deviceId: "dev_sweep_2",
        identityId: "user_sweep_2",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      // Mark s1 as expired
      identityAuthManager.updateSessionForTesting(s1.sessionId, {
        expiresAt: Date.now() - 5000,
      });

      const { expiredSessions } = identityAuthManager.sweepExpiredSessions();
      expect(expiredSessions).toBeGreaterThanOrEqual(1);

      expect(identityAuthManager.getSession(s1.sessionId)).toBeUndefined();
      expect(identityAuthManager.getSession(s2.sessionId)).toBeDefined();
    });
  });
});
