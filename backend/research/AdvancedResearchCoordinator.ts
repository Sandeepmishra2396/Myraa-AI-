/**
 * MYRAA — Step 8: Advanced Browser Research Agent
 * AdvancedResearchCoordinator
 *
 * Master coordinator for the Advanced Browser Research Agent.
 * Orchestrates the full research pipeline:
 *
 *   User Question
 *       ↓ ResearchQueryPlanner
 *   Query Plan
 *       ↓ ResearchSecurityGate (URL validation)
 *       ↓ MultiSourceSearchEngine (SSRF-safe fetch)
 *   Raw Sources
 *       ↓ SourceFetcher + ResearchSecurityGate (content sanitization)
 *   Sanitized Sources
 *       ↓ EvidenceNormalizer
 *       ↓ ResearchClaimExtractor
 *   Extracted Claims
 *       ↓ CrossCheckEngine (corroboration + deduplication)
 *       ↓ ContradictionDetector
 *   Evidence Analysis
 *       ↓ [Optional] BrowserContextResearcher
 *       ↓ [Optional] ProjectResearchBridge + DocumentationComparator
 *       ↓ ResearchSynthesisEngine
 *   Final SynthesizedResearchResult with Citations
 *
 * Security: Above ALL agents. Research cannot bypass SecurityPolicyEngine.
 * This module is localhost/core only — not accessible from Android/Electron/Remote.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import type {
  ResearchQueryRequest,
  ResearchCompareRequest,
  ResearchBrowserContextRequest,
  SynthesizedResearchResult,
  ResearchSession,
  ComparisonReport,
  EpistemicQueryRequest,
  ChangedSourceRecord,
  ResearchSource,
} from "./AdvancedResearchTypes.ts";
import { researchQueryPlanner } from "./ResearchQueryPlanner.ts";
import { multiSourceSearchEngine } from "./MultiSourceSearchEngine.ts";
import { researchClaimExtractor } from "./ResearchClaimExtractor.ts";
import { evidenceNormalizer } from "./EvidenceNormalizer.ts";
import { crossCheckEngine } from "./CrossCheckEngine.ts";
import { contradictionDetector } from "./ContradictionDetector.ts";
import { researchSynthesisEngine } from "./ResearchSynthesisEngine.ts";
import { browserContextResearcher } from "./BrowserContextResearcher.ts";
import { projectResearchBridge } from "./ProjectResearchBridge.ts";
import { documentationComparator } from "./DocumentationComparator.ts";
import { citationManager } from "./CitationManager.ts";
import { duplicateSourceDetector } from "./DuplicateSourceDetector.ts";
import { epistemicVerifier } from "./EpistemicVerifier.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { multiAgentContextManager } from "../multiagent/MultiAgentContextManager.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { dataFile } from "../server_paths.ts";

// Active session store (in-memory, single-instance)
const _sessions = new Map<string, ResearchSession>();
const MAX_PERSISTED_SESSIONS = 40;

export class AdvancedResearchCoordinator {
  private _latestSessionId: string | null = null;
  private _sessionsMap = new Map<string, ResearchSession>();
  private _loadedFromDisk = false;
  private readonly _sessionsFilePath: string;

  constructor(sessionsFilePath?: string) {
    this._sessionsFilePath = sessionsFilePath || dataFile("research_sessions.json");
  }

  /**
   * Execute a full research query workflow with planned goals/subtasks,
   * depth/scope enforcement, source-change detection, and durable persistence.
   */
  public async query(req: ResearchQueryRequest): Promise<SynthesizedResearchResult> {
    this._ensureLoaded();
    const sessionId = crypto.randomUUID();

    // 1. Sanitize input
    const sanitizedQuestion = multiAgentContextManager.sanitizeUntrustedInput(req.question);

    securityAuditLogger.logEvent({
      eventType: "TOOL_ALLOW",
      actor: { identityId: "research_coordinator", role: "standard", ipAddress: "127.0.0.1" },
      target: { toolName: "advancedResearchCoordinator", resource: sessionId },
      riskLevel: "LOW",
      decision: "ALLOW",
      reason: `Research query started: session=${sessionId}`,
    });

    // 2. Plan queries with explicit depth, scope, allowedDomains, and subtasks
    const queryPlan = researchQueryPlanner.plan(sanitizedQuestion, {
      depth: req.depth,
      scope: req.scope,
      maxSources: req.maxSources,
      allowedDomains: req.allowedDomains,
      requireOfficial: req.requireOfficial,
    });
    const effectiveMaxSources = queryPlan.maxSources ?? (req.maxSources ?? 5);
    const effectiveRequireOfficial = Boolean(req.requireOfficial || queryPlan.scope === "official_only");
    const effectiveAllowedDomains = queryPlan.allowedDomains;
    const queryKeywords = this._extractQueryKeywords(sanitizedQuestion);

    // 3. Optional: resolve ProjectContext upfront so projectVersion informs SourceReliabilityEngine
    let projectContext = undefined;
    if (req.projectPath) {
      projectContext =
        (await projectResearchBridge.buildContext(req.projectPath, sanitizedQuestion)) || undefined;
    }
    const projectVersion = this._resolveProjectVersion(
      req.projectVersion,
      projectContext,
      sanitizedQuestion
    );

    // 4. Create session
    const session: ResearchSession = {
      sessionId,
      startedAt: Date.now(),
      query: sanitizedQuestion,
      queryPlan,
      sources: [],
      claims: [],
      contradictions: [],
      projectContext,
      depth: queryPlan.depth,
      scope: queryPlan.scope,
      status: "ACTIVE",
    };

    // 5. Process all provided browser contexts (single browserContext + extracted browserContexts)
    const inputBrowserContexts = [
      ...(req.browserContext ? [req.browserContext] : []),
      ...(Array.isArray(req.browserContexts) ? req.browserContexts : []),
    ];
    const processedBrowserUrls = new Set<string>();

    for (const bCtx of inputBrowserContexts) {
      const urlKey = bCtx.currentUrl?.trim().toLowerCase();
      if (!urlKey || processedBrowserUrls.has(urlKey)) continue;
      processedBrowserUrls.add(urlKey);

      const browserResult = await browserContextResearcher.processPageContext(bCtx, {
        projectVersion,
        queryKeywords,
        question: sanitizedQuestion,
      });
      if (browserResult) {
        session.sources.push(browserResult.source);
        if (!session.browserContext) {
          session.browserContext = bCtx;
        }
        const extractedFromBrowser = this._extractMultiSectionClaims(
          browserResult.source,
          sanitizedQuestion,
          browserResult.claims
        );
        session.claims.push(...extractedFromBrowser);
      }
    }

    // 6. Multi-source web search (skip when caller requested extracted-pages-only grounding or budget exhausted)
    let duplicateReport: ReturnType<typeof duplicateSourceDetector.detectDuplicates> | undefined;
    const remainingBudget = Math.max(0, effectiveMaxSources - session.sources.length);
    const shouldSearchExternal = !req.disableExternalSearch && remainingBudget > 0;

    if (shouldSearchExternal) {
      try {
        const fetchedSources = await multiSourceSearchEngine.search(
          queryPlan,
          remainingBudget,
          {
            projectVersion,
            queryKeywords,
            excludeUrls: session.sources.map((s) => s.url),
            requireOfficial: effectiveRequireOfficial,
            allowedDomains: effectiveAllowedDomains,
          }
        );
        for (const fs of fetchedSources) {
          if (session.sources.length >= effectiveMaxSources) break;
          if (!session.sources.some((existing) => existing.url === fs.url)) {
            session.sources.push(fs);
            const extractedFromSource = this._extractMultiSectionClaims(fs, sanitizedQuestion);
            session.claims.push(...extractedFromSource);
          }
        }
      } catch (err: any) {
        securityAuditLogger.logEvent({
          eventType: "SECURITY_POLICY_VIOLATION",
          actor: { identityId: "research_coordinator", role: "standard", ipAddress: "127.0.0.1" },
          target: { toolName: "multiSourceSearchEngine", resource: sessionId },
          riskLevel: "MEDIUM",
          decision: "BLOCK",
          reason: `Research search error: ${err?.message}`,
        });
      }
    }

    if (session.sources.length > 0) {
      duplicateReport = duplicateSourceDetector.detectDuplicates(session.sources);
    }

    // 7. Cross-check + deduplicate
    let processedClaims = crossCheckEngine.crossCheck(session.claims);
    processedClaims = crossCheckEngine.deduplicate(processedClaims);
    session.claims = processedClaims;

    // 8. Detect contradictions
    session.contradictions = contradictionDetector.detect(session.claims);

    // 9. Epistemic verification across all claims
    session.claims = epistemicVerifier.verifyAll(session.claims, session.sources, session.contradictions);

    // 9b. Detect source version / hash changes against prior persisted sessions
    const changedSources = this._detectChangedSources(session.sources);
    if (changedSources.length > 0) {
      session.changedSources = changedSources;
    }

    // 10. Synthesize final result (no duplicate projectContext build needed)
    const result = researchSynthesisEngine.synthesize({
      sessionId,
      query: sanitizedQuestion,
      claims: session.claims,
      contradictions: session.contradictions,
      sources: session.sources,
      projectContext,
      duplicateClusters: duplicateReport?.clusters || [],
    });

    result.researchPlan = {
      depth: queryPlan.depth || "standard",
      scope: queryPlan.scope || "web_and_docs",
      maxSources: effectiveMaxSources,
      ...(effectiveAllowedDomains ? { allowedDomains: effectiveAllowedDomains } : {}),
      researchGoals: queryPlan.researchGoals || [],
      subtasks: queryPlan.subtasks || [],
    };
    if (changedSources.length > 0) {
      result.changedSources = changedSources;
    }

    session.citations = result.citations;
    session.completedAt = Date.now();
    session.status = "COMPLETE";
    this._sessionsMap.set(sessionId, session);
    _sessions.set(sessionId, session);
    this._latestSessionId = sessionId;
    this._persistSessions();

    securityAuditLogger.logEvent({
      eventType: "TOOL_ALLOW",
      actor: { identityId: "research_coordinator", role: "standard", ipAddress: "127.0.0.1" },
      target: { toolName: "advancedResearchCoordinator", resource: sessionId },
      riskLevel: "LOW",
      decision: "ALLOW",
      reason: `Research query completed: session=${sessionId}, claims=${session.claims.length}, contradictions=${session.contradictions.length}`,
    });

    return result;
  }

  /**
   * Execute an epistemic research query with optional bounded refinement.
   */
  public async epistemicQuery(req: EpistemicQueryRequest): Promise<SynthesizedResearchResult> {
    const baseResult = await this.query({
      question: req.question,
      maxSources: req.maxSources,
      projectPath: req.projectPath,
      projectVersion: req.projectVersion,
      browserContext: req.browserContext,
      browserContexts: req.browserContexts,
      disableExternalSearch: req.disableExternalSearch,
      requireOfficial: req.requireOfficial,
      depth: req.depth,
      scope: req.scope,
      allowedDomains: req.allowedDomains,
    });

    if (!req.allowRefinement || req.disableExternalSearch) {
      return baseResult;
    }

    // Bounded refinement if uncertainty or contradictions detected
    const session = this.getSession(baseResult.sessionId);
    if (!session || (!baseResult.hasUncertainty && baseResult.contradictions.length === 0)) {
      return baseResult;
    }

    const effectiveMaxSources = session.queryPlan.maxSources ?? req.maxSources ?? 5;
    const effectiveRequireOfficial = Boolean(
      req.requireOfficial || session.queryPlan.scope === "official_only"
    );
    const effectiveAllowedDomains = session.queryPlan.allowedDomains;
    const queryKeywords = this._extractQueryKeywords(session.query);
    const projectVersion = this._resolveProjectVersion(
      req.projectVersion,
      session.projectContext,
      session.query
    );

    const unverified = session.claims
      .filter((c) => c.verificationStatus === "INSUFFICIENT_EVIDENCE" || c.verificationStatus === "UNVERIFIED")
      .map((c) => c.claim);

    if (unverified.length > 0 && session.sources.length < effectiveMaxSources) {
      const refinedPlan = researchQueryPlanner.refinePlan(session.queryPlan, unverified, 1, 3);
      session.queryPlan = refinedPlan;
      // In refinement, execute bounded targeted searches within remaining budget
      for (const step of refinedPlan.refinements.slice(0, 3)) {
        const remaining = effectiveMaxSources - session.sources.length;
        if (remaining <= 0) break;
        try {
          const refinedSources = await multiSourceSearchEngine.search(
            { ...refinedPlan, primaryQuery: step.refinedQuery },
            Math.min(2, remaining),
            {
              projectVersion,
              queryKeywords,
              excludeUrls: session.sources.map((s) => s.url),
              requireOfficial: effectiveRequireOfficial,
              allowedDomains: effectiveAllowedDomains,
            }
          );
          for (const s of refinedSources) {
            if (session.sources.length >= effectiveMaxSources) break;
            if (!session.sources.some((existing) => existing.url === s.url)) {
              session.sources.push(s);
              const claims = this._extractMultiSectionClaims(s, req.question);
              session.claims.push(...claims);
            }
          }
        } catch {
          // Bounded tolerance for refinement errors
        }
      }

      // Re-run pipeline on combined evidence
      duplicateSourceDetector.detectDuplicates(session.sources);
      let processed = crossCheckEngine.crossCheck(session.claims);
      processed = crossCheckEngine.deduplicate(processed);
      session.claims = processed;
      session.contradictions = contradictionDetector.detect(session.claims);
      session.claims = epistemicVerifier.verifyAll(session.claims, session.sources, session.contradictions);

      const reSynthesized = researchSynthesisEngine.synthesize({
        sessionId: baseResult.sessionId,
        query: session.query,
        claims: session.claims,
        contradictions: session.contradictions,
        sources: session.sources,
        projectContext: session.projectContext,
        duplicateClusters: duplicateSourceDetector.detectDuplicates(session.sources).clusters,
      });

      reSynthesized.researchPlan = baseResult.researchPlan;
      if (session.changedSources?.length) {
        reSynthesized.changedSources = session.changedSources;
      }

      reSynthesized.citations && (session.citations = reSynthesized.citations);
      session.completedAt = Date.now();
      this._sessionsMap.set(baseResult.sessionId, session);
      _sessions.set(baseResult.sessionId, session);
      this._latestSessionId = baseResult.sessionId;
      this._persistSessions();
      return reSynthesized;
    }

    return baseResult;
  }

  /**
   * Compare documentation against project implementation.
   */
  public async compare(req: ResearchCompareRequest): Promise<ComparisonReport> {
    const sessionId = crypto.randomUUID();
    const sanitizedUrl = multiAgentContextManager.sanitizeUntrustedInput(req.documentationUrl);

    // Run a research query on the doc URL
    const result = await this.query({
      question: `Documentation requirements from ${sanitizedUrl} for ${req.focusArea || "implementation"}`,
      projectPath: req.projectPath,
      maxSources: 3,
    });

    // Run documentation comparison
    const session = this._sessionsMap.get(result.sessionId) || _sessions.get(result.sessionId);
    const report = await documentationComparator.compare(
      session?.sources || [],
      session?.claims || [],
      req.projectPath,
      req.focusArea
    );

    // Attach comparison report to result
    result.comparisonReport = report;

    return report;
  }

  /**
   * Research from browser context — user has a page open and wants analysis.
   */
  public async fromBrowserContext(
    req: ResearchBrowserContextRequest
  ): Promise<SynthesizedResearchResult> {
    return this.query({
      question: req.question || `Analyze: ${req.browserContext.pageTitle}`,
      browserContext: req.browserContext,
      projectPath: req.projectPath,
    });
  }

  /**
   * Get active or persisted session status.
   */
  public getSession(sessionId: string): ResearchSession | undefined {
    this._ensureLoaded();
    return this._sessionsMap.get(sessionId) || _sessions.get(sessionId);
  }

  /**
   * Get all claims for a session.
   */
  public getClaims(sessionId: string) {
    this._ensureLoaded();
    return (this._sessionsMap.get(sessionId) || _sessions.get(sessionId))?.claims || [];
  }

  /**
   * Get citations for a specific session (or latest session on this coordinator).
   */
  public getCitations(sessionId?: string) {
    this._ensureLoaded();
    const targetId = sessionId || this._latestSessionId;
    if (!targetId) return [];
    const session = this._sessionsMap.get(targetId) || _sessions.get(targetId);
    return session?.citations || [];
  }

  /**
   * Reset the coordinator and clear active & persisted test sessions.
   */
  public reset(): void {
    this._sessionsMap.clear();
    _sessions.clear();
    this._latestSessionId = null;
    this._loadedFromDisk = true;
    citationManager.reset();
    try {
      if (fs.existsSync(this._sessionsFilePath)) {
        fs.unlinkSync(this._sessionsFilePath);
      }
    } catch {
      // Best-effort cleanup
    }
  }

  /**
   * Get all session summaries (newest first).
   */
  public getAllSessions(): ResearchSession[] {
    this._ensureLoaded();
    return [...this._sessionsMap.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  /**
   * Detect latest known sources matching a canonical URL across persisted sessions.
   */
  public findLatestSourceByUrl(url: string): ResearchSource | undefined {
    this._ensureLoaded();
    const target = url.trim().toLowerCase().replace(/\/+$/, "");
    for (const s of this.getAllSessions()) {
      for (const src of s.sources || []) {
        const canonical = (src.reliability?.canonicalUrl || src.url).trim().toLowerCase().replace(/\/+$/, "");
        const direct = src.url.trim().toLowerCase().replace(/\/+$/, "");
        if (canonical === target || direct === target) {
          return src;
        }
      }
    }
    return undefined;
  }

  private _detectChangedSources(currentSources: ResearchSource[]): ChangedSourceRecord[] {
    const changes: ChangedSourceRecord[] = [];
    const seenKeys = new Set<string>();
    const priorSessions = this.getAllSessions();

    for (const curr of currentSources) {
      const canonical = (curr.reliability?.canonicalUrl || curr.url).trim().toLowerCase().replace(/\/+$/, "");
      if (!canonical || seenKeys.has(canonical)) continue;

      for (const prior of priorSessions) {
        const prev = (prior.sources || []).find((s) => {
          const prevCanon = (s.reliability?.canonicalUrl || s.url).trim().toLowerCase().replace(/\/+$/, "");
          const prevDirect = s.url.trim().toLowerCase().replace(/\/+$/, "");
          return prevCanon === canonical || prevDirect === canonical;
        });
        if (!prev) continue;

        const hashChanged = Boolean(prev.contentHash && curr.contentHash && prev.contentHash !== curr.contentHash);
        const versionChanged = Boolean(
          prev.detectedVersion && curr.detectedVersion && prev.detectedVersion !== curr.detectedVersion,
        );
        const updatedChanged = Boolean(
          prev.lastUpdatedAt && curr.lastUpdatedAt && prev.lastUpdatedAt !== curr.lastUpdatedAt,
        );

        if (hashChanged || versionChanged || updatedChanged) {
          seenKeys.add(canonical);
          changes.push({
            url: curr.url,
            canonicalUrl: curr.reliability?.canonicalUrl || curr.url,
            title: curr.title,
            ...(prev.contentHash ? { previousHash: prev.contentHash } : {}),
            ...(curr.contentHash ? { currentHash: curr.contentHash } : {}),
            ...(prev.detectedVersion ? { previousVersion: prev.detectedVersion } : {}),
            ...(curr.detectedVersion ? { currentVersion: curr.detectedVersion } : {}),
            ...(prev.lastUpdatedAt ? { previousUpdatedAt: prev.lastUpdatedAt } : {}),
            ...(curr.lastUpdatedAt ? { currentUpdatedAt: curr.lastUpdatedAt } : {}),
            detectedAt: new Date().toISOString(),
          });
        }
        break; // Compare against newest previous capture only
      }
    }
    return changes;
  }

  private _ensureLoaded(): void {
    if (this._loadedFromDisk) return;
    this._loadedFromDisk = true;
    try {
      if (!fs.existsSync(this._sessionsFilePath)) return;
      const raw = fs.readFileSync(this._sessionsFilePath, "utf-8");
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (const s of parsed) {
        if (s && typeof s.sessionId === "string") {
          this._sessionsMap.set(s.sessionId, s);
          if (this._sessionsFilePath === dataFile("research_sessions.json")) {
            _sessions.set(s.sessionId, s);
          }
          if (!this._latestSessionId || s.startedAt > (this._sessionsMap.get(this._latestSessionId)?.startedAt ?? 0)) {
            this._latestSessionId = s.sessionId;
          }
        }
      }
    } catch {
      // Non-fatal: corrupt or missing persisted session cache ignored safely
    }
  }

  private _persistSessions(): void {
    try {
      const dir = path.dirname(this._sessionsFilePath);
      fs.mkdirSync(dir, { recursive: true });
      const sessionsToSave = [...this._sessionsMap.values()]
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, MAX_PERSISTED_SESSIONS)
        .map((s) => {
          const compact: ResearchSession = {
            ...s,
            sources: (s.sources || []).map((src) => ({
              ...src,
              sanitizedContent: (src.sanitizedContent || "").slice(0, 6000),
            })),
            // Drop bulky code context from persisted file
            projectContext: s.projectContext
              ? {
                  projectName: s.projectContext.projectName,
                  projectPath: s.projectContext.projectPath,
                  relevantFiles: [],
                }
              : undefined,
          };
          return outputDataFirewall.sanitizeResult(compact, {
            toolName: "research_session_persistence",
          }).sanitized;
        });

      const tmpPath = `${this._sessionsFilePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(sessionsToSave, null, 2), "utf-8");
      fs.renameSync(tmpPath, this._sessionsFilePath);
    } catch {
      // Non-fatal disk persistence fallback
    }
  }

  // ---------------------------------------------------------------------------
  // Private Extraction & Scoring Helpers
  // ---------------------------------------------------------------------------

  private _extractQueryKeywords(question: string): string[] {
    const stopWords = new Set([
      "the", "and", "for", "with", "from", "how", "does", "what",
      "why", "when", "where", "that", "this", "into", "about", "what",
    ]);
    return [
      ...new Set(
        question
          .toLowerCase()
          .replace(/[^a-z0-9._\-\s]/g, " ")
          .split(/\s+/)
          .filter((w) => w.length > 2 && !stopWords.has(w))
      ),
    ];
  }

  private _resolveProjectVersion(
    explicitVersion: string | undefined,
    projectContext: import("./AdvancedResearchTypes.ts").ProjectResearchContext | undefined,
    question: string
  ): string | undefined {
    if (explicitVersion && explicitVersion.trim()) {
      return explicitVersion.trim();
    }
    const pkg = projectContext?.packageJson as Record<string, any> | undefined;
    if (!pkg) return undefined;

    const lowerQ = question.toLowerCase();
    const depMaps = [
      (pkg.dependencies || {}) as Record<string, string>,
      (pkg.devDependencies || {}) as Record<string, string>,
    ];
    for (const deps of depMaps) {
      for (const [depName, depVer] of Object.entries(deps)) {
        const shortName = depName.replace(/^@[^/]+\//, "").toLowerCase();
        if (shortName.length > 2 && lowerQ.includes(shortName) && typeof depVer === "string") {
          return depVer;
        }
      }
    }

    return typeof pkg.version === "string" ? pkg.version : undefined;
  }

  private _extractMultiSectionClaims(
    source: import("./AdvancedResearchTypes.ts").ResearchSource,
    question: string,
    preExtracted: import("./AdvancedResearchTypes.ts").ResearchClaim[] = []
  ): import("./AdvancedResearchTypes.ts").ResearchClaim[] {
    const sections = evidenceNormalizer.extractRelevantSections(source.sanitizedContent, question, {
      maxSections: 4,
      maxTotalLength: 10_000,
      sectionWindow: 2500,
      url: source.url,
    });

    const combinedClaims = [...preExtracted];
    const seen = new Set(combinedClaims.map((c) => c.claim.toLowerCase()));

    for (const sectionText of sections) {
      const sectionSource = { ...source, sanitizedContent: sectionText };
      const extracted = researchClaimExtractor.extract(sectionSource, question);
      for (const c of extracted) {
        const key = c.claim.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          combinedClaims.push(c);
        }
      }
      if (combinedClaims.length >= 20) break;
    }

    const filtered = researchClaimExtractor.filterByRelevance(combinedClaims, question);
    return filtered.length > 0 ? filtered : combinedClaims.slice(0, 6);
  }
}

export const advancedResearchCoordinator = new AdvancedResearchCoordinator();
