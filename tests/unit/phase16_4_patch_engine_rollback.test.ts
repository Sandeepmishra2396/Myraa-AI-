import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import {
  UnifiedDiffEngine,
  unifiedDiffEngine,
  sha256Hex,
} from "../../backend/coding/UnifiedDiffEngine.ts";
import {
  ChangeSetManager,
  changeSetManager,
} from "../../backend/coding/ChangeSetManager.ts";
import { autonomousCodingEngineer } from "../../backend/coding/AutonomousCodingEngineer.ts";
import { TaskPlanner } from "../../backend/planner/TaskPlanner.ts";
import { GoalParser } from "../../backend/planner/GoalParser.ts";
import { plannerCoordinator } from "../../backend/planner/PlannerCoordinator.ts";
import { stepExecutor } from "../../backend/planner/StepExecutor.ts";
import { checkpointManager } from "../../backend/planner/CheckpointManager.ts";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine.ts";
import { emergencyStopCoordinator } from "../../backend/remote/EmergencyStopCoordinator.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";
import {
  registerSafeRoot,
  clearDynamicSafeRoots,
} from "../../backend/security/PermissionManager.ts";

describe("Phase 16.4 — Deterministic Diff/Patch Engine & Atomic Snapshot Rollback", () => {
  const tempDirs: string[] = [];

  function makeTempWorkspace(prefix = "myraa_p16_4_"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(async () => {
    autonomousCodingEngineer.reset();
    changeSetManager.reset();
    checkpointManager.clearAll();
    securityPolicyEngine.resetForTesting();
    identityAuthManager.resetForTesting();
    clearDynamicSafeRoots();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("p16_4_setup");
    }
  });

  afterEach(async () => {
    autonomousCodingEngineer.reset();
    changeSetManager.reset();
    checkpointManager.clearAll();
    securityPolicyEngine.resetForTesting();
    identityAuthManager.resetForTesting();
    clearDynamicSafeRoots();
    if (emergencyStopCoordinator.isActive()) {
      await emergencyStopCoordinator.reset("p16_4_teardown");
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup locks on Windows
      }
    }
  });

  it("1. Parses and previews multi-file, multi-hunk diffs (modify, create, delete) without mutating disk", () => {
    const root = makeTempWorkspace();
    const fileA = [
      "const a = 1;",
      "const b = 2;",
      "const c = 3;",
      "const d = 4;",
      "const e = 5;",
      "const f = 6;",
      "const g = 7;",
      "const h = 8;",
      "const i = 9;",
      "const j = 10;",
    ].join("\n") + "\n";
    fs.writeFileSync(path.join(root, "alpha.ts"), fileA, "utf-8");
    fs.writeFileSync(path.join(root, "obsolete.ts"), "old line 1\nold line 2\n", "utf-8");

    const multiHunkAlpha = [
      "--- a/alpha.ts",
      "+++ b/alpha.ts",
      "@@ -1,3 +1,3 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 200;",
      " const c = 3;",
      "@@ -8,3 +8,4 @@",
      " const h = 8;",
      " const i = 9;",
      " const j = 10;",
      "+const k = 11;",
      "--- /dev/null",
      "+++ b/sub/created.ts",
      "@@ -0,0 +1,2 @@",
      "+export const createdFlag = true;",
      "+export const version = 2;",
      "--- a/obsolete.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-old line 1",
      "-old line 2",
      "",
    ].join("\n");

    const engine = new UnifiedDiffEngine();
    const preview = engine.previewPatch(root, multiHunkAlpha);
    expect(preview.valid).toBe(true);
    expect(preview.errors).toEqual([]);
    expect(preview.targetFiles).toEqual(["alpha.ts", "sub/created.ts", "obsolete.ts"]);

    const alphaPrev = preview.files.find((f) => f.filePath === "alpha.ts")!;
    expect(alphaPrev.operation).toBe("modify");
    expect(alphaPrev.hunksApplied).toBe(2);
    expect(alphaPrev.linesAdded).toBe(2);
    expect(alphaPrev.linesRemoved).toBe(1);
    expect(alphaPrev.afterContent).toContain("const b = 200;");
    expect(alphaPrev.afterContent).toContain("const k = 11;");
    expect(alphaPrev.currentHash).toBe(sha256Hex(fileA));

    const createdPrev = preview.files.find((f) => f.filePath === "sub/created.ts")!;
    expect(createdPrev.operation).toBe("create");
    expect(createdPrev.existsBefore).toBe(false);
    expect(createdPrev.currentHash).toBeNull();
    expect(createdPrev.afterContent).toContain("createdFlag = true;");

    const deletedPrev = preview.files.find((f) => f.filePath === "obsolete.ts")!;
    expect(deletedPrev.operation).toBe("delete");
    expect(deletedPrev.afterContent).toBeNull();

    // Dry-run invariant: disk MUST NOT be modified!
    expect(fs.readFileSync(path.join(root, "alpha.ts"), "utf-8")).toBe(fileA);
    expect(fs.existsSync(path.join(root, "sub", "created.ts"))).toBe(false);
    expect(fs.existsSync(path.join(root, "obsolete.ts"))).toBe(true);
  });

  it("2. Rejects malformed diffs, conflicts, overlapping hunks, ambiguity, silent create overwrites, and protected/traversal paths", () => {
    const root = makeTempWorkspace();
    fs.writeFileSync(path.join(root, "dup.ts"), "x\nreturn val;\ny\nx\nreturn val;\ny\n", "utf-8");
    fs.writeFileSync(path.join(root, "existing.ts"), "already exists\n", "utf-8");
    const engine = new UnifiedDiffEngine();

    // Malformed / count mismatch
    const badCount = "--- a/existing.ts\n+++ b/existing.ts\n@@ -1,5 +1,1 @@\n-already exists\n+new\n";
    expect(engine.previewPatch(root, badCount).valid).toBe(false);
    expect(engine.previewPatch(root, badCount).errors[0]).toMatch(/HUNK_COUNT_MISMATCH/);

    // Conflict mismatch
    const conflictDiff = "--- a/existing.ts\n+++ b/existing.ts\n@@ -1,1 +1,1 @@\n-does not match\n+new\n";
    const conflictRes = engine.previewPatch(root, conflictDiff);
    expect(conflictRes.valid).toBe(false);
    expect(conflictRes.errors[0]).toMatch(/PATCH_CONFLICT/);

    // Ambiguity detection (shifted offset matches 2 identical blocks!)
    const ambigDiff = "--- a/dup.ts\n+++ b/dup.ts\n@@ -9,3 +9,3 @@\n x\n-return val;\n+return 0;\n y\n";
    const ambigRes = engine.previewPatch(root, ambigDiff);
    expect(ambigRes.valid).toBe(false);
    expect(ambigRes.errors[0]).toMatch(/PATCH_AMBIGUOUS/);

    // Overlapping hunks
    const overlapDiff = [
      "--- a/dup.ts",
      "+++ b/dup.ts",
      "@@ -1,3 +1,3 @@",
      " x",
      "-return val;",
      "+return 1;",
      " y",
      "@@ -2,2 +2,2 @@",
      " return val;",
      "-y",
      "+z",
    ].join("\n");
    const overlapRes = engine.previewPatch(root, overlapDiff);
    expect(overlapRes.valid).toBe(false);
    expect(overlapRes.errors[0]).toMatch(/HUNK_OVERLAP_CONFLICT/);

    // Refuse silent overwrite on create
    const createExisting = "--- /dev/null\n+++ b/existing.ts\n@@ -0,0 +1,1 @@\n+overwrite attempt\n";
    const overwriteRes = engine.previewPatch(root, createExisting);
    expect(overwriteRes.valid).toBe(false);
    expect(overwriteRes.errors[0]).toMatch(/FILE_ALREADY_EXISTS/);

    // Protected paths (.env, .git, secrets.json) & traversal
    for (const badPath of [".env", ".git/config", "secrets.json", "../escape.ts"]) {
      const pDiff = `--- /dev/null\n+++ b/${badPath}\n@@ -0,0 +1,1 @@\n+bad\n`;
      const prev = engine.previewPatch(root, pDiff);
      expect(prev.valid).toBe(false);
    }
  });

  it("3. Enforces concurrent-modification detection, scope-drift prevention, and full atomic partial-failure recovery", () => {
    const root = makeTempWorkspace();
    const storeFile = path.join(root, ".changesets_test.json");
    const csm = new ChangeSetManager(storeFile);

    const origA = "export const a = 1;\n";
    const origB = "export const b = 2;\n";
    fs.writeFileSync(path.join(root, "a.ts"), origA, "utf-8");
    fs.writeFileSync(path.join(root, "b.ts"), origB, "utf-8");

    const diffAB = [
      unifiedDiffEngine.createUnifiedDiff("a.ts", origA, "export const a = 10;\n"),
      unifiedDiffEngine.createUnifiedDiff("b.ts", origB, "export const b = 20;\n"),
      "--- /dev/null",
      "+++ b/c.ts",
      "@@ -0,0 +1,1 @@",
      "+export const c = 30;",
    ].join("\n");

    // 3a. Scope drift rejected even with valid token
    const csDrift = csm.createChangeSet({
      taskId: "t_drift",
      patch: diffAB,
      files: ["a.ts"], // b.ts and c.ts not approved!
      risk: "MEDIUM",
      workspaceRoot: root,
    });
    expect(csm.verifyAndConsumeApprovalToken(csDrift.changeSetId, csDrift.approvalToken!).valid).toBe(true);
    const driftApply = csm.applyApprovedChangeSet(csDrift.changeSetId, { workspaceRoot: root });
    expect(driftApply.ok).toBe(false);
    expect(driftApply.error).toMatch(/SCOPE_DRIFT_DETECTED/);
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe(origA);

    // 3b. Concurrent file modification after snapshot capture fails closed
    const csConcurrent = csm.createChangeSet({
      taskId: "t_conc",
      patch: diffAB,
      files: ["a.ts", "b.ts", "c.ts"],
      risk: "MEDIUM",
      workspaceRoot: root,
      captureSnapshots: true,
    });
    fs.writeFileSync(path.join(root, "a.ts"), "export const a = 999;\n", "utf-8");
    csm.verifyAndConsumeApprovalToken(csConcurrent.changeSetId, csConcurrent.approvalToken!);
    const concRes = csm.applyApprovedChangeSet(csConcurrent.changeSetId, { workspaceRoot: root });
    expect(concRes.ok).toBe(false);
    expect(concRes.error).toMatch(/CONCURRENT_MODIFICATION_DETECTED/);

    // Reset disk a.ts for atomic partial-failure test
    fs.writeFileSync(path.join(root, "a.ts"), origA, "utf-8");

    // 3c. Atomic partial-failure recovery: fail right before writing c.ts (after a.ts and b.ts were written)
    const csAtomic = csm.createChangeSet({
      taskId: "t_atomic",
      patch: diffAB,
      files: ["a.ts", "b.ts", "c.ts"],
      risk: "MEDIUM",
      workspaceRoot: root,
      captureSnapshots: true,
    });
    csm.verifyAndConsumeApprovalToken(csAtomic.changeSetId, csAtomic.approvalToken!);
    const txRes = csm.applyApprovedChangeSet(csAtomic.changeSetId, {
      workspaceRoot: root,
      _beforeCommitFile: (fp) => {
        if (fp === "c.ts") {
          throw new Error("SIMULATED_DISK_IO_ERROR");
        }
      },
    });
    expect(txRes.ok).toBe(false);
    expect(txRes.recovered).toBe(true);
    expect(txRes.error).toMatch(/ATOMIC_TRANSACTION_ROLLED_BACK/);
    // Exact byte-for-byte restoration verified!
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe(origA);
    expect(fs.readFileSync(path.join(root, "b.ts"), "utf-8")).toBe(origB);
    expect(fs.existsSync(path.join(root, "c.ts"))).toBe(false);
  });

  it("4. Captures real disk snapshots (no placeholders), verifies integrity hashes, enforces rollback human confirmation, and supports restart recovery", async () => {
    const root = makeTempWorkspace();
    const storeFile = path.join(root, ".persist", "changesets.json");
    const csm1 = new ChangeSetManager(storeFile);

    const origFile = "export function greet() {\n  return 'hello';\n}\n";
    fs.writeFileSync(path.join(root, "greet.ts"), origFile, "utf-8");

    const patch = [
      unifiedDiffEngine.createUnifiedDiff(
        "greet.ts",
        origFile,
        "export function greet(name = 'world') {\n  return `hello ${name}`;\n}\n",
      ),
      "--- /dev/null",
      "+++ b/notes.txt",
      "@@ -0,0 +1,1 @@",
      "+created during patch",
    ].join("\n");

    const cs = csm1.createChangeSet({
      taskId: "t_rb",
      patch,
      files: ["greet.ts", "notes.txt"],
      risk: "HIGH",
      workspaceRoot: root,
      captureSnapshots: true,
    });

    // Real snapshots captured, zero placeholder string
    expect(cs.originalFileBackups["greet.ts"]).toBe(origFile);
    expect(Object.values(cs.originalFileBackups)).not.toContain("// original snapshot before modification");
    expect(cs.snapshots?.["greet.ts"]?.preHash).toBe(sha256Hex(origFile));
    expect(cs.snapshots?.["notes.txt"]?.existsBefore).toBe(false);

    expect(csm1.verifyAndConsumeApprovalToken(cs.changeSetId, cs.approvalToken!).valid).toBe(true);
    const applied = csm1.applyApprovedChangeSet(cs.changeSetId, { workspaceRoot: root });
    expect(applied.ok).toBe(true);
    expect(applied.modifiedFiles).toEqual(["greet.ts"]);
    expect(applied.createdFiles).toEqual(["notes.txt"]);
    expect(fs.readFileSync(path.join(root, "greet.ts"), "utf-8")).toContain("hello ${name}");
    expect(fs.existsSync(path.join(root, "notes.txt"))).toBe(true);

    // Simulate process restart with fresh ChangeSetManager loading from storeFile
    const csmAfterRestart = new ChangeSetManager(storeFile);
    const reloaded = csmAfterRestart.getChangeSet(cs.changeSetId)!;
    expect(reloaded).toBeDefined();
    expect(reloaded.executionStatus).toBe("EXECUTED");
    expect(reloaded.snapshots?.["greet.ts"]?.preHash).toBe(sha256Hex(origFile));

    // Rollback without token -> rejected
    const noTok = csmAfterRestart.rollbackChangeSet(cs.changeSetId, {
      rollbackToken: "",
      workspaceRoot: root,
    });
    expect(noTok.ok).toBe(false);
    expect(noTok.error).toMatch(/ROLLBACK_CONFIRMATION_REQUIRED/);

    // Request human rollback confirmation
    const rbIssued = csmAfterRestart.issueRollbackConfirmation(cs.changeSetId);
    expect(rbIssued.rollbackToken).toMatch(/^rb_tok_[0-9a-f]{64}$/);

    // Tamper check: corrupting stored snapshot content must fail integrity verification BEFORE writing disk
    const savedBeforeContent = reloaded.snapshots!["greet.ts"].beforeContent;
    reloaded.snapshots!["greet.ts"].beforeContent = "CORRUPTED SNAPSHOT";
    const tamperRes = csmAfterRestart.rollbackChangeSet(cs.changeSetId, {
      rollbackToken: rbIssued.rollbackToken,
      workspaceRoot: root,
    });
    expect(tamperRes.ok).toBe(false);
    expect(tamperRes.error).toMatch(/SNAPSHOT_INTEGRITY_FAILED/);
    // File must remain untouched by tampered rollback and token unconsumed
    reloaded.snapshots!["greet.ts"].beforeContent = savedBeforeContent;

    // Lockdown blocks rollback
    securityPolicyEngine.setMode("LOCKDOWN");
    const lockRes = csmAfterRestart.rollbackChangeSet(cs.changeSetId, {
      rollbackToken: rbIssued.rollbackToken,
      workspaceRoot: root,
    });
    expect(lockRes.ok).toBe(false);
    expect(lockRes.error).toMatch(/SECURITY_LOCKDOWN_ACTIVE/);
    securityPolicyEngine.setMode("BALANCED");

    // Valid confirmed rollback succeeds & verifies SHA-256 hashes + removes newly created file
    const okRb = csmAfterRestart.rollbackChangeSet(cs.changeSetId, {
      rollbackToken: rbIssued.rollbackToken,
      workspaceRoot: root,
    });
    expect(okRb.ok).toBe(true);
    expect(okRb.changeSet?.executionStatus).toBe("REVERTED");
    expect(okRb.report?.verifiedFiles.find((v) => v.filePath === "greet.ts")?.verifiedHash).toBe(sha256Hex(origFile));
    expect(fs.readFileSync(path.join(root, "greet.ts"), "utf-8")).toBe(origFile);
    expect(fs.existsSync(path.join(root, "notes.txt"))).toBe(false);

    // Replay of rollback token rejected
    const replayRb = csmAfterRestart.rollbackChangeSet(cs.changeSetId, {
      rollbackToken: rbIssued.rollbackToken,
      workspaceRoot: root,
    });
    expect(replayRb.ok).toBe(false);
    expect(replayRb.error).toMatch(/ROLLBACK_TOKEN_ALREADY_CONSUMED/);
  });

  it("5. Integrates AutonomousCodingEngineer and TaskPlanner without placeholders and applies approved unified diffs", async () => {
    const root = makeTempWorkspace();
    registerSafeRoot(root);

    const beforeCode = "export function add(a: number, b: number) {\n  return a - b;\n}\n";
    const afterCode = "export function add(a: number, b: number) {\n  return a + b;\n}\n";
    fs.writeFileSync(path.join(root, "math.ts"), beforeCode, "utf-8");

    // 5a. TaskPlanner never injects legacy placeholder HTML comment
    const goal = new GoalParser().parse("Fix subtraction bug in math.ts");
    const rawPlan = new TaskPlanner().buildPlan(goal);
    const rawModify = rawPlan.steps.find((s) => s.phase === "modify")!;
    expect(rawModify.toolName).toBe("modifyFile");
    expect(JSON.stringify(rawModify.toolArgs)).not.toContain("<!-- Myraa will generate");

    // 5b. Full AutonomousCodingEngineer lifecycle with real workspace file & snapshot
    const planRes = await autonomousCodingEngineer.processRequest({
      goal: "Fix subtraction bug in math.ts",
      file: "math.ts",
      workspaceRoot: root,
      proposedContent: afterCode,
    });
    expect(planRes.status).toBe("AWAITING_USER_APPROVAL");
    expect(planRes.changeSet?.originalFileBackups["math.ts"]).toBe(beforeCode);
    // File not modified until human approves with token
    expect(fs.readFileSync(path.join(root, "math.ts"), "utf-8")).toBe(beforeCode);

    const applyRes = await autonomousCodingEngineer.processRequest({
      goal: "Fix subtraction bug in math.ts",
      changeSetId: planRes.changeSet!.changeSetId,
      approvalToken: planRes.changeSet!.approvalToken,
      workspaceRoot: root,
    });
    expect(applyRes.status).toBe("COMPLETED");
    expect(applyRes.appliedTransaction?.modifiedFiles).toEqual(["math.ts"]);
    expect(fs.readFileSync(path.join(root, "math.ts"), "utf-8")).toBe(afterCode);

    // 5c. PlannerCoordinator -> StepExecutor unified_diff_changeset lifecycle with human checkpoint
    const plan2Patch = unifiedDiffEngine.createUnifiedDiff(
      "math.ts",
      afterCode,
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    );
    const plan2 = await plannerCoordinator.createPlan("Refactor math.ts return type", {
      proposedPatch: plan2Patch,
      workspaceRoot: root,
    });
    const mod2 = plan2.steps.find((s) => s.phase === "modify")!;
    expect(mod2.toolArgs.workflowMode).toBe("unified_diff_changeset");
    expect(mod2.toolArgs.changeSetId).toBeDefined();

    // Unapproved modify step CANNOT execute (must have human-approved checkpoint first)
    const unapprovedExec = await stepExecutor.executeStep(mod2);
    expect(unapprovedExec.evaluation.status).toBe("critical_failure");
    expect(fs.readFileSync(path.join(root, "math.ts"), "utf-8")).toBe(afterCode);

    // Issue + approve human checkpoint -> StepExecutor executes atomic diff transaction on disk
    const cp = checkpointManager.issue(plan2.id, mod2, "high");
    checkpointManager.approve(cp.id, "Human approved diff");
    mod2.checkpointId = cp.id;
    const approvedExec = await stepExecutor.executeStep(mod2);
    expect(approvedExec.evaluation.status).toBe("success");
    expect(fs.readFileSync(path.join(root, "math.ts"), "utf-8")).toContain("): number");

    // Step WITHOUT a real patch fails closed (no placeholder silent overwrite)
    const noPatchGoal = new GoalParser().parse("Update math.ts");
    const noPatchPlan = new TaskPlanner().buildPlan(noPatchGoal, { workspaceRoot: root });
    const noPatchMod = noPatchPlan.steps.find((s) => s.phase === "modify")!;
    const noPatchCp = checkpointManager.issue(noPatchPlan.id, noPatchMod, "high");
    checkpointManager.approve(noPatchCp.id, "Approved");
    noPatchMod.checkpointId = noPatchCp.id;
    const noPatchRes = await stepExecutor.executeStep(noPatchMod);
    expect(noPatchRes.evaluation.status).toBe("critical_failure");
    expect(noPatchRes.error).toMatch(/PATCH_REQUIRED/);

    await plannerCoordinator.deletePlan(plan2.id);
  });

  it("6. Exposes authenticated /api/coding/preview, /rollback/request, /rollback, redacts tokens, and preserves 129 LIVE_TOOLS", async () => {
    const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
    const names = decls.map((d: any) => d.name);
    expect(names.length).toBe(129);
    expect(new Set(names).size).toBe(129);

    const root = makeTempWorkspace();
    registerSafeRoot(root);
    const orig = "export const mode = 'dev';\n";
    fs.writeFileSync(path.join(root, "cfg.ts"), orig, "utf-8");
    const patch = unifiedDiffEngine.createUnifiedDiff("cfg.ts", orig, "export const mode = 'prod';\n");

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
      const adminSess = identityAuthManager.createSession({
        deviceId: "dev_p16_4_admin",
        identityId: "p16_4_admin",
        role: "admin",
        ipAddress: "127.0.0.1",
        userAgent: "vitest-p16-4",
      });
      const roSess = identityAuthManager.createSession({
        deviceId: "dev_p16_4_ro",
        identityId: "p16_4_ro",
        role: "read_only",
        ipAddress: "127.0.0.1",
        userAgent: "vitest-p16-4",
      });
      const adminHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSess.tokens.accessToken}`,
      };
      const roHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${roSess.tokens.accessToken}`,
      };

      // Unauthenticated preview & rollback rejected (401)
      expect(
        (await fetch(`${baseUrl}/api/coding/preview`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ patch }),
        })).status,
      ).toBe(401);

      // Valid workspace dry-run diff preview returns 200 without touching disk
      const createPreviewDiff = [
        "--- /dev/null",
        "+++ b/__p16_4_dryrun_preview_only__.ts",
        "@@ -0,0 +1,1 @@",
        "+export const previewOnly = true;",
      ].join("\n");
      const okPreview = await fetch(`${baseUrl}/api/coding/preview`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ patch: createPreviewDiff }),
      });
      expect(okPreview.status).toBe(200);
      const okPreviewJson = await okPreview.json() as any;
      expect(okPreviewJson.ok).toBe(true);
      expect(okPreviewJson.preview.valid).toBe(true);
      expect(okPreviewJson.preview.targetFiles).toEqual(["__p16_4_dryrun_preview_only__.ts"]);
      expect(fs.existsSync(path.join(process.cwd(), "__p16_4_dryrun_preview_only__.ts"))).toBe(false);

      // Preview blocks outside workspaceRoot (403)
      const outsidePreview = await fetch(`${baseUrl}/api/coding/preview`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ patch, workspaceRoot: root }),
      });
      expect(outsidePreview.status).toBe(403);

      // Prepare & execute ChangeSet directly on registered temp workspace
      const planRes = await autonomousCodingEngineer.processRequest({
        goal: "Switch cfg.ts mode to prod",
        file: "cfg.ts",
        workspaceRoot: root,
        patch,
      });
      const csId = planRes.changeSet!.changeSetId;
      const appTok = planRes.changeSet!.approvalToken!;

      const applyRes = await fetch(`${baseUrl}/api/coding/apply`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ changeSetId: csId, approvalToken: appTok }),
      });
      expect(applyRes.status).toBe(200);
      expect(fs.readFileSync(path.join(root, "cfg.ts"), "utf-8")).toContain("'prod'");

      // Read-only user cannot request or run rollback (403 RBAC)
      expect(
        (await fetch(`${baseUrl}/api/coding/rollback/request`, {
          method: "POST",
          headers: roHeaders,
          body: JSON.stringify({ changeSetId: csId }),
        })).status,
      ).toBe(403);

      // Admin requests rollback confirmation token
      const reqRb = await fetch(`${baseUrl}/api/coding/rollback/request`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ changeSetId: csId }),
      });
      expect(reqRb.status).toBe(200);
      const rbData = await reqRb.json() as any;
      expect(rbData.rollbackToken).toMatch(/^rb_tok_[0-9a-f]{64}$/);

      // GET /api/coding/changeset MUST redact approvalToken, rollbackToken, originalFileBackups, and snapshots!
      const csGet = await fetch(`${baseUrl}/api/coding/changeset?changeSetId=${encodeURIComponent(csId)}`, {
        headers: adminHeaders,
      });
      expect(csGet.status).toBe(200);
      const csJson = await csGet.json() as any;
      expect(csJson.changeSet.approvalToken).toBeUndefined();
      expect(csJson.changeSet.rollbackToken).toBeUndefined();
      expect(csJson.changeSet.originalFileBackups).toBeUndefined();
      expect(csJson.changeSet.snapshots).toBeUndefined();
      expect(csJson.changeSet.hasRollbackToken).toBe(true);

      // Forged rollback token -> 403
      const badRb = await fetch(`${baseUrl}/api/coding/rollback`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ changeSetId: csId, rollbackToken: "rb_tok_forged" }),
      });
      expect(badRb.status).toBe(403);

      // Valid confirmed rollback -> 200 & original content restored on disk
      const goodRb = await fetch(`${baseUrl}/api/coding/rollback`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ changeSetId: csId, rollbackToken: rbData.rollbackToken }),
      });
      expect(goodRb.status).toBe(200);
      expect(fs.readFileSync(path.join(root, "cfg.ts"), "utf-8")).toBe(orig);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
