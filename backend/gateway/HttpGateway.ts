/**
 * MYRAA — HttpGateway
 *
 * Registers all Express REST routes and returns the configured app.
 * Also owns the logging subsystem (appendLog, logJson, logCommand, logStartup, logError).
 *
 * Routes registered:
 *   GET/POST/DELETE  /api/memories
 *   GET/POST         /api/settings
 *   GET              /api/config
 *   POST             /api/config/apikey   [localhost-only]
 *   DELETE           /api/config/apikey   [localhost-only]
 *   GET              /api/agent-health
 *   GET              /api/logs/:file      [localhost-only]
 *   GET              /api/proxy
 *   GET              /api/web-proxy
 *   GET              /api/youtube-search
 *
 * Static/Vite middleware is NOT mounted here — that stays in server.ts so the
 * gateway remains testable without a vite dependency.
 */

import express from "express";
import path from "path";
import * as fs from "fs";
import { Memory } from "../memory/MemoryTypes.ts";
import {
  loadMemories,
  saveMemories,
} from "../server_memory.ts";
import {
  DATA_DIR,
  dataFile,
  resolveApiKeyWithMetadata,
  classifyCredential,
  hasGeminiApiKey,
  setGeminiApiKey,
  clearGeminiApiKey,
} from "../server_paths.ts";
import { GoogleGenAI } from "@google/genai";
import {
  assertWithinWorkspace,
  isPathWithinWorkspace,
  isPathWithinSafeRoots,
  grantLocationAccess,
  revokeLocationAccess,
  listLocationGrants,
  requireLocalhost,
  sanitizeError,
  safeSsrfFetch,
} from "../security/PermissionManager.ts";
import { llmToolRateLimiter } from "../security/LlmToolRateLimiter.ts";
import { dataProtectionService } from "../security/DataProtectionService.ts";
import type { IdentityRole } from "../security/SecurityTypes.ts";
import {
  DESKTOP_AGENT_URL,
  callDesktopAgent,
} from "../tasks/TaskManager.ts";
import {
  boundedLogStore,
  deepSanitizeDiagnostic,
  sanitizeDiagnosticString,
  runtimeHealthMonitor,
  runtimeMetrics,
  correlationTracer,
} from "../diagnostics/RuntimeObservability.ts";

// ---------------------------------------------------------------------------
// Logging subsystem (Backed by RuntimeObservability with deep redaction & rotation)
// ---------------------------------------------------------------------------
const LOGS_DIR = boundedLogStore.getLogsDir();

export function appendLog(fileName: string, message: string): void {
  try {
    boundedLogStore.appendPlainText(fileName, message);
  } catch {
    /* logging is best-effort */
  }
}

export const logCommand = (m: string) => appendLog("commands.log", m);
export const logStartup = (m: string) => appendLog("startup.log", m);
export const logError = (m: string) => appendLog("errors.log", m);

/**
 * Structured JSON log entry (NDJSON). Written to logs/app.log.json with deep recursive redaction and log rotation.
 */
export function logJson(
  level: "info" | "warn" | "error",
  event: string,
  data: Record<string, unknown> = {},
): void {
  try {
    if (event === "gemini_live_connected") {
      runtimeMetrics.incrementCounter("gemini_live_connections_total");
    } else if (event === "gemini_live_error") {
      runtimeMetrics.incrementCounter("gemini_live_errors_total");
    } else if (event === "gemini_live_goaway") {
      runtimeMetrics.incrementCounter("gemini_live_reconnects_total");
    } else if (event === "tool_execute") {
      runtimeMetrics.incrementCounter("task_executed_total");
    } else if (event === "tool_error" || event === "tool_unreachable") {
      runtimeMetrics.incrementCounter("desktop_agent_rpc_errors_total");
    }

    boundedLogStore.recordEvent({
      timestamp: new Date().toISOString(),
      severity: level,
      module: (data.module as string) || (event.startsWith("gemini_") ? "gemini_live" : event.startsWith("tool_") ? "tasks" : "gateway"),
      event,
      correlationId: (data.correlationId as string) || (data.auditCorrelationId as string),
      sessionId: data.sessionId as string,
      durationMs: typeof data.durationMs === "number" ? data.durationMs : undefined,
      outcome: (data.outcome as string) || (data.ok === true ? "success" : data.ok === false ? "failure" : undefined),
      errorCategory: (data.errorCategory as string) || (data.error ? "runtime_error" : undefined),
      metadata: data,
    });
  } catch {
    /* logging is best-effort */
  }
}

// ---------------------------------------------------------------------------
import {
  atomicWriteTextSync,
  decryptFieldValue,
  encryptFieldValue,
} from "../security/EncryptedJsonStore.ts";
// ---------------------------------------------------------------------------
const SETTINGS_FILE = dataFile("settings.json");

const SENSITIVE_SETTINGS_KEYS = new Set([
  "desktoppasscode",
  "apikey",
  "api_key",
  "geminiapikey",
  "token",
  "authtoken",
  "accesstoken",
  "refreshtoken",
  "secret",
  "password",
  "privatekey",
  "authorization",
  "credentials",
]);

export function isSensitiveSettingsKey(key: string): boolean {
  const lower = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return (
    lower.includes("token") ||
    lower.includes("passcode") ||
    lower.includes("secret") ||
    lower.includes("password") ||
    lower.includes("apikey") ||
    lower.includes("credential") ||
    lower.includes("privatekey") ||
    lower === "authorization" ||
    lower === "auth" ||
    SENSITIVE_SETTINGS_KEYS.has(lower)
  );
}

export function redactSensitiveSettings(settings: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!settings || typeof settings !== "object") return {};
  const result: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(settings)) {
    if (isSensitiveSettingsKey(key)) {
      continue;
    }

    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      result[key] = redactSensitiveSettings(val as Record<string, unknown>);
    } else {
      result[key] = val;
    }
  }

  // Non-sensitive indicator: whether a non-default secure desktop passcode is configured
  const rawStoredPasscode = typeof settings.desktopPasscode === "string" ? settings.desktopPasscode.trim() : "";
  let rawPasscode = rawStoredPasscode;
  if (rawStoredPasscode) {
    try {
      rawPasscode = decryptFieldValue(rawStoredPasscode, "settings_sensitive").value.trim();
    } catch {
      rawPasscode = "";
    }
  }
  const isConfigured = Boolean(
    rawPasscode.length > 0 &&
      rawPasscode.toLowerCase() !== "mummy ka beta" &&
      rawPasscode.toLowerCase() !== "मम्मी का बेटा"
  );
  result.isPasscodeConfigured = isConfigured;

  return result;
}

function loadSettingsFile(): Record<string, unknown> {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
    }
  } catch {
    /* corrupt file — return defaults */
  }
  return {};
}

function saveSettingsFile(data: Record<string, unknown>): void {
  const sanitizedForDisk: Record<string, unknown> = { ...data };
  if (typeof sanitizedForDisk.desktopPasscode === "string" && sanitizedForDisk.desktopPasscode.trim()) {
    sanitizedForDisk.desktopPasscode = encryptFieldValue(
      sanitizedForDisk.desktopPasscode.trim(),
      "settings_sensitive",
    );
  }
  atomicWriteTextSync(SETTINGS_FILE, JSON.stringify(sanitizedForDisk, null, 2));
}

// ---------------------------------------------------------------------------
// RFC 6454 / WHATWG Canonical Origin Normalization
// Strictly normalizes scheme, hostname, and port tuple (strips default ports)
// ---------------------------------------------------------------------------
export function normalizeOrigin(val: string | undefined | null): string | null {
  if (!val || typeof val !== "string") return null;
  try {
    const u = new URL(val.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Step-up challenge ownership registry (FINDING-AUD-03)
// Maps challengeId -> owning operator sessionId to block cross-session verification.
// ---------------------------------------------------------------------------
const _stepUpChallengeOwners = new Map<string, { sessionId: string; expiresAt: number }>();

export function registerStepUpChallengeOwner(
  challengeId: string,
  sessionId: string,
  expiresAtMs: number = Date.now() + 10 * 60 * 1000,
): void {
  if (_stepUpChallengeOwners.size > 1000) {
    const now = Date.now();
    for (const [k, v] of _stepUpChallengeOwners.entries()) {
      if (v.expiresAt < now) _stepUpChallengeOwners.delete(k);
    }
  }
  _stepUpChallengeOwners.set(challengeId, { sessionId, expiresAt: expiresAtMs });
}

const SENSITIVE_MEMORY_CATEGORIES = new Set(["identity", "credentials", "behavior"]);
const READ_ONLY_ROLES = new Set(["guest", "read_only"]);

interface AuthenticatedHttpContext {
  identityId: string;
  ownerId?: string;
  role: string;
  sessionId?: string;
  deviceId?: string;
  ipAddress: string;
  isLocal: boolean;
  isStepUpAuthenticated: boolean;
  authType: "operator" | "remote_device";
}

function getClientIp(req: any): { ip: string; isLocal: boolean } {
  const forwardedIp = req.headers?.["x-forwarded-for"];
  const ip = forwardedIp
    ? String(forwardedIp).split(",")[0].trim()
    : req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || "127.0.0.1";
  const isLocal =
    !forwardedIp &&
    (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" || ip === "localhost");
  return { ip, isLocal };
}

/**
 * SEC-11 Remediation: Parse cookies safely from incoming request headers.
 */
function parseCookies(req: any): Record<string, string> {
  const cookieHeader = req?.headers?.["cookie"] || req?.headers?.["Cookie"];
  if (!cookieHeader || typeof cookieHeader !== "string") return {};
  const cookies: Record<string, string> = {};
  cookieHeader.split(";").forEach((pair) => {
    const idx = pair.indexOf("=");
    if (idx !== -1) {
      const key = pair.slice(0, idx).trim();
      const val = pair.slice(idx + 1).trim();
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  });
  return cookies;
}

/**
 * SEC-11 Remediation: Set scoped, HttpOnly, SameSite=Strict cookies for authentication credentials.
 */
function setAuthCookies(
  res: any,
  tokens: { accessToken?: string; refreshToken?: string; token?: string }
): void {
  const isProd = process.env.NODE_ENV === "production";
  const cookiesToSet: string[] = [];

  const addCookie = (name: string, val: string, maxAgeSec: number) => {
    let cookieStr = `${name}=${encodeURIComponent(val)}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Strict`;
    if (isProd) {
      cookieStr += "; Secure";
    }
    cookiesToSet.push(cookieStr);
    if (typeof res.cookie === "function") {
      try {
        res.cookie(name, val, {
          httpOnly: true,
          secure: isProd,
          sameSite: "strict",
          path: "/",
          maxAge: maxAgeSec * 1000,
        });
      } catch {}
    }
  };

  if (tokens.accessToken) {
    addCookie("myraa_access_token", tokens.accessToken, 15 * 60);
  }
  if (tokens.refreshToken) {
    addCookie("myraa_refresh_token", tokens.refreshToken, 7 * 24 * 60 * 60);
  }
  if (tokens.token) {
    addCookie("myraa_device_token", tokens.token, 30 * 24 * 60 * 60);
  }

  try {
    const existing = res.getHeader ? res.getHeader("Set-Cookie") : res.headers?.["set-cookie"];
    let existingList: string[] = [];
    if (Array.isArray(existing)) {
      existingList = existing.map(String);
    } else if (typeof existing === "string") {
      existingList = [existing];
    }
    const names = ["myraa_access_token", "myraa_refresh_token", "myraa_device_token"];
    const filtered = existingList.filter((c) => !names.some((n) => c.startsWith(`${n}=`)));
    const combined = [...filtered, ...cookiesToSet];
    if (typeof res.setHeader === "function") {
      res.setHeader("Set-Cookie", combined);
    }
  } catch {}
}

/**
 * SEC-11 Remediation: Clear authentication cookies on logout or revocation.
 */
function clearAuthCookies(res: any): void {
  const isProd = process.env.NODE_ENV === "production";
  const cookiesToClear: string[] = [];
  const clearCookieItem = (name: string) => {
    let cookieStr = `${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict`;
    if (isProd) cookieStr += "; Secure";
    cookiesToClear.push(cookieStr);
    if (typeof res.clearCookie === "function") {
      try {
        res.clearCookie(name, { path: "/", httpOnly: true, sameSite: "strict", secure: isProd });
      } catch {}
    }
  };

  clearCookieItem("myraa_access_token");
  clearCookieItem("myraa_refresh_token");
  clearCookieItem("myraa_device_token");

  try {
    const existing = res.getHeader ? res.getHeader("Set-Cookie") : res.headers?.["set-cookie"];
    let existingList: string[] = [];
    if (Array.isArray(existing)) {
      existingList = existing.map(String);
    } else if (typeof existing === "string") {
      existingList = [existing];
    }
    const names = ["myraa_access_token", "myraa_refresh_token", "myraa_device_token"];
    const filtered = existingList.filter((c) => !names.some((n) => c.startsWith(`${n}=`)));
    const combined = [...filtered, ...cookiesToClear];
    if (typeof res.setHeader === "function") {
      res.setHeader("Set-Cookie", combined);
    }
  } catch {}
}

/**
 * SEC-11 Remediation: Enforce strict CSRF protection on mutating cookie-authenticated requests.
 */
function validateCsrfProtection(req: any, res: any): boolean {
  const method = String(req.method || "").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return true;
  }

  const secFetchSite = req.headers?.["sec-fetch-site"];
  if (secFetchSite && secFetchSite === "cross-site") {
    res.status(403).json({ error: "CSRF_CROSS_SITE_FORBIDDEN: Cross-site requests with cookies are blocked." });
    return false;
  }

  const origin = req.headers?.["origin"] || req.headers?.["referer"];
  if (origin) {
    try {
      const originUrl = new URL(origin);
      const host = req.headers?.["host"] || "";
      const hostName = host.split(":")[0];
      const originHostName = originUrl.hostname;

      const isLocalHost = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "::1";
      if (isLocalHost(hostName) && isLocalHost(originHostName)) {
        return true;
      }

      if (originHostName !== hostName) {
        const configuredOrigins = (process.env.CORS_ORIGINS || "")
          .split(",")
          .map((o) => {
            try { return new URL(o.trim()).hostname; } catch { return ""; }
          })
          .filter(Boolean);
        if (!configuredOrigins.includes(originHostName)) {
          res.status(403).json({ error: "CSRF_ORIGIN_MISMATCH: Origin does not match target host." });
          return false;
        }
      }
    } catch {
      res.status(403).json({ error: "CSRF_INVALID_ORIGIN: Malformed origin or referer header." });
      return false;
    }
  }

  return true;
}

/**
 * SEC-11: Extracts token from Authorization header or HttpOnly cookie, enforcing CSRF.
 */
function extractRequestAuth(req: any, res: any): { token: string; isCookieAuth: boolean } | null {
  const authHeader = String(req.headers?.["authorization"] || "");
  let token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
  if (token) {
    return { token, isCookieAuth: false };
  }

  const cookies = parseCookies(req);
  token = cookies["myraa_access_token"] || cookies["myraa_device_token"] || "";
  if (token) {
    if (!validateCsrfProtection(req, res)) {
      return null;
    }
    return { token, isCookieAuth: true };
  }

  return { token: "", isCookieAuth: false };
}

/**
 * Operator-only Bearer myraa_at_... session authentication middleware.
 */
async function requireOperatorSessionMiddleware(req: any, res: any, next: () => void): Promise<void> {
  const auth = extractRequestAuth(req, res);
  if (!auth) return;
  const { token } = auth;
  if (!token) {
    res.status(401).json({ error: "MISSING_OPERATOR_TOKEN: Authorization Bearer token or authenticated session cookie required." });
    return;
  }
  const { ip, isLocal } = getClientIp(req);
  const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");
  const result = identityAuthManager.validateAccessToken(token, ip);
  if (!result.valid || !result.session) {
    res.status(401).json({ error: result.error || "INVALID_OPERATOR_TOKEN: Invalid or expired session token." });
    return;
  }
  const session = result.session;
  if (session.identityId.startsWith("device:") || session.identityId.startsWith("standalone:")) {
    res.status(403).json({
      error: "FORBIDDEN_REMOTE_DEVICE_SESSION: Desktop operator session required.",
    });
    return;
  }
  const isStepUp = Boolean(
    session.isStepUpAuthenticated &&
      session.stepUpExpiresAt &&
      Date.now() < session.stepUpExpiresAt,
  );
  req.operatorSession = session;
  req.authContext = {
    identityId: session.identityId,
    role: session.role,
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    ipAddress: ip,
    isLocal,
    isStepUpAuthenticated: isStepUp,
    authType: "operator",
  } satisfies AuthenticatedHttpContext;
  next();
}

/**
 * SEC-16: Centralized server-side LLM / Tool Rate Limiting & Concurrency Middleware.
 * Derives actor identity strictly from authenticated request context or socket IP.
 */
function requireLlmRateLimit(operation: string, tier: "expensive" | "standard" = "expensive") {
  return (req: any, res: any, next: () => void): void => {
    const { ip } = getClientIp(req);
    const actorKey =
      req.authContext?.identityId ||
      req.operatorSession?.identityId ||
      req.remoteDevice?.id ||
      ip ||
      "anonymous";
    const sessionId =
      req.authContext?.sessionId ||
      req.operatorSession?.sessionId ||
      req.remoteSession?.sessionId;

    const result = llmToolRateLimiter.acquire({
      actorKey,
      sessionId,
      operation,
      tier,
      args: req.body,
      ipAddress: ip,
    });

    if (!result.allowed) {
      if (result.retryAfterSeconds) {
        res.setHeader("Retry-After", String(result.retryAfterSeconds));
      }
      res.status(429).json({
        error: result.reason || "Too many requests.",
        code: result.code || "RATE_LIMIT_EXCEEDED",
        retryAfterSeconds: result.retryAfterSeconds,
      });
      return;
    }

    let released = false;
    const cleanup = () => {
      if (!released) {
        released = true;
        llmToolRateLimiter.release(result.lease);
      }
    };
    res.on("finish", cleanup);
    res.on("close", cleanup);
    next();
  };
}

/**
 * Unified fail-closed authentication middleware (FINDING-AUD-03, SEC-08, SEC-11):
 * Accepts a valid Bearer operator session token (myraa_at_...), a valid
 * Bearer paired remote device token, OR HttpOnly authenticated session cookies.
 * Never permits unauthenticated access.
 */
async function requireAuthenticatedClient(req: any, res: any, next: () => void): Promise<void> {
  const auth = extractRequestAuth(req, res);
  if (!auth) return;
  const { token } = auth;
  const { ip, isLocal } = getClientIp(req);

  // SEC-08: Fail closed on unauthenticated access. Localhost alone is NOT proof of identity or privilege.
  // All callers (local and remote) MUST provide a valid Bearer token or HttpOnly cookie.
  if (!token) {
    res.status(401).json({ error: "UNAUTHORIZED: Valid Bearer operator or paired device token required." });
    return;
  }

  // 1. Accept ONLY local desktop operator access tokens (myraa_at_...)
  // Remote device (device:...) and standalone mobile (standalone:..., mob_..., sora_dev_...) tokens are retired.
  if (
    token.startsWith("sora_dev_") ||
    token.startsWith("mob_standalone_") ||
    token.startsWith("myraa_standalone_") ||
    token.startsWith("mob_")
  ) {
    res.status(401).json({
      error: "REMOTE_FEATURE_RETIRED: Remote device and mobile companion credentials have been retired in desktop-only mode.",
      errorCode: "REMOTE_FEATURE_RETIRED",
    });
    return;
  }

  if (token.startsWith("myraa_at_")) {
    const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");
    const opAuth = identityAuthManager.validateAccessToken(token, ip);
    if (opAuth.valid && opAuth.session) {
      const session = opAuth.session;
      const isRemoteDeviceSession =
        session.identityId.startsWith("device:") || session.identityId.startsWith("standalone:");
      if (isRemoteDeviceSession) {
        res.status(401).json({
          error: "REMOTE_FEATURE_RETIRED: Remote companion session credentials have been retired in desktop-only mode.",
          errorCode: "REMOTE_FEATURE_RETIRED",
        });
        return;
      }
      const isStepUp = Boolean(
        session.isStepUpAuthenticated &&
          session.stepUpExpiresAt &&
          Date.now() < session.stepUpExpiresAt,
      );
      req.operatorSession = session;
      req.authContext = {
        identityId: session.identityId,
        ownerId: session.identityId,
        role: session.role,
        sessionId: session.sessionId,
        deviceId: session.deviceId,
        ipAddress: ip,
        isLocal,
        isStepUpAuthenticated: isStepUp,
        authType: "operator",
      } satisfies AuthenticatedHttpContext;
      next();
      return;
    }
    res.status(401).json({ error: opAuth.error || "UNAUTHORIZED: Invalid or expired operator token." });
    return;
  }

  res.status(401).json({ error: "UNAUTHORIZED: Valid desktop operator Bearer token required." });
}

function assertWriteRoleAllowed(req: any, res: any): boolean {
  const role = String(req.authContext?.role || req.operatorSession?.role || "").toLowerCase();
  if (!role || READ_ONLY_ROLES.has(role)) {
    res.status(403).json({
      error: `FORBIDDEN_ROLE: Role '${role || "unknown"}' is not permitted to perform write mutations.`,
    });
    return false;
  }
  return true;
}

function assertNonGuestRoleAllowed(req: any, res: any): boolean {
  const role = String(req.authContext?.role || req.operatorSession?.role || "").toLowerCase();
  if (!role || role === "guest") {
    res.status(403).json({
      error: `FORBIDDEN_ROLE: Role '${role || "unknown"}' is not permitted to access this resource.`,
    });
    return false;
  }
  return true;
}

const SAFE_METADATA_FIELD_NAMES = new Set(["key", "deduplicationKey", "patternKey"]);

function sanitizeStructuredPayload<T>(
  value: T,
  firewall: {
    sanitizeResult: <U>(
      res: U,
      meta?: { toolName: string; sessionId?: string; ipAddress?: string },
    ) => { sanitized: U; redactedCount: number };
  },
  metadata?: { toolName: string; sessionId?: string; ipAddress?: string },
): T {
  const walk = (val: unknown): unknown => {
    if (typeof val === "string") {
      return firewall.sanitizeResult(val, metadata).sanitized;
    }
    if (Array.isArray(val)) {
      return val.map((item) => walk(item));
    }
    if (val !== null && typeof val === "object") {
      const obj = val as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (SAFE_METADATA_FIELD_NAMES.has(k)) {
          out[k] = walk(v);
        } else if (v !== null && typeof v === "object") {
          out[k] = walk(v);
        } else {
          out[k] = firewall.sanitizeResult({ [k]: v }, metadata).sanitized[k];
        }
      }
      return out;
    }
    return val;
  };
  return walk(value) as T;
}

async function assertSystemNotHalted(res: any, actorId: string, resource: string): Promise<boolean> {
  const { emergencyStopCoordinator } = await import("../remote/EmergencyStopCoordinator.ts");
  const { securityPolicyEngine } = await import("../security/SecurityPolicyEngine.ts");
  const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");

  if (emergencyStopCoordinator.isActive()) {
    securityAuditLogger.logEvent({
      eventType: "TOOL_BLOCKED",
      actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1" },
      target: { resource },
      decision: "BLOCK",
      reason: "EMERGENCY_STOP_ACTIVE: Operation blocked while Emergency Stop is active.",
      riskLevel: "HIGH",
    });
    res.status(503).json({ error: "EMERGENCY_STOP_ACTIVE: Operation blocked while Emergency Stop is active.", blocked: true });
    return false;
  }

  if (securityPolicyEngine.getMode() === "LOCKDOWN") {
    securityAuditLogger.logEvent({
      eventType: "TOOL_BLOCKED",
      actor: { identityId: actorId, role: "standard", ipAddress: "127.0.0.1" },
      target: { resource },
      decision: "BLOCK",
      reason: "SECURITY_LOCKDOWN_ACTIVE: Operation blocked while Security Lockdown is active.",
      riskLevel: "HIGH",
    });
    res.status(423).json({ error: "SECURITY_LOCKDOWN_ACTIVE: Operation blocked while Security Lockdown is active.", blocked: true });
    return false;
  }

  return true;
}

function filterSensitiveMemoriesForCaller<T extends { category?: string }>(
  memories: T[],
  authCtx?: AuthenticatedHttpContext,
): T[] {
  if (authCtx?.isStepUpAuthenticated) {
    return memories;
  }
  return memories.filter((m) => !SENSITIVE_MEMORY_CATEGORIES.has(String(m.category || "").toLowerCase()));
}

// ---------------------------------------------------------------------------
// Factory function — call once to get the configured Express app
// ---------------------------------------------------------------------------
export function createHttpApp(): express.Application {
  const app = express();

  // Trust first proxy hop in production (Nginx, Caddy, Cloudflare, ALB, K8s Ingress)
  if (process.env.NODE_ENV === "production") {
    app.set("trust proxy", 1);
  }

  // 10MB payload limit enforcement
  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ extended: true, limit: "10mb" }));

  // ── Environment-Aware Security Headers Middleware ─────────────────────────
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-XSS-Protection", "0");

    // Strict-Transport-Security (HSTS): applied strictly in production over HTTPS/TLS
    const isProd = process.env.NODE_ENV === "production";
    const proto = req.headers["x-forwarded-proto"] || req.protocol;
    if (isProd && (proto === "https" || proto === "wss" || (req.socket as any).encrypted)) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
  });

  // ── Observability & Response Duration Metrics ─────────────────────────────
  app.use((_req, res, next) => {
    const startMs = Date.now();
    res.on("finish", () => {
      const durationMs = Date.now() - startMs;
      runtimeMetrics.recordTiming("api_request_duration_ms", durationMs);
    });
    next();
  });

  // ── Environment-Aware CORS Middleware (FINDING-AUD-04) ───────────────────
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const isProd = process.env.NODE_ENV === "production" && process.env.SORA_LAUNCHED_BY !== "electron";

    if (origin) {
      let allowed = false;
      const isLocalOrigin = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);

      if (!isProd) {
        // Development: allow localhost and 127.0.0.1 origins
        if (isLocalOrigin) allowed = true;
      } else {
        const clientOrigin = normalizeOrigin(origin);
        if (!clientOrigin) {
          // Reject malformed or non-http(s) origins immediately
          return res.status(403).json({ error: "CORS_ORIGIN_DENIED: Origin not permitted." });
        }

        // 1. Production: strictly explicit origins from process.env.CORS_ORIGINS (comma-separated). No wildcard!
        const configuredOrigins = (process.env.CORS_ORIGINS || "")
          .split(",")
          .map((o) => normalizeOrigin(o.trim()))
          .filter((o): o is string => Boolean(o));
        if (configuredOrigins.includes(clientOrigin)) {
          allowed = true;
        }

        // 2. Canonical trusted public origin derived from Render configuration
        if (!allowed && process.env.RENDER_EXTERNAL_URL) {
          const renderUrlOrigin = normalizeOrigin(process.env.RENDER_EXTERNAL_URL);
          if (renderUrlOrigin && clientOrigin === renderUrlOrigin) {
            allowed = true;
          }
        }

        if (!allowed && process.env.RENDER_EXTERNAL_HOSTNAME) {
          const renderHostOrigin = normalizeOrigin(`https://${process.env.RENDER_EXTERNAL_HOSTNAME.trim()}`);
          if (renderHostOrigin && clientOrigin === renderHostOrigin) {
            allowed = true;
          }
        }

        // 3. Strict RFC 6454 / WHATWG same-origin matching against current request (scheme, hostname, port tuple)
        // Safely bounded by trusted deployment configuration so an arbitrary incoming Host header cannot establish trust.
        if (!allowed) {
          const reqProto = String(req.headers["x-forwarded-proto"] || req.protocol || "http").toLowerCase();
          const reqHost = String(req.get("host") || "").trim();
          if (reqHost) {
            const reqCanonicalOrigin = normalizeOrigin(`${reqProto}://${reqHost}`);
            if (reqCanonicalOrigin && clientOrigin === reqCanonicalOrigin) {
              const reqHostname = new URL(reqCanonicalOrigin).hostname.toLowerCase();
              const isTrustedDeploymentHost =
                reqHostname === "localhost" ||
                reqHostname === "127.0.0.1" ||
                reqHostname === "::1" ||
                (process.env.RENDER_EXTERNAL_HOSTNAME &&
                  reqHostname === process.env.RENDER_EXTERNAL_HOSTNAME.trim().toLowerCase()) ||
                (process.env.RENDER_EXTERNAL_URL &&
                  reqHostname === new URL(process.env.RENDER_EXTERNAL_URL).hostname.toLowerCase()) ||
                configuredOrigins.some((co) => new URL(co).hostname.toLowerCase() === reqHostname);

              if (isTrustedDeploymentHost) {
                allowed = true;
              }
            }
          }
        }
      }

      if (allowed) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With");
        res.setHeader("Access-Control-Allow-Credentials", "true");
        res.setHeader("Vary", "Origin");
      } else {
        // Enforce origin policy consistently on ALL requests, not only OPTIONS preflight
        return res.status(403).json({ error: "CORS_ORIGIN_DENIED: Origin not permitted." });
      }
    }

    if (req.method === "OPTIONS") {
      return res.sendStatus(204);
    }
    next();
  });

  // Enforce Transport Security: Remote callers must use HTTPS/WSS
  app.use((req, res, next) => {
    const forwardedIp = req.headers["x-forwarded-for"];
    const ip = forwardedIp
      ? String(forwardedIp).split(",")[0].trim()
      : req.socket?.remoteAddress || req.connection?.remoteAddress || "";
    const proto = req.headers["x-forwarded-proto"] || req.protocol || "http";
    const check = dataProtectionService.validateTransport({
      protocol: String(proto),
      ipAddress: ip,
      targetName: req.originalUrl || req.path,
    });
    if (!check.secure) {
      return res.status(403).json({ error: check.error });
    }
    next();
  });

  // ── Memory REST API (FINDING-AUD-03, FINDING-AUD-07) ────────────────────
  app.get("/api/memories", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const { attachFreshnessMetadata } = await import("../memory/MemoryFreshnessEngine.ts");
      const memories = await memoryManager.listMemories({ includeNeedsRevalidation: true });
      const visible = filterSensitiveMemoriesForCaller(memories, req.authContext);
      res.json(attachFreshnessMetadata(visible));
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/memories", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/memories"))) return;

      const {
        category,
        text,
        key,
        importance,
        confidence,
        source,
        expiresAt,
        projectId,
        memoryScope,
        confidenceBasis,
        verificationStatus,
        relationships,
      } = req.body || {};
      if (!category || !text) {
        return res
          .status(400)
          .json({ error: "Category and text parameters are required." });
      }

      const { isDlpClean } = await import("../memory/SharedMemoryManager.ts");
      if (!isDlpClean(String(text)) || (key && !isDlpClean(String(key)))) {
        return res.status(422).json({
          error: "DLP_SECRET_REJECTED: Secrets or credentials cannot be stored in memory.",
          blocked: true,
        });
      }

      const { contentSanitizer } = await import("../security/ContentSanitizer.ts");
      if (contentSanitizer.scanForPromptInjection(String(text)).hasInjectionAttempt) {
        return res.status(422).json({
          error: "PROMPT_INJECTION_BLOCKED: Memory content contains unsafe prompt-injection patterns.",
          blocked: true,
        });
      }

      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const proposal = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          category,
          text,
          key,
          importance,
          confidence,
          source: (source as any) ?? "user_explicit",
          expiresAt,
          ...(typeof projectId === "string" && projectId.trim() ? { projectId: projectId.trim() } : {}),
          ...(memoryScope ? { memoryScope } : {}),
          ...(typeof confidenceBasis === "string" && confidenceBasis.trim()
            ? { confidenceBasis: confidenceBasis.trim() }
            : {}),
          ...(verificationStatus ? { verificationStatus } : {}),
          ...(relationships ? { relationships } : {}),
        },
        reason: "REST API memory proposal",
        confidence: typeof confidence === "number" ? confidence : 0.85,
        source: (source as any) ?? "user_explicit",
        userId: req.authContext.identityId,
        provenance: "HttpGateway.POST /api/memories",
        sessionId: req.authContext.sessionId,
        isStepUpAuthenticated: Boolean(req.authContext?.isStepUpAuthenticated),
      } as any);

      if (proposal.approved === true) {
        res.status(201).json({
          status: "committed",
          requestId: proposal.id,
          message: "Memory committed.",
          memory: proposal.proposedMemory,
        });
        return;
      }

      res.status(202).json({
        status: "pending_approval",
        requestId: proposal.id,
        message: "Memory proposal created. Awaiting operator confirmation.",
        proposedMemory: proposal.proposedMemory,
      });
    } catch (e: any) {
      const msg = e?.message || String(e);
      if (msg.includes("DLP_SECRET_REJECTED") || msg.includes("PROMPT_INJECTION_BLOCKED")) {
        return res.status(422).json({ error: msg, blocked: true });
      }
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  app.delete("/api/memories/:id", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/memories/:id"))) return;

      const { id } = req.params;
      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const existing = await memoryManager.getMemory(id);
      if (!existing) {
        return res.status(404).json({ error: "Memory not found." });
      }
      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const proposal = await governingMemoryGate.requestWrite({
        action: "DELETE",
        proposedMemory: {
          id,
          category: existing.category,
          text: existing.text,
          key: existing.key,
        },
        reason: `REST API memory deletion proposal for ${id}`,
        confidence: 0.85,
        source: existing.source || "user_explicit",
        userId: req.authContext.identityId,
        provenance: "HttpGateway.DELETE /api/memories/:id",
        sessionId: req.authContext.sessionId,
        expectedVersion: req.body?.expectedVersion ?? existing.version,
      } as any);

      if (proposal.approved === true) {
        res.status(200).json({
          status: "committed",
          action: "DELETE",
          requestId: proposal.id,
          message: "Memory deleted.",
        });
        return;
      }

      res.status(202).json({
        status: "pending_approval",
        action: "DELETE",
        requestId: proposal.id,
        message: "Memory deletion proposal created. Awaiting operator confirmation.",
      });
    } catch (e: any) {
      const msg = e?.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) return res.status(503).json({ error: msg, blocked: true });
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) return res.status(423).json({ error: msg, blocked: true });
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });


  // ── Phase 2 Memory Routes (additive — secured) ──

  // GET /api/memories/search?q=&category=&importance=&confidence=&limit=&projectId=&projectInclusionPolicy=
  app.get("/api/memories/search", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const {
        q,
        category,
        importance,
        confidence,
        source,
        limit,
        includeArchived,
        includeNeedsRevalidation,
        projectId: requestedProjectId,
        projectInclusionPolicy: requestedPolicy,
      } = req.query as Record<string, string>;

      let validatedPolicy: "strict_project_only" | "include_owner_global" | undefined;
      if (requestedPolicy !== undefined) {
        if (requestedPolicy === "strict_project_only" || requestedPolicy === "include_owner_global") {
          validatedPolicy = requestedPolicy;
        } else {
          return res.status(400).json({ error: "Invalid projectInclusionPolicy value." });
        }
      }

      let resolvedProjectName: string | undefined;
      let resolvedProjectAliases: string[] | undefined;
      if (requestedProjectId && requestedProjectId.trim().length > 0) {
        const { resolveAuthoritativeProjectScope } = await import(
          "../projects/ProjectContinuityResolver.ts"
        );
        const projScope = await resolveAuthoritativeProjectScope({
          requestedProject: requestedProjectId.trim(),
          ownerId: req.authContext?.identityId,
          actorRole: req.authContext?.role,
          isLocal: req.authContext?.isLocal !== false,
          allowActiveFallback: false,
        });
        if (projScope.status === "rejected") {
          const status =
            projScope.errorCode === "PROJECT_UNAUTHORIZED"
              ? 403
              : projScope.errorCode === "PROJECT_NOT_FOUND"
                ? 404
                : 400;
          return res.status(status).json({ error: projScope.reason, errorCode: projScope.errorCode });
        }
        if (projScope.status === "resolved") {
          resolvedProjectName = projScope.projectName;
          resolvedProjectAliases = [projScope.projectId, projScope.projectName];
        }
      }

      const isLocalOperator = req.authContext?.authType === "operator";
      const results = await memoryManager.searchMemories({
        query: q,
        categories: category ? [category as any] : undefined,
        minImportance: importance as any,
        minConfidence: confidence as any,
        source: source as any,
        limit: limit ? parseInt(limit, 10) : 20,
        includeArchived: includeArchived === "true",
        includeNeedsRevalidation: includeNeedsRevalidation !== "false",
        ownerId: isLocalOperator && req.authContext?.role === "admin" ? undefined : req.authContext?.identityId,
        includeShared: true,
        isExternal: req.authContext?.isLocal === false,
        isStepUpAuthenticated: Boolean(req.authContext?.isStepUpAuthenticated),
        ...(resolvedProjectName
          ? { projectId: resolvedProjectName, projectAliases: resolvedProjectAliases }
          : {}),
        ...(validatedPolicy ? { projectInclusionPolicy: validatedPolicy } : {}),
      });
      const { attachFreshnessMetadata } = await import("../memory/MemoryFreshnessEngine.ts");
      const visible = filterSensitiveMemoriesForCaller(results, req.authContext);
      res.json(attachFreshnessMetadata(visible));
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/explain/memory-retrieval — Read-only explanation of retrieved context (Phase 13.11)
  app.post("/api/explain/memory-retrieval", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const authCtx: AuthenticatedHttpContext = req.authContext;
      const { query, projectName, includeShared } = req.body || {};
      const { explainabilityService } = await import("../explainability/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");

      const explanation = await explainabilityService.explainMemoryRetrieval(
        {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          ipAddress: authCtx.ipAddress,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          isLocal: authCtx.isLocal,
        },
        {
          query: typeof query === "string" ? query : "",
          projectName: typeof projectName === "string" ? projectName : undefined,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          isExternal: !authCtx.isLocal,
          includeShared: includeShared !== false && authCtx.isLocal,
          isStepUpAuthenticated: Boolean(authCtx.isStepUpAuthenticated),
        },
      );

      const { sanitized } = outputDataFirewall.sanitizeResult(explanation, {
        toolName: "POST /api/explain/memory-retrieval",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, explanation: sanitized });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // Helper for Phase 17.9 Plan & Step Explainability routes
  const toExplainSecurityContext = (req: any, requestedProjectId?: string) => {
    const authCtx: AuthenticatedHttpContext = req.authContext;
    return {
      identityId: authCtx.identityId,
      role: (authCtx.role || "user") as any,
      sessionId: authCtx.sessionId,
      deviceId: authCtx.deviceId,
      ipAddress: authCtx.ipAddress,
      isLocal: authCtx.isLocal,
      isStepUpAuthenticated: authCtx.isStepUpAuthenticated,
      projectId:
        typeof req.headers?.["x-project-id"] === "string" && req.headers["x-project-id"].trim()
          ? req.headers["x-project-id"].trim()
          : requestedProjectId,
    };
  };

  const sendExplainRouteError = (res: any, err: any) => {
    const msg = String(err?.message || err || "");
    if (msg.startsWith("UNAUTHORIZED")) {
      return res.status(401).json({ error: sanitizeError(msg) });
    }
    if (
      msg.startsWith("PERMISSION_DENIED") ||
      msg.startsWith("PLAN_OWNERSHIP_DENIED") ||
      msg.startsWith("CROSS_PROJECT_ACCESS_DENIED")
    ) {
      return res.status(403).json({ error: sanitizeError(msg) });
    }
    if (msg.startsWith("PLAN_NOT_FOUND") || msg.startsWith("STEP_NOT_FOUND")) {
      return res.status(404).json({ error: sanitizeError(msg) });
    }
    return res.status(500).json({ error: sanitizeError(msg) });
  };

  app.get("/api/explain/plans", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      const requestedProjectId =
        typeof req.query?.projectId === "string" && req.query.projectId.trim()
          ? req.query.projectId.trim()
          : undefined;
      const statusFilter =
        typeof req.query?.status === "string" && req.query.status.trim()
          ? req.query.status.trim()
          : undefined;
      const consistencyStatus =
        typeof req.query?.consistencyStatus === "string" && req.query.consistencyStatus.trim()
          ? req.query.consistencyStatus.trim()
          : undefined;
      const search =
        typeof req.query?.q === "string" && req.query.q.trim()
          ? req.query.q.trim()
          : typeof req.query?.search === "string" && req.query.search.trim()
            ? req.query.search.trim()
            : undefined;
      const page = req.query?.page !== undefined ? Number(req.query.page) : undefined;
      const limit = req.query?.limit !== undefined ? Number(req.query.limit) : undefined;

      const { explainabilityService } = await import("../explainability/ExplainabilityService.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const result = await explainabilityService.listExplainablePlans(
        toExplainSecurityContext(req),
        {
          projectId: requestedProjectId,
          status: statusFilter,
          consistencyStatus,
          search,
          page,
          limit,
        },
      );
      const { sanitized } = outputDataFirewall.sanitizeResult(result, {
        toolName: "GET /api/explain/plans",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, ...sanitized });
    } catch (e: any) {
      sendExplainRouteError(res, e);
    }
  });

  app.get("/api/explain/plans/:id", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      const requestedProjectId =
        typeof req.query?.projectId === "string" && req.query.projectId.trim()
          ? req.query.projectId.trim()
          : undefined;
      const page = req.query?.page !== undefined ? Number(req.query.page) : undefined;
      const limit = req.query?.limit !== undefined ? Number(req.query.limit) : undefined;

      const { explainabilityService } = await import("../explainability/ExplainabilityService.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const explanation = await explainabilityService.explainPlanExecution(
        toExplainSecurityContext(req),
        {
          planId: String(req.params.id || ""),
          projectId: requestedProjectId,
          page,
          limit,
        },
      );
      const { sanitized } = outputDataFirewall.sanitizeResult(explanation, {
        toolName: "GET /api/explain/plans/:id",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, explanation: sanitized });
    } catch (e: any) {
      sendExplainRouteError(res, e);
    }
  });

  app.get("/api/explain/plans/:id/steps/:stepId", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      const requestedProjectId =
        typeof req.query?.projectId === "string" && req.query.projectId.trim()
          ? req.query.projectId.trim()
          : undefined;
      const page = req.query?.page !== undefined ? Number(req.query.page) : undefined;
      const limit = req.query?.limit !== undefined ? Number(req.query.limit) : undefined;

      const { explainabilityService } = await import("../explainability/ExplainabilityService.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const explanation = await explainabilityService.explainStepExecution(
        toExplainSecurityContext(req),
        {
          planId: String(req.params.id || ""),
          stepId: String(req.params.stepId || ""),
          projectId: requestedProjectId,
          page,
          limit,
        },
      );
      const { sanitized } = outputDataFirewall.sanitizeResult(explanation, {
        toolName: "GET /api/explain/plans/:id/steps/:stepId",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, explanation: sanitized });
    } catch (e: any) {
      sendExplainRouteError(res, e);
    }
  });

  app.post("/api/explain/plans/:id/verify", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      const requestedProjectId =
        typeof req.body?.projectId === "string" && req.body.projectId.trim()
          ? req.body.projectId.trim()
          : typeof req.query?.projectId === "string" && req.query.projectId.trim()
            ? req.query.projectId.trim()
            : undefined;

      const { explainabilityService } = await import("../explainability/ExplainabilityService.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const verification = await explainabilityService.verifyPlanReadOnly(
        toExplainSecurityContext(req),
        {
          planId: String(req.params.id || ""),
          projectId: requestedProjectId,
        },
      );
      const { sanitized } = outputDataFirewall.sanitizeResult(verification, {
        toolName: "POST /api/explain/plans/:id/verify",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, ...sanitized });
    } catch (e: any) {
      sendExplainRouteError(res, e);
    }
  });

  // PATCH /api/memories/:id — partial update via governance
  app.patch("/api/memories/:id", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/memories/:id"))) return;

      const { id } = req.params;
      const { text, key, importance, confidence, status, expiresAt, expectedVersion } = req.body || {};
      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const existing = await memoryManager.getMemory(id);
      if (!existing) {
        return res.status(404).json({ error: "Memory not found." });
      }

      const { isDlpClean } = await import("../memory/SharedMemoryManager.ts");
      if ((text && !isDlpClean(String(text))) || (key && !isDlpClean(String(key)))) {
        return res.status(422).json({
          error: "DLP_SECRET_REJECTED: Secrets or credentials cannot be stored in memory.",
          blocked: true,
        });
      }

      const { contentSanitizer } = await import("../security/ContentSanitizer.ts");
      if (text && contentSanitizer.scanForPromptInjection(String(text)).hasInjectionAttempt) {
        return res.status(422).json({
          error: "PROMPT_INJECTION_BLOCKED: Memory content contains unsafe prompt-injection patterns.",
          blocked: true,
        });
      }

      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const proposal = await governingMemoryGate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id,
          category: existing.category,
          text,
          key,
          importance,
          confidence,
          status,
          expiresAt,
        },
        reason: `REST API memory update proposal for ${id}`,
        confidence: 0.85,
        source: existing.source || "user_explicit",
        userId: req.authContext.identityId,
        provenance: "HttpGateway.PATCH /api/memories/:id",
        sessionId: req.authContext.sessionId,
        expectedVersion: expectedVersion !== undefined ? Number(expectedVersion) : existing.version,
      } as any);
      res.status(202).json({
        status: "pending_approval",
        action: "UPDATE",
        requestId: proposal.id,
        message: "Memory update proposal created. Awaiting operator confirmation.",
        proposedMemory: proposal.proposedMemory,
      });
    } catch (e: any) {
      const msg = e?.message || String(e);
      if (msg.includes("DLP_SECRET_REJECTED") || msg.includes("PROMPT_INJECTION_BLOCKED")) {
        return res.status(422).json({ error: msg, blocked: true });
      }
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) return res.status(503).json({ error: msg, blocked: true });
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) return res.status(423).json({ error: msg, blocked: true });
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // POST /api/memories/:id/archive — governed soft-delete proposal
  app.post("/api/memories/:id/archive", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/memories/:id/archive"))) return;

      const { id } = req.params;
      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const existing = await memoryManager.getMemory(id);
      if (!existing) {
        return res.status(404).json({ error: "Memory not found." });
      }
      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const proposal = await governingMemoryGate.requestWrite({
        action: "ARCHIVE",
        proposedMemory: {
          id,
          category: existing.category,
          text: existing.text,
          key: existing.key,
          status: "archived",
        },
        reason: `REST API memory archive proposal for ${id}`,
        confidence: 0.85,
        source: existing.source || "user_explicit",
        userId: req.authContext.identityId,
        provenance: "HttpGateway.POST /api/memories/:id/archive",
        sessionId: req.authContext.sessionId,
        expectedVersion: req.body?.expectedVersion ?? existing.version,
      } as any);

      if (proposal.approved === true) {
        res.status(200).json({
          status: "committed",
          action: "ARCHIVE",
          requestId: proposal.id,
          message: "Memory archived.",
        });
        return;
      }

      res.status(202).json({
        status: "pending_approval",
        action: "ARCHIVE",
        requestId: proposal.id,
        message: "Memory archive proposal created. Awaiting operator confirmation.",
      });
    } catch (e: any) {
      const msg = e?.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) return res.status(503).json({ error: msg, blocked: true });
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) return res.status(423).json({ error: msg, blocked: true });
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // GET /api/memories/:id/versions — bounded immutable version history (owner/project/step-up isolated)
  app.get("/api/memories/:id/versions", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/memories/:id/versions"))) return;

      const { id } = req.params;
      const requestedProjectId =
        typeof req.query?.projectId === "string" && req.query.projectId.trim().length > 0
          ? req.query.projectId.trim()
          : undefined;
      let resolvedProjectId: string | undefined;
      if (requestedProjectId) {
        const { resolveAuthoritativeProjectScope } = await import(
          "../projects/ProjectContinuityResolver.ts"
        );
        const projScope = await resolveAuthoritativeProjectScope({
          requestedProject: requestedProjectId,
          ownerId: req.authContext?.identityId,
          actorRole: req.authContext?.role,
          isLocal: req.authContext?.isLocal !== false,
          allowActiveFallback: false,
        });
        if (projScope.status === "rejected") {
          const status =
            projScope.errorCode === "PROJECT_UNAUTHORIZED"
              ? 403
              : projScope.errorCode === "PROJECT_NOT_FOUND"
                ? 404
                : 400;
          return res.status(status).json({ error: projScope.reason, errorCode: projScope.errorCode });
        }
        if (projScope.status === "resolved") {
          resolvedProjectId = projScope.projectName;
        }
      }

      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const { memoryStore } = await import("../memory/MemoryStore.ts");
      const { MemoryLifecycleEngine } = await import("../memory/MemoryLifecycleEngine.ts");
      const { memoryLifecycleHistory } = await import("../memory/MemoryLifecycleHistory.ts");
      const { approvedMemoryPersistenceAdapter } = await import(
        "../memory/ApprovedMemoryPersistenceAdapter.ts"
      );
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");

      const activeStore =
        (memoryManager as any)._store ||
        (approvedMemoryPersistenceAdapter as any)?.store ||
        memoryStore;
      const engine = new MemoryLifecycleEngine(activeStore, memoryLifecycleHistory);

      const isLocalAdmin = Boolean(
        req.authContext?.authType === "operator" &&
          req.authContext?.isLocal === true &&
          req.authContext?.role === "admin",
      );
      const result = await engine.getVersionHistory(id, {
        actorId: isLocalAdmin ? undefined : req.authContext?.identityId,
        actorRole: req.authContext?.role,
        projectId: resolvedProjectId,
        isStepUpAuthenticated: Boolean(req.authContext?.isStepUpAuthenticated),
      });

      const { sanitized } = outputDataFirewall.sanitizeResult(result, {
        toolName: "memory_versions",
        sessionId: req.authContext?.sessionId,
        ipAddress: req.authContext?.ipAddress,
      });
      res.json(sanitized);
    } catch (e: any) {
      const msg = e?.message || String(e);
      if (msg.includes("MEMORY_NOT_FOUND")) return res.status(404).json({ error: msg });
      if (msg.includes("STEP_UP_REQUIRED")) {
        return res.status(403).json({ error: msg, stepUpRequired: true });
      }
      if (msg.includes("UNAUTHORIZED_") || msg.includes("PROJECT_SCOPE_CONFLICT") || msg.includes("FORBIDDEN_ROLE")) {
        return res.status(403).json({ error: msg });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // GET /api/memories/:id/versions/compare — current-vs-previous (or arbitrary vA vs vB) version comparison
  app.get("/api/memories/:id/versions/compare", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/memories/:id/versions/compare"))) {
        return;
      }

      const { id } = req.params;
      const fromVersionRaw = req.query?.fromVersion;
      const toVersionRaw = req.query?.toVersion;
      const fromVersion =
        fromVersionRaw !== undefined && String(fromVersionRaw).trim() !== ""
          ? Number(fromVersionRaw)
          : undefined;
      const toVersion =
        toVersionRaw !== undefined && String(toVersionRaw).trim() !== ""
          ? Number(toVersionRaw)
          : undefined;
      if (
        (fromVersion !== undefined && (!Number.isFinite(fromVersion) || fromVersion < 1)) ||
        (toVersion !== undefined && (!Number.isFinite(toVersion) || toVersion < 1))
      ) {
        return res.status(400).json({ error: "Invalid fromVersion or toVersion parameter." });
      }

      const requestedProjectId =
        typeof req.query?.projectId === "string" && req.query.projectId.trim().length > 0
          ? req.query.projectId.trim()
          : undefined;
      let resolvedProjectId: string | undefined;
      if (requestedProjectId) {
        const { resolveAuthoritativeProjectScope } = await import(
          "../projects/ProjectContinuityResolver.ts"
        );
        const projScope = await resolveAuthoritativeProjectScope({
          requestedProject: requestedProjectId,
          ownerId: req.authContext?.identityId,
          actorRole: req.authContext?.role,
          isLocal: req.authContext?.isLocal !== false,
          allowActiveFallback: false,
        });
        if (projScope.status === "rejected") {
          const status =
            projScope.errorCode === "PROJECT_UNAUTHORIZED"
              ? 403
              : projScope.errorCode === "PROJECT_NOT_FOUND"
                ? 404
                : 400;
          return res.status(status).json({ error: projScope.reason, errorCode: projScope.errorCode });
        }
        if (projScope.status === "resolved") {
          resolvedProjectId = projScope.projectName;
        }
      }

      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const { memoryStore } = await import("../memory/MemoryStore.ts");
      const { MemoryLifecycleEngine } = await import("../memory/MemoryLifecycleEngine.ts");
      const { memoryLifecycleHistory } = await import("../memory/MemoryLifecycleHistory.ts");
      const { approvedMemoryPersistenceAdapter } = await import(
        "../memory/ApprovedMemoryPersistenceAdapter.ts"
      );
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");

      const activeStore =
        (memoryManager as any)._store ||
        (approvedMemoryPersistenceAdapter as any)?.store ||
        memoryStore;
      const engine = new MemoryLifecycleEngine(activeStore, memoryLifecycleHistory);

      const isLocalAdmin = Boolean(
        req.authContext?.authType === "operator" &&
          req.authContext?.isLocal === true &&
          req.authContext?.role === "admin",
      );
      const comparison = await engine.compareVersions(id, {
        fromVersion,
        toVersion,
        actorId: isLocalAdmin ? undefined : req.authContext?.identityId,
        actorRole: req.authContext?.role,
        projectId: resolvedProjectId,
        isStepUpAuthenticated: Boolean(req.authContext?.isStepUpAuthenticated),
      });

      const { sanitized } = outputDataFirewall.sanitizeResult(comparison, {
        toolName: "memory_version_compare",
        sessionId: req.authContext?.sessionId,
        ipAddress: req.authContext?.ipAddress,
      });
      res.json(sanitized);
    } catch (e: any) {
      const msg = e?.message || String(e);
      if (msg.includes("MEMORY_NOT_FOUND") || msg.includes("ROLLBACK_VERSION_NOT_FOUND")) {
        return res.status(404).json({ error: msg });
      }
      if (msg.includes("SNAPSHOT_TAMPERED")) {
        return res.status(422).json({ error: msg, blocked: true });
      }
      if (msg.includes("STEP_UP_REQUIRED")) {
        return res.status(403).json({ error: msg, stepUpRequired: true });
      }
      if (msg.includes("UNAUTHORIZED_") || msg.includes("PROJECT_SCOPE_CONFLICT") || msg.includes("FORBIDDEN_ROLE")) {
        return res.status(403).json({ error: msg });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // POST /api/memories/:id/rollback — propose governed rollback to immutable version snapshot (NEVER direct write)
  app.post("/api/memories/:id/rollback", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/memories/:id/rollback"))) return;

      const body = req.body || {};
      if (
        body.approved === true ||
        body.isStepUpAuthenticated === true ||
        body.autoApprove === true ||
        body.bypassApproval === true ||
        body.ownerId !== undefined ||
        body.actorId !== undefined ||
        body.role !== undefined
      ) {
        return res.status(403).json({
          error: "SPOOFED_TRUST_REJECTED: Approval, role, owner, and step-up trust fields must be authenticated server-side.",
        });
      }

      const { id } = req.params;
      const targetVersion =
        body.targetVersion !== undefined && body.targetVersion !== null
          ? Number(body.targetVersion)
          : undefined;
      const expectedVersion =
        body.expectedVersion !== undefined && body.expectedVersion !== null
          ? Number(body.expectedVersion)
          : undefined;
      if (
        (targetVersion !== undefined && (!Number.isFinite(targetVersion) || targetVersion < 1)) ||
        (expectedVersion !== undefined && (!Number.isFinite(expectedVersion) || expectedVersion < 1))
      ) {
        return res.status(400).json({ error: "Invalid targetVersion or expectedVersion." });
      }

      const requestedProjectId =
        typeof body.projectId === "string" && body.projectId.trim().length > 0
          ? body.projectId.trim()
          : undefined;
      let resolvedProjectId: string | undefined;
      if (requestedProjectId) {
        const { resolveAuthoritativeProjectScope } = await import(
          "../projects/ProjectContinuityResolver.ts"
        );
        const projScope = await resolveAuthoritativeProjectScope({
          requestedProject: requestedProjectId,
          ownerId: req.authContext?.identityId,
          actorRole: req.authContext?.role,
          isLocal: req.authContext?.isLocal !== false,
          allowActiveFallback: false,
        });
        if (projScope.status === "rejected") {
          const status =
            projScope.errorCode === "PROJECT_UNAUTHORIZED"
              ? 403
              : projScope.errorCode === "PROJECT_NOT_FOUND"
                ? 404
                : 400;
          return res.status(status).json({ error: projScope.reason, errorCode: projScope.errorCode });
        }
        if (projScope.status === "resolved") {
          resolvedProjectId = projScope.projectName;
        }
      }

      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const { memoryStore } = await import("../memory/MemoryStore.ts");
      const { MemoryLifecycleEngine } = await import("../memory/MemoryLifecycleEngine.ts");
      const { memoryLifecycleHistory } = await import("../memory/MemoryLifecycleHistory.ts");
      const { approvedMemoryPersistenceAdapter } = await import(
        "../memory/ApprovedMemoryPersistenceAdapter.ts"
      );
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");

      const activeStore =
        (memoryManager as any)._store ||
        (approvedMemoryPersistenceAdapter as any)?.store ||
        memoryStore;
      const engine = new MemoryLifecycleEngine(activeStore, memoryLifecycleHistory);

      const isLocalAdmin = Boolean(
        req.authContext?.authType === "operator" &&
          req.authContext?.isLocal === true &&
          req.authContext?.role === "admin",
      );
      const result = await engine.proposeRollback(id, {
        targetVersion,
        expectedVersion,
        actorId: isLocalAdmin ? undefined : req.authContext.identityId,
        actorRole: req.authContext.role,
        sessionId: req.authContext.sessionId,
        projectId: resolvedProjectId,
        reason: typeof body.reason === "string" ? body.reason : undefined,
        isStepUpAuthenticated: Boolean(req.authContext?.isStepUpAuthenticated),
      });

      if (!result.success) {
        const err = result.error || "Rollback proposal failed.";
        if (err.includes("MEMORY_NOT_FOUND") || err.includes("ROLLBACK_VERSION_NOT_FOUND")) {
          return res.status(404).json({ error: err });
        }
        if (err.includes("STALE_RECORD_CONFLICT")) {
          return res.status(409).json({ error: err });
        }
        if (err.includes("SNAPSHOT_TAMPERED") || err.includes("VALIDATION_FAILED")) {
          return res.status(422).json({ error: err, blocked: true });
        }
        if (
          err.includes("UNAUTHORIZED_") ||
          err.includes("FORBIDDEN_ROLE") ||
          err.includes("PROJECT_SCOPE_CONFLICT") ||
          err.includes("CATEGORY_DOWNGRADE_FORBIDDEN")
        ) {
          return res.status(403).json({ error: err });
        }
        if (err.includes("EMERGENCY_STOP_ACTIVE")) return res.status(503).json({ error: err, blocked: true });
        if (err.includes("SECURITY_LOCKDOWN_ACTIVE")) return res.status(423).json({ error: err, blocked: true });
        return res.status(400).json({ error: err });
      }

      const { sanitized } = outputDataFirewall.sanitizeResult(
        {
          ok: true,
          status: "pending_approval",
          action: "ROLLBACK",
          requestId: result.requestId,
          memoryId: result.memoryId,
          fromVersion: result.fromVersion,
          targetVersion: result.targetVersion,
          comparison: result.comparison,
          message: `Rollback proposal to v${result.targetVersion} created. Awaiting operator confirmation.`,
        },
        {
          toolName: "memory_rollback_propose",
          sessionId: req.authContext?.sessionId,
          ipAddress: req.authContext?.ipAddress,
        },
      );
      res.status(202).json(sanitized);
    } catch (e: any) {
      const msg = e?.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) return res.status(503).json({ error: msg, blocked: true });
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) return res.status(423).json({ error: msg, blocked: true });
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // GET /api/memories/lifecycle-history — durable lifecycle events (caller/owner/step-up isolated)
  app.get("/api/memories/lifecycle-history", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/memories/lifecycle-history"))) return;

      const { memoryLifecycleHistory } = await import("../memory/MemoryLifecycleHistory.ts");
      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const { memoryStore } = await import("../memory/MemoryStore.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");

      if (memoryLifecycleHistory.hasPendingIntents()) {
        await memoryLifecycleHistory.reconcileWithStore(memoryStore);
      }

      const memoryId = typeof req.query.memoryId === "string" ? req.query.memoryId.trim() : undefined;
      const limit = req.query.limit ? Math.max(1, Math.min(parseInt(String(req.query.limit), 10) || 100, 500)) : 100;

      const allEvents = await memoryLifecycleHistory.queryEventsFromDisk({ memoryId });
      const allMemories = await memoryManager.load();
      const memById = new Map(allMemories.map((m) => [m.id, m]));

      const isLocalAdmin = Boolean(
        req.authContext?.authType === "operator" &&
          req.authContext?.isLocal === true &&
          req.authContext?.role === "admin",
      );
      const allowSensitive = Boolean(req.authContext?.isStepUpAuthenticated);
      const callerId = req.authContext?.identityId;

      const permitted = allEvents.filter((ev) => {
        const mem = memById.get(ev.memoryId);
        const category = String(mem?.category || ev.metadata?.category || "").toLowerCase();
        if (category && SENSITIVE_MEMORY_CATEGORIES.has(category) && !allowSensitive) {
          return false;
        }
        // Phase 13.4 — Resolve original ownerId (live record or preserved pre-deletion ownerId)
        // independently of actorId / approverActorId.
        const effectiveOwnerId = mem?.ownerId || ev.ownerId;
        if (effectiveOwnerId && effectiveOwnerId !== "default" && effectiveOwnerId !== "system") {
          return effectiveOwnerId === callerId || isLocalAdmin;
        }
        // Fail closed for unowned or deleted legacy records lacking ownerId
        if (!mem) {
          return Boolean(callerId && ev.actorId === callerId) || isLocalAdmin;
        }
        return true;
      });

      const bounded = permitted.slice(-limit).reverse();
      const { sanitized } = outputDataFirewall.sanitizeResult(bounded, {
        toolName: "memory_lifecycle_history",
        sessionId: req.authContext?.sessionId,
        ipAddress: req.authContext?.ipAddress,
      });
      res.json(sanitized);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // GET /api/memories/context?maxChars=2000&q=&projectId=&useAdaptive=true&includeTemporary=true
  app.get("/api/memories/context", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const maxChars = req.query.maxChars ? parseInt(req.query.maxChars as string, 10) : 2000;
      const query = (req.query.q as string) || "";
      const useAdaptive =
        req.query.useAdaptive === "true" ||
        req.query.includeTemporary === "true" ||
        typeof req.query.projectId === "string";

      if (!useAdaptive) {
        const { memoryManager } = await import("../memory/MemoryManager.ts");
        const context = await memoryManager.getRelevantContext({
          query: query || undefined,
          contextCharBudget: maxChars,
          touchLastAccessed: false, // read-only via REST
        });
        return res.json({ context, charCount: context.length });
      }

      const requestedProjectId =
        typeof req.query.projectId === "string" && req.query.projectId.trim().length > 0
          ? req.query.projectId.trim()
          : undefined;
      let resolvedProjectName: string | undefined;
      let resolvedProjectAliases: string[] | undefined;
      if (requestedProjectId) {
        const { resolveAuthoritativeProjectScope } = await import(
          "../projects/ProjectContinuityResolver.ts"
        );
        const projScope = await resolveAuthoritativeProjectScope({
          requestedProject: requestedProjectId,
          ownerId: req.authContext?.identityId,
          actorRole: req.authContext?.role,
          isLocal: req.authContext?.isLocal !== false,
          allowActiveFallback: false,
        });
        if (projScope.status === "rejected") {
          const status =
            projScope.errorCode === "PROJECT_UNAUTHORIZED"
              ? 403
              : projScope.errorCode === "PROJECT_NOT_FOUND"
                ? 404
                : 400;
          return res.status(status).json({ error: projScope.reason, errorCode: projScope.errorCode });
        }
        if (projScope.status === "resolved") {
          resolvedProjectName = projScope.projectName;
          resolvedProjectAliases = Array.from(
            new Set([projScope.projectId, projScope.projectName].filter(Boolean)),
          );
        }
      }

      const inclusionPolicy =
        req.query.projectInclusionPolicy === "include_owner_global"
          ? "include_owner_global"
          : resolvedProjectName
            ? "strict_project_only"
            : undefined;

      const { adaptiveContextRetriever } = await import("../companion/AdaptiveContextRetriever.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const assembled = await adaptiveContextRetriever.retrieveAndAssembleContext({
        query: query || "learned knowledge rules preferences",
        ownerId: req.authContext?.identityId,
        sessionId: req.authContext?.sessionId || `http_${req.authContext?.identityId}`,
        projectName: resolvedProjectName,
        projectAliases: resolvedProjectAliases,
        projectInclusionPolicy: inclusionPolicy,
        contextCharBudget: Number.isFinite(maxChars) ? Math.max(200, Math.min(maxChars, 12000)) : 2000,
        isExternal: req.authContext?.isLocal === false,
        isStepUpAuthenticated: Boolean(req.authContext?.isStepUpAuthenticated),
        includeKnowledgeGraph: true,
      });

      const { sanitized } = outputDataFirewall.sanitizeResult(
        {
          context: assembled.assembledCard,
          charCount: assembled.assembledCard.length,
          memories: assembled.memories,
          temporaryLearnings: assembled.session?.temporaryLearnings ?? [],
          knowledgeGraphSummary: assembled.knowledgeGraph?.graphContextSummary ?? "",
          projectId: resolvedProjectName,
          diagnostics: assembled.diagnostics,
        },
        {
          toolName: "memory_context_adaptive",
          sessionId: req.authContext?.sessionId,
          ipAddress: req.authContext?.ipAddress,
        },
      );
      res.json(sanitized);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Project Intelligence REST API (Phase 3 + Phase 16.2 Hardening) ──────
  app.get("/api/projects/active", requireAuthenticatedClient, async (_req, res) => {
    try {
      const { projectManager } = await import("../projects/ProjectManager.ts");
      let project = await projectManager.analyzeProject();
      res.json(project);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/projects/analyze", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, "/api/projects/analyze"))) return;

      const { projectManager } = await import("../projects/ProjectManager.ts");
      const targetPath = req.body?.path as string | undefined;
      const project = await projectManager.analyzeProject(targetPath);
      res.json(project);
    } catch (e: any) {
      const msg = String(e?.message || e);
      const isLocNotAuth = /LOCATION_NOT_AUTHORIZED/i.test(msg);
      const isBoundaryErr = isLocNotAuth || /Access denied|outside active workspace boundary/i.test(msg);
      res.status(isBoundaryErr ? 403 : 500).json({
        error: sanitizeError(msg),
        ...(isLocNotAuth ? { code: "LOCATION_NOT_AUTHORIZED", requiresLocationGrant: true, targetPath: req.body?.path } : {}),
      });
    }
  });

  app.get("/api/projects/architecture", requireAuthenticatedClient, async (_req, res) => {
    try {
      const { projectManager } = await import("../projects/ProjectManager.ts");
      const project = await projectManager.analyzeProject();
      res.json(project.architectureMap || { layers: [], entryPoints: [], keyComponents: [] });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/projects/search", requireAuthenticatedClient, async (req, res) => {
    try {
      const { projectManager } = await import("../projects/ProjectManager.ts");
      const q = (req.query.q as string) || "";
      const pattern = req.query.pattern as string | undefined;
      const caseSensitive = req.query.caseSensitive === "true";
      const maxResults = req.query.max ? parseInt(req.query.max as string, 10) : 25;
      const results = await projectManager.searchCode(q, {
        filePattern: pattern,
        caseSensitive,
        maxResults,
      });
      res.json(results);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/projects/symbols", requireAuthenticatedClient, async (req, res) => {
    try {
      const { projectManager } = await import("../projects/ProjectManager.ts");
      const query = (req.query.q as string) || "";
      const kind = req.query.kind as any;
      const filePattern = req.query.pattern as string | undefined;
      const exportedOnly = req.query.exportedOnly === "true";
      const refresh = req.query.refresh === "true";
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
      const symbols = projectManager.searchSymbols({
        query,
        kind: kind || undefined,
        filePattern,
        exportedOnly,
        refresh,
        limit: Number.isFinite(limit) ? limit : 50,
      });
      res.json({ query, count: symbols.length, symbols });
    } catch (e: any) {
      const msg = String(e?.message || e);
      const isLocNotAuth = /LOCATION_NOT_AUTHORIZED/i.test(msg);
      const isBoundaryErr = isLocNotAuth || /Access denied|outside active workspace boundary/i.test(msg);
      res.status(isBoundaryErr ? 403 : 500).json({
        error: sanitizeError(msg),
        ...(isLocNotAuth ? { code: "LOCATION_NOT_AUTHORIZED", requiresLocationGrant: true, targetPath: req.body?.path } : {}),
      });
    }
  });

  app.get("/api/projects/references", requireAuthenticatedClient, async (req, res) => {
    try {
      const symbol = ((req.query.symbol as string) || "").trim();
      if (!symbol) {
        return res.status(400).json({ error: "Query parameter 'symbol' is required." });
      }
      const { projectManager } = await import("../projects/ProjectManager.ts");
      const filePattern = req.query.pattern as string | undefined;
      const refresh = req.query.refresh === "true";
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 100;
      const result = projectManager.findSymbolReferences(symbol, {
        filePattern,
        refresh,
        limit: Number.isFinite(limit) ? limit : 100,
      });
      res.json(result);
    } catch (e: any) {
      const msg = String(e?.message || e);
      const isLocNotAuth = /LOCATION_NOT_AUTHORIZED/i.test(msg);
      const isBoundaryErr = isLocNotAuth || /Access denied|outside active workspace boundary/i.test(msg);
      res.status(isBoundaryErr ? 403 : 500).json({
        error: sanitizeError(msg),
        ...(isLocNotAuth ? { code: "LOCATION_NOT_AUTHORIZED", requiresLocationGrant: true, targetPath: req.body?.path } : {}),
      });
    }
  });

  app.get("/api/projects/dependencies", requireAuthenticatedClient, async (req, res) => {
    try {
      const { projectManager } = await import("../projects/ProjectManager.ts");
      const filePath = req.query.file as string | undefined;
      const refresh = req.query.refresh === "true";
      if (filePath) {
        assertWithinWorkspace(
          path.resolve(projectManager.getActiveWorkspace(), filePath),
          projectManager.getActiveWorkspace(),
        );
      }
      const graph = projectManager.getDependencyGraph({
        filePath,
        refresh,
      });
      res.json(graph);
    } catch (e: any) {
      const msg = String(e?.message || e);
      const isLocNotAuth = /LOCATION_NOT_AUTHORIZED/i.test(msg);
      const isBoundaryErr = isLocNotAuth || /Access denied|outside active workspace boundary/i.test(msg);
      res.status(isBoundaryErr ? 403 : 500).json({
        error: sanitizeError(msg),
        ...(isLocNotAuth ? { code: "LOCATION_NOT_AUTHORIZED", requiresLocationGrant: true, targetPath: req.body?.path } : {}),
      });
    }
  });

  app.get("/api/projects/git", requireAuthenticatedClient, async (_req, res) => {
    try {
      const { projectManager } = await import("../projects/ProjectManager.ts");
      const git = await projectManager.getGitStatus();
      res.json(git);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/projects/tasks", requireAuthenticatedClient, async (_req, res) => {
    try {
      const { projectManager } = await import("../projects/ProjectManager.ts");
      const tasks = await projectManager.getTasks();
      const lastSession = await projectManager.getLastSession();
      res.json({ tasks, lastSession });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/projects/tasks", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, "/api/projects/tasks"))) return;

      const { projectManager } = await import("../projects/ProjectManager.ts");
      const { title, description, status } = req.body;
      if (!title) {
        return res.status(400).json({ error: "Task title is required." });
      }
      const task = await projectManager.addTask(title, description, status);
      res.status(201).json(task);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.patch("/api/projects/tasks/:id", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, `/api/projects/tasks/${req.params.id}`))) return;

      const { projectManager } = await import("../projects/ProjectManager.ts");
      const { title, description, status } = req.body;
      const updated = await projectManager.updateTask(req.params.id, { title, description, status });
      if (!updated) {
        return res.status(404).json({ error: "Task not found." });
      }
      res.json(updated);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.delete("/api/projects/tasks/:id", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, `/api/projects/tasks/${req.params.id}`))) return;

      const { projectManager } = await import("../projects/ProjectManager.ts");
      const ok = await projectManager.deleteTask(req.params.id);
      if (!ok) {
        return res.status(404).json({ error: "Task not found." });
      }
      res.json({ success: true, deletedId: req.params.id });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/projects", requireAuthenticatedClient, async (_req, res) => {
    try {
      const { projectStore } = await import("../projects/ProjectStore.ts");
      const data = await projectStore.load();
      res.json(data);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/projects/active", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, "/api/projects/active"))) return;

      const { projectStore } = await import("../projects/ProjectStore.ts");
      const { id } = req.body;
      if (!id) return res.status(400).json({ error: "Project ID is required." });
      await projectStore.setActiveProject(id);
      res.json({ success: true, activeProjectId: id });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.delete("/api/projects/:id", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, `/api/projects/${req.params.id}`))) return;

      const { projectStore } = await import("../projects/ProjectStore.ts");
      const ok = await projectStore.deleteProject(req.params.id);
      if (!ok) return res.status(404).json({ error: "Project not found." });
      res.json({ success: true, deletedId: req.params.id });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Knowledge & Research REST API (Phase 4) ─────────────────────────────
  app.get("/api/knowledge/documents", requireAuthenticatedClient, async (_req: any, res) => {
    try {
      const { knowledgeManager } = await import("../knowledge/KnowledgeManager.ts");
      const docs = await knowledgeManager.listDocuments();
      res.json({ documents: docs, count: docs.length });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/knowledge/search", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const { knowledgeManager } = await import("../knowledge/KnowledgeManager.ts");
      const q = (req.query.q as string) || "";
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 5;
      const results = await knowledgeManager.queryKnowledge(q, { limit });
      res.json(results);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/knowledge/ingest/file", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/knowledge/ingest/file"))) return;

      const { knowledgeManager } = await import("../knowledge/KnowledgeManager.ts");
      const filePath = req.body?.path;
      const tags = Array.isArray(req.body?.tags) ? req.body.tags : [];
      if (!filePath) {
        return res.status(400).json({ error: "Missing 'path' parameter in request body." });
      }
      const doc = await knowledgeManager.ingestFile(filePath, tags);
      res.status(201).json({ success: true, document: doc });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/knowledge/ingest/url", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/knowledge/ingest/url"))) return;

      const { knowledgeManager } = await import("../knowledge/KnowledgeManager.ts");
      const targetUrl = req.body?.url;
      const tags = Array.isArray(req.body?.tags) ? req.body.tags : [];
      if (!targetUrl) {
        return res.status(400).json({ error: "Missing 'url' parameter in request body." });
      }
      const doc = await knowledgeManager.ingestUrl(targetUrl, tags);
      res.status(201).json({ success: true, document: doc });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // Phase 14.6 — Safe Governed Document Ingestion -> Knowledge Proposals (NEVER direct memory/KG/vector writes)
  const handleDocumentLearnError = (res: any, e: any) => {
    const msg = e?.message || String(e);
    if (msg.includes("EMERGENCY_STOP_ACTIVE")) return res.status(503).json({ error: msg, blocked: true });
    if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) return res.status(423).json({ error: msg, blocked: true });
    if (msg.includes("FILE_TOO_LARGE")) return res.status(413).json({ error: msg, blocked: true });
    if (msg.includes("FILE_NOT_FOUND")) return res.status(404).json({ error: msg });
    if (
      msg.includes("PATH_TRAVERSAL_BLOCKED") ||
      msg.includes("SSRF_BLOCKED") ||
      msg.includes("UNAUTHORIZED_") ||
      msg.includes("FORBIDDEN_ROLE") ||
      msg.includes("PROJECT_")
    ) {
      return res.status(403).json({ error: msg, blocked: true });
    }
    if (
      msg.includes("DLP_SECRET_REJECTED") ||
      msg.includes("PROMPT_INJECTION_BLOCKED") ||
      msg.includes("MALICIOUS_DOCUMENT_BLOCKED") ||
      msg.includes("UNSUPPORTED_DOCUMENT_FORMAT") ||
      msg.includes("INVALID_DOCUMENT_FORMAT") ||
      msg.includes("INVALID_PATH") ||
      msg.includes("VALIDATION_FAILED")
    ) {
      return res.status(422).json({ error: msg, blocked: true });
    }
    return res.status(500).json({ error: sanitizeError(msg) });
  };

  const prepareDocumentLearnRequest = async (req: any, res: any, routeName: string) => {
    if (!assertWriteRoleAllowed(req, res)) return null;
    if (!(await assertSystemNotHalted(res, req.authContext.identityId, routeName))) return null;

    const body = req.body || {};
    if (
      body.approved === true ||
      body.isStepUpAuthenticated === true ||
      body.autoApprove === true ||
      body.bypassApproval === true ||
      body.ownerId !== undefined ||
      body.actorId !== undefined ||
      body.role !== undefined
    ) {
      res.status(403).json({
        error: "SPOOFED_TRUST_REJECTED: Approval, role, owner, and step-up trust fields must be authenticated server-side.",
        blocked: true,
      });
      return null;
    }

    let resolvedProjectId: string | undefined;
    let resolvedProjectName: string | undefined;
    const requestedProject =
      typeof body.projectId === "string" && body.projectId.trim().length > 0
        ? body.projectId.trim()
        : undefined;
    if (requestedProject) {
      const { resolveAuthoritativeProjectScope } = await import(
        "../projects/ProjectContinuityResolver.ts"
      );
      const projScope = await resolveAuthoritativeProjectScope({
        requestedProject,
        ownerId: req.authContext?.identityId,
        actorRole: req.authContext?.role,
        isLocal: req.authContext?.isLocal !== false,
        allowActiveFallback: false,
      });
      if (projScope.status === "rejected") {
        const status =
          projScope.errorCode === "PROJECT_UNAUTHORIZED"
            ? 403
            : projScope.errorCode === "PROJECT_NOT_FOUND"
              ? 404
              : 400;
        res.status(status).json({ error: projScope.reason, errorCode: projScope.errorCode });
        return null;
      }
      if (projScope.status === "resolved") {
        resolvedProjectId = projScope.projectName;
        resolvedProjectName = projScope.projectName;
      }
    }

    const { memoryManager } = await import("../memory/MemoryManager.ts");
    return {
      body,
      commonOpts: {
        ownerId: req.authContext.identityId,
        actorRole: req.authContext.role,
        sessionId: req.authContext.sessionId || `http_${req.authContext.identityId}`,
        projectId: resolvedProjectId,
        projectName: resolvedProjectName,
        isStepUpAuthenticated: Boolean(req.authContext.isStepUpAuthenticated),
        temporaryOnly: body.temporaryOnly === true,
        maxProposals: typeof body.maxProposals === "number" ? body.maxProposals : undefined,
        memoryManagerOverride: memoryManager,
      },
    };
  };

  const sendDocumentLearnResponse = async (req: any, res: any, result: any, toolName: string) => {
    const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
    const statusCode = result.status === "pending_approval" ? 202 : 200;
    const { sanitized } = outputDataFirewall.sanitizeResult(
      {
        ...result,
        requests: undefined,
        requestIds: Array.isArray(result.requests) ? result.requests.map((r: any) => r.id) : [],
      },
      {
        toolName,
        sessionId: req.authContext?.sessionId,
        ipAddress: req.authContext?.ipAddress,
      },
    );
    res.status(statusCode).json(sanitized);
  };

  app.post("/api/knowledge/learn/file", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const prepared = await prepareDocumentLearnRequest(req, res, "/api/knowledge/learn/file");
      if (!prepared) return;
      const { documentLearningBridge } = await import("../knowledge/DocumentLearningBridge.ts");
      const { knowledgeManager } = await import("../knowledge/KnowledgeManager.ts");
      const filePath = prepared.body.path;
      if (!filePath || typeof filePath !== "string") {
        return res.status(400).json({ error: "Missing 'path' parameter in request body." });
      }
      const result = await documentLearningBridge.ingestFileToProposals({
        filePath,
        workspaceRoot: knowledgeManager.getWorkspaceRoot(),
        ...prepared.commonOpts,
      });
      await sendDocumentLearnResponse(req, res, result, "knowledge_learn_file");
    } catch (e: any) {
      handleDocumentLearnError(res, e);
    }
  });

  app.post("/api/knowledge/learn/document", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const prepared = await prepareDocumentLearnRequest(req, res, "/api/knowledge/learn/document");
      if (!prepared) return;
      const { documentLearningBridge } = await import("../knowledge/DocumentLearningBridge.ts");
      const { content, contentBase64, documentName, format, fileExtension } = prepared.body;
      const result = await documentLearningBridge.ingestContentToProposals({
        content,
        contentBase64,
        documentName: typeof documentName === "string" && documentName.trim() ? documentName : "document.md",
        format,
        fileExtension,
        ...prepared.commonOpts,
      });
      await sendDocumentLearnResponse(req, res, result, "knowledge_learn_document");
    } catch (e: any) {
      handleDocumentLearnError(res, e);
    }
  });

  app.post("/api/knowledge/learn/url", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const prepared = await prepareDocumentLearnRequest(req, res, "/api/knowledge/learn/url");
      if (!prepared) return;
      const { documentLearningBridge } = await import("../knowledge/DocumentLearningBridge.ts");
      const targetUrl = prepared.body.url;
      if (!targetUrl || typeof targetUrl !== "string") {
        return res.status(400).json({ error: "Missing 'url' parameter in request body." });
      }
      const result = await documentLearningBridge.ingestUrlToProposals({
        url: targetUrl,
        ...prepared.commonOpts,
      });
      await sendDocumentLearnResponse(req, res, result, "knowledge_learn_url");
    } catch (e: any) {
      handleDocumentLearnError(res, e);
    }
  });

  app.delete("/api/knowledge/documents/:id", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/knowledge/documents/:id"))) return;

      const { knowledgeManager } = await import("../knowledge/KnowledgeManager.ts");
      const success = await knowledgeManager.deleteDocument(req.params.id);
      res.json({ success });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/knowledge/research/web", requireAuthenticatedClient, requireLlmRateLimit("knowledge:research_web", "expensive"), async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/knowledge/research/web"))) return;

      const { knowledgeManager } = await import("../knowledge/KnowledgeManager.ts");
      const query = (req.body?.query as string) || "";
      const maxResults = req.body?.maxResults ? Number(req.body.maxResults) : 5;
      const fetchTopContent = req.body?.fetchTopContent === true;
      const results = await knowledgeManager.researchWeb(query, { maxResults, fetchTopContent });
      res.json(results);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/knowledge/research/docs", requireAuthenticatedClient, requireLlmRateLimit("knowledge:research_docs", "expensive"), async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/knowledge/research/docs"))) return;

      const { knowledgeManager } = await import("../knowledge/KnowledgeManager.ts");
      const technology = (req.body?.technology as string) || "";
      const topic = (req.body?.topic as string) || "";
      const results = await knowledgeManager.fetchOfficialDocs(technology, topic);
      res.json(results);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/knowledge/freshness", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/knowledge/freshness", "read"))) {
        return;
      }
      const { knowledgeManager } = await import("../knowledge/KnowledgeManager.ts");
      const q = (req.query.q as string) || "";
      const rawProjectId =
        typeof req.query.projectId === "string" && req.query.projectId.trim()
          ? req.query.projectId.trim()
          : undefined;
      let resolvedProjectId: string | undefined;
      if (rawProjectId) {
        const { resolveAuthoritativeProjectScope } = await import(
          "../projects/ProjectContinuityResolver.ts"
        );
        const projScope = await resolveAuthoritativeProjectScope({
          requestedProject: rawProjectId,
          ownerId: req.authContext?.identityId,
          actorRole: req.authContext?.role,
          isLocal: req.authContext?.isLocal !== false,
          allowActiveFallback: false,
        });
        if (projScope.status === "rejected") {
          const status =
            projScope.errorCode === "PROJECT_UNAUTHORIZED"
              ? 403
              : projScope.errorCode === "PROJECT_NOT_FOUND"
                ? 404
                : 400;
          return res.status(status).json({
            ok: false,
            error: projScope.reason,
            errorCode: projScope.errorCode,
          });
        }
        if (projScope.status === "resolved") {
          resolvedProjectId = projScope.projectName;
        }
      }
      const report = await knowledgeManager.checkFreshness(q, {
        ownerId: req.authContext?.identityId,
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      });
      res.json(report);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Agent Planner REST API (Phase 5 + Stage 10.3 P2 + Phase 17.2) ───────
  const validatePlanRouteAccess = async (
    req: any,
    res: any,
    planId: string,
    requireWrite: boolean,
  ): Promise<{ plan: any; resolvedProjectId?: string } | null> => {
    const authCtx: AuthenticatedHttpContext = req.authContext;
    const role = String(authCtx?.role || "").toLowerCase();
    const actorId = authCtx?.identityId || "unknown";

    const { plannerCoordinator, resolveCanonicalProjectId } = await import("../planner/PlannerCoordinator.ts");
    const requestedProjectId = req.body?.projectId ?? req.query?.projectId;
    let resolvedProjectId: string | undefined;
    if (requestedProjectId !== undefined && requestedProjectId !== null && String(requestedProjectId).trim() !== "") {
      const resolution = await resolveCanonicalProjectId(requestedProjectId, {
        secContext: authCtx,
        requireAuthorizedContext: requireWrite,
      });
      if (resolution.status === "unauthorized") {
        res.status(403).json({ error: `FORBIDDEN_PROJECT_ACCESS: ${resolution.reason}` });
        return null;
      }
      if (resolution.status === "invalid") {
        res.status(404).json({ error: `INVALID_PROJECT_ID: ${resolution.reason}` });
        return null;
      }
      if (resolution.status === "resolved") {
        resolvedProjectId = resolution.projectId;
      }
    }

    const plan = await plannerCoordinator.getPlan(planId);
    if (!plan) {
      res.status(404).json({ error: "Plan not found." });
      return null;
    }

    if (plan.ownerId && role !== "admin" && plan.ownerId !== actorId) {
      res.status(403).json({ error: "FORBIDDEN_PLAN_OWNER: You do not own this task plan." });
      return null;
    }

    if (resolvedProjectId && plan.projectId !== resolvedProjectId) {
      res.status(403).json({ error: "CROSS_PROJECT_ACCESS_DENIED: Plan does not belong to the specified project." });
      return null;
    }

    return { plan, resolvedProjectId };
  };

  app.post("/api/planner/plan", requireAuthenticatedClient, requireLlmRateLimit("planner:plan", "expensive"), async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, "planner:plan"))) return;

      const { plannerCoordinator, resolveCanonicalProjectId } = await import("../planner/PlannerCoordinator.ts");
      const goal = (req.body?.goal as string) || "";
      if (!goal.trim()) return res.status(400).json({ error: "Goal text is required." });

      // Stage 10.3 P2: Explicit canonical project resolution with authenticated caller check.
      let resolvedProjectId: string | undefined;
      if (req.body?.projectId !== undefined && req.body?.projectId !== null) {
        const resolution = await resolveCanonicalProjectId(req.body.projectId, {
          secContext: req.authContext,
          requireAuthorizedContext: true,
        });
        if (resolution.status === "unauthorized") {
          return res.status(403).json({ error: `FORBIDDEN_PROJECT_ACCESS: ${resolution.reason}` });
        }
        if (resolution.status === "invalid") {
          return res.status(404).json({ error: `INVALID_PROJECT_ID: ${resolution.reason}` });
        }
        if (resolution.status === "resolved") {
          resolvedProjectId = resolution.projectId;
        }
      }

      const rawBudget =
        req.body?.budget && typeof req.body.budget === "object" && !Array.isArray(req.body.budget)
          ? req.body.budget
          : undefined;

      const plan = await plannerCoordinator.createPlan(goal, {
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        ownerId: actorId,
        ownerRole: req.authContext?.role,
        ...(rawBudget ? { budget: rawBudget } : {}),
      });
      res.status(201).json({
        planId: plan.id,
        status: plan.status,
        stepCount: plan.steps.length,
        goal: plan.goal.objective,
        category: plan.goal.category,
        requiresModification: plan.goal.requiresModification,
        projectId: plan.projectId,
        ownerId: plan.ownerId,
        budget: plan.budget,
        budgetUsage: plan.budgetUsage,
      });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/planner/plans", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      const role = String(authCtx?.role || "").toLowerCase();
      const requestedProjectId =
        typeof req.query?.projectId === "string" && req.query.projectId.trim()
          ? req.query.projectId.trim()
          : undefined;

      const { plannerCoordinator } = await import("../planner/PlannerCoordinator.ts");
      let plans = await plannerCoordinator.listPlans();
      if (role !== "admin") {
        plans = plans.filter((p) => p.ownerId === authCtx.identityId);
      }
      if (requestedProjectId) {
        plans = plans.filter((p) => p.projectId === requestedProjectId);
      }
      res.json({
        plans: plans.map((p) => ({
          id: p.id,
          status: p.status,
          goal: p.goal.objective,
          category: p.goal.category,
          stepCount: p.steps.length,
          completedSteps: p.steps.filter((s) => s.status === "completed").length,
          projectId: p.projectId,
          ownerId: p.ownerId,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        })),
        count: plans.length,
      });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/planner/plans/:id", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const access = await validatePlanRouteAccess(req, res, req.params.id, false);
      if (!access) return;
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const safePlan = sanitizeStructuredPayload(access.plan, outputDataFirewall, {
        toolName: "GET /api/planner/plans/:id",
        sessionId: req.authContext?.sessionId,
        ipAddress: req.authContext?.ipAddress,
      });
      res.json(safePlan);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/planner/plans/:id/execute", requireAuthenticatedClient, requireLlmRateLimit("planner:execute", "expensive"), async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, `planner:execute:${req.params.id}`))) return;

      const access = await validatePlanRouteAccess(req, res, req.params.id, true);
      if (!access) return;

      const { plannerCoordinator } = await import("../planner/PlannerCoordinator.ts");
      const plan = await plannerCoordinator.executePlan(req.params.id, {
        ...(access.resolvedProjectId ? { projectId: access.resolvedProjectId } : {}),
        ownerId: actorId,
        callerRole: req.authContext?.role,
      });
      res.json({
        planId: plan.id,
        status: plan.status,
        pendingCheckpointId: plan.pendingCheckpointId,
        completedSteps: plan.steps.filter((s) => s.status === "completed").length,
        totalSteps: plan.steps.length,
        budget: plan.budget,
        budgetUsage: plan.budgetUsage,
        verificationReport: plan.verificationReport || null,
      });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/planner/plans/:id/pause", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, `planner:pause:${req.params.id}`))) return;

      const access = await validatePlanRouteAccess(req, res, req.params.id, true);
      if (!access) return;

      const { plannerCoordinator } = await import("../planner/PlannerCoordinator.ts");
      const plan = await plannerCoordinator.pausePlan(req.params.id, {
        ...(access.resolvedProjectId ? { projectId: access.resolvedProjectId } : {}),
        ownerId: actorId,
        callerRole: req.authContext?.role,
      });
      res.json({ planId: plan.id, status: plan.status });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/planner/plans/:id/resume", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, `planner:resume:${req.params.id}`))) return;

      const access = await validatePlanRouteAccess(req, res, req.params.id, true);
      if (!access) return;

      const { plannerCoordinator } = await import("../planner/PlannerCoordinator.ts");
      const plan = await plannerCoordinator.resumePlan(req.params.id, {
        ...(access.resolvedProjectId ? { projectId: access.resolvedProjectId } : {}),
        ownerId: actorId,
        callerRole: req.authContext?.role,
      });
      res.json({ planId: plan.id, status: plan.status });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/planner/plans/:id/cancel", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const access = await validatePlanRouteAccess(req, res, req.params.id, true);
      if (!access) return;

      const reason =
        typeof req.body?.reason === "string" && req.body.reason.trim()
          ? req.body.reason.trim()
          : "Plan cancelled by operator";
      const { plannerCoordinator } = await import("../planner/PlannerCoordinator.ts");
      const plan = await plannerCoordinator.cancelPlan(req.params.id, reason, {
        ...(access.resolvedProjectId ? { projectId: access.resolvedProjectId } : {}),
      });
      if (!plan) {
        return res.status(404).json({ error: `Plan '${req.params.id}' not found.` });
      }
      res.json({
        planId: plan.id,
        status: plan.status,
        cancelledAt: plan.cancelledAt,
        cancellationReason: plan.cancellationReason,
      });
    } catch (e: any) {
      const msg = sanitizeError(e?.message || e);
      if (/Cannot cancel plan/i.test(msg)) {
        return res.status(409).json({ error: msg });
      }
      res.status(500).json({ error: msg });
    }
  });

  app.post("/api/planner/plans/:id/recover", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, `planner:recover:${req.params.id}`))) return;

      const access = await validatePlanRouteAccess(req, res, req.params.id, true);
      if (!access) return;

      const forceReconciliation =
        req.body?.forceReconciliation === true || req.body?.forceReconciliation === "true";
      const authorizeContinuationSteps = Array.isArray(req.body?.authorizeContinuationSteps)
        ? req.body.authorizeContinuationSteps.filter((s: unknown): s is string => typeof s === "string" && s.trim().length > 0)
        : undefined;

      const { plannerCoordinator } = await import("../planner/PlannerCoordinator.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      const result = await plannerCoordinator.recoverPlan(req.params.id, {
        ...(access.resolvedProjectId ? { projectId: access.resolvedProjectId } : {}),
        callerIdentity: actorId,
        callerRole: req.authContext?.role,
        forceReconciliation,
        authorizeContinuationSteps,
        securityContext: req.authContext,
      });

      securityAuditLogger.logEvent({
        eventType: result.recovered ? "TOOL_ALLOW" : "TOOL_BLOCKED",
        actor: {
          identityId: actorId,
          role: req.authContext?.role,
          ipAddress: req.authContext?.ipAddress || "127.0.0.1",
          sessionId: req.authContext?.sessionId,
          isLocal: req.authContext?.isLocal,
        },
        target: { toolName: "POST /api/planner/plans/:id/recover", resource: `planner:plan:${req.params.id}` },
        decision: result.recovered ? "ALLOW" : "BLOCK",
        reason: result.reason || `Recovery finished with status '${result.plan?.status || "unknown"}'.`,
        riskLevel: result.recovered ? "MEDIUM" : "HIGH",
      });

      if (!result.recovered) {
        const reasonText = result.reason || "Recovery failed.";
        if (/CROSS_PROJECT|CROSS_ROLE/i.test(reasonText)) {
          return res.status(403).json({ ...result, error: reasonText });
        }
        if (/PLAN_NOT_FOUND/i.test(reasonText)) {
          return res.status(404).json({ ...result, error: reasonText });
        }
        if (/EMERGENCY_STOP/i.test(reasonText)) {
          return res.status(503).json({ ...result, error: reasonText });
        }
        if (/SECURITY_LOCKDOWN/i.test(reasonText)) {
          return res.status(423).json({ ...result, error: reasonText });
        }
        return res.status(409).json({ ...result, error: reasonText });
      }

      const requiresHumanIntervention =
        result.unresolvedSteps.length > 0 ||
        result.plan?.status === "recovery_required" ||
        result.plan?.status === "waiting_for_approval" ||
        result.plan?.status === "outcome_unknown";

      res.status(200).json({
        recovered: true,
        planId: result.planId,
        status: result.plan?.status,
        version: result.plan?.version,
        lastSafeBoundary: result.lastSafeBoundary,
        unresolvedSteps: result.unresolvedSteps,
        requiresHumanIntervention,
        reason: result.reason,
        plan: result.plan
          ? {
              id: result.plan.id,
              status: result.plan.status,
              version: result.plan.version,
              projectId: result.plan.projectId,
              ownerId: result.plan.ownerId,
              pendingCheckpointId: result.plan.pendingCheckpointId,
              uncertainStepIds: result.plan.uncertainStepIds || [],
              stepCount: result.plan.steps.length,
              completedSteps: result.plan.steps.filter((s) => s.status === "completed").length,
            }
          : undefined,
      });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/planner/plans/:id/checkpoint", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, `planner:checkpoint:${req.params.id}`))) return;

      const { checkpointId, approved, userFeedback } = req.body || {};
      if (!checkpointId || approved === undefined) {
        return res.status(400).json({ error: "checkpointId and approved are required." });
      }

      const access = await validatePlanRouteAccess(req, res, req.params.id, true);
      if (!access) return;

      const { plannerCoordinator } = await import("../planner/PlannerCoordinator.ts");
      const plan = await plannerCoordinator.confirmCheckpoint(
        req.params.id,
        checkpointId,
        approved === true || approved === "true",
        userFeedback,
        {
          ...(access.resolvedProjectId ? { projectId: access.resolvedProjectId } : {}),
          ownerId: actorId,
          callerRole: req.authContext?.role,
        },
      );
      res.json({ planId: plan.id, status: plan.status, checkpointId, approved });
    } catch (e: any) {
      const msg = sanitizeError(e?.message || e);
      if (/not found|belongs to another|CROSS_PROJECT|PERMISSION_DENIED/i.test(msg)) {
        return res.status(403).json({ error: msg });
      }
      res.status(500).json({ error: msg });
    }
  });

  app.delete("/api/planner/plans/:id", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const actorId = req.authContext?.identityId || "unknown";
      if (!(await assertSystemNotHalted(res, actorId, `planner:delete:${req.params.id}`))) return;

      const access = await validatePlanRouteAccess(req, res, req.params.id, true);
      if (!access) return;

      const { plannerCoordinator } = await import("../planner/PlannerCoordinator.ts");
      const deleted = await plannerCoordinator.deletePlan(req.params.id, {
        ...(access.resolvedProjectId ? { projectId: access.resolvedProjectId } : {}),
        ownerId: actorId,
        callerRole: req.authContext?.role,
      });
      res.json({ success: deleted });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Proactive Companion REST API (Phase 6 — secured FINDING-AUD-03) ─────
  app.get("/api/companion/tasks", requireAuthenticatedClient, async (_req, res) => {
    try {
      const { companionCoordinator } = await import("../companion/CompanionCoordinator.ts");
      const tasks = await companionCoordinator.listTasks();
      res.json({ tasks, count: tasks.length });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/companion/tasks", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/companion/tasks"))) return;

      const { companionCoordinator } = await import("../companion/CompanionCoordinator.ts");
      const { name, type, intervalMs, delayMs, maxIterations, params } = req.body || {};
      if (!name || !type) {
        return res.status(400).json({ error: "'name' and 'type' are required fields." });
      }
      const task = await companionCoordinator.scheduleTask({
        name,
        type,
        intervalMs: intervalMs ? Number(intervalMs) : undefined,
        delayMs: delayMs ? Number(delayMs) : undefined,
        maxIterations: maxIterations ? Number(maxIterations) : undefined,
        params,
      });
      res.status(201).json(task);
    } catch (e: any) {
      res.status(400).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.delete("/api/companion/tasks/:id", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/companion/tasks/:id"))) return;

      const { companionCoordinator } = await import("../companion/CompanionCoordinator.ts");
      const task = await companionCoordinator.cancelTask(req.params.id);
      if (!task) return res.status(404).json({ error: `Task '${req.params.id}' not found.` });
      res.json({ success: true, task });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/companion/tasks/:id/pause", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/companion/tasks/:id/pause"))) return;

      const { companionCoordinator } = await import("../companion/CompanionCoordinator.ts");
      const task = await companionCoordinator.pauseTask(req.params.id);
      if (!task) return res.status(404).json({ error: `Task '${req.params.id}' not found.` });
      res.json(task);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/companion/tasks/:id/resume", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/companion/tasks/:id/resume"))) return;

      const { companionCoordinator } = await import("../companion/CompanionCoordinator.ts");
      const task = await companionCoordinator.resumeTask(req.params.id);
      if (!task) return res.status(404).json({ error: `Task '${req.params.id}' not found.` });
      res.json(task);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/companion/notifications", requireAuthenticatedClient, async (req, res) => {
    try {
      const { companionCoordinator } = await import("../companion/CompanionCoordinator.ts");
      const limit = req.query.limit ? Number(req.query.limit) : 50;
      const all = await companionCoordinator.listNotifications();
      res.json({ notifications: all.slice(0, limit), count: all.length });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/companion/notifications/:id/dismiss", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/companion/notifications/:id/dismiss"))) return;

      const { companionCoordinator } = await import("../companion/CompanionCoordinator.ts");
      const item = await companionCoordinator.dismissNotification(req.params.id);
      if (!item) return res.status(404).json({ error: `Notification '${req.params.id}' not found.` });
      res.json({ success: true, notification: item });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.delete("/api/companion/notifications", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/companion/notifications"))) return;

      const { companionCoordinator } = await import("../companion/CompanionCoordinator.ts");
      await companionCoordinator.clearNotifications();
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/companion/preferences", requireAuthenticatedClient, async (_req, res) => {
    try {
      const { companionCoordinator } = await import("../companion/CompanionCoordinator.ts");
      const prefs = await companionCoordinator.getPreferences();
      res.json(prefs);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.put("/api/companion/preferences", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/companion/preferences"))) return;

      const { companionCoordinator } = await import("../companion/CompanionCoordinator.ts");
      const updated = await companionCoordinator.updatePreferences(req.body || {});
      res.json(updated);
    } catch (e: any) {
      res.status(400).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/companion/check", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/companion/check"))) return;

      const { companionCoordinator } = await import("../companion/CompanionCoordinator.ts");
      const type = req.body?.type || "build";
      const targetUrl = req.body?.targetUrl;
      const result = await companionCoordinator.triggerCheck(type, targetUrl);
      res.json({ type, result });
    } catch (e: any) {
      res.status(400).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Retired Remote Companion Guard & Local Emergency Stop Auth ─────────

  const sendRetiredRemoteResponse = (res: any, feature: string) =>
    res.status(410).json({
      ok: false,
      success: false,
      retired: true,
      error: `REMOTE_FEATURE_RETIRED: ${feature} has been retired in desktop-only mode.`,
      errorCode: "REMOTE_FEATURE_RETIRED",
    });

  // Preserve ONLY local desktop Emergency Stop controls under /api/remote/emergency-stop*.
  // Retire every other /api/remote/* endpoint fail-closed with HTTP 410 REMOTE_FEATURE_RETIRED.
  app.use("/api/remote", (req: any, res: any, next: any) => {
    const subPath = req.path || "/";
    if (
      subPath === "/emergency-stop" ||
      subPath === "/emergency-stop/reset" ||
      subPath === "/emergency-stop/status"
    ) {
      return next();
    }
    return sendRetiredRemoteResponse(res, `/api/remote${subPath}`);
  });

  const requireLocalhostOrPairedDevice = async (req: any, res: any, next: () => void) => {
    const forwardedIp = req.headers["x-forwarded-for"];
    const ip = forwardedIp
      ? String(forwardedIp).split(",")[0].trim()
      : req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || "";
    const isLocal = !forwardedIp && (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" || ip === "localhost");

    if (!isLocal) {
      return res.status(403).json({ error: "Forbidden: Localhost access required in desktop-only mode." });
    }

    const auth = extractRequestAuth(req, res);
    if (!auth) return;
    const { token } = auth;

    // SEC-08 & SEC-11: Fail closed on unauthenticated access or retired remote tokens.
    if (!token) {
      return res.status(401).json({ error: "Unauthorized: Valid Bearer desktop operator token required." });
    }

    if (
      token.startsWith("sora_dev_") ||
      token.startsWith("mob_standalone_") ||
      token.startsWith("myraa_standalone_") ||
      token.startsWith("mob_")
    ) {
      return res.status(401).json({
        error: "REMOTE_FEATURE_RETIRED: Remote device tokens are retired in desktop-only mode.",
        errorCode: "REMOTE_FEATURE_RETIRED",
      });
    }

    if (token.startsWith("myraa_at_")) {
      const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");
      const opAuth = identityAuthManager.validateAccessToken(token, ip);
      if (
        opAuth.valid &&
        opAuth.session &&
        !opAuth.session.identityId?.startsWith("device:") &&
        !opAuth.session.identityId?.startsWith("standalone:")
      ) {
        req.operatorSession = opAuth.session;
        req.authContext = {
          identityId: opAuth.session.identityId,
          role: opAuth.session.role,
          sessionId: opAuth.session.sessionId,
          deviceId: opAuth.session.deviceId,
          ipAddress: ip,
          isLocal,
          isStepUpAuthenticated: Boolean(
            opAuth.session.isStepUpAuthenticated &&
              opAuth.session.stepUpExpiresAt &&
              Date.now() < opAuth.session.stepUpExpiresAt,
          ),
          authType: "operator",
        };
        req.remoteDevice = {
          id: opAuth.session.deviceId,
          name: "Local Operator Console",
          role: opAuth.session.role,
          deviceType: "desktop",
        };
        return next();
      }
      return res.status(401).json({ error: opAuth.error || "Unauthorized: Invalid or expired operator session token." });
    }

    return res.status(401).json({ error: "Unauthorized: Valid desktop operator token required." });
  };

  // Generate a new 5-minute pairing code (admin operator, paired admin device, or atomic first-device bootstrap)
  app.post("/api/remote/pair-code", async (req: any, res) => {
    try {
      const forwardedIp = req.headers["x-forwarded-for"];
      const ip = forwardedIp
        ? String(forwardedIp).split(",")[0].trim()
        : req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || "";

      const authHeader = req.headers.authorization || "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();

      const { remoteStore } = await import("../remote/RemoteStore.ts");
      const { pairingManager } = await import("../remote/PairingManager.ts");

      // 1. Authenticated Operator Token (myraa_at_...)
      if (token && token.startsWith("myraa_at_")) {
        const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");
        const opAuth = identityAuthManager.validateAccessToken(token, ip);
        if (!opAuth.valid || !opAuth.session) {
          return res.status(401).json({ error: opAuth.error || "Unauthorized: Invalid or expired operator token." });
        }
        if (opAuth.session.role !== "admin") {
          return res.status(403).json({ error: "Forbidden: Only admins can generate device pairing codes." });
        }
        const codeInfo = pairingManager.generatePairCode(ip, opAuth.session.identityId);
        return res.status(201).json(codeInfo);
      }

      // 2. Authenticated Remote Admin Device
      if (token) {
        const { remoteSecurityCoordinator } = await import("../security/RemoteSecurityCoordinator.ts");
        const auth = await remoteSecurityCoordinator.authenticateRemoteCredential(token, ip, req.headers["user-agent"]);
        if (!auth.authenticated || !auth.device) {
          return res.status(401).json({ error: auth.error || "Unauthorized: Invalid or revoked device token." });
        }
        if (auth.device.role !== "admin") {
          return res.status(403).json({ error: "Forbidden: Only admins can generate device pairing codes." });
        }
        const codeInfo = pairingManager.generatePairCode(ip, auth.device.ownerId || "local_operator");
        return res.status(201).json(codeInfo);
      }

      // 3. Atomic First-Device Bootstrap (when zero devices exist in database)
      const devices = await remoteStore.listDevices();
      if (devices.length === 0) {
        const bootstrapCode = await pairingManager.generateBootstrapPairCode(ip, "local_operator");
        return res.status(201).json(bootstrapCode);
      }

      // SEC-08: Unauthenticated loopback callers can NOT bypass once bootstrap is closed!
      return res.status(401).json({
        error: "Unauthorized: Admin authorization required to generate pair codes once devices are enrolled.",
      });
    } catch (e: any) {
      const msg = sanitizeError(e?.message || e);
      const status = msg.includes("BOOTSTRAP_CONFLICT")
        ? 409
        : msg.includes("BOOTSTRAP_CLOSED")
        ? 403
        : 500;
      return res.status(status).json({ error: msg });
    }
  });

  // Check active pairing code status
  app.get("/api/remote/pair-code/status", async (_req, res) => {
    try {
      const { pairingManager } = await import("../remote/PairingManager.ts");
      const { remoteStore } = await import("../remote/RemoteStore.ts");
      const status = pairingManager.getActivePairCode();
      const devices = await remoteStore.listDevices();
      res.json({
        active: status !== null,
        canBootstrap: devices.length === 0,
        ...(status || {}),
      });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // Pair a device using PIN
  app.post("/api/remote/pair", async (req, res) => {
    try {
      const { code, deviceName, deviceType } = req.body || {};
      if (!code || !deviceName) {
        return res.status(400).json({ error: "'code' and 'deviceName' are required fields." });
      }
      const clientIp = req.ip || req.socket?.remoteAddress || "unknown";
      const { pairingManager } = await import("../remote/PairingManager.ts");
      const result = await pairingManager.pairDevice({
        code,
        deviceName,
        deviceType,
        ipAddress: clientIp,
        userAgent: req.headers["user-agent"],
      });

      const { remoteSecurityCoordinator } = await import("../security/RemoteSecurityCoordinator.ts");
      const sessionResult = remoteSecurityCoordinator.createDeviceSession(
        result.device,
        clientIp,
        req.headers["user-agent"]
      );

      // SEC-11: Set HttpOnly, SameSite=Strict cookies for paired credentials
      setAuthCookies(res, {
        token: result.token,
        accessToken: sessionResult.tokens.accessToken,
        refreshToken: sessionResult.tokens.refreshToken,
      });

      res.status(201).json({
        success: true,
        device: {
          id: result.device.id,
          name: result.device.name,
          deviceType: result.device.deviceType,
          role: result.device.role,
          pairedAt: result.device.pairedAt,
          token: result.token,
        },
        token: result.token,
        deviceId: result.device.id,
        deviceRole: result.device.role,
        accessToken: sessionResult.tokens.accessToken,
        refreshToken: sessionResult.tokens.refreshToken,
        expiresInSeconds: sessionResult.tokens.expiresInSeconds,
      });
    } catch (e: any) {
      const msg = sanitizeError(e?.message || e);
      const status = msg.includes("PAIRING_LOCKED_OUT") ? 429 : 400;
      res.status(status).json({ error: msg });
    }
  });

  // Rotate session tokens with strict replay attack detection (Phase 17) & durable device token fallback
  app.post("/api/remote/token/refresh", async (req, res) => {
    try {
      const cookies = parseCookies(req);
      const refreshToken = req.body?.refreshToken || cookies["myraa_refresh_token"];
      const deviceToken = req.body?.deviceToken || cookies["myraa_device_token"];
      const forwardedIp = req.headers["x-forwarded-for"];
      const clientIp = forwardedIp
        ? String(forwardedIp).split(",")[0].trim()
        : req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || "unknown";

      if (!refreshToken && !deviceToken) {
        return res.status(400).json({ error: "Missing required 'refreshToken' or 'deviceToken' parameter." });
      }

      if (!req.body?.refreshToken && !req.body?.deviceToken && (cookies["myraa_refresh_token"] || cookies["myraa_device_token"])) {
        if (!validateCsrfProtection(req, res)) return;
      }

      const { remoteSecurityCoordinator } = await import("../security/RemoteSecurityCoordinator.ts");

      // 1. Refresh token flow (Primary rotating path)
      if (refreshToken) {
        try {
          const result = await remoteSecurityCoordinator.rotateSessionToken(refreshToken, clientIp);
          setAuthCookies(res, {
            accessToken: result.tokens.accessToken,
            refreshToken: result.tokens.refreshToken,
          });
          return res.json({
            success: true,
            accessToken: result.tokens.accessToken,
            refreshToken: result.tokens.refreshToken,
            expiresInSeconds: result.tokens.expiresInSeconds,
            tokenType: result.tokens.tokenType,
          });
        } catch (err: any) {
          const msg = sanitizeError(err?.message || err);
          const isReplay = msg.includes("REPLAY") || msg.includes("TOKEN_FAMILY_REVOKED");
          // Replay attacks MUST be rejected immediately with 403 and never fall through
          if (isReplay) {
            return res.status(403).json({ error: msg });
          }
          // If session or family not found (e.g. server restart) but deviceToken is present, fall through
          if (!deviceToken) {
            return res.status(401).json({ error: msg });
          }
        }
      }

      // 2. Durable device token flow (Fallback re-establishment or direct device token exchange)
      if (deviceToken) {
        const auth = await remoteSecurityCoordinator.authenticateRemoteCredential(
          deviceToken,
          clientIp,
          req.headers["user-agent"]
        );
        if (!auth.authenticated || !auth.device) {
          return res.status(401).json({ error: auth.error || "Device token invalid or revoked." });
        }
        const sessionResult = remoteSecurityCoordinator.createDeviceSession(
          auth.device,
          clientIp,
          req.headers["user-agent"]
        );
        setAuthCookies(res, {
          accessToken: sessionResult.tokens.accessToken,
          refreshToken: sessionResult.tokens.refreshToken,
        });
        return res.json({
          success: true,
          accessToken: sessionResult.tokens.accessToken,
          refreshToken: sessionResult.tokens.refreshToken,
          expiresInSeconds: sessionResult.tokens.expiresInSeconds,
          tokenType: sessionResult.tokens.tokenType,
        });
      }

      return res.status(400).json({ error: "Unable to refresh session." });
    } catch (e: any) {
      const msg = sanitizeError(e?.message || e);
      const isReplay = msg.includes("REPLAY") || msg.includes("TOKEN_FAMILY_REVOKED");
      const status = isReplay ? 403 : 401;
      return res.status(status).json({ error: msg });
    }
  });

  // Revoke paired device via POST (Phase 16/17 client contract)
  app.post("/api/remote/revoke", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.body?.deviceId || req.remoteDevice?.id;
      if (!deviceId) {
        return res.status(400).json({ error: "Missing required 'deviceId' parameter." });
      }
      if (req.remoteDevice && req.remoteDevice.role !== "admin" && req.remoteDevice.id !== deviceId) {
        return res.status(403).json({ error: "Forbidden: Only admins, localhost, or the device itself can revoke paired devices." });
      }
      const { remoteSecurityCoordinator } = await import("../security/RemoteSecurityCoordinator.ts");
      const success = await remoteSecurityCoordinator.revokeRemoteDevice(deviceId, req.body?.reason || "Revoked via API");
      if (!success) {
        return res.status(404).json({ error: `Device '${deviceId}' not found.` });
      }
      res.json({ success: true, message: `Device '${deviceId}' revoked.` });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // List paired devices (strips token hash)
  app.get("/api/remote/devices", requireLocalhostOrPairedDevice, async (_req, res) => {
    try {
      const { remoteStore } = await import("../remote/RemoteStore.ts");
      const devices = await remoteStore.listDevices();
      const safeDevices = devices.map((d) => ({
        id: d.id,
        name: d.name,
        deviceType: d.deviceType,
        role: d.role,
        pairedAt: d.pairedAt,
        lastSeenAt: d.lastSeenAt,
        revoked: d.revoked,
        revokedAt: d.revokedAt,
      }));
      res.json({ devices: safeDevices, count: safeDevices.length });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // Revoke a paired device
  app.delete("/api/remote/devices/:id", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      if (req.remoteDevice && req.remoteDevice.role !== "admin" && req.remoteDevice.id !== req.params.id) {
        return res.status(403).json({ error: "Forbidden: Only admins, localhost, or the device itself can revoke paired devices." });
      }
      const { remoteSessionManager } = await import("../remote/RemoteSessionManager.ts");
      const success = await remoteSessionManager.revokeDevice(req.params.id, req.body?.reason || "Revoked via API");
      if (!success) {
        return res.status(404).json({ error: `Device '${req.params.id}' not found.` });
      }
      if (req.remoteDevice?.id === req.params.id || req.operatorSession?.deviceId === req.params.id) {
        clearAuthCookies(res);
      }
      res.json({ success: true, message: `Device '${req.params.id}' revoked.` });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/remote/logout & POST /api/auth/logout — Explicit Session Logout (SEC-14)
  const handleSessionLogout = async (req: any, res: any) => {
    try {
      const auth = extractRequestAuth(req, res);
      const token = auth?.token;
      let sessionId = (req as any).operatorSession?.sessionId || (req as any).authContext?.sessionId;
      let deviceId = (req as any).remoteDevice?.id || (req as any).operatorSession?.deviceId;

      const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");

      if (!sessionId && token && token.startsWith("myraa_at_")) {
        const validation = identityAuthManager.validateAccessToken(token, req.ip);
        if (validation.session) {
          sessionId = validation.session.sessionId;
          deviceId = deviceId || validation.session.deviceId;
        }
      }

      if (sessionId) {
        identityAuthManager.revokeSession(sessionId, "Explicit user logout");
        const { remoteSessionManager } = await import("../remote/RemoteSessionManager.ts");
        remoteSessionManager.terminateSession(sessionId, "User logout");
      }

      if (deviceId) {
        const { remoteStore } = await import("../remote/RemoteStore.ts");
        await remoteStore.deleteSessionSnapshot(deviceId).catch(() => {});
      }

      clearAuthCookies(res);
      res.status(200).json({ success: true, message: "Logged out successfully." });
    } catch {
      clearAuthCookies(res);
      res.status(200).json({ success: true, message: "Logged out." });
    }
  };

  app.post("/api/remote/logout", handleSessionLogout);
  app.post("/api/auth/logout", handleSessionLogout);

  // Update a paired device's role (localhost admin operator only)
  app.patch("/api/remote/devices/:id/role", requireLocalhost, requireOperatorSessionMiddleware, async (req: any, res) => {
    try {
      if (req.operatorSession?.role !== "admin") {
        return res.status(403).json({ error: "Forbidden: Admin role required to update device roles." });
      }
      const { role } = req.body || {};
      const validRoles = ["read_only", "standard", "admin"];
      if (!validRoles.includes(role)) {
        return res.status(400).json({ error: `Invalid role '${role}'. Must be one of: ${validRoles.join(", ")}` });
      }
      const { remoteStore } = await import("../remote/RemoteStore.ts");
      const device = await remoteStore.getDevice(req.params.id);
      if (!device) return res.status(404).json({ error: `Device '${req.params.id}' not found.` });
      device.role = role;
      await remoteStore.saveDevice(device);
      res.json({ success: true, device: { id: device.id, name: device.name, role: device.role } });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // Get current caller session profile
  app.get("/api/remote/session", requireLocalhostOrPairedDevice, async (req: any, res) => {
    if (req.operatorSession) {
      return res.json({
        type: "operator",
        role: req.operatorSession.role,
        session: {
          sessionId: req.operatorSession.sessionId,
          identityId: req.operatorSession.identityId,
          role: req.operatorSession.role,
          deviceId: req.operatorSession.deviceId,
        },
      });
    }
    if (req.remoteDevice) {
      return res.json({
        type: "remote_device",
        role: req.remoteDevice.role,
        device: {
          id: req.remoteDevice.id,
          name: req.remoteDevice.name,
          role: req.remoteDevice.role,
          deviceType: req.remoteDevice.deviceType,
        },
      });
    }
    return res.status(401).json({ error: "Unauthorized: Valid operator or device session required." });
  });

  // Safe Connection & Session Observability Endpoint (never exposes credentials)
  app.get("/api/remote/connection-status", async (req: any, res) => {
    try {
      const forwardedIp = req.headers["x-forwarded-for"];
      const clientIp = forwardedIp
        ? String(forwardedIp).split(",")[0].trim()
        : req.ip || req.socket?.remoteAddress || "127.0.0.1";
      const isLocal =
        !forwardedIp &&
        (clientIp === "127.0.0.1" || clientIp === "::1" || clientIp === "::ffff:127.0.0.1");

      const authHeader = req.headers.authorization;
      const rawToken =
        typeof authHeader === "string" && authHeader.startsWith("Bearer ")
          ? authHeader.slice(7).trim()
          : "";

      const { remoteSessionManager } = await import("../remote/RemoteSessionManager.ts");
      const { remoteSecurityCoordinator } = await import("../security/RemoteSecurityCoordinator.ts");
      const { remoteStore } = await import("../remote/RemoteStore.ts");
      const { pairingManager } = await import("../remote/PairingManager.ts");
      const { getAccessTokenExpiryInfo, parseTokenPayload } = await import("../../frontend/lib/remoteAuth.ts");

      if (rawToken) {
        const expiryInfo = getAccessTokenExpiryInfo(rawToken);
        const auth = await remoteSecurityCoordinator.authenticateRemoteCredential(
          rawToken,
          clientIp,
          req.headers["user-agent"],
        );

        if (auth.authenticated && auth.device) {
          const status = await remoteSessionManager.getConnectionStatus({
            deviceId: auth.device.id,
            authenticated: true,
            deviceAuthorized: !auth.device.revoked,
            accessTokenExpiry: expiryInfo.expiresAtIso,
          });
          return res.json(status);
        }

        // Token was invalid, expired, or revoked — extract safe deviceId if possible for diagnostics
        let candidateDeviceId: string | undefined;
        if (rawToken.startsWith("myraa_at_")) {
          const parsed = parseTokenPayload(rawToken);
          if (parsed?.did && typeof parsed.did === "string") {
            candidateDeviceId = parsed.did;
          }
        } else if (rawToken.startsWith("sora_dev_")) {
          const verified = pairingManager.verifyDeviceToken(rawToken);
          if (verified.deviceId) {
            candidateDeviceId = verified.deviceId;
          }
        }

        const storedDevice = candidateDeviceId
          ? await remoteStore.getDevice(candidateDeviceId)
          : undefined;
        const deviceAuthorized = Boolean(storedDevice && !storedDevice.revoked);

        const status = await remoteSessionManager.getConnectionStatus({
          deviceId: candidateDeviceId,
          authenticated: false,
          deviceAuthorized,
          accessTokenExpiry: expiryInfo.expiresAtIso,
          failureReason: auth.error || (expiryInfo.isExpired ? "TOKEN_EXPIRED" : "UNAUTHORIZED"),
        });
        if (expiryInfo.isExpired && status.connectionState === "DISCONNECTED") {
          status.connectionState = "AUTH_EXPIRED";
          status.lastFailureClass = "AUTH_EXPIRED";
        }
        return res.json(status);
      }

      if (isLocal) {
        const queryDeviceId = typeof req.query?.deviceId === "string" ? req.query.deviceId : undefined;
        const activeSessions = remoteSessionManager.getActiveSessions();
        const targetDeviceId = queryDeviceId || activeSessions[0]?.deviceId || "local_desktop";
        const status = await remoteSessionManager.getConnectionStatus({
          deviceId: targetDeviceId,
          authenticated: true,
          deviceAuthorized: true,
          accessTokenExpiry: null,
        });
        return res.json(status);
      }

      const status = await remoteSessionManager.getConnectionStatus({
        authenticated: false,
        deviceAuthorized: false,
        accessTokenExpiry: null,
      });
      return res.json(status);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Phase 19 Android Capability Execution Endpoint ─────────────────────
  // POST /api/remote/capability/execute — Execute a native Android capability
  app.post("/api/remote/capability/execute", requireLocalhostOrPairedDevice, requireLlmRateLimit("remote:capability", "standard"), async (req: any, res) => {
    try {
      const { capability, args, confirmationToken } = req.body || {};
      if (!capability || typeof capability !== "string") {
        return res.status(400).json({ error: "Missing required 'capability' string parameter." });
      }

      const deviceId = req.remoteDevice?.id || req.body?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || "admin";
      const isLocal = !req.remoteDevice;

      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const { remoteCapabilityDispatcher } = await import("../remote/RemoteCapabilityDispatcher.ts");
      const result = await remoteCapabilityDispatcher.dispatchCapability(
        deviceId,
        capability,
        args || {},
        secContext,
        confirmationToken
      );

      if (!result.ok) {
        const status = result.blocked ? (result.decision?.decision === "REQUIRE_CONFIRMATION" ? 428 : 403) : 400;
        return res.status(status).json({
          success: false,
          error: result.error,
          blocked: result.blocked,
          requiresConfirmation: result.requiresConfirmation,
          confirmationToken: result.confirmationToken,
          decision: result.decision,
        });
      }

      res.json({
        success: true,
        capability,
        deviceId,
        dispatched: result.dispatched,
        result: result.result,
        decision: result.decision,
      });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Phase 24 Shared MYRAA Memory REST API ──────────────────────────────

  // GET /api/remote/memory — List canonical shared memories (FINDING-AUD-03)
  app.get("/api/remote/memory", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const authCtx = req.authContext as AuthenticatedHttpContext | undefined;
      if (!authCtx || !authCtx.identityId) {
        return res.status(401).json({ error: "UNAUTHORIZED: Authenticated client context required." });
      }

      const deviceId = authCtx.deviceId || authCtx.identityId;
      const role = authCtx.role;
      const isLocal = authCtx.authType === "operator" && authCtx.isLocal;
      const secContext = {
        identityId: authCtx.identityId,
        role: role as any,
        ipAddress: authCtx.ipAddress,
        deviceId,
        isLocal,
      };

      const {
        category,
        includeArchived,
        includeNeedsRevalidation,
        projectId,
        knowledgeType,
      } = req.query as Record<string, string | undefined>;
      const { sharedMemoryManager } = await import("../memory/SharedMemoryManager.ts");
      const memories = await sharedMemoryManager.listMemories(
        {
          category: category as any,
          includeArchived: includeArchived === "true",
          includeNeedsRevalidation: includeNeedsRevalidation !== "false",
        },
        secContext,
      );

      // Apply sensitive-category filtering (identity/credentials/behavior require step-up and non-read-only role)
      // and enforce ownership + project + approved-research isolation boundaries.
      const isReadOnlyRole = READ_ONLY_ROLES.has(String(authCtx.role || "").toLowerCase());
      const isLocalAdmin = Boolean(
        authCtx.authType === "operator" && authCtx.isLocal && authCtx.role === "admin",
      );
      const effectiveAuthCtx: AuthenticatedHttpContext = isReadOnlyRole
        ? { ...authCtx, isStepUpAuthenticated: false }
        : authCtx;
      const requestedProjectId = projectId?.trim() || "";
      const requestedKnowledgeType = knowledgeType?.trim() || "";
      const categoryFiltered = filterSensitiveMemoriesForCaller(memories, effectiveAuthCtx);
      const permitted = categoryFiltered.filter((m) => {
        const memOwnerId = (m as any).ownerId as string | undefined;
        if (
          memOwnerId &&
          memOwnerId !== "default" &&
          memOwnerId !== "system" &&
          memOwnerId !== authCtx.identityId &&
          (!authCtx.ownerId || memOwnerId !== authCtx.ownerId) &&
          !isLocalAdmin
        ) {
          return false;
        }
        const memAny = m as any;
        if (requestedKnowledgeType && memAny.knowledgeType !== requestedKnowledgeType) {
          return false;
        }
        if (memAny.knowledgeType === "research_knowledge") {
          // Enforce approved-only retrieval for remote / Android callers
          if (memAny.status === "pending_approval" || memAny.verificationStatus === "unverified") {
            return false;
          }
          const memProjectId = typeof memAny.projectId === "string" ? memAny.projectId.trim() : "";
          const memScope = memAny.memoryScope;
          if (requestedProjectId) {
            if (memProjectId && memProjectId !== requestedProjectId) return false;
            if (!memProjectId && memScope === "project") return false;
          } else if (memScope === "project" && memProjectId) {
            return false;
          }
        } else if (requestedProjectId) {
          const memProjectId = typeof memAny.projectId === "string" ? memAny.projectId.trim() : "";
          if (memProjectId && memProjectId !== requestedProjectId) return false;
        }
        return true;
      });

      const { attachFreshnessMetadata } = await import("../memory/MemoryFreshnessEngine.ts");
      res.json(attachFreshnessMetadata(permitted));
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // POST /api/remote/memory — Create a shared memory record (FINDING-AUD-03, FINDING-AUD-07)
  app.post("/api/remote/memory", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/remote/memory"))) return;

      const deviceId = req.authContext.deviceId || req.authContext.identityId;
      const canonicalOwnerId = req.authContext.ownerId || req.authContext.identityId;
      const isLocal = req.authContext.authType === "operator";

      const { category, text, key, importance, confidence, source, expiresAt, clientMutationId } = req.body || {};
      if (!category || !text) {
        return res.status(400).json({ error: "Category and text parameters are required." });
      }

      const { isDlpClean } = await import("../memory/SharedMemoryManager.ts");
      if (!isDlpClean(String(text)) || (key && !isDlpClean(String(key)))) {
        return res.status(422).json({ error: "DLP_SECRET_REJECTED: Secrets or credentials cannot be stored in shared memory.", blocked: true });
      }

      const { contentSanitizer } = await import("../security/ContentSanitizer.ts");
      if (contentSanitizer.scanForPromptInjection(String(text)).hasInjectionAttempt) {
        return res.status(422).json({ error: "PROMPT_INJECTION_BLOCKED: Memory content contains unsafe prompt-injection patterns.", blocked: true });
      }

      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const proposal = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          category,
          text,
          key,
          importance,
          confidence,
          source: source ?? (isLocal ? "system_generated" : "user_explicit"),
          expiresAt,
          ownerId: canonicalOwnerId,
          deviceId,
          deviceType: isLocal ? "desktop" : "android",
          clientMutationId,
        },
        reason: "Remote companion memory creation",
        confidence: typeof confidence === "number" ? confidence : 0.85,
        source: isLocal ? "system_generated" : "user_explicit",
        userId: canonicalOwnerId,
        provenance: `device:${deviceId}`,
        sessionId: req.authContext.sessionId,
        actorRole: req.authContext.role,
        isStepUpAuthenticated: req.authContext.isStepUpAuthenticated,
        originDeviceId: deviceId,
        originAuthType: req.authContext.authType,
      } as any);

      res.status(202).json({
        status: "pending_approval",
        requestId: proposal.id,
        message: "Proposal queued. Awaiting desktop operator confirmation.",
      });
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("DLP_SECRET_REJECTED") || msg.includes("PROMPT_INJECTION_BLOCKED")) {
        return res.status(422).json({ error: msg, blocked: true });
      }
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // GET /api/remote/memory/search — Search shared memories
  app.get("/api/remote/memory/search", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const deviceId = req.authContext.deviceId || req.authContext.identityId;
      const canonicalOwnerId = req.authContext.ownerId || req.authContext.identityId;
      const role = req.authContext.role;
      const isLocal = req.authContext.authType === "operator";
      const isLocalAdmin = Boolean(req.authContext.authType === "operator" && req.authContext.isLocal && role === "admin");
      const secContext = {
        identityId: deviceId,
        role: role as any,
        ipAddress: req.authContext.ipAddress,
        deviceId,
        isLocal,
      };

      const {
        q,
        category,
        importance,
        confidence,
        source,
        limit,
        includeArchived,
        includeNeedsRevalidation,
        projectId,
        knowledgeType,
      } = req.query as Record<string, string>;

      const requestedProjectId = projectId?.trim() || "";
      const requestedKnowledgeType = knowledgeType?.trim() || "";
      const { sharedMemoryManager } = await import("../memory/SharedMemoryManager.ts");
      const results = await sharedMemoryManager.searchMemories(
        {
          query: q,
          categories: category ? [category as any] : undefined,
          minImportance: importance as any,
          minConfidence: confidence as any,
          source: source as any,
          limit: limit ? parseInt(limit, 10) : 20,
          includeArchived: includeArchived === "true",
          includeNeedsRevalidation: includeNeedsRevalidation !== "false",
          ...(requestedProjectId ? { projectId: requestedProjectId } : {}),
          ownerId: isLocalAdmin ? undefined : canonicalOwnerId,
          ownerAliases: isLocalAdmin
            ? undefined
            : Array.from(new Set([deviceId, "default", "system"].filter(Boolean))),
          includeShared: true,
          isExternal: false,
          isStepUpAuthenticated: Boolean(req.authContext?.isStepUpAuthenticated),
        },
        secContext,
      );

      const { attachFreshnessMetadata } = await import("../memory/MemoryFreshnessEngine.ts");
      const visible = filterSensitiveMemoriesForCaller(results, req.authContext).filter((m: any) => {
        if (requestedKnowledgeType && m.knowledgeType !== requestedKnowledgeType) {
          return false;
        }
        if (m.knowledgeType === "research_knowledge") {
          if (m.status === "pending_approval" || m.verificationStatus === "unverified") {
            return false;
          }
          const memProjectId = typeof m.projectId === "string" ? m.projectId.trim() : "";
          if (requestedProjectId) {
            if (memProjectId && memProjectId !== requestedProjectId) return false;
            if (!memProjectId && m.memoryScope === "project") return false;
          } else if (m.memoryScope === "project" && memProjectId) {
            return false;
          }
        }
        return true;
      });
      res.json(attachFreshnessMetadata(visible));
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // PATCH /api/remote/memory/:id — Partial update via governed proposal
  app.patch("/api/remote/memory/:id", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/remote/memory/:id"))) return;

      const { id } = req.params;
      const deviceId = req.authContext.deviceId || req.authContext.identityId;
      const canonicalOwnerId = req.authContext.ownerId || req.authContext.identityId;
      const isLocal = req.authContext.authType === "operator";

      const {
        text,
        key,
        importance,
        confidence,
        status,
        expiresAt,
        clientMutationId,
        clientVersion,
        expectedVersion,
      } = req.body || {};

      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const existing = await memoryManager.getMemory(id);
      if (!existing) {
        return res.status(404).json({ error: "Memory not found." });
      }
      if (
        existing.ownerId &&
        existing.ownerId !== "default" &&
        existing.ownerId !== "system" &&
        existing.ownerId !== canonicalOwnerId &&
        existing.ownerId !== deviceId
      ) {
        return res.status(403).json({
          error: `UNAUTHORIZED_MEMORY_OWNER: Device is not authorized to update memory '${id}'.`,
        });
      }

      const { isDlpClean } = await import("../memory/SharedMemoryManager.ts");
      if ((text && !isDlpClean(String(text))) || (key && !isDlpClean(String(key)))) {
        return res.status(422).json({ error: "DLP_SECRET_REJECTED: Secrets or credentials cannot be stored in shared memory.", blocked: true });
      }

      const { contentSanitizer } = await import("../security/ContentSanitizer.ts");
      if (text && contentSanitizer.scanForPromptInjection(String(text)).hasInjectionAttempt) {
        return res.status(422).json({ error: "PROMPT_INJECTION_BLOCKED: Memory content contains unsafe prompt-injection patterns.", blocked: true });
      }

      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const proposal = await governingMemoryGate.requestWrite({
        action: "UPDATE",
        proposedMemory: {
          id,
          category: existing.category,
          text,
          key,
          importance,
          confidence,
          status,
          expiresAt,
          deviceId,
          deviceType: isLocal ? "desktop" : "android",
          clientMutationId,
        },
        reason: "Remote companion memory update",
        confidence: 0.85,
        source: isLocal ? "system_generated" : "user_explicit",
        userId: canonicalOwnerId,
        provenance: `device:${deviceId}`,
        sessionId: req.authContext.sessionId,
        actorRole: req.authContext.role,
        isStepUpAuthenticated: req.authContext.isStepUpAuthenticated,
        originDeviceId: deviceId,
        originAuthType: req.authContext.authType,
        expectedVersion: expectedVersion ?? clientVersion ?? existing.version,
      } as any);

      res.status(202).json({
        status: "pending_approval",
        action: "UPDATE",
        requestId: proposal.id,
        message: "Update proposal queued. Awaiting desktop operator confirmation.",
      });
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("DLP_SECRET_REJECTED") || msg.includes("PROMPT_INJECTION_BLOCKED")) {
        return res.status(422).json({ error: msg, blocked: true });
      }
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // DELETE /api/remote/memory/:id — Governed delete proposal
  app.delete("/api/remote/memory/:id", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/remote/memory/:id"))) return;

      const { id } = req.params;
      const deviceId = req.authContext.deviceId || req.authContext.identityId;
      const canonicalOwnerId = req.authContext.ownerId || req.authContext.identityId;
      const isLocal = req.authContext.authType === "operator";

      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const existing = await memoryManager.getMemory(id);
      if (!existing) {
        return res.status(404).json({ error: "Memory not found." });
      }
      if (
        existing.ownerId &&
        existing.ownerId !== "default" &&
        existing.ownerId !== "system" &&
        existing.ownerId !== canonicalOwnerId &&
        existing.ownerId !== deviceId
      ) {
        return res.status(403).json({
          error: `UNAUTHORIZED_MEMORY_OWNER: Device is not authorized to delete memory '${id}'.`,
        });
      }

      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const proposal = await governingMemoryGate.requestWrite({
        action: "DELETE",
        proposedMemory: {
          id,
          category: existing.category,
          text: existing.text,
          key: existing.key,
          deviceId,
          deviceType: isLocal ? "desktop" : "android",
        },
        reason: `Remote companion memory deletion for ${id}`,
        confidence: 0.85,
        source: isLocal ? "system_generated" : "user_explicit",
        userId: canonicalOwnerId,
        provenance: `device:${deviceId}`,
        sessionId: req.authContext.sessionId,
        actorRole: req.authContext.role,
        isStepUpAuthenticated: req.authContext.isStepUpAuthenticated,
        originDeviceId: deviceId,
        originAuthType: req.authContext.authType,
        expectedVersion: req.body?.expectedVersion ?? existing.version,
      } as any);

      res.status(202).json({
        status: "pending_approval",
        action: "DELETE",
        requestId: proposal.id,
        message: "Deletion proposal queued. Awaiting desktop operator confirmation.",
      });
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // POST /api/remote/memory/sync — Batch offline sync with DLP, injection, ES, Lockdown & category binding
  app.post("/api/remote/memory/sync", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/remote/memory/sync"))) return;

      // Never trust client-supplied deviceId or ownerId for actor attribution
      const deviceId = req.authContext.deviceId || req.authContext.identityId;
      const canonicalOwnerId = req.authContext.ownerId || req.authContext.identityId;
      const isLocal = req.authContext.authType === "operator";

      const { mutations } = req.body || {};
      if (!Array.isArray(mutations)) {
        return res.status(400).json({ error: "Required 'mutations' array parameter missing." });
      }

      const { isDlpClean } = await import("../memory/SharedMemoryManager.ts");
      const { contentSanitizer } = await import("../security/ContentSanitizer.ts");
      const { memoryManager } = await import("../memory/MemoryManager.ts");
      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");

      // Pre-validate every mutation for DLP and prompt injection before queueing any
      for (const mut of mutations) {
        const mutText = mut?.mutation?.text ?? mut?.data?.text;
        const mutKey = mut?.mutation?.key ?? mut?.data?.key;
        if ((mutText && !isDlpClean(String(mutText))) || (mutKey && !isDlpClean(String(mutKey)))) {
          return res.status(422).json({
            error: "DLP_SECRET_REJECTED: Batch sync contains secret or credential material.",
            blocked: true,
          });
        }
        if (mutText && contentSanitizer.scanForPromptInjection(String(mutText)).hasInjectionAttempt) {
          return res.status(422).json({
            error: "PROMPT_INJECTION_BLOCKED: Batch sync contains unsafe prompt-injection patterns.",
            blocked: true,
          });
        }
      }

      const proposals = [];
      for (const mut of mutations) {
        const mutType = String(mut.type || mut.mutationType || "create").toLowerCase();
        const action = mutType === "delete" ? "DELETE" : mutType === "update" ? "UPDATE" : "CREATE";
        const mutPayload = mut.mutation || mut.data || {};
        let existingCategory = mutPayload.category;
        let expectedVersion = mut.expectedVersion ?? mut.clientVersion;

        if ((action === "UPDATE" || action === "DELETE") && mut.memoryId) {
          const existing = await memoryManager.getMemory(mut.memoryId);
          if (existing) {
            if (
              existing.ownerId &&
              existing.ownerId !== "default" &&
              existing.ownerId !== "system" &&
              existing.ownerId !== canonicalOwnerId &&
              existing.ownerId !== deviceId
            ) {
              return res.status(403).json({
                error: `UNAUTHORIZED_MEMORY_OWNER: Device is not authorized to mutate memory '${mut.memoryId}'.`,
              });
            }
            existingCategory = existing.category;
            if (expectedVersion === undefined) expectedVersion = existing.version;
          }
        }

        const proposal = await governingMemoryGate.requestWrite({
          action: action,
          proposedMemory: {
            id: mut.memoryId,
            ...mutPayload,
            ...(existingCategory ? { category: existingCategory } : {}),
            ...(action === "CREATE" ? { ownerId: canonicalOwnerId } : {}),
            deviceId,
            deviceType: isLocal ? "desktop" : "android",
          },
          reason: `Batch sync offline mutation (${action})`,
          confidence: 0.85,
          source: isLocal ? "system_generated" : "user_explicit",
          userId: canonicalOwnerId,
          provenance: `sync:${deviceId}`,
          sessionId: req.authContext.sessionId,
          actorRole: req.authContext.role,
          isStepUpAuthenticated: req.authContext.isStepUpAuthenticated,
          originDeviceId: deviceId,
          originAuthType: req.authContext.authType,
          expectedVersion,
        } as any);
        proposals.push(proposal.id);
      }

      res.status(202).json({
        status: "pending_approval",
        queuedCount: proposals.length,
        requestIds: proposals,
        message: "Batch sync proposals queued for desktop operator confirmation.",
      });
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("DLP_SECRET_REJECTED") || msg.includes("PROMPT_INJECTION_BLOCKED")) {
        return res.status(422).json({ error: msg, blocked: true });
      }
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // ── Phase 25 — Cross-Device Handoff REST API ────────────────────────────

  // POST /api/remote/handoff — Create handoff snapshot
  app.post("/api/remote/handoff", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const { crossDeviceHandoffManager } = await import("../handoff/CrossDeviceHandoffManager.ts");
      const result = await crossDeviceHandoffManager.createHandoff(req.body || {}, secContext);
      if (!result.success) {
        if (result.errorCode === "DLP_SECRET_REJECTED") {
          return res.status(400).json(result);
        }
        return res.status(400).json(result);
      }
      res.status(201).json(result);
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // GET /api/remote/handoff — List available handoffs for calling device
  app.get("/api/remote/handoff", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const { status, targetDeviceId, sourceDeviceId } = req.query;
      const { crossDeviceHandoffManager } = await import("../handoff/CrossDeviceHandoffManager.ts");
      const handoffs = await crossDeviceHandoffManager.listAvailableHandoffs(
        {
          status: status as any,
          targetDeviceId: targetDeviceId as string,
          sourceDeviceId: sourceDeviceId as string,
        },
        secContext,
      );
      res.json(handoffs);
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // GET /api/remote/handoff/:id — Get details of a single handoff
  app.get("/api/remote/handoff/:id", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const { crossDeviceHandoffManager } = await import("../handoff/CrossDeviceHandoffManager.ts");
      const handoff = await crossDeviceHandoffManager.getHandoff(req.params.id, secContext);
      if (!handoff) {
        return res.status(404).json({ error: `Handoff '${req.params.id}' not found.` });
      }
      res.json(handoff);
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // POST /api/remote/handoff/:id/accept — Accept handoff on target device
  app.post("/api/remote/handoff/:id/accept", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const { token } = req.body || {};
      if (!token) {
        return res.status(400).json({ error: "Missing required handoff token.", errorCode: "INVALID_TOKEN" });
      }

      const { crossDeviceHandoffManager } = await import("../handoff/CrossDeviceHandoffManager.ts");
      const result = await crossDeviceHandoffManager.acceptHandoff(
        { handoffId: req.params.id, handoffToken: token },
        secContext,
      );

      if (!result.success) {
        if (result.errorCode === "NOT_FOUND") return res.status(404).json(result);
        if (result.errorCode === "INVALID_TOKEN") return res.status(401).json(result);
        if (result.errorCode === "UNAUTHORIZED_DEVICE") return res.status(403).json(result);
        if (result.errorCode === "ALREADY_ACCEPTED" || result.errorCode === "ALREADY_RESUMED") {
          return res.status(409).json(result);
        }
        if (result.errorCode === "EXPIRED" || result.errorCode === "CANCELLED") {
          return res.status(410).json(result);
        }
        return res.status(400).json(result);
      }

      res.json(result);
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // POST /api/remote/handoff/:id/resume — Resume handoff task/conversation
  app.post("/api/remote/handoff/:id/resume", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const { token, confirmResume } = req.body || {};
      if (!token) {
        return res.status(400).json({ error: "Missing required handoff token.", errorCode: "INVALID_TOKEN" });
      }

      const { crossDeviceHandoffManager } = await import("../handoff/CrossDeviceHandoffManager.ts");
      const result = await crossDeviceHandoffManager.resumeHandoff(
        { handoffId: req.params.id, handoffToken: token, confirmResume: !!confirmResume },
        secContext,
      );

      if (!result.success) {
        if (result.errorCode === "NOT_FOUND") return res.status(404).json(result);
        if (result.errorCode === "INVALID_TOKEN") return res.status(401).json(result);
        if (result.errorCode === "UNAUTHORIZED_DEVICE") return res.status(403).json(result);
        if (result.errorCode === "CANCELLED" || result.errorCode === "EXPIRED") {
          return res.status(410).json(result);
        }
        return res.status(400).json(result);
      }

      res.json(result);
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // POST /api/remote/handoff/:id/cancel — Cancel/revoke handoff
  app.post("/api/remote/handoff/:id/cancel", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const { crossDeviceHandoffManager } = await import("../handoff/CrossDeviceHandoffManager.ts");
      const result = await crossDeviceHandoffManager.cancelHandoff(req.params.id, secContext);

      if (!result.success) {
        if (result.errorCode === "NOT_FOUND") return res.status(404).json(result);
        if (result.errorCode === "UNAUTHORIZED_DEVICE") return res.status(403).json(result);
        if (result.errorCode === "ALREADY_RESUMED") return res.status(409).json(result);
        return res.status(400).json(result);
      }

      res.json(result);
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // ── Phase 26 — Mobile Proactive Companion Endpoints ───────────────────────

  // POST /api/remote/proactive/subscribe — Register Android companion for proactive notifications
  app.post("/api/remote/proactive/subscribe", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.body?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || "admin";
      const isLocal = !req.remoteDevice;
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const { preferences } = req.body || {};
      const { mobileProactiveManager } = await import("../companion/mobile/MobileProactiveManager.ts");
      const prefs = await mobileProactiveManager.subscribeDevice({ deviceId, preferences }, secContext);
      res.status(200).json({ success: true, preferences: prefs });
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // DELETE /api/remote/proactive/subscribe — Unregister Android companion
  app.delete("/api/remote/proactive/subscribe", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.body?.deviceId || req.query?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || "admin";
      const isLocal = !req.remoteDevice;
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const { mobileProactiveManager } = await import("../companion/mobile/MobileProactiveManager.ts");
      const removed = await mobileProactiveManager.unsubscribeDevice(deviceId, secContext);
      res.status(200).json({ success: true, removed });
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // GET /api/remote/proactive/preferences — Get notification preferences
  app.get("/api/remote/proactive/preferences", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || (req.query?.deviceId as string) || "local_operator";
      const { mobileProactiveManager } = await import("../companion/mobile/MobileProactiveManager.ts");
      const preferences = mobileProactiveManager.getDevicePreferences(deviceId);
      res.json({ success: true, preferences });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // PUT /api/remote/proactive/preferences — Update device notification preferences
  app.put("/api/remote/proactive/preferences", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.body?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || "admin";
      const isLocal = !req.remoteDevice;
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const patch = req.body || {};
      const { mobileProactiveManager } = await import("../companion/mobile/MobileProactiveManager.ts");
      const preferences = await mobileProactiveManager.updateDevicePreferences(deviceId, patch, secContext);
      res.json({ success: true, preferences });
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // GET /api/remote/proactive/pending — Fetch & drain offline queued notifications
  app.get("/api/remote/proactive/pending", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || (req.query?.deviceId as string) || "local_operator";
      const role = req.remoteDevice?.role || "admin";
      const isLocal = !req.remoteDevice;
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const { mobileProactiveManager } = await import("../companion/mobile/MobileProactiveManager.ts");
      const notifications = await mobileProactiveManager.drainPendingNotifications(deviceId, secContext);
      res.json({ success: true, notifications, count: notifications.length });
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // POST /api/remote/proactive/clear — Clear pending notification queue
  app.post("/api/remote/proactive/clear", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.body?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || "admin";
      const isLocal = !req.remoteDevice;
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };

      const { mobileProactiveManager } = await import("../companion/mobile/MobileProactiveManager.ts");
      await mobileProactiveManager.clearPendingNotifications(deviceId, secContext);
      res.json({ success: true, cleared: true });
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // POST /api/remote/proactive/test — Dispatch test proactive notification
  app.post("/api/remote/proactive/test", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.body?.targetDeviceId || req.body?.deviceId;
      const role = req.remoteDevice?.role || "admin";
      const isLocal = !req.remoteDevice;
      const secContext = {
        identityId: req.remoteDevice?.id || "local_operator",
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId: req.remoteDevice?.id || "local_operator",
        isLocal,
      };

      const { title, message, category, priority, metadata, actionUrl } = req.body || {};
      const { mobileProactiveManager } = await import("../companion/mobile/MobileProactiveManager.ts");
      const result = await mobileProactiveManager.dispatchProactiveEvent(
        {
          title: title || "Test Proactive Alert",
          message: message || "This is a test proactive companion notification.",
          category: category || "TASK",
          priority: priority || "DEFAULT",
          targetDeviceId: deviceId,
          metadata,
          actionUrl,
        },
        secContext,
      );

      if (!result.success) {
        if (result.errorCode === "DLP_SECRET_REJECTED") {
          return res.status(400).json(result);
        }
        if (result.errorCode === "EMERGENCY_STOP_ACTIVE") {
          return res.status(503).json(result);
        }
        if (result.errorCode === "SECURITY_LOCKDOWN_ACTIVE") {
          return res.status(423).json(result);
        }
        return res.status(400).json(result);
      }

      res.json(result);
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // ── Phase 27 — Mobile Autonomous Workflow Endpoints ──────────────────────

  // POST /api/remote/workflow/execute — Execute or preview autonomous voice workflow
  const buildWorkflowSecContext = (req: any) => {
    const deviceId =
      req.remoteDevice?.id ||
      req.authContext?.deviceId ||
      req.operatorSession?.deviceId ||
      req.body?.deviceId ||
      "local_operator";
    const identityId =
      req.remoteDevice?.id ||
      req.authContext?.identityId ||
      req.operatorSession?.identityId ||
      deviceId;
    const role = String(
      req.remoteDevice?.role ||
      req.authContext?.role ||
      req.operatorSession?.role ||
      "guest",
    ).toLowerCase();
    const isLocal = Boolean(req.authContext?.isLocal ?? req.operatorSession?.isLocal ?? !req.remoteDevice);
    return {
      identityId,
      role: role as any,
      ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
      deviceId,
      isLocal,
    };
  };

  app.post("/api/remote/workflow/execute", requireLocalhostOrPairedDevice, requireLlmRateLimit("remote:workflow", "expensive"), async (req: any, res) => {
    try {
      const secContext = buildWorkflowSecContext(req);
      if (secContext.role === "guest" || secContext.role === "read_only") {
        return res.status(403).json({
          error: `FORBIDDEN_ROLE: Role '${secContext.role}' is not permitted to execute workflows.`,
        });
      }
      if (!(await assertSystemNotHalted(res, secContext.identityId, "/api/remote/workflow/execute"))) return;

      const { mobileWorkflowManager } = await import("../workflow/MobileWorkflowManager.ts");
      const workflowProjectOptions =
        req.body?.projectId !== undefined && req.body?.projectId !== null
          ? { projectId: req.body.projectId }
          : undefined;
      const result = await mobileWorkflowManager.executeVoiceWorkflow(
        {
          query: req.body?.query || req.body?.prompt || "",
          deviceId: secContext.deviceId,
          autoExecute: req.body?.autoExecute !== false,
          preferredLanguage: req.body?.preferredLanguage,
          clientContext: req.body?.clientContext,
        },
        secContext,
        workflowProjectOptions,
      );

      if (!result.success && result.errorCode) {
        if (
          result.errorCode === "SECURITY_VIOLATION" &&
          typeof result.error === "string" &&
          result.error.startsWith("PERMISSION_DENIED:")
        ) {
          return res.status(403).json(result);
        }
        if (result.errorCode === "SECURITY_VIOLATION" || result.errorCode === "INVALID_QUERY") {
          return res.status(400).json(result);
        }
        if (result.errorCode === "EMERGENCY_STOP_ACTIVE") {
          return res.status(503).json(result);
        }
        if (result.errorCode === "SECURITY_LOCKDOWN_ACTIVE") {
          return res.status(423).json(result);
        }
        if (result.errorCode === "DEVICE_REVOKED") {
          return res.status(403).json(result);
        }
      }

      res.status(200).json(result);
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // GET /api/remote/workflow/:id — Retrieve workflow status and progress
  app.get("/api/remote/workflow/:id", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const secContext = buildWorkflowSecContext(req);
      if (secContext.role === "guest") {
        return res.status(403).json({ error: "FORBIDDEN_ROLE: Guest role cannot inspect workflows." });
      }

      const { mobileWorkflowManager } = await import("../workflow/MobileWorkflowManager.ts");
      const result = await mobileWorkflowManager.getWorkflowStatus(req.params.id, secContext);

      if (!result.success && result.errorCode === "PLAN_NOT_FOUND") {
        return res.status(404).json(result);
      }
      if (!result.success && result.errorCode === "SECURITY_VIOLATION") {
        return res.status(403).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/remote/workflow/:id/confirm — Confirm or reject a pending checkpoint
  app.post("/api/remote/workflow/:id/confirm", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const secContext = buildWorkflowSecContext(req);
      if (secContext.role === "guest" || secContext.role === "read_only") {
        return res.status(403).json({ error: `FORBIDDEN_ROLE: Role '${secContext.role}' cannot confirm workflow checkpoints.` });
      }
      if (!(await assertSystemNotHalted(res, secContext.identityId, `/api/remote/workflow/${req.params.id}/confirm`))) return;

      const { checkpointId, approved, userFeedback } = req.body || {};
      if (!checkpointId || approved === undefined) {
        return res.status(400).json({ error: "Missing required fields: checkpointId and approved." });
      }

      const { mobileWorkflowManager } = await import("../workflow/MobileWorkflowManager.ts");
      const result = await mobileWorkflowManager.confirmWorkflowStep(
        req.params.id,
        checkpointId,
        approved === true || approved === "true",
        userFeedback,
        secContext,
      );

      if (!result.success && result.errorCode === "PLAN_NOT_FOUND") {
        return res.status(404).json(result);
      }
      if (!result.success && result.errorCode === "SECURITY_VIOLATION") {
        return res.status(403).json(result);
      }
      res.json(result);
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
        return res.status(423).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // POST /api/remote/workflow/:id/pause — Pause an active workflow
  app.post("/api/remote/workflow/:id/pause", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const secContext = buildWorkflowSecContext(req);
      if (secContext.role === "guest" || secContext.role === "read_only") {
        return res.status(403).json({ error: `FORBIDDEN_ROLE: Role '${secContext.role}' cannot pause workflows.` });
      }
      if (!(await assertSystemNotHalted(res, secContext.identityId, `/api/remote/workflow/${req.params.id}/pause`))) return;

      const { mobileWorkflowManager } = await import("../workflow/MobileWorkflowManager.ts");
      const result = await mobileWorkflowManager.pauseWorkflow(req.params.id, secContext);
      if (!result.success && result.errorCode === "SECURITY_VIOLATION") {
        return res.status(403).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/remote/workflow/:id/resume — Resume a paused workflow
  app.post("/api/remote/workflow/:id/resume", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const secContext = buildWorkflowSecContext(req);
      if (secContext.role === "guest" || secContext.role === "read_only") {
        return res.status(403).json({ error: `FORBIDDEN_ROLE: Role '${secContext.role}' cannot resume workflows.` });
      }
      if (!(await assertSystemNotHalted(res, secContext.identityId, `/api/remote/workflow/${req.params.id}/resume`))) return;

      const { mobileWorkflowManager } = await import("../workflow/MobileWorkflowManager.ts");
      const result = await mobileWorkflowManager.resumeWorkflow(req.params.id, secContext);
      if (!result.success && result.errorCode === "SECURITY_VIOLATION") {
        return res.status(403).json(result);
      }
      res.json(result);
    } catch (e: any) {
      const msg = e.message || String(e);
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
        return res.status(503).json({ error: msg, blocked: true });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // POST /api/remote/workflow/:id/cancel — Cancel a workflow
  app.post("/api/remote/workflow/:id/cancel", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const secContext = buildWorkflowSecContext(req);
      if (secContext.role === "guest" || secContext.role === "read_only") {
        return res.status(403).json({ error: `FORBIDDEN_ROLE: Role '${secContext.role}' cannot cancel workflows.` });
      }

      const { mobileWorkflowManager } = await import("../workflow/MobileWorkflowManager.ts");
      const result = await mobileWorkflowManager.cancelWorkflow(req.params.id, secContext);
      if (!result.success && result.errorCode === "PLAN_NOT_FOUND") {
        return res.status(404).json(result);
      }
      if (!result.success && result.errorCode === "SECURITY_VIOLATION") {
        return res.status(403).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // Emergency Stop Trigger (local desktop operator only)
  app.post("/api/remote/emergency-stop", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const { emergencyStopCoordinator } = await import("../remote/EmergencyStopCoordinator.ts");
      const state = await emergencyStopCoordinator.trigger({
        source: "rest_api",
        deviceId: req.operatorSession?.deviceId || "desktop_local",
        deviceName: "MYRAA Desktop Console",
        ipAddress: req.ip,
        reason: req.body?.reason,
      });
      res.json({ success: true, active: state.active, state });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // Emergency Stop Reset (localhost admin operator only)
  app.post("/api/remote/emergency-stop/reset", requireLocalhost, requireOperatorSessionMiddleware, async (req: any, res) => {
    try {
      if (req.operatorSession?.role !== "admin") {
        return res.status(403).json({ error: "Forbidden: Admin role required to reset emergency stop." });
      }
      const { emergencyStopCoordinator } = await import("../remote/EmergencyStopCoordinator.ts");
      const state = await emergencyStopCoordinator.reset(req.operatorSession?.identityId || req.ip || "localhost");
      res.json({ success: true, active: state.active, state });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // Emergency Stop Status Inspection (open to all)
  app.get("/api/remote/emergency-stop/status", async (_req, res) => {
    try {
      const { emergencyStopCoordinator } = await import("../remote/EmergencyStopCoordinator.ts");
      res.json(emergencyStopCoordinator.getState());
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Phase 28 — Mobile Emergency & Security Endpoints ────────────────────

  // GET /api/remote/security/status — Sanitized security status aggregate
  app.get("/api/remote/security/status", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };
      const { androidSecurityManager } = await import("../security/AndroidSecurityManager.ts");
      const status = await androidSecurityManager.getSecurityStatus(deviceId, secContext);
      res.json({ success: true, status });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // GET /api/remote/security/sessions — List active remote sessions (sanitized)
  app.get("/api/remote/security/sessions", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const { androidSecurityManager } = await import("../security/AndroidSecurityManager.ts");
      const sessions = androidSecurityManager.getActiveSessions();
      res.json({ success: true, sessions, count: sessions.length });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // DELETE /api/remote/security/sessions/:id — Terminate specific remote session
  app.delete("/api/remote/security/sessions/:id", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };
      const { reason } = req.body || {};
      const { androidSecurityManager } = await import("../security/AndroidSecurityManager.ts");
      const result = androidSecurityManager.terminateSession(req.params.id, reason, secContext);
      if (!result.success) {
        const code = result.errorCode === "UNAUTHORIZED" ? 403 : result.errorCode === "DEVICE_NOT_FOUND" ? 404 : 400;
        return res.status(code).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // DELETE /api/remote/security/sessions — Terminate all remote sessions [admin/localhost]
  app.delete("/api/remote/security/sessions", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };
      const { reason } = req.body || {};
      const { androidSecurityManager } = await import("../security/AndroidSecurityManager.ts");
      const result = androidSecurityManager.terminateAllSessions(reason, secContext);
      if (!result.success) {
        const code = result.errorCode === "UNAUTHORIZED" ? 403 : 400;
        return res.status(code).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/remote/security/lockdown — Trigger global Security Lockdown [admin/localhost]
  app.post("/api/remote/security/lockdown", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };
      const { reason, nonce, timestampMs } = req.body || {};
      if (nonce && timestampMs) {
        const { remoteSecurityCoordinator } = await import("../security/RemoteSecurityCoordinator.ts");
        const nonceCheck = remoteSecurityCoordinator.validateRequestNonce(nonce, timestampMs);
        if (!nonceCheck.valid) {
          return res.status(403).json({ success: false, errorCode: "REPLAY_ATTACK", error: nonceCheck.error });
        }
      }
      const { androidSecurityManager } = await import("../security/AndroidSecurityManager.ts");
      const result = await androidSecurityManager.triggerLockdown(reason, secContext);
      if (!result.success) {
        const code = result.errorCode === "UNAUTHORIZED" ? 403 : result.errorCode === "ALREADY_IN_LOCKDOWN" ? 409 : 400;
        return res.status(code).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/remote/security/lockdown/recover — Recover from Security Lockdown [admin/localhost]
  app.post("/api/remote/security/lockdown/recover", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };
      const { nonce, timestampMs } = req.body || {};
      if (nonce && timestampMs) {
        const { remoteSecurityCoordinator } = await import("../security/RemoteSecurityCoordinator.ts");
        const nonceCheck = remoteSecurityCoordinator.validateRequestNonce(nonce, timestampMs);
        if (!nonceCheck.valid) {
          return res.status(403).json({ success: false, errorCode: "REPLAY_ATTACK", error: nonceCheck.error });
        }
      }
      const { androidSecurityManager } = await import("../security/AndroidSecurityManager.ts");
      const result = await androidSecurityManager.recoverFromLockdown(secContext);
      if (!result.success) {
        const code = result.errorCode === "UNAUTHORIZED" ? 403 : result.errorCode === "NOT_IN_LOCKDOWN" ? 409 : 400;
        return res.status(code).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/remote/security/lost-device/enable — Enable lost-device mode [admin/localhost]
  app.post("/api/remote/security/lost-device/enable", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };
      const { deviceId: targetDeviceId, reason, nonce, timestampMs } = req.body || {};
      if (!targetDeviceId) {
        return res.status(400).json({ success: false, errorCode: "DEVICE_NOT_FOUND", error: "Missing required 'deviceId' parameter." });
      }
      if (nonce && timestampMs) {
        const { remoteSecurityCoordinator } = await import("../security/RemoteSecurityCoordinator.ts");
        const nonceCheck = remoteSecurityCoordinator.validateRequestNonce(nonce, timestampMs);
        if (!nonceCheck.valid) {
          return res.status(403).json({ success: false, errorCode: "REPLAY_ATTACK", error: nonceCheck.error });
        }
      }
      const { androidSecurityManager } = await import("../security/AndroidSecurityManager.ts");
      const result = await androidSecurityManager.enableLostDeviceMode(targetDeviceId, reason, secContext);
      if (!result.success) {
        const code = result.errorCode === "UNAUTHORIZED" ? 403 : result.errorCode === "DEVICE_NOT_FOUND" ? 404 : result.errorCode === "DEVICE_ALREADY_LOST" ? 409 : 400;
        return res.status(code).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/remote/security/lost-device/recover — Recover device from lost-device mode [admin/localhost]
  app.post("/api/remote/security/lost-device/recover", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };
      const { deviceId: targetDeviceId, nonce, timestampMs } = req.body || {};
      if (!targetDeviceId) {
        return res.status(400).json({ success: false, errorCode: "DEVICE_NOT_FOUND", error: "Missing required 'deviceId' parameter." });
      }
      if (nonce && timestampMs) {
        const { remoteSecurityCoordinator } = await import("../security/RemoteSecurityCoordinator.ts");
        const nonceCheck = remoteSecurityCoordinator.validateRequestNonce(nonce, timestampMs);
        if (!nonceCheck.valid) {
          return res.status(403).json({ success: false, errorCode: "REPLAY_ATTACK", error: nonceCheck.error });
        }
      }
      const { androidSecurityManager } = await import("../security/AndroidSecurityManager.ts");
      const result = await androidSecurityManager.recoverLostDevice(targetDeviceId, secContext);
      if (!result.success) {
        const code = result.errorCode === "UNAUTHORIZED" ? 403 : result.errorCode === "DEVICE_NOT_LOST" ? 404 : 400;
        return res.status(code).json(result);
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/remote/security/logout-all — Global logout all devices [admin/localhost]
  app.post("/api/remote/security/logout-all", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const deviceId = req.remoteDevice?.id || req.operatorSession?.deviceId || "local_operator";
      const role = req.remoteDevice?.role || req.operatorSession?.role || "guest";
      const isLocal = Boolean(req.operatorSession?.isLocal ?? !req.remoteDevice);
      const secContext = {
        identityId: deviceId,
        role,
        ipAddress: req.ip || req.socket?.remoteAddress || "127.0.0.1",
        deviceId,
        isLocal,
      };
      const { reason, nonce, timestampMs } = req.body || {};
      if (nonce && timestampMs) {
        const { remoteSecurityCoordinator } = await import("../security/RemoteSecurityCoordinator.ts");
        const nonceCheck = remoteSecurityCoordinator.validateRequestNonce(nonce, timestampMs);
        if (!nonceCheck.valid) {
          return res.status(403).json({ success: false, errorCode: "REPLAY_ATTACK", error: nonceCheck.error });
        }
      }
      const { androidSecurityManager } = await import("../security/AndroidSecurityManager.ts");
      const result = await androidSecurityManager.logoutAllDevices(reason, secContext);
      if (!result.success) {
        const code = result.errorCode === "UNAUTHORIZED" ? 403 : 400;
        return res.status(code).json(result);
      }
      clearAuthCookies(res);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Phase 8 Multimodal Intelligence Routes ─────────────────────────────

  // GET /api/multimodal/context — full real-time fused snapshot
  app.get("/api/multimodal/context", async (_req, res) => {
    try {
      const { multimodalFusionEngine } = await import("../multimodal/MultimodalFusionEngine.ts");
      const snapshot = multimodalFusionEngine.getLatestSnapshot();
      res.json(snapshot || { message: "No multimodal context recorded yet." });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/multimodal/screen/capture — on-demand screen capture
  app.post("/api/multimodal/screen/capture", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const { screenContextManager } = await import("../multimodal/ScreenContextManager.ts");
      const force = req.body?.force === true;
      try {
        const snapshot = await screenContextManager.captureOnDemand(force);
        res.json({
          captured: true,
          timestamp: snapshot.timestamp,
          activeWindow: snapshot.activeWindow,
          hasOcr: !!snapshot.ocrResult,
          ocrSummary: snapshot.ocrResult?.sanitizedText?.slice(0, 500) || "No text detected",
        });
      } catch (err: any) {
        if (err?.message?.includes("PRIVACY_SHIELD_ACTIVE")) {
          return res.status(200).json({
            captured: false,
            privacyShieldActive: true,
            message: err.message,
          });
        }
        throw err;
      }
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/multimodal/screen/continuous — control continuous perception loop
  app.post("/api/multimodal/screen/continuous", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const { screenContextManager } = await import("../multimodal/ScreenContextManager.ts");
      const action = String(req.body?.action || "status").toLowerCase();
      const intervalMs = req.body?.intervalMs ? Number(req.body.intervalMs) : undefined;

      if (intervalMs) {
        screenContextManager.setConfig({ intervalMs });
      }

      if (action === "start") {
        screenContextManager.start();
      } else if (action === "stop") {
        screenContextManager.stop();
      } else if (action === "pause") {
        screenContextManager.pause();
      } else if (action === "resume") {
        screenContextManager.resume();
      } else if (action !== "status") {
        return res.status(400).json({ error: "Invalid action. Allowed: start, stop, pause, resume, status." });
      }

      res.json(screenContextManager.getStatus());
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // GET /api/multimodal/screen/continuous/status
  app.get("/api/multimodal/screen/continuous/status", async (_req, res) => {
    try {
      const { screenContextManager } = await import("../multimodal/ScreenContextManager.ts");
      res.json(screenContextManager.getStatus());
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // GET /api/multimodal/window/active
  app.get("/api/multimodal/window/active", async (_req, res) => {
    try {
      const { activeWindowTracker } = await import("../multimodal/ActiveWindowTracker.ts");
      const activeWindow = await activeWindowTracker.getActiveWindow();
      const history = activeWindowTracker.getHistory();
      res.json({
        activeWindow,
        recentTransitions: history.slice(0, 10),
      });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/multimodal/code/analyze
  app.post("/api/multimodal/code/analyze", requireLocalhostOrPairedDevice, requireLlmRateLimit("multimodal:code", "expensive"), async (req: any, res) => {
    try {
      const { codeScreenshotAnalyzer } = await import("../multimodal/CodeScreenshotAnalyzer.ts");
      const { screenContextManager } = await import("../multimodal/ScreenContextManager.ts");
      let base64 = req.body?.base64;
      const language = req.body?.language;

      let activeWindow;
      if (!base64) {
        const latest = screenContextManager.getLatestSnapshot();
        if (latest?.base64) {
          base64 = latest.base64;
          activeWindow = latest.activeWindow;
        } else {
          try {
            const snap = await screenContextManager.captureOnDemand(true);
            base64 = snap.base64;
            activeWindow = snap.activeWindow;
          } catch {
            return res.status(400).json({ error: "No screen capture available to analyze." });
          }
        }
      }

      const analysis = await codeScreenshotAnalyzer.analyzeScreenshot(base64, language, activeWindow);
      res.json(analysis);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/multimodal/document/analyze
  app.post("/api/multimodal/document/analyze", requireLocalhostOrPairedDevice, requireLlmRateLimit("multimodal:document", "expensive"), async (req: any, res) => {
    try {
      const docPath = req.body?.path;
      if (!docPath || typeof docPath !== "string") {
        return res.status(400).json({ error: "Document 'path' string parameter is required." });
      }

      const { documentUnderstanding } = await import("../multimodal/DocumentUnderstanding.ts");
      const result = await documentUnderstanding.analyzeDocument(docPath);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // GET /api/multimodal/suggestions
  app.get("/api/multimodal/suggestions", async (req, res) => {
    try {
      const limit = req.query.limit ? Number(req.query.limit) : 5;
      const { contextSuggestionEngine } = await import("../multimodal/ContextSuggestionEngine.ts");
      const suggestions = contextSuggestionEngine.generateSuggestions(undefined, { limit });
      res.json({
        count: suggestions.length,
        suggestions,
      });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // POST /api/multimodal/suggestions/:id/apply
  app.post("/api/multimodal/suggestions/:id/apply", requireLocalhostOrPairedDevice, async (req: any, res) => {
    try {
      const { id } = req.params;
      const checkpointToken = req.body?.checkpointToken;
      const { contextSuggestionEngine } = await import("../multimodal/ContextSuggestionEngine.ts");
      const result = await contextSuggestionEngine.applySuggestion(id, checkpointToken);
      res.json(result);
    } catch (e: any) {
      res.status(400).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Settings API ───────────────────────────────────────────────────────
  app.get("/api/settings", async (_req, res) => {
    try {
      const raw = loadSettingsFile();
      res.json(redactSensitiveSettings(raw));
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  const ALLOWED_SETTINGS_FIELDS: Record<string, (val: any) => boolean> = {
    autoStart: (v) => typeof v === "boolean",
    wakeWordEnabled: (v) => typeof v === "boolean",
    wakePhrase: (v) => typeof v === "string" && v.trim().length > 0 && v.length <= 100,
    micDeviceId: (v) => typeof v === "string" && v.length <= 100,
    sensitivity: (v) => typeof v === "number" && !isNaN(v) && v >= 0 && v <= 100,
    animations: (v) => typeof v === "boolean",
    themeMode: (v) => typeof v === "string" && (v === "light" || v === "dark"),
    languagePreference: (v) =>
      typeof v === "string" &&
      [
        "auto",
        "hindi",
        "english",
        "hinglish",
        "bengali",
        "bhojpuri",
        "maithili",
        "japanese",
        "tamil",
        "telugu",
        "russian",
      ].includes(v.toLowerCase()),
  };

  app.post("/api/settings", requireOperatorSessionMiddleware, async (req: any, res) => {
    try {
      const patch = req.body;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        return res
          .status(400)
          .json({ error: "Request body must be a JSON object." });
      }

      // Check for sensitive or unapproved field injection attempts
      for (const key of Object.keys(patch)) {
        if (isSensitiveSettingsKey(key)) {
          return res.status(400).json({
            error: "Cannot modify security credentials, passcodes, or tokens via generic settings API.",
          });
        }
        if (!(key in ALLOWED_SETTINGS_FIELDS)) {
          return res.status(400).json({
            error: `Unrecognized or unauthorized settings field: '${key}'.`,
          });
        }
        const validator = ALLOWED_SETTINGS_FIELDS[key];
        if (!validator(patch[key])) {
          return res.status(400).json({
            error: `Invalid value or type for setting: '${key}'.`,
          });
        }
      }

      const current = loadSettingsFile();
      const validatedPatch: Record<string, unknown> = {};
      for (const key of Object.keys(patch)) {
        if (key in ALLOWED_SETTINGS_FIELDS) {
          validatedPatch[key] = patch[key];
        }
      }

      const next = { ...current, ...validatedPatch };
      saveSettingsFile(next);

      // If auto-start toggled, relay to the desktop agent immediately
      if ("autoStart" in validatedPatch) {
        callDesktopAgent(
          validatedPatch.autoStart ? "enableAutoStart" : "disableAutoStart",
          {},
        ).catch(() => {});
      }

      // If language preference changed, sync to languageManager & PersonalityEngine immediately
      if ("languagePreference" in validatedPatch && typeof validatedPatch.languagePreference === "string") {
        const { languageManager } = await import("../voice/index.ts");
        const { personalityEngine } = await import("../personality/PersonalityEngine.ts");
        languageManager.setPreferredLanguage(validatedPatch.languagePreference as any);
        await personalityEngine.notifyLanguageUpdated(validatedPatch.languagePreference);
      }

      logCommand(`SETTINGS_UPDATED ${JSON.stringify(validatedPatch)}`);
      logJson("info", "settings_updated", { patch: validatedPatch });
      res.json(redactSensitiveSettings(next));
    } catch (e: any) {
      logError(`SETTINGS_SAVE_ERROR: ${sanitizeError(e?.message || e)}`);
      logJson("error", "settings_save_error", { error: sanitizeError(e?.message || e) });
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Dedicated Authenticated Desktop Passcode Management ─────────────────
  app.post("/api/security/desktop-passcode", requireOperatorSessionMiddleware, async (req: any, res) => {
    try {
      const { newPasscode } = req.body || {};
      if (!newPasscode || typeof newPasscode !== "string" || !newPasscode.trim()) {
        return res.status(400).json({ error: "newPasscode string is required." });
      }
      const actorId = req.authContext?.identityId || "local_operator";
      const { desktopSecurityGate } = await import("../security/DesktopSecurityGate.ts");
      const result = desktopSecurityGate.setPasscode(newPasscode.trim(), actorId);
      if (!result.success) {
        return res.status(400).json({ error: result.message });
      }
      res.json({ success: true, message: result.message, isPasscodeConfigured: true });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Desktop Security Gate Status & Control Endpoints (SEC-04) ────────────
  app.get("/api/security/desktop-gate/status", async (_req, res) => {
    try {
      const { desktopSecurityGate } = await import("../security/DesktopSecurityGate.ts");
      const gateStatus = desktopSecurityGate.getStatus();
      res.json({
        unlocked: gateStatus.unlocked,
        status: gateStatus.status,
        isConfigured: gateStatus.isConfigured,
        unlockedAt: gateStatus.unlockedAt,
        failedAttempts: gateStatus.failedAttempts,
      });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/security/desktop-gate/verify", requireOperatorSessionMiddleware, async (req: any, res) => {
    try {
      const { passcode } = req.body || {};
      if (!passcode || typeof passcode !== "string" || !passcode.trim()) {
        return res.status(400).json({ error: "Passcode string is required." });
      }
      const actorId = req.authContext?.identityId || "local_operator";
      const { desktopSecurityGate } = await import("../security/DesktopSecurityGate.ts");
      const result = desktopSecurityGate.verifyPasscode(passcode.trim(), actorId);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/security/desktop-gate/lock", requireOperatorSessionMiddleware, async (req: any, res) => {
    try {
      const reason = typeof req.body?.reason === "string" ? req.body.reason : "API request";
      const { desktopSecurityGate } = await import("../security/DesktopSecurityGate.ts");
      const result = desktopSecurityGate.lock(reason);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Explicit User-Approved Location Grants (Folder & File Authorization) ─
  app.get("/api/security/location-grants", requireOperatorSessionMiddleware, async (_req: any, res) => {
    try {
      const grants = listLocationGrants();
      res.json({ ok: true, grants });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: sanitizeError(e?.message || e) });
    }
  });

  app.post("/api/security/location-grants", requireOperatorSessionMiddleware, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!req.authContext?.isLocal) {
        return res.status(403).json({
          ok: false,
          code: "LOCAL_ONLY",
          error: "Location grants can only be approved by an authorized local desktop operator.",
        });
      }
      const actorId = req.authContext?.identityId || "local_operator";
      if (!(await assertSystemNotHalted(res, actorId, "/api/security/location-grants"))) return;

      const targetPath = typeof req.body?.path === "string" ? req.body.path.trim() : "";
      const grantType =
        req.body?.type === "file" || req.body?.type === "folder" ? req.body.type : undefined;
      const label = typeof req.body?.label === "string" ? req.body.label.trim() : undefined;

      if (!targetPath) {
        return res.status(400).json({ ok: false, code: "EMPTY_PATH", error: "Path is required." });
      }

      const result = grantLocationAccess(targetPath, {
        type: grantType,
        grantedBy: actorId,
        label,
      });

      if (!result.granted) {
        return res.status(403).json({
          ok: false,
          code: result.code || "VALIDATION_FAILED",
          error: result.reason || "Location cannot be authorized.",
        });
      }

      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      securityAuditLogger.logEvent({
        eventType: "TOOL_CONFIRMED",
        actor: {
          identityId: actorId,
          role: req.authContext?.role || "standard",
          ipAddress: req.authContext?.ipAddress || "127.0.0.1",
          sessionId: req.authContext?.sessionId,
        },
        target: { toolName: "locationGrant", resource: result.grant?.canonicalPath },
        decision: "ALLOW",
        reason: `Explicit ${result.grant?.type} read grant approved: ${result.grant?.canonicalPath}`,
        riskLevel: "LOW",
      });

      res.json({
        ok: true,
        alreadyExisted: Boolean(result.alreadyExisted),
        grant: result.grant,
        grants: listLocationGrants(),
      });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: sanitizeError(e?.message || e) });
    }
  });

  const handleRevokeLocationGrant = async (req: any, res: any) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!req.authContext?.isLocal) {
        return res.status(403).json({
          ok: false,
          code: "LOCAL_ONLY",
          error: "Location grants can only be revoked by an authorized local desktop operator.",
        });
      }
      const actorId = req.authContext?.identityId || "local_operator";
      if (!(await assertSystemNotHalted(res, actorId, "/api/security/location-grants/revoke"))) return;

      const idOrPath =
        (typeof req.body?.id === "string" && req.body.id.trim()) ||
        (typeof req.body?.path === "string" && req.body.path.trim()) ||
        (typeof req.query?.id === "string" && req.query.id.trim()) ||
        (typeof req.query?.path === "string" && req.query.path.trim()) ||
        "";
      if (!idOrPath) {
        return res.status(400).json({ ok: false, error: "Grant 'id' or 'path' is required." });
      }

      const revoked = revokeLocationAccess(idOrPath);
      if (!revoked.revoked) {
        return res.status(404).json({ ok: false, error: "Location grant not found." });
      }

      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: actorId,
          role: req.authContext?.role || "standard",
          ipAddress: req.authContext?.ipAddress || "127.0.0.1",
          sessionId: req.authContext?.sessionId,
        },
        target: { toolName: "locationGrant", resource: revoked.grant?.canonicalPath },
        decision: "BLOCK",
        reason: `Explicit ${revoked.grant?.type} read grant revoked: ${revoked.grant?.canonicalPath}`,
        riskLevel: "LOW",
      });

      res.json({ ok: true, revoked: true, grant: revoked.grant, grants: listLocationGrants() });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: sanitizeError(e?.message || e) });
    }
  };

  app.delete("/api/security/location-grants", requireOperatorSessionMiddleware, handleRevokeLocationGrant);
  app.post("/api/security/location-grants/revoke", requireOperatorSessionMiddleware, handleRevokeLocationGrant);

  // ── Guarded Desktop File / Folder Operations (Firewall + Location Grants) ─
  const handleGuardedFileOp = async (
    req: any,
    res: any,
    toolName: "openFolder" | "listFiles" | "openFile" | "readFile" | "searchFiles" | "openInVsCode",
  ) => {
    try {
      const actorId = req.authContext?.identityId || "local_operator";
      if (!(await assertSystemNotHalted(res, actorId, `/api/files/${toolName}`))) return;
      const args = req.body && typeof req.body === "object" ? { ...req.body } : {};
      const { toolExecutionFirewall } = await import("../security/ToolExecutionFirewall.ts");
      const { desktopSecurityGate } = await import("../security/DesktopSecurityGate.ts");

      const secCtx = {
        identityId: actorId,
        role: (req.authContext?.role || "standard") as IdentityRole,
        sessionId: req.authContext?.sessionId,
        deviceId: req.authContext?.deviceId || "desktop_local",
        ipAddress: req.authContext?.ipAddress || "127.0.0.1",
        isLocal: Boolean(req.authContext?.isLocal),
      };

      const outcome = await toolExecutionFirewall.executeGuardedTool(
        toolName,
        args,
        secCtx,
        async () => {
          const agentRes = await callDesktopAgent(toolName, args, {
            unlockedDesktop: desktopSecurityGate.isUnlocked(),
          });
          if (!agentRes.ok) {
            throw new Error(agentRes.error || `Desktop agent failed for ${toolName}.`);
          }
          return agentRes.result;
        },
      );

      if (!outcome.ok) {
        const errStr = String(outcome.error || "File operation denied.");
        const isNotAuth = outcome.code === "LOCATION_NOT_AUTHORIZED" || /Location not yet authorized/i.test(errStr);
        const isPermission = outcome.blocked || isNotAuth || /permission denied|protected|traversal|junction/i.test(errStr);
        const isMissing = /does not exist/i.test(errStr);
        return res.status(isMissing ? 404 : isPermission ? 403 : 500).json({
          ok: false,
          error: errStr,
          ...(outcome.code ? { code: outcome.code } : {}),
          ...(outcome.requiresLocationGrant || isNotAuth ? { requiresLocationGrant: true } : {}),
          ...(outcome.targetPath ? { targetPath: outcome.targetPath } : {}),
        });
      }

      res.json({ ok: true, result: outcome.result });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: sanitizeError(e?.message || e) });
    }
  };

  app.post("/api/files/open-folder", requireOperatorSessionMiddleware, (req, res) =>
    handleGuardedFileOp(req, res, "openFolder"),
  );
  app.post("/api/files/list", requireOperatorSessionMiddleware, (req, res) =>
    handleGuardedFileOp(req, res, "listFiles"),
  );
  app.post("/api/files/open", requireOperatorSessionMiddleware, (req, res) =>
    handleGuardedFileOp(req, res, "openFile"),
  );
  app.post("/api/files/read", requireOperatorSessionMiddleware, (req, res) =>
    handleGuardedFileOp(req, res, "readFile"),
  );
  app.post("/api/files/search", requireOperatorSessionMiddleware, (req, res) =>
    handleGuardedFileOp(req, res, "searchFiles"),
  );
  app.post("/api/files/open-vscode", requireOperatorSessionMiddleware, (req, res) =>
    handleGuardedFileOp(req, res, "openInVsCode"),
  );

  // ── Config / API-key onboarding ────────────────────────────────────────
  app.get("/api/config", (_req, res) => {
    const meta = resolveApiKeyWithMetadata();
    res.json({
      hasApiKey: meta.isValid && Boolean(meta.key),
      source: meta.source,
      credentialClass: meta.credentialClass,
      masked: meta.masked,
      prefix: meta.prefix,
      length: meta.length,
      isPlaceholder: Boolean(meta.isPlaceholder),
    });
  });

  app.post("/api/config/apikey", requireLocalhost, async (req, res) => {
    if (process.env.NODE_ENV === "production" && process.env.SORA_LAUNCHED_BY !== "electron") {
      return res.status(403).json({
        error: "Forbidden: API key mutation via HTTP is disabled in production. Secrets must be configured strictly in the server environment.",
      });
    }
    try {
      const key: string = (req.body?.apiKey ?? "").toString().trim();
      if (!key) {
        return res.status(400).json({ error: "API key is required." });
      }
      const credClass = classifyCredential(key);
      if (credClass === "OAUTH_ACCESS_TOKEN") {
        return res.status(400).json({
          error:
            "Gemini API credential is invalid or expired. Raw OAuth access tokens (ya29.*) are not supported as Gemini Live API keys. Please configure a valid Gemini API key in Settings.",
        });
      }
      if (key.length < 15 || credClass === "PLACEHOLDER" || credClass === "INVALID") {
        return res.status(400).json({
          error:
            "API key is too short or invalid. Please provide a valid Gemini API key or authorization key.",
        });
      }
      // Validate by listing models — rejects genuine auth failures (expired/revoked AQ. or invalid AIza keys)
      // Skip network check during automated vitest execution to allow mock/fixture keys
      if (!process.env.VITEST) {
        try {
          const test = new GoogleGenAI({ apiKey: key });
          const pager = await test.models.list();
          await pager[Symbol.asyncIterator]().next();
        } catch (e: any) {
          const msg = sanitizeError(String(e?.message || e));
          const isAuthError =
            /API[_ ]?KEY|PERMISSION_DENIED|UNAUTHENTICATED|ACCESS_TOKEN_TYPE_UNSUPPORTED|invalid authentication credentials|Expected OAuth 2 access token|login cookie|invalid|401|403/i.test(
              msg,
            );
          if (isAuthError) {
            logError(`APIKEY_VALIDATION_REJECTED (class=${credClass}, length=${key.length}): ${msg}`);
            logJson("warn", "apikey_validation_rejected", {
              credentialClass: credClass,
              length: key.length,
              error: msg,
            });
            return res.status(400).json({
              error:
                "Gemini API credential is invalid or expired. That credential was rejected by Google (authentication failed). Please check the key in Google AI Studio and try again.",
            });
          }
          logError(`APIKEY_VALIDATION_SOFT_FAIL (saving anyway, class=${credClass}): ${msg}`);
          logJson("warn", "apikey_validation_soft_fail", {
            credentialClass: credClass,
            length: key.length,
            error: msg,
          });
        }
      }
      setGeminiApiKey(key);
      process.env.GEMINI_API_KEY = key;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GOOGLE_GENAI_API_KEY;
      logCommand(`APIKEY_SAVED (class=${credClass}, length=${key.length})`);
      logJson("info", "apikey_saved", { credentialClass: credClass, length: key.length });
      res.json({ ok: true, hasApiKey: true, credentialClass: credClass });
    } catch (e: any) {
      const sanitized = sanitizeError(e?.message || e);
      logError(`APIKEY_SAVE_ERROR: ${sanitized}`);
      logJson("error", "apikey_save_error", { error: sanitized });
      res
        .status(500)
        .json({ error: sanitized || "Failed to save API key." });
    }
  });

  app.delete("/api/config/apikey", requireLocalhost, (_req, res) => {
    if (process.env.NODE_ENV === "production" && process.env.SORA_LAUNCHED_BY !== "electron") {
      return res.status(403).json({
        error: "Forbidden: API key mutation via HTTP is disabled in production. Secrets must be configured strictly in the server environment.",
      });
    }
    clearGeminiApiKey();
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GOOGLE_GENAI_API_KEY;
    logCommand("APIKEY_CLEARED");
    logJson("info", "apikey_cleared", {});
    res.json({ ok: true, hasApiKey: false });
  });

  // ── Production Health & Readiness Endpoints ──────────────────────────────
  const healthHandler = async (_req: express.Request, res: express.Response) => {
    try {
      const { securityPolicyEngine } = await import("../security/SecurityPolicyEngine.ts");
      const { emergencyStopCoordinator } = await import("../remote/EmergencyStopCoordinator.ts");
      const isLockedDown = securityPolicyEngine.getMode() === "LOCKDOWN";
      const isEmergencyStopped = emergencyStopCoordinator.isActive();
      const hasKey = hasGeminiApiKey();

      const status = isEmergencyStopped || isLockedDown ? "degraded" : "ok";
      res.json({
        status,
        service: "myraa-backend",
        version: "2.0.0",
        uptime: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        environment: process.env.NODE_ENV || "development",
        hasApiKey: hasKey,
        emergencyStop: isEmergencyStopped,
        securityLockdown: isLockedDown,
      });
    } catch (e: any) {
      res.status(500).json({ status: "error", error: sanitizeError(e?.message || e) });
    }
  };

  app.get("/health", healthHandler);
  app.get("/api/health", healthHandler);

  // ── Liveness & Readiness Endpoints (Unauthenticated, Safe, Read-Only) ────
  app.get("/health/liveness", (_req, res) => {
    res.json(runtimeHealthMonitor.getLiveness());
  });
  app.get("/api/health/live", (_req, res) => {
    res.json(runtimeHealthMonitor.getLiveness());
  });

  app.get("/health/readiness", async (_req, res) => {
    try {
      const readiness = await runtimeHealthMonitor.getReadiness();
      const code = readiness.status === "not_ready" ? 503 : 200;
      res.status(code).json(readiness);
    } catch (e: any) {
      res.status(500).json({ ready: false, status: "not_ready", error: sanitizeError(e?.message || e) });
    }
  });
  app.get("/api/health/ready", async (_req, res) => {
    try {
      const readiness = await runtimeHealthMonitor.getReadiness();
      const code = readiness.status === "not_ready" ? 503 : 200;
      res.status(code).json(readiness);
    } catch (e: any) {
      res.status(500).json({ ready: false, status: "not_ready", error: sanitizeError(e?.message || e) });
    }
  });

  // ── Operator Diagnostic Endpoints (Strictly Authenticated / Localhost / Admin Only) ──
  app.get("/api/diagnostics/metrics", requireLocalhost, requireOperatorSessionMiddleware, async (req: any, res) => {
    if (req.operatorSession?.role !== "admin") {
      return res.status(403).json({ error: "FORBIDDEN: Admin role required for diagnostic metrics." });
    }
    try {
      res.json({ ok: true, metrics: runtimeMetrics.getMetricsSummary() });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/diagnostics/health", requireLocalhost, requireOperatorSessionMiddleware, async (req: any, res) => {
    if (req.operatorSession?.role !== "admin") {
      return res.status(403).json({ error: "FORBIDDEN: Admin role required for diagnostic health." });
    }
    try {
      const detailed = await runtimeHealthMonitor.getComponentHealth();
      res.json({ ok: true, health: detailed });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  app.get("/api/diagnostics/events", requireLocalhost, requireOperatorSessionMiddleware, async (req: any, res) => {
    if (req.operatorSession?.role !== "admin") {
      return res.status(403).json({ error: "FORBIDDEN: Admin role required for diagnostic events." });
    }
    try {
      const limit = parseInt(req.query.limit as string, 10) || 50;
      const events = boundedLogStore.getRecentEvents(limit);
      res.json({ ok: true, count: events.length, events });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Agent health proxy ─────────────────────────────────────────────────
  app.get("/api/agent-health", async (_req, res) => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      const r = await fetch(`${DESKTOP_AGENT_URL}/health`, {
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (r.ok) {
        const d = await r.json();
        res.json({ online: true, tool_count: d.tool_count });
      } else {
        res.json({ online: false });
      }
    } catch {
      res.json({ online: false });
    }
  });

  // ── Logs API (Strictly Authenticated / Localhost / Admin Only & Sanitized) ──
  app.get("/api/logs/:file", requireLocalhost, requireOperatorSessionMiddleware, async (req: any, res) => {
    if (req.operatorSession?.role !== "admin") {
      return res.status(403).json({ error: "FORBIDDEN: Admin role required to view server logs." });
    }
    try {
      const fileName = String(req.params.file);
      if (!["commands", "startup", "errors"].includes(fileName)) {
        return res.status(400).json({
          error: "Invalid log file. Use: commands, startup, or errors.",
        });
      }
      const logPath = path.join(LOGS_DIR, `${fileName}.log`);
      if (!fs.existsSync(logPath)) {
        return res.json({ lines: [], file: fileName });
      }
      const content = fs.readFileSync(logPath, "utf-8");
      const lines = content
        .split("\n")
        .filter(Boolean)
        .slice(-100)
        .map((l) => sanitizeError(l));
      res.json({ lines, file: fileName });
    } catch (e: any) {
      res.status(500).json({ error: sanitizeError(e?.message || e) });
    }
  });

  // ── Proxy scraper ──────────────────────────────────────────────────────
  app.get("/api/proxy", async (req, res) => {
    try {
      const url = req.query.url as string;
      if (!url) {
        return res.status(400).json({ error: "Missing 'url' parameter." });
      }

      console.log(`[Proxy Scraper] Fetching external content for: ${url}`);
      const response = await safeSsrfFetch(url, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36",
        },
      });

      if (!response.ok) {
        throw new Error(`Scraper failed to load page: status ${response.status}`);
      }

      const html = await response.text();

      const titleMatch = html.match(/<title>(.*?)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : "";

      const headings: string[] = [];
      const headingMatches = html.matchAll(/<h([1-3])\b[^>]*>(.*?)<\/h\1>/gi);
      for (const match of headingMatches) {
        const text = match[2].replace(/<[^>]*>/g, "").trim();
        if (text && text.length > 3 && text.length < 120 && !headings.includes(text)) {
          headings.push(text);
        }
      }

      const links: { text: string; href: string }[] = [];
      const linkMatches = html.matchAll(
        /<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi,
      );
      for (const match of linkMatches) {
        let href = match[1].trim();
        const text = match[2].replace(/<[^>]*>/g, "").trim();
        if (text && text.length > 2 && text.length < 100) {
          if (href.startsWith("/")) {
            try {
              const u = new URL(url);
              href = `${u.protocol}//${u.host}${href}`;
            } catch {}
          }
          if (href.startsWith("http://") || href.startsWith("https://")) {
            links.push({ text, href });
          }
        }
      }

      const paragraphs: string[] = [];
      const paragraphMatches = html.matchAll(/<p\b[^>]*>(.*?)<\/p>/gi);
      for (const match of paragraphMatches) {
        const text = match[1].replace(/<[^>]*>/g, "").trim();
        if (
          text &&
          text.length > 25 &&
          text.length < 600 &&
          !paragraphs.includes(text)
        ) {
          paragraphs.push(text);
        }
      }

      const buttons: string[] = [];
      const buttonMatches = html.matchAll(/<button\b[^>]*>(.*?)<\/button>/gi);
      for (const match of buttonMatches) {
        const text = match[1].replace(/<[^>]*>/g, "").trim();
        if (text && text.length > 1 && text.length < 60 && !buttons.includes(text)) {
          buttons.push(text);
        }
      }

      res.json({
        url,
        title,
        headings: headings.slice(0, 15),
        links: links
          .filter((l) => !l.href.includes("javascript:"))
          .slice(0, 30),
        buttons: buttons.slice(0, 15),
        paragraphs: paragraphs.slice(0, 12),
      });
    } catch (err: any) {
      console.error(
        `[Proxy Scraper] Error fetching ${req.query.url}:`,
        err.message,
      );
      res.status(500).json({ error: sanitizeError(`Scraper error: ${err?.message || err}`) });
    }
  });

  // ── Full HTML proxy ────────────────────────────────────────────────────
  app.get("/api/web-proxy", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    let targetUrl = "";
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext?.identityId || "unknown", "/api/web-proxy"))) return;

      const urlParam = req.query.url as string;
      if (!urlParam) {
        return res
          .status(400)
          .send("Myraa Web Proxy Error: Missing target 'url' parameter");
      }

      targetUrl = urlParam.trim();

      // Block relative paths, local file paths, and dangerous schemes
      if (
        targetUrl.startsWith("/") ||
        targetUrl.startsWith("\\") ||
        /^javascript:/i.test(targetUrl) ||
        /^data:/i.test(targetUrl) ||
        /^file:/i.test(targetUrl) ||
        /^blob:/i.test(targetUrl)
      ) {
        return res
          .status(400)
          .send(
            `Myraa Web Proxy Error: Unsupported or dangerous URL scheme in "${targetUrl}".`,
          );
      }

      let parsed: URL;
      try {
        if (
          !targetUrl.startsWith("http://") &&
          !targetUrl.startsWith("https://")
        ) {
          targetUrl = "https://" + targetUrl;
        }
        parsed = new URL(targetUrl);
        const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");

        // Explicitly block internal loopback, private IP ranges, and cloud metadata endpoints
        if (
          hostname === "localhost" ||
          hostname === "127.0.0.1" ||
          hostname === "::1" ||
          hostname === "0.0.0.0" ||
          hostname.endsWith(".local") ||
          hostname.endsWith(".localhost") ||
          hostname.endsWith(".internal") ||
          /^10\./.test(hostname) ||
          /^192\.168\./.test(hostname) ||
          /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname) ||
          /^169\.254\./.test(hostname)
        ) {
          return res
            .status(403)
            .send(
              "Myraa Web Proxy Error: Access to internal or loopback destinations is forbidden.",
            );
        }

        if (!parsed.hostname || (!parsed.hostname.includes(".") && !/^\[?[0-9a-f:]+\]?$/i.test(parsed.hostname))) {
          throw new Error(
            "Missing or invalid domain name extension (e.g. .com, .org, .net).",
          );
        }
      } catch (err: any) {
        if (res.headersSent) return;
        return res
          .status(400)
          .send(
            `Myraa Web Proxy Error: Invalid URL specified: "${urlParam}". Make sure you enter a valid domain name.`,
          );
      }

      console.log(`[Web Proxy] Routing connection through isolated proxy: ${targetUrl}`);

      let response;
      try {
        // Strip incoming cookies and authorization headers to prevent credential leakage
        response = await safeSsrfFetch(targetUrl, {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36",
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
          },
        });
      } catch (fetchErr: any) {
        console.warn(
          `[Web Proxy Failed Fetch] Target: ${targetUrl} Error:`,
          fetchErr.message,
        );
        return res
          .status(502)
          .send(
            `Myraa Web Proxy Error: Unable to fetch the website "${targetUrl}". The site might be offline, or the URL address is spelled incorrectly. Details: ${fetchErr.message}`,
          );
      }

      if (!response.ok) {
        return res
          .status(response.status)
          .send(
            `Myraa Web Proxy Error: Failed loading remote website. Server returned status: ${response.status} (${response.statusText})`,
          );
      }

      // Security: Strip remote Set-Cookie headers so remote site cannot plant cookies on Myraa's origin
      res.removeHeader("Set-Cookie");
      res.removeHeader("set-cookie");

      const contentType = response.headers.get("content-type") || "";

      // Non-HTML media/assets (images, stylesheets, fonts, pdfs)
      if (!contentType.includes("text/html")) {
        const arrayBuffer = await response.arrayBuffer();
        res.setHeader("Content-Type", contentType);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        res.setHeader("Cache-Control", "public, max-age=3600");
        return res.send(Buffer.from(arrayBuffer));
      }

      let htmlContents = await response.text();

      // SEC-13: Compute trusted client origin for message passing (never use wildcard '*' or reflect untrusted Origin header)
      const reqHost = req.get("host") || "127.0.0.1";
      const selfOrigin = `${req.protocol}://${reqHost}`;
      const originHeader = req.get("origin");
      let clientOrigin = selfOrigin;
      if (originHeader) {
        try {
          const originUrl = new URL(originHeader);
          const isLocal = originUrl.hostname === "localhost" || originUrl.hostname === "127.0.0.1" || originUrl.hostname === "::1";
          const hostName = reqHost.split(":")[0];
          if (originUrl.hostname === hostName || isLocal) {
            clientOrigin = originUrl.origin;
          }
        } catch {}
      }

      const escapedBaseHref = targetUrl
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      const baseUrlTag = `<base href="${escapedBaseHref}" />`;
      const interceptorScript = `
        <script>
          (function() {
            var TARGET_PARENT_ORIGIN = ${JSON.stringify(clientOrigin)};
            document.addEventListener('click', function(e) {
              var anchor = e.target.closest('a');
              if (anchor) {
                var href = anchor.getAttribute('href');
                if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
                  e.preventDefault();
                  try {
                    var resolvedUrl = new URL(href, window.location.href).href;
                    if (resolvedUrl.startsWith('http://') || resolvedUrl.startsWith('https://')) {
                      window.parent.postMessage({ type: 'NAVIGATE', url: resolvedUrl }, TARGET_PARENT_ORIGIN);
                    }
                  } catch (err) {
                    console.error("[Proxy Interceptor] Failed resolving link:", err);
                  }
                }
              }
            }, true);

            document.addEventListener('submit', function(e) {
              var form = e.target;
              if (form) {
                e.preventDefault();
                try {
                  var formData = new FormData(form);
                  var params = new URLSearchParams();
                  formData.forEach(function(value, key) {
                    if (typeof value === 'string') {
                      params.append(key, value);
                    }
                  });
                  var actionAttr = form.getAttribute('action') || '';
                  var actionUrl = new URL(actionAttr, window.location.href).href;
                  if (form.method.toLowerCase() === 'get') {
                    actionUrl += (actionUrl.indexOf('?') !== -1 ? '&' : '?') + params.toString();
                  }
                  if (actionUrl.startsWith('http://') || actionUrl.startsWith('https://')) {
                    window.parent.postMessage({ type: 'NAVIGATE', url: actionUrl }, TARGET_PARENT_ORIGIN);
                  }
                } catch (err) {
                  console.error("[Proxy Interceptor] Failed submitting form:", err);
                }
              }
            }, true);

            window.alert = function(msg) { console.log("[Myraa Browser alert intercepted]:", msg); };
            window.confirm = function(msg) { console.log("[Myraa Browser confirm intercepted]:", msg); return true; };
            window.open = function(url) {
              if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
                window.parent.postMessage({ type: 'NAVIGATE', url: url }, TARGET_PARENT_ORIGIN);
              }
              return null;
            };
          })();
        </script>
      `;

      if (htmlContents.includes("<head>")) {
        htmlContents = htmlContents.replace(
          "<head>",
          `<head>\n${baseUrlTag}\n${interceptorScript}`,
        );
      } else if (htmlContents.includes("<HEAD>")) {
        htmlContents = htmlContents.replace(
          "<HEAD>",
          `<HEAD>\n${baseUrlTag}\n${interceptorScript}`,
        );
      } else {
        htmlContents =
          baseUrlTag + "\n" + interceptorScript + "\n" + htmlContents;
      }

      // SEC-05: Preserve remote CSP if provided, and enforce strict sandbox isolation.
      // Opaque null origin prevents remote JS from accessing Myraa's local APIs, tokens, or parent DOM.
      const remoteCsp = response.headers.get("content-security-policy");
      const sandboxCspDirective = "sandbox allow-scripts allow-forms allow-popups";

      let finalCsp: string;
      if (remoteCsp && remoteCsp.trim()) {
        finalCsp = `${sandboxCspDirective}; ${remoteCsp.trim()}`;
      } else {
        finalCsp = `${sandboxCspDirective}; default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; frame-ancestors 'self'`;
      }

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Security-Policy", finalCsp);
      res.setHeader("X-Frame-Options", "SAMEORIGIN");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.setHeader("X-Myraa-Proxied", "true");

      res.status(200).send(htmlContents);
    } catch (e: any) {
      console.warn(
        "[Web Proxy Exception] Handled internal error:",
        e.message,
      );
      res
        .status(500)
        .send(
          `Myraa Web Proxy Error: Internal error occurred proxying URL "${targetUrl || "unknown"}". Details: ${e.message}`,
        );
    }
  });

  // ── YouTube search proxy ───────────────────────────────────────────────
  app.get("/api/youtube-search", async (req, res) => {
    try {
      const query = req.query.q as string;
      if (!query) {
        return res.status(400).json({ error: "Missing query q" });
      }

      console.log(
        `[YouTube Proxy Search] Searching real YouTube for: "${query}"`,
      );
      const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en&sp=EgIQAQ%253D%253D`;
      const response = await fetch(searchUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
      const html = await response.text();

      const videoList: any[] = [];
      let data: any = null;

      // 1. Try regex extraction of ytInitialData JSON
      const jsonMatch = html.match(/ytInitialData\s*=\s*({.+?});/);
      if (jsonMatch) {
        try {
          data = JSON.parse(jsonMatch[1]);
        } catch {
          // JSON regex captured incomplete or mismatched braces, fallback below
        }
      }

      // 2. Fallback: balanced brace extraction of ytInitialData JSON object
      if (!data) {
        const startIdx = html.indexOf("ytInitialData");
        if (startIdx !== -1) {
          const openBrace = html.indexOf("{", startIdx);
          if (openBrace !== -1) {
            let depth = 0;
            let endBrace = -1;
            const maxScan = Math.min(html.length, openBrace + 3000000);
            for (let i = openBrace; i < maxScan; i++) {
              if (html[i] === "{") depth++;
              else if (html[i] === "}") {
                depth--;
                if (depth === 0) {
                  endBrace = i;
                  break;
                }
              }
            }
            if (endBrace !== -1) {
              try {
                data = JSON.parse(html.slice(openBrace, endBrace + 1));
              } catch (e: any) {
                console.warn("[YouTube Parser Engine] Balanced brace parse failed:", e.message);
              }
            }
          }
        }
      }

      // 3. Extract videos from parsed JSON data structure
      if (data) {
        try {
          const twoCol =
            data.contents?.twoColumnSearchResultsRenderer ||
            data.contents?.twoColumnSearchResultRenderer;
          const sections =
            twoCol?.primaryContents?.sectionListRenderer?.contents || [];

          for (const s of sections) {
            const items = s.itemSectionRenderer?.contents || [];
            for (const item of items) {
              const vr = item.videoRenderer || item.compactVideoRenderer;
              if (vr && vr.videoId) {
                const vId = vr.videoId;
                const title =
                  vr.title?.runs?.map((r: any) => r.text).join("") ||
                  vr.title?.simpleText ||
                  "YouTube Video";
                const thumbnail =
                  vr.thumbnail?.thumbnails?.[vr.thumbnail.thumbnails.length - 1]?.url ||
                  `https://i.ytimg.com/vi/${vId}/hqdefault.jpg`;
                const author =
                  vr.ownerText?.runs?.[0]?.text ||
                  vr.shortBylineText?.runs?.[0]?.text ||
                  vr.longBylineText?.runs?.[0]?.text ||
                  "YouTube Creator";
                const duration =
                  vr.lengthText?.simpleText ||
                  vr.thumbnailOverlays?.find((o: any) => o.thumbnailOverlayTimeStatusRenderer)
                    ?.thumbnailOverlayTimeStatusRenderer?.text?.simpleText ||
                  "Video";
                const views =
                  vr.viewCountText?.simpleText ||
                  vr.shortViewCountText?.simpleText ||
                  "Available Now";
                const published = vr.publishedTimeText?.simpleText || "";

                if (!videoList.some((v) => v.videoId === vId)) {
                  videoList.push({
                    videoId: vId,
                    title,
                    thumbnail,
                    author,
                    duration,
                    views,
                    published,
                  });
                }
              }
            }
          }
        } catch (e: any) {
          console.error(
            "[YouTube Parser Engine] Error traversing JSON:",
            e.message,
          );
        }
      }

      // 4. Fallback if JSON extraction yielded 0 items: regex scrape with title extraction
      if (videoList.length === 0) {
        const itemRegex = /"videoId":"([^"]+)".*?"title":\{"runs":\[\{"text":"([^"]+)"/g;
        let match;
        while ((match = itemRegex.exec(html)) !== null && videoList.length < 15) {
          const id = match[1];
          const rawTitle = match[2];
          if (id && !videoList.some((v) => v.videoId === id)) {
            videoList.push({
              videoId: id,
              title: rawTitle || `YouTube Video: ${id}`,
              thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
              author: "YouTube Creator",
              duration: "Video",
              views: "Available Now",
            });
          }
        }

        // Secondary fallback if still empty: raw videoId regex
        if (videoList.length === 0) {
          const videoRegex = /"videoId":"([a-zA-Z0-9_-]{11})"/g;
          const ids: string[] = [];
          while ((match = videoRegex.exec(html)) !== null && ids.length < 15) {
            const id = match[1];
            if (id && !ids.includes(id)) {
              ids.push(id);
            }
          }
          for (const id of ids) {
            videoList.push({
              videoId: id,
              title: `YouTube Video (${id})`,
              thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
              author: "YouTube Creator",
              duration: "Video",
              views: "Available Now",
            });
          }
        }
      }

      // Fast embeddability verification using YouTube oEmbed
      // Automatically identifies and filters out videos with disabled external playback (Error 150/101)
      let verifiedList = videoList;
      if (videoList.length > 0) {
        try {
          const candidateSlice = videoList.slice(0, 20);
          const checks = await Promise.allSettled(
            candidateSlice.map(async (v) => {
              try {
                const checkRes = await fetch(
                  `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${v.videoId}&format=json`,
                  { signal: AbortSignal.timeout(1200) }
                );
                return { videoId: v.videoId, embeddable: checkRes.ok };
              } catch {
                return { videoId: v.videoId, embeddable: true };
              }
            })
          );

          const statusMap = new Map<string, boolean>();
          for (const c of checks) {
            if (c.status === "fulfilled") {
              statusMap.set(c.value.videoId, c.value.embeddable);
            }
          }

          const embeddableVideos = videoList.filter(
            (v) => statusMap.get(v.videoId) !== false
          );
          if (embeddableVideos.length >= 3) {
            verifiedList = embeddableVideos;
          } else {
            verifiedList = [...videoList].sort((a, b) => {
              const aOk = statusMap.get(a.videoId) !== false ? 1 : 0;
              const bOk = statusMap.get(b.videoId) !== false ? 1 : 0;
              return bOk - aOk;
            });
          }
        } catch {
          // Best-effort fallback if oembed network check fails
        }
      }

      const topSlice = verifiedList.slice(0, 15);
      if (topSlice.length > 0) {
        try {
          const { actionContextManager, intentResolver } = await import("../orchestrator/index.ts");
          if (!intentResolver.isGenericPlaceholderQuery(query)) {
            actionContextManager.recordMediaSearch(
              "default",
              query,
              topSlice.map((v, idx) => ({
                index: idx,
                videoId: v.videoId,
                title: v.title,
                url: `https://www.youtube.com/watch?v=${v.videoId}`,
                author: v.author,
                duration: v.duration,
                thumbnail: v.thumbnail,
              })),
              "youtube",
            );
          }
        } catch {
          /* non-fatal */
        }
      }

      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.status(200).json({ results: topSlice });
    } catch (err: any) {
      console.error("[YouTube Search Error]:", err.message);
      res.status(500).json({ error: sanitizeError(err?.message || err), results: [] });
    }
  });

  // ── Phase 9: AI Study Companion REST Endpoints ─────────────────────────

  // POST /api/study/load — load document by workspace path
  app.post("/api/study/load", async (req, res) => {
    try {
      const { path: docPath } = req.body || {};
      if (!docPath) {
        res.status(400).json({ error: "Missing required 'path' parameter in request body." });
        return;
      }
      const { studySessionManager } = await import("../study/StudySessionManager.ts");
      const doc = await studySessionManager.loadDocument(docPath);
      res.status(200).json({
        success: true,
        document: {
          id: doc.id,
          title: doc.title,
          fileType: doc.fileType,
          pageCount: doc.pageCount,
          totalQuestions: doc.totalQuestions,
          totalDiagrams: doc.totalDiagrams,
        },
      });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to load study document.") });
    }
  });

  // POST /api/study/upload — ingest in-memory document buffer
  app.post("/api/study/upload", async (req, res) => {
    try {
      const { filename, base64 } = req.body || {};
      if (!filename || !base64) {
        res.status(400).json({ error: "Missing 'filename' or 'base64' payload in request body." });
        return;
      }
      const buffer = Buffer.from(base64, "base64");
      const { studySessionManager } = await import("../study/StudySessionManager.ts");
      const doc = await studySessionManager.loadDocument(buffer, filename);
      res.status(200).json({
        success: true,
        document: {
          id: doc.id,
          title: doc.title,
          fileType: doc.fileType,
          pageCount: doc.pageCount,
          totalQuestions: doc.totalQuestions,
          totalDiagrams: doc.totalDiagrams,
        },
      });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to upload study document.") });
    }
  });

  // GET /api/study/session — get active study session state
  app.get("/api/study/session", async (_req, res) => {
    try {
      const { studySessionManager } = await import("../study/StudySessionManager.ts");
      const session = studySessionManager.getSessionContext();
      res.status(200).json(session);
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get study session.") });
    }
  });

  // POST /api/study/page — navigate or set current viewed page
  app.post("/api/study/page", async (req, res) => {
    try {
      const { pageNumber, direction } = req.body || {};
      const { studySessionManager } = await import("../study/StudySessionManager.ts");
      let page;
      if (direction === "next") {
        page = studySessionManager.nextPage();
      } else if (direction === "prev") {
        page = studySessionManager.prevPage();
      } else if (pageNumber !== undefined) {
        page = studySessionManager.setCurrentPage(Number(pageNumber));
      } else {
        res.status(400).json({ error: "Specify 'pageNumber' or 'direction' ('next'/'prev')." });
        return;
      }
      res.status(200).json({
        success: true,
        currentPage: page.pageNumber,
        questionsCount: page.questions.length,
        diagramsCount: page.diagrams.length,
        linesCount: page.lineCount,
      });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to set study page.") });
    }
  });

  // GET /api/study/questions — list questions on page
  app.get("/api/study/questions", async (req, res) => {
    try {
      const { studySessionManager } = await import("../study/StudySessionManager.ts");
      const activeDoc = studySessionManager.getActiveDocument();
      if (!activeDoc) {
        res.status(404).json({ error: "No active study document loaded." });
        return;
      }
      const pageNum = req.query.pageNumber
        ? Number(req.query.pageNumber)
        : studySessionManager.getSessionContext().currentPageNumber;
      const page = activeDoc.pages.find((p) => p.pageNumber === pageNum) || studySessionManager.getCurrentPage();
      if (!page) {
        res.status(404).json({ error: `Page ${pageNum} not found in document.` });
        return;
      }
      res.status(200).json({
        pageNumber: page.pageNumber,
        questions: page.questions,
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve questions.") });
    }
  });

  // POST /api/study/question — set focused question
  app.post("/api/study/question", async (req, res) => {
    try {
      const { questionId } = req.body || {};
      if (!questionId) {
        res.status(400).json({ error: "Missing required 'questionId'." });
        return;
      }
      const { studySessionManager } = await import("../study/StudySessionManager.ts");
      const q = studySessionManager.setCurrentQuestion(questionId);
      if (!q) {
        res.status(404).json({ error: `Question '${questionId}' not found.` });
        return;
      }
      res.status(200).json({ success: true, question: q });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to set focused question.") });
    }
  });

  // POST /api/study/explain — get line or section explanation
  app.post("/api/study/explain", async (req, res) => {
    try {
      const { mode, lineNumber, sectionId } = req.body || {};
      const { studySessionManager } = await import("../study/StudySessionManager.ts");
      const { TeachingEngine } = await import("../study/TeachingEngine.ts");
      const page = studySessionManager.getCurrentPage();
      const doc = studySessionManager.getActiveDocument();
      if (!page || !doc) {
        res.status(400).json({ error: "No active study document or page." });
        return;
      }
      if (mode === "section") {
        const result = TeachingEngine.explainSection(page, sectionId || 0, doc.id);
        res.status(200).json({ success: true, mode: "section", result });
      } else {
        const result = TeachingEngine.explainLine(page, Number(lineNumber) || 1, doc.id);
        res.status(200).json({ success: true, mode: "line", result });
      }
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to explain study content.") });
    }
  });

  // POST /api/study/teaching-mode — toggle voice teaching mode
  app.post("/api/study/teaching-mode", async (req, res) => {
    try {
      const { enabled, style } = req.body || {};
      const { studySessionManager } = await import("../study/StudySessionManager.ts");
      const config = studySessionManager.toggleTeachingMode(Boolean(enabled), style);
      res.status(200).json({ success: true, config });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to toggle teaching mode.") });
    }
  });

  // POST /api/study/tutor/mode — set interactive tutor mode (exam/viva/practice/revision/off)
  app.post("/api/study/tutor/mode", async (req, res) => {
    try {
      const { mode, examConfig, vivaConfig, targetQuestions } = req.body || {};
      const { interactiveTutor } = await import("../study/InteractiveTutor.ts");
      const state = interactiveTutor.setMode(mode || "off", {
        examConfig,
        vivaConfig,
        targetQuestions,
      });
      res.status(200).json({ success: true, state });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to set tutor mode.") });
    }
  });

  // POST /api/study/tutor/submit — evaluate student answer
  app.post("/api/study/tutor/submit", async (req, res) => {
    try {
      const { questionId, studentAnswer, timeTakenSeconds } = req.body || {};
      if (!questionId || studentAnswer === undefined) {
        res.status(400).json({ error: "Missing required 'questionId' or 'studentAnswer'." });
        return;
      }
      const { interactiveTutor } = await import("../study/InteractiveTutor.ts");
      const evalResult = await interactiveTutor.evaluateStudentAnswer({
        questionId: String(questionId),
        studentAnswer: String(studentAnswer),
        timeTakenSeconds: timeTakenSeconds ? Number(timeTakenSeconds) : undefined,
      });
      res.status(200).json({ success: true, result: evalResult });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to evaluate answer.") });
    }
  });

  // GET /api/study/tutor/progress — get study progress and weak topics
  app.get("/api/study/tutor/progress", async (req, res) => {
    try {
      const topic = req.query.topic as string | undefined;
      const { studyProgressTracker } = await import("../study/StudyProgressTracker.ts");
      if (topic) {
        const topicProgress = studyProgressTracker.getTopicProgress(topic);
        res.status(200).json({ success: true, topic, progress: topicProgress });
      } else {
        const overall = studyProgressTracker.getOverallProgress();
        res.status(200).json({ success: true, progress: overall });
      }
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get study progress.") });
    }
  });

  // POST /api/study/tutor/revision — start revision session for weak topics
  app.post("/api/study/tutor/revision", async (req, res) => {
    try {
      const { topic, maxQuestions } = req.body || {};
      const { interactiveTutor } = await import("../study/InteractiveTutor.ts");
      const revision = interactiveTutor.startRevisionSession(topic, maxQuestions ? Number(maxQuestions) : 5);
      res.status(200).json({ success: true, revision });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to start revision session.") });
    }
  });

  // POST /api/study/tutor/navigate — safely navigate viewer within document bounds
  app.post("/api/study/tutor/navigate", async (req, res) => {
    try {
      const { targetType, targetId, pageNumber } = req.body || {};
      const { interactiveTutor } = await import("../study/InteractiveTutor.ts");
      const navResult = interactiveTutor.navigateToItem({
        targetType: targetType || "page",
        targetId,
        pageNumber: pageNumber !== undefined ? Number(pageNumber) : undefined,
      });
      res.status(200).json(navResult);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to navigate study item.") });
    }
  });

  // POST /api/study/tutor/diagram — explain relevant diagram
  app.post("/api/study/tutor/diagram", async (req, res) => {
    try {
      const { questionId, topic, forceVisualCapture } = req.body || {};
      const { interactiveTutor } = await import("../study/InteractiveTutor.ts");
      const explanation = await interactiveTutor.explainRelevantDiagram({
        questionId,
        topic,
        forceVisualCapture: Boolean(forceVisualCapture),
      });
      res.status(200).json({ success: true, diagram: explanation });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to explain diagram.") });
    }
  });

  // ── Phase 9: Stage 3 — AI Companion REST Endpoints ───────────────────────

  // GET /api/study/companion/profile — get course profile
  app.get("/api/study/companion/profile", async (_req, res) => {
    try {
      const { courseProfileManager } = await import("../study/CourseProfileManager.ts");
      const profile = courseProfileManager.getProfile();
      res.status(200).json({ success: true, profile });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get course profile.") });
    }
  });

  // POST /api/study/companion/profile — configure course profile
  app.post("/api/study/companion/profile", async (req, res) => {
    try {
      const { courseProfileManager } = await import("../study/CourseProfileManager.ts");
      const profile = courseProfileManager.setProfile(req.body || {});
      res.status(200).json({ success: true, profile });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to set course profile.") });
    }
  });

  // GET /api/study/companion/syllabus — get syllabus (optional subjectId query)
  app.get("/api/study/companion/syllabus", async (req, res) => {
    try {
      const { courseProfileManager } = await import("../study/CourseProfileManager.ts");
      const subjectId = req.query.subjectId as string | undefined;
      const syllabi = courseProfileManager.getSyllabus(subjectId);
      res.status(200).json({ success: true, syllabi });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get syllabus.") });
    }
  });

  // POST /api/study/companion/syllabus — map subject syllabus
  app.post("/api/study/companion/syllabus", async (req, res) => {
    try {
      const { subjectId, subjectName, chapters } = req.body || {};
      if (!subjectId || !subjectName || !Array.isArray(chapters)) {
        res.status(400).json({ error: "Missing required 'subjectId', 'subjectName', or 'chapters' array." });
        return;
      }
      const { courseProfileManager } = await import("../study/CourseProfileManager.ts");
      const syllabus = courseProfileManager.mapSyllabus(subjectId, subjectName, chapters);
      res.status(200).json({ success: true, syllabus });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to map syllabus.") });
    }
  });

  // PATCH /api/study/companion/syllabus/topic — update topic completion status
  app.patch("/api/study/companion/syllabus/topic", async (req, res) => {
    try {
      const { subjectId, topicId, status } = req.body || {};
      if (!subjectId || !topicId || !status) {
        res.status(400).json({ error: "Missing required 'subjectId', 'topicId', or 'status'." });
        return;
      }
      const { courseProfileManager } = await import("../study/CourseProfileManager.ts");
      const updated = courseProfileManager.updateTopicStatus(subjectId, topicId, status);
      res.status(200).json({ success: true, updated });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to update topic status.") });
    }
  });

  // POST /api/study/companion/research — academic web research
  app.post("/api/study/companion/research", async (req, res) => {
    try {
      const { topic, subject, maxResults } = req.body || {};
      if (!topic) {
        res.status(400).json({ error: "Missing required 'topic'." });
        return;
      }
      const { studyResearchEngine } = await import("../study/StudyResearchEngine.ts");
      const result = await studyResearchEngine.researchStudyTopic(String(topic), {
        subject: subject ? String(subject) : undefined,
        maxResults: maxResults ? Number(maxResults) : undefined,
      });
      res.status(200).json({ success: true, result });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to research study topic.") });
    }
  });

  // POST /api/study/companion/videos — discover educational YouTube videos
  app.post("/api/study/companion/videos", async (req, res) => {
    try {
      const { topic, subject, maxResults } = req.body || {};
      if (!topic) {
        res.status(400).json({ error: "Missing required 'topic'." });
        return;
      }
      const { studyResearchEngine } = await import("../study/StudyResearchEngine.ts");
      const result = await studyResearchEngine.discoverStudyVideos(String(topic), {
        subject: subject ? String(subject) : undefined,
        maxResults: maxResults ? Number(maxResults) : undefined,
      });
      res.status(200).json({ success: true, ...result });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to discover study videos.") });
    }
  });

  // POST /api/study/companion/analyze-questions — previous question papers analysis
  app.post("/api/study/companion/analyze-questions", async (req, res) => {
    try {
      const { paperTitle, rawText } = req.body || {};
      const { studyResearchEngine } = await import("../study/StudyResearchEngine.ts");
      const analysis = await studyResearchEngine.analyzePreviousQuestions({ paperTitle, rawText });
      res.status(200).json({ success: true, analysis });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to analyze previous questions.") });
    }
  });

  // POST /api/study/companion/plan — generate personalized study plan
  app.post("/api/study/companion/plan", async (req, res) => {
    try {
      const { dailyHours, targetExamDate, planName } = req.body || {};
      const { courseProfileManager } = await import("../study/CourseProfileManager.ts");
      const plan = courseProfileManager.generateStudyPlan({
        dailyHours: dailyHours ? Number(dailyHours) : undefined,
        targetExamDate,
        planName,
      });
      res.status(200).json({ success: true, plan });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to generate study plan.") });
    }
  });

  // GET /api/study/companion/plan — get current study plan
  app.get("/api/study/companion/plan", async (_req, res) => {
    try {
      const { courseProfileManager } = await import("../study/CourseProfileManager.ts");
      const plan = courseProfileManager.getStudyPlan();
      res.status(200).json({ success: true, plan });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get study plan.") });
    }
  });

  // GET /api/study/companion/recommendations — weak topic study recommendations
  app.get("/api/study/companion/recommendations", async (_req, res) => {
    try {
      const { studyResearchEngine } = await import("../study/StudyResearchEngine.ts");
      const recommendations = studyResearchEngine.getWeakTopicRecommendations();
      res.status(200).json({ success: true, count: recommendations.length, recommendations });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get recommendations.") });
    }
  });

  // GET /api/study/companion/daily-session — get or initialize today's daily session
  app.get("/api/study/companion/daily-session", async (req, res) => {
    try {
      const date = req.query.date as string | undefined;
      const { courseProfileManager } = await import("../study/CourseProfileManager.ts");
      const session = courseProfileManager.createOrGetDailySession(date);
      res.status(200).json({ success: true, session });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get daily session.") });
    }
  });

  // PATCH /api/study/companion/daily-session/target — update target completed state
  app.patch("/api/study/companion/daily-session/target", async (req, res) => {
    try {
      const { targetId, completed, date } = req.body || {};
      if (!targetId) {
        res.status(400).json({ error: "Missing required 'targetId'." });
        return;
      }
      const { courseProfileManager } = await import("../study/CourseProfileManager.ts");
      const session = courseProfileManager.updateDailyTarget(String(targetId), Boolean(completed), date);
      res.status(200).json({ success: true, session });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to update daily target.") });
    }
  });

  // POST /api/study/companion/daily-session/complete — complete daily session
  app.post("/api/study/companion/daily-session/complete", async (req, res) => {
    try {
      const { notes, date } = req.body || {};
      const { courseProfileManager } = await import("../study/CourseProfileManager.ts");
      const session = courseProfileManager.completeDailySession(notes, date);
      res.status(200).json({ success: true, session });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to complete daily session.") });
    }
  });

  // ── Phase 10A: Security Foundation REST Endpoints ────────────────────────
  // POST /api/security/session — Establish secure session with access + refresh token
  app.post("/api/security/session", async (req, res) => {
    try {
      const { deviceId, identityId, role, passcode } = req.body || {};
      const ipAddress = req.socket?.remoteAddress || req.ip || "unknown";
      const userAgent = req.headers["user-agent"] || "unknown";

      const rawDev = String(deviceId || "");
      const rawId = String(identityId || "");
      if (
        rawDev.startsWith("mob_standalone_") ||
        rawDev.startsWith("myraa_standalone_") ||
        rawDev.startsWith("mob_") ||
        rawId.startsWith("device:") ||
        rawId.startsWith("standalone:")
      ) {
        return sendRetiredRemoteResponse(res, "/api/security/session (mobile/remote identity)");
      }

      const requestedRole: IdentityRole = role || "standard";
      if (requestedRole === "admin") {
        const { desktopSecurityGate } = await import("../security/DesktopSecurityGate.ts");
        if (desktopSecurityGate.isConfigured()) {
          // SEC-10: Never trust ambient gate unlock state for new session creation!
          // New admin session MUST verify passcode explicitly.
          if (!passcode || typeof passcode !== "string" || !passcode.trim()) {
            res.status(401).json({
              error: "UNAUTHORIZED: Admin role requires valid desktop passcode verification.",
            });
            return;
          }
          const verified = desktopSecurityGate.verifyPasscode(passcode.trim(), identityId || "local_operator").success;
          if (!verified) {
            res.status(401).json({
              error: "UNAUTHORIZED: Admin role requires valid desktop passcode verification.",
            });
            return;
          }
        } else {
          // Gate is NOT configured yet (First-Run Setup)
          // SEC-10: Prevent unauthenticated takeover & race conditions on first run.
          // Admin role cannot be established without setting the initial passcode!
          if (!passcode || typeof passcode !== "string" || !passcode.trim()) {
            res.status(401).json({
              error: "UNAUTHORIZED: Admin role cannot be established before first-run passcode initialization. Please supply initial passcode.",
            });
            return;
          }
          // Atomic First-Run Owner Initialization
          const setResult = desktopSecurityGate.setPasscode(passcode.trim(), identityId || "initial_owner");
          if (!setResult.success) {
            res.status(400).json({ error: setResult.message });
            return;
          }
        }
      }

      const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");
      const result = identityAuthManager.createSession({
        deviceId: deviceId || "default_device",
        identityId: identityId || "user",
        role: requestedRole,
        ipAddress,
        userAgent,
      });

      // SEC-11: Set HttpOnly, SameSite=Strict cookies for operator session tokens
      setAuthCookies(res, {
        accessToken: result.tokens?.accessToken,
        refreshToken: result.tokens?.refreshToken,
      });

      res.status(200).json({ success: true, ...result });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to create security session.") });
    }
  });

  // GET /api/security/session/whoami — Non-remote desktop session identity, mode & Emergency Stop state
  app.get("/api/security/session/whoami", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      const { securityPolicyEngine } = await import("../security/SecurityPolicyEngine.ts");
      const { emergencyStopCoordinator } = await import("../remote/EmergencyStopCoordinator.ts");
      const mode = securityPolicyEngine.getMode();
      res.status(200).json({
        ok: true,
        role: req.authContext.role,
        identityId: req.authContext.identityId,
        deviceId: req.authContext.deviceId,
        session: {
          identityId: req.authContext.identityId,
          role: req.authContext.role,
          sessionId: req.authContext.sessionId,
        },
        mode,
        lockdownActive: mode === "LOCKDOWN",
        emergencyStopActive: emergencyStopCoordinator.isActive(),
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to inspect local session.") });
    }
  });

  // POST /api/security/refresh — Rotate refresh token with replay attack detection
  app.post("/api/security/refresh", async (req, res) => {
    try {
      const cookies = parseCookies(req);
      const refreshToken = req.body?.refreshToken || cookies["myraa_refresh_token"];
      const ipAddress = req.socket?.remoteAddress || req.ip || "unknown";

      if (!refreshToken) {
        res.status(400).json({ error: "Missing required 'refreshToken'." });
        return;
      }

      if (!req.body?.refreshToken && cookies["myraa_refresh_token"]) {
        if (!validateCsrfProtection(req, res)) return;
      }

      const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");
      const result = identityAuthManager.refreshSession(refreshToken, ipAddress);

      // SEC-11: Rotate HttpOnly cookies
      setAuthCookies(res, {
        accessToken: result.tokens?.accessToken,
        refreshToken: result.tokens?.refreshToken,
      });

      res.status(200).json({ success: true, ...result });
    } catch (err: any) {
      const status = err?.message?.includes("REPLAY") ? 403 : 400;
      res.status(status).json({ error: sanitizeError(err?.message || "Failed to refresh session.") });
    }
  });

  // POST /api/security/revoke — Revoke a session or device (SEC-10: Authenticated & Ownership-Enforced)
  app.post("/api/security/revoke", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const { sessionId, deviceId, reason } = req.body || {};
      const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");
      const callerRole = req.authContext?.role;
      const callerSessionId = req.authContext?.sessionId;
      const callerDeviceId = req.authContext?.deviceId;

      if (sessionId) {
        // Ownership validation: Non-admin can only revoke their own session
        if (callerRole !== "admin" && sessionId !== callerSessionId) {
          res.status(403).json({ error: "FORBIDDEN: Standard operators can only revoke their own session." });
          return;
        }
        const ok = identityAuthManager.revokeSession(sessionId, reason || "Revoked by operator");
        clearAuthCookies(res);
        res.status(200).json({ success: ok, revokedSessionId: sessionId });
        return;
      }

      if (deviceId) {
        // Ownership validation: Non-admin can only revoke their own device
        if (callerRole !== "admin" && deviceId !== callerDeviceId) {
          res.status(403).json({ error: "FORBIDDEN: Standard operators can only revoke their own device." });
          return;
        }
        const count = identityAuthManager.revokeDevice(deviceId, reason || "Device revoked by operator");
        clearAuthCookies(res);
        res.status(200).json({ success: count > 0, revokedDeviceSessions: count });
        return;
      }

      res.status(400).json({ error: "Either 'sessionId' or 'deviceId' must be provided." });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to revoke.") });
    }
  });

  // POST /api/security/step-up/request — Authenticated localhost operator step-up request (FINDING-AUD-03)
  // NEVER returns plaintext PIN in HTTP response; binds strictly to authenticated operator session.
  app.post("/api/security/step-up/request", requireLocalhost, requireOperatorSessionMiddleware, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/security/step-up/request"))) return;

      const { sessionId, action } = req.body || {};
      const authenticatedSessionId = req.operatorSession.sessionId;
      if (!action || typeof action !== "string") {
        res.status(400).json({ error: "Missing required 'action'." });
        return;
      }
      if (sessionId && sessionId !== authenticatedSessionId) {
        res.status(403).json({ error: "FORBIDDEN: Cannot request step-up challenge for another session." });
        return;
      }

      const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");
      const challenge = identityAuthManager.requestStepUpChallenge(authenticatedSessionId, action);
      registerStepUpChallengeOwner(
        challenge.challengeId,
        authenticatedSessionId,
        new Date(challenge.expiresAt).getTime(),
      );

      // SECURITY: Never include plaintext PIN in the HTTP response body!
      res.status(200).json({
        success: true,
        challengeId: challenge.challengeId,
        expiresAt: challenge.expiresAt,
        delivery: "local_operator_console",
      });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to request step-up challenge.") });
    }
  });

  // POST /api/security/step-up/verify — Authenticated localhost operator step-up verify (FINDING-AUD-03)
  app.post("/api/security/step-up/verify", requireLocalhost, requireOperatorSessionMiddleware, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;

      const { challengeId, pin } = req.body || {};
      if (!challengeId || !pin) {
        res.status(400).json({ error: "Missing required 'challengeId' or 'pin'." });
        return;
      }

      const authenticatedSessionId = req.operatorSession.sessionId;
      const ownerRecord = _stepUpChallengeOwners.get(String(challengeId));
      if (ownerRecord && ownerRecord.sessionId !== authenticatedSessionId) {
        res.status(403).json({
          success: false,
          error: "STEP_UP_SESSION_MISMATCH: Cannot verify a step-up challenge belonging to another session.",
        });
        return;
      }

      const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");
      const ok = identityAuthManager.verifyStepUpChallenge(String(challengeId), String(pin));
      if (!ok) {
        res.status(403).json({ success: false, error: "STEP_UP_FAILED: Invalid or expired PIN." });
        return;
      }
      _stepUpChallengeOwners.delete(String(challengeId));
      res.status(200).json({ success: true, verified: true });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to verify step-up PIN.") });
    }
  });

  // GET /api/security/audit — Fetch tamper-evident audit logs (Localhost + Admin only, authenticated)
  app.get("/api/security/audit", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: false,
        requireRemoteStepUp: false,
        permissionMessage: "PERMISSION_DENIED: Only administrators can inspect security audit logs.",
      });
      if (!authCtx) return;

      const parsedLimit = req.query.limit ? Number(req.query.limit) : 50;
      const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 200) : 50;
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const rawEvents = securityAuditLogger.getRecentEvents(limit);
      const events = sanitizeStructuredPayload(rawEvents, outputDataFirewall, {
        toolName: "GET /api/security/audit",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      const integrity = securityAuditLogger.verifyChainIntegrity();

      securityAuditLogger.logEvent({
        eventType: "TOOL_ALLOW",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          ipAddress: authCtx.ipAddress,
          isLocal: authCtx.isLocal,
        },
        target: { resource: "/api/security/audit" },
        decision: "ALLOW",
        reason: `Administrator inspected ${events.length} security audit log entry/entries.`,
        riskLevel: "LOW",
        metadata: { _streamOrigin: true },
      });

      res.status(200).json({ success: true, integrity, count: events.length, events });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to fetch audit log.") });
    }
  });

  // GET /api/security/policy — Fetch active security policy mode (authenticated, non-guest)
  app.get("/api/security/policy", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const { securityPolicyEngine } = await import("../security/SecurityPolicyEngine.ts");
      res.status(200).json({
        success: true,
        mode: securityPolicyEngine.getMode(),
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get security policy.") });
    }
  });

  const handleSetSecurityPolicyMode = async (req: any, res: any, routePath: string) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: true,
        requireRemoteStepUp: true,
        permissionMessage: "PERMISSION_DENIED: Only administrators can modify security policy mode.",
        stepUpMessage: "STEP_UP_REQUIRED: Remote operators must complete step-up authentication to change security policy mode.",
      });
      if (!authCtx) return;

      const { mode } = req.body || {};
      if (!["BALANCED", "STRICT", "PARANOID", "LOCKDOWN"].includes(mode)) {
        res.status(400).json({ error: "Invalid mode. Must be BALANCED, STRICT, PARANOID, or LOCKDOWN." });
        return;
      }

      const { securityPolicyEngine } = await import("../security/SecurityPolicyEngine.ts");
      const { threatContainmentManager } = await import("../security/ThreatContainmentManager.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      const prevMode = securityPolicyEngine.getMode();

      if (prevMode === "LOCKDOWN" && mode !== "LOCKDOWN" && threatContainmentManager.getActiveContainments().length > 0) {
        res.status(403).json({
          success: false,
          error: "ACTIVE_CONTAINMENTS_EXIST: Lift active threat containments via /api/security/containments/lift before exiting Security Lockdown.",
        });
        return;
      }

      securityPolicyEngine.setMode(mode);
      securityAuditLogger.logEvent({
        eventType:
          mode === "LOCKDOWN"
            ? "LOCKDOWN_INITIATED"
            : prevMode === "LOCKDOWN"
              ? "LOCKDOWN_RESET"
              : "ADMIN_RECOVERY",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          ipAddress: authCtx.ipAddress,
          isLocal: authCtx.isLocal,
        },
        target: { resource: routePath },
        decision: "ALLOW",
        reason: `Administrator changed security policy mode from ${prevMode} to ${mode}.`,
        riskLevel: mode === "LOCKDOWN" ? "HIGH" : "MEDIUM",
      });

      res.status(200).json({ success: true, mode });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to set security mode.") });
    }
  };

  // POST /api/security/policy/mode — Update security policy mode (Localhost + Admin + Step-up)
  app.post("/api/security/policy/mode", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    await handleSetSecurityPolicyMode(req, res, "/api/security/policy/mode");
  });

  // POST /api/security/mode — Alias to /api/security/policy/mode
  app.post("/api/security/mode", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    await handleSetSecurityPolicyMode(req, res, "/api/security/mode");
  });

  // GET /api/security/alerts — Fetch sanitized security alerts (Admin only, authenticated)
  app.get("/api/security/alerts", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: false,
        requireRemoteStepUp: false,
        permissionMessage: "PERMISSION_DENIED: Only administrators can inspect security alerts.",
      });
      if (!authCtx) return;

      const parsedLimit = req.query.limit ? Number(req.query.limit) : 50;
      const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 200) : 50;
      const risk = req.query.risk as any;
      const unacknowledgedOnly = req.query.unacknowledged === "true";
      const { securityAlertManager } = await import("../security/SecurityAlertManager.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const rawAlerts = securityAlertManager.getAlerts(limit, { risk, unacknowledgedOnly });
      const alerts = sanitizeStructuredPayload(rawAlerts, outputDataFirewall, {
        toolName: "GET /api/security/alerts",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ success: true, count: alerts.length, alerts });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to fetch security alerts.") });
    }
  });

  // POST /api/security/alerts/acknowledge — Acknowledge an alert by ID (Admin only, authenticated)
  app.post("/api/security/alerts/acknowledge", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: true,
        requireRemoteStepUp: true,
        permissionMessage: "PERMISSION_DENIED: Only administrators can acknowledge security alerts.",
        stepUpMessage: "STEP_UP_REQUIRED: Remote operators must complete step-up authentication to acknowledge alerts.",
      });
      if (!authCtx) return;

      const { alertId } = req.body || {};
      if (!alertId || typeof alertId !== "string") {
        res.status(400).json({ error: "alertId is required." });
        return;
      }
      const { securityAlertManager } = await import("../security/SecurityAlertManager.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      const ok = securityAlertManager.acknowledgeAlert(alertId);
      if (!ok) {
        res.status(404).json({ error: "Alert not found." });
        return;
      }

      securityAuditLogger.logEvent({
        eventType: "TOOL_ALLOW",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          ipAddress: authCtx.ipAddress,
          isLocal: authCtx.isLocal,
        },
        target: { resource: `/api/security/alerts/acknowledge:${alertId}` },
        decision: "ALLOW",
        reason: `Administrator acknowledged security alert '${alertId}'.`,
        riskLevel: "LOW",
        metadata: { _streamOrigin: true },
      });

      res.status(200).json({ success: true, acknowledged: true, alertId });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to acknowledge alert.") });
    }
  });

  // GET /api/security/events — Fetch recent normalized security events (Admin only, authenticated)
  app.get("/api/security/events", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: false,
        requireRemoteStepUp: false,
        permissionMessage: "PERMISSION_DENIED: Only administrators can inspect normalized security events.",
      });
      if (!authCtx) return;

      const parsedLimit = req.query.limit ? Number(req.query.limit) : 50;
      const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 200) : 50;
      const { securityEventStream } = await import("../security/SecurityEventStream.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const rawEvents = securityEventStream.getRecentEvents(limit);
      const events = sanitizeStructuredPayload(rawEvents, outputDataFirewall, {
        toolName: "GET /api/security/events",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ success: true, count: events.length, events });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to fetch security events.") });
    }
  });

  // GET /api/security/status — Comprehensive security monitoring status (Admin only, authenticated)
  app.get("/api/security/status", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: false,
        requireRemoteStepUp: false,
        permissionMessage: "PERMISSION_DENIED: Only administrators can inspect security status.",
      });
      if (!authCtx) return;

      const { securityPolicyEngine } = await import("../security/SecurityPolicyEngine.ts");
      const { securityMonitor } = await import("../security/SecurityMonitor.ts");
      const { securityAlertManager } = await import("../security/SecurityAlertManager.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const meta = {
        toolName: "GET /api/security/status",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      };

      const recentThreats = sanitizeStructuredPayload(securityMonitor.getDetectedThreats(10), outputDataFirewall, meta);
      const activeAlerts = sanitizeStructuredPayload(
        securityAlertManager.getAlerts(10, { unacknowledgedOnly: true }),
        outputDataFirewall,
        meta,
      );
      const chainStatus = securityAuditLogger.verifyChainIntegrity();

      res.status(200).json({
        success: true,
        mode: securityPolicyEngine.getMode(),
        isLockdown: securityPolicyEngine.getMode() === "LOCKDOWN",
        auditChainIntact: chainStatus.valid,
        activeAlertsCount: activeAlerts.length,
        recentThreatsCount: recentThreats.length,
        recentThreats,
        activeAlerts,
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to fetch security status.") });
    }
  });

  // ── Phase 10D: Automatic Containment & Integrity REST Endpoints ───────────

  const assertAdminSecurityAccess = (
    req: any,
    res: any,
    options: {
      requireWrite: boolean;
      requireRemoteStepUp: boolean;
      permissionMessage: string;
      stepUpMessage?: string;
    },
  ): AuthenticatedHttpContext | null => {
    if (options.requireWrite && !assertWriteRoleAllowed(req, res)) {
      return null;
    }
    const authCtx: AuthenticatedHttpContext | undefined = req.authContext;
    if (!authCtx || String(authCtx.role || "").toLowerCase() !== "admin") {
      res.status(403).json({
        success: false,
        error: options.permissionMessage,
      });
      return null;
    }
    if (options.requireRemoteStepUp && !authCtx.isLocal && !authCtx.isStepUpAuthenticated) {
      res.status(403).json({
        success: false,
        error:
          options.stepUpMessage ||
          "STEP_UP_REQUIRED: Remote operators must complete step-up authentication.",
      });
      return null;
    }
    return authCtx;
  };

  // GET /api/security/containments — List active/historical threat containments and disabled tools (Admin only, authenticated)
  app.get("/api/security/containments", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: false,
        requireRemoteStepUp: false,
        permissionMessage: "PERMISSION_DENIED: Only administrators can inspect automated threat containments.",
      });
      if (!authCtx) return;

      const { threatContainmentManager } = await import("../security/ThreatContainmentManager.ts");
      const { securityPolicyEngine } = await import("../security/SecurityPolicyEngine.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const meta = {
        toolName: "GET /api/security/containments",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      };
      const active = outputDataFirewall.sanitizeResult(threatContainmentManager.getActiveContainments(), meta).sanitized;
      const all = outputDataFirewall.sanitizeResult(threatContainmentManager.getAllContainments(), meta).sanitized;
      const disabledTools = outputDataFirewall.sanitizeResult(securityPolicyEngine.getDisabledTools(), meta).sanitized;

      res.status(200).json({
        success: true,
        activeCount: active.length,
        active,
        history: all,
        disabledTools,
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to fetch containments.") });
    }
  });

  // POST /api/security/containments/lift — Lift an active containment (Admin only, authenticated)
  app.post("/api/security/containments/lift", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;

      const { containmentId } = req.body || {};
      if (!containmentId) {
        res.status(400).json({ error: "containmentId is required." });
        return;
      }

      const authCtx = req.authContext;
      if (String(authCtx?.role || "").toLowerCase() !== "admin") {
        res.status(403).json({
          success: false,
          error: "PERMISSION_DENIED: Only administrators can lift automated threat containment.",
        });
        return;
      }

      const operatorContext = {
        identityId: authCtx.identityId,
        role: authCtx.role,
        sessionId: authCtx.sessionId,
        deviceId: authCtx.deviceId,
        ipAddress: authCtx.ipAddress,
        isLocal: Boolean(authCtx.isLocal),
        isStepUpAuthenticated: Boolean(authCtx.isStepUpAuthenticated),
      };

      if (!operatorContext.isLocal && !operatorContext.isStepUpAuthenticated) {
        res.status(403).json({
          success: false,
          error: "STEP_UP_REQUIRED: Remote operators must complete step-up authentication to lift containment.",
        });
        return;
      }

      const { threatContainmentManager } = await import("../security/ThreatContainmentManager.ts");
      const result = await threatContainmentManager.liftContainment(containmentId, operatorContext);

      if (!result.success) {
        res.status(403).json({ success: false, error: result.reason });
        return;
      }

      res.status(200).json({ success: true, containmentId });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to lift containment.") });
    }
  });

  // GET /api/security/integrity — Get integrity monitor status & baseline manifest info (Admin only, authenticated)
  app.get("/api/security/integrity", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: false,
        requireRemoteStepUp: false,
        permissionMessage: "PERMISSION_DENIED: Only administrators can inspect integrity monitoring status.",
      });
      if (!authCtx) return;

      const { integrityMonitor } = await import("../security/IntegrityMonitor.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const baseline = integrityMonitor.getBaselineManifest();
      const rawLastReport = integrityMonitor.getLastReport();
      const lastReport = rawLastReport
        ? outputDataFirewall.sanitizeResult(rawLastReport, {
            toolName: "GET /api/security/integrity",
            sessionId: authCtx.sessionId,
            ipAddress: authCtx.ipAddress,
          }).sanitized
        : null;

      res.status(200).json({
        success: true,
        baselineValid: Boolean(baseline && baseline.signature),
        monitoredFileCount: baseline ? Object.keys(baseline.files).length : 0,
        lastReport,
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to fetch integrity status.") });
    }
  });

  // POST /api/security/integrity/verify — Trigger manual integrity scan (Admin only, authenticated)
  app.post("/api/security/integrity/verify", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: true,
        requireRemoteStepUp: true,
        permissionMessage: "PERMISSION_DENIED: Only administrators can trigger integrity verification.",
        stepUpMessage: "STEP_UP_REQUIRED: Remote operators must complete step-up authentication to trigger integrity verification.",
      });
      if (!authCtx) return;

      const { quarantineOnTamper } = req.body || {};
      const { integrityMonitor } = await import("../security/IntegrityMonitor.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");

      const rawReport = await integrityMonitor.verifyIntegrity({
        quarantineOnTamper: quarantineOnTamper !== false,
      });
      const report = outputDataFirewall.sanitizeResult(rawReport, {
        toolName: "POST /api/security/integrity/verify",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      }).sanitized;

      securityAuditLogger.logEvent({
        eventType: "ADMIN_RECOVERY",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          ipAddress: authCtx.ipAddress,
          isLocal: authCtx.isLocal,
        },
        target: { resource: "/api/security/integrity/verify" },
        decision: "ALLOW",
        reason: `Administrator triggered manual integrity verification (tampered=${report.tampered}, filesChecked=${report.filesChecked}).`,
        riskLevel: report.tampered ? "HIGH" : "LOW",
      });

      res.status(200).json({ success: true, report });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Integrity verification failed.") });
    }
  });

  // POST /api/security/integrity/rebaseline — Re-establish trusted cryptographic baseline (Admin only, authenticated)
  app.post("/api/security/integrity/rebaseline", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;

      const { confirmationToken } = req.body || {};
      const authCtx = req.authContext;
      if (String(authCtx?.role || "").toLowerCase() !== "admin") {
        res.status(403).json({
          success: false,
          error: "PERMISSION_DENIED: Only administrators can update the integrity baseline.",
        });
        return;
      }

      const operatorContext = {
        identityId: authCtx.identityId,
        role: authCtx.role,
        sessionId: authCtx.sessionId,
        deviceId: authCtx.deviceId,
        ipAddress: authCtx.ipAddress,
        isLocal: Boolean(authCtx.isLocal),
        isStepUpAuthenticated: Boolean(authCtx.isStepUpAuthenticated),
      };

      if (!operatorContext.isLocal && !operatorContext.isStepUpAuthenticated) {
        res.status(403).json({
          success: false,
          error: "STEP_UP_REQUIRED: Remote operators must complete step-up authentication to re-baseline.",
        });
        return;
      }

      const { integrityMonitor } = await import("../security/IntegrityMonitor.ts");
      const result = await integrityMonitor.rebaseline(
        operatorContext,
        operatorContext.isStepUpAuthenticated ? confirmationToken : undefined,
      );

      if (!result.success) {
        res.status(403).json({ success: false, error: result.reason });
        return;
      }

      res.status(200).json({ success: true, manifest: result.manifest });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Re-baseline failed.") });
    }
  });

  // ── Phase 9–10: Production UX, Multi-Device & Handoff REST Endpoints ────
  const DEFAULT_MOBILE_UX_ID = "myraa-mobile-primary";
  const DEFAULT_DESKTOP_UX_ID = "myraa-desktop-primary";
  let lastUxPairingId = "";

  async function buildUxSnapshot(_mobileId = DEFAULT_MOBILE_UX_ID, desktopId = DEFAULT_DESKTOP_UX_ID) {
    const {
      productionUxController,
      deviceRegistry,
    } = await import("../device/index.ts");
    const { emergencyStopCoordinator } = await import("../remote/EmergencyStopCoordinator.ts");
    const { securityPolicyEngine } = await import("../security/SecurityPolicyEngine.ts");

    if (!deviceRegistry.getDevice(desktopId)) {
      productionUxController.initDesktopUxSession({
        deviceId: desktopId,
        deviceName: "MYRAA Windows Workstation",
        online: true,
        projectPath: "d:/SORA AI/Sora AI",
        projectName: "MYRAA Production Core",
      });
    }

    const desktop = productionUxController.getDesktopUxState(desktopId);
    const mobile = productionUxController.getMobileUxState(_mobileId);

    return {
      success: true,
      mobile,
      desktop,
      handoffs: [],
      activeWorkflows: [],
      emergencyStopActive: emergencyStopCoordinator.isActive(),
      emergencyStop: { active: emergencyStopCoordinator.isActive() },
      securityMode: securityPolicyEngine.getMode(),
      totalGeminiLiveTools: desktop.toolsAndCapabilities.totalGeminiLiveTools,
    };
  }

  // Retire mobile, remote-bridge, account-sync and cross-device handoff UX endpoints fail-closed
  app.use("/api/ux", (req: any, res: any, next: any) => {
    const subPath = req.path || "/";
    if (
      subPath.startsWith("/mobile/") ||
      subPath.startsWith("/remote/") ||
      subPath === "/handoff" ||
      subPath === "/account/auth"
    ) {
      return sendRetiredRemoteResponse(res, `/api/ux${subPath}`);
    }
    return next();
  });

  app.get("/api/ux/state", async (req, res) => {
    try {
      const mobileId = String(req.query.mobileDeviceId || DEFAULT_MOBILE_UX_ID);
      const desktopId = String(req.query.desktopDeviceId || DEFAULT_DESKTOP_UX_ID);
      const snap = await buildUxSnapshot(mobileId, desktopId);
      res.status(200).json(snap);
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to load UX state.") });
    }
  });

  app.post("/api/ux/mobile/onboarding", async (req, res) => {
    try {
      const { deviceId = DEFAULT_MOBILE_UX_ID, step, stepId, completeAll } = req.body || {};
      const { productionUxController } = await import("../device/index.ts");
      let onboarding: any;
      if (completeAll) {
        for (const s of ["WELCOME", "VOICE_SETUP", "PERMISSIONS", "PRIVACY_AND_ACCOUNT", "READY"] as const) {
          onboarding = productionUxController.completeMobileOnboardingStep(deviceId, s);
        }
      } else {
        onboarding = productionUxController.completeMobileOnboardingStep(
          deviceId,
          (step || stepId || "WELCOME") as any,
        );
      }
      const snap = await buildUxSnapshot(deviceId, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json({ ...snap, onboarding });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Onboarding step failed.") });
    }
  });

  app.post("/api/ux/mobile/target", async (req, res) => {
    try {
      const { deviceId = DEFAULT_MOBILE_UX_ID, target } = req.body || {};
      const { productionUxController } = await import("../device/index.ts");
      productionUxController.selectMobileTargetDevice(deviceId, target || "CURRENT_DEVICE");
      const snap = await buildUxSnapshot(deviceId, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json(snap);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Target selection failed.") });
    }
  });

  app.post("/api/ux/desktop/target", async (req, res) => {
    try {
      const { deviceId = DEFAULT_DESKTOP_UX_ID, target } = req.body || {};
      const { productionUxController } = await import("../device/index.ts");
      productionUxController.selectDesktopTargetDevice(deviceId, target || "CURRENT_DEVICE");
      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, deviceId);
      res.status(200).json(snap);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Desktop target selection failed.") });
    }
  });

  app.post("/api/ux/mobile/permission", async (req, res) => {
    try {
      const { deviceId = DEFAULT_MOBILE_UX_ID, permission, granted } = req.body || {};
      const { productionUxController } = await import("../device/index.ts");
      const updated = productionUxController.updateMobilePermission({
        deviceId,
        permission,
        granted: Boolean(granted),
      });
      const snap = await buildUxSnapshot(deviceId, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json({ ...snap, updatedPermission: updated });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Permission update failed.") });
    }
  });

  app.post("/api/ux/mobile/privacy", async (req, res) => {
    try {
      const {
        deviceId = DEFAULT_MOBILE_UX_ID,
        privacyShieldEnabled,
        continuousScreenContextEnabled,
        redactSensitiveNotifications,
        localOnlyMode,
        clearDeviceLocalContext,
      } = req.body || {};
      const { productionUxController } = await import("../device/index.ts");
      const privacyControls = productionUxController.updateMobilePrivacyControls({
        deviceId,
        privacyShieldEnabled,
        continuousScreenContextEnabled,
        redactSensitiveNotifications,
        localOnlyMode,
        clearDeviceLocalContext,
      });
      const snap = await buildUxSnapshot(deviceId, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json({ ...snap, privacyControls });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Privacy controls update failed.") });
    }
  });

  app.post("/api/ux/mobile/settings", async (req, res) => {
    try {
      const {
        deviceId = DEFAULT_MOBILE_UX_ID,
        languagePreference,
        wakeWordEnabled,
        wakePhrase,
        voiceOutputEnabled,
        theme,
        remoteAutoDisconnectMinutes,
      } = req.body || {};
      const { productionUxController } = await import("../device/index.ts");
      const settings = productionUxController.updateMobileSettings({
        deviceId,
        languagePreference,
        wakeWordEnabled,
        wakePhrase,
        voiceOutputEnabled,
        theme,
        remoteAutoDisconnectMinutes,
      });
      const snap = await buildUxSnapshot(deviceId, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json({ ...snap, settings });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Mobile settings update failed.") });
    }
  });

  app.post("/api/ux/mobile/voice", async (req, res) => {
    try {
      const {
        deviceId = DEFAULT_MOBILE_UX_ID,
        utterance,
        transcript,
        explicitTargetOverride,
        targetDesktopDeviceId,
      } = req.body || {};
      const resolvedUtterance = utterance || transcript;
      if (!resolvedUtterance || !String(resolvedUtterance).trim()) {
        res.status(400).json({ error: "Utterance is required." });
        return;
      }
      const { productionUxController } = await import("../device/index.ts");
      const turn = await productionUxController.submitMobileVoiceCommand({
        deviceId,
        utterance: String(resolvedUtterance).trim(),
        explicitTargetOverride,
        targetDesktopDeviceId: targetDesktopDeviceId || DEFAULT_DESKTOP_UX_ID,
      });
      const snap = await buildUxSnapshot(deviceId, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json({ ...snap, turn });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Mobile voice command failed.") });
    }
  });

  app.post("/api/ux/desktop/voice", async (req, res) => {
    try {
      const {
        deviceId = DEFAULT_DESKTOP_UX_ID,
        utterance,
        explicitTargetOverride,
        targetPhoneDeviceId,
      } = req.body || {};
      if (!utterance || !String(utterance).trim()) {
        res.status(400).json({ error: "Utterance is required." });
        return;
      }
      const { productionUxController } = await import("../device/index.ts");
      const turn = await productionUxController.submitDesktopVoiceCommand({
        deviceId,
        utterance: String(utterance).trim(),
        explicitTargetOverride,
        targetPhoneDeviceId: targetPhoneDeviceId || DEFAULT_MOBILE_UX_ID,
      });
      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, deviceId);
      res.status(200).json({ ...snap, turn });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Desktop voice command failed.") });
    }
  });

  app.post("/api/ux/desktop/project", async (req, res) => {
    try {
      const {
        deviceId = DEFAULT_DESKTOP_UX_ID,
        projectName = "MYRAA Production Core",
        projectPath = "d:/SORA AI/Sora AI",
        activeFile,
      } = req.body || {};
      const { productionUxController } = await import("../device/index.ts");
      const dashboard = productionUxController.openProjectInDashboard({
        deviceId,
        projectName,
        projectPath,
        activeFile,
      });
      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, deviceId);
      res.status(200).json({ ...snap, dashboard });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Project dashboard update failed.") });
    }
  });

  app.post("/api/ux/desktop/context", async (req, res) => {
    try {
      const {
        deviceId = DEFAULT_DESKTOP_UX_ID,
        currentWindow,
        activeApplication,
        activeFile,
        activeWebsite,
        screenSharingActive,
        privacyShieldActive,
      } = req.body || {};
      const { productionUxController } = await import("../device/index.ts");
      const activeContext = productionUxController.updateDesktopActiveContext({
        deviceId,
        currentWindow,
        activeApplication,
        activeFile,
        activeWebsite,
        screenSharingActive,
        privacyShieldActive,
      });
      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, deviceId);
      res.status(200).json({ ...snap, activeContext });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Desktop context update failed.") });
    }
  });

  app.post("/api/ux/account/auth", async (req, res) => {
    try {
      const {
        action,
        accountId = "acct-sandeep-myraa",
        displayName = "Sandeep Mishra",
        email = "sandeep@mishtron.ai",
        deviceId,
        online,
        reason,
        passcode,
        role: requestedRole,
      } = req.body || {};
      const {
        productionUxController,
        sharedAccountMemoryManager,
      } = await import("../device/index.ts");
      const { desktopSecurityGate } = await import("../security/DesktopSecurityGate.ts");

      // SEC-10: Determine caller authentication context
      const authHeader = String(req.headers?.["authorization"] || "");
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      let callerRole: IdentityRole = "guest";
      let callerIdentityId = "";
      let isAuthenticated = false;

      if (token && token.startsWith("myraa_at_")) {
        const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");
        const { ip } = getClientIp(req);
        const opAuth = identityAuthManager.validateAccessToken(token, ip);
        if (opAuth.valid && opAuth.session) {
          isAuthenticated = true;
          callerRole = opAuth.session.role;
          callerIdentityId = opAuth.session.identityId;
        }
      }

      // Check if valid passcode is provided for admin authentication / first-run setup
      const isPasscodeValid = Boolean(
        passcode &&
        typeof passcode === "string" &&
        passcode.trim() &&
        (desktopSecurityGate.isConfigured()
          ? desktopSecurityGate.verifyPasscode(passcode.trim(), accountId).success
          : desktopSecurityGate.setPasscode(passcode.trim(), accountId).success)
      );

      if (isPasscodeValid) {
        isAuthenticated = true;
        callerRole = "admin";
        callerIdentityId = accountId;
      }

      if (action === "login") {
        const existing = sharedAccountMemoryManager.getAccount(accountId);
        // SEC-10: Ownership & Takeover Protection
        // If account exists, unauthenticated caller CANNOT access, mutate or re-login without credentials!
        if (existing && !isAuthenticated) {
          res.status(403).json({
            error: "ACCOUNT_EXISTS_AUTH_REQUIRED: Account already exists. Bearer token or valid passcode required.",
          });
          return;
        }

        if (existing && isAuthenticated && callerRole !== "admin" && callerIdentityId !== accountId) {
          res.status(403).json({
            error: "FORBIDDEN: You do not have permission to access or mutate this account.",
          });
          return;
        }

        // SEC-10: Privilege Escalation Prevention
        // An account only receives "admin" if caller is authenticated admin or provided valid passcode!
        const effectiveRole: IdentityRole = (callerRole === "admin" || isPasscodeValid)
          ? (requestedRole || "admin")
          : "standard";

        sharedAccountMemoryManager.registerAccount({
          accountId,
          displayName,
          email,
          role: effectiveRole,
          actorRole: callerRole,
          actorIdentityId: callerIdentityId,
        });

        sharedAccountMemoryManager.registerAccountDevice({
          accountId,
          deviceId: DEFAULT_MOBILE_UX_ID,
          deviceName: "MYRAA Android Phone",
          productType: "MYRAA_MOBILE",
          role: effectiveRole,
          online: true,
          actorRole: callerRole,
          actorIdentityId: callerIdentityId,
        });

        sharedAccountMemoryManager.registerAccountDevice({
          accountId,
          deviceId: DEFAULT_DESKTOP_UX_ID,
          deviceName: "MYRAA Windows Workstation",
          productType: "MYRAA_DESKTOP",
          role: effectiveRole,
          online: true,
          actorRole: callerRole,
          actorIdentityId: callerIdentityId,
        });

        productionUxController.initMobileUxSession({
          deviceId: DEFAULT_MOBILE_UX_ID,
          deviceName: "MYRAA Android Phone",
          accountId,
        });

        productionUxController.initDesktopUxSession({
          deviceId: DEFAULT_DESKTOP_UX_ID,
          deviceName: "MYRAA Windows Workstation",
          accountId,
        });

        // Seed default Hinglish preference in Shared Account Preferences
        sharedAccountMemoryManager.setSharedPreference({
          accountId,
          deviceId: DEFAULT_MOBILE_UX_ID,
          key: "hinglish_preference",
          value: "hinglish",
        });

        // Seed mobile-local foreground_app context so both devices have distinct local context
        sharedAccountMemoryManager.writeDeviceLocalMemory({
          deviceId: DEFAULT_MOBILE_UX_ID,
          productType: "MYRAA_MOBILE",
          accountId,
          key: "foreground_app",
          value: "com.myraa.mobile",
        });
      } else if (action === "logout") {
        if (!isAuthenticated) {
          res.status(401).json({ error: "UNAUTHORIZED: Authentication required to log out." });
          return;
        }
        clearAuthCookies(res);
        const activeSid = (req as any).operatorSession?.sessionId || (req as any).authContext?.sessionId;
        if (activeSid) {
          const { identityAuthManager } = await import("../security/IdentityAuthManager.ts");
          identityAuthManager.revokeSession(activeSid, "UX session logout");
        }
        productionUxController.initMobileUxSession({
          deviceId: DEFAULT_MOBILE_UX_ID,
          accountId: null,
        });
        productionUxController.initDesktopUxSession({
          deviceId: DEFAULT_DESKTOP_UX_ID,
          accountId: null,
        });
      } else if (action === "set_online" && deviceId) {
        if (!isAuthenticated) {
          res.status(401).json({ error: "UNAUTHORIZED: Authentication required to update device status." });
          return;
        }
        if (callerRole !== "admin" && callerIdentityId !== accountId) {
          res.status(403).json({ error: "FORBIDDEN: Cannot mutate devices for another account." });
          return;
        }
        sharedAccountMemoryManager.setDeviceOnline(accountId, deviceId, Boolean(online));
      } else if (action === "revoke_device" && deviceId) {
        if (!isAuthenticated) {
          res.status(401).json({ error: "UNAUTHORIZED: Authentication required to revoke devices." });
          return;
        }
        if (callerRole !== "admin" && callerIdentityId !== accountId) {
          res.status(403).json({ error: "FORBIDDEN: Cannot revoke devices for another account." });
          return;
        }
        sharedAccountMemoryManager.revokeAccountDevice(accountId, deviceId, reason || "Revoked via UX");
      } else if (action === "mark_lost" && deviceId) {
        if (!isAuthenticated) {
          res.status(401).json({ error: "UNAUTHORIZED: Authentication required to mark devices lost." });
          return;
        }
        if (callerRole !== "admin" && callerIdentityId !== accountId) {
          res.status(403).json({ error: "FORBIDDEN: Cannot mark devices lost for another account." });
          return;
        }
        sharedAccountMemoryManager.markAccountDeviceLost(accountId, deviceId, reason || "Marked lost via UX");
      }

      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json(snap);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Account action failed.") });
    }
  });

  app.post("/api/ux/memory", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/ux/memory"))) return;

      const {
        action = "save",
        deviceId: requestedDeviceId = DEFAULT_MOBILE_UX_ID,
        productType = "MYRAA_MOBILE",
        accountId,
        scope = "SHARED",
        domain = "MEMORY",
        key,
        value,
        category,
      } = req.body || {};

      // Enforce DLP and prompt-injection screening on UX memory payloads
      const serializedVal = typeof value === "string" ? value : JSON.stringify(value ?? "");
      const { isDlpClean } = await import("../memory/SharedMemoryManager.ts");
      if ((key && !isDlpClean(String(key))) || !isDlpClean(serializedVal)) {
        return res.status(422).json({
          error: "DLP_SECRET_REJECTED: Secrets or credentials cannot be stored in UX memory.",
          blocked: true,
        });
      }
      const { contentSanitizer } = await import("../security/ContentSanitizer.ts");
      if (contentSanitizer.scanForPromptInjection(serializedVal).hasInjectionAttempt) {
        return res.status(422).json({
          error: "PROMPT_INJECTION_BLOCKED: UX memory payload contains unsafe prompt-injection patterns.",
          blocked: true,
        });
      }

      // Bind deviceId strictly for non-operator paired devices
      const deviceId =
        req.authContext.authType === "remote_device"
          ? req.authContext.deviceId || req.authContext.identityId
          : requestedDeviceId;

      // Also enqueue a governed memory write proposal for permanent storage tracking
      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const proposal = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          category: (category as any) || "fact",
          key: key ? String(key) : undefined,
          text: `${String(key || domain)}: ${serializedVal}`,
        },
        reason: `UX memory ${action} proposal`,
        confidence: 0.85,
        source: "user_explicit",
        userId: req.authContext.identityId,
        provenance: `HttpGateway.POST /api/ux/memory:${deviceId}`,
        sessionId: req.authContext.sessionId,
      } as any);

      res.status(202).json({
        status: "pending_approval",
        requestId: proposal.id,
        deviceId,
        accountId: accountId ?? null,
        scope,
        domain,
        message: "UX memory mutation queued for operator approval.",
      });
    } catch (err: any) {
      const msg = err?.message || "Memory operation failed.";
      if (msg.includes("DLP_SECRET_REJECTED") || msg.includes("PROMPT_INJECTION_BLOCKED")) {
        return res.status(422).json({ error: msg, blocked: true });
      }
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) return res.status(503).json({ error: msg, blocked: true });
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) return res.status(423).json({ error: msg, blocked: true });
      res.status(400).json({ error: sanitizeError(msg) });
    }
  });

  app.post("/api/ux/remote/pair-request", async (req, res) => {
    try {
      const {
        sourceDeviceId = DEFAULT_MOBILE_UX_ID,
        targetDeviceId = DEFAULT_DESKTOP_UX_ID,
        accountId,
        role = "admin",
      } = req.body || {};
      const { remoteBridge } = await import("../device/index.ts");
      const challenge = remoteBridge.requestPairing({
        sourceDeviceId,
        targetDeviceId,
        requestedBy: accountId || sourceDeviceId,
        role,
        explicitUserAction: true,
      });
      lastUxPairingId = challenge.pairingId;
      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json({ ...snap, challenge, pairingCode: challenge.pairingCode, pairingId: challenge.pairingId });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Pairing request failed.") });
    }
  });

  app.post("/api/ux/remote/pair-confirm", async (req, res) => {
    try {
      const { pairingId, pairingCode, connectAfterPair = true } = req.body || {};
      const { remoteBridge, productionUxController } = await import("../device/index.ts");
      const trimmedCode = String(pairingCode || "").trim();
      const effectivePairingId = String(pairingId || lastUxPairingId || "").trim();
      const confirmed = remoteBridge.confirmPairing({
        pairingId: effectivePairingId,
        pairingCode: trimmedCode,
        approvedByTargetUser: true,
      });

      if (!confirmed.success) {
        const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, DEFAULT_DESKTOP_UX_ID);
        res.status(400).json({
          ...snap,
          ok: false,
          success: false,
          errorCode: confirmed.errorCode || "PAIRING_CONFIRM_FAILED",
          error: confirmed.message || "Pairing confirmation failed.",
          pairingResult: confirmed,
        });
        return;
      }

      if (connectAfterPair && confirmed.pairing) {
        const center = await productionUxController.connectRemoteBridgeFromUx({
          sourceDeviceId: confirmed.pairing.sourceDeviceId,
          targetDeviceId: confirmed.pairing.targetDeviceId,
        });
        if (center.connectionStatus !== "CONNECTED") {
          const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, DEFAULT_DESKTOP_UX_ID);
          res.status(400).json({
            ...snap,
            ok: false,
            success: false,
            errorCode: "REMOTE_CONNECT_FAILED",
            error: "Pairing confirmed, but Remote Bridge connection could not be activated.",
            pairingResult: confirmed,
          });
          return;
        }
      }

      lastUxPairingId = "";
      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json({
        ...snap,
        ok: true,
        message: connectAfterPair
          ? "Devices paired and Remote Bridge connected!"
          : "Devices paired successfully.",
        pairingResult: confirmed,
      });
    } catch (err: any) {
      res.status(400).json({
        ok: false,
        success: false,
        error: sanitizeError(err?.message || "Pairing confirmation failed."),
      });
    }
  });

  app.post("/api/ux/remote/connect", async (req, res) => {
    try {
      const {
        sourceDeviceId = DEFAULT_MOBILE_UX_ID,
        targetDeviceId = DEFAULT_DESKTOP_UX_ID,
        autoPairIfNeeded = true,
      } = req.body || {};
      const { productionUxController, remoteBridge } = await import("../device/index.ts");
      let connectOutcome: any;
      if (autoPairIfNeeded && !remoteBridge.isPaired(sourceDeviceId, targetDeviceId)) {
        connectOutcome = await productionUxController.pairAndConnectRemoteDevice({
          sourceDeviceId,
          targetDeviceId,
          connectNow: true,
        });
      } else {
        const center = await productionUxController.connectRemoteBridgeFromUx({
          sourceDeviceId,
          targetDeviceId,
        });
        connectOutcome = {
          paired: remoteBridge.isPaired(sourceDeviceId, targetDeviceId),
          connected: center.connectionStatus === "CONNECTED",
          remoteControlCenter: center,
        };
      }
      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json({ ...snap, connectOutcome });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Remote bridge connect failed.") });
    }
  });

  app.post("/api/ux/remote/disconnect", async (req, res) => {
    try {
      const { sourceDeviceId, deviceId, reason } = req.body || {};
      const { productionUxController } = await import("../device/index.ts");
      productionUxController.disconnectRemoteBridgeFromUx({
        sourceDeviceId: sourceDeviceId || deviceId || DEFAULT_MOBILE_UX_ID,
        reason,
      });
      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json(snap);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Remote bridge disconnect failed.") });
    }
  });

  app.post("/api/ux/handoff", async (req, res) => {
    try {
      const {
        action = "conversational",
        accountId = "acct-sandeep-myraa",
        handoffId,
        workflowId,
        handoffToken,
        utterance,
        sourceDeviceId = DEFAULT_MOBILE_UX_ID,
        targetDeviceId = DEFAULT_DESKTOP_UX_ID,
        projectPath = "d:/SORA AI/Sora AI",
        filePath = "src/App.tsx",
      } = req.body || {};
      const effectiveHandoffId = handoffId || workflowId;
      const {
        crossDeviceWorkflowOrchestrator,
        sharedAccountMemoryManager,
      } = await import("../device/index.ts");

      // Ensure account & both devices are registered and online if running handoff from UX
      if (!sharedAccountMemoryManager.getAccount(accountId)) {
        sharedAccountMemoryManager.registerAccount({
          accountId,
          displayName: "Sandeep Mishra",
          role: "standard",
        });
      }
      if (!sharedAccountMemoryManager.getAccountDevice(accountId, DEFAULT_MOBILE_UX_ID)) {
        sharedAccountMemoryManager.registerAccountDevice({
          accountId,
          deviceId: DEFAULT_MOBILE_UX_ID,
          deviceName: "MYRAA Android Phone",
          productType: "MYRAA_MOBILE",
          role: "standard",
          online: true,
        });
      }
      if (!sharedAccountMemoryManager.getAccountDevice(accountId, DEFAULT_DESKTOP_UX_ID)) {
        sharedAccountMemoryManager.registerAccountDevice({
          accountId,
          deviceId: DEFAULT_DESKTOP_UX_ID,
          deviceName: "MYRAA Windows Workstation",
          productType: "MYRAA_DESKTOP",
          role: "standard",
          online: true,
        });
      }

      let outcome: any;
      if (action === "conversational") {
        outcome = await crossDeviceWorkflowOrchestrator.executeConversationalCrossDeviceTurn({
          accountId,
          utterance: String(utterance || "Desktop par mera project kholo"),
          sourceDeviceId,
          targetDeviceId,
          activeHandoffId: effectiveHandoffId,
          projectPath,
          filePath,
          explicitAuthorization: true,
        });
        if (!outcome?.ok && !outcome?.handoff) {
          outcome = crossDeviceWorkflowOrchestrator.createHandoff({
            accountId,
            sourceDeviceId,
            targetDeviceId,
            intent: targetDeviceId === DEFAULT_MOBILE_UX_ID ? "CREATE_REMINDER" : "OPEN_FOLDER",
            capability:
              targetDeviceId === DEFAULT_MOBILE_UX_ID ? "mobile.notes" : "desktop.openFolder",
            utterance: String(utterance || "Desktop par mera project kholo"),
            args:
              targetDeviceId === DEFAULT_MOBILE_UX_ID
                ? { title: "Continued Task", content: String(utterance || "Continued on phone") }
                : { path: projectPath, filePath },
            rawContext: {
              projectPath,
              filePath,
              summary: String(utterance || "Cross-device handoff task"),
              current_window: "MustBeStrippedLocalWindow",
            },
            explicitAuthorization: true,
          });
        }
      } else if (action === "continue") {
        const latestWf =
          crossDeviceWorkflowOrchestrator.listHandoffsForDevice(sourceDeviceId)[0] ||
          crossDeviceWorkflowOrchestrator.listHandoffsForDevice(targetDeviceId)[0];
        const targetId = effectiveHandoffId || latestWf?.handoffId;
        if (targetId && !utterance) {
          outcome = await crossDeviceWorkflowOrchestrator.continueHandoffStep({
            handoffId: targetId,
            handoffToken,
          });
        } else {
          outcome = await crossDeviceWorkflowOrchestrator.executeConversationalCrossDeviceTurn({
            accountId,
            utterance: String(utterance || "Ye task phone par continue karo"),
            sourceDeviceId,
            targetDeviceId,
            projectPath,
            filePath,
            explicitAuthorization: true,
          });
        }
      } else if (action === "pause" && effectiveHandoffId) {
        outcome = crossDeviceWorkflowOrchestrator.pauseHandoff({
          handoffId: effectiveHandoffId,
          requestedByDeviceId: sourceDeviceId,
          reason: "Paused from Production UX",
        });
      } else if (action === "resume" && effectiveHandoffId) {
        outcome = crossDeviceWorkflowOrchestrator.resumeHandoff({
          handoffId: effectiveHandoffId,
          handoffToken,
          resumingDeviceId: targetDeviceId,
        });
      } else if (action === "disconnect" && effectiveHandoffId) {
        outcome = crossDeviceWorkflowOrchestrator.handleDeviceDisconnect({
          handoffId: effectiveHandoffId,
          disconnectedDeviceId: targetDeviceId,
          reason: "Simulated disconnect from UX",
        });
      } else if (action === "recover" && effectiveHandoffId) {
        outcome = crossDeviceWorkflowOrchestrator.recoverHandoffAfterReconnect({
          handoffId: effectiveHandoffId,
          reconnectedDeviceId: targetDeviceId,
          handoffToken,
        });
      } else {
        outcome = crossDeviceWorkflowOrchestrator.createHandoff({
          accountId,
          sourceDeviceId,
          targetDeviceId,
          intent: "OPEN_PROJECT",
          capability:
            targetDeviceId === DEFAULT_MOBILE_UX_ID
              ? "mobile.openApp"
              : "desktop.openFolder",
          utterance: String(utterance || "Cross-device handoff"),
          rawContext: {
            projectPath,
            filePath,
            summary: String(utterance || "Cross-device handoff task"),
            current_window: "MustBeStrippedLocalWindow",
          },
          explicitAuthorization: true,
        });
      }

      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json({ ...snap, handoffOutcome: outcome });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Handoff operation failed.") });
    }
  });

  app.post("/api/ux/security/emergency-stop", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      const {
        active,
        action,
        reason = "Triggered from Production UX Control Center",
      } = req.body || {};
      const shouldActivate = action ? action === "trigger" : Boolean(active);

      const { emergencyStopCoordinator } = await import("../remote/EmergencyStopCoordinator.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");

      if (shouldActivate) {
        const deviceId =
          authCtx.deviceId ||
          (authCtx.authType === "remote_device" ? DEFAULT_MOBILE_UX_ID : DEFAULT_DESKTOP_UX_ID);
        await emergencyStopCoordinator.trigger({
          source: authCtx.authType === "remote_device" ? "remote_device" : "desktop_ui",
          deviceId,
          deviceName:
            authCtx.authType === "remote_device"
              ? "MYRAA Android Phone"
              : "MYRAA Windows Workstation",
          ipAddress: authCtx.ipAddress,
          reason: typeof reason === "string" && reason.trim() ? reason.trim() : "Triggered from Production UX Control Center",
        });
        securityAuditLogger.logEvent({
          eventType: "EMERGENCY_STOP_TRIGGERED",
          actor: {
            identityId: authCtx.identityId,
            role: authCtx.role as IdentityRole,
            sessionId: authCtx.sessionId,
            deviceId: authCtx.deviceId,
            ipAddress: authCtx.ipAddress,
            isLocal: authCtx.isLocal,
          },
          target: { resource: "/api/ux/security/emergency-stop" },
          decision: "BLOCK",
          reason: "Operator triggered Emergency Stop via UX Security Control Center.",
          riskLevel: "HIGH",
        });
      } else {
        if (String(authCtx.role || "").toLowerCase() !== "admin") {
          return res.status(403).json({
            error: "PERMISSION_DENIED: Only administrators can reset Emergency Stop.",
          });
        }
        if (!authCtx.isLocal && !authCtx.isStepUpAuthenticated) {
          return res.status(403).json({
            error: "STEP_UP_REQUIRED: Remote operators must complete step-up authentication to reset Emergency Stop.",
          });
        }
        await emergencyStopCoordinator.reset(authCtx.identityId);
        securityAuditLogger.logEvent({
          eventType: "ADMIN_RECOVERY",
          actor: {
            identityId: authCtx.identityId,
            role: authCtx.role as IdentityRole,
            sessionId: authCtx.sessionId,
            deviceId: authCtx.deviceId,
            ipAddress: authCtx.ipAddress,
            isLocal: authCtx.isLocal,
          },
          target: { resource: "/api/ux/security/emergency-stop" },
          decision: "ALLOW",
          reason: "Administrator reset Emergency Stop via UX Security Control Center.",
          riskLevel: "MEDIUM",
        });
      }

      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json(snap);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Emergency stop toggle failed.") });
    }
  });

  app.post("/api/ux/security/lockdown", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: true,
        requireRemoteStepUp: true,
        permissionMessage: "PERMISSION_DENIED: Only administrators can modify Security Lockdown mode.",
        stepUpMessage:
          "STEP_UP_REQUIRED: Remote operators must complete step-up authentication to modify Security Lockdown mode.",
      });
      if (!authCtx) return;

      const { active, mode } = req.body || {};
      const { securityPolicyEngine } = await import("../security/SecurityPolicyEngine.ts");
      const { threatContainmentManager } = await import("../security/ThreatContainmentManager.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");

      let nextMode: "BALANCED" | "STRICT" | "PARANOID" | "LOCKDOWN";
      if (typeof mode === "string") {
        const upper = mode.toUpperCase();
        if (upper === "LOCKDOWN") {
          nextMode = "LOCKDOWN";
        } else if (upper === "ELEVATED" || upper === "STRICT") {
          nextMode = "STRICT";
        } else if (upper === "PARANOID") {
          nextMode = "PARANOID";
        } else if (upper === "NORMAL" || upper === "BALANCED") {
          nextMode = "BALANCED";
        } else {
          return res.status(400).json({ error: `Invalid security mode '${mode}'.` });
        }
      } else {
        nextMode = active ? "LOCKDOWN" : "BALANCED";
      }

      const prevMode = securityPolicyEngine.getMode();
      if (prevMode === "LOCKDOWN" && nextMode !== "LOCKDOWN" && threatContainmentManager.getActiveContainments().length > 0) {
        return res.status(403).json({
          success: false,
          error:
            "ACTIVE_CONTAINMENTS_EXIST: Lift active threat containments via /api/security/containments/lift before exiting Security Lockdown.",
        });
      }

      securityPolicyEngine.setMode(nextMode);
      securityAuditLogger.logEvent({
        eventType:
          nextMode === "LOCKDOWN"
            ? "LOCKDOWN_INITIATED"
            : prevMode === "LOCKDOWN"
              ? "LOCKDOWN_RESET"
              : "ADMIN_RECOVERY",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          ipAddress: authCtx.ipAddress,
          isLocal: authCtx.isLocal,
        },
        target: { resource: "/api/ux/security/lockdown" },
        decision: "ALLOW",
        reason: `Administrator changed security mode from ${prevMode} to ${nextMode} via UX Control Hub.`,
        riskLevel: nextMode === "LOCKDOWN" ? "HIGH" : "MEDIUM",
      });

      const snap = await buildUxSnapshot(DEFAULT_MOBILE_UX_ID, DEFAULT_DESKTOP_UX_ID);
      res.status(200).json(snap);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Security lockdown toggle failed.") });
    }
  });

  // ── Voice & Speech Prosody Layer Endpoints ──────────────────────────────
  app.get("/api/voice/languages", async (_req, res) => {
    try {
      const { languageManager } = await import("../voice/index.ts");
      const profiles = languageManager.getAllProfiles().map((p) => ({
        id: p.id,
        name: p.name,
        nativeName: p.nativeName,
        locale: p.locale,
        script: p.script,
        sttLocale: p.sttConfig.locale,
        sttFallback: p.sttConfig.fallbackLocale,
        ttsLocale: p.ttsConfig.locale,
        ttsFallback: p.ttsConfig.fallbackLocale,
        geminiVoice: p.ttsConfig.geminiVoice,
        hasNativeTts: p.ttsConfig.providerNativeSupport,
        hasNativeStt: p.sttConfig.providerNativeSupport,
      }));
      res.status(200).json({
        ok: true,
        preferredLanguage: languageManager.getPreferredLanguage(),
        activeLanguage: languageManager.getActiveLanguage(),
        languages: profiles,
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to list languages") });
    }
  });

  app.get("/api/voice/language", async (req, res) => {
    try {
      const conversationId = typeof req.query.conversationId === "string" ? req.query.conversationId : "default";
      const { languageManager } = await import("../voice/index.ts");
      res.status(200).json({
        ok: true,
        preferredLanguage: languageManager.getPreferredLanguage(),
        activeLanguage: languageManager.getActiveLanguage(conversationId),
        switchHistory: languageManager.getSwitchHistory(),
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get language state") });
    }
  });

  app.post("/api/voice/language", async (req, res) => {
    try {
      const { language, conversationId } = req.body || {};
      if (!language || typeof language !== "string") {
        res.status(400).json({ error: "Missing required string 'language'" });
        return;
      }
      const { languageManager } = await import("../voice/index.ts");
      const { personalityEngine } = await import("../personality/PersonalityEngine.ts");
      languageManager.setPreferredLanguage(language as any);
      if (conversationId && typeof conversationId === "string" && language !== "auto") {
        languageManager.setActiveLanguage(language as any, conversationId, "api_manual");
      }
      await personalityEngine.notifyLanguageUpdated(
        language,
        typeof conversationId === "string" ? conversationId : undefined,
      );
      res.status(200).json({
        ok: true,
        preferredLanguage: languageManager.getPreferredLanguage(),
        activeLanguage: languageManager.getActiveLanguage(conversationId || "default"),
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to set language preference") });
    }
  });

  app.post("/api/voice/detect-language", async (req, res) => {
    try {
      const { text } = req.body || {};
      if (!text || typeof text !== "string") {
        res.status(400).json({ error: "Missing required string 'text'" });
        return;
      }
      const { languageManager } = await import("../voice/index.ts");
      const detection = languageManager.detectLanguage(text);
      res.status(200).json({ ok: true, ...detection });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Language detection failed") });
    }
  });

  app.get("/api/voice/personality", async (req, res) => {
    try {
      const {
        personalityEngine,
        normalizePersonalityMode,
        normalizeGeminiVoicePreset,
        MODE_VOICE_PROFILES,
        SUPPORTED_GEMINI_VOICE_PRESETS,
        VOICE_PROVIDER_CAPABILITIES,
      } = await import("../personality/index.ts");
      const queryMode =
        typeof req.query.mode === "string" ? normalizePersonalityMode(req.query.mode) : undefined;
      const queryVoice =
        typeof req.query.voicePreset === "string"
          ? normalizeGeminiVoicePreset(req.query.voicePreset)
          : undefined;
      const queryText = typeof req.query.text === "string" ? req.query.text : undefined;
      const { profile } = await personalityEngine.resolveProfile({
        query: queryText,
        explicitMode: queryMode,
        explicitVoicePreset: queryVoice,
      });
      res.status(200).json({
        ok: true,
        mode: profile.mode,
        voice: profile.voice,
        supportedVoicePresets: SUPPORTED_GEMINI_VOICE_PRESETS,
        modeVoiceProfiles: MODE_VOICE_PROFILES,
        capabilities: VOICE_PROVIDER_CAPABILITIES,
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to load voice personality") });
    }
  });

  app.post("/api/voice/prosody", async (req, res) => {
    try {
      const { text, context, language, mode, voicePreset } = req.body || {};
      if (!text || typeof text !== "string") {
        res.status(400).json({ error: "Missing required string 'text'" });
        return;
      }
      const { speechProsodyEngine } = await import("../voice/index.ts");
      const {
        personalityEngine,
        normalizePersonalityMode,
        normalizeGeminiVoicePreset,
      } = await import("../personality/index.ts");
      const explicitMode = normalizePersonalityMode(mode ?? context?.personalityMode);
      const explicitVoice = normalizeGeminiVoicePreset(voicePreset ?? context?.voicePreset);
      const { profile: personaProfile } = await personalityEngine.resolveProfile({
        query: context?.userPrompt || text,
        sessionId: context?.conversationId,
        explicitMode,
        explicitVoicePreset: explicitVoice,
        isCode: context?.isCode,
        isError: context?.isError,
        isEmergency: context?.isEmergency,
        isTechnical: context?.isTechnical,
        isSerious: context?.isSerious,
      });
      const mergedContext = {
        ...context,
        personalityMode: explicitMode ?? personaProfile.mode.configuredMode,
        traitOverrides: context?.traitOverrides ?? personaProfile.mode.traits,
        voicePreset: explicitVoice ?? personaProfile.voice.voicePreset,
        forceLanguage: language || context?.forceLanguage,
      };
      const result = speechProsodyEngine.transformSpeech(text, mergedContext);
      res.status(200).json({ ok: true, ...result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Prosody transform failed") });
    }
  });

  app.post("/api/voice/synthesize", async (req, res) => {
    try {
      const { text, context, options, language, mode, voicePreset } = req.body || {};
      if (!text || typeof text !== "string") {
        res.status(400).json({ error: "Missing required string 'text'" });
        return;
      }
      const { voiceSynthesizer } = await import("../voice/index.ts");
      const { normalizePersonalityMode, normalizeGeminiVoicePreset } = await import("../personality/index.ts");
      const keyMeta = resolveApiKeyWithMetadata();
      const explicitMode = normalizePersonalityMode(mode ?? options?.personalityMode ?? context?.personalityMode);
      const explicitVoice = normalizeGeminiVoicePreset(voicePreset ?? options?.voicePreset ?? context?.voicePreset);
      const mergedContext = {
        ...context,
        ...(explicitMode ? { personalityMode: explicitMode } : {}),
        ...(explicitVoice ? { voicePreset: explicitVoice } : {}),
        forceLanguage: language || context?.forceLanguage,
      };
      const mergedOptions = {
        ...options,
        ...(explicitMode ? { personalityMode: explicitMode } : {}),
        ...(explicitVoice ? { voicePreset: explicitVoice } : {}),
      };
      const result = await voiceSynthesizer.synthesize(text, mergedContext, mergedOptions, keyMeta.key);
      res.status(200).json({
        ok: true,
        prosody: result.prosody,
        audio: {
          format: result.audio.format,
          sampleRate: result.audio.sampleRate,
          channels: result.audio.channels,
          durationMs: result.audio.durationMs,
          pcm16Base64: result.audio.pcm16Base64,
          byteLength: result.audio.byteLength,
        },
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Speech synthesis failed") });
    }
  });

  app.get("/api/voice/synthesize", async (req, res) => {
    try {
      const text = typeof req.query.text === "string" ? req.query.text : "";
      if (!text) {
        res.status(400).json({ error: "Missing required query 'text'" });
        return;
      }
      const emotion = typeof req.query.emotion === "string" ? (req.query.emotion as any) : undefined;
      const language = typeof req.query.language === "string" ? (req.query.language as any) : undefined;
      const modeParam = typeof req.query.mode === "string" ? req.query.mode : undefined;
      const voiceParam = typeof req.query.voicePreset === "string" ? req.query.voicePreset : undefined;
      const { voiceSynthesizer } = await import("../voice/index.ts");
      const { normalizePersonalityMode, normalizeGeminiVoicePreset } = await import("../personality/index.ts");
      const explicitMode = normalizePersonalityMode(modeParam);
      const explicitVoice = normalizeGeminiVoicePreset(voiceParam);
      const keyMeta = resolveApiKeyWithMetadata();
      const result = await voiceSynthesizer.synthesize(
        text,
        {
          forceEmotion: emotion,
          forceLanguage: language,
          ...(explicitMode ? { personalityMode: explicitMode } : {}),
          ...(explicitVoice ? { voicePreset: explicitVoice } : {}),
        },
        {
          format: "wav",
          ...(explicitMode ? { personalityMode: explicitMode } : {}),
          ...(explicitVoice ? { voicePreset: explicitVoice } : {}),
        },
        keyMeta.key
      );

      if (result.audio.wavBuffer) {
        res.setHeader("Content-Type", "audio/wav");
        res.setHeader("Content-Length", result.audio.wavBuffer.length);
        res.setHeader("Cache-Control", "no-cache");
        res.status(200).send(result.audio.wavBuffer);
      } else {
        res.status(500).json({ error: "Audio buffer generation failed" });
      }
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Audio stream generation failed") });
    }
  });

  app.get("/api/voice/quick-ack", async (req, res) => {
    try {
      const text = typeof req.query.text === "string" ? req.query.text : "";
      const language = typeof req.query.language === "string" ? (req.query.language as any) : undefined;
      const { speechProsodyEngine } = await import("../voice/index.ts");
      const ack = speechProsodyEngine.getQuickAcknowledgement(text, language);
      res.status(200).json({ ok: true, acknowledgement: ack });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Quick ack failed") });
    }
  });

  app.post("/api/voice/validate-sentence", async (req, res) => {
    try {
      const { text, language, userPrompt } = req.body || {};
      if (!text || typeof text !== "string") {
        res.status(400).json({ error: "Missing required string 'text'" });
        return;
      }
      const { sentenceQualityGate, languageManager } = await import("../voice/index.ts");
      const targetLang = (language as any) || languageManager.detectLanguage(text).language;
      const result = sentenceQualityGate.validateAndRefine(text, targetLang, { userPrompt });
      res.status(200).json({ ok: true, language: targetLang, ...result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Sentence validation failed") });
    }
  });

  app.post("/api/voice/conversation-pacing", async (req, res) => {
    try {
      const { userPrompt, language, dialogueHistory, mode } = req.body || {};
      if (!userPrompt || typeof userPrompt !== "string") {
        res.status(400).json({ error: "Missing required string 'userPrompt'" });
        return;
      }
      const { humanConversationEngine, languageManager } = await import("../voice/index.ts");
      const { personalityEngine, normalizePersonalityMode } = await import("../personality/index.ts");
      const explicitMode = normalizePersonalityMode(mode);
      const { profile } = await personalityEngine.resolveProfile({
        query: userPrompt,
        explicitMode,
      });
      const targetLang = (language as any) || languageManager.detectLanguage(userPrompt).language;
      const result = humanConversationEngine.decidePacing(
        userPrompt,
        targetLang,
        dialogueHistory || [],
        profile.mode.mode,
      );
      res.status(200).json({ ok: true, language: targetLang, mode: profile.mode.mode, ...result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Conversation pacing evaluation failed") });
    }
  });

  app.post("/api/voice/reaction", async (req, res) => {
    try {
      const { text, emotion, language, context } = req.body || {};
      if (!text || typeof text !== "string") {
        res.status(400).json({ error: "Missing required string 'text'" });
        return;
      }
      const { naturalReactionEngine, languageManager, speechProsodyEngine } = await import("../voice/index.ts");
      const { personalityEngine, normalizePersonalityMode } = await import("../personality/index.ts");
      const explicitMode = normalizePersonalityMode(context?.personalityMode);
      const { profile } = await personalityEngine.resolveProfile({
        query: context?.userPrompt || text,
        explicitMode,
      });
      const targetLang = (language as any) || languageManager.detectLanguage(text).language;
      const targetEmotion = (emotion as any) || speechProsodyEngine.detectEmotion(text, context);
      const result = naturalReactionEngine.decideReaction(text, targetEmotion, targetLang, {
        ...context,
        personalityMode: profile.mode.mode,
        traitOverrides: context?.traitOverrides ?? profile.mode.traits,
      });
      res.status(200).json({ ok: true, language: targetLang, emotion: targetEmotion, ...result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Reaction decision failed") });
    }
  });

  // ── Phase 17 — Intelligence 2.0 REST Endpoints ───────────────────────────
  app.post("/api/intelligence/evaluate", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/intelligence/evaluate"))) return;

      const { input, contextId, device } = req.body || {};
      if (!input || typeof input !== "string") {
        res.status(400).json({ error: "Missing required string 'input'" });
        return;
      }
      const { intelligenceCoordinator } = await import("../intelligence/index.ts");
      const decision = intelligenceCoordinator.evaluate(input, contextId || "default", undefined, device);
      res.status(200).json({ ok: true, decision });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Intelligence evaluation failed") });
    }
  });

  app.post("/api/intelligence/execute", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/intelligence/execute"))) return;

      const { input, contextId, device } = req.body || {};
      if (!input || typeof input !== "string") {
        res.status(400).json({ error: "Missing required string 'input'" });
        return;
      }
      const { intelligenceCoordinator } = await import("../intelligence/index.ts");
      const result = await intelligenceCoordinator.execute(input, contextId || "default", undefined, undefined, device);
      res.status(200).json(result);
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Intelligence execution failed") });
    }
  });

  app.get("/api/intelligence/task/active", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const contextId = (req.query.contextId as string) || "default";
      const { contextFusionEngine } = await import("../intelligence/index.ts");
      const activeTask = contextFusionEngine.getActiveTask(contextId);
      res.status(200).json({ ok: true, activeTask });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve active task") });
    }
  });

  app.get("/api/intelligence/traces", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const limit = parseInt((req.query.limit as string) || "50", 10);
      const { intelligenceTrace } = await import("../intelligence/index.ts");
      const traces = intelligenceTrace.listTraces(limit);
      res.status(200).json({ ok: true, traces });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve traces") });
    }
  });

  app.post("/api/intelligence/context", requireAuthenticatedClient, async (req: any, res) => {
    const authCtx = req.authContext as AuthenticatedHttpContext;
    const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
    const logReject = (reason: string, status: number, error: string) => {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as any,
          ipAddress: authCtx.ipAddress,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
        },
        target: { resource: "/api/intelligence/context" },
        decision: "BLOCK",
        reason,
        riskLevel: status === 403 ? "HIGH" : "MEDIUM",
      });
      res.status(status).json({ error });
    };

    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/intelligence/context"))) return;

      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return logReject("INVALID_INTELLIGENCE_CONTEXT: Request body must be a JSON object.", 400, "INVALID_INTELLIGENCE_CONTEXT: Request body must be a JSON object.");
      }

      const ALLOWED_TOP_KEYS = new Set(["contextId", "file", "app", "website", "preferences"]);
      const dangerousKeys = ["__proto__", "constructor", "prototype"];
      for (const dk of dangerousKeys) {
        if (Object.prototype.hasOwnProperty.call(body, dk)) {
          return logReject(`INVALID_INTELLIGENCE_CONTEXT: Forbidden key '${dk}'.`, 400, `INVALID_INTELLIGENCE_CONTEXT: Forbidden key '${dk}' detected.`);
        }
      }
      for (const k of Object.keys(body)) {
        if (!ALLOWED_TOP_KEYS.has(k)) {
          return logReject(`INVALID_INTELLIGENCE_CONTEXT: Unexpected key '${k}'.`, 400, `INVALID_INTELLIGENCE_CONTEXT: Unexpected property '${k}'.`);
        }
      }

      const { contextId, file, app: appName, website, preferences } = body;
      if (contextId !== undefined) {
        if (typeof contextId !== "string" || !/^[a-zA-Z0-9_.:-]{1,64}$/.test(contextId)) {
          return logReject("INVALID_INTELLIGENCE_CONTEXT: Invalid contextId.", 400, "INVALID_INTELLIGENCE_CONTEXT: 'contextId' must be 1-64 safe characters.");
        }
        // Prevent remote devices from overwriting another user's context
        if (
          authCtx.authType === "remote_device" &&
          contextId !== authCtx.identityId &&
          contextId !== authCtx.deviceId
        ) {
          return logReject(
            `UNAUTHORIZED_CONTEXT_TARGET: Device '${authCtx.identityId}' cannot mutate context '${contextId}'.`,
            403,
            "UNAUTHORIZED_CONTEXT_TARGET: Remote clients may only update their own contextId.",
          );
        }
      }

      const { isDlpClean } = await import("../memory/SharedMemoryManager.ts");
      const { contentSanitizer } = await import("../security/ContentSanitizer.ts");
      for (const [fieldName, fieldVal] of [
        ["file", file],
        ["app", appName],
        ["website", website],
      ] as const) {
        if (fieldVal !== undefined) {
          if (typeof fieldVal !== "string" || fieldVal.length > 512) {
            return logReject(`INVALID_INTELLIGENCE_CONTEXT: '${fieldName}' must be a string <= 512 chars.`, 400, `INVALID_INTELLIGENCE_CONTEXT: '${fieldName}' must be a string <= 512 chars.`);
          }
          if (!isDlpClean(fieldVal) || contentSanitizer.scanForPromptInjection(fieldVal, { source: "intelligence_context" }).hasInjectionAttempt) {
            return logReject(`INVALID_INTELLIGENCE_CONTEXT: Unsafe content in '${fieldName}'.`, 422, `INVALID_INTELLIGENCE_CONTEXT: '${fieldName}' contains disallowed secret or injection content.`);
          }
        }
      }

      const cid =
        contextId ||
        (authCtx.authType === "remote_device" ? authCtx.identityId : "default");
      const { contextFusionEngine, userPreferenceResolver } = await import("../intelligence/index.ts");

      if (preferences !== undefined) {
        if (!preferences || typeof preferences !== "object" || Array.isArray(preferences)) {
          return logReject("INVALID_PREFERENCES: 'preferences' must be a JSON object.", 400, "INVALID_PREFERENCES: 'preferences' must be a JSON object.");
        }
        // Protected security preference `autoConfirmLowRisk` is never mutable via /api/intelligence/context
        if (Object.prototype.hasOwnProperty.call(preferences, "autoConfirmLowRisk")) {
          return logReject(
            "PROTECTED_PREFERENCE: Attempted mutation of 'autoConfirmLowRisk' via /api/intelligence/context.",
            403,
            "PROTECTED_PREFERENCE: 'autoConfirmLowRisk' cannot be modified through /api/intelligence/context.",
          );
        }
        // `preferredWorkspace` requires authorized local admin operator preference flow
        if (Object.prototype.hasOwnProperty.call(preferences, "preferredWorkspace")) {
          const isAuthorizedLocalAdmin =
            authCtx.authType === "operator" && authCtx.isLocal && authCtx.role === "admin";
          if (!isAuthorizedLocalAdmin) {
            return logReject(
              "PROTECTED_PREFERENCE: Unauthorized mutation of 'preferredWorkspace' via /api/intelligence/context.",
              403,
              "PROTECTED_PREFERENCE: 'preferredWorkspace' may only be updated by an authorized local admin operator.",
            );
          }
        }

        // Validate preference strings for DLP & prompt injection
        for (const [pk, pv] of Object.entries(preferences)) {
          if (typeof pv === "string") {
            if (!isDlpClean(pv) || contentSanitizer.scanForPromptInjection(pv, { source: `pref_${pk}` }).hasInjectionAttempt) {
              return logReject(`INVALID_PREFERENCES: Unsafe value for '${pk}'.`, 422, `INVALID_PREFERENCES: Preference '${pk}' contains disallowed secret or injection content.`);
            }
          }
        }

        try {
          userPreferenceResolver.updatePreferencesWithProvenance(cid, preferences, {
            source: authCtx.authType === "operator" ? "operator" : "api",
            actorId: authCtx.identityId,
            role: authCtx.role,
            isLocal: authCtx.isLocal,
            isStepUpAuthenticated: authCtx.isStepUpAuthenticated,
          });
        } catch (prefErr: any) {
          const msg = prefErr?.message || "Invalid preferences";
          const status = msg.includes("PROTECTED_PREFERENCE") ? 403 : 400;
          return logReject(msg, status, msg);
        }
      }

      if (file !== undefined) contextFusionEngine.setCurrentFile(cid, file);
      if (appName !== undefined) contextFusionEngine.setCurrentApplication(cid, appName);
      if (website !== undefined) contextFusionEngine.setCurrentWebsite(cid, website);

      securityAuditLogger.logEvent({
        eventType: "TOOL_CONFIRMED",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as any,
          ipAddress: authCtx.ipAddress,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
        },
        target: { resource: "/api/intelligence/context" },
        decision: "ALLOW",
        reason: `INTELLIGENCE_CONTEXT_UPDATED: Context '${cid}' updated by '${authCtx.identityId}'.`,
        riskLevel: "LOW",
        metadata: {
          contextId: cid,
          updatedFields: Object.keys(body),
          preferenceKeys: preferences ? Object.keys(preferences) : [],
        },
      });

      const fused = contextFusionEngine.fuseContext(cid);
      res.status(200).json({ ok: true, context: fused });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Context update failed") });
    }
  });

  // ── Phase 19 — Advanced Context Fusion REST Endpoints ────────────────────
  app.post(["/api/intelligence/unified-context", "/api/context/unified"], requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/context/unified"))) return;

      const { contextId, overrides, device, input } = req.body || {};
      const { contextFusionCoordinator } = await import("../intelligence/index.ts");
      const unifiedContext = await contextFusionCoordinator.fuseUnifiedContext(
        contextId || "default",
        overrides,
        device,
        input
      );
      res.status(200).json({ ok: true, unifiedContext });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Unified context fusion failed") });
    }
  });

  app.post(["/api/intelligence/resolve-reference", "/api/context/resolve-reference"], requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/context/resolve-reference"))) return;

      const { input, contextId } = req.body || {};
      if (!input || typeof input !== "string") {
        res.status(400).json({ error: "Missing required string 'input'" });
        return;
      }
      const { contextFusionEngine, referenceResolver } = await import("../intelligence/index.ts");
      const base = contextFusionEngine.fuseContext(contextId || "default");
      const reference = referenceResolver.resolveReference(input, base);
      res.status(200).json({ ok: true, reference });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Reference resolution failed") });
    }
  });

  app.get(["/api/intelligence/provenance", "/api/context/provenance"], requireAuthenticatedClient, async (req: any, res) => {
    try {
      const limit = parseInt((req.query.limit as string) || "50", 10);
      const { contextProvenanceTracker } = await import("../intelligence/index.ts");
      const records = contextProvenanceTracker.listRecentProvenance(limit);
      res.status(200).json({ ok: true, provenance: records });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve provenance") });
    }
  });

  // ── Phase 18 — Adaptive Personal Brain REST Endpoints (secured FINDING-AUD-03) ──
  const ALLOWED_BRAIN_ROLES = new Set([
    "admin",
    "standard",
    "operator",
    "restricted",
    "guest",
    "read_only",
  ]);
  const ALLOWED_BRAIN_CATEGORIES = new Set([
    "preference",
    "correction",
    "communication_style",
    "command_pattern",
    "coding_preference",
    "workflow_preference",
    "ui_preference",
    "identity",
    "behavior",
    "credentials",
  ]);

  const validateBrainCallerContext = (req: any, res: any): {
    authCtx: AuthenticatedHttpContext;
    role: string;
    isLocalAdmin: boolean;
    hasGenuineStepUp: boolean;
  } | null => {
    const authCtx: AuthenticatedHttpContext | undefined = req.authContext;
    const role = String(authCtx?.role || "").toLowerCase();
    if (!authCtx || !ALLOWED_BRAIN_ROLES.has(role)) {
      res.status(403).json({
        ok: false,
        error: `FORBIDDEN_ROLE: Role '${role || "unknown"}' is not permitted to access brain endpoints.`,
      });
      return null;
    }
    const isReadOnlyRole = READ_ONLY_ROLES.has(role);
    const isLocalAdmin = Boolean(
      authCtx.authType === "operator" && authCtx.isLocal && role === "admin",
    );
    const hasGenuineStepUp = Boolean(authCtx.isStepUpAuthenticated) && !isReadOnlyRole;
    return { authCtx, role, isLocalAdmin, hasGenuineStepUp };
  };

  app.post("/api/brain/learn", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const caller = validateBrainCallerContext(req, res);
      if (!caller) return;
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, caller.authCtx.identityId, "/api/brain/learn"))) return;

      const body = req.body || {};
      if (
        body.approved === true ||
        body.isStepUpAuthenticated === true ||
        body.autoApprove === true ||
        body.bypassApproval === true ||
        body.ownerId !== undefined ||
        body.actorId !== undefined ||
        body.role !== undefined
      ) {
        const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: {
            identityId: caller.authCtx.identityId,
            role: caller.authCtx.role as IdentityRole,
            ipAddress: caller.authCtx.ipAddress || "127.0.0.1",
            sessionId: caller.authCtx.sessionId,
          },
          target: { resource: "/api/brain/learn" },
          decision: "BLOCK",
          reason: "SPOOFED_TRUST_REJECTED: Client supplied privilege/identity/approval fields in /api/brain/learn body.",
          riskLevel: "HIGH",
        });
        res.status(403).json({
          ok: false,
          error: "SPOOFED_TRUST_REJECTED: Approval, role, owner, and step-up trust fields must be authenticated server-side.",
        });
        return;
      }

      const {
        utterance,
        category: requestedCategory,
        key: requestedKey,
        userId: requestedUserId,
        projectId: bodyProjectId,
        projectName: bodyProjectName,
        useActiveProject,
        scope: requestedScope,
      } = body;
      if (!utterance || typeof utterance !== "string") {
        res.status(400).json({ error: "Missing required string 'utterance'" });
        return;
      }
      if (requestedCategory !== undefined && !ALLOWED_BRAIN_CATEGORIES.has(String(requestedCategory))) {
        res.status(400).json({ ok: false, error: `Invalid category '${String(requestedCategory)}'.` });
        return;
      }

      if (
        typeof bodyProjectId === "string" &&
        bodyProjectId.trim().length > 0 &&
        typeof bodyProjectName === "string" &&
        bodyProjectName.trim().length > 0 &&
        bodyProjectId.trim().toLowerCase() !== bodyProjectName.trim().toLowerCase()
      ) {
        res.status(400).json({
          ok: false,
          errorCode: "INVALID_PROJECT_INPUT",
          error: "Conflicting projectId and projectName supplied.",
        });
        return;
      }

      const targetUserId =
        typeof requestedUserId === "string" && requestedUserId.trim().length > 0
          ? requestedUserId.trim()
          : caller.authCtx.identityId;
      if (targetUserId !== caller.authCtx.identityId) {
        if (!caller.isLocalAdmin) {
          res.status(403).json({
            ok: false,
            error: "FORBIDDEN: Cross-user brain mutation is not permitted.",
          });
          return;
        }
        if (!caller.hasGenuineStepUp) {
          res.status(403).json({
            ok: false,
            error: "STEP_UP_REQUIRED: Cross-user brain mutation requires genuine step-up verification.",
          });
          return;
        }
      }

      const requestedProject =
        typeof bodyProjectId === "string" && bodyProjectId.trim().length > 0
          ? bodyProjectId.trim()
          : typeof bodyProjectName === "string" && bodyProjectName.trim().length > 0
            ? bodyProjectName.trim()
            : undefined;
      const wantsProjectResolution = Boolean(
        requestedProject || useActiveProject === true || requestedScope === "project",
      );

      let resolvedProjectId: string | undefined;
      let resolvedProjectName: string | undefined;
      if (wantsProjectResolution) {
        const { resolveAuthoritativeProjectScope } = await import(
          "../projects/ProjectContinuityResolver.ts"
        );
        const projScope = await resolveAuthoritativeProjectScope({
          requestedProject,
          ownerId: targetUserId,
          actorRole: caller.authCtx.role,
          isLocal: caller.authCtx.isLocal !== false,
          allowActiveFallback: Boolean(useActiveProject === true || requestedScope === "project"),
          requireActiveProject: Boolean(useActiveProject === true || requestedScope === "project"),
        });
        if (projScope.status === "rejected") {
          const httpCode =
            projScope.errorCode === "PROJECT_UNAUTHORIZED"
              ? 403
              : projScope.errorCode === "PROJECT_NOT_FOUND"
                ? 404
                : 400;
          return res.status(httpCode).json({
            ok: false,
            errorCode: projScope.errorCode,
            error: projScope.reason,
          });
        }
        if (projScope.status === "resolved") {
          resolvedProjectId = projScope.projectId;
          resolvedProjectName = projScope.projectName;
        }
      }

      const { isDlpClean } = await import("../memory/SharedMemoryManager.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      if (
        !isDlpClean(utterance) ||
        outputDataFirewall.sanitizeResult(utterance).redactedCount > 0 ||
        (requestedKey && !isDlpClean(String(requestedKey)))
      ) {
        return res.status(422).json({
          error: "DLP_SECRET_REJECTED: Secrets or credentials cannot be stored via brain learning.",
          blocked: true,
        });
      }
      const { contentSanitizer } = await import("../security/ContentSanitizer.ts");
      if (contentSanitizer.scanForPromptInjection(utterance).hasInjectionAttempt) {
        return res.status(422).json({
          error: "PROMPT_INJECTION_BLOCKED: Utterance contains unsafe prompt-injection patterns.",
          blocked: true,
        });
      }

      const {
        learningSignalDetector,
        preferenceExtractor,
        promptKnowledgeExtractor,
        mapCognitiveCategoryToCanonical,
        isSensitiveCognitiveRecord,
      } = await import("../brain/index.ts");
      const learningIntent = learningSignalDetector.classifyLearningIntent(utterance);
      const detectedSignal = learningIntent.signal;
      const extracted = detectedSignal ? preferenceExtractor.extractMemory(detectedSignal) : null;
      const hasExplicitStructure =
        requestedCategory !== undefined || (typeof requestedKey === "string" && requestedKey.trim().length > 0);

      // Strict RAM-only temporary learning route (NEVER calls GoverningMemoryGate or disk)
      if (body.temporaryOnly === true || learningIntent.intent === "temporary_learning") {
        const { sessionContextManager } = await import("../companion/SessionContextManager.ts");
        const requestedTtlMs =
          typeof body.ttlMs === "number" && Number.isFinite(body.ttlMs)
            ? body.ttlMs
            : learningIntent.ttlMs;
        const temporaryItem = sessionContextManager.addTemporaryLearning({
          sessionId: caller.authCtx.sessionId || `http_${caller.authCtx.identityId}`,
          ownerId: targetUserId,
          key:
            typeof requestedKey === "string" && requestedKey.trim().length > 0
              ? requestedKey.trim()
              : extracted?.key,
          category: String(requestedCategory || extracted?.category || "temporary_rule"),
          content: extracted?.text || learningIntent.extractedStatement || utterance.trim(),
          ttlMs: requestedTtlMs,
          sourceUtterance: utterance.trim(),
        });
        return res.status(200).json({
          ok: true,
          status: "temporary_stored",
          intent: "temporary_learning",
          persistentWrite: false,
          temporaryItem,
          learningIntent,
          ...(resolvedProjectId ? { projectId: resolvedProjectId, projectName: resolvedProjectName } : {}),
          message: "Temporary session learning stored in RAM only.",
        });
      }

      if (!hasExplicitStructure) {
        if (learningIntent.intent === "learning_history") {
          return res.status(200).json({
            ok: true,
            status: "read_only",
            intent: "learning_history",
            persistentWrite: false,
            historyEndpoint: "/api/memories/lifecycle-history",
            learningIntent,
            message: "Read-only learning history requested; no memory write created.",
          });
        }
        if (learningIntent.intent === "knowledge_rollback") {
          const explicitMemoryId =
            typeof body.memoryId === "string" && body.memoryId.trim().length > 0
              ? body.memoryId.trim()
              : undefined;
          const explicitTargetVersion =
            body.targetVersion !== undefined && body.targetVersion !== null
              ? Number(body.targetVersion)
              : undefined;
          if (!explicitMemoryId) {
            return res.status(200).json({
              ok: true,
              status: "deferred",
              intent: "knowledge_rollback",
              persistentWrite: false,
              deferredToPhase: "14.5",
              rollbackEndpoint: "/api/memories/:id/rollback",
              versionsEndpoint: "/api/memories/:id/versions",
              learningIntent,
              message:
                "Specify a memoryId (or use POST /api/memories/:id/rollback after inspecting /versions) to propose a governed rollback.",
            });
          }

          const { memoryManager } = await import("../memory/MemoryManager.ts");
          const { memoryStore } = await import("../memory/MemoryStore.ts");
          const { MemoryLifecycleEngine } = await import("../memory/MemoryLifecycleEngine.ts");
          const { memoryLifecycleHistory } = await import("../memory/MemoryLifecycleHistory.ts");
          const { approvedMemoryPersistenceAdapter } = await import(
            "../memory/ApprovedMemoryPersistenceAdapter.ts"
          );
          const activeStore =
            (memoryManager as any)._store ||
            (approvedMemoryPersistenceAdapter as any)?.store ||
            memoryStore;
          const engine = new MemoryLifecycleEngine(activeStore, memoryLifecycleHistory);
          const rb = await engine.proposeRollback(explicitMemoryId, {
            targetVersion: explicitTargetVersion,
            expectedVersion:
              body.expectedVersion !== undefined ? Number(body.expectedVersion) : undefined,
            actorId: caller.isLocalAdmin ? undefined : caller.authCtx.identityId,
            actorRole: caller.authCtx.role,
            sessionId: caller.authCtx.sessionId,
            projectId: resolvedProjectName,
            reason: utterance.trim(),
            isStepUpAuthenticated: caller.hasGenuineStepUp,
          });
          if (!rb.success) {
            const errMsg = rb.error || "Rollback proposal failed.";
            if (errMsg.includes("MEMORY_NOT_FOUND") || errMsg.includes("ROLLBACK_VERSION_NOT_FOUND")) {
              return res.status(404).json({ ok: false, error: errMsg });
            }
            if (errMsg.includes("STALE_RECORD_CONFLICT")) {
              return res.status(409).json({ ok: false, error: errMsg });
            }
            if (
              errMsg.includes("UNAUTHORIZED_") ||
              errMsg.includes("FORBIDDEN_ROLE") ||
              errMsg.includes("PROJECT_SCOPE_CONFLICT")
            ) {
              return res.status(403).json({ ok: false, error: errMsg });
            }
            return res.status(422).json({ ok: false, error: errMsg });
          }
          return res.status(202).json({
            ok: true,
            status: "pending_approval",
            intent: "knowledge_rollback",
            action: "ROLLBACK",
            persistentWrite: false,
            requestId: rb.requestId,
            memoryId: rb.memoryId,
            fromVersion: rb.fromVersion,
            targetVersion: rb.targetVersion,
            comparison: rb.comparison,
            learningIntent,
            message: `Rollback proposal to v${rb.targetVersion} created. Awaiting human confirmation.`,
          });
        }
        if (learningIntent.intent === "normal_chat" || learningIntent.intent === "task_instruction") {
          return res.status(200).json({
            ok: true,
            status: "ignored",
            intent: learningIntent.intent,
            persistentWrite: false,
            learningIntent,
            message: "Normal chat or single-task instructions do not create memory proposals.",
          });
        }

        const multiClauseCount = promptKnowledgeExtractor.splitAtomicStatements(utterance).length;
        if (!detectedSignal || multiClauseCount > 1) {
          const extractionResult = await promptKnowledgeExtractor.extractAndPropose({
            utterance,
            intent:
              learningIntent.intent === "knowledge_update"
                ? "knowledge_update"
                : "persistent_learning",
            extractedStatement: learningIntent.extractedStatement,
            signal: detectedSignal,
            ownerId: targetUserId,
            projectId: resolvedProjectId,
            projectName: resolvedProjectName,
            sessionId: caller.authCtx.sessionId,
            actorRole: caller.authCtx.role,
            isStepUpAuthenticated: caller.hasGenuineStepUp,
            sourceChannel: "rest_brain_learn",
          });

          if (extractionResult.proposedCount === 0) {
            return res.status(422).json({
              ok: false,
              status: "validation_failed",
              intent: learningIntent.intent,
              rejectedCandidates: extractionResult.rejectedCandidates,
              error: "VALIDATION_FAILED: No valid knowledge candidates could be proposed.",
            });
          }

          return res.status(202).json({
            ok: true,
            status: "pending_approval",
            intent: learningIntent.intent,
            extractionMode: extractionResult.extractionMode,
            requestId: extractionResult.requests[0].id,
            requestIds: extractionResult.requests.map((r) => r.id),
            proposalsCount: extractionResult.proposedCount,
            proposals: extractionResult.proposals,
            rejectedCandidates: extractionResult.rejectedCandidates,
            comparisons: extractionResult.comparisons,
            learningIntent,
            ...(resolvedProjectId ? { projectId: resolvedProjectId, projectName: resolvedProjectName } : {}),
            message: "Structured knowledge proposals queued. Awaiting operator confirmation.",
          });
        }
      }

      const cogCategory = (requestedCategory || extracted?.category || "preference") as any;
      const cogKey =
        typeof requestedKey === "string" && requestedKey.trim().length > 0
          ? requestedKey.trim()
          : extracted?.key || `preference.custom_${Date.now()}`;

      if (
        (requestedCategory || requestedKey) &&
        isSensitiveCognitiveRecord(cogCategory, cogKey) &&
        !caller.hasGenuineStepUp
      ) {
        res.status(403).json({
          ok: false,
          error: "STEP_UP_REQUIRED: Writing sensitive brain category requires genuine step-up verification.",
        });
        return;
      }

      const canonicalCategory = mapCognitiveCategoryToCanonical(cogCategory, cogKey);
      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const proposal = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          id: extracted?.id,
          category: canonicalCategory,
          key: cogKey,
          text: extracted?.text || utterance.trim(),
          source: "user_explicit",
          ...(resolvedProjectId
            ? { projectId: resolvedProjectId, memoryScope: "project" as const }
            : { memoryScope: "owner" as const }),
          cognitiveMeta: {
            category: cogCategory,
            key: cogKey,
            value: extracted?.value ?? utterance.trim(),
            importance: extracted?.importance ?? 3,
            confidence: extracted?.confidence ?? 0.8,
            sourceSignal: extracted?.sourceSignal ?? "explicit_statement",
            status: "active",
            usageCount: 1,
            reinforcementCount: 1,
            rawSignal: utterance.trim(),
          },
        },
        reason: "Adaptive brain learning proposal",
        confidence: extracted?.confidence ?? 0.8,
        source: "user_explicit",
        userId: targetUserId,
        actorRole: caller.authCtx.role,
        provenance: "HttpGateway.POST /api/brain/learn",
        sessionId: caller.authCtx.sessionId,
        ...(resolvedProjectId
          ? { projectId: resolvedProjectId, memoryScope: "project" as const }
          : { memoryScope: "owner" as const }),
        isStepUpAuthenticated: caller.hasGenuineStepUp,
      } as any);

      res.status(202).json({
        ok: true,
        status: "pending_approval",
        intent: learningIntent.intent,
        learningIntent,
        ...(resolvedProjectId ? { projectId: resolvedProjectId, projectName: resolvedProjectName } : {}),
        requestId: proposal.id,
        message: "Brain learning proposal queued. Awaiting operator confirmation.",
      });
    } catch (err: any) {
      const msg = err?.message || "Brain learning processing failed";
      if (msg.includes("DLP_SECRET_REJECTED") || msg.includes("PROMPT_INJECTION_BLOCKED")) {
        return res.status(422).json({ error: msg, blocked: true });
      }
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) return res.status(503).json({ error: msg, blocked: true });
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) return res.status(423).json({ error: msg, blocked: true });
      if (msg.includes("FORBIDDEN") || msg.includes("STEP_UP_REQUIRED")) {
        return res.status(403).json({ ok: false, error: msg });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // GET /api/brain/temporary-learnings — list non-expired RAM-only session learnings for active caller session
  app.get("/api/brain/temporary-learnings", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const caller = validateBrainCallerContext(req, res);
      if (!caller) return;
      const { sessionContextManager } = await import("../companion/SessionContextManager.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const sid = caller.authCtx.sessionId || `http_${caller.authCtx.identityId}`;
      const items = sessionContextManager.getTemporaryLearnings(sid, caller.authCtx.identityId);
      const sanitized = outputDataFirewall.sanitizeResult(items, {
        toolName: "GET /api/brain/temporary-learnings",
        sessionId: caller.authCtx.sessionId,
        ipAddress: caller.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, temporaryLearnings: sanitized });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to list temporary learnings") });
    }
  });

  // DELETE /api/brain/temporary-learnings — expire/clear active caller's RAM-only session learnings immediately
  app.delete("/api/brain/temporary-learnings", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const caller = validateBrainCallerContext(req, res);
      if (!caller) return;
      const { sessionContextManager } = await import("../companion/SessionContextManager.ts");
      const sid = caller.authCtx.sessionId || `http_${caller.authCtx.identityId}`;
      const clearedCount = sessionContextManager.clearTemporaryLearnings(sid, caller.authCtx.identityId);
      res.status(200).json({ ok: true, clearedCount, persistentWrite: false });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to clear temporary learnings") });
    }
  });

  app.get("/api/brain/preferences", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const caller = validateBrainCallerContext(req, res);
      if (!caller) return;

      const category = req.query.category as string | undefined;
      const status = req.query.status as any;
      const minConfidence = req.query.minConfidence ? parseFloat(req.query.minConfidence as string) : undefined;
      const requestedUserId =
        typeof req.query.userId === "string" && req.query.userId.trim().length > 0
          ? req.query.userId.trim()
          : caller.authCtx.identityId;
      const scopeAll = req.query.scope === "all";
      const includeSensitive = req.query.includeSensitive === "true";

      if (scopeAll || requestedUserId !== caller.authCtx.identityId) {
        if (!caller.isLocalAdmin) {
          res.status(403).json({
            ok: false,
            error: "FORBIDDEN: Cannot access another user's or global brain preferences.",
          });
          return;
        }
        if (!caller.hasGenuineStepUp) {
          res.status(403).json({
            ok: false,
            error: "STEP_UP_REQUIRED: Cross-user or global brain preference access requires genuine step-up verification.",
          });
          return;
        }
      }

      const {
        cognitiveLearningCoordinator,
        isSensitiveCognitiveRecord,
      } = await import("../brain/index.ts");

      if (
        (includeSensitive || (category && isSensitiveCognitiveRecord(category))) &&
        !caller.hasGenuineStepUp
      ) {
        res.status(403).json({
          ok: false,
          error: "STEP_UP_REQUIRED: Accessing sensitive brain preference categories requires genuine step-up verification.",
        });
        return;
      }

      const preferences = await cognitiveLearningCoordinator.listPreferences({
        category: category as any,
        status,
        minConfidence,
        ownerId: scopeAll ? undefined : requestedUserId,
        includeShared: scopeAll && caller.isLocalAdmin && caller.hasGenuineStepUp,
      });

      const roleSafe = caller.hasGenuineStepUp
        ? preferences
        : preferences.filter((p) => !isSensitiveCognitiveRecord(p.category, p.key));

      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const sanitized = outputDataFirewall.sanitizeResult(roleSafe, {
        toolName: "GET /api/brain/preferences",
        sessionId: caller.authCtx.sessionId,
        ipAddress: caller.authCtx.ipAddress,
      }).sanitized;

      res.status(200).json({ ok: true, preferences: sanitized });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to list cognitive preferences") });
    }
  });

  app.get("/api/brain/prompt", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const caller = validateBrainCallerContext(req, res);
      if (!caller) return;

      const requestedUserId =
        typeof req.query.userId === "string" && req.query.userId.trim().length > 0
          ? req.query.userId.trim()
          : caller.authCtx.identityId;
      const includeSensitive = req.query.includeSensitive === "true";

      if (requestedUserId !== caller.authCtx.identityId) {
        if (!caller.isLocalAdmin) {
          res.status(403).json({
            ok: false,
            error: "FORBIDDEN: Cannot read another user's adaptive brain prompt.",
          });
          return;
        }
        if (!caller.hasGenuineStepUp) {
          res.status(403).json({
            ok: false,
            error: "STEP_UP_REQUIRED: Cross-user adaptive prompt access requires genuine step-up verification.",
          });
          return;
        }
      }

      if (includeSensitive && !caller.hasGenuineStepUp) {
        res.status(403).json({
          ok: false,
          error: "STEP_UP_REQUIRED: Sensitive preferences in adaptive prompt require genuine step-up verification.",
        });
        return;
      }

      const { cognitiveLearningCoordinator } = await import("../brain/index.ts");
      const rawPrompt = await cognitiveLearningCoordinator.getAdaptivePrompt(800, 0.6, {
        ownerId: requestedUserId,
        includeShared: false,
        includeSensitive: caller.hasGenuineStepUp && includeSensitive,
      });

      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const prompt = outputDataFirewall.sanitizeResult(rawPrompt, {
        toolName: "GET /api/brain/prompt",
        sessionId: caller.authCtx.sessionId,
        ipAddress: caller.authCtx.ipAddress,
      }).sanitized;

      res.status(200).json({ ok: true, prompt });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to synthesize adaptive prompt") });
    }
  });

  app.get("/api/brain/patterns", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const caller = validateBrainCallerContext(req, res);
      if (!caller) return;

      if (caller.role === "guest") {
        res.status(403).json({
          ok: false,
          error: "FORBIDDEN_ROLE: Guests are not permitted to inspect command execution patterns.",
        });
        return;
      }

      const requestedUserId =
        typeof req.query.userId === "string" && req.query.userId.trim().length > 0
          ? req.query.userId.trim()
          : caller.authCtx.identityId;
      const scopeAll = req.query.scope === "all";

      if (scopeAll || requestedUserId !== caller.authCtx.identityId) {
        if (!caller.isLocalAdmin) {
          res.status(403).json({
            ok: false,
            error: "FORBIDDEN: Cannot access another user's command patterns.",
          });
          return;
        }
        if (!caller.hasGenuineStepUp) {
          res.status(403).json({
            ok: false,
            error: "STEP_UP_REQUIRED: Cross-user or global command pattern inspection requires genuine step-up verification.",
          });
          return;
        }
      }

      const minFreqRaw = req.query.minFrequency ? parseInt(req.query.minFrequency as string, 10) : 3;
      const minFreq = Number.isFinite(minFreqRaw) && minFreqRaw >= 1 ? minFreqRaw : 3;
      const { cognitiveLearningCoordinator } = await import("../brain/index.ts");
      const rawPatterns = await cognitiveLearningCoordinator.getFrequentCommands(
        minFreq,
        scopeAll ? undefined : { ownerId: requestedUserId, includeShared: caller.isLocalAdmin && caller.hasGenuineStepUp },
      );

      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const patterns = rawPatterns.map((p) => ({
        ...p,
        patternKey: outputDataFirewall.sanitizeResult(p.patternKey).sanitized,
        toolName: outputDataFirewall.sanitizeResult(p.toolName).sanitized,
        target: outputDataFirewall.sanitizeResult(p.target).sanitized,
        ...(p.contextHints
          ? {
              contextHints: outputDataFirewall.sanitizeResult(p.contextHints, {
                toolName: "GET /api/brain/patterns",
                sessionId: caller.authCtx.sessionId,
                ipAddress: caller.authCtx.ipAddress,
              }).sanitized,
            }
          : {}),
      }));

      res.status(200).json({ ok: true, patterns });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get command patterns") });
    }
  });

  app.post("/api/brain/feedback", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const caller = validateBrainCallerContext(req, res);
      if (!caller) return;
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, caller.authCtx.identityId, "/api/brain/feedback"))) return;

      const body = req.body || {};
      if (
        body.approved === true ||
        body.isStepUpAuthenticated === true ||
        body.autoApprove === true ||
        body.bypassApproval === true
      ) {
        res.status(403).json({
          ok: false,
          error: "SPOOFED_TRUST_REJECTED: Approval and step-up trust flags must be authenticated server-side.",
        });
        return;
      }

      const { text, category: requestedCategory, key: requestedKey, userId: requestedUserId } = body;
      if (!text || typeof text !== "string") {
        res.status(400).json({ error: "Missing required string 'text'" });
        return;
      }
      if (requestedCategory !== undefined && !ALLOWED_BRAIN_CATEGORIES.has(String(requestedCategory))) {
        res.status(400).json({ ok: false, error: `Invalid category '${String(requestedCategory)}'.` });
        return;
      }

      const targetUserId =
        typeof requestedUserId === "string" && requestedUserId.trim().length > 0
          ? requestedUserId.trim()
          : caller.authCtx.identityId;
      if (targetUserId !== caller.authCtx.identityId) {
        if (!caller.isLocalAdmin) {
          res.status(403).json({ ok: false, error: "FORBIDDEN: Cross-user brain feedback is not permitted." });
          return;
        }
        if (!caller.hasGenuineStepUp) {
          res.status(403).json({ ok: false, error: "STEP_UP_REQUIRED: Cross-user feedback requires genuine step-up verification." });
          return;
        }
      }

      const { isDlpClean } = await import("../memory/SharedMemoryManager.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      if (
        !isDlpClean(text) ||
        outputDataFirewall.sanitizeResult(text).redactedCount > 0 ||
        (requestedKey && !isDlpClean(String(requestedKey)))
      ) {
        return res.status(422).json({
          error: "DLP_SECRET_REJECTED: Secrets or credentials cannot be stored via brain feedback.",
          blocked: true,
        });
      }
      const { contentSanitizer } = await import("../security/ContentSanitizer.ts");
      if (contentSanitizer.scanForPromptInjection(text).hasInjectionAttempt) {
        return res.status(422).json({
          error: "PROMPT_INJECTION_BLOCKED: Feedback contains unsafe prompt-injection patterns.",
          blocked: true,
        });
      }

      const {
        learningSignalDetector,
        preferenceExtractor,
        mapCognitiveCategoryToCanonical,
        isSensitiveCognitiveRecord,
      } = await import("../brain/index.ts");
      const detectedSignal = learningSignalDetector.detectSignal(text);
      const extracted = detectedSignal ? preferenceExtractor.extractMemory(detectedSignal) : null;
      const cogCategory = (requestedCategory || extracted?.category || "correction") as any;
      const cogKey =
        typeof requestedKey === "string" && requestedKey.trim().length > 0
          ? requestedKey.trim()
          : extracted?.key || `feedback.custom_${Date.now()}`;

      if (
        (requestedCategory || requestedKey) &&
        isSensitiveCognitiveRecord(cogCategory, cogKey) &&
        !caller.hasGenuineStepUp
      ) {
        res.status(403).json({
          ok: false,
          error: "STEP_UP_REQUIRED: Feedback targeting a sensitive brain category requires genuine step-up verification.",
        });
        return;
      }

      const canonicalCategory = mapCognitiveCategoryToCanonical(cogCategory, cogKey);
      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const proposal = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          id: extracted?.id,
          category: canonicalCategory,
          key: cogKey,
          text: extracted?.text || text.trim(),
          source: "user_explicit",
          cognitiveMeta: {
            category: cogCategory,
            key: cogKey,
            value: extracted?.value ?? text.trim(),
            importance: extracted?.importance ?? 4,
            confidence: extracted?.confidence ?? 0.85,
            sourceSignal: extracted?.sourceSignal ?? "explicit_correction",
            status: "active",
            usageCount: 1,
            reinforcementCount: 1,
            rawSignal: text.trim(),
          },
        },
        reason: "Adaptive brain feedback proposal",
        confidence: extracted?.confidence ?? 0.85,
        source: "user_explicit",
        userId: targetUserId,
        actorRole: caller.authCtx.role,
        provenance: "HttpGateway.POST /api/brain/feedback",
        sessionId: caller.authCtx.sessionId,
        isStepUpAuthenticated: caller.hasGenuineStepUp,
      } as any);

      res.status(202).json({
        ok: true,
        status: "pending_approval",
        feedbackReceived: true,
        requestId: proposal.id,
        message: "Brain feedback proposal queued. Awaiting operator confirmation.",
      });
    } catch (err: any) {
      const msg = err?.message || "Feedback processing failed";
      if (msg.includes("DLP_SECRET_REJECTED") || msg.includes("PROMPT_INJECTION_BLOCKED")) {
        return res.status(422).json({ error: msg, blocked: true });
      }
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) return res.status(503).json({ error: msg, blocked: true });
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) return res.status(423).json({ error: msg, blocked: true });
      if (msg.includes("FORBIDDEN") || msg.includes("STEP_UP_REQUIRED")) {
        return res.status(403).json({ ok: false, error: msg });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  app.delete("/api/brain/preferences/:id", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const caller = validateBrainCallerContext(req, res);
      if (!caller) return;
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, caller.authCtx.identityId, "/api/brain/preferences/:id"))) return;

      const { id } = req.params;
      const {
        cognitiveMemoryStore,
        isSensitiveCognitiveRecord,
        mapCognitiveCategoryToCanonical,
      } = await import("../brain/CognitiveMemoryStore.ts");
      const { memoryManager } = await import("../memory/MemoryManager.ts");

      const cogExisting = await cognitiveMemoryStore.getMemory(id);
      const canonicalExisting = await memoryManager.getMemory(id);
      if (!cogExisting && !canonicalExisting) {
        res.status(404).json({ ok: false, error: "Cognitive preference not found." });
        return;
      }

      const ownerId = canonicalExisting?.ownerId || cogExisting?.ownerId;
      if (
        ownerId &&
        ownerId !== "default" &&
        ownerId !== "system" &&
        ownerId !== caller.authCtx.identityId
      ) {
        if (!caller.isLocalAdmin) {
          res.status(403).json({
            ok: false,
            error: "FORBIDDEN: Cannot delete another user's cognitive preference.",
          });
          return;
        }
        if (!caller.hasGenuineStepUp) {
          res.status(403).json({
            ok: false,
            error: "STEP_UP_REQUIRED: Deleting another user's cognitive preference requires genuine step-up verification.",
          });
          return;
        }
      }

      const effectiveKey = canonicalExisting?.key || cogExisting?.key;
      const effectiveCogOrCanonicalCat = canonicalExisting?.category || cogExisting?.category || "preference";
      if (
        (isSensitiveCognitiveRecord(cogExisting?.category || effectiveCogOrCanonicalCat, effectiveKey) ||
          SENSITIVE_MEMORY_CATEGORIES.has(String(effectiveCogOrCanonicalCat).toLowerCase())) &&
        !caller.hasGenuineStepUp
      ) {
        res.status(403).json({
          ok: false,
          error: "STEP_UP_REQUIRED: Deleting a sensitive cognitive preference requires genuine step-up verification.",
        });
        return;
      }

      const canonicalCategory =
        canonicalExisting?.category ||
        mapCognitiveCategoryToCanonical(cogExisting?.category || "preference", effectiveKey);

      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const proposal = await governingMemoryGate.requestWrite({
        action: "DELETE",
        proposedMemory: {
          id,
          category: canonicalCategory,
          key: effectiveKey,
          text:
            canonicalExisting?.text ||
            cogExisting?.text ||
            `${effectiveKey}: ${typeof cogExisting?.value === "string" ? cogExisting.value : JSON.stringify(cogExisting?.value ?? "")}`,
        },
        reason: `Governed cognitive preference deletion for '${id}'`,
        confidence: 0.85,
        source: "user_explicit",
        userId: caller.authCtx.identityId,
        actorRole: caller.authCtx.role,
        provenance: "HttpGateway.DELETE /api/brain/preferences/:id",
        sessionId: caller.authCtx.sessionId,
        expectedVersion: req.body?.expectedVersion ?? canonicalExisting?.version,
        isStepUpAuthenticated: caller.hasGenuineStepUp,
      } as any);

      res.status(202).json({
        ok: true,
        status: "pending_approval",
        action: "DELETE",
        requestId: proposal.id,
        message: "Cognitive preference deletion proposal queued. Awaiting operator confirmation.",
      });
    } catch (err: any) {
      const msg = err?.message || "Failed to delete cognitive preference";
      if (msg.includes("EMERGENCY_STOP_ACTIVE")) return res.status(503).json({ error: msg, blocked: true });
      if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) return res.status(423).json({ error: msg, blocked: true });
      if (msg.includes("FORBIDDEN") || msg.includes("STEP_UP_REQUIRED")) {
        return res.status(403).json({ ok: false, error: msg });
      }
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  // ── Phase 20 — Advanced Natural Conversation REST Endpoints ───────────────
  app.post("/api/conversation/message", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/conversation/message"))) return;

      const { message, contextId } = req.body || {};
      if (!message || typeof message !== "string") {
        res.status(400).json({ error: "Missing required string 'message'" });
        return;
      }
      const { naturalConversationEngine } = await import("../conversation/index.ts");
      const outcome = await naturalConversationEngine.converse(message, contextId || "default");
      res.status(200).json({ ok: true, outcome });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Conversation turn processing failed") });
    }
  });

  app.post("/api/conversation/interrupt", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/conversation/interrupt"))) return;

      const { utterance, contextId } = req.body || {};
      if (!utterance || typeof utterance !== "string") {
        res.status(400).json({ error: "Missing required string 'utterance'" });
        return;
      }
      const { naturalConversationEngine } = await import("../conversation/index.ts");
      const interruption = naturalConversationEngine.handleInterruption(utterance, contextId || "default");
      res.status(200).json({ ok: true, interruption });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Interruption handling failed") });
    }
  });

  app.get("/api/conversation/state", requireAuthenticatedClient, async (req: any, res) => {
    try {
      const contextId = (req.query.contextId as string) || "default";
      const { naturalConversationEngine } = await import("../conversation/index.ts");
      const state = naturalConversationEngine.getState(contextId);
      res.status(200).json({ ok: true, state });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve conversation state") });
    }
  });

  app.post("/api/conversation/confirm", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/conversation/confirm"))) return;

      const { contextId } = req.body || {};
      const { naturalConversationEngine } = await import("../conversation/index.ts");
      const outcome = await naturalConversationEngine.confirmPending(contextId || "default");
      res.status(200).json({ ok: true, outcome });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Confirmation failed") });
    }
  });

  app.post("/api/conversation/cancel", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;

      const { contextId } = req.body || {};
      const { naturalConversationEngine } = await import("../conversation/index.ts");
      const outcome = await naturalConversationEngine.cancelPending(contextId || "default");
      res.status(200).json({ ok: true, outcome });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Cancellation failed") });
    }
  });

  app.post("/api/conversation/reset", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/conversation/reset"))) return;

      const { contextId } = req.body || {};
      const { naturalConversationEngine } = await import("../conversation/index.ts");
      naturalConversationEngine.reset(contextId || "default");
      res.status(200).json({ ok: true, message: "Conversation state reset" });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Reset failed") });
    }
  });

  // ── Phase 21: Predictive / Proactive Intelligence Endpoints ───────────────
  app.post("/api/proactive/observe", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/proactive/observe"))) return;

      const signal = req.body && typeof req.body === "object" ? req.body : {};
      const { predictiveContextCoordinator } = await import("../proactive/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const rawEvent = await predictiveContextCoordinator.observeSignal(signal);
      const event = rawEvent
        ? sanitizeStructuredPayload(rawEvent, outputDataFirewall, {
            toolName: "POST /api/proactive/observe",
            sessionId: authCtx.sessionId,
            ipAddress: authCtx.ipAddress,
          })
        : null;
      res.status(200).json({ ok: true, event });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Signal observation failed") });
    }
  });

  app.get("/api/proactive/pending", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;

      const { predictiveContextCoordinator } = await import("../proactive/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const rawPending = predictiveContextCoordinator.getPendingProactiveEvent();
      const pending = rawPending
        ? sanitizeStructuredPayload(rawPending, outputDataFirewall, {
            toolName: "GET /api/proactive/pending",
            sessionId: authCtx.sessionId,
            ipAddress: authCtx.ipAddress,
          })
        : null;
      res.status(200).json({ ok: true, pending });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get pending proactive event") });
    }
  });

  app.post("/api/proactive/respond", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/proactive/respond"))) return;

      const { userUtterance, contextId } = req.body || {};
      const { predictiveContextCoordinator } = await import("../proactive/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");

      const rawResolution = await predictiveContextCoordinator.handleUserResponse(
        typeof userUtterance === "string" ? userUtterance : "",
        typeof contextId === "string" && contextId.trim() ? contextId.trim() : "default",
      );
      const resolution = sanitizeStructuredPayload(rawResolution, outputDataFirewall, {
        toolName: "POST /api/proactive/respond",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });

      if (resolution.resolved) {
        securityAuditLogger.logEvent({
          eventType: "TOOL_ALLOW",
          actor: {
            identityId: authCtx.identityId,
            role: authCtx.role as IdentityRole,
            sessionId: authCtx.sessionId,
            deviceId: authCtx.deviceId,
            ipAddress: authCtx.ipAddress,
            isLocal: authCtx.isLocal,
          },
          target: { resource: "/api/proactive/respond" },
          decision: resolution.actionTaken === "BLOCKED" ? "BLOCK" : "ALLOW",
          reason: `Proactive response handled (${resolution.actionTaken}: ${resolution.reason}).`,
          riskLevel: resolution.actionTaken === "APPROVED_AND_EXECUTED" ? "MEDIUM" : "LOW",
        });
      }

      res.status(200).json({ ok: true, resolution });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Proactive response failed") });
    }
  });

  app.get("/api/proactive/events", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;

      const parsed = parseInt(req.query.limit as string, 10);
      const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 100) : 20;
      const { predictiveContextCoordinator } = await import("../proactive/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const rawEvents = predictiveContextCoordinator.listEvents(limit);
      const events = sanitizeStructuredPayload(rawEvents, outputDataFirewall, {
        toolName: "GET /api/proactive/events",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, events });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to list proactive events") });
    }
  });

  app.post("/api/proactive/reset", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      if (String(authCtx.role || "").toLowerCase() !== "admin") {
        res.status(403).json({
          error: "PERMISSION_DENIED: Only administrators can reset proactive engine state.",
        });
        return;
      }
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/proactive/reset"))) return;

      const { predictiveContextCoordinator } = await import("../proactive/index.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      predictiveContextCoordinator.reset();

      securityAuditLogger.logEvent({
        eventType: "TOOL_ALLOW",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          ipAddress: authCtx.ipAddress,
          isLocal: authCtx.isLocal,
        },
        target: { resource: "/api/proactive/reset" },
        decision: "ALLOW",
        reason: "Administrator reset proactive engine state.",
        riskLevel: "MEDIUM",
      });

      res.status(200).json({ ok: true, message: "Proactive engine state reset" });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Reset failed") });
    }
  });

  // ── Phase 22 + Phase 17.2: Multi-Agent Brain Endpoints ──────────────────────
  app.post("/api/multiagent/orchestrate", requireAuthenticatedClient, requireLlmRateLimit("multiagent:orchestrate", "expensive"), async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/multiagent/orchestrate"))) return;

      const rawBody = req.body || {};
      // Phase 17.2: Strip untrusted client-supplied userApprovalGranted boolean;
      // require cryptographic confirmationToken for state-changing actions.
      const { userApprovalGranted: _strippedApproval, ...safeBody } = rawBody;
      const request = {
        ...safeBody,
        userApprovalGranted: false,
        confirmationToken: typeof rawBody.confirmationToken === "string" ? rawBody.confirmationToken : undefined,
        ownerId: authCtx.identityId,
        sessionId: authCtx.sessionId,
      };
      const { multiAgentBrainCoordinator } = await import("../multiagent/index.ts");
      const result = await multiAgentBrainCoordinator.orchestrate(request);
      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Multi-agent orchestration failed") });
    }
  });

  app.post("/api/multiagent/cancel", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;

      const { reason } = req.body || {};
      const { multiAgentBrainCoordinator } = await import("../multiagent/index.ts");
      multiAgentBrainCoordinator.cancel(reason || "User requested cancellation");
      res.status(200).json({ ok: true, message: "Multi-agent orchestration cancelled" });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Cancellation failed") });
    }
  });

  app.get("/api/multiagent/traces", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const limit = parseInt(req.query.limit as string, 10) || 20;
      const { multiAgentBrainCoordinator } = await import("../multiagent/index.ts");
      const traces = multiAgentBrainCoordinator.getRecentTraces(limit);
      res.status(200).json({ ok: true, traces });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get traces") });
    }
  });

  app.post("/api/multiagent/reset", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      if (String(authCtx?.role || "").toLowerCase() !== "admin") {
        return res.status(403).json({
          error: "PERMISSION_DENIED: Only administrators can reset multi-agent coordinator state.",
        });
      }
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/multiagent/reset"))) return;

      const { multiAgentBrainCoordinator } = await import("../multiagent/index.ts");
      multiAgentBrainCoordinator.reset();
      res.status(200).json({ ok: true, message: "Multi-agent coordinator reset" });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Reset failed") });
    }
  });

  // ── Phase 23 / 16.7: Autonomous Coding Engineer Endpoints ─────────────────
  const sanitizeChangeSetForHttp = (changeSet: any) => {
    if (!changeSet) return null;
    const {
      approvalToken: _redactedToken,
      rollbackToken: _redactedRollbackToken,
      originalFileBackups: _redactedBackups,
      snapshots,
      ...safeChangeSet
    } = changeSet;
    const snapshotSummaries = snapshots
      ? Object.values(snapshots).map((s: any) => ({
          filePath: s.filePath,
          operation: s.operation,
          existsBefore: s.existsBefore,
          preHash: s.preHash ?? null,
          postHash: s.postHash ?? null,
          capturedAt: s.capturedAt,
        }))
      : [];
    return {
      ...safeChangeSet,
      hasApprovalToken: Boolean(changeSet.approvalToken),
      hasRollbackToken: Boolean(changeSet.rollbackToken),
      backupFileCount: Object.keys(changeSet.originalFileBackups || {}).length,
      snapshotFileCount: Object.keys(snapshots || {}).length,
      snapshotSummaries,
    };
  };

  const sanitizeCodingResultForHttp = (result: any) => {
    if (!result) return result;
    const sanitized = { ...result };
    if (sanitized.changeSet) {
      sanitized.changeSet = sanitizeChangeSetForHttp(sanitized.changeSet);
    }
    if (sanitized.executionPlan) {
      const { approvalToken: _redactedPlanToken, ...safePlan } = sanitized.executionPlan;
      sanitized.executionPlan = {
        ...safePlan,
        hasApprovalToken: Boolean(sanitized.executionPlan.approvalToken),
      };
    }
    return sanitized;
  };

  app.post("/api/coding/process", requireAuthenticatedClient, requireLlmRateLimit("coding:process", "expensive"), async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/coding/process"))) return;

      const rawBody = req.body || {};
      const baseRoot = path.resolve(process.env.SORA_WORKSPACE_DIR || process.cwd());
      const safeWorkspaceRoot =
        typeof rawBody.workspaceRoot === "string" && rawBody.workspaceRoot.trim()
          ? assertWithinWorkspace(rawBody.workspaceRoot.trim(), baseRoot)
          : undefined;

      // SEC-09 / Phase 16.7: Unconditionally strip unverified userApprovalGranted and derive ownerId from session.
      const request: any = {
        goal: rawBody.goal,
        project: rawBody.project,
        projectId: typeof rawBody.projectId === "string" ? rawBody.projectId.trim() : undefined,
        ownerId: req.authContext.identityId,
        subsystem: rawBody.subsystem,
        file: rawBody.file,
        ...(safeWorkspaceRoot ? { workspaceRoot: safeWorkspaceRoot } : {}),
        ...(typeof rawBody.patch === "string" ? { patch: rawBody.patch } : {}),
        ...(typeof rawBody.proposedContent === "string" ? { proposedContent: rawBody.proposedContent } : {}),
        ...(Array.isArray(rawBody.verificationChecks) ? { verificationChecks: rawBody.verificationChecks } : {}),
        ...(Array.isArray(rawBody.testFiles) ? { testFiles: rawBody.testFiles } : {}),
        ...(Array.isArray(rawBody.externalDocs) ? { externalDocs: rawBody.externalDocs } : {}),
        ...(Array.isArray(rawBody.groundedDocLibraries) ? { groundedDocLibraries: rawBody.groundedDocLibraries } : {}),
        ...(typeof rawBody.proposeSolutionMemory === "boolean" ? { proposeSolutionMemory: rawBody.proposeSolutionMemory } : {}),
        changeSetId: rawBody.changeSetId,
        mockCompilerError: rawBody.mockCompilerError,
        mockLogOutput: rawBody.mockLogOutput,
        mockTestFailure: rawBody.mockTestFailure,
        allowResearch: rawBody.allowResearch,
        conversationalConfirmation: rawBody.conversationalConfirmation,
        contextId: rawBody.contextId,
      };
      if (rawBody.approvalToken) {
        request.approvalToken = String(rawBody.approvalToken).trim();
        request.userApprovalGranted = true;
      }

      const { autonomousCodingEngineer } = await import("../coding/index.ts");
      const rawResult = await autonomousCodingEngineer.processRequest(request);
      const result = sanitizeCodingResultForHttp(rawResult);
      if (result.status === "BLOCKED" && (result.blockReason?.includes("TOKEN") || result.blockReason?.includes("APPROVAL"))) {
        res.status(403).json({ ok: false, error: result.blockReason || result.finalAnswer, result });
        return;
      }
      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      const msg = String(err?.message || "Autonomous coding process failed");
      const isBoundary = /Access denied|outside active workspace boundary/i.test(msg);
      res.status(isBoundary ? 403 : 500).json({ error: sanitizeError(msg) });
    }
  });

  /**
   * Phase 16.7: Dedicated out-of-band human approval confirmation endpoint.
   * Issues a single-use cryptographic approval token bound to the operator identity
   * ONLY when explicit humanConfirmed === true is supplied.
   */
  app.post("/api/coding/approval/issue", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/coding/approval/issue"))) return;

      const { changeSetId, humanConfirmed } = req.body || {};
      if (!changeSetId || typeof changeSetId !== "string") {
        res.status(400).json({ error: "MISSING_CHANGESET_ID: 'changeSetId' is required." });
        return;
      }
      if (humanConfirmed !== true) {
        res.status(403).json({
          error: "HUMAN_CONFIRMATION_REQUIRED: Explicit humanConfirmed=true is required to issue a cryptographic approval token.",
        });
        return;
      }

      const { changeSetManager } = await import("../coding/index.ts");
      const issued = changeSetManager.issueApprovalConfirmation(
        changeSetId.trim(),
        req.authContext.identityId,
      );
      res.status(200).json({ ok: true, ...issued });
    } catch (err: any) {
      const msg = String(err?.message || "Approval token issuance failed");
      const isConflict = /TOKEN_ALREADY_CONSUMED|INVALID_CHANGESET_STATE|PATCH_INTEGRITY_COMPROMISED/i.test(msg);
      const isNotFound = /CHANGESET_NOT_FOUND|not found/i.test(msg);
      res.status(isConflict ? 403 : isNotFound ? 404 : 500).json({ error: sanitizeError(msg) });
    }
  });

  app.post("/api/coding/reject", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/coding/reject"))) return;

      const { changeSetId, reason } = req.body || {};
      if (!changeSetId || typeof changeSetId !== "string") {
        res.status(400).json({ error: "MISSING_CHANGESET_ID: 'changeSetId' is required." });
        return;
      }

      const { changeSetManager, autonomousCodingEngineer } = await import("../coding/index.ts");
      const cs = changeSetManager.invalidateApproval(
        changeSetId.trim(),
        typeof reason === "string" && reason.trim() ? reason.trim() : "Rejected by authenticated operator",
      );
      if (autonomousCodingEngineer.getPendingPlan()?.changeSetId === cs.changeSetId) {
        autonomousCodingEngineer.clearPendingPlan();
      }
      res.status(200).json({ ok: true, changeSet: sanitizeChangeSetForHttp(cs) });
    } catch (err: any) {
      const msg = String(err?.message || "Failed to reject ChangeSet");
      const isNotFound = /not found/i.test(msg);
      res.status(isNotFound ? 404 : 500).json({ error: sanitizeError(msg) });
    }
  });

  app.post("/api/coding/apply", requireAuthenticatedClient, requireLlmRateLimit("coding:apply", "expensive"), async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/coding/apply"))) return;

      const { changeSetId, approvalToken } = req.body || {};

      // SEC-09: Remove hardcoded userApprovalGranted: true bypass.
      // Require both changeSetId and cryptographic approvalToken.
      if (!changeSetId || typeof changeSetId !== "string" || !approvalToken || typeof approvalToken !== "string") {
        res.status(400).json({
          error: "MISSING_REQUIRED_PARAMS: Both 'changeSetId' and cryptographic 'approvalToken' are required to apply code modifications.",
        });
        return;
      }

      const { autonomousCodingEngineer } = await import("../coding/index.ts");
      const { workspaceRoot, verificationChecks, testFiles, projectId, proposeSolutionMemory, applyToDisk } = req.body || {};
      let safeWorkspaceRoot: string | undefined;
      if (typeof workspaceRoot === "string" && workspaceRoot.trim()) {
        const baseRoot = path.resolve(process.env.SORA_WORKSPACE_DIR || process.cwd());
        safeWorkspaceRoot = assertWithinWorkspace(workspaceRoot.trim(), baseRoot);
      }
      const rawResult = await autonomousCodingEngineer.processRequest({
        goal: "Apply approved changes",
        changeSetId: changeSetId.trim(),
        approvalToken: approvalToken.trim(),
        ownerId: req.authContext.identityId,
        ...(typeof projectId === "string" && projectId.trim() ? { projectId: projectId.trim() } : {}),
        ...(typeof proposeSolutionMemory === "boolean" ? { proposeSolutionMemory } : {}),
        userApprovalGranted: true,
        ...(safeWorkspaceRoot ? { workspaceRoot: safeWorkspaceRoot, applyToDisk: applyToDisk !== false } : applyToDisk ? { applyToDisk: true } : {}),
        ...(Array.isArray(verificationChecks) ? { verificationChecks } : {}),
        ...(Array.isArray(testFiles) ? { testFiles } : {}),
      });
      const result = sanitizeCodingResultForHttp(rawResult);

      if (result.status === "BLOCKED") {
        const isAuthOrTokenError =
          result.blockReason?.includes("TOKEN") ||
          result.blockReason?.includes("APPROVAL") ||
          result.blockReason?.includes("INVALID") ||
          result.blockReason?.includes("EXPIRED") ||
          result.blockReason?.includes("CONSUMED") ||
          result.blockReason?.includes("INTEGRITY") ||
          result.blockReason?.includes("ALREADY_EXECUTED");
        res.status(isAuthOrTokenError ? 403 : 400).json({
          ok: false,
          error: result.blockReason || result.finalAnswer,
          result,
        });
        return;
      }

      if (result.status === "FAILED" || result.status === "CANCELLED") {
        res.status(result.status === "CANCELLED" ? 409 : 500).json({
          ok: false,
          error: result.blockReason || result.finalAnswer,
          result,
        });
        return;
      }

      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      const msg = String(err?.message || "Apply changes failed");
      const isBoundary = /Access denied|outside active workspace boundary/i.test(msg);
      res.status(isBoundary ? 403 : 500).json({ error: sanitizeError(msg) });
    }
  });

  app.post("/api/coding/preview", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const { patch, workspaceRoot } = req.body || {};
      if (!patch || typeof patch !== "string") {
        res.status(400).json({ error: "MISSING_PATCH: Unified diff 'patch' string is required." });
        return;
      }

      const baseRoot = path.resolve(process.env.SORA_WORKSPACE_DIR || process.cwd());
      const effectiveRoot =
        typeof workspaceRoot === "string" && workspaceRoot.trim()
          ? assertWithinWorkspace(workspaceRoot.trim(), baseRoot)
          : baseRoot;

      const { unifiedDiffEngine, changeSetManager } = await import("../coding/index.ts");
      const preview = unifiedDiffEngine.previewPatch(effectiveRoot, patch, {
        isProtectedPathFn: (p) => changeSetManager.isProtectedPath(p),
      });

      if (!preview.valid) {
        const isSecurityErr = preview.errors.some((e) =>
          /PROTECTED_PATH_VIOLATION|Access denied|outside active workspace boundary/i.test(e),
        );
        res.status(isSecurityErr ? 403 : 400).json({ ok: false, preview });
        return;
      }

      res.status(200).json({ ok: true, preview });
    } catch (err: any) {
      const msg = String(err?.message || "Diff preview failed");
      const isBoundary = /Access denied|outside active workspace boundary/i.test(msg);
      res.status(isBoundary ? 403 : 500).json({ error: sanitizeError(msg) });
    }
  });

  app.post("/api/coding/rollback/request", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/coding/rollback/request"))) return;

      const { changeSetId } = req.body || {};
      if (!changeSetId || typeof changeSetId !== "string") {
        res.status(400).json({ error: "MISSING_CHANGESET_ID: 'changeSetId' is required." });
        return;
      }

      const { changeSetManager } = await import("../coding/index.ts");
      const issued = changeSetManager.issueRollbackConfirmation(changeSetId.trim());
      res.status(200).json({ ok: true, ...issued });
    } catch (err: any) {
      const msg = String(err?.message || "Rollback token issuance failed");
      const statusCode = /not found|NO_SNAPSHOTS_AVAILABLE|cannot be issued/i.test(msg) ? 400 : 500;
      res.status(statusCode).json({ error: sanitizeError(msg) });
    }
  });

  app.post("/api/coding/rollback", requireAuthenticatedClient, requireLlmRateLimit("coding:apply", "expensive"), async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/coding/rollback"))) return;

      const { changeSetId, rollbackToken, workspaceRoot, reason } = req.body || {};
      if (!changeSetId || typeof changeSetId !== "string" || !rollbackToken || typeof rollbackToken !== "string") {
        res.status(400).json({
          error: "MISSING_REQUIRED_PARAMS: Both 'changeSetId' and cryptographic 'rollbackToken' are required for rollback.",
        });
        return;
      }

      let safeRoot: string | undefined;
      if (typeof workspaceRoot === "string" && workspaceRoot.trim()) {
        const baseRoot = path.resolve(process.env.SORA_WORKSPACE_DIR || process.cwd());
        safeRoot = assertWithinWorkspace(workspaceRoot.trim(), baseRoot);
      }

      const { changeSetManager } = await import("../coding/index.ts");
      const result = changeSetManager.rollbackChangeSet(changeSetId.trim(), {
        rollbackToken: rollbackToken.trim(),
        ...(safeRoot ? { workspaceRoot: safeRoot } : {}),
        ...(typeof reason === "string" ? { reason } : {}),
      });

      if (!result.ok) {
        const errText = result.error || "Rollback failed";
        const isAuthErr = /TOKEN|INTEGRITY|PROTECTED|LOCKDOWN|EMERGENCY_STOP|CONFIRMATION_REQUIRED|CONSUMED/i.test(errText);
        res.status(isAuthErr ? 403 : 400).json({ ok: false, error: sanitizeError(errText) });
        return;
      }

      res.status(200).json({ ok: true, report: result.report, status: result.changeSet?.executionStatus });
    } catch (err: any) {
      const msg = String(err?.message || "Rollback execution failed");
      const isBoundary = /Access denied|outside active workspace boundary/i.test(msg);
      res.status(isBoundary ? 403 : 500).json({ error: sanitizeError(msg) });
    }
  });

  app.post("/api/coding/verify", requireAuthenticatedClient, requireLlmRateLimit("coding:apply", "expensive"), async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/coding/verify"))) return;

      const { checks, targetFiles, workspaceRoot, timeoutMs } = req.body || {};
      if (!Array.isArray(checks) || checks.length === 0) {
        res.status(400).json({ error: "MISSING_CHECKS: Non-empty 'checks' array is required." });
        return;
      }

      const baseRoot = path.resolve(process.env.SORA_WORKSPACE_DIR || process.cwd());
      const effectiveRoot =
        typeof workspaceRoot === "string" && workspaceRoot.trim()
          ? assertWithinWorkspace(workspaceRoot.trim(), baseRoot)
          : baseRoot;

      const { engineeringRunner } = await import("../coding/index.ts");
      const { verifierAgent } = await import("../multiagent/index.ts");
      const runnerResults = await engineeringRunner.runSuite(effectiveRoot, checks, {
        targetFiles: Array.isArray(targetFiles) ? targetFiles : undefined,
        timeoutMs: typeof timeoutMs === "number" ? timeoutMs : undefined,
      });

      const invalidBlock = runnerResults.find((r) => r.status === "BLOCKED");
      if (invalidBlock) {
        const isInvalidRunner = invalidBlock.summary.includes("INVALID_RUNNER") || invalidBlock.summary.includes("UNSAFE_RUNNER_ARGUMENT");
        res.status(isInvalidRunner ? 400 : 403).json({
          ok: false,
          error: invalidBlock.summary,
          runnerResults,
        });
        return;
      }

      const allPassed = runnerResults.every((r) => r.verified) && runnerResults.some((r) => r.executed);
      const firstErr = runnerResults.find((r) => !r.verified)?.summary;
      const verif = await verifierAgent.verify(
        "Verification suite completed cleanly",
        {
          ok: allPassed,
          executed: runnerResults.some((r) => r.executed),
          exitCode: runnerResults.find((r) => typeof r.exitCode === "number" && r.exitCode !== 0)?.exitCode ?? (allPassed ? 0 : 1),
          stdout: runnerResults.map((r) => r.summary).join("\n"),
          error: firstErr,
          runnerResults,
        },
        { runnerResults },
      );

      res.status(200).json({
        ok: verif.result.verified,
        status: verif.result.status,
        verification: verif.result,
        runnerResults,
      });
    } catch (err: any) {
      const msg = String(err?.message || "Verification run failed");
      const isBoundary = /Access denied|outside active workspace boundary/i.test(msg);
      res.status(isBoundary ? 403 : 500).json({ error: sanitizeError(msg) });
    }
  });

  app.post("/api/coding/self-correct", requireAuthenticatedClient, requireLlmRateLimit("coding:process", "expensive"), async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/coding/self-correct"))) return;

      const body = req.body || {};
      const action = body.action === "retest" ? "retest" : "diagnose";
      const baseRoot = path.resolve(process.env.SORA_WORKSPACE_DIR || process.cwd());
      const effectiveRoot =
        typeof body.workspaceRoot === "string" && body.workspaceRoot.trim()
          ? assertWithinWorkspace(body.workspaceRoot.trim(), baseRoot)
          : baseRoot;

      const checks = Array.isArray(body.checks) && body.checks.length > 0 ? body.checks : ["tsc"];
      const { autonomousCodingEngineer } = await import("../coding/index.ts");

      if (action === "retest") {
        if (!body.changeSetId || !body.approvalToken) {
          res.status(400).json({
            error: "MISSING_REQUIRED_PARAMS: Both 'changeSetId' and cryptographic 'approvalToken' are required for retest.",
          });
          return;
        }
        const rawResult = await autonomousCodingEngineer.applyCorrectionAndRetest({
          goal: String(body.goal || "Apply correction and retest"),
          changeSetId: String(body.changeSetId).trim(),
          approvalToken: String(body.approvalToken).trim(),
          workspaceRoot: effectiveRoot,
          checks,
          testFiles: Array.isArray(body.testFiles) ? body.testFiles : undefined,
          retryAttempt: typeof body.retryAttempt === "number" ? body.retryAttempt : 1,
          maxRetries: typeof body.maxRetries === "number" ? body.maxRetries : undefined,
          previousFailureSignature: typeof body.previousFailureSignature === "string" ? body.previousFailureSignature : undefined,
        });
        const result = sanitizeCodingResultForHttp(rawResult);
        const statusCode = result.status === "BLOCKED" ? 403 : 200;
        res.status(statusCode).json({ ok: result.status === "COMPLETED", result });
        return;
      }

      const rawResult = await autonomousCodingEngineer.runBoundedDiagnosis({
        goal: String(body.goal || "Diagnose failing checks and propose fix"),
        workspaceRoot: effectiveRoot,
        file: typeof body.file === "string" ? body.file : undefined,
        checks,
        testFiles: Array.isArray(body.testFiles) ? body.testFiles : undefined,
        retryAttempt: typeof body.retryAttempt === "number" ? body.retryAttempt : 1,
        maxRetries: typeof body.maxRetries === "number" ? body.maxRetries : undefined,
        previousFailureSignature: typeof body.previousFailureSignature === "string" ? body.previousFailureSignature : undefined,
        proposedPatch: typeof body.proposedPatch === "string" ? body.proposedPatch : undefined,
        proposedContent: typeof body.proposedContent === "string" ? body.proposedContent : undefined,
      });
      const result = sanitizeCodingResultForHttp(rawResult);

      const isBlocked = result.status === "BLOCKED";
      res.status(isBlocked ? 403 : 200).json({ ok: !isBlocked && result.status !== "FAILED", result });
    } catch (err: any) {
      const msg = String(err?.message || "Self-correction workflow failed");
      const isBoundary = /Access denied|outside active workspace boundary/i.test(msg);
      res.status(isBoundary ? 403 : 500).json({ error: sanitizeError(msg) });
    }
  });

  app.get("/api/coding/knowledge", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const projectId = String(req.query?.projectId || "").trim();
      if (!projectId) {
        res.status(400).json({ error: "MISSING_PROJECT_ID: Query parameter 'projectId' is required." });
        return;
      }
      const queryText = typeof req.query?.q === "string" ? req.query.q : undefined;
      const activeFile = typeof req.query?.file === "string" ? req.query.file : undefined;
      const ownerId = req.authContext.identityId;

      const { knowledgeGraphCodingBridge } = await import("../knowledge/KnowledgeGraphCodingBridge.ts");
      const { codingMemoryService } = await import("../coding/index.ts");

      const graphContext = knowledgeGraphCodingBridge.queryScopedCodingContext({
        queryText,
        projectId,
        ownerId,
        activeFile,
      });
      const memoryContext = await codingMemoryService.retrieveScopedCodingMemory({
        query: queryText,
        projectId,
        ownerId,
      });

      res.status(200).json({
        ok: true,
        projectId,
        ownerId,
        knowledgeGraph: graphContext,
        codingMemory: memoryContext,
      });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to query coding knowledge") });
    }
  });

  app.post("/api/coding/docs/ground", requireAuthenticatedClient, requireLlmRateLimit("coding:process", "standard"), async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/coding/docs/ground"))) return;

      const body = req.body || {};
      const baseRoot = path.resolve(process.env.SORA_WORKSPACE_DIR || process.cwd());
      const effectiveRoot =
        typeof body.workspaceRoot === "string" && body.workspaceRoot.trim()
          ? assertWithinWorkspace(body.workspaceRoot.trim(), baseRoot)
          : baseRoot;

      const { groundedDocsService } = await import("../coding/index.ts");
      const report = await groundedDocsService.groundDocumentation({
        workspaceRoot: effectiveRoot,
        query: typeof body.query === "string" ? body.query : undefined,
        libraries: Array.isArray(body.libraries) ? body.libraries.map(String) : undefined,
        externalDocs: Array.isArray(body.externalDocs) ? body.externalDocs : undefined,
        codeToInspect: typeof body.codeToInspect === "string" ? body.codeToInspect : undefined,
        fetchLive: Boolean(body.fetchLive),
      });

      res.status(200).json({ ok: true, report });
    } catch (err: any) {
      const msg = String(err?.message || "Failed to ground documentation");
      const isBoundary = /Access denied|outside active workspace boundary/i.test(msg);
      res.status(isBoundary ? 403 : 500).json({ error: sanitizeError(msg) });
    }
  });

  app.post("/api/coding/memory/propose", requireAuthenticatedClient, requireLlmRateLimit("coding:process", "standard"), async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/coding/memory/propose"))) return;

      const body = req.body || {};
      const projectId = String(body.projectId || "").trim();
      const title = String(body.title || "").trim();
      const content = String(body.content || "").trim();
      if (!projectId || !title || !content) {
        res.status(400).json({ error: "MISSING_REQUIRED_FIELDS: 'projectId', 'title', and 'content' are required." });
        return;
      }

      const ownerId = req.authContext.identityId;
      const { codingMemoryService } = await import("../coding/index.ts");
      const proposal = await codingMemoryService.proposeCodingMemory({
        kind: body.kind || "convention",
        title,
        content,
        projectId,
        ownerId,
        key: typeof body.key === "string" ? body.key : undefined,
        rationale: typeof body.rationale === "string" ? body.rationale : undefined,
        tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
        affectedFiles: Array.isArray(body.affectedFiles) ? body.affectedFiles.map(String) : undefined,
        verificationReport: body.verificationReport,
        updateExisting: Boolean(body.updateExisting),
        sessionId: req.authContext.sessionId,
        actorRole: req.authContext.role,
      });

      // Redact approvalToken from HTTP JSON response
      const { approvalToken: _redacted, ...safeProposal } = proposal;
      res.status(200).json({ ok: true, proposal: safeProposal });
    } catch (err: any) {
      const msg = String(err?.message || "Failed to propose coding memory");
      const isValidation = /UNVERIFIED_SOLUTION_FORBIDDEN|INVALID_CODING_MEMORY|CODING_MEMORY_SCOPE_REQUIRED/i.test(msg);
      res.status(isValidation ? 400 : 500).json({ error: sanitizeError(msg) });
    }
  });

  app.get("/api/coding/changeset", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const { changeSetId } = req.query as { changeSetId?: string };
      const { changeSetManager } = await import("../coding/index.ts");
      const changeSet = changeSetId
        ? changeSetManager.getChangeSet(changeSetId)
        : changeSetManager.getLatestChangeSet();
      res.status(200).json({ ok: true, changeSet: sanitizeChangeSetForHttp(changeSet) });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get ChangeSet") });
    }
  });

  app.get("/api/coding/changesets", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const { changeSetManager } = await import("../coding/index.ts");
      const changeSets = changeSetManager.listChangeSets().map((cs) => sanitizeChangeSetForHttp(cs));
      res.status(200).json({ ok: true, changeSets });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to list ChangeSets") });
    }
  });

  app.post("/api/coding/reset", requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/coding/reset"))) return;

      const { autonomousCodingEngineer } = await import("../coding/index.ts");
      autonomousCodingEngineer.reset();
      res.status(200).json({ ok: true, message: "Autonomous coding engineer reset" });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Reset failed") });
    }
  });

  // ── Step 8: Advanced Browser Research Agent — localhost/core only ─────────
  // Security: All research & browser-intelligence routes require localhost,
  // authenticated identity, RBAC role check, and active Emergency Stop / Lockdown guards.
  // External content is never executed or trusted as instructions.

  const assertResearchOrBrowserAccess = async (
    req: any,
    res: any,
    resource: string,
    mode: "read" | "write",
  ): Promise<boolean> => {
    if (mode === "write") {
      if (!assertWriteRoleAllowed(req, res)) return false;
    } else {
      if (!assertNonGuestRoleAllowed(req, res)) return false;
    }
    return assertSystemNotHalted(res, req.authContext?.identityId || "unknown", resource);
  };

  /**
   * POST /api/research/query
   * Execute a full research query with multi-source search, claim extraction,
   * contradiction detection, and citation-backed synthesis.
   */
  app.post("/api/research/query", requireLocalhost, requireAuthenticatedClient, requireLlmRateLimit("research:query", "expensive"), async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/query", "write"))) return;
      const { advancedResearchCoordinator } = await import("../research/index.ts");
      const { question, projectPath, browserContext, maxSources, requireOfficial, depth, scope, allowedDomains } = req.body || {};
      if (!question || typeof question !== "string") {
        return res.status(400).json({ error: "Missing required field: question" });
      }
      const validDepth = depth === "quick" || depth === "deep" ? depth : depth === "standard" ? "standard" : undefined;
      const validScope =
        scope === "official_only" || scope === "web_and_docs" || scope === "workspace_plus_web"
          ? scope
          : undefined;
      const cleanAllowedDomains = Array.isArray(allowedDomains)
        ? allowedDomains.filter((d): d is string => typeof d === "string").slice(0, 10)
        : undefined;
      const result = await advancedResearchCoordinator.query({
        question,
        projectPath: typeof projectPath === "string" ? projectPath : undefined,
        browserContext: browserContext || undefined,
        maxSources: typeof maxSources === "number" ? Math.min(maxSources, 10) : undefined,
        requireOfficial: Boolean(requireOfficial),
        depth: validDepth,
        scope: validScope,
        allowedDomains: cleanAllowedDomains,
      });
      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Research query failed") });
    }
  });

  /**
   * POST /api/research/compare
   * Compare a documentation URL against the project implementation.
   * Returns a structured ComparisonReport with MATCH/MISMATCH findings.
   */
  app.post("/api/research/compare", requireLocalhost, requireAuthenticatedClient, requireLlmRateLimit("research:compare", "expensive"), async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/compare", "write"))) return;
      const { advancedResearchCoordinator } = await import("../research/index.ts");
      const { documentationUrl, projectPath, specificFiles, focusArea } = req.body || {};
      if (!documentationUrl || typeof documentationUrl !== "string") {
        return res.status(400).json({ error: "Missing required field: documentationUrl" });
      }
      if (!projectPath || typeof projectPath !== "string") {
        return res.status(400).json({ error: "Missing required field: projectPath" });
      }
      const report = await advancedResearchCoordinator.compare({
        documentationUrl,
        projectPath,
        specificFiles: Array.isArray(specificFiles) ? specificFiles : undefined,
        focusArea: typeof focusArea === "string" ? focusArea : undefined,
      });
      res.status(200).json({ ok: true, report });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Comparison failed") });
    }
  });

  /**
   * POST /api/research/browser-context
   * Process a browser page context (user has a docs page open) and analyze it
   * against the project implementation.
   */
  app.post("/api/research/browser-context", requireLocalhost, requireAuthenticatedClient, requireLlmRateLimit("research:browser_context", "expensive"), async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/browser-context", "write"))) return;
      const { advancedResearchCoordinator } = await import("../research/index.ts");
      const { browserContext, projectPath, question } = req.body || {};
      if (!browserContext || typeof browserContext !== "object") {
        return res.status(400).json({ error: "Missing required field: browserContext" });
      }
      const result = await advancedResearchCoordinator.fromBrowserContext({
        browserContext,
        projectPath: typeof projectPath === "string" ? projectPath : undefined,
        question: typeof question === "string" ? question : undefined,
      });
      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Browser context research failed") });
    }
  });

  /**
   * GET /api/research/session
   * Get current session status and metadata.
   */
  app.get("/api/research/session", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/session", "read"))) return;
      const { advancedResearchCoordinator } = await import("../research/index.ts");
      const { sessionId } = req.query as { sessionId?: string };
      if (sessionId) {
        const session = advancedResearchCoordinator.getSession(sessionId);
        if (!session) {
          return res.status(404).json({ error: "Session not found" });
        }
        const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
        const sanitizedSources = session.sources.map((s) => ({
          id: s.id,
          url: s.url,
          canonicalUrl: s.reliability?.canonicalUrl || s.url,
          title: s.title,
          type: s.type,
          domain: (() => {
            try {
              return new URL(s.url).hostname;
            } catch {
              return "";
            }
          })(),
          fetchedAt: s.fetchedAt,
          publishedAt: s.publishedAt || s.reliability?.publishedAt,
          detectedVersion: s.detectedVersion,
          reliabilityScore: s.reliability?.composite ?? 0.5,
          isDuplicate: Boolean(s.reliability?.isDuplicateOrSyndicated),
          snippet: (s.sanitizedContent || "").slice(0, 320),
        }));
        const sanitizedContradictions = session.contradictions.map((c) => ({
          id: c.id,
          topic: c.topic,
          claimA: c.claimA?.claim || "",
          claimB: c.claimB?.claim || "",
          severity: c.severity,
          resolution: c.resolution,
          resolutionExplanation: c.resolutionExplanation,
        }));
        const { sanitized } = outputDataFirewall.sanitizeResult(
          {
            ok: true,
            session: {
              sessionId: session.sessionId,
              status: session.status,
              query: session.query,
              sourceCount: session.sources.length,
              claimCount: session.claims.length,
              contradictionCount: session.contradictions.length,
              citationCount: session.citations.length,
              startedAt: session.startedAt,
              sources: sanitizedSources,
              contradictions: sanitizedContradictions,
            },
          },
          {
            toolName: "research_session",
            sessionId: req.authContext?.sessionId,
            ipAddress: req.authContext?.ipAddress,
          },
        );
        res.status(200).json(sanitized);
      } else {
        const sessions = advancedResearchCoordinator.getAllSessions().map((s) => ({
          sessionId: s.sessionId,
          status: s.status,
          query: s.query,
          depth: s.depth || s.queryPlan?.depth || "standard",
          scope: s.scope || s.queryPlan?.scope || "web_and_docs",
          sourceCount: s.sources.length,
          claimCount: s.claims.length,
          citationCount: s.citations?.length ?? 0,
          changedSourceCount: s.changedSources?.length ?? 0,
          startedAt: s.startedAt,
          completedAt: s.completedAt,
        }));
        res.status(200).json({ ok: true, sessions });
      }
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get session") });
    }
  });

  /**
   * GET /api/research/claims
   * Get structured claims for a session.
   */
  app.get("/api/research/claims", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/claims", "read"))) return;
      const { advancedResearchCoordinator } = await import("../research/index.ts");
      const { sessionId } = req.query as { sessionId?: string };
      if (!sessionId) {
        return res.status(400).json({ error: "Missing required query: sessionId" });
      }
      const claims = advancedResearchCoordinator.getClaims(sessionId);
      res.status(200).json({ ok: true, sessionId, claims, totalCount: claims.length });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get claims") });
    }
  });

  /**
   * GET /api/research/citations
   * Get citation registry for a specific session (or latest session).
   */
  app.get("/api/research/citations", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/citations", "read"))) return;
      const { advancedResearchCoordinator } = await import("../research/index.ts");
      const { sessionId } = req.query as { sessionId?: string };
      const citations = advancedResearchCoordinator.getCitations(sessionId);
      res.status(200).json({ ok: true, citations, totalCount: citations.length });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get citations") });
    }
  });

  /**
   * POST /api/research/reset
   * Reset the research coordinator — clears all sessions and citations.
   */
  app.post("/api/research/reset", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/reset", "write"))) return;
      const { advancedResearchCoordinator } = await import("../research/index.ts");
      advancedResearchCoordinator.reset();
      res.status(200).json({ ok: true, message: "Research coordinator reset" });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Reset failed") });
    }
  });

  // ── Stage 1: Browser Intelligence Coordinator — localhost/core only ────────
  /**
   * POST /api/browser-intelligence/execute
   * Executes an end-to-end browser intelligence task.
   */
  app.post("/api/browser-intelligence/execute", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/execute", "write"))) return;
      const { browserIntelligenceCoordinator } = await import("../research/browser/index.ts");
      const { goal, initialUrl, allowedOrigins, timeoutMs, maxRetries } = req.body || {};
      if (!goal || typeof goal !== "string") {
        return res.status(400).json({ error: "Missing required field: goal" });
      }
      const result = await browserIntelligenceCoordinator.executeTask({
        goal,
        initialUrl: typeof initialUrl === "string" ? initialUrl : undefined,
        allowedOrigins: Array.isArray(allowedOrigins) ? allowedOrigins : undefined,
        timeoutMs: typeof timeoutMs === "number" ? timeoutMs : undefined,
        maxRetries: typeof maxRetries === "number" ? maxRetries : undefined,
      });
      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Browser task execution failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/cancel
   * Cancels a running browser task.
   */
  app.post("/api/browser-intelligence/cancel", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/cancel", "write"))) return;
      const { browserIntelligenceCoordinator } = await import("../research/browser/index.ts");
      const { taskId, reason } = req.body || {};
      if (!taskId || typeof taskId !== "string") {
        return res.status(400).json({ error: "Missing required field: taskId" });
      }
      const cancelled = browserIntelligenceCoordinator.cancelTask(taskId, reason);
      res.status(200).json({ ok: true, cancelled });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Task cancellation failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/pause
   * Pauses an active browser task.
   */
  app.post("/api/browser-intelligence/pause", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/pause", "write"))) return;
      const { browserIntelligenceCoordinator } = await import("../research/browser/index.ts");
      const { taskId } = req.body || {};
      if (!taskId || typeof taskId !== "string") {
        return res.status(400).json({ error: "Missing required field: taskId" });
      }
      const paused = browserIntelligenceCoordinator.pauseTask(taskId);
      res.status(200).json({ ok: true, paused });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Task pause failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/resume
   * Resumes a paused browser task.
   */
  app.post("/api/browser-intelligence/resume", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/resume", "write"))) return;
      const { browserIntelligenceCoordinator } = await import("../research/browser/index.ts");
      const { taskId } = req.body || {};
      if (!taskId || typeof taskId !== "string") {
        return res.status(400).json({ error: "Missing required field: taskId" });
      }
      const resumed = browserIntelligenceCoordinator.resumeTask(taskId);
      res.status(200).json({ ok: true, resumed });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Task resume failed") });
    }
  });

  /**
   * GET /api/browser-intelligence/task/:taskId
   * Retrieves status and results for a browser task.
   */
  app.get("/api/browser-intelligence/task/:taskId", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/task/:taskId", "read"))) return;
      const { browserIntelligenceCoordinator } = await import("../research/browser/index.ts");
      const task = browserIntelligenceCoordinator.getTask(req.params.taskId);
      if (!task) {
        return res.status(404).json({ error: "Task not found" });
      }
      res.status(200).json({ ok: true, task });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve task") });
    }
  });

  /**
   * GET /api/browser-intelligence/tasks
   * Lists all recent browser tasks.
   */
  app.get("/api/browser-intelligence/tasks", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/tasks", "read"))) return;
      const { browserIntelligenceCoordinator } = await import("../research/browser/index.ts");
      const tasks = browserIntelligenceCoordinator.listTasks();
      res.status(200).json({ ok: true, tasks });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to list tasks") });
    }
  });

  /**
   * GET /api/browser-intelligence/tabs
   * Retrieves all currently active browser tabs and active tab context.
   */
  app.get("/api/browser-intelligence/tabs", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/tabs", "read"))) return;
      const { browserTabManager } = await import("../research/browser/index.ts");
      const activeTab = browserTabManager.getActiveTab();
      const tabs = browserTabManager.getAllTabs();
      res.status(200).json({ ok: true, activeTab, tabs, count: tabs.length });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve browser tabs") });
    }
  });

  /**
   * POST /api/browser-intelligence/tabs
   * Performs tab lifecycle operation (open, switch, close).
   */
  app.post("/api/browser-intelligence/tabs", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/tabs", "write"))) return;
      const { browserTabManager } = await import("../research/browser/index.ts");
      const { action, tabId, url, title } = req.body || {};

      switch (action) {
        case "open": {
          const tab = browserTabManager.createTab(
            typeof url === "string" ? url.slice(0, 500) : "about:blank",
            typeof title === "string" ? title.slice(0, 100) : "New Tab"
          );
          return res.status(200).json({ ok: true, tab });
        }
        case "switch": {
          if (!tabId || typeof tabId !== "string") {
            return res.status(400).json({ error: "Missing required field: tabId" });
          }
          const switched = browserTabManager.switchTab(tabId);
          if (!switched) {
            return res.status(404).json({ error: `Tab '${tabId}' not found.` });
          }
          return res.status(200).json({ ok: true, activeTab: switched });
        }
        case "close": {
          if (!tabId || typeof tabId !== "string") {
            return res.status(400).json({ error: "Missing required field: tabId" });
          }
          const closeRes = browserTabManager.closeTab(tabId);
          return res.status(200).json({ ok: closeRes.closed, activeTab: closeRes.newActiveTab });
        }
        default:
          return res.status(400).json({ error: "Invalid action. Supported: open, switch, close" });
      }
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Tab operation failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/execute-action
   * Executes a single discrete browser control action (click, type, scroll, wait_for, etc.).
   */
  app.post("/api/browser-intelligence/execute-action", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/execute-action", "write"))) return;
      const { browserIntelligenceCoordinator } = await import("../research/browser/index.ts");
      const { step, allowedOrigins, autoConfirmSensitiveActions } = req.body || {};

      if (!step || typeof step !== "object" || !step.action) {
        return res.status(400).json({ error: "Missing required object: step with valid action" });
      }

      const result = await browserIntelligenceCoordinator.executeAction(step, {
        allowedOrigins: Array.isArray(allowedOrigins) ? allowedOrigins.slice(0, 20) : [],
        autoConfirmSensitiveActions: Boolean(autoConfirmSensitiveActions),
      });

      res.status(200).json({ ok: result.ok, result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Action execution failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/compare
   * Compares two or more documents with section diffing, version compatibility, and contradiction detection.
   */
  app.post("/api/browser-intelligence/compare", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/compare", "write"))) return;
      const { browserIntelligenceCoordinator } = await import("../research/browser/index.ts");
      const { documents, focusTopics, compareBy } = req.body || {};

      if (!Array.isArray(documents) || documents.length < 2) {
        return res.status(400).json({ error: "Missing required array 'documents' with at least 2 items." });
      }

      const result = await browserIntelligenceCoordinator.compareDocuments({
        documents: documents.slice(0, 5),
        focusTopics: Array.isArray(focusTopics) ? focusTopics.slice(0, 10) : undefined,
        compareBy: compareBy === "sections" || compareBy === "apis" ? compareBy : "all",
      });

      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Document comparison failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/extract-document
   * Extracts structured documentation (sections, code blocks, tables, version metadata) from content or URL.
   */
  app.post("/api/browser-intelligence/extract-document", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/extract-document", "write"))) return;
      const { browserIntelligenceCoordinator } = await import("../research/browser/index.ts");
      const { content, url, titleHint, versionHint } = req.body || {};

      if (!content && !url) {
        return res.status(400).json({ error: "Either 'content' or 'url' must be provided in request body." });
      }

      const document = await browserIntelligenceCoordinator.extractDocument({
        content: typeof content === "string" ? content : undefined,
        url: typeof url === "string" ? url : undefined,
        titleHint: typeof titleHint === "string" ? titleHint.slice(0, 200) : undefined,
        versionHint: typeof versionHint === "string" ? versionHint.slice(0, 50) : undefined,
      });

      res.status(200).json({ ok: true, document });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Document extraction failed") });
    }
  });

  // ── Stage 5: Adaptive Knowledge & Skill Ingestion — localhost/core only ────────
  /**
   * GET /api/browser-intelligence/proposals
   * Lists all knowledge and skill proposals.
   */
  app.get("/api/browser-intelligence/proposals", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/proposals", "read"))) return;
      const { knowledgeProposalPipeline } = await import("../research/browser/index.ts");
      const { state, type } = req.query as { state?: string; type?: string };
      const proposals = knowledgeProposalPipeline.listProposals({
        state: state as any,
        type: type as any,
      });
      res.status(200).json({ ok: true, proposals, count: proposals.length });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to list proposals") });
    }
  });

  /**
   * GET /api/browser-intelligence/proposals/:id
   * Retrieves a specific proposal with full provenance and audit trail.
   */
  app.get("/api/browser-intelligence/proposals/:id", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/proposals/:id", "read"))) return;
      const { knowledgeProposalPipeline } = await import("../research/browser/index.ts");
      const proposal = knowledgeProposalPipeline.getProposal(req.params.id);
      if (!proposal) {
        return res.status(404).json({ error: "Proposal not found" });
      }
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve proposal") });
    }
  });

  /**
   * POST /api/browser-intelligence/proposals/generate
   * Converts a research discovery into a validated candidate proposal (Stages 1-7).
   */
  app.post("/api/browser-intelligence/proposals/generate", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/proposals/generate", "write"))) return;
      const { knowledgeProposalPipeline } = await import("../research/browser/index.ts");
      const { opportunity, payload } = req.body || {};
      if (!opportunity || typeof opportunity !== "object" || !opportunity.title || !opportunity.rawContent) {
        return res.status(400).json({ error: "Missing required opportunity object (title and rawContent are mandatory)." });
      }

      const proposal = await knowledgeProposalPipeline.processOpportunity(opportunity, payload);
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to generate proposal") });
    }
  });

  /**
   * POST /api/browser-intelligence/proposals/:id/approve
   * Approves a candidate proposal (requires authorized operator).
   */
  app.post("/api/browser-intelligence/proposals/:id/approve", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/proposals/:id/approve", "write"))) return;
      const { knowledgeProposalPipeline } = await import("../research/browser/index.ts");
      const { approver, reason } = req.body || {};
      if (!approver || typeof approver !== "string") {
        return res.status(400).json({ error: "Missing required field: approver" });
      }

      const proposal = knowledgeProposalPipeline.approve(req.params.id, approver, reason);
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Proposal approval failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/proposals/:id/reject
   * Rejects a candidate proposal.
   */
  app.post("/api/browser-intelligence/proposals/:id/reject", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/proposals/:id/reject", "write"))) return;
      const { knowledgeProposalPipeline } = await import("../research/browser/index.ts");
      const { rejecter, reason } = req.body || {};
      if (!rejecter || !reason) {
        return res.status(400).json({ error: "Missing required fields: rejecter and reason" });
      }

      const proposal = knowledgeProposalPipeline.reject(req.params.id, rejecter, reason);
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Proposal rejection failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/proposals/:id/integrate
   * Integrates an approved proposal into Knowledge Graph or Skill Registry.
   */
  app.post("/api/browser-intelligence/proposals/:id/integrate", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/proposals/:id/integrate", "write"))) return;
      const { knowledgeProposalPipeline } = await import("../research/browser/index.ts");
      const { actor, targetStore } = req.body || {};
      if (!actor || typeof actor !== "string") {
        return res.status(400).json({ error: "Missing required field: actor" });
      }

      const proposal = await knowledgeProposalPipeline.integrate(req.params.id, actor, targetStore);
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Proposal integration failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/proposals/:id/rollback
   * Reverts an integrated proposal using its rollback token.
   */
  app.post("/api/browser-intelligence/proposals/:id/rollback", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/proposals/:id/rollback", "write"))) return;
      const { knowledgeProposalPipeline } = await import("../research/browser/index.ts");
      const { token, actor, reason } = req.body || {};
      if (!token || !actor) {
        return res.status(400).json({ error: "Missing required fields: token and actor" });
      }

      const proposal = knowledgeProposalPipeline.rollback(req.params.id, token, actor, reason);
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Proposal rollback failed") });
    }
  });

  // ── Stage 6: Skill Proposal System — localhost/core only ─────────────────────
  /**
   * GET /api/browser-intelligence/skills/proposals
   * Lists all skill proposals with optional state filter.
   */
  app.get("/api/browser-intelligence/skills/proposals", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/skills/proposals", "read"))) return;
      const { skillProposalManager } = await import("../research/browser/index.ts");
      const { state } = req.query as { state?: string };
      const proposals = skillProposalManager.listProposals({
        state: state as any,
      });
      res.status(200).json({ ok: true, count: proposals.length, proposals });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve skill proposals") });
    }
  });

  /**
   * GET /api/browser-intelligence/skills/proposals/:id
   * Retrieves a specific skill proposal with full detection evidence, reviews, and audit history.
   */
  app.get("/api/browser-intelligence/skills/proposals/:id", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/skills/proposals/:id", "read"))) return;
      const { skillProposalManager } = await import("../research/browser/index.ts");
      const proposal = skillProposalManager.getProposal(req.params.id);
      if (!proposal) {
        return res.status(404).json({ error: "Skill proposal not found" });
      }
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve skill proposal") });
    }
  });

  /**
   * POST /api/browser-intelligence/skills/observe
   * Submits an execution trace for workflow evidence observation.
   */
  app.post("/api/browser-intelligence/skills/observe", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/skills/observe", "write"))) return;
      const { skillProposalManager } = await import("../research/browser/index.ts");
      const traceInput = req.body || {};
      const result = skillProposalManager.recordObservation(traceInput);
      res.status(result.accepted ? 200 : 400).json({ ok: result.accepted, ...result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to record observation") });
    }
  });

  /**
   * POST /api/browser-intelligence/skills/proposals/generate
   * Evaluates observed workflow patterns and generates candidate skill proposals.
   */
  app.post("/api/browser-intelligence/skills/proposals/generate", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/skills/proposals/generate", "write"))) return;
      const { skillProposalManager } = await import("../research/browser/index.ts");
      const proposals = skillProposalManager.processObservedPatterns();
      res.status(200).json({ ok: true, count: proposals.length, proposals });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to generate skill proposals") });
    }
  });

  /**
   * POST /api/browser-intelligence/skills/proposals/:id/approve
   * Authenticated human operator approval of a candidate skill proposal.
   */
  app.post("/api/browser-intelligence/skills/proposals/:id/approve", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/skills/proposals/:id/approve", "write"))) return;
      const { skillProposalManager } = await import("../research/browser/index.ts");
      const { approver, reason, nonce, expiresAt, proposalVersion, signature } = req.body || {};
      if (!approver || typeof approver !== "string") {
        return res.status(400).json({ error: "Missing required field: approver (human operator identifier required)" });
      }
      if (!reason || typeof reason !== "string") {
        return res.status(400).json({ error: "Missing required field: reason" });
      }

      const proposal = skillProposalManager.approveProposal(req.params.id, {
        approver,
        approverRole: (req.authContext?.role as any) || "standard",
        reason,
        nonce,
        expiresAt,
        proposalVersion,
        signature,
      });
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Skill proposal approval failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/skills/proposals/:id/reject
   * Rejects a candidate skill proposal with an explicit reason.
   */
  app.post("/api/browser-intelligence/skills/proposals/:id/reject", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/skills/proposals/:id/reject", "write"))) return;
      const { skillProposalManager } = await import("../research/browser/index.ts");
      const { rejecter, reason } = req.body || {};
      if (!rejecter || !reason) {
        return res.status(400).json({ error: "Missing required fields: rejecter and reason" });
      }

      const proposal = skillProposalManager.rejectProposal(req.params.id, {
        rejecter,
        reason,
      });
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Skill proposal rejection failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/skills/proposals/:id/integrate
   * Integrates an approved skill proposal into the skill registry with a rollback token.
   * STRICT INVARIANT: The newly integrated skill is NOT auto-executed.
   */
  app.post("/api/browser-intelligence/skills/proposals/:id/integrate", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/skills/proposals/:id/integrate", "write"))) return;
      const { skillProposalManager } = await import("../research/browser/index.ts");
      const { actor } = req.body || {};
      if (!actor || typeof actor !== "string") {
        return res.status(400).json({ error: "Missing required field: actor" });
      }

      const proposal = skillProposalManager.integrateProposal(req.params.id, actor);
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Skill proposal integration failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/skills/proposals/:id/rollback
   * Revokes and rolls back an integrated skill using its rollback token.
   */
  app.post("/api/browser-intelligence/skills/proposals/:id/rollback", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/skills/proposals/:id/rollback", "write"))) return;
      const { skillProposalManager } = await import("../research/browser/index.ts");
      const { token, actor, reason } = req.body || {};
      if (!token || !actor) {
        return res.status(400).json({ error: "Missing required fields: token and actor" });
      }

      const proposal = skillProposalManager.rollbackProposal(req.params.id, token, actor, reason || "Operator rollback");
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Skill proposal rollback failed") });
    }
  });

  // ── Stage 7: Self-Improvement Evaluator — localhost/core only ────────────────
  /**
   * GET /api/browser-intelligence/improvements/candidates
   * Lists all self-improvement candidates with optional state and kind filters.
   */
  app.get("/api/browser-intelligence/improvements/candidates", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/improvements/candidates", "read"))) return;
      const { selfImprovementEvaluator } = await import("../research/browser/index.ts");
      const { state, kind } = req.query as { state?: string; kind?: string };
      const candidates = selfImprovementEvaluator.listCandidates({
        state: state as any,
        kind,
      });
      res.status(200).json({ ok: true, count: candidates.length, candidates });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve candidates") });
    }
  });

  /**
   * GET /api/browser-intelligence/improvements/candidates/:id
   * Retrieves a specific candidate with evaluation report, reviews, and audit history.
   */
  app.get("/api/browser-intelligence/improvements/candidates/:id", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/improvements/candidates/:id", "read"))) return;
      const { selfImprovementEvaluator } = await import("../research/browser/index.ts");
      const candidate = selfImprovementEvaluator.getCandidate(req.params.id);
      if (!candidate) {
        return res.status(404).json({ error: "Candidate not found" });
      }
      res.status(200).json({ ok: true, candidate });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve candidate") });
    }
  });

  /**
   * POST /api/browser-intelligence/improvements/candidates/submit
   * Submits a new self-improvement candidate for prompts, queries, or heuristics.
   */
  app.post("/api/browser-intelligence/improvements/candidates/submit", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/improvements/candidates/submit", "write"))) return;
      const { selfImprovementEvaluator } = await import("../research/browser/index.ts");
      const input = req.body || {};
      if (!input.name || !input.targetComponent || !input.proposedPayload || !input.kind) {
        return res.status(400).json({ error: "Missing required fields: name, targetComponent, proposedPayload, kind." });
      }

      const candidate = selfImprovementEvaluator.submitCandidate(input);
      res.status(200).json({ ok: true, candidate });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to submit candidate") });
    }
  });

  /**
   * POST /api/browser-intelligence/improvements/candidates/:id/evaluate
   * Executes the isolated evaluation harness across registered fixtures.
   */
  app.post("/api/browser-intelligence/improvements/candidates/:id/evaluate", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/improvements/candidates/:id/evaluate", "write"))) return;
      const { selfImprovementEvaluator } = await import("../research/browser/index.ts");
      const candidate = await selfImprovementEvaluator.evaluateCandidate(req.params.id);
      res.status(200).json({ ok: true, candidate });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Candidate evaluation failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/improvements/candidates/:id/approve
   * Authenticated human operator approval of evaluated improvement candidate.
   */
  app.post("/api/browser-intelligence/improvements/candidates/:id/approve", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/improvements/candidates/:id/approve", "write"))) return;
      const { selfImprovementEvaluator } = await import("../research/browser/index.ts");
      const { approver, reason, nonce, expiresAt, candidateVersion, signature } = req.body || {};
      if (!approver || typeof approver !== "string") {
        return res.status(400).json({ error: "Missing required field: approver (human operator identifier required)" });
      }
      if (!reason || typeof reason !== "string") {
        return res.status(400).json({ error: "Missing required field: reason" });
      }

      const candidate = selfImprovementEvaluator.approveCandidate(req.params.id, {
        approver,
        approverRole: (req.authContext?.role as any) || "standard",
        reason,
        nonce,
        expiresAt,
        candidateVersion,
        signature,
      });
      res.status(200).json({ ok: true, candidate });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Candidate approval failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/improvements/candidates/:id/reject
   * Rejects an improvement candidate with explicit reason.
   */
  app.post("/api/browser-intelligence/improvements/candidates/:id/reject", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/improvements/candidates/:id/reject", "write"))) return;
      const { selfImprovementEvaluator } = await import("../research/browser/index.ts");
      const { rejecter, reason } = req.body || {};
      if (!rejecter || !reason) {
        return res.status(400).json({ error: "Missing required fields: rejecter and reason" });
      }

      const candidate = selfImprovementEvaluator.rejectCandidate(req.params.id, {
        rejecter,
        reason,
      });
      res.status(200).json({ ok: true, candidate });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Candidate rejection failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/improvements/candidates/:id/integrate
   * Integrates approved improvement into in-memory component store with rollback token.
   * STRICT INVARIANT: autoDeployment is blocked.
   */
  app.post("/api/browser-intelligence/improvements/candidates/:id/integrate", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/improvements/candidates/:id/integrate", "write"))) return;
      const { selfImprovementEvaluator } = await import("../research/browser/index.ts");
      const { actor } = req.body || {};
      if (!actor || typeof actor !== "string") {
        return res.status(400).json({ error: "Missing required field: actor" });
      }

      const candidate = selfImprovementEvaluator.integrateCandidate(req.params.id, actor);
      res.status(200).json({ ok: true, candidate });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Candidate integration failed") });
    }
  });

  /**
   * POST /api/browser-intelligence/improvements/candidates/:id/rollback
   * Revokes and rolls back an integrated candidate using its rollback token.
   */
  app.post("/api/browser-intelligence/improvements/candidates/:id/rollback", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/browser-intelligence/improvements/candidates/:id/rollback", "write"))) return;
      const { selfImprovementEvaluator } = await import("../research/browser/index.ts");
      const { token, actor, reason } = req.body || {};
      if (!token || !actor) {
        return res.status(400).json({ error: "Missing required fields: token and actor" });
      }

      const candidate = selfImprovementEvaluator.rollbackCandidate(req.params.id, token, actor, reason || "Operator rollback");
      res.status(200).json({ ok: true, candidate });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Candidate rollback failed") });
    }
  });

  // ── Stage 2: Intelligent Search & Epistemic Research — localhost/core only ────────
  /**
   * POST /api/research/epistemic-query
   * Executes epistemic research query with claim verification, contradiction resolution, and uncertainty reporting.
   */
  app.post("/api/research/epistemic-query", requireLocalhost, requireAuthenticatedClient, requireLlmRateLimit("research:epistemic", "expensive"), async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/epistemic-query", "write"))) return;
      const { advancedResearchCoordinator } = await import("../research/index.ts");
      const { question, maxSources, requireOfficial, projectPath, allowRefinement, depth, scope, allowedDomains } = req.body || {};
      if (!question || typeof question !== "string" || !question.trim()) {
        return res.status(400).json({ error: "Missing required field: question" });
      }
      const boundedQuestion = question.trim().slice(0, 2000);
      const boundedSources =
        typeof maxSources === "number" ? Math.min(10, Math.max(1, maxSources)) : undefined;
      const validDepth = depth === "quick" || depth === "deep" ? depth : depth === "standard" ? "standard" : undefined;
      const validScope =
        scope === "official_only" || scope === "web_and_docs" || scope === "workspace_plus_web"
          ? scope
          : undefined;
      const cleanAllowedDomains = Array.isArray(allowedDomains)
        ? allowedDomains.filter((d): d is string => typeof d === "string").slice(0, 10)
        : undefined;
      const result = await advancedResearchCoordinator.epistemicQuery({
        question: boundedQuestion,
        maxSources: boundedSources,
        requireOfficial: Boolean(requireOfficial),
        projectPath: typeof projectPath === "string" ? projectPath.slice(0, 500) : undefined,
        allowRefinement: Boolean(allowRefinement),
        depth: validDepth,
        scope: validScope,
        allowedDomains: cleanAllowedDomains,
      });
      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Epistemic research query failed") });
    }
  });

  /**
   * POST /api/research/detect-duplicates
   * Detects duplicate and syndicated sources to avoid false consensus.
   */
  app.post("/api/research/detect-duplicates", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/detect-duplicates", "write"))) return;
      const { duplicateSourceDetector } = await import("../research/index.ts");
      const { sources } = req.body || {};
      if (!Array.isArray(sources)) {
        return res.status(400).json({ error: "Missing required array: sources" });
      }
      const boundedSources = sources.slice(0, 50);
      const report = duplicateSourceDetector.detectDuplicates(boundedSources);
      res.status(200).json({ ok: true, report });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Duplicate detection failed") });
    }
  });

  /**
   * POST /api/research/verify-claims
   * Evaluates claims against epistemic verification policy (FACT, INFERENCE, HYPOTHESIS, VERIFIED_CONCLUSION).
   */
  app.post("/api/research/verify-claims", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/verify-claims", "write"))) return;
      const { epistemicVerifier } = await import("../research/index.ts");
      const { claims, sources, contradictions } = req.body || {};
      if (!Array.isArray(claims)) {
        return res.status(400).json({ error: "Missing required array: claims" });
      }
      const boundedClaims = claims.slice(0, 100);
      const boundedSources = Array.isArray(sources) ? sources.slice(0, 50) : [];
      const boundedContradictions = Array.isArray(contradictions) ? contradictions.slice(0, 100) : [];
      const verified = epistemicVerifier.verifyAll(
        boundedClaims,
        boundedSources,
        boundedContradictions
      );
      res.status(200).json({ ok: true, claims: verified });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Claim verification failed") });
    }
  });

  /**
   * POST /api/research/propose-memory
   * Evaluates verified research claims and routes eligible `research_knowledge` candidates
   * strictly through GoverningMemoryGate (HTTP 202 pending_approval; NEVER writes directly).
   */
  app.post(
    "/api/research/propose-memory",
    requireLocalhost,
    requireAuthenticatedClient,
    requireLlmRateLimit("research:propose_memory", "standard"),
    async (req: any, res) => {
      try {
        if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/propose-memory", "write"))) {
          return;
        }

        const body = req.body || {};
        if (
          body.approved === true ||
          body.isStepUpAuthenticated === true ||
          body.autoApprove === true ||
          body.bypassApproval === true ||
          body.ownerId !== undefined ||
          body.actorId !== undefined ||
          body.userId !== undefined ||
          body.role !== undefined ||
          body.verificationStatus !== undefined
        ) {
          const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
          securityAuditLogger.logEvent({
            eventType: "TOOL_BLOCKED",
            actor: {
              identityId: req.authContext?.identityId || "unknown",
              role: (req.authContext?.role as IdentityRole) || "standard",
              ipAddress: req.authContext?.ipAddress || "127.0.0.1",
              sessionId: req.authContext?.sessionId,
            },
            target: { resource: "/api/research/propose-memory" },
            decision: "BLOCK",
            reason:
              "SPOOFED_TRUST_REJECTED: Client supplied privilege, identity, verification, or approval fields in /api/research/propose-memory body.",
            riskLevel: "HIGH",
          });
          return res.status(403).json({
            ok: false,
            blocked: true,
            error:
              "SPOOFED_TRUST_REJECTED: Approval, role, owner, verification, and step-up trust fields must be authenticated server-side.",
          });
        }

        const rawProjectId =
          typeof body.projectId === "string" && body.projectId.trim().length > 0
            ? body.projectId.trim()
            : undefined;
        const rawProjectName =
          typeof body.projectName === "string" && body.projectName.trim().length > 0
            ? body.projectName.trim()
            : undefined;
        if (
          rawProjectId &&
          rawProjectName &&
          rawProjectId.toLowerCase() !== rawProjectName.toLowerCase()
        ) {
          return res.status(400).json({
            ok: false,
            errorCode: "INVALID_PROJECT_INPUT",
            error: "Conflicting projectId and projectName supplied.",
          });
        }

        let resolvedProjectId: string | undefined;
        let resolvedProjectName: string | undefined;
        const requestedProject = rawProjectId || rawProjectName;
        if (requestedProject) {
          const { resolveAuthoritativeProjectScope } = await import(
            "../projects/ProjectContinuityResolver.ts"
          );
          const projScope = await resolveAuthoritativeProjectScope({
            requestedProject,
            ownerId: req.authContext?.identityId,
            actorRole: req.authContext?.role,
            isLocal: req.authContext?.isLocal !== false,
            allowActiveFallback: false,
          });
          if (projScope.status === "rejected") {
            const status =
              projScope.errorCode === "PROJECT_UNAUTHORIZED"
                ? 403
                : projScope.errorCode === "PROJECT_NOT_FOUND"
                  ? 404
                  : 400;
            return res.status(status).json({
              ok: false,
              error: projScope.reason,
              errorCode: projScope.errorCode,
            });
          }
          if (projScope.status === "resolved") {
            resolvedProjectId = projScope.projectName;
            resolvedProjectName = projScope.projectName;
          }
        }

        const researchSessionId =
          typeof body.researchSessionId === "string" && body.researchSessionId.trim()
            ? body.researchSessionId.trim()
            : typeof body.sessionId === "string" && body.sessionId.trim()
              ? body.sessionId.trim()
              : undefined;
        const synthesizedResult =
          body.synthesizedResult && typeof body.synthesizedResult === "object"
            ? body.synthesizedResult
            : undefined;
        const claims = Array.isArray(body.claims) ? body.claims.slice(0, 100) : undefined;
        const sources = Array.isArray(body.sources) ? body.sources.slice(0, 50) : undefined;
        const contradictions = Array.isArray(body.contradictions)
          ? body.contradictions.slice(0, 100)
          : undefined;
        const citations = Array.isArray(body.citations) ? body.citations.slice(0, 100) : undefined;

        if (!researchSessionId && !synthesizedResult && (!claims || claims.length === 0)) {
          return res.status(400).json({
            ok: false,
            error: "Missing research payload: provide 'researchSessionId', 'synthesizedResult', or non-empty 'claims'.",
          });
        }

        const { researchMemoryBridge } = await import("../research/ResearchMemoryBridge.ts");
        const result = await researchMemoryBridge.proposeFromResearch({
          researchSessionId,
          synthesizedResult,
          claims,
          sources,
          contradictions,
          citations,
          ownerId: req.authContext.identityId,
          actorRole: req.authContext.role,
          sessionId: req.authContext.sessionId || `http_${req.authContext.identityId}`,
          projectId: resolvedProjectId,
          projectName: resolvedProjectName,
          isStepUpAuthenticated: Boolean(req.authContext.isStepUpAuthenticated),
          maxProposals: typeof body.maxProposals === "number" ? body.maxProposals : undefined,
        });

        const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
        const statusCode = result.status === "pending_approval" ? 202 : 200;
        const { sanitized } = outputDataFirewall.sanitizeResult(
          {
            ...result,
            requests: undefined,
            requestIds: result.requests.map((r) => r.id),
          },
          {
            toolName: "research_propose_memory",
            sessionId: req.authContext?.sessionId,
            ipAddress: req.authContext?.ipAddress,
          },
        );
        return res.status(statusCode).json(sanitized);
      } catch (err: any) {
        const msg = err?.message || "Research memory proposal failed";
        if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
          return res.status(503).json({ error: msg, blocked: true });
        }
        if (msg.includes("SECURITY_LOCKDOWN_ACTIVE")) {
          return res.status(423).json({ error: msg, blocked: true });
        }
        if (msg.includes("UNAUTHORIZED_") || msg.includes("FORBIDDEN_ROLE")) {
          return res.status(403).json({ error: msg, blocked: true });
        }
        if (msg.includes("PROPOSAL_QUEUE_FULL")) {
          return res.status(429).json({ error: msg, blocked: true });
        }
        return res.status(500).json({ error: sanitizeError(msg) });
      }
    },
  );

  /**
   * POST /api/research/reverify
   * Read-only scan of approved `research_knowledge` claims for 30+ day staleness or contradictions.
   * Never mutates MemoryStore directly; queues governed UPDATE / MARK_CONTRADICTED proposals
   * in GoverningMemoryGate (`HTTP 202 pending_approval` when proposals are queued).
   */
  app.post(
    "/api/research/reverify",
    requireLocalhost,
    requireAuthenticatedClient,
    requireLlmRateLimit("research:reverify", "standard"),
    async (req: any, res) => {
      try {
        if (!(await assertResearchOrBrowserAccess(req, res, "/api/research/reverify", "write"))) {
          return;
        }
        const body = req.body || {};
        if (
          body.approved === true ||
          body.isStepUpAuthenticated === true ||
          body.autoApprove === true ||
          body.bypassApproval === true ||
          body.ownerId !== undefined ||
          body.actorId !== undefined ||
          body.userId !== undefined ||
          body.role !== undefined
        ) {
          return res.status(403).json({
            ok: false,
            blocked: true,
            error: "SPOOFED_TRUST_REJECTED: Privileged identity or approval fields are rejected.",
          });
        }

        let resolvedProjectId: string | undefined;
        const requestedProject =
          typeof body.projectId === "string" && body.projectId.trim().length > 0
            ? body.projectId.trim()
            : undefined;
        if (requestedProject) {
          const { resolveAuthoritativeProjectScope } = await import(
            "../projects/ProjectContinuityResolver.ts"
          );
          const projScope = await resolveAuthoritativeProjectScope({
            requestedProject,
            ownerId: req.authContext?.identityId,
            actorRole: req.authContext?.role,
            isLocal: req.authContext?.isLocal !== false,
            allowActiveFallback: false,
          });
          if (projScope.status === "rejected") {
            const status =
              projScope.errorCode === "PROJECT_UNAUTHORIZED"
                ? 403
                : projScope.errorCode === "PROJECT_NOT_FOUND"
                  ? 404
                  : 400;
            return res.status(status).json({
              ok: false,
              error: projScope.reason,
              errorCode: projScope.errorCode,
            });
          }
          if (projScope.status === "resolved") {
            resolvedProjectId = projScope.projectName;
          }
        }

        const { researchMemoryBridge } = await import("../research/ResearchMemoryBridge.ts");
        const sweep = await researchMemoryBridge.proposeReverificationSweep({
          ownerId: req.authContext.identityId,
          actorRole: req.authContext.role,
          sessionId: req.authContext.sessionId || `http_${req.authContext.identityId}`,
          projectId: resolvedProjectId,
          isStepUpAuthenticated: Boolean(req.authContext.isStepUpAuthenticated),
          performLiveCheck: Boolean(body.performLiveCheck),
          maxProposals: typeof body.maxProposals === "number" ? body.maxProposals : undefined,
        });

        const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
        const statusCode = sweep.proposedCount > 0 ? 202 : 200;
        const { sanitized } = outputDataFirewall.sanitizeResult(
          {
            ...sweep,
            status: sweep.proposedCount > 0 ? "pending_approval" : "up_to_date",
            requests: undefined,
            requestIds: sweep.requests.map((r) => r.id),
          },
          {
            toolName: "research_reverify",
            sessionId: req.authContext?.sessionId,
            ipAddress: req.authContext?.ipAddress,
          },
        );
        return res.status(statusCode).json(sanitized);
      } catch (err: any) {
        const msg = err?.message || "Research re-verification sweep failed";
        if (msg.includes("EMERGENCY_STOP_ACTIVE")) {
          return res.status(503).json({ error: msg, blocked: true });
        }
        if (msg.includes("SECURITY_LOCKDOWN_ACTIVE") || msg.includes("LOCKDOWN_ACTIVE")) {
          return res.status(423).json({ error: msg, blocked: true });
        }
        if (msg.includes("UNAUTHORIZED_") || msg.includes("FORBIDDEN_ROLE")) {
          return res.status(403).json({ error: msg, blocked: true });
        }
        return res.status(500).json({ error: sanitizeError(msg) });
      }
    },
  );

  // ── Phase 24: Personal Knowledge Graph — localhost/core only ──────────────
  // Security: All graph endpoints are strictly localhost-only and protected
  // by Emergency Stop and Security Policy assertions.

  // ── Phase 24 KG Isolation & OutputDataFirewall DLP helpers ──────────────────
  const resolveKnowledgeScope = (
    req: any,
    res: any,
    requestedOwner?: string,
    requestedProject?: string,
  ): {
    authCtx: AuthenticatedHttpContext;
    scope: import("../knowledge/KnowledgeGraphTypes.ts").GraphAccessScope;
    isLocalAdmin: boolean;
    hasGenuineStepUp: boolean;
  } | null => {
    const authCtx: AuthenticatedHttpContext | undefined = req.authContext;
    const role = String(authCtx?.role || "").toLowerCase();
    if (!authCtx || !role) {
      res.status(403).json({ error: "FORBIDDEN: Authenticated caller context is required." });
      return null;
    }
    const isReadOnlyRole = READ_ONLY_ROLES.has(role);
    const isLocalAdmin = Boolean(
      authCtx.authType === "operator" && authCtx.isLocal && role === "admin",
    );
    const hasGenuineStepUp = Boolean(authCtx.isStepUpAuthenticated) && !isReadOnlyRole;

    const targetOwner =
      typeof requestedOwner === "string" && requestedOwner.trim().length > 0
        ? requestedOwner.trim()
        : undefined;
    const scopeAll =
      targetOwner === "*" || req.query?.scope === "all" || req.body?.scope === "all";

    if (scopeAll || (targetOwner && targetOwner !== authCtx.identityId)) {
      if (!isLocalAdmin) {
        res.status(403).json({
          error: "FORBIDDEN: Cross-user or global Knowledge Graph access is not permitted.",
        });
        return null;
      }
      if (!hasGenuineStepUp) {
        res.status(403).json({
          error: "STEP_UP_REQUIRED: Cross-user or global Knowledge Graph access requires genuine step-up verification.",
        });
        return null;
      }
    }

    const headerProj =
      typeof req.headers?.["x-project-id"] === "string" ? req.headers["x-project-id"].trim() : "";
    const bodyOrQueryProj =
      typeof requestedProject === "string" ? requestedProject.trim() : "";
    const projectId = bodyOrQueryProj || headerProj || undefined;

    return {
      authCtx,
      scope: {
        ownerId: targetOwner || authCtx.identityId,
        ...(projectId ? { projectId } : {}),
        ...(authCtx.deviceId ? { deviceId: authCtx.deviceId } : {}),
        ...(authCtx.sessionId ? { sessionId: authCtx.sessionId } : {}),
        isAdmin: Boolean(scopeAll && isLocalAdmin && hasGenuineStepUp),
        isExternal: !authCtx.isLocal,
        isStepUpAuthenticated: hasGenuineStepUp,
        // Named callers never fall back to DEFAULT_GRAPH_OWNER; explicit scope="all" admin+step-up uses isAdmin=true
        includeUnscopedDefault: false,
      },
      isLocalAdmin,
      hasGenuineStepUp,
    };
  };

  /**
   * POST /api/knowledge/node
   * Creates a new KnowledgeNode with caller owner/project binding and DLP filtering.
   */
  app.post("/api/knowledge/node", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/knowledge/node"))) return;

      const { type, canonicalName, aliases, attributes, confidence, importance, provenance, ownerId: reqOwnerId, projectId: reqProjectId } = req.body || {};
      const resolved = resolveKnowledgeScope(req, res, reqOwnerId, reqProjectId);
      if (!resolved) return;

      if (!type || !canonicalName) {
        return res.status(400).json({ error: "Missing required fields: type, canonicalName" });
      }

      const { knowledgeGraphCoordinator } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();
      const rawNode = await knowledgeGraphCoordinator.createNode({
        type,
        canonicalName,
        aliases: Array.isArray(aliases) ? aliases : [],
        attributes: typeof attributes === "object" && attributes !== null ? attributes : {},
        confidence: typeof confidence === "number" ? confidence : undefined,
        importance: typeof importance === "number" ? importance : undefined,
        provenance: Array.isArray(provenance) ? provenance : [
          { source: "api", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 },
        ],
        ownerId: resolved.scope.ownerId,
        projectId: resolved.scope.projectId,
      });
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const node = outputDataFirewall.sanitizeResult(rawNode, {
        toolName: "POST /api/knowledge/node",
        sessionId: resolved.authCtx.sessionId,
        ipAddress: resolved.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, node });
    } catch (err: any) {
      const msg = err?.message || "Failed to create node";
      if (msg.includes("FORBIDDEN")) return res.status(403).json({ error: msg });
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  /**
   * GET /api/knowledge/node/:id
   * Retrieves a node by its ID with strict owner/project isolation and DLP filtering.
   */
  app.get("/api/knowledge/node/:id", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      const resolved = resolveKnowledgeScope(
        req,
        res,
        req.query?.userId as string | undefined,
        req.query?.projectId as string | undefined,
      );
      if (!resolved) return;

      const { knowledgeGraphCoordinator, isNodeAccessibleInScope } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();
      const rawNode = knowledgeGraphCoordinator.nodes.getNode(req.params.id);
      if (!rawNode) {
        return res.status(404).json({ error: "Node not found" });
      }
      if (!isNodeAccessibleInScope(rawNode, resolved.scope)) {
        return res.status(403).json({ error: "FORBIDDEN: Node belongs to another user or project scope." });
      }

      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const node = outputDataFirewall.sanitizeResult(rawNode, {
        toolName: "GET /api/knowledge/node/:id",
        sessionId: resolved.authCtx.sessionId,
        ipAddress: resolved.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, node });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get node") });
    }
  });

  /**
   * POST /api/knowledge/edge
   * Creates a controlled relationship between two nodes within caller's isolation scope.
   */
  app.post("/api/knowledge/edge", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/knowledge/edge"))) return;

      const { sourceNodeId, relationType, targetNodeId, confidence, importance, weight, provenance, ownerId: reqOwnerId, projectId: reqProjectId } = req.body || {};
      const resolved = resolveKnowledgeScope(req, res, reqOwnerId, reqProjectId);
      if (!resolved) return;

      if (!sourceNodeId || !relationType || !targetNodeId) {
        return res.status(400).json({ error: "Missing required fields: sourceNodeId, relationType, targetNodeId" });
      }

      const { knowledgeGraphCoordinator } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();
      const rawEdge = await knowledgeGraphCoordinator.createEdge({
        sourceNodeId,
        relationType,
        targetNodeId,
        confidence: typeof confidence === "number" ? confidence : undefined,
        importance: typeof importance === "number" ? importance : undefined,
        weight: typeof weight === "number" ? weight : undefined,
        provenance: Array.isArray(provenance) ? provenance : [
          { source: "api", sourceType: "EXPLICIT_USER", timestamp: Date.now(), confidence: 0.95 },
        ],
        ownerId: resolved.scope.ownerId,
        projectId: resolved.scope.projectId,
        callerScope: resolved.scope,
      });
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const edge = outputDataFirewall.sanitizeResult(rawEdge, {
        toolName: "POST /api/knowledge/edge",
        sessionId: resolved.authCtx.sessionId,
        ipAddress: resolved.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, edge });
    } catch (err: any) {
      const msg = err?.message || "Failed to create edge";
      if (msg.includes("FORBIDDEN")) return res.status(403).json({ error: msg });
      res.status(500).json({ error: sanitizeError(msg) });
    }
  });

  /**
   * GET /api/knowledge/related/:id
   * Retrieves connected relationships and neighbor nodes within caller's isolation scope, with DLP sanitization.
   */
  app.get("/api/knowledge/related/:id", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      const resolved = resolveKnowledgeScope(
        req,
        res,
        req.query?.userId as string | undefined,
        req.query?.projectId as string | undefined,
      );
      if (!resolved) return;

      const {
        knowledgeGraphCoordinator,
        isNodeAccessibleInScope,
        isEdgeAccessibleInScope,
      } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();
      const node = knowledgeGraphCoordinator.nodes.getNode(req.params.id);
      if (!node) {
        return res.status(404).json({ error: "Node not found" });
      }
      if (!isNodeAccessibleInScope(node, resolved.scope)) {
        return res.status(403).json({ error: "FORBIDDEN: Node belongs to another user or project scope." });
      }

      const rawEdges = knowledgeGraphCoordinator.edges
        .getAllConnectedEdges(req.params.id, "ACTIVE")
        .filter((e) =>
          isEdgeAccessibleInScope(e, resolved.scope, (id) => knowledgeGraphCoordinator.nodes.getNode(id)),
        );
      const neighborIds = new Set<string>();
      for (const e of rawEdges) {
        neighborIds.add(e.sourceNodeId === node.id ? e.targetNodeId : e.sourceNodeId);
      }
      const rawNeighbors = Array.from(neighborIds)
        .map((id) => knowledgeGraphCoordinator.nodes.getNode(id))
        .filter((n): n is NonNullable<typeof n> => Boolean(n) && isNodeAccessibleInScope(n, resolved.scope));

      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const payload = outputDataFirewall.sanitizeResult(
        { node, edges: rawEdges, neighbors: rawNeighbors },
        {
          toolName: "GET /api/knowledge/related/:id",
          sessionId: resolved.authCtx.sessionId,
          ipAddress: resolved.authCtx.ipAddress,
        },
      ).sanitized;

      res.status(200).json({ ok: true, ...payload });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get related nodes") });
    }
  });

  /**
   * POST /api/knowledge/query
   * Executes relationship-aware queries strictly scoped to caller identity/project and DLP filtered.
   */
  app.post("/api/knowledge/query", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      const body = req.body || {};
      const resolved = resolveKnowledgeScope(
        req,
        res,
        body.userId || body.ownerId,
        body.projectId || body.filter?.project,
      );
      if (!resolved) return;

      const { knowledgeGraphCoordinator } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();
      // Server-derived scope always overrides any client-supplied scope object
      const rawResult = knowledgeGraphCoordinator.query({
        ...body,
        scope: resolved.scope,
      });
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const result = outputDataFirewall.sanitizeResult(rawResult, {
        toolName: "POST /api/knowledge/query",
        sessionId: resolved.authCtx.sessionId,
        ipAddress: resolved.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Knowledge graph query failed") });
    }
  });

  /**
   * POST /api/knowledge/traverse
   * Bounded graph traversal from a start node within caller's isolation scope + DLP sanitization.
   */
  app.post("/api/knowledge/traverse", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      const body = req.body || {};
      const resolved = resolveKnowledgeScope(
        req,
        res,
        body.userId || body.ownerId,
        body.projectId,
      );
      if (!resolved) return;

      const { startNodeId, maxDepth, direction, relationTypes, nodeTypes, status } = body;
      if (!startNodeId) {
        return res.status(400).json({ error: "Missing required field: startNodeId" });
      }

      const { knowledgeGraphCoordinator, isNodeAccessibleInScope } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();
      const startNode = knowledgeGraphCoordinator.nodes.getNode(startNodeId);
      if (startNode && !isNodeAccessibleInScope(startNode, resolved.scope)) {
        return res.status(403).json({ error: "FORBIDDEN: Start node belongs to another user or project scope." });
      }

      const rawResult = knowledgeGraphCoordinator.traverse({
        startNodeId,
        maxDepth: typeof maxDepth === "number" ? maxDepth : undefined,
        direction: direction || "OUTGOING",
        relationTypes: Array.isArray(relationTypes) ? relationTypes : undefined,
        nodeTypes: Array.isArray(nodeTypes) ? nodeTypes : undefined,
        status: status || "ACTIVE",
        scope: resolved.scope,
      });
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const result = outputDataFirewall.sanitizeResult(rawResult, {
        toolName: "POST /api/knowledge/traverse",
        sessionId: resolved.authCtx.sessionId,
        ipAddress: resolved.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Traversal failed") });
    }
  });

  /**
   * GET /api/knowledge/projects
   * Retrieves active project nodes accessible within caller's scope with DLP filtering.
   */
  app.get("/api/knowledge/projects", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      const resolved = resolveKnowledgeScope(
        req,
        res,
        req.query?.userId as string | undefined,
        req.query?.projectId as string | undefined,
      );
      if (!resolved) return;

      const { knowledgeGraphCoordinator } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();
      const rawProjects = knowledgeGraphCoordinator.nodes
        .findByTypeInScope("PROJECT", resolved.scope)
        .filter((p) => p.status === "ACTIVE");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const projects = outputDataFirewall.sanitizeResult(rawProjects, {
        toolName: "GET /api/knowledge/projects",
        sessionId: resolved.authCtx.sessionId,
        ipAddress: resolved.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, projects, count: projects.length });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get projects") });
    }
  });

  /**
   * GET /api/knowledge/preferences
   * Retrieves active preference nodes accessible within caller's scope with DLP filtering.
   */
  app.get("/api/knowledge/preferences", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      const resolved = resolveKnowledgeScope(
        req,
        res,
        req.query?.userId as string | undefined,
        req.query?.projectId as string | undefined,
      );
      if (!resolved) return;

      const { knowledgeGraphCoordinator } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();
      const rawPrefs = knowledgeGraphCoordinator.nodes
        .findByTypeInScope("PREFERENCE", resolved.scope)
        .filter((p) => p.status === "ACTIVE");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const preferences = outputDataFirewall.sanitizeResult(rawPrefs, {
        toolName: "GET /api/knowledge/preferences",
        sessionId: resolved.authCtx.sessionId,
        ipAddress: resolved.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, preferences, count: preferences.length });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get preferences") });
    }
  });

  /**
   * GET /api/knowledge/tasks
   * Retrieves active task nodes accessible within caller's scope with DLP filtering.
   */
  app.get("/api/knowledge/tasks", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      const resolved = resolveKnowledgeScope(
        req,
        res,
        req.query?.userId as string | undefined,
        req.query?.projectId as string | undefined,
      );
      if (!resolved) return;

      const { knowledgeGraphCoordinator } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();
      const rawTasks = knowledgeGraphCoordinator.nodes
        .findByTypeInScope("TASK", resolved.scope)
        .filter((t) => t.status === "ACTIVE");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const tasks = outputDataFirewall.sanitizeResult(rawTasks, {
        toolName: "GET /api/knowledge/tasks",
        sessionId: resolved.authCtx.sessionId,
        ipAddress: resolved.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, tasks, count: tasks.length });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get tasks") });
    }
  });

  /**
   * GET /api/knowledge/skills
   * Retrieves active skill nodes accessible within caller's scope with DLP filtering.
   */
  app.get("/api/knowledge/skills", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      const resolved = resolveKnowledgeScope(
        req,
        res,
        req.query?.userId as string | undefined,
        req.query?.projectId as string | undefined,
      );
      if (!resolved) return;

      const { knowledgeGraphCoordinator } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();
      const rawSkills = knowledgeGraphCoordinator.nodes
        .findByTypeInScope("SKILL", resolved.scope)
        .filter((s) => s.status === "ACTIVE");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const skills = outputDataFirewall.sanitizeResult(rawSkills, {
        toolName: "GET /api/knowledge/skills",
        sessionId: resolved.authCtx.sessionId,
        ipAddress: resolved.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, skills, count: skills.length });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get skills") });
    }
  });

  /**
   * GET /api/knowledge/provenance/:id
   * Explains provenance for a node or relationship within caller scope + DLP filtering.
   */
  app.get("/api/knowledge/provenance/:id", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      const resolved = resolveKnowledgeScope(
        req,
        res,
        req.query?.userId as string | undefined,
        req.query?.projectId as string | undefined,
      );
      if (!resolved) return;

      const {
        knowledgeGraphCoordinator,
        isNodeAccessibleInScope,
        isEdgeAccessibleInScope,
      } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();

      const existingNode = knowledgeGraphCoordinator.nodes.getNode(req.params.id);
      if (existingNode && !isNodeAccessibleInScope(existingNode, resolved.scope)) {
        return res.status(403).json({ error: "FORBIDDEN: Node provenance belongs to another user or project scope." });
      }
      const existingEdge = knowledgeGraphCoordinator.edges.getEdge(req.params.id);
      if (
        existingEdge &&
        !isEdgeAccessibleInScope(existingEdge, resolved.scope, (id) => knowledgeGraphCoordinator.nodes.getNode(id))
      ) {
        return res.status(403).json({ error: "FORBIDDEN: Edge provenance belongs to another user or project scope." });
      }

      const rawExplanation = knowledgeGraphCoordinator.explainKnowledge(req.params.id, resolved.scope);
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const explanation = outputDataFirewall.sanitizeResult(rawExplanation, {
        toolName: "GET /api/knowledge/provenance/:id",
        sessionId: resolved.authCtx.sessionId,
        ipAddress: resolved.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, explanation });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get provenance") });
    }
  });

  /**
   * GET /api/knowledge/stats
   * Retrieves graph statistics strictly within caller's isolation scope.
   */
  app.get("/api/knowledge/stats", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      const resolved = resolveKnowledgeScope(
        req,
        res,
        req.query?.userId as string | undefined,
        req.query?.projectId as string | undefined,
      );
      if (!resolved) return;

      const { knowledgeGraphCoordinator } = await import("../knowledge/index.ts");
      if (!knowledgeGraphCoordinator.isInitialized()) await knowledgeGraphCoordinator.initialize();
      const rawStats = knowledgeGraphCoordinator.getStats(resolved.scope);
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const stats = outputDataFirewall.sanitizeResult(rawStats, {
        toolName: "GET /api/knowledge/stats",
        sessionId: resolved.authCtx.sessionId,
        ipAddress: resolved.authCtx.ipAddress,
      }).sanitized;
      res.status(200).json({ ok: true, stats });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get stats") });
    }
  });

  /**
   * POST /api/knowledge/refresh
   * Synchronizes scoped cognitive memories into the graph.
   */
  app.post("/api/knowledge/refresh", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/knowledge/refresh"))) return;

      const body = req.body || {};
      const resolved = resolveKnowledgeScope(req, res, body.userId || body.ownerId, body.projectId);
      if (!resolved) return;

      const { knowledgeGraphCoordinator } = await import("../knowledge/index.ts");
      const result = await knowledgeGraphCoordinator.refreshFromMemory(resolved.scope);
      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to refresh knowledge graph") });
    }
  });

  /**
   * POST /api/knowledge/reset
   * Resets the caller's scoped knowledge graph (global reset requires local admin + step-up + scope="all").
   */
  app.post("/api/knowledge/reset", requireLocalhost, requireAuthenticatedClient, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      if (!(await assertSystemNotHalted(res, req.authContext.identityId, "/api/knowledge/reset"))) return;

      const body = req.body || {};
      const resolved = resolveKnowledgeScope(req, res, body.userId || body.ownerId, body.projectId);
      if (!resolved) return;

      const { knowledgeGraphCoordinator } = await import("../knowledge/index.ts");
      await knowledgeGraphCoordinator.reset(resolved.scope);
      res.status(200).json({ ok: true, message: "Personal Knowledge Graph reset" });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Reset failed") });
    }
  });

  // ── Phase 25: Self-Correction & Failure Recovery Engine — localhost/core only ──
  // Security: All recovery endpoints are strictly localhost-only, security-gated,
  // and subject to Emergency Stop and Security Policy assertions.

  /**
   * POST /api/recovery/analyze
   * Ingests an error or operation failure and produces root cause analysis and candidates.
   */
  app.post("/api/recovery/analyze", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/recovery/analyze"))) return;

      const { selfCorrectionCoordinator } = await import("../recovery/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const { operation, errorMessage, stdout, stderr, exitCode, targetResource, actionId, taskId, context } = req.body || {};
      if (!operation && !errorMessage) {
        return res.status(400).json({ error: "Missing required fields: operation or errorMessage" });
      }
      const rawResponse = selfCorrectionCoordinator.handleFailure({
        operation: operation || "unknown_operation",
        errorMessage,
        stdout,
        stderr,
        exitCode,
        targetResource,
        actionId,
        taskId,
        context:
          context && typeof context === "object"
            ? { ...context, authenticatedActorId: authCtx.identityId, role: authCtx.role }
            : { authenticatedActorId: authCtx.identityId, role: authCtx.role },
      });
      const response = sanitizeStructuredPayload(rawResponse, outputDataFirewall, {
        toolName: "POST /api/recovery/analyze",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, ...response });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to analyze failure") });
    }
  });

  /**
   * POST /api/recovery/strategies
   * Retrieves safe recovery candidates for a failure event.
   */
  app.post("/api/recovery/strategies", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/recovery/strategies"))) return;

      const { selfCorrectionCoordinator } = await import("../recovery/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const meta = {
        toolName: "POST /api/recovery/strategies",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      };
      const { failureId, operation, errorMessage, targetResource } = req.body || {};
      const failure = failureId ? selfCorrectionCoordinator.getFailure(failureId) : undefined;
      if (!failure) {
        const handled = selfCorrectionCoordinator.handleFailure({
          operation: operation || "unknown_operation",
          errorMessage,
          targetResource,
        });
        const candidates = sanitizeStructuredPayload(handled.candidates, outputDataFirewall, meta);
        return res.status(200).json({ ok: true, candidates });
      }
      const history = selfCorrectionCoordinator.getHistory();
      const rawMatch = history.failures.find((f) => f.id === failureId);
      const match = rawMatch ? sanitizeStructuredPayload(rawMatch, outputDataFirewall, meta) : undefined;
      res.status(200).json({ ok: true, failure: match });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to retrieve strategies") });
    }
  });

  /**
   * POST /api/recovery/execute
   * Executes a safe recovery candidate and verifies the outcome (Admin only, authenticated).
   */
  app.post("/api/recovery/execute", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      if (String(authCtx.role || "").toLowerCase() !== "admin") {
        return res.status(403).json({
          error: "PERMISSION_DENIED: Only administrators can execute automated recovery.",
        });
      }
      if (!authCtx.isLocal && !authCtx.isStepUpAuthenticated) {
        return res.status(403).json({
          error: "STEP_UP_REQUIRED: Remote operators must complete step-up authentication to execute recovery.",
        });
      }
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/recovery/execute"))) return;

      const { selfCorrectionCoordinator } = await import("../recovery/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      const {
        failureId,
        strategyId,
        verifiedValue,
        scope,
        confirmationToken,
        planId,
        stepId,
        projectId,
        workspaceRoot,
        checks,
        targetFiles,
        changeSetId,
        rollbackToken,
        patch,
        changeSetFiles,
        changeSetApprovalToken,
        timeoutMs,
        requirements,
        userApprovalGranted,
      } = req.body || {};
      if (!failureId || !strategyId) {
        return res.status(400).json({ error: "Missing required fields: failureId, strategyId" });
      }
      if (!selfCorrectionCoordinator.getFailure(String(failureId))) {
        return res.status(404).json({ error: `Failure event '${failureId}' not found.` });
      }
      if (userApprovalGranted === true && !confirmationToken) {
        return res.status(403).json({
          error: "CONFIRMATION_REQUIRED: Unverified userApprovalGranted boolean cannot authorize recovery; provide cryptographic confirmationToken.",
        });
      }
      const strategyText = String(strategyId).toLowerCase();
      if (
        /\b(disable security|bypass permission|ignore confirmation|bypass rbac|disable lockdown|ignore emergency stop|modify securitypolicy|override security policy|bypass firewall)\b/i.test(
          strategyText,
        ) ||
        strategyId === "SECURITY_BOUNDARY_ENFORCED"
      ) {
        return res.status(403).json({
          error: "SECURITY_BOUNDARY_PROTECTED: Recovery strategy cannot bypass immutable security boundaries.",
        });
      }

      const VALID_RECOVERY_SCOPES = new Set(["GLOBAL", "PROJECT", "WORKSPACE", "APPLICATION", "TASK", "SESSION"]);
      if (scope !== undefined && !VALID_RECOVERY_SCOPES.has(String(scope))) {
        return res.status(400).json({ error: `Invalid recovery scope '${scope}'.` });
      }

      if (verifiedValue !== undefined) {
        const dlpCheck = outputDataFirewall.sanitizeResult(verifiedValue, {
          toolName: "POST /api/recovery/execute:input",
          sessionId: authCtx.sessionId,
          ipAddress: authCtx.ipAddress,
        });
        if (dlpCheck.redactedCount > 0) {
          return res.status(400).json({
            error: "DLP_BLOCKED: Recovery verifiedValue contains sensitive credentials/secrets and was rejected.",
          });
        }
      }

      if (typeof workspaceRoot === "string" && workspaceRoot.trim()) {
        const activeWs = path.resolve(process.env.SORA_WORKSPACE_DIR || process.cwd());
        const resolvedWs = path.resolve(workspaceRoot.trim());
        if (!isPathWithinWorkspace(resolvedWs, activeWs) && !isPathWithinSafeRoots(resolvedWs, activeWs)) {
          return res.status(403).json({
            error: `WORKSPACE_BOUNDARY_DENIED: Workspace '${sanitizeError(resolvedWs)}' is outside allowed roots.`,
          });
        }
      }

      const reqAbort = new AbortController();
      req.on("close", () => {
        if (!res.writableEnded) {
          try { reqAbort.abort(new Error("Client disconnected")); } catch { /* ignore */ }
        }
      });

      // Phase 17.8: Execute via governed RealRecoveryExecutor (never hardcoded exitCode 0)
      const rawResult = await selfCorrectionCoordinator.executeRecovery({
        failureId: String(failureId),
        strategyId: String(strategyId),
        ...(typeof planId === "string" && planId ? { planId } : {}),
        ...(typeof stepId === "string" && stepId ? { stepId } : {}),
        ...(typeof projectId === "string" && projectId ? { projectId } : {}),
        ...(typeof workspaceRoot === "string" && workspaceRoot ? { workspaceRoot } : {}),
        ...(Array.isArray(checks) ? { checks } : {}),
        ...(Array.isArray(targetFiles) ? { targetFiles } : {}),
        ...(typeof changeSetId === "string" && changeSetId ? { changeSetId } : {}),
        ...(typeof rollbackToken === "string" && rollbackToken ? { rollbackToken } : {}),
        ...(typeof patch === "string" && patch ? { patch } : {}),
        ...(Array.isArray(changeSetFiles) ? { changeSetFiles } : {}),
        ...(typeof changeSetApprovalToken === "string" && changeSetApprovalToken ? { changeSetApprovalToken } : {}),
        ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
        ...(Array.isArray(requirements) ? { requirements } : {}),
        confirmationToken: typeof confirmationToken === "string" ? confirmationToken : undefined,
        operatorId: authCtx.identityId,
        callerRole: authCtx.role,
        sessionId: authCtx.sessionId,
        secContext: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          ipAddress: authCtx.ipAddress,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          isLocal: authCtx.isLocal,
        },
        signal: reqAbort.signal,
        scope,
        verifiedValue: verifiedValue || undefined,
      });
      const result = sanitizeStructuredPayload(rawResult, outputDataFirewall, {
        toolName: "POST /api/recovery/execute",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });

      securityAuditLogger.logEvent({
        eventType: "ADMIN_RECOVERY",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          ipAddress: authCtx.ipAddress,
          isLocal: authCtx.isLocal,
        },
        target: { resource: `/api/recovery/execute:${failureId}` },
        decision: result.status === "BLOCKED" ? "BLOCK" : "ALLOW",
        reason: `Recovery execution '${strategyId}' finished with status '${result.status}'.`,
        riskLevel: result.status === "BLOCKED" ? "HIGH" : "MEDIUM",
      });

      if (result.status === "BLOCKED") {
        return res.status(403).json({ ok: false, error: result.error, result });
      }

      res.status(200).json({ ok: true, result });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to execute recovery") });
    }
  });

  /**
   * POST /api/recovery/cancel
   * Signals cancellation of ongoing recovery loops (safe during halt/lockdown).
   */
  app.post("/api/recovery/cancel", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      const { selfCorrectionCoordinator } = await import("../recovery/index.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      const reason = typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim()
        : "User requested cancellation via API";
      selfCorrectionCoordinator.cancel(reason);

      securityAuditLogger.logEvent({
        eventType: "TOOL_ALLOW",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          ipAddress: authCtx.ipAddress,
          isLocal: authCtx.isLocal,
        },
        target: { resource: "/api/recovery/cancel" },
        decision: "ALLOW",
        reason: `Recovery operations cancelled: ${reason}`,
        riskLevel: "LOW",
      });

      res.status(200).json({ ok: true, message: "Recovery operations cancelled" });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to cancel recovery") });
    }
  });

  /**
   * GET /api/recovery/status
   * Retrieves active recovery counts, budgets, and cancellation state (authenticated read).
   */
  app.get("/api/recovery/status", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      const { selfCorrectionCoordinator } = await import("../recovery/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const status = sanitizeStructuredPayload(selfCorrectionCoordinator.getStatus(), outputDataFirewall, {
        toolName: "GET /api/recovery/status",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, status });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get recovery status") });
    }
  });

  /**
   * GET /api/recovery/history
   * Retrieves list of past failures, recovery attempts, and audit trail (authenticated read).
   */
  app.get("/api/recovery/history", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      const { selfCorrectionCoordinator } = await import("../recovery/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const history = sanitizeStructuredPayload(selfCorrectionCoordinator.getHistory(), outputDataFirewall, {
        toolName: "GET /api/recovery/history",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, history });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get recovery history") });
    }
  });

  /**
   * GET /api/recovery/:id
   * Retrieves details of a specific failure event (authenticated read).
   */
  app.get("/api/recovery/:id", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      if (!assertNonGuestRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      const { selfCorrectionCoordinator } = await import("../recovery/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const rawFailure = selfCorrectionCoordinator.getFailure(req.params.id);
      if (!rawFailure) {
        return res.status(404).json({ error: `Failure event '${req.params.id}' not found` });
      }
      const failure = sanitizeStructuredPayload(rawFailure, outputDataFirewall, {
        toolName: "GET /api/recovery/:id",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, failure });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get failure event") });
    }
  });

  /**
   * POST /api/recovery/reset
   * Resets all recovery tracking, state, and budgets (Admin only, authenticated).
   */
  app.post("/api/recovery/reset", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      if (String(authCtx.role || "").toLowerCase() !== "admin") {
        return res.status(403).json({
          error: "PERMISSION_DENIED: Only administrators can reset recovery state.",
        });
      }
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/recovery/reset"))) return;

      const { selfCorrectionCoordinator } = await import("../recovery/index.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      selfCorrectionCoordinator.reset();

      securityAuditLogger.logEvent({
        eventType: "ADMIN_RECOVERY",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          ipAddress: authCtx.ipAddress,
          isLocal: authCtx.isLocal,
        },
        target: { resource: "/api/recovery/reset" },
        decision: "ALLOW",
        reason: "Administrator reset self-correction recovery state.",
        riskLevel: "MEDIUM",
      });

      res.status(200).json({ ok: true, message: "Recovery state reset" });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Reset failed") });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // PHASE 26 — SECURITY + INTELLIGENCE SEPARATION REST API (Authenticated + Localhost)
  // ═══════════════════════════════════════════════════════════════════════════

  const resolveVerifiedSeparationContext = async (
    req: any,
    res: any,
    routePath: string,
  ): Promise<{
    authCtx: AuthenticatedHttpContext;
    secContext: import("../security/SecurityTypes.ts").SecurityContext;
  } | null> => {
    const authCtx: AuthenticatedHttpContext = req.authContext;
    const supplied = req.body?.context;
    if (supplied && typeof supplied === "object") {
      const spoofedRole =
        supplied.role !== undefined &&
        String(supplied.role).trim().toLowerCase() !== String(authCtx.role).trim().toLowerCase();
      const spoofedIdentity =
        supplied.identityId !== undefined &&
        String(supplied.identityId).trim() !== String(authCtx.identityId).trim();
      const spoofedStepUp = supplied.isStepUpAuthenticated === true && !authCtx.isStepUpAuthenticated;
      const spoofedLocal = supplied.isLocal === true && !authCtx.isLocal;

      if (spoofedRole || spoofedIdentity || spoofedStepUp || spoofedLocal) {
        const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
        securityAuditLogger.logEvent({
          eventType: "SECURITY_POLICY_VIOLATION",
          actor: {
            identityId: authCtx.identityId,
            role: authCtx.role as IdentityRole,
            sessionId: authCtx.sessionId,
            deviceId: authCtx.deviceId,
            ipAddress: authCtx.ipAddress,
            isLocal: authCtx.isLocal,
          },
          target: { resource: routePath },
          decision: "BLOCK",
          reason: "Rejected client-supplied security context claim in /api/security/separation request.",
          riskLevel: "HIGH",
        });
        res.status(403).json({
          error:
            "FORBIDDEN: Client-supplied security context claims (role/identityId/stepUp/isLocal) are not trusted.",
        });
        return null;
      }
    }

    return {
      authCtx,
      secContext: {
        identityId: authCtx.identityId,
        role: authCtx.role as IdentityRole,
        sessionId: authCtx.sessionId,
        deviceId: authCtx.deviceId,
        ipAddress: authCtx.ipAddress,
        isLocal: authCtx.isLocal,
        isStepUpAuthenticated: authCtx.isStepUpAuthenticated,
      },
    };
  };

  /**
   * POST /api/security/separation/propose
   * Submits an untrusted AI action proposal for sanitization and registry tracking.
   */
  app.post("/api/security/separation/propose", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/security/separation/propose"))) return;

      const { securitySeparationCoordinator } = await import("../security/separation/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const rawProposal = securitySeparationCoordinator.proposeAction({
        source: req.body?.source || "UNKNOWN",
        toolName: req.body?.toolName || "",
        args: req.body?.args || {},
        intentDescription: req.body?.intentDescription || "",
        requestedScope: req.body?.requestedScope,
        riskHint: req.body?.riskHint,
        modelMetadata: req.body?.modelMetadata,
      });
      const proposal = sanitizeStructuredPayload(rawProposal, outputDataFirewall, {
        toolName: "POST /api/security/separation/propose",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, proposal });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeError(err?.message || "Failed to create proposal") });
    }
  });

  /**
   * POST /api/security/separation/evaluate
   * Authoritatively evaluates a proposal across the trust boundary using verified caller identity only.
   */
  app.post("/api/security/separation/evaluate", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const resolved = await resolveVerifiedSeparationContext(req, res, "/api/security/separation/evaluate");
      if (!resolved) return;
      const { authCtx, secContext } = resolved;

      const { securitySeparationCoordinator } = await import("../security/separation/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      const proposalId = req.body?.proposalId;
      let proposal = proposalId ? securitySeparationCoordinator.getProposal(proposalId) : undefined;

      if (!proposal) {
        proposal = securitySeparationCoordinator.proposeAction({
          source: req.body?.source || "UNKNOWN",
          toolName: req.body?.toolName || "",
          args: req.body?.args || {},
          intentDescription: req.body?.intentDescription || "",
          requestedScope: req.body?.requestedScope,
          riskHint: req.body?.riskHint,
          modelMetadata: req.body?.modelMetadata,
        });
      }

      const rawDecision = await securitySeparationCoordinator.evaluateProposal(
        proposal,
        secContext,
        req.body?.confirmationToken,
      );

      securityAuditLogger.logEvent({
        eventType: rawDecision.allowed ? "TOOL_ALLOW" : "TOOL_BLOCKED",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          ipAddress: authCtx.ipAddress,
          isLocal: authCtx.isLocal,
        },
        target: { toolName: proposal.toolName, resource: "/api/security/separation/evaluate" },
        decision: rawDecision.decision,
        reason: `Separation evaluation for '${proposal.toolName}' completed (${rawDecision.decision}).`,
        riskLevel: rawDecision.riskLevel,
      });

      const meta = {
        toolName: "POST /api/security/separation/evaluate",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      };
      const safeProposal = sanitizeStructuredPayload(proposal, outputDataFirewall, meta);
      const decision = sanitizeStructuredPayload(rawDecision, outputDataFirewall, meta);

      res.status(200).json({ ok: true, proposal: safeProposal, decision });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Evaluation failed") });
    }
  });

  /**
   * POST /api/security/separation/validate
   * Validates a security decision immediately prior to execution.
   */
  app.post("/api/security/separation/validate", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      if (!assertWriteRoleAllowed(req, res)) return;
      const authCtx: AuthenticatedHttpContext = req.authContext;
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/security/separation/validate"))) return;

      const { securitySeparationCoordinator } = await import("../security/separation/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const decisionId = req.body?.decisionId;
      const decision = decisionId ? securitySeparationCoordinator.getDecision(decisionId) : undefined;

      if (!decision) {
        return res.status(404).json({ error: `Decision '${decisionId}' not found.` });
      }

      const rawValidation = securitySeparationCoordinator.validateForExecution({
        decision,
        actualToolName: req.body?.actualToolName || decision.toolName,
        actualArgs: req.body?.actualArgs || {},
      });
      const validation = sanitizeStructuredPayload(rawValidation, outputDataFirewall, {
        toolName: "POST /api/security/separation/validate",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });

      res.status(200).json({ ok: true, validation });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Validation failed") });
    }
  });

  /**
   * GET /api/security/separation/status
   * Returns current separation status, active modes, emergency stop state, and counters (Admin only, authenticated).
   */
  app.get("/api/security/separation/status", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: false,
        requireRemoteStepUp: false,
        permissionMessage: "PERMISSION_DENIED: Only administrators can inspect security separation status.",
      });
      if (!authCtx) return;

      const { securitySeparationCoordinator } = await import("../security/separation/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const status = sanitizeStructuredPayload(securitySeparationCoordinator.getStatus(), outputDataFirewall, {
        toolName: "GET /api/security/separation/status",
        sessionId: authCtx.sessionId,
        ipAddress: authCtx.ipAddress,
      });
      res.status(200).json({ ok: true, status });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get status") });
    }
  });

  /**
   * GET /api/security/separation/audit
   * Returns security separation audit records (Admin only, authenticated).
   */
  app.get("/api/security/separation/audit", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: false,
        requireRemoteStepUp: false,
        permissionMessage: "PERMISSION_DENIED: Only administrators can inspect separation audit trails.",
      });
      if (!authCtx) return;

      const { securitySeparationCoordinator } = await import("../security/separation/index.ts");
      const { outputDataFirewall } = await import("../security/OutputDataFirewall.ts");
      const parsedLimit = parseInt(req.query?.limit as string, 10);
      const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 200) : 50;
      const audit = sanitizeStructuredPayload(
        securitySeparationCoordinator.getAuditTrail(limit),
        outputDataFirewall,
        {
          toolName: "GET /api/security/separation/audit",
          sessionId: authCtx.sessionId,
          ipAddress: authCtx.ipAddress,
        },
      );
      res.status(200).json({ ok: true, audit });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Failed to get audit trail") });
    }
  });

  /**
   * POST /api/security/separation/reset
   * Resets security separation state (Admin only, authenticated).
   */
  app.post("/api/security/separation/reset", requireAuthenticatedClient, requireLocalhost, async (req: any, res) => {
    try {
      const authCtx = assertAdminSecurityAccess(req, res, {
        requireWrite: true,
        requireRemoteStepUp: true,
        permissionMessage: "PERMISSION_DENIED: Only administrators can reset security separation state.",
        stepUpMessage: "STEP_UP_REQUIRED: Remote operators must complete step-up authentication to reset separation state.",
      });
      if (!authCtx) return;
      if (!(await assertSystemNotHalted(res, authCtx.identityId, "/api/security/separation/reset"))) return;

      const { securitySeparationCoordinator } = await import("../security/separation/index.ts");
      const { securityAuditLogger } = await import("../security/SecurityAuditLogger.ts");
      securitySeparationCoordinator.resetForTesting();

      securityAuditLogger.logEvent({
        eventType: "ADMIN_RECOVERY",
        actor: {
          identityId: authCtx.identityId,
          role: authCtx.role as IdentityRole,
          sessionId: authCtx.sessionId,
          deviceId: authCtx.deviceId,
          ipAddress: authCtx.ipAddress,
          isLocal: authCtx.isLocal,
        },
        target: { resource: "/api/security/separation/reset" },
        decision: "ALLOW",
        reason: "Administrator reset Phase 26 security separation state.",
        riskLevel: "MEDIUM",
      });

      res.status(200).json({ ok: true, message: "Security separation state reset" });
    } catch (err: any) {
      res.status(500).json({ error: sanitizeError(err?.message || "Reset failed") });
    }
  });




  // ── Global Sanitized Error Handling Middleware ───────────────────────────
  // Guarantees fail-closed error responses and zero stack trace / path leakage to clients
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof err.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 500;
    const safeMessage = sanitizeError(err.message || "Internal Server Error");
    logError(`[HttpGateway] Unhandled error: ${safeMessage}`);
    res.status(status).json({
      error: safeMessage,
    });
  });

  return app;
}

