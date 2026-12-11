/**
 * MYRAA — KnowledgeManager (Phase 4)
 *
 * Master coordinator for the Research + Knowledge Engine.
 * Integrates web searching, official doc verification, URL reading,
 * document ingestion (PDF/Markdown/Code/Text), chunking, embeddings,
 * vector persistence, semantic search, source tracking, and citations.
 *
 * Security & Reliability Safeguards:
 *   • Restricts local file ingestion strictly to the active workspace or
 *     explicitly allowed safe user folders (Desktop, Documents, Downloads).
 *   • Validates all external network URLs against SSRF rules before fetching.
 *   • Enforces strict file-size limits (MAX_FILE_BYTES, MAX_PDF_BYTES).
 *   • Sanitizes errors to prevent API key and absolute path leakage.
 *   • Never crashes: returns graceful fallback responses when network or tools fail.
 *   • Never fabricates sources, URLs, dates, or citations.
 */

import * as path from "path";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import * as os from "os";

import {
  StoredDocument,
  ResearchResult,
  SearchResult,
  Citation,
  FreshnessReport,
  KnowledgeQueryOptions,
  MAX_FILE_BYTES,
  MAX_PDF_BYTES,
  MAX_AUTO_FETCH_RESULTS,
  computeFreshness,
  ageDays,
} from "./KnowledgeTypes.ts";

import { isPathWithinWorkspace, isSsrfSafeUrl, safeSsrfFetch, sanitizeError } from "../security/PermissionManager.ts";
import { contentSanitizer } from "../security/ContentSanitizer.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { isDlpClean } from "../memory/SharedMemoryManager.ts";
import { PdfExtractor } from "./PdfExtractor.ts";
import { ContentExtractor } from "./ContentExtractor.ts";
import { Chunker } from "./Chunker.ts";
import { EmbeddingEngine } from "./EmbeddingEngine.ts";
import { VectorStore, vectorStore } from "./VectorStore.ts";
import { WebSearchEngine } from "./WebSearchEngine.ts";
import { DocumentationRetriever } from "./DocumentationRetriever.ts";
import { CitationEngine } from "./CitationEngine.ts";
import { memoryManager } from "../memory/MemoryManager.ts";
import { memoryFreshnessEngine } from "../memory/MemoryFreshnessEngine.ts";
import { matchesMemoryAccessScope } from "../memory/MemorySearch.ts";
import { MemoryStore } from "../memory/MemoryStore.ts";
import type { FreshnessMemoryMatch } from "./KnowledgeTypes.ts";

export class KnowledgeManager {
  private store: VectorStore;
  private embeddingEngine: EmbeddingEngine;
  private workspaceRoot: string;

  constructor(
    customStore: VectorStore = vectorStore,
    customEmbeddingEngine: EmbeddingEngine = new EmbeddingEngine(),
    customWorkspace?: string
  ) {
    this.store = customStore;
    this.embeddingEngine = customEmbeddingEngine;
    this.workspaceRoot = path.resolve(
      customWorkspace || process.env.SORA_WORKSPACE_DIR || process.cwd()
    );
  }

  /**
   * Updates or queries the active workspace boundary.
   */
  setWorkspaceRoot(rootPath: string): void {
    this.workspaceRoot = path.resolve(rootPath);
  }

  getWorkspaceRoot(): string {
    return this.workspaceRoot;
  }

  // ---------------------------------------------------------------------------
  // 1. Web Research Integration
  // ---------------------------------------------------------------------------

