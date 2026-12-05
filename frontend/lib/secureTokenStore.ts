/**
 * In-memory Token Store & Non-Sensitive Session Metadata Manager (SEC-11 Remediation)
 *
 * Sensitive credentials (accessToken, refreshToken, deviceToken) are strictly kept
 * in memory and NEVER written to localStorage, sessionStorage, or IndexedDB.
 *
 * Non-sensitive metadata (role, deviceId, deviceName, pairedAt) may be safely persisted
 * under 'myraa_session_meta' with all credentials strictly stripped.
 */

export interface NonSensitiveSessionMeta {
  deviceId?: string;
  deviceName?: string;
  deviceType?: string;
  role?: string;
  pairedAt?: number;
  identityId?: string;
  accountId?: string;
}

// In-memory token storage (XSS cannot retrieve these from localStorage)
let _inMemoryAccessToken: string | null = null;
let _inMemoryRefreshToken: string | null = null;
let _inMemoryDeviceToken: string | null = null;

export const SESSION_META_KEY = "myraa_session_meta";

export function setAuthTokens(tokens: {
  accessToken?: string | null;
  refreshToken?: string | null;
  deviceToken?: string | null;
}): void {
  if (tokens.accessToken !== undefined) {
    _inMemoryAccessToken = tokens.accessToken;
  }
  if (tokens.refreshToken !== undefined) {
    _inMemoryRefreshToken = tokens.refreshToken;
  }
  if (tokens.deviceToken !== undefined) {
    _inMemoryDeviceToken = tokens.deviceToken;
  }
}

export function getAccessToken(): string | null {
  return _inMemoryAccessToken;
}

export function getRefreshToken(): string | null {
  return _inMemoryRefreshToken;
}

export function getDeviceToken(): string | null {
  return _inMemoryDeviceToken;
}

export function clearAuthTokens(): void {
  _inMemoryAccessToken = null;
  _inMemoryRefreshToken = null;
  _inMemoryDeviceToken = null;
}

export function hasAuthTokens(): boolean {
  return Boolean(_inMemoryAccessToken || _inMemoryRefreshToken || _inMemoryDeviceToken);
}

/**
 * Sanitizes an object to guarantee NO sensitive authentication tokens or credentials exist.
 */
export function sanitizeSessionMetadata(input: any): NonSensitiveSessionMeta {
  if (!input || typeof input !== "object") return {};
  const safe: NonSensitiveSessionMeta = {};
  if (typeof input.deviceId === "string") safe.deviceId = input.deviceId;
  if (typeof input.deviceName === "string") safe.deviceName = input.deviceName;
  if (typeof input.deviceType === "string") safe.deviceType = input.deviceType;
  if (typeof input.role === "string") safe.role = input.role;
  if (typeof input.pairedAt === "number") safe.pairedAt = input.pairedAt;
  if (typeof input.identityId === "string") safe.identityId = input.identityId;
  if (typeof input.accountId === "string") safe.accountId = input.accountId;
  return safe;
}

export function saveSessionMetadata(meta: any): void {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return;
  try {
    const safe = sanitizeSessionMetadata(meta);
    localStorage.setItem(SESSION_META_KEY, JSON.stringify(safe));
  } catch {
    /* ignore storage errors */
  }
}

export function loadSessionMetadata(): NonSensitiveSessionMeta | null {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(SESSION_META_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function clearSessionMetadata(): void {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(SESSION_META_KEY);
  } catch {}
}

/**
 * Actively purges any legacy tokens lingering in localStorage or sessionStorage.
 * Migrates any non-sensitive metadata before scrubbing raw secret credentials.
 */
export function purgeUnsafeStorage(): { purgedKeys: string[]; migratedMeta: NonSensitiveSessionMeta | null } {
  const purgedKeys: string[] = [];
  let migratedMeta: NonSensitiveSessionMeta | null = null;

  if (typeof window === "undefined" || typeof localStorage === "undefined") {
    return { purgedKeys, migratedMeta };
  }

  try {
    // 1. Check legacy operator session
    const legacyOperator = localStorage.getItem("myraa_operator_session");
    if (legacyOperator) {
      try {
        const parsed = JSON.parse(legacyOperator);
        if (parsed?.tokens?.accessToken && !_inMemoryAccessToken) {
          _inMemoryAccessToken = parsed.tokens.accessToken;
        }
        if (parsed?.tokens?.refreshToken && !_inMemoryRefreshToken) {
          _inMemoryRefreshToken = parsed.tokens.refreshToken;
        }
      } catch {}
      localStorage.removeItem("myraa_operator_session");
      purgedKeys.push("myraa_operator_session");
    }

    // 2. Check legacy remote session
    const legacyRemote = localStorage.getItem("sora_remote_session");
    if (legacyRemote) {
      try {
        const parsed = JSON.parse(legacyRemote);
        if (parsed?.accessToken && !_inMemoryAccessToken) {
          _inMemoryAccessToken = parsed.accessToken;
        }
        if (parsed?.refreshToken && !_inMemoryRefreshToken) {
          _inMemoryRefreshToken = parsed.refreshToken;
        }
        if (parsed?.token && !_inMemoryDeviceToken) {
          _inMemoryDeviceToken = parsed.token;
        }
        migratedMeta = sanitizeSessionMetadata(parsed);
        saveSessionMetadata(migratedMeta);
      } catch {}
      localStorage.removeItem("sora_remote_session");
      purgedKeys.push("sora_remote_session");
    }

    // 3. Scan all keys for any accidental token leakage
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      const val = localStorage.getItem(key);
      if (typeof val === "string") {
        if (val.includes("myraa_at_") || val.includes("myraa_rf_") || val.includes("sora_dev_")) {
          keysToRemove.push(key);
        }
      }
    }
    for (const k of keysToRemove) {
      localStorage.removeItem(k);
      if (!purgedKeys.includes(k)) purgedKeys.push(k);
    }

    // Also check sessionStorage if present
    if (typeof sessionStorage !== "undefined") {
      const sessionKeysToRemove: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        if (!key) continue;
        const val = sessionStorage.getItem(key);
        if (typeof val === "string") {
          if (val.includes("myraa_at_") || val.includes("myraa_rf_") || val.includes("sora_dev_")) {
            sessionKeysToRemove.push(key);
          }
        }
      }
      for (const k of sessionKeysToRemove) {
        sessionStorage.removeItem(k);
        purgedKeys.push(`sessionStorage:${k}`);
      }
    }
  } catch (e) {
    console.warn("Storage purge encountered non-fatal error:", e);
  }

  return { purgedKeys, migratedMeta };
}
