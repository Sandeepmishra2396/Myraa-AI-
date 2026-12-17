/**
 * MYRAA — PendingToolConfirmationStore
 *
 * Manages per-session pending confirmations and single-use human confirmation
 * grants for file-modifying and privileged desktop tool calls in local sessions.
 *
 * Security invariants:
 *   1. Raw `sora_conf_` tokens are NEVER returned to the AI model.
 *   2. Confirmations are strictly bound to authenticated server-side `sessionId`
 *      and `identityId`, and require `isLocal === true` plus unlocked DesktopSecurityGate.
 *   3. Grants are strictly single-use, short-lived (60-120s TTL), and never created
 *      without an explicit human utterance (WS text / live voice inputTranscription)
 *      or explicit UI confirmation button click.
 *   4. Never bypasses Lockdown, Emergency Stop, RBAC, Risk >= 95 blocks, or
 *      filesystem boundary / protected-path checks.
 */

import crypto from "crypto";
import path from "path";
import { desktopSecurityGate } from "./DesktopSecurityGate.ts";
import { securityPolicyEngine } from "./SecurityPolicyEngine.ts";
import {
  grantLocationAccess,
  validateLocationGrantCandidate,
  type LocationGrant,
  type LocationGrantType,
} from "./PermissionManager.ts";
import type { SecurityContext } from "./SecurityTypes.ts";

export interface PendingToolConfirmation {
  confirmationId: string;
  sessionId: string;
  identityId: string;
  toolName: string;
  args: Record<string, unknown>;
  argsHash: string;
  targetPath?: string;
  confirmationToken: string;
  summary: string;
  createdAt: number;
  expiresAt: number;
}

export interface PendingLocationGrantRequest {
  grantRequestId: string;
  sessionId: string;
  identityId: string;
  toolName: string;
  args: Record<string, unknown>;
  targetPath: string;
  canonicalPath: string;
  grantType: LocationGrantType;
  createdAt: number;
  expiresAt: number;
}

interface HumanModificationGrant {
  sessionId: string;
  identityId: string;
  toolName?: string;
  targetPath?: string;
  allowGenericFileModification: boolean;
  grantedAt: number;
  expiresAt: number;
}

interface ModelConfirmationQuestion {
  sessionId: string;
  askedAt: number;
  expiresAt: number;
  questionText: string;
}

export const CONFIRMABLE_FILE_MOD_TOOLS = new Set<string>([
  "createFile",
  "modifyFile",
  "writeCodeFile",
  "createPythonFile",
  "renameFile",
  "moveFile",
  "deleteFile",
  "createProjectFolder",
]);

export const CONFIRMABLE_DESKTOP_TOOLS = new Set<string>([
  ...Array.from(CONFIRMABLE_FILE_MOD_TOOLS),
  "runPythonScript",
  "runShellCommand",
  "changeBackground",
]);

const PENDING_TTL_MS = 120_000;
const GRANT_TTL_MS = 60_000;
const MODEL_QUESTION_TTL_MS = 90_000;

function normalizePathForMatch(rawPath: unknown): string | undefined {
  if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
  try {
    const resolved = path.resolve(rawPath.trim());
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  } catch {
    return rawPath.trim().replace(/\\/g, "/").toLowerCase();
  }
}

export function extractPrimaryTargetPath(args: Record<string, unknown>): string | undefined {
  const candidate =
    args?.path ??
    args?.filePath ??
    args?.targetFile ??
    args?.file ??
    args?.filename ??
    args?.folderPath ??
    args?.folder;
  return normalizePathForMatch(candidate);
}

export function isAffirmativeHumanConfirmation(text: string): boolean {
  const clean = (text || "").trim().toLowerCase();
  if (!clean) return false;
  if (isNegativeHumanConfirmation(clean)) return false;
  return (
    /\b(haan|ha|han|haa|ji|yes|yep|yeah|yup|ok|okay|kar\s*do|kar\s*de|kar\s*dijiye|kardo|karde|chalo\s*kar\s*do|theek\s*hai|thik\s*hai|bilkul|proceed|confirm|go\s*ahead|sure|approve|approved|do\s*it|modify\s*kar\s*do|change\s*kar\s*do|save\s*kar\s*do)\b/i.test(
      clean,
    ) || /(हाँ|हां|जी|कर\s*दो|कर\s*दीजिए|ठीक\s*है|बिल्कुल|कन्फर्म)/.test(text)
  );
}

