/**
 * MYRAA — Centralized LLM Tool Rate Limiter & Concurrency Guard (SEC-16 Remediation)
 *
 * Enforces server-side rate limiting, burst protection, concurrency caps, and
 * rapid-retry loop detection across all LLM-backed tool invocations and API routes.
 *
 * Architecture & Security Properties:
 *   - Server-side attribution using verified identityId / deviceId / sessionId / IP.
 *   - Shared actor bucket prevents bypassing limits via alternate API endpoints.
 *   - Tiered policies: "expensive" (coding, planning, research, browser, shell) vs "standard".
 *   - Concurrency tracking with explicit acquire/release lease semantics.
 *   - Rapid-retry identical-call loop detection to halt runaway autonomous loops.
 *   - Bounded internal maps (LRU/TTL eviction) to prevent memory exhaustion DoS.
 *   - Essential security operations (emergency stop, logout, revocation, confirmation) are exempt.
 *
 * Operational Limitation:
 *   Limits are maintained in-memory for the active single-node Myraa process and do not
 *   persist across full process restarts (consistent with SEC-14 in-memory session lifecycle).
 */

import crypto from "crypto";
import { securityAuditLogger } from "./SecurityAuditLogger.ts";

export type RateLimitTier = "expensive" | "standard";

export interface RateLimitPolicyConfig {
  expensiveWindowMs: number;
  expensiveMaxPerWindow: number;
  expensiveBurstWindowMs: number;
  expensiveMaxBurst: number;
  expensiveMaxConcurrentPerActor: number;
  expensiveMaxConcurrentGlobal: number;

  standardWindowMs: number;
  standardMaxPerWindow: number;
  standardBurstWindowMs: number;
  standardMaxBurst: number;
  standardMaxConcurrentPerActor: number;
  standardMaxConcurrentGlobal: number;

  rapidRetryWindowMs: number;
  rapidRetryMaxIdentical: number;
  maxTrackedActors: number;
}

export const DEFAULT_RATE_LIMIT_POLICY: RateLimitPolicyConfig = {
  expensiveWindowMs: 60_000,
  expensiveMaxPerWindow: 25,
  expensiveBurstWindowMs: 5_000,
  expensiveMaxBurst: 15,
  expensiveMaxConcurrentPerActor: 5,
  expensiveMaxConcurrentGlobal: 15,

  standardWindowMs: 60_000,
  standardMaxPerWindow: 60,
  standardBurstWindowMs: 5_000,
  standardMaxBurst: 25,
  standardMaxConcurrentPerActor: 10,
  standardMaxConcurrentGlobal: 30,

  rapidRetryWindowMs: 10_000,
  rapidRetryMaxIdentical: 8,
  maxTrackedActors: 5_000,
};

/**
 * Tools classified as high-cost / expensive LLM or system operations.
 */
export const EXPENSIVE_TOOL_NAMES = new Set<string>([
  // Actual LIVE_TOOLS names (aligned with GeminiSessionFactory.ts)
  "runShellCommand",
  "createFile",
  "modifyFile",
  "deleteFile",
  "renameFile",
  "moveFile",
  "createPythonFile",
  "writeCodeFile",
  "createProjectFolder",
  "runPythonScript",
  "executePowerAction",
  "enableAutoStart",
  "disableAutoStart",
  "desktopBrowserOpen",
  "desktopBrowserNavigate",
  "desktopBrowserSearch",
  "desktopBrowserClick",
  "desktopBrowserType",
  "desktopBrowserFillForm",
  "researchWeb",
  "fetchOfficialDocs",
  "readUrl",
  "ingestKnowledge",
  "planTask",
  "executeTaskPlan",
  "analyzeProject",
  "searchProjectCode",
  "takeScreenshot",
  "saveScreenshot",
  "analyzeScreenshot",
  "readScreen",
  "captureScreenContext",
  "analyzeVisualCode",
  "extractDocumentContent",
  "loadStudyDocument",
  "researchStudyTopic",
  "generatePersonalizedStudyPlan",
  // Legacy / internal operation aliases retained for route & unit compatibility
  "executeCommand",
  "writeFile",
  "editFile",
  "browserNavigate",
  "browserClick",
  "browserType",
  "browserExtract",
  "webSearch",
  "researchQuery",
  "autonomousCoding",
  "planAndExecute",
  "analyzeCode",
  "analyzeDocument",
  "captureScreen",
  "controlApplication",
]);

/**
 * Essential security & lifecycle operations that MUST NEVER be blocked by rate limiting.
 */
