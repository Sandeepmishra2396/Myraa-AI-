/**
 * MYRAA — MemoryDeduplicator (Phase 12.9 Multilingual & Semantic Upgrade)
 *
 * Pure synchronous functions (`jaccardSimilarity`, `findSimilar`, `mergeText`) plus
 * async semantic deduplication (`findSimilarSemantic`) for multilingual paraphrases
 * and contradiction detection across English, Hindi (Devanagari), and Hinglish.
 *
 * Matching hierarchy:
 *   1. Key match  — same non-empty `key` AND same `category`:
 *        Jaccard < 0.3 or polarity conflict → "conflict"
 *        otherwise → "exact"
 *   2. Polarity contradiction with shared topic tokens or high semantic overlap → "conflict"
 *   3. Unicode word-level Jaccard / semantic similarity:
 *        >= 0.90 (or semantic >= 0.92 without conflict) → "exact"
 *        >= 0.70 (or semantic >= 0.76 without conflict) → "similar"
 *   4. Category + normalized 40-char prefix overlap → "similar"
 *   5. No match → "none"
 */

import type {
  Confidence,
  DeduplicationResult,
  EnhancedMemory,
  KnowledgeCategory,
  MemoryComparisonClassification,
  MemoryScope,
  MemorySource,
  MemoryVerificationStatus,
} from "./MemoryTypes.ts";
import { tokenizeUnicodeWords } from "./MemorySearch.ts";
import { MemoryStore } from "./MemoryStore.ts";
import { EmbeddingEngine } from "../knowledge/EmbeddingEngine.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { isDlpClean } from "./SharedMemoryManager.ts";
import type { MemoryVectorIndex } from "./MemoryVectorIndex.ts";

export interface DeduplicationCandidate {
  id?: string;
  category: string;
  text: string;
  key?: string;
  ownerId?: string;
  projectId?: string;
  summary?: string;
  knowledgeType?: KnowledgeCategory;
  verificationStatus?: MemoryVerificationStatus;
  source?: MemorySource;
  confidence?: Confidence;
  confidenceScore?: number;
  memoryScope?: MemoryScope;
  sessionId?: string;
  deviceId?: string;
  structuredAttributes?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
}

// ---------------------------------------------------------------------------
// Text normalisation & multilingual conflict helpers
// ---------------------------------------------------------------------------

const ABBREVIATION_EXPANSIONS: Record<string, string> = {
  db: "database",
  dbs: "databases",
  auth: "authentication",
  authn: "authentication",
  authz: "authorization",
  config: "configuration",
  configs: "configuration",
  repo: "repository",
  repos: "repositories",
  env: "environment",
  envs: "environments",
  impl: "implementation",
  pg: "postgresql",
  postgres: "postgresql",
  ts: "typescript",
  js: "javascript",
  py: "python",
  k8s: "kubernetes",
  prefs: "preferences",
  pref: "preference",
  prod: "production",
  dev: "development",
  msg: "message",
  docs: "documentation",
};

const DEDUP_STOPWORDS = new Set([
  "the", "user", "users", "we", "our", "my", "it", "is", "are", "was", "were",
  "a", "an", "to", "for", "of", "in", "on", "with", "and", "or", "that", "this",
  "be", "by", "as", "from", "at", "has", "have", "had", "note", "decision",
  "summary", "fact", "preference", "project", "decided", "decides", "use",
  "uses", "using", "via", "into", "all", "every", "must", "should",
]);

const PROJECT_DECISION_CATEGORIES = new Set(["decision", "project", "fact"]);
const PROJECT_DECISION_KNOWLEDGE_TYPES = new Set<KnowledgeCategory>([
  "decisions",
  "project_knowledge",
]);

export const HISTORICAL_CHANGE_RE =
  /\b(?:previously|used\s+to|no\s+longer|switched\s+from|migrated\s+from|moved\s+from|replaced\s+(?:by|with)|deprecated|superseded\s+by|instead\s+of|changed\s+from|updated\s+from|transitioned\s+from|abandoned|phased\s+out|earlier\s+we\s+used|pehle\s+use|ab\s+nahi)\b/i;

