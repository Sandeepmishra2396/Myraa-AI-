/**
 * MYRAA — Phase 22 / Phase 15.3: Multi-Agent Brain
 * ResearcherAgent
 *
 * Responsibilities:
 *   - Gather technical documentation, knowledge, and best practices via
 *     AdvancedResearchCoordinator and KnowledgeManager (no hardcoded responses).
 *   - Treat all external content as UNTRUSTED input (ContentSanitizer + DLP redaction).
 *   - Return sourced findings with honest confidence scoring.
 *   - INVARIANT: Researcher NEVER executes state-changing actions or modifies system files!
 */

import type { AgentResult, AgentRole } from "../MultiAgentTypes.ts";

type ConfidenceLevel = AgentResult<any>["confidence"];
import { multiAgentContextManager } from "../MultiAgentContextManager.ts";
import { advancedResearchCoordinator } from "../../research/AdvancedResearchCoordinator.ts";
import { knowledgeManager } from "../../knowledge/KnowledgeManager.ts";
import { contentSanitizer } from "../../security/ContentSanitizer.ts";
import { outputDataFirewall } from "../../security/OutputDataFirewall.ts";
import { emergencyStopCoordinator } from "../../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../security/SecurityPolicyEngine.ts";

export interface ResearchFindings {
  topic: string;
  summary: string;
  sources: string[];
  recommendations: string[];
  untrustedExternalInputFiltered: boolean;
}

const DEFAULT_RESEARCH_TIMEOUT_MS = 3500;

export class ResearcherAgent {
  public readonly role: AgentRole = "researcher";

  /**
   * Conducts read-only research on the given topic via KnowledgeManager and AdvancedResearchCoordinator.
   */
  public async research(
    query: string,
    context: Record<string, unknown> = {},
    now = Date.now()
  ): Promise<AgentResult<ResearchFindings>> {
    const scoped = multiAgentContextManager.prepareScopedContext("researcher", {
      ...context,
      query,
    });

    const sanitizedQuery = multiAgentContextManager.sanitizeUntrustedInput(query).trim();
    const taskId = `res_${now}_${Math.random().toString(36).slice(2, 7)}`;

    if (emergencyStopCoordinator.isActive()) {
      return this._buildResult({
        taskId,
        now,
        scoped,
        topic: sanitizedQuery,
        summary: "Research aborted: Emergency Stop is active.",
        sources: [],
        recommendations: [],
        evidence: ["EMERGENCY_STOP_ACTIVE: External and internal research blocked."],
        confidence: "LOW",
        confidenceScore: 0.0,
        status: "FAILED",
      });
    }

    const timeoutMs =
      typeof context.timeoutMs === "number" && context.timeoutMs > 0
        ? context.timeoutMs
        : DEFAULT_RESEARCH_TIMEOUT_MS;
    const maxSources =
      typeof context.maxSources === "number" && context.maxSources > 0
        ? Math.min(context.maxSources, 5)
        : 3;
    const projectPath = typeof context.projectPath === "string" ? context.projectPath : undefined;
    const projectVersion = typeof context.projectVersion === "string" ? context.projectVersion : undefined;
    const isLockdown = securityPolicyEngine.getMode() === "LOCKDOWN";
    const allowWeb = context.useWebResearch !== false && !isLockdown;

    const sourceUrls = new Set<string>();
    const recommendations: string[] = [];
    const evidence: string[] = [];
    const summaryParts: string[] = [];
    let bestConfidence: ConfidenceLevel = "LOW";
    let bestConfidenceScore = 0.2;

    // 1. Local knowledge base query (read-only)
    try {
      const kb = await knowledgeManager.queryKnowledge(sanitizedQuery, { limit: 4 });
      if (kb.matches.length > 0) {
        for (const match of kb.matches) {
          const ref = match.url || match.title;
          if (ref) sourceUrls.add(this._sanitizeString(ref, "knowledge_ref"));
          const snippet = this._sanitizeString(match.text.slice(0, 220), "knowledge_snippet");
          if (snippet) {
            recommendations.push(snippet);
            evidence.push(`KnowledgeBase [${match.title}]: ${snippet}`);
          }
        }
        summaryParts.push(this._sanitizeString(kb.summary, "knowledge_summary"));
        bestConfidence = "MEDIUM";
        bestConfidenceScore = Math.max(bestConfidenceScore, 0.65);
      }
    } catch {
      // Non-fatal: continue to multi-source research
    }

    // 2. Multi-source epistemic web/doc research via AdvancedResearchCoordinator (timeout-bounded)
    let gotExternalClaims = false;
    if (allowWeb && sanitizedQuery) {
      const coordRes = await this._withTimeout(
        advancedResearchCoordinator.query({
          question: sanitizedQuery,
          maxSources,
          projectPath,
          projectVersion,
        }),
        timeoutMs
      );

      if (coordRes) {
        for (const cit of coordRes.citations || []) {
          if (cit.sourceUrl) {
            sourceUrls.add(cit.sourceUrl);
            const dateNote = cit.publishedAt ? ` (published ${cit.publishedAt})` : "";
            evidence.push(
              this._sanitizeString(
                `[${cit.sourceType}] ${cit.sourceTitle} (${cit.sourceUrl})${dateNote}: ${cit.evidence || cit.claim}`,
                "coordinator_citation"
              )
            );
          }
        }

        for (const kf of coordRes.keyFindings || []) {
          const findingText = this._sanitizeString(kf.finding, "key_finding");
          if (findingText && !recommendations.includes(findingText)) {
            recommendations.push(findingText);
          }
        }

        const topVerified = [
          ...(coordRes.epistemicSummary?.verifiedConclusions || []),
          ...(coordRes.epistemicSummary?.facts || []),
        ];
        for (const c of topVerified.slice(0, 5)) {
          const claimText = this._sanitizeString(c.claim, "verified_claim");
          if (claimText && !recommendations.includes(claimText)) {
            recommendations.push(claimText);
          }
        }

        if ((coordRes.citations?.length || 0) > 0 || (coordRes.keyFindings?.length || 0) > 0) {
          gotExternalClaims = true;
          summaryParts.unshift(this._sanitizeString(coordRes.answer, "coordinator_answer"));
          bestConfidence = coordRes.confidence;
          bestConfidenceScore = Math.max(bestConfidenceScore, coordRes.confidenceScore || 0);
        }
      }

      // 3. Fallback to KnowledgeManager.researchWeb when full-page coordinator yielded 0 sources
      if (!gotExternalClaims) {
        const webRes = await this._withTimeout(
          knowledgeManager.researchWeb(sanitizedQuery, {
            maxResults: maxSources,
            fetchTopContent: false,
          }),
          Math.max(1500, Math.floor(timeoutMs * 0.75))
        );

        if (webRes && webRes.results.length > 0) {
          for (const r of webRes.results) {
            if (r.url) sourceUrls.add(r.url);
            const cleanSnippet = this._sanitizeString(r.snippet || r.title, "web_snippet");
            if (cleanSnippet) {
              recommendations.push(cleanSnippet);
              evidence.push(`WebSearch (${r.url}): ${cleanSnippet}`);
            }
          }
          summaryParts.unshift(this._sanitizeString(webRes.summary, "web_summary"));
          if (bestConfidenceScore < 0.55) {
            bestConfidence = "MEDIUM";
            bestConfidenceScore = 0.55;
          }
        }
      }
    }

    const sources = [...sourceUrls];
    const cleanRecommendations = [...new Set(recommendations)].slice(0, 8);

    if (sources.length === 0) {
      return this._buildResult({
        taskId,
        now,
        scoped,
        topic: sanitizedQuery,
        summary: `No verified external or knowledge-base sources could be retrieved for '${sanitizedQuery}'.`,
        sources: [],
        recommendations: ["Retry research when matching sources or network connectivity are available."],
        evidence: ["No verified sources matched the query."],
        confidence: "LOW",
        confidenceScore: 0.2,
        status: "SUCCESS",
      });
    }

    if (cleanRecommendations.length === 0) {
      cleanRecommendations.push(`Review verified sources collected for '${sanitizedQuery}'.`);
    }

    const combinedSummary = this._sanitizeString(
      summaryParts.filter(Boolean).join("\n\n").slice(0, 3000),
      "final_summary"
    );

    return this._buildResult({
      taskId,
      now,
      scoped,
      topic: sanitizedQuery,
      summary: combinedSummary,
      sources,
      recommendations: cleanRecommendations,
      evidence: evidence.length > 0 ? evidence : sources.map((s) => `Validated source: ${s}`),
      confidence: bestConfidence,
      confidenceScore: Math.max(0, Math.min(1, bestConfidenceScore)),
      status: "SUCCESS",
    });
  }

