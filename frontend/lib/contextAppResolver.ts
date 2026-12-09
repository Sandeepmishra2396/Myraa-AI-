export interface UnifiedContextAppInput {
  currentApplication?: string | null;
  activeWindow?: {
    title?: string | null;
    processName?: string | null;
    isSensitive?: boolean;
    isUncertain?: boolean;
  } | null;
  recentActions?: Array<{
    toolName?: string;
    target?: string;
    intent?: string;
  }> | null;
}

const KNOWN_APP_NAMES: Record<string, string> = {
  chrome: "Chrome",
  brave: "Brave",
  msedge: "Microsoft Edge",
  firefox: "Firefox",
  code: "VS Code",
  cursor: "Cursor",
  electron: "MYRAA Desktop",
  powershell: "PowerShell",
  pwsh: "PowerShell",
  wt: "Windows Terminal",
  windowsterminal: "Windows Terminal",
  explorer: "File Explorer",
  antigravity: "Antigravity",
};

const INVALID_APP_SENTINELS = new Set(["", "unknown", "unavailable", "none", "null", "undefined"]);

/**
 * Formats a raw application or OS process identifier into a clean display label.
 * Returns null when no valid application identifier is available.
 */
export function formatAppName(raw?: string | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/\.exe$/i, "");
  const lower = cleaned.toLowerCase();
  if (INVALID_APP_SENTINELS.has(lower)) return null;
  if (KNOWN_APP_NAMES[lower]) return KNOWN_APP_NAMES[lower];
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function resolveLiveAppAndActivity(params: {
  ctx: UnifiedContextAppInput;
  clientAppName: string | null;
  clientWindowTitle: string;
  clientHasFocus: boolean;
}): { app: string; windowTitle: string; activity: string } {
  const { ctx, clientAppName, clientWindowTitle, clientHasFocus } = params;
  const activeWin = ctx.activeWindow;

  const isDetectionUnavailable = Boolean(
    activeWin?.isUncertain ||
      (activeWin?.title && /Unknown Window \(Detection Unavailable\)/i.test(activeWin.title)),
  );

  const rawProcess = activeWin?.processName?.trim() || "";
  const lowerProcess = rawProcess.replace(/\.exe$/i, "").toLowerCase();
  const hasRealWindowTitle = Boolean(
    activeWin?.title && activeWin.title !== "Desktop" && !isDetectionUnavailable,
  );

  const explicitApp = formatAppName(ctx.currentApplication);
  const windowApp = lowerProcess && lowerProcess !== "explorer" ? formatAppName(rawProcess) : null;
  const explorerApp =
    lowerProcess === "explorer" && hasRealWindowTitle ? "File Explorer" : null;
  const focusedClientApp =
    !hasRealWindowTitle && clientHasFocus ? formatAppName(clientAppName) || clientAppName : null;

  let app = explicitApp || windowApp || explorerApp || focusedClientApp || "Unavailable";

  let windowTitle = "";
  if (activeWin?.isSensitive && !isDetectionUnavailable) {
    windowTitle = "Protected Window";
    if (app === "Unavailable") {
      app = "Protected App";
    }
  } else if (hasRealWindowTitle && activeWin?.title) {
    windowTitle = activeWin.title;
  } else if (clientHasFocus && clientWindowTitle) {
    windowTitle = clientWindowTitle;
  }

  const latestAction =
    Array.isArray(ctx.recentActions) && ctx.recentActions.length > 0 ? ctx.recentActions[0] : null;
  const activity = latestAction
    ? `${latestAction.toolName}: ${latestAction.target || latestAction.intent}`
    : windowTitle
    ? `Focused on ${windowTitle}`
    : app !== "Unavailable"
    ? `Focused on ${app}`
    : "Monitoring workspace context";

  return { app, windowTitle, activity };
}
