import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Sparkles,
  Heart,
  Smile,
  Briefcase,
  Zap,
  MessageSquareHeart,
  SlidersHorizontal,
  Volume2,
  User,
  Globe,
  RotateCcw,
  Save,
  XCircle,
  Loader2,
  Check,
  AlertTriangle,
  RefreshCw,
} from "lucide-react";

export type StudioPersonalityModeId =
  | "friendly"
  | "playful"
  | "caring"
  | "witty"
  | "professional"
  | "expressive";

export interface StudioTraitVector {
  warmth: number;
  humor: number;
  empathy: number;
  conciseness: number;
  formality: number;
  reactionFrequency: number;
}

export type StudioTraitKey = keyof StudioTraitVector;

export interface StudioModeConfig {
  id: StudioPersonalityModeId;
  label: string;
  tagline: string;
  traits: StudioTraitVector;
  defaultVoicePreset: string;
  defaultRate: number;
  defaultPitch: number;
  speakingStyle: string;
}

export const STUDIO_MODE_CONFIGS: readonly StudioModeConfig[] = [
  {
    id: "friendly",
    label: "Friendly",
    tagline: "Warm, polite and approachable.",
    traits: {
      warmth: 0.85,
      humor: 0.35,
      empathy: 0.7,
      conciseness: 0.6,
      formality: 0.35,
      reactionFrequency: 0.45,
    },
    defaultVoicePreset: "Aoede",
    defaultRate: 1.0,
    defaultPitch: 1.0,
    speakingStyle: "warm, approachable, polite conversational cadence with balanced natural pauses",
  },
  {
    id: "playful",
    label: "Playful",
    tagline: "Humorous, witty and lighthearted.",
    traits: {
      warmth: 0.8,
      humor: 0.85,
      empathy: 0.55,
      conciseness: 0.55,
      formality: 0.15,
      reactionFrequency: 0.75,
    },
    defaultVoicePreset: "Zephyr",
    defaultRate: 1.06,
    defaultPitch: 1.05,
    speakingStyle: "lighthearted, lively, smiling rhythm with brisk comedic timing",
  },
  {
    id: "caring",
    label: "Caring",
    tagline: "Empathetic, patient and supportive.",
    traits: {
      warmth: 0.9,
      humor: 0.15,
      empathy: 0.95,
      conciseness: 0.4,
      formality: 0.4,
      reactionFrequency: 0.35,
    },
    defaultVoicePreset: "Leda",
    defaultRate: 0.94,
    defaultPitch: 0.97,
    speakingStyle: "calm, patient, soothing, attentive cadence with unhurried supportive pauses",
  },
  {
    id: "witty",
    label: "Witty",
    tagline: "Intelligent humour and clever responses.",
    traits: {
      warmth: 0.65,
      humor: 0.8,
      empathy: 0.5,
      conciseness: 0.75,
      formality: 0.45,
      reactionFrequency: 0.5,
    },
    defaultVoicePreset: "Puck",
    defaultRate: 1.05,
    defaultPitch: 1.01,
    speakingStyle: "crisp, agile, wry conversational delivery with punchy timing and zero rambling",
  },
  {
    id: "professional",
    label: "Professional",
    tagline: "Focused, concise and technical.",
    traits: {
      warmth: 0.3,
      humor: 0.05,
      empathy: 0.35,
      conciseness: 0.95,
      formality: 0.95,
      reactionFrequency: 0.05,
    },
    defaultVoicePreset: "Kore",
    defaultRate: 1.0,
    defaultPitch: 1.0,
    speakingStyle: "composed, focused, articulate, steady technical delivery with zero casual fillers",
  },
  {
    id: "expressive",
    label: "Expressive",
    tagline: "Natural conversational expressions and reactions.",
    traits: {
      warmth: 0.85,
      humor: 0.55,
      empathy: 0.75,
      conciseness: 0.45,
      formality: 0.25,
      reactionFrequency: 0.85,
    },
    defaultVoicePreset: "Aoede",
    defaultRate: 1.04,
    defaultPitch: 1.04,
    speakingStyle: "richly modulated, dynamic conversational expression with natural vocal emphasis",
  },
] as const;