const CONTEXT_QUALIFIER_PATTERNS: Array<{ group: string; label: string; pattern: RegExp }> = [
  { group: "env", label: "development", pattern: /\b(?:in\s+dev(?:elopment)?|dev\s+env(?:ironment)?|local(?:ly)?\s+(?:env|mode|dev)|development\s+mode)\b/i },
  { group: "env", label: "staging", pattern: /\b(?:in\s+staging|staging\s+env(?:ironment)?|qa\s+env(?:ironment)?)\b/i },
  { group: "env", label: "production", pattern: /\b(?:in\s+prod(?:uction)?|prod\s+env(?:ironment)?|production\s+mode)\b/i },
  { group: "env", label: "testing", pattern: /\b(?:in\s+test(?:s|ing)?|test\s+env(?:ironment)?|ci\s+mode)\b/i },
  { group: "platform", label: "mobile", pattern: /\b(?:on\s+mobile|for\s+mobile|android\s+app|ios\s+app)\b/i },
  { group: "platform", label: "desktop", pattern: /\b(?:on\s+desktop|for\s+desktop|windows\s+app|macos|linux)\b/i },
  { group: "platform", label: "web", pattern: /\b(?:on\s+web|for\s+web|browser\s+client|frontend\s+ui)\b/i },
  { group: "tier", label: "client", pattern: /\b(?:client[\s-]?side|in\s+the\s+browser|frontend\s+only)\b/i },
  { group: "tier", label: "server", pattern: /\b(?:server[\s-]?side|backend\s+service|backend\s+only)\b/i },
];

const VERIFIED_STATUSES = new Set<MemoryVerificationStatus>([
  "user_confirmed",
  "tool_verified",
  "test_verified",
]);

/**
 * Normalizes prose, markdown bullets, numbered lists, headings, code spans,
 * simple JSON/key-value strings, underscores/hyphens, and technical abbreviations
 * into a canonical lowercase representation for deduplication.
 */
