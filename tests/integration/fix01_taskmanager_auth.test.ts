import { describe, it, expect, vi, beforeEach } from "vitest";
import { getDesktopAgentAuthToken, callDesktopAgent } from "../../backend/tasks/TaskManager.ts";

describe("FIX-01: TaskManager Desktop Agent Bearer Token Authentication", () => {
  it("resolves a non-empty desktop agent authorization token", () => {
    const token = getDesktopAgentAuthToken();
    expect(typeof token).toBe("string");
    expect(token.length).toBeGreaterThan(10);
  });

  it("attaches Authorization Bearer token to all outgoing /execute HTTP requests", async () => {
    const originalFetch = global.fetch;
    let interceptedAuthHeader: string | null = null;
    let interceptedUrl: string | null = null;

    global.fetch = vi.fn(async (url: any, init: any) => {
      interceptedUrl = String(url);
      if (init?.headers) {
        interceptedAuthHeader =
          init.headers["Authorization"] ||
          (init.headers instanceof Headers ? init.headers.get("Authorization") : null);
      }
      return {
        ok: true,
        json: async () => ({ ok: true, result: { success: true }, tool: "test" }),
        text: async () => JSON.stringify({ ok: true }),
      } as any;
    });

    try {
      const res = await callDesktopAgent("takeScreenshot", {});
      expect(res.ok).toBe(true);
      expect(interceptedUrl).toContain("/execute");
      expect(interceptedAuthHeader).toBeDefined();
      expect(interceptedAuthHeader).toMatch(/^Bearer\s+[A-Za-z0-9_-]+/);
      expect(interceptedAuthHeader).toBe(`Bearer ${getDesktopAgentAuthToken()}`);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
