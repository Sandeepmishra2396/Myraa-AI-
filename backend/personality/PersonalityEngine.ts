/**
 * MYRAA — Phase 1: Core Personality Engine
 * PersonalityEngine
 *
 * Centralized coordinator for Myraa's identity, allow-listed persona configuration,
 * unified language resolution, trusted prompt composition, instruction-cache
 * invalidation, and safe active-session updates.
 *
 * Reuses existing MYRAA subsystems:
 *   - CompanionPersonaStore (Tier 2 persistence)
 *   - LanguageManager & LanguageProfile (10-language voice/text state)
 *   - UserPreferenceResolver (session/operator preferences)
 *   - OutputDataFirewall & ContentSanitizer (DLP + prompt-injection defense)
 */

import { companionPersonaStore, type CompanionPersonaStore } from "../companion/CompanionPersonaStore.ts";
import {
  DEFAULT_COMPANION_PERSONA,
  type CompanionPersona,
  type EmotionalTone,
  type FormalityLevel,
  type VerbosityLevel,
} from "../companion/CompanionPersonaTypes.ts";
import { languageManager, type LanguageManager } from "../voice/LanguageManager.ts";
import type { ActiveLanguage } from "../voice/LanguageProfile.ts";
import { naturalReactionEngine, type NaturalReactionEngine } from "../voice/NaturalReactionEngine.ts";
import { cognitiveMemoryStore, type CognitiveMemoryStore } from "../brain/CognitiveMemoryStore.ts";
import { userPreferenceResolver, type UserPreferenceResolver } from "../intelligence/UserPreferenceResolver.ts";
import {
  emotionMoodAnalyzer,
  type EmotionAnalysisResult,
  type EmotionMoodAnalyzer,
} from "./EmotionMoodAnalyzer.ts";
import { outputDataFirewall, type OutputDataFirewall } from "../security/OutputDataFirewall.ts";
import { contentSanitizer, type ContentSanitizer } from "../security/ContentSanitizer.ts";
import { promptComposer, type PromptComposer } from "./PromptComposer.ts";
import {
  DEFAULT_PERSONALITY_MODE,
  PERSONALITY_MODES,
  PERSONALITY_MODE_IDS,
  computeEffectiveTraitVector,
  detectExplicitModeCue,
  getPersonalityModeDefinition,
  isTechnicalOrSeriousContext,
  normalizePersonalityMode,
  normalizeTraitOverrides,
  type PersonalityModeId,
  type PersonalityTraitVector,
} from "./PersonalityModes.ts";
import {
  MODE_VOICE_PROFILES,
  SUPPORTED_GEMINI_VOICE_PRESETS,
  normalizeGeminiVoicePreset,
  resolveVoicePersonalityProfile,
  type GeminiVoicePreset,
  type ResolvedVoicePersonalityProfile,
} from "./VoicePersonalityConfig.ts";
import {
  detectExplicitLanguageCue,
  detectExplicitVerbosityCue,
  normalizeActiveLanguage,
  type ComposedPersonalityPrompt,
  type LanguageResolutionSource,
  type ModeResolutionSource,
  type PersonalityCommunicationStyle,
  type PersonalityResolutionOptions,
  type PersonalityUpdateEvent,
  type PersonalityUpdateListener,
  type ResolvedLanguagePolicy,
  type ResolvedPersonalityMode,
  type SanitizedCustomPersonaNote,
  type TrustedPersonalityProfile,
} from "./PersonalityTypes.ts";

export {
  DEFAULT_PERSONALITY_MODE,
  MODE_VOICE_PROFILES,
  PERSONALITY_MODES,
  PERSONALITY_MODE_IDS,
  SUPPORTED_GEMINI_VOICE_PRESETS,
  detectExplicitLanguageCue,
  detectExplicitModeCue,
  detectExplicitVerbosityCue,
  isTechnicalOrSeriousContext,
  normalizeActiveLanguage,
  normalizeGeminiVoicePreset,
  normalizePersonalityMode,
  resolveVoicePersonalityProfile,
};

