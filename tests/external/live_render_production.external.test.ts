/**
 * External Live Production Service Checks (Render Cloud Endpoint)
 *
 * Run explicitly via `npm run test:external`.
 * Kept separate from deterministic local Vitest runs because it requires
 * healthy external Render availability at https://myraa-ai-q0h3.onrender.com.
 */

import { describe, it, expect } from "vitest";

const LIVE_URL = process.env.MYRAA_LIVE_RENDER_URL || "https://myraa-ai-q0h3.onrender.com";

describe("External Live Render Production Verification", () => {
  it("verifies live Render /health, security headers, /api/ux/state, and /api/remote/connection-status", async () => {
    const healthRes = await fetch(`${LIVE_URL}/health`, {
      signal: AbortSignal.timeout(15000),
    });

    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");

    const health = await healthRes.json();
    expect(health.status).toBe("ok");
    expect(health.service).toBe("myraa-backend");
    expect(health.environment).toBe("production");
    expect(health.hasApiKey).toBe(true);
    expect(health.emergencyStop).toBe(false);
    expect(health.securityLockdown).toBe(false);

    // Verify production HTTP key mutation lock on live Render
    const mutateKeyRes = await fetch(`${LIVE_URL}/api/config/apikey`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "AIzaSyBlockedOnLiveRender123456789" }),
    });
    expect([401, 403]).toContain(mutateKeyRes.status);

    // Verify live /api/ux/state
    const uxRes = await fetch(`${LIVE_URL}/api/ux/state`);
    expect(uxRes.status).toBe(200);
    const uxState = await uxRes.json();
    expect(uxState.mobile).toBeDefined();
    expect(uxState.desktop).toBeDefined();

    // Verify live /api/remote/connection-status
    const connRes = await fetch(`${LIVE_URL}/api/remote/connection-status`);
    expect(connRes.status).toBe(200);
    const conn = await connRes.json();
    expect(conn.connectionState).toBeDefined();
    expect(conn.geminiState).toBeDefined();
  }, 30000);

  it("verifies live Render /api/remote/pair-code/status readiness", async () => {
    const healthRes = await fetch(`${LIVE_URL}/health`, {
      signal: AbortSignal.timeout(15000),
    });
    expect(healthRes.status).toBe(200);
    const healthData = (await healthRes.json()) as any;
    expect(healthData.status).toBe("ok");
    expect(healthData.environment).toBe("production");
    expect(healthData.emergencyStop).toBe(false);

    const pairStatusRes = await fetch(`${LIVE_URL}/api/remote/pair-code/status`, {
      signal: AbortSignal.timeout(15000),
    });
    expect(pairStatusRes.status).toBe(200);
    const pairStatusData = (await pairStatusRes.json()) as any;
    expect(typeof pairStatusData.active).toBe("boolean");
  }, 30000);
});
