import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { remoteStore } from "../../backend/remote/RemoteStore.ts";
import { pairingManager } from "../../backend/remote/PairingManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";

describe("FIX-06 — SEC-08 Loopback Authentication & Privilege Escalation Defense", () => {
  let server: http.Server;
  let baseUrl: string;
  let adminOperatorToken: string;
  let standardOperatorToken: string;

  beforeEach(async () => {
    identityAuthManager.resetForTesting();
    pairingManager.reset();
    desktopSecurityGate.lock("test_setup");
    await emergencyStopCoordinator.reset("test_setup");

    // Spin up local HTTP server with createHttpApp()
    const app = createHttpApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    baseUrl = `http://127.0.0.1:${port}`;

    // Create an authenticated admin operator session
    const adminSessionRes = identityAuthManager.createSession({
      deviceId: "test-admin-console",
      identityId: "admin_operator",
      role: "admin",
      ipAddress: "127.0.0.1",
      userAgent: "vitest-test-agent",
    });
    adminOperatorToken = adminSessionRes.tokens.accessToken;

    // Create a standard (non-admin) operator session
    const stdSessionRes = identityAuthManager.createSession({
      deviceId: "test-std-console",
      identityId: "standard_operator",
      role: "standard",
      ipAddress: "127.0.0.1",
      userAgent: "vitest-test-agent",
    });
    standardOperatorToken = stdSessionRes.tokens.accessToken;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("1. Unauthenticated localhost request to /api/remote/session is rejected with 401 (never auto-grants admin)", async () => {
    const res = await fetch(`${baseUrl}/api/remote/session`);
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toMatch(/Unauthorized/i);
    expect(body.role).toBeUndefined();
  });

  it("2. Authenticated admin operator request to /api/remote/session returns authenticated session profile", async () => {
    const res = await fetch(`${baseUrl}/api/remote/session`, {
      headers: { Authorization: `Bearer ${adminOperatorToken}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("operator");
    expect(body.role).toBe("admin");
    expect(body.session.identityId).toBe("admin_operator");
  });

  it("3. Unauthenticated localhost request to /api/remote/devices is rejected with 401", async () => {
    const res = await fetch(`${baseUrl}/api/remote/devices`);
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toMatch(/Unauthorized/i);
  });

  it("4. Unauthenticated localhost request to /api/remote/devices/:id/role is rejected with 401", async () => {
    const res = await fetch(`${baseUrl}/api/remote/devices/dev-123/role`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin" }),
    });
    expect(res.status).toBe(401);
  });

  it("5. Non-admin operator attempting to update device role is rejected with 403", async () => {
    const res = await fetch(`${baseUrl}/api/remote/devices/dev-123/role`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${standardOperatorToken}`,
      },
      body: JSON.stringify({ role: "admin" }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/Forbidden: Admin role required/i);
  });

  it("6. Unauthenticated localhost request to /api/remote/emergency-stop/reset is rejected with 401", async () => {
    const res = await fetch(`${baseUrl}/api/remote/emergency-stop/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(401);
  });

  it("7. Non-admin operator cannot reset emergency stop (rejected with 403)", async () => {
    const res = await fetch(`${baseUrl}/api/remote/emergency-stop/reset`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${standardOperatorToken}`,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/Forbidden: Admin role required/i);
  });

  it("8. Authenticated admin operator can reset emergency stop (200 OK)", async () => {
    const res = await fetch(`${baseUrl}/api/remote/emergency-stop/reset`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminOperatorToken}`,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
  });

  it("9. Unauthenticated pair code generation is rejected with 401 once devices exist", async () => {
    // Register a mock device in remoteStore
    const deviceId = "dev-test-enrolled";
    await remoteStore.saveDevice({
      id: deviceId,
      name: "Enrolled Phone",
      deviceType: "mobile",
      role: "standard",
      tokenHash: "dummyhash",
      revoked: false,
      pairedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    });

    try {
      const res = await fetch(`${baseUrl}/api/remote/pair-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toMatch(/Unauthorized: Admin authorization required/i);
    } finally {
      await remoteStore.deleteDevice(deviceId);
    }
  });

  it("10. Authenticated admin operator can generate pair codes even when devices exist", async () => {
    const deviceId = "dev-test-enrolled-2";
    await remoteStore.saveDevice({
      id: deviceId,
      name: "Enrolled Tablet",
      deviceType: "mobile",
      role: "standard",
      tokenHash: "dummyhash2",
      revoked: false,
      pairedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    });

    try {
      const res = await fetch(`${baseUrl}/api/remote/pair-code`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminOperatorToken}`,
        },
      });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.code).toBeDefined();
    } finally {
      await remoteStore.deleteDevice(deviceId);
    }
  });

  it("11. Preserves atomic first-device bootstrap when zero devices exist in database", async () => {
    await remoteStore.clearStore();

    const res = await fetch(`${baseUrl}/api/remote/pair-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.code).toBeDefined();
    expect(body.isBootstrap).toBe(true);
  });

  it("12. Forged headers (X-Forwarded-For, Host, Origin) cannot bypass authentication", async () => {
    const forgedHeaders = [
      { "X-Forwarded-For": "127.0.0.1" },
      { "X-Forwarded-For": "::1" },
      { Host: "localhost" },
      { Host: "127.0.0.1" },
      { Origin: "http://localhost" },
      { Origin: "http://127.0.0.1" },
    ];

    for (const headers of forgedHeaders) {
      const res = await fetch(`${baseUrl}/api/memories`, {
        headers,
      });
      expect(res.status).toBe(401);
    }
  });

  it("13. Unauthenticated session creation with role 'admin' is rejected with 401 when passcode is configured", async () => {
    desktopSecurityGate.setPasscode("SecureAdminPass123!", "local_operator");
    expect(desktopSecurityGate.isConfigured()).toBe(true);

    // Attempt to request role 'admin' without passcode
    const resNoPass = await fetch(`${baseUrl}/api/security/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin" }),
    });
    expect(resNoPass.status).toBe(401);
    const bodyNoPass = await resNoPass.json();
    expect(bodyNoPass.error).toMatch(/Admin role requires valid desktop passcode/i);

    // Attempt with incorrect passcode
    const resWrongPass = await fetch(`${baseUrl}/api/security/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", passcode: "WrongPasscode" }),
    });
    expect(resWrongPass.status).toBe(401);

    // Attempt with correct passcode
    const resCorrectPass = await fetch(`${baseUrl}/api/security/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", passcode: "SecureAdminPass123!" }),
    });
    expect(resCorrectPass.status).toBe(200);
    const bodyCorrectPass = await resCorrectPass.json();
    expect(bodyCorrectPass.session.role).toBe("admin");
    expect(bodyCorrectPass.tokens.accessToken).toBeDefined();
  });

  it("14. Unauthenticated localhost request to /api/memories is rejected with 401", async () => {
    const res = await fetch(`${baseUrl}/api/memories`);
    expect(res.status).toBe(401);
  });
});
