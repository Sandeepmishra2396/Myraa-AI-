/**
 * MYRAA — PermissionManager
 *
 * Centralises all security concerns:
 *   • requireLocalhost  — middleware that blocks non-loopback callers
 *   • sanitizeError     — strips API keys from log/error strings
 *   • isRestrictedHost  — classifies IPs/hostnames as private/restricted
 *   • isSsrfSafeUrl     — async SSRF check (DNS-resolves the target host)
 *   • safeSsrfFetch     — fetch wrapper that validates every redirect hop
 *
 * Nothing in this file reads from disk or spawns processes; it is purely
 * stateless so it can be imported early and re-used from multiple modules.
 */

// ---------------------------------------------------------------------------
// Security: Localhost-only guard for sensitive endpoints.
// ---------------------------------------------------------------------------
export function requireLocalhost(req: any, res: any, next: () => void): void {
  const isLoopback = (ip: string): boolean => {
    if (!ip || typeof ip !== "string") return false;
    const clean = ip.trim().toLowerCase();
    return (
      clean === "127.0.0.1" ||
      clean === "::1" ||
      clean === "::ffff:127.0.0.1" ||
      clean === "localhost"
    );
  };

  // 1. The physical connection socket MUST be loopback
  const socketIp = req.socket?.remoteAddress || req.connection?.remoteAddress || req.ip || "";
  if (!isLoopback(socketIp)) {
    res.status(403).json({
      error: "Forbidden: This endpoint is only accessible from localhost.",
    });
    return;
  }

  // 2. If X-Forwarded-For is present (e.g. from local reverse proxy), all forwarded hops must also be loopback
  const forwardedHeader = req.headers?.["x-forwarded-for"];
  if (forwardedHeader) {
    const forwardedIps = String(forwardedHeader)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const hasExternalHop = forwardedIps.some((fIp) => !isLoopback(fIp));
    if (hasExternalHop) {
      res.status(403).json({
        error: "Forbidden: Proxied request originates from a non-localhost client.",
      });
      return;
    }
  }

  next();
}

