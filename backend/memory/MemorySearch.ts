/**
 * MYRAA — MemorySearch (Phase 12.9 Unicode & Hybrid Semantic Upgrade)
 *
 * Pure synchronous lexical search (`searchMemories`) + async hybrid semantic &
 * lexical search (`searchMemoriesHybrid`) backed by EmbeddingEngine + MemoryVectorIndex.
 *
 * Additive scoring model (higher = more relevant):
 *   importance  high=3  medium=2  low=1
 *   confidence  high=3  medium=2  low=1
 *   recency     linear decay from 3→0 over 90 days (capped at 0)
 *   keyword     +1 per Unicode query token found in text+key+category (capped at 3)
 *   semantic    cosineSimilarity(queryVec, memVec) * semanticWeight (default 6, hybrid only)
 *
 * Security & Epistemology Invariants:
 *   - Supports English, Hindi (Devanagari), Hinglish, and mixed Unicode via NFKC + \p{L}\p{M}\p{N}.
 *   - Enforces owner, external, project, and sensitive-category access boundaries.
 *   - Semantic similarity increases recall without elevating inferred matches to verified facts.
 *   - Fixes BM-AUD-12 minConfidence lookup against CONFIDENCE_SCORE.
 */

import type {
  EnhancedMemory,
  Importance,
  Confidence,
  MemorySearchOptions,
  KnowledgeCategory,
  MemoryVerificationStatus,
} from "./MemoryTypes.ts";
import { resolveKnowledgeCategory } from "./MemoryTypes.ts";
import { MemoryStore } from "./MemoryStore.ts";
import { EmbeddingEngine } from "../knowledge/EmbeddingEngine.ts";
import type { EmbeddingMode } from "../knowledge/KnowledgeTypes.ts";
import type { MemoryVectorIndex } from "./MemoryVectorIndex.ts";
import { memoryConfidenceEngine } from "./MemoryConfidenceEngine.ts";
import { memoryFreshnessEngine } from "./MemoryFreshnessEngine.ts";

// ---------------------------------------------------------------------------
// Multilingual Unicode Tokenization Helpers
// ---------------------------------------------------------------------------

export const MULTILINGUAL_STOP_WORDS = new Set([
  // English function words (note: intentionally excludes domain nouns like "user")
  "a", "an", "the", "is", "am", "are", "was", "were", "in", "of", "to", "it",
  "at", "on", "as", "by", "or", "and", "for", "with", "that", "this", "from",
  // Hindi (Devanagari) function words
  "यह", "वह", "ये", "वे", "है", "हैं", "था", "थी", "थे", "हूँ", "हो", "को",
  "का", "की", "के", "में", "से", "पर", "और", "कि", "तो", "भी", "एक", "मैं",
  "मुझे", "मेरा", "मेरी", "मेरे", "क्या", "क्यों", "कब", "कहाँ", "कैसे", "लिए",
  // Hinglish function words
  "hai", "hain", "tha", "thi", "the", "ho", "ko", "ka", "ki", "ke", "mein",
  "me", "se", "par", "aur", "bhi", "ek", "kya", "ye", "woh", "mujhe", "mera",
  "meri", "mere", "liye", "karo", "kr",
]);

export const SHORT_DOMAIN_TOKENS = new Set([
  "ai", "ts", "js", "py", "go", "ui", "ux", "db", "ml", "dl", "os", "vr", "ar", "kg", "ws", "ci",
  "v1", "v2", "v3", "s3", "ip", "id",
]);

const SENSITIVE_MEMORY_CATEGORIES = new Set(["identity", "credentials", "behavior"]);
const MAX_MEMORY_SEARCH_LIMIT = 100;
const RECENCY_MAX_DAYS = 90;

export interface ExactQueryTerms {
  quotedPhrases: string[];
  technicalIdentifiers: string[];
  unquotedQuery: string;
}

/**
 * Extracts quoted exact phrases ("...") and intact technical identifiers
 * (snake_case, kebab-case, dot.paths, slash/paths, camelCase/PascalCase,
 * ALL_CAPS_CODES, alphanumeric versions like v2/v14.3.0) from a query.
 */
