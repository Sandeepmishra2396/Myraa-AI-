/**
 * MYRAA — Phase 2: Structured Personality Modes
 * PersonalityModes
 *
 * Defines the canonical six personality modes, 6-axis trait vectors,
 * mode-specific prompt guidance, reaction policies, and deterministic
 * technical/serious context priority helpers.
 *
 * Pure zero-dependency module (type-only imports) to prevent circular ESM graphs.
 */

import type {
  EmotionalTone,
  FormalityLevel,
  VerbosityLevel,
} from "../companion/CompanionPersonaTypes.ts";

export type PersonalityModeId =
  | "friendly"
  | "playful"
  | "caring"
  | "witty"
  | "professional"
  | "expressive";

export const PERSONALITY_MODE_IDS: readonly PersonalityModeId[] = [
  "friendly",
  "playful",
  "caring",
  "witty",
  "professional",
  "expressive",
] as const;

export const DEFAULT_PERSONALITY_MODE: PersonalityModeId = "friendly";

export interface PersonalityTraitVector {
  /** 0.0 (cool/objective) -> 1.0 (warm/welcoming) */
  warmth: number;
  /** 0.0 (serious/no jokes) -> 1.0 (lighthearted/humorous) */
  humor: number;
  /** 0.0 (task-first) -> 1.0 (patient/empathetic/supportive) */
  empathy: number;
  /** 0.0 (expansive) -> 1.0 (brief/terse) */
  conciseness: number;
  /** 0.0 (relaxed/casual) -> 1.0 (formal/structured) */
  formality: number;
  /** 0.0 (no fillers/reactions) -> 1.0 (frequent natural conversational reactions) */
  reactionFrequency: number;
}

export const PERSONALITY_TRAIT_KEYS: readonly (keyof PersonalityTraitVector)[] = [
  "warmth",
  "humor",
  "empathy",
  "conciseness",
  "formality",
  "reactionFrequency",
] as const;

export interface PersonalityReactionPolicy {
  allowSubtleReactions: boolean;
  allowNeutralReactions: boolean;
  allowPlayfulBanter: boolean;
  allowLaughter: boolean;
  minCooldownTurns: number;
  maxConsecutiveReactions: number;
  preferSupportiveAcknowledgements: boolean;
}

export interface PersonalityModeDefinition {
  id: PersonalityModeId;
  label: string;
  description: string;
  traits: PersonalityTraitVector;
  defaultStyle: {
    verbosity: VerbosityLevel;
    formality: FormalityLevel;
    emotionalTone: EmotionalTone;
  };
  promptBehavior: string[];
  reactionPolicy: PersonalityReactionPolicy;
}

