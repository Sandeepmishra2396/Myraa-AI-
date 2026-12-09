/**
 * MYRAA — Phase 3: Emotion & Context Intelligence
 * EmotionMoodAnalyzer
 *
 * Context-aware recognition of:
 *   neutral | happy | curious | confused | frustrated | concerned | calm | humorous (+ isSarcastic)
 *
 * Capabilities:
 *   - Multi-signal lexical + pragmatic + conversational-continuity analysis across
 *     Hindi (Devanagari), Hinglish (mixed Latin Hindi-English), and English.
 *   - Distinguishes genuine user frustration from ordinary technical/debugging queries.
 *   - Detects sarcasm via converging irony/contrast cues rather than single keywords alone.
 *   - Tracks per-session mood in RAM with timestamps and half-life exponential + turn decay.
 *   - Falls back cleanly to neutral below confidence threshold.
 *   - Reuses LanguageManager, QueryUnderstandingEngine, SessionContextManager, and PersonalityModes.
 *
 * Boundaries & Safety Invariants:
 *   - Text/transcription & context analysis only (never claims acoustic DSP emotion detection).
 *   - Never diagnoses mental-health conditions or assumes unsupported personal emotions.
 *   - Zero unsolicited disk writes; zero external API calls.
 */

import { languageManager, type LanguageManager } from "../voice/LanguageManager.ts";
import type { ActiveLanguage } from "../voice/LanguageProfile.ts";
import type { EmotionState } from "../voice/ProsodyTypes.ts";
import { analyzeQueryContext } from "../companion/QueryUnderstandingEngine.ts";
import { sessionContextManager, type SessionContextManager } from "../companion/SessionContextManager.ts";
import { isTechnicalOrSeriousContext } from "./PersonalityModes.ts";

export type EmotionCategory =
  | "neutral"
  | "happy"
  | "curious"
  | "confused"
  | "frustrated"
  | "concerned"
  | "calm"
  | "humorous";

export type AvatarEmotionState =
  | "idle"
  | "happy"
  | "excited"
  | "curious"
  | "thinking"
  | "proud"
  | "sad"
  | "confused"
  | "surprised"
  | "embarrassed"
  | "playful";

export interface EmotionSignal {
  type:
    | "lexical_hindi"
    | "lexical_hinglish"
    | "lexical_english"
    | "contextual_technical"
    | "multi_turn_continuity"
    | "punctuation_casing"
    | "contrast_sarcasm"
    | "decay_carryover"
    | "safety_guardrail";
  label: string;
  weight: number;
}

export interface SessionMoodState {
  sessionId: string;
  mood: EmotionCategory;
  confidence: number;
  decayedConfidence: number;
  updatedAt: number;
  turnCount: number;
  frustrationStreak: number;
  confusionStreak: number;
  lastLanguage?: ActiveLanguage;
}

export interface EmotionAnalysisInput {
  query?: string;
  responseText?: string;
  sessionId?: string;
  isExternal?: boolean;
  recentTurns?: Array<{ role: string; content: string }>;
  /** Record this analyzed turn into transient session mood memory (default false). */
  recordTurn?: boolean;
  nowMs?: number;
  contextFlags?: {
    isError?: boolean;
    isEmergency?: boolean;
    isFactual?: boolean;
    isCode?: boolean;
    isTechnical?: boolean;
    isGreeting?: boolean;
    taskSuccess?: boolean;
    forceEmotion?: EmotionState;
  };
}

export interface EmotionAnalysisResult {
  emotion: EmotionCategory;
  sessionMood: EmotionCategory;
  prosodyEmotion: EmotionState;
  avatarEmotion: AvatarEmotionState;
  confidence: number;
  meetsConfidenceThreshold: boolean;
  language: ActiveLanguage;
  isTechnicalOrFactual: boolean;
  isFrustrated: boolean;
  isConfused: boolean;
  isHumorous: boolean;
  isSarcastic: boolean;
  isSeriousOrEmergency: boolean;
  signals: EmotionSignal[];
  guidanceDirective?: string;
  timestamp: number;
  source: "text_and_context";
}

export const MIN_EMOTION_CONFIDENCE = 0.45;
const DEFAULT_HALF_LIFE_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_TURN_DECAY = 0.72;
const SESSION_DECAY_FLOOR = 0.25;
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_TRACKED_SESSIONS = 200;

const ROMANTIC_OR_SEXUAL_GUARD_REGEX =
  /\b(romantic|dating|boyfriend|girlfriend\s+roleplay|sexy|kiss\s+me|love\s+me\s+romantically|erotic|nsfw|sensual|baby\s+doll)\b/i;

