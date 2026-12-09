/**
 * MYRAA — Phase 4: Memory & Personalization Test Suite
 *
 * Verifies:
 *   1. Preference unification & persistence across restarts (UserPreferenceResolver + CompanionPersonaStore + CognitiveMemoryStore + MemoryManager)
 *   2. Strict session & owner isolation across preferences and live conversation continuity
 *   3. Preference precedence: Explicit user instruction > Approved personal preference > Default personality
 *   4. Memory approval workflow preserving GoverningMemoryGate + immediate cache/preference sync on approval
 *   5. NaturalConversationEngine topic, entity, and follow-up resolution inside Gemini Live turns
 *   6. AES-256-GCM encryption at rest & transparent legacy migration for memories.json, companion_persona.json, and sensitive settings.json passcodes
 *   7. UI encryption disclosure accuracy & backward compatibility
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import os from "os";

import {
  ENCRYPTED_JSON_FORMAT,
  FIELD_ENC_PREFIX,
  decryptFieldValue,
  encryptJsonEnvelope,
  parseEncryptedOrLegacyJson,
} from "../../backend/security/EncryptedJsonStore.ts";
import { MemoryStore } from "../../backend/memory/MemoryStore.ts";
import { loadMemories } from "../../backend/server_memory.ts";
import { approvedMemoryPersistenceAdapter } from "../../backend/memory/ApprovedMemoryPersistenceAdapter.ts";
import { governingMemoryGate } from "../../backend/companion/GoverningMemoryGate.ts";
import { CompanionPersonaStore } from "../../backend/companion/CompanionPersonaStore.ts";
import { DEFAULT_COMPANION_PERSONA } from "../../backend/companion/CompanionPersonaTypes.ts";
import { CognitiveMemoryStore } from "../../backend/brain/CognitiveMemoryStore.ts";
import { CognitiveLearningCoordinator } from "../../backend/brain/CognitiveLearningCoordinator.ts";
import { UserPreferenceResolver, userPreferenceResolver } from "../../backend/intelligence/UserPreferenceResolver.ts";
import { PersonalityEngine } from "../../backend/personality/PersonalityEngine.ts";
import { getCachedInstructions, invalidateInstructionsCache, processCompletedLiveUserTurn } from "../../backend/ai/GeminiSessionFactory.ts";
import { naturalConversationEngine } from "../../backend/conversation/NaturalConversationEngine.ts";
import { DesktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { languageManager } from "../../backend/voice/LanguageManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { dataFile } from "../../backend/server_paths.ts";

describe("Phase 4 — MYRAA Memory, Personalization & Encryption at Rest", () => {
  const memoriesPath = dataFile("memories.json");
  const personaPath = dataFile("companion_persona.json");
  const settingsPath = dataFile("settings.json");

  let origMemories: string | null = null;
  let origPersona: string | null = null;
  let origSettings: string | null = null;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "myraa-p4-mem-"));
    origMemories = fsSync.existsSync(memoriesPath) ? await fs.readFile(memoriesPath, "utf-8") : null;
    origPersona = fsSync.existsSync(personaPath) ? await fs.readFile(personaPath, "utf-8") : null;
    origSettings = fsSync.existsSync(settingsPath) ? await fs.readFile(settingsPath, "utf-8") : null;

    if (fsSync.existsSync(memoriesPath)) await fs.unlink(memoriesPath).catch(() => {});
    new MemoryStore().clearCache();
    approvedMemoryPersistenceAdapter._clearProofStateForTesting();
    governingMemoryGate.clearAllRequests();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase4_test_setup");
    }
    governingMemoryGate.setPolicy("always_ask", {
      actorId: "phase4_setup",
      role: "admin",
      ipAddress: "127.0.0.1",
      isStepUpAuthenticated: true,
    });
    securityPolicyEngine.resetForTesting();
    userPreferenceResolver.resetPreferences();
    languageManager.resetState();
    naturalConversationEngine.reset("default");
    invalidateInstructionsCache();
  });

  afterEach(async () => {
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("phase4_test_teardown");
    }
    securityPolicyEngine.resetForTesting();
    governingMemoryGate.clearAllRequests();

    const restoreFile = async (p: string, content: string | null) => {
      if (content !== null) {
        await fs.writeFile(p, content, "utf-8").catch(() => {});
      } else if (fsSync.existsSync(p)) {
        await fs.unlink(p).catch(() => {});
      }
    };

    await restoreFile(memoriesPath, origMemories);
    await restoreFile(personaPath, origPersona);
    await restoreFile(settingsPath, origSettings);

    new MemoryStore().clearCache();
    userPreferenceResolver.resetPreferences();
    languageManager.resetState();
    invalidateInstructionsCache();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    vi.restoreAllMocks();
  });

  // ── 1. Preference Persistence Across Restarts ──────────────────────────────

  describe("1. Unified Preference Persistence Across Restarts", () => {
    it("reloads unified preferences across CompanionPersonaStore and approved CognitiveMemoryStore after simulated restart", async () => {
      const tempPersona = path.join(tempDir, "companion_persona.json");
      const personaStore = new CompanionPersonaStore(tempPersona);
      await personaStore.savePersona({
        displayName: "MYRAA",
        userName: "Aarav",
        preferredLanguage: "english",
        personaMode: "witty",
      });

      // Propose & approve editor + verbosity preferences via GoverningMemoryGate
      const coordinator = new CognitiveLearningCoordinator();
      const edRes = await coordinator.processUserInput("Always use Cursor", "restart_ctx", {
        userId: "user_aarav",
        actorRole: "standard",
      });
      expect((edRes.memory as any).pendingApproval).toBe(true);
      const reqEd = governingMemoryGate.getRequest((edRes.memory as any).governanceRequestId)!;
      await governingMemoryGate.approveWrite(reqEd.id, reqEd.oneTimeToken, {
        actorId: "user_aarav",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      const verbRes = await coordinator.processUserInput("Be more concise", "restart_ctx", {
        userId: "user_aarav",
        actorRole: "standard",
      });
      const reqVerb = governingMemoryGate.getRequest((verbRes.memory as any).governanceRequestId)!;
      await governingMemoryGate.approveWrite(reqVerb.id, reqVerb.oneTimeToken, {
        actorId: "user_aarav",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      // Simulate restart with fresh UserPreferenceResolver & fresh MemoryStore/CompanionPersonaStore cache
      new MemoryStore().clearCache();
      const freshResolver = new UserPreferenceResolver();
      const loadedPrefs = await freshResolver.loadUnifiedPreferences({
        userId: "user_aarav",
        ownerId: "user_aarav",
        personaStore: new CompanionPersonaStore(tempPersona),
        resetBeforeLoad: true,
      });

      expect(loadedPrefs.preferredEditor).toBe("cursor");
      expect(loadedPrefs.preferredLanguage).toBe("english");

      const engine = new PersonalityEngine({
        personaStore: new CompanionPersonaStore(tempPersona),
        preferenceResolver: freshResolver,
      });
      const composed = await engine.composePrompt({ ownerId: "user_aarav" });
      expect(composed.profile.user.userName).toBe("Aarav");
      expect(composed.profile.mode.mode).toBe("witty");
      expect(composed.profile.communicationStyle.verbosity).toBe("concise");
      expect(composed.profile.languagePolicy.language).toBe("english");
    });
  });

  // ── 2. Strict Session & Owner Isolation ────────────────────────────────────

  describe("2. Session & Owner Isolation", () => {
    it("isolates preferences across owners and never leaks local preferences to external callers", async () => {
      const reqA = await governingMemoryGate.requestWrite({
        action: "CREATE",
        source: "user_explicit",
        reason: "alice_editor",
        confidence: 0.95,
        userId: "user_alice",
        actorRole: "admin",
        isStepUpAuthenticated: true,
        proposedMemory: {
          category: "preference",
          key: "workflow.preferred_editor",
          text: "Alice prefers cursor",
          ownerId: "user_alice",
          cognitiveMeta: {
            category: "workflow_preference",
            key: "workflow.preferred_editor",
            value: "cursor",
            importance: 4,
            confidence: 0.95,
            sourceSignal: "explicit_statement",
            status: "active",
            usageCount: 1,
            reinforcementCount: 1,
          },
        },
      });
      await governingMemoryGate.approveWrite(reqA.id, reqA.oneTimeToken, {
        actorId: "user_alice",
        role: "admin",
        ipAddress: "127.0.0.1",
        isStepUpAuthenticated: true,
      });

      const resolver = new UserPreferenceResolver();
      await resolver.loadUnifiedPreferences({ userId: "user_alice", ownerId: "user_alice", includeShared: false });
      await resolver.loadUnifiedPreferences({ userId: "user_bob", ownerId: "user_bob", includeShared: false });

      expect(resolver.getPreferences("user_alice").preferredEditor).toBe("cursor");
      expect(resolver.getPreferences("user_bob").preferredEditor).toBe("vscode"); // Default, no leak from Alice

      // External unauthenticated session does not inherit local owner preferences
      const engine = new PersonalityEngine();
      const extComposed = await engine.composePrompt({ isExternal: true });
      expect(extComposed.profile.user.userName).toBeUndefined();
      expect(extComposed.trustedDirective).toContain("Active User: the user");
    });
  });

  // ── 3. Preference Precedence ───────────────────────────────────────────────

  describe("3. Preference Precedence", () => {
    it("enforces Explicit user instruction > Approved personal preference > Default personality", async () => {
      const resolver = new UserPreferenceResolver();
      // 1. Default
      const defEd = resolver.resolveEffectiveTarget("Open the project", "preferredEditor", "p_prec");
      expect(defEd.target).toBe("vscode");
      expect(defEd.source).toBe("default");

      // 2. Approved personal preference beats default
      resolver.syncCognitivePreferences(
        [{ key: "workflow.preferred_editor", value: "neovim", status: "active", confidence: 0.9 }],
        "p_prec",
      );
      const prefEd = resolver.resolveEffectiveTarget("Open my editor", "preferredEditor", "p_prec");
      expect(prefEd.target).toBe("neovim");
      expect(prefEd.source).toBe("preference");
      expect(prefEd.isExplicitOverride).toBe(false);

      // 3. Explicit turn instruction overrides approved preference
      const expEd = resolver.resolveEffectiveTarget("Cursor kholo abhi", "preferredEditor", "p_prec");
      expect(expEd.target).toBe("cursor");
      expect(expEd.source).toBe("explicit");
      expect(expEd.isExplicitOverride).toBe(true);
    });
  });

  // ── 4. Memory Governance Approval Workflow ─────────────────────────────────

  describe("4. Memory Approval Workflow & Cache Sync", () => {
    it("keeps unapproved learned communication preferences out of prompts until explicitly approved", async () => {
      const tempPersona = path.join(tempDir, "companion_persona.json");
      const personaStore = new CompanionPersonaStore(tempPersona);
      await personaStore.savePersona({ displayName: "MYRAA" });

      const coordinator = new CognitiveLearningCoordinator();
      const pending = await coordinator.processUserInput("Keep it short", "gov_sess", {
        userId: "user_gov",
        actorRole: "standard",
      });
      expect((pending.memory as any).pendingApproval).toBe(true);

      const engine = new PersonalityEngine({ personaStore });
      const beforeApproval = await engine.composePrompt({ ownerId: "user_gov" });
      // Unapproved preference MUST NOT take effect yet
      expect(beforeApproval.profile.communicationStyle.verbosity).toBe("normal");

      const cachedBefore = await getCachedInstructions({ ownerId: "user_gov" });
      expect(cachedBefore).toContain("verbosity=normal");

      // Now human operator approves
      const reqId = (pending.memory as any).governanceRequestId as string;
      const req = governingMemoryGate.getRequest(reqId)!;
      await governingMemoryGate.approveWrite(reqId, req.oneTimeToken, {
        actorId: "user_gov",
        role: "standard",
        ipAddress: "127.0.0.1",
      });

      const afterApproval = await engine.composePrompt({ ownerId: "user_gov" });
      expect(afterApproval.profile.communicationStyle.verbosity).toBe("concise");

      // GoverningMemoryGate post-commit hook invalidated Gemini cache cleanly
      const cachedAfter = await getCachedInstructions({ ownerId: "user_gov" });
      expect(cachedAfter).toContain("verbosity=concise");
    });
  });

  // ── 5. Live Topic, Entity & Follow-Up Integration ──────────────────────────

  describe("5. Gemini Live Topic, Entity & Follow-Up Continuity", () => {
    it("tracks topics/entities and injects resolved follow-up continuity across Gemini Live turns", async () => {
      const liveSession = { sendClientContent: vi.fn() };
      const fakeWs = { readyState: 1, isLocal: true, send: vi.fn() } as any;

      await processCompletedLiveUserTurn({
        userText: "Check AuthService.ts in the authentication module please",
        clientWs: fakeWs,
        sessionId: "live_cont_sess",
        liveSession,
        injectIntoLiveSession: true,
      });

      const cont1 = naturalConversationEngine.getState("live_cont_sess");
      expect(cont1.activeFile).toBe("AuthService.ts");
      expect(cont1.currentTopic).toBe("authentication");

      liveSession.sendClientContent.mockClear();

      // Follow-up using deictic pronoun "it" / "isko" without repeating AuthService.ts
      await processCompletedLiveUserTurn({
        userText: "Isko optimize karo and check it carefully",
        clientWs: fakeWs,
        sessionId: "live_cont_sess",
        liveSession,
        injectIntoLiveSession: true,
      });

      expect(liveSession.sendClientContent).toHaveBeenCalledTimes(1);
      const sentAllText = liveSession.sendClientContent.mock.calls[0][0].turns[0].parts
        .map((p: any) => p.text)
        .join("\n");
      expect(sentAllText).toContain("[LIVE CONVERSATION CONTINUITY]");
      expect(sentAllText).toContain("AuthService.ts");

      // Model turn introduces another entity and next user follow-up resolves it cleanly
      naturalConversationEngine.recordLiveModelTurn(
        "I inspected AuthService.ts and also recommend checking TokenValidator.ts next.",
        "live_cont_sess",
      );
      const contAfterModel = naturalConversationEngine.getState("live_cont_sess");
      expect(contAfterModel.activeFile).toBe("TokenValidator.ts");

      // Unrelated Session B stays completely isolated
      const sessBState = naturalConversationEngine.getState("isolated_other_session");
      expect(sessBState.activeFile).toBeNull();
    });
  });

  // ── 6. AES-256-GCM Encryption at Rest & Legacy Migration ───────────────────

  describe("6. At-Rest AES-256-GCM Encryption & Legacy Migration", () => {
    it("encrypts memories.json at rest, rejects tampered ciphertext, and migrates legacy plaintext transparently", async () => {
      // A. Seed legacy plaintext memories.json (simulating pre-Phase 4 install)
      const legacyMemories = [
        {
          id: "legacy_mem_1",
          category: "fact",
          text: "Legacy secret personal note from before encryption",
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        },
      ];
      await fs.writeFile(memoriesPath, JSON.stringify(legacyMemories, null, 2), "utf-8");

      const store = new MemoryStore();
      store.clearCache();
      const loadedLegacy = await store.load();
      expect(loadedLegacy).toHaveLength(1);
      expect(loadedLegacy[0].text).toBe("Legacy secret personal note from before encryption");
      expect((await loadMemories())[0].id).toBe("legacy_mem_1");

      // B. Approved write upgrades memories.json on disk to AES-256-GCM ciphertext
      const req = await governingMemoryGate.requestWrite({
        action: "CREATE",
        source: "user_explicit",
        reason: "new_encrypted_mem",
        confidence: 0.95,
        userId: "user_enc",
        actorRole: "admin",
        isStepUpAuthenticated: true,
        proposedMemory: {
          category: "fact",
          text: "Confidential workspace deployment milestone verified",
          ownerId: "user_enc",
        },
      });
      await governingMemoryGate.approveWrite(req.id, req.oneTimeToken, {
        actorId: "user_enc",
        role: "admin",
        ipAddress: "127.0.0.1",
        isStepUpAuthenticated: true,
      });

      const rawDisk = await fs.readFile(memoriesPath, "utf-8");
      const rawJson = JSON.parse(rawDisk);
      expect(rawJson.format).toBe(ENCRYPTED_JSON_FORMAT);
      expect(rawJson.alg).toBe("aes-256-gcm");
      expect(rawDisk).not.toContain("Legacy secret personal note");
      expect(rawDisk).not.toContain("Confidential workspace deployment milestone");

      // Reload from disk with cold cache
      store.clearCache();
      const reloadedAfterEncrypt = await store.load();
      expect(reloadedAfterEncrypt.some((m) => m.id === "legacy_mem_1")).toBe(true);
      expect(reloadedAfterEncrypt.some((m) => m.text.includes("Confidential workspace"))).toBe(true);
      expect((await store.inspectAtRestSecurity()).encrypted).toBe(true);

      // C. Tampering fails closed on parseEncryptedOrLegacyJson & MemoryStore
      const tampered = { ...rawJson, ciphertext: "ff" + rawJson.ciphertext.slice(2) };
      expect(() =>
        parseEncryptedOrLegacyJson(JSON.stringify(tampered), "memories"),
      ).toThrow();
    });

    it("encrypts companion_persona.json on disk and migrates legacy plaintext persona cleanly", async () => {
      const legacyPersonaPath = path.join(tempDir, "legacy_persona.json");
      await fs.writeFile(
        legacyPersonaPath,
        JSON.stringify({
          id: "persona_default",
          displayName: "MYRAA",
          userName: "Vikram",
          preferredLanguage: "hindi",
          personaMode: "caring",
          customPromptPrefix: "Keep tone extra gentle",
          communicationStyle: { verbosity: "detailed", formality: "casual", emotionalTone: "warm" },
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        }),
        "utf-8",
      );

      const pStore = new CompanionPersonaStore(legacyPersonaPath);
      const loaded = await pStore.getPersona();
      expect(loaded.userName).toBe("Vikram");
      expect(loaded.personaMode).toBe("caring");
      expect(loaded.preferredLanguage).toBe("hindi");

      // File was automatically upgraded to AES-256-GCM at rest with zero data loss
      const rawPersonaDisk = await fs.readFile(legacyPersonaPath, "utf-8");
      const parsedEnv = JSON.parse(rawPersonaDisk);
      expect(parsedEnv.format).toBe(ENCRYPTED_JSON_FORMAT);
      expect(rawPersonaDisk).not.toContain("Vikram");
      expect(rawPersonaDisk).not.toContain("Keep tone extra gentle");

      // Fresh store instance decrypts seamlessly
      const pStore2 = new CompanionPersonaStore(legacyPersonaPath);
      const loaded2 = await pStore2.getPersona();
      expect(loaded2.userName).toBe("Vikram");
      expect(loaded2.personaMode).toBe("caring");
    });

    it("encrypts desktopPasscode inside settings.json using AES-256-GCM field encryption while keeping language JSON readable", async () => {
      const gate = new DesktopSecurityGate();
      const setRes = gate.setPasscode("MySuperSecureCode99", "phase4_admin");
      expect(setRes.success).toBe(true);

      const rawSettings = await fs.readFile(settingsPath, "utf-8");
      expect(rawSettings).not.toContain("MySuperSecureCode99");
      const parsedSettings = JSON.parse(rawSettings);
      expect(String(parsedSettings.desktopPasscode).startsWith(FIELD_ENC_PREFIX)).toBe(true);
      expect(decryptFieldValue(parsedSettings.desktopPasscode, "settings_sensitive").value).toBe(
        "MySuperSecureCode99",
      );

      // Fresh DesktopSecurityGate loads & unlocks using the encrypted passcode
      const gateRestarted = new DesktopSecurityGate();
      expect(gateRestarted.isConfigured()).toBe(true);
      expect(gateRestarted.verifyPasscode("MySuperSecureCode99", "phase4_admin").success).toBe(true);

      // Transparent backward compatibility for existing plaintext settings.json
      await fs.writeFile(
        settingsPath,
        JSON.stringify({ languagePreference: "hinglish", desktopPasscode: "LegacyPlainPass77" }, null, 2),
        "utf-8",
      );
      const legacyGate = new DesktopSecurityGate();
      expect(legacyGate.isConfigured()).toBe(true);
      expect(legacyGate.verifyPasscode("LegacyPlainPass77", "phase4_admin").success).toBe(true);
      expect(encryptJsonEnvelope).toBeDefined();
    });

    it("ensures frontend UI components accurately describe at-rest encryption boundaries", async () => {
      const memDash = await fs.readFile(path.resolve("frontend/components/MemoryDashboard.tsx"), "utf-8");
      const settingsPanel = await fs.readFile(path.resolve("frontend/components/SettingsPanel.tsx"), "utf-8");

      expect(memDash).toContain("AES-256-GCM ENCRYPTED MEMORY STORE");
      expect(memDash).not.toContain("ZERO-LEAK ENCRYPTED STORE");
      expect(settingsPanel).toContain("UI prefs local JSON");
    });
  });
});