export const TRAIT_CONTROL_META: readonly {
  key: StudioTraitKey;
  label: string;
  lowLabel: string;
  highLabel: string;
}[] = [
  { key: "warmth", label: "Warmth", lowLabel: "Cool", highLabel: "Warm" },
  { key: "humor", label: "Humor", lowLabel: "Serious", highLabel: "Lighthearted" },
  { key: "empathy", label: "Empathy", lowLabel: "Task-First", highLabel: "Supportive" },
  { key: "conciseness", label: "Conciseness", lowLabel: "Detailed", highLabel: "Brief" },
  { key: "formality", label: "Formality", lowLabel: "Casual", highLabel: "Formal" },
  { key: "reactionFrequency", label: "Reaction Frequency", lowLabel: "None", highLabel: "Lively" },
] as const;

export const SUPPORTED_STUDIO_LANGUAGES: readonly { value: string; label: string }[] = [
  { value: "hinglish", label: "Hinglish (Hindi + English)" },
  { value: "hindi", label: "Hindi (हिन्दी)" },
  { value: "english", label: "English" },
  { value: "bengali", label: "Bengali (বাংলা)" },
  { value: "bhojpuri", label: "Bhojpuri (भोजपुरी)" },
  { value: "maithili", label: "Maithili (मैथिली)" },
  { value: "japanese", label: "Japanese (日本語)" },
  { value: "tamil", label: "Tamil (தமிழ்)" },
  { value: "telugu", label: "Telugu (తెలుగు)" },
  { value: "russian", label: "Russian (Русский)" },
] as const;

const MODE_ICON_MAP: Record<StudioPersonalityModeId, React.ComponentType<any>> = {
  friendly: Smile,
  playful: Zap,
  caring: Heart,
  witty: Sparkles,
  professional: Briefcase,
  expressive: MessageSquareHeart,
};

export const FALLBACK_GEMINI_PRESETS: readonly string[] = [
  "Aoede",
  "Puck",
  "Kore",
  "Charon",
  "Fenrir",
  "Leda",
  "Orus",
  "Zephyr",
];

export interface PersonalityStudioDraft {
  personaMode: StudioPersonalityModeId;
  traitOverrides: StudioTraitVector;
  voicePreset: string;
  userName: string;
  preferredLanguage: string;
}

export interface VoicePersonalitySummary {
  mode?: string;
  voicePreset?: string;
  voicePresetSource?: string;
  speakingStyle?: string;
  rateMultiplier?: number;
  pitchMultiplier?: number;
  locale?: string;
  supportedVoicePresets: string[];
  modeVoiceProfiles: Record<string, any>;
  midSessionRotationRequired: boolean;
}

function getModeConfig(mode: StudioPersonalityModeId): StudioModeConfig {
  return STUDIO_MODE_CONFIGS.find((m) => m.id === mode) ?? STUDIO_MODE_CONFIGS[0];
}

function clamp01(val: unknown, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Number(Math.max(0, Math.min(1, val)).toFixed(2));
}

export function buildInitialDraft(
  persona: any,
  voiceSummary?: Partial<VoicePersonalitySummary> | null,
): PersonalityStudioDraft {
  const rawMode = String(persona?.personaMode || "friendly").trim().toLowerCase();
  const modeCfg =
    STUDIO_MODE_CONFIGS.find((m) => m.id === rawMode) ?? STUDIO_MODE_CONFIGS[0];

  const rawTraits = persona?.traitOverrides || {};
  const traitOverrides: StudioTraitVector = {
    warmth: clamp01(rawTraits.warmth, modeCfg.traits.warmth),
    humor: clamp01(rawTraits.humor, modeCfg.traits.humor),
    empathy: clamp01(rawTraits.empathy, modeCfg.traits.empathy),
    conciseness: clamp01(rawTraits.conciseness, modeCfg.traits.conciseness),
    formality: clamp01(rawTraits.formality, modeCfg.traits.formality),
    reactionFrequency: clamp01(
      rawTraits.reactionFrequency,
      modeCfg.traits.reactionFrequency,
    ),
  };

  const resolvedVoice =
    persona?.voicePreset ||
    voiceSummary?.voicePreset ||
    voiceSummary?.modeVoiceProfiles?.[modeCfg.id]?.defaultVoicePreset ||
    modeCfg.defaultVoicePreset;

  const lang = String(persona?.preferredLanguage || "hinglish").trim().toLowerCase();
  const normalizedLang = SUPPORTED_STUDIO_LANGUAGES.some((l) => l.value === lang)
    ? lang
    : "hinglish";

  return {
    personaMode: modeCfg.id,
    traitOverrides,
    voicePreset: resolvedVoice,
    userName: typeof persona?.userName === "string" ? persona.userName : "",
    preferredLanguage: normalizedLang,
  };
}

