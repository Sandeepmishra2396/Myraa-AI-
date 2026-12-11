/**
 * MYRAA — Step 8: Advanced Browser Research Agent
 * SourceFetcher
 *
 * Fetches web pages safely via safeSsrfFetch (existing SSRF-guarded fetcher).
 * All fetched content passes through ResearchSecurityGate before storage.
 *
 * Security invariants:
 *   - Every URL is SSRF-validated before fetching.
 *   - All content is sandbox-wrapped as UNTRUSTED_WEB_DATA.
 *   - No content is executed, parsed as instructions, or relayed as code.
 *   - Timeout: 10 seconds hard limit per fetch.
 *   - Max response size: 500KB before truncation.
 */

import crypto from "crypto";
import { safeSsrfFetch } from "../security/PermissionManager.ts";
import { researchSecurityGate } from "./ResearchSecurityGate.ts";
import { sourceReliabilityEngine } from "./SourceReliabilityEngine.ts";
import { isTargetAllowedByOrigins } from "./browser/BrowserQueryPlanner.ts";
import type { ResearchSource, SourceType } from "./AdvancedResearchTypes.ts";

const OFFICIAL_DOC_DOMAINS = [
  "ai.google.dev",
  "developers.google.com",
  "cloud.google.com",
  "docs.python.org",
  "typescriptlang.org",
  "react.dev",
  "vitejs.dev",
  "vite.dev",
  "expressjs.com",
  "developer.mozilla.org",
  "nextjs.org",
  "nodejs.org",
  "tailwindcss.com",
  "fastapi.tiangolo.com",
  "vuejs.org",
];

const OFFICIAL_API_DOMAINS = [
  "api.github.com",
  "raw.githubusercontent.com",
  "pkg.go.dev",
  "docs.rs",
];

const OFFICIAL_GITHUB_DOMAINS = ["github.com"];

const ACADEMIC_DOMAINS = ["arxiv.org", "dl.acm.org", "ieee.org"];

const TRUSTED_TECH_DOMAINS = [
  "medium.com",
  "dev.to",
  "css-tricks.com",
  "smashingmagazine.com",
  "kentcdodds.com",
];

const COMMUNITY_DOMAINS = ["stackoverflow.com", "reddit.com"];

/**
 * Classifies a URL's source type using strict exact-hostname or valid-subdomain
 * matching (preventing deceptive substring spoofing such as ai.google.dev.evil.com).
 */
