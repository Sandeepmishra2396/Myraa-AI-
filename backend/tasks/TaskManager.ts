/**
 * MYRAA — TaskManager
 *
 * Owns everything related to the Python desktop agent subprocess:
 *   • DESKTOP_TOOLS   — the authoritative set of tool names routed to Python
 *   • spawnDesktopAgent   — auto-starts the Python backend
 *   • isDesktopAgentAlive — health probe
 *   • ensureDesktopAgent  — lazy verification + auto-start on first use
 *   • callDesktopAgent    — dispatches a tool call to the running agent
 *
 * State is module-level (single instance per process) to exactly replicate
 * the original server.ts behaviour.
 */

import crypto from "crypto";
import path from "path";
import { spawn, spawnSync, execSync } from "child_process";
import * as fs from "fs";
import { runtimeMetrics } from "../diagnostics/RuntimeObservability.ts";
import { DATA_DIR, getPersistentServerSecret } from "../server_paths.ts";
import { listLocationGrants } from "../security/PermissionManager.ts";

// Re-use the shared logger functions injected at startup.
// We accept them as function references so this module stays side-effect-free
// until wired up.
let _logCommand: (m: string) => void = () => {};
let _logStartup: (m: string) => void = () => {};
let _logError: (m: string) => void = () => {};
let _logJson: (
  level: "info" | "warn" | "error",
  event: string,
  data?: Record<string, unknown>,
) => void = () => {};

export function initTaskManagerLoggers(
  logCommand: (m: string) => void,
  logStartup: (m: string) => void,
  logError: (m: string) => void,
  logJson: (
    level: "info" | "warn" | "error",
    event: string,
    data?: Record<string, unknown>,
  ) => void,
): void {
  _logCommand = logCommand;
  _logStartup = logStartup;
  _logError = logError;
  _logJson = logJson;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
export const DESKTOP_AGENT_URL =
  process.env.DESKTOP_AGENT_URL || "http://127.0.0.1:8765";
export const DESKTOP_AGENT_TIMEOUT = 30_000; // ms (aligned with Planner DEFAULT_RETRY_POLICY.timeoutMs)

/**
 * Resolves the authentication bearer token for the desktop agent daemon.
 */
export function getDesktopAgentAuthToken(): string {
  if (process.env.MYRAA_AGENT_AUTH_TOKEN?.trim()) {
    return process.env.MYRAA_AGENT_AUTH_TOKEN.trim();
  }
  if (process.env.SORA_AGENT_AUTH_TOKEN?.trim()) {
    return process.env.SORA_AGENT_AUTH_TOKEN.trim();
  }
  return getPersistentServerSecret();
}

/**
 * The complete set of tool names routed to the Python desktop agent.
 * Kept in sync with desktop_agent/registry.py DESKTOP_TOOL_NAMES.
 */
export const DESKTOP_TOOLS: ReadonlySet<string> = new Set([
  // applications / websites / search
  "openApplication",
  "openInVsCode",
  "closeApplication",
  "openWebsite",
  "searchWeb",
  "searchYouTube",
  "searchGoogle",
  "searchGitHub",
  // files
  "createFile",
  "modifyFile",
  "readFile",
  "renameFile",
  "deleteFile",
  "moveFile",
  "openFolder",
  "openFile",
  "listFiles",
  "searchFiles",
  // pc control (volume + gated power)
  "volumeUp",
  "volumeDown",
  "muteToggle",
  "setVolume",
  "requestPowerAction",
  "executePowerAction",
  // windows
  "minimizeWindow",
  "maximizeWindow",
  "closeWindow",
  "switchApplication",
  // clipboard
  "copySelected",
  "pasteClipboard",
  "getClipboard",
  "clearClipboard",
  // screenshot / screen reading
  "takeScreenshot",
  "saveScreenshot",
  "analyzeScreenshot",
  "readScreen",
  // browser automation (Playwright — desktop-owned, separate from holographic UI)
  "desktopBrowserOpen",
  "desktopBrowserNavigate",
  "desktopBrowserOpenTab",
  "desktopBrowserCloseTab",
  "desktopBrowserSearch",
  "desktopBrowserClick",
  "desktopBrowserType",
  "desktopBrowserFillForm",
  "desktopBrowserGoBack",
  "desktopBrowserGoForward",
  "desktopBrowserScroll",
  // coding assistance
  "createPythonFile",
  "runPythonScript",
  "createProjectFolder",
  "writeCodeFile",
  "runShellCommand",
  // system information
  "systemInfo",
  "gpuInfo",
  "temperatureInfo",
  // brightness control (V2)
  "brightnessUp",
  "brightnessDown",
  "setBrightness",
  // Windows auto-start management (V2)
  "enableAutoStart",
  "disableAutoStart",
  "getAutoStartStatus",
]);

// ---------------------------------------------------------------------------
// Agent lifecycle state
// ---------------------------------------------------------------------------
let desktopAgentVerified = false;
let ensureDesktopAgentPromise: Promise<void> | null = null;
let managedAgentPid: number | null = null;

function killManagedAgentPidSync(pid: number | null): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 4000,
      });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    /* best-effort cleanup */
  }
}