export function applyModeSelectionToDraft(
  current: PersonalityStudioDraft,
  mode: StudioPersonalityModeId,
  voiceSummary?: Partial<VoicePersonalitySummary> | null,
): PersonalityStudioDraft {
  const modeCfg = getModeConfig(mode);
  const voiceFromServer =
    voiceSummary?.modeVoiceProfiles?.[mode]?.defaultVoicePreset;
  return {
    ...current,
    personaMode: mode,
    traitOverrides: { ...modeCfg.traits },
    voicePreset: voiceFromServer || modeCfg.defaultVoicePreset,
  };
}

export function buildFactoryDefaultDraft(): PersonalityStudioDraft {
  const friendly = getModeConfig("friendly");
  return {
    personaMode: "friendly",
    traitOverrides: { ...friendly.traits },
    voicePreset: friendly.defaultVoicePreset,
    userName: "",
    preferredLanguage: "hinglish",
  };
}

export function isDraftDirty(
  baseline: PersonalityStudioDraft | null,
  draft: PersonalityStudioDraft,
): boolean {
  if (!baseline) return false;
  if (
    baseline.personaMode !== draft.personaMode ||
    baseline.voicePreset !== draft.voicePreset ||
    baseline.userName.trim() !== draft.userName.trim() ||
    baseline.preferredLanguage !== draft.preferredLanguage
  ) {
    return true;
  }
  for (const { key } of TRAIT_CONTROL_META) {
    if (
      Math.abs(baseline.traitOverrides[key] - draft.traitOverrides[key]) > 0.001
    ) {
      return true;
    }
  }
  return false;
}

export function buildPersonaUpdatePayload(
  draft: PersonalityStudioDraft,
): Record<string, unknown> {
  const cleanName = draft.userName.replace(/[\r\n\t]+/g, " ").trim();
  const verbosity =
    draft.traitOverrides.conciseness >= 0.72
      ? "concise"
      : draft.traitOverrides.conciseness <= 0.32
        ? "detailed"
        : "normal";
  const formality =
    draft.traitOverrides.formality >= 0.65 ? "professional" : "casual";
  const emotionalTone =
    draft.traitOverrides.warmth >= 0.6
      ? "warm"
      : draft.traitOverrides.conciseness >= 0.75 || draft.traitOverrides.formality >= 0.75
        ? "direct"
        : "neutral";

  return {
    personaMode: draft.personaMode,
    voicePreset: draft.voicePreset,
    preferredLanguage: draft.preferredLanguage,
    userName: cleanName,
    traitOverrides: { ...draft.traitOverrides },
    communicationStyle: {
      verbosity,
      formality,
      emotionalTone,
    },
  };
}

