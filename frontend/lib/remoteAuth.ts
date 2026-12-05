import { StoredRemoteSession, STORAGE_KEY } from "../components/remote/CloudPairingModal";
import {
  setAuthTokens,
  getAccessToken,
  getRefreshToken,
  getDeviceToken,
  saveSessionMetadata,
  loadSessionMetadata,
} from "./secureTokenStore";

export type { StoredRemoteSession };
export { STORAGE_KEY };

/**
 * Proactive safety window (in seconds) before access-token expiration.
 * Any access token expiring within 90 seconds (inside the 60–120s safety window)
 * is refreshed proactively before opening a WebSocket or firing an API call.
 */
export const ACCESS_TOKEN_SAFETY_WINDOW_SEC = 90;

export interface RefreshResult {
  success: boolean;
  session?: StoredRemoteSession;
  error?: string;
  status?: number;
  authInvalid?: boolean;
}

export interface TokenExpiryMetadata {
  expiresAtSec: number | null;
  expiresAtIso: string | null;
  expiresInSec: number | null;
  isExpired: boolean;
  isExpiringSoon: boolean;
}

/**
 * Single shared in-flight refresh promise.
 * Prevents concurrent callers (e.g. App.tsx session check + MyraAudioSession WS connect +
 * multimodal polling) from sending duplicate refresh requests with the same rotating
 * refreshToken, which would otherwise trigger server-side TOKEN_REPLAY_DETECTED lockdown.
 */
let _inflightRefreshPromise: Promise<RefreshResult> | null = null;

export function resetRemoteAuthForTesting(): void {
  _inflightRefreshPromise = null;
}

export function hasInflightRefresh(): boolean {
  return _inflightRefreshPromise !== null;
}

/**
 * Safely parse JSON payload from a signed token (works in both Browser and Node.js).
 */