export function extractExactQueryTerms(query: string): ExactQueryTerms {
  if (!query || typeof query !== "string") {
    return { quotedPhrases: [], technicalIdentifiers: [], unquotedQuery: "" };
  }
  const normalized = query.normalize("NFKC").trim();
  const quotedPhrases: string[] = [];
  const quoteRegex = /"([^"]{2,})"|'([^']{2,})'/g;
  let qm: RegExpExecArray | null;
  while ((qm = quoteRegex.exec(normalized)) !== null) {
    const phrase = (qm[1] ?? qm[2] ?? "").trim().toLowerCase();
    if (phrase) quotedPhrases.push(phrase);
  }

  const unquotedQuery = normalized.replace(/["']/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  const rawChunks = normalized.replace(/["']/g, " ").split(/\s+/).filter(Boolean);
  const technicalIdentifiers: string[] = [];
  const seenIds = new Set<string>();

  for (const rawChunk of rawChunks) {
    const cleaned = rawChunk.replace(/^[([{,;:!?]+|[)\]},;:!?]+$/g, "");
    if (!cleaned || cleaned.length < 2) continue;

    const hasSeparator = /[_\-./\\:#]/.test(cleaned) || cleaned.includes("++");
    const isCamelOrPascal = /[a-z][A-Z]/.test(cleaned);
    const isAllCapsTech = /^[A-Z][A-Z0-9_]{2,}$/.test(cleaned);
    const isVersionOrCode = /^(?:v\d+(?:\.\d+)*|[a-z]+\d+[a-z0-9]*|\d{3,})$/i.test(cleaned);

    if (hasSeparator || isCamelOrPascal || isAllCapsTech || isVersionOrCode) {
      const lower = cleaned.toLowerCase();
      if (!seenIds.has(lower)) {
        seenIds.add(lower);
        technicalIdentifiers.push(lower);
      }
    }
  }

  return { quotedPhrases, technicalIdentifiers, unquotedQuery };
}

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasExactIdentifierInHaystack(haystack: string, identifierLower: string): boolean {
  if (!identifierLower) return false;
  // Boundary-safe match so "v2" doesn't match inside "v20" and "ERR_CONNECTION_REFUSED" matches intact
  const pattern = new RegExp(
    `(^|[^\\p{L}\\p{N}_])${escapeRegexLiteral(identifierLower)}($|[^\\p{L}\\p{N}_])`,
    "iu",
  );
  return pattern.test(haystack) || haystack.includes(identifierLower);
}

/**
 * Extracts Unicode-safe normalized word tokens from English, Devanagari, Hinglish, and mixed text.
 * Preserves Devanagari combining marks (\p{M}) attached to base letters (\p{L}).
 */
export function tokenizeUnicodeWords(text: string): string[] {
  if (!text || typeof text !== "string") return [];
  const normalized = text.normalize("NFKC").toLowerCase();
  const rawTokens = normalized.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return rawTokens.filter((token) => {
    if (MULTILINGUAL_STOP_WORDS.has(token)) return false;
    if (SHORT_DOMAIN_TOKENS.has(token)) return true;
    const isNonAscii = /[^\x00-\x7F]/.test(token);
    return isNonAscii ? token.length >= 2 : token.length > 2;
  });
}

// ---------------------------------------------------------------------------
// Score & Access Helpers
// ---------------------------------------------------------------------------

const IMPORTANCE_SCORE: Record<Importance, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

const CONFIDENCE_SCORE: Record<Confidence, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

const MIN_IMPORTANCE_RANK: Record<Importance, number> = IMPORTANCE_SCORE;
const MIN_CONFIDENCE_RANK: Record<Confidence, number> = CONFIDENCE_SCORE;

function recencyScore(updatedAt: string, maxPoints = 3): number {
  const ageDays = (Date.now() - new Date(updatedAt).getTime()) / (1000 * 60 * 60 * 24);
  if (Number.isNaN(ageDays) || ageDays < 0) return maxPoints;
  if (ageDays >= RECENCY_MAX_DAYS) return 0;
  return maxPoints * (1 - ageDays / RECENCY_MAX_DAYS);
}

function normalizeHaystack(memory: EnhancedMemory): string {
  const tagText = Array.isArray(memory.tags) ? memory.tags.join(" ") : "";
  const entityText = Array.isArray(memory.entityRefs)
    ? memory.entityRefs.map((e) => e.name).join(" ")
    : "";
  return [
    memory.text,
    memory.summary ?? "",
    memory.key ?? "",
    memory.category,
    memory.knowledgeType ?? "",
    memory.projectId ?? "",
    tagText,
    entityText,
  ]
    .filter(Boolean)
    .join(" ")
    .normalize("NFKC")
    .toLowerCase();
}

function keywordMatchInfo(
  memory: EnhancedMemory,
  queryWords: string[],
  rawNormalizedQuery: string,
  exactTerms?: ExactQueryTerms,
): {
  hits: number;
  score: number;
  coverage: number;
  exactPhrase: boolean;
  exactIdentifierHits: number;
  quotedPhraseHits: number;
} {
  if (queryWords.length === 0 && !rawNormalizedQuery) {
    return { hits: 0, score: 0, coverage: 0, exactPhrase: false, exactIdentifierHits: 0, quotedPhraseHits: 0 };
  }
  const haystack = normalizeHaystack(memory);
  const haystackTokens = new Set(tokenizeUnicodeWords(haystack));
  let hits = 0;

  for (const word of queryWords) {
    if (haystackTokens.has(word) || haystack.includes(word)) {
      hits++;
    }
  }

  const parsedExact = exactTerms ?? extractExactQueryTerms(rawNormalizedQuery);
  let exactIdentifierHits = 0;
  for (const ident of parsedExact.technicalIdentifiers) {
    if (hasExactIdentifierInHaystack(haystack, ident)) {
      exactIdentifierHits++;
    }
  }

  let quotedPhraseHits = 0;
  for (const phrase of parsedExact.quotedPhrases) {
    if (haystack.includes(phrase)) {
      quotedPhraseHits++;
    }
  }

  // Fallback for ultra-short non-ASCII or short identifier queries without >2-char tokens
  if (hits === 0 && exactIdentifierHits > 0) {
    hits = exactIdentifierHits;
  } else if (hits === 0 && quotedPhraseHits > 0) {
    hits = quotedPhraseHits;
  } else if (queryWords.length === 0 && parsedExact.unquotedQuery.length >= 2 && haystack.includes(parsedExact.unquotedQuery)) {
    hits = 1;
  }

  const coverage = queryWords.length > 0 ? hits / queryWords.length : hits > 0 ? 1 : 0;
  const textNorm = memory.text.normalize("NFKC").toLowerCase();
  const summaryNorm = memory.summary ? memory.summary.normalize("NFKC").toLowerCase() : "";
  const exactPhrase =
    quotedPhraseHits > 0 ||
    (parsedExact.unquotedQuery.length >= 5 &&
      (textNorm.includes(parsedExact.unquotedQuery) || summaryNorm.includes(parsedExact.unquotedQuery)));

  const keyNorm = (memory.key ?? "").normalize("NFKC").toLowerCase();
  const tagSet = new Set((memory.tags || []).map((t) => t.normalize("NFKC").toLowerCase()));
  let metadataBonus = 0;
  for (const word of queryWords) {
    if ((keyNorm && keyNorm.includes(word)) || tagSet.has(word)) {
      metadataBonus += 0.25;
    }
  }
  for (const ident of parsedExact.technicalIdentifiers) {
    if ((keyNorm && keyNorm === ident) || tagSet.has(ident)) {
      metadataBonus += 0.5;
    }
  }

  const exactBoost =
    (exactPhrase ? 0.75 : 0) +
    Math.min(1.5, exactIdentifierHits * 0.85) +
    Math.min(1.0, quotedPhraseHits * 0.85);

  const score =
    hits === 0 && exactIdentifierHits === 0 && quotedPhraseHits === 0
      ? 0
      : Math.min(5.0, coverage * 2.5 + Math.min(hits, 3) * 0.35 + exactBoost + Math.min(0.75, metadataBonus));

  return { hits, score, coverage, exactPhrase, exactIdentifierHits, quotedPhraseHits };
}

/**
 * Shared owner, external, project, session, device, and sensitive-category boundary enforcement.
 */
export function matchesMemoryAccessScope(
  memory: EnhancedMemory,
  opts: MemorySearchOptions,
): boolean {
  const isExternal = Boolean(opts.isExternal);
  const effectiveOwner = opts.ownerId?.trim();

  // Fail closed for external callers lacking an authenticated identity
  if (isExternal && !effectiveOwner) {
    return false;
  }

  if (effectiveOwner) {
    const allowedOwners = new Set<string>([effectiveOwner]);
    if (!isExternal && Array.isArray(opts.ownerAliases)) {
      for (const alias of opts.ownerAliases) {
        if (typeof alias === "string" && alias.trim()) {
          allowedOwners.add(alias.trim());
        }
      }
    }
    const memOwner = typeof memory.ownerId === "string" ? memory.ownerId.trim() : "";
    const allowShared = !isExternal && opts.includeShared !== false;
    if (memOwner) {
      if (!allowedOwners.has(memOwner)) return false;
    } else if (!allowShared) {
      return false;
    }
  }

  const blockSensitive =
    opts.isStepUpAuthenticated === false ||
    (isExternal && !opts.isStepUpAuthenticated);
  if (blockSensitive && SENSITIVE_MEMORY_CATEGORIES.has(String(memory.category || "").toLowerCase())) {
    return false;
  }

  if (opts.projectId) {
    const allowedProjects = new Set<string>([opts.projectId.trim().toLowerCase()]);
    if (Array.isArray(opts.projectAliases)) {
      for (const alias of opts.projectAliases) {
        if (typeof alias === "string" && alias.trim()) {
          allowedProjects.add(alias.trim().toLowerCase());
        }
      }
    }
    const memProj = typeof memory.projectId === "string" ? memory.projectId.trim().toLowerCase() : "";
    if (memProj) {
      if (!allowedProjects.has(memProj)) {
        return false;
      }
    } else if (
      opts.projectInclusionPolicy === "strict_project_only" ||
      memory.memoryScope === "project"
    ) {
      return false;
    } else if (opts.projectInclusionPolicy === "include_owner_global") {
      // Unscoped non-project memories are only included for explicit owner-global policy
      // when owner isolation holds (or shared local access is explicitly allowed above).
      const memOwner = typeof memory.ownerId === "string" ? memory.ownerId.trim() : "";
      if (!effectiveOwner && !memOwner && opts.includeShared === false) {
        return false;
      }
    }
  } else if (opts.projectInclusionPolicy === "strict_project_only") {
    return false;
  }

  // Enforce device-scoped isolation when caller or memory specifies device scope
  if (opts.deviceId && memory.memoryScope === "device" && memory.deviceId) {
    if (memory.deviceId.trim() !== opts.deviceId.trim()) {
      return false;
    }
  }

  // Enforce session-scoped isolation when memoryScope === "session"
  if (memory.memoryScope === "session") {
    const memSessionId =
      typeof memory.structuredAttributes?.sessionId === "string"
        ? memory.structuredAttributes.sessionId.trim()
        : "";
    if (memSessionId && opts.sessionId && memSessionId !== opts.sessionId.trim()) {
      return false;
    }
    if (memSessionId && !opts.sessionId) {
      return false;
    }
  }

  return true;
}

function passesMetadataFilters(
  m: EnhancedMemory,
  opts: MemorySearchOptions,
  minImportanceRank: number,
  minConfidenceRank: number,
): boolean {
  if (m.status === "archived" && !opts.includeArchived) return false;
  if (m.status === "needs_revalidation" && !(opts.includeNeedsRevalidation ?? true)) return false;
  if (m.cognitiveMeta?.status === "superseded" || m.cognitiveMeta?.status === "archived" || m.cognitiveMeta?.status === "expired") {
    if (!opts.includeArchived) return false;
  }
  if (MemoryStore.isExpired(m)) return false;
  if (!matchesMemoryAccessScope(m, opts)) return false;
  if (opts.categories && opts.categories.length > 0 && !opts.categories.includes(m.category)) return false;
  if (opts.knowledgeCategories && opts.knowledgeCategories.length > 0) {
    const kCat = m.knowledgeType ?? resolveKnowledgeCategory(m.category, m.cognitiveMeta?.category);
    if (!kCat || !opts.knowledgeCategories.includes(kCat)) return false;
  }
  if (minImportanceRank > 0 && IMPORTANCE_SCORE[m.importance] < minImportanceRank) return false;
  if (minConfidenceRank > 0 && CONFIDENCE_SCORE[m.confidence] < minConfidenceRank) return false;
  if (opts.source && m.source !== opts.source) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Phase 13.5 — Unified 10-Signal Relevance Ranking Helpers
// ---------------------------------------------------------------------------

export interface RankingSignalBreakdown {
  semanticSimilarityScore: number;
  keywordRelevanceScore: number;
  projectRelevanceScore: number;
  recencyScore: number;
  queryIntentScore: number;
  sourceQualityScore: number;
  verificationScore: number;
  relationshipRelevanceScore: number;
  freshnessScore: number;
  staticPriorityTieBreaker: number;
  totalScore: number;
}

const VERIFICATION_RANK_WEIGHT: Record<MemoryVerificationStatus, number> = {
  test_verified: 2.0,
  tool_verified: 1.75,
  user_confirmed: 1.5,
  unverified: 0.0,
  contradicted: 0.25,
};

const SOURCE_QUALITY_WEIGHT: Record<string, number> = {
  VERIFIER_CONFIRMATION: 0.8,
  TEST_VERIFIED: 0.8,
  user_confirmed: 0.8,
  EXPLICIT_USER: 0.7,
  EXPLICIT_CORRECTION: 0.75,
  user_explicit: 0.7,
  OBSERVED_PROJECT_DATA: 0.5,
  system_generated: 0.45,
  conversation_extracted: 0.2,
  imported: 0.0,
  INFERENCE: -0.25,
};

function isMemoryInferredOrUnverified(
  memory: EnhancedMemory,
  isSemanticOnlyMatch: boolean,
): boolean {
  if (isSemanticOnlyMatch) return true;
  if (memory.verificationStatus === "unverified") return true;
  if (memory.sourceProvenance?.sourceType === "INFERENCE") return true;
  if (!memory.verificationStatus && memory.source === "conversation_extracted") return true;
  return false;
}

function isMemoryVerified(memory: EnhancedMemory): boolean {
  if (
    memory.verificationStatus === "test_verified" ||
    memory.verificationStatus === "tool_verified" ||
    memory.verificationStatus === "user_confirmed"
  ) {
    return true;
  }
  if (!memory.verificationStatus && (memory.source === "user_confirmed" || memory.source === "user_explicit")) {
    return true;
  }
  return false;
}

function computeUnifiedRelevance(params: {
  memory: EnhancedMemory;
  opts: MemorySearchOptions;
  kw: {
    hits: number;
    score: number;
    coverage: number;
    exactPhrase: boolean;
    exactIdentifierHits?: number;
    quotedPhraseHits?: number;
  };
  semSim: number;
  semanticWeight: number;
  isSemanticOnlyMatch: boolean;
}): {
  totalScore: number;
  breakdown: RankingSignalBreakdown;
  knowledgeType?: KnowledgeCategory;
  hasContradiction: boolean;
  isInferredAssertion: boolean;
  freshnessAction: "none" | "review" | "propose_reverify" | "do_not_retrieve";
} {
  const { memory, opts, kw, semSim, semanticWeight, isSemanticOnlyMatch } = params;
  const knowledgeType =
    memory.knowledgeType ?? resolveKnowledgeCategory(memory.category, memory.cognitiveMeta?.category);

  const freshness = memoryFreshnessEngine.assessFreshness(memory);
  const confEvidence =
    memory.verificationStatus || memory.sourceProvenance?.sourceType
      ? {
          verificationStatus: memory.verificationStatus,
          isDirectSource: memory.source === "user_explicit" || memory.source === "user_confirmed",
          hasContradiction:
            memory.verificationStatus === "contradicted" ||
            Boolean(memory.relationships?.contradicts && memory.relationships.contradicts.length > 0),
          ageDays: freshness.ageDays,
        }
      : undefined;
  const confAssessment = memoryConfidenceEngine.assessConfidence(memory, confEvidence);
  const hasContradiction = confAssessment.hasContradiction;
  const isInferredAssertion = isMemoryInferredOrUnverified(memory, isSemanticOnlyMatch);
  const verified = isMemoryVerified(memory);

  // 1. Keyword relevance (inferred/unverified assertions capped slightly so pure keyword count cannot outrank verified)
  const keywordRelevanceScore = isInferredAssertion && !verified
    ? Math.min(2.2, kw.score)
    : kw.score;

  // 2. Semantic similarity
  const semanticSimilarityScore = semSim * semanticWeight;

  // 3. Project relevance (+ cross-project suppression for untagged legacy text)
  let projectRelevanceScore = 0;
  const targetProject = opts.projectId?.trim().toLowerCase();
  if (targetProject) {
    const allowedProjects = new Set<string>([targetProject]);
    if (Array.isArray(opts.projectAliases)) {
      for (const alias of opts.projectAliases) {
        if (typeof alias === "string" && alias.trim()) {
          allowedProjects.add(alias.trim().toLowerCase());
        }
      }
    }
    const memProj = memory.projectId?.trim().toLowerCase();
    const textLower = memory.text.normalize("NFKC").toLowerCase();
    const tagMatch = (memory.tags || []).some((t) => allowedProjects.has(t.trim().toLowerCase()));
    const entityMatch = (memory.entityRefs || []).some((e) => allowedProjects.has(e.name.trim().toLowerCase()));
    if (memProj && allowedProjects.has(memProj)) {
      projectRelevanceScore = opts.projectConfidence === "inferred" ? 1.5 : 2.0;
    } else if (tagMatch || entityMatch || textLower.includes(targetProject)) {
      projectRelevanceScore = 1.25;
    } else if (opts.knownProjectNames && opts.knownProjectNames.length > 0) {
      const mentionsOtherProject = opts.knownProjectNames.some((other) => {
        const oLower = other.trim().toLowerCase();
        return oLower && !allowedProjects.has(oLower) && textLower.includes(oLower);
      });
      if (mentionsOtherProject) {
        projectRelevanceScore = -2.5;
      }
    }
  }

  // 4. Query intent & phase/task alignment
  let queryIntentScore = 0;
  const preferredCats = opts.preferredKnowledgeCategories;
  if (preferredCats && preferredCats.length > 0 && knowledgeType) {
    if (preferredCats[0] === knowledgeType) {
      queryIntentScore += 1.5;
    } else if (preferredCats.includes(knowledgeType)) {
      queryIntentScore += 0.9;
    } else if (
      (preferredCats[0] === "decisions" || preferredCats[0] === "project_knowledge") &&
      (knowledgeType === "preferences" || memory.category === "emotional" || memory.category === "behavior")
    ) {
      queryIntentScore -= 1.0;
    }
  }
  if (opts.phaseHint) {
    const phaseNeedle = opts.phaseHint.toLowerCase();
    const hay = normalizeHaystack(memory);
    const attrPhase = String(memory.structuredAttributes?.phase ?? "").toLowerCase();
    if (hay.includes(`phase ${phaseNeedle}`) || attrPhase === phaseNeedle || (memory.tags || []).some((t) => t.toLowerCase().includes(phaseNeedle))) {
      queryIntentScore += 1.0;
    }
  }
  if (opts.taskHint) {
    const taskNeedle = opts.taskHint.toLowerCase();
    if (normalizeHaystack(memory).includes(taskNeedle)) {
      queryIntentScore += 0.75;
    }
  }

  // 5. Source quality
  const provType = memory.sourceProvenance?.sourceType;
  const sourceQualityScore =
    provType && SOURCE_QUALITY_WEIGHT[provType] !== undefined
      ? SOURCE_QUALITY_WEIGHT[provType]
      : SOURCE_QUALITY_WEIGHT[memory.source] ?? 0.2;

  // 6. Verification & evidence-based confidence (never invent numeric confidenceScore)
  let verificationScore = 0;
  if (memory.verificationStatus) {
    verificationScore = VERIFICATION_RANK_WEIGHT[memory.verificationStatus];
  } else if (verified) {
    verificationScore = 1.25;
  } else if (isInferredAssertion) {
    verificationScore = -0.5;
  }
  if (typeof memory.confidenceScore === "number") {
    verificationScore += (memory.confidenceScore - 0.5) * 0.8;
  }

  // 7. Relationship relevance (KG boost, relatedMemoryIds, supersession)
  let relationshipRelevanceScore = 0;
  if (opts.boostedMemoryIds && opts.boostedMemoryIds.includes(memory.id)) {
    relationshipRelevanceScore += 1.0;
  }
  if (memory.relationships?.supersededBy) {
    relationshipRelevanceScore -= 1.5;
  }

  // 8. Recency (gentle 0..0.6 when query present; durable verified historical records keep floor 0.25)
  const rawRecency = recencyScore(memory.updatedAt, 0.6);
  const isDurableHistorical =
    verified &&
    (knowledgeType === "decisions" ||
      knowledgeType === "project_knowledge" ||
      knowledgeType === "facts" ||
      memory.category === "decision");
  const finalRecencyScore = isDurableHistorical ? Math.max(0.25, rawRecency) : rawRecency;

  // 9. Freshness (stale research_knowledge gets stronger penalty; never discards durable history)
  const freshnessScore = freshness.isStale
    ? -((knowledgeType === "research_knowledge" ? 1.25 : 0.6) * (freshness.staleProbability ?? 1))
    : 0;

  // 10. Static priority tie-breaker (small so high importance never drags irrelevant memories up)
  const staticPriorityTieBreaker =
    IMPORTANCE_SCORE[memory.importance] * 0.15 + CONFIDENCE_SCORE[memory.confidence] * 0.15;

  const totalScore =
    semanticSimilarityScore +
    keywordRelevanceScore +
    projectRelevanceScore +
    finalRecencyScore +
    queryIntentScore +
    sourceQualityScore +
    verificationScore +
    relationshipRelevanceScore +
    freshnessScore +
    staticPriorityTieBreaker;

  return {
    totalScore,
    breakdown: {
      semanticSimilarityScore: Number(semanticSimilarityScore.toFixed(4)),
      keywordRelevanceScore: Number(keywordRelevanceScore.toFixed(4)),
      projectRelevanceScore: Number(projectRelevanceScore.toFixed(4)),
      recencyScore: Number(finalRecencyScore.toFixed(4)),
      queryIntentScore: Number(queryIntentScore.toFixed(4)),
      sourceQualityScore: Number(sourceQualityScore.toFixed(4)),
      verificationScore: Number(verificationScore.toFixed(4)),
      relationshipRelevanceScore: Number(relationshipRelevanceScore.toFixed(4)),
      freshnessScore: Number(freshnessScore.toFixed(4)),
      staticPriorityTieBreaker: Number(staticPriorityTieBreaker.toFixed(4)),
      totalScore: Number(totalScore.toFixed(4)),
    },
    knowledgeType,
    hasContradiction,
    isInferredAssertion,
    freshnessAction: freshness.suggestedAction,
  };
}

// ---------------------------------------------------------------------------
// Synchronous Search (Unicode-safe lexical + metadata + unified ranking)
// ---------------------------------------------------------------------------

function matchesExactCriteria(
  memory: EnhancedMemory,
  queryWords: string[],
  exactTerms: ExactQueryTerms,
  kw: ReturnType<typeof keywordMatchInfo>,
): boolean {
  const haystack = normalizeHaystack(memory);
  if (exactTerms.quotedPhrases.length > 0) {
    for (const phrase of exactTerms.quotedPhrases) {
      if (!haystack.includes(phrase)) return false;
    }
  }
  if (exactTerms.technicalIdentifiers.length > 0) {
    for (const ident of exactTerms.technicalIdentifiers) {
      if (!hasExactIdentifierInHaystack(haystack, ident)) return false;
    }
  }
  if (exactTerms.quotedPhrases.length === 0 && exactTerms.technicalIdentifiers.length === 0) {
    if (kw.exactPhrase) return true;
    if (queryWords.length > 0) {
      return kw.hits === queryWords.length;
    }
    return exactTerms.unquotedQuery.length >= 2 && haystack.includes(exactTerms.unquotedQuery);
  }
  return true;
}

/**
 * Dedicated exact-search path reusing MemorySearch filters and unified ranking.
 * Matches quoted phrases, intact technical identifiers, and strict all-token keyword queries
 * without fuzzy semantic expansion.
 */
export function searchMemoriesExact(
  memories: EnhancedMemory[],
  opts: MemorySearchOptions = {},
): EnhancedMemory[] {
  const {
    query,
    minImportance,
    minConfidence,
    limit = 20,
  } = opts;

  const boundedLimit = Math.max(0, Math.min(limit, MAX_MEMORY_SEARCH_LIMIT));
  if (boundedLimit === 0) return [];

  const rawNormQuery = query ? query.normalize("NFKC").toLowerCase().trim() : "";
  if (!rawNormQuery) return [];

  const exactTerms = extractExactQueryTerms(query!);
  const queryWords = tokenizeUnicodeWords(exactTerms.unquotedQuery);
  const minImportanceRank = minImportance ? MIN_IMPORTANCE_RANK[minImportance] : 0;
  const minConfidenceRank = minConfidence ? MIN_CONFIDENCE_RANK[minConfidence] : 0;

  const scored: Array<{ memory: EnhancedMemory; score: number }> = [];
  for (const m of memories) {
    if (!passesMetadataFilters(m, opts, minImportanceRank, minConfidenceRank)) {
      continue;
    }
    const kw = keywordMatchInfo(m, queryWords, rawNormQuery, exactTerms);
    if (!matchesExactCriteria(m, queryWords, exactTerms, kw)) {
      continue;
    }
    const score = computeUnifiedRelevance({
      memory: m,
      opts,
      kw,
      semSim: 0,
      semanticWeight: 0,
      isSemanticOnlyMatch: false,
    }).totalScore;
    scored.push({ memory: m, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, boundedLimit).map((s) => s.memory);
}

/**
 * Pure synchronous search & ranking across EnhancedMemory arrays.
 * Supports English, Hindi (Devanagari), Hinglish, and mixed Unicode queries.
 */
export function searchMemories(
  memories: EnhancedMemory[],
  opts: MemorySearchOptions = {},
): EnhancedMemory[] {
  if (opts.matchMode === "exact") {
    return searchMemoriesExact(memories, opts);
  }
  const {
    query,
    minImportance,
    minConfidence,
    limit = 20,
  } = opts;

  const boundedLimit = Math.max(0, Math.min(limit, MAX_MEMORY_SEARCH_LIMIT));
  if (boundedLimit === 0) return [];

  const rawNormQuery = query ? query.normalize("NFKC").toLowerCase().trim() : "";
  const exactTerms = query ? extractExactQueryTerms(query) : undefined;
  const queryWords = query ? tokenizeUnicodeWords(exactTerms?.unquotedQuery ?? query) : [];
  const hasQuery = queryWords.length > 0 || (exactTerms?.technicalIdentifiers.length ?? 0) > 0 || (exactTerms?.quotedPhrases.length ?? 0) > 0 || rawNormQuery.length >= 2;

  const minImportanceRank = minImportance ? MIN_IMPORTANCE_RANK[minImportance] : 0;
  const minConfidenceRank = minConfidence ? MIN_CONFIDENCE_RANK[minConfidence] : 0;

  const scored: Array<{ memory: EnhancedMemory; score: number }> = [];
  for (const m of memories) {
    if (!passesMetadataFilters(m, opts, minImportanceRank, minConfidenceRank)) {
      continue;
    }

    const kw = keywordMatchInfo(m, queryWords, rawNormQuery, exactTerms);
    if (hasQuery && kw.hits === 0 && kw.exactIdentifierHits === 0 && kw.quotedPhraseHits === 0) {
      continue;
    }

    const score = hasQuery
      ? computeUnifiedRelevance({
          memory: m,
          opts,
          kw,
          semSim: 0,
          semanticWeight: 0,
          isSemanticOnlyMatch: false,
        }).totalScore
      : IMPORTANCE_SCORE[m.importance] +
        CONFIDENCE_SCORE[m.confidence] +
        recencyScore(m.updatedAt);

    scored.push({ memory: m, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, boundedLimit).map((s) => s.memory);
}

// ---------------------------------------------------------------------------
// Async Hybrid Search (Semantic + Unicode Lexical + Unified 10-Signal Ranking)
// ---------------------------------------------------------------------------

export interface HybridSearchMatchInfo {
  memoryId: string;
  lexicalHits: number;
  exactPhraseMatch?: boolean;
  exactIdentifierHits?: number;
  semanticSimilarity: number;
  hybridScore: number;
  matchType: "lexical" | "semantic" | "hybrid" | "metadata_only";
  /** True when retrieved strictly via semantic similarity without lexical confirmation. */
  isInferredMatch: boolean;
  /** True when record is unverified, inferred, or lacks verification. */
  isInferredAssertion?: boolean;
  knowledgeType?: KnowledgeCategory;
  verificationStatus?: MemoryVerificationStatus;
  hasContradiction?: boolean;
  freshnessAction?: "none" | "review" | "propose_reverify" | "do_not_retrieve";
  scoreBreakdown?: RankingSignalBreakdown;
}

export interface HybridMemorySearchResult {
  results: EnhancedMemory[];
  matches: HybridSearchMatchInfo[];
  diagnostics: {
    mode: EmbeddingMode;
    usedFallback: boolean;
    totalCandidates: number;
    eligibleCount: number;
    filteredOutCount: number;
    lexicalMatches: number;
    semanticMatches: number;
    latencyMs: number;
  };
}

export async function searchMemoriesHybridWithDiagnostics(
  memories: EnhancedMemory[],
  opts: MemorySearchOptions & { syncSidecar?: boolean } = {},
  vectorIndex?: MemoryVectorIndex,
): Promise<HybridMemorySearchResult> {
  const startMs = Date.now();
  const limit = Math.max(0, Math.min(opts.limit ?? 20, MAX_MEMORY_SEARCH_LIMIT));
  const minImportanceRank = opts.minImportance ? MIN_IMPORTANCE_RANK[opts.minImportance] : 0;
  const minConfidenceRank = opts.minConfidence ? MIN_CONFIDENCE_RANK[opts.minConfidence] : 0;

  const eligible = memories.filter((m) =>
    passesMetadataFilters(m, opts, minImportanceRank, minConfidenceRank),
  );
  const filteredOutCount = memories.length - eligible.length;

  const rawNormQuery = opts.query ? opts.query.normalize("NFKC").toLowerCase().trim() : "";
  const exactTerms = opts.query ? extractExactQueryTerms(opts.query) : extractExactQueryTerms("");
  const queryWords = opts.query ? tokenizeUnicodeWords(exactTerms.unquotedQuery) : [];
  const hasQuery =
    queryWords.length > 0 ||
    exactTerms.technicalIdentifiers.length > 0 ||
    exactTerms.quotedPhrases.length > 0 ||
    rawNormQuery.length >= 2;

  if (!hasQuery || limit === 0) {
    const ordered = eligible
      .map((m) => {
        const knowledgeType =
          m.knowledgeType ?? resolveKnowledgeCategory(m.category, m.cognitiveMeta?.category);
        const freshness = memoryFreshnessEngine.assessFreshness(m);
        const baseScore =
          IMPORTANCE_SCORE[m.importance] +
          CONFIDENCE_SCORE[m.confidence] +
          recencyScore(m.updatedAt) +
          (m.verificationStatus ? VERIFICATION_RANK_WEIGHT[m.verificationStatus] * 0.5 : 0) -
          (m.relationships?.supersededBy ? 1.5 : 0);
        return {
          memory: m,
          score: baseScore,
          knowledgeType,
          freshnessAction: freshness.suggestedAction,
          hasContradiction:
            m.verificationStatus === "contradicted" ||
            Boolean(m.relationships?.contradicts && m.relationships.contradicts.length > 0),
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return {
      results: ordered.map((o) => o.memory),
      matches: ordered.map((o) => ({
        memoryId: o.memory.id,
        lexicalHits: 0,
        semanticSimilarity: 0,
        hybridScore: o.score,
        matchType: "metadata_only",
        isInferredMatch: false,
        knowledgeType: o.knowledgeType,
        verificationStatus: o.memory.verificationStatus,
        hasContradiction: o.hasContradiction,
        freshnessAction: o.freshnessAction,
      })),
      diagnostics: {
        mode: vectorIndex?.embeddingEngine.getMode() ?? "deterministic_fallback",
        usedFallback: true,
        totalCandidates: memories.length,
        eligibleCount: eligible.length,
        filteredOutCount,
        lexicalMatches: 0,
        semanticMatches: 0,
        latencyMs: Date.now() - startMs,
      },
    };
  }

  let activeIndex = vectorIndex;
  if (!activeIndex) {
    const mod = await import("./MemoryVectorIndex.ts");
    activeIndex = mod.memoryVectorIndex;
  }

  // Sync canonical active entries when reading canonical store (skip disk writes for synthetic arrays)
  let syncOk = true;
  if (opts.syncSidecar !== false) {
    try {
      await activeIndex.syncWithMemories(memories, { persist: true });
    } catch {
      syncOk = false;
    }
  } else {
    try {
      await activeIndex.load();
    } catch {
      syncOk = false;
    }
  }

  let queryVec: number[] | null = null;
  let mode: EmbeddingMode = "deterministic_fallback";
  try {
    const qEmb = await activeIndex.embedQuery(opts.query!);
    queryVec = qEmb.vector;
    mode = qEmb.mode;
  } catch {
    syncOk = false;
  }

  const semanticWeight = opts.semanticWeight ?? (mode === "gemini_online" ? 6 : 3.5);
  const minSemanticSim =
    opts.minSemanticSimilarity ?? (mode === "gemini_online" ? 0.66 : 0.58);

  let lexicalMatches = 0;
  let semanticMatches = 0;
  const boostedSet = new Set(opts.boostedMemoryIds || []);

  const scored: Array<{ memory: EnhancedMemory; info: HybridSearchMatchInfo }> = [];
  const isExactOnly = opts.matchMode === "exact";
  const isLexicalOnly = opts.matchMode === "lexical";

  for (const m of eligible) {
    const kw = keywordMatchInfo(m, queryWords, rawNormQuery, exactTerms);
    if (isExactOnly && !matchesExactCriteria(m, queryWords, exactTerms, kw)) {
      continue;
    }

    let semSim = 0;

    if (!isExactOnly && !isLexicalOnly && queryVec && syncOk) {
      let memVec = activeIndex.getEntry(m.id)?.embedding ?? null;
      if (!memVec) {
        memVec = await activeIndex.getOrComputeTransientVector(m).catch(() => null);
      }
      if (memVec && memVec.length === queryVec.length) {
        semSim = Math.max(0, EmbeddingEngine.cosineSimilarity(queryVec, memVec));
      }
    }

    const passesLexical = kw.hits > 0 || kw.exactIdentifierHits > 0 || kw.quotedPhraseHits > 0;
    const passesSemantic = !isExactOnly && !isLexicalOnly && semSim >= minSemanticSim;
    const passesRelationshipBoost = !isExactOnly && boostedSet.has(m.id);

    if (!passesLexical && !passesSemantic && !passesRelationshipBoost) {
      continue;
    }

    if (passesLexical) lexicalMatches++;
    if (passesSemantic) semanticMatches++;

    const matchType: HybridSearchMatchInfo["matchType"] =
      passesLexical && passesSemantic
        ? "hybrid"
        : passesLexical
          ? "lexical"
          : "semantic";

    const isSemanticOnlyMatch = matchType === "semantic";
    const unified = computeUnifiedRelevance({
      memory: m,
      opts,
      kw,
      semSim,
      semanticWeight,
      isSemanticOnlyMatch,
    });

    scored.push({
      memory: m,
      info: {
        memoryId: m.id,
        lexicalHits: kw.hits,
        exactPhraseMatch: kw.exactPhrase,
        exactIdentifierHits: kw.exactIdentifierHits,
        semanticSimilarity: semSim,
        hybridScore: unified.totalScore,
        matchType,
        isInferredMatch: isSemanticOnlyMatch,
        isInferredAssertion: unified.isInferredAssertion,
        knowledgeType: unified.knowledgeType,
        verificationStatus: m.verificationStatus,
        hasContradiction: unified.hasContradiction,
        freshnessAction: unified.freshnessAction,
        scoreBreakdown: unified.breakdown,
      },
    });
  }

  scored.sort((a, b) => b.info.hybridScore - a.info.hybridScore);
  const top = scored.slice(0, limit);

  return {
    results: top.map((s) => s.memory),
    matches: top.map((s) => s.info),
    diagnostics: {
      mode,
      usedFallback: mode === "deterministic_fallback" || !syncOk,
      totalCandidates: memories.length,
      eligibleCount: eligible.length,
      filteredOutCount,
      lexicalMatches,
      semanticMatches,
      latencyMs: Date.now() - startMs,
    },
  };
}

/**
 * Hybrid search returning ranked EnhancedMemory items cleanly (async).
 */
export async function searchMemoriesHybrid(
  memories: EnhancedMemory[],
  opts: MemorySearchOptions & { syncSidecar?: boolean } = {},
  vectorIndex?: MemoryVectorIndex,
): Promise<EnhancedMemory[]> {
  const res = await searchMemoriesHybridWithDiagnostics(memories, opts, vectorIndex);
  return res.results;
}

/**
 * Filter memories suitable for context injection:
 *   - Only "active" and "needs_revalidation" status
 *   - Not expired
 *   - Ranked by importance + confidence + recency + Unicode keyword relevance
 */
export function filterForContext(
  memories: EnhancedMemory[],
  query?: string,
  limit = 50,
): EnhancedMemory[] {
  return searchMemories(memories, {
    query,
    includeArchived: false,
    includeNeedsRevalidation: true,
    limit,
  });
}

// ---------------------------------------------------------------------------
// Phase 13.2 — Stale Memory Annotation
// ---------------------------------------------------------------------------

/**
 * Annotated search result with optional staleness information.
 * Does NOT mutate the memory record; staleness information is a separate field.
 */
export interface AnnotatedMemory {
  memory: EnhancedMemory;
  /** True when the memory's updatedAt exceeds its category staleness threshold (from FreshnessEngine). */
  isStale: boolean;
  /** True when the memory is past its expiresAt timestamp. */
  isExpired: boolean;
  /** Stale probability 0.0–1.0, or undefined when no threshold applies. */
  staleProbability?: number;
  /** Suggested action from FreshnessEngine. */
  freshnessAction: "none" | "review" | "propose_reverify" | "do_not_retrieve";
  /** Whether a re-verification badge should be shown in UI. */
  showReVerificationBadge: boolean;
}

/**
 * Filter and annotate memories with freshness/staleness metadata.
 * Expired memories are excluded; stale memories are included but annotated.
 * Uses the module-level memoryFreshnessEngine singleton (lazy import to avoid circular deps).
 */
export async function filterAndAnnotateForContext(
  memories: EnhancedMemory[],
  query?: string,
  limit = 50,
): Promise<AnnotatedMemory[]> {
  const { memoryFreshnessEngine } = await import("./MemoryFreshnessEngine.ts");
  const candidates = filterForContext(memories, query, limit);
  return candidates.map((m) => {
    const freshness = memoryFreshnessEngine.assessFreshness(m);
    return {
      memory: m,
      isStale: freshness.isStale,
      isExpired: freshness.isExpired,
      staleProbability: freshness.staleProbability,
      freshnessAction: freshness.suggestedAction,
      showReVerificationBadge:
        freshness.suggestedAction === "propose_reverify" &&
        (m.verificationStatus === "unverified" || !m.verificationStatus),
    };
  });
}
