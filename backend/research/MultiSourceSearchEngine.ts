/**
 * MYRAA — Step 8: Advanced Browser Research Agent
 * MultiSourceSearchEngine
 *
 * Executes a ResearchQueryPlan against multiple URL sources:
 *   1. Executes WebSearchEngine.search() to discover and unwrap actual destination URLs
 *   2. Falls back to pre-approved documentation endpoints when search yields too few URLs
 *   3. Uses SourceFetcher (safeSsrfFetch + ResearchSecurityGate) to fetch and sanitize pages
 *   4. Returns deduplicated, reliability-sorted ResearchSources
 */

import type { ResearchQueryPlan, ResearchSource } from "./AdvancedResearchTypes.ts";
import { classifySourceType, sourceFetcher, type SourceFetchOptions } from "./SourceFetcher.ts";
import { isTargetAllowedByOrigins } from "./browser/BrowserQueryPlanner.ts";
import { WebSearchEngine } from "../knowledge/WebSearchEngine.ts";

const OFFICIAL_SCOPE_TYPES = new Set([
  "OFFICIAL_DOCUMENTATION",
  "OFFICIAL_API_REFERENCE",
  "OFFICIAL_GITHUB",
  "ACADEMIC",
]);

// Pre-approved search/documentation fallback endpoints (SSRF-safe, not user-supplied IPs)
const SEARCH_ENDPOINTS: Record<string, string> = {
  // Google AI documentation
  "ai.google.dev": "https://ai.google.dev/gemini-api/docs",
  "developers.google.com": "https://developers.google.com/",
  // MDN
  "developer.mozilla.org": "https://developer.mozilla.org/en-US/docs/Web/API",
  // TypeScript
  "typescriptlang.org": "https://www.typescriptlang.org/docs/",
  // React
  "react.dev": "https://react.dev/reference/react",
  // Vite
  "vitejs.dev": "https://vitejs.dev/guide/",
  "vite.dev": "https://vite.dev/guide/",
};

export interface MultiSourceSearchOptions extends SourceFetchOptions {
  excludeUrls?: string[];
}

export class MultiSourceSearchEngine {
  /**
   * Execute a research query plan and fetch unwrapped destination URLs.
   * Returns deduplicated, security-validated ResearchSources.
   */
  public async search(
    plan: ResearchQueryPlan,
    maxSources?: number,
    opts?: MultiSourceSearchOptions
  ): Promise<ResearchSource[]> {
    const effectiveMax = maxSources ?? plan.maxSources ?? 5;
    const boundedMax = Math.min(Math.max(1, effectiveMax), 10);
    const requireOfficial = opts?.requireOfficial ?? (plan.scope === "official_only");
    const allowedDomains =
      opts?.allowedDomains && opts.allowedDomains.length > 0
        ? opts.allowedDomains
        : plan.allowedDomains;

    const urlsToFetch = await this._discoverUrls(plan, boundedMax, {
      excludeUrls: opts?.excludeUrls,
      requireOfficial,
      allowedDomains,
    });
    const sources: ResearchSource[] = [];
    const seenUrls = new Set<string>();

    // Fetch actual destination pages in parallel (bounded by boundedMax)
    const fetchPromises = urlsToFetch.slice(0, boundedMax).map(async (url) => {
      if (seenUrls.has(url)) return null;
      seenUrls.add(url);
      try {
        return await sourceFetcher.fetch(url, {
          signal: opts?.signal,
          projectVersion: opts?.projectVersion,
          queryKeywords: opts?.queryKeywords,
          allowedDomains,
          requireOfficial,
        });
      } catch {
        return null;
      }
    });

    const results = await Promise.allSettled(fetchPromises);
    for (const result of results) {
      if (result.status === "fulfilled" && result.value) {
        sources.push(result.value);
      }
    }

    // Sort by reliability (highest first)
    return sources.sort((a, b) => b.reliability.composite - a.reliability.composite);
  }

  // ---------------------------------------------------------------------------
  // URL discovery via WebSearchEngine.search() + official hub fallback
  // ---------------------------------------------------------------------------

  private _normalizeUrlKey(rawUrl: string): string | null {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`.toLowerCase();
    } catch {
      return null;
    }
  }

  private async _discoverUrls(
    plan: ResearchQueryPlan,
    maxSources: number,
    opts?: {
      excludeUrls?: string[];
      requireOfficial?: boolean;
      allowedDomains?: string[];
    }
  ): Promise<string[]> {
    const excludeUrls = opts?.excludeUrls || [];
    const requireOfficial = Boolean(opts?.requireOfficial);
    const allowedDomains = opts?.allowedDomains;
    const candidateUrls: string[] = [];
    const seenNormalized = new Set<string>();
    for (const ex of excludeUrls) {
      const normEx = this._normalizeUrlKey(ex);
      if (normEx) seenNormalized.add(normEx);
    }

    const addUrl = (rawUrl: string): void => {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
        const host = parsed.hostname.toLowerCase();
        // Never fetch raw search-engine SERP pages directly as content sources
        if (host === "duckduckgo.com" || host.endsWith(".duckduckgo.com")) return;

        // Enforce explicit allowedDomains / official_only scope
        if (allowedDomains && allowedDomains.length > 0) {
          if (!isTargetAllowedByOrigins(host, allowedDomains)) return;
        } else if (requireOfficial) {
          if (!OFFICIAL_SCOPE_TYPES.has(classifySourceType(rawUrl))) return;
        }

        const norm = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`.toLowerCase();
        if (!seenNormalized.has(norm)) {
          seenNormalized.add(norm);
          candidateUrls.push(rawUrl);
        }
      } catch {
        // Ignore malformed URLs
      }
    };

    // 1. Live search via WebSearchEngine (bounded by depth/subtasks)
    const queryLimit = plan.depth === "quick" ? 1 : plan.depth === "deep" ? 4 : 3;
    const subtaskQueries = (plan.subtasks || []).map((s) => s.query);
    const searchQueries = Array.from(
      new Set(
        [
          plan.officialDocQuery,
          plan.primaryQuery,
          plan.versionSpecificQuery,
          ...subtaskQueries,
        ].filter((q): q is string => typeof q === "string" && q.trim().length > 0),
      ),
    ).slice(0, queryLimit);

    const searchRuns = await Promise.allSettled(
      searchQueries.map((q) => WebSearchEngine.search(q.slice(0, 200), maxSources))
    );

    for (const run of searchRuns) {
      if (run.status === "fulfilled") {
        for (const item of run.value) {
          addUrl(item.url);
          if (candidateUrls.length >= maxSources + 3) break;
        }
      }
      if (candidateUrls.length >= maxSources + 3) break;
    }

    // 2. Fallback to pre-approved official documentation endpoints if search yielded < maxSources
    if (candidateUrls.length < maxSources) {
      for (const domain of plan.searchDomains || []) {
        const base = SEARCH_ENDPOINTS[domain];
        if (base) {
          addUrl(base);
          if (candidateUrls.length >= maxSources) break;
        }
      }
    }

    return candidateUrls.slice(0, maxSources);
  }
}

export const multiSourceSearchEngine = new MultiSourceSearchEngine();