export function classifySourceType(url: string): SourceType {
  try {
    const { hostname } = new URL(url);
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").trim();
    if (!h) return "UNKNOWN";

    if (isTargetAllowedByOrigins(h, OFFICIAL_DOC_DOMAINS)) {
      return "OFFICIAL_DOCUMENTATION";
    }

    if (isTargetAllowedByOrigins(h, OFFICIAL_API_DOMAINS)) {
      return "OFFICIAL_API_REFERENCE";
    }

    if (isTargetAllowedByOrigins(h, OFFICIAL_GITHUB_DOMAINS)) {
      return "OFFICIAL_GITHUB";
    }

    if (
      isTargetAllowedByOrigins(h, ACADEMIC_DOMAINS) ||
      /^scholar\.google(?:\.[a-z]{2,3}){1,2}$/i.test(h)
    ) {
      return "ACADEMIC";
    }

    if (isTargetAllowedByOrigins(h, TRUSTED_TECH_DOMAINS)) {
      return "TRUSTED_TECHNICAL_SOURCE";
    }

    if (isTargetAllowedByOrigins(h, COMMUNITY_DOMAINS)) {
      return "COMMUNITY";
    }

    const labels = h.split(".");
    if (labels.some((lbl) => lbl === "forum" || lbl === "forums" || lbl === "discuss")) {
      return "FORUM";
    }

    return "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

const FETCH_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 500_000; // 500 KB

export interface SourceFetchOptions {
  signal?: AbortSignal;
  projectVersion?: string;
  queryKeywords?: string[];
  allowedDomains?: string[];
  requireOfficial?: boolean;
}

const OFFICIAL_SOURCE_TYPES = new Set<SourceType>([
  "OFFICIAL_DOCUMENTATION",
  "OFFICIAL_API_REFERENCE",
  "OFFICIAL_GITHUB",
  "ACADEMIC",
]);

export class SourceFetcher {
  /**
   * Validates, fetches, and sandboxes content from a URL.
   * Returns a fully sanitized ResearchSource or null on failure.
   */
  public async fetch(url: string, opts?: SourceFetchOptions): Promise<ResearchSource | null> {
    // 0. Check cancellation upfront
    if (opts?.signal?.aborted) {
      return null;
    }

    // 1. Security gate — validate URL
    const urlCheck = await researchSecurityGate.validateUrl(url);
    if (!urlCheck.safe) {
      console.warn(`[SourceFetcher] Blocked URL: ${url} — ${urlCheck.reason}`);
      return null;
    }

    // 1b. Enforce explicit domain/official scope before network fetch
    try {
      const hostname = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "").trim();
      if (opts?.allowedDomains && opts.allowedDomains.length > 0) {
        if (!isTargetAllowedByOrigins(hostname, opts.allowedDomains)) {
          console.warn(`[SourceFetcher] Out-of-scope domain rejected: ${hostname}`);
          return null;
        }
      } else if (opts?.requireOfficial) {
        const provisionalType = classifySourceType(url);
        if (!OFFICIAL_SOURCE_TYPES.has(provisionalType)) {
          console.warn(`[SourceFetcher] Non-official source rejected in official_only scope: ${url}`);
          return null;
        }
      }
    } catch {
      return null;
    }

    // 2. Fetch with SSRF-guarded fetcher + timeout
    let rawText = "";
    let title = url;
    let publishedAt: string | undefined;
    let lastUpdatedAt: string | undefined;
    let canonicalUrl: string | undefined;
    let author: string | undefined;
    try {
      const controller = new AbortController();
      if (opts?.signal) {
        opts.signal.addEventListener("abort", () => controller.abort(), { once: true });
      }
      const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

      const response = await safeSsrfFetch(url, { signal: controller.signal } as RequestInit);
      clearTimeout(timeoutId);

      if (!response.ok) {
        console.warn(`[SourceFetcher] HTTP ${response.status} for ${url}`);
        return null;
      }

      const contentType = response.headers.get("content-type") || "";
      // Only process text-based responses
      if (!contentType.includes("text") && !contentType.includes("json")) {
        console.warn(`[SourceFetcher] Skipping non-text content-type: ${contentType}`);
        return null;
      }

      const httpLastModified = response.headers.get("last-modified") || undefined;

      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > MAX_RESPONSE_BYTES) {
        rawText = new TextDecoder().decode(buffer.slice(0, MAX_RESPONSE_BYTES));
        rawText += "\n[FETCH_TRUNCATED_MAX_SIZE_REACHED]";
      } else {
        rawText = new TextDecoder().decode(buffer);
      }

      // Extract title from HTML
      const titleMatch = rawText.match(/<title[^>]*>([^<]{1,200})<\/title>/i);
      if (titleMatch) title = titleMatch[1].trim();

      // Extract true publication timestamp, separate last-modified timestamp, author, canonical URL
      publishedAt = this._extractPublishedDate(rawText);
      lastUpdatedAt = this._extractLastUpdatedDate(rawText, httpLastModified);
      author = this._extractAuthor(rawText);
      canonicalUrl = this._extractCanonicalUrl(rawText, url);
    } catch (err: any) {
      if (err?.name === "AbortError") {
        console.warn(`[SourceFetcher] Timeout fetching: ${url}`);
      } else {
        console.warn(`[SourceFetcher] Fetch error for ${url}: ${err?.message}`);
      }
      return null;
    }

    // 3. Strip HTML tags (basic text extraction)
    const plainText = this._stripHtml(rawText);

    // 4. Security gate — sanitize content
    const secCheck = researchSecurityGate.sanitizeWebContent(plainText, url);
    if (!secCheck.allowed || !secCheck.sanitizedContent) {
      return null;
    }

    const contentHash = crypto
      .createHash("sha256")
      .update(secCheck.sanitizedContent)
      .digest("hex");

    // 5. Classify source type & extract version metadata
    const sourceType = this._classifySource(url);
    const sourceVersion = this._extractSourceVersion(rawText, url, title);

    // 6. Compute reliability (incorporating projectVersion match, queryKeywords relevance, and content)
    const reliability = sourceReliabilityEngine.score({
      url,
      sourceType,
      contentLength: secCheck.sanitizedContent.length,
      publishedAt,
      lastUpdatedAt,
      author,
      projectVersion: opts?.projectVersion,
      sourceVersion,
      canonicalUrl,
      queryKeywords: opts?.queryKeywords,
      content: secCheck.sanitizedContent,
    });

    return {
      id: crypto.randomUUID(),
      url,
      title,
      type: sourceType,
      sanitizedContent: secCheck.sanitizedContent,
      fetchedAt: Date.now(),
      reliability,
      injectionDetected: secCheck.injectionDetected,
      publishedAt,
      ...(lastUpdatedAt ? { lastUpdatedAt } : {}),
      ...(author ? { author } : {}),
      contentHash,
      detectedVersion: sourceVersion,
    };
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private _extractPublishedDate(html: string): string | undefined {
    try {
      // 1. Meta tags for publication date
      const metaPatterns = [
        /<meta[^>]+property=["'](?:article:published_time|og:published_time)["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+property=["'](?:article:published_time|og:published_time)["']/i,
        /<meta[^>]+name=["'](?:pubdate|publishdate|date|dc\.date|citation_publication_date)["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+name=["'](?:pubdate|publishdate|date|dc\.date|citation_publication_date)["']/i,
      ];
      for (const pattern of metaPatterns) {
        const match = html.match(pattern);
        if (match && match[1]) {
          const parsed = new Date(match[1]);
          if (!isNaN(parsed.getTime())) {
            return parsed.toISOString();
          }
        }
      }

      // 2. <time datetime="..."> tag
      const timeMatch = html.match(/<time[^>]+datetime=["']([^"']+)["']/i);
      if (timeMatch && timeMatch[1]) {
        const parsed = new Date(timeMatch[1]);
        if (!isNaN(parsed.getTime())) {
          return parsed.toISOString();
        }
      }

      // 3. JSON-LD datePublished
      const jsonLdMatch = html.match(/"datePublished"\s*:\s*["']([^"']+)["']/i);
      if (jsonLdMatch && jsonLdMatch[1]) {
        const parsed = new Date(jsonLdMatch[1]);
        if (!isNaN(parsed.getTime())) {
          return parsed.toISOString();
        }
      }
    } catch {
      // Ignore parse failure, return undefined
    }
    return undefined;
  }

  private _extractLastUpdatedDate(html: string, httpLastModified?: string): string | undefined {
    try {
      const modifiedMetaPatterns = [
        /<meta[^>]+property=["'](?:article:modified_time|og:updated_time)["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+property=["'](?:article:modified_time|og:updated_time)["']/i,
        /<meta[^>]+name=["'](?:last-modified|revised|dcterms\.modified)["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+name=["'](?:last-modified|revised|dcterms\.modified)["']/i,
      ];
      for (const pattern of modifiedMetaPatterns) {
        const match = html.match(pattern);
        if (match && match[1]) {
          const parsed = new Date(match[1]);
          if (!isNaN(parsed.getTime())) {
            return parsed.toISOString();
          }
        }
      }

      const jsonLdModified = html.match(/"dateModified"\s*:\s*["']([^"']+)["']/i);
      if (jsonLdModified && jsonLdModified[1]) {
        const parsed = new Date(jsonLdModified[1]);
        if (!isNaN(parsed.getTime())) {
          return parsed.toISOString();
        }
      }

      if (httpLastModified) {
        const parsedHeader = new Date(httpLastModified);
        if (!isNaN(parsedHeader.getTime())) {
          return parsedHeader.toISOString();
        }
      }
    } catch {
      // Never invent missing update metadata
    }
    return undefined;
  }

  private _extractAuthor(html: string): string | undefined {
    try {
      const authorPatterns = [
        /<meta[^>]+name=["'](?:author|dc\.creator|citation_author|parsely-author)["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+name=["'](?:author|dc\.creator|citation_author|parsely-author)["']/i,
        /<meta[^>]+property=["']article:author["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']article:author["']/i,
        /"author"\s*:\s*\{\s*"@type"\s*:\s*"(?:Person|Organization)"\s*,\s*"name"\s*:\s*"([^"]+)"/i,
      ];
      for (const pattern of authorPatterns) {
        const match = html.match(pattern);
        if (match && match[1]) {
          const clean = match[1].replace(/\s+/g, " ").trim();
          if (clean.length >= 2 && clean.length <= 120 && !/^https?:\/\//i.test(clean)) {
            return clean;
          }
        }
      }
    } catch {
      // Never invent missing authorship metadata
    }
    return undefined;
  }

  private _extractCanonicalUrl(html: string, originalUrl: string): string | undefined {
    try {
      const match = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i) ||
                    html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i);
      if (match && match[1]) {
        const href = match[1].trim();
        if (href.startsWith("http://") || href.startsWith("https://")) {
          return href;
        }
        // Relative canonical URL
        return new URL(href, originalUrl).toString();
      }
    } catch {
      // Ignore canonical URL resolution failure
    }
    return undefined;
  }

  private _stripHtml(html: string): string {
    return html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]{1,500}>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  private _classifySource(url: string): SourceType {
    return classifySourceType(url);
  }

  private _extractSourceVersion(rawText: string, url: string, title: string): string | undefined {
    const metaMatch =
      rawText.match(/<meta[^>]+(?:name|property)=["'](?:doc:version|version|release)["'][^>]+content=["']([^"']+)["']/i) ||
      rawText.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["'](?:doc:version|version|release)["']/i);
    if (metaMatch && metaMatch[1]) {
      const m = metaMatch[1].match(/(\d+\.\d+(?:\.\d+)?)/);
      if (m) return m[1];
    }

    const titleVer = title.match(/(?:v|version|ver)[.:\s]*(\d+\.\d+(?:\.\d+)?)/i);
    if (titleVer) return titleVer[1];

    const urlVer = url.match(/(?:\/v|\/)(\d+\.\d+(?:\.\d+)?)(?:\/|$|\?)/i);
    if (urlVer) return urlVer[1];

    const snippetVer = rawText.slice(0, 1500).match(/(?:version|release|v)[.:\s]+(\d+\.\d+(?:\.\d+)?)/i);
    if (snippetVer) return snippetVer[1];

    return undefined;
  }
}

export const sourceFetcher = new SourceFetcher();