export function buildPersonalityPreviewText(draft: PersonalityStudioDraft): string {
  const name = draft.userName.trim();
  const hiName = name ? ` ${name}` : "";
  const isHindi = draft.preferredLanguage === "hindi";
  const isHinglish = draft.preferredLanguage === "hinglish";

  switch (draft.personaMode) {
    case "professional":
      return isHindi
        ? `नमस्ते${hiName}। सिस्टम तैयार है — अपना तकनीकी कार्य या लक्ष्य बताएं, मैं सीधे समाधान पर काम करूँगी।`
        : isHinglish
          ? `Hello${hiName}. System ready hai — apna task ya issue batayein, main concise aur direct solution dungi.`
          : `Ready${hiName}. Share your objective or issue and I will provide a focused, technical response.`;
    case "caring":
      return isHindi
        ? `नमस्ते${hiName}, मैं ध्यान से सुन रही हूँ। हम आराम से एक-एक कदम आगे बढ़ेंगे, कोई जल्दबाज़ी नहीं है।`
        : isHinglish
          ? `Hey${hiName}, main dhyan se sun rahi hoon. Hum aaram se step-by-step solve karenge, bilkul chinta mat kijiye.`
          : `I am here and listening closely${hiName}. Take your time — we can work through this calmly step by step.`;
    case "playful":
      return isHindi
        ? `अरे वाह${hiName}! आज किस मज़ेदार प्रोजेक्ट या आइडिया पर कमाल करना है?`
        : isHinglish
          ? `Arre waah${hiName}! Aaj kaunse interesting project ya mazeedaar idea pe kaam shuru karein?`
          : `Hey${hiName}! What fun challenge or bright idea are we tackling today?`;
    case "witty":
      return isHindi
        ? `चलिए${hiName}, मुद्दे की बात पर आते हैं — कम शब्दों में सटीक और स्मार्ट हल निकालते हैं।`
        : isHinglish
          ? `Chaliye${hiName}, seedha point pe aate hain — crisp, clever aur zero fluff ke saath solve karte hain.`
          : `Alright${hiName}, let's skip the filler and cut straight to the smartest fix in the room.`;
    case "expressive":
      return isHindi
        ? `अच्छा${hiName}! बताइए क्या नया चल रहा है — आज ऊर्जा के साथ मिलकर काम करते हैं।`
        : isHinglish
          ? `Achha${hiName}! Batayein aaj kya plan hai — poori energy aur clarity ke saath kaam karte hain!`
          : `Ooh, let's dive right in${hiName}! Tell me what's on your mind and we'll bring it to life.`;
    case "friendly":
    default:
      return isHindi
        ? `नमस्ते${hiName}! बताइए, आज मैं आपकी किस तरह मदद कर सकती हूँ?`
        : isHinglish
          ? `Haan${hiName}! Kahiye, aaj main aapki kya madad kar sakti hoon?`
          : `Hi${hiName}! Good to see you — what would you like to work on together today?`;
  }
}

export async function loadPersonalityStudioData(
  baseUrl = "",
): Promise<{
  draft: PersonalityStudioDraft;
  voiceSummary: VoicePersonalitySummary;
}> {
  const [personaRes, voiceRes] = await Promise.all([
    fetch(`${baseUrl}/api/companion/persona`, { cache: "no-store" }),
    fetch(`${baseUrl}/api/voice/personality`, { cache: "no-store" }),
  ]);

  if (!personaRes.ok) {
    const err = await personaRes.json().catch(() => ({}));
    throw new Error(
      err?.error || `Failed to load persona settings (HTTP ${personaRes.status})`,
    );
  }

  const persona = await personaRes.json();
  let voiceData: any = null;
  if (voiceRes.ok) {
    voiceData = await voiceRes.json().catch(() => null);
  }

  const voiceSummary: VoicePersonalitySummary = {
    mode: voiceData?.voice?.mode ?? persona?.personaMode ?? "friendly",
    voicePreset:
      persona?.voicePreset ?? voiceData?.voice?.voicePreset ?? "Aoede",
    voicePresetSource: voiceData?.voice?.voicePresetSource ?? "mode_default",
    speakingStyle:
      voiceData?.voice?.speakingStyle ??
      getModeConfig((persona?.personaMode || "friendly") as StudioPersonalityModeId)
        .speakingStyle,
    rateMultiplier: voiceData?.voice?.rateMultiplier,
    pitchMultiplier: voiceData?.voice?.pitchMultiplier,
    locale: voiceData?.voice?.locale,
    supportedVoicePresets: Array.isArray(voiceData?.supportedVoicePresets)
      ? voiceData.supportedVoicePresets
      : [...FALLBACK_GEMINI_PRESETS],
    modeVoiceProfiles: voiceData?.modeVoiceProfiles || {},
    midSessionRotationRequired: Boolean(
      voiceData?.capabilities?.geminiLive?.midSessionVoiceSwitchRequiresRotation ??
        true,
    ),
  };

  const draft = buildInitialDraft(persona, voiceSummary);
  return { draft, voiceSummary };
}