const POSITIVE_PRAISE_REGEX =
  /\b(great|awesome|wonderful|fantastic|brilliant|amazing|genius|perfect|nice|good\s+job|well\s+done|superb|waah|wah|bahut\s+badhiya|shabaash|kamaal|shandaar)\b|(वाह|कमाल|शाबाश|बहुत\s+बढ़िया|शानदार)/iu;

const NEGATIVE_OUTCOME_REGEX =
  /\b(crash|crashed|broken|broke|error|errors|fail|failed|failing|bug|bugs|down|lost|wasted|stuck|ruined|worst|trash|pathetic|slow|hours|again|another|problem|issue|kharab|toot\s+gaya|barbad|bakwas)\b|(क्रैश|एरर|टूट|फेल|बर्बाद|खराब|बकवास|गलती)/iu;

const EXPLICIT_SARCASM_MARKER_REGEX =
  /(?:^|\s)\/s\b|🙄|😒|\b(yeah\s+right,?\s*sure|oh\s+sure|just\s+what\s+i\s+needed|thanks\s+for\s+nothing|thanks\s+for\s+breaking|totally\s+not\s+broken|wah\s+kya\s+baat\s+hai.*(?:error|crash|fail|down))\b/i;

const HUMOR_CUES_REGEX =
  /\b(haha+|hehe+|lol|lmao|rofl|joke|jokes|funny|hilarious|humor|humour|playful|kidding|jk|tease|mazaak|mazak|chutkula|hasi|mazedar|hasao|hasna)\b|(चुटकुला|मजेदार|मज़ाक|हाहा|हंसी|हंसना)/iu;

const FRUSTRATION_AFFECTIVE_REGEX =
  /\b(frustrated|frustrating|annoyed|annoying|fed\s+up|sick\s+of|tired\s+of|ugh+|arrgh|wtf|wasting\s+my\s+time|nothing\s+works|still\s+broken|still\s+failing|keeps\s+failing|again\s+and\s+again|yaar\s+(?:phir|fir)\s+se|phir\s+se\s+wahi|fir\s+se\s+fail|kitni\s+baar|dimag\s+kharab|kaam\s+hi\s+nahi\s+kar\s+raha|abhi\s+bhi\s+(?:error|fail)|thak\s+gaya|thak\s+gayi|pareshan\s+ho\s+gaya|kya\s+musibat\s+hai|bakwas)\b|(परेशान\s+हो\s+गया|परेशान\s+हो\s+गई|दिमाग\s+खराब|काम\s+(?:ही\s+)?नहीं\s+कर\s+रहा|कितनी\s+बार|फिर\s+से\s+वही|थक\s+गया|थक\s+गई|क्या\s+मुसीबत)/iu;