  private _sanitizeString(text: string, identifier: string): string {
    if (!text) return "";
    const defanged = contentSanitizer.scanForPromptInjection(text, {
      source: "researcher_agent",
      identifier,
    }).sanitizedText;
    const dlpClean = outputDataFirewall.sanitizeResult(defanged, {
      toolName: "researcher_agent",
    });
    return multiAgentContextManager.sanitizeUntrustedInput(String(dlpClean ?? "")).trim();
  }

  private async _withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race<T | null>([
        promise.catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private _buildResult(opts: {
    taskId: string;
    now: number;
    scoped: Record<string, unknown>;
    topic: string;
    summary: string;
    sources: string[];
    recommendations: string[];
    evidence: string[];
    confidence: ConfidenceLevel;
    confidenceScore: number;
    status: "SUCCESS" | "FAILED";
  }): AgentResult<ResearchFindings> {
    const findings: ResearchFindings = {
      topic: opts.topic,
      summary: opts.summary,
      sources: opts.sources,
      recommendations: opts.recommendations,
      untrustedExternalInputFiltered: true,
    };

    return {
      agentId: "researcher",
      taskId: opts.taskId,
      timestamp: opts.now,
      inputContext: opts.scoped,
      objective: `Research and synthesize information for '${opts.topic}'`,
      result: findings,
      evidence: opts.evidence,
      confidence: opts.confidence,
      confidenceScore: opts.confidenceScore,
      riskLevel: "LOW",
      proposedActions: [],
      dependencies: [],
      status: opts.status,
      provenance: {
        agent: "ResearcherAgent",
        version: "15.3.0",
        sourcesUsed: opts.sources,
        timestamp: opts.now,
      },
    };
  }
}

export const researcherAgent = new ResearcherAgent();
