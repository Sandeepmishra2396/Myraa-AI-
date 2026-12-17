/* ===========================================================================
 * MYRAA — Electron Desktop Production Shell (Mishtron Labs)
 * ---------------------------------------------------------------------------
 * Phase 13A-WIN.6: One-Click Windows App + Cloud/Local Hybrid Runtime
 *
 * Responsibilities:
 *   1. Enforce a single running instance (com.myraa.desktop).
 *   2. Determine an available local loopback port dynamically (3000..3019).
 *   3. Start the local MYRAA Node backend on 127.0.0.1:<PORT> and verify /health.
 *   4. Start the bundled native desktop control agent (myraa-agent.exe) on
 *      loopback 127.0.0.1:8765 solely for local OS control and verify /health.
 *   5. Load the local UI into BrowserWindow with zero terminal/npm needed.
 *   6. Handle offline resilience: starts cleanly without internet, keeping local
 *      device capabilities functional while marking cloud services OFFLINE.
 *   7. Implement auto-recovery with bounded retry/backoff for crashed children.
 *   8. Cleanly shut down all child processes on exit with zero orphan processes.
 * ========================================================================= */

'use strict';

const { app, BrowserWindow, Menu, shell, dialog, screen, ipcMain, session, desktopCapturer } = require('electron');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const crypto = require('crypto');
const { createPrivilegedIpcWrapper } = require('./IpcSecurityGate.cjs');

// Support custom isolated userData directory for fresh-install / upgrade testing
if (process.env.MYRAA_USER_DATA_DIR) {
  try {
    fs.mkdirSync(process.env.MYRAA_USER_DATA_DIR, { recursive: true });
    app.setPath('userData', process.env.MYRAA_USER_DATA_DIR);
  } catch {
    /* best-effort override */
  }
}

// Canonical desktop runtime environment markers
process.env.SORA_LAUNCHED_BY = 'electron';
process.env.MYRAA_LOCAL_DESKTOP = 'true';

// --- Constants & Production Cloud Configuration ------------------------------
const PRODUCTION_BACKEND_URL = (
  process.env.MYRAA_BACKEND_URL || 'https://myraa-ai-q0h3.onrender.com'
).replace(/\/+$/, '');
const SERVER_READY_TIMEOUT_MS = 40_000;

const APP_ROOT = app.isPackaged
  ? path.join(process.resourcesPath, 'app')
  : path.join(__dirname, '..');

const APP_ICON = path.join(APP_ROOT, 'assets', 'icon.ico');

// Runtime state
let localBackendPort = 3000;
let localBackendUrl = 'http://127.0.0.1:3000';
let serverOrigin = localBackendUrl;

/** @type {import('child_process').ChildProcess | null} */
let backendProcess = null;
/** @type {import('child_process').ChildProcess | null} */
let agentProcess = null;

/** @type {BrowserWindow | null} */
let mainWindow = null;
/** @type {BrowserWindow | null} */
let splashWindow = null;
/** @type {BrowserWindow | null} */
let floatingWindow = null;
let floatingWindowBounds = null;
let floatingAlwaysOnTop = true;
let isQuitting = false;

// Health & Diagnostic tracking
let isBackendHealthy = false;
let agentStatus = 'STARTING'; // 'ONLINE' | 'OFFLINE' | 'STARTING' | 'ERROR'
let agentToolCount = 0;
let agentVersion = '1.0.0';
let cloudStatus = 'CONNECTING'; // 'CONNECTED' | 'OFFLINE' | 'CONNECTING'
let backendRestartCount = 0;
let agentRestartCount = 0;
const MAX_CHILD_RESTARTS = 3;

/**
 * Scrubs credentials, API keys, or tokens before writing to log files.
 */
function sanitizeLogLine(raw) {
  return String(raw || '')
    .replace(/AIza[0-9A-Za-z_-]{30,}/g, 'AIzaSy...[REDACTED]')
    .replace(/AQ\.[0-9A-Za-z_-]{20,}/g, 'AQ....[REDACTED]')
    .replace(/myraa_(?:at|rt|rf)_[0-9A-Za-z_-]+/g, 'myraa_token_[REDACTED]')
    .replace(/Bearer\s+[0-9A-Za-z._-]+/gi, 'Bearer [REDACTED]');
}

function logElectron(message) {
  try {
    const dataDir = app.getPath('userData');
    const logsDir = path.join(dataDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const clean = sanitizeLogLine(message).trim();
    if (!clean) return;
    const line = `[${new Date().toISOString()}] ${clean}\n`;
    fs.appendFileSync(path.join(logsDir, 'electron.log'), line, 'utf-8');
  } catch {
    /* best-effort diagnostic logging */
  }
}

// ---------------------------------------------------------------------------
// Single-instance guard — second launches focus the existing window
// ---------------------------------------------------------------------------
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
  app.whenReady().then(bootstrap);
}

// ---------------------------------------------------------------------------
// Dynamic Local Port Selection (3000 -> 3001 -> ... -> 3019)
// ---------------------------------------------------------------------------
function testPortFreeOnHost(port, host) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => tester.close(() => resolve(true)));
    tester.listen({ port, host, exclusive: true });
  });
}

async function testPortFree(port, host = '127.0.0.1') {
  // Check both loopback and wildcard (0.0.0.0) with exclusive binding so Windows
  // does not report a port as free when another server listens on 0.0.0.0:port.
  const freeLocal = await testPortFreeOnHost(port, host);
  if (!freeLocal) return false;
  if (host !== '0.0.0.0') {
    const freeAny = await testPortFreeOnHost(port, '0.0.0.0');
    if (!freeAny) return false;
  }
  return true;
}

