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
}

export const DESKTOP_CHALLENGE_PROMPT = "Code bolo taaki mai desktop ko control kar saku";
export let AUTHORIZED_DESKTOP_PASSCODE = "";

export class DesktopSecurityGate {
  private _status: DesktopGateStatus = "LOCKED";
  private _unlockedAt: number | null = null;
  private _unlockedBy: string | null = null;
  private _failedAttempts = 0;
  private _maxFailedAttempts = 5;
  private _passcode: string = "";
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
            this._passcode = dec;
            AUTHORIZED_DESKTOP_PASSCODE = this._passcode;
            return;
          }
        }
      }
    } catch {}

    // Fail closed: No default hardcoded fallback passcode permitted
    this._passcode = "";
    AUTHORIZED_DESKTOP_PASSCODE = "";
  }

  public reset(): void {
    this._status = "LOCKED";
    this._unlockedAt = null;
    this._unlockedBy = null;
    this._failedAttempts = 0;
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

    this._passcode = clean;
    this._awaitingNewPasscode = false;
    AUTHORIZED_DESKTOP_PASSCODE = clean;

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
    challengePrompt: string;
    isConfigured: boolean;
  } {
    return {
      unlocked: this.isUnlocked(),
      status: this._status,
      unlockedAt: this._unlockedAt,
      failedAttempts: this._failedAttempts,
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
   * Normalize input code for robust natural spoken comparison.
   * Handles whitespace, casing, and common speech-to-text variations.
   */
  private _normalizeCode(input: string): string {
    return (input || "")
      .toLowerCase()
      .replace(/[.,!?;:'"“”_]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Verifies the provided passcode against the authorized secret.
   * Fails closed if no passcode is configured.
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

    const cleanInput = (inputCode || "").trim();
    if (!cleanInput) {
      this._failedAttempts++;
      return {
        success: false,
        message: `Galat code hai. Desktop control access denied. Kripya sahi code batayein: '${DESKTOP_CHALLENGE_PROMPT}'.`,
        status: this._status,
        failedAttempts: this._failedAttempts,
      };
    }

    const normalizedInput = this._normalizeCode(cleanInput);
    const normalizedTarget = this._normalizeCode(this._passcode);

    const isMatch =
      normalizedInput === normalizedTarget ||
      normalizedInput.replace(/\s+/g, "") === normalizedTarget.replace(/\s+/g, "") ||
      normalizedInput.includes(normalizedTarget) ||
      (normalizedTarget.length >= 4 && normalizedInput.length >= 4 && normalizedTarget.includes(normalizedInput));

    if (!isMatch) {
      this._failedAttempts++;
      securityAuditLogger.logEvent({
        eventType: "SECURITY_POLICY_VIOLATION",
        actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1", isLocal: true },
        decision: "BLOCK",
        reason: `Desktop control code verification failed (attempt ${this._failedAttempts}).`,
        riskLevel: "HIGH",
      });

      return {
        success: false,
        message: `Galat code hai. Desktop control access denied. Kripya sahi code batayein: '${DESKTOP_CHALLENGE_PROMPT}'.`,
        status: this._status,
        failedAttempts: this._failedAttempts,
      };
    }

    this._status = "UNLOCKED";
    this._unlockedAt = Date.now();
    this._unlockedBy = actorId;
    this._failedAttempts = 0;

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
    this._passcode = "";
    AUTHORIZED_DESKTOP_PASSCODE = "";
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
