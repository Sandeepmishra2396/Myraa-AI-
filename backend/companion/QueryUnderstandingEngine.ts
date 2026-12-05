/**
 * MYRAA — Phase 13.5 Query Understanding & Context Identification Engine
 *
 * Pure deterministic, zero-LLM query analyzer that extracts structured
 * retrieval cues from the current user turn combined with verified active
 * project and session context.
 *
 * Epistemology & Anti-Fabrication Invariants:
 *   - Distinguishes known project context (explicit request / active session)
 *     from query-matched known projects and completely unknown projects.
 *   - NEVER fabricates a project, phase, task, topic, or knowledge category.
 *   - Unknown classifications remain explicitly "unknown" / undefined / [].
 *   - Supports English, Hindi (Devanagari), and Hinglish queries uniformly.
 */

import { tokenizeUnicodeWords } from "../memory/MemorySearch.ts";
import type { KnowledgeCategory } from "../memory/MemoryTypes.ts";

export type QueryIntentType = "factual" | "explanatory" | "task_oriented" | "unknown";

export type QueryProjectSource =
  | "explicit_request"
  | "active_session"
  | "query_matched_known"
  | "unknown";

export type QueryProjectConfidence = "known" | "inferred" | "unknown";

export interface QueryProjectIdentification {
  name?: string;
  source: QueryProjectSource;
  confidence: QueryProjectConfidence;
  mentionedProjectNames: string[];
}

export interface QueryUnderstandingResult {
  rawQuery: string;
  normalizedQuery: string;
  tokens: string[];
  /** Primary topic extracted from query evidence, or undefined when unknown. */
  topic?: string;
  /** All recognized domain topics in query order. */
  topics: string[];
  /** Request nature: factual, explanatory, task_oriented, or unknown. */
  intent: QueryIntentType;
  /** High-level retrieval context type, or "unknown". */
  contextType: string;
  /** Project attribution distinguishing known vs inferred vs unknown. */
  project: QueryProjectIdentification;
  /** Explicit phase identifier if mentioned in query (e.g. "11", "13.5"). */
  phase?: string;
  /** Normalized phase label if mentioned (e.g. "Phase 11"). */
  phaseLabel?: string;
  /** Explicit task cue if mentioned in query. */
  taskHint?: string;
  /** Whether previous conversation/session continuity is needed. */
  requiresContinuity: boolean;
  /** Relevant Phase 13.1 KnowledgeCategory classifications supported by query evidence. */
  knowledgeCategories: KnowledgeCategory[];
  /** Explicit language override requested in query, if any. */
  explicitLanguageCue?: string;
  /** Explicit verbosity override requested in query, if any. */
  explicitVerbosityCue?: "concise" | "detailed";
}

export interface QueryUnderstandingInput {
  query?: string;
  explicitProjectName?: string;
  activeProjectName?: string;
  knownProjects?: Array<{ id?: string; name: string }>;
  sessionTurns?: Array<{ role: string; content: string }>;
  isExternal?: boolean;
}

// ---------------------------------------------------------------------------
// Deterministic Pattern Tables
// ---------------------------------------------------------------------------

