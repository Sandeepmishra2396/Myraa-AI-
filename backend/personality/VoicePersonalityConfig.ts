/**
 * MYRAA — Phase 5: Voice Personality Integration
 * VoicePersonalityConfig
 *
 * Maps the six canonical personality modes (friendly, playful, caring, witty,
 * professional, expressive) and active emotions/languages onto ONLY verified,
 * provider-supported voice parameters:
 *
 *   1. Gemini Live / Native Audio (@google/genai PrebuiltVoiceConfig):
 *      - Supported control: prebuiltVoiceConfig.voiceName
 *        (Aoede, Puck, Kore, Charon, Fenrir, Leda, Orus, Zephyr) + style/turn
 *        prompt directives. Changing voiceName on an active Gemini Live WebSocket
 *        requires session connect / safe post-turn rotation.
 *      - Unsupported natively: raw numeric rate/pitch fields on PrebuiltVoiceConfig.
 *
 *   2. VoiceSynthesizer Formant PCM & SSML:
 *      - Supported controls: rateMultiplier, pitchMultiplier, pauseScale,
 *        warmth envelope, sentence-ending pitch contour.
 *
 *   3. Browser Web Speech API (SpeechSynthesisUtterance in ChatInterface):
 *      - Supported controls: rate, pitch, lang (BCP-47 locale), matching voice selection.
 */

import type { ActiveLanguage } from "../voice/LanguageProfile.ts";
import { LANGUAGE_PROFILES } from "../voice/LanguageProfile.ts";
import type { EmotionState } from "../voice/ProsodyTypes.ts";
import type { EmotionAnalysisResult } from "./EmotionMoodAnalyzer.ts";
import {
  DEFAULT_PERSONALITY_MODE,
  PERSONALITY_MODES,
  getPersonalityModeDefinition,
  type PersonalityModeId,
  type PersonalityTraitVector,
  computeEffectiveTraitVector,
} from "./PersonalityModes.ts";

export const SUPPORTED_GEMINI_VOICE_PRESETS = [
  "Aoede",
  "Puck",
  "Kore",
  "Charon",
  "Fenrir",
  "Leda",
  "Orus",
  "Zephyr",
] as const;

export type GeminiVoicePreset = (typeof SUPPORTED_GEMINI_VOICE_PRESETS)[number];

export type VoiceWarmthStyle = "warm" | "gentle" | "bright" | "calm" | "clear";
export type VoicePacingPreference = "short" | "medium" | "detailed";

export interface ModeVoiceProfile {
  mode: PersonalityModeId;
  defaultVoicePreset: GeminiVoicePreset;
  voiceDescription: string;
  rateMultiplier: number;
  pitchMultiplier: number;
  pauseScale: number;
  warmth: VoiceWarmthStyle;
  defaultPacing: VoicePacingPreference;
  speakingStyle: string;
}

export interface VoiceProviderCapabilities {
  geminiLive: {
    voicePresetSupported: true;
    midSessionVoiceSwitchRequiresRotation: true;
    styleViaPromptSupported: true;
    nativeRateControlSupported: false;
    nativePitchControlSupported: false;
    pcmPlaybackRateLocked: 1.0;
  };
  voiceSynthesizerFormant: {
    rateSupported: true;
    pitchSupported: true;
    pauseScaleSupported: true;
    warmthEnvelopeSupported: true;
    sentenceEndingContourSupported: true;
  };
  webSpeechSynthesis: {
    rateSupported: true;
    pitchSupported: true;
    langSupported: true;
  };
}

export const VOICE_PROVIDER_CAPABILITIES: VoiceProviderCapabilities = {
  geminiLive: {
    voicePresetSupported: true,
    midSessionVoiceSwitchRequiresRotation: true,
    styleViaPromptSupported: true,
    nativeRateControlSupported: false,
    nativePitchControlSupported: false,
    pcmPlaybackRateLocked: 1.0,
  },
  voiceSynthesizerFormant: {
    rateSupported: true,
    pitchSupported: true,
    pauseScaleSupported: true,
    warmthEnvelopeSupported: true,
    sentenceEndingContourSupported: true,
  },
  webSpeechSynthesis: {
    rateSupported: true,
    pitchSupported: true,
    langSupported: true,
  },
};

