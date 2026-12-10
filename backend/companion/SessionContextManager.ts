/**
 * MYRAA — SessionContextManager (Stage 10 Phase 1)
 *
 * Transient in-memory 50-turn ring buffer for active conversation state (Tier 1).
 *
 * Security & Privacy Invariants:
 *  - 100% RAM only — absolutely NO unsolicited disk writes
 *  - Content is passed through DLP redaction and prompt-injection defanging
 *  - Google AI API keys ("AIza...") are explicitly redacted to [REDACTED_GEMINI_KEY]
 *  - Bounded at maxRingBufferSize (50 turns): turn 51 evicts turn 1 (FIFO)
 *  - Returns defensive copies to prevent callers from mutating the ring buffer
 */

import crypto from "crypto";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { contentSanitizer } from "../security/ContentSanitizer.ts";
import { isDlpClean } from "../memory/SharedMemoryManager.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";

export interface SessionContextEntry {
  turnId: string;
  timestamp: string;
  role: "user" | "assistant" | "system";
  content: string;
  sensitiveRedacted: boolean;
  topics?: string[];
}

export interface TemporaryLearningEntry {
  id: string;
  sessionId: string;
  ownerId: string;
  key: string;
  category: string;
  content: string;
  ttlMs: number;
  createdAt: string;
  expiresAt: string;
  expiresAtMs: number;
  sourceUtterance?: string;
}

export interface SessionContextConfig {
  maxRingBufferSize: number; // default: 50
  sessionTimeoutMs: number;  // default: 30 minutes
  maxTemporaryLearningItems: number; // default: 25 per session
  maxTemporaryLearningContentChars: number; // default: 2000 chars
  maxTemporaryLearningTtlMs: number; // default: 24 hours
}

interface PartitionedSessionState {
  ownerId?: string;
  turns: SessionContextEntry[];
  temporaryLearnings: TemporaryLearningEntry[];
  lastActivityAt: number;
}

const DEFAULT_SESSION_ID = "default";
const DEFAULT_OWNER_ID = "local_operator";
const EMBEDDED_UNTRUSTED_DELIMITER_RE = /<<<\s*\/?\s*UNTRUSTED[^>]*>>>/i;

export class SessionContextManager {
  private _sessions: Map<string, PartitionedSessionState> = new Map();
  private _config: SessionContextConfig;

  constructor(customConfig?: Partial<SessionContextConfig>) {
    this._config = {
      maxRingBufferSize: customConfig?.maxRingBufferSize || 50,
      sessionTimeoutMs: customConfig?.sessionTimeoutMs || 30 * 60 * 1000,
      maxTemporaryLearningItems: customConfig?.maxTemporaryLearningItems || 25,
      maxTemporaryLearningContentChars: customConfig?.maxTemporaryLearningContentChars || 2000,
      maxTemporaryLearningTtlMs: customConfig?.maxTemporaryLearningTtlMs || 24 * 60 * 60 * 1000,
    };
  }

  private _normalizeSessionId(sessionId?: string): string {
    if (typeof sessionId === "string" && sessionId.trim().length > 0) {
      return sessionId.trim();
    }
    return DEFAULT_SESSION_ID;
  }

  private _normalizeOwnerId(ownerId?: string): string {
    if (typeof ownerId === "string" && ownerId.trim().length > 0) {
      return ownerId.trim();
    }
    return DEFAULT_OWNER_ID;
  }

  /**
   * Prunes any sessions whose inactivity has exceeded sessionTimeoutMs (FINDING-AUD-08)
   * and evicts any expired temporary learning items within active sessions.
   */
  pruneExpiredSessions(nowMs: number = Date.now()): number {
    let pruned = 0;
    for (const [sid, state] of this._sessions.entries()) {
      if (nowMs - state.lastActivityAt > this._config.sessionTimeoutMs) {
        state.temporaryLearnings = [];
        this._sessions.delete(sid);
        pruned++;
        continue;
      }
      if (state.temporaryLearnings.length > 0) {
        state.temporaryLearnings = state.temporaryLearnings.filter(
          (item) => item.expiresAtMs > nowMs,
        );
      }
    }
    return pruned;
  }

  private _getActiveSession(sessionId?: string, nowMs: number = Date.now()): PartitionedSessionState | undefined {
    const sid = this._normalizeSessionId(sessionId);
    const state = this._sessions.get(sid);
    if (!state) return undefined;
    if (nowMs - state.lastActivityAt > this._config.sessionTimeoutMs) {
      this._sessions.delete(sid);
      return undefined;
    }
    return state;
  }

