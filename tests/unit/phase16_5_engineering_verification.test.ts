import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import {
  EngineeringRunner,
  engineeringRunner,
} from "../../backend/coding/EngineeringRunner.ts";
import {
  AutonomousCodingEngineer,
  MAX_CODING_DIAGNOSIS_RETRIES,
} from "../../backend/coding/AutonomousCodingEngineer.ts";
import { changeSetManager } from "../../backend/coding/ChangeSetManager.ts";
import { unifiedDiffEngine } from "../../backend/coding/UnifiedDiffEngine.ts";
import { evidenceCollector } from "../../backend/coding/EvidenceCollector.ts";
import { executorAgent, verifierAgent } from "../../backend/multiagent/index.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";

describe("Phase 16.5 — Real Build, Test, Lint Execution & Bounded Self-Correction", () => {
  const tempDirs: string[] = [];

  function makeTempRepo(prefix = "myraa_p16_5_"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(async () => {
    executorAgent.setMockExecutor(undefined);
    changeSetManager.reset();
    securityPolicyEngine.resetForTesting();
    identityAuthManager.resetForTesting();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("p16_5_setup");
    }
  });

  afterEach(async () => {
    executorAgent.setMockExecutor(undefined);
    engineeringRunner.cancelActiveRuns("test_teardown");
    changeSetManager.reset();
    securityPolicyEngine.resetForTesting();
    identityAuthManager.resetForTesting();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("p16_5_teardown");
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore Windows handle lock on cleanup
      }
    }
  });

  it("1. Runs real TypeScript (tsc --noEmit) & build checks with parsed file/line/code diagnostics", async () => {
    const root = makeTempRepo();
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext" },
        include: ["src/**/*.ts"],
      }),
      "utf-8",
    );
    fs.mkdirSync(path.join(root, "src"), { recursive: true });

    // Failing TypeScript file (real TS2322 type mismatch)
    fs.writeFileSync(
      path.join(root, "src", "calc.ts"),
      `export function sum(a: number, b: number): number {\n  return "not a number";\n}\n`,
      "utf-8",
    );

    const runner = new EngineeringRunner();
    const failRes = await runner.runCheck("tsc", root);
    expect(failRes.executed).toBe(true);
    expect(failRes.verified).toBe(false);
    expect(failRes.status).toBe("FAILED");
    expect(failRes.exitCode).not.toBe(0);
    expect(failRes.durationMs).toBeGreaterThan(0);
    expect(failRes.failureCategory).toBe("BUILD_ERROR");
    expect(failRes.diagnostics.length).toBeGreaterThanOrEqual(1);
    expect(failRes.diagnostics[0].filePath).toContain("src/calc.ts");
    expect(failRes.diagnostics[0].line).toBe(2);
    expect(failRes.diagnostics[0].code).toBe("TS2322");

    // Fix the file and verify real passing tsc + build
    fs.writeFileSync(
      path.join(root, "src", "calc.ts"),
      `export function sum(a: number, b: number): number {\n  return a + b;\n}\n`,
      "utf-8",
    );
    const passRes = await runner.runCheck("tsc", root);
    expect(passRes.executed).toBe(true);
    expect(passRes.verified).toBe(true);
    expect(passRes.status).toBe("PASSED");
    expect(passRes.exitCode).toBe(0);
    expect(passRes.diagnostics).toEqual([]);

    const buildRes = await runner.runCheck("build", root);
    expect(buildRes.executed).toBe(true);
    expect(buildRes.verified).toBe(true);
    expect(buildRes.status).toBe("PASSED");
    expect(buildRes.exitCode).toBe(0);
  });

  it("2. Runs real Pytest, Vitest, and Ruff lint with exact counts, diagnostics, and UNVERIFIED false-success prevention", async () => {
    const root = makeTempRepo();

    // 2a. Real Python files + failing pytest + ruff lint violation
    fs.writeFileSync(
      path.join(root, "app.py"),
      `import os\n\ndef add(a, b):\n    return a - b\n`,
      "utf-8",
    );
    fs.writeFileSync(
      path.join(root, "test_app.py"),
      `from app import add\n\ndef test_ok():\n    assert 1 == 1\n\ndef test_fail():\n    assert add(2, 3) == 5\n`,
      "utf-8",
    );

    const runner = new EngineeringRunner();

    const pyFail = await runner.runCheck("pytest", root);
    expect(pyFail.executed).toBe(true);
    expect(pyFail.verified).toBe(false);
    expect(pyFail.status).toBe("FAILED");
    expect(pyFail.counts?.passed).toBe(1);
    expect(pyFail.counts?.failed).toBe(1);
    expect(pyFail.counts?.total).toBe(2);
    expect(pyFail.failureCategory).toBe("TEST_FAILURE");
    expect(pyFail.diagnostics.some((d) => d.filePath?.includes("test_app.py"))).toBe(true);

    // Real ruff lint catches unused `import os` (F401)
    const ruffFail = await runner.runCheck("ruff", root);
    if (ruffFail.executed) {
      expect(ruffFail.status).toBe("FAILED");
      expect(ruffFail.verified).toBe(false);
      expect(ruffFail.failureCategory).toBe("LINT_ERROR");
      expect(ruffFail.diagnostics.some((d) => d.code === "F401" && d.line === 1)).toBe(true);
    } else {
      expect(ruffFail.status).toBe("UNVERIFIED");
      expect(ruffFail.verified).toBe(false);
    }

    // 2b. Real Vitest failing & passing in isolated temp workspace
    fs.writeFileSync(
      path.join(root, "vitest.config.ts"),
      `export default { test: { include: ["*.test.ts"] } };\n`,
      "utf-8",
    );
    fs.writeFileSync(
      path.join(root, "sample.test.ts"),
      `import { describe, it, expect } from "vitest";\ndescribe("real vitest", () => {\n  it("passes one", () => { expect(1).toBe(1); });\n  it("fails one", () => { expect(2).toBe(3); });\n});\n`,
      "utf-8",
    );
    const vitestFail = await runner.runCheck("vitest", root, { targetFiles: ["sample.test.ts"] });
    expect(vitestFail.executed).toBe(true);
    expect(vitestFail.verified).toBe(false);
    expect(vitestFail.status).toBe("FAILED");
    expect(vitestFail.counts?.passed).toBe(1);
    expect(vitestFail.counts?.failed).toBe(1);

    // Fix Vitest & pytest & ruff
    fs.writeFileSync(
      path.join(root, "sample.test.ts"),
      `import { describe, it, expect } from "vitest";\ndescribe("real vitest", () => {\n  it("passes cleanly", () => { expect(2 + 3).toBe(5); });\n});\n`,
      "utf-8",
    );
    const vitestPass = await runner.runCheck("vitest", root, { targetFiles: ["sample.test.ts"] });
    expect(vitestPass.executed).toBe(true);
    expect(vitestPass.verified).toBe(true);
    expect(vitestPass.status).toBe("PASSED");
    expect(vitestPass.counts?.passed).toBe(1);
    expect(vitestPass.counts?.failed).toBe(0);

    // 2c. False-success prevention: uninstalled eslint -> UNVERIFIED (never fake PASS!)
    const eslintRes = await runner.runCheck("eslint", root);
    expect(eslintRes.executed).toBe(false);
    expect(eslintRes.verified).toBe(false);
    expect(eslintRes.status).toBe("UNVERIFIED");

    // Empty dir pytest (exit code 5) -> UNVERIFIED
    const emptyDir = makeTempRepo("myraa_empty_");
    const emptyPytest = await runner.runCheck("pytest", emptyDir);
    expect(emptyPytest.executed).toBe(false);
    expect(emptyPytest.verified).toBe(false);
    expect(emptyPytest.status).toBe("UNVERIFIED");
  }, 30_000);

  it("3. Enforces timeouts, AbortSignal cancellation, Emergency Stop, invalid runner blocks, and workspace escape checks", async () => {
    const root = makeTempRepo();
    fs.writeFileSync(
      path.join(root, "test_slow.py"),
      `import time\n\ndef test_sleep():\n    time.sleep(5)\n    assert True\n`,
      "utf-8",
    );

    const runner = new EngineeringRunner();

    // 3a. Timeout enforcement
    const timeoutRes = await runner.runCheck("pytest", root, { timeoutMs: 600 });
    expect(timeoutRes.timedOut).toBe(true);
    expect(timeoutRes.status).toBe("TIMEOUT");
    expect(timeoutRes.verified).toBe(false);

    // 3b. Process cancellation via AbortController
    const ac = new AbortController();
    const cancelPromise = runner.runCheck("pytest", root, { timeoutMs: 10_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 150);
    const cancelRes = await cancelPromise;
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.status).toBe("CANCELLED");
    expect(cancelRes.verified).toBe(false);

    // 3c. Emergency Stop halt
    await emergencyStopCoordinator.trigger({ source: "desktop_ui", reason: "p16_5_test" });
    const estopRes = await runner.runCheck("pytest", root);
    expect(estopRes.status).toBe("BLOCKED");
    expect(estopRes.verified).toBe(false);
    await emergencyStopCoordinator.reset("p16_5_test_reset");

    // 3d. Invalid runner & shell injection / workspace escape rejection
    const badRunner = await runner.runCheck("powershell -c whoami", root);
    expect(badRunner.status).toBe("BLOCKED");
    expect(badRunner.verified).toBe(false);

    const badArg = await runner.runCheck("pytest", root, { targetFiles: ["test_slow.py; dir"] });
    expect(badArg.status).toBe("BLOCKED");

    await expect(
      runner.runCheck("pytest", root, { targetFiles: ["../../outside_test.py"] }),
    ).rejects.toThrow(/outside active workspace boundary/i);
  }, 20_000);

  it("4. Connects ExecutorAgent, EvidenceCollector, and VerifierAgent without mocked PASS fallbacks", async () => {
    // 4a. ExecutorAgent without mock/runner fails honestly instead of returning fake ok: true
    const bareExec = await executorAgent.execute({
      id: "act_unimpl",
      capability: "code.applyFix",
      toolName: "replaceFileContent",
      args: { filePath: "src/foo.ts" },
      summary: "No patch or workspace",
      isStateChanging: true,
      riskLevel: "MEDIUM",
      targetDevice: "DESKTOP",
    });
    expect(bareExec.result.ok).toBe(false);
    expect(bareExec.result.executed).toBe(false);
    expect(bareExec.result.error).toMatch(/UNVERIFIED_EXECUTOR/);

    // 4b. VerifierAgent reports UNVERIFIED when executed=false or checks missing (no false PASS)
    const unverif = await verifierAgent.verify("Check tests", {
      ok: true,
      executed: false,
      exitCode: 0,
    });
    expect(unverif.result.verified).toBe(false);
    expect(unverif.result.status).toBe("UNVERIFIED");

    const emptyVerif = await verifierAgent.verify(
      "Check runner",
      { ok: true, exitCode: 0 },
      { runnerResults: [] },
    );
    expect(emptyVerif.result.verified).toBe(false);
    expect(emptyVerif.result.status).toBe("UNVERIFIED");

    // 4c. EvidenceCollector grounds diagnosis in actual disk AST & runner diagnostics without fake stubs
    const root = makeTempRepo();
    fs.writeFileSync(path.join(root, "auth.ts"), "export function verify(x: string): number {\n  return x;\n}\n", "utf-8");
    const realTsc = await engineeringRunner.runCheck("tsc", root);
    const rca = evidenceCollector.analyzeEvidence({
      goal: "Fix verify return type in auth.ts",
      targetFiles: ["auth.ts"],
      workspaceRoot: root,
      runnerResults: [realTsc],
    });
    expect(rca.evidence.some((e) => e.classification === "OBSERVED_FACT" && e.snippet.includes("TS2322"))).toBe(true);
    expect(JSON.stringify(rca.evidence)).not.toContain("jwt.verify(token, secret, { maxAge: '15m' })");
  });

  it("5. Enforces Diagnose -> Fix Proposal -> Human Approval -> Patch -> Retest with max 2 retries and halt rules", async () => {
    const engineer = new AutonomousCodingEngineer();
    const root = makeTempRepo();
    const brokenCode = "export function double(n: number): number {\n  return 'broken';\n}\n";
    const fixedCode = "export function double(n: number): number {\n  return n * 2;\n}\n";
    fs.writeFileSync(path.join(root, "double.ts"), brokenCode, "utf-8");

    // Step 1: Bounded diagnosis attempt #1 proposes patch awaiting cryptographic human approval
    const diag1 = await engineer.runBoundedDiagnosis({
      goal: "Fix TS2322 error in double.ts",
      workspaceRoot: root,
      file: "double.ts",
      checks: ["tsc"],
      retryAttempt: 1,
      proposedContent: fixedCode,
    });
    expect(diag1.status).toBe("AWAITING_USER_APPROVAL");
    expect(diag1.requiresUserApproval).toBe(true);
    expect(diag1.runnerResults?.[0].status).toBe("FAILED");
    expect(diag1.retryState?.failureSignature).toContain("BUILD_ERROR::tsc");
    // Disk MUST still be untouched before human approval
    expect(fs.readFileSync(path.join(root, "double.ts"), "utf-8")).toBe(brokenCode);

    // Step 2: Unapproved or wrong token cannot apply correction
    const badTok = await engineer.applyCorrectionAndRetest({
      goal: "Apply fix",
      changeSetId: diag1.changeSet!.changeSetId,
      approvalToken: "cs_tok_forged",
      workspaceRoot: root,
      checks: ["tsc"],
      retryAttempt: 1,
    });
    expect(badTok.status).toBe("BLOCKED");
    expect(fs.readFileSync(path.join(root, "double.ts"), "utf-8")).toBe(brokenCode);

    // Step 3: Valid human approval -> atomic patch -> real tsc retest -> COMPLETED & verified
    const retestOk = await engineer.applyCorrectionAndRetest({
      goal: "Apply fix",
      changeSetId: diag1.changeSet!.changeSetId,
      approvalToken: diag1.changeSet!.approvalToken!,
      workspaceRoot: root,
      checks: ["tsc"],
      retryAttempt: 1,
    });
    expect(retestOk.status).toBe("COMPLETED");
    expect(retestOk.verificationReport?.verified).toBe(true);
    expect(retestOk.verificationReport?.buildCheckPassed).toBe(true);
    expect(retestOk.verificationReport?.exitCode).toBe(0);
    expect(retestOk.appliedTransaction?.modifiedFiles).toEqual(["double.ts"]);
    expect(fs.readFileSync(path.join(root, "double.ts"), "utf-8")).toBe(fixedCode);

    // Step 4: Hard max 2 retries limit enforcement (attempt 3 blocked)
    expect(MAX_CODING_DIAGNOSIS_RETRIES).toBe(2);
    const overLimit = await engineer.runBoundedDiagnosis({
      goal: "Retry #3 exceeds retry budget",
      workspaceRoot: root,
      file: "double.ts",
      checks: ["tsc"],
      retryAttempt: 3,
    });
    expect(overLimit.status).toBe("FAILED");
    expect(overLimit.blockReason).toMatch(/RETRY_LIMIT_EXCEEDED/);
    expect(overLimit.retryState?.exhausted).toBe(true);

    // Step 5: Repeated identical failure signature halts immediately
    fs.writeFileSync(path.join(root, "double.ts"), brokenCode, "utf-8");
    const firstDiag = await engineer.runBoundedDiagnosis({
      goal: "Diagnose repeated bug",
      workspaceRoot: root,
      file: "double.ts",
      checks: ["tsc"],
      retryAttempt: 0,
      proposedPatch: unifiedDiffEngine.createUnifiedDiff("double.ts", brokenCode, "export function double(n: number): number {\n  return 'still_broken';\n}\n"),
    });
    const sig = firstDiag.retryState?.failureSignature!;
    expect(sig).toBeDefined();

    const repeatedDiag = await engineer.runBoundedDiagnosis({
      goal: "Diagnose repeated bug again",
      workspaceRoot: root,
      file: "double.ts",
      checks: ["tsc"],
      retryAttempt: 1,
      previousFailureSignature: sig,
      proposedContent: fixedCode,
    });
    expect(repeatedDiag.status).toBe("FAILED");
    expect(repeatedDiag.blockReason).toMatch(/REPEATED_FAILURE_HALTED/);
    expect(repeatedDiag.retryState?.repeatedFailureHalted).toBe(true);
  });

  it("6. Exposes authenticated /api/coding/verify & /self-correct routes and preserves 129 LIVE_TOOLS", async () => {
    const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
    const names = decls.map((d: any) => d.name);
    expect(names.length).toBe(129);
    expect(new Set(names).size).toBe(129);

    const app = createHttpApp();
    let server!: http.Server;
    let baseUrl = "";
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    try {
      const admin = identityAuthManager.createSession({
        deviceId: "dev_p16_5",
        identityId: "p16_5_admin",
        role: "admin",
        ipAddress: "127.0.0.1",
        userAgent: "vitest-p16-5",
      });
      const guest = identityAuthManager.createSession({
        deviceId: "dev_p16_5_guest",
        identityId: "p16_5_guest",
        role: "guest",
        ipAddress: "127.0.0.1",
        userAgent: "vitest-p16-5",
      });
      const adminHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin.tokens.accessToken}`,
      };
      const guestHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guest.tokens.accessToken}`,
      };

      // Auth & RBAC enforcement
      expect(
        (await fetch(`${baseUrl}/api/coding/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ checks: ["tsc"] }),
        })).status,
      ).toBe(401);

      expect(
        (await fetch(`${baseUrl}/api/coding/verify`, {
          method: "POST",
          headers: guestHeaders,
          body: JSON.stringify({ checks: ["tsc"] }),
        })).status,
      ).toBe(403);

      // Invalid runner & workspace escape rejected
      expect(
        (await fetch(`${baseUrl}/api/coding/verify`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ checks: ["bash -c id"] }),
        })).status,
      ).toBe(400);

      expect(
        (await fetch(`${baseUrl}/api/coding/verify`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ checks: ["tsc"], workspaceRoot: "../../outside" }),
        })).status,
      ).toBe(403);

      // Real tsc verification on active repo
      const tscRes = await fetch(`${baseUrl}/api/coding/verify`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ checks: ["tsc"] }),
      });
      expect(tscRes.status).toBe(200);
      const tscJson = await tscRes.json() as any;
      expect(tscJson.ok).toBe(true);
      expect(tscJson.status).toBe("PASSED");
      expect(tscJson.runnerResults[0].exitCode).toBe(0);

      // Uninstalled eslint over HTTP reports UNVERIFIED (ok=false, status=UNVERIFIED)
      const eslintRes = await fetch(`${baseUrl}/api/coding/verify`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ checks: ["eslint"] }),
      });
      expect(eslintRes.status).toBe(200);
      const eslintJson = await eslintRes.json() as any;
      expect(eslintJson.ok).toBe(false);
      expect(eslintJson.status).toBe("UNVERIFIED");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);
});
