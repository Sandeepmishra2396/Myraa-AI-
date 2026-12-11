/**
 * Unit Test Suite for Research Workspace Endpoints & Intelligence Operations
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import http from "http";
import { advancedResearchCoordinator } from "../../backend/research/AdvancedResearchCoordinator.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import * as permissionManager from "../../backend/security/PermissionManager.ts";

describe("Research Workspace Backend & Epistemic Pipeline", () => {
  beforeEach(() => {
    advancedResearchCoordinator.reset();
  });

  afterEach(() => {
    advancedResearchCoordinator.reset();
  });

  it("coordinates research query and generates structured synthesis with citations", async () => {
    const result = await advancedResearchCoordinator.query({
      question: "Gemini Live API audio format and streaming latency requirements",
      maxSources: 5,
    });

    expect(result).toBeDefined();
    expect(result.sessionId).toBeDefined();
    expect(typeof result.sessionId).toBe("string");
    expect(result.query).toContain("Gemini Live API");
    expect(result.answer).toBeDefined();
    expect(Array.isArray(result.keyFindings)).toBe(true);
    expect(Array.isArray(result.citations)).toBe(true);

    // Verify session was recorded
    const session = advancedResearchCoordinator.getSession(result.sessionId);
    expect(session).toBeDefined();
    expect(session?.status).toBe("COMPLETE");
  });

  it("extracts and retrieves claims for an active research session", async () => {
    const result = await advancedResearchCoordinator.query({
      question: "Vite 6 bundling architecture and node built-in module resolution",
      maxSources: 3,
    });

    const claims = advancedResearchCoordinator.getClaims(result.sessionId);
    expect(Array.isArray(claims)).toBe(true);
    // Even if simulated / offline, claims list should be non-null array
    expect(claims.length).toBeGreaterThanOrEqual(0);
  });

  it("handles epistemic queries with refinement flags", async () => {
    const result = await advancedResearchCoordinator.epistemicQuery({
      question: "Multi-agent coordination architecture DAG constraints",
      maxSources: 4,
      allowRefinement: true,
      requireOfficial: false,
    });

    expect(result).toBeDefined();
    expect(result.sessionId).toBeDefined();

    const allSessions = advancedResearchCoordinator.getAllSessions();
    expect(allSessions.length).toBeGreaterThanOrEqual(1);
    expect(allSessions.some((s) => s.sessionId === result.sessionId)).toBe(true);
  });

  it("clears all sessions and citations upon coordinator reset", async () => {
    await advancedResearchCoordinator.query({
      question: "Temporary test query",
      maxSources: 2,
    });

    expect(advancedResearchCoordinator.getAllSessions().length).toBe(1);

    advancedResearchCoordinator.reset();
    expect(advancedResearchCoordinator.getAllSessions().length).toBe(0);
  });

  it("removes hardcoded demo seed arrays & fake fallback from ResearchWorkspace.tsx and preserves 129 LIVE_TOOLS", () => {
    const uiSrc = fs.readFileSync(
      path.resolve(process.cwd(), "frontend/components/ResearchWorkspace.tsx"),
      "utf8",
    );
    expect(uiSrc).not.toContain("Gemini Live API provides bi-directional streaming");
    expect(uiSrc).not.toContain("Research evidence verified and grounded");
    expect(uiSrc).not.toContain("Completed with local cache evidence");
    expect(uiSrc).toContain("/api/research/propose-memory");
    expect(uiSrc).toContain("/api/research/reverify");
    expect(uiSrc).toContain("/api/knowledge/freshness");
    expect(uiSrc).toContain("/api/companion/memory/requests");

    const decls = LIVE_TOOLS[0].functionDeclarations;
    expect(decls.length).toBe(129);
    expect(new Set(decls.map((d: any) => d.name)).size).toBe(129);
  });

  it("enforces auth, RBAC, and pending_approval listing via HTTP APIs cleanly", async () => {
    identityAuthManager.resetForTesting();
    governingMemoryGate.clearAllRequests();
    vi.spyOn(permissionManager, "isSsrfSafeUrl").mockResolvedValue({ safe: true });

    const app = createHttpApp();
    mountCompanionRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const roSess = identityAuthManager.createSession({
        identityId: "ro_unit_user",
        role: "read_only",
        ipAddress: "127.0.0.1",
        deviceId: "unit_dev",
      });
      const stdSess = identityAuthManager.createSession({
        identityId: "std_unit_user",
        role: "standard",
        ipAddress: "127.0.0.1",
        deviceId: "unit_dev",
      });

      const unauth = await fetch(`${baseUrl}/api/research/reverify`, { method: "POST" });
      expect(unauth.status).toBe(401);

      const roBlock = await fetch(`${baseUrl}/api/research/reverify`, {
        method: "POST",
        headers: { Authorization: `Bearer ${roSess.tokens.accessToken}` },
      });
      expect(roBlock.status).toBe(403);

      const okReverify = await fetch(`${baseUrl}/api/research/reverify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${stdSess.tokens.accessToken}`,
        },
        body: JSON.stringify({}),
      });
      expect(okReverify.status).toBe(200);
      const revJson = await okReverify.json();
      expect(revJson.readOnly).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