// ---------------------------------------------------------------------------
// Security: Sanitizer to prevent secrets, tokens, internal filesystem paths,
// and stack traces from leaking into HTTP error responses or logs (SEC-15 Remediation).
// ---------------------------------------------------------------------------
export function sanitizeError(msg: unknown): string {
  if (msg === null || msg === undefined) return "";
  let str: string;
  if (msg instanceof Error) {
    str = msg.message || String(msg);
  } else if (typeof msg === "object") {
    try {
      str = JSON.stringify(msg);
    } catch {
      str = String(msg);
    }
  } else {
    str = String(msg);
  }

  // 1. Strip stack traces (e.g. "\n    at ...")
  str = str.replace(/(?:\r?\n|\r)\s+at\s+.*$/gm, "");
  str = str.replace(/^Error:\s*/, "");

  // 2. Strip sensitive credentials, keys, and tokens
  // Google / Gemini API keys & tokens
  str = str.replace(/AIza[0-9A-Za-z\-_]{16,}/g, "AIza...[REDACTED]");
  str = str.replace(/AQ\.[0-9A-Za-z\-_.]{10,}/g, "AQ...[REDACTED]");
  str = str.replace(/ya29\.[0-9A-Za-z\-_.]{10,}/g, "ya29...[REDACTED]");
  str = str.replace(/auth_tokens\/[0-9A-Za-z\-_.]{10,}/g, "auth_tokens/...[REDACTED]");

  // Myraa / Sora auth tokens & refresh tokens
  str = str.replace(/(?:myraa|sora)_(?:at|rf|dev)_[0-9A-Za-z\-_.]+/gi, "[AUTH_TOKEN_REDACTED]");
  str = str.replace(/(?:sora|myraa)_[0-9A-Za-z\-_.]+/gi, "myraa_...[REDACTED]");

  // Bearer tokens & JWTs
  str = str.replace(/Bearer\s+[A-Za-z0-9_\-\.]+/gi, "Bearer [REDACTED]");
  str = str.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g, "eyJ...[REDACTED]");

  // OpenAI / Third-party keys
  str = str.replace(/sk-[A-Za-z0-9_-]{20,}/g, "sk-...[REDACTED]");

  // PEM Private keys
  str = str.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[PRIVATE_KEY_REDACTED]");

  // Sensitive environment variable assignments
  str = str.replace(
    /(?:GEMINI_API_KEY|MYRAA_SECURITY_SECRET|SORA_REMOTE_SECRET|MYRAA_MASTER_KEY|AUTH_SECRET|COOKIE_SECRET)\s*[:=]\s*[^\s\r\n]+/gi,
    "[ENV_KEY_REDACTED]"
  );

  // Sensitive URL parameters
  str = str.replace(
    /([?&])(key|token|secret|apiKey|api_key|password|passcode|code|pairingCode|auth)=([^&\s]+)/gi,
    "$1$2=[REDACTED]"
  );

  // Key-value credentials in JSON or log output
  str = str.replace(
    /(password|passwd|passcode|secret|token|checkpointId|apiKey|api_key|authorization|credential)["']?\s*[:=]\s*["']?(?!\[REDACTED\]|\[AUTH_TOKEN_REDACTED\]|AIza\.\.\.\[REDACTED\])([^"',\s}]+)/gi,
    "$1: [REDACTED]"
  );

  // Cookies
  str = str.replace(/(?:cookie|set-cookie)\s*:\s*[^;\r\n]+/gi, "cookie: [REDACTED]");

  // 3. Strip internal filesystem paths
  // Windows absolute paths (e.g. C:\Users\..., D:\SORA AI\...)
  str = str.replace(/[A-Za-z]:\\[^:\s"'<>\n\r\t]+/g, "[PATH_REDACTED]");
  str = str.replace(/[A-Za-z]:\/[^:\s"'<>\n\r\t]+/g, "[PATH_REDACTED]");

  // Unix absolute paths (e.g. /home/..., /var/..., /etc/..., /Users/...)
  str = str.replace(/(?:\/[a-zA-Z0-9_\-\.]+){2,}/g, (match) => {
    if (match.startsWith("/api/") || match.startsWith("/live")) return match;
    return "[PATH_REDACTED]";
  });

  // Node runtime internal paths
  str = str.replace(/node:(?:internal\/)?[a-z_]+/g, "[INTERNAL_RUNTIME]");

  return str.trim();
}

// ---------------------------------------------------------------------------
// Security: Comprehensive SSRF Defence (Centralized via NetworkSecurityManager)
// ---------------------------------------------------------------------------
import { networkSecurityManager } from "./NetworkSecurityManager.ts";

export function isRestrictedHost(host: string): boolean {
  return networkSecurityManager.isRestrictedHost(host);
}

export async function isSsrfSafeUrl(
  urlStr: string,
  options: { skipDnsResolution?: boolean } = {},
): Promise<{ safe: boolean; reason?: string }> {
  return networkSecurityManager.isSsrfSafeUrl(urlStr, options);
}

/**
 * Safe fetch that validates each hop against SSRF before following redirects.
 * Delegates to centralized NetworkSecurityManager.
 */
export async function safeSsrfFetch(
  url: string,
  options: RequestInit = {},
  maxRedirects = 3,
): Promise<Response> {
  const guarded = await networkSecurityManager.fetchGuarded(url, {
    ...options,
    maxRedirects,
  });
  const buf = await guarded.arrayBuffer();
  return new Response(buf, {
    status: guarded.status,
    statusText: guarded.statusText,
    headers: guarded.headers,
  });
}

// ---------------------------------------------------------------------------
// Security: Workspace Traversal & File Boundary Guards
// Prevents directory traversal (../), path escapes, and symlink hijacking.
// ---------------------------------------------------------------------------
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { dataFile, getPersistentServerSecret } from "../server_paths.ts";
import { atomicWriteTextSync } from "./EncryptedJsonStore.ts";

export type LocationGrantType = "folder" | "file";
export type LocationGrantAccess = "read";

export interface LocationGrant {
  id: string;
  path: string;
  canonicalPath: string;
  type: LocationGrantType;
  access: LocationGrantAccess;
  grantedAt: string;
  grantedBy: string;
  label?: string;
}

export type PathDenialCode =
  | "EMPTY_PATH"
  | "PATH_ESCAPE_BLOCKED"
  | "UNC_PATH_BLOCKED"
  | "PROTECTED_SYSTEM_LOCATION"
  | "PROTECTED_SECRET_PATH"
  | "DRIVE_ROOT_BLOCKED"
  | "LOCATION_NOT_AUTHORIZED"
  | "READ_ONLY_GRANT"
  | "INVALID_GRANT_TYPE"
  | "VALIDATION_FAILED";

export interface PathSafetyDetail {
  code: PathDenialCode;
  message: string;
}

function normalizeForCompare(p: string): string {
  const cleaned = path.resolve(p).replace(/[\\/]+$/, "");
  const withDriveSlash =
    process.platform === "win32" && /^[a-zA-Z]:$/.test(cleaned) ? `${cleaned}\\` : cleaned;
  return process.platform === "win32" ? withDriveSlash.toLowerCase() : withDriveSlash;
}

/**
 * Boundary-aware path containment check using path.relative (never string-prefix startsWith).
 */
export function isSameOrDescendantPath(candidatePath: string, rootPath: string): boolean {
  try {
    const normRoot = normalizeForCompare(rootPath);
    const normCand = normalizeForCompare(candidatePath);
    const rel = path.relative(normRoot, normCand);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

/**
 * Checks whether targetPath is strictly inside or equal to workspaceRoot.
 * Handles Windows case-insensitivity and resolves real paths if present.
 */
export function isPathWithinWorkspace(
  targetPath: string,
  workspaceRoot: string,
): boolean {
  try {
    const resolvedRoot = path.resolve(workspaceRoot);
    const resolvedTarget = path.resolve(resolvedRoot, targetPath);

    if (!isSameOrDescendantPath(resolvedTarget, resolvedRoot)) {
      return false;
    }

    // Check deepest realpath to prevent symlink/junction escaping even for non-existent child targets
    const realRoot = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
    const realTarget = resolveDeepestRealPath(resolvedTarget) || resolvedTarget;
    if (!isSameOrDescendantPath(realTarget, realRoot)) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

const DYNAMIC_SAFE_ROOTS: Set<string> = new Set();

/**
 * Dynamically register an authorized project or workspace directory.
 */
export function registerSafeRoot(rootPath: string): void {
  try {
    const resolved = path.resolve(rootPath);
    // Avoid case-duplicate entries on Windows
    for (const existing of DYNAMIC_SAFE_ROOTS) {
      if (existing.toLowerCase() === resolved.toLowerCase()) {
        return;
      }
    }
    DYNAMIC_SAFE_ROOTS.add(resolved);
  } catch {}
}

/**
 * Remove an authorized workspace directory from the dynamic registry.
 */
export function unregisterSafeRoot(rootPath: string): void {
  try {
    const target = path.resolve(rootPath).toLowerCase();
    for (const r of DYNAMIC_SAFE_ROOTS) {
      if (r.toLowerCase() === target) {
        DYNAMIC_SAFE_ROOTS.delete(r);
      }
    }
  } catch {}
}

/**
 * Clear all dynamically registered safe roots (useful for test isolation).
 */
export function clearDynamicSafeRoots(): void {
  DYNAMIC_SAFE_ROOTS.clear();
}

/**
 * Returns the authoritative list of approved filesystem roots.
 */
export function getSafeRoots(workspaceRoot: string = process.cwd()): string[] {
  const roots: string[] = [path.resolve(workspaceRoot)];
  const home = process.env.USERPROFILE || process.env.HOME;
  if (home) {
    roots.push(path.resolve(home, "Desktop"));
    roots.push(path.resolve(home, "Documents"));
    roots.push(path.resolve(home, "Downloads"));
  }
  const dailyCoding = path.resolve("D:/Daily New Coding Game");
  if (fs.existsSync(dailyCoding)) {
    roots.push(dailyCoding);
  }
  for (const extra of DYNAMIC_SAFE_ROOTS) {
    roots.push(extra);
  }
  return roots;
}

// ---------------------------------------------------------------------------
// Persistent Explicit User-Approved Location Grants (Folder & Individual File)
// ---------------------------------------------------------------------------
let _customLocationGrantStorePath: string | null = null;

export function setLocationGrantStorePathForTesting(customPath: string | null): void {
  _customLocationGrantStorePath = customPath ? path.resolve(customPath) : null;
}

export function getLocationGrantStorePath(): string {
  return _customLocationGrantStorePath || dataFile("location_grants.json");
}

function signGrantsPayload(grants: LocationGrant[]): string {
  const secret = getPersistentServerSecret();
  return crypto
    .createHmac("sha256", secret)
    .update(JSON.stringify(grants))
    .digest("hex");
}

function loadLocationGrantsFromDisk(): LocationGrant[] {
  const storePath = getLocationGrantStorePath();
  try {
    if (!fs.existsSync(storePath)) return [];
    const raw = fs.readFileSync(storePath, "utf-8");
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.grants)) {
      return [];
    }
    const grants = (parsed.grants as LocationGrant[]).filter(
      (g) =>
        g &&
        typeof g.id === "string" &&
        typeof g.canonicalPath === "string" &&
        (g.type === "folder" || g.type === "file") &&
        g.access === "read",
    );
    if (typeof parsed.hmac === "string" && parsed.hmac.length > 0) {
      const expected = signGrantsPayload(grants);
      const a = Buffer.from(parsed.hmac, "utf8");
      const b = Buffer.from(expected, "utf8");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        // Tampered grant store fails closed
        return [];
      }
    }
    return grants;
  } catch {
    return [];
  }
}

function saveLocationGrantsToDisk(grants: LocationGrant[]): void {
  const storePath = getLocationGrantStorePath();
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const payload = {
    version: 1,
    grants,
    hmac: signGrantsPayload(grants),
  };
  atomicWriteTextSync(storePath, JSON.stringify(payload, null, 2));
}

export function listLocationGrants(): LocationGrant[] {
  return loadLocationGrantsFromDisk();
}

export function clearLocationGrantsForTesting(): void {
  const storePath = getLocationGrantStorePath();
  try {
    if (fs.existsSync(storePath)) {
      fs.unlinkSync(storePath);
    }
  } catch {}
}

export function validateLocationGrantCandidate(
  targetPath: string,
  expectedType?: LocationGrantType,
): {
  valid: boolean;
  code?: PathDenialCode;
  reason?: string;
  canonicalPath?: string;
  detectedType?: LocationGrantType;
} {
  const raw = String(targetPath || "").trim();
  if (!raw) {
    return { valid: false, code: "EMPTY_PATH", reason: "Empty path is not permitted." };
  }
  const detail = explainPathSafetyDenialDetailed(raw, { allowDriveRoot: false });
  if (detail) {
    return { valid: false, code: detail.code, reason: detail.message };
  }
  const normalizedAlias = normalizeDriveRootAlias(raw);
  if (normalizedAlias) {
    return {
      valid: false,
      code: "DRIVE_ROOT_BLOCKED",
      reason: `Drive root '${normalizedAlias}' cannot be added as an unrestricted location grant; authorize a specific folder or file instead.`,
    };
  }
  const logical = path.resolve(raw);
  const real = resolveDeepestRealPath(logical);
  if (!real) {
    return {
      valid: false,
      code: "VALIDATION_FAILED",
      reason: `Cannot resolve canonical path for '${raw}'.`,
    };
  }
  const realDetail = explainPathSafetyDenialDetailed(real, { allowDriveRoot: false });
  if (realDetail) {
    return { valid: false, code: realDetail.code, reason: realDetail.message };
  }
  let detectedType: LocationGrantType = expectedType || "folder";
  try {
    if (fs.existsSync(real)) {
      const st = fs.statSync(real);
      const actualType: LocationGrantType = st.isDirectory() ? "folder" : "file";
      if (expectedType && expectedType !== actualType) {
        return {
          valid: false,
          code: "INVALID_GRANT_TYPE",
          reason: `Requested grant type '${expectedType}' does not match filesystem entry type '${actualType}'.`,
        };
      }
      detectedType = actualType;
    }
  } catch {
    return {
      valid: false,
      code: "VALIDATION_FAILED",
      reason: `Unable to inspect '${raw}' on disk.`,
    };
  }
  return {
    valid: true,
    canonicalPath: real,
    detectedType,
  };
}

export function grantLocationAccess(
  targetPath: string,
  options: { type?: LocationGrantType; grantedBy?: string; label?: string } = {},
): {
  granted: boolean;
  alreadyExisted?: boolean;
  grant?: LocationGrant;
  code?: PathDenialCode;
  reason?: string;
} {
  const check = validateLocationGrantCandidate(targetPath, options.type);
  if (!check.valid || !check.canonicalPath || !check.detectedType) {
    return {
      granted: false,
      code: check.code || "VALIDATION_FAILED",
      reason: check.reason || "Invalid location grant target.",
    };
  }

  const grants = loadLocationGrantsFromDisk();
  const normCandidate = normalizeForCompare(check.canonicalPath);
  const existing = grants.find(
    (g) => normalizeForCompare(g.canonicalPath) === normCandidate && g.type === check.detectedType,
  );
  if (existing) {
    return { granted: true, alreadyExisted: true, grant: existing };
  }

  const grant: LocationGrant = {
    id: `grant_${crypto.randomUUID()}`,
    path: path.resolve(String(targetPath).trim()),
    canonicalPath: check.canonicalPath,
    type: check.detectedType,
    access: "read",
    grantedAt: new Date().toISOString(),
    grantedBy: options.grantedBy || "local_operator",
    label: options.label || path.basename(check.canonicalPath) || check.canonicalPath,
  };
  grants.push(grant);
  saveLocationGrantsToDisk(grants);
  return { granted: true, alreadyExisted: false, grant };
}

export function revokeLocationAccess(idOrPath: string): {
  revoked: boolean;
  grant?: LocationGrant;
} {
  const clean = String(idOrPath || "").trim();
  if (!clean) return { revoked: false };

  const grants = loadLocationGrantsFromDisk();
  let removed: LocationGrant | undefined;
  let normTarget: string | null = null;
  try {
    normTarget = normalizeForCompare(resolveDeepestRealPath(path.resolve(clean)) || path.resolve(clean));
  } catch {
    normTarget = null;
  }

  const remaining = grants.filter((g) => {
    const idMatch = g.id === clean;
    const pathMatch =
      normTarget !== null &&
      (normalizeForCompare(g.canonicalPath) === normTarget ||
        normalizeForCompare(g.path) === normTarget);
    if ((idMatch || pathMatch) && !removed) {
      removed = g;
      return false;
    }
    return true;
  });

  if (!removed) {
    return { revoked: false };
  }
  saveLocationGrantsToDisk(remaining);
  return { revoked: true, grant: removed };
}

export function isPathAuthorizedByGrant(
  targetPath: string,
  options: { access?: "read" | "write" } = {},
): boolean {
  try {
    const requestedAccess = options.access || "read";
    // Read-only location grants NEVER silently authorize write/delete operations
    if (requestedAccess !== "read") {
      return false;
    }

    const raw = String(targetPath || "").trim();
    if (!raw) return false;
    if (explainPathSafetyDenialDetailed(raw, { allowDriveRoot: false }) !== null) {
      return false;
    }

    const logical = path.resolve(raw);
    const real = resolveDeepestRealPath(logical);
    if (!real) return false;
    if (explainPathSafetyDenialDetailed(real, { allowDriveRoot: false }) !== null) {
      return false;
    }

    const grants = loadLocationGrantsFromDisk();
    for (const g of grants) {
      const grantReal = resolveDeepestRealPath(g.canonicalPath) || path.resolve(g.canonicalPath);
      if (g.type === "file") {
        if (
          normalizeForCompare(logical) === normalizeForCompare(grantReal) &&
          normalizeForCompare(real) === normalizeForCompare(grantReal)
        ) {
          return true;
        }
      } else if (g.type === "folder") {
        if (isSameOrDescendantPath(logical, grantReal) && isSameOrDescendantPath(real, grantReal)) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Checks whether targetPath is within safe roots on the machine (workspace, user home folders,
 * dynamic safe roots, or persisted user-approved location grants) while strictly disallowing
 * directory traversal (..), UNC network shares, drive roots, symlink/junction escapes, and protected system/secret paths.
 */
export function isPathWithinSafeRoots(
  targetPath: string,
  workspaceRoot: string = process.cwd(),
  options: { includeReadGrants?: boolean } = {},
): boolean {
  try {
    const raw = String(targetPath || "").trim();
    if (!raw) return false;

    const hardDenial = explainPathSafetyDenialDetailed(raw, { allowDriveRoot: false });
    if (hardDenial !== null) {
      return false;
    }

    const resolved = path.resolve(raw);
    const realResolved = resolveDeepestRealPath(resolved) || resolved;

    const safeRoots = getSafeRoots(workspaceRoot);
    for (const root of safeRoots) {
      const resolvedRoot = path.resolve(root);
      const realRoot = fs.existsSync(resolvedRoot)
        ? fs.realpathSync(resolvedRoot)
        : resolvedRoot;
      if (
        isSameOrDescendantPath(resolved, resolvedRoot) &&
        isSameOrDescendantPath(realResolved, realRoot)
      ) {
        return true;
      }
    }

    if (options.includeReadGrants !== false && isPathAuthorizedByGrant(raw, { access: "read" })) {
      return true;
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Normalizes Windows drive-root aliases (e.g. "C:", "C:\\\\", "d drive", "drive D",
 * "local disk (C:)", "c drive root") to canonical "X:\\" or returns null.
 */
export function normalizeDriveRootAlias(rawInput: string): string | null {
  const s = String(rawInput || "").trim();
  if (!s) return null;
  const direct = s.match(/^([a-zA-Z]):[\\/]*$/);
  if (direct) {
    return `${direct[1].toUpperCase()}:\\`;
  }
  const phrase = s.match(
    /^(?:root\s+of\s+)?(?:local\s+disk\s*\(?\s*([a-zA-Z]):?\s*\)?|drive\s+([a-zA-Z])|([a-zA-Z]):?\s*drive(?:\s+root)?)$/i,
  );
  if (phrase) {
    const letter = (phrase[1] || phrase[2] || phrase[3]).toUpperCase();
    return `${letter}:\\`;
  }
  if (/^(?:file\s*explorer|file\s*manager|filemanager|this\s*pc|my\s*computer)$/i.test(s)) {
    const sysDrive = (process.env.SystemDrive || "C:").slice(0, 1).toUpperCase();
    return `${sysDrive}:\\`;
  }
  return null;
}

function isProtectedTargetCandidate(candidatePath: string): { safe: boolean; category?: "system" | "secret" } {
  const lower = candidatePath.toLowerCase();
  const sysRoot = (process.env.SystemRoot || process.env.WINDIR || "C:\\Windows")
    .toLowerCase()
    .replace(/[\\/]+$/, "");
  if (lower === sysRoot || lower.startsWith(sysRoot + path.sep)) {
    return { safe: false, category: "system" };
  }

  const protectedSystemPatterns = [
    /^[a-z]:[\\/]windows(?:$|[\\/])/i,
    /^[a-z]:[\\/]program files(?: \(x86\))?(?:$|[\\/])/i,
    /[\\/](?:windows[\\/])?(?:system32|syswow64)(?:$|[\\/])/i,
    /[\\/]system volume information(?:$|[\\/])/i,
    /[\\/]\$recycle\.bin(?:$|[\\/])/i,
  ];
  for (const pat of protectedSystemPatterns) {
    if (pat.test(lower)) return { safe: false, category: "system" };
  }

  const protectedSecretPatterns = [
    /\.env(?:\..+)?$/i,
    /secrets?\.json$/i,
    /credentials?\.json$/i,
    /[\\/]id_(?:rsa|ed25519|ecdsa|dsa)(?:$|\.)/i,
    /[\\/]known_hosts(?:$|\.)/i,
    /[\\/]authorized_keys(?:$|\.)/i,
    /[\\/]\.ssh(?:$|[\\/])/i,
    /[\\/]\.aws(?:$|[\\/])/i,
    /[\\/]\.azure(?:$|[\\/])/i,
    /[\\/]\.config[\\/]gcloud(?:$|[\\/])/i,
    /[\\/]\.gnupg(?:$|[\\/])/i,
    /google[\\/]chrome[\\/]user data/i,
    /mozilla[\\/]firefox/i,
    /[\\/]sam$/i,
    /[\\/]ntds\.dit$/i,
  ];
  for (const pat of protectedSecretPatterns) {
    if (pat.test(lower)) return { safe: false, category: "secret" };
  }

  return { safe: true };
}

function resolveDeepestRealPath(candidate: string): string | null {
  try {
    let cur = path.resolve(candidate);
    const suffixParts: string[] = [];
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return null;
      }
      suffixParts.unshift(path.basename(cur));
      cur = parent;
    }
    const realBase = fs.realpathSync(cur);
    return suffixParts.length > 0 ? path.join(realBase, ...suffixParts) : realBase;
  } catch {
    return null;
  }
}

export function explainPathSafetyDenialDetailed(
  targetPath: string,
  options: { allowDriveRoot?: boolean; workspaceRoot?: string; checkSafeRoots?: boolean } = {},
): PathSafetyDetail | null {
  try {
    const raw = String(targetPath || "").trim();
    if (!raw) {
      return { code: "EMPTY_PATH", message: "Empty path is not permitted." };
    }
    if (raw.includes("..") || raw.includes("../") || raw.includes("..\\") || raw.includes("...")) {
      return { code: "PATH_ESCAPE_BLOCKED", message: "Directory traversal (..) or junction escape blocked." };
    }
    if (raw.startsWith("\\\\") || raw.startsWith("//")) {
      return { code: "UNC_PATH_BLOCKED", message: "UNC and network locations are prohibited." };
    }
    const driveRoot = normalizeDriveRootAlias(raw);
    if (driveRoot) {
      return options.allowDriveRoot
        ? null
        : {
            code: "DRIVE_ROOT_BLOCKED",
            message: `Direct drive root modification or execution on '${driveRoot}' is prohibited; specify a subfolder or file path.`,
          };
    }
    const resolved = path.resolve(raw);
    if (process.platform === "win32" && /^[a-zA-Z]:\\?$/.test(resolved)) {
      return options.allowDriveRoot
        ? null
        : {
            code: "DRIVE_ROOT_BLOCKED",
            message: `Direct drive root modification or execution on '${resolved}' is prohibited; specify a subfolder or file path.`,
          };
    }
    const check1 = isProtectedTargetCandidate(resolved);
    if (!check1.safe) {
      return check1.category === "system"
        ? {
            code: "PROTECTED_SYSTEM_LOCATION",
            message: `Protected system location: Path '${raw}' targets a protected Windows system folder.`,
          }
        : {
            code: "PROTECTED_SECRET_PATH",
            message: `Protected credential/secret path: Path '${raw}' targets a protected secret or credential path.`,
          };
    }
    const realResolved = resolveDeepestRealPath(resolved);
    if (realResolved) {
      if (process.platform === "win32" && /^[a-zA-Z]:\\?$/.test(realResolved)) {
        return options.allowDriveRoot
          ? null
          : {
              code: "DRIVE_ROOT_BLOCKED",
              message: `Direct drive root modification or execution on '${realResolved}' is prohibited.`,
            };
      }
      const check2 = isProtectedTargetCandidate(realResolved);
      if (!check2.safe) {
        return check2.category === "system"
          ? {
              code: "PROTECTED_SYSTEM_LOCATION",
              message: `Protected system location: Canonical target of '${raw}' resolves inside a protected Windows system folder.`,
            }
          : {
              code: "PROTECTED_SECRET_PATH",
              message: `Protected credential/secret path: Canonical target of '${raw}' resolves to a protected secret or credential path.`,
            };
      }
    }

    if (options.checkSafeRoots) {
      const wsRoot = options.workspaceRoot || process.cwd();
      const safeRoots = getSafeRoots(wsRoot);
      const grants = loadLocationGrantsFromDisk();
      const realTarget = realResolved || resolved;

      let logicalInsideAny = false;
      let realInsideAny = false;

      for (const root of safeRoots) {
        const resolvedRoot = path.resolve(root);
        const realRoot = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
        if (isSameOrDescendantPath(resolved, resolvedRoot)) {
          logicalInsideAny = true;
          if (isSameOrDescendantPath(realTarget, realRoot)) {
            realInsideAny = true;
            break;
          }
        }
      }

      if (!realInsideAny) {
        for (const g of grants) {
          const grantReal = resolveDeepestRealPath(g.canonicalPath) || path.resolve(g.canonicalPath);
          const logicalMatch =
            g.type === "file"
              ? normalizeForCompare(resolved) === normalizeForCompare(grantReal)
              : isSameOrDescendantPath(resolved, grantReal);
          if (logicalMatch) {
            logicalInsideAny = true;
            const realMatch =
              g.type === "file"
                ? normalizeForCompare(realTarget) === normalizeForCompare(grantReal)
                : isSameOrDescendantPath(realTarget, grantReal);
            if (realMatch) {
              realInsideAny = true;
              break;
            }
          }
        }
      }

      if (logicalInsideAny && !realInsideAny) {
        return {
          code: "PATH_ESCAPE_BLOCKED",
          message: `Directory traversal or junction escape blocked: '${raw}' resolves outside authorized location.`,
        };
      }
      if (!realInsideAny) {
        return {
          code: "LOCATION_NOT_AUTHORIZED",
          message: `Location not yet authorized: '${raw}' requires an explicit access grant.`,
        };
      }
    }

    return null;
  } catch {
    return { code: "VALIDATION_FAILED", message: "Path validation failed." };
  }
}

export function explainPathSafetyDenial(
  targetPath: string,
  options: { allowDriveRoot?: boolean } = {},
): string | null {
  return explainPathSafetyDenialDetailed(targetPath, options)?.message ?? null;
}

/**
 * Validates whether a filesystem path is safe to access when Desktop Control
 * has been explicitly unlocked by the local operator via passcode.
 *
 * Allows access across local drives and user folders while strictly blocking:
 *   - Directory traversal sequences (.., ...)
 *   - UNC / network paths (\\server\share, //host/path)
 *   - Protected Windows OS directories (Windows, System32, Program Files, etc.)
 *   - Protected credential/secret files (.env, .ssh, id_rsa, secrets.json, etc.)
 *   - Symlink / junction escapes into protected paths
 *   - Direct drive roots (C:\, D:\) unless explicitly permitted via allowDriveRoot
 *     for read-only/navigation tools (openFolder, listFiles, searchFiles, openInVsCode).
 */
export function isPathSafeForUnlockedDesktop(
  targetPath: string,
  options: { allowDriveRoot?: boolean } = {},
): boolean {
  return explainPathSafetyDenial(targetPath, options) === null;
}

/**
 * Asserts that targetPath is within workspaceRoot, throwing an error if not.
 * Returns the sanitized, resolved absolute path.
 */
export function assertWithinWorkspace(
  targetPath: string,
  workspaceRoot: string,
): string {
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedTarget = path.resolve(resolvedRoot, targetPath);

  if (!isPathWithinWorkspace(targetPath, workspaceRoot)) {
    throw new Error(
      `Access denied: Path '${sanitizeError(targetPath)}' is outside active workspace boundary.`,
    );
  }

  return resolvedTarget;
}