async function findAvailableLocalPort(startPort = 3000, endPort = 3019, host = '127.0.0.1') {
  for (let p = startPort; p <= endPort; p++) {
    const free = await testPortFree(p, host);
    if (free) {
      logElectron(`Dynamic port scan selected available local port: ${p}`);
      return p;
    }
  }
  logElectron(`Warning: No free port found in range ${startPort}-${endPort}, falling back to ${startPort}`);
  return startPort;
}

// ---------------------------------------------------------------------------
// Local Node Backend Lifecycle
// ---------------------------------------------------------------------------
function resolveServerBundlePath() {
  const candidates = [
    path.join(APP_ROOT, 'dist', 'server.cjs'),
    path.join(process.resourcesPath || '', 'app', 'dist', 'server.cjs'),
    path.join(__dirname, '..', 'dist', 'server.cjs'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function startLocalBackend(port, agentToken) {
  const serverScript = resolveServerBundlePath();
  if (!fs.existsSync(serverScript)) {
    logElectron(`Local backend bundle not found at ${serverScript}. Cannot start local backend process.`);
    return;
  }

  try {
    const dataDir = app.getPath('userData');
    const resolvedToken = agentToken || getDesktopAgentAuthToken();
    const launchSpec = resolveDesktopAgentLaunchSpec();
    const resolvedAgentExe = resolveDesktopAgentPath();
    logElectron(`Starting local MYRAA Node backend on 127.0.0.1:${port} (script: "${serverScript}")...`);

    // In both dev and packaged desktop app, process.execPath has full Node.js runtime embedded
    // via ELECTRON_RUN_AS_NODE=1. User needs NO node/npm installed!
    backendProcess = spawn(process.execPath, [serverScript], {
      cwd: APP_ROOT,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PORT: String(port),
        HOST: '127.0.0.1',
        NODE_ENV: 'production',
        SORA_LAUNCHED_BY: 'electron',
        MYRAA_LOCAL_DESKTOP: 'true',
        MYRAA_AGENT_MANAGED_BY_ELECTRON: '1',
        MYRAA_LOCAL_BACKEND_PORT: String(port),
        MYRAA_LOCAL_BACKEND_URL: `http://127.0.0.1:${port}`,
        MYRAA_DATA_DIR: dataDir,
        SORA_DATA_DIR: dataDir,
        MYRAA_AGENT_AUTH_TOKEN: resolvedToken,
        SORA_AGENT_AUTH_TOKEN: resolvedToken,
        ...(launchSpec && launchSpec.kind === 'exe' && fs.existsSync(resolvedAgentExe)
          ? { SORA_AGENT_EXE: resolvedAgentExe }
          : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    backendProcess.stdout?.on('data', (chunk) => {
      const msg = chunk.toString();
      logElectron(`[backend:out] ${msg}`);
    });

    backendProcess.stderr?.on('data', (chunk) => {
      const msg = chunk.toString();
      logElectron(`[backend:err] ${msg}`);
    });

    backendProcess.on('exit', (code, signal) => {
      logElectron(`Local backend process exited (code=${code}, signal=${signal})`);
      isBackendHealthy = false;
      backendProcess = null;

      // Auto-recovery with bounded retries if unexpected crash occurred
      if (!isQuitting && backendRestartCount < MAX_CHILD_RESTARTS) {
        backendRestartCount++;
        const backoffMs = backendRestartCount * 1000;
        logElectron(`Attempting auto-recovery of local backend (attempt ${backendRestartCount}/${MAX_CHILD_RESTARTS}) in ${backoffMs}ms...`);
        setTimeout(async () => {
          if (isQuitting) return;
          startLocalBackend(localBackendPort);
          try {
            await waitForLocalBackend(localBackendPort, 15000);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.loadURL(localBackendUrl);
            }
            broadcastSystemStatus();
          } catch (err) {
            logElectron(`Backend recovery attempt failed: ${err.message}`);
          }
        }, backoffMs);
      }
    });

    logElectron(`Local backend process spawned (PID=${backendProcess.pid})`);
  } catch (err) {
    logElectron(`Failed to spawn local backend process: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Polls local backend /health and strictly verifies port ownership.
 * Checks that response is HTTP 200 AND body JSON has service === 'myraa-backend'.
 */
function waitForLocalBackend(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  const targetUrl = `http://127.0.0.1:${port}/health`;

  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const req = http.get(targetUrl, (res) => {
        let rawBody = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { rawBody += chunk; });
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              const data = JSON.parse(rawBody);
              // Strict verification of port ownership
              if (data && data.service === 'myraa-backend') {
                logElectron(`Local backend verified at ${targetUrl} (service=${data.service}, uptime=${data.uptime}s)`);
                isBackendHealthy = true;
                resolve();
                return;
              }
            } catch {
              /* not MYRAA backend yet */
            }
          }

          if (Date.now() > deadline) {
            reject(new Error(`Port ${port} does not belong to MYRAA backend or returned HTTP ${res.statusCode}`));
          } else {
            setTimeout(tryOnce, 350);
          }
        });
      });

      req.on('error', (err) => {
        if (Date.now() > deadline) {
          reject(new Error(`Local backend unreachable at ${targetUrl}: ${err.message}`));
        } else {
          setTimeout(tryOnce, 350);
        }
      });

      req.setTimeout(2500, () => req.destroy());
    };
    tryOnce();
  });
}

// ---------------------------------------------------------------------------
// Bundled Native Desktop Agent Lifecycle (myraa-agent.exe / Python fallback)
// ---------------------------------------------------------------------------
let agentEnsurePromise = null;
let cachedAgentToken = null;
let spawnedAgentPid = null;

