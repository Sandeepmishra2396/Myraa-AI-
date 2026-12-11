/**
 * MYRAA — Phase 15 Final Gap Closure & Acceptance Tests
 *
 * Covers the remaining end-to-end gaps identified against the 8-phase roadmap:
 *   1. Research Intent & Planning:
 *      - Natural-language research utterances resolve to WEB_RESEARCH with depth/scope.
 *      - Casual conversation & personal chat are NEVER falsely routed to WEB_RESEARCH.
 *      - ResearchQueryPlanner produces researchGoals, depth-bounded subtasks, and domain scope.
 *      - AdvancedResearchCoordinator enforces requireOfficial, allowedDomains, and maxSources.
 *   2. Source Credibility, Provenance & Verification:
 *      - SourceFetcher extracts author, lastUpdatedAt (distinct from publishedAt), and SHA-256 contentHash,
 *        and never fabricates missing dates or authorship metadata.
 *      - SourceReliabilityEngine, ResearchClaimExtractor, and CitationManager preserve these fields.
 *   3. Research History Persistence, Changed Sources & Opt-In Refresh:
 *      - Research sessions (sources, hashes, claims, citations) survive coordinator restart.
 *      - Changed source hashes across re-runs trigger changedSources detection.
 *      - No default automatic re-verification scheduled at boot; proposeReverificationSweep() queues
 *        governed UPDATE proposals (`pending_approval`) on hash drift with zero silent memory writes.
 *   4. Brain Retrieval, Remote/Android API Isolation & Security Invariants:
 *      - Approved research_knowledge is retrieved cleanly by AdaptiveContextRetriever with project/owner isolation,
 *        while unapproved proposals are excluded.
 *      - GET /api/remote/memory and /api/remote/memory/search enforce project isolation and approved-only research.
 *      - LIVE_TOOLS strictly preserves 129 unique declarations; LOCKDOWN_ALLOWLIST remains intact.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

import { intentResolver } from "../../backend/orchestrator/IntentResolver.ts";
import { researchQueryPlanner } from "../../backend/research/ResearchQueryPlanner.ts";
import {
  AdvancedResearchCoordinator,
  advancedResearchCoordinator,
} from "../../backend/research/AdvancedResearchCoordinator.ts";
import { sourceFetcher } from "../../backend/research/SourceFetcher.ts";
import { researchMemoryBridge } from "../../backend/research/ResearchMemoryBridge.ts";
import { WebSearchEngine } from "../../backend/knowledge/WebSearchEngine.ts";
import { networkSecurityManager } from "../../backend/security/NetworkSecurityManager.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { GoverningMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { AdaptiveContextRetriever } from "../../backend/companion/AdaptiveContextRetriever.ts";
import { TaskScheduler } from "../../backend/companion/TaskScheduler.ts";
import { memoryManager } from "../../backend/memory/MemoryManager.ts";
import { migrateRecord } from "../../backend/memory/MemoryStore.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { securityPolicyEngine, LOCKDOWN_ALLOWLIST } from "../../backend/security/SecurityPolicyEngine.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import type { GuardedResponse } from "../../backend/security/SecurityTypes.ts";

function makeGuardedHtml(url: string, html: string, headers: Record<string, string> = {}): GuardedResponse {
  const buf = Buffer.from(html, "utf8");
  return {
    url,
    status: 200,
    statusText: "OK",
    headers: new Headers({ "content-type": "text/html; charset=utf-8", ...headers }),
    redirectHops: [url],
    ok: true,
    arrayBuffer: async () =>
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    text: async () => html,
    json: async () => JSON.parse(html),
  };
}

describe("Phase 15 Final Gap Closure & Acceptance", () => {
  const tempDirs: string[] = [];

  const makeTempDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myra-p15-final-"));
    tempDirs.push(dir);
    return dir;
  };

  beforeEach(() => {
    advancedResearchCoordinator.reset();
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    advancedResearchCoordinator.reset();
    try {
      emergencyStopCoordinator.reset("test-cleanup");
    } catch {
      // ignore
    }
    try {
      securityPolicyEngine.setMode("BALANCED");
    } catch {
      // ignore
    }
    for (const d of tempDirs.splice(0)) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  // -------------------------------------------------------------------------
  // 1. Intent Classification, Planning & Scope Enforcement
  // -------------------------------------------------------------------------
  describe("1. Research Intent, Planning & Scope Enforcement", () => {
    it("classifies natural-language research prompts as WEB_RESEARCH while sparing casual chat", () => {
      const sid = "p15-final-intent-1";
      const deepResearch = intentResolver.resolveFromUtterance(
        "Do deep research on official docs for React 19 useActionState",
        sid,
      );
      expect(deepResearch.intent).toBe("WEB_RESEARCH");
      expect(deepResearch.capability).toBe("code.research");
      expect(deepResearch.arguments.depth).toBe("deep");
      expect(deepResearch.arguments.requireOfficial).toBe(true);
      expect(deepResearch.arguments.scope).toBe("official_only");

      const hinglishCompare = intentResolver.resolveFromUtterance(
        "compare PostgreSQL vs SQLite for embedded desktop telemetry",
        sid,
      );
      expect(hinglishCompare.intent).toBe("WEB_RESEARCH");

      // Casual conversation MUST NOT convert into WEB_RESEARCH
      const casualSamples = [
        "hello how are you",
        "good morning",
        "tell me a joke",
        "what is my name",
        "remember that I love filter coffee",
        "thanks for the help",
      ];
      for (const chat of casualSamples) {
        const res = intentResolver.resolveFromUtterance(chat, sid);
        expect(res.intent).not.toBe("WEB_RESEARCH");
      }
    });

    it("generates bounded goals & subtasks by depth and restricts official_only scope", () => {
      const quickPlan = researchQueryPlanner.plan("Gemini Live API audio streaming", {
        depth: "quick",
      });
      expect(quickPlan.depth).toBe("quick");
      expect(quickPlan.maxSources).toBe(3);
      expect((quickPlan.subtasks || []).length).toBeLessThanOrEqual(2);
      expect((quickPlan.researchGoals || []).length).toBeGreaterThanOrEqual(1);

      const deepOfficial = researchQueryPlanner.plan("Compare Vite 6 vs Webpack 5 build performance", {
        depth: "deep",
        scope: "official_only",
        allowedDomains: ["vitejs.dev", "webpack.js.org"],
      });
      expect(deepOfficial.depth).toBe("deep");
      expect(deepOfficial.scope).toBe("official_only");
      expect(deepOfficial.maxSources).toBe(8);
      expect((deepOfficial.subtasks || []).length).toBeLessThanOrEqual(6);
      expect(deepOfficial.searchDomains).toEqual(["vitejs.dev", "webpack.js.org"]);
    });

    it("enforces requireOfficial, allowedDomains, and maxSources in coordinator execution", async () => {
      const tempStoreFile = path.join(makeTempDir(), "sessions.json");
      const coordinator = new AdvancedResearchCoordinator(tempStoreFile);

      vi.spyOn(networkSecurityManager, "isSsrfSafeUrl").mockResolvedValue({ safe: true });
      vi.spyOn(WebSearchEngine, "search").mockResolvedValue([
        {
          title: "React Official Docs",
          url: "https://react.dev/reference/react/useActionState",
          snippet: "React 19 useActionState API reference.",
          source: "duckduckgo",
          publishedDate: "unknown/unverified",
        },
        {
          title: "Random Community Blog",
          url: "https://random-blog.example.org/react-19-tips",
          snippet: "Community blog post on React 19.",
          source: "duckduckgo",
          publishedDate: "unknown/unverified",
        },
        {
          title: "Reddit Thread",
          url: "https://www.reddit.com/r/reactjs/comments/abc123",
          snippet: "Reddit discussion.",
          source: "duckduckgo",
          publishedDate: "unknown/unverified",
        },
      ]);

      const guardedSpy = vi
        .spyOn(networkSecurityManager, "fetchGuarded")
        .mockImplementation(async (url: string) => {
          return makeGuardedHtml(
            url,
            `<html><head><title>Official Doc - ${url}</title></head><body><main>` +
              `useActionState requires React 19.0.0 and accepts an action function with initial state parameter. ` +
              `It returns [state, formAction, isPending] cleanly across server forms.`.repeat(3) +
              `</main></body></html>`,
          );
        });

      const res = await coordinator.query({
        question: "How does React 19 useActionState work?",
        requireOfficial: true,
        maxSources: 2,
      });

      const session = coordinator.getSession(res.sessionId)!;
      expect(session.sources.length).toBeLessThanOrEqual(2);
      for (const src of session.sources) {
        const host = new URL(src.url).hostname.toLowerCase();
        expect(host).not.toContain("random-blog.example.org");
        expect(host).not.toContain("reddit.com");
      }
      const calledUrls = guardedSpy.mock.calls.map((c) => String(c[0]));
      expect(calledUrls.some((u) => u.includes("random-blog.example.org"))).toBe(false);
      expect(calledUrls.some((u) => u.includes("reddit.com"))).toBe(false);
      expect(res.researchPlan?.scope).toBe("official_only");
    });
  });

  // -------------------------------------------------------------------------
  // 2. Source Metadata, Provenance & Non-Fabrication
  // -------------------------------------------------------------------------
  describe("2. Authorship, LastUpdatedAt, ContentHash & Non-Fabrication", () => {
    it("extracts explicit author, publishedAt, lastUpdatedAt, and contentHash without fabricating missing values", async () => {
      vi.spyOn(networkSecurityManager, "isSsrfSafeUrl").mockResolvedValue({ safe: true });
      vi.spyOn(networkSecurityManager, "fetchGuarded").mockImplementation(async (url: string) => {
        if (url.includes("with-metadata")) {
          return makeGuardedHtml(
            url,
            `<html><head>
              <title>Gemini Live API Reference</title>
              <meta name="author" content="Google DeepMind Docs Team" />
              <meta property="article:published_time" content="2025-10-01T10:00:00Z" />
              <meta property="article:modified_time" content="2026-02-15T14:30:00Z" />
              <link rel="canonical" href="https://ai.google.dev/gemini-api/docs/live" />
            </head><body><main>` +
              `Gemini Live API supports bidirectional WebSocket audio streaming at 16kHz input and 24kHz output. `.repeat(3) +
              `</main></body></html>`,
          );
        }
        return makeGuardedHtml(
          url,
          `<html><head><title>Minimal Page</title></head><body><main>` +
            `WebSockets provide full-duplex communication over a single TCP connection cleanly. `.repeat(3) +
            `</main></body></html>`,
        );
      });

      const rich = await sourceFetcher.fetch("https://ai.google.dev/with-metadata");
      expect(rich).not.toBeNull();
      expect(rich!.author).toBe("Google DeepMind Docs Team");
      expect(rich!.publishedAt).toBe("2025-10-01T10:00:00.000Z");
      expect(rich!.lastUpdatedAt).toBe("2026-02-15T14:30:00.000Z");
      expect(rich!.contentHash).toMatch(/^[a-f0-9]{64}$/);
      expect(rich!.reliability.author).toBe("Google DeepMind Docs Team");
      expect(rich!.reliability.lastUpdatedAt).toBe("2026-02-15T14:30:00.000Z");
      expect(typeof rich!.reliability.evidenceQuality).toBe("number");

      const minimal = await sourceFetcher.fetch("https://developer.mozilla.org/minimal");
      expect(minimal).not.toBeNull();
      expect(minimal!.author).toBeUndefined();
      expect(minimal!.publishedAt).toBeUndefined();
      expect(minimal!.lastUpdatedAt).toBeUndefined();
      expect(minimal!.contentHash).toMatch(/^[a-f0-9]{64}$/);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Research History Persistence, Changed Sources & Opt-In Refresh
  // -------------------------------------------------------------------------
  describe("3. Session Persistence, Changed-Source Detection & Opt-In Re-Verification", () => {
    it("persists research sessions across coordinator restarts and detects source hash changes", async () => {
      const storePath = path.join(makeTempDir(), "research_sessions.json");
      const coord1 = new AdvancedResearchCoordinator(storePath);

      const url = "https://react.dev/reference/react/useActionState";
      const firstRun = await coord1.query({
        question: "How does useActionState work in React 19?",
        disableExternalSearch: true,
        browserContext: {
          currentUrl: url,
          pageTitle: "React useActionState Reference v19.0.0",
          visibleText:
            "useActionState requires React 19.0.0 and accepts (fn, initialState). It provides pending status and state updates for Server Actions.",
          pageHeadings: ["useActionState"],
          codeSnippets: [],
          capturedAt: Date.now(),
        },
      });

      expect(fs.existsSync(storePath)).toBe(true);

      // Simulate process restart with a fresh coordinator instance
      const coord2 = new AdvancedResearchCoordinator(storePath);
      const restored = coord2.getSession(firstRun.sessionId);
      expect(restored).toBeDefined();
      expect(restored!.query).toContain("useActionState");
      expect(restored!.sources.length).toBe(1);
      expect(restored!.sources[0].contentHash).toMatch(/^[a-f0-9]{64}$/);

      // Second query with changed source content on same canonical URL triggers changedSources
      const secondRun = await coord2.query({
        question: "Check updated useActionState behavior in React 19",
        disableExternalSearch: true,
        browserContext: {
          currentUrl: url,
          pageTitle: "React useActionState Reference v19.1.0",
          visibleText:
            "BREAKING UPDATE in React 19.1.0: useActionState also accepts an optional permalink argument and supports optimistic transition queuing cleanly.",
          pageHeadings: ["useActionState"],
          codeSnippets: [],
          capturedAt: Date.now(),
        },
      });

      expect(secondRun.changedSources).toBeDefined();
      expect(secondRun.changedSources!.length).toBeGreaterThanOrEqual(1);
      expect(secondRun.changedSources![0].canonicalUrl).toBe(url);
      expect(secondRun.changedSources![0].previousHash).not.toBe(secondRun.changedSources![0].currentHash);
    });

    it("does NOT auto-schedule freshness sweeps by default and queues governed UPDATE proposals when hash drifts", async () => {
      const scheduler = new TaskScheduler();
      const tasks = await scheduler.listTasks();
      expect(tasks.some((t) => t.type === "research_freshness_monitor")).toBe(false);

      const tempDir = makeTempDir();
      const gateFile = path.join(tempDir, "gate.json");

      const oldHash = crypto.createHash("sha256").update("old version content").digest("hex");
      const approvedRecord = migrateRecord({
        id: "mem-res-drift-1",
        category: "fact",
        knowledgeType: "research_knowledge",
        projectId: "proj-drift",
        memoryScope: "project",
        ownerId: "user-1",
        text: "React 19.0 requires manual form reset after Server Actions.",
        summary: "React 19.0 form reset",
        importance: "high",
        confidence: "high",
        confidenceScore: 0.9,
        source: "imported",
        verificationStatus: "tool_verified",
        status: "active",
        structuredAttributes: {
          canonicalUrl: "https://react.dev/reference/react/useActionState",
          sourceContentHash: oldHash,
          publishedAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as any);

      // Persist a newer research session on the global coordinator with a DIFFERENT contentHash for the same URL
      await advancedResearchCoordinator.query({
        question: "Verify updated useActionState behavior",
        disableExternalSearch: true,
        browserContext: {
          currentUrl: "https://react.dev/reference/react/useActionState",
          pageTitle: "useActionState Updated",
          visibleText:
            "useActionState enforces automatic transition batching and progressive enhancement across React 19.1 forms.",
          pageHeadings: ["useActionState"],
          codeSnippets: [],
          capturedAt: Date.now(),
        },
      });

      const gate = new GoverningMemoryGate(memoryManager, { queueFilePath: gateFile });
      const sweep = await researchMemoryBridge.proposeReverificationSweep({
        ownerId: "user-1",
        projectId: "proj-drift",
        actorRole: "operator",
        memoryManagerOverride: { load: async () => [approvedRecord] },
        gateOverride: {
          requestWrite: (req: any) => gate.requestWrite(req),
          listPendingRequests: () => gate.listPendingRequests(),
        } as any,
      });

      expect(sweep.proposedCount).toBe(1);
      expect(sweep.proposals[0].status).toBe("pending_approval");
      expect(sweep.proposals[0].reason.toLowerCase()).toContain("hash changed");
      // Approved record text remains completely untouched before human approval
      expect(approvedRecord.text).toContain("manual form reset");
    });
  });

  // -------------------------------------------------------------------------
  // 4. Brain Retrieval, Remote/Android Isolation & Security Invariants
  // -------------------------------------------------------------------------
  describe("4. Brain Retrieval, Remote/Android API Isolation & Security Invariants", () => {
    it("retrieves only approved research_knowledge for the matching project in AdaptiveContextRetriever", async () => {
      const freshIso = new Date().toISOString();
      const alphaApproved = migrateRecord({
        id: "brain-alpha-1",
        category: "fact",
        knowledgeType: "research_knowledge",
        projectId: "proj-alpha",
        memoryScope: "project",
        ownerId: "owner-1",
        text: "Project Alpha uses Vite 6.1 ESM dev server bundling.",
        importance: "high",
        confidence: "high",
        confidenceScore: 0.92,
        source: "imported",
        verificationStatus: "tool_verified",
        status: "active",
        structuredAttributes: {
          canonicalUrl: "https://vite.dev/guide/",
          publishedAt: freshIso,
        },
        createdAt: freshIso,
        updatedAt: freshIso,
      } as any);
      const betaApproved = migrateRecord({
        id: "brain-beta-1",
        category: "fact",
        knowledgeType: "research_knowledge",
        projectId: "proj-beta",
        memoryScope: "project",
        ownerId: "owner-1",
        text: "Project Beta uses Webpack 5 legacy bundling pipeline.",
        importance: "high",
        confidence: "high",
        confidenceScore: 0.9,
        source: "imported",
        verificationStatus: "tool_verified",
        status: "active",
        structuredAttributes: { canonicalUrl: "https://webpack.js.org/" },
        createdAt: freshIso,
        updatedAt: freshIso,
      } as any);
      const alphaUnapproved = migrateRecord({
        id: "brain-alpha-pending",
        category: "fact",
        knowledgeType: "research_knowledge",
        projectId: "proj-alpha",
        memoryScope: "project",
        ownerId: "owner-1",
        text: "Project Alpha unapproved hypothesis about Vite experimental flag.",
        importance: "high",
        confidence: "high",
        confidenceScore: 0.85,
        source: "imported",
        verificationStatus: "unverified",
        status: "active",
        createdAt: freshIso,
        updatedAt: freshIso,
      } as any);

      vi.spyOn(memoryManager, "load").mockResolvedValue([alphaApproved, betaApproved, alphaUnapproved]);

      const retriever = new AdaptiveContextRetriever({ memoryManager });
      const bundle = await retriever.retrieveAndAssembleContext({
        query: "Which bundler does Project Alpha Vite dev server use?",
        ownerId: "owner-1",
        projectName: "proj-alpha",
        includeShared: true,
        contextCharBudget: 6000,
      });

      const retrievedTexts = bundle.memories.map((m) => m.text).join("\n");
      expect(retrievedTexts).toContain("Vite 6.1 ESM dev server bundling");
      expect(retrievedTexts).not.toContain("Webpack 5 legacy");
      expect(retrievedTexts).not.toContain("unapproved hypothesis");
    });

    it("enforces project isolation and approved-only research filtering on /api/remote/memory endpoints", async () => {
      const app = createHttpApp();
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const token = identityAuthManager.createSession({
        deviceId: "android-dev-1",
        identityId: "owner-android",
        role: "standard",
        ipAddress: "127.0.0.1",
        userAgent: "MYRAA-Android-Test/1.0",
      }).tokens.accessToken;

      const mockMemories = [
        {
          id: "rem-alpha-ok",
          category: "fact",
          knowledgeType: "research_knowledge",
          projectId: "proj-alpha",
          memoryScope: "project",
          ownerId: "owner-android",
          verificationStatus: "tool_verified",
          status: "active",
          text: "Alpha verified Android memory.",
          importance: "high",
          confidence: "high",
          source: "imported",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          id: "rem-beta-leak",
          category: "fact",
          knowledgeType: "research_knowledge",
          projectId: "proj-beta",
          memoryScope: "project",
          ownerId: "owner-android",
          verificationStatus: "tool_verified",
          status: "active",
          text: "Beta secret research memory.",
          importance: "high",
          confidence: "high",
          source: "imported",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          id: "rem-alpha-unverified",
          category: "fact",
          knowledgeType: "research_knowledge",
          projectId: "proj-alpha",
          memoryScope: "project",
          ownerId: "owner-android",
          verificationStatus: "unverified",
          status: "active",
          text: "Alpha unverified research draft.",
          importance: "high",
          confidence: "low",
          source: "imported",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ];

      const { sharedMemoryManager } = await import("../../backend/memory/SharedMemoryManager.ts");
      vi.spyOn(sharedMemoryManager, "listMemories").mockResolvedValue(mockMemories as any);

      try {
        const unauthRes = await fetch(`${baseUrl}/api/remote/memory`);
        expect(unauthRes.status).toBe(401);

        const res = await fetch(
          `${baseUrl}/api/remote/memory?projectId=proj-alpha&knowledgeType=research_knowledge`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as Array<{ id: string }>;
        expect(body.map((m) => m.id)).toEqual(["rem-alpha-ok"]);

        const unscopedRes = await fetch(`${baseUrl}/api/remote/memory`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(unscopedRes.status).toBe(200);
        const unscoped = (await unscopedRes.json()) as Array<{ id: string }>;
        expect(unscoped.some((m) => m.id === "rem-alpha-ok" || m.id === "rem-beta-leak")).toBe(false);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("preserves strictly 129 unique LIVE_TOOLS declarations and unchanged LOCKDOWN_ALLOWLIST", () => {
      const decls = (LIVE_TOOLS as any[]).flatMap((entry) =>
        Array.isArray(entry?.functionDeclarations) ? entry.functionDeclarations : [entry],
      );
      const names = decls.map((t: any) => t?.name).filter(Boolean);
      expect(names.length).toBe(129);
      expect(new Set(names).size).toBe(129);
      expect(LOCKDOWN_ALLOWLIST.size).toBe(3);
      expect(LOCKDOWN_ALLOWLIST.has("triggerEmergencyStop")).toBe(true);
      expect(LOCKDOWN_ALLOWLIST.has("getEmergencyStopStatus")).toBe(true);
      expect(LOCKDOWN_ALLOWLIST.has("resetEmergencyStop")).toBe(true);
      expect(LOCKDOWN_ALLOWLIST.has("webSearch")).toBe(false);
    });
  });
});
