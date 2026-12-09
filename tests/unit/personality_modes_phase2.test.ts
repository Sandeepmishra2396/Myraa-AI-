/**
 * MYRAA — Phase 2: Structured Personality Modes Test Suite
 *
 * Verifies:
 *   1. All six personality modes & 6-axis trait vectors (friendly default)
 *   2. Distinct PromptComposer outputs, safety boundaries, and Gemini instructions
 *   3. Persistence across restarts via CompanionPersonaStore
 *   4. Precedence: technical/serious priority & explicit user overrides
 *   5. PUT /api/companion/persona validation for personaMode & traitOverrides
 *   6. Mode-aware reaction gating in NaturalReactionEngine + runtime sync
 *   7. Active-session & instruction-cache synchronization on mode switch
 *   8. Backward compatibility with legacy persona records missing personaMode
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs/promises";
import path from "path";
import os from "os";
import http from "http";
import { EventEmitter } from "events";

import {
  DEFAULT_PERSONALITY_MODE,
  PERSONALITY_MODES,
  PERSONALITY_MODE_IDS,
  PERSONALITY_TRAIT_KEYS,
  PersonalityEngine,
  personalityEngine,
  normalizePersonalityMode,
  detectExplicitModeCue,
  isTechnicalOrSeriousContext,
  type PersonalityModeId,
} from "../../backend/personality/index.ts";
import { CompanionPersonaStore } from "../../backend/companion/CompanionPersonaStore.ts";
import { DEFAULT_COMPANION_PERSONA } from "../../backend/companion/CompanionPersonaTypes.ts";
import { buildCompleteSystemInstructions } from "../../backend/projects/ContextManager.ts";
import {
  GeminiSessionFactory,
  getCachedInstructions,
  invalidateInstructionsCache,
  processCompletedLiveUserTurn,
} from "../../backend/ai/GeminiSessionFactory.ts";
import { ConversationManager } from "../../backend/conversation/ConversationManager.ts";
import { NaturalReactionEngine, naturalReactionEngine } from "../../backend/voice/NaturalReactionEngine.ts";
import { languageManager } from "../../backend/voice/LanguageManager.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { dataFile } from "../../backend/server_paths.ts";

describe("Phase 2 — MYRAA Structured Personality Modes", () => {
  let tempDir: string;
  let tempPersonaPath: string;
  let originalSettingsContent: string | null = null;
  let originalPersonaContent: string | null = null;
  const settingsPath = dataFile("settings.json");
  const singletonPersonaPath = dataFile("companion_persona.json");

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "myraa-p2-modes-"));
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
    invalidateInstructionsCache();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase2_test_setup");
    }
    securityPolicyEngine.resetForTesting();
  });

  afterEach(async () => {
    languageManager.resetState();
    naturalReactionEngine.resetState();
    invalidateInstructionsCache();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase2_test_teardown");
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
    vi.restoreAllMocks();
  });

  // ── 1. Six Modes & Structured Trait Vectors ────────────────────────────────

  describe("1. Six Modes & Trait Vectors", () => {
    it("defines all six required modes with 6-axis bounded trait vectors and friendly as default", () => {
      expect(DEFAULT_PERSONALITY_MODE).toBe("friendly");
      expect(DEFAULT_COMPANION_PERSONA.personaMode).toBe("friendly");
      expect(PERSONALITY_MODE_IDS).toEqual([
        "friendly",
        "playful",
        "caring",
        "witty",
        "professional",
        "expressive",
      ]);

      for (const modeId of PERSONALITY_MODE_IDS) {
        const def = PERSONALITY_MODES[modeId];
        expect(def).toBeDefined();
        expect(def.label.length).toBeGreaterThan(2);
        expect(def.description.length).toBeGreaterThan(5);
        expect(def.promptBehavior.length).toBeGreaterThanOrEqual(2);
        for (const traitKey of PERSONALITY_TRAIT_KEYS) {
          const v = def.traits[traitKey];
          expect(typeof v).toBe("number");
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(1);
        }
      }

      // Sanity contrast between modes
      expect(PERSONALITY_MODES.caring.traits.empathy).toBeGreaterThan(PERSONALITY_MODES.professional.traits.empathy);
      expect(PERSONALITY_MODES.playful.traits.humor).toBeGreaterThan(PERSONALITY_MODES.caring.traits.humor);
      expect(PERSONALITY_MODES.professional.traits.conciseness).toBeGreaterThan(PERSONALITY_MODES.caring.traits.conciseness);
      expect(PERSONALITY_MODES.professional.traits.formality).toBeGreaterThan(PERSONALITY_MODES.playful.traits.formality);
      expect(PERSONALITY_MODES.expressive.traits.reactionFrequency).toBeGreaterThan(PERSONALITY_MODES.professional.traits.reactionFrequency);
      expect(PERSONALITY_MODES.witty.traits.humor).toBeGreaterThan(PERSONALITY_MODES.friendly.traits.humor);
    });

    it("produces distinct prompt directives and unique version hashes across all six modes", async () => {
      const directives = new Map<PersonalityModeId, string>();
      const hashes = new Set<string>();

      for (const modeId of PERSONALITY_MODE_IDS) {
        const store = new CompanionPersonaStore(tempPersonaPath);
        await store.savePersona({ personaMode: modeId });
        const engine = new PersonalityEngine({ personaStore: store });
        const composed = await engine.composePrompt();

        expect(composed.profile.mode.mode).toBe(modeId);
        expect(composed.trustedDirective).toContain(
          `Active Personality Mode: ${PERSONALITY_MODES[modeId].label} (${modeId})`,
        );
        expect(composed.trustedDirective).toContain("Trait Vector:");
        expect(composed.trustedDirective).toContain("never claim genuine human emotions or encourage emotional dependency");
        directives.set(modeId, composed.trustedDirective);
        hashes.add(composed.versionHash);
      }

      expect(hashes.size).toBe(6);
      expect(directives.get("friendly")).not.toBe(directives.get("professional"));
      expect(directives.get("playful")).not.toBe(directives.get("caring"));
      expect(directives.get("witty")).not.toBe(directives.get("expressive"));
    });
  });

  // ── 2. Persistence Across Restarts & Backward Compatibility ────────────────

  describe("2. Persistence & Backward Compatibility", () => {
    it("persists selected personaMode and traitOverrides across fresh store instances", async () => {
      const store1 = new CompanionPersonaStore(tempPersonaPath);
      await store1.savePersona({
        personaMode: "witty",
        traitOverrides: { humor: 0.9, conciseness: 0.85 },
      });

      const store2 = new CompanionPersonaStore(tempPersonaPath);
      const reloaded = await store2.getPersona();
      expect(reloaded.personaMode).toBe("witty");
      expect(reloaded.traitOverrides?.humor).toBe(0.9);
      expect(reloaded.traitOverrides?.conciseness).toBe(0.85);

      const engine = new PersonalityEngine({ personaStore: store2 });
      const composed = await engine.composePrompt();
      expect(composed.profile.mode.mode).toBe("witty");
      expect(composed.profile.mode.source).toBe("persona_store");
      expect(composed.profile.mode.traits.humor).toBe(0.9);
      expect(composed.profile.mode.traits.conciseness).toBe(0.85);
    });

    it("defaults legacy persona files lacking personaMode safely to friendly", async () => {
      await fs.writeFile(
        tempPersonaPath,
        JSON.stringify({
          id: "persona_default",
          displayName: "MYRAA",
          avatarStyle: "idle",
          preferredLanguage: "hinglish",
          communicationStyle: { verbosity: "normal", formality: "casual", emotionalTone: "warm" },
          customPromptPrefix: "Legacy user preference note",
          createdAt: "2026-09-01T00:00:00.000Z",
          updatedAt: "2026-09-01T00:00:00.000Z",
        }),
        "utf-8",
      );

      const store = new CompanionPersonaStore(tempPersonaPath);
      const persona = await store.getPersona();
      expect(persona.personaMode).toBe("friendly");

      const engine = new PersonalityEngine({ personaStore: store });
      const composed = await engine.composePrompt();
      expect(composed.profile.mode.mode).toBe("friendly");
      expect(composed.untrustedCustomNoteCard).toContain("Legacy user preference note");
      expect(composed.trustedDirective).not.toContain("Legacy user preference note");
    });
  });

  // ── 3. Priority Rules: Technical/Serious & Explicit Overrides ──────────────

  describe("3. Priority & Override Rules", () => {
    it("gives Professional mode automatic priority during technical and serious tasks", async () => {
      const store = new CompanionPersonaStore(tempPersonaPath);
      await store.savePersona({ personaMode: "playful" });
      const engine = new PersonalityEngine({ personaStore: store });

      // Technical debugging query overrides playful
      const tech = await engine.composePrompt({
        query: "Fix this TypeError exception in our TypeScript backend stack trace",
      });
      expect(tech.profile.mode.configuredMode).toBe("playful");
      expect(tech.profile.mode.mode).toBe("professional");
      expect(tech.profile.mode.source).toBe("technical_priority");
      expect(tech.profile.mode.isTechnicalOrSeriousOverride).toBe(true);
      expect(tech.profile.communicationStyle.formality).toBe("professional");
      expect(tech.profile.communicationStyle.verbosity).toBe("concise");

      // Serious / emergency situation overrides expressive
      await store.savePersona({ personaMode: "expressive" });
      const emergency = await engine.composePrompt({
        query: "There is a critical production outage and system crash right now",
        isEmergency: true,
      });
      expect(emergency.profile.mode.configuredMode).toBe("expressive");
      expect(emergency.profile.mode.mode).toBe("professional");
      expect(emergency.profile.mode.source).toBe("technical_priority");
      expect(isTechnicalOrSeriousContext("critical production outage")).toBe(true);
      expect(isTechnicalOrSeriousContext("Good morning, kaise ho?")).toBe(false);
    });

    it("allows explicit user turn instructions to override stored mode on casual turns", async () => {
      const store = new CompanionPersonaStore(tempPersonaPath);
      await store.savePersona({ personaMode: "friendly" });
      const engine = new PersonalityEngine({ personaStore: store });

      const fromTurnCue = await engine.composePrompt({
        query: "Switch to witty mode for this riddle!",
      });
      expect(fromTurnCue.profile.mode.configuredMode).toBe("friendly");
      expect(fromTurnCue.profile.mode.mode).toBe("witty");
      expect(fromTurnCue.profile.mode.source).toBe("explicit_turn");
      expect(fromTurnCue.profile.mode.isExplicitOverride).toBe(true);
      expect(detectExplicitModeCue("Please act caring today")).toBe("caring");
      expect(normalizePersonalityMode("Expressive")).toBe("expressive");
      expect(normalizePersonalityMode("unknown_mode")).toBeUndefined();
    });

    it("propagates turn mode alignment inside ContextManager & Gemini Live turns", async () => {
      const instrNormal = await buildCompleteSystemInstructions([], 2000, {
        explicitMode: "caring",
      });
      const instrPro = await buildCompleteSystemInstructions([], 2000, {
        explicitMode: "playful",
        isTechnical: true,
      });
      expect(instrNormal).toContain("Active Personality Mode: Caring (caring)");
      expect(instrPro).toContain("Active Personality Mode: Professional (professional)");
      expect(instrPro).toContain("technical_priority=true");

      // Live turn injection preserves parts[0] and adds mode alignment when technical overrides mode
      await fs.writeFile(
        singletonPersonaPath,
        JSON.stringify({ ...DEFAULT_COMPANION_PERSONA, personaMode: "playful" }, null, 2),
        "utf-8",
      );
      const mockSend = vi.fn();
      const fakeWs = { isLocal: true } as any;
      const res = await processCompletedLiveUserTurn({
        userText: "Debug the npm run build TypeError stack trace",
        clientWs: fakeWs,
        sessionId: "p2_live_turn_override",
        liveSession: { sendClientContent: mockSend },
        injectIntoLiveSession: true,
      });

      expect(res.processed).toBe(true);
      expect(mockSend).toHaveBeenCalledTimes(1);
      const sentParts = mockSend.mock.calls[0][0].turns[0].parts;
      expect(sentParts.some((p: any) => p.text.includes("[TURN PERSONALITY MODE ALIGNMENT]"))).toBe(true);
      expect(sentParts.some((p: any) => p.text.includes("Professional (professional)"))).toBe(true);
    });
  });

  // ── 4. API Validation & Runtime Synchronization ─────────────────────────────

  describe("4. Persona API, Reaction Engine, Cache & Active Session Sync", () => {
    it("validates personaMode & traitOverrides on PUT /api/companion/persona and updates Gemini cache + NaturalReactionEngine", async () => {
      const app = createHttpApp();
      mountCompanionRoutes(app);
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as any).port;
      const { tokens } = identityAuthManager.createSession({
        deviceId: "p2_api_dev",
        identityId: "local_operator",
        role: "admin",
        ipAddress: "127.0.0.1",
      });

      try {
        // Invalid personaMode -> 400
        const badMode = await fetch(`http://127.0.0.1:${port}/api/companion/persona`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokens.accessToken}`,
          },
          body: JSON.stringify({ personaMode: "chaotic_evil" }),
        });
        expect(badMode.status).toBe(400);

        // Invalid traitOverrides (> 1) -> 400
        const badTrait = await fetch(`http://127.0.0.1:${port}/api/companion/persona`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokens.accessToken}`,
          },
          body: JSON.stringify({ traitOverrides: { humor: 1.5 } }),
        });
        expect(badTrait.status).toBe(400);

        // Unknown trait key -> 400
        const badTraitKey = await fetch(`http://127.0.0.1:${port}/api/companion/persona`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokens.accessToken}`,
          },
          body: JSON.stringify({ traitOverrides: { aggression: 0.9 } }),
        });
        expect(badTraitKey.status).toBe(400);

        // Warm instructions cache first
        const warmInstr = await getCachedInstructions();
        expect(warmInstr).toContain("Active Personality Mode: Friendly (friendly)");

        // Switch mode to witty -> 200
        const wittyRes = await fetch(`http://127.0.0.1:${port}/api/companion/persona`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokens.accessToken}`,
          },
          body: JSON.stringify({
            personaMode: "witty",
            traitOverrides: { humor: 0.88 },
          }),
        });
        expect(wittyRes.status).toBe(200);
        const wittyJson = (await wittyRes.json()) as any;
        expect(wittyJson.personaMode).toBe("witty");
        expect(wittyJson.traitOverrides.humor).toBe(0.88);
        expect(naturalReactionEngine.getPersonalityMode()).toBe("witty");

        // Cache was invalidated -> rebuilt instructions contain Witty mode
        const refreshedInstr = await getCachedInstructions();
        expect(refreshedInstr).toContain("Active Personality Mode: Witty (witty)");
        expect(refreshedInstr).toContain("humor=0.88");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("pushes updated personality mode to active ConversationManager sessions", async () => {
      const sendClientContent = vi.fn();
      const requestSessionRotation = vi.fn();
      const mockFactory = {
        createSession: vi.fn().mockResolvedValue({
          sendClientContent,
          requestSessionRotation,
          close: vi.fn(),
        }),
      } as unknown as GeminiSessionFactory;

      const manager = new ConversationManager(mockFactory);
      const fakeWs = new EventEmitter() as any;
      fakeWs.readyState = 1;
      fakeWs.send = vi.fn();
      fakeWs.close = vi.fn();
      fakeWs.remoteSession = {
        sessionId: "p2_active_ws_sess",
        deviceId: "local_desktop",
        role: "standard",
        authenticated: true,
        isLocal: true,
      };

      await manager.handleConnection(fakeWs);

      // Update persona mode while session is live
      const saved = await new CompanionPersonaStore().savePersona({ personaMode: "caring" });
      await personalityEngine.notifyPersonaUpdated(saved, ["personaMode"]);

      expect(sendClientContent).toHaveBeenCalledTimes(1);
      const textSent = sendClientContent.mock.calls[0][0].turns[0].parts[0].text;
      expect(textSent).toContain("[SYSTEM PERSONALITY SETTINGS UPDATED]");
      expect(textSent).toContain("Active Mode: Caring (caring)");
      expect(requestSessionRotation).toHaveBeenCalledWith("personality_update");

      const statusFrames = fakeWs.send.mock.calls.map((c: any[]) => JSON.parse(c[0]));
      expect(
        statusFrames.some((m: any) => m.type === "status" && m.status === "personality_updated" && m.mode === "caring"),
      ).toBe(true);

      fakeWs.emit("close");
    });
  });

  // ── 5. Mode-Aware NaturalReactionEngine Gating ─────────────────────────────

  describe("5. Mode-Aware NaturalReactionEngine Gating", () => {
    it("gates banter, laughter, neutral reactions, and cooldowns distinctly per mode", () => {
      const engine = new NaturalReactionEngine();

      // 1. Professional suppresses banter, laughter, and subtle reactions
      engine.resetState();
      engine.setPersonalityMode("professional");
      const proRes = engine.decideReaction("Haha great job!", "happy", "english", {
        userPrompt: "Tell me a funny joke",
      });
      expect(proRes.mode).toBe("professional");
      expect(proRes.allowed).toBe(false);
      expect(proRes.hasLaughter).toBe(false);
      expect(proRes.isPlayful).toBe(false);

      // 2. Caring suppresses teasing banter and laughter while allowing supportive warmth
      engine.resetState();
      engine.setPersonalityMode("caring");
      const caringTease = engine.decideReaction("Thanks!", "happy", "hinglish", {
        userPrompt: "Tum kitni smart aur cute ho!",
      });
      expect(caringTease.mode).toBe("caring");
      expect(caringTease.isPlayful).toBe(false);
      expect(caringTease.hasLaughter).toBe(false);

      // 3. Expressive permits neutral conversational expressions and higher reaction frequency (streak 2)
      engine.resetState();
      engine.setPersonalityMode("expressive");
      const exp1 = engine.decideReaction("I understand what you mean.", "neutral", "english", {
        userPrompt: "So I was thinking about weekend plans",
      });
      const exp2 = engine.decideReaction("We can definitely organize that.", "happy", "english", {
        userPrompt: "That sounds great!",
      });
      expect(exp1.mode).toBe("expressive");
      expect(exp1.allowed).toBe(true);
      expect(exp2.allowed).toBe(true);
      expect(exp1.reaction).not.toBe(exp2.reaction);

      // 4. Playful permits lighthearted laughter and banter on non-technical turns
      engine.resetState();
      engine.setPersonalityMode("playful");
      const playRes = engine.decideReaction("Haha that was clever!", "happy", "english", {
        userPrompt: "Tell me a funny joke",
      });
      expect(playRes.mode).toBe("playful");
      expect(playRes.hasLaughter).toBe(true);
      expect(playRes.allowed).toBe(true);

      // 5. Technical / error prompt overrides playful mode to professional in NaturalReactionEngine
      const techOverride = engine.decideReaction("Let's inspect the bug.", "concerned", "english", {
        userPrompt: "Can you fix the TypeError exception in backend/server.ts?",
      });
      expect(techOverride.mode).toBe("professional");
      expect(techOverride.allowed).toBe(false);
      expect(techOverride.hasLaughter).toBe(false);
    });
  });
});