export function isNegativeHumanConfirmation(text: string): boolean {
  const clean = (text || "").trim().toLowerCase();
  if (!clean) return false;
  return (
    /\b(nahi|na|nope|no|mat\s*karo|mat\s*kar|mat\s*karna|ruk\s*jao|ruko|cancel|stop|abort|leave\s*it|chhodo|chhod\s*do|reject|deny|dont|don't)\b/i.test(
      clean,
    ) || /(नहीं|मत\s*करो|रुको|कैंसल|छोड़ो)/.test(text)
  );
}

function isModelAskingConfirmationQuestion(text: string): boolean {
  const clean = (text || "").trim();
  if (!clean) return false;
  const lower = clean.toLowerCase();
  const hasQuestionCue =
    clean.includes("?") ||
    clean.includes("؟") ||
    /\b(confirm|kya\s*main|kar\s*doon|kar\s*dun|karu|karun|karein|karen|permission|approve|should\s*i|shall\s*i|want\s*me\s*to|aap\s*chahte)\b/i.test(
      lower,
    ) ||
    /(क्या\s*मैं|कर\s*दूँ|करूं|कन्फर्म)/.test(clean);
  const hasActionCue =
    /\b(modify|change|changes|edit|update|create|write|delete|remove|rename|move|save|install|run|file|code|folder)\b/i.test(
      lower,
    ) || /(फाइल|कोड|बदलाव|चेंज|मॉडिफाई|डिलीट|बना|अपडेट)/.test(clean);
  return hasQuestionCue && hasActionCue;
}

function buildHumanSummary(toolName: string, args: Record<string, unknown>): string {
  const target =
    (args?.path as string) ||
    (args?.filePath as string) ||
    (args?.file as string) ||
    (args?.command as string) ||
    "target";
  switch (toolName) {
    case "modifyFile":
      return `Modify file '${target}' (${String(args?.mode || "overwrite")})`;
    case "writeCodeFile":
      return `Write code to '${target}'`;
    case "createFile":
      return `Create file '${target}'`;
    case "createPythonFile":
      return `Create Python file '${target}'`;
    case "renameFile":
      return `Rename '${target}' to '${String(args?.new_name || "")}'`;
    case "moveFile":
      return `Move '${target}' to '${String(args?.destination || "")}'`;
    case "deleteFile":
      return `${args?.permanent ? "Permanently delete" : "Move to Recycle Bin"} '${target}'`;
    case "createProjectFolder":
      return `Create project folder '${target}'`;
    case "runPythonScript":
      return `Run Python script '${target}'`;
    case "runShellCommand":
      return `Run command '${String(args?.command || args?.cmd || "")}'`;
    case "changeBackground":
      return `Switch Windows OS theme to '${String(args?.mode || args?.color || "dark")}'`;
    default:
      return `Execute ${toolName} on '${target}'`;
  }
}

export class PendingToolConfirmationStore {
  private _pendingBySession = new Map<string, PendingToolConfirmation>();
  private _pendingLocationGrantsBySession = new Map<string, PendingLocationGrantRequest>();
  private _grantsBySession = new Map<string, HumanModificationGrant>();
  private _modelQuestionsBySession = new Map<string, ModelConfirmationQuestion>();

  public resetForTesting(): void {
    this._pendingBySession.clear();
    this._pendingLocationGrantsBySession.clear();
    this._grantsBySession.clear();
    this._modelQuestionsBySession.clear();
  }

