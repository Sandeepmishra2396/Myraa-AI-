import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AVATAR_VIDEO_SOURCES,
  getAvatarVideoUrl,
  resolveAvatarAnimationState,
  toLegacyCharacterState,
} from "../../frontend/lib/avatarState";

const ROOT = path.resolve(__dirname, "../..");

describe("Avatar Video Assets & State-Based Animation Integration", () => {
  it("maps all three canonical animation states to consistent MP4 filenames", () => {
    expect(AVATAR_VIDEO_SOURCES).toEqual({
      idle: "/assets/idle.mp4",
      thinking: "/assets/thinking.mp4",
      speaking: "/assets/speaking.mp4",
    });
  });

  it("verifies idle, speaking, and thinking MP4 assets exist in public/assets and assets with backups preserved", () => {
    for (const dir of ["public/assets", "assets"]) {
      for (const name of ["idle.mp4", "speaking.mp4", "thinking.mp4"]) {
        const filePath = path.join(ROOT, dir, name);
        expect(fs.existsSync(filePath)).toBe(true);
        expect(fs.statSync(filePath).size).toBeGreaterThan(0);
      }
      expect(fs.existsSync(path.join(ROOT, dir, "talking.mp4"))).toBe(false);
    }

    const backupDir = path.join(ROOT, "backups/avatar_videos_backup_20261210");
    for (const sub of ["public_assets", "root_assets"]) {
      for (const name of ["idle.mp4", "talking.mp4", "thinking.mp4"]) {
        expect(fs.existsSync(path.join(backupDir, sub, name))).toBe(true);
      }
    }
  });

  it("1. Application starts in IDLE state", () => {
    const state = resolveAvatarAnimationState({
      liveState: "disconnected",
      isProcessing: false,
      isSpeaking: false,
    });
    expect(state).toBe("idle");
    expect(toLegacyCharacterState(state)).toBe("idle");
  });

  it("2. User sends a message / AI processes -> THINKING state", () => {
    const state = resolveAvatarAnimationState({
      liveState: "listening",
      isProcessing: true,
      isSpeaking: false,
    });
    expect(state).toBe("thinking");
    expect(toLegacyCharacterState(state)).toBe("thinking");
  });

  it("3. AI starts voice playback -> SPEAKING state takes priority over THINKING", () => {
    const state = resolveAvatarAnimationState({
      liveState: "speaking",
      isProcessing: true,
    });
    expect(state).toBe("speaking");
    expect(toLegacyCharacterState(state)).toBe("talking");

    const explicitSpeaking = resolveAvatarAnimationState({
      liveState: "listening",
      isSpeaking: true,
      isProcessing: true,
      characterState: "thinking",
    });
    expect(explicitSpeaking).toBe("speaking");
  });

  it("4. Voice playback ends -> IDLE when processing complete, or THINKING if still processing", () => {
    expect(
      resolveAvatarAnimationState({
        liveState: "listening",
        isProcessing: false,
      }),
    ).toBe("idle");

    expect(
      resolveAvatarAnimationState({
        liveState: "listening",
        isProcessing: true,
      }),
    ).toBe("thinking");
  });

  it("5. Thinking completes without voice -> returns to IDLE", () => {
    const duringThinking = resolveAvatarAnimationState({
      liveState: "listening",
      isProcessing: true,
    });
    const afterTurnComplete = resolveAvatarAnimationState({
      liveState: "listening",
      isProcessing: false,
    });
    expect(duringThinking).toBe("thinking");
    expect(afterTurnComplete).toBe("idle");
  });

  it("6. Handles rapid state transitions deterministically without invalid states", () => {
    const sequence = [
      resolveAvatarAnimationState({ liveState: "disconnected", isProcessing: false }),
      resolveAvatarAnimationState({ liveState: "connecting", isProcessing: true }),
      resolveAvatarAnimationState({ liveState: "listening", isProcessing: true }),
      resolveAvatarAnimationState({ liveState: "speaking", isProcessing: true }),
      resolveAvatarAnimationState({ liveState: "speaking", isProcessing: false }),
      resolveAvatarAnimationState({ liveState: "listening", isProcessing: false }),
      resolveAvatarAnimationState({ liveState: "disconnected", isProcessing: false }),
    ];
    expect(sequence).toEqual([
      "idle",
      "thinking",
      "thinking",
      "speaking",
      "speaking",
      "idle",
      "idle",
    ]);
  });

  it("supports legacy characterState prop compatibility in AvatarRenderer", () => {
    expect(resolveAvatarAnimationState({ characterState: "talking" })).toBe("speaking");
    expect(resolveAvatarAnimationState({ characterState: "thinking" })).toBe("thinking");
    expect(resolveAvatarAnimationState({ characterState: "sitting" })).toBe("idle");
    expect(resolveAvatarAnimationState({ characterState: "walking" })).toBe("idle");
  });

  it("appends cache-busting version query parameters to avatar video URLs when supplied", () => {
    expect(getAvatarVideoUrl("idle", "")).toBe("/assets/idle.mp4");
    expect(getAvatarVideoUrl("idle", "abc123def456")).toBe("/assets/idle.mp4?v=abc123def456");
    expect(getAvatarVideoUrl("thinking", "abc123def456")).toBe("/assets/thinking.mp4?v=abc123def456");
    expect(getAvatarVideoUrl("speaking", "abc123def456")).toBe("/assets/speaking.mp4?v=abc123def456");
  });
});