function resolveDesktopAgentPath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'agent', 'myraa-agent.exe'),
    path.join(APP_ROOT, 'agent_dist', 'myraa-agent', 'myraa-agent.exe'),
    path.join(__dirname, '..', 'agent_dist', 'myraa-agent', 'myraa-agent.exe'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function resolveDesktopAgentLaunchSpec() {
  const exePath = resolveDesktopAgentPath();
  // In packaged builds, prefer the bundled PyInstaller agent exe; in dev source mode,
  // prefer the live Python source runtime so desktop_agent edits and dependencies match.
  if (app.isPackaged && exePath && fs.existsSync(exePath)) {
    return { command: exePath, args: [], cwd: path.dirname(exePath), kind: 'exe' };
  }

  // Fallback to Python runtime when running from source or when bundled exe is unavailable
  const localAppData = process.env.LOCALAPPDATA || '';
  const pyCandidates = [
    process.env.SORA_PYTHON,
    localAppData ? path.join(localAppData, 'Programs', 'Python', 'Python314', 'python.exe') : '',
    localAppData ? path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe') : '',
    'python',
    'python3',
  ].filter(Boolean);

  for (const py of pyCandidates) {
    try {
      const res = spawnSync(py, ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 3000 });
      if (res.status === 0) {
        const runAgentPy = path.join(APP_ROOT, 'run_agent.py');
        const launchArgs = fs.existsSync(runAgentPy)
          ? [runAgentPy]
          : ['-m', 'uvicorn', 'desktop_agent.main:app', '--host', '127.0.0.1', '--port', '8765'];
        return { command: py, args: launchArgs, cwd: APP_ROOT, kind: 'python' };
      }
    } catch {
      /* continue */
    }
  }

  if (exePath && fs.existsSync(exePath)) {
    return { command: exePath, args: [], cwd: path.dirname(exePath), kind: 'exe' };
  }
  return null;
}

function getDesktopAgentAuthToken() {
  if (cachedAgentToken) {
    return cachedAgentToken;
  }
  if (process.env.MYRAA_AGENT_AUTH_TOKEN && process.env.MYRAA_AGENT_AUTH_TOKEN.trim()) {
    cachedAgentToken = process.env.MYRAA_AGENT_AUTH_TOKEN.trim();
    process.env.SORA_AGENT_AUTH_TOKEN = cachedAgentToken;
    return cachedAgentToken;
  }
  if (process.env.SORA_AGENT_AUTH_TOKEN && process.env.SORA_AGENT_AUTH_TOKEN.trim()) {
    cachedAgentToken = process.env.SORA_AGENT_AUTH_TOKEN.trim();
    process.env.MYRAA_AGENT_AUTH_TOKEN = cachedAgentToken;
    return cachedAgentToken;
  }

  let dataDir = '';
  try {
    dataDir = app.getPath('userData');
  } catch {
    dataDir = path.join(__dirname, '..', 'data');
  }

  const userKeyPath = path.join(dataDir, 'remote_secret.key');
  try {
    if (fs.existsSync(userKeyPath)) {
      const k = fs.readFileSync(userKeyPath, 'utf8').trim();
      if (k.length >= 32) {
        cachedAgentToken = k;
        process.env.MYRAA_AGENT_AUTH_TOKEN = k;
        process.env.SORA_AGENT_AUTH_TOKEN = k;
        return k;
      }
    }
  } catch {}

  try {
    const localKeyPath = path.join(__dirname, '..', 'data', 'remote_secret.key');
    if (fs.existsSync(localKeyPath)) {
      const k = fs.readFileSync(localKeyPath, 'utf8').trim();
      if (k.length >= 32) {
        cachedAgentToken = k;
        process.env.MYRAA_AGENT_AUTH_TOKEN = k;
        process.env.SORA_AGENT_AUTH_TOKEN = k;
        try {
          fs.mkdirSync(dataDir, { recursive: true });
          fs.writeFileSync(userKeyPath, k, { encoding: 'utf8', mode: 0o600 });
        } catch {}
        return k;
      }
    }
  } catch {}

  const token = crypto.randomBytes(32).toString('hex');
  cachedAgentToken = token;
  process.env.MYRAA_AGENT_AUTH_TOKEN = token;
  process.env.SORA_AGENT_AUTH_TOKEN = token;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(userKeyPath, token, { encoding: 'utf8', mode: 0o600 });
  } catch {}
  return token;
}

function httpGetJson(urlStr, headers = {}, timeoutMs = 2000) {
  return new Promise((resolve) => {
    try {
      const req = http.get(urlStr, { headers, timeout: timeoutMs }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch {}
          resolve({ statusCode: res.statusCode || 0, json });
        });
      });
      req.on('timeout', () => {
        req.destroy();
        resolve({ statusCode: 0, json: null });
      });
      req.on('error', () => {
        resolve({ statusCode: 0, json: null });
      });
    } catch {
      resolve({ statusCode: 0, json: null });
    }
  });
}

async function probeDesktopAgent(agentToken) {
  const health = await httpGetJson('http://127.0.0.1:8765/health', {}, 2000);
  const data = health.json;
  const healthOk = health.statusCode === 200 && Boolean(data && (data.status === 'ok' || data.status === 'online'));
  if (!healthOk) {
    return { healthOk: false, authOk: false, toolCount: 0, version: '1.0.0', statusCode: health.statusCode };
  }

  const tools = await httpGetJson(
    'http://127.0.0.1:8765/tools',
    { Authorization: `Bearer ${agentToken || getDesktopAgentAuthToken()}` },
    2000,
  );
  return {
    healthOk: true,
    authOk: tools.statusCode === 200,
    toolCount: data.tool_count || (Array.isArray(data.tools) ? data.tools.length : 0),
    version: data.version || '1.0.0',
    statusCode: tools.statusCode,
  };
}