function reclaimStaleDesktopAgentIfOwned(): boolean {
  if (managedAgentPid) {
    killManagedAgentPidSync(managedAgentPid);
    managedAgentPid = null;
  }
  if (process.platform !== "win32") return false;
  try {
    const port = (() => {
      try {
        return new URL(DESKTOP_AGENT_URL).port || "8765";
      } catch {
        return "8765";
      }
    })();
    const ps = [
      `$conns = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue;`,
      "foreach ($c in $conns) {",
      "  $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $c.OwningProcess) -ErrorAction SilentlyContinue;",
      "  if ($p) {",
      "    $cmd = [string]$p.CommandLine;",
      "    $name = [string]$p.Name;",
      "    if ($name -match 'myraa-agent' -or ($name -match '^python' -and ($cmd -match 'desktop_agent\\.main' -or $cmd -match 'run_agent\\.py'))) {",
      "      Write-Output $p.ProcessId;",
      "    }",
      "  }",
      "}",
    ].join(" ");
    const out = spawnSync("powershell", ["-NoProfile", "-Command", ps], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const pids = String(out.stdout || "")
      .split(/\r?\n/)
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0 && n !== process.pid);
    for (const pid of pids) {
      _logStartup(`AGENT_RECLAIM stale_pid=${pid} port=${port}`);
      killManagedAgentPidSync(pid);
    }
    return pids.length > 0;
  } catch {
    return false;
  }
}

export function shutdownManagedDesktopAgent(): void {
  if (managedAgentPid) {
    killManagedAgentPidSync(managedAgentPid);
    managedAgentPid = null;
  }
  desktopAgentVerified = false;
}

/**
 * Auto-spawn the Python desktop agent as a detached child process if it is not
 * already listening. Looks for the project's bundled Python interpreter first,
 * falling back to `python` / `python3` on PATH. Runs detached so it survives
 * even if MYRAA's node process is killed.
 */
