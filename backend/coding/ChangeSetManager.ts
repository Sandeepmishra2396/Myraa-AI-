/**
 * MYRAA — Phase 23 & Phase 16.4: Autonomous Coding Engineer
 * ChangeSetManager
 *
 * Enforces Scope Control, Approval Invalidation, Protected Path Boundaries,
 * Atomic Multi-File Transactions, Pre-Edit Disk Snapshots, and Verified Rollback:
 *   - Creates and tracks task-scoped ChangeSets persisted atomically to disk.
 *   - Captures real pre-edit disk snapshots (content + SHA-256) with zero placeholders.
 *   - Applies multi-file/multi-hunk unified diffs atomically with concurrent-edit
 *     detection and full partial-failure rollback recovery.
 *   - Enforces cryptographic single-use human confirmation tokens for BOTH patch
 *     execution (`cs_tok_...`) AND rollback (`rb_tok_...`).
 *   - Verifies snapshot SHA-256 integrity before and after rollback.
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";
import type {
  ChangeSet,
  FileSnapshotRecord,
  PatchOperationType,
  PatchPreviewResult,
  RollbackReport,
  RollbackVerifiedFile,
} from "./CodingEngineerTypes.ts";
import { sha256Hex, unifiedDiffEngine } from "./UnifiedDiffEngine.ts";
import { assertWithinWorkspace } from "../security/PermissionManager.ts";
import { isProtectedSecretPath } from "../projects/ProjectAstIndexer.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { dataFile } from "../server_paths.ts";

export interface CreateChangeSetInput {
  taskId: string;
  patch: string;
  files: string[];
  risk: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  operations?: string[];
  fileBackups?: Record<string, string>;
  workspaceRoot?: string;
  captureSnapshots?: boolean;
}

export interface ScopeValidationResult {
  allowed: boolean;
  reason?: string;
  violatingFiles?: string[];
}

export interface ApplyTransactionOptions {
  workspaceRoot?: string;
  /** Test/fault-injection hook invoked immediately before writing `filePath`. */
  _beforeCommitFile?: (filePath: string) => void;
}

export interface ApplyTransactionResult {
  ok: boolean;
  error?: string;
  recovered?: boolean;
  modifiedFiles: string[];
  createdFiles: string[];
  deletedFiles: string[];
  snapshots: Record<string, FileSnapshotRecord>;
  preview?: PatchPreviewResult;
}

export interface RollbackResult {
  ok: boolean;
  error?: string;
  changeSet?: ChangeSet;
  report?: RollbackReport;
}

export class ChangeSetManager {
  private _activeChangeSets: Map<string, ChangeSet> = new Map();
  private _latestChangeSetId?: string;
  private _storeFilePath?: string;

  private readonly _protectedPatterns: RegExp[] = [
    /^\.env/i,
    /\.env\b/i,
    /^\.git(?:\/|$)/i,
    /\/\.git(?:\/|$)/i,
    /\bid_rsa\b/i,
    /\bid_ed25519\b/i,
    /\bcredentials\b/i,
    /\bprivate[_-]?key\b/i,
    /\bnode_modules\b/i,
    /\bsecrets?\.(json|enc|yml|yaml)\b/i,
  ];

  constructor(storeFilePath?: string) {
    this._storeFilePath = storeFilePath;
    if (this._storeFilePath) {
      this.loadFromDisk();
    }
  }

  /**
   * Configures/changes persistent store path and loads existing ChangeSets if present.
   */
  public configureStorePath(storeFilePath: string): void {
    this._storeFilePath = storeFilePath;
    this.loadFromDisk();
  }