export function normalizeForDedup(text: string): string {
  const raw = (text || "").normalize("NFKC");
  const stripped = raw
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[a-zA-Z0-9_-]*\n?/g, " ").replace(/```/g, " "))
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+•]\s+|\d+[.)]\s+)/gm, " ")
    .replace(/[*_`~|>]/g, " ")
    .replace(/[{}\[\]"]+/g, " ")
    .replace(/[_/\\:=]+/g, " ")
    .toLowerCase();

  const words = stripped.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return words.map((w) => ABBREVIATION_EXPANSIONS[w] ?? w).join(" ").trim();
}

function singularizeAsciiToken(token: string): string {
  if (!/^[a-z]{5,}$/.test(token)) return token;
  if (token.endsWith("ies") && token.length > 5) return token.slice(0, -3) + "y";
  if (token.endsWith("sses") || token.endsWith("uses")) return token;
  if (token.endsWith("s") && !token.endsWith("ss") && !token.endsWith("is") && !token.endsWith("us")) {
    return token.slice(0, -1);
  }
  return token;
}

function canonicalContentTokens(text: string): Set<string> {
  const normalized = normalizeForDedup(text);
  const tokens = tokenizeUnicodeWords(normalized).map(singularizeAsciiToken);
  const filtered = tokens.filter((t) => !DEDUP_STOPWORDS.has(t));
  return new Set(filtered.length > 0 ? filtered : tokens);
}

/**
 * Format-invariant normalized duplicate similarity in [0, 1].
 * Handles markdown bullets, JSON key-value representations, abbreviations,
 * and paraphrased wordings without breaking Unicode word boundaries.
 */
export function normalizedDuplicateSimilarity(a: string, b: string): number {
  const normA = normalizeForDedup(a);
  const normB = normalizeForDedup(b);
  if (!normA && !normB) return 1;
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const setA = canonicalContentTokens(a);
  const setB = canonicalContentTokens(b);
  if (setA.size === 0 || setB.size === 0) {
    return jaccardSimilarity(normA, normB);
  }

  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const union = setA.size + setB.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  return Math.min(1, Math.max(jaccard, jaccardSimilarity(normA, normB)));
}

function wordSet(text: string): Set<string> {
  return new Set(tokenizeUnicodeWords(text));
}

const NEGATION_MARKERS = new Set([
  // English
  "not", "never", "no", "dont", "don't", "doesnt", "doesn't", "didnt", "didn't",
  "dislike", "dislikes", "hate", "hates", "avoid", "avoids", "stop", "stopped",
  "neither", "nor", "without", "anti",
  // Hinglish
  "nahi", "nhi", "na", "mat", "band", "napasand", "bilkul",
  // Hindi (Devanagari)
  "नहीं", "मत", "ना", "बंद", "नापसंद", "कभी",
]);

function extractNegationFlag(text: string): boolean {
  const norm = text.normalize("NFKC").toLowerCase();
  const tokens = norm.match(/[\p{L}\p{M}\p{N}']+/gu) ?? [];
  for (const t of tokens) {
    if (NEGATION_MARKERS.has(t)) return true;
  }
  return /\b(?:no longer|don't|doesn't|didn't|won't|can't|prefer\s+not)\b/i.test(norm);
}

/**
 * Detects conflicting numeric tokens/codes (e.g. "9876" vs "5432", "2 spaces" vs "4 spaces")
 * so distinct codes/quantities are never silently collapsed as semantic paraphrases.
 */
function hasConflictingNumericTokens(textA: string, textB: string): boolean {
  const numsA = new Set((textA || "").normalize("NFKC").match(/\d+(?:\.\d+)?/g) ?? []);
  const numsB = new Set((textB || "").normalize("NFKC").match(/\d+(?:\.\d+)?/g) ?? []);
  if (numsA.size === 0 || numsB.size === 0) return false;
  for (const n of numsA) {
    if (!numsB.has(n)) return true;
  }
  for (const n of numsB) {
    if (!numsA.has(n)) return true;
  }
  return false;
}

/**
 * Detects opposite affirmation/negation polarity between two statements about the same topic.
 */
export function hasNegationPolarityConflict(textA: string, textB: string): boolean {
  return extractNegationFlag(textA) !== extractNegationFlag(textB);
}

/**
 * Unicode word-level Jaccard similarity between two strings.
 * Handles English, Hindi (Devanagari), Hinglish, and mixed scripts cleanly.
 * Returns a value in [0, 1] where 1 = identical non-empty token sets (or both empty/stopword-only).
 */
export function jaccardSimilarity(a: string, b: string): number {
  const rawNormA = (a || "").normalize("NFKC").trim();
  const rawNormB = (b || "").normalize("NFKC").trim();
  if (rawNormA.length === 0 && rawNormB.length === 0) return 1;
  if (rawNormA.length === 0 || rawNormB.length === 0) return 0;

  const setA = wordSet(rawNormA);
  const setB = wordSet(rawNormB);
  if (setA.size === 0 && setB.size === 0) {
    return rawNormA.toLowerCase() === rawNormB.toLowerCase() ? 1 : 0;
  }
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersectionSize = 0;
  for (const w of setA) {
    if (setB.has(w)) intersectionSize++;
  }
  const unionSize = setA.size + setB.size - intersectionSize;
  return intersectionSize / unionSize;
}

function prefix40(text: string): string {
  return (text || "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim().substring(0, 40);
}

// ---------------------------------------------------------------------------
// Thresholds
// ---------------------------------------------------------------------------
const EXACT_THRESHOLD = 0.9;
const SIMILAR_THRESHOLD = 0.7;
const CONFLICT_THRESHOLD = 0.3;
const SEMANTIC_EXACT_THRESHOLD = 0.92;
const SEMANTIC_SIMILAR_THRESHOLD = 0.76;

function extractPhaseIdentifiers(text: string): string[] {
  const matches = (text || "").normalize("NFKC").match(/\bphase[\s._-]?(\d+(?:\.\d+)?)\b/gi) ?? [];
  return Array.from(
    new Set(
      matches.map((m) => m.toLowerCase().replace(/^phase[\s._-]?/i, "").trim()).filter(Boolean),
    ),
  );
}

function hasDistinctContextQualifiers(textA: string, textB: string): boolean {
  const byGroupA = new Map<string, Set<string>>();
  const byGroupB = new Map<string, Set<string>>();

  for (const rule of CONTEXT_QUALIFIER_PATTERNS) {
    if (rule.pattern.test(textA)) {
      if (!byGroupA.has(rule.group)) byGroupA.set(rule.group, new Set());
      byGroupA.get(rule.group)!.add(rule.label);
    }
    if (rule.pattern.test(textB)) {
      if (!byGroupB.has(rule.group)) byGroupB.set(rule.group, new Set());
      byGroupB.get(rule.group)!.add(rule.label);
    }
  }

  for (const [group, labelsA] of byGroupA.entries()) {
    const labelsB = byGroupB.get(group);
    if (!labelsB || labelsB.size === 0) continue;
    let overlap = false;
    for (const l of labelsA) {
      if (labelsB.has(l)) overlap = true;
    }
    if (!overlap) return true;
  }

  // Distinct instance/phase/age/step/version scopes (e.g., Phase 11 vs Phase 13, aged 200d vs aged 400d)
  // are different contexts unless one explicitly declares a historical transition.
  if (!HISTORICAL_CHANGE_RE.test(textA) && !HISTORICAL_CHANGE_RE.test(textB)) {
    const phasesA = extractPhaseIdentifiers(textA);
    const phasesB = extractPhaseIdentifiers(textB);
    if (phasesA.length > 0 && phasesB.length > 0) {
      const hasOverlap = phasesA.some((p) => phasesB.includes(p));
      if (!hasOverlap) return true;
    }

    const extractTaggedInstances = (txt: string): string[] =>
      Array.from(
        new Set(
          ((txt || "").normalize("NFKC").match(/\b(?:aged|day|days|step|version|v|attempt|item)\s*#?(\d+(?:\.\d+)?[a-z]?)\b/gi) ?? [])
            .map((m) => m.toLowerCase().replace(/\s+/g, " ").trim()),
        ),
      );
    const instA = extractTaggedInstances(textA);
    const instB = extractTaggedInstances(textB);
    if (instA.length > 0 && instB.length > 0) {
      const instOverlap = instA.some((x) => instB.includes(x));
      if (!instOverlap) return true;
    }
  }

  return false;
}

/**
 * Checks whether two memory records / candidates belong to a compatible
 * owner, project, session, and device scope.
 */
export function isScopeCompatibleForDedup(
  existing: Partial<EnhancedMemory>,
  candidate: DeduplicationCandidate | Partial<EnhancedMemory>,
): boolean {
  if (candidate.ownerId && existing.ownerId && existing.ownerId !== candidate.ownerId) {
    return false;
  }
  if (candidate.projectId && existing.projectId && existing.projectId !== candidate.projectId) {
    return false;
  }
  if (existing.memoryScope === "project" && candidate.memoryScope === "project") {
    if ((existing.projectId || "") !== (candidate.projectId || "")) {
      return false;
    }
  }
  const existingSessionId =
    (existing as DeduplicationCandidate).sessionId ??
    (existing.structuredAttributes?.sessionId as string | undefined);
  const candidateSessionId =
    (candidate as DeduplicationCandidate).sessionId ??
    (candidate.structuredAttributes?.sessionId as string | undefined);
  if (
    (existing.memoryScope === "session" || candidate.memoryScope === "session") &&
    existingSessionId &&
    candidateSessionId &&
    existingSessionId !== candidateSessionId
  ) {
    return false;
  }
  if (
    (existing.memoryScope === "device" || candidate.memoryScope === "device") &&
    existing.deviceId &&
    candidate.deviceId &&
    existing.deviceId !== candidate.deviceId
  ) {
    return false;
  }
  return true;
}

function areCategoriesComparable(
  existing: EnhancedMemory,
  candidate: DeduplicationCandidate,
): boolean {
  if (existing.category === candidate.category) return true;

  // Cross-category duplicate project decisions / facts within the same project or project knowledge taxonomy
  const sameProject =
    Boolean(existing.projectId && candidate.projectId && existing.projectId === candidate.projectId);
  const bothProjectDecisionType =
    Boolean(existing.knowledgeType && PROJECT_DECISION_KNOWLEDGE_TYPES.has(existing.knowledgeType)) &&
    Boolean(candidate.knowledgeType && PROJECT_DECISION_KNOWLEDGE_TYPES.has(candidate.knowledgeType));
  if (
    (sameProject || bothProjectDecisionType) &&
    PROJECT_DECISION_CATEGORIES.has(existing.category) &&
    PROJECT_DECISION_CATEGORIES.has(candidate.category)
  ) {
    return true;
  }
  return false;
}

function isVerifiedAuthority(m: { verificationStatus?: MemoryVerificationStatus; source?: MemorySource }): boolean {
  return Boolean(m.verificationStatus && VERIFIED_STATUSES.has(m.verificationStatus));
}

function isUnverifiedClaim(m: {
  verificationStatus?: MemoryVerificationStatus;
  source?: MemorySource;
  confidence?: Confidence;
  confidenceScore?: number;
}): boolean {
  if (m.verificationStatus === "unverified") return true;
  if (!m.verificationStatus && (m.source === "conversation_extracted" || m.confidence === "low")) {
    return true;
  }
  if (typeof m.confidenceScore === "number" && m.confidenceScore < 0.6) return true;
  return false;
}

function hasAsymmetricVerificationDisagreement(
  a: {
    verificationStatus?: MemoryVerificationStatus;
    source?: MemorySource;
    confidence?: Confidence;
    confidenceScore?: number;
  },
  b: {
    verificationStatus?: MemoryVerificationStatus;
    source?: MemorySource;
    confidence?: Confidence;
    confidenceScore?: number;
  },
): boolean {
  const aVerified = isVerifiedAuthority(a);
  const bVerified = isVerifiedAuthority(b);
  const aUnverified = isUnverifiedClaim(a);
  const bUnverified = isUnverifiedClaim(b);
  return (aVerified && !bVerified && bUnverified) || (bVerified && !aVerified && aUnverified);
}

/**
 * Computes similarity across text and optional summary representations
 * (including repeated summaries and formatted vs prose variants).
 */
function computePairSimilarity(
  existing: EnhancedMemory,
  candidate: DeduplicationCandidate,
): {
  rawLexical: number;
  normalized: number;
  summaryScore: number;
  effectiveScore: number;
  isSummaryDuplicate: boolean;
} {
  const rawLexical = jaccardSimilarity(candidate.text, existing.text);
  const normText = normalizedDuplicateSimilarity(candidate.text, existing.text);

  let summaryScore = 0;
  if (candidate.summary && existing.summary) {
    summaryScore = Math.max(
      summaryScore,
      normalizedDuplicateSimilarity(candidate.summary, existing.summary),
    );
  }
  if (candidate.summary && existing.text) {
    summaryScore = Math.max(
      summaryScore,
      normalizedDuplicateSimilarity(candidate.summary, existing.text),
    );
  }
  if (existing.summary && candidate.text) {
    summaryScore = Math.max(
      summaryScore,
      normalizedDuplicateSimilarity(candidate.text, existing.summary),
    );
  }

  const normalized = Math.max(normText, summaryScore);
  const effectiveScore = Math.max(rawLexical, normalized);
  const isSummaryDuplicate =
    summaryScore >= SIMILAR_THRESHOLD &&
    summaryScore >= normText &&
    Boolean(candidate.summary || existing.summary);

  return { rawLexical, normalized, summaryScore, effectiveScore, isSummaryDuplicate };
}

const COMPETING_VALUE_GROUPS: ReadonlyArray<ReadonlySet<string>> = [
  new Set(["postgresql", "mongodb", "mysql", "sqlite", "dynamodb", "redis", "cassandra", "memoriesjson"]),
  new Set(["enabled", "disabled"]),
  new Set(["true", "false"]),
  new Set(["allow", "deny", "block", "blocked"]),
  new Set(["light", "dark"]),
  new Set(["graphql", "grpc"]),
  new Set(["vitest", "jest", "mocha"]),
  new Set(["npm", "pnpm", "yarn", "bun"]),
];

function canonicalChoiceTokens(text: string): Set<string> {
  const norm = normalizeForDedup(text).replace(/\bmemories\.json\b/gi, "memoriesjson");
  return new Set(tokenizeUnicodeWords(norm.replace(/\bmemories json\b/g, "memoriesjson")));
}

function hasCompetingValueConflict(textA: string, textB: string): boolean {
  const tokensA = canonicalChoiceTokens(textA);
  const tokensB = canonicalChoiceTokens(textB);
  const differing: string[] = [];
  for (const group of COMPETING_VALUE_GROUPS) {
    const inA: string[] = [];
    const inB: string[] = [];
    for (const val of group) {
      if (tokensA.has(val) && !tokensB.has(val)) inA.push(val);
      if (tokensB.has(val) && !tokensA.has(val)) inB.push(val);
    }
    if (inA.length > 0 && inB.length > 0) {
      // If a single text literally mentions both (e.g. "migrated from sqlite to memoriesjson"),
      // historical cue check handles it; if each side exclusively holds a different choice, flag conflict.
      const mentionsBothA = inB.some((v) => tokensA.has(v));
      const mentionsBothB = inA.some((v) => tokensB.has(v));
      if (!mentionsBothA || !mentionsBothB) {
        differing.push(...inA, ...inB);
      }
    }
  }
  if (differing.length === 0) return false;
  const stripRegex = new RegExp(`\\b(?:${differing.join("|")})\\b`, "gi");
  const topicOverlap = normalizedDuplicateSimilarity(
    normalizeForDedup(textA).replace(/\bmemories\.? json\b/g, "memoriesjson").replace(stripRegex, " "),
    normalizeForDedup(textB).replace(/\bmemories\.? json\b/g, "memoriesjson").replace(stripRegex, " "),
  );
  return topicOverlap >= 0.45;
}

function hasSameKeyAssignedValueConflict(textA: string, textB: string): boolean {
  const splitAssignment = (txt: string): { lhs: string; rhs: string } | null => {
    const clean = (txt || "").normalize("NFKC").replace(/[.!?]+$/g, "").trim();
    const m = clean.match(/^(.+?)\s+(?:is|equals|=)\s+(.+)$/i);
    if (!m) return null;
    const lhs = normalizeForDedup(m[1]);
    const rhs = normalizeForDedup(m[2]);
    if (!lhs || !rhs) return null;
    return { lhs, rhs };
  };
  const a = splitAssignment(textA);
  const b = splitAssignment(textB);
  if (!a || !b) return false;
  if (jaccardSimilarity(a.lhs, b.lhs) < 0.8) return false;
  return normalizedDuplicateSimilarity(a.rhs, b.rhs) === 0;
}

/**
 * Classifies the relationship between an existing memory and a candidate (or second memory)
 * so actual contradictions are distinguished from historical changes, different scopes,
 * different contexts, unverified disagreements, and duplicate/paraphrase forms.
 */
export function classifyMemoryComparison(
  existing: EnhancedMemory,
  candidate: DeduplicationCandidate,
  opts?: { semanticScore?: number },
): MemoryComparisonClassification {
  if (!isScopeCompatibleForDedup(existing, candidate)) {
    return "different_scope";
  }

  const textA = existing.text || "";
  const textB = candidate.text || "";
  const polarityConflict = hasNegationPolarityConflict(textA, textB);
  const numericConflict = hasConflictingNumericTokens(textA, textB);
  const valueConflict = hasCompetingValueConflict(textA, textB);
  const sim = computePairSimilarity(existing, candidate);
  const sem = opts?.semanticScore ?? 0;

  if (hasDistinctContextQualifiers(textA, textB)) {
    return "different_context";
  }

  const hasHistoricalCue = HISTORICAL_CHANGE_RE.test(textA) || HISTORICAL_CHANGE_RE.test(textB);
  const sameKeyDivergence =
    Boolean(candidate.key && existing.key && candidate.key === existing.key) &&
    (sim.rawLexical < CONFLICT_THRESHOLD ||
      polarityConflict ||
      numericConflict ||
      valueConflict ||
      hasSameKeyAssignedValueConflict(textA, textB));

  const nonNumericOverlap = normalizedDuplicateSimilarity(
    textA.replace(/\d+(?:\.\d+)?/g, " "),
    textB.replace(/\d+(?:\.\d+)?/g, " "),
  );
  const topicConflict =
    sameKeyDivergence ||
    valueConflict ||
    (polarityConflict && (sim.effectiveScore >= 0.35 || sem >= 0.65)) ||
    (numericConflict && (nonNumericOverlap >= 0.55 || sem >= 0.72));

  if (topicConflict) {
    if (hasHistoricalCue) {
      return "historical_change";
    }
    if (hasAsymmetricVerificationDisagreement(existing, candidate)) {
      return "unverified_disagreement";
    }
    return "actual_contradiction";
  }

  const crossCatDecision =
    existing.category !== candidate.category && areCategoriesComparable(existing, candidate);

  if (sim.rawLexical >= EXACT_THRESHOLD || sim.normalized >= 0.94 || sem >= SEMANTIC_EXACT_THRESHOLD) {
    if (crossCatDecision) return "project_decision_duplicate";
    if (sim.isSummaryDuplicate) return "summary_duplicate";
    return sim.rawLexical >= EXACT_THRESHOLD ? "exact_duplicate" : "paraphrase_duplicate";
  }

  if (sim.effectiveScore >= SIMILAR_THRESHOLD || sem >= SEMANTIC_SIMILAR_THRESHOLD) {
    if (sim.isSummaryDuplicate) return "summary_duplicate";
    if (crossCatDecision) return "project_decision_duplicate";
    return "paraphrase_duplicate";
  }

  if (prefix40(normalizeForDedup(textA)) === prefix40(normalizeForDedup(textB)) && normalizeForDedup(textA).length >= 16) {
    return crossCatDecision ? "project_decision_duplicate" : "paraphrase_duplicate";
  }

  return "unrelated";
}

// ---------------------------------------------------------------------------
// Synchronous API (Unicode-safe lexical dedup)
// ---------------------------------------------------------------------------

export function findSimilar(
  existing: EnhancedMemory[],
  candidate: DeduplicationCandidate,
): DeduplicationResult {
  const activeMemories = existing.filter(
    (m) =>
      m.status !== "archived" &&
      !MemoryStore.isExpired(m) &&
      m.id !== candidate.id &&
      isScopeCompatibleForDedup(m, candidate) &&
      areCategoriesComparable(m, candidate),
  );

  let bestResult: DeduplicationResult = { match: "none", score: 0 };

  for (const mem of activeMemories) {
    // ── 1. Key match / distinct-key isolation ──
    const hasKey = Boolean(candidate.key && mem.key);
    if (hasKey && candidate.key === mem.key) {
      const sim = computePairSimilarity(mem, candidate);
      const classification = classifyMemoryComparison(mem, candidate);
      if (classification === "different_context" || classification === "different_scope") {
        continue;
      }
      if (
        classification === "actual_contradiction" ||
        classification === "historical_change" ||
        classification === "unverified_disagreement"
      ) {
        return {
          match: "conflict",
          existing: mem,
          score: sim.effectiveScore,
          lexicalScore: sim.rawLexical,
          normalizedScore: sim.normalized,
          classification,
          reason:
            classification === "historical_change"
              ? "Same key with explicit historical update / supersession cues"
              : classification === "unverified_disagreement"
                ? "Same key with unverified claim disagreeing against verified record"
                : "Same key with divergent text or contradictory polarity",
        };
      }
      return {
        match: "exact",
        existing: mem,
        score: Math.max(sim.effectiveScore, EXACT_THRESHOLD),
        lexicalScore: sim.rawLexical,
        normalizedScore: sim.normalized,
        classification:
          classification === "unrelated" ? "exact_duplicate" : classification,
      };
    }
    if (hasKey && candidate.key !== mem.key) {
      // Explicit distinct keys identify separate canonical items; never merge across keys.
      continue;
    }

    // ── 2. Unicode Jaccard + multi-format/summary normalization + conflict classification ──
    const sim = computePairSimilarity(mem, candidate);
    const classification = classifyMemoryComparison(mem, candidate);

    if (classification === "different_context" || classification === "different_scope") {
      continue;
    }

    if (
      classification === "actual_contradiction" ||
      classification === "historical_change" ||
      classification === "unverified_disagreement"
    ) {
      return {
        match: "conflict",
        existing: mem,
        score: sim.effectiveScore,
        lexicalScore: sim.rawLexical,
        normalizedScore: sim.normalized,
        classification,
        reason:
          classification === "historical_change"
            ? "Historical change / supersession detected over overlapping topic"
            : classification === "unverified_disagreement"
              ? "Unverified claim disagrees with verified memory over overlapping topic"
              : "Contradictory polarity or conflicting values detected over overlapping topic terms",
      };
    }

    const numericConflict = hasConflictingNumericTokens(candidate.text, mem.text);
    if (numericConflict) {
      continue;
    }

    if (
      (sim.rawLexical >= EXACT_THRESHOLD || sim.normalized >= 0.94) &&
      !hasNegationPolarityConflict(candidate.text, mem.text)
    ) {
      return {
        match: "exact",
        existing: mem,
        score: sim.effectiveScore,
        lexicalScore: sim.rawLexical,
        normalizedScore: sim.normalized,
        classification,
        reason:
          classification === "project_decision_duplicate"
            ? "Duplicate project decision detected across formatted representations"
            : classification === "summary_duplicate"
              ? "Repeated summary matches existing canonical memory"
              : undefined,
      };
    }

    if (sim.effectiveScore >= SIMILAR_THRESHOLD && sim.effectiveScore > bestResult.score) {
      bestResult = {
        match: "similar",
        existing: mem,
        score: sim.effectiveScore,
        lexicalScore: sim.rawLexical,
        normalizedScore: sim.normalized,
        classification,
        reason:
          classification === "summary_duplicate"
            ? "Repeated or closely overlapping summary detected"
            : classification === "project_decision_duplicate"
              ? "Duplicate project decision detected in same project scope"
              : "Multi-format or paraphrased duplicate candidate detected",
      };
    }

    // ── 3. Normalized category/prefix overlap ──
    if (
      sim.effectiveScore < SIMILAR_THRESHOLD &&
      !hasNegationPolarityConflict(candidate.text, mem.text) &&
      prefix40(normalizeForDedup(candidate.text)) === prefix40(normalizeForDedup(mem.text)) &&
      normalizeForDedup(candidate.text).length >= 16 &&
      bestResult.match === "none"
    ) {
      bestResult = {
        match: "similar",
        existing: mem,
        score: sim.effectiveScore,
        lexicalScore: sim.rawLexical,
        normalizedScore: sim.normalized,
        classification,
      };
    }
  }

  return bestResult;
}

// ---------------------------------------------------------------------------
// Async Semantic + Multilingual Deduplication API
// ---------------------------------------------------------------------------

/**
 * Checks Unicode lexical similarity, normalized summary/format overlap,
 * EmbeddingEngine cosine similarity, and structured conflict classifications.
 * Never embeds raw secrets and never autonomously commits changes (callers route through GoverningMemoryGate).
 */
export async function findSimilarSemantic(
  existing: EnhancedMemory[],
  candidate: DeduplicationCandidate,
  opts?: { embeddingEngine?: EmbeddingEngine; vectorIndex?: MemoryVectorIndex },
): Promise<DeduplicationResult> {
  const scopedExisting = existing.filter((m) => {
    if (m.status === "archived") return false;
    if (MemoryStore.isExpired(m)) return false;
    if (m.id === candidate.id) return false;
    if (!isScopeCompatibleForDedup(m, candidate)) return false;
    if (!areCategoriesComparable(m, candidate)) return false;
    return true;
  });

  // First evaluate fast Unicode lexical + normalized summary/format + key pass
  const lexicalBest = findSimilar(scopedExisting, candidate);
  if (lexicalBest.match === "conflict" || lexicalBest.match === "exact") {
    return lexicalBest;
  }

  // If text contains secrets or engine disabled, never pass raw secrets to external embeddings
  const candText = (candidate.text || "").normalize("NFKC").trim();
  const fw = outputDataFirewall.sanitizeResult(candText, { toolName: "MemoryDedup" });
  if (!isDlpClean(candText) || fw.redactedCount > 0 || !candText) {
    return lexicalBest;
  }

  const engine =
    opts?.embeddingEngine ??
    opts?.vectorIndex?.embeddingEngine ??
    new EmbeddingEngine();

  const isOnlineNeural = engine.getMode() === "gemini_online";
  let candUsedFallback = false;
  let candVec: number[] | null = null;
  try {
    candVec = await engine.embedText(candText);
  } catch {
    candVec = engine.generateDeterministicVector(candText);
    candUsedFallback = true;
  }

  let best: DeduplicationResult = lexicalBest;
  for (const mem of scopedExisting) {
    if (candidate.key && mem.key && candidate.key !== mem.key) {
      continue;
    }

    let memVec: number[] | null = null;
    let memUsedFallback = false;
    if (opts?.vectorIndex) {
      const entry = opts.vectorIndex.getEntry(mem.id);
      if (entry) {
        memVec = entry.embedding;
        if (entry.mode === "deterministic_fallback") memUsedFallback = true;
      }
    }
    if (!memVec) {
      const memFw = outputDataFirewall.sanitizeResult(mem.text, { toolName: "MemoryDedup" });
      if (!isDlpClean(mem.text) || memFw.redactedCount > 0) continue;
      if (isOnlineNeural) {
        memVec = await engine.embedText(mem.text).catch(() => {
          memUsedFallback = true;
          return engine.generateDeterministicVector(mem.text);
        });
      } else {
        memUsedFallback = true;
        memVec = engine.generateDeterministicVector(mem.text);
      }
    }

    const sim = computePairSimilarity(mem, candidate);
    const lex = sim.rawLexical;
    const sem = candVec && memVec ? Math.max(0, EmbeddingEngine.cosineSimilarity(candVec, memVec)) : 0;
    const polarityConflict = hasNegationPolarityConflict(candidate.text, mem.text);
    const numericConflict = hasConflictingNumericTokens(candidate.text, mem.text);
    const combinedScore = Math.max(sim.effectiveScore, sem);
    const allowZeroLexicalSemantic = isOnlineNeural && !candUsedFallback && !memUsedFallback;
    const semConfirmed = allowZeroLexicalSemantic || sim.effectiveScore >= 0.45;
    const classification = classifyMemoryComparison(mem, candidate, { semanticScore: sem });

    if (classification === "different_context" || classification === "different_scope") {
      continue;
    }

    if (
      classification === "actual_contradiction" ||
      classification === "historical_change" ||
      classification === "unverified_disagreement" ||
      (polarityConflict && (sim.effectiveScore >= 0.35 || (allowZeroLexicalSemantic && sem >= 0.65)))
    ) {
      return {
        match: "conflict",
        existing: mem,
        score: combinedScore,
        lexicalScore: lex,
        normalizedScore: sim.normalized,
        semanticScore: sem,
        classification:
          classification === "unrelated" ? "actual_contradiction" : classification,
        reason:
          classification === "historical_change"
            ? "Semantic historical change / supersession detected"
            : classification === "unverified_disagreement"
              ? "Semantic disagreement between unverified and verified records"
              : "Semantic paraphrase with contradictory claim detected",
      };
    }

    if (numericConflict) {
      continue;
    }

    if (sem >= SEMANTIC_EXACT_THRESHOLD && semConfirmed && !polarityConflict) {
      return {
        match: "exact",
        existing: mem,
        score: combinedScore,
        lexicalScore: lex,
        normalizedScore: sim.normalized,
        semanticScore: sem,
        classification:
          classification === "unrelated" ? "paraphrase_duplicate" : classification,
        reason: "Semantic near-duplicate match",
      };
    }

    if (sem >= SEMANTIC_SIMILAR_THRESHOLD && semConfirmed && combinedScore > best.score) {
      best = {
        match: "similar",
        existing: mem,
        score: combinedScore,
        lexicalScore: lex,
        normalizedScore: sim.normalized,
        semanticScore: sem,
        classification:
          classification === "unrelated" ? "paraphrase_duplicate" : classification,
        reason: "Semantic paraphrase candidate requiring human merge review",
      };
    }
  }

  return best;
}

/**
 * Merge text of an incoming similar memory into an existing one.
 */
export function mergeText(
  existingText: string,
  incomingText: string,
  score: number,
): string {
  if (score >= 0.85) {
    return existingText;
  }
  const existingWords = existingText.split(/\s+/).length;
  const incomingWords = incomingText.split(/\s+/).length;
  if (incomingWords > existingWords * 1.5) {
    return incomingText;
  }
  return incomingText;
}