  public registerPendingLocationGrant(params: {
    sessionId: string;
    identityId: string;
    toolName: string;
    args: Record<string, unknown>;
    targetPath: string;
    grantType?: LocationGrantType;
  }): { ok: true; request: PendingLocationGrantRequest } | { ok: false; reason: string; code?: string } {
    const check = validateLocationGrantCandidate(params.targetPath, params.grantType);
    if (!check.valid || !check.canonicalPath || !check.detectedType) {
      return {
        ok: false,
        code: check.code,
        reason: check.reason || "Target location is not eligible for an access grant.",
      };
    }
    const now = Date.now();
    const request: PendingLocationGrantRequest = {
      grantRequestId: `locgrant_${crypto.randomUUID()}`,
      sessionId: params.sessionId,
      identityId: params.identityId,
      toolName: params.toolName,
      args: { ...params.args },
      targetPath: params.targetPath,
      canonicalPath: check.canonicalPath,
      grantType: check.detectedType,
      createdAt: now,
      expiresAt: now + PENDING_TTL_MS,
    };
    this._pendingLocationGrantsBySession.set(params.sessionId, request);
    return { ok: true, request };
  }

  public getPendingLocationGrant(sessionId: string): PendingLocationGrantRequest | undefined {
    const rec = this._pendingLocationGrantsBySession.get(sessionId);
    if (!rec) return undefined;
    if (Date.now() > rec.expiresAt) {
      this._pendingLocationGrantsBySession.delete(sessionId);
      return undefined;
    }
    return rec;
  }

  public getPendingLocationGrantById(
    sessionId: string,
    grantRequestId: string,
  ): PendingLocationGrantRequest | undefined {
    const rec = this.getPendingLocationGrant(sessionId);
    if (!rec || rec.grantRequestId !== grantRequestId) return undefined;
    return rec;
  }

  public clearPendingLocationGrant(sessionId: string): void {
    this._pendingLocationGrantsBySession.delete(sessionId);
  }

  public resolveLocationGrantFromUi(params: {
    sessionId: string;
    grantRequestId: string;
    approved: boolean;
    identityId: string;
  }): {
    ok: boolean;
    approved?: boolean;
    request?: PendingLocationGrantRequest;
    grant?: LocationGrant;
    error?: string;
  } {
    const req = this.getPendingLocationGrantById(params.sessionId, params.grantRequestId);
    if (!req) {
      return { ok: false, error: "Pending location authorization request not found or expired." };
    }
    if (req.identityId !== params.identityId) {
      return { ok: false, error: "Identity mismatch on pending location authorization." };
    }
    this._pendingLocationGrantsBySession.delete(params.sessionId);

    if (!params.approved) {
      return { ok: true, approved: false, request: req };
    }

    const granted = grantLocationAccess(req.canonicalPath, {
      type: req.grantType,
      grantedBy: params.identityId,
    });
    if (!granted.granted || !granted.grant) {
      return { ok: false, error: granted.reason || "Failed to persist location grant." };
    }
    return { ok: true, approved: true, request: req, grant: granted.grant };
  }

  public registerPending(params: {
    sessionId: string;
    identityId: string;
    toolName: string;
    args: Record<string, unknown>;
    argsHash: string;
    confirmationToken: string;
  }): PendingToolConfirmation {
    const now = Date.now();
    const record: PendingToolConfirmation = {
      confirmationId: `tconf_${crypto.randomUUID()}`,
      sessionId: params.sessionId,
      identityId: params.identityId,
      toolName: params.toolName,
      args: { ...params.args },
      argsHash: params.argsHash,
      targetPath: extractPrimaryTargetPath(params.args),
      confirmationToken: params.confirmationToken,
      summary: buildHumanSummary(params.toolName, params.args),
      createdAt: now,
      expiresAt: now + PENDING_TTL_MS,
    };
    this._pendingBySession.set(params.sessionId, record);
    return record;
  }

  public getPending(sessionId: string): PendingToolConfirmation | undefined {
    const rec = this._pendingBySession.get(sessionId);
    if (!rec) return undefined;
    if (Date.now() > rec.expiresAt) {
      this._pendingBySession.delete(sessionId);
      return undefined;
    }
    return rec;
  }

  public getPendingById(sessionId: string, confirmationId: string): PendingToolConfirmation | undefined {
    const rec = this.getPending(sessionId);
    if (!rec || rec.confirmationId !== confirmationId) return undefined;
    return rec;
  }

