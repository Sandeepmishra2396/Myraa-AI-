/**
 * MYRAA — MemoryConfidenceEngine (Phase 13.2)
 *
 * Evidence-based confidence assessment with documented, defensible scoring rules.
 *
 * Key design decisions:
 *   - A numeric confidenceScore (0.0–1.0) is ONLY assigned when sufficient evidence exists.
 *   - When evidence is insufficient, `confidenceScore` is left `undefined`; the coarse
 *     label (`low` / `medium` / `high`) from the memory record is preserved as-is.
 *   - Coarse confidence labels are NEVER automatically converted to numeric scores.
 *   - LLM-generated assessments are always treated as proposals, never as facts.
 *   - Contradictory evidence is preserved, not hidden behind a high score.
 *   - Each score component is documented so the basis is auditable.
 *
 * Scoring bands (documented):
 *   0.90–1.00  Authoritative  — user explicitly stated + tool or test verified + consistent
 *   0.75–0.89  High           — user confirmed OR multi-source consistent + no contradictions
 *   0.55–0.74  Moderate       — extracted from conversation OR single reliable source
 *   0.35–0.54  Low            — single unverified source, inferred, or conflicts present
 *   0.00–0.34  Minimal        — model inference without grounding, contradicted, or unknown
 */

import type { EnhancedMemory, MemoryVerificationStatus } from "./MemoryTypes.ts";

// ---------------------------------------------------------------------------
// Evidence interface — caller supplies available evidence; engine never fabricates
// ---------------------------------------------------------------------------

export interface MemoryConfidenceEvidence {
  /** Verification outcome already established by an authoritative path. */
  verificationStatus?: MemoryVerificationStatus;
  /** Whether the memory came directly from an explicit user statement (not inferred). */
  isDirectSource?: boolean;
  /** Whether multiple independent sources corroborate the same fact. */
  hasCorroboratingSource?: boolean;
  /** Whether contradictory evidence is known to exist. */
  hasContradiction?: boolean;
  /** Age of the memory in days (for freshness contribution). */
  ageDays?: number;
  /** Category staleness threshold in days (from FreshnessPolicy). */
  categoryStaleAfterDays?: number;
  /** Whether the information has been used/accessed recently and proved accurate. */
  hasPositiveUsageEvidence?: boolean;
}

// ---------------------------------------------------------------------------
// Assessment result
// ---------------------------------------------------------------------------

export interface ConfidenceAssessment {
  /**
   * Numeric score 0.0–1.0, or undefined when evidence is insufficient.
   * Never auto-converted from coarse labels.
   */
  score: number | undefined;
  /**
   * Coarse label matching the score band, or "unknown" when score is undefined.
   */
  band: "authoritative" | "high" | "moderate" | "low" | "minimal" | "unknown";
  /** Documented basis for the assigned score. Never fabricated. */
  basis: string;
  /** Whether the memory has contradicting evidence (preserved even when score is high). */
  hasContradiction: boolean;
  /** Whether evidence was insufficient to compute a score. */
  evidenceInsufficient: boolean;
  /**
   * Coarse label components used (not auto-converted; informational only for audit trail).
   */
  sourceCoarseLabel?: string;
}

// ---------------------------------------------------------------------------
// Scoring rules — each component documented
// ---------------------------------------------------------------------------

/**
 * Scoring weights. Each is additive; total is then clamped to [0.0, 1.0].
 *
 * Base score from verification status (anchor):
 *   test_verified   → 0.90
 *   tool_verified   → 0.85
 *   user_confirmed  → 0.80
 *   unverified      → 0.35 (starting point; needs corroboration)
 *   contradicted    → 0.10 (evidence directly contradicts)
 *   unknown         → 0.40 (default anchor when status missing)
 *
 * Modifiers (capped to prevent gaming):
 *   Direct source                +0.10
 *   Corroborating source         +0.05
 *   Contradiction present        -0.30 (caps the score regardless of other factors)
 *   Positive usage evidence      +0.03
 *   Freshness decay (linear)     -0 to -0.08 based on how close to stale threshold
 */

const VERIFICATION_BASE: Record<MemoryVerificationStatus, number> = {
  test_verified:  0.90,
  tool_verified:  0.85,
  user_confirmed: 0.80,
  unverified:     0.35,
  contradicted:   0.10,
};

function scoreBand(score: number): ConfidenceAssessment["band"] {
  if (score >= 0.90) return "authoritative";
  if (score >= 0.75) return "high";
  if (score >= 0.55) return "moderate";
  if (score >= 0.35) return "low";
  return "minimal";
}

// ---------------------------------------------------------------------------
// MemoryConfidenceEngine
// ---------------------------------------------------------------------------

