/**
 * MYRAA — CompanionPersonaStore (Stage 10 Phase 1)
 *
 * Atomic, Windows-safe persistence for MYRAA persona identity and communication preferences.
 * Storage: Tier 2 (companion_persona.json)
 *
 * Invariants:
 *  - Strips UTF-8 BOM on load
 *  - Atomic write via unique .tmp file and safe rename with Windows EPERM retries
 *  - Fails open with DEFAULT_COMPANION_PERSONA on ENOENT or corrupted file
 *  - Completely isolated from MemorySearch, MemoryExtractor, and memories.json
 */

import fs from "fs/promises";
import { dataFile } from "../server_paths.ts";
import {
  atomicWriteText,
  encryptJsonEnvelope,
  parseEncryptedOrLegacyJson,
} from "../security/EncryptedJsonStore.ts";
import type { CompanionPersona } from "./CompanionPersonaTypes.ts";
import { DEFAULT_COMPANION_PERSONA } from "./CompanionPersonaTypes.ts";
import {
  DEFAULT_PERSONALITY_MODE,
  normalizePersonalityMode,
  normalizeTraitOverrides,
} from "../personality/PersonalityModes.ts";
import { normalizeGeminiVoicePreset } from "../personality/VoicePersonalityConfig.ts";

const PERSONA_FILE = dataFile("companion_persona.json");

const _writeQueues = new Map<string, Promise<void>>();

async function safeReadFile<T>(
  filePath: string,
  fallback: T,
): Promise<{ data: T; migratedFromLegacy: boolean }> {
  try {
    let raw = await fs.readFile(filePath, "utf-8");
    raw = raw.replace(/^\uFEFF/, "").trim();
    if (!raw) return { data: fallback, migratedFromLegacy: false };
    const parsed = parseEncryptedOrLegacyJson<T>(raw, "companion_persona");
    return { data: parsed.data, migratedFromLegacy: parsed.migratedFromLegacy };
  } catch (err: any) {
    if (err.code === "ENOENT") return { data: fallback, migratedFromLegacy: false };
    console.error(`[CompanionPersonaStore] Error reading '${filePath}':`, err?.message || err);
    return { data: fallback, migratedFromLegacy: false };
  }
}

async function safeWriteFile(filePath: string, data: unknown): Promise<void> {
  const currentQueue = _writeQueues.get(filePath) || Promise.resolve();
  const nextWrite = currentQueue.then(async () => {
    const encrypted = encryptJsonEnvelope(data, "companion_persona");
    await atomicWriteText(filePath, encrypted);
  });

  _writeQueues.set(filePath, nextWrite.catch(() => {}));
  return nextWrite;
}

export class CompanionPersonaStore {
  private _cached: CompanionPersona | null = null;
  private _cachedStat: { mtimeMs: number; size: number } | null = null;
  private _filePath: string;

  constructor(customPath?: string) {
    this._filePath = customPath || PERSONA_FILE;
  }

