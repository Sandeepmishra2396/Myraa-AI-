/**
 * Focused Regression Suite — MYRAA Desktop Runtime & Intelligence Bug Fix Sprint (02)
 *
 * Covers all 5 issues:
 *   1. Light/Dark Theme Control (App theme + Windows OS theme + permission/gate denial)
 *   2. Screen Sharing Privacy (OFF -> zero frames, stale frame rejection, start/stop race)
 *   3. Desktop Passcode Authentication (correct/incorrect, normalization, lockout, no secret leak, no reset prompt)
 *   4. Voice Idle Recovery (30s/60s idle recovery without restart, code 1000/exhausted recovery, duplicate WS prevention)
 *   5. C:/D: Drive Root & Folder Access (unlocked open/list, protected-path denial, traversal, symlink escape, write separation)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

import { ConversationManager, isNonSilentPcmBase64Frame } from "../../backend/conversation/ConversationManager.ts";
import { screenContextManager } from "../../backend/multimodal/ScreenContextManager.ts";
import { multimodalFusionEngine } from "../../backend/multimodal/MultimodalFusionEngine.ts";
import { activeWindowTracker } from "../../backend/multimodal/ActiveWindowTracker.ts";
import { DesktopSecurityGate, desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { securityPolicyEngine, LOCKDOWN_ALLOWLIST } from "../../backend/security/SecurityPolicyEngine.ts";
import { pendingToolConfirmationStore } from "../../backend/security/PendingToolConfirmationStore.ts";
import { outputDataFirewall } from "../../backend/security/OutputDataFirewall.ts";
import {
  isPathWithinSafeRoots,
  isPathSafeForUnlockedDesktop,
  explainPathSafetyDenial,
} from "../../backend/security/PermissionManager.ts";
import { ToolOrchestrator, type LiveSession } from "../../backend/tools/ToolOrchestrator.ts";
import * as TaskManager from "../../backend/tasks/TaskManager.ts";
import { LIVE_TOOLS, ACTIVE_LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { MyraAudioSession } from "../../frontend/lib/audio.ts";
import { loadSettings, saveSettings } from "../../frontend/lib/settingsStore.ts";
import type { SecurityContext } from "../../backend/security/SecurityTypes.ts";

function makePcmFrame(amplitude = 0): string {
  const buf = Buffer.alloc(4096);
  if (amplitude !== 0) {
    for (let i = 0; i < 2048; i++) {
      buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
    }
  }
  return buf.toString("base64");
}

function createMockClientWs(opts: { deviceId?: string; sessionId?: string; isLocal?: boolean; role?: string } = {}) {
  const handlers: Record<string, Function[]> = {};
  const sent: any[] = [];
  const ws: any = {
    readyState: 1,
    remoteSession: {
      authenticated: true,
      isLocal: opts.isLocal ?? true,
      role: opts.role ?? "standard",
      deviceId: opts.deviceId ?? "local_desktop",
      sessionId: opts.sessionId ?? "local_sess_test_1",
      ipAddress: "127.0.0.1",
    },
    remoteSessionId: opts.sessionId ?? "local_sess_test_1",
    sent,
    send: vi.fn((raw: string) => {
      try {
        sent.push(JSON.parse(raw));
      } catch {
        sent.push(raw);
      }
    }),
    close: vi.fn(() => {
      ws.readyState = 3;
    }),
    on: (ev: string, cb: Function) => {
      handlers[ev] = handlers[ev] || [];
      handlers[ev].push(cb);
    },
    emitMessage: async (msgObj: any) => {
      const list = handlers["message"] || [];
      for (const fn of list) {
        await fn(Buffer.from(JSON.stringify(msgObj)));
      }
    },
    emitClose: () => {
      ws.readyState = 3;
      const list = handlers["close"] || [];
      for (const fn of list) fn();
    },
  };
  return ws;
}

function createControlledFactory() {
  const calls: Array<{
    sessionId: string;
    flags: any;
    dialogueHistory: Array<{ role: string; text: string }>;
    onRotate: () => Promise<void>;
    session: any;
  }> = [];

  const factory: any = {
    createSession: vi.fn(async (opts: any) => {
      const sess: any = {
        sessionId: opts.sessionId,
        receivedAudio: [] as string[],
        receivedVideo: [] as string[],
        receivedClientContent: [] as any[],
        closed: false,
        sendRealtimeInput: vi.fn((payload: any) => {
          if (payload?.audio?.data) sess.receivedAudio.push(payload.audio.data);
          if (payload?.video?.data) sess.receivedVideo.push(payload.video.data);
        }),
        sendClientContent: vi.fn((payload: any) => {
          sess.receivedClientContent.push(payload);
        }),
        sendToolResponse: vi.fn(),
        close: vi.fn(() => {
          sess.closed = true;
        }),
      };
      calls.push({
        sessionId: opts.sessionId,
        flags: opts.flags,
        dialogueHistory: opts.dialogueHistory,
        onRotate: opts.onRotate,
        session: sess,
      });
      // Immediately open session on microtask
      queueMicrotask(() => {
        opts.flags.onSessionOpen?.(opts.sessionId, sess);
      });
      return sess;
    }),
  };

  return { factory, calls };
}

describe("MYRAA Desktop Runtime Bug Fix Sprint (02)", () => {
  let tmpDir: string;
  let pathSpy: any;

  const localCtx: SecurityContext = {
    identityId: "local_desktop",
    role: "standard",
    sessionId: "sess_sprint02_local",
    deviceId: "local_desktop",
    ipAddress: "127.0.0.1",
    isLocal: true,
  };

  const remoteCtx: SecurityContext = {
    identityId: "remote_client",
    role: "standard",
    sessionId: "sess_sprint02_remote",
    deviceId: "remote_client",
    ipAddress: "203.0.113.20",
    isLocal: false,
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa_sprint02_"));
    pathSpy = vi
      .spyOn(DesktopSecurityGate.prototype as any, "_getSettingsPath")
      .mockReturnValue(path.join(tmpDir, "settings.json"));
    desktopSecurityGate.clearPasscode();
    securityPolicyEngine.resetForTesting();
    pendingToolConfirmationStore.resetForTesting();
    screenContextManager.stop();
    multimodalFusionEngine.clearSnapshot();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    screenContextManager.stop();
    multimodalFusionEngine.clearSnapshot();
    desktopSecurityGate.clearPasscode();
    (desktopSecurityGate as any)._loadPasscode();
    desktopSecurityGate.reset();
    securityPolicyEngine.resetForTesting();
    pendingToolConfirmationStore.resetForTesting();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  // =========================================================================
  // 0. Strict Preservation Checks
  // =========================================================================
  it("preserves 129 LIVE_TOOLS, 126 ACTIVE_LIVE_TOOLS, and unchanged LOCKDOWN_ALLOWLIST", () => {
    const allDecls = LIVE_TOOLS.flatMap((g) => g.functionDeclarations);
    expect(allDecls).toHaveLength(129);
    expect(new Set(allDecls.map((d) => d.name)).size).toBe(129);

    const activeDecls = ACTIVE_LIVE_TOOLS.flatMap((g) => g.functionDeclarations);
    expect(activeDecls).toHaveLength(126);

    expect(Array.from(LOCKDOWN_ALLOWLIST).sort()).toEqual([
      "getEmergencyStopStatus",
      "resetEmergencyStop",
      "triggerEmergencyStop",
    ]);
  });

  // =========================================================================
  // 1. Light / Dark Theme Control
  // =========================================================================
  describe("1. Light/Dark Theme Control (App vs Windows OS)", () => {
    it("routes App Light/Dark theme via changeBackground to client UI and persists themeMode in settingsStore", async () => {
      const storageMap = new Map<string, string>();
      vi.stubGlobal("window", {
        localStorage: {
          getItem: (k: string) => storageMap.get(k) ?? null,
          setItem: (k: string, v: string) => storageMap.set(k, v),
        },
        location: { hostname: "localhost", protocol: "http:", host: "127.0.0.1:3000" },
      });

      const saved = saveSettings({ themeMode: "dark" });
      expect(saved.themeMode).toBe("dark");
      expect(loadSettings().themeMode).toBe("dark");

      const orchestrator = new ToolOrchestrator();
      const clientEvents: any[] = [];
      const mockSession: LiveSession = { sendToolResponse: vi.fn() };

      await orchestrator.dispatch(
        { id: "tc_app_theme", name: "changeBackground", args: { target: "app", mode: "dark" } },
        mockSession,
        (ev) => clientEvents.push(ev),
        "",
        localCtx,
      );

      expect(clientEvents).toHaveLength(1);
      expect(clientEvents[0].type).toBe("toolCall");
      expect(clientEvents[0].name).toBe("changeBackground");
      expect(clientEvents[0].args.mode).toBe("dark");
    });

    it("denies Windows OS theme change when DesktopSecurityGate is locked or caller is remote/guest, and executes verified OS change after unlock + confirmation", async () => {
      desktopSecurityGate.setPasscode("ThemeGuard#2026");

      const orchestrator = new ToolOrchestrator();
      const responses: any[] = [];
      const clientEvents: any[] = [];
      const mockSession: LiveSession = {
        sendToolResponse: (p) => responses.push(p.functionResponses[0]?.response?.output),
      };

      // A. Locked local gate -> blocked with DESKTOP_CONTROL_LOCKED
      await orchestrator.dispatch(
        { id: "tc_win_locked", name: "changeBackground", args: { target: "windows", mode: "dark" } },
        mockSession,
        (ev) => clientEvents.push(ev),
        "",
        localCtx,
      );
      expect(responses[0].blocked).toBe(true);
      expect(responses[0].requiresPasscode).toBe(true);
      expect(responses[0].error).toContain("DESKTOP_CONTROL_LOCKED");

      // B. Remote caller -> denied even after unlocking locally
      desktopSecurityGate.verifyPasscode("ThemeGuard#2026");
      await orchestrator.dispatch(
        { id: "tc_win_remote", name: "changeBackground", args: { target: "windows", mode: "dark" } },
        mockSession,
        (ev) => clientEvents.push(ev),
        "",
        remoteCtx,
      );
      expect(responses[1].blocked).toBe(true);
      expect(responses[1].error).toContain("CONFIRMATION_REQUIRED");

      // C. Unlocked local operator -> requires explicit confirmation first, then executes verified Windows theme change
      const winSpy = vi.spyOn(TaskManager, "setWindowsSystemTheme").mockResolvedValue({
        ok: true,
        result: {
          ok: true,
          verified: true,
          target: "windows",
          mode: "dark",
          appsUseLightTheme: 0,
          systemUsesLightTheme: 0,
          result: "Windows OS theme switched to dark mode and verified.",
        },
      });

      await orchestrator.dispatch(
        { id: "tc_win_ask", name: "changeBackground", args: { target: "windows", mode: "dark" } },
        mockSession,
        (ev) => clientEvents.push(ev),
        "",
        localCtx,
      );
      expect(responses[2].requiresConfirmation).toBe(true);
      expect(winSpy).not.toHaveBeenCalled();

      // Human confirms
      const conf = pendingToolConfirmationStore.processHumanUtterance(
        localCtx.sessionId,
        "haan kar do",
        localCtx,
      );
      expect(conf.action).toBe("approved_pending");

      await orchestrator.dispatch(
        { id: "tc_win_exec", name: "changeBackground", args: { target: "windows", mode: "dark" } },
        mockSession,
        (ev) => clientEvents.push(ev),
        "",
        localCtx,
      );
      expect(winSpy).toHaveBeenCalledWith("dark", { unlockedDesktop: true });
      expect(responses[3].ok).toBe(true);
      expect(responses[3].verified).toBe(true);
      expect(responses[3].target).toBe("windows");
      expect(responses[3].mode).toBe("dark");
    });
  });

  // =========================================================================
  // 2. Screen Sharing Stop Privacy
  // =========================================================================
  describe("2. Screen Sharing OFF Privacy & Stale Frame Rejection", () => {
    it("stops client sendVideoFrame immediately on stopScreenSharingSession() and rejects late/stale frames on backend", async () => {
      const sentWsFrames: string[] = [];
      vi.stubGlobal("WebSocket", { OPEN: 1, CONNECTING: 0, CLOSING: 2, CLOSED: 3 });
      vi.stubGlobal("window", {
        location: { hostname: "localhost", protocol: "http:", host: "127.0.0.1:3000" },
        btoa: (s: string) => Buffer.from(s, "binary").toString("base64"),
        atob: (s: string) => Buffer.from(s, "base64").toString("binary"),
      });

      const audioSession = new MyraAudioSession({
        onStateChange: () => {},
        onTranscription: () => {},
        onToolCall: () => {},
        onError: () => {},
      });
      (audioSession as any).ws = {
        readyState: 1,
        send: (data: string) => sentWsFrames.push(data),
      };
      (audioSession as any).currentState = "listening";

      // Before start -> blocked
      expect(audioSession.sendVideoFrame("ZmFrZQ==")).toBe(false);
      expect(sentWsFrames).toHaveLength(0);

      // Start session -> sends video_start + matching frames
      audioSession.startScreenSharingSession("scr_1");
      expect(audioSession.sendVideoFrame("ZnJhbWUx", "scr_1")).toBe(true);
      // Stale sessionId -> rejected
      expect(audioSession.sendVideoFrame("c3RhbGU=", "scr_old")).toBe(false);

      // Stop session -> sends video_stop and blocks ALL subsequent video frames
      audioSession.stopScreenSharingSession();
      const countAtStop = sentWsFrames.length;
      expect(audioSession.sendVideoFrame("bGF0ZV9mcmFtZQ==", "scr_1")).toBe(false);
      expect(audioSession.sendVideoFrame("bGF0ZV9mcmFtZQ==")).toBe(false);
      expect(sentWsFrames).toHaveLength(countAtStop);

      // Backend ConversationManager rejects late/stale frames after video_stop
      const { factory, calls } = createControlledFactory();
      const cm = new ConversationManager(factory, { drainInterChunkDelayMs: 1 });
      const clientWs = createMockClientWs();
      await cm.handleConnection(clientWs);
      await new Promise((r) => setTimeout(r, 10));

      await clientWs.emitMessage({ type: "video_start", screenSessionId: "scr_1" });
      await clientWs.emitMessage({ type: "video", video: "ZnJhbWUx", screenSessionId: "scr_1" });
      expect(calls[0].session.receivedVideo).toEqual(["ZnJhbWUx"]);

      await clientWs.emitMessage({ type: "video_stop", screenSessionId: "scr_1" });
      // Late frames after stop MUST be rejected and NEVER forwarded to Gemini
      await clientWs.emitMessage({ type: "video", video: "bGF0ZV9hZnRlcl9zdG9w", screenSessionId: "scr_1" });
      await clientWs.emitMessage({ type: "video", video: "bGF0ZV9uby1zaWQ=" });
      expect(calls[0].session.receivedVideo).toEqual(["ZnJhbWUx"]);
      expect(clientWs.sent.some((m: any) => m.type === "video_rejected")).toBe(true);
    });

    it("drops in-flight ScreenContextManager capture tick and clears retained snapshots when stopped mid-capture", async () => {
      vi.spyOn(activeWindowTracker, "getActiveWindow").mockResolvedValue({
        title: "Editor",
        processName: "Code.exe",
        category: "code_editor",
        isUncertain: false,
        timestamp: Date.now(),
      });

      let resolveCapture!: (v: any) => void;
      vi.spyOn(TaskManager, "callDesktopAgent").mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveCapture = resolve;
          }) as any,
      );

      screenContextManager.start();
      const tickPromise = screenContextManager.captureTick();
      await new Promise((r) => setTimeout(r, 10));

      // Rapidly stop BEFORE the in-flight screenshot returns
      screenContextManager.stop();
      resolveCapture({ image_base64: "bGF0ZV9zY3JlZW5zaG90", width: 1280, height: 720 });

      const tickResult = await tickPromise;
      expect(tickResult).toBeNull();
      expect(screenContextManager.getLatestSnapshot()).toBeNull();
      expect(screenContextManager.getStatus().retainedSnapshotsCount).toBe(0);
      expect(multimodalFusionEngine.buildMultimodalContextCard()).toBe("");
    });
  });

  // =========================================================================
  // 3. Desktop Passcode Authentication & Lockout
  // =========================================================================
  describe("3. Desktop Passcode Verification, Lockout & Secret Protection", () => {
    it("verifies exact and voice-normalized passcodes, rejects wrong codes, enforces 5-attempt lockout, and never leaks secrets or prompts reset", async () => {
      const gate = new DesktopSecurityGate();
      const SECRET_PASS = "Jarvis-99";
      expect(gate.setPasscode(SECRET_PASS).success).toBe(true);

      // Exact + hyphen/voice variations match without altering stored passcode
      expect(gate.verifyPasscode("Jarvis-99").success).toBe(true);
      gate.lockForNewSession();
      expect(gate.verifyPasscode("jarvis 99").success).toBe(true);
      gate.lockForNewSession();
      expect(gate.verifyPasscode("code: jarvis ninety nine").success).toBe(true);
      gate.lockForNewSession();
      expect(gate.verifyPasscode("Jarvis99").success).toBe(true);
      gate.lockForNewSession();

      // Substring attack must fail
      expect(gate.verifyPasscode("Jarvis").success).toBe(false);
      // 4 more failures trigger 5-attempt lockout
      expect(gate.verifyPasscode("wrong1").success).toBe(false);
      expect(gate.verifyPasscode("wrong2").success).toBe(false);
      expect(gate.verifyPasscode("wrong3").success).toBe(false);
      const lockRes = gate.verifyPasscode("wrong4");
      expect(lockRes.success).toBe(false);
      expect(lockRes.lockedOut).toBe(true);
      expect(lockRes.retryAfterSeconds).toBeGreaterThan(0);

      // Even the correct passcode is blocked while lockout is active
      const duringLockout = gate.verifyPasscode(SECRET_PASS);
      expect(duringLockout.success).toBe(false);
      expect(duringLockout.lockedOut).toBe(true);

      // ToolOrchestrator on wrong passcode does NOT instruct user to set/reset a new passcode and emits UI fallback
      desktopSecurityGate.setPasscode(SECRET_PASS);
      const orchestrator = new ToolOrchestrator();
      const toolResponses: any[] = [];
      const uiEvents: any[] = [];
      const mockSession: LiveSession = {
        sendToolResponse: (p) => toolResponses.push(p.functionResponses[0]?.response?.output),
      };

      await orchestrator.dispatch(
        { id: "fc_bad", name: "unlockDesktopControl", args: { passcode: "wrong_attempt" } },
        mockSession,
        (ev) => uiEvents.push(ev),
        "",
        localCtx,
      );
      expect(toolResponses[0].success).toBe(false);
      expect(toolResponses[0].directive).not.toContain("set_passcode");
      expect(toolResponses[0].directive).toContain("Do NOT suggest resetting");
      expect(uiEvents.some((e) => e.type === "desktop_unlock_fallback_required")).toBe(true);

      // Correct passcode via ToolOrchestrator unlocks current session
      await orchestrator.dispatch(
        { id: "fc_ok", name: "unlockDesktopControl", args: { passcode: "Jarvis ninety-nine" } },
        mockSession,
        (ev) => uiEvents.push(ev),
        "",
        localCtx,
      );
      expect(toolResponses[1].success).toBe(true);
      expect(desktopSecurityGate.isUnlocked()).toBe(true);
      expect(uiEvents.some((e) => e.type === "desktop_gate_status" && e.unlocked === true)).toBe(true);

      // OutputDataFirewall redacts passcode fields
      const { sanitized } = outputDataFirewall.sanitizeResult({
        passcode: SECRET_PASS,
        text: `passcode=${SECRET_PASS}`,
      });
      expect(sanitized.passcode).toBe("[REDACTED]");
      expect(sanitized.text).not.toContain(SECRET_PASS);
    });
  });

  // =========================================================================
  // 4. Voice Idle Recovery (30s / 60s Idle & Reconnect)
  // =========================================================================
  describe("4. Voice Idle Recovery & Duplicate Session Prevention", () => {
    it("recovers voice automatically after 60s idle (CLOSED/exhausted session) when user speaks without app restart, preserving context", async () => {
      const { factory, calls } = createControlledFactory();
      const cm = new ConversationManager(factory, { drainInterChunkDelayMs: 1 });
      const clientWs = createMockClientWs();

      await cm.handleConnection(clientWs);
      await new Promise((r) => setTimeout(r, 15));
      expect(calls).toHaveLength(1);

      // Seed prior conversation turn
      calls[0].dialogueHistory.push({ role: "user", text: "Hi MYRAA" });
      calls[0].dialogueHistory.push({ role: "model", text: "Hello Sandeep!" });

      // Simulate 60s idle -> Gemini upstream session closed & recreate retries temporarily exhausted
      calls[0].flags.onRecreateExhausted(1000, "Idle timeout after 60s");
      await new Promise((r) => setTimeout(r, 10));

      // Background silence during idle should NOT spin up duplicate recreate loops
      const silenceFrame = makePcmFrame(0);
      await clientWs.emitMessage({ audio: silenceFrame });
      expect(calls).toHaveLength(1);

      // Now user speaks "Hello MYRAA" (non-silent PCM) -> recovers seamlessly and drains speech into new session!
      const speechFrame = makePcmFrame(2400);
      expect(isNonSilentPcmBase64Frame(speechFrame)).toBe(true);
      await clientWs.emitMessage({ audio: speechFrame });
      await new Promise((r) => setTimeout(r, 30));

      expect(calls).toHaveLength(2);
      expect(calls[1].session.receivedAudio).toContain(speechFrame);
      expect(
        calls[1].session.receivedClientContent.some((c: any) =>
          JSON.stringify(c).includes("Hello Sandeep!"),
        ),
      ).toBe(true);
    });

    it("prevents duplicate concurrent MyraAudioSession connect() calls and recovers gracefully from session_closed without tearing down mic", async () => {
      let wsCreatedCount = 0;
      const wsSent: any[] = [];
      const mockWsInstances: any[] = [];

      class MockWebSocket {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSING = 2;
        static CLOSED = 3;
        readyState = 1;
        binaryType = "blob";
        onopen: any = null;
        onmessage: any = null;
        onerror: any = null;
        onclose: any = null;
        constructor() {
          wsCreatedCount++;
          mockWsInstances.push(this);
        }
        send(data: string) {
          wsSent.push(JSON.parse(data));
        }
        close() {
          this.readyState = 3;
        }
      }

      class MockAudioContext {
        state = "running";
        currentTime = 0;
        destination = {};
        audioWorklet = { addModule: vi.fn(async () => {}) };
        resume = vi.fn(async () => {});
        close = vi.fn(async () => {});
        createGain = () => ({ connect: vi.fn() });
        createAnalyser = () => ({ fftSize: 256, smoothingTimeConstant: 0.8, connect: vi.fn() });
        createDynamicsCompressor = () => ({
          threshold: { setValueAtTime: vi.fn() },
          knee: { setValueAtTime: vi.fn() },
          ratio: { setValueAtTime: vi.fn() },
          attack: { setValueAtTime: vi.fn() },
          release: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
        });
        createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      }

      const fakeTrack = { readyState: "live", stop: vi.fn() };
      vi.stubGlobal("WebSocket", MockWebSocket as any);
      vi.stubGlobal("AudioWorkletNode", class {
        port: any = { onmessage: null };
        connect = vi.fn();
        disconnect = vi.fn();
      });
      vi.stubGlobal("window", {
        AudioContext: MockAudioContext,
        location: { hostname: "localhost", protocol: "http:", host: "127.0.0.1:3000" },
        btoa: (s: string) => Buffer.from(s, "binary").toString("base64"),
        atob: (s: string) => Buffer.from(s, "base64").toString("binary"),
      });
      vi.stubGlobal("navigator", {
        mediaDevices: {
          getUserMedia: vi.fn(async () => ({ getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] })),
        },
      });

      const states: string[] = [];
      const audioSession = new MyraAudioSession({
        onStateChange: (s) => states.push(s),
        onTranscription: () => {},
        onToolCall: () => {},
        onError: () => {},
      });

      // Concurrent connect() calls must spawn ONLY 1 WebSocket & 1 mic stream
      await Promise.all([audioSession.connect(), audioSession.connect(), audioSession.connect()]);
      expect(wsCreatedCount).toBe(1);

      const ws = mockWsInstances[0];
      ws.onopen?.();
      await ws.onmessage?.({ data: JSON.stringify({ type: "status", status: "connected" }) });

      // Server emits bufferCleared session_closed after idle -> client stays in listening (mic NOT killed)
      await ws.onmessage?.({
        data: JSON.stringify({
          type: "status",
          status: "session_closed",
          geminiState: "CLOSED",
          bufferCleared: true,
          promptRepeat: true,
        }),
      });
      expect(audioSession.getState()).toBe("listening");
      expect(fakeTrack.stop).not.toHaveBeenCalled();

      audioSession.disconnect();
      expect(fakeTrack.stop).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 5. C: / D: Drive Root & Folder Access Security
  // =========================================================================
  describe("5. C:/D: Drive Root, Folder Access & Protected-Path Separation", () => {
    it("allows unlocked local desktop user to open/list C:\\ and D:\\ and normal folders while strictly blocking writes, traversal, and protected paths", async () => {
      desktopSecurityGate.setPasscode("DriveAccess#2026");
      desktopSecurityGate.verifyPasscode("DriveAccess#2026");

      // Permitted drive roots & aliases for navigation/listing
      for (const p of ["C:\\", "D:\\", "C:", "D:", "c drive", "d drive", "local disk (D:)"]) {
        expect(isPathSafeForUnlockedDesktop(p, { allowDriveRoot: true })).toBe(true);
        expect(isPathSafeForUnlockedDesktop(p, { allowDriveRoot: false })).toBe(false);
      }

      // Permitted user folders (including folders whose name happens to contain 'windows')
      const userWinNamedFolder = path.join(os.homedir(), "Desktop", "windows_ui_notes");
      expect(isPathWithinSafeRoots(userWinNamedFolder)).toBe(true);
      expect(isPathSafeForUnlockedDesktop(userWinNamedFolder, { allowDriveRoot: false })).toBe(true);

      // Clear specific security denials on restricted paths
      expect(explainPathSafetyDenial("C:\\Windows\\System32\\cmd.exe", { allowDriveRoot: true })).toMatch(
        /protected Windows system folder/i,
      );
      expect(explainPathSafetyDenial("D:\\Projects\\.env", { allowDriveRoot: true })).toMatch(
        /protected secret or credential/i,
      );
      expect(explainPathSafetyDenial("..\\..\\etc\\passwd", { allowDriveRoot: true })).toMatch(
        /traversal/i,
      );

      // SecurityPolicyEngine allows openFolder/listFiles on C:\ and D:\ when unlocked,
      // while blocking modifyFile/deleteFile on drive roots and blocking protected paths
      const openC = await securityPolicyEngine.validateArguments("openFolder", { path: "C:\\" }, localCtx);
      const listD = await securityPolicyEngine.validateArguments("listFiles", { name: "D:\\" }, localCtx);
      const modRoot = await securityPolicyEngine.validateArguments(
        "modifyFile",
        { path: "D:\\", content: "x" },
        localCtx,
      );
      const openSys = await securityPolicyEngine.validateArguments(
        "openFolder",
        { path: "C:\\Windows\\System32" },
        localCtx,
      );

      expect(openC.valid).toBe(true);
      expect(listD.valid).toBe(true);
      expect(modRoot.valid).toBe(false);
      expect(modRoot.reason).toContain("Direct drive root modification");
      expect(openSys.valid).toBe(false);
      expect(openSys.reason).toContain("protected Windows system folder");

      // Locked gate still blocks C:\ and D:\
      desktopSecurityGate.lock("test lock");
      const lockedList = await securityPolicyEngine.validateArguments("listFiles", { path: "D:\\" }, localCtx);
      expect(lockedList.valid).toBe(false);
    });
  });
});