export const MODE_VOICE_PROFILES: Record<PersonalityModeId, ModeVoiceProfile> = {
  friendly: {
    mode: "friendly",
    defaultVoicePreset: "Aoede",
    voiceDescription: "Warm, clear, welcoming conversational voice",
    rateMultiplier: 1.0,
    pitchMultiplier: 1.0,
    pauseScale: 1.0,
    warmth: "warm",
    defaultPacing: "medium",
    speakingStyle: "warm, approachable, polite conversational cadence with balanced natural pauses",
  },
  playful: {
    mode: "playful",
    defaultVoicePreset: "Zephyr",
    voiceDescription: "Bright, upbeat, lighthearted voice",
    rateMultiplier: 1.06,
    pitchMultiplier: 1.05,
    pauseScale: 0.94,
    warmth: "bright",
    defaultPacing: "medium",
    speakingStyle: "lighthearted, lively, smiling rhythm with brisk comedic timing",
  },
  caring: {
    mode: "caring",
    defaultVoicePreset: "Leda",
    voiceDescription: "Gentle, soothing, empathetic voice",
    rateMultiplier: 0.94,
    pitchMultiplier: 0.97,
    pauseScale: 1.24,
    warmth: "gentle",
    defaultPacing: "medium",
    speakingStyle: "calm, patient, soothing, attentive cadence with unhurried supportive pauses",
  },
  witty: {
    mode: "witty",
    defaultVoicePreset: "Puck",
    voiceDescription: "Crisp, expressive, quick-minded voice",
    rateMultiplier: 1.05,
    pitchMultiplier: 1.01,
    pauseScale: 0.90,
    warmth: "clear",
    defaultPacing: "short",
    speakingStyle: "crisp, agile, wry conversational delivery with punchy timing and zero rambling",
  },
  professional: {
    mode: "professional",
    defaultVoicePreset: "Kore",
    voiceDescription: "Composed, articulate, objective technical voice",
    rateMultiplier: 1.0,
    pitchMultiplier: 1.0,
    pauseScale: 0.86,
    warmth: "clear",
    defaultPacing: "short",
    speakingStyle: "composed, focused, articulate, steady technical delivery with zero casual fillers",
  },
  expressive: {
    mode: "expressive",
    defaultVoicePreset: "Aoede",
    voiceDescription: "Rich, dynamic, conversational voice",
    rateMultiplier: 1.04,
    pitchMultiplier: 1.04,
    pauseScale: 1.12,
    warmth: "warm",
    defaultPacing: "medium",
    speakingStyle: "richly modulated, dynamic conversational expression with natural vocal emphasis",
  },
};

export interface ResolvedVoicePersonalityProfile {
  mode: PersonalityModeId;
  configuredMode: PersonalityModeId;
  voicePreset: GeminiVoicePreset;
  voicePresetSource: "explicit_preference" | "language_profile" | "mode_default";
  language: ActiveLanguage;
  locale: string;
  iso639Language: string;
  rateMultiplier: number;
  pitchMultiplier: number;
  pauseScale: number;
  warmth: VoiceWarmthStyle;
  defaultPacing: VoicePacingPreference;
  speakingStyle: string;
  allowReactions: boolean;
  allowLaughter: boolean;
  isTechnicalOrSeriousOverride: boolean;
  emotionApplied: EmotionState;
  capabilities: VoiceProviderCapabilities;
}

const PRESET_LOOKUP = new Map<string, GeminiVoicePreset>(
  SUPPORTED_GEMINI_VOICE_PRESETS.map((v) => [v.toLowerCase(), v]),
);

/**
 * Validates and canonicalizes a prebuilt Gemini voice preset name.
 */
export function normalizeGeminiVoicePreset(raw?: unknown): GeminiVoicePreset | undefined {
  if (typeof raw !== "string") return undefined;
  return PRESET_LOOKUP.get(raw.trim().toLowerCase());
}

/**
 * Maps MYRAA ActiveLanguage IDs cleanly to ISO 639-1 codes accepted by SpeechConfig.languageCode.
 */
export function mapActiveLanguageToIso639(language: ActiveLanguage): string {
  switch (language) {
    case "hindi":
    case "hinglish":
    case "bhojpuri":
    case "maithili":
      return "hi";
    case "bengali":
      return "bn";
    case "japanese":
      return "ja";
    case "tamil":
      return "ta";
    case "telugu":
      return "te";
    case "russian":
      return "ru";
    case "english":
    default:
      return "en";
  }
}

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Number(Math.max(min, Math.min(max, val)).toFixed(2));
}

