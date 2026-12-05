/**
 * MYRAA — Phase 23: Autonomous Coding Engineer
 * ChangeSetManager
 *
 * Enforces Scope Control, Approval Invalidation, Protected Path Boundaries, and Rollback Safety:
 *   - Creates and tracks task-scoped ChangeSets.
 *   - Enforces scope: only approved files and operations may be executed.
 *   - If proposed changes change after approval -> invalidates previous approval.
 *   - Blocks access to protected paths (.env, .git, credentials, private keys).
 *   - Records pre-modification file snapshots for deterministic rollback proposals.
 */

import crypto from "crypto";
import type { ChangeSet, ChangeSetStatus } from "./CodingEngineerTypes.ts";

export interface CreateChangeSetInput {
  taskId: string;
  patch: string;
  files: string[];
  risk: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  operations?: string[];
  fileBackups?: Record<string, string>;
}

export interface ScopeValidationResult {
  allowed: boolean;
  reason?: string;
  violatingFiles?: string[];
}

export class ChangeSetManager {
  private _activeChangeSets: Map<string, ChangeSet> = new Map();
  private _latestChangeSetId?: string;

  private readonly _protectedPatterns: RegExp[] = [
    /^\.env/i,
    /\.env\b/i,
    /^\.git\//i,
    /\/\.git\//i,
    /\bid_rsa\b/i,
    /\bcredentials\b/i,
    /\bprivate[_-]?key\b/i,
    /\bnode_modules\b/i,
    /\bsecrets?\.(json|enc|yml|yaml)\b/i,
  ];

  /**
   * Creates a new pending ChangeSet.
   */
  public createChangeSet(input: CreateChangeSetInput): ChangeSet {
    const changeSetId = `cs_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const patchHash = crypto.createHash("sha256").update(input.patch || "").digest("hex");
    const approvalToken = `cs_tok_${crypto.randomBytes(32).toString("hex")}`;
    const tokenExpiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes TTL

    const changeSet: ChangeSet = {
      changeSetId,
      taskId: input.taskId,
      patch: input.patch,
      patchHash,
      approvedFiles: [...input.files],
      approvedOperations: input.operations || ["file.replaceContent"],
      approvedRisk: input.risk,
      executionStatus: "PENDING",
      originalFileBackups: input.fileBackups || {},
      approvalToken,
      tokenExpiresAt,
      tokenConsumed: false,
    };

    this._activeChangeSets.set(changeSetId, changeSet);
    this._latestChangeSetId = changeSetId;
    return changeSet;
  }

  /**
   * Cryptographically verifies and single-use consumes an approval token for a ChangeSet.
   * Enforces replay prevention, token expiry, and patch integrity.
   */
  public verifyAndConsumeApprovalToken(
    changeSetId: string,
    token: string,
    expectedPatch?: string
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
      return { valid: false, reason: `TOKEN_EXPIRED: Approval token for '${changeSetId}' has expired.` };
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
    const currentPatchHash = crypto.createHash("sha256").update(cs.patch || "").digest("hex");
    if (currentPatchHash !== cs.patchHash) {
      cs.executionStatus = "INVALIDATED";
      return {
        valid: false,
        reason: "PATCH_INTEGRITY_COMPROMISED: Patch content was altered after approval token issuance.",
      };
    }

    if (expectedPatch !== undefined) {
      const expectedPatchHash = crypto.createHash("sha256").update(expectedPatch || "").digest("hex");
      if (expectedPatchHash !== cs.patchHash) {
        cs.executionStatus = "INVALIDATED";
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
    return { valid: true };
  }

  /**
   * Approves a ChangeSet upon explicit user confirmation.
   */
  public approveChangeSet(
    changeSetId: string,
    source: "USER_EXPLICIT" | "CONVERSATIONAL_CONFIRMATION" = "USER_EXPLICIT",
    token?: string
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
    return cs;
  }

  /**
   * Invalidates a previous approval if the patch or affected files change.
   */
  public invalidateApproval(changeSetId: string, reason: string): ChangeSet {
    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      throw new Error(`ChangeSet '${changeSetId}' not found.`);
    }

    cs.executionStatus = "INVALIDATED";
    cs.approvalTimestamp = undefined;
    cs.approvalSource = undefined;
    cs.approvalToken = undefined;
    cs.tokenConsumed = true; // Mark burned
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
    // Every file must match or be a child of approvedFiles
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
   * Checks whether a file path targets sensitive protected system files.
   */
  public isProtectedPath(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, "/");
    return this._protectedPatterns.some((pattern) => pattern.test(normalized));
  }

  /**
   * Generates a safe rollback proposal based on pre-execution file backups.
   */
  public prepareRollbackProposal(
    changeSetId: string,
    failureReason: string
  ): { reason: string; restoreOperations: string[]; targetFiles: string[] } {
    const cs = this._activeChangeSets.get(changeSetId);
    if (!cs) {
      throw new Error(`ChangeSet '${changeSetId}' not found.`);
    }

    const restoreOperations = cs.approvedFiles.map(
      (file) => `Revert '${file}' to snapshot taken at ${new Date(cs.approvalTimestamp || Date.now()).toISOString()}`
    );

    const proposal = {
      reason: failureReason,
      restoreOperations,
      targetFiles: [...cs.approvedFiles],
    };

    cs.rollbackProposal = proposal;
    cs.executionStatus = "FAILED";
    return proposal;
  }

  /**
   * Marks a ChangeSet as executed.
   */
  public markExecuted(changeSetId: string): void {
    const cs = this._activeChangeSets.get(changeSetId);
    if (cs) {
      cs.executionStatus = "EXECUTED";
    }
  }

  /**
   * Marks a ChangeSet as reverted.
   */
  public markReverted(changeSetId: string): void {
    const cs = this._activeChangeSets.get(changeSetId);
    if (cs) {
      cs.executionStatus = "REVERTED";
    }
  }

  /**
   * Returns a ChangeSet by ID.
   */
  public getChangeSet(changeSetId: string): ChangeSet | undefined {
    return this._activeChangeSets.get(changeSetId);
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
   * Resets all ChangeSet manager state.
   */
  public reset(): void {
    this._activeChangeSets.clear();
    this._latestChangeSetId = undefined;
  }
}

export const changeSetManager = new ChangeSetManager();