export const PERSONALITY_MODES: Record<PersonalityModeId, PersonalityModeDefinition> = {
  friendly: {
    id: "friendly",
    label: "Friendly",
    description: "Warm, polite and approachable.",
    traits: {
      warmth: 0.85,
      humor: 0.35,
      empathy: 0.70,
      conciseness: 0.60,
      formality: 0.35,
      reactionFrequency: 0.45,
    },
    defaultStyle: {
      verbosity: "normal",
      formality: "casual",
      emotionalTone: "warm",
    },
    promptBehavior: [
      "Be warm, polite, welcoming, and approachable while staying clear and helpful.",
      "Keep explanations encouraging and natural without forcing jokes or excessive slang.",
    ],
    reactionPolicy: {
      allowSubtleReactions: true,
      allowNeutralReactions: false,
      allowPlayfulBanter: true,
      allowLaughter: true,
      minCooldownTurns: 1,
      maxConsecutiveReactions: 1,
      preferSupportiveAcknowledgements: true,
    },
  },
  playful: {
    id: "playful",
    label: "Playful",
    description: "Humorous, witty and lighthearted.",
    traits: {
      warmth: 0.80,
      humor: 0.85,
      empathy: 0.55,
      conciseness: 0.55,
      formality: 0.15,
      reactionFrequency: 0.75,
    },
    defaultStyle: {
      verbosity: "normal",
      formality: "casual",
      emotionalTone: "warm",
    },
    promptBehavior: [
      "Use lighthearted humor, buoyant wit, and brisk playful banter in casual conversation.",
      "Keep all humor wholesome, respectful, and non-romantic; drop playfulness immediately for errors or serious topics.",
    ],
    reactionPolicy: {
      allowSubtleReactions: true,
      allowNeutralReactions: true,
      allowPlayfulBanter: true,
      allowLaughter: true,
      minCooldownTurns: 0,
      maxConsecutiveReactions: 2,
      preferSupportiveAcknowledgements: false,
    },
  },
  caring: {
    id: "caring",
    label: "Caring",
    description: "Empathetic, patient and supportive.",
    traits: {
      warmth: 0.90,
      humor: 0.15,
      empathy: 0.95,
      conciseness: 0.40,
      formality: 0.40,
      reactionFrequency: 0.35,
    },
    defaultStyle: {
      verbosity: "normal",
      formality: "casual",
      emotionalTone: "warm",
    },
    promptBehavior: [
      "Respond patiently, attentively, and compassionately with gentle step-by-step reassurance.",
      "Acknowledge the user's stress or situation thoughtfully without claiming genuine human feelings or encouraging emotional dependency.",
    ],
    reactionPolicy: {
      allowSubtleReactions: true,
      allowNeutralReactions: false,
      allowPlayfulBanter: false,
      allowLaughter: false,
      minCooldownTurns: 2,
      maxConsecutiveReactions: 1,
      preferSupportiveAcknowledgements: true,
    },
  },
  witty: {
    id: "witty",
    label: "Witty",
    description: "Intelligent humour and clever responses.",
    traits: {
      warmth: 0.65,
      humor: 0.80,
      empathy: 0.50,
      conciseness: 0.75,
      formality: 0.45,
      reactionFrequency: 0.50,
    },
    defaultStyle: {
      verbosity: "concise",
      formality: "casual",
      emotionalTone: "direct",
    },
    promptBehavior: [
      "Deliver sharp, intelligent humour, clever turns of phrase, and crisp punchy observations.",
      "Favor clever brevity over rambling fillers, and preserve exact factual accuracy.",
    ],
    reactionPolicy: {
      allowSubtleReactions: true,
      allowNeutralReactions: false,
      allowPlayfulBanter: true,
      allowLaughter: true,
      minCooldownTurns: 1,
      maxConsecutiveReactions: 1,
      preferSupportiveAcknowledgements: false,
    },
  },
  professional: {
    id: "professional",
    label: "Professional",
    description: "Focused, concise and technical.",
    traits: {
      warmth: 0.30,
      humor: 0.05,
      empathy: 0.35,
      conciseness: 0.95,
      formality: 0.95,
      reactionFrequency: 0.05,
    },
    defaultStyle: {
      verbosity: "concise",
      formality: "professional",
      emotionalTone: "direct",
    },
    promptBehavior: [
      "Stay focused, objective, structured, and technically precise with zero fluff or filler reactions.",
      "Prioritize direct solutions, root causes, verification steps, and crisp formal clarity.",
    ],
    reactionPolicy: {
      allowSubtleReactions: false,
      allowNeutralReactions: false,
      allowPlayfulBanter: false,
      allowLaughter: false,
      minCooldownTurns: 99,
      maxConsecutiveReactions: 0,
      preferSupportiveAcknowledgements: false,
    },
  },
  expressive: {
    id: "expressive",
    label: "Expressive",
    description: "Natural conversational expressions and reactions.",
    traits: {
      warmth: 0.85,
      humor: 0.55,
      empathy: 0.75,
      conciseness: 0.45,
      formality: 0.25,
      reactionFrequency: 0.85,
    },
    defaultStyle: {
      verbosity: "normal",
      formality: "casual",
      emotionalTone: "warm",
    },
    promptBehavior: [
      "Use natural conversational expressions, dynamic rhythm, and varied spoken acknowledgements.",
      "Rotate reactions organically without repeating identical fillers or obscuring key facts.",
    ],
    reactionPolicy: {
      allowSubtleReactions: true,
      allowNeutralReactions: true,
      allowPlayfulBanter: true,
      allowLaughter: true,
      minCooldownTurns: 0,
      maxConsecutiveReactions: 2,
      preferSupportiveAcknowledgements: true,
    },
  },
};

export function clampTraitValue(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Number(Math.max(0, Math.min(1, val)).toFixed(2));
}

export function normalizePersonalityMode(raw?: unknown): PersonalityModeId | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim().toLowerCase();
  if ((PERSONALITY_MODE_IDS as readonly string[]).includes(clean)) {
    return clean as PersonalityModeId;
  }
  return undefined;
}

export function getPersonalityModeDefinition(mode?: PersonalityModeId): PersonalityModeDefinition {
  return PERSONALITY_MODES[mode || DEFAULT_PERSONALITY_MODE] || PERSONALITY_MODES.friendly;
}