export const EXEMPT_SECURITY_OPERATIONS = new Set<string>([
  "triggerEmergencyStop",
  "resetEmergencyStop",
  "getEmergencyStopStatus",
  "confirmCheckpoint",
]);

export interface RateLimitAcquireRequest {
  /** Server-verified actor identity (e.g. identityId, deviceId, or IP fallback). */
  actorKey: string;
  /** Optional server-verified session ID for secondary tracking. */
  sessionId?: string;
  /** Tool name or HTTP route operation identifier. */
  operation: string;
  /** Policy tier ("expensive" or "standard"). If omitted, inferred from operation. */
  tier?: RateLimitTier;
  /** Optional arguments/payload for rapid-retry loop detection. */
  args?: unknown;
  /** Client IP for audit logging. */
  ipAddress?: string;
}

export interface RateLimitLease {
  leaseId: string;
  actorKey: string;
  tier: RateLimitTier;
  operation: string;
  released: boolean;
}

export type RateLimitDenialCode =
  | "RATE_LIMIT_EXCEEDED"
  | "BURST_LIMIT_EXCEEDED"
  | "CONCURRENCY_LIMIT_EXCEEDED"
  | "RAPID_RETRY_BLOCKED";

export interface RateLimitResult {
  allowed: boolean;
  lease?: RateLimitLease;
  code?: RateLimitDenialCode;
  reason?: string;
  retryAfterSeconds?: number;
  limit?: number;
  remaining?: number;
}

interface ActorBucket {
  expensiveTimestamps: number[];
  standardTimestamps: number[];
  expensiveConcurrent: number;
  standardConcurrent: number;
  recentFingerprints: Map<string, number[]>;
  lastSeenAt: number;
}

export class LlmToolRateLimiter {
  private _config: RateLimitPolicyConfig = { ...DEFAULT_RATE_LIMIT_POLICY };
  private _actors = new Map<string, ActorBucket>();
  private _globalExpensiveConcurrent = 0;
  private _globalStandardConcurrent = 0;
  private _activeLeases = new Map<string, RateLimitLease>();

  /**
   * Determine tier for a given tool or operation name.
   */
  resolveTier(operation: string, explicitTier?: RateLimitTier): RateLimitTier {
    if (explicitTier) return explicitTier;
    if (EXPENSIVE_TOOL_NAMES.has(operation)) return "expensive";
    return "standard";
  }

  /**
   * Override policy settings for deterministic unit/integration testing.
   */
  configureForTesting(overrides: Partial<RateLimitPolicyConfig>): void {
    this._config = { ...DEFAULT_RATE_LIMIT_POLICY, ...overrides };
  }

  /**
   * Reset all rate-limit counters, leases, and restore default policy.
   */
  resetForTesting(): void {
    this._config = { ...DEFAULT_RATE_LIMIT_POLICY };
    this._actors.clear();
    this._activeLeases.clear();
    this._globalExpensiveConcurrent = 0;
    this._globalStandardConcurrent = 0;
  }

  /**
   * Get current concurrency & tracked actor metrics (for diagnostics/tests).
   */
  getStats(): {
    trackedActors: number;
    globalExpensiveConcurrent: number;
    globalStandardConcurrent: number;
    activeLeases: number;
  } {
    return {
      trackedActors: this._actors.size,
      globalExpensiveConcurrent: this._globalExpensiveConcurrent,
      globalStandardConcurrent: this._globalStandardConcurrent,
      activeLeases: this._activeLeases.size,
    };
  }

  private _getOrCreateActor(actorKey: string, now: number): ActorBucket {
    let bucket = this._actors.get(actorKey);
    if (!bucket) {
      // Bound map growth to prevent memory exhaustion DoS
      if (this._actors.size >= this._config.maxTrackedActors) {
        this._evictOldestActor(now);
      }
      bucket = {
        expensiveTimestamps: [],
        standardTimestamps: [],
        expensiveConcurrent: 0,
        standardConcurrent: 0,
        recentFingerprints: new Map(),
        lastSeenAt: now,
      };
      this._actors.set(actorKey, bucket);
    }
    bucket.lastSeenAt = now;
    return bucket;
  }