  /**
   * Reloads persisted ChangeSets from disk (used on startup / restart recovery).
   */
  public loadFromDisk(): void {
    const filePath = this._resolveStorePath(false);
    if (!filePath || !fs.existsSync(filePath)) {
      return;
    }
    try {
      const raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "").trim();
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        latestChangeSetId?: string;
        changeSets?: ChangeSet[];
      };
      if (Array.isArray(parsed.changeSets)) {
        this._activeChangeSets.clear();
        for (const cs of parsed.changeSets) {
          if (cs && typeof cs.changeSetId === "string") {
            this._activeChangeSets.set(cs.changeSetId, cs);
          }
        }
        this._latestChangeSetId = parsed.latestChangeSetId;
      }
    } catch {
      // Corrupt store fails closed cleanly without injecting unverified state
    }
  }

  /**
   * Creates a new pending ChangeSet and captures real pre-edit disk snapshots
   * when workspace files exist (never writing fake placeholder strings).
   */
  public createChangeSet(input: CreateChangeSetInput): ChangeSet {
    const changeSetId = `cs_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const patchHash = sha256Hex(input.patch || "");
    const approvalToken = `cs_tok_${crypto.randomBytes(32).toString("hex")}`;
    const tokenExpiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes TTL

    const workspaceRoot = input.workspaceRoot ? path.resolve(input.workspaceRoot) : undefined;
    const filesCopy = [...input.files];

    // Filter out any synthetic placeholder strings if passed by legacy callers
    const cleanBackups: Record<string, string> = {};
    if (input.fileBackups) {
      for (const [k, v] of Object.entries(input.fileBackups)) {
        if (typeof v === "string" && v !== "// original snapshot before modification") {
          cleanBackups[k] = v;
        }
      }
    }

    const changeSet: ChangeSet = {
      changeSetId,
      taskId: input.taskId,
      patch: input.patch,
      patchHash,
      ...(workspaceRoot ? { workspaceRoot } : {}),
      approvedFiles: filesCopy,
      approvedOperations: input.operations || ["file.replaceContent"],
      approvedRisk: input.risk,
      executionStatus: "PENDING",
      originalFileBackups: cleanBackups,
      approvalToken,
      tokenExpiresAt,
      tokenConsumed: false,
    };

    const effectiveRoot = workspaceRoot || (input.captureSnapshots ? path.resolve(process.cwd()) : undefined);
    if (effectiveRoot && (input.captureSnapshots !== false)) {
      try {
        const snapResult = this._captureSnapshotsFromDisk(
          effectiveRoot,
          filesCopy,
          input.patch,
        );
        if (Object.keys(snapResult.snapshots).length > 0) {
          changeSet.snapshots = snapResult.snapshots;
          for (const [relPath, snap] of Object.entries(snapResult.snapshots)) {
            if (snap.existsBefore && snap.beforeContent !== null && !changeSet.originalFileBackups[relPath]) {
              changeSet.originalFileBackups[relPath] = snap.beforeContent;
            }
          }
        }
        if (snapResult.preview) {
          changeSet.dryRunPreview = snapResult.preview;
        }
      } catch {
        // Non-fatal during preliminary ChangeSet creation when paths aren't materialized yet
      }
    }

    this._activeChangeSets.set(changeSetId, changeSet);
    this._latestChangeSetId = changeSetId;
    this._persistToDisk();
    return changeSet;
  }

  /**
   * Captures real disk snapshots (beforeContent + preHash) for `targetFiles`
   * on a ChangeSet prior to execution.
   */
  public captureDiskSnapshots(
    changeSetId: string,
    workspaceRoot: string = process.cwd(),
  ): Record<string, FileSnapshotRecord> {
    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      throw new Error(`ChangeSet '${changeSetId}' not found.`);
    }
    const resolvedRoot = path.resolve(workspaceRoot);
    assertWithinWorkspace(resolvedRoot, resolvedRoot);
    cs.workspaceRoot = resolvedRoot;

    const { snapshots, preview } = this._captureSnapshotsFromDisk(
      resolvedRoot,
      cs.approvedFiles,
      cs.patch,
    );
    cs.snapshots = snapshots;
    if (preview) {
      cs.dryRunPreview = preview;
    }
    for (const [rel, snap] of Object.entries(snapshots)) {
      if (snap.existsBefore && snap.beforeContent !== null) {
        cs.originalFileBackups[rel] = snap.beforeContent;
      }
    }
    this._persistToDisk();
    return snapshots;
  }

  /**
   * Cryptographically verifies and single-use consumes an approval token for a ChangeSet.
   * Enforces replay prevention, token expiry, and patch integrity.
   */
  public verifyAndConsumeApprovalToken(
    changeSetId: string,
    token: string,
    expectedPatch?: string,
    expectedActorId?: string,
  ): { valid: boolean; reason?: string } {
    if (!changeSetId || !token) {
      return { valid: false, reason: "MISSING_APPROVAL_TOKEN: Both changeSetId and approvalToken are required." };
    }

    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      return { valid: false, reason: `CHANGESET_NOT_FOUND: ChangeSet '${changeSetId}' does not exist.` };
    }

    if (cs.executionStatus === "INVALIDATED") {
      return { valid: false, reason: `APPROVAL_INVALIDATED: ChangeSet '${changeSetId}' has been invalidated.` };
    }

    if (cs.executionStatus === "EXECUTED") {
      return { valid: false, reason: `ALREADY_EXECUTED: ChangeSet '${changeSetId}' has already been executed.` };
    }

    if (cs.tokenConsumed) {
      return {
        valid: false,
        reason: `TOKEN_ALREADY_CONSUMED: Approval token for '${changeSetId}' was already consumed (replay attack prevention).`,
      };
    }

    if (!cs.tokenExpiresAt || Date.now() > cs.tokenExpiresAt) {
      cs.executionStatus = "INVALIDATED";
      this._persistToDisk();
      return { valid: false, reason: `TOKEN_EXPIRED: Approval token for '${changeSetId}' has expired.` };
    }

    if (cs.issuedToActorId && expectedActorId && cs.issuedToActorId !== expectedActorId) {
      return {
        valid: false,
        reason: `APPROVAL_ACTOR_MISMATCH: Approval token for '${changeSetId}' is bound to a different operator identity.`,
      };
    }

    if (!cs.approvalToken || typeof token !== "string") {
      return { valid: false, reason: `INVALID_APPROVAL_TOKEN: Invalid approval token for '${changeSetId}'.` };
    }

    const expectedBuf = Buffer.from(cs.approvalToken, "utf8");
    const actualBuf = Buffer.from(token, "utf8");
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      return { valid: false, reason: `INVALID_APPROVAL_TOKEN: Provided token does not match ChangeSet '${changeSetId}'.` };
    }

    // Verify patch integrity: ensure patch was not tampered with
    const currentPatchHash = sha256Hex(cs.patch || "");
    if (currentPatchHash !== cs.patchHash) {
      cs.executionStatus = "INVALIDATED";
      this._persistToDisk();
      return {
        valid: false,
        reason: "PATCH_INTEGRITY_COMPROMISED: Patch content was altered after approval token issuance.",
      };
    }

    if (expectedPatch !== undefined) {
      const expectedPatchHash = sha256Hex(expectedPatch || "");
      if (expectedPatchHash !== cs.patchHash) {
        cs.executionStatus = "INVALIDATED";
        this._persistToDisk();
        return {
          valid: false,
          reason: "PATCH_MISMATCH: Provided patch content does not match approved ChangeSet patch.",
        };
      }
    }

    // Atomically burn the token and approve execution
    cs.tokenConsumed = true;
    cs.tokenConsumedAt = Date.now();
    cs.executionStatus = "APPROVED";
    cs.approvalTimestamp = Date.now();
    cs.approvalSource = "USER_EXPLICIT";
    this._persistToDisk();
    return { valid: true };
  }

  /**
   * Issues or rotates a fresh single-use cryptographic approval token bound to
   * the authenticated operator identity, only after verifying ChangeSet state & patchHash.
   */
  public issueApprovalConfirmation(
    changeSetId: string,
    actorId?: string,
  ): {
    changeSetId: string;
    approvalToken: string;
    expiresAt: number;
    patchHash: string;
    approvedFiles: string[];
    approvedRisk: ChangeSet["approvedRisk"];
  } {
    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      throw new Error(`CHANGESET_NOT_FOUND: ChangeSet '${changeSetId}' does not exist.`);
    }
    if (cs.executionStatus !== "PENDING") {
      throw new Error(
        `INVALID_CHANGESET_STATE: Cannot issue approval token for '${changeSetId}' in status '${cs.executionStatus}'.`,
      );
    }
    if (cs.tokenConsumed) {
      throw new Error(
        `TOKEN_ALREADY_CONSUMED: Approval token for '${changeSetId}' was already consumed.`,
      );
    }
    const currentPatchHash = sha256Hex(cs.patch || "");
    if (cs.patchHash && currentPatchHash !== cs.patchHash) {
      cs.executionStatus = "INVALIDATED";
      this._persistToDisk();
      throw new Error("PATCH_INTEGRITY_COMPROMISED: Patch content mismatch detected before approval.");
    }

    const approvalToken = `cs_tok_${crypto.randomBytes(32).toString("hex")}`;
    const expiresAt = Date.now() + 10 * 60 * 1000;
    cs.approvalToken = approvalToken;
    cs.tokenExpiresAt = expiresAt;
    cs.tokenConsumed = false;
    cs.tokenConsumedAt = undefined;
    if (actorId) {
      cs.issuedToActorId = actorId;
    }
    this._persistToDisk();

    return {
      changeSetId,
      approvalToken,
      expiresAt,
      patchHash: cs.patchHash || currentPatchHash,
      approvedFiles: [...cs.approvedFiles],
      approvedRisk: cs.approvedRisk,
    };
  }

  /**
   * Approves a ChangeSet upon explicit user confirmation.
   */
  public approveChangeSet(
    changeSetId: string,
    source: "USER_EXPLICIT" | "CONVERSATIONAL_CONFIRMATION" = "USER_EXPLICIT",
    token?: string,
  ): ChangeSet {
    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      throw new Error(`ChangeSet '${changeSetId}' not found.`);
    }

    if (cs.executionStatus === "INVALIDATED") {
      throw new Error(`Cannot approve invalidated ChangeSet '${changeSetId}'.`);
    }

    if (token) {
      const verification = this.verifyAndConsumeApprovalToken(changeSetId, token);
      if (!verification.valid) {
        throw new Error(verification.reason || "Invalid approval token.");
      }
      return cs;
    }

    cs.tokenConsumed = true;
    cs.tokenConsumedAt = Date.now();
    cs.executionStatus = "APPROVED";
    cs.approvalTimestamp = Date.now();
    cs.approvalSource = source;
    this._persistToDisk();
    return cs;
  }

  /**
   * Invalidates a previous approval if the patch or affected files change.
   */
  public invalidateApproval(changeSetId: string, _reason: string): ChangeSet {
    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      throw new Error(`ChangeSet '${changeSetId}' not found.`);
    }

    cs.executionStatus = "INVALIDATED";
    cs.approvalTimestamp = undefined;
    cs.approvalSource = undefined;
    cs.approvalToken = undefined;
    cs.tokenConsumed = true; // Mark burned
    this._persistToDisk();
    return cs;
  }

  /**
   * Validates whether target operations and files fall strictly within the approved scope.
   */
  public validateScope(changeSetId: string, targetFiles: string[]): ScopeValidationResult {
    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      return { allowed: false, reason: `ChangeSet '${changeSetId}' does not exist.` };
    }

    if (cs.executionStatus !== "APPROVED") {
      return {
        allowed: false,
        reason: `ChangeSet '${changeSetId}' is not approved (status: ${cs.executionStatus}).`,
      };
    }

    // ── 1. Protected Path Enforcement ───────────────────────────────────────
    for (const file of targetFiles) {
      if (this.isProtectedPath(file)) {
        return {
          allowed: false,
          reason: `PROTECTED_PATH_VIOLATION: Modification to protected path '${file}' is strictly forbidden.`,
          violatingFiles: [file],
        };
      }
    }

    // ── 2. Scope Drift Enforcement ──────────────────────────────────────────
    const violatingFiles = targetFiles.filter((target) => {
      const normalizedTarget = target.replace(/\\/g, "/");
      return !cs.approvedFiles.some((approved) => {
        const normalizedApproved = approved.replace(/\\/g, "/");
        if (normalizedApproved.endsWith("/*")) {
          const prefix = normalizedApproved.slice(0, -2);
          return normalizedTarget.startsWith(prefix);
        }
        return normalizedTarget === normalizedApproved;
      });
    });

    if (violatingFiles.length > 0) {
      return {
        allowed: false,
        reason: `SCOPE_DRIFT_DETECTED: Target file(s) [${violatingFiles.join(", ")}] are outside approved scope [${cs.approvedFiles.join(", ")}].`,
        violatingFiles,
      };
    }

    return { allowed: true };
  }

  /**
   * Atomically executes an APPROVED ChangeSet's unified diff transaction against disk:
   *   1. Enforces Emergency Stop, Lockdown, approval state, workspace boundary, protected paths, & scope drift.
   *   2. Performs dry-run validation & concurrent-modification checks against captured snapshots.
   *   3. Applies all file modifications, creations, and deletions atomically with post-write hash verification.
   *   4. Automatically rolls back all partial changes if ANY file write/delete fails.
   */
  public applyApprovedChangeSet(
    changeSetId: string,
    options: ApplyTransactionOptions = {},
  ): ApplyTransactionResult {
    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      return {
        ok: false,
        error: `CHANGESET_NOT_FOUND: ChangeSet '${changeSetId}' does not exist.`,
        modifiedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        snapshots: {},
      };
    }

    if (emergencyStopCoordinator.isActive()) {
      return {
        ok: false,
        error: "EMERGENCY_STOP_ACTIVE: Cannot apply patches while Emergency Stop is active.",
        modifiedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        snapshots: {},
      };
    }

    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      return {
        ok: false,
        error: "SECURITY_LOCKDOWN_ACTIVE: Cannot apply patches in Security Lockdown mode.",
        modifiedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        snapshots: {},
      };
    }

    if (cs.executionStatus !== "APPROVED") {
      return {
        ok: false,
        error: `APPROVAL_REQUIRED: ChangeSet '${changeSetId}' is not APPROVED (status: ${cs.executionStatus}).`,
        modifiedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        snapshots: {},
      };
    }

    const root = path.resolve(options.workspaceRoot || cs.workspaceRoot || process.cwd());
    cs.workspaceRoot = root;

    // 1. Parse diff structure & enforce scope-drift / protected paths first
    const parsedDiff = unifiedDiffEngine.parseUnifiedDiff(cs.patch);
    if (!parsedDiff.valid) {
      cs.executionStatus = "FAILED";
      this._persistToDisk();
      return {
        ok: false,
        error: parsedDiff.errors.join("; "),
        modifiedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        snapshots: cs.snapshots || {},
      };
    }

    const diffTargets = parsedDiff.files.map((f) => f.filePath);
    const scopeCheck = this.validateScope(changeSetId, diffTargets);
    if (!scopeCheck.allowed) {
      cs.executionStatus = "FAILED";
      this._persistToDisk();
      return {
        ok: false,
        error: scopeCheck.reason || "SCOPE_DRIFT_DETECTED",
        modifiedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        snapshots: cs.snapshots || {},
      };
    }

    // 2. Concurrent modification detection against pre-captured snapshots BEFORE context matching
    const existingSnapshots = cs.snapshots || {};
    for (const relTarget of diffTargets) {
      const absTarget = assertWithinWorkspace(relTarget, root);
      const prevSnap = existingSnapshots[relTarget];
      if (prevSnap) {
        const existsNow = fs.existsSync(absTarget) && fs.statSync(absTarget).isFile();
        const hashNow = existsNow ? sha256Hex(fs.readFileSync(absTarget, "utf-8")) : null;
        if (prevSnap.existsBefore !== existsNow || prevSnap.preHash !== hashNow) {
          cs.executionStatus = "FAILED";
          this._persistToDisk();
          return {
            ok: false,
            error: `CONCURRENT_MODIFICATION_DETECTED: '${relTarget}' changed on disk since pre-edit snapshot was captured.`,
            modifiedFiles: [],
            createdFiles: [],
            deletedFiles: [],
            snapshots: existingSnapshots,
          };
        }
      }
    }

    // 3. Dry-run preview & hunk/context verification
    const preview = unifiedDiffEngine.previewPatch(root, cs.patch, {
      isProtectedPathFn: (p) => this.isProtectedPath(p),
    });

    if (!preview.valid) {
      cs.executionStatus = "FAILED";
      this._persistToDisk();
      return {
        ok: false,
        error: preview.errors.join("; "),
        modifiedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        snapshots: existingSnapshots,
        preview,
      };
    }

    const committedSnapshots: Record<string, FileSnapshotRecord> = {};
    const now = Date.now();

    for (const f of preview.files) {
      assertWithinWorkspace(f.filePath, root);
      const prevSnap = existingSnapshots[f.filePath];

      committedSnapshots[f.filePath] = {
        filePath: f.filePath,
        operation: f.operation,
        existsBefore: f.existsBefore,
        beforeContent: f.beforeContent,
        preHash: f.currentHash,
        postHash: f.predictedHash,
        sizeBytesBefore: f.beforeContent !== null ? Buffer.byteLength(f.beforeContent, "utf8") : 0,
        capturedAt: prevSnap?.capturedAt ?? now,
      };

      if (f.existsBefore && f.beforeContent !== null) {
        cs.originalFileBackups[f.filePath] = f.beforeContent;
      }
    }

    cs.snapshots = committedSnapshots;
    cs.dryRunPreview = preview;

    // 4. Atomic multi-file commit with complete rollback recovery on partial failure
    const appliedOps: Array<{
      filePath: string;
      absPath: string;
      operation: PatchOperationType;
      beforeContent: string | null;
      preHash: string | null;
    }> = [];

    const modifiedFiles: string[] = [];
    const createdFiles: string[] = [];
    const deletedFiles: string[] = [];

    try {
      for (const f of preview.files) {
        const absPath = assertWithinWorkspace(f.filePath, root);

        if (options._beforeCommitFile) {
          options._beforeCommitFile(f.filePath);
        }

        if (f.operation === "create") {
          fs.mkdirSync(path.dirname(absPath), { recursive: true });
          const nextContent = f.afterContent ?? "";
          fs.writeFileSync(absPath, nextContent, "utf-8");
          const actualHash = sha256Hex(fs.readFileSync(absPath, "utf-8"));
          if (actualHash !== f.predictedHash) {
            throw new Error(`POST_WRITE_HASH_MISMATCH: '${f.filePath}' verification failed after write.`);
          }
          createdFiles.push(f.filePath);
        } else if (f.operation === "delete") {
          fs.unlinkSync(absPath);
          if (fs.existsSync(absPath)) {
            throw new Error(`POST_DELETE_CHECK_FAILED: '${f.filePath}' still exists after delete.`);
          }
          deletedFiles.push(f.filePath);
        } else {
          const nextContent = f.afterContent ?? "";
          fs.writeFileSync(absPath, nextContent, "utf-8");
          const actualHash = sha256Hex(fs.readFileSync(absPath, "utf-8"));
          if (actualHash !== f.predictedHash) {
            throw new Error(`POST_WRITE_HASH_MISMATCH: '${f.filePath}' verification failed after write.`);
          }
          modifiedFiles.push(f.filePath);
        }

        appliedOps.push({
          filePath: f.filePath,
          absPath,
          operation: f.operation,
          beforeContent: f.beforeContent,
          preHash: f.currentHash,
        });
      }
    } catch (commitErr: any) {
      // Partial failure recovery: restore all already-applied operations in reverse order
      const rollbackErrors: string[] = [];
      for (let i = appliedOps.length - 1; i >= 0; i--) {
        const op = appliedOps[i];
        try {
          if (op.operation === "create") {
            if (fs.existsSync(op.absPath)) {
              fs.unlinkSync(op.absPath);
            }
          } else if (op.beforeContent !== null) {
            fs.mkdirSync(path.dirname(op.absPath), { recursive: true });
            fs.writeFileSync(op.absPath, op.beforeContent, "utf-8");
            const restoredHash = sha256Hex(fs.readFileSync(op.absPath, "utf-8"));
            if (op.preHash && restoredHash !== op.preHash) {
              rollbackErrors.push(`Restore hash mismatch on '${op.filePath}'`);
            }
          }
        } catch (rbErr: any) {
          rollbackErrors.push(`${op.filePath}: ${rbErr?.message || rbErr}`);
        }
      }

      const reason = String(commitErr?.message || commitErr);
      this.prepareRollbackProposal(changeSetId, reason);
      this._persistToDisk();

      return {
        ok: false,
        recovered: rollbackErrors.length === 0,
        error:
          rollbackErrors.length === 0
            ? `ATOMIC_TRANSACTION_ROLLED_BACK: ${reason}`
            : `ATOMIC_TRANSACTION_RECOVERY_INCOMPLETE: ${reason}; rollback errors: ${rollbackErrors.join("; ")}`,
        modifiedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        snapshots: committedSnapshots,
        preview,
      };
    }

    cs.modifiedFiles = modifiedFiles;
    cs.createdFiles = createdFiles;
    cs.deletedFiles = deletedFiles;
    cs.executionStatus = "EXECUTED";
    this._persistToDisk();

    return {
      ok: true,
      modifiedFiles,
      createdFiles,
      deletedFiles,
      snapshots: committedSnapshots,
      preview,
    };
  }

  /**
   * Checks whether a file path targets sensitive protected system files.
   */
  public isProtectedPath(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, "/");
    return (
      this._protectedPatterns.some((pattern) => pattern.test(normalized)) ||
      isProtectedSecretPath(normalized)
    );
  }

  /**
   * Generates a safe rollback proposal based on pre-execution file snapshots.
   */
  public prepareRollbackProposal(
    changeSetId: string,
    failureReason: string,
  ): { reason: string; restoreOperations: string[]; targetFiles: string[] } {
    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      throw new Error(`ChangeSet '${changeSetId}' not found.`);
    }

    const restoreOperations = cs.approvedFiles.map((file) => {
      const snap = cs.snapshots?.[file];
      if (snap) {
        if (snap.operation === "create") {
          return `Delete newly created '${file}' (did not exist before snapshot)`;
        }
        return `Restore '${file}' to SHA-256 ${snap.preHash?.slice(0, 12) || "unknown"} captured at ${new Date(snap.capturedAt).toISOString()}`;
      }
      return `Revert '${file}' to snapshot taken at ${new Date(cs.approvalTimestamp || Date.now()).toISOString()}`;
    });

    const proposal = {
      reason: failureReason,
      restoreOperations,
      targetFiles: [...cs.approvedFiles],
    };

    cs.rollbackProposal = proposal;
    cs.executionStatus = "FAILED";
    this._persistToDisk();
    return proposal;
  }

  /**
   * Issues a cryptographic, single-use human confirmation token required to
   * execute snapshot rollback for a ChangeSet.
   */
  public issueRollbackConfirmation(changeSetId: string): {
    changeSetId: string;
    rollbackToken: string;
    expiresAt: number;
    targetFiles: string[];
  } {
    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      throw new Error(`ChangeSet '${changeSetId}' not found.`);
    }

    if (cs.executionStatus !== "EXECUTED" && cs.executionStatus !== "FAILED") {
      throw new Error(
        `Rollback confirmation cannot be issued for ChangeSet '${changeSetId}' in status '${cs.executionStatus}'.`,
      );
    }

    if (!cs.snapshots || Object.keys(cs.snapshots).length === 0) {
      throw new Error(`NO_SNAPSHOTS_AVAILABLE: ChangeSet '${changeSetId}' has no recorded disk snapshots.`);
    }

    const rollbackToken = `rb_tok_${crypto.randomBytes(32).toString("hex")}`;
    const expiresAt = Date.now() + 10 * 60 * 1000;
    cs.rollbackToken = rollbackToken;
    cs.rollbackTokenExpiresAt = expiresAt;
    cs.rollbackTokenConsumed = false;
    cs.rollbackTokenConsumedAt = undefined;
    this._persistToDisk();

    return {
      changeSetId,
      rollbackToken,
      expiresAt,
      targetFiles: Object.keys(cs.snapshots),
    };
  }

  /**
   * Executes a verified atomic rollback after verifying human confirmation token
   * (`rb_tok_...`), security gates, and snapshot SHA-256 integrity hashes.
   */
  public rollbackChangeSet(
    changeSetId: string,
    options: {
      rollbackToken: string;
      workspaceRoot?: string;
      reason?: string;
    },
  ): RollbackResult {
    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      return { ok: false, error: `CHANGESET_NOT_FOUND: ChangeSet '${changeSetId}' does not exist.` };
    }

    if (emergencyStopCoordinator.isActive()) {
      return { ok: false, error: "EMERGENCY_STOP_ACTIVE: Rollback blocked during Emergency Stop." };
    }

    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      return { ok: false, error: "SECURITY_LOCKDOWN_ACTIVE: Rollback blocked in Security Lockdown mode." };
    }

    if (!options?.rollbackToken || typeof options.rollbackToken !== "string") {
      return {
        ok: false,
        error: "ROLLBACK_CONFIRMATION_REQUIRED: Valid cryptographic rollbackToken is mandatory.",
      };
    }

    if (cs.executionStatus === "REVERTED" || cs.rollbackTokenConsumed) {
      return {
        ok: false,
        error: `ROLLBACK_TOKEN_ALREADY_CONSUMED: Rollback for '${changeSetId}' was already executed or consumed.`,
      };
    }

    if (!cs.rollbackTokenExpiresAt || Date.now() > cs.rollbackTokenExpiresAt) {
      return { ok: false, error: `ROLLBACK_TOKEN_EXPIRED: Rollback confirmation token has expired.` };
    }

    if (!cs.rollbackToken) {
      return {
        ok: false,
        error: `ROLLBACK_TOKEN_NOT_ISSUED: Request rollback confirmation before executing rollback.`,
      };
    }

    const expectedBuf = Buffer.from(cs.rollbackToken, "utf8");
    const actualBuf = Buffer.from(options.rollbackToken, "utf8");
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      return {
        ok: false,
        error: `INVALID_ROLLBACK_TOKEN: Provided rollbackToken does not match ChangeSet '${changeSetId}'.`,
      };
    }

    const snapshots = cs.snapshots;
    if (!snapshots || Object.keys(snapshots).length === 0) {
      return {
        ok: false,
        error: `NO_SNAPSHOTS_AVAILABLE: ChangeSet '${changeSetId}' has no recorded disk snapshots.`,
      };
    }

    const root = path.resolve(options.workspaceRoot || cs.workspaceRoot || process.cwd());

    // 1. Verify EVERY snapshot's integrity hash & workspace containment BEFORE modifying disk
    for (const [relPath, snap] of Object.entries(snapshots)) {
      if (this.isProtectedPath(relPath)) {
        return {
          ok: false,
          error: `PROTECTED_PATH_VIOLATION: Rollback target '${relPath}' is protected.`,
        };
      }
      assertWithinWorkspace(relPath, root);

      if (snap.existsBefore) {
        if (snap.beforeContent === null || !snap.preHash || sha256Hex(snap.beforeContent) !== snap.preHash) {
          return {
            ok: false,
            error: `SNAPSHOT_INTEGRITY_FAILED: Pre-edit snapshot hash verification failed for '${relPath}'.`,
          };
        }
      } else if (snap.preHash !== null || snap.beforeContent !== null) {
        return {
          ok: false,
          error: `SNAPSHOT_INTEGRITY_FAILED: Invalid non-existent snapshot metadata for '${relPath}'.`,
        };
      }
    }

    // Consume single-use token right before disk restoration
    cs.rollbackTokenConsumed = true;
    cs.rollbackTokenConsumedAt = Date.now();

    const verifiedFiles: RollbackVerifiedFile[] = [];

    try {
      for (const [relPath, snap] of Object.entries(snapshots)) {
        const absPath = assertWithinWorkspace(relPath, root);

        if (snap.operation === "create" || !snap.existsBefore) {
          if (fs.existsSync(absPath)) {
            fs.unlinkSync(absPath);
          }
          const stillExists = fs.existsSync(absPath);
          if (stillExists) {
            throw new Error(`ROLLBACK_VERIFY_FAILED: Newly created file '${relPath}' could not be deleted.`);
          }
          verifiedFiles.push({
            filePath: relPath,
            operation: snap.operation,
            restored: true,
            expectedPreHash: null,
            verifiedHash: null,
          });
        } else {
          fs.mkdirSync(path.dirname(absPath), { recursive: true });
          fs.writeFileSync(absPath, snap.beforeContent!, "utf-8");
          const verifiedHash = sha256Hex(fs.readFileSync(absPath, "utf-8"));
          if (verifiedHash !== snap.preHash) {
            throw new Error(`ROLLBACK_VERIFY_FAILED: Post-restore hash mismatch on '${relPath}'.`);
          }
          verifiedFiles.push({
            filePath: relPath,
            operation: snap.operation,
            restored: true,
            expectedPreHash: snap.preHash,
            verifiedHash,
          });
        }
      }
    } catch (err: any) {
      this._persistToDisk();
      return {
        ok: false,
        error: String(err?.message || err),
        changeSet: cs,
      };
    }

    const report: RollbackReport = {
      revertedAt: Date.now(),
      reason: options.reason || "User-confirmed snapshot rollback",
      verifiedFiles,
    };

    cs.rollbackReport = report;
    cs.executionStatus = "REVERTED";
    this._persistToDisk();

    return { ok: true, changeSet: cs, report };
  }

  /**
   * Marks a ChangeSet as executed.
   */
  public markExecuted(changeSetId: string): void {
    const cs = this._activeChangeSets.get(changeSetId);
    if (cs) {
      cs.executionStatus = "EXECUTED";
      this._persistToDisk();
    }
  }

  /**
   * Marks a ChangeSet as reverted.
   */
  public markReverted(changeSetId: string): void {
    const cs = this._activeChangeSets.get(changeSetId);
    if (cs) {
      cs.executionStatus = "REVERTED";
      this._persistToDisk();
    }
  }

  /**
   * Returns a ChangeSet by ID.
   */
  public getChangeSet(changeSetId: string): ChangeSet | undefined {
    return this._activeChangeSets.get(changeSetId);
  }

  /**
   * Lists all tracked ChangeSets in reverse-chronological order (newest first).
   */
  public listChangeSets(): ChangeSet[] {
    return Array.from(this._activeChangeSets.values()).reverse();
  }

  /**
   * Returns the most recent ChangeSet.
   */
  public getLatestChangeSet(): ChangeSet | undefined {
    if (this._latestChangeSetId) {
      return this._activeChangeSets.get(this._latestChangeSetId);
    }
    return undefined;
  }

  /**
   * Resets all ChangeSet manager state (and clears persistent store file if configured).
   */
  public reset(): void {
    this._activeChangeSets.clear();
    this._latestChangeSetId = undefined;
    if (this._storeFilePath) {
      this._persistToDisk();
    }
  }

  private _captureSnapshotsFromDisk(
    resolvedRoot: string,
    targetFiles: string[],
    patch: string,
  ): { snapshots: Record<string, FileSnapshotRecord>; preview?: PatchPreviewResult } {
    const snapshots: Record<string, FileSnapshotRecord> = {};
    const now = Date.now();
    let preview: PatchPreviewResult | undefined;

    if (patch && patch.includes("--- ") && patch.includes("+++ ") && patch.includes("@@ ")) {
      preview = unifiedDiffEngine.previewPatch(resolvedRoot, patch, {
        isProtectedPathFn: (p) => this.isProtectedPath(p),
      });
      if (preview.valid) {
        for (const f of preview.files) {
          snapshots[f.filePath] = {
            filePath: f.filePath,
            operation: f.operation,
            existsBefore: f.existsBefore,
            beforeContent: f.beforeContent,
            preHash: f.currentHash,
            postHash: f.predictedHash,
            sizeBytesBefore: f.beforeContent !== null ? Buffer.byteLength(f.beforeContent, "utf8") : 0,
            capturedAt: now,
          };
        }
        return { snapshots, preview };
      }
    }

    for (const relPath of targetFiles) {
      if (this.isProtectedPath(relPath) || relPath.endsWith("/*")) continue;
      const absPath = assertWithinWorkspace(relPath, resolvedRoot);
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
        const beforeContent = fs.readFileSync(absPath, "utf-8");
        snapshots[relPath] = {
          filePath: relPath,
          operation: "modify",
          existsBefore: true,
          beforeContent,
          preHash: sha256Hex(beforeContent),
          sizeBytesBefore: Buffer.byteLength(beforeContent, "utf8"),
          capturedAt: now,
        };
      }
    }

    return { snapshots, preview };
  }

  private _resolveStorePath(forWrite: boolean): string | undefined {
    if (this._storeFilePath) return this._storeFilePath;
    if (!forWrite) return undefined;
    return dataFile("coding_changesets.json");
  }

  private _persistToDisk(): void {
    const filePath = this._storeFilePath;
    if (!filePath) return;

    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const payload = {
        latestChangeSetId: this._latestChangeSetId,
        changeSets: Array.from(this._activeChangeSets.values()),
      };
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf-8");
      try {
        fs.renameSync(tmp, filePath);
      } catch {
        fs.copyFileSync(tmp, filePath);
        fs.unlinkSync(tmp);
      }
    } catch {
      // Non-fatal fallback if configured directory is unavailable
    }
  }
}

export const changeSetManager = new ChangeSetManager(dataFile("coding_changesets.json"));
