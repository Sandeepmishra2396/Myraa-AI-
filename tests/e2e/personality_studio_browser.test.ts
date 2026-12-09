/**
 * MYRAA — Phase 7: Real Electron Chromium E2E Browser Test for Personality Studio
 *
 * Serves the production dist/ UI + live Express backend API, launches Electron Chromium,
 * clicks through all Personality Studio workflows (modes, sliders, Cancel, Save, Light/Dark
 * themes, mobile viewport check, page reload persistence, Reset Defaults), and asserts
 * zero console errors.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import path from "path";
import fs from "fs";
import fsPromises from "fs/promises";
import { execFile } from "child_process";
import express from "express";
import electronPath from "electron";

import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { mountCompanionRoutes } from "../../backend/server.ts";
import { CompanionPersonaStore } from "../../backend/companion/CompanionPersonaStore.ts";
import { dataFile } from "../../backend/server_paths.ts";
import { languageManager } from "../../backend/voice/LanguageManager.ts";
import { naturalReactionEngine } from "../../backend/voice/NaturalReactionEngine.ts";

describe("Phase 7 — Real Chromium UI E2E Verification (Personality Studio)", () => {
  const personaPath = dataFile("companion_persona.json");
  const settingsPath = dataFile("settings.json");
  let origPersona: string | null = null;
  let origSettings: string | null = null;
  let server: http.Server | null = null;

  beforeEach(async () => {
    try {
      origPersona = await fsPromises.readFile(personaPath, "utf-8");
    } catch {
      origPersona = null;
    }
    try {
      origSettings = await fsPromises.readFile(settingsPath, "utf-8");
    } catch {
      origSettings = null;
    }
    languageManager.resetState();
    naturalReactionEngine.resetState();
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    if (origPersona !== null) {
      await fsPromises.writeFile(personaPath, origPersona, "utf-8").catch(() => {});
    } else {
      await fsPromises.unlink(personaPath).catch(() => {});
    }
    if (origSettings !== null) {
      await fsPromises.writeFile(settingsPath, origSettings, "utf-8").catch(() => {});
    }
    new CompanionPersonaStore();
    languageManager.resetState();
    naturalReactionEngine.resetState();
  });

  it(
    "drives real Personality Studio DOM interactions, theme switching, responsive checks, page reload persistence, and reset inside Electron Chromium",
    { timeout: 35000 },
    async () => {
      const distPath = path.resolve(process.cwd(), "dist");
      if (!fs.existsSync(path.join(distPath, "index.html"))) {
        throw new Error("Production build dist/index.html missing — run npm run build before browser E2E test.");
      }

      const app = createHttpApp();
      mountCompanionRoutes(app);
      const distAssetsPath = path.join(distPath, "assets");
      if (fs.existsSync(distAssetsPath)) {
        app.use("/assets", express.static(distAssetsPath, { fallthrough: true }));
      }
      app.use(express.static(distPath, { fallthrough: true }));
      app.get("*", (req, res) => {
        if (req.path.startsWith("/assets/") || req.path.startsWith("/api/")) {
          res.status(404).send("Not Found");
          return;
        }
        res.sendFile(path.join(distPath, "index.html"));
      });

      server = http.createServer(app);
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as any).port;
      const targetUrl = `http://127.0.0.1:${port}/`;

      const childEnv: Record<string, string | undefined> = {
        ...process.env,
        ELECTRON_ENABLE_LOGGING: "1",
        MYRAA_E2E_URL: targetUrl,
      };
      delete childEnv.ELECTRON_RUN_AS_NODE;

      const scriptPath = path.resolve(__dirname, "personality_studio_browser.cjs");
      const runResult = await new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
        execFile(
          electronPath as unknown as string,
          [scriptPath],
          { cwd: path.resolve(__dirname, "../.."), env: childEnv, timeout: 30000 },
          (err, stdout, stderr) => {
            resolve({
              stdout: String(stdout || ""),
              stderr: String(stderr || ""),
              exitCode: err ? ((err as any).code || 1) : 0,
            });
          },
        );
      });

      expect(runResult.exitCode).toBe(0);
      const jsonStart = runResult.stdout.indexOf("{");
      const jsonEnd = runResult.stdout.lastIndexOf("}");
      expect(jsonStart).toBeGreaterThanOrEqual(0);
      const parsed = JSON.parse(runResult.stdout.slice(jsonStart, jsonEnd + 1));

      expect(parsed.success).toBe(true);
      expect(parsed.openRes.ok).toBe(true);
      expect(parsed.openRes.modesPresent).toBe(true);
      expect(parsed.openRes.traitsPresent).toBe(true);

      expect(parsed.interactionRes.caringPreset).toBe("Leda");
      expect(parsed.interactionRes.unsavedAfterMode).toBe(true);
      expect(parsed.interactionRes.warmthPctText).toBe("95%");
      expect(parsed.interactionRes.unsavedAfterCancel).toBe(false);
      expect(parsed.interactionRes.previewBeforeSave).toContain("Rohan");
      expect(parsed.interactionRes.saveBanner).toContain("saved");
      expect(parsed.interactionRes.desktopOverflow).toBe(false);
      expect(parsed.mobileOverflow).toBe(false);

      expect(parsed.reloadCheck.persistedModePressed).toBe("true");
      expect(parsed.reloadCheck.persistedVoice).toBe("Puck");
      expect(parsed.reloadCheck.persistedName).toBe("Rohan");
      expect(parsed.reloadCheck.persistedLang).toBe("english");
      expect(parsed.reloadCheck.resetModePressed).toBe("true");
      expect(parsed.reloadCheck.resetVoice).toBe("Aoede");
      expect(parsed.consoleErrors).toEqual([]);
    },
  );
});
