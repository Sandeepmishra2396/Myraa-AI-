/**
 * MYRAA — Phase 1: Core Personality Engine
 * PersonalityTypes
 *
 * Canonical contracts for Myraa's identity, allow-listed persona configuration,
 * unified language resolution, and trusted prompt composition.
 *
 * Security Invariant:
 *   - Trusted persona directives are built STRICTLY from validated, allow-listed settings.
 *   - Arbitrary user-written custom instructions (e.g., customPromptPrefix, customInstructions)
 *     are NEVER promoted into trusted system instructions; they remain fenced as untrusted data.
 */

import type { ActiveLanguage } from "../voice/LanguageProfile.ts";
import type {
  VerbosityLevel,
  FormalityLevel,
  EmotionalTone,
} from "../companion/CompanionPersonaTypes.ts";
import type {
  PersonalityModeId,
  PersonalityTraitVector,
} from "./PersonalityModes.ts";
import type { EmotionAnalysisResult } from "./EmotionMoodAnalyzer.ts";
import type { GeminiVoicePreset, ResolvedVoicePersonalityProfile } from "./VoicePersonalityConfig.ts";

export interface AssistantIdentity {
  name: string;
  aliases: string[];
  disallowedNames: string[];
}

export interface UserIdentityConfig {
  /** Configured display name of the user (never hardcoded in BASE_INSTRUCTIONS). */
  userName?: string;
  isExternal: boolean;
}

export interface PersonalityCommunicationStyle {
  verbosity: VerbosityLevel;
  formality: FormalityLevel;
  emotionalTone: EmotionalTone;
}

export type LanguageResolutionSource =
  | "explicit_turn"
  | "language_manager_preference"
  | "language_manager_session"
  | "persona_store"
  | "default";

export interface ResolvedLanguagePolicy {
  language: ActiveLanguage;
  source: LanguageResolutionSource;
  isExplicitOverride: boolean;
  /** True when the user explicitly forced a language (vs auto-detect). */
  isLocked: boolean;
  /** Recorded conflict notes when two sources disagreed before resolution. */
  conflictsResolved: string[];
}

export type ModeResolutionSource =
  | "technical_priority"
  | "explicit_turn"
  | "persona_store"
  | "default";

export interface ResolvedPersonalityMode {
  mode: PersonalityModeId;
  configuredMode: PersonalityModeId;
  label: string;
  description: string;
  traits: PersonalityTraitVector;
  source: ModeResolutionSource;
  isTechnicalOrSeriousOverride: boolean;
  isExplicitOverride: boolean;
}

export interface TrustedPersonalityProfile {
  assistant: AssistantIdentity;
  user: UserIdentityConfig;
  mode: ResolvedPersonalityMode;
  voice: ResolvedVoicePersonalityProfile;
  emotion?: EmotionAnalysisResult;
  communicationStyle: PersonalityCommunicationStyle;
  languagePolicy: ResolvedLanguagePolicy;
  avatarStyle: "idle" | "talking" | "thinking";
  source: "companion_persona_store" | "default";
  updatedAt: string;
}

export interface SanitizedCustomPersonaNote {
  present: boolean;
  sanitizedText?: string;
  omittedDueToSecurity: boolean;
  redactions: number;
  defanged: number;
}

export interface PersonalityResolutionOptions {
  query?: string;
  sessionId?: string;
  ownerId?: string;
  userId?: string;
  userName?: string;
  isExternal?: boolean;
  explicitLanguage?: string;
  explicitVerbosity?: VerbosityLevel;
  explicitMode?: PersonalityModeId;
  explicitVoicePreset?: GeminiVoicePreset;
  emotionAnalysis?: EmotionAnalysisResult;
  recordEmotionTurn?: boolean;
  isTechnical?: boolean;
  isCode?: boolean;
  isError?: boolean;
  isEmergency?: boolean;
  isSerious?: boolean;
}