  private async _readStat(): Promise<{ mtimeMs: number; size: number } | null> {
    try {
      const st = await fs.stat(this._filePath);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  }

  /**
   * Retrieves current persona profile. Uses mtime+size validated RAM cache to avoid
   * redundant disk reads and AES-256-GCM decrypts while staying consistent across external writes.
   */
  async getPersona(): Promise<CompanionPersona> {
    const diskStat = await this._readStat();
    if (
      this._cached &&
      this._cachedStat &&
      diskStat &&
      this._cachedStat.mtimeMs === diskStat.mtimeMs &&
      this._cachedStat.size === diskStat.size
    ) {
      return {
        ...this._cached,
        ...(this._cached.traitOverrides ? { traitOverrides: { ...this._cached.traitOverrides } } : {}),
        communicationStyle: { ...this._cached.communicationStyle },
      };
    }

    const readRes = await safeReadFile<CompanionPersona | null>(this._filePath, null);
    const loaded = readRes.data;
    if (!loaded) {
      const initial = {
        ...DEFAULT_COMPANION_PERSONA,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await safeWriteFile(this._filePath, initial);
      this._cached = initial;
      this._cachedStat = await this._readStat();
      return { ...initial, communicationStyle: { ...initial.communicationStyle } };
    }

    const normalizedMode = normalizePersonalityMode(loaded.personaMode) ?? DEFAULT_PERSONALITY_MODE;
    const normalizedTraits = normalizeTraitOverrides(loaded.traitOverrides);
    const normalizedVoice = normalizeGeminiVoicePreset(loaded.voicePreset);

    const merged: CompanionPersona = {
      ...DEFAULT_COMPANION_PERSONA,
      ...loaded,
      personaMode: normalizedMode,
      ...(normalizedVoice ? { voicePreset: normalizedVoice } : {}),
      ...(normalizedTraits ? { traitOverrides: normalizedTraits } : {}),
      communicationStyle: {
        ...DEFAULT_COMPANION_PERSONA.communicationStyle,
        ...(loaded.communicationStyle || {}),
      },
    };
    if (readRes.migratedFromLegacy) {
      try {
        await safeWriteFile(this._filePath, merged);
      } catch {
        /* non-fatal: keep merged data in memory if file write unavailable */
      }
    }
    this._cached = merged;
    this._cachedStat = await this._readStat();
    return {
      ...merged,
      ...(merged.traitOverrides ? { traitOverrides: { ...merged.traitOverrides } } : {}),
      communicationStyle: { ...merged.communicationStyle },
    };
  }

  /**
   * Updates persona fields and atomically saves to companion_persona.json.
   */
  async savePersona(updates: Partial<CompanionPersona>): Promise<CompanionPersona> {
    const current = await this.getPersona();
    const resolvedMode =
      updates.personaMode !== undefined
        ? normalizePersonalityMode(updates.personaMode) ?? current.personaMode ?? DEFAULT_PERSONALITY_MODE
        : current.personaMode ?? DEFAULT_PERSONALITY_MODE;
    const mergedTraits =
      updates.traitOverrides !== undefined
        ? normalizeTraitOverrides({ ...(current.traitOverrides || {}), ...(updates.traitOverrides || {}) })
        : current.traitOverrides;
    const resolvedVoice =
      updates.voicePreset !== undefined
        ? normalizeGeminiVoicePreset(updates.voicePreset)
        : normalizeGeminiVoicePreset(current.voicePreset);

    const updated: CompanionPersona = {
      ...current,
      ...updates,
      id: "persona_default",
      personaMode: resolvedMode,
      ...(resolvedVoice ? { voicePreset: resolvedVoice } : {}),
      ...(mergedTraits ? { traitOverrides: mergedTraits } : {}),
      communicationStyle: {
        ...current.communicationStyle,
        ...(updates.communicationStyle || {}),
      },
      updatedAt: new Date().toISOString(),
    };
    if (typeof updates.userName === "string" && updates.userName.trim() === "") {
      delete updated.userName;
    }

    await safeWriteFile(this._filePath, updated);
    this._cached = updated;
    this._cachedStat = await this._readStat();
    return {
      ...updated,
      ...(updated.traitOverrides ? { traitOverrides: { ...updated.traitOverrides } } : {}),
      communicationStyle: { ...updated.communicationStyle },
    };
  }

  /**
   * Resets persona back to factory defaults.
   */
  async resetDefaults(): Promise<CompanionPersona> {
    const reset = {
      ...DEFAULT_COMPANION_PERSONA,
      updatedAt: new Date().toISOString(),
    };
    await safeWriteFile(this._filePath, reset);
    this._cached = reset;
    this._cachedStat = await this._readStat();
    return { ...reset, communicationStyle: { ...reset.communicationStyle } };
  }

  /**
   * Helper to inspect current cached value synchronously without disk IO.
   */
  getCachedPersona(): CompanionPersona {
    return this._cached ? { ...this._cached } : { ...DEFAULT_COMPANION_PERSONA };
  }
}

export const companionPersonaStore = new CompanionPersonaStore();
