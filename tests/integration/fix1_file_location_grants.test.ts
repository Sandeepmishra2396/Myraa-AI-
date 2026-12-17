import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import {
  grantLocationAccess,
  revokeLocationAccess,
  listLocationGrants,
  isPathAuthorizedByGrant,
  isPathWithinSafeRoots,
  setLocationGrantStorePathForTesting,
  clearLocationGrantsForTesting,
} from "../../backend/security/PermissionManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { securityMonitor } from "../../backend/security/SecurityMonitor.ts";
import { toolExecutionFirewall } from "../../backend/security/ToolExecutionFirewall.ts";
import { desktopSecurityGate } from "../../backend/security/DesktopSecurityGate.ts";
import { pendingToolConfirmationStore } from "../../backend/security/PendingToolConfirmationStore.ts";
import { ToolOrchestrator, type LiveSession } from "../../backend/tools/ToolOrchestrator.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import * as TaskManager from "../../backend/tasks/TaskManager.ts";
import type { SecurityContext } from "../../backend/security/SecurityTypes.ts";

describe("FIX 1 — Persistent Location Grants & File Explorer Access", () => {
  let tmpRoot: string;
  let sandboxDir: string;
  let sandboxSubDir: string;
  let sandboxFile: string;
  let siblingPrefixDir: string;
  let singleFileDir: string;
  let singleGrantedFile: string;
  let singleSiblingFile: string;
  let outsideSecretDir: string;
  let grantStorePath: string;
  let settingsPathSpy: any;
  let server: http.Server | null = null;

  const localCtx: SecurityContext = {
    identityId: "local_desktop",
    role: "standard",
    sessionId: "sess_fix1_test",
    deviceId: "local_desktop",
    ipAddress: "127.0.0.1",
    isLocal: true,
  };

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "myraa_fix1_"));
    sandboxDir = path.join(tmpRoot, "MYRAA_SANDBOX");
    sandboxSubDir = path.join(sandboxDir, "subfolder");
    sandboxFile = path.join(sandboxSubDir, "hello.txt");
    siblingPrefixDir = path.join(tmpRoot, "MYRAA_SANDBOX_OTHER");
    singleFileDir = path.join(tmpRoot, "SINGLE_FILE_HOST");
    singleGrantedFile = path.join(singleFileDir, "approved.txt");
    singleSiblingFile = path.join(singleFileDir, "sibling.txt");
    outsideSecretDir = path.join(tmpRoot, "OUTSIDE_PRIVATE");
    grantStorePath = path.join(tmpRoot, "location_grants.json");

    fs.mkdirSync(sandboxSubDir, { recursive: true });
    fs.mkdirSync(siblingPrefixDir, { recursive: true });
    fs.mkdirSync(singleFileDir, { recursive: true });
    fs.mkdirSync(outsideSecretDir, { recursive: true });

    fs.writeFileSync(sandboxFile, "hello from sandbox", "utf-8");
    fs.writeFileSync(path.join(sandboxDir, ".env"), "SECRET_KEY=12345", "utf-8");
    fs.writeFileSync(path.join(siblingPrefixDir, "other.txt"), "not authorized", "utf-8");
    fs.writeFileSync(singleGrantedFile, "only this file", "utf-8");
    fs.writeFileSync(singleSiblingFile, "not this sibling", "utf-8");
    fs.writeFileSync(path.join(outsideSecretDir, "private.txt"), "private outside", "utf-8");

    setLocationGrantStorePathForTesting(grantStorePath);
    clearLocationGrantsForTesting();

    settingsPathSpy = vi
      .spyOn(desktopSecurityGate as any, "_getSettingsPath")
      .mockReturnValue(path.join(tmpRoot, "settings.json"));
    desktopSecurityGate.clearPasscode();
    desktopSecurityGate.reset();
    securityPolicyEngine.resetForTesting();
    pendingToolConfirmationStore.resetForTesting();
    identityAuthManager.resetForTesting();
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    vi.restoreAllMocks();
    clearLocationGrantsForTesting();
    setLocationGrantStorePathForTesting(null);
    desktopSecurityGate.clearPasscode();
    (desktopSecurityGate as any)._loadPasscode();
    desktopSecurityGate.reset();
    securityPolicyEngine.resetForTesting();
    pendingToolConfirmationStore.resetForTesting();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  it("1 & 5. Unapproved external folder triggers authorization request; approving grants and opens it", async () => {
    // Before grant: firewall blocks with LOCATION_NOT_AUTHORIZED
    const preOutcome = await toolExecutionFirewall.executeGuardedTool(
      "openFolder",
      { path: sandboxDir },
      localCtx,
      async () => ({ result: "should not run" }),
    );
    expect(preOutcome.ok).toBe(false);
    expect(preOutcome.code).toBe("LOCATION_NOT_AUTHORIZED");
    expect(preOutcome.requiresLocationGrant).toBe(true);
    expect(preOutcome.error).toContain("Location not yet authorized");

    // In ToolOrchestrator: triggers location_grant_required UI prompt
    const orchestrator = new ToolOrchestrator();
    const responses: any[] = [];
    const clientEvents: any[] = [];
    const session: LiveSession = {
      sendToolResponse: (p) => responses.push(p.functionResponses[0]?.response?.output),
    };
    await orchestrator.dispatch(
      { id: "call_loc_1", name: "openFolder", args: { path: sandboxDir } },
      session,
      (ev) => clientEvents.push(ev),
      "",
      localCtx,
    );
    expect(responses[0].blocked).toBe(true);
    expect(responses[0].code).toBe("LOCATION_NOT_AUTHORIZED");
    expect(responses[0].requiresLocationGrant).toBe(true);
    const grantEvent = clientEvents.find((e) => e.type === "location_grant_required");
    expect(grantEvent).toBeDefined();
    expect(grantEvent.grantType).toBe("folder");

    // User approves via UI / verbal confirmation
    const resolved = pendingToolConfirmationStore.resolveLocationGrantFromUi({
      sessionId: localCtx.sessionId!,
      grantRequestId: grantEvent.grantRequestId,
      approved: true,
      identityId: localCtx.identityId,
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.approved).toBe(true);
    expect(resolved.grant?.canonicalPath).toBe(fs.realpathSync(sandboxDir));

    // After grant: firewall permits openFolder
    const postOutcome = await toolExecutionFirewall.executeGuardedTool(
      "openFolder",
      { path: sandboxDir },
      localCtx,
      async () => ({ result: `Opened folder: ${sandboxDir}`, path: sandboxDir }),
    );
    expect(postOutcome.ok).toBe(true);
    expect((postOutcome.result as any).path).toBe(sandboxDir);
  });

  it("2. Saved grant persists on disk and works in subsequent sessions without re-prompting", async () => {
    const g = grantLocationAccess(sandboxDir, { type: "folder", grantedBy: "local_operator" });
    expect(g.granted).toBe(true);
    expect(fs.existsSync(grantStorePath)).toBe(true);

    // Simulate fresh session / policy engine reset while keeping the persisted grant file
    securityPolicyEngine.resetForTesting();
    pendingToolConfirmationStore.resetForTesting();
    desktopSecurityGate.lock("new session");

    const grantsAfterRestart = listLocationGrants();
    expect(grantsAfterRestart).toHaveLength(1);
    expect(grantsAfterRestart[0].canonicalPath).toBe(fs.realpathSync(sandboxDir));

    const dec = await securityPolicyEngine.evaluateRequest(
      "listFiles",
      { path: sandboxDir },
      localCtx,
    );
    expect(dec.allowed).toBe(true);
  });

  it("3. Authorized subfolders and files can be listed/opened while boundary-adjacent prefix paths remain blocked", async () => {
    grantLocationAccess(sandboxDir, { type: "folder" });

    for (const [tool, args] of [
      ["listFiles", { path: sandboxSubDir }],
      ["searchFiles", { folder: sandboxDir, extension: "txt" }],
      ["readFile", { path: sandboxFile }],
      ["openFile", { path: sandboxFile }],
      ["openInVsCode", { path: sandboxSubDir }],
    ] as const) {
      const dec = await securityPolicyEngine.evaluateRequest(tool, { ...args }, localCtx);
      expect(dec.allowed, `${tool} inside authorized subfolder should be allowed`).toBe(true);
    }

    // Sibling path sharing string prefix (MYRAA_SANDBOX_OTHER vs MYRAA_SANDBOX) MUST be rejected!
    expect(isPathAuthorizedByGrant(path.join(siblingPrefixDir, "other.txt"))).toBe(false);
    const siblingDec = await securityPolicyEngine.evaluateRequest(
      "readFile",
      { path: path.join(siblingPrefixDir, "other.txt") },
      localCtx,
    );
    expect(siblingDec.allowed).toBe(false);
  });

  it("4. An individual file can be explicitly authorized without authorizing sibling files or parent folder", async () => {
    const res = grantLocationAccess(singleGrantedFile, { type: "file" });
    expect(res.granted).toBe(true);
    expect(res.grant?.type).toBe("file");

    expect(isPathAuthorizedByGrant(singleGrantedFile)).toBe(true);
    expect(isPathAuthorizedByGrant(singleSiblingFile)).toBe(false);
    expect(isPathAuthorizedByGrant(singleFileDir)).toBe(false);

    const allowedRead = await securityPolicyEngine.evaluateRequest(
      "readFile",
      { path: singleGrantedFile },
      localCtx,
    );
    expect(allowedRead.allowed).toBe(true);

    const blockedSibling = await securityPolicyEngine.evaluateRequest(
      "readFile",
      { path: singleSiblingFile },
      localCtx,
    );
    expect(blockedSibling.allowed).toBe(false);
  });

  it("6. Revoking a grant via API/store immediately blocks future access", async () => {
    const app = createHttpApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const sessRes = await fetch(`${baseUrl}/api/security/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: "desktop_local",
        identityId: "local_operator",
        role: "standard",
      }),
    });
    const token = (await sessRes.json()).tokens.accessToken;

    // Grant via HTTP API
    const grantRes = await fetch(`${baseUrl}/api/security/location-grants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ path: sandboxDir, type: "folder" }),
    });
    expect(grantRes.status).toBe(200);
    const grantData = await grantRes.json();
    expect(grantData.ok).toBe(true);
    const grantId = grantData.grant.id;

    // Mock desktop agent call for /api/files/list
    vi.spyOn(TaskManager, "callDesktopAgent").mockResolvedValue({
      ok: true,
      result: { items: ["subfolder/"], count: 1 },
    });

    const listOk = await fetch(`${baseUrl}/api/files/list`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ path: sandboxDir }),
    });
    expect(listOk.status).toBe(200);

    // Revoke via HTTP API
    const revokeRes = await fetch(`${baseUrl}/api/security/location-grants?id=${encodeURIComponent(grantId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(revokeRes.status).toBe(200);

    // Access is immediately blocked again
    const listBlocked = await fetch(`${baseUrl}/api/files/list`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ path: sandboxDir }),
    });
    expect(listBlocked.status).toBe(403);
    const blockedJson = await listBlocked.json();
    expect(blockedJson.requiresLocationGrant).toBe(true);
    expect(blockedJson.code).toBe("LOCATION_NOT_AUTHORIZED");
  });

  it("8. .env, private keys, protected Windows directories, traversal, and junction escapes remain blocked even with a folder grant", async () => {
    grantLocationAccess(sandboxDir, { type: "folder" });

    // Protected files inside granted folder remain blocked
    const envCheck = await securityPolicyEngine.validateArguments(
      "readFile",
      { path: path.join(sandboxDir, ".env") },
      localCtx,
    );
    expect(envCheck.valid).toBe(false);
    expect(envCheck.code).toBe("PROTECTED_SECRET_PATH");

    const keyGrant = grantLocationAccess("C:\\Users\\SANDEEP\\.ssh\\id_rsa", { type: "file" });
    expect(keyGrant.granted).toBe(false);
    expect(keyGrant.code).toBe("PROTECTED_SECRET_PATH");

    const sysGrant = grantLocationAccess("C:\\Windows\\System32", { type: "folder" });
    expect(sysGrant.granted).toBe(false);
    expect(sysGrant.code).toBe("PROTECTED_SYSTEM_LOCATION");

    const travCheck = await securityPolicyEngine.validateArguments(
      "readFile",
      { path: `${sandboxDir}\\..\\OUTSIDE_PRIVATE\\private.txt` },
      localCtx,
    );
    expect(travCheck.valid).toBe(false);
    expect(travCheck.code).toBe("PATH_ESCAPE_BLOCKED");

    // Junction escape from inside granted folder to outside directory (Windows NTFS junction)
    if (process.platform === "win32") {
      const junctionPath = path.join(sandboxDir, "escape_junction");
      let created = false;
      try {
        fs.symlinkSync(outsideSecretDir, junctionPath, "junction");
        created = true;
      } catch {
        created = false;
      }
      if (created) {
        const escapedFile = path.join(junctionPath, "private.txt");
        expect(isPathAuthorizedByGrant(escapedFile)).toBe(false);
        const juncCheck = await securityPolicyEngine.validateArguments(
          "readFile",
          { path: escapedFile },
          localCtx,
        );
        expect(juncCheck.valid).toBe(false);
        expect(juncCheck.code).toBe("PATH_ESCAPE_BLOCKED");
      }
    }
  });

  it("9. Read location grant does not silently authorize destructive modifications", async () => {
    grantLocationAccess(sandboxDir, { type: "folder" });

    // Read is permitted
    const readVal = await securityPolicyEngine.validateArguments(
      "readFile",
      { path: sandboxFile },
      localCtx,
    );
    expect(readVal.valid).toBe(true);

    // Modifying/creating/deleting/renaming on a read-only grant is blocked when locked
    for (const [tool, args] of [
      ["modifyFile", { path: sandboxFile, content: "overwrite", mode: "overwrite" }],
      ["createFile", { path: path.join(sandboxDir, "new.txt"), content: "x" }],
      ["deleteFile", { path: sandboxFile }],
      ["renameFile", { path: sandboxFile, new_name: "renamed.txt" }],
    ] as const) {
      const val = await securityPolicyEngine.validateArguments(tool, { ...args }, localCtx);
      expect(val.valid).toBe(false);
      expect(val.code).toBe("READ_ONLY_GRANT");
    }

    // Even when DesktopSecurityGate is unlocked, modifying still requires explicit confirmation
    desktopSecurityGate.setPasscode("Fix1TestCode99");
    desktopSecurityGate.verifyPasscode("Fix1TestCode99");
    const modDec = await securityPolicyEngine.evaluateRequest(
      "modifyFile",
      { path: sandboxFile, content: "overwrite", mode: "overwrite" },
      localCtx,
    );
    expect(modDec.allowed).toBe(false);
    expect(modDec.decision).toBe("REQUIRE_CONFIRMATION");
  });

  it("10. Existing workspace operations continue working without location grant prompts", async () => {
    const wsFile = path.join(process.cwd(), "package.json");
    expect(isPathWithinSafeRoots(wsFile, process.cwd())).toBe(true);

    const dec = await securityPolicyEngine.evaluateRequest("readFile", { path: wsFile }, localCtx);
    expect(dec.allowed).toBe(true);

    // Tampered grant store fails closed
    grantLocationAccess(sandboxDir, { type: "folder" });
    const raw = JSON.parse(fs.readFileSync(grantStorePath, "utf-8"));
    raw.hmac = "0".repeat(64);
    fs.writeFileSync(grantStorePath, JSON.stringify(raw), "utf-8");
    expect(listLocationGrants()).toEqual([]);
    expect(isPathAuthorizedByGrant(sandboxFile)).toBe(false);

    // Explicit revoke API on nonexistent returns revoked:false
    expect(revokeLocationAccess("nonexistent-id").revoked).toBe(false);
  });
});