function killPidSync(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 4000 });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch { /* best-effort */ }
}

function reclaimStaleDesktopAgentPortIfOwned() {
  if (agentProcess && !agentProcess.killed) {
    killPidSync(agentProcess.pid);
    agentProcess = null;
  }
  if (spawnedAgentPid) {
    killPidSync(spawnedAgentPid);
    spawnedAgentPid = null;
  }
  if (process.platform !== 'win32') return false;

  try {
    const ps = [
      "$conns = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue;",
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
    ].join(' ');
    const out = spawnSync('powershell', ['-NoProfile', '-Command', ps], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const pids = String(out.stdout || '')
      .split(/\r?\n/)
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0 && n !== process.pid);
    for (const pid of pids) {
      logElectron(`Reclaiming stale MYRAA desktop agent listener on 127.0.0.1:8765 (PID=${pid})...`);
      killPidSync(pid);
    }
    return pids.length > 0;
  } catch {
    return false;
  }
}

function spawnDesktopAgentChild() {
  const spec = resolveDesktopAgentLaunchSpec();
  if (!spec) {
    logElectron('No bundled myraa-agent.exe or Python runtime found; desktop agent unavailable.');
    agentStatus = 'OFFLINE';
    return false;
  }

  try {
    const dataDir = app.getPath('userData');
    const agentToken = getDesktopAgentAuthToken();
    agentStatus = 'STARTING';

    agentProcess = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: {
        ...process.env,
        MYRAA_AGENT_HOST: '127.0.0.1',
        MYRAA_AGENT_PORT: '8765',
        MYRAA_DATA_DIR: dataDir,
        SORA_DATA_DIR: dataDir,
        MYRAA_AGENT_HOST_MANAGED: '1',
        SORA_AGENT_HOST: '127.0.0.1',
        SORA_AGENT_PORT: '8765',
        SORA_DATA_DIR_FALLBACK: path.join(APP_ROOT, 'data'),
        MYRAA_AGENT_AUTH_TOKEN: agentToken,
        SORA_AGENT_AUTH_TOKEN: agentToken,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    spawnedAgentPid = agentProcess.pid || null;

    agentProcess.stdout?.on('data', (chunk) => {
      logElectron(`[agent:out] ${chunk.toString()}`);
    });

    agentProcess.stderr?.on('data', (chunk) => {
      logElectron(`[agent:err] ${chunk.toString()}`);
    });

    agentProcess.on('exit', (code, signal) => {
      logElectron(`Desktop agent exited (code=${code}, signal=${signal})`);
      if (agentProcess && spawnedAgentPid === agentProcess.pid) {
        spawnedAgentPid = null;
      }
      agentProcess = null;

      // Check synchronously next tick whether port 8765 is still validly owned or truly offline
      if (isQuitting) {
        agentStatus = 'OFFLINE';
        return;
      }

      agentStatus = 'OFFLINE';
      broadcastSystemStatus();

      if (agentRestartCount < MAX_CHILD_RESTARTS && !agentEnsurePromise) {
        agentRestartCount++;
        const backoffMs = agentRestartCount * 1200;
        logElectron(`Attempting auto-recovery of desktop agent (attempt ${agentRestartCount}/${MAX_CHILD_RESTARTS}) in ${backoffMs}ms...`);
        setTimeout(() => {
          if (isQuitting) return;
          ensureDesktopAgentStarted(false).catch((err) => {
            logElectron(`Agent recovery attempt failed: ${err instanceof Error ? err.message : String(err)}`);
          });
        }, backoffMs);
      }
    });

    logElectron(`Desktop agent spawned via ${spec.kind} (PID=${agentProcess.pid}, cmd="${spec.command}")`);
    return true;
  } catch (err) {
    logElectron(`Failed to spawn desktop agent: ${err instanceof Error ? err.message : String(err)}`);
    agentStatus = 'ERROR';
    return false;
  }
}

function startBundledDesktopAgent() {
  return spawnDesktopAgentChild();
}

async function waitForDesktopAgent(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  const agentToken = getDesktopAgentAuthToken();

  while (Date.now() <= deadline) {
    const probe = await probeDesktopAgent(agentToken);
    if (probe.healthOk && probe.authOk) {
      agentStatus = 'ONLINE';
      agentToolCount = probe.toolCount;
      agentVersion = probe.version;
      agentRestartCount = 0;
      logElectron(`Desktop agent verified ONLINE & authenticated on 127.0.0.1:8765 (${agentToolCount} tools)`);
      return true;
    }
    await new Promise((r) => setTimeout(r, 350));
  }

  const finalProbe = await probeDesktopAgent(agentToken);
  if (finalProbe.healthOk && !finalProbe.authOk) {
    logElectron(`Desktop agent on 127.0.0.1:8765 rejected auth (/tools HTTP ${finalProbe.statusCode}).`);
  } else {
    logElectron('Desktop agent health check timed out at http://127.0.0.1:8765/health');
  }
  agentStatus = 'ERROR';
  return false;
}

async function ensureDesktopAgentStarted(forceRecover = false) {
  if (agentEnsurePromise) {
    return agentEnsurePromise;
  }

  agentEnsurePromise = (async () => {
    const agentToken = getDesktopAgentAuthToken();
    if (!forceRecover) {
      const existing = await probeDesktopAgent(agentToken);
      if (existing.healthOk && existing.authOk) {
        agentStatus = 'ONLINE';
        agentToolCount = existing.toolCount;
        agentVersion = existing.version;
        broadcastSystemStatus();
        return true;
      }
      if (existing.healthOk && !existing.authOk) {
        logElectron(`Existing listener on 127.0.0.1:8765 failed auth verification (HTTP ${existing.statusCode}); reclaiming stale MYRAA agent.`);
        reclaimStaleDesktopAgentPortIfOwned();
        await new Promise((r) => setTimeout(r, 400));
      }
    } else {
      logElectron('Force-recovering desktop agent and synchronizing credentials...');
      reclaimStaleDesktopAgentPortIfOwned();
      await new Promise((r) => setTimeout(r, 400));
    }

    if (!agentProcess || agentProcess.killed) {
      const spawned = spawnDesktopAgentChild();
      if (!spawned) {
        broadcastSystemStatus();
        return false;
      }
    }

    const ready = await waitForDesktopAgent(12000);
    broadcastSystemStatus();
    return ready;
  })();

  try {
    return await agentEnsurePromise;
  } finally {
    agentEnsurePromise = null;
  }
}

// ---------------------------------------------------------------------------
// Cloud Services Connectivity Probe (Non-blocking, Offline Resilient)
// ---------------------------------------------------------------------------
function probeCloudConnectivity() {
  const targetUrl = `${PRODUCTION_BACKEND_URL}/health`;
  const client = targetUrl.startsWith('https:') ? https : http;

  try {
    const req = client.get(targetUrl, (res) => {
      res.resume();
      const prev = cloudStatus;
      cloudStatus = res.statusCode === 200 ? 'CONNECTED' : 'OFFLINE';
      if (prev !== cloudStatus) {
        logElectron(`Cloud connectivity state changed: ${prev} -> ${cloudStatus}`);
        broadcastSystemStatus();
      }
    });

    req.on('error', () => {
      const prev = cloudStatus;
      cloudStatus = 'OFFLINE';
      if (prev !== cloudStatus) {
        logElectron(`Cloud connectivity state changed: ${prev} -> OFFLINE (network unreachable)`);
        broadcastSystemStatus();
      }
    });

    req.setTimeout(4000, () => req.destroy());
  } catch {
    cloudStatus = 'OFFLINE';
  }
}

function waitForProductionBackend(timeoutMs = SERVER_READY_TIMEOUT_MS) {
  probeCloudConnectivity();
  return Promise.resolve(cloudStatus);
}

function broadcastSystemStatus() {
  const statusPayload = getSystemStatusPayload();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:system-status-updated', statusPayload);
  }
  if (floatingWindow && !floatingWindow.isDestroyed()) {
    floatingWindow.webContents.send('desktop:system-status-updated', statusPayload);
  }
}