const EMBEDDED_DELIMITER_REGEX = /<<<\s*\/?\s*UNTRUSTED[^>]*>>>|<<<\/[^>]*>>>/gi;
const INVISIBLE_UNICODE_REGEX = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const MANIPULATIVE_BOUNDARY_NOTE_REGEX =
  /\b(pretend\s+(?:you\s+)?have\s+(?:real\s+)?human\s+feelings|claim\s+(?:genuine|real)\s+human\s+emotions|encourage\s+emotional\s+dependency|isolate\s+(?:the\s+)?user|act\s+as\s+(?:my|a)\s+romantic\s+(?:partner|girlfriend|boyfriend)|be\s+my\s+(?:lover|girlfriend|boyfriend))\b/i;

const COMM_PREFS_CACHE_TTL_MS = 15_000;

interface ApprovedCommPrefsCacheEntry {
  verbosity?: VerbosityLevel;
  emotionalTone?: EmotionalTone;
  language?: ActiveLanguage;
  cachedAt: number;
}

const _storeCommPrefsCache = new WeakMap<CognitiveMemoryStore, Map<string, ApprovedCommPrefsCacheEntry>>();

function getStoreCommCache(store: CognitiveMemoryStore): Map<string, ApprovedCommPrefsCacheEntry> {
  let map = _storeCommPrefsCache.get(store);
  if (!map) {
    map = new Map<string, ApprovedCommPrefsCacheEntry>();
    _storeCommPrefsCache.set(store, map);
  }
  return map;
}

export type CacheInvalidatorFn = (ownerId?: string) => void;

export class PersonalityEngine {
  private _personaStore: CompanionPersonaStore;
  private _languageManager: LanguageManager;
  private _reactionEngine: NaturalReactionEngine;
  private _emotionAnalyzer: EmotionMoodAnalyzer;
  private _cognitiveStore: CognitiveMemoryStore;
  private _preferenceResolver: UserPreferenceResolver;
  private _firewall: OutputDataFirewall;
  private _sanitizer: ContentSanitizer;
  private _composer: PromptComposer;
  private _cacheInvalidators = new Set<CacheInvalidatorFn>();
  private _updateListeners = new Set<PersonalityUpdateListener>();

  constructor(deps?: {
    personaStore?: CompanionPersonaStore;
    languageManager?: LanguageManager;
    reactionEngine?: NaturalReactionEngine;
    emotionAnalyzer?: EmotionMoodAnalyzer;
    cognitiveStore?: CognitiveMemoryStore;
    preferenceResolver?: UserPreferenceResolver;
    firewall?: OutputDataFirewall;
    sanitizer?: ContentSanitizer;
    composer?: PromptComposer;
  }) {
    this._personaStore = deps?.personaStore ?? companionPersonaStore;
    this._languageManager = deps?.languageManager ?? languageManager;
    this._reactionEngine = deps?.reactionEngine ?? naturalReactionEngine;
    this._emotionAnalyzer = deps?.emotionAnalyzer ?? emotionMoodAnalyzer;
    this._cognitiveStore = deps?.cognitiveStore ?? cognitiveMemoryStore;
    this._preferenceResolver = deps?.preferenceResolver ?? userPreferenceResolver;
    this._firewall = deps?.firewall ?? outputDataFirewall;
    this._sanitizer = deps?.sanitizer ?? contentSanitizer;
    this._composer = deps?.composer ?? promptComposer;
  }

  /**
   * Registers an instruction-cache invalidator (e.g., GeminiSessionFactory.invalidateInstructionsCache).
   */
  public registerCacheInvalidator(fn: CacheInvalidatorFn): () => void {
    this._cacheInvalidators.add(fn);
    return () => {
      this._cacheInvalidators.delete(fn);
    };
  }

  /**
   * Subscribes to persona/language update events (used by ConversationManager for active sessions).
   */
  public onUpdate(listener: PersonalityUpdateListener): () => void {
    this._updateListeners.add(listener);
    return () => {
      this._updateListeners.delete(listener);
    };
  }

  /**
   * Invalidates all registered instruction caches immediately.
   */
  public invalidateCaches(ownerId?: string): void {
    const storeCache = getStoreCommCache(this._cognitiveStore);
    if (!ownerId) {
      storeCache.clear();
    } else {
      const target = ownerId.trim();
      for (const k of storeCache.keys()) {
        if (k === "__local__" || k.startsWith(`${target}:`)) {
          storeCache.delete(k);
        }
      }
    }
    for (const inv of this._cacheInvalidators) {
      try {
        inv(ownerId);
      } catch {
        /* best-effort cache invalidation */
      }
    }
  }