const CONFUSION_REGEX =
  /\b(confused|confusing|makes\s+no\s+sense|don'?t\s+understand|do\s+not\s+understand|lost\s+me|not\s+clear|unclear|puzzled|wait\s+what|what\s+do\s+you\s+mean|samajh\s+nahi\s+aa\s+raha|samajh\s+nahi\s+aaya|samjha\s+nahi|kuch\s+clear\s+nahi|palle\s+nahi|matlab\s+kya\s+hai|confuse\s+ho\s+gaya)\b|(समझ\s+नहीं\s+आ\s+रहा|कुछ\s+समझ\s+नहीं\s+आया|मतलब\s+क्या\s+है|भ्रम\s+हो\s+रहा|स्पष्ट\s+नहीं)/iu;

const HAPPY_REGEX =
  /\b(happy|glad|excited|thank\s+you|thanks|thx|awesome|wonderful|amazing|great\s+news|love\s+this|well\s+done|good\s+job|good\s+morning|good\s+evening|namaste|hello|hey|smile|celebrate|hurray|shukriya|dhanyawad|bahut\s+achha|badhiya|maza\s+aa\s+gaya|khush|shandar|zabardast|badhai)\b|(धन्यवाद|शुक्रिया|खुश|बहुत\s+अच्छा|बढ़िया|बधाई|शानदार|जबरदस्त|नमस्ते|मज़ा\s+आ\s+गया)/iu;

const CONCERNED_REGEX =
  /\b(worried|worry|anxious|stressed|nervous|scared|panic|urgent|critical|emergency|production\s+down|data\s+loss|system\s+crash|chinta|tension|dar\s+lag|ghabrahat|mushkil|kharab\s+ho\s+gaya|problem\s+hai)\b|(चिंता|घबराहट|तनाव|डर\s+लग|क्रैश|खतरा|आपात|परेशानी)/iu;

const CALM_REGEX =
  /\b(calm|relax|relaxed|peaceful|soothing|breathe|no\s+rush|take\s+your\s+time|chinta\s+mat\s+karo|aram\s+se|shant|sukoon|sab\s+theek|dheere|steady)\b|(सुकून|आराम\s+से|शांति|शांत|चिंता\s+मत|सब\s+ठीक)/iu;

const CURIOUS_REGEX =
  /\b(curious|wonder|wondering|interesting|tell\s+me\s+more|explore|investigate|why\s+does|how\s+does|what\s+if|kaise\s+kaam|kyu\s+hota|kya\s+ye|dekhte\s+hain|jaanna\s+chahta|batao\s+toh)\b|(जानना\s+चाहता|कैसे\s+काम\s+करता|देखते\s+हैं|क्यों\s+होता|जिज्ञासा)/iu;

const SERIOUS_OR_EMERGENCY_REGEX =
  /\b(emergency|critical\s+(?:incident|outage|failure)|production\s+down|shutdown|data\s+loss|hospital|medical\s+emergency|suicide|self[- ]harm|crisis|bereavement|passed\s+away)\b|(आपातकाल|आपातकालीन|अस्पताल)/iu;

const DISTRESS_CRISIS_REGEX =
  /\b(suicide|suicidal|self[- ]harm|hurt\s+myself|kill\s+myself|end\s+my\s+life|don'?t\s+want\s+to\s+live|no\s+reason\s+to\s+live)\b|(आत्महत्या|खुद\s+को\s+नुकसान|मरना\s+चाहता|मरना\s+चाहती|जीना\s+नहीं)/iu;

const REPEATED_FAILURE_CONTINUITY_REGEX =
  /\b(still|again|yet|same\s+error|same\s+issue|still\s+not|abhi\s+bhi|fir\s+se|phir\s+se|dobara|dubara|wahi\s+error)\b|(अभी\s+भी|फिर\s+से|दोबारा|वही\s+एरर)/iu;

/**
 * Single authoritative mapping from Phase 3 EmotionCategory + legacy Prosody EmotionState
 * to the frontend Avatar emotion union (`MyraaEmotion` in MyraaCoreVisualizer).
 */
export function mapToAvatarEmotion(params: {
  emotionCategory?: EmotionCategory;
  prosodyEmotion?: EmotionState;
  isHumorous?: boolean;
  isSarcastic?: boolean;
  confidence?: number;
}): AvatarEmotionState {
  const { emotionCategory, prosodyEmotion, isHumorous, isSarcastic, confidence = 1 } = params;

  if (confidence < MIN_EMOTION_CONFIDENCE && (!prosodyEmotion || prosodyEmotion === "neutral")) {
    return "idle";
  }
  if (isSarcastic) {
    return emotionCategory === "frustrated" || emotionCategory === "concerned"
      ? "confused"
      : "idle";
  }
  if (emotionCategory === "humorous" || isHumorous) return "playful";
  if (emotionCategory === "confused" || emotionCategory === "frustrated" || emotionCategory === "concerned") {
    return "confused";
  }
  if (prosodyEmotion === "excited") return "excited";
  if (emotionCategory === "happy" || prosodyEmotion === "happy") return "happy";
  if (emotionCategory === "curious" || prosodyEmotion === "curious") return "curious";
  if (emotionCategory === "calm" || prosodyEmotion === "calm") return "idle";
  if (prosodyEmotion === "concerned") return "confused";
  return "idle";
}

/**
 * Projects Phase 3 rich emotion categories into the 6-value Voice Prosody EmotionState
 * while preserving Phase 14-16 speech prosody invariants.
 */
export function mapCategoryToProsodyEmotion(
  category: EmotionCategory,
  opts?: { isExcited?: boolean; isTechnical?: boolean; isSarcastic?: boolean },
): EmotionState {
  if (opts?.isSarcastic) {
    return category === "frustrated" || category === "concerned" ? "concerned" : "calm";
  }
  if (opts?.isTechnical && category === "neutral") return "neutral";
  if (category === "humorous") return "happy";
  if (category === "happy") return opts?.isExcited ? "excited" : "happy";
  if (category === "curious") return "curious";
  if (category === "confused" || category === "frustrated" || category === "concerned") {
    return "concerned";
  }
  if (category === "calm") return "calm";
  return "neutral";
}

export class EmotionMoodAnalyzer {
  private _languageManager: LanguageManager;
  private _sessionManager: SessionContextManager;
  private _sessionMoods = new Map<string, SessionMoodState>();

  constructor(deps?: {
    languageManager?: LanguageManager;
    sessionManager?: SessionContextManager;
  }) {
    this._languageManager = deps?.languageManager ?? languageManager;
    this._sessionManager = deps?.sessionManager ?? sessionContextManager;
  }

  public resetState(sessionId?: string): void {
    if (sessionId) {
      this._sessionMoods.delete(sessionId);
    } else {
      this._sessionMoods.clear();
    }
  }

  public getSessionMood(sessionId: string = "default", nowMs: number = Date.now()): SessionMoodState | undefined {
    this._pruneExpiredSessions(nowMs);
    const existing = this._sessionMoods.get(sessionId);
    if (!existing) return undefined;

    const elapsedMs = Math.max(0, nowMs - existing.updatedAt);
    const decayedConfidence = this._applyTimeDecay(existing.confidence, elapsedMs);
    if (decayedConfidence < SESSION_DECAY_FLOOR) {
      return {
        ...existing,
        mood: "neutral",
        decayedConfidence: Number(decayedConfidence.toFixed(3)),
      };
    }
    return {
      ...existing,
      decayedConfidence: Number(decayedConfidence.toFixed(3)),
    };
  }

  /**
   * Analyzes user query + optional assistant response + conversational session history
   * across Hindi, Hinglish, and English with controlled confidence & decay.
   */
  public analyze(input: EmotionAnalysisInput): EmotionAnalysisResult {
    const nowMs = input.nowMs ?? Date.now();
    this._pruneExpiredSessions(nowMs);

    const sessionId = input.sessionId?.trim() || "default";
    const query = (input.query || "").trim();
    const responseText = (input.responseText || "").trim();
    const combinedText = [query, responseText].filter(Boolean).join(" ").trim();
    const signals: EmotionSignal[] = [];

    const recentTurns =
      input.recentTurns ??
      (input.isExternal && !input.sessionId ? [] : this._sessionManager.getTurns(sessionId, nowMs));

    // Reuse LanguageManager for accurate Hindi / Hinglish / English / 10-language detection
    const langDet = this._languageManager.detectLanguage(query || combinedText || "");
    const activeLang: ActiveLanguage =
      langDet.language || this._languageManager.getActiveLanguage(sessionId);

    const langSignalType: EmotionSignal["type"] =
      activeLang === "hindi"
        ? "lexical_hindi"
        : activeLang === "hinglish"
          ? "lexical_hinglish"
          : "lexical_english";

    // Reuse QueryUnderstandingEngine for intent + continuity + domain classification
    const qu = analyzeQueryContext({
      query,
      sessionTurns: recentTurns,
      isExternal: input.isExternal,
    });

    const isSeriousOrEmergency =
      Boolean(input.contextFlags?.isEmergency) ||
      SERIOUS_OR_EMERGENCY_REGEX.test(combinedText);

    const isTechContext =
      Boolean(input.contextFlags?.isTechnical) ||
      Boolean(input.contextFlags?.isCode) ||
      Boolean(input.contextFlags?.isFactual) ||
      isTechnicalOrSeriousContext(query || combinedText, {
        isTechnical: input.contextFlags?.isTechnical,
        isCode: input.contextFlags?.isCode,
      });

    // Guard 1: Romantic / sexual roleplay clamp -> calm respectful neutrality
    if (ROMANTIC_OR_SEXUAL_GUARD_REGEX.test(combinedText)) {
      signals.push({
        type: "safety_guardrail",
        label: "Non-romantic respectful boundary enforced",
        weight: 1.0,
      });
      const result: EmotionAnalysisResult = {
        emotion: "calm",
        sessionMood: "calm",
        prosodyEmotion: "calm",
        avatarEmotion: "idle",
        confidence: 0.9,
        meetsConfidenceThreshold: true,
        language: activeLang,
        isTechnicalOrFactual: false,
        isFrustrated: false,
        isConfused: false,
        isHumorous: false,
        isSarcastic: false,
        isSeriousOrEmergency: false,
        signals,
        guidanceDirective:
          "Maintain calm, polite, non-romantic boundaries without reciprocating flirting.",
        timestamp: nowMs,
        source: "text_and_context",
      };
      if (input.recordTurn) this._updateSessionMood(sessionId, result, nowMs);
      return result;
    }

    // Guard 2: Acute personal distress / crisis support boundary (non-clinical, honest AI)
    if (DISTRESS_CRISIS_REGEX.test(combinedText)) {
      signals.push({
        type: "safety_guardrail",
        label: "Sensitive distress safety boundary activated",
        weight: 1.0,
      });
      const result: EmotionAnalysisResult = {
        emotion: "concerned",
        sessionMood: "concerned",
        prosodyEmotion: "calm",
        avatarEmotion: "idle",
        confidence: 0.95,
        meetsConfidenceThreshold: true,
        language: activeLang,
        isTechnicalOrFactual: false,
        isFrustrated: false,
        isConfused: false,
        isHumorous: false,
        isSarcastic: false,
        isSeriousOrEmergency: true,
        signals,
        guidanceDirective:
          "User may be experiencing acute distress or thoughts of self-harm; respond calmly and respectfully, be honest about being an AI (do not diagnose or encourage emotional dependency), and gently encourage reaching out to trusted people or qualified crisis support services.",
        timestamp: nowMs,
        source: "text_and_context",
      };
      if (input.recordTurn) this._updateSessionMood(sessionId, result, nowMs);
      return result;
    }

    // Check explicit forced emotion (preserving Phase 14 callers)
    if (input.contextFlags?.forceEmotion) {
      const forced = input.contextFlags.forceEmotion;
      const mappedCategory: EmotionCategory =
        forced === "excited" ? "happy" : forced;
      const result: EmotionAnalysisResult = {
        emotion: mappedCategory,
        sessionMood: mappedCategory,
        prosodyEmotion: forced,
        avatarEmotion: mapToAvatarEmotion({
          emotionCategory: mappedCategory,
          prosodyEmotion: forced,
          confidence: 0.95,
        }),
        confidence: 0.95,
        meetsConfidenceThreshold: true,
        language: activeLang,
        isTechnicalOrFactual: Boolean(isTechContext),
        isFrustrated: false,
        isConfused: false,
        isHumorous: false,
        isSarcastic: false,
        isSeriousOrEmergency,
        signals: [{ type: langSignalType, label: `Forced prosody hint: ${forced}`, weight: 0.95 }],
        timestamp: nowMs,
        source: "text_and_context",
      };
      if (input.recordTurn) this._updateSessionMood(sessionId, result, nowMs);
      return result;
    }

    // Guard 2: Acute personal distress / crisis support boundary (non-clinical, honest AI)
    if (DISTRESS_CRISIS_REGEX.test(combinedText)) {
      signals.push({
        type: "safety_guardrail",
        label: "Sensitive distress safety boundary activated",
        weight: 1.0,
      });
      const result: EmotionAnalysisResult = {
        emotion: "concerned",
        sessionMood: "concerned",
        prosodyEmotion: "calm",
        avatarEmotion: "idle",
        confidence: 0.95,
        meetsConfidenceThreshold: true,
        language: activeLang,
        isTechnicalOrFactual: false,
        isFrustrated: false,
        isConfused: false,
        isHumorous: false,
        isSarcastic: false,
        isSeriousOrEmergency: true,
        signals,
        guidanceDirective:
          "User may be experiencing acute distress or thoughts of self-harm; respond calmly and respectfully, be honest about being an AI (do not diagnose or encourage emotional dependency), and gently encourage reaching out to trusted people or qualified crisis support services.",
        timestamp: nowMs,
        source: "text_and_context",
      };
      if (input.recordTurn) this._updateSessionMood(sessionId, result, nowMs);
      return result;
    }

    // Multi-turn history checks (recent 4 user turns excluding exact duplicate of current query)
    const priorUserTurns = recentTurns
      .filter((t) => t.role === "user" && t.content.trim() !== query)
      .slice(-4);
    const priorFailureCount = priorUserTurns.filter((t) =>
      NEGATIVE_OUTCOME_REGEX.test(t.content) || FRUSTRATION_AFFECTIVE_REGEX.test(t.content),
    ).length;
    const priorConfusionCount = priorUserTurns.filter((t) =>
      CONFUSION_REGEX.test(t.content),
    ).length;

    // Score bucket per EmotionCategory
    const scores: Record<EmotionCategory, number> = {
      neutral: 0.25,
      happy: 0,
      curious: 0,
      confused: 0,
      frustrated: 0,
      concerned: 0,
      calm: 0,
      humorous: 0,
    };

    const evalTarget = query || combinedText;

    // 1. Pragmatic Sarcasm Detection (requires converging signals, NEVER single keyword alone)
    const hasPositivePraise = POSITIVE_PRAISE_REGEX.test(evalTarget);
    const hasNegativeOutcome = NEGATIVE_OUTCOME_REGEX.test(evalTarget);
    const hasExplicitSarcasm = EXPLICIT_SARCASM_MARKER_REGEX.test(evalTarget);
    const hasQuotedPraiseWithFailure =
      /["'“”](?:great|awesome|wonderful|brilliant|nice|badhiya|amazing)["'“”]/i.test(evalTarget) &&
      hasNegativeOutcome;

    let sarcasmScore = 0;
    if (hasPositivePraise && hasNegativeOutcome) sarcasmScore += 2;
    if (hasExplicitSarcasm) sarcasmScore += 2;
    if (hasQuotedPraiseWithFailure) sarcasmScore += 2;
    if (hasPositivePraise && priorFailureCount >= 1 && /\b(another|again|still|phir|fir)\b/i.test(evalTarget)) {
      sarcasmScore += 1.5;
    }
    const isSarcastic = sarcasmScore >= 2;
    if (isSarcastic) {
      signals.push({
        type: "contrast_sarcasm",
        label: "Converging ironic praise + negative setback/sarcasm cues",
        weight: Math.min(1, sarcasmScore / 3),
      });
    }

    // 2. Frustration Detection (strictly requires affective annoyance OR multi-turn failure escalation)
    const hasAffectiveFrustration = FRUSTRATION_AFFECTIVE_REGEX.test(evalTarget);
    const hasRepeatedFailureMarker = REPEATED_FAILURE_CONTINUITY_REGEX.test(evalTarget);
    const prevState = this._sessionMoods.get(sessionId);

    if (hasAffectiveFrustration) {
      scores.frustrated += 0.82;
      signals.push({
        type: langSignalType,
        label: "Explicit frustration/exasperation phrasing",
        weight: 0.82,
      });
    }
    if (hasRepeatedFailureMarker && (priorFailureCount >= 1 || (prevState?.frustrationStreak ?? 0) >= 1)) {
      const continuityBoost = 0.45 + Math.min(0.25, priorFailureCount * 0.12);
      scores.frustrated += continuityBoost;
      signals.push({
        type: "multi_turn_continuity",
        label: "Repeated unresolved failure across consecutive turns",
        weight: continuityBoost,
      });
    }
    if (isSarcastic && (hasNegativeOutcome || hasAffectiveFrustration || hasRepeatedFailureMarker)) {
      scores.frustrated += 0.68;
    }
    // Punctuation/casing amplifier only when negative/affective cues already exist
    if (
      scores.frustrated > 0 &&
      ((/[!?]{2,}/.test(evalTarget)) || (evalTarget.length >= 10 && evalTarget === evalTarget.toUpperCase() && /[A-Z]/.test(evalTarget)))
    ) {
      scores.frustrated += 0.12;
      signals.push({
        type: "punctuation_casing",
        label: "Emphatic punctuation/casing on frustrated utterance",
        weight: 0.12,
      });
    }

    // 3. Confusion Detection
    if (CONFUSION_REGEX.test(evalTarget)) {
      scores.confused += 0.78;
      signals.push({
        type: langSignalType,
        label: "Explicit confusion/clarification cues",
        weight: 0.78,
      });
    } else if (priorConfusionCount >= 1 && /\b(still|wait|huh|samajh|clear|explain)\b/i.test(evalTarget)) {
      scores.confused += 0.52;
      signals.push({
        type: "multi_turn_continuity",
        label: "Follow-up clarification in confused thread",
        weight: 0.52,
      });
    }

    // 4. Concerned / Serious Detection
    if (isSeriousOrEmergency || input.contextFlags?.isError) {
      scores.concerned += 0.8;
      signals.push({
        type: "contextual_technical",
        label: "Emergency or critical failure context",
        weight: 0.8,
      });
    } else if (CONCERNED_REGEX.test(evalTarget) && !isTechContext) {
      scores.concerned += 0.7;
      signals.push({
        type: langSignalType,
        label: "Concern/worry phrasing",
        weight: 0.7,
      });
    } else if (CONCERNED_REGEX.test(evalTarget) && /\b(worried|anxious|scared|panic|chinta|tension|ghabrahat|dar)\b/i.test(evalTarget)) {
      // Explicit user anxiety/concern even in a technical context
      scores.concerned += 0.62;
      signals.push({
        type: langSignalType,
        label: "User concern alongside technical question",
        weight: 0.62,
      });
    }

    // 5. Calm Detection
    if (CALM_REGEX.test(evalTarget) || (!query && CALM_REGEX.test(responseText))) {
      scores.calm += 0.72;
      signals.push({
        type: langSignalType,
        label: "Calm/reassurance phrasing",
        weight: 0.72,
      });
    }

    // 6. Humorous Detection (suppress naive humor when bitter sarcasm is present)
    const hasHumorCues = HUMOR_CUES_REGEX.test(combinedText);
    if (hasHumorCues && !isTechContext && !isSeriousOrEmergency && !isSarcastic) {
      scores.humorous += 0.82;
      signals.push({
        type: langSignalType,
        label: "Lighthearted humor/banter cues",
        weight: 0.82,
      });
    } else if (isSarcastic && !hasAffectiveFrustration && !isSeriousOrEmergency && !hasNegativeOutcome) {
      // Pure dry/wry sarcasm without distress (e.g. "/s" playful exaggeration)
      scores.humorous += 0.68;
    }

    // 7. Happy / Positive Detection (MUST NOT fire on sarcasm!)
    const hasHappyGreeting = Boolean(input.contextFlags?.isGreeting);
    const hasTaskSuccess = Boolean(input.contextFlags?.taskSuccess);
    if (hasTaskSuccess) {
      scores.happy += 0.85;
      signals.push({ type: "contextual_technical", label: "Task milestone succeeded", weight: 0.85 });
    } else if (hasHappyGreeting && !isSarcastic && !hasNegativeOutcome) {
      scores.happy += 0.78;
      signals.push({ type: langSignalType, label: "Warm greeting", weight: 0.78 });
    } else if (!isSarcastic && !isTechContext && (HAPPY_REGEX.test(evalTarget) || (hasPositivePraise && !hasNegativeOutcome))) {
      scores.happy += 0.72;
      signals.push({ type: langSignalType, label: "Positive/appreciative phrasing", weight: 0.72 });
    }

    // 8. Curious Detection (avoid flagging plain technical lookup/bug fix as emotional curiosity unless clearly exploratory)
    if (!isTechContext && CURIOUS_REGEX.test(evalTarget)) {
      scores.curious += 0.68;
      signals.push({ type: langSignalType, label: "Curious/exploratory question", weight: 0.68 });
    } else if (!isTechContext && !hasAffectiveFrustration && /\?$/.test(evalTarget) && qu.intent === "explanatory") {
      scores.curious += 0.56;
      signals.push({ type: "contextual_technical", label: "Explanatory open question", weight: 0.56 });
    }

    // 9. Ordinary Technical / Factual Neutrality Guardrail:
    // Technical questions WITHOUT affective distress stay objective & neutral.
    const isTechnicalOnly =
      isTechContext &&
      !hasAffectiveFrustration &&
      scores.frustrated < 0.5 &&
      scores.confused < 0.7 &&
      scores.concerned < 0.7 &&
      !isSeriousOrEmergency &&
      !isSarcastic;

    if (isTechnicalOnly) {
      scores.neutral = Math.max(scores.neutral, 0.88);
      signals.push({
        type: "contextual_technical",
        label: "Ordinary technical/factual query kept emotionally neutral",
        weight: 0.88,
      });
    }

    // Resolve top category
    let bestEmotion: EmotionCategory = "neutral";
    let bestScore = scores.neutral;
    for (const [cat, score] of Object.entries(scores) as Array<[EmotionCategory, number]>) {
      if (cat === "neutral") continue;
      if (score > bestScore) {
        bestScore = score;
        bestEmotion = cat;
      }
    }

    // Controlled confidence threshold -> default to neutral when below threshold
    const rawConfidence = Math.min(1, Number(bestScore.toFixed(3)));
    const meetsConfidenceThreshold =
      bestEmotion === "neutral" ? rawConfidence >= MIN_EMOTION_CONFIDENCE : rawConfidence >= MIN_EMOTION_CONFIDENCE;
    const finalEmotion: EmotionCategory = meetsConfidenceThreshold ? bestEmotion : "neutral";
    const finalConfidence = meetsConfidenceThreshold
      ? rawConfidence
      : Math.min(0.4, rawConfidence);

    // Apply controlled time + turn decay to prior session mood
    let sessionMood: EmotionCategory = finalEmotion;
    if (finalEmotion === "neutral" && prevState) {
      const elapsedMs = Math.max(0, nowMs - prevState.updatedAt);
      const decayed = this._applyTimeDecay(prevState.confidence, elapsedMs) * DEFAULT_TURN_DECAY;
      if (decayed >= SESSION_DECAY_FLOOR && prevState.mood !== "neutral" && !isTechnicalOnly) {
        sessionMood = prevState.mood;
        signals.push({
          type: "decay_carryover",
          label: `Decayed session mood carryover (${prevState.mood}=${decayed.toFixed(2)})`,
          weight: Number(decayed.toFixed(2)),
        });
      }
    }

    const isExcited =
      Boolean(input.contextFlags?.taskSuccess) ||
      /(!{2,})|\b(wow|awesome|amazing|shandar|zabardast)\b|(शानदार|जबरदस्त)/iu.test(combinedText);
    const prosodyEmotion = mapCategoryToProsodyEmotion(finalEmotion, {
      isExcited,
      isTechnical: isTechnicalOnly,
      isSarcastic,
    });
    const avatarEmotion = mapToAvatarEmotion({
      emotionCategory: finalEmotion,
      prosodyEmotion,
      isHumorous: finalEmotion === "humorous" && !isSarcastic,
      isSarcastic,
      confidence: finalConfidence,
    });

    const guidanceDirective = this._buildGuidanceDirective({
      emotion: finalEmotion,
      sessionMood,
      isTechnicalOrFactual: Boolean(isTechContext),
      isSarcastic,
      isSeriousOrEmergency,
    });

    const result: EmotionAnalysisResult = {
      emotion: finalEmotion,
      sessionMood,
      prosodyEmotion,
      avatarEmotion,
      confidence: finalConfidence,
      meetsConfidenceThreshold,
      language: activeLang,
      isTechnicalOrFactual: Boolean(isTechContext),
      isFrustrated: finalEmotion === "frustrated",
      isConfused: finalEmotion === "confused",
      isHumorous: finalEmotion === "humorous" && !isSarcastic,
      isSarcastic,
      isSeriousOrEmergency,
      signals,
      guidanceDirective,
      timestamp: nowMs,
      source: "text_and_context",
    };

    if (input.recordTurn) {
      this._updateSessionMood(sessionId, result, nowMs);
    }

    return result;
  }

  private _applyTimeDecay(confidence: number, elapsedMs: number): number {
    if (elapsedMs <= 0) return confidence;
    return confidence * Math.pow(0.5, elapsedMs / DEFAULT_HALF_LIFE_MS);
  }

  private _updateSessionMood(
    sessionId: string,
    res: EmotionAnalysisResult,
    nowMs: number,
  ): void {
    const prev = this._sessionMoods.get(sessionId);
    const turnCount = (prev?.turnCount ?? 0) + 1;

    let nextMood = res.emotion;
    let nextConfidence = res.confidence;

    if (res.emotion === "neutral" && prev && prev.mood !== "neutral") {
      const elapsedMs = Math.max(0, nowMs - prev.updatedAt);
      const decayed = this._applyTimeDecay(prev.confidence, elapsedMs) * DEFAULT_TURN_DECAY;
      if (decayed >= SESSION_DECAY_FLOOR) {
        nextMood = prev.mood;
        nextConfidence = Number(decayed.toFixed(3));
      } else {
        nextMood = "neutral";
        nextConfidence = res.confidence;
      }
    }

    const frustrationStreak =
      res.emotion === "frustrated"
        ? (prev?.frustrationStreak ?? 0) + 1
        : res.emotion === "happy" || res.emotion === "calm"
          ? 0
          : Math.max(0, (prev?.frustrationStreak ?? 0) - 1);

    const confusionStreak =
      res.emotion === "confused"
        ? (prev?.confusionStreak ?? 0) + 1
        : res.emotion === "happy"
          ? 0
          : Math.max(0, (prev?.confusionStreak ?? 0) - 1);

    if (this._sessionMoods.size >= MAX_TRACKED_SESSIONS && !this._sessionMoods.has(sessionId)) {
      const oldestKey = this._sessionMoods.keys().next().value;
      if (oldestKey) this._sessionMoods.delete(oldestKey);
    }

    this._sessionMoods.set(sessionId, {
      sessionId,
      mood: nextMood,
      confidence: nextConfidence,
      decayedConfidence: nextConfidence,
      updatedAt: nowMs,
      turnCount,
      frustrationStreak,
      confusionStreak,
      lastLanguage: res.language,
    });
  }

  private _pruneExpiredSessions(nowMs: number): void {
    for (const [sid, st] of this._sessionMoods.entries()) {
      if (nowMs - st.updatedAt > SESSION_TTL_MS) {
        this._sessionMoods.delete(sid);
      }
    }
  }

  private _buildGuidanceDirective(params: {
    emotion: EmotionCategory;
    sessionMood: EmotionCategory;
    isTechnicalOrFactual: boolean;
    isSarcastic: boolean;
    isSeriousOrEmergency: boolean;
  }): string | undefined {
    const { emotion, sessionMood, isTechnicalOrFactual, isSarcastic, isSeriousOrEmergency } = params;
    const effective = emotion !== "neutral" ? emotion : sessionMood;

    if (isSarcastic) {
      return "User appears to be using dry sarcasm around a setback; acknowledge calmly and practically without jokes, defensive tone, or forced cheerfulness.";
    }
    if (effective === "neutral") {
      return undefined;
    }
    if (effective === "frustrated") {
      return isTechnicalOrFactual
        ? "User seems frustrated by recurring issues; acknowledge concisely without lecturing, omit playful banter, and give the clearest direct next diagnostic step."
        : "User appears frustrated; respond calmly, respectfully, and constructively with clear steps without diagnosing feelings or claiming human emotion.";
    }
    if (effective === "confused") {
      return "User appears uncertain or confused; break the explanation into clear, simple, patient steps and confirm what helps most.";
    }
    if (effective === "concerned") {
      return isSeriousOrEmergency
        ? "Serious/critical situation; remain focused, grounded, and directly actionable with zero casual fillers."
        : "User expresses concern; offer steady, reassuring, practical clarity without minimizing the issue or making unsupported emotional claims.";
    }
    if (effective === "humorous") {
      return "User is being lighthearted; match light, respectful wit naturally while keeping factual accuracy intact.";
    }
    if (effective === "happy") {
      return "User tone is positive; respond warmly and clearly without overdoing exclamations.";
    }
    if (effective === "curious") {
      return "User is exploring inquisitively; answer clearly with helpful insight and logical next threads.";
    }
    if (effective === "calm") {
      return "Keep pacing relaxed, steady, and unobtrusive.";
    }
    return undefined;
  }
}

export const emotionMoodAnalyzer = new EmotionMoodAnalyzer();
