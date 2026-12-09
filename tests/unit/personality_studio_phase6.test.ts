/**
 * MYRAA — Phase 6: Frontend Personality Studio Test Suite
 *
 * Verifies:
 *   1. Component rendering (React 19 SSR via react-dom/server) of all 6 modes, 6 trait sliders,
 *      voice preset selector, userName/language inputs, response preview, unsaved changes badge,
 *      Save/Reset/Cancel buttons, loading/error states, and SettingsPanel tab integration.
 *   2. Mode switching & trait slider draft helpers + dirty tracking.
 *   3. End-to-end backend API integration (GET /api/companion/persona, GET /api/voice/personality,
 *      PUT /api/companion/persona) with operator token authentication, RBAC fail-closed checks,
 *      no secret leakage, persistence across simulated restart, and active Gemini Live rotation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "fs/promises";
import path from "path";
import http from "http";
import { EventEmitter } from "events";

const mockLiveConnectCalls: any[] = [];
const mockSendClientContent = vi.fn();
const mockSendRealtimeInput = vi.fn();
const mockSendToolResponse = vi.fn();
const mockSessionClose = vi.fn();
let capturedLiveCallbacks: any = null;

vi.mock("@google/genai", () => {
  class MockGoogleGenAI {
    live = {
      connect: vi.fn(async (params: any) => {
        mockLiveConnectCalls.push(params);
        capturedLiveCallbacks = params?.callbacks;
        return {
          sendClientContent: mockSendClientContent,
          sendRealtimeInput: mockSendRealtimeInput,
          sendToolResponse: mockSendToolResponse,
          close: mockSessionClose,
        };
      }),
    };
    models = { generateContent: vi.fn() };
  }
  return {
    GoogleGenAI: MockGoogleGenAI,
    Modality: { AUDIO: "AUDIO" },
    EndSensitivity: { END_SENSITIVITY_HIGH: "END_SENSITIVITY_HIGH" },
    Type: {
      OBJECT: "OBJECT",
      ARRAY: "ARRAY",
      STRING: "STRING",
      NUMBER: "NUMBER",
      INTEGER: "INTEGER",
      BOOLEAN: "BOOLEAN",
    },
  };
});

import {
  PersonalityStudio,
  STUDIO_MODE_CONFIGS,
  TRAIT_CONTROL_META,
  applyModeSelectionToDraft,
  buildFactoryDefaultDraft,
  buildInitialDraft,
  buildPersonaUpdatePayload,
  buildPersonalityPreviewText,
  isDraftDirty,
  loadPersonalityStudioData,
  savePersonalityStudioData,
  type StudioPersonalityModeId,
} from "../../frontend/components/PersonalityStudio.tsx";
import { SettingsPanel } from "../../frontend/components/SettingsPanel.tsx";
import { DEFAULT_SETTINGS } from "../../frontend/lib/settingsStore.ts";
import { CompanionPersonaStore } from "../../backend/companion/CompanionPersonaStore.ts";
import { personalityEngine } from "../../backend/personality/PersonalityEngine.ts";
import {
  GeminiSessionFactory,
  invalidateInstructionsCache,
} from "../../backend/ai/GeminiSessionFactory.ts";
import { ConversationManager } from "../../backend/conversation/ConversationManager.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { languageManager } from "../../backend/voice/LanguageManager.ts";
import { naturalReactionEngine } from "../../backend/voice/NaturalReactionEngine.ts";
import { dataFile } from "../../backend/server_paths.ts";

describe("Phase 6 — MYRAA Frontend Personality Studio", () => {
  let originalSettingsContent: string | null = null;
  let originalPersonaContent: string | null = null;
  const settingsPath = dataFile("settings.json");
  const singletonPersonaPath = dataFile("companion_persona.json");

  beforeEach(async () => {
    vi.clearAllMocks();
    mockLiveConnectCalls.length = 0;
    capturedLiveCallbacks = null;
    try {
      originalSettingsContent = await fs.readFile(settingsPath, "utf-8");
    } catch {
      originalSettingsContent = null;
    }
    try {
      originalPersonaContent = await fs.readFile(singletonPersonaPath, "utf-8");
    } catch {
      originalPersonaContent = null;
    }
    languageManager.resetState();
    naturalReactionEngine.resetState();
    invalidateInstructionsCache();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase6_test_setup");
    }
    securityPolicyEngine.resetForTesting();
  });

  afterEach(async () => {
    languageManager.resetState();
    naturalReactionEngine.resetState();
    invalidateInstructionsCache();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase6_test_teardown");
    }
    securityPolicyEngine.resetForTesting();

    if (originalSettingsContent !== null) {
      await fs.writeFile(settingsPath, originalSettingsContent, "utf-8").catch(() => {});
    }
    if (originalPersonaContent !== null) {
      await fs.writeFile(singletonPersonaPath, originalPersonaContent, "utf-8").catch(() => {});
    } else {
      await fs.unlink(singletonPersonaPath).catch(() => {});
    }
  });

  // ── 1. Component Rendering & SettingsPanel Tab Integration ──────────────────

  describe("1. React Component Rendering & Responsive UI", () => {
    it("renders loading, error/retry, clean loaded, and unsaved-dirty states cleanly", () => {
      // Loading state
      const loadingHtml = renderToStaticMarkup(
        React.createElement(PersonalityStudio, {
          ensureOperatorAccessToken: async () => "tok",
          initialData: { loading: true },
        }),
      );
      expect(loadingHtml).toContain("data-testid=\"personality-studio-loading\"");
      expect(loadingHtml).toContain("Loading Personality Studio");

      // Error + Retry state
      const errorHtml = renderToStaticMarkup(
        React.createElement(PersonalityStudio, {
          ensureOperatorAccessToken: async () => "tok",
          initialData: { loading: false, loadError: "Backend offline" },
        }),
      );
      expect(errorHtml).toContain("data-testid=\"personality-studio-error\"");
      expect(errorHtml).toContain("Backend offline");
      expect(errorHtml).toContain("data-testid=\"personality-retry-btn\"");

      // Clean loaded state
      const baseDraft = buildInitialDraft({
        personaMode: "witty",
        voicePreset: "Puck",
        userName: "Aarav",
        preferredLanguage: "hinglish",
      });
      const cleanHtml = renderToStaticMarkup(
        React.createElement(PersonalityStudio, {
          ensureOperatorAccessToken: async () => "tok",
          initialData: {
            loading: false,
            baseline: baseDraft,
            draft: baseDraft,
          },
        }),
      );

      // Six modes rendered + responsive grid classes
      expect(cleanHtml).toContain("grid-cols-1 sm:grid-cols-2");
      for (const m of STUDIO_MODE_CONFIGS) {
        expect(cleanHtml).toContain(`data-testid="personality-mode-${m.id}"`);
        expect(cleanHtml).toContain(m.label);
      }
      // Six trait sliders rendered
      for (const t of TRAIT_CONTROL_META) {
        expect(cleanHtml).toContain(`data-testid="trait-slider-${t.key}"`);
        expect(cleanHtml).toContain(t.label);
      }
      // Voice presets, userName, language, preview, and action buttons
      expect(cleanHtml).toContain("data-testid=\"voice-preset-select\"");
      expect(cleanHtml).toContain("Puck");
      expect(cleanHtml).toContain("data-testid=\"persona-user-name-input\"");
      expect(cleanHtml).toContain("Aarav");
      expect(cleanHtml).toContain("data-testid=\"persona-language-select\"");
      expect(cleanHtml).toContain("data-testid=\"personality-preview-text\"");
      expect(cleanHtml).toContain("data-testid=\"personality-save-btn\"");
      expect(cleanHtml).toContain("data-testid=\"personality-reset-btn\"");
      expect(cleanHtml).toContain("data-testid=\"personality-cancel-btn\"");
      expect(cleanHtml).not.toContain("data-testid=\"personality-unsaved-badge\"");

      // Dirty state shows Unsaved changes badge
      const editedDraft = applyModeSelectionToDraft(baseDraft, "caring");
      const dirtyHtml = renderToStaticMarkup(
        React.createElement(PersonalityStudio, {
          ensureOperatorAccessToken: async () => "tok",
          initialData: {
            loading: false,
            baseline: baseDraft,
            draft: editedDraft,
          },
        }),
      );
      expect(dirtyHtml).toContain("data-testid=\"personality-unsaved-badge\"");
      expect(dirtyHtml).toContain("Unsaved changes");
    });

    it("integrates PERSONALITY tab directly inside SettingsPanel alongside existing tabs", () => {
      const html = renderToStaticMarkup(
        React.createElement(SettingsPanel, {
          isOpen: true,
          onClose: () => {},
          requestedTab: "personality",
          settings: DEFAULT_SETTINGS,
          onChange: () => {},
          themeColor: "sky",
        }),
      );
      expect(html).toContain("data-testid=\"settings-tab-personality\"");
      expect(html).toContain("PERSONALITY");
      expect(html).toContain("data-testid=\"settings-tab-general\"");
      expect(html).toContain("data-testid=\"settings-tab-voice\"");
      expect(html).toContain("data-testid=\"personality-studio-loading\"");
    });
  });

  // ── 2. Mode Switching, Trait Updates & Preview Logic ────────────────────────

  describe("2. Mode Selection, Trait Updates & Preview Helpers", () => {
    it("updates trait vector, voice preset, preview text, and dirty status cleanly across all 6 modes", () => {
      const initial = buildFactoryDefaultDraft();
      expect(isDraftDirty(initial, initial)).toBe(false);

      const expectedVoices: Record<StudioPersonalityModeId, string> = {
        friendly: "Aoede",
        playful: "Zephyr",
        caring: "Leda",
        witty: "Puck",
        professional: "Kore",
        expressive: "Aoede",
      };

      const previews = new Set<string>();
      for (const m of STUDIO_MODE_CONFIGS) {
        const next = applyModeSelectionToDraft(initial, m.id);
        expect(next.personaMode).toBe(m.id);
        expect(next.voicePreset).toBe(expectedVoices[m.id]);
        expect(next.traitOverrides).toEqual(m.traits);
        previews.add(buildPersonalityPreviewText({ ...next, userName: "Riya", preferredLanguage: "english" }));
        if (m.id !== "friendly") {
          expect(isDraftDirty(initial, next)).toBe(true);
        }
      }
      expect(previews.size).toBe(6);

      // Trait tweak triggers dirty & updates payload communicationStyle
      const tweaked = {
        ...applyModeSelectionToDraft(initial, "friendly"),
        traitOverrides: { ...initial.traitOverrides, conciseness: 0.9, formality: 0.85 },
      };
      expect(isDraftDirty(initial, tweaked)).toBe(true);
      const payload = buildPersonaUpdatePayload(tweaked);
      expect((payload.communicationStyle as any).verbosity).toBe("concise");
      expect((payload.communicationStyle as any).formality).toBe("professional");
    });
  });

  // ── 3. API Auth, Persistence Across Restart & Live Session Synchronization ──

  describe("3. API Persistence, Operator Auth & Live Session Synchronization", () => {
    it("loads via GET APIs, enforces operator auth, persists all 6 modes/traits across restart, and rotates Gemini Live session", async () => {
      const origKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = "AIzaSyPhase6MockLiveKey123456";

      const app = createHttpApp();
      mountCompanionRoutes(app);
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as any).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        // Connect an active Gemini Live session first in Friendly mode
        const mgr = new ConversationManager(new GeminiSessionFactory(), { drainInterChunkDelayMs: 0 });
        const clientWs: any = new EventEmitter();
        clientWs.readyState = 1;
        clientWs.send = vi.fn();
        clientWs.close = vi.fn();
        await mgr.handleConnection(clientWs);
        expect(mockLiveConnectCalls.length).toBe(1);

        // 1. Load initial Studio data
        const initialLoaded = await loadPersonalityStudioData(baseUrl);
        expect(initialLoaded.voiceSummary.supportedVoicePresets).toContain("Leda");
        expect(initialLoaded.voiceSummary.supportedVoicePresets).toContain("Puck");
        expect(JSON.stringify(initialLoaded)).not.toContain("AIzaSy");

        // 2. Reject unauthenticated save (fail-closed)
        const modifiedDraft = {
          ...applyModeSelectionToDraft(initialLoaded.draft, "caring", initialLoaded.voiceSummary),
          userName: "Meera",
          preferredLanguage: "japanese",
          traitOverrides: {
            warmth: 0.95,
            humor: 0.1,
            empathy: 0.98,
            conciseness: 0.45,
            formality: 0.35,
            reactionFrequency: 0.3,
          },
        };
        await expect(
          savePersonalityStudioData({
            draft: modifiedDraft,
            getToken: async () => null,
            baseUrl,
          }),
        ).rejects.toThrow(/MISSING_OPERATOR_TOKEN|Authorization/i);

        // 3. Reject read_only RBAC role
        const { tokens: roTokens } = identityAuthManager.createSession({
          deviceId: "p6_readonly",
          identityId: "viewer",
          role: "read_only",
          ipAddress: "127.0.0.1",
        });
        await expect(
          savePersonalityStudioData({
            draft: modifiedDraft,
            getToken: async () => roTokens.accessToken,
            baseUrl,
          }),
        ).rejects.toThrow(/FORBIDDEN_ROLE|INSUFFICIENT_ROLE|not permitted/i);

        // 4. Save cleanly with valid operator token (simulating SettingsPanel ensureOperatorAccessToken)
        const { tokens: opTokens } = identityAuthManager.createSession({
          deviceId: "desktop_local",
          identityId: "local_operator",
          role: "standard",
          ipAddress: "127.0.0.1",
        });
        const savedResult = await savePersonalityStudioData({
          draft: modifiedDraft,
          getToken: async () => opTokens.accessToken,
          baseUrl,
        });
        expect(savedResult.savedPersona.personaMode).toBe("caring");
        expect(savedResult.savedPersona.voicePreset).toBe("Leda");
        expect(savedResult.savedPersona.userName).toBe("Meera");
        expect(savedResult.savedPersona.preferredLanguage).toBe("japanese");

        // Active Gemini Live WebSocket received personality_updated & queued rotation
        const statusFrames = clientWs.send.mock.calls
          .map((c: any[]) => JSON.parse(c[0]))
          .filter((m: any) => m.type === "status" && m.status === "personality_updated");
        expect(statusFrames.length).toBeGreaterThanOrEqual(1);
        expect(statusFrames[0].mode).toBe("caring");
        expect(statusFrames[0].voicePreset).toBe("Leda");

        // Finish turn & trigger rotation -> new Gemini session starts with Leda voice
        capturedLiveCallbacks?.onmessage?.({ serverContent: { turnComplete: true } });
        await new Promise((r) => setTimeout(r, 80));
        capturedLiveCallbacks?.onclose?.({ code: 1000, reason: "personality_update" });
        await new Promise((r) => setTimeout(r, 420));
        expect(mockLiveConnectCalls.length).toBeGreaterThanOrEqual(2);
        expect(
          mockLiveConnectCalls[mockLiveConnectCalls.length - 1].config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,
        ).toBe("Leda");

        // 5. Simulate application restart & reload from encrypted companion_persona.json via fresh store & GET endpoint
        const rawDisk = await fs.readFile(singletonPersonaPath, "utf-8");
        expect(rawDisk).toContain("myraa-aes-256-gcm");
        const freshStore = new CompanionPersonaStore(singletonPersonaPath);
        const reloadedFromDisk = await freshStore.getPersona();
        expect(reloadedFromDisk.personaMode).toBe("caring");
        expect(reloadedFromDisk.voicePreset).toBe("Leda");
        expect(reloadedFromDisk.userName).toBe("Meera");
        expect(reloadedFromDisk.preferredLanguage).toBe("japanese");
        expect(reloadedFromDisk.traitOverrides?.empathy).toBe(0.98);

        const reloadedViaHttp = await loadPersonalityStudioData(baseUrl);
        expect(reloadedViaHttp.draft.personaMode).toBe("caring");
        expect(reloadedViaHttp.draft.voicePreset).toBe("Leda");
        expect(reloadedViaHttp.draft.traitOverrides.empathy).toBe(0.98);

        // 6. Reset Defaults persists friendly baseline cleanly
        const resetResult = await savePersonalityStudioData({
          draft: buildFactoryDefaultDraft(),
          getToken: async () => opTokens.accessToken,
          baseUrl,
        });
        expect(resetResult.draft.personaMode).toBe("friendly");
        expect(resetResult.draft.voicePreset).toBe("Aoede");
        expect(resetResult.draft.preferredLanguage).toBe("hinglish");

        clientWs.emit("close");
      } finally {
        if (origKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = origKey;
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
