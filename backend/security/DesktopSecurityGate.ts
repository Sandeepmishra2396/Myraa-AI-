/**
 * MYRAA — DesktopSecurityGate
 *
 * Dedicated security and authorization gate for Desktop Control mode:
 *   • Configurable secret passcode stored persistently in settings.json
 *   • Gate is LOCKED on every new Myraa run/session start (per-run security).
 *   • When the user requests desktop control ("desktop control karo"):
 *       Gate challenges the user: "Code bolo taaki mai desktop ko control kar saku"
 *   • When the user speaks/provides the passcode:
 *       Gate unlocks and authorizes desktop control actions for that session only.
 *   • On the next run/session, gate is automatically locked again — always asks for code.
 *   • Supports dynamic passcode configuration via setPasscode().
 *   • Speech normalization handles casing, punctuation, whitespace, and Hindi variations.
 *   • Comprehensive audit logging and security policy integration.
 *
 * PER-RUN SECURITY MODEL (Phase 13B):
 *   - lockForNewSession() is called by ConversationManager on EVERY new WebSocket connection.
 *   - This ensures that every time Myraa starts (app launch or reconnect), the gate resets.
 *   - Desktop control is NEVER carried over from a previous session.
 */

import crypto from "crypto";
import fs from "fs";
import { dataFile } from "../server_paths.ts";
import { securityAuditLogger } from "./SecurityAuditLogger.ts";
import {
  atomicWriteTextSync,
  decryptFieldValue,
  encryptFieldValue,
} from "./EncryptedJsonStore.ts";

export type DesktopGateStatus = "LOCKED" | "AWAITING_CODE" | "UNLOCKED";

export interface DesktopGateVerifyResult {
  success: boolean;
  message: string;
  status: DesktopGateStatus;
  failedAttempts?: number;
  lockedOut?: boolean;
  retryAfterSeconds?: number;
}

export const DESKTOP_CHALLENGE_PROMPT = "Code bolo taaki mai desktop ko control kar saku";
export let AUTHORIZED_DESKTOP_PASSCODE = "";

const PASSCODE_LOCKOUT_MS = 60_000;

const SPOKEN_NUMBER_WORDS: Record<string, string> = {
  zero: "0",
  oh: "0",
  shunya: "0",
  one: "1",
  ek: "1",
  two: "2",
  do: "2",
  three: "3",
  teen: "3",
  four: "4",
  char: "4",
  chaar: "4",
  five: "5",
  paanch: "5",
  panch: "5",
  six: "6",
  chhah: "6",
  che: "6",
  chhe: "6",
  seven: "7",
  saat: "7",
  eight: "8",
  aath: "8",
  nine: "9",
  nau: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
  twenty: "20",
  thirty: "30",
  forty: "40",
  fifty: "50",
  sixty: "60",
  seventy: "70",
  eighty: "80",
  ninety: "90",
};

const SPOKEN_TENS: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const SPOKEN_ONES: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
};

export class DesktopSecurityGate {
  private _status: DesktopGateStatus = "LOCKED";
  private _unlockedAt: number | null = null;
  private _unlockedBy: string | null = null;
  private _failedAttempts = 0;
  private _maxFailedAttempts = 5;
  private _lockedOutUntil: number | null = null;
  private _passcode: string = "";
  private _passcodeSalt: string = "";
  private _rawPasscodeHash: Buffer | null = null;
  private _normPasscodeHash: Buffer | null = null;
  private _compactPasscodeHash: Buffer | null = null;
  private _spokenNormPasscodeHash: Buffer | null = null;
  private _awaitingNewPasscode = false;

  constructor(initialPasscode?: string) {
    if (initialPasscode !== undefined && initialPasscode !== "") {
      this._passcode = initialPasscode;
      AUTHORIZED_DESKTOP_PASSCODE = initialPasscode;
    } else {
      this._loadPasscode();
    }
    this.reset();
  }

  private _getSettingsPath(): string {
    try {
      return dataFile("settings.json");
    } catch {
      return "settings.json";
    }
  }