  private _evictOldestActor(now: number): void {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [key, bucket] of this._actors.entries()) {
      // Do not evict actors with active in-flight concurrency
      if (bucket.expensiveConcurrent > 0 || bucket.standardConcurrent > 0) continue;
      if (bucket.lastSeenAt < oldestTime) {
        oldestTime = bucket.lastSeenAt;
        oldestKey = key;
      }
    }
    if (oldestKey) {
      this._actors.delete(oldestKey);
    } else {
      // Fallback: delete first idle or expired entry if all were recent
      const firstKey = this._actors.keys().next().value;
      if (firstKey && now > 0) {
        this._actors.delete(firstKey);
      }
    }
  }

  private _computeFingerprint(operation: string, args: unknown): string {
    let serialized = "";
    try {
      serialized = args !== undefined ? JSON.stringify(args) : "";
    } catch {
      serialized = String(args);
    }
    return crypto
      .createHash("sha256")
      .update(`${operation}:${serialized}`)
      .digest("hex")
      .slice(0, 16);
  }

  private _auditViolation(
    req: RateLimitAcquireRequest,
    code: RateLimitDenialCode,
    reason: string,
    tier: RateLimitTier,
  ): void {
    try {
      securityAuditLogger.logEvent({
        eventType: "RATE_LIMIT_EXCEEDED",
        riskLevel: "MEDIUM",
        actor: {
          identityId: req.actorKey,
          role: "standard",
          ipAddress: req.ipAddress || "unknown",
          sessionId: req.sessionId,
        },
        target: {
          toolName: req.operation,
        },
        decision: "BLOCK",
        reason,
        metadata: { code, tier },
      });
    } catch {
      // Non-fatal: audit logging must never crash rate limiter
    }
  }

  /**
   * Attempt to acquire a rate-limit and concurrency lease for an operation.
   * Callers MUST call `release(result.lease)` in a `finally` block if `result.allowed === true`.
   */
  acquire(req: RateLimitAcquireRequest, nowOverride?: number): RateLimitResult {
    if (EXEMPT_SECURITY_OPERATIONS.has(req.operation)) {
      return {
        allowed: true,
        lease: {
          leaseId: `exempt_${crypto.randomUUID()}`,
          actorKey: req.actorKey,
          tier: "standard",
          operation: req.operation,
          released: true,
        },
      };
    }

    const now = nowOverride ?? Date.now();
    const actorKey = (req.actorKey || "anonymous").trim() || "anonymous";
    const tier = this.resolveTier(req.operation, req.tier);
    const bucket = this._getOrCreateActor(actorKey, now);

    const windowMs =
      tier === "expensive" ? this._config.expensiveWindowMs : this._config.standardWindowMs;
    const maxPerWindow =
      tier === "expensive" ? this._config.expensiveMaxPerWindow : this._config.standardMaxPerWindow;
    const burstWindowMs =
      tier === "expensive" ? this._config.expensiveBurstWindowMs : this._config.standardBurstWindowMs;
    const maxBurst =
      tier === "expensive" ? this._config.expensiveMaxBurst : this._config.standardMaxBurst;
    const maxConcurrentActor =
      tier === "expensive"
        ? this._config.expensiveMaxConcurrentPerActor
        : this._config.standardMaxConcurrentPerActor;
    const maxConcurrentGlobal =
      tier === "expensive"
        ? this._config.expensiveMaxConcurrentGlobal
        : this._config.standardMaxConcurrentGlobal;

    // 1. Concurrency checks (Global & Per-Actor)
    const currentGlobal =
      tier === "expensive" ? this._globalExpensiveConcurrent : this._globalStandardConcurrent;
    if (currentGlobal >= maxConcurrentGlobal) {
      const reason = `CONCURRENCY_LIMIT_EXCEEDED: Global concurrent ${tier} limit (${maxConcurrentGlobal}) reached.`;
      this._auditViolation(req, "CONCURRENCY_LIMIT_EXCEEDED", reason, tier);
      return {
        allowed: false,
        code: "CONCURRENCY_LIMIT_EXCEEDED",
        reason,
        retryAfterSeconds: 2,
        limit: maxConcurrentGlobal,
        remaining: 0,
      };
    }

    const currentActorConcurrent =
      tier === "expensive" ? bucket.expensiveConcurrent : bucket.standardConcurrent;
    if (currentActorConcurrent >= maxConcurrentActor) {
      const reason = `CONCURRENCY_LIMIT_EXCEEDED: Too many concurrent ${tier} operations (${maxConcurrentActor}) for actor.`;
      this._auditViolation(req, "CONCURRENCY_LIMIT_EXCEEDED", reason, tier);
      return {
        allowed: false,
        code: "CONCURRENCY_LIMIT_EXCEEDED",
        reason,
        retryAfterSeconds: 2,
        limit: maxConcurrentActor,
        remaining: 0,
      };
    }

    // 2. Rapid-retry identical loop detection
    const fp = this._computeFingerprint(req.operation, req.args);
    const prevFpTimes = (bucket.recentFingerprints.get(fp) || []).filter(
      (t) => now - t < this._config.rapidRetryWindowMs,
    );
    if (prevFpTimes.length >= this._config.rapidRetryMaxIdentical) {
      const oldest = prevFpTimes[0];
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((this._config.rapidRetryWindowMs - (now - oldest)) / 1000),
      );
      const reason = `RAPID_RETRY_BLOCKED: Identical operation '${req.operation}' retried too rapidly (${prevFpTimes.length} times in ${Math.round(this._config.rapidRetryWindowMs / 1000)}s).`;
      this._auditViolation(req, "RAPID_RETRY_BLOCKED", reason, tier);
      return {
        allowed: false,
        code: "RAPID_RETRY_BLOCKED",
        reason,
        retryAfterSeconds,
        limit: this._config.rapidRetryMaxIdentical,
        remaining: 0,
      };
    }

    // 3. Prune sliding window timestamps
    const timestamps =
      tier === "expensive" ? bucket.expensiveTimestamps : bucket.standardTimestamps;
    const validWindow = timestamps.filter((t) => now - t < windowMs);
    if (tier === "expensive") {
      bucket.expensiveTimestamps = validWindow;
    } else {
      bucket.standardTimestamps = validWindow;
    }

    // 4. Check burst limit
    const burstCount = validWindow.filter((t) => now - t < burstWindowMs).length;
    if (burstCount >= maxBurst) {
      const oldestBurst = validWindow.find((t) => now - t < burstWindowMs) ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((burstWindowMs - (now - oldestBurst)) / 1000),
      );
      const reason = `BURST_LIMIT_EXCEEDED: Burst limit (${maxBurst} per ${Math.round(burstWindowMs / 1000)}s) exceeded for ${tier} operations.`;
      this._auditViolation(req, "BURST_LIMIT_EXCEEDED", reason, tier);
      return {
        allowed: false,
        code: "BURST_LIMIT_EXCEEDED",
        reason,
        retryAfterSeconds,
        limit: maxBurst,
        remaining: 0,
      };
    }

    // 5. Check sliding window rate limit
    if (validWindow.length >= maxPerWindow) {
      const oldest = validWindow[0];
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((windowMs - (now - oldest)) / 1000),
      );
      const reason = `RATE_LIMIT_EXCEEDED: Rate limit (${maxPerWindow} per ${Math.round(windowMs / 1000)}s) exceeded for ${tier} operations.`;
      this._auditViolation(req, "RATE_LIMIT_EXCEEDED", reason, tier);
      return {
        allowed: false,
        code: "RATE_LIMIT_EXCEEDED",
        reason,
        retryAfterSeconds,
        limit: maxPerWindow,
        remaining: 0,
      };
    }

    // 6. Admit & issue lease
    validWindow.push(now);
    prevFpTimes.push(now);
    // Keep fingerprint map bounded per actor
    if (bucket.recentFingerprints.size > 64 && !bucket.recentFingerprints.has(fp)) {
      const firstFp = bucket.recentFingerprints.keys().next().value;
      if (firstFp) bucket.recentFingerprints.delete(firstFp);
    }
    bucket.recentFingerprints.set(fp, prevFpTimes);

    if (tier === "expensive") {
      bucket.expensiveConcurrent += 1;
      this._globalExpensiveConcurrent += 1;
    } else {
      bucket.standardConcurrent += 1;
      this._globalStandardConcurrent += 1;
    }

    const lease: RateLimitLease = {
      leaseId: crypto.randomUUID(),
      actorKey,
      tier,
      operation: req.operation,
      released: false,
    };
    this._activeLeases.set(lease.leaseId, lease);

    return {
      allowed: true,
      lease,
      limit: maxPerWindow,
      remaining: Math.max(0, maxPerWindow - validWindow.length),
    };
  }

  /**
   * Release a previously acquired concurrency lease. Safe to call multiple times (idempotent).
   */
  release(lease?: RateLimitLease): void {
    if (!lease || lease.released) return;
    lease.released = true;
    this._activeLeases.delete(lease.leaseId);

    const bucket = this._actors.get(lease.actorKey);
    if (lease.tier === "expensive") {
      if (bucket && bucket.expensiveConcurrent > 0) {
        bucket.expensiveConcurrent -= 1;
      }
      if (this._globalExpensiveConcurrent > 0) {
        this._globalExpensiveConcurrent -= 1;
      }
    } else {
      if (bucket && bucket.standardConcurrent > 0) {
        bucket.standardConcurrent -= 1;
      }
      if (this._globalStandardConcurrent > 0) {
        this._globalStandardConcurrent -= 1;
      }
    }
  }
}

export const llmToolRateLimiter = new LlmToolRateLimiter();
