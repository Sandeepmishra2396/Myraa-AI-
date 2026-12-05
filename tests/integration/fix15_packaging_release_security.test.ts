import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");

describe("FIX-15 — Windows Packaging & Release Hardening Verification", () => {
  it("1. electron-builder.yml includes electron/IpcSecurityGate.cjs in files manifest", () => {
    const yml = fs.readFileSync(path.join(ROOT, "electron-builder.yml"), "utf-8");
    expect(yml).toContain("electron/main.cjs");
    expect(yml).toContain("electron/preload.cjs");
    expect(yml).toContain("electron/IpcSecurityGate.cjs");
  });

  it("2. frontend/components/BrowserAgent.tsx does not contain hardcoded http://localhost:3000 fallback", () => {
    const src = fs.readFileSync(path.join(ROOT, "frontend/components/BrowserAgent.tsx"), "utf-8");
    expect(src).not.toContain("http://localhost:3000");
  });

  it("3. agent_dist/myraa-agent/myraa-agent.exe exists and was rebuilt after FIX-13", () => {
    const agentExe = path.join(ROOT, "agent_dist/myraa-agent/myraa-agent.exe");
    expect(fs.existsSync(agentExe)).toBe(true);
    const stat = fs.statSync(agentExe);
    expect(stat.size).toBeGreaterThan(1_000_000);
    // Must not be the stale 2026-09-28 binary
    expect(stat.mtime.getTime()).toBeGreaterThan(new Date("2026-11-27T00:00:00Z").getTime());
  });
});