export function spawnDesktopAgent(): void {
  const localAppData = process.env.LOCALAPPDATA || "";
  const tesseractCandidates = [
    process.env.TESSERACT_PATH,
    localAppData ? path.join(localAppData, "Programs", "Tesseract-OCR", "tesseract.exe") : "",
    "C:\\Program Files\\Tesseract-OCR\\tesseract.exe",
    "C:\\Program Files (x86)\\Tesseract-OCR\\tesseract.exe",
  ].filter(Boolean) as string[];

  const resolvedTesseract = tesseractCandidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });

  const agentEnv = {
    ...process.env,
    SORA_AGENT_HOST: "127.0.0.1",
    SORA_AGENT_PORT: "8765",
    MYRAA_AGENT_HOST: "127.0.0.1",
    MYRAA_AGENT_PORT: "8765",
    MYRAA_DATA_DIR: DATA_DIR,
    SORA_DATA_DIR: DATA_DIR,
    MYRAA_AGENT_AUTH_TOKEN: getDesktopAgentAuthToken(),
    SORA_AGENT_AUTH_TOKEN: getDesktopAgentAuthToken(),
    ...(resolvedTesseract ? { TESSERACT_PATH: resolvedTesseract } : {}),
  };

  // Preferred path (packaged app): a PyInstaller-frozen agent exe that embeds
  // its own Python runtime. Set by the Electron main process via SORA_AGENT_EXE.
  const frozenExe = process.env.SORA_AGENT_EXE;
  if (frozenExe && fs.existsSync(frozenExe)) {
    try {
      const child = spawn(frozenExe, [], {
        cwd: path.dirname(frozenExe),
        detached: false,
        stdio: "ignore",
        windowsHide: true,
        env: agentEnv,
      });
      managedAgentPid = child.pid ?? null;
      child.on("exit", () => {
        if (managedAgentPid === child.pid) managedAgentPid = null;
      });
      child.unref();
      _logStartup(`AGENT_SPAWN frozen exe pid=${child.pid} path=${frozenExe}`);
      console.log(`[Desktop Agent] Launched frozen agent (PID ${child.pid}).`);
      return;
    } catch (e: any) {
      _logError(`AGENT_SPAWN_FROZEN_FAILED: ${e?.message || e}`);
      // fall through to the Python path below
    }
  }

  // Development fallback: run the agent from source using a local Python.
  const candidates = [
    process.env.SORA_PYTHON,
    path.join(localAppData, "Programs", "Python", "Python314", "python.exe"),
    path.join(localAppData, "Programs", "Python", "Python311", "python.exe"),
    "C:\\Users\\SANDEEP\\AppData\\Local\\Programs\\Python\\Python314\\python.exe",
    "C:\\Users\\MSI\\AppData\\Local\\Programs\\Python\\Python311\\python.exe",
    "python",
    "python3",
  ].filter(Boolean) as string[];
  const py = candidates.find((p) => {
    try {
      execSync(`"${p}" --version`, { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
  if (!py) {
    console.warn(
      "[Desktop Agent] No frozen agent and no Python interpreter found; desktop control unavailable.",
    );
    _logError(
      "AGENT_SPAWN_NO_RUNTIME: neither SORA_AGENT_EXE nor Python available",
    );
    return;
  }
  try {
    const child = spawn(
      py,
      [
        "-m",
        "uvicorn",
        "desktop_agent.main:app",
        "--host",
        "127.0.0.1",
        "--port",
        "8765",
      ],
      {
        cwd: process.cwd(),
        detached: false,
        stdio: "ignore",
        windowsHide: true,
        env: agentEnv,
      },
    );
    managedAgentPid = child.pid ?? null;
    child.on("exit", () => {
      if (managedAgentPid === child.pid) managedAgentPid = null;
    });
    child.unref();
    _logStartup(`AGENT_SPAWN python pid=${child.pid}`);
    console.log(
      `[Desktop Agent] Auto-spawned via Python (PID ${child.pid}).`,
    );
  } catch (e: any) {
    console.warn(`[Desktop Agent] Auto-spawn failed: ${e?.message || e}`);
    _logError(`AGENT_SPAWN_PYTHON_FAILED: ${e?.message || e}`);
  }
}

/**
 * Probe the desktop agent /health endpoint. Returns true if it responds 200.
 */
export async function isDesktopAgentAlive(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(`${DESKTOP_AGENT_URL}/health`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Probe both unauthenticated /health AND authenticated /tools on the desktop agent.
 * Prevents mistakenly marking a stale/token-mismatched listener as ready.
 */
export async function verifyDesktopAgentAuth(): Promise<{
  healthOk: boolean;
  authOk: boolean;
  statusCode?: number;
}> {
  if (!(await isDesktopAgentAlive())) {
    return { healthOk: false, authOk: false };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(`${DESKTOP_AGENT_URL}/tools`, {
      headers: { Authorization: `Bearer ${getDesktopAgentAuthToken()}` },
      signal: controller.signal,
    });
    clearTimeout(timer);
    return { healthOk: true, authOk: res.ok, statusCode: res.status };
  } catch {
    return { healthOk: true, authOk: false };
  }
}

/**
 * Ensure the desktop agent is running and authenticated with single-flight lock.
 * When a stale/token-mismatched MYRAA agent occupies 127.0.0.1:8765, reclaims and respawns cleanly.
 */
export async function ensureDesktopAgent(forceRecover = false): Promise<void> {
  if (ensureDesktopAgentPromise) {
    return ensureDesktopAgentPromise;
  }

  ensureDesktopAgentPromise = (async () => {
    // When launched by Electron main, wait for Electron's managed boot spawn & stale-port reclamation
    // before attempting an independent backend spawn, preventing dual-spawn races.
    if (!forceRecover && process.env.MYRAA_AGENT_MANAGED_BY_ELECTRON === "1") {
      for (let i = 0; i < 28; i++) {
        const check = await verifyDesktopAgentAuth();
        if (check.healthOk && check.authOk) {
          desktopAgentVerified = true;
          return;
        }
        await new Promise((r) => setTimeout(r, 350));
      }
    }

    const initial = await verifyDesktopAgentAuth();
    if (!forceRecover && initial.healthOk && initial.authOk) {
      desktopAgentVerified = true;
      return;
    }

    if ((initial.healthOk && !initial.authOk) || forceRecover) {
      console.warn(
        `[Desktop Agent] Listener on ${DESKTOP_AGENT_URL} failed auth check (status=${initial.statusCode ?? "unknown"}). Reclaiming stale agent...`,
      );
      reclaimStaleDesktopAgentIfOwned();
      await new Promise((r) => setTimeout(r, 400));
    } else {
      console.log("[Desktop Agent] Not detected. Auto-starting...");
    }

    spawnDesktopAgent();
    for (let i = 1; i <= 20; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const check = await verifyDesktopAgentAuth();
      if (check.healthOk && check.authOk) {
        desktopAgentVerified = true;
        console.log(`[Desktop Agent] Online & authenticated after ${i}s — ready.`);
        return;
      }
    }
    console.warn(
      "[Desktop Agent] Did not come online/authenticated within 20s. Desktop control will be unavailable.",
    );
  })();

  try {
    return await ensureDesktopAgentPromise;
  } finally {
    ensureDesktopAgentPromise = null;
  }
}

const activeControllers = new Set<AbortController>();
const activeExecutionIds = new Set<string>();

/**
 * Best-effort authenticated cancellation RPC to the local Python desktop agent
 * so aborted or timed-out subprocesses terminate cleanly without lingering orphans.
 */
function notifyDesktopAgentCancel(executionId?: string, cancelAll = false): void {
  if (!desktopAgentVerified && activeExecutionIds.size === 0) return;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1500);
  if (typeof (t as any).unref === "function") (t as any).unref();
  fetch(`${DESKTOP_AGENT_URL}/cancel`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getDesktopAgentAuthToken()}`,
    },
    body: JSON.stringify(cancelAll ? { all: true } : { execution_id: executionId }),
    signal: ctrl.signal,
  })
    .catch(() => { /* best effort when agent offline or in unit tests */ })
    .finally(() => clearTimeout(t));
}

/** Abort all currently executing desktop tool requests immediately. */
export function abortAllDesktopExecutions(): void {
  for (const controller of activeControllers) {
    try { controller.abort(); } catch { /* ignore */ }
  }
  activeControllers.clear();
  if (activeExecutionIds.size > 0 || desktopAgentVerified) {
    notifyDesktopAgentCancel(undefined, true);
  }
  activeExecutionIds.clear();
  console.log("[TaskManager] Aborted all active desktop agent executions.");
}

/**
 * Dispatch a tool call to the Python desktop agent.
 * Lazy-ensures the agent is running on the first call.
 */
export async function callDesktopAgent(
  tool: string,
  args: Record<string, unknown>,
  options?: { signal?: AbortSignal; timeoutMs?: number; unlockedDesktop?: boolean },
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  if (options?.signal?.aborted) {
    return { ok: false, error: "Desktop tool execution aborted by cancellation or Emergency Stop." };
  }

  // Normalize common application aliases so both source and frozen PyInstaller desktop agents
  // resolve them identically (e.g., "file manager" -> "file explorer", "vs code" -> "vscode").
  let effectiveTool = tool;
  let effectiveArgs = args;
  if (tool === "openApplication" && args && typeof args === "object") {
    const rawKey = String(args.name ?? args.app ?? args.application ?? "").trim().toLowerCase();
    const aliasMap: Record<string, string> = {
      "file manager": "file explorer",
      "filemanager": "file explorer",
      "explorer": "file explorer",
      "files": "file explorer",
      "windows explorer": "file explorer",
      "this pc": "file explorer",
      "my computer": "file explorer",
      "pc": "file explorer",
      "vs code": "vscode",
      "visual studio code": "vscode",
      "code": "vscode",
      "google chrome": "chrome",
      "browser": "chrome",
      "microsoft edge": "edge",
      "ms edge": "edge",
      "calculator": "calculator",
      "calc": "calculator",
      "task manager": "task manager",
      "taskmanager": "task manager",
      "taskmgr": "task manager",
      "terminal": "terminal",
      "windows terminal": "terminal",
      "cmd": "cmd",
      "command prompt": "cmd",
      "powershell": "powershell",
      "paint": "paint",
      "mspaint": "paint",
      "settings": "settings",
      "telegram": "telegram",
      "telegram desktop": "telegram",
      "tg": "telegram",
      "whatsapp": "whatsapp",
      "whats app": "whatsapp",
      "whatsapp desktop": "whatsapp",
      "wa": "whatsapp",
    };

    if (aliasMap[rawKey]) {
      effectiveArgs = { ...args };
      if ("name" in effectiveArgs) effectiveArgs.name = aliasMap[rawKey];
      else if ("app" in effectiveArgs) effectiveArgs.app = aliasMap[rawKey];
      else if ("application" in effectiveArgs) effectiveArgs.application = aliasMap[rawKey];
      else effectiveArgs.name = aliasMap[rawKey];
    }
  } else if (tool === "openFolder" && args && typeof args === "object") {
    const rawPath = String(args.path ?? args.name ?? args.folder ?? "").trim().toLowerCase();
    if (
      !rawPath ||
      [
        "file manager",
        "filemanager",
        "file explorer",
        "explorer",
        "files",
        "windows explorer",
        "this pc",
        "my computer",
      ].includes(rawPath)
    ) {
      effectiveTool = "openApplication";
      effectiveArgs = { name: "file explorer" };
    }
  }

  if (!desktopAgentVerified) {
    await ensureDesktopAgent();
  }
  if (options?.signal?.aborted) {
    return { ok: false, error: "Desktop tool execution aborted by cancellation or Emergency Stop." };
  }

  const executionId = crypto.randomUUID();
  const controller = new AbortController();
  activeControllers.add(controller);
  activeExecutionIds.add(executionId);
  const startRpcMs = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = () => {
    try {
      controller.abort();
    } catch { /* ignore */ }
    notifyDesktopAgentCancel(executionId, false);
  };
  if (options?.signal) {
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    _logCommand(`EXECUTE ${effectiveTool} ${JSON.stringify(effectiveArgs)}`);
    _logJson("info", "tool_execute", { tool: effectiveTool, executionId, args: effectiveArgs });
    const rawTimeoutSec =
      typeof effectiveArgs?.timeout === "number" && Number.isFinite(effectiveArgs.timeout)
        ? Math.max(1, Math.min(120, Math.floor(effectiveArgs.timeout)))
        : undefined;
    const baseTimeoutMs =
      typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
        ? Math.max(500, options.timeoutMs)
        : DESKTOP_AGENT_TIMEOUT;
    const rpcTimeoutMs =
      rawTimeoutSec !== undefined
        ? Math.min(130_000, Math.max(baseTimeoutMs, (rawTimeoutSec + 5) * 1000))
        : baseTimeoutMs;
    timer = setTimeout(() => {
      try {
        controller.abort();
      } catch { /* ignore */ }
      notifyDesktopAgentCancel(executionId, false);
    }, rpcTimeoutMs);
    if (typeof (timer as any).unref === "function") (timer as any).unref();

    const executeOnce = () => {
      let authorizedLocations: Array<{ path: string; type: string; access: string }> = [];
      try {
        authorizedLocations = listLocationGrants().map((g) => ({
          path: g.canonicalPath,
          type: g.type,
          access: g.access,
        }));
      } catch {
        authorizedLocations = [];
      }
      return fetch(`${DESKTOP_AGENT_URL}/execute`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${getDesktopAgentAuthToken()}`,
          "X-Execution-Id": executionId,
        },
        body: JSON.stringify({
          tool: effectiveTool,
          args: effectiveArgs,
          execution_id: executionId,
          unlocked_desktop: Boolean(options?.unlockedDesktop),
          authorized_locations: authorizedLocations,
        }),
        signal: controller.signal,
      });
    };

    let res = await executeOnce();
    if (res.status === 401 && !options?.signal?.aborted) {
      _logError(`AGENT_HTTP_401 ${tool}: attempting single-flight credential recovery...`);
      desktopAgentVerified = false;
      await ensureDesktopAgent(true);
      if (!options?.signal?.aborted) {
        res = await executeOnce();
      }
    }

    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }

    if (res.status === 401) {
      runtimeMetrics.incrementCounter("desktop_agent_rpc_errors_total");
      _logError(`AGENT_HTTP_401_PERSISTENT ${tool}: internal desktop agent token mismatch after recovery.`);
      return {
        ok: false,
        error:
          "DESKTOP_AGENT_AUTH_ERROR: Internal Desktop Agent credential verification failed after recovery. Do NOT ask the user for any authorization token, Bearer token, or secret. Ask the user to click 'Retry Desktop Agent' in Runtime Diagnostics or restart MYRAA.",
      };
    }

    if (!res.ok) {
      runtimeMetrics.incrementCounter("desktop_agent_rpc_errors_total");
      const text = await res.text().catch(() => "");
      _logError(`AGENT_HTTP_${res.status} ${tool}: ${text.substring(0, 200)}`);
      _logJson("error", "tool_error", {
        tool,
        http_status: res.status,
        error: text.substring(0, 200),
      });
      return {
        ok: false,
        error: `Desktop agent HTTP ${res.status}: ${text}`,
      };
    }
    const result = await res.json();
    const rpcDurationMs = Date.now() - startRpcMs;
    runtimeMetrics.recordTiming("desktop_agent_rpc_duration_ms", rpcDurationMs);
    _logJson("info", "tool_done", { tool, ok: result?.ok, durationMs: rpcDurationMs });
    return result;
  } catch (err: any) {
    runtimeMetrics.incrementCounter("desktop_agent_rpc_errors_total");
    desktopAgentVerified = false; // mark stale so next call retries the spawn

    const isAbort = err?.name === "AbortError" || options?.signal?.aborted || controller.signal.aborted;
    const msg =
      isAbort
        ? "Desktop agent timed out or aborted by cancellation/emergency stop."
        : "DESKTOP_AGENT_UNAVAILABLE: Desktop Agent is not running or unreachable on 127.0.0.1:8765. Click 'Retry Desktop Agent' in Runtime Diagnostics or start MYRAA Desktop.";
    _logError(`AGENT_UNREACHABLE ${tool}: ${msg}`);
    _logJson("error", "tool_unreachable", { tool, error: msg });
    return { ok: false, error: msg };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (options?.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
    activeControllers.delete(controller);
    activeExecutionIds.delete(executionId);
  }
}