  public clearPending(sessionId: string): void {
    this._pendingBySession.delete(sessionId);
  }

  public clearSessionGrants(sessionId: string | undefined): void {
    if (!sessionId) return;
    this._grantsBySession.delete(sessionId);
  }

  public recordModelResponse(sessionId: string | undefined, text: string): void {
    if (!sessionId || !text) return;
    if (!isModelAskingConfirmationQuestion(text)) return;
    const now = Date.now();
    this._modelQuestionsBySession.set(sessionId, {
      sessionId,
      askedAt: now,
      expiresAt: now + MODEL_QUESTION_TTL_MS,
      questionText: text.slice(0, 300),
    });
  }

  /**
   * Synchronously evaluates an authentic human utterance (from WebSocket text
   * or Gemini inputTranscription) for confirmation/rejection of a pending
   * modification or an explicit model confirmation question.
   */
  public processHumanUtterance(
    sessionId: string | undefined,
    utterance: string,
    context?: Partial<SecurityContext>,
  ): {
    action:
      | "none"
      | "approved_pending"
      | "approved_question"
      | "rejected"
      | "approved_location_grant"
      | "rejected_location_grant";
    pending?: PendingToolConfirmation;
    pendingLocationGrant?: PendingLocationGrantRequest;
    locationGrant?: LocationGrant;
  } {
    if (!sessionId || !utterance || !utterance.trim()) {
      return { action: "none" };
    }
    if (!context?.isLocal || context.role === "guest" || context.role === "read_only") {
      return { action: "none" };
    }

    const now = Date.now();
    const pending = this.getPending(sessionId);
    const pendingLoc = this.getPendingLocationGrant(sessionId);

    if (isNegativeHumanConfirmation(utterance)) {
      this._modelQuestionsBySession.delete(sessionId);
      this._grantsBySession.delete(sessionId);
      if (pending) {
        this._pendingBySession.delete(sessionId);
        try {
          securityPolicyEngine.revokeConfirmationToken(
            pending.confirmationToken,
            pending.toolName,
            pending.args,
            sessionId,
            { expectedIdentityId: pending.identityId },
          );
        } catch {
          // Best-effort revocation
        }
        return { action: "rejected", pending };
      }
      if (pendingLoc) {
        this._pendingLocationGrantsBySession.delete(sessionId);
        return { action: "rejected_location_grant", pendingLocationGrant: pendingLoc };
      }
      return { action: "none" };
    }

    if (!isAffirmativeHumanConfirmation(utterance)) {
      return { action: "none" };
    }

    // Location read-access grant confirmation works on explicit human approval
    if (!pending && pendingLoc) {
      this._pendingLocationGrantsBySession.delete(sessionId);
      const granted = grantLocationAccess(pendingLoc.canonicalPath, {
        type: pendingLoc.grantType,
        grantedBy: context.identityId || pendingLoc.identityId,
      });
      if (granted.granted && granted.grant) {
        return {
          action: "approved_location_grant",
          pendingLocationGrant: pendingLoc,
          locationGrant: granted.grant,
        };
      }
      return { action: "none" };
    }

    if (!desktopSecurityGate.isUnlocked()) {
      return { action: "none" };
    }

    // Case 1: Active pending tool confirmation (Scenario A)
    if (pending) {
      this._pendingBySession.delete(sessionId);
      this._modelQuestionsBySession.delete(sessionId);

      const verifyRes = securityPolicyEngine.verifyAndConsumeConfirmation(
        pending.confirmationToken,
        pending.toolName,
        pending.args,
        sessionId,
        { expectedIdentityId: pending.identityId },
      );

      if (verifyRes.valid) {
        securityPolicyEngine.preApproveAction(pending.toolName, pending.argsHash, sessionId);
        this._grantsBySession.set(sessionId, {
          sessionId,
          identityId: pending.identityId,
          toolName: pending.toolName,
          targetPath: pending.targetPath,
          allowGenericFileModification: false,
          grantedAt: now,
          expiresAt: now + GRANT_TTL_MS,
        });
        return { action: "approved_pending", pending };
      }
      return { action: "none" };
    }

    // Case 2: Model asked a confirmation question verbally before invoking tool (Scenario B)
    const modelQ = this._modelQuestionsBySession.get(sessionId);
    if (modelQ && now <= modelQ.expiresAt) {
      this._modelQuestionsBySession.delete(sessionId);
      this._grantsBySession.set(sessionId, {
        sessionId,
        identityId: context.identityId || "local_desktop",
        allowGenericFileModification: true,
        grantedAt: now,
        expiresAt: now + GRANT_TTL_MS,
      });
      return { action: "approved_question" };
    }

    return { action: "none" };
  }