export function parseTokenPayload(token: string): Record<string, any> | null {
  try {
    if (!token || typeof token !== "string") return null;
    const dotIdx = token.indexOf(".");
    if (dotIdx === -1) return null;
    const rawPayload = token.slice(token.startsWith("myraa_at_") ? "myraa_at_".length : 0, dotIdx);
    let b64 = rawPayload.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4 !== 0) {
      b64 += "=";
    }
    const jsonStr =
      typeof atob === "function"
        ? atob(b64)
        : Buffer.from(b64, "base64").toString("utf-8");
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

/**
 * Inspects access token expiration metadata without ever exposing or logging the raw token.
 */
export function getAccessTokenExpiryInfo(
  tokenOrSession?: string | StoredRemoteSession | null,
  safetyWindowSec: number = ACCESS_TOKEN_SAFETY_WINDOW_SEC,
): TokenExpiryMetadata {
  let token: string | undefined | null = null;
  if (typeof tokenOrSession === "string") {
    token = tokenOrSession;
  } else if (tokenOrSession && typeof tokenOrSession === "object") {
    token = tokenOrSession.accessToken;
  } else {
    token = getAccessToken();
  }

  if (!token || typeof token !== "string" || !token.startsWith("myraa_at_")) {
    return {
      expiresAtSec: null,
      expiresAtIso: null,
      expiresInSec: null,
      isExpired: true,
      isExpiringSoon: true,
    };
  }
  const payload = parseTokenPayload(token);
  if (!payload || typeof payload.exp !== "number") {
    return {
      expiresAtSec: null,
      expiresAtIso: null,
      expiresInSec: null,
      isExpired: true,
      isExpiringSoon: true,
    };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresInSec = payload.exp - nowSec;
  return {
    expiresAtSec: payload.exp,
    expiresAtIso: new Date(payload.exp * 1000).toISOString(),
    expiresInSec,
    isExpired: expiresInSec <= 0,
    isExpiringSoon: expiresInSec <= safetyWindowSec,
  };
}

/**
 * Attempts to refresh the remote session access token using the rotating refresh token
 * and/or durable device token. Deduplicates concurrent refresh attempts via a single
 * shared in-flight promise. Sets in-memory tokens and updates metadata without writing
 * raw tokens to localStorage (SEC-11).
 */
export async function refreshRemoteSession(
  session: StoredRemoteSession,
  onUpdate?: (updated: StoredRemoteSession) => void,
  options?: { allowCookieFallback?: boolean },
): Promise<RefreshResult> {
  const inMemRefresh = getRefreshToken();
  const inMemDevice = getDeviceToken();
  const latestSession: StoredRemoteSession = {
    ...session,
    refreshToken: session.refreshToken || inMemRefresh || undefined,
    token: session.token || inMemDevice || session.token,
  };

  const allowCookieFallback = Boolean(options?.allowCookieFallback);
  if (!allowCookieFallback && !latestSession.refreshToken && !latestSession.token) {
    return { success: false, error: "No refresh token or device token available." };
  }

  // If a refresh is already in-flight, share its result instead of issuing a second rotation request
  if (_inflightRefreshPromise) {
    const sharedResult = await _inflightRefreshPromise;
    if (sharedResult.success && sharedResult.session) {
      onUpdate?.(sharedResult.session);
    }
    return sharedResult;
  }

  const performRefresh = async (): Promise<RefreshResult> => {
    try {
      const payload: Record<string, string> = {};
      if (latestSession.refreshToken) payload.refreshToken = latestSession.refreshToken;
      if (latestSession.token) payload.deviceToken = latestSession.token;

      const res = await fetch("/api/remote/token/refresh", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const authInvalid = res.status === 400 || res.status === 401 || res.status === 403;
        return {
          success: false,
          error: data.error || `Refresh failed with HTTP ${res.status}`,
          status: res.status,
          authInvalid,
        };
      }

      const updated: StoredRemoteSession = {
        ...latestSession,
        accessToken: data.accessToken,
        refreshToken: data.refreshToken || latestSession.refreshToken,
      };

      // SEC-11: Store tokens in-memory and only persist safe metadata
      setAuthTokens({
        accessToken: data.accessToken,
        refreshToken: data.refreshToken || latestSession.refreshToken,
        deviceToken: latestSession.token,
      });
      saveSessionMetadata({
        deviceId: latestSession.deviceId,
        deviceName: latestSession.deviceName,
        deviceType: (latestSession as any).deviceType,
        role: latestSession.role,
        pairedAt: latestSession.pairedAt,
      });

      return { success: true, session: updated };
    } catch (err: any) {
      return { success: false, error: err?.message || "Network error refreshing session." };
    }
  };

  _inflightRefreshPromise = performRefresh();
  try {
    const result = await _inflightRefreshPromise;
    if (result.success && result.session) {
      onUpdate?.(result.session);
    }
    return result;
  } finally {
    _inflightRefreshPromise = null;
  }
}

/**
 * Execute an authenticated fetch for remote companion endpoints.
 * Proactively refreshes expiring access tokens before sending, and automatically
 * handles 401 / TOKEN_EXPIRED by refreshing and falling back to the durable device token.
 */
export async function authenticatedRemoteFetch(
  url: string,
  options: RequestInit = {},
  session: StoredRemoteSession,
  onUpdate?: (updated: StoredRemoteSession) => void,
): Promise<{ response: Response; updatedSession?: StoredRemoteSession }> {
  let currentSession = { ...session };

  // Proactively check if accessToken is expired or expiring within safety window
  if (currentSession.accessToken && currentSession.accessToken.startsWith("myraa_at_")) {
    const expiry = getAccessTokenExpiryInfo(currentSession.accessToken, ACCESS_TOKEN_SAFETY_WINDOW_SEC);
    if (expiry.isExpiringSoon && (currentSession.refreshToken || currentSession.token)) {
      const proactiveRefresh = await refreshRemoteSession(currentSession, onUpdate);
      if (proactiveRefresh.success && proactiveRefresh.session) {
        currentSession = proactiveRefresh.session;
      } else if (expiry.isExpired) {
        // Never use an expired accessToken if proactive refresh failed; fall back to durable device token
        currentSession = { ...currentSession, accessToken: undefined };
      }
    }
  }

  let currentToken = currentSession.accessToken || getAccessToken() || currentSession.token || getDeviceToken();

  const buildHeaders = (tok?: string | null): HeadersInit => {
    const baseHeaders: Record<string, string> = {};
    if (tok) {
      baseHeaders["Authorization"] = `Bearer ${tok}`;
    }
    if (options.body && !(options.headers as any)?.["Content-Type"]) {
      baseHeaders["Content-Type"] = "application/json";
    }
    return { ...baseHeaders, ...(options.headers as Record<string, string>) };
  };

  const fetchOptions: RequestInit = {
    ...options,
    credentials: "same-origin",
    headers: buildHeaders(currentToken),
  };

  // 1. Initial attempt
  let res = await fetch(url, fetchOptions);

  // 2. If 401 Unauthorized, attempt refresh if we have a refresh token or device token
  if (res.status === 401 && (currentSession.refreshToken || currentSession.token || getRefreshToken() || getDeviceToken())) {
    const refreshResult = await refreshRemoteSession(currentSession, onUpdate);
    if (refreshResult.success && refreshResult.session?.accessToken) {
      currentSession = refreshResult.session;
      currentToken = refreshResult.session.accessToken;
      res = await fetch(url, {
        ...options,
        credentials: "same-origin",
        headers: buildHeaders(currentToken),
      });
      return { response: res, updatedSession: currentSession };
    }

    // If refresh failed, fall back to durable device token (sora_dev_...) if available
    const fallbackToken = currentSession.token || getDeviceToken();
    if (fallbackToken && currentToken !== fallbackToken) {
      currentToken = fallbackToken;
      res = await fetch(url, {
        ...options,
        credentials: "same-origin",
        headers: buildHeaders(currentToken),
      });
      return { response: res, updatedSession: currentSession };
    }
  }

  return { response: res, updatedSession: currentSession };
}

export interface GetValidWsTokenOptions {
  forceRefresh?: boolean;
  safetyWindowSec?: number;
  allowCookieFallback?: boolean;
}

/**
 * Resolves a valid access token or durable device token for remote WebSocket connection.
 * - Proactively refreshes when the current access token is missing, expired, or within
 *   the 90-second safety window (or when forceRefresh=true after a 1006 handshake failure).
 * - SEC-11: Uses in-memory tokens and does not persist tokens to localStorage.
 */
export async function getValidRemoteWsToken(
  onUpdate?: (updated: StoredRemoteSession) => void,
  options?: GetValidWsTokenOptions,
): Promise<string | null> {
  const memAccess = getAccessToken();
  const memRefresh = getRefreshToken();
  const memDevice = getDeviceToken();
  const meta = loadSessionMetadata();

  const sess: StoredRemoteSession = {
    deviceId: meta?.deviceId || "remote_device",
    deviceName: meta?.deviceName || "Remote Device",
    token: memDevice || "",
    accessToken: memAccess || undefined,
    refreshToken: memRefresh || undefined,
    role: (meta?.role as "read_only" | "standard" | "admin") || "standard",
    pairedAt: meta?.pairedAt || Date.now(),
  };

  const safetyWindowSec = options?.safetyWindowSec ?? ACCESS_TOKEN_SAFETY_WINDOW_SEC;
  const forceRefresh = Boolean(options?.forceRefresh);
  const allowCookieFallback = Boolean(options?.allowCookieFallback || meta?.deviceId);

  // 1. Check if accessToken is present, valid, and outside the proactive expiry window
  const expiryInfo = getAccessTokenExpiryInfo(sess.accessToken, safetyWindowSec);
  if (!forceRefresh && sess.accessToken && !expiryInfo.isExpiringSoon) {
    return sess.accessToken;
  }

  // 2. Token is expired, expiring soon, missing, or forceRefresh was requested -> refresh
  if (sess.refreshToken || sess.token || allowCookieFallback) {
    const refreshRes = await refreshRemoteSession(sess, onUpdate, { allowCookieFallback });
    if (refreshRes.success && refreshRes.session?.accessToken) {
      return refreshRes.session.accessToken;
    }
    if (refreshRes.authInvalid && !sess.token) {
      return null;
    }
  }

  // 3. Refresh failed:
  if (!forceRefresh && sess.accessToken && !expiryInfo.isExpired) {
    return sess.accessToken;
  }

  if (sess.token && sess.token.startsWith("sora_dev_")) {
    return sess.token;
  }

  return null;
}