  private _loadPasscode(): void {
    try {
      const p = this._getSettingsPath();
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, "utf-8");
        const parsed = JSON.parse(raw);
        if (
          parsed.desktopPasscode &&
          typeof parsed.desktopPasscode === "string" &&
          parsed.desktopPasscode.trim().length > 0 &&
          parsed.desktopPasscode.trim().toLowerCase() !== "mummy ka beta" &&
          parsed.desktopPasscode.trim().toLowerCase() !== "मम्मी का बेटा"
        ) {
          const dec = decryptFieldValue(parsed.desktopPasscode, "settings_sensitive").value.trim();
          if (
            dec.length > 0 &&
            dec.toLowerCase() !== "mummy ka beta" &&
            dec.toLowerCase() !== "मम्मी का बेटा"
          ) {
            this._setInMemoryPasscode(dec);
            return;
          }
        }
      }
    } catch {}

    // Fail closed: No default hardcoded fallback passcode permitted
    this._clearInMemoryPasscode();
  }

  private _hashCandidate(value: string, salt: string): Buffer {
    return crypto.scryptSync(value, salt, 32);
  }

  private _setInMemoryPasscode(passcode: string): void {
    this._passcode = passcode;
    AUTHORIZED_DESKTOP_PASSCODE = "";
    const salt = crypto.randomBytes(16).toString("hex");
    this._passcodeSalt = salt;
    this._rawPasscodeHash = this._hashCandidate(passcode.trim(), salt);
    const norm = this._normalizeCode(passcode);
    this._normPasscodeHash = this._hashCandidate(norm, salt);
    this._compactPasscodeHash = this._hashCandidate(norm.replace(/\s+/g, ""), salt);
    this._spokenNormPasscodeHash = this._hashCandidate(this._normalizeSpokenDigits(norm), salt);
  }

  private _clearInMemoryPasscode(): void {
    this._passcode = "";
    this._passcodeSalt = "";
    this._rawPasscodeHash = null;
    this._normPasscodeHash = null;
    this._compactPasscodeHash = null;
    this._spokenNormPasscodeHash = null;
    AUTHORIZED_DESKTOP_PASSCODE = "";
  }

  private _hashesEqual(candidate: string, expectedHash: Buffer | null): boolean {
    if (!expectedHash || !this._passcodeSalt) return false;
    const derived = this._hashCandidate(candidate, this._passcodeSalt);
    if (derived.length !== expectedHash.length) return false;
    return crypto.timingSafeEqual(derived, expectedHash);
  }

  public reset(): void {
    this._status = "LOCKED";
    this._unlockedAt = null;
    this._unlockedBy = null;
    this._failedAttempts = 0;
    this._lockedOutUntil = null;
    this._awaitingNewPasscode = false;
  }

  /**
   * PER-RUN SECURITY: Lock the gate at the start of every new Myraa session/run.
   *
   * Called by ConversationManager on every new WebSocket connection.
   * This guarantees that desktop control is NEVER inherited from a previous session.
   * Myraa will always ask for the code fresh each time she starts.
   */
  public lockForNewSession(): void {
    const wasUnlocked = this._status === "UNLOCKED";
    this._status = "LOCKED";
    this._unlockedAt = null;
    this._unlockedBy = null;
    this._awaitingNewPasscode = false;
    // Do NOT reset failedAttempts here — keep brute-force protection across sessions

    if (wasUnlocked) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_DISABLED",
        actor: { identityId: "system", role: "admin", ipAddress: "127.0.0.1", isLocal: true },
        decision: "BLOCK",
        reason: "Desktop control gate locked automatically on new session start (per-run security policy).",
        riskLevel: "LOW",
      });
      console.log("[DesktopSecurityGate] Gate locked: new session started. Desktop control requires fresh code verification.");
    } else {
      console.log("[DesktopSecurityGate] Gate initialized LOCKED for new session (per-run security).");
    }
  }


  /**
   * Check if desktop control is currently unlocked and authorized.
   */
  public isUnlocked(): boolean {
    return this._status === "UNLOCKED";
  }

  /**
   * Check if a passcode has been configured.
   */
  public isConfigured(): boolean {
    return Boolean(this._passcode && this._passcode.trim().length > 0);
  }

  /**
   * Returns current configured passcode (or empty string if not configured).
   */
  public getPasscode(): string {
    return this._passcode;
  }

  /**
   * Set or update the secret desktop control passcode and persist to settings.json.
   */
  public setPasscode(newPasscode: string, actorId = "local_operator"): { success: boolean; message: string } {
    const clean = (newPasscode || "").trim();
    if (!clean) {
      return {
        success: false,
        message: "Passcode empty nahi ho sakta.",
      };
    }

    if (
      clean.toLowerCase() === "mummy ka beta" ||
      clean.toLowerCase() === "मम्मी का बेटा"
    ) {
      return {
        success: false,
        message: "Known insecure default passcodes cannot be used. Please choose a unique secure passcode.",
      };
    }

    this._setInMemoryPasscode(clean);
    this._failedAttempts = 0;
    this._lockedOutUntil = null;
    this._awaitingNewPasscode = false;

    try {
      const p = this._getSettingsPath();
      let currentSettings: Record<string, any> = {};
      if (fs.existsSync(p)) {
        try {
          currentSettings = JSON.parse(fs.readFileSync(p, "utf-8"));
        } catch {}
      }
      currentSettings.desktopPasscode = encryptFieldValue(clean, "settings_sensitive");
      atomicWriteTextSync(p, JSON.stringify(currentSettings, null, 2));
    } catch (e: any) {
      console.warn("[DesktopSecurityGate] Could not save passcode to settings.json:", e?.message || e);
    }

    securityAuditLogger.logEvent({
      eventType: "SECURITY_POLICY_VIOLATION",
      actor: { identityId: actorId, role: "admin", ipAddress: "127.0.0.1", isLocal: true },
      decision: "ALLOW",
      reason: "Desktop control passcode updated.",
      riskLevel: "LOW",
    });

    return {
      success: true,
      message: "Naya desktop control passcode successfully set ho gaya hai!",
    };
  }

  /**
   * Get current gate status details.
   */
  public getStatus(): {
    unlocked: boolean;
    status: DesktopGateStatus;
    unlockedAt: number | null;
    failedAttempts: number;
    maxFailedAttempts: number;
    lockedOut: boolean;
    retryAfterSeconds: number;
    challengePrompt: string;
    isConfigured: boolean;
  } {
    const now = Date.now();
    const lockedOut = Boolean(this._lockedOutUntil && now < this._lockedOutUntil);
    const retryAfterSeconds = lockedOut && this._lockedOutUntil
      ? Math.max(1, Math.ceil((this._lockedOutUntil - now) / 1000))
      : 0;
    return {
      unlocked: this.isUnlocked(),
      status: this._status,
      unlockedAt: this._unlockedAt,
      failedAttempts: this._failedAttempts,
      maxFailedAttempts: this._maxFailedAttempts,
      lockedOut,
      retryAfterSeconds,
      challengePrompt: DESKTOP_CHALLENGE_PROMPT,
      isConfigured: this.isConfigured(),
    };
  }

  /**
   * Initiates a voice/guided passcode setup flow (user asked to set or reset code).
   */
  public requestPasscodeSetup(): {
    prompt: string;
    isConfigured: boolean;
  } {
    this._awaitingNewPasscode = true;
    return {
      prompt: "Naya desktop control code set karne ke liye apna naya code boliye — main usse save kar lungi.",
      isConfigured: this.isConfigured(),
    };
  }

  public isAwaitingNewPasscode(): boolean {
    return this._awaitingNewPasscode;
  }

  public clearAwaitingNewPasscode(): void {
    this._awaitingNewPasscode = false;
  }

  /**
   * Triggered when user asks to control desktop ("desktop control karo").
   * Moves gate to AWAITING_CODE if not already unlocked.
   */
  public requestDesktopControl(): {
    alreadyUnlocked: boolean;
    challengeRequired: boolean;
    prompt: string;
  } {
    if (this._status === "UNLOCKED") {
      return {
        alreadyUnlocked: true,
        challengeRequired: false,
        prompt: "Desktop control already authorized hai. Main aapke desktop ko control karne ke liye taiyaar hoon!",
      };
    }

    this._status = "AWAITING_CODE";
    const prompt = DESKTOP_CHALLENGE_PROMPT;

    securityAuditLogger.logEvent({
      eventType: "SECURITY_POLICY_VIOLATION",
      actor: { identityId: "local_operator", role: "standard", ipAddress: "127.0.0.1", isLocal: true },
      decision: "REQUIRE_CONFIRMATION",
      reason: `Desktop control requested. Challenge issued: '${prompt}'`,
      riskLevel: "HIGH",
    });

    return {
      alreadyUnlocked: false,
      challengeRequired: true,
      prompt,
    };
  }

  /**
   * Normalize input code for robust natural spoken comparison without altering valid passcodes.
   * Handles Unicode NFKC, casing, hyphens/punctuation, and whitespace.
   */
  private _normalizeCode(input: string): string {
    return (input || "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[.,!?;:'"“”‘’_`~\-–—]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Strip explicit voice wrapper phrases (e.g. "code: ...", "mera code hai ...")
   * without arbitrarily altering standalone passcodes.
   */
  private _stripVoiceWrappers(normalized: string): string {
    let s = normalized.trim();
    s = s.replace(
      /^(?:my\s+|mera\s+|the\s+)?(?:desktop\s+(?:control\s+)?)?(?:pass\s*code|password|secret\s*code|code)\s*(?:is|hai|:|=)?\s+/i,
      "",
    );
    s = s.replace(/\s+(?:hai|is\s+the\s+code|please)$/i, "");
    return s.trim();
  }

  /**
   * Normalize spoken number words ("ninety nine" -> "99", "one two three" -> "123", "double zero" -> "00")
   * for voice transcription resilience while keeping alphanumeric tokens intact.
   */
  private _normalizeSpokenDigits(normalized: string): string {
    const tokens = normalized.split(/\s+/).filter(Boolean);
    const out: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if ((tok === "double" || tok === "triple") && i + 1 < tokens.length) {
        const nextTok = tokens[i + 1];
        const digit = SPOKEN_NUMBER_WORDS[nextTok] ?? (/^\d$/.test(nextTok) ? nextTok : null);
        if (digit !== null) {
          out.push(digit.repeat(tok === "double" ? 2 : 3));
          i++;
          continue;
        }
      }
      if (tok in SPOKEN_TENS && i + 1 < tokens.length && tokens[i + 1] in SPOKEN_ONES) {
        out.push(String(SPOKEN_TENS[tok] + SPOKEN_ONES[tokens[i + 1]]));
        i++;
        continue;
      }
      if (tok in SPOKEN_NUMBER_WORDS) {
        out.push(SPOKEN_NUMBER_WORDS[tok]);
        continue;
      }
      out.push(tok);
    }
    return out.join(" ").replace(/(?<=\d)\s+(?=\d)/g, "");
  }

  /**
   * Verifies the provided passcode against the authorized secret using salted constant-time hashes.
   * Enforces failed-attempt lockout and fails closed when unconfigured.
   */
  public verifyPasscode(inputCode: string, actorId = "local_operator"): DesktopGateVerifyResult {
    if (!this.isConfigured()) {
      securityAuditLogger.logEvent({
        eventType: "SECURITY_POLICY_VIOLATION",
        actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1", isLocal: true },
        decision: "BLOCK",
        reason: "Desktop control verification rejected: no passcode configured.",
        riskLevel: "HIGH",
      });
      return {
        success: false,
        message: "Desktop control passcode is not configured. Please configure a secure passcode before requesting desktop control access.",
        status: this._status,
        failedAttempts: this._failedAttempts,
      };
    }

    const now = Date.now();
    if (this._lockedOutUntil && now < this._lockedOutUntil) {
      const retryAfterSeconds = Math.max(1, Math.ceil((this._lockedOutUntil - now) / 1000));
      securityAuditLogger.logEvent({
        eventType: "SECURITY_POLICY_VIOLATION",
        actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1", isLocal: true },
        decision: "BLOCK",
        reason: `Desktop control verification blocked during failed-attempt lockout (${retryAfterSeconds}s remaining).`,
        riskLevel: "HIGH",
      });
      return {
        success: false,
        message: `Bahut zyada galat attempts ho gaye hain. Security lockout active hai (${retryAfterSeconds}s baad dobara try karein).`,
        status: this._status,
        failedAttempts: this._failedAttempts,
        lockedOut: true,
        retryAfterSeconds,
      };
    }

    // Lockout window elapsed -> reset cooldown state while keeping attempt tracking clean
    if (this._lockedOutUntil && now >= this._lockedOutUntil) {
      this._lockedOutUntil = null;
      this._failedAttempts = 0;
    }

    const cleanInput = (inputCode || "").trim();
    if (!cleanInput) {
      this._failedAttempts++;
      if (this._failedAttempts >= this._maxFailedAttempts) {
        this._lockedOutUntil = Date.now() + PASSCODE_LOCKOUT_MS;
      }
      const lockedOut = Boolean(this._lockedOutUntil && Date.now() < this._lockedOutUntil);
      return {
        success: false,
        message: lockedOut
          ? `Bahut zyada galat attempts ho gaye hain. Security lockout active hai (${Math.ceil(PASSCODE_LOCKOUT_MS / 1000)}s baad dobara try karein).`
          : `Galat code hai. Desktop control access denied. Kripya sahi code batayein: '${DESKTOP_CHALLENGE_PROMPT}'.`,
        status: this._status,
        failedAttempts: this._failedAttempts,
        ...(lockedOut ? { lockedOut: true, retryAfterSeconds: Math.ceil(PASSCODE_LOCKOUT_MS / 1000) } : {}),
      };
    }

    const normalizedInput = this._normalizeCode(cleanInput);
    const unwrappedInput = this._stripVoiceWrappers(normalizedInput);
    const spokenDigitsInput = this._normalizeSpokenDigits(unwrappedInput);

    const candidates = Array.from(
      new Set([
        normalizedInput,
        unwrappedInput,
        spokenDigitsInput,
      ].filter(Boolean)),
    );

    let isMatch = this._hashesEqual(cleanInput, this._rawPasscodeHash);
    if (!isMatch) {
      for (const cand of candidates) {
        if (
          this._hashesEqual(cand, this._normPasscodeHash) ||
          (cand.replace(/\s+/g, "").length >= 3 &&
            this._hashesEqual(cand.replace(/\s+/g, ""), this._compactPasscodeHash)) ||
          this._hashesEqual(cand, this._spokenNormPasscodeHash) ||
          (cand.replace(/\s+/g, "").length >= 3 &&
            this._hashesEqual(cand.replace(/\s+/g, ""), this._spokenNormPasscodeHash))
        ) {
          isMatch = true;
          break;
        }
      }
    }

    if (!isMatch) {
      this._failedAttempts++;
      let lockedOut = false;
      let retryAfterSeconds: number | undefined;
      if (this._failedAttempts >= this._maxFailedAttempts) {
        this._lockedOutUntil = Date.now() + PASSCODE_LOCKOUT_MS;
        lockedOut = true;
        retryAfterSeconds = Math.ceil(PASSCODE_LOCKOUT_MS / 1000);
      }

      securityAuditLogger.logEvent({
        eventType: "SECURITY_POLICY_VIOLATION",
        actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1", isLocal: true },
        decision: "BLOCK",
        reason: `Desktop control code verification failed (attempt ${this._failedAttempts}${lockedOut ? ", lockout triggered" : ""}).`,
        riskLevel: "HIGH",
      });

      return {
        success: false,
        message: lockedOut
          ? `Bahut zyada galat attempts ho gaye hain. Security lockout active hai (${retryAfterSeconds}s baad dobara try karein).`
          : `Galat code hai. Desktop control access denied. Kripya sahi code batayein: '${DESKTOP_CHALLENGE_PROMPT}'.`,
        status: this._status,
        failedAttempts: this._failedAttempts,
        ...(lockedOut ? { lockedOut: true, retryAfterSeconds } : {}),
      };
    }

    this._status = "UNLOCKED";
    this._unlockedAt = Date.now();
    this._unlockedBy = actorId;
    this._failedAttempts = 0;
    this._lockedOutUntil = null;
    this._awaitingNewPasscode = false;

    securityAuditLogger.logEvent({
      eventType: "TOOL_ENABLED",
      actor: { identityId: actorId, role: "admin", ipAddress: "127.0.0.1", isLocal: true },
      decision: "ALLOW",
      reason: "Desktop control authorized with verified code.",
      riskLevel: "LOW",
    });

    return {
      success: true,
      message: "Code verified! Desktop control mode activate ho gaya hai. Ab aap jo bhi bolenge—file manager, D drive, apps ya koi bhi desktop action—main bina bar-bar code maange turant perform karungi!",
      status: "UNLOCKED",
    };
  }

  /**
   * Resets the configured passcode (returns gate to unconfigured state).
   */
  public clearPasscode(): void {
    this._clearInMemoryPasscode();
    this.reset();
  }

  /**
   * Locks the gate on demand.
   */
  public forgetCode(): void {
    this._status = "LOCKED";
    this._unlockedAt = null;
    this._unlockedBy = null;
    console.log("[DesktopSecurityGate] Gate locked.");
  }

  /**
   * Lock desktop control mode.
   */
  public lock(reason = "User requested lock"): { success: boolean; message: string } {
    this._status = "LOCKED";
    this._unlockedAt = null;
    this._unlockedBy = null;

    securityAuditLogger.logEvent({
      eventType: "TOOL_DISABLED",
      actor: { identityId: "local_operator", role: "admin", ipAddress: "127.0.0.1", isLocal: true },
      decision: "BLOCK",
      reason: `Desktop control locked: ${reason}`,
      riskLevel: "LOW",
    });

    return {
      success: true,
      message: "Desktop control locked ho gaya hai.",
    };
  }
}

export const desktopSecurityGate = new DesktopSecurityGate();
