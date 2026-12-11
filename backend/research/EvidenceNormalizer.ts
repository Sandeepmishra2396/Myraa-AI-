/**
 * MYRAA — Step 8: Advanced Browser Research Agent
 * EvidenceNormalizer
 *
 * Normalizes evidence text before claim extraction:
 *   - Collapses excessive whitespace
 *   - Removes non-printable characters
 *   - Strips HTML remnants that survived basic stripping
 *   - Normalizes Unicode (smart quotes, dashes, etc.)
 *   - Trims to reasonable length
 *
 * This runs AFTER security sanitization, not instead of it.
 */

import { documentExtractor } from "./browser/DocumentExtractor.ts";

export class EvidenceNormalizer {
  /**
   * Normalize raw evidence text for consistent claim extraction.
   */
  public normalize(raw: string): string {
    if (!raw || typeof raw !== "string") return "";

    return raw
      // Remove HTML entities that survived stripping
      .replace(/&[a-z]{2,6};/gi, " ")
      .replace(/&#\d+;/g, " ")
      // Remove zero-width and non-printable characters
      .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200D\uFEFF]/g, "")
      // Normalize smart quotes
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      // Normalize dashes
      .replace(/[\u2013\u2014\u2015]/g, "-")
      // Collapse whitespace
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  /**
   * Extract multiple high-relevance, non-overlapping sections across an entire document
   * so claims in later sections are never lost to single-window truncation.
   */
  public extractRelevantSections(
    text: string,
    topic: string,
    opts?: {
      maxTotalLength?: number;
      maxSections?: number;
      sectionWindow?: number;
      url?: string;
    }
  ): string[] {
    const normalized = this.normalize(text);
    if (!normalized) return [];

    const maxTotalLength = Math.max(400, opts?.maxTotalLength ?? 10_000);
    const maxSections = Math.max(1, opts?.maxSections ?? 4);
    const sectionWindow = Math.max(300, opts?.sectionWindow ?? 2200);

    if (normalized.length <= sectionWindow) {
      return [normalized.slice(0, maxTotalLength)];
    }

    const topicWords = topic
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 2);

    const signalRe = /\b(recommend|should|must|require|support|deprecated|breaking|default|version|api|timeout|port)\b/i;

    const candidates: Array<{ index: number; text: string; score: number }> = [];

    // 1. Prefer structural sections from DocumentExtractor when headings/markdown exist
    const looksStructured = /^(?:#{1,6}\s+|\s*<h[1-3])/im.test(text);
    if (looksStructured) {
      try {
        const doc = documentExtractor.extract(text, opts?.url || "https://document.internal");
        if (doc.sections.length > 1) {
          doc.sections.forEach((sec, idx) => {
            const combined = this.normalize(
              sec.heading && sec.heading !== "Overview"
                ? `${sec.heading}: ${sec.content}`
                : sec.content
            );
            if (!combined || combined.length < 40) return;
            const snippet = combined.slice(0, sectionWindow);
            const lower = snippet.toLowerCase();
            const kwScore = topicWords.reduce((acc, w) => acc + (lower.includes(w) ? 3 : 0), 0);
            const sigScore = signalRe.test(lower) ? 1.5 : 0;
            candidates.push({
              index: idx,
              text: snippet,
              score: kwScore + sigScore + Math.min(1, snippet.length / sectionWindow),
            });
          });
        }
      } catch {
        // Fall through to paragraph/sliding window chunking
      }
    }

    // 2. General paragraph / sentence-aware non-overlapping section partitioning across whole text
    if (candidates.length === 0) {
      let cursor = 0;
      let chunkIdx = 0;
      while (cursor < normalized.length) {
        let end = Math.min(normalized.length, cursor + sectionWindow);
        if (end < normalized.length) {
          const boundary = Math.max(
            normalized.lastIndexOf("\n\n", end),
            normalized.lastIndexOf(". ", end)
          );
          if (boundary > cursor + Math.floor(sectionWindow * 0.5)) {
            end = boundary + 1;
          }
        }
        const chunk = normalized.slice(cursor, end).trim();
        if (chunk.length > 0) {
          const lower = chunk.toLowerCase();
          const kwScore = topicWords.reduce(
            (acc, w) => acc + Math.min(3, lower.split(w).length - 1) * 2,
            0
          );
          const sigScore = signalRe.test(lower) ? 1.5 : 0;
          const posBias = chunkIdx === 0 ? 0.5 : 0;
          candidates.push({
            index: chunkIdx,
            text: chunk,
            score: kwScore + sigScore + posBias,
          });
          chunkIdx++;
        }
        if (end <= cursor) break;
        cursor = end;
      }
    }

    if (candidates.length === 0) {
      return [normalized.slice(0, maxTotalLength)];
    }

    // Select top-K distinct sections, then restore document reading order
    const selected = [...candidates]
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, maxSections)
      .sort((a, b) => a.index - b.index);

    const out: string[] = [];
    let usedChars = 0;
    for (const sec of selected) {
      if (usedChars >= maxTotalLength) break;
      const remaining = maxTotalLength - usedChars;
      const sliced = sec.text.length > remaining ? sec.text.slice(0, remaining) : sec.text;
      if (sliced.trim().length > 0) {
        out.push(sliced.trim());
        usedChars += sliced.length;
      }
    }

    return out;
  }

  /**
   * Extract relevant content across a long evidence text given a search topic.
   * Preserves small single-window bounds (<= 800 chars) and uses multi-section coverage for larger budgets.
   */
  public extractRelevantPortion(text: string, topic: string, maxLength = 3000): string {
    const normalized = this.normalize(text);
    if (normalized.length <= maxLength) return normalized;

    if (maxLength <= 800) {
      const topicWords = topic.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
      const windowSize = maxLength;
      let bestStart = 0;
      let bestScore = 0;

      for (let i = 0; i < normalized.length - windowSize; i += 200) {
        const window = normalized.slice(i, i + windowSize).toLowerCase();
        const score = topicWords.reduce((acc, w) => acc + (window.split(w).length - 1), 0);
        if (score > bestScore) {
          bestScore = score;
          bestStart = i;
        }
      }

      return normalized.slice(bestStart, bestStart + maxLength) + "…";
    }

    const sections = this.extractRelevantSections(text, topic, {
      maxTotalLength: Math.max(300, maxLength - 20),
      maxSections: 4,
      sectionWindow: Math.max(600, Math.floor(maxLength / 3)),
    });
    const combined = sections.join("\n\n");
    return combined.length <= maxLength ? combined : combined.slice(0, maxLength) + "…";
  }
}

export const evidenceNormalizer = new EvidenceNormalizer();