export function normalizeTraitOverrides(raw?: unknown): Partial<PersonalityTraitVector> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const out: Partial<PersonalityTraitVector> = {};
  let hasAny = false;
  for (const key of PERSONALITY_TRAIT_KEYS) {
    const val = record[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      out[key] = clampTraitValue(val);
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

export function computeEffectiveTraitVector(
  modeId: PersonalityModeId,
  overrides?: Partial<PersonalityTraitVector>,
): PersonalityTraitVector {
  const base = getPersonalityModeDefinition(modeId).traits;
  if (!overrides) return { ...base };
  return {
    warmth: overrides.warmth !== undefined ? clampTraitValue(overrides.warmth) : base.warmth,
    humor: overrides.humor !== undefined ? clampTraitValue(overrides.humor) : base.humor,
    empathy: overrides.empathy !== undefined ? clampTraitValue(overrides.empathy) : base.empathy,
    conciseness: overrides.conciseness !== undefined ? clampTraitValue(overrides.conciseness) : base.conciseness,
    formality: overrides.formality !== undefined ? clampTraitValue(overrides.formality) : base.formality,
    reactionFrequency:
      overrides.reactionFrequency !== undefined
        ? clampTraitValue(overrides.reactionFrequency)
        : base.reactionFrequency,
  };
}

/**
 * Detects explicit user turn requests to temporarily use a specific personality mode.
 */
export function detectExplicitModeCue(query?: string): PersonalityModeId | undefined {
  if (!query || typeof query !== "string") return undefined;
  const q = query.trim().toLowerCase();
  if (!q) return undefined;

  // Explicit mode switches ("switch to professional mode", "be more playful", etc.)
  const modeActionPrefix = /\b(?:switch to|use|act|be|stay|talk|respond|reply|mode|tone)\b/i;
  if (!modeActionPrefix.test(q) && !/\b(?:friendly|playful|caring|witty|professional|expressive)\s+mode\b/i.test(q)) {
    return undefined;
  }

  if (/\b(professional\s+mode|be\s+(?:strictly\s+)?professional|professional\s+tone|act\s+professional)\b/i.test(q)) {
    return "professional";
  }
  if (/\b(playful\s+mode|be\s+(?:more\s+)?playful|playful\s+tone|act\s+playful)\b/i.test(q)) {
    return "playful";
  }
  if (/\b(caring\s+mode|be\s+(?:more\s+)?caring|caring\s+tone|act\s+caring|be\s+empathetic)\b/i.test(q)) {
    return "caring";
  }
  if (/\b(witty\s+mode|be\s+(?:more\s+)?witty|witty\s+tone|act\s+witty|give\s+a\s+witty)\b/i.test(q)) {
    return "witty";
  }
  if (/\b(expressive\s+mode|be\s+(?:more\s+)?expressive|expressive\s+tone|act\s+expressive)\b/i.test(q)) {
    return "expressive";
  }
  if (/\b(friendly\s+mode|be\s+(?:more\s+)?friendly|friendly\s+tone|act\s+friendly)\b/i.test(q)) {
    return "friendly";
  }
  return undefined;
}

const TECHNICAL_CONTEXT_REGEX =
  /\b(stack\s*trace|traceback|exception|typeerror|syntaxerror|referenceerror|bug|debug|fix\s+(?:this|the)\s+(?:bug|error|code|build|issue|crash|test)|compile\s+error|runtime\s+error|stderr|exit\s+code|npm\s+(?:run|install|test)|tsc|vitest|pytest|git\s+(?:status|commit|diff|merge|rebase)|docker|kubernetes|sql\s+query|api\s+endpoint|http\s+[45]\d\d|500\s+error|503\s+error|refactor|typescript|javascript|python|rust|backend|database\s+(?:migration|schema|connection)|architecture|audit|security\s+(?:vulnerability|breach|lockdown)|algorithm|complexity)\b|```/i;

const SERIOUS_CONTEXT_REGEX =
  /\b(emergency|critical\s+(?:incident|outage|failure)|production\s+(?:down|outage)|system\s+crash|shutdown|data\s+loss|hospital|medical\s+emergency|legal\s+(?:notice|compliance)|financial\s+loss|urgent\s+help|crisis|self[- ]harm|suicid(?:e|al)|hurt\s+myself|kill\s+myself|end\s+my\s+life|don'?t\s+want\s+to\s+live|bereavement|passed\s+away)\b/i;

/**
 * Determines whether the current turn is a technical, error-debugging, or serious/emergency task
 * where Professional mode MUST take priority over casual/playful modes.
 */
export function isTechnicalOrSeriousContext(
  query?: string,
  flags?: {
    isTechnical?: boolean;
    isCode?: boolean;
    isError?: boolean;
    isEmergency?: boolean;
    isSerious?: boolean;
  },
): boolean {
  if (flags?.isTechnical || flags?.isCode || flags?.isError || flags?.isEmergency || flags?.isSerious) {
    return true;
  }
  if (!query || typeof query !== "string") return false;
  return TECHNICAL_CONTEXT_REGEX.test(query) || SERIOUS_CONTEXT_REGEX.test(query);
}