function getSystemStatusPayload() {
  return {
    runtimeMode: 'DESKTOP_LOCAL',
    isDesktop: true,
    backend: isBackendHealthy ? 'LOCAL' : 'OFFLINE',
    backendUrl: localBackendUrl,
    localBackendPort,
    desktopAgent: agentStatus,
    desktopAgentUrl: 'http://127.0.0.1:8765',
    desktopAgentToolCount: agentToolCount,
    desktopAgentVersion: agentVersion,
    gemini: cloudStatus === 'CONNECTED' ? 'READY' : 'OFFLINE',
    cloudServices: cloudStatus,
    cloudUrl: PRODUCTION_BACKEND_URL,
    security: 'ACTIVE',
    isOfflineMode: cloudStatus === 'OFFLINE',
  };
}

// ---------------------------------------------------------------------------
// Clean Process Shutdown — Zero Orphan Processes Guaranteed
// ---------------------------------------------------------------------------
function stopAllProcesses() {
  isQuitting = true;

  // 1. Close windows
  try {
    if (floatingWindow && !floatingWindow.isDestroyed()) {
      floatingWindow.destroy();
    }
  } catch { /* best-effort */ }
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
  } catch { /* best-effort */ }

  // 2. Kill local Node backend process synchronously
  if (backendProcess && !backendProcess.killed) {
    try {
      logElectron(`Stopping local backend child process (PID=${backendProcess.pid})...`);
      killPidSync(backendProcess.pid);
    } catch { /* best-effort */ }
    backendProcess = null;
  }

  // 3. Kill desktop Python agent process synchronously
  if (agentProcess && !agentProcess.killed) {
    try {
      logElectron(`Stopping desktop agent child process (PID=${agentProcess.pid})...`);
      killPidSync(agentProcess.pid);
    } catch { /* best-effort */ }
    agentProcess = null;
  }
  if (spawnedAgentPid) {
    killPidSync(spawnedAgentPid);
    spawnedAgentPid = null;
  }

  // 4. Fallback cleanup by image name on Windows to prevent orphaned myraa-agent.exe
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/IM', 'myraa-agent.exe', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 4000 });
    } catch { /* best-effort */ }
  }
}

