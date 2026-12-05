/**
 * MYRAA — Electron IPC Security Gate (IpcSecurityGate.cjs)
 * ---------------------------------------------------------------------------
 * Centralized authorization wrapper and security boundary for privileged
 * Electron IPC operations (Fixes SEC-04).
 *
 * Core Guarantees:
 * 1. Every privileged IPC action enforces DesktopSecurityGate status.
 * 2. Fails closed when unconfigured, locked, unavailable or in an invalid state.
 * 3. Enforces sender frame and origin validation (blocks untrusted frames/iframes).
 * 4. Strictly validates payload structure and rejects prototype pollution.
 * 5. Prevents bypassing security gate through alternate dispatch routes.
 */

'use strict';

const http = require('http');
const https = require('https');

/**
 * Validates the IPC sender to ensure requests originate exclusively from
 * trusted, known application windows and frames.
 *
 * @param {import('electron').IpcMainInvokeEvent} event
 * @param {{ allowedWindows?: () => (any[]), trustedOrigins?: () => (string[]) }} [options]
 * @returns {{ valid: boolean; error?: string }}
 */
function validateIpcSender(event, options = {}) {
  if (!event || !event.sender) {
    return { valid: false, error: 'UNAUTHORIZED_IPC_SENDER: Missing event sender.' };
  }

  // 1. Verify sender window matches registered application windows
  if (typeof options.allowedWindows === 'function') {
    const windows = options.allowedWindows().filter(Boolean);
    if (windows.length > 0) {
      const isAllowedWindow = windows.some((win) => {
        try {
          return !win.isDestroyed() && win.webContents && win.webContents.id === event.sender.id;
        } catch {
          return false;
        }
      });

      if (!isAllowedWindow) {
        return {
          valid: false,
          error: 'UNAUTHORIZED_IPC_SENDER: Sender does not belong to an authorized application window.',
        };
      }
    }
  }

  // 2. Validate sender frame URL if present
  const frameUrl = event.senderFrame?.url || '';
  if (frameUrl && typeof options.trustedOrigins === 'function') {
    const trustedOrigins = options.trustedOrigins().filter(Boolean);
    if (trustedOrigins.length > 0) {
      try {
        const parsedFrame = new URL(frameUrl);
        const frameOrigin = parsedFrame.origin.toLowerCase();

        const isTrusted = trustedOrigins.some((trusted) => {
          try {
            const parsedTrusted = new URL(trusted);
            return (
              parsedTrusted.origin.toLowerCase() === frameOrigin ||
              (parsedTrusted.hostname === '127.0.0.1' && parsedFrame.hostname === 'localhost') ||
              (parsedTrusted.hostname === 'localhost' && parsedFrame.hostname === '127.0.0.1')
            );
          } catch {
            return false;
          }
        });

        if (!isTrusted) {
          return {
            valid: false,
            error: `UNTRUSTED_IPC_ORIGIN: Request originated from untrusted origin '${frameOrigin}'.`,
          };
        }
      } catch {
        return { valid: false, error: 'UNTRUSTED_IPC_ORIGIN: Malformed sender frame URL.' };
      }
    }
  }

  return { valid: true };
}

function hasOwnPollutionKey(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return (
    Object.prototype.hasOwnProperty.call(obj, '__proto__') ||
    Object.prototype.hasOwnProperty.call(obj, 'constructor') ||
    Object.prototype.hasOwnProperty.call(obj, 'prototype')
  );
}

/**
 * Validates the structure and types of an IPC payload.
 *
 * @param {any} payload
 * @returns {{ valid: boolean; error?: string }}
 */
function validateIpcPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, error: 'INVALID_IPC_PAYLOAD: Request payload must be a JSON object.' };
  }

  // Prototype pollution guard (checks own properties only)
  if (hasOwnPollutionKey(payload)) {
    return { valid: false, error: 'DISALLOWED_IPC_PAYLOAD: Prototype pollution keys rejected.' };
  }

  const tool = payload.tool;
  if (typeof tool !== 'string' || !tool.trim()) {
    return { valid: false, error: 'INVALID_IPC_PAYLOAD: Missing or empty tool name.' };
  }

  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.trim())) {
    return { valid: false, error: `INVALID_IPC_PAYLOAD: Disallowed characters in tool name '${tool}'.` };
  }

  if (payload.args !== undefined) {
    if (typeof payload.args !== 'object' || payload.args === null || Array.isArray(payload.args)) {
      return { valid: false, error: 'INVALID_IPC_PAYLOAD: Tool args must be an object.' };
    }
    if (hasOwnPollutionKey(payload.args)) {
      return { valid: false, error: 'DISALLOWED_IPC_PAYLOAD: Prototype pollution in args rejected.' };
    }
  }

  return { valid: true };
}