  /**
   * Researches a topic using live web search, optionally auto-fetching top results
   * for deeper synthesis, and generates verified citations.
   */
  async researchWeb(
    query: string,
    options: { maxResults?: number; fetchTopContent?: boolean } = {}
  ): Promise<ResearchResult> {
    const cleanQuery = (query || "").trim();
    if (!cleanQuery) {
      return {
        query,
        summary: "Please provide a research query or topic.",
        citations: [],
        results: [],
        timestamp: new Date().toISOString(),
      };
    }

    const maxResults = options.maxResults || 5;
    const searchResults = await WebSearchEngine.search(cleanQuery, maxResults);

    if (searchResults.length === 0) {
      return {
        query: cleanQuery,
        summary: `No verified web results were found for "${cleanQuery}".`,
        citations: [],
        results: [],
        timestamp: new Date().toISOString(),
      };
    }

    const sanitizedResults = searchResults.map((r) => ({
      ...r,
      title: this._sanitizeAndRedactText(r.title, "researchWeb.title", r.url),
      snippet: this._sanitizeAndRedactText(r.snippet, "researchWeb.snippet", r.url),
    }));

    // Generate citations strictly from sanitized results
    const citations = CitationEngine.fromSearchResults(sanitizedResults);

    // If deep content fetch is requested, fetch top 1-2 pages safely
    const fetchedNotes: string[] = [];
    if (options.fetchTopContent) {
      const topUrls = sanitizedResults.slice(0, MAX_AUTO_FETCH_RESULTS);
      for (const r of topUrls) {
        try {
          const doc = await DocumentationRetriever.fetchDocUrl(r.url);
          const cleanDocText = this._sanitizeAndRedactText(doc.text, "researchWeb.doc", r.url);
          const snippet = cleanDocText.substring(0, 300).replace(/\s+/g, " ").trim();
          if (snippet) {
            fetchedNotes.push(`[${r.title}]: ${snippet}`);
          }
        } catch {
          /* skip unreadable URLs gracefully */
        }
      }
    }

    // Build synthesized summary
    let summary = `Web research results for "${cleanQuery}":\n`;
    for (const r of sanitizedResults) {
      summary += `• **${r.title}**: ${r.snippet || "No preview snippet available."} (${r.url})\n`;
    }

    if (fetchedNotes.length > 0) {
      summary += `\nKey Excerpts:\n` + fetchedNotes.map((n) => `> ${n}`).join("\n");
    }

    const bibliography = CitationEngine.formatBibliography(citations);
    if (bibliography) {
      summary += `\n\n${bibliography}`;
    }

    return {
      query: cleanQuery,
      summary: this._sanitizeAndRedactText(summary, "researchWeb.summary", cleanQuery),
      citations,
      results: sanitizedResults,
      timestamp: new Date().toISOString(),
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Official Documentation Retrieval
  // ---------------------------------------------------------------------------

  /**
   * Retrieves official documentation for a technology and generates citations.
   */
  async fetchOfficialDocs(
    technology: string,
    topic: string = ""
  ): Promise<ResearchResult> {
    const cleanTech = (technology || "").trim();
    if (!cleanTech) {
      return {
        query: technology,
        summary: "Please specify a technology or library name (e.g. React, Node.js, TypeScript).",
        citations: [],
        results: [],
        timestamp: new Date().toISOString(),
      };
    }

    const docs = await DocumentationRetriever.retrieveDocs(cleanTech, topic, 4);

    if (docs.length === 0) {
      // Fallback: regular web search scoped to official docs
      return this.researchWeb(`${cleanTech} official documentation ${topic}`.trim(), {
        maxResults: 4,
      });
    }

    const sanitizedDocs = docs.map((d) => ({
      ...d,
      title: this._sanitizeAndRedactText(d.title, "fetchOfficialDocs.title", d.url),
      snippet: this._sanitizeAndRedactText(d.snippet, "fetchOfficialDocs.snippet", d.url),
    }));

    const citations = CitationEngine.fromSearchResults(sanitizedDocs);
    let summary = `Official documentation for ${cleanTech}${topic ? ` (${topic})` : ""}:\n`;

    for (const d of sanitizedDocs) {
      summary += `• **${d.title}**: ${d.snippet || "Official documentation guide"} (${d.url})\n`;
    }

    const bibliography = CitationEngine.formatBibliography(citations);
    if (bibliography) {
      summary += `\n\n${bibliography}`;
    }

    return {
      query: `${cleanTech} ${topic}`.trim(),
      summary: this._sanitizeAndRedactText(summary, "fetchOfficialDocs.summary", cleanTech),
      citations,
      results: sanitizedDocs,
      timestamp: new Date().toISOString(),
    };
  }

  // ---------------------------------------------------------------------------
  // 3. Safe URL Reader
  // ---------------------------------------------------------------------------

  private async _fetchAndExtractRawUrl(url: string): Promise<{
    title: string;
    text: string;
    url: string;
    contentHash: string;
  }> {
    const cleanUrl = (url || "").trim();
    const ssrf = await isSsrfSafeUrl(cleanUrl);
    if (!ssrf.safe) {
      throw new Error(`SSRF blocked: ${ssrf.reason}`);
    }

    const response = await safeSsrfFetch(cleanUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "text/html,text/plain,application/xhtml+xml,*/*;q=0.8",
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP fetch failed with status ${response.status} (${response.statusText})`);
    }

    const contentType = response.headers.get("content-type") || "";

    if (contentType.includes("application/pdf")) {
      const buffer = Buffer.from(await response.arrayBuffer());
      const pdf = PdfExtractor.extractText(buffer);
      const hash = ContentExtractor.hashContent(pdf.text);
      return {
        title: path.basename(cleanUrl) || "PDF Document",
        text: pdf.text,
        url: cleanUrl,
        contentHash: hash,
      };
    }

    const html = await response.text();
    const extracted = ContentExtractor.extractFromHtml(html, cleanUrl);

    return {
      title: extracted.title,
      text: extracted.text,
      url: cleanUrl,
      contentHash: extracted.contentHash,
    };
  }

  /**
   * Reads, validates, and extracts DLP-redacted & injection-defanged text from a public URL.
   */
  async readUrl(url: string): Promise<{
    title: string;
    text: string;
    url: string;
    wordCount: number;
    characterCount: number;
    contentHash: string;
  }> {
    const raw = await this._fetchAndExtractRawUrl(url);
    const safeTitle = this._sanitizeAndRedactText(raw.title, "readUrl.title", raw.url);
    const safeText = this._sanitizeAndRedactText(raw.text, "readUrl.text", raw.url);
    const words = safeText ? safeText.split(/\s+/).filter(Boolean).length : 0;

    return {
      title: safeTitle,
      text: safeText,
      url: raw.url,
      wordCount: words,
      characterCount: safeText.length,
      contentHash: ContentExtractor.hashContent(safeText),
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Document Ingestion (Files & URLs)
  // ---------------------------------------------------------------------------

  /**
   * Ingests a local file (Markdown, PDF, Code, or Text) into the VectorStore.
   */
  async ingestFile(filePath: string, tags: string[] = []): Promise<StoredDocument> {
    const resolvedPath = path.resolve(this.workspaceRoot, filePath);

    // Security check: must be in workspace or explicitly allowed user folders
    this.assertAllowedPath(resolvedPath);

    if (!fsSync.existsSync(resolvedPath)) {
      throw new Error(`File does not exist: ${sanitizeError(filePath)}`);
    }

    const stat = await fs.stat(resolvedPath);
    const ext = path.extname(resolvedPath).toLowerCase();
    const isPdf = ext === ".pdf";

    const maxBytes = isPdf ? MAX_PDF_BYTES : MAX_FILE_BYTES;
    if (stat.size > maxBytes) {
      throw new Error(
        `File size (${(stat.size / (1024 * 1024)).toFixed(1)}MB) exceeds limit of ${maxBytes / (1024 * 1024)}MB.`
      );
    }

    let title = path.basename(resolvedPath);
    let text = "";
    let contentHash = "";

    if (isPdf) {
      const buffer = await fs.readFile(resolvedPath);
      const extracted = PdfExtractor.extractText(buffer);
      text = extracted.text;
      contentHash = ContentExtractor.hashContent(text);
    } else {
      const raw = await fs.readFile(resolvedPath, "utf-8");
      if (ext === ".md") {
        const md = ContentExtractor.extractFromMarkdown(raw, title);
        title = md.title;
        text = md.text;
        contentHash = md.contentHash;
      } else if ([".ts", ".tsx", ".js", ".jsx", ".py", ".json", ".yaml", ".yml"].includes(ext)) {
        const code = ContentExtractor.extractFromCode(raw, title);
        text = code.text;
        contentHash = code.contentHash;
      } else if ([".html", ".htm"].includes(ext)) {
        const html = ContentExtractor.extractFromHtml(raw, title);
        title = html.title;
        text = html.text;
        contentHash = html.contentHash;
      } else {
        // Plain text fallback
        text = raw.trim();
        contentHash = ContentExtractor.hashContent(text);
      }
    }

    const docId = `doc_${contentHash.substring(0, 12)}`;
    const relPath = path.relative(this.workspaceRoot, resolvedPath);
    const now = new Date().toISOString();

    // Fail-closed DLP & prompt-injection check before VectorStore persistence
    this._assertSafeForIngestion(`${title}\n${text}`, relPath, false);

    // Generate chunks
    const rawChunks = Chunker.chunkDocument(
      text,
      docId,
      {
        title,
        filePath: relPath,
        sourceType: "file",
      },
      tags
    );

    // Compute embeddings
    const chunkTexts = rawChunks.map((c) => c.text);
    const embeddings = await this.embeddingEngine.embedBatch(chunkTexts);

    const vectorChunks = rawChunks.map((c, idx) => ({
      ...c,
      embedding: embeddings[idx] || this.embeddingEngine.generateDeterministicVector(c.text),
    }));

    const storedDoc: StoredDocument = {
      id: docId,
      title,
      sourceType: "file",
      url: "",
      filePath: relPath,
      contentHash,
      characterCount: text.length,
      chunkCount: vectorChunks.length,
      tags,
      createdAt: now,
      updatedAt: now,
      lastVerifiedAt: now,
    };

    await this.store.upsertDocument(storedDoc, vectorChunks);
    return storedDoc;
  }

  /**
   * Ingests a web page via URL into the VectorStore after fail-closed DLP & injection checks.
   */
  async ingestUrl(url: string, tags: string[] = []): Promise<StoredDocument> {
    const read = await this._fetchAndExtractRawUrl(url);
    this._assertSafeForIngestion(`${read.title}\n${read.text}`, read.url, true);

    const safeTitle = this._sanitizeAndRedactText(read.title, "ingestUrl.title", read.url);
    const safeText = this._sanitizeAndRedactText(read.text, "ingestUrl.text", read.url);
    const safeHash = ContentExtractor.hashContent(safeText);
    const docId = `web_${safeHash.substring(0, 12)}`;
    const now = new Date().toISOString();

    const rawChunks = Chunker.chunkDocument(
      safeText,
      docId,
      {
        title: safeTitle,
        url: read.url,
        sourceType: "url",
      },
      tags
    );

    const chunkTexts = rawChunks.map((c) => c.text);
    const embeddings = await this.embeddingEngine.embedBatch(chunkTexts);

    const vectorChunks = rawChunks.map((c, idx) => ({
      ...c,
      embedding: embeddings[idx] || this.embeddingEngine.generateDeterministicVector(c.text),
    }));

    const storedDoc: StoredDocument = {
      id: docId,
      title: safeTitle,
      sourceType: "url",
      url: read.url,
      filePath: "",
      contentHash: safeHash,
      characterCount: safeText.length,
      chunkCount: vectorChunks.length,
      tags,
      createdAt: now,
      updatedAt: now,
      lastVerifiedAt: now,
    };

    await this.store.upsertDocument(storedDoc, vectorChunks);
    return storedDoc;
  }

  // ---------------------------------------------------------------------------
  // 5. Semantic Vector Search
  // ---------------------------------------------------------------------------

  /**
   * Performs semantic vector search over all ingested documents.
   */
  async queryKnowledge(
    query: string,
    options: KnowledgeQueryOptions = {}
  ): Promise<{
    summary: string;
    citations: Citation[];
    matches: Array<{ text: string; title: string; url: string; score: number }>;
  }> {
    const cleanQuery = (query || "").trim();
    if (!cleanQuery) {
      return {
        summary: "Please provide a query term for the knowledge base.",
        citations: [],
        matches: [],
      };
    }

    const queryVector = await this.embeddingEngine.embedText(cleanQuery);
    const matches = await this.store.search(queryVector, cleanQuery, options);

    if (matches.length === 0) {
      return {
        summary: `No matching knowledge records found for "${cleanQuery}".`,
        citations: [],
        matches: [],
      };
    }

    const sanitizedMatches = matches.map((m) => ({
      ...m,
      chunk: {
        ...m.chunk,
        text: this._sanitizeAndRedactText(m.chunk.text, "queryKnowledge.chunk", m.chunk.docId),
        metadata: {
          ...m.chunk.metadata,
          title: this._sanitizeAndRedactText(m.chunk.metadata.title, "queryKnowledge.title", m.chunk.docId),
        },
      },
    }));

    const citations = CitationEngine.fromVectorChunks(sanitizedMatches);
    let summary = `Knowledge base matches for "${cleanQuery}":\n`;

    for (const m of sanitizedMatches) {
      const title = m.chunk.metadata.title;
      const snippet = m.chunk.text.substring(0, 200).replace(/\s+/g, " ").trim();
      summary += `• **${title}** (Relevance: ${Math.round(m.score * 100)}%):\n  > "${snippet}..."\n`;
    }

    const bibliography = CitationEngine.formatBibliography(citations);
    if (bibliography) {
      summary += `\n${bibliography}`;
    }

    return {
      summary: this._sanitizeAndRedactText(summary, "queryKnowledge.summary", cleanQuery),
      citations,
      matches: sanitizedMatches.map((m) => ({
        text: m.chunk.text,
        title: m.chunk.metadata.title,
        url: m.chunk.metadata.url || m.chunk.metadata.filePath,
        score: m.score,
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // 6. Knowledge Freshness
  // ---------------------------------------------------------------------------

  /**
   * Checks the age and freshness rating of stored vector documents AND canonical
   * `research_knowledge` memories (30+ day cadence + contradiction detection) via
   * `MemoryFreshnessEngine`.
   */
  async checkFreshness(
    queryOrDocId: string,
    opts: { ownerId?: string; projectId?: string; includeMemories?: boolean } = {},
  ): Promise<FreshnessReport> {
    const clean = (queryOrDocId || "").trim();
    const cleanLower = clean.toLowerCase();

    // 1. Evaluate matching canonical research_knowledge memories via MemoryFreshnessEngine
    const memoryMatches: FreshnessMemoryMatch[] = [];
    if (opts.includeMemories !== false && cleanLower.length > 0) {
      try {
        const allMemories = await memoryManager.load();
        for (const m of allMemories) {
          if (m.knowledgeType !== "research_knowledge") continue;
          if (m.status === "archived" || MemoryStore.isExpired(m)) continue;
          if (
            (opts.ownerId || opts.projectId) &&
            !matchesMemoryAccessScope(m, {
              ownerId: opts.ownerId,
              projectId: opts.projectId,
              isStepUpAuthenticated: true,
            })
          ) {
            continue;
          }

          const urlRef =
            (typeof m.structuredAttributes?.canonicalUrl === "string" && m.structuredAttributes.canonicalUrl) ||
            (typeof m.structuredAttributes?.sourceUrl === "string" && m.structuredAttributes.sourceUrl) ||
            m.sourceProvenance?.reference ||
            "";
          const haystack = `${m.id} ${m.text} ${m.summary || ""} ${urlRef} ${(m.tags || []).join(" ")}`.toLowerCase();
          if (!haystack.includes(cleanLower)) continue;

          const assessment = memoryFreshnessEngine.assessFreshness(m);
          const isContradicted =
            m.verificationStatus === "contradicted" ||
            m.status === "needs_revalidation" ||
            Boolean(m.relationships?.contradicts && m.relationships.contradicts.length > 0);
          memoryMatches.push({
            memoryId: m.id,
            text: m.summary || m.text.slice(0, 140),
            ...(urlRef ? { url: urlRef } : {}),
            ...(assessment.ageDays !== undefined ? { ageDays: assessment.ageDays } : {}),
            isStale: assessment.isStale,
            isContradicted,
            verificationStatus: m.verificationStatus,
            projectId: m.projectId,
            suggestedAction: assessment.suggestedAction,
          });
        }
      } catch {
        // Non-fatal if memory store is empty/uninitialized
      }
    }

    const staleCount = memoryMatches.filter((m) => m.isStale).length;
    const contradictedCount = memoryMatches.filter((m) => m.isContradicted).length;
    const anyMemoryNeedsRefresh = staleCount > 0 || contradictedCount > 0;

    // 2. Check VectorStore doc ID or title match
    const doc = await this.store.getDocument(clean);
    if (doc) {
      const days = ageDays(doc.lastVerifiedAt || doc.updatedAt);
      const status = computeFreshness(doc.lastVerifiedAt || doc.updatedAt);
      const docNeedsRefresh = status === "stale" || status === "unknown/unverified";
      return {
        sourceId: doc.id,
        title: doc.title,
        url: doc.url || doc.filePath,
        ageDays: days,
        status,
        needsRefresh: docNeedsRefresh || anyMemoryNeedsRefresh,
        isContradicted: contradictedCount > 0,
        staleCount,
        contradictedCount,
        sourceType: "vector_doc",
        memoryMatches,
      };
    }

    const docs = await this.store.listDocuments();
    const matched = docs.find((d) => d.title.toLowerCase().includes(cleanLower));
    if (matched) {
      const days = ageDays(matched.lastVerifiedAt || matched.updatedAt);
      const status = computeFreshness(matched.lastVerifiedAt || matched.updatedAt);
      const docNeedsRefresh = status === "stale" || status === "unknown/unverified";
      return {
        sourceId: matched.id,
        title: matched.title,
        url: matched.url || matched.filePath,
        ageDays: days,
        status,
        needsRefresh: docNeedsRefresh || anyMemoryNeedsRefresh,
        isContradicted: contradictedCount > 0,
        staleCount,
        contradictedCount,
        sourceType: "vector_doc",
        memoryMatches,
      };
    }

    // 3. Return canonical research_knowledge memory report if VectorStore had no doc match
    if (memoryMatches.length > 0) {
      const primary =
        memoryMatches.find((m) => m.isContradicted || m.isStale) || memoryMatches[0];
      const primaryDays = primary.ageDays ?? -1;
      const derivedStatus = primary.isStale
        ? "stale"
        : primaryDays >= 0 && primaryDays < 7
          ? "fresh"
          : primaryDays >= 0
            ? "recent"
            : "unknown/unverified";
      return {
        sourceId: primary.memoryId,
        title: primary.text,
        url: primary.url || "",
        ageDays: primaryDays,
        status: derivedStatus,
        needsRefresh: anyMemoryNeedsRefresh || derivedStatus === "unknown/unverified",
        isContradicted: contradictedCount > 0,
        staleCount,
        contradictedCount,
        sourceType: "research_memory",
        memoryMatches,
      };
    }

    return {
      sourceId: "not_found",
      title: clean,
      url: "",
      ageDays: -1,
      status: "unknown/unverified",
      needsRefresh: true,
      isContradicted: false,
      staleCount: 0,
      contradictedCount: 0,
      sourceType: "not_found",
      memoryMatches: [],
    };
  }

  /**
   * Lists all stored knowledge documents.
   */
  async listDocuments(): Promise<StoredDocument[]> {
    return this.store.listDocuments();
  }

  /**
   * Deletes a document by ID.
   */
  async deleteDocument(docId: string): Promise<boolean> {
    return this.store.deleteDocument(docId);
  }

  /**
   * Phase 14.6 — Extract knowledge candidates from a safe workspace file and route
   * strictly through GoverningMemoryGate (human approval required before persistence).
   */
  async ingestFileToLearningProposals(
    filePath: string,
    opts: {
      ownerId: string;
      actorRole?: string;
      sessionId?: string;
      projectId?: string;
      projectName?: string;
      isStepUpAuthenticated?: boolean;
      temporaryOnly?: boolean;
      maxProposals?: number;
      apiKey?: string;
    },
  ) {
    const { documentLearningBridge } = await import("./DocumentLearningBridge.ts");
    return documentLearningBridge.ingestFileToProposals({
      filePath,
      workspaceRoot: this.workspaceRoot,
      ...opts,
    });
  }

  /**
   * Phase 14.6 — Safely fetch a public URL (SSRF-guarded) and propose governed knowledge entries.
   */
  async ingestUrlToLearningProposals(
    url: string,
    opts: {
      ownerId: string;
      actorRole?: string;
      sessionId?: string;
      projectId?: string;
      projectName?: string;
      isStepUpAuthenticated?: boolean;
      temporaryOnly?: boolean;
      maxProposals?: number;
      apiKey?: string;
    },
  ) {
    const { documentLearningBridge } = await import("./DocumentLearningBridge.ts");
    return documentLearningBridge.ingestUrlToProposals({
      url,
      ...opts,
    });
  }

  // ---------------------------------------------------------------------------
  // Private Security Boundary Helpers
  // ---------------------------------------------------------------------------

  private _sanitizeAndRedactText(raw: string, source: string, identifier?: string): string {
    if (!raw || typeof raw !== "string") return "";
    const dlpClean = outputDataFirewall.sanitizeResult(raw, { toolName: source }).sanitized;
    const injScan = contentSanitizer.scanForPromptInjection(dlpClean, { source, identifier });
    return injScan.sanitizedText.replace(/<<<\s*\/?\s*UNTRUSTED[^>]*>>>/gi, "[DELIMITER_NEUTRALIZED]");
  }

  private _assertSafeForIngestion(text: string, sourceLabel: string, isUrl: boolean): void {
    const hasGeminiKey = /AIza[0-9A-Za-z\-_]{20,}/.test(text);
    const dlpCheck = outputDataFirewall.sanitizeResult(text, {
      toolName: isUrl ? "KnowledgeManager.ingestUrl" : "KnowledgeManager.ingestFile",
    });
    if (hasGeminiKey || !isDlpClean(text) || dlpCheck.redactedCount > 0) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: { identityId: "knowledge_manager", role: "standard", ipAddress: "127.0.0.1" },
        target: { resource: sanitizeError(sourceLabel) },
        decision: "BLOCK",
        reason: "DLP_SECRET_REJECTED: Sensitive secret or credential detected during legacy knowledge ingestion.",
        riskLevel: "HIGH",
      });
      throw new Error("DLP_SECRET_REJECTED: Secrets or credentials cannot be ingested into knowledge store.");
    }

    const injScan = contentSanitizer.scanForPromptInjection(text, {
      source: isUrl ? "knowledge_ingest_url" : "knowledge_ingest_file",
      identifier: sourceLabel,
    });
    if (injScan.hasInjectionAttempt || /<<<\s*\/?\s*UNTRUSTED[^>]*>>>/i.test(text)) {
      securityAuditLogger.logEvent({
        eventType: "PROMPT_INJECTION_DETECTED",
        actor: { identityId: "knowledge_manager", role: "standard", ipAddress: "127.0.0.1" },
        target: { resource: sanitizeError(sourceLabel) },
        decision: "BLOCK",
        reason: "PROMPT_INJECTION_BLOCKED: Prompt-injection or delimiter spoofing detected during legacy knowledge ingestion.",
        riskLevel: "HIGH",
        metadata: { matchedPatterns: injScan.matchedPatterns },
      });
      throw new Error(
        "PROMPT_INJECTION_BLOCKED: Document contains unsafe prompt-injection or delimiter spoofing patterns.",
      );
    }
  }

  /**
   * Asserts that a target absolute path is inside the active workspace or
   * one of the explicitly allowed safe user folders.
   */
  private assertAllowedPath(targetPath: string): void {
    if (!targetPath || typeof targetPath !== "string" || targetPath.includes("\0")) {
      throw new Error("INVALID_PATH: Null byte or empty path detected.");
    }
    const resolved = path.resolve(targetPath);

    // 1. Allowed if inside workspace
    if (isPathWithinWorkspace(resolved, this.workspaceRoot)) {
      return;
    }

    // 2. Allowed user folders (Desktop, Documents, Downloads, Pictures)
    const home = os.homedir();
    const allowedFolders = [
      path.join(home, "Desktop"),
      path.join(home, "Documents"),
      path.join(home, "Downloads"),
      path.join(home, "Pictures"),
    ];

    for (const folder of allowedFolders) {
      if (isPathWithinWorkspace(resolved, folder)) {
        return;
      }
    }

    throw new Error(
      `Access denied: Path '${sanitizeError(targetPath)}' is outside the active workspace and allowed user folders.`
    );
  }
}

export const knowledgeManager = new KnowledgeManager();
