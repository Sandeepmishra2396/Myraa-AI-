/**
 * MYRAA — Step 8: Advanced Browser Research Agent
 * ResearchClaimExtractor
 *
 * Extracts structured ResearchClaims from sanitized source content.
 * Each claim is:
 *   - A single verifiable statement
 *   - Linked to its source (id, url, type)
 *   - Scored with confidence based on source reliability
 *   - Security-validated before storage
 *
 * INVARIANT: No raw webpage text is stored — only structured claims.
 */

import crypto from "crypto";
import type {
  ResearchClaim,
  ResearchSource,
} from "./AdvancedResearchTypes.ts";
import { researchSecurityGate } from "./ResearchSecurityGate.ts";

// Sentence splitter with basic NLP heuristics preserving paragraph/newline boundaries
function splitIntoSentences(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/([.!?])\s+(?=[A-Z0-9"'(])/g, "$1\n")
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s.length > 20 && s.length < 1500); // Reasonable claim length
}

// Patterns that indicate a claim is actionable/verifiable
const CLAIM_SIGNAL_PATTERNS: RegExp[] = [
  /\brecommend(s|ed)?\b/i,
  /\bshould\b/i,
  /\bmust\b/i,
  /\brequire(s|d)?\b/i,
  /\bsupport(s|ed)?\b/i,
  /\bnot\s+support(ed)?\b/i,
  /\bonly\s+(works?|available)\b/i,
  /\bdeprecated?\b/i,
  /\bbreaking\s+change\b/i,
  /\bnew\s+in\s+version\b/i,
  /\bimplementation\b/i,
  /\bexample\b/i,
  /\busage\b/i,
  /\bapi\s+(returns?|takes?|accepts?|expects?)\b/i,
  /\b(defaults?\s+to|introduced\s+in|removed\s+in|enforces?|limits?|uses?|provides?|enables?|allows?|returns?|throws?)\b/i,
];

// Version extraction pattern
const VERSION_PATTERN = /(?:v|version\s*)(\d+\.\d+(?:\.\d+)?)/i;

export class ResearchClaimExtractor {
  /**
   * Extract structured claims from a sanitized research source.
   * Preserves source publication timestamps and separates concise claim summaries
   * from verbatim multi-sentence source evidence excerpts.
   */
  public extract(source: ResearchSource, topic: string): ResearchClaim[] {
    const claims: ResearchClaim[] = [];
    const content = source.sanitizedContent;

    if (!content || content.length < 100) return claims;

    const sentences = splitIntoSentences(content);
    const seenClaims = new Set<string>();
    const sourcePublishedAt = source.publishedAt || source.reliability?.publishedAt;
    const sourceLastUpdatedAt = source.lastUpdatedAt || source.reliability?.lastUpdatedAt;
    const sourceAuthor = source.author || source.reliability?.author;

    for (let i = 0; i < sentences.length; i++) {
      const sentence = sentences[i];
      const isSignificant = CLAIM_SIGNAL_PATTERNS.some((p) => p.test(sentence));
      if (!isSignificant) continue;

      // 1. Validate raw matched sentence
      const { valid, sanitizedClaim: sanitizedSentence } = researchSecurityGate.validateClaim(sentence);
      if (!valid) continue;

      // 2. Build concise claim summary distinct from full verbatim context passage
      const claimSummary = this._summarizeClaim(sanitizedSentence);
      const summaryCheck = researchSecurityGate.validateClaim(claimSummary);
      if (!summaryCheck.valid || !summaryCheck.sanitizedClaim) continue;

      const finalClaim = summaryCheck.sanitizedClaim;
      const dedupeKey = finalClaim.toLowerCase();
      if (seenClaims.has(dedupeKey)) continue;
      seenClaims.add(dedupeKey);

      // 3. Build actual verbatim source evidence excerpt (surrounding passage in source.sanitizedContent)
      const verbatimEvidence = this._extractVerbatimEvidence(sentences, i, sanitizedSentence);

      // 4. Extract version mention
      const versionMatch =
        sanitizedSentence.match(VERSION_PATTERN) || source.detectedVersion?.match(/(\d+\.\d+(?:\.\d+)?)/);
      const version = versionMatch ? versionMatch[1] : source.detectedVersion;

      // Confidence is based on source reliability + specificity
      const confidence = Math.min(
        1.0,
        source.reliability.composite * 0.7 + source.reliability.specificity * 0.3
      );

      const claim: ResearchClaim = {
        id: crypto.randomUUID(),
        claim: finalClaim,
        evidence: verbatimEvidence,
        sourceId: source.id,
        sourceUrl: source.url,
        sourceTitle: source.title,
        sourceType: source.type,
        reliability: source.reliability,
        confidence,
        version,
        publishedAt: sourcePublishedAt,
        ...(sourceLastUpdatedAt ? { lastUpdatedAt: sourceLastUpdatedAt } : {}),
        ...(sourceAuthor ? { author: sourceAuthor } : {}),
        extractedAt: Date.now(),
        supports: [],
        contradicts: [],
      };

      claims.push(claim);

      // Cap at 20 claims per source to prevent flooding
      if (claims.length >= 20) break;
    }

    return claims;
  }

  private _summarizeClaim(sentence: string): string {
    let summary = sentence
      .replace(/^(?:note that|importantly,|however,|for example,|in practice,|additionally,|moreover,|specifically,)\s+/i, "")
      .replace(/\s+\([^)]{12,}\)/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();

    if (summary.length > 220) {
      const clauseCut = summary.search(/[,;]\s+(?:and|while|which|whereas|because)\s+/i);
      if (clauseCut > 45 && clauseCut <= 220) {
        summary = summary.slice(0, clauseCut).trim();
        if (!/[.!?]$/.test(summary)) summary += ".";
      } else {
        summary = summary.slice(0, 217).trimEnd() + "...";
      }
    }

    return summary || sentence;
  }

  private _extractVerbatimEvidence(
    sentences: string[],
    index: number,
    fallbackSentence: string
  ): string {
    const snippetParts: string[] = [];
    if (index > 0 && sentences[index - 1].length <= 220) {
      snippetParts.push(sentences[index - 1]);
    }
    snippetParts.push(sentences[index]);
    if (snippetParts.join(" ").length < 280 && index + 1 < sentences.length) {
      snippetParts.push(sentences[index + 1]);
    }

    const rawExcerpt = snippetParts.join(" ").slice(0, 500).trim();
    const checked = researchSecurityGate.validateClaim(rawExcerpt);
    if (checked.valid && checked.sanitizedClaim) {
      return checked.sanitizedClaim;
    }
    return fallbackSentence;
  }

  /**
   * Filter claims to those most relevant to the research topic.
   */
  public filterByRelevance(claims: ResearchClaim[], topic: string): ResearchClaim[] {
    const topicWords = topic
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 3);

    return claims
      .map((c) => {
        const claimLower = c.claim.toLowerCase();
        const matchCount = topicWords.filter((w) => claimLower.includes(w)).length;
        return { claim: c, score: matchCount / Math.max(1, topicWords.length) };
      })
      .filter(({ score }) => score > 0.1)
      .sort((a, b) => b.score - a.score)
      .map(({ claim }) => claim);
  }
}

export const researchClaimExtractor = new ResearchClaimExtractor();
