import { describe, expect, it } from "vitest";
import { formatAppName, resolveLiveAppAndActivity } from "../../frontend/lib/contextAppResolver";

describe("contextAppResolver — Current App & Activity Consistency", () => {
  it("normalizes OS executable names and rejects unknown sentinels", () => {
    expect(formatAppName("Code.exe")).toBe("VS Code");
    expect(formatAppName("brave.exe")).toBe("Brave");
    expect(formatAppName("msedge.exe")).toBe("Microsoft Edge");
    expect(formatAppName("electron")).toBe("MYRAA Desktop");
    expect(formatAppName("unknown")).toBeNull();
    expect(formatAppName("Unknown")).toBeNull();
    expect(formatAppName("")).toBeNull();
    expect(formatAppName(null)).toBeNull();
  });

  it("uses real OS processName and keeps Current Activity consistent with active window", () => {
    const resolved = resolveLiveAppAndActivity({
      ctx: {
        currentApplication: null,
        activeWindow: {
          title: "MYRAA - Brave",
          processName: "brave.exe",
          isSensitive: false,
          isUncertain: false,
        },
        recentActions: [],
      },
      clientAppName: "Chrome",
      clientWindowTitle: "MYRAA",
      clientHasFocus: true,
    });

    expect(resolved.app).toBe("Brave");
    expect(resolved.windowTitle).toBe("MYRAA - Brave");
    expect(resolved.activity).toBe("Focused on MYRAA - Brave");
  });

  it("never outputs Unknown and never infers app names from window title when processName is unknown", () => {
    const resolved = resolveLiveAppAndActivity({
      ctx: {
        currentApplication: null,
        activeWindow: {
          title: "Some App - Brave",
          processName: "unknown",
          isSensitive: false,
          isUncertain: false,
        },
        recentActions: [],
      },
      clientAppName: "Chrome",
      clientWindowTitle: "MYRAA",
      clientHasFocus: false,
    });

    expect(resolved.app).toBe("Unavailable");
    expect(resolved.activity).toBe("Focused on Some App - Brave");
  });

  it("shows Unavailable when actual application data is unavailable and client is unfocused", () => {
    const resolved = resolveLiveAppAndActivity({
      ctx: {
        currentApplication: null,
        activeWindow: {
          title: "Unknown Window (Detection Unavailable)",
          processName: "unknown",
          isSensitive: true,
          isUncertain: true,
        },
        recentActions: [],
      },
      clientAppName: "Brave",
      clientWindowTitle: "MYRAA",
      clientHasFocus: false,
    });

    expect(resolved.app).toBe("Unavailable");
    expect(resolved.windowTitle).toBe("");
    expect(resolved.activity).toBe("Monitoring workspace context");
  });

  it("uses focused client application when OS detection is unavailable and client tab has focus", () => {
    const resolved = resolveLiveAppAndActivity({
      ctx: {
        currentApplication: null,
        activeWindow: {
          title: "Unknown Window (Detection Unavailable)",
          processName: "unknown",
          isSensitive: true,
          isUncertain: true,
        },
        recentActions: [],
      },
      clientAppName: "Brave",
      clientWindowTitle: "MYRAA",
      clientHasFocus: true,
    });

    expect(resolved.app).toBe("Brave");
    expect(resolved.windowTitle).toBe("MYRAA");
    expect(resolved.activity).toBe("Focused on MYRAA");
  });

  it("prefers explicit ctx.currentApplication when present", () => {
    const resolved = resolveLiveAppAndActivity({
      ctx: {
        currentApplication: "code",
        activeWindow: {
          title: "App.tsx - Visual Studio Code",
          processName: "Code.exe",
          isSensitive: false,
          isUncertain: false,
        },
      },
      clientAppName: "Brave",
      clientWindowTitle: "MYRAA",
      clientHasFocus: false,
    });

    expect(resolved.app).toBe("VS Code");
    expect(resolved.activity).toBe("Focused on App.tsx - Visual Studio Code");
  });
});