  /**
   * Appends a conversation turn into the isolated per-session transient ring buffer.
   * Performs DLP secret redaction and prompt-injection defanging.
   * Enforces sessionTimeoutMs and drops the oldest entry if buffer exceeds maxRingBufferSize.
   */
  appendTurn(
    entry: {
      role: "user" | "assistant" | "system";
      content: string;
      topics?: string[];
      sessionId?: string;
    },
    sessionIdOverride?: string,
    nowMs: number = Date.now(),
  ): SessionContextEntry {
    const sid = this._normalizeSessionId(sessionIdOverride ?? entry.sessionId);
    this.pruneExpiredSessions(nowMs);

    let sanitizedContent = entry.content || "";
    let sensitiveRedacted = false;

    // 1. Explicit Gemini API key redaction pattern (CP03.4)
    if (/AIza[0-9A-Za-z\-_]{20,}/g.test(sanitizedContent)) {
      sanitizedContent = sanitizedContent.replace(/AIza[0-9A-Za-z\-_]{20,}/g, "[REDACTED_GEMINI_KEY]");
      sensitiveRedacted = true;
    }

    // 2. DLP firewall secret sanitization (includes myraa_at_, myraa_rf_, sora_dev_, sora_conf_, Bearer, sk-, PEM)
    const dlpResult = outputDataFirewall.sanitizeResult(sanitizedContent);
    if (dlpResult.redactedCount > 0) {
      sanitizedContent = dlpResult.sanitized;
      sensitiveRedacted = true;
    }

    // 3. Prompt injection defanging
    const injectionResult = contentSanitizer.scanForPromptInjection(sanitizedContent, {
      source: `session_turn_${entry.role}`,
      identifier: sid,
    });
    if (injectionResult.hasInjectionAttempt) {
      sanitizedContent = injectionResult.sanitizedText;
      sensitiveRedacted = true;
    }

    const turn: SessionContextEntry = {
      turnId: crypto.randomUUID(),
      timestamp: new Date(nowMs).toISOString(),
      role: entry.role,
      content: sanitizedContent,
      sensitiveRedacted,
      topics: entry.topics ? [...entry.topics] : undefined,
    };

    let state = this._getActiveSession(sid, nowMs);
    if (!state) {
      state = { turns: [], temporaryLearnings: [], lastActivityAt: nowMs };
      this._sessions.set(sid, state);
    }

    // FIFO eviction on capacity overflow (per-session bounded)
    while (state.turns.length >= this._config.maxRingBufferSize) {
      state.turns.shift();
    }

    state.turns.push(turn);
    state.lastActivityAt = nowMs;
    return { ...turn };
  }

  /**
   * Returns a defensive deep copy of all turns for the specified session in FIFO order.
   * Never leaks turns from other sessions; returns [] if session expired or absent.
   */
  getTurns(sessionId?: string, nowMs: number = Date.now()): SessionContextEntry[] {
    const state = this._getActiveSession(sessionId, nowMs);
    if (!state) return [];
    return state.turns.map((t) => ({
      ...t,
      topics: t.topics ? [...t.topics] : undefined,
    }));
  }

  /**
   * Clears turns for a specific session (or all sessions if clearAll is true).
   */
  clearSession(sessionId?: string): void {
    if (sessionId === undefined) {
      this._sessions.delete(DEFAULT_SESSION_ID);
      return;
    }
    this._sessions.delete(this._normalizeSessionId(sessionId));
  }

  /**
   * Clears every partitioned session buffer from memory.
   */
  clearAllSessions(): void {
    this._sessions.clear();
  }

  getTurnCount(sessionId?: string, nowMs: number = Date.now()): number {
    const state = this._getActiveSession(sessionId, nowMs);
    return state ? state.turns.length : 0;
  }

  getLastTurn(sessionId?: string, nowMs: number = Date.now()): SessionContextEntry | undefined {
    const state = this._getActiveSession(sessionId, nowMs);
    if (!state || state.turns.length === 0) return undefined;
    const last = state.turns[state.turns.length - 1];
    return {
      ...last,
      topics: last.topics ? [...last.topics] : undefined,
    };
  }

  listActiveSessionIds(nowMs: number = Date.now()): string[] {
    this.pruneExpiredSessions(nowMs);
    return Array.from(this._sessions.keys());
  }

  // ── Phase 14.2: Strict RAM-Only Temporary Learning ────────────────────────

