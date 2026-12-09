/**
 * MYRAA — Phase 3: Emotion & Context Intelligence Test Suite
 *
 * Verifies:
 *   1. Multilingual emotion recognition (Hindi, Hinglish, English) across all 8 categories
 *   2. Distinguishing genuine frustration from ordinary technical questions
 *   3. Pragmatic sarcasm & humor detection without single-keyword false positives
 *   4. Low-confidence neutral fallback & non-diagnostic safety guardrails
 *   5. Timestamped mood tracking with controlled exponential & turn decay
 *   6. Multi-turn conversational continuity detection via SessionContextManager
 *   7. Runtime integration with PersonalityEngine, PromptComposer, SpeechProsodyEngine, & Gemini Live
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs/promises";
import path from "path";
import os from "os";

import {
  EmotionMoodAnalyzer,
  emotionMoodAnalyzer,
  MIN_EMOTION_CONFIDENCE,
  mapToAvatarEmotion,
  PersonalityEngine,
} from "../../backend/personality/index.ts";
import { CompanionPersonaStore } from "../../backend/companion/CompanionPersonaStore.ts";
import { SessionContextManager } from "../../backend/companion/SessionContextManager.ts";
import { SpeechProsodyEngine } from "../../backend/voice/SpeechProsodyEngine.ts";
import { languageManager } from "../../backend/voice/LanguageManager.ts";
import { processCompletedLiveUserTurn } from "../../backend/ai/GeminiSessionFactory.ts";

describe("Phase 3 — MYRAA Emotion & Context Intelligence", () => {
  let tempDir: string;
  let tempPersonaPath: string;
  let analyzer: EmotionMoodAnalyzer;
  let sessionMgr: SessionContextManager;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "myraa-p3-emotion-"));
    tempPersonaPath = path.join(tempDir, "companion_persona.json");
    languageManager.resetState();
    sessionMgr = new SessionContextManager();
    analyzer = new EmotionMoodAnalyzer({ sessionManager: sessionMgr });
    emotionMoodAnalyzer.resetState();
  });

  afterEach(async () => {
    languageManager.resetState();
    emotionMoodAnalyzer.resetState();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    vi.restoreAllMocks();
  });

  // ── 1. Hindi, Hinglish & English Recognition ───────────────────────────────

  describe("1. Multilingual Emotion Recognition (Hindi / Hinglish / English)", () => {
    it("recognizes happy, curious, confused, frustrated, concerned, calm, and humorous across languages", () => {
      // English happy
      const enHappy = analyzer.analyze({ query: "Thank you so much, that is wonderful!" });
      expect(enHappy.emotion).toBe("happy");
      expect(enHappy.avatarEmotion).toBe("happy");

      // Hindi curious
      const hiCurious = analyzer.analyze({ query: "मैं जानना चाहता हूँ कि यह कैसे काम करता है?" });
      expect(hiCurious.emotion).toBe("curious");
      expect(hiCurious.language).toBe("hindi");

      // Hinglish confused
      const hgConfused = analyzer.analyze({ query: "Yaar mujhe kuch samajh nahi aa raha, matlab kya hai iska?" });
      expect(hgConfused.emotion).toBe("confused");
      expect(hgConfused.isConfused).toBe(true);
      expect(hgConfused.avatarEmotion).toBe("confused");

      // Hindi confused
      const hiConfused = analyzer.analyze({ query: "मुझे कुछ समझ नहीं आ रहा, स्पष्ट नहीं है।" });
      expect(hiConfused.emotion).toBe("confused");

      // Hinglish frustrated
      const hgFrustrated = analyzer.analyze({ query: "Yaar dimag kharab ho gaya, ye kaam hi nahi kar raha!" });
      expect(hgFrustrated.emotion).toBe("frustrated");
      expect(hgFrustrated.isFrustrated).toBe(true);

      // Hindi concerned
      const hiConcerned = analyzer.analyze({ query: "मुझे बहुत चिंता हो रही है, सर्वर में परेशानी लग रही है।" });
      expect(["concerned", "frustrated"]).toContain(hiConcerned.emotion);
      expect(hiConcerned.prosodyEmotion).toBe("concerned");

      // Hinglish calm
      const hgCalm = analyzer.analyze({ query: "Chinta mat karo, aram se shant hokar sukoon se karte hain." });
      expect(hgCalm.emotion).toBe("calm");
      expect(hgCalm.avatarEmotion).toBe("idle");

      // Hinglish humorous
      const hgHumor = analyzer.analyze({ query: "Haha koi mazedar chutkula sunao yaar!" });
      expect(hgHumor.emotion).toBe("humorous");
      expect(hgHumor.isHumorous).toBe(true);
      expect(hgHumor.isSarcastic).toBe(false);
      expect(hgHumor.avatarEmotion).toBe("playful");
    });
  });

  // ── 2. Technical Neutrality vs Genuine Frustration ─────────────────────────

  describe("2. Technical Neutrality vs Genuine Frustration", () => {
    it("keeps ordinary technical questions emotionally neutral", () => {
      const queries = [
        "Why does TypeScript throw TS2339 on this interface?",
        "Run git status and check why api endpoint returns HTTP 500 error",
        "How does the backend database schema index work?",
      ];

      for (const q of queries) {
        const res = analyzer.analyze({ query: q });
        expect(res.isTechnicalOrFactual).toBe(true);
        expect(res.emotion).toBe("neutral");
        expect(res.isFrustrated).toBe(false);
        expect(res.avatarEmotion).toBe("idle");
      }
    });

    it("detects genuine frustration even on a technical topic when affective cues are present", () => {
      const res = analyzer.analyze({
        query: "Ugh this TypeScript build keeps failing again and again, I am so frustrated!",
      });
      expect(res.isTechnicalOrFactual).toBe(true);
      expect(res.emotion).toBe("frustrated");
      expect(res.isFrustrated).toBe(true);
      expect(res.confidence).toBeGreaterThanOrEqual(MIN_EMOTION_CONFIDENCE);
    });
  });

  // ── 3. Sarcasm & Humor Without Single-Keyword Naivety ──────────────────────

  describe("3. Context-Aware Sarcasm & Humor", () => {
    it("does NOT falsely trigger sarcasm on genuine praise or single positive keywords", () => {
      const genuine = analyzer.analyze({
        query: "Great job! That worked cleanly.",
      });
      expect(genuine.isSarcastic).toBe(false);
      expect(genuine.emotion).toBe("happy");
    });

    it("detects sarcastic contrast in English, Hinglish, and Hindi without reading it as happy", () => {
      const enSarcasm = analyzer.analyze({
        query: "Oh great, another crash right after hours of work — just what I needed 🙄",
      });
      expect(enSarcasm.isSarcastic).toBe(true);
      expect(enSarcasm.emotion).not.toBe("happy");
      expect(enSarcasm.prosodyEmotion).not.toBe("happy");

      const hgSarcasm = analyzer.analyze({
        query: "Waah, ek aur error aa gaya aur sab toot gaya, bahut badhiya!",
      });
      expect(hgSarcasm.isSarcastic).toBe(true);
      expect(hgSarcasm.emotion).not.toBe("happy");

      const hiSarcasm = analyzer.analyze({
        query: "वाह, फिर से सिस्टम क्रैश हो गया, कमाल का काम है!",
      });
      expect(hiSarcasm.isSarcastic).toBe(true);
      expect(hiSarcasm.emotion).not.toBe("happy");
    });
  });

  // ── 4. Low-Confidence Neutrality & Non-Diagnostic Boundaries ───────────────

  describe("4. Confidence Thresholds & Non-Diagnostic Guardrails", () => {
    it("defaults to neutral when confidence is below threshold", () => {
      const ambiguous = analyzer.analyze({
        query: "Check folder documents next Tuesday",
      });
      expect(ambiguous.emotion).toBe("neutral");
      expect(ambiguous.avatarEmotion).toBe("idle");
      expect(ambiguous.guidanceDirective).toBeUndefined();
      expect(ambiguous.source).toBe("text_and_context");
    });

    it("never produces clinical mental-health diagnoses in guidance directives", () => {
      const distressed = analyzer.analyze({
        query: "I am so stressed and worried, everything feels like a problem today!",
      });
      expect(distressed.guidanceDirective).toBeDefined();
      expect(distressed.guidanceDirective!.toLowerCase()).not.toMatch(
        /\b(diagnos|depression|disorder|therapy|clinical|bipolar|ptsd)\b/,
      );
    });
  });

  // ── 5. Controlled Mood Decay Over Time & Neutral Turns ─────────────────────

  describe("5. Timestamped Mood Tracking & Decay", () => {
    it("decays session mood smoothly across time and neutral turns until returning to neutral", () => {
      const sid = "decay-session-1";
      const t0 = 1_700_000_000_000;

      const turn1 = analyzer.analyze({
        sessionId: sid,
        query: "Yaar kitni baar fail hoga ye, dimag kharab ho gaya!",
        recordTurn: true,
        nowMs: t0,
      });
      expect(turn1.emotion).toBe("frustrated");
      expect(turn1.sessionMood).toBe("frustrated");

      const stateImmediate = analyzer.getSessionMood(sid, t0);
      expect(stateImmediate?.mood).toBe("frustrated");
      expect(stateImmediate?.decayedConfidence).toBeGreaterThan(0.7);

      // 5 minutes later (1 half-life), a calm neutral check-in carries decayed mood
      const t5m = t0 + 5 * 60 * 1000;
      const stateHalfLife = analyzer.getSessionMood(sid, t5m);
      expect(stateHalfLife!.decayedConfidence).toBeLessThan(stateImmediate!.confidence);
      expect(stateHalfLife!.decayedConfidence).toBeCloseTo(stateImmediate!.confidence * 0.5, 2);

      // 18 minutes later, mood has decayed below floor back to neutral
      const t18m = t0 + 18 * 60 * 1000;
      const stateExpired = analyzer.getSessionMood(sid, t18m);
      expect(stateExpired?.mood).toBe("neutral");
    });
  });

  // ── 6. Multi-Turn Conversational Continuity ────────────────────────────────

  describe("6. Multi-Turn Conversational Context", () => {
    it("escalates to frustration when unresolved failure repeats across consecutive turns", () => {
      const sid = "multi-turn-frust";
      const t0 = 1_700_000_100_000;

      // Turn 1: Failure mention in session history
      sessionMgr.appendTurn({
        sessionId: sid,
        role: "user",
        content: "The login API keeps giving error 500 and is broken",
      }, undefined, t0);
      analyzer.analyze({
        sessionId: sid,
        query: "The login API keeps giving error 500 and is broken",
        recordTurn: true,
        nowMs: t0,
      });

      // Turn 2: Short repeated blocker follow-up
      const turn2 = analyzer.analyze({
        sessionId: sid,
        query: "Abhi bhi wahi error aa raha hai fir se!",
        recordTurn: true,
        nowMs: t0 + 20_000,
      });

      expect(turn2.emotion).toBe("frustrated");
      expect(turn2.signals.some((s) => s.type === "multi_turn_continuity")).toBe(true);
    });
  });

  // ── 7. Integration with PersonalityEngine, Prosody & Gemini Live ───────────

  describe("7. PersonalityEngine, SpeechProsodyEngine & Gemini Live Integration", () => {
    it("provides mood guidance to PersonalityEngine while keeping Professional priority intact", async () => {
      const store = new CompanionPersonaStore(tempPersonaPath);
      await store.savePersona({ personaMode: "playful" });
      const engine = new PersonalityEngine({ personaStore: store, emotionAnalyzer: analyzer });

      // Frustrated technical turn -> Professional priority STILL wins + includes calm mood guidance
      const composed = await engine.composePrompt({
        sessionId: "p3-int-1",
        query: "Ugh this TypeError keeps crashing again and again, I am so frustrated!",
      });

      expect(composed.profile.mode.mode).toBe("professional");
      expect(composed.profile.emotion?.emotion).toBe("frustrated");
      expect(composed.trustedDirective).toContain("Active Personality Mode: Professional (professional)");
      expect(composed.trustedDirective).toContain("Conversational Mood Signal: mood=frustrated");
    });

    it("attaches unified avatarEmotion in SpeechProsodyEngine and blocks happy sarcasm misread", () => {
      const prosodyEngine = new SpeechProsodyEngine();
      const sarcastic = prosodyEngine.transformSpeech("I will inspect the logs right now.", {
        userPrompt: "Oh great, another server crash — just what I needed 🙄",
      });

      expect(sarcastic.profile.isSarcastic).toBe(true);
      expect(sarcastic.profile.emotion).not.toBe("happy");
      expect(["idle", "confused"]).toContain(sarcastic.profile.avatarEmotion);
      expect(sarcastic.profile.avatarEmotion).not.toBe("happy");
      expect(sarcastic.profile.avatarEmotion).not.toBe("playful");
      expect(mapToAvatarEmotion({ emotionCategory: "humorous", isHumorous: true })).toBe("playful");
    });

    it("analyzes mood and delivers pre-response guidance & emotion_state telemetry in Gemini Live text turns", async () => {
      const mockWsSend = vi.fn();
      const mockSessionSend = vi.fn();
      const fakeWs = {
        readyState: 1,
        isLocal: true,
        send: mockWsSend,
      } as any;

      await processCompletedLiveUserTurn({
        userText: "Yaar mujhe kuch samajh nahi aa raha, explain step by step please",
        clientWs: fakeWs,
        sessionId: "p3_live_pre_resp",
        liveSession: { sendClientContent: mockSessionSend },
        injectIntoLiveSession: true,
      });

      const wsPayloads = mockWsSend.mock.calls.map((c: any[]) => JSON.parse(c[0]));
      const emotionEvent = wsPayloads.find((m: any) => m.type === "emotion_state");
      expect(emotionEvent).toBeDefined();
      expect(emotionEvent.emotion).toBe("confused");
      expect(emotionEvent.avatarEmotion).toBe("confused");
      expect(emotionEvent.source).toBe("text_and_context");

      expect(mockSessionSend).toHaveBeenCalled();
      const sentText = mockSessionSend.mock.calls[0][0].turns
        .map((t: any) => t.parts.map((p: any) => p.text).join("\n"))
        .join("\n");
      expect(sentText).toContain("[TURN MOOD GUIDANCE]");
      expect(sentText).toContain("mood=confused");
    });
  });
});
