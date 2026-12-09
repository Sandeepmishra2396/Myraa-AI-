/**
 * MYRAA — Phase 5: Voice Personality Integration Test Suite
 *
 * Verifies:
 *   1. Six-mode VoicePersonalityConfig mapping, allow-listed Gemini prebuilt voice presets, & honest capability flags
 *   2. Synchronization with PersonalityEngine, EmotionMoodAnalyzer, SpeechProsodyEngine, NaturalReactionEngine & HumanConversationEngine
 *   3. Professional priority enforcement during technical/serious tasks (blocks bypass fillers/laughter & keeps clear tone)
 *   4. Language compatibility (Hindi, Hinglish, English, Japanese Kore preservation, Bengali)
 *   5. VoiceSynthesizer integration (dynamic prebuiltVoiceConfig.voiceName + warmth/contour PCM shaping)
 *   6. HTTP voice/persona API validation & endpoints (/api/voice/personality, /api/voice/prosody, /api/voice/synthesize, PUT /api/companion/persona)
 *   7. Gemini Live audio/text consistency (transcription_final matches spoken audio & dialogueHistory; interrupted cleanup)
 *   8. Safe live-session switching & rotation when personaMode / voicePreset changes mid-conversation
 *   9. ChatInterface TTS & frontend audio architecture parity checks
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs/promises";
import path from "path";
import os from "os";
import http from "http";
import { EventEmitter } from "events";

const mockLiveConnectCalls: any[] = [];
const mockGenerateContentCalls: any[] = [];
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
    models = {
      generateContent: vi.fn(async (params: any) => {
        mockGenerateContentCalls.push(params);
        const pcm = Buffer.alloc(4800);
        return {
          candidates: [
            {
              content: {
                parts: [{ inlineData: { data: pcm.toString("base64") } }],
              },
            },
          ],
        };
      }),
    };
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
  DEFAULT_PERSONALITY_MODE,
  MODE_VOICE_PROFILES,
  PERSONALITY_MODE_IDS,
  SUPPORTED_GEMINI_VOICE_PRESETS,
  VOICE_PROVIDER_CAPABILITIES,
  PersonalityEngine,
  personalityEngine,
  normalizeGeminiVoicePreset,
  mapActiveLanguageToIso639,
  resolveVoicePersonalityProfile,
  emotionMoodAnalyzer,
  type PersonalityModeId,
} from "../../backend/personality/index.ts";
import { CompanionPersonaStore } from "../../backend/companion/CompanionPersonaStore.ts";
import { SpeechProsodyEngine } from "../../backend/voice/SpeechProsodyEngine.ts";
import { VoiceSynthesizer } from "../../backend/voice/VoiceSynthesizer.ts";
import { HumanConversationEngine } from "../../backend/voice/HumanConversationEngine.ts";
import { naturalReactionEngine } from "../../backend/voice/NaturalReactionEngine.ts";
import { languageManager } from "../../backend/voice/LanguageManager.ts";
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
import { dataFile } from "../../backend/server_paths.ts";

describe("Phase 5 — MYRAA Voice Personality Integration", () => {
  let tempDir: string;
  let tempPersonaPath: string;
  let originalSettingsContent: string | null = null;
  let originalPersonaContent: string | null = null;
  const settingsPath = dataFile("settings.json");
  const singletonPersonaPath = dataFile("companion_persona.json");

  beforeEach(async () => {
    vi.clearAllMocks();
    mockLiveConnectCalls.length = 0;
    mockGenerateContentCalls.length = 0;
    capturedLiveCallbacks = null;

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "myraa-p5-voice-"));
    tempPersonaPath = path.join(tempDir, "companion_persona.json");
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
    emotionMoodAnalyzer.resetState();
    invalidateInstructionsCache();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase5_test_setup");
    }
    securityPolicyEngine.resetForTesting();
  });

  afterEach(async () => {
    languageManager.resetState();
    naturalReactionEngine.resetState();
    emotionMoodAnalyzer.resetState();
    invalidateInstructionsCache();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase5_test_teardown");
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
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  // ── 1. Voice-Personality Configuration & Provider Capabilities ─────────────

  describe("1. Voice-Personality Configuration & Supported Presets", () => {
    it("maps all six personality modes to distinct voice parameters and allow-listed Gemini presets", () => {
      for (const mode of PERSONALITY_MODE_IDS) {
        const cfg = MODE_VOICE_PROFILES[mode];
        expect(cfg).toBeDefined();
        expect(SUPPORTED_GEMINI_VOICE_PRESETS).toContain(cfg.defaultVoicePreset);
        expect(cfg.rateMultiplier).toBeGreaterThanOrEqual(0.85);
        expect(cfg.rateMultiplier).toBeLessThanOrEqual(1.2);
        expect(cfg.pitchMultiplier).toBeGreaterThanOrEqual(0.9);
        expect(cfg.pitchMultiplier).toBeLessThanOrEqual(1.15);
        expect(cfg.speakingStyle.length).toBeGreaterThan(15);
      }

      expect(MODE_VOICE_PROFILES.friendly.defaultVoicePreset).toBe("Aoede");
      expect(MODE_VOICE_PROFILES.playful.defaultVoicePreset).toBe("Zephyr");
      expect(MODE_VOICE_PROFILES.caring.defaultVoicePreset).toBe("Leda");
      expect(MODE_VOICE_PROFILES.witty.defaultVoicePreset).toBe("Puck");
      expect(MODE_VOICE_PROFILES.professional.defaultVoicePreset).toBe("Kore");
      expect(MODE_VOICE_PROFILES.expressive.defaultVoicePreset).toBe("Aoede");

      // Caring is calmer/slower with larger breathing pauses than Playful
      expect(MODE_VOICE_PROFILES.caring.rateMultiplier).toBeLessThan(MODE_VOICE_PROFILES.playful.rateMultiplier);
      expect(MODE_VOICE_PROFILES.caring.pauseScale).toBeGreaterThan(MODE_VOICE_PROFILES.professional.pauseScale);

      // Capability honesty: Gemini Live doesn't expose raw numeric rate/pitch knobs natively
      expect(VOICE_PROVIDER_CAPABILITIES.geminiLive.voicePresetSupported).toBe(true);
      expect(VOICE_PROVIDER_CAPABILITIES.geminiLive.midSessionVoiceSwitchRequiresRotation).toBe(true);
      expect(VOICE_PROVIDER_CAPABILITIES.geminiLive.nativeRateControlSupported).toBe(false);
      expect(VOICE_PROVIDER_CAPABILITIES.geminiLive.nativePitchControlSupported).toBe(false);
      expect(VOICE_PROVIDER_CAPABILITIES.geminiLive.pcmPlaybackRateLocked).toBe(1.0);
      expect(VOICE_PROVIDER_CAPABILITIES.voiceSynthesizerFormant.rateSupported).toBe(true);
      expect(VOICE_PROVIDER_CAPABILITIES.webSpeechSynthesis.rateSupported).toBe(true);
    });

    it("normalizes supported Gemini voice presets and rejects invalid/unsupported names", () => {
      expect(normalizeGeminiVoicePreset("kore")).toBe("Kore");
      expect(normalizeGeminiVoicePreset("  ZEPHYR ")).toBe("Zephyr");
      expect(normalizeGeminiVoicePreset("FakeVoice123")).toBeUndefined();
      expect(normalizeGeminiVoicePreset(undefined)).toBeUndefined();

      expect(mapActiveLanguageToIso639("hinglish")).toBe("hi");
      expect(mapActiveLanguageToIso639("hindi")).toBe("hi");
      expect(mapActiveLanguageToIso639("english")).toBe("en");
      expect(mapActiveLanguageToIso639("japanese")).toBe("ja");
    });

    it("preserves Japanese native Kore preset unless overridden by explicit user voicePreset", () => {
      const jaDefault = resolveVoicePersonalityProfile({
        mode: "playful",
        language: "japanese",
      });
      expect(jaDefault.voicePreset).toBe("Kore");
      expect(jaDefault.voicePresetSource).toBe("language_profile");

      const jaExplicit = resolveVoicePersonalityProfile({
        mode: "playful",
        language: "japanese",
        explicitVoicePreset: "Puck",
      });
      expect(jaExplicit.voicePreset).toBe("Puck");
      expect(jaExplicit.voicePresetSource).toBe("explicit_preference");
    });
  });

  // ── 2. Prosody, Reaction, Pacing & Emotion Synchronization ─────────────────

  describe("2. Mode-Aware Prosody, Emotion & Technical Priority Synchronization", () => {
    it("produces mode-differentiated rate, pitch, warmth, pauseScale, and reaction gating across all 6 modes", () => {
      const prosodyEngine = new SpeechProsodyEngine();
      const baseText = "Everything is looking good, we can try that idea right away!";
      const basePrompt = "Hey Myraa that joke was hilarious haha!";

      const outputs = new Map<PersonalityModeId, ReturnType<SpeechProsodyEngine["transformSpeech"]>>();
      for (const mode of PERSONALITY_MODE_IDS) {
        prosodyEngine.resetState();
        const res = prosodyEngine.transformSpeech(baseText, {
          userPrompt: basePrompt,
          personalityMode: mode,
          forceLanguage: "english",
        });
        outputs.set(mode, res);
      }

      const prof = outputs.get("professional")!;
      const play = outputs.get("playful")!;
      const care = outputs.get("caring")!;
      const wit = outputs.get("witty")!;
      const expr = outputs.get("expressive")!;
      const friend = outputs.get("friendly")!;

      expect(prof.decision.shouldAddReaction).toBe(false);
      expect(prof.decision.shouldAddLaughter).toBe(false);
      expect(prof.profile.warmth).toBe("clear");
      expect(prof.audioHints.voice).toBe("Kore");

      expect(care.decision.shouldAddLaughter).toBe(false);
      expect(care.profile.rate).toBeLessThan(play.profile.rate);
      expect(care.profile.pitch).toBeLessThan(play.profile.pitch);
      expect(care.profile.pauseScale).toBeGreaterThan(prof.profile.pauseScale!);

      expect(play.decision.shouldAddLaughter).toBe(true);
      expect(play.audioHints.voice).toBe("Zephyr");
      expect(wit.audioHints.voice).toBe("Puck");
      expect(friend.audioHints.voice).toBe("Aoede");
      expect(expr.audioHints.voice).toBe("Aoede");
    });

    it("enforces Professional mode voice behavior during technical/error tasks even when configured mode is Playful", () => {
      const prosodyEngine = new SpeechProsodyEngine();
      const res = prosodyEngine.transformSpeech("Check stack trace line 42 in auth.ts before retrying.", {
        userPrompt: "Ugh this TypeError keeps crashing! Haha what a joke",
        personalityMode: "playful",
        forceLanguage: "english",
      });

      expect(res.profile.personalityMode).toBe("professional");
      expect(res.profile.warmth).toBe("clear");
      expect(res.decision.shouldAddReaction).toBe(false);
      expect(res.decision.shouldAddLaughter).toBe(false);

      const pacingEngine = HumanConversationEngine.getInstance();
      const pacing = pacingEngine.decidePacing("Fix TypeError in auth.ts", "english", [], "playful");
      expect(pacing.acknowledgement).toBe("");
      expect(pacing.instructionDirective).toContain("concise");
    });

    it("softens voice rate and pitch gently when EmotionMoodAnalyzer detects frustrated/confused user state", () => {
      const emotionRes = emotionMoodAnalyzer.analyze({
        query: "Yaar ye bilkul samajh nahi aa raha, fir se atak gaya!",
        sessionId: "p5-em-frust",
        recordTurn: true,
      });

      const resolved = resolveVoicePersonalityProfile({
        mode: "playful",
        language: "hinglish",
        emotionAnalysis: emotionRes,
      });

      expect(resolved.allowLaughter).toBe(false);
      expect(resolved.rateMultiplier).toBeLessThanOrEqual(0.96);
      expect(resolved.pauseScale).toBeGreaterThanOrEqual(1.12);
    });
  });

  // ── 3. VoiceSynthesizer & HTTP Voice/Persona Endpoints ─────────────────────

  describe("3. VoiceSynthesizer & API Validation Integration", () => {
    it("passes resolved prebuiltVoiceConfig.voiceName and ISO languageCode into Gemini TTS and modulates formant PCM by warmth/ending", async () => {
      const store = new CompanionPersonaStore(tempPersonaPath);
      await store.savePersona({ personaMode: "caring", preferredLanguage: "hinglish" });

      const synth = new VoiceSynthesizer();
      const res = await synth.synthesize(
        "Everything will be okay, step by step.",
        { personalityMode: "caring", forceLanguage: "english" },
        { format: "wav" },
        "AIzaSyMockPhase5Key123456",
      );

      expect(res.prosody.profile.personalityMode).toBe("caring");
      expect(res.prosody.audioHints.voice).toBe("Leda");
      expect(mockGenerateContentCalls.length).toBe(1);
      expect(mockGenerateContentCalls[0].config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Leda");
      expect(mockGenerateContentCalls[0].config.speechConfig.languageCode).toBe("en");
      expect(mockGenerateContentCalls[0].contents).toContain("caring mode");
      expect(res.audio.wavBuffer).toBeDefined();

      // Offline formant synthesis with distinct warmth / ending shapes cleanly
      const calmPcm = synth.generateProceduralPcm("Step one is done.", 24000, 0.94, 0.97, "calm", "english", "gentle", "falling");
      const brightPcm = synth.generateProceduralPcm("Great job today!", 24000, 1.06, 1.05, "happy", "english", "bright", "melodic");
      expect(calmPcm.length).toBeGreaterThan(1000);
      expect(brightPcm.length).toBeGreaterThan(1000);
    });

    it("validates voicePreset on PUT /api/companion/persona and exposes mode-aware /api/voice/personality and /api/voice/prosody", async () => {
      const app = createHttpApp();
      mountCompanionRoutes(app);

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address() as any;
      const port = addr.port;

      try {
        const { tokens } = identityAuthManager.createSession({
          deviceId: "p5_api_dev",
          identityId: "local_operator",
          role: "admin",
          ipAddress: "127.0.0.1",
        });

        // Invalid voicePreset -> 400 INVALID_PERSONA
        const invalidResp = await fetch(`http://127.0.0.1:${port}/api/companion/persona`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokens.accessToken}`,
          },
          body: JSON.stringify({ voicePreset: "InvalidRobot99" }),
        });
        expect(invalidResp.status).toBe(400);
        const invalidJson = await invalidResp.json();
        expect(invalidJson.error).toContain("voicePreset");

        // Valid mode + voicePreset -> persisted and reflected by /api/voice/personality
        const validResp = await fetch(`http://127.0.0.1:${port}/api/companion/persona`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokens.accessToken}`,
          },
          body: JSON.stringify({ personaMode: "witty", voicePreset: "Puck", preferredLanguage: "english" }),
        });
        expect(validResp.status).toBe(200);
        const updatedPersona = await validResp.json();
        expect(updatedPersona.personaMode).toBe("witty");
        expect(updatedPersona.voicePreset).toBe("Puck");

        const voiceResp = await fetch(`http://127.0.0.1:${port}/api/voice/personality`);
        expect(voiceResp.status).toBe(200);
        const voiceJson = await voiceResp.json();
        expect(voiceJson.ok).toBe(true);
        expect(voiceJson.voice.mode).toBe("witty");
        expect(voiceJson.voice.voicePreset).toBe("Puck");
        expect(voiceJson.capabilities.geminiLive.voicePresetSupported).toBe(true);

        const prosodyResp = await fetch(`http://127.0.0.1:${port}/api/voice/prosody`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "I finished that puzzle before the kettle even boiled!", mode: "witty" }),
        });
        expect(prosodyResp.status).toBe(200);
        const prosodyJson = await prosodyResp.json();
        expect(prosodyJson.profile.personalityMode).toBe("witty");
        expect(prosodyJson.profile.voicePreset).toBe("Puck");
        expect(prosodyJson.profile.rate).toBeGreaterThan(1.0);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  // ── 4. Gemini Live Voice Config, Text/Audio Sync, Interruption & Rotation ──

  describe("4. Gemini Live Voice Preset, Text/Audio Consistency & Session Rotation", () => {
    it("connects Gemini Live with resolved mode voice preset and preserves verbatim spoken transcript in dialogueHistory & transcription_final", async () => {
      await fs.writeFile(
        singletonPersonaPath,
        JSON.stringify({
          id: "persona_default",
          displayName: "MYRAA",
          personaMode: "caring",
          preferredLanguage: "english",
          avatarStyle: "idle",
          communicationStyle: { verbosity: "normal", formality: "casual", emotionalTone: "warm" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
        "utf-8",
      );
      await personalityEngine.syncRuntimeFromStore();

      const localWs: any = {
        readyState: 1,
        send: vi.fn(),
        remoteSession: {
          authenticated: true,
          isLocal: true,
          sessionId: "p5_live_caring_1",
          ownerId: "local_operator",
          role: "admin",
        },
      };
      const dialogueHistory: Array<{ role: string; text: string }> = [];
      const currentModelResponseRef = { text: "" };
      const factory = new GeminiSessionFactory();

      const sess = await factory.createSession({
        apiKey: "AIzaSyPhase5MockLiveKey123456",
        clientWs: localWs,
        sessionId: "gem_p5_caring",
        flags: { isRotating: false, isClientClosed: false },
        dialogueHistory,
        currentModelResponseRef,
        onRotate: async () => {},
      });

      // Verified Gemini Live voice preset passed to connect()
      expect(mockLiveConnectCalls[0].config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Leda");
      expect(sess.voicePersonalityState.mode).toBe("caring");
      expect(sess.voicePersonalityState.voicePreset).toBe("Leda");

      // Stream user turn & cheerful joke prompt — caring voice transcript MUST stay verbatim in audio/text/history
      dialogueHistory.push({ role: "user", text: "Hey tell me something funny haha" });
      capturedLiveCallbacks.onmessage({
        serverContent: { outputTranscription: { text: "Sure, " } },
      });
      capturedLiveCallbacks.onmessage({
        serverContent: { outputTranscription: { text: "here is a lighthearted thought for you." } },
      });
      capturedLiveCallbacks.onmessage({
        serverContent: { turnComplete: true },
      });

      const sentPayloads = localWs.send.mock.calls.map((c: any[]) => JSON.parse(c[0]));
      const finalMsg = sentPayloads.find((p: any) => p.type === "transcription_final");
      const prosodyMsg = sentPayloads.find((p: any) => p.type === "speech_prosody");
      const turnCompleteIdx = sentPayloads.findIndex((p: any) => p.type === "turnComplete");
      const finalIdx = sentPayloads.findIndex((p: any) => p.type === "transcription_final");

      // Exact verbatim parity: no fake un-spoken "Haha!" or filler injected into saved history or displayed final text
      expect(finalMsg).toBeDefined();
      expect(finalMsg.text).toBe("Sure, here is a lighthearted thought for you.");
      expect(finalMsg.voicePreset).toBe("Leda");
      expect(finalMsg.personalityMode).toBe("caring");
      expect(dialogueHistory[dialogueHistory.length - 1].text).toBe("Sure, here is a lighthearted thought for you.");
      expect(prosodyMsg.prosody.voicePreset).toBe("Leda");
      expect(finalIdx).toBeGreaterThan(-1);
      expect(turnCompleteIdx).toBeGreaterThan(finalIdx);

      // Interruption handling: partial spoken text flushed with interrupted=true and ref reset so next turn never bleeds
      capturedLiveCallbacks.onmessage({
        serverContent: { outputTranscription: { text: "Interrupted sentence part one" } },
      });
      capturedLiveCallbacks.onmessage({
        serverContent: { interrupted: true },
      });

      const postInterruptPayloads = localWs.send.mock.calls.map((c: any[]) => JSON.parse(c[0]));
      const interruptedFinal = postInterruptPayloads.find(
        (p: any) => p.type === "transcription_final" && p.interrupted === true,
      );
      expect(interruptedFinal?.text).toBe("Interrupted sentence part one");
      expect(currentModelResponseRef.text).toBe("");
    });

    it("rotates active ConversationManager Gemini session safely on mode/voice switch and initializes new session with new voicePreset", async () => {
      const origKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = "AIzaSyPhase5RotationMockKey123456";
      try {
        await fs.writeFile(
          singletonPersonaPath,
          JSON.stringify({
            id: "persona_default",
            displayName: "MYRAA",
            personaMode: "friendly",
            preferredLanguage: "english",
            avatarStyle: "idle",
            communicationStyle: { verbosity: "normal", formality: "casual", emotionalTone: "warm" },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }),
          "utf-8",
        );

        const mgr = new ConversationManager(new GeminiSessionFactory(), { drainInterChunkDelayMs: 0 });
        const clientWs: any = new EventEmitter();
        clientWs.readyState = 1;
        clientWs.send = vi.fn();
        clientWs.close = vi.fn();

        await mgr.handleConnection(clientWs);
        expect(mockLiveConnectCalls.length).toBe(1);
        expect(mockLiveConnectCalls[0].config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Aoede");

        // Switch mode & voicePreset via PersonalityEngine notification
        const store = new CompanionPersonaStore(singletonPersonaPath);
        const updated = await store.savePersona({
          personaMode: "professional",
          voicePreset: "Kore",
        });
        await personalityEngine.notifyPersonaUpdated(updated, ["personaMode", "voicePreset"]);

        // Status frame sent with new voice metadata & rotation queued
        const statusMsgs = clientWs.send.mock.calls
          .map((c: any[]) => JSON.parse(c[0]))
          .filter((m: any) => m.type === "status" && m.status === "personality_updated");
        expect(statusMsgs.length).toBe(1);
        expect(statusMsgs[0].mode).toBe("professional");
        expect(statusMsgs[0].voicePreset).toBe("Kore");
        expect(statusMsgs[0].willRotate).toBe(true);

        // Complete current turn -> triggers safe post-turn close & rotation
        capturedLiveCallbacks.onmessage({
          serverContent: { turnComplete: true },
        });
        await new Promise((r) => setTimeout(r, 90));

        // Mock Gemini onclose to finish rotation (real onclose waits 300ms before calling onRotate)
        capturedLiveCallbacks.onclose?.({ code: 1000, reason: "personality_update" });
        await new Promise((r) => setTimeout(r, 420));

        expect(mockLiveConnectCalls.length).toBeGreaterThanOrEqual(2);
        const latestConnect = mockLiveConnectCalls[mockLiveConnectCalls.length - 1];
        expect(latestConnect.config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Kore");

        clientWs.emit("close");
      } finally {
        if (origKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = origKey;
      }
    });
  });

  // ── 5. Frontend ChatInterface TTS & Audio Continuity Contract ──────────────

  describe("5. ChatInterface TTS & Frontend Audio Architecture Contract", () => {
    it("connects ChatInterface TTS to /api/voice/prosody and applies only supported SpeechSynthesisUtterance rate/pitch/lang", async () => {
      const chatSrc = await fs.readFile(path.resolve("frontend/components/ChatInterface.tsx"), "utf-8");
      const audioSrc = await fs.readFile(path.resolve("frontend/lib/audio.ts"), "utf-8");
      const appSrc = await fs.readFile(path.resolve("frontend/App.tsx"), "utf-8");

      // ChatInterface no longer hardcodes static 1.05/1.0; queries /api/voice/prosody and respects voiceProsody + mute cancel
      expect(chatSrc).toContain("/api/voice/prosody");
      expect(chatSrc).toContain("utterance.rate");
      expect(chatSrc).toContain("utterance.pitch");
      expect(chatSrc).toContain("utterance.lang");
      expect(chatSrc).not.toContain("utterance.rate = 1.05");

      // Gemini Live frontend PCM playback keeps locked 1.0x rate (no fake resampling) while supporting transcription_final & personality_updated
      expect(audioSrc).toContain("source.playbackRate.value = 1.0");
      expect(audioSrc).toContain("transcription_final");
      expect(audioSrc).toContain("personality_updated");

      // App.tsx syncs finalized Gemini Live transcripts cleanly into chatMessages & ChatInterface voiceProsody
      expect(appSrc).toContain("onFinalTranscription");
      expect(appSrc).toContain("onVoicePersonalityUpdate");
      expect(appSrc).toContain("voiceProsody={voiceProsody}");
    });
  });
});