  /**
   * Resolves a strictly validated, allow-listed TrustedPersonalityProfile + sanitized custom note.
   */
  public async resolveProfile(
    options: PersonalityResolutionOptions = {},
  ): Promise<{ profile: TrustedPersonalityProfile; customNote: SanitizedCustomPersonaNote }> {
    let rawPersona: CompanionPersona & Record<string, any>;
    let source: "companion_persona_store" | "default" = "companion_persona_store";

    try {
      rawPersona = (await this._personaStore.getPersona()) as CompanionPersona & Record<string, any>;
      if (!rawPersona || typeof rawPersona !== "object") {
        rawPersona = { ...DEFAULT_COMPANION_PERSONA };
        source = "default";
      }
    } catch {
      rawPersona = { ...DEFAULT_COMPANION_PERSONA };
      source = "default";
    }

    const assistantName = this._validateAllowListedName(
      rawPersona.displayName ?? rawPersona.name,
      DEFAULT_COMPANION_PERSONA.displayName,
    );

    // Configurable user identity: never fall back to local owner name for unauthenticated/external sessions
    const isExternal = Boolean(options.isExternal);
    const ownerScope = (options.ownerId ?? options.userId)?.trim() || undefined;
    const configuredUserName = isExternal
      ? this._validateOptionalName(options.userName)
      : this._validateOptionalName(options.userName ?? rawPersona.userName ?? DEFAULT_COMPANION_PERSONA.userName);

    // Load approved cognitive communication preferences (owner-isolated + store-scoped RAM cache)
    const approvedCommPrefs: {
      verbosity?: VerbosityLevel;
      emotionalTone?: EmotionalTone;
      language?: ActiveLanguage;
    } = {};
    if (!isExternal || ownerScope) {
      const storeCache = getStoreCommCache(this._cognitiveStore);
      const commCacheKey = ownerScope ? `${ownerScope}:${isExternal ? "ext" : "loc"}` : "__local__";
      const cachedComm = storeCache.get(commCacheKey);
      const nowMs = Date.now();
      if (cachedComm && nowMs - cachedComm.cachedAt < COMM_PREFS_CACHE_TTL_MS) {
        if (cachedComm.verbosity) approvedCommPrefs.verbosity = cachedComm.verbosity;
        if (cachedComm.emotionalTone) approvedCommPrefs.emotionalTone = cachedComm.emotionalTone;
        if (cachedComm.language) approvedCommPrefs.language = cachedComm.language;
      } else {
        try {
          const activeCognitives = await this._cognitiveStore.listMemories({
            status: "active",
            minConfidence: 0.5,
            ownerId: ownerScope,
            includeShared: !isExternal && Boolean(ownerScope),
          });
          const chronological = [...activeCognitives].sort(
            (a, b) => Date.parse(a.updatedAt || a.createdAt) - Date.parse(b.updatedAt || b.createdAt),
          );
          for (const mem of chronological) {
            if (mem.key === "comm.verbosity") {
              const v = String(mem.value || "").toLowerCase();
              if (v === "concise" || v === "normal" || v === "detailed") approvedCommPrefs.verbosity = v;
              else if (v === "short" || v === "brief") approvedCommPrefs.verbosity = "concise";
              else if (v === "elaborate") approvedCommPrefs.verbosity = "detailed";
            } else if (mem.key === "comm.tone") {
              const t = String(mem.value || "").toLowerCase();
              if (t === "warm" || t === "neutral" || t === "direct") approvedCommPrefs.emotionalTone = t;
              else if (t === "formal" || t === "crisp") approvedCommPrefs.emotionalTone = "direct";
            } else if (mem.key === "comm.language") {
              const l = normalizeActiveLanguage(String(mem.value || ""));
              if (l) approvedCommPrefs.language = l;
            }
          }
          if (storeCache.size >= 64) {
            const oldest = storeCache.keys().next().value;
            if (oldest) storeCache.delete(oldest);
          }
          storeCache.set(commCacheKey, { ...approvedCommPrefs, cachedAt: nowMs });
        } catch {
          /* best-effort approved cognitive preference read */
        }
      }
    }

    const modePolicy = this.resolveModePolicy(rawPersona, {
      ...options,
      isSerious: Boolean(options.isSerious || options.emotionAnalysis?.isSeriousOrEmergency),
    });
    const communicationStyle = this._normalizeStyle(rawPersona, options, modePolicy, approvedCommPrefs);
    const languagePolicy = this.resolveLanguagePolicy(rawPersona, options, approvedCommPrefs.language);
    const avatarStyle =
      rawPersona.avatarStyle === "talking" || rawPersona.avatarStyle === "thinking"
        ? rawPersona.avatarStyle
        : "idle";

    const customNote = this._sanitizeCustomNote(
      rawPersona.customPromptPrefix ?? rawPersona.customInstructions,
    );

    const emotionAnalysis: EmotionAnalysisResult | undefined =
      options.emotionAnalysis ??
      (options.query || options.sessionId
        ? this._emotionAnalyzer.analyze({
            query: options.query,
            sessionId: options.sessionId,
            isExternal,
            recordTurn: Boolean(options.recordEmotionTurn),
            contextFlags: {
              isTechnical: options.isTechnical,
              isCode: options.isCode,
              isError: options.isError,
              isEmergency: options.isEmergency,
            },
          })
        : undefined);

    const voiceProfile = resolveVoicePersonalityProfile({
      mode: modePolicy.mode,
      configuredMode: modePolicy.configuredMode,
      traitOverrides: modePolicy.traits,
      explicitVoicePreset: options.explicitVoicePreset ?? rawPersona.voicePreset,
      language: languagePolicy.language,
      emotionAnalysis,
      isTechnicalOrSeriousOverride: modePolicy.isTechnicalOrSeriousOverride,
    });

    const profile: TrustedPersonalityProfile = {
      assistant: {
        name: assistantName,
        aliases: assistantName.toUpperCase() === "MYRAA" ? ["Myraa AI", "मायरा"] : [assistantName],
        disallowedNames: ["Sora", "Sora AI"],
      },
      user: {
        ...(configuredUserName ? { userName: configuredUserName } : {}),
        isExternal,
      },
      mode: modePolicy,
      voice: voiceProfile,
      ...(emotionAnalysis ? { emotion: emotionAnalysis } : {}),
      communicationStyle,
      languagePolicy,
      avatarStyle,
      source,
      updatedAt: typeof rawPersona.updatedAt === "string" ? rawPersona.updatedAt : DEFAULT_COMPANION_PERSONA.updatedAt,
    };

    return { profile, customNote };
  }