export function resolveVoicePersonalityProfile(params: {
  mode?: PersonalityModeId;
  configuredMode?: PersonalityModeId;
  traitOverrides?: Partial<PersonalityTraitVector>;
  explicitVoicePreset?: unknown;
  language?: ActiveLanguage;
  emotion?: EmotionState;
  emotionAnalysis?: EmotionAnalysisResult;
  isTechnicalOrSeriousOverride?: boolean;
}): ResolvedVoicePersonalityProfile {
  const isTechOrSerious = Boolean(params.isTechnicalOrSeriousOverride);
  const configuredMode = params.configuredMode ?? params.mode ?? DEFAULT_PERSONALITY_MODE;
  const effectiveMode: PersonalityModeId = isTechOrSerious
    ? "professional"
    : (params.mode ?? configuredMode);

  const language: ActiveLanguage = params.language ?? "hindi";
  const langProfile = LANGUAGE_PROFILES[language] ?? LANGUAGE_PROFILES.hindi;
  const modeDef = getPersonalityModeDefinition(effectiveMode);
  const modeVoice = MODE_VOICE_PROFILES[effectiveMode] ?? MODE_VOICE_PROFILES.friendly;
  const effectiveTraits = computeEffectiveTraitVector(
    effectiveMode,
    isTechOrSerious ? undefined : params.traitOverrides,
  );

  // Voice preset precedence:
  //   1. Explicit allow-listed voicePreset configured by user (except preserve native Kore on Japanese if unset)
  //   2. Dedicated language voice override when LanguageProfile specifies a non-default voice (e.g. Japanese -> Kore)
  //   3. Personality mode default preset
  const explicitPreset = normalizeGeminiVoicePreset(params.explicitVoicePreset);
  const langGeminiVoice = normalizeGeminiVoicePreset(langProfile.ttsConfig.geminiVoice);
  let voicePreset: GeminiVoicePreset = modeVoice.defaultVoicePreset;
  let voicePresetSource: "explicit_preference" | "language_profile" | "mode_default" = "mode_default";

  if (explicitPreset) {
    voicePreset = explicitPreset;
    voicePresetSource = "explicit_preference";
  } else if (langGeminiVoice && langGeminiVoice !== "Aoede") {
    voicePreset = langGeminiVoice;
    voicePresetSource = "language_profile";
  }

  // Emotion synchronization with EmotionMoodAnalyzer + SpeechProsodyEngine
  let emotionApplied: EmotionState = params.emotion ?? "neutral";
  if (!params.emotion && params.emotionAnalysis?.meetsConfidenceThreshold) {
    emotionApplied = params.emotionAnalysis.prosodyEmotion;
  }
  if (isTechOrSerious) {
    // Technical / critical / serious priority never sounds jokey or over-excited
    if (
      emotionApplied === "happy" ||
      emotionApplied === "excited"
    ) {
      emotionApplied = "neutral";
    }
  }

  let rateMultiplier = modeVoice.rateMultiplier;
  let pitchMultiplier = modeVoice.pitchMultiplier;
  let pauseScale = modeVoice.pauseScale;
  let warmth = modeVoice.warmth;
  let speakingStyle = modeVoice.speakingStyle;

  if (!isTechOrSerious && effectiveMode !== "professional") {
    if (
      params.emotion !== "calm" &&
      (emotionApplied === "concerned" ||
        params.emotionAnalysis?.emotion === "frustrated" ||
        params.emotionAnalysis?.emotion === "concerned" ||
        params.emotionAnalysis?.emotion === "confused")
    ) {
      // Empathetic/de-escalating slowdown regardless of upbeat baseline mode
      rateMultiplier = Math.min(rateMultiplier, 0.96);
      pitchMultiplier = Math.min(pitchMultiplier, 0.98);
      pauseScale = Math.max(pauseScale, 1.12);
      warmth = effectiveMode === "caring" ? "gentle" : "calm";
      speakingStyle = `${modeVoice.speakingStyle}; soften pacing gently and respond calmly without forced humor`;
    } else if (emotionApplied === "excited") {
      rateMultiplier *= 1.03;
      pitchMultiplier *= 1.02;
    } else if (emotionApplied === "calm") {
      // Do not stack extra slowdown below baseline calm (0.92x); normalize upbeat modes to calm ceiling
      rateMultiplier = Math.min(rateMultiplier, 1.0);
      pitchMultiplier = Math.min(pitchMultiplier, 1.0);
      pauseScale = Math.max(pauseScale, 1.15);
      warmth = effectiveMode === "caring" ? "gentle" : "calm";
    }
  } else {
    speakingStyle = MODE_VOICE_PROFILES.professional.speakingStyle;
    warmth = "clear";
  }

  const allowReactions =
    !isTechOrSerious &&
    modeDef.reactionPolicy.allowSubtleReactions &&
    effectiveTraits.reactionFrequency > 0.1;
  const allowLaughter =
    !isTechOrSerious &&
    modeDef.reactionPolicy.allowLaughter &&
    effectiveTraits.humor >= 0.3 &&
    params.emotionAnalysis?.emotion !== "frustrated" &&
    params.emotionAnalysis?.emotion !== "concerned" &&
    params.emotionAnalysis?.emotion !== "confused";

  return {
    mode: effectiveMode,
    configuredMode,
    voicePreset,
    voicePresetSource,
    language,
    locale: langProfile.locale,
    iso639Language: mapActiveLanguageToIso639(language),
    rateMultiplier: clamp(rateMultiplier, 0.85, 1.2),
    pitchMultiplier: clamp(pitchMultiplier, 0.9, 1.15),
    pauseScale: clamp(pauseScale, 0.75, 1.4),
    warmth,
    defaultPacing: modeVoice.defaultPacing,
    speakingStyle,
    allowReactions,
    allowLaughter,
    isTechnicalOrSeriousOverride: isTechOrSerious,
    emotionApplied,
    capabilities: VOICE_PROVIDER_CAPABILITIES,
  };
}