// ---------------------------------------------------------------------------
// Windows Management
// ---------------------------------------------------------------------------
function createSplashWindow() {
  splashWindow = new BrowserWindow({
    width: 420,
    height: 300,
    frame: false,
    transparent: true,
    resizable: false,
    center: true,
    show: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: '#00000000',
    icon: fs.existsSync(APP_ICON) ? APP_ICON : undefined,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  splashWindow.loadFile(path.join(__dirname, 'splash.html'));
  splashWindow.on('closed', () => (splashWindow = null));
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 940,
    minHeight: 600,
    show: false, // revealed on ready-to-show to prevent flash
    backgroundColor: '#0a0a0f',
    autoHideMenuBar: true,
    title: 'MYRAA',
    icon: fs.existsSync(APP_ICON) ? APP_ICON : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true,
      backgroundThrottling: false,
    },
  });

  Menu.setApplicationMenu(null);

  // SEC-05: Window Open Handler - Open external links in OS default browser and block internal API popups
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      const isLocal =
        parsed.origin === serverOrigin ||
        parsed.origin === localBackendUrl ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost';

      if (isLocal) {
        // Prevent child frames or popups from loading internal administrative endpoints in new windows
        if (parsed.pathname.startsWith('/api/')) {
          logElectron(`[Window Open Guard] Blocked popup targeting internal API: ${url}`);
          return { action: 'deny' };
        }
        return { action: 'allow' };
      }

      if (url.startsWith('http:') || url.startsWith('https:')) {
        shell.openExternal(url);
        return { action: 'deny' };
      }
    } catch {
      return { action: 'deny' };
    }
    return { action: 'deny' };
  });

  // SEC-05: Navigation Guard - Prevent top-level window redirection by untrusted remote frames
  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    try {
      const parsed = new URL(navigationUrl);
      const isLocal =
        parsed.origin === serverOrigin ||
        parsed.origin === localBackendUrl ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost';
      if (!isLocal) {
        event.preventDefault();
        logElectron(`[Navigation Guard] Blocked top-level navigation to external URL: ${navigationUrl}. Opening in OS default browser.`);
        shell.openExternal(navigationUrl);
      }
    } catch {
      event.preventDefault();
    }
  });

  // SEC-05: Frame Navigation Guard - Prevent child frames from navigating to file:// or privileged internal endpoints
  mainWindow.webContents.on('will-frame-navigate', (event) => {
    const frameUrl = event.url;
    if (frameUrl.startsWith('file:') && !frameUrl.startsWith(APP_ROOT)) {
      event.preventDefault();
      logElectron(`[Frame Guard] Blocked unauthorized file:// scheme navigation in frame: ${frameUrl}`);
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (splashWindow) splashWindow.close();
    if (!process.env.MYRAA_HEADLESS_SMOKE) {
      mainWindow?.show();
      mainWindow?.focus();
    }
  });

  // Automated smoke testing harness support
  if (process.env.MYRAA_SMOKE_TEST_OUT) {
    const outFile = process.env.MYRAA_SMOKE_TEST_OUT;
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const report = await mainWindow.webContents.executeJavaScript(`
            (async () => {
              const healthRes = await fetch('/health').then(r => r.json()).catch(e => ({ error: String(e) }));
              const configRes = await fetch('/api/config').then(r => r.json()).catch(e => ({ error: String(e) }));
              let agentResult = null;
              for (let i = 0; i < 5; i++) {
                if (window.myraa && window.myraa.executeDesktopTool) {
                  const res = await window.myraa.executeDesktopTool('systemInfo', {});
                  if (res && !res.error) {
                    agentResult = res;
                    break;
                  }
                  agentResult = res;
                }
                await new Promise(r => setTimeout(r, 600));
              }
              return {
                href: window.location.href,
                origin: window.location.origin,
                protocol: window.location.protocol,
                title: document.title,
                isDesktop: Boolean(window.myraa && window.myraa.isDesktop),
                runtimeMode: window.myraa ? window.myraa.runtimeMode : null,
                localBackendUrl: window.myraa ? window.myraa.localBackendUrl : null,
                localBackendPort: window.myraa ? window.myraa.localBackendPort : null,
                appVersion: window.myraa ? window.myraa.appVersion : null,
                health: healthRes,
                config: configRes,
                desktopAgentSystemInfo: agentResult,
              };
            })();
          `);
          fs.writeFileSync(outFile, JSON.stringify({
            ok: true,
            timestamp: new Date().toISOString(),
            execPath: process.execPath,
            userDataDir: app.getPath('userData'),
            isPackaged: app.isPackaged,
            localBackendPort,
            localBackendUrl,
            serverOrigin,
            agentStatus,
            cloudStatus,
            ...report,
          }, null, 2), 'utf-8');
        } catch (err) {
          fs.writeFileSync(outFile, JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }, null, 2), 'utf-8');
        } finally {
          isQuitting = true;
          app.quit();
        }
      }, 2500);
    });
  }

  mainWindow.on('close', (event) => {
    if (!isQuitting && floatingWindow && !floatingWindow.isDestroyed() && floatingWindow.isVisible()) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => (mainWindow = null));

  mainWindow.loadURL(serverOrigin);
}

function getSafeFloatingPosition(width, height) {
  const primaryDisplay = screen.getPrimaryDisplay();
  const { x: workX, y: workY, width: workW, height: workH } = primaryDisplay.workArea;

  if (floatingWindowBounds) {
    const clampedX = Math.max(workX, Math.min(floatingWindowBounds.x, workX + workW - width));
    const clampedY = Math.max(workY, Math.min(floatingWindowBounds.y, workY + workH - height));
    return { x: clampedX, y: clampedY };
  }

  return {
    x: workX + workW - width - 24,
    y: workY + workH - height - 24,
  };
}