export class MemoryConfidenceEngine {
  /**
   * Assess confidence for a memory using available evidence.
   *
   * Returns `score: undefined` when evidence is insufficient for a numeric assessment.
   * The coarse memory.confidence label is exposed via `sourceCoarseLabel` for audit only —
   * it is NEVER converted to a number.
   */
  assessConfidence(
    memory: EnhancedMemory,
    evidence?: MemoryConfidenceEvidence,
  ): ConfidenceAssessment {
    const hasContradiction = Boolean(
      evidence?.hasContradiction ||
      memory.verificationStatus === "contradicted" ||
      (Array.isArray(memory.relationships?.contradicts) && memory.relationships!.contradicts!.length > 0),
    );

    // If the memory already carries an explicitly set numeric confidenceScore, honour it.
    // The score was set intentionally; we just validate and annotate it.
    if (typeof memory.confidenceScore === "number") {
      const clampedExisting = Math.max(0, Math.min(1, memory.confidenceScore));
      const band = scoreBand(clampedExisting);
      return {
        score: clampedExisting,
        band,
        basis: memory.confidenceBasis || `Explicitly provided confidenceScore of ${clampedExisting.toFixed(2)}.`,
        hasContradiction,
        evidenceInsufficient: false,
        sourceCoarseLabel: memory.confidence,
      };
    }

    // No evidence object provided — cannot derive a defensible numeric score.
    if (!evidence || Object.keys(evidence).length === 0) {
      return {
        score: undefined,
        band: "unknown",
        basis:
          "No evidence supplied for numeric assessment. " +
          "Coarse confidence label preserved; numeric score left undefined.",
        hasContradiction,
        evidenceInsufficient: true,
        sourceCoarseLabel: memory.confidence,
      };
    }

    // Derive score from available evidence components.
    const basisParts: string[] = [];

    // 1. Anchor: verification status
    const verStatus = evidence.verificationStatus ?? memory.verificationStatus;
    let score: number;
    if (verStatus) {
      score = VERIFICATION_BASE[verStatus];
      basisParts.push(`Verification status '${verStatus}' → base ${score.toFixed(2)}`);
    } else {
      // No verification status — unknown anchor
      score = 0.40;
      basisParts.push("No verification status — using neutral anchor 0.40");
    }

    // 2. Direct source modifier
    if (evidence.isDirectSource === true) {
      score += 0.10;
      basisParts.push("+0.10 direct source");
    } else if (evidence.isDirectSource === false) {
      basisParts.push("+0.00 indirect/inferred source");
    }

    // 3. Corroborating source modifier
    if (evidence.hasCorroboratingSource === true) {
      score += 0.05;
      basisParts.push("+0.05 corroborating source");
    }

    // 4. Positive usage evidence (accuracy confirmed in practice)
    if (evidence.hasPositiveUsageEvidence === true) {
      score += 0.03;
      basisParts.push("+0.03 positive usage evidence");
    }

    // 5. Freshness decay — linear 0 to -0.08 based on how close to stale threshold
    if (evidence.ageDays !== undefined && evidence.categoryStaleAfterDays !== undefined && evidence.categoryStaleAfterDays > 0) {
      const fraction = Math.min(1.0, evidence.ageDays / evidence.categoryStaleAfterDays);
      const decay = -(fraction * 0.08);
      score += decay;
      basisParts.push(`${decay.toFixed(3)} freshness decay (${evidence.ageDays}d / ${evidence.categoryStaleAfterDays}d threshold)`);
    }

    // 6. Contradiction penalty — caps score and preserves the evidence
    if (hasContradiction) {
      const beforeContradiction = score;
      score = Math.min(score, 0.35);
      basisParts.push(`-${(beforeContradiction - score).toFixed(2)} contradiction penalty (score capped at 0.35)`);
    }

    // Clamp to [0, 1]
    score = Math.max(0, Math.min(1, score));

    // Minimum evidence check: if we only have an unknown anchor, the evidence is too thin
    if (!verStatus && evidence.isDirectSource === undefined && evidence.hasCorroboratingSource === undefined) {
      return {
        score: undefined,
        band: "unknown",
        basis:
          "Evidence insufficient for numeric assessment (no verification status, no source directness, no corroboration). " +
          "Coarse label preserved; numeric score left undefined.",
        hasContradiction,
        evidenceInsufficient: true,
        sourceCoarseLabel: memory.confidence,
      };
    }

    const band = scoreBand(score);
    return {
      score,
      band,
      basis: basisParts.join("; "),
      hasContradiction,
      evidenceInsufficient: false,
      sourceCoarseLabel: memory.confidence,
    };
  }

  /**
   * Determine whether an existing numeric confidenceScore is in-bounds and plausible.
   * Returns issues[] that callers may surface to the user.
   */
  validateScore(score: unknown): { valid: boolean; issues: string[] } {
    const issues: string[] = [];
    if (score === undefined || score === null) return { valid: true, issues: [] }; // undefined is valid
    if (typeof score !== "number") {
      issues.push(`confidenceScore must be a number, got ${typeof score}`);
      return { valid: false, issues };
    }
    if (Number.isNaN(score)) {
      issues.push("confidenceScore must not be NaN");
      return { valid: false, issues };
    }
    if (score < 0 || score > 1) {
      issues.push(`confidenceScore must be in [0.0, 1.0], got ${score}`);
      return { valid: false, issues };
    }
    return { valid: true, issues };
  }
}

/** Module-level singleton. */
export const memoryConfidenceEngine = new MemoryConfidenceEngine();