export async function savePersonalityStudioData(params: {
  draft: PersonalityStudioDraft;
  getToken: () => Promise<string | null>;
  baseUrl?: string;
}): Promise<{
  savedPersona: any;
  draft: PersonalityStudioDraft;
}> {
  const baseUrl = params.baseUrl ?? "";
  const token = await params.getToken();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${baseUrl}/api/companion/persona`, {
    method: "PUT",
    credentials: "same-origin",
    headers,
    body: JSON.stringify(buildPersonaUpdatePayload(params.draft)),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      data?.error || `Failed to save personality settings (HTTP ${res.status})`,
    );
  }

  return {
    savedPersona: data,
    draft: buildInitialDraft(data),
  };
}

export interface PersonalityStudioProps {
  ensureOperatorAccessToken: () => Promise<string | null>;
  onLanguageSync?: (language: string) => void;
  onPersonaSaved?: (savedPersona: any) => void;
  /** Optional pre-hydrated state for deterministic SSR / component tests. */
  initialData?: {
    loading?: boolean;
    loadError?: string | null;
    baseline?: PersonalityStudioDraft | null;
    draft?: PersonalityStudioDraft;
    voiceSummary?: Partial<VoicePersonalitySummary>;
  };
}

export const PersonalityStudio: React.FC<PersonalityStudioProps> = ({
  ensureOperatorAccessToken,
  onLanguageSync,
  onPersonaSaved,
  initialData,
}) => {
  const [loading, setLoading] = useState<boolean>(initialData?.loading ?? (initialData?.draft ? false : true));
  const [saving, setSaving] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(initialData?.loadError ?? null);
  const [statusBanner, setStatusBanner] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const [baseline, setBaseline] = useState<PersonalityStudioDraft | null>(
    initialData?.baseline !== undefined
      ? initialData.baseline
      : (initialData?.draft ?? null),
  );
  const [draft, setDraft] = useState<PersonalityStudioDraft>(() =>
    initialData?.draft ?? buildFactoryDefaultDraft(),
  );
  const [voiceSummary, setVoiceSummary] = useState<VoicePersonalitySummary>({
    supportedVoicePresets:
      initialData?.voiceSummary?.supportedVoicePresets || [...FALLBACK_GEMINI_PRESETS],
    modeVoiceProfiles: initialData?.voiceSummary?.modeVoiceProfiles || {},
    midSessionRotationRequired:
      initialData?.voiceSummary?.midSessionRotationRequired ?? true,
    ...initialData?.voiceSummary,
  });

  const refreshFromServer = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const { draft: loadedDraft, voiceSummary: loadedVoice } =
        await loadPersonalityStudioData();
      setBaseline(loadedDraft);
      setDraft(loadedDraft);
      setVoiceSummary(loadedVoice);
    } catch (err: any) {
      setLoadError(err?.message || "Unable to load Personality Studio.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialData?.draft || initialData?.loadError) return;
    void refreshFromServer();
  }, [refreshFromServer, initialData]);

  const dirty = useMemo(() => isDraftDirty(baseline, draft), [baseline, draft]);
  const activeModeCfg = useMemo(
    () => getModeConfig(draft.personaMode),
    [draft.personaMode],
  );
  const previewText = useMemo(() => buildPersonalityPreviewText(draft), [draft]);

  const handleSelectMode = (modeId: StudioPersonalityModeId) => {
    setStatusBanner(null);
    setDraft((prev) => applyModeSelectionToDraft(prev, modeId, voiceSummary));
  };

  const handleTraitChange = (key: StudioTraitKey, value: number) => {
    setStatusBanner(null);
    setDraft((prev) => ({
      ...prev,
      traitOverrides: {
        ...prev.traitOverrides,
        [key]: clamp01(value, prev.traitOverrides[key]),
      },
    }));
  };

  const handleCancel = () => {
    if (!baseline) return;
    setDraft({
      ...baseline,
      traitOverrides: { ...baseline.traitOverrides },
    });
    setStatusBanner(null);
  };

  const commitDraft = async (
    targetDraft: PersonalityStudioDraft,
    successMessage: string,
  ) => {
    if (saving) return;
    setSaving(true);
    setStatusBanner(null);
    try {
      const { savedPersona, draft: nextBaseline } =
        await savePersonalityStudioData({
          draft: targetDraft,
          getToken: ensureOperatorAccessToken,
        });
      setBaseline(nextBaseline);
      setDraft(nextBaseline);
      setVoiceSummary((prev) => ({
        ...prev,
        mode: savedPersona?.personaMode || nextBaseline.personaMode,
        voicePreset: savedPersona?.voicePreset || nextBaseline.voicePreset,
        speakingStyle: getModeConfig(nextBaseline.personaMode).speakingStyle,
      }));
      onLanguageSync?.(nextBaseline.preferredLanguage);
      onPersonaSaved?.(savedPersona);
      setStatusBanner({ type: "success", text: successMessage });
    } catch (err: any) {
      setStatusBanner({
        type: "error",
        text: err?.message || "Failed to save personality settings.",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSave = () => {
    void commitDraft(
      draft,
      "Personality saved and synchronized with active Gemini Live sessions.",
    );
  };

  const handleReset = () => {
    const defaults = buildFactoryDefaultDraft();
    // Preserve user's entered name if present unless explicitly cleared
    const resetTarget: PersonalityStudioDraft = {
      ...defaults,
      userName: baseline?.userName || "",
    };
    void commitDraft(
      resetTarget,
      "Personality reset to Friendly defaults and synced.",
    );
  };

  if (loading) {
    return (
      <div
        data-testid="personality-studio-loading"
        className="neural-glass-subtle rounded-2xl p-6 border border-slate-200 dark:border-[#202938]/60 flex items-center justify-center gap-2.5 text-xs font-mono text-slate-600 dark:text-[#8994A6]"
      >
        <Loader2 size={16} className="animate-spin text-[#0284C7]" />
        <span>Loading Personality Studio...</span>
      </div>
    );
  }

  if (loadError) {
    return (
      <div
        data-testid="personality-studio-error"
        className="neural-glass-subtle rounded-2xl p-5 border border-rose-500/30 bg-rose-500/10 space-y-3"
      >
        <div className="flex items-start gap-2.5 text-xs font-mono text-rose-600 dark:text-rose-300">
          <AlertTriangle size={15} className="shrink-0 mt-0.5" />
          <span>{loadError}</span>
        </div>
        <button
          type="button"
          onClick={() => void refreshFromServer()}
          data-testid="personality-retry-btn"
          className="px-3.5 py-2 rounded-xl border border-rose-500/30 bg-rose-500/15 hover:bg-rose-500/25 text-xs font-mono font-semibold text-rose-700 dark:text-rose-200 transition cursor-pointer inline-flex items-center gap-1.5"
        >
          <RefreshCw size={12} />
          <span>Retry</span>
        </button>
      </div>
    );
  }

  return (
    <div data-testid="personality-studio-root" className="space-y-4">
      {/* Studio Header & Unsaved Changes Indicator */}
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-mono font-bold uppercase tracking-widest text-[#0284C7] flex items-center gap-1.5">
          <Sparkles size={13} />
          <span>Personality Studio</span>
        </div>
        {dirty && (
          <span
            data-testid="personality-unsaved-badge"
            className="text-[10px] font-mono uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-300 border border-amber-500/30 font-semibold"
          >
            Unsaved changes
          </span>
        )}
      </div>

      {/* 1. Six Personality Modes Selector */}
      <div className="neural-glass-subtle rounded-2xl p-4 border border-slate-200 dark:border-[#202938]/60 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-[11px] font-mono font-bold uppercase tracking-wider text-slate-900 dark:text-[#F4F7FB]">
            Personality Mode
          </span>
          <span className="text-[10px] font-mono text-slate-500 dark:text-[#8994A6]">
            Technical tasks auto-enforce Professional
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {STUDIO_MODE_CONFIGS.map((mode) => {
            const Icon = MODE_ICON_MAP[mode.id];
            const selected = draft.personaMode === mode.id;
            return (
              <button
                key={mode.id}
                type="button"
                aria-pressed={selected}
                data-testid={`personality-mode-${mode.id}`}
                onClick={() => handleSelectMode(mode.id)}
                className={`text-left p-3 rounded-xl border transition cursor-pointer flex items-start gap-2.5 ${
                  selected
                    ? "border-[#0284C7] bg-[#0284C7]/15 text-slate-900 dark:text-[#F4F7FB] shadow-sm"
                    : "border-slate-200 dark:border-[#202938]/70 bg-transparent hover:bg-slate-100/70 dark:hover:bg-white/5 text-slate-700 dark:text-[#8994A6]"
                }`}
              >
                <div
                  className={`p-1.5 rounded-lg shrink-0 mt-0.5 ${
                    selected
                      ? "bg-[#0284C7]/20 text-[#0284C7]"
                      : "bg-slate-200/70 dark:bg-white/5 text-slate-500 dark:text-[#8994A6]"
                  }`}
                >
                  <Icon size={14} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="text-xs font-mono font-bold tracking-wide text-slate-900 dark:text-[#F4F7FB]">
                      {mode.label}
                    </span>
                    {selected && (
                      <Check size={12} className="text-[#0284C7] shrink-0" />
                    )}
                  </div>
                  <p className="text-[11px] font-sans text-slate-600 dark:text-[#8994A6] leading-snug mt-0.5">
                    {mode.tagline}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 2. Six Trait Controls */}
      <div className="neural-glass-subtle rounded-2xl p-4 border border-slate-200 dark:border-[#202938]/60 space-y-3">
        <div className="flex items-center gap-1.5 text-[11px] font-mono font-bold uppercase tracking-wider text-slate-900 dark:text-[#F4F7FB]">
          <SlidersHorizontal size={13} className="text-[#0284C7]" />
          <span>Personality Trait Fine-Tuning</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3">
          {TRAIT_CONTROL_META.map((trait) => {
            const val = draft.traitOverrides[trait.key];
            const pct = Math.round(val * 100);
            const inputId = `trait-slider-${trait.key}`;
            return (
              <div key={trait.key} className="space-y-1">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor={inputId}
                    className="text-[11px] font-mono font-semibold text-slate-900 dark:text-[#F4F7FB]"
                  >
                    {trait.label}
                  </label>
                  <span
                    data-testid={`trait-value-${trait.key}`}
                    className="text-[11px] font-mono font-bold text-[#0284C7]"
                  >
                    {pct}%
                  </span>
                </div>
                <input
                  id={inputId}
                  data-testid={inputId}
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={pct}
                  aria-label={trait.label}
                  onChange={(e) =>
                    handleTraitChange(trait.key, Number(e.target.value) / 100)
                  }
                  className="w-full accent-[#0284C7] cursor-pointer"
                />
                <div className="flex justify-between text-[9px] font-mono text-slate-500 dark:text-[#8994A6]">
                  <span>{trait.lowLabel}</span>
                  <span>{trait.highLabel}</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 3. Voice Personality & Supported Voice Preset */}
      <div className="neural-glass-subtle rounded-2xl p-4 border border-slate-200 dark:border-[#202938]/60 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-mono font-bold uppercase tracking-wider text-slate-900 dark:text-[#F4F7FB]">
            <Volume2 size={13} className="text-[#0284C7]" />
            <span>Voice Personality &amp; Preset</span>
          </div>
          <span
            data-testid="voice-active-preset-pill"
            className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-[#0284C7]/15 text-[#0284C7] border border-[#0284C7]/30"
          >
            {draft.voicePreset}
          </span>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="voice-preset-select"
            className="block text-[11px] font-mono font-semibold text-slate-900 dark:text-[#F4F7FB]"
          >
            Gemini Prebuilt Voice Preset
          </label>
          <select
            id="voice-preset-select"
            data-testid="voice-preset-select"
            value={draft.voicePreset}
            onChange={(e) => {
              setStatusBanner(null);
              setDraft((prev) => ({ ...prev, voicePreset: e.target.value }));
            }}
            className="w-full px-3.5 py-2 rounded-xl border border-slate-300 dark:border-[#202938] bg-white dark:bg-[#0D1522] dark:[color-scheme:dark] text-xs text-slate-900 dark:text-[#F4F7FB] font-mono focus:outline-none focus:border-[#0284C7] transition cursor-pointer"
          >
            {voiceSummary.supportedVoicePresets.map((preset) => (
              <option key={preset} value={preset}>
                {preset}
                {activeModeCfg.defaultVoicePreset === preset
                  ? ` (Default for ${activeModeCfg.label})`
                  : ""}
              </option>
            ))}
          </select>
          <p className="text-[10px] font-mono text-slate-600 dark:text-[#8994A6] leading-relaxed">
            Style: {activeModeCfg.speakingStyle}.{" "}
            {voiceSummary.midSessionRotationRequired
              ? "Live voice preset changes rotate the active Gemini Live session after the current turn."
              : ""}
          </p>
        </div>
      </div>

      {/* 4. User Display Name & Preferred Language */}
      <div className="neural-glass-subtle rounded-2xl p-4 border border-slate-200 dark:border-[#202938]/60 space-y-3.5">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div className="space-y-1.5">
            <label
              htmlFor="persona-user-name"
              className="text-[11px] font-mono font-semibold text-slate-900 dark:text-[#F4F7FB] flex items-center gap-1.5 uppercase"
            >
              <User size={12} className="text-[#0284C7]" />
              <span>Your Display Name</span>
            </label>
            <input
              id="persona-user-name"
              data-testid="persona-user-name-input"
              type="text"
              maxLength={64}
              value={draft.userName}
              onChange={(e) => {
                setStatusBanner(null);
                setDraft((prev) => ({ ...prev, userName: e.target.value }));
              }}
              placeholder="e.g., Aarav"
              className="w-full px-3.5 py-2 rounded-xl border border-slate-300 dark:border-[#202938] bg-white dark:bg-white/5 text-xs text-slate-900 dark:text-[#F4F7FB] font-mono focus:outline-none focus:border-[#0284C7] transition placeholder-slate-400 dark:placeholder-slate-500"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="persona-language-select"
              className="text-[11px] font-mono font-semibold text-slate-900 dark:text-[#F4F7FB] flex items-center gap-1.5 uppercase"
            >
              <Globe size={12} className="text-[#0284C7]" />
              <span>Preferred Language</span>
            </label>
            <select
              id="persona-language-select"
              data-testid="persona-language-select"
              value={draft.preferredLanguage}
              onChange={(e) => {
                setStatusBanner(null);
                setDraft((prev) => ({
                  ...prev,
                  preferredLanguage: e.target.value,
                }));
              }}
              className="w-full px-3.5 py-2 rounded-xl border border-slate-300 dark:border-[#202938] bg-white dark:bg-[#0D1522] dark:[color-scheme:dark] text-xs text-slate-900 dark:text-[#F4F7FB] font-mono focus:outline-none focus:border-[#0284C7] transition cursor-pointer"
            >
              {SUPPORTED_STUDIO_LANGUAGES.map((lang) => (
                <option key={lang.value} value={lang.value}>
                  {lang.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* 5. Live Personality Preview */}
      <div
        data-testid="personality-preview-card"
        className="neural-glass-subtle rounded-2xl p-4 border border-[#0284C7]/25 bg-[#0284C7]/5 space-y-2"
      >
        <div className="flex items-center justify-between text-[10px] font-mono uppercase tracking-widest text-[#0284C7] font-bold">
          <span>Response Preview</span>
          <span>
            {activeModeCfg.label} · {draft.voicePreset} ·{" "}
            {draft.preferredLanguage.toUpperCase()}
          </span>
        </div>
        <p
          data-testid="personality-preview-text"
          className="text-xs font-sans text-slate-800 dark:text-[#F4F7FB] leading-relaxed"
        >
          “{previewText}”
        </p>
      </div>

      {/* Status Feedback */}
      {statusBanner && (
        <div
          data-testid="personality-status-banner"
          className={`p-3 rounded-xl border text-xs font-mono flex items-center gap-2 ${
            statusBanner.type === "success"
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"
          }`}
        >
          {statusBanner.type === "success" ? (
            <Check size={14} className="shrink-0" />
          ) : (
            <AlertTriangle size={14} className="shrink-0" />
          )}
          <span>{statusBanner.text}</span>
        </div>
      )}

      {/* 6. Save, Reset & Cancel Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          onClick={handleReset}
          disabled={saving}
          data-testid="personality-reset-btn"
          className="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-[#202938] bg-transparent hover:bg-slate-100 dark:hover:bg-white/5 text-xs font-mono font-semibold text-slate-700 dark:text-[#8994A6] disabled:opacity-40 transition cursor-pointer inline-flex items-center gap-1.5"
        >
          <RotateCcw size={13} />
          <span>Reset Defaults</span>
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCancel}
            disabled={!dirty || saving}
            data-testid="personality-cancel-btn"
            className="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-[#202938] bg-transparent hover:bg-slate-100 dark:hover:bg-white/5 text-xs font-mono font-semibold text-slate-700 dark:text-[#8994A6] disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer inline-flex items-center gap-1.5"
          >
            <XCircle size={13} />
            <span>Cancel</span>
          </button>

          <button
            type="button"
            onClick={handleSave}
            disabled={!dirty || saving}
            data-testid="personality-save-btn"
            className="px-4 py-2 rounded-xl bg-gradient-to-r from-blue-600 via-sky-500 to-cyan-500 text-xs font-mono font-semibold text-white shadow-md hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer inline-flex items-center gap-1.5"
          >
            {saving ? (
              <>
                <Loader2 size={13} className="animate-spin" />
                <span>Saving...</span>
              </>
            ) : (
              <>
                <Save size={13} />
                <span>Save Personality</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
