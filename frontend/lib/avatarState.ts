import type { LiveState } from "./audio";

declare const __MYRAA_AVATAR_VERSION__: string | undefined;

export type AvatarAnimationState = "idle" | "thinking" | "speaking";
export type LegacyCharacterState = "idle" | "thinking" | "talking" | "sitting" | "walking";

export const AVATAR_VIDEO_SOURCES: Record<AvatarAnimationState, string> = {
  idle: "/assets/idle.mp4",
  thinking: "/assets/thinking.mp4",
  speaking: "/assets/speaking.mp4",
};

/**
 * Resolve the browser-facing URL for an avatar state video, appending a
 * build-time content hash query parameter when available so updated MP4s
 * immediately bypass any previously cached immutable responses on Render/CDNs.
 */
export function getAvatarVideoUrl(
  state: AvatarAnimationState,
  versionOverride?: string,
): string {
  const baseUrl = AVATAR_VIDEO_SOURCES[state];
  const version =
    versionOverride ??
    (typeof __MYRAA_AVATAR_VERSION__ !== "undefined" ? __MYRAA_AVATAR_VERSION__ : "");
  return version ? `${baseUrl}?v=${encodeURIComponent(version)}` : baseUrl;
}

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