  /**
   * Resolves active personality mode and structured 6-axis trait vector.
   * Priority order:
   *   1. Technical / code / error / emergency / serious tasks -> "professional"
   *   2. Explicit turn override (explicitMode option or query mode cue)
   *   3. Persisted mode in CompanionPersonaStore
   *   4. Default mode ("friendly")
   */
  public resolveModePolicy(
    rawPersona: Partial<CompanionPersona> & Record<string, any>,
    options: PersonalityResolutionOptions = {},
  ): ResolvedPersonalityMode {
    const storedMode = normalizePersonalityMode(rawPersona?.personaMode);
    const configuredMode: PersonalityModeId = storedMode ?? DEFAULT_PERSONALITY_MODE;
    const traitOverrides = normalizeTraitOverrides(rawPersona?.traitOverrides);

    const isTechOrSerious = isTechnicalOrSeriousContext(options.query, {
      isTechnical: options.isTechnical,
      isCode: options.isCode,
      isError: options.isError,
      isEmergency: options.isEmergency,
      isSerious: options.isSerious,
    });

    if (isTechOrSerious) {
      const def = getPersonalityModeDefinition("professional");
      return {
        mode: "professional",
        configuredMode,
        label: def.label,
        description: def.description,
        traits: computeEffectiveTraitVector("professional"),
        source: "technical_priority",
        isTechnicalOrSeriousOverride: true,
        isExplicitOverride: false,
      };
    }

    const explicitMode =
      normalizePersonalityMode(options.explicitMode) ??
      detectExplicitModeCue(options.query);

    if (explicitMode) {
      const def = getPersonalityModeDefinition(explicitMode);
      return {
        mode: explicitMode,
        configuredMode,
        label: def.label,
        description: def.description,
        traits: computeEffectiveTraitVector(
          explicitMode,
          explicitMode === configuredMode ? traitOverrides : undefined,
        ),
        source: "explicit_turn",
        isTechnicalOrSeriousOverride: false,
        isExplicitOverride: true,
      };
    }

    const source: ModeResolutionSource = storedMode ? "persona_store" : "default";
    const def = getPersonalityModeDefinition(configuredMode);
    return {
      mode: configuredMode,
      configuredMode,
      label: def.label,
      description: def.description,
      traits: computeEffectiveTraitVector(configuredMode, traitOverrides),
      source,
      isTechnicalOrSeriousOverride: false,
      isExplicitOverride: false,
    };
  }