  /**
   * Approves or rejects a pending tool confirmation explicitly via authenticated UI action.
   */
  public resolveFromUi(params: {
    sessionId: string;
    confirmationId: string;
    approved: boolean;
    identityId: string;
  }): {
    ok: boolean;
    pending?: PendingToolConfirmation;
    error?: string;
  } {
    const pending = this.getPendingById(params.sessionId, params.confirmationId);
    if (!pending) {
      return { ok: false, error: "Pending confirmation not found or expired." };
    }

    this._pendingBySession.delete(params.sessionId);
    this._modelQuestionsBySession.delete(params.sessionId);

    if (!params.approved) {
      try {
        securityPolicyEngine.revokeConfirmationToken(
          pending.confirmationToken,
          pending.toolName,
          pending.args,
          params.sessionId,
          { expectedIdentityId: pending.identityId },
        );
      } catch {
        // Best-effort revocation
      }
      this._grantsBySession.delete(params.sessionId);
      return { ok: true, pending };
    }

    const verifyRes = securityPolicyEngine.verifyAndConsumeConfirmation(
      pending.confirmationToken,
      pending.toolName,
      pending.args,
      params.sessionId,
      { expectedIdentityId: pending.identityId },
    );

    if (!verifyRes.valid) {
      return { ok: false, error: verifyRes.reason || "Invalid or expired confirmation token." };
    }

    securityPolicyEngine.preApproveAction(pending.toolName, pending.argsHash, params.sessionId);
    return { ok: true, pending };
  }

  /**
   * Checks and atomically consumes a single-use human confirmation grant when
   * the model invokes the confirmed modifying tool in the local unlocked session.
   */
  public consumeMatchingGrant(
    sessionId: string | undefined,
    toolName: string,
    args: Record<string, unknown>,
    context?: SecurityContext,
  ): boolean {
    if (!sessionId || !context?.isLocal) return false;
    if (context.role === "guest" || context.role === "read_only") return false;
    if (!desktopSecurityGate.isUnlocked()) return false;

    const grant = this._grantsBySession.get(sessionId);
    if (!grant) return false;
    if (Date.now() > grant.expiresAt) {
      this._grantsBySession.delete(sessionId);
      return false;
    }

    if (grant.identityId && context.identityId && grant.identityId !== context.identityId) {
      return false;
    }

    if (!grant.allowGenericFileModification) {
      const sameToolFamily =
        grant.toolName === toolName ||
        (["modifyFile", "writeCodeFile", "createFile", "createPythonFile"].includes(grant.toolName || "") &&
          ["modifyFile", "writeCodeFile", "createFile", "createPythonFile"].includes(toolName));
      if (!sameToolFamily) return false;

      const reqPath = extractPrimaryTargetPath(args);
      if (grant.targetPath && reqPath && grant.targetPath !== reqPath) {
        return false;
      }
    } else {
      // Scenario B generic grant: strictly limited to file modification tools (excluding permanent delete & shell)
      if (!CONFIRMABLE_FILE_MOD_TOOLS.has(toolName)) {
        return false;
      }
      if (toolName === "deleteFile" && args?.permanent === true) {
        return false;
      }
    }

    // Consume single-use grant atomically
    this._grantsBySession.delete(sessionId);
    return true;
  }
}

export const pendingToolConfirmationStore = new PendingToolConfirmationStore();
