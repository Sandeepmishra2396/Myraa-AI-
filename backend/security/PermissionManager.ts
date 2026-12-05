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

    // Normalize for OS comparison
    const normRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
    const normTarget = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;

    const rel = path.relative(normRoot, normTarget);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return false;
    }

    // If target exists on disk, also check its realpath to prevent symlink escaping
    if (fs.existsSync(resolvedTarget)) {
      const realRoot = fs.realpathSync(resolvedRoot);
      const realTarget = fs.realpathSync(resolvedTarget);
      const normRealRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
      const normRealTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
      const realRel = path.relative(normRealRoot, normRealTarget);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        return false;
      }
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

/**
 * Checks whether targetPath is within safe roots on the machine (workspace, user home folders, or valid Windows drives)
 * while strictly disallowing directory traversal (..), UNC network shares, drive roots, and protected system paths.
 */
export function isPathWithinSafeRoots(
  targetPath: string,
  workspaceRoot: string = process.cwd(),
): boolean {
  try {
    const raw = String(targetPath || "").trim();

    // 1. Block directory traversal
    if (raw.includes("..") || raw.includes("../") || raw.includes("..\\")) {
      return false;
    }

    // 2. Block UNC / Network paths (e.g. \\attacker\share, //server/share)
    if (raw.startsWith("\\\\") || raw.startsWith("//")) {
      return false;
    }

    // 3. Block raw drive roots (e.g. "C:\", "D:\", "C:", "D:", "c drive", "d drive")
    if (
      /^[a-zA-Z]:[\\/]?$/.test(raw) ||
      /^[a-zA-Z]\s*(drive|:)?$/i.test(raw)
    ) {
      return false;
    }

    const resolved = path.resolve(raw);
    const resolvedLower = resolved.toLowerCase();

    // If resolved path is exactly a drive root (e.g. "C:\" or "D:\"), disallow
    if (process.platform === "win32" && /^[a-zA-Z]:\\?$/.test(resolved)) {
      return false;
    }

    // 4. Block protected system folders and sensitive secret files
    const protectedPatterns = [
      /windows[\/\\](system32|syswow64|security|config)/i,
      /windows/i,
      /program files/i,
      /program files \(x86\)/i,
      /system volume information/i,
      /\$recycle\.bin/i,
      /\.env(\..+)?$/i,
      /secrets?\.json$/i,
      /credentials?\.json$/i,
      /id_rsa/i,
      /id_ed25519/i,
      /id_ecdsa/i,
      /id_dsa/i,
      /\.ssh/i,
      /\.aws/i,
      /\.azure/i,
      /\.config[\/\\]gcloud/i,
      /\.gnupg/i,
      /google[\/\\]chrome[\/\\]user data/i,
      /mozilla[\/\\]firefox/i,
      /\bsam\b/i,
      /\bntds\.dit\b/i,
    ];
    for (const pat of protectedPatterns) {
      if (pat.test(resolvedLower)) {
        return false;
      }
    }

    // 5. Check containment within approved safe roots
    const safeRoots = getSafeRoots(workspaceRoot);
    const normResolved = resolvedLower.replace(/[\\/]+$/, "");
    for (const root of safeRoots) {
      const normRoot = path.resolve(root).toLowerCase().replace(/[\\/]+$/, "");
      if (normResolved === normRoot || normResolved.startsWith(normRoot + path.sep)) {
        return true;
      }
    }

    return false;
  } catch {
    return false;
  }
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

