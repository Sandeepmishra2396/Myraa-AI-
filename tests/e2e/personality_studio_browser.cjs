/**
 * MYRAA — Phase 7: Real Chromium Browser UI Verification for Personality Studio
 *
 * Executed inside Electron's Chromium BrowserWindow against a live Express + dist/ server.
 */

const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");

const targetUrl = process.env.MYRAA_E2E_URL;
const outDir = process.env.MYRAA_E2E_OUT_DIR || "";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function run() {
  if (!targetUrl) {
    console.log(JSON.stringify({ success: false, error: "Missing MYRAA_E2E_URL" }));
    app.exit(1);
    return;
  }

  const consoleErrors = [];
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });

  win.webContents.on("console-message", (_e, level, message) => {
    // Ignore expected offline WS connect notice when only HTTP server is mounted
    if (level >= 3 && !/WebSocket|ERR_CONNECTION_REFUSED/i.test(message)) {
      consoleErrors.push(message);
    }
  });

  await win.loadURL(targetUrl);
  await sleep(600);

  const openRes = await win.webContents.executeJavaScript(`
    (async () => {
      const waitFor = async (sel, timeoutMs = 4500) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          const el = document.querySelector(sel);
          if (el) return el;
          await new Promise(r => setTimeout(r, 60));
        }
        return null;
      };

      let cfgBtn = document.querySelector('[data-testid="sidebar-settings-config-btn"]');
      if (!cfgBtn) {
        const headerButtons = Array.from(document.querySelectorAll('header button'));
        if (headerButtons[0]) headerButtons[0].click();
        cfgBtn = await waitFor('[data-testid="sidebar-settings-config-btn"]', 2500);
      }
      if (!cfgBtn) return { ok: false, step: 'open_nav_failed' };
      cfgBtn.click();

      const persTab = await waitFor('[data-testid="settings-tab-personality"]', 2500);
      if (!persTab) return { ok: false, step: 'personality_tab_missing' };
      persTab.click();

      const studioRoot = await waitFor('[data-testid="personality-studio-root"]', 4500);
      if (!studioRoot) return { ok: false, step: 'studio_root_timeout' };

      const modes = ['friendly', 'playful', 'caring', 'witty', 'professional', 'expressive'];
      const modesPresent = modes.every(m => Boolean(document.querySelector('[data-testid="personality-mode-' + m + '"]')));

      const traits = ['warmth', 'humor', 'empathy', 'conciseness', 'formality', 'reactionFrequency'];
      const traitsPresent = traits.every(t => Boolean(document.querySelector('[data-testid="trait-slider-' + t + '"]')));

      return { ok: true, modesPresent, traitsPresent };
    })()
  `);

  if (!openRes.ok) {
    console.log(JSON.stringify({ success: false, openRes, consoleErrors }));
    app.exit(1);
    return;
  }

  const interactionRes = await win.webContents.executeJavaScript(`
    (async () => {
      const waitFor = async (fn, timeoutMs = 4500) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          const val = fn();
          if (val) return val;
          await new Promise(r => setTimeout(r, 60));
        }
        return null;
      };

      const setReactInput = (el, value) => {
        const proto = el.tagName === 'SELECT'
          ? window.HTMLSelectElement.prototype
          : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };

      // 1. Switch to Caring -> check preset Leda & unsaved indicator
      document.querySelector('[data-testid="personality-mode-caring"]').click();
      await new Promise(r => setTimeout(r, 80));
      const caringPreset = document.querySelector('[data-testid="voice-preset-select"]').value;
      const unsavedAfterMode = Boolean(document.querySelector('[data-testid="personality-unsaved-badge"]'));

      // 2. Drag/change Warmth slider -> 95%
      setReactInput(document.querySelector('[data-testid="trait-slider-warmth"]'), '95');
      await new Promise(r => setTimeout(r, 60));
      const warmthPctText = document.querySelector('[data-testid="trait-value-warmth"]').textContent;

      // 3. Cancel -> reverts draft cleanly
      document.querySelector('[data-testid="personality-cancel-btn"]').click();
      await new Promise(r => setTimeout(r, 80));
      const unsavedAfterCancel = Boolean(document.querySelector('[data-testid="personality-unsaved-badge"]'));

      // 4. Switch to Witty + Puck + Rohan + English -> Save
      document.querySelector('[data-testid="personality-mode-witty"]').click();
      await new Promise(r => setTimeout(r, 60));
      setReactInput(document.querySelector('[data-testid="voice-preset-select"]'), 'Puck');
      setReactInput(document.querySelector('[data-testid="persona-user-name-input"]'), 'Rohan');
      setReactInput(document.querySelector('[data-testid="persona-language-select"]'), 'english');
      await new Promise(r => setTimeout(r, 80));
      const previewBeforeSave = document.querySelector('[data-testid="personality-preview-text"]').textContent;

      document.querySelector('[data-testid="personality-save-btn"]').click();
      const banner = await waitFor(() => document.querySelector('[data-testid="personality-status-banner"]'), 5000);
      const desktopOverflow = document.documentElement.scrollWidth > window.innerWidth;

      return {
        caringPreset,
        unsavedAfterMode,
        warmthPctText,
        unsavedAfterCancel,
        previewBeforeSave,
        saveBanner: banner ? banner.textContent : null,
        desktopOverflow,
      };
    })()
  `);

  if (outDir) {
    await sleep(400);
    const lightImg = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, "personality_studio_light.png"), lightImg.toPNG());
  }

  // Toggle theme & verify dark rendering cleanly
  const themeSwitched = await win.webContents.executeJavaScript(`
    (() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b =>
        /theme|light mode|dark mode/i.test((b.getAttribute('title') || '') + ' ' + (b.getAttribute('aria-label') || ''))
      );
      if (btn) {
        btn.click();
        return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
      }
      return 'toggled_na';
    })()
  `);

  if (outDir) {
    await sleep(300);
    const darkImg = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, "personality_studio_dark.png"), darkImg.toPNG());
  }

  // Mobile responsive viewport check (390x844)
  win.setSize(390, 844);
  await sleep(220);
  const mobileOverflow = await win.webContents.executeJavaScript(
    "document.documentElement.scrollWidth > window.innerWidth"
  );
  if (outDir) {
    const mobileImg = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, "personality_studio_mobile.png"), mobileImg.toPNG());
  }

  // Restore desktop viewport, RELOAD page, re-open Personality Studio, verify API persistence
  win.setSize(1280, 860);
  await win.reload();
  await sleep(700);

  const reloadCheck = await win.webContents.executeJavaScript(`
    (async () => {
      const waitFor = async (selOrFn, timeoutMs = 4500) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          const v = typeof selOrFn === 'string' ? document.querySelector(selOrFn) : selOrFn();
          if (v) return v;
          await new Promise(r => setTimeout(r, 60));
        }
        return null;
      };
      let cfgBtn = document.querySelector('[data-testid="sidebar-settings-config-btn"]');
      if (!cfgBtn) {
        const headerButtons = Array.from(document.querySelectorAll('header button'));
        if (headerButtons[0]) headerButtons[0].click();
        cfgBtn = await waitFor('[data-testid="sidebar-settings-config-btn"]', 2500);
      }
      cfgBtn.click();
      const persTab = await waitFor('[data-testid="settings-tab-personality"]', 2500);
      persTab.click();
      await waitFor('[data-testid="personality-studio-root"]', 4500);

      const persistedModePressed = document.querySelector('[data-testid="personality-mode-witty"]').getAttribute('aria-pressed');
      const persistedVoice = document.querySelector('[data-testid="voice-preset-select"]').value;
      const persistedName = document.querySelector('[data-testid="persona-user-name-input"]').value;
      const persistedLang = document.querySelector('[data-testid="persona-language-select"]').value;

      // Test Reset Defaults
      document.querySelector('[data-testid="personality-reset-btn"]').click();
      await waitFor(() => {
        const b = document.querySelector('[data-testid="personality-status-banner"]');
        return b && /reset/i.test(b.textContent || '') ? b : null;
      }, 4500);
      const resetModePressed = document.querySelector('[data-testid="personality-mode-friendly"]').getAttribute('aria-pressed');
      const resetVoice = document.querySelector('[data-testid="voice-preset-select"]').value;

      return {
        persistedModePressed,
        persistedVoice,
        persistedName,
        persistedLang,
        resetModePressed,
        resetVoice,
      };
    })()
  `);

  console.log(JSON.stringify({
    success: true,
    openRes,
    interactionRes,
    themeSwitched,
    mobileOverflow,
    reloadCheck,
    consoleErrors,
  }));
  app.exit(0);
}

app.whenReady().then(run).catch((err) => {
  console.log(JSON.stringify({ success: false, fatal: String(err && err.stack ? err.stack : err) }));
  app.exit(1);
});
