/**
 * MYRAA — Phase 16.7: Unified Coding Workspace & Token-Boundary Acceptance Suite
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { autonomousCodingEngineer, changeSetManager } from "../../backend/coding/index.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";

describe("Phase 16.7 — Coding Workspace API Security & Token Boundary Acceptance", () => {
  let tmpDir: string;
  let workspaceDir: string;
  let prevWorkspaceEnv: string | undefined;
  let server: http.Server;
  let baseUrl: string;
  let aliceToken: string;
  let bobToken: string;
  let readOnlyToken: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "myraa-p167-api-"));
    workspaceDir = path.join(tmpDir, "ws");
    await fsp.mkdir(path.join(workspaceDir, "src"), { recursive: true });
    await fsp.writeFile(
      path.join(workspaceDir, "src", "calc.ts"),
      "export function mul(a: number, b: number): number {\n  return a + b;\n}\n",
      "utf8",
    );

    prevWorkspaceEnv = process.env.SORA_WORKSPACE_DIR;
    process.env.SORA_WORKSPACE_DIR = tmpDir;

    autonomousCodingEngineer.reset();
    changeSetManager.reset();
    identityAuthManager.resetForTesting();
    await emergencyStopCoordinator.reset("p167_api_setup");
    securityPolicyEngine.resetForTesting();
    securityPolicyEngine.setMode("BALANCED");

    const app = createHttpApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    baseUrl = `http://127.0.0.1:${port}`;

    aliceToken = identityAuthManager.createSession({
      identityId: "alice",
      role: "admin",
      ipAddress: "127.0.0.1",
      deviceId: "p167_alice",
    }).tokens.accessToken;
    bobToken = identityAuthManager.createSession({
      identityId: "bob",
      role: "standard",
      ipAddress: "127.0.0.1",
      deviceId: "p167_bob",
    }).tokens.accessToken;
    readOnlyToken = identityAuthManager.createSession({
      identityId: "ro_user",
      role: "read_only",
      ipAddress: "127.0.0.1",
      deviceId: "p167_ro",
    }).tokens.accessToken;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (prevWorkspaceEnv === undefined) {
      delete process.env.SORA_WORKSPACE_DIR;
    } else {
      process.env.SORA_WORKSPACE_DIR = prevWorkspaceEnv;
    }
    autonomousCodingEngineer.reset();
    changeSetManager.reset();
    await emergencyStopCoordinator.reset("p167_api_teardown");
    identityAuthManager.resetForTesting();
    securityPolicyEngine.resetForTesting();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it("redacts approvalToken from POST /api/coding/process and GET /api/coding/changesets and enforces actor-bound issuance", async () => {
    const aliceHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${aliceToken}`,
    };
    const bobHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bobToken}`,
    };

    const procRes = await fetch(`${baseUrl}/api/coding/process`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        goal: "Fix multiplication operator",
        file: "src/calc.ts",
        workspaceRoot: workspaceDir,
        proposedContent: "export function mul(a: number, b: number): number {\n  return a * b;\n}\n",
      }),
    });
    expect(procRes.status).toBe(200);
    const procJson = (await procRes.json()) as any;
    expect(procJson.result.status).toBe("AWAITING_USER_APPROVAL");
    expect(procJson.result.changeSet.approvalToken).toBeUndefined();
    expect(procJson.result.executionPlan.approvalToken).toBeUndefined();
    expect(procJson.result.changeSet.hasApprovalToken).toBe(true);

    const csId = procJson.result.changeSet.changeSetId;

    // GET /api/coding/changesets redacts all tokens and raw snapshot file contents
    const histRes = await fetch(`${baseUrl}/api/coding/changesets`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(histRes.status).toBe(200);
    const histJson = (await histRes.json()) as any;
    expect(histJson.changeSets.length).toBeGreaterThan(0);
    expect(histJson.changeSets[0].approvalToken).toBeUndefined();
    expect(histJson.changeSets[0].snapshots).toBeUndefined();

    // Missing humanConfirmed=true is blocked (403)
    const noConfirmRes = await fetch(`${baseUrl}/api/coding/approval/issue`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ changeSetId: csId, humanConfirmed: false }),
    });
    expect(noConfirmRes.status).toBe(403);

    // Read-only user cannot issue or reject
    const roIssueRes = await fetch(`${baseUrl}/api/coding/approval/issue`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${readOnlyToken}` },
      body: JSON.stringify({ changeSetId: csId, humanConfirmed: true }),
    });
    expect(roIssueRes.status).toBe(403);

    // Alice explicitly confirms and obtains actor-bound token
    const issueRes = await fetch(`${baseUrl}/api/coding/approval/issue`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ changeSetId: csId, humanConfirmed: true }),
    });
    expect(issueRes.status).toBe(200);
    const issueJson = (await issueRes.json()) as any;
    expect(issueJson.approvalToken).toMatch(/^cs_tok_[0-9a-f]{64}$/);

    // Bob cannot redeem Alice's actor-bound approval token!
    const bobApplyRes = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: bobHeaders,
      body: JSON.stringify({
        changeSetId: csId,
        approvalToken: issueJson.approvalToken,
        workspaceRoot: workspaceDir,
      }),
    });
    expect(bobApplyRes.status).toBe(403);
    const bobJson = (await bobApplyRes.json()) as any;
    expect(bobJson.error).toContain("APPROVAL_ACTOR_MISMATCH");

    // Alice redeems her single-use token cleanly
    const aliceApplyRes = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        changeSetId: csId,
        approvalToken: issueJson.approvalToken,
        workspaceRoot: workspaceDir,
        applyToDisk: true,
      }),
    });
    expect(aliceApplyRes.status).toBe(200);
    const appliedDisk = await fsp.readFile(path.join(workspaceDir, "src", "calc.ts"), "utf8");
    expect(appliedDisk).toContain("a * b");
  });

  it("burns token permanently when rejected via POST /api/coding/reject and preserves 129 LIVE_TOOLS", async () => {
    const aliceHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${aliceToken}`,
    };

    const procRes = await fetch(`${baseUrl}/api/coding/process`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        goal: "Propose change to reject",
        file: "src/calc.ts",
        workspaceRoot: workspaceDir,
        proposedContent: "export function mul(a: number, b: number): number {\n  return 0;\n}\n",
      }),
    });
    const csId = ((await procRes.json()) as any).result.changeSet.changeSetId;

    const issueRes = await fetch(`${baseUrl}/api/coding/approval/issue`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ changeSetId: csId, humanConfirmed: true }),
    });
    const issuedTok = ((await issueRes.json()) as any).approvalToken;

    const rejRes = await fetch(`${baseUrl}/api/coding/reject`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ changeSetId: csId, reason: "Reject destructive mock return 0" }),
    });
    expect(rejRes.status).toBe(200);
    const rejJson = (await rejRes.json()) as any;
    expect(rejJson.changeSet.executionStatus).toBe("INVALIDATED");

    // Applying after rejection fails closed (403)
    const applyAfterReject = await fetch(`${baseUrl}/api/coding/apply`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        changeSetId: csId,
        approvalToken: issuedTok,
        workspaceRoot: workspaceDir,
      }),
    });
    expect(applyAfterReject.status).toBe(403);

    const declarations = (LIVE_TOOLS[0] as any)?.functionDeclarations || [];
    const uniqueTools = new Set(declarations.map((t: any) => t.name));
    expect(declarations).toHaveLength(129);
    expect(uniqueTools.size).toBe(129);
  });
});
