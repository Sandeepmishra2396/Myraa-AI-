import type { LiveState } from "./audio";

export type AvatarAnimationState = "idle" | "thinking" | "speaking";
export type LegacyCharacterState = "idle" | "thinking" | "talking" | "sitting" | "walking";

export const AVATAR_VIDEO_SOURCES: Record<AvatarAnimationState, string> = {
  idle: "/assets/idle.mp4",
  thinking: "/assets/thinking.mp4",
  speaking: "/assets/speaking.mp4",
};

export interface AvatarStateInputs {
  isSpeaking?: boolean;
  liveState?: LiveState | string;
  isProcessing?: boolean;
  characterState?: LegacyCharacterState;
}

/**
 * Centralized avatar animation state resolver.
 * Priority:
 *   1. SPEAKING - active audio output / voice playback
 *   2. THINKING - active AI request / reasoning / tool execution
 *   3. IDLE     - waiting for user input
 */
export function resolveAvatarAnimationState(inputs: AvatarStateInputs): AvatarAnimationState {
  if (inputs.isSpeaking || inputs.liveState === "speaking" || inputs.characterState === "talking") {
    return "speaking";
  }
  if (inputs.isProcessing || inputs.characterState === "thinking") {
    return "thinking";
  }
  return "idle";
}

export function toLegacyCharacterState(
  state: AvatarAnimationState,
): "idle" | "thinking" | "talking" {
  return state === "speaking" ? "talking" : state;
}