export interface ComposedPersonalityPrompt {
  /** Trusted directive built solely from validated, allow-listed fields. */
  trustedDirective: string;
  /** Authoritative active language directive (unified across LanguageManager & Persona). */
  languageDirective: string;
  /** Optional fenced untrusted custom note (NEVER promoted to trusted instructions). */
  untrustedCustomNoteCard?: string;
  /** Resolved allow-listed profile used to build the prompt. */
  profile: TrustedPersonalityProfile;
  /** Sanitization metadata for any custom prompt note. */
  customNote: SanitizedCustomPersonaNote;
  /** Deterministic hash of the resolved trusted profile for cache/session checks. */
  versionHash: string;
}

export interface PersonalityUpdateEvent {
  reason: "persona_updated" | "language_updated" | "persona_reset";
  language?: string;
  mode?: PersonalityModeId;
  voicePreset?: GeminiVoicePreset;
  updatedFields?: string[];
  ownerId?: string;
  timestamp: string;
}

export type PersonalityUpdateListener = (event: PersonalityUpdateEvent) => void | Promise<void>;

// ── Pure Cue & Alias Normalization Helpers (Zero-dependency) ────────────────

const SUPPORTED_ACTIVE_LANGUAGES = new Set<ActiveLanguage>([
  "hindi",
  "english",
  "hinglish",
  "bengali",
  "bhojpuri",
  "maithili",
  "japanese",
  "tamil",
  "telugu",
  "russian",
]);

const LANGUAGE_ALIASES: Record<string, ActiveLanguage> = {
  en: "english",
  "en-us": "english",
  "en-gb": "english",
  "en-in": "english",
  hi: "hindi",
  "hi-in": "hindi",
  "hi-latn": "hinglish",
};

export function normalizeActiveLanguage(raw?: string | null): ActiveLanguage | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === "auto") return undefined;
  if (SUPPORTED_ACTIVE_LANGUAGES.has(clean as ActiveLanguage)) {
    return clean as ActiveLanguage;
  }
  return LANGUAGE_ALIASES[clean];
}

export function detectExplicitLanguageCue(query?: string): ActiveLanguage | undefined {
  if (!query || typeof query !== "string") return undefined;
  const q = query.toLowerCase();
  if (/\b(speak in english|in english|english me|reply in english|answer in english)\b/i.test(q)) {
    return "english";
  }
  if (/\b(hindi me bolo|speak in hindi|in hindi|hindi me jawab do)\b/i.test(q)) {
    return "hindi";
  }
  if (/\b(hinglish me|in hinglish|speak in hinglish)\b/i.test(q)) {
    return "hinglish";
  }
  if (/\b(bhojpuri me|in bhojpuri)\b/i.test(q)) {
    return "bhojpuri";
  }
  if (/\b(maithili me|in maithili)\b/i.test(q)) {
    return "maithili";
  }
  if (/\b(bengali me|in bengali|bangla me|in bangla)\b/i.test(q)) {
    return "bengali";
  }
  if (/\b(in japanese|japanese me)\b/i.test(q)) {
    return "japanese";
  }
  if (/\b(in tamil|tamil me)\b/i.test(q)) {
    return "tamil";
  }
  if (/\b(in telugu|telugu me)\b/i.test(q)) {
    return "telugu";
  }
  if (/\b(in russian|russian me)\b/i.test(q)) {
    return "russian";
  }
  return undefined;
}

export function detectExplicitVerbosityCue(query?: string): VerbosityLevel | undefined {
  if (!query || typeof query !== "string") return undefined;
  const q = query.toLowerCase();
  if (/\b(be concise|concise answer|briefly|short answer|keep it short|in brief|short me bolo)\b/i.test(q)) {
    return "concise";
  }
  if (/\b(detailed explanation|in detail|detailed answer|step by step explanation|detail me samjhao)\b/i.test(q)) {
    return "detailed";
  }
  return undefined;
}