const GREETING_ONLY_REGEX =
  /^(hi+|hello+|hey+|namaste|pranam|good\s*(morning|afternoon|evening)|hello\s+myraa|hey\s+myraa|namaste\s+myraa|kaisi\s+ho|kaise\s+ho|what'?s\s+up|sup)[!.,?\s]*$/i;

const PHASE_REGEX = /\b(?:phase|चरण|charan)\s*[-:#]?\s*(\d+(?:\.\d+)?)\b/i;

const TASK_ID_REGEX = /\b(task[_-][a-z0-9_-]+)\b/i;

const CONTINUITY_PATTERNS: RegExp[] = [
  /\b(previous|prior|earlier|last\s+time|continue|resume|ongoing|pick\s+up|where\s+were\s+we|what\s+did\s+we|did\s+we|have\s+we|we\s+decided|we\s+discussed|so\s+far)\b/i,
  /\b(pichhl[aei]|pehle|aage\s+badhao|jaari\s+rakho|kaha\s+tak|kahan\s+tak|abhi\s+tak|dubara|phir\s+se|fir\s+se|humne\s+kya)\b/i,
  /(पिछल[ाीे]|पहले|आगे\s+बढ़ा|जारी\s+रख|कहाँ\s+तक|अभी\s+तक|दोबारा|फिर\s+से|हमने\s+क्या)/u,
];

const DEICTIC_CONTINUITY_REGEX =
  /\b(it|that|this|those|these|iske|isko|isme|uske|usko|usme|iska|uska|woh|ye)\b/i;

const TASK_ORIENTED_PATTERNS: RegExp[] = [
  /\b(continue|resume|implement|fix|create|build|deploy|update|refactor|write|run|execute|test|verify|check|add|remove|delete|open|configure|setup|solve|debug)\b/i,
  /\b(karo|kardo|kar\s+do|banao|bana\s+do|theek\s+karo|fix\s+karo|aage\s+badhao|chalu\s+karo|likho|check\s+karo|chalao)\b/i,
  /(करो|कर\s+दो|बनाओ|ठीक\s+करो|आगे\s+बढ़ाओ|लिखो|चलाओ)/u,
];

const EXPLANATORY_PATTERNS: RegExp[] = [
  /\b(why|how|explain|describe|walk\s+me\s+through|architecture|design|compare|difference|tradeoff|reason)\b/i,
  /\b(kaise|kyu|kyun|kyon|samjhao|batao\s+detail|kya\s+reason|kaise\s+kaam)\b/i,
  /(कैसे|क्यों|समझाओ|विस्तार|कारण)/u,
];

const FACTUAL_PATTERNS: RegExp[] = [
  /\b(what|which|when|where|who|whose|whom|status|version|count|list|name)\b/i,
  /\b(kya|kab|kahan|kaha|kaun|konsa|kaunsa|kya\s+tha|kya\s+hai|kya\s+hua|kitna|kitne)\b/i,
  /(क्या|कब|कहाँ|कौन|कितना|कौनसा)/u,
];

const TOPIC_LEXICON: Array<{ topic: string; patterns: RegExp[] }> = [
  { topic: "deployment", patterns: [/\b(deploy|deployment|release|rollout|ci\/cd|docker|kubernetes|k8s|prod|production)\b/i, /(डिप्लॉय|रिलीज़)/u] },
  { topic: "memory_storage", patterns: [/\b(memory\s+storage|memories\.json|memory_vectors|vector\s+index|memory\s+store|storage)\b/i, /\b(memory|memories)\b/i] },
  { topic: "architecture", patterns: [/\b(architecture|design|topology|structure|schema|pipeline|system\s+design)\b/i, /(आर्किटेक्चर|संरचना)/u] },
  { topic: "authentication", patterns: [/\b(auth|authentication|oauth|token|passcode|step-?up|rbac|login|jwt|session)\b/i] },
  { topic: "security", patterns: [/\b(security|dlp|firewall|injection|lockdown|emergency\s+stop|sandbox|permission|isolation|leak)\b/i] },
  { topic: "knowledge_graph", patterns: [/\b(knowledge\s+graph|graph|node|edge|entity|provenance|relationship)\b/i] },
  { topic: "testing", patterns: [/\b(test|tests|vitest|benchmark|regression|coverage|assertion|verify)\b/i] },
  { topic: "issue", patterns: [/\b(issue|bug|error|crash|failure|exception|problem|incident|broken|failing)\b/i, /\b(dikkat|masla|samasya)\b/i, /(समस्या|दिक्कत|एरर)/u] },
  { topic: "implementation", patterns: [/\b(implement|implementation|feature|code|coding|module|refactor)\b/i] },
  { topic: "preferences", patterns: [/\b(prefer|preference|preferences|favorite|theme|font|language|style|coffee|chai|music)\b/i, /\b(pasand)\b/i, /(पसंद)/u] },
  { topic: "research", patterns: [/\b(research|paper|study|docs|documentation|reference|citation|benchmark|survey)\b/i] },
];

const KNOWLEDGE_CATEGORY_RULES: Array<{ category: KnowledgeCategory; patterns: RegExp[] }> = [
  {
    category: "decisions",
    patterns: [
      /\b(decision|decisions|decided|decide|choose|chosen|picked|agreed|strategy|tradeoff|rationale)\b/i,
      /\b(nirnay|faisla|chuna)\b/i,
      /(निर्णय|फैसला)/u,
    ],
  },
  {
    category: "project_knowledge",
    patterns: [
      /\b(project|phase|deployment|deploy|architecture|codebase|repo|repository|module|backend|frontend|service|pipeline|issue|bug|error|release|build|config|storage)\b/i,
      /(प्रोजेक्ट|डिप्लॉयमेंट|चरण)/u,
    ],
  },
  {
    category: "task_context",
    patterns: [
      /\b(task|tasks|todo|pending|implement|implementation|continue|resume|fix|step|steps|milestone|sprint|backlog|next\s+step)\b/i,
      /\b(kaam|baki|aage\s+badhao)\b/i,
      /(काम|बाकी|कार्य)/u,
    ],
  },
  {
    category: "instructions",
    patterns: [
      /\b(instruction|instructions|rule|rules|guideline|guidelines|policy|invariant|always|never|must|format)\b/i,
      /\b(niyam|hamesha|kabhi\s+nahi)\b/i,
      /(नियम|निर्देश)/u,
    ],
  },
  {
    category: "preferences",
    patterns: [
      /\b(prefer|preference|preferences|favorite|favourite|like|likes|dislike|theme|tone|verbosity|habit|coffee|tea|chai)\b/i,
      /\b(pasand|aada?t)\b/i,
      /(पसंद|आदत)/u,
    ],
  },
  {
    category: "research_knowledge",
    patterns: [
      /\b(research|paper|papers|documentation|official\s+docs|benchmark|study|evidence|citation|source|article)\b/i,
      /(शोध|दस्तावेज़)/u,
    ],
  },
  {
    category: "concepts",
    patterns: [
      /\b(concept|concepts|skill|skills|algorithm|pattern|how\s+does|meaning|definition|explain)\b/i,
      /\b(samjhao|matlab)\b/i,
      /(सिद्धांत|अवधारणा)/u,
    ],
  },
  {
    category: "facts",
    patterns: [
      /\b(fact|facts|who\s+is|what\s+is|where\s+is|when\s+was|version|port|endpoint|url|location|identity)\b/i,
      /\b(kya\s+hai|kaun\s+hai|kaha\s+hai)\b/i,
    ],
  },
];

// ---------------------------------------------------------------------------
// Analyzer Implementation
// ---------------------------------------------------------------------------

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function detectLanguageCue(qLower: string): string | undefined {
  if (/\b(speak in english|in english|english me|reply in english|answer in english)\b/i.test(qLower)) return "english";
  if (/\b(hindi me bolo|speak in hindi|in hindi|hindi me jawab do)\b/i.test(qLower)) return "hindi";
  if (/\b(hinglish me|in hinglish)\b/i.test(qLower)) return "hinglish";
  if (/\b(bhojpuri me|in bhojpuri)\b/i.test(qLower)) return "bhojpuri";
  if (/\b(maithili me|in maithili)\b/i.test(qLower)) return "maithili";
  if (/\b(in japanese|japanese me)\b/i.test(qLower)) return "japanese";
  return undefined;
}

function detectVerbosityCue(qLower: string): "concise" | "detailed" | undefined {
  if (/\b(be concise|concise answer|briefly|short answer|keep it short|in brief)\b/i.test(qLower)) return "concise";
  if (/\b(detailed explanation|in detail|detailed answer|step by step explanation)\b/i.test(qLower)) return "detailed";
  return undefined;
}

/**
 * Deterministic query understanding & context identification.
 * Never fabricates projects, phases, tasks, topics, or knowledge categories.
 */
export function analyzeQueryContext(input: QueryUnderstandingInput = {}): QueryUnderstandingResult {
  const rawQuery = typeof input.query === "string" ? input.query.trim() : "";
  const normalizedQuery = rawQuery.normalize("NFKC").replace(/\s+/g, " ").trim();
  const qLower = normalizedQuery.toLowerCase();
  const tokens = tokenizeUnicodeWords(normalizedQuery);

  const explicitLanguageCue = qLower ? detectLanguageCue(qLower) : undefined;
  const explicitVerbosityCue = qLower ? detectVerbosityCue(qLower) : undefined;

  // Identify known project mentions in query ONLY against known project names
  // (plus explicit/active project names). Never invent unknown project names.
  const candidateProjectNames = new Map<string, string>();
  for (const p of input.knownProjects || []) {
    if (p?.name && p.name.trim().length >= 2) {
      candidateProjectNames.set(p.name.trim().toLowerCase(), p.name.trim());
    }
  }
  if (input.explicitProjectName?.trim()) {
    candidateProjectNames.set(
      input.explicitProjectName.trim().toLowerCase(),
      input.explicitProjectName.trim(),
    );
  }
  if (input.activeProjectName?.trim() && !input.isExternal) {
    candidateProjectNames.set(
      input.activeProjectName.trim().toLowerCase(),
      input.activeProjectName.trim(),
    );
  }

  const mentionedProjectNames: string[] = [];
  if (qLower) {
    for (const [lowerName, canonical] of candidateProjectNames.entries()) {
      const pattern = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(lowerName)}($|[^\\p{L}\\p{N}])`, "iu");
      if (pattern.test(normalizedQuery)) {
        mentionedProjectNames.push(canonical);
      }
    }
  }

  // Project attribution distinguishing known vs inferred vs unknown
  let project: QueryProjectIdentification = {
    source: "unknown",
    confidence: "unknown",
    mentionedProjectNames,
  };

  if (input.explicitProjectName?.trim()) {
    project = {
      name: input.explicitProjectName.trim(),
      source: "explicit_request",
      confidence: "known",
      mentionedProjectNames,
    };
  } else if (mentionedProjectNames.length === 1) {
    const matched = mentionedProjectNames[0];
    const matchesActive =
      !input.isExternal &&
      Boolean(input.activeProjectName) &&
      input.activeProjectName!.trim().toLowerCase() === matched.toLowerCase();
    project = {
      name: matched,
      source: matchesActive ? "active_session" : "query_matched_known",
      confidence: matchesActive ? "known" : "inferred",
      mentionedProjectNames,
    };
  } else if (input.activeProjectName?.trim() && !input.isExternal) {
    project = {
      name: input.activeProjectName.trim(),
      source: "active_session",
      confidence: "known",
      mentionedProjectNames,
    };
  }

  // Empty or pure greeting queries stay unknown
  if (!normalizedQuery || GREETING_ONLY_REGEX.test(normalizedQuery)) {
    return {
      rawQuery,
      normalizedQuery,
      tokens,
      topic: undefined,
      topics: [],
      intent: "unknown",
      contextType: "unknown",
      project,
      phase: undefined,
      phaseLabel: undefined,
      taskHint: undefined,
      requiresContinuity: false,
      knowledgeCategories: [],
      explicitLanguageCue,
      explicitVerbosityCue,
    };
  }

  // Phase & Task extraction (strictly from explicit query evidence)
  const phaseMatch = PHASE_REGEX.exec(normalizedQuery);
  const phase = phaseMatch ? phaseMatch[1] : undefined;
  const phaseLabel = phase ? `Phase ${phase}` : undefined;

  const taskIdMatch = TASK_ID_REGEX.exec(normalizedQuery);
  let taskHint: string | undefined = taskIdMatch ? taskIdMatch[1] : undefined;
  if (!taskHint) {
    const taskPhraseMatch = normalizedQuery.match(/\btask\s+([a-z0-9_-]{3,40})\b/i);
    if (taskPhraseMatch) {
      taskHint = taskPhraseMatch[1];
    }
  }

  // Topics
  const topics: string[] = [];
  for (const entry of TOPIC_LEXICON) {
    if (entry.patterns.some((re) => re.test(normalizedQuery))) {
      topics.push(entry.topic);
    }
  }
  const topic = topics[0];

  // Intent classification
  let intent: QueryIntentType = "unknown";
  const isActionVerbExcludingPoliteKaro =
    /\b(continue|resume|implement|fix|create|build|deploy|update|refactor|write|run|execute|test|verify|check|add|remove|delete|open|configure|setup|solve|debug|banao|bana\s+do|theek\s+karo|fix\s+karo|aage\s+badhao|chalu\s+karo|likho|check\s+karo|chalao)\b/i.test(
      normalizedQuery,
    );
  const isTaskOriented = TASK_ORIENTED_PATTERNS.some((re) => re.test(normalizedQuery));
  const isExplanatory = EXPLANATORY_PATTERNS.some((re) => re.test(normalizedQuery));
  const isFactual = FACTUAL_PATTERNS.some((re) => re.test(normalizedQuery)) || normalizedQuery.endsWith("?");

  if (isExplanatory && !isActionVerbExcludingPoliteKaro) {
    intent = "explanatory";
  } else if (isTaskOriented && !isFactual) {
    intent = "task_oriented";
  } else if (isFactual) {
    intent = "factual";
  } else if (isTaskOriented) {
    intent = "task_oriented";
  } else if (tokens.length >= 2) {
    // Non-trivial topical query with no imperative verb defaults to factual lookup
    intent = "factual";
  }

  // Conversation continuity detection
  const hasExplicitContinuityCue = CONTINUITY_PATTERNS.some((re) => re.test(normalizedQuery));
  const hasSessionTurns = Boolean(input.sessionTurns && input.sessionTurns.length > 0);
  const hasDeicticCue = hasSessionTurns && DEICTIC_CONTINUITY_REGEX.test(normalizedQuery);
  const requiresContinuity = hasExplicitContinuityCue || hasDeicticCue;

  // Relevant Phase 13.1 Knowledge Categories (evidence-backed only)
  const knowledgeCategories: KnowledgeCategory[] = [];
  const pushCat = (cat: KnowledgeCategory) => {
    if (!knowledgeCategories.includes(cat)) {
      knowledgeCategories.push(cat);
    }
  };

  for (const rule of KNOWLEDGE_CATEGORY_RULES) {
    if (rule.patterns.some((re) => re.test(normalizedQuery))) {
      pushCat(rule.category);
    }
  }

  // If a project is explicitly mentioned with a phase or issue, ensure project_knowledge leads
  if ((phase || topics.includes("deployment") || topics.includes("issue")) && !knowledgeCategories.includes("project_knowledge")) {
    knowledgeCategories.unshift("project_knowledge");
  } else if (
    (topics.includes("issue") || topics.includes("deployment") || topics.includes("architecture")) &&
    knowledgeCategories[0] !== "decisions" &&
    knowledgeCategories.includes("project_knowledge")
  ) {
    // Keep project_knowledge first for project/deployment/issue queries unless specifically asking about decisions
    const idx = knowledgeCategories.indexOf("project_knowledge");
    if (idx > 0) {
      knowledgeCategories.splice(idx, 1);
      knowledgeCategories.unshift("project_knowledge");
    }
  }

  // If query explicitly asks about a decision ("decision did we make"), ensure decisions is first
  if (/\b(decision|decisions|decided|nirnay|faisla)\b/i.test(normalizedQuery)) {
    const idx = knowledgeCategories.indexOf("decisions");
    if (idx > 0) {
      knowledgeCategories.splice(idx, 1);
      knowledgeCategories.unshift("decisions");
    }
  }

  // Context type synthesis (derived strictly from detected cues; never fabricated)
  let contextType = "unknown";
  if (knowledgeCategories[0] === "decisions" || topics.includes("memory_storage") && knowledgeCategories.includes("decisions")) {
    contextType = "decision_recall";
  } else if (topics.includes("issue") && (project.name || phase || knowledgeCategories.includes("project_knowledge"))) {
    contextType = "project_issue";
  } else if (requiresContinuity && intent === "task_oriented") {
    contextType = "task_continuity";
  } else if (topics.includes("architecture") || knowledgeCategories.includes("project_knowledge")) {
    contextType = "project_knowledge";
  } else if (knowledgeCategories.includes("research_knowledge")) {
    contextType = "research";
  } else if (knowledgeCategories.includes("preferences")) {
    contextType = "preference";
  } else if (knowledgeCategories.includes("instructions")) {
    contextType = "instruction";
  } else if (knowledgeCategories.includes("facts")) {
    contextType = "factual_lookup";
  } else if (knowledgeCategories.includes("concepts")) {
    contextType = "conceptual";
  } else if (requiresContinuity) {
    contextType = "conversation_continuity";
  } else if (tokens.length > 0) {
    contextType = "general";
  }

  return {
    rawQuery,
    normalizedQuery,
    tokens,
    topic,
    topics,
    intent,
    contextType,
    project,
    phase,
    phaseLabel,
    taskHint,
    requiresContinuity,
    knowledgeCategories,
    explicitLanguageCue,
    explicitVerbosityCue,
  };
}
