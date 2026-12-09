import { describe, it, expect, vi, afterEach } from "vitest";
import { intentResolver } from "../../backend/orchestrator/IntentResolver.ts";
import { capabilityRegistry } from "../../backend/orchestrator/CapabilityRegistry.ts";
import { ToolOrchestrator } from "../../backend/tools/ToolOrchestrator.ts";
import { knowledgeManager } from "../../backend/knowledge/KnowledgeManager.ts";
import type { SecurityContext } from "../../backend/security/SecurityTypes.ts";

describe("Cloud Research Tool Routing (Render Deployment)", () => {
  const originalRenderEnv = process.env.RENDER;

  afterEach(() => {
    if (originalRenderEnv === undefined) {
      delete process.env.RENDER;
    } else {
      process.env.RENDER = originalRenderEnv;
    }
    vi.restoreAllMocks();
  });

  const remoteSecContext: SecurityContext = {
    identityId: "remote_browser_user",
    role: "standard",
    sessionId: "remote_sess_test_1",
    deviceId: "remote_browser_dev",
    ipAddress: "203.0.113.10",
    isLocal: false,
  };

  it("resolves research tools to non-DESKTOP targets so cloud sessions do not require a PC companion", () => {
    for (const toolName of [
      "researchWeb",
      "fetchOfficialDocs",
      "readUrl",
      "queryKnowledgeBase",
      "checkFreshness",
    ]) {
      const intent = intentResolver.resolveFromToolCall(
        toolName,
        { query: "best machine learning books" },
        "remote_sess_test_1",
        remoteSecContext,
      );
      expect(intent.targetDevice).toBe("BROWSER");
      expect(intent.capability).toBe("code.research");
    }

    expect(capabilityRegistry.getCapabilityMetadata("code.research").target).toBe("BROWSER");
    expect(capabilityRegistry.getCapabilityMetadata("researchStudyTopic").target).toBe("CURRENT_DEVICE");
    expect(capabilityRegistry.getCapabilityMetadata("saveCustomMemory").target).toBe("CURRENT_DEVICE");
  });

  it("executes researchWeb in-process on Render without requiring a desktop companion", async () => {
    process.env.RENDER = "true";

    const spy = vi.spyOn(knowledgeManager, "researchWeb").mockResolvedValue({
      query: "best machine learning books",
      summary: "Web research results for \"best machine learning books\":\n• **Hands-On Machine Learning**: Great practical ML book (https://example.com/ml-book)",
      citations: [
        {
          index: 1,
          title: "Hands-On Machine Learning",
          url: "https://example.com/ml-book",
          snippet: "Great practical ML book",
          score: 0.95,
          fetchedAt: "2026-12-10T00:00:00.000Z",
          freshness: "fresh",
        },
      ],
      results: [
        {
          title: "Hands-On Machine Learning",
          url: "https://example.com/ml-book",
          snippet: "Great practical ML book",
          publishedDate: "unknown/unverified",
          source: "DuckDuckGo",
        },
      ],
      timestamp: "2026-12-10T00:00:00.000Z",
    });

    const toolResponses: any[] = [];
    const mockSession = {
      sendToolResponse: (payload: any) => {
        toolResponses.push(payload);
      },
    };

    const orchestrator = new ToolOrchestrator();
    await orchestrator.dispatch(
      {
        name: "researchWeb",
        args: { query: "best machine learning books" },
        id: "call_research_cloud_1",
      },
      mockSession as any,
      () => {},
      "dummy-key",
      remoteSecContext,
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("best machine learning books", {
      maxResults: 5,
      fetchTopContent: false,
    });
    expect(toolResponses.length).toBe(1);
    const out = toolResponses[0].functionResponses[0].response.output;
    expect(out.errorCode).not.toBe("TARGET_DEVICE_UNAVAILABLE");
    expect(out.resultCount).toBe(1);
    expect(out.summary).toContain("Hands-On Machine Learning");
  });
});
