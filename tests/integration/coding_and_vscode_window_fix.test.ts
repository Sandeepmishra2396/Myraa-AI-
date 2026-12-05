import { describe, it, expect, beforeEach } from "vitest";
import { getCachedInstructions, LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import { desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";

describe("Coding Assistance & VS Code Window Enhancements", () => {
  beforeEach(() => {
    desktopSecurityGate.lockForNewSession();
  });

  it("includes direct coding rules and forbids planTask for coding requests in system prompt", async () => {
    const prompt = await getCachedInstructions();
    expect(prompt).toContain("EXPERT PROGRAMMER & DIRECT CODE EXECUTION");
    expect(prompt).toContain("NEVER CALL 'planTask' FOR DIRECT CODE WRITING");
    expect(prompt).toContain("createPythonFile");
    expect(prompt).toContain("writeCodeFile");
    expect(prompt).toContain("ludo.py");
    expect(prompt).toContain("new_window: true");
    expect(prompt).toContain("NO PLANNER EXCUSES");
  });

  it("exposes new_window property on openInVsCode and openApplication in LIVE_TOOLS", () => {
    const tools = LIVE_TOOLS[0].functionDeclarations;
    const openVsCode = tools.find((t: any) => t.name === "openInVsCode");
    expect(openVsCode).toBeDefined();
    expect(openVsCode?.parameters?.properties?.new_window).toBeDefined();

    const openApp = tools.find((t: any) => t.name === "openApplication");
    expect(openApp).toBeDefined();
    expect(openApp?.parameters?.properties?.new_window).toBeDefined();
  });

  it("emphasizes complete, production-ready code in createPythonFile and writeCodeFile tool descriptions", () => {
    const tools = LIVE_TOOLS[0].functionDeclarations;
    const createPy = tools.find((t: any) => t.name === "createPythonFile");
    expect(createPy).toBeDefined();
    expect(createPy?.description).toContain("PRIMARY DIRECT PYTHON CODING TOOL");
    expect(createPy?.description).toContain("COMPLETE, FULLY IMPLEMENTED, RUNNABLE code");

    const writeCode = tools.find((t: any) => t.name === "writeCodeFile");
    expect(writeCode).toBeDefined();
    expect(writeCode?.description).toContain("PRIMARY DIRECT CODING TOOL");
  });

  it("allows direct code execution when DesktopSecurityGate is authorized", () => {
    expect(desktopSecurityGate.isUnlocked()).toBe(false);
    const unlockRes = desktopSecurityGate.verifyPasscode("Mummy Ka Beta");
    expect(unlockRes.success).toBe(true);
    expect(desktopSecurityGate.isUnlocked()).toBe(true);
  });
});
