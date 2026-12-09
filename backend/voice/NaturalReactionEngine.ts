/**
 * MYRAA — NaturalReactionEngine
 *
 * Evaluates contextual cues and injects subtle, natural reactions and playful banter:
 *
 *   1. Context Classification:
 *      - Serious / Emergency: Halted, safety alarms, shutdown -> NO reactions, NO laughter.
 *      - Error / Bug / Exception: Supportive, calm, no laughing, focused fix.
 *      - Factual / Technical: Calculations, paths, status codes -> NO fillers, direct accuracy.
 *      - Casual / Banter / Compliment / Joke: Warm, expressive, slightly playful companion.
 *
 *   2. Subtle Reactions:
 *      - "hmm...", "ohh...", "aha...", "achha...", "wait...", "haha...", "arre waah!"
 *
 *   3. Personality & Friendly Banter:
 *      - Warm + Intelligent + Expressive + Slightly Playful + Respectful.
 *      - Gentle teasing / shy reactions:
 *        "arey, aisa bhi kya 😄"
 *        "ohh, ye toh interesting tha..."
 *        "haha, achha ji..."
 *
 *   4. Safety & Invariant:
 *      - Non-sexual, non-romantic companion boundaries strictly preserved.
 */

import {
  type ActiveLanguage,
  LANGUAGE_PROFILES,
} from "./LanguageProfile.ts";
import type { EmotionState } from "./ProsodyTypes.ts";
import {
  DEFAULT_PERSONALITY_MODE,
  computeEffectiveTraitVector,
  getPersonalityModeDefinition,
  isTechnicalOrSeriousContext,
  normalizePersonalityMode,
  normalizeTraitOverrides,
  type PersonalityModeId,
  type PersonalityTraitVector,
} from "../personality/PersonalityModes.ts";

export interface ReactionContext {
  userPrompt?: string;
  isError?: boolean;
  isEmergency?: boolean;
  isFactual?: boolean;
  isCode?: boolean;
  isTechnical?: boolean;
  isSerious?: boolean;
  isGreeting?: boolean;
  taskSuccess?: boolean;
  forceNoReaction?: boolean;
  personalityMode?: PersonalityModeId;
  traitOverrides?: Partial<PersonalityTraitVector>;
}

export interface ReactionDecisionResult {
  allowed: boolean;
  reaction: string | null;
  reactionType: "acknowledgement" | "reaction" | "banter" | "shy" | "laughter" | null;
  hasLaughter: boolean;
  laughterToken: string | null;
  isPlayful: boolean;
  mode: PersonalityModeId;
  reactionFrequency: number;
  reason: string;
}

export class NaturalReactionEngine {
  private static instance: NaturalReactionEngine;

  private recentReactions: string[] = [];
  private lastTurnHadReaction = false;
  private consecutiveReactionCount = 0;
  private turnsSinceLastReaction = 99;
  private _activeMode: PersonalityModeId = DEFAULT_PERSONALITY_MODE;
  private _traitOverrides?: Partial<PersonalityTraitVector>;
  private readonly maxReactionHistory = 6;
  private readonly reactionCooldownTurns = 2;

  public static getInstance(): NaturalReactionEngine {
    if (!NaturalReactionEngine.instance) {
      NaturalReactionEngine.instance = new NaturalReactionEngine();
    }
    return NaturalReactionEngine.instance;
  }

  public setPersonalityMode(
    mode: PersonalityModeId,
    traitOverrides?: Partial<PersonalityTraitVector>,
  ): void {
    this._activeMode = normalizePersonalityMode(mode) ?? DEFAULT_PERSONALITY_MODE;
    this._traitOverrides = normalizeTraitOverrides(traitOverrides);
  }

  public getPersonalityMode(): PersonalityModeId {
    return this._activeMode;
  }

  public getTraitOverrides(): Partial<PersonalityTraitVector> | undefined {
    return this._traitOverrides ? { ...this._traitOverrides } : undefined;
  }

  public resetState(preserveMode = false): void {
    this.recentReactions = [];
    this.lastTurnHadReaction = false;
    this.consecutiveReactionCount = 0;
    this.turnsSinceLastReaction = 99;
    if (!preserveMode) {
      this._activeMode = DEFAULT_PERSONALITY_MODE;
      this._traitOverrides = undefined;
    }
  }