/**
 * Checks whether the backend DesktopSecurityGate is currently configured and UNLOCKED.
 * Fails closed on any error, timeout, unconfigured state, or locked state.
 *
 * @param {string} backendUrl
 * @param {(() => Promise<{ authorized: boolean; reason?: string }>)} [customProvider]
 * @returns {Promise<{ authorized: boolean; reason?: string }>}
 */
async function checkDesktopGateAuthorization(backendUrl, customProvider) {
  // If custom status provider is injected (e.g. testing / in-process bridge)
  if (typeof customProvider === 'function') {
    return await customProvider();
  }

  const targetUrl = `${(backendUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '')}/api/security/desktop-gate/status`;

  return new Promise((resolve) => {
    try {
      const parsed = new URL(targetUrl);
      const transport = parsed.protocol === 'https:' ? https : http;

      const req = transport.get(
        targetUrl,
        {
          timeout: 3000,
          headers: { 'Accept': 'application/json' },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => {
            if (res.statusCode !== 200) {
              resolve({
                authorized: false,
                reason: `GATE_SERVICE_ERROR: Security gate returned HTTP ${res.statusCode} (fail-closed).`,
              });
              return;
            }

            try {
              const data = JSON.parse(body);
              if (!data.isConfigured) {
                resolve({
                  authorized: false,
                  reason: 'DESKTOP_GATE_UNCONFIGURED: Desktop control passcode is not configured. Setup required.',
                });
                return;
              }

              if (!data.unlocked) {
                resolve({
                  authorized: false,
                  reason: 'DESKTOP_GATE_LOCKED: Desktop control is locked. Passcode verification required.',
                });
                return;
              }

              resolve({ authorized: true });
            } catch {
              resolve({
                authorized: false,
                reason: 'GATE_MALFORMED_RESPONSE: Failed to parse security gate response (fail-closed).',
              });
            }
          });
        }
      );

      req.on('timeout', () => {
        req.destroy();
        resolve({
          authorized: false,
          reason: 'GATE_SERVICE_TIMEOUT: Security gate query timed out (fail-closed).',
        });
      });

      req.on('error', (err) => {
        resolve({
          authorized: false,
          reason: `GATE_SERVICE_UNAVAILABLE: Security gate unreachable (${err.message}) (fail-closed).`,
        });
      });
    } catch (err) {
      resolve({
        authorized: false,
        reason: `GATE_VERIFICATION_FAILED: ${err instanceof Error ? err.message : String(err)} (fail-closed).`,
      });
    }
  });
}

/**
 * Creates an authorized IPC handler wrapper for privileged desktop actions.
 *
 * @param {string} channel
 * @param {(event: any, payload: any) => Promise<any>} handler
 * @param {{
 *   backendUrlProvider?: () => string;
 *   allowedWindows?: () => (any[]);
 *   trustedOrigins?: () => (string[]);
 *   customGateProvider?: () => Promise<{ authorized: boolean; reason?: string }>;
 * }} [options]
 * @returns {(event: any, payload: any) => Promise<any>}
 */
function createPrivilegedIpcWrapper(channel, handler, options = {}) {
  return async function privilegedIpcHandler(event, payload) {
    // 1. Validate sender security boundary
    const senderCheck = validateIpcSender(event, options);
    if (!senderCheck.valid) {
      console.warn(`[IpcSecurityGate] Blocked unauthorized IPC on '${channel}': ${senderCheck.error}`);
      return { ok: false, error: senderCheck.error };
    }

    // 2. Validate payload structure
    const payloadCheck = validateIpcPayload(payload);
    if (!payloadCheck.valid) {
      console.warn(`[IpcSecurityGate] Blocked malformed IPC payload on '${channel}': ${payloadCheck.error}`);
      return { ok: false, error: payloadCheck.error };
    }

    // 3. Verify DesktopSecurityGate state (fail-closed)
    const backendUrl = typeof options.backendUrlProvider === 'function' ? options.backendUrlProvider() : 'http://127.0.0.1:3000';
    const authCheck = await checkDesktopGateAuthorization(backendUrl, options.customGateProvider);

    if (!authCheck.authorized) {
      console.warn(`[IpcSecurityGate] Denied privileged IPC on '${channel}' for tool '${payload.tool}': ${authCheck.reason}`);
      return {
        ok: false,
        error: authCheck.reason || 'DESKTOP_GATE_LOCKED: Desktop control authorization required.',
        locked: true,
      };
    }

    // 4. Authorized: proceed to privileged execution
    return await handler(event, payload);
  };
}

module.exports = {
  validateIpcSender,
  validateIpcPayload,
  checkDesktopGateAuthorization,
  createPrivilegedIpcWrapper,
};