/**
 * Explicitly invokes the authenticated Python Desktop Agent `/system/theme` endpoint
 * to read or switch Windows OS Light/Dark theme safely.
 */
export async function setWindowsSystemTheme(
  mode: "light" | "dark" | "toggle" | "status",
  options?: { unlockedDesktop?: boolean },
): Promise<{ ok: boolean; result?: any; error?: string }> {
  if (!options?.unlockedDesktop) {
    return {
      ok: false,
      error: "DESKTOP_GATE_LOCKED: Desktop control passcode verification is required before modifying Windows theme.",
    };
  }
  if (!desktopAgentVerified) {
    await ensureDesktopAgent();
  }
  const doPost = () =>
    fetch(`${DESKTOP_AGENT_URL}/system/theme`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${getDesktopAgentAuthToken()}`,
      },
      body: JSON.stringify({
        mode,
        unlocked_desktop: true,
      }),
    });

  try {
    let res = await doPost();
    if (res.status === 401) {
      desktopAgentVerified = false;
      await ensureDesktopAgent(true);
      res = await doPost();
    }
    if (res.status === 401) {
      return {
        ok: false,
        error: "DESKTOP_AGENT_AUTH_ERROR: Internal desktop agent credential verification failed.",
      };
    }
    const json = (await res.json().catch(() => ({}))) as any;
    if (!json.ok) {
      return { ok: false, error: json.error || `Windows theme error (HTTP ${res.status})` };
    }
    return { ok: true, result: json.result };
  } catch (err: any) {
    return { ok: false, error: err?.message || "Windows theme agent call failed." };
  }
}

export interface DesktopBrowserDomSnapshot {
  url?: string;
  title?: string;
  html?: string;
  visibleText?: string;
  extractedFrom?: string;
}

/**
 * Fetch the active Playwright page's live DOM and visible text via the authenticated
 * `/browser/extract` desktop agent endpoint without spinning up a new process when offline.
 */
export async function extractDesktopBrowserDom(
  selector?: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; dom?: DesktopBrowserDomSnapshot; error?: string }> {
  if (signal?.aborted) {
    return { ok: false, error: "Aborted" };
  }

  const isCloud =
    (process.env.NODE_ENV === "production" || Boolean(process.env.RENDER)) &&
    process.env.SORA_LAUNCHED_BY !== "electron" &&
    process.env.MYRAA_LOCAL_DESKTOP !== "true";
  if (isCloud) {
    return { ok: false, error: "Direct DOM extract endpoint unavailable in cloud mode." };
  }

  const controller = new AbortController();
  activeControllers.add(controller);
  if (signal) {
    signal.addEventListener("abort", () => controller.abort(), { once: true });
  }

  try {
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`${DESKTOP_AGENT_URL}/browser/extract`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${getDesktopAgentAuthToken()}`,
      },
      body: JSON.stringify(selector ? { selector } : {}),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return { ok: false, error: `Desktop agent HTTP ${res.status}: ${errText.slice(0, 160)}` };
    }

    const payload = (await res.json()) as {
      ok?: boolean;
      result?: DesktopBrowserDomSnapshot;
      error?: string;
    };
    if (!payload?.ok || !payload.result) {
      return { ok: false, error: payload?.error || "Empty DOM extract response" };
    }

    return { ok: true, dom: payload.result };
  } catch (err: any) {
    return { ok: false, error: err?.message || "Desktop browser extract unavailable" };
  } finally {
    activeControllers.delete(controller);
  }
}
