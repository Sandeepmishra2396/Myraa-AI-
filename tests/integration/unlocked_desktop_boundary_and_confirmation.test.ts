import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { isPathSafeForUnlockedDesktop } from "../../backend/security/PermissionManager.ts";
import { pendingToolConfirmationStore } from "../../backend/security/PendingToolConfirmationStore.ts";
import { ToolOrchestrator, type LiveSession } from "../../backend/tools/ToolOrchestrator.ts";
import * as TaskManager from "../../backend/tasks/TaskManager.ts";
import type { SecurityContext } from "../../backend/security/SecurityTypes.ts";

describe("Unlocked Desktop Filesystem Access & Modification Confirmation Flow", () => {
  let tmpDir: string;
  let pathSpy: any;

  const localCtx: SecurityContext = {
    identityId: "local_desktop",
    role: "standard",
    sessionId: "sess_unlocked_test",
    deviceId: "local_desktop",
    ipAddress: "127.0.0.1",
    isLocal: true,
  };

  const remoteCtx: SecurityContext = {
    identityId: "remote_phone",
    role: "standard",
    sessionId: "sess_remote_test",
    deviceId: "remote_phone",
    ipAddress: "203.0.113.50",
    isLocal: false,
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa_unlocked_test_"));
    pathSpy = vi
      .spyOn(desktopSecurityGate as any, "_getSettingsPath")
      .mockReturnValue(path.join(tmpDir, "settings.json"));
    desktopSecurityGate.clearPasscode();
    securityPolicyEngine.resetForTesting();
    pendingToolConfirmationStore.resetForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    desktopSecurityGate.clearPasscode();
    (desktopSecurityGate as any)._loadPasscode();
    desktopSecurityGate.reset();
    securityPolicyEngine.resetForTesting();
    pendingToolConfirmationStore.resetForTesting();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  describe("1. Boundary rules for unlocked local desktop vs locked/remote", () => {
    it("allows opening/reading across drives when unlocked locally, while still blocking system/secret/UNC/traversal paths", async () => {
      desktopSecurityGate.setPasscode("UnlockCode2026");
      expect(desktopSecurityGate.verifyPasscode("UnlockCode2026").success).toBe(true);

      // Drive roots & arbitrary D: drive folders allowed for read/open/browse tools
      for (const [tool, args] of [
        ["openFolder", { path: "D:/" }],
        ["openFolder", { path: "d drive" }],
        ["openFile", { path: "D:/" }],
        ["listFiles", { path: "D:\\MyProjects" }],
        ["searchFiles", { folder: "D:\\MyProjects", extension: "py" }],
        ["openFile", { path: "D:\\MyProjects\\notes.txt" }],
        ["readFile", { path: "D:\\MyWindowsApp\\main.py" }],
        ["openInVsCode", { path: "D:\\QYROX" }],
        ["openApplication", { name: "vscode", path: "D:\\QYROX" }],
      ] as const) {
        const val = await securityPolicyEngine.validateArguments(tool, { ...args }, localCtx);
        expect(val.valid, `${tool} ${JSON.stringify(args)} should be valid`).toBe(true);

        const dec = await securityPolicyEngine.evaluateRequest(tool, { ...args }, localCtx);
        expect(dec.allowed, `${tool} should execute without confirmation`).toBe(true);
      }

      // moveFile allows drive root as DESTINATION (moving file into D:\filename), while blocking drive root as SOURCE
      for (const dest of ["D:/", "D:\\", "d drive"]) {
        const moveVal = await securityPolicyEngine.validateArguments(
          "moveFile",
          { path: "C:\\Users\\SANDEEP\\Desktop\\notes.txt", destination: dest },
          localCtx,
        );
        expect(moveVal.valid, `moveFile destination '${dest}' should be valid`).toBe(true);
      }
      const badMoveSource = await securityPolicyEngine.validateArguments(
        "moveFile",
        { path: "D:\\", destination: "C:\\Users\\SANDEEP\\Desktop\\notes.txt" },
        localCtx,
      );
      expect(badMoveSource.valid).toBe(false);

      // Direct drive root still blocked for modifying/shell tools
      for (const [tool, args] of [
        ["modifyFile", { path: "D:\\", content: "bad" }],
        ["deleteFile", { path: "C:\\" }],
        ["runShellCommand", { command: "dir", cwd: "C:\\" }],
      ] as const) {
        const val = await securityPolicyEngine.validateArguments(tool, { ...args }, localCtx);
        expect(val.valid, `${tool} on raw drive root must be blocked`).toBe(false);
      }

      // OS system folders, secrets, UNC, and traversal ALWAYS blocked even when unlocked
      const alwaysBlocked = [
        "C:\\Windows\\System32\\cmd.exe",
        "C:\\Program Files\\Git\\bin\\git.exe",
        "D:\\MyProjects\\.env",
        "D:\\MyProjects\\secrets.json",
        "C:\\Users\\SANDEEP\\.ssh\\id_rsa",
        "\\\\attacker\\share\\file.txt",
        "..\\..\\outside.txt",
      ];
      for (const badPath of alwaysBlocked) {
        expect(isPathSafeForUnlockedDesktop(badPath, { allowDriveRoot: true })).toBe(false);
        const val = await securityPolicyEngine.validateArguments("readFile", { path: badPath }, localCtx);
        expect(val.valid).toBe(false);
      }

      // Remote callers do NOT get unlocked desktop cross-drive access
      const remoteVal = await securityPolicyEngine.validateArguments(
        "readFile",
        { path: "D:\\MyProjects\\notes.txt" },
        remoteCtx,
      );
      expect(remoteVal.valid).toBe(false);
    });
  });

  describe("2. Confirmation-before-modify flow (never modifies without confirmation)", () => {
    it("blocks modifyFile initially, asks once, and executes once after human confirms 'haan kar do'", async () => {
      desktopSecurityGate.setPasscode("UnlockCode2026");
      desktopSecurityGate.verifyPasscode("UnlockCode2026");

      const agentSpy = vi
        .spyOn(TaskManager, "callDesktopAgent")
        .mockResolvedValue({ ok: true, result: { result: "Updated app.py", path: "D:\\MyApp\\app.py" } });

      const orchestrator = new ToolOrchestrator();
      const responses: any[] = [];
      const clientEvents: any[] = [];
      const mockSession: LiveSession = {
        sendToolResponse: (p) => responses.push(p.functionResponses[0]?.response?.output),
      };
      const sendToClient = (ev: any) => clientEvents.push(ev);

      // Step 1: Model tries to modify a file on D:\ without user confirmation yet -> MUST ask first!
      await orchestrator.dispatch(
        {
          id: "call_mod_1",
          name: "modifyFile",
          args: { path: "D:\\MyApp\\app.py", content: "print('v2')", mode: "overwrite" },
        },
        mockSession,
        sendToClient,
        "dummy-key",
        localCtx,
      );

      expect(agentSpy).not.toHaveBeenCalled();
      expect(responses[0].blocked).toBe(true);
      expect(responses[0].requiresConfirmation).toBe(true);
      expect(responses[0].status).toBe("confirmation_required");
      // Raw cryptographic token must NEVER be leaked to the model
      expect(JSON.stringify(responses[0])).not.toContain("sora_conf_");

      // UI receives confirmation request event (also without raw sora_conf_ token)
      const uiEvent = clientEvents.find((e) => e.type === "tool_confirmation_required");
      expect(uiEvent).toBeDefined();
      expect(uiEvent.tool).toBe("modifyFile");
      expect(JSON.stringify(uiEvent)).not.toContain("sora_conf_");

      // Step 2: Human says "haan kar do"
      const confRes = pendingToolConfirmationStore.processHumanUtterance(
        localCtx.sessionId,
        "haan kar do",
        localCtx,
      );
      expect(confRes.action).toBe("approved_pending");

      // Step 3: Model calls modifyFile after user confirmation -> executes cleanly (even with slight formatting diff)
      await orchestrator.dispatch(
        {
          id: "call_mod_2",
          name: "modifyFile",
          args: { path: "D:\\MyApp\\app.py", content: "print('v2')\n", mode: "overwrite" },
        },
        mockSession,
        sendToClient,
        "dummy-key",
        localCtx,
      );

      expect(agentSpy).toHaveBeenCalledTimes(1);
      expect(agentSpy).toHaveBeenCalledWith(
        "modifyFile",
        expect.objectContaining({ path: "D:\\MyApp\\app.py" }),
        expect.objectContaining({ unlockedDesktop: true }),
      );
      expect(responses[1].verified).toBe(true);

      // Step 4: A subsequent unconfirmed modifyFile call is blocked again (single-use grant!)
      await orchestrator.dispatch(
        {
          id: "call_mod_3",
          name: "modifyFile",
          args: { path: "D:\\MyApp\\app.py", content: "print('v3')", mode: "overwrite" },
        },
        mockSession,
        sendToClient,
        "dummy-key",
        localCtx,
      );
      expect(agentSpy).toHaveBeenCalledTimes(1);
      expect(responses[2].blocked).toBe(true);
      expect(responses[2].requiresConfirmation).toBe(true);
    });

    it("handles Scenario B: model asks confirmation verbally first, user says 'haan', then modifyFile runs once", async () => {
      desktopSecurityGate.setPasscode("UnlockCode2026");
      desktopSecurityGate.verifyPasscode("UnlockCode2026");

      const agentSpy = vi
        .spyOn(TaskManager, "callDesktopAgent")
        .mockResolvedValue({ ok: true, result: { result: "Created D:\\Notes\\todo.txt" } });

      const orchestrator = new ToolOrchestrator();
      const responses: any[] = [];
      const mockSession: LiveSession = {
        sendToolResponse: (p) => responses.push(p.functionResponses[0]?.response?.output),
      };

      // Model asks verbally before calling tool
      pendingToolConfirmationStore.recordModelResponse(
        localCtx.sessionId,
        "Kya main D:\\Notes\\todo.txt file create kar doon?",
      );

      // User confirms
      const res = pendingToolConfirmationStore.processHumanUtterance(
        localCtx.sessionId,
        "haan kar do",
        localCtx,
      );
      expect(res.action).toBe("approved_question");

      await orchestrator.dispatch(
        {
          id: "call_create_1",
          name: "createFile",
          args: { path: "D:\\Notes\\todo.txt", content: "Buy milk" },
        },
        mockSession,
        () => {},
        "dummy-key",
        localCtx,
      );

      expect(agentSpy).toHaveBeenCalledTimes(1);
      expect(responses[0].verified).toBe(true);

      // Second call without new confirmation must still ask again
      await orchestrator.dispatch(
        {
          id: "call_create_2",
          name: "createFile",
          args: { path: "D:\\Notes\\other.txt", content: "Other" },
        },
        mockSession,
        () => {},
        "dummy-key",
        localCtx,
      );
      expect(agentSpy).toHaveBeenCalledTimes(1);
      expect(responses[1].requiresConfirmation).toBe(true);
    });

    it("rejects ghost affirmations when no confirmation was pending or asked", () => {
      desktopSecurityGate.setPasscode("UnlockCode2026");
      desktopSecurityGate.verifyPasscode("UnlockCode2026");

      const res = pendingToolConfirmationStore.processHumanUtterance(
        localCtx.sessionId,
        "haan kar do",
        localCtx,
      );
      expect(res.action).toBe("none");
    });

    it("revokes pending confirmation when user says 'nahi mat karo'", async () => {
      desktopSecurityGate.setPasscode("UnlockCode2026");
      desktopSecurityGate.verifyPasscode("UnlockCode2026");

      const agentSpy = vi.spyOn(TaskManager, "callDesktopAgent");
      const orchestrator = new ToolOrchestrator();
      const responses: any[] = [];
      const mockSession: LiveSession = {
        sendToolResponse: (p) => responses.push(p.functionResponses[0]?.response?.output),
      };

      await orchestrator.dispatch(
        {
          id: "call_del_1",
          name: "deleteFile",
          args: { path: "D:\\Notes\\old.txt" },
        },
        mockSession,
        () => {},
        "dummy-key",
        localCtx,
      );
      expect(responses[0].requiresConfirmation).toBe(true);

      const rej = pendingToolConfirmationStore.processHumanUtterance(
        localCtx.sessionId,
        "nahi mat karo",
        localCtx,
      );
      expect(rej.action).toBe("rejected");

      // Subsequent call still blocked
      await orchestrator.dispatch(
        {
          id: "call_del_2",
          name: "deleteFile",
          args: { path: "D:\\Notes\\old.txt" },
        },
        mockSession,
        () => {},
        "dummy-key",
        localCtx,
      );
      expect(agentSpy).not.toHaveBeenCalled();
      expect(responses[1].requiresConfirmation).toBe(true);
    });
  });
});