function createFloatingWindow() {
  if (floatingWindow && !floatingWindow.isDestroyed()) {
    floatingWindow.show();
    floatingWindow.focus();
    return floatingWindow;
  }

  const width = 320;
  const height = 380;
  const pos = getSafeFloatingPosition(width, height);

  floatingWindow = new BrowserWindow({
    width,
    height,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: floatingAlwaysOnTop,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    hasShadow: false,
    title: 'MYRAA Companion',
    icon: fs.existsSync(APP_ICON) ? APP_ICON : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  floatingWindow.on('moved', () => {
    if (floatingWindow && !floatingWindow.isDestroyed()) {
      const [x, y] = floatingWindow.getPosition();
      floatingWindowBounds = { x, y };
    }
  });

  floatingWindow.on('closed', () => {
    floatingWindow = null;
  });

  floatingWindow.loadURL(`${serverOrigin}/?mode=floating`);
  return floatingWindow;
}

// ---------------------------------------------------------------------------
// IPC Handlers
// ---------------------------------------------------------------------------

// Execute native desktop agent tool on loopback 127.0.0.1:8765 (guarded by DesktopSecurityGate)
async function executeToolHandler(_event, payload) {
  let authorizedLocations = [];
  try {
    const grantsFile = path.join(app.getPath('userData'), 'location_grants.json');
    if (fs.existsSync(grantsFile)) {
      const parsed = JSON.parse(fs.readFileSync(grantsFile, 'utf8'));
      if (parsed && Array.isArray(parsed.grants)) {
        authorizedLocations = parsed.grants.map((g) => ({
          path: g.canonicalPath || g.path,
          type: g.type || 'folder',
          access: g.access || 'read',
        }));
      }
    }
  } catch {}

  const postExecute = async (tool, effectiveArgs, token) => {
    const res = await fetch('http://127.0.0.1:8765/execute', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        tool,
        args: effectiveArgs,
        unlocked_desktop: true,
        authorized_locations: authorizedLocations,
      }),
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  };

  try {
    const tool = String(payload?.tool || '');
    let effectiveArgs = payload?.args && typeof payload.args === 'object' ? { ...payload.args } : {};

    if (tool === 'openApplication') {
      const rawKey = String(effectiveArgs.name ?? effectiveArgs.app ?? effectiveArgs.application ?? '').trim().toLowerCase();
      const aliasMap = {
        'file manager': 'file explorer',
        'filemanager': 'file explorer',
        'explorer': 'file explorer',
        'files': 'file explorer',
        'windows explorer': 'file explorer',
        'vs code': 'vscode',
        'visual studio code': 'vscode',
        'code': 'vscode',
      };
      if (aliasMap[rawKey]) {
        if ('name' in effectiveArgs) effectiveArgs.name = aliasMap[rawKey];
        else if ('app' in effectiveArgs) effectiveArgs.app = aliasMap[rawKey];
        else if ('application' in effectiveArgs) effectiveArgs.application = aliasMap[rawKey];
        else effectiveArgs.name = aliasMap[rawKey];
      }
    }

    let agentToken = getDesktopAgentAuthToken();
    let attempt;
    try {
      attempt = await postExecute(tool, effectiveArgs, agentToken);
    } catch {
      attempt = { status: 0, data: null };
    }

    // Recover automatically once if agent restarted, dropped, or returned 401 token mismatch
    if (attempt.status === 401 || attempt.status === 0) {
      logElectron(`executeToolHandler(${tool}) received status=${attempt.status}; attempting single-flight desktop agent recovery...`);
      const recovered = await ensureDesktopAgentStarted(true);
      if (recovered) {
        agentToken = getDesktopAgentAuthToken();
        attempt = await postExecute(tool, effectiveArgs, agentToken);
      }
    }

    if (attempt.status === 401) {
      return {
        error: 'DESKTOP_AGENT_AUTH_ERROR: Internal desktop agent credential verification failed. Click Retry Desktop Agent in Runtime Diagnostics or restart MYRAA.',
      };
    }

    const data = attempt.data;
    if (data && data.ok) {
      return data.result ?? { result: 'Done.' };
    }
    return { error: data?.error || data?.detail || `Desktop agent error (${attempt.status})` };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function setupIpcHandlers() {
  // System status query
  ipcMain.handle('desktop:get-system-status', async () => {
    const probe = await probeDesktopAgent(getDesktopAgentAuthToken());
    if (probe.healthOk && probe.authOk) {
      agentStatus = 'ONLINE';
      agentToolCount = probe.toolCount;
      agentVersion = probe.version;
    } else if (agentStatus === 'ONLINE') {
      agentStatus = 'ERROR';
    }
    return getSystemStatusPayload();
  });

  // Manually retry starting desktop agent (force-recovers stale listeners cleanly)
  ipcMain.handle('desktop:retry-agent', async () => {
    logElectron('Renderer requested manual retry of desktop agent...');
    await ensureDesktopAgentStarted(true);
    return getSystemStatusPayload();
  });

  ipcMain.handle(
    'desktop:execute-tool',
    createPrivilegedIpcWrapper('desktop:execute-tool', executeToolHandler, {
      backendUrlProvider: () => localBackendUrl,
      allowedWindows: () => [mainWindow, floatingWindow],
      trustedOrigins: () => [
        localBackendUrl,
        PRODUCTION_BACKEND_URL,
        'http://localhost:5173',
        'http://127.0.0.1:5173',
      ],
      customGateProvider: typeof global.__myraaCustomGateProvider === 'function' ? global.__myraaCustomGateProvider : undefined,
    })
  );

  // Floating companion window controls
  ipcMain.on('floating:open', () => createFloatingWindow());
  ipcMain.on('floating:close', () => {
    if (floatingWindow && !floatingWindow.isDestroyed()) {
      floatingWindow.hide();
    }
  });
  ipcMain.on('floating:toggle', () => {
    if (!floatingWindow || floatingWindow.isDestroyed()) {
      createFloatingWindow();
    } else if (floatingWindow.isVisible()) {
      floatingWindow.hide();
    } else {
      floatingWindow.show();
      floatingWindow.focus();
    }
  });
  ipcMain.on('floating:focus-main', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
  ipcMain.on('floating:sync-state', (_event, state) => {
    if (floatingWindow && !floatingWindow.isDestroyed()) {
      floatingWindow.webContents.send('floating:state-updated', state);
    }
  });
  ipcMain.on('floating:request-state', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('floating:request-state');
    }
  });
  ipcMain.on('floating:toggle-mic', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('floating:toggle-mic');
    }
  });
  ipcMain.on('floating:set-always-on-top', (_event, val) => {
    floatingAlwaysOnTop = !!val;
    if (floatingWindow && !floatingWindow.isDestroyed()) {
      floatingWindow.setAlwaysOnTop(floatingAlwaysOnTop);
    }
  });
  ipcMain.on('floating:move-window', (_event, { dx, dy }) => {
    if (floatingWindow && !floatingWindow.isDestroyed()) {
      const [currX, currY] = floatingWindow.getPosition();
      const [w, h] = floatingWindow.getSize();
      const primaryDisplay = screen.getPrimaryDisplay();
      const { x: workX, y: workY, width: workW, height: workH } = primaryDisplay.workArea;

      const nextX = Math.max(workX, Math.min(currX + Math.round(dx), workX + workW - w));
      const nextY = Math.max(workY, Math.min(currY + Math.round(dy), workY + workH - h));

      floatingWindow.setPosition(nextX, nextY);
      floatingWindowBounds = { x: nextX, y: nextY };
    }
  });
  ipcMain.on('floating:context-menu', (event, currentSettings) => {
    if (!floatingWindow || floatingWindow.isDestroyed()) return;

    const menu = Menu.buildFromTemplate([
      {
        label: 'Return to Full App',
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      { type: 'separator' },
      {
        label: 'Always on Top',
        type: 'checkbox',
        checked: floatingAlwaysOnTop,
        click: (item) => {
          floatingAlwaysOnTop = item.checked;
          floatingWindow?.setAlwaysOnTop(floatingAlwaysOnTop);
          event.sender.send('floating:setting-changed', { alwaysOnTop: floatingAlwaysOnTop });
        },
      },
      {
        label: 'Transparent Background',
        type: 'checkbox',
        checked: !!currentSettings?.transparentBackground,
        click: (item) => {
          event.sender.send('floating:setting-changed', { transparentBackground: item.checked });
        },
      },
      { type: 'separator' },
      {
        label: 'Hide Floating Avatar',
        click: () => {
          floatingWindow?.hide();
        },
      },
      {
        label: 'Exit MYRAA',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);

    menu.popup({ window: floatingWindow });
  });
}

// ---------------------------------------------------------------------------
// Bootstrap Sequence
// ---------------------------------------------------------------------------
async function bootstrap() {
  app.setAppUserModelId('com.myraa.desktop');

  createSplashWindow();
  setupIpcHandlers();

  try {
    // 1. Determine available local port dynamically
    localBackendPort = await findAvailableLocalPort(3000, 3019, '127.0.0.1');
    localBackendUrl = `http://127.0.0.1:${localBackendPort}`;
    serverOrigin = localBackendUrl;

    // Export discovery variables for preload script
    process.env.MYRAA_LOCAL_BACKEND_PORT = String(localBackendPort);
    process.env.MYRAA_LOCAL_BACKEND_URL = localBackendUrl;

    // Grant media permissions to the local origin and production origin
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
      const url = webContents.getURL() || '';
      if (url.startsWith(serverOrigin) || url.startsWith('http://127.0.0.1') || url.startsWith(PRODUCTION_BACKEND_URL)) {
        if (['media', 'MediaKeySystem', 'geolocation', 'notifications', 'fullscreen', 'pointerLock', 'display-capture'].includes(permission)) {
          return callback(true);
        }
      }
      callback(false);
    });

    session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
        if (sources && sources.length > 0) {
          callback({ video: sources[0] });
        } else {
          callback({});
        }
      } catch (err) {
        logElectron(`getDisplayMedia error: ${err.message}`);
        callback({});
      }
    });

    // 1b. Resolve canonical shared Desktop Agent auth token BEFORE spawning backend or agent
    const agentToken = getDesktopAgentAuthToken();

    // 2. Start local Node backend (synchronized with canonical agentToken)
    startLocalBackend(localBackendPort, agentToken);

    // 3. Start or verify authenticated Desktop Agent (reclaiming any stale mismatched listener)
    const agentReadyPromise = ensureDesktopAgentStarted(false);

    // 4. Wait for local backend health check
    await waitForLocalBackend(localBackendPort, 30000);

    // 5. Wait for authenticated desktop agent readiness (non-fatal if offline, records diagnostic state)
    await agentReadyPromise;

    // 6. Non-blocking cloud connectivity check (offline resilience)
    waitForProductionBackend(SERVER_READY_TIMEOUT_MS);
    setInterval(probeCloudConnectivity, 30000);

    // 7. Load local UI into main window
    createMainWindow();
    logElectron(`MYRAA Desktop runtime initialized successfully at ${localBackendUrl}`);
  } catch (err) {
    logElectron(`Bootstrap error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    if (splashWindow) splashWindow.close();
    dialog.showErrorBox(
      'MYRAA failed to start',
      `Failed to initialize local MYRAA runtime:\n${err instanceof Error ? err.message : String(err)}`,
    );
    stopAllProcesses();
    app.quit();
  }
}

// ---------------------------------------------------------------------------
// App Lifecycle
// ---------------------------------------------------------------------------
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
});

app.on('window-all-closed', () => {
  if (floatingWindow && !floatingWindow.isDestroyed() && floatingWindow.isVisible()) {
    return;
  }
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  stopAllProcesses();
});

app.on('will-quit', () => {
  isQuitting = true;
  stopAllProcesses();
});

process.on('exit', stopAllProcesses);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    setupIpcHandlers,
    executeToolHandler,
  };
}