  /**
   * Adds an ephemeral session-only learned rule/preference strictly in RAM.
   * NEVER writes to disk, GoverningMemoryGate, MemoryStore, or KnowledgeGraph.
   * Enforces Emergency Stop, Security Lockdown, session/owner binding, size bounds,
   * DLP secret rejection, and prompt-injection rejection.
   */
  addTemporaryLearning(
    input: {
      sessionId?: string;
      ownerId?: string;
      key?: string;
      category?: string;
      content: string;
      ttlMs?: number;
      sourceUtterance?: string;
    },
    nowMs: number = Date.now(),
  ): TemporaryLearningEntry {
    const sid = this._normalizeSessionId(input.sessionId);
    const owner = this._normalizeOwnerId(input.ownerId);

    if (emergencyStopCoordinator.isActive()) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: { identityId: owner, role: "standard", ipAddress: "127.0.0.1", sessionId: sid },
        target: { resource: "session_temporary_learning" },
        decision: "BLOCK",
        reason: "EMERGENCY_STOP_ACTIVE: Temporary session learning blocked.",
        riskLevel: "HIGH",
      });
      throw new Error("EMERGENCY_STOP_ACTIVE: Temporary learning is blocked during Emergency Stop.");
    }

    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: { identityId: owner, role: "standard", ipAddress: "127.0.0.1", sessionId: sid },
        target: { resource: "session_temporary_learning" },
        decision: "BLOCK",
        reason: "SECURITY_LOCKDOWN_ACTIVE: Temporary session learning blocked.",
        riskLevel: "HIGH",
      });
      throw new Error("SECURITY_LOCKDOWN_ACTIVE: Temporary learning is blocked during Security Lockdown.");
    }

    this.pruneExpiredSessions(nowMs);

    const content = typeof input.content === "string" ? input.content.trim() : "";
    if (!content) {
      throw new Error("VALIDATION_ERROR: Temporary learning content cannot be empty.");
    }
    if (content.length > this._config.maxTemporaryLearningContentChars) {
      throw new Error(
        `TEMPORARY_LEARNING_TOO_LARGE: Content exceeds max ${this._config.maxTemporaryLearningContentChars} characters.`,
      );
    }

    const key = typeof input.key === "string" && input.key.trim()
      ? input.key.trim().slice(0, 120)
      : `temp.rule_${crypto.createHash("sha256").update(content.toLowerCase()).digest("hex").slice(0, 12)}`;
    const category = typeof input.category === "string" && input.category.trim()
      ? input.category.trim().slice(0, 64)
      : "temporary_rule";
    const sourceUtterance = typeof input.sourceUtterance === "string" ? input.sourceUtterance.trim() : undefined;

    // Mandatory DLP secret/credential rejection (no plaintext content logged)
    const hasGeminiKey =
      /AIza[0-9A-Za-z\-_]{20,}/.test(content) ||
      (sourceUtterance ? /AIza[0-9A-Za-z\-_]{20,}/.test(sourceUtterance) : false);
    const hasDlpViolation =
      hasGeminiKey ||
      !isDlpClean(content) ||
      !isDlpClean(key) ||
      outputDataFirewall.sanitizeResult(content, { toolName: "TemporaryLearningDlpCheck" }).redactedCount > 0 ||
      (sourceUtterance
        ? !isDlpClean(sourceUtterance) ||
          outputDataFirewall.sanitizeResult(sourceUtterance, { toolName: "TemporaryLearningDlpCheck" }).redactedCount > 0
        : false);

    if (hasDlpViolation) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: { identityId: owner, role: "standard", ipAddress: "127.0.0.1", sessionId: sid },
        target: { resource: "session_temporary_learning" },
        decision: "BLOCK",
        reason: "DLP_SECRET_REJECTED: Sensitive secret pattern rejected from temporary learning.",
        riskLevel: "HIGH",
      });
      throw new Error("DLP_SECRET_REJECTED: Secrets or credentials cannot be stored in temporary session learning.");
    }

    // Mandatory prompt-injection and delimiter-spoofing rejection
    const contentInj = contentSanitizer.scanForPromptInjection(content, {
      source: "temporary_session_learning",
      identifier: sid,
    });
    const srcInj = sourceUtterance
      ? contentSanitizer.scanForPromptInjection(sourceUtterance, {
          source: "temporary_session_learning_source",
          identifier: sid,
        })
      : { hasInjectionAttempt: false };
    if (
      contentInj.hasInjectionAttempt ||
      srcInj.hasInjectionAttempt ||
      EMBEDDED_UNTRUSTED_DELIMITER_RE.test(content) ||
      (sourceUtterance ? EMBEDDED_UNTRUSTED_DELIMITER_RE.test(sourceUtterance) : false)
    ) {
      securityAuditLogger.logEvent({
        eventType: "PROMPT_INJECTION_DETECTED",
        actor: { identityId: owner, role: "standard", ipAddress: "127.0.0.1", sessionId: sid },
        target: { resource: "session_temporary_learning" },
        decision: "BLOCK",
        reason: "PROMPT_INJECTION_BLOCKED: Prompt-injection pattern rejected from temporary learning.",
        riskLevel: "HIGH",
      });
      throw new Error("PROMPT_INJECTION_BLOCKED: Temporary learning contains unsafe prompt-injection patterns.");
    }

    let state = this._getActiveSession(sid, nowMs);
    if (!state) {
      state = {
        ownerId: owner,
        turns: [],
        temporaryLearnings: [],
        lastActivityAt: nowMs,
      };
      this._sessions.set(sid, state);
    } else if (!state.ownerId) {
      // Allow binding only if no non-default items exist from another owner
      const existingOtherOwner = state.temporaryLearnings.some((t) => t.ownerId !== owner);
      if (existingOtherOwner) {
        throw new Error("UNAUTHORIZED_SESSION: Session is already bound to another owner.");
      }
      state.ownerId = owner;
    } else if (state.ownerId !== owner) {
      throw new Error("UNAUTHORIZED_SESSION: Cross-owner write to session temporary learning is forbidden.");
    }

    state.temporaryLearnings = state.temporaryLearnings.filter((item) => item.expiresAtMs > nowMs);

    const requestedTtl = typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs)
      ? input.ttlMs
      : this._config.sessionTimeoutMs;
    const boundedTtlMs = Math.max(1000, Math.min(requestedTtl, this._config.maxTemporaryLearningTtlMs));
    const expiresAtMs = nowMs + boundedTtlMs;

    const entry: TemporaryLearningEntry = {
      id: `tmp_${crypto.randomUUID()}`,
      sessionId: sid,
      ownerId: owner,
      key,
      category,
      content,
      ttlMs: boundedTtlMs,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      ...(sourceUtterance ? { sourceUtterance: sourceUtterance.slice(0, this._config.maxTemporaryLearningContentChars) } : {}),
    };

    const existingIdx = state.temporaryLearnings.findIndex(
      (t) => t.ownerId === owner && t.key === key,
    );
    if (existingIdx >= 0) {
      state.temporaryLearnings[existingIdx] = entry;
    } else {
      while (state.temporaryLearnings.length >= this._config.maxTemporaryLearningItems) {
        state.temporaryLearnings.shift();
      }
      state.temporaryLearnings.push(entry);
    }

    state.lastActivityAt = nowMs;
    return { ...entry };
  }

  /**
   * Retrieves active (non-expired) RAM-only temporary learnings strictly scoped
   * to the authenticated sessionId and ownerId. Never falls back across owners or sessions.
   */
  getTemporaryLearnings(
    sessionId?: string,
    ownerId?: string,
    nowMs: number = Date.now(),
  ): TemporaryLearningEntry[] {
    const state = this._getActiveSession(sessionId, nowMs);
    if (!state) return [];

    state.temporaryLearnings = state.temporaryLearnings.filter((item) => item.expiresAtMs > nowMs);
    const targetOwner = this._normalizeOwnerId(ownerId);

    return state.temporaryLearnings
      .filter((item) => item.ownerId === targetOwner)
      .map((item) => ({ ...item }));
  }

  /**
   * Explicitly expires elapsed temporary learning items and timed-out sessions.
   * Returns total number of expired temporary learning entries removed.
   */
  expireTemporaryLearnings(nowMs: number = Date.now()): number {
    let removed = 0;
    for (const [sid, state] of this._sessions.entries()) {
      if (nowMs - state.lastActivityAt > this._config.sessionTimeoutMs) {
        removed += state.temporaryLearnings.length;
        state.temporaryLearnings = [];
        this._sessions.delete(sid);
        continue;
      }
      const before = state.temporaryLearnings.length;
      state.temporaryLearnings = state.temporaryLearnings.filter((item) => item.expiresAtMs > nowMs);
      removed += before - state.temporaryLearnings.length;
    }
    return removed;
  }

  /**
   * Clears temporary learnings for a specific session (optionally filtered by ownerId).
   * Safe for session-end cleanup without deleting turns unless clearSession() is called.
   */
  clearTemporaryLearnings(sessionId?: string, ownerId?: string): number {
    const sid = this._normalizeSessionId(sessionId);
    const state = this._sessions.get(sid);
    if (!state) return 0;
    const before = state.temporaryLearnings.length;
    if (ownerId && ownerId.trim()) {
      const targetOwner = ownerId.trim();
      state.temporaryLearnings = state.temporaryLearnings.filter((t) => t.ownerId !== targetOwner);
    } else {
      state.temporaryLearnings = [];
    }
    return before - state.temporaryLearnings.length;
  }
}

export const sessionContextManager = new SessionContextManager();
