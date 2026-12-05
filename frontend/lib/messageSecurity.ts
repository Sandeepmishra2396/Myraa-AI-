/**
 * PostMessage Origin & Message Validation Security Module (SEC-13 Remediation)
 *
 * Enforces strict origin validation, sender source checks, payload schema validation,
 * and eliminates wildcard '*' target origins across window and iframe communications.
 */

export const TRUSTED_YOUTUBE_ORIGINS: ReadonlySet<string> = new Set([
  "https://www.youtube.com",
  "https://www.youtube-nocookie.com",
]);

export interface SafeNavigationMessage {
  type: "NAVIGATE";
  url: string;
}

export interface SafeYouTubeErrorMessage {
  code: number;
  errorCode: number;
}

/**
 * Validates whether an origin is trusted against an allowed set.
 */
export function isTrustedMessageOrigin(
  origin: string | null | undefined,
  allowedOrigins: ReadonlySet<string> | string[]
): boolean {
  if (!origin || typeof origin !== "string") return false;
  const set = allowedOrigins instanceof Set ? allowedOrigins : new Set(allowedOrigins);
  return set.has(origin);
}

/**
 * Validates that the event's source strictly matches the expected iframe contentWindow.
 * Fails closed if expectedWindow is null, undefined, or does not match event.source.
 */
export function validateMessageSource(
  event: MessageEvent | null | undefined,
  expectedWindow: Window | null | undefined
): boolean {
  if (!expectedWindow || !event || !event.source) return false;
  return event.source === expectedWindow;
}

/**
 * Validates and sanitizes a child iframe NAVIGATE message.
 * Requires:
 * 1. event.origin matches expectedParentOrigin (same-origin with app)
 * 2. event.source matches expectedWindow
 * 3. payload conforms to { type: "NAVIGATE", url: string }
 * 4. url is http: or https:, blocking loopback, internal, and non-http schemes.
 */
export function parseAndValidateNavigationMessage(
  event: MessageEvent,
  expectedWindow: Window | null | undefined,
  expectedOrigin: string
): SafeNavigationMessage | null {
  // 1. Source verification (fail-closed if expectedWindow is null or does not match source)
  if (!validateMessageSource(event, expectedWindow)) {
    return null;
  }

  // 2. Origin verification (reject cross-origin messages)
  if (!event || !event.origin || event.origin !== expectedOrigin) {
    return null;
  }

  // 3. Payload structure verification
  let data = event.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }

  if (!data || typeof data !== "object") {
    return null;
  }

  if (data.type !== "NAVIGATE" || typeof data.url !== "string") {
    return null;
  }

  const rawUrl = data.url.trim();

  // 4. Protocol validation (http / https only)
  if (!/^https?:\/\//i.test(rawUrl)) {
    return null;
  }

  // 5. Host safety validation (reject loopback, internal, and private IP ranges)
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      host === "localhost" ||
      host.startsWith("127.") ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.endsWith(".localhost") ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host) ||
      /^169\.254\./.test(host)
    ) {
      return null;
    }
    return { type: "NAVIGATE", url: rawUrl };
  } catch {
    return null;
  }
}

/**
 * Validates and parses YouTube iframe postMessages.
 * Requires:
 * 1. event.origin matches a trusted YouTube origin
 * 2. event.source matches expectedWindow
 * 3. payload structure is valid and contains an onError event or numeric error code
 */
export function parseAndValidateYouTubeErrorMessage(
  event: MessageEvent,
  expectedWindow: Window | null | undefined
): SafeYouTubeErrorMessage | null {
  // 1. Origin verification
  if (!event || !event.origin || !TRUSTED_YOUTUBE_ORIGINS.has(event.origin)) {
    return null;
  }

  // 2. Source verification
  if (!validateMessageSource(event, expectedWindow)) {
    return null;
  }

  // 3. Payload parsing & schema validation
  let payload = event.data;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      return null;
    }
  }

  if (!payload || typeof payload !== "object") {
    return null;
  }

  const isErrorEvent = payload.event === "onError";
  const hasNumericInfo = typeof payload.info === "number";

  if (!isErrorEvent && !hasNumericInfo) {
    return null;
  }

  const rawCode =
    typeof payload.info === "number"
      ? payload.info
      : payload.info?.errorCode || payload.error;

  if (typeof rawCode !== "number") {
    return null;
  }

  // Valid YouTube error codes: 2 (invalid param), 5 (HTML5 error), 100 (not found), 101/150 (embed disabled)
  const VALID_YT_ERROR_CODES = new Set([2, 5, 100, 101, 150]);
  if (!VALID_YT_ERROR_CODES.has(rawCode)) {
    return null;
  }

  return { code: rawCode, errorCode: rawCode };
}

/**
 * Safely dispatches a postMessage to an iframe, strictly rejecting wildcard '*' target origins.
 */
export function safePostMessage(
  targetWindow: Window | null | undefined,
  message: unknown,
  targetOrigin: string
): boolean {
  if (!targetWindow) {
    throw new Error("SEC-13 VIOLATION: Target window is null or undefined");
  }
  if (!targetOrigin || targetOrigin === "*" || targetOrigin.trim() === "" || targetOrigin.trim() === "*") {
    throw new Error("SEC-13 VIOLATION: Wildcard '*' targetOrigin is prohibited. Explicit origin required.");
  }
  targetWindow.postMessage(message, targetOrigin);
  return true;
}