  /**
   * Decide whether to add a subtle reaction, light banter, or laughter
   * according to safety guards and the active personality mode / trait vector.
   */
  public decideReaction(
    text: string,
    emotion: EmotionState,
    language: ActiveLanguage,
    context?: ReactionContext
  ): ReactionDecisionResult {
    const combined = `${context?.userPrompt || ""} ${text}`.toLowerCase();
    const configuredMode = normalizePersonalityMode(context?.personalityMode) ?? this._activeMode;

    const resetStreak = () => {
      this.lastTurnHadReaction = false;
      this.consecutiveReactionCount = 0;
      this.turnsSinceLastReaction++;
    };

    // ── 1. HARD GUARDS: Serious situations, emergencies, errors, factual queries ──
    if (context?.forceNoReaction) {
      resetStreak();
      return {
        allowed: false,
        reaction: null,
        reactionType: null,
        hasLaughter: false,
        laughterToken: null,
        isPlayful: false,
        mode: configuredMode,
        reactionFrequency: getPersonalityModeDefinition(configuredMode).traits.reactionFrequency,
        reason: "Forced no reaction",
      };
    }

    if (context?.isEmergency || /emergency|danger|shutdown|reboot|crash|critical|alert/i.test(combined)) {
      resetStreak();
      return {
        allowed: false,
        reaction: null,
        reactionType: null,
        hasLaughter: false,
        laughterToken: null,
        isPlayful: false,
        mode: "professional",
        reactionFrequency: 0,
        reason: "Emergency / critical context prohibits reactions",
      };
    }

    if (context?.isError || /error|exception|fail|traceback|syntaxerror|typeerror|rejection/i.test(combined)) {
      resetStreak();
      return {
        allowed: false,
        reaction: null,
        reactionType: null,
        hasLaughter: false,
        laughterToken: null,
        isPlayful: false,
        mode: "professional",
        reactionFrequency: 0,
        reason: "Error debugging context prohibits laughter and casual fillers",
      };
    }

    if (context?.isFactual || context?.isCode || this.isStrictlyFactualOrCode(text, context?.userPrompt)) {
      resetStreak();
      return {
        allowed: false,
        reaction: null,
        reactionType: null,
        hasLaughter: false,
        laughterToken: null,
        isPlayful: false,
        mode: "professional",
        reactionFrequency: 0,
        reason: "Factual/technical query requires direct concise answer without filler",
      };
    }

    // ── 1b. TECHNICAL / SERIOUS PRIORITY MODE RESOLUTION ────────────────────
    const isTechOrSerious = isTechnicalOrSeriousContext(combined, {
      isTechnical: context?.isTechnical,
      isCode: context?.isCode,
      isError: context?.isError,
      isEmergency: context?.isEmergency,
      isSerious: context?.isSerious,
    });
    const effectiveMode: PersonalityModeId = isTechOrSerious ? "professional" : configuredMode;
    const modeDef = getPersonalityModeDefinition(effectiveMode);
    const effectiveTraits = computeEffectiveTraitVector(
      effectiveMode,
      isTechOrSerious ? undefined : (context?.traitOverrides ?? this._traitOverrides),
    );
    const policy = modeDef.reactionPolicy;

    // Professional mode or ultra-low reactionFrequency suppresses casual reactions & laughter
    if (!policy.allowSubtleReactions || effectiveTraits.reactionFrequency <= 0.1) {
      resetStreak();
      return {
        allowed: false,
        reaction: null,
        reactionType: null,
        hasLaughter: false,
        laughterToken: null,
        isPlayful: false,
        mode: effectiveMode,
        reactionFrequency: effectiveTraits.reactionFrequency,
        reason: `${modeDef.label} mode suppresses casual fillers, banter, and laughter`,
      };
    }

    // ── 2. LAUGHTER DECISION: Playful / Humor moments ONLY ───────────────────
    let hasLaughter = false;
    let laughterToken: string | null = null;

    const humorCues = /(haha|joke|jokes|funny|chutkula|hasi|laugh|hilarious|playful|mazedar|चुटकुला|मजेदार|हाहा|हंसी|হাসি|মজার|ふふ|ジョーク|சிரிப்பு|హాస్యం|шутка|смешно)/i;
    if (
      policy.allowLaughter &&
      effectiveTraits.humor >= 0.3 &&
      (emotion === "happy" || emotion === "excited") &&
      humorCues.test(combined)
    ) {
      hasLaughter = true;
      laughterToken = LANGUAGE_PROFILES[language].laughterToken;
    }

    // ── 3. MODE-AWARE COOLDOWN & TURN BUDGETING ──────────────────────────────
    const effectiveMaxConsecutive =
      effectiveTraits.reactionFrequency >= 0.7
        ? Math.max(policy.maxConsecutiveReactions, 2)
        : 1;
    const effectiveCooldown =
      effectiveTraits.reactionFrequency >= 0.7 ? 0 : policy.minCooldownTurns;

    const streakExhausted = this.consecutiveReactionCount >= effectiveMaxConsecutive;
    const withinCooldown =
      this.lastTurnHadReaction &&
      (streakExhausted || this.turnsSinceLastReaction < effectiveCooldown);

    if (withinCooldown) {
      resetStreak();
      return {
        allowed: false,
        reaction: null,
        reactionType: null,
        hasLaughter,
        laughterToken,
        isPlayful: false,
        mode: effectiveMode,
        reactionFrequency: effectiveTraits.reactionFrequency,
        reason: `Turn cooldown (${effectiveMode}): reaction skipped to prevent filler overuse`,
      };
    }

    // ── 4. LIGHT PLAYFUL BANTER & SHY REACTIONS ─────────────────────────────
    const profile = LANGUAGE_PROFILES[language];
    const authConfig = profile.authenticityConfig;

    const teasingComplimentCues = /(tareef|smart|genius|cute|sweet|pretty|beautiful|good girl|love you|pasand|tease|kya baat|aisa bhi kya|aisa kyu|heroine|naughty|chalu)/i;
    const isTeasingMoment = teasingComplimentCues.test(combined);

    if (
      isTeasingMoment &&
      policy.allowPlayfulBanter &&
      effectiveTraits.humor >= 0.3 &&
      authConfig?.playfulBanter &&
      authConfig.playfulBanter.length > 0
    ) {
      const banterCandidates = authConfig.playfulBanter.filter((b) => this.isEligible(b));
      if (banterCandidates.length > 0) {
        const banter = banterCandidates[Math.floor(Math.random() * banterCandidates.length)];
        this.recordUsage(banter);
        this.lastTurnHadReaction = true;
        this.consecutiveReactionCount++;
        this.turnsSinceLastReaction = 0;
        return {
          allowed: true,
          reaction: banter,
          reactionType: "banter",
          hasLaughter,
          laughterToken,
          isPlayful: true,
          mode: effectiveMode,
          reactionFrequency: effectiveTraits.reactionFrequency,
          reason: `Light playful banter match (${effectiveMode} mode)`,
        };
      }
    }

    // ── 5. SUBTLE EMOTIONAL / CONVERSATIONAL REACTIONS ───────────────────────
    const allowThisEmotion =
      emotion !== "neutral" ||
      (policy.allowNeutralReactions && effectiveTraits.reactionFrequency >= 0.7);

    if (allowThisEmotion) {
      const rawCandidates =
        emotion !== "neutral"
          ? profile.fillersByEmotion[emotion] || []
          : (policy.preferSupportiveAcknowledgements
              ? [...(profile.fillersByEmotion.calm || []), ...(profile.fillersByEmotion.curious || [])]
              : [...(profile.fillersByEmotion.happy || []), ...(profile.fillersByEmotion.curious || [])]);

      const eligible = rawCandidates.filter((c) => this.isEligible(c));

      if (eligible.length > 0) {
        const reaction = eligible[Math.floor(Math.random() * eligible.length)];
        this.recordUsage(reaction);
        this.lastTurnHadReaction = true;
        this.consecutiveReactionCount++;
        this.turnsSinceLastReaction = 0;
        return {
          allowed: true,
          reaction,
          reactionType: "reaction",
          hasLaughter,
          laughterToken,
          isPlayful:
            (emotion === "happy" || emotion === "excited") &&
            policy.allowPlayfulBanter &&
            effectiveTraits.humor >= 0.3,
          mode: effectiveMode,
          reactionFrequency: effectiveTraits.reactionFrequency,
          reason: `Mode-aware reaction (${effectiveMode}) for ${emotion}`,
        };
      }
    }

    resetStreak();
    return {
      allowed: false,
      reaction: null,
      reactionType: null,
      hasLaughter,
      laughterToken,
      isPlayful: false,
      mode: effectiveMode,
      reactionFrequency: effectiveTraits.reactionFrequency,
      reason: "No eligible reaction or neutral context",
    };
  }

  // ── PRIVATE HELPERS ───────────────────────────────────────────────────────

  private isEligible(candidate: string): boolean {
    const clean = candidate.toLowerCase().replace(/[^\p{L}]/gu, "");
    const recent = this.recentReactions.slice(-this.reactionCooldownTurns);
    return !recent.some((r) => r.toLowerCase().replace(/[^\p{L}]/gu, "") === clean);
  }

  private recordUsage(candidate: string): void {
    this.recentReactions.push(candidate);
    if (this.recentReactions.length > this.maxReactionHistory) {
      this.recentReactions.shift();
    }
  }

  private isStrictlyFactualOrCode(text: string, userPrompt?: string): boolean {
    const combined = `${userPrompt || ""} ${text}`.toLowerCase();
    if (/```|npm |git |pip |import |export |const |function |class /i.test(text)) {
      return true;
    }
    if (
      /\b(what is \d+|calculate|formula|square root|git status|cpu usage|memory usage|file path|port number|ip address)\b/i.test(
        combined
      )
    ) {
      return true;
    }
    return false;
  }
}

export const naturalReactionEngine = NaturalReactionEngine.getInstance();