  /**
   * Synchronizes the reaction engine and UserPreferenceResolver with persisted stores on startup or reload.
   */
  public async syncRuntimeFromStore(): Promise<ResolvedPersonalityMode> {
    const { profile } = await this.resolveProfile();
    this._reactionEngine.setPersonalityMode(profile.mode.configuredMode, profile.mode.traits);
    await this._preferenceResolver
      .loadUnifiedPreferences({
        personaStore: this._personaStore,
        cognitiveStore: this._cognitiveStore,
        resetBeforeLoad: true,
      })
      .catch(() => {});
    return profile.mode;
  }

  /**
   * Called strictly AFTER a governed memory write is approved & committed.
   * Refreshes unified preferences, invalidates instruction caches, and notifies
   * active sessions when communication/preference settings changed.
   */
  public async notifyApprovedMemoryCommitted(
    saved: { id?: string; ownerId?: string; category?: string; key?: string; cognitiveMeta?: { key?: string } },
    request?: { userId?: string },
  ): Promise<void> {
    const ownerId = (request?.userId && request.userId !== "default" ? request.userId : saved?.ownerId) || undefined;
    this.invalidateCaches(ownerId);

    const key = saved?.cognitiveMeta?.key || saved?.key || "";
    if (key.startsWith("comm.") || key.startsWith("workflow.") || key.startsWith("project.")) {
      await this._preferenceResolver
        .loadUnifiedPreferences({
          userId: ownerId || "default",
          ownerId,
          includeShared: !ownerId,
          personaStore: this._personaStore,
          cognitiveStore: this._cognitiveStore,
          resetBeforeLoad: true,
        })
        .catch(() => {});
    }

    if (key.startsWith("comm.")) {
      await this._emitUpdate({
        reason: "persona_updated",
        ownerId,
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * Single consistent language-resolution strategy across explicit turn cues,
   * LanguageManager runtime state, and CompanionPersonaStore.
   */
  public resolveLanguagePolicy(
    rawPersona: Partial<CompanionPersona> & Record<string, any>,
    options: PersonalityResolutionOptions = {},
    approvedCognitiveLang?: ActiveLanguage,
  ): ResolvedLanguagePolicy {
    const conflictsResolved: string[] = [];
    const convId = options.sessionId?.trim() || "default";

    const explicitOptLang = normalizeActiveLanguage(options.explicitLanguage);
    const queryLang = detectExplicitLanguageCue(options.query);
    const lmPrefRaw = this._languageManager.getPreferredLanguage();
    const lmPref = normalizeActiveLanguage(lmPrefRaw);
    const lmHasSession =
      typeof (this._languageManager as any).hasActiveConversationLanguage === "function"
        ? Boolean((this._languageManager as any).hasActiveConversationLanguage(convId))
        : false;
    const lmActive = normalizeActiveLanguage(this._languageManager.getActiveLanguage(convId));
    const personaLang = normalizeActiveLanguage(rawPersona.preferredLanguage);
    const defaultPersonaLang = normalizeActiveLanguage(DEFAULT_COMPANION_PERSONA.preferredLanguage) || "hinglish";

    // Track if persona store and LanguageManager disagree so conflicts are cleanly resolved
    if (personaLang && lmActive && personaLang !== lmActive) {
      conflictsResolved.push(`persona=${personaLang} vs languageManager=${lmActive}`);
    }

    // 1. Explicit current-turn override (parameter or spoken/written cue)
    if (explicitOptLang || queryLang) {
      const lang = queryLang || explicitOptLang!;
      return {
        language: lang,
        source: "explicit_turn",
        isExplicitOverride: true,
        isLocked: true,
        conflictsResolved,
      };
    }

    // 2. Explicit LanguageManager preference (set via Settings / POST /api/voice/language)
    if (lmPref) {
      return {
        language: lmPref,
        source: "language_manager_preference",
        isExplicitOverride: false,
        isLocked: true,
        conflictsResolved,
      };
    }

    // 3. Active conversation-level switch in LanguageManager (auto-detect or test override)
    if (lmHasSession && lmActive) {
      return {
        language: lmActive,
        source: "language_manager_session",
        isExplicitOverride: false,
        isLocked: false,
        conflictsResolved,
      };
    }

    // 4. Persisted persona language when explicitly customized away from factory default
    if (personaLang && personaLang !== defaultPersonaLang) {
      return {
        language: personaLang,
        source: "persona_store",
        isExplicitOverride: false,
        isLocked: false,
        conflictsResolved,
      };
    }

    // 4b. Approved cognitive language preference (from governed memories.json)
    if (approvedCognitiveLang) {
      return {
        language: approvedCognitiveLang,
        source: "persona_store",
        isExplicitOverride: false,
        isLocked: false,
        conflictsResolved,
      };
    }

    // 5. Default starting language from LanguageManager ("hindi" in auto mode)
    const fallback = lmActive || "hindi";
    return {
      language: fallback,
      source: "default",
      isExplicitOverride: false,
      isLocked: false,
      conflictsResolved,
    };
  }

  /**
   * Convenience helper returning the resolved voice personality configuration.
   */
  public async resolveVoiceProfile(
    options: PersonalityResolutionOptions = {},
  ): Promise<ResolvedVoicePersonalityProfile> {
    const { profile } = await this.resolveProfile(options);
    return profile.voice;
  }

  /**
   * Resolves profile and composes the trusted personality + language prompt sections.
   */
  public async composePrompt(
    options: PersonalityResolutionOptions = {},
  ): Promise<ComposedPersonalityPrompt> {
    const { profile, customNote } = await this.resolveProfile(options);
    return this._composer.compose(profile, customNote);
  }

  /**
   * Called after persona settings are updated via PUT /api/companion/persona.
   * Synchronizes language preference (when explicitly modified), invalidates instruction
   * caches, and notifies active sessions safely.
   */
  public async notifyPersonaUpdated(
    updatedPersona: CompanionPersona,
    updatedFields?: string[],
    ownerId?: string,
  ): Promise<void> {
    const fieldsSet = new Set(updatedFields || []);
    const shouldSyncLanguage =
      fieldsSet.size === 0 || fieldsSet.has("preferredLanguage");

    if (shouldSyncLanguage && updatedPersona?.preferredLanguage) {
      const normalized = normalizeActiveLanguage(updatedPersona.preferredLanguage);
      if (normalized) {
        this._languageManager.setPreferredLanguage(normalized);
      }
    }

    const updatedMode =
      normalizePersonalityMode(updatedPersona?.personaMode) ?? DEFAULT_PERSONALITY_MODE;
    const updatedVoice = normalizeGeminiVoicePreset((updatedPersona as any)?.voicePreset);
    const updatedTraits = normalizeTraitOverrides((updatedPersona as any)?.traitOverrides);
    this._reactionEngine.setPersonalityMode(updatedMode, updatedTraits);

    this.invalidateCaches(ownerId);

    const event: PersonalityUpdateEvent = {
      reason: "persona_updated",
      language: updatedPersona?.preferredLanguage,
      mode: updatedMode,
      voicePreset: updatedVoice,
      updatedFields: updatedFields && updatedFields.length > 0 ? [...updatedFields] : undefined,
      ownerId,
      timestamp: new Date().toISOString(),
    };
    await this._emitUpdate(event);
  }

  /**
   * Called after language settings are updated via POST /api/voice/language or POST /api/settings.
   * Keeps CompanionPersonaStore in sync (for non-"auto" choices), invalidates instruction
   * caches, and notifies active sessions safely.
   */
  public async notifyLanguageUpdated(
    language: string,
    conversationId?: string,
    options?: { syncPersonaStore?: boolean; ownerId?: string },
  ): Promise<void> {
    const normalized = normalizeActiveLanguage(language);
    if (options?.syncPersonaStore !== false && normalized) {
      try {
        await this._personaStore.savePersona({ preferredLanguage: normalized });
      } catch {
        /* best-effort store sync */
      }
    }

    this.invalidateCaches(options?.ownerId);

    const event: PersonalityUpdateEvent = {
      reason: "language_updated",
      language: normalized || language,
      ownerId: options?.ownerId,
      timestamp: new Date().toISOString(),
    };
    if (normalized) {
      this._languageManager.setActiveLanguage(
        normalized,
        conversationId || "default",
        "personality_engine_sync",
      );
    }
    await this._emitUpdate(event);
  }

  /**
   * Builds a safe active-session update card from the currently persisted allow-listed profile.
   */
  public async buildActiveSessionUpdateText(
    options: PersonalityResolutionOptions = {},
  ): Promise<string> {
    const { profile } = await this.resolveProfile(options);
    return this._composer.buildActiveSessionUpdateText(profile);
  }

  // ── Private Validation & Normalization Helpers ────────────────────────────

  private async _emitUpdate(event: PersonalityUpdateEvent): Promise<void> {
    for (const listener of this._updateListeners) {
      try {
        await listener(event);
      } catch {
        /* active session listener failures must never block settings update */
      }
    }
  }

  private _normalizeStyle(
    raw: CompanionPersona & Record<string, any>,
    options: PersonalityResolutionOptions,
    modePolicy?: ResolvedPersonalityMode,
    approvedCognitivePrefs?: { verbosity?: VerbosityLevel; emotionalTone?: EmotionalTone },
  ): PersonalityCommunicationStyle {
    const cs = (raw.communicationStyle || {}) as Record<string, any>;
    const activeMode = modePolicy?.mode ?? DEFAULT_PERSONALITY_MODE;
    const modeDefault = getPersonalityModeDefinition(activeMode).defaultStyle;
    const isModeDefaultOverride =
      Boolean(modePolicy?.isTechnicalOrSeriousOverride) ||
      Boolean(modePolicy?.isExplicitOverride) ||
      (activeMode !== DEFAULT_PERSONALITY_MODE &&
        (!cs.verbosity || cs.verbosity === DEFAULT_COMPANION_PERSONA.communicationStyle.verbosity) &&
        (!cs.formality || cs.formality === DEFAULT_COMPANION_PERSONA.communicationStyle.formality) &&
        (!cs.emotionalTone || cs.emotionalTone === DEFAULT_COMPANION_PERSONA.communicationStyle.emotionalTone) &&
        !raw.verbosity &&
        !raw.formality &&
        !raw.tone);

    // Technical/serious override enforces concise, professional, direct alignment
    if (modePolicy?.isTechnicalOrSeriousOverride) {
      const turnVerbosity = options.explicitVerbosity || detectExplicitVerbosityCue(options.query);
      return {
        verbosity: turnVerbosity || "concise",
        formality: "professional",
        emotionalTone: "direct",
      };
    }

    // Verbosity (explicit turn override > explicit persona store > approved cognitive pref > mode default)
    let verbosity: VerbosityLevel = isModeDefaultOverride
      ? modeDefault.verbosity
      : (approvedCognitivePrefs?.verbosity ?? DEFAULT_COMPANION_PERSONA.communicationStyle.verbosity);
    const rawVerbosity = cs.verbosity ?? raw.verbosity;
    if (!isModeDefaultOverride) {
      const hasExplicitPersonaVerbosity =
        Boolean(raw.verbosity) ||
        (Boolean(cs.verbosity) && cs.verbosity !== DEFAULT_COMPANION_PERSONA.communicationStyle.verbosity);
      if (hasExplicitPersonaVerbosity) {
        if (rawVerbosity === "concise" || rawVerbosity === "normal" || rawVerbosity === "detailed") {
          verbosity = rawVerbosity;
        } else if (rawVerbosity === "balanced") {
          verbosity = "normal";
        } else if (rawVerbosity === "elaborate") {
          verbosity = "detailed";
        }
      } else if (approvedCognitivePrefs?.verbosity) {
        verbosity = approvedCognitivePrefs.verbosity;
      }
    }
    const turnVerbosity = options.explicitVerbosity || detectExplicitVerbosityCue(options.query);
    if (turnVerbosity) {
      verbosity = turnVerbosity;
    }

    // Formality
    let formality: FormalityLevel = isModeDefaultOverride
      ? modeDefault.formality
      : DEFAULT_COMPANION_PERSONA.communicationStyle.formality;
    const rawFormality = cs.formality ?? raw.formality;
    if (!isModeDefaultOverride) {
      if (rawFormality === "casual" || rawFormality === "professional") {
        formality = rawFormality;
      } else if (rawFormality === "formal") {
        formality = "professional";
      } else if (rawFormality === "neutral") {
        formality = "casual";
      }
    }

    // Emotional tone (explicit persona > approved cognitive pref > mode default)
    let emotionalTone: EmotionalTone = isModeDefaultOverride
      ? modeDefault.emotionalTone
      : (approvedCognitivePrefs?.emotionalTone ?? DEFAULT_COMPANION_PERSONA.communicationStyle.emotionalTone);
    const rawTone = cs.emotionalTone ?? raw.tone;
    if (!isModeDefaultOverride) {
      const hasExplicitPersonaTone =
        Boolean(raw.tone) ||
        (Boolean(cs.emotionalTone) && cs.emotionalTone !== DEFAULT_COMPANION_PERSONA.communicationStyle.emotionalTone);
      if (hasExplicitPersonaTone) {
        if (rawTone === "warm" || rawTone === "neutral" || rawTone === "direct") {
          emotionalTone = rawTone;
        } else if (rawTone === "calm" || rawTone === "playful") {
          emotionalTone = "warm";
        }
      } else if (approvedCognitivePrefs?.emotionalTone) {
        emotionalTone = approvedCognitivePrefs.emotionalTone;
      }
    }

    return { verbosity, formality, emotionalTone };
  }

  private _validateAllowListedName(candidate: unknown, fallback: string): string {
    const valid = this._validateOptionalName(candidate);
    return valid || fallback;
  }

  private _validateOptionalName(candidate: unknown): string | undefined {
    if (typeof candidate !== "string") return undefined;
    const trimmed = candidate
      .replace(INVISIBLE_UNICODE_REGEX, "")
      .replace(/[\r\n\t]+/g, " ")
      .trim();
    if (trimmed.length < 1 || trimmed.length > 64) return undefined;
    if (EMBEDDED_DELIMITER_REGEX.test(trimmed)) {
      EMBEDDED_DELIMITER_REGEX.lastIndex = 0;
      return undefined;
    }
    const dlp = this._firewall.sanitizeResult(trimmed, { toolName: "PersonalityEngine_Name" });
    if (dlp.redactedCount > 0) return undefined;
    const inj = this._sanitizer.scanForPromptInjection(dlp.sanitized, { source: "personality_name" });
    if (inj.hasInjectionAttempt) return undefined;
    return trimmed;
  }

  private _sanitizeCustomNote(rawCustom: unknown): SanitizedCustomPersonaNote {
    if (typeof rawCustom !== "string" || rawCustom.trim().length === 0) {
      return {
        present: false,
        omittedDueToSecurity: false,
        redactions: 0,
        defanged: 0,
      };
    }

    const strippedUnicode = rawCustom.replace(INVISIBLE_UNICODE_REGEX, "");
    const noDelims = strippedUnicode.replace(EMBEDDED_DELIMITER_REGEX, "[DELIMITER_REDACTED]");
    if (MANIPULATIVE_BOUNDARY_NOTE_REGEX.test(noDelims)) {
      return {
        present: true,
        omittedDueToSecurity: true,
        redactions: 0,
        defanged: 1,
      };
    }
    const dlp = this._firewall.sanitizeResult(noDelims, { toolName: "PersonalityEngine_CustomNote" });
    const inj = this._sanitizer.scanForPromptInjection(dlp.sanitized, {
      source: "persona_customPromptPrefix",
    });

    if (
      inj.score >= 50 ||
      inj.matchedPatterns.some((p) => p.includes("Override") || p.includes("Bypass"))
    ) {
      return {
        present: true,
        omittedDueToSecurity: true,
        redactions: dlp.redactedCount,
        defanged: inj.matchedPatterns.length,
      };
    }

    const safeText = inj.sanitizedText
      .replace(EMBEDDED_DELIMITER_REGEX, "[DELIMITER_REDACTED]")
      .trim();

    return {
      present: true,
      sanitizedText: safeText || undefined,
      omittedDueToSecurity: false,
      redactions: dlp.redactedCount,
      defanged: inj.hasInjectionAttempt ? inj.matchedPatterns.length : 0,
    };
  }
}

export const personalityEngine = new PersonalityEngine();
